// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { CoreError, formatErrorEnvelope, mapCanonicalErrorCode } from './errors.mjs';
import { compileFilmIR } from './film-ir.mjs';
import { OTIO_SCHEMA_VERSION, otioToFilmIr } from './otio-spine.mjs';
import { SchemaRegistry, patternRoute } from './schema.mjs';
import { createRenderBackendRegistry } from './spi.mjs';
import * as kernelBarrel from './index.mjs';
import {
  CONTRAST_CURVE_PRESETS, DIRECTOR_EXTENSION_GROUPS, DIRECTOR_SPEC_EXTENSION_NS, DIRECTOR_SPEC_SCHEMA,
  DIRECTOR_SPEC_VERSION, FROZEN_PATHTRACE_BACKENDS, HYBRID_REF_CLASSES, RENDER_TIER_BACKENDS,
  compileDirectorSpecToFilmIR, compileDirectorSpecToOtio, computeStoryDigest,
  createDirectorSpecBackendRegistry, validateDirectorSpec,
} from './director-spec.mjs';

const STORY_TEXT = 'A lone lantern boat drifts across a misty river before dawn.';
const STORY_DIGEST = computeStoryDigest(STORY_TEXT);
const EXPECTED_CASES = 20;
let directorSpecCasesVerified = 0;

function verifiedTest(name, fn) {
  test(name, async (t) => { await fn(t); directorSpecCasesVerified += 1; });
}

function baseSpec(overrides = {}) {
  const doc = {
    schema_version: DIRECTOR_SPEC_VERSION, project_title: 'Lantern Dawn', aspect_ratio: '16:9', fps: 24, story_digest_sha256: STORY_DIGEST,
    appendix_anchors: [{ anchor_id: 'Boat_Hero', kind: 'prop', summary: 'Wooden river skiff with paper lantern', shot_ids: ['S001', 'Shot_B2'] }],
    shots: [
      {
        shot_id: 'S001', duration_sec: 2.5, render_tier: 'proxy_l1_animatic',
        optics: { focal_length_mm: 35, aperture_f: 2.8, focus_distance_m: 6.5, camera_move: 'dolly', framing: 'ls', shutter_angle_deg: 180 },
        lighting_mood: { key_style: 'low_key', color_temp_k: 4200, contrast_curve: 'ink_wash_matte', palette_hex: ['#1B263B', '#E0A458'], atmosphere: 'mist' },
        audio_beat_map: {
          bpm: 72,
          beats: [{ at_sec: 0, kind: 'downbeat', intensity: 0.7, label: 'oar-dip' }, { at_sec: 1.25, kind: 'swell', intensity: 0.9 }],
          tts_anchors: [{ anchor_id: 'Line_01', at_sec: 0.5, speaker_ref: 'narrator_a', text_token: 'Before dawn, the lantern wakes.', pace: 'slow' }],
        },
        spatial_constraints: { horizon_ratio: 0.38, subject_zone: 'left_third', depth_layers: 4, axis_180_side: 'left', safe_margin_pct: 5, anchor_refs: ['Boat_Hero'] },
        narrative_intent: { beat_function: 'establish', emotion: 'quiet anticipation', tension: 0.25, pacing: 'slow', continuity_note: 'Keep boat bow facing screen right.' },
      },
      {
        shot_id: 'Shot_B2', duration_sec: 1.5, render_tier: 'webgpu_final',
        optics: { focal_length_mm: 50, aperture_f: 2.0, camera_move: 'track', framing: 'mcu' },
        lighting_mood: { key_style: 'rim_backlit', color_temp_k: 3600, contrast_curve: 'filmic_medium', palette_hex: ['#0F172A', '#F59E0B'] },
        spatial_constraints: { subject_zone: 'center', depth_layers: 3, axis_180_side: 'left', anchor_refs: ['Boat_Hero'] },
        narrative_intent: { beat_function: 'incite', emotion: 'focus', tension: 0.5, pacing: 'steady' },
      },
      {
        shot_id: 'S003_End', duration_sec: 1.0, render_tier: 'cycles_final', module: 'shots/custom_finale.mjs', color_ref: 'linear',
        lighting_mood: { key_style: 'chiaroscuro', color_temp_k: 3200, contrast_curve: 'filmic_punch' },
        narrative_intent: { beat_function: 'turn', emotion: 'wonder', tension: 0.85, pacing: 'accelerate' },
      },
    ],
    ...overrides,
  };
  for (const [k, v] of Object.entries(overrides)) if (v === undefined) delete doc[k];
  return doc;
}

function expectCode(fn, code, pathPrefix) {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof CoreError, `expected CoreError, got ${err}`);
    assert.equal(err.code, code, `expected ${code}, got ${err.code}: ${err.message}`);
    if (pathPrefix !== undefined) assert.ok(err.path.startsWith(pathPrefix), `expected path ${pathPrefix}*, got ${err.path}`);
    return true;
  });
}

