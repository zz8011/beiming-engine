// 零外部依赖 WebAssembly SIMD128（v128）合成内核。
// 纯手写最小合法 .wasm 二进制编码器，在 Node 22+ 上原生编译为硬件 SIMD 指令：
//   - lut1d_f32 / lut1d_u8（PERF-01）：f32x4 批量缩放、夹取、四舍五入并查 4096 点 LUT
//   - alpha_over_f32 / alpha_over_srgb8 / encode_srgb8（PERF-05 + INV-02）：
//       单指令 i32x4 位检 (bits & 0x7f800000) === 0x7f800000 + v128.any_true 精确拦截 NaN/±Infinity，
//       命中非有限像素时返回首个违规像素下标（>= 0），由 JS 精确抛 VERIFY_PIXEL_NON_FINITE；
//       热路径无分支查 256 项反预乘缩放表 + 4096 点 sRGB8 表，单次 32 位打包写 RGBA8
//   - deinterleave_f32 / deinterleave3_f32 / deinterleave4_f32（PERF-02）：
//       WASM 零边界检查与 v128 shuffle 单遍 3/4 路解交错
// 支持共享内存（SharedArrayBuffer / WebAssembly.Memory shared:true）与非共享内存两种编译口径。

const WASM_HEADER = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];

const TYPE = { i32: 0x7f, f32: 0x7d, v128: 0x7b };

const OP = {
  block: 0x02,
  loop: 0x03,
  if_: 0x04,
  else_: 0x05,
  end: 0x0b,
  br: 0x0c,
  br_if: 0x0d,
  ret: 0x0f,
  local_get: 0x20,
  local_set: 0x21,
  local_tee: 0x22,
  i32_load: 0x28,
  f32_load: 0x2a,
  i32_load8_u: 0x2d,
  i32_store: 0x36,
  f32_store: 0x38,
  i32_store8: 0x3a,
  i32_const: 0x41,
  f32_const: 0x43,
  i32_eqz: 0x45,
  i32_eq: 0x46,
  i32_ne: 0x47,
  i32_lt_s: 0x48,
  i32_lt_u: 0x49,
  i32_gt_s: 0x4a,
  i32_le_s: 0x4c,
  i32_ge_s: 0x4e,
  i32_ge_u: 0x4f,
  f32_lt: 0x5d,
  f32_gt: 0x5e,
  i32_add: 0x6a,
  i32_sub: 0x6b,
  i32_mul: 0x6c,
  i32_and: 0x71,
  i32_or: 0x72,
  i32_shl: 0x74,
  i32_shr_u: 0x76,
  f32_add: 0x92,
  f32_sub: 0x93,
  f32_mul: 0x94,
  i32_reinterpret_f32: 0xbc,
  misc: 0xfc,
  simd: 0xfd,
};

// SIMD128 子操作码（均在 0xfd 前缀后以 ULEB128 编码）
const SIMD = {
  v128_load: 0,
  v128_load32_splat: 9,
  v128_store: 11,
  v128_const: 12,
  i8x16_shuffle: 13,
  i32x4_splat: 17,
  f32x4_splat: 19,
  i32x4_extract_lane: 27,
  i32x4_replace_lane: 28,
  f32x4_extract_lane: 31,
  i32x4_eq: 55,
  v128_and: 78,
  v128_or: 80,
  v128_any_true: 83,
  i32x4_shl: 171,
  i32x4_sub: 177,
  f32x4_add: 228,
  f32x4_sub: 229,
  f32x4_mul: 230,
  f32x4_pmin: 234,
  f32x4_pmax: 235,
  i32x4_trunc_sat_f32x4_s: 248,
};

function uleb(value) {
  const out = [];
  let v = value >>> 0;
  do {
    let b = v & 0x7f;
    v >>>= 7;
    if (v !== 0) b |= 0x80;
    out.push(b);
  } while (v !== 0);
  return out;
}

function sleb(value) {
  const out = [];
  let v = value | 0;
  let more = true;
  while (more) {
    let b = v & 0x7f;
    v >>= 7;
    if ((v === 0 && (b & 0x40) === 0) || (v === -1 && (b & 0x40) !== 0)) {
      more = false;
    } else {
      b |= 0x80;
    }
    out.push(b);
  }
  return out;
}

const f32Scratch = new Float32Array(1);
const f32Bytes = new Uint8Array(f32Scratch.buffer);

