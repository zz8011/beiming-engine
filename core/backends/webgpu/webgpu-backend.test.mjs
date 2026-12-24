// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { agxEval } from '../../media/color/agx.mjs';
import { createWebGpuRenderBackend } from './backend.mjs';

const agxBytes = (rgb) => agxEval(rgb, { look: 'mhc', encodeSrgb: true }).map((v) => Math.round(v * 255));

test('T0.2 renderFrame({ format: rgba8|rgba16f, aov }) 确定性线性转 AgX sRGB8 且保留 AOV', async () => {
  // 1) 离屏宿主返回 colorF32 与 rgba16f 时请求 format:'rgba8' 确定性经 AgX 视图链转 sRGB8（alpha 0.5 -> 128）
  const offBackend = createWebGpuRenderBackend({
    openOffscreenHost: async () => ({
      async load() { return {}; },
      async renderFrame(_work, frame) {
        if (frame === 0) {
          return {
            width: 1,
            height: 1,
            colorF32: new Float32Array([0.5, 0, 1, 0.5]),
            layers: { depth: { data: new Float32Array([3.25]) } },
            meta: { frame: 0, entities: [{ name: 'hero' }], texts: [] },
          };
        }
        // 平面 gbrpf32le（线性光 G|B|R，这里 G=0.5, B=0, R=1）：请求 rgba16f 时转交错 half-float RGBA 并补不透明 alpha
        if (frame === 2) return { width: 1, height: 1, colorSpace: 'linear-rec709', format: 'gbrpf32le', pixels: new Float32Array([0.5, 0, 1]) };
        return {
          frame: 1,
          width: 1,
          height: 1,
          colorSpace: 'linear-rec709',
          format: 'rgba16f',
          pixels: new Uint16Array([0x3800, 0x0000, 0x3c00, 0x3c00]),
          layers: { objectId: new Uint32Array([7]) },
        };
      },
      async dispose() {},
    }),
  });
  const offSession = await offBackend.open({ output: { size: [1, 1], fps: 24 }, module: 'm.mjs' });
  const f0 = await offSession.renderFrame(0, { format: 'rgba8', aov: ['depth'] });
  assert.equal(f0.format, 'rgba8');
  assert.equal(f0.colorSpace, 'srgb');
  assert.ok(f0.pixels instanceof Uint8Array);
  assert.deepEqual([...f0.pixels], [...agxBytes([0.5, 0, 1]), 128]);
  assert.deepEqual([...f0.aux.get('depth')], [3.25]);
  assert.deepEqual(f0.telemetry, { entities: [{ name: 'hero' }], texts: [], luma: null });

  const f1 = await offSession.renderFrame(1, { format: 'rgba8', aov: ['objectId'] });
  assert.equal(f1.format, 'rgba8');
  assert.equal(f1.colorSpace, 'srgb');
  assert.deepEqual([...f1.pixels], [...agxBytes([0.5, 0, 1]), 255]);
  assert.deepEqual([...f1.aux.get('objectId')], [7]);

  const f1Raw = await offSession.renderFrame(1, { format: 'rgba16f', aov: ['objectId'] });
  assert.equal(f1Raw.format, 'rgba16f');
  assert.equal(f1Raw.colorSpace, 'linear-rec709');
  assert.deepEqual([...f1Raw.pixels], [0x3800, 0x0000, 0x3c00, 0x3c00]);
  const f2 = await offSession.renderFrame(2, { format: 'rgba16f' });
  assert.deepEqual([...f2.pixels], [0x3c00, 0x3800, 0x0000, 0x3c00]);
  assert.equal(f2.colorSpace, 'linear-rec709');
  const planar8 = await offSession.renderFrame(2, { format: 'rgba8' });
  assert.equal(planar8.colorSpace, 'srgb');
  assert.deepEqual([...planar8.pixels], [...agxBytes([1, 0.5, 0]), 255]);
  await assert.rejects(() => offSession.renderFrame(0, { format: 'yuv420p' }), TypeError);
  await offSession.close();

  // 2) Legacy openHost 路径同样支持 format:'rgba8' 线性转 AgX sRGB8 + AOV
  const legBackend = createWebGpuRenderBackend({
    openHost: async () => ({
      open: async () => ({
        render: async (frame) => ({
          width: 1,
          height: 1,
          colorF32: new Float32Array([0.5, 0.5, 0.5, 1]),
          layers: { depth: { data: new Float32Array([9]) } },
          meta: { frame, entities: [], texts: [] },
        }),
        close: async () => {},
      }),
      close: async () => {},
    }),
  });
  const legSession = await legBackend.open({ input: {}, env: {} });
  const legPkt = await legSession.renderFrame(4, { format: 'rgba8', aov: ['depth'] });
  assert.equal(legPkt.format, 'rgba8');
  assert.equal(legPkt.colorSpace, 'srgb');
  assert.deepEqual([...legPkt.pixels], [...agxBytes([0.5, 0.5, 0.5]), 255]);
  assert.deepEqual([...legPkt.aux.get('depth')], [9]);
  await legSession.close();
});

