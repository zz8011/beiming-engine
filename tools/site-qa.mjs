#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
// Static + headless browser QA gate for GitHub Pages output (out/site).
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import process from 'node:process';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { isMain } from '../core/foundation/cli.mjs';
import { killProcessTree } from '../core/foundation/proc.mjs';
import { resolvePython, pythonEnv } from './env/py.mjs';
import { BUILD_MARKER_FILE, BUILD_MARKER_ID, checkHtmlLinks, isSameOrDescendant, scanSiteOutput, validateShowcaseManifest } from './build-pages.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp' };

export function runStaticAudit(dir) {
  const rows = [];
  const check = (name, pass, info = '') => rows.push({ gate: 'S1', name, pass: Boolean(pass), info });
  const indexHtmlPath = path.join(dir, 'index.html');
  check('index.html exists without <!-- @works -->', fs.existsSync(indexHtmlPath) && !/<!--\s*@works\s*-->/.test(fs.readFileSync(indexHtmlPath, 'utf8')));

  let marker = null;
  try { marker = JSON.parse(fs.readFileSync(path.join(dir, BUILD_MARKER_FILE), 'utf8')); } catch { /* handled below */ }
  check(`${BUILD_MARKER_FILE} valid schema`, marker?.schemaVersion === 1 && marker?.marker === BUILD_MARKER_ID && marker?.counts?.showcase === 4 && marker?.counts?.docs >= 30, marker ? JSON.stringify(marker.counts) : 'missing');

  let showcase = null;
  try { showcase = validateShowcaseManifest(JSON.parse(fs.readFileSync(path.join(dir, 'data', 'showcase.json'), 'utf8'))); } catch (e) { check('data/showcase.json valid', false, e.message); }
  if (showcase) check('data/showcase.json has 4 open-source items', showcase.items.length === 4, `count=${showcase.items.length}`);

  let docs = null;
  try { docs = JSON.parse(fs.readFileSync(path.join(dir, 'data', 'docs.json'), 'utf8')); } catch { /* handled below */ }
  const docArr = Array.isArray(docs?.docs) ? docs.docs : [];
  const bilingualOk = docArr.some((d) => d.lang === 'en' && d.markdown?.trim()) && docArr.some((d) => d.lang === 'zh' && d.markdown?.trim());
  const noForbidden = !docArr.some((d) => /^(docs\/cases\/|docs\/style-baselines\/|cases\/)|^docs\/rights\/register\.md$/.test(d.path || ''));
  check('data/docs.json >=30 bilingual SSOT docs', docArr.length >= 30 && bilingualOk && noForbidden, `count=${docArr.length}`);

  try { checkHtmlLinks(dir); check('zero broken local HTML links', true); } catch (e) { check('zero broken local HTML links', false, e.message); }
  try { scanSiteOutput(dir); check('zero compliance or banned-term leaks', true); } catch (e) { check('zero compliance or banned-term leaks', false, e.message); }
  return rows;
}

export function allocateEphemeralPort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

// Runs Python's ThreadingHTTPServer with a stdin-EOF watcher so srv.stop() closes
// the listening socket cleanly even behind Windows venv/py launcher child processes.
const PY_HTTP_SERVER = [
  'import functools, http.server, sys, threading',
  'http.server.SimpleHTTPRequestHandler.protocol_version = "HTTP/1.0"',
  'class Server(http.server.ThreadingHTTPServer):',
  '    daemon_threads = True',
  '    block_on_close = False',
  // Winsock2 下 SO_REUSEADDR 能与同用户的监听器双绑，端口被占时就报不出 WSAEADDRINUSE
  '    allow_reuse_address = sys.platform != "win32"',
  'handler = functools.partial(http.server.SimpleHTTPRequestHandler, directory=sys.argv[2])',
  "with Server(('127.0.0.1', int(sys.argv[1])), handler) as httpd:",
  '    def watch():',
  '        try:',
  '            if sys.stdin is not None:',
  '                (sys.stdin.buffer if hasattr(sys.stdin, "buffer") else sys.stdin).read(1)',
  '        except Exception:',
  '            pass',
  '        httpd.shutdown()',
  '    threading.Thread(target=watch, daemon=True).start()',
  '    print(f"READY {httpd.server_address[1]}", flush=True)',
  '    httpd.serve_forever(0.05)',
].join('\n');