verifiedTest('01. 正向编译（整数 24fps + 5 组导演字段 + 真实 compileFilmIR 闭环）', () => {
  const spec = baseSpec();
  const plan = compileDirectorSpecToFilmIR(spec, { storyContent: STORY_TEXT, seed: 42 });
  assert.equal(plan.irVersion, '1.0');
  assert.equal(plan.seed, 42);
  assert.deepEqual(plan.output, { colorSpace: 'bt709', size: [1920, 1080], fps: '24/1', frames: 120 });
  assert.deepEqual(plan.shots.map(s => [s.id, s.in, s.out, s.backend, s.canonicalBackend, s.module, s.colorRef]), [
    ['s001', 0, 60, 'page', 'beiming-page', 'shots/s001.mjs', 'srgb'],
    ['shot_b2', 60, 96, 'beiming-webgpu', 'beiming-webgpu', 'shots/shot_b2.mjs', 'linear'],
    ['s003_end', 96, 120, 'ext.blender', 'ext.blender', 'shots/custom_finale.mjs', 'linear'],
  ]);
  const docExt = plan.extensions[DIRECTOR_SPEC_EXTENSION_NS];
  assert.equal(docExt.schema_version, DIRECTOR_SPEC_VERSION);
  assert.equal(docExt.story_digest_sha256, STORY_DIGEST);
  assert.equal(docExt.appendix_anchors.length, 1);
  const s0Ext = plan.shots[0].extensions[DIRECTOR_SPEC_EXTENSION_NS];
  assert.equal(s0Ext.original_shot_id, 'S001');
  for (const group of DIRECTOR_EXTENSION_GROUPS) assert.deepEqual(s0Ext[group], spec.shots[0][group]);
  const recompiled = compileFilmIR({
    irVersion: plan.irVersion, id: plan.id, seed: plan.seed,
    output: { size: [...plan.output.size], fps: plan.output.fps, frames: plan.output.frames, colorSpace: plan.output.colorSpace },
    shots: plan.shots.map(({ deviceClass: _d, canonicalBackend: _c, ...rest }) => rest), extensions: plan.extensions,
  }, { backends: createDirectorSpecBackendRegistry() });
  assert.equal(recompiled.lockHash, plan.lockHash);
});

verifiedTest('02. 正向编译（字符串整数 "24" 与有理数 "30000/1001" fps 零漂移量化）', () => {
  const intStrPlan = compileDirectorSpecToFilmIR(baseSpec({ fps: '24' }));
  assert.equal(intStrPlan.output.fps, '24/1');
  assert.equal(intStrPlan.output.frames, 120);
  const ntsc = compileDirectorSpecToFilmIR(baseSpec({
    fps: '30000/1001', aspect_ratio: '9:16', appendix_anchors: undefined,
    shots: [
      { shot_id: 'N01', duration_sec: 1.001, render_tier: 'proxy_l1_animatic' },
      { shot_id: 'N02', duration_sec: 2.002, render_tier: 'webgpu_final' },
      { shot_id: 'N03', duration_sec: 1.001, render_tier: 'cycles_final' },
    ],
  }));
  assert.deepEqual(ntsc.output, { colorSpace: 'bt709', size: [1080, 1920], fps: '30000/1001', frames: 120 });
  assert.deepEqual(ntsc.shots.map(s => [s.id, s.in, s.out]), [['n01', 0, 30], ['n02', 30, 90], ['n03', 90, 120]]);
  const driftFree = compileDirectorSpecToFilmIR(baseSpec({
    fps: '24/1', appendix_anchors: undefined,
    shots: Array.from({ length: 100 }, (_, i) => ({ shot_id: `S${String(i + 1).padStart(3, '0')}`, duration_sec: 0.52, render_tier: 'proxy_l1_animatic' })),
  }));
  assert.equal(driftFree.output.frames, 1248);
  assert.equal(driftFree.shots.at(-1).out, 1248);
  // BE-PR300-P2-5：显式断言中间镜头精确边界与相邻连续性（每镜头 12.48 = 312/25 帧，击杀 M7 累积漂移/首尾兜底变异）
  assert.deepEqual([driftFree.shots[0].in, driftFree.shots[0].out], [0, 12]);
  assert.deepEqual([driftFree.shots[1].in, driftFree.shots[1].out], [12, 25]);
  assert.deepEqual([driftFree.shots[2].in, driftFree.shots[2].out], [25, 37]);
  assert.equal(driftFree.shots[24].out, 312);
  assert.equal(driftFree.shots[49].out, 624);
  for (let i = 0; i < driftFree.shots.length; i++) {
    const expectedIn = i === 0 ? 0 : driftFree.shots[i - 1].out;
    const expectedOut = Math.floor((2 * 312 * (i + 1) + 25) / 50);
    assert.equal(driftFree.shots[i].in, expectedIn, `shots[${i}].in 必须与上一镜头 out 连续`);
    assert.equal(driftFree.shots[i].out, expectedOut, `shots[${i}].out 必须匹配零漂移有理数边界`);
    const dur = driftFree.shots[i].out - driftFree.shots[i].in;
    assert.ok(dur === 12 || dur === 13, `shots[${i}] 帧长应为 12 或 13，实际 ${dur}`);
  }
});

