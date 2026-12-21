// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
// DirectorSpec v2 校验器与确定性 FilmIR / OTIO v0.18.1 侧车编译器（零外部依赖，MIT Clean-Room）。
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { CoreError, copyJson, plainRecord, pointer, unsafeKey } from './errors.mjs';
import { compileFilmIR } from './film-ir.mjs';
import { OTIO_SCHEMA_VERSION, filmIrToOtio } from './otio-spine.mjs';
import { SchemaRegistry } from './schema.mjs';
import { createRenderBackendRegistry } from './spi.mjs';
import { parseRationalFps } from './time.mjs';

export const DIRECTOR_SPEC_VERSION = 'beiming.directorspec.v2';
export const DIRECTOR_SPEC_EXTENSION_NS = 'beiming.directorspec';
export const DIRECTOR_EXTENSION_GROUPS = Object.freeze(['optics', 'lighting_mood', 'audio_beat_map', 'spatial_constraints', 'narrative_intent']);
export const CONTRAST_CURVE_PRESETS = Object.freeze(['linear_neutral', 'filmic_soft', 'filmic_medium', 'filmic_punch', 'noir_steep', 'anime_cel_step', 'ink_wash_matte', 'pastel_lift']);
export const RENDER_TIER_BACKENDS = Object.freeze({ proxy_l1_animatic: 'page', webgpu_final: 'beiming-webgpu', cycles_final: 'ext.blender' });
export const HYBRID_REF_CLASSES = Object.freeze(['layout_guide', 'palette_ref', 'silhouette_ref', 'motion_ref']);
export const FROZEN_PATHTRACE_BACKENDS = Object.freeze(['beiming-pt', 'beiming-vork', 'beiming-core-pt', 'pathtrace', 'ext.pt', 'core', 'vork', 'ext.vork']);

const FROZEN_SET = new Set(FROZEN_PATHTRACE_BACKENDS);
const DIRECTOR_EXTENSION_SET = new Set(DIRECTOR_EXTENSION_GROUPS);
const MAX_FPS_STR_LEN = 40;
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);
const ASPECT_RATIO_SIZES = Object.freeze({
  '16:9': [1920, 1080], '9:16': [1080, 1920], '4:3': [1440, 1080], '3:4': [1080, 1440],
  '1:1': [1080, 1080], '21:9': [2520, 1080], '2.39:1': [2580, 1080], '1.85:1': [1998, 1080], '3:2': [1620, 1080], '2:3': [1080, 1620],
});
const ASPECT_RATIO_RE = /^(?:[1-9]\d*(?:\.\d+)?|0\.\d*[1-9]\d*):(?:[1-9]\d*(?:\.\d+)?|0\.\d*[1-9]\d*)$/;
const FILM_IR_SHOT_ID_RE = /^[a-z][a-z0-9_-]*$/;

const SCHEMA_PATH = fileURLToPath(new URL('./director-spec.schema.json', import.meta.url));
export const DIRECTOR_SPEC_SCHEMA = copyJson(JSON.parse(readFileSync(SCHEMA_PATH, 'utf8')));
const validateSchema = new SchemaRegistry().compile(DIRECTOR_SPEC_SCHEMA);

function fail(code, path, received, expected) {
  throw new CoreError({ code, path, received, expected });
}

function deepSortFreeze(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return Object.freeze(value.map(deepSortFreeze));
  const out = {};
  for (const key of Object.keys(value).sort()) out[key] = deepSortFreeze(value[key]);
  return Object.freeze(out);
}

const canonicalJson = value => (value === null || typeof value !== 'object' ? JSON.stringify(value)
  : Array.isArray(value) ? `[${value.map(canonicalJson).join(',')}]`
    : `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`);

function gcdBigInt(a, b) {
  let x = a < 0n ? -a : a, y = b < 0n ? -b : b;
  while (y !== 0n) { const r = x % y; x = y; y = r; }
  return x;
}

