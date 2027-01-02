// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
// DirectorSpec v2 校验器与确定性 FilmIR / OTIO v0.18.1 侧车编译器（零外部依赖，MIT Clean-Room）。
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { CoreError, copyJson, plainRecord, pointer, unsafeKey } from './errors.mjs';
import { attachCompatPreflight, preflightDirectorSpecCompat, registerDirectorSpecValidator } from './director-spec-compat.mjs';
import { compileFilmIR, isSafeRelativeModulePath } from './film-ir.mjs';
import { checkCreativeContracts, checkShotLookLock } from './creative-gate.mjs';
import { OTIO_SCHEMA_VERSION, filmIrToOtio, isValidShotId } from './otio-spine.mjs';
import { SchemaRegistry } from './schema.mjs';
import { createRenderBackendRegistry } from './spi.mjs';
import { parseRationalFps } from './time.mjs';
import { shotDirectives } from './optics-directives.mjs';

export const DIRECTOR_SPEC_VERSION = 'beiming.directorspec.v2';
export const DIRECTOR_SPEC_EXTENSION_NS = 'beiming.directorspec';
export const DIRECTOR_EXTENSION_GROUPS = Object.freeze(['optics', 'lighting_mood', 'audio_beat_map', 'spatial_constraints', 'narrative_intent']);
export const CONTRAST_CURVE_PRESETS = Object.freeze(['linear_neutral', 'filmic_soft', 'filmic_medium', 'filmic_punch', 'noir_steep', 'anime_cel_step', 'ink_wash_matte', 'pastel_lift', 'soft_low', 'neutral_linear', 'hard_high']);
export const GATE0_SCENARIOS = Object.freeze(['product_process', 'fundraising_gov', 'exhibition_screen', 'social_science']);
export const BEIMING_CUT_MODES = Object.freeze(['hard', 'portal-occlusion']);
export const BEIMING_LOOK_BLEND_MODES = Object.freeze(['normal', 'add', 'multiply', 'screen', 'overlay']);
export const RENDER_TIER_BACKENDS = Object.freeze({ proxy_l1_animatic: 'page', webgpu_final: 'beiming-webgpu', cycles_final: 'ext.blender' });
export const HYBRID_REF_CLASSES = Object.freeze(['layout_guide', 'palette_ref', 'silhouette_ref', 'motion_ref', 'still_frame', 'l1_blockout']);
export const ALL_REF_CLASSES = Object.freeze([...HYBRID_REF_CLASSES, 'l3_hero']);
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
const KEY_FILL_RATIO_RE = /^\d+:\d+$/;
const DOC_OPTIONAL_EXT_KEYS = ['film_id', 'spec_revision', 'pack_id', 'resolution', 'frame_count', 'total_duration_sec', 'previous_digest_sha256', 'appendix_anchors', 'direction_gate', 'style_anchor', 'look_bible', 'gate_report'];
const SHOT_OPTIONAL_EXT_KEYS = ['scene_number', 'beat_id', 'beat_title', 'in_frame', 'out_frame', 'duration_frames', 'visual_prompt', 'dialogue_lines', 'on_screen_text', 'compliance_anchor_refs'];

const SCHEMA_PATH = fileURLToPath(new URL('./director-spec.schema.json', import.meta.url));
export const DIRECTOR_SPEC_SCHEMA_PATH = SCHEMA_PATH;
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

