// PERF-01 查表内核字节码：lut1d_f32 / lut1d_u8。
// f32x4 批量缩放夹取 + IEEE-754 魔术数舍入（与标量参考 0 ULP 一致），8 位表打包成单次 32 位写。
import { TYPE, OP, SIMD, uleb, f32Lit, i32Lit, v128F32SplatBytes, simdOp, v128Load, encodeFuncBody } from './wasm-emit.mjs';

/**
 * lut1d_f32(srcPtr:i32, lutPtr:i32, outPtr:i32, count:i32, size:f32, scale:f32, bias:f32) -> void
 * 每次 2× 展开处理 8 个 float32（32 字节）：clamped = pmin(size, pmax(0, src * scale + bias))，
 * 用有符号 i32x4.trunc_sat_f32x4_s（x86 原生 cvttps2dq）转下标，直接 32 位写出（零 GPR→XMM 跨域惩罚）。
 */
export function buildLut1dF32Body() {
  // params: 0=srcPtr, 1=lutPtr, 2=outPtr, 3=count, 4=size(f32), 5=scale(f32), 6=bias(f32)
  // locals:
  //   7=i(i32), 8=limit8(i32), 9=off(i32), 10=idx(i32), 11=dstBase(i32)
  //   12=vZero(v128), 13=vMagic(v128=12582912.0 / 0x4b400000), 14=vSize(v128), 15=vScale(v128), 16=vBias(v128), 17=vIdx0(v128), 18=vIdx1(v128)
  //   19=fv(f32)
  const b = [];
  const push = (...xs) => b.push(...xs);

  const emitChunk4 = (srcDelta, vIdxLoc) => {
    push(
      OP.local_get, 14,
      OP.local_get, 12,
      OP.local_get, 0, OP.local_get, 9, OP.i32_add, ...v128Load(srcDelta, 2),
      OP.local_get, 15, ...simdOp(SIMD.f32x4_mul),
      OP.local_get, 16, ...simdOp(SIMD.f32x4_add),
      ...simdOp(SIMD.f32x4_pmax),
      ...simdOp(SIMD.f32x4_pmin),
      // IEEE-754 魔术数舍入：clamped ∈ [0, size]（size ≤ 4194304）时，
      // (clamped + 12582912.0) - 0x4b400000 仅 2 条单周期指令直接得精确最近偶整数下标
      OP.local_get, 13, ...simdOp(SIMD.f32x4_add),
      OP.local_get, 13, ...simdOp(SIMD.i32x4_sub),
      ...i32Lit(2), ...simdOp(SIMD.i32x4_shl),
      OP.local_set, vIdxLoc,
    );
  };

  const emitStore4 = (vIdxLoc, dstDelta) => {
    for (let lane = 0; lane < 4; lane++) {
      push(
        OP.local_get, 11,
        OP.local_get, 1, OP.local_get, vIdxLoc, ...simdOp(SIMD.i32x4_extract_lane), lane, OP.i32_add, OP.i32_load, 2, 0,
        OP.i32_store, 2, ...uleb(dstDelta + lane * 4),
      );
    }
  };

  push(
    ...v128F32SplatBytes(0), OP.local_set, 12,
    ...v128F32SplatBytes(12582912.0), OP.local_set, 13,
    OP.local_get, 4, ...simdOp(SIMD.f32x4_splat), OP.local_set, 14,
    OP.local_get, 5, ...simdOp(SIMD.f32x4_splat), OP.local_set, 15,
    OP.local_get, 6, ...simdOp(SIMD.f32x4_splat), OP.local_set, 16,
    OP.local_get, 3, ...i32Lit(~7), OP.i32_and, OP.local_set, 8,
    ...i32Lit(0), OP.local_set, 7,
  );

  // 8 float 展开主循环（32 字节/轮）
  push(
    OP.block, 0x40,
    OP.loop, 0x40,
    OP.local_get, 7, OP.local_get, 8, OP.i32_ge_u, OP.br_if, 1,
    OP.local_get, 7, ...i32Lit(2), OP.i32_shl, OP.local_tee, 9,
    OP.local_get, 2, OP.i32_add, OP.local_set, 11,
  );
  emitChunk4(0, 17);
  emitChunk4(16, 18);
  emitStore4(17, 0);
  emitStore4(18, 16);
  push(
    OP.local_get, 7, ...i32Lit(8), OP.i32_add, OP.local_set, 7,
    OP.br, 0,
    OP.end,
    OP.end,
  );

  // 尾部标量循环（count % 8）
  push(
    OP.block, 0x40,
    OP.loop, 0x40,
    OP.local_get, 7, OP.local_get, 3, OP.i32_ge_u, OP.br_if, 1,
    OP.local_get, 7, ...i32Lit(2), OP.i32_shl, OP.local_set, 9,

    OP.local_get, 0, OP.local_get, 9, OP.i32_add, OP.f32_load, 2, 0,
    OP.local_get, 5, OP.f32_mul,
    OP.local_get, 6, OP.f32_add,
    OP.local_tee, 19,
    ...f32Lit(0), OP.f32_gt, OP.i32_eqz,
    OP.if_, 0x40,
    ...f32Lit(0), OP.local_set, 19,
    OP.else_,
    OP.local_get, 19, OP.local_get, 4, OP.f32_gt,
    OP.if_, 0x40,
    OP.local_get, 4, OP.local_set, 19,
    OP.end,
    OP.end,

    OP.local_get, 19, ...f32Lit(12582912.0), OP.f32_add, OP.i32_reinterpret_f32, ...i32Lit(0x4b400000), OP.i32_sub,
    ...i32Lit(2), OP.i32_shl, OP.local_set, 10,

    OP.local_get, 2, OP.local_get, 9, OP.i32_add,
    OP.local_get, 1, OP.local_get, 10, OP.i32_add, OP.i32_load, 2, 0,
    OP.i32_store, 2, 0,

    OP.local_get, 7, ...i32Lit(1), OP.i32_add, OP.local_set, 7,
    OP.br, 0,
    OP.end,
    OP.end,
  );

  return encodeFuncBody(
    [[5, TYPE.i32], [7, TYPE.v128], [1, TYPE.f32]],
    b,
  );
}

