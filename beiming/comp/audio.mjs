// 合成收尾的声音：只读展开后的事件表（events/0.1），按事件帧号精确到采样点放置音色，混成 48000 Hz 立体声，
// 再做响度归一与真峰值限制。音色库是纯 JS 的确定性合成（带种子的噪声），不依赖任何外部音频文件；
// 也可以挂外部脚本产出的 WAV 音轨。
//
// 口径：
//   采样率 48000 Hz，两声道，样本是 [-1, 1] 的 32 位浮点（满刻度 = 0 dBFS）。
//   事件时刻 → 采样点：round((frame + sub) × 48000 × den / num)。
//   sync=onset 把音色的起音点对到事件采样点；sync=pcenter 把音色的听感重心对上去。
//   各音色听感重心离起音点多远是本模块暂定的数（待探针：听感重心相对起音的提前量），写在 VOICES 里。
//   内存母带使用四倍过采样计量真峰值，AAC 预检逐档复量并修正增益和限幅天花板。
//   最终集成响度落在目标 ±1 LU，真峰值 ≤ truePeak。全零静音保留原始样本。
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { anchorStart, filmSampleCount, frameToSample } from '../../packages/audio/timeline.mjs';
import { MAX_GAIN_DB, master as masterPcm } from '../../packages/audio/master.mjs';
import { loadContracts } from '../kernel/contracts/validate.mjs';
import { audioMuxArgs, PRESETS } from './encode.mjs';
import { CompError, bad, parseFps, runTool, tools } from './stitch.mjs';

const contracts = await loadContracts();

/** 合成器共用的采样率。 */
export const SAMPLE_RATE = 48000;

/** 带种子的 32 位随机流（mulberry32），出 [-1, 1) 的数 */
export function noise(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return (((t ^ (t >>> 14)) >>> 0) / 4294967296) * 2 - 1;
  };
}

export function checkContract(value, format) {
  if (value?.format !== format) throw bad(`输入须为 ${format}`);
  const { schemaErrors, violations } = contracts.validate(value);
  const issues = [...schemaErrors, ...Object.entries(violations).map(([id, errors]) => `${id} ${errors.join('，')}`)];
  if (issues.length) throw bad(`${format} 契约核对不上：${issues.join('；')}`);
}

export function readEvents(input, film) {
  let events = input;
  if (typeof input === 'string') {
    try { events = JSON.parse(readFileSync(input, 'utf8')); }
    catch (err) { throw bad(`无法读取事件表 ${input}：${err.message}`); }
  }
  if (film) checkContract({ format: 'events-check/0.1', film, events }, 'events-check/0.1');
  else checkContract(events, 'events/0.1');
  return events;
}

export const CHANNELS = 2;
export const LIMITER_MARGIN_DB = 1.6;
/** 限制器在 4 倍采样率上做：alimiter 只看样本峰值，升采样后的样本峰值逼近真峰值 */
export const OVERSAMPLE = 4;

const db = (x) => 10 ** (x / 20);

function stereo(length) {
  return { left: new Float32Array(length), right: new Float32Array(length) };
}

/** 往下扫的正弦：f(t) = f1 + (f0 − f1)·e^(−t/τf)，包络 e^(−t/τa)，起音 attack 秒线性上升 */
function sweptHit({ seconds, f0, f1, tauF, tauA, attack, gain, click, seed }) {
  const n = Math.round(seconds * SAMPLE_RATE);
  const out = stereo(n);
  const rnd = noise(seed);
  let phase = 0;
  for (let i = 0; i < n; i++) {
    const t = i / SAMPLE_RATE;
    const f = f1 + (f0 - f1) * Math.exp(-t / tauF);
    phase += (2 * Math.PI * f) / SAMPLE_RATE;
    const env = Math.min(1, t / attack) * Math.exp(-t / tauA);
    const tick = t < 0.004 ? click * rnd() * (1 - t / 0.004) : 0;
    const v = gain * (env * Math.sin(phase) + tick);
    out.left[i] = v;
    out.right[i] = v;
  }
  return out;
}

