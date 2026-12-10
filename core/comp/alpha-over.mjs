// PERF-05 + INV-02：线性浮点内存里的预乘 Alpha-Over。
// 全程不落盘、不起子进程；遇到 NaN / ±Infinity 立即抛 VERIFY_PIXEL_NON_FINITE，绝不静默归零。
// 颜色口径：base 与 layer 都是线性光的预乘 RGBA（Float32Array，4 路交错）。
// 热路径走零依赖 WebAssembly SIMD128（v128）内核；传入共享线程池 { pool } 时零拷贝多线程切片执行，
// 并保留与 SIMD128 逐字节 / 0 ULP 完全一致的标量 JS 参考实现。
import { badArgument, pixelNonFinite } from './errors.mjs';
import { bakeSrgbLut, srgbEncode } from './lut.mjs';
import { CompPool } from './pool.mjs';
import { getInvA8ScaleTable, getSingleThreadSimd } from './simd-wasm.mjs';
import { assertCompatibleViews } from './views.mjs';

const CHANNELS = 4;
const CHANNEL_NAMES = ['R', 'G', 'B', 'A'];
const POOL_OP_ALPHA_OVER_F32 = 3;
const POOL_OP_ALPHA_OVER_SRGB8 = 4;
const POOL_OP_ENCODE_SRGB8 = 5;

function throwNonFinite(r, g, b, a, pixel) {
  const values = [r, g, b, a];
  const at = values.findIndex((v) => !Number.isFinite(v));
  throw pixelNonFinite(pixel, CHANNEL_NAMES[at < 0 ? 3 : at], values[at < 0 ? 3 : at]);
}

/** 根据 WASM 返回的首个非有限像素下标，精确定位违规平面与通道并抛 VERIFY_PIXEL_NON_FINITE */
function throwNonFinitePair(base, layer, pixel) {
  const i = pixel * CHANNELS;
  const br = base[i], bg = base[i + 1], bb = base[i + 2], ba = base[i + 3];
  if (!Number.isFinite(br) || !Number.isFinite(bg) || !Number.isFinite(bb) || !Number.isFinite(ba)) {
    throwNonFinite(br, bg, bb, ba, pixel);
  }
  const inputs = layer.subarray(i, i + CHANNELS);
  if (!inputs.every(Number.isFinite)) throwNonFinite(...inputs, pixel);
  const keep = Math.fround(1 - inputs[3]);
  const result = inputs.map((value, channel) => value + Math.fround(base[i + channel] * keep));
  throwNonFinite(...result, pixel);
}

function throwNonFiniteSingle(linear, pixel) {
  const i = pixel * CHANNELS;
  throwNonFinite(linear[i], linear[i + 1], linear[i + 2], linear[i + 3], pixel);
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

function assertOutput(out, ...sources) {
  if (!(out instanceof Float32Array)) throw badArgument('浮点输出必须是 Float32Array');
  for (const source of sources) assertCompatibleViews(source, out);
}

function assertPool(pool) {
  if (pool !== null && pool !== undefined && !(pool instanceof CompPool)) {
    throw badArgument('pool 必须是 CompPool 实例或 null');
  }
}

function checkResult(r, g, b, a, index) {
  if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b) || !Number.isFinite(a)) throwNonFinite(r, g, b, a, index);
}

/** 直通 RGBA → 预乘 RGBA（就地把 RGB 乘上 A）；四路任一非有限都抛，包括 a === 0 的像素 */
export function premultiply(rgba, out = rgba) {
  assertRgba(rgba, '直通像素');
  assertOutput(out, rgba);
  if (out.length !== rgba.length) throw badArgument('输出长度与输入不一致');
  for (let i = 0; i < rgba.length; i += CHANNELS) {
    const r = rgba[i], g = rgba[i + 1], b = rgba[i + 2], a = rgba[i + 3];
    if ((r - r) !== 0 || (g - g) !== 0 || (b - b) !== 0 || (a - a) !== 0) throwNonFinite(r, g, b, a, i / CHANNELS);
    out[i] = r * a;
    out[i + 1] = g * a;
    out[i + 2] = b * a;
    out[i + 3] = a;
    checkResult(out[i], out[i + 1], out[i + 2], a, i / CHANNELS);
  }
  return out;
}

