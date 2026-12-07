import assert from 'node:assert/strict';
import test from 'node:test';
import { CANONICAL_ERROR_TABLE, CoreError, createCoreError, formatErrorEnvelope, levenshtein, mapCanonicalErrorCode, mapLegacyErrorCode, suggestField } from './errors.mjs';

const mappings = [
  ['INVALID_FPS', 'contract.bad-value', 400, 2, 'INVALID_ARGUMENT'],
  ['UNKNOWN_FIELD', 'usage.bad-argument', 400, 2],
  ['AUTH_MISSING', 'auth.policy-denied', 401, 4, 'AUTH_SCOPE_DENIED'],
  ['AUTH_INVALID_TOKEN', 'auth.policy-denied', 401, 4, 'AUTH_SCOPE_DENIED'],
  ['AUTH_SCOPE_DENIED', 'auth.policy-denied', 403, 4],
  ['ENV_FFMPEG_MISSING', 'env.ffmpeg-missing', 503, 3],
  ['VERIFY_DIGEST_MISMATCH', 'contract.asset-digest-mismatch', 422, 4],
  ['VERIFY_FRAME_COUNT', 'verify.frame-count', 422, 4],
  ['CONFLICT_REV', 'contract.asset-conflict', 409, 5],
  ['CONFLICT_LEASE_STALE', 'busy.lease-fenced', 409, 5],
  ['TIMEOUT_LEASE_EXPIRED', 'busy.lease-expired', 504, 124],
  ['TIMEOUT_RENDER', 'busy.lease-expired', 504, 124, 'TIMEOUT_LEASE_EXPIRED'],
  ['INTERNAL_BUG', 'internal.bug', 500, 1],
];
for (const [code, legacyCode, httpStatus, exitCode, representative = code] of mappings) {
  test(`${code} 保留状态码、退出码及旧码语义`, () => {
    assert.deepEqual(mapCanonicalErrorCode(code), { code, legacyCode, httpStatus, exitCode });
    assert.equal(mapLegacyErrorCode(legacyCode).code, representative);
  });
}

test('映射表不可修改，未知码和继承键均归为内部异常', () => {
  assert.ok(Object.isFrozen(CANONICAL_ERROR_TABLE.AUTH_MISSING));
  for (const value of ['constructor', 'toString', 'not-registered', null]) {
    assert.equal(mapLegacyErrorCode(value).httpStatus, 500);
    assert.equal(mapCanonicalErrorCode(value).legacyCode, 'internal.bug');
  }
});

test('编辑距离按码点计算并给出稳定的近邻建议', () => {
  assert.equal(levenshtein('kitten', 'sitting'), 3);
  assert.equal(levenshtein('', '🎬'), 1);
  assert.equal(suggestField('bakcend', ['backend', 'seed']), 'backend');
  assert.equal(suggestField('completelyUnknown', ['id', 'fps']), null);
});

test('信封包含错误位置、实参、预期、修复和最小示例', () => {
  const fields = { code: 'UNKNOWN_FIELD', path: '/fpx', received: 24, expected: 'fps', didYouMean: 'fps',
    fix: [{ op: 'move', from: '/fpx', path: '/fps' }], minimalExample: { fps: '24/1' }, message: '字段拼错' };
  const err = createCoreError(fields);
  assert.ok(err instanceof CoreError && err instanceof Error);
  const expected = { ...fields, legacyCode: 'usage.bad-argument' };
  assert.deepEqual(formatErrorEnvelope('run', [err, fields]), { ok: false, runId: 'run', errors: [expected, expected] });
  assert.deepEqual(JSON.parse(JSON.stringify(err)), expected);
});

test('诊断递归脱敏，安全读取自有数据，支持循环和 BigInt', () => {
  const received = JSON.parse('{"__proto__":{"leak":true},"constructor":3}');
  received.nested = [{ authorization: 'private-one', apiToken: 'private-two', secret: 'private-three' }];
  received.marker = '{{' + 'PASS' + 'WORD_example}}';
  received.sample = 3n;
  received.loop = received;
  Object.defineProperty(received, 'trap', { enumerable: true, get() { throw new Error('读取了访问器'); } });
  const error = createCoreError({ code: 'INVALID_DATA', received });
  const json = JSON.stringify(error);
  assert.doesNotMatch(json, /private-|WORD_example|__proto__|constructor/);
  assert.equal(error.received.sample, '3');
  assert.equal({}.leak, undefined);
  const sensitive = createCoreError({ path: '/nested/token', received: 'opaque', fix: [{ op: 'replace', path: '/nested/token', value: 'opaque' }] });
  assert.doesNotMatch(JSON.stringify(sensitive), /opaque/);
});