/** 一阶低通滤过的噪声；cutoff(t) 给截止频率（Hz），env(t) 给包络，pan(t) ∈ [−1, 1] */
function filteredNoise({ seconds, cutoff, env, pan, gain, seed, tone }) {
  const n = Math.round(seconds * SAMPLE_RATE);
  const out = stereo(n);
  const rnd = noise(seed);
  let y = 0;
  let phase = 0;
  for (let i = 0; i < n; i++) {
    const t = i / SAMPLE_RATE;
    const k = 1 - Math.exp((-2 * Math.PI * cutoff(t)) / SAMPLE_RATE);
    y += k * (rnd() - y);
    let v = y;
    if (tone) {
      phase += (2 * Math.PI * tone(t)) / SAMPLE_RATE;
      v += 0.35 * Math.sin(phase);
    }
    v *= gain * env(t);
    const p = pan(t);
    out.left[i] = v * Math.sqrt((1 - p) / 2);
    out.right[i] = v * Math.sqrt((1 + p) / 2);
  }
  return out;
}

/**
 * 音色库。每个音色：make() 出两声道样本；onset 是起音点的样本下标，pcenter 是听感重心的样本下标（暂定，待探针）。
 * onset 从音色开头播放。显式峰值对齐用左右声道的最大绝对振幅定位。
 */
export const VOICES = Object.freeze({
  'hit.low': {
    make: () => sweptHit({ seconds: 1.2, f0: 120, f1: 45, tauF: 0.06, tauA: 0.35, attack: 0.002, gain: 0.9, click: 0.25, seed: 0x1a2b }),
    onset: 0, pcenter: Math.round(0.012 * SAMPLE_RATE),
  },
  'hit.soft': {
    make: () => sweptHit({ seconds: 0.6, f0: 300, f1: 180, tauF: 0.03, tauA: 0.12, attack: 0.005, gain: 0.5, click: 0.08, seed: 0x2b3c }),
    onset: 0, pcenter: Math.round(0.015 * SAMPLE_RATE),
  },
  whoosh: {
    make: () => filteredNoise({
      seconds: 0.9, seed: 0x3c4d, gain: 0.8,
      cutoff: (t) => 300 + 5000 * Math.sin((Math.PI * t) / 0.9) ** 2,
      env: (t) => Math.sin((Math.PI * t) / 0.9) ** 2,
      pan: (t) => -0.6 + (1.2 * t) / 0.9,
    }),
    onset: 0, pcenter: Math.round(0.45 * SAMPLE_RATE),
  },
  riser: {
    make: () => filteredNoise({
      seconds: 2, seed: 0x4d5e, gain: 0.6,
      cutoff: (t) => 400 + 6000 * (t / 2) ** 2,
      env: (t) => (t / 2) ** 2,
      pan: () => 0,
      tone: (t) => 200 + 1400 * (t / 2) ** 2,
    }),
    onset: 0, pcenter: 2 * SAMPLE_RATE,
  },
});

/** 垫底：silence 是全零；room 是 −60 dBFS 左右的低通噪声，整片铺满 */
export function bed(kind, length, seed = 0x5e6f) {
  const out = stereo(length);
  if (kind === 'silence' || kind == null) return out;
  if (kind !== 'room') throw bad(`垫底只有 silence、room，给的是 ${kind}`);
  const l = noise(seed), r = noise(seed + 1);
  let yl = 0, yr = 0;
  const k = 1 - Math.exp((-2 * Math.PI * 800) / SAMPLE_RATE);
  for (let i = 0; i < length; i++) {
    yl += k * (l() - yl);
    yr += k * (r() - yr);
    out.left[i] = yl * db(-52);
    out.right[i] = yr * db(-52);
  }
  return out;
}

/** 全片时长（采样点）：frames × 48000 × den / num，四舍五入（BigInt 有理数换算，见 packages/audio/timeline.mjs） */
export function filmSamples(frames, fps) {
  const { num, den } = parseFps(fps);
  return filmSampleCount(frames, { num, den }, SAMPLE_RATE);
}

/** 事件时刻 → 采样点（BigInt 有理数换算，非整帧率跨镜头不累积浮点误差） */
export function eventSample(frame, sub, fps) {
  const { num, den } = parseFps(fps);
  return frameToSample(frame, sub, { num, den }, SAMPLE_RATE);
}

function addInto(mix, src, at, gain = 1) {
  const from = Math.max(0, -at);
  const to = Math.min(src.left.length, mix.left.length - at);
  for (let i = from; i < to; i++) {
    mix.left[at + i] += src.left[i] * gain;
    mix.right[at + i] += src.right[i] * gain;
  }
  return { from, to, clippedHead: from, clippedTail: src.left.length - Math.max(from, to) };
}

const LOCK_SCHEMA = 'beiming.audio-lock/1';
const LOCK_TIERS = new Set(['tier0_lock', 'tier1_byo', 'tier1_bne', 'tier2_freesound', 'tier3_procedural']);
const LOADED_LOCK = Symbol('loadedAudioLock');
const isPlainObj = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const outsideRoot = (rootReal, target) => {
  const rel = relative(rootReal, target);
  return !rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel);
};

