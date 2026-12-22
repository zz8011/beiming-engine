// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine

// Pre-LUT IEEE-754 FP16 场景线性光学确定性参考核：Mie Bloom 与胶片 Halation 可分离卷积。
// 纯 JS 实现 binary16 舍入（兼容 Node 22+ / 24+ / 浏览器），零原生依赖。
import { ColorError } from './view-chain.mjs';

export const FP16_MAX = 65504;
export const MAX_KERNEL_RADIUS = 256;
export const FILM_LOOK_STAGE_ORDER = Object.freeze([
  'sanitize-input',
  'pre-lut-vignette',
  'pre-lut-mie-bloom',
  'pre-lut-halation',
  'tone-transform',
  'post-lut-grain',
  'gate-weave',
  'output-encode',
]);
const POISON_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/** 零原型污染的参数覆盖合并器：上层可注入自定义 preset/参数，仅接受 defaults 已声明且类型一致的有限数值或布尔值。 */
export function resolveOpticalParams(defaults, overrides = {}) {
  if (!defaults || typeof defaults !== 'object' || Array.isArray(defaults)) {
    throw new ColorError('usage.bad-argument', 'defaults 必须是纯对象');
  }
  if (!overrides || typeof overrides !== 'object' || Array.isArray(overrides)) {
    throw new ColorError('usage.bad-argument', 'overrides 必须是纯对象');
  }
  for (const k of Object.getOwnPropertyNames(overrides)) {
    if (POISON_KEYS.has(k) || !Object.hasOwn(defaults, k)) {
      throw new ColorError('usage.bad-argument', `非法或未知的光学参数键：${k}`);
    }
  }
  const merged = Object.create(null);
  for (const k of Object.keys(defaults)) {
    const base = defaults[k];
    const val = Object.hasOwn(overrides, k) && overrides[k] !== undefined ? overrides[k] : base;
    if (typeof base === 'number' && (typeof val !== 'number' || !Number.isFinite(val))) {
      throw new ColorError('usage.bad-argument', `光学参数 ${k} 必须是有限数值`);
    }
    if (typeof base === 'boolean' && typeof val !== 'boolean') {
      throw new ColorError('usage.bad-argument', `光学参数 ${k} 必须是布尔值`);
    }
    merged[k] = val;
  }
  return Object.freeze(merged);
}
const HALATION_DEFAULT_WEIGHTS = Object.freeze([0.74, 0.21, 0.05]);
const f32View = new Float32Array(1);
const u32View = new Uint32Array(f32View.buffer);

/** 按 IEEE-754 round-to-nearest-even 将数值编码为 binary16 位模式（uint16）。 */
export function float32ToFloat16Bits(value) {
  f32View[0] = value;
  const x = u32View[0];
  const sign = (x >>> 16) & 0x8000;
  const exp = ((x >>> 23) & 0xff) - 127 + 15;
  let mant = x & 0x007fffff;
  if (exp >= 31) return ((x >>> 23) & 0xff) === 0xff && mant !== 0 ? (sign | 0x7e00) : (sign | 0x7c00);
  if (exp <= 0) {
    if (exp < -10) return sign;
    mant |= 0x00800000;
    const shift = 14 - exp;
    let halfMant = mant >>> shift;
    const rem = mant & ((1 << shift) - 1), half = 1 << (shift - 1);
    if (rem > half || (rem === half && (halfMant & 1))) halfMant += 1;
    return sign | halfMant;
  }
  let halfMant = mant >>> 13;
  const rem = mant & 0x1fff;
  if (rem > 0x1000 || (rem === 0x1000 && (halfMant & 1))) halfMant += 1;
  return halfMant === 0x0400 ? (sign | ((exp + 1) << 10)) : (sign | (exp << 10) | halfMant);
}

/** 将 IEEE-754 binary16 位模式（uint16）精确解码为 JS 数值。 */
export function float16BitsToFloat32(bits) {
  const b = bits & 0xffff, sign = (b & 0x8000) ? -1 : 1, exp = (b >>> 10) & 0x1f, mant = b & 0x03ff;
  if (exp === 0) return mant === 0 ? (sign < 0 ? -0 : 0) : sign * (mant / 1024) * (2 ** -14);
  if (exp === 31) return mant === 0 ? sign * Infinity : Number.NaN;
  return sign * (1 + mant / 1024) * (2 ** (exp - 15));
}

