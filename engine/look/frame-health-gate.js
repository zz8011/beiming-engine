// 北冥引擎 · 线性 Rec.709 帧健康门禁（纯确定性 CPU 校验，无浏览器依赖）：
// 供 r187-look-regression 与 lookdev/sweep 等消费 RGBA 读回缓冲做逐像素质量与中性灰门禁判定。
//
//   evaluateFrameHealth(rgba, width, height, opts?)
//     rgba    Float32Array | Uint8Array | Uint8ClampedArray（长度必须精确等于 width * height * 4）
//     opts    {
//               mode = 'color' | 'neutral',
//               maxDarkRatio = 0.02,
//               maxClipRatio = 0.01,
//               darkLumaThreshold = 4 / 255,
//               clipThreshold = 0.999,
//               neutralTol = 0,
//             }
//     返回    { pass, format, width, height, totalPixels, nonFiniteCount,
//               darkCount, darkRatio, clipCount, clipRatio, neutralLeakCount, violations }
//
//   evaluateNeutralConsistency(rgba, width, height, opts?)
//     强制 mode = 'neutral' 的便捷门禁入口（校验每像素 RGB 两两差 <= neutralTol；
//     8-bit 缓冲在整数域算字节差再除 255，避免浮点舍入在单字节容限上误拒）。
//
// 门禁灵感源自 gokayfem/glsl-studies@fbd8580b（MIT 许可）：tools/webgl.py 与 prompt.md；
// 独立以纯 JavaScript 实现，非法尺寸、非支持缓冲、长度不匹配或无效门限配置一律 Fail-Closed 抛带错误码的 Error。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
// SPDX-FileCopyrightText: 2026 gokayfem (glsl-studies@fbd8580b, MIT)

export const DEFAULT_DARK_LUMA_THRESHOLD = 4 / 255;
export const DEFAULT_MAX_DARK_RATIO = 0.02;
export const DEFAULT_CLIP_THRESHOLD = 0.999;
export const DEFAULT_CLIP_U8_THRESHOLD = 255;
export const DEFAULT_MAX_CLIP_RATIO = 0.01;
export const DEFAULT_NEUTRAL_TOL = 0;

function gateError(code, message) {
  const err = new Error(`${code}: ${message}`);
  err.code = code;
  return err;
}

function validateNonNegNumber(value, name, max = Infinity) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > max) {
    throw gateError('frame-gate.invalid-options', `${name} must be a finite number in [0, ${max}]`);
  }
  return value;
}

function resolveFormat(rgba) {
  if (rgba instanceof Float32Array) return 'float32';
  if (rgba instanceof Uint8Array || rgba instanceof Uint8ClampedArray) return 'uint8';
  throw gateError(
    'frame-gate.unsupported-buffer',
    'rgba must be Float32Array, Uint8Array, or Uint8ClampedArray',
  );
}

function resolveOptions(opts) {
  if (opts !== undefined && opts !== null && (typeof opts !== 'object' || Array.isArray(opts))) {
    throw gateError('frame-gate.invalid-options', 'opts must be a plain object');
  }
  const o = opts ?? {};
  const mode = o.mode ?? 'color';
  if (mode !== 'color' && mode !== 'neutral') {
    throw gateError('frame-gate.invalid-options', `unsupported mode: ${String(mode)}`);
  }
  return {
    mode,
    maxDarkRatio: validateNonNegNumber(o.maxDarkRatio ?? DEFAULT_MAX_DARK_RATIO, 'maxDarkRatio', 1),
    maxClipRatio: validateNonNegNumber(o.maxClipRatio ?? DEFAULT_MAX_CLIP_RATIO, 'maxClipRatio', 1),
    darkLumaThreshold: validateNonNegNumber(o.darkLumaThreshold ?? DEFAULT_DARK_LUMA_THRESHOLD, 'darkLumaThreshold'),
    clipThreshold: o.clipThreshold === undefined
      ? null
      : validateNonNegNumber(o.clipThreshold, 'clipThreshold'),
    neutralTol: validateNonNegNumber(o.neutralTol ?? DEFAULT_NEUTRAL_TOL, 'neutralTol'),
  };
}

