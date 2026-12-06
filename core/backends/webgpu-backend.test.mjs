import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createWebGpuRenderBackend } from './webgpu/backend.mjs';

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
});

test('RenderBackend 拒绝未知 AOV 与缺 input/env 的 shotPlan', async () => {
  const backend = createWebGpuRenderBackend({
    openHost: async () => ({ open: async () => ({ render: async () => ({}), close: async () => {} }), close: async () => {} }),
  });
  await assert.rejects(() => backend.open({ input: {} }), /input 与 env/);
  const session = await backend.open({ input: {}, env: {} });
  await assert.rejects(() => session.renderFrame(0, { aov: ['motion'] }), /aov 只能是/);
});
