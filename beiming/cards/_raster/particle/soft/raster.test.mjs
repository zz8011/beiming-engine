import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { probeOffscreenGpu } from '../../../../../core/backends/webgpu/host.mjs';
import * as original from '../../../particle/soft/three.js';
import { computeSoftDepthFade, create, linearizeDeviceDepth } from './raster.mjs';

// Resolve the public entry point within the same pinned Three package as the offscreen host.
const THREE = createRequire(import.meta.resolve('three-webgpu'))('three/webgpu');
const invalid = { code: 'usage.bad-argument' };

test('device depth round trips through WebGPU projections, including both clipping planes', () => {
  for (const camera of [new THREE.PerspectiveCamera(58, 2, 0.3, 4000),
    new THREE.OrthographicCamera(-2, 2, 1, -1, 0, 4000)]) {
    camera.coordinateSystem = THREE.WebGPUCoordinateSystem;
    camera.updateProjectionMatrix();
    const { near, far } = camera;
    const projection = camera.isOrthographicCamera ? 'orthographic' : 'perspective';
    for (const d of [0, 0.1, 0.5, 0.92, 0.999, 1]) {
      const meters = linearizeDeviceDepth(d, near, far, projection);
      const reversed = linearizeDeviceDepth(1 - d, near, far, projection, true);
      assert.ok(Math.abs(reversed - meters) < 1e-10);
      const point = new THREE.Vector3(0.2, -0.1, -meters).project(camera);
      assert.ok(Math.abs(point.z - d) < 1e-12);
      if (camera.isPerspectiveCamera) {
        assert.ok(Math.abs(meters - original.linearizePerspectiveDepth(d, near, far).sceneDepth) < 1e-10);
      }
      if (d === 0.5) {
        const wrong = new THREE.Vector3(0, 0, d * 2 - 1).unproject(camera);
        assert.ok(Math.abs(-wrong.z - meters) > 0.1);
      }
    }
  }
  for (const [scene, expected] of [[9, 0], [10, 0], [10.25, 0.125], [11, 0.5], [12, 1], [20, 1]]) {
    assert.equal(computeSoftDepthFade(scene, 10, 2), expected);
    assert.equal(computeSoftDepthFade(scene, 10, 2), original.computeSoftViewZ(-10, -scene, 2));
  }
});

test('f32 reversed depth preserves both sides of a 2000 m occluder', () => {
  const f32 = Math.fround;
  const near = f32(0.3), far = 4000, softness = f32(0.1);
  const projection = new THREE.Matrix4().makePerspective(-1, 1, 1, -1, 0.3, far, THREE.WebGPUCoordinateSystem, true);
  const sample = f32(new THREE.Vector3(0, 0, -2000).applyMatrix4(projection).z);
  const complement = f32(1 - sample);
  const denominator = f32(f32(sample * far) + f32(complement * near));
  const meters = f32(far * f32(near / denominator));
  assert.equal(meters, 2000);
  const cpuMeters = linearizeDeviceDepth(sample, near, far, 'perspective', true);
  assert.equal(f32(cpuMeters), meters);
  assert.equal(computeSoftDepthFade(cpuMeters, 1999.9, softness), 1);
  assert.equal(computeSoftDepthFade(cpuMeters, 2000.1, softness), 0);

  const fade = (surface, particle) => Math.max(0, Math.min(1, f32(f32(surface - f32(particle)) / softness)));
  const front = fade(meters, 1999.9);
  // The front vertex rounds up to 1999.9000244140625 m in f32, within one position ULP of full opacity.
  assert.ok(Math.abs(front - 1) <= 2 ** -13 / softness);
  assert.equal(Math.round(front * 255), 255);
  assert.equal(fade(meters, 2000.1), 0);
  const lossy = f32(linearizeDeviceDepth(complement, near, far));
  assert.equal(fade(lossy, 2000.1), 1);
});

