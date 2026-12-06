export const BEIMING_TEST_SERIAL = '断言单调收尾截止时间上界与真实浏览器受管进程树强杀时序';

import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { channel } from 'node:diagnostics_channel';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium } from 'playwright-core';
import { RenderError } from './errors.mjs';
import { launchBrowser } from './gpu.mjs';
import { startSource } from './host.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const HOST_URL = pathToFileURL(join(HERE, 'host.mjs')).href;
const POSIX = process.platform !== 'win32';

function browserSkip() {
  const probe = "import { launchBrowser } from './beiming/host/page/gpu.mjs'; const b = await launchBrowser(); await b.close();";
  return spawnSync(process.execPath, ['--input-type=module', '-e', probe], { cwd: join(HERE, '../../..'), stdio: 'ignore', timeout: 30000 }).status !== 0 && '无头浏览器不可执行';
}

function listDescendantPids(rootPid) {
  if (!POSIX || !Number.isSafeInteger(rootPid) || rootPid <= 1) return [];
  try {
    const kids = new Map();
    for (const line of execFileSync('ps', ['-A', '-o', 'pid=,ppid='], { encoding: 'utf8', timeout: 5000 }).split('\n')) {
      const p = line.trim().split(/\s+/).map(Number);
      if (p.length === 2 && p.every(Number.isFinite)) (kids.get(p[1]) ?? kids.set(p[1], []).get(p[1])).push(p[0]);
    }
    const found = new Set(), queue = [rootPid];
    while (queue.length) for (const c of kids.get(queue.shift()) ?? []) if (!found.has(c)) { found.add(c); queue.push(c); }
    return [...found];
  } catch { return []; }
}

const isPidAlive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e?.code === 'EPERM'; } };
async function waitPidsExit(pids, timeoutMs = 5000) {
  const until = performance.now() + timeoutMs;
  while (performance.now() < until) {
    if (pids.every((p) => !isPidAlive(p))) return true;
    await new Promise((r) => setTimeout(r, 40));
  }
  return pids.every((p) => !isPidAlive(p));
}

function isTcpPortOpen(wsUrl) {
  return new Promise((resolve) => {
    const u = new URL(wsUrl);
    const sock = net.connect(Number(u.port), u.hostname, () => { sock.destroy(); resolve(true); });
    sock.on('error', () => resolve(false));
  });
}

function spawnUntil(script, token, t) {
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
  let stdout = '', stderr = '';
  child.stderr.on('data', (c) => { stderr += c; });
  const ready = new Promise((resolve, reject) => {
    child.on('error', reject);
    child.once('exit', (code, signal) => reject(new Error(`子进程在 ${token} 前退出: code=${code} signal=${signal} stderr=${stderr}`)));
    child.stdout.on('data', (c) => { stdout += c; if (stdout.includes(token)) resolve(stdout); });
  });
  return { child, ready, getStdout: () => stdout, getStderr: () => stderr };
}

