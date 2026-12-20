// 北冥引擎 · 线性 Rec.709 帧健康门禁（纯确定性 CPU 校验，无浏览器依赖）：
// 供 r187-look-regression 与 lookdev/sweep 等消费 RGBA 读回缓冲做逐像素质量与中性灰门禁判定。
//
//   evaluateFrameHealth(rgba, width, height, opts?)
//     rgba    Float32Array | Uint8Array | Uint8ClampedArray（长度必须精确等于 width * height * 4）
//     opts    {
//               profile = 'sdr-ui' | 'cinematic-lowkey' | 'agx-hdr',
//               mode = 'color' | 'neutral',
//               maxDarkRatio,
//               maxClipRatio,
//               darkLumaThreshold,
//               clipThreshold,
//               minLumaStddev,
//               minLumaRange,
//               neutralTol = 0,
//               allowNegativeChannels = false,
//             }
//     返回    { pass, profile, format, width, height, totalPixels, nonFiniteCount,
//               negativeChannelCount, darkCount, darkRatio, clipCount, clipRatio,
//               neutralLeakCount, lumaMin, lumaMax, lumaRange, lumaStddev, violations }
//
//   evaluateNeutralConsistency(rgba, width, height, opts?)
//     强制 mode = 'neutral' 的便捷门禁入口（校验每像素 RGB 两两差 <= neutralTol；
//     8-bit 缓冲在整数域算字节差再除 255，避免浮点舍入在单字节容限上误拒；
//     neutral 模式下跳过档位默认 minLumaStddev/minLumaRange 下限，避免合法均匀中性灰参考块被误拒，
//     但调用方显式传入 minLumaStddev/minLumaRange 时仍严格生效）。
//
// 门禁灵感源自 gokayfem/glsl-studies@fbd8580b（MIT 许可）：tools/webgl.py 与 prompt.md；
// 独立以纯 JavaScript 实现，非法尺寸、非支持缓冲、长度不匹配、未知 profile 或无效门限配置一律 Fail-Closed 抛带错误码的 Error。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
// SPDX-FileCopyrightText: 2026 gokayfem (glsl-studies@fbd8580b, MIT)

export const DEFAULT_DARK_LUMA_THRESHOLD = 4 / 255;
export const DEFAULT_MAX_DARK_RATIO = 0.02;
export const DEFAULT_CLIP_THRESHOLD = 0.999;
export const DEFAULT_CLIP_U8_THRESHOLD = 255;
export const DEFAULT_MAX_CLIP_RATIO = 0.01;
export const DEFAULT_NEUTRAL_TOL = 0;
export const DEFAULT_PROFILE = 'sdr-ui';

// 三档预算策略：
// - sdr-ui（默认）：保持历史暗部/高光/中性灰默认阈值与 minLumaStddev=0 / minLumaRange=0 判定；
//   所有档位对 Float32 负通道默认 Fail-Closed（allowNegativeChannels = false，拦截损坏/异常负辐射或负 Alpha），
//   若调用方处理合法带负值的广色域或有符号缓冲，可显式传 allowNegativeChannels: true 放行（negativeChannelCount 仍照实统计）；
// - cinematic-lowkey：放宽暗调/夜景电影画面的暗部占比（0.75），同时强制方差/动态范围下限，硬拦截死黑/低熵死屏；
// - agx-hdr：放宽 AgX HDR / 逆光画面的镜面高光与暗部阴影占比（0.25 / 0.15），同时硬拦截大面积过曝截断与低熵死屏。
// 注：neutral 模式下仅跳过档位默认的 minLumaStddev / minLumaRange 下限（均匀中性灰参考帧天然低方差），
// 显式传入 minLumaStddev / minLumaRange 时不论 mode 或单像素尺寸均强制校验。
export const FRAME_HEALTH_PROFILES = Object.freeze({
  'sdr-ui': Object.freeze({
    maxDarkRatio: DEFAULT_MAX_DARK_RATIO,
    maxClipRatio: DEFAULT_MAX_CLIP_RATIO,
    darkLumaThreshold: DEFAULT_DARK_LUMA_THRESHOLD,
    clipThreshold: null,
    minLumaStddev: 0,
    minLumaRange: 0,
    neutralTol: DEFAULT_NEUTRAL_TOL,
    allowNegativeChannels: false,
  }),
  'cinematic-lowkey': Object.freeze({
    maxDarkRatio: 0.75,
    maxClipRatio: DEFAULT_MAX_CLIP_RATIO,
    darkLumaThreshold: DEFAULT_DARK_LUMA_THRESHOLD,
    clipThreshold: null,
    minLumaStddev: 0.01,
    minLumaRange: 0.04,
    neutralTol: DEFAULT_NEUTRAL_TOL,
    allowNegativeChannels: false,
  }),
  'agx-hdr': Object.freeze({
    maxDarkRatio: 0.15,
    maxClipRatio: 0.25,
    darkLumaThreshold: DEFAULT_DARK_LUMA_THRESHOLD,
    clipThreshold: null,
    minLumaStddev: 0.01,
    minLumaRange: 0.04,
    neutralTol: DEFAULT_NEUTRAL_TOL,
    allowNegativeChannels: false,
  }),
});

