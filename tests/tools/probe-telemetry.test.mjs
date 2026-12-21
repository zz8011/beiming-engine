// P1 控制面与体检摘要接线测试：verbs/run-pipeline/local-executor 透传、server.mjs 去假 meta、
// Tier-0 线性像素统计、Tier-1 空间摘要与 400tok/1400char 硬预算、4 个校准场景通用离屏适配及端到端实测。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { preview, render } from '../../core/api/verbs.mjs';
import { createV4ControlPlane } from '../../core/api/server.mjs';
import { createRenderBackendRegistry, validateRenderBackend } from '../../core/kernel/spi.mjs';
import { probeOffscreenGpu } from '../../core/backends/webgpu/host.mjs';
import { lumaStats, clipStats } from '../../beiming/host/page/measure.js';
import { statsSummary, withinBudget, estimateTokens, TOKEN_LIMIT, CHAR_LIMIT } from '../../beiming/observe/query.mjs';
import { buildProbeMeta, rgba8ToLinearFloat32 } from '../../beiming/api/probe-telemetry.mjs';
import { createV4Runtime } from '../../beiming/api/render-runtime.mjs';

function makeRgba8(width, height, fillFn) {
  const out = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const [r, g, b, a = 255] = fillFn(x, y);
      const o = (y * width + x) * 4;
      out[o] = r; out[o + 1] = g; out[o + 2] = b; out[o + 3] = a;
    }
  }
  return out;
}

function makeFakeBackend({ telemetry = undefined } = {}) {
  const calls = [];
  const backend = validateRenderBackend({
    id: 'page',
    deviceClass: 'cpu',
    capabilities: { aov: ['depth', 'objectId'], sceneQuery: ['bbox2d'] },
    async open(shot) {
      return {
        async renderFrame(frame, opts) {
          calls.push({ frame, opts: structuredClone(opts ?? null) });
          const [w, h] = shot.output.size;
          const pixels = makeRgba8(w, h, (x) => (x < w / 2 ? [30, 60, 120] : [200, 180, 140]));
          return {
            frame, width: w, height: h, colorSpace: 'srgb', format: 'rgba8', pixels,
            ...(telemetry ? { telemetry } : {}),
          };
        },
        async close() {},
      };
    },
  });
  return { registry: createRenderBackendRegistry({ backends: [backend] }), calls };
}

const SIMPLE_SPEC = {
  irVersion: '1.0',
  id: 'probe-wire-test',
  seed: 0,
  output: { size: [32, 16], fps: '24/1', frames: 6 },
  shots: [{ id: 's01', in: 0, out: 6, backend: 'page', module: 's01.mjs', colorRef: 'srgb' }],
};

test('preview 透传 inspect 与 aov 到 session.renderFrame，并保留 packet.telemetry 且不破坏 meta；普通 render 不传 inspect', async () => {
  const spatial = {
    tier: 'spatial',
    frame: 2,
    size: [32, 16],
    entities: [{ id: 1, name: 'hero', role: 'hero', bbox2d: [4, 2, 28, 14], pxArea: 0.56, margins: [0.125, 0.125, 0.125, 0.125], visible: 1 }],
    texts: [],
    warnings: [],
  };
  const { registry, calls } = makeFakeBackend({ telemetry: { entities: spatial.entities, texts: [], spatial } });

  const prevInspect = await preview(SIMPLE_SPEC, { backends: registry, at: [2], scale: 1, inspect: true, aov: ['depth', 'objectId'] });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], { frame: 2, opts: { aov: ['depth', 'objectId'], inspect: true } });
  assert.equal(prevInspect.frames.length, 1);
  assert.deepEqual(prevInspect.frames[0].telemetry.spatial, spatial);
  assert.deepEqual(prevInspect.frames[0].meta.bbox2d, [4, 2, 28, 14], '保留既有 spatialMeta 字段');

  calls.length = 0;
  const prevPlain = await preview(SIMPLE_SPEC, { backends: registry, at: [1], scale: 1 });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].opts.inspect, undefined, '未请求 inspect 时不传 inspect:true');
  assert.deepEqual(calls[0].opts.aov, []);
  assert.equal(prevPlain.frames[0].telemetry.spatial.frame, 2);

  calls.length = 0;
  await render(SIMPLE_SPEC, { backends: registry });
  assert.equal(calls.length, 6);
  for (const call of calls) {
    assert.equal(call.opts.inspect, undefined, '普通 render 绝不触发 inspect 开销');
  }

  const noTel = makeFakeBackend({ telemetry: undefined });
  const prevNoTel = await preview(SIMPLE_SPEC, { backends: noTel.registry, at: [0], scale: 1 });
  assert.equal(prevNoTel.frames[0].telemetry, null);
});