/** 预乘 RGBA → 直通 RGBA；alpha 为 0 的像素颜色归 0（没有可解的预乘量），但四路仍须全部有限 */
export function unpremultiply(rgba, out = rgba) {
  assertRgba(rgba, '预乘像素');
  assertOutput(out, rgba);
  if (out.length !== rgba.length) throw badArgument('输出长度与输入不一致');
  for (let i = 0; i < rgba.length; i += CHANNELS) {
    const r = rgba[i], g = rgba[i + 1], b = rgba[i + 2], a = rgba[i + 3];
    if ((r - r) !== 0 || (g - g) !== 0 || (b - b) !== 0 || (a - a) !== 0) throwNonFinite(r, g, b, a, i / CHANNELS);
    if (a === 0) {
      out[i] = 0; out[i + 1] = 0; out[i + 2] = 0; out[i + 3] = 0;
      continue;
    }
    out[i] = r / a;
    out[i + 1] = g / a;
    out[i + 2] = b / a;
    out[i + 3] = a;
    checkResult(out[i], out[i + 1], out[i + 2], a, i / CHANNELS);
  }
  return out;
}

/** 标量 JS 参考实现（与 WASM SIMD128 alpha_over_f32 在 float32 算术下 0 ULP 完全一致） */
export function alphaOverScalar(base, layer, out = base) {
  assertOutput(out, base, layer);
  assertRgba(base, '底图');
  assertRgba(layer, '叠加层');
  assertSameLength(base, layer, '底图', '叠加层');
  if (out.length !== base.length) throw badArgument('输出长度与底图不一致');
  for (let i = 0; i < base.length; i += CHANNELS) {
    const br = base[i], bg = base[i + 1], bb = base[i + 2], ba = base[i + 3];
    const lr = layer[i], lg = layer[i + 1], lb = layer[i + 2], la = layer[i + 3];
    if ((br - br) !== 0 || (bg - bg) !== 0 || (bb - bb) !== 0 || (ba - ba) !== 0) throwNonFinite(br, bg, bb, ba, i / CHANNELS);
    if ((lr - lr) !== 0 || (lg - lg) !== 0 || (lb - lb) !== 0 || (la - la) !== 0) throwNonFinite(lr, lg, lb, la, i / CHANNELS);
    const keep = Math.fround(1 - la);
    out[i] = Math.fround(lr + Math.fround(br * keep));
    out[i + 1] = Math.fround(lg + Math.fround(bg * keep));
    out[i + 2] = Math.fround(lb + Math.fround(bb * keep));
    out[i + 3] = Math.fround(la + Math.fround(ba * keep));
    checkResult(out[i], out[i + 1], out[i + 2], out[i + 3], i / CHANNELS);
  }
  return out;
}

/**
 * 预乘 Alpha-Over：out = layer + base · (1 − layerA)，alpha 同式叠加。
 * base 与 layer 都是预乘线性 RGBA；out 可以是 base 本身（就地）。
 * 任何一路出现 NaN / ±Infinity 都抛 VERIFY_PIXEL_NON_FINITE。
 */