function trackClosed(child) {
  return new Promise((resolve) => {
    if (!child) { resolve(); return; }
    child.once('close', () => resolve());
    child.once('error', () => resolve());
  });
}

function waitClosed(closedPromise, ms) {
  if (ms <= 0) return Promise.resolve(false);
  let timer;
  return Promise.race([
    closedPromise.then(() => true),
    new Promise((resolve) => { timer = setTimeout(() => resolve(false), ms); timer.unref?.(); }),
  ]).finally(() => clearTimeout(timer));
}

async function killWin32Tree(child, timeoutMs = 2000) {
  if (!child?.pid) return;
  for (let attempt = 0; attempt < 2; attempt++) {
    const res = await new Promise((resolve) => {
      const killer = spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      const timer = setTimeout(() => { try { killer.kill('SIGKILL'); } catch { /* ignore */ } resolve({ code: null }); }, Math.max(timeoutMs, 15000));
      timer.unref?.();
      killer.once('error', () => { clearTimeout(timer); resolve({ code: null }); });
      killer.once('exit', (code) => { clearTimeout(timer); resolve({ code }); });
    });
    if (res.code === 0 || res.code === 128) break;
    if (child.exitCode !== null || child.signalCode !== null) break;
    await new Promise((r) => setTimeout(r, 40));
  }
  if (child.exitCode === null && child.signalCode === null) {
    try { child.kill('SIGKILL'); } catch { /* already exited */ }
  }
}

// POSIX：killProcessTree 只对以 child.pid 为号的进程组发信号，非 detached 子进程不在这样的组里，
// 组杀会因 ESRCH 被当作「已退出」而漏杀，所以之后总要对子进程本身补发一次。
async function killTree(child, graceful, graceMs) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  try { await killProcessTree(child.pid, { graceful, graceMs }); } catch { /* 组杀失败，退到只杀直接子进程 */ }
  try { child.kill(graceful ? 'SIGTERM' : 'SIGKILL'); } catch { /* already exited */ }
}

export async function stopChild(child, { closedPromise = null, timeoutMs = 2000, graceMs = 1000 } = {}) {
  if (!child) return;
  if (!closedPromise) {
    // 事后才挂的 close 监听等不到已触发的事件：子进程已退出就直接返回，免得干等到超时
    if (child.exitCode !== null || child.signalCode !== null) return;
    closedPromise = trackClosed(child);
  }
  if (child.exitCode === null && child.signalCode === null && child.stdin && !child.stdin.destroyed) {
    try { child.stdin.end(); } catch { /* ignore */ }
    await waitClosed(closedPromise, Math.min(graceMs, timeoutMs));
  }
  if (child.exitCode === null && child.signalCode === null) {
    if (process.platform === 'win32') {
      await killWin32Tree(child, timeoutMs);
    } else if (child.pid) {
      await killTree(child, true, timeoutMs);
    } else {
      try { child.kill('SIGKILL'); } catch { /* already exited */ }
    }
  }
  if (!(await waitClosed(closedPromise, timeoutMs))) {
    if (child.pid) {
      if (process.platform === 'win32') await killWin32Tree(child, timeoutMs);
      else await killTree(child, false, 500);
    }
    for (const s of [child.stdin, child.stdout, child.stderr]) {
      try { s?.destroy(); } catch { /* ignore */ }
    }
    await waitClosed(closedPromise, 500);
  }
}