const normalizeEventToken = raw => String(raw).toLowerCase().replace(/[^a-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '') || 'item';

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
  if (!isSafeRelativeModulePath(rawModule)) {
    fail('DIRECTORSPEC_INVALID_MODULE', path, rawModule, '影片目录内无空白、无 .. 穿越段或空段的 POSIX 相对模块路径');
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

function resolveSize(aspectRatio, optSize, docResolution) {
  if (optSize !== undefined) return optSize;
  if (docResolution !== undefined) return [...docResolution];
  if (Object.hasOwn(ASPECT_RATIO_SIZES, aspectRatio)) return ASPECT_RATIO_SIZES[aspectRatio];
  const [w, h] = aspectRatio.split(':').map(Number);
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0 || w / h > 100 || h / w > 100) {
    fail('DIRECTORSPEC_SCHEMA_INVALID', '/aspect_ratio', aspectRatio, '正有理宽高比 W:H');
  }
  const even = n => Math.max(2, Math.round(n / 2) * 2);
  return w >= h ? [even((1080 * w) / h), 1080] : [1080, even((1080 * h) / w)];
}

function resolveShotTierAndBackend(shot, path, options) {
  const spTier = shot.spatial_constraints?.render_tier;
  if (shot.render_tier !== undefined && spTier !== undefined && shot.render_tier !== spTier) {
    fail('DIRECTORSPEC_RENDER_TIER_CONFLICT', `${path}/spatial_constraints/render_tier`, spTier, shot.render_tier);
  }
  const renderTier = shot.render_tier ?? spTier;
  if (renderTier === undefined) fail('DIRECTORSPEC_SCHEMA_INVALID', `${path}/render_tier`, undefined, 'render_tier（镜头顶层或 spatial_constraints.render_tier）');
  const spRef = shot.spatial_constraints?.ref_class;
  if (shot.ref_class !== undefined && spRef !== undefined && shot.ref_class !== spRef) {
    fail('DIRECTORSPEC_REF_CLASS_CONFLICT', `${path}/spatial_constraints/ref_class`, spRef, shot.ref_class);
  }
  const shotRef = shot.ref_class ?? spRef;
  if (renderTier === 'hybrid_l1_ref') {
    if (shotRef === 'l3_hero' || options.refClass === 'l3_hero') {
      fail('DIRECTORSPEC_L3_HERO_BLOCKED', `${path}/ref_class`, 'l3_hero', 'hybrid_l1_ref 永久禁止使用 l3_hero');
    }
    if (options.allowHybridTier !== true) fail('DIRECTORSPEC_HYBRID_TIER_DISABLED', `${path}/render_tier`, renderTier, '显式 allowHybridTier: true（默认 Fail-Closed）');
    if (shotRef !== undefined && options.refClass !== undefined && shotRef !== options.refClass) {
      fail('DIRECTORSPEC_HYBRID_REF_CLASS_INVALID', `${path}/ref_class`, shotRef, options.refClass);
    }
    const refClass = shotRef ?? options.refClass;
    if (typeof refClass !== 'string' || !HYBRID_REF_CLASSES.includes(refClass)) {
      fail('DIRECTORSPEC_HYBRID_REF_CLASS_INVALID', `${path}/ref_class`, refClass, HYBRID_REF_CLASSES.join(', '));
    }
    const candidate = options.hybridBackend ?? (options.tierBackends && Object.hasOwn(options.tierBackends, 'hybrid_l1_ref') ? options.tierBackends.hybrid_l1_ref : 'beiming-webgpu');
    return { renderTier, backend: assertBackendAllowed(candidate, `${path}/render_tier`), refClass };
  }
  const candidate = options.tierBackends && Object.hasOwn(options.tierBackends, renderTier) ? options.tierBackends[renderTier] : RENDER_TIER_BACKENDS[renderTier];
  return { renderTier, backend: assertBackendAllowed(candidate, `${path}/render_tier`), refClass: shotRef };
}

function checkShotFrames(shot, i, at, start, out) {
  if (shot.in_frame !== undefined) {
    if (i === 0 && shot.in_frame !== 0) fail('DIRECTORSPEC_FRAME_CONTINUITY_ERROR', `${at}/in_frame`, shot.in_frame, '0（首镜必须从 0 帧开始）');
    if (shot.in_frame !== start) fail('DIRECTORSPEC_FRAME_CONTINUITY_ERROR', `${at}/in_frame`, shot.in_frame, `连续起点 ${start}`);
  }
  const effIn = shot.in_frame ?? start;
  if (shot.out_frame !== undefined) {
    if (shot.out_frame <= effIn) fail('DIRECTORSPEC_FRAME_CONTINUITY_ERROR', `${at}/out_frame`, shot.out_frame, `大于 in_frame (${effIn})`);
    if (shot.out_frame !== out) fail('DIRECTORSPEC_FRAME_CONTINUITY_ERROR', `${at}/out_frame`, shot.out_frame, `量化终点 ${out}`);
    if (shot.duration_frames !== undefined && shot.out_frame - effIn !== shot.duration_frames) {
      fail('DIRECTORSPEC_FRAME_CONTINUITY_ERROR', `${at}/duration_frames`, shot.duration_frames, `out_frame - in_frame (${shot.out_frame - effIn})`);
    }
  } else if (shot.duration_frames !== undefined && out - start !== shot.duration_frames) {
    fail('DIRECTORSPEC_FRAME_CONTINUITY_ERROR', `${at}/duration_frames`, shot.duration_frames, `量化帧数 ${out - start}`);
  }
}

function prepareSpec(spec, rawOptions = {}) {
  const options = checkOptions(rawOptions);
  const clean = deepSortFreeze(copyJson(spec));
  if (typeof clean?.fps === 'string' && clean.fps.length > MAX_FPS_STR_LEN) {
    fail('DIRECTORSPEC_INVALID_FPS', '/fps', `len=${clean.fps.length}`, `长度 <= ${MAX_FPS_STR_LEN} 的正有理数帧率`);
  }
  if (!validateSchema(clean)) {
    const first = validateSchema.errors[0];
    const compatPreflight = preflightDirectorSpecCompat(clean);
    const err = new CoreError({
      code: 'DIRECTORSPEC_SCHEMA_INVALID',
      path: first.instancePath || '/',
      received: first.params,
      expected: `${first.keyword}: ${first.message}`,
    });
    if (!compatPreflight.compatible) attachCompatPreflight(err, compatPreflight);
    throw err;
  }
  const nonBlank = (v, p) => { if (v !== undefined && !v.trim()) fail('DIRECTORSPEC_SCHEMA_INVALID', p, v, '非空非空白字符串'); };
  nonBlank(clean.project_title, '/project_title');
  nonBlank(clean.pack_id, '/pack_id');
  if (clean.resolution !== undefined && clean.resolution.some(n => !Number.isSafeInteger(n) || n < 2 || n % 2 !== 0)) {
    fail('DIRECTORSPEC_SCHEMA_INVALID', '/resolution', clean.resolution, '两个偶数正整数 [W, H]（>=2）');
  }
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
    const at = `/appendix_anchors/${i}`;
    if (typeof anchor === 'string') { nonBlank(anchor, at); return; }
    const norm = anchor.anchor_id.toLowerCase();
    if (!anchor.summary.trim()) fail('DIRECTORSPEC_SCHEMA_INVALID', `${at}/summary`, anchor.summary, '非空摘要');
    if (unsafeKey(norm) || anchorIds.has(norm)) fail('DIRECTORSPEC_ANCHOR_ID_COLLISION', `${at}/anchor_id`, anchor.anchor_id, '唯一安全锚点标识');
    anchorIds.add(norm);
  });
  const seenShots = new Set();
  const creative = checkCreativeContracts(clean, options);
  clean.style_anchor?.frames?.forEach((f, j) => {
    assertSafeShotModule(f.uri, `/style_anchor/frames/${j}/uri`);
    nonBlank(f.caption, `/style_anchor/frames/${j}/caption`);
  });
  let cumTime = { num: 0n, den: 1n }, cursor = 0;
  const shots = clean.shots.map((shot, i) => {
    const at = `/shots/${i}`, id = shot.shot_id, idFold = id.toLowerCase();
    if (!isValidShotId(id)) fail('DIRECTORSPEC_INVALID_SHOT_ID', `${at}/shot_id`, shot.shot_id, '字母开头、仅含 [A-Za-z0-9_-] 且长度 <= 64 的非保留镜头标识');
    if (seenShots.has(idFold)) fail('DIRECTORSPEC_SHOT_ID_COLLISION', `${at}/shot_id`, shot.shot_id, '规范化后唯一的镜头标识');
    seenShots.add(idFold);
    assertSafeShotModule(shot.module, `${at}/module`);
    shot.style_anchor?.frames?.forEach((f, j) => {
      assertSafeShotModule(f.uri, `${at}/style_anchor/frames/${j}/uri`);
      nonBlank(f.caption, `${at}/style_anchor/frames/${j}/caption`);
    });
    const cutExt = shot.extensions?.['beiming.cut'];
    if (cutExt !== undefined) {
      if (cutExt.sourceStart >= cutExt.sourceTotal) {
        fail('DIRECTORSPEC_INVALID_CUT_RANGE', `${at}/extensions/beiming.cut/sourceStart`, cutExt.sourceStart, `小于 sourceTotal (${cutExt.sourceTotal}) 的非负整数`);
      }
      if (unsafeKey(cutExt.sharedClockId.toLowerCase())) {
        fail('DIRECTORSPEC_INVALID_CLOCK_ID', `${at}/extensions/beiming.cut/sharedClockId`, cutExt.sharedClockId, '非保留安全时钟标识');
      }
      nonBlank(cutExt.note, `${at}/extensions/beiming.cut/note`);
    }
    const lookExt = shot.extensions?.['beiming.look'];
    if (lookExt !== undefined) {
      lookExt.layers.forEach((layer, j) => assertSafeShotModule(layer.module, `${at}/extensions/beiming.look/layers/${j}/module`));
      for (const stage of ['pre', 'look', 'post']) assertSafeShotModule(lookExt.grade?.[stage]?.lut, `${at}/extensions/beiming.look/grade/${stage}/lut`);
    }
    if (shot.lighting_mood?.key_fill_ratio !== undefined && !KEY_FILL_RATIO_RE.test(shot.lighting_mood.key_fill_ratio)) {
      fail('DIRECTORSPEC_SCHEMA_INVALID', `${at}/lighting_mood/key_fill_ratio`, shot.lighting_mood.key_fill_ratio, '形如 N:M 的键辅光比');
    }
    nonBlank(shot.beat_title, `${at}/beat_title`);
    nonBlank(shot.visual_prompt, `${at}/visual_prompt`);
    nonBlank(shot.on_screen_text, `${at}/on_screen_text`);
    shot.dialogue_lines?.forEach((d, j) => {
      nonBlank(d.character, `${at}/dialogue_lines/${j}/character`);
      nonBlank(d.parenthetical, `${at}/dialogue_lines/${j}/parenthetical`);
      nonBlank(d.text, `${at}/dialogue_lines/${j}/text`);
    });
    shot.compliance_anchor_refs?.forEach((ref, j) => nonBlank(ref, `${at}/compliance_anchor_refs/${j}`));
    if (plainRecord(shot.narrative_intent)) {
      nonBlank(shot.narrative_intent.emotion, `${at}/narrative_intent/emotion`);
      nonBlank(shot.narrative_intent.continuity_note, `${at}/narrative_intent/continuity_note`);
    }
    const { renderTier, backend, refClass } = resolveShotTierAndBackend(shot, at, options);
    cumTime = addRational(cumTime, decimalToRational(shot.duration_sec, `${at}/duration_sec`));
    const out = roundRationalFrames(cumTime, fps, `${at}/duration_sec`);
    if (out <= cursor) fail('DIRECTORSPEC_SHOT_DURATION_TOO_SHORT', `${at}/duration_sec`, shot.duration_sec, '量化后至少 1 帧的正时长');
    const start = cursor;
    checkShotFrames(shot, i, at, start, out);
    cursor = out;
    if (cutExt !== undefined) {
      const duration = out - start;
      if (!Number.isSafeInteger(cutExt.sourceStart + duration) || cutExt.sourceStart + duration > cutExt.sourceTotal) {
        fail('DIRECTORSPEC_INVALID_CUT_RANGE', `${at}/extensions/beiming.cut/sourceStart`, cutExt.sourceStart, `使 sourceStart + duration (${duration}) <= sourceTotal (${cutExt.sourceTotal}) 的安全整数`);
      }
    }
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
    const seenSymTts = new Set();
    shot.audio_beat_map?.symbolic_tts_anchors?.forEach((t, j) => {
      const key = t.anchor_id.toLowerCase();
      if (unsafeKey(key) || seenSymTts.has(key)) fail('DIRECTORSPEC_ANCHOR_ID_COLLISION', `${at}/audio_beat_map/symbolic_tts_anchors/${j}/anchor_id`, t.anchor_id, '镜头内唯一符号化 TTS 锚点标识');
      seenSymTts.add(key);
      nonBlank(t.text, `${at}/audio_beat_map/symbolic_tts_anchors/${j}/text`);
      nonBlank(t.tts_text, `${at}/audio_beat_map/symbolic_tts_anchors/${j}/tts_text`);
      if (t.frame !== undefined && (t.frame < start || t.frame >= out)) {
        fail('DIRECTORSPEC_TTS_OUT_OF_RANGE', `${at}/audio_beat_map/symbolic_tts_anchors/${j}/frame`, t.frame, `[${start}, ${out})`);
      }
      if (t.target_offset_sec !== undefined && t.target_offset_sec > shot.duration_sec) {
        fail('DIRECTORSPEC_TTS_OUT_OF_RANGE', `${at}/audio_beat_map/symbolic_tts_anchors/${j}/target_offset_sec`, t.target_offset_sec, `<= ${shot.duration_sec}`);
      }
      // Fail-Closed Conflict Rejection：anchor 显式声明 shot_id 时，规范化后必须与所属 shot 同标识，绝不静默改写或放行。
      if (t.shot_id !== undefined) {
        const anchorNorm = t.shot_id.toLowerCase();
        if (unsafeKey(anchorNorm) || anchorNorm !== idFold) {
          fail('INVALID_VALUE', `${at}/audio_beat_map/symbolic_tts_anchors/${j}/shot_id`, t.shot_id, `所属镜头 ${shot.shot_id} 的规范化标识（或省略 shot_id 字段）`);
        }
      }
    });
    shot.audio_beat_map?.bgm_energy_curve?.forEach((pt, j) => {
      if (pt.time_sec > shot.duration_sec) fail('DIRECTORSPEC_BEAT_OUT_OF_RANGE', `${at}/audio_beat_map/bgm_energy_curve/${j}/time_sec`, pt.time_sec, `<= ${shot.duration_sec}`);
    });
    shot.audio_beat_map?.sfx_cue_ids?.forEach((cue, j) => nonBlank(cue, `${at}/audio_beat_map/sfx_cue_ids/${j}`));
    shot.spatial_constraints?.anchor_refs?.forEach((ref, j) => {
      const key = ref.toLowerCase();
      if (unsafeKey(key) || !anchorIds.has(key)) fail('DIRECTORSPEC_UNKNOWN_ANCHOR_REF', `${at}/spatial_constraints/anchor_refs/${j}`, ref, '已登记的安全附录锚点标识');
    });
    return { shot, id, in: start, out, renderTier, backend, refClass, ...checkShotLookLock(shot, creative, at) };
  });
  if (clean.frame_count !== undefined && cursor !== clean.frame_count) {
    fail('DIRECTORSPEC_FRAME_CONTINUITY_ERROR', '/frame_count', clean.frame_count, `末镜 out_frame (${cursor})`);
  }
  clean.appendix_anchors?.forEach((anchor, i) => {
    if (typeof anchor === 'string') return;
    anchor.shot_ids?.forEach((sid, j) => {
      const key = sid.toLowerCase();
      if (unsafeKey(key) || !seenShots.has(key)) fail('DIRECTORSPEC_UNKNOWN_SHOT_REF', `/appendix_anchors/${i}/shot_ids/${j}`, sid, '已声明的镜头标识');
    });
  });
  return { clean, options, fps, fpsText: `${fps.num}/${fps.den}`, size: resolveSize(clean.aspect_ratio, options.size, clean.resolution), shots, totalFrames: cursor };
}

