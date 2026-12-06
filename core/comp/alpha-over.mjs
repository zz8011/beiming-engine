// PERF-05 + INV-02：线性浮点内存里的预乘 Alpha-Over。
// 全程不落盘、不起子进程；遇到 NaN / ±Infinity 立即抛 VERIFY_PIXEL_NON_FINITE，绝不静默归零。
// 颜色口径：base 与 layer 都是线性光的预乘 RGBA（Float32Array，4 路交错）。
import { assertPositiveInt, badArgument, pixelNonFinite } from './errors.mjs';
import { bakeSrgbLut, srgbEncode } from './lut.mjs';

const CHANNELS = 4;
const CHANNEL_NAMES = ['R', 'G', 'B', 'A'];

// 热路径的非有限值判定：v − v !== 0 同时命中 NaN 与 ±Infinity，比 Number.isFinite 便宜得多。
// 命中后仍然立刻抛 VERIFY_PIXEL_NON_FINITE，并挑出具体是哪一路。
function throwNonFinite(r, g, b, a, pixel) {
  const values = [r, g, b, a];
  const at = values.findIndex((v) => !Number.isFinite(v));
  throw pixelNonFinite(pixel, CHANNEL_NAMES[at < 0 ? 3 : at], values[at < 0 ? 3 : at]);
}

// 线性 → sRGB 的 8 位码值表：出片热路径不调 pow，只查 4096 点表（PERF-01 的表在这里复用）。
let srgb8Table = null;
function srgb8Lut() {
  if (!srgb8Table) {
    const { table } = bakeSrgbLut();
    srgb8Table = Uint8Array.from(table, (v) => Math.round(255 * v));
  }
  return srgb8Table;
}

function assertRgba(plane, what) {
  if (!(plane instanceof Float32Array)) throw badArgument(`${what} 必须是 Float32Array`);
  if (plane.length % CHANNELS !== 0) throw badArgument(`${what} 的长度 ${plane.length} 不是 4 的整数倍`);
}

function assertSameLength(a, b, whatA, whatB) {
  if (a.length !== b.length) throw badArgument(`${whatA}（${a.length}）与 ${whatB}（${b.length}）长度不一致`);
}

/** 直通 RGBA → 预乘 RGBA（就地把 RGB 乘上 A） */
export function premultiply(rgba, out = rgba) {
  assertRgba(rgba, '直通像素');
  if (out.length !== rgba.length) throw badArgument('输出长度与输入不一致');
  for (let i = 0; i < rgba.length; i += CHANNELS) {
    const a = rgba[i + 3];
    if (!Number.isFinite(a)) throw pixelNonFinite(i / CHANNELS, 'A', a);
    out[i] = rgba[i] * a;
    out[i + 1] = rgba[i + 1] * a;
    out[i + 2] = rgba[i + 2] * a;
    out[i + 3] = a;
  }
  return out;
}

/** 预乘 RGBA → 直通 RGBA；alpha 为 0 的像素颜色归 0（没有可解的预乘量） */
export function unpremultiply(rgba, out = rgba) {
  assertRgba(rgba, '预乘像素');
  if (out.length !== rgba.length) throw badArgument('输出长度与输入不一致');
  for (let i = 0; i < rgba.length; i += CHANNELS) {
    const a = rgba[i + 3];
    if (!Number.isFinite(a)) throw pixelNonFinite(i / CHANNELS, 'A', a);
    if (a === 0) {
      out[i] = 0; out[i + 1] = 0; out[i + 2] = 0; out[i + 3] = 0;
      continue;
    }
    const inv = 1 / a;
    out[i] = rgba[i] * inv;
    out[i + 1] = rgba[i + 1] * inv;
    out[i + 2] = rgba[i + 2] * inv;
    out[i + 3] = a;
  }
  return out;
}

/**
 * 预乘 Alpha-Over：out = layer + base · (1 − layerA)，alpha 同式叠加。
 * base 与 layer 都是预乘线性 RGBA；out 可以是 base 本身（就地）。
 * 任何一路出现 NaN / ±Infinity 都抛 VERIFY_PIXEL_NON_FINITE。
 */
export function alphaOver(base, layer, out = base) {
  assertRgba(base, '底图');
  assertRgba(layer, '叠加层');
  assertSameLength(base, layer, '底图', '叠加层');
  if (out.length !== base.length) throw badArgument('输出长度与底图不一致');
  for (let i = 0; i < base.length; i += CHANNELS) {
    const br = base[i], bg = base[i + 1], bb = base[i + 2], ba = base[i + 3];
    const lr = layer[i], lg = layer[i + 1], lb = layer[i + 2], la = layer[i + 3];
    if ((br - br) !== 0 || (bg - bg) !== 0 || (bb - bb) !== 0 || (ba - ba) !== 0) throwNonFinite(br, bg, bb, ba, i / CHANNELS);
    if ((lr - lr) !== 0 || (lg - lg) !== 0 || (lb - lb) !== 0 || (la - la) !== 0) throwNonFinite(lr, lg, lb, la, i / CHANNELS);
    const keep = 1 - la;
    out[i] = lr + br * keep;
    out[i + 1] = lg + bg * keep;
    out[i + 2] = lb + bb * keep;
    out[i + 3] = la + ba * keep;
  }
  return out;
}

