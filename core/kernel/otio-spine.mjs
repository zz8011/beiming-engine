// SPDX-License-Identifier: MIT
// FilmIR <-> OTIO v0.18.1 增量时间线脊柱：确定性双向序列化、叶子级 diff、Audio-First 帧长回填、禁执行即晋升门禁。
// 零外部依赖纯函数；OTIO 结构遵循 Timeline.1 / Stack.1 / Track.1 / Clip.2 / RationalTime.1 / TimeRange.1。
import { CoreError, copyJson, plainRecord } from './errors.mjs';
import { parseRationalFps } from './time.mjs';

export const OTIO_SCHEMA_VERSION = '0.18.1';
const TIMELINE = 'Timeline.1', STACK = 'Stack.1', TRACK = 'Track.1', CLIP = 'Clip.2';
const RATIONAL_TIME = 'RationalTime.1', TIME_RANGE = 'TimeRange.1';
const BEIMING_NS = 'org.wonderx.beiming';

const fail = (path, received, expected, code) => {
  throw new CoreError({ code, path, received, expected, minimalExample: {} });
};
const text = value => typeof value === 'string' && value.trim().length > 0;
const uint = value => Number.isSafeInteger(value) && value >= 0;

// 深拷贝并递归按 key 排序：extensions 等元数据无论键插入顺序如何，序列化输出字节一致。
function deepSortKeys(value) {
  if (Array.isArray(value)) return value.map(deepSortKeys);
  if (plainRecord(value)) {
    const sorted = {};
    for (const key of Object.keys(value).sort()) sorted[key] = deepSortKeys(value[key]);
    return sorted;
  }
  return value;
}

// 递归按 key 排序的 canonical 序列化：键插入顺序不同的等价元数据产出同一字符串；循环引用与非纯对象统一抛 CoreError。
function canonicalJson(value, seen = new Set()) {
  if (typeof value === 'bigint') return `${value}n`;
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'undefined';
  if (seen.has(value)) fail('', '[circular]', '无循环引用的元数据', 'INVALID_OTIO_SPINE_METADATA');
  seen.add(value);
  let out;
  if (Array.isArray(value)) out = `[${value.map(item => canonicalJson(item, seen)).join(',')}]`;
  else {
    if (!plainRecord(value)) { seen.delete(value); fail('', typeof value, '纯对象或数组元数据', 'INVALID_OTIO_SPINE_METADATA'); }
    out = `{${Object.keys(value).filter(key => value[key] !== undefined).sort()
      .map(key => `${JSON.stringify(key)}:${canonicalJson(value[key], seen)}`).join(',')}}`;
  }
  seen.delete(value);
  return out;
}

// 时间一律以整数帧表示（frame 值恰为 FilmIR 帧号），rate 仅作展示；精确有理数帧率存 extensions 槽，零浮点漂移。
const rationalTime = (value, rate) => Object.freeze({ OTIO_SCHEMA: RATIONAL_TIME, value, rate });
const timeRange = (startValue, durationValue, rate) => Object.freeze({
  OTIO_SCHEMA: TIME_RANGE,
  start_time: rationalTime(startValue, rate),
  duration: rationalTime(durationValue, rate),
});

function fpsRate(fps) {
  const { num, den } = parseRationalFps(fps);
  return Number(num) / Number(den);
}

function fpsString(fps) {
  const { num, den } = parseRationalFps(fps);
  return `${num}/${den}`;
}

function checkedShot(shot, path) {
  if (!plainRecord(shot)) fail(path, shot, '镜头对象', 'INVALID_OTIO_SPINE_SHOT');
  if (!text(shot.id)) fail(`${path}/id`, shot.id, '非空镜头标识', 'INVALID_OTIO_SPINE_SHOT');
  if (!uint(shot.in)) fail(`${path}/in`, shot.in, '非负整数起点', 'INVALID_OTIO_SPINE_SHOT');
  if (!uint(shot.out) || shot.out <= shot.in) fail(`${path}/out`, shot.out, '大于起点的整数终点', 'INVALID_OTIO_SPINE_SHOT');
}