test('server.mjs probe 合并真实 rendered.meta、不重复塞进 preview.meta，且兼容无 meta 的旧 mock probeRenderer', async () => {
  const customMeta = {
    tier: 'pixel',
    size: [320, 180],
    flat: false,
    stats: { p1: 0.02, p50: 0.21, p99: 0.88, clipHigh: 0, clipLow: 0, dynamicRangeStops: 5.46 },
    warnings: [],
    truncated: false,
    rev: 999,
    diskWrites: 42,
    transient: false,
  };
  const plane = createV4ControlPlane({
    probeRenderer: async () => ({
      format: 'png', width: 320, height: 180, channel: 'beauty', flat: false, dataUrl: 'data:image/png;base64,AA==',
      meta: customMeta,
    }),
  });
  await plane.compileOpen({ id: 'f_real_meta' });
  const res = await plane.probe('f_real_meta', { shotId: 's01', frame: 0 });
  assert.equal(res.meta.format, 'meta/0.1');
  assert.equal(res.meta.tier, 'pixel');
  assert.deepEqual(res.meta.stats, customMeta.stats);
  assert.equal(res.meta.rev, 1, '服务端 rev 不可被 renderer 伪造');
  assert.equal(res.meta.diskWrites, 0, '服务端 diskWrites 不可被 renderer 伪造');
  assert.equal(res.meta.transient, true, '服务端 transient 不可被 renderer 伪造');
  assert.equal(Object.hasOwn(res.preview, 'meta'), false, 'preview 不应重复携带 meta 浪费 token');

  const legacyPlane = createV4ControlPlane({
    probeRenderer: async ({ channel }) => ({ width: 16, height: 9, channel }),
  });
  await legacyPlane.compileOpen({ id: 'f_legacy_meta' });
  const legacy = await legacyPlane.probe('f_legacy_meta', { shotId: 's01', frame: 0 });
  assert.deepEqual(legacy.meta, { format: 'meta/0.1', rev: 1, transient: true, diskWrites: 0 });
  assert.deepEqual(legacy.preview, { width: 16, height: 9, channel: 'beauty' });
});