function checkLockRelPath(raw, key) {
  if (typeof raw !== 'string') throw bad(`audioLock 条目 ${key} 缺少合法相对路径`);
  const norm = raw.replace(/\\/g, '/').trim(), parts = norm.split('/').filter(Boolean);
  if (!norm || norm.includes('\0') || norm.startsWith('/') || /^[A-Za-z]:/.test(norm) || !parts.length || parts.some((p) => p === '.' || p === '..')) {
    throw bad(`audioLock 条目 ${key} 路径非法或含路径穿越：${raw}`);
  }
  return parts.join('/');
}

/** 加载并严格校验 beiming.audio-lock/1 资产锁（Fail-Closed）；忽略磁盘/普通对象 raw.cacheDir，消费端契约仅收 48 kHz 1/2 声道 RIFF WAV。 */
export function loadAudioLock(lockInput, { cacheDir } = {}) {
  let raw = lockInput, defaultDir = null;
  if (typeof lockInput === 'string') {
    if (!lockInput.trim() || lockInput.includes('\0')) throw bad('audioLock 路径非法');
    const p = resolve(lockInput);
    defaultDir = join(dirname(p), 'audio_cache');
    try { raw = JSON.parse(readFileSync(p, 'utf8')); } catch (err) { throw bad(`无法读取 audioLock ${lockInput}：${err.message}`); }
  }
  if (!isPlainObj(raw) || raw.schema !== LOCK_SCHEMA) throw bad(`audioLock schema 不匹配（期望 ${LOCK_SCHEMA}）`);
  if (raw.policy !== undefined && raw.policy !== 'real_first' && raw.policy !== 'gpu_bne_first') throw bad(`audioLock policy 非法：${raw.policy}`);
  if (!isPlainObj(raw.entries)) throw bad('audioLock entries 必须是对象');
  const entries = Object.create(null);
  for (const [k, ent] of Object.entries(raw.entries)) {
    if (!isPlainObj(ent) || typeof ent.tier !== 'string' || !LOCK_TIERS.has(ent.tier)) throw bad(`audioLock 条目 ${k} 非法或 tier 不受支持`);
    if (ent.cache_path !== undefined && ent.rel_path !== undefined && ent.cache_path !== ent.rel_path) throw bad(`audioLock 条目 ${k} cache_path 与 rel_path 冲突`);
    const rel = checkLockRelPath(ent.cache_path ?? ent.rel_path, k);
    if (typeof ent.sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(ent.sha256)) throw bad(`audioLock 条目 ${k} sha256 非法`);
    entries[k] = { ...ent, rel_path: rel, cache_path: rel, sha256: ent.sha256.toLowerCase() };
  }
  const dirRaw = cacheDir ?? (typeof lockInput !== 'string' && Object.hasOwn(raw, LOADED_LOCK) && raw[LOADED_LOCK] === true ? raw.cacheDir : defaultDir);
  if (dirRaw != null && (typeof dirRaw !== 'string' || !dirRaw.trim() || dirRaw.includes('\0'))) throw bad('audioLockCacheDir 非法');
  return Object.freeze(Object.defineProperty({ schema: LOCK_SCHEMA, policy: raw.policy ?? 'real_first', entries, cacheDir: dirRaw ? resolve(dirRaw) : null }, LOADED_LOCK, { value: true }));
}

