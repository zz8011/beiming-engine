// SPDX-License-Identifier: MIT
import test from 'node:test';
import assert from 'node:assert/strict';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import http from 'node:http';
import { CONTRACT_VERB_NAMES, FORBIDDEN_APPROVAL_VERBS, HTTP_ONLY_NAMES, RETIRED_ROUTES } from './contract.mjs';
import { runCli } from './cli.mjs';
import { acquireFileLock, connectSingletonDaemon, ensureSecureHome, inspectLock, readOrCreateToken, resolveBeimingHome, runMcpConnect } from './mcp-connect.mjs';
import { DEFAULT_MCP_PRINCIPAL, createV4McpServer } from './mcp.mjs';
import { sanitizeTransportCall } from './transport.mjs';
import { createV4ControlPlane } from './server.mjs';

const POSIX = process.platform !== 'win32';
// 多数用例验的是 MCP 契约与 principal 透传，不验渲染：递最小的假实现进去。
const FAKE_RENDER = Object.freeze({
  probeRenderer: async ({ channel }) => ({ width: 16, height: 9, channel }),
  runHandler: async ({ action }) => ({ ok: true, action }),
});
const PAID_CARDS = { 'paint.cloud-hero@1': { costBand: 'paid-approval', params: {} } };
const mkSpec = (extra = {}) => ({ irVersion: '1.0', seed: 0, output: { size: [1920, 1080], fps: '24/1', frames: 24 }, shots: [{ id: 's01', in: 0, out: 24, backend: 'beiming-webgpu', module: 's01.mjs', colorRef: 'srgb', cards: [] }], ...extra });

function makeMemoryIo(lines = []) {
  const input = Readable.from(lines.map((l) => `${JSON.stringify(l)}\n`));
  let out = '';
  let err = '';
  const output = new Writable({ write(chunk, _enc, cb) { out += chunk.toString('utf8'); cb(); } });
  const error = new Writable({ write(chunk, _enc, cb) { err += chunk.toString('utf8'); cb(); } });
  return { input, output, error, getOut: () => out, getErr: () => err };
}

const frame = (method, id, params) => ({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) });
const call = async (mcp, id, name, args = {}) => JSON.parse((await mcp.handleMessage(frame('tools/call', id, { name, arguments: args }))).result.content[0].text);
const refused = (body, code) => {
  assert.equal(body.ok, false);
  assert.equal(body.format, 'envelope/0.1');
  assert.equal(body.error.code, code);
  return body;
};

// defer：收尾动作（关守护进程等）恒先于删临时目录执行。
async function tmpDir(t, prefix) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  const deferred = [];
  t.after(async () => { for (const fn of deferred) await fn(); await fs.rm(dir, { recursive: true, force: true }); });
  return { dir, defer: (fn) => deferred.push(fn) };
}

test('createV4McpServer 只暴露 8 正交动词，退役路由与审批旧名一律拦成结构化 envelope', async () => {
  const mcp = createV4McpServer(FAKE_RENDER);
  const init = await mcp.handleMessage(frame('initialize', 0));
  assert.equal(init.result.serverInfo.name, 'beiming-v4');
  assert.equal(init.result.serverInfo.version, '4.0.0');
  const toolNames = mcp.tools.map((t) => t.name);
  assert.deepEqual(toolNames, CONTRACT_VERB_NAMES);
  assert.equal(toolNames.length, 8);
  for (const banned of [...Object.keys(RETIRED_ROUTES), ...HTTP_ONLY_NAMES, ...FORBIDDEN_APPROVAL_VERBS]) assert.equal(toolNames.includes(banned), false, banned);
  for (const t of mcp.tools) {
    assert.equal(typeof t.annotations.readOnlyHint, 'boolean');
    assert.equal(JSON.stringify(t.inputSchema).includes('prefixItems'), false);
  }
  assert.deepEqual((await mcp.handleMessage({ jsonrpc: '2.0', method: 'notifications/cancelled' })), null);

  // 审批旧名：大小写 / 下划线变体全部 AUTH_SPEND_APPROVAL_REQUIRED (403/4)，附 human-only refusalKeep
  for (const name of FORBIDDEN_APPROVAL_VERBS) {
    const env = refused(await call(mcp, 1, name), 'AUTH_SPEND_APPROVAL_REQUIRED');
    assert.equal(env.exitCode, 4, name);
    assert.equal(env.data.refusalKeep.guard, 'human-only-approval-gate', name);
  }
  // 退役路由：1 行迁移提示；HTTP-Only 端点、未知名与原型键：INVALID_ARGUMENT；参数非对象同样结构化
  const retired = refused(await call(mcp, 2, 'cards-search'), 'INVALID_ARGUMENT');
  assert.match(retired.error.message, /index/);
  for (const name of [...HTTP_ONLY_NAMES.filter((n) => !FORBIDDEN_APPROVAL_VERBS.includes(n)), 'nope', '__proto__', 'constructor']) refused(await call(mcp, 3, name), 'INVALID_ARGUMENT');
  refused(JSON.parse((await mcp.handleMessage(frame('tools/call', 4, { name: 'capabilities', arguments: [] }))).result.content[0].text), 'INVALID_ARGUMENT');
  refused(JSON.parse((await mcp.handleMessage(frame('tools/call', 5))).result.content[0].text), 'INVALID_ARGUMENT');
  assert.equal((await mcp.handleMessage(frame('nope/method', 6))).error.code, -32601);

  // 8 动词闭环：open -> probe -> commit(rev 2) -> run -> job
  assert.equal((await call(mcp, 7, 'capabilities', { view: 'router' })).view, 'router');
  assert.equal((await call(mcp, 8, 'compile', { op: 'open', id: 'f_mcp' })).rev, 1);
  assert.equal((await call(mcp, 9, 'probe', { filmId: 'f_mcp', shotId: 's01', frame: 3 })).rev, 1);
  assert.equal((await call(mcp, 10, 'diff', { filmId: 'f_mcp', baseRev: 1, ops: [{ op: 'set', path: 'shots/s01/module', value: 's01_v2.mjs' }] })).rev, 2);
  const run = await call(mcp, 11, 'run', { filmId: 'f_mcp', action: 'verify' });
  assert.equal(run.status, 'succeeded');
  assert.equal((await call(mcp, 12, 'job', { jobId: run.jobId })).job.id, run.jobId);
  assert.equal((await call(mcp, 13, 'job', { op: 'cancel', jobId: run.jobId })).status, 'succeeded', '已经成功的作业取消不了，如实回它现在的状态');
});

test('没有装入渲染实现时，MCP 的 probe 与 run 返回 ENV_BACKEND_MISSING envelope（退出码 3），作业表不多出记录', async () => {
  const mcp = createV4McpServer();
  assert.equal((await call(mcp, 1, 'compile', { op: 'open', id: 'f_unwired' })).rev, 1);
  const probe = refused(await call(mcp, 2, 'probe', { filmId: 'f_unwired', shotId: 's01' }), 'ENV_BACKEND_MISSING');
  assert.equal(probe.exitCode, 3);
  assert.match(probe.error.message, /probeRenderer/);
  const run = refused(await call(mcp, 3, 'run', { filmId: 'f_unwired', action: 'render' }), 'ENV_BACKEND_MISSING');
  assert.equal(run.exitCode, 3);
  assert.match(run.error.message, /runHandler/);
  assert.match(run.error.message, /beiming film build/);
  assert.equal(mcp.controlPlane.jobs.size, 0);
  assert.deepEqual(mcp.controlPlane.films.get('f_unwired').ledger, { probes: 0, commits: 0, runs: 0 });
});