export function evaluateFrameHealth(rgba, width, height, opts) {
  if (!Number.isInteger(width) || width <= 0 || !Number.isInteger(height) || height <= 0) {
    throw gateError('frame-gate.invalid-dimensions', `width and height must be positive integers (got ${width}x${height})`);
  }
  const totalPixels = width * height;
  const expectedLength = totalPixels * 4;
  if (!Number.isSafeInteger(expectedLength)) {
    throw gateError('frame-gate.invalid-dimensions', `frame dimensions exceed safe integer range: ${width}x${height}`);
  }
  const format = resolveFormat(rgba);
  if (rgba.length !== expectedLength) {
    throw gateError(
      'frame-gate.buffer-length-mismatch',
      `expected ${expectedLength} elements for ${width}x${height} RGBA buffer, got ${rgba.length}`,
    );
  }
  const cfg = resolveOptions(opts);
  const clipThresh = cfg.clipThreshold ?? DEFAULT_CLIP_THRESHOLD;
  const clipU8Thresh = cfg.clipThreshold === null ? DEFAULT_CLIP_U8_THRESHOLD : cfg.clipThreshold * 255;

  let nonFiniteCount = 0;
  let darkCount = 0;
  let clipCount = 0;
  let neutralLeakCount = 0;

  if (format === 'float32') {
    for (let i = 0; i < expectedLength; i += 4) {
      const r = rgba[i];
      const g = rgba[i + 1];
      const b = rgba[i + 2];
      const a = rgba[i + 3];
      if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b) || !Number.isFinite(a)) {
        nonFiniteCount++;
        continue;
      }
      const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      if (luma < cfg.darkLumaThreshold) darkCount++;
      if (Math.max(r, g, b) >= clipThresh) clipCount++;
      // 通道两两取差而不是只看相邻对：RGB 单调排列时相邻差都在容差内
      // 但 r 与 b 的跨度可能超容差（Codex 行评 #4920519025）。
      if (cfg.mode === 'neutral' && Math.max(Math.abs(r - g), Math.abs(g - b), Math.abs(r - b)) > cfg.neutralTol) {
        neutralLeakCount++;
      }
    }
  } else {
    for (let i = 0; i < expectedLength; i += 4) {
      const r8 = rgba[i];
      const g8 = rgba[i + 1];
      const b8 = rgba[i + 2];
      const r = r8 / 255;
      const g = g8 / 255;
      const b = b8 / 255;
      const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      if (luma < cfg.darkLumaThreshold) darkCount++;
      if (Math.max(r8, g8, b8) >= clipU8Thresh) clipCount++;
      // 中性灰差值先在 8-bit 整数域取绝对差再一次性除 255：逐通道先除会引入
      // r/255 - g/255 的浮点舍入，让相邻字节（如 32 vs 33）在 neutralTol = 1/255
      // 这类「恰好一个字节」的容限上被误拒。
      if (cfg.mode === 'neutral') {
        const deltaU8 = Math.max(Math.abs(r8 - g8), Math.abs(g8 - b8), Math.abs(r8 - b8));
        if (deltaU8 / 255 > cfg.neutralTol) neutralLeakCount++;
      }
    }
  }

  const darkRatio = darkCount / totalPixels;
  const clipRatio = clipCount / totalPixels;
  const violations = [];

  if (nonFiniteCount > 0) {
    violations.push({
      code: 'frame-gate.non-finite',
      message: `detected ${nonFiniteCount} non-finite pixels (NaN/Infinity)`,
      actual: nonFiniteCount,
      limit: 0,
    });
  }
  if (darkRatio > cfg.maxDarkRatio) {
    violations.push({
      code: 'frame-gate.dead-black-ratio',
      message: `dead-black pixel ratio ${darkRatio.toFixed(6)} exceeds maxDarkRatio ${cfg.maxDarkRatio}`,
      actual: darkRatio,
      limit: cfg.maxDarkRatio,
    });
  }
  if (clipRatio > cfg.maxClipRatio) {
    violations.push({
      code: 'frame-gate.clip-ratio',
      message: `clipped pixel ratio ${clipRatio.toFixed(6)} exceeds maxClipRatio ${cfg.maxClipRatio}`,
      actual: clipRatio,
      limit: cfg.maxClipRatio,
    });
  }
  if (cfg.mode === 'neutral' && neutralLeakCount > 0) {
    violations.push({
      code: 'frame-gate.neutral-color-leak',
      message: `detected ${neutralLeakCount} non-neutral pixels exceeding neutralTol ${cfg.neutralTol}`,
      actual: neutralLeakCount,
      limit: 0,
    });
  }

  return {
    pass: violations.length === 0,
    format,
    width,
    height,
    totalPixels,
    nonFiniteCount,
    darkCount,
    darkRatio,
    clipCount,
    clipRatio,
    neutralLeakCount,
    violations,
  };
}

export function evaluateNeutralConsistency(rgba, width, height, opts) {
  if (opts !== undefined && opts !== null && (typeof opts !== 'object' || Array.isArray(opts))) {
    throw gateError('frame-gate.invalid-options', 'opts must be a plain object');
  }
  return evaluateFrameHealth(rgba, width, height, { ...(opts ?? {}), mode: 'neutral' });
}
