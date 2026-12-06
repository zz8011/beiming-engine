// PERF-02 解交错内核字节码：deinterleave_f32 / deinterleave3_f32 / deinterleave4_f32。
// 任意步长零边界检查直写，3/4 路走单遍 v128 shuffle 转置。
import { TYPE, OP, i32Lit, v128Load, v128Store, shuffle32, encodeFuncBody } from './wasm-emit.mjs';

/**
 * deinterleave_f32(srcPtr:i32, dstPtr:i32, pixelCount:i32, channels:i32, at:i32) -> void
 * 通用任意步长单路解交错（4 像素展开，无边界检查，Float32 与 Uint32 位型通用）。
 */
export function buildDeinterleaveF32Body() {
  // params: 0=srcPtr, 1=dstPtr, 2=pixelCount, 3=channels, 4=at
  // locals: 5=src(i32), 6=dst(i32), 7=end4(i32), 8=end(i32), 9=stride(i32), 10=s2(i32), 11=s3(i32), 12=s4(i32)
  const b = [];
  const push = (...xs) => b.push(...xs);

  push(
    OP.local_get, 3, ...i32Lit(2), OP.i32_shl, OP.local_tee, 9, // stride = channels * 4
    ...i32Lit(1), OP.i32_shl, OP.local_set, 10, // s2 = stride * 2
    OP.local_get, 9, OP.local_get, 10, OP.i32_add, OP.local_set, 11, // s3 = stride * 3
    OP.local_get, 10, ...i32Lit(1), OP.i32_shl, OP.local_set, 12, // s4 = stride * 4

    OP.local_get, 0, OP.local_get, 4, ...i32Lit(2), OP.i32_shl, OP.i32_add, OP.local_set, 5,
    OP.local_get, 1, OP.local_set, 6,
    OP.local_get, 1, OP.local_get, 2, ...i32Lit(~3), OP.i32_and, ...i32Lit(2), OP.i32_shl, OP.i32_add, OP.local_set, 7,
    OP.local_get, 1, OP.local_get, 2, ...i32Lit(2), OP.i32_shl, OP.i32_add, OP.local_set, 8,

    OP.block, 0x40,
    OP.loop, 0x40,
    OP.local_get, 6, OP.local_get, 7, OP.i32_ge_u, OP.br_if, 1,

    OP.local_get, 6, OP.local_get, 5, OP.i32_load, 2, 0, OP.i32_store, 2, 0,
    OP.local_get, 6, OP.local_get, 5, OP.local_get, 9, OP.i32_add, OP.i32_load, 2, 0, OP.i32_store, 2, 4,
    OP.local_get, 6, OP.local_get, 5, OP.local_get, 10, OP.i32_add, OP.i32_load, 2, 0, OP.i32_store, 2, 8,
    OP.local_get, 6, OP.local_get, 5, OP.local_get, 11, OP.i32_add, OP.i32_load, 2, 0, OP.i32_store, 2, 12,

    OP.local_get, 5, OP.local_get, 12, OP.i32_add, OP.local_set, 5,
    OP.local_get, 6, ...i32Lit(16), OP.i32_add, OP.local_set, 6,
    OP.br, 0,
    OP.end,
    OP.end,

    OP.block, 0x40,
    OP.loop, 0x40,
    OP.local_get, 6, OP.local_get, 8, OP.i32_ge_u, OP.br_if, 1,
    OP.local_get, 6, OP.local_get, 5, OP.i32_load, 2, 0, OP.i32_store, 2, 0,
    OP.local_get, 5, OP.local_get, 9, OP.i32_add, OP.local_set, 5,
    OP.local_get, 6, ...i32Lit(4), OP.i32_add, OP.local_set, 6,
    OP.br, 0,
    OP.end,
    OP.end,
  );

  return encodeFuncBody([[8, TYPE.i32]], b);
}

/**
 * deinterleave3_f32(srcPtr:i32, d0:i32, d1:i32, d2:i32, pixelCount:i32) -> void
 * 单遍 3 通道 SIMD128 解交错：每轮读 3 个 v128（4 个 RGB 像素 = 48 字节），6 次 shuffle 直接写出 3 个连续 v128。
 */