export function alphaOver(base, layer, out = base, { pool = null, simd = true } = {}) {
  assertOutput(out, base, layer);
  assertRgba(base, '底图');
  assertRgba(layer, '叠加层');
  assertSameLength(base, layer, '底图', '叠加层');
  if (out.length !== base.length) throw badArgument('输出长度与底图不一致');
  assertPool(pool);
  if (!simd) return alphaOverScalar(base, layer, out);
  const pixels = base.length >> 2;
  if (pixels === 0) return out;

  if (pool?.active) {
    if (pool.ownsBuffer(base) && pool.ownsBuffer(layer) && pool.ownsBuffer(out)) {
      const err = pool.dispatch(POOL_OP_ALPHA_OVER_F32, pixels, { p0: base.byteOffset, p1: layer.byteOffset, p2: out.byteOffset });
      if (err >= 0) throwNonFinitePair(base, layer, err);
      return out;
    }
    const need = (pool.ownsBuffer(base) ? 0 : base.byteLength) + (pool.ownsBuffer(layer) ? 0 : layer.byteLength) + (pool.ownsBuffer(out) ? 0 : out.byteLength) + 256;
    const run = pool.withTempViews(need, () => {
      const b = pool.ownsBuffer(base) ? base : (() => { const v = pool.allocFloat32(base.length); v.set(base); return v; })();
      const l = pool.ownsBuffer(layer) ? layer : (() => { const v = pool.allocFloat32(layer.length); v.set(layer); return v; })();
      const d = pool.ownsBuffer(out) ? out : pool.allocFloat32(out.length);
      const err = pool.dispatch(POOL_OP_ALPHA_OVER_F32, pixels, { p0: b.byteOffset, p1: l.byteOffset, p2: d.byteOffset });
      if (err >= 0) throwNonFinitePair(base, layer, err);
      if (d !== out) out.set(d);
    });
    if (run.ok) return out;
  }

  const ctx = getSingleThreadSimd();
  if (ctx) {
    // 瓦片切分：base 与 out 复用同一块瓦片（就地写入），layer 用另一块，每批 16384 像素（256 KiB×2 = 512 KiB 常驻 L2）
    const chunkPixels = Math.min(16384, Math.floor(ctx.workBytes / 32) & ~15);
    const chunkFloats = chunkPixels * CHANNELS;
    const basePtr = ctx.workOff;
    const layerPtr = (basePtr + chunkFloats * 4 + 63) & ~63;
    const baseIdx = basePtr >> 2;
    const layerIdx = layerPtr >> 2;
    for (let px = 0; px < pixels; px += chunkPixels) {
      const take = Math.min(chunkPixels, pixels - px);
      const off = px * CHANNELS;
      const len = take * CHANNELS;
      ctx.f32.set(base.subarray(off, off + len), baseIdx);
      ctx.f32.set(layer.subarray(off, off + len), layerIdx);
      const err = ctx.exports.alpha_over_f32(basePtr, layerPtr, basePtr, take);
      if (err >= 0) throwNonFinitePair(base, layer, px + err);
      out.set(ctx.f32.subarray(baseIdx, baseIdx + len), off);
    }
    return out;
  }

  return alphaOverScalar(base, layer, out);
}

/** 标量 JS 参考实现（与 WASM SIMD128 encode_srgb8 逐字节完全一致） */
export function encodeSrgb8Scalar(linear, out) {
  assertRgba(linear, '线性像素');
  if (!(out instanceof Uint8Array) || out.length !== linear.length) {
    throw badArgument(`输出必须是长度 ${linear.length} 的 Uint8Array`);
  }
  assertCompatibleViews(linear, out);
  const table = srgb8Lut();
  const invScale = getInvA8ScaleTable();
  const fLast = Math.fround(table.length - 1);
  for (let i = 0; i < linear.length; i += CHANNELS) {
    const r = linear[i], g = linear[i + 1], b = linear[i + 2], a = linear[i + 3];
    if ((r - r) !== 0 || (g - g) !== 0 || (b - b) !== 0 || (a - a) !== 0) throwNonFinite(r, g, b, a, i / CHANNELS);
    let ac = a > 0 ? a : 0;
    ac = ac < 1 ? ac : 1;
    const a8 = Math.fround(Math.fround(ac * 255) + 12582912) - 12582912;
    out[i + 3] = a8;
    const scale = invScale[a8];
    let rr = Math.fround(r * scale); rr = rr > 0 ? rr : 0; rr = rr < fLast ? rr : fLast;
    let gg = Math.fround(g * scale); gg = gg > 0 ? gg : 0; gg = gg < fLast ? gg : fLast;
    let bb = Math.fround(b * scale); bb = bb > 0 ? bb : 0; bb = bb < fLast ? bb : fLast;
    out[i] = table[Math.fround(rr + 12582912) - 12582912];
    out[i + 1] = table[Math.fround(gg + 12582912) - 12582912];
    out[i + 2] = table[Math.fround(bb + 12582912) - 12582912];
  }
  return out;
}

/**
 * 预乘线性 RGBA → 8 位 sRGB 直通 RGBA（Uint8Array）。
 * alpha 写 8 位直通值；颜色按 8 位量化后的 alpha 解预乘，alpha 量化成 0 的像素颜色归 0。
 */
