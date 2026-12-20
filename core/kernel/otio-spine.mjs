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
      ...(shot.extensions === undefined ? {} : { extensions: copyJson(shot.extensions) }),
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

/**
 * OTIO Timeline -> FilmIR 的 { id, output, shots } 子集（extensions 扩展槽原样还原）。
 * 与 filmIrToOtio 互为逆映射：filmIrToOtio -> otioToFilmIr 后 shots 语义等价。
 */
export function otioToFilmIr(timeline) {
  const meta = plainRecord(timeline.metadata) ? timeline.metadata[BEIMING_NS] : undefined;
  const fps = meta !== undefined && text(meta.fps) ? meta.fps : null;
  let cursor = 0;
  const shots = leafClips(timeline).map(({ clip, path }) => {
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
  return JSON.stringify(ns ?? {});
};

/**
 * 叶子级增量 diff：精确识别新增 / 删除 / 改时长 / 改元数据的叶子 clip，不触发全片重算。
 * 返回 { added, removed, changed, dirty }：dirty 是需失效重算的叶子 clip name 列表，其余 N-k 镜零失效。
 */
export function diffOtioTimeline(prev, next) {
  const prevByName = new Map(), nextByName = new Map();
  for (const { clip } of leafClips(prev)) {
    if (prevByName.has(clip.name)) fail('', clip.name, '唯一叶子 clip 名', 'INVALID_OTIO_SPINE_DUPLICATE');
    prevByName.set(clip.name, clip);
  }
  for (const { clip } of leafClips(next)) {
    if (nextByName.has(clip.name)) fail('', clip.name, '唯一叶子 clip 名', 'INVALID_OTIO_SPINE_DUPLICATE');
    nextByName.set(clip.name, clip);
  }
  const added = [], removed = [], changed = [];
  for (const [name, clip] of nextByName) {
    const before = prevByName.get(name);
    if (before === undefined) { added.push(name); continue; }
    const a = clipTime(before, '/prev'), b = clipTime(clip, '/next');
    const kinds = [];
    // 只认叶子自身语义：时长与元数据；起点漂移是上游镜头变更的连锁结果，不算该叶子变更。
    if (a.duration !== b.duration) kinds.push('duration');
    if (clipMetaOf(before) !== clipMetaOf(clip)) kinds.push('metadata');
    if (kinds.length) changed.push(Object.freeze({ name, kinds: Object.freeze(kinds) }));
  }
  for (const name of prevByName.keys()) if (!nextByName.has(name)) removed.push(name);
  const dirty = Object.freeze([...added, ...removed, ...changed.map(entry => entry.name)]);
  return Object.freeze({ added: Object.freeze(added), removed: Object.freeze(removed), changed: Object.freeze(changed), dirty });
}

/**
 * Audio-First 回填：音频实测毫秒时长 -> 镜头帧长（BigInt 有理数最近整数舍入，零累积漂移）。
 * measured 形如 { [shotId]: 正整数毫秒 }；返回新的 shots（保持轨道时间连续，in = 前一镜 out）与总帧数。
 */
export function backfillShotFramesFromAudioMs(measured, shots, fps) {
  if (!plainRecord(measured)) fail('', measured, '按镜头标识索引的实测毫秒表', 'INVALID_OTIO_SPINE_MEASURED');
  const { num, den } = parseRationalFps(fps);
  let cursor = 0;
  const backfilled = shots.map((shot, i) => {
    const path = `/shots/${i}`;
    checkedShot(shot, path);
    const ms = measured[shot.id];
    if (ms === undefined) return Object.freeze({ ...shot, in: cursor, out: (cursor += shot.out - shot.in) });
    if (!uint(ms) || ms === 0) fail(path, ms, '正整数实测毫秒', 'INVALID_OTIO_SPINE_MEASURED');
    // frames = round(ms/1000 * num/den)，全程 BigInt：value = ms*num，den = 1000*den，半值进一。
    const value = BigInt(ms) * num, divisor = 1000n * den;
    const frames = Number((2n * value + divisor) / (2n * divisor));
    if (frames <= 0) fail(path, ms, '至少一帧的实测毫秒', 'INVALID_OTIO_SPINE_MEASURED');
    const next = { ...shot, in: cursor, out: cursor + frames };
    cursor += frames;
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