export async function startServer(dir, port, kind) {
  if (kind === 'python') {
    const py = await resolvePython({ root: ROOT });
    if (!py.ok) throw new Error(py.error || 'Python unavailable');
    const actualPort = port > 0 ? port : await allocateEphemeralPort();
    const child = spawn(py.cmd, [...py.args, '-c', PY_HTTP_SERVER, String(actualPort), dir], {
      cwd: ROOT,
      env: pythonEnv(process.env, { root: ROOT }),
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
      windowsHide: true,
    });
    const closedPromise = trackClosed(child);
    let stopPromise = null;
    const stop = () => (stopPromise ??= stopChild(child, { closedPromise }));
    let log = '';
    let ready = false;
    let spawnErr = null;
    child.stdin.on('error', () => { /* child exited before stdin closed */ });
    child.once('error', (err) => { spawnErr = err; log += `${err.message}\n`; });
    child.stdout.on('data', (d) => {
      log += d;
      if (!ready && /^READY \d+/m.test(log)) ready = true;
    });
    child.stderr.on('data', (d) => { log += d; });
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      if (spawnErr || child.exitCode !== null || child.signalCode !== null) {
        await waitClosed(closedPromise, 500);
        return { stop, log, exitedEarly: true, port: actualPort };
      }
      if (ready) {
        try {
          const r = await fetch(`http://127.0.0.1:${actualPort}/`, { signal: AbortSignal.timeout(1500) });
          await r.body?.cancel?.();
          if ((r.ok || r.status === 404) && child.exitCode === null && child.signalCode === null) {
            return { stop, log, child, port: actualPort };
          }
        } catch { /* retry */ }
      }
      await new Promise((r) => setTimeout(r, 60));
    }
    await stop();
    throw new Error(`Python http.server failed to start:\n${log}`);
  }
  const realRoot = fs.realpathSync(dir);
  const server = http.createServer((req, res) => {
    let clean;
    try { clean = decodeURIComponent((req.url || '/').split('?')[0]); }
    catch { res.writeHead(400); res.end('Bad Request'); return; }
    const rel = clean === '/' ? 'index.html' : clean.replace(/^\/+/, '');
    const target = path.resolve(realRoot, rel);
    if (!isSameOrDescendant(realRoot, target)) { res.writeHead(403); res.end('Forbidden'); return; }
    if (!fs.existsSync(target)) { res.writeHead(404); res.end('Not Found'); return; }
    let realTarget;
    try { realTarget = fs.realpathSync(target); } catch { res.writeHead(404); res.end('Not Found'); return; }
    if (!isSameOrDescendant(realRoot, realTarget)) { res.writeHead(403); res.end('Forbidden'); return; }
    if (fs.statSync(realTarget).isDirectory()) { res.writeHead(404); res.end('Not Found'); return; }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(realTarget).toLowerCase()] || 'application/octet-stream' });
    fs.createReadStream(realTarget).pipe(res);
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); });
  return { stop: () => new Promise((r) => server.close(r)), log: '', port: server.address().port };
}

