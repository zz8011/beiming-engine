// SPDX-License-Identifier: MIT
// FilmIR <-> OTIO v0.18.1 增量时间线脊柱：确定性双向序列化、叶子级 diff、Audio-First 帧长回填、禁执行即晋升门禁。
// 零外部依赖纯函数；OTIO 结构遵循 Timeline.1 / Stack.1 / Track.1 / Clip.2 / RationalTime.1 / TimeRange.1。
import { CoreError, copyJson, plainRecord, unsafeKey } from './errors.mjs';
import { parseRationalFps } from './time.mjs';

export const OTIO_SCHEMA_VERSION = '0.18.1';
export const BEIMING_OTIO_NS = 'org.wonderx.beiming';
export const SHOT_ID_RE = /^[A-Za-z][A-Za-z0-9_-]*$/;
export const SHOT_ID_MAX_LENGTH = 64;
export const isValidShotId = value => (
  typeof value === 'string'
  && value.length >= 1
  && value.length <= SHOT_ID_MAX_LENGTH
  && SHOT_ID_RE.test(value)
  && !unsafeKey(value.toLowerCase())
);
const TIMELINE = 'Timeline.1', STACK = 'Stack.1', TRACK = 'Track.1', CLIP = 'Clip.2';
const RATIONAL_TIME = 'RationalTime.1', TIME_RANGE = 'TimeRange.1';
const BEIMING_NS = BEIMING_OTIO_NS;
const AUDIO_BACKFILL_KEYS = Object.freeze(['shot_id', 'measured_audio_ms', 'in_frame', 'out_frame', 'duration_frames', 'fps']);
const MAX_JSON_DEPTH = 32;
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);
const DEFAULT_FPS = Object.freeze({ num: 24n, den: 1n });

const fail = (path, received, expected, code) => {
  throw new CoreError({ code, path, received, expected, minimalExample: {} });
};
const text = value => typeof value === 'string' && value.trim().length > 0;
const uint = value => Number.isSafeInteger(value) && value >= 0;

// 深拷贝并递归按 key 排序：extensions 等元数据无论键插入顺序如何，序列化输出字节一致。
function deepSortKeys(value, depth = 0) {
  if (value === null || typeof value !== 'object') return value;
  if (depth >= MAX_JSON_DEPTH) fail('', depth + 1, `JSON 嵌套深度 <= ${MAX_JSON_DEPTH}`, 'INVALID_OTIO_SPINE_METADATA');
  if (Array.isArray(value)) return value.map(item => deepSortKeys(item, depth + 1));
  if (plainRecord(value)) {
    const sorted = {};
    for (const key of Object.keys(value).sort()) sorted[key] = deepSortKeys(value[key], depth + 1);
    return sorted;
  }
  return value;
}

// 递归按 key 排序的 canonical 序列化：统一经 copyJson 校验与限深（<=32），拒绝非有限/非 JSON 值，保留 -0 符号区分。
function serializeCanonical(value, depth = 0) {
  if (value === null) return 'null';
  if (typeof value === 'boolean' || typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) fail('', String(value), '有限 JSON 数字', 'INVALID_OTIO_SPINE_METADATA');
    return Object.is(value, -0) ? '-0' : JSON.stringify(value);
  }
  if (depth >= MAX_JSON_DEPTH) fail('', depth + 1, `JSON 嵌套深度 <= ${MAX_JSON_DEPTH}`, 'INVALID_OTIO_SPINE_METADATA');
  if (Array.isArray(value)) return `[${value.map(item => serializeCanonical(item, depth + 1)).join(',')}]`;
  if (!plainRecord(value)) fail('', typeof value, '纯对象或数组元数据', 'INVALID_OTIO_SPINE_METADATA');
  return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${serializeCanonical(value[key], depth + 1)}`).join(',')}}`;
}

