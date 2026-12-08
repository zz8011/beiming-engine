// PERF-05 + INV-02 合成内核字节码：alpha_over_f32 / alpha_over_srgb8 / encode_srgb8。
// (x - x) 位检精确拦截 NaN/±Infinity 并返回首个违规像素下标；无分支查反预乘表与 sRGB8 表。
import { TYPE, OP, SIMD, uleb, i32Lit, v128F32SplatBytes, simdOp, v128Load, v128Load32Splat, v128Store, shuffle32, encodeFuncBody } from './wasm-emit.mjs';

// wasm-emit.mjs 的 SIMD 子操作码表没有这两项（该文件不在本切片的写入围栏内），
// 按 WebAssembly SIMD128 规范在此就地发射：
//   i32x4.eq       = 0x37 (55) —— 已在 SIMD 表中，直接用 SIMD.i32x4_eq
//   i32x4.all_true = 0xa3 (163)
const SIMD_I32X4_ALL_TRUE = 163;

/** 四个 i32 车道均为 255 的 v128 常量（用于判整组量化 alpha 是否全部不透明） */
const V128_I32_255 = [
  OP.simd, ...uleb(SIMD.v128_const),
  255, 0, 0, 0, 255, 0, 0, 0, 255, 0, 0, 0, 255, 0, 0, 0,
];

/**
 * 辅助：发射检测 1 个 v128 向量是否含 NaN / ±Infinity 的表达式（压栈 v128 掩码）。
 * 利用 IEEE 754 精确恒等式：在 WASM 唯一的 roundTiesToEven 舍入下，
 * 任何有限 float32（含 ±0、次正规数、±3.4e38）满足 (x - x) === +0.0（全 0 位），
 * 而 NaN / +Infinity / -Infinity 满足 (x - x) === NaN（非 0 位），
 * 比位掩码+比较少一半指令且省下 1 个常驻 XMM 寄存器。
 */
function emitNonFiniteMask(vecLocal) {
  return [
    OP.local_get, vecLocal,
    OP.local_get, vecLocal,
    ...simdOp(SIMD.f32x4_sub),
  ];
}

/**
 * alpha_over_f32(basePtr:i32, layerPtr:i32, outPtr:i32, pixelCount:i32) -> i32
 * 返回 -1 表示全部有限；若任意像素出现 NaN / ±Infinity，立即返回首个违规像素下标（>= 0）。
 * 4 像素流式展开（低 XMM 寄存器压力、零栈溢出），热路径每 4 像素仅 1 次 v128.any_true 分支。
 */