function decimalToRational(value, path) {
  const match = typeof value === 'number' && Number.isFinite(value) && value >= 0 && /^(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(String(value));
  if (!match) fail('DIRECTORSPEC_INVALID_DURATION', path, value, '有限非负十进制秒数');
  const [, intPart, fracPart = '', expPart = '0'] = match;
  const digits = BigInt(intPart + fracPart);
  if (digits === 0n) return { num: 0n, den: 1n };
  const exp = Number(expPart) - fracPart.length;
  const num = exp >= 0 ? digits * (10n ** BigInt(exp)) : digits, den = exp >= 0 ? 1n : 10n ** BigInt(-exp);
  const g = gcdBigInt(num, den);
  return { num: num / g, den: den / g };
}

function addRational(a, b) {
  const num = a.num * b.den + b.num * a.den, den = a.den * b.den, g = gcdBigInt(num, den);
  return { num: num / g, den: den / g };
}

function roundRationalFrames(timeRat, fps, path) {
  const lhs = timeRat.num * fps.num, rhs = timeRat.den * fps.den;
  const framesBig = (2n * lhs + rhs) / (2n * rhs);
  if (framesBig > MAX_SAFE_BIGINT) fail('DIRECTORSPEC_FRAME_OVERFLOW', path, framesBig.toString(), '安全整数帧范围');
  return Number(framesBig);
}

function stripDirectorFields(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(stripDirectorFields);
  const out = {};
  for (const key of Object.keys(value)) {
    if (DIRECTOR_EXTENSION_SET.has(key)) continue;
    out[key] = stripDirectorFields(value[key]);
  }
  return out;
}

/** 计算纯故事内容 SHA-256 摘要：递归剥离全部 5 组导演扩展字段后哈希纯故事内容，修改任意导演字段不影响摘要。 */
export function computeStoryDigest(storyContent) {
  let payload;
  if (typeof storyContent === 'string') {
    if (!storyContent.trim()) fail('DIRECTORSPEC_INVALID_STORY_CONTENT', '/storyContent', storyContent, '非空故事文本');
    payload = storyContent;
  } else if (plainRecord(storyContent)) {
    const clean = copyJson(storyContent, '/storyContent');
    const stripped = stripDirectorFields(clean);
    if (Object.keys(stripped).length === 0) fail('DIRECTORSPEC_INVALID_STORY_CONTENT', '/storyContent', storyContent, '剥离导演字段后非空的故事内容对象');
    payload = canonicalJson(stripped);
  } else {
    fail('DIRECTORSPEC_INVALID_STORY_CONTENT', '/storyContent', typeof storyContent, '非空故事字符串或纯对象');
  }
  return createHash('sha256').update(payload, 'utf8').digest('hex');
}

function assertSafeShotModule(rawModule, path) {
  if (rawModule === undefined) return;
  if (typeof rawModule !== 'string' || rawModule.includes('\0')) {
    fail('DIRECTORSPEC_INVALID_MODULE', path, rawModule, '不含 NUL 字节的相对模块路径');
  }
  const trimmed = rawModule.trim();
  if (!trimmed || trimmed !== rawModule) {
    fail('DIRECTORSPEC_INVALID_MODULE', path, rawModule, '非空且无首尾空白的相对模块路径');
  }
  if (trimmed.startsWith('/') || trimmed.includes('\\') || trimmed.includes(':')) {
    fail('DIRECTORSPEC_INVALID_MODULE', path, rawModule, '影片目录内 POSIX 相对模块路径（禁止绝对路径、盘符、UNC 与反斜杠）');
  }
  const segments = trimmed.split('/');
  if (segments.some(seg => seg === '' || seg === '..') || segments.every(seg => seg === '.')) {
    fail('DIRECTORSPEC_INVALID_MODULE', path, rawModule, '不含 .. 穿越段或空段的相对模块路径');
  }
}

function assertBackendAllowed(backend, path) {
  if (typeof backend !== 'string' || !backend || backend !== backend.trim() || unsafeKey(backend)) {
    fail('DIRECTORSPEC_INVALID_BACKEND', path, backend, '非空无首尾空白的安全渲染后端标识');
  }
  if (FROZEN_SET.has(backend.toLowerCase())) fail('DIRECTORSPEC_FROZEN_BACKEND_FORBIDDEN', path, backend, '非冻结渲染后端（永久禁止光追冻结后端）');
  return backend;
}

/** 创建仅含非冻结允许后端的 DirectorSpec 默认注册表，供 compileFilmIR 校验使用。 */
export function createDirectorSpecBackendRegistry(extraBackends = []) {
  const stub = (id, deviceClass) => Object.freeze({
    id, deviceClass,
    async open() { throw new CoreError({ code: 'ENV_BACKEND_MISSING', path: '/backend', received: id, expected: '运行时后端实现' }); },
  });
  const base = [stub('page', 'cpu'), stub('beiming-webgpu', 'gpu'), stub('ext.blender', 'gpu')];
  const extras = Array.isArray(extraBackends) ? extraBackends.map((b, i) => {
    assertBackendAllowed(b?.id, `/extraBackends/${i}/id`);
    if (b?.canonicalId !== undefined) assertBackendAllowed(b.canonicalId, `/extraBackends/${i}/canonicalId`);
    return b;
  }) : [];
  return createRenderBackendRegistry({ builtins: false, backends: [...base, ...extras] });
}

const defaultDirectorBackends = createDirectorSpecBackendRegistry();

function checkOptions(options) {
  if (!plainRecord(options)) fail('DIRECTORSPEC_INVALID_OPTIONS', '/options', options, '编译选项对象');
  for (const key of Reflect.ownKeys(options)) {
    if (typeof key !== 'string' || unsafeKey(key)) fail('DIRECTORSPEC_INVALID_OPTIONS', pointer('/options', String(key)), String(key), '安全选项键名');
  }
  if (options.tierBackends !== undefined) {
    if (!plainRecord(options.tierBackends)) fail('DIRECTORSPEC_INVALID_OPTIONS', '/options/tierBackends', options.tierBackends, '层级后端映射对象');
    for (const [k, v] of Object.entries(options.tierBackends)) {
      if (unsafeKey(k)) fail('DIRECTORSPEC_INVALID_OPTIONS', pointer('/options/tierBackends', k), k, '安全键名');
      assertBackendAllowed(v, pointer('/options/tierBackends', k));
    }
  }
  if (options.hybridBackend !== undefined) assertBackendAllowed(options.hybridBackend, '/options/hybridBackend');
  return options;
}

function resolveSize(aspectRatio, optSize) {
  if (optSize !== undefined) return optSize;
  if (Object.hasOwn(ASPECT_RATIO_SIZES, aspectRatio)) return ASPECT_RATIO_SIZES[aspectRatio];
  const [w, h] = aspectRatio.split(':').map(Number);
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0 || w / h > 100 || h / w > 100) {
    fail('DIRECTORSPEC_SCHEMA_INVALID', '/aspect_ratio', aspectRatio, '合理正有理宽高比 W:H');
  }
  const even = n => Math.max(2, Math.round(n / 2) * 2);
  return w >= h ? [even((1080 * w) / h), 1080] : [1080, even((1080 * h) / w)];
}

