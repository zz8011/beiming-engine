// 无头浏览器与 GPU 探测（tools/env/lib/browser.mjs）：doctor 看到的必须就是渲染器用的——启动参数与软件渲染的判定和
// engine/render/page.mjs 逐项一致；锁定的 headless shell 是否装全按 Playwright 的目录约定判断。不启动浏览器。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromeArgs, rendererArgs, classifyRenderer, resolveAngle, headlessShell, browsersDir } from '../../tools/env/lib/browser.mjs';
import { isInstalledPackage, resolvePackageJson } from '../../tools/env/lib/pkg.mjs';
import { chromeArgs as gpuChromeArgs, platformDefaultAngle, resolveAngle as gpuResolveAngle, validAngles } from '../../engine/render/lib/gpu.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SPEC = JSON.parse(fs.readFileSync(path.join(ROOT, 'tools/env/spec.json'), 'utf8'));
const hasPw = fs.existsSync(path.join(ROOT, 'node_modules', 'playwright-core', 'package.json'));

test('启动参数：备用副本与 engine/render/page.mjs 逐项相同；doctor 实际用的是 page.mjs 导出的那份', { skip: !hasPw && '没装 npm 依赖' }, async () => {
  const page = await import(pathToFileURL(path.join(ROOT, 'engine/render/page.mjs')).href);
  for (const angle of SPEC.gpu.angles) {
    assert.deepEqual(chromeArgs(angle), page.chromeArgs(angle), `ANGLE=${angle} 的启动参数和渲染器不一致`);
    const r = await rendererArgs(ROOT, angle);
    assert.equal(r.source, 'engine/render/page.mjs');
    assert.deepEqual(r.args, page.chromeArgs(angle));
  }
  assert.equal(new RegExp(SPEC.gpu.softwarePattern, 'i').source, page.SOFTWARE_RENDERER.source, 'spec.json 的软件渲染判定与渲染器不一致');
});

test('classifyRenderer：软件渲染、核显、独显', () => {
  const k = s => classifyRenderer(s, SPEC);
  assert.equal(k('ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) (0x0000C0DE)), SwiftShader driver)'), 'software');
  assert.equal(k('ANGLE (Microsoft, Microsoft Basic Render Driver (0x0000008C) Direct3D11 vs_5_0 ps_5_0, D3D11)'), 'software');
  assert.equal(k('llvmpipe (LLVM 15.0.7, 256 bits)'), 'software');
  assert.equal(k('ANGLE (Intel, Intel(R) UHD Graphics 770 (0x00004680) Direct3D11 vs_5_0 ps_5_0, D3D11)'), 'integrated');
  assert.equal(k('ANGLE (AMD, AMD Radeon(TM) Graphics (0x00001681) Direct3D11 vs_5_0 ps_5_0, D3D11)'), 'integrated');
  assert.equal(k('ANGLE (NVIDIA, NVIDIA GeForce RTX 5090 (0x00002B85) Vulkan 1.4.303, NVIDIA)'), 'hardware');
  assert.equal(k('ANGLE (Apple, ANGLE Metal Renderer: Apple M5 Pro, Unspecified Version)'), 'hardware');
  assert.equal(k(null), 'unknown');
});

test('resolveAngle：直接复用渲染器解析逻辑（去空白转小写、平台默认与合法清单一致、拼错判不合法）', () => {
  assert.deepEqual([resolveAngle(SPEC, {}, 'darwin').angle, resolveAngle(SPEC, {}, 'win32').angle, resolveAngle(SPEC, {}, 'linux').angle], ['metal', 'vulkan', 'default']);
  assert.equal(resolveAngle(SPEC, { BEIMING_ANGLE: 'vulkan' }, 'win32').valid, true);
  for (const raw of ['Vulkan', ' Vulkan ', '\tD3D11\n']) {
    const env = { BEIMING_ANGLE: raw };
    const got = resolveAngle(SPEC, env, 'win32');
    const want = gpuResolveAngle(undefined, { platform: 'win32', env });
    assert.equal(got.valid, true, `win32 上 BEIMING_ANGLE=${JSON.stringify(raw)} 应与渲染器一致判有效`);
    assert.equal(got.angle, want.angle);
    assert.equal(got.source, 'BEIMING_ANGLE');
  }
  assert.equal(resolveAngle(SPEC, { BEIMING_ANGLE: ' Vulkan ' }, 'darwin').valid, false);
  assert.equal(resolveAngle(SPEC, { BEIMING_ANGLE: 'vulcan' }, 'linux').valid, false);
});

