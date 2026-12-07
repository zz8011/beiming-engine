import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkEmbedded, isFilmEntry, loadVite, verifyAssetIntegrity } from '../../tools/standalone/build.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const BUILD = path.join(ROOT, 'tools/standalone/build.mjs');
const LOCK = JSON.parse(fs.readFileSync(path.join(ROOT, 'fonts/fonts.lock.json'), 'utf8'));
const LOCK_FONT = LOCK.fonts.find(f => f.id === 'ma-shan-zheng');

function makeFixture(t, { style = { id: 'beiming-original', version: 1 }, html = '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>t</title></head><body><script type="module" src="./main.js"></script></body></html>\n' } = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-standalone-test-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  fs.mkdirSync(path.join(dir, 'fonts'), { recursive: true });
  const fontBytes = Buffer.from('wOF2dummy-subset-bytes');
  const fontSha = createHash('sha256').update(fontBytes).digest('hex');
  fs.writeFileSync(path.join(dir, 'fonts/bm-title-400.woff2'), fontBytes);
  fs.writeFileSync(path.join(dir, 'fonts/OFL.txt'), 'OFL license text\n');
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

function runBuild(filmDir) {
  return spawnSync(process.execPath, [BUILD, filmDir, '--json'], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 60_000,
    // 即使开发机额外装了 Vite，也稳定覆盖零依赖内联路径。
    env: { ...process.env, BEIMING_VITE_DIR: path.join(filmDir, 'no-vite-installed') },
  });
}

test('Vite 的 POSIX 模块 ID 匹配 Windows 入口（含盘符/目录大小写差异），不匹配同名的别处入口或虚拟模块', () => {
  const entry = String.raw`示例工作区\演示\film\main.js`;
  assert.ok(isFilmEntry('示例工作区/演示/film/main.js', entry));
  assert.ok(!isFilmEntry('示例工作区/演示/other/main.js', entry));
  const winUpper = 'D:', winLower = 'd:';
  assert.ok(isFilmEntry(`${winUpper}/Work/Demo/film/main.js`, `${winLower}\\work\\demo\\film\\main.js`));
  assert.ok(!isFilmEntry(`${winUpper}/Work/Demo/other/main.js`, `${winLower}\\work\\demo\\film\\main.js`));
  assert.ok(!isFilmEntry('\0rolldown/runtime.js', entry));
});

test('没有注入资源、缺少任一字体或缺底板，都不能交付离线包', () => {
  const embedded = { manifest: { fonts: [{file:'x.woff2'}] }, 'fonts/x.woff2':'data:font/woff2;base64,d09GMg==', 'plates/paper.webp':'data:image/webp;base64,UklGRg==' };
  const parts = ['window.__WX_ASSETS=', embedded['fonts/x.woff2'], embedded['plates/paper.webp']];
  checkEmbedded(parts.join(' '), embedded);
  for (const required of parts) assert.throws(() => checkEmbedded(parts.filter(x => x !== required).join(' '), embedded), { code:'contract.assets' });
});

test('固定哈希校验：音频与许可文件字节数或 SHA-256 不符时直接拒包', () => {
  const data = Buffer.from('beiming-audio-bytes');
  const sha256 = createHash('sha256').update(data).digest('hex');
  assert.equal(verifyAssetIntegrity(data, { bytes: data.length, sha256 }, 'audio/test.ogg'), sha256);
  assert.throws(() => verifyAssetIntegrity(data, { bytes: data.length + 1, sha256 }, 'audio/test.ogg'), { code: 'contract.assets' });
  assert.throws(() => verifyAssetIntegrity(data, { bytes: data.length, sha256: '0'.repeat(64) }, 'audio/test.ogg'), { code: 'contract.assets' });
});

test('film.json 缺 style 或未登记风格时返回 contract.style（退出 4），不抛未处理 TypeError', t => {
  for (const style of [null, { id: 'no-such-style', version: 99 }]) {
    const dir = makeFixture(t, { style });
    const r = runBuild(dir);
    assert.equal(r.status, 4, `style=${JSON.stringify(style)} 应退出 4，实际 ${r.status}：\n${r.stderr}\n${r.stdout}`);
    const env = JSON.parse(r.stdout);
    assert.equal(env.error.code, 'contract.style');
    assert.equal(fs.existsSync(path.join(dir, 'out/standalone.tmp')), false);
  }
});