function cueAnchor(samples, sync) {
  const { left, right } = samples, n = left.length;
  let peak = 0, maxAmp = 0;
  for (let i = 0; i < n; i++) { const a = Math.max(Math.abs(left[i]), Math.abs(right[i])); if (a > maxAmp) { maxAmp = a; peak = i; } }
  if (sync === 'peak') return peak;
  if (maxAmp <= 1e-9) return 0;
  if (sync === 'onset') {
    for (let i = 0; i < Math.min(48, n); i++) if (Math.max(Math.abs(left[i]), Math.abs(right[i])) >= 0.01 * maxAmp) return 0;
    for (let i = 0; i < n; i++) if (Math.max(Math.abs(left[i]), Math.abs(right[i])) >= 0.05 * maxAmp) return i;
    return 0;
  }
  const win = Math.max(8, Math.round(SAMPLE_RATE * 0.0025)), hop = Math.max(1, Math.round(SAMPLE_RATE * 0.0005));
  if (n <= win) return peak;
  const hf = SAMPLE_RATE / (2 * Math.PI * 1200), cs = new Float64Array(n + 1);
  let prev = 0.5 * (left[0] + right[0]);
  for (let i = 0; i < n; i++) { const m = 0.5 * (left[i] + right[i]), d = (m - prev) * hf; prev = m; cs[i + 1] = cs[i] + 0.35 * m * m + 0.65 * d * d; }
  const kCnt = Math.floor((n - win) / hop) + 1, env = new Float64Array(kCnt);
  let emax = 0, kPk = 0;
  for (let k = 0; k < kCnt; k++) { const v = Math.sqrt(Math.max(0, cs[k * hop + win] - cs[k * hop]) / win); env[k] = v; if (v > emax) { emax = v; kPk = k; } }
  if (emax <= 1e-15) return peak;
  const nb = Math.max(1, Math.round(0.008 * SAMPLE_RATE / hop));
  for (let k = 0; k < kCnt; k++) if (env[k] >= 0.72 * emax) {
    let hi = env[k]; for (let j = k + 1; j <= Math.min(kCnt - 1, k + nb); j++) if (env[j] > hi) hi = env[j];
    if (env[k] >= hi - 1e-12) { kPk = k; break; }
  }
  let kMs = 0, maxSl = 0;
  for (let k = 0; k <= kPk; k++) { const sl = env[k] - (k > 0 ? env[k - 1] : 0); if (sl > maxSl) { maxSl = sl; kMs = k; } }
  if (maxSl <= 1e-15) return Math.min(n - 1, Math.round(kPk * hop + 0.5 * win));
  const rad = Math.max(2, Math.round(0.01 * SAMPLE_RATE / hop));
  let wSum = 0, wk = 0;
  for (let k = Math.max(0, kMs - rad); k <= Math.min(kPk, kMs + rad); k++) {
    const sl = Math.max(0, env[k] - (k > 0 ? env[k - 1] : 0)), w = sl * sl; wSum += w; wk += k * w;
  }
  return Math.max(0, Math.min(n - 1, Math.round((wSum > 0 ? wk / wSum : kMs) * hop + 0.85 * win)));
}

/** 校验并读取单条锁定实录（Fail-Closed）；beiming/comp/audio.mjs 消费端契约仅收 48 kHz 1/2 声道 RIFF WAV（不做在线重采样）。 */
export function readLockedCue(entry, cacheDir, cache) {
  const key = `${entry.sha256}:${entry.rel_path}`;
  if (cache.has(key)) return cache.get(key);
  if (!cacheDir) throw bad('audioLock 命中实录条目但未提供 audioLockCacheDir');
  let rootReal, fileReal, buf;
  try { rootReal = realpathSync(cacheDir); } catch { throw bad(`audioLock 缓存根目录不可用：${cacheDir}`); }
  const cand = resolve(rootReal, entry.rel_path);
  if (outsideRoot(rootReal, cand)) throw bad(`audioLock 缓存路径越界：${entry.rel_path}`);
  try { fileReal = realpathSync(cand); } catch { throw bad(`audioLock 缓存文件缺失：${entry.rel_path}`); }
  if (outsideRoot(rootReal, fileReal) || !statSync(fileReal).isFile()) throw bad(`audioLock 缓存文件越界或不是普通文件：${entry.rel_path}`);
  try { buf = readFileSync(fileReal); } catch (err) { throw bad(`无法读取 audioLock 缓存文件 ${entry.rel_path}：${err.message}`); }
  if (createHash('sha256').update(buf).digest('hex') !== entry.sha256) throw bad(`audioLock 缓存 sha256 不匹配：${entry.rel_path}`);
  let samples;
  try { samples = readWav(buf); } catch (err) { throw bad(`audioLock 条目 ${entry.rel_path} 不满足 beiming/comp/audio.mjs 48 kHz 1/2 声道 RIFF WAV 消费契约：${err.message}`); }
  if (samples.left.length === 0) throw bad(`audioLock 缓存 WAV 为空：${entry.rel_path}`);
  cache.set(key, samples);
  return samples;
}

/**
 * 按事件表混音。只读 events/0.1 里带 audio 的条目；显式传入 audioLock 时实录优先（Fail-Closed），未命中或未传回落 VOICES。
 */