function resolveShotBackend(shot, path, options) {
  if (shot.render_tier === 'hybrid_l1_ref') {
    if (options.allowHybridTier !== true) fail('DIRECTORSPEC_HYBRID_TIER_DISABLED', `${path}/render_tier`, shot.render_tier, '显式 allowHybridTier: true（默认 Fail-Closed）');
    const refClass = shot.ref_class ?? options.refClass;
    if (shot.ref_class !== undefined && options.refClass !== undefined && shot.ref_class !== options.refClass) {
      fail('DIRECTORSPEC_HYBRID_REF_CLASS_INVALID', `${path}/ref_class`, shot.ref_class, options.refClass);
    }
    if (typeof refClass !== 'string' || !HYBRID_REF_CLASSES.includes(refClass)) {
      fail('DIRECTORSPEC_HYBRID_REF_CLASS_INVALID', `${path}/ref_class`, refClass, HYBRID_REF_CLASSES.join(', '));
    }
    const candidate = options.hybridBackend ?? (options.tierBackends && Object.hasOwn(options.tierBackends, 'hybrid_l1_ref') ? options.tierBackends.hybrid_l1_ref : 'beiming-webgpu');
    return { backend: assertBackendAllowed(candidate, `${path}/render_tier`), refClass };
  }
  const candidate = options.tierBackends && Object.hasOwn(options.tierBackends, shot.render_tier) ? options.tierBackends[shot.render_tier] : RENDER_TIER_BACKENDS[shot.render_tier];
  return { backend: assertBackendAllowed(candidate, `${path}/render_tier`), refClass: shot.ref_class };
}