test('uniform changes are atomic, camera clipping stays live, borrowed textures survive disposal', () => {
  const depthTexture = new THREE.DepthTexture(4, 4);
  const linear = new THREE.DataTexture(new Float32Array(16), 4, 4, THREE.RedFormat, THREE.FloatType);
  const card = create({ THREE, depthTexture });
  const initial = card.material.fragmentNode;
  const uniform = card.uniforms.uSoftness;
  try {
    card.setState({ softnessM: 2 });
    assert.equal(card.uniforms.uSoftness, uniform);
    assert.equal(uniform.value, 2);
    assert.equal(card.material.fragmentNode, initial);
    const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 84);
    card.object.onBeforeRender(null, null, camera);
    assert.equal(card.uniforms.uNear.value, 0);
    assert.equal(card.uniforms.uFar.value, 84);
    for (const patch of [
      { softnessM: 0 }, { softnessM: -1 }, { softnessM: Infinity }, { softnessM: NaN },
      { nearM: 10, farM: 10 }, { nearM: -1 }, { nearM: 101 }, { farM: NaN }, { farM: 100001 }, { nearM: '1' },
      { nearM: 1, farM: 1 + Number.EPSILON }, { depthMode: 'linear' },
      { depthMode: 'ndc' }, { depthTexture: null },
    ]) {
      assert.throws(() => card.setState(patch), invalid);
      assert.equal(card.material.fragmentNode, initial);
      assert.equal(uniform.value, 2);
      assert.equal(card.uniforms.uFar.value, 84);
    }
    card.setState({ depthTexture: linear, depthMode: 'linear', nearM: 1, farM: 50 });
    assert.notEqual(card.material.fragmentNode, initial);
    assert.equal(card.meta().readings.farM, 50);
    const counts = [0, 0, 0, 0];
    for (const [i, resource] of [depthTexture, linear, card.object.geometry, card.material].entries()) {
      resource.addEventListener('dispose', () => counts[i]++);
    }
    card.dispose();
    card.dispose();
    assert.deepEqual(counts, [0, 0, 1, 1]);
    assert.throws(() => card.setState({ softnessM: 1 }), invalid);
  } finally {
    card.dispose();
    depthTexture.dispose();
    linear.dispose();
  }
});

test('missing inputs, undefined projections and non-positive soft distances fail closed', () => {
  for (const args of [[-0.01, 1, 2], [1.01, 1, 2], [NaN, 1, 2], [0, 0, 2],
    [0.5, 1, Infinity], [0.5, 1, 2, 'unknown'], [0.5, 1, 2, 'perspective', 'true']]) {
    assert.throws(() => linearizeDeviceDepth(...args), invalid);
  }
  for (const softness of [0, -1, NaN, Infinity]) assert.throws(() => computeSoftDepthFade(2, 1, softness), invalid);
  assert.throws(() => create({ THREE }), invalid);
});

async function openPixelRenderer(t, size, reversedDepthBuffer = false) {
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
  renderer = new THREE.WebGPURenderer({ canvas, device, antialias: false, reversedDepthBuffer });
  await renderer.init();
  assert.equal(renderer.backend.isWebGPUBackend, true);
  device.pushErrorScope('validation');
  return { renderer, device };
}