test('打包后置检查失败时清理 out/standalone.tmp，不留临时目录', t => {
  const dir = makeFixture(t, {
    html: '<!doctype html><html lang="zh-CN"><head><title>no-charset</title></head><body><script type="module" src="./main.js"></script></body></html>\n',
  });
  const r = runBuild(dir);
  assert.equal(r.status, 4, `缺 UTF-8 声明应退出 4，实际 ${r.status}：\n${r.stderr}\n${r.stdout}`);
  const env = JSON.parse(r.stdout);
  assert.equal(env.error.code, 'contract.encoding');
  assert.equal(fs.existsSync(path.join(dir, 'out/standalone.tmp')), false, '异常退出后不得残留 out/standalone.tmp');
});

test('打包成功时 --json 信封的 outputs 列出单文件 HTML 与体积报告及对应 sha256', t => {
  const dir = makeFixture(t);
  const r = runBuild(dir);
  assert.equal(r.status, 0, `${r.stderr}\n${r.stdout}`);
  const env = JSON.parse(r.stdout);
  assert.equal(env.ok, true);
  assert.equal(env.outputs.length, 2, `outputs 应包含 HTML 与体积报告，实际：${JSON.stringify(env.outputs)}`);
  const htmlOut = env.outputs.find(o => o.path.endsWith('/out/standalone/index.html'));
  const sizeOut = env.outputs.find(o => o.path.endsWith('/out/standalone-size.json'));
  assert.ok(htmlOut, `outputs 缺少 index.html：${JSON.stringify(env.outputs)}`);
  assert.ok(sizeOut, `outputs 缺少 standalone-size.json：${JSON.stringify(env.outputs)}`);
  assert.equal(htmlOut.sha256, env.data.sha256);
  const actualSizeSha = createHash('sha256').update(fs.readFileSync(path.join(dir, 'out/standalone-size.json'))).digest('hex');
  assert.equal(sizeOut.sha256, actualSizeSha);
  assert.equal(fs.existsSync(path.join(dir, 'out/standalone.tmp')), false);
});

test('纯 Node 内联器只改真实导入，CSS 资源离线化且入口 data 模块保持合法 JS', t => {
  const dir = makeFixture(t, {
    html: '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>t</title><link rel="stylesheet" href="./main.css"></head><body><script type="module" src="./main.js"></script></body></html>\n',
  });
  fs.writeFileSync(path.join(dir, 'dep.js'), 'export const dep = 1;\n');
  fs.writeFileSync(path.join(dir, 'main.js'), [
    '// copied from \'three\'',
    'const text = "read from \'./dep.js\'";',
    'import { dep } from "./dep.js";',
    'const y = 1 </script/i.test("a");',
    'console.log(text, dep, y);',
  ].join('\n'));
  fs.writeFileSync(path.join(dir, 'paper.webp'), Buffer.from('RIFFsynthetic-webp'));
  fs.writeFileSync(path.join(dir, 'main.css'), 'body { background: url(./paper.webp); }\n');
  const r = runBuild(dir);
  assert.equal(r.status, 0, `${r.stderr}\n${r.stdout}`);
  const html = fs.readFileSync(path.join(dir, 'out/standalone/index.html'), 'utf8');
  assert.match(html, /data:image\/webp;base64,/);
  assert.ok(html.includes('window.__WX_ASSETS='));
  const src = /<script type="module" src="data:text\/javascript;base64,([^"]+)"><\/script>/.exec(html);
  assert.ok(src, '入口模块必须使用 base64 data URI，不能转义 </script 文本');
  const code = Buffer.from(src[1], 'base64').toString('utf8');
  assert.ok(code.includes('"read from \'./dep.js\'"'));
  assert.ok(code.includes("// copied from 'three'"));
  assert.ok(code.includes('const y = 1 </script/i.test("a")'));
  const checked = path.join(dir, 'packed-module.mjs');
  fs.writeFileSync(checked, code);
  const syntax = spawnSync(process.execPath, ['--check', checked], { encoding: 'utf8' });
  assert.equal(syntax.status, 0, syntax.stderr);
});

test('纯 Node 内联器拒绝路径穿越与符号链接逃逸，终包不含金丝雀', t => {
  const traversal = makeFixture(t);
  const outside = path.join(path.dirname(traversal), 'outside.js');
  fs.writeFileSync(outside, 'export const canary = "CANARY_SECRET";\n');
  fs.writeFileSync(path.join(traversal, 'main.js'), 'import "../outside.js";\n');
  const rTraversal = runBuild(traversal);
  assert.notEqual(rTraversal.status, 0);
  assert.equal(JSON.parse(rTraversal.stdout).error.code, 'contract.offline');

  const linked = makeFixture(t, {
    html: '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>t</title><link rel="stylesheet" href="./leak.css"></head><body><script type="module" src="./main.js"></script></body></html>\n',
  });
  const leak = path.join(path.dirname(linked), 'leak-outside.css');
  fs.writeFileSync(leak, 'body::after { content: "CANARY_SECRET"; }\n');
  fs.symlinkSync(leak, path.join(linked, 'leak.css'), 'file');
  const rLinked = runBuild(linked);
  assert.notEqual(rLinked.status, 0);
  assert.equal(JSON.parse(rLinked.stdout).error.code, 'contract.offline');
  for (const dir of [traversal, linked]) {
    const output = path.join(dir, 'out/standalone/index.html');
    if (fs.existsSync(output)) assert.ok(!fs.readFileSync(output, 'utf8').includes('CANARY_SECRET'));
  }
});