test('principal propagation：policyHook 恒见自动化 principal，事件 actor 不可自报，审批门与 recordApproval 对 MCP 不可达', async (t) => {
  const { dir: dataDir } = await tmpDir(t, 'beiming-mcp-principal-');
  const seen = [];
  const used = new Set();
  const plane = createV4ControlPlane({ dataDir, cards: PAID_CARDS, policyHook: (ctx) => { seen.push([ctx.verb, ctx.principal]); }, ...FAKE_RENDER });
  const mcp = createV4McpServer({ controlPlane: new Proxy(plane, { get: (target, prop) => { if (typeof target[prop] === 'function') used.add(prop); return target[prop]; } }) });

  assert.equal((await call(mcp, 1, 'compile', { op: 'open', id: 'f_p' })).rev, 1);
  const commit = await call(mcp, 2, 'diff', { filmId: 'f_p', baseRev: 1, ops: [{ op: 'set', path: 'seed', value: 7 }], actor: 'human' });
  assert.equal(commit.rev, 2);
  assert.equal((await call(mcp, 3, 'run', { filmId: 'f_p', action: 'verify' })).status, 'succeeded');
  assert.deepEqual(seen, [['compile', DEFAULT_MCP_PRINCIPAL], ['diff', DEFAULT_MCP_PRINCIPAL], ['run', DEFAULT_MCP_PRINCIPAL]]);
  assert.equal(DEFAULT_MCP_PRINCIPAL.actor, 'agent');
  assert.equal(mcp.controlPlane.films.get('f_p').events.filter((e) => e.type === 'film.rev.bumped').at(-1).payload.actor, 'agent', '工具参数自报的 actor=human 不得写入事件审计');

  // 付费云审批门：开工作区与 commit 均被 5 阶 PatchGuard 拦下，参数里带 server:true 也换不到 _server 特权位
  const search = await call(mcp, 4, 'index', { q: 'ink', limit: 3 });
  assert.ok(search.totalMatches >= 1);
  assert.equal((await call(mcp, 5, 'index', { op: 'get', id: search.items[0].id, sections: ['params'] })).id, search.items[0].id);
  refused(await call(mcp, 6, 'compile', { op: 'open', id: 'f_paid', spec: mkSpec({ paidCloud: true }), server: true }), 'AUTH_SPEND_APPROVAL_REQUIRED');
  refused(await call(mcp, 7, 'diff', { filmId: 'f_p', baseRev: 2, ops: [{ op: 'set', path: 'paidCloud', value: true }], server: true }), 'AUTH_SPEND_APPROVAL_REQUIRED');
  assert.equal(mcp.controlPlane.films.has('f_paid'), false);
  assert.equal((await call(mcp, 8, 'compile', { op: 'read', filmId: 'f_p' })).rev, 2);
  assert.equal((await call(mcp, 9, 'compile', { op: 'dryRun', filmId: 'f_p', ops: [{ op: 'set', path: 'seed', value: 9 }] })).dryRun, true);
  assert.equal((await call(mcp, 10, 'compile', { op: 'explain', filmId: 'f_p' })).shots[0].id, 's01');
  assert.equal((await call(mcp, 11, 'probe', { filmId: 'f_p' })).rev, 2);
  assert.equal((await call(mcp, 12, 'diff', { op: 'compare', filmId: 'f_p' })).rev, 2);
  assert.equal((await call(mcp, 13, 'inspect', { filmId: 'f_p', kind: 'ledger' })).ledger.runs, 1);
  assert.equal((await call(mcp, 14, 'inspect', { filmId: 'f_p' })).shotCount, 1);
  assert.equal((await call(mcp, 15, 'job', { jobId: 'j_missing' })).ok, false);
  assert.equal((await call(mcp, 16, 'capabilities')).view, 'router');
  assert.equal((await call(mcp, 17, 'index', { op: 'router' })).view, 'router');
  assert.equal(used.has('recordApproval'), false, '审批签署不在任何 MCP 工具可达路径上');
  assert.deepEqual((await fs.readdir(path.join(dataDir, 'films')).catch(() => [])).sort(), ['f_p']);
  assert.deepEqual((await fs.readdir(path.join(dataDir, 'films', 'f_p', 'approvals')).catch(() => [])), []);
});

test('Fail-Closed：principal 非法或非自动化身份时每次 tools/call 都拒，合法自动化身份原样透传；filmId 越界即拒', async () => {
  for (const principal of [{ id: 'u1', actor: 'human' }, { id: 'u1' }, { id: '', actor: 'agent' }, 'agent', null]) {
    const mcp = createV4McpServer({ principal });
    for (const name of CONTRACT_VERB_NAMES) {
      const env = refused(await call(mcp, 1, name), 'AUTH_PRINCIPAL_INVALID');
      assert.equal(env.exitCode, 4);
    }
  }
  const seen = [];
  const mcp = createV4McpServer({ principal: { id: 'ci-7', actor: 'worker' }, policyHook: (ctx) => { seen.push(ctx.principal); } });
  assert.equal((await call(mcp, 1, 'compile', { op: 'open', id: 'f_ci' })).rev, 1);
  assert.deepEqual(seen, [{ id: 'ci-7', actor: 'worker' }]);
  for (const filmId of ['../x', 'a/b', '', 'f x']) refused(await call(mcp, 2, 'probe', { filmId }), 'INVALID_ARGUMENT');
});

