// 北冥统一 MCP 命令中枢（tools/mcp/hub.mjs）与通用 stdio 代理（tools/mcp/lib/stdio-proxy.mjs）测试。
//   node --test tests/film/mcp-hub.test.mjs
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { alive } from '../../engine/render/lib/lock.mjs';
import { killTree } from '../../tools/film/lib/proc.mjs';
import { ALL_GROUPS, createHubSession, DEFAULT_GROUPS, parseGroups } from '../../tools/mcp/hub.mjs';
import { createStdioMcpProxy } from '../../tools/mcp/lib/stdio-proxy.mjs';

export const BEIMING_TEST_SERIAL = '拉起 stdio MCP 子进程并校验退出与清理';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const HUB_BIN = path.join(ROOT, 'tools', 'mcp', 'hub.mjs');
const FILM_TOOLS = ['film_job_status', 'film_job_cancel', 'film_paint_plan', 'film_paint_act', 'film_paint_status'];
const req = (id, method, params = {}) => ({ jsonrpc: '2.0', id, method, params });
const call = (hub, name, args) => hub.handleMessage(req(1, 'tools/call', { name, arguments: args }));
const body = res => JSON.parse(res.result.content[0].text);
const text = res => res.result.content[0].text;
const listNames = async hub => (await hub.handleMessage(req(0, 'tools/list'))).result.tools.map(tool => tool.name);

// 桩代理：记录创建参数与上游收到的调用，按 arguments.fail 模拟上游 RPC 错误 / 子进程异常退出。
function stubProxyFactory(tools, log = []) {
  return opts => ({
    listTools: async () => { log.push({ opts }); return tools; },
    callTool: async (name, args) => {
      log.push({ name, args });
      if (args?.fail === 'rpc') throw Object.assign(new Error('bad args'), { rpcCode: -32602 });
      if (args?.fail === 'crash') throw new Error('MCP 子进程 x 意外退出（code=1, signal=null）');
      return { content: [{ type: 'text', text: `${name}:${args?.tag}` }], isError: false };
    },
    close: async () => {},
  });
}

test('parseGroups 与 CLI 入口：令牌或 --include-api 放开 api 组，--help 退出 0，非法 --only 退出 2', () => {
  assert.deepEqual(parseGroups({ env: {} }), [...DEFAULT_GROUPS]);
  assert.deepEqual([parseGroups({ env: { BEIMING_API_TOKEN: 'bma_test' } }), parseGroups({ includeApi: true, env: {} }), parseGroups({ only: 'film, film', env: { BEIMING_API_TOKEN: 'bma_test' } })],
    [[...ALL_GROUPS], [...ALL_GROUPS], ['film']], '--only 优先且去重');
  const run = args => spawnSync(process.execPath, [HUB_BIN, ...args], { cwd: ROOT, encoding: 'utf8', timeout: 15_000, windowsHide: true });
  const help = run(['--help']);
  assert.deepEqual([help.status, /--include-api/.test(help.stdout)], [0, true], help.stderr);
  const bad = run(['--only', 'bogus', '--json']);
  assert.deepEqual([bad.status, JSON.parse(bad.stdout).exitCode], [2, 2], bad.stderr);
});

