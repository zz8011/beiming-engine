// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DIRECTOR_SPEC_EXTENSION_NS,
  DIRECTOR_SPEC_VERSION,
  compileDirectorSpecToFilmIR,
  compileDirectorSpecToOtio,
  computeStoryDigest,
  createDirectorSpecBackendRegistry,
  validateDirectorSpec,
} from './director-spec.mjs';
import { CoreError } from './errors.mjs';
import { MINIMAL_FILM_IR_EXAMPLE, compileFilmIR, isSafeRelativeModulePath } from './film-ir.mjs';
import { BEIMING_OTIO_NS, diffOtioTimeline, filmIrToOtio, otioToFilmIr } from './otio-spine.mjs';

const STORY = 'A bronze pendulum swings behind translucent shoji panels at dusk.';
const VALID_CUT = Object.freeze({
  sourceStart: 120,
  sourceTotal: 480,
  grainStart: 48,
  sharedClockId: 'clk_main',
  cutMode: 'portal-occlusion',
  note: 'hold pendulum phase across occlusion',
});
const VALID_LOOK = Object.freeze({
  layers: [{ module: 'layers/ink_pass.mjs', params: { weight: 0.6 }, opacity: 0.85, blendMode: 'multiply' }],
  grade: { pre: { exposure: 0.1, lut: 'luts/pre.cube' }, look: { contrastCurve: 'ink_wash_matte' }, post: { saturation: 0.92 } },
  raw: false,
});

const GATE0 = {
  scenario: 'product_process',
  audience: 'industrial design engineers',
  passCriteria: 'read pendulum phase continuity within 3 seconds',
  hardEvidence: 'frame-locked phase marker across cut boundary',
  forbiddenZones: 'no synthetic blur dissolves',
  nameSwapTest: 'swap brand logo and timing geometry stays identifiable',
  memoryAnchor: 'bronze shadow sweeping across shoji lattice',
};
const CARDS = [
  { id: 'card_a', angleTitle: 'Phase Lock', coreSellingPoint: 'continuous motion across hard occlusion cut', tone: 'measured technical', redLine: 'no uncalibrated speed ramps' },
  { id: 'card_b', angleTitle: 'Grain Continuity', coreSellingPoint: 'deterministic grain offset aligned to shared clock', tone: 'quiet tactile', redLine: 'no random seed jitter' },
  { id: 'card_c', angleTitle: 'Ink Contour', coreSellingPoint: 'multi-layer look pass without blowing highlights', tone: 'crisp documentary', redLine: 'no neon rim accents' },
];
const FRAMES = Array.from({ length: 8 }, (_, i) => ({
  id: `anchor_${i + 1}`,
  uri: `anchors/frame_${i + 1}.png`,
  role: i === 0 ? 'hero' : 'coverage',
  sha256: `${i}`.repeat(64),
  caption: `Shoji key frame ${i + 1} at 4200K side key`,
  shotIds: ['S001'],
  palette: ['#1B2230'],
}));

let posSamples = 0;
let negSamples = 0;

function baseSpec(over = {}) {
  return {
    schema_version: DIRECTOR_SPEC_VERSION,
    project_title: 'Pendulum Dual Clock Study',
    aspect_ratio: '16:9',
    fps: 24,
    story_digest_sha256: computeStoryDigest(STORY),
    shots: [{ shot_id: 'S001', duration_sec: 2, render_tier: 'webgpu_final' }],
    ...over,
  };
}

function specWithExt(ext) {
  return baseSpec({
    shots: [{ shot_id: 'S001', duration_sec: 2, render_tier: 'webgpu_final', extensions: ext }],
  });
}

function baseFilmIr(over = {}) {
  return {
    irVersion: '1.0',
    seed: 0,
    output: { size: [1920, 1080], fps: '24/1', frames: 48 },
    shots: [{ id: 'S001', in: 0, out: 48, backend: 'webgpu', module: 'shots/s001.mjs', colorRef: 'linear' }],
    ...over,
  };
}

