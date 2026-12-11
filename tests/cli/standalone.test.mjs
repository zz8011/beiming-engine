import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkEmbedded, isFilmEntry, loadVite, resolveThreeLicense, verifyAssetIntegrity } from '../../tools/standalone/build.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const BUILD = path.join(ROOT, 'tools/standalone/build.mjs');
const LOCK = JSON.parse(fs.readFileSync(path.join(ROOT, 'fonts/fonts.lock.json'), 'utf8'));
const LOCK_FONT = LOCK.fonts.find(f => f.id === 'ma-shan-zheng');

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

// 自足临时「安装根」夹具：模拟根 package.json / package-lock.json / node_modules/three 三方。
// 传 undefined 可省略对应版本字段（模拟缺失）；传带范围符的 pin 可模拟非法 SemVer。
function makeInstallRoot(t, { pin = '0.170.0', locked = '0.170.0', installed = '0.170.0' } = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-three-install-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const deps = {};
  if (pin !== undefined) deps.three = pin;
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ dependencies: deps }, null, 2));
  const lock = { packages: { 'node_modules/three': {} } };
  if (locked !== undefined) lock.packages['node_modules/three'].version = locked;
  fs.writeFileSync(path.join(dir, 'package-lock.json'), JSON.stringify(lock, null, 2));
  const threeDir = path.join(dir, 'node_modules/three');
  fs.mkdirSync(threeDir, { recursive: true });
  const threePkg = {};
  if (installed !== undefined) threePkg.version = installed;
  fs.writeFileSync(path.join(threeDir, 'package.json'), JSON.stringify(threePkg, null, 2));
  fs.writeFileSync(path.join(threeDir, 'LICENSE'), 'three-license-fixture\n');
  return dir;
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

function assertBuildError(dir, status, code, viteDir) {
  const result = runBuild(dir, viteDir);
  assert.equal(result.status, status, result.stdout + result.stderr);
  const error = JSON.parse(result.stdout).error;
  assert.equal(error.code, code);
  return error;
}

function packedHtml(dir, viteDir) {
  const result = runBuild(dir, viteDir);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return fs.readFileSync(path.join(dir, 'out/standalone/index.html'), 'utf8');
}

async function runPackedEntry(dir, viteDir) {
  const html = packedHtml(dir, viteDir);
  const [, uri] = /<script type="module" src="(data:text\/javascript;base64,[^"]+)">/.exec(html);
  const code = Buffer.from(uri.split(',')[1], 'base64').toString();
  assert.match(code, /data:text\/javascript;base64,/);
  const syntax = spawnSync(process.execPath, ['--check', '--input-type=module'], { input: code, encoding: 'utf8' });
  assert.equal(syntax.status, 0, syntax.stderr);
  return import(uri);
}

test('内联模块与无 type 的模块正文均解析本地依赖并拒收外链', async t => {
  for (const attrs of [' type="module"', '']) {
    const film = source => makeFixture(t, { html: `<meta charset="utf-8"><script${attrs}>${source}</script>` });
    const dir = film('import { ok } from "./dep.js"; export { ok };');
    fs.writeFileSync(path.join(dir, 'dep.js'), 'export const ok = 42;');
    assert.equal((await runPackedEntry(dir)).ok, 42);
    assertBuildError(film('import "https://example.invalid/ext.js";'), 4, 'contract.offline');
    assertBuildError(film('export * from "//example.invalid/ext.js";'), 4, 'contract.offline');
    assertBuildError(film('import "three";'), 3, 'env.vite-missing');
    assertBuildError(film('import(getPath());'), 3, 'env.vite-missing');
  }
  const externalEntry = makeFixture(t, {
    html: '<meta charset="utf-8"><script type=module src="./main.js">ignored fallback text</script>',
  });
  assert.doesNotMatch(packedHtml(externalEntry), /ignored fallback text/);
});

test('打包后再检查最终 HTML 中仍然存在的外链与相对模块导入', t => {
  const dir = makeFixture(t, { html: '' });
  for (const [name, source] of [
    ['vite', `
      import fs from 'node:fs/promises';
      import path from 'node:path';
      export async function build({root, build, plugins}) {
        const code = plugins[0].transform(await fs.readFile(path.join(root, 'main.js'), 'utf8'), path.join(root, 'main.js'));
        await fs.mkdir(build.outDir, {recursive: true});
        const markup = plugins[0].transformIndexHtml.handler(await fs.readFile(path.join(root, 'index.html'), 'utf8'));
        await fs.writeFile(path.join(build.outDir, 'index.html'), '<meta charset="utf-8"><script type="module">' + code + '</script>' + markup);
      }
    `],
    ['vite-plugin-singlefile', 'export function viteSingleFile() { return {}; }'],
  ]) {
    const pkg = path.join(dir, 'node_modules', name);
    fs.mkdirSync(pkg, { recursive: true });
    fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name, type: 'module', exports: './index.js' }));
    fs.writeFileSync(path.join(pkg, 'index.js'), source);
  }
  for (const spec of ['./dep.js', 'https://example.invalid/ext.js']) {
    fs.writeFileSync(path.join(dir, 'main.js'), `import ${JSON.stringify(spec)};`);
    const result = runBuild(dir, dir);
    assert.equal(result.status, 4, result.stdout + result.stderr);
    assert.equal(JSON.parse(result.stdout).error.code, 'contract.offline');
    assert.equal(fs.existsSync(path.join(dir, 'out/standalone/index.html')), false);
  }
  fs.writeFileSync(path.join(dir, 'main.js'), 'export const ok = true;');
  assert.match(packedHtml(dir, dir), /export const ok = true/);
  const src = 'data:text/javascript,export const u = import.meta.url;';
  fs.writeFileSync(path.join(dir, 'index.html'), `<script type="importmap">{}</script><script type="module" src="${src}"></script>`);
  const viteHtml = packedHtml(dir, dir);
  assert.match(viteHtml, /<meta charset="utf-8"><meta http-equiv="Content-Security-Policy"/);
  assert.ok(viteHtml.includes(src));
  assert.doesNotMatch(viteHtml, /type="importmap"/);
  for (const element of ['<img src=https://example.invalid/pixel.png>', '<style>@import "https://example.invalid/site.css";</style>']) {
    fs.writeFileSync(path.join(dir, 'index.html'), element);
    assertBuildError(dir, 4, 'contract.offline', dir);
  }
});

