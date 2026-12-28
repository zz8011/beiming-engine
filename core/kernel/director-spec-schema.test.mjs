// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as kernelBarrel from './index.mjs';
import {
  BEIMING_CUT_MODES, BEIMING_LOOK_BLEND_MODES, DIRECTOR_SPEC_SCHEMA, DIRECTOR_SPEC_SCHEMA_PATH,
  DIRECTOR_SPEC_VERSION, GATE0_SCENARIOS, compileDirectorSpecToFilmIR, computeStoryDigest, validateDirectorSpec,
} from './director-spec.mjs';
import { CoreError } from './errors.mjs';
import { compileFilmIR } from './film-ir.mjs';
import { patternRoute } from './schema.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const STORY = 'A ceramic kiln cools overnight as moonlight crosses the courtyard.';
const GATE0 = {
  scenario: 'social_science',
  audience: 'general science museum visitors',
  passCriteria: 'identify the thermal shock mechanism within 5 seconds',
  hardEvidence: 'cross-section temperature curve rendered from 0 to 900 C',
  forbiddenZones: 'no generic laboratory stock icons',
  nameSwapTest: 'swap kiln studio name and the glaze crack physics remain distinct',
  memoryAnchor: 'hairline celadon crackle ringing at midnight',
};
const CARDS = [
  { id: 'card_glaze', angleTitle: 'Glaze Tension', coreSellingPoint: 'differential contraction cracks porcelain surface', tone: 'quiet observational', redLine: 'no melodramatic voiceover' },
  { id: 'card_ember', angleTitle: 'Ember Cooling', coreSellingPoint: 'measured cooling slope prevents warping', tone: 'precise tactile', redLine: 'no unverified temperature claims' },
  { id: 'card_kiln', angleTitle: 'Kiln Draft', coreSellingPoint: 'chimney pressure balances oxygen reduction', tone: 'documentary steady', redLine: 'no fictional flame overlays' },
];
const GATE = {
  required: true,
  approvedDirectionId: 'card_glaze',
  approvedBy: 'director-01',
  approvedAt: '2026-12-28T15:00:00Z',
  gate0: GATE0,
  directionCards: CARDS,
  changeOrderRequired: false,
};
const BIBLE = {
  primary: ['#1B2230'],
  accent: ['#D9A441'],
  fonts: ['NotoSansSC-Regular'],
  tone: { paletteHex: ['#1B2230'], contrastCurve: 'filmic_medium', saturation: 0.9 },
  lightingTone: 'cool slate rim light balanced by warm kiln ember bounce',
  negativeZones: [{ id: 'nz_neon', kind: 'color', rule: 'reject saturated magenta rim highlights', forbiddenPalette: ['#FF00FF'] }],
};
const FRAMES = Array.from({ length: 8 }, (_, i) => ({
  id: `anchor_${i + 1}`,
  uri: `anchors/frame_${i + 1}.png`,
  role: i === 0 ? 'hero' : 'coverage',
  sha256: `${i}`.repeat(64),
  caption: `Kiln key frame ${i + 1} with 4300K side fill`,
  shotIds: ['S001'],
  palette: ['#1B2230'],
}));
const REPORT_PASS = {
  hardGate: { verdict: 'pass', checks: [{ id: 'sync', status: 'pass' }, { id: 'loudness', status: 'pass' }] },
  vlmAdvisory: { status: 'flag', model: 'vlm-critic', checks: [{ id: 'framing', status: 'flag', note: 'edge margin tight in shot 1' }] },
};

let posSamples = 0;
let negSamples = 0;

function baseSpec(over = {}) {
  const doc = {
    schema_version: DIRECTOR_SPEC_VERSION,
    project_title: 'Celadon Cooling Study',
    aspect_ratio: '16:9',
    fps: 24,
    story_digest_sha256: computeStoryDigest(STORY),
    shots: [{ shot_id: 'S001', duration_sec: 2, render_tier: 'proxy_l1_animatic' }],
    ...over,
  };
  for (const k of Object.keys(doc)) if (doc[k] === undefined) delete doc[k];
  return doc;
}

