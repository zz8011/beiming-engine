// 北冥引擎 · 音视频交付物理审计（Rank 3.5：纯确定性、零 LLM，只依赖 Node 标准库）。
//   auditPacketTimestamps(stream)   逐包 PTS/DTS 审计：time_base 与 pts/dts/duration 全程 BigInt 有理数，零浮点漂移
//   auditAvDuration(video, audio)   音视频时长失配：两条流各按自己的 time_base 换算后精确相减
//   auditMonoPhase(samples, fmt)    单声道相位抵消：混单声道比最响的声道低 10 dB 以上判 FAIL（RMS 的 dBFS 对数比值）
//   auditMonoWav / auditWavFile     直接吃 PCM/WAV 字节，或围栏内的 WAV 文件
//   probePacketTimestamps(file, { root })  ffprobe 实测入口：root 围栏、缺产物、缺 ffprobe、探测半途出错一律 fail-closed
//   deliveryVerdict(report, stamp)  汇总裁决：旧结果残留、只有参考项、空报告都不算通过
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import { promisify } from 'node:util';
import { isPathInside } from '../foundation/atomic-fs.mjs';

export const DELIVERY_AUDIT_CODES = Object.freeze({
  INVALID_INPUT: 'DELIVERY_AUDIT_INVALID_INPUT', EMPTY_INPUT: 'DELIVERY_AUDIT_EMPTY_INPUT',
  MISSING_ARTIFACT: 'DELIVERY_AUDIT_MISSING_ARTIFACT', PATH_ESCAPE: 'DELIVERY_AUDIT_PATH_ESCAPE',
  READ_FAILED: 'DELIVERY_AUDIT_READ_FAILED', CORRUPT_INPUT: 'DELIVERY_AUDIT_CORRUPT_INPUT',
  ENV_UNAVAILABLE: 'DELIVERY_AUDIT_ENV_UNAVAILABLE', PROBE_FAILED: 'DELIVERY_AUDIT_PROBE_FAILED',
  PTS_NON_MONOTONIC: 'DELIVERY_AUDIT_PTS_NON_MONOTONIC', PTS_DUPLICATE: 'DELIVERY_AUDIT_PTS_DUPLICATE',
  PTS_GAP_OUT_OF_RANGE: 'DELIVERY_AUDIT_PTS_GAP_OUT_OF_RANGE', DTS_NON_MONOTONIC: 'DELIVERY_AUDIT_DTS_NON_MONOTONIC',
  AV_DURATION_MISMATCH: 'DELIVERY_AUDIT_AV_DURATION_MISMATCH', MONO_PHASE_COLLAPSE: 'DELIVERY_AUDIT_MONO_PHASE_COLLAPSE',
  STALE_REPORT: 'DELIVERY_AUDIT_STALE_REPORT', REFERENCE_ONLY: 'DELIVERY_AUDIT_REFERENCE_ONLY',
});
/** 单声道相位抵消阈值（dB）：mono 的 RMS 比 max(L, R) 的 RMS 低过这个数即判 FAIL。 */
export const MONO_PHASE_MIN_DB = -10;

const C = DELIVERY_AUDIT_CODES;
const isRecord = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
/**
 * 统一结果：`verdict` 只有 'pass' / 'fail'；`metrics` 可直接 JSON 序列化（有理数写成 '分子/分母'，刻度写字符串）。
 * `code` 只认 null（通过）或非空字符串（失败）：空串按真值判断会变成一条 pass，所以在这里直接抛，不往下传。
 */
const outcome = (code, message, metrics = {}) => {
  if (code !== null && (typeof code !== 'string' || code.trim() === '')) throw new TypeError(`outcome: code 必须是 null 或非空字符串，收到 ${String(code)}`);
  return Object.freeze({ ok: code === null, verdict: code === null ? 'pass' : 'fail', code, message, metrics: Object.freeze(metrics) });
};