test('hub 工具路由：握手、能力自查、forma 前缀改写与错误隔离、film 委托与审批拒答', async t => {
  const log = [];
  const probed = [];
  const hub = createHubSession({
    root: ROOT, repoRoot: ROOT, env: {},
    collectCapabilities: async ({ probeLoopback }) => { probed.push(probeLoopback); return { schemaVersion: 1, probedLoopback: probeLoopback }; },
    proxyFactory: stubProxyFactory(['eval', 'shape-inspect'].map(name => ({ name })), log),
  });
  t.after(() => hub.close());

  assert.equal((await hub.handleMessage(req(1, 'initialize'))).result.serverInfo.name, 'beiming');
  assert.deepEqual([
    await hub.handleMessage({ jsonrpc: '2.0', method: 'notifications/initialized' }), (await hub.handleMessage(req(2, 'ping'))).result,
    (await hub.handleMessage(null)).error.code, (await hub.handleMessage(req(3, 'nope/method'))).error.code,
  ], [null, {}, -32600, -32601]);
  assert.deepEqual(await listNames(hub), ['beiming_capabilities', ...FILM_TOOLS, 'forma_eval', 'forma_shape_inspect'], '无重名且不含 paint-approve');
  assert.deepEqual(log[0].opts.args, [path.join(ROOT, 'packages', 'forma', 'bin', 'beiming-forma-mcp.mjs')], 'forma 经子进程 stdio 桥接');
  assert.deepEqual([body(await call(hub, 'beiming_capabilities', { probeLoopback: true })), probed], [{ schemaVersion: 1, probedLoopback: true }, [true]]);
  assert.equal((await call(hub, 'beiming_capabilities', { bogus: 1 })).error.code, -32602);
  assert.deepEqual([
    text(await call(hub, 'forma_eval', { tag: 'a' })), text(await call(hub, 'forma_shape_inspect', { tag: 'b' })),
    (await call(hub, 'forma_eval', { fail: 'rpc' })).error.code, body(await call(hub, 'forma_eval', { fail: 'crash' })).error.code,
  ], ['eval:a', 'shape-inspect:b', -32602, 'failure.forma-mcp'], '暴露名回写为上游名；上游 RPC 错误原样透传，其余异常隔离为 isError');
  assert.deepEqual(log.slice(1).map(entry => [entry.name, entry.args]),
    [['eval', { tag: 'a' }], ['shape-inspect', { tag: 'b' }], ['eval', { fail: 'rpc' }], ['eval', { fail: 'crash' }]], '参数原样转发');

  for (const name of ['film_paint_approve', 'paint_approve', 'paint-approve']) assert.equal(body(await call(hub, name, {})).error.code, 'auth.human-approval-required', `${name} 严禁经 MCP 自批`);
  const job = await call(hub, 'film_job_status', { filmDir: '.', jobId: '00000000-0000-4000-8000-000000000000' });
  assert.deepEqual([job.result.isError, body(job).error.code, log.length], [true, 'usage.no-such-job', 5], 'film 工具直接委托 server.mjs，不经子进程代理');
});

test('hub 未知工具拒绝与分组闸门：禁用组一律 -32602，api 未配令牌只给脱敏启动指引，凭据不进 argv', async t => {
  const log = [];
  const url = 'http://alice:fixture-pw@127.0.0.1:8787';
  const token = 'bma_secret_argv_check';
  const mk = opts => createHubSession({ root: ROOT, repoRoot: ROOT, ...opts });
  const filmOnly = mk({ only: 'film', env: { BEIMING_API_URL: url, BEIMING_API_TOKEN: token }, proxyFactory: stubProxyFactory([], log) });
  const bare = mk({ only: 'api', env: { BEIMING_API_URL: url }, proxyFactory: stubProxyFactory([{ name: 'guide' }], log) });
  const apiOnly = mk({ only: 'api', env: { BEIMING_API_URL: url, BEIMING_API_TOKEN: token }, proxyFactory: stubProxyFactory([{ name: 'guide' }], log) });
  t.after(() => Promise.all([filmOnly.close(), bare.close(), apiOnly.close()]));

  const gated = ['beiming_capabilities', 'forma_eval', 'no_such_tool', 'beiming_api_guide'].map(name => call(filmOnly, name, {}));
  assert.deepEqual((await Promise.all(gated)).map(res => [res.error?.code, res.error?.message]), [
    [-32602, '未知工具名称：beiming_capabilities'], [-32602, '未知工具名称：forma_eval'], [-32602, '未知工具名称：no_such_tool'], [-32602, '工具组 api 未启用：beiming_api_guide'],
  ], '不在启用分组内的工具一律 -32602，已配令牌也不误报「未配置」');
  assert.equal(log.length, 0, '被拒的调用不触发任何子进程代理');
  const refused = body(await call(bare, 'beiming_api_guide', {}));
  const raw = JSON.stringify(refused);
  assert.deepEqual([refused.ok, refused.error.code, /BEIMING_API_TOKEN（默认地址 http:\/\/127\.0\.0\.1:8787/.test(refused.error.hint), raw.includes('alice:'), raw.includes('fixture-pw')],
    [false, 'env.api-not-configured', true, false, false], '提示指向令牌并脱敏 URL userinfo');
  assert.deepEqual((await bare.handleMessage(req(2, 'ping'))).result, {}, '拒答后会话保持健康');
  assert.deepEqual(await listNames(apiOnly), ['beiming_api_guide'], 'api 组工具统一加 beiming_api_ 前缀');
  assert.deepEqual(log[0].opts, { name: 'beiming-api', command: process.execPath, args: [path.join(ROOT, 'beiming', 'api', 'cli.mjs'), 'mcp'], cwd: ROOT, env: { BEIMING_API_URL: url, BEIMING_API_TOKEN: token } },
    '凭据只经子进程 env 继承，argv 只有入口与 mcp 子命令');
  assert.deepEqual([text(await call(apiOnly, 'beiming_api_guide', { q: 1 })), (await call(apiOnly, 'beiming_api_nope', {})).error.code], ['guide:undefined', -32602]);
});