verifiedTest('03. OTIO v0.18.1 侧车编译：视频轨帧区间、音频节拍/TTS 锚点与 source_range 同坐标系对齐及往返', () => {
  const spec = baseSpec();
  spec.shots[1].audio_beat_map = { beats: [{ at_sec: 0.5, kind: 'accent', intensity: 0.8 }] };
  spec.shots[2].audio_beat_map = { tts_anchors: [{ anchor_id: 'Line_03', at_sec: 0.25, text_token: 'Dawn arrives.' }] };
  const plan = compileDirectorSpecToFilmIR(spec);
  const otio = compileDirectorSpecToOtio(spec);
  assert.equal(otio.OTIO_SCHEMA, 'Timeline.1');
  assert.equal(otio.metadata[DIRECTOR_SPEC_EXTENSION_NS].otio_schema_version, OTIO_SCHEMA_VERSION);
  assert.equal(otio.metadata[DIRECTOR_SPEC_EXTENSION_NS].story_digest_sha256, STORY_DIGEST);
  assert.equal(otio.tracks.OTIO_SCHEMA, 'Stack.1');
  assert.equal(otio.tracks.children.length, 2);
  const [videoTrack, audioTrack] = otio.tracks.children;
  assert.equal(videoTrack.kind, 'Video');
  assert.deepEqual(videoTrack.children[0].markers.map(m => [m.name, m.marked_range.start_time.value]), [['s001:beat:0', 0], ['s001:tts:Line_01', 12], ['s001:beat:1', 30]]);
  assert.deepEqual(videoTrack.children[1].markers.map(m => [m.name, m.marked_range.start_time.value]), [['shot_b2:beat:0', 72]]);
  assert.deepEqual(videoTrack.children[2].markers.map(m => [m.name, m.marked_range.start_time.value]), [['s003_end:tts:Line_03', 102]]);
  assert.equal(audioTrack.kind, 'Audio');
  assert.deepEqual(audioTrack.children.map(c => [c.name, c.source_range.start_time.value, c.source_range.duration.value]), [['s001:audio', 0, 60], ['shot_b2:audio', 60, 36], ['s003_end:audio', 96, 24]]);
  assert.deepEqual(audioTrack.children[0].markers.map(m => [m.name, m.marked_range.start_time.value]), [['s001:beat:0', 0], ['s001:tts:Line_01', 12], ['s001:beat:1', 30]]);
  assert.deepEqual(audioTrack.children[1].markers.map(m => [m.name, m.marked_range.start_time.value]), [['shot_b2:beat:0', 72]]);
  assert.deepEqual(audioTrack.children[2].markers.map(m => [m.name, m.marked_range.start_time.value]), [['s003_end:tts:Line_03', 102]]);
  assert.deepEqual(audioTrack.markers.map(m => [m.name, m.marked_range.start_time.value]), [['s001:beat:0', 0], ['s001:tts:Line_01', 12], ['s001:beat:1', 30], ['shot_b2:beat:0', 72], ['s003_end:tts:Line_03', 102]]);
  for (const track of [videoTrack, audioTrack]) {
    for (const clip of track.children) {
      const start = clip.source_range.start_time.value, end = start + clip.source_range.duration.value;
      for (const m of clip.markers ?? []) {
        const at = m.marked_range.start_time.value;
        assert.ok(at >= start && at < end, `marker ${m.name} (${at}) must lie inside clip source_range [${start}, ${end})`);
      }
    }
  }
  assert.equal(audioTrack.children[0].markers[1].metadata[DIRECTOR_SPEC_EXTENSION_NS].text_token, 'Before dawn, the lantern wakes.');
  const back = otioToFilmIr(JSON.parse(JSON.stringify(otio)));
  assert.equal(back.output.fps, plan.output.fps);
  assert.equal(back.output.frames, plan.output.frames);
  assert.deepEqual(back.shots.map(s => [s.id, s.in, s.out, s.backend]), plan.shots.map(s => [s.id, s.in, s.out, s.backend]));
  assert.deepEqual(back.shots[0].extensions[DIRECTOR_SPEC_EXTENSION_NS].optics, spec.shots[0].optics);
});

verifiedTest('04. 键序无关的字节级确定性与零输入变异、深冻结', () => {
  const specA = baseSpec();
  const rev = obj => Object.fromEntries(Object.entries(obj).reverse());
  const specB = rev({ ...specA, shots: specA.shots.map(rev) });
  const snapBefore = JSON.stringify(specA);
  const valA = validateDirectorSpec(specA), valB = validateDirectorSpec(specB);
  assert.equal(JSON.stringify(valA), JSON.stringify(valB));
  assert.equal(JSON.stringify(compileDirectorSpecToOtio(specA)), JSON.stringify(compileDirectorSpecToOtio(specB)));
  const irA = compileDirectorSpecToFilmIR(specA);
  assert.equal(irA.lockHash, compileDirectorSpecToFilmIR(specB).lockHash);
  assert.equal(JSON.stringify(specA), snapBefore);
  assert.ok(Object.isFrozen(valA) && Object.isFrozen(valA.shots[0].optics));
  specA.shots[0].optics.focal_length_mm = 999;
  assert.equal(irA.shots[0].extensions[DIRECTOR_SPEC_EXTENSION_NS].optics.focal_length_mm, 35);
});