function assertFail(fn, expectedCode, expectedPathPrefix) {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof CoreError, `expected CoreError, got ${err}`);
    if (expectedCode) assert.equal(err.code, expectedCode, `expected ${expectedCode}, got ${err.code}: ${err.message}`);
    if (expectedPathPrefix) assert.ok(err.path.startsWith(expectedPathPrefix), `expected path ${expectedPathPrefix}*, got ${err.path}`);
    return true;
  });
  negSamples += 1;
}

test('PR-E1 正向回归：无扩展旧 irVersion 1.0 Spec 与 DirectorSpec lockHash 逐比特零漂移 (pos >= 3)', () => {
  // 1) FilmIR 最小示例黄金哈希
  const p1 = compileFilmIR(MINIMAL_FILM_IR_EXAMPLE);
  assert.equal(p1.irVersion, '1.0');
  assert.equal(p1.lockHash, 'sha256:daa5377a2afa052185a148c0e5bb9a5fa0a221f725a29e924cabfe8c48c31ed5');
  assert.equal(Object.hasOwn(p1.shots[0], 'extensions'), false);
  posSamples += 1;

  // 2) FilmIR 多镜黄金哈希
  const p2 = compileFilmIR({
    irVersion: '1.0',
    seed: 0,
    output: { size: [1920, 1080], fps: '24/1', frames: 48 },
    shots: [
      { id: 's0', in: 0, out: 24, backend: 'webgpu', module: 'a.mjs', colorRef: 'linear' },
      { id: 's1', in: 24, out: 48, backend: 'page', module: 'b.mjs', colorRef: 'srgb' },
    ],
  });
  assert.equal(p2.lockHash, 'sha256:c376497f637213c8eb435758b228d1a6a675205db5f8774b18fbd9387339558f');
  posSamples += 1;

  // 3) 无扩展 DirectorSpec v2 编译后不注入空 beiming.cut / beiming.look 键，lockHash 与纯手工 FilmIR 逐比特一致
  const legacySpec = baseSpec();
  const dsPlan = compileDirectorSpecToFilmIR(legacySpec);
  assert.equal(dsPlan.irVersion, '1.0');
  assert.deepEqual(Object.keys(dsPlan.shots[0].extensions), [DIRECTOR_SPEC_EXTENSION_NS]);
  assert.equal(Object.hasOwn(dsPlan.shots[0].extensions, 'beiming.cut'), false);
  assert.equal(Object.hasOwn(dsPlan.shots[0].extensions, 'beiming.look'), false);
  const manualLegacy = compileFilmIR({
    irVersion: '1.0',
    id: dsPlan.id,
    seed: dsPlan.seed,
    output: { size: [...dsPlan.output.size], fps: dsPlan.output.fps, frames: dsPlan.output.frames },
    shots: [{
      id: dsPlan.shots[0].id,
      in: dsPlan.shots[0].in,
      out: dsPlan.shots[0].out,
      backend: dsPlan.shots[0].backend,
      module: dsPlan.shots[0].module,
      colorRef: dsPlan.shots[0].colorRef,
      extensions: { [DIRECTOR_SPEC_EXTENSION_NS]: dsPlan.shots[0].extensions[DIRECTOR_SPEC_EXTENSION_NS] },
    }],
    extensions: dsPlan.extensions,
  }, { backends: createDirectorSpecBackendRegistry() });
  assert.equal(dsPlan.lockHash, manualLegacy.lockHash);
  posSamples += 1;
});

