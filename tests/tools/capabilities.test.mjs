import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  collectCapabilities,
  DOMAINS,
  formatCapabilitiesHuman,
  parseLoopbackUrl,
  probeLoopbackEndpoint,
} from '../../tools/capabilities.mjs';
import { checkFfmpeg } from '../../tools/env/lib/checks.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CLI = path.join(ROOT, 'tools', 'capabilities.mjs');

function runCapabilitiesCli(args, env = process.env) {
  return spawnSync(process.execPath, [CLI, ...args], {
    cwd: ROOT,
    env,
    encoding: 'utf8',
    timeout: 30_000,
    windowsHide: true,
  });
}

test('CLI 契约：--help 退出 0，未知参数退出 2 且 --json 输出 C2 信封，非法 --only 退出 2', () => {
  const help = runCapabilitiesCli(['--help']);
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /用法/);
  assert.match(help.stdout, /退出码/);
  assert.doesNotMatch(help.stdout, /——|—/);

  const badFlag = runCapabilitiesCli(['--no-such-flag', '--json']);
  assert.equal(badFlag.status, 2);
  const badEnv = JSON.parse(badFlag.stdout);
  assert.equal(badEnv.schemaVersion, 1);
  assert.equal(badEnv.ok, false);
  assert.equal(badEnv.exitCode, 2);
  assert.equal(badEnv.command, 'capabilities');
  assert.equal(badEnv.error.code, 'usage.unknown-option');

  const badDomain = runCapabilitiesCli(['--only', 'nonexistent-domain', '--json']);
  assert.equal(badDomain.status, 2);
  const domEnv = JSON.parse(badDomain.stdout);
  assert.equal(domEnv.ok, false);
  assert.equal(domEnv.error.code, 'usage.bad-domain');
});

test('离线默认 --json 输出完整能力与边界结构，且不含本机主目录路径或破折号', () => {
  const r = runCapabilitiesCli(['--json']);
  assert.equal(r.status, 0, r.stderr);
  const envObj = JSON.parse(r.stdout);
  assert.equal(envObj.schemaVersion, 1);
  assert.equal(envObj.ok, true);
  assert.equal(envObj.exitCode, 0);
  assert.equal(envObj.command, 'capabilities');
  assert.deepEqual(envObj.outputs, []);

  const { data } = envObj;
  assert.equal(data.schemaVersion, 1);
  assert.equal(data.root, '.');
  assert.equal(data.probedLoopback, false);
  assert.equal(data.canDo.length, 11);
  assert.equal(data.cannotDo.length, 5);
  assert.equal(
    data.summary.ready + data.summary.partial + data.summary.unavailable,
    data.summary.total,
  );
  assert.equal(data.summary.total, data.canDo.length);

  const presentDomains = new Set(data.canDo.map(item => item.domain));
  for (const d of DOMAINS) assert.ok(presentDomains.has(d), `缺少能力域 ${d}`);

  assert.equal(data.mcp.recommended, 'node tools/mcp/hub.mjs');
  assert.deepEqual(
    data.mcp.servers.map(s => s.name),
    ['beiming', 'beiming-film', 'forma-mcp', 'beiming-api'],
  );

  // 不含破折号、不含本机绝对路径
  assert.doesNotMatch(r.stdout, /——|—/);
  const home = os.homedir();
  if (home && home.length > 3) {
    assert.ok(!r.stdout.includes(home), 'JSON 输出不得泄露本机主目录绝对路径');
  }
});

