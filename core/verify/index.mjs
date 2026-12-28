// 北冥引擎 · core/verify 统一验证与一致性内核（Rank 3.5：严格只依赖 Rank 0..3，零 core/api 逆向依赖）。
// 提供像素级 Mask IoU、FramePacket 内容摘要、executorDigest 缓存失效器与插件一致性端到端探针。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import { createHash } from 'node:crypto';
import { CoreError, plainRecord } from '../kernel/errors.mjs';
import { compileFilmIR } from '../kernel/film-ir.mjs';
import { assertFramePacket } from '../backends/frame-packet.mjs';
import { srgbDecode } from '../media/color/agx.mjs';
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

// 外部共享缓存可保留的 objectMask 默认字节上限：约 8 帧 1080p 或 2 帧 4K 的 Uint32 objectId 掩码。
const DEFAULT_MAX_MASK_BYTES = 64 * 1024 * 1024;
const PIXEL_CHANNELS = ['R', 'G', 'B', 'A'];

// 按外部缓存实例记账的掩码字节账本：带掩码的条目对象按写入序登记，超预算时从最旧的开始把掩码从条目上剥离。
const maskLedgers = new WeakMap();

function maskLedgerOf(store) {
  let ledger = maskLedgers.get(store);
  if (ledger === undefined) maskLedgers.set(store, (ledger = { bytes: 0, held: new Map() }));
  return ledger;
}

function releaseMask(ledger, entry) {
  const held = ledger.held.get(entry);
  if (held === undefined) return;
  ledger.bytes -= held.bytes;
  ledger.held.delete(entry);
}

/**
 * 以 (lockHash, shotId, frame, executorDigest) 为键的确定性帧缓存。
 * 当插件或执行器更新 executorDigest 时，旧键必然 100% 失配并触发重渲。
 */
export function createExecutorDigestCache() {
  const store = new Map();
  const keyOf = ({ lockHash, shotId, frame, executorDigest, aov }) =>
    JSON.stringify([lockHash, shotId, frame, executorDigest ?? 'none', aov]);
  const cache = Object.freeze({
    keyOf,
    get(coords) { return store.get(keyOf(coords)) ?? null; },
    set(coords, entry) {
      const key = keyOf(coords);
      const prev = store.get(key);
      if (prev && prev !== entry) {
        const ledger = maskLedgers.get(cache);
        if (ledger) releaseMask(ledger, prev);
      }
      store.set(key, entry);
      return entry;
    },
    size: () => store.size,
    clear() {
      store.clear();
      maskLedgers.delete(cache);
    },
  });
  return cache;
}

async function resolvePackFromRegistry(packRegistry, ref, ctx) {
  if (!packRegistry) return null;
  if (typeof packRegistry.resolve === 'function') return packRegistry.resolve(ref, ctx);
  const providers = typeof packRegistry.list === 'function' ? packRegistry.list() : [];
  for (const provider of providers) {
    let hit;
    try {
      hit = await provider.resolve(ref, ctx);
    } catch (err) {
      // 未登记目标引用的 provider 仅表示未命中，其余运行故障必须 Fail-Closed 原样透传。
      if (err instanceof CoreError && err.code === 'INVALID_PACK_REF') continue;
      throw err;
    }
    if (hit) {
      if (ctx.expectedDigest) {
        const digest = typeof provider.lockDigest === 'function' ? await provider.lockDigest(ref) : null;
        if (typeof digest !== 'string' || digest.length === 0 || digest !== ctx.expectedDigest) {
          throw new CoreError({
            code: 'VERIFY_DIGEST_MISMATCH',
            path: '/packs/digest',
            received: digest ?? null,
            expected: ctx.expectedDigest,
          });
        }
      }
      return hit;
    }
  }
  return null;
}
// 按帧协议读取首像素，交错 RGBA 与平面 GBR 共用线性光合成入口。
function decodeHalf(bits) {
  const sign = bits & 0x8000 ? -1 : 1;
  const exponent = (bits >>> 10) & 31;
  const fraction = bits & 1023;
  if (exponent === 31) return fraction ? NaN : sign * Infinity;
  if (exponent === 0) return sign * fraction * 2 ** -24;
  return sign * (1 + fraction / 1024) * 2 ** (exponent - 15);
}

function assertFinitePixelChannel(value, channel) {
  if (!Number.isFinite(value)) {
    throw new CoreError({
      code: 'VERIFY_PIXEL_NON_FINITE',
      path: '/layers/0/rgba',
      received: value,
      expected: '有限数值',
      message: `/layers/0/rgba 的 ${channel} 通道不是有限数（收到 ${value}）`,
    });
  }
}