test('startSource 与 launchBrowser 默认走 launchServer 关闭 Playwright 信号接管、持有真实进程句柄并兼容覆写 chromium.launch', { skip: browserSkip(), timeout: 60000 }, async (t) => {
  // 1) 真实 launchServer 路径：校验参数与真实 process().pid / wsEndpoint()
  const origLaunchServer = chromium.launchServer;
  const serverCalls = [];
  chromium.launchServer = async (opts) => {
    serverCalls.push(opts);
    return origLaunchServer.call(chromium, opts);
  };
  t.after(() => { chromium.launchServer = origLaunchServer; });

  const b = await launchBrowser({ extraArgs: ['--mute-audio'] });
  try {
    assert.equal(serverCalls.length, 1);
    assert.equal(serverCalls[0].host, '127.0.0.1');
    assert.equal(serverCalls[0].headless, true);
    assert.equal(serverCalls[0].handleSIGINT, false);
    assert.equal(serverCalls[0].handleSIGTERM, false);
    assert.equal(serverCalls[0].handleSIGHUP, false);
    assert.ok(serverCalls[0].args.includes('--mute-audio'));
    const realPid = b.process()?.pid;
    assert.ok(Number.isSafeInteger(realPid) && realPid > 1, `应持有真实浏览器进程 PID，收到 ${realPid}`);
    assert.equal(isPidAlive(realPid), true);
    const ws = b.wsEndpoint();
    assert.match(ws, /^ws:\/\/127\.0\.0\.1:\d+\//);
    await b.close();
    assert.equal(await waitPidsExit([realPid], 5000), true, '正常关闭后真实浏览器进程应退出');
    assert.equal(await isTcpPortOpen(ws), false, '正常关闭后 launchServer 监听端口应关闭');
  } finally {
    await b.close().catch(() => {});
  }

  // 2) 覆写 chromium.launch 的单元测试兼容路径
  const origLaunch = chromium.launch;
  const captured = [];
  chromium.launch = async (opts) => { captured.push(opts); return { async close() {} }; };
  t.after(() => { chromium.launch = origLaunch; });
  const source = await startSource();
  await source.stop();
  assert.equal(captured.length, 1);
  assert.equal(captured[0].headless, true);
  assert.equal(captured[0].handleSIGINT, false);
  assert.equal(captured[0].handleSIGTERM, false);
  assert.equal(captured[0].handleSIGHUP, false);
  assert.ok(Array.isArray(captured[0].args) && captured[0].args.includes('--mute-audio'));
});

test('真实子进程运行 startSource 收到 SIGINT 与 SIGTERM 时不被 Playwright 抢先退出，完整执行收尾回调且无孤儿浏览器进程', { skip: !POSIX ? '需要 POSIX 信号' : browserSkip(), timeout: 60000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'beiming-host-sig-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  for (const [sig, expectedCode] of [['SIGINT', 130], ['SIGTERM', 143]]) {
    const markerFile = join(dir, `marker-${sig}.json`);
    const script = `
      import { writeFileSync } from 'node:fs';
      import { startSource } from ${JSON.stringify(HOST_URL)};
      const source = await startSource();
      let stopping = false;
      const handle = async (signal) => {
        if (stopping) return;
        stopping = true;
        await source.stop();
        await new Promise((r) => setTimeout(r, 300));
        writeFileSync(${JSON.stringify(markerFile)}, JSON.stringify({ signal, cleaned: true }) + '\\n');
        process.exit(signal === 'SIGINT' ? 130 : 143);
      };
      process.on('SIGINT', () => { void handle('SIGINT'); });
      process.on('SIGTERM', () => { void handle('SIGTERM'); });
      setInterval(() => {}, 60_000);
      process.stdout.write('READY\\n');
      await new Promise(() => {});
    `;
    const { child, ready, getStderr } = spawnUntil(script, 'READY', t);
    await ready;
    const browserPids = listDescendantPids(child.pid);
    assert.ok(browserPids.length > 0, `${sig}: 应观察到已启动的浏览器子进程`);
    const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
    process.kill(child.pid, sig);
    const res = await exited;
    assert.equal(res.signal, null, `${sig}: 应自行收尾退出而非被信号直接杀掉: stderr=${getStderr()}`);
    assert.equal(res.code, expectedCode, `${sig}: 退出码应为 ${expectedCode}: stderr=${getStderr()}`);
    assert.deepEqual(JSON.parse(await readFile(markerFile, 'utf8')), { signal: sig, cleaned: true });
    assert.equal(await waitPidsExit(browserPids, 5000), true, `${sig}: 退出后不得残留浏览器子进程 (${browserPids.join(',')})`);
  }
});