export function mixEvents(input, { bed: bedKind = 'silence', tracks = [], mode = 'script', sync: alignment, seed = 0, audioLock, audioLockCacheDir } = {}) {
  const events = readEvents(input);
  if (!['script', 'track'].includes(mode)) throw bad(`未知混音模式 ${mode}`);
  if (alignment !== undefined && alignment !== 'peak') throw bad('显式峰值对齐只收 peak');
  const lock = audioLock != null ? loadAudioLock(audioLock, { cacheDir: audioLockCacheDir }) : null;
  const lockedTakes = lock ? new Map() : null;
  const length = filmSamples(events.frames, events.fps);
  const mix = bed(mode === 'track' ? 'silence' : bedKind, length);
  const placements = [], fixedTakes = new Map(), calls = new Map(), diagnostics = [];
  for (const e of mode === 'track' ? [] : events.events) {
    if (!e.audio) continue;
    const sync = alignment ?? e.sync;
    const sample = eventSample(e.frame, e.sub, events.fps);
    const lockEnt = lock && (Object.hasOwn(lock.entries, e.id) ? lock.entries[e.id] : (Object.hasOwn(lock.entries, e.audio) ? lock.entries[e.audio] : null));
    if (lockEnt && lockEnt.tier !== 'tier3_procedural' && lockEnt.meta?.origin_tier !== 'tier3_procedural') {
      const samples = readLockedCue(lockEnt, lock.cacheDir, lockedTakes);
      const anchored = anchorStart(sample, cueAnchor(samples, sync), { eventId: e.id, frame: e.frame, sync });
      const start = anchored.start;
      diagnostics.push(...anchored.diagnostics);
      const r = addInto(mix, samples, start);
      placements.push({ id: e.id, audio: e.audio, sync, frame: e.frame, sample, start, clippedHead: r.clippedHead, clippedTail: r.clippedTail, source: 'audio_lock', tier: lockEnt.tier, sha256: lockEnt.sha256 });
      continue;
    }
    if (!Object.hasOwn(VOICES, e.audio)) throw bad(`事件 ${e.id} 要的音色 ${e.audio} 不在音色库里：只有 ${Object.keys(VOICES).join('、')}`);
    const voice = VOICES[e.audio];
    let take = fixedTakes.get(e.audio);
    if (!take) {
      const callIdx = calls.get(e.audio) ?? 0;
      const samples = voice.make(seed, callIdx);
      let peak = 0;
      if (alignment === 'peak') {
        const level = (i) => Math.max(Math.abs(samples.left[i]), Math.abs(samples.right[i]));
        for (let i = 1; i < samples.left.length; i++) if (level(i) > level(peak)) peak = i;
      }
      take = { samples, peak };
      if (voice.variants) calls.set(e.audio, callIdx + 1);
      else fixedTakes.set(e.audio, take);
    }
    const { samples, peak } = take;
    const anchored = anchorStart(sample, sync === 'peak' ? peak : voice[sync], { eventId: e.id, frame: e.frame, sync });
    const start = anchored.start;
    diagnostics.push(...anchored.diagnostics);
    const r = addInto(mix, samples, start);
    placements.push({ id: e.id, audio: e.audio, sync, frame: e.frame, sample, start, clippedHead: r.clippedHead, clippedTail: r.clippedTail });
  }
  for (const t of tracks) {
    if (!Number.isInteger(t.at) || t.at < 0) throw bad(`外部音轨的 at 必须是非负整数帧号，给的是 ${t.at}`);
    if (t.gainDb !== undefined && (typeof t.gainDb !== 'number' || !Number.isFinite(t.gainDb))) {
      throw bad(`外部音轨的 gainDb 必须是有限数，给的是 ${t.gainDb}`);
    }
    const gain = db(t.gainDb ?? 0);
    if (!Number.isFinite(gain)) throw bad(`外部音轨的 gainDb 换算增益溢出，给的是 ${t.gainDb}`);
    const wav = readWav(readFileSync(t.path));
    const start = eventSample(t.at, 0, events.fps);
    const r = addInto(mix, wav, start, gain);
    placements.push({ id: `track.${placements.length}`, audio: 'track', sync: 'onset', frame: t.at, sample: start, start, clippedHead: r.clippedHead, clippedTail: r.clippedTail });
  }
  return { left: mix.left, right: mix.right, length, placements, diagnostics };
}

