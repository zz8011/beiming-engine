// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import * as kernelBarrel from './index.mjs';
import { CoreError, formatErrorEnvelope } from './errors.mjs';
import { DIRECTOR_SPEC_SCHEMA_PATH, DIRECTOR_SPEC_VERSION, validateDirectorSpec } from './director-spec.mjs';
import {
  DIRECTOR_SPEC_TARGET_ENGINE_VERSION,
  UNSUPPORTED_V2_6_0_SHOT_FIELDS,
  applyConfirmedDirectorSpecDowngrade,
  attachCompatPreflight,
  preflightDirectorSpecCompat,
} from './director-spec-compat.mjs';

let matrixSamples = 0;
let negSamples = 0;

/** 与 Scripter examples[0] 同构的 DirectorSpec v2 基线夹具（无扩展未实现字段）。 */
function scripterBaselineSpec(shot0Extra = {}, shot1Extra = {}) {
  return {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    schema_version: 'beiming.directorspec.v2',
    film_id: 'harbor-lantern-study',
    spec_revision: 1,
    project_title: 'Harbor Lantern Study',
    pack_id: 'commercial_tvc',
    aspect_ratio: '16:9',
    resolution: [1920, 1080],
    fps: 24,
    frame_count: 240,
    total_duration_sec: 10,
    story_digest_sha256: '3cd46429199a081993847c01e6532ad27e3a8c34571cbeb2bfdf2f34d6d8542e',
    shots: [
      {
        shot_id: 'S001',
        scene_number: 1,
        beat_id: 'B001',
        beat_title: 'Opening Hook',
        narrative_intent: 'HOOK',
        duration_sec: 6,
        in_frame: 0,
        out_frame: 144,
        duration_frames: 144,
        visual_prompt: 'Opening Hook — Rain beads on brass compass glass.',
        dialogue_lines: [{ character: 'LIN', text: 'Hold steady and listen to the harbor bell.' }],
        optics: { focal_length_mm: 85, aperture_f: 2.0, camera_rig: 'dolly' },
        lighting_mood: { key_fill_ratio: '2:1', color_temp_k: 4300, palette_hex: ['#1B2230', '#D9A441'], contrast_curve: 'hard_high' },
        spatial_constraints: { required_3d_assets: [], blocking_zone: 'center', render_tier: 'proxy_l1_animatic', ref_class: 'l1_blockout' },
        ...shot0Extra,
      },
      {
        shot_id: 'S002',
        scene_number: 2,
        beat_id: 'B002',
        beat_title: 'Lantern Payoff',
        narrative_intent: 'PAYOFF',
        duration_sec: 4,
        in_frame: 144,
        out_frame: 240,
        duration_frames: 96,
        visual_prompt: 'Lantern Payoff — Warm lantern light cuts through sea mist.',
        dialogue_lines: [{ character: 'LIN', text: 'We are clear.' }],
        optics: { focal_length_mm: 50, aperture_f: 5.6, camera_rig: 'crane' },
        lighting_mood: { key_fill_ratio: '2:1', color_temp_k: 5600, palette_hex: ['#1E2A38', '#FFF4D6'], contrast_curve: 'neutral_linear' },
        spatial_constraints: { required_3d_assets: [], blocking_zone: 'center', render_tier: 'proxy_l1_animatic', ref_class: 'l1_blockout' },
        ...shot1Extra,
      },
    ],
    appendix_anchors: ['Verified indoor lighting rig.'],
  };
}

function makeConfirmation(findings, overrides = {}) {
  return {
    targetEngineVersion: DIRECTOR_SPEC_TARGET_ENGINE_VERSION,
    confirmedBy: 'director.lin',
    confirmedAt: '2027-01-02T07:00:00.000Z',
    reason: 'Commercial delivery locked on beiming-engine@2.6.0; director approved downgrade.',
    approvals: findings.map(f => ({
      shotIndex: f.shotIndex,
      shotId: f.shotId,
      field: f.field,
      downgradeOption: f.downgradeOptions[0].id,
    })),
    ...overrides,
  };
}

