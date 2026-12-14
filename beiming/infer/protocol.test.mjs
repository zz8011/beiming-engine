import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { counterexample } from '../kernel/contracts/samples.mjs';
import { canonicalJson } from '../jobs/cache.mjs';
import { digest, makeJob } from './test-support.mjs';
import { computeInferKey, INFER_USAGE_UNITS, parseCasUri, validateInferJob, validateInferLock, verifyInferLock } from './protocol.mjs';
// 错误码是否在仓库错误码表登记过（errors.json）
const isRegistered = (code) => JSON.parse(readFileSync(new URL('../kernel/contracts/errors/errors.json', import.meta.url), 'utf8')).codes.some((c) => c.code === code);

const CONTRACT = new URL('../kernel/contracts/infer/', import.meta.url);
const readJson = (file) => JSON.parse(readFileSync(new URL(file, CONTRACT), 'utf8'));
const lockFixture = (overrides = {}) => ({
  format: 'infer-lock/0.1',
  requestKey: digest('b'),
  modelId: 'unit-test-model',
  modelDigest: digest('a'),
  executor: { adapter: 'async-media', accelClass: 'remote-async', driverFingerprint: 'async-media/0.1' },
  outputs: [{ role: 'image', ref: { uri: `cas://sha256/${'c'.repeat(64)}`, bytes: 3, mime: 'image/png' } }],
  usage: { wallMs: 1.5, unit: 'image', quantity: 1, cacheHit: false },
  createdAt: '2026-12-03T08:00:00.123Z',
  ...overrides,
});
const rejects = (fn, pattern, code = 'contract.bad-value') => assert.throws(fn, (error) => error.code === code && pattern.test(error.message), `应报 ${code} 且消息匹配 ${pattern}`);

test('infer：运行时校验与契约正反例对拍——正例全过，每个反例正好被它声明的那一条拦下', () => {
  for (const file of readdirSync(new URL('examples/', CONTRACT)).filter((name) => name.endsWith('.json'))) {
    const example = readJson(`examples/${file}`);
    (example.format === 'infer-job/0.1' ? validateInferJob : validateInferLock)(example);
  }
  for (const entry of readJson('counterexamples/index.json')) {
    const { violates } = entry;
    const example = counterexample(fileURLToPath(CONTRACT), entry);
    rejects(() => (example.format === 'infer-job/0.1' ? validateInferJob : validateInferLock)(example), new RegExp(`^${violates[0]}：`));
  }
});

test('infer：用到的错误码都在错误码表里登记过', () => {
  for (const code of ['contract.infer-digest-mismatch', 'env.infer-backend-unreachable', 'failure.infer-backend', 'timeout.budget', 'env.missing-tool', 'contract.bad-value', 'contract.unknown-key']) {
    assert.equal(isRegistered(code), true, `${code} 未登记`);
  }
});

test('infer：computeInferKey 按 5.1 对语义字段的规范化 JSON 算 sha256，调用约束不进键', () => {
  const job = makeJob({ idempotencyKey: undefined, seed: 0, inputs: [{ role: 'reference', ref: { uri: `cas://sha256/${'d'.repeat(64)}`, bytes: 1 } }] });
  const want = `sha256:${createHash('sha256').update(canonicalJson({ task: job.task, model: job.model, determinism: job.determinism, seed: 0, params: job.params, inputs: job.inputs }), 'utf8').digest('hex')}`;
  assert.equal(computeInferKey(job), want);
  // budget、idempotencyKey、ext 不参与；seed 0 与没有 seed 是两个请求；inputs 顺序是请求的一部分
  assert.equal(computeInferKey({ ...job, budget: { maxWallMs: 1 }, ext: { 'x.y': 1 }, idempotencyKey: digest('f') }), want);
  assert.notEqual(computeInferKey(makeJob()), computeInferKey(makeJob({ seed: 0 })));
  const two = [{ role: 'a', ref: { uri: `cas://sha256/${'d'.repeat(64)}`, bytes: 1 } }, { role: 'b', ref: { uri: `cas://sha256/${'e'.repeat(64)}`, bytes: 1 } }];
  assert.notEqual(computeInferKey(makeJob({ inputs: two })), computeInferKey(makeJob({ inputs: [...two].reverse() })));
  // 写不成规范化 JSON 的语义字段没有请求键
  for (const params of [{ x: NaN }, { x: undefined }, { x: () => 1 }, { x: Infinity }]) rejects(() => computeInferKey(makeJob({ params })), /写不成规范化 JSON/);
});