test('hub 命名空间防冲突：暴露名撞车时 tools/list 整体报 -32603；能力自查模块未到位时 fail-closed', async t => {
  const clash = createHubSession({ root: ROOT, repoRoot: ROOT, only: 'forma', env: {}, proxyFactory: stubProxyFactory(['eval', 'forma-eval'].map(name => ({ name }))) });
  const broken = createHubSession({ root: ROOT, repoRoot: ROOT, only: 'capabilities', env: {}, collectCapabilities: async () => { throw new Error('probe down'); } });
  const plain = createHubSession({ root: ROOT, repoRoot: ROOT, only: 'capabilities', env: {} });
  t.after(() => Promise.all([clash.close(), broken.close(), plain.close()]));

  const listed = await clash.handleMessage(req(1, 'tools/list'));
  assert.deepEqual([listed.error.code, /MCP 工具名冲突：forma_eval/.test(listed.error.message), (await clash.handleMessage(req(2, 'ping'))).result],
    [-32603, true, {}], 'eval 与 forma-eval 归一后撞名：整单拒绝，且不拖垮会话');
  const res = await call(broken, 'beiming_capabilities', {});
  assert.deepEqual([res.result.isError, body(res).error.code], [true, 'failure.capabilities'], '收集器异常隔离为 isError 工具结果');
  assert.equal((await listNames(plain)).includes('beiming_capabilities'), fs.existsSync(path.join(ROOT, 'tools', 'capabilities.mjs')), '默认收集器只在 tools/capabilities.mjs 到位后才列出');
});

// 假 MCP 服务端：逐行回放 JSON-RPC，把收到的原始帧落盘；按 arguments.mode 模拟慢回包 / RPC 错误 / 噪声行 / 崩溃。
const FAKE_SERVER = `
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const send = o => process.stdout.write(JSON.stringify(o) + '\\n');
for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  appendFileSync(process.argv[2], line + '\\n');
  let msg; try { msg = JSON.parse(line); } catch { continue; }
  if (msg.id === undefined) continue;
  const args = msg.params?.arguments;
  if (msg.method !== 'tools/call') send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', tools: [{ name: 'echo' }] } });
  else if (args.mode === 'rpc') send({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'bad args', data: { why: 'rpc' } } });
  else if (args.mode === 'crash') process.exit(3);
  else {
    if (args.mode === 'noise') process.stdout.write('not json\\n' + JSON.stringify({ jsonrpc: '2.0', id: 999, result: {} }) + '\\n');
    setTimeout(() => send({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: args.mode }] } }), args.delayMs || 0);
  }
}`;

