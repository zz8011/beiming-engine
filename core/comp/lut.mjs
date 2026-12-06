// PERF-01：预烘焙 1D 查找表。线性光 → sRGB 显示编码、场景线性 → 对数整形，
// 一次烘焙、整片复用；既能给 FFmpeg 的 lut1d 当 .cube 用，也能在内存里直接查表。
// 表长默认 4096 点（4097 个采样，含右端点），下标一律先夹到 [0, size]。
// 热路径走零依赖 WebAssembly SIMD128（v128）内核；传入共享线程池 { pool } 时零拷贝多线程切片执行，
// 同时保留与 SIMD128 逐位一致（0 ULP）的纯 JS 标量回退实现。
import { assertPositiveInt, badArgument } from './errors.mjs';
import { getSingleThreadSimd } from './simd-wasm.mjs';

export const LUT_SIZE = 4096;
const POOL_OP_LUT1D_F32 = 1;
const POOL_OP_LUT1D_U8 = 2;

/** sRGB 分段编码（IEC 61966-2-1），输入先夹到 [0, 1] */
export function srgbEncode(x) {
  const c = x < 0 ? 0 : x > 1 ? 1 : x;
  return c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055;
}

/** 对数整形的同一公式：y = clip((log2(max(x, ε) / mid) − minEv) / (maxEv − minEv), 0, 1)，ε = mid·2^(minEv−1) */
export function shaperValue(x, shaper) {
  const { minEv, maxEv, mid } = resolveShaper(shaper);
  const eps = mid * 2 ** (minEv - 1);
  return Math.min(1, Math.max(0, (Math.log2(Math.max(x, eps) / mid) - minEv) / (maxEv - minEv)));
}

function resolveShaper(shaper) {
  if (!shaper || typeof shaper !== 'object') throw badArgument('对数整形参数 shaper 必须是 { minEv, maxEv, mid }');
  const hasEv = shaper.minEv !== undefined || shaper.maxEv !== undefined || shaper.mid !== undefined;
  const { minEv, maxEv, mid } = hasEv ? shaper : { minEv: shaper.minStops, maxEv: shaper.maxStops, mid: shaper.midGray };
  if (![minEv, maxEv, mid].every(Number.isFinite) || !(maxEv > minEv) || !(mid > 0)) {
    throw badArgument(`对数整形参数不合法：要求 maxEv > minEv、mid > 0，给的是 ${JSON.stringify(shaper)}`);
  }
  return { minEv, maxEv, mid };
}

/**
 * 烘焙一张 1D 表：fn 在 [lo, hi] 上等距采样 size+1 次。
 * 返回 { table: Float32Array(size+1), size, lo, hi, scale, bias }，scale/bias 把输入直接换成下标。
 */
export function bakeLut1D(fn, { size = LUT_SIZE, lo = 0, hi = 1 } = {}) {
  assertPositiveInt(size, '查找表点数');
  if (!Number.isFinite(lo) || !Number.isFinite(hi) || !(hi > lo)) throw badArgument(`查找表定义域不合法：[${lo}, ${hi}]`);
  if (typeof fn !== 'function') throw badArgument('查找表烘焙需要一个函数');
  const table = new Float32Array(size + 1);
  const step = (hi - lo) / size;
  for (let i = 0; i <= size; i++) table[i] = fn(lo + i * step);
  return { table, size, lo, hi, scale: size / (hi - lo), bias: -lo * (size / (hi - lo)) };
}

/** 线性 → sRGB 显示编码表（定义域 [0, 1]） */
export function bakeSrgbLut({ size = LUT_SIZE } = {}) {
  return bakeLut1D(srgbEncode, { size, lo: 0, hi: 1 });
}

/**
 * 场景线性 → 对数整形表。定义域取 [mid·2^minEv, mid·2^maxEv]：
 * 低于下界的值在公式里本来就被夹成 0，高于上界被夹成 1，所以两端外推与原公式一致。
 */
export function bakeShaperLut(shaper, { size = LUT_SIZE } = {}) {
  const { minEv, maxEv, mid } = resolveShaper(shaper);
  return bakeLut1D((x) => shaperValue(x, { minEv, maxEv, mid }), { size, lo: mid * 2 ** minEv, hi: mid * 2 ** maxEv });
}

/**
 * 纯 JS 标量参考实现（与 WASM SIMD128 lut1d_f32 在 float32 算术口径下逐位 / 0 ULP 一致）。
 */