test('probe-telemetry Tier-0 精确 sRGB->Linear 转换并与 measure.js / query.mjs 口径逐位一致', () => {
  const width = 16, height = 8;
  const pixels = makeRgba8(width, height, (x, y) => {
    const v = Math.round(((y * width + x) / (width * height - 1)) * 255);
    return [v, Math.min(255, Math.round(v * 0.8)), Math.max(0, 255 - v), 255];
  });
  const linear = rgba8ToLinearFloat32(pixels);
  const srgbEotf = (b) => {
    const s = b / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  for (const byte of [0, 10, 11, 118, 188, 255]) {
    const sample = rgba8ToLinearFloat32(new Uint8Array([byte, byte, byte, 255]));
    assert.ok(Math.abs(sample[0] - srgbEotf(byte)) < 1e-6, `byte=${byte}`);
  }
  const expected = statsSummary({ luma: lumaStats(linear), ...clipStats(linear) });
  const meta = buildProbeMeta({ width, height, pixels, telemetry: null });
  assert.equal(meta.tier, 'pixel');
  assert.equal(meta.flat, false);
  assert.deepEqual(meta.stats, expected);
  assert.equal(meta.truncated, false);
  assert.deepEqual(meta.warnings, []);

  // 全黑帧
  const blackMeta = buildProbeMeta({ width: 8, height: 8, pixels: makeRgba8(8, 8, () => [0, 0, 0]), telemetry: null });
  assert.equal(blackMeta.flat, true);
  assert.ok(blackMeta.warnings.includes('flatFrame'));
  assert.ok(blackMeta.warnings.includes('crushedBlack'));

  // 全白帧
  const whiteMeta = buildProbeMeta({ width: 8, height: 8, pixels: makeRgba8(8, 8, () => [255, 255, 255]), telemetry: null });
  assert.equal(whiteMeta.flat, true);
  assert.ok(whiteMeta.warnings.includes('flatFrame'));
  assert.ok(whiteMeta.warnings.includes('blownHighlight'));

  // 低动态范围灰蒙蒙帧（非 flat）
  const muddyMeta = buildProbeMeta({
    width: 8, height: 8,
    pixels: makeRgba8(8, 8, (x) => (x < 4 ? [115, 115, 115] : [128, 128, 128])),
    telemetry: null,
  });
  assert.equal(muddyMeta.flat, false);
  assert.ok(muddyMeta.warnings.includes('lowDynamicRange'));
  assert.equal(muddyMeta.warnings.includes('flatFrame'), false);
  assert.equal(muddyMeta.warnings.includes('crushedBlack'), false);
  assert.equal(muddyMeta.warnings.includes('blownHighlight'), false);
});

test('probe-telemetry Tier-1 异常排序、完整告警汇总与 50 实体极端场景严格 <= 400 tokens 且 <= 1400 chars', () => {
  const width = 640, height = 360;
  const pixels = makeRgba8(width, height, (x) => (x < 320 ? [38, 38, 38] : [200, 190, 175]));
  const entities = [];
  for (let i = 0; i < 42; i++) {
    entities.push({
      id: i + 1,
      name: `background_prop_with_very_long_identifier_中文_${String(i).padStart(2, '0')}`,
      bbox2d: [100, 80, 200, 180],
      pxArea: 0.043,
      maskArea: 0.04,
      margins: [0.15, 0.22, 0.68, 0.5],
      outsideFrame: false,
      edgeTouch: { left: false, top: false, right: false, bottom: false },
      visible: 1,
      fgBgLumaContrast: { fgLumaP50: 0.5, bgLumaP50: 0.02, contrastRatio: 7.86, lumaDeltaStops: 4.64, lowContrast: false },
      belowGround: 0,
      nearClip: false,
    });
  }
  // 尾部注入 8 个带各类异常的实体，验证必须排序到前面且被保留
  entities.push(
    {
      id: 43, name: 'hero_cut_edge', role: 'hero',
      bbox2d: [-40, 20, 180, 240], pxArea: 0.18, maskArea: 0.14,
      margins: [-0.0625, 0.055, 0.718, 0.333], outsideFrame: true,
      edgeTouch: { left: true, top: false, right: false, bottom: false },
      visible: 0.32,
      fgBgLumaContrast: { fgLumaP50: 0.18, bgLumaP50: 0.16, contrastRatio: 1.09, lumaDeltaStops: 0.17, lowContrast: true },
      belowGround: 0.25, nearClip: true,
    },
    ...Array.from({ length: 7 }, (_, k) => ({
      id: 44 + k, name: `anomaly_tiny_${k}`, role: 'mustSee',
      bbox2d: [300, 170, 305, 175], pxArea: 0.0001, maskArea: 0.0001,
      margins: [0.46, 0.47, 0.52, 0.51], outsideFrame: false,
      visible: 0.4, belowGround: 0, nearClip: false,
    })),
  );
  assert.equal(entities.length, 50);

  const meta = buildProbeMeta({
    width, height, pixels,
    telemetry: {
      spatial: {
        tier: 'spatial', frame: 0, size: [width, height], entities,
        texts: [{ id: 'title_top', text: 'Oversized Title', bbox2d: [-10, 10, 220, 50] }],
        warnings: ['auxUnsupportedObject'],
      },
    },
  });

  assert.equal(meta.tier, 'spatial');
  assert.equal(meta.entityCount, 50);
  assert.equal(meta.truncated, true);
  assert.equal(meta.entities[0].name, 'hero_cut_edge', '最高严重度异常实体必须排在第一位');
  for (const w of ['outsideFrame', 'lowVisible', 'smallArea', 'lowFgBgContrast', 'belowGround', 'nearClip', 'textOutside', 'auxUnsupportedObject']) {
    assert.ok(meta.warnings.includes(w), `缺少告警 ${w}，实际：${JSON.stringify(meta.warnings)}`);
  }

  // 同时校验直接 meta 与经 server.mjs 包裹后的完整 meta 均严格在预算内
  const rawJson = JSON.stringify(meta);
  const wrappedJson = JSON.stringify({ format: 'meta/0.1', ...meta, rev: 12345, transient: true, diskWrites: 0 });
  assert.equal(withinBudget(rawJson, TOKEN_LIMIT, CHAR_LIMIT), true, `raw 超预算: tok=${estimateTokens(rawJson)} chars=${rawJson.length}`);
  assert.equal(withinBudget(wrappedJson, TOKEN_LIMIT, CHAR_LIMIT), true, `wrapped 超预算: tok=${estimateTokens(wrappedJson)} chars=${wrappedJson.length}`);
});

test('实跑 WebGPU：端到端 probe（老作品降级、空间遮挡/对比度/文字/Line 降级与硬预算）', async (t) => {
  const gpu = await probeOffscreenGpu();
  if (!gpu.available) return t.skip(`Dawn WebGPU 不可用：${gpu.reason}`);

  // 端到端通过 createV4ControlPlane + createV4Runtime().probeRenderer 测试老作品降级与空间作品体检
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'beiming-probe-e2e-'));
  t.after(() => fs.rm(dataDir, { recursive: true, force: true }));
  const plane = createV4ControlPlane({ dataDir, ...createV4Runtime() });

  // 1. 老作品（仅 render）-> 无痛降级 tier: 'pixel'，真实线性 luma/clip/dynamicRangeStops
  await plane.compileOpen({
    id: 'legacy_film',
    spec: {
      irVersion: '1.0', seed: 0,
      output: { size: [320, 180], fps: '24/1', frames: 12 },
      shots: [{ id: 's01', in: 0, out: 12, backend: 'beiming-webgpu', module: 's01.mjs', colorRef: 'srgb', cards: [] }],
    },
  });
  await fs.writeFile(path.join(dataDir, 'films', 'legacy_film', 's01.mjs'), `
export async function build({ THREE, width, height, renderer }) {
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x10233f);
  const camera = new THREE.PerspectiveCamera(40, width / height, 0.1, 50);
  camera.position.set(0, 0, 4);
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(1.4, 1.4, 1.4), new THREE.MeshBasicNodeMaterial({ color: 0xff7a1a }));
  scene.add(mesh);
  return { render(f) { mesh.rotation.set(f * 0.1, f * 0.2, 0); renderer.render(scene, camera); } };
}
`);
  const legacyRes = await plane.probe('legacy_film', { shotId: 's01', frame: 3, maxWidth: 160 });
  assert.equal(legacyRes.ok, true);
  assert.equal(legacyRes.meta.tier, 'pixel');
  assert.equal(legacyRes.meta.flat, false);
  assert.equal(legacyRes.meta.diskWrites, 0);
  assert.equal(legacyRes.rev, 1);
  assert.equal(typeof legacyRes.meta.stats.p50, 'number');
  assert.equal(typeof legacyRes.meta.stats.dynamicRangeStops, 'number');
  assert.equal(Object.hasOwn(legacyRes.preview, 'meta'), false);
  assert.equal(withinBudget(JSON.stringify(legacyRes.meta), TOKEN_LIMIT, CHAR_LIMIT), true);

  // 2. 端到端空间作品：遮挡变化（f=0 遮挡 -> f=1 清零）、低/高主背对比、文字越界/压主体、含 Line 降级不崩
  await plane.compileOpen({
    id: 'synthetic_checks',
    spec: {
      irVersion: '1.0', seed: 0,
      output: { size: [320, 180], fps: '24/1', frames: 4 },
      shots: [{ id: 's01', in: 0, out: 4, backend: 'beiming-webgpu', module: 's01.mjs', colorRef: 'srgb', cards: [] }],
    },
  });
  await fs.writeFile(path.join(dataDir, 'films', 'synthetic_checks', 's01.mjs'), `
export function build({ THREE, width, height, renderer }) {
  const scene = new THREE.Scene();
  scene.background = new THREE.Color().setRGB(0.2, 0.2, 0.2);
  const camera = new THREE.PerspectiveCamera(40, width / height, 0.1, 50);
  camera.position.set(0, 0, 4);
  const mat = new THREE.MeshBasicNodeMaterial({ toneMapped: false });
  mat.color.setRGB(0.21, 0.21, 0.21);
  const box = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), mat);
  box.name = 'subject';
  scene.add(box);
  const blocker = new THREE.Mesh(new THREE.BoxGeometry(1.1, 1.1, 0.1), new THREE.MeshBasicNodeMaterial({ color: 0x050505 }));
  blocker.name = 'blocker';
  blocker.position.set(0, 0, 1.5);
  scene.add(blocker);
  const line = new THREE.Line(
    new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(-1, -1, 0), new THREE.Vector3(1, 1, 0)]),
    new THREE.LineBasicMaterial({ color: 0xffffff }),
  );
  line.visible = false;
  scene.add(line);
  return {
    render(f) {
      if (f === 0) { mat.color.setRGB(0.21, 0.21, 0.21); blocker.visible = false; line.visible = false; }
      else if (f === 1) { mat.color.setRGB(0.95, 0.95, 0.95); blocker.visible = false; line.visible = false; }
      else if (f === 2) { mat.color.setRGB(0.95, 0.95, 0.95); blocker.visible = false; line.visible = true; }
      else { mat.color.setRGB(0.95, 0.95, 0.95); blocker.visible = true; line.visible = false; }
      renderer.render(scene, camera);
    },
    inspect(f) {
      const texts = f === 0 ? [{ id: 't1', text: 'Clip', bbox2d: [-5, 70, 180, 110] }] : [];
      const entities = f === 3
        ? [{ name: 'subject', role: 'hero', object: box }, { name: 'blocker', object: blocker }]
        : [{ name: 'subject', role: 'hero', object: box }];
      return { scene, camera, entities, texts, groundY: null };
    },
  };
}
`);
  const lowC = await plane.probe('synthetic_checks', { shotId: 's01', frame: 0, maxWidth: 320 });
  assert.equal(lowC.meta.tier, 'spatial');
  assert.equal(lowC.rev, 1);
  assert.equal(lowC.meta.diskWrites, 0);
  assert.equal(Object.hasOwn(lowC.preview, 'meta'), false);
  assert.ok(lowC.meta.warnings.includes('lowFgBgContrast'), `低对比度应触发 lowFgBgContrast，实际 ${JSON.stringify(lowC.meta)}`);
  assert.ok(lowC.meta.warnings.includes('textOutside'), '越界文字应触发 textOutside');
  assert.ok(lowC.meta.warnings.includes('textOverlapHero'), '压住 hero 的文字应触发 textOverlapHero');
  assert.equal(withinBudget(JSON.stringify(lowC.meta), TOKEN_LIMIT, CHAR_LIMIT), true);

  const highC = await plane.probe('synthetic_checks', { shotId: 's01', frame: 1, maxWidth: 320 });
  assert.equal(highC.meta.warnings.includes('lowFgBgContrast'), false, `高对比度应清零 lowFgBgContrast，实际 ${JSON.stringify(highC.meta)}`);
  assert.equal(highC.meta.warnings.includes('belowGround'), false, 'groundY:null 不应误报穿地');
  assert.ok(highC.meta.entities[0].fgBgLumaContrast.contrastRatio > 3, '高对比度比值应显著大于 3');

  const lineFallback = await plane.probe('synthetic_checks', { shotId: 's01', frame: 2, maxWidth: 320 });
  assert.equal(lineFallback.ok, true, '含 Line 场景不得崩掉 probe');
  assert.ok(lineFallback.meta.warnings.includes('auxUnsupportedObject'), '含 Line 场景应带 auxUnsupportedObject 告警');

  const occluded = await plane.probe('synthetic_checks', { shotId: 's01', frame: 3, maxWidth: 320 });
  assert.ok(occluded.meta.warnings.includes('lowVisible'), `被遮挡 hero 应触发 lowVisible，实际 ${JSON.stringify(occluded.meta)}`);
});

test('BE-PR262-P2-5：rgba8ToLinearFloat32 拒绝长度非 4 的整数倍缓冲区', () => {
  assert.equal(rgba8ToLinearFloat32(new Uint8Array(0)).length, 0);
  for (const badLen of [1, 2, 3, 5, 7]) {
    assert.throws(
      () => rgba8ToLinearFloat32(new Uint8Array(badLen)),
      (err) => err instanceof RangeError && err.message.includes('4 的整数倍'),
      `len=${badLen} 必须抛 RangeError`,
    );
  }
});
