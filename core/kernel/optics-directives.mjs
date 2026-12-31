// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
// DirectorSpec v2 DOP 指令的确定性降级：optics.is_still_macro（微距防微抖调色）与 optics.cut_style 的 silent_boom / j_cut。
// 只产数据（FFmpeg 滤镜串、采样级增益、音频入点），不起 FFmpeg、不碰文件；两个可选字段缺省时不产出任何指令，既有作品零变化。
import { CoreError, plainRecord, pointer } from './errors.mjs';

/** 四个数依次是亮度空域、色度空域、亮度时域、色度时域的降噪强度 */
export const STILL_MACRO_DENOISE_FILTER = 'hqdn3d=1.2:1.0:3.0:2.5';
// 锐化家族：unsharp 与它的硬件变体 unsharp_opencl / unsharp_vaapi 等都要摘掉
const SHARPEN_FAMILY = /\bunsharp(?:_[a-z0-9]+)?\b/i;
// 只有「整项就是一个 unsharp 家族滤镜」才允许摘：不含 , ; [ ]，所以不会连带删丢多段链或 pad 标签
const SHARPEN_SINGLE = /^unsharp(?:_[a-z0-9]+)?(?:=[^,;[\]]*)?$/i;
/** -20 dB 挖槽：线性增益 0.10，入、出端各 120 ms 线性斜坡 */
export const SILENT_BOOM = Object.freeze({ gain: 0.1, rampSec: 0.12 });
/** 声先画后：对白入点默认提前 0.35 s（可传 leadSec 改），夹到不低于 0.05 s */
export const J_CUT = Object.freeze({ leadSec: 0.35, maxOffsetSec: 0.65, minDialogueSec: 0.45, minAudioInSec: 0.05 });
/** 秒。帧换算成秒有舍入误差，判定门槛放宽这一点，恰好卡在门槛上的对白不被浮点翻掉 */
const SEC_EPSILON = 1e-9;
/** 768 kHz（DXD 上限）以上的采样率不认：再高采样下标就出不了安全整数 */
const MAX_AUDIO_SAMPLE_RATE = 768000;

function fail(code, path, received, expected) {
  throw new CoreError({ code, path, received, expected });
}

function nonNegSec(value, path) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    fail('DIRECTORSPEC_INVALID_CUT_TIME', path, value, '非负有限秒数');
  }
  return value;
}

/**
 * 只读数据属性快照：拒收非普通对象与 getter/accessor，把每个键的值读一次存进无原型对象；
 * 之后校验与使用都只读这份快照，防「先验后变」的 TOCTOU。undefined 按空选项对象处理。
 */
function snapshot(record, path, code, label, optional = true) {
  if (record === undefined && optional) return Object.create(null);
  if (!plainRecord(record)) fail(code, path, record, label);
  const out = Object.create(null);
  for (const key of Object.getOwnPropertyNames(record)) {
    const desc = Object.getOwnPropertyDescriptor(record, key);
    if (desc === undefined || desc.get !== undefined || desc.set !== undefined) fail(code, pointer(path, key), key, `${label}（只读数据属性）`);
    out[key] = desc.value;
  }
  return out;
}

/** 挖槽与镜头时间窗共用的合法性口径：两端非负有限、tb > ta；零长与逆序都拒收。 */
function assertWindow(ta, tb, path) {
  nonNegSec(ta, `${path}/ta`);
  nonNegSec(tb, `${path}/tb`);
  if (!(tb > ta)) fail('DIRECTORSPEC_INVALID_CUT_WINDOW', `${path}/tb`, tb, `大于 ta (${ta}) 的时间窗终点`);
}

function assertPlanned(planned) {
  if (!Array.isArray(planned)) fail('DIRECTORSPEC_INVALID_GRADE_FILTERS', '/grade', planned, '非空非空白 FFmpeg 滤镜串数组');
  // 下标循环 + Object.hasOwn：稀疏数组的空槽会被 .some() 跳过，必须显式拒收
  for (let i = 0; i < planned.length; i++) {
    if (!Object.hasOwn(planned, i)) fail('DIRECTORSPEC_INVALID_GRADE_FILTERS', `/grade/${i}`, undefined, '非稀疏数组的滤镜串');
    if (typeof planned[i] !== 'string' || planned[i].trim().length === 0) {
      fail('DIRECTORSPEC_INVALID_GRADE_FILTERS', `/grade/${i}`, planned[i], '非空非空白 FFmpeg 滤镜串');
    }
  }
}

