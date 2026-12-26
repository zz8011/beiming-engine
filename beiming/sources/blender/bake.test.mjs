// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFile, link, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import process from 'node:process';
import test from 'node:test';
import { WINDOWS_TRANSIENT_FS_CODES, fsRetryRm } from '../../../core/foundation/atomic-fs.mjs';
import * as coreBake from '../../../core/backends/blender/bake.mjs';
import * as cardBake from '../../cards/assembly/dsl/bake.mjs';

const { bakeAssembly, evaluate, loadBakedAssembly } = coreBake;

function fixturePython() {
  const candidates = [process.env.BEIMING_PYTHON, process.env.BEIMING_PY, process.env.PYTHON, process.platform === 'win32' ? 'python' : 'python3'];
  for (const bin of new Set(candidates.filter(Boolean))) {
    const probe = spawnSync(bin, ['-c', 'import sys; print(sys.executable)'], { encoding: 'utf8' });
    if (probe.status === 0 && probe.stdout.trim()) return probe.stdout.trim();
  }
  assert.fail('应能从配置或 PATH 解析到 Python 解释器');
}

/** POSIX 单引号精确转义：把路径安全嵌入 `/bin/sh` 脚本，`$`、反引号、空格、引号都不会被展开或拆分。 */
const shSingleQuote = (s) => "'" + s.replace(/'/g, "'\\''") + "'";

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

/** 统一委托 core/foundation/atomic-fs.mjs 的 fsRetryRm：仅 Windows 且命中 EBUSY/EPERM/EACCES/ENOTEMPTY 时有限退避重试，POSIX 零重试 fail-closed。 */
const RM_RETRY_CODES = new Set([...WINDOWS_TRANSIENT_FS_CODES, 'ENOTEMPTY']);
function rmWithRetry(target, { recursive = true, force = true, maxRetries = 10, retryDelay = 50, rmImpl = rm, platform = process.platform, sleepFn } = {}) {
  return fsRetryRm(target, {
    recursive,
    force,
    maxRetries,
    baseDelayMs: retryDelay,
    maxDelayMs: Math.max(retryDelay, 200),
    rmFn: rmImpl,
    platform,
    retryCodes: RM_RETRY_CODES,
    ...(sleepFn ? { sleepFn } : {}),
  });
}

test('assembly.dsl 卡入口与 core/backends/blender/bake.mjs 指向同一实现', () => {
  assert.equal(evaluate, bakeAssembly);
  assert.equal(cardBake.bakeAssembly, bakeAssembly);
  assert.equal(cardBake.evaluate, bakeAssembly);
  assert.equal(cardBake.loadBakedAssembly, loadBakedAssembly);
});

test('bakeAssembly 与 loadBakedAssembly 支持离线 Python 求解并原子落盘', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'core-bake-'));
  t.after(() => rmWithRetry(dir));
  const outPath = join(dir, 'asm.baked.json');
  const baked = await bakeAssembly({ recipe: sampleRecipe, meshes: sampleMeshes, outPath, engine: 'python', pythonBin: fixturePython() });
  assert.equal(baked.format, 'asm-baked/0.1');
  assert.equal(baked.parts.pad.touched, true);
  assert.equal(baked.parts.pad.parent, 'floor');
  assert.deepEqual(baked.parts.pad.matrix4x4.slice(0, 3).map((r) => r[3]), [0, -0.125, 0]);
  assert.deepEqual(await loadBakedAssembly(outPath), baked);
  assert.deepEqual(JSON.parse(await readFile(outPath, 'utf8')), baked);
});