export const roundToFloat16 = (value) => float16BitsToFloat32(float32ToFloat16Bits(value));
export const sanitizeSceneLinearFp16 = (v) => (!Number.isFinite(v) || v <= 0 ? 0 : v >= FP16_MAX ? FP16_MAX : roundToFloat16(v));

function validateBuffer(rgb, width, height, strength, threshold) {
  if (!Number.isInteger(width) || width < 1 || !Number.isInteger(height) || height < 1) {
    throw new ColorError('usage.bad-argument', `图像尺寸必须是正整数，收到 ${width}x${height}`);
  }
  const len = width * height * 3;
  if ((!Array.isArray(rgb) && !ArrayBuffer.isView(rgb)) || rgb.length !== len) {
    throw new ColorError('usage.bad-argument', `RGB 缓冲长度必须等于 ${len}，收到 ${rgb?.length}`);
  }
  if (!Number.isFinite(strength) || strength < 0 || strength > 1 || !Number.isFinite(threshold) || threshold < 0) {
    throw new ColorError('usage.bad-argument', 'strength 须在 [0, 1] 且 threshold >= 0');
  }
  return len;
}

function normalizeKernel(weights) {
  let sum = 0;
  for (let i = 0; i < weights.length; i++) sum += weights[i];
  const out = new Float32Array(weights.length);
  for (let i = 0; i < weights.length; i++) out[i] = weights[i] / sum;
  return out;
}

/** 归一化 1D Mie 双高斯前向散射核（对称、单调衰减、积分 = 1）。 */
export function buildMieBloomKernel({ radius = 6, sigma = 1.8, tailSigmaRatio = 2.6, coreWeight = 0.65 } = {}) {
  if (!Number.isInteger(radius) || radius < 1 || radius > MAX_KERNEL_RADIUS || !Number.isFinite(sigma) || sigma <= 0 || !Number.isFinite(tailSigmaRatio) || tailSigmaRatio < 1 || !Number.isFinite(coreWeight) || coreWeight < 0 || coreWeight > 1) {
    throw new ColorError('usage.bad-argument', 'Mie Bloom 核参数非法');
  }
  const tailSigma = sigma * tailSigmaRatio;
  const k = new Float64Array(radius * 2 + 1);
  for (let d = -radius; d <= radius; d++) {
    k[d + radius] = coreWeight * Math.exp(-(d * d) / (2 * sigma * sigma)) + (1 - coreWeight) * Math.exp(-(d * d) / (2 * tailSigma * tailSigma));
  }
  return normalizeKernel(k);
}

/** 归一化 1D 对称高斯核（积分 = 1）。 */
export function buildGaussianKernel1D({ radius = 5, sigma = 1.5 } = {}) {
  if (!Number.isInteger(radius) || radius < 1 || radius > MAX_KERNEL_RADIUS || !Number.isFinite(sigma) || sigma <= 0) {
    throw new ColorError('usage.bad-argument', `radius 须为 1..${MAX_KERNEL_RADIUS} 整数且 sigma > 0`);
  }
  const k = new Float64Array(radius * 2 + 1);
  for (let d = -radius; d <= radius; d++) k[d + radius] = Math.exp(-(d * d) / (2 * sigma * sigma));
  return normalizeKernel(k);
}

function convolve1D(src, out, width, height, kernel, vertical) {
  const radius = (kernel.length - 1) >>> 1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let sr = 0, sg = 0, sb = 0, wSum = 0;
      for (let d = -radius; d <= radius; d++) {
        const sx = vertical ? x : x + d, sy = vertical ? y + d : y;
        if (sx < 0 || sx >= width || sy < 0 || sy >= height) continue;
        const idx = (sy * width + sx) * 3, w = kernel[d + radius];
        sr += src[idx] * w; sg += src[idx + 1] * w; sb += src[idx + 2] * w; wSum += w;
      }
      const o = (y * width + x) * 3, inv = wSum > 0 ? 1 / wSum : 0;
      out[o] = sr * inv; out[o + 1] = sg * inv; out[o + 2] = sb * inv;
    }
  }
}