// 有理数 [分子, 分母]（BigInt，分母恒正、已约分）：比较靠交叉相乘，全程不落浮点。
const gcd = (a, b) => (b === 0n ? (a < 0n ? -a : a) : gcd(b, a % b));
const rat = (n, d = 1n) => { if (d === 0n) throw new Error('分母为 0'); if (d < 0n) { n = -n; d = -d; } const g = gcd(n, d); return g > 1n ? [n / g, d / g] : [n, d]; };
const cmp = (a, b) => (a[0] * b[1] > b[0] * a[1] ? 1 : a[0] * b[1] < b[0] * a[1] ? -1 : 0);
const str = (r) => `${r[0]}/${r[1]}`;

/** ffprobe 的刻度值：BigInt、安全整数或十进制整数字符串；'N/A'、null、NaN、小数一律不收（optional 时 'N/A' 与缺省算没有）。 */
function ticks(value, what, optional = false) {
  if (value === null || value === undefined || value === 'N/A') {
    if (optional) return undefined;
    throw new Error(`${what} 缺失`);
  }
  const text = typeof value === 'bigint' ? String(value) : typeof value === 'number' ? String(value) : typeof value === 'string' ? value.trim() : '';
  if (!/^-?\d+$/.test(text) || (typeof value === 'number' && !Number.isSafeInteger(value))) throw new Error(`${what} 不是整数刻度：${String(value)}`);
  return BigInt(text);
}

/** 有理数入参：[分子, 分母]、'分子/分母'、'分子' 或整数；分子可为负，分母须为正。 */
function ratio(value, what) {
  const [n, d] = Array.isArray(value) ? value : String(value ?? '').trim().split('/');
  const den = ticks(d ?? 1, what);
  if (den <= 0n) throw new Error(`${what} 的分母须为正`);
  return rat(ticks(n, what), den);
}

/**
 * 逐包时间戳审计（纯函数，没有 FFmpeg 也稳定）。`stream` = { timeBase, packets: [{ pts, dts?, duration? }] }，
 * 刻度一律按 stream.time_base（'分子/分母' 或 [分子, 分母]）换算成有理数秒。
 * 空流、pts 缺失或不是整数刻度、pts 倒退或重复、dts 倒退、帧间隔不在名义帧间隔的 [1/2, 3/2] 倍之内，一律 fail。
 * 名义帧间隔缺省取流里最小的正间隔（恒定帧率与 29.97 这种 640/641 交替的流都成立）；变帧率流传 opts.nominalGap 或放宽比值。
 * @param {object} stream
 * @param {object} [opts]
 * @param {boolean} [opts.allowReorder=false] 有 B 帧的流按 dts 顺序出包、pts 乱序合法：只查 pts 不重复，间隔按 pts 升序逐对查
 * @param {bigint|number|string} [opts.nominalGap] 名义帧间隔（刻度）
 * @param {Array|number|string} [opts.minGapRatio=[1,2]] 帧间隔下界（名义间隔的倍数，有理数）
 * @param {Array|number|string} [opts.maxGapRatio=[3,2]] 帧间隔上界
 */
