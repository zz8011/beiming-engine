import assert from 'node:assert/strict';
import test from 'node:test';
import { openSqliteWalSync } from '../foundation/sqlite-runtime.mjs';
import { CoreError } from './errors.mjs';
import { adaptClusterExecutor, adaptJobStore, createBuiltinMitPackProvider, createPackProviderRegistry, createRenderBackendRegistry,
  validateClaimedShard, validateClusterExecutor, validateFramePacket, validateJobStore, validatePackProvider, validateRenderBackend } from './spi.mjs';

const backend = { id: 'custom-ray', deviceClass: 'gpu', async open() {} };
const shard = { shardId: 's', jobId: 'j', shotId: 'intro', startFrame: 0, endFrame: 24, deviceClass: 'cpu', backend: 'page', epoch: 1, leaseExpiresAt: 10000 };
const store = { async enqueue() {}, async claim() { return this.shard; }, async heartbeat() {}, async finish() {}, shard };
const packet = () => ({ frame: 0, width: 2, height: 2, colorSpace: 'srgb', format: 'rgba8', pixels: new Uint8Array(16) });

test('后端注册、检索、注销与实例隔离', async () => {
  const a = createRenderBackendRegistry(), b = createRenderBackendRegistry();
  assert.deepEqual(a.list().map(item => item.id), ['webgpu', 'blender', 'pathtrace', 'page']);
  await assert.rejects(a.get('page').open(), { code: 'ENV_BACKEND_MISSING' });
  assert.equal(a.register(backend), backend);
  assert.ok(a.has(backend.id));
  assert.equal(a.get(backend.id), backend);
  assert.ok(!b.has(backend.id));
  assert.throws(() => a.register(backend), CoreError);
  assert.ok(a.unregister(backend.id));
  assert.equal(a.get(backend.id), undefined);
  assert.throws(() => validateRenderBackend({ ...backend, capabilities: { aov: [null] } }), CoreError);
});

test('内置占位符可被首次真实实现替换，真实实现重名仍报错', () => {
  const page = { ...backend, id: 'page' };
  const registry = createRenderBackendRegistry({ backends: [page] });
  assert.equal(registry.get('page'), page);
  assert.equal(registry.list().length, 4);
  assert.throws(() => registry.register({ ...page }), CoreError);
  assert.throws(() => createRenderBackendRegistry({ backends: [page, { ...page }] }), CoreError);
});

test('五个 MIT 积木可按全部查询条件组合筛选', async () => {
  const registry = createPackProviderRegistry();
  const provider = registry.get('mit');
  assert.deepEqual((await provider.search()).map(p => p.ref), ['solid-bg', 'title-card', 'grid-calib', 'gradient-sky', 'beat-pulse'].map(id => `mit/${id}@1`));
  const result = await provider.search({ domain: 'background', intent: 'gradient', backend: 'blender', minGrade: 'L2', limit: 1 });
  assert.deepEqual(result.map(p => [p.ref, p.license]), [['mit/gradient-sky@1', 'MIT']]);
  assert.equal((await provider.search({ minGrade: 'L2' })).length, 2);
  assert.equal((await provider.search({ limit: 0 })).length, 0);
  assert.equal((await provider.search({ backend: 'unknown' })).length, 0);
  await assert.rejects(provider.search({ limit: -1 }), CoreError);
  assert.ok(registry.unregister('mit'));
  registry.register(provider);
  assert.deepEqual(registry.list(), [provider]);
});

