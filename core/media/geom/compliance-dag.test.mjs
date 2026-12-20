// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { sha256Hex } from './compliance-dag.mjs';
import {
  COMPLIANCE_STAGES, MeshComplianceError, advanceComplianceDag, buildGltfpackArgs,
  canonicalHash, canonicalJson, createComplianceDag, evaluateGltfValidatorReport,
  planDeterministicLods, validateMeshoptLodPlan,
} from './index.mjs';

let samplesChecked = 0;
const checkSample = (condition, label) => { samplesChecked++; assert.ok(condition, label); };
const assertSampleFloor = count => assert.ok(count >= 6, `真实样本分母不足：samples_checked=${count} < 6`);
const cleanReport = () => ({
  issues: { numErrors: 0, numWarnings: 0, numHints: 0, numInfos: 0, messages: [] },
  bounds: { min: [-1, -1, -1], max: [1, 1, 1] },
});

function buildHappyChain() {
  const lodPlan = planDeterministicLods({ budgets: [12000, 6000, 2500], maxErrors: [0, 0.01, 0.03] });
  const gate = evaluateGltfValidatorReport(cleanReport(), { bounds: { min: [-2, -2, -2], max: [2, 2, 2] } });
  let state = createComplianceDag({ assetId: 'asset/crate', source: { uri: 'crate.gltf', bytes: 4096 } });
  state = advanceComplianceDag(state, 'ingest', { assetId: 'asset/crate' });
  state = advanceComplianceDag(state, 'topology_sanitize', { degenerateRemoved: 2, nonManifoldEdges: 0 });
  state = advanceComplianceDag(state, 'lod_simplify_plan', { valid: lodPlan.valid, lods: lodPlan.lods });
  state = advanceComplianceDag(state, 'gltf_validate', gate);
  return advanceComplianceDag(state, 'seal_artifact', { gateStatus: 'PASS', artifactHash: canonicalHash(lodPlan.lods) });
}

test('canonicalJson 键序无关且拒绝 NaN/Inf 与循环引用', () => {
  assert.equal(canonicalJson({ b: 1, a: [2, 3] }), '{"a":[2,3],"b":1}');
  assert.equal(canonicalHash({ a: 1, b: 2 }), canonicalHash({ b: 2, a: 1 }));
  assert.throws(() => canonicalJson({ x: NaN }), MeshComplianceError);
  assert.throws(() => canonicalJson({ x: Infinity }), MeshComplianceError);
  const cyclic = {}; cyclic.self = cyclic;
  assert.throws(() => canonicalJson(cyclic), MeshComplianceError);
});

test('合法全链不可逆推进并产出深度冻结 sealed 报告', () => {
  const sealedState = buildHappyChain();
  assert.deepEqual(sealedState.receipts.map(r => r.stage), COMPLIANCE_STAGES);
  assert.equal(sealedState.sealed.stageCount, 5);
  assert.match(sealedState.sealed.sealHash, /^[0-9a-f]{64}$/);
  assert.ok(Object.isFrozen(sealedState) && Object.isFrozen(sealedState.sealed) && Object.isFrozen(sealedState.receipts[0]));
  checkSample(sealedState.sealed !== null, '全链封存样本');
});

test('跳步、逆序、重放与封存后推进均抛不可逆门禁错误', () => {
  const base = createComplianceDag({ assetId: 'a', source: 'v1' });
  const ingested = advanceComplianceDag(base, 'ingest', {});
  assert.throws(() => advanceComplianceDag(base, 'topology_sanitize', {}), { code: 'INVALID_STAGE_TRANSITION' });
  assert.throws(() => advanceComplianceDag(ingested, 'lod_simplify_plan', { valid: true }), { code: 'INVALID_STAGE_TRANSITION' });
  assert.throws(() => advanceComplianceDag(ingested, 'ingest', {}), { code: 'INVALID_STAGE_TRANSITION' });
  assert.throws(() => advanceComplianceDag(buildHappyChain(), 'ingest', {}), { code: 'ALREADY_SEALED' });
  checkSample(true, '跳步/逆序拦截样本');
});

