// shade.px-lod（core:raster / WebGPURenderer + TSL）单测：与 three.js 数学同口径、纯 TSL dFdx/dFdy/fwidth 节点构建、负对照与真实 WebGPU 渲染验证。
import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three/webgpu';
import * as TSL from 'three/tsl';
import {
  computePxK as computePxKLegacy,
  evaluatePxLod as evaluatePxLodLegacy,
  screenFeaturePx as screenFeaturePxLegacy,
} from '../../../shading/px-lod/three.js';
import {
  applyPxLodToMaterial,
  computePxK,
  create,
  createPxLodUniforms,
  evaluatePxLod,
  screenFeaturePx,
  tslFwidthLodWeight,
  tslPxLodWeight,
} from './raster.mjs';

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
  const prevSelfDesc = Object.getOwnPropertyDescriptor(globalThis, 'self');
  globalThis.self = { requestAnimationFrame: () => 1, cancelAnimationFrame() {} };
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
    async dispose() {
      await renderer.dispose();
      device.destroy();
      if (prevGpu !== undefined) Object.defineProperty(globalThis.navigator, 'gpu', { value: prevGpu, configurable: true });
    },
  };
}

test('shade.px-lod raster：CPU 像素覆盖公式与既有 three.js 逐项一致', () => {
  const opts = { fovYDeg: 45, viewportHeight: 1080, fadeStartPx: 1.2, fadeEndPx: 4.5 };
  assert.equal(computePxK(45, 1080), computePxKLegacy(45, 1080));
  for (const d of [3, 15, 60, 120, 260, 600]) {
    assert.equal(screenFeaturePx(0.25, d, 45, 1080), screenFeaturePxLegacy(0.25, d, 45, 1080));
    assert.deepEqual(evaluatePxLod(0.25, d, opts), evaluatePxLodLegacy(0.25, d, opts));
  }
});

test('shade.px-lod raster：纯 TSL 节点构建（解析路径 + fwidth/jacobian 导数路径）、相机同步与可逆挂载', () => {
  const handle = create({ THREE, TSL, size: [1920, 1080] }, { worldSize: 0.3, fadeStartPx: 1.2, fadeEndPx: 4.5 });
  const mat = new THREE.MeshBasicNodeMaterial();
  const prevColor = mat.colorNode;
  try {
    const cam = new THREE.PerspectiveCamera(40, 16 / 9, 0.5, 2000);
    handle.updateCamera(cam, 1080);
    assert.ok(Math.abs(handle.uniforms.uPxK.value - computePxK(40, 1080)) < 1e-12);
    assert.equal(handle.uniforms.uOrtho.value, 0);

    // 相机 zoom = 2 时投影像素比例减半（特征像素宽翻倍）
    cam.zoom = 2;
    handle.updateCamera(cam, 1080);
    assert.ok(Math.abs(handle.uniforms.uPxK.value - computePxK(40, 1080, 2)) < 1e-12);

    // 正交相机同步恒定像素比例并标记 uOrtho = 1，含 setViewOffset 半高分块兼容
    const orthoCam = new THREE.OrthographicCamera(-8, 8, 4.5, -4.5, 0.1, 100);
    orthoCam.zoom = 1.5;
    handle.updateCamera(orthoCam, 900);
    assert.equal(handle.uniforms.uOrtho.value, 1);
    assert.ok(Math.abs(handle.uniforms.uPxK.value - 9 / (1.5 * 900)) < 1e-12);

    orthoCam.setViewOffset(1600, 900, 0, 0, 1600, 450);
    handle.updateCamera(orthoCam, 450);
    assert.ok(Math.abs(handle.uniforms.uPxK.value - 4.5 / (1.5 * 450)) < 1e-12, '正交 setViewOffset 半高分块应保持每像素世界尺寸一致');
    orthoCam.clearViewOffset();

    cam.zoom = 1;
    handle.updateCamera(cam, 1080);
    assert.ok(handle.nodes.featurePx.isNode);
    assert.ok(handle.nodes.weight.isNode);
    assert.ok(handle.nodes.bands.albedo.isNode);
    assert.ok(handle.nodes.bands.specular.isNode);
    assert.ok(handle.nodes.bands.fine.isNode);

    const fwNode = handle.nodes.fwidthWeight(TSL.uv().mul(64), { mode: 'fwidth' });
    const jacNode = handle.nodes.fwidthWeight(TSL.uv().mul(64), { mode: 'jacobian' });
    assert.ok(fwNode.isNode && jacNode.isNode);

    const restore = handle.applyMaterial(mat, {
      baseNode: TSL.vec3(0.2, 0.2, 0.2),
      detailNode: TSL.vec3(1.0, 0.4, 0.1),
      coordNode: TSL.uv().mul(64),
    });
    assert.ok(mat.colorNode && mat.colorNode !== prevColor);
    assert.equal(mat.onBeforeCompile, THREE.Material.prototype.onBeforeCompile, '零 GLSL 注入：不得覆写 onBeforeCompile');

    const m = handle.meta(0);
    assert.ok(Math.abs(m.readings.pxK - computePxK(40, 1080)) < 1e-12);

    restore();
    assert.equal(mat.colorNode, prevColor, 'restore 必须精确恢复原 colorNode');
  } finally {
    handle.dispose();
    mat.dispose();
  }
});