test('人类可读表格输出与 --only 过滤无破折号且不含本机绝对路径', () => {
  const filtered = runCapabilitiesCli(['--only', 'render,geometry3d', '--json']);
  assert.equal(filtered.status, 0, filtered.stderr);
  const envObj = JSON.parse(filtered.stdout);
  assert.equal(envObj.data.canDo.length, 7);
  assert.ok(envObj.data.canDo.every(item => item.domain === 'render' || item.domain === 'geometry3d'));

  const human = runCapabilitiesCli([]);
  assert.equal(human.status, 0, human.stderr);
  assert.match(human.stdout, /北冥仓库 · 能力与边界自查/);
  assert.match(human.stdout, /node tools\/mcp\/hub\.mjs/);
  assert.doesNotMatch(human.stdout, /——|—/);
  const home = os.homedir();
  if (home && home.length > 3) {
    assert.ok(!human.stdout.includes(home), '人类输出不得泄露本机主目录绝对路径');
  }
});

test('最小沙盒目录（缺 beiming/ 与 packages/）下 collectCapabilities 安全退化不抛错', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-cap-sandbox-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const data = await collectCapabilities({
    root: tmp,
    env: {},
    probeLoopback: false,
  });

  assert.equal(data.schemaVersion, 1);
  assert.equal(data.root, '.');
  assert.equal(data.canDo.length, 11);
  const forma = data.canDo.find(c => c.id === 'geometry.forma-3d');
  const api = data.canDo.find(c => c.id === 'control.beiming-api');
  assert.equal(forma.status, 'unavailable');
  assert.equal(api.status, 'unavailable');
  const human = formatCapabilitiesHuman(data);
  assert.doesNotMatch(human, /——|—/);
});

test('注入桩验证 ready / partial / unavailable 状态分类', async () => {
  const stubChecks = {
    specLoaded: true,
    node: { status: 'pass', found: '25.6.0' },
    npm: { status: 'pass', found: 'ok' },
    playwright: { status: 'pass', found: '1.63.0' },
    headlessShell: { status: 'pass', found: 'ok' },
    offscreenDeps: { status: 'info', found: 'missing' },
    ffmpeg: { status: 'pass', found: '8.0.1' },
    ffprobe: { status: 'pass', found: '8.0.1' },
    ffmpegComponents: { status: 'pass', found: 'ok' },
    python: { status: 'fail', found: 'missing' },
    pythonPackages: { status: 'fail', found: 'missing' },
    raea: { status: 'info', found: 'missing' },
    pathtrace: { status: 'info', found: 'missing' },
    blender: { status: 'pass', found: 'Blender 5.2.3' },
  };
  const data = await collectCapabilities({
    root: ROOT,
    env: {},
    checks: stubChecks,
    probeLoopback: false,
  });
  const byId = new Map(data.canDo.map(item => [item.id, item]));
  assert.equal(byId.get('route.a-webgl').status, 'partial');
  assert.equal(byId.get('route.b-native').status, 'partial');
  assert.equal(byId.get('route.d-pathtrace').status, 'unavailable');
  assert.equal(byId.get('render.offscreen-webgpu').status, 'partial');
  assert.equal(byId.get('audio.deterministic-stack').status, 'unavailable');
  assert.equal(byId.get('dcc.sync').details.blenderVersion, '5.2.3');
});

test('非回环地址与非 http 协议严格拒探（绝不发起网络请求）', async () => {
  assert.equal(parseLoopbackUrl('http://127.0.0.1:8188', 'http://127.0.0.1:8188').ok, true);
  for (const url of ['http://localhost:8080', 'http://user@127.0.0.1', 'http://127.0.0.1/?', 'http://[::1]/#']) {
    assert.equal(parseLoopbackUrl(url).ok, false, url);
  }
  const v6 = parseLoopbackUrl('http://[::1]:8188', 'http://127.0.0.1:8188');
  assert.equal(v6.ok, true);
  assert.equal(v6.hostname, '::1');
  assert.equal(v6.origin, 'http://[::1]:8188');

  let called = 0;
  const spyProbe = async () => {
    called += 1;
    throw new Error('non-loopback URL must never trigger probeHttp');
  };

  const ext = await probeLoopbackEndpoint('https://example.com', {
    defaultUrl: 'http://127.0.0.1:8188',
    probeHttp: spyProbe,
  });
  assert.equal(ext.probed, false);
  assert.equal(ext.skipped, 'unsupported-protocol');

  const lan = await probeLoopbackEndpoint('http://198.51.100.50:8080', {
    defaultUrl: 'http://127.0.0.1:8080',
    probeHttp: spyProbe,
  });
  assert.equal(lan.probed, false);
  assert.equal(lan.skipped, 'non-loopback');
  assert.equal(called, 0);
});

