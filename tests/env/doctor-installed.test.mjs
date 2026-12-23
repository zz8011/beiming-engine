// 装包态（root 位于 node_modules 之内）与依赖 hoisting 下的 doctor / checks 回归测试：
//   1. 全局装包态（无 package-lock.json）时 npm.lock 跳过且不阻断 browser.launch；
//   2. 本地 hoisting 布局下 offscreen.deps（含不导出 ./package.json 的 three）、playwright.core、
//      PLAYWRIGHT_BROWSERS_PATH=0 与 probeGpu 均能向上解析到上层 node_modules；
//   3. 装包态下 repo.writable（含只读全局目录）与 git.eol 跳过，r3d.runtime / audio.samples 不提示包内不存在的仓库脚本。
//   node --test tests/env/doctor-installed.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { releasePlatformKey } from '../../engine/native/runtime.mjs';
import { doctor } from '../../tools/env/doctor.mjs';
import { browsersDir } from '../../tools/env/lib/browser.mjs';
import {
  checkGitEol,
  checkNpm,
  checkOffscreenDeps,
  checkPlaywright,
  checkR3d,
  checkSamples,
  checkWritable,
  loadSpec,
} from '../../tools/env/lib/checks.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SPEC = loadSpec(REPO_ROOT);
const REPO_PKG = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));

function writeJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
}

function writeFakePlaywright(nmDir, spec) {
  const pwDir = path.join(nmDir, spec.playwright.package);
  writeJson(path.join(pwDir, 'package.json'), {
    name: spec.playwright.package,
    version: spec.playwright.version,
    exports: {
      '.': { import: './index.mjs', require: './index.js' },
      './package.json': './package.json',
    },
  });
  writeJson(path.join(pwDir, 'browsers.json'), {
    browsers: [{ name: spec.playwright.browser, revision: spec.playwright.revision }],
  });
  fs.writeFileSync(path.join(pwDir, 'index.js'), 'module.exports = {};\n', 'utf8');
  fs.writeFileSync(
    path.join(pwDir, 'index.mjs'),
    [
      'export const chromium = {',
      '  async launch() {',
      '    return {',
      `      version: () => ${JSON.stringify(spec.playwright.browserVersion)},`,
      '      async newPage() {',
      '        return {',
      '          async evaluate() {',
      '            return { webgl2: true, renderer: "ANGLE (Apple, ANGLE Metal Renderer: Apple M5 Pro)", vendor: "Apple", maxTexture: 16384, shaderOk: true };',
      '          },',
      '        };',
      '      },',
      '      async close() {},',
      '    };',
      '  },',
      '};',
      '',
    ].join('\n'),
    'utf8',
  );
}

function writeFakeOffscreenDeps(nmDir, pkg) {
  const deps = { ...pkg.optionalDependencies, ...pkg.dependencies };
  // three 真实包通过 exports 隐藏 ./package.json，必须模拟该约束以验证向上解析不依赖 ./package.json 导出
  writeJson(path.join(nmDir, 'three', 'package.json'), {
    name: 'three',
    version: deps.three,
    main: 'build/three.cjs',
    exports: { '.': { require: './build/three.cjs', import: './build/three.module.js' } },
  });
  fs.mkdirSync(path.join(nmDir, 'three', 'build'), { recursive: true });
  fs.writeFileSync(path.join(nmDir, 'three', 'build', 'three.cjs'), 'module.exports = {};\n', 'utf8');

  writeJson(path.join(nmDir, 'webgpu', 'package.json'), { name: 'webgpu', version: deps.webgpu, main: 'index.js' });
  fs.writeFileSync(path.join(nmDir, 'webgpu', 'index.js'), 'module.exports = {};\n', 'utf8');

  writeJson(path.join(nmDir, '@napi-rs', 'canvas', 'package.json'), { name: '@napi-rs/canvas', version: deps['@napi-rs/canvas'], main: 'index.js' });
  fs.writeFileSync(path.join(nmDir, '@napi-rs', 'canvas', 'index.js'), 'module.exports = {};\n', 'utf8');
}

function writeFakeHeadlessShell(browsersRoot, spec) {
  const revDir = path.join(browsersRoot, `chromium_headless_shell-${spec.playwright.revision}`);
  const binDir = path.join(revDir, 'chrome-headless-shell-mac-arm64');
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(path.join(revDir, 'INSTALLATION_COMPLETE'), '', 'utf8');
  const binName = process.platform === 'win32' ? 'chrome-headless-shell.exe' : 'chrome-headless-shell';
  fs.writeFileSync(path.join(binDir, binName), '', 'utf8');
}

function makeInstalledPkgFixture(t, { hoisted = false } = {}) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bm-doctor-installed-')));
  const pkgRoot = path.join(base, 'node_modules', 'beiming-engine-server');
  t.after(() => {
    try { if (process.platform !== 'win32' && fs.existsSync(pkgRoot)) fs.chmodSync(pkgRoot, 0o755); } catch { /* ignore */ }
    fs.rmSync(base, { recursive: true, force: true });
  });
  const depNm = hoisted ? path.join(base, 'node_modules') : path.join(pkgRoot, 'node_modules');
  const browsersRoot = path.join(base, 'browsers');

  writeJson(path.join(pkgRoot, 'package.json'), {
    name: REPO_PKG.name,
    version: REPO_PKG.version,
    type: 'module',
    dependencies: REPO_PKG.dependencies,
    optionalDependencies: REPO_PKG.optionalDependencies,
  });
  writeJson(path.join(pkgRoot, 'tools', 'env', 'spec.json'), SPEC);
  writeFakePlaywright(depNm, SPEC);
  writeFakeOffscreenDeps(depNm, REPO_PKG);
  writeFakeHeadlessShell(browsersRoot, SPEC);

  const env = {
    PATH: process.env.PATH,
    PLAYWRIGHT_BROWSERS_PATH: browsersRoot,
    BEIMING_HOME: path.join(base, 'home'),
  };
  return { base, pkgRoot, depNm, browsersRoot, env };
}

