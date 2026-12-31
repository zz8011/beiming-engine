// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
// Regression tests for tools/site-qa.mjs (S1 static audit, --build, and fail-closed checks).
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { fsRetryRm } from '../../core/foundation/atomic-fs.mjs';
import { BUILD_MARKER_FILE, BUILD_MARKER_ID } from '../../tools/build-pages.mjs';
import { allocateEphemeralPort, runStaticAudit, startServer, stopChild } from '../../tools/site-qa.mjs';
import { pythonEnv, resolvePython } from '../../tools/env/py.mjs';
import { cleanMarkdownText, decodeHtmlEntities, formatAigcDisclosure, renderMarkdownSafe, resolveSafeDocHref, sanitizeExcerpt } from '../../site/js/app.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SITE_QA = path.join(ROOT, 'tools/site-qa.mjs');

function makeTmp(t, prefix = 'bm-site-qa-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fsRetryRm(dir, { recursive: true, force: true }));
  return dir;
}

test('site-qa --build --only static builds via tools/build-pages.mjs and passes all S1 checks', (t) => {
  const base = makeTmp(t, 'bm-site-qa-build-');
  const siteDir = path.join(base, 'site');
  const outDir = path.join(base, 'qa-out');
  const res = spawnSync(
    process.execPath,
    [SITE_QA, '--build', '--dir', siteDir, '--out', outDir, '--only', 'static'],
    { cwd: ROOT, encoding: 'utf8', timeout: 30000 },
  );
  assert.equal(res.status, 0, `site-qa failed:\n${res.stdout}\n${res.stderr}`);
  const report = JSON.parse(fs.readFileSync(path.join(outDir, 'report.json'), 'utf8'));
  assert.equal(report.ok, true);
  assert.ok(report.results.some((r) => r.name === 'builder exit code 0' && r.pass));
  assert.match(fs.readFileSync(path.join(outDir, 'build.log'), 'utf8'), /\[build-pages\] OK/);
});

test('site-qa S1 static audit fails closed on missing marker, <!-- @works --> placeholder, or broken link', (t) => {
  const dir = makeTmp(t, 'bm-site-qa-neg-');
  fs.mkdirSync(path.join(dir, 'data'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'index.html'), '<!doctype html><html><body><!-- @works --><img src="assets/missing.png"></body></html>', 'utf8');
  fs.writeFileSync(path.join(dir, 'data/showcase.json'), JSON.stringify({ items: [] }), 'utf8');
  fs.writeFileSync(path.join(dir, 'data/docs.json'), JSON.stringify({ docs: [] }), 'utf8');
  const rows = runStaticAudit(dir);
  assert.equal(rows.every((r) => r.pass), false);
  assert.equal(rows.find((r) => r.name.includes('<!-- @works -->'))?.pass, false);
  assert.equal(rows.find((r) => r.name.includes(BUILD_MARKER_FILE))?.pass, false);
  assert.equal(rows.find((r) => r.name.includes('broken local HTML links'))?.pass, false);

  fs.writeFileSync(path.join(dir, BUILD_MARKER_FILE), JSON.stringify({ schemaVersion: 1, marker: BUILD_MARKER_ID, counts: { showcase: 1, docs: 1 } }), 'utf8');
  const rows2 = runStaticAudit(dir);
  assert.equal(rows2.find((r) => r.name.includes(BUILD_MARKER_FILE))?.pass, false);
});