// timeoutMs 是看门狗：到点还没自己退出就用 SIGTERM 结束，结果里的 signal 会记下这一点
function runCapabilitiesCliAsync(args, env = process.env, { timeoutMs = 30_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      cwd: ROOT,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: timeoutMs,
      windowsHide: true,
    });
    const out = [];
    const err = [];
    child.stdout.on('data', chunk => out.push(chunk));
    child.stderr.on('data', chunk => err.push(chunk));
    child.once('error', reject);
    child.once('close', (status, signal) => {
      resolve({
        status,
        signal,
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: Buffer.concat(err).toString('utf8'),
      });
    });
  });
}

// ── 回环探测用的小工具 ──
// 起在随机回环端口上，并登记「测试结束即关闭」；open 是服务端还没断开的连接
async function serve(t, server) {
  const open = new Set();
  const port = await new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
  server.on('connection', socket => {
    open.add(socket);
    socket.on('close', () => open.delete(socket));
  });
  t.after(() => new Promise(resolve => {
    for (const socket of open) socket.destroy();
    server.close(resolve);
  }));
  return { port, open };
}
// 对端一直往外写、直到客户端断开才停的流式（SSE）服务
const endlessStreamServer = () => http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const ticker = setInterval(() => { if (!res.destroyed) res.write('data: tick\n\n'); }, 50);
  res.on('close', () => clearInterval(ticker));
});
// timeoutMs 内等到条件成立返回 true
const waitFor = async (condition, timeoutMs = 3000) => {
  for (const end = Date.now() + timeoutMs; !condition() && Date.now() < end; ) await new Promise(resolve => setTimeout(resolve, 10));
  return condition();
};
// 悬空看门狗：到点还没结果就让哨兵值胜出；不 ref，等不到也不会拖住本进程退出
const unsettledAfter = ms => new Promise(resolve => { setTimeout(resolve, ms, 'unsettled').unref(); });
// 本进程还活着的 TCP socket 数：探测结束后必须回到探测前，不许残留客户端连接
const liveTcpSockets = () => process.getActiveResourcesInfo().filter(name => name === 'TCPSocketWrap').length;

// 全部通过的轻量检查桩；把其中一项换成 fail 即可模拟「只缺那一样」
const readyChecks = () => Object.fromEntries([
  'node', 'npm', 'playwright', 'headlessShell', 'offscreenDeps', 'ffmpeg', 'ffprobe', 'ffmpegComponents', 'python', 'pythonPackages', 'raea', 'pathtrace', 'blender',
].map(key => [key, { status: 'pass', found: 'ok' }]));
const collectById = async opts => new Map(
  (await collectCapabilities({ root: ROOT, probeLoopback: false, ...opts })).canDo.map(item => [item.id, item]),
);

test('CLI 入口契约：--help 的用法与示例只写 node tools/capabilities.mjs，不引用没在 package.json 注册的 npm run capabilities', () => {
  const help = runCapabilitiesCli(['--help']);
  assert.equal(help.status, 0, help.stderr);
  assert.doesNotMatch(help.stdout, /npm run capabilities/);
  assert.match(help.stdout, /用法：node tools\/capabilities\.mjs\n/);
  assert.match(help.stdout, /示例：\n {2}node tools\/capabilities\.mjs\n/);
});