test('mcp-connect 管理 0o700/0o600 home、单例守护进程复用、stdio EOF 引用计数回收，并拒绝符号链接与非回环状态', { skip: !POSIX && '符号链接用例需要 POSIX' }, async (t) => {
  const { dir: base, defer } = await tmpDir(t, 'beiming-mcp-conn-');
  const homeDir = path.join(base, 'home');
  const c1 = await connectSingletonDaemon({ homeDir });
  defer(() => c1.disconnect());
  assert.equal(c1.startedBySelf, true);
  assert.equal(c1.refCount, 1);
  assert.equal(c1.server.listening, true);
  assert.equal((await fs.stat(homeDir)).mode & 0o077, 0);
  assert.equal((await fs.stat(c1.tokenPath)).mode & 0o077, 0);
  assert.equal((await fs.readFile(c1.tokenPath, 'utf8')).trim(), c1.token);
  assert.match(c1.url, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.deepEqual((await fs.readdir(homeDir)).sort(), ['daemon.json', 'token']);

  // 第二个连接复用同一 127.0.0.1 守护进程端口，引用计数 1 -> 2；状态文件与锁文件不留符号链接或过宽权限
  const c2 = await connectSingletonDaemon({ homeDir });
  defer(() => c2.disconnect());
  assert.equal(c2.startedBySelf, false);
  assert.equal(c2.port, c1.port);
  assert.equal(c2.refCount, 2);
  assert.equal((await fs.stat(path.join(homeDir, 'daemon.json'))).mode & 0o077, 0);
  const d2 = await c2.disconnect();
  assert.deepEqual([d2.refCount, d2.closed, c1.server.listening], [1, false, true]);
  assert.deepEqual(await c2.disconnect(), { refCount: 0, closed: false });
  const d1 = await c1.disconnect();
  assert.deepEqual([d1.refCount, d1.closed, c1.server.listening], [0, true, false]);

  // 符号链接 home / 普通文件 home：拒绝且分毫不写；符号链接 token / daemon.json：拒绝且不顺着链接读写
  const victim = path.join(base, 'victim');
  await fs.mkdir(victim);
  const link = path.join(base, 'link-home');
  await fs.symlink(victim, link);
  await assert.rejects(() => connectSingletonDaemon({ homeDir: link }), (err) => err.code === 'PERMISSION_DENIED');
  assert.deepEqual(await fs.readdir(victim), []);
  const secret = path.join(base, 'secret');
  await fs.writeFile(secret, 'SECRET\n');
  await fs.writeFile(path.join(base, 'plain'), 'x');
  await assert.rejects(() => ensureSecureHome(path.join(base, 'plain')), (err) => err.code === 'PERMISSION_DENIED');
  const home2 = path.join(base, 'home2');
  await ensureSecureHome(home2);
  assert.equal((await readOrCreateToken(home2)).token.length > 20, true);
  assert.equal((await readOrCreateToken(home2)).token, (await readOrCreateToken(home2)).token);
  await fs.unlink(path.join(home2, 'token'));
  await fs.symlink(secret, path.join(home2, 'token'));
  await assert.rejects(() => readOrCreateToken(home2), (err) => err.code === 'PERMISSION_DENIED');
  await fs.symlink(secret, path.join(home2, 'daemon.json'));
  await assert.rejects(() => connectSingletonDaemon({ homeDir: home2 }), (err) => err.code === 'PERMISSION_DENIED');
  assert.equal(await fs.readFile(secret, 'utf8'), 'SECRET\n');

  // 被调包的状态（非回环 url / 活 pid 假冒）：一律当失效，自己拉起回环守护进程，令牌不发往别处
  const home3 = path.join(base, 'home3');
  await ensureSecureHome(home3);
  await fs.writeFile(path.join(home3, 'daemon.json'), JSON.stringify({ pid: process.pid, url: 'http://daemon.example:9', port: 9, refCount: 5 }));
  await fs.symlink(secret, path.join(home3, 'daemon.lock'));
  const c3 = await connectSingletonDaemon({ homeDir: home3 });
  defer(() => c3.disconnect());
  assert.equal(c3.startedBySelf, true);
  assert.equal(c3.refCount, 1);
  assert.match(c3.url, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.equal(await fs.readFile(secret, 'utf8'), 'SECRET\n');
  assert.deepEqual(await c3.disconnect(), { refCount: 0, closed: true });

  // stdio EOF 驱动完整启动 -> JSON-RPC 交互（经 HTTP + Bearer）-> 自动回收；mcpOpts 改不了 apiUrl / apiToken
  const home4 = path.join(base, 'home4');
  const actors = [];
  const io = makeMemoryIo([
    frame('initialize', 1),
    frame('tools/list', 2),
    frame('tools/call', 3, { name: 'compile', arguments: { op: 'open', id: 'f_http' } }),
    frame('tools/call', 4, { name: 'diff', arguments: { filmId: 'f_http', baseRev: 1, ops: [{ op: 'set', path: 'seed', value: 3 }] } }),
  ]);
  const conn = await runMcpConnect({
    homeDir: home4, ...io, mcpOpts: { apiUrl: 'http://daemon.example:9', apiToken: 'stolen' },
    serverOpts: { policyHook: (ctx) => { actors.push(ctx.principal); } },
  });
  const responses = io.getOut().trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(io.getErr(), '');
  assert.equal(responses.length, 4);
  assert.equal(responses[0].result.serverInfo.name, 'beiming-v4');
  assert.equal(responses[1].result.tools.length, 8);
  assert.equal(JSON.parse(responses[2].result.content[0].text).rev, 1);
  assert.equal(JSON.parse(responses[3].result.content[0].text).rev, 2);
  assert.ok(actors.length >= 2 && actors.every((p) => p.id === 'token'), 'HTTP 侧按 Bearer 令牌定 principal');
  assert.equal(conn.server.listening, false);
  assert.deepEqual((await fs.readdir(home4)).sort(), ['films', 'token']);

  // 令牌错误：HTTP 侧 401 AUTH_MISSING / AUTH_INVALID_TOKEN 原样结构化回传
  const home5 = path.join(base, 'home5');
  const c5 = await connectSingletonDaemon({ homeDir: home5, serverOpts: { logSink: { write() {} } } });
  defer(() => c5.disconnect());
  const noTok = createV4McpServer({ apiUrl: c5.url });
  refused(await call(noTok, 1, 'capabilities'), 'AUTH_MISSING');
  refused(await call(createV4McpServer({ apiUrl: c5.url, apiToken: 'wrong' }), 2, 'capabilities'), 'AUTH_INVALID_TOKEN');
});

test('P1-1：并发冷启在锁临界区内共享同一令牌，绝不各生成一份', { skip: !POSIX && '0o700 锁文件用例需要 POSIX' }, async (t) => {
  const { dir: base, defer } = await tmpDir(t, 'beiming-p1-token-');
  const homeDir = path.join(base, 'home');
  const conns = await Promise.all([1, 2, 3, 4].map(() => connectSingletonDaemon({ homeDir })));
  for (const c of conns) defer(() => c.disconnect());
  assert.equal(new Set(conns.map((c) => c.token)).size, 1, '并发冷启必须拿到同一份令牌');
  assert.equal(new Set(conns.map((c) => c.url)).size, 1, '并发冷启必须复用同一守护进程');
  assert.equal(conns.filter((c) => c.startedBySelf).length, 1, '只有一个进程实际拉起守护进程');
  const owner = conns.find((c) => c.startedBySelf);
  for (const c of conns.filter((c) => c !== owner)) await c.disconnect();
  assert.equal((await owner.disconnect()).closed, true);
  assert.equal(owner.server.listening, false);
});

test('P1-2：最后一位非所有者客户端断开时经内部停机端点关闭所有者监听，0 句柄泄漏', { skip: !POSIX && '符号链接用例需要 POSIX' }, async (t) => {
  const { dir: base, defer } = await tmpDir(t, 'beiming-p1-shutdown-');
  const homeDir = path.join(base, 'home');
  const owner = await connectSingletonDaemon({ homeDir });
  defer(() => owner.disconnect());
  const guest = await connectSingletonDaemon({ homeDir });
  defer(() => guest.disconnect());
  assert.equal(owner.startedBySelf, true);
  assert.equal(guest.startedBySelf, false);
  assert.equal(owner.server.listening, true);
  await owner.disconnect();
  assert.equal(owner.server.listening, true, '所有者先断：refCount 2->1，监听仍在');
  const d = await guest.disconnect();
  assert.equal(owner.server.listening, false, '非所有者最后断：内部停机端点关掉所有者监听');
  assert.equal((await fs.readdir(homeDir)).includes('daemon.json'), false, 'refCount 归零后状态文件删除');
});

test('P1-3：resolveBeimingHome 未注入 env 时默认读 process.env.BEIMING_HOME', async (t) => {
  const { dir: base } = await tmpDir(t, 'beiming-p1-home-');
  const prev = process.env.BEIMING_HOME;
  const home = path.join(base, 'x');
  process.env.BEIMING_HOME = home;
  try {
    assert.equal(resolveBeimingHome({}), home);
    assert.equal(resolveBeimingHome({ env: { BEIMING_HOME: path.join(base, 'y') } }), path.join(base, 'y'));
    assert.equal(resolveBeimingHome({ dataDir: path.join(base, 'z') }), path.join(base, 'z'));
    assert.equal(resolveBeimingHome({ homeDir: path.join(base, 'w') }), path.join(base, 'w'));
  } finally {
    if (prev === undefined) delete process.env.BEIMING_HOME;
    else process.env.BEIMING_HOME = prev;
  }
});

test('P1-4：只读 compile 缺 filmId 立即 INVALID_ARGUMENT，绝不穿透到 compileOpen 静默建库', async (t) => {
  const { dir: dataDir } = await tmpDir(t, 'beiming-p1-read-');
  const plane = createV4ControlPlane({ dataDir });
  const mcp = createV4McpServer({ controlPlane: plane });
  for (const args of [{ op: 'read' }, { op: 'explain' }, { op: 'dryRun', ops: [] }, { view: 'film' }]) {
    refused(await call(mcp, 1, 'compile', args), 'INVALID_ARGUMENT');
  }
  assert.deepEqual(await fs.readdir(path.join(dataDir, 'films')).catch(() => []), [], '缺 filmId 的只读 compile 不得静默建工作区');
});

test('P1-5：远程 NOT_FOUND 错误契约不再被抹平成 INTERNAL_BUG', async (t) => {
  const { dir: base, defer } = await tmpDir(t, 'beiming-p1-remote-');
  const daemon = await connectSingletonDaemon({ homeDir: path.join(base, 'home'), serverOpts: { logSink: { write() {} } } });
  defer(() => daemon.disconnect());
  const mcp = createV4McpServer({ apiUrl: daemon.url, apiToken: daemon.token });
  const env = refused(await call(mcp, 1, 'compile', { op: 'read', filmId: 'missing' }), 'NOT_FOUND');
  assert.equal(env.exitCode, 2);
  assert.equal(env.error.legacyCode, 'contract.not-found');
});

test('CLI：mcp connect --data-dir 走 stdio，stdout 只承载 JSON-RPC、EOF 后守护进程回收；只剩 connect 一种连法；非法 home 退出 4', { skip: !POSIX && '符号链接用例需要 POSIX' }, async (t) => {
  const homeDir = path.join((await tmpDir(t, 'beiming-cli-v4-')).dir, 'home');
  const ioList = makeMemoryIo([frame('initialize', 1), frame('tools/list', 2), { jsonrpc: '2.0', method: 'notifications/initialized' }]);
  assert.equal(await runCli(['mcp', 'connect', '--data-dir', homeDir], ioList), 0);
  const listFrames = ioList.getOut().trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(ioList.getErr(), '');
  assert.equal(listFrames.length, 2);
  assert.equal(listFrames[0].result.serverInfo.name, 'beiming-v4');
  assert.equal(listFrames[1].result.tools.length, 8);
  for (const args of [['mcp'], ['mcp', 'v4']]) {
    const gone = makeMemoryIo([frame('tools/list', 1)]);
    assert.equal(await runCli([...args, '--data-dir', homeDir], gone), 2, args.join(' '));
    assert.equal(gone.getOut(), '', `${args.join(' ')} 不起服务`);
  }

  const ioConn = makeMemoryIo([frame('tools/call', 1, { name: 'capabilities', arguments: { view: 'router' } })]);
  assert.equal(await runCli(['mcp', 'connect', '--data-dir', homeDir], ioConn), 0);
  assert.equal(JSON.parse(JSON.parse(ioConn.getOut()).result.content[0].text).view, 'router');
  assert.equal(ioConn.getErr(), '');
  assert.deepEqual((await fs.readdir(homeDir)).sort(), ['token']);

  const help = makeMemoryIo();
  assert.equal(await runCli(['--help', '--json'], help), 0);
  assert.match(JSON.parse(help.getOut()).help, /mcp connect/);

  // 直接跑内核命令行（node core/api/cli.mjs）不起 MCP：它没有渲染实现，起了会占住常驻进程，带渲染的入口再连上就出不了片
  const directHome = path.join(path.dirname(homeDir), 'direct-home');
  const direct = Object.assign(makeMemoryIo([frame('tools/list', 1)]), { direct: true });
  assert.equal(await runCli(['mcp', 'connect', '--data-dir', directHome], direct), 2);
  assert.equal(direct.getOut(), '');
  assert.match(direct.getErr(), /beiming mcp connect/);
  assert.equal(fsSync.existsSync(directHome), false, '被拒时不建数据目录');
  const directHelp = Object.assign(makeMemoryIo(), { direct: true });
  assert.equal(await runCli(['--help', '--json'], directHelp), 0);
  assert.deepEqual(JSON.parse(directHelp.getOut()).verbs, ['compile', 'preview', 'render', 'inspect', 'diff']);

  const victim = path.join(path.dirname(homeDir), 'victim');
  await fs.mkdir(victim);
  await fs.symlink(victim, path.join(path.dirname(homeDir), 'link'));
  const bad = makeMemoryIo();
  assert.equal(await runCli(['mcp', 'connect', '--data-dir', path.join(path.dirname(homeDir), 'link')], bad), 4);
  assert.equal(bad.getOut(), '');
  assert.equal(JSON.parse(bad.getErr()).errors[0].code, 'PERMISSION_DENIED');
  assert.deepEqual(await fs.readdir(victim), []);
  const flag = makeMemoryIo();
  assert.equal(await runCli(['compile', '--bogus', '--json'], flag), 2);
  assert.equal(JSON.parse(flag.getOut()).errors[0].code, 'INVALID_ARGUMENT');
  assert.match(JSON.parse(flag.getOut()).errors[0].message, /--data-dir/);
});

test('R2-P1-1：createV4McpServer inspect({target}) 先沙箱校验，未配/越界拒收、沙箱内放行', async (t) => {
  const { dir: base } = await tmpDir(t, 'beiming-mcp-sandbox-');
  const sandboxRoot = path.join(base, 'sandbox');
  await fs.mkdir(sandboxRoot);
  const box = (type) => { const b = Buffer.alloc(8); b.writeUInt32BE(8, 0); b.write(type, 4); return b; };
  const mp4 = Buffer.concat([box('ftyp'), box('moov'), box('mdat')]);
  await fs.writeFile(path.join(sandboxRoot, 'ok.mp4'), mp4);
  await fs.writeFile(path.join(base, 'secret.mp4'), mp4);

  // (1) 未配 sandboxRoot/allowedDir：inspect({ target }) 一律 PERMISSION_DENIED 拒收
  refused(await call(createV4McpServer(), 1, 'inspect', { target: path.join(sandboxRoot, 'ok.mp4') }), 'PERMISSION_DENIED');

  // (2) 配 sandboxRoot：沙箱外绝对路径与 ../ 穿越路径 PERMISSION_DENIED 拒收
  const mcp = createV4McpServer({ sandboxRoot });
  refused(await call(mcp, 2, 'inspect', { target: path.join(base, 'secret.mp4') }), 'PERMISSION_DENIED');
  refused(await call(mcp, 3, 'inspect', { target: path.join('..', 'secret.mp4') }), 'PERMISSION_DENIED');

  // (3) 沙箱内合法文件放行（isError 非 true），既有 inspect({ filmId }) 与内存对象 target 不受破坏
  const okRes = await mcp.handleMessage(frame('tools/call', 4, { name: 'inspect', arguments: { target: 'ok.mp4' } }));
  assert.equal(okRes.result.isError, undefined);
  assert.equal(JSON.parse(okRes.result.content[0].text).specs.faststart, true);
  assert.equal((await call(mcp, 5, 'compile', { op: 'open', id: 'f_s' })).rev, 1);
  assert.equal((await call(mcp, 6, 'inspect', { filmId: 'f_s' })).ok, true);
  assert.equal((await call(mcp, 7, 'inspect', { target: { frames: [] } })).specs.source, 'memory');
});

// transport 白名单放行 render 的可选 audio 字段（HTTP 兼容网关共用这份白名单）。
test('EXP-PR47-R2-P2-2: transport 白名单原样透传 render 的可选 audio，未声明字段仍拒收', async (t) => {
  const { dir: sandboxRoot } = await tmpDir(t, 'beiming-p2-schema-');
  const audio = { left: [0, 0.5], right: [0, -0.5], sampleRate: 48000 };
  const clean = await sanitizeTransportCall('render', { spec: { irVersion: '1.0' }, delivery: { codec: 'h264' }, audio, out: 'out/a.mp4' }, { sandboxRoot });
  assert.deepEqual(clean.args[1].audio, audio, 'audio 必须原样透传到 render 动词 opts');
  assert.deepEqual(clean.args[1].delivery, { codec: 'h264' });
  await assert.rejects(() => sanitizeTransportCall('render', { spec: { irVersion: '1.0' }, nope: 1 }, { sandboxRoot }), (err) => err?.path === '/nope', '未声明字段仍须被 transport 白名单拒收');
});

// 远程 run 长轮询按声明 wait 放宽超时，非长轮询保持基线超时。
test('EXP-PR117-P2-4: 远程 run 长轮询按声明 wait 放宽超时，非长轮询请求仍按基线超时截断', async (t) => {
  const seen = [];
  const server = http.createServer((req, res) => {
    req.on('data', () => {});
    req.on('end', () => {
      seen.push(`${req.method} ${req.url}`);
      const delay = req.url.endsWith('/run') ? 300 : 900;
      setTimeout(() => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true, slow: delay })); }, delay).unref?.();
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }));
  const apiUrl = `http://127.0.0.1:${server.address().port}`;
  const mcp = createV4McpServer({ apiUrl, apiToken: 'tok', remoteTimeoutMs: 120 });

  // 基线 120ms 放不下 300ms 的响应：只有按 wait:1 放宽到 1120ms 才能拿到结果。
  const run = await call(mcp, 1, 'run', { filmId: 'f_slow', action: 'verify', wait: 1 });
  assert.equal(run.slow, 300, 'run 的长轮询响应不得被基线超时截断');
  // 非长轮询请求仍是 120ms 基线：900ms 的响应必须被截断成结构化错误信封，而不是等满。
  const env = JSON.parse((await mcp.handleMessage(frame('tools/call', 2, { name: 'capabilities', arguments: { view: 'router' } }))).result.content[0].text);
  assert.equal(env.ok, false, '非长轮询远程请求不得放宽超时');
  assert.equal(env.format, 'envelope/0.1');
  assert.deepEqual(seen, ['POST /v1/films/f_slow/run', 'GET /v1/capabilities?view=router']);
});