test('site-qa --help exits 0 with Chinese usage and unknown option exits 2', () => {
  const h = spawnSync(process.execPath, [SITE_QA, '--help'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(h.status, 0);
  assert.match(h.stdout, /用法：node tools\/site-qa\.mjs/);
  const bad = spawnSync(process.execPath, [SITE_QA, '--no-such-flag'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /不认识的参数：--no-such-flag/);
});

test('site-qa startServer with --server python and port=0 allocates a real non-zero ephemeral port', async (t) => {
  const dir = makeTmp(t, 'bm-site-qa-py-');
  fs.writeFileSync(path.join(dir, 'index.html'), '<!doctype html><html><body>ok</body></html>', 'utf8');
  const srv = await startServer(dir, 0, 'python');
  t.after(() => srv.stop());
  assert.equal(srv.exitedEarly, undefined, `python server exited early: ${srv.log}`);
  assert.ok(Number.isInteger(srv.port) && srv.port > 0, `expected non-zero ephemeral port, got ${srv.port}`);
  const res = await fetch(`http://127.0.0.1:${srv.port}/index.html`);
  assert.equal(res.status, 200);
  assert.match(await res.text(), /ok/);
});

test('site-qa --build with nested --out <dir>/qa recreates QA dir after builder replaces <dir>', (t) => {
  const base = makeTmp(t, 'bm-site-qa-nested-');
  const siteDir = path.join(base, 'site');
  const nestedOut = path.join(siteDir, 'qa');
  const res = spawnSync(
    process.execPath,
    [SITE_QA, '--build', '--dir', siteDir, '--out', nestedOut, '--only', 'static'],
    { cwd: ROOT, encoding: 'utf8', timeout: 30000 },
  );
  assert.equal(res.status, 0, `nested site-qa failed:\n${res.stdout}\n${res.stderr}`);
  assert.equal(fs.existsSync(path.join(nestedOut, 'build.log')), true);
  const report = JSON.parse(fs.readFileSync(path.join(nestedOut, 'report.json'), 'utf8'));
  assert.equal(report.ok, true);
});

test('D11 AIGC disclosure renders bilingual notice iff item.aigc === true', () => {
  assert.equal(formatAigcDisclosure({ aigc: true }, 'en'), 'Contains AI-generated imagery');
  assert.equal(formatAigcDisclosure({ aigc: true }, 'zh'), '含 AI 生成图像');
  assert.equal(formatAigcDisclosure({ aigc: false }, 'en'), null);
  assert.equal(formatAigcDisclosure({ aigc: false }, 'zh'), null);
  assert.equal(formatAigcDisclosure({}, 'en'), null);
});

function rawHttpGet(port, rawPath) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: rawPath, method: 'GET' }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.once('error', reject);
    req.end();
  });
}

test('P1-1: built-in range server blocks sibling-prefix traversal, symlink escape, and malformed URI (400)', async (t) => {
  const base = makeTmp(t, 'bm-site-qa-sec-');
  const siteDir = path.join(base, 'site');
  const siblingDir = path.join(base, 'site-other');
  fs.mkdirSync(siteDir, { recursive: true });
  fs.mkdirSync(siblingDir, { recursive: true });
  fs.writeFileSync(path.join(siteDir, 'index.html'), '<!doctype html><html><body>home</body></html>', 'utf8');
  fs.writeFileSync(path.join(siblingDir, 'secret.txt'), 'SIBLING_SECRET', 'utf8');
  const outsideFile = path.join(base, 'outside.txt');
  fs.writeFileSync(outsideFile, 'OUTSIDE_SECRET', 'utf8');
  fs.symlinkSync(outsideFile, path.join(siteDir, 'escape-link.txt'));

  const srv = await startServer(siteDir, 0, 'range');
  t.after(() => srv.stop());

  const siblingRes = await rawHttpGet(srv.port, '/../site-other/secret.txt');
  assert.notEqual(siblingRes.status, 200);
  assert.doesNotMatch(siblingRes.body, /SIBLING_SECRET/);

  const symRes = await rawHttpGet(srv.port, '/escape-link.txt');
  assert.notEqual(symRes.status, 200);
  assert.doesNotMatch(symRes.body, /OUTSIDE_SECRET/);

  const badUriRes = await rawHttpGet(srv.port, '/%E0%A4%A');
  assert.equal(badUriRes.status, 400);

  const okRes = await rawHttpGet(srv.port, '/');
  assert.equal(okRes.status, 200);
  assert.match(okRes.body, /home/);
});

test('P1-2: site-qa overwrites stale ok=true report.json with ok=false and error on runtime failure', (t) => {
  const base = makeTmp(t, 'bm-site-qa-stale-');
  const siteDir = path.join(base, 'site');
  const qaOut = path.join(base, 'qa-out');
  fs.mkdirSync(qaOut, { recursive: true });
  const buildRes = spawnSync(process.execPath, [path.join(ROOT, 'tools/build-pages.mjs'), '--out', siteDir], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(buildRes.status, 0);

  fs.writeFileSync(path.join(qaOut, 'report.json'), JSON.stringify({ ok: true, results: [] }), 'utf8');
  const res = spawnSync(
    process.execPath,
    [SITE_QA, '--dir', siteDir, '--out', qaOut, '--chrome', '/nonexistent/chrome-bin'],
    { cwd: ROOT, encoding: 'utf8', timeout: 30000 },
  );
  assert.notEqual(res.status, 0, 'missing chrome must fail closed');
  const report = JSON.parse(fs.readFileSync(path.join(qaOut, 'report.json'), 'utf8'));
  assert.equal(report.ok, false, 'stale ok=true report.json must be overwritten');
  assert.ok(typeof report.error === 'string' && report.error.length > 0, 'error field must be populated');
});

function assertPortBindable(port) {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.once('error', (err) => reject(new Error(`port ${port} still busy (orphan server): ${err.code || err.message}`)));
    srv.listen(port, '127.0.0.1', () => srv.close(() => resolve()));
  });
}