/** 两声道浮点样本 → 32 位浮点 WAV 字节 */
export function writeWav({ left, right }) {
  const n = left.length;
  const data = Buffer.alloc(n * 8);
  for (let i = 0; i < n; i++) {
    data.writeFloatLE(left[i], i * 8);
    data.writeFloatLE(right[i], i * 8 + 4);
  }
  const head = Buffer.alloc(44);
  head.write('RIFF', 0, 'latin1'); head.writeUInt32LE(36 + data.length, 4); head.write('WAVE', 8, 'latin1');
  head.write('fmt ', 12, 'latin1'); head.writeUInt32LE(16, 16); head.writeUInt16LE(3, 20); head.writeUInt16LE(CHANNELS, 22);
  head.writeUInt32LE(SAMPLE_RATE, 24); head.writeUInt32LE(SAMPLE_RATE * CHANNELS * 4, 28); head.writeUInt16LE(CHANNELS * 4, 32); head.writeUInt16LE(32, 34);
  head.write('data', 36, 'latin1'); head.writeUInt32LE(data.length, 40);
  return Buffer.concat([head, data]);
}

/**
 * 严格解析 WAV RIFF 头部与子块结构，返回格式信息、RIFF 边界与 data 切片。
 * 仅在 RIFF 声明边界内扫描子块；拦截截断、重复 fmt/data、乱序 data、不完整采样帧与不支持的样本格式。
 */
export function parseWavHeader(buf, { errorCode = 'usage.bad-argument', checkBlockAlign = false, allowEmpty = true } = {}) {
  const fail = (msg) => new CompError(errorCode, msg);
  if (!Buffer.isBuffer(buf) || buf.length < 44 || buf.toString('latin1', 0, 4) !== 'RIFF' || buf.toString('latin1', 8, 12) !== 'WAVE') {
    throw fail('不是有效的 RIFF WAVE 文件');
  }
  const riffSize = buf.readUInt32LE(4);
  if (riffSize < 36 || 8 + riffSize > buf.length) {
    throw fail(`WAV RIFF 声明长度（${8 + riffSize}）超出文件实际字节数（${buf.length}），文件已截断`);
  }
  const riffEnd = 8 + riffSize;
  let at = 12, fmt = null, data = null;
  while (at < riffEnd) {
    if (at + 8 > riffEnd || at + 8 > buf.length) {
      throw fail('WAV 子块头部不完整，文件已截断');
    }
    const id = buf.toString('latin1', at, at + 4);
    const size = buf.readUInt32LE(at + 4);
    const body = at + 8;
    if (body + size > riffEnd || body + size > buf.length) {
      throw fail(`WAV ${id.trim()} 数据块截断：声明 ${size} 字节，实际仅余 ${Math.min(riffEnd, buf.length) - body} 字节`);
    }
    if (id === 'fmt ') {
      if (fmt) throw fail('WAV 含重复 fmt 段');
      if (size < 16) throw fail('WAV fmt 段截断或损坏');
      let format = buf.readUInt16LE(body);
      const channels = buf.readUInt16LE(body + 2);
      const sampleRate = buf.readUInt32LE(body + 4);
      const blockAlign = buf.readUInt16LE(body + 12);
      const bits = buf.readUInt16LE(body + 14);
      if (format === 0xfffe) {
        if (size < 40) throw fail('WAV extensible fmt 段截断或损坏');
        format = buf.readUInt16LE(body + 24);
      }
      fmt = { format, channels, sampleRate, blockAlign, bits };
    } else if (id === 'data') {
      if (!fmt) throw fail('WAV data 段不能出现在 fmt 段之前');
      if (data) throw fail('WAV 含重复 data 段');
      data = buf.subarray(body, body + size);
    }
    at = body + size + (size & 1);
  }
  if (!fmt || !data) throw fail('WAV 缺 fmt 或 data 段');
  if (fmt.sampleRate !== SAMPLE_RATE) {
    throw fail(`WAV 的采样率是 ${fmt.sampleRate} Hz，beiming/comp/audio.mjs 消费端契约仅收 ${SAMPLE_RATE} Hz（48 kHz）1/2 声道 RIFF WAV`);
  }
  if (fmt.channels !== 1 && fmt.channels !== 2) {
    throw fail(`WAV 只收单声道或两声道，给的是 ${fmt.channels} 声道`);
  }
  const supported = (fmt.format === 1 && (fmt.bits === 16 || fmt.bits === 24 || fmt.bits === 32))
    || (fmt.format === 3 && fmt.bits === 32);
  if (!supported) {
    throw fail(`WAV 的样本格式不支持（格式码 ${fmt.format}，${fmt.bits} 位）`);
  }
  const frameBytes = fmt.channels * (fmt.bits / 8);
  if (checkBlockAlign && fmt.blockAlign !== frameBytes) {
    throw fail(`WAV blockAlign (${fmt.blockAlign}) 与声道×位深 (${frameBytes}) 不符`);
  }
  if ((!allowEmpty && data.length <= 0) || data.length % frameBytes !== 0) {
    throw fail(`WAV data 段字节数（${data.length}）不是完整采样帧（${frameBytes} 字节）的整数倍或为空`);
  }
  return { ...fmt, riffEnd, frameBytes, data };
}