// 远程 inspect 缺 filmId 时客户端直接拒收，避免拼出空 ID 路由。
test('EXP-PR117-P2-1: 远程 inspect 缺 filmId 立即 INVALID_ARGUMENT，绝不拼出 /v1/films//observe', async (t) => {
  const seen = [];
  const server = http.createServer((req, res) => {
    req.on('data', () => {});
    req.on('end', () => { seen.push(`${req.method} ${req.url}`); res.writeHead(404, { 'content-type': 'application/json' }); res.end('{}'); });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }));
  const mcp = createV4McpServer({ apiUrl: `http://127.0.0.1:${server.address().port}`, apiToken: 'tok' });

  for (const [id, args] of [[1, { target: 'out/a.mp4' }], [2, { target: 'out/a.mp4', checks: ['specs'] }], [3, { kind: 'ledger' }]]) {
    const env = refused(await call(mcp, id, 'inspect', args), 'INVALID_ARGUMENT');
    assert.match(env.error.message, /filmId/);
    assert.equal(env.error.path, '/arguments/filmId');
  }
  assert.deepEqual(seen, [], '缺 filmId 的 inspect 不得发出任何 HTTP 请求');
  await call(mcp, 4, 'inspect', { filmId: 'f_ok', target: 'out/a.mp4' });
  assert.deepEqual(seen, ['POST /v1/films/f_ok/observe'], '合法 filmId 照常转发');
});