function buildFilmIrEvents(shots, fps) {
  const events = [];
  shots.forEach(({ shot, id, in: start, out }, i) => {
    const shotFrames = out - start, abm = shot.audio_beat_map;
    if (!abm) return;
    const localFrame = (sec, path) => Math.min(shotFrames - 1, roundRationalFrames(decimalToRational(sec, path), fps, path));
    (abm.tts_anchors ?? []).forEach((t, j) => {
      events.push({
        id: `ds_s${i}_tts_${j}_${normalizeEventToken(t.anchor_id)}`,
        at: start + localFrame(t.at_sec, `/shots/${i}/audio_beat_map/tts_anchors/${j}/at_sec`),
        data: { kind: 'tts_anchor', ...t, shot_id: id, original_shot_id: shot.shot_id },
      });
    });
    (abm.symbolic_tts_anchors ?? []).forEach((t, j) => {
      const at = t.frame !== undefined ? t.frame
        : start + localFrame(t.target_offset_sec ?? 0, `/shots/${i}/audio_beat_map/symbolic_tts_anchors/${j}/target_offset_sec`);
      events.push({
        id: `ds_s${i}_stts_${j}_${normalizeEventToken(t.anchor_id)}`,
        at,
        // Canonical FilmIR shot_id：...t 在前，规范化 id 显式后赋值，源标识保留 source_shot_id，防原始 shot_id 覆写。
        data: { kind: 'symbolic_tts_anchor', ...t, shot_id: id, original_shot_id: shot.shot_id, source_shot_id: t.shot_id ?? shot.shot_id },
      });
    });
    const sfxList = abm.sfx_cue_ids ?? [];
    sfxList.forEach((cueId, j) => {
      const at = start + Math.min(shotFrames - 1, Math.floor((j * shotFrames) / sfxList.length));
      events.push({
        id: `ds_s${i}_sfx_${j}_${normalizeEventToken(cueId)}`,
        at,
        audio: { sfx: cueId, sync: 'onset' },
        data: { kind: 'sfx_cue', shot_id: id, original_shot_id: shot.shot_id, cue_id: cueId },
      });
    });
  });
  return events;
}

