// PERF-02：辅助通道（AOV）解交错。交错平面 → 结构体数组（SoA），
// 单遍线性步长直写 Float32Array，不用 filter 闭包；默认 aov 为空时整段 O(1) 跳过。
// 热路径走零依赖 WebAssembly SIMD128（3/4 路单遍 v128 shuffle 转置 + 任意步长零边界检查），
// 传入共享线程池 { pool } 时零拷贝多线程切片执行，同时保留标量 JS 参考实现。
import { assertPositiveInt, badArgument } from './errors.mjs';
import { getSingleThreadSimd } from './simd-wasm.mjs';

const POOL_OP_DEINTERLEAVE_F32 = 6;
const POOL_OP_DEINTERLEAVE3_F32 = 7;
const POOL_OP_DEINTERLEAVE4_F32 = 8;

function validateInterleaved(interleaved, channels) {
  assertPositiveInt(channels, '交错路数');
  if (!(interleaved instanceof Float32Array) && !(interleaved instanceof Uint32Array)) {
    throw badArgument('交错平面必须是 Float32Array 或 Uint32Array');
  }
  if (interleaved.length % channels !== 0) {
    throw badArgument(`交错平面长度 ${interleaved.length} 不是 ${channels} 的整数倍`);
  }
}

/** 输出平面必须是同类型的 TypedArray，且长度与字节数都对得上像素数（P1-8） */
function assertOutPlane(dest, Ctor, pixels, what) {
  if (!(dest instanceof Ctor)) throw badArgument(`${what} 必须是 ${Ctor.name}`);
  if (dest.length !== pixels || dest.byteLength !== pixels * Ctor.BYTES_PER_ELEMENT) {
    throw badArgument(`${what} 长度 ${dest.length}（${dest.byteLength} 字节）与像素数 ${pixels} 不一致`);
  }
}

/** 纯 JS 标量单通道解交错（与 WASM 逐位一致） */
export function deinterleaveChannelScalar(interleaved, channels, at, out) {
  validateInterleaved(interleaved, channels);
  if (!Number.isSafeInteger(at) || at < 0 || at >= channels) throw badArgument(`通道下标 ${at} 超出 [0, ${channels})`);
  const pixels = interleaved.length / channels;
  const Ctor = interleaved instanceof Uint32Array ? Uint32Array : Float32Array;
  const dest = out ?? new Ctor(pixels);
  assertOutPlane(dest, Ctor, pixels, '输出平面');
  for (let i = 0, j = at; i < pixels; i++, j += channels) dest[i] = interleaved[j];
  return dest;
}

/**
 * 从交错平面里取出第 at 路通道，直接写进 out（长度 = 像素数）。
 * interleaved：Float32Array 或 Uint32Array，channels 路交错；at：0 <= at < channels。
 * 不传 out 时按像素数新建一块同类型数组。
 */
