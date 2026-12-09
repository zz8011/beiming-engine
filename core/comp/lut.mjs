// PERF-01：预烘焙 1D 查找表。线性光 → sRGB 显示编码、场景线性 → 对数整形，
// 一次烘焙、整片复用；既能给 FFmpeg 的 lut1d 当 .cube 用，也能在内存里直接查表。
// 表长默认 4096 点（4097 个采样，含右端点），下标一律先夹到 [0, size]。
// 热路径走零依赖 WebAssembly SIMD128（v128）内核；传入共享线程池 { pool } 时零拷贝多线程切片执行，
// 同时保留与 SIMD128 逐位一致（0 ULP）的纯 JS 标量回退实现。
import { join } from 'node:path';
import { publishBytes } from './atomic-file.mjs';
import { assertCompatibleViews } from './views.mjs';
import { assertPositiveInt, badArgument } from './errors.mjs';
import { getSingleThreadSimd } from './simd-wasm.mjs';

export const LUT_SIZE = 4096;
const POOL_OP_LUT1D_F32 = 1;
const POOL_OP_LUT1D_U8 = 2;

/** 查表前置强验：size 必须是正数且严格小于表长，否则 SIMD 会越界读 / 写 */
function assertLutBounds(lut, Type = Float32Array) {
  const { table, size } = lut;
  if (!(table instanceof Type)) throw badArgument(`查找表必须是 ${Type.name}`);
  if (!Number.isSafeInteger(size) || size <= 0 || size !== table.length - 1) {
    throw badArgument(`查找表点数不合法：size=${size}，table.length=${table.length}`);
  }
}

function nearestIndex(value, scale, bias, size) {
  const scaled = Math.fround(Math.fround(Math.fround(value) * scale) + bias);
  if (!(scaled > 0)) return 0;
  if (scaled >= size) return size;
  const lower = Math.floor(scaled);
  const fraction = scaled - lower;
  return fraction > 0.5 || (fraction === 0.5 && lower % 2 === 1) ? lower + 1 : lower;
}

function assertPlanes(src, out, table, Type) {
  if (!(src instanceof Float32Array) || !(out instanceof Type)) throw badArgument(`查表需要 Float32Array 输入和 ${Type.name} 输出`);
  assertCompatibleViews(src, out);
  assertCompatibleViews(table, out, false);
}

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
  const lo = mid * 2 ** minEv, hi = mid * 2 ** maxEv;
  if (!(lo > 0) || !Number.isFinite(hi) || !(hi > lo)) throw badArgument('对数整形定义域越界');
  const lut = bakeLut1D(value => value, { size });
  const scale = size / (maxEv - minEv);
  return { ...lut, lo, hi, scale, bias: -Math.log2(lo) * scale, logDomain: true };
}

function logPlane(src, dest) {
  for (let index = 0; index < src.length; index++) dest[index] = Math.log2(src[index]);
  return dest;
}

/**
 * 纯 JS 标量参考实现（与 WASM SIMD128 lut1d_f32 在 float32 算术口径下逐位 / 0 ULP 一致）。
 */
