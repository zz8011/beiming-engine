// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine

// AgX 查找表烘焙与可选 Blender OCIO 桥接。
// 默认支持纯 JS 解析 AgX-MHC 烘焙（零 Blender 依赖）；显式传入 blenderBin 时可走 Blender OCIO 烘焙与算子链提取。

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readdir, readFile, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  SHAPER,
  bakeAnalyticalAgxLut,
  lfBytes,
  parseCube,
} from './agx.mjs';

export {
  AGX_INSET_MATRIX,
  AGX_LOG_MAX_EV,
  AGX_LOG_MIN_EV,
  AGX_LOOKS,
  AGX_OUTSET_MATRIX,
  SHAPER,
  agxDefaultContrastApprox,
  agxEval,
  agxToneMap,
  applyAgxChain,
  applyShaperAndLut,
  bakeAnalyticalAgxLut,
  displayEncode,
  escapeFilterValue,
  ffmpegFilter,
  generateAgxCubeText,
  lfBytes,
  linearToSrgbChannel,
  lookup,
  opsFilter,
  opsJson,
  parseCube,
  shaperDecode,
  shaperEncode,
  srgbDecode,
  srgbEncode,
  srgbToLinearChannel,
} from './agx.mjs';

const sha256Hex = (bytes) => createHash('sha256').update(bytes).digest('hex');
const bad = (why) => new Error(`AgX 算子链：${why}`);

/** 起一个一次性的后台 Blender 跑外部 bake_agx.py。不出声（-noaudio），不读用户配置（--factory-startup）。 */
export function runBlenderJob(blenderBin, job, limitMs = 120000, { scriptPath } = {}) {
  if (!blenderBin) {
    const e = new Error('没有 Blender：烘 AgX 查找表要用 Blender 自带的色彩配置');
    e.code = 'env.missing-tool';
    throw e;
  }
  if (!Number.isInteger(limitMs) || limitMs < 1 || limitMs > 2147483647) {
    throw new Error('limitMs 必须是 1 到 2147483647 的整数');
  }
  if (typeof scriptPath !== 'string' || !scriptPath) {
    throw new Error('runBlenderJob 需要提供有效的 scriptPath（bake_agx.py 路径）');
  }
  return new Promise((ok, fail) => {
    execFile(
      blenderBin,
      ['-b', '-noaudio', '--factory-startup', '--python-exit-code', '1', '--python', scriptPath, '--', JSON.stringify(job)],
      { maxBuffer: 16 * 1024 * 1024, timeout: limitMs, killSignal: 'SIGKILL' },
      (err, stdout, stderr) => {
        if (!err) return ok();
        if (err.code === 'ENOENT') err.code = 'env.missing-tool';
        if (err.killed) return fail(new Error(`Blender 烘表任务被终止（时限 ${limitMs} 毫秒）`, { cause: err }));
        const diagnostic = `${stdout}\n${stderr}`.trim().split('\n').slice(-6).join(' | ');
        err.message = `Blender 跑 bake_agx.py 失败：${diagnostic || err.message}`;
        fail(err);
      },
    );
  });
}

/**
 * 烘 agx-mhc 三维查找表：gridSize³ 个点，输入是 shaperEncode 之后的 [0, 1]，输出是显示空间的 sRGB 编码值。
 * - analytic === true 或未传 blenderBin（undefined）：走纯 JS 解析 AgX-MHC 烘焙，不依赖 Blender。
 * - 显式传入 blenderBin（含 null）：走 Blender OCIO 烘焙（传 null 时按既有契约报 env.missing-tool）。
 */
export async function bakeAgxLut({
  blenderBin,
  gridSize = 65,
  outPath,
  limitMs,
  analytic = false,
  look = 'mhc',
  shaper = SHAPER,
  scriptPath,
}) {
  if (!Number.isInteger(gridSize) || gridSize < 2) {
    throw new Error(`gridSize 必须是不小于 2 的整数，给的是 ${gridSize}`);
  }
  if (analytic || blenderBin === undefined) {
    return bakeAnalyticalAgxLut({ outPath, gridSize, look, shaper });
  }
  const dir = await mkdtemp(join(dirname(outPath), '.agx-'));
  const staged = join(dir, 'agx.cube');
  try {
    await runBlenderJob(blenderBin, { mode: 'bake', gridSize, outPath: staged, shaper }, limitMs, { scriptPath });
    const hash = createHash('sha256').update(await readFile(staged)).digest('hex');
    await rename(staged, outPath);
    return `sha256:${hash}`;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * 从 Blender 自带的色彩配置取 AgX Medium High Contrast 的算子链（bake_agx.py 的 chain）。
 */
export async function agxChain({ blenderBin, workDir, limitMs, scriptPath }) {
  const out = join(workDir, 'agx-chain.json');
  await runBlenderJob(blenderBin, { mode: 'chain', outPath: out }, limitMs, { scriptPath });
  const desc = JSON.parse(await readFile(out, 'utf8'));
  const cubes = (await readdir(desc.luts)).filter((f) => f.endsWith('.cube')).sort();
  const files = [{ file: 'config.ocio', sha256: `sha256:${sha256Hex(lfBytes(await readFile(desc.config)))}` }];
  const cache = new Map();
  for (const op of desc.ops) {
    if (op.op !== 'lut3d') continue;
    let hit = null;
    for (const f of cubes) {
      if (!cache.has(f)) {
        const bytes = lfBytes(await readFile(join(desc.luts, f)));
        try {
          cache.set(f, { lut: parseCube(bytes.toString('utf8')), sha256: `sha256:${sha256Hex(bytes)}` });
        } catch {
          /* 跳过无法解析为标准 3D .cube 的文件 */
          cache.set(f, null);
        }
      }
      const c = cache.get(f);
      if (!c || c.lut.size !== op.size) continue;
      const at = (i, j, k) => [0, 1, 2].map((ch) => c.lut.data[(i + op.size * (j + op.size * k)) * 3 + ch]);
      if (op.probe.every(([i, j, k, v]) => at(i, j, k).every((x, ch) => Math.abs(x - v[ch]) <= 1e-6))) {
        hit = f;
        break;
      }
    }
    if (!hit) throw bad(`${desc.luts} 里找不到 ${op.size}³、格点对得上的 .cube`);
    op.file = hit;
    op.lut = cache.get(hit).lut;
    if (!files.some((x) => x.file === hit)) files.push({ file: hit, sha256: cache.get(hit).sha256 });
  }
  return {
    blender: desc.blender,
    ocio: desc.ocio,
    display: desc.display,
    view: desc.view,
    look: desc.look,
    luts: desc.luts,
    ops: desc.ops,
    files,
  };
}
