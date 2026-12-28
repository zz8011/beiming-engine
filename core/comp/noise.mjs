// INV-04：噪点种子防撞零 + 逐帧无状态确定性。
// 旧链路用 seed % 2147483647，种子 0 会撞成 0（FFmpeg 的 all_seed=0 等于「不固定」）。
// 这里统一 normalizeNoiseSeed(seed) = 1 + ((seed >>> 0) % 2147483646)，值域 [1, 2147483646]，
// 再把 (种子, 帧号, 像素下标) 纯函数地哈希成噪声：与渲染顺序、分片方式完全无关。
import { assertPositiveInt, badArgument, pixelNonFinite } from './errors.mjs';

export const NOISE_SEED_MODULUS = 2147483646;

/** 任何 uint32 种子 → [1, 2147483646] 内的 FFmpeg 可用种子；0 / 2147483647 / 4294967295 互不相同 */
export function normalizeNoiseSeed(seed) {
  if (!Number.isFinite(seed)) throw badArgument(`噪点种子必须是有限数，给的是 ${seed}`);
  const normalized = 1 + ((seed >>> 0) % NOISE_SEED_MODULUS);
  if (normalized < 1 || normalized > NOISE_SEED_MODULUS) throw badArgument(`噪点种子归一化越界：${normalized}`);
  return normalized;
}

/** 32 位整数混合（murmur3 终结器）：无状态、跨平台逐位相同 */
function mix32(x) {
  x = Math.imul(x ^ (x >>> 16), 0x85ebca6b);
  x = Math.imul(x ^ (x >>> 13), 0xc2b2ae35);
  return (x ^ (x >>> 16)) >>> 0;
}

/** 解析并校验 grainStart：支持直接传 grainStart 或经 extensions['beiming.cut'].grainStart 消费；缺省 0，非法值 fail-closed */
function resolveGrainStart(options) {
  if (options === undefined) return 0;
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw badArgument(`噪点选项必须是普通对象，给的是 ${options}`);
  }
  let raw;
  if (options.grainStart !== undefined) {
    raw = options.grainStart;
  } else if (options.extensions !== undefined) {
    const ext = options.extensions;
    if (ext === null || typeof ext !== 'object' || Array.isArray(ext)) {
      throw badArgument('extensions 必须是普通对象');
    }
    if (Object.hasOwn(ext, 'beiming.cut')) {
      const cut = ext['beiming.cut'];
      if (cut === null || typeof cut !== 'object' || Array.isArray(cut)) {
        throw badArgument('extensions["beiming.cut"] 必须是普通对象');
      }
      if (Object.hasOwn(cut, 'grainStart')) raw = cut.grainStart;
    }
  }
  if (raw === undefined) return 0;
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 0) {
    throw badArgument(`grainStart 必须是非负安全整数，给的是 ${raw}`);
  }
  return raw;
}

/** 计算防缓存雪崩的有效噪点帧号 grainStart + frame；负帧、非安全整数或相加溢出立即 fail-closed */
export function resolveGrainFrame(frame, options) {
  if (typeof frame !== 'number' || !Number.isSafeInteger(frame) || frame < 0) {
    throw badArgument(`帧号必须是非负整数，给的是 ${frame}`);
  }
  const grainStart = resolveGrainStart(options);
  if (grainStart > Number.MAX_SAFE_INTEGER - frame) {
    throw badArgument(`grainStart(${grainStart}) + frame(${frame}) 超出安全整数范围`);
  }
  return grainStart + frame;
}

/** (种子, 帧号, 像素下标) → [0, 1) 的均匀分布值；纯函数，没有任何跨帧状态 */
export function noiseValue(seed, frame, index, options) {
  const effFrame = resolveGrainFrame(frame, options);
  if (typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0) {
    throw badArgument(`像素下标必须是非负整数，给的是 ${index}`);
  }
  const s = normalizeNoiseSeed(seed);
  let h = mix32(s ^ 0x9e3779b9);
  h = mix32(h + Math.imul(effFrame + 1, 0x85ebca6b));
  h = mix32(h + Math.imul(index + 1, 0xc2b2ae35));
  return h / 4294967296;
}

/**
 * 一帧的噪点平面：pixels 个采样，值域 [-strength/2, strength/2)。
 * 同样的 (seed, grainStart + frame) 永远给出逐字节相同的结果，与调用顺序及前序镜头增删无关。
 */
export function frameNoise(seed, frame, pixels, options = {}) {
  assertPositiveInt(pixels, '噪点平面采样数');
  const effFrame = resolveGrainFrame(frame, options);
  const strength = options.strength ?? 1;
  if (typeof strength !== 'number' || !Number.isFinite(Math.fround(strength / 2)) || strength < 0 || !Number.isFinite(strength)) {
    throw badArgument(`噪点强度超出有限范围：${strength}`);
  }
  const s = normalizeNoiseSeed(seed);
  const out = new Float32Array(pixels);
  // 帧哈希只算一次，每个像素的终结器与 noiseValue(seed, frame, i, options) 逐位同路（P2-4）
  const base = mix32(mix32(s ^ 0x9e3779b9) + Math.imul(effFrame + 1, 0x85ebca6b));
  for (let i = 0; i < pixels; i++) {
    const h = mix32(base + Math.imul(i + 1, 0xc2b2ae35));
    out[i] = (h / 4294967296 - 0.5) * strength;
  }
  return out;
}

/** 把一帧噪点加到平面上（就地带回；nonFinite 由调用方保证） */
export function addFrameNoise(plane, seed, frame, options = {}) {
  const noise = frameNoise(seed, frame, plane.length, options);
  for (let i = 0; i < plane.length; i++) {
    const value = plane[i] + noise[i];
    if (!Number.isFinite(Math.fround(value))) throw pixelNonFinite(i, 'noise', value);
    plane[i] = value;
  }
  return plane;
}
