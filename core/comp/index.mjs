// 北冥引擎 · core/comp 统一导出入口（Rank 3）：合成与 WASM SIMD128 稳定桶。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import { CoreError, plainRecord } from '../kernel/errors.mjs';
import { alphaOverToSrgb8 as alphaOverToSrgb8Buffer, encodeSrgb8 as encodeSrgb8Buffer } from './alpha-over.mjs';
import { lookupLut1D } from './lut.mjs';
import { CompPool } from './pool.mjs';

export { premultiply, unpremultiply, alphaOver, alphaOverScalar, encodeSrgb8Scalar, alphaOverToSrgb8Scalar, srgbCode8 } from './alpha-over.mjs';
export { encodeSrgb8 as encodeSrgb8Buffer } from './alpha-over.mjs';
export { alphaOverToSrgb8 as alphaOverToSrgb8Buffer } from './alpha-over.mjs';
export { srgbCode8 as encodeSrgb8 } from './alpha-over.mjs';
export { createCompPool, CompPool, POOL_OP, DEFAULT_POOL_THREADS } from './pool.mjs';
export { isSimdAvailable, getSingleThreadSimd } from './simd-wasm.mjs';
export { bakeLut1D, bakeSrgbLut, bakeShaperLut, applyLut1D, applyLut1DU8, srgbEncode } from './lut.mjs';
export { deinterleaveChannel, deinterleaveSoA, deinterleaveAov } from './aux-channels.mjs';
export { readExr, writeExr, isPassChannel } from './exr.mjs';
export { createExrWriter, writeExrFile } from './exr-worker.mjs';
export { rawVideoInputArgs, openRawVideoMux } from './stream-mux.mjs';
export { isFaststartFile, isFaststart, topLevelBoxesFile } from './faststart.mjs';

const CHANNELS = 4;
const MAX_DIMENSION = 8192;
const CHANNEL_NAMES = ['R', 'G', 'B', 'A'];
const RECT_FIELDS = ['x0', 'y0', 'x1', 'y1'];

function invalidArgument(path, received, expected) {
  return new CoreError({ code: 'INVALID_ARGUMENT', path, received, expected });
}

function pixelNonFinite(path, channel, value) {
  return new CoreError({
    code: 'VERIFY_PIXEL_NON_FINITE',
    path,
    received: value,
    expected: '有限数值',
    message: `${path} 的 ${channel} 通道不是有限数（收到 ${value}）：线性光合成不做静默归零`,
  });
}

function assertDimension(value, path) {
  if (!Number.isSafeInteger(value) || value <= 0 || value % 2 !== 0 || value > MAX_DIMENSION) {
    throw invalidArgument(path, value, '1..8192 的正偶数安全整数');
  }
  return value;
}

function readRgba4(value, path, { range = false, alphaRange = false } = {}) {
  if ((!Array.isArray(value) && !ArrayBuffer.isView(value)) || value.length !== 4) {
    throw invalidArgument(path, value, '4 元 RGBA 数值数组');
  }
  const rgba = [value[0], value[1], value[2], value[3]];
  for (let i = 0; i < CHANNELS; i++) {
    if (typeof rgba[i] !== 'number') throw invalidArgument(`${path}/${i}`, rgba[i], '有限数值');
    if (!Number.isFinite(rgba[i])) throw pixelNonFinite(path, CHANNEL_NAMES[i], rgba[i]);
    if (range && (rgba[i] < 0 || rgba[i] > 1)) throw invalidArgument(`${path}/${i}`, rgba[i], '[0, 1] 内的数值');
    if (alphaRange && i === 3 && (rgba[i] < 0 || rgba[i] > 1)) throw invalidArgument(`${path}/3`, rgba[i], '[0, 1] 内的 alpha');
  }
  return rgba;
}

function readRectTuple(value, path, width, height, segments = null) {
  if ((!Array.isArray(value) && !ArrayBuffer.isView(value)) || value.length !== 4) {
    throw invalidArgument(path, value, '[x0, y0, x1, y1] 四元整数矩形');
  }
  const [x0, y0, x1, y1] = value;
  for (const [index, coordinate] of [x0, y0, x1, y1].entries()) {
    if (!Number.isSafeInteger(coordinate)) {
      throw invalidArgument(`${path}/${segments ? segments[index] : index}`, coordinate, '整数坐标');
    }
  }
  if (!(x0 >= 0 && x0 < x1 && x1 <= width) || !(y0 >= 0 && y0 < y1 && y1 <= height)) {
    throw invalidArgument(path, [x0, y0, x1, y1], `0 <= x0 < x1 <= ${width} 且 0 <= y0 < y1 <= ${height}`);
  }
  return [x0, y0, x1, y1];
}