test('bakeAssembly 参数校验与显式 env 注入在无效 Blender 路径下准确回退或报错', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'core-bake-err-'));
  t.after(() => rmWithRetry(dir));
  await assert.rejects(() => bakeAssembly({ recipe: sampleRecipe, meshes: sampleMeshes, engine: 'invalid' }), TypeError);
  await assert.rejects(() => bakeAssembly({ recipe: null, meshes: sampleMeshes, engine: 'python' }), TypeError);

  // 隔离的 PATH：令 auto 回退在「显式 env 注入、无宿主 PATH 泄漏」下确定命中平台默认名。不再直接用
  // fixturePython 所在目录当 PATH——自定义解释器目录未必带默认命令名，会随宿主 PATH 差异抖动。
  const pyAbs = fixturePython();
  const binDir = join(dir, 'bin');
  await mkdir(binDir, { recursive: true });
  let fallbackPath;
  if (process.platform === 'win32') {
    // Windows 标准 CPython（含 actions/setup-python）的 python.exe 依赖同目录 python3xx.dll、pyvenv.cfg 与
    // stdlib；单独把 python.exe 复制/链接到隔离目录会找不到运行时依赖而启动失败。
    const pyDir = dirname(pyAbs);
    const hasDefault = await stat(join(pyDir, 'python.exe')).then(() => true, () => false);
    if (hasDefault) {
      // 目录里已有默认名 python.exe：直接用该目录作 PATH，完整保留 DLL/stdlib/vcruntime。
      fallbackPath = pyDir;
    } else {
      // 自定义命名解释器目录（无默认名 python.exe，正是 EXP-PR165-P2-3 要覆盖的场景）：落 binDir/python.exe，
      // 复制同目录 *.dll、写 pyvenv.cfg(home=pyDir)，并把 pyDir 拼在 binDir 之后——该目录没有 python.exe，
      // 故仍命中 binDir/python.exe，同时 DLL 搜索链与 home 都能找到全部运行时依赖。
      const exe = join(binDir, 'python.exe');
      await link(pyAbs, exe).catch(() => copyFile(pyAbs, exe));
      for (const name of await readdir(pyDir)) {
        if (/\.dll$/i.test(name)) await copyFile(join(pyDir, name), join(binDir, name)).catch(() => {});
      }
      await writeFile(join(binDir, 'pyvenv.cfg'), `home = ${pyDir}\n`, 'utf8');
      fallbackPath = `${binDir};${pyDir}`;
    }
  } else {
    await writeFile(join(binDir, 'python3'), `#!/bin/sh\nexec ${shSingleQuote(pyAbs)} "$@"\n`, { mode: 0o700 });
    fallbackPath = binDir;
  }
  const missing = join(dir, 'missing-blender');
  const injectedEnv = { PATH: fallbackPath, BLENDER_BIN: missing, BEIMING_BLENDER: missing };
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
  t.after(() => rmWithRetry(dir));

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
      await rmWithRetry(fakeExe, { recursive: false, force: false });
      await assert.rejects(
        () => bakeAssembly({ recipe: sampleRecipe, meshes: sampleMeshes, engine: 'blender' }),
        /Blender not found/,
      );
    } finally {
      restoreEnv();
    }
    return;
  }

  const pyAbs = fixturePython();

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

const HOST_KEYS_LOWER = new Set([
  'beiming_r3d_bin',
  'beiming_python',
  'beiming_py',
  'python',
  'blender_bin',
  'beiming_blender',
  'path',
]);
const isHostKey = (key) => HOST_KEYS_LOWER.has(key.toLowerCase());