test('真实子进程在 startSource 启动浏览器握手点收到 SIGINT 时可靠中止、强杀真实浏览器并关闭监听端口', { skip: !POSIX ? '需要 POSIX 信号' : browserSkip(), timeout: 60000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'beiming-host-launch-sig-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const markerFile = join(dir, 'launch-abort.json');
  // 通过包装 chromium.connect 做确定性握手：真实 BrowserServer 已拉起浏览器进程并打开监听端口、即将 connect 时通知父进程发 SIGINT
  const script = `
    import { writeFileSync } from 'node:fs';
    import { chromium } from 'playwright-core';
    import { startSource } from ${JSON.stringify(HOST_URL)};
    const origLS = chromium.launchServer;
    const origConn = chromium.connect;
    let info = { pid: null, ws: null };
    chromium.launchServer = async (...args) => {
      const srv = await origLS.apply(chromium, args);
      info = { pid: srv.process()?.pid ?? null, ws: srv.wsEndpoint() };
      return srv;
    };
    chromium.connect = async (...args) => {
      process.stdout.write('BROWSER_SPAWNED:' + JSON.stringify(info) + '\\n');
      await new Promise((r) => setTimeout(r, 4000));
      return origConn.apply(chromium, args);
    };
    const ac = new AbortController();
    let handled = false;
    process.on('SIGINT', () => { if (!handled) { handled = true; ac.abort(Object.assign(new Error('received SIGINT'), { code: 'signal.sigint' })); } });
    try {
      await startSource({ signal: ac.signal, stopTimeoutMs: 3000 });
      writeFileSync(${JSON.stringify(markerFile)}, JSON.stringify({ phase: 'unexpected-success' }) + '\\n');
    } catch (e) {
      await new Promise((r) => setTimeout(r, 120));
      writeFileSync(${JSON.stringify(markerFile)}, JSON.stringify({ phase: 'aborted-in-launch', code: e?.code ?? null, aborted: ac.signal.aborted }) + '\\n');
    }
    process.exit(130);
  `;
  const { child, ready, getStderr } = spawnUntil(script, 'BROWSER_SPAWNED:', t);
  const out = await ready;
  const m = /BROWSER_SPAWNED:(\{.*\})/.exec(out);
  assert.ok(m, out);
  const spawned = JSON.parse(m[1]);
  assert.ok(Number.isSafeInteger(spawned.pid) && spawned.pid > 1, `握手阶段必须已产生真实浏览器 PID: ${m[1]}`);
  const trackedPids = new Set([spawned.pid, ...listDescendantPids(child.pid)]);
  assert.ok(trackedPids.size > 0);

  const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
  process.kill(child.pid, 'SIGINT');
  const res = await exited;
  assert.equal(res.signal, null, `stderr=${getStderr()}`);
  assert.equal(res.code, 130, `stderr=${getStderr()}`);
  const marker = JSON.parse(await readFile(markerFile, 'utf8'));
  assert.deepEqual(marker, { phase: 'aborted-in-launch', code: 'signal.sigint', aborted: true });
  assert.equal(await waitPidsExit([...trackedPids], 5000), true, `启动中中断后不得残留真实浏览器进程 (${[...trackedPids].join(',')})`);
  assert.equal(await isTcpPortOpen(spawned.ws), false, `启动中中断后 launchServer 监听端口必须关闭 (${spawned.ws})`);
});