test('篡改上游阶段哈希或携带未验证产物晋升必抛门禁错误', () => {
  const ingested = advanceComplianceDag(createComplianceDag({ assetId: 'a', source: 'v1' }), 'ingest', { ok: 1 });
  const forged = { ...ingested, receipts: [{ ...ingested.receipts[0], inputHash: 'f'.repeat(64) }] };
  assert.throws(() => advanceComplianceDag(forged, 'topology_sanitize', {}), { code: 'STATE_TAMPERED' });
  const forgedSig = { ...ingested, receipts: [{ ...ingested.receipts[0], signature: '0'.repeat(64) }] };
  assert.throws(() => advanceComplianceDag(forgedSig, 'topology_sanitize', {}), { code: 'STATE_TAMPERED' });
  const sanitized = advanceComplianceDag(ingested, 'topology_sanitize', {});
  assert.throws(() => advanceComplianceDag(sanitized, 'lod_simplify_plan', { valid: false }), { code: 'UNVERIFIED_PROMOTION' });
  const planned = advanceComplianceDag(sanitized, 'lod_simplify_plan', { valid: true });
  assert.throws(() => advanceComplianceDag(planned, 'gltf_validate', { status: 'FAIL' }), { code: 'UNVERIFIED_PROMOTION' });
  checkSample(true, '篡改哈希与未验证晋升拦截样本');
});

test('meshoptimizer LOD 阶梯：合法通过，超面数预算/非法 error/退化面/非流形边必 FAIL', () => {
  const good = planDeterministicLods({ budgets: [10000, 5000, 2000], maxErrors: [0, 0.01, 0.05] });
  assert.equal(good.valid, true);
  checkSample(good.valid, '合法 LOD 阶梯');
  const overBudget = validateMeshoptLodPlan({ lods: [
    { level: 0, triangleBudget: 5000, maxError: 0, vertexCacheTarget: 32, overdrawThreshold: 1.2, degenerateTriangles: 0, nonManifoldEdges: 0 },
    { level: 1, triangleBudget: 6000, maxError: 0.02, vertexCacheTarget: 32, overdrawThreshold: 1.2, degenerateTriangles: 0, nonManifoldEdges: 0 },
  ] });
  assert.equal(overBudget.valid, false);
  checkSample(!overBudget.valid, '超三角面预算拦截');
  for (const badError of [NaN, Infinity, -0.01, 1.0]) {
    const bad = validateMeshoptLodPlan({ lods: [
      { level: 0, triangleBudget: 1000, maxError: badError, vertexCacheTarget: 32, overdrawThreshold: 1.2, degenerateTriangles: 0, nonManifoldEdges: 0 },
    ] });
    assert.equal(bad.valid, false, `maxError=${badError} 必须 FAIL`);
    checkSample(!bad.valid, '非法 maxError 拦截');
  }
  const dirtyMesh = validateMeshoptLodPlan({ lods: [
    { level: 0, triangleBudget: 1000, maxError: 0, vertexCacheTarget: 8, overdrawThreshold: NaN, degenerateTriangles: 3, nonManifoldEdges: 1 },
  ] });
  assert.equal(dirtyMesh.valid, false);
  assert.equal(dirtyMesh.errors.length, 4);
  checkSample(!dirtyMesh.valid, '退化面/非流形边/缓存/过绘制拦截');
});

test('gltfpack CLI 参数构造器确定性输出并拒绝注入字符与越界参数', () => {
  const args = buildGltfpackArgs({ input: 'assets/crate.gltf', output: 'out/crate_lod1.glb', triangleBudget: 5000, maxError: 0.01 });
  assert.deepEqual(args, ['-i', 'assets/crate.gltf', '-o', 'out/crate_lod1.glb', '-st', '5000', '-se', '0.01']);
  assert.ok(Object.isFrozen(args));
  checkSample(args[5] === '5000', '合法 CLI 参数样本');
  const badPaths = ['a.gltf; rm -rf /', '$(touch pwn).gltf', '`id`.gltf', 'a"b.gltf', "a'b.gltf", 'a\nb.gltf', '-flag.gltf', '/etc/passwd', '../escape.gltf', 'a/b/../c.gltf'];
  for (const input of badPaths) {
    assert.throws(() => buildGltfpackArgs({ input, output: 'out.glb', triangleBudget: 1000, maxError: 0 }), { code: 'UNSAFE_TOOL_ARG' });
    checkSample(true, `拒绝注入路径 ${JSON.stringify(input)}`);
  }
  assert.throws(() => buildGltfpackArgs({ input: 'a.gltf', output: 'o.glb', triangleBudget: 0, maxError: 0 }), { code: 'INVALID_LOD_ARG' });
  assert.throws(() => buildGltfpackArgs({ input: 'a.gltf', output: 'o.glb', triangleBudget: 10, maxError: NaN }), { code: 'INVALID_LOD_ARG' });
});