/** WAV 字节 → 两声道浮点样本。收 PCM 16、24、32 位整数和 32 位浮点，单声道复制成两声道；采样率必须是 48000 Hz */
export function readWav(buf) {
  const fmt = parseWavHeader(buf);
  const { data, frameBytes } = fmt;
  const bytes = fmt.bits / 8;
  const read = fmt.format === 3 && fmt.bits === 32 ? (o) => data.readFloatLE(o)
    : fmt.format === 1 && fmt.bits === 16 ? (o) => data.readInt16LE(o) / 32768
      : fmt.format === 1 && fmt.bits === 24 ? (o) => data.readIntLE(o, 3) / 8388608
        : (o) => data.readInt32LE(o) / 2147483648;
  const frames = data.length / frameBytes;
  const out = stereo(frames);
  for (let i = 0; i < frames; i++) {
    const o = i * frameBytes;
    const l = read(o);
    const r = fmt.channels === 2 ? read(o + bytes) : l;
    if (!Number.isFinite(l) || !Number.isFinite(r)) {
      throw bad(`WAV 在样本 ${i} 处含非有限值（NaN / Infinity）`);
    }
    out.left[i] = l;
    out.right[i] = r;
  }
  return out;
}

/**
 * 用 ffmpeg ebur128 量一个文件（第一条音频流）：{ integrated: LUFS, truePeak: dBTP }；全零的 truePeak 是 −Infinity。
 * ownWav：文件是本程序自己写的 WAV 时传 true，写明 -f wav（内容规律的 WAV 会被 FFmpeg 9 误认成 mpegts）；
 * 外部给的音频与成片不写格式，交给 FFmpeg 自动识别（有的别种格式也用 RIFF/WAVE 文件头，强制按 WAV 读会读错）。
 */
export function measureLoudness(file, { timeoutMs, ownWav = false } = {}) {
  const { stderr } = runTool(tools().ffmpeg, ['-hide_banner', '-nostdin', '-nostats', ...(ownWav ? ['-f', 'wav'] : []), '-i', file, '-map', '0:a:0',
    '-af', 'ebur128=peak=true', '-f', 'null', '-'], { timeoutMs, what: `量响度 ${file}` });
  const summary = stderr.slice(stderr.lastIndexOf('Summary:'));
  const i = /\bI:\s*(-?[\d.]+|-inf|nan)\s*LUFS/.exec(summary);
  const p = /True peak:\s*\n\s*Peak:\s*(-?[\d.]+|-inf)\s*dBFS/.exec(summary);
  if (!i || !p) throw new CompError('failure.ffmpeg', `ebur128 没有交出汇总：${file}`);
  const val = (s) => (s === '-inf' || s === 'nan' ? -Infinity : Number(s));
  return { integrated: val(i[1]), truePeak: val(p[1]) };
}

// AAC 边界要读到 0.01 dB，保留原有 ebur128 一位小数的 WAV 与报告读数。
export function measureAac(file, { timeoutMs } = {}) {
  const { stderr } = runTool(tools().ffmpeg, ['-hide_banner', '-nostdin', '-nostats', '-i', file,
    '-map', '0:a:0', '-af', 'loudnorm=print_format=json', '-f', 'null', '-'], { timeoutMs, what: `复量 AAC ${file}` });
  const summary = stderr.slice(stderr.lastIndexOf('{'), stderr.lastIndexOf('}') + 1);
  const value = (key) => {
    const match = new RegExp(`"${key}"\\s*:\\s*"(-?\\d+(?:\\.\\d+)?|-inf)"`).exec(summary);
    if (!match) throw new CompError('failure.ffmpeg', `loudnorm 缺 ${key} 读数：${file}`);
    return match[1] === '-inf' ? -Infinity : Number(match[1]);
  };
  return { integrated: value('input_i'), truePeak: value('input_tp') };
}

/**
 * 母带：响度归一 + 真峰值限制。mix 是 mixEvents 的结果，workDir 放中间文件。
 * target：{ loudness: LUFS（默认 −14）, truePeak: dBTP（默认 −1） }
 * 核心算法在 packages/audio/master.mjs（内存 BS.1770-4 + 4× 真峰值 + 闭式增益 + 零相位前瞻软限幅），
 * 这里只负责写文件与 AAC 交付预检。
 * 返回 { path, passes: [{ step, gainDb, integrated, truePeak }], integrated, truePeak, silent, ceilingDb, diagnostics }
 */