test('真实 Playwright 浏览器 browser.close 卡死时 startSource.stop 按单调时钟上限强杀真实进程树、关闭 WS 端口与带长连接的静态服务', { skip: browserSkip(), timeout: 60000 }, async (t) => {
  const origLS = chromium.launchServer;
  const origConnect = chromium.connect;
  const listening = channel('beiming.frame-http.listening');
  let origin;
  let realBrowserPid = null;
  let realWsEndpoint = null;
  let realServerRef = null;
  let realBrowserClose = null;

  const capture = (event) => { origin = event.origin; };
  listening.subscribe(capture);
  chromium.launchServer = async (...args) => {
    const s = await origLS.apply(chromium, args);
    realServerRef = s;
    realBrowserPid = s.process()?.pid ?? null;
    realWsEndpoint = s.wsEndpoint();
    return s;
  };
  chromium.connect = async (...args) => {
    const b = await origConnect.apply(chromium, args);
    realBrowserClose = b.close.bind(b);
    // 仅挂死真实连接上的 browser.close，不注入任何假方法
    b.close = () => new Promise(() => {});
    return b;
  };
  t.after(async () => {
    chromium.launchServer = origLS;
    chromium.connect = origConnect;
    listening.unsubscribe(capture);
    await realBrowserClose?.().catch(() => {});
    await realServerRef?.kill?.().catch(() => {});
  });

  const source = await startSource({ stopTimeoutMs: 220 });
  assert.ok(Number.isSafeInteger(realBrowserPid) && realBrowserPid > 1, '必须由真实 launchServer 持有真实浏览器 PID');
  assert.match(realWsEndpoint, /^ws:\/\/127\.0\.0\.1:\d+\//);
  const wsPort = Number(new URL(realWsEndpoint).port);
  // 单独识别本地静态 HTTP 服务，避免被随后监听的 Playwright WS 服务覆盖造成假阳性
  const staticPort = Number(new URL(origin).port);
  assert.notEqual(staticPort, wsPort, '本地静态服务端口必须区别于 Playwright WS 端口');
  assert.equal(isPidAlive(realBrowserPid), true, '关闭前真实浏览器进程应存活');
  const treePids = [realBrowserPid, ...listDescendantPids(realBrowserPid)];

  // 建立空闲 keep-alive 连接，确认静态服务不会被长连接拖死
  const agent = new http.Agent({ keepAlive: true });
  t.after(() => agent.destroy());
  await new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port: staticPort, path: '/', agent }, (res) => { res.resume(); res.on('end', resolve); });
    req.on('error', reject);
  });

  const t0 = performance.now();
  await assert.rejects(
    () => source.stop(),
    (e) => e instanceof RenderError && e.code === 'timeout.browser-close' && e.cleanupIncomplete === true && e.timedOut === true,
  );
  const elapsed = performance.now() - t0;
  assert.ok(elapsed >= 180, `不应在单调时限前提前超时：${elapsed.toFixed(1)}ms`);
  assert.ok(elapsed < 4000, `超时强杀应在合理上界内返回：${elapsed.toFixed(1)}ms`);
  assert.equal(await waitPidsExit(treePids, 3000), true, `超时强杀后真实浏览器进程树必须彻底退出 (${treePids.join(',')})`);
  assert.equal(await isTcpPortOpen(realWsEndpoint), false, `超时强杀后 launchServer WS 端口必须关闭 (${realWsEndpoint})`);
  assert.equal(await isTcpPortOpen(`http://127.0.0.1:${staticPort}/`), false, `本地静态服务端口必须已关闭 (${staticPort})`);
});

test('session.render 进行中收到 signal 中止时立即退出不等待卡住的页面帧', { skip: browserSkip(), timeout: 60000 }, async (t) => {
  const source = await startSource();
  const workspace = await mkdtemp(join(tmpdir(), 'beiming-host-render-abort-'));
  t.after(async () => { await source.stop().catch(() => {}); await rm(workspace, { recursive: true, force: true }); });

  const entry = `data:text/javascript,${encodeURIComponent(`
    export function build({ THREE }) {
      const scene = new THREE.Scene(), camera = new THREE.PerspectiveCamera(40, 1, 0.1, 100);
      scene.add(camera);
      return {
        scene, camera, entities: {},
        state(f) { if (f === 1) { const until = performance.now() + 4000; while (performance.now() < until) {} } },
        meta() { return {}; }, dispose() {},
      };
    }
  `)}`;
  const session = await source.open(
    { film: 'render-abort-probe', output: { size: [64, 64], fps: '24/1' }, shot: { id: 's01', in: 0, out: 2, source: 'three', host: 'page', mode: 'native-code', entry, colorRef: 'display', seed: 1 } },
    { lock: null, tier: 'final', workspace, filmDir: HERE },
  );
  assert.ok((await session.render(0, {}, ['color'])).layers.color);

  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(Object.assign(new Error('canceled'), { code: 'signal.sigterm' })), 120);
  try {
    await assert.rejects(() => session.render(1, {}, ['color'], { signal: ac.signal }), (e) => e?.code === 'signal.sigterm');
  } finally {
    clearTimeout(timer);
    await session.close().catch(() => {});
  }
  await source.stop();
});