/** 进程内改写宿主环境里与本组用例相关的键：fn 执行期间只留 overrides（宿主预设的显式路径不漏进来），fn 结束后原样恢复。 */
async function withHostEnv(overrides, fn) {
  const overrideLower = new Set(Object.keys(overrides).map((key) => key.toLowerCase()));
  const managed = (key) => isHostKey(key) || overrideLower.has(key.toLowerCase());
  const saved = Object.fromEntries(Object.entries(process.env).filter(([key]) => managed(key)));
  const clear = () => {
    for (const key of Object.keys(process.env)) if (managed(key)) delete process.env[key];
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
    await withHostEnv({ BEIMING_R3D_BIN: '/nonexistent/r3d', [key]: failing }, async () => {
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
  const pyAbs = fixturePython();
  const dir = await mkdtemp(join(tmpdir(), 'core-bake-unknown-'));
  t.after(() => rmWithRetry(dir));
  const baked = await withHostEnv({ PATH: dir, BEIMING_R3D_BIN: '/nonexistent/r3d', BEIMING_PYTHON: pyAbs }, () =>
    bakeAssembly({ recipe: sampleRecipe, meshes: sampleMeshes, engine: 'python' }));
  assert.deepEqual(baked.parts.pad.matrix4x4.slice(0, 3).map((r) => r[3]), [0, -0.125, 0]);
});

test('P1-1B：未设显式路径时，共存未登记变量下仍保留 PATH 发现 Blender', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'core-bake-unknown-path-'));
  t.after(() => rmWithRetry(dir));
  // PATH 上放一个必然失败且带明确运行证据的假 Blender，确保目标可执行文件真实启动而非吞掉 ENOENT。
  const fake = join(dir, process.platform === 'win32' ? 'blender.exe' : 'blender');
  const markerFile = join(dir, 'path-blender.marker');
  const markerToken = 'PATH_BLENDER_INVOKED';
  if (process.platform === 'win32') {
    // Windows 上放真实 PE：node.exe 不认 -b，实际启动后会以非零数字退出码退出并输出 bad option: -b。
    await link(process.execPath, fake).catch(() => copyFile(process.execPath, fake));
  } else {
    await writeFile(
      fake,
      `#!/bin/sh\nprintf '%s' ${JSON.stringify(markerToken)} > ${JSON.stringify(markerFile)}\nprintf '%s\\n' ${JSON.stringify(markerToken)} >&2\nexit 42\n`,
      { mode: 0o700 },
    );
  }
  // macOS 上 findBlender 先看 /Applications/Blender.app：本用例只验证 PATH 发现，将平台按 linux 处理。
  const prevPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
  if (process.platform === 'darwin') Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
  try {
    await withHostEnv({ PATH: dir, BEIMING_R3D_BIN: '/nonexistent/r3d' }, async () => {
      await assert.rejects(
        () => bakeAssembly({ recipe: sampleRecipe, meshes: sampleMeshes, engine: 'blender' }),
        (error) => {
          assert.match(error.message, /Assembly bake failed/);
          assert.equal(typeof error.cause?.code, 'number', `必须真实启动假 Blender 并返回数字退出码，实得 ${String(error.cause?.code)}`);
          assert.notEqual(error.cause.code, 0);
          if (process.platform === 'win32') {
            assert.match(error.message, /bad option:\s*-b/i);
            const cmd = String(error.cause?.cmd ?? '');
            assert.ok(cmd.startsWith(`${fake} -b --factory-startup --disable-autoexec `), `被调用的应是 PATH 上的 ${fake}，实得 ${cmd}`);
          } else {
            assert.equal(error.cause.code, 42);
            assert.match(error.message, new RegExp(markerToken));
          }
          return true;
        },
      );
      if (process.platform !== 'win32') {
        assert.equal((await readFile(markerFile, 'utf8')).trim(), markerToken);
      }
    });
  } finally {
    if (prevPlatform) Object.defineProperty(process, 'platform', prevPlatform);
  }
});

test('withHostEnv 大小写无关清理宿主环境变量并在退出后原样恢复', async () => {
  const prev = process.env.FAKE_BLENDER_MARKER_VAR;
  const saved = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => ['blender_bin', 'beiming_blender'].includes(k.toLowerCase())),
  );
  const clearTargetKeys = () => {
    for (const k of Object.keys(process.env)) {
      if (['blender_bin', 'beiming_blender'].includes(k.toLowerCase())) delete process.env[k];
    }
  };
  try {
    clearTargetKeys();
    process.env.BLENDER_BIN = '/preset/host/blender';
    await withHostEnv({ FAKE_BLENDER_MARKER_VAR: '/override/marker' }, async () => {
      for (const key of Object.keys(process.env)) {
        assert.notEqual(key.toLowerCase(), 'blender_bin', `隔离期内不应残留 ${key}`);
      }
      assert.equal(process.env.FAKE_BLENDER_MARKER_VAR, '/override/marker');
    });
    assert.equal(process.env.FAKE_BLENDER_MARKER_VAR, prev);
    assert.equal(process.env.BLENDER_BIN, '/preset/host/blender');

    clearTargetKeys();
    process.env.FAKE_BLENDER_MARKER_VAR = '/preset/marker';
    process.env.Blender_Bin = '/preset/mixed/blender';
    process.env.Beiming_Blender = '/preset/mixed/beiming-blender';
    await withHostEnv({ FAKE_BLENDER_MARKER_VAR: '/override/marker' }, async () => {
      for (const key of Object.keys(process.env)) {
        const lower = key.toLowerCase();
        assert.notEqual(lower, 'blender_bin', `隔离期内不应残留 ${key}`);
        assert.notEqual(lower, 'beiming_blender', `隔离期内不应残留 ${key}`);
      }
    });
    assert.equal(process.env.FAKE_BLENDER_MARKER_VAR, '/preset/marker');
    assert.equal(process.env.Blender_Bin, '/preset/mixed/blender');
    assert.equal(process.env.Beiming_Blender, '/preset/mixed/beiming-blender');
  } finally {
    if (prev === undefined) delete process.env.FAKE_BLENDER_MARKER_VAR;
    else process.env.FAKE_BLENDER_MARKER_VAR = prev;
    clearTargetKeys();
    for (const [key, value] of Object.entries(saved)) process.env[key] = value;
  }
});

