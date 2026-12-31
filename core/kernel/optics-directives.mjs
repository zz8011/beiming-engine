// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
// DirectorSpec v2 DOP 指令的确定性降级：optics.is_still_macro（微距防微抖调色）与 optics.cut_style 的 silent_boom / j_cut。
// 只产数据（FFmpeg 滤镜串、采样级增益、音频入点），不起 FFmpeg、不碰文件；两个可选字段缺省时不产出任何指令，既有作品零变化。
import { CoreError } from './errors.mjs';

/** 四个数依次是亮度空域、色度空域、亮度时域、色度时域的降噪强度 */
export const STILL_MACRO_DENOISE_FILTER = 'hqdn3d=1.2:1.0:3.0:2.5';
const SHARPEN_FILTER = 'unsharp';
/** -20 dB 挖槽：线性增益 0.10，入、出端各 120 ms 线性斜坡 */
export const SILENT_BOOM = Object.freeze({ gain: 0.1, rampSec: 0.12 });
/** 声先画后：对白入点提前 0.35 s。0.45 - 0.35 = 0.10 高于 0.05 的下限，所以命中时提前量不会被下限截短 */
export const J_CUT = Object.freeze({ prelapSec: 0.35, maxOffsetSec: 0.65, minDialogueSec: 0.45, minAudioInSec: 0.05 });
/** 秒。帧换算成秒有舍入误差，判定门槛放宽这一点，恰好卡在门槛上的对白不被浮点翻掉 */
const SEC_EPSILON = 1e-9;
/** 768 kHz（DXD 上限）以上的采样率不认：再高采样下标就出不了安全整数 */
const MAX_AUDIO_SAMPLE_RATE = 768000;
const UNSHARPEN_WORD = /\bunsharp\b/i;

function fail(code, path, received, expected) {
  throw new CoreError({ code, path, received, expected });
}

function nonNegSec(value, path) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    fail('DIRECTORSPEC_INVALID_CUT_TIME', path, value, '非负有限秒数');
  }
  return value;
}

/** 挖槽与镜头时间窗共用的合法性口径：两端非负有限、tb > ta；零长与逆序都拒收。 */
function assertWindow(ta, tb, path) {
  nonNegSec(ta, `${path}/ta`);
  nonNegSec(tb, `${path}/tb`);
  if (!(tb > ta)) fail('DIRECTORSPEC_INVALID_CUT_WINDOW', `${path}/tb`, tb, `大于 ta (${ta}) 的时间窗终点`);
}

/** 滤镜串的滤镜名，认得前置的 [label] 垫标；只有标签或空串时返回 undefined。 */
const filterName = filter => filter.replace(/^(?:\[[^\]]*\])*/, '').match(/^[A-Za-z0-9_]+/)?.[0];

/**
 * 微距防微抖调色档。planned 是调色管线原本要给这个镜头挂的滤镜，每项一个 `名=参数`（可带前置 [label]）。
 * is_still_macro === true：摘掉一切 unsharp 锐化（逐帧锐化会让 AI 微距画面闪烁），链尾挂 hqdn3d；
 * false 或缺省：原样返回同一个数组。
 */
export function stillMacroGradeFilters(optics, planned = []) {
  const flag = optics?.is_still_macro;
  if (flag !== undefined && typeof flag !== 'boolean') fail('DIRECTORSPEC_INVALID_STILL_MACRO', '/optics/is_still_macro', flag, '布尔值');
  if (!Array.isArray(planned) || planned.some(f => typeof f !== 'string' || f.length === 0)) {
    fail('DIRECTORSPEC_INVALID_GRADE_FILTERS', '/grade', planned, '非空 FFmpeg 滤镜串数组');
  }
  if (flag !== true) return planned;
  const kept = planned.filter(f => filterName(f) !== SHARPEN_FILTER);
  // 一项里塞了多段链时靠名字摘不干净；只要还搜得到 unsharp 字样就拒收，不静默放行锐化。
  if (kept.some(f => UNSHARPEN_WORD.test(f))) fail('DIRECTORSPEC_SHARPEN_NOT_REMOVABLE', '/grade', kept, '每项只含一个滤镜、不残留 unsharp 的数组');
  return [...kept, STILL_MACRO_DENOISE_FILTER];
}

// 只认 silentBoomEnvelope 自己会产出的形状：斜坡在 [1, min(120 ms, 半窗)] 个采样之内，增益恒为 0.10
const isEnvelope = env => env !== null && typeof env === 'object'
  && Number.isSafeInteger(env.sampleRate) && env.sampleRate > 0 && env.sampleRate <= MAX_AUDIO_SAMPLE_RATE
  && Number.isSafeInteger(env.start) && env.start >= 0 && Number.isSafeInteger(env.end)
  && Number.isSafeInteger(env.ramp) && env.ramp >= 1 && env.ramp <= Math.min(Math.round(SILENT_BOOM.rampSec * env.sampleRate), (env.end - env.start) / 2)
  && env.gain === SILENT_BOOM.gain;

function assertEnvelope(env, path) {
  if (!isEnvelope(env)) fail('DIRECTORSPEC_INVALID_CUT_WINDOW', path, env, 'silentBoomEnvelope 返回的包络');
}

/**
 * silent_boom 挖槽的采样级包络。窗口 [ta, tb] 内增益从 1 线性降到 gain 再回到 1，两端各 ramp 个采样；
 * 窗口短于两个斜坡时斜坡对称夹到半窗，不越界。start、end 是采样下标，这两点增益恰为 1，与窗外衔接无跳变。
 */