// 进程内路径带数据目录时，缺 filmId 以前会把 undefined 拼进路径、抛成 INTERNAL_BUG。
test('进程内带数据目录：probe / run 缺 filmId 是找不到影片，不是内部错', async (t) => {
  const { dir } = await tmpDir(t, 'beiming-inproc-nofilm-');
  const mcp = createV4McpServer({ dataDir: dir });
  for (const [i, [name, args]] of [['probe', {}], ['run', { action: 'render' }]].entries()) {
    const env = JSON.parse((await mcp.handleMessage(frame('tools/call', i + 1, { name, arguments: args }))).result.content[0].text);
    assert.equal(env.ok, false);
    assert.notEqual(env.error.code, 'INTERNAL_BUG', `${name} 缺 filmId 不能是内部错`);
  }
});

// 实跑验收发现：probe {} 回的是「未知路由 POST /v1/films//probe」，diff {op:compare} 把 compare 当成了影片 ID。同类一起拦。
test('远程 probe / run / diff / job 缺编号立即 INVALID_ARGUMENT 并说明缺什么，绝不拼出空 ID 路由', async (t) => {
  const seen = [];
  const server = http.createServer((req, res) => {
    req.on('data', () => {});
    req.on('end', () => { seen.push(`${req.method} ${req.url}`); res.writeHead(404, { 'content-type': 'application/json' }); res.end('{}'); });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }));
  const mcp = createV4McpServer({ apiUrl: `http://127.0.0.1:${server.address().port}`, apiToken: 'tok' });

  const missingFilm = [['probe', {}], ['run', { action: 'render' }], ['diff', { op: 'compare' }], ['diff', { patch: [] }]];
  for (const [i, [name, args]] of missingFilm.entries()) {
    const env = refused(await call(mcp, i + 1, name, args), 'INVALID_ARGUMENT');
    assert.match(env.error.message, /必须提供 filmId（先用 compile 打开影片/);
    assert.equal(env.error.path, '/arguments/filmId');
  }
  for (const [i, args] of [{}, { op: 'cancel' }, { jobId: '' }].entries()) {
    const env = refused(await call(mcp, 10 + i, 'job', args), 'INVALID_ARGUMENT');
    assert.match(env.error.message, /必须提供 jobId/);
    assert.equal(env.error.path, '/arguments/jobId');
  }
  assert.equal(refused(await call(mcp, 15, 'index', { op: 'get' }), 'INVALID_ARGUMENT').error.path, '/arguments/id');
  assert.deepEqual(seen, [], '缺编号时不得发出任何 HTTP 请求');
  await call(mcp, 20, 'probe', { filmId: 'f_ok' });
  await call(mcp, 21, 'diff', { runA: 'r1', runB: 'r2' });
  await call(mcp, 22, 'job', { jobId: 'j_ok' });
  assert.deepEqual(seen, ['POST /v1/films/f_ok/probe', 'POST /v1/films/compare/diff', 'GET /v1/jobs/j_ok'], '编号齐全照常转发；两份运行记录直接比较不需要影片');
});

// 守护进程状态发生单字段接管（仅 pid 或仅 url 变化）或损坏时，旧连接断开不得误删/误减外部状态。
test('EXP-PR117-P2-2: 旧连接断开不得误删或误减已接管的替代守护进程状态', async (t) => {
  for (const mode of ['pid-only', 'url-only', 'corrupt-json', 'non-object']) {
    const { dir: base, defer } = await tmpDir(t, `beiming-takeover-${mode}-`);
    const homeDir = path.join(base, 'home');
    const statePath = path.join(homeDir, 'daemon.json');
    const owner = await connectSingletonDaemon({ homeDir, serverOpts: { logSink: { write() {} } } });
    defer(() => owner.disconnect());
    const guest = await connectSingletonDaemon({ homeDir });
    defer(() => guest.disconnect());
    assert.equal(guest.startedBySelf, false);
    const otherPid = process.ppid === process.pid ? process.pid + 99999 : process.ppid;
    const expectedRaw = {
      'pid-only': JSON.stringify({ pid: otherPid, host: '127.0.0.1', port: guest.port, url: guest.url, refCount: 1 }),
      'url-only': JSON.stringify({ pid: process.pid, host: '127.0.0.1', port: guest.port + 7, url: `http://127.0.0.1:${guest.port + 7}`, refCount: 1 }),
      'corrupt-json': '{corrupted',
      'non-object': '[1,2,3]',
    }[mode];
    await fs.writeFile(statePath, expectedRaw, 'utf8');

    const d = await guest.disconnect();
    assert.equal(await fs.readFile(statePath, 'utf8'), expectedRaw, `${mode}: guest 断开不得修改或删除 daemon.json`);
    assert.equal(d.closed, false);
    if (mode === 'pid-only' || mode === 'url-only') assert.equal(d.refCount, 1);
    else assert.equal(d.refCount, 0);
    assert.equal(owner.server.listening, true, `${mode}: guest 不得误停无法核验归属的监听`);

    const dOwner = await owner.disconnect();
    assert.equal(owner.server.listening, false, `${mode}: 所有者仍须关闭自身监听`);
    assert.equal(dOwner.closed, true);
    assert.equal(await fs.readFile(statePath, 'utf8'), expectedRaw, `${mode}: 原所有者断开不得删除外部/损坏状态文件`);
  }
});

test('acquireFileLock recovers stale empty/dead locks quickly and preserves live locks under concurrent contention', async (t) => {
  const { dir: base } = await tmpDir(t, 'beiming-lock-recover-');
  const lockPath = path.join(base, 'daemon.lock');

  await fs.writeFile(lockPath, '', { mode: 0o600 });
  let fakeNow = (await fs.lstat(lockPath)).mtimeMs;
  const sleptMs = [];
  const relEmpty = await acquireFileLock(lockPath, { timeoutMs: 2000, emptyGraceMs: 40, now: () => fakeNow, sleepImpl: async (ms) => { sleptMs.push(ms); fakeNow += ms; } });
  assert.deepEqual(sleptMs, [20, 20], '空锁应在宽限期 40ms 到达时立即回收，既不提前误删也不拖满长超时');
  assert.equal(JSON.parse(await fs.readFile(lockPath, 'utf8')).pid, process.pid);
  await relEmpty();

  await fs.writeFile(lockPath, JSON.stringify({ pid: 999999, at: 1 }), { mode: 0o600 });
  let inCritical = 0;
  let maxConcurrent = 0;
  await Promise.all([1, 2, 3, 4].map(async () => {
    const rel = await acquireFileLock(lockPath, { timeoutMs: 3000, emptyGraceMs: 40 });
    inCritical += 1;
    maxConcurrent = Math.max(maxConcurrent, inCritical);
    await new Promise((r) => setTimeout(r, 15));
    inCritical -= 1;
    await rel();
  }));
  assert.equal(maxConcurrent, 1, '并发陈旧锁回收后临界区必须严格互斥');
});