export function applyLut1DScalar(src, lut, out, { interpolate = false } = {}) {
  const { table, size, scale, bias } = lut;
  const n = src.length;
  if (out.length !== n) throw badArgument(`输出长度 ${out.length} 与输入长度 ${n} 不一致`);
  const last = size;
  if (!interpolate) {
    const fScale = Math.fround(scale);
    const fBias = Math.fround(bias);
    const fLast = Math.fround(last);
    for (let i = 0; i < n; i++) {
      let v = Math.fround(Math.fround(Math.fround(src[i]) * fScale) + fBias);
      // v > 0 ? v : 0 同时把 NaN 归 0，与 WASM f32x4.pmax(0, v) 逐位一致；
      // Math.fround(v + 12582912) - 12582912 与 WASM IEEE-754 魔术数舍入逐位一致（0 ULP）
      v = v > 0 ? v : 0;
      v = v < fLast ? v : fLast;
      out[i] = table[Math.fround(v + 12582912) - 12582912];
    }
    return out;
  }
  for (let i = 0; i < n; i++) {
    let v = src[i] * scale + bias;
    v = v < 0 ? 0 : v > last ? last : v;
    const at = v | 0;
    const frac = v - at;
    const next = at < last ? at + 1 : last;
    out[i] = table[at] + (table[next] - table[at]) * frac;
  }
  return out;
}

/**
 * 纯 JS 标量 8 位查表参考实现（与 WASM SIMD128 lut1d_u8 逐字节一致）。
 */
export function applyLut1DU8Scalar(src, lutU8, out) {
  const { table, size, scale, bias } = lutU8;
  const n = src.length;
  if (!(out instanceof Uint8Array) || out.length !== n) {
    throw badArgument(`输出必须是长度 ${n} 的 Uint8Array`);
  }
  const fScale = Math.fround(scale);
  const fBias = Math.fround(bias);
  const fLast = Math.fround(size);
  for (let i = 0; i < n; i++) {
    let v = Math.fround(Math.fround(Math.fround(src[i]) * fScale) + fBias);
    v = v > 0 ? v : 0;
    v = v < fLast ? v : fLast;
    out[i] = table[Math.fround(v + 12582912) - 12582912];
  }
  return out;
}

/**
 * 整条平面的 8 位查表：Float32Array → Uint8Array（WASM SIMD128 lut1d_u8 + 可选持久线程池）。
 */
export function applyLut1DU8(src, lutU8, out, { pool = null, simd = true } = {}) {
  const { table, size, scale, bias } = lutU8;
  const n = src.length;
  if (!(out instanceof Uint8Array) || out.length !== n) {
    throw badArgument(`输出必须是长度 ${n} 的 Uint8Array`);
  }
  if (!simd || !(src instanceof Float32Array) || !(table instanceof Uint8Array)) {
    return applyLut1DU8Scalar(src, lutU8, out);
  }
  if (pool && !pool.closed) {
    const lutOff = pool.loadLut1dU8(table);
    if (lutOff >= 0) {
      if (pool.ownsBuffer(src) && pool.ownsBuffer(out)) {
        pool.dispatch(POOL_OP_LUT1D_U8, n, { p0: src.byteOffset, p1: lutOff, p2: out.byteOffset, f0: size, f1: scale, f2: bias });
        return out;
      }
      const need = n * 4 + n + 256;
      const run = pool.withTempViews(need, () => {
        const s = pool.ownsBuffer(src) ? src : (() => { const v = pool.allocFloat32(n); v.set(src); return v; })();
        const d = pool.ownsBuffer(out) ? out : pool.allocUint8(n);
        pool.dispatch(POOL_OP_LUT1D_U8, n, { p0: s.byteOffset, p1: lutOff, p2: d.byteOffset, f0: size, f1: scale, f2: bias });
        if (d !== out) out.set(d);
      });
      if (run.ok) return out;
    }
  }
  const ctx = getSingleThreadSimd();
  if (ctx && table.byteLength <= ctx.workOff - ctx.lut1dOff) {
    if (ctx.lastLutRef !== table) {
      ctx.u8.set(table, ctx.lut1dOff);
      ctx.lastLutRef = table;
    }
    // 单块 L2 热瓦片：最多 65536 floats（256 KiB 输入 + 64 KiB 输出）
    const chunkElems = Math.min(65536, Math.floor(ctx.workBytes / 5) & ~15);
    const srcPtr = ctx.workOff;
    const outPtr = (srcPtr + chunkElems * 4 + 63) & ~63;
    const srcIdx = srcPtr >> 2;
    for (let pos = 0; pos < n; pos += chunkElems) {
      const take = Math.min(chunkElems, n - pos);
      ctx.f32.set(src.subarray(pos, pos + take), srcIdx);
      ctx.exports.lut1d_u8(srcPtr, ctx.lut1dOff, outPtr, take, size, scale, bias);
      out.set(ctx.u8.subarray(outPtr, outPtr + take), pos);
    }
    return out;
  }
  return applyLut1DU8Scalar(src, lutU8, out);
}

/**
 * 整条平面的查表：src 的每个采样按 scale/bias 换成下标、夹住、取表值写进 out。
 * interpolate=false 默认走 WASM SIMD128（或传入 { pool } 走持久共享内存多线程）；
 * interpolate=true 走相邻两点线性插值；out 与 src 长度必须相同，两者可以是同一块内存（就地）。
 */