test('FFmpeg 版本、ffprobe 版本、FFmpeg 组件（libx264）缺任何一项都不算就绪，各渲染路线缺项报 ffmpeg', async () => {
  const baseline = await collectById({ env: {}, checks: readyChecks() });
  assert.equal(baseline.get('route.b-native').status, 'ready', '基线：三项都在才算就绪');

  for (const missing of ['ffmpeg', 'ffprobe', 'ffmpegComponents']) {
    const byId = await collectById({ env: {}, checks: { ...readyChecks(), [missing]: { status: 'fail', found: 'missing' } } });
    const routes = ['route.a-webgl', 'route.b-native', 'route.c-style', 'route.d-pathtrace'].map(id => byId.get(id));
    assert.ok(routes.every(cap => !cap.available && cap.missing.includes('ffmpeg')), `只缺 ${missing}：四条渲染路线都要报缺 ffmpeg，且不得标成可用`);
    assert.equal(byId.get('render.offscreen-webgpu').details.ffmpegReady, false, `只缺 ${missing} 时 ffmpegReady 要为 false`);
    assert.ok(byId.get('audio.deterministic-stack').missing.includes('ffmpeg'), `只缺 ${missing} 时音频管线的缺项里要报 ffmpeg`);
  }
});

test('dcc.sync 的 blenderLiveReady 只认 BEIMING_DCC_BLENDER_BIN 指向的、存在的绝对路径 Blender 程序本身', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-cap-dcc-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = name => path.join(dir, name);
  for (const name of ['blender', 'notblender', 'Blender.exe']) fs.writeFileSync(file(name), '');
  fs.mkdirSync(file('blender-dir'));
  const dcc = async env => (await collectById({ env, checks: readyChecks() })).get('dcc.sync');

  // PATH / BEIMING_BLENDER 上有 Blender 不算：sync --live 只读 BEIMING_DCC_BLENDER_BIN
  const viaPath = await dcc({ BEIMING_BLENDER: file('blender') });
  assert.equal(viaPath.details.blenderLiveReady, false, '只有 PATH / BEIMING_BLENDER 时不得报 live 就绪');
  assert.equal(viaPath.details.dccBlenderEnvConfigured, false);
  assert.match(viaPath.fix.join(' ; '), /BEIMING_DCC_BLENDER_BIN.*完整路径/, '修复提示要与 sync 的真实校验一致：设置 BEIMING_DCC_BLENDER_BIN 为程序本身的完整路径');

  // 相对路径、不存在的路径、不是 Blender 的程序、不是文件：一律不就绪
  for (const bin of ['blender', file('missing', 'blender'), file('notblender'), file('blender-dir')]) {
    const cap = await dcc({ BEIMING_DCC_BLENDER_BIN: bin });
    assert.equal(cap.details.blenderLiveReady, false, `${bin} 不该算就绪`);
    assert.equal(cap.details.dccBlenderEnvConfigured, true);
    assert.match(cap.fix.join(' ; '), /完整路径/, `${bin} 不合法时要给出修复提示`);
  }

  // 存在的绝对路径且 basename 是 blender*（Windows 的 .exe 也认）才算就绪，且不再给修复提示
  for (const bin of [file('blender'), file('Blender.exe')]) {
    const cap = await dcc({ BEIMING_DCC_BLENDER_BIN: bin });
    assert.equal(cap.details.blenderLiveReady, true, `${bin} 该算就绪`);
    assert.deepEqual(cap.fix, []);
  }
});

test('回环探测：流式 / SSE 响应体拿到响应头即断开，探测后不残留 socket', async t => {
  const { port, open } = await serve(t, endlessStreamServer());
  const socketsBefore = liveTcpSockets();

  const probed = await probeLoopbackEndpoint(`http://127.0.0.1:${port}`, {});
  assert.deepEqual([probed.reachable, probed.statusCode], [true, 200]);
  assert.ok(
    await waitFor(() => liveTcpSockets() <= socketsBefore && open.size === 0),
    `探测结束后残留 TCP socket：本进程多出 ${liveTcpSockets() - socketsBefore} 条，服务端未断开 ${open.size} 条`,
  );
});