test('infer：validateInferJob 严格查结构，没定义的键报 contract.unknown-key', () => {
  validateInferJob(makeJob());
  rejects(() => validateInferJob(makeJob({ extra: 1 })), /没定义的键 extra/, 'contract.unknown-key');
  rejects(() => validateInferJob(makeJob({ model: { id: 'm', digest: digest('a'), extra: 1 } })), /作业\.model .*键 extra/, 'contract.unknown-key');
  rejects(() => validateInferJob(makeJob({ model: { id: 'm', digest: 'SHA256:' + 'a'.repeat(64) } })), /作业\.model\.digest/);
  rejects(() => validateInferJob(makeJob({ seed: -1 })), /作业\.seed/);
  rejects(() => validateInferJob(makeJob({ seed: 2 ** 53 })), /作业\.seed/);
  rejects(() => validateInferJob(makeJob({ seed: 1.5 })), /作业\.seed/);
  rejects(() => validateInferJob(makeJob({ task: 'image-gen-2' })), /作业\.task/);
  rejects(() => validateInferJob(makeJob({ inputs: [{ role: 'reference' }] })), /inputs\[0\] 缺少必填键 ref/);
  rejects(() => validateInferJob(makeJob({ inputs: [{ role: 'Bad', ref: { uri: `cas://sha256/${'d'.repeat(64)}`, bytes: 1 } }] })), /inputs\[0\]\.role/);
  rejects(() => validateInferJob(makeJob({ inputs: [{ role: 'reference', ref: { uri: `cas://sha256/${'d'.repeat(64)}`, bytes: -1 } }] })), /inputs\[0\]\.ref\.bytes/);
  rejects(() => validateInferJob(makeJob({ budget: { maxWallMs: 0 } })), /budget\.maxWallMs/);
  rejects(() => validateInferJob(makeJob({ budget: { maxWallMs: 10, maxCostUnits: -1 } })), /budget\.maxCostUnits/);
  rejects(() => validateInferJob(makeJob({ budget: { maxWallMs: 10, maxCostUnits: Infinity } })), /budget\.maxCostUnits/);
  rejects(() => validateInferJob(makeJob({ ext: { plain: 1 } })), /作业\.ext/);
  rejects(() => validateInferJob(makeJob({ params: [] })), /作业\.params/);
  rejects(() => validateInferJob({ ...makeJob(), seed: undefined }), /作业\.seed/);
  rejects(() => validateInferJob({ ...makeJob(), format: 'infer-job/0.2' }), /作业\.format/);
});

test('infer：IJ1 拒 UNC、路径穿越、编码后的反斜杠与解不开的段；localhost 与普通路径放行', () => {
  const withUri = (uri) => makeJob({ inputs: [{ role: 'reference', ref: { uri, bytes: 1 } }] });
  for (const uri of ['file://remote-host/share/ref.png', 'file://localhost./share/ref.png', 'file:///data/in/../ref.png', 'file:///data/./ref.png', 'file:///data/ref%5C..%5Cref.png',
    'file:///data/..%2Fref.png', 'file:///data/a%2Fb.png', 'file:///data/ref%00.png', 'file:///data/%E0%A4%A', 'file:///data/%2e%2e/ref.png', 'file:///data/%2E/ref.png']) {
    assert.throws(() => validateInferJob(withUri(uri)), (error) => error.code === 'contract.bad-value' && /^IJ1：inputs\[0\]\.ref\.uri /.test(error.message), `应拒 ${uri}`);
  }
  for (const uri of ['file:///data/ref.png', 'file://localhost/data/ref.png', 'file://LOCALHOST/data/ref.png', 'file:///data/ref%20%E5%9B%BE.png', 'file:///data/%2Eref.png']) {
    validateInferJob(withUri(uri));
  }
});

test('infer：IJ2 与 IJ3 在运行时同样拦', () => {
  rejects(() => validateInferJob(makeJob({ idempotencyKey: digest('f') })), /^IJ2：/);
  validateInferJob(makeJob({ idempotencyKey: computeInferKey(makeJob()) }));
  const input = (role) => ({ role, ref: { uri: `cas://sha256/${'d'.repeat(64)}`, bytes: 1 } });
  rejects(() => validateInferJob(makeJob({ inputs: [input('reference'), input('reference')] })), /^IJ3：.*reference/);
  validateInferJob(makeJob({ inputs: [input('reference'), input('mask')] }));
});