verifiedTest('05. story_digest_sha256 纯故事隔离语义：修改 5 组导演字段不破坏摘要校验，改故事必拒', () => {
  const spec1 = baseSpec(), spec2 = baseSpec();
  spec2.shots[0].optics.focal_length_mm = 85;
  spec2.shots[0].lighting_mood.contrast_curve = 'noir_steep';
  spec2.shots[0].audio_beat_map.bpm = 128;
  spec2.shots[0].spatial_constraints.subject_zone = 'right_third';
  spec2.shots[0].narrative_intent.tension = 0.95;
  const plan1 = compileDirectorSpecToFilmIR(spec1, { storyContent: STORY_TEXT });
  const plan2 = compileDirectorSpecToFilmIR(spec2, { storyContent: STORY_TEXT });
  assert.equal(plan1.extensions[DIRECTOR_SPEC_EXTENSION_NS].story_digest_sha256, STORY_DIGEST);
  assert.equal(plan2.extensions[DIRECTOR_SPEC_EXTENSION_NS].story_digest_sha256, STORY_DIGEST);
  assert.notEqual(plan1.lockHash, plan2.lockHash);
  expectCode(() => compileDirectorSpecToFilmIR(spec1, { storyContent: `${STORY_TEXT} extra` }), 'DIRECTORSPEC_STORY_DIGEST_MISMATCH', '/story_digest_sha256');
  // BE-PR300-P2-3：递归剥离顶层与任意深度嵌套的 5 组导演字段，改嵌套导演字段不改摘要、改故事语义字段必改摘要
  const pureStory = { title: 'Lantern Dawn', acts: [{ name: 'Act 1', scenes: [{ beat: 'river', summary: 'boat drifts before dawn' }] }] };
  const nestedDirectorA = {
    title: 'Lantern Dawn',
    optics: { focal_length_mm: 35 },
    acts: [{
      name: 'Act 1',
      lighting_mood: { color_temp_k: 4200, contrast_curve: 'ink_wash_matte' },
      scenes: [{
        beat: 'river',
        summary: 'boat drifts before dawn',
        optics: { focal_length_mm: 50, aperture_f: 2.0 },
        audio_beat_map: { bpm: 72 },
        spatial_constraints: { depth_layers: 3 },
        narrative_intent: { emotion: 'calm', tension: 0.2 },
      }],
    }],
  };
  const nestedDirectorB = {
    title: 'Lantern Dawn',
    optics: { focal_length_mm: 135 },
    acts: [{
      name: 'Act 1',
      lighting_mood: { color_temp_k: 8000, contrast_curve: 'noir_steep' },
      scenes: [{
        beat: 'river',
        summary: 'boat drifts before dawn',
        optics: { focal_length_mm: 18, aperture_f: 11 },
        audio_beat_map: { bpm: 180 },
        spatial_constraints: { depth_layers: 9 },
        narrative_intent: { emotion: 'dread', tension: 0.99 },
      }],
    }],
  };
  const changedStory = { title: 'Lantern Dawn', acts: [{ name: 'Act 1', scenes: [{ beat: 'river', summary: 'boat sinks at dusk' }] }] };
  const dPure = computeStoryDigest(pureStory);
  assert.equal(computeStoryDigest(nestedDirectorA), dPure, '嵌套导演字段剥离后摘要必须与纯故事一致');
  assert.equal(computeStoryDigest(nestedDirectorB), dPure, '修改任意嵌套导演字段不得改变 storyDigest');
  assert.notEqual(computeStoryDigest(changedStory), dPure, '修改嵌套故事语义字段必然改变 storyDigest');
  expectCode(() => computeStoryDigest({ optics: { focal_length_mm: 50 } }), 'DIRECTORSPEC_INVALID_STORY_CONTENT', '/storyContent');
  expectCode(() => computeStoryDigest({}), 'DIRECTORSPEC_INVALID_STORY_CONTENT', '/storyContent');
});

verifiedTest('06. hybrid_l1_ref 默认 Fail-Closed 抛出 DIRECTORSPEC_HYBRID_TIER_DISABLED', () => {
  const hybridSpec = baseSpec({ appendix_anchors: undefined, shots: [{ shot_id: 'H001', duration_sec: 2, render_tier: 'hybrid_l1_ref', ref_class: 'layout_guide' }] });
  expectCode(() => validateDirectorSpec(hybridSpec), 'DIRECTORSPEC_HYBRID_TIER_DISABLED', '/shots/0/render_tier');
  expectCode(() => compileDirectorSpecToFilmIR(hybridSpec), 'DIRECTORSPEC_HYBRID_TIER_DISABLED', '/shots/0/render_tier');
  expectCode(() => compileDirectorSpecToOtio(hybridSpec), 'DIRECTORSPEC_HYBRID_TIER_DISABLED', '/shots/0/render_tier');
});

verifiedTest('07. hybrid_l1_ref 仅在 allowHybridTier=true 且提供合法 refClass 时放行', () => {
  const noRef = baseSpec({ appendix_anchors: undefined, shots: [{ shot_id: 'H001', duration_sec: 2, render_tier: 'hybrid_l1_ref' }] });
  expectCode(() => compileDirectorSpecToFilmIR(noRef, { allowHybridTier: true }), 'DIRECTORSPEC_HYBRID_REF_CLASS_INVALID', '/shots/0/ref_class');
  expectCode(() => compileDirectorSpecToFilmIR(noRef, { allowHybridTier: true, refClass: 'unknown_ref' }), 'DIRECTORSPEC_HYBRID_REF_CLASS_INVALID', '/shots/0/ref_class');
  const withRef = baseSpec({ appendix_anchors: undefined, shots: [{ shot_id: 'H001', duration_sec: 2, render_tier: 'hybrid_l1_ref', ref_class: HYBRID_REF_CLASSES[0] }] });
  expectCode(() => compileDirectorSpecToFilmIR(withRef, { allowHybridTier: true, refClass: HYBRID_REF_CLASSES[1] }), 'DIRECTORSPEC_HYBRID_REF_CLASS_INVALID', '/shots/0/ref_class');
  const okPlan = compileDirectorSpecToFilmIR(withRef, { allowHybridTier: true });
  assert.equal(okPlan.shots[0].backend, 'beiming-webgpu');
  assert.equal(okPlan.shots[0].extensions[DIRECTOR_SPEC_EXTENSION_NS].ref_class, 'layout_guide');
});