// 在临时目录落一个假 MCP 服务端；t.after 先关代理子进程再删目录（Windows 上目录被占用时删除报 EBUSY）。
function fakeServer(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-proxy-'));
  const script = path.join(dir, 'fake-mcp.mjs');
  const wire = path.join(dir, 'wire.ndjson');
  const proxies = [];
  t.after(async () => {
    await Promise.all(proxies.map(proxy => proxy.close()));
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  fs.writeFileSync(script, FAKE_SERVER);
  return { wire, proxy: opts => { const proxy = createStdioMcpProxy({ name: 'fake-mcp', args: [script, wire], cwd: dir, timeoutMs: 5000, ...opts }); proxies.push(proxy); return proxy; } };
}

test('StdioMcpProxy：懒启动握手与逐行 JSON-RPC 帧、乱序并发按 id 匹配、噪声行与 RPC 错误隔离', { timeout: 30_000 }, async t => {
  const { wire, proxy: mk } = fakeServer(t);
  const proxy = mk({});
  assert.equal(proxy.isRunning(), false, '未发请求前不启动子进程');
  const [slow, fast] = await Promise.all([proxy.callTool('echo', { mode: 'slow', delayMs: 80 }), proxy.callTool('echo', { mode: 'fast' })]);
  assert.deepEqual([slow.content[0].text, fast.content[0].text], ['slow', 'fast'], '慢回包不被先到的快回包顶替');
  await assert.rejects(() => proxy.callTool('echo', { mode: 'rpc' }), err => err.rpcCode === -32602 && err.rpcData?.why === 'rpc' && err.message === 'bad args');
  assert.equal((await proxy.callTool('echo', { mode: 'noise' })).content[0].text, 'noise', '坏 JSON 与无关 id 的帧被忽略');
  const frames = fs.readFileSync(wire, 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(frames.map(frame => [frame.id, frame.method, frame.params?.arguments]), [
    [1, 'initialize', undefined], [undefined, 'notifications/initialized', undefined], [2, 'tools/call', { mode: 'slow', delayMs: 80 }], [3, 'tools/call', { mode: 'fast' }],
    [4, 'tools/call', { mode: 'rpc' }], [5, 'tools/call', { mode: 'noise' }],
  ], '逐行 JSON 帧：请求 id 单调递增、通知不带 id、参数原样转发');
  assert.deepEqual([frames[0].jsonrpc, frames[0].params],
    ['2.0', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'beiming-mcp-hub', version: '1.0.0' } }]);
});

test('StdioMcpProxy：超时与子进程崩溃时拒绝未决请求并可恢复，close() 幂等收尾且不留孤儿进程', { timeout: 30_000 }, async t => {
  const { proxy: mk } = fakeServer(t);
  const proxy = mk({});
  await assert.rejects(() => proxy.callTool('echo', { mode: 'late', delayMs: 400 }, { timeoutMs: 50 }), /超时（50 ms）/);
  assert.deepEqual([proxy.isRunning(), (await proxy.callTool('echo', { mode: 'alive' })).content[0].text], [true, 'alive'], '单个请求超时不杀子进程');
  const crashed = proxy.pid();
  await assert.rejects(() => proxy.callTool('echo', { mode: 'crash' }), /意外退出（code=3, signal=null）/);
  assert.deepEqual([proxy.isRunning(), alive(crashed)], [false, false], '崩溃后状态清空且子进程已退出');
  assert.equal((await proxy.callTool('echo', { mode: 'reborn' })).content[0].text, 'reborn', '异常退出后下次调用重建子进程');

  const pid = proxy.pid();
  await proxy.close();
  await proxy.close();
  assert.deepEqual([proxy.isRunning(), proxy.pid(), alive(pid)], [false, null, false], 'close() 幂等且不留孤儿进程');
  await assert.rejects(() => proxy.callTool('echo', { mode: 'x' }), /已关闭/);
  const missing = mk({ name: 'missing', command: path.join(os.tmpdir(), 'no-such-binary') });
  await assert.rejects(() => missing.listTools(), /启动失败/);
  assert.equal(missing.isRunning(), false);
});

test('hub CLI 真实子进程：逐行 JSON-RPC，坏 JSON 报 -32700 后继续服务，stdin EOF 后退出 0', { timeout: 30_000 }, async t => {
  const child = spawn(process.execPath, [HUB_BIN, '--only', 'film'], { cwd: ROOT, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  let stderr = '';
  child.stdin.on('error', () => {});
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => { stderr += chunk; });
  const exited = once(child, 'exit');
  exited.catch(() => {});
  const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
  t.after(async () => {
    for (const stream of [child.stdin, child.stdout, child.stderr]) { try { stream.destroy(); } catch { /* 清理阶段忽略已关闭流 */ } }
    if (child.exitCode === null && child.signalCode === null && child.pid) await killTree(child.pid, { graceMs: 500, forceWaitMs: 1000 });
  });

  const lines = rl[Symbol.asyncIterator]();
  child.stdin.write(`${JSON.stringify(req(1, 'initialize'))}\n{\n${[req(2, 'tools/list'), req(3, 'tools/call', { name: 'film_paint_approve' })].map(JSON.stringify).join('\n')}\n`);
  const got = [];
  for (let i = 0; i < 4; i++) got.push(JSON.parse((await lines.next()).value));
  const byId = new Map(got.map(msg => [msg.id, msg]));
  assert.equal(byId.get(1)?.result?.serverInfo.name, 'beiming', stderr);
  assert.deepEqual([byId.get(null)?.id, byId.get(null)?.error.code, byId.get(2)?.result?.tools.map(tool => tool.name), byId.get(3)?.result?.isError],
    [null, -32700, FILM_TOOLS, true], stderr);
  child.stdin.end();
  assert.deepEqual(await exited, [0, null], stderr);
});