test('R3 P1-1a: --server python abnormal exit stops child process and releases listening port', async (t) => {
  const base = makeTmp(t, 'bm-site-qa-py-err-');
  const siteDir = path.join(base, 'site');
  const qaOut = path.join(base, 'qa-out');
  const buildRes = spawnSync(process.execPath, [path.join(ROOT, 'tools/build-pages.mjs'), '--out', siteDir], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(buildRes.status, 0);

  const port = await allocateEphemeralPort();
  const res = spawnSync(
    process.execPath,
    [SITE_QA, '--dir', siteDir, '--out', qaOut, '--server', 'python', '--port', String(port), '--chrome', '/nonexistent/chrome-bin'],
    { cwd: ROOT, encoding: 'utf8', timeout: 30000 },
  );
  assert.notEqual(res.status, 0);
  const report = JSON.parse(fs.readFileSync(path.join(qaOut, 'report.json'), 'utf8'));
  assert.equal(report.ok, false);
  await assertPortBindable(port);
});

test('R3 P1-1b: --server python normal exit cleanly terminates child process and releases listening port', async (t) => {
  const base = makeTmp(t, 'bm-site-qa-py-ok-');
  const siteDir = path.join(base, 'site');
  const buildRes = spawnSync(process.execPath, [path.join(ROOT, 'tools/build-pages.mjs'), '--out', siteDir], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(buildRes.status, 0);

  const port = await allocateEphemeralPort();
  const srv = await startServer(siteDir, port, 'python');
  const r = await fetch(`http://127.0.0.1:${port}/index.html`);
  assert.equal(r.status, 200);
  await srv.stop();
  assert.notEqual(srv.child.exitCode === null && srv.child.signalCode === null, true, 'python child must have exited');
  assert.equal(srv.child.exitCode, 0, 'stdin-EOF shutdown must exit cleanly, not by signal');
  assert.equal(srv.child.signalCode, null, 'python child must not be killed by a signal');
  await assertPortBindable(port);
});

test('BE-PR425-P2-2: stopChild without closedPromise returns at once for an already exited child', { timeout: 10000 }, async () => {
  const child = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: ['pipe', 'pipe', 'pipe'] });
  await new Promise((resolve) => child.once('exit', resolve));
  // 远超用例自身 10s 上限：没有立即返回就会被测试超时判失败
  await stopChild(child, { timeoutMs: 60000, graceMs: 60000 });
});