verifiedTest('08. 永久禁止映射到全部冻结光追后端（beiming-pt / beiming-vork / beiming-core-pt / vork 等）', () => {
  // BE-PR300-P2-4：独立钉死全部 8 项冻结后端名单字面量，删改常量任意 1 项即红（击杀 M6）
  const EXPECTED_FROZEN_BACKENDS = ['beiming-pt', 'beiming-vork', 'beiming-core-pt', 'pathtrace', 'ext.pt', 'core', 'vork', 'ext.vork'];
  assert.equal(FROZEN_PATHTRACE_BACKENDS.length, 8);
  assert.deepEqual([...FROZEN_PATHTRACE_BACKENDS].sort(), [...EXPECTED_FROZEN_BACKENDS].sort());
  const spec = baseSpec({ appendix_anchors: undefined, shots: [{ shot_id: 'S001', duration_sec: 1, render_tier: 'webgpu_final' }] });
  const hybridSpec = baseSpec({ appendix_anchors: undefined, shots: [{ shot_id: 'H001', duration_sec: 1, render_tier: 'hybrid_l1_ref', ref_class: 'palette_ref' }] });
  for (const frozen of EXPECTED_FROZEN_BACKENDS) {
    expectCode(() => compileDirectorSpecToFilmIR(spec, { tierBackends: { webgpu_final: frozen } }), 'DIRECTORSPEC_FROZEN_BACKEND_FORBIDDEN', '/options/tierBackends');
    expectCode(() => compileDirectorSpecToFilmIR(hybridSpec, { allowHybridTier: true, hybridBackend: frozen }), 'DIRECTORSPEC_FROZEN_BACKEND_FORBIDDEN', '/options/hybridBackend');
    expectCode(() => createDirectorSpecBackendRegistry([{ id: frozen, deviceClass: 'gpu', async open() {} }]), 'DIRECTORSPEC_FROZEN_BACKEND_FORBIDDEN', '/extraBackends/0/id');
    expectCode(() => createDirectorSpecBackendRegistry([{ id: 'safe-alias', canonicalId: frozen, deviceClass: 'gpu', async open() {} }]), 'DIRECTORSPEC_FROZEN_BACKEND_FORBIDDEN', '/extraBackends/0/canonicalId');
    const sneaky = createRenderBackendRegistry({ builtins: false, backends: [{ id: 'safe-alias', canonicalId: frozen, deviceClass: 'gpu', async open() {} }] });
    expectCode(() => compileDirectorSpecToFilmIR(spec, { backends: sneaky, tierBackends: { webgpu_final: 'safe-alias' } }), 'DIRECTORSPEC_FROZEN_BACKEND_FORBIDDEN', '/shots/0/backend');
  }
  expectCode(() => createDirectorSpecBackendRegistry([{ id: 'my-backend ', deviceClass: 'gpu', async open() {} }]), 'DIRECTORSPEC_INVALID_BACKEND', '/extraBackends/0/id');
  expectCode(() => createDirectorSpecBackendRegistry([{ id: 'my-backend', canonicalId: ' beiming-webgpu', deviceClass: 'gpu', async open() {} }]), 'DIRECTORSPEC_INVALID_BACKEND', '/extraBackends/0/canonicalId');
});

verifiedTest('09. shot_id 大小写规范化碰撞与原型保留键拒单', () => {
  const collision = baseSpec({ appendix_anchors: undefined, shots: [{ shot_id: 'S001', duration_sec: 1, render_tier: 'proxy_l1_animatic' }, { shot_id: 's001', duration_sec: 1, render_tier: 'webgpu_final' }] });
  expectCode(() => compileDirectorSpecToFilmIR(collision), 'DIRECTORSPEC_SHOT_ID_COLLISION', '/shots/1/shot_id');
  const protoId = baseSpec({ appendix_anchors: undefined, shots: [{ shot_id: 'Constructor', duration_sec: 1, render_tier: 'proxy_l1_animatic' }] });
  expectCode(() => compileDirectorSpecToFilmIR(protoId), 'DIRECTORSPEC_INVALID_SHOT_ID', '/shots/0/shot_id');
});

verifiedTest('10. 未知字段全层级 additionalProperties:false 拒单（顶层/镜头/5 组扩展/附录）', () => {
  const mutate = fn => { const s = baseSpec(); fn(s); return s; };
  const cases = [
    baseSpec({ extra_top: 1 }), mutate(s => { s.shots[0].extra = 1; }), mutate(s => { s.shots[0].optics.extra = 1; }),
    mutate(s => { s.shots[0].lighting_mood.extra = 1; }), mutate(s => { s.shots[0].audio_beat_map.extra = 1; }),
    mutate(s => { s.shots[0].spatial_constraints.extra = 1; }), mutate(s => { s.shots[0].narrative_intent.extra = 1; }),
    mutate(s => { s.appendix_anchors[0].extra = 1; }),
  ];
  for (const bad of cases) expectCode(() => validateDirectorSpec(bad), 'DIRECTORSPEC_SCHEMA_INVALID');
});