test('PR-E1 端到端透传与 lockHash 敏感性：beiming.cut / beiming.look 透传至 FilmIR 且任一字段改动必改 lockHash', () => {
  const fullSpec = specWithExt({ 'beiming.cut': VALID_CUT, 'beiming.look': VALID_LOOK });
  const basePlan = compileDirectorSpecToFilmIR(fullSpec);
  assert.deepEqual(basePlan.shots[0].extensions['beiming.cut'], VALID_CUT);
  assert.deepEqual(basePlan.shots[0].extensions['beiming.look'], VALID_LOOK);
  assert.equal(basePlan.shots[0].extensions['beiming.cut'].grainStart, 48);
  posSamples += 1;

  // 改动 beiming.cut 的每个字段都必须改变 lockHash
  const cutMutations = [
    { ...VALID_CUT, sourceStart: 121 },
    { ...VALID_CUT, sourceTotal: 481 },
    { ...VALID_CUT, grainStart: 49 },
    { ...VALID_CUT, sharedClockId: 'clk_alt' },
    { ...VALID_CUT, cutMode: 'hard' },
    { ...VALID_CUT, note: 'changed cut note' },
  ];
  for (const mutatedCut of cutMutations) {
    const plan = compileDirectorSpecToFilmIR(specWithExt({ 'beiming.cut': mutatedCut, 'beiming.look': VALID_LOOK }));
    assert.notEqual(plan.lockHash, basePlan.lockHash, `beiming.cut 变更必须改变 lockHash: ${JSON.stringify(mutatedCut)}`);
  }

  // 改动 beiming.look 的每个字段都必须改变 lockHash
  const lookMutations = [
    { ...VALID_LOOK, layers: [{ ...VALID_LOOK.layers[0], module: 'layers/other.mjs' }] },
    { ...VALID_LOOK, layers: [{ ...VALID_LOOK.layers[0], opacity: 0.5 }] },
    { ...VALID_LOOK, layers: [{ ...VALID_LOOK.layers[0], blendMode: 'screen' }] },
    { ...VALID_LOOK, layers: [{ ...VALID_LOOK.layers[0], params: { weight: 0.9 } }] },
    { ...VALID_LOOK, grade: { lift: [0, 0, 0], gamma: [1, 1, 1], gain: [1.1, 1, 1] } },
    { ...VALID_LOOK, raw: true },
  ];
  for (const mutatedLook of lookMutations) {
    const plan = compileDirectorSpecToFilmIR(specWithExt({ 'beiming.cut': VALID_CUT, 'beiming.look': mutatedLook }));
    assert.notEqual(plan.lockHash, basePlan.lockHash, `beiming.look 变更必须改变 lockHash: ${JSON.stringify(mutatedLook)}`);
  }

  // 对比无扩展版本与仅单扩展版本：三者 lockHash 两两互异
  const noExtHash = compileDirectorSpecToFilmIR(baseSpec()).lockHash;
  const cutOnlyHash = compileDirectorSpecToFilmIR(specWithExt({ 'beiming.cut': VALID_CUT })).lockHash;
  const lookOnlyHash = compileDirectorSpecToFilmIR(specWithExt({ 'beiming.look': VALID_LOOK })).lockHash;
  assert.equal(new Set([noExtHash, cutOnlyHash, lookOnlyHash, basePlan.lockHash]).size, 4);
  posSamples += 1;
});

