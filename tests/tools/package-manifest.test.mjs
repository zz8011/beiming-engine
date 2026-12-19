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

function assertNoFor3dFileDependency(pkg, lock) {
  for (const field of ['dependencies', 'optionalDependencies', 'devDependencies']) {
    assert.equal(Object.hasOwn(pkg?.[field] ?? {}, 'beiming-for3d'), false, `package.json 的 ${field} 不应残留 beiming-for3d`);
  }
  const rootPkg = lock?.packages?.[''];
  for (const field of ['dependencies', 'optionalDependencies', 'devDependencies']) {
    assert.equal(Object.hasOwn(rootPkg?.[field] ?? {}, 'beiming-for3d'), false, `package-lock.json 的 ${field} 不应残留 beiming-for3d`);
  }
  assert.equal(Object.hasOwn(lock?.packages ?? {}, 'node_modules/beiming-for3d'), false, 'package-lock.json 不应残留 node_modules/beiming-for3d 软链');
  assert.equal(Object.hasOwn(lock?.packages ?? {}, 'packages/for3d'), false, 'package-lock.json 不应残留 packages/for3d 实体项');
}

test('package.json files 白名单与依赖声明无悬挂 file: 引用，内置 beiming-for3D MIT 运行时且不误打入非分发源码', () => {
  const pkg = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const lock = JSON.parse(readFileSync(path.join(ROOT, 'package-lock.json'), 'utf8'));

  assertNoFor3dFileDependency(pkg, lock);

  // package-lock.json 根包依赖声明与 package.json 严格一致
  assert.deepEqual(lock.packages?.['']?.dependencies ?? {}, pkg.dependencies ?? {});
  assert.deepEqual(lock.packages?.['']?.devDependencies ?? {}, pkg.devDependencies ?? {});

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
  // 反例：若将 file:packages/for3d 放回 dependencies，应立即被悬挂检查捕获
  assert.equal(
    findDanglingFileDeps({ dependencies: { 'beiming-for3d': 'file:packages/for3d' } }, packedSet).length,
    1,
  );

  // 包里只带随处可用命令的引用闭包（tools/pack-files.mjs）：内置 beiming-for3D 运行时与 R3D 安装器入包，非分发源码不进包
  assert.ok(packedSet.has('core/api/mcp-connect.mjs'), '打包清单应包含 mcp connect 入口');
  assert.ok(packedSet.has('beiming/sources/blender/bake.py'), '打包清单应包含 beiming/sources/blender/bake.py');
  assert.ok(packedSet.has('packages/for3d/bin/beiming-for3d.mjs'), '打包清单应包含内置 beiming-for3D CLI 入口');
  assert.ok(packedSet.has('packages/for3d/bin/beiming-for3d-mcp.mjs'), '打包清单应包含内置 beiming-for3D MCP 入口');
  assert.ok(packedSet.has('packages/for3d/wasm/beiming-for3d.wasm'), '打包清单应包含内置 beiming-for3D WASM');
  assert.ok(packedSet.has('packages/for3d/grammar/beiming-for3d_pipe.gbnf'), '打包清单应包含 beiming-for3D GBNF 文法');
  assert.ok(packedSet.has('engine/native/install.mjs'), '打包清单应包含 R3D 预编译安装器');
  assert.ok(packedSet.has('engine/native/runtime-release.json'), '打包清单应包含 R3D 发版锁清单');
  assert.equal(packedSet.has('core/backends/blender/bake.mjs'), false, '烘焙入口只在仓库检出里用，不进包');
  assert.equal(packedSet.has('packages/for3d/package.json'), false, 'packages/for3d/package.json 不得进主包');
  assert.equal(packedPaths.some((p) => /^packages\/for3d\/(?!bin\/|lib\/|wasm\/|grammar\/)/.test(p)), false, 'beiming-for3D 仅允许打包 bin/lib/wasm/grammar');
  const audit = validatePackedFiles(packedPaths);
  assert.equal(audit.ok, true, JSON.stringify(audit.violations));
});

test('assertNoFor3dFileDependency 拦截任意依赖段或锁文件残留的 beiming-for3d', () => {
  assert.throws(() => assertNoFor3dFileDependency(
    { dependencies: { 'beiming-for3d': 'file:packages/for3d' } },
    { packages: { '': {} } },
  ));
  assert.throws(() => assertNoFor3dFileDependency(
    { devDependencies: { 'beiming-for3d': 'file:packages/for3d' } },
    { packages: { '': {} } },
  ));
  assert.throws(() => assertNoFor3dFileDependency(
    {},
    { packages: { '': {}, 'node_modules/beiming-for3d': { resolved: 'packages/for3d', link: true } } },
  ));
});

test('仓内可直接通过内置路径 packages/for3d/lib/index.mjs 加载 beiming-for3D WASM，不依赖 node_modules/beiming-for3d', async () => {
  const for3d = await import('../../packages/for3d/lib/index.mjs');
  assert.equal(typeof for3d.evalPipe, 'function');
  assert.equal(typeof for3d.exportMesh, 'function');
});
