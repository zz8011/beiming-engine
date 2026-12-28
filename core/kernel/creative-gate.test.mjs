// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compileDirectorSpecToFilmIR, compileDirectorSpecToOtio, computeStoryDigest, validateDirectorSpec, DIRECTOR_SPEC_EXTENSION_NS } from './director-spec.mjs';
import { checkShotLookLock } from './creative-gate.mjs';
import { BEIMING_OTIO_NS } from './otio-spine.mjs';

// 七类负样本的真实样本分母：任何一类 0 样本即整文件 FAIL。
const CLASSES = ['missing_slot', 'zero_samples', 'env_missing', 'stale_bleed', 'advisory_override', 'malformed_input', 'midway_residue'];
const redCount = Object.fromEntries(CLASSES.map(name => [name, 0]));
const STORY = 'A keeper lights a harbor lantern as the tide comes in.';
const GATE0 = { audience: 'first-time harbor visitors', passCriteria: 'name the lighthouse within 3 seconds', hardEvidence: 'pixel readback of the lantern glow', forbiddenZones: 'no strobing frames', nameSwapTest: 'swap the harbor name and the film still reads true', memoryAnchor: 'the brass lantern' };
const GATE = { required: true, approvedDirectionId: 'dir-tide', approvedBy: 'keeper-7', approvedAt: '2026-12-20T09:30:00Z', gate0: GATE0, changeOrderRequired: true };
const BIBLE_A = { primary: ['#1B2230'], accent: ['#D9A441'], fonts: ['generic-serif'], tone: { paletteHex: ['#1B2230'], contrastCurve: 'filmic_medium' }, negativeZones: [{ id: 'nz-neon', kind: 'color', rule: 'no saturated neon rim light', forbiddenPalette: ['#FF00FF'] }] };
const BIBLE_B = { primary: ['#0E3B2E'], accent: [], fonts: ['generic-sans'], tone: { paletteHex: ['#0E3B2E'], contrastCurve: 'soft_low' }, negativeZones: [{ id: 'nz-clipped', kind: 'tone', rule: 'no clipped specular highlights above 100 nits' }] };
const HARD_PASS = [{ id: 'loudness', status: 'pass' }, { id: 'sync', status: 'pass' }];
const SOFT_FLAG = { status: 'flag', model: 'generic-vlm', checks: [{ id: 'style_drift', status: 'flag', note: 'warmer highlights in shot 3' }] };
const report = (hardGate, vlmAdvisory = SOFT_FLAG) => ({ hardGate, vlmAdvisory });
const frames = count => Array.from({ length: count }, (_, i) => ({ uri: `anchors/f${i + 1}.png`, role: i === 0 ? 'hero' : 'coverage', shotIds: ['S001'], palette: ['#1B2230'] }));
const grade = { paletteHex: ['#1B2230', '#D9A441'], contrastCurve: 'filmic_medium', saturation: 0.8 };
const shots = (...ids) => ids.map(shot_id => ({ shot_id, duration_sec: 1, render_tier: 'proxy_l1_animatic' }));

function spec(over = {}) {
  const doc = { schema_version: 'beiming.directorspec.v2', project_title: 'Harbor Lantern', aspect_ratio: '16:9', fps: 24, story_digest_sha256: computeStoryDigest(STORY), shots: shots('S001'), ...over };
  for (const key of Object.keys(doc)) if (doc[key] === undefined) delete doc[key];
  return doc;
}
function red(cls, fn, code, path) {
  assert.throws(fn, error => {
    assert.ok(error instanceof Error && error.code === code, `期望错误码 ${code}，实得 ${error.code}：${error.message}`);
    if (path) assert.equal(error.path, path, `期望路径 ${path}`);
    return true;
  }, `${cls} 必须以 ${code} 失败`);
  redCount[cls] += 1;
}
const locked = (plan, i) => plan.shots[i].extensions[DIRECTOR_SPEC_EXTENSION_NS].look_bible;
const docExt = plan => plan.extensions[DIRECTOR_SPEC_EXTENSION_NS];