function gateError(code, message) {
  const err = new Error(`${code}: ${message}`);
  err.code = code;
  return err;
}

function formatInvalidValue(value) {
  if (typeof value === 'symbol') return value.toString();
  if (typeof value === 'string') return JSON.stringify(value);
  if (
    value === null
    || value === undefined
    || typeof value === 'number'
    || typeof value === 'boolean'
    || typeof value === 'bigint'
  ) {
    return String(value);
  }
  // 两种字符串化路径都可能抛（toString: 0、Symbol.toStringTag getter 抛错、无原型对象），兜底必须是常量。
  try {
    return String(value);
  } catch {
    return '[unprintable]';
  }
}

export function resolveFrameHealthProfile(profile = DEFAULT_PROFILE) {
  if (typeof profile !== 'string' || !Object.hasOwn(FRAME_HEALTH_PROFILES, profile)) {
    throw gateError('frame-gate.invalid-options', `unsupported profile: ${formatInvalidValue(profile)}`);
  }
  return FRAME_HEALTH_PROFILES[profile];
}

function validateNonNegNumber(value, name, max = Infinity) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > max) {
    throw gateError('frame-gate.invalid-options', `${name} must be a finite number in [0, ${max}]`);
  }
  return value;
}

function validateBoolean(value, name) {
  if (typeof value !== 'boolean') {
    throw gateError('frame-gate.invalid-options', `${name} must be a boolean`);
  }
  return value;
}

function ownOption(obj, key) {
  return Object.hasOwn(obj, key) ? obj[key] : undefined;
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
  const rawProfile = ownOption(o, 'profile');
  const profile = rawProfile === undefined ? DEFAULT_PROFILE : rawProfile;
  const budget = resolveFrameHealthProfile(profile);
  const rawMode = ownOption(o, 'mode');
  const mode = rawMode ?? 'color';
  if (mode !== 'color' && mode !== 'neutral') {
    throw gateError('frame-gate.invalid-options', `unsupported mode: ${formatInvalidValue(mode)}`);
  }
  const rawClipThreshold = ownOption(o, 'clipThreshold');
  const rawMinLumaStddev = ownOption(o, 'minLumaStddev');
  const rawMinLumaRange = ownOption(o, 'minLumaRange');
  const rawAllowNegative = ownOption(o, 'allowNegativeChannels');
  return {
    profile,
    mode,
    maxDarkRatio: validateNonNegNumber(ownOption(o, 'maxDarkRatio') ?? budget.maxDarkRatio, 'maxDarkRatio', 1),
    maxClipRatio: validateNonNegNumber(ownOption(o, 'maxClipRatio') ?? budget.maxClipRatio, 'maxClipRatio', 1),
    darkLumaThreshold: validateNonNegNumber(ownOption(o, 'darkLumaThreshold') ?? budget.darkLumaThreshold, 'darkLumaThreshold'),
    clipThreshold: rawClipThreshold === undefined
      ? budget.clipThreshold
      : validateNonNegNumber(rawClipThreshold, 'clipThreshold'),
    minLumaStddev: validateNonNegNumber(rawMinLumaStddev ?? budget.minLumaStddev, 'minLumaStddev'),
    minLumaRange: validateNonNegNumber(rawMinLumaRange ?? budget.minLumaRange, 'minLumaRange'),
    neutralTol: validateNonNegNumber(ownOption(o, 'neutralTol') ?? budget.neutralTol, 'neutralTol'),
    allowNegativeChannels: rawAllowNegative === undefined
      ? budget.allowNegativeChannels
      : validateBoolean(rawAllowNegative, 'allowNegativeChannels'),
    // 与取值口径一致：显式 null 与未传等价（同 opts / mode 的 ?? 回退），标志不得反过来把档位默认下限激活。
    hasExplicitMinLumaStddev: rawMinLumaStddev != null,
    hasExplicitMinLumaRange: rawMinLumaRange != null,
  };
}

