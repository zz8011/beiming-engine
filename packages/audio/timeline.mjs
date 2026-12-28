// 全局采样点换算：一律走 BigInt 有理数算术，不经过浮点中间量。
//
// 口径：
//   采样率 48000 Hz（可覆盖）。帧率是 "分子/分母" 的正有理数。
//   采样点 = round((frame + sub) × 采样率 × den / num)，round 是四舍五入（half-up，与 Math.round 同向）。
//   sub 是 [0, 1) 的浮点小数：量化到 2^-20 帧（1/1048576 帧）后参与 BigInt 运算，
//   量化误差 ≤ 0.5 / 2^20 帧，在 48 kHz 下远小于 0.001 个采样点。
//   非整帧率（24000/1001、30000/1001）跨镜头累积时不再有浮点漂移：每一步都是整数除法。
//
// 锚点（onset / pcenter / peak）把音色听感重心对到事件采样点，回推后的起点可能落在第 0 个采样点之前：
// 这里只给结构化诊断，不静默截断，截断量由调用方决定怎么用。

const SUB_BITS = 20n;
const SUB_ONE = 1n << SUB_BITS;
const SUB_SCALE = Number(SUB_ONE);

export const SAMPLE_RATE = 48000;
/** AAC-LC 标准编码器前置延迟（MDCT priming delay）：1024 采样点 */
export const AAC_PREROLL_SAMPLES = 1024;
/** 允许的最大 AAC preroll 采样数上限（48 kHz 下 1 秒，超出即视为非法配置 fail-closed） */
export const MAX_AAC_PREROLL_SAMPLES = 48000;

/** "分子/分母" → { num, den }；只收正整数比，且必须在安全整数范围内 */
export function parseRational(value, what = 'fps') {
  const m = /^([1-9][0-9]*)\/([1-9][0-9]*)$/.exec(String(value));
  if (!m) throw new Error(`${what} 要写成 "分子/分母"，给的是 ${JSON.stringify(value)}`);
  const num = Number(m[1]);
  const den = Number(m[2]);
  if (!Number.isSafeInteger(num) || !Number.isSafeInteger(den)) {
    throw new Error(`${what} 的分子分母超出安全整数范围，给的是 ${JSON.stringify(value)}`);
  }
  return { num, den };
}

/** 向下取整的整数除法（BigInt 的 / 是向零截断） */
function floorDiv(n, d) {
  const q = n / d;
  return n % d !== 0n && n < 0n ? q - 1n : q;
}

/** half-up：floor(n/d + 1/2) */
function roundDiv(n, d) {
  return floorDiv(2n * n + d, 2n * d);
}

function toRational(fps) {
  if (fps && typeof fps === 'object' && Number.isSafeInteger(fps.num) && Number.isSafeInteger(fps.den)) {
    if (fps.num <= 0 || fps.den <= 0) throw new Error(`fps 的分子分母必须是正整数，给的是 ${fps.num}/${fps.den}`);
    return fps;
  }
  if (fps && typeof fps === 'object') throw new Error(`fps 的分子分母必须是安全整数，给的是 ${fps.num}/${fps.den}`);
  return parseRational(fps);
}

function toSampleRate(sampleRate) {
  if (!Number.isSafeInteger(sampleRate) || sampleRate <= 0) throw new Error(`采样率必须是正整数，给的是 ${sampleRate}`);
  return BigInt(sampleRate);
}

function subToScaled(sub) {
  if (sub === undefined || sub === null) return 0n;
  if (typeof sub !== 'number' || !Number.isFinite(sub)) throw new Error(`sub 必须是有限数，给的是 ${sub}`);
  if (sub < 0 || sub >= 1) throw new RangeError(`sub 超出可表示范围 [0, 1)，给的是 ${sub}`);
  const scaled = Math.round(sub * SUB_SCALE);
  if (!Number.isSafeInteger(scaled)) throw new Error(`sub 超出可表示范围，给的是 ${sub}`);
  return BigInt(scaled);
}

/**
 * 事件时刻 → 采样点（全局 BigInt 换算）。
 * frame 可以是整数帧号，sub 是 [0, 1) 的小数帧。
 */
export function frameToSample(frame, sub, fps, sampleRate = SAMPLE_RATE) {
  if (!Number.isSafeInteger(frame)) throw new RangeError(`frame 必须是整数且在安全范围内，给的是 ${frame}`);
  const { num, den } = toRational(fps);
  const scaled = BigInt(frame) * SUB_ONE + subToScaled(sub);
  const sample = roundDiv(scaled * toSampleRate(sampleRate) * BigInt(den), SUB_ONE * BigInt(num));
  if (sample > BigInt(Number.MAX_SAFE_INTEGER) || sample < BigInt(Number.MIN_SAFE_INTEGER)) throw new RangeError('采样点超出安全整数范围');
  return Number(sample);
}