function assertCoreError(fn, expectedCode) {
  let caught;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  assert.ok(caught instanceof CoreError, `预期抛出 CoreError，实际收到 ${caught?.constructor?.name ?? caught}`);
  if (expectedCode) assert.equal(caught.code, expectedCode);
  return caught;
}

test('00. 导出常量与 barrel 对齐：targetEngineVersion=2.6.0 且不支持字段锁定', () => {
  assert.equal(DIRECTOR_SPEC_TARGET_ENGINE_VERSION, '2.6.0');
  assert.deepEqual(UNSUPPORTED_V2_6_0_SHOT_FIELDS, ['cut_intent', 'shared_clock_group']);
  assert.ok(Object.isFrozen(UNSUPPORTED_V2_6_0_SHOT_FIELDS));
  assert.equal(kernelBarrel.DIRECTOR_SPEC_TARGET_ENGINE_VERSION, '2.6.0');
  assert.equal(kernelBarrel.preflightDirectorSpecCompat, preflightDirectorSpecCompat);
  assert.equal(kernelBarrel.applyConfirmedDirectorSpecDowngrade, applyConfirmedDirectorSpecDowngrade);
});

test('01. 4 行对照矩阵 Row 1（无新增字段）：预检兼容、严格校验通过、空降级被拒', () => {
  const spec = scripterBaselineSpec();
  const report = preflightDirectorSpecCompat(spec);
  assert.equal(report.compatible, true);
  assert.equal(report.targetEngineVersion, '2.6.0');
  assert.equal(report.schemaVersion, DIRECTOR_SPEC_VERSION);
  assert.equal(report.requiresExplicitHumanConfirmation, false);
  assert.deepEqual(report.findings, []);

  const validated = validateDirectorSpec(spec);
  assert.equal(validated.shots.length, 2);

  assertCoreError(
    () => applyConfirmedDirectorSpecDowngrade(spec, makeConfirmation([])),
    'DIRECTORSPEC_DOWNGRADE_NOT_REQUIRED',
  );
  matrixSamples += 1;
});

test('02. 4 行对照矩阵 Row 2（cut_intent=hard_cut）：fail-closed 拒收 + 显式确认后留痕降级通过严格 Schema', () => {
  const spec = scripterBaselineSpec({ cut_intent: 'hard_cut' });
  const before = JSON.stringify(spec);

  const report = preflightDirectorSpecCompat(spec);
  assert.equal(report.compatible, false);
  assert.equal(report.requiresExplicitHumanConfirmation, true);
  assert.equal(report.targetEngineVersion, '2.6.0');
  assert.equal(report.findings.length, 1);
  const [f] = report.findings;
  assert.equal(f.shotIndex, 0);
  assert.equal(f.shotId, 'S001');
  assert.equal(f.instancePath, '/shots/0/cut_intent');
  assert.equal(f.field, 'cut_intent');
  assert.equal(f.value, 'hard_cut');
  assert.ok(f.reason.includes('2.6.0'));
  assert.ok(Array.isArray(f.downgradeOptions) && f.downgradeOptions.length >= 1);
  assert.equal(f.downgradeOptions[0].semanticLoss, false);

  const err = assertCoreError(() => validateDirectorSpec(spec), 'DIRECTORSPEC_SCHEMA_INVALID');
  assert.equal(err.httpStatus, 400);
  assert.equal(err.details?.compatPreflight?.compatible, false);
  assert.equal(err.details?.compatPreflight?.findings?.length, 1);
  assert.equal(err.toJSON().details?.compatPreflight?.findings?.[0]?.field, 'cut_intent');

  const res = applyConfirmedDirectorSpecDowngrade(spec, makeConfirmation(report.findings));
  assert.equal(JSON.stringify(spec), before, '入参原件不得被变异');
  assert.equal(res.targetEngineVersion, '2.6.0');
  assert.equal(res.originalSpec.shots[0].cut_intent, 'hard_cut');
  assert.equal(Object.hasOwn(res.downgradedSpec.shots[0], 'cut_intent'), false);
  assert.match(res.originalSha256, /^[0-9a-f]{64}$/);
  assert.match(res.downgradedSha256, /^[0-9a-f]{64}$/);
  assert.notEqual(res.originalSha256, res.downgradedSha256);
  assert.equal(res.downgradeRecord.confirmedBy, 'director.lin');
  assert.equal(res.downgradeRecord.removedEntries.length, 1);
  assert.equal(res.downgradeRecord.removedEntries[0].field, 'cut_intent');
  assert.doesNotThrow(() => validateDirectorSpec(res.downgradedSpec));
  matrixSamples += 1;
});

