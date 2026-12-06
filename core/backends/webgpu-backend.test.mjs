import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createWebGpuRenderBackend } from './webgpu/backend.mjs';
import { createAuxPass } from './webgpu/aov.mjs';
import * as THREE from 'three-webgpu/webgpu';
export const BEIMING_TEST_SERIAL = '验证挂起读回响应 AbortSignal 的墙钟上界，需独占串行避免并发抖动';

test('辅助层材质替换中途抛错后已替换的网格恢复原材质', async () => {
  const scene = new THREE.Scene();
  const first = new THREE.Mesh(), second = new THREE.Mesh();
  const material = first.material;
  const failure = new Error('unavailable material');
  Object.defineProperty(second.material, 'side', { get() { throw failure; } });
  scene.add(first, second);
  const pass = createAuxPass(THREE, THREE.TSL, { scene, entities: {} }, { entities: [] });
  const renderer = { getClearColor: () => new THREE.Color(), getClearAlpha: () => 1, setClearColor() {} };
  try {
    await assert.rejects(pass.draw(renderer, {}, [1, 1], 0), (error) => error === failure);
    assert.equal(first.material, material);
  } finally { pass.dispose(); }
});

test('RenderBackend 把宿主结果收成零 Base64 的 FramePacket，并透传 AOV 与 sceneQuery', async () => {
  const calls = [];
  const backend = createWebGpuRenderBackend({
    openHost: async () => ({
      open: async () => ({
        render: async (frame, opts, want) => {
          calls.push({ frame, opts, want });
          return {
            width: 1,
            height: 1,
            colorF32: new Float32Array([0, 0.5, 1, 1]),
            layers: { depth: { data: new Float32Array([2]) } },
            meta: { frame: 7, entities: [{ name: 'box' }], texts: [], stats: { luma: { p50: 0.5 } } },
          };
        },
        query: async (frame, query) => ({ kind: query.kind, frame }),
        close: async () => calls.push('close'),
      }),
      close: async () => calls.push('host-close'),
    }),
  });
  assert.equal(backend.id, 'webgpu');
  assert.equal(backend.deviceClass, 'gpu');
  assert.deepEqual(backend.capabilities, { aov: ['depth', 'normal', 'objectId'], sceneQuery: ['bbox3d', 'anchor', 'belowGround'] });

  const session = await backend.open({ input: { shot: {} }, env: {} });
  const packet = await session.renderFrame(2, { aov: ['depth'] });
  assert.equal(packet.frame, 7);
  assert.equal(packet.format, 'rgba16f');
  assert.deepEqual([...packet.pixels], [0x0000, 0x3800, 0x3c00, 0x3c00]);
  assert.deepEqual([...packet.aux.get('depth')], [2]);
  assert.deepEqual(calls[0].want, ['color', 'meta', 'depth']);
  assert.deepEqual(await session.queryScene(2, { kind: 'bbox3d' }), { kind: 'bbox3d', frame: 2 });
  await session.close();
  assert.deepEqual(calls.slice(-2), ['close', 'host-close']);
  await assert.rejects(() => session.renderFrame(2), /已经关闭/);
  await assert.rejects(() => session.inspectFrame(2), /已经关闭/);
  await assert.rejects(() => session.queryScene(2, { kind: 'bbox3d' }), /已经关闭/);
});

test('RenderBackend 拒绝未知 AOV 与缺 input/env 的 shotPlan', async () => {
  const backend = createWebGpuRenderBackend({
    openHost: async () => ({ open: async () => ({ render: async () => ({}), close: async () => {} }), close: async () => {} }),
  });
  await assert.rejects(() => backend.open({ input: {} }), /input 与 env/);
  const session = await backend.open({ input: {}, env: {} });
  await assert.rejects(() => session.renderFrame(0, { aov: ['motion'] }), /aov 只能是/);
});