function prepareSpec(spec, rawOptions = {}) {
  const options = checkOptions(rawOptions);
  const clean = deepSortFreeze(copyJson(spec));
  if (typeof clean?.fps === 'string' && clean.fps.length > MAX_FPS_STR_LEN) {
    fail('DIRECTORSPEC_INVALID_FPS', '/fps', `len=${clean.fps.length}`, `长度 <= ${MAX_FPS_STR_LEN} 的正有理数帧率`);
  }
  if (!validateSchema(clean)) {
    const first = validateSchema.errors[0];
    fail('DIRECTORSPEC_SCHEMA_INVALID', first.instancePath || '/', first.params, `${first.keyword}: ${first.message}`);
  }
  const nonBlank = (v, p) => { if (v !== undefined && !v.trim()) fail('DIRECTORSPEC_SCHEMA_INVALID', p, v, '非空非空白字符串'); };
  nonBlank(clean.project_title, '/project_title');
  if (!ASPECT_RATIO_RE.test(clean.aspect_ratio)) fail('DIRECTORSPEC_SCHEMA_INVALID', '/aspect_ratio', clean.aspect_ratio, '正有理宽高比 W:H');
  let fps;
  try { fps = parseRationalFps(clean.fps); }
  catch { fail('DIRECTORSPEC_INVALID_FPS', '/fps', clean.fps, '正整数或有理数字符串 num/den'); }
  if (fps.num > MAX_SAFE_BIGINT || fps.den > MAX_SAFE_BIGINT) fail('DIRECTORSPEC_INVALID_FPS', '/fps', clean.fps, '安全整数范围内的有理数 num/den');
  if (options.storyContent !== undefined) {
    const expected = computeStoryDigest(options.storyContent);
    if (clean.story_digest_sha256 !== expected) fail('DIRECTORSPEC_STORY_DIGEST_MISMATCH', '/story_digest_sha256', clean.story_digest_sha256, expected);
  }
  const anchorIds = new Set();
  clean.appendix_anchors?.forEach((anchor, i) => {
    const at = `/appendix_anchors/${i}`, norm = anchor.anchor_id.toLowerCase();
    if (!anchor.summary.trim()) fail('DIRECTORSPEC_SCHEMA_INVALID', `${at}/summary`, anchor.summary, '非空摘要');
    if (unsafeKey(norm) || anchorIds.has(norm)) fail('DIRECTORSPEC_ANCHOR_ID_COLLISION', `${at}/anchor_id`, anchor.anchor_id, '唯一安全锚点标识');
    anchorIds.add(norm);
  });
  const seenShots = new Set();
  let cumTime = { num: 0n, den: 1n }, cursor = 0;
  const shots = clean.shots.map((shot, i) => {
    const at = `/shots/${i}`, id = shot.shot_id.toLowerCase();
    if (!FILM_IR_SHOT_ID_RE.test(id) || unsafeKey(id)) fail('DIRECTORSPEC_INVALID_SHOT_ID', `${at}/shot_id`, shot.shot_id, '合法非保留镜头标识');
    if (seenShots.has(id)) fail('DIRECTORSPEC_SHOT_ID_COLLISION', `${at}/shot_id`, shot.shot_id, '规范化后唯一的镜头标识');
    seenShots.add(id);
    assertSafeShotModule(shot.module, `${at}/module`);
    nonBlank(shot.narrative_intent?.emotion, `${at}/narrative_intent/emotion`);
    nonBlank(shot.narrative_intent?.continuity_note, `${at}/narrative_intent/continuity_note`);
    const { backend, refClass } = resolveShotBackend(shot, at, options);
    cumTime = addRational(cumTime, decimalToRational(shot.duration_sec, `${at}/duration_sec`));
    const out = roundRationalFrames(cumTime, fps, `${at}/duration_sec`);
    if (out <= cursor) fail('DIRECTORSPEC_SHOT_DURATION_TOO_SHORT', `${at}/duration_sec`, shot.duration_sec, '量化后至少 1 帧的正时长');
    const start = cursor;
    cursor = out;
    shot.audio_beat_map?.beats?.forEach((b, j) => {
      nonBlank(b.label, `${at}/audio_beat_map/beats/${j}/label`);
      if (b.at_sec > shot.duration_sec) fail('DIRECTORSPEC_BEAT_OUT_OF_RANGE', `${at}/audio_beat_map/beats/${j}/at_sec`, b.at_sec, `<= ${shot.duration_sec}`);
    });
    const seenTts = new Set();
    shot.audio_beat_map?.tts_anchors?.forEach((t, j) => {
      const key = t.anchor_id.toLowerCase();
      if (unsafeKey(key) || seenTts.has(key)) fail('DIRECTORSPEC_ANCHOR_ID_COLLISION', `${at}/audio_beat_map/tts_anchors/${j}/anchor_id`, t.anchor_id, '镜头内唯一 TTS 锚点标识');
      seenTts.add(key);
      nonBlank(t.speaker_ref, `${at}/audio_beat_map/tts_anchors/${j}/speaker_ref`);
      nonBlank(t.text_token, `${at}/audio_beat_map/tts_anchors/${j}/text_token`);
      if (t.at_sec > shot.duration_sec) fail('DIRECTORSPEC_TTS_OUT_OF_RANGE', `${at}/audio_beat_map/tts_anchors/${j}/at_sec`, t.at_sec, `<= ${shot.duration_sec}`);
    });
    shot.spatial_constraints?.anchor_refs?.forEach((ref, j) => {
      const key = ref.toLowerCase();
      if (unsafeKey(key) || !anchorIds.has(key)) fail('DIRECTORSPEC_UNKNOWN_ANCHOR_REF', `${at}/spatial_constraints/anchor_refs/${j}`, ref, '已登记的安全附录锚点标识');
    });
    return { shot, id, in: start, out, backend, refClass };
  });
  clean.appendix_anchors?.forEach((anchor, i) => anchor.shot_ids?.forEach((sid, j) => {
    const key = sid.toLowerCase();
    if (unsafeKey(key) || !seenShots.has(key)) fail('DIRECTORSPEC_UNKNOWN_SHOT_REF', `/appendix_anchors/${i}/shot_ids/${j}`, sid, '已声明的镜头标识');
  }));
  return { clean, options, fps, fpsText: `${fps.num}/${fps.den}`, size: resolveSize(clean.aspect_ratio, options.size), shots, totalFrames: cursor };
}