function firstLinearPixel({ pixels, format, colorSpace, width, height }) {
  let rgb, alpha = 1;
  if (format === 'gbrpf32le') {
    const plane = width * height;
    rgb = [pixels[2 * plane], pixels[0], pixels[plane]];
  } else {
    const decode = format === 'rgba8' ? v => v / 255 : decodeHalf;
    rgb = [pixels[0], pixels[1], pixels[2]].map(decode);
    alpha = decode(pixels[3]);
  }
  for (let i = 0; i < 3; i++) assertFinitePixelChannel(rgb[i], PIXEL_CHANNELS[i]);
  assertFinitePixelChannel(alpha, PIXEL_CHANNELS[3]);
  return [...(colorSpace === 'srgb' ? srgbDecode(rgb) : rgb), alpha];
}

function withoutMask(entry) {
  const { objectMask, ...rest } = entry;
  return Object.freeze(rest);
}

// 从最旧的掩码起剥离，直到放得下一份 bytes 的掩码；单帧掩码自身超出预算时返回 false（这一帧不保留掩码）。
function reserveMaskBytes(store, bytes, maxMaskBytes) {
  if (bytes > maxMaskBytes) return false;
  const ledger = maskLedgerOf(store);
  for (const [entry, held] of ledger.held) {
    if (ledger.bytes + bytes <= maxMaskBytes) break;
    releaseMask(ledger, entry);
    // 条目已被调用方换掉或清掉时只销账，不碰缓存里现在的条目
    if (store.get(held.coords) === entry) store.set(held.coords, withoutMask(entry));
  }
  return true;
}

// 命中条目自带掩码：登记进账本（调用方自己放入、尚未记账的条目在此补记），再按本次预算剥离超额旧掩码。
function trackMask(store, coords, entry, maxMaskBytes) {
  const ledger = maskLedgerOf(store);
  if (!ledger.held.has(entry)) {
    ledger.held.set(entry, { coords, bytes: entry.objectMask.byteLength });
    ledger.bytes += entry.objectMask.byteLength;
  }
  reserveMaskBytes(store, 0, maxMaskBytes);
}

// 写入一帧条目：mask 非空且放得进预算时连同掩码一起存，否则写成不含掩码的条目（并按预算清理超限旧掩码）。返回实际存入的条目。
function storeFrame(store, coords, entry, mask, maxMaskBytes) {
  const prev = store.get(coords);
  if (prev) {
    const ledger = maskLedgers.get(store);
    if (ledger) releaseMask(ledger, prev);
  }
  let stored = Object.freeze(entry);
  if (mask && reserveMaskBytes(store, mask.byteLength, maxMaskBytes)) {
    stored = Object.freeze({ ...entry, objectMask: mask });
    const ledger = maskLedgerOf(store);
    ledger.held.set(stored, { coords, bytes: mask.byteLength });
    ledger.bytes += mask.byteLength;
  } else {
    reserveMaskBytes(store, 0, maxMaskBytes);
  }
  store.set(coords, stored);
  return stored;
}

// 对外帧结果只暴露标量摘要与 IoU；缓存条目内部用于记账的 objectMask / noObjectMask 不外泄。
function toFrameResult(entry, iou) {
  const { frame, shotId, executorDigest, frameDigest, compFirstPixel } = entry;
  return Object.freeze({ frame, shotId, executorDigest, frameDigest, compFirstPixel, iou });
}