verifiedTest('11. lighting_mood.contrast_curve 收敛受控预设 ID（拒绝自由曲线与未知预设）', () => {
  assert.ok(CONTRAST_CURVE_PRESETS.length >= 6);
  for (const badCurve of ['custom_bezier_01', [0, 0.5, 1], { points: [[0, 0], [1, 1]] }, 1.2]) {
    const spec = baseSpec();
    spec.shots[0].lighting_mood.contrast_curve = badCurve;
    expectCode(() => validateDirectorSpec(spec), 'DIRECTORSPEC_SCHEMA_INVALID', '/shots/0/lighting_mood/contrast_curve');
  }
});

verifiedTest('12. 非法 FPS（含超长有理数防 DoS）与非正/极短时长 Fail-Closed 拒单', (t) => {
  for (const badFps of [23.976, '23.976', 0, -24, '0/1', '24/0', 'abc']) expectCode(() => compileDirectorSpecToFilmIR(baseSpec({ fps: badFps })), 'DIRECTORSPEC_SCHEMA_INVALID', '/fps');
  expectCode(() => compileDirectorSpecToFilmIR(baseSpec({ fps: '99999999999999999999999/1' })), 'DIRECTORSPEC_INVALID_FPS', '/fps');
  const hugeRational = `${'9'.repeat(10000)}/${'7'.repeat(10000)}`;
  const t0 = performance.now();
  assert.throws(() => compileDirectorSpecToFilmIR(baseSpec({ fps: hugeRational })), (err) => {
    assert.ok(err instanceof CoreError);
    assert.equal(err.code, 'DIRECTORSPEC_INVALID_FPS');
    assert.equal(err.path, '/fps');
    assert.equal(err.received, `len=${hugeRational.length}`);
    return true;
  });
  t.diagnostic(`hugeRational(len=${hugeRational.length}) rejected in ${(performance.now() - t0).toFixed(3)}ms`);
  const rawCheck = new SchemaRegistry().compile(DIRECTOR_SPEC_SCHEMA);
  assert.equal(rawCheck(baseSpec({ fps: '9'.repeat(41) })), false);
  assert.equal(rawCheck(baseSpec({ fps: `${'9'.repeat(21)}/${'7'.repeat(20)}` })), false);
  for (const badDur of [0, -1.5, '2']) expectCode(() => compileDirectorSpecToFilmIR(baseSpec({ appendix_anchors: undefined, shots: [{ shot_id: 'S001', duration_sec: badDur, render_tier: 'proxy_l1_animatic' }] })), 'DIRECTORSPEC_SCHEMA_INVALID', '/shots/0/duration_sec');
  expectCode(() => compileDirectorSpecToFilmIR(baseSpec({ appendix_anchors: undefined, shots: [{ shot_id: 'S001', duration_sec: 0.001, render_tier: 'proxy_l1_animatic' }] })), 'DIRECTORSPEC_SHOT_DURATION_TOO_SHORT', '/shots/0/duration_sec');
});

verifiedTest('13. 音频节拍/TTS 锚点越界、重复与悬空锚点引用 Fail-Closed 拒单', () => {
  const beatOver = baseSpec(); beatOver.shots[0].audio_beat_map.beats.push({ at_sec: 3.0, kind: 'hit' });
  expectCode(() => compileDirectorSpecToFilmIR(beatOver), 'DIRECTORSPEC_BEAT_OUT_OF_RANGE', '/shots/0/audio_beat_map/beats');
  const ttsOver = baseSpec(); ttsOver.shots[0].audio_beat_map.tts_anchors.push({ anchor_id: 'Line_02', at_sec: 2.6, text_token: 'Late line' });
  expectCode(() => compileDirectorSpecToFilmIR(ttsOver), 'DIRECTORSPEC_TTS_OUT_OF_RANGE', '/shots/0/audio_beat_map/tts_anchors');
  const badRef = baseSpec(); badRef.shots[0].spatial_constraints.anchor_refs = ['Missing_Anchor'];
  expectCode(() => compileDirectorSpecToFilmIR(badRef), 'DIRECTORSPEC_UNKNOWN_ANCHOR_REF', '/shots/0/spatial_constraints/anchor_refs/0');
  const emptyAnchors = baseSpec({ appendix_anchors: [] });
  expectCode(() => compileDirectorSpecToFilmIR(emptyAnchors), 'DIRECTORSPEC_UNKNOWN_ANCHOR_REF', '/shots/0/spatial_constraints/anchor_refs/0');
  const omittedAnchors = baseSpec({ appendix_anchors: undefined });
  expectCode(() => compileDirectorSpecToFilmIR(omittedAnchors), 'DIRECTORSPEC_UNKNOWN_ANCHOR_REF', '/shots/0/spatial_constraints/anchor_refs/0');
});

