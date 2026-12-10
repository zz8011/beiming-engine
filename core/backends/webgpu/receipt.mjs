// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
// 做法参考 pascalorg/editor@470a4857:packages/viewer/src/lib/{perf-actions.ts:33-71,gpu-pass-timing.ts:19-107}

// 无头逐 Pass 计时回执（shot-render-receipt/1.0）：
// 桥接 GPU 时间戳 spansFrom 口径（单调钳位倒退时间戳），结构化落盘至 jobs/<jobId>/receipts.jsonl。

import { createHash } from 'node:crypto';
import { appendFile, mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

export const SHOT_RENDER_RECEIPT_FORMAT = 'shot-render-receipt/1.0';

/** 仅登记经 createShotRenderReceipt 产出的冻结回执，防止外部对象仅凭 format 字段绕过 schema 校验。 */
const RECEIPT_REGISTRY = new WeakSet();

/** 与 engine/offscreen/gputimer.mjs 同口径：将 BigInt 纳秒时间戳序列折算为各段毫秒数并钳位倒退时间戳。 */
export function spansFrom(labels, ticks) {
  if (!Array.isArray(labels) || !Array.isArray(ticks) || labels.length !== ticks.length) {
    throw new RangeError(`标记 ${labels?.length} 个、时间戳 ${ticks?.length} 个，对不上`);
  }
  if (labels.at(-1) !== null) throw new Error('最后一个标记必须是 end() 写入的 null');
  const byLabel = new Map();
  let clamped = 0;
  for (let i = 0; i < labels.length - 1; i++) {
    let ns = BigInt(ticks[i + 1]) - BigInt(ticks[i]);
    if (ns < 0n) {
      ns = 0n;
      clamped++;
    }
    byLabel.set(labels[i], (byLabel.get(labels[i]) ?? 0) + Number(ns) / 1e6);
  }
  const spans = [...byLabel].map(([label, ms]) => ({ label, ms }));
  return { spans, totalMs: spans.reduce((acc, s) => acc + s.ms, 0), clamped };
}

function nonNegMs(value) {
  return Number.isFinite(value) && value >= 0 ? value : 0;
}

function nonNegInt(value) {
  return Number.isInteger(value) && value >= 0 ? value : 0;
}

/** 将 GPU timer 的 spans 归类映射到标准 5 桶 gpuPassesMs（geometry / bvhTrace / shading / inkOutline / postGrade）。 */
export function mapGpuSpansToPasses(gpuTiming) {
  const passes = {
    geometry: 0,
    bvhTrace: 0,
    shading: 0,
    inkOutline: 0,
    postGrade: 0,
  };
  const spans = Array.isArray(gpuTiming?.spans) ? gpuTiming.spans : [];
  for (const span of spans) {
    const label = String(span?.label ?? '');
    const ms = nonNegMs(span?.ms);
    if (label === 'scene' || label === 'geometry' || label.startsWith('geom:')) {
      passes.geometry += ms;
    } else if (label === 'bvhTrace' || label.startsWith('bvh') || label.startsWith('trace')) {
      passes.bvhTrace += ms;
    } else if (label === 'shading' || label.startsWith('shade')) {
      passes.shading += ms;
    } else if (label === 'inkOutline' || label.startsWith('ink')) {
      passes.inkOutline += ms;
    } else {
      passes.postGrade += ms;
    }
  }
  return Object.freeze(passes);
}

function computeFrameDigest(pixels, frameSha256) {
  if (frameSha256 !== undefined && frameSha256 !== null) {
    if (typeof frameSha256 !== 'string') throw new TypeError('frameSha256 必须是十六进制字符串');
    const hex = frameSha256.startsWith('sha256:') ? frameSha256.slice(7) : frameSha256;
    if (hex.length !== 64 || /[^0-9a-f]/i.test(hex)) throw new TypeError('frameSha256 必须包含 64 位十六进制摘要');
    return `sha256:${hex.toLowerCase()}`;
  }
  if (ArrayBuffer.isView(pixels)) {
    const view = new Uint8Array(pixels.buffer, pixels.byteOffset, pixels.byteLength);
    return `sha256:${createHash('sha256').update(view).digest('hex')}`;
  }
  return null;
}

/**
 * 构造并冻结标准 shot-render-receipt/1.0 回执对象。
 * 支持直接传入 gpuTiming（来自 engine/offscreen/gputimer.mjs 的 timer.read() / spansFrom()）或显式 gpuPassesMs。
 */
export function createShotRenderReceipt(input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new TypeError('createShotRenderReceipt 需要普通对象入参');
  }
  const {
    jobId,
    shotId,
    frame,
    backendId = 'beiming-webgpu',
    tier = 'final',
    timingMs = {},
    gpuTiming = null,
    gpuPassesMs = null,
    gpuCounters = {},
    cache = {},
    determinism = {},
    pixels = null,
    recordedAt = new Date().toISOString(),
  } = input;

  if (typeof jobId !== 'string' || !jobId.trim()) throw new TypeError('receipt.jobId 必须是非空字符串');
  if (typeof shotId !== 'string' || !shotId.trim()) throw new TypeError('receipt.shotId 必须是非空字符串');
  if (!Number.isInteger(frame) || frame < 0) throw new RangeError(`receipt.frame 必须是非负整数，收到 ${frame}`);

  const mappedPasses = gpuPassesMs
    ? Object.freeze({
      geometry: nonNegMs(gpuPassesMs.geometry),
      bvhTrace: nonNegMs(gpuPassesMs.bvhTrace),
      shading: nonNegMs(gpuPassesMs.shading),
      inkOutline: nonNegMs(gpuPassesMs.inkOutline),
      postGrade: nonNegMs(gpuPassesMs.postGrade),
    })
    : mapGpuSpansToPasses(gpuTiming);

  const gpuTotal = timingMs.gpuTotalMs !== undefined
    ? nonNegMs(timingMs.gpuTotalMs)
    : nonNegMs(gpuTiming?.totalMs ?? Object.values(mappedPasses).reduce((a, b) => a + b, 0));

  const timing = Object.freeze({
    queueWaitMs: nonNegMs(timingMs.queueWaitMs),
    assetPrepMs: nonNegMs(timingMs.assetPrepMs),
    shaderCompileMs: nonNegMs(timingMs.shaderCompileMs),
    gpuTotalMs: gpuTotal,
    denoiseMs: nonNegMs(timingMs.denoiseMs),
    readbackEncodeMs: nonNegMs(timingMs.readbackEncodeMs),
    wallTotalMs: nonNegMs(timingMs.wallTotalMs),
  });

  const counters = Object.freeze({
    timestampSource: typeof gpuCounters.timestampSource === 'string'
      ? gpuCounters.timestampSource
      : (gpuTiming ? 'webgpu-timestamp-query' : 'cpu-wall'),
    clampedTimestamps: nonNegInt(gpuCounters.clampedTimestamps ?? gpuTiming?.clamped ?? 0),
    pipelinesCompiled: nonNegInt(gpuCounters.pipelinesCompiled ?? 0),
    bytesUploaded: nonNegInt(gpuCounters.bytesUploaded ?? 0),
    vramPeakMB: nonNegMs(gpuCounters.vramPeakMB ?? 0),
  });

  const cacheInfo = Object.freeze({
    stateKeyHit: Boolean(cache.stateKeyHit),
    shaderBlobCacheHit: Boolean(cache.shaderBlobCacheHit),
    assetCacheHit: Boolean(cache.assetCacheHit),
  });

  const frameSha256 = computeFrameDigest(pixels, determinism.frameSha256);

  const receipt = Object.freeze({
    format: SHOT_RENDER_RECEIPT_FORMAT,
    jobId,
    shotId,
    frame,
    backendId,
    tier,
    recordedAt,
    timingMs: timing,
    gpuPassesMs: mappedPasses,
    gpuCounters: counters,
    cache: cacheInfo,
    determinism: Object.freeze({ frameSha256 }),
  });
  RECEIPT_REGISTRY.add(receipt);
  return receipt;
}

// 同进程串行追加，路径别名指向同一文件时也保持整行与调用顺序。
let pendingAppend = Promise.resolve();

/** 将一条回执以单行 NDJSON 追加落盘到指定路径（如 jobs/<jobId>/receipts.jsonl）。 */
export async function appendShotRenderReceipt(receiptPath, receiptInput) {
  if (typeof receiptPath !== 'string' || !receiptPath.trim() || receiptPath.includes('\0')) {
    throw new TypeError('receiptPath 必须是不含空字节的非空路径');
  }
  const receipt = RECEIPT_REGISTRY.has(receiptInput)
    ? receiptInput
    : createShotRenderReceipt(receiptInput);
  const path = resolve(receiptPath);
  const line = `${JSON.stringify(receipt)}\n`;
  const write = pendingAppend.then(async () => {
    await mkdir(dirname(path), { recursive: true });
    await appendFile(path, line, 'utf8');
  });
  pendingAppend = write.catch(() => {});
  await write;
  return receipt;
}