function compilePreparedToFilmIR({ clean, options: opts, fps, fpsText, size, shots, totalFrames }) {
  const slug = clean.film_id ?? (clean.project_title.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'directorspec-film');
  const docExt = {
    schema_version: clean.schema_version, project_title: clean.project_title,
    aspect_ratio: clean.aspect_ratio, fps: fpsText, story_digest_sha256: clean.story_digest_sha256,
  };
  for (const key of DOC_OPTIONAL_EXT_KEYS) if (clean[key] !== undefined) docExt[key] = clean[key];
  // j_cut 只认切点之后最早的对白起点：取自同一套帧量化的 TTS 事件，不另算一套时间。
  const events = buildFilmIrEvents(shots, fps);
  const firstDialogue = new Map();
  for (const e of events) {
    if (e.data.kind !== 'tts_anchor' && e.data.kind !== 'symbolic_tts_anchor') continue;
    const seen = firstDialogue.get(e.data.shot_id);
    if (seen === undefined || e.at < seen) firstDialogue.set(e.data.shot_id, e.at);
  }
  const seconds = frames => (Number(fps.den) * frames) / Number(fps.num);
  const irShots = shots.map(({ shot, id, in: start, out, renderTier, backend, refClass, lookBible, styleAnchor }, i) => {
    const ext = { original_shot_id: shot.shot_id, film_ir_shot_id: id, render_tier: renderTier, duration_sec: shot.duration_sec, ...(refClass !== undefined ? { ref_class: refClass } : {}), ...(lookBible !== undefined ? { look_bible: lookBible } : {}), ...(styleAnchor !== undefined ? { style_anchor: styleAnchor } : {}) };
    for (const key of SHOT_OPTIONAL_EXT_KEYS) if (shot[key] !== undefined) ext[key] = shot[key];
    for (const group of DIRECTOR_EXTENSION_GROUPS) if (shot[group] !== undefined) ext[group] = shot[group];
    const dialogueAt = firstDialogue.get(id);
    const directives = shotDirectives(shot.optics, {
      cutAt: seconds(start), endAt: seconds(out), dialogueAt: dialogueAt === undefined ? undefined : seconds(dialogueAt),
    }, `/shots/${i}/extensions/${DIRECTOR_SPEC_EXTENSION_NS}/audio`);
    if (directives !== undefined) ext.directives = directives;
    const shotExtensions = { [DIRECTOR_SPEC_EXTENSION_NS]: ext };
    if (shot.extensions?.['beiming.cut'] !== undefined) shotExtensions['beiming.cut'] = shot.extensions['beiming.cut'];
    if (shot.extensions?.['beiming.look'] !== undefined) shotExtensions['beiming.look'] = shot.extensions['beiming.look'];
    return {
      id, in: start, out, backend,
      module: shot.module ?? `shots/${id.toLowerCase()}.mjs`,
      colorRef: shot.color_ref ?? (renderTier === 'proxy_l1_animatic' ? 'srgb' : 'linear'),
      extensions: shotExtensions,
    };
  });
  const plan = compileFilmIR({
    irVersion: '1.0', id: opts.id ?? slug, seed: opts.seed ?? 0,
    output: { size, fps: fpsText, frames: totalFrames }, shots: irShots,
    ...(events.length ? { events } : {}),
    extensions: { [DIRECTOR_SPEC_EXTENSION_NS]: docExt },
  }, { backends: opts.backends ?? defaultDirectorBackends });
  plan.shots.forEach((s, i) => assertBackendAllowed(s.canonicalBackend, `/shots/${i}/backend`));
  return plan;
}