test('向后兼容：不带新槽位的规格照常编译，镜头与文档扩展里都不出现 look_bible', () => {
  const plan = compileDirectorSpecToFilmIR(spec());
  assert.equal(plan.shots.length, 1);
  assert.equal(Object.hasOwn(locked(plan, 0) ?? {}, 'primary'), false);
  assert.equal(Object.hasOwn(docExt(plan), 'direction_gate'), false);
});

test('Direction Gate 开启且签核齐全、硬栏逐项通过时放行，并把签核槽带进 FilmIR 文档扩展', () => {
  for (const open of [doc => ({ ...doc, direction_gate: GATE }), doc => ({ ...doc, direction_gate: { ...GATE, required: false } })]) {
    const plan = compileDirectorSpecToFilmIR(spec({ ...open(spec()), gate_report: report({ verdict: 'pass', checks: HARD_PASS }) }), { requireDirectionGate: undefined });
    assert.equal(docExt(plan).direction_gate.approvedDirectionId, 'dir-tide');
    assert.equal(docExt(plan).gate_report.vlmAdvisory.status, 'flag');
  }
  const callerOnly = compileDirectorSpecToFilmIR(spec({ direction_gate: { ...GATE, required: false }, gate_report: report({ verdict: 'pass', checks: HARD_PASS }) }), { requireDirectionGate: true });
  assert.equal(docExt(callerOnly).direction_gate.required, false);
});

test('① 缺槽位 fail-closed：未签核、空签核、缺判据、缺帧、缺禁区、缺栏一律阻断', () => {
  red('missing_slot', () => validateDirectorSpec(spec(), { requireDirectionGate: true }), 'DIRECTORSPEC_DIRECTION_GATE_UNAPPROVED', '/direction_gate');
  red('missing_slot', () => validateDirectorSpec(spec({ direction_gate: { required: true, gate0: GATE0 } })), 'DIRECTORSPEC_DIRECTION_GATE_UNAPPROVED', '/direction_gate/approvedDirectionId');
  const noEvidence = { ...GATE0 };
  delete noEvidence.hardEvidence;
  red('missing_slot', () => validateDirectorSpec(spec({ direction_gate: { ...GATE, gate0: noEvidence } })), 'DIRECTORSPEC_SCHEMA_INVALID', '/direction_gate/gate0');
  red('missing_slot', () => validateDirectorSpec(spec({ direction_gate: { ...GATE, gate0: { ...GATE0, hardEvidence: undefined } } })), 'INVALID_JSON', '/direction_gate/gate0/hardEvidence');
  red('missing_slot', () => validateDirectorSpec(spec({ style_anchor: { frames: frames(8) } })), 'DIRECTORSPEC_SCHEMA_INVALID', '/style_anchor');
  red('missing_slot', () => validateDirectorSpec(spec({ look_bible: { ...BIBLE_A, negativeZones: [] } })), 'DIRECTORSPEC_SCHEMA_INVALID', '/look_bible/negativeZones');
  red('missing_slot', () => validateDirectorSpec(spec({ gate_report: { hardGate: { verdict: 'pass', checks: HARD_PASS } } })), 'DIRECTORSPEC_SCHEMA_INVALID', '/gate_report');
  red('missing_slot', () => validateDirectorSpec(spec({ direction_gate: GATE })), 'DIRECTORSPEC_HARD_GATE_FAILED', '/gate_report');
  red('missing_slot', () => compileDirectorSpecToFilmIR(spec({ direction_gate: { ...GATE, approvedBy: '   ' } }), { requireDirectionGate: true }), 'DIRECTORSPEC_DIRECTION_GATE_UNAPPROVED', '/direction_gate/approvedBy');
  red('missing_slot', () => validateDirectorSpec(spec({ direction_gate: { ...GATE, approvedAt: 'yesterday' } })), 'DIRECTORSPEC_SCHEMA_INVALID', '/direction_gate/approvedAt');
  red('missing_slot', () => validateDirectorSpec(spec({ direction_gate: { ...GATE, approvedAt: 'not-a-timestamp-at-all!' } })), 'DIRECTORSPEC_DIRECTION_GATE_UNAPPROVED', '/direction_gate/approvedAt');
  red('missing_slot', () => validateDirectorSpec(spec({ direction_gate: { ...GATE, approvedAt: '2026-13-40T09:30:00Z' } })), 'DIRECTORSPEC_DIRECTION_GATE_UNAPPROVED', '/direction_gate/approvedAt');
  red('missing_slot', () => validateDirectorSpec(spec({ direction_gate: { ...GATE, gate0: { ...GATE0, passCriteria: 'looks premium' } } })), 'DIRECTORSPEC_EMPTY_ADJECTIVE', '/direction_gate/gate0/passCriteria');
  red('missing_slot', () => validateDirectorSpec(spec({ direction_gate: { ...GATE, gate0: { ...GATE0, memoryAnchor: '很有电影感、高级感的' } } })), 'DIRECTORSPEC_EMPTY_ADJECTIVE', '/direction_gate/gate0/memoryAnchor');
  red('missing_slot', () => validateDirectorSpec(spec({ shots: [{ ...shots('S001')[0], look_bible: { primary: ['#0E3B2E'] } }], look_bible: BIBLE_A })), 'DIRECTORSPEC_SCHEMA_INVALID', '/shots/0/look_bible');
  red('missing_slot', () => validateDirectorSpec(spec({ shots: [{ ...shots('S001')[0], style_anchor: { frames: frames(2) } }], style_anchor: { frames: frames(8), grade } })), 'DIRECTORSPEC_SCHEMA_INVALID', '/shots/0/style_anchor');
  red('missing_slot', () => validateDirectorSpec(spec({ shots: [{ ...shots('S001')[0], style_anchor: { frames: frames(2), grade } }], style_anchor: { frames: frames(8), grade } })), 'DIRECTORSPEC_STYLE_ANCHOR_FRAME_COUNT', '/shots/0/style_anchor/frames');
});