export function encodeSrgb8(linear, out, { pool = null, simd = true } = {}) {
  assertRgba(linear, '线性像素');
  if (!(out instanceof Uint8Array) || out.length !== linear.length) {
    throw badArgument(`输出必须是长度 ${linear.length} 的 Uint8Array`);
  }
  assertCompatibleViews(linear, out);
  assertPool(pool);
  if (!simd) return encodeSrgb8Scalar(linear, out);
  const pixels = linear.length >> 2;
  if (pixels === 0) return out;

  if (pool?.active) {
    if (pool.ownsBuffer(linear) && pool.ownsBuffer(out)) {
      const err = pool.dispatch(POOL_OP_ENCODE_SRGB8, pixels, { p0: linear.byteOffset, p1: out.byteOffset });
      if (err >= 0) throwNonFiniteSingle(linear, err);
      return out;
    }
    const need = (pool.ownsBuffer(linear) ? 0 : linear.byteLength) + (pool.ownsBuffer(out) ? 0 : out.byteLength) + 256;
    const run = pool.withTempViews(need, () => {
      const s = pool.ownsBuffer(linear) ? linear : (() => { const v = pool.allocFloat32(linear.length); v.set(linear); return v; })();
      const d = pool.ownsBuffer(out) ? out : pool.allocUint8(out.length);
      const err = pool.dispatch(POOL_OP_ENCODE_SRGB8, pixels, { p0: s.byteOffset, p1: d.byteOffset });
      if (err >= 0) throwNonFiniteSingle(linear, err);
      if (d !== out) out.set(d);
    });
    if (run.ok) return out;
  }

  const ctx = getSingleThreadSimd();
  if (ctx) {
    ctx.ensureSrgb8(srgb8Lut());
    const chunkPixels = Math.min(16384, Math.floor(ctx.workBytes / 20) & ~15);
    const inPtr = ctx.workOff;
    const outPtr = (inPtr + chunkPixels * 16 + 63) & ~63;
    const inIdx = inPtr >> 2;
    for (let px = 0; px < pixels; px += chunkPixels) {
      const take = Math.min(chunkPixels, pixels - px);
      const off = px * CHANNELS;
      const len = take * CHANNELS;
      ctx.f32.set(linear.subarray(off, off + len), inIdx);
      const err = ctx.exports.encode_srgb8(inPtr, outPtr, ctx.lutSrgb8Off, ctx.invScaleOff, take);
      if (err >= 0) throwNonFiniteSingle(linear, px + err);
      out.set(ctx.u8.subarray(outPtr, outPtr + len), off);
    }
    return out;
  }

  return encodeSrgb8Scalar(linear, out);
}

/** 标量 JS 参考实现（与 WASM SIMD128 alpha_over_srgb8 逐字节完全一致） */
export function alphaOverToSrgb8Scalar(base, layer, out) {
  assertRgba(base, '底图');
  assertRgba(layer, '叠加层');
  assertSameLength(base, layer, '底图', '叠加层');
  if (!(out instanceof Uint8Array) || out.length !== base.length) {
    throw badArgument(`输出必须是长度 ${base.length} 的 Uint8Array`);
  }
  assertCompatibleViews(base, out);
  assertCompatibleViews(layer, out);
  const table = srgb8Lut();
  const invScale = getInvA8ScaleTable();
  const fLast = Math.fround(table.length - 1);
  for (let i = 0; i < base.length; i += CHANNELS) {
    const br = base[i], bg = base[i + 1], bb = base[i + 2], ba = base[i + 3];
    const lr = layer[i], lg = layer[i + 1], lb = layer[i + 2], la = layer[i + 3];
    if ((br - br) !== 0 || (bg - bg) !== 0 || (bb - bb) !== 0 || (ba - ba) !== 0) throwNonFinite(br, bg, bb, ba, i / CHANNELS);
    if ((lr - lr) !== 0 || (lg - lg) !== 0 || (lb - lb) !== 0 || (la - la) !== 0) throwNonFinite(lr, lg, lb, la, i / CHANNELS);
    const keep = Math.fround(1 - la);
    const r = Math.fround(lr + Math.fround(br * keep));
    const g = Math.fround(lg + Math.fround(bg * keep));
    const b = Math.fround(lb + Math.fround(bb * keep));
    const a = Math.fround(la + Math.fround(ba * keep));
    checkResult(r, g, b, a, i / CHANNELS);
    let ac = a > 0 ? a : 0;
    ac = ac < 1 ? ac : 1;
    const a8 = Math.fround(Math.fround(ac * 255) + 12582912) - 12582912;
    out[i + 3] = a8;
    const scale = invScale[a8];
    let rr = Math.fround(r * scale); rr = rr > 0 ? rr : 0; rr = rr < fLast ? rr : fLast;
    let gg = Math.fround(g * scale); gg = gg > 0 ? gg : 0; gg = gg < fLast ? gg : fLast;
    let bbv = Math.fround(b * scale); bbv = bbv > 0 ? bbv : 0; bbv = bbv < fLast ? bbv : fLast;
    out[i] = table[Math.fround(rr + 12582912) - 12582912];
    out[i + 1] = table[Math.fround(gg + 12582912) - 12582912];
    out[i + 2] = table[Math.fround(bbv + 12582912) - 12582912];
  }
  return out;
}