/**
 * 把 FilmIR（编译计划或原始 spec 的 output/shots 子集）确定性序列化为 OTIO v0.18.1 Timeline。
 * 每个镜头是一个叶子 Clip.2：name=id，source_range 用整数帧 RationalTime，metadata[beiming] 保留 extensions 等扩展槽。
 */
export function filmIrToOtio(ir) {
  if (!plainRecord(ir) || !plainRecord(ir.output) || !Array.isArray(ir.shots) || ir.shots.length === 0) {
    fail('', ir, '含 output 与非空 shots 的 FilmIR', 'INVALID_OTIO_SPINE_IR');
  }
  const { output, shots } = ir;
  const rate = fpsRate(output.fps);
  let cursor = 0;
  const clips = shots.map((shot, i) => {
    const path = `/shots/${i}`;
    checkedShot(shot, path);
    if (shot.in !== cursor) fail(`${path}/in`, shot.in, `连续起点 ${cursor}`, 'INVALID_OTIO_SPINE_CONTIGUITY');
    cursor = shot.out;
    const metadata = {};
    metadata[BEIMING_NS] = {
      ...(shot.extensions === undefined ? {} : { extensions: deepSortKeys(copyJson(shot.extensions)) }),
      ...(shot.backend === undefined ? {} : { backend: shot.backend }),
      ...(shot.module === undefined ? {} : { module: shot.module }),
      ...(shot.colorRef === undefined ? {} : { colorRef: shot.colorRef }),
    };
    return Object.freeze({
      OTIO_SCHEMA: CLIP,
      name: shot.id,
      source_range: timeRange(shot.in, shot.out - shot.in, rate),
      metadata: Object.freeze(metadata),
    });
  });
  const track = Object.freeze({
    OTIO_SCHEMA: TRACK,
    name: 'video',
    kind: 'Video',
    children: Object.freeze(clips),
  });
  const stack = Object.freeze({ OTIO_SCHEMA: STACK, name: 'tracks', children: Object.freeze([track]) });
  const meta = { fps: fpsString(output.fps) };
  if (output.size !== undefined) meta.size = copyJson(output.size);
  return Object.freeze({
    OTIO_SCHEMA: TIMELINE,
    name: ir.id ?? 'film',
    global_start_time: rationalTime(0, rate),
    metadata: Object.freeze({ [BEIMING_NS]: meta }),
    tracks: stack,
  });
}

function checkedOtio(timeline, what = 'Timeline.1') {
  if (!plainRecord(timeline) || timeline.OTIO_SCHEMA !== TIMELINE) fail('', timeline?.OTIO_SCHEMA, TIMELINE, 'INVALID_OTIO_SPINE_TIMELINE');
  const tracks = timeline.tracks;
  if (!plainRecord(tracks) || tracks.OTIO_SCHEMA !== STACK || !Array.isArray(tracks.children)) {
    fail('/tracks', tracks?.OTIO_SCHEMA, `${STACK} 含 Track 数组`, 'INVALID_OTIO_SPINE_TIMELINE');
  }
  for (const [i, track] of tracks.children.entries()) {
    if (!plainRecord(track) || track.OTIO_SCHEMA !== TRACK || !Array.isArray(track.children)) {
      fail(`/tracks/children/${i}`, track?.OTIO_SCHEMA, `${TRACK} 含 Clip 数组`, 'INVALID_OTIO_SPINE_TRACK');
    }
    for (const [j, clip] of track.children.entries()) {
      if (!plainRecord(clip) || clip.OTIO_SCHEMA !== CLIP) fail(`/tracks/children/${i}/children/${j}`, clip?.OTIO_SCHEMA, CLIP, 'INVALID_OTIO_SPINE_CLIP');
    }
  }
  return tracks.children;
}