test('省略 env 时保留宿主运行期变量并注入 PYTHONIOENCODING=utf-8 与 PYTHONDONTWRITEBYTECODE=1，且预置 BLENDER_BIN 下隔离稳定', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'core-bake-default-env-'));
  t.after(() => rmWithRetry(dir));
  const pyAbs = fixturePython();

  const savedBlenderBins = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => k.toLowerCase() === 'blender_bin'),
  );
  const clearBlenderBins = () => {
    for (const k of Object.keys(process.env)) {
      if (k.toLowerCase() === 'blender_bin') delete process.env[k];
    }
  };
  const prevPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
  clearBlenderBins();
  process.env.BLENDER_BIN = pyAbs;
  try {
    const envDump = join(dir, 'child-env.json');
    const shim = join(dir, 'env-shim.cjs');
    await writeFile(shim, `
      const keys = ['PYTHONIOENCODING', 'PYTHONDONTWRITEBYTECODE', 'FAKE_HOST_RUNTIME_VAR', 'LD_LIBRARY_PATH', 'FAKE_EXPLICIT_ONLY', 'BLENDER_BIN'];
      require('node:fs').writeFileSync(${JSON.stringify(envDump)}, JSON.stringify(Object.fromEntries(keys.map(k => [k, process.env[k] ?? null]))));
      const args = process.argv.slice(2);
      const driver = args[args.indexOf('-P') + 1];
      require('node:child_process').execFileSync(${JSON.stringify(pyAbs)}, ['-B', driver, ...args.slice(args.indexOf('--') + 1)], { stdio: 'inherit' });
    `);
    if (process.platform === 'win32') {
      // execFile 直接启动 PE，入口把 Blender 参数原样转交给采样脚本。
      await writeFile(join(dir, 'launcher.cs'), `
        using System.Diagnostics;
        class Launcher {
          static int Main(string[] args) {
            var argv = new System.Collections.Generic.List<string>(args);
            argv.Insert(0, ${JSON.stringify(shim)});
            var start = new ProcessStartInfo(${JSON.stringify(process.execPath)}, string.Join(" ", argv.ConvertAll(a => (char)34 + a + (char)34)));
            start.UseShellExecute = false;
            using (var child = Process.Start(start)) { child.WaitForExit(); return child.ExitCode; }
          }
        }`);
      execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
        "Add-Type -Path ./launcher.cs -OutputAssembly ./blender.exe -OutputType ConsoleApplication -ErrorAction Stop"], { cwd: dir });
    } else {
      const quote = (arg) => "'" + arg.replaceAll("'", "'\\''") + "'";
      await writeFile(join(dir, 'blender'), `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(shim)} "$@"\n`, { mode: 0o700 });
    }

    if (process.platform === 'darwin') Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    const inheritedLd = [process.env.LD_LIBRARY_PATH, join(dir, 'fake-lib')].filter(Boolean).join(':');
    await withHostEnv({ PATH: dir, FAKE_HOST_RUNTIME_VAR: 'keep-host-env', LD_LIBRARY_PATH: inheritedLd }, async () => {
      const baked = await bakeAssembly({ recipe: sampleRecipe, meshes: sampleMeshes, engine: 'blender' });
      assert.deepEqual(baked.parts.pad.matrix4x4.slice(0, 3).map((r) => r[3]), [0, -0.125, 0]);
    });
    const seenDefault = JSON.parse(await readFile(envDump, 'utf8'));
    assert.equal(seenDefault.BLENDER_BIN, null);
    assert.equal(seenDefault.PYTHONIOENCODING, 'utf-8');
    assert.equal(seenDefault.PYTHONDONTWRITEBYTECODE, '1');
    assert.equal(seenDefault.FAKE_HOST_RUNTIME_VAR, 'keep-host-env');
    assert.equal(seenDefault.LD_LIBRARY_PATH, inheritedLd);

    await withHostEnv({ PATH: dir, FAKE_HOST_RUNTIME_VAR: 'must-not-leak' }, async () => {
      const baked = await bakeAssembly({
        recipe: sampleRecipe,
        meshes: sampleMeshes,
        engine: 'blender',
        env: { PATH: dir, FAKE_EXPLICIT_ONLY: 'explicit-value' },
      });
      assert.deepEqual(baked.parts.pad.matrix4x4.slice(0, 3).map((r) => r[3]), [0, -0.125, 0]);
    });
    const seenExplicit = JSON.parse(await readFile(envDump, 'utf8'));
    assert.equal(seenExplicit.PYTHONIOENCODING, 'utf-8');
    assert.equal(seenExplicit.PYTHONDONTWRITEBYTECODE, '1');
    assert.equal(seenExplicit.FAKE_EXPLICIT_ONLY, 'explicit-value');
    assert.equal(seenExplicit.FAKE_HOST_RUNTIME_VAR, null);
  } finally {
    if (prevPlatform) Object.defineProperty(process, 'platform', prevPlatform);
    clearBlenderBins();
    for (const [key, value] of Object.entries(savedBlenderBins)) process.env[key] = value;
  }
});

