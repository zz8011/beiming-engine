// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { resolveNpmCliJs, validatePackedFiles } from '../../tools/smoke-packed-packages.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

function findDanglingFileDeps(pkg, packedPathSet) {
  const dangling = [];
  for (const field of ['dependencies', 'optionalDependencies']) {
    for (const [name, spec] of Object.entries(pkg[field] ?? {})) {
      if (typeof spec !== 'string' || !spec.startsWith('file:')) continue;
      const targetDir = path.posix.normalize(spec.slice('file:'.length).replaceAll('\\', '/')).replace(/\/+$/, '');
      const manifestPath = `${targetDir}/package.json`;
      if (!packedPathSet.has(manifestPath)) {
        dangling.push({ field, name, spec, manifestPath });
      }
    }
  }
  return dangling;
}

function assertFormaDevOnlyLock(lock) {
  const rootPkg = lock?.packages?.[''];
  assert.equal(Object.hasOwn(rootPkg?.dependencies ?? {}, 'beiming-forma-3d'), false);
  assert.equal(Object.hasOwn(rootPkg?.optionalDependencies ?? {}, 'beiming-forma-3d'), false);
  assert.equal(rootPkg?.devDependencies?.['beiming-forma-3d'], 'file:packages/forma');

  const formaLink = lock?.packages?.['node_modules/beiming-forma-3d'];
  const formaTarget = lock?.packages?.['packages/forma'];
  assert.equal(formaLink?.link, true);
  assert.equal(formaLink?.resolved, 'packages/forma');
  assert.ok(formaTarget && typeof formaTarget === 'object', 'package-lock.json 应包含 packages/forma 实体项');
  // npm 10 与 npm 11 在 --package-lock-only 下会分别把 dev: true 放在链接项或 packages/forma 实体项上，任一为真且双方均非 false 才视为纯 dev 依赖。
  assert.equal(
    formaLink?.dev === true || formaTarget?.dev === true,
    true,
    'beiming-forma-3d 必须在链接项或 packages/forma 实体项中标记 dev: true',
  );
  assert.notEqual(formaLink?.dev, false);
  assert.notEqual(formaTarget?.dev, false);
}

test('package.json files 白名单与依赖声明无悬挂 file: 引用，且不误打入 packages/forma', () => {
  const pkg = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const lock = JSON.parse(readFileSync(path.join(ROOT, 'package-lock.json'), 'utf8'));

  assert.equal(Object.hasOwn(pkg.dependencies ?? {}, 'beiming-forma-3d'), false);
  assert.equal(pkg.devDependencies?.['beiming-forma-3d'], 'file:packages/forma');

  // package-lock.json 根包依赖声明与 package.json 严格一致
  assert.deepEqual(lock.packages?.['']?.dependencies ?? {}, pkg.dependencies ?? {});
  assert.deepEqual(lock.packages?.['']?.devDependencies ?? {}, pkg.devDependencies ?? {});
  assertFormaDevOnlyLock(lock);

  const npmCliJs = resolveNpmCliJs();
  assert.ok(npmCliJs, '应能解析到随 Node 捆绑的 npm-cli.js');
  const packRun = spawnSync(process.execPath, [npmCliJs, 'pack', '--dry-run', '--json', '--ignore-scripts'], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 120_000,
    maxBuffer: 64 * 1024 * 1024,
  });
  assert.equal(packRun.status, 0, packRun.stderr || packRun.stdout);
  const [meta] = JSON.parse(packRun.stdout);
  const packedPaths = meta.files.map((entry) => entry.path);
  const packedSet = new Set(packedPaths);

  assert.deepEqual(findDanglingFileDeps(pkg, packedSet), []);
  // 反例：若将 file:packages/forma 放回 dependencies，应立即被悬挂检查捕获
  assert.equal(
    findDanglingFileDeps({ dependencies: { 'beiming-forma-3d': 'file:packages/forma' } }, packedSet).length,
    1,
  );

  // 包里只带随处可用命令的引用闭包（tools/pack-files.mjs）：烘焙入口只有仓库检出里的命令用，不进包；Blender 子进程按目录加载的 .py 由名单带上
  assert.ok(packedSet.has('core/api/mcp-connect.mjs'), '打包清单应包含 mcp connect 入口');
  assert.ok(packedSet.has('beiming/sources/blender/bake.py'), '打包清单应包含 beiming/sources/blender/bake.py');
  assert.equal(packedSet.has('core/backends/blender/bake.mjs'), false, '烘焙入口只在仓库检出里用，不进包');
  assert.equal(packedPaths.some((p) => p.startsWith('packages/forma/')), false);
  const audit = validatePackedFiles(packedPaths);
  assert.equal(audit.ok, true, JSON.stringify(audit.violations));
});

test('assertFormaDevOnlyLock 兼容 npm 10/11 的 dev 标记落位并拦截生产依赖泄漏', () => {
  const baseRoot = { devDependencies: { 'beiming-forma-3d': 'file:packages/forma' } };
  // npm 10 形态：dev: true 落在链接项
  assert.doesNotThrow(() => assertFormaDevOnlyLock({
    packages: {
      '': baseRoot,
      'node_modules/beiming-forma-3d': { resolved: 'packages/forma', link: true, dev: true },
      'packages/forma': { name: 'beiming-forma-3d', version: '0.4.5' },
    },
  }));
  // npm 11 形态：dev: true 落在 packages/forma 实体项
  assert.doesNotThrow(() => assertFormaDevOnlyLock({
    packages: {
      '': baseRoot,
      'node_modules/beiming-forma-3d': { resolved: 'packages/forma', link: true },
      'packages/forma': { name: 'beiming-forma-3d', version: '0.4.5', dev: true },
    },
  }));
  // 反例：双方都未标 dev: true（进入生产依赖图）必须拦截
  assert.throws(() => assertFormaDevOnlyLock({
    packages: {
      '': baseRoot,
      'node_modules/beiming-forma-3d': { resolved: 'packages/forma', link: true },
      'packages/forma': { name: 'beiming-forma-3d', version: '0.4.5' },
    },
  }));
  // 反例：根包 dependencies 出现 beiming-forma-3d 必须拦截
  assert.throws(() => assertFormaDevOnlyLock({
    packages: {
      '': { dependencies: { 'beiming-forma-3d': 'file:packages/forma' }, devDependencies: { 'beiming-forma-3d': 'file:packages/forma' } },
      'node_modules/beiming-forma-3d': { resolved: 'packages/forma', link: true, dev: true },
      'packages/forma': { name: 'beiming-forma-3d', version: '0.4.5', dev: true },
    },
  }));
});

test('仓内仍可通过 devDependencies 正常解析并加载 beiming-forma-3d', async () => {
  const forma = await import('beiming-forma-3d');
  assert.equal(typeof forma.evalPipe, 'function');
  assert.equal(typeof forma.exportMesh, 'function');
});