test('BE-PR425-P2-2: stopChild still kills a non-detached child that ignores stdin/SIGTERM (group kill reports ESRCH)', { timeout: 15000 }, async (t) => {
  const py = await resolvePython({ root: ROOT });
  assert.equal(py.ok, true, py.error || 'Python unavailable');
  const child = spawn(py.cmd, [...py.args, '-c', 'import signal, sys, time\nsignal.signal(signal.SIGTERM, signal.SIG_IGN)\nprint("READY", flush=True)\ntime.sleep(60)'], {
    cwd: ROOT,
    env: pythonEnv(process.env, { root: ROOT }),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  assert.equal(child.pid > 0, true);
  t.after(() => { try { child.kill('SIGKILL'); } catch { /* already exited */ } });
  await new Promise((resolve, reject) => {
    // watchdog: 子进程不打 READY 就永远等不到，用墙钟兜底让用例失败而不是挂死
    const timer = setTimeout(() => reject(new Error('child did not become ready')), 8000);
    child.stdout.on('data', (d) => { if (/READY/.test(String(d))) { clearTimeout(timer); resolve(); } });
    child.once('exit', (code) => { clearTimeout(timer); reject(new Error(`child exited early (${code})`)); });
  });
  await stopChild(child, { timeoutMs: 300, graceMs: 100 });
  assert.notEqual(child.exitCode === null && child.signalCode === null, true, 'non-detached child must have been killed');
});

test('BE-PR416-P2-8: CLI normal exit with --server python --s1-only serves site, exits 0, and leaves zero orphan server', async (t) => {
  const base = makeTmp(t, 'bm-site-qa-cli-ok-');
  const siteDir = path.join(base, 'site');
  const qaOut = path.join(base, 'qa-out');
  const buildRes = spawnSync(process.execPath, [path.join(ROOT, 'tools/build-pages.mjs'), '--out', siteDir], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(buildRes.status, 0);

  const port = await allocateEphemeralPort();
  const res = spawnSync(
    process.execPath,
    [SITE_QA, '--dir', siteDir, '--out', qaOut, '--server', 'python', '--port', String(port), '--s1-only'],
    { cwd: ROOT, encoding: 'utf8', timeout: 30000 },
  );
  assert.equal(res.status, 0, `site-qa normal CLI exit failed:\n${res.stdout}\n${res.stderr}`);
  const report = JSON.parse(fs.readFileSync(path.join(qaOut, 'report.json'), 'utf8'));
  assert.equal(report.ok, true);
  assert.ok(report.results.some((r) => r.name.includes('/data/docs.json') && r.pass));
  await assertPortBindable(port);
});

test('negative fail-closed: live server holding port triggers EADDRINUSE and causes site-qa --server python to fail closed', async (t) => {
  const base = makeTmp(t, 'bm-site-qa-busy-');
  const siteDir = path.join(base, 'site');
  const qaOut = path.join(base, 'qa-out');
  const buildRes = spawnSync(process.execPath, [path.join(ROOT, 'tools/build-pages.mjs'), '--out', siteDir], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(buildRes.status, 0);

  // Start a real live HTTP server occupying the port so both port-release check and --server python fail closed.
  const occupant = http.createServer((_, res) => { res.writeHead(200); res.end('occupant'); });
  await new Promise((resolve) => occupant.listen(0, '127.0.0.1', resolve));
  // keep-alive 连接会拖住 close，先掐连接再关监听
  const closeOccupant = () => new Promise((resolve) => { occupant.closeAllConnections?.(); occupant.close(() => resolve()); });
  t.after(closeOccupant);
  const busyPort = occupant.address().port;

  let checkedSamples = 0;
  await assert.rejects(
    async () => {
      checkedSamples += 1;
      await assertPortBindable(busyPort);
    },
    /still busy \(orphan server\): EADDRINUSE/,
  );
  assert.equal(checkedSamples, 1, 'orphan-port negative check must execute >= 1 real sample');

  // spawnSync 会卡住事件循环，占端口的 occupant 就无法应答；异步 spawn 才是「活的占用者」
  const res = await new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [SITE_QA, '--dir', siteDir, '--out', qaOut, '--server', 'python', '--port', String(busyPort), '--s1-only'],
      { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    // watchdog: site-qa 卡死不退时兜底，让用例失败而不是挂满 CI
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`site-qa timed out:\n${stdout}\n${stderr}`)); }, 30000);
    child.once('error', (err) => { clearTimeout(timer); reject(err); });
    child.once('close', (code, signal) => { clearTimeout(timer); resolve({ status: code, signal, stdout, stderr }); });
  });
  await closeOccupant();
  assert.equal(res.signal, null, `site-qa must exit by itself, not by signal:\n${res.stdout}\n${res.stderr}`);
  assert.equal(res.status, 1, `site-qa must fail closed when target port is already held by another live server:\n${res.stdout}\n${res.stderr}`);
  const report = JSON.parse(fs.readFileSync(path.join(qaOut, 'report.json'), 'utf8'));
  assert.equal(report.status, 'failed');
  assert.equal(report.ok, false);
  assert.equal(report.results.find((r) => r.name === 'local server started')?.pass, false);
});

test('stopChild force-kills launcher + grandchild process tree ignoring stdin/SIGTERM and releases listening port', async (t) => {
  const py = await resolvePython({ root: ROOT });
  assert.equal(py.ok, true, py.error || 'Python unavailable');
  const port = await allocateEphemeralPort();

  const grandchildCode = [
    'import http.server, signal, sys',
    'if hasattr(signal, "SIGTERM"): signal.signal(signal.SIGTERM, signal.SIG_IGN)',
    "with http.server.HTTPServer(('127.0.0.1', int(sys.argv[1])), http.server.SimpleHTTPRequestHandler) as s:",
    '    print("READY", flush=True)',
    '    s.serve_forever()',
  ].join('\n');
  const launcherCode = [
    'import signal, subprocess, sys',
    'if hasattr(signal, "SIGTERM"): signal.signal(signal.SIGTERM, signal.SIG_IGN)',
    'p = subprocess.Popen([sys.executable, "-c", sys.argv[1], sys.argv[2]], stdin=subprocess.DEVNULL)',
    'p.wait()',
  ].join('\n');

  const child = spawn(py.cmd, [...py.args, '-c', launcherCode, grandchildCode, String(port)], {
    cwd: ROOT,
    env: pythonEnv(process.env, { root: ROOT }),
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
    windowsHide: true,
  });
  const closedPromise = new Promise((resolve) => {
    child.once('close', resolve);
    child.once('error', resolve);
  });
  t.after(() => stopChild(child, { closedPromise, graceMs: 50, timeoutMs: 500 }));

  let out = '';
  await new Promise((resolve, reject) => {
    // watchdog: cap wait for real Python grandchild HTTP server stdout READY signal
    const timer = setTimeout(() => reject(new Error(`grandchild server did not become ready:\n${out}`)), 8000);
    child.stdout.on('data', (d) => {
      out += d;
      if (/READY/.test(out)) { clearTimeout(timer); resolve(); }
    });
    child.stderr.on('data', (d) => { out += d; });
    child.once('exit', (code) => { clearTimeout(timer); reject(new Error(`launcher exited early (${code}):\n${out}`)); });
  });

  await stopChild(child, { closedPromise, graceMs: 80, timeoutMs: 400 });
  assert.notEqual(child.exitCode === null && child.signalCode === null, true, 'launcher process tree must have exited');
  await assertPortBindable(port);
});