export function buildAlphaOverF32Body() {
  // params: 0=basePtr, 1=layerPtr, 2=outPtr, 3=pixelCount
  // locals:
  //   4=p(i32), 5=limit4(i32), 6=off(i32)
  //   7=vOne(v128), 8=vb(v128), 9=vl(v128), 10=vBad(v128)
  //   11=r0, 12=r1, 13=r2, 14=r3
  const b = [];
  const push = (...xs) => b.push(...xs);

  const emitLoadCheckComposite = (byteOff, resLoc, first) => {
    push(
      OP.local_get, 0, OP.local_get, 6, OP.i32_add, ...v128Load(byteOff, 2), OP.local_set, 8,
      OP.local_get, 1, OP.local_get, 6, OP.i32_add, ...v128Load(byteOff, 2), OP.local_set, 9,
      OP.local_get, 9,
      OP.local_get, 8,
      OP.local_get, 7,
      OP.local_get, 9, OP.local_get, 9, ...shuffle32(3, 3, 3, 3),
      ...simdOp(SIMD.f32x4_sub),
      ...simdOp(SIMD.f32x4_mul),
      ...simdOp(SIMD.f32x4_add),
      OP.local_set, resLoc,
      ...emitNonFiniteMask(resLoc),
      ...(first ? [] : [OP.local_get, 10, ...simdOp(SIMD.v128_or)]),
      OP.local_set, 10,
    );
  };

  // 冷路径：命中非有限后按顺序精确定位 4 像素中首个违规下标
  const emitColdScanReturn = (delta) => {
    push(
      ...emitNonFiniteMask(11 + delta),
      ...simdOp(SIMD.v128_any_true),
      OP.if_, 0x40,
      OP.local_get, 4, ...(delta ? [...i32Lit(delta), OP.i32_add] : []),
      OP.ret,
      OP.end,
    );
  };

  push(
    ...v128F32SplatBytes(1.0), OP.local_set, 7,
    OP.local_get, 3, ...i32Lit(~3), OP.i32_and, OP.local_set, 5,
    ...i32Lit(0), OP.local_set, 4,
  );

  // 4 像素展开主循环（仅占 8 个 XMM 寄存器，零溢出）
  push(
    OP.block, 0x40,
    OP.loop, 0x40,
    OP.local_get, 4, OP.local_get, 5, OP.i32_ge_u, OP.br_if, 1,
    OP.local_get, 4, ...i32Lit(4), OP.i32_shl, OP.local_set, 6,
  );
  emitLoadCheckComposite(0, 11, true);
  emitLoadCheckComposite(16, 12, false);
  emitLoadCheckComposite(32, 13, false);
  emitLoadCheckComposite(48, 14, false);
  push(
    OP.local_get, 10, ...simdOp(SIMD.v128_any_true),
    OP.if_, 0x40,
  );
  emitColdScanReturn(0);
  emitColdScanReturn(1);
  emitColdScanReturn(2);
  push(OP.local_get, 4, ...i32Lit(3), OP.i32_add, OP.ret, OP.end);

  for (let k = 0; k < 4; k++) {
    push(
      OP.local_get, 2, OP.local_get, 6, OP.i32_add,
      OP.local_get, 11 + k,
      ...v128Store(k * 16, 2),
    );
  }

  push(
    OP.local_get, 4, ...i32Lit(4), OP.i32_add, OP.local_set, 4,
    OP.br, 0,
    OP.end,
    OP.end,
  );

  // 尾部单像素循环
  push(
    OP.block, 0x40,
    OP.loop, 0x40,
    OP.local_get, 4, OP.local_get, 3, OP.i32_ge_u, OP.br_if, 1,
    OP.local_get, 4, ...i32Lit(4), OP.i32_shl, OP.local_set, 6,
  );
  emitLoadCheckComposite(0, 11, true);
  push(
    OP.local_get, 10, ...simdOp(SIMD.v128_any_true),
    OP.if_, 0x40,
    OP.local_get, 4, OP.ret,
    OP.end,
    OP.local_get, 2, OP.local_get, 6, OP.i32_add,
    OP.local_get, 11,
    ...v128Store(0, 2),
    OP.local_get, 4, ...i32Lit(1), OP.i32_add, OP.local_set, 4,
    OP.br, 0,
    OP.end,
    OP.end,
    ...i32Lit(-1),
  );

  return encodeFuncBody(
    [[3, TYPE.i32], [8, TYPE.v128]],
    b,
  );
}

/**
 * alpha_over_srgb8(basePtr:i32, layerPtr:i32, outU8Ptr:i32, lutU8Ptr:i32, invScalePtr:i32, pixelCount:i32) -> i32
 * 返回 -1 表示全部有限；若任意像素出现 NaN / ±Infinity，立即返回首个违规像素下标（>= 0）。
 * 12 个活跃 XMM 寄存器（彻底消除 x86_64 栈溢出）+ 4 像素流式非有限检测 +
 * 4 像素合并单次 v128 算 a8 + 原生 cvttps2dq + 无分支 256 项反预乘表 + 4096 点 sRGB8 表 + 单次 32 位打包写。
 */
