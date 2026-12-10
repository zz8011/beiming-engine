// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import test from 'node:test';
import * as coreBake from '../../../core/backends/blender/bake.mjs';
import * as cardBake from '../../cards/assembly/dsl/bake.mjs';
import * as sourceBake from './bake.mjs';

const { bakeAssembly, evaluate, loadBakedAssembly } = coreBake;

function block(x0, y0, z0, x1, y1, z1) {
  return {
    vertices: [
      [x0, y0, z0], [x1, y0, z0], [x1, y1, z0], [x0, y1, z0],
      [x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1],
    ],
    faces: [
      [0, 2, 1], [0, 3, 2], [4, 5, 6], [4, 6, 7],
      [0, 1, 5], [0, 5, 4], [3, 7, 6], [3, 6, 2],
      [0, 4, 7], [0, 7, 3], [1, 2, 6], [1, 6, 5],
    ],
  };
}

const sampleMeshes = {
  floor: block(-1, -0.5, -1, 1, 0, 1),
  pad: block(-0.25, 0.125, -0.25, 0.25, 0.25, 0.25),
};
const sampleRecipe = {
  root: 'floor',
  steps: [{ op: 'slide', target: 'pad', onto: 'floor', dir: [0, -1, 0] }],
};

test('两处 beiming 薄重导出与 core/backends/blender/bake.mjs 指向同一实现', () => {
  assert.equal(evaluate, bakeAssembly);
  assert.equal(cardBake.bakeAssembly, bakeAssembly);
  assert.equal(cardBake.evaluate, bakeAssembly);
  assert.equal(cardBake.loadBakedAssembly, loadBakedAssembly);
  assert.equal(sourceBake.bakeAssembly, bakeAssembly);
  assert.equal(sourceBake.loadBakedAssembly, loadBakedAssembly);
});

test('bakeAssembly 与 loadBakedAssembly 支持离线 Python 求解并原子落盘', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'core-bake-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const outPath = join(dir, 'asm.baked.json');
  const baked = await bakeAssembly({ recipe: sampleRecipe, meshes: sampleMeshes, outPath, engine: 'python' });
  assert.equal(baked.format, 'asm-baked/0.1');
  assert.equal(baked.parts.pad.touched, true);
  assert.equal(baked.parts.pad.parent, 'floor');
  assert.deepEqual(baked.parts.pad.matrix4x4.slice(0, 3).map((r) => r[3]), [0, -0.125, 0]);
  assert.deepEqual(await loadBakedAssembly(outPath), baked);
  assert.deepEqual(JSON.parse(await readFile(outPath, 'utf8')), baked);
});

test('bakeAssembly 参数校验与显式 env 注入在无效 Blender 路径下准确回退或报错', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'core-bake-err-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await assert.rejects(() => bakeAssembly({ recipe: sampleRecipe, meshes: sampleMeshes, engine: 'invalid' }), TypeError);
  await assert.rejects(() => bakeAssembly({ recipe: null, meshes: sampleMeshes, engine: 'python' }), TypeError);

  const missing = join(dir, 'missing-blender');
  const injectedEnv = { ...process.env, BLENDER_BIN: missing, BEIMING_BLENDER: missing };
  await assert.rejects(
    () => bakeAssembly({ recipe: sampleRecipe, meshes: sampleMeshes, engine: 'blender', env: injectedEnv }),
    /Blender not found/,
  );
  const fallback = await bakeAssembly({ recipe: sampleRecipe, meshes: sampleMeshes, engine: 'auto', env: injectedEnv });
  assert.equal(fallback.parts.pad.touched, true);

  const badDoc = join(dir, 'bad.json');
  await writeFile(badDoc, JSON.stringify({ format: 'wrong/0.1' }), 'utf8');
  await assert.rejects(() => loadBakedAssembly(badDoc), /Invalid asm-baked\/0\.1 document/);
});