test('积木摘要锁跨实例稳定，覆盖值深复制冻结，解析时校验期望摘要', async () => {
  const a = createBuiltinMitPackProvider(), b = createBuiltinMitPackProvider();
  for (const pack of await a.search()) {
    const digest = await a.lockDigest(pack.ref);
    assert.match(digest, /^sha256:[0-9a-f]{64}$/);
    assert.equal(await b.lockDigest(pack.ref), digest);
    const overrides = { nested: [12] };
    const resolved = await a.resolve(pack.ref, { backend: 'page', expectedDigest: digest, overrides, authHeader: 'opaque' });
    overrides.nested[0]++;
    assert.deepEqual(resolved, { ref: pack.ref, digest, providerId: 'mit', grade: pack.grade, backend: 'page', params: { ...pack.params, nested: [12] } });
    assert.ok(Object.isFrozen(resolved) && Object.isFrozen(resolved.params.nested));
    await assert.rejects(a.resolve(pack.ref, { backend: 'page', expectedDigest: `${digest}0` }), { code: 'VERIFY_DIGEST_MISMATCH' });
  }
  await assert.rejects(a.lockDigest('unknown@1'), CoreError);
});

test('FramePacket 零拷贝接受三种内存格式与 AOV', () => {
  for (const [format, pixels] of [['rgba8', new Uint8Array(16)], ['rgba16f', new Uint16Array(16)], ['gbrpf32le', new Float32Array(12)]]) {
    const frame = { ...packet(), format, pixels, aux: new Map([['depth', new Float32Array(4)]]), telemetry: { texts: [], luma: 0.2 } };
    assert.equal(validateFramePacket(frame), frame);
  }
  for (const change of [{ frame: 0.5 }, { pixels: new Uint8Array(15) }, { format: 'rgba16f' }, { width: 0 }, { aux: {} },
    { aux: new Map([['depth', new Uint8Array(4)]]) }, { telemetry: { texts: 'abc' } }]) {
    assert.throws(() => validateFramePacket({ ...packet(), ...change }), CoreError);
  }
});

test('每种 AOV 都要求正确的元素类型与分量数，自定义层按整像素打包', () => {
  const check = (key, plane) => validateFramePacket({ ...packet(), aux: new Map([[key, plane]]) });
  for (const [key, Type, length] of [['depth', Float32Array, 4], ['normal', Float32Array, 12], ['motion', Float32Array, 8], ['objectId', Uint32Array, 4]]) {
    const otherType = Type === Float32Array ? Uint32Array : Float32Array;
    const error = { name: 'CoreError', path: `/aux/${key}` };
    const plane = new Type(length);
    assert.equal(check(key, plane).aux.get(key), plane);
    assert.throws(() => check(key, new otherType(length)), error);
    assert.throws(() => check(key, new Type(0)), error);
    assert.throws(() => check(key, new Type(length + 4)), error);
  }
  for (const Type of [Float32Array, Uint32Array]) {
    for (const length of [4, 8, 12]) check('custom', new Type(length));
    for (const length of [0, 3, 5, 7]) assert.throws(() => check('custom', new Type(length)), CoreError);
  }
  assert.equal(check('uv', new Float32Array(8)).aux.get('uv').length, 8);
  assert.throws(() => check('uv', new Float32Array(7)), { name: 'CoreError', path: '/aux/uv' });
  assert.throws(() => check('custom', new Uint8Array(4)), CoreError);
});

test('作业与执行器适配保留接收者、空队列、错误及所有分片字段', async () => {
  assert.equal(validateJobStore(store), store);
  const adapted = adaptJobStore(store);
  assert.equal(await adapted.claim(), shard);
  assert.equal(await adaptJobStore({ ...store, shard: null }).claim(), null);
  for (const key of Object.keys(shard)) {
    const incomplete = { ...shard };
    delete incomplete[key];
    await assert.rejects(adaptJobStore({ ...store, shard: incomplete }).claim(), CoreError);
  }
  const stale = new CoreError({ code: 'CONFLICT_LEASE_STALE' });
  await assert.rejects(adaptJobStore({ ...store, async finish() { throw stale; } }).finish(), error => error === stale);
  const exec = adaptClusterExecutor('cluster', async (plan, opts) => [plan, opts]);
  assert.deepEqual(await exec.execute(1, 2), [1, 2]);
  assert.throws(() => validateClaimedShard({ ...shard, endFrame: 0 }), CoreError);
  assert.throws(() => validateJobStore({}), CoreError);
  assert.throws(() => validatePackProvider({ id: 'invalid' }), CoreError);
  assert.throws(() => validateClusterExecutor({ ...exec, mode: 'invalid' }), CoreError);
});

