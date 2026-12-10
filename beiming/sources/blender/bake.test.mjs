// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFile, link, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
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

const HOST_KEYS = ['BEIMING_RAEA_BIN', 'BEIMING_PYTHON', 'BLENDER_BIN', 'BEIMING_BLENDER'];
const isHostKey = (key) => HOST_KEYS.includes(key) || key.toLowerCase() === 'path';

/** 进程内改写宿主环境里与本组用例相关的键：fn 执行期间只留 overrides（宿主预设的显式路径不漏进来），fn 结束后原样恢复。 */
async function withHostEnv(overrides, fn) {
  const saved = Object.fromEntries(Object.entries(process.env).filter(([key]) => isHostKey(key)));
  const clear = () => {
    for (const key of Object.keys(process.env)) if (isHostKey(key)) delete process.env[key];
  };
  clear();
  try {
    for (const [key, value] of Object.entries(overrides)) process.env[key] = value;
    return await fn();
  } finally {
    clear();
    for (const [key, value] of Object.entries(saved)) process.env[key] = value;
  }
}

test('P1-1B：宿主机有未登记的 BEIMING_* 变量时，显式 BEIMING_PYTHON / BLENDER_BIN / BEIMING_BLENDER 不被清空', async (t) => {
  // 可控失败命令用 node 自身：它不认 -B / -b，只要被调用就必定失败，cause.cmd 里留下的是它的路径。
  const failing = process.execPath;
  const cases = [['BEIMING_PYTHON', 'python'], ['BLENDER_BIN', 'blender'], ['BEIMING_BLENDER', 'blender'], ['BEIMING_BLENDER', 'auto']];
  assert.ok(cases.length > 0, '样本数为 0 时判失败');
  for (const [key, engine] of cases) {
    await withHostEnv({ BEIMING_RAEA_BIN: '/nonexistent/raea', [key]: failing }, async () => {
      await assert.rejects(
        () => bakeAssembly({ recipe: sampleRecipe, meshes: sampleMeshes, engine }),
        (error) => {
          assert.match(error.message, /Assembly bake failed/, `${key} + ${engine}`);
          assert.ok(String(error.cause?.cmd).startsWith(`${failing} `), `${key} + ${engine}：被调用的必须是显式配置的 ${failing}，实得 ${error.cause?.cmd}`);
          return true;
        },
      );
    });
  }
  t.diagnostic(`P1-1B 显式可执行文件样本：${cases.length} 例全部调用显式配置并失败，0 例静默回退`);
});

test('P1-1B：PATH 上没有 Python 时，共存未登记变量下显式 BEIMING_PYTHON 仍能完成烘焙', async (t) => {
  // 与实现的默认选取顺序一致：Windows runner 上通常只有 python，没有 python3。
  const pyCmd = process.env.BEIMING_PYTHON || process.env.BEIMING_PY || process.env.PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
  const pyAbs = spawnSync(pyCmd, ['-c', 'import sys; print(sys.executable)'], { encoding: 'utf8' }).stdout.trim();
  assert.ok(pyAbs, '应解析到 Python 可执行文件路径');
  const dir = await mkdtemp(join(tmpdir(), 'core-bake-unknown-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const baked = await withHostEnv({ PATH: dir, BEIMING_RAEA_BIN: '/nonexistent/raea', BEIMING_PYTHON: pyAbs }, () =>
    bakeAssembly({ recipe: sampleRecipe, meshes: sampleMeshes, engine: 'python' }));
  assert.deepEqual(baked.parts.pad.matrix4x4.slice(0, 3).map((r) => r[3]), [0, -0.125, 0]);
});

test('P1-1B：未设显式路径时，共存未登记变量下仍保留 PATH 发现 Blender', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'core-bake-unknown-path-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  // PATH 上放一个必然失败的假 Blender：报 Assembly bake failed（找到并调用了）才算保留了 PATH 发现。
  const fake = join(dir, process.platform === 'win32' ? 'blender.exe' : 'blender');
  if (process.platform === 'win32') {
    // Windows 上要放真的 PE：node.exe 不认 -b，被调用就必定非零退出并带 cause.cmd；非 PE 文件在 spawn 阶段就失败、不带 cmd。
    await link(process.execPath, fake).catch(() => copyFile(process.execPath, fake));
  } else {
    await writeFile(fake, '#!/bin/sh\nexit 3\n', { mode: 0o700 });
  }
  // macOS 上 findBlender 先看 /Applications/Blender.app：本用例只验证 PATH 发现，与上一条用例一样把平台按 linux 处理。
  const prevPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
  if (process.platform === 'darwin') Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
  try {
    await withHostEnv({ PATH: dir, BEIMING_RAEA_BIN: '/nonexistent/raea' }, async () => {
      await assert.rejects(
        () => bakeAssembly({ recipe: sampleRecipe, meshes: sampleMeshes, engine: 'blender' }),
        (error) => {
          assert.match(error.message, /Assembly bake failed/);
          const invoked = String(error.cause?.cmd ?? error.cause?.path ?? '');
          assert.ok(invoked === fake || invoked.startsWith(`${fake} `) || invoked.startsWith(`"${fake}" `),
            `被调用的应是 PATH 上的 ${fake}，实得 ${invoked}`);
          return true;
        },
      );
    });
  } finally {
    if (prevPlatform) Object.defineProperty(process, 'platform', prevPlatform);
  }
});