function clipTime(clip, path) {
  const range = clip.source_range;
  const ok = plainRecord(range) && range.OTIO_SCHEMA === TIME_RANGE
    && plainRecord(range.start_time) && range.start_time.OTIO_SCHEMA === RATIONAL_TIME
    && plainRecord(range.duration) && range.duration.OTIO_SCHEMA === RATIONAL_TIME
    && uint(range.start_time.value) && uint(range.duration.value) && range.duration.value > 0;
  if (!ok) fail(`${path}/source_range`, clip.source_range, `${TIME_RANGE}（非负整数帧起点与正整数帧时长）`, 'INVALID_OTIO_SPINE_RANGE');
  return { start: range.start_time.value, duration: range.duration.value };
}

function leafClips(timeline) {
  const leaves = [];
  for (const [i, track] of checkedOtio(timeline).entries()) {
    for (const [j, clip] of track.children.entries()) leaves.push({ clip, path: `/tracks/children/${i}/children/${j}`, track: track.name ?? String(i) });
  }
  return leaves;
}

// 仅视频轨叶子：Audio 等非视频轨不进入 FilmIR 镜头序列，双轨 OTIO 从 0 帧起也不破坏视频轨连续性。
function videoLeaves(timeline) {
  const leaves = [];
  for (const [i, track] of checkedOtio(timeline).entries()) {
    if (track.kind !== undefined && track.kind !== 'Video') continue;
    for (const [j, clip] of track.children.entries()) leaves.push({ clip, path: `/tracks/children/${i}/children/${j}` });
  }
  return leaves;
}

// 只投影 timeline 级全局 output 的 fps 与 size：无关 metadata 备注字段不触发全片脏标记。
function globalOutputOf(timeline) {
  const ns = plainRecord(timeline?.metadata) ? timeline.metadata[BEIMING_NS] : undefined;
  if (!plainRecord(ns)) return '';
  const output = {};
  if (ns.fps !== undefined) output.fps = ns.fps;
  if (ns.size !== undefined) output.size = ns.size;
  return canonicalJson(output);
}

function checkedTimelineMeta(timeline) {
  if (!plainRecord(timeline.metadata)) return undefined;
  const ns = timeline.metadata[BEIMING_NS];
  if (ns === undefined) return undefined;
  if (!plainRecord(ns)) fail(`/metadata/${BEIMING_NS}`, ns, '对象', 'INVALID_OTIO_SPINE_METADATA');
  if (ns.fps !== undefined) {
    try { parseRationalFps(ns.fps); }
    catch { fail(`/metadata/${BEIMING_NS}/fps`, ns.fps, '正整数有理数 num/den', 'INVALID_OTIO_SPINE_FPS'); }
  }
  return ns;
}

/**
 * OTIO Timeline -> FilmIR 的 { id, output, shots } 子集（extensions 扩展槽原样还原）。
 * 与 filmIrToOtio 互为逆映射：filmIrToOtio -> otioToFilmIr 后 shots 语义等价。
 * 只转换视频轨；clip 名必须非空且唯一；空时间线与非法元数据一律拒绝。
 */