function f32Lit(x) {
  f32Scratch[0] = x;
  return [OP.f32_const, f32Bytes[0], f32Bytes[1], f32Bytes[2], f32Bytes[3]];
}

function i32Lit(x) {
  return [OP.i32_const, ...sleb(x)];
}

function v128I32SplatBytes(x) {
  const b = [x & 0xff, (x >>> 8) & 0xff, (x >>> 16) & 0xff, (x >>> 24) & 0xff];
  return [OP.simd, ...uleb(SIMD.v128_const), ...b, ...b, ...b, ...b];
}

function v128F32SplatBytes(x) {
  f32Scratch[0] = x;
  const b = [f32Bytes[0], f32Bytes[1], f32Bytes[2], f32Bytes[3]];
  return [OP.simd, ...uleb(SIMD.v128_const), ...b, ...b, ...b, ...b];
}

function simdOp(code) {
  return [OP.simd, ...uleb(code)];
}

function v128Load(offset = 0, align = 2) {
  return [OP.simd, ...uleb(SIMD.v128_load), ...uleb(align), ...uleb(offset)];
}

function v128Load32Splat(offset = 0, align = 2) {
  return [OP.simd, ...uleb(SIMD.v128_load32_splat), ...uleb(align), ...uleb(offset)];
}

function v128Store(offset = 0, align = 2) {
  return [OP.simd, ...uleb(SIMD.v128_store), ...uleb(align), ...uleb(offset)];
}

function shuffle32(l0, l1, l2, l3) {
  const lanes = [];
  for (const lane of [l0, l1, l2, l3]) {
    const base = lane * 4;
    lanes.push(base, base + 1, base + 2, base + 3);
  }
  return [OP.simd, ...uleb(SIMD.i8x16_shuffle), ...lanes];
}

function str(s) {
  const bytes = Buffer.from(s, 'utf8');
  return [...uleb(bytes.length), ...bytes];
}

function section(id, payload) {
  return [id, ...uleb(payload.length), ...payload];
}

function vec(items) {
  const flat = [];
  for (const item of items) flat.push(...item);
  return [...uleb(items.length), ...flat];
}

function encodeFuncBody(localsSpec, bodyBytes) {
  // localsSpec: [[count, type], ...]
  const localGroups = localsSpec.map(([count, type]) => [...uleb(count), type]);
  const content = [...vec(localGroups), ...bodyBytes, OP.end];
  return [...uleb(content.length), ...content];
}

// —— 各内核函数体构造 ——

/**
 * lut1d_f32(srcPtr:i32, lutPtr:i32, outPtr:i32, count:i32, size:f32, scale:f32, bias:f32) -> void
 * 每次 2× 展开处理 8 个 float32（32 字节）：clamped = pmin(size, pmax(0, src * scale + bias))，
 * 用有符号 i32x4.trunc_sat_f32x4_s（x86 原生 cvttps2dq）转下标，直接 32 位写出（零 GPR→XMM 跨域惩罚）。
 */