test('② 零样本 / 全跳过拒绿：帧数不在 8–12、硬栏 0 条、阈值调到 0 都不放行', () => {
  for (const count of [1, 7]) red('zero_samples', () => validateDirectorSpec(spec({ style_anchor: { frames: frames(count), grade } })), 'DIRECTORSPEC_STYLE_ANCHOR_FRAME_COUNT', '/style_anchor/frames');
  red('zero_samples', () => validateDirectorSpec(spec({ style_anchor: { frames: frames(13), grade } })), 'DIRECTORSPEC_SCHEMA_INVALID', '/style_anchor/frames');
  red('zero_samples', () => validateDirectorSpec(spec({ gate_report: report({ verdict: 'pass', checks: [{ id: 'sync', status: 'skipped' }] }) })), 'DIRECTORSPEC_GATE_REPORT_INVALID', '/gate_report/hardGate/checks/0/status');
  red('zero_samples', () => validateDirectorSpec(spec({ gate_report: report({ verdict: 'pass', checks: [] }) })), 'DIRECTORSPEC_GATE_ZERO_SAMPLES', '/gate_report/hardGate/checks');
  red('zero_samples', () => validateDirectorSpec(spec({ gate_report: report({ verdict: 'fail', checks: [] }) })), 'DIRECTORSPEC_GATE_ZERO_SAMPLES', '/gate_report/hardGate/checks');
  red('zero_samples', () => validateDirectorSpec(spec({ gate_report: report({ verdict: 'pass', checks: HARD_PASS }, { status: 'pass', checks: [] }) })), 'DIRECTORSPEC_GATE_ZERO_SAMPLES', '/gate_report/vlmAdvisory/checks');
  red('zero_samples', () => validateDirectorSpec(spec(), { styleAnchorMinFrames: 0 }), 'DIRECTORSPEC_INVALID_OPTIONS', '/options/styleAnchorMinFrames');
  red('zero_samples', () => validateDirectorSpec(spec(), { styleAnchorMinFrames: 13 }), 'DIRECTORSPEC_INVALID_OPTIONS', '/options/styleAnchorMinFrames');
  assert.equal(docExt(compileDirectorSpecToFilmIR(spec({ style_anchor: { frames: frames(6), grade } }), { styleAnchorMinFrames: 6 })).style_anchor.frames.length, 6);
  assert.equal(compileDirectorSpecToFilmIR(spec({ style_anchor: { frames: frames(12), grade } })).shots.length, 1);
});