test('infer：validateInferLock 严格查结构，输出引用只收 cas://，IL1 到 IL3 在运行时同样拦', () => {
  validateInferLock(lockFixture());
  rejects(() => validateInferLock(lockFixture({ outputs: [{ role: 'image', ref: { uri: 'file:///tmp/a.png', bytes: 3 } }] })), /outputs\[0\]\.ref\.uri/);
  rejects(() => validateInferLock(lockFixture({ usage: { wallMs: 1, unit: 'seconds', quantity: 1, cacheHit: false } })), /usage\.unit/);
  rejects(() => validateInferLock(lockFixture({ usage: { wallMs: NaN, unit: 'image', quantity: 1, cacheHit: false } })), /usage\.wallMs/);
  rejects(() => validateInferLock(lockFixture({ outputs: [] })), /outputs 至少 1 项/);
  rejects(() => validateInferLock(lockFixture({ createdAt: '2026-12-03T08:00:00+08:00' })), /createdAt/);
  rejects(() => validateInferLock(lockFixture({ createdAt: '2026-12-03T08:00:00.1234Z' })), /createdAt/);
  rejects(() => validateInferLock(lockFixture({ extra: 1 })), /没定义的键 extra/, 'contract.unknown-key');
  rejects(() => validateInferLock(lockFixture({ outputs: [...lockFixture().outputs, { role: 'image', ref: { uri: `cas://sha256/${'e'.repeat(64)}`, bytes: 3 } }] })), /^IL1：/);
  rejects(() => validateInferLock(lockFixture({ usage: { wallMs: 0, unit: 'image', quantity: 1, cacheHit: true } })), /^IL2：/);
  rejects(() => validateInferLock(lockFixture({ usage: { wallMs: 0.5, unit: 'image', quantity: 0, cacheHit: true } })), /^IL2：/);
  validateInferLock(lockFixture({ usage: { wallMs: 0, unit: 'image', quantity: 0, cacheHit: true } }));
  rejects(() => validateInferLock(lockFixture({ createdAt: '2026-02-30T00:00:00Z' })), /^IL3：/);
  rejects(() => validateInferLock(lockFixture({ createdAt: '2026-12-03T24:00:00Z' })), /^IL3：/);
  validateInferLock(lockFixture({ createdAt: '2026-12-03T08:00:00Z' }));
  validateInferLock(lockFixture({ createdAt: '2026-12-03T08:00:00.5Z', weightsSha256: digest('9'), seed: 0 }));
});

test('infer：verifyInferLock 按 role 配对比摘要与字节数，严格时不符即抛 contract.infer-digest-mismatch', () => {
  const lock = lockFixture({ outputs: [
    { role: 'image', ref: { uri: `cas://sha256/${'c'.repeat(64)}`, bytes: 3 } },
    { role: 'mask', ref: { uri: `cas://sha256/${'e'.repeat(64)}`, bytes: 4 } },
  ] });
  const same = [{ role: 'mask', ref: { uri: `cas://sha256/${'e'.repeat(64)}`, bytes: 4 } }, { role: 'image', ref: { uri: `cas://sha256/${'c'.repeat(64)}`, bytes: 3, mime: 'image/png' } }];
  assert.deepEqual(verifyInferLock(lock, same), { matched: true, mismatches: [] });
  const drifted = [
    { role: 'image', ref: { uri: `cas://sha256/${'f'.repeat(64)}`, bytes: 3 } },
    { role: 'mask', ref: { uri: `cas://sha256/${'e'.repeat(64)}`, bytes: 5 } },
    { role: 'extra', ref: { uri: `cas://sha256/${'1'.repeat(64)}`, bytes: 1 } },
  ];
  rejects(() => verifyInferLock(lock, drifted), /image（uri）、mask（bytes）、extra（extra）/, 'contract.infer-digest-mismatch');
  const lenient = verifyInferLock(lock, drifted, { strictLock: false });
  assert.equal(lenient.matched, false);
  assert.deepEqual(lenient.mismatches.map((m) => [m.role, m.field]), [['image', 'uri'], ['mask', 'bytes'], ['extra', 'extra']]);
  rejects(() => verifyInferLock(lock, [same[1]]), /mask（missing）/, 'contract.infer-digest-mismatch');
  rejects(() => verifyInferLock(lock, []), /actualOutputs/);
  rejects(() => verifyInferLock(lock, [{ role: 'image', ref: { uri: 'file:///x', bytes: 3 } }]), /actualOutputs/);
  rejects(() => verifyInferLock(lockFixture({ usage: { wallMs: 1, unit: 'image', quantity: 1, cacheHit: true } }), same), /^IL2：/);
});

test('infer：parseCasUri 与用量单位表', () => {
  assert.equal(parseCasUri(`cas://sha256/${'ab'.repeat(32)}`), 'ab'.repeat(32));
  assert.equal(parseCasUri('cas://sha256/ABC'), null);
  assert.equal(parseCasUri('file:///x'), null);
  assert.equal(parseCasUri(undefined), null);
  assert.deepEqual([...INFER_USAGE_UNITS], ['gpu-sec', 'npu-sec', 'vpu-sec', 'encode-sec', 'image', 'audio-sec', 'video-sec', 'token']);
});