verifiedTest('14. 原型污染防御（__proto__ / constructor / prototype 键在 spec 与 options 中一律拒单）', () => {
  const pollutedSpec = JSON.parse(JSON.stringify(baseSpec()).replace('{', '{"__proto__":{"polluted":true},'));
  assert.throws(() => validateDirectorSpec(pollutedSpec), CoreError);
  expectCode(() => compileDirectorSpecToFilmIR(baseSpec(), JSON.parse('{"__proto__":{"polluted":true}}')), 'DIRECTORSPEC_INVALID_OPTIONS', '/options');
  expectCode(() => compileDirectorSpecToFilmIR(baseSpec(), null), 'DIRECTORSPEC_INVALID_OPTIONS', '/options');
});

verifiedTest('15. 自定义 aspect_ratio 偶数分辨率解析（含任意小数比）与非法宽高比拒单', () => {
  const plan = compileDirectorSpecToFilmIR(baseSpec({ aspect_ratio: '2.39:1', appendix_anchors: undefined, shots: [{ shot_id: 'W01', duration_sec: 1, render_tier: 'webgpu_final' }] }));
  assert.deepEqual(plan.output.size, [2580, 1080]);
  const decPlan = compileDirectorSpecToFilmIR(baseSpec({ aspect_ratio: '1.333:1', appendix_anchors: undefined, shots: [{ shot_id: 'W02', duration_sec: 1, render_tier: 'webgpu_final' }] }));
  assert.deepEqual(decPlan.output.size, [1440, 1080]);
  expectCode(() => validateDirectorSpec(baseSpec({ aspect_ratio: '0:9' })), 'DIRECTORSPEC_SCHEMA_INVALID', '/aspect_ratio');
  expectCode(() => validateDirectorSpec(baseSpec({ aspect_ratio: '16:9:1' })), 'DIRECTORSPEC_SCHEMA_INVALID', '/aspect_ratio');
});

verifiedTest('16. Schema 全部 pattern 走线性路由（零 100ms VM 回退）且通过 import.meta.url 跨平台加载', () => {
  const patterns = [];
  (function walk(node) {
    if (Array.isArray(node)) { node.forEach(walk); return; }
    if (!node || typeof node !== 'object') return;
    if (typeof node.pattern === 'string') patterns.push(node.pattern);
    for (const v of Object.values(node)) walk(v);
  })(DIRECTOR_SPEC_SCHEMA);
  assert.ok(patterns.length >= 4);
  for (const p of patterns) assert.equal(patternRoute(p), 'linear', `pattern must be linear: ${p}`);
  assert.equal(DIRECTOR_SPEC_SCHEMA.$id, 'https://beiming.engine/schemas/director-spec.v2.schema.json');
});

verifiedTest('17. core/kernel/index.mjs 桶导出完整可用且 RENDER_TIER_BACKENDS 映射准确', () => {
  assert.equal(kernelBarrel.DIRECTOR_SPEC_VERSION, DIRECTOR_SPEC_VERSION);
  assert.equal(kernelBarrel.compileDirectorSpecToFilmIR, compileDirectorSpecToFilmIR);
  assert.equal(kernelBarrel.compileDirectorSpecToOtio, compileDirectorSpecToOtio);
  assert.equal(kernelBarrel.validateDirectorSpec, validateDirectorSpec);
  assert.deepEqual(RENDER_TIER_BACKENDS, { proxy_l1_animatic: 'page', webgpu_final: 'beiming-webgpu', cycles_final: 'ext.blender' });
});

verifiedTest('18. MIT Clean-Room 洁净度门禁：Schema 与编译器源码含 MIT SPDX 双行头且零商业/私仓/租户泄漏', () => {
  const schemaRaw = readFileSync(fileURLToPath(new URL('./director-spec.schema.json', import.meta.url)), 'utf8');
  const codeRaw = readFileSync(fileURLToPath(new URL('./director-spec.mjs', import.meta.url)), 'utf8');
  const [line1, line2] = codeRaw.split(/\r?\n/);
  assert.equal(line1, `// ${'SPDX-License-'}Identifier: MIT`);
  assert.equal(line2, `// ${'SPDX-FileCopyright'}Text: 2026 北冥引擎 Beiming Engine`);
  const banned = new RegExp(`\\b(?:${['commer' + 'cial', 'tenant_id', 'tenantId', 'api_key', 'secret_key'].join('|')})\\b`, 'i');
  assert.equal(banned.test(schemaRaw), false, 'Schema 不得含商业/租户/密钥标识');
  assert.equal(banned.test(codeRaw), false, '编译器源码不得含商业/租户/密钥标识');
});