test('③ 缺环境显式报缺：硬栏 unavailable 不算通过，软栏 unavailable 必须写明原因', () => {
  red('env_missing', () => validateDirectorSpec(spec({ gate_report: report({ verdict: 'pass', checks: [...HARD_PASS, { id: 'optical_flow', status: 'unavailable' }] }) })), 'DIRECTORSPEC_GATE_VERDICT_FORGED', '/gate_report/hardGate/verdict');
  const missing = { verdict: 'fail', checks: [...HARD_PASS, { id: 'optical_flow', status: 'unavailable', note: 'no GPU in this environment' }] };
  assert.equal(docExt(compileDirectorSpecToFilmIR(spec({ gate_report: report(missing) }))).gate_report.hardGate.verdict, 'fail');
  red('env_missing', () => validateDirectorSpec(spec({ direction_gate: GATE, gate_report: report(missing) })), 'DIRECTORSPEC_HARD_GATE_FAILED', '/gate_report');
  red('env_missing', () => validateDirectorSpec(spec({ gate_report: report({ verdict: 'pass', checks: HARD_PASS }, { status: 'unavailable' }) })), 'DIRECTORSPEC_GATE_ADVISORY_UNAVAILABLE', '/gate_report/vlmAdvisory/reason');
  const noVlm = compileDirectorSpecToFilmIR(spec({ direction_gate: GATE, gate_report: report({ verdict: 'pass', checks: HARD_PASS }, { status: 'unavailable', reason: 'no VLM endpoint configured' }) }));
  assert.equal(docExt(noVlm).gate_report.vlmAdvisory.status, 'unavailable');
  // P1-3：软栏 status === 'unavailable' 时禁止携带 checks（防夹带 verdict / totalScore / 空项绕过校验入库）。
  for (const badSoft of [
    { status: 'unavailable', reason: 'no VLM endpoint configured', checks: [{ verdict: 'pass', totalScore: 100 }] },
    { status: 'unavailable', checks: [{ verdict: 'pass', totalScore: 100 }] },
    { status: 'unavailable', reason: 'no VLM endpoint configured', checks: [] },
    { status: 'unavailable', reason: 'no VLM endpoint configured', checks: [{ id: 'style_drift', status: 'pass' }] },
  ]) {
    red('advisory_override', () => validateDirectorSpec(spec({ gate_report: report({ verdict: 'pass', checks: HARD_PASS }, badSoft) })), 'DIRECTORSPEC_GATE_REPORT_MIXED', '/gate_report/vlmAdvisory/checks');
  }
});