test('PR-E1 OTIO source_range 往返对齐：beiming.cut 的 sourceStart/sourceTotal 正确写入、回读并支持叶子级增量 diff', () => {
  const dualShotSpec = baseSpec({
    shots: [
      {
        shot_id: 'S001',
        duration_sec: 2,
        render_tier: 'webgpu_final',
        extensions: {
          'beiming.cut': VALID_CUT,
          'beiming.look': VALID_LOOK,
        },
      },
      {
        shot_id: 'S002',
        duration_sec: 1,
        render_tier: 'webgpu_final',
        extensions: {
          'beiming.cut': { sourceStart: 168, sourceTotal: 480, grainStart: 96, sharedClockId: 'clk_main', cutMode: 'hard' },
        },
      },
    ],
  });

  const plan = compileDirectorSpecToFilmIR(dualShotSpec);
  const otio = compileDirectorSpecToOtio(dualShotSpec);
  const clips = otio.tracks.children[0].children;
  assert.equal(clips.length, 2);

  // Clip 0: source_range = [120, +48), available_range = [0, +480)
  assert.equal(clips[0].source_range.start_time.value, 120);
  assert.equal(clips[0].source_range.duration.value, 48);
  assert.equal(clips[0].media_reference.available_range.start_time.value, 0);
  assert.equal(clips[0].media_reference.available_range.duration.value, 480);
  assert.deepEqual(clips[0].metadata[BEIMING_OTIO_NS].extensions['beiming.cut'], VALID_CUT);
  assert.deepEqual(clips[0].metadata[BEIMING_OTIO_NS].extensions['beiming.look'], VALID_LOOK);

  // Clip 1: source_range = [168, +24), available_range = [0, +480)
  assert.equal(clips[1].source_range.start_time.value, 168);
  assert.equal(clips[1].source_range.duration.value, 24);
  assert.equal(clips[1].media_reference.available_range.duration.value, 480);

  // OTIO -> FilmIR 往返：render timeline in/out 与 beiming.cut/beiming.look 100% 还原
  const roundTripped = otioToFilmIr(otio);
  assert.deepEqual(roundTripped.shots.map(s => [s.id, s.in, s.out]), [['S001', 0, 48], ['S002', 48, 72]]);
  assert.deepEqual(roundTripped.shots[0].extensions['beiming.cut'], VALID_CUT);
  assert.deepEqual(roundTripped.shots[0].extensions['beiming.look'], VALID_LOOK);
  assert.deepEqual(roundTripped.shots[1].extensions['beiming.cut'], plan.shots[1].extensions['beiming.cut']);

  // 往返后重编 FilmIR 的 lockHash 与原计划完全一致
  const recompiled = compileFilmIR({
    irVersion: '1.0',
    id: plan.id,
    seed: plan.seed,
    output: { size: [...roundTripped.output.size], fps: roundTripped.output.fps, frames: roundTripped.output.frames },
    shots: roundTripped.shots,
    extensions: plan.extensions,
  }, { backends: createDirectorSpecBackendRegistry() });
  assert.equal(recompiled.lockHash, plan.lockHash);

  // 叶子级 diff：仅修改 S002 的 sourceStart 时只标脏 S002
  const editedSpec = structuredClone(dualShotSpec);
  editedSpec.shots[1].extensions['beiming.cut'].sourceStart = 172;
  const diff = diffOtioTimeline(otio, compileDirectorSpecToOtio(editedSpec));
  assert.equal(diff.globalChanged, false);
  assert.deepEqual(diff.dirty, ['S002']);
  posSamples += 1;
});

