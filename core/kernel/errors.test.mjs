import assert from 'node:assert/strict';
import test from 'node:test';
import { CANONICAL_ERROR_TABLE, CoreError, copyJson, createCoreError, formatErrorEnvelope, levenshtein, mapCanonicalErrorCode, mapLegacyErrorCode, suggestField } from './errors.mjs';

// 墙钟上界断言：独占处理器，避免并发负载把线性耗时的回归误判成超时。
export const BEIMING_TEST_SERIAL = 'ReDoS linear-time assertion';

const mappings = [
  ['INVALID_FPS', 'contract.bad-value', 400, 2, 'INVALID_ARGUMENT'],
  ['UNKNOWN_FIELD', 'usage.bad-argument', 400, 2],
  ['INVALID_SHADOWED_PARAM', 'contract.shadowed-param', 422, 4],
  ['INVALID_UNKNOWN_ASSET_REF', 'contract.unknown-asset-ref', 422, 4],
  ['AUTH_MISSING', 'auth.policy-denied', 401, 4, 'AUTH_SCOPE_DENIED'],
  ['AUTH_INVALID_TOKEN', 'auth.policy-denied', 401, 4, 'AUTH_SCOPE_DENIED'],
  ['AUTH_SCOPE_DENIED', 'auth.policy-denied', 403, 4],
  ['AUTH_SPEND_APPROVAL_REQUIRED', 'auth.spend-approval-required', 403, 4],
  ['CAPABILITY_UNSUPPORTED', 'contract.capability-unsupported', 422, 4],
  ['ENV_BACKEND_MISSING', 'env.backend-missing', 503, 3],
  ['ENV_BACKEND_UNAVAILABLE', 'env.backend-unavailable', 503, 3],
  ['ENV_HARDWARE_INSUFFICIENT', 'env.hardware-insufficient', 503, 3],
  ['ENV_FFMPEG_MISSING', 'env.ffmpeg-missing', 503, 3],
  ['VERIFY_DIGEST_MISMATCH', 'contract.asset-digest-mismatch', 422, 4],
  ['VERIFY_ASSET_DIGEST_MISMATCH', 'contract.asset-digest-mismatch', 422, 4, 'VERIFY_DIGEST_MISMATCH'],
  ['VERIFY_LAYER_A_LINT_FAILED', 'contract.layer-a-lint-failed', 422, 4],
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

test('T1.2 精确边界码覆盖通配族且非前缀族码绝不落入 INTERNAL_BUG', () => {
  for (const code of ['INVALID_SHADOWED_PARAM', 'INVALID_UNKNOWN_ASSET_REF']) {
    const mapped = mapCanonicalErrorCode(code);
    assert.equal(mapped.httpStatus, 422, `${code} 不得被 INVALID_* 降格为 400`);
    assert.equal(mapped.exitCode, 4, `${code} 不得被 INVALID_* 降格为 exit 2`);
  }
  for (const code of ['CAPABILITY_UNSUPPORTED', 'AUTH_SPEND_APPROVAL_REQUIRED']) {
    const mapped = mapCanonicalErrorCode(code);
    assert.notEqual(mapped.code, 'INTERNAL_BUG', `${code} 绝不得回落到 INTERNAL_BUG`);
    assert.notEqual(mapped.httpStatus, 500);
  }
  assert.equal(mapCanonicalErrorCode('VERIFY_LAYER_A_LINT_FAILED').legacyCode, 'contract.layer-a-lint-failed');
  assert.equal(mapCanonicalErrorCode('VERIFY_ASSET_DIGEST_MISMATCH').legacyCode, 'contract.asset-digest-mismatch');
  assert.equal(mapCanonicalErrorCode('ENV_BACKEND_UNAVAILABLE').legacyCode, 'env.backend-unavailable');
  assert.equal(mapCanonicalErrorCode('ENV_HARDWARE_INSUFFICIENT').legacyCode, 'env.hardware-insufficient');
});

test('映射表不可修改，未知码和继承键均归为内部异常', () => {
  assert.ok(Object.isFrozen(CANONICAL_ERROR_TABLE.AUTH_MISSING));
  for (const value of ['constructor', 'toString', 'not-registered', 'ENV_*', 'INVALID_*', 'VERIFY_*', 'TIMEOUT_*', null]) {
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

test('凭据路径按指针分段判断，实参与补丁目标分别脱敏', () => {
  for (const target of ['/authHeader', '/signing_key/raw', '/my_key/0', '/escaped~1name~0_key/child']) {
    const fix = [{ op: 'replace', path: target, value: { raw: 'opaque' } }];
    assert.equal(createCoreError({ path: target, received: 'opaque' }).received, '[已脱敏]');
    const error = createCoreError({ path: '/public', received: 'visible', fix });
    assert.equal(error.received, 'visible');
    assert.deepEqual(error.fix, [{ op: 'replace', path: target, value: '[已脱敏]' }]);
    assert.deepEqual(fix[0].value, { raw: 'opaque' });
  }
});

test('诊断文本中的鉴权头、Bearer 字面量及模板在所有出口脱敏', () => {
  for (const value of ['authHeader: opaque value', JSON.stringify({ authHeader: 'an opaque value' }),
    'Bearer opaque', '{{opaque_AUTHHEADER}}', '{{opaque_signing_key}}']) {
    const error = createCoreError({ path: `/detail/${value}`, message: value, received: value });
    assert.doesNotMatch(JSON.stringify(error), /opaque/);
    assert.doesNotMatch(createCoreError({ received: value }).received, /opaque/);
  }
});

test('JSON 可复制 32 层容器，超深时给出首个越界位置', () => {
  const wrapped = (depth, leaf) => Array.from({ length: depth }).reduce(value => [value], leaf);
  assert.deepEqual(copyJson(wrapped(32, 1)), wrapped(32, 1));
  assert.throws(() => copyJson(wrapped(10000, 1)), { name: 'CoreError', code: 'INVALID_VALUE', path: '/0'.repeat(32) });
  // EXP-PR24-P2-3：32 层合法数组包裹非法叶值/非普通对象/循环引用时，精准报 INVALID_JSON 而非超深 INVALID_VALUE
  for (const leaf of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, undefined, new Date(0)]) {
    assert.throws(() => copyJson(wrapped(32, leaf)), { name: 'CoreError', code: 'INVALID_JSON', path: '/0'.repeat(32) });
  }
  const cyclic = [];
  let cursor = cyclic;
  for (let i = 1; i < 32; i++) { const next = []; cursor.push(next); cursor = next; }
  cursor.push(cyclic);
  assert.throws(() => copyJson(cyclic), { name: 'CoreError', code: 'INVALID_JSON', path: '/0'.repeat(32) });
});

test('EXP-PR24-P2-4：带前缀与蛇形 authHeader 变体及模板在所有诊断出口对称脱敏', () => {
  for (const [value, leak] of [
    ['myAuthHeader: OPAQUE', /OPAQUE/],
    ['my_authHeader: OPAQUE', /OPAQUE/],
    ['auth_header: OPAQUE', /OPAQUE/],
    ['{{AUTH_HEADER_VAL}}', /AUTH_HEADER_VAL/],
    [JSON.stringify({ auth_header: 'OPAQUE', myAuthHeader: 'OPAQUE', my_authHeader: 'OPAQUE' }), /OPAQUE/],
  ]) {
    const error = createCoreError({ path: `/detail/${value}`, message: value, received: value });
    assert.doesNotMatch(JSON.stringify(error), leak);
    assert.doesNotMatch(createCoreError({ received: value }).received, leak);
  }
  assert.equal(createCoreError({ received: 'myAuthHeader: OPAQUE' }).received, 'myAuthHeader: [已脱敏]');
  assert.equal(createCoreError({ received: 'my_authHeader: OPAQUE' }).received, 'my_authHeader: [已脱敏]');
  assert.equal(createCoreError({ received: 'auth_header: OPAQUE' }).received, 'auth_header: [已脱敏]');
  assert.equal(createCoreError({ received: '{{AUTH_HEADER_VAL}}' }).received, '[已脱敏]');
});

test('EXP-PR28-R2-P1-1：300 KB 重复鉴权头文本线性耗时，不发生二次回溯', () => {
  for (const [name, value] of [
    ['authheader 重复', 'authheader'.repeat(30000)],
    ['auth_header_ 重复', 'auth_header_'.repeat(30000)],
    ['authheader 加 300 KB 空格', 'authheader' + ' '.repeat(300000)],
    ['authheader 加 300 KB 制表符', 'authheader' + '\t'.repeat(300000)],
    ['authheader 加 300 KB 后缀', 'authheader' + 'a'.repeat(300000)],
    ['authheader 后缀加空白交替', ('authheader' + 'a'.repeat(20) + ' '.repeat(20)).repeat(6000)],
  ]) {
    const start = Date.now();
    const received = createCoreError({ received: value }).received;
    const elapsed = Date.now() - start;
    assert.ok(elapsed < 500, `${name}（${value.length} 字符）耗时 ${elapsed}ms，疑似二次回溯`);
    assert.equal(received.length, value.length, `${name} 脱敏后长度不变`);
  }
});

test('EXP-PR28-P2-1：任意长度空白与键后缀的 authHeader 纯文本在三个出口全部脱敏', () => {
  for (const [value, leak, expected] of [
    ['authHeader' + ' '.repeat(17) + ': OPAQUE_17', /OPAQUE_17/, 'authHeader' + ' '.repeat(17) + ': [已脱敏]'],
    ['authHeader' + '\t'.repeat(17) + '= OPAQUE_TAB17', /OPAQUE_TAB17/, 'authHeader' + '\t'.repeat(17) + '= [已脱敏]'],
    ['authHeader' + ' \t'.repeat(500) + ': OPAQUE_1000', /OPAQUE_1000/, 'authHeader' + ' \t'.repeat(500) + ': [已脱敏]'],
    ['authHeader_' + 'x'.repeat(80) + ': OPAQUE_LONG80', /OPAQUE_LONG80/, 'authHeader_' + 'x'.repeat(80) + ': [已脱敏]'],
    ['authHeader   authHeader: OPAQUE_SECOND', /OPAQUE_SECOND/, 'authHeader   authHeader: [已脱敏]'],
  ]) {
    const error = createCoreError({ message: value, received: value });
    assert.equal(error.received, expected);
    assert.equal(error.message, expected);
    assert.doesNotMatch(JSON.stringify(formatErrorEnvelope('run', [{ message: value, received: value }])), leak);
  }
  assert.equal(createCoreError({ received: 'authHeader 无分隔符\nauthHeader: OPAQUE\r\n下一行' }).received, 'authHeader 无分隔符\nauthHeader: [已脱敏]\r\n下一行');
});