function canonicalJson(value) {
  return serializeCanonical(copyJson(value), 0);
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

const validShotToken = value => typeof value === 'string' && value.length >= 1 && value.length <= SHOT_ID_MAX_LENGTH && SHOT_ID_RE.test(value);

function checkedShot(shot, path) {
  if (!plainRecord(shot)) fail(path, shot, '镜头对象', 'INVALID_OTIO_SPINE_SHOT');
  if (!validShotToken(shot.id)) fail(`${path}/id`, shot.id, '字母开头、仅含 [A-Za-z0-9_-] 且长度 <= 64 的镜头标识', 'INVALID_OTIO_SPINE_SHOT');
  if (!uint(shot.in)) fail(`${path}/in`, shot.in, '非负整数起点', 'INVALID_OTIO_SPINE_SHOT');
  if (!uint(shot.out) || shot.out <= shot.in) fail(`${path}/out`, shot.out, '大于起点的整数终点', 'INVALID_OTIO_SPINE_SHOT');
}

function checkedCutExtension(cut, path, duration) {
  if (!plainRecord(cut)) fail(path, cut, 'beiming.cut 扩展对象', 'INVALID_OTIO_SPINE_METADATA');
  if (!uint(cut.sourceStart)) fail(`${path}/sourceStart`, cut.sourceStart, '非负整数 sourceStart', 'INVALID_OTIO_SPINE_METADATA');
  if (!uint(cut.sourceTotal) || cut.sourceTotal <= 0) fail(`${path}/sourceTotal`, cut.sourceTotal, '正整数 sourceTotal', 'INVALID_OTIO_SPINE_METADATA');
  if (cut.sourceStart >= cut.sourceTotal) fail(`${path}/sourceStart`, cut.sourceStart, `小于 sourceTotal (${cut.sourceTotal})`, 'INVALID_OTIO_SPINE_RANGE');
  if (duration !== undefined && (!Number.isSafeInteger(cut.sourceStart + duration) || cut.sourceStart + duration > cut.sourceTotal)) {
    fail(`${path}/sourceStart`, cut.sourceStart, `使 sourceStart + duration (${duration}) <= sourceTotal (${cut.sourceTotal}) 的安全整数范围`, 'INVALID_OTIO_SPINE_RANGE');
  }
  if (!uint(cut.grainStart)) fail(`${path}/grainStart`, cut.grainStart, '非负整数 grainStart', 'INVALID_OTIO_SPINE_METADATA');
  if (!isValidShotId(cut.sharedClockId)) fail(`${path}/sharedClockId`, cut.sharedClockId, '安全非保留时钟标识', 'INVALID_OTIO_SPINE_METADATA');
  if (cut.cutMode !== 'hard' && cut.cutMode !== 'portal-occlusion') fail(`${path}/cutMode`, cut.cutMode, 'hard 或 portal-occlusion', 'INVALID_OTIO_SPINE_METADATA');
  return cut;
}

export function validateAudioBackfill(bf, expectedShotId, targetFps, path = '/audio_backfill', range = null) {
  if (!plainRecord(bf)) fail(path, bf, 'audio_backfill 对象', 'INVALID_OTIO_SPINE_METADATA');
  const keys = Object.keys(bf);
  for (const key of AUDIO_BACKFILL_KEYS) {
    if (!Object.hasOwn(bf, key)) fail(`${path}/${key}`, undefined, `必填键 ${key}`, 'INVALID_OTIO_SPINE_METADATA');
  }
  for (const key of keys) {
    if (!AUDIO_BACKFILL_KEYS.includes(key)) fail(`${path}/${key}`, bf[key], `允许键：${AUDIO_BACKFILL_KEYS.join(', ')}`, 'INVALID_OTIO_SPINE_METADATA');
  }
  if (!validShotToken(bf.shot_id) || (expectedShotId !== undefined && bf.shot_id !== expectedShotId)) {
    fail(`${path}/shot_id`, bf.shot_id, expectedShotId ?? '合法镜头标识', 'INVALID_OTIO_SPINE_METADATA');
  }
  if (!uint(bf.measured_audio_ms) || bf.measured_audio_ms <= 0) {
    fail(`${path}/measured_audio_ms`, bf.measured_audio_ms, '正整数实测毫秒', 'INVALID_OTIO_SPINE_METADATA');
  }
  if (!uint(bf.in_frame)) fail(`${path}/in_frame`, bf.in_frame, '非负整数起点帧', 'INVALID_OTIO_SPINE_METADATA');
  if (!uint(bf.out_frame) || bf.out_frame <= bf.in_frame) {
    fail(`${path}/out_frame`, bf.out_frame, '大于 in_frame 的正整数终点帧', 'INVALID_OTIO_SPINE_METADATA');
  }
  if (!uint(bf.duration_frames) || bf.duration_frames <= 0 || bf.duration_frames !== bf.out_frame - bf.in_frame) {
    fail(`${path}/duration_frames`, bf.duration_frames, `正整数且等于 out_frame - in_frame (${bf.out_frame - bf.in_frame})`, 'INVALID_OTIO_SPINE_METADATA');
  }
  if (typeof bf.fps !== 'string' || !bf.fps.trim()) fail(`${path}/fps`, bf.fps, '有理数帧率字符串', 'INVALID_OTIO_SPINE_METADATA');
  let bfFps;
  try { bfFps = parseRationalFps(bf.fps); }
  catch { fail(`${path}/fps`, bf.fps, '正整数有理数帧率字符串', 'INVALID_OTIO_SPINE_METADATA'); }
  if (targetFps && (bfFps.num !== targetFps.num || bfFps.den !== targetFps.den)) {
    fail(`${path}/fps`, bf.fps, `${targetFps.num}/${targetFps.den}`, 'INVALID_OTIO_SPINE_METADATA');
  }
  if (range && (bf.in_frame !== range.in || bf.out_frame !== range.out)) {
    fail(path, { in_frame: bf.in_frame, out_frame: bf.out_frame }, `与 source_range 一致 [${range.in}, ${range.out})`, 'INVALID_OTIO_SPINE_METADATA');
  }
  return bf;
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
  const parsedFps = parseRationalFps(output.fps);
  const rate = fpsRate(output.fps);
  let cursor = 0;
  const clips = shots.map((shot, i) => {
    const path = `/shots/${i}`;
    checkedShot(shot, path);
    if (shot.in !== cursor) fail(`${path}/in`, shot.in, `连续起点 ${cursor}`, 'INVALID_OTIO_SPINE_CONTIGUITY');
    cursor = shot.out;
    if (shot.audio_backfill !== undefined) {
      validateAudioBackfill(shot.audio_backfill, shot.id, parsedFps, `${path}/audio_backfill`, { in: shot.in, out: shot.out });
    }
    const cut = shot.extensions?.['beiming.cut'] !== undefined
      ? checkedCutExtension(shot.extensions['beiming.cut'], `${path}/extensions/beiming.cut`, shot.out - shot.in)
      : undefined;
    const metadata = {};
    metadata[BEIMING_NS] = {
      ...(shot.extensions === undefined ? {} : { extensions: deepSortKeys(copyJson(shot.extensions)) }),
      ...(shot.backend === undefined ? {} : { backend: shot.backend }),
      ...(shot.module === undefined ? {} : { module: shot.module }),
      ...(shot.colorRef === undefined ? {} : { colorRef: shot.colorRef }),
      ...(shot.audio_backfill === undefined ? {} : { audio_backfill: deepSortKeys(copyJson(shot.audio_backfill)) }),
    };
    return Object.freeze({
      OTIO_SCHEMA: CLIP,
      name: shot.id,
      source_range: timeRange(cut ? cut.sourceStart : shot.in, shot.out - shot.in, rate),
      ...(cut ? {
        media_reference: Object.freeze({
          OTIO_SCHEMA: 'MissingReference.1',
          available_range: timeRange(0, cut.sourceTotal, rate),
        }),
      } : {}),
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

const trackKindOf = track => (track.kind === undefined ? 'Video' : track.kind);

function checkedOtio(timeline) {
  if (!plainRecord(timeline) || timeline.OTIO_SCHEMA !== TIMELINE) fail('', timeline?.OTIO_SCHEMA, TIMELINE, 'INVALID_OTIO_SPINE_TIMELINE');
  const tracks = timeline.tracks;
  if (!plainRecord(tracks) || tracks.OTIO_SCHEMA !== STACK || !Array.isArray(tracks.children)) {
    fail('/tracks', tracks?.OTIO_SCHEMA, `${STACK} 含 Track 数组`, 'INVALID_OTIO_SPINE_TIMELINE');
  }
  for (const [i, track] of tracks.children.entries()) {
    if (!plainRecord(track) || track.OTIO_SCHEMA !== TRACK || !Array.isArray(track.children)
      || (track.kind !== undefined && !text(track.kind))) {
      fail(`/tracks/children/${i}`, track?.OTIO_SCHEMA, `${TRACK} 含 Clip 数组`, 'INVALID_OTIO_SPINE_TRACK');
    }
    const isVideo = trackKindOf(track) === 'Video';
    for (const [j, clip] of track.children.entries()) {
      if (!plainRecord(clip) || clip.OTIO_SCHEMA !== CLIP) fail(`/tracks/children/${i}/children/${j}`, clip?.OTIO_SCHEMA, CLIP, 'INVALID_OTIO_SPINE_CLIP');
      if (isVideo ? !validShotToken(clip.name) : !text(clip.name)) {
        fail(`/tracks/children/${i}/children/${j}/name`, clip.name, isVideo ? '字母开头、仅含 [A-Za-z0-9_-] 且长度 <= 64 的 clip 名' : '非空 clip 名', 'INVALID_OTIO_SPINE_CLIP');
      }
    }
  }
  return tracks.children;
}

function decimalToRational(value) {
  const raw = String(value);
  const match = /^(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(raw);
  if (!match) fail('', value, '有限非负十进制数', 'INVALID_OTIO_SPINE_RANGE');
  const [, intPart, fracPart = '', expPart = '0'] = match;
  const digits = BigInt(intPart + fracPart);
  if (digits === 0n) return { num: 0n, den: 1n };
  const exp = Number(expPart) - fracPart.length;
  return exp >= 0
    ? { num: digits * (10n ** BigInt(exp)), den: 1n }
    : { num: digits, den: 10n ** BigInt(-exp) };
}

function rationalTimeToFrames(rt, targetFps, minFrames, path) {
  if (!plainRecord(rt) || rt.OTIO_SCHEMA !== RATIONAL_TIME) {
    fail(path, rt, `${RATIONAL_TIME}（有限非负值与正有限 rate）`, 'INVALID_OTIO_SPINE_RANGE');
  }
  const { value, rate } = rt;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0
    || typeof rate !== 'number' || !Number.isFinite(rate) || rate <= 0) {
    fail(path, rt, `${RATIONAL_TIME}（有限非负值与正有限 rate）`, 'INVALID_OTIO_SPINE_RANGE');
  }
  // 外部 rate 精确等于目标有理帧率的 IEEE-754 值（如 24000/1001 往返）时，直接取精确整数帧，避免浮点舍入误差。
  if (targetFps.num <= MAX_SAFE_BIGINT && targetFps.den <= MAX_SAFE_BIGINT) {
    const targetRate = Number(targetFps.num) / Number(targetFps.den);
    if (Number.isFinite(targetRate) && targetRate > 0 && rate === targetRate) {
      if (!uint(value) || value < minFrames) {
        fail(path, rt, `目标帧率下的整数帧（>= ${minFrames}）`, 'INVALID_OTIO_SPINE_RANGE');
      }
      return value === 0 ? 0 : value;
    }
  }
  const v = decimalToRational(value);
  const r = decimalToRational(rate);
  const totalNum = v.num * r.den * targetFps.num;
  const totalDen = v.den * r.num * targetFps.den;
  if (totalNum % totalDen !== 0n) {
    fail(path, rt, '可精确换算为目标帧率整数帧的 RationalTime', 'INVALID_OTIO_SPINE_RANGE');
  }
  const framesBig = totalNum / totalDen;
  if (framesBig < BigInt(minFrames) || framesBig > MAX_SAFE_BIGINT) {
    fail(path, rt, `安全整数帧范围 [${minFrames}, MAX_SAFE_INTEGER]`, 'INVALID_OTIO_SPINE_RANGE');
  }
  const frames = Number(framesBig);
  if (!Number.isSafeInteger(frames) || frames < minFrames) {
    fail(path, rt, `安全整数帧范围 [${minFrames}, MAX_SAFE_INTEGER]`, 'INVALID_OTIO_SPINE_RANGE');
  }
  return frames;
}

function clipTime(clip, path, targetFps) {
  const range = clip.source_range;
  if (!plainRecord(range) || range.OTIO_SCHEMA !== TIME_RANGE) {
    fail(`${path}/source_range`, clip.source_range, `${TIME_RANGE}（非负整数帧起点与正整数帧时长）`, 'INVALID_OTIO_SPINE_RANGE');
  }
  const start = rationalTimeToFrames(range.start_time, targetFps, 0, `${path}/source_range/start_time`);
  const duration = rationalTimeToFrames(range.duration, targetFps, 1, `${path}/source_range/duration`);
  if (!Number.isSafeInteger(start + duration)) {
    fail(`${path}/source_range`, clip.source_range, '不溢出安全整数的起止帧范围', 'INVALID_OTIO_SPINE_RANGE');
  }
  return { start, duration };
}

// 统一轨道与叶子视图：otioToFilmIr 与 diffOtioTimeline 共享同一套 (trackIndex, trackKind, posInTrack) 口径。
function inspectTracks(timeline) {
  const tracks = checkedOtio(timeline);
  const trackKinds = [];
  const leaves = [];
  for (const [trackIndex, track] of tracks.entries()) {
    const trackKind = trackKindOf(track);
    trackKinds.push(trackKind);
    for (const [posInTrack, clip] of track.children.entries()) {
      leaves.push({
        clip,
        path: `/tracks/children/${trackIndex}/children/${posInTrack}`,
        trackIndex,
        trackKind,
        posInTrack,
      });
    }
  }
  return { trackKinds, leaves };
}

// 仅视频轨叶子：Audio 等非视频轨不进入 FilmIR 镜头序列，双轨 OTIO 从 0 帧起也不破坏视频轨连续性。
function videoLeaves(timeline) {
  return inspectTracks(timeline).leaves.filter(leaf => leaf.trackKind === 'Video');
}

function timelineFpsInfo(timeline) {
  if (!plainRecord(timeline.metadata)) return { meta: undefined, fps: DEFAULT_FPS, fpsText: '24/1' };
  const meta = timeline.metadata[BEIMING_NS];
  if (meta === undefined) return { meta: undefined, fps: DEFAULT_FPS, fpsText: '24/1' };
  if (!plainRecord(meta)) fail(`/metadata/${BEIMING_NS}`, meta, '对象', 'INVALID_OTIO_SPINE_METADATA');
  if (meta.fps === undefined) return { meta, fps: DEFAULT_FPS, fpsText: '24/1' };
  try {
    const fps = parseRationalFps(meta.fps);
    return { meta, fps, fpsText: `${fps.num}/${fps.den}` };
  } catch {
    fail(`/metadata/${BEIMING_NS}/fps`, meta.fps, '正整数有理数 num/den', 'INVALID_OTIO_SPINE_FPS');
  }
}

// 只投影 timeline 级全局 output 的生效 fps（缺省按 24/1 归一化）与 size：无关 metadata 备注字段或显式写默认 24/1 不触发全片脏标记。
function globalOutputOf({ meta, fpsText }) {
  const output = { fps: fpsText };
  if (meta?.size !== undefined) output.size = meta.size;
  return canonicalJson(output);
}

/**
 * OTIO Timeline -> FilmIR 的 { id, output, shots } 子集（extensions 扩展槽原样还原）。
 * 与 filmIrToOtio 互为逆映射：filmIrToOtio -> otioToFilmIr 后 shots 语义等价。
 * 只转换视频轨；clip 名必须非空且唯一；空时间线与非法元数据一律拒绝。
 */
export function otioToFilmIr(timeline) {
  const leaves = videoLeaves(timeline);
  const { meta, fps, fpsText } = timelineFpsInfo(timeline);
  if (leaves.length === 0) fail('/tracks', 0, '至少一个含 clip 的视频轨', 'INVALID_OTIO_SPINE_TIMELINE');
  let cursor = 0;
  const ids = new Set();
  const shots = leaves.map(({ clip, path }) => {
    if (ids.has(clip.name)) fail(`${path}/name`, clip.name, '唯一 clip 名', 'INVALID_OTIO_SPINE_DUPLICATE');
    ids.add(clip.name);
    if (clip.metadata !== undefined && !plainRecord(clip.metadata)) {
      fail(`${path}/metadata`, clip.metadata, '对象', 'INVALID_OTIO_SPINE_METADATA');
    }
    const rawNs = clip.metadata?.[BEIMING_NS];
    if (rawNs !== undefined && !plainRecord(rawNs)) {
      fail(`${path}/metadata/${BEIMING_NS}`, rawNs, '对象', 'INVALID_OTIO_SPINE_METADATA');
    }
    const ns = rawNs ?? {};
    const { start, duration } = clipTime(clip, path, fps);
    const cut = ns.extensions?.['beiming.cut'] !== undefined
      ? checkedCutExtension(ns.extensions['beiming.cut'], `${path}/metadata/${BEIMING_NS}/extensions/beiming.cut`, duration)
      : undefined;
    let shotIn, shotOut;
    if (cut !== undefined) {
      if (start !== cut.sourceStart) {
        fail(`${path}/source_range/start_time`, start, `与 beiming.cut.sourceStart (${cut.sourceStart}) 一致`, 'INVALID_OTIO_SPINE_RANGE');
      }
      if (clip.media_reference !== undefined) {
        if (!plainRecord(clip.media_reference)) fail(`${path}/media_reference`, clip.media_reference, 'media_reference 对象', 'INVALID_OTIO_SPINE_METADATA');
        if (clip.media_reference.available_range !== undefined) {
          const avail = clipTime({ source_range: clip.media_reference.available_range }, `${path}/media_reference`, fps);
          if (avail.start !== 0 || avail.duration !== cut.sourceTotal) {
            fail(`${path}/media_reference/available_range`, avail, `[0, ${cut.sourceTotal})`, 'INVALID_OTIO_SPINE_RANGE');
          }
        }
      }
      shotIn = cursor;
      shotOut = cursor + duration;
    } else {
      if (start !== cursor) fail(`${path}/source_range`, start, `连续起点 ${cursor}`, 'INVALID_OTIO_SPINE_CONTIGUITY');
      shotIn = start;
      shotOut = start + duration;
    }
    if (!Number.isSafeInteger(shotOut)) fail(`${path}/source_range`, shotOut, '安全整数终点帧', 'INVALID_OTIO_SPINE_RANGE');
    cursor = shotOut;
    const shot = { id: clip.name, in: shotIn, out: shotOut };
    if (ns.backend !== undefined) shot.backend = ns.backend;
    if (ns.module !== undefined) shot.module = ns.module;
    if (ns.colorRef !== undefined) shot.colorRef = ns.colorRef;
    if (ns.extensions !== undefined) shot.extensions = copyJson(ns.extensions);
    if (ns.audio_backfill !== undefined) {
      validateAudioBackfill(ns.audio_backfill, clip.name, fps, `${path}/metadata/${BEIMING_NS}/audio_backfill`, { in: shotIn, out: shotOut });
      shot.audio_backfill = copyJson(ns.audio_backfill);
    }
    return Object.freeze(shot);
  });
  const output = { fps: fpsText, frames: cursor };
  if (meta?.size !== undefined) output.size = copyJson(meta.size);
  return Object.freeze({ id: typeof timeline.name === 'string' ? timeline.name : null, output: Object.freeze(output), shots: Object.freeze(shots) });
}

const clipMetaOf = clip => {
  const ns = plainRecord(clip.metadata) ? clip.metadata[BEIMING_NS] : undefined;
  return ns === undefined ? '{}' : canonicalJson(ns);
};

/**
 * 叶子级增量 diff：精确识别新增 / 删除 / 改时长 / 改元数据 / 重排 / 跨轨迁移的叶子 clip，不触发无关全片重算。
 * 返回 { added, removed, changed, dirty, globalChanged }：dirty 是需失效重算的叶子 clip name 列表；
 * timeline 级全局 output（fps/size）、轨道数量、轨道 kind 或镜头归属轨道变化时置 globalChanged=true 并全叶标脏；
 * Audio/Aux 轨的 source_range（原始有理值）或 metadata 变化同样进 auxLayout 指纹并置 globalChanged=true。
 */
export function diffOtioTimeline(prev, next) {
  const prevInspected = inspectTracks(prev);
  const nextInspected = inspectTracks(next);
  const prevInfo = timelineFpsInfo(prev);
  const nextInfo = timelineFpsInfo(next);
  const prevByName = new Map(), nextByName = new Map();
  const prevAuxLayout = [], nextAuxLayout = [];
  for (const entry of prevInspected.leaves) {
    if (entry.trackKind !== 'Video') {
      // Aux/Audio 轨也进指纹：裁剪（source_range 原始有理值，采样级时长不做帧取整）与 metadata（如 gainDb）任何变更都要触发全局脏
      prevAuxLayout.push(JSON.stringify([entry.trackIndex, entry.trackKind, entry.posInTrack, entry.clip.name, canonicalJson(entry.clip.source_range ?? null), clipMetaOf(entry.clip)]));
      continue;
    }
    if (prevByName.has(entry.clip.name)) fail(entry.path, entry.clip.name, '唯一叶子 clip 名', 'INVALID_OTIO_SPINE_DUPLICATE');
    prevByName.set(entry.clip.name, {
      ...entry,
      time: clipTime(entry.clip, `/prev${entry.path}`, prevInfo.fps),
      meta: clipMetaOf(entry.clip),
    });
  }
  for (const entry of nextInspected.leaves) {
    if (entry.trackKind !== 'Video') {
      nextAuxLayout.push(JSON.stringify([entry.trackIndex, entry.trackKind, entry.posInTrack, entry.clip.name, canonicalJson(entry.clip.source_range ?? null), clipMetaOf(entry.clip)]));
      continue;
    }
    if (nextByName.has(entry.clip.name)) fail(entry.path, entry.clip.name, '唯一叶子 clip 名', 'INVALID_OTIO_SPINE_DUPLICATE');
    nextByName.set(entry.clip.name, {
      ...entry,
      time: clipTime(entry.clip, `/next${entry.path}`, nextInfo.fps),
      meta: clipMetaOf(entry.clip),
    });
  }
  const outputChanged = globalOutputOf(prevInfo) !== globalOutputOf(nextInfo);
  const trackStructureChanged = prevInspected.trackKinds.length !== nextInspected.trackKinds.length
    || prevInspected.trackKinds.some((kind, i) => kind !== nextInspected.trackKinds[i])
    || prevAuxLayout.length !== nextAuxLayout.length
    || prevAuxLayout.some((slot, i) => slot !== nextAuxLayout[i]);
  let clipTrackChanged = false;
  const added = [], removed = [], changed = [];
  for (const [name, after] of nextByName) {
    const before = prevByName.get(name);
    if (before === undefined) { added.push(name); continue; }
    const kinds = [];
    // 只认叶子自身语义：时长、元数据、轨道归属与轨内位序；起点漂移是上游镜头变更的连锁结果，不算该叶子变更。
    if (before.time.duration !== after.time.duration) kinds.push('duration');
    if (before.meta !== after.meta) kinds.push('metadata');
    if (before.trackIndex !== after.trackIndex || before.trackKind !== after.trackKind) {
      clipTrackChanged = true;
      kinds.push('track');
    } else if (before.posInTrack !== after.posInTrack) {
      kinds.push('reorder');
    }
    if (kinds.length) changed.push(Object.freeze({ name, kinds: Object.freeze(kinds) }));
  }
  for (const name of prevByName.keys()) if (!nextByName.has(name)) removed.push(name);
  const globalChanged = outputChanged || trackStructureChanged || clipTrackChanged;
  const dirty = globalChanged
    ? Object.freeze([...new Set([
      ...prevInspected.leaves.map(entry => entry.clip.name),
      ...nextInspected.leaves.map(entry => entry.clip.name),
    ])])
    : Object.freeze([...added, ...removed, ...changed.map(entry => entry.name)]);
  return Object.freeze({ added: Object.freeze(added), removed: Object.freeze(removed), changed: Object.freeze(changed), dirty, globalChanged });
}

/**
 * Audio-First 回填：音频实测毫秒时长 -> 镜头帧长（BigInt 有理数、累计边界差分，真正零累积漂移）。
 * measured 形如 { [shotId]: 正整数毫秒 }；实测分支独立维护 cumMs 与 measuredCursor，
 * 帧数取 Number(boundary) - measuredCursor（显式校验安全整数与 >= 1），未实测镜头出现在前/中/后任意位置均不污染实测累计误差（<= 0.5 帧）。
 */
export function backfillShotFramesFromAudioMs(measured, shots, fps) {
  if (!plainRecord(measured)) fail('', measured, '按镜头标识索引的实测毫秒表', 'INVALID_OTIO_SPINE_MEASURED');
  if (!Array.isArray(shots)) fail('', shots, '镜头数组', 'INVALID_OTIO_SPINE_SHOT');
  const { num, den } = parseRationalFps(fps);
  const fpsText = `${num}/${den}`;
  const knownIds = new Set();
  shots.forEach((shot, i) => {
    checkedShot(shot, `/shots/${i}`);
    knownIds.add(shot.id);
  });
  for (const key of Object.keys(measured)) {
    if (!knownIds.has(key)) fail(`/measured/${key}`, key, '存在于 shots 中的已知镜头标识', 'INVALID_OTIO_SPINE_MEASURED');
  }
  let cursor = 0;
  let measuredCursor = 0;
  let cumMs = 0n;
  const patchEntries = [];
  const backfilled = shots.map((shot, i) => {
    const path = `/shots/${i}`;
    // hasOwn 查表：id 为 'constructor' 等原型键时不得误命中 Object.prototype。
    const ms = Object.hasOwn(measured, shot.id) ? measured[shot.id] : undefined;
    if (ms === undefined) {
      const preserved = shot.out - shot.in;
      const nextCursor = cursor + preserved;
      if (!Number.isSafeInteger(nextCursor)) fail(path, nextCursor, '安全整数帧边界', 'INVALID_OTIO_SPINE_MEASURED');
      const nextBackfill = plainRecord(shot.audio_backfill)
        ? Object.freeze({ ...shot.audio_backfill, in_frame: cursor, out_frame: nextCursor, duration_frames: preserved })
        : undefined;
      const next = Object.freeze(nextBackfill
        ? { ...shot, in: cursor, out: nextCursor, audio_backfill: nextBackfill }
        : { ...shot, in: cursor, out: nextCursor });
      cursor = nextCursor;
      return next;
    }
    if (!uint(ms) || ms === 0) fail(path, ms, '正整数实测毫秒', 'INVALID_OTIO_SPINE_MEASURED');
    cumMs += BigInt(ms);
    // 累计边界 round(cumMs/1000 * num/den)，全程 BigInt 半值进一；与未实测镜头分离，所有已测镜头累计总帧数误差 <= 0.5 帧。
    const value = cumMs * num, divisor = 1000n * den;
    const boundaryBig = (2n * value + divisor) / (2n * divisor);
    if (boundaryBig > MAX_SAFE_BIGINT) fail(path, boundaryBig.toString(), '安全整数帧边界', 'INVALID_OTIO_SPINE_MEASURED');
    const boundary = Number(boundaryBig);
    if (!Number.isSafeInteger(boundary)) fail(path, boundary, '安全整数帧边界', 'INVALID_OTIO_SPINE_MEASURED');
    const frames = boundary - measuredCursor;
    if (!Number.isSafeInteger(frames) || frames < 1) fail(path, ms, '每镜至少一帧的实测毫秒', 'INVALID_OTIO_SPINE_MEASURED');
    const nextCursor = cursor + frames;
    if (!Number.isSafeInteger(nextCursor)) fail(path, nextCursor, '安全整数帧边界', 'INVALID_OTIO_SPINE_MEASURED');
    const backfillEntry = Object.freeze({
      shot_id: shot.id,
      measured_audio_ms: ms,
      in_frame: cursor,
      out_frame: nextCursor,
      duration_frames: frames,
      fps: fpsText,
    });
    patchEntries.push(backfillEntry);
    const next = Object.freeze({ ...shot, in: cursor, out: nextCursor, audio_backfill: backfillEntry });
    measuredCursor = boundary;
    cursor = nextCursor;
    return next;
  });
  return Object.freeze({
    shots: Object.freeze(backfilled),
    frames: cursor,
    audio_backfill_otio_patch: Object.freeze(patchEntries),
  });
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