test('03. 4 行对照矩阵 Row 3（shared_clock_group=portal_cli_01）：fail-closed 拒收 + 明确警告不保留共享时钟语义', () => {
  const spec = scripterBaselineSpec({ shared_clock_group: 'portal_cli_01' });

  const report = preflightDirectorSpecCompat(spec);
  assert.equal(report.compatible, false);
  assert.equal(report.findings.length, 1);
  const [f] = report.findings;
  assert.equal(f.shotIndex, 0);
  assert.equal(f.shotId, 'S001');
  assert.equal(f.instancePath, '/shots/0/shared_clock_group');
  assert.equal(f.field, 'shared_clock_group');
  assert.equal(f.value, 'portal_cli_01');
  assert.equal(f.downgradeOptions[0].semanticLoss, true);
  assert.match(f.downgradeOptions[0].summary, /不会保留共享时钟/);

  const err = assertCoreError(() => validateDirectorSpec(spec), 'DIRECTORSPEC_SCHEMA_INVALID');
  assert.equal(err.details?.compatPreflight?.findings?.[0]?.field, 'shared_clock_group');

  const res = applyConfirmedDirectorSpecDowngrade(spec, makeConfirmation(report.findings));
  assert.equal(res.originalSpec.shots[0].shared_clock_group, 'portal_cli_01');
  assert.equal(Object.hasOwn(res.downgradedSpec.shots[0], 'shared_clock_group'), false);
  assert.equal(res.downgradeRecord.removedEntries[0].semanticLoss, true);
  assert.doesNotThrow(() => validateDirectorSpec(res.downgradedSpec));
  matrixSamples += 1;
});

test('04. 4 行对照矩阵 Row 4（cut_intent=portal_occlusion + shared_clock_group=portal_cli_01）：双字段联合拒收与全量确认降级', () => {
  const spec = scripterBaselineSpec({
    cut_intent: 'portal_occlusion',
    shared_clock_group: 'portal_cli_01',
  });

  const report = preflightDirectorSpecCompat(spec);
  assert.equal(report.compatible, false);
  assert.equal(report.findings.length, 2);
  assert.deepEqual(report.findings.map(f => f.field), ['cut_intent', 'shared_clock_group']);
  assert.equal(report.findings[0].downgradeOptions[0].semanticLoss, true);
  assert.match(report.findings[0].downgradeOptions[0].summary, /遮挡切镜/);
  assert.equal(report.findings[1].downgradeOptions[0].semanticLoss, true);
  assert.match(report.findings[1].downgradeOptions[0].summary, /共享时钟/);

  const err = assertCoreError(() => validateDirectorSpec(spec), 'DIRECTORSPEC_SCHEMA_INVALID');
  assert.equal(err.details?.compatPreflight?.findings?.length, 2);

  const res = applyConfirmedDirectorSpecDowngrade(spec, makeConfirmation(report.findings));
  assert.equal(res.originalSpec.shots[0].cut_intent, 'portal_occlusion');
  assert.equal(res.originalSpec.shots[0].shared_clock_group, 'portal_cli_01');
  assert.equal(Object.hasOwn(res.downgradedSpec.shots[0], 'cut_intent'), false);
  assert.equal(Object.hasOwn(res.downgradedSpec.shots[0], 'shared_clock_group'), false);
  assert.equal(res.downgradeRecord.removedEntries.length, 2);
  assert.doesNotThrow(() => validateDirectorSpec(res.downgradedSpec));
  matrixSamples += 1;
});