const optsOf = (optics, path) => snapshot(optics, path, 'DIRECTORSPEC_INVALID_OPTIONS', '普通选项对象');

function flagOf(opt) {
  const flag = opt.is_still_macro;
  if (flag !== undefined && typeof flag !== 'boolean') fail('DIRECTORSPEC_INVALID_STILL_MACRO', '/optics/is_still_macro', flag, '布尔值');
  return flag;
}

/** 已校验的 flag 与 planned：摘掉可单独摘的锐化家族滤镜，链尾挂 hqdn3d（已有就不重复挂，二次调用幂等）。 */
function gradeFilters(flag, planned) {
  if (flag !== true) return planned;
  const kept = [];
  for (let i = 0; i < planned.length; i++) {
    const f = planned[i];
    if (!SHARPEN_FAMILY.test(f)) { kept.push(f); continue; }
    // 命中锐化家族：只认独立的单滤镜串；多段链、pad 标签或别家前缀一律拒收，绝不连带删丢邻项
    if (!SHARPEN_SINGLE.test(f.trim())) {
      fail('DIRECTORSPEC_SHARPEN_NOT_REMOVABLE', `/grade/${i}`, f, '独立的 unsharp 家族单滤镜串（不含 , ; [ ]）');
    }
  }
  if (!kept.some(f => f.trim() === STILL_MACRO_DENOISE_FILTER)) kept.push(STILL_MACRO_DENOISE_FILTER);
  return kept;
}

/**
 * 微距防微抖调色档。planned 是调色管线原本要给这个镜头挂的滤镜，每项一个滤镜串。
 * is_still_macro === true：摘掉 unsharp 家族锐化（逐帧锐化会让 AI 微距画面闪烁），链尾挂 hqdn3d；
 * false 或缺省：原样返回同一个数组。
 */
export function stillMacroGradeFilters(optics, planned = []) {
  const flag = flagOf(optsOf(optics, '/optics'));
  assertPlanned(planned);
  return gradeFilters(flag, planned);
}

// 斜坡采样数：120 ms，短窗对称夹到半窗，至少 1 个采样；窗口 >= 2 个采样时必满足 start + 2 * ramp <= end。
const rampFor = (sampleRate, span) => Math.max(1, Math.min(Math.round(SILENT_BOOM.rampSec * sampleRate), Math.floor(span / 2)));

// 只认 silentBoomEnvelope 自己会产出的形状；构造器与消费端共用 rampFor，任意合法 envelope 都能被自己的消费端接受。
const isEnvelope = env => Number.isSafeInteger(env.sampleRate) && env.sampleRate > 0 && env.sampleRate <= MAX_AUDIO_SAMPLE_RATE
  && Number.isSafeInteger(env.start) && env.start >= 0 && Number.isSafeInteger(env.end) && env.end - env.start >= 2
  && env.ramp === rampFor(env.sampleRate, env.end - env.start)
  && env.gain === SILENT_BOOM.gain;

/** 包络的唯一入口：先拍只读快照再校验，getter 与非普通对象都拒收。 */
function envelopeOf(record, path) {
  const env = snapshot(record, path, 'DIRECTORSPEC_INVALID_CUT_WINDOW', 'silentBoomEnvelope 返回的包络', false);
  if (!isEnvelope(env)) fail('DIRECTORSPEC_INVALID_CUT_WINDOW', path, record, 'silentBoomEnvelope 返回的包络');
  return env;
}

/**
 * silent_boom 挖槽的采样级包络。窗口 [ta, tb] 内增益从 1 线性降到 gain 再回到 1，两端各 ramp 个采样；
 * 窗口短于两个斜坡时斜坡对称夹到半窗，不越界。start、end 是采样下标，这两点增益恰为 1，与窗外衔接无跳变。
 */
export function silentBoomEnvelope(opts, path = '/audio') {
  const { ta, tb, sampleRate } = snapshot(opts, path, 'DIRECTORSPEC_INVALID_OPTIONS', '普通选项对象');
  if (!Number.isSafeInteger(sampleRate) || sampleRate <= 0 || sampleRate > MAX_AUDIO_SAMPLE_RATE) {
    fail('DIRECTORSPEC_INVALID_SAMPLE_RATE', `${path}/sampleRate`, sampleRate, `1..${MAX_AUDIO_SAMPLE_RATE} 的整数采样率`);
  }
  assertWindow(ta, tb, path);
  const start = Math.round(ta * sampleRate), end = Math.round(tb * sampleRate);
  // 极大时间窗乘采样率会溢出成 Infinity/NaN：下标必须落在安全整数内
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || !Number.isSafeInteger(end - start) || end - start < 2) {
    fail('DIRECTORSPEC_INVALID_CUT_WINDOW', `${path}/tb`, tb, `在 ${sampleRate} Hz 下落在安全整数内、至少跨 2 个采样点的窗口终点`);
  }
  return Object.freeze({ sampleRate, start, end, ramp: rampFor(sampleRate, end - start), gain: SILENT_BOOM.gain });
}