function readLayerRect(layer, path, width, height) {
  const flat = [layer.x0, layer.y0, layer.x1, layer.y1];
  const hasAnyFlat = flat.some(value => value !== undefined);
  if (layer.rect !== undefined) {
    const rect = readRectTuple(layer.rect, `${path}/rect`, width, height);
    if (hasAnyFlat) {
      if (!flat.every(value => value !== undefined)) {
        throw invalidArgument(path, { rect: layer.rect, flat }, 'rect 与 x0/y0/x1/y1 须全部提供且逐项严格相等');
      }
      for (let i = 0; i < 4; i++) {
        if (flat[i] !== rect[i]) {
          throw invalidArgument(path, { rect: layer.rect, flat }, 'rect 与 x0/y0/x1/y1 逐项严格相等');
        }
      }
    }
    return rect;
  }
  if (hasAnyFlat) {
    if (!flat.every(value => value !== undefined)) {
      throw invalidArgument(path, flat, 'x0/y0/x1/y1 四个整数坐标全部提供');
    }
    return readRectTuple(flat, path, width, height, RECT_FIELDS);
  }
  throw invalidArgument(path, layer, 'rect: [x0, y0, x1, y1] 或 x0/y0/x1/y1 扁平矩形字段');
}

/**
 * 创建整帧合成器：预分配并复用线性工作缓冲，矩形层在线性光空间做预乘 Alpha-Over，
 * 最后经 WASM SIMD128（或标量回退）整帧编码成 8 位 sRGB。dispose 后禁止继续使用。
 */
