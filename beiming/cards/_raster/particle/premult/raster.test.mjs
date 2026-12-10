import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { probeOffscreenGpu } from '../../../../../core/backends/webgpu/host.mjs';
import * as original from '../../../particle/premult/three.js';
import { blendPremultStep, composePremultFragment, create } from './raster.mjs';

// Resolve the public entry point within the same pinned Three package as the offscreen host.
const THREE = createRequire(import.meta.resolve('three-webgpu'))('three/webgpu');
const invalid = { code: 'usage.bad-argument' };

test('source and destination factors preserve additive emission, occlusion and draw order', () => {
  let dst = [0.12, 0.6, 0.3, 0.25];
  for (const alpha of [1, 0, 0.4, 0.65, 0]) {
    const emit = alpha === 1 ? [0, 0, 0] : [1.3, 0.2, 0.6];
    const smoke = [0.1, 0.8, 0];
    const src = composePremultFragment(emit, smoke, alpha);
    assert.deepEqual(src, original.composePremultFragment(emit, smoke, alpha));
    const out = blendPremultStep(dst, src);
    assert.deepEqual(out, original.blendPremultStep(dst, src));
    if (alpha === 0) assert.notEqual(out[0], src[0] * alpha + dst[0]);
    dst = out;
  }
});

test('owned node material matches every blend field and disposes once', () => {
  const rgb = [0.25, 0.5, 0.75];
  const card = create({ THREE }, { emitColor: rgb, smokeColor: '#2244ff', gain: 2, alphaOcc: 1 });
  const other = create({ THREE });
  const reference = original.create({ THREE });
  try {
    assert.equal(card.material.isNodeMaterial && card.material.fragmentNode.isNode, true);
    for (const key of ['transparent', 'depthTest', 'depthWrite', 'premultipliedAlpha', 'blending',
      'blendSrc', 'blendDst', 'blendEquation', 'blendSrcAlpha', 'blendDstAlpha', 'blendEquationAlpha']) {
      assert.equal(card.material[key], reference.material[key], key);
    }
    rgb.fill(0);
    assert.deepEqual(card.uniforms.uEmitColor.value.toArray(), [0.25, 0.5, 0.75]);
    assert.deepEqual(card.uniforms.uSmokeColor.value.toArray(), [34 / 255, 68 / 255, 1]);
    assert.equal(card.meta().readings.outR, 0.5 + 34 / 255);
    card.uniforms.uAlphaOcc.value = 0;
    assert.equal(card.meta().readings.outR, 0.5);
    assert.notEqual(card.uniforms.uGain, other.uniforms.uGain);
    assert.equal(card.material.setupPremultipliedAlpha(null, card.material.fragmentNode), card.material.fragmentNode);
    const disposeCounts = [0, 0];
    for (const [i, owned] of [card.material, card.object.geometry].entries()) {
      owned.addEventListener('dispose', () => disposeCounts[i]++);
    }
    card.object.geometry = other.object.geometry;
    let borrowedDisposals = 0;
    other.object.geometry.addEventListener('dispose', () => borrowedDisposals++);
    card.dispose();
    card.dispose();
    assert.deepEqual(disposeCounts, [1, 1]);
    assert.equal(borrowedDisposals, 0);
  } finally {
    card.dispose();
    other.dispose();
    reference.dispose();
  }
});

test('non-finite, sparse, malformed and out-of-range channels are rejected', () => {
  for (const params of [
    { alphaOcc: NaN }, { alphaOcc: 1.01 }, { alphaOcc: -1 }, { gain: 65 }, { gain: null },
    { emitColor: '#ffaa' }, { smokeColor: [1, Infinity, 0] }, { emitColor: Array(3) },
    { emitColor: [0, -1, 1] }, { emitColor: [1e38, 0, 0], gain: 64 },
  ]) assert.throws(() => create({ THREE }, params), invalid);
  assert.throws(() => blendPremultStep([0, 0, 0, 2], [0, 0, 0, 0]), invalid);
  assert.throws(() => composePremultFragment([1, 0, 0], [0, 0, 0], NaN), invalid);
  assert.throws(() => create({}), invalid);
});

test('WebGPU blends sparks and smoke over translucent color including radial falloff', async (t) => {
  const size = 65;
  const probe = await probeOffscreenGpu();
  if (!probe.available) return t.skip(probe.reason);
  assert.equal(probe.THREE.REVISION, '187');
  const prevSelf = Object.getOwnPropertyDescriptor(globalThis, 'self');
  let renderer;
  const device = await probe.adapter.requestDevice({ requiredFeatures: [...probe.adapter.features] });
  t.after(async () => {
    try { if (renderer?.initialized) await renderer.dispose(); }
    finally {
      device.destroy();
      if (prevSelf) Object.defineProperty(globalThis, 'self', prevSelf);
      else delete globalThis.self;
    }
  });
  globalThis.self = { requestAnimationFrame: () => 1, cancelAnimationFrame() {} };
  const canvas = { width: size, height: size, style: {}, addEventListener() {}, removeEventListener() {} };
  renderer = new THREE.WebGPURenderer({ canvas, device, antialias: false });
  await renderer.init();
  assert.equal(renderer.backend.isWebGPUBackend, true);
  device.pushErrorScope('validation');

  const rt = new THREE.RenderTarget(size, size);
  const scene = new THREE.Scene();
  const camera = new THREE.OrthographicCamera(-0.5, 0.5, 0.5, -0.5, 0.1, 10);
  camera.position.z = 2;
  const bg = [0.16, 0.24, 0.32, 0.4];
  const emit = [0.09, 0.12, 0.04], smoke = [0.24, 0.12, 0.4];
  const background = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.MeshBasicNodeMaterial({
    fragmentNode: THREE.TSL.vec4(...bg), blending: THREE.NoBlending, depthWrite: false,
  }));
  const card = create({ THREE }, { emitColor: emit, smokeColor: smoke, alphaOcc: 0 });
  scene.add(background, card.object);
  try {
    renderer.setRenderTarget(rt);
    for (const alpha of [0, 0.5, 1]) {
      card.uniforms.uAlphaOcc.value = alpha;
      renderer.render(scene, camera);
      const pixels = await renderer.readRenderTargetPixelsAsync(rt, 0, 0, size, size);
      for (const x of [32, 48, 64]) {
        const r = Math.abs((x - 32) * 2 / size);
        const weight = 1 - r * r * (3 - 2 * r);
        const src = original.composePremultFragment(emit.map(v => v * weight), smoke, alpha * weight);
        const expected = original.blendPremultStep(bg, src);
        expected.forEach((v, i) => {
          const actual = pixels[(32 * size + x) * 4 + i] / 255;
          assert.ok(Math.abs(actual - v) < 0.011, `x=${x} alpha=${alpha} channel=${i}: ${actual} vs ${v}`);
        });
      }
    }
    assert.equal(await device.popErrorScope(), null);
  } finally {
    card.dispose();
    background.geometry.dispose();
    background.material.dispose();
    rt.dispose();
  }
});
