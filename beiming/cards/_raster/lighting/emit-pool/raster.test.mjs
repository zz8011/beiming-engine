// light.emit-pool（core:raster / WebGPURenderer）单测：与 three.js 同口径校验、多槽点光池分配/回收/上限边界、负对照与真实 WebGPU 渲染验证。
import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three/webgpu';
import { evaluate, poolEmitters } from '../../../lighting/emit-pool/index.mjs';
import { create as createLegacy } from '../../../lighting/emit-pool/three.js';
import {
  applyPooledLight,
  create,
  DEFAULT_RASTER_EMIT_POOL_LIMITS,
  partitionEmitters,
} from './raster.mjs';

const close = (actual, expected, eps = 1e-12) => {
  assert.ok(Math.abs(actual - expected) <= eps, `${actual} !== ${expected}`);
};

async function initWebGpu(w, h) {
  let wg;
  try {
    wg = await import('webgpu');
  } catch {
    return null;
  }
  const inst = wg.create([]);
  const adapter = await inst.requestAdapter({ powerPreference: 'high-performance' });
  if (!adapter) return null;
  const device = await adapter.requestDevice({ requiredFeatures: [...adapter.features] });
  const prevGpu = globalThis.navigator?.gpu;
  if (!globalThis.navigator) globalThis.navigator = {};
  if (!globalThis.navigator.gpu) Object.defineProperty(globalThis.navigator, 'gpu', { value: inst, configurable: true });
  for (const k of Object.keys(wg.globals ?? {})) {
    if (!(k in globalThis)) globalThis[k] = wg.globals[k];
  }
  const rafQueue = new Map();
  let rafSeq = 0;
  const tick = (ms = 0) => {
    const cbs = [...rafQueue.values()];
    rafQueue.clear();
    for (const cb of cbs) cb(ms);
  };
  const prevSelfDesc = Object.getOwnPropertyDescriptor(globalThis, 'self');
  globalThis.self = {
    requestAnimationFrame: (cb) => { rafQueue.set(++rafSeq, cb); return rafSeq; },
    cancelAnimationFrame: (id) => { rafQueue.delete(id); },
  };
  const canvas = { width: w, height: h, style: {}, addEventListener() {}, removeEventListener() {}, getContext() { throw new Error('no canvas'); } };
  const renderer = new THREE.WebGPURenderer({ canvas, antialias: false, device });
  try {
    await renderer.init();
  } finally {
    if (prevSelfDesc !== undefined) Object.defineProperty(globalThis, 'self', prevSelfDesc);
    else delete globalThis.self;
  }
  renderer.setSize(w, h, false);
  return {
    renderer,
    tick,
    async dispose() {
      await renderer.dispose();
      device.destroy();
      if (prevGpu !== undefined) Object.defineProperty(globalThis.navigator, 'gpu', { value: prevGpu, configurable: true });
    },
  };
}

test('light.emit-pool raster：maxLights=1 与既有 three.js / index.mjs 严格同口径', () => {
  const ctx = {
    fps: 24,
    emitters: [
      { position: [0, 10, 0], color: [1.0, 0.4, 0.1], intensity: 600, distance: 150 },
      { position: [30, 40, -15], color: [0.4, 1.0, 0.7], intensity: 300, distance: 240 },
    ],
  };
  const params = { defaultRangeM: 150, decay: 1.7, minIntensity: 1e-4, intensityScale: 1.0, baseColor: '#ff611a' };
  const legacy = createLegacy({ THREE, ...ctx }, params);
  const raster = create({ THREE, ...ctx }, params);

  try {
    legacy.apply(10, 0);
    raster.apply(10, 0);
    assert.ok(raster.object.isPointLight);
    close(raster.object.intensity, legacy.object.intensity);
    close(raster.object.distance, legacy.object.distance);
    close(raster.object.decay, legacy.object.decay);
    close(raster.object.position.x, legacy.object.position.x);
    close(raster.object.position.y, legacy.object.position.y);
    close(raster.object.position.z, legacy.object.position.z);
    close(raster.object.color.r, legacy.object.color.r);
    close(raster.object.color.g, legacy.object.color.g);
    close(raster.object.color.b, legacy.object.color.b);

    const m = raster.meta(10);
    const ev = evaluate(ctx, params, 10, 0);
    assert.equal(m.readings.intensity, ev.readings.intensity);
    assert.equal(m.readings.poolCapacity, 1);
    assert.equal(m.readings.activeLights, 1);
  } finally {
    legacy.dispose();
    raster.dispose();
  }
});