test('resolveAngle：默认后端与合法清单按平台与 engine/render/lib/gpu.mjs 一致，跨平台后端判不合法', () => {
  for (const platform of ['darwin', 'win32', 'linux']) {
    const def = resolveAngle(SPEC, {}, platform);
    assert.equal(def.angle, platformDefaultAngle(platform), `${platform} 默认后端应与 gpu.mjs 一致`);
    assert.equal(def.source, '平台默认');
    assert.equal(def.valid, true);
    assert.deepEqual(def.allowed, validAngles(platform), `${platform} 合法后端清单应与 gpu.mjs 一致`);
    def.allowed.push('mutated');
    assert.ok(!validAngles(platform).includes('mutated'), 'allowed 返回副本，不应污染 gpu.mjs 内部表');
  }
  // 空白环境变量回退平台默认
  assert.deepEqual(
    { angle: resolveAngle(SPEC, { BEIMING_ANGLE: '   ' }, 'win32').angle, source: resolveAngle(SPEC, { BEIMING_ANGLE: '   ' }, 'win32').source },
    { angle: 'vulkan', source: '平台默认' },
  );
  // 按平台拒绝不可用的 ANGLE 后端
  assert.equal(resolveAngle(SPEC, { BEIMING_ANGLE: 'vulkan' }, 'darwin').valid, false);
  assert.equal(resolveAngle(SPEC, { BEIMING_ANGLE: 'd3d11' }, 'darwin').valid, false);
  assert.equal(resolveAngle(SPEC, { BEIMING_ANGLE: 'metal' }, 'darwin').valid, true);
  assert.equal(resolveAngle(SPEC, { BEIMING_ANGLE: 'metal' }, 'win32').valid, false);
  assert.equal(resolveAngle(SPEC, { BEIMING_ANGLE: 'gles' }, 'win32').valid, false);
  assert.equal(resolveAngle(SPEC, { BEIMING_ANGLE: 'd3d11' }, 'win32').valid, true);
  assert.equal(resolveAngle(SPEC, { BEIMING_ANGLE: 'metal' }, 'linux').valid, false);
  assert.equal(resolveAngle(SPEC, { BEIMING_ANGLE: 'd3d11' }, 'linux').valid, false);
  assert.equal(resolveAngle(SPEC, { BEIMING_ANGLE: 'gles' }, 'linux').valid, true);
});

test('chromeArgs 与 rendererArgs：直接复用 engine/render/lib/gpu.mjs，回退路径也不维护独立副本', async () => {
  assert.equal(chromeArgs, gpuChromeArgs, 'browser.mjs 应直接复用 gpu.mjs 的 chromeArgs');
  assert.deepEqual(chromeArgs(), gpuChromeArgs());
  const emptyRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-browser-fallback-'));
  try {
    const fallback = await rendererArgs(emptyRoot, 'vulkan');
    assert.equal(fallback.source, 'engine/render/lib/gpu.mjs');
    assert.deepEqual(fallback.args, gpuChromeArgs('vulkan'));
  } finally { fs.rmSync(emptyRoot, { recursive: true, force: true }); }
});

test('headlessShell：按 Playwright 的目录约定判断装没装全（目录、INSTALLATION_COMPLETE、可执行文件）', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-pw-test-'));
  try {
    const env = { PLAYWRIGHT_BROWSERS_PATH: base };
    assert.equal(browsersDir(env, 'linux', ROOT), path.resolve(base));
    const pwDir = path.join(ROOT, 'node_modules', 'playwright-core');
    const expectedPwDir = fs.existsSync(pwDir) ? fs.realpathSync(pwDir) : pwDir;
    assert.equal(browsersDir({ PLAYWRIGHT_BROWSERS_PATH: '0' }, 'linux', ROOT), path.join(expectedPwDir, '.local-browsers'));
    let r = headlessShell({ root: ROOT, spec: SPEC, env, platform: 'linux' });
    assert.equal(r.installed, false);
    assert.match(r.reason, /没有/);
    const dir = path.join(base, `chromium_headless_shell-${SPEC.playwright.revision}`);
    fs.mkdirSync(path.join(dir, 'chrome-headless-shell-linux64'), { recursive: true });
    r = headlessShell({ root: ROOT, spec: SPEC, env, platform: 'linux' });
    assert.match(r.reason, /不完整/);
    fs.writeFileSync(path.join(dir, 'INSTALLATION_COMPLETE'), '');
    r = headlessShell({ root: ROOT, spec: SPEC, env, platform: 'linux' });
    assert.match(r.reason, /找不到/);
    fs.writeFileSync(path.join(dir, 'chrome-headless-shell-linux64', 'chrome-headless-shell'), '');
    r = headlessShell({ root: ROOT, spec: SPEC, env, platform: 'linux' });
    assert.equal(r.installed, true);
    assert.equal(r.executable, path.join(dir, 'chrome-headless-shell-linux64', 'chrome-headless-shell'));
    // Windows 的可执行文件名带 .exe
    fs.writeFileSync(path.join(dir, 'chrome-headless-shell-linux64', 'chrome-headless-shell.exe'), '');
    assert.match(headlessShell({ root: ROOT, spec: SPEC, env, platform: 'win32' }).executable, /chrome-headless-shell\.exe$/);
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});