test('回环探测：对端是流式 / SSE 响应时 CLI 子进程自己退出，不被响应体拖住', async t => {
  const { port, open } = await serve(t, endlessStreamServer());
  const stream = `http://127.0.0.1:${port}`;
  const r = await runCapabilitiesCliAsync(['--probe-loopback', '--json'], { ...process.env, BEIMING_API_URL: stream, BEIMING_PAINT_LOCAL_URL: stream }, { timeoutMs: 20_000 });

  assert.equal(r.signal, null, 'CLI 子进程没能自己退出（被看门狗 SIGTERM 结束）：流式响应体占住了事件循环');
  assert.equal(r.status, 0, r.stderr);
  const api = JSON.parse(r.stdout).data.canDo.find(c => c.id === 'control.beiming-api');
  assert.equal(api.details.loopbackProbe.statusCode, 200);
  assert.ok(await waitFor(() => open.size === 0), `CLI 退出后服务端还有 ${open.size} 条连接没断`);
});

test('回环探测：对端回 101 Switching Protocols 并保持长连接时立即 settle，不悬空', async t => {
  const { port, open } = await serve(t, net.createServer(socket => {
    socket.on('error', () => {});
    // 读掉对端的请求：缓冲里有数据没消费时，对端断开也不会走到 end / close
    socket.resume();
    socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n');
  }));
  const socketsBefore = liveTcpSockets();

  const outcome = await Promise.race([probeLoopbackEndpoint(`http://127.0.0.1:${port}`, {}), unsettledAfter(2000)]);
  assert.notEqual(outcome, 'unsettled', '101 Switching Protocols 之后探测的 Promise 一直不 settle');
  assert.deepEqual([outcome.reachable, outcome.statusCode], [true, 101]);
  assert.ok(
    await waitFor(() => liveTcpSockets() <= socketsBefore && open.size === 0),
    `协议切换后的连接没拆掉：本进程多出 ${liveTcpSockets() - socketsBefore} 条 TCP socket，服务端未断开 ${open.size} 条`,
  );
});

test('回环探测：NODE_USE_ENV_PROXY=1 且设了 HTTP_PROXY 时仍直连回环目标，绝不经代理', async t => {
  const originPaths = [];
  const { port: originPort } = await serve(t, http.createServer((req, res) => {
    originPaths.push(req.url);
    res.end('{"ok":true}');
  }));
  // 假代理：只要被连上就计数；真被当代理用时会替「上游」应答 502
  const proxy = http.createServer((req, res) => res.writeHead(502).end());
  let proxyConnections = 0;
  proxy.on('connection', () => { proxyConnections += 1; });
  const { port: proxyPort } = await serve(t, proxy);
  // 没人监听的端口：请求要是被转发给代理，代理的 502 会把它包装成「可达」
  const holder = net.createServer();
  const unusedPort = await new Promise(resolve => holder.listen(0, '127.0.0.1', () => resolve(holder.address().port)));
  await new Promise(resolve => holder.close(resolve));

  const r = await runCapabilitiesCliAsync(['--probe-loopback', '--json'], {
    ...process.env,
    NODE_USE_ENV_PROXY: '1',
    HTTP_PROXY: `http://127.0.0.1:${proxyPort}`,
    http_proxy: `http://127.0.0.1:${proxyPort}`,
    NO_PROXY: '',
    no_proxy: '',
    BEIMING_API_URL: `http://127.0.0.1:${originPort}`,
    BEIMING_PAINT_LOCAL_URL: `http://127.0.0.1:${unusedPort}`,
  });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(proxyConnections, 0, `回环探测被转发给了 HTTP_PROXY：代理收到 ${proxyConnections} 条连接`);
  assert.deepEqual(originPaths, ['/v1/guide'], '真实服务要直接收到源站形式（相对路径）的请求');
  const byId = new Map(JSON.parse(r.stdout).data.canDo.map(c => [c.id, c]));
  assert.deepEqual(
    [byId.get('control.beiming-api').details.loopbackProbe, byId.get('paint.multiview').details.loopbackProbe],
    [
      { probed: true, reachable: true, identified: false, skipped: null, endpoint: `http://127.0.0.1:${originPort}`, statusCode: 200 },
      { probed: true, reachable: false, skipped: null, endpoint: `http://127.0.0.1:${unusedPort}`, statusCode: null },
    ],
  );
});