export function evaluateFrameHealth(rgba, width, height, opts) {
  if (!Number.isInteger(width) || width <= 0 || !Number.isInteger(height) || height <= 0) {
    throw gateError(
      'frame-gate.invalid-dimensions',
      `width and height must be positive integers (got ${formatInvalidValue(width)}x${formatInvalidValue(height)})`,
    );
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
  let negativeChannelCount = 0;
  let darkCount = 0;
  let clipCount = 0;
  let neutralLeakCount = 0;
  let finitePixels = 0;
  let lumaMin = Infinity;
  let lumaMax = -Infinity;
  let lumaMean = 0;
  let lumaM2 = 0;

  const recordLuma = (luma) => {
    finitePixels++;
    if (luma < lumaMin) lumaMin = luma;
    if (luma > lumaMax) lumaMax = luma;
    const delta = luma - lumaMean;
    lumaMean += delta / finitePixels;
    lumaM2 += delta * (luma - lumaMean);
  };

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
      if (r < 0 || g < 0 || b < 0 || a < 0) negativeChannelCount++;
      const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      recordLuma(luma);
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
      recordLuma(luma);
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
  const hasFinite = finitePixels > 0;
  const safeLumaMin = hasFinite ? lumaMin : 0;
  const safeLumaMax = hasFinite ? lumaMax : 0;
  const lumaRange = hasFinite ? safeLumaMax - safeLumaMin : 0;
  const lumaStddev = finitePixels > 1 ? Math.sqrt(lumaM2 / finitePixels) : 0;
  const violations = [];

  if (nonFiniteCount > 0) {
    violations.push({
      code: 'frame-gate.non-finite',
      message: `detected ${nonFiniteCount} non-finite pixels (NaN/Infinity)`,
      actual: nonFiniteCount,
      limit: 0,
    });
  }
  if (!cfg.allowNegativeChannels && negativeChannelCount > 0) {
    violations.push({
      code: 'frame-gate.negative-channel',
      message: `detected ${negativeChannelCount} pixels with negative channel values`,
      actual: negativeChannelCount,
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
  // 档位默认的动态范围下限在单像素与 neutral 模式（均匀中性灰参考块天然零方差）下跳过；
  // 调用方显式指定 minLumaStddev / minLumaRange 时，仅对应项不论单像素或 neutral 模式均强制生效。
  const checkProfileDynamicRange = hasFinite && totalPixels > 1 && cfg.mode === 'color';
  if (hasFinite) {
    if ((cfg.hasExplicitMinLumaStddev || checkProfileDynamicRange) && cfg.minLumaStddev > 0 && lumaStddev < cfg.minLumaStddev) {
      violations.push({
        code: 'frame-gate.low-dynamic-range',
        message: `luma stddev ${lumaStddev.toFixed(6)} below minLumaStddev ${cfg.minLumaStddev}`,
        actual: lumaStddev,
        limit: cfg.minLumaStddev,
      });
    } else if ((cfg.hasExplicitMinLumaRange || checkProfileDynamicRange) && cfg.minLumaRange > 0 && lumaRange < cfg.minLumaRange) {
      violations.push({
        code: 'frame-gate.low-dynamic-range',
        message: `luma range ${lumaRange.toFixed(6)} below minLumaRange ${cfg.minLumaRange}`,
        actual: lumaRange,
        limit: cfg.minLumaRange,
      });
    }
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
    profile: cfg.profile,
    format,
    width,
    height,
    totalPixels,
    nonFiniteCount,
    negativeChannelCount,
    darkCount,
    darkRatio,
    clipCount,
    clipRatio,
    neutralLeakCount,
    lumaMin: safeLumaMin,
    lumaMax: safeLumaMax,
    lumaRange,
    lumaStddev,
    violations,
  };
}

export function evaluateNeutralConsistency(rgba, width, height, opts) {
  if (opts !== undefined && opts !== null && (typeof opts !== 'object' || Array.isArray(opts))) {
    throw gateError('frame-gate.invalid-options', 'opts must be a plain object');
  }
  return evaluateFrameHealth(rgba, width, height, { ...(opts ?? {}), mode: 'neutral' });
}