test('launchServer 握手未完成前收到原始字符串 canceled 中止时按标签强杀已拉起子进程，卡死时经结构化错误与回调上报清理未完成', { skip: !POSIX ? '需要 POSIX 脚本' : false, timeout: 60000 }, async (t) => {
  // 1) 真实 launchServer 启动永不完成 DevTools 握手的伪浏览器可执行文件：进程已产生、launchServer 尚未兑现句柄时以原始字符串 'canceled' 中止
  const dir = await mkdtemp(join(tmpdir(), 'beiming-host-prehandshake-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const pidFile = join(dir, 'fake-chrome.pid');
  const fakeChrome = join(dir, 'fake-chrome.sh');
  await writeFile(fakeChrome, `#!/bin/sh\necho $$ > ${JSON.stringify(pidFile)}\nexec sleep 60\n`, 'utf8');
  await chmod(fakeChrome, 0o755);

  const ac1 = new AbortController();
  const launchP = launchBrowser({ executablePath: fakeChrome, signal: ac1.signal, stopTimeoutMs: 2500 });
  let fakePid = null;
  const waitUntil = performance.now() + 8000;
  while (performance.now() < waitUntil) {
    const txt = (await readFile(pidFile, 'utf8').catch(() => '')).trim();
    if (/^\d+$/.test(txt)) { fakePid = Number(txt); break; }
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.ok(Number.isSafeInteger(fakePid) && fakePid > 1, '伪浏览器进程应在握手完成前已被 launchServer 拉起');
  t.after(() => { try { process.kill(fakePid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; } });
  assert.equal(isPidAlive(fakePid), true, '中止前伪浏览器进程应存活');

  const t0 = performance.now();
  ac1.abort('canceled');
  await assert.rejects(() => launchP, (e) => e === 'canceled' || e?.cause === 'canceled');
  const elapsed = performance.now() - t0;
  assert.ok(elapsed < 4000, `握手前中止不应拖到 Playwright 默认 30s 超时：${elapsed.toFixed(1)}ms`);
  assert.equal(isPidAlive(fakePid), false, `握手未完成即中止返回前，已拉起的浏览器子进程 (${fakePid}) 必须已被强杀`);

  // 2) 显式注入 launcher 模拟永不兑现的 launchServer + 原始字符串 'canceled' 中止：结构化传递 cleanupIncomplete/timedOut 与 onCleanupStatus
  const reports = [];
  const ac2 = new AbortController();
  const stuckLauncher = {
    launchServer: () => new Promise(() => {}),
    connect: async () => { throw new Error('unexpected connect'); },
  };
  const stuckP = launchBrowser({
    launcher: stuckLauncher,
    signal: ac2.signal,
    stopTimeoutMs: 120,
    onCleanupStatus: (info) => reports.push(info),
  });
  ac2.abort('canceled');
  await assert.rejects(
    () => stuckP,
    (e) => e instanceof RenderError && e.code === 'timeout.browser-close' && e.cleanupIncomplete === true && e.timedOut === true && e.cause === 'canceled',
  );
  assert.equal(reports.length, 1);
  assert.equal(reports[0].incomplete, true);
  assert.equal(reports[0].timedOut, true);
});