test('BE-PR416-P2-4/5 & R1 P1-1..4 guards: safe DOM, pre-fetch bind ordering inside init(), SSOT route names, clipboard failure state, and focusable drawer', () => {
  const html = fs.readFileSync(path.join(ROOT, 'site/index.html'), 'utf8');
  const js = fs.readFileSync(path.join(ROOT, 'site/js/app.js'), 'utf8');
  const css = fs.readFileSync(path.join(ROOT, 'site/css/app.css'), 'utf8');
  assert.doesNotMatch(js, /\binnerHTML\b/, 'site/js/app.js must not use innerHTML');

  // P1-4: parse init() body directly so declaration order cannot cause a false pass (kills M4a)
  const initMatch = /(?:async\s+)?function\s+init\s*\([^)]*\)\s*\{([\s\S]*?)\n\}/.exec(js);
  assert.ok(initMatch, 'site/js/app.js must define init()');
  const initBody = initMatch[1];
  const bindIdx = initBody.indexOf('bindShellControls()');
  const fetchIdx = initBody.indexOf("fetch('./data/showcase.json')");
  assert.ok(bindIdx !== -1 && fetchIdx !== -1 && bindIdx < fetchIdx, 'init() must call bindShellControls() before fetch()');

  // P1-1: SSOT registered public route names in HTML fallback and EN/ZH COPY
  for (const enName of ['Beiming Style · WebGL Cel-Shading', 'Beiming Native Edition (BNE)', 'Beiming Code-Animation Styles · 86 Styles', 'Beiming Ray Tracing · Physical Path Tracing']) {
    assert.ok(html.includes(enName), `site/index.html missing SSOT EN route name: ${enName}`);
    assert.ok(js.includes(enName), `site/js/app.js missing SSOT EN route name: ${enName}`);
  }
  for (const zhName of ['北冥风格路线 · WebGL 三渲二', '北冥原生 · BNE', '北冥代码动画风格 · 86 式', '北冥光追 · 物理路径追踪']) {
    assert.ok(js.includes(zhName), `site/js/app.js missing SSOT ZH route name: ${zhName}`);
  }
  for (const legacy of ['WebGPU TSL Toon', 'Native BNE Runtime']) {
    assert.equal(html.includes(legacy), false, `site/index.html must not contain unregistered route name: ${legacy}`);
    assert.equal(js.includes(legacy), false, `site/js/app.js must not contain unregistered route name: ${legacy}`);
  }

  // P1-2: explicit Clipboard API check, bilingual failure copy, and timer cleanup
  assert.match(js, /typeof\s+navigator\.clipboard\?\.writeText\s*===\s*'function'/, 'copy CLI must check navigator.clipboard.writeText is a function');
  assert.match(js, /copyFailed:\s*'Copy failed'/, 'EN copyFailed copy required');
  assert.match(js, /copyFailed:\s*'复制失败'/, 'ZH copyFailed copy required');
  assert.match(js, /clearTimeout\(/, 'copy CLI must clear previous reset timer');

  // P1-3: focusable scrollable drawer body + focus-visible + inert + focus trap
  assert.match(html, /data-drawer-body[^>]*tabindex="0"/, 'drawer body must have tabindex="0"');
  assert.match(html, /data-drawer-body[^>]*role="region"/, 'drawer body must have role="region"');
  assert.match(css, /:focus-visible/, 'site/css/app.css must define :focus-visible ring');
  assert.match(js, /loading:\s*'eager'/, 'showcase posters must load eagerly');
  assert.match(js, /\.inert\s*=\s*val/, 'drawer must toggle inert on background landmarks');
  assert.match(js, /e\.key\s*!==\s*'Tab'/, 'drawer must trap Tab/Shift+Tab focus');
  assert.match(js, /\[tabindex\]:not\(\[tabindex="-1"\]\)/, 'drawer focus trap must include tabindex="0"');
});

test('inline Markdown & HTML entity sanitizer preserves CLI placeholders and strips only real HTML tags/badges', () => {
  assert.equal(decodeHtmlEntities('sample &amp; &lt;rebuild&gt; &quot;ok&quot; &#39;x&#39;'), 'sample & <rebuild> "ok" \'x\'');
  assert.equal(
    sanitizeExcerpt('**Code** is `film`<br/>[![badge](https://ex/a.svg)](https://ex) *Kun* &amp; [Docs](docs/CLI.md)'),
    'Code is film Kun & Docs',
  );
  assert.equal(cleanMarkdownText('Run `beiming mcp setup <tool>` in <目录> with <档位><br/>'), 'Run `beiming mcp setup <tool>` in <目录> with <档位>');
  assert.equal(sanitizeExcerpt('Run `beiming mcp setup <tool>` in <目录> with <档位><br/>'), 'Run beiming mcp setup <tool> in <目录> with <档位>');
});