verifiedTest('19. BE-PR300-P2-1：DIRECTORSPEC_* 纳入 errors.mjs 规范映射族，不降级为 INTERNAL_BUG (HTTP 500)', () => {
  const sampleCodes = [
    'DIRECTORSPEC_SCHEMA_INVALID',
    'DIRECTORSPEC_HYBRID_TIER_DISABLED',
    'DIRECTORSPEC_FROZEN_BACKEND_FORBIDDEN',
    'DIRECTORSPEC_INVALID_MODULE',
    'DIRECTORSPEC_STORY_DIGEST_MISMATCH',
  ];
  for (const code of sampleCodes) {
    const mapped = mapCanonicalErrorCode(code);
    assert.deepEqual(mapped, { code, httpStatus: 400, exitCode: 2, legacyCode: 'contract.bad-value' });
    const direct = new CoreError({ code, path: '/shots/0', received: 'bad', expected: 'valid' });
    assert.equal(direct.code, code);
    assert.equal(direct.httpStatus, 400);
    assert.equal(direct.exitCode, 2);
    assert.equal(direct.legacyCode, 'contract.bad-value');
    const roundtripped = new CoreError(direct.toJSON());
    assert.equal(roundtripped.code, code);
    assert.equal(roundtripped.httpStatus, 400);
    const envelope = formatErrorEnvelope('run-ds', [direct.toJSON()]);
    assert.equal(envelope.errors[0].code, code);
    assert.equal(envelope.errors[0].legacyCode, 'contract.bad-value');
  }
  // 真实抛出路径端到端核验：经 toJSON() 重建 CoreError 仍保留原码与 HTTP 400
  const hybridSpec = baseSpec({ appendix_anchors: undefined, shots: [{ shot_id: 'H001', duration_sec: 1, render_tier: 'hybrid_l1_ref', ref_class: 'layout_guide' }] });
  let thrown;
  try { validateDirectorSpec(hybridSpec); } catch (e) { thrown = e; }
  assert.ok(thrown instanceof CoreError);
  assert.equal(thrown.code, 'DIRECTORSPEC_HYBRID_TIER_DISABLED');
  assert.equal(thrown.httpStatus, 400);
  const rebuilt = new CoreError(thrown.toJSON());
  assert.equal(rebuilt.code, 'DIRECTORSPEC_HYBRID_TIER_DISABLED');
  assert.equal(rebuilt.httpStatus, 400);
  // 负例：通配字面量、空后缀、非法小写或未登记前缀仍归 INTERNAL_BUG (HTTP 500)
  for (const badCode of ['DIRECTORSPEC_*', 'DIRECTORSPEC_', 'DIRECTORSPEC_lower', 'UNREGISTERED_CODE']) {
    const fallback = mapCanonicalErrorCode(badCode);
    assert.equal(fallback.code, 'INTERNAL_BUG');
    assert.equal(fallback.httpStatus, 500);
  }
});

verifiedTest('20. BE-PR300-P2-2：shot.module 入口与 Schema 拦截目录穿越、跨平台绝对路径、UNC 与 NUL 字节', () => {
  const rawCheck = new SchemaRegistry().compile(DIRECTOR_SPEC_SCHEMA);
  const specWithModule = (mod) => baseSpec({
    appendix_anchors: undefined,
    shots: [{ shot_id: 'S001', duration_sec: 1, render_tier: 'webgpu_final', module: mod }],
  });
  // 正例：合法 POSIX 相对路径放行
  for (const okMod of ['shots/custom_finale.mjs', './shots/s01.mjs', 'intro.mjs', 'shots/..v2.mjs', 'shots/.hidden/s01.mjs']) {
    assert.equal(rawCheck(specWithModule(okMod)), true, `Schema 应放行合法路径：${okMod}`);
    const plan = compileDirectorSpecToFilmIR(specWithModule(okMod));
    assert.equal(plan.shots[0].module, okMod);
  }
  // 负例 A：Schema 与入口双重拦截目录穿越、POSIX/Windows 绝对路径、盘符、UNC、反斜杠与 NUL 字节
  const schemaRejected = [
    '..',
    '../escape.mjs',
    'shots/../escape.mjs',
    'shots/..',
    '/etc/passwd',
    '//server/share/shot.mjs',
    'C:/Windows/win.ini',
    'C:\\Windows\\win.ini',
    'c:relative.mjs',
    '\\\\server\\share\\shot.mjs',
    `\\\\?\\${'C:'}\\shot.mjs`,
    'shots\\..\\escape.mjs',
    'shots/a\0b.mjs',
    '\0',
  ];
  for (const badMod of schemaRejected) {
    assert.equal(rawCheck(specWithModule(badMod)), false, `Schema 必须拦截危险路径：${JSON.stringify(badMod)}`);
    expectCode(() => validateDirectorSpec(specWithModule(badMod)), 'DIRECTORSPEC_SCHEMA_INVALID', '/shots/0/module');
    expectCode(() => compileDirectorSpecToFilmIR(specWithModule(badMod)), 'DIRECTORSPEC_SCHEMA_INVALID', '/shots/0/module');
  }
  // 负例 B：首尾空白包裹穿越/绝对路径、空段、纯点目录由入口 assertSafeShotModule 兜底拦截
  for (const entryRejected of ['  ../escape.mjs', '  /etc/passwd', 'shots/.. ', 'shots//a.mjs', 'shots/', '.', './']) {
    expectCode(() => validateDirectorSpec(specWithModule(entryRejected)), 'DIRECTORSPEC_INVALID_MODULE', '/shots/0/module');
    expectCode(() => compileDirectorSpecToFilmIR(specWithModule(entryRejected)), 'DIRECTORSPEC_INVALID_MODULE', '/shots/0/module');
  }
});

test(`验证样本分母守卫：director_spec_cases_verified >= 15（精确等于 ${EXPECTED_CASES}）`, () => {
  console.log(`director_spec_cases_verified=${directorSpecCasesVerified}`);
  assert.ok(directorSpecCasesVerified >= 15, `director_spec_cases_verified=${directorSpecCasesVerified} 必须 >= 15`);
  assert.equal(directorSpecCasesVerified, EXPECTED_CASES);
});
