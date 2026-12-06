// 零外部依赖 WebAssembly SIMD128（v128）合成内核的组装入口。
// 字节码编码器在 wasm-emit.mjs，各内核构造器在 wasm-lut.mjs / wasm-alpha.mjs / wasm-deinterleave.mjs：
//   - lut1d_f32 / lut1d_u8（PERF-01）：f32x4 批量缩放、夹取、IEEE-754 魔术数舍入并查 1D LUT
//   - alpha_over_f32 / alpha_over_srgb8 / encode_srgb8（PERF-05 + INV-02）：
//       (x - x) 非零位精确拦截 NaN/±Infinity + v128.any_true，命中时返回首个违规像素下标（>= 0），
//       由 JS 精确抛 VERIFY_PIXEL_NON_FINITE；热路径无分支查 256 项反预乘缩放表 + 4096 点 sRGB8 表
//   - deinterleave_f32 / deinterleave3_f32 / deinterleave4_f32（PERF-02）：
//       WASM 零边界检查与 v128 shuffle 单遍 3/4 路解交错
// 支持共享内存（SharedArrayBuffer / WebAssembly.Memory shared:true）与非共享内存两种编译口径。
import { WASM_HEADER, TYPE, section, str, uleb, vec } from './wasm-emit.mjs';
import { buildLut1dF32Body, buildLut1dU8Body } from './wasm-lut.mjs';
import { buildAlphaOverF32Body, buildAlphaOverSrgb8Body, buildEncodeSrgb8Body } from './wasm-alpha.mjs';
import { buildDeinterleave3F32Body, buildDeinterleave4F32Body, buildDeinterleaveF32Body } from './wasm-deinterleave.mjs';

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

// —— LUT 内容指纹（P2-1）——

/**
 * 表内容指纹：只比引用会漏掉「原地改 lut.table 元素」，导致 SIMD / SAB 返回过期旧值。
 * FNV-1a over 表字节，4 字节对齐时走 Uint32 视图（4097 点表约 4k 次 imul，相对整帧查表可忽略）。
 */
export function lutFingerprint(table) {
  let h = 0x811c9dc5;
  if (table.byteOffset % 4 === 0 && table.byteLength % 4 === 0) {
    const u32 = new Uint32Array(table.buffer, table.byteOffset, table.byteLength >> 2);
    for (let i = 0; i < u32.length; i++) h = Math.imul(h ^ u32[i], 0x01000193);
  } else {
    const u8 = new Uint8Array(table.buffer, table.byteOffset, table.byteLength);
    for (let i = 0; i < u8.length; i++) h = Math.imul(h ^ u8[i], 0x01000193);
  }
  return h >>> 0;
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
    lut1dCache: null,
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
      return this._ensureLut1d(table, 'f32');
    },
    ensureLut1dU8(table) {
      return this._ensureLut1d(table, 'u8');
    },
    _ensureLut1d(table, kind) {
      if (table.byteLength > TILE_WORK_OFF - TILE_LUT1D_OFF) return false;
      const stamp = lutFingerprint(table);
      const cached = this.lut1dCache;
      if (!cached || cached.ref !== table || cached.stamp !== stamp || cached.kind !== kind) {
        if (kind === 'u8') this.u8.set(table, TILE_LUT1D_OFF);
        else this.f32.set(table, TILE_LUT1D_OFF >> 2);
        this.lut1dCache = { ref: table, stamp, kind };
      }
      return true;
    },
  };
  return singleCtx;
}