function compilePreparedToFilmIR({ clean, options: opts, fpsText, size, shots, totalFrames }) {
  const slug = clean.project_title.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'directorspec-film';
  const docExt = {
    schema_version: clean.schema_version, project_title: clean.project_title,
    aspect_ratio: clean.aspect_ratio, story_digest_sha256: clean.story_digest_sha256,
    ...(clean.appendix_anchors !== undefined ? { appendix_anchors: clean.appendix_anchors } : {}),
  };
  const irShots = shots.map(({ shot, id, in: start, out, backend, refClass }) => {
    const ext = { original_shot_id: shot.shot_id, render_tier: shot.render_tier, duration_sec: shot.duration_sec, ...(refClass !== undefined ? { ref_class: refClass } : {}) };
    for (const group of DIRECTOR_EXTENSION_GROUPS) if (shot[group] !== undefined) ext[group] = shot[group];
    return {
      id, in: start, out, backend,
      module: shot.module ?? `shots/${id}.mjs`,
      colorRef: shot.color_ref ?? (shot.render_tier === 'proxy_l1_animatic' ? 'srgb' : 'linear'),
      extensions: { [DIRECTOR_SPEC_EXTENSION_NS]: ext },
    };
  });
  const plan = compileFilmIR({
    irVersion: '1.0', id: opts.id ?? slug, seed: opts.seed ?? 0,
    output: { size, fps: fpsText, frames: totalFrames }, shots: irShots,
    extensions: { [DIRECTOR_SPEC_EXTENSION_NS]: docExt },
  }, { backends: opts.backends ?? defaultDirectorBackends });
  plan.shots.forEach((s, i) => assertBackendAllowed(s.canonicalBackend, `/shots/${i}/backend`));
  return plan;
}

/** 校验 DirectorSpec v2 并返回深冻结的规范化副本（零输入变异、Fail-Closed）。 */
export const validateDirectorSpec = (spec, options = {}) => prepareSpec(spec, options).clean;