test('未设 BLENDER_BIN/BEIMING_BLENDER 且省略 env 时，默认环境保留 PATH 发现 Blender', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'core-bake-path-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const prevPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
  const prevPathEntries = Object.entries(process.env).filter(([k]) => k.toLowerCase() === 'path');
  const prevBeiming = process.env.BEIMING_BLENDER;
  const prevLegacy = process.env.BLENDER_BIN;

  const restoreEnv = () => {
    if (prevPlatform) Object.defineProperty(process, 'platform', prevPlatform);
    for (const key of Object.keys(process.env)) {
      if (key.toLowerCase() === 'path') delete process.env[key];
    }
    for (const [key, val] of prevPathEntries) {
      if (val !== undefined) process.env[key] = val;
    }
    if (prevBeiming === undefined) delete process.env.BEIMING_BLENDER;
    else process.env.BEIMING_BLENDER = prevBeiming;
    if (prevLegacy === undefined) delete process.env.BLENDER_BIN;
    else process.env.BLENDER_BIN = prevLegacy;
  };

  if (process.platform === 'win32') {
    const fakeExe = join(dir, 'blender.exe');
    await writeFile(fakeExe, 'not-a-pe-binary', 'utf8');
    for (const key of Object.keys(process.env)) {
      if (key.toLowerCase() === 'path') delete process.env[key];
    }
    delete process.env.BEIMING_BLENDER;
    delete process.env.BLENDER_BIN;
    process.env.Path = dir;
    try {
      await assert.rejects(
        () => bakeAssembly({ recipe: sampleRecipe, meshes: sampleMeshes, engine: 'blender' }),
        /Assembly bake failed/,
      );
      await rm(fakeExe);
      await assert.rejects(
        () => bakeAssembly({ recipe: sampleRecipe, meshes: sampleMeshes, engine: 'blender' }),
        /Blender not found/,
      );
    } finally {
      restoreEnv();
    }
    return;
  }

  const pyCmd = process.env.BEIMING_PYTHON || process.env.BEIMING_PY || process.env.PYTHON || 'python3';
  const pyAbs = spawnSync(pyCmd, ['-c', 'import sys; print(sys.executable)'], { encoding: 'utf8' }).stdout.trim();
  assert.ok(pyAbs, '应解析到 Python 可执行文件路径');

  const marker = join(dir, 'invocations.log');
  const shimPy = join(dir, 'shim.py');
  const fakeBlender = join(dir, 'blender');
  await writeFile(shimPy, `
import subprocess, sys
args = sys.argv[1:]
with open(${JSON.stringify(marker)}, 'a', encoding='utf-8') as f:
    f.write(' '.join(args) + '\\n')
p_idx = args.index('-P')
sep_idx = args.index('--')
driver = args[p_idx + 1]
rest = args[sep_idx + 1:]
sys.exit(subprocess.call([${JSON.stringify(pyAbs)}, '-B', driver, *rest]))
`, 'utf8');
  await writeFile(fakeBlender, `#!/bin/sh\nexec ${JSON.stringify(pyAbs)} ${JSON.stringify(shimPy)} "$@"\n`, { mode: 0o700 });

  if (process.platform === 'darwin') Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
  for (const key of Object.keys(process.env)) {
    if (key.toLowerCase() === 'path') delete process.env[key];
  }
  delete process.env.BEIMING_BLENDER;
  delete process.env.BLENDER_BIN;
  process.env.PATH = dir;
  try {
    const explicit = await bakeAssembly({ recipe: sampleRecipe, meshes: sampleMeshes, engine: 'blender', pythonBin: pyAbs });
    assert.deepEqual(explicit.parts.pad.matrix4x4.slice(0, 3).map((r) => r[3]), [0, -0.125, 0]);
    const autoRun = await bakeAssembly({ recipe: sampleRecipe, meshes: sampleMeshes, engine: 'auto', pythonBin: pyAbs });
    assert.deepEqual(autoRun.parts.pad.matrix4x4.slice(0, 3).map((r) => r[3]), [0, -0.125, 0]);
    const calls = (await readFile(marker, 'utf8')).trim().split('\n').filter(Boolean);
    assert.equal(calls.length, 2, `期望通过默认 PATH 调用 blender 2 次（blender 与 auto），实际 ${calls.length}`);
    assert.ok(calls.every((line) => line.includes('--factory-startup') && line.includes('-P')));
  } finally {
    restoreEnv();
  }
});