function createMiniDom() {
  class MiniNode {
    constructor(tag, attrs = {}) {
      this.nodeType = 1;
      this.tagName = tag.toUpperCase();
      this.attrs = { ...attrs };
      this.children = [];
      this.hidden = false;
      this.inert = false;
      this.scrollTop = 0;
      this.href = '';
      this.listeners = new Map();
      this._text = '';
    }
    setAttribute(k, v) { this.attrs[k] = String(v); if (k === 'href') this.href = String(v); }
    getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null; }
    append(...items) { this.children.push(...items); }
    replaceChildren(...items) { this.children = [...items]; }
    addEventListener(type, fn) { (this.listeners.get(type) || this.listeners.set(type, []).get(type)).push(fn); }
    click() { for (const fn of this.listeners.get('click') || []) fn({ target: this, preventDefault() {} }); }
    focus() {}
    contains(other) { return other === this || this.children.some((c) => c instanceof MiniNode && c.contains(other)); }
    get textContent() { return this.children.length ? this.children.map((c) => c.textContent).join('') : this._text; }
    set textContent(v) { this.children = []; this._text = String(v); }
    findAll(pred, out = []) {
      if (pred(this)) out.push(this);
      for (const c of this.children) if (c instanceof MiniNode) c.findAll(pred, out);
      return out;
    }
  }
  const byAttr = new Map();
  const reg = (attr, tag = 'div', extra = {}) => {
    const n = new MiniNode(tag, { [attr]: '', ...extra });
    byAttr.set(`[${attr}]`, n);
    return n;
  };
  const errBanner = reg('data-site-error'); errBanner.hidden = true;
  const langToggle = reg('data-lang-toggle', 'button');
  const drawer = reg('data-doc-drawer', 'aside'); drawer.hidden = true;
  const backdrop = reg('data-drawer-backdrop', 'div'); backdrop.hidden = true;
  const drawerBody = reg('data-drawer-body', 'article');
  const drawerClose = reg('data-drawer-close', 'button');
  reg('data-drawer-path', 'span');
  reg('data-drawer-title', 'h2');
  reg('data-drawer-github', 'a');
  const grid = reg('data-showcase-grid', 'div');
  reg('data-doc-filters', 'div');
  reg('data-docs-count', 'span');
  const docsList = reg('data-docs-list', 'div');
  reg('data-doc-search', 'input');
  const landmarks = [new MiniNode('header'), new MiniNode('main'), new MiniNode('footer')];
  const i18nNodes = ['heroTitle', 'showcaseNote', 'footerMeta'].map((k) => new MiniNode('span', { 'data-i18n': k }));
  const doc = {
    documentElement: { lang: 'en' },
    activeElement: null,
    createElement: (tag) => new MiniNode(tag),
    createTextNode: (text) => ({ nodeType: 3, textContent: String(text) }),
    addEventListener: () => {},
    querySelector: (sel) => byAttr.get(sel) || null,
    querySelectorAll: (sel) => {
      if (sel === '[data-i18n]') return i18nNodes;
      if (sel === 'body > header, body > main, body > footer') return landmarks;
      return [];
    },
  };
  return { doc, MiniNode, errBanner, langToggle, drawer, drawerBody, drawerClose, grid, docsList, i18nNodes };
}