export function silentBoomEnvelope(opts, path = '/audio') {
  const { ta, tb, sampleRate } = opts ?? {};
  if (!Number.isSafeInteger(sampleRate) || sampleRate <= 0 || sampleRate > MAX_AUDIO_SAMPLE_RATE) {
    fail('DIRECTORSPEC_INVALID_SAMPLE_RATE', `${path}/sampleRate`, sampleRate, `1..${MAX_AUDIO_SAMPLE_RATE} 的整数采样率`);
  }
  assertWindow(ta, tb, path);
  const start = Math.round(ta * sampleRate), end = Math.round(tb * sampleRate);
  if (end - start < 2) fail('DIRECTORSPEC_INVALID_CUT_WINDOW', `${path}/tb`, tb, `在 ${sampleRate} Hz 下至少跨 2 个采样点的窗口终点`);
  return Object.freeze({
    sampleRate, start, end,
    ramp: Math.min(Math.round(SILENT_BOOM.rampSec * sampleRate), Math.floor((end - start) / 2)),
    gain: SILENT_BOOM.gain,
  });
}

/** 包络在全片第 index 个采样点上的增益；窗外恒为 1。增益曲线只在这里定义。 */
export function silentBoomGainAt(env, index) {
  assertEnvelope(env, '/audio');
  if (!Number.isSafeInteger(index) || index < 0) fail('DIRECTORSPEC_INVALID_CUT_TIME', '/audio/index', index, '非负整数采样下标');
  const { start, end, ramp, gain } = env;
  const slope = distance => 1 - (1 - gain) * (distance / ramp);
  if (index <= start || index >= end) return 1;
  if (index < start + ramp) return slope(index - start);
  if (index > end - ramp) return slope(end - index);
  return gain;
}

/**
 * 单声道一个采样块过 silent_boom 挖槽，返回新缓冲（入参不动）；块首样本是全片第 blockStart 个采样点。
 * 增益恒在 (0, 1]，只压不抬，所以不引入削波；窗外与斜坡两端增益连续，无直流跳变。
 */
export function applySilentBoom(samples, env, blockStart = 0) {
  assertEnvelope(env, '/audio');
  if (!(samples instanceof Float32Array || samples instanceof Float64Array)) {
    fail('DIRECTORSPEC_INVALID_AUDIO_BUFFER', '/audio/samples', samples?.constructor?.name, 'Float32Array 或 Float64Array');
  }
  if (!Number.isSafeInteger(blockStart) || blockStart < 0) fail('DIRECTORSPEC_INVALID_CUT_TIME', '/audio/blockStart', blockStart, '非负整数采样下标');
  const out = new samples.constructor(samples);
  const from = Math.max(env.start, blockStart), to = Math.min(env.end, blockStart + samples.length - 1);
  for (let i = from; i <= to; i++) {
    const at = i - blockStart;
    if (!Number.isFinite(samples[at])) fail('DIRECTORSPEC_INVALID_AUDIO_BUFFER', `/audio/samples/${at}`, samples[at], '有限采样值');
    out[at] *= silentBoomGainAt(env, i);
  }
  return out;
}

/**
 * j_cut 的音频入点。jt 是切点、t0 是切点之后紧随的对白或旁白起点，同一时间轴上的秒。
 * |t0 - jt| <= 0.65 且 t0 >= 0.45 时入点提前 0.35 s 并夹到不低于 0.05 s（全片开头之前没有声音可放）；否则原位，applied 为 false。
 */
export function jCutAudioIn(opts, path = '/audio') {
  const { jt, t0 } = opts ?? {};
  nonNegSec(jt, `${path}/jt`);
  nonNegSec(t0, `${path}/t0`);
  const applied = Math.abs(t0 - jt) <= J_CUT.maxOffsetSec + SEC_EPSILON && t0 >= J_CUT.minDialogueSec - SEC_EPSILON;
  return Object.freeze({ applied, audioIn: applied ? Math.max(t0 - J_CUT.prelapSec, J_CUT.minAudioInSec) : t0 });
}

/**
 * 一个镜头的全部 DOP 指令，写进 FilmIR 镜头扩展的 directives；都不命中时返回 undefined。
 * cutAt、endAt 是镜头在全片上的起止秒，dialogueAt 是切点之后最早的对白起点（没有对白就不传）。
 */
export function shotDirectives(optics, times, path = '/audio') {
  const { cutAt, endAt, dialogueAt } = times ?? {};
  const filters = stillMacroGradeFilters(optics);
  const grade = filters.length > 0 ? filters : undefined;
  const style = optics?.cut_style;
  let audio;
  if (style === 'silent_boom') {
    assertWindow(cutAt, endAt, path);
    audio = { bgm_duck: Object.freeze({ ta: cutAt, tb: endAt, gain: SILENT_BOOM.gain, ramp_sec: SILENT_BOOM.rampSec }) };
  } else if (style === 'j_cut' && dialogueAt !== undefined) {
    const { applied, audioIn } = jCutAudioIn({ jt: cutAt, t0: dialogueAt }, path);
    if (applied) audio = { j_cut: Object.freeze({ cut_at: cutAt, dialogue_at: dialogueAt, audio_in: audioIn }) };
  }
  if (grade === undefined && audio === undefined) return undefined;
  return { ...(grade !== undefined ? { grade } : {}), ...(audio !== undefined ? { audio } : {}) };
}