test('WebGPU opaque depth and linear metres yield the same continuous intersection', async (t) => {
  const size = 64;
  const gpu = await openPixelRenderer(t, size);
  if (!gpu) return;
  const { renderer, device } = gpu;

  const depthTexture = new THREE.DepthTexture(size, size, THREE.UnsignedIntType);
  const opaqueTarget = new THREE.RenderTarget(size, size, { type: THREE.HalfFloatType, depthTexture });
  // Screen-space depth reads ignore UV transforms on borrowed textures.
  opaqueTarget.texture.offset.set(0.1, 0.2);
  const target = new THREE.RenderTarget(size, size);
  const opaque = new THREE.Scene(), particles = new THREE.Scene();
  const surface = new THREE.Mesh(new THREE.PlaneGeometry(30, 30), new THREE.MeshBasicNodeMaterial({
    fragmentNode: THREE.TSL.vec4(THREE.TSL.vec3(THREE.TSL.positionView.z.negate()), 1),
  }));
  surface.rotation.x = Math.atan(0.75);
  surface.position.z = -4.5;
  opaque.add(surface);
  const plane = new THREE.Plane().setFromNormalAndCoplanarPoint(
    new THREE.Vector3(0, 0, 1).applyQuaternion(surface.quaternion), surface.position,
  );
  const card = create({ THREE, depthTexture }, { softnessM: 1 });
  card.object.position.z = -4;
  card.object.scale.setScalar(12);
  particles.add(card.object);
  renderer.setClearColor(0, 0);
  try {
    for (const camera of [new THREE.PerspectiveCamera(60, 1, 0.2, 50),
      new THREE.OrthographicCamera(-2, 2, 2, -2, 0, 50)]) {
      renderer.setRenderTarget(opaqueTarget);
      renderer.render(opaque, camera);
      for (const mode of ['deviceDepth', 'linear']) {
        card.setState({ depthTexture: mode === 'linear' ? opaqueTarget.texture : depthTexture, depthMode: mode });
        renderer.setRenderTarget(target);
        renderer.render(particles, camera);
        const pixels = await renderer.readRenderTargetPixelsAsync(target, 0, 0, size, size);
        const transition = new Set();
        for (let y = 0; y < size; y++) {
          const ray = new THREE.Raycaster();
          ray.setFromCamera(new THREE.Vector2(1 / size, 1 - 2 * (y + 0.5) / size), camera);
          const point = ray.ray.intersectPlane(plane, new THREE.Vector3());
          const expected = original.computeSoftDepthFade(-point.z, 4, 1);
          const alpha = pixels[(y * size + size / 2) * 4 + 3];
          assert.ok(Math.abs(alpha / 255 - expected) < 0.009, `${mode} row=${y}: ${alpha / 255} vs ${expected}`);
          if (alpha > 0 && alpha < 255) transition.add(alpha);
        }
        assert.ok(transition.size > 8, 'intersection must span multiple distinct intermediate alphas');
      }
    }
    assert.equal(await device.popErrorScope(), null);
  } finally {
    card.dispose();
    surface.material.dispose();
    surface.geometry.dispose();
    opaqueTarget.dispose();
    target.dispose();
  }
});

test('WebGPU reversed float depth keeps the front particle opaque and hides the one behind', async (t) => {
  const size = 8;
  const gpu = await openPixelRenderer(t, size, true);
  if (!gpu) return;
  const { renderer, device } = gpu;
  const camera = new THREE.PerspectiveCamera(60, 1, 0.3, 4000);
  const depthTexture = new THREE.DepthTexture(size, size, THREE.FloatType);
  const opaqueTarget = new THREE.RenderTarget(size, size, { depthTexture });
  const target = new THREE.RenderTarget(size, size);
  const wall = new THREE.Mesh(new THREE.PlaneGeometry(4000, 4000), new THREE.MeshBasicNodeMaterial());
  const opaque = new THREE.Scene(), particles = new THREE.Scene();
  wall.position.z = -2000;
  opaque.add(wall);
  const card = create({ THREE, depthTexture }, { softnessM: 0.1 });
  card.object.scale.setScalar(4000);
  particles.add(card.object);
  try {
    renderer.setClearColor(0, 0);
    renderer.setRenderTarget(opaqueTarget);
    renderer.render(opaque, camera);
    assert.equal(camera.reversedDepth, true);
    renderer.setRenderTarget(target);
    for (const [distance, alpha] of [[1999.9, 255], [2000.1, 0]]) {
      card.object.position.z = -distance;
      renderer.render(particles, camera);
      const pixel = await renderer.readRenderTargetPixelsAsync(target, size / 2, size / 2, 1, 1);
      assert.equal(pixel[3], alpha, `particle at ${distance} m`);
    }
    assert.equal(await device.popErrorScope(), null);
  } finally {
    card.dispose();
    wall.geometry.dispose();
    wall.material.dispose();
    opaqueTarget.dispose();
    target.dispose();
  }
});