test('05. 反放宽守卫：schema additionalProperties=false 零放宽，无关未知键 foo_bar 始终拒收且不可降级', () => {
  const rawSchema = JSON.parse(readFileSync(DIRECTOR_SPEC_SCHEMA_PATH, 'utf8'));
  assert.equal(rawSchema.additionalProperties, false);
  assert.equal(rawSchema.$defs.shot.additionalProperties, false);
  assert.equal(Object.hasOwn(rawSchema.$defs.shot.properties, 'cut_intent'), false);
  assert.equal(Object.hasOwn(rawSchema.$defs.shot.properties, 'shared_clock_group'), false);

  const onlyUnknown = scripterBaselineSpec({ foo_bar: 'unexpected' });
  assert.equal(preflightDirectorSpecCompat(onlyUnknown).compatible, true);
  const errOnly = assertCoreError(() => validateDirectorSpec(onlyUnknown), 'DIRECTORSPEC_SCHEMA_INVALID');
  assert.equal(errOnly.details, undefined);
  negSamples += 1;

  const mixed = scripterBaselineSpec({ cut_intent: 'hard_cut', foo_bar: 'must_stay_rejected' });
  const report = preflightDirectorSpecCompat(mixed);
  assert.equal(report.findings.length, 1);
  assertCoreError(
    () => applyConfirmedDirectorSpecDowngrade(mixed, makeConfirmation(report.findings)),
    'DIRECTORSPEC_SCHEMA_INVALID',
  );
  negSamples += 1;
});

test('06. 原型链安全与健壮性：继承属性/__proto__/constructor 不误判，非数组 shots 不误吞', () => {
  const proto = { cut_intent: 'hard_cut', shared_clock_group: 'leaked_proto' };
  const inheritedShot = Object.create(proto);
  inheritedShot.shot_id = 'S001';
  inheritedShot.duration_sec = 2;
  const specWithInherited = { ...scripterBaselineSpec(), shots: [inheritedShot] };
  const report = preflightDirectorSpecCompat(specWithInherited);
  assert.equal(report.compatible, true);
  assert.deepEqual(report.findings, []);
  negSamples += 1;

  for (const badSpec of [null, undefined, 'str', 42, [], { shots: null }, { shots: 'bad' }, { shots: [null, 'x'] }]) {
    const r = preflightDirectorSpecCompat(badSpec);
    assert.equal(r.compatible, true);
    assert.deepEqual(r.findings, []);
    negSamples += 1;
  }
});