test('⑤ 仅软栏参考项不能放行硬闸：总分、advisoryOnly / referenceOnly、跨栏字段与高参考分一律拒', () => {
  const forged = { verdict: 'pass', checks: [...HARD_PASS, { id: 'sync', status: 'fail' }] };
  const failed = { verdict: 'fail', checks: [...HARD_PASS, { id: 'sync', status: 'fail' }] };
  const praise = { status: 'pass', model: 'generic-vlm', checks: [{ id: 'style_drift', status: 'pass', note: 'reference match 10/10' }, { id: 'continuity_error', status: 'pass' }, { id: 'distortion', status: 'pass' }] };
  red('advisory_override', () => validateDirectorSpec(spec({ gate_report: report(forged) })), 'DIRECTORSPEC_GATE_VERDICT_FORGED', '/gate_report/hardGate/verdict');
  // 双栏之外的任何顶层键（总分、advisoryOnly、referenceOnly）由 Schema 的物理分栏先拒。
  red('advisory_override', () => validateDirectorSpec(spec({ gate_report: { ...report({ verdict: 'pass', checks: HARD_PASS }), totalScore: 100 } })), 'DIRECTORSPEC_SCHEMA_INVALID', '/gate_report');
  red('advisory_override', () => validateDirectorSpec(spec({ gate_report: { ...report({ verdict: 'pass', checks: HARD_PASS }), advisoryOnly: true } })), 'DIRECTORSPEC_SCHEMA_INVALID', '/gate_report');
  red('advisory_override', () => validateDirectorSpec(spec({ gate_report: { ...report({ verdict: 'pass', checks: HARD_PASS }), referenceOnly: true } })), 'DIRECTORSPEC_SCHEMA_INVALID', '/gate_report');
  red('advisory_override', () => validateDirectorSpec(spec({ gate_report: report({ ...forged, verdict: 'pass', advisoryScore: 10 }) })), 'DIRECTORSPEC_GATE_REPORT_MIXED', '/gate_report/hardGate/advisoryScore');
  red('advisory_override', () => validateDirectorSpec(spec({ gate_report: report({ verdict: 'pass', checks: HARD_PASS }, { ...praise, verdict: 'pass' }) })), 'DIRECTORSPEC_GATE_REPORT_MIXED', '/gate_report/vlmAdvisory/verdict');
  red('advisory_override', () => validateDirectorSpec(spec({ gate_report: report({ verdict: 'pass', checks: HARD_PASS }, { ...praise, allPassed: true }) })), 'DIRECTORSPEC_GATE_REPORT_MIXED', '/gate_report/vlmAdvisory/allPassed');
  red('advisory_override', () => validateDirectorSpec(spec({ direction_gate: GATE, gate_report: report(failed, praise) })), 'DIRECTORSPEC_HARD_GATE_FAILED', '/gate_report');
  red('advisory_override', () => validateDirectorSpec(spec({ direction_gate: GATE, gate_report: report({ verdict: 'fail', checks: HARD_PASS }, praise) })), 'DIRECTORSPEC_GATE_VERDICT_FORGED', '/gate_report/hardGate/verdict');
  // 调用方开启的闸：规格自述 required: false 关不掉，软栏全过的高参考分也放行不了失败的硬栏。
  red('advisory_override', () => compileDirectorSpecToFilmIR(spec({ direction_gate: { ...GATE, required: false }, gate_report: report(failed, praise) }), { requireDirectionGate: true }), 'DIRECTORSPEC_HARD_GATE_FAILED', '/gate_report');
  assert.equal(Object.hasOwn(docExt(compileDirectorSpecToFilmIR(spec({ gate_report: report(failed, praise) }))), 'gate_report'), true);
});