test('light.emit-pool raster：多槽点光池激活、超出上限尾部守恒归并、零发光安全回收', () => {
  let frameEmitters = [
    { position: [-4, 2, 0], color: [1, 0.2, 0.1], intensity: 100, distance: 80 },
    { position: [4, 2, 0], color: [0.2, 0.8, 1], intensity: 500, distance: 120 },
    { position: [0, 6, 2], color: [0.9, 0.9, 0.2], intensity: 300, distance: 100 },
    { position: [2, 1, -3], color: [0.5, 0.5, 1], intensity: 50, distance: 60 },
  ];
  const ctx = { fps: 24, emittersAt: () => frameEmitters };
  const handle = create({ THREE, ...ctx }, { maxLights: 3, decay: 2.0, defaultRangeM: 120 });

  try {
    assert.ok(handle.object.isGroup);
    assert.equal(handle.pool.capacity, 3);
    assert.equal(handle.pool.lights.length, 3);

    handle.apply(0, 0);
    assert.equal(handle.pool.activeLights, 3);
    // 槽 0 拿到最强光源 500，槽 1 拿到次强 300，槽 2 归并剩余 100 + 50 = 150（总能量 950 严格守恒）
    close(handle.pool.lights[0].intensity, 500);
    close(handle.pool.lights[1].intensity, 300);
    close(handle.pool.lights[2].intensity, 150);
    const totalI = handle.pool.lights.reduce((s, l) => s + l.intensity, 0);
    close(totalI, 950);
    // 全部灯光保持 visible=true，不触发 WebGPU 灯光数量重编
    assert.ok(handle.pool.lights.every((l) => l.visible === true));

    // 切到单源帧：多余槽位自动安全归零回收
    frameEmitters = [{ position: [1, 2, 3], color: [1, 1, 1], intensity: 200, distance: 90 }];
    handle.apply(1, 0);
    assert.equal(handle.pool.activeLights, 1);
    close(handle.pool.lights[0].intensity, 200);
    assert.equal(handle.pool.lights[1].intensity, 0);
    assert.equal(handle.pool.lights[2].intensity, 0);

    // 切到空帧：全部归零无 NaN
    frameEmitters = [];
    handle.apply(2, 0);
    assert.equal(handle.pool.activeLights, 0);
    assert.ok(handle.pool.lights.every((l) => l.intensity === 0 && Number.isFinite(l.position.x)));

    // 显式 recycle
    applyPooledLight(handle.pool.lights[0], poolEmitters([{ position: [0, 1, 0], color: [1, 1, 1], intensity: 40 }]), THREE);
    assert.equal(handle.pool.lights[0].intensity, 40);
    handle.pool.recycle();
    assert.equal(handle.pool.lights[0].intensity, 0);
  } finally {
    handle.dispose();
  }
  assert.throws(() => handle.apply(3, 0), { code: 'usage.bad-argument' });

  // 双弱源总强度超默认门槛（0.00006 + 0.00006 = 0.00012 > 0.0001）不可双槽归零，且单次 sync 仅调 emittersAt 一次
  let sampleCalls = 0;
  const weakHandle = create({
    THREE,
    emittersAt: () => {
      sampleCalls++;
      return [
        { position: [-1, 0, 0], color: [1, 0.5, 0.2], intensity: 0.00006, distance: 100 },
        { position: [1, 0, 0], color: [0.2, 0.5, 1], intensity: 0.00006, distance: 100 },
      ];
    },
  }, { maxLights: 2, minIntensity: 0.0001 });
  try {
    assert.equal(sampleCalls, 1, '构造期初始 sync 应仅采样 emittersAt 一次');
    assert.equal(weakHandle.pool.activeLights, 2);
    close(weakHandle.pool.lights[0].intensity, 0.00006);
    close(weakHandle.pool.lights[1].intensity, 0.00006);
    weakHandle.apply(5, 0);
    assert.equal(sampleCalls, 2, '每次 apply/sync 应严格只采样 emittersAt 一次');
  } finally {
    weakHandle.dispose();
  }
});

test('light.emit-pool raster：负对照——非法参数与越界 maxLights 统一报 usage.bad-argument', () => {
  for (const badCall of [
    () => create({}, {}),
    () => create({ THREE }, { maxLights: 0 }),
    () => create({ THREE }, { maxLights: DEFAULT_RASTER_EMIT_POOL_LIMITS.hardMaxLights + 1 }),
    () => create({ THREE }, { maxLights: 1.5 }),
    () => create({ THREE }, { defaultRangeM: 0 }),
    () => partitionEmitters('bad', 2),
    () => partitionEmitters([], 0),
    () => applyPooledLight({}, { intensity: -1 }, THREE),
  ]) {
    assert.throws(badCall, { code: 'usage.bad-argument' });
  }
});

test('light.emit-pool raster：真实 WebGPURenderer 渲染开灯 vs 归零回收像素差显著', async (t) => {
  const W = 64, H = 64;
  const env = await initWebGpu(W, H);
  if (!env) return t.skip('当前环境无可用 WebGPU 适配器');
  const { renderer } = env;
  const rt = new THREE.RenderTarget(W, H, { colorSpace: THREE.SRGBColorSpace });
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x000000);
  const camera = new THREE.PerspectiveCamera(45, 1, 0.1, 50);
  camera.position.set(0, 0, 5);
  const mat = new THREE.MeshStandardNodeMaterial({ color: 0xffffff, roughness: 0.8, metalness: 0.0 });
  const plane = new THREE.Mesh(new THREE.PlaneGeometry(4, 4), mat);
  scene.add(plane);

  let emitters = [{ position: [0, 0, 2.2], color: [1.0, 0.6, 0.2], intensity: 25, distance: 30 }];
  const handle = create({ THREE, emittersAt: () => emitters }, { maxLights: 2, decay: 2.0 });
  scene.add(handle.object);

  try {
    env.tick(0);
    handle.apply(0, 0);
    renderer.setRenderTarget(rt);
    renderer.render(scene, camera);
    const litPx = await renderer.readRenderTargetPixelsAsync(rt, 0, 0, W, H);

    env.tick(41.67);
    emitters = [];
    handle.apply(1, 0);
    renderer.setRenderTarget(rt);
    renderer.render(scene, camera);
    const darkPx = await renderer.readRenderTargetPixelsAsync(rt, 0, 0, W, H);

    const c = (32 * W + 32) * 4;
    assert.ok(litPx[c] > 80, `开灯中心像素应明显照亮，实得 R=${litPx[c]}`);
    assert.equal(darkPx[c], 0, `零发光回收后中心像素应归黑，实得 R=${darkPx[c]}`);
  } finally {
    handle.dispose();
    mat.dispose();
    plane.geometry.dispose();
    rt.dispose();
    await env.dispose();
  }
});