test('07. 确认契约负测：缺失 confirmedBy/confirmedAt/reason、部分批准、选项非法与非 2.6.0 目标版本均 fail-closed', () => {
  const row4 = scripterBaselineSpec({ cut_intent: 'portal_occlusion', shared_clock_group: 'portal_cli_01' });
  const report = preflightDirectorSpecCompat(row4);

  for (const badTarget of ['2.5.0', '2.7.0', '3.0.0', '', null, 2.6]) {
    assertCoreError(() => preflightDirectorSpecCompat(row4, { targetEngineVersion: badTarget }), 'DIRECTORSPEC_UNSUPPORTED_TARGET_ENGINE');
    assertCoreError(() => applyConfirmedDirectorSpecDowngrade(row4, makeConfirmation(report.findings, { targetEngineVersion: badTarget })), 'DIRECTORSPEC_UNSUPPORTED_TARGET_ENGINE');
    negSamples += 1;
  }

  for (const badConfirm of [
    null,
    'yes',
    makeConfirmation(report.findings, { confirmedBy: '' }),
    makeConfirmation(report.findings, { confirmedBy: '   ' }),
    makeConfirmation(report.findings, { confirmedAt: '' }),
    makeConfirmation(report.findings, { confirmedAt: 'not-a-timestamp' }),
    makeConfirmation(report.findings, { confirmedAt: '2027-01-02' }),
    makeConfirmation(report.findings, { reason: '' }),
    makeConfirmation(report.findings, { reason: '   ' }),
    makeConfirmation(report.findings, { approvals: 'not-an-array' }),
    makeConfirmation([report.findings[0]]), // 部分批准：仅批 1/2
    makeConfirmation(report.findings, {
      approvals: report.findings.map(f => ({ shotIndex: f.shotIndex, shotId: 'WRONG_ID', field: f.field, downgradeOption: f.downgradeOptions[0].id })),
    }),
    makeConfirmation(report.findings, {
      approvals: report.findings.map(f => ({ shotIndex: f.shotIndex, shotId: f.shotId, field: f.field, downgradeOption: 'invalid_option' })),
    }),
    makeConfirmation(report.findings, {
      approvals: [
        ...makeConfirmation(report.findings).approvals,
        { shotIndex: 0, shotId: 'S001', field: 'cut_intent', downgradeOption: report.findings[0].downgradeOptions[0].id },
      ],
    }),
  ]) {
    assertCoreError(() => applyConfirmedDirectorSpecDowngrade(row4, badConfirm), 'DIRECTORSPEC_DOWNGRADE_CONFIRMATION_INVALID');
    negSamples += 1;
  }
});

test('08. 并发稳定性与不可变性：并发执行多组降级产出确定性 SHA-256 且零跨请求污染', async () => {
  const specs = [
    scripterBaselineSpec({ cut_intent: 'hard_cut' }),
    scripterBaselineSpec({ shared_clock_group: 'portal_cli_01' }),
    scripterBaselineSpec({ cut_intent: 'portal_occlusion', shared_clock_group: 'portal_cli_01' }),
  ];
  const baselineSnapshots = specs.map(s => JSON.stringify(s));
  const results = await Promise.all(
    Array.from({ length: 12 }, (_, idx) => Promise.resolve().then(() => {
      const spec = specs[idx % specs.length];
      const preflight = preflightDirectorSpecCompat(spec);
      return applyConfirmedDirectorSpecDowngrade(spec, makeConfirmation(preflight.findings));
    })),
  );
  for (let i = 0; i < 3; i++) {
    assert.equal(JSON.stringify(specs[i]), baselineSnapshots[i]);
    const group = results.filter((_, idx) => idx % 3 === i);
    for (const r of group) {
      assert.equal(r.originalSha256, group[0].originalSha256);
      assert.equal(r.downgradedSha256, group[0].downgradedSha256);
      assert.ok(Object.isFrozen(r));
      assert.ok(Object.isFrozen(r.downgradeRecord));
      assert.ok(Object.isFrozen(r.downgradedSpec));
    }
  }
});

const COMPAT_MODULE_URL = new URL('./director-spec-compat.mjs', import.meta.url).href;

function downgradeOutcome(spec, confirmation, options) {
  try {
    return { accepted: true, sha: applyConfirmedDirectorSpecDowngrade(spec, confirmation, options).downgradedSha256 };
  } catch (err) {
    return { accepted: false, code: err?.code ?? null, name: err?.constructor?.name ?? null };
  }
}