test('shade.px-lod raster：负对照——非法参数、倒置淡出区间与非 NodeMaterial 显式拒收', () => {
  for (const badCall of [
    () => create({}, {}),
    () => create({ THREE, TSL }, { fovYDeg: 0 }),
    () => create({ THREE, TSL }, { fovYDeg: 180 }),
    () => create({ THREE, TSL }, { viewportHeight: 0 }),
    () => create({ THREE, TSL }, { fadeStartPx: 4.5, fadeEndPx: 4.5 }),
    () => create({ THREE, TSL }, { fadeStartPx: 6.0, fadeEndPx: 2.0 }),
    () => createPxLodUniforms(TSL, { worldSize: 0 }),
    () => tslFwidthLodWeight(TSL, null, { fadeStartPx: 1, fadeEndPx: 4 }),
    () => tslFwidthLodWeight(TSL, TSL.uv(), { fadeStartPx: 1, fadeEndPx: 4, mode: 'unknown' }),
    () => applyPxLodToMaterial(new THREE.MeshBasicMaterial(), {
      TSL,
      baseNode: TSL.vec3(0),
      detailNode: TSL.vec3(1),
      weightNode: tslPxLodWeight(TSL, { worldSize: 0.25, viewDepth: 10, pxK: 0.001, fadeStartPx: 1.2, fadeEndPx: 4.5 }),
    }),
  ]) {
    assert.throws(badCall, { code: 'usage.bad-argument' });
  }
});

test('shade.px-lod raster：真实 WebGPURenderer 渲染纯 TSL fwidth LOD（近处满权重 1.0，远处亚像素平滑淡出至 0）', async (t) => {
  const W = 128, H = 128;
  const env = await initWebGpu(W, H);
  if (!env) return t.skip('当前环境无可用 WebGPU 适配器');
  const { renderer } = env;
  const rt = new THREE.RenderTarget(W, H, { colorSpace: THREE.SRGBColorSpace });
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x000000);
  const camera = new THREE.PerspectiveCamera(45, 1, 0.1, 200);
  camera.position.set(0, 0, 5);

  const handle = create({ THREE, TSL, size: [W, H] }, { fadeStartPx: 1.5, fadeEndPx: 6.0, worldSize: 0.2 });
  handle.updateCamera(camera, H);

  // 用 fwidth(uv * uFreq) 驱动红绿通道：低频（近/大特征）→ 权重 1（纯绿），高频亚像素（远/细特征）→ 权重 0（纯红）
  const uFreq = TSL.uniform(4.0);
  const mat = new THREE.MeshBasicNodeMaterial({ toneMapped: false });
  handle.applyMaterial(mat, {
    baseNode: TSL.vec3(1, 0, 0),
    detailNode: TSL.vec3(0, 1, 0),
    coordNode: TSL.uv().mul(uFreq),
    mode: 'fwidth',
  });
  const quad = new THREE.Mesh(new THREE.PlaneGeometry(3.5, 3.5), mat);
  scene.add(quad);

  try {
    // 1) 低频（特征宽 ~28 px >> fadeEndPx 6.0）→ 权重 1 → 绿色
    uFreq.value = 4.0;
    renderer.setRenderTarget(rt);
    renderer.render(scene, camera);
    const nearPx = await renderer.readRenderTargetPixelsAsync(rt, 0, 0, W, H);

    // 2) 高频亚像素（特征宽 ~0.55 px << fadeStartPx 1.5）→ 权重 0 → 红色
    uFreq.value = 200.0;
    renderer.setRenderTarget(rt);
    renderer.render(scene, camera);
    const farPx = await renderer.readRenderTargetPixelsAsync(rt, 0, 0, W, H);

    const c = (64 * W + 64) * 4;
    assert.ok(nearPx[c + 1] > 230 && nearPx[c] < 15, `近距大特征应满权重保留(绿)，实得 RGB=(${nearPx[c]},${nearPx[c + 1]},${nearPx[c + 2]})`);
    assert.ok(farPx[c] > 230 && farPx[c + 1] < 15, `远距亚像素特征应完全淡出(红)，实得 RGB=(${farPx[c]},${farPx[c + 1]},${farPx[c + 2]})`);
  } finally {
    handle.dispose();
    mat.dispose();
    quad.geometry.dispose();
    rt.dispose();
    await env.dispose();
  }
});
