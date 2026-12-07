// 离线包（tools/standalone/build.mjs）在真实 Chromium 里的零外联金丝雀：
//   1. 用纯 Node 内联器打出一份含 JSON 模块、CSS 与图片的单文件 HTML；
//   2. 分别以 file:// 与回环 http:// 两种入口加载同一份终包，验证 JSON 模块真正执行、CSS 真正生效；
//   3. 除 HTTP 入口那一次文档请求外，回环服务器不得收到任何额外请求（零外联）；
//   4. 对已交付的文档直接调用 fetch / <img> / <script>，验证 CSP 分别拦下 connect-src、img-src、script-src-elem。
// 本文件需要无头浏览器，按域划分必须留在装浏览器的 render 分片（tests/cli/ 是无浏览器的纯单测域）；
// 缺浏览器时整条用例按 skip 声明跳过，不在用例内部调用 t.skip()。
//   node --test tests/render/standalone-offline-canary.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { browserOk } from '../ci/browser.mjs';
import { launchBrowser } from '../../engine/render/lib/gpu.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const BUILD = path.join(ROOT, 'tools/standalone/build.mjs');
const LOCK = JSON.parse(fs.readFileSync(path.join(ROOT, 'fonts/fonts.lock.json'), 'utf8'));
const LOCK_FONT = LOCK.fonts.find(f => f.id === 'ma-shan-zheng');
const browserSkip = !browserOk ? '没有 Playwright 浏览器（npm run setup）' : false;

function makeFixture(t, { style = { id: 'beiming-original', version: 1 }, html = '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>t</title></head><body><script type="module" src="./main.js"></script></body></html>\n', parentDir = os.tmpdir() } = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(parentDir, 'beiming-standalone-test-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  fs.mkdirSync(path.join(dir, 'fonts'), { recursive: true });
  const fontBytes = Buffer.from('wOF2dummy-subset-bytes');
  const fontSha = createHash('sha256').update(fontBytes).digest('hex');
  fs.writeFileSync(path.join(dir, 'fonts/bm-title-400.woff2'), fontBytes);
  fs.writeFileSync(path.join(dir, 'fonts', path.basename(LOCK_FONT.licenseFile)), 'OFL license text\n');
  fs.writeFileSync(path.join(dir, 'fonts/fonts.json'), JSON.stringify({
    fonts: [{
      family: 'BM Title',
      weight: 400,
      chars: '测',
      file: 'bm-title-400.woff2',
      sha256: fontSha,
      source: { id: LOCK_FONT.id, version: LOCK_FONT.version, sha256: LOCK_FONT.sha256 },
    }],
  }, null, 2));

  const film = {
    schemaVersion: 2,
    id: 'standalone-fixture',
    fonts: [{ family: 'BM Title', source: LOCK_FONT.id, weight: 400 }],
    texts: [{ id: 't1', text: '测', font: 'BM Title' }],
    standalone: { plates: [] },
  };
  if (style !== null) film.style = style;
  fs.writeFileSync(path.join(dir, 'film.json'), JSON.stringify(film, null, 2));
  fs.writeFileSync(path.join(dir, 'index.html'), html);
  fs.writeFileSync(path.join(dir, 'main.js'), 'export const ok = window.__WX_ASSETS != null;\nconsole.log(ok);\n');
  return dir;
}

function runBuild(filmDir, viteDir = path.join(filmDir, 'no-vite-installed')) {
  return spawnSync(process.execPath, [BUILD, filmDir, '--json'], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 60_000,
    // 即使开发机额外装了 Vite，也稳定覆盖零依赖内联路径。
    env: { ...process.env, BEIMING_VITE_DIR: viteDir },
  });
}

function packedHtml(dir, viteDir) {
  const result = runBuild(dir, viteDir);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return fs.readFileSync(path.join(dir, 'out/standalone/index.html'), 'utf8');
}

function pageWith(content) {
  return '<meta http-equiv="refresh" content="0;url=data:text/plain,ok"><meta charset="utf-8">' +
    `<!-- ${'填'.repeat(80)} -->${content}<script type="module" src="./main.js"></script>`;
}

function makeOfflinePage(t) {
  const dir = makeFixture(t, { html: pageWith('<link rel="stylesheet" href="main.css">') });
  fs.writeFileSync(path.join(dir, 'dot.png'), Buffer.from([1, 2, 3]));
  fs.writeFileSync(path.join(dir, 'main.css'), 'body{color:rgb(7,8,9);background-image:url(dot.png)}');
  fs.writeFileSync(path.join(dir, 'a.json'), '{"n":42}');
  fs.writeFileSync(path.join(dir, 'main.js'), `import a from './a.json' with {type:'json'}; window.answer = a.n;`);
  const html = packedHtml(dir);
  assert.match(html, /data:image\/png;base64,AQID/);
  return { dir, html };
}

test('Chromium 回环金丝雀在 file 和 HTTP 页面上验证离线执行与 CSP', { skip: browserSkip, timeout: 60_000 }, async t => {
  const { dir, html } = makeOfflinePage(t);
  const requests = [];
  const server = createServer((req, res) => {
    requests.push(req.url);
    if (req.url === '/page') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
    } else {
      res.writeHead(404).end();
    }
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const browser = await launchBrowser();
  try {
    for (const url of [pathToFileURL(path.join(dir, 'out/standalone/index.html')).href, origin + '/page']) {
      const expected = url === origin + '/page' ? ['/page'] : [];
      const page = await browser.newPage();
      await page.goto(url);
      assert.deepEqual(await page.locator('head > meta').evaluateAll(tags =>
        tags.map(tag => [tag.getAttribute('charset'), tag.httpEquiv])), [['utf-8', ''], [null, 'Content-Security-Policy']]);
      assert.equal(await page.evaluate(() => window.answer), 42);
      assert.equal(await page.evaluate(() => getComputedStyle(document.body).color), 'rgb(7, 8, 9)');
      assert.deepEqual(requests, expected);
      // 对已交付的文档直接调用浏览器资源 API，分别等待真正的 CSP 违规事件。
      await page.evaluate(origin => {
        window.violations = [];
        document.addEventListener('securitypolicyviolation', e => {
          if (e.blockedURI.startsWith(origin)) window.violations.push(e.effectiveDirective);
        });
        void fetch(origin + '/fetch').catch(() => {});
        const img = new Image();
        img.src = origin + '/image';
        const script = document.createElement('script');
        script.src = origin + '/script';
        document.body.append(img, script);
      }, origin);
      await page.waitForFunction(() => ['connect-src', 'img-src', 'script-src-elem'].every(d => window.violations.includes(d)));
      await page.close();
      assert.deepEqual(requests, expected);
    }
    t.diagnostic(`Chromium ${browser.version()}，file 与 HTTP 均执行 JSON 模块、应用 CSS；文档请求 ${requests.length}，额外回环请求 ${requests.filter(url => url !== '/page').length}`);
  } finally { await browser.close(); }
});