test('⑥ 畸形输入判失败：越界色板、空形容词禁区、自相矛盾禁区色、损坏 JSON、非对象报告', () => {
  red('malformed_input', () => validateDirectorSpec(spec({ look_bible: { ...BIBLE_A, primary: ['#1B2230', 'navy'] } })), 'DIRECTORSPEC_SCHEMA_INVALID', '/look_bible/primary/1');
  red('malformed_input', () => validateDirectorSpec(spec({ look_bible: { ...BIBLE_A, accent: ['#GG0000'] } })), 'DIRECTORSPEC_SCHEMA_INVALID', '/look_bible/accent/0');
  red('malformed_input', () => validateDirectorSpec(spec({ look_bible: { ...BIBLE_A, primary: ['#1b223'] } })), 'DIRECTORSPEC_SCHEMA_INVALID', '/look_bible/primary/0');
  red('malformed_input', () => validateDirectorSpec(spec({ look_bible: { ...BIBLE_A, negativeZones: [{ id: 'nz-empty', kind: 'tone', rule: '电影感' }] } })), 'DIRECTORSPEC_EMPTY_ADJECTIVE', '/look_bible/negativeZones/0/rule');
  red('malformed_input', () => validateDirectorSpec(spec({ look_bible: { ...BIBLE_A, negativeZones: [{ id: 'nz-empty', kind: 'tone', rule: '   ' }] } })), 'DIRECTORSPEC_SCHEMA_INVALID', '/look_bible/negativeZones/0/rule');
  red('malformed_input', () => validateDirectorSpec(spec({ look_bible: { ...BIBLE_A, negativeZones: [{ ...BIBLE_A.negativeZones[0], forbiddenPalette: ['#d9a441'] }] } })), 'DIRECTORSPEC_LOOK_BIBLE_CONFLICT', '/look_bible/negativeZones/0/forbiddenPalette');
  // P1-2：tone.paletteHex 命中 negativeZones[].forbiddenPalette（大小写无关）必须 fail-closed 拒收，且不改变 lighting_mood.palette_hex 仅允许 primary+accent 的语义。
  const toneConflictBible = { ...BIBLE_A, primary: ['#123456'], accent: [], tone: { paletteHex: ['#FF00FF'], contrastCurve: 'filmic_medium' }, negativeZones: [{ id: 'nz-tone', kind: 'color', rule: 'no neon magenta', forbiddenPalette: ['#ff00ff'] }] };
  red('malformed_input', () => validateDirectorSpec(spec({ look_bible: toneConflictBible })), 'DIRECTORSPEC_LOOK_BIBLE_CONFLICT', '/look_bible/negativeZones/0/forbiddenPalette');
  red('malformed_input', () => validateDirectorSpec(spec({ shots: [{ ...shots('S001')[0], look_bible: toneConflictBible }] })), 'DIRECTORSPEC_LOOK_BIBLE_CONFLICT', '/shots/0/look_bible/negativeZones/0/forbiddenPalette');
  const toneNonPrimaryBible = { ...BIBLE_A, tone: { paletteHex: ['#AABBCC'], contrastCurve: 'filmic_medium' } };
  assert.equal(compileDirectorSpecToFilmIR(spec({ look_bible: toneNonPrimaryBible, shots: [{ ...shots('S001')[0], lighting_mood: { palette_hex: ['#1B2230'] } }] })).shots.length, 1);
  red('stale_bleed', () => validateDirectorSpec(spec({ look_bible: toneNonPrimaryBible, shots: [{ ...shots('S001')[0], lighting_mood: { palette_hex: ['#AABBCC'] } }] })), 'DIRECTORSPEC_LOOK_BIBLE_PALETTE_DRIFT', '/shots/0/lighting_mood/palette_hex');
  red('malformed_input', () => validateDirectorSpec(spec({ style_anchor: { frames: [{ uri: '../escape.png', role: 'hero' }], grade } })), 'DIRECTORSPEC_SCHEMA_INVALID', '/style_anchor/frames/0/uri');
  red('malformed_input', () => validateDirectorSpec(spec({ style_anchor: { frames: [{ uri: '/abs.png', role: 'hero' }], grade } })), 'DIRECTORSPEC_SCHEMA_INVALID', '/style_anchor/frames/0/uri');
  for (const broken of [[], 'pass', null, { hardGate: { verdict: 'pass', checks: HARD_PASS } }]) {
    red('malformed_input', () => validateDirectorSpec(spec({ gate_report: broken })), 'DIRECTORSPEC_SCHEMA_INVALID', '/gate_report');
  }
  assert.throws(() => validateDirectorSpec(JSON.parse('{"schema_version":')), SyntaxError);
  red('malformed_input', () => validateDirectorSpec(spec({ direction_gate: { ...GATE, approvedAt: 20261220 } })), 'DIRECTORSPEC_SCHEMA_INVALID', '/direction_gate/approvedAt');
  red('malformed_input', () => validateDirectorSpec(spec({ direction_gate: { ...GATE, signedBy: 'someone' } })), 'DIRECTORSPEC_SCHEMA_INVALID', '/direction_gate');
  red('malformed_input', () => validateDirectorSpec(spec(), { requireDirectionGate: 'true' }), 'DIRECTORSPEC_INVALID_OPTIONS', '/options/requireDirectionGate');
});