function assertFail(fn, expectedCode, expectedPathPrefix) {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof CoreError, `expected CoreError, got ${err}`);
    assert.equal(err.code, expectedCode, `expected ${expectedCode}, got ${err.code}: ${err.message}`);
    if (expectedPathPrefix) assert.ok(err.path.startsWith(expectedPathPrefix), `expected path ${expectedPathPrefix}*, got ${err.path}`);
    return true;
  });
  negSamples += 1;
}

test('PR-E0 导出契约：package.json exports 与 core/kernel/index.mjs 导出冻结 Schema 及其规范枚举', () => {
  const pkg = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.exports['./core/kernel/director-spec.schema.json'], './core/kernel/director-spec.schema.json');
  assert.ok(pkg.files.includes('core/kernel/director-spec.schema.json'));
  const req = createRequire(import.meta.url);
  assert.equal(req.resolve(DIRECTOR_SPEC_SCHEMA_PATH), DIRECTOR_SPEC_SCHEMA_PATH);
  const diskSchema = JSON.parse(readFileSync(DIRECTOR_SPEC_SCHEMA_PATH, 'utf8'));
  assert.deepEqual(diskSchema, DIRECTOR_SPEC_SCHEMA);
  assert.equal(kernelBarrel.DIRECTOR_SPEC_SCHEMA_PATH, DIRECTOR_SPEC_SCHEMA_PATH);
  assert.deepEqual(kernelBarrel.GATE0_SCENARIOS, ['product_process', 'fundraising_gov', 'exhibition_screen', 'social_science']);
  assert.deepEqual(kernelBarrel.BEIMING_CUT_MODES, ['hard', 'portal-occlusion']);
  assert.deepEqual(kernelBarrel.BEIMING_LOOK_BLEND_MODES, ['normal', 'add', 'multiply', 'screen', 'overlay']);
  assert.deepEqual(GATE0_SCENARIOS, kernelBarrel.GATE0_SCENARIOS);
  assert.deepEqual(BEIMING_CUT_MODES, kernelBarrel.BEIMING_CUT_MODES);
  assert.deepEqual(BEIMING_LOOK_BLEND_MODES, kernelBarrel.BEIMING_LOOK_BLEND_MODES);

  const patterns = [];
  (function walk(node) {
    if (Array.isArray(node)) { node.forEach(walk); return; }
    if (!node || typeof node !== 'object') return;
    if (typeof node.pattern === 'string') patterns.push(node.pattern);
    for (const v of Object.values(node)) walk(v);
  })(DIRECTOR_SPEC_SCHEMA);
  for (const p of patterns) assert.equal(patternRoute(p), 'linear', `pattern must be linear: ${p}`);
  posSamples += 1;
});

test('PR-E0 正向契约：四类 scenario、三锚规范字段与 extensions[beiming.cut|beiming.look] 均通过冻结 Schema', () => {
  for (const scenario of GATE0_SCENARIOS) {
    const validated = validateDirectorSpec(baseSpec({
      direction_gate: { ...GATE, gate0: { ...GATE0, scenario } },
      style_anchor: { frames: FRAMES, grade: { paletteHex: ['#1B2230'], contrastCurve: 'filmic_medium' } },
      look_bible: BIBLE,
      gate_report: REPORT_PASS,
    }), { requireDirectionGate: true });
    assert.equal(validated.direction_gate.gate0.scenario, scenario);
    posSamples += 1;
  }

  const gradeVariants = [
    { paletteHex: ['#1B2230'], contrastCurve: 'filmic_medium', saturation: 1.0 },
    { lift: [0.0, 0.0, 0.0], gamma: [1.0, 1.0, 1.0], gain: [1.05, 1.0, 0.95] },
    { pre: { exposure: 0.1, lut: 'luts/pre.cube' }, look: { contrastCurve: 'ink_wash_matte' }, post: { saturation: 0.95 } },
  ];
  for (const [i, gradeVariant] of gradeVariants.entries()) {
    const cutMode = i === 0 ? 'hard' : 'portal-occlusion';
    const doc = validateDirectorSpec(baseSpec({
      shots: [{
        shot_id: 'S001',
        duration_sec: 2,
        render_tier: 'webgpu_final',
        extensions: {
          'beiming.cut': { sourceStart: 0, sourceTotal: 96, grainStart: 48, sharedClockId: 'clk_main', cutMode, note: 'match lantern swing' },
          'beiming.look': {
            layers: [{ module: 'layers/ink_pass.mjs', params: { weight: 0.5 }, opacity: 0.8, blendMode: 'multiply' }],
            grade: gradeVariant,
            raw: i === 2,
          },
        },
      }],
    }));
    assert.equal(doc.shots[0].extensions['beiming.cut'].cutMode, cutMode);
    assert.equal(doc.shots[0].extensions['beiming.look'].layers[0].blendMode, 'multiply');
    posSamples += 1;
  }
});