test('省略 env 时在 POSIX 宿主上共存 PYTHON 与小写 python 及 pythonioencoding，子进程不误删小写宿主变量', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'core-bake-posix-case-'));
  t.after(() => rmWithRetry(dir));
  const pyAbs = fixturePython();

  if (process.platform === 'win32') {
    const baked = await withHostEnv({ BEIMING_PYTHON: pyAbs }, () =>
      bakeAssembly({ recipe: sampleRecipe, meshes: sampleMeshes, engine: 'python' }));
    assert.deepEqual(baked.parts.pad.matrix4x4.slice(0, 3).map((r) => r[3]), [0, -0.125, 0]);
    return;
  }

  const envDump = join(dir, 'posix-case-env.json');
  const shimPy = join(dir, 'posix-case-shim.py');
  const fakeBlender = join(dir, 'blender');
  await writeFile(shimPy, `
import json, os, subprocess, sys
with open(${JSON.stringify(envDump)}, 'w', encoding='utf-8') as f:
    json.dump({
        'PYTHON': os.environ.get('PYTHON'),
        'python': os.environ.get('python'),
        'PYTHONIOENCODING': os.environ.get('PYTHONIOENCODING'),
        'pythonioencoding': os.environ.get('pythonioencoding'),
        'PYTHONDONTWRITEBYTECODE': os.environ.get('PYTHONDONTWRITEBYTECODE'),
    }, f)
args = sys.argv[1:]
driver = args[args.index('-P') + 1]
rest = args[args.index('--') + 1:]
sys.exit(subprocess.call([${JSON.stringify(pyAbs)}, '-B', driver, *rest]))
`, 'utf8');
  await writeFile(fakeBlender, `#!/bin/sh\nexec ${JSON.stringify(pyAbs)} ${JSON.stringify(shimPy)} "$@"\n`, { mode: 0o700 });

  const prevPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
  if (process.platform === 'darwin') Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
  try {
    await withHostEnv(
      { PATH: dir, PYTHON: pyAbs, python: 'keep-lower-python', pythonioencoding: 'keep-lower-encoding' },
      async () => {
        const baked = await bakeAssembly({ recipe: sampleRecipe, meshes: sampleMeshes, engine: 'blender' });
        assert.deepEqual(baked.parts.pad.matrix4x4.slice(0, 3).map((r) => r[3]), [0, -0.125, 0]);
      },
    );
    const seen = JSON.parse(await readFile(envDump, 'utf8'));
    assert.equal(seen.PYTHON, pyAbs);
    assert.equal(seen.python, 'keep-lower-python');
    assert.equal(seen.PYTHONIOENCODING, 'utf-8');
    assert.equal(seen.pythonioencoding, 'keep-lower-encoding');
    assert.equal(seen.PYTHONDONTWRITEBYTECODE, '1');
  } finally {
    if (prevPlatform) Object.defineProperty(process, 'platform', prevPlatform);
  }
});