export function createCompositor(options = {}) {
  if (!plainRecord(options)) {
    throw new CoreError({ code: 'INVALID_ARGUMENT', path: '/', received: options === null ? null : typeof options, expected: '合成配置普通对象' });
  }
  const { width, height, pool = null, simd = true } = options;
  if (pool !== null && !(pool instanceof CompPool)) {
    throw invalidArgument('/pool', pool, 'CompPool 实例或 null');
  }
  if (typeof simd !== 'boolean') throw invalidArgument('/simd', simd, '布尔值');
  assertDimension(width, '/width');
  assertDimension(height, '/height');
  const pixels = width * height;
  let linear = new Float32Array(pixels * CHANNELS);
  let disposed = false;

  function ensureActive() {
    if (disposed) throw new CoreError({ code: 'INVALID_STATE', path: '/compositor', expected: '未销毁的合成器' });
  }

  function composite(spec) {
    ensureActive();
    if (spec === null || typeof spec !== 'object' || Array.isArray(spec)) {
      throw invalidArgument('/', spec, '合成规格普通对象');
    }
    if (spec.width !== width || spec.height !== height) {
      throw invalidArgument('/size', [spec.width, spec.height], `${width}x${height}`);
    }
    const background = readRgba4(spec.background ?? [0, 0, 0, 1], '/background', { range: true });
    const layers = spec.layers ?? [];
    if (!Array.isArray(layers)) throw invalidArgument('/layers', layers, '图层数组');

    const r0 = background[0] * background[3];
    const g0 = background[1] * background[3];
    const b0 = background[2] * background[3];
    const a0 = background[3];
    const rowLen = width * CHANNELS;
    if (r0 === 0 && g0 === 0 && b0 === 0 && a0 === 0) {
      linear.fill(0);
    } else {
      const row = new Float32Array(rowLen);
      for (let x = 0; x < width; x++) {
        const j = x * CHANNELS;
        row[j] = r0;
        row[j + 1] = g0;
        row[j + 2] = b0;
        row[j + 3] = a0;
      }
      for (let y = 0; y < height; y++) linear.set(row, y * rowLen);
    }

    for (let layerIndex = 0; layerIndex < layers.length; layerIndex++) {
      const layer = layers[layerIndex];
      const path = `/layers/${layerIndex}`;
      if (layer === null || typeof layer !== 'object' || Array.isArray(layer)) {
        throw invalidArgument(path, layer, '图层对象');
      }
      const rgba = readRgba4(layer.rgba, `${path}/rgba`, { alphaRange: true });
      const [x0, y0, x1, y1] = readLayerRect(layer, path, width, height);
      const sr = rgba[0] * rgba[3];
      const sg = rgba[1] * rgba[3];
      const sb = rgba[2] * rgba[3];
      const sa = rgba[3];
      const inv = 1 - sa;
      for (let y = y0; y < y1; y++) {
        let j = (y * width + x0) * CHANNELS;
        for (let x = x0; x < x1; x++, j += CHANNELS) {
          const dr = linear[j];
          const dg = linear[j + 1];
          const db = linear[j + 2];
          const da = linear[j + 3];
          linear[j] = sr + dr * inv;
          linear[j + 1] = sg + dg * inv;
          linear[j + 2] = sb + db * inv;
          linear[j + 3] = sa + da * inv;
        }
      }
    }

    if (spec.extensions !== undefined && plainRecord(spec.extensions) && Object.hasOwn(spec.extensions, 'beiming.look') && spec.extensions['beiming.look'] !== undefined) {
      applyLookStack(linear, spec.extensions['beiming.look'], {
        width,
        height,
        frame: spec.frame ?? 0,
        resolveLayer: spec.resolveLayer,
        resolveLut: spec.resolveLut,
        out: linear,
      });
    }

    const out = new Uint8Array(pixels * CHANNELS);
    encodeSrgb8Buffer(linear, out, { pool, simd });
    return out;
  }

  function compositeBuffers(base, overlay, out = new Uint8Array(pixels * CHANNELS)) {
    ensureActive();
    if (!(base instanceof Float32Array) || base.length !== pixels * CHANNELS) {
      throw invalidArgument('/base', base, `Float32Array（长度 ${pixels * CHANNELS}）`);
    }
    if (!(overlay instanceof Float32Array) || overlay.length !== pixels * CHANNELS) {
      throw invalidArgument('/overlay', overlay, `Float32Array（长度 ${pixels * CHANNELS}）`);
    }
    if (!(out instanceof Uint8Array) || out.length !== pixels * CHANNELS) {
      throw invalidArgument('/out', out, `Uint8Array（长度 ${pixels * CHANNELS}）`);
    }
    return alphaOverToSrgb8Buffer(base, overlay, out, { pool, simd });
  }

  function dispose() {
    if (!disposed) {
      disposed = true;
      linear = null;
    }
  }

  return Object.freeze({ width, height, simd, composite, compositeBuffers, dispose });
}

// ── extensions['beiming.look'] 多层线性 RGBA 合成栈与三级调色管线 ──────────────
const PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const REL_PATH_RE = /^(?:[^/\\:.][^/\\:]*|\.[^/\\:.][^/\\:]*|\.\.[^/\\:]+|\.)(?:\/(?:[^/\\:.][^/\\:]*|\.[^/\\:.][^/\\:]*|\.\.[^/\\:]+|\.)?)*$/;
const LOOK_KEYS = new Set(['layers', 'grade', 'raw']);
const LAYER_KEYS = new Set(['module', 'params', 'opacity', 'blendMode']);
const CDL_KEYS = new Set(['lift', 'gamma', 'gain']);
const STAGE_KEYS = new Set(['pre', 'look', 'post']);
const STAGE_SPEC_KEYS = new Set(['exposure', 'contrast', 'saturation', 'contrastCurve', 'lut', 'lift', 'gamma', 'gain']);
const LEGACY_GRADE_KEYS = new Set(['paletteHex', 'contrastCurve', 'saturation']);
const CURVE_GAIN = Object.freeze({
  linear_neutral: 1, neutral_linear: 1, soft_low: 0.82, filmic_soft: 0.9,
  filmic_medium: 1.08, filmic_punch: 1.22, hard_high: 1.35, noir_steep: 1.45,
  anime_cel_step: 1.18, ink_wash_matte: 0.86, pastel_lift: 0.88,
});

export const LOOK_BLEND_MODES = Object.freeze(['normal', 'add', 'multiply', 'screen', 'overlay']);
const BLEND_SET = new Set(LOOK_BLEND_MODES);