test('SQLite 作业存储可校验和适配，调用保留数据库接收者', async t => {
  const { db, close } = openSqliteWalSync(':memory:');
  t.after(close);
  const sqliteStore = { ...store, db, enqueue() { return this.db.prepare('SELECT 1 AS n').get().n; } };
  for (const handle of [sqliteStore, Object.create(sqliteStore)]) {
    assert.equal(validateJobStore(handle), handle);
    const adapted = adaptJobStore(handle);
    assert.equal(adapted.enqueue(), 1);
    assert.equal(await adapted.claim(), shard);
  }
});

test('后端支持类方法、只读属性、内部缓存与原型委托', () => {
  class Backend {
    cache = new Map([[0, true]]);
    get id() { return 'class-backend'; }
    get deviceClass() { return 'cpu'; }
    get capabilities() { return { aov: ['depth'] }; }
    async open() {}
  }
  const instance = new Backend();
  for (const plugin of [instance, Object.create(instance), Object.create(backend)]) {
    assert.equal(validateRenderBackend(plugin), plugin);
    assert.equal(createRenderBackendRegistry({ backends: [plugin] }).get(plugin.id), plugin);
  }
  for (const key of ['open', 'id', 'deviceClass', 'capabilities']) {
    const proto = Object.defineProperty({ ...backend }, key, { get() { throw new Error('不可读取'); } });
    assert.throws(() => validateRenderBackend(Object.create(proto)), { name: 'CoreError', code: 'INVALID_SPI', path: `/${key}` });
  }
  assert.throws(() => validateFramePacket(Object.create(packet())), CoreError);
});

for (const key of ['__proto__', 'constructor', 'prototype']) {
  test(`SPI 边界拒绝自有危险键 ${key}`, async () => {
    const nested = { extra: [{ [key]: {} }] };
    for (const [validate, value] of [[validateRenderBackend, backend], [validatePackProvider, createBuiltinMitPackProvider()],
      [validateJobStore, store], [validateClaimedShard, shard], [validateClusterExecutor, adaptClusterExecutor('local', async () => {})], [validateFramePacket, packet()]]) {
      assert.throws(() => validate({ ...value, [key]: {} }), CoreError);
    }
    for (const [validate, value] of [[validateClaimedShard, shard], [validateFramePacket, packet()]]) {
      assert.throws(() => validate({ ...value, ...nested }), CoreError);
    }
    await assert.rejects(createBuiltinMitPackProvider().search(nested), CoreError);
    assert.throws(() => validateFramePacket({ ...packet(), aux: new Map([[key, new Float32Array(4)]]) }), CoreError);
    await assert.rejects(createBuiltinMitPackProvider().resolve('mit/solid-bg@1', { backend: 'page', overrides: nested }), CoreError);
  });
}

test('EXP-PR24-P2-1：五个 SPI 入口对 10,000 层深层嵌套均返回规范 INVALID_VALUE，绝不抛 RangeError', async () => {
  const deepArray = (depth) => { let value = 1; for (let i = 0; i < depth; i++) value = [value]; return value; };
  const deepObject = (depth) => { let value = 1; for (let i = 0; i < depth; i++) value = { a: value }; return value; };
  const deepMap = (depth) => { let value = 1; for (let i = 0; i < depth; i++) value = new Map([['m', value]]); return value; };
  const tooDeep = { name: 'CoreError', code: 'INVALID_VALUE', expected: 'JSON 对象与数组最多嵌套 32 层' };
  const provider = createBuiltinMitPackProvider();

  for (const make of [deepArray, deepObject]) {
    await assert.rejects(provider.resolve('mit/solid-bg@1', { backend: 'page', overrides: { deep: make(10000) } }), tooDeep);
    await assert.rejects(provider.search({ extra: make(10000) }), tooDeep);
    assert.throws(() => validateFramePacket({ ...packet(), telemetry: { deep: make(10000) } }), tooDeep);
    assert.throws(() => validateClaimedShard({ ...shard, extra: make(10000) }), tooDeep);
    assert.throws(() => validateRenderBackend({ ...backend, capabilities: { extra: make(10000) } }), tooDeep);
  }
  assert.throws(() => validateFramePacket({ ...packet(), telemetry: { deep: deepMap(10000) } }), tooDeep);
});