/**
 * 预检不达标时下一轮母带怎么重跑（纯函数，便于单测）。
 * cur：上一轮内存母带的结果；levels：AAC 实测的 [{ integrated, truePeak }]。
 * - AAC 编码会抬真峰值：实测超限时按超出量收紧限幅天花板。此时不传 gainDb，交回 masterPcm 内部闭式收敛重新求增益
 *   （钉死上一轮增益会让限幅吃掉响度后无处补偿）。
 * - 以 WAV 与两档 AAC 可量响度的极差中点对齐目标。
 */
export function nextMasterRetry(cur, levels, { loudness, truePeak }) {
  if (!Number.isFinite(loudness) || !Number.isFinite(truePeak)) throw bad('audio.loudness、audio.truePeak 必须是有限数');
  const peak = Math.max(...levels.map((m) => m.truePeak));
  const readings = [cur.integrated, ...levels.map(m => m.integrated)].filter(Number.isFinite);
  const midpoint = (Math.min(...readings) + Math.max(...readings)) / 2;
  const retry = { loudness, truePeak };
  if (peak > truePeak) {
    retry.ceilingDb = Math.min(cur.ceilingDb, Math.max(truePeak - 17, cur.ceilingDb - Math.max(0.5, peak - truePeak + 0.25)));
    if (Number.isFinite(cur.integrated) && readings.some(level => Math.abs(level - cur.integrated) > 1)) {
      retry.loudness = cur.integrated + loudness - midpoint;
    }
    return retry;
  }
  if (readings.length) {
    retry.ceilingDb = cur.ceilingDb;
    retry.gainDb = Math.min(MAX_GAIN_DB, cur.gainDb + Math.max(-3, Math.min(3, loudness - midpoint)));
    const projectedPeak = peak + retry.gainDb - cur.gainDb;
    if (projectedPeak > truePeak) retry.ceilingDb -= projectedPeak - truePeak + 0.25;
  }
  return retry;
}

export function masterAudio(mix, workDir, { loudness = -14, truePeak = -1, timeoutMs } = {}) {
  if (!Number.isFinite(loudness) || !Number.isFinite(truePeak)) throw bad('audio.loudness、audio.truePeak 必须是有限数');
  const rawPath = join(workDir, 'mix.wav');
  writeFileSync(rawPath, writeWav(mix));
  const out = join(workDir, 'master.wav');
  const stereo = { left: mix.left, right: mix.right };
  let cur = masterPcm(stereo, { loudness, truePeak });
  const result = (preflightRetries = 0) => ({
    path: out, passes: cur.passes.slice(), integrated: cur.integrated, truePeak: cur.truePeak,
    silent: cur.silent, ceilingDb: cur.ceilingDb, diagnostics: cur.diagnostics.slice(), preflightRetries,
  });
  writeFileSync(out, writeWav(cur));
  if (cur.silent) return result();
  for (let attempt = 0; ; attempt++) {
    const levels = [PRESETS['h264-crf14-bt709'], PRESETS.web].map((preset) => {
      const file = join(workDir, `aac-${preset.audioBitrate}.mp4`);
      runTool(tools().ffmpeg, ['-hide_banner', '-nostdin', '-v', 'error', '-y', '-f', 'wav', '-i', out,
        ...audioMuxArgs(preset), file], { timeoutMs, what: 'AAC 预检' });
      return measureAac(file, { timeoutMs });
    });
    const peak = Math.max(...levels.map((m) => m.truePeak));
    const readings = [cur.integrated, ...levels.map(m => m.integrated)].filter(Number.isFinite);
    if (cur.truePeak <= truePeak && peak <= truePeak && readings.every(level => Math.abs(level - loudness) <= 1)) return result(attempt);
    if (attempt === 6) throw new CompError('contract.delivery-mismatch',
      `母带预检不达标：320k / 192k AAC 实测 ${levels.map((m) => `${m.integrated} LUFS，${m.truePeak} dBTP`).join(' / ')}（目标 ${loudness} LUFS，上限 ${truePeak} dBTP）`);
    // 从原混音重做一次内存母带，避免在已限幅的母带上二次压缩。
    cur = masterPcm(stereo, nextMasterRetry(cur, levels, { loudness, truePeak }));
    writeFileSync(out, writeWav(cur));
  }
}