function assertSafeRecord(obj, path, allowed = null) {
  if (!plainRecord(obj)) throw invalidArgument(path, obj, '普通对象');
  for (const key of Object.getOwnPropertyNames(obj)) {
    if (PROTO_KEYS.has(key)) throw invalidArgument(`${path}/${key}`, key, '禁止原型链保留键');
    if (allowed && !allowed.has(key)) throw invalidArgument(`${path}/${key}`, key, `允许字段: ${[...allowed].join(', ')}`);
  }
  return obj;
}

function assertSafeRelPath(v, path) {
  if (typeof v !== 'string' || v.length < 1 || v.length > 240 || /[\0\s]/.test(v) || v.includes('//') || !REL_PATH_RE.test(v)) {
    throw invalidArgument(path, v, '不含 ..、空段、盘符与空白的安全相对路径');
  }
  return v;
}

function assertRgbaBuf(buf, path) {
  if (!(buf instanceof Float32Array) || buf.length % CHANNELS !== 0) throw invalidArgument(path, buf, '长度为 4 的倍数的 Float32Array RGBA 缓冲');
}

function checkFiniteNum(v, path, min, max, strictMin = false) {
  if (typeof v !== 'number' || !Number.isFinite(v) || (strictMin ? v <= min : v < min) || v > max) {
    throw invalidArgument(path, v, `${strictMin ? '(' : '['}${min}, ${max}] 有限数`);
  }
  return v;
}

function readTriplet(val, path, min, max, strictMin = false) {
  if (!Array.isArray(val) || val.length !== 3) throw invalidArgument(path, val, '3 元 RGB 有限数组');
  for (let i = 0; i < 3; i++) checkFiniteNum(val[i], `${path}/${i}`, min, max, strictMin);
  return val;
}

/** W3C 预乘线性 RGBA 通道混合：计入 backdrop alpha (da) 与有效层覆盖度 (effA = sa * opacity) */
function blendPremulCh(d, da, s, sa, opacity, mode, px, chName) {
  const effA = sa * opacity;
  if (effA === 0) return d;
  const sp = s * opacity;
  let res;
  if (mode === 'normal') {
    res = d * (1 - effA) + sp;
  } else if (mode === 'add') {
    res = d + sp;
  } else if (mode === 'multiply') {
    res = d * (1 - effA) + sp * (1 - da) + d * sp;
  } else if (mode === 'screen') {
    res = d + sp - d * sp;
  } else {
    let blendTerm = 0;
    if (da > 0) {
      const cb = d / da;
      const cs = s / sa;
      if (!Number.isFinite(cb) || !Number.isFinite(cs)) throw pixelNonFinite(px, chName, !Number.isFinite(cb) ? cb : cs);
      const bVal = cb < 0.5 ? 2 * cb * cs : 1 - 2 * (1 - cb) * (1 - cs);
      blendTerm = da * effA * bVal;
    }
    res = d * (1 - effA) + sp * (1 - da) + blendTerm;
  }
  const f = Math.fround(res);
  if (!Number.isFinite(f)) throw pixelNonFinite(px, chName, f);
  return f;
}

/** 预乘线性 RGBA 双缓冲确定性合成（normal / add / multiply / screen / overlay 与 opacity ∈ [0, 1]） */
export function blendLinearRgba(base, layer, out = new Float32Array(base.length), { opacity = 1, blendMode = 'normal' } = {}) {
  assertRgbaBuf(base, '/base'); assertRgbaBuf(layer, '/layer'); assertRgbaBuf(out, '/out');
  if (layer.length !== base.length || out.length !== base.length) throw invalidArgument('/length', [base.length, layer.length, out.length], '缓冲长度一致');
  checkFiniteNum(opacity, '/opacity', 0, 1);
  if (typeof blendMode !== 'string' || !BLEND_SET.has(blendMode)) throw invalidArgument('/blendMode', blendMode, LOOK_BLEND_MODES.join(' | '));
  for (let i = 0; i < base.length; i += CHANNELS) {
    const px = `/pixels/${i >> 2}`, da = base[i + 3], sa = layer[i + 3];
    if (!Number.isFinite(da)) throw pixelNonFinite(px, 'A', da);
    if (!Number.isFinite(sa)) throw pixelNonFinite(px, 'A', sa);
    if (da < 0 || da > 1) throw invalidArgument('/base/alpha', da, '[0, 1] alpha');
    if (sa < 0 || sa > 1) throw invalidArgument('/layer/alpha', sa, '[0, 1] alpha');
    const effA = sa * opacity;
    for (let c = 0; c < 3; c++) {
      const d = base[i + c], s = layer[i + c];
      if (!Number.isFinite(d)) throw pixelNonFinite(px, CHANNEL_NAMES[c], d);
      if (!Number.isFinite(s)) throw pixelNonFinite(px, CHANNEL_NAMES[c], s);
      out[i + c] = blendPremulCh(d, da, s, sa, opacity, blendMode, px, CHANNEL_NAMES[c]);
    }
    out[i + 3] = Math.fround(da + effA * (1 - da));
  }
  return out;
}