test('spec.json 的锁定版本与 node_modules 里的 playwright-core 及其 browsers.json 一致', { skip: !hasPw && '没装 npm 依赖' }, () => {
  const dir = path.join(ROOT, 'node_modules', 'playwright-core');
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).version, SPEC.playwright.version);
  const b = JSON.parse(fs.readFileSync(path.join(dir, 'browsers.json'), 'utf8')).browsers.find(x => x.name === SPEC.playwright.browser);
  assert.equal(b.revision, SPEC.playwright.revision);
  assert.equal(b.browserVersion, SPEC.playwright.browserVersion);
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.dependencies?.[SPEC.playwright.package] ?? pkg.optionalDependencies?.[SPEC.playwright.package], SPEC.playwright.version);
});

test('BE-PR254-P2-1/2/4：tools/env/lib/pkg.mjs 支持符号链接 root 与共享符号链接 node_modules worktree', (t) => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-pkg-symlink-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';

  // 1. 符号链接 root 指向实际安装目录，依赖被提升到真实祖先 node_modules（含普通包、隐藏 ./package.json 包、ESM-only 包）
  const realBase = path.join(base, 'real-install');
  const realNm = path.join(realBase, 'node_modules');
  const realPkgRoot = path.join(realNm, 'beiming-engine-server');
  fs.mkdirSync(realPkgRoot, { recursive: true });
  fs.writeFileSync(path.join(realPkgRoot, 'package.json'), JSON.stringify({ name: 'beiming-engine-server', version: '2.0.1' }));

  const pwPkgDir = path.join(realNm, 'playwright-core');
  fs.mkdirSync(pwPkgDir, { recursive: true });
  fs.writeFileSync(path.join(pwPkgDir, 'package.json'), JSON.stringify({ name: 'playwright-core', version: '1.63.0' }));

  const hiddenPkgDir = path.join(realNm, 'three');
  fs.mkdirSync(path.join(hiddenPkgDir, 'build'), { recursive: true });
  fs.writeFileSync(path.join(hiddenPkgDir, 'package.json'), JSON.stringify({
    name: 'three',
    version: '0.187.0',
    exports: { '.': { require: './build/three.cjs' } },
  }));
  fs.writeFileSync(path.join(hiddenPkgDir, 'build', 'three.cjs'), 'module.exports = {};\n');

  const esmOnlyDir = path.join(realNm, 'esm-hidden-pkg');
  fs.mkdirSync(esmOnlyDir, { recursive: true });
  fs.writeFileSync(path.join(esmOnlyDir, 'package.json'), JSON.stringify({
    name: 'esm-hidden-pkg',
    type: 'module',
    exports: { '.': { import: './index.mjs' } },
  }));
  fs.writeFileSync(path.join(esmOnlyDir, 'index.mjs'), 'export default 1;\n');

  const symlinkRoot = path.join(base, 'linked-root');
  fs.symlinkSync(realPkgRoot, symlinkRoot, linkType);

  assert.equal(resolvePackageJson(symlinkRoot, 'playwright-core'), path.join(pwPkgDir, 'package.json'));
  assert.equal(resolvePackageJson(symlinkRoot, 'three'), path.join(hiddenPkgDir, 'package.json'));
  assert.equal(resolvePackageJson(symlinkRoot, 'esm-hidden-pkg'), path.join(esmOnlyDir, 'package.json'));
  assert.equal(resolvePackageJson(symlinkRoot, 'no-such-pkg-xyz'), null);
  assert.equal(isInstalledPackage(realPkgRoot), true);
  assert.equal(isInstalledPackage(base), false);

  // 2. 共享符号链接 node_modules 的 worktree 下，browsersDir(PLAYWRIGHT_BROWSERS_PATH=0) 与 realpathSync 对齐
  const worktree = path.join(base, 'worktree');
  fs.mkdirSync(worktree, { recursive: true });
  fs.writeFileSync(path.join(worktree, 'package.json'), JSON.stringify({ name: 'wt' }));
  fs.symlinkSync(realNm, path.join(worktree, 'node_modules'), linkType);
  assert.equal(
    browsersDir({ PLAYWRIGHT_BROWSERS_PATH: '0' }, 'linux', worktree),
    path.join(fs.realpathSync(path.join(worktree, 'node_modules', 'playwright-core')), '.local-browsers'),
  );
});