test('模板插值里的动态依赖递归改写，裸包与外链按 CLI 契约退出', async t => {
  const dir = makeFixture(t);
  const main = path.join(dir, 'main.js');
  fs.writeFileSync(path.join(dir, 'dep.js'), 'export const ok = 42;');
  for (const [spec, status, code] of [
    ['https://example.invalid/ext.js', 4, 'contract.offline'], ['three', 3, 'env.vite-missing'],
  ]) {
    fs.writeFileSync(main, 'const s = `${(await import(' + JSON.stringify(spec) + ')).ok}`;');
    assertBuildError(dir, status, code);
  }
  fs.writeFileSync(main, 'import("https://example.invalid/ext.js")\n{}');
  assertBuildError(dir, 4, 'contract.offline');
  fs.writeFileSync(main, 'import(getPath())\n{}');
  assertBuildError(dir, 3, 'env.vite-missing');
  fs.writeFileSync(main, [
    'const s = `${(await import("./dep.js")).ok}`;',
    'export const ok = `${({ value: `nested ${s} ${(await import("./dep.js")).ok}` }).value}`;',
    'export const literal = `\\${import("three")}`;',
  ].join('\n'));
  const entry = await runPackedEntry(dir);
  assert.equal(entry.ok, 'nested 42 42');
  assert.equal(entry.literal, '${import("three")}');
});

test('无 Vite 时入口与共享子模块的 import.meta 路径基准均需明确拒收', t => {
  const outParent = path.join(ROOT, 'out');
  fs.mkdirSync(outParent, { recursive: true });
  const dir = makeFixture(t, { parentDir: outParent });
  const style = path.relative(dir, path.join(ROOT, 'engine/style/index.js')).split(path.sep).join('/');
  assert.ok(style.startsWith('../'), `共享模块相对路径应以 ../ 开头，实际为 ${style}`);
  const noViteDir = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-no-vite-'));
  t.after(() => fs.rmSync(noViteDir, { recursive: true, force: true }));
  for (const expression of [`import ${JSON.stringify(style)}`, 'import.meta.url', 'import.meta["url"]', 'import.meta.resolve("./dep.js")']) {
    fs.writeFileSync(path.join(dir, 'main.js'), expression);
    const error = assertBuildError(dir, 3, 'env.vite-missing', noViteDir);
    assert.match(error.message, /import\.meta/);
  }
});

test('ESM 命名列表、成员方法、同名标识符与真实共享模块保持合法可执行', async t => {
  const outParent = path.join(ROOT, 'out');
  fs.mkdirSync(outParent, { recursive: true });
  const dir = makeFixture(t, { parentDir: outParent });
  const light = path.relative(dir, path.join(ROOT, 'engine/paint/light.js')).split(path.sep).join('/');
  assert.ok(light.startsWith('../'), `共享模块相对路径应以 ../ 开头，实际为 ${light}`);
  fs.writeFileSync(path.join(dir, 'dep.js'), 'export const from = 42;');
  fs.writeFileSync(path.join(dir, 'named.js'), 'import { from } from "./dep.js"; export default from;');
  fs.writeFileSync(path.join(dir, 'main.js'), [
    `import ${JSON.stringify(light)};`,
    'import { from as answer } from "./dep.js";',
    'import expected, * as named from "./named.js";',
    'export { from } from "./dep.js";',
    'export * as dependency from "./dep.js";',
    'const o = { import(value) { return value } }; o.import(1); o?.import(1);',
    'class Local { import(value)\n{ return value } }',
    'export const x = 1\nconst from = 2;',
    'export const ok = answer + from + new Local().import(expected - named.default);',
  ].join('\n'));
  const noViteDir = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-no-vite-'));
  t.after(() => fs.rmSync(noViteDir, { recursive: true, force: true }));
  const entry = await runPackedEntry(dir, noViteDir);
  assert.equal(entry.from, 42);
  assert.equal(entry.dependency.from, 42);
  assert.equal(entry.ok, 44);
});

