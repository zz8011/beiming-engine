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
import { ALL_GROUPS, createHubSession, DEFAULT_GROUPS, parseGroups } from '../../tools/mcp/hub.mjs';
import { createStdioMcpProxy } from '../../tools/mcp/lib/stdio-proxy.mjs';
import { killTree } from '../../tools/film/lib/proc.mjs';

export const BEIMING_TEST_SERIAL = '拉起 stdio MCP 子进程并校验并发退出与清理';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const HUB_BIN = path.join(ROOT, 'tools', 'mcp', 'hub.mjs');
const PKG_VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;

const req = (id, method, params = {}) => ({ jsonrpc: '2.0', id, method, params });

function cleanApiEnv(base = process.env) {
  const env = { ...base };
  for (const key of Object.keys(env)) {
    const upper = key.toUpperCase();
    if (upper === 'BEIMING_API_TOKEN' || upper === 'BEIMING_API_URL') delete env[key];
  }
  return env;
}

test('CLI --help 无副作用退出 0，非法 --only 返回退出码 2', () => {
  const help = spawnSync(process.execPath, [HUB_BIN, '--help'], { encoding: 'utf8', timeout: 10000, windowsHide: true });
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /用法/);
  assert.match(help.stdout, /退出码/);
  assert.match(help.stdout, /--include-api/);

  const bad = spawnSync(process.execPath, [HUB_BIN, '--only', 'bogus', '--json'], { encoding: 'utf8', timeout: 10000, windowsHide: true });
  assert.equal(bad.status, 2);
  const env = JSON.parse(bad.stdout);
  assert.equal(env.ok, false);
  assert.equal(env.exitCode, 2);
});

test('parseGroups 按环境变量与选项准确判定启用工具组', () => {
  assert.deepEqual(parseGroups({ env: {} }), [...DEFAULT_GROUPS]);
  assert.deepEqual(parseGroups({ includeApi: true, env: {} }), [...ALL_GROUPS]);
  assert.deepEqual(parseGroups({ env: { BEIMING_API_TOKEN: 'bma_test_token' } }), [...ALL_GROUPS]);
  assert.deepEqual(parseGroups({ only: 'capabilities,film', env: { BEIMING_API_TOKEN: 'bma_x' } }), ['capabilities', 'film']);
});

