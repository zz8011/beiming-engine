import assert from 'node:assert/strict';
import { test } from 'node:test';
import { validateRenderBackend } from '../kernel/spi.mjs';
import createRenderBackendDefault, {
  BACKEND_ALIAS_MAP,
  createCoreRenderBackend,
  createRenderBackend,
  resolveBackendAlias,
} from './index.mjs';

test('BACKEND_ALIAS_MAP 与 resolveBackendAlias 覆盖全部别名与幂等规范 ID', () => {
  const cases = [
    ['webgpu', 'beiming-webgpu'],
    ['three', 'beiming-webgpu'],
    ['raster-tsl', 'beiming-webgpu'],
    ['page', 'beiming-page'],
    ['legacy-page', 'beiming-page'],
    ['raea', 'beiming-raea'],
    ['ext.raea', 'beiming-raea'],
    ['pathtrace', 'beiming-pt'],
    ['ext.pt', 'beiming-pt'],
    ['core', 'beiming-core-pt'],
    ['ext.vork', 'beiming-vork'],
    ['blender', 'ext.blender'],
    ['beiming-webgpu', 'beiming-webgpu'],
    ['beiming-page', 'beiming-page'],
    ['beiming-raea', 'beiming-raea'],
    ['beiming-pt', 'beiming-pt'],
    ['beiming-vork', 'beiming-vork'],
    ['beiming-core-pt', 'beiming-core-pt'],
    ['ext.blender', 'ext.blender'],
  ];
  for (const [input, expected] of cases) {
    assert.equal(resolveBackendAlias(input), expected, `resolveBackendAlias(${input})`);
    assert.equal(BACKEND_ALIAS_MAP[input], expected, `BACKEND_ALIAS_MAP[${input}]`);
  }
});

test('resolveBackendAlias 拒绝非法类型、空白、控制字符、不安全键与未知非规范 ID', () => {
  const invalid = [undefined, null, 5, '', '  ', '\t', 'HasUpper', '__proto__', 'constructor', 'prototype', 'foo', 'custom-backend'];
  for (const input of invalid) {
    assert.throws(() => resolveBackendAlias(input), (error) => error.code === 'INVALID_VALUE' && error.path === '/id', `input=${String(input)}`);
  }
});

test('createRenderBackend 设备类冲突 Fail-Closed 拒收', () => {
  assert.throws(() => createRenderBackend({ id: 'page', deviceClass: 'gpu' }), (error) => error.code === 'INVALID_VALUE' && error.path === '/deviceClass');
  assert.throws(() => createRenderBackend({ id: 'webgpu', deviceClass: 'cpu' }), (error) => error.code === 'INVALID_VALUE' && error.path === '/deviceClass');
  assert.throws(() => createRenderBackend({ id: 'webgpu', deviceClass: 'bogus' }), (error) => error.code === 'INVALID_VALUE' && error.path === '/deviceClass');
  assert.equal(createRenderBackend({ id: 'page', deviceClass: 'cpu' }).deviceClass, 'cpu');
  assert.equal(createRenderBackend({ id: 'webgpu', deviceClass: 'gpu' }).deviceClass, 'gpu');
});

test('createRenderBackend 默认绑定 beiming-webgpu 宿主并在缺 WebGPU 时 Fail-Closed 抛 ENV_BACKEND_UNAVAILABLE', async () => {
  let probeCalls = 0;
  const webgpu = createRenderBackend({
    id: 'webgpu',
    probe: async () => {
      probeCalls++;
      return { available: false, reason: 'simulated-no-webgpu' };
    },
  });
  assert.equal(webgpu.id, 'beiming-webgpu');
  assert.equal(webgpu.canonicalId, 'beiming-webgpu');
  assert.equal(webgpu.deviceClass, 'gpu');
  assert.deepEqual(webgpu.capabilities, { aov: ['depth', 'normal', 'objectId'], sceneQuery: ['bbox3d', 'anchor', 'belowGround'] });
  assert.ok(Object.isFrozen(webgpu));
  assert.equal(validateRenderBackend(webgpu), webgpu);

  await assert.rejects(
    () => webgpu.open({ output: { size: [16, 16], fps: '24/1' }, module: 'plan.mjs' }),
    (error) => error.code === 'ENV_BACKEND_UNAVAILABLE'
      && error.exitCode === 3
      && error.httpStatus === 503
      && error.legacyCode === 'env.backend-unavailable',
  );
  assert.equal(probeCalls, 1, '未手动注入宿主时必须经由默认 core/backends/webgpu/host.mjs 路径探测');

  // 无手动宿主参数直接构造 beiming-webgpu 同样绑定到真实 WebGPU 适配层（空计划触发参数校验而非 missingHostBackend）
  const bareWebgpu = createRenderBackend({ id: 'beiming-webgpu' });
  assert.equal(validateRenderBackend(bareWebgpu), bareWebgpu);
  await assert.rejects(() => bareWebgpu.open({}), TypeError);

  const page = createRenderBackend({ id: 'page' });
  assert.equal(page.id, 'beiming-page');
  assert.equal(page.deviceClass, 'cpu');
  assert.deepEqual(page.capabilities, { aov: [], sceneQuery: [] });
  assert.equal(validateRenderBackend(page), page);
  await assert.rejects(() => page.open({}), (error) => error.code === 'ENV_BACKEND_UNAVAILABLE' && error.exitCode === 3);

  const blender = createRenderBackend({ id: 'blender' });
  assert.equal(blender.id, 'ext.blender');
  assert.equal(blender.deviceClass, 'gpu');
  assert.equal(validateRenderBackend(blender), blender);
  await assert.rejects(() => blender.open({}), (error) => error.code === 'ENV_BACKEND_UNAVAILABLE' && error.exitCode === 3);
});

