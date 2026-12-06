// 零依赖最小合法 .wasm 二进制编码器：ULEB128 / SLEB128、常量与 SIMD128 指令发射、段与函数体封装。
// 由 core/comp/simd-wasm.mjs 统一组装；各内核构造器（wasm-lut / wasm-alpha / wasm-deinterleave）共用这一层。

if (new Uint8Array(new Uint32Array([1]).buffer)[0] !== 1) throw new Error('WASM 像素内核要求小端宿主');

export const WASM_HEADER = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];

export const TYPE = { i32: 0x7f, f32: 0x7d, v128: 0x7b };

export const OP = {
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
export const SIMD = {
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

export function uleb(value) {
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

export function sleb(value) {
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

export function f32Lit(x) {
  f32Scratch[0] = x;
  return [OP.f32_const, f32Bytes[0], f32Bytes[1], f32Bytes[2], f32Bytes[3]];
}

export function i32Lit(x) {
  return [OP.i32_const, ...sleb(x)];
}

export function v128F32SplatBytes(x) {
  f32Scratch[0] = x;
  const b = [f32Bytes[0], f32Bytes[1], f32Bytes[2], f32Bytes[3]];
  return [OP.simd, ...uleb(SIMD.v128_const), ...b, ...b, ...b, ...b];
}

export function simdOp(code) {
  return [OP.simd, ...uleb(code)];
}

export function v128Load(offset = 0, align = 2) {
  return [OP.simd, ...uleb(SIMD.v128_load), ...uleb(align), ...uleb(offset)];
}

export function v128Load32Splat(offset = 0, align = 2) {
  return [OP.simd, ...uleb(SIMD.v128_load32_splat), ...uleb(align), ...uleb(offset)];
}

export function v128Store(offset = 0, align = 2) {
  return [OP.simd, ...uleb(SIMD.v128_store), ...uleb(align), ...uleb(offset)];
}

export function shuffle32(l0, l1, l2, l3) {
  const lanes = [];
  for (const lane of [l0, l1, l2, l3]) {
    const base = lane * 4;
    lanes.push(base, base + 1, base + 2, base + 3);
  }
  return [OP.simd, ...uleb(SIMD.i8x16_shuffle), ...lanes];
}

export function str(s) {
  const bytes = Buffer.from(s, 'utf8');
  return [...uleb(bytes.length), ...bytes];
}

export function section(id, payload) {
  return [id, ...uleb(payload.length), ...payload];
}

export function vec(items) {
  const flat = [];
  for (const item of items) flat.push(...item);
  return [...uleb(items.length), ...flat];
}

export function encodeFuncBody(localsSpec, bodyBytes) {
  // localsSpec: [[count, type], ...]
  const localGroups = localsSpec.map(([count, type]) => [...uleb(count), type]);
  const content = [...vec(localGroups), ...bodyBytes, OP.end];
  return [...uleb(content.length), ...content];
}