export function deinterleaveChannel(interleaved, channels, at, out, { pool = null, simd = true } = {}) {
  validateInterleaved(interleaved, channels);
  if (!Number.isSafeInteger(at) || at < 0 || at >= channels) throw badArgument(`通道下标 ${at} 超出 [0, ${channels})`);
  const pixels = interleaved.length / channels;
  const isU32 = interleaved instanceof Uint32Array;
  const dest = out ?? new (isU32 ? Uint32Array : Float32Array)(pixels);
  assertOutPlane(dest, isU32 ? Uint32Array : Float32Array, pixels, '输出平面');
  if (!simd || pixels === 0) return deinterleaveChannelScalar(interleaved, channels, at, dest);

  if (pool && !pool.closed) {
    if (pool.ownsBuffer(interleaved) && pool.ownsBuffer(dest)) {
      pool.dispatch(POOL_OP_DEINTERLEAVE_F32, pixels, { p0: interleaved.byteOffset, p1: dest.byteOffset, p2: channels, p3: at });
      return dest;
    }
    const need = (pool.ownsBuffer(interleaved) ? 0 : interleaved.byteLength) + (pool.ownsBuffer(dest) ? 0 : dest.byteLength) + 256;
    const run = pool.withTempViews(need, () => {
      const src = pool.ownsBuffer(interleaved) ? interleaved : (() => {
        const v = isU32 ? pool.allocUint32(interleaved.length) : pool.allocFloat32(interleaved.length);
        v.set(interleaved);
        return v;
      })();
      const d = pool.ownsBuffer(dest) ? dest : (isU32 ? pool.allocUint32(pixels) : pool.allocFloat32(pixels));
      pool.dispatch(POOL_OP_DEINTERLEAVE_F32, pixels, { p0: src.byteOffset, p1: d.byteOffset, p2: channels, p3: at });
      if (d !== dest) dest.set(d);
    });
    if (run.ok) return dest;
  }

  const ctx = getSingleThreadSimd();
  if (ctx) {
    const bytesPerPixel = (channels + 1) * 4;
    const chunkPixels = Math.min(16384, Math.floor(ctx.workBytes / bytesPerPixel) & ~15);
    if (chunkPixels >= 16) {
      const srcPtr = ctx.workOff;
      const dstPtr = (srcPtr + chunkPixels * channels * 4 + 63) & ~63;
      const view = isU32 ? ctx.u32 : ctx.f32;
      const srcIdx = srcPtr >> 2;
      const dstIdx = dstPtr >> 2;
      for (let px = 0; px < pixels; px += chunkPixels) {
        const take = Math.min(chunkPixels, pixels - px);
        view.set(interleaved.subarray(px * channels, (px + take) * channels), srcIdx);
        ctx.exports.deinterleave_f32(srcPtr, dstPtr, take, channels, at);
        dest.set(view.subarray(dstIdx, dstIdx + take), px);
      }
      return dest;
    }
  }

  return deinterleaveChannelScalar(interleaved, channels, at, dest);
}

/** 纯 JS 标量多通道解交错 */
export function deinterleaveSoAScalar(interleaved, channels, names = [], out = null) {
  if (!Array.isArray(names)) throw badArgument('通道名必须是数组');
  if (names.length === 0) return {};
  if (names.length > channels) throw badArgument(`通道名个数 ${names.length} 超过交错路数 ${channels}`);
  const result = {};
  for (let c = 0; c < names.length; c++) {
    result[names[c]] = deinterleaveChannelScalar(interleaved, channels, c, out?.[names[c]]);
  }
  return result;
}

/**
 * 一次解出多路通道。names 是通道名数组（按交错顺序），返回 { 名字: Float32Array }。
 * names 为空数组时什么都不做，直接返回空对象（默认 delivery.aov = [] 的零开销路径）。
 * 当 channels===3 且解出 3 路、或 channels===4 且解出 4 路时，走单遍 v128 shuffle 一次读完源平面。
 */