export function auditPacketTimestamps(stream, opts = {}) {
  try {
    if (!isRecord(stream) || !Array.isArray(stream.packets)) return outcome(C.INVALID_INPUT, 'stream.packets 必须是数组');
    if (!stream.packets.length) return outcome(C.EMPTY_INPUT, '空流：没有任何包');
    const tb = ratio(stream.timeBase, 'time_base');
    if (tb[0] <= 0n) return outcome(C.INVALID_INPUT, 'time_base 须为正');
    const { allowReorder = false, minGapRatio = [1, 2], maxGapRatio = [3, 2] } = opts;
    const at = (i) => `packets[${i}]`;
    const pts = stream.packets.map((p, i) => ticks(p?.pts, `${at(i)}.pts`));
    const dts = stream.packets.map((p, i) => ticks(p?.dts, `${at(i)}.dts`, true));
    if (dts.some((v) => v !== undefined)) {
      for (let i = 0; i < dts.length; i++) {
        if (dts[i] === undefined) return outcome(C.INVALID_INPUT, `${at(i)}.dts 缺失：其余包都有 dts`);
        if (i > 0 && dts[i] <= dts[i - 1]) return outcome(C.DTS_NON_MONOTONIC, `${at(i)}.dts=${dts[i]} 不大于前一个包的 ${dts[i - 1]}`, { index: i });
      }
    }
    const order = pts.map((value, index) => ({ value, index }));
    if (allowReorder) order.sort((a, b) => (a.value < b.value ? -1 : a.value > b.value ? 1 : 0));
    const gaps = [];
    for (let i = 1; i < order.length; i++) {
      const gap = order[i].value - order[i - 1].value;
      if (gap === 0n) return outcome(C.PTS_DUPLICATE, `${at(order[i].index)}.pts=${order[i].value} 与另一个包重复`, { index: order[i].index });
      if (gap < 0n) return outcome(C.PTS_NON_MONOTONIC, `${at(i)}.pts=${pts[i]} 倒退到前一个包的 ${pts[i - 1]} 之前`, { index: i });
      gaps.push(gap);
    }
    const nominal = 'nominalGap' in opts ? ticks(opts.nominalGap, 'opts.nominalGap') : gaps.length ? gaps.reduce((m, g) => (g < m ? g : m)) : undefined;
    const [lo, hi] = [ratio(minGapRatio, 'minGapRatio'), ratio(maxGapRatio, 'maxGapRatio')];
    const bad = gaps.findIndex((g) => g * lo[1] < lo[0] * nominal || g * hi[1] > hi[0] * nominal);
    if (bad !== -1) return outcome(C.PTS_GAP_OUT_OF_RANGE, `${at(order[bad + 1].index)}.pts 与前一包相差 ${gaps[bad]} 刻度，超出名义间隔 ${nominal} 的 [${str(lo)}, ${str(hi)}] 倍`, { index: order[bad + 1].index });
    const tail = ticks(stream.packets[order[order.length - 1].index]?.duration, 'packets.duration', true) ?? nominal ?? 0n;
    if (tail < 0n) return outcome(C.INVALID_INPUT, '最后一个包的 duration 为负');
    const seconds = (ticksInTb) => str(rat(ticksInTb * tb[0], tb[1]));
    return outcome(null, null, {
      packets: pts.length, timeBase: str(tb), firstPts: `${order[0].value}`, lastPts: `${order[order.length - 1].value}`,
      nominalGapTicks: nominal === undefined ? null : `${nominal}`, frameSec: nominal === undefined ? null : seconds(nominal),
      durationSec: seconds(order[order.length - 1].value + tail - order[0].value),
    });
  } catch (cause) {
    return outcome(C.INVALID_INPUT, cause?.message ?? String(cause));
  }
}

/** 音视频时长失配：两条各自通过逐包审计的流，时长差（有理数秒）超过 `maxDrift` 判 FAIL；缺省容差是视频一帧。 */
export function auditAvDuration(video, audio, opts = {}) {
  if (video?.ok !== true || audio?.ok !== true) return outcome(C.INVALID_INPUT, '两条流须先各自通过 auditPacketTimestamps');
  if (opts.maxDrift === undefined && video.metrics.frameSec === null) return outcome(C.INVALID_INPUT, '视频只有一个包，定不出一帧的容差：请传 maxDrift');
  try {
    const [vn, vd] = ratio(video.metrics.durationSec, 'durationSec');
    const [an, ad] = ratio(audio.metrics.durationSec, 'durationSec');
    const signed = rat(vn * ad - an * vd, vd * ad);
    const drift = signed[0] < 0n ? [-signed[0], signed[1]] : signed;
    const tolerance = ratio(opts.maxDrift === undefined ? video.metrics.frameSec : opts.maxDrift, 'maxDrift');
    const metrics = { videoSec: str(rat(vn, vd)), audioSec: str(rat(an, ad)), driftSec: str(drift), toleranceSec: str(tolerance) };
    return cmp(drift, tolerance) > 0 ? outcome(C.AV_DURATION_MISMATCH, `音视频时长相差 ${str(drift)} 秒，超过容差 ${str(tolerance)} 秒`, metrics) : outcome(null, null, metrics);
  } catch (cause) {
    return outcome(C.INVALID_INPUT, cause?.message ?? String(cause));
  }
}

/**
 * 单声道相位抵消：mono = (L + R) / 2，比 20·log10(RMS) 得到各声道 dBFS，`monoDb − max(lDb, rDb) < MONO_PHASE_MIN_DB` 判 FAIL。
 * `samples` 是归一化浮点交错采样（−1..1，整数 PCM 先过 auditMonoWav）；只取前两个声道当 L / R。
 * 全零（静音）时没有相位可言：判 pass 并给出 `silent: true`、`ratioDb: null`，由响度门另行把关。
 */