test('真实环境：FFmpeg 是否就绪与 checkFfmpeg 快速模式三项的结论一致（没报 ffmpeg.components 即 libx264 在）', async () => {
  const spec = JSON.parse(fs.readFileSync(path.join(ROOT, 'tools', 'env', 'spec.json'), 'utf8'));
  const statuses = new Map((await checkFfmpeg(spec, process.env, { full: false })).checks.map(c => [c.id, c.status]));
  const expected = ['ffmpeg.version', 'ffprobe.version', 'ffmpeg.components'].every(id => statuses.get(id) !== 'fail');
  const r = runCapabilitiesCli(['--json']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).data.canDo.find(c => c.id === 'render.offscreen-webgpu').details.ffmpegReady, expected);
});

test('密钥零泄漏 + 真实本机回环服务 --probe-loopback 探测不发送令牌', async t => {
  const receivedAuthHeaders = [];
  const server = http.createServer((req, res) => {
    receivedAuthHeaders.push(req.headers.authorization ?? null);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"ok":true}');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const { port } = server.address();

  const secretToken = 'bma_secret_do_not_leak_98765';
  const secretPass = 'userinfo_pass_must_not_leak';
  const customEnv = {
    ...process.env,
    BEIMING_API_URL: `http://127.0.0.1:${port}`,
    BEIMING_API_TOKEN: secretToken,
    BEIMING_PAINT_LOCAL_URL: `http://user:${secretPass}@127.0.0.1:${port}`,
  };

  const r = await runCapabilitiesCliAsync(['--probe-loopback', '--json'], customEnv);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!r.stdout.includes(secretToken), 'stdout 不得泄露 BEIMING_API_TOKEN');
  assert.ok(!r.stderr.includes(secretToken), 'stderr 不得泄露 BEIMING_API_TOKEN');
  assert.ok(!r.stdout.includes(secretPass), 'stdout 不得泄露 URL 中的口令');
  assert.ok(!r.stderr.includes(secretPass), 'stderr 不得泄露 URL 中的口令');
  assert.deepEqual(receivedAuthHeaders, [null], '仅探测合法 API 地址，且不附带 Authorization 头');

  const { data } = JSON.parse(r.stdout);
  assert.equal(data.probedLoopback, true);
  const apiCap = data.canDo.find(c => c.id === 'control.beiming-api');
  const paintCap = data.canDo.find(c => c.id === 'paint.multiview');
  assert.equal(apiCap.details.apiTokenConfigured, true);
  assert.equal(apiCap.details.loopbackProbe.reachable, true);
  assert.equal(apiCap.details.loopbackProbe.statusCode, 200);
  assert.equal(paintCap.details.loopbackProbe.probed, false);
  assert.equal(paintCap.details.loopbackProbe.skipped, 'invalid-url');
  assert.equal(paintCap.details.loopbackProbe.endpoint, null);
});