test('PR136-P1-5: 宽限期内 .reclaim 竞争按 deadline 休眠并及时抛出 TIMEOUT_LEASE_EXPIRED，且暂停恢复不得误删活主锁与活 .reclaim', async (t) => {
  const { dir: base } = await tmpDir(t, 'beiming-lock-p1-5-');

  const lock1 = path.join(base, 'case1.lock');
  const reclaim1 = `${lock1}.reclaim`;
  await fs.writeFile(lock1, JSON.stringify({ pid: 999999, at: 1 }), { mode: 0o600 });
  await fs.writeFile(reclaim1, '', { mode: 0o600 });
  let now1 = (await fs.lstat(reclaim1)).mtimeMs;
  const slept1 = [];
  await assert.rejects(() => acquireFileLock(lock1, { timeoutMs: 35, emptyGraceMs: 250, now: () => now1, sleepImpl: async (ms) => { slept1.push(ms); now1 += ms; } }), (err) => err?.code === 'TIMEOUT_LEASE_EXPIRED');
  assert.deepEqual(slept1, [20, 15], '回收竞争退让必须经过 sleepImpl 并在 deadline 内精确超时，禁止忙自旋或拖满宽限期');

  const lock2 = path.join(base, 'case2.lock');
  const reclaim2 = `${lock2}.reclaim`;
  await fs.writeFile(lock2, JSON.stringify({ pid: 999999, at: 1 }), { mode: 0o600 });
  await fs.writeFile(reclaim2, JSON.stringify({ pid: process.pid, at: 1, nonce: 'live-reclaim' }), { mode: 0o600 });
  const r2Stat = await fs.lstat(reclaim2);
  let now2 = r2Stat.mtimeMs + 10_000;
  const slept2 = [];
  await assert.rejects(() => acquireFileLock(lock2, { timeoutMs: 30, emptyGraceMs: 40, now: () => now2, sleepImpl: async (ms) => { slept2.push(ms); now2 += ms; } }), (err) => err?.code === 'TIMEOUT_LEASE_EXPIRED');
  assert.ok(slept2.length > 0);
  assert.equal((await fs.lstat(reclaim2)).ino, r2Stat.ino, '活进程持有的 .reclaim 不得被误删');
  assert.equal(JSON.parse(await fs.readFile(reclaim2, 'utf8')).nonce, 'live-reclaim');

  const lock3 = path.join(base, 'case3.lock');
  const reclaim3 = `${lock3}.reclaim`;
  await fs.writeFile(lock3, '', { mode: 0o600 });
  let now3 = (await fs.lstat(lock3)).mtimeMs + 100;
  let takeoverDone = false;
  let bLockStat = null;
  let bReclaimStat = null;
  const slept3 = [];
  const swap = (target, nonce) => {
    const tmp = `${target}.b.tmp`;
    fsSync.writeFileSync(tmp, JSON.stringify({ pid: process.pid, at: now3, nonce }), { mode: 0o600 });
    const st = fsSync.lstatSync(tmp);
    fsSync.renameSync(tmp, target);
    return st;
  };
  await assert.rejects(() => acquireFileLock(lock3, {
    timeoutMs: 25, emptyGraceMs: 40,
    now: () => {
      if (!takeoverDone && fsSync.existsSync(reclaim3) && JSON.parse(fsSync.readFileSync(reclaim3, 'utf8')).nonce !== 'b-reclaim') {
        takeoverDone = true;
        bLockStat = swap(lock3, 'b-live-lock');
        bReclaimStat = swap(reclaim3, 'b-reclaim');
      }
      return now3;
    },
    sleepImpl: async (ms) => { slept3.push(ms); now3 += ms; },
  }), (err) => err?.code === 'TIMEOUT_LEASE_EXPIRED');
  assert.equal(takeoverDone, true, '必须真实触发 A 暂停期间 B 接管场景');
  assert.ok(slept3.length > 0);
  assert.equal((await fs.lstat(lock3)).ino, bLockStat.ino, 'A 恢复后不得误删 B 的活主锁');
  assert.equal(JSON.parse(await fs.readFile(lock3, 'utf8')).nonce, 'b-live-lock');
  assert.equal((await fs.lstat(reclaim3)).ino, bReclaimStat.ino, 'A 的 finally 不得误删 B 的活 .reclaim');
  assert.equal(JSON.parse(await fs.readFile(reclaim3, 'utf8')).nonce, 'b-reclaim');
});

test('inspectLock 遇 ENOENT 归类 missing 并携带 O_NOFOLLOW；JSON 损坏可回收而 EACCES/EMFILE/EIO Fail-Closed 上抛；acquireFileLock 单调超时且末次 sleep 达限即退出', async (t) => {
  const { dir: base } = await tmpDir(t, 'beiming-lock-deadline-');
  const lockPath = path.join(base, 'daemon.lock');
  assert.equal((await inspectLock(lockPath)).kind, 'missing');
  await fs.writeFile(lockPath, JSON.stringify({ pid: process.pid, at: 1 }), { mode: 0o600 });
  let seenFlags = 0;
  const enoentRes = await inspectLock(lockPath, { lstat: fs.lstat, open: async (_p, flags) => { seenFlags = flags; const err = new Error('gone'); err.code = 'ENOENT'; throw err; } });
  assert.equal(enoentRes.kind, 'missing');
  if (fsSync.constants.O_NOFOLLOW) assert.equal(Boolean(seenFlags & fsSync.constants.O_NOFOLLOW), true);
  const eloopRes = await inspectLock(lockPath, { lstat: fs.lstat, open: async () => { const err = new Error('loop'); err.code = 'ELOOP'; throw err; } });
  assert.equal(eloopRes.kind, 'foreign');

  let wallNow = Date.now(), monoNow = 1000, unlinked = false;
  const slept = [];
  await assert.rejects(() => acquireFileLock(lockPath, {
    timeoutMs: 35, now: () => wallNow, monotonicNow: () => monoNow,
    sleepImpl: async (ms) => {
      slept.push(ms);
      wallNow -= 60_000;
      monoNow += ms;
      if (monoNow >= 1035 && !unlinked) { unlinked = true; await fs.unlink(lockPath); }
    },
  }), (err) => err?.code === 'TIMEOUT_LEASE_EXPIRED');
  assert.equal(unlinked, true);
  assert.deepEqual(slept, [20, 15]);
  assert.equal((await inspectLock(lockPath)).kind, 'missing', '超时返回后不得在 deadline 外多抢一次锁');
  await fs.writeFile(lockPath, '{"pid":1,', { mode: 0o600 });
  assert.equal((await inspectLock(lockPath)).empty, true, '仅 JSON SyntaxError 归损坏锁（可回收）');
  // FD-Bound Stat Consistency：lstat 与句柄 fdStat 的 inode 错位（open 前后换锁或就地写入）时，句柄已打开的分支一律回报 fdStat 而非 lstat
  let fdClosed = 0;
  const fdBound = await Promise.all(['{"pid":1,', '', '{"pid":1}', null].map((text) => inspectLock(lockPath, {
    lstat: async () => ({ isFile: () => true, dev: 1, ino: 100 }), open: async () => ({ stat: async () => ({ isFile: () => text !== null, dev: 2, ino: 200 }), readFile: async () => text ?? '', close: async () => { fdClosed += 1; } }) })));
  assert.deepEqual(fdBound.map((r) => [r.kind, r.empty ?? null, r.stat.dev, r.stat.ino]), [['file', true, 2, 200], ['file', true, 2, 200], ['file', false, 2, 200], ['foreign', null, 2, 200]], '损坏 JSON / 空锁 / 合法 JSON / 句柄判非普通文件：stat 须取 fdStat');
  assert.equal(fdClosed, 4, '句柄已打开的分支返回前必须关闭句柄');
  for (const [stage, code] of [['open', 'EACCES'], ['stat', 'EIO'], ['read', 'EMFILE'], ['read', 'EPERM']]) {
    let closed = false;
    const fail = () => { throw Object.assign(new Error(code), { code }); };
    const fh = { stat: async () => (stage === 'stat' ? fail() : { isFile: () => true }), readFile: async () => (stage === 'read' ? fail() : '{"pid":1}'), close: async () => { closed = true; } };
    await assert.rejects(inspectLock(lockPath, { lstat: fs.lstat, open: async () => (stage === 'open' ? fail() : fh) }), { code });
    assert.equal(closed, stage !== 'open', `${code}: 已打开的句柄必须关闭`);
  }
  if (POSIX && process.getuid?.() !== 0) {
    await fs.writeFile(lockPath, JSON.stringify({ pid: process.pid, nonce: 'live' }), { mode: 0o600 });
    await fs.chmod(lockPath, 0o000);
    for (const call of [() => inspectLock(lockPath), () => acquireFileLock(lockPath, { timeoutMs: 60 })]) await assert.rejects(call, { code: 'EACCES' });
    assert.deepEqual((await fs.readdir(base)).sort(), ['daemon.lock'], '读不到的活锁不得被回收，也不残留 .reclaim / .tmp');
  }
});