/** 校验 DirectorSpec v2 并返回深冻结的规范化副本（零输入变异、Fail-Closed）。 */
export const validateDirectorSpec = (spec, options = {}) => prepareSpec(spec, options).clean;
registerDirectorSpecValidator(validateDirectorSpec);

/** 确定性编译 DirectorSpec v2 -> 经 film-ir.mjs 真实校验的 FilmIR 计划（5 组导演字段落入 extensions，音频锚点落入 events）。 */
export const compileDirectorSpecToFilmIR = (spec, options = {}) => compilePreparedToFilmIR(prepareSpec(spec, options));

/** 确定性编译 DirectorSpec v2 -> OTIO v0.18.1 兼容侧车（复用 otio-spine.mjs，保留帧区间、节拍/TTS/SFX 锚点与导演元数据）。 */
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
    const shotFrames = shotOut - shotIn, rawCues = [], abm = shot.audio_beat_map;
    const quantizeLocal = (sec, path) => Math.min(shotFrames - 1, roundRationalFrames(decimalToRational(sec, path), prepared.fps, path));
    (abm?.beats ?? []).forEach((beat, j) => {
      const local = quantizeLocal(beat.at_sec, `/shots/${i}/audio_beat_map/beats/${j}/at_sec`);
      rawCues.push({ local, global: shotIn + local, name: `${id}:beat:${j}`, color: 'CYAN', payload: { cue_type: 'beat', ...beat, shot_id: id } });
    });
    (abm?.tts_anchors ?? []).forEach((tts, j) => {
      const local = quantizeLocal(tts.at_sec, `/shots/${i}/audio_beat_map/tts_anchors/${j}/at_sec`);
      rawCues.push({ local, global: shotIn + local, name: `${id}:tts:${tts.anchor_id}`, color: 'GREEN', payload: { cue_type: 'tts_anchor', ...tts, shot_id: id } });
    });
    (abm?.symbolic_tts_anchors ?? []).forEach((tts, j) => {
      const global = tts.frame !== undefined ? tts.frame : shotIn + quantizeLocal(tts.target_offset_sec ?? 0, `/shots/${i}/audio_beat_map/symbolic_tts_anchors/${j}/target_offset_sec`);
      rawCues.push({ local: global - shotIn, global, name: `${id}:stts:${tts.anchor_id}`, color: 'GREEN', payload: { cue_type: 'symbolic_tts_anchor', ...tts, shot_id: id, source_shot_id: tts.shot_id ?? shot.shot_id } });
    });
    const sfxList = abm?.sfx_cue_ids ?? [];
    sfxList.forEach((cueId, j) => {
      const local = Math.min(shotFrames - 1, Math.floor((j * shotFrames) / sfxList.length));
      rawCues.push({ local, global: shotIn + local, name: `${id}:sfx:${j}`, color: 'ORANGE', payload: { cue_type: 'sfx_cue', shot_id: id, cue_id: cueId } });
    });
    rawCues.sort((a, b) => a.local - b.local || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const cutStart = shot.extensions?.['beiming.cut']?.sourceStart;
    const audioDirectives = compiled.shots[i].extensions[DIRECTOR_SPEC_EXTENSION_NS].directives?.audio;
    const makeMarker = (c, startFrame) => ({
      OTIO_SCHEMA: 'Marker.2', name: c.name, color: c.color, marked_range: tr(startFrame, 1),
      metadata: { [DIRECTOR_SPEC_EXTENSION_NS]: c.payload },
    });
    const timelineMarkers = rawCues.map(c => makeMarker(c, c.global));
    const videoMarkers = cutStart === undefined ? timelineMarkers : rawCues.map(c => makeMarker(c, cutStart + c.local));
    trackMarkers.push(...timelineMarkers);
    audioClips.push({
      OTIO_SCHEMA: 'Clip.2', name: `${id}:audio`, source_range: tr(shotIn, shotFrames),
      ...(timelineMarkers.length ? { markers: timelineMarkers } : {}),
      metadata: { [DIRECTOR_SPEC_EXTENSION_NS]: { shot_id: id, ...(abm ? { audio_beat_map: abm } : {}), ...(audioDirectives ? { directives: audioDirectives } : {}) } },
    });
    return videoMarkers.length ? { ...clip, markers: videoMarkers } : clip;
  });
  const tracks = [{ ...base.tracks.children[0], children: videoClips }];
  // 纯音乐 silent_boom 没有任何 anchor：轨道也得建出来，否则 bgm_duck 指令没处挂。
  if (trackMarkers.length || audioClips.some(c => Object.hasOwn(c.metadata[DIRECTOR_SPEC_EXTENSION_NS], 'directives'))) tracks.push({ OTIO_SCHEMA: 'Track.1', name: 'audio_cues', kind: 'Audio', markers: trackMarkers, children: audioClips });
  return deepSortFreeze({
    ...base,
    metadata: { ...base.metadata, [DIRECTOR_SPEC_EXTENSION_NS]: { ...compiled.extensions[DIRECTOR_SPEC_EXTENSION_NS], otio_schema_version: OTIO_SCHEMA_VERSION } },
    tracks: { ...base.tracks, children: tracks },
  });
}

export const compileDirectorSpecToOTIO = compileDirectorSpecToOtio;