test('T1.3 PackProvider 可选 exportIndexEntries 校验与注册表 _snapshot/restore 原子无污染', () => {
  const baseProvider = {
    id: 'ext-pack',
    async search() { return []; },
    async resolve() { return {}; },
    async lockDigest() { return `sha256:${'0'.repeat(64)}`; },
  };
  assert.equal(validatePackProvider(baseProvider), baseProvider);
  const withIndex = { ...baseProvider, exportIndexEntries() { return []; } };
  assert.equal(validatePackProvider(withIndex), withIndex);
  for (const bad of [null, 123, 'fn', {}, []]) {
    assert.throws(
      () => validatePackProvider({ ...baseProvider, exportIndexEntries: bad }),
      { name: 'CoreError', code: 'INVALID_SPI', path: '/exportIndexEntries' },
    );
  }
  const throwing = Object.defineProperty({ ...baseProvider }, 'exportIndexEntries', { get() { throw new Error('boom'); } });
  assert.throws(
    () => validatePackProvider(throwing),
    { name: 'CoreError', code: 'INVALID_SPI', path: '/exportIndexEntries' },
  );

  // RenderBackendRegistry: _snapshot / restore 与失败注册零污染
  const bReg = createRenderBackendRegistry();
  const snap0 = bReg._snapshot();
  assert.throws(() => bReg.register({ id: 'broken-be', deviceClass: 'quantum', open() {} }), CoreError);
  assert.equal(bReg.has('broken-be'), false);
  const customA = { id: 'ext.alpha', deviceClass: 'gpu', async open() {} };
  bReg.register(customA);
  bReg.unregister('page');
  assert.equal(bReg.has('ext.alpha'), true);
  assert.equal(bReg.has('page'), false);
  // 损坏快照恢复必须先全量校验，失败时零污染当前表
  assert.throws(() => bReg.restore(null), { name: 'CoreError', code: 'INVALID_SPI', path: '/snapshot' });
  assert.throws(() => bReg.restore({ entries: [['bad', { id: 'bad', deviceClass: 'nope', open() {} }]] }), CoreError);
  assert.equal(bReg.has('ext.alpha'), true);
  // 合法快照恢复精确回滚状态
  bReg.restore(snap0);
  assert.equal(bReg.has('ext.alpha'), false);
  assert.equal(bReg.has('page'), true);
  assert.deepEqual(bReg.list().map(item => item.id), ['webgpu', 'blender', 'pathtrace', 'page']);

  // PackProviderRegistry: _snapshot / restore 与失败注册零污染
  const pReg = createPackProviderRegistry();
  const pSnap = pReg._snapshot();
  assert.throws(() => pReg.register({ ...baseProvider, exportIndexEntries: 'not-a-fn' }), CoreError);
  assert.equal(pReg.has('ext-pack'), false);
  pReg.register(withIndex);
  assert.equal(pReg.has('ext-pack'), true);
  assert.throws(() => pReg.restore({ entries: [['mismatch', withIndex]] }), CoreError);
  assert.equal(pReg.has('ext-pack'), true);
  pReg.restore(pSnap);
  assert.equal(pReg.has('ext-pack'), false);
  assert.equal(pReg.has('mit'), true);
});
