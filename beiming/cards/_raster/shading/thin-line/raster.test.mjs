// shade.thin-line（core:raster / WebGPURenderer + TSL）单测：1D 能量守恒同口径、纯 TSL 屏空间细线节点材质、负对照与真实 WebGPU 渲染验证。
import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three/webgpu';
import * as TSL from 'three/tsl';
import { evaluateThinLine as evaluateThinLineLegacy } from '../../../shading/thin-line/three.js';
import {
  create,
  createThinLineNodeMaterial,
  evaluateThinLine,
  tslThinLineClamp,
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

// 构造水平脊线带状细线几何（position、aTangent、aSide）
function makeRibbonGeometry(length = 4.0) {
  const half = length * 0.5;
  const geo = new THREE.BufferGeometry();
  const pos = new Float32Array([
    -half, 0, 0,
    -half, 0, 0,
    half, 0, 0,
    half, 0, 0,
  ]);
  const tan = new Float32Array([
    1, 0, 0,
    1, 0, 0,
    1, 0, 0,
    1, 0, 0,
  ]);
  const side = new Float32Array([-1, 1, -1, 1]);
  geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  geo.setAttribute('aTangent', new THREE.BufferAttribute(tan, 3));
  geo.setAttribute('aSide', new THREE.BufferAttribute(side, 1));
  geo.setIndex([0, 2, 1, 1, 2, 3]);
  return geo;
}

test('shade.thin-line raster：CPU 最小像素宽夹紧与 1D 能量守恒与既有 three.js 逐项一致', () => {
  const opts = { fovYDeg: 45, viewportHeight: 1080, minPx: 1.24, baseAlpha: 0.9, coveragePower: 1.0 };
  for (const d of [2, 15, 60, 150, 300]) {
    const r = evaluateThinLine(0.04, d, opts);
    const l = evaluateThinLineLegacy(0.04, d, opts);
    assert.deepEqual(r, l);
    assert.ok(Math.abs(r.integratedFlux - r.originalFlux) < 1e-12);
  }
});

test('shade.thin-line raster：纯 TSL NodeMaterial 构造、相机同步与零 ShaderMaterial 验证', () => {
  const clamped = tslThinLineClamp(TSL, { worldWidth: 0.03, viewDepth: 20, pxK: 0.001, minPx: 1.24 });
  assert.ok(clamped.clampedWorldWidth.isNode && clamped.coverage.isNode);

  const handle = create({ THREE, TSL, size: [1920, 1080] }, { minPx: 1.5, worldWidth: 0.03, color: '#f0e0c0', baseAlpha: 0.85 });
  try {
    assert.equal(handle.object.isNodeMaterial, true);
    assert.notEqual(handle.object.isShaderMaterial, true, '不得退化为 GLSL ShaderMaterial');
    assert.equal(handle.object.transparent, true);
    assert.equal(handle.object.depthWrite, false);
    assert.equal(handle.uniforms.uMinPx.value, 1.5);

    const cam = new THREE.PerspectiveCamera(40, 16 / 9, 0.5, 2000);
    const pxK = handle.updateCamera(cam, 1080);
    assert.ok(pxK > 0 && handle.uniforms.uPxK.value === pxK);
    assert.equal(handle.uniforms.uOrtho.value, 0);

    // 相机 zoom = 2 时像素世界比例减半
    cam.zoom = 2;
    const pxKZoom = handle.updateCamera(cam, 1080);
    assert.ok(Math.abs(pxKZoom - pxK * 0.5) < 1e-12);

    // 正交相机：uOrtho = 1 且取固定视线方向（指向相机），含 setViewOffset 半高分块兼容
    const orthoCam = new THREE.OrthographicCamera(-8, 8, 4.5, -4.5, 0.1, 100);
    orthoCam.position.set(0, 0, 10);
    orthoCam.lookAt(0, 0, 0);
    const pxKOrtho = handle.updateCamera(orthoCam, 900);
    assert.equal(handle.uniforms.uOrtho.value, 1);
    assert.ok(Math.abs(pxKOrtho - 9 / 900) < 1e-12);
    assert.ok(Math.abs(handle.uniforms.uOrthoViewDir.value.z - 1) < 1e-6);

    orthoCam.setViewOffset(1600, 900, 0, 0, 1600, 450);
    const pxKTile = handle.updateCamera(orthoCam, 450);
    assert.ok(Math.abs(pxKTile - 4.5 / 450) < 1e-12, '正交 setViewOffset 半高分块应保持每像素世界尺寸一致');
    orthoCam.clearViewOffset();

    assert.equal(handle.meta(0).readings.minPx, 1.5);
  } finally {
    handle.dispose();
  }
});

test('shade.thin-line raster：负对照——非法参数、零/负 minPx 与缺失 NodeMaterial 统一报 usage.bad-argument', () => {
  for (const badCall of [
    () => create({}, {}),
    () => createThinLineNodeMaterial({ THREE: {} }, {}),
    () => create({ THREE, TSL }, { minPx: 0 }),
    () => create({ THREE, TSL }, { worldWidth: -0.1 }),
    () => create({ THREE, TSL }, { baseAlpha: 1.5 }),
    () => create({ THREE, TSL }, { fovYDeg: 0 }),
    () => create({ THREE, TSL }, { viewportHeight: -10 }),
    () => evaluateThinLine(0.03, 0),
    () => evaluateThinLine(-0.01, 10),
  ]) {
    assert.throws(badCall, { code: 'usage.bad-argument' });
  }
});

test('shade.thin-line raster：真实 WebGPURenderer 渲染远距亚像素细线不断线且按覆盖率守恒衰减亮度', async (t) => {
  const W = 128, H = 128;
  const env = await initWebGpu(W, H);
  if (!env) return t.skip('当前环境无可用 WebGPU 适配器');
  const { renderer } = env;
  const rt = new THREE.RenderTarget(W, H, { colorSpace: THREE.SRGBColorSpace });
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x000000);
  const camera = new THREE.PerspectiveCamera(45, 1, 0.1, 500);
  camera.position.set(0, 0, 10);

  // 故意取很细的 worldWidth=0.015（在 depth=10、H=128 时 origPx ≈ 0.23 px << minPx=3.0），
  // 屏空间扩展节点应将其展开至 minPx 宽度不断线，且总亮度随 coverage 衰减（明显暗于近处全覆盖细线）
  const handle = create({ THREE, TSL, size: [W, H] }, {
    worldWidth: 0.015,
    minPx: 3.0,
    baseAlpha: 1.0,
    coveragePower: 1.0,
    color: '#ffffff',
  });
  handle.updateCamera(camera, H);
  const geo = makeRibbonGeometry(6.0);
  const lineMesh = new THREE.Mesh(geo, handle.object);
  scene.add(lineMesh);

  const countNonBlackMidCol = (px) => {
    let lit = 0, maxR = 0;
    const x = Math.floor(W / 2);
    for (let y = 0; y < H; y++) {
      const r = px[(y * W + x) * 4];
      if (r > 0) lit++;
      if (r > maxR) maxR = r;
    }
    return { lit, maxR };
  };

  try {
    // 1) 远距亚像素细线：应不断线（lit >= 2 px）且峰值因 coverage 衰减低于满白
    renderer.setRenderTarget(rt);
    renderer.render(scene, camera);
    const thinPx = await renderer.readRenderTargetPixelsAsync(rt, 0, 0, W, H);
    const thinStats = countNonBlackMidCol(thinPx);

    // 2) 物理粗线（origPx > minPx → coverage = 1.0）：峰值接近满白且显著亮于亚像素衰减态
    handle.uniforms.uWorldWidth.value = 0.6;
    renderer.setRenderTarget(rt);
    renderer.render(scene, camera);
    const thickPx = await renderer.readRenderTargetPixelsAsync(rt, 0, 0, W, H);
    const thickStats = countNonBlackMidCol(thickPx);

    assert.ok(thinStats.lit >= 2, `亚像素细线经 minPx 夹紧应不断线，实测中心列像素数=${thinStats.lit}`);
    assert.ok(thinStats.maxR > 15 && thinStats.maxR < thickStats.maxR - 40,
      `亚像素细线应按覆盖率衰减亮度：thin maxR=${thinStats.maxR}, thick maxR=${thickStats.maxR}`);
    assert.ok(thickStats.maxR > 235, `近处全覆盖粗线应接近满白，实得 maxR=${thickStats.maxR}`);

    // 3) 零切线退化几何与正交相机渲染安全保护：无 NaN，仍可正常出像素
    const zeroTanGeo = new THREE.BufferGeometry();
    zeroTanGeo.setAttribute('position', new THREE.BufferAttribute(new Float32Array([
      0, -3, 0, 0, -3, 0, 0, 3, 0, 0, 3, 0,
    ]), 3));
    zeroTanGeo.setAttribute('aTangent', new THREE.BufferAttribute(new Float32Array(12), 3));
    zeroTanGeo.setAttribute('aSide', new THREE.BufferAttribute(new Float32Array([-1, 1, -1, 1]), 1));
    zeroTanGeo.setIndex([0, 2, 1, 1, 2, 3]);
    lineMesh.geometry = zeroTanGeo;
    const orthoCam = new THREE.OrthographicCamera(-4, 4, 4, -4, 0.1, 100);
    orthoCam.position.set(0, 0, 10);
    orthoCam.lookAt(0, 0, 0);
    handle.updateCamera(orthoCam, H);
    renderer.setRenderTarget(rt);
    renderer.render(scene, orthoCam);
    const orthoPx = await renderer.readRenderTargetPixelsAsync(rt, 0, 0, W, H);
    let orthoNonBlack = 0;
    for (let i = 0; i < orthoPx.length; i += 4) if (orthoPx[i] > 0) orthoNonBlack++;
    assert.ok(orthoNonBlack > 0, '零切线退化与正交相机下细线应有安全回退方向并正常渲染');
    lineMesh.geometry = geo;
    zeroTanGeo.dispose();
  } finally {
    handle.dispose();
    geo.dispose();
    rt.dispose();
    await env.dispose();
  }
});