export async function runConformanceProbe({
  spec,
  backendRegistry,
  packRegistry,
  cache = null,
  expectedObjectMask = null,
  targetObjectId = 1,
  aov = ['objectId', 'depth'],
  maxMaskBytes,
} = {}) {
  if (!plainRecord(spec)) {
    throw new CoreError({ code: 'INVALID_ARGUMENT', path: '/spec', expected: 'FilmIR v1 规格对象', received: spec });
  }
  if (maxMaskBytes !== undefined && (!Number.isSafeInteger(maxMaskBytes) || maxMaskBytes < 0)) {
    throw new CoreError({ code: 'INVALID_ARGUMENT', path: '/maxMaskBytes', expected: '非负安全整数', received: maxMaskBytes });
  }
  const plan = compileFilmIR(spec, { backends: backendRegistry });
  const [width, height] = plan.output.size;
  if (expectedObjectMask !== null && (!(expectedObjectMask instanceof Uint32Array) || expectedObjectMask.length !== width * height)) {
    throw new CoreError({
      code: 'INVALID_ARGUMENT',
      path: '/expectedObjectMask',
      expected: `长度为 ${width * height} 的 Uint32Array`,
      received: expectedObjectMask,
    });
  }
  const requestedAov = Object.freeze([...aov]);
  const compositor = createCompositor({ width, height, simd: true });

  // 未传外部共享 cache 时用只活过本次调用的内部缓存：逐帧流式观察，不保留任何 objectMask（内存 O(1)/帧）。
  // 外部缓存只在确需按命中复算掩码（给了期望掩码）或显式给了字节预算时按预算保留掩码，其余情况一律不留存整张掩码。
  const shared = cache ?? null;
  const store = shared ?? createExecutorDigestCache();
  const observesMask = expectedObjectMask !== null;
  const maskBudget = maxMaskBytes ?? DEFAULT_MAX_MASK_BYTES;
  const retainMask = shared !== null && (observesMask || maxMaskBytes !== undefined);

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
          const coords = { lockHash: plan.lockHash, shotId: shot.id, frame: f, executorDigest: activeDigest, aov: requestedAov };
          let entry = store.get(coords);
          let iou = null;
          if (entry) {
            if (shared !== null) {
              if (entry.objectMask) trackMask(store, coords, entry, maskBudget);
              else reserveMaskBytes(store, 0, maskBudget);
            }
            if (!observesMask) {
              cacheHits++;
            } else if (entry.objectMask) {
              // 外部缓存按预算留住了这一帧的掩码：按本次期望掩码与目标 ID 如实复算（预算调小后顺带剥离超额旧掩码）
              cacheHits++;
              iou = computeMaskIoU(entry.objectMask, expectedObjectMask, targetObjectId);
            } else if (shared === null) {
              // 内部缓存不留掩码：同一次调用内期望掩码与目标 ID 不变，复用渲染当帧算好的标量
              cacheHits++;
              iou = entry.iou;
            } else if (entry.noObjectMask) {
              // 这一帧的渲染结果本就没有 objectId 层，无可观察的掩码
              cacheHits++;
            } else {
              // 外部缓存没有留住这一帧的掩码（超预算剥离或当次未请求保留）：为了如实复算 IoU 重渲该帧
              entry = null;
            }
          }
          if (!entry) {
            cacheMisses++;
            const packet = await session.renderFrame(f, { aov: requestedAov });
            assertFramePacket(packet);
            if (packet.frame !== f || packet.width !== width || packet.height !== height) {
              throw new CoreError({ code: 'INVALID_ARGUMENT', path: '/packet',
                expected: { frame: f, width, height },
                received: { frame: packet.frame, width: packet.width, height: packet.height } });
            }
            const compFrame = compositor.composite({
              width,
              height,
              background: [0, 0, 0, 1],
              layers: [{ rect: [0, 0, width, height], rgba: firstLinearPixel(packet) }],
            });
            const objectMask = packet.aux?.get('objectId');
            iou = observesMask && objectMask ? computeMaskIoU(objectMask, expectedObjectMask, targetObjectId) : null;
            const frameEntry = {
              frame: f,
              shotId: shot.id,
              executorDigest: activeDigest,
              frameDigest: computeFrameDigest(packet),
              ...(shared === null ? { iou } : {}),
              ...(shared !== null && !objectMask ? { noObjectMask: true } : {}),
              compFirstPixel: Object.freeze(Array.from(compFrame.subarray(0, 4))),
            };
            // 当帧 IoU 已在包内掩码上算完；只有外部缓存需要跨次复算时才拷贝一份掩码留作缓存。
            const mask = retainMask ? objectMask?.slice() ?? null : null;
            entry = storeFrame(store, coords, frameEntry, mask, maskBudget);
          }
          frameResults.push(toFrameResult(entry, iou));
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

export {
  OPTICAL_FLOW_GATE_CODES, DEFAULT_OPTICAL_FLOW_THRESHOLDS,
  toGrayscalePlane, computeOpticalFlowPair, evaluateOpticalFlowMotionGate,
} from './optical-flow-gate.mjs';
export {
  DELIVERY_AUDIT_CODES, MONO_PHASE_MIN_DB, artifactStamp, auditAvDuration, auditMonoPhase, auditMonoWav, auditPacketTimestamps,
  auditWavFile, deliveryVerdict, probePacketTimestamps,
} from './delivery-audit.mjs';