/**
 * 预乘线性叠加后直接编码成 8 位 sRGB：出片链路的热路径。
 * 单遍循环做完叠加与编码，不落中间 Float32 平面；口径与 alphaOver + encodeSrgb8 完全一致
 * （合并结果按 alphaOver 的算式，编码按量化后的 alpha 解预乘）。
 */
export function alphaOverToSrgb8(base, layer, out, { pool = null, simd = true } = {}) {
  assertRgba(base, '底图');
  assertRgba(layer, '叠加层');
  assertSameLength(base, layer, '底图', '叠加层');
  if (!(out instanceof Uint8Array) || out.length !== base.length) {
    throw badArgument(`输出必须是长度 ${base.length} 的 Uint8Array`);
  }
  assertCompatibleViews(base, out);
  assertCompatibleViews(layer, out);
  assertPool(pool);
  if (!simd) return alphaOverToSrgb8Scalar(base, layer, out);
  const pixels = base.length >> 2;
  if (pixels === 0) return out;

  // 多线程共享内存零拷贝路径（传入持久线程池）
  if (pool?.active) {
    if (pool.ownsBuffer(base) && pool.ownsBuffer(layer) && pool.ownsBuffer(out)) {
      const err = pool.dispatch(POOL_OP_ALPHA_OVER_SRGB8, pixels, { p0: base.byteOffset, p1: layer.byteOffset, p2: out.byteOffset });
      if (err >= 0) throwNonFinitePair(base, layer, err);
      return out;
    }
    const need = (pool.ownsBuffer(base) ? 0 : base.byteLength) + (pool.ownsBuffer(layer) ? 0 : layer.byteLength) + (pool.ownsBuffer(out) ? 0 : out.byteLength) + 256;
    const run = pool.withTempViews(need, () => {
      const b = pool.ownsBuffer(base) ? base : (() => { const v = pool.allocFloat32(base.length); v.set(base); return v; })();
      const l = pool.ownsBuffer(layer) ? layer : (() => { const v = pool.allocFloat32(layer.length); v.set(layer); return v; })();
      const d = pool.ownsBuffer(out) ? out : pool.allocUint8(out.length);
      const err = pool.dispatch(POOL_OP_ALPHA_OVER_SRGB8, pixels, { p0: b.byteOffset, p1: l.byteOffset, p2: d.byteOffset });
      if (err >= 0) throwNonFinitePair(base, layer, err);
      if (d !== out) out.set(d);
    });
    if (run.ok) return out;
  }

  // 单线程 WASM SIMD128 L2 瓦片路径
  const ctx = getSingleThreadSimd();
  if (ctx) {
    ctx.ensureSrgb8(srgb8Lut());
    // 每像素需要 16B base + 16B layer + 4B out = 36B；每批 16384 像素 ≈ 576 KiB 驻留 L2
    const chunkPixels = Math.min(16384, Math.floor(ctx.workBytes / 36) & ~15);
    const basePtr = ctx.workOff;
    const layerPtr = (basePtr + chunkPixels * 16 + 63) & ~63;
    const outPtr = (layerPtr + chunkPixels * 16 + 63) & ~63;
    const baseIdx = basePtr >> 2;
    const layerIdx = layerPtr >> 2;
    for (let px = 0; px < pixels; px += chunkPixels) {
      const take = Math.min(chunkPixels, pixels - px);
      const off = px * CHANNELS;
      const len = take * CHANNELS;
      ctx.f32.set(base.subarray(off, off + len), baseIdx);
      ctx.f32.set(layer.subarray(off, off + len), layerIdx);
      const err = ctx.exports.alpha_over_srgb8(basePtr, layerPtr, outPtr, ctx.lutSrgb8Off, ctx.invScaleOff, take);
      if (err >= 0) throwNonFinitePair(base, layer, px + err);
      out.set(ctx.u8.subarray(outPtr, outPtr + len), off);
    }
    return out;
  }

  return alphaOverToSrgb8Scalar(base, layer, out);
}

/** 单像素线性 → sRGB 8 位码值（标量，供单测和核对用） */
export function srgbCode8(linear) {
  if (!Number.isFinite(linear)) throw pixelNonFinite(0, 'R', linear);
  return Math.round(255 * srgbEncode(linear));
}