test('CSS @import url() 递归内联并仅接受 data URI', t => {
  const style = '<link rel="stylesheet" href="./main.css">';
  const entry = '<script type="module" src="./main.js"></script>';
  const dir = makeFixture(t, { html: `<meta charset="utf-8">${style}${entry}` });
  fs.writeFileSync(path.join(dir, 'sub.css'), 'body {color: red}');
  fs.writeFileSync(path.join(dir, 'main.css'), '@import url("./sub.css");');
  assert.ok(packedHtml(dir).includes(`@import url("data:text/css;base64,${Buffer.from('body {color: red}').toString('base64')}")`));
  for (const quote of ['"', "'", '']) {
    fs.writeFileSync(path.join(dir, 'index.html'), `<meta charset="utf-8"><style>@import url( ${quote}data:text/css,a${quote} );</style>${entry}`);
    packedHtml(dir);
  }
  for (const css of ['@import url("./sub.css");', '@import "https://example.invalid/s.css";', 'body {background: url(./p.png)}']) {
    fs.writeFileSync(path.join(dir, 'index.html'), `<meta charset="utf-8"><style>${css}</style>${entry}`);
    assertBuildError(dir, 4, 'contract.offline');
  }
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

// ───────────────────────── EXP-PR17-R3-P2-1：零 Vite 纯 Node 内联器 5 项边界加固 ─────────────────────────

test('EXP-PR17-R3-P2-1(a)：后缀 ++ / -- 之后的 / 是除号，不得把后面的 import 吞进正则字面量', t => {
  for (const source of [
    'let x=1; x++ / 2; import "https://example.invalid/ext.js";\n',
    'let x=1; x-- / 2; import "https://example.invalid/ext.js";\n',
    'let x=1; x++ / 2; export * from "//example.invalid/ext.js";\n',
    'const s = `x++ / 2`; import "https://example.invalid/ext.js";\n',
  ]) {
    const dir = makeFixture(t);
    fs.writeFileSync(path.join(dir, 'main.js'), source);
    const error = assertBuildError(dir, 4, 'contract.offline');
    assert.match(error.message, /example\.invalid/, `${source} 应报外链：${error.message}`);
  }
  // 裸包同样要看见：以前整段 import 被吞进正则，这里会静默通过。
  const bare = makeFixture(t);
  fs.writeFileSync(path.join(bare, 'main.js'), 'let x=1; x++ / 2; import "three";\n');
  assertBuildError(bare, 3, 'env.vite-missing');
  // 反例：真正的正则字面量仍按正则扫，后面的 import 照常被审计。
  const dir = makeFixture(t);
  fs.writeFileSync(path.join(dir, 'main.js'), 'const re = /a\\/b/g; import "https://example.invalid/ext.js";\n');
  assertBuildError(dir, 4, 'contract.offline');
  // 除号本身不误伤：只含除法的模块照常打包。
  const ok = makeFixture(t);
  fs.writeFileSync(path.join(ok, 'main.js'), 'let x = 4; export const ok = x++ / 2;\n');
  const built = runBuild(ok);
  assert.equal(built.status, 0, built.stdout + built.stderr);
});

test('EXP-PR17-R3-P2-1(b)：data: 模块递归解码并执行同样的外链 / 裸包离线审计', t => {
  const inner = `import 'https://example.invalid/ext.js';`;
  const variants = [
    `data:text/javascript,${encodeURIComponent(inner)}`,
    `data:text/javascript;base64,${Buffer.from(inner).toString('base64')}`,
    `data:application/javascript,${encodeURIComponent(inner)}`,
  ];
  for (const spec of variants) {
    const dir = makeFixture(t);
    fs.writeFileSync(path.join(dir, 'main.js'), `import ${JSON.stringify(spec)};\n`);
    const error = assertBuildError(dir, 4, 'contract.offline');
    assert.match(error.message, /example\.invalid/, `${spec.slice(0, 40)} 应报外链：${error.message}`);
  }
  // data: 里再套 data: 也要一路审下去。
  const nested = `import ${JSON.stringify(`data:text/javascript,${encodeURIComponent(inner)}`)};`;
  const dir = makeFixture(t);
  fs.writeFileSync(path.join(dir, 'main.js'), `import ${JSON.stringify(`data:text/javascript,${encodeURIComponent(nested)}`)};\n`);
  assertBuildError(dir, 4, 'contract.offline');
  // 裸包同样拒收：data: 模块内部只允许再导入 data:，一律 contract.offline（退出 4）。
  const bare = makeFixture(t);
  fs.writeFileSync(path.join(bare, 'main.js'), `import "data:text/javascript,${encodeURIComponent("import 'three';")}";\n`);
  assertBuildError(bare, 4, 'contract.offline');
  // 干净的 data: 模块照常放行。
  const clean = makeFixture(t);
  fs.writeFileSync(path.join(clean, 'main.js'), `import "data:text/javascript,${encodeURIComponent('export const ok = 7;')}";\nexport const ok = 1;\n`);
  assert.equal(runBuild(clean).status, 0, runBuild(clean).stdout);
});

test('EXP-PR17-R3-P2-1(c)：`with { type: "json" }` 按 JSON 模块内联，import(uri) 不报属性类型不兼容', async t => {
  // runPackedEntry 断言入口代码里含 data:text/javascript（子模块），JSON 模块用例自己取入口。
  async function entryOf(dir) {
    const html = packedHtml(dir);
    const [, uri] = /<script type="module" src="(data:text\/javascript;base64,[^"]+)">/.exec(html);
    return import(uri);
  }
  const dir = makeFixture(t);
  fs.writeFileSync(path.join(dir, 'data.json'), JSON.stringify({ v: 42 }));
  fs.writeFileSync(path.join(dir, 'main.js'), [
    'import data from "./data.json" with { type: "json" };',
    'export const ok = data.v;',
  ].join('\n'));
  assert.equal((await entryOf(dir)).ok, 42);
  // 动态形式同样识别。
  const dyn = makeFixture(t);
  fs.writeFileSync(path.join(dyn, 'data.json'), JSON.stringify({ v: 7 }));
  fs.writeFileSync(path.join(dyn, 'main.js'), 'export const ok = (await import("./data.json", { with: { type: "json" } })).default.v;\n');
  assert.equal((await entryOf(dyn)).ok, 7);
  // 旧 assert 输入生成标准 with 属性，Node 和 Chromium 均可执行。
  const legacy = makeFixture(t);
  fs.writeFileSync(path.join(legacy, 'data.json'), JSON.stringify({ v: 9 }));
  fs.writeFileSync(path.join(legacy, 'main.js'), 'import data from "./data.json" assert { type: "json" };\nexport const ok = data.v;\n');
  const legacyHtml = packedHtml(legacy);
  const [, legacyUri] = /<script type="module" src="(data:text\/javascript;base64,[^"]+)">/.exec(legacyHtml);
  assert.match(Buffer.from(legacyUri.split(',')[1], 'base64').toString(), /data:application\/json;base64,/);
  assert.equal((await import(legacyUri)).ok, 9);
  // 不带属性的 .json 仍按普通模块处理（保持既有行为，不静默升级）。
  const plain = makeFixture(t);
  fs.writeFileSync(path.join(plain, 'data.json'), JSON.stringify({ v: 1 }));
  fs.writeFileSync(path.join(plain, 'main.js'), 'import data from "./data.json";\nexport const ok = data;\n');
  const plainHtml = packedHtml(plain);
  const [, plainUri] = /<script type="module" src="(data:text\/javascript;base64,[^"]+)">/.exec(plainHtml);
  assert.match(Buffer.from(plainUri.split(',')[1], 'base64').toString(), /data:text\/javascript;base64,/);
  assert.doesNotMatch(Buffer.from(plainUri.split(',')[1], 'base64').toString(), /data:application\/json;base64,/);
});