test('BE-PR418-P2-1: resolveSafeDocHref & renderMarkdownSafe render safe links, h4-h6, and GFM tables while blocking dangerous protocols/traversal', () => {
  assert.equal(resolveSafeDocHref('https://example.com/docs?x=1#top'), 'https://example.com/docs?x=1#top');
  assert.equal(resolveSafeDocHref('http://example.com/a'), 'http://example.com/a');
  assert.equal(resolveSafeDocHref('docs/architecture/README.md', 'README.md'), 'https://github.com/zz8011/beiming-engine/blob/main/docs/architecture/README.md');
  assert.equal(resolveSafeDocHref('CLI.md', 'docs/README.md'), 'https://github.com/zz8011/beiming-engine/blob/main/docs/CLI.md');
  assert.equal(resolveSafeDocHref('../DECISIONS.md#D21', 'docs/rights/fsl-boundary.md'), 'https://github.com/zz8011/beiming-engine/blob/main/docs/DECISIONS.md#D21');
  for (const bad of [
    'javascript:alert(1)',
    'JAVASCRIPT:void(0)',
    'data:text/html,<script>alert(1)</script>',
    'vbscript:msgbox(1)',
    '//evil.example/x',
    '../../../etc/passwd',
    '../../escape.md',
    '%2e%2e/%2e%2e/escape.md',
    'docs\\CLI.md',
  ]) {
    assert.equal(resolveSafeDocHref(bad, 'docs/CLI.md'), null, `must block unsafe href: ${bad}`);
  }
  assert.equal(resolveSafeDocHref('../escape.md', 'README.md'), null, 'must block ../ escape from repo root');

  const prevDoc = globalThis.document;
  const { doc, MiniNode } = createMiniDom();
  globalThis.document = doc;
  try {
    const box = new MiniNode('article');
    const md = [
      '#### Level Four',
      '##### Level Five',
      '###### Level Six',
      'Read [CLI](docs/CLI.md), [Ext](https://example.com/ok), [BadJS](javascript:alert(1)), [BadData](data:text/html,x), [Esc](../../secret).',
      '',
      '| Item | Link |',
      '| --- | --- |',
      '| API | [Arch](docs/architecture/README.md) |',
      '| `--route a\\|b\\|c\\|d` | Select route |',
    ].join('\n');
    renderMarkdownSafe(box, md, 'README.md');
    assert.equal(box.findAll((n) => n.tagName === 'H4').length, 1);
    assert.equal(box.findAll((n) => n.tagName === 'H5').length, 1);
    assert.equal(box.findAll((n) => n.tagName === 'H6').length, 1);
    const links = box.findAll((n) => n.tagName === 'A');
    assert.equal(links.length, 3, 'only safe https and repo-relative links may render as <a>');
    for (const a of links) {
      assert.equal(a.attrs.target, '_blank');
      assert.equal(a.attrs.rel, 'noopener noreferrer');
      assert.doesNotMatch(a.attrs.href, /^(?:javascript|data):/i);
    }
    assert.ok(links.some((a) => a.attrs.href === 'https://github.com/zz8011/beiming-engine/blob/main/docs/CLI.md'));
    assert.ok(links.some((a) => a.attrs.href === 'https://github.com/zz8011/beiming-engine/blob/main/docs/architecture/README.md'));
    assert.match(box.textContent, /BadJS.*BadData.*Esc/, 'unsafe links must degrade to plain text');
    assert.equal(box.findAll((n) => n.tagName === 'TABLE').length, 1);
    assert.equal(box.findAll((n) => n.tagName === 'THEAD').length, 1);
    assert.equal(box.findAll((n) => n.tagName === 'TBODY').length, 1);
    assert.equal(box.findAll((n) => n.tagName === 'TH').length, 2);
    const tds = box.findAll((n) => n.tagName === 'TD');
    assert.equal(tds.length, 4, 'escaped pipes inside table cells must not split into extra columns');
    assert.equal(tds[2].findAll((n) => n.tagName === 'CODE')[0]?.textContent, '--route a|b|c|d');
    assert.equal(tds[3].textContent, 'Select route');

    // Inline formatting inside link labels (**bold**, *italic*, `code`) without raw asterisks or nested <a>
    const fmtBox = new MiniNode('article');
    renderMarkdownSafe(
      fmtBox,
      'Visit [**WonderX**](https://wonderx.video), [*Guide*](https://example.com/g), [`CLI`](docs/CLI.md), and [**NoLink**](javascript:alert(1)).',
      'README.md',
    );
    const fmtLinks = fmtBox.findAll((n) => n.tagName === 'A');
    assert.equal(fmtLinks.length, 3);
    assert.equal(fmtLinks[0].attrs.href, 'https://wonderx.video/');
    assert.equal(fmtLinks[0].findAll((n) => n.tagName === 'STRONG').length, 1);
    assert.equal(fmtLinks[0].textContent, 'WonderX');
    assert.equal(fmtLinks[1].findAll((n) => n.tagName === 'EM').length, 1);
    assert.equal(fmtLinks[2].findAll((n) => n.tagName === 'CODE').length, 1);
    assert.doesNotMatch(fmtBox.textContent, /\*\*/, 'rendered link labels must not leak raw **');
    for (const a of fmtLinks) assert.equal(a.findAll((n) => n.tagName === 'A').length, 1, 'links must not nest <a>');
  } finally {
    globalThis.document = prevDoc;
  }
});

const flushMicrotasks = async () => {
  for (let i = 0; i < 8; i++) await Promise.resolve();
};