test('audio.deterministic-stack 校验 Python 锁定包，且缺 Python 时不因 FFmpeg 存在而误判 partial', async () => {
  const barePy = await collectById({
    env: {},
    checks: { ...readyChecks(), pythonPackages: { status: 'fail', found: 'numpy 缺失' } },
  });
  const bareAudio = barePy.get('audio.deterministic-stack');
  assert.equal(bareAudio.status, 'unavailable');
  assert.equal(bareAudio.available, false);
  assert.deepEqual(bareAudio.missing, ['python.packages']);
  assert.equal(bareAudio.details.pythonPackagesReady, false);

  const noPy = await collectById({
    env: {},
    checks: { ...readyChecks(), python: { status: 'fail', found: 'missing' }, pythonPackages: { status: 'fail', found: 'missing' } },
  });
  assert.equal(noPy.get('audio.deterministic-stack').status, 'unavailable');
  assert.deepEqual(noPy.get('audio.deterministic-stack').missing, ['python.interpreter']);

  const noFfmpeg = await collectById({
    env: {},
    checks: { ...readyChecks(), ffmpeg: { status: 'fail', found: 'missing' } },
  });
  assert.equal(noFfmpeg.get('audio.deterministic-stack').status, 'partial');
  assert.deepEqual(noFfmpeg.get('audio.deterministic-stack').missing, ['ffmpeg']);

  const full = await collectById({ env: {}, checks: readyChecks() });
  assert.equal(full.get('audio.deterministic-stack').status, 'ready');
  assert.equal(full.get('audio.deterministic-stack').details.pythonPackagesReady, true);
});

test('BEIMING_SFX_OFFLINE 兼容 yes/on 大小写；beiming-api 跳过非回环探测不误翻 false，回环探测核对身份信号', async t => {
  for (const val of ['1', 'true', 'TRUE', 'yes', 'YES', 'on', ' ON ']) {
    const caps = await collectById({ env: { BEIMING_SFX_OFFLINE: val }, checks: readyChecks() });
    assert.equal(caps.get('audio.deterministic-stack').details.sfxOffline, true, `truthy: ${val}`);
  }
  for (const val of ['0', 'false', 'off', '']) {
    const caps = await collectById({ env: { BEIMING_SFX_OFFLINE: val }, checks: readyChecks() });
    assert.equal(caps.get('audio.deterministic-stack').details.sfxOffline, false, `falsy: ${val}`);
  }

  for (const remoteUrl of ['https://api.example.com', 'http://198.51.100.50:8080']) {
    const data = await collectCapabilities({
      root: ROOT,
      probeLoopback: true,
      env: { BEIMING_API_URL: remoteUrl, BEIMING_API_TOKEN: 'bma_test_token' },
      checks: readyChecks(),
    });
    const apiServer = data.mcp.servers.find(s => s.name === 'beiming-api');
    assert.equal(apiServer.available, true, `非回环地址 ${remoteUrl} 跳过探测不得误翻 available`);
    assert.equal(apiServer.loopbackProbe.probed, false);
    assert.equal(apiServer.loopbackProbe.identified, null);
  }

  for (const badUrl of ['http://user:pass@127.0.0.1:8080', 'ftp://evil.example/api', 'file:///etc/passwd', 'javascript:alert(1)', 'https://user:pass@127.0.0.1:8080', 'https://api.example.com?q=1', 'https://api.example.com#f']) {
    const invalidData = await collectCapabilities({ root: ROOT, probeLoopback: true, env: { BEIMING_API_URL: badUrl, BEIMING_API_TOKEN: 'bma_test_token' }, checks: readyChecks() });
    assert.equal(invalidData.mcp.servers.find(s => s.name === 'beiming-api').available, false, badUrl);
  }

  // 通用 404 / 非北冥服务：虽可达但缺少身份信号，不得标为 available
  const { port: alienPort } = await serve(t, http.createServer((req, res) => {
    res.writeHead(404, { 'content-type': 'text/html' });
    res.end('<h1>Not Found</h1>');
  }));
  const alien = await collectCapabilities({
    root: ROOT,
    probeLoopback: true,
    env: { BEIMING_API_URL: `http://127.0.0.1:${alienPort}`, BEIMING_API_TOKEN: 'bma_test_token' },
    checks: readyChecks(),
  });
  const alienApi = alien.mcp.servers.find(s => s.name === 'beiming-api');
  assert.equal(alienApi.loopbackProbe.reachable, true);
  assert.equal(alienApi.loopbackProbe.identified, false);
  assert.equal(alienApi.available, false);

  // 真实契约形态：/v1/guide 未鉴权返回 403 + envelope/0.1 信封，识别通过
  const seenPaths = [];
  const { port: bmPort } = await serve(t, http.createServer((req, res) => {
    seenPaths.push(req.url);
    res.writeHead(403, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ format: 'envelope/0.1', ok: false, error: { code: 'auth.base-readonly' } }));
  }));
  const realApi = await collectCapabilities({
    root: ROOT,
    probeLoopback: true,
    env: { BEIMING_API_URL: `http://127.0.0.1:${bmPort}`, BEIMING_API_TOKEN: 'bma_test_token' },
    checks: readyChecks(),
  });
  assert.deepEqual(seenPaths, ['/v1/guide']);
  const realServer = realApi.mcp.servers.find(s => s.name === 'beiming-api');
  assert.equal(realServer.loopbackProbe.reachable, true);
  assert.equal(realServer.loopbackProbe.statusCode, 403);
  assert.equal(realServer.loopbackProbe.identified, true);
  assert.equal(realServer.available, true);
});