test('host.open 抛错时恰好关闭宿主一次并保留原始错误', async () => {
  let closeCalls = 0;
  const backend = createWebGpuRenderBackend({
    openHost: async () => ({
      open: async () => { throw new Error('open boom'); },
      close: async () => { closeCalls++; },
    }),
  });
  await assert.rejects(() => backend.open({ input: {}, env: {} }), /open boom/);
  assert.equal(closeCalls, 1);
});

test('session.close 抛错时仍在 finally 路径恰好关闭宿主一次', async () => {
  let closeCalls = 0;
  const backend = createWebGpuRenderBackend({
    openHost: async () => ({
      open: async () => ({ close: async () => { throw new Error('session close boom'); } }),
      close: async () => { closeCalls++; },
    }),
  });
  const session = await backend.open({ input: {}, env: {} });
  await assert.rejects(() => session.close(), /session close boom/);
  await session.close().catch(() => {});
  assert.equal(closeCalls, 1);
});

test('挂起的读回在 abort 后立即退出并触发清理，迟到的失败已被接收', async () => {
  const controller = new AbortController(), read = Promise.withResolvers(), close = Promise.withResolvers();
  let closing = false;
  const backend = createWebGpuRenderBackend({ openHost: async () => ({
    open: async () => ({ render: () => read.promise, close: () => { closing = true; return close.promise; } }),
    close: async () => {},
  }) });
  const session = await backend.open({ input: {}, env: { signal: controller.signal } });
  const rendered = session.renderFrame(0);
  await Promise.resolve();
  const began = performance.now();
  controller.abort(new Error('stop readback'));
  await assert.rejects(rendered, /stop readback/);
  assert.ok(performance.now() - began < 50);
  assert.equal(closing, true);
  read.reject(new Error('late GPU error'));
  close.resolve();
  await session.close();
});

test('inspectFrame 与 queryScene 尊重中止信号且不调用已中止的宿主', async () => {
  const controller = new AbortController();
  let calls = 0;
  const backend = createWebGpuRenderBackend({
    openHost: async () => ({
      open: async () => ({
        render: async () => { calls++; return { meta: {} }; },
        query: async () => { calls++; return {}; },
        close: async () => {},
      }),
      close: async () => {},
    }),
  });
  const session = await backend.open({ input: {}, env: {} }, controller.signal);
  controller.abort(new Error('stop requested'));
  await assert.rejects(() => session.inspectFrame(0), /stop requested/);
  await assert.rejects(() => session.queryScene(0, { kind: 'bbox3d' }), /stop requested/);
  assert.equal(calls, 0);
});

for (const stage of ['host', 'session', 'renderFrame', 'inspectFrame', 'queryScene']) {
  test(`异步 ${stage} 期间取消，丢弃结果并释放已获得的资源`, async () => {
    const controller = new AbortController(), reason = new Error('cancelled in flight');
    const entered = Promise.withResolvers(), finish = Promise.withResolvers();
    const closed = [];
    async function pause(at, value) {
      if (at === stage) {
        entered.resolve();
        await finish.promise;
      }
      return value;
    }
    const backend = createWebGpuRenderBackend({
      openHost: ({ signal }) => {
        assert.equal(signal, controller.signal);
        return pause('host', {
          close: () => closed.push('host'),
          open: (_input, env) => {
            assert.equal(env.signal, signal);
            return pause('session', {
              close: () => closed.push('session'),
              render: (_frame, _opts, want) => pause(want.includes('color') ? 'renderFrame' : 'inspectFrame', {}),
              query: () => pause('queryScene', {}),
            });
          },
        });
      },
    });
    const opening = backend.open({ input: {}, env: { signal: controller.signal } });
    const operation = ['host', 'session'].includes(stage) ? opening : (await opening)[stage](0);
    await entered.promise;
    controller.abort(reason);
    finish.resolve();
    await assert.rejects(operation, (error) => error === reason);
    assert.deepEqual(closed, stage === 'host' ? ['host'] : ['session', 'host']);
  });
}
