import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { probeOffscreenGpu } from '../../../../../core/backends/webgpu/host.mjs';
import * as original from '../../../particle/minpx/three.js';
import { computeMinPxClamp, create } from './raster.mjs';

// Resolve the public entry point within the same pinned Three package as the offscreen host.
const THREE = createRequire(import.meta.resolve('three-webgpu'))('three/webgpu');
const invalid = { code: 'usage.bad-argument' };

function close(actual, expected) {
  assert.ok(Math.abs(actual - expected) <= 1e-12 * Math.max(1, expected), `${actual} vs ${expected}`);
}

test('perspective footprint and area agree with the original at either side of the clamp', () => {
  for (const fovYDeg of [20, 40, 120]) {
    for (const viewportHeight of [120, 1080, 2160]) {
      for (const depth of [1, 8, 400]) {
        const params = { worldSize: 0.05, minPx: 2, depth, fovYDeg, viewportHeight };
        const result = computeMinPxClamp(params), ref = original.computeMinPxClamp(params);
        for (const key of Object.keys(result)) close(result[key], ref[key]);
        close(result.clampedPx ** 2 * result.energyScale, result.origPx ** 2);
        if (result.origPx < 1) {
          assert.ok(result.energyScale < result.origPx / result.clampedPx);
          assert.ok(result.clampedPx ** 2 > result.origPx ** 2);
        }
      }
    }
  }
});

test('the actual zoomed and cropped projection determines pixel size for both lenses', () => {
  for (const camera of [new THREE.PerspectiveCamera(70, 1, 0.1, 100),
    new THREE.OrthographicCamera(-4, 4, 4, -4, 0, 100)]) {
    camera.zoom = 2;
    camera.setViewOffset(800, 800, 100, 300, 400, 400);
    for (const depth of [2, 30]) {
      const res = computeMinPxClamp({ worldSize: 0.002, minPx: 3, depth, viewportHeight: 400, camera });
      const a = new THREE.Vector3(0, 0, -depth).project(camera);
      const b = new THREE.Vector3(0, res.clampedWorldSize, -depth).project(camera);
      close((b.y - a.y) * 200, 3);
      const worldPerPx = camera.isOrthographicCamera ? 8 / 2 / 800 : 2 * depth * Math.tan(35 * Math.PI / 180) / 2 / 800;
      close(res.minWorldSize, worldPerPx * 3);
    }
  }
});

test('zero area, singular projections and non-finite dimensions fail closed', () => {
  const params = { worldSize: 0.08, depth: 20 };
  for (const patch of [{ worldSize: 0 }, { worldSize: NaN }, { depth: 0 }, { depth: -1 },
    { viewportHeight: 0 }, { minPx: Infinity }, { fovYDeg: 180 }, { camera: {} }]) {
    assert.throws(() => computeMinPxClamp({ ...params, ...patch }), invalid);
  }
  const camera = new THREE.PerspectiveCamera();
  for (const scale of [0, NaN, Infinity]) {
    camera.projectionMatrix.elements[5] = scale;
    assert.throws(() => computeMinPxClamp({ ...params, camera }), invalid);
  }
  camera.updateProjectionMatrix();
  camera.zoom = 0;
  assert.throws(() => computeMinPxClamp({ ...params, camera }), invalid);
  for (const opts of [{ minPx: 0 }, { minPx: 17 }, { baseSizeM: NaN }, { baseSizeM: 51 }, { fovYDeg: 1 }]) {
    assert.throws(() => create({ THREE }, opts), invalid);
  }
  const card = create({ THREE });
  assert.ok(card.material.vertexNode.isNode && card.material.fragmentNode.isNode);
  assert.equal(card.object.frustumCulled, false);
  assert.equal(card.meta().readings.farClampedPx, 1.25);
  card.dispose();
  card.dispose();
});

test('degenerate horizontal scales and malformed projection matrices fail before drawing', () => {
  const card = create({ THREE });
  const camera = new THREE.PerspectiveCamera();
  try {
    for (const invalidCamera of [new THREE.PerspectiveCamera(60, 0, 0.1, 100),
      new THREE.OrthographicCamera(1, 1, 2, -2, 0, 100)]) {
      assert.throws(() => create({ THREE, camera: invalidCamera }), invalid);
      assert.throws(() => card.object.onBeforeRender(null, null, invalidCamera), invalid);
    }
    const evaluate = () => computeMinPxClamp({ worldSize: 0.08, depth: 20, camera });
    const elements = camera.projectionMatrix.elements;
    for (let i = 0; i < 16; i++) {
      const originalValue = elements[i];
      elements[i] = NaN;
      assert.throws(evaluate, invalid);
      elements[i] = originalValue;
    }
    elements[0] = 0;
    assert.throws(evaluate, invalid);
    camera.updateProjectionMatrix();
    elements.pop();
    assert.throws(evaluate, invalid);
  } finally {
    card.dispose();
  }
});

test('WebGPU keeps a four-pixel billboard and conserves integrated light under both projections', async (t) => {
  const size = 64;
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
  const card = create({ THREE }, { minPx: 4, baseSizeM: 0.125 });
  card.object.rotation.set(Math.PI / 2, 0.8, 0);
  scene.add(card.object);
  renderer.setClearColor(0, 0);
  renderer.setRenderTarget(rt);
  try {
    for (const camera of [new THREE.PerspectiveCamera(90, 1, 0.1, 100),
      new THREE.OrthographicCamera(-2, 2, 2, -2, 0, 100)]) {
      for (const [depth, zoom] of [[2, 1], [8, 1], [2, 4]]) {
        camera.zoom = zoom;
        camera.updateProjectionMatrix();
        card.object.position.z = -depth;
        renderer.render(scene, camera);
        const pixels = await renderer.readRenderTargetPixelsAsync(rt, 0, 0, size, size);
        const ref = computeMinPxClamp({ worldSize: 0.125, depth, minPx: 4, viewportHeight: size, camera });
        let lit = 0, flux = 0;
        for (let i = 0; i < pixels.length; i += 4) {
          if (pixels[i] === 0) continue;
          lit++;
          flux += pixels[i] / 255;
          assert.ok(Math.abs(pixels[i] / 255 - ref.energyScale) < 0.006);
        }
        close(lit, ref.clampedPx ** 2);
        assert.ok(Math.abs(flux - ref.origPx ** 2) < lit / 255);
      }
    }
    assert.equal(await device.popErrorScope(), null);
  } finally {
    card.dispose();
    rt.dispose();
  }
});