export function buildDeinterleave3F32Body() {
  // params: 0=srcPtr, 1=d0, 2=d1, 3=d2, 4=pixelCount
  // locals:
  //   5=p(i32), 6=limit4(i32), 7=srcOff(i32), 8=dstOff(i32)
  //   9=v0, 10=v1, 11=v2, 12=t0, 13=t1, 14=t2
  const b = [];
  const push = (...xs) => b.push(...xs);

  push(
    OP.local_get, 4, ...i32Lit(~3), OP.i32_and, OP.local_set, 6,
    ...i32Lit(0), OP.local_set, 5,
    ...i32Lit(0), OP.local_set, 7,
    ...i32Lit(0), OP.local_set, 8,

    OP.block, 0x40,
    OP.loop, 0x40,
    OP.local_get, 5, OP.local_get, 6, OP.i32_ge_u, OP.br_if, 1,

    // v0=[R0,G0,B0,R1], v1=[G1,B1,R2,G2], v2=[B2,R3,G3,B3]
    OP.local_get, 0, OP.local_get, 7, OP.i32_add, ...v128Load(0, 2), OP.local_set, 9,
    OP.local_get, 0, OP.local_get, 7, OP.i32_add, ...v128Load(16, 2), OP.local_set, 10,
    OP.local_get, 0, OP.local_get, 7, OP.i32_add, ...v128Load(32, 2), OP.local_set, 11,

    // t0 = [R0, R1, G0, G1]
    OP.local_get, 9, OP.local_get, 10, ...shuffle32(0, 3, 1, 4), OP.local_set, 12,
    // t1 = [R2, R3, G2, G3]
    OP.local_get, 10, OP.local_get, 11, ...shuffle32(2, 5, 3, 6), OP.local_set, 13,
    // d0 = [R0, R1, R2, R3]
    OP.local_get, 1, OP.local_get, 8, OP.i32_add,
    OP.local_get, 12, OP.local_get, 13, ...shuffle32(0, 1, 4, 5),
    ...v128Store(0, 2),
    // d1 = [G0, G1, G2, G3]
    OP.local_get, 2, OP.local_get, 8, OP.i32_add,
    OP.local_get, 12, OP.local_get, 13, ...shuffle32(2, 3, 6, 7),
    ...v128Store(0, 2),
    // t2 = [B0, B1, _, _], d2 = [B0, B1, B2, B3]
    OP.local_get, 9, OP.local_get, 10, ...shuffle32(2, 5, 0, 0), OP.local_set, 14,
    OP.local_get, 3, OP.local_get, 8, OP.i32_add,
    OP.local_get, 14, OP.local_get, 11, ...shuffle32(0, 1, 4, 7),
    ...v128Store(0, 2),

    OP.local_get, 5, ...i32Lit(4), OP.i32_add, OP.local_set, 5,
    OP.local_get, 7, ...i32Lit(48), OP.i32_add, OP.local_set, 7,
    OP.local_get, 8, ...i32Lit(16), OP.i32_add, OP.local_set, 8,
    OP.br, 0,
    OP.end,
    OP.end,

    // 尾部标量
    OP.block, 0x40,
    OP.loop, 0x40,
    OP.local_get, 5, OP.local_get, 4, OP.i32_ge_u, OP.br_if, 1,
    OP.local_get, 1, OP.local_get, 8, OP.i32_add, OP.local_get, 0, OP.local_get, 7, OP.i32_add, OP.i32_load, 2, 0, OP.i32_store, 2, 0,
    OP.local_get, 2, OP.local_get, 8, OP.i32_add, OP.local_get, 0, OP.local_get, 7, OP.i32_add, OP.i32_load, 2, 4, OP.i32_store, 2, 0,
    OP.local_get, 3, OP.local_get, 8, OP.i32_add, OP.local_get, 0, OP.local_get, 7, OP.i32_add, OP.i32_load, 2, 8, OP.i32_store, 2, 0,
    OP.local_get, 5, ...i32Lit(1), OP.i32_add, OP.local_set, 5,
    OP.local_get, 7, ...i32Lit(12), OP.i32_add, OP.local_set, 7,
    OP.local_get, 8, ...i32Lit(4), OP.i32_add, OP.local_set, 8,
    OP.br, 0,
    OP.end,
    OP.end,
  );

  return encodeFuncBody([[4, TYPE.i32], [6, TYPE.v128]], b);
}

/**
 * deinterleave4_f32(srcPtr:i32, d0:i32, d1:i32, d2:i32, d3:i32, pixelCount:i32) -> void
 * 单遍 4 通道 SIMD128 4×4 矩阵转置解交错（64 字节 = 4 像素 RGBA → 4 个连续 v128）。
 */
