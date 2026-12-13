// 北冥仓库 · doctor 并进来的检查（node --test tests/env/doctor-merged.test.mjs）
// 测什么：凭据目录权限 perm.home / perm.token、环境变量取值 env.config（与 core 的 loadConfig 同一张表）、
//         本机回环服务 loopback.*（只探回环、不经代理、不发令牌、流式 / 101 / 慢响应头都按时拆连）。原来在 core/api/doctor.mjs 与 tools/capabilities.mjs。
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { checkCredentialPerms, checkLoopback } from '../../tools/env/lib/checks.mjs';
import { checkEnvConfig } from '../../tools/env/lib/env-config.mjs';
import { parseLoopbackUrl, probeLoopbackEndpoint } from '../../tools/env/lib/loopback.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const byId = list => Object.fromEntries(list.map(c => [c.id, c]));

test('perm.*：组或其他人有权限、符号链接判失败并给 chmod；0700 / 0600 通过；没建过只作提示；Windows 跳过', t => {
  if (process.platform === 'win32') return;
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-perm-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const home = path.join(base, 'home');
  const env = { BEIMING_HOME: home };
  assert.deepEqual(checkCredentialPerms(env).map(c => c.status), ['info', 'info']);

  fs.mkdirSync(home);
  fs.chmodSync(home, 0o755);
  fs.writeFileSync(path.join(home, 'token'), 'secret-token');
  fs.chmodSync(path.join(home, 'token'), 0o644);
  const bad = byId(checkCredentialPerms(env));
  assert.equal(bad['perm.home'].status, 'fail');
  assert.equal(bad['perm.home'].required, true);
  assert.equal(bad['perm.home'].fix, `chmod 700 ${home}`);
  assert.equal(bad['perm.token'].fix, `chmod 600 ${path.join(home, 'token')}`);
  assert.ok(!JSON.stringify(bad).includes('secret-token'));

  fs.chmodSync(home, 0o700);
  fs.chmodSync(path.join(home, 'token'), 0o600);
  assert.deepEqual(checkCredentialPerms(env).map(c => c.status), ['pass', 'pass']);

  const link = path.join(base, 'link');
  fs.symlinkSync(home, link);
  assert.equal(checkCredentialPerms({ BEIMING_HOME: link })[0].status, 'fail');
  assert.deepEqual(checkCredentialPerms(env, { platform: 'win32' }).map(c => c.status), ['skip', 'skip']);
});

test('env.config：没登记的 BEIMING_ 变量、取值不合枚举判失败，给改名提示；合规时通过', async () => {
  const ok = await checkEnvConfig(ROOT, { PATH: process.env.PATH, BEIMING_ANGLE: 'metal' });
  assert.equal(ok.status, 'pass', ok.found);
  const bad = await checkEnvConfig(ROOT, { PATH: process.env.PATH, BEIMING_ANGLE: 'foo', BEIMING_ANGEL: 'x' });
  assert.equal(bad.status, 'fail');
  assert.equal(bad.required, true);
  assert.deepEqual(bad.data.errors, [{ code: 'ENV_UNKNOWN_KEY', key: 'BEIMING_ANGEL' }, { code: 'ENV_BAD_VALUE', key: 'BEIMING_ANGLE' }]);
  assert.match(bad.fix, /把 BEIMING_ANGEL 改名为 BEIMING_ANGLE/);
});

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

test('loopback.*：非回环地址不探；没在听只提示；不是北冥 API 告警；北冥 API（403 信封）通过；不发令牌、不回显口令', async t => {
  let called = 0;
  const spy = async () => { called += 1; throw new Error('不许探'); };
  const remote = byId(await checkLoopback({ BEIMING_API_URL: 'https://api.example.com', COMFY_URL: 'http://198.51.100.50:8188' }, { probeHttp: spy }));
  assert.equal(called, 0);
  assert.deepEqual([remote['loopback.api'].status, remote['loopback.comfyui'].status], ['info', 'info']);
  assert.equal(remote['loopback.api'].data.probed, false);

  const holder = net.createServer();
  const unused = await new Promise(resolve => holder.listen(0, '127.0.0.1', () => resolve(holder.address().port)));
  await new Promise(resolve => holder.close(resolve));
  const { port: alien } = await serve(t, http.createServer((req, res) => res.writeHead(404, { 'content-type': 'text/html' }).end('<h1>x</h1>')));
  const auth = [];
  const { port: bm } = await serve(t, http.createServer((req, res) => {
    auth.push([req.url, req.headers.authorization ?? null]);
    res.writeHead(403, { 'content-type': 'application/json' }).end(JSON.stringify({ format: 'envelope/0.1', ok: false }));
  }));
  const secret = 'userinfo_pass_must_not_leak';
  const r1 = byId(await checkLoopback({ BEIMING_API_URL: `http://127.0.0.1:${alien}`, BEIMING_PAINT_LOCAL_URL: `http://127.0.0.1:${unused}` }));
  assert.equal(r1['loopback.api'].status, 'warn');
  assert.equal(r1['loopback.comfyui'].status, 'info');
  assert.ok(r1['loopback.comfyui'].fix);
  const r2 = byId(await checkLoopback({ BEIMING_API_URL: `http://127.0.0.1:${bm}`, BEIMING_API_TOKEN: 'bma_secret', BEIMING_PAINT_LOCAL_URL: `http://u:${secret}@127.0.0.1:${bm}` }));
  assert.equal(r2['loopback.api'].status, 'pass');
  assert.deepEqual(auth, [['/v1/guide', null]]);
  assert.equal(r2['loopback.comfyui'].data.probed, false);
  assert.ok(!JSON.stringify(r2).includes(secret) && !JSON.stringify(r2).includes('bma_secret'));
});

test('loopback.*：NODE_USE_ENV_PROXY=1 且设了 HTTP_PROXY 时仍直连回环目标，绝不经代理', async t => {
  const originPaths = [];
  const { port: originPort } = await serve(t, http.createServer((req, res) => { originPaths.push(req.url); res.end('{"ok":true}'); }));
  const proxy = http.createServer((req, res) => res.writeHead(502).end());
  let proxyConnections = 0;
  proxy.on('connection', () => { proxyConnections += 1; });
  const { port: proxyPort } = await serve(t, proxy);
  // 代理环境变量只在进程启动时生效，所以在子进程里跑
  const script = `const { checkLoopback } = await import(${JSON.stringify(pathToFileURL(path.join(ROOT, 'tools/env/lib/checks.mjs')).href)}); console.log(JSON.stringify(await checkLoopback(process.env)));`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, NODE_USE_ENV_PROXY: '1', HTTP_PROXY: `http://127.0.0.1:${proxyPort}`, http_proxy: `http://127.0.0.1:${proxyPort}`, NO_PROXY: '', no_proxy: '', BEIMING_API_URL: `http://127.0.0.1:${originPort}` },
    stdio: ['ignore', 'pipe', 'inherit'], timeout: 20_000, windowsHide: true,
  });
  const out = [];
  child.stdout.on('data', c => out.push(c));
  assert.equal(await new Promise(resolve => child.once('close', resolve)), 0);
  assert.equal(proxyConnections, 0, `回环探测被转发给了 HTTP_PROXY：代理收到 ${proxyConnections} 条连接`);
  assert.deepEqual(originPaths, ['/v1/guide']);
  assert.equal(byId(JSON.parse(Buffer.concat(out).toString('utf8')))['loopback.api'].data.reachable, true);
});

