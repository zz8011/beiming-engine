// W5 单装 r187 全链路复验（从 r187-look-regression.test.mjs 拆出以便在 tests-engine-a 中与双装 S6 / FX22 并行执行）：
//   node --test engine/look/r187-look-single-install.test.mjs
// 构造隔离单装 r187 临时目录，经异步独立进程组并行跑 S6 与 FX22 两个入口并核对全部诊断与零残留。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fsRetryRmSync } from '../../core/foundation/atomic-fs.mjs';
import * as THREE from 'three';
import { lookTopology, runLookChildInGroup, cleanupLookChildren } from './r187-look-regression.mjs';
import { browserOk } from '../../tests/ci/browser.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const dual = THREE.REVISION === '170';
const browserOnly = { skip: browserOk ? false : '没有无头 Chromium' };

test.after(cleanupLookChildren);

async function withSingleInstall({ includePlaywright }, check) {
  if (!dual) return check(ROOT);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'look-single-'));
  try {
    for (const item of ['engine/core', 'engine/look', 'engine/render', 'engine/shade', 'engine/production/profiles.json', 'engine/production/profiles.mjs',
      'core/foundation', 'tools/lib', 'tools/env/lib', 'tools/run-tests.mjs',
      'tests/ci/browser.mjs', 'docs/quality/r187-look-regression.json', 'docs/quality/r187-look-regression.md',
      'docs/quality/three-regression-reference.json', 'tests/golden/three-r170-reference']) {
      fs.cpSync(path.join(ROOT, item), path.join(dir, item), { recursive: true });
    }
    const modules = path.join(dir, 'node_modules');
    fs.mkdirSync(modules);
    fs.cpSync(path.join(ROOT, 'node_modules/three-webgpu'), path.join(modules, 'three'), { recursive: true, dereference: true });
    if (includePlaywright) fs.symlinkSync(fs.realpathSync(path.join(ROOT, 'node_modules/playwright-core')), path.join(modules, 'playwright-core'), process.platform === 'win32' ? 'junction' : 'dir');
    const dependencies = { three: '0.187.0' }, lock = { packages: { '': { dependencies }, 'node_modules/three': { version: '0.187.0' } } };
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ type: 'module', dependencies }));
    fs.writeFileSync(path.join(dir, 'package-lock.json'), JSON.stringify(lock));
    return await check(dir, modules, lock);
  } finally { fsRetryRmSync(dir, { recursive: true, force: true }); }
}

test('W5 单装纯 Node 拓扑与 --freeze 拒写保护', async () => {
  await withSingleInstall({ includePlaywright: false }, async dir => {
    assert.equal(lookTopology(dir), 'single');
    assert.equal(fs.existsSync(path.join(dir, 'node_modules/three-webgpu')), false);
    const golden = path.join(dir, 'engine/look/r187-look-regression.golden.json'), before = fs.readFileSync(golden);
    const freeze = await runLookChildInGroup(process.execPath, ['engine/look/r187-look-regression.mjs', '--freeze', 'invalid'], { cwd: dir, timeoutMs: 30000 });
    assert.equal(freeze.leaked, false);
    assert.equal(freeze.status, 3, freeze.stderr);
    assert.match(freeze.stderr, /env\.three-topology.*--freeze/);
    assert.deepEqual(fs.readFileSync(golden), before);
  });
});

if (dual) test('W5 单装 r187 同入口覆盖实渲、FX22 来源与采样矩阵', browserOnly, async t => {
  await withSingleInstall({ includePlaywright: true }, async (dir, modules, lock) => {
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const child = await runLookChildInGroup(
      process.execPath,
      ['--test', '--test-reporter=tap', 'engine/look/r187-look-regression.test.mjs', 'engine/look/r187-look-patch-build.test.mjs'],
      { cwd: dir, env, timeoutMs: 0 },
    );
    assert.equal(child.leaked, false, '单装复验子进程组结束后不得留存残留进程');
    assert.equal(child.status, 0, child.stderr + child.stdout);
    for (const verdict of ['fail', 'skipped', 'cancelled']) assert.match(child.stdout, new RegExp(`# ${verdict} 0\\b`));
    assert.match(child.stdout, /^# single FX22 build: 33\/33 stage outcomes$/m);
    for (const marker of ['single frozen:', 'single FX22 build:', 'single FX22-4 stills:', 'single FX22-5 stills:', 'single FX22-6 stills:']) {
      const line = child.stdout.split('\n').find(line => line.startsWith('# ' + marker));
      assert.ok(line, marker);
      t.diagnostic(line.slice(2));
    }
    t.diagnostic(`single suite: ${child.stdout.match(/# pass (\d+)/)[1]} passed, 0 failed, 0 skipped`);
    fs.mkdirSync(path.join(modules, 'three-webgpu'));
    assert.throws(() => lookTopology(dir), /env\.three-topology：three-webgpu/);
    fs.rmdirSync(path.join(modules, 'three-webgpu'));
    lock.packages['node_modules/three'].version = '0.170.0';
    fs.writeFileSync(path.join(dir, 'package-lock.json'), JSON.stringify(lock));
    const mismatch = await runLookChildInGroup(process.execPath, ['engine/look/r187-look-regression.mjs', '--json'], { cwd: dir, timeoutMs: 30000 });
    assert.equal(mismatch.leaked, false);
    assert.equal(mismatch.status, 3, mismatch.stderr);
    assert.match(mismatch.stderr, /env\.three-topology：three/);
  });
});