test('回环探测：慢响应头（Slowloris）触发壁钟总时限看门狗并在超时后彻底拆连', async t => {
  let drips = 0;
  const { port, open } = await serve(t, net.createServer(socket => {
    socket.on('error', () => {});
    socket.resume();
    socket.write('HTTP/1.1 200 OK\r\n');
    const drip = setInterval(() => {
      if (!socket.destroyed) {
        drips += 1;
        socket.write('X-Drip: 1\r\n');
      }
    }, 40);
    socket.on('close', () => clearInterval(drip));
  }));
  const socketsBefore = liveTcpSockets();
  const outcome = await Promise.race([
    probeLoopbackEndpoint(`http://127.0.0.1:${port}`, { timeoutMs: 250 }),
    unsettledAfter(2500),
  ]);

  assert.notEqual(outcome, 'unsettled', '慢响应头未在看门狗总时限内结束');
  assert.equal(outcome.probed, true);
  assert.equal(outcome.reachable, false);
  assert.equal(outcome.statusCode, null);
  assert.ok(drips >= 2, `对端应已持续滴写多行响应头再被看门狗掐断，实际 drips=${drips}`);
  assert.ok(
    await waitFor(() => liveTcpSockets() <= socketsBefore && open.size === 0),
    `超时拆连后不得残留 TCP socket：本进程多出 ${liveTcpSockets() - socketsBefore} 条，服务端未断开 ${open.size} 条`,
  );
});

test('doctor 的可用覆盖与未登记 D 平台哈希可以运行，缺依赖则报告缺项', async () => {
  const checks = readyChecks();
  for (const key of ['python', 'headlessShell', 'pathtrace']) checks[key] = { status: 'warn', found: '3.12.0' };
  checks.ffmpeg.found = 'ffmpeg version n7.1.1';
  const caps = await collectById({ checks, env: {} });
  assert.equal(caps.get('route.d-pathtrace').available, true);
  assert.equal(caps.get('route.a-webgl').available, true);
  assert.equal(caps.get('audio.deterministic-stack').details.pythonVersion, '3.12.0');
  assert.equal(caps.get('audio.deterministic-stack').details.ffmpegVersion, '7.1.1');
  for (const [key, missing, routes] of [
    ['python', 'python.interpreter', ['a-webgl', 'b-native', 'c-style', 'd-pathtrace']],
    ['headlessShell', 'browser.headless-shell', ['a-webgl', 'b-native', 'c-style']],
  ]) {
    const incomplete = await collectById({ checks: { ...checks, [key]: { status: 'fail' } }, env: {} });
    for (const route of routes) {
      const item = incomplete.get(`route.${route}`);
      assert.equal(item.available, false);
      assert.ok(item.missing.includes(missing));
    }
  }
});