/** 全片时长（采样点）：frames × 采样率 × den / num，四舍五入 */
export function filmSampleCount(frames, fps, sampleRate = SAMPLE_RATE) {
  if (!Number.isSafeInteger(frames) || frames < 0) throw new RangeError(`frames 必须是非负整数且在安全范围内，给的是 ${frames}`);
  return frameToSample(frames, 0, fps, sampleRate);
}

/** 与 frameToSample 等价的「全局帧」写法：显式要求整数帧，sub 恒为 0 */
export function globalSample(globalFrame, fps, sampleRate = SAMPLE_RATE) {
  return frameToSample(globalFrame, 0, fps, sampleRate);
}

/**
 * 锚点回推：起点 = 事件采样点 − 锚点偏移。
 * 起点 < 0 说明锚点越过了第 0 帧，返回的结构化诊断由调用方落到 placements / diagnostics 里，不静默截断。
 */
export function anchorStart(sample, anchor, context = {}) {
  if (!Number.isSafeInteger(sample) || !Number.isSafeInteger(anchor)) {
    throw new RangeError(`sample 与 anchor 必须是整数且在安全范围内，给的是 ${sample} 与 ${anchor}`);
  }
  const offset = BigInt(sample) - BigInt(anchor);
  if (offset > BigInt(Number.MAX_SAFE_INTEGER) || offset < BigInt(Number.MIN_SAFE_INTEGER)) throw new RangeError('锚点起点超出安全整数范围');
  const start = Number(offset);
  const diagnostics = [];
  if (start < 0) {
    diagnostics.push({
      code: 'AUDIO_ANCHOR_BEFORE_FRAME_ZERO',
      eventId: context.eventId ?? null,
      frame: context.frame ?? null,
      sync: context.sync ?? null,
      sample,
      anchor,
      start,
      clippedSamples: -start,
      message: `锚点 ${context.sync ?? 'anchor'} 回推 ${anchor} 个采样点越过了第 0 帧（事件在第 ${sample} 个采样点），头部 ${-start} 个采样点被截掉`,
    });
  }
  return { start, diagnostics };
}

/** 校验 AAC preroll 采样数：缺省 1024；负数、浮点、NaN/Infinity、超界值一律 fail-closed */
export function normalizeAacPrerollSamples(aacPrerollSamples = AAC_PREROLL_SAMPLES) {
  if (typeof aacPrerollSamples !== 'number' || !Number.isSafeInteger(aacPrerollSamples)
    || aacPrerollSamples < 0 || aacPrerollSamples > MAX_AAC_PREROLL_SAMPLES) {
    throw new RangeError(`aacPrerollSamples 必须是 0..${MAX_AAC_PREROLL_SAMPLES} 的安全整数，给的是 ${aacPrerollSamples}`);
  }
  return aacPrerollSamples;
}

/** 计算 AAC preroll 前置延迟补偿与精确零尾缀裁剪计划（tailErrorSamples 恒为 0） */
export function computeAacPrerollPlan(targetSamples, { aacPrerollSamples = AAC_PREROLL_SAMPLES, sampleRate = SAMPLE_RATE } = {}) {
  if (typeof targetSamples !== 'number' || !Number.isSafeInteger(targetSamples) || targetSamples <= 0) {
    throw new RangeError(`targetSamples 必须是正安全整数，给的是 ${targetSamples}`);
  }
  toSampleRate(sampleRate);
  const preroll = normalizeAacPrerollSamples(aacPrerollSamples);
  if (preroll > Number.MAX_SAFE_INTEGER - targetSamples) {
    throw new RangeError(`aacPrerollSamples(${preroll}) + targetSamples(${targetSamples}) 超出安全整数范围`);
  }
  return Object.freeze({
    targetSamples,
    aacPrerollSamples: preroll,
    preTrimSamples: targetSamples + preroll,
    trimStartSample: preroll,
    trimEndSample: preroll + targetSamples,
    trimmedSamples: targetSamples,
    tailErrorSamples: 0,
    sampleRate,
  });
}

/** 按 AAC preroll 计划从解码 PCM 中裁去前置延迟与尾部填充，保证返回精确 targetSamples（0 尾缀误差） */
export function trimAacPrerollSamples(samples, targetSamples, opts = {}) {
  if (!(samples instanceof Float32Array)) {
    throw new TypeError('samples 必须是 Float32Array');
  }
  const plan = computeAacPrerollPlan(targetSamples, opts);
  if (samples.length < plan.trimEndSample) {
    throw new RangeError(`解码样本长度 ${samples.length} 小于所需 trimEndSample=${plan.trimEndSample}`);
  }
  return samples.slice(plan.trimStartSample, plan.trimEndSample);
}