function validateStage(stage, path) {
  assertSafeRecord(stage, path, STAGE_SPEC_KEYS);
  if (!Object.keys(stage).length) throw invalidArgument(path, stage, '至少包含一项调色参数');
  const out = {};
  if (stage.exposure !== undefined) out.exp = 2 ** checkFiniteNum(stage.exposure, `${path}/exposure`, -20, 20);
  if (stage.lift !== undefined) out.lift = readTriplet(stage.lift, `${path}/lift`, -1, 1);
  if (stage.gamma !== undefined) out.gamma = readTriplet(stage.gamma, `${path}/gamma`, 0, 10, true);
  if (stage.gain !== undefined) out.gain = readTriplet(stage.gain, `${path}/gain`, 0, 100);
  if (stage.contrast !== undefined) out.contrast = checkFiniteNum(stage.contrast, `${path}/contrast`, 0, 10);
  if (stage.saturation !== undefined) out.sat = checkFiniteNum(stage.saturation, `${path}/saturation`, 0, 4);
  if (stage.contrastCurve !== undefined) {
    if (typeof stage.contrastCurve !== 'string' || !Object.hasOwn(CURVE_GAIN, stage.contrastCurve)) {
      throw invalidArgument(`${path}/contrastCurve`, stage.contrastCurve, Object.keys(CURVE_GAIN).join(' | '));
    }
    out.curve = CURVE_GAIN[stage.contrastCurve];
  }
  if (stage.lut !== undefined) out.lutPath = assertSafeRelPath(stage.lut, `${path}/lut`);
  return out;
}

function resolveStageLut(st, name, resolveLut) {
  if (st.lutPath === undefined) return null;
  if (typeof resolveLut !== 'function') throw invalidArgument(`/grade/${name}/lut`, st.lutPath, '需提供 resolveLut 回调');
  const lut = resolveLut(st.lutPath, { stage: name });
  if (!lut || typeof lut !== 'object' || !(lut.table instanceof Float32Array)) throw invalidArgument(`/grade/${name}/lut`, lut, '有效 1D LUT 对象');
  return lut;
}