export function otioToFilmIr(timeline) {
  checkedOtio(timeline);
  const meta = checkedTimelineMeta(timeline);
  // 合法数字帧率同样保留（如 30 规范化为 "30/1"），不得被静默改回 24/1。
  let fps = null;
  if (meta !== undefined && meta.fps !== undefined) {
    try { fps = fpsString(meta.fps); }
    catch { fail(`/metadata/${BEIMING_NS}/fps`, meta.fps, '正整数有理数 num/den', 'INVALID_OTIO_SPINE_FPS'); }
  }
  let cursor = 0;
  const ids = new Set();
  const leaves = videoLeaves(timeline);
  if (leaves.length === 0) fail('/tracks', 0, '至少一个含 clip 的视频轨', 'INVALID_OTIO_SPINE_TIMELINE');
  const shots = leaves.map(({ clip, path }) => {
    if (!text(clip.name)) fail(`${path}/name`, clip.name, '非空 clip 名', 'INVALID_OTIO_SPINE_CLIP');
    if (ids.has(clip.name)) fail(`${path}/name`, clip.name, '唯一 clip 名', 'INVALID_OTIO_SPINE_DUPLICATE');
    ids.add(clip.name);
    const { start, duration } = clipTime(clip, path);
    if (start !== cursor) fail(`${path}/source_range`, start, `连续起点 ${cursor}`, 'INVALID_OTIO_SPINE_CONTIGUITY');
    cursor = start + duration;
    const ns = plainRecord(clip.metadata) && plainRecord(clip.metadata[BEIMING_NS]) ? clip.metadata[BEIMING_NS] : {};
    const shot = { id: clip.name, in: start, out: start + duration };
    if (ns.backend !== undefined) shot.backend = ns.backend;
    if (ns.module !== undefined) shot.module = ns.module;
    if (ns.colorRef !== undefined) shot.colorRef = ns.colorRef;
    if (ns.extensions !== undefined) shot.extensions = copyJson(ns.extensions);
    return Object.freeze(shot);
  });
  const output = { fps: fps ?? '24/1', frames: cursor };
  if (meta?.size !== undefined) output.size = copyJson(meta.size);
  return Object.freeze({ id: typeof timeline.name === 'string' ? timeline.name : null, output: Object.freeze(output), shots: Object.freeze(shots) });
}

const clipMetaOf = clip => {
  const ns = plainRecord(clip.metadata) ? clip.metadata[BEIMING_NS] : undefined;
  return ns === undefined || ns === null ? '' : canonicalJson(ns);
};

/**
 * 叶子级增量 diff：精确识别新增 / 删除 / 改时长 / 改元数据 / 重排的叶子 clip，不触发全片重算。
 * 返回 { added, removed, changed, dirty, globalChanged }：dirty 是需失效重算的叶子 clip name 列表；
 * timeline 级全局 output（fps/size）变化时全部叶子标脏并重排检测，禁执行即晋升门禁无法空凭证绕过。
 */
export function diffOtioTimeline(prev, next) {
  const prevByName = new Map(), nextByName = new Map();
  const prevOrder = [], nextOrder = [];
  for (const { clip } of leafClips(prev)) {
    if (prevByName.has(clip.name)) fail('', clip.name, '唯一叶子 clip 名', 'INVALID_OTIO_SPINE_DUPLICATE');
    prevByName.set(clip.name, clip);
    prevOrder.push(clip.name);
  }
  for (const { clip } of leafClips(next)) {
    if (nextByName.has(clip.name)) fail('', clip.name, '唯一叶子 clip 名', 'INVALID_OTIO_SPINE_DUPLICATE');
    nextByName.set(clip.name, clip);
    nextOrder.push(clip.name);
  }
  const globalChanged = globalOutputOf(prev) !== globalOutputOf(next);
  const added = [], removed = [], changed = [];
  for (const [name, clip] of nextByName) {
    const before = prevByName.get(name);
    if (before === undefined) { added.push(name); continue; }
    const a = clipTime(before, '/prev'), b = clipTime(clip, '/next');
    const kinds = [];
    // 只认叶子自身语义：时长与元数据；起点漂移是上游镜头变更的连锁结果，不算该叶子变更。
    if (a.duration !== b.duration) kinds.push('duration');
    if (clipMetaOf(before) !== clipMetaOf(clip)) kinds.push('metadata');
    if (prevOrder.indexOf(name) !== nextOrder.indexOf(name)) kinds.push('reorder');
    if (kinds.length) changed.push(Object.freeze({ name, kinds: Object.freeze(kinds) }));
  }
  for (const name of prevByName.keys()) if (!nextByName.has(name)) removed.push(name);
  const dirty = globalChanged
    ? Object.freeze([...new Set([...prevByName.keys(), ...nextByName.keys()])])
    : Object.freeze([...added, ...removed, ...changed.map(entry => entry.name)]);
  return Object.freeze({ added: Object.freeze(added), removed: Object.freeze(removed), changed: Object.freeze(changed), dirty, globalChanged });
}