test('PR-E1 L2 必红负测：非法扩展、sourceStart>=sourceTotal、重叠镜头、BE-PR399-P2-2/P2-3 全链路 fail-closed (neg >= 15)', () => {
  // 1) sourceStart >= sourceTotal（DirectorSpec + FilmIR + OTIO 三通道必红）
  assertFail(() => validateDirectorSpec(specWithExt({ 'beiming.cut': { ...VALID_CUT, sourceStart: 480, sourceTotal: 480 } })), 'DIRECTORSPEC_INVALID_CUT_RANGE', '/shots/0/extensions/beiming.cut/sourceStart');
  assertFail(() => compileDirectorSpecToFilmIR(specWithExt({ 'beiming.cut': { ...VALID_CUT, sourceStart: 500, sourceTotal: 480 } })), 'DIRECTORSPEC_INVALID_CUT_RANGE', '/shots/0/extensions/beiming.cut/sourceStart');
  assertFail(() => compileFilmIR(baseFilmIr({ shots: [{ id: 'S001', in: 0, out: 48, backend: 'webgpu', module: 'a.mjs', colorRef: 'linear', extensions: { 'beiming.cut': { ...VALID_CUT, sourceStart: 480, sourceTotal: 480 } } }] })), 'INVALID_VALUE', '/shots/0/extensions/beiming.cut/sourceStart');
  assertFail(() => filmIrToOtio(baseFilmIr({ shots: [{ id: 'S001', in: 0, out: 48, backend: 'webgpu', module: 'a.mjs', colorRef: 'linear', extensions: { 'beiming.cut': { ...VALID_CUT, sourceStart: 481, sourceTotal: 480 } } }] })), 'INVALID_OTIO_SPINE_RANGE', '/shots/0/extensions/beiming.cut/sourceStart');

  // 2) 非法 cutMode（DirectorSpec + FilmIR）
  assertFail(() => validateDirectorSpec(specWithExt({ 'beiming.cut': { ...VALID_CUT, cutMode: 'dissolve' } })), 'DIRECTORSPEC_SCHEMA_INVALID', '/shots/0/extensions/beiming.cut/cutMode');
  assertFail(() => compileFilmIR(baseFilmIr({ shots: [{ id: 'S001', in: 0, out: 48, backend: 'webgpu', module: 'a.mjs', colorRef: 'linear', extensions: { 'beiming.cut': { ...VALID_CUT, cutMode: 'dissolve' } } }] })), 'INVALID_VALUE', '/shots/0/extensions/beiming.cut/cutMode');

  // 3) unsafeKey(sharedClockId)（constructor / prototype / Constructor）
  for (const badClock of ['constructor', 'prototype', 'Constructor']) {
    assertFail(() => validateDirectorSpec(specWithExt({ 'beiming.cut': { ...VALID_CUT, sharedClockId: badClock } })), 'DIRECTORSPEC_INVALID_CLOCK_ID', '/shots/0/extensions/beiming.cut/sharedClockId');
    assertFail(() => compileFilmIR(baseFilmIr({ shots: [{ id: 'S001', in: 0, out: 48, backend: 'webgpu', module: 'a.mjs', colorRef: 'linear', extensions: { 'beiming.cut': { ...VALID_CUT, sharedClockId: badClock } } }] })), 'INVALID_VALUE', '/shots/0/extensions/beiming.cut/sharedClockId');
  }

  // 4) 非法 layers[].module 与 lut 路径穿越/空段/空白/Windows 反斜杠
  for (const badMod of ['../escape.mjs', 'layers//a.mjs', 'layers/a\nb.mjs', 'layers/a b.mjs', 'layers\\a.mjs', `${'C:'}/win/a.mjs`]) {
    assert.equal(isSafeRelativeModulePath(badMod), false);
    assertFail(() => validateDirectorSpec(specWithExt({ 'beiming.look': { layers: [{ module: badMod }] } })), 'DIRECTORSPEC_SCHEMA_INVALID', '/shots/0/extensions/beiming.look/layers/0/module');
    assertFail(() => compileFilmIR(baseFilmIr({ shots: [{ id: 'S001', in: 0, out: 48, backend: 'webgpu', module: 'a.mjs', colorRef: 'linear', extensions: { 'beiming.look': { layers: [{ module: badMod }] } } }] })), 'INVALID_VALUE', '/shots/0/extensions/beiming.look/layers/0/module');
  }
  assertFail(() => compileFilmIR(baseFilmIr({ shots: [{ id: 'S001', in: 0, out: 48, backend: 'webgpu', module: 'a.mjs', colorRef: 'linear', extensions: { 'beiming.look': { layers: [{ module: 'layers/ok.mjs' }], grade: { pre: { lut: '../evil.cube' } } } } }] })), 'INVALID_VALUE', '/shots/0/extensions/beiming.look/grade/pre/lut');

  // 5) 未知扩展槽键与 BE-PR399-P2-3（beiming.look additionalProperties + directionCards constructor/prototype）
  assertFail(() => validateDirectorSpec(specWithExt({ 'beiming.unknown': {} })), 'DIRECTORSPEC_SCHEMA_INVALID', '/shots/0/extensions');
  assertFail(() => validateDirectorSpec(specWithExt({ 'beiming.look': { ...VALID_LOOK, extraLookField: 1 } })), 'DIRECTORSPEC_SCHEMA_INVALID', '/shots/0/extensions/beiming.look');
  assertFail(() => validateDirectorSpec(specWithExt({ 'beiming.look': { layers: [{ module: 'layers/ok.mjs', extraLayerField: true }] } })), 'DIRECTORSPEC_SCHEMA_INVALID', '/shots/0/extensions/beiming.look/layers/0');
  assertFail(() => compileFilmIR(baseFilmIr({ shots: [{ id: 'S001', in: 0, out: 48, backend: 'webgpu', module: 'a.mjs', colorRef: 'linear', extensions: { 'beiming.look': { layers: [{ module: 'layers/ok.mjs' }], unknownKey: 1 } } }] })), 'UNKNOWN_FIELD', '/shots/0/extensions/beiming.look/unknownKey');
  for (const badCardId of ['constructor', 'prototype']) {
    assertFail(() => validateDirectorSpec(baseSpec({
      direction_gate: {
        required: false,
        gate0: GATE0,
        directionCards: [{ ...CARDS[0], id: badCardId }, CARDS[1], CARDS[2]],
      },
    })), 'DIRECTORSPEC_DIRECTION_GATE_UNAPPROVED', '/direction_gate/directionCards/0/id');
  }

  // 6) BE-PR399-P2-2：style_anchor.frames[].uri 拦截 //、空白换行、尾斜杠与纯点路径
  for (const badUri of ['anchors//a.png', 'anchors/a\nb.png', 'anchors/a b.png']) {
    assertFail(() => validateDirectorSpec(baseSpec({ style_anchor: { frames: [{ ...FRAMES[0], uri: badUri }, ...FRAMES.slice(1)], grade: { paletteHex: ['#1B2230'], contrastCurve: 'filmic_medium' } } })), 'DIRECTORSPEC_SCHEMA_INVALID', '/style_anchor/frames/0/uri');
  }
  for (const badEntryUri of ['anchors/', '.', './']) {
    assertFail(() => validateDirectorSpec(baseSpec({ style_anchor: { frames: [{ ...FRAMES[0], uri: badEntryUri }, ...FRAMES.slice(1)], grade: { paletteHex: ['#1B2230'], contrastCurve: 'filmic_medium' } } })), 'DIRECTORSPEC_INVALID_MODULE', '/style_anchor/frames/0/uri');
    assertFail(() => validateDirectorSpec(baseSpec({ shots: [{ shot_id: 'S001', duration_sec: 2, render_tier: 'webgpu_final', style_anchor: { frames: [{ ...FRAMES[0], uri: badEntryUri }, ...FRAMES.slice(1)], grade: { paletteHex: ['#1B2230'], contrastCurve: 'filmic_medium' } } }] })), 'DIRECTORSPEC_INVALID_MODULE', '/shots/0/style_anchor/frames/0/uri');
  }

  // 7) 重叠镜头（shot.in !== prev.out）必红负测
  assertFail(() => compileFilmIR(baseFilmIr({
    output: { size: [1920, 1080], fps: '24/1', frames: 48 },
    shots: [
      { id: 'S001', in: 0, out: 30, backend: 'webgpu', module: 'a.mjs', colorRef: 'linear' },
      { id: 'S002', in: 24, out: 48, backend: 'webgpu', module: 'b.mjs', colorRef: 'linear' },
    ],
  })), 'INVALID_SHOT_RANGE', '/shots/1/in');
  assertFail(() => validateDirectorSpec(baseSpec({
    shots: [
      { shot_id: 'S001', duration_sec: 1, in_frame: 0, out_frame: 24, render_tier: 'webgpu_final' },
      { shot_id: 'S002', duration_sec: 1, in_frame: 12, out_frame: 48, render_tier: 'webgpu_final' },
    ],
  })), 'DIRECTORSPEC_FRAME_CONTINUITY_ERROR', '/shots/1/in_frame');

  // 8) OTIO 回读 source_range / available_range 与 beiming.cut 错配必红
  const validOtio = structuredClone(compileDirectorSpecToOtio(specWithExt({ 'beiming.cut': VALID_CUT })));
  const tamperedStart = structuredClone(validOtio);
  tamperedStart.tracks.children[0].children[0].source_range.start_time.value = 121;
  assertFail(() => otioToFilmIr(tamperedStart), 'INVALID_OTIO_SPINE_RANGE', '/tracks/children/0/children/0/source_range/start_time');

  const tamperedAvail = structuredClone(validOtio);
  tamperedAvail.tracks.children[0].children[0].media_reference.available_range.duration.value = 999;
  assertFail(() => otioToFilmIr(tamperedAvail), 'INVALID_OTIO_SPINE_RANGE', '/tracks/children/0/children/0/media_reference/available_range');
});