test('Windows NTFS delete-pending 竞态：acquireFileLock 与 inspectLock 在瞬态 EPERM/EACCES/EBUSY 后重试收敛，且不吞持久权限错', async (t) => {
  const { dir: base } = await tmpDir(t, 'beiming-lock-win-eperm-');
  const lockPath = path.join(base, 'daemon.lock');
  const osErr = (code, syscall, target = lockPath) => Object.assign(new Error(`${code}: mock ${syscall} '${target}'`), { code, syscall, path: target });
  const fakeStat = (ino, isDir = false) => ({ dev: 1, ino, mtimeMs: 1000, isFile: () => !isDir, isDirectory: () => isDir });

  // 1) 正向：Windows 下 link 不支持回退 open('wx')，瞬态 EPERM/EACCES/EBUSY 后成功获锁并可正常释放
  {
    let openCalls = 0;
    let written = '';
    const slept = [];
    let monoNow = 0;
    const files = new Map();
    let inoSeq = 1;
    const mockFs = {
      writeFile: async (p, text) => { files.set(p, { text, stat: fakeStat(inoSeq += 1) }); },
      lstat: async (p) => { const f = files.get(p); if (!f) throw osErr('ENOENT', 'lstat', p); return f.stat; },
      link: async () => { throw osErr('ENOTSUP', 'link'); },
      unlink: async (p) => { if (!files.delete(p)) throw osErr('ENOENT', 'unlink', p); },
      open: async (p, flags) => {
        if (flags === 'wx') {
          openCalls += 1;
          if (openCalls === 1) throw osErr('EPERM', 'open', p);
          if (openCalls === 2) throw osErr('EACCES', 'open', p);
          if (openCalls === 3) throw osErr('EBUSY', 'open', p);
          const stat = fakeStat(inoSeq += 1);
          files.set(p, { text: '', stat });
          return {
            writeFile: async (text) => { written = text; files.get(p).text = text; },
            stat: async () => stat,
            close: async () => {},
          };
        }
        throw osErr('ENOENT', 'open', p);
      },
    };
    const rel = await acquireFileLock(lockPath, {
      timeoutMs: 1000,
      platform: 'win32',
      fsImpl: mockFs,
      monotonicNow: () => monoNow,
      sleepImpl: async (ms) => { slept.push(ms); monoNow += ms; },
    });
    assert.equal(openCalls, 4);
    assert.deepEqual(slept, [0, 0, 2]);
    assert.equal(JSON.parse(written).pid, process.pid);
    await rel();
    assert.equal(files.has(lockPath), false);
  }

  // 2) 正向：Windows 下 link 瞬态 EPERM 后直接硬链获锁，不回退 open('wx')
  {
    let linkCalls = 0;
    let wxCalls = 0;
    let monoNow = 0;
    const files = new Map();
    let inoSeq = 10;
    const mockFs = {
      writeFile: async (p, text) => { files.set(p, { text, stat: fakeStat(inoSeq += 1) }); },
      lstat: async (p) => { const f = files.get(p); if (!f) throw osErr('ENOENT', 'lstat', p); return f.stat; },
      link: async (src, dst) => {
        linkCalls += 1;
        if (linkCalls <= 2) throw osErr('EPERM', 'link', dst);
        files.set(dst, files.get(src));
      },
      unlink: async (p) => { files.delete(p); },
      open: async () => { wxCalls += 1; throw osErr('EEXIST', 'open'); },
    };
    const rel = await acquireFileLock(lockPath, {
      timeoutMs: 1000,
      platform: 'win32',
      fsImpl: mockFs,
      monotonicNow: () => monoNow,
      sleepImpl: async (ms) => { monoNow += ms; },
    });
    assert.equal(linkCalls, 3);
    assert.equal(wxCalls, 0);
    await rel();
  }

  // 3) 正向：Windows 下 open('wx') 先遇 EPERM 再遇 EEXIST（被他人抢占）后转 inspectLock 等对方释放再获锁
  {
    let openCalls = 0;
    let inspectSeen = false;
    let holderAlive = true;
    const files = new Map();
    let inoSeq = 20;
    const mockFs = {
      writeFile: async (p, text) => { files.set(p, { text, stat: fakeStat(inoSeq += 1) }); },
      lstat: async (p) => {
        if (p === lockPath && holderAlive) return fakeStat(999);
        const f = files.get(p);
        if (!f) throw osErr('ENOENT', 'lstat', p);
        return f.stat;
      },
      link: async () => { throw osErr('ENOTSUP', 'link'); },
      unlink: async (p) => { files.delete(p); },
      open: async (p, flags) => {
        if (flags === 'wx') {
          openCalls += 1;
          if (openCalls === 1) throw osErr('EPERM', 'open', p);
          if (holderAlive) throw osErr('EEXIST', 'open', p);
          const stat = fakeStat(inoSeq += 1);
          files.set(p, { text: '', stat });
          return {
            writeFile: async (text) => { files.get(p).text = text; },
            stat: async () => stat,
            close: async () => {},
          };
        }
        inspectSeen = true;
        return {
          stat: async () => fakeStat(999),
          readFile: async () => JSON.stringify({ pid: process.pid, nonce: 'other' }),
          close: async () => {},
        };
      },
    };
    const rel = await acquireFileLock(lockPath, {
      timeoutMs: 1000,
      platform: 'win32',
      fsImpl: mockFs,
      sleepImpl: async (ms) => { if (ms === 20) holderAlive = false; },
    });
    assert.equal(inspectSeen, true);
    assert.equal(openCalls, 3);
    await rel();
  }

  // 4) 正向：Windows 下 inspectLock open() 遇瞬态 EPERM 后转 ENOENT（已删）或读到新锁
  {
    let calls = 0;
    const missingRes = await inspectLock(lockPath, {
      lstat: async () => fakeStat(1),
      open: async () => {
        calls += 1;
        if (calls === 1) throw osErr('EPERM', 'open');
        throw osErr('ENOENT', 'open');
      },
    }, { platform: 'win32', sleepImpl: async () => {} });
    assert.equal(missingRes.kind, 'missing');
    assert.equal(calls, 2);

    let calls2 = 0;
    const fileRes = await inspectLock(lockPath, {
      lstat: async () => fakeStat(1),
      open: async () => {
        calls2 += 1;
        if (calls2 === 1) throw osErr('EPERM', 'open');
        return {
          stat: async () => fakeStat(2),
          readFile: async () => JSON.stringify({ pid: process.pid, nonce: 'fresh' }),
          close: async () => {},
        };
      },
    }, { platform: 'win32', sleepImpl: async () => {} });
    assert.equal(fileRes.kind, 'file');
    assert.equal(fileRes.stat.ino, 2);
    assert.equal(fileRes.nonce, 'fresh');
    assert.equal(calls2, 2);
  }

  // 5) 负向：持久 EPERM 必须在有界重试后原样上抛（不得吞错、不得误报 TIMEOUT_LEASE_EXPIRED、不得死等）
  {
    let openCalls = 0;
    const slept = [];
    let monoNow = 0;
    const mockFs = {
      writeFile: async () => {},
      lstat: async (p) => (p === lockPath ? Promise.reject(osErr('ENOENT', 'lstat', p)) : fakeStat(1)),
      link: async () => { throw osErr('ENOTSUP', 'link'); },
      unlink: async () => {},
      open: async () => { openCalls += 1; throw osErr('EPERM', 'open'); },
    };
    await assert.rejects(() => acquireFileLock(lockPath, {
      timeoutMs: 5000,
      platform: 'win32',
      fsImpl: mockFs,
      monotonicNow: () => monoNow,
      sleepImpl: async (ms) => { slept.push(ms); monoNow += ms; },
    }), (err) => err?.code === 'EPERM');
    assert.equal(openCalls, 8, '持久 EPERM 最多尝试 1 + 7 次');
    assert.deepEqual(slept, [0, 0, 2, 5, 10, 20, 40]);
    assert.equal(monoNow, 77, '不得拖满 5000ms 超时');
  }

  // 6) 负向：短 timeoutMs 下持久 EPERM 被 deadline 截断且仍抛原错；目录目标 / 父目录不可写 / POSIX EPERM 均零重试 fail-fast
  {
    let openCalls = 0;
    let monoNow = 0;
    const slept = [];
    await assert.rejects(() => acquireFileLock(lockPath, {
      timeoutMs: 12,
      platform: 'win32',
      fsImpl: {
        writeFile: async () => {},
        lstat: async (p) => (p === lockPath ? Promise.reject(osErr('ENOENT', 'lstat', p)) : fakeStat(1)),
        link: async () => { throw osErr('ENOTSUP', 'link'); },
        unlink: async () => {},
        open: async () => { openCalls += 1; throw osErr('EPERM', 'open'); },
      },
      monotonicNow: () => monoNow,
      sleepImpl: async (ms) => { slept.push(ms); monoNow += ms; },
    }), { code: 'EPERM' });
    assert.equal(monoNow, 12, '重试等待不得超出 deadline');
    assert.equal(openCalls < 8, true);

    for (const [label, platform, fsImpl] of [
      ['win32-dir-target', 'win32', {
        writeFile: async () => {},
        lstat: async (p) => (p === lockPath ? fakeStat(1, true) : fakeStat(2, false)),
        link: async () => { throw osErr('ENOTSUP', 'link'); },
        unlink: async () => {},
        open: async () => { throw osErr('EPERM', 'open'); },
      }],
      ['win32-readonly-parent', 'win32', {
        writeFile: async () => { throw osErr('EPERM', 'open'); },
        lstat: async () => { throw osErr('ENOENT', 'lstat'); },
        link: async () => { throw new Error('should not call link'); },
        unlink: async () => {},
        open: async () => { throw new Error('should not call open'); },
      }],
      ['posix-eperm', 'linux', {
        writeFile: async () => {},
        lstat: async (p) => (p === lockPath ? Promise.reject(osErr('ENOENT', 'lstat', p)) : fakeStat(1)),
        link: async () => { throw osErr('ENOTSUP', 'link'); },
        unlink: async () => {},
        open: async () => { throw osErr('EPERM', 'open'); },
      }],
    ]) {
      const sleptFast = [];
      let attempts = 0;
      const wrappedFs = {
        ...fsImpl,
        open: async (...args) => { attempts += 1; return fsImpl.open(...args); },
      };
      await assert.rejects(() => acquireFileLock(lockPath, {
        timeoutMs: 5000,
        platform,
        fsImpl: wrappedFs,
        sleepImpl: async (ms) => { sleptFast.push(ms); },
      }), { code: 'EPERM' }, label);
      assert.deepEqual(sleptFast, [], `${label}: 必须零等待立即 fail-closed`);
      if (label !== 'win32-readonly-parent') assert.equal(attempts, 1, `${label}: 必须零重试`);
    }

    let inspectCalls = 0;
    const inspectSlept = [];
    await assert.rejects(inspectLock(lockPath, {
      lstat: async () => fakeStat(1),
      open: async () => { inspectCalls += 1; throw osErr('EPERM', 'open'); },
    }, { platform: 'win32', sleepImpl: async (ms) => { inspectSlept.push(ms); } }), { code: 'EPERM' });
    assert.equal(inspectCalls, 8, 'Windows inspectLock 持久 EPERM 必须有界重试后原样上抛');
    assert.deepEqual(inspectSlept, [0, 0, 2, 5, 10, 20, 40]);

    let posixInspectCalls = 0;
    await assert.rejects(inspectLock(lockPath, {
      lstat: async () => fakeStat(1),
      open: async () => { posixInspectCalls += 1; throw osErr('EPERM', 'open'); },
    }, { platform: 'linux', sleepImpl: async () => { throw new Error('must not sleep'); } }), { code: 'EPERM' });
    assert.equal(posixInspectCalls, 1, 'POSIX inspectLock EPERM 必须零重试立即上抛');
  }
});