test('createRenderBackend 注入离屏宿主后 renderFrame 透传 format 与 aov', async () => {
  const calls = [];
  const backend = createRenderBackend({
    id: 'three',
    openOffscreenHost: async ({ width, height }) => ({
      load: async () => ({ work: true }),
      renderFrame: async (work, frame, opts) => {
        calls.push({ work, frame, opts });
        if (opts.aov?.length) {
          return {
            width,
            height,
            colorF32: new Float32Array(width * height * 4),
            layers: { depth: { data: new Float32Array(width * height) } },
            meta: { frame, entities: [], texts: [], stats: { luma: null } },
          };
        }
        return new Uint8Array(width * height * 4).fill(200);
      },
      dispose: async () => {},
    }),
  });

  assert.equal(backend.id, 'beiming-webgpu');
  assert.equal(backend.canonicalId, 'beiming-webgpu');
  assert.equal(backend.deviceClass, 'gpu');
  assert.ok(Object.isFrozen(backend));
  assert.equal(validateRenderBackend(backend), backend);

  const session = await backend.open({ output: { size: [2, 2], fps: 24 }, module: 'plan.module' });
  const rgba8 = await session.renderFrame(0, { format: 'rgba8' });
  assert.equal(rgba8.format, 'rgba8');
  assert.deepEqual([...rgba8.pixels], new Array(16).fill(200));

  const aov = await session.renderFrame(1, { aov: ['depth'] });
  assert.equal(aov.format, 'rgba16f');
  assert.ok(aov.aux.has('depth'));

  const bare = await session.renderFrame(2);
  assert.equal(bare.format, 'rgba8');
  assert.deepEqual(calls.map((call) => call.frame), [0, 1, 2]);
});

test('createRenderBackend 拒绝未知非规范 ID 与非对象入参', () => {
  assert.throws(() => createRenderBackend({ id: 'foo' }), (error) => error.code === 'INVALID_VALUE' && error.path === '/id');
  assert.throws(() => createRenderBackend(null), (error) => error.code === 'INVALID_VALUE');
  assert.throws(() => createRenderBackend([]), (error) => error.code === 'INVALID_VALUE');
  assert.throws(() => createRenderBackend({}), (error) => error.code === 'INVALID_VALUE' && error.path === '/id');
});

test('createCoreRenderBackend 与 default 导出指向同一入口', () => {
  assert.equal(createCoreRenderBackend, createRenderBackend);
  assert.equal(createRenderBackendDefault, createRenderBackend);
});

test('createRenderBackend 接入全部 8 类规范后端并在缺二进制/锁失配时 Fail-Closed 抛 ENV_BACKEND_UNAVAILABLE (exitCode=3)', async () => {
  const ipcBacked = ['beiming-raea', 'beiming-pt', 'beiming-vork', 'beiming-core-pt', 'ext.blender', 'ext.custom-plug'];
  for (const id of ipcBacked) {
    const backend = createRenderBackend({ id, env: {} });
    assert.equal(backend.id, id);
    assert.equal(backend.deviceClass, 'gpu');
    assert.equal(validateRenderBackend(backend), backend);
    await assert.rejects(
      () => backend.open({ id: 's1' }),
      (error) => error.code === 'ENV_BACKEND_UNAVAILABLE' && error.exitCode === 3 && error.httpStatus === 503,
    );
  }
});