test('rmWithRetry 仅在 Windows 瞬态 EBUSY/EPERM/EACCES/ENOTEMPTY 时有限退避重试，POSIX 零重试且不吞真实错误', async (t) => {
  const makeErr = (code, message = `${code}: simulated unlink failure`) =>
    Object.assign(new Error(message), { code, errno: code === 'EBUSY' ? -4082 : -1, syscall: 'unlink' });
  const transientCases = [
    { code: 'EBUSY', failTimes: 2, recursive: true, force: true },
    { code: 'EBUSY', failTimes: 1, recursive: false, force: false },
    { code: 'EPERM', failTimes: 1, recursive: true, force: true },
    { code: 'EACCES', failTimes: 1, recursive: true, force: true },
    { code: 'ENOTEMPTY', failTimes: 2, recursive: true, force: true },
  ];
  const fatalCodes = ['ENOENT', 'EINVAL', 'EROFS'];
  const noopSleep = async () => {};
  assert.ok(transientCases.length > 0 && fatalCodes.length > 0, '样本数为 0 时判失败');

  // 证明旧逻辑（maxRetries=0 单次 rm）在 win32 EBUSY 下必挂
  let oldCalls = 0;
  const oldRm = async () => { oldCalls += 1; if (oldCalls === 1) throw makeErr('EBUSY'); };
  await assert.rejects(() => rmWithRetry('fake/blender.exe', { platform: 'win32', maxRetries: 0, retryDelay: 1, rmImpl: oldRm, sleepFn: noopSleep }), { code: 'EBUSY' });
  assert.equal(oldCalls, 1);

  for (const c of transientCases) {
    let calls = 0;
    const seenOpts = [];
    const flakyRm = async (_target, opts) => {
      calls += 1;
      seenOpts.push(opts);
      if (calls <= c.failTimes) throw makeErr(c.code);
    };
    await rmWithRetry('fake/blender.exe', { platform: 'win32', recursive: c.recursive, force: c.force, maxRetries: 3, retryDelay: 1, rmImpl: flakyRm, sleepFn: noopSleep });
    assert.equal(calls, c.failTimes + 1, `win32 ${c.code} 应重试至第 ${c.failTimes + 1} 次成功`);
    assert.ok(seenOpts.every((o) => o.recursive === c.recursive && o.force === c.force));
  }

  // PR331-P2-1：POSIX 遇 EBUSY/EPERM/EACCES/ENOTEMPTY 严格零重试立即抛出
  for (const platform of ['linux', 'darwin']) {
    for (const code of ['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY']) {
      let calls = 0, sleeps = 0;
      await assert.rejects(
        () => rmWithRetry('fake/posix', { platform, maxRetries: 3, retryDelay: 1, rmImpl: async () => { calls += 1; throw makeErr(code); }, sleepFn: async () => { sleeps += 1; } }),
        { code },
      );
      assert.equal(calls, 1, `${platform} ${code} 必须零重试`);
      assert.equal(sleeps, 0, `${platform} ${code} 不得退避等待`);
    }
  }

  for (const code of fatalCodes) {
    let calls = 0;
    const fatalRm = async () => { calls += 1; throw makeErr(code); };
    await assert.rejects(() => rmWithRetry('fake/blender.exe', { platform: 'win32', maxRetries: 3, retryDelay: 1, rmImpl: fatalRm, sleepFn: noopSleep }), { code });
    assert.equal(calls, 1, `非瞬态错误 ${code} 必须首错即抛、零重试`);
  }

  let exhaustedCalls = 0;
  const alwaysBusy = async () => { exhaustedCalls += 1; throw makeErr('EBUSY'); };
  await assert.rejects(() => rmWithRetry('fake/blender.exe', { platform: 'win32', maxRetries: 2, retryDelay: 1, rmImpl: alwaysBusy, sleepFn: noopSleep }), { code: 'EBUSY' });
  assert.equal(exhaustedCalls, 3, '瞬态 EBUSY 耗尽重试后必须原样抛出');

  t.diagnostic(`rmWithRetry 样本：win32 瞬态恢复 ${transientCases.length} 例 + POSIX 零重试 8 例 + 非瞬态必红 ${fatalCodes.length} 例 + 旧逻辑必挂 1 例 + 重试耗尽 1 例`);
});