test('裸包、无空格导入、动态模板导入与 CSS 外链均 fail-closed', t => {
  for (const source of ['import"three";\n', 'await import(`three`);\n', 'await import("./" + name);\n']) {
    const dir = makeFixture(t);
    fs.writeFileSync(path.join(dir, 'main.js'), source);
    const r = runBuild(dir);
    assert.notEqual(r.status, 0, source);
    assert.equal(JSON.parse(r.stdout).error.code, 'env.vite-missing', source);
  }
  for (const css of ['body { background: url("https://example.invalid/ext.webp"); }', '@import "https://example.invalid/ext.css";']) {
    const dir = makeFixture(t, {
      html: '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>t</title><link rel="stylesheet" href="./main.css"></head><body><script type="module" src="./main.js"></script></body></html>\n',
    });
    fs.writeFileSync(path.join(dir, 'main.css'), css);
    const r = runBuild(dir);
    assert.notEqual(r.status, 0, css);
    assert.equal(JSON.parse(r.stdout).error.code, 'contract.offline', css);
  }
});

test('循环 ESM 依赖报清晰错误，不无限递归', t => {
  const dir = makeFixture(t);
  fs.writeFileSync(path.join(dir, 'main.js'), 'import "./dep.js";\n');
  fs.writeFileSync(path.join(dir, 'dep.js'), 'import "./main.js";\n');
  const r = runBuild(dir);
  assert.notEqual(r.status, 0);
  assert.equal(JSON.parse(r.stdout).error.code, 'env.vite-missing');
  assert.match(r.stdout, /循环 ESM/);
});

test('BEIMING_VITE_DIR 从显式目录解析 Vite 与 singlefile 插件', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-vite-dir-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const [name, source] of [
    ['vite', 'export const build = async () => "mock-build";\n'],
    ['vite-plugin-singlefile', 'export const viteSingleFile = () => ({ name: "mock-singlefile" });\n'],
  ]) {
    const pkg = path.join(dir, 'node_modules', name);
    fs.mkdirSync(pkg, { recursive: true });
    fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name, type: 'module', main: 'index.js', exports: './index.js' }));
    fs.writeFileSync(path.join(pkg, 'index.js'), source);
  }
  const previous = process.env.BEIMING_VITE_DIR;
  process.env.BEIMING_VITE_DIR = dir;
  t.after(() => { if (previous === undefined) delete process.env.BEIMING_VITE_DIR; else process.env.BEIMING_VITE_DIR = previous; });
  const vite = await loadVite();
  assert.equal(await vite.build(), 'mock-build');
  assert.equal(vite.viteSingleFile().name, 'mock-singlefile');
});

test('入口目录经符号链接/目录联接或大小写不同的路径别名传入时，仍能命中 main.js 并完成内联打包', t => {
  const dir = makeFixture(t);
  const aliasParent = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-standalone-alias-'));
  t.after(() => fs.rmSync(aliasParent, { recursive: true, force: true }));
  const aliasDir = path.join(aliasParent, 'film-link');
  fs.symlinkSync(dir, aliasDir, process.platform === 'win32' ? 'junction' : 'dir');

  const rLink = runBuild(aliasDir);
  assert.equal(rLink.status, 0, `符号链接/目录联接路径打包失败：\n${rLink.stderr}\n${rLink.stdout}`);
  assert.equal(JSON.parse(rLink.stdout).ok, true);

  if (process.platform === 'win32') {
    const toggled = dir.replace(/[A-Za-z]+/g, m => (m === m.toUpperCase() ? m.toLowerCase() : m.toUpperCase()));
    const altCase = toggled !== dir ? toggled : dir.toUpperCase();
    const rCase = runBuild(altCase);
    assert.equal(rCase.status, 0, `大小写不同路径打包失败（${altCase}）：\n${rCase.stderr}\n${rCase.stdout}`);
    assert.equal(JSON.parse(rCase.stdout).ok, true);
  }
});