function buildLut1dF32Body() {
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
function buildLut1dU8Body() {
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
function buildAlphaOverF32Body() {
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
      ...emitNonFiniteMask(8),
      ...emitNonFiniteMask(9),
      ...simdOp(SIMD.v128_or),
      ...(first ? [] : [OP.local_get, 10, ...simdOp(SIMD.v128_or)]),
      OP.local_set, 10,

      OP.local_get, 9,
      OP.local_get, 8,
      OP.local_get, 7,
      OP.local_get, 9, OP.local_get, 9, ...shuffle32(3, 3, 3, 3),
      ...simdOp(SIMD.f32x4_sub),
      ...simdOp(SIMD.f32x4_mul),
      ...simdOp(SIMD.f32x4_add),
      OP.local_set, resLoc,
    );
  };

  // 冷路径：命中非有限后按顺序精确定位 4 像素中首个违规下标
  const emitColdScanReturn = (byteOff, delta) => {
    push(
      OP.local_get, 0, OP.local_get, 6, OP.i32_add, ...v128Load(byteOff, 2), OP.local_set, 8,
      OP.local_get, 1, OP.local_get, 6, OP.i32_add, ...v128Load(byteOff, 2), OP.local_set, 9,
      ...emitNonFiniteMask(8),
      ...emitNonFiniteMask(9),
      ...simdOp(SIMD.v128_or),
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
  emitColdScanReturn(0, 0);
  emitColdScanReturn(16, 1);
  emitColdScanReturn(32, 2);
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
function buildAlphaOverSrgb8Body() {
  // params: 0=basePtr, 1=layerPtr, 2=outU8Ptr, 3=lutU8Ptr, 4=invScalePtr, 5=pixelCount
  // locals:
  //   6=p(i32), 7=limit4(i32), 8=inOff(i32), 9=outBase(i32), 10=a8(i32), 11=packed(i32)
  //   12=vZero, 13=vOne, 14=vHalf, 15=v255, 16=vLast
  //   17=vb(vIdx), 18=vl, 19=vBad(vA8)
  //   20=r0, 21=r1, 22=r2, 23=r3
  const b = [];
  const push = (...xs) => b.push(...xs);

  const emitLoadCheckComposite = (byteOff, resLoc, first) => {
    push(
      OP.local_get, 0, OP.local_get, 8, OP.i32_add, ...v128Load(byteOff, 2), OP.local_set, 17,
      OP.local_get, 1, OP.local_get, 8, OP.i32_add, ...v128Load(byteOff, 2), OP.local_set, 18,
      ...emitNonFiniteMask(17),
      ...emitNonFiniteMask(18),
      ...simdOp(SIMD.v128_or),
      ...(first ? [] : [OP.local_get, 19, ...simdOp(SIMD.v128_or)]),
      OP.local_set, 19,

      OP.local_get, 18,
      OP.local_get, 17,
      OP.local_get, 13,
      OP.local_get, 18, OP.local_get, 18, ...shuffle32(3, 3, 3, 3),
      ...simdOp(SIMD.f32x4_sub),
      ...simdOp(SIMD.f32x4_mul),
      ...simdOp(SIMD.f32x4_add),
      OP.local_set, resLoc,
    );
  };

  const emitColdScanReturn = (byteOff, delta) => {
    push(
      OP.local_get, 0, OP.local_get, 8, OP.i32_add, ...v128Load(byteOff, 2), OP.local_set, 17,
      OP.local_get, 1, OP.local_get, 8, OP.i32_add, ...v128Load(byteOff, 2), OP.local_set, 18,
      ...emitNonFiniteMask(17),
      ...emitNonFiniteMask(18),
      ...simdOp(SIMD.v128_or),
      ...simdOp(SIMD.v128_any_true),
      OP.if_, 0x40,
      OP.local_get, 6, ...(delta ? [...i32Lit(delta), OP.i32_add] : []),
      OP.ret,
      OP.end,
    );
  };

  // 已知 vA8 向量中第 lane 路的量化 alpha，对 resLoc 做无分支反预乘 + IEEE-754 魔术数舍入 + sRGB8 查表 + 32 位写出
  const emitEncodeWithA8Lane = (resLoc, a8Lane, outByteDelta) => {
    push(
      OP.local_get, 19, ...simdOp(SIMD.i32x4_extract_lane), a8Lane,
      OP.local_set, 10,

      OP.local_get, 16,
      OP.local_get, 12,
      OP.local_get, resLoc,
      OP.local_get, 4, OP.local_get, 10, ...i32Lit(2), OP.i32_shl, OP.i32_add, ...v128Load32Splat(0, 2),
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
  emitColdScanReturn(0, 0);
  emitColdScanReturn(16, 1);
  emitColdScanReturn(32, 2);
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

  emitEncodeWithA8Lane(20, 0, 0);
  emitEncodeWithA8Lane(21, 1, 4);
  emitEncodeWithA8Lane(22, 2, 8);
  emitEncodeWithA8Lane(23, 3, 12);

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
    [[6, TYPE.i32], [12, TYPE.v128]],
    b,
  );
}

/**
 * encode_srgb8(linearPtr:i32, outU8Ptr:i32, lutU8Ptr:i32, invScalePtr:i32, pixelCount:i32) -> i32
 * 预乘线性 RGBA → 8 位 sRGB 直通 RGBA，返回 -1 或首个非有限像素下标。
 */
function buildEncodeSrgb8Body() {
  // params: 0=linearPtr, 1=outU8Ptr, 2=lutU8Ptr, 3=invScalePtr, 4=pixelCount
  // locals:
  //   5=p(i32), 6=limit4(i32), 7=inOff(i32), 8=outBase(i32), 9=a8(i32), 10=packed(i32)
  //   11=vZero, 12=vOne, 13=vHalf, 14=v255, 15=vLast
  //   16=v0, 17=v1, 18=v2, 19=v3, 20=vA8, 21=vIdx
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

  const emitEncodeWithA8Lane = (vLoc, a8Lane, outByteDelta) => {
    push(
      OP.local_get, 20, ...simdOp(SIMD.i32x4_extract_lane), a8Lane,
      OP.local_set, 9,

      OP.local_get, 15,
      OP.local_get, 11,
      OP.local_get, vLoc,
      OP.local_get, 3, OP.local_get, 9, ...i32Lit(2), OP.i32_shl, OP.i32_add, ...v128Load32Splat(0, 2),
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

  emitEncodeWithA8Lane(16, 0, 0);
  emitEncodeWithA8Lane(17, 1, 4);
  emitEncodeWithA8Lane(18, 2, 8);
  emitEncodeWithA8Lane(19, 3, 12);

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
    [[6, TYPE.i32], [11, TYPE.v128]],
    b,
  );
}

/**
 * deinterleave_f32(srcPtr:i32, dstPtr:i32, pixelCount:i32, channels:i32, at:i32) -> void
 * 通用任意步长单路解交错（4 像素展开，无边界检查，Float32 与 Uint32 位型通用）。
 */
function buildDeinterleaveF32Body() {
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
function buildDeinterleave3F32Body() {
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
function buildDeinterleave4F32Body() {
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

/** 构造合法的 WASM SIMD128 二进制字节码 */
export function buildSimdWasmBytes({ shared = false, maxPages = 65536 } = {}) {
  const funcType = (params, results) => [0x60, ...uleb(params.length), ...params, ...uleb(results.length), ...results];
  const { i32, f32 } = TYPE;

  // 类型签名表
  const types = [
    funcType([i32, i32, i32, i32, f32, f32, f32], []), // 0: lut1d_f32 / lut1d_u8
    funcType([i32, i32, i32, i32], [i32]),             // 1: alpha_over_f32
    funcType([i32, i32, i32, i32, i32, i32], [i32]),   // 2: alpha_over_srgb8
    funcType([i32, i32, i32, i32, i32], [i32]),        // 3: encode_srgb8
    funcType([i32, i32, i32, i32, i32], []),           // 4: deinterleave_f32 / deinterleave3_f32
    funcType([i32, i32, i32, i32, i32, i32], []),      // 5: deinterleave4_f32
  ];

  // 导入 env.mem（非共享 flags=0x00, min=1；共享 flags=0x03, min=1, max=maxPages）
  const memLimits = shared ? [0x03, ...uleb(1), ...uleb(maxPages)] : [0x00, ...uleb(1)];
  const imports = [[...str('env'), ...str('mem'), 0x02, ...memLimits]];

  const funcTypeIndices = [0, 0, 1, 2, 3, 4, 4, 5];
  const exportNames = [
    'lut1d_f32',
    'lut1d_u8',
    'alpha_over_f32',
    'alpha_over_srgb8',
    'encode_srgb8',
    'deinterleave_f32',
    'deinterleave3_f32',
    'deinterleave4_f32',
  ];
  const exports = exportNames.map((name, idx) => [...str(name), 0x00, ...uleb(idx)]);

  const bodies = [
    buildLut1dF32Body(),
    buildLut1dU8Body(),
    buildAlphaOverF32Body(),
    buildAlphaOverSrgb8Body(),
    buildEncodeSrgb8Body(),
    buildDeinterleaveF32Body(),
    buildDeinterleave3F32Body(),
    buildDeinterleave4F32Body(),
  ];

  return new Uint8Array([
    ...WASM_HEADER,
    ...section(1, vec(types)),
    ...section(2, vec(imports)),
    ...section(3, [...uleb(funcTypeIndices.length), ...funcTypeIndices.flatMap(uleb)]),
    ...section(7, vec(exports)),
    ...section(10, vec(bodies)),
  ]);
}

const moduleCache = { shared: null, unshared: null };
let simdSupported = null;

/** 编译并缓存 WebAssembly.Module；不支持 SIMD128 时返回 null，由调用方平滑回退到标量 JS */
export function getSimdModule({ shared = false } = {}) {
  const key = shared ? 'shared' : 'unshared';
  if (moduleCache[key] !== null) return moduleCache[key];
  if (simdSupported === false) return null;
  try {
    const bytes = buildSimdWasmBytes({ shared });
    const mod = new WebAssembly.Module(bytes);
    moduleCache[key] = mod;
    simdSupported = true;
    return mod;
  } catch (err) {
    // 仅在运行时确实缺少 SIMD128 支持时回退；其他异常保持显式暴露。
    if (err instanceof WebAssembly.CompileError || err instanceof ReferenceError) {
      simdSupported = false;
      return null;
    }
    throw err;
  }
}

export function isSimdAvailable() {
  return getSimdModule({ shared: false }) !== null;
}

/** 实例化 SIMD128 内核并绑定到指定的 WebAssembly.Memory */
export function instantiateSimd(memory, { shared = memory.buffer instanceof SharedArrayBuffer } = {}) {
  const mod = getSimdModule({ shared });
  if (!mod) return null;
  return new WebAssembly.Instance(mod, { env: { mem: memory } }).exports;
}

// —— 反预乘缩放表（256 项 float32，供 alpha_over_srgb8 / encode_srgb8 与标量参考共用）——

let cachedInvA8Scale = null;
/** invScale[0] = 0（无分支处理 alpha8===0）；invScale[a8] = f32((255 / a8) * 4096) */
export function getInvA8ScaleTable() {
  if (!cachedInvA8Scale) {
    const t = new Float32Array(256);
    t[0] = 0;
    for (let a8 = 1; a8 <= 255; a8++) t[a8] = Math.fround((255 / a8) * 4096);
    cachedInvA8Scale = t;
  }
  return cachedInvA8Scale;
}

// —— 单线程可复用 L2 热瓦片上下文（处理普通 ArrayBuffer 时无需整帧拷入 WASM 内存）——

// 布局（固定 2 MiB = 32 页，全部常驻 L2 缓存）：
//   0x00000 .. 0x0FFFF (64 KiB): 静态表区（srgb8Lut 4097B + invScale 1024B + lut1d 缓冲 32768B）
//   0x10000 .. 0x1FFFFF: 瓦片工作区
const TILE_LUT_SRGB8_OFF = 0;          // 4097 bytes (align 16 -> 4112)
const TILE_INV_SCALE_OFF = 4112;       // 1024 bytes (align 16 -> 5136)
const TILE_LUT1D_OFF = 8192;           // 56 KiB（可容纳最多 14336 点 float32 LUT）
const TILE_WORK_OFF = 65536;           // 64 KiB 起始
const TILE_MEM_PAGES = 32;             // 2 MiB
const TILE_WORK_BYTES = TILE_MEM_PAGES * 65536 - TILE_WORK_OFF;

let singleCtx = null;

/** 获取单线程可复用的 L2 瓦片 SIMD 上下文（零每帧分配） */
export function getSingleThreadSimd() {
  if (singleCtx !== null) return singleCtx || null;
  const mod = getSimdModule({ shared: false });
  if (!mod) {
    singleCtx = false;
    return null;
  }
  const memory = new WebAssembly.Memory({ initial: TILE_MEM_PAGES });
  const exports = new WebAssembly.Instance(mod, { env: { mem: memory } }).exports;
  const f32 = new Float32Array(memory.buffer);
  const u8 = new Uint8Array(memory.buffer);
  const u32 = new Uint32Array(memory.buffer);

  // 预填反预乘缩放表
  f32.set(getInvA8ScaleTable(), TILE_INV_SCALE_OFF >> 2);

  singleCtx = {
    memory,
    exports,
    f32,
    u8,
    u32,
    srgb8Loaded: false,
    lastLutRef: null,
    lutSrgb8Off: TILE_LUT_SRGB8_OFF,
    invScaleOff: TILE_INV_SCALE_OFF,
    lut1dOff: TILE_LUT1D_OFF,
    workOff: TILE_WORK_OFF,
    workBytes: TILE_WORK_BYTES,
    ensureSrgb8(srgb8Table) {
      if (!this.srgb8Loaded) {
        this.u8.set(srgb8Table, TILE_LUT_SRGB8_OFF);
        this.srgb8Loaded = true;
      }
    },
    ensureLut1d(table) {
      if (table.byteLength > TILE_WORK_OFF - TILE_LUT1D_OFF) return false;
      if (this.lastLutRef !== table) {
        this.f32.set(table, TILE_LUT1D_OFF >> 2);
        this.lastLutRef = table;
      }
      return true;
    },
  };
  return singleCtx;
}