/** 全新模块图里只导入 director-spec-compat.mjs，逐条执行确认降级并取回每条结果。 */
function runStandaloneDowngrades(cases) {
  const script = [
    `const compat = await import(${JSON.stringify(COMPAT_MODULE_URL)});`,
    'const outcomes = [];',
    `for (const [spec, confirmation, options] of ${JSON.stringify(cases)}) {`,
    '  let outcome;',
    '  try {',
    '    outcome = { accepted: true, sha: compat.applyConfirmedDirectorSpecDowngrade(spec, confirmation, options).downgradedSha256 };',
    '  } catch (err) {',
    '    outcome = { accepted: false, code: err?.code ?? null, name: err?.constructor?.name ?? null };',
    '  }',
    '  outcomes.push(outcome);',
    '}',
    "process.stdout.write(JSON.stringify(outcomes) + '\\n');",
  ].join('\n');
  const run = spawnSync(process.execPath, ['--input-type=module', '--eval', script], { encoding: 'utf8', timeout: 60_000 });
  assert.equal(run.error, undefined, `独立导入子进程异常：${run.error?.message}`);
  assert.equal(run.signal, null, `独立导入子进程被信号 ${run.signal} 终止：\n${run.stderr}`);
  assert.equal(run.status, 0, `独立导入子进程退出码 ${run.status}：\n${run.stderr}`);
  return JSON.parse(run.stdout);
}

test('10. 独立导入等价（Codex P2 #1）：只导入 director-spec-compat.mjs 时确认降级同样走完整 validateDirectorSpec 与 options', () => {
  const hybrid = refClass => ({ required_3d_assets: [], blocking_zone: 'center', render_tier: 'hybrid_l1_ref', ref_class: refClass });
  const withCutIntent = (shot0Extra = {}, mutate = () => {}) => {
    const spec = scripterBaselineSpec({ cut_intent: 'hard_cut', ...shot0Extra });
    mutate(spec);
    return spec;
  };
  const cases = [
    ['l3-hero', withCutIntent({ spatial_constraints: hybrid('l3_hero') }), { allowHybridTier: true }, 'DIRECTORSPEC_L3_HERO_BLOCKED'],
    ['hybrid-disabled', withCutIntent({ spatial_constraints: hybrid('l1_blockout') }), {}, 'DIRECTORSPEC_HYBRID_TIER_DISABLED'],
    ['hybrid-allowed', withCutIntent({ spatial_constraints: hybrid('l1_blockout') }), { allowHybridTier: true }, null],
    ['story-digest', withCutIntent(), { storyContent: 'A different story that no longer matches the digest.' }, 'DIRECTORSPEC_STORY_DIGEST_MISMATCH'],
    ['shot-id-case-collision', withCutIntent({}, spec => { spec.shots[1].shot_id = 's001'; }), {}, 'DIRECTORSPEC_SHOT_ID_COLLISION'],
    ['frame-continuity', withCutIntent({}, spec => { spec.shots[1].duration_sec = 3; }), {}, 'DIRECTORSPEC_FRAME_CONTINUITY_ERROR'],
    ['invalid-options', withCutIntent(), { tierBackends: [] }, 'DIRECTORSPEC_INVALID_OPTIONS'],
    ['baseline', withCutIntent(), {}, null],
  ].map(([name, spec, options, expectedCode]) => ({
    name,
    spec,
    options,
    expectedCode,
    confirmation: makeConfirmation(preflightDirectorSpecCompat(spec).findings),
  }));

  const standalone = runStandaloneDowngrades(cases.map(c => [c.spec, c.confirmation, c.options]));
  assert.equal(standalone.length, cases.length);
  cases.forEach((c, i) => {
    if (c.expectedCode) {
      assert.equal(standalone[i].accepted, false, `${c.name}：独立导入不得放行`);
      assert.equal(standalone[i].code, c.expectedCode, `${c.name}：独立导入必须抛 ${c.expectedCode}`);
    } else {
      assert.equal(standalone[i].accepted, true, `${c.name}：独立导入应通过完整校验，实际 ${JSON.stringify(standalone[i])}`);
    }
    assert.deepEqual(standalone[i], downgradeOutcome(c.spec, c.confirmation, c.options), `${c.name}：独立导入须与已加载 director-spec.mjs 的结果逐字段一致`);
  });
  negSamples += cases.filter(c => c.expectedCode).length;
});