/** 包络在全片第 index 个采样点上的增益；窗外恒为 1。增益曲线只在这里定义。 */
function gainAt(env, index) {
  const { start, end, ramp, gain } = env;
  const slope = distance => 1 - (1 - gain) * (distance / ramp);
  if (index <= start || index >= end) return 1;
  if (index < start + ramp) return slope(index - start);
  if (index > end - ramp) return slope(end - index);
  return gain;
}

/** 包络在全片第 index 个采样点上的增益；窗外恒为 1。 */
export function silentBoomGainAt(record, index) {
  const env = envelopeOf(record, '/audio');
  if (!Number.isSafeInteger(index) || index < 0) fail('DIRECTORSPEC_INVALID_CUT_TIME', '/audio/index', index, '非负整数采样下标');
  return gainAt(env, index);
}

/**
 * 单声道一个采样块过 silent_boom 挖槽，返回新缓冲（入参不动）；块首样本是全片第 blockStart 个采样点。
 * 增益恒在 (0, 1]，只压不抬，所以不引入削波；窗外与斜坡两端增益连续，无直流跳变。
 */
export function applySilentBoom(samples, record, blockStart = 0) {
  const env = envelopeOf(record, '/audio');
  if (!(samples instanceof Float32Array || samples instanceof Float64Array)) {
    fail('DIRECTORSPEC_INVALID_AUDIO_BUFFER', '/audio/samples', samples?.constructor?.name, 'Float32Array 或 Float64Array');
  }
  if (!Number.isSafeInteger(blockStart) || blockStart < 0) fail('DIRECTORSPEC_INVALID_CUT_TIME', '/audio/blockStart', blockStart, '非负整数采样下标');
  const out = new samples.constructor(samples);
  const from = Math.max(env.start, blockStart), to = Math.min(env.end, blockStart + samples.length - 1);
  for (let i = from; i <= to; i++) {
    const at = i - blockStart;
    if (!Number.isFinite(samples[at])) fail('DIRECTORSPEC_INVALID_AUDIO_BUFFER', `/audio/samples/${at}`, samples[at], '有限采样值');
    out[at] *= gainAt(env, i);
  }
  return out;
}

/**
 * j_cut 的音频入点。jt 是切点、t0 是切点之后紧随的对白或旁白起点，同一时间轴上的秒；leadSec 是提前量（默认 0.35 s）。
 * |t0 - jt| <= 0.65 且 t0 >= 0.45 时入点提前 leadSec 并夹到不低于 0.05 s（全片开头之前没有声音可放）；否则原位，applied 为 false。
 */
export function jCutAudioIn(opts, path = '/audio') {
  const { jt, t0, leadSec = J_CUT.leadSec } = snapshot(opts, path, 'DIRECTORSPEC_INVALID_OPTIONS', '普通选项对象');
  nonNegSec(jt, `${path}/jt`);
  nonNegSec(t0, `${path}/t0`);
  nonNegSec(leadSec, `${path}/leadSec`);
  const applied = Math.abs(t0 - jt) <= J_CUT.maxOffsetSec + SEC_EPSILON && t0 >= J_CUT.minDialogueSec - SEC_EPSILON;
  return Object.freeze({ applied, audioIn: applied ? Math.max(t0 - leadSec, J_CUT.minAudioInSec) : t0 });
}

/**
 * 一个镜头的全部 DOP 指令，写进 FilmIR 镜头扩展的 directives；都不命中时返回 undefined。
 * cutAt、endAt 是镜头在全片上的起止秒，dialogueAt 是切点之后最早的对白起点（没有对白就不传）。
 */
export function shotDirectives(optics, times, path = '/audio') {
  const opt = optsOf(optics, '/optics');
  const flag = flagOf(opt);
  const list = gradeFilters(flag, []);
  const grade = list.length > 0 ? list : undefined;
  const { cutAt, endAt, dialogueAt } = snapshot(times, path, 'DIRECTORSPEC_INVALID_OPTIONS', '普通选项对象');
  const style = opt.cut_style;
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