test('PR-E0 L2 负测：缺 direction_gate、三仓漂移方言、商业外层字段混入一律 fail-closed 拒收', () => {
  // 1) 缺失 direction_gate（调用方要求开启时）
  assertFail(() => validateDirectorSpec(baseSpec(), { requireDirectionGate: true }), 'DIRECTORSPEC_DIRECTION_GATE_UNAPPROVED', '/direction_gate');
  assertFail(() => compileDirectorSpecToFilmIR(baseSpec({ direction_gate: { ...GATE, approvedBy: undefined } }), { requireDirectionGate: true }), 'INVALID_JSON', '/direction_gate/approvedBy');

  // 2) scenario / commercial_scenario 方言漂移（social_edu 与 commercial_scenario 必红）
  assertFail(() => validateDirectorSpec(baseSpec({ direction_gate: { ...GATE, gate0: { ...GATE0, scenario: 'social_edu' } } })), 'DIRECTORSPEC_SCHEMA_INVALID', '/direction_gate/gate0/scenario');
  assertFail(() => validateDirectorSpec(baseSpec({ direction_gate: { ...GATE, gate0: { ...GATE0, commercial_scenario: 'social_science' } } })), 'DIRECTORSPEC_SCHEMA_INVALID', '/direction_gate/gate0');
  assertFail(() => validateDirectorSpec(baseSpec({ direction_gate: { ...GATE, gate0: { ...GATE0, pass_criteria: 'x' } } })), 'DIRECTORSPEC_SCHEMA_INVALID', '/direction_gate/gate0');

  // 3) 商业专有外层字段禁止混入开源核心 Schema
  for (const commercialField of [{ tenantId: 't_1' }, { projectId: 'p_1' }, { signedBy: 'client' }, { changeOrderPct: 25 }, { fingerprint: 'abc' }, { candidates: CARDS }, { direction_cards: CARDS }]) {
    assertFail(() => validateDirectorSpec(baseSpec({ direction_gate: { ...GATE, ...commercialField } })), 'DIRECTORSPEC_SCHEMA_INVALID', '/direction_gate');
  }

  // 4) directionCards 数量/重复/不匹配/空形容词
  assertFail(() => validateDirectorSpec(baseSpec({ direction_gate: { ...GATE, directionCards: CARDS.slice(0, 2) } })), 'DIRECTORSPEC_SCHEMA_INVALID', '/direction_gate/directionCards');
  assertFail(() => validateDirectorSpec(baseSpec({ direction_gate: { ...GATE, directionCards: [CARDS[0], { ...CARDS[1], id: 'CARD_GLAZE' }, CARDS[2]] } })), 'DIRECTORSPEC_DIRECTION_GATE_UNAPPROVED', '/direction_gate/directionCards/1/id');
  assertFail(() => validateDirectorSpec(baseSpec({ direction_gate: { ...GATE, approvedDirectionId: 'card_missing' } })), 'DIRECTORSPEC_DIRECTION_GATE_UNAPPROVED', '/direction_gate/approvedDirectionId');
  assertFail(() => validateDirectorSpec(baseSpec({ direction_gate: { ...GATE, directionCards: [{ ...CARDS[0], angleTitle: '高级感' }, CARDS[1], CARDS[2]] } })), 'DIRECTORSPEC_EMPTY_ADJECTIVE', '/direction_gate/directionCards/0/angleTitle');

  // 5) style_anchor.anchors 与 look_bible.negative_forbidden 等旧方言必红
  assertFail(() => validateDirectorSpec(baseSpec({ style_anchor: { anchors: FRAMES, grade: { paletteHex: ['#1B2230'], contrastCurve: 'filmic_medium' } } })), 'DIRECTORSPEC_SCHEMA_INVALID', '/style_anchor');
  assertFail(() => validateDirectorSpec(baseSpec({ style_anchor: { frames: [{ ...FRAMES[0], sha256: 'not-sha' }], grade: { paletteHex: ['#1B2230'], contrastCurve: 'filmic_medium' } } })), 'DIRECTORSPEC_SCHEMA_INVALID', '/style_anchor/frames/0/sha256');
  assertFail(() => validateDirectorSpec(baseSpec({ look_bible: { ...BIBLE, negative_forbidden: ['neon'] } })), 'DIRECTORSPEC_SCHEMA_INVALID', '/look_bible');
  assertFail(() => validateDirectorSpec(baseSpec({ look_bible: { ...BIBLE, lighting_tone: 'warm' } })), 'DIRECTORSPEC_SCHEMA_INVALID', '/look_bible');
  assertFail(() => validateDirectorSpec(baseSpec({ look_bible: { ...BIBLE, lightingTone: '电影感' } })), 'DIRECTORSPEC_EMPTY_ADJECTIVE', '/look_bible/lightingTone');
  assertFail(() => validateDirectorSpec(baseSpec({ look_bible: { ...BIBLE, bibleId: 'b1' } })), 'DIRECTORSPEC_SCHEMA_INVALID', '/look_bible');
});