/**
 * 预乘线性 RGBA → 8 位 sRGB 直通 RGBA（Uint8Array）。
 * alpha 写 8 位直通值；颜色按 8 位量化后的 alpha 解预乘，alpha 量化成 0 的像素颜色归 0。
 */
export function encodeSrgb8(linear, out) {
  assertRgba(linear, '线性像素');
  if (!(out instanceof Uint8Array) || out.length !== linear.length) {
    throw badArgument(`输出必须是长度 ${linear.length} 的 Uint8Array`);
  }
  const table = srgb8Lut();
  const last = table.length - 1;
  for (let i = 0; i < linear.length; i += CHANNELS) {
    const r = linear[i], g = linear[i + 1], b = linear[i + 2], a = linear[i + 3];
    if ((r - r) !== 0 || (g - g) !== 0 || (b - b) !== 0 || (a - a) !== 0) throwNonFinite(r, g, b, a, i / CHANNELS);
    const a8 = ((Math.min(Math.max(a, 0), 1) * 255) + 0.5) | 0;
    out[i + 3] = a8;
    if (a8 === 0) {
      out[i] = 0; out[i + 1] = 0; out[i + 2] = 0;
      continue;
    }
    // 用量化后的 alpha 解预乘：解码端拿到的就是这个 alpha，色值必须与它自洽，否则出白边。
    const scale = (255 / a8) * last;
    out[i] = table[(Math.min(Math.max(r * scale, 0), last) + 0.5) | 0];
    out[i + 1] = table[(Math.min(Math.max(g * scale, 0), last) + 0.5) | 0];
    out[i + 2] = table[(Math.min(Math.max(b * scale, 0), last) + 0.5) | 0];
  }
  return out;
}

/**
 * 预乘线性叠加后直接编码成 8 位 sRGB：出片链路的热路径。
 * 单遍循环做完叠加与编码，不落中间 Float32 平面；口径与 alphaOver + encodeSrgb8 完全一致
 * （合并结果按 alphaOver 的算式，编码按量化后的 alpha 解预乘）。
 */
export function alphaOverToSrgb8(base, layer, out) {
  assertRgba(base, '底图');
  assertRgba(layer, '叠加层');
  assertSameLength(base, layer, '底图', '叠加层');
  if (!(out instanceof Uint8Array) || out.length !== base.length) {
    throw badArgument(`输出必须是长度 ${base.length} 的 Uint8Array`);
  }
  const table = srgb8Lut();
  const last = table.length - 1;
  for (let i = 0; i < base.length; i += CHANNELS) {
    const br = base[i], bg = base[i + 1], bb = base[i + 2], ba = base[i + 3];
    const lr = layer[i], lg = layer[i + 1], lb = layer[i + 2], la = layer[i + 3];
    if ((br - br) !== 0 || (bg - bg) !== 0 || (bb - bb) !== 0 || (ba - ba) !== 0) throwNonFinite(br, bg, bb, ba, i / CHANNELS);
    if ((lr - lr) !== 0 || (lg - lg) !== 0 || (lb - lb) !== 0 || (la - la) !== 0) throwNonFinite(lr, lg, lb, la, i / CHANNELS);
    const keep = 1 - la;
    const a = la + ba * keep;
    const a8 = ((Math.min(Math.max(a, 0), 1) * 255) + 0.5) | 0;
    out[i + 3] = a8;
    if (a8 === 0) {
      out[i] = 0; out[i + 1] = 0; out[i + 2] = 0;
      continue;
    }
    const scale = (255 / a8) * last;
    out[i] = table[(Math.min(Math.max((lr + br * keep) * scale, 0), last) + 0.5) | 0];
    out[i + 1] = table[(Math.min(Math.max((lg + bg * keep) * scale, 0), last) + 0.5) | 0];
    out[i + 2] = table[(Math.min(Math.max((lb + bb * keep) * scale, 0), last) + 0.5) | 0];
  }
  return out;
}

/** 单像素的标量口径（测试与报告用）：返回 [r, g, b, a]，都是 0..1 的线性预乘值 */
export function alphaOverPixel(basePixel, layerPixel) {
  const merged = alphaOver(Float32Array.from(basePixel), Float32Array.from(layerPixel));
  return [merged[0], merged[1], merged[2], merged[3]];
}

/** 线性 → 8 位 sRGB 码值（标量口径；线性 0.5 → 188） */
export function srgbCode8(linear) {
  return Math.round(255 * srgbEncode(linear));
}

export { CHANNELS, CHANNEL_NAMES };