test('默认模式：initialize、ping、10 个无冲突工具（严禁含 paint-approve）及错误码', { timeout: 30_000 }, async t => {
  const cleanEnv = cleanApiEnv();
  const hub = createHubSession({ root: ROOT, repoRoot: ROOT, env: cleanEnv });
  t.after(() => hub.close());

  const init = await hub.handleMessage(req(1, 'initialize', { capabilities: {} }));
  assert.deepEqual(init, {
    jsonrpc: '2.0',
    id: 1,
    result: {
      protocolVersion: '2024-11-05',
      capabilities: { tools: {} },
      serverInfo: { name: 'beiming', version: PKG_VERSION },
    },
  });
  assert.equal(await hub.handleMessage({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);
  assert.deepEqual((await hub.handleMessage(req(2, 'ping'))).result, {});
  assert.equal((await hub.handleMessage(null)).error.code, -32600);
  assert.equal((await hub.handleMessage(req(3, 'unknown/method'))).error.code, -32601);
  assert.equal((await hub.handleMessage(req(4, 'tools/call', { name: 'no_such_tool' }))).error.code, -32602);

  const listed = await hub.handleMessage(req(5, 'tools/list'));
  const names = listed.result.tools.map(tool => tool.name);
  assert.equal(names.length, 10, JSON.stringify(names));
  assert.equal(new Set(names).size, 10, '工具名不得重名');
  assert.deepEqual(names, [
    'beiming_capabilities',
    'film_job_status',
    'film_job_cancel',
    'film_paint_plan',
    'film_paint_act',
    'film_paint_status',
    'forma_eval',
    'forma_inspect',
    'forma_tx',
    'forma_export',
  ]);
  for (const forbidden of ['film_paint_approve', 'paint_approve', 'paint-approve']) {
    assert.ok(!names.includes(forbidden), `MCP 不得暴露 ${forbidden}`);
  }
});

test('实时调用 beiming_capabilities、forma_eval/forma_inspect（真实 WASM）、film 委托与审批拒答', { timeout: 30_000 }, async t => {
  const cleanEnv = cleanApiEnv();
  const hub = createHubSession({
    root: ROOT,
    repoRoot: ROOT,
    env: cleanEnv,
    collectCapabilities: async ({ probeLoopback }) => ({
      schemaVersion: 1,
      root: ROOT,
      probedLoopback: probeLoopback,
      canDo: [{ id: 'geometry.forma-3d', available: true }],
      cannotDo: [{ id: 'no-agent-self-approve' }],
      mcp: { recommended: 'node tools/mcp/hub.mjs' },
      summary: { ready: 1, total: 1 },
    }),
  });
  t.after(() => hub.close());

  // 1. beiming_capabilities 正常与非法参数
  const cap = await hub.handleMessage(req(10, 'tools/call', { name: 'beiming_capabilities', arguments: { probeLoopback: false } }));
  assert.equal(cap.result.isError, false);
  const capBody = JSON.parse(cap.result.content[0].text);
  assert.equal(capBody.schemaVersion, 1);
  assert.equal(capBody.probedLoopback, false);
  assert.equal((await hub.handleMessage(req(11, 'tools/call', { name: 'beiming_capabilities', arguments: { bogus: 1 } }))).error.code, -32602);

  // 2. forma_eval + forma_inspect 真实 WASM 建模调用
  const ev = await hub.handleMessage(req(12, 'tools/call', {
    name: 'forma_eval',
    arguments: { code: 'cube = box(1, 1, 1)' },
  }));
  assert.equal(ev.result.isError, false, JSON.stringify(ev));
  const insp = await hub.handleMessage(req(13, 'tools/call', {
    name: 'forma_inspect',
    arguments: { part: 'cube' },
  }));
  assert.equal(insp.result.isError, false, JSON.stringify(insp));
  assert.match(insp.result.content[0].text, /cube/);

  // 3. film_paint_approve 显式拒答（严禁 agent 自批花钱）
  const approve = await hub.handleMessage(req(14, 'tools/call', { name: 'film_paint_approve', arguments: {} }));
  assert.equal(approve.result.isError, true);
  assert.equal(JSON.parse(approve.result.content[0].text).error.code, 'auth.human-approval-required');

  // 4. film_job_status 委托到 server.mjs（保留真实信封错误码）
  const job = await hub.handleMessage(req(15, 'tools/call', {
    name: 'film_job_status',
    arguments: { filmDir: '.', jobId: '00000000-0000-4000-8000-000000000000' },
  }));
  assert.equal(job.result.isError, true);
  assert.equal(JSON.parse(job.result.content[0].text).error.code, 'usage.no-such-job');
});

test('默认注入真实 tools/capabilities.mjs：返回完整能力清单且绝不泄漏令牌', { timeout: 60_000 }, async t => {
  const secret = 'bma_secret_do_not_leak_in_mcp_hub_123456';
  const hub = createHubSession({
    root: ROOT,
    repoRoot: ROOT,
    only: 'capabilities',
    env: { ...process.env, BEIMING_API_TOKEN: secret, BEIMING_API_URL: 'http://127.0.0.1:8787' },
  });
  t.after(() => hub.close());

  const res = await hub.handleMessage(req(16, 'tools/call', { name: 'beiming_capabilities', arguments: { probeLoopback: false } }));
  assert.equal(res.result.isError, false);
  const raw = res.result.content[0].text;
  assert.ok(!raw.includes(secret), 'MCP 响应绝不能泄漏 BEIMING_API_TOKEN 原文');
  const body = JSON.parse(raw);
  assert.equal(body.schemaVersion, 1);
  assert.ok(Array.isArray(body.canDo) && body.canDo.length >= 10);
  assert.ok(Array.isArray(body.cannotDo) && body.cannotDo.length >= 4);
  assert.equal(body.probedLoopback, false);
});

test('--include-api 暴露 33 个无冲突工具，未配置令牌调用 beiming_api_* 返回清晰启动指引且不崩溃', { timeout: 30_000 }, async t => {
  const cleanEnv = cleanApiEnv();
  const hub = createHubSession({ root: ROOT, repoRoot: ROOT, env: cleanEnv, includeApi: true });
  t.after(() => hub.close());

  const listed = await hub.handleMessage(req(20, 'tools/list'));
  const names = listed.result.tools.map(tool => tool.name);
  assert.equal(names.length, 33, `期望 1 + 5 + 4 + 23 = 33，实际 ${names.length}`);
  assert.equal(new Set(names).size, 33, '33 个工具不得重名');
  assert.ok(names.includes('beiming_api_guide'));
  assert.ok(names.includes('beiming_api_cards_search'));
  assert.ok(!names.includes('film_paint_approve'));

  const refused = await hub.handleMessage(req(21, 'tools/call', { name: 'beiming_api_guide', arguments: {} }));
  assert.equal(refused.result.isError, true);
  const body = JSON.parse(refused.result.content[0].text);
  assert.equal(body.error.code, 'env.api-not-configured');
  assert.match(body.error.hint, /BEIMING_API_TOKEN/);

  // 拒答后中枢保持健康，ping 仍正常
  assert.deepEqual((await hub.handleMessage(req(22, 'ping'))).result, {});
});

test('StdioMcpProxy 支持并发乱序响应，且子进程意外退出时立即拒绝未决调用并允许恢复', { timeout: 30_000 }, async t => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-proxy-test-'));
  let proxy = null;
  // node:test 的 t.after 按 FIFO 执行且首钩子抛错会中止后续钩子：
  // 必须先关闭以 tmpDir 为 cwd 的子进程，再删临时目录，否则 Windows NTFS 报 EBUSY 会跳过 proxy.close() 导致子进程常驻卡死。
  t.after(async () => {
    try {
      await proxy?.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });

  const fakeScript = path.join(tmpDir, 'fake-mcp.mjs');
  fs.writeFileSync(fakeScript, `
import { createInterface } from 'node:readline';
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = o => process.stdout.write(JSON.stringify(o) + '\\n');
for await (const line of rl) {
  if (!line.trim()) continue;
  const msg = JSON.parse(line);
  if (msg.id === undefined) continue;
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'fake', version: '0.1.0' } } });
  } else if (msg.method === 'tools/list') {
    send({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'echo', description: 'echo', inputSchema: { type: 'object' } }] } });
  } else if (msg.method === 'tools/call') {
    const args = msg.params?.arguments ?? {};
    if (args.crash) { process.stderr.write('boom'); process.exit(1); }
    const delay = Number(args.delayMs || 0);
    setTimeout(() => {
      send({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: String(args.tag) }], isError: false } });
    }, delay);
  }
}
`, 'utf8');

  proxy = createStdioMcpProxy({ name: 'fake-mcp', args: [fakeScript], cwd: tmpDir, timeoutMs: 5000 });

  // 并发发送慢请求与快请求，验证按单调 id 精确匹配乱序返回
  const [slow, fast] = await Promise.all([
    proxy.callTool('echo', { tag: 'first-slow', delayMs: 90 }),
    proxy.callTool('echo', { tag: 'second-fast', delayMs: 5 }),
  ]);
  assert.equal(slow.content[0].text, 'first-slow');
  assert.equal(fast.content[0].text, 'second-fast');

  // 子进程意外退出：未决请求立刻 reject 且状态清空
  await assert.rejects(() => proxy.callTool('echo', { crash: true }), /意外退出/);
  assert.equal(proxy.isRunning(), false);

  // 异常退出后，下一次调用能干净重建子进程
  const recovered = await proxy.callTool('echo', { tag: 'after-restart', delayMs: 0 });
  assert.equal(recovered.content[0].text, 'after-restart');
});

test('stdio 真实子进程端到端交互：并发查询、坏 JSON 报错与 stdin EOF 干净收尾', { timeout: 30_000 }, async t => {
  const cleanEnv = cleanApiEnv();
  const child = spawn(process.execPath, [HUB_BIN, '--only', 'capabilities,film,forma'], {
    cwd: ROOT,
    env: cleanEnv,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    timeout: 30_000,
    killSignal: 'SIGKILL',
  });
  let stderr = '';
  child.stdin.on('error', () => {});
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => { stderr += chunk; });
  const exitPromise = once(child, 'exit');
  exitPromise.catch(() => {});
  const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
  t.after(async () => {
    try { rl.close(); } catch { /* 清理阶段忽略已关闭流 */ }
    if (child.exitCode === null && child.signalCode === null && child.pid) {
      await killTree(child.pid, { graceMs: 500, forceWaitMs: 1000 });
    }
    try { child.stdin?.destroy(); } catch { /* 清理阶段忽略已关闭流 */ }
    try { child.stdout?.destroy(); } catch { /* 清理阶段忽略已关闭流 */ }
    try { child.stderr?.destroy(); } catch { /* 清理阶段忽略已关闭流 */ }
    child.unref?.();
    if (child.exitCode === null && child.signalCode === null) {
      let timer;
      try {
        await Promise.race([
          exitPromise,
          new Promise(r => { timer = setTimeout(r, 1000); timer.unref?.(); }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    }
  });

  const lines = rl[Symbol.asyncIterator]();
  child.stdin.write([req(1, 'initialize'), req(2, 'tools/list')].map(m => JSON.stringify(m)).join('\n') + '\n');
  const first = JSON.parse((await lines.next()).value);
  const second = JSON.parse((await lines.next()).value);
  const byId = new Map([[first.id, first], [second.id, second]]);
  assert.equal(byId.get(1).result.serverInfo.name, 'beiming', stderr);
  assert.equal(byId.get(2).result.tools.length, 10, stderr);

  // 坏 JSON 触发 -32700，进程继续服务
  child.stdin.write('{\n');
  const parseErr = JSON.parse((await lines.next()).value);
  assert.equal(parseErr.error.code, -32700, stderr);

  // stdin EOF 后进程及全部代理子进程干净退出
  child.stdin.end();
  assert.deepEqual(await exitPromise, [0, null], stderr);
});

test('H-01/H-03 回归：绝不经 argv 传令牌、脱敏 URL userinfo、--only 禁组报 -32602 且并发加载无竞态', { timeout: 30_000 }, async t => {
  const hubs = [];
  t.after(() => Promise.allSettled(hubs.map(h => h.close())));

  // 1. H-01: 验证 getApiProxy 绝不在 argv 里传递 --token / --url 或任何凭据原文
  const captured = [];
  const secretToken = 'bma_super_secret_argv_check_999';
  const stubHub = createHubSession({
    root: ROOT,
    repoRoot: ROOT,
    only: 'api',
    env: { ...cleanApiEnv(), BEIMING_API_URL: 'http://alice:hunter2@127.0.0.1:8787', BEIMING_API_TOKEN: secretToken },
    proxyFactory: opts => {
      captured.push(opts);
      return {
        listTools: async () => [{ name: 'guide', description: 'guide', inputSchema: { type: 'object' } }],
        callTool: async () => ({ content: [{ type: 'text', text: '{}' }], isError: false }),
        close: async () => {},
      };
    },
  });
  hubs.push(stubHub);
  const listRes = await stubHub.handleMessage(req(30, 'tools/list'));
  assert.deepEqual(listRes.result.tools.map(x => x.name), ['beiming_api_guide']);
  assert.equal(captured.length, 1);
  assert.ok(!captured[0].args.includes('--token'), '不得通过 --token 命令行参数传令牌');
  assert.ok(!captured[0].args.includes('--url'), '不得通过 --url 命令行参数暴露潜在凭据 URL');
  assert.ok(!captured[0].args.some(a => String(a).includes(secretToken)), 'argv 不得包含令牌原文');
  assert.ok(!captured[0].args.some(a => String(a).includes('hunter2')), 'argv 不得包含 URL 密码');

  // 2. H-01: 未设令牌但 URL 带 user:pass 时，提示文本脱敏掉 userinfo
  const unauthHub = createHubSession({
    root: ROOT,
    repoRoot: ROOT,
    only: 'capabilities',
    env: { ...cleanApiEnv(), BEIMING_API_URL: 'http://alice:hunter2@127.0.0.1:8787', BEIMING_API_TOKEN: '' },
  });
  hubs.push(unauthHub);
  const unauth = await unauthHub.handleMessage(req(31, 'tools/call', { name: 'beiming_api_guide', arguments: {} }));
  assert.equal(unauth.result.isError, true);
  assert.ok(!unauth.result.content[0].text.includes('hunter2'), '错误提示不得泄漏 URL 密码');
  assert.ok(!unauth.result.content[0].text.includes('alice:'), '错误提示不得泄漏 URL 用户名');

  // 3. H-03: 已配令牌但 --only 排除 api 组时返回 -32602，不误报「未配置令牌」
  const restrictedHub = createHubSession({
    root: ROOT,
    repoRoot: ROOT,
    only: 'capabilities,film',
    env: { ...cleanApiEnv(), BEIMING_API_URL: 'http://127.0.0.1:8787', BEIMING_API_TOKEN: secretToken },
  });
  hubs.push(restrictedHub);
  const disabled = await restrictedHub.handleMessage(req(32, 'tools/call', { name: 'beiming_api_guide', arguments: {} }));
  assert.equal(disabled.error.code, -32602);
  assert.match(disabled.error.message, /未启用/);

  // 4. H-03: 全新会话同时并发发起 tools/list 与 tools/call(forma_eval) 无竞态
  const cleanEnv = cleanApiEnv();
  const raceHub = createHubSession({ root: ROOT, repoRoot: ROOT, only: 'forma', env: cleanEnv });
  hubs.push(raceHub);
  const [rList, rEval] = await Promise.all([
    raceHub.handleMessage(req(33, 'tools/list')),
    raceHub.handleMessage(req(34, 'tools/call', { name: 'forma_eval', arguments: { code: 'b = box(1, 1, 1)' } })),
  ]);
  assert.equal(rList.result.tools.length, 4);
  assert.equal(rEval.result.isError, false, JSON.stringify(rEval));
});