export function buildAlphaOverSrgb8Body() {
  // params: 0=basePtr, 1=layerPtr, 2=outU8Ptr, 3=lutU8Ptr, 4=invScalePtr, 5=pixelCount
  // locals:
  //   6=p(i32), 7=limit4(i32), 8=inOff(i32), 9=outBase(i32), 10=a8(i32), 11=packed(i32)
  //   12=vZero, 13=vOne, 14=vHalf, 15=v255, 16=vLast
  //   17=vb(vIdx), 18=vl, 19=vBad(vA8)
  //   20=r0, 21=r1, 22=r2, 23=r3, 24=vI255（i32 车道全 255 的常量）
  const b = [];
  const push = (...xs) => b.push(...xs);

  const emitLoadCheckComposite = (byteOff, resLoc, first) => {
    push(
      OP.local_get, 0, OP.local_get, 8, OP.i32_add, ...v128Load(byteOff, 2), OP.local_set, 17,
      OP.local_get, 1, OP.local_get, 8, OP.i32_add, ...v128Load(byteOff, 2), OP.local_set, 18,
      OP.local_get, 18,
      OP.local_get, 17,
      OP.local_get, 13,
      OP.local_get, 18, OP.local_get, 18, ...shuffle32(3, 3, 3, 3),
      ...simdOp(SIMD.f32x4_sub),
      ...simdOp(SIMD.f32x4_mul),
      ...simdOp(SIMD.f32x4_add),
      OP.local_set, resLoc,
      ...emitNonFiniteMask(resLoc),
      ...(first ? [] : [OP.local_get, 19, ...simdOp(SIMD.v128_or)]),
      OP.local_set, 19,
    );
  };

  const emitColdScanReturn = (delta) => {
    push(
      ...emitNonFiniteMask(20 + delta),
      ...simdOp(SIMD.v128_any_true),
      OP.if_, 0x40,
      OP.local_get, 6, ...(delta ? [...i32Lit(delta), OP.i32_add] : []),
      OP.ret,
      OP.end,
    );
  };

  // 已知 vA8 向量中第 lane 路的量化 alpha，对 resLoc 做无分支反预乘 + IEEE-754 魔术数舍入 + sRGB8 查表 + 32 位写出
  // opaque=true：整组 vA8 全为 255，invScale=4096.0（即 vLast），直接复用该常量即可，避免查表。
  const emitEncodeWithA8Lane = (resLoc, a8Lane, outByteDelta, opaque = false) => {
    push(
      ...(opaque ? [] : [
        OP.local_get, 19, ...simdOp(SIMD.i32x4_extract_lane), a8Lane,
        OP.local_set, 10,
      ]),

      OP.local_get, 16,
      OP.local_get, 12,
      OP.local_get, resLoc,
      ...(opaque ? [OP.local_get, 16] : [
        OP.local_get, 4, OP.local_get, 10, ...i32Lit(2), OP.i32_shl, OP.i32_add, ...v128Load32Splat(0, 2),
      ]),
      ...simdOp(SIMD.f32x4_mul),
      ...simdOp(SIMD.f32x4_pmax),
      ...simdOp(SIMD.f32x4_pmin),
      OP.local_get, 14, ...simdOp(SIMD.f32x4_add),
      OP.local_get, 14, ...simdOp(SIMD.i32x4_sub),
      OP.local_set, 17,

      OP.local_get, 3, OP.local_get, 17, ...simdOp(SIMD.i32x4_extract_lane), 0, OP.i32_add, OP.i32_load8_u, 0, 0,
      OP.local_get, 3, OP.local_get, 17, ...simdOp(SIMD.i32x4_extract_lane), 1, OP.i32_add, OP.i32_load8_u, 0, 0,
      ...i32Lit(8), OP.i32_shl, OP.i32_or,
      OP.local_get, 3, OP.local_get, 17, ...simdOp(SIMD.i32x4_extract_lane), 2, OP.i32_add, OP.i32_load8_u, 0, 0,
      ...i32Lit(16), OP.i32_shl, OP.i32_or,
      OP.local_get, 10, ...i32Lit(24), OP.i32_shl, OP.i32_or,
      OP.local_set, 11,

      OP.local_get, 9,
      OP.local_get, 11,
      OP.i32_store, 0, ...uleb(outByteDelta),
    );
  };

  push(
    ...v128F32SplatBytes(0.0), OP.local_set, 12,
    ...v128F32SplatBytes(1.0), OP.local_set, 13,
    ...v128F32SplatBytes(12582912.0), OP.local_set, 14,
    ...v128F32SplatBytes(255.0), OP.local_set, 15,
    ...v128F32SplatBytes(4096.0), OP.local_set, 16,
    ...V128_I32_255, OP.local_set, 24,
    OP.local_get, 5, ...i32Lit(~3), OP.i32_and, OP.local_set, 7,
    ...i32Lit(0), OP.local_set, 6,
  );

  // 4 像素流式展开主循环（仅占 12 个 XMM 寄存器，彻底无栈溢出，零 trunc_sat 饱和模拟指令）
  push(
    OP.block, 0x40,
    OP.loop, 0x40,
    OP.local_get, 6, OP.local_get, 7, OP.i32_ge_u, OP.br_if, 1,
    OP.local_get, 6, ...i32Lit(4), OP.i32_shl, OP.local_set, 8,
    OP.local_get, 2, OP.local_get, 6, ...i32Lit(2), OP.i32_shl, OP.i32_add, OP.local_set, 9,
  );
  emitLoadCheckComposite(0, 20, true);
  emitLoadCheckComposite(16, 21, false);
  emitLoadCheckComposite(32, 22, false);
  emitLoadCheckComposite(48, 23, false);

  push(
    OP.local_get, 19, ...simdOp(SIMD.v128_any_true),
    OP.if_, 0x40,
  );
  emitColdScanReturn(0);
  emitColdScanReturn(1);
  emitColdScanReturn(2);
  push(OP.local_get, 6, ...i32Lit(3), OP.i32_add, OP.ret, OP.end);

  // 打包 4 个像素的 alpha → 单次 SIMD 魔术数舍入算完 4 个 a8（复用 local 19）
  push(
    OP.local_get, 13,
    OP.local_get, 12,
    OP.local_get, 20, OP.local_get, 21, ...shuffle32(3, 7, 3, 7),
    OP.local_get, 22, OP.local_get, 23, ...shuffle32(3, 7, 3, 7),
    ...shuffle32(0, 1, 4, 5),
    ...simdOp(SIMD.f32x4_pmax),
    ...simdOp(SIMD.f32x4_pmin),
    OP.local_get, 15, ...simdOp(SIMD.f32x4_mul),
    OP.local_get, 14, ...simdOp(SIMD.f32x4_add),
    OP.local_get, 14, ...simdOp(SIMD.i32x4_sub),
    OP.local_set, 19,
  );

  // 整组 4 个像素量化 alpha 全为 255（完全不透明）→ 走常驻常数快路径：
  // invScale[255] 精确等于 4096.0（= vLast），因此可省掉 4 次 extract_lane + 4 次 load32_splat 表查，
  // 结果与逐车道查表路径 0 ULP 完全一致。
  push(
    OP.local_get, 19,
    OP.local_get, 24,
    ...simdOp(SIMD.i32x4_eq),
    ...simdOp(SIMD_I32X4_ALL_TRUE),
    OP.if_, 0x40,
    ...i32Lit(255), OP.local_set, 10,
  );
  emitEncodeWithA8Lane(20, 0, 0, true);
  emitEncodeWithA8Lane(21, 1, 4, true);
  emitEncodeWithA8Lane(22, 2, 8, true);
  emitEncodeWithA8Lane(23, 3, 12, true);
  push(OP.else_);
  emitEncodeWithA8Lane(20, 0, 0);
  emitEncodeWithA8Lane(21, 1, 4);
  emitEncodeWithA8Lane(22, 2, 8);
  emitEncodeWithA8Lane(23, 3, 12);
  push(OP.end);

  push(
    OP.local_get, 6, ...i32Lit(4), OP.i32_add, OP.local_set, 6,
    OP.br, 0,
    OP.end,
    OP.end,
  );

  // 尾部单像素循环
  push(
    OP.block, 0x40,
    OP.loop, 0x40,
    OP.local_get, 6, OP.local_get, 5, OP.i32_ge_u, OP.br_if, 1,
    OP.local_get, 6, ...i32Lit(4), OP.i32_shl, OP.local_set, 8,
    OP.local_get, 2, OP.local_get, 6, ...i32Lit(2), OP.i32_shl, OP.i32_add, OP.local_set, 9,
  );
  emitLoadCheckComposite(0, 20, true);
  push(
    OP.local_get, 19, ...simdOp(SIMD.v128_any_true),
    OP.if_, 0x40,
    OP.local_get, 6, OP.ret,
    OP.end,
    OP.local_get, 13,
    OP.local_get, 12,
    OP.local_get, 20,
    ...simdOp(SIMD.f32x4_pmax),
    ...simdOp(SIMD.f32x4_pmin),
    OP.local_get, 15, ...simdOp(SIMD.f32x4_mul),
    OP.local_get, 14, ...simdOp(SIMD.f32x4_add),
    OP.local_get, 14, ...simdOp(SIMD.i32x4_sub),
    OP.local_set, 19,
  );
  emitEncodeWithA8Lane(20, 3, 0);
  push(
    OP.local_get, 6, ...i32Lit(1), OP.i32_add, OP.local_set, 6,
    OP.br, 0,
    OP.end,
    OP.end,
    ...i32Lit(-1),
  );

  return encodeFuncBody(
    [[6, TYPE.i32], [13, TYPE.v128]],
    b,
  );
}