export function deinterleaveSoA(interleaved, channels, names = [], { pool = null, out = null, simd = true } = {}) {
  if (!Array.isArray(names)) throw badArgument('通道名必须是数组');
  if (names.length === 0) return {};
  if (names.length > channels) throw badArgument(`通道名个数 ${names.length} 超过交错路数 ${channels}`);
  validateInterleaved(interleaved, channels);

  const pixels = interleaved.length / channels;
  const isU32 = interleaved instanceof Uint32Array;
  const Ctor = isU32 ? Uint32Array : Float32Array;
  const result = {};
  const planes = new Array(names.length);
  for (let c = 0; c < names.length; c++) {
    const dest = out?.[names[c]] ?? new Ctor(pixels);
    assertOutPlane(dest, Ctor, pixels, `输出通道 ${names[c]}`);
    result[names[c]] = dest;
    planes[c] = dest;
  }

  if (!simd || pixels === 0) {
    for (let c = 0; c < names.length; c++) deinterleaveChannelScalar(interleaved, channels, c, planes[c]);
    return result;
  }

  // 单遍 3 通道或 4 通道 SIMD128 快速路径（把内存读带宽省下 3×–4×）
  if ((channels === 3 && names.length === 3) || (channels === 4 && names.length === 4)) {
    const is3 = channels === 3;
    if (pool && !pool.closed) {
      const allOwned = pool.ownsBuffer(interleaved) && planes.every((p) => pool.ownsBuffer(p));
      if (allOwned) {
        if (is3) {
          pool.dispatch(POOL_OP_DEINTERLEAVE3_F32, pixels, {
            p0: interleaved.byteOffset, p1: planes[0].byteOffset, p2: planes[1].byteOffset, p3: planes[2].byteOffset,
          });
        } else {
          pool.dispatch(POOL_OP_DEINTERLEAVE4_F32, pixels, {
            p0: interleaved.byteOffset, p1: planes[0].byteOffset, p2: planes[1].byteOffset, p3: planes[2].byteOffset, p4: planes[3].byteOffset,
          });
        }
        return result;
      }
      const need = (pool.ownsBuffer(interleaved) ? 0 : interleaved.byteLength)
        + planes.reduce((acc, p) => acc + (pool.ownsBuffer(p) ? 0 : p.byteLength), 0) + 512;
      const run = pool.withTempViews(need, () => {
        const src = pool.ownsBuffer(interleaved) ? interleaved : (() => {
          const v = isU32 ? pool.allocUint32(interleaved.length) : pool.allocFloat32(interleaved.length);
          v.set(interleaved);
          return v;
        })();
        const dsts = planes.map((p) => (pool.ownsBuffer(p) ? p : (isU32 ? pool.allocUint32(pixels) : pool.allocFloat32(pixels))));
        if (is3) {
          pool.dispatch(POOL_OP_DEINTERLEAVE3_F32, pixels, {
            p0: src.byteOffset, p1: dsts[0].byteOffset, p2: dsts[1].byteOffset, p3: dsts[2].byteOffset,
          });
        } else {
          pool.dispatch(POOL_OP_DEINTERLEAVE4_F32, pixels, {
            p0: src.byteOffset, p1: dsts[0].byteOffset, p2: dsts[1].byteOffset, p3: dsts[2].byteOffset, p4: dsts[3].byteOffset,
          });
        }
        for (let c = 0; c < planes.length; c++) {
          if (dsts[c] !== planes[c]) planes[c].set(dsts[c]);
        }
      });
      if (run.ok) return result;
    }

    const ctx = getSingleThreadSimd();
    if (ctx) {
      const bytesPerPixel = channels * 8;
      const chunkPixels = Math.min(16384, Math.floor(ctx.workBytes / bytesPerPixel) & ~15);
      const srcPtr = ctx.workOff;
      const dPtrs = [];
      let cur = (srcPtr + chunkPixels * channels * 4 + 63) & ~63;
      for (let c = 0; c < channels; c++) {
        dPtrs.push(cur);
        cur = (cur + chunkPixels * 4 + 63) & ~63;
      }
      const view = isU32 ? ctx.u32 : ctx.f32;
      const srcIdx = srcPtr >> 2;
      for (let px = 0; px < pixels; px += chunkPixels) {
        const take = Math.min(chunkPixels, pixels - px);
        view.set(interleaved.subarray(px * channels, (px + take) * channels), srcIdx);
        if (is3) {
          ctx.exports.deinterleave3_f32(srcPtr, dPtrs[0], dPtrs[1], dPtrs[2], take);
        } else {
          ctx.exports.deinterleave4_f32(srcPtr, dPtrs[0], dPtrs[1], dPtrs[2], dPtrs[3], take);
        }
        for (let c = 0; c < channels; c++) {
          const idx = dPtrs[c] >> 2;
          planes[c].set(view.subarray(idx, idx + take), px);
        }
      }
      return result;
    }
  }

  for (let c = 0; c < names.length; c++) {
    deinterleaveChannel(interleaved, channels, c, planes[c], { pool, simd });
  }
  return result;
}

/**
 * 交付层 AOV 开关：delivery.aov 为空数组或未给时，整段 O(1) 返回空对象，
 * 不碰像素数组、不分配任何临时内存。
 */
export function deinterleaveAov(interleaved, channels, aov = [], options) {
  if (!aov || aov.length === 0) return {};
  return deinterleaveSoA(interleaved, channels, aov, options);
}
