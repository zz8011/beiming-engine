import assert from 'node:assert/strict';
import { clearTimeout, setTimeout } from 'node:timers';
import * as THREE from 'three-webgpu/webgpu';
import { probeOffscreenGpu } from '../../../core/backends/webgpu/host.mjs';

export { THREE };

const canvas = () => ({ width: 1, height: 1, style: {}, addEventListener() {}, removeEventListener() {}, getContext() { return null; } });

export function offlineRenderer() {
  const renderer = new THREE.WebGPURenderer({ canvas: canvas() }), draws = [];
  renderer.backend.renderer = renderer;
  renderer.hasFeature = () => false;
  renderer.render = (root, camera) => {
    const scene = root.isScene ? root : new THREE.Scene();
    root.traverseVisible(mesh => {
      if (!mesh.isMesh) return;
      const b = renderer.backend.createNodeBuilder(mesh, renderer);
      b.scene = scene; b.camera = camera; b.context.material = mesh.material;
      b.build();
      assert.match(b.fragmentShader, /@fragment/);
      draws.push({ material: mesh.material, target: renderer.getRenderTarget(), shader: b.fragmentShader,
        program: mesh.material.customProgramCacheKey(), version: mesh.material.version });
    });
  };
  return { renderer, draws };
}

async function bounded(promise) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_,reject) => {
      timer = setTimeout(() => reject(new Error('WebGPU initialization timed out')), 5000);
    })]);
  } finally { clearTimeout(timer); }
}

export async function withGpu(t, run, options = {}) {
  let gpu, device;
  try { gpu = await bounded(probeOffscreenGpu()); } catch (err) { t.skip(err.message); return; }
  if (!gpu.available) { t.skip(gpu.reason); return; }
  const pending = gpu.adapter.requestDevice();
  try { device = await bounded(pending); } catch (err) {
    pending.then(late => late.destroy(), () => {});
    t.skip(err.message); return;
  }
  const prev = globalThis.self;
  globalThis.self = { requestAnimationFrame: () => 0, cancelAnimationFrame() {} };
  let renderer;
  try {
    renderer = new THREE.WebGPURenderer({ canvas: canvas(), device, antialias: false, ...options });
    await bounded(renderer.init());
    device.pushErrorScope('validation');
    await run(renderer);
    const error = await device.popErrorScope();
    assert.equal(error?.message ?? null, null);
  } finally {
    try { await renderer?.dispose(); } finally {
      device.destroy();
      if (prev === undefined) delete globalThis.self;
      else globalThis.self = prev;
    }
  }
}

export function dataTexture(data, w, h, format = THREE.RGBAFormat, type = THREE.FloatType) {
  const tex = new THREE.DataTexture(data, w, h, format, type);
  tex.needsUpdate = true;
  return tex;
}
export function target(w, h) {
  return new THREE.RenderTarget(w, h, { type: THREE.FloatType, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter, depthBuffer: false });
}
export function nativeDepthTarget(w, h, samples) {
  return new THREE.RenderTarget(w,h,{ type:THREE.HalfFloatType, samples,
    depthTexture:new THREE.DepthTexture(w,h,THREE.FloatType) });
}
export function watchDisposal(resources) {
  const events = resources.map(() => 0);
  resources.forEach((resource, i) => resource.addEventListener('dispose', () => events[i]++));
  return () => assert.deepEqual(events, resources.map(() => 1));
}
export function close(actual, expected, tolerance = 1e-6) {
  assert.ok(Math.abs(actual - expected) <= tolerance, `actual=${actual} expected=${expected} tolerance=${tolerance}`);
}