export function applyLut1D(src, lut, out, { interpolate = false, pool = null, simd = true } = {}) {
  const { table, size, scale, bias } = lut;
  const n = src.length;
  if (out.length !== n) throw badArgument(`输出长度 ${out.length} 与输入长度 ${n} 不一致`);
  if (interpolate || !simd || !(src instanceof Float32Array) || !(out instanceof Float32Array)) {
    return applyLut1DScalar(src, lut, out, { interpolate });
  }
  if (n === 0) return out;

  // 多线程共享内存零拷贝路径（传入持久线程池）
  if (pool && !pool.closed) {
    const lutOff = pool.loadLut1dF32(table);
    if (lutOff >= 0) {
      if (pool.ownsBuffer(src) && pool.ownsBuffer(out)) {
        pool.dispatch(POOL_OP_LUT1D_F32, n, { p0: src.byteOffset, p1: lutOff, p2: out.byteOffset, f0: size, f1: scale, f2: bias });
        return out;
      }
      const need = (pool.ownsBuffer(src) ? 0 : n * 4) + (pool.ownsBuffer(out) ? 0 : n * 4) + 256;
      const run = pool.withTempViews(need, () => {
        const s = pool.ownsBuffer(src) ? src : (() => { const v = pool.allocFloat32(n); v.set(src); return v; })();
        const d = pool.ownsBuffer(out) ? out : pool.allocFloat32(n);
        pool.dispatch(POOL_OP_LUT1D_F32, n, { p0: s.byteOffset, p1: lutOff, p2: d.byteOffset, f0: size, f1: scale, f2: bias });
        if (d !== out) out.set(d);
      });
      if (run.ok) return out;
    }
  }

  // 单线程 WASM SIMD128 L2 瓦片路径（就地复用同一 256 KiB 热瓦片，省去双份缓存占用）
  const ctx = getSingleThreadSimd();
  if (ctx && ctx.ensureLut1d(table)) {
    const chunkElems = Math.min(65536, (ctx.workBytes >> 2) & ~15);
    const tilePtr = ctx.workOff;
    const tileIdx = tilePtr >> 2;
    for (let pos = 0; pos < n; pos += chunkElems) {
      const take = Math.min(chunkElems, n - pos);
      ctx.f32.set(src.subarray(pos, pos + take), tileIdx);
      ctx.exports.lut1d_f32(tilePtr, ctx.lut1dOff, tilePtr, take, size, scale, bias);
      out.set(ctx.f32.subarray(tileIdx, tileIdx + take), pos);
    }
    return out;
  }

  return applyLut1DScalar(src, lut, out, { interpolate: false });
}

/** 单点查表（标量口径，测试与报告用） */
export function lookupLut1D(x, lut, { interpolate = true } = {}) {
  const { table, size, scale, bias } = lut;
  let v = x * scale + bias;
  v = v < 0 ? 0 : v > size ? size : v;
  if (!interpolate) return table[Math.round(v)];
  const at = v | 0;
  const frac = v - at;
  const next = at < size ? at + 1 : size;
  return table[at] + (table[next] - table[at]) * frac;
}

/** 4096 点 sRGB 表的最大绝对误差（对着解析式量，给报告与单测用） */
export function lutMaxError(lut, fn, { samples = 4096 } = {}) {
  const { lo, hi } = lut;
  let worst = 0;
  for (let i = 0; i <= samples; i++) {
    const x = lo + ((hi - lo) * i) / samples;
    worst = Math.max(worst, Math.abs(lookupLut1D(x, lut) - fn(x)));
  }
  return worst;
}

/**
 * .cube 1D 文本（FFmpeg lut1d 直接吃）。每行三个相同的值，按 R/G/B 三路分别查同一张表。
 * 数值用 toPrecision(9) 写，保留 float32 精度且不出现科学计数法之外的怪写法。
 */
export function toCube1D(lut, { title = 'beiming 1D LUT' } = {}) {
  const { table, size } = lut;
  const lines = [`TITLE "${String(title).replace(/["\r\n]/g, ' ')}"`, `LUT_1D_SIZE ${size}`];
  for (let i = 0; i <= size; i++) {
    const v = Number(table[i].toPrecision(9));
    lines.push(`${v} ${v} ${v}`);
  }
  return `${lines.join('\n')}\n`;
}

/** lut1d 滤镜串（路径按 FFmpeg 滤镜图转义） */
export function lut1dFilter(cubePath, { interp = 'linear' } = {}) {
  return `lut1d=file=${escapeFilterValue(cubePath)}:interp=${interp}`;
}

/**
 * 滤镜选项值的两级转义：先选项级（\ ' : = 与空白），再滤镜图级（\ ' [ ] , ; 与空白）。
 * 口径与旧合成路径完全一致，路径里有空格、冒号、逗号、引号都能原样传给 FFmpeg。
 */
export function escapeFilterValue(value) {
  const level1 = String(value).replace(/[\\':= \t\r\n]/g, (c) => `\\${c}`);
  return level1.replace(/[\\'[\],; \t\r\n]/g, (c) => `\\${c}`);
}