/**
 * encode_srgb8(linearPtr:i32, outU8Ptr:i32, lutU8Ptr:i32, invScalePtr:i32, pixelCount:i32) -> i32
 * 预乘线性 RGBA → 8 位 sRGB 直通 RGBA，返回 -1 或首个非有限像素下标。
 */
export function buildEncodeSrgb8Body() {
  // params: 0=linearPtr, 1=outU8Ptr, 2=lutU8Ptr, 3=invScalePtr, 4=pixelCount
  // locals:
  //   5=p(i32), 6=limit4(i32), 7=inOff(i32), 8=outBase(i32), 9=a8(i32), 10=packed(i32)
  //   11=vZero, 12=vOne, 13=vHalf, 14=v255, 15=vLast
  //   16=v0, 17=v1, 18=v2, 19=v3, 20=vA8, 21=vIdx, 22=vI255（i32 车道全 255 的常量）
  const b = [];
  const push = (...xs) => b.push(...xs);

  const emitReturnIfBad = (vLoc, delta) => {
    push(
      ...emitNonFiniteMask(vLoc),
      ...simdOp(SIMD.v128_any_true),
      OP.if_, 0x40,
      OP.local_get, 5, ...(delta ? [...i32Lit(delta), OP.i32_add] : []),
      OP.ret,
      OP.end,
    );
  };

  // opaque=true：整组 vA8 全为 255，直接复用 vLast=4096.0（= invScale[255]），免查表且 0 ULP 等价
  const emitEncodeWithA8Lane = (vLoc, a8Lane, outByteDelta, opaque = false) => {
    push(
      ...(opaque ? [] : [
        OP.local_get, 20, ...simdOp(SIMD.i32x4_extract_lane), a8Lane,
        OP.local_set, 9,
      ]),

      OP.local_get, 15,
      OP.local_get, 11,
      OP.local_get, vLoc,
      ...(opaque ? [OP.local_get, 15] : [
        OP.local_get, 3, OP.local_get, 9, ...i32Lit(2), OP.i32_shl, OP.i32_add, ...v128Load32Splat(0, 2),
      ]),
      ...simdOp(SIMD.f32x4_mul),
      ...simdOp(SIMD.f32x4_pmax),
      ...simdOp(SIMD.f32x4_pmin),
      OP.local_get, 13, ...simdOp(SIMD.f32x4_add),
      OP.local_get, 13, ...simdOp(SIMD.i32x4_sub),
      OP.local_set, 21,

      OP.local_get, 2, OP.local_get, 21, ...simdOp(SIMD.i32x4_extract_lane), 0, OP.i32_add, OP.i32_load8_u, 0, 0,
      OP.local_get, 2, OP.local_get, 21, ...simdOp(SIMD.i32x4_extract_lane), 1, OP.i32_add, OP.i32_load8_u, 0, 0,
      ...i32Lit(8), OP.i32_shl, OP.i32_or,
      OP.local_get, 2, OP.local_get, 21, ...simdOp(SIMD.i32x4_extract_lane), 2, OP.i32_add, OP.i32_load8_u, 0, 0,
      ...i32Lit(16), OP.i32_shl, OP.i32_or,
      OP.local_get, 9, ...i32Lit(24), OP.i32_shl, OP.i32_or,
      OP.local_set, 10,

      OP.local_get, 8,
      OP.local_get, 10,
      OP.i32_store, 0, ...uleb(outByteDelta),
    );
  };

  push(
    ...v128F32SplatBytes(0.0), OP.local_set, 11,
    ...v128F32SplatBytes(1.0), OP.local_set, 12,
    ...v128F32SplatBytes(12582912.0), OP.local_set, 13,
    ...v128F32SplatBytes(255.0), OP.local_set, 14,
    ...v128F32SplatBytes(4096.0), OP.local_set, 15,
    ...V128_I32_255, OP.local_set, 22,
    OP.local_get, 4, ...i32Lit(~3), OP.i32_and, OP.local_set, 6,
    ...i32Lit(0), OP.local_set, 5,
  );

  push(
    OP.block, 0x40,
    OP.loop, 0x40,
    OP.local_get, 5, OP.local_get, 6, OP.i32_ge_u, OP.br_if, 1,
    OP.local_get, 5, ...i32Lit(4), OP.i32_shl, OP.local_set, 7,
    OP.local_get, 1, OP.local_get, 5, ...i32Lit(2), OP.i32_shl, OP.i32_add, OP.local_set, 8,

    OP.local_get, 0, OP.local_get, 7, OP.i32_add, ...v128Load(0, 2), OP.local_set, 16,
    OP.local_get, 0, OP.local_get, 7, OP.i32_add, ...v128Load(16, 2), OP.local_set, 17,
    OP.local_get, 0, OP.local_get, 7, OP.i32_add, ...v128Load(32, 2), OP.local_set, 18,
    OP.local_get, 0, OP.local_get, 7, OP.i32_add, ...v128Load(48, 2), OP.local_set, 19,

    ...emitNonFiniteMask(16),
    ...emitNonFiniteMask(17), ...simdOp(SIMD.v128_or),
    ...emitNonFiniteMask(18), ...simdOp(SIMD.v128_or),
    ...emitNonFiniteMask(19), ...simdOp(SIMD.v128_or),
    ...simdOp(SIMD.v128_any_true),
    OP.if_, 0x40,
  );
  emitReturnIfBad(16, 0);
  emitReturnIfBad(17, 1);
  emitReturnIfBad(18, 2);
  push(OP.local_get, 5, ...i32Lit(3), OP.i32_add, OP.ret, OP.end);

  push(
    OP.local_get, 12,
    OP.local_get, 11,
    OP.local_get, 16, OP.local_get, 17, ...shuffle32(3, 7, 3, 7),
    OP.local_get, 18, OP.local_get, 19, ...shuffle32(3, 7, 3, 7),
    ...shuffle32(0, 1, 4, 5),
    ...simdOp(SIMD.f32x4_pmax),
    ...simdOp(SIMD.f32x4_pmin),
    OP.local_get, 14, ...simdOp(SIMD.f32x4_mul),
    OP.local_get, 13, ...simdOp(SIMD.f32x4_add),
    OP.local_get, 13, ...simdOp(SIMD.i32x4_sub),
    OP.local_set, 20,
  );

  // 整组 4 个像素量化 alpha 全为 255（完全不透明）→ 常驻常数快路径（invScale[255] === 4096.0 === vLast）
  push(
    OP.local_get, 20,
    OP.local_get, 22,
    ...simdOp(SIMD.i32x4_eq),
    ...simdOp(SIMD_I32X4_ALL_TRUE),
    OP.if_, 0x40,
    ...i32Lit(255), OP.local_set, 9,
  );
  emitEncodeWithA8Lane(16, 0, 0, true);
  emitEncodeWithA8Lane(17, 1, 4, true);
  emitEncodeWithA8Lane(18, 2, 8, true);
  emitEncodeWithA8Lane(19, 3, 12, true);
  push(OP.else_);
  emitEncodeWithA8Lane(16, 0, 0);
  emitEncodeWithA8Lane(17, 1, 4);
  emitEncodeWithA8Lane(18, 2, 8);
  emitEncodeWithA8Lane(19, 3, 12);
  push(OP.end);

  push(
    OP.local_get, 5, ...i32Lit(4), OP.i32_add, OP.local_set, 5,
    OP.br, 0,
    OP.end,
    OP.end,
  );

  push(
    OP.block, 0x40,
    OP.loop, 0x40,
    OP.local_get, 5, OP.local_get, 4, OP.i32_ge_u, OP.br_if, 1,
    OP.local_get, 5, ...i32Lit(4), OP.i32_shl, OP.local_set, 7,
    OP.local_get, 1, OP.local_get, 5, ...i32Lit(2), OP.i32_shl, OP.i32_add, OP.local_set, 8,
    OP.local_get, 0, OP.local_get, 7, OP.i32_add, ...v128Load(0, 2), OP.local_set, 16,
  );
  emitReturnIfBad(16, 0);
  push(
    OP.local_get, 12,
    OP.local_get, 11,
    OP.local_get, 16,
    ...simdOp(SIMD.f32x4_pmax),
    ...simdOp(SIMD.f32x4_pmin),
    OP.local_get, 14, ...simdOp(SIMD.f32x4_mul),
    OP.local_get, 13, ...simdOp(SIMD.f32x4_add),
    OP.local_get, 13, ...simdOp(SIMD.i32x4_sub),
    OP.local_set, 20,
  );
  emitEncodeWithA8Lane(16, 3, 0);
  push(
    OP.local_get, 5, ...i32Lit(1), OP.i32_add, OP.local_set, 5,
    OP.br, 0,
    OP.end,
    OP.end,
    ...i32Lit(-1),
  );

  return encodeFuncBody(
    [[6, TYPE.i32], [12, TYPE.v128]],
    b,
  );
}