test('glTF-Validator 零容错门禁：numErrors>0、缺 issues、非法 JSON、篡改或越界必 FAIL', () => {
  const clean = cleanReport();
  assert.equal(evaluateGltfValidatorReport(clean).status, 'PASS');
  assert.equal(evaluateGltfValidatorReport(JSON.stringify(clean)).status, 'PASS');
  checkSample(true, '干净 glTF 报告放行');

  const withError = cleanReport(); withError.issues.numErrors = 1;
  const errVerdict = evaluateGltfValidatorReport(withError);
  assert.equal(errVerdict.status, 'FAIL'); assert.ok(errVerdict.violations.includes('ERRORS_PRESENT'));
  checkSample(errVerdict.status === 'FAIL', 'numErrors>0 拦截');

  assert.ok(evaluateGltfValidatorReport({}).violations.includes('MISSING_ISSUES'));
  assert.ok(evaluateGltfValidatorReport('{bad json').violations.includes('INVALID_JSON'));
  checkSample(true, '缺 issues 与非法 JSON 拦截');

  const noisy = cleanReport(); noisy.issues.numWarnings = 2; noisy.issues.numHints = 1;
  const noisyVerdict = evaluateGltfValidatorReport(noisy, { maxWarnings: 2, maxHints: 1 });
  assert.equal(noisyVerdict.status, 'FAIL');
  assert.deepEqual(noisyVerdict.violations, ['REPORT_COUNT_MISMATCH:numWarnings', 'REPORT_COUNT_MISMATCH:numHints']);
  checkSample(noisyVerdict.status === 'FAIL', '计数与 messages 双向不一致拦截');

  const budgetNoisy = cleanReport(); budgetNoisy.issues.numWarnings = 2; budgetNoisy.issues.numHints = 1;
  budgetNoisy.issues.messages = [{ severity: 1 }, { severity: 1 }, { severity: 3 }];
  const budgetVerdict = evaluateGltfValidatorReport(budgetNoisy, { maxWarnings: 1, maxHints: 0 });
  assert.deepEqual(budgetVerdict.violations, ['WARNINGS_EXCEEDED', 'HINTS_EXCEEDED']);
  checkSample(budgetVerdict.status === 'FAIL', '告警/提示预算拦截');

  const tampered = cleanReport(); tampered.issues.messages = [{ severity: 0, message: '隐藏错误' }];
  const tamperedHash = evaluateGltfValidatorReport(clean, { expectedHash: 'a'.repeat(64) });
  assert.ok(evaluateGltfValidatorReport(tampered).violations.includes('REPORT_COUNT_MISMATCH:numErrors'));
  assert.ok(tamperedHash.violations.includes('REPORT_HASH_MISMATCH'));
  checkSample(true, '篡改报告拦截');

  const oob = cleanReport(); oob.bounds.max[1] = 5;
  const oobVerdict = evaluateGltfValidatorReport(oob, { bounds: { min: [-2, -2, -2], max: [2, 2, 2] } });
  assert.ok(oobVerdict.violations.includes('BOUNDS_OUT_OF_RANGE'));
  checkSample(oobVerdict.status === 'FAIL', '越界几何边界拦截');
});

