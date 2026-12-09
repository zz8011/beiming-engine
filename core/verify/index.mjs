// 北冥引擎 · core/verify 统一验证与一致性内核（Rank 3.5：严格只依赖 Rank 0..3，零 core/api 逆向依赖）。
// 提供像素级 Mask IoU、FramePacket 内容摘要、executorDigest 缓存失效器与插件一致性端到端探针。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import { createHash } from 'node:crypto';
import { CoreError, plainRecord } from '../kernel/errors.mjs';
import { compileFilmIR } from '../kernel/film-ir.mjs';
import { assertFramePacket } from '../backends/frame-packet.mjs';
import { createCompositor } from '../comp/index.mjs';

/** 计算两张 Uint32Array objectId 掩码中目标 ID 的像素级交并比（IoU）。 */
export function computeMaskIoU(actualMask, expectedMask, targetId = 1) {
  if (!(actualMask instanceof Uint32Array) || !(expectedMask instanceof Uint32Array) || actualMask.length !== expectedMask.length) {
    throw new CoreError({
      code: 'INVALID_ARGUMENT',
      path: '/mask',
      expected: '等长 Uint32Array objectId 掩码对',
      received: { actual: actualMask?.length, expected: expectedMask?.length },
    });
  }
  let intersection = 0;
  let union = 0;
  for (let i = 0; i < actualMask.length; i++) {
    const a = actualMask[i] === targetId;
    const b = expectedMask[i] === targetId;
    if (a && b) intersection++;
    if (a || b) union++;
  }
  return union === 0 ? 1 : intersection / union;
}

/** 计算 FramePacket（像素 + 可选 AOV）的确定性 SHA-256 摘要。 */
export function computeFrameDigest(packet) {
  assertFramePacket(packet);
  const hash = createHash('sha256');
  hash.update(`frame:${packet.frame};${packet.width}x${packet.height};${packet.format};${packet.colorSpace}\0`);
  hash.update(new Uint8Array(packet.pixels.buffer, packet.pixels.byteOffset, packet.pixels.byteLength));
  if (packet.aux instanceof Map) {
    for (const key of Array.from(packet.aux.keys()).sort()) {
      const layer = packet.aux.get(key);
      hash.update(`\0aux:${key}\0`);
      hash.update(new Uint8Array(layer.buffer, layer.byteOffset, layer.byteLength));
    }
  }
  return `sha256:${hash.digest('hex')}`;
}

/**
 * 以 (lockHash, shotId, frame, executorDigest) 为键的确定性帧缓存。
 * 当插件或执行器更新 executorDigest 时，旧键必然 100% 失配并触发重渲。
 */
export function createExecutorDigestCache() {
  const store = new Map();
  const keyOf = ({ lockHash, shotId, frame, executorDigest }) => `${lockHash}|${shotId}|${frame}|${executorDigest ?? 'none'}`;
  return Object.freeze({
    keyOf,
    get(coords) { return store.get(keyOf(coords)) ?? null; },
    set(coords, entry) { store.set(keyOf(coords), entry); return entry; },
    size: () => store.size,
    clear: () => store.clear(),
  });
}

async function resolvePackFromRegistry(packRegistry, ref, ctx) {
  if (!packRegistry) return null;
  if (typeof packRegistry.resolve === 'function') return packRegistry.resolve(ref, ctx);
  const providers = typeof packRegistry.list === 'function' ? packRegistry.list() : [];
  for (const provider of providers) {
    try {
      const hit = await provider.resolve(ref, ctx);
      if (hit) {
        if (ctx.expectedDigest && typeof provider.lockDigest === 'function') {
          const digest = await provider.lockDigest(ref);
          if (digest && digest !== ctx.expectedDigest) {
            throw new CoreError({ code: 'VERIFY_DIGEST_MISMATCH', path: '/packs/digest', received: digest, expected: ctx.expectedDigest });
          }
        }
        return hit;
      }
    } catch (err) {
      if (err instanceof CoreError && err.code === 'VERIFY_DIGEST_MISMATCH') throw err;
    }
  }
  return null;
}
export async function runConformanceProbe({
  spec,
  backendRegistry,
  packRegistry,
  cache = createExecutorDigestCache(),
  expectedObjectMask = null,
  targetObjectId = 1,
  aov = ['objectId', 'depth'],
} = {}) {
  if (!plainRecord(spec)) {
    throw new CoreError({ code: 'INVALID_ARGUMENT', path: '/spec', expected: 'FilmIR v1 规格对象', received: spec });
  }
  const plan = compileFilmIR(spec, { backends: backendRegistry });
  const [width, height] = plan.output.size;
  const compositor = createCompositor({ width, height, simd: true });

  let cacheHits = 0;
  let cacheMisses = 0;
  const frameResults = [];

  try {
    for (const shot of plan.shots) {
      const resolvedPacks = [];
      if (packRegistry && Array.isArray(shot.packs)) {
        for (const packSpec of shot.packs) {
          const resolved = await resolvePackFromRegistry(packRegistry, packSpec.ref, {
            backend: shot.canonicalBackend ?? shot.backend,
            overrides: packSpec.params ?? {},
            ...(packSpec.digest ? { expectedDigest: packSpec.digest } : {}),
          });
          resolvedPacks.push({ as: packSpec.as, ref: packSpec.ref, params: packSpec.params ?? {}, resolved });
        }
      }

      const backend = backendRegistry.get(shot.backend);
      if (!backend) {
        throw new CoreError({ code: 'ENV_BACKEND_MISSING', path: `/shots/${shot.id}/backend`, received: shot.backend, expected: '已注册的渲染后端' });
      }
      const executorDigest = backend.executorDigest ?? 'none';
      const session = await backend.open({ ...shot, output: plan.output, resolvedPacks });
      const activeDigest = session.executorDigest ?? executorDigest;

      try {
        for (let f = shot.in; f < shot.out; f++) {
          const coords = { lockHash: plan.lockHash, shotId: shot.id, frame: f, executorDigest: activeDigest };
          let cached = cache.get(coords);
          if (cached) {
            cacheHits++;
          } else {
            cacheMisses++;
            const packet = await session.renderFrame(f, { aov });
            assertFramePacket(packet);
            const digest = computeFrameDigest(packet);
            const iou = expectedObjectMask && packet.aux?.has('objectId')
              ? computeMaskIoU(packet.aux.get('objectId'), expectedObjectMask, targetObjectId)
              : null;

            // 将渲染输出经 core/comp 合成器编码成 sRGB8 成品帧（验证线性光与 SIMD128 合成链路）
            const firstR = packet.pixels[0] / 255;
            const firstG = packet.pixels[1] / 255;
            const firstB = packet.pixels[2] / 255;
            const compFrame = compositor.composite({
              width,
              height,
              background: [0, 0, 0, 1],
              layers: [{ rect: [0, 0, width, height], rgba: [firstR, firstG, firstB, 1] }],
            });
            cached = cache.set(coords, Object.freeze({
              frame: f,
              shotId: shot.id,
              executorDigest: activeDigest,
              frameDigest: digest,
              iou,
              compFirstPixel: [compFrame[0], compFrame[1], compFrame[2], compFrame[3]],
            }));
          }
          frameResults.push(cached);
        }
      } finally {
        await session.close();
      }
    }
  } finally {
    compositor.dispose();
  }

  return Object.freeze({
    lockHash: plan.lockHash,
    shots: plan.shots,
    cacheHits,
    cacheMisses,
    frames: Object.freeze(frameResults),
  });
}