export function buildDeinterleave4F32Body() {
  // params: 0=srcPtr, 1=d0, 2=d1, 3=d2, 4=d3, 5=pixelCount
  // locals:
  //   6=p(i32), 7=limit4(i32), 8=srcOff(i32), 9=dstOff(i32)
  //   10=v0, 11=v1, 12=v2, 13=v3, 14=t0, 15=t1, 16=t2, 17=t3
  const b = [];
  const push = (...xs) => b.push(...xs);

  push(
    OP.local_get, 5, ...i32Lit(~3), OP.i32_and, OP.local_set, 7,
    ...i32Lit(0), OP.local_set, 6,
    ...i32Lit(0), OP.local_set, 8,
    ...i32Lit(0), OP.local_set, 9,

    OP.block, 0x40,
    OP.loop, 0x40,
    OP.local_get, 6, OP.local_get, 7, OP.i32_ge_u, OP.br_if, 1,

    OP.local_get, 0, OP.local_get, 8, OP.i32_add, ...v128Load(0, 2), OP.local_set, 10,
    OP.local_get, 0, OP.local_get, 8, OP.i32_add, ...v128Load(16, 2), OP.local_set, 11,
    OP.local_get, 0, OP.local_get, 8, OP.i32_add, ...v128Load(32, 2), OP.local_set, 12,
    OP.local_get, 0, OP.local_get, 8, OP.i32_add, ...v128Load(48, 2), OP.local_set, 13,

    OP.local_get, 10, OP.local_get, 11, ...shuffle32(0, 4, 1, 5), OP.local_set, 14, // [R0,R1,G0,G1]
    OP.local_get, 12, OP.local_get, 13, ...shuffle32(0, 4, 1, 5), OP.local_set, 15, // [R2,R3,G2,G3]
    OP.local_get, 10, OP.local_get, 11, ...shuffle32(2, 6, 3, 7), OP.local_set, 16, // [B0,B1,A0,A1]
    OP.local_get, 12, OP.local_get, 13, ...shuffle32(2, 6, 3, 7), OP.local_set, 17, // [B2,B3,A2,A3]

    OP.local_get, 1, OP.local_get, 9, OP.i32_add, OP.local_get, 14, OP.local_get, 15, ...shuffle32(0, 1, 4, 5), ...v128Store(0, 2),
    OP.local_get, 2, OP.local_get, 9, OP.i32_add, OP.local_get, 14, OP.local_get, 15, ...shuffle32(2, 3, 6, 7), ...v128Store(0, 2),
    OP.local_get, 3, OP.local_get, 9, OP.i32_add, OP.local_get, 16, OP.local_get, 17, ...shuffle32(0, 1, 4, 5), ...v128Store(0, 2),
    OP.local_get, 4, OP.local_get, 9, OP.i32_add, OP.local_get, 16, OP.local_get, 17, ...shuffle32(2, 3, 6, 7), ...v128Store(0, 2),

    OP.local_get, 6, ...i32Lit(4), OP.i32_add, OP.local_set, 6,
    OP.local_get, 8, ...i32Lit(64), OP.i32_add, OP.local_set, 8,
    OP.local_get, 9, ...i32Lit(16), OP.i32_add, OP.local_set, 9,
    OP.br, 0,
    OP.end,
    OP.end,

    OP.block, 0x40,
    OP.loop, 0x40,
    OP.local_get, 6, OP.local_get, 5, OP.i32_ge_u, OP.br_if, 1,
    OP.local_get, 1, OP.local_get, 9, OP.i32_add, OP.local_get, 0, OP.local_get, 8, OP.i32_add, OP.i32_load, 2, 0, OP.i32_store, 2, 0,
    OP.local_get, 2, OP.local_get, 9, OP.i32_add, OP.local_get, 0, OP.local_get, 8, OP.i32_add, OP.i32_load, 2, 4, OP.i32_store, 2, 0,
    OP.local_get, 3, OP.local_get, 9, OP.i32_add, OP.local_get, 0, OP.local_get, 8, OP.i32_add, OP.i32_load, 2, 8, OP.i32_store, 2, 0,
    OP.local_get, 4, OP.local_get, 9, OP.i32_add, OP.local_get, 0, OP.local_get, 8, OP.i32_add, OP.i32_load, 2, 12, OP.i32_store, 2, 0,
    OP.local_get, 6, ...i32Lit(1), OP.i32_add, OP.local_set, 6,
    OP.local_get, 8, ...i32Lit(16), OP.i32_add, OP.local_set, 8,
    OP.local_get, 9, ...i32Lit(4), OP.i32_add, OP.local_set, 9,
    OP.br, 0,
    OP.end,
    OP.end,
  );

  return encodeFuncBody([[4, TYPE.i32], [8, TYPE.v128]], b);
}