const SENSITIVE_KEY = 'password';
const LEAK_PASSWORD = 'top-secret-password-999';
const LEAK_API_KEY = 'sk-live-secret-888';
const credentialBearingValue = () => ({ [SENSITIVE_KEY]: LEAK_PASSWORD, apiKey: LEAK_API_KEY });

test('11. 脱敏负测（Codex P2 #2）：含凭据的非法 cut_intent / shared_clock_group 值在预检报告、错误序列化与降级留痕里只以脱敏标记出现', () => {
  const leaks = [LEAK_PASSWORD, LEAK_API_KEY];
  const assertNoLeak = (label, text) => {
    for (const leak of leaks) assert.equal(text.includes(leak), false, `${label} 泄漏明文凭据`);
    negSamples += 1;
  };
  const assertRedacted = (label, text) => {
    assertNoLeak(label, text);
    assert.ok(text.includes('[已脱敏]'), `${label} 应呈现脱敏标记`);
  };

  const spec = scripterBaselineSpec({ cut_intent: credentialBearingValue(), shared_clock_group: credentialBearingValue() });
  const original = JSON.stringify(spec);

  const report = preflightDirectorSpecCompat(spec);
  assert.equal(report.findings.length, 2);
  assert.deepEqual(report.findings.map(f => f.value), [1, 2].map(() => ({ [SENSITIVE_KEY]: '[已脱敏]', apiKey: '[已脱敏]' })));
  for (const [i, label] of ['预检报告整体', 'findings[0].reason', 'findings[1].reason'].entries()) {
    assertRedacted(label, i === 0 ? JSON.stringify(report) : report.findings[i - 1].reason);
  }
  assert.equal(JSON.stringify(spec), original, '脱敏只作用于报告副本，入参原件不得被改写');
  assert.ok(original.includes(LEAK_API_KEY), '样本非空：入参原件里确实带着明文凭据');

  const err = assertCoreError(() => validateDirectorSpec(spec), 'DIRECTORSPEC_SCHEMA_INVALID');
  assert.equal(err.details.compatPreflight.findings.length, 2);
  assertRedacted('CoreError.toJSON()', JSON.stringify(err.toJSON()));
  assertRedacted('error.details', JSON.stringify(err.details));
  assertNoLeak('CoreError.message', err.message);
  assertRedacted('formatErrorEnvelope()', JSON.stringify(formatErrorEnvelope('item4433-redaction', [err])));

  const res = applyConfirmedDirectorSpecDowngrade(spec, makeConfirmation(report.findings));
  assertRedacted('downgradeRecord 留痕', JSON.stringify(res.downgradeRecord));
  assert.equal(res.originalSpec.shots[0].cut_intent[SENSITIVE_KEY], LEAK_PASSWORD, 'originalSpec 是调用方自己的文档，原样冻结返回');

  // 错误序列化边界不信任传入方：手工塞进未脱敏报告，toJSON() 与 details 也只出脱敏版
  const forged = attachCompatPreflight(new CoreError({ code: 'DIRECTORSPEC_SCHEMA_INVALID', path: '/shots/0/cut_intent' }), {
    compatible: false,
    findings: [{ field: 'cut_intent', value: credentialBearingValue(), reason: `收到 ${JSON.stringify(credentialBearingValue())}` }],
  });
  assertRedacted('手工挂载的报告 toJSON()', JSON.stringify(forged.toJSON()));
  assertRedacted('手工挂载的报告 details', JSON.stringify(forged.details));
});

// 分母守卫必须排在文件最后：它统计的是前面各用例累加进 matrixSamples / negSamples 的样本数。
test('09. 样本分母守卫：4 行矩阵与负测样本均非零', (t) => {
  assert.equal(matrixSamples, 4, `4 行矩阵样本必须为 4，实测=${matrixSamples}`);
  assert.ok(negSamples >= 25, `负测样本不足：${negSamples}`);
  t.diagnostic(`compat_matrix_samples=${matrixSamples} compat_neg_samples=${negSamples}`);
});