test('P1-6: 同目录已有缺少所需渲染能力的活守护进程时 Fail-Closed 抛 CAPABILITY_UNSUPPORTED 且不篡改 daemon.json，兼容时照常共享', async (t) => {
  const { dir: homeDir } = await tmpDir(t, 'beiming-caps-compat-');
  const plain = await connectSingletonDaemon({ homeDir, serverOpts: { logSink: { write() {} } } });
  const statePath = path.join(homeDir, 'daemon.json');
  let unexpected = null;
  try {
    assert.equal(plain.startedBySelf, true);
    const rawBefore = await fs.readFile(statePath, 'utf8');
    const stateBefore = JSON.parse(rawBefore);

    // 同目录再连一个带 probeRenderer/runHandler 的连接器：严禁复用无渲染能力的 plain 进程，也严禁另起第二个共享 homeDir 的控制面
    await assert.rejects(
      async () => {
        unexpected = await connectSingletonDaemon({
          homeDir,
          serverOpts: {
            logSink: { write() {} },
            probeRenderer: async () => ({ format: 'png', width: 2, height: 2, flat: false, dataUrl: 'data:image/png;base64,ok' }),
            runHandler: async () => ({ ok: true }),
            runActions: ['render'],
          },
        });
      },
      (err) => {
        assert.equal(err?.code, 'CAPABILITY_UNSUPPORTED');
        assert.equal(err?.exitCode, 4);
        assert.match(err?.message ?? '', /probe/);
        assert.match(err?.message ?? '', /run:render/);
        assert.match(err?.message ?? '', new RegExp(`pid=${stateBefore.pid}|pid ${stateBefore.pid}`));
        assert.match(err?.message ?? '', /停止旧守护进程/);
        return true;
      },
    );

    // 原普通 daemon 的 daemon.json 未被任何改写且仍存活，锁也已正常释放
    const rawAfter = await fs.readFile(statePath, 'utf8');
    assert.equal(rawAfter, rawBefore, '拒绝连接不得篡改原 daemon.json');
    assert.equal(JSON.parse(rawAfter).url, plain.url);
    assert.equal(JSON.parse(rawAfter).refCount, 1);
    assert.equal((await inspectLock(path.join(homeDir, 'daemon.lock'))).kind, 'missing');
    assert.equal((await fetch(`${plain.url}/v1/health`)).ok, true);
  } finally {
    await unexpected?.disconnect();
    await plain.disconnect();
  }

  // 反向兼容：先起带渲染的守护进程，后续同类带渲染连接与普通连接均可正常复用同一单例；缺额外动作时同样 Fail-Closed
  const r1 = await connectSingletonDaemon({
    homeDir,
    serverOpts: {
      logSink: { write() {} },
      probeRenderer: async () => ({ ok: true }),
      runHandler: async () => ({ ok: true }),
      runActions: ['render'],
    },
  });
  let r2 = null;
  let p2 = null;
  let extraUnexpected = null;
  try {
    r2 = await connectSingletonDaemon({
      homeDir,
      serverOpts: {
        logSink: { write() {} },
        probeRenderer: async () => ({ ok: true }),
        runHandler: async () => ({ ok: true }),
        runActions: ['render'],
      },
    });
    p2 = await connectSingletonDaemon({ homeDir, serverOpts: { logSink: { write() {} } } });
    assert.equal(r2.url, r1.url);
    assert.equal(r2.startedBySelf, false);
    assert.equal(p2.url, r1.url);
    assert.equal(p2.startedBySelf, false);
    assert.equal(p2.refCount, 3);

    const rawBeforeExtra = await fs.readFile(statePath, 'utf8');
    await assert.rejects(
      async () => {
        extraUnexpected = await connectSingletonDaemon({
          homeDir,
          serverOpts: {
            logSink: { write() {} },
            probeRenderer: async () => ({ ok: true }),
            runHandler: async () => ({ ok: true }),
            runActions: ['render', 'export'],
          },
        });
      },
      (err) => err?.code === 'CAPABILITY_UNSUPPORTED' && /run:export/.test(err?.message ?? ''),
    );
    assert.equal(await fs.readFile(statePath, 'utf8'), rawBeforeExtra, '缺少额外动作拒连同样不得篡改 daemon.json');
  } finally {
    await extraUnexpected?.disconnect();
    await p2?.disconnect();
    await r2?.disconnect();
    await r1.disconnect();
  }
});

test('EXP-PR241-R2-P2-1: missingDaemonCapabilities 校验 requiredCaps.backends 子集且拒连不改 daemon.json', async (t) => {
  const { dir: homeDir } = await tmpDir(t, 'beiming-caps-backends-');
  const statePath = path.join(homeDir, 'daemon.json');
  const baseOpts = () => ({
    logSink: { write() {} },
    probeRenderer: async () => ({ ok: true }),
    runHandler: async () => ({ ok: true }),
    runActions: ['render'],
  });
  const d1 = await connectSingletonDaemon({
    homeDir,
    serverOpts: { ...baseOpts(), backends: { list: () => [{ id: 'beiming-webgpu' }] } },
  });
  let same = null;
  let none = null;
  let extra = null;
  try {
    same = await connectSingletonDaemon({
      homeDir,
      serverOpts: { ...baseOpts(), backends: { list: () => [{ id: 'beiming-webgpu' }] } },
    });
    none = await connectSingletonDaemon({ homeDir, serverOpts: baseOpts() });
    assert.equal(same.startedBySelf, false);
    assert.equal(none.startedBySelf, false);
    assert.equal(same.url, d1.url);
    assert.equal(none.url, d1.url);

    const rawBefore = await fs.readFile(statePath, 'utf8');
    await assert.rejects(
      async () => {
        extra = await connectSingletonDaemon({
          homeDir,
          serverOpts: {
            ...baseOpts(),
            backends: { list: () => [{ id: 'beiming-webgpu' }, { id: 'beiming-blender' }] },
          },
        });
      },
      (err) => {
        assert.equal(err?.code, 'CAPABILITY_UNSUPPORTED');
        assert.equal(err?.exitCode, 4);
        assert.match(err?.message ?? '', /backend:beiming-blender/);
        assert.doesNotMatch(err?.message ?? '', /probe|run:render/);
        return true;
      },
    );
    assert.equal(await fs.readFile(statePath, 'utf8'), rawBefore, '缺少 backend 拒连不得篡改 daemon.json');
  } finally {
    await extra?.disconnect();
    await none?.disconnect();
    await same?.disconnect();
    await d1.disconnect();
  }
});