/** 确定性编译 DirectorSpec v2 -> 经 film-ir.mjs 真实校验的 FilmIR 计划（5 组导演字段落入 extensions）。 */
export const compileDirectorSpecToFilmIR = (spec, options = {}) => compilePreparedToFilmIR(prepareSpec(spec, options));

/** 确定性编译 DirectorSpec v2 -> OTIO v0.18.1 兼容侧车（复用 otio-spine.mjs，保留帧区间、节拍/TTS 锚点与导演元数据）。 */
export function compileDirectorSpecToOtio(spec, options = {}) {
  const prepared = prepareSpec(spec, options);
  const compiled = compilePreparedToFilmIR(prepared);
  const base = filmIrToOtio(compiled);
  const rate = Number(prepared.fps.num) / Number(prepared.fps.den);
  const tr = (start, duration) => ({
    OTIO_SCHEMA: 'TimeRange.1',
    start_time: { OTIO_SCHEMA: 'RationalTime.1', value: start, rate },
    duration: { OTIO_SCHEMA: 'RationalTime.1', value: duration, rate },
  });
  const audioClips = [], trackMarkers = [];
  const videoClips = base.tracks.children[0].children.map((clip, i) => {
    const { shot, id, in: shotIn, out: shotOut } = prepared.shots[i];
    const shotFrames = shotOut - shotIn, rawCues = [];
    const quantizeLocal = (sec, path) => Math.min(shotFrames - 1, roundRationalFrames(decimalToRational(sec, path), prepared.fps, path));
    (shot.audio_beat_map?.beats ?? []).forEach((beat, j) => {
      const local = quantizeLocal(beat.at_sec, `/shots/${i}/audio_beat_map/beats/${j}/at_sec`);
      rawCues.push({ local, global: shotIn + local, name: `${id}:beat:${j}`, color: 'CYAN', payload: { cue_type: 'beat', shot_id: id, ...beat } });
    });
    (shot.audio_beat_map?.tts_anchors ?? []).forEach((tts, j) => {
      const local = quantizeLocal(tts.at_sec, `/shots/${i}/audio_beat_map/tts_anchors/${j}/at_sec`);
      rawCues.push({ local, global: shotIn + local, name: `${id}:tts:${tts.anchor_id}`, color: 'GREEN', payload: { cue_type: 'tts_anchor', shot_id: id, ...tts } });
    });
    rawCues.sort((a, b) => a.local - b.local || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    // OTIO Clip.2 markers 与 source_range=[shotIn, shotOut) 同属媒体帧坐标系（遵循 otio-spine.mjs），marked_range 必须落在 [shotIn, shotOut) 内。
    const clipMarkers = rawCues.map(c => ({
      OTIO_SCHEMA: 'Marker.2', name: c.name, color: c.color, marked_range: tr(c.global, 1),
      metadata: { [DIRECTOR_SPEC_EXTENSION_NS]: c.payload },
    }));
    trackMarkers.push(...clipMarkers);
    audioClips.push({
      OTIO_SCHEMA: 'Clip.2', name: `${id}:audio`, source_range: tr(shotIn, shotFrames),
      ...(clipMarkers.length ? { markers: clipMarkers } : {}),
      metadata: { [DIRECTOR_SPEC_EXTENSION_NS]: { shot_id: id, ...(shot.audio_beat_map ? { audio_beat_map: shot.audio_beat_map } : {}) } },
    });
    return clipMarkers.length ? { ...clip, markers: clipMarkers } : clip;
  });
  const tracks = [{ ...base.tracks.children[0], children: videoClips }];
  if (trackMarkers.length) tracks.push({ OTIO_SCHEMA: 'Track.1', name: 'audio_cues', kind: 'Audio', markers: trackMarkers, children: audioClips });
  return deepSortFreeze({
    ...base,
    metadata: { ...base.metadata, [DIRECTOR_SPEC_EXTENSION_NS]: { ...compiled.extensions[DIRECTOR_SPEC_EXTENSION_NS], otio_schema_version: OTIO_SCHEMA_VERSION } },
    tracks: { ...base.tracks, children: tracks },
  });
}