export function applyLut1DScalar(src, lut, out, { interpolate = false } = {}) {
  assertLutBounds(lut);
  const { table, size, scale, bias } = lut;
  assertPlanes(src, out, table, Float32Array);
  const n = src.length;
  if (out.length !== n) throw badArgument(`输出长度 ${out.length} 与输入长度 ${n} 不一致`);
  const last = size;
  if (lut.logDomain) src = logPlane(src, out);
  if (!interpolate) {
    const fScale = Math.fround(scale);
    const fBias = Math.fround(bias);
    for (let i = 0; i < n; i++) {
      out[i] = table[nearestIndex(src[i], fScale, fBias, size)];
    }
    return out;
  }
  for (let i = 0; i < n; i++) {
    let v = src[i] * scale + bias;
    // NaN 归 0、上界夹住：与批量路径及 lookupLut1D 完全同口径
    v = v > 0 ? v : 0;
    v = v < last ? v : last;
    const at = Math.floor(v);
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
  assertLutBounds(lutU8, Uint8Array);
  const { table, size, scale, bias } = lutU8;
  assertPlanes(src, out, table, Uint8Array);
  const n = src.length;
  if (!(out instanceof Uint8Array) || out.length !== n) {
    throw badArgument(`输出必须是长度 ${n} 的 Uint8Array`);
  }
  const fScale = Math.fround(scale);
  const fBias = Math.fround(bias);
  if (lutU8.logDomain) src = logPlane(src, new Float32Array(n));
  for (let i = 0; i < n; i++) {
    out[i] = table[nearestIndex(src[i], fScale, fBias, size)];
  }
  return out;
}

/**
 * 整条平面的 8 位查表：Float32Array → Uint8Array（WASM SIMD128 lut1d_u8 + 可选持久线程池）。
 */
export function applyLut1DU8(src, lutU8, out, { pool = null, simd = true } = {}) {
  assertLutBounds(lutU8, Uint8Array);
  const { table, size, scale, bias } = lutU8;
  assertPlanes(src, out, table, Uint8Array);
  const n = src.length;
  if (!(out instanceof Uint8Array) || out.length !== n) {
    throw badArgument(`输出必须是长度 ${n} 的 Uint8Array`);
  }
  if (!simd) {
    return applyLut1DU8Scalar(src, lutU8, out);
  }
  if (lutU8.logDomain) return applyLut1DU8(logPlane(src, new Float32Array(n)), { ...lutU8, logDomain: false }, out, { pool });
  if (pool?.active) {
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
  if (ctx && ctx.ensureLut1dU8(table)) {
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
  assertLutBounds(lut);
  const { table, size, scale, bias } = lut;
  assertPlanes(src, out, table, Float32Array);
  const n = src.length;
  if (out.length !== n) throw badArgument(`输出长度 ${out.length} 与输入长度 ${n} 不一致`);
  if (interpolate || !simd) {
    return applyLut1DScalar(src, lut, out, { interpolate });
  }
  if (lut.logDomain) return applyLut1D(logPlane(src, out), { ...lut, logDomain: false }, out, { pool });
  if (n === 0) return out;

  // 多线程共享内存零拷贝路径（传入持久线程池）
  if (pool?.active) {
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

/** 单点查表（标量口径，测试与报告用）：NaN 归 0，非插值分支与批量路径同为 ties-to-even 舍入 */
export function lookupLut1D(x, lut, { interpolate = true } = {}) {
  assertLutBounds(lut);
  const { table, size, scale, bias } = lut;
  if (lut.logDomain) x = Math.fround(Math.log2(Math.fround(x)));
  if (!interpolate) return table[nearestIndex(x, Math.fround(scale), Math.fround(bias), size)];
  let v = Math.fround(x) * scale + bias;
  v = v > 0 ? v : 0;
  v = v < size ? v : size;
  const at = Math.floor(v);
  const frac = v - at;
  const next = at < size ? at + 1 : size;
  return Math.fround(table[at] + (table[next] - table[at]) * frac);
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
 * 声明点数与实际输出行数严格一致（都是 table.length，含右端点）；定义域不是 [0, 1] 时
 * 显式写出 DOMAIN_MIN / DOMAIN_MAX，否则 FFmpeg 会把 shaper 表当成 [0, 1] 误采样。
 * 数值用 toPrecision(9) 写，保留 float32 精度且不出现科学计数法之外的怪写法。
 */
export function toCube1D(lut, { title = 'beiming 1D LUT' } = {}) {
  assertLutBounds(lut);
  const { table, lo = 0, hi = 1 } = lut;
  if (!(table?.length >= 2)) throw badArgument(`.cube 1D 表至少要 2 个采样点，给的是 ${table?.length}`);
  if (table.length > 65536) throw badArgument(`FFmpeg lut1d 的 .cube 表最多支持 65536 个采样点，给的是 ${table.length}`);
  if (!Number.isFinite(lo) || !Number.isFinite(hi) || !(hi > lo)) throw badArgument(`查找表定义域不合法：[${lo}, ${hi}]`);
  const lines = [`TITLE "${String(title).replace(/["\r\n]/g, ' ')}"`, `LUT_1D_SIZE ${table.length}`];
  if (lo !== 0 || hi !== 1) {
    const d = (v) => Number(v.toPrecision(9));
    lines.push(`DOMAIN_MIN ${d(lo)} ${d(lo)} ${d(lo)}`, `DOMAIN_MAX ${d(hi)} ${d(hi)} ${d(hi)}`);
  }
  for (let i = 0; i < table.length; i++) {
    const value = lut.logDomain ? lookupLut1D(lo + (hi - lo) * i / lut.size, lut) : table[i];
    const v = Number(value.toPrecision(9));
    lines.push(`${v} ${v} ${v}`);
  }
  return `${lines.join('\n')}\n`;
}

/**
 * 在当次交付的私有工作目录里原子写出一张 .cube：
 * randomBytes 唯一随机后缀 + open('wx') 独占创建 + rename 原子替换，绝不碰进程间共享的固定路径。
 * 目录由调用方（交付 work 目录）拥有并在交付结束时一并清理。
 */
export function writeCube1DFile(dir, lut, { title = 'beiming 1D LUT', name = 'lut.cube' } = {}) {
  if (typeof dir !== 'string' || dir.length === 0 || dir.includes('\0')) throw badArgument('写 .cube 需要一个私有工作目录');
  if (typeof name !== 'string' || name.length === 0 || name.includes('\0') || /[\\/]/.test(name)) throw badArgument(`.cube 文件名不合法：${name}`);
  const content = toCube1D(lut, { title });
  const target = join(dir, name);
  publishBytes(target, Buffer.from(content));
  return target;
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