test('BE-PR418-P2-2 & P2-5: openDrawer resets scrollTop=0 and showcase cards render item.note + D12-aligned copy', async () => {
  const prevDoc = globalThis.document;
  const prevFetch = globalThis.fetch;
  const { doc, drawerBody, grid, docsList } = createMiniDom();
  globalThis.document = doc;
  globalThis.fetch = async (url) => {
    if (String(url).includes('showcase.json')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          items: [
            { id: 'with-note', route: 'PathTrace', title_en: 'With Note', title_zh: '带说明', summary_en: 's', summary_zh: 's', command: 'cmd', note: '72 frames, 32 spp', resolution: '1280x720', fps: 24, duration_sec: 3, video_url: 'https://example.com/a.mp4', poster_url: 'https://example.com/a.webp', aigc: false },
            { id: 'no-note', route: 'Toon', title_en: 'No Note', title_zh: '无说明', summary_en: 's', summary_zh: 's', command: 'cmd', resolution: '1920x1080', fps: 24, duration_sec: 6, video_url: 'https://example.com/b.mp4', poster_url: 'https://example.com/b.webp', aigc: false },
          ],
        }),
      };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        groups: [{ id: 'core', en: 'Core', zh: '核心' }],
        docs: [
          { id: 'd1', group: 'core', lang: 'en', title: 'Doc 1', path: 'README.md', summary: 's1', githubUrl: 'https://github.com/zz8011/beiming-engine/blob/main/README.md', markdown: '# Doc 1\nBody' },
          { id: 'd2', group: 'core', lang: 'en', title: 'Doc 2', path: 'docs/CLI.md', summary: 's2', githubUrl: 'https://github.com/zz8011/beiming-engine/blob/main/docs/CLI.md', markdown: '# Doc 2\nBody' },
        ],
      }),
    };
  };
  try {
    await import('../../site/js/app.js?case=p2-2-5');
    await flushMicrotasks();
    const notes = grid.findAll((n) => n.getAttribute('data-showcase-note') !== null);
    assert.equal(notes.length, 1, 'only cards with non-empty item.note should render note element');
    assert.equal(notes[0].getAttribute('data-showcase-note'), 'with-note');
    assert.equal(notes[0].textContent, '72 frames, 32 spp');

    const openBtns = docsList.findAll((n) => n.getAttribute('data-doc-open') !== null);
    assert.equal(openBtns.length, 2);
    openBtns[0].click();
    drawerBody.scrollTop = 320;
    openBtns[1].click();
    assert.equal(drawerBody.scrollTop, 0, 'openDrawer must reset drawerBody.scrollTop to 0');
  } finally {
    globalThis.document = prevDoc;
    globalThis.fetch = prevFetch;
  }
});

test('BE-PR418-P2-4: data-site-error banner renders on failed fetch and switches cleanly between EN and ZH', async () => {
  const prevDoc = globalThis.document;
  const prevFetch = globalThis.fetch;
  const prevConsoleErr = console.error;
  const { doc, errBanner, langToggle } = createMiniDom();
  globalThis.document = doc;
  globalThis.fetch = async () => ({ ok: false, status: 503, json: async () => ({}) });
  console.error = () => {};
  try {
    await import('../../site/js/app.js?case=p2-4');
    await flushMicrotasks();
    assert.equal(errBanner.hidden, false, 'error banner must be visible when data fetch fails');
    assert.match(errBanner.textContent, /Unable to load site data/);
    langToggle.click();
    assert.equal(errBanner.hidden, false, 'error banner must stay visible after switching to ZH');
    assert.match(errBanner.textContent, /站点数据加载失败/);
    langToggle.click();
    assert.match(errBanner.textContent, /Unable to load site data/);
  } finally {
    console.error = prevConsoleErr;
    globalThis.document = prevDoc;
    globalThis.fetch = prevFetch;
  }
});

test('BE-PR418-P2-3 & P2-5: Route Ledger distinguishes MIT core vs Route B license boundary and showcaseNote avoids Native/原生 misuse', () => {
  const html = fs.readFileSync(path.join(ROOT, 'site/index.html'), 'utf8');
  const js = fs.readFileSync(path.join(ROOT, 'site/js/app.js'), 'utf8');
  assert.match(html, /MIT · B: FSL-1\.1-ALv2/, 'Route Ledger head must distinguish MIT core from Route B boundary');
  assert.match(html, /packages\/r3d · <span class="nowrap">FSL-1\.1-ALv2<\/span>/, 'Route B ledger entry must keep Route B license badge non-wrapping');
  assert.doesNotMatch(html, /\bRAEA\b/i, 'site/index.html must not leak banned upstream codename');
  assert.doesNotMatch(js, /\b(?:innerHTML|outerHTML|document\.write)\b/, 'site/js/app.js must not use unsafe DOM sinks');
  assert.doesNotMatch(html, /Native renders from open-source scenes/, 'showcaseNote must align with D12 and not misuse Native');
  assert.doesNotMatch(js, /Native renders from open-source scenes|开源场景原生渲染出片/, 'COPY.showcaseNote must align with D12');
});