export function auditMonoPhase(samples, { channels = 2 } = {}) {
  if (!(samples instanceof Float32Array || samples instanceof Float64Array) || !Number.isInteger(channels) || channels < 1) return outcome(C.INVALID_INPUT, 'samples 须是 Float32Array / Float64Array，channels 须是正整数');
  if (samples.length === 0) return outcome(C.EMPTY_INPUT, '零样本：没有任何音频帧');
  if (samples.length % channels !== 0) return outcome(C.INVALID_INPUT, '采样数不是声道数的整数倍（末尾有半帧）');
  const frames = samples.length / channels;
  let el = 0, er = 0, em = 0;
  for (let i = 0; i < samples.length; i += channels) {
    const l = samples[i];
    const r = channels === 1 ? l : samples[i + 1];
    if (!Number.isFinite(l) || !Number.isFinite(r)) return outcome(C.INVALID_INPUT, `第 ${i / channels} 帧含 NaN / Infinity`, { index: i / channels });
    const mono = (l + r) / 2;
    el += l * l; er += r * r; em += mono * mono;
  }
  const base = { channels, frames };
  if (Math.max(el, er) === 0) return outcome(null, null, { ...base, silent: true, lDb: null, rDb: null, monoDb: null, ratioDb: null });
  // 完全抵消是 −∞，JSON 放不下：各档读数最低记 −240
  const db = (energy) => Math.max(-240, 20 * Math.log10(Math.sqrt(energy / frames)));
  const [lDb, rDb, monoDb] = [el, er, em].map(db);
  const ratioDb = monoDb - Math.max(lDb, rDb);
  const metrics = { ...base, silent: false, lDb, rDb, monoDb, ratioDb };
  return ratioDb < MONO_PHASE_MIN_DB ? outcome(C.MONO_PHASE_COLLAPSE, `混单声道后比最响的声道低 ${(-ratioDb).toFixed(2)} dB（阈值 ${-MONO_PHASE_MIN_DB} dB）`, metrics) : outcome(null, null, metrics);
}

// RIFF/WAVE → 归一化 Float32 交错采样：8/16/24/32 位整数与 32/64 位 IEEE 浮点，含 WAVE_FORMAT_EXTENSIBLE。
function decodeWav(buffer) {
  const bad = (message) => ({ ok: false, message });
  if (!(buffer instanceof Uint8Array) || buffer.byteLength < 12) return bad('不足 12 字节');
  const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  const tag = (offset) => String.fromCharCode(...buffer.subarray(offset, offset + 4));
  if (tag(0) !== 'RIFF' || tag(8) !== 'WAVE') return bad('不是 RIFF/WAVE');
  // RIFF 声明的长度从偏移 8 起算，至少要装得下 WAVE 四字节；后面的块只在声明范围内算数，声明超出现有字节就是截断的容器
  const riffSize = view.getUint32(4, true);
  if (riffSize < 4 || 8 + riffSize > view.byteLength) return bad('RIFF 声明长度与文件不符');
  const end = 8 + riffSize;
  let fmt = null, data = null;
  for (let offset = 12; offset + 8 <= end; offset += 8 + view.getUint32(offset + 4, true) + (view.getUint32(offset + 4, true) & 1)) {
    const size = view.getUint32(offset + 4, true);
    if (offset + 8 + size > end) return bad('文件在块中途截断');
    const id = tag(offset);
    // fmt 的固定字段占到第 16 字节：长度不足就不能读，否则越界读抛的是 RangeError 而不是「文件损坏」
    if (id === 'fmt ' && size < 16) return bad('fmt 块长度不足 16 字节');
    if (id === 'fmt ') fmt = { format: view.getUint16(offset + 8, true), channels: view.getUint16(offset + 10, true), sampleRate: view.getUint32(offset + 12, true), blockAlign: view.getUint16(offset + 20, true), bits: view.getUint16(offset + 22, true), sub: size >= 40 ? view.getUint16(offset + 32, true) : undefined };
    else if (id === 'data') { data = { offset: offset + 8, size }; break; }
  }
  if (!fmt || !data) return bad('缺 fmt 或 data 块');
  const format = fmt.format === 0xfffe ? fmt.sub : fmt.format;
  const bytes = fmt.bits / 8;
  if (!(fmt.channels >= 1 && fmt.sampleRate >= 1 && ((format === 1 && [1, 2, 3, 4].includes(bytes)) || (format === 3 && [4, 8].includes(bytes))))) return bad('不支持的采样格式');
  // blockAlign 是一帧的字节数，必须与声道数 × 每采样字节数对得上，否则后面按它切帧会切错
  if (fmt.blockAlign !== fmt.channels * bytes) return bad('fmt 块的 blockAlign 与 channels × bits/8 不符');
  if (data.size === 0) return { ok: true, channels: fmt.channels, samples: new Float32Array(0) };
  if (data.size % (fmt.channels * bytes) !== 0) return bad('data 块不是整帧');
  const count = data.size / bytes;
  const samples = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    const p = data.offset + i * bytes;
    samples[i] = format === 3 ? (bytes === 4 ? view.getFloat32(p, true) : view.getFloat64(p, true))
      : bytes === 1 ? (view.getUint8(p) - 128) / 128
      : bytes === 2 ? view.getInt16(p, true) / 32768
      : bytes === 3 ? ((view.getUint8(p) | view.getUint8(p + 1) << 8 | view.getUint8(p + 2) << 16) << 8 >> 8) / 8388608
      : view.getInt32(p, true) / 2147483648;
  }
  return { ok: true, channels: fmt.channels, samples };
}