async function runBrowserSmoke(url, chromePath, outDir, { liveMedia = false } = {}) {
  const rows = [];
  const check = (name, pass, info = '') => rows.push({ gate: 'S2', name, pass: Boolean(pass), info });
  const browser = await chromium.launch({ headless: true, ...(chromePath ? { executablePath: chromePath } : {}) });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const errors = [];
    page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('response', (r) => { if (r.url().startsWith(url) && r.status() >= 400) errors.push(`${r.status()} ${r.url()}`); });
    const stubPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');
    if (!liveMedia) {
      await page.route(/^https?:\/\/(?!127\.0\.0\.1|localhost)/i, (route) => route.fulfill({ status: 200, contentType: 'image/png', body: stubPng }));
    }
    await page.goto(url, { waitUntil: 'networkidle' });
    await page.waitForSelector('[data-showcase-card]');
    await page.waitForSelector('[data-doc-item]');
    await page.evaluate(() => Promise.race([
      Promise.all([...document.querySelectorAll('.media-frame img')].map((img) => (
        img.complete ? Promise.resolve() : new Promise((r) => { img.addEventListener('load', r, { once: true }); img.addEventListener('error', r, { once: true }); })
      ))),
      new Promise((r) => setTimeout(r, 15000)),
    ]));
    const posters = await page.evaluate(() => [...document.querySelectorAll('[data-showcase-card]')].map((c) => {
      const img = c.querySelector('.media-frame img');
      return { id: c.getAttribute('data-showcase-card'), complete: Boolean(img?.complete), naturalWidth: img?.naturalWidth || 0, naturalHeight: img?.naturalHeight || 0 };
    }));
    const shots = [];
    const snap = async (name) => {
      if (!outDir) return;
      fs.mkdirSync(outDir, { recursive: true });
      const file = path.join(outDir, name);
      await page.screenshot({ path: file });
      shots.push(name);
    };
    const overflow = () => page.evaluate(() => ({ sw: document.documentElement.scrollWidth, iw: window.innerWidth }));
    const enTitle = await page.textContent('h1');
    const counts = await page.evaluate(() => ({
      cards: document.querySelectorAll('[data-showcase-card]').length,
      docs: document.querySelectorAll('[data-doc-item]').length,
    }));
    const aigcEn = await page.evaluate(() => ({
      aigcCard: document.querySelector('[data-showcase-card="native-beiming-r3d"] [data-aigc-disclosure]')?.textContent?.trim() || '',
      nonAigcCard: document.querySelector('[data-showcase-card="pathtrace-studio"] [data-aigc-disclosure]')?.textContent?.trim() || '',
    }));
    const deskOv = await overflow();
    await snap('01-desktop-1440-home-en.png');
    await page.locator('#showcase').scrollIntoViewIfNeeded();
    await snap('02-desktop-1440-showcase-en.png');
    await page.click('[data-doc-open]');
    const drawerOpened = await page.evaluate(() => {
      const d = document.querySelector('[data-doc-drawer]');
      return Boolean(d && !d.hidden && document.querySelector('[data-drawer-body]')?.textContent?.trim());
    });
    await snap('03-desktop-1440-docs-drawer-en.png');
    await page.click('[data-drawer-close]');
    const drawerClosed = await page.evaluate(() => Boolean(document.querySelector('[data-doc-drawer]')?.hidden));
    await page.click('[data-lang-toggle]');
    const zhTitle = await page.textContent('h1');
    const aigcZh = await page.evaluate(() => document.querySelector('[data-showcase-card="native-beiming-r3d"] [data-aigc-disclosure]')?.textContent?.trim() || '');
    await page.evaluate(() => window.scrollTo(0, 0));
    await snap('04-desktop-1440-home-zh.png');
    await page.click('[data-lang-toggle]');
    await page.setViewportSize({ width: 390, height: 844 });
    await page.evaluate(() => window.scrollTo(0, 0));
    const mobOv = await overflow();
    await snap('05-mobile-390-home-en.png');
    await page.click('[data-lang-toggle]');
    await page.click('[data-doc-open]');
    await snap('06-mobile-390-drawer-zh.png');
    await page.click('[data-drawer-close]');
    check('rendered 4 showcase cards & >=30 docs', counts.cards === 4 && counts.docs >= 30, JSON.stringify(counts));
    const posterInfo = posters.map((p) => `${p.id}:${p.complete ? p.naturalWidth : 0}x${p.naturalHeight}`).join(', ');
    check('all 4 showcase posters loaded', posters.length === 4 && posters.every((p) => p.complete && p.naturalWidth > (liveMedia ? 1 : 0)), posterInfo);
    check('EN/ZH toggle renders non-empty bilingual copy', Boolean(enTitle?.trim() && zhTitle?.trim() && enTitle !== zhTitle), `${enTitle} / ${zhTitle}`);
    check('D11 AIGC disclosure shown only on aigc=true cards', Boolean(aigcEn.aigcCard && aigcZh && !aigcEn.nonAigcCard), `${aigcEn.aigcCard} / ${aigcZh}`);
    check('SSOT docs drawer opens and closes cleanly', drawerOpened && drawerClosed, `open=${drawerOpened} close=${drawerClosed}`);
    check('desktop 1440x900 zero horizontal overflow', deskOv.sw <= deskOv.iw, `${deskOv.sw}<=${deskOv.iw}`);
    check('mobile 390x844 zero horizontal overflow', mobOv.sw <= mobOv.iw, `${mobOv.sw}<=${mobOv.iw}`);
    if (outDir) check('6 dual-viewport QA screenshots captured', shots.length === 6, shots.join(', '));
    check('zero console/page/local-HTTP errors', errors.length === 0, errors.join(' | '));
  } finally {
    await browser.close();
  }
  return rows;
}