function applyStages(buf, stages, resolveLut) {
  const prepared = stages.map(({ st, name }) => ({ st, lut: resolveStageLut(st, name, resolveLut) }));
  for (let i = 0; i < buf.length; i += CHANNELS) {
    const px = `/pixels/${i >> 2}`;
    let r = buf[i], g = buf[i + 1], b = buf[i + 2];
    const a = buf[i + 3];
    if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b) || !Number.isFinite(a)) {
      const idx = [r, g, b, a].findIndex((v) => !Number.isFinite(v));
      throw pixelNonFinite(px, CHANNEL_NAMES[idx], buf[i + idx]);
    }
    if (a === 0) {
      buf[i] = 0; buf[i + 1] = 0; buf[i + 2] = 0; buf[i + 3] = 0;
      continue;
    }
    // 合成工作缓冲为预乘线性 RGBA：非线性调色前先解预乘，避免透明区域与不透明区域色度漂移
    r /= a; g /= a; b /= a;
    if (!Number.isFinite(Math.fround(r))) throw pixelNonFinite(px, 'R', Math.fround(r));
    if (!Number.isFinite(Math.fround(g))) throw pixelNonFinite(px, 'G', Math.fround(g));
    if (!Number.isFinite(Math.fround(b))) throw pixelNonFinite(px, 'B', Math.fround(b));
    for (const { st, lut } of prepared) {
      if (st.exp !== undefined) { r *= st.exp; g *= st.exp; b *= st.exp; }
      if (st.gain) { r *= st.gain[0]; g *= st.gain[1]; b *= st.gain[2]; }
      if (st.lift) { r += st.lift[0]; g += st.lift[1]; b += st.lift[2]; }
      if (st.gamma) {
        if (st.gamma[0] !== 1 && r > 0) r **= 1 / st.gamma[0];
        if (st.gamma[1] !== 1 && g > 0) g **= 1 / st.gamma[1];
        if (st.gamma[2] !== 1 && b > 0) b **= 1 / st.gamma[2];
      }
      if (st.contrast !== undefined) { r = (r - 0.18) * st.contrast + 0.18; g = (g - 0.18) * st.contrast + 0.18; b = (b - 0.18) * st.contrast + 0.18; }
      if (st.sat !== undefined) { const y = 0.2126 * r + 0.7152 * g + 0.0722 * b; r = y + (r - y) * st.sat; g = y + (g - y) * st.sat; b = y + (b - y) * st.sat; }
      if (st.curve !== undefined && st.curve !== 1) { r = (r - 0.18) * st.curve + 0.18; g = (g - 0.18) * st.curve + 0.18; b = (b - 0.18) * st.curve + 0.18; }
      if (!Number.isFinite(Math.fround(r))) throw pixelNonFinite(px, 'R', Math.fround(r));
      if (!Number.isFinite(Math.fround(g))) throw pixelNonFinite(px, 'G', Math.fround(g));
      if (!Number.isFinite(Math.fround(b))) throw pixelNonFinite(px, 'B', Math.fround(b));
      if (lut) {
        r = lookupLut1D(r, lut); g = lookupLut1D(g, lut); b = lookupLut1D(b, lut);
        if (!Number.isFinite(Math.fround(r))) throw pixelNonFinite(px, 'R', Math.fround(r));
        if (!Number.isFinite(Math.fround(g))) throw pixelNonFinite(px, 'G', Math.fround(g));
        if (!Number.isFinite(Math.fround(b))) throw pixelNonFinite(px, 'B', Math.fround(b));
      }
    }
    const fr = Math.fround(r * a), fg = Math.fround(g * a), fb = Math.fround(b * a);
    if (!Number.isFinite(fr)) throw pixelNonFinite(px, 'R', fr);
    if (!Number.isFinite(fg)) throw pixelNonFinite(px, 'G', fg);
    if (!Number.isFinite(fb)) throw pixelNonFinite(px, 'B', fb);
    buf[i] = fr; buf[i + 1] = fg; buf[i + 2] = fb; buf[i + 3] = a;
  }
}

/** 预乘线性 RGBA 调色管线：支持 { lift?, gamma?, gain? } 与三级 { pre?, look?, post? }，先解预乘调色再重新预乘；越界/溢出 fail-closed */
export function applyGradeLinearRgba(rgba, grade, out = new Float32Array(rgba.length), { resolveLut } = {}) {
  assertRgbaBuf(rgba, '/rgba'); assertRgbaBuf(out, '/out');
  if (out.length !== rgba.length) throw invalidArgument('/out', out.length, `长度 ${rgba.length}`);
  assertSafeRecord(grade, '/grade');
  const keys = Object.keys(grade);
  if (!keys.length) throw invalidArgument('/grade', grade, '非空调色对象');
  const isStage = keys.every((k) => STAGE_KEYS.has(k));
  const isCdl = keys.every((k) => CDL_KEYS.has(k));
  const isLegacy = keys.every((k) => LEGACY_GRADE_KEYS.has(k)) && Object.hasOwn(grade, 'contrastCurve');
  if (!isStage && !isCdl && !isLegacy) throw invalidArgument('/grade', keys, '{lift,gamma,gain} | {pre,look,post} | {paletteHex,contrastCurve,saturation}');
  if (out !== rgba) out.set(rgba);
  if (isStage) {
    const stages = [];
    for (const name of ['pre', 'look', 'post']) {
      if (grade[name] !== undefined) stages.push({ name, st: validateStage(grade[name], `/grade/${name}`) });
    }
    applyStages(out, stages, resolveLut);
  } else if (isCdl) {
    applyStages(out, [{ name: 'cdl', st: validateStage(grade, '/grade') }], resolveLut);
  } else {
    const legacy = grade.saturation !== undefined ? { contrastCurve: grade.contrastCurve, saturation: grade.saturation } : { contrastCurve: grade.contrastCurve };
    applyStages(out, [{ name: 'legacy', st: validateStage(legacy, '/grade') }], resolveLut);
  }
  return out;
}

