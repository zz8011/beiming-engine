// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
// 薄兼容重导出层：核心实现已迁至 core/media/color/view-chain.mjs，此处绑定历史清单、bake_agx.py 与 CompError。

import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  chainFilter as coreChainFilter,
  deriveViewChain as coreDeriveViewChain,
  ensureViewChain as coreEnsureViewChain,
  ffmpegPixels as coreFfmpegPixels,
  opsFilter as coreOpsFilter,
  readChainLock as coreReadChainLock,
  verifyViewChain as coreVerifyViewChain,
} from '../../../core/media/color/view-chain.mjs';
import { CompError, bad, runTool, tools } from '../tool.mjs';

export { lfBytes, opsJson, publishViewChainDir } from '../../../core/media/color/view-chain.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const BAKE_SCRIPT = join(HERE, 'bake_agx.py');
export const CHAIN_LOCK = join(HERE, 'view-chain-lock.json');

export const readChainLock = (lockPath = CHAIN_LOCK) => coreReadChainLock(lockPath);

export const deriveViewChain = (opts = {}) => coreDeriveViewChain({ scriptPath: BAKE_SCRIPT, ...opts });

export const verifyViewChain = (dir, lock = readChainLock()) => coreVerifyViewChain(dir, lock);

export const ensureViewChain = (opts = {}) => coreEnsureViewChain({
  lock: readChainLock(),
  scriptPath: BAKE_SCRIPT,
  ...opts,
});

export const opsFilter = (ops) => coreOpsFilter(ops, bad);

export const chainFilter = (spec) => coreChainFilter(spec, { ErrorCtor: CompError });

export const ffmpegPixels = (pixels, graph, workDir) => coreFfmpegPixels(pixels, graph, workDir, {
  ErrorCtor: CompError,
  runTool,
  ffmpegBin: tools().ffmpeg,
});