function parseArgs(argv) {
  const opts = { dir: path.join(ROOT, 'out/site'), port: 0, out: path.join(ROOT, 'out/qa/site'), server: 'range', only: 'all', build: false, liveMedia: false, s1Only: false, chrome: process.env.BEIMING_CHROME || '' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h' || a === '--help') return { help: true };
    if (a === '--dir') opts.dir = path.resolve(argv[++i]);
    else if (a === '--port') opts.port = Number(argv[++i]);
    else if (a === '--out') opts.out = path.resolve(argv[++i]);
    else if (a === '--server') opts.server = argv[++i];
    else if (a === '--only') opts.only = argv[++i];
    else if (a === '--chrome') opts.chrome = argv[++i];
    else if (a === '--build') opts.build = true;
    else if (a === '--live-media') opts.liveMedia = true;
    else if (a === '--s1-only') opts.s1Only = true;
    else throw Object.assign(new Error(`不认识的参数：${a}`), { exitCode: 2 });
  }
  return opts;
}

if (isMain(import.meta.url)) {
  let opts;
  try { opts = parseArgs(process.argv.slice(2)); } catch (err) { console.error(err.message); process.exit(err.exitCode || 1); }
  if (opts.help) {
    console.log('用法：node tools/site-qa.mjs [--dir <dir>] [--port <n>] [--out <dir>] [--build] [--server range|python] [--only static|all] [--chrome <bin>]');
    process.exit(0);
  }
  const writeReport = (payload) => {
    fs.mkdirSync(opts.out, { recursive: true });
    fs.writeFileSync(path.join(opts.out, 'report.json'), `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  };
  const results = [];
  let srv = null;
  let exitCode = 1;
  try {
    if (opts.build) {
      const r = spawnSync(process.execPath, ['tools/build-pages.mjs', '--out', opts.dir], { cwd: ROOT, encoding: 'utf8', windowsHide: true });
      fs.mkdirSync(opts.out, { recursive: true });
      fs.writeFileSync(path.join(opts.out, 'build.log'), `${r.stdout || ''}${r.stderr || ''}`, 'utf8');
      results.push({ gate: 'S1', name: 'builder exit code 0', pass: r.status === 0, info: `exit=${r.status}` });
    }
    writeReport({ ok: false, status: 'running', results });
    results.push(...runStaticAudit(opts.dir));
    if (opts.only !== 'static') {
      srv = await startServer(opts.dir, opts.port, opts.server);
      if (srv.log) fs.writeFileSync(path.join(opts.out, 'server.log'), srv.log, 'utf8');
      const onSig = async (sig, code) => {
        writeReport({ ok: false, status: 'interrupted', error: sig, results });
        if (srv) await srv.stop();
        process.exit(code);
      };
      process.once('SIGTERM', () => { void onSig('SIGTERM', 143); });
      process.once('SIGINT', () => { void onSig('SIGINT', 130); });
      if (srv.exitedEarly) results.push({ gate: 'S2', name: 'local server started', pass: false, info: srv.log.trim() });
      else if (opts.s1Only) {
        const [homeRes, docsRes] = await Promise.all([fetch(`http://127.0.0.1:${srv.port}/`), fetch(`http://127.0.0.1:${srv.port}/data/docs.json`)]);
        results.push({ gate: 'S2', name: 'local server serves / and /data/docs.json', pass: homeRes.status === 200 && docsRes.status === 200, info: `${homeRes.status}/${docsRes.status}` });
      } else results.push(...await runBrowserSmoke(`http://127.0.0.1:${srv.port}/`, opts.chrome, opts.out, { liveMedia: opts.liveMedia }));
    }
    const failed = results.filter((r) => !r.pass);
    writeReport({ ok: failed.length === 0, status: failed.length === 0 ? 'passed' : 'failed', results });
    for (const r of results) console.log(`[${r.gate}] ${r.pass ? 'PASS' : 'FAIL'} ${r.name}${r.info ? ` (${r.info})` : ''}`);
    exitCode = failed.length === 0 ? 0 : 1;
  } catch (err) {
    writeReport({ ok: false, status: 'error', error: String(err?.message || err), results });
    console.error(`[site-qa] ERROR: ${err?.message || err}`);
  } finally {
    if (srv) await srv.stop();
  }
  process.exit(exitCode);
}
