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

/** (种子, 帧号, 像素下标) → [0, 1) 的均匀分布值；纯函数，没有任何跨帧状态 */
export function noiseValue(seed, frame, index) {
  if (!Number.isSafeInteger(frame) || frame < 0) throw badArgument(`帧号必须是非负整数，给的是 ${frame}`);
  if (!Number.isSafeInteger(index) || index < 0) throw badArgument(`像素下标必须是非负整数，给的是 ${index}`);
  const s = normalizeNoiseSeed(seed);
  let h = mix32(s ^ 0x9e3779b9);
  h = mix32(h + Math.imul(frame + 1, 0x85ebca6b));
  h = mix32(h + Math.imul(index + 1, 0xc2b2ae35));
  return h / 4294967296;
}

/**
 * 一帧的噪点平面：pixels 个采样，值域 [-strength/2, strength/2)。
 * 同样的 (seed, frame) 永远给出逐字节相同的结果，与调用顺序无关。
 */
export function frameNoise(seed, frame, pixels, { strength = 1 } = {}) {
  assertPositiveInt(pixels, '噪点平面采样数');
  if (!Number.isSafeInteger(frame) || frame < 0) throw badArgument(`帧号必须是非负整数，给的是 ${frame}`);
  if (!Number.isFinite(Math.fround(strength / 2)) || strength < 0 || !Number.isFinite(strength)) throw badArgument(`噪点强度超出有限范围：${strength}`);
  const s = normalizeNoiseSeed(seed);
  const out = new Float32Array(pixels);
  // 帧哈希只算一次，每个像素的终结器与 noiseValue(seed, frame, i) 逐位同路（P2-4）
  const base = mix32(mix32(s ^ 0x9e3779b9) + Math.imul(frame + 1, 0x85ebca6b));
  for (let i = 0; i < pixels; i++) {
    const h = mix32(base + Math.imul(i + 1, 0xc2b2ae35));
    out[i] = (h / 4294967296 - 0.5) * strength;
  }
  return out;
}

/** 把一帧噪点加到平面上（就地带回；nonFinite 由调用方保证） */
export function addFrameNoise(plane, seed, frame, { strength = 1 } = {}) {
  const noise = frameNoise(seed, frame, plane.length, { strength });
  for (let i = 0; i < plane.length; i++) {
    const value = plane[i] + noise[i];
    if (!Number.isFinite(Math.fround(value))) throw pixelNonFinite(i, 'noise', value);
    plane[i] = value;
  }
  return plane;
}