test('rgba16f 回读中 +Inf / -Inf / NaN 在 RGB 和 alpha 上一律 Fail-Closed 抛 VERIFY_PIXEL_NON_FINITE', async (t) => {
  const cases = [
    new Uint16Array([0x7c00, 0x0000, 0x0000, 0x3c00]),
    new Uint16Array([0x0000, 0xfc00, 0x0000, 0x3c00]),
    new Uint16Array([0x0000, 0x0000, 0x7e00, 0x3c00]),
    new Uint16Array([0x0000, 0x0000, 0x0000, 0x7c00]),
    new Uint16Array([0x0000, 0x0000, 0x0000, 0xfc00]),
    new Uint16Array([0x0000, 0x0000, 0x0000, 0x7e00]),
  ];
  const backend = createWebGpuRenderBackend({
    openOffscreenHost: async () => ({
      load: async () => ({}),
      renderFrame: async (_work, frame) => ({ width: 1, height: 1, colorSpace: 'linear-rec709', format: 'rgba16f', pixels: cases[frame] }),
      dispose: async () => {},
    }),
  });
  const session = await backend.open({ output: { size: [1, 1], fps: 24 }, module: 'm.mjs' });
  t.after(() => session.close());
  for (let i = 0; i < cases.length; i++) {
    await assert.rejects(() => session.renderFrame(i, { format: 'rgba8' }), (err) => err.code === 'VERIFY_PIXEL_NON_FINITE');
  }
});

test('PR #77 R2 P1-4: wrapOffscreenSession 按 (srcFormat, srcColorSpace) 完整分派并拒收错配帧', async () => {
  const rgba8 = (colorSpace) => ({ width: 1, height: 1, colorSpace, format: 'rgba8', pixels: new Uint8Array([128, 0, 255, 255]) });
  const backend = createWebGpuRenderBackend({
    openOffscreenHost: async () => ({
      async load() { return {}; },
      async renderFrame(_work, frame) {
        if (frame === 0) return { width: 1, height: 1, colorSpace: 'srgb', format: 'rgba8', pixels: new Uint8Array([188, 0, 255, 255]) };
        if (frame === 1) return rgba8('linear-rec709');
        if (frame === 2) return rgba8('linear-rec709');
        if (frame === 3) return { width: 1, height: 1, colorSpace: 'srgb', format: 'rgba16f', pixels: new Uint16Array([0, 0, 0, 0]) };
        return { width: 1, height: 1, colorSpace: 'linear-rec709', format: 'rgba16f', pixels: new Uint8Array([1, 2, 3, 4]) };
      },
      async dispose() {},
    }),
  });
  const session = await backend.open({ output: { size: [1, 1], fps: 24 }, module: 'm.mjs' });

  // rgba8(srgb) → rgba16f：施 sRGB EOTF（188 → 0.5029 → 0x3806）
  const f0 = await session.renderFrame(0, { format: 'rgba16f' });
  assert.equal(f0.colorSpace, 'linear-rec709');
  assert.deepEqual([...f0.pixels], [0x3806, 0x0000, 0x3c00, 0x3c00]);

  // rgba8(linear-rec709) → rgba16f：不施 sRGB EOTF（128/255 → 0x3804）
  assert.deepEqual([...(await session.renderFrame(1, { format: 'rgba16f' })).pixels], [0x3804, 0x0000, 0x3c00, 0x3c00]);

  // rgba8(linear-rec709) → rgba8：先线性→sRGB 编码，不再把线性字节直接强标 srgb
  const f2 = await session.renderFrame(2, { format: 'rgba8' });
  assert.equal(f2.colorSpace, 'srgb');
  assert.deepEqual([...f2.pixels], [188, 0, 255, 255]);

  // 矛盾组合（srgb+rgba16f）与视图错配帧必须 Fail-Closed 拒收
  await assert.rejects(() => session.renderFrame(3, { format: 'rgba16f' }), TypeError);
  await assert.rejects(() => session.renderFrame(4, { format: 'rgba16f' }), TypeError);

  await session.close();
});