test('纯 JS SHA-256 与 FIPS/node:crypto 标准向量逐字节一致', () => {
  const vectors = ['', 'abc', '北冥-engine-🚀', 'a'.repeat(55), 'a'.repeat(56), 'a'.repeat(64), 'a'.repeat(1000)];
  for (const v of vectors) {
    const expected = createHash('sha256').update(v).digest('hex');
    assert.equal(sha256Hex(v), expected);
    assert.equal(canonicalHash(v), createHash('sha256').update(JSON.stringify(v)).digest('hex'));
    checkSample(true, 'SHA-256 向量一致');
  }
  assert.equal(sha256Hex('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
});

test('克隆合法状态替换 assetId 继续推进立即抛 STATE_TAMPERED', () => {
  const base = advanceComplianceDag(createComplianceDag({ assetId: 'asset/a', source: 's' }), 'ingest', { ok: 1 });
  const cloned = { ...base, assetId: 'asset/evil', receipts: base.receipts.map(r => ({ ...r })) };
  assert.throws(() => advanceComplianceDag(cloned, 'topology_sanitize', {}), { code: 'STATE_TAMPERED' });
  checkSample(true, '克隆篡改 assetId 拦截');
});

test('glTF-Validator 计数双向一致性与未知 severity/非对象条目零容错拦截', () => {
  const mismatch = cleanReport(); mismatch.issues.numWarnings = 1;
  const mVerdict = evaluateGltfValidatorReport(mismatch, { maxWarnings: 1 });
  assert.equal(mVerdict.status, 'FAIL');
  assert.ok(mVerdict.violations.includes('REPORT_COUNT_MISMATCH:numWarnings'));
  checkSample(mVerdict.status === 'FAIL', 'issues[key] > seen 且未截断拦截');

  for (const bad of [[{ severity: 99 }], [null], ['x'], [42], [[]], [{ severity: '0' }], [new Date()], [undefined]]) {
    const report = cleanReport(); report.issues.messages = bad;
    const verdict = evaluateGltfValidatorReport(report);
    assert.equal(verdict.status, 'FAIL', `必须拒绝 ${String(bad)}`);
    assert.ok(verdict.violations.includes('INVALID_MESSAGE_ENTRY'));
    checkSample(true, '未知 severity/非对象条目拦截');
  }
  const truncBad = cleanReport(); truncBad.issues.truncated = true; truncBad.issues.messages = [{ severity: 99 }];
  assert.equal(evaluateGltfValidatorReport(truncBad).status, 'FAIL');
  checkSample(true, '截断报告仍拦截未知 severity');
});

test('截断标志不能绕过计数交叉校验：实测条目多于自报或超标必 FAIL 且拒绝晋升', () => {
  const truncReport = (messages, overrides = {}) => ({
    issues: { numErrors: 0, numWarnings: 0, numHints: 0, numInfos: 0, messages, truncated: true, ...overrides },
  });
  const errVerdict = evaluateGltfValidatorReport(truncReport([{ severity: 0 }]));
  assert.equal(errVerdict.status, 'FAIL');
  assert.ok(errVerdict.violations.includes('REPORT_COUNT_MISMATCH:numErrors'));
  assert.ok(errVerdict.violations.includes('ERRORS_PRESENT'));
  checkSample(errVerdict.status === 'FAIL', '截断报告隐藏错误条目拦截');

  const ingested = advanceComplianceDag(createComplianceDag({ assetId: 'a', source: 'v1' }), 'ingest', {});
  const sanitized = advanceComplianceDag(ingested, 'topology_sanitize', {});
  const planned = advanceComplianceDag(sanitized, 'lod_simplify_plan', { valid: true });
  assert.throws(() => advanceComplianceDag(planned, 'gltf_validate', errVerdict), { code: 'UNVERIFIED_PROMOTION' });
  assert.equal(planned.receipts.length, 3);

  const warnVerdict = evaluateGltfValidatorReport(truncReport([{ severity: 1 }]), { maxWarnings: 1 });
  assert.equal(warnVerdict.status, 'FAIL');
  assert.ok(warnVerdict.violations.includes('REPORT_COUNT_MISMATCH:numWarnings'));
  checkSample(warnVerdict.status === 'FAIL', '截断报告隐藏告警条目拦截');

  const hintVerdict = evaluateGltfValidatorReport(truncReport([{ severity: 3 }], { numWarnings: 1 }));
  assert.equal(hintVerdict.status, 'FAIL');
  assert.ok(hintVerdict.violations.includes('REPORT_COUNT_MISMATCH:numHints'));
  assert.ok(hintVerdict.violations.includes('HINTS_EXCEEDED'));
  checkSample(hintVerdict.status === 'FAIL', '截断报告实测提示超标拦截');

  const overVerdict = evaluateGltfValidatorReport(truncReport([{ severity: 1 }, { severity: 1 }], { numWarnings: 1 }), { maxWarnings: 1 });
  assert.ok(overVerdict.violations.includes('WARNINGS_EXCEEDED'));
  assert.ok(overVerdict.violations.includes('REPORT_COUNT_MISMATCH:numWarnings'));

  for (const flag of [1, 'true', null, {}]) {
    const flagged = cleanReport(); flagged.issues.truncated = flag;
    const verdict = evaluateGltfValidatorReport(flagged);
    assert.equal(verdict.status, 'FAIL', `truncated=${String(flag)} 必须 FAIL`);
    assert.ok(verdict.violations.includes('INVALID_TRUNCATED_FLAG'));
    checkSample(true, '非布尔 truncated 标志拦截');
  }

  // 合法截断：被截掉的条目只会少于自报，预算内不误杀。
  const legit = truncReport([], { numWarnings: 1 });
  const legitVerdict = evaluateGltfValidatorReport(legit, { maxWarnings: 1 });
  assert.equal(legitVerdict.status, 'PASS');
  assert.deepEqual(legitVerdict.violations, []);
  assert.deepEqual(evaluateGltfValidatorReport(legit).violations, ['WARNINGS_EXCEEDED']);
  assert.equal(evaluateGltfValidatorReport(truncReport([{ severity: 1 }], { numWarnings: 2 }), { maxWarnings: 2 }).status, 'PASS');
  assert.equal(evaluateGltfValidatorReport(truncReport([], { numWarnings: 2 }), { maxWarnings: 1 }).status, 'FAIL');
  checkSample(legitVerdict.status === 'PASS', '合法截断报告放行');
});

test('省略或非法 issues.messages 必 Fail-Closed 且无条件执行阈值门禁并拒绝晋升', () => {
  const ingested = advanceComplianceDag(createComplianceDag({ assetId: 'a', source: 'v1' }), 'ingest', {});
  const sanitized = advanceComplianceDag(ingested, 'topology_sanitize', {});
  const planned = advanceComplianceDag(sanitized, 'lod_simplify_plan', { valid: true });

  for (const extra of [{}, { truncated: true }]) {
    const verdict = evaluateGltfValidatorReport({
      issues: { numErrors: 5, numWarnings: 0, numHints: 0, numInfos: 0, ...extra },
    });
    assert.equal(verdict.status, 'FAIL');
    assert.ok(verdict.violations.includes('MISSING_OR_INVALID_MESSAGES'));
    assert.ok(verdict.violations.includes('ERRORS_PRESENT'));
    assert.throws(() => advanceComplianceDag(planned, 'gltf_validate', verdict), { code: 'UNVERIFIED_PROMOTION' });
    assert.equal(planned.receipts.length, 3);
    checkSample(verdict.status === 'FAIL', `省略 messages 且 numErrors=5 (${extra.truncated ? 'truncated' : 'untruncated'}) 拦截`);
  }

  const zeroOmitted = evaluateGltfValidatorReport({
    issues: { numErrors: 0, numWarnings: 0, numHints: 0, numInfos: 0 },
  });
  assert.equal(zeroOmitted.status, 'FAIL');
  assert.deepEqual(zeroOmitted.violations, ['MISSING_OR_INVALID_MESSAGES']);
  assert.throws(() => advanceComplianceDag(planned, 'gltf_validate', zeroOmitted), { code: 'UNVERIFIED_PROMOTION' });
  checkSample(zeroOmitted.status === 'FAIL', '省略 messages 且全零计数 Fail-Closed 拦截');

  const warnOmitted = evaluateGltfValidatorReport(
    { issues: { numErrors: 0, numWarnings: 2, numHints: 0, numInfos: 0 } },
    { maxWarnings: 1 },
  );
  assert.equal(warnOmitted.status, 'FAIL');
  assert.ok(warnOmitted.violations.includes('MISSING_OR_INVALID_MESSAGES'));
  assert.ok(warnOmitted.violations.includes('WARNINGS_EXCEEDED'));
  checkSample(warnOmitted.status === 'FAIL', '省略 messages 且 numWarnings 超阈值拦截');

  for (const badMessages of [null, 'bad']) {
    const badVerdict = evaluateGltfValidatorReport({
      issues: { numErrors: 0, numWarnings: 0, numHints: 0, numInfos: 0, messages: badMessages },
    });
    assert.equal(badVerdict.status, 'FAIL');
    assert.ok(badVerdict.violations.includes('MISSING_OR_INVALID_MESSAGES'));
    checkSample(badVerdict.status === 'FAIL', `非法 messages=${String(badMessages)} 拦截`);
  }
});

test('BE-PR286-P2-1：numInfos 交叉核对、稀疏数组空洞与 JSON 重复键后覆前拦截', () => {
  // 1) numInfos 与 severity=2 条目双向一致校验（含 truncated 场景）
  const infoOk = cleanReport();
  infoOk.issues.numInfos = 1;
  infoOk.issues.messages = [{ severity: 2, message: 'info' }];
  assert.equal(evaluateGltfValidatorReport(infoOk).status, 'PASS');
  checkSample(true, 'numInfos 一致放行');

  const infoUnder = cleanReport();
  infoUnder.issues.numInfos = 0;
  infoUnder.issues.truncated = true;
  infoUnder.issues.messages = [{ severity: 2, message: 'hidden info' }];
  const infoUnderVerdict = evaluateGltfValidatorReport(infoUnder);
  assert.equal(infoUnderVerdict.status, 'FAIL');
  assert.ok(infoUnderVerdict.violations.includes('REPORT_COUNT_MISMATCH:numInfos'));
  checkSample(infoUnderVerdict.status === 'FAIL', 'numInfos 少报拦截');

  const infoOver = cleanReport();
  infoOver.issues.numInfos = 2;
  infoOver.issues.messages = [{ severity: 2, message: 'only one' }];
  const infoOverVerdict = evaluateGltfValidatorReport(infoOver);
  assert.equal(infoOverVerdict.status, 'FAIL');
  assert.ok(infoOverVerdict.violations.includes('REPORT_COUNT_MISMATCH:numInfos'));
  checkSample(infoOverVerdict.status === 'FAIL', 'numInfos 多报且未截断拦截');

  const infoTruncOk = cleanReport();
  infoTruncOk.issues.numInfos = 2;
  infoTruncOk.issues.truncated = true;
  infoTruncOk.issues.messages = [{ severity: 2, message: 'one kept' }];
  assert.equal(evaluateGltfValidatorReport(infoTruncOk).status, 'PASS');

  // 2) 稀疏数组空洞拒绝（Array.prototype.every 会跳过空洞）
  const box = { min: [-2, -2, -2], max: [2, 2, 2] };
  const sparseMin = cleanReport();
  // eslint-disable-next-line no-sparse-arrays
  sparseMin.bounds.min = [-1, , -1];
  const sparseMax = cleanReport();
  sparseMax.bounds.max = new Array(3);
  sparseMax.bounds.max[0] = 1;
  sparseMax.bounds.max[2] = 1;
  for (const sparse of [sparseMin, sparseMax]) {
    const verdict = evaluateGltfValidatorReport(sparse, { bounds: box });
    assert.equal(verdict.status, 'FAIL');
    assert.ok(verdict.violations.includes('MISSING_OR_INVALID_BOUNDS'));
    checkSample(verdict.status === 'FAIL', '稀疏数组 bounds 拦截');
  }
  assert.throws(
    // eslint-disable-next-line no-sparse-arrays
    () => evaluateGltfValidatorReport(cleanReport(), { bounds: { min: [-1, , -1], max: [1, 1, 1] } }),
    { code: 'INVALID_GATE_OPTION' },
  );

  // 3) 原始 JSON 重复键（含 Unicode 转义碰撞与嵌套对象）一律 Fail-Closed
  const dupPayloads = [
    '{"issues":{"numErrors":5,"numErrors":0,"numWarnings":0,"numHints":0,"numInfos":0,"messages":[]}}',
    '{"issues":{"numErrors":5,"numWarnings":0,"numHints":0,"numInfos":0,"messages":[]},"issues":{"numErrors":0,"numWarnings":0,"numHints":0,"numInfos":0,"messages":[]}}',
    '{"issues":{"num\\u0045rrors":5,"numErrors":0,"numWarnings":0,"numHints":0,"numInfos":0,"messages":[]}}',
    '{"issues":{"numErrors":0,"numWarnings":0,"numHints":0,"numInfos":0,"messages":[{"severity":0,"severity":2}]}}',
    '{"issues":{"numErrors":0,"numWarnings":0,"numHints":0,"numInfos":0,"messages":[]},"bounds":{"min":[-1,-1,-1],"max":[9,9,9],"max":[1,1,1]}}',
  ];
  for (const raw of dupPayloads) {
    const verdict = evaluateGltfValidatorReport(raw, { bounds: box });
    assert.deepEqual(verdict, { status: 'FAIL', violations: ['DUPLICATE_JSON_KEY'], counts: null });
    checkSample(verdict.status === 'FAIL', 'JSON 重复键拦截');
  }

  // 字符串值内含疑似重复键文本不得误杀
  const benignText = JSON.stringify({
    issues: { numErrors: 0, numWarnings: 0, numHints: 0, numInfos: 1, messages: [{ severity: 2, message: '{"k":1,"k":2}' }] },
    bounds: { min: [-1, -1, -1], max: [1, 1, 1] },
  });
  assert.equal(evaluateGltfValidatorReport(benignText, { bounds: box }).status, 'PASS');
});

test('真实样本分母打印且 0 样本判 FAIL', () => {
  assert.throws(() => assertSampleFloor(0), /samples_checked=0/);
  assertSampleFloor(samplesChecked);
  console.log(`samples_checked=${samplesChecked}`);
});
