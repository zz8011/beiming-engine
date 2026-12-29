// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
// Regression tests for tools/site-qa.mjs (S1 static audit, --build, and fail-closed checks).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { fsRetryRm } from '../../core/foundation/atomic-fs.mjs';
import { BUILD_MARKER_FILE, BUILD_MARKER_ID } from '../../tools/build-pages.mjs';
import { allocateEphemeralPort, runStaticAudit, startServer } from '../../tools/site-qa.mjs';
import { decodeHtmlEntities, formatAigcDisclosure, sanitizeExcerpt } from '../../site/js/app.js';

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
  await assertPortBindable(port);
});

test('BE-PR416-P2-8: CLI normal exit with --server python passes dual-viewport QA, writes 6 PNGs, and leaves zero orphan server', async (t) => {
  const base = makeTmp(t, 'bm-site-qa-cli-ok-');
  const siteDir = path.join(base, 'site');
  const qaOut = path.join(base, 'qa-out');
  const buildRes = spawnSync(process.execPath, [path.join(ROOT, 'tools/build-pages.mjs'), '--out', siteDir], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(buildRes.status, 0);

  const port = await allocateEphemeralPort();
  const res = spawnSync(
    process.execPath,
    [SITE_QA, '--dir', siteDir, '--out', qaOut, '--server', 'python', '--port', String(port)],
    { cwd: ROOT, encoding: 'utf8', timeout: 45000 },
  );
  assert.equal(res.status, 0, `site-qa normal CLI exit failed:\n${res.stdout}\n${res.stderr}`);
  const report = JSON.parse(fs.readFileSync(path.join(qaOut, 'report.json'), 'utf8'));
  assert.equal(report.ok, true);
  assert.ok(report.results.some((r) => r.name.includes('1440x900') && r.pass));
  assert.ok(report.results.some((r) => r.name.includes('390x844') && r.pass));
  assert.ok(report.results.some((r) => r.name.includes('drawer') && r.pass));
  const expectedPngs = [
    '01-desktop-1440-home-en.png',
    '02-desktop-1440-showcase-en.png',
    '03-desktop-1440-docs-drawer-en.png',
    '04-desktop-1440-home-zh.png',
    '05-mobile-390-home-en.png',
    '06-mobile-390-drawer-zh.png',
  ];
  for (const name of expectedPngs) {
    const stat = fs.statSync(path.join(qaOut, name));
    assert.ok(stat.size > 1000, `expected non-empty screenshot ${name}, got ${stat.size} bytes`);
  }
  await assertPortBindable(port);
});

test('BE-PR416-P2-4/5 & zero-innerHTML guard: static site JS/CSS enforce safe DOM and focus-visible', () => {
  const js = fs.readFileSync(path.join(ROOT, 'site/js/app.js'), 'utf8');
  const css = fs.readFileSync(path.join(ROOT, 'site/css/app.css'), 'utf8');
  assert.doesNotMatch(js, /\binnerHTML\b/, 'site/js/app.js must not use innerHTML');
  assert.ok(js.indexOf('bindShellControls()') < js.indexOf("fetch('./data/showcase.json')"), 'lang toggle must bind before fetch');
  assert.match(css, /:focus-visible/, 'site/css/app.css must define :focus-visible ring');
  assert.match(js, /loading:\s*'eager'/, 'showcase posters must load eagerly');
});

test('inline Markdown & HTML entity sanitizer strips raw tags, badges, and decodes entities safely', () => {
  assert.equal(decodeHtmlEntities('sample &amp; &lt;rebuild&gt; &quot;ok&quot; &#39;x&#39;'), 'sample & <rebuild> "ok" \'x\'');
  assert.equal(
    sanitizeExcerpt('**Code** is `film`<br/>[![badge](https://ex/a.svg)](https://ex) *Kun* &amp; [Docs](docs/CLI.md)'),
    'Code is film Kun & Docs',
  );
});
