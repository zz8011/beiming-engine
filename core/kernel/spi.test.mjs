import assert from 'node:assert/strict';
import test from 'node:test';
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

test('注册表接受类方法，并拒绝从非类原型继承的契约', () => {
  class Backend {
    id = 'class-backend';
    deviceClass = 'cpu';
    async open() {}
  }
  assert.ok(validateRenderBackend(new Backend()) instanceof Backend);
  assert.throws(() => validateRenderBackend(Object.create(backend)), CoreError);
  assert.throws(() => validateFramePacket(Object.create(packet())), CoreError);
});

for (const key of ['__proto__', 'constructor', 'prototype']) {
  test(`SPI 边界拒绝自有危险键 ${key}`, async () => {
    const nested = { extra: [{ [key]: {} }] };
    for (const [validate, value] of [[validateRenderBackend, backend], [validatePackProvider, createBuiltinMitPackProvider()],
      [validateJobStore, store], [validateClaimedShard, shard], [validateClusterExecutor, adaptClusterExecutor('local', async () => {})], [validateFramePacket, packet()]]) {
      assert.throws(() => validate({ ...value, ...nested }), CoreError);
    }
    assert.throws(() => validateFramePacket({ ...packet(), aux: new Map([[key, new Float32Array(4)]]) }), CoreError);
    await assert.rejects(createBuiltinMitPackProvider().resolve('mit/solid-bg@1', { backend: 'page', overrides: nested }), CoreError);
  });
}
