// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
// 薄兼容重导出层：核心实现已迁至 core/media/color/{agx,bake-agx}.mjs，此处绑定历史 bake_agx.py 路径。

import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  agxChain as coreAgxChain,
  bakeAgxLut as coreBakeAgxLut,
  runBlenderJob as coreRunBlenderJob,
} from '../../../core/media/color/bake-agx.mjs';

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
  parseCube,
  shaperDecode,
  shaperEncode,
  srgbDecode,
  srgbEncode,
  srgbToLinearChannel,
} from '../../../core/media/color/bake-agx.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const BAKE_SCRIPT = join(HERE, 'bake_agx.py');

export function runBlenderJob(blenderBin, job, limitMs = 120000, opts = {}) {
  return coreRunBlenderJob(blenderBin, job, limitMs, { scriptPath: BAKE_SCRIPT, ...opts });
}

export function bakeAgxLut(opts = {}) {
  return coreBakeAgxLut({ scriptPath: BAKE_SCRIPT, ...opts });
}

export function agxChain(opts = {}) {
  return coreAgxChain({ scriptPath: BAKE_SCRIPT, ...opts });
}