test('EXP-PR17-R3-P2-1(d)：经典脚本只含动态 import() 时保持经典语义；src="main.js" 按 filmRoot 解析内联', t => {
  // 经典脚本不得被改成 type="module"。
  const dir = makeFixture(t, { html: '<meta charset="utf-8"><script>import("./dep.js").then(m => { window.__x = m.ok; });</script>\n' });
  fs.writeFileSync(path.join(dir, 'dep.js'), 'export const ok = 42;');
  const html = packedHtml(dir);
  assert.doesNotMatch(html, /<script type="module"/, '经典脚本不得被转成 module script');
  assert.match(html, /<script>import\("data:text\/javascript;base64,/);
  assert.ok(html.includes('window.__WX_ASSETS='));

  // 无协议前缀的相对文件名按 filmRoot 解析，不再误报 env.vite-missing。
  for (const src of ['main.js', './main.js']) {
    const bare = makeFixture(t, { html: `<meta charset="utf-8"><script type="module" src="${src}"></script>\n` });
    const out = packedHtml(bare);
    assert.match(out, /<script type="module" src="data:text\/javascript;base64,/);
  }
  // 外链与绝对路径照旧拒收。
  for (const src of ['https://example.invalid/ext.js', '//example.invalid/ext.js', '/abs/main.js']) {
    const bad = makeFixture(t, { html: `<meta charset="utf-8"><script type="module" src="${src}"></script>\n` });
    assertBuildError(bad, 4, 'contract.offline');
  }
});

test('EXP-PR17-R3-P2-1(e)：同内容不同路径的本地 ESM 各自成实例；<link media> 透传成 <style media>', async t => {
  const dir = makeFixture(t);
  const body = 'export const state = { n: 0 };\n';
  fs.writeFileSync(path.join(dir, 'a.js'), body);
  fs.writeFileSync(path.join(dir, 'b.js'), body);
  fs.writeFileSync(path.join(dir, 'main.js'), [
    'import { state as a } from "./a.js";',
    'import { state as b } from "./b.js";',
    'a.n = 1;',
    'export const ok = a !== b && b.n === 0;',
  ].join('\n'));
  const entry = await runPackedEntry(dir);
  assert.equal(entry.ok, true, '同内容不同路径的模块不得合并成同一实例');

  // media 属性透传。
  const styled = makeFixture(t, {
    html: '<meta charset="utf-8"><link rel="stylesheet" media="print and (min-width: 40em)" href="./main.css"><script type="module" src="./main.js"></script>\n',
  });
  fs.writeFileSync(path.join(styled, 'main.css'), 'body { color: red }');
  const html = packedHtml(styled);
  assert.match(html, /<style media="print and \(min-width: 40em\)">/);
  // 没有 media 时不加属性。
  const plain = makeFixture(t, {
    html: '<meta charset="utf-8"><link rel="stylesheet" href="./main.css"><script type="module" src="./main.js"></script>\n',
  });
  fs.writeFileSync(path.join(plain, 'main.css'), 'body { color: red }');
  assert.match(packedHtml(plain), /<style>body \{ color: red \}<\/style>/);
});


// ───────────────────────── PR20-R2-P1：data: 审计收口与文件型入口 #m= 片段 ─────────────────────────

/** 取终包里全部 `<script type="module" src="data:…">` 的 URI（保持出现顺序）。 */
function moduleSrcUris(html) {
  return [...html.matchAll(/<script type="module" src="(data:[^"]+)"><\/script>/g)].map(match => match[1]);
}
/** data: URI 的正文（去掉 #fragment）。 */
const dataBody = uri => Buffer.from(uri.split('#')[0].split(',')[1], 'base64').toString('utf8');

test('PR20-R2-P1-1(a)：同一路径既被 <script src> 加载又被 import 导入时共用同一个 #m= URI，模块只初始化一次', async t => {
  const dir = makeFixture(t, {
    html: '<meta charset="utf-8"><script type="module" src="./dep.js"></script><script type="module" src="./main.js"></script>\n',
  });
  fs.writeFileSync(path.join(dir, 'dep.js'), [
    'globalThis.__beimingInits = (globalThis.__beimingInits ?? 0) + 1;',
    'export const state = { n: 0 };',
  ].join('\n'));
  fs.writeFileSync(path.join(dir, 'main.js'), [
    'import { state } from "./dep.js";',
    'state.n += 1;',
    'export const ok = state;',
  ].join('\n'));
  const [depUri, mainUri] = moduleSrcUris(packedHtml(dir));
  assert.match(depUri, /#m=[0-9a-f]{12}$/, `文件型入口必须带 #m= 片段：${depUri.slice(-20)}`);
  const mainCode = dataBody(mainUri);
  assert.ok(mainCode.includes(JSON.stringify(depUri)), 'import 改写出的 URI 必须与 <script src> 的 URI 完全相同');

  delete globalThis.__beimingInits;
  const dep = await import(depUri);
  const main = await import(mainUri);
  assert.equal(globalThis.__beimingInits, 1, '同一个模块不得被初始化两次');
  assert.equal(main.ok, dep.state, '两处加载必须共享同一状态实例');
  assert.equal(dep.state.n, 1);
});

test('PR20-R2-P1-1(b)：同内容不同路径的两个 <script src> 入口各自带不同 #m= 片段，独立执行', async t => {
  const dir = makeFixture(t, {
    html: '<meta charset="utf-8"><script type="module" src="./a.js"></script><script type="module" src="./b.js"></script>\n',
  });
  const body = 'export const state = { n: 0 };\n';
  fs.writeFileSync(path.join(dir, 'a.js'), body);
  fs.writeFileSync(path.join(dir, 'b.js'), body);
  const [aUri, bUri] = moduleSrcUris(packedHtml(dir));
  assert.notEqual(aUri, bUri, '同内容不同路径的入口不得合并成同一个 data: URI');
  assert.match(aUri, /#m=[0-9a-f]{12}$/);
  assert.match(bUri, /#m=[0-9a-f]{12}$/);
  assert.notEqual(aUri.split('#')[1], bUri.split('#')[1], '#m= 片段必须不同');
  const a = await import(aUri), b = await import(bUri);
  assert.notEqual(a.state, b.state, '两个入口必须各自独立执行');
});

test('PR20-R2-P1-2：JSON 模块、;charset= 参数与 #fragment 均被正确审计，非法百分号编码收成 contract.offline', t => {
  // P1a：经典脚本里动态 import JSON 模块。
  const classicJson = makeFixture(t, { html: '<meta charset="utf-8"><script>import("./data.json", { with: { type: "json" } });</script>\n' });
  fs.writeFileSync(path.join(classicJson, 'data.json'), JSON.stringify({ v: 42 }));
  assert.equal(runBuild(classicJson).status, 0, runBuild(classicJson).stdout);

  // P1b：经典脚本动态 import 的本地模块里再静态 import JSON 模块。
  const nested = makeFixture(t, { html: '<meta charset="utf-8"><script>import("./dep.js");</script>\n' });
  fs.writeFileSync(path.join(nested, 'data.json'), JSON.stringify({ v: 7 }));
  fs.writeFileSync(path.join(nested, 'dep.js'), 'import data from "./data.json" with { type: "json" };\nexport const ok = data.v;\n');
  assert.equal(runBuild(nested).status, 0, runBuild(nested).stdout);

  // P1c：data: 的 JSON 模块（带 import attributes）直接放行。
  const dataJson = makeFixture(t);
  fs.writeFileSync(path.join(dataJson, 'main.js'), 'import data from "data:application/json;base64,eyJ2Ijo0Mn0=" with { type: "json" };\nexport const ok = data.v;\n');
  assert.equal(runBuild(dataJson).status, 0, runBuild(dataJson).stdout);

  // P1d：;charset=utf-8 合法放行；%ZZ 这种非法百分号编码收成 contract.offline（退出 4），不漏成未捕获 URIError（退 1）。
  const charset = makeFixture(t);
  fs.writeFileSync(path.join(charset, 'main.js'), `import "data:text/javascript;charset=utf-8,${encodeURIComponent('export const ok = 1;')}";\nexport const ok = 2;\n`);
  assert.equal(runBuild(charset).status, 0, runBuild(charset).stdout);

  const broken = makeFixture(t);
  fs.writeFileSync(path.join(broken, 'main.js'), 'import "data:text/javascript,%ZZ";\n');
  assertBuildError(broken, 4, 'contract.offline');

  // 非法 JSON 正文同样拒收。
  const badJson = makeFixture(t);
  fs.writeFileSync(path.join(badJson, 'main.js'), 'import data from "data:application/json;base64,bm90LWpzb24=" with { type: "json" };\nexport const ok = data;\n');
  assertBuildError(badJson, 4, 'contract.offline');
});

test('PR20-R2-P1-3：经典 <script src="data:…"> 与 data: 内相对导入都不得绕过离线审计', t => {
  // P1f：经典 <script src="data:…"> 里藏外链导入。
  const classic = makeFixture(t, {
    html: `<meta charset="utf-8"><script src="data:text/javascript,import('https://example.invalid/ext.js')"></script>\n`,
  });
  const error = assertBuildError(classic, 4, 'contract.offline');
  assert.match(error.message, /example\.invalid/);

  // P1e：data: 模块内部导入相对路径——浏览器没有基准路径可解析，一律拒收。
  const relative = makeFixture(t);
  fs.writeFileSync(path.join(relative, 'main.js'), `import "data:text/javascript,${encodeURIComponent("import './unbundled.js';")}";\n`);
  assertBuildError(relative, 4, 'contract.offline');

  const parent = makeFixture(t);
  fs.writeFileSync(path.join(parent, 'main.js'), `import "data:text/javascript,${encodeURIComponent("import '../unbundled.js';")}";\n`);
  assertBuildError(parent, 4, 'contract.offline');
});

const suite = 'Offline Packer Adversarial Bypass Regression Suite';

test(`${suite} | data: 参数、URL 空白、百分号和 base64`, async t => {
  const dir = makeFixture(t);
  const main = path.join(dir, 'main.js');
  const json = '{"value":7}';
  const encoded = Buffer.from(json).toString('base64');
  for (const spec of [
    `data:application/json;base64;charset=utf-8,${json}`,
    `data:application/json;charset=utf-8;BaSe64,%${encoded.charCodeAt(0).toString(16)}%20${encoded.slice(1)}#fragment`,
    'data:application/json,tr\t\n\rue',
  ]) {
    fs.writeFileSync(main, `import result from ${JSON.stringify(spec)} with { type: 'json' }; export { result };`);
    const [uri] = moduleSrcUris(packedHtml(dir));
    const { result } = await import(uri);
    assert.deepEqual(result, spec.endsWith('ue') ? true : { value: 7 });
  }
  for (const body of ['YQ===', 'Y=Q=', 'YQ=', 'Y', 'YQ-_', 'YQ!===', '%GG']) {
    fs.writeFileSync(main, `import "data:text/javascript;base64,${body}";`);
    assertBuildError(dir, 4, 'contract.offline');
  }
  const incomplete = "void '";
  const bytes = Buffer.from(incomplete).toString('base64');
  for (const spec of [
    `data:text/javascript;base64;charset=utf-8,${incomplete}`,
    `data:text/javascript;base64,%${bytes.charCodeAt(0).toString(16)}${bytes.slice(1)}`,
  ]) {
    fs.writeFileSync(main, `import ${JSON.stringify(spec)};`);
    assert.match(assertBuildError(dir, 4, 'contract.offline').message, /JavaScript 字面量/);
  }
});

test(`${suite} | 经典脚本与模块入口共用 HTML 字符引用校验`, t => {
  for (const type of ['', ' type="module"', ' type="text/javascript"', ' type="text/jscript"']) {
    for (const entity of ['&unknownent;', '&#xD800;', '&#1114112;', '&amp;#59;', '&#x;']) {
      const dir = makeFixture(t, { html: `<meta charset="utf-8"><script${type} src="data:text/javascript,${entity}"></script>` });
      assertBuildError(dir, 4, 'contract.offline');
    }
    const valid = makeFixture(t, { html: `<meta charset="utf-8"><script${type} src="data&colon;text&sol;javascript&comma;void&lpar;&quot;ok&quot;&rpar;&#59;&Tab;&NewLine;"></script>` });
    packedHtml(valid);
    const code = 'void &#34;unterminated';
    const invalidLiteral = makeFixture(t, { html: `<meta charset="utf-8"><script${type} src="data:text/javascript,${code}"></script>` });
    assert.match(assertBuildError(invalidLiteral, 4, 'contract.offline').message, /JavaScript 字面量/);
  }
  const local = makeFixture(t, { html: '<meta charset="utf-8"><script type="mod&#117le" src="./&#109;&#x61;in.js"></script>' });
  assert.equal(moduleSrcUris(packedHtml(local)).length, 1);
});

test(`${suite} | StringLiteral 和常量模板按实际值解析`, async t => {
  const dir = makeFixture(t);
  fs.writeFileSync(path.join(dir, 'dep.js'), 'export default 7;');
  const main = path.join(dir, 'main.js');
  for (const literal of [
    String.raw`".\x2f\u0064\u{65}p.js"`, '`./\\u0064ep.js`', '"./d\\\r\nep.js"',
    String.raw`"data:text/javascript,export default Number(\"7\")"`,
    String.raw`'data:text/javascript,export default Number(\u00227\u0022)'`,
    `"data:text/javascript;charset=utf-8;base64,${Buffer.from('export default 7;').toString('base64')}"`,
  ]) {
    fs.writeFileSync(main, `export const value = (await import(${literal})).default;`);
    const [uri] = moduleSrcUris(packedHtml(dir));
    assert.equal((await import(uri)).value, 7);
  }
  for (const literal of [String.raw`"\xG0"`, String.raw`"\u{110000}"`, String.raw`"\01"`, '"unfinished']) {
    fs.writeFileSync(main, `import(${literal});`);
    assertBuildError(dir, 4, 'contract.offline');
  }
  for (const literal of [String.raw`"data:text/javascript,void \""`, String.raw`"data:text/javascript,void \u0022"`]) {
    fs.writeFileSync(main, `import ${literal};`);
    assert.match(assertBuildError(dir, 4, 'contract.offline').message, /JavaScript 字面量/);
  }
  fs.writeFileSync(main, 'const name = "dep"; import(`./${name}.js`);');
  assertBuildError(dir, 3, 'env.vite-missing');
});

test(`${suite} | 相同 JSON 内容按路径区分模块身份`, async t => {
  const dir = makeFixture(t);
  for (const name of ['a', 'b']) fs.writeFileSync(path.join(dir, `${name}.json`), '{"n":0}');
  fs.writeFileSync(path.join(dir, 'main.js'), [
    'import a from "./a.json" with { type: "json" };',
    'import b from "./b.json" with { type: "json" };',
    'export { a, b };',
  ].join('\n'));
  const [uri] = moduleSrcUris(packedHtml(dir));
  const tags = [...dataBody(uri).matchAll(/data:application\/json;base64,[^"#]+(#m=[a-f0-9]{12})"/g)];
  assert.equal(tags.length, 2);
  assert.notEqual(tags[0][1], tags[1][1]);
  const { a, b } = await import(uri);
  assert.notEqual(a, b);
  a.n = 99;
  assert.equal(b.n, 0);
});

test(`${suite} | media 引号形式与单次实体转义`, t => {
  for (const [input, expected] of [
    ['"screen and (width &gt; 600px)"', 'screen and (width &gt; 600px)'],
    ["'screen and (width > 600px)'", 'screen and (width &gt; 600px)'],
    ['print', 'print'], ['"x&amp;#59;"', 'x&amp;#59;'],
  ]) {
    const dir = makeFixture(t, { html: `<meta charset="utf-8"><link rel=stylesheet href=./main.css media=${input}><script type=module src="./main.js"></script>` });
    fs.writeFileSync(path.join(dir, 'main.css'), 'body{}');
    assert.ok(packedHtml(dir).includes(`<style media="${expected}">body{}</style>`));
  }
});

function pageWith(content) {
  return `<meta charset="utf-8">${content}<script type="module" src="./main.js"></script>`;
}

test(`${suite} | HTML5 标签区间、首次属性和原始文本结束边界`, async t => {
  const dir = makeFixture(t);
  fs.writeFileSync(path.join(dir, 'dep.js'), 'export default 42');
  fs.writeFileSync(path.join(dir, 'main.css'), 'p { color: green }');
  for (const end of ['</script>', '</SCRIPT x>', '</script/x>', '</script/>', '</script foo>']) {
    const html = `<meta charset="utf-8"><!-- <link href="ignored.css"> --><!doctype html>` +
      `<style>p::before{content:'<script>'}</style x><script type="text/plain"><link href=ignored.css>${end}` +
      `<link data-x=a' rel=stylesheet href=./main.css><script data-x=a" type=module src=./dep.js src=./missing.js>${end}`;
    fs.writeFileSync(path.join(dir, 'index.html'), html);
    const packed = packedHtml(dir);
    assert.match(packed, /<style>p \{ color: green \}<\/style>/);
    const uris = moduleSrcUris(packed);
    assert.equal(uris.length, 1);
    assert.equal((await import(uris[0])).default, 42);
  }
  // 只消费第一对同名属性，普通无引号值内的引号保留在数据正文中。
  const unquoted = `<script src=data:text/javascript,export/**/default/**/7//'></script>`;
  fs.writeFileSync(path.join(dir, 'index.html'), pageWith(unquoted));
  assert.ok(packedHtml(dir).includes(unquoted));
  for (const incomplete of ['<!--', '<p', '<p title="abc', '<p title=\'abc', '<style>p{}', '<script>1']) {
    fs.writeFileSync(path.join(dir, 'index.html'), pageWith('') + incomplete);
    assertBuildError(dir, 4, 'contract.offline');
  }
});

test(`${suite} | 正则与除号之后的本地导入保持可执行`, async t => {
  const dir = makeFixture(t);
  fs.writeFileSync(path.join(dir, 'n.js'), 'export default 7;');
  const program = [
    `if (1) /"/.test('');`, `while (0) /'/.test("");`, `for (;false;) /"/;`,
    `{ const x = 1; } /"/.test('');`, `function f() {} /"/.test('');`,
    `label: { } /"/.test('');`, `class C {} /"/.test('');`,
    `({if(x) { return x; }}).if(4) / 2;`, `const value = true ? {} : {} / 2;`,
    `const fn = function() {} / 2;`,
    `export const result = (await import('./n.js')).default;`,
  ].join('\n');
  fs.writeFileSync(path.join(dir, 'index.html'), `<meta charset="utf-8"><script type=module>${program}</script>`);
  const [uri] = moduleSrcUris(packedHtml(dir));
  assert.match(dataBody(uri), /data:text\/javascript;base64,/);
  assert.equal((await import(uri)).result, 7);
  fs.writeFileSync(path.join(dir, 'index.html'), `<meta charset="utf-8"><script type="module" src="${uri}"></script>`);
  assert.deepEqual(moduleSrcUris(packedHtml(dir)), [uri]);
});

test(`${suite} | data: 正文按 URL、HTML、JS 顺序解码后核对模块 MIME`, t => {
  // JSON MIME 哨兵无需执行。只有递归审计读到它，才会产生指定诊断。
  const sentinel = 'data:application/json,null';
  const statement = `import('${sentinel}')`;
  const encoded = Buffer.from(statement).toString('base64');
  const dir = makeFixture(t);
  const entries = [
    `data:text/javascript;base64;charset=utf-8,${statement}`,
    `data:text/javascript;base64,%61${encoded.slice(1)}`,
    `data:text/javascript,1&#59;${statement}`,
    `data:text/javascript,void &quot;/*&quot;;${statement}//*/`,
    `data:text/javascript,im\nport('${sentinel}')`,
  ];
  const index = path.join(dir, 'index.html');
  for (const src of entries) {
    for (const type of ['', ' type="module"']) {
      fs.writeFileSync(index, pageWith(`<script${type} src="${src}"></script>`));
      assert.match(assertBuildError(dir, 4, 'contract.offline').message, /JavaScript 模块：data:application\/json/);
    }
  }
  const nested = JSON.stringify(`data:text/javascript,const s="/*";${statement}//*/`);
  fs.writeFileSync(index, pageWith(`<script type="module">import ${nested};</script>`));
  assert.match(assertBuildError(dir, 4, 'contract.offline').message, /JavaScript 模块：data:application\/json/);
});

test(`${suite} | 每种控制头与语句块均进入 data: 子模块审计`, t => {
  const dir = makeFixture(t);
  for (const prefix of [`if (1) /"/;`, `while (0) /'/.test("");`, `for (;;) /"/;`, `{ const x = 1; } /"/;`]) {
    const code = `${prefix} import('data:application/json,null');`;
    const uri = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
    for (const tag of [`<script type="module">${code}</script>`, `<script src="${uri}"></script>`]) {
      fs.writeFileSync(path.join(dir, 'index.html'), pageWith(tag));
      assert.match(assertBuildError(dir, 4, 'contract.offline').message, /JavaScript 模块：data:application\/json/);
    }
  }
});

test(`${suite} | 非导入字面量保留原文，引号 JSON 属性在运行时生效`, async t => {
  const classic = String.raw`const s = '\1';`;
  const html = pageWith(`<script>${classic}</script>`);
  const dir = makeFixture(t, { html });
  fs.writeFileSync(path.join(dir, 'a.json'), '{"answer":42}');
  fs.writeFileSync(path.join(dir, 'main.js'), [
    'export const raw = String.raw`\\unicode \\1 \\2`;',
    `import a from './a.json' with { 'type': 'json' };`,
    `const b = await import('./a.json', { 'with': { 'type': 'json' } });`,
    'export const shared = a === b.default; export const answer = a.answer;',
  ].join('\n'));
  const packed = packedHtml(dir);
  assert.ok(packed.includes(classic));
  const [uri] = moduleSrcUris(packed);
  const jsonUris = dataBody(uri).match(/data:application\/json;base64,[\w+/=]+#m=[a-f0-9]{12}/g);
  assert.equal(jsonUris.length, 2);
  assert.equal(jsonUris[0], jsonUris[1]);
  const mod = await import(uri);
  assert.equal(mod.raw, String.raw`\unicode \1 \2`);
  assert.equal(mod.shared, true);
  assert.equal(mod.answer, 42);
});

test(`${suite} | 资源标签、候选图、跳转和 CSS 的离线契约`, t => {
  const dir = makeFixture(t);
  const index = path.join(dir, 'index.html');
  for (const item of [
    '<img src=https://example.invalid/pixel.png>', '<audio src="https://example.invalid/a.ogg"></audio>',
    '<iframe src=https://example.invalid/frame.html></iframe>', '<object data=https://example.invalid/a.svg></object>',
    '<embed src=https://example.invalid/a.svg>', '<input src=https://example.invalid/b.png>',
    '<track src=https://example.invalid/a.vtt>', '<area href=https://example.invalid/a>', '<base href=https://example.invalid/>',
    '<source srcset="https://example.invalid/a.png 2x">', '<img srcset="data:image/png;base64,AA== 1x, https://example.invalid/b.png 2x">',
    '<meta http-equiv=refresh content="0;url=https://example.invalid/">', '<meta http-equiv=Refresh content="0; https://example.invalid/">',
    '<p style="background:url(https://example.invalid/a.png)">', '<style>p{background:image-set("https://example.invalid/a.png" 1x)}</style>',
    '<style>@import "https://example.invalid/a.css";</style>', '<video></video>',
  ]) {
    fs.writeFileSync(index, pageWith(item));
    assertBuildError(dir, 4, 'contract.offline');
  }
  const css = String.raw`@\69mport "data:text/css,p%7B%7D"; p { filter: \000075 rl(#local); background: image-set("data:image/png;base64,AA==" 1x type("image/png")); }`;
  const srcset = 'data:image/png;base64,AA== 1x, data:image/png;base64,Ag== 2x';
  fs.writeFileSync(index, pageWith(`<style>${css}</style><img srcset="${srcset}"><meta http-equiv=refresh content="0;url=data:text/plain,ok">`));
  assert.ok(packedHtml(dir).includes(srcset));

  fs.writeFileSync(index, pageWith('<link rel="stylesheet" href="./main.css">'));
  fs.writeFileSync(path.join(dir, 'dot.png'), Buffer.from([1, 2, 3]));
  fs.writeFileSync(path.join(dir, 'sub.css'), 'p{}');
  fs.writeFileSync(path.join(dir, 'main.css'), String.raw`@\69mport/**/"./sub.css";p{background:\75rl(./dot.png);mask:image-set("./dot.png" 1x);filter:url(#local);content:'url(ignored)'}`);
  const packed = packedHtml(dir);
  assert.ok(packed.includes('data:text/css;base64,cHt9'));
  assert.equal(packed.split('data:image/png;base64,AQID').length - 1, 2);
  assert.ok(packed.includes("filter:url(#local);content:'url(ignored)'"));
});

test('HTML 白名单按标签、属性和资源类型拒收不支持的输入', t => {
  const dir = makeFixture(t);
  const denied = [
    ...'svg math noscript iframe frame frameset object embed applet portal video base template'.split(' ').map(name => `<${name}>`),
    ...'srcdoc xlink:href imagesrcset background ping manifest archive codebase longdesc usemap formaction action'.split(' ').map(attr => `<div ${attr}="">`),
    '<script>/* <!-- */</script>', '<script type="text/plain"><!--<script></script></script>',
    '<script/>', '<style/>', '<title/>', '<iframe srcdoc="ok"></iframe>', '<svg><title/></svg>',
    '<svg><image href="data:,"/></svg>', '<svg><script href="data:,"/></svg>', '<noscript><img></noscript>',
    '<link imagesrcset="unused.png">', '<body background="unused.png">',
    '<img alt="x&nbsp">', '<p title="&copy">', '<span id="&unknown">',
    '<link rel="stylesheet" href="data:,body{}">', '<a href="data:text/html,ok">',
    '<img src="data:image/svg+xml,ok">', '<p data="data:application/xhtml+xml,ok">',
    '<img srcset="data:image/svg+xml,ok 1x">', '<p poster="data:video/mp4,ok">',
    '<p href="unused.png">',
  ];
  for (const html of denied) {
    fs.writeFileSync(path.join(dir, 'index.html'), pageWith(html));
    assertBuildError(dir, 4, 'contract.offline');
  }
});

test('M5 无空格连写的未加引号属性必须拒收', t => {
  const dir = makeFixture(t, { html: pageWith(`<script data-x=a'src="unused.js"></script>`) });
  assertBuildError(dir, 4, 'contract.offline');
});

test('HTML 扫描拒收非法结束标签和声明', t => {
  const dir = makeFixture(t);
  for (const markup of ['</', '</>', '</!', '</1<title>', '</ <script type="text/plain">',
    '</1<title><meta http-equiv="refresh" content="0;url=https://example.invalid/a"></title>',
    '</ <script type="text/plain"><meta http-equiv="refresh" content="0;url=https://example.invalid/b"></script>',
    '</1<title><script>location="https://example.invalid/c"</script></title>',
    '<?xml version="1.0"?>', '<!bogus>', '<![CDATA[test]]>']) {
    fs.writeFileSync(path.join(dir, 'index.html'), pageWith('') + markup);
    assertBuildError(dir, 4, 'contract.offline');
  }
});

test('删除纯文本 refresh 后在实际 charset 后插入 CSP', t => {
  const dir = makeFixture(t);
  const index = path.join(dir, 'index.html');
  const refresh = '<meta http-equiv="refresh" content="0;url=data:text/plain,ok">';
  const comment = `<!-- ${'填'.repeat(80)} -->`;
  const charset = '<meta charset="utf-8">';
  for (const prefix of [refresh + charset, charset + refresh, refresh + charset + refresh]) {
    fs.writeFileSync(index, prefix + comment + '<script type=module src="./main.js"></script>');
    const html = packedHtml(dir);
    assert.match(html, /^<meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="[^"]+"><!-- /);
    assert.ok(html.includes(comment));
    assert.ok(!html.includes(refresh));
  }
  const merged = '<meta charset="utf-8" http-equiv="refresh" content="0;url=data:text/plain,ok"><!-- pad -->';
  for (const prefix of ['', charset]) {
    fs.writeFileSync(index, prefix + merged + '<script type=module src="./main.js"></script>');
    assert.match(assertBuildError(dir, 4, 'contract.offline').message, /禁止将 meta charset 与 http-equiv=refresh 合并/);
  }
});

test('PR20-R7-P1-1：删除合法 data:text/plain refresh 后拼接出的新标签必须被终极审计拒收', t => {
  const dir = makeFixture(t);
  const index = path.join(dir, 'index.html');
  const legit = '<meta http-equiv="refresh" content="0;url=data:text/plain,ok">';
  for (const spliced of [
    `meta http-equiv="refresh" content="0;url=https://example.invalid/spliced">`,
    'script src="https://example.invalid/x.js"></script>',
    'script>import("https://example.invalid/x.js")</script>',
    'img src="https://example.invalid/x.png">',
    'style>@import "https://example.invalid/x.css";</style>',
    'a href="https://example.invalid/">x</a>',
  ]) {
    fs.writeFileSync(index, pageWith(`<${legit}${spliced}`));
    assertBuildError(dir, 4, 'contract.offline');
  }
  fs.writeFileSync(index, pageWith(`data:video${legit}/mp4`));
  assertBuildError(dir, 4, 'contract.offline');
});

test(`${suite} | CSS 字符串内续行与十六进制转义续行按解码后的地址审计`, t => {
  const dir = makeFixture(t);
  const index = path.join(dir, 'index.html');
  const continuation = '\\\n';
  for (const css of [
    `body{background:url("ht${continuation}tps://example.invalid/a.png")}`,
    `body{background:\\75${continuation}rl(https://example.invalid/a.png)}`,
  ]) {
    fs.writeFileSync(index, pageWith(`<style>${css}</style>`));
    assertBuildError(dir, 4, 'contract.offline');
  }
  const allowed = `body{background:url("data:image/pn${continuation}g;base64,AA==")}`;
  fs.writeFileSync(index, pageWith(`<style>${allowed}</style>`));
  assert.ok(packedHtml(dir).includes(allowed));
});

test('页内链接和文本属性的单次实体解码', t => {
  const dir = makeFixture(t);
  const index = path.join(dir, 'index.html');
  const markup = '<a href="#credits">鸣谢</a><img src="data:image/png;base64,iVBORw0KGgo=" alt="R&amp;D" title="R&amp;D">';
  fs.writeFileSync(index, pageWith(markup));
  assert.ok(packedHtml(dir).includes(markup));
  for (const tag of ['<a href="https://example.invalid/">', '<img src="#credits">', '<img title="&unknown;">']) {
    fs.writeFileSync(index, pageWith(tag));
    assertBuildError(dir, 4, 'contract.offline');
  }
});

test('data 模块中的非常量动态导入报离线契约错误', t => {
  const dir = makeFixture(t);
  fs.writeFileSync(path.join(dir, 'main.js'), `import "data:text/javascript,import('./a' + '.js')"`);
  assertBuildError(dir, 4, 'contract.offline');
});

test('CSS 资源函数和导入指令识别反斜杠续行', t => {
  const dir = makeFixture(t);
  for (const newline of ['\n', '\r\n', '\r', '\f']) {
    const continuation = '\\' + newline;
    for (const css of [`body{background:u${continuation}rl(https://example.invalid/a.png)}`,
      `body{background:\\75${continuation}rl(relative.png)}`, `@im${continuation}port "relative.css";`,
      `body{background:image-${continuation}set("relative.png" 1x)}`]) {
      fs.writeFileSync(path.join(dir, 'index.html'), pageWith(`<style>${css}</style>`));
      assertBuildError(dir, 4, 'contract.offline');
    }
  }
});

test('charset 位于真实 head，整个标签落在前 1024 个 UTF-8 字节内', t => {
  const dir = makeFixture(t);
  const entry = '<script type="module" src="main.js"></script>';
  for (const head of ['<!--<meta charset="utf-8">-->', '<!--' + '字'.repeat(400) + '--><meta charset="utf-8">',
    '<body><meta charset="utf-8">', '<head></head><meta charset="utf-8">']) {
    fs.writeFileSync(path.join(dir, 'index.html'), head + entry);
    assertBuildError(dir, 4, 'contract.encoding');
  }
  const charset = '<META CHARSET=UTF-8>';
  fs.writeFileSync(path.join(dir, 'index.html'), ' '.repeat(1024 - charset.length) + charset + entry);
  assert.ok(packedHtml(dir).includes(charset + '<meta http-equiv="Content-Security-Policy"'));
});

test('Acorn 保留合法正则和除法，在各语法位置识别真正的模块依赖', async t => {
  const dir = makeFixture(t);
  const main = path.join(dir, 'main.js');
  const statements = ['for await (const item of []) /"/;', 'const f = () => {}\n/"/;', 'debugger\n/"/;',
    'class C extends /"/.constructor {}', 'const of = 10; const x = of / 2;', 'do {} while (0)'];
  for (const statement of [...statements, 'export default /"/;']) {
    fs.writeFileSync(main, `${statement}\nimport "data:application/json,null";`);
    assert.match(assertBuildError(dir, 4, 'contract.offline').message, /JavaScript 模块/);
  }
  fs.writeFileSync(main, statements.join('\n') + '\nexport default x;');
  assert.equal((await import(moduleSrcUris(packedHtml(dir))[0])).default, 5);
  for (const marker of ['<!--', '-->']) {
    fs.writeFileSync(path.join(dir, 'index.html'), pageWith(`<script>0;\n${marker} 注释</script>`));
    assertBuildError(dir, 4, 'contract.offline');
  }
  fs.writeFileSync(path.join(dir, 'index.html'), pageWith(''));
  fs.writeFileSync(main, 'class C extends import("./" + "dep.js") {}');
  assertBuildError(dir, 3, 'env.vite-missing');
  fs.writeFileSync(main, 'class C extends import("https://example.invalid/" + "dep.js") {}');
  assertBuildError(dir, 4, 'contract.offline');
});

test('动态导入遍历所有选项并按常量模板解析 JSON 属性', async t => {
  const dir = makeFixture(t);
  fs.writeFileSync(path.join(dir, 'a.json'), '{"n":42}');
  for (const options of ["{ a: 1, with: { type: 'json' } }", '{ [`with`]: { [`type`]: `json` } }']) {
    fs.writeFileSync(path.join(dir, 'main.js'), `export default (await import('./a.json', ${options})).default.n;`);
    assert.equal((await import(moduleSrcUris(packedHtml(dir))[0])).default, 42);
  }
});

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

test('同目录裸路径的样式表和图片经根目录校验后内联', t => {
  const { html } = makeOfflinePage(t);
  assert.doesNotMatch(html, /href="main\.css"|url\(dot\.png\)/);
});

const jsonRead = async file => JSON.parse(fs.readFileSync(file, 'utf8'));

test('three 三方一致且非 0.170.0（如 0.187.0）时按实际版本动态命名许可文件', async t => {
  const install = makeInstallRoot(t, { pin: '0.187.0', locked: '0.187.0', installed: '0.187.0' });
  const lic = await resolveThreeLicense(install, jsonRead);
  assert.equal(lic.name, 'three-0.187.0-LICENSE');
  assert.equal(lic.text, 'three-license-fixture\n');
});

test('three 三方任一缺失、带范围符或不一致都 fail-closed 抛 contract.assets', async t => {
  const semverRe = /精确 SemVer|exact/i;
  const cases = [
    ['pin 带范围符 ^', { pin: '^0.187.0' }, semverRe],
    ['三方同值非精确版本（rc 后缀）也拒绝', { pin: '0.187.0-rc.1', locked: '0.187.0-rc.1', installed: '0.187.0-rc.1' }, semverRe],
    ['三方同值范围符版本也拒绝', { pin: '^0.187.0', locked: '^0.187.0', installed: '^0.187.0' }, semverRe],
    ['package.json 缺 three pin', { pin: undefined }],
    ['lock 版本与 pin 不一致', { locked: '0.170.0', installed: '0.170.0' }],
    ['lock 缺版本', { locked: undefined }],
    ['安装版本与 lock 不一致', { installed: '0.170.0' }],
    ['安装缺版本', { installed: undefined }],
  ];
  for (const [name, overrides, messageRe] of cases) {
    const install = makeInstallRoot(t, { pin: '0.187.0', locked: '0.187.0', installed: '0.187.0', ...overrides });
    const verify = err => err?.code === 'contract.assets' && (!messageRe || messageRe.test(err.message));
    await assert.rejects(resolveThreeLicense(install, jsonRead), verify, name);
  }
});

test('node_modules/three 整个缺失时也 fail-closed 抛 contract.assets', async t => {
  const install = makeInstallRoot(t);
  fs.rmSync(path.join(install, 'node_modules'), { recursive: true, force: true });
  await assert.rejects(resolveThreeLicense(install, jsonRead), { code: 'contract.assets' });
});