/** PCM/WAV 字节的单声道相位抵消审计；WAV 头损坏、截断、块长不整一律 fail-closed，对任何字节输入都不抛异常。 */
export function auditMonoWav(buffer, opts = {}) {
  if (!(buffer instanceof Uint8Array)) return outcome(C.INVALID_INPUT, 'WAV 须以 Uint8Array / Buffer 传入');
  // 解析器里没料到的读越界之类的异常同样收成损坏，不让一次坏输入打断整批审计
  let wav;
  try { wav = decodeWav(buffer); } catch (cause) { wav = { ok: false, message: cause?.message ?? String(cause) }; }
  if (!wav.ok) return outcome(C.CORRUPT_INPUT, `WAV 不可解析：${wav.message}`);
  return auditMonoPhase(wav.samples, { channels: wav.channels, ...opts });
}

/** 围栏内 WAV 文件的相位审计：`file` 解析完符号链接后必须还在 `root` 之内；缺产物、不可读、越界一律 fail-closed。 */
export async function auditWavFile(file, { root } = {}) {
  if (typeof root !== 'string' || root.trim() === '') return outcome(C.PATH_ESCAPE, 'auditWavFile 必须传 root：没有围栏就不读文件');
  try {
    const real = await fs.realpath(file);
    if (!isPathInside(await fs.realpath(root), real)) return outcome(C.PATH_ESCAPE, `${file} 越出 root`);
    return auditMonoWav(await fs.readFile(real));
  } catch (cause) {
    return outcome(cause?.code === 'ENOENT' ? C.MISSING_ARTIFACT : C.READ_FAILED, `读取 ${file} 失败：${cause?.code ?? cause?.message ?? cause}`);
  }
}

const execFileAsync = promisify(execFile);
const FFPROBE_ENTRIES = 'stream=index,time_base:packet=stream_index,pts,dts,duration';

/**
 * ffprobe 实测入口：读出 `stream` 这一条流（缺省 v:0，音频传 a:0）的 time_base 与逐包 pts/dts/duration，交给 auditPacketTimestamps
 * （其余参数原样透传）。音视频包在文件里是交错的，混在一起拿一条流的 time_base 去审会把合法交付误判成倒退或重复，所以只取一条流。
 * 缺产物、找不到 ffprobe（缺运行环境）、ffprobe 非零退出 / 超时 / 输出半途截断，一律 fail-closed，绝不静默放行。
 * `root` 必填，与 auditWavFile / atomicLinkNoClobber 是同一条围栏：没有 root、`..` 穿越或符号链接逃逸返回 PATH_ESCAPE，不起 ffprobe；
 * 通过后交给 ffprobe 的是解析出的真实路径。
 */