function finishPass(src, excess, width, height, kernel, strength, energyKey) {
  const horiz = new Float32Array(src.length), glow = new Float32Array(src.length), rgb = new Float32Array(src.length);
  convolve1D(excess, horiz, width, height, kernel, false);
  convolve1D(horiz, glow, width, height, kernel, true);
  let inputEnergy = 0, excessEnergy = 0, rawGlowEnergy = 0, glowEnergy = 0, outputEnergy = 0;
  for (let i = 0; i < src.length; i++) {
    excessEnergy += excess[i];
    rawGlowEnergy += strength * Math.max(0, Number.isFinite(glow[i]) ? glow[i] : 0);
  }
  const maxGlow = strength * excessEnergy;
  const energyScale = rawGlowEnergy > maxGlow && rawGlowEnergy > 0 ? maxGlow / rawGlowEnergy : 1;
  for (let i = 0; i < src.length; i++) {
    const s = src[i], g = energyScale * strength * Math.max(0, Number.isFinite(glow[i]) ? glow[i] : 0);
    const v = sanitizeSceneLinearFp16(s + g);
    rgb[i] = v; inputEnergy += s; glowEnergy += g; outputEnergy += v;
  }
  return { rgb, width, height, precision: 'fp16', inputEnergy, glowEnergy, [energyKey]: glowEnergy, outputEnergy, energyRatio: inputEnergy > 0 ? outputEnergy / inputEnergy : 0 };
}

/** Pre-LUT FP16 场景线性 Mie Bloom 参考核。 */
export function applyMieBloomFp16({ rgb, width, height, threshold = 1.0, strength = 0.25, radius = 6, sigma = 1.8, tailSigmaRatio = 2.6, coreWeight = 0.65 }) {
  const len = validateBuffer(rgb, width, height, strength, threshold);
  const kernel = buildMieBloomKernel({ radius, sigma, tailSigmaRatio, coreWeight });
  const src = new Float32Array(len), excess = new Float32Array(len);
  for (let i = 0; i < len; i++) {
    const v = sanitizeSceneLinearFp16(rgb[i]);
    src[i] = v; excess[i] = v > threshold ? v - threshold : 0;
  }
  return finishPass(src, excess, width, height, kernel, strength, 'bloomEnergy');
}

/** Pre-LUT FP16 场景线性胶片 Halation 参考核（红主导暖色散射，归一化权重保证严格能量边界）。 */
export function applyHalationFp16({ rgb, width, height, threshold = 1.0, strength = 0.2, radius = 5, sigma = 1.5, channelWeights = HALATION_DEFAULT_WEIGHTS }) {
  const len = validateBuffer(rgb, width, height, strength, threshold);
  if (!Array.isArray(channelWeights) || channelWeights.length !== 3 || channelWeights.some((w) => !Number.isFinite(w) || w < 0)) {
    throw new ColorError('usage.bad-argument', 'channelWeights 必须是 3 个非负有限数');
  }
  const wSum = channelWeights[0] + channelWeights[1] + channelWeights[2];
  const [wr, wg, wb] = channelWeights.map((w) => (wSum > 1 ? w / wSum : w));
  const kernel = buildGaussianKernel1D({ radius, sigma });
  const src = new Float32Array(len), excess = new Float32Array(len);
  for (let i = 0; i < len; i += 3) {
    const r = sanitizeSceneLinearFp16(rgb[i]), g = sanitizeSceneLinearFp16(rgb[i + 1]), b = sanitizeSceneLinearFp16(rgb[i + 2]);
    src[i] = r; src[i + 1] = g; src[i + 2] = b;
    const e = (0.2126 * r + 0.7152 * g + 0.0722 * b) - threshold;
    if (e > 0) { excess[i] = e * wr; excess[i + 1] = e * wg; excess[i + 2] = e * wb; }
  }
  return finishPass(src, excess, width, height, kernel, strength, 'halationEnergy');
}