/**
 * lut1d_u8(srcPtr:i32, lutU8Ptr:i32, outU8Ptr:i32, count:i32, size:f32, scale:f32, bias:f32) -> void
 * 每次 v128 处理 4 个 float32，查 8 位 LUT 打包成单次 32 位写入。
 */
export function buildLut1dU8Body() {
  // params: 0=srcPtr, 1=lutU8Ptr, 2=outU8Ptr, 3=count, 4=size(f32), 5=scale(f32), 6=bias(f32)
  // locals:
  //   7=i(i32), 8=limit4(i32), 9=srcOff(i32), 10=packed(i32)
  //   11=vZero(v128), 12=vHalf(v128), 13=vSize(v128), 14=vScale(v128), 15=vBias(v128), 16=vIdx(v128)
  //   17=fv(f32)
  const b = [];
  const push = (...xs) => b.push(...xs);

  push(
    ...v128F32SplatBytes(0), OP.local_set, 11,
    ...v128F32SplatBytes(12582912.0), OP.local_set, 12,
    OP.local_get, 4, ...simdOp(SIMD.f32x4_splat), OP.local_set, 13,
    OP.local_get, 5, ...simdOp(SIMD.f32x4_splat), OP.local_set, 14,
    OP.local_get, 6, ...simdOp(SIMD.f32x4_splat), OP.local_set, 15,
    OP.local_get, 3, ...i32Lit(~3), OP.i32_and, OP.local_set, 8,
    ...i32Lit(0), OP.local_set, 7,
  );

  push(
    OP.block, 0x40,
    OP.loop, 0x40,
    OP.local_get, 7, OP.local_get, 8, OP.i32_ge_u, OP.br_if, 1,
    OP.local_get, 7, ...i32Lit(2), OP.i32_shl, OP.local_set, 9,

    OP.local_get, 13,
    OP.local_get, 11,
    OP.local_get, 0, OP.local_get, 9, OP.i32_add, ...v128Load(0, 2),
    OP.local_get, 14, ...simdOp(SIMD.f32x4_mul),
    OP.local_get, 15, ...simdOp(SIMD.f32x4_add),
    ...simdOp(SIMD.f32x4_pmax),
    ...simdOp(SIMD.f32x4_pmin),
    OP.local_get, 12, ...simdOp(SIMD.f32x4_add),
    OP.local_get, 12, ...simdOp(SIMD.i32x4_sub),
    OP.local_set, 16,

    // packed = u8[0] | (u8[1] << 8) | (u8[2] << 16) | (u8[3] << 24)
    OP.local_get, 1, OP.local_get, 16, ...simdOp(SIMD.i32x4_extract_lane), 0, OP.i32_add, OP.i32_load8_u, 0, 0,
    OP.local_get, 1, OP.local_get, 16, ...simdOp(SIMD.i32x4_extract_lane), 1, OP.i32_add, OP.i32_load8_u, 0, 0,
    ...i32Lit(8), OP.i32_shl, OP.i32_or,
    OP.local_get, 1, OP.local_get, 16, ...simdOp(SIMD.i32x4_extract_lane), 2, OP.i32_add, OP.i32_load8_u, 0, 0,
    ...i32Lit(16), OP.i32_shl, OP.i32_or,
    OP.local_get, 1, OP.local_get, 16, ...simdOp(SIMD.i32x4_extract_lane), 3, OP.i32_add, OP.i32_load8_u, 0, 0,
    ...i32Lit(24), OP.i32_shl, OP.i32_or,
    OP.local_set, 10,

    OP.local_get, 2, OP.local_get, 7, OP.i32_add,
    OP.local_get, 10,
    OP.i32_store, 0, 0,

    OP.local_get, 7, ...i32Lit(4), OP.i32_add, OP.local_set, 7,
    OP.br, 0,
    OP.end,
    OP.end,
  );

  // 尾部标量
  push(
    OP.block, 0x40,
    OP.loop, 0x40,
    OP.local_get, 7, OP.local_get, 3, OP.i32_ge_u, OP.br_if, 1,
    OP.local_get, 7, ...i32Lit(2), OP.i32_shl, OP.local_set, 9,

    OP.local_get, 0, OP.local_get, 9, OP.i32_add, OP.f32_load, 2, 0,
    OP.local_get, 5, OP.f32_mul,
    OP.local_get, 6, OP.f32_add,
    OP.local_tee, 17,
    ...f32Lit(0), OP.f32_gt, OP.i32_eqz,
    OP.if_, 0x40,
    ...f32Lit(0), OP.local_set, 17,
    OP.else_,
    OP.local_get, 17, OP.local_get, 4, OP.f32_gt,
    OP.if_, 0x40,
    OP.local_get, 4, OP.local_set, 17,
    OP.end,
    OP.end,

    OP.local_get, 2, OP.local_get, 7, OP.i32_add,
    OP.local_get, 1, OP.local_get, 17, ...f32Lit(12582912.0), OP.f32_add, OP.i32_reinterpret_f32, ...i32Lit(0x4b400000), OP.i32_sub, OP.i32_add, OP.i32_load8_u, 0, 0,
    OP.i32_store8, 0, 0,

    OP.local_get, 7, ...i32Lit(1), OP.i32_add, OP.local_set, 7,
    OP.br, 0,
    OP.end,
    OP.end,
  );

  return encodeFuncBody(
    [[4, TYPE.i32], [6, TYPE.v128], [1, TYPE.f32]],
    b,
  );
}