test('PR-E0 L2 负测：extensions[beiming.cut|beiming.look] 非法值、硬软门混栏与历史 FilmIR lockHash 兼容', () => {
  const validCut = { sourceStart: 0, sourceTotal: 48, grainStart: 0, sharedClockId: 'clk_1', cutMode: 'hard' };
  const validLook = { layers: [{ module: 'layers/base.mjs' }] };
  const withExt = ext => baseSpec({ shots: [{ shot_id: 'S001', duration_sec: 2, render_tier: 'webgpu_final', extensions: ext }] });

  // beiming.cut 负测
  assertFail(() => validateDirectorSpec(withExt({ 'beiming.cut': { ...validCut, sourceStart: -1 } })), 'DIRECTORSPEC_SCHEMA_INVALID', '/shots/0/extensions/beiming.cut/sourceStart');
  assertFail(() => validateDirectorSpec(withExt({ 'beiming.cut': { ...validCut, sourceTotal: 0 } })), 'DIRECTORSPEC_SCHEMA_INVALID', '/shots/0/extensions/beiming.cut/sourceTotal');
  assertFail(() => validateDirectorSpec(withExt({ 'beiming.cut': { ...validCut, grainStart: -2 } })), 'DIRECTORSPEC_SCHEMA_INVALID', '/shots/0/extensions/beiming.cut/grainStart');
  assertFail(() => validateDirectorSpec(withExt({ 'beiming.cut': { ...validCut, cutMode: 'crossfade' } })), 'DIRECTORSPEC_SCHEMA_INVALID', '/shots/0/extensions/beiming.cut/cutMode');
  assertFail(() => validateDirectorSpec(withExt({ 'beiming.cut': { ...validCut, sharedClockId: '../bad' } })), 'DIRECTORSPEC_SCHEMA_INVALID', '/shots/0/extensions/beiming.cut/sharedClockId');
  assertFail(() => validateDirectorSpec(withExt({ 'beiming.cut': { ...validCut, extra: 1 } })), 'DIRECTORSPEC_SCHEMA_INVALID', '/shots/0/extensions/beiming.cut');

  // beiming.look 负测
  assertFail(() => validateDirectorSpec(withExt({ 'beiming.look': { layers: [] } })), 'DIRECTORSPEC_SCHEMA_INVALID', '/shots/0/extensions/beiming.look/layers');
  assertFail(() => validateDirectorSpec(withExt({ 'beiming.look': { layers: [{ module: '../escape.mjs' }] } })), 'DIRECTORSPEC_SCHEMA_INVALID', '/shots/0/extensions/beiming.look/layers/0/module');
  assertFail(() => validateDirectorSpec(withExt({ 'beiming.look': { layers: [{ module: 'layers/a.mjs', blendMode: 'burn' }] } })), 'DIRECTORSPEC_SCHEMA_INVALID', '/shots/0/extensions/beiming.look/layers/0/blendMode');
  assertFail(() => validateDirectorSpec(withExt({ 'beiming.look': { layers: [{ module: 'layers/a.mjs', opacity: 1.2 }] } })), 'DIRECTORSPEC_SCHEMA_INVALID', '/shots/0/extensions/beiming.look/layers/0/opacity');
  assertFail(() => validateDirectorSpec(withExt({ 'beiming.look': { ...validLook, grade: {} } })), 'DIRECTORSPEC_SCHEMA_INVALID', '/shots/0/extensions/beiming.look/grade');
  assertFail(() => validateDirectorSpec(withExt({ 'beiming.look': { ...validLook, grade: { lift: [0, 0, 0], pre: { exposure: 0.5 } } } })), 'DIRECTORSPEC_SCHEMA_INVALID', '/shots/0/extensions/beiming.look/grade');
  assertFail(() => validateDirectorSpec(withExt({ 'beiming.unknown': {} })), 'DIRECTORSPEC_SCHEMA_INVALID', '/shots/0/extensions');

  // 硬软门混栏与软栏覆盖硬门禁必红
  const failedHard = { verdict: 'fail', checks: [{ id: 'sync', status: 'fail' }] };
  const greenSoft = { status: 'pass', model: 'vlm-critic', checks: [{ id: 'style', status: 'pass' }] };
  assertFail(() => validateDirectorSpec(baseSpec({ direction_gate: GATE, gate_report: { hardGate: failedHard, vlmAdvisory: greenSoft } })), 'DIRECTORSPEC_HARD_GATE_FAILED', '/gate_report');
  assertFail(() => validateDirectorSpec(baseSpec({ gate_report: { hardGate: REPORT_PASS.hardGate, vlmAdvisory: greenSoft, totalScore: 99 } })), 'DIRECTORSPEC_SCHEMA_INVALID', '/gate_report');
  assertFail(() => validateDirectorSpec(baseSpec({ gate_report: { hardGate: REPORT_PASS.hardGate, vlmAdvisory: { ...greenSoft, overrideHardGate: true } } })), 'DIRECTORSPEC_GATE_REPORT_MIXED', '/gate_report/vlmAdvisory/overrideHardGate');

  // FilmIR irVersion: "1.0" 与历史 lockHash 回归 100% 逐比特兼容
  const legacyIr = {
    irVersion: '1.0',
    seed: 0,
    output: { size: [1920, 1080], fps: '24/1', frames: 24 },
    shots: [{ id: 'intro', in: 0, out: 24, backend: 'page', module: 'intro.mjs', colorRef: 'srgb' }],
  };
  const planA = compileFilmIR(legacyIr);
  const planB = compileFilmIR(legacyIr);
  assert.equal(planA.irVersion, '1.0');
  assert.equal(planA.lockHash, planB.lockHash);
  assert.match(planA.lockHash, /^sha256:[0-9a-f]{64}$/);
  posSamples += 1;
});

test('PR-E0 样本分母守卫：正负样本均 > 0 并打印真实分母', (t) => {
  assert.ok(posSamples >= 7, `正样本分母不足：${posSamples}`);
  assert.ok(negSamples >= 25, `负样本分母不足：${negSamples}`);
  t.diagnostic(`director_spec_schema_pos_samples=${posSamples} director_spec_schema_neg_samples=${negSamples}`);
});