test('④ 串色拦截：镜头级锁定整体替换、快照深冻结、前序镜头色板漂入后序镜头即拒', () => {
  const palette = hex => ({ lighting_mood: { palette_hex: [hex] } });
  const three = compileDirectorSpecToFilmIR(spec({ look_bible: BIBLE_B, shots: [
    { ...shots('S001')[0], look_bible: BIBLE_A, ...palette('#1B2230') }, shots('S002')[0], { ...shots('S003')[0], look_bible: BIBLE_A },
  ] }));
  assert.deepEqual(locked(three, 0).primary, ['#1B2230']);
  assert.deepEqual(locked(three, 1).primary, ['#0E3B2E']);
  assert.deepEqual(locked(three, 2).negativeZones, BIBLE_A.negativeZones);
  assert.notEqual(locked(three, 0), locked(three, 2), '每个镜头拿到自己的快照，不共享同一对象');
  assert.ok(Object.isFrozen(locked(three, 0)) && Object.isFrozen(locked(three, 0).primary) && Object.isFrozen(locked(three, 0).tone));
  red('stale_bleed', () => validateDirectorSpec(spec({ look_bible: BIBLE_B, shots: [shots('S001')[0], { ...shots('S002')[0], ...palette('#1B2230') }] })), 'DIRECTORSPEC_LOOK_BIBLE_PALETTE_DRIFT', '/shots/1/lighting_mood/palette_hex');
  red('stale_bleed', () => validateDirectorSpec(spec({ shots: [shots('S001')[0], { ...shots('S002')[0], look_bible: BIBLE_A, ...palette('#0E3B2E') }] })), 'DIRECTORSPEC_LOOK_BIBLE_PALETTE_DRIFT', '/shots/1/lighting_mood/palette_hex');
  red('stale_bleed', () => validateDirectorSpec(spec({ look_bible: BIBLE_A, shots: [{ ...shots('S001')[0], look_bible: { ...BIBLE_A, primary: ['#0E3B2E'] }, ...palette('#1B2230') }] })), 'DIRECTORSPEC_LOOK_BIBLE_PALETTE_DRIFT', '/shots/0/lighting_mood/palette_hex');
  assert.deepEqual(locked(compileDirectorSpecToFilmIR(spec({ look_bible: BIBLE_A, shots: [{ ...shots('S001')[0], ...palette('#d9a441') }] })), 0).primary, ['#1B2230'], '色值大小写不敏感');
});

test('⑦ 半途报错零残留：失败的编译既不改输入也不留跨调用状态，修正后的结果与一次编好的逐字节一致', () => {
  const palette = hex => ({ lighting_mood: { palette_hex: [hex] } });
  const good = () => spec({ direction_gate: GATE, style_anchor: { frames: frames(8), grade }, look_bible: BIBLE_A, gate_report: report({ verdict: 'pass', checks: HARD_PASS }), shots: [
    { ...shots('S001')[0], look_bible: BIBLE_A, ...palette('#1B2230') }, shots('S002')[0], { ...shots('S003')[0], ...palette('#d9a441') },
  ] });
  const expected = compileDirectorSpecToFilmIR(good()).lockHash;
  let residue = 0;
  for (let round = 0; round < 5; round++) {
    const doc = good();
    doc.shots[2] = { ...doc.shots[2], ...palette('#0E3B2E') };
    const before = JSON.stringify(doc);
    assert.throws(() => compileDirectorSpecToFilmIR(doc), { code: 'DIRECTORSPEC_LOOK_BIBLE_PALETTE_DRIFT' });
    residue += 1;
    assert.equal(JSON.stringify(doc), before, '失败的编译不得改写输入');
    doc.shots[2] = { ...doc.shots[2], ...palette('#d9a441') };
    const after = compileDirectorSpecToFilmIR(doc);
    assert.equal(after.lockHash, expected, `第 ${round + 1} 轮：失败后的编译结果与一次编好的不一致`);
    assert.deepEqual(locked(after, 0).primary, ['#1B2230']);
    assert.deepEqual(locked(after, 1).primary, ['#1B2230']);
    assert.equal(Object.isFrozen(after.extensions[DIRECTOR_SPEC_EXTENSION_NS].look_bible), true);
  }
  // 交替编译两份不同锁定的规格，任何一次的结果都不得带上另一份的色板。
  for (let round = 0; round < 5; round++) {
    assert.deepEqual(locked(compileDirectorSpecToFilmIR(spec({ look_bible: BIBLE_A })), 0).primary, ['#1B2230']);
    assert.deepEqual(locked(compileDirectorSpecToFilmIR(spec({ look_bible: BIBLE_B })), 0).primary, ['#0E3B2E']);
    residue += 2;
  }
  redCount.midway_residue = residue;
});