/**
 * Audio-First 回填：音频实测毫秒时长 -> 镜头帧长（BigInt 有理数、累计边界差分，真正零累积漂移）。
 * measured 形如 { [shotId]: 正整数毫秒 }；帧数一律取累计时间边界差分 frames_k = round(cumMs_k * fps) - round(cumMs_{k-1} * fps)，
 * 整片总帧数恰为 round(总毫秒 * fps)，误差恒 <= 0.5 帧；每镜至少 1 帧，未实测镜头保留原帧长并保持轨道连续。
 */
export function backfillShotFramesFromAudioMs(measured, shots, fps) {
  if (!plainRecord(measured)) fail('', measured, '按镜头标识索引的实测毫秒表', 'INVALID_OTIO_SPINE_MEASURED');
  const { num, den } = parseRationalFps(fps);
  let cursor = 0;
  // 段锚定：连续已测段从 segStart 帧起累计 segMs，boundary = segStart + round(segMs·fps)；
  // 未测镜头推进 cursor 后重置段锚点，保证局部反填严格连续、段内零累积漂移。
  let segStart = 0;
  let segMs = 0n;
  const backfilled = shots.map((shot, i) => {
    const path = `/shots/${i}`;
    checkedShot(shot, path);
    // hasOwn 查表：id 为 'constructor' 等原型键时不得误命中 Object.prototype。
    const ms = Object.hasOwn(measured, shot.id) ? measured[shot.id] : undefined;
    if (ms === undefined) {
      cursor += shot.out - shot.in;
      segStart = cursor;
      segMs = 0n;
      return Object.freeze({ ...shot, in: cursor - (shot.out - shot.in), out: cursor });
    }
    if (!uint(ms) || ms === 0) fail(path, ms, '正整数实测毫秒', 'INVALID_OTIO_SPINE_MEASURED');
    segMs += BigInt(ms);
    // 累计边界 round(segMs/1000 * num/den)，全程 BigInt 半值进一；段内差分保障整段误差 <= 0.5 帧。
    const value = segMs * num, divisor = 1000n * den;
    const boundary = segStart + Number((2n * value + divisor) / (2n * divisor));
    const frames = boundary - cursor;
    if (frames < 1) fail(path, ms, '每镜至少一帧的实测毫秒', 'INVALID_OTIO_SPINE_MEASURED');
    const next = { ...shot, in: cursor, out: boundary };
    cursor = boundary;
    return Object.freeze(next);
  });
  return Object.freeze({ shots: Object.freeze(backfilled), frames: cursor });
}

/**
 * no-promotion-without-execution 门禁：增量补丁必须附带真实执行凭证（receipt）才可晋升为已确认基线。
 * receipt = { runId: 非空, verifiedLeafIds: 覆盖 patch.dirty 的叶子标识数组 }；缺失、字段非法或未覆盖全部脏叶子一律拒绝。
 */
export function promoteOtioPatch(patch, receipt) {
  if (!plainRecord(patch) || !Array.isArray(patch.dirty)) fail('', patch, '含 dirty 叶子列表的增量补丁', 'INVALID_OTIO_SPINE_PATCH');
  if (!plainRecord(receipt) || !text(receipt.runId)) {
    fail('', receipt?.runId, '真实执行凭证 receipt.runId（禁执行即晋升）', 'VERIFY_PROMOTION_WITHOUT_EXECUTION');
  }
  if (!Array.isArray(receipt.verifiedLeafIds) || !receipt.verifiedLeafIds.every(text)) {
    fail('', receipt?.verifiedLeafIds, '非空叶子标识数组', 'VERIFY_PROMOTION_WITHOUT_EXECUTION');
  }
  const verified = new Set(receipt.verifiedLeafIds);
  const missing = patch.dirty.filter(name => !verified.has(name));
  if (missing.length) {
    fail('', missing, '执行凭证已覆盖的脏叶子（禁执行即晋升）', 'VERIFY_PROMOTION_WITHOUT_EXECUTION');
  }
  return Object.freeze({ ...patch, promoted: true, receipt: Object.freeze({ runId: receipt.runId }) });
}