export async function probePacketTimestamps(file, { root, ffprobePath = 'ffprobe', run = execFileAsync, stream = 'v:0', timeoutMs = 60_000, maxBuffer = 64 * 1024 * 1024, signal, ...audit } = {}) {
  if (typeof root !== 'string' || root.trim() === '') return outcome(C.PATH_ESCAPE, 'probePacketTimestamps 必须传 root：没有围栏就不探测');
  let real;
  try { real = await fs.realpath(file); } catch (cause) { return outcome(cause?.code === 'ENOENT' ? C.MISSING_ARTIFACT : C.READ_FAILED, `产物不可读：${file}（${cause?.code ?? cause?.message ?? cause}）`); }
  const realRoot = await fs.realpath(root).catch(() => null);
  if (realRoot === null) return outcome(C.PATH_ESCAPE, `root 围栏不可用：${root}`);
  if (!isPathInside(realRoot, real)) return outcome(C.PATH_ESCAPE, `${file} 越出 root`);
  try {
    const { stdout } = await run(ffprobePath, ['-v', 'error', '-select_streams', stream, '-show_entries', FFPROBE_ENTRIES, '-of', 'json', real], { timeout: timeoutMs, maxBuffer, signal });
    const doc = JSON.parse(stdout);
    const head = doc?.streams?.[0];
    if (typeof head?.time_base !== 'string' || !Array.isArray(doc.packets)) throw new Error('输出里没有流的 time_base 或包清单');
    // -select_streams 已让 ffprobe 只给这一条流；包上带 stream_index 时再筛一遍，别的流的包混进来也不进审计
    const packets = Number.isInteger(head.index) ? doc.packets.filter((p) => !Number.isInteger(p?.stream_index) || p.stream_index === head.index) : doc.packets;
    return auditPacketTimestamps({ timeBase: head.time_base, packets }, audit);
  } catch (cause) {
    if (cause?.code === 'ENOENT') return outcome(C.ENV_UNAVAILABLE, `找不到 ffprobe：${ffprobePath}`);
    return outcome(C.PROBE_FAILED, `ffprobe 探测半途出错：${cause?.message ?? cause}`);
  }
}

/** 产物的身份戳：写报告时记下，裁决时与当前产物比对。 */
export async function artifactStamp(file) {
  const st = await fs.stat(file);
  return Object.freeze({ size: st.size, mtimeMs: st.mtimeMs });
}

/**
 * 汇总裁决一份交付审计报告：`report = { artifact: 身份戳, checks: [{ id, enforced, verdict, code }] }`。
 * 报告没有绑定产物、绑定的产物已被改动（旧结果残留）、一条检查都没有、只有参考项（enforced 不为 true），都不算通过。
 */
export function deliveryVerdict(report, stamp) {
  if (!isRecord(report) || !Array.isArray(report.checks)) return outcome(C.INVALID_INPUT, 'report.checks 必须是数组');
  const valid = (s) => s && Number.isSafeInteger(s.size) && typeof s.mtimeMs === 'number' && Number.isFinite(s.mtimeMs);
  if (!valid(report.artifact)) return outcome(C.STALE_REPORT, '报告没有绑定被审产物');
  if (!valid(stamp) || stamp.size !== report.artifact.size || stamp.mtimeMs !== report.artifact.mtimeMs) return outcome(C.STALE_REPORT, '报告绑定的产物与当前产物不一致（旧结果残留）');
  if (!report.checks.length) return outcome(C.EMPTY_INPUT, '报告里没有任何检查');
  const enforced = report.checks.filter((c) => c?.enforced === true);
  if (!enforced.length) return outcome(C.REFERENCE_ONLY, '报告只有参考项，没有硬门禁项');
  const failed = enforced.find((c) => c?.verdict !== 'pass');
  // 失败项没给 code、或给的是空串：仍按失败汇总并补一个 INVALID_INPUT，不让残缺的诊断信息把硬门禁变成通过
  return failed ? outcome(typeof failed.code === 'string' && failed.code.trim() ? failed.code : C.INVALID_INPUT, `检查 ${failed.id ?? '（未命名）'} 未通过`) : outcome(null, null, { checks: report.checks.length, enforced: enforced.length });
}