test('P1-1 镜头级 style_anchor：FilmIR/OTIO 保留、lockHash 变更且深冻结与调用方输入解耦', () => {
  const anchorA = { frames: frames(8), grade };
  const anchorB = { frames: frames(8).map((f, i) => (i === 0 ? { ...f, uri: 'anchors/alt-hero.png', palette: ['#0E3B2E'] } : f)), grade: { ...grade, paletteHex: ['#0E3B2E'] } };
  const baseDoc = spec();
  const basePlan = compileDirectorSpecToFilmIR(baseDoc);
  const baseOtio = compileDirectorSpecToOtio(baseDoc);
  assert.equal(Object.hasOwn(basePlan.shots[0].extensions[DIRECTOR_SPEC_EXTENSION_NS], 'style_anchor'), false);

  const mutableAnchor = structuredClone(anchorA);
  const docA = spec({ shots: [{ ...shots('S001')[0], style_anchor: mutableAnchor }] });
  const planA = compileDirectorSpecToFilmIR(docA);
  const otioA = compileDirectorSpecToOtio(docA);
  mutableAnchor.frames[0].uri = 'anchors/mutated.png';
  mutableAnchor.grade.paletteHex.push('#FFFFFF');

  const shotExtA = planA.shots[0].extensions[DIRECTOR_SPEC_EXTENSION_NS];
  const otioExtA = otioA.tracks.children[0].children[0].metadata[BEIMING_OTIO_NS].extensions[DIRECTOR_SPEC_EXTENSION_NS];
  assert.deepEqual(shotExtA.style_anchor, anchorA);
  assert.deepEqual(otioExtA.style_anchor, anchorA);
  assert.ok(Object.isFrozen(shotExtA.style_anchor) && Object.isFrozen(shotExtA.style_anchor.frames) && Object.isFrozen(shotExtA.style_anchor.frames[0]) && Object.isFrozen(shotExtA.style_anchor.grade));

  const directInput = { shot_id: 'S001', style_anchor: structuredClone(anchorA) };
  const directLock = checkShotLookLock(directInput, { minFrames: 8 }, '/shots/0');
  directInput.style_anchor.frames[0].uri = 'anchors/caller-mutated.png';
  assert.equal(directLock.styleAnchor.frames[0].uri, 'anchors/f1.png');
  assert.ok(Object.isFrozen(directLock.styleAnchor) && Object.isFrozen(directLock.styleAnchor.frames));

  const docB = spec({ shots: [{ ...shots('S001')[0], style_anchor: anchorB }] });
  const planB = compileDirectorSpecToFilmIR(docB);
  const otioB = compileDirectorSpecToOtio(docB);
  assert.notEqual(planA.lockHash, basePlan.lockHash);
  assert.notEqual(planA.lockHash, planB.lockHash);
  assert.notEqual(JSON.stringify(otioA), JSON.stringify(baseOtio));
  assert.notEqual(JSON.stringify(otioA), JSON.stringify(otioB));
});

test('负样本分母：七类负样本全部有真实样本，0 样本即 FAIL', t => {
  const total = CLASSES.reduce((sum, name) => sum + redCount[name], 0);
  for (const name of CLASSES) assert.ok(redCount[name] > 0, `负样本类别 ${name} 为 0 样本，整文件判 FAIL`);
  assert.deepEqual(Object.keys(redCount).sort(), [...CLASSES].sort());
  t.diagnostic(`creative-gate 负样本分母 ${JSON.stringify(redCount)} 合计 ${total}`);
});
