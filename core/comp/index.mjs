// 北冥引擎 · core/comp 统一导出入口（Rank 3）：合成与 WASM SIMD128 稳定桶。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import { CoreError } from '../kernel/errors.mjs';
import { alphaOverToSrgb8 as alphaOverToSrgb8Buffer, encodeSrgb8 as encodeSrgb8Buffer } from './alpha-over.mjs';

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

function readRgba4(value, path, { range = false } = {}) {
  if ((!Array.isArray(value) && !ArrayBuffer.isView(value)) || value.length !== 4) {
    throw invalidArgument(path, value, '4 元 RGBA 数值数组');
  }
  const rgba = [value[0], value[1], value[2], value[3]];
  for (let i = 0; i < CHANNELS; i++) {
    if (typeof rgba[i] !== 'number') throw invalidArgument(`${path}/${i}`, rgba[i], '有限数值');
    if (!Number.isFinite(rgba[i])) throw pixelNonFinite(path, CHANNEL_NAMES[i], rgba[i]);
    if (range && (rgba[i] < 0 || rgba[i] > 1)) throw invalidArgument(`${path}/${i}`, rgba[i], '[0, 1] 内的数值');
  }
  return rgba;
}

function readRect(value, path, width, height) {
  if ((!Array.isArray(value) && !ArrayBuffer.isView(value)) || value.length !== 4) {
    throw invalidArgument(path, value, '[x0, y0, x1, y1] 四元整数矩形');
  }
  const [x0, y0, x1, y1] = value;
  for (const [index, coordinate] of [x0, y0, x1, y1].entries()) {
    if (!Number.isSafeInteger(coordinate)) throw invalidArgument(`${path}/${index}`, coordinate, '整数坐标');
  }
  if (!(x0 >= 0 && x0 < x1 && x1 <= width) || !(y0 >= 0 && y0 < y1 && y1 <= height)) {
    throw invalidArgument(path, [x0, y0, x1, y1], `0 <= x0 < x1 <= ${width} 且 0 <= y0 < y1 <= ${height}`);
  }
  return [x0, y0, x1, y1];
}

/**
 * 创建整帧合成器：预分配并复用线性工作缓冲，矩形层在线性光空间做预乘 Alpha-Over，
 * 最后经 WASM SIMD128（或标量回退）整帧编码成 8 位 sRGB。dispose 后禁止继续使用。
 */
export function createCompositor({ width, height, pool = null, simd = true } = {}) {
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
    for (let i = 0; i < pixels; i++) {
      const j = i * CHANNELS;
      linear[j] = r0;
      linear[j + 1] = g0;
      linear[j + 2] = b0;
      linear[j + 3] = a0;
    }

    for (let layerIndex = 0; layerIndex < layers.length; layerIndex++) {
      const layer = layers[layerIndex];
      const path = `/layers/${layerIndex}`;
      if (layer === null || typeof layer !== 'object' || Array.isArray(layer)) {
        throw invalidArgument(path, layer, '图层对象');
      }
      const rgba = readRgba4(layer.rgba, `${path}/rgba`);
      const [x0, y0, x1, y1] = readRect(layer.rect, `${path}/rect`, width, height);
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

    const out = new Uint8Array(pixels * CHANNELS);
    encodeSrgb8Buffer(linear, out, { pool, simd });
    return out;
  }

  function compositeBuffers(base, overlay, out = new Uint8Array(pixels * CHANNELS)) {
    ensureActive();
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