test('PR-E1 Codex P2 闭环 (F1/F2/F3)：完整 source 区间校验、Unicode code-point 计数与 video markers 重基准', () => {
  // F1 正向边界：sourceStart + duration === sourceTotal 合法且 OTIO 往返一致
  const exactBoundaryCut = { ...VALID_CUT, sourceStart: 432, sourceTotal: 480 };
  const boundarySpec = specWithExt({ 'beiming.cut': exactBoundaryCut });
  const boundaryOtio = compileDirectorSpecToOtio(boundarySpec);
  assert.equal(boundaryOtio.tracks.children[0].children[0].source_range.start_time.value, 432);
  assert.equal(boundaryOtio.tracks.children[0].children[0].source_range.duration.value, 48);
  assert.deepEqual(otioToFilmIr(boundaryOtio).shots[0].extensions['beiming.cut'], exactBoundaryCut);
  posSamples += 1;

  // F1 负测：sourceStart + duration > sourceTotal 与 MAX_SAFE_INTEGER 溢出在全链路 fail-closed
  const overrunCut = { ...VALID_CUT, sourceStart: 479, sourceTotal: 480 };
  assertFail(() => validateDirectorSpec(specWithExt({ 'beiming.cut': overrunCut })), 'DIRECTORSPEC_INVALID_CUT_RANGE', '/shots/0/extensions/beiming.cut/sourceStart');
  assertFail(() => compileDirectorSpecToFilmIR(specWithExt({ 'beiming.cut': overrunCut })), 'DIRECTORSPEC_INVALID_CUT_RANGE', '/shots/0/extensions/beiming.cut/sourceStart');
  assertFail(() => compileFilmIR(baseFilmIr({ shots: [{ id: 'S001', in: 0, out: 48, backend: 'webgpu', module: 'a.mjs', colorRef: 'linear', extensions: { 'beiming.cut': overrunCut } }] })), 'INVALID_VALUE', '/shots/0/extensions/beiming.cut/sourceStart');
  assertFail(() => filmIrToOtio(baseFilmIr({ shots: [{ id: 'S001', in: 0, out: 48, backend: 'webgpu', module: 'a.mjs', colorRef: 'linear', extensions: { 'beiming.cut': overrunCut } }] })), 'INVALID_OTIO_SPINE_RANGE', '/shots/0/extensions/beiming.cut/sourceStart');

  const tamperedOverrunOtio = structuredClone(boundaryOtio);
  tamperedOverrunOtio.tracks.children[0].children[0].source_range.start_time.value = 479;
  tamperedOverrunOtio.tracks.children[0].children[0].metadata[BEIMING_OTIO_NS].extensions['beiming.cut'].sourceStart = 479;
  assertFail(() => otioToFilmIr(tamperedOverrunOtio), 'INVALID_OTIO_SPINE_RANGE', '/tracks/children/0/children/0/metadata/org.wonderx.beiming/extensions/beiming.cut/sourceStart');

  const maxSafeCut = { ...VALID_CUT, sourceStart: Number.MAX_SAFE_INTEGER - 1, sourceTotal: Number.MAX_SAFE_INTEGER };
  assertFail(() => validateDirectorSpec(specWithExt({ 'beiming.cut': maxSafeCut })), 'DIRECTORSPEC_INVALID_CUT_RANGE', '/shots/0/extensions/beiming.cut/sourceStart');
  assertFail(() => compileFilmIR(baseFilmIr({ shots: [{ id: 'S001', in: 0, out: 48, backend: 'webgpu', module: 'a.mjs', colorRef: 'linear', extensions: { 'beiming.cut': maxSafeCut } }] })), 'INVALID_VALUE', '/shots/0/extensions/beiming.cut/sourceStart');
  assertFail(() => filmIrToOtio(baseFilmIr({ shots: [{ id: 'S001', in: 0, out: 48, backend: 'webgpu', module: 'a.mjs', colorRef: 'linear', extensions: { 'beiming.cut': maxSafeCut } }] })), 'INVALID_OTIO_SPINE_RANGE', '/shots/0/extensions/beiming.cut/sourceStart');

  // F2 正向边界：201 个与 400 个 supplementary Unicode 字符（UTF-16 长度 402/800）与 Schema maxLength 一致通过编译
  for (const count of [201, 400]) {
    const emojiNote = '🎬'.repeat(count);
    const plan = compileDirectorSpecToFilmIR(specWithExt({ 'beiming.cut': { ...VALID_CUT, note: emojiNote } }));
    assert.equal(plan.shots[0].extensions['beiming.cut'].note, emojiNote);
    const otio = compileDirectorSpecToOtio(specWithExt({ 'beiming.cut': { ...VALID_CUT, note: emojiNote } }));
    assert.equal(otioToFilmIr(otio).shots[0].extensions['beiming.cut'].note, emojiNote);
    posSamples += 1;
  }

  // F2 负测：401 个 supplementary Unicode 字符被 Schema 与 FilmIR 双重拒收
  const tooLongNote = '🎬'.repeat(401);
  assertFail(() => validateDirectorSpec(specWithExt({ 'beiming.cut': { ...VALID_CUT, note: tooLongNote } })), 'DIRECTORSPEC_SCHEMA_INVALID', '/shots/0/extensions/beiming.cut/note');
  assertFail(() => compileFilmIR(baseFilmIr({ shots: [{ id: 'S001', in: 0, out: 48, backend: 'webgpu', module: 'a.mjs', colorRef: 'linear', extensions: { 'beiming.cut': { ...VALID_CUT, note: tooLongNote } } }] })), 'INVALID_VALUE', '/shots/0/extensions/beiming.cut/note');

  // F3 正向与往返：beiming.cut + beat/TTS/SFX cues 混用时，video markers 重基准至 sourceStart + local，audio/track markers 保持 timeline clock
  const cuedSpec = baseSpec({
    shots: [
      {
        shot_id: 'S001',
        duration_sec: 2,
        render_tier: 'webgpu_final',
        audio_beat_map: {
          beats: [{ at_sec: 0.5, kind: 'accent' }],
          tts_anchors: [{ anchor_id: 'a1', at_sec: 1.0, text_token: 'hello' }],
          sfx_cue_ids: ['sfx_tick'],
        },
        extensions: { 'beiming.cut': VALID_CUT },
      },
      {
        shot_id: 'S002',
        duration_sec: 1,
        render_tier: 'webgpu_final',
        audio_beat_map: {
          beats: [{ at_sec: 0.5, kind: 'downbeat' }],
          symbolic_tts_anchors: [{ anchor_id: 's1', frame: 54, text: 'tick' }],
        },
        extensions: { 'beiming.cut': { sourceStart: 168, sourceTotal: 480, grainStart: 96, sharedClockId: 'clk_main', cutMode: 'hard' } },
      },
    ],
  });
  const cuedOtio = compileDirectorSpecToOtio(cuedSpec);
  const videoClips = cuedOtio.tracks.children[0].children;
  const audioTrack = cuedOtio.tracks.children[1];
  const audioClips = audioTrack.children;

  // Video clip 0 (source_range [120, 168)): sfx@0 -> 120, beat@12 -> 132, tts@24 -> 144
  assert.deepEqual(videoClips[0].markers.map(m => m.marked_range.start_time.value), [120, 132, 144]);
  // Video clip 1 (source_range [168, 192)): stts@local 6 -> 174, beat@local 12 -> 180
  assert.deepEqual(videoClips[1].markers.map(m => m.marked_range.start_time.value), [174, 180]);
  // Audio clips & track markers 留在 timeline/audio clock
  assert.deepEqual(audioClips[0].markers.map(m => m.marked_range.start_time.value), [0, 12, 24]);
  assert.deepEqual(audioClips[1].markers.map(m => m.marked_range.start_time.value), [54, 60]);
  assert.deepEqual(audioTrack.markers.map(m => m.marked_range.start_time.value), [0, 12, 24, 54, 60]);
  // OTIO 往返一致
  const cuedRoundTrip = otioToFilmIr(cuedOtio);
  assert.deepEqual(cuedRoundTrip.shots.map(s => [s.id, s.in, s.out]), [['S001', 0, 48], ['S002', 48, 72]]);
  assert.equal(cuedRoundTrip.shots[0].extensions['beiming.cut'].sourceStart, 120);
  assert.equal(cuedRoundTrip.shots[1].extensions['beiming.cut'].sourceStart, 168);
  posSamples += 1;
});

test('PR-E1 样本分母守卫：pos >= 3 且 neg >= 15 并打印真实分母', (t) => {
  assert.ok(posSamples >= 3, `正样本分母不足：${posSamples}`);
  assert.ok(negSamples >= 15, `负样本分母不足：${negSamples}`);
  t.diagnostic(`pr_e1_pos_samples=${posSamples} pr_e1_neg_samples=${negSamples}`);
});