test('P1-1：全局装包态（无 package-lock.json）下 npm.lock 跳过且 browser.launch 真实执行不误跳过', async (t) => {
  const { pkgRoot, env } = makeInstalledPkgFixture(t, { hoisted: false });
  assert.equal(fs.existsSync(path.join(pkgRoot, 'package-lock.json')), false);

  const npmRes = checkNpm(pkgRoot);
  assert.equal(npmRes.status, 'skip');
  assert.equal(npmRes.ok, true);
  assert.equal(npmRes.required, false);

  const report = await doctor({ root: pkgRoot, env, quick: false });
  const byId = Object.fromEntries(report.checks.map((c) => [c.id, c]));
  assert.equal(byId['npm.lock'].status, 'skip');
  assert.equal(byId['playwright.core'].status, 'pass');
  assert.equal(byId['browser.headless-shell'].status, 'pass');
  assert.equal(byId['browser.launch'].status, 'pass', `browser.launch 不应被误跳过：${JSON.stringify(byId['browser.launch'])}`);
  assert.equal(byId['gpu.renderer']?.status, 'pass');
});

test('P1-2a：本地 hoisting 布局下 offscreen.deps（含 three）、playwright.core、browsersDir 与 browser.launch 均能向上解析', async (t) => {
  const { pkgRoot, depNm, env } = makeInstalledPkgFixture(t, { hoisted: true });
  assert.equal(fs.existsSync(path.join(pkgRoot, 'node_modules')), false, 'hoisting 布局下包内不应有嵌套 node_modules');

  const offDeps = checkOffscreenDeps(pkgRoot);
  assert.equal(offDeps.status, 'pass', `hoisting 下 offscreen.deps 应通过：${offDeps.found}`);
  assert.match(offDeps.found, /webgpu@/);
  assert.match(offDeps.found, /three@/);
  assert.match(offDeps.found, /@napi-rs\/canvas@/);

  const pw = checkPlaywright(pkgRoot, SPEC);
  assert.equal(pw.status, 'pass', `hoisting 下 playwright.core 应通过：${pw.found}`);

  assert.equal(
    browsersDir({ PLAYWRIGHT_BROWSERS_PATH: '0' }, 'linux', pkgRoot),
    path.join(depNm, 'playwright-core', '.local-browsers'),
  );

  const report = await doctor({ root: pkgRoot, env, quick: false });
  const byId = Object.fromEntries(report.checks.map((c) => [c.id, c]));
  assert.equal(byId['offscreen.deps'].status, 'pass');
  assert.equal(byId['playwright.core'].status, 'pass');
  assert.equal(byId['browser.launch'].status, 'pass', `hoisting 下 browser.launch 应经上层 playwright-core 跑通：${JSON.stringify(byId['browser.launch'])}`);
});

test('P1-2b/c：装包态下 repo.writable（含只读目录）与 git.eol 跳过，r3d.runtime 与 audio.samples 不提示不存在的仓内脚本', async (t) => {
  const { pkgRoot, env } = makeInstalledPkgFixture(t, { hoisted: false });
  const { pkgRoot: withRuntime } = makeInstalledPkgFixture(t);
  writeJson(path.join(withRuntime, 'engine/native/runtime-release.json'), { platforms: { [releasePlatformKey()]: { binarySha256: '0'.repeat(64) } } });
  if (process.platform !== 'win32') fs.chmodSync(pkgRoot, 0o555);

  const writable = checkWritable(pkgRoot);
  assert.equal(writable.status, 'skip');
  assert.equal(writable.ok, true);
  assert.equal(writable.required, false);
  assert.match(writable.found, /装包/);

  const eol = await checkGitEol(pkgRoot);
  assert.equal(eol.status, 'skip');

  // 清单里有适合本机的现成渲染程序就教 beiming install r3d，没有就直说没有
  for (const [root, says] of [[withRuntime, /beiming install r3d/], [pkgRoot, /没有适合本机的现成渲染程序/]]) {
    const r3d = await checkR3d(root, SPEC, { env: {}, required: false });
    assert.equal(r3d.status, 'info');
    assert.match(r3d.fix ?? '', says);
    assert.match(r3d.fix ?? '', /R3D_BIN/);
    assert.doesNotMatch(r3d.fix ?? '', /engine\/native\/runtime\.mjs/);
  }

  const samples = checkSamples({}, { installed: true });
  assert.equal(samples.status, 'info');
  assert.doesNotMatch(`${samples.found ?? ''} ${samples.detail ?? ''} ${samples.fix ?? ''}`, /audio\/build\.sh|score_cache\.npz/);

  const report = await doctor({ root: pkgRoot, env, quick: true });
  const byId = Object.fromEntries(report.checks.map((c) => [c.id, c]));
  assert.equal(byId['repo.writable'].status, 'skip');
  assert.doesNotMatch(byId['r3d.runtime'].fix ?? '', /engine\/native\/runtime\.mjs/);
  assert.doesNotMatch(`${byId['audio.samples'].found ?? ''} ${byId['audio.samples'].detail ?? ''}`, /audio\/build\.sh|score_cache\.npz/);
});