function resolveLayerBuf(layer, ctx, resolveLayer, path) {
  let buf;
  if (typeof resolveLayer === 'function') buf = resolveLayer(layer, ctx);
  else if (resolveLayer instanceof Map && resolveLayer.has(layer.module)) {
    const e = resolveLayer.get(layer.module); buf = typeof e === 'function' ? e(ctx) : e;
  } else if (plainRecord(resolveLayer) && Object.hasOwn(resolveLayer, layer.module)) {
    const e = resolveLayer[layer.module]; buf = typeof e === 'function' ? e(ctx) : e;
  } else {
    throw invalidArgument(`${path}/module`, layer.module, '已注册的图层模块（需提供 resolveLayer）');
  }
  if (!(buf instanceof Float32Array) || buf.length !== ctx.base.length) throw invalidArgument(`${path}/pixels`, buf, `长度为 ${ctx.base.length} 的 Float32Array`);
  return buf;
}

/** 执行 extensions['beiming.look'] 栈：raw:true 直通，layers[] 线性按序合成，grade 执行 CDL 或三级调色 */
export function applyLookStack(base, lookOrExt, opts = {}) {
  assertRgbaBuf(base, '/base');
  const out = opts.out ?? new Float32Array(base.length);
  assertRgbaBuf(out, '/out');
  if (out.length !== base.length) throw invalidArgument('/out', out.length, `长度 ${base.length}`);
  const look = plainRecord(lookOrExt) && Object.hasOwn(lookOrExt, 'beiming.look') ? lookOrExt['beiming.look'] : lookOrExt;
  if (look === undefined || look === null) { if (out !== base) out.set(base); return out; }
  assertSafeRecord(look, '/beiming.look', LOOK_KEYS);
  if (look.raw !== undefined && typeof look.raw !== 'boolean') throw invalidArgument('/beiming.look/raw', look.raw, '布尔值');
  if (look.layers !== undefined) {
    if (!Array.isArray(look.layers) || look.layers.length < 1 || look.layers.length > 32) throw invalidArgument('/beiming.look/layers', look.layers, '1..32 个图层对象数组');
    look.layers.forEach((layer, idx) => {
      const p = `/beiming.look/layers/${idx}`;
      assertSafeRecord(layer, p, LAYER_KEYS);
      assertSafeRelPath(layer.module, `${p}/module`);
      if (layer.params !== undefined) assertSafeRecord(layer.params, `${p}/params`);
      if (layer.opacity !== undefined) checkFiniteNum(layer.opacity, `${p}/opacity`, 0, 1);
      if (layer.blendMode !== undefined && (typeof layer.blendMode !== 'string' || !BLEND_SET.has(layer.blendMode))) {
        throw invalidArgument(`${p}/blendMode`, layer.blendMode, LOOK_BLEND_MODES.join(' | '));
      }
    });
  } else if (!look.raw) throw invalidArgument('/beiming.look/layers', look.layers, '1..32 个图层对象数组');
  if (out !== base) out.set(base);
  if (look.raw === true) return out;
  for (let i = 0; i < (look.layers ?? []).length; i++) {
    const layer = look.layers[i];
    const ctx = { base: out, width: opts.width ?? null, height: opts.height ?? null, frame: opts.frame ?? 0, index: i, module: layer.module, params: layer.params ?? {} };
    const layerBuf = resolveLayerBuf(layer, ctx, opts.resolveLayer, `/beiming.look/layers/${i}`);
    blendLinearRgba(out, layerBuf, out, { opacity: layer.opacity ?? 1, blendMode: layer.blendMode ?? 'normal' });
  }
  if (look.grade !== undefined) applyGradeLinearRgba(out, look.grade, out, { resolveLut: opts.resolveLut });
  return out;
}
