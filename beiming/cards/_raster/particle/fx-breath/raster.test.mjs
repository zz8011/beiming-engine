import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three-webgpu/webgpu';
import { probeOffscreenGpu } from '../../../../../core/backends/webgpu/host.mjs';
import { evaluate } from '../../../particle/fx-breath/index.mjs';
import { buildRenderer, read } from '../../post/hdr-chain/fixture.mjs';
import { blendPremultStep } from '../premult/raster.mjs';
import { create, evaluateBreathPixel } from './raster.mjs';

const invalid = { name: 'TypeError', code: 'usage.bad-argument' };
function close(actual, expected, epsilon = 1e-10) {
  assert.equal(actual.length, expected.length);
  for (let i = 0; i < actual.length; i++) {
    assert.ok(Math.abs(actual[i] - expected[i]) <= epsilon, `channel ${i}: ${actual[i]} vs ${expected[i]}`);
  }
}

test('linear HDR, both color transitions, occlusion saturation, radial support and squared footprint', () => {
  const p = { worldSize: 8, depth: 1, pxK: 1, weight: 1, life: 0, alphaOcc: 1 };
  const pixel = patch => evaluateBreathPixel({ ...p, ...patch });
  close(pixel({}), [4.2, 2.3, 0.7, 0]);
  close(pixel({ life: 0.15 }), [3.6, 1.46, 0.38, 0]);
  close(pixel({ life: 0.3 }), [3, 0.62, 0.06, 0]);
  close(pixel({ life: 0.575, alphaOcc: 0 }), [1.95, 0.34, 0.0375, 0]);
  close(pixel({ life: 0.9, weight: 2 }), [1.98, 0.26, 0.15, 1]);
  close(pixel({ offsetPx: [2, 0] }), [2.1, 1.15, 0.35, 0]);
  for (const patch of [{ offsetPx: [3, 3] }, { weight: 0 }, { worldSize: 0 }]) {
    close(pixel(patch), [0, 0, 0, 0]);
  }
  close(pixel({ worldSize: 2, minPx: 8 }), pixel({}).map(v => v / 16));
  close(pixel({ worldSize: 0.5, minPx: 0.5 }), pixel({}));
  const distant = new THREE.Matrix4().makePerspective(-1, 1, 1, -1, 0.3, 4000, THREE.WebGPUCoordinateSystem, true);
  const deviceDepth = Math.fround(new THREE.Vector3(0, 0, -2000).applyMatrix4(distant).z);
  for (const [depth, visible] of [[1999.8, true], [2000.2, false]]) {
    const c = pixel({ near: 0.3, far: 4000, depth, softnessM: 0.1, deviceDepth, reversedDepth: true });
    assert.equal(c[0] > 0, visible);
  }
  for (const reversedDepth of [false, true]) {
    for (const [d, fade] of [[0.5, 0], [0.75, 0], [0.8125, 0.6], [1, 1]]) {
      close(pixel({ depth: 3, near: 1, far: 9, softnessM: 1, deviceDepth: reversedDepth ? 1 - d : d,
        reversedDepth }), [4.2 * fade, 2.3 * fade, 0.7 * fade, 0]);
    }
  }
});

test('instances and readings reproduce random-access locked frames, including subframes and an empty plume', () => {
  const camera = new THREE.PerspectiveCamera(40, 1.5, 0.3, 4000);
  camera.position.z = 90;
  camera.updateMatrixWorld();
  const ctx = { THREE, camera, size: [96, 64], fps: '24000/1001' };
  const params = { spec: { count: 3, seed: 7.5 } };
  const card = create(ctx, params);
  try {
    const { object, points, uniforms, material } = card, geometry = points.geometry;
    assert.equal(object.children[0], points);
    assert.equal(card.entities.plume.object, object);
    assert.equal(material.uniforms, uniforms);
    assert.equal(geometry.isInstancedBufferGeometry, true);
    assert.equal(geometry.index.count, 6);
    assert.ok(points.isMesh && !points.frustumCulled);
    assert.ok(material.premultipliedAlpha && material.transparent && !material.depthTest && !material.depthWrite);
    assert.equal(material.blendSrc, THREE.OneFactor);
    assert.equal(material.blendDst, THREE.OneMinusSrcAlphaFactor);
    assert.equal(uniforms.tDepth.value, null);
    assert.equal(uniforms.uMinPx.value, 1.25);
    assert.equal(uniforms.uSoftness.value, 3);
    assert.equal(uniforms.uAlphaOcc.value, 0.15);
    const oracleCtx = { ...ctx, camera: {
      matrixWorldInverse: camera.matrixWorldInverse.elements, projectionMatrix: camera.projectionMatrix.elements,
    } };
    for (const [f, sub] of [[0, 0], [21, 0.5], [2, 1], [21, 0.5]]) {
      card.apply(f, sub);
      const { particles } = evaluate(oracleCtx, params, f, sub);
      assert.equal(geometry.instanceCount, particles.length);
      for (const [i, p] of particles.entries()) {
        for (const [attr, values] of [['aCenter', p.world], ['aSize', [p.sizeM]], ['aWeight', [p.weight]], ['aLife', [p.lifeNorm]]]) {
          const a = geometry.getAttribute(attr);
          assert.ok(a.isInstancedBufferAttribute);
          assert.deepEqual([...a.array.slice(i * a.itemSize, (i + 1) * a.itemSize)], values.map(Math.fround));
        }
      }
      assert.deepEqual(card.meta(f).readings, evaluate(oracleCtx, params, f).readings);
    }
  } finally { card.dispose(); }
  const empty = create(ctx, { spec: { roar: 0 } });
  try {
    empty.apply(125);
    assert.equal(empty.points.geometry.instanceCount, 0);
    assert.equal(empty.meta(125).readings.alive, 0);
  } finally { empty.dispose(); }
});

test('invalid creation, frame and depth assignments are atomic, and disposal releases only owned resources once', () => {
  assert.throws(() => create({}), invalid);
  for (const spec of [{ count: 0 }, { count: 1.5 }, { count: 4097 }, { seed: -1 }, { seed: Infinity },
    { drag: 0 }, { mouth: 1 }, { direction: [0, 0, 0] }, { mouth: Array(3) }, { speedMps: NaN },
    { roar: -1 }, { minPx: 0.24 }, { minPx: 17 }, { softnessM: 0 }, { softnessM: Infinity }]) {
    assert.throws(() => create({ THREE }, { spec }), invalid);
  }
  for (const size of [[0, 12], [Infinity, 1], Array(2)]) assert.throws(() => create({ THREE, size }), invalid);
  const depth = new THREE.DepthTexture(1, 1);
  const comparison = depth.clone();
  comparison.compareFunction = THREE.LessCompare;
  const card = create({ THREE, depthTexture: depth });
  try {
    const { geometry } = card.points, snapshots = Object.values(geometry.attributes)
      .filter(a => a.isInstancedBufferAttribute).map(a => [a, a.version, a.array.slice()]);
    const graph = card.material.fragmentNode, version = card.material.version;
    for (const pair of [[NaN, 0], [1, 1.1]]) assert.throws(() => card.apply(...pair), invalid);
    const nonfloat = [THREE.UnsignedShortType, THREE.ShortType, THREE.UnsignedByteType, THREE.UnsignedIntType,
      THREE.IntType].map(type => new THREE.DataTexture(null, 1, 1, THREE.RGBAFormat, type));
    const overridden = new THREE.DataTexture(null, 1, 1, THREE.RGBAFormat, THREE.FloatType);
    overridden.internalFormat = 'rgba32uint';
    for (const map of [undefined, {}, comparison, new THREE.CubeTexture(), ...nonfloat, overridden]) {
      assert.throws(() => { card.uniforms.tDepth.value = map; }, invalid);
      assert.equal(card.uniforms.tDepth.value, depth);
      assert.equal(card.material.version, version);
      assert.equal(card.material.fragmentNode, graph);
    }
    for (const [attr, v, data] of snapshots) {
      assert.equal(attr.version, v);
      assert.deepEqual(attr.array, data);
    }
    const disposals = [0, 0, 0];
    [geometry, card.material, depth].forEach((resource, i) => resource.addEventListener('dispose', () => disposals[i]++));
    card.dispose();
    card.dispose();
    assert.equal(card.points.parent, null);
    assert.deepEqual(disposals, [1, 1, 0]);
    assert.throws(() => card.apply(0), invalid);
  } finally { card.dispose(); depth.dispose(); comparison.dispose(); }
});

test('r187 rebuilds prepass bindings after replacement and recreation, and rejects active attachments before drawing', async () => {
  const { renderer } = buildRenderer();
  const target = new THREE.RenderTarget(40, 32, { type: THREE.HalfFloatType, depthTexture: new THREE.DepthTexture(40, 32) });
  const replacement = new THREE.RenderTarget(40, 32, { type: THREE.FloatType });
  const output = new THREE.RenderTarget(40, 32);
  const camera = new THREE.OrthographicCamera(-5, 5, 4, -4, 0, 90);
  renderer.setRenderTarget(output);
  const card = create({ THREE });
  function build() {
    card.points.onBeforeRender(renderer, null, camera);
    const builder = renderer.backend.createNodeBuilder(card.points, renderer);
    builder.scene = new THREE.Scene();
    builder.camera = camera;
    builder.context.material = card.material;
    builder.build();
    assert.match(builder.vertexShader, /@vertex/);
    for (const attribute of ['aCenter', 'aWeight', 'aSize', 'aLife', 'position', 'uv']) {
      assert.match(builder.vertexShader, new RegExp('\\b' + attribute + ' : '));
    }
    assert.match(builder.fragmentShader, /@fragment/);
    return builder.fragmentShader;
  }
  try {
    assert.doesNotMatch(build(), /textureLoad/);
    const { tDepth, uRes, uPxK, uNear, uFar } = card.uniforms;
    assert.deepEqual(uRes.value.toArray(), [40, 32]);
    assert.equal(uPxK.value, 0.25);
    assert.equal(uNear.value, 0);
    assert.equal(uFar.value, 90);
    tDepth.value = target.texture;
    assert.match(build(), /texture_2d<f32>/);
    const key16 = card.material.customProgramCacheKey();
    tDepth.value = replacement.texture;
    assert.match(build(), /textureLoad/);
    assert.notEqual(card.material.customProgramCacheKey(), key16);
    const key32 = card.material.customProgramCacheKey();
    target.dispose();
    target.texture.type = THREE.FloatType;
    tDepth.value = target.texture;
    assert.match(build(), /texture_2d<f32>/);
    assert.notEqual(card.material.customProgramCacheKey(), key32);
    renderer.setRenderTarget(target);
    assert.throws(build, invalid);
    tDepth.value = target.depthTexture;
    assert.throws(build, { ...invalid, message: /independent prepass/ });
    renderer.setRenderTarget(output);
    assert.match(build(), /texture_depth_2d\b/);
    const key1 = card.material.customProgramCacheKey();
    target.dispose();
    target.samples = 4;
    const ms = build();
    assert.match(ms, /texture_depth_multisampled_2d\b/);
    assert.match(ms, /textureDimensions\( \w+ \)/);
    assert.match(ms, /textureLoad/);
    assert.notEqual(card.material.customProgramCacheKey(), key1);
    target.dispose();
    target.samples = 0;
    assert.match(build(), /texture_depth_2d\b/);
    tDepth.value = null;
    uRes.value.set(20, 16);
    uPxK.value = 0.5; uNear.value = 1; uFar.value = 16;
    assert.doesNotMatch(build(), /textureLoad/);
    assert.deepEqual(uRes.value.toArray(), [20, 16]);
    assert.deepEqual([uPxK.value, uNear.value, uFar.value], [0.5, 1, 16]);
  } finally { card.dispose(); target.dispose(); replacement.dispose(); output.dispose(); await renderer?.dispose(); }
});

const width = 49, height = 33;
const bg = [0.25, 0.125, 0.375, 0.5];
const T = THREE.TSL;
function screenQuad(fragmentNode, depthNode = null) {
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), new THREE.MeshBasicNodeMaterial({
    vertexNode: T.vec4(T.positionGeometry.xy, 0.5, 1), fragmentNode, depthNode,
    depthWrite: depthNode !== null, depthTest: depthNode !== null, blending: THREE.NoBlending, toneMapped: false,
  }));
  mesh.frustumCulled = false;
  return mesh;
}

async function comparePixels(renderer, reversed) {
  const spec = { count: 1, mouth: [0, 0, 0], speedMps: 0.1, roar: 2, minPx: 12, softnessM: 1 };
  const card = create({ THREE }, { spec });
  const color = type => new THREE.RenderTarget(width, height, { type, depthBuffer: false });
  const half = color(THREE.HalfFloatType), full = color(THREE.FloatType);
  const native = [0, 4].map(samples => new THREE.RenderTarget(width, height, {
    samples, type: THREE.HalfFloatType, depthTexture: new THREE.DepthTexture(width, height, THREE.FloatType),
  }));
  const output = color(THREE.HalfFloatType);
  const floatOutput = renderer.hasFeature('float32-blendable') ? color(THREE.FloatType) : null;
  const scene = new THREE.Scene(), opaque = new THREE.Scene(), backdrop = new THREE.Scene();
  const background = screenQuad(T.vec4(...bg));
  const bands = T.uniform(new THREE.Vector3());
  const row = T.screenCoordinate.y;
  const d = T.select(row.lessThan(15), bands.x, T.select(row.lessThan(18), bands.y, bands.z));
  const wall = screenQuad(T.vec4(T.vec3(d), 1), d);
  opaque.add(wall);
  backdrop.add(background);
  scene.add(card.object);
  card.object.rotation.set(0.3, 0.7, 0.1);
  card.object.scale.x = -1;
  try {
    const offAxis = new THREE.PerspectiveCamera(90, width / height, 1, 9);
    offAxis.position.set(2, 3, 5);
    offAxis.lookAt(-1, 0.5, -3);
    offAxis.rotateZ(0.3);
    offAxis.setViewOffset(width + 8, height + 4, 2, 3, width, height);
    offAxis.updateMatrixWorld();
    const halfWidth = 3 * width / height;
    for (const camera of [offAxis, new THREE.OrthographicCamera(-halfWidth, halfWidth, 3, -3, 1, 9)]) {
      const depths = camera.isPerspectiveCamera ? [0.6875, 0.8125, 0.875] : [0.1875, 0.3125, 0.375];
      // First replace the input target, then reallocate the bound target while retaining its JS texture.
      const prepasses = [[null], [half], [full], [half], [half, THREE.FloatType], [half, THREE.HalfFloatType],
        [half, THREE.HalfFloatType], [native[0]], [native[1]], [native[0]], [null]];
      for (const [index, [source, recreateType]] of prepasses.entries()) {
        const samples = depths.map((_, i) => {
          const z = depths[(i + index) % depths.length];
          return reversed ? 1 - z : z;
        });
        if (source) {
          if (recreateType !== undefined) {
            source.dispose();
            source.texture.type = recreateType;
          }
          bands.value.fromArray(samples);
          renderer.setRenderTarget(source);
          renderer.render(opaque, camera);
        }
        const map = source?.depthTexture ?? source?.texture ?? null;
        const f = index === 0 ? 34 : 20, depth = 3;
        card.apply(f);
        const p = evaluate({ fps: 60 }, { spec }, f).particles[0];
        const centerWorld = camera.localToWorld(new THREE.Vector3(0.17, -0.13, -depth));
        card.object.position.fromArray(p.world).multiply(card.object.scale).applyQuaternion(card.object.quaternion).negate();
        card.object.position.add(centerWorld);
        card.uniforms.tDepth.value = map;
        const destination = index % 2 && floatOutput ? floatOutput : output;
        renderer.setRenderTarget(destination);
        renderer.render(backdrop, camera);
        renderer.autoClear = false;
        try { renderer.render(scene, camera); }
        finally { renderer.autoClear = true; }
        assert.equal(camera.reversedDepth, reversed);
        const ndc = centerWorld.project(camera);
        const cx = (ndc.x + 1) * width / 2, cy = (1 - ndc.y) * height / 2;
        const actual = await read(renderer, destination);
        assert.equal(actual.length, width * height * 4);
        for (let y = 0; y < height; y++) {
          const deviceDepth = map ? samples[y < 15 ? 0 : y < 18 ? 1 : 2] : undefined;
          for (let x = 0; x < width; x++) {
            const src = evaluateBreathPixel({ viewportHeight: height, camera, worldSize: p.sizeM,
              depth, life: p.lifeNorm, weight: p.weight, minPx: spec.minPx, softnessM: spec.softnessM,
              deviceDepth, offsetPx: [x + 0.5 - cx, y + 0.5 - cy] });
            const at = 4 * (y * width + x);
            const tol = destination.texture.type === THREE.HalfFloatType ? 0.012 : 0.008;
            close(actual.subarray(at, at + 4), blendPremultStep(bg, src), tol);
          }
        }
      }
    }
    // Coincident instances expose draw-count, attribute stepping and blend order in a single texel.
    card.dispose();
    scene.add(background);
    const pair = create({ THREE }, { spec: { ...spec, count: 2 } });
    try {
      const geo = pair.points.geometry, attr = geo.attributes;
      const camera = new THREE.OrthographicCamera(-3, 3, 3, -3, 1, 9);
      pair.object.position.z = -3;
      scene.add(pair.object);
      for (let i = 0; i < 2; i++) {
        attr.aCenter.setXYZ(i, 0, 0, 0);
        attr.aLife.setX(i, i);
        attr.aSize.setX(i, 6);
      }
      for (const [count, weight] of [[0, 1], [2, 0], [2, 1]]) {
        geo.instanceCount = count;
        attr.aWeight.setX(0, weight);
        attr.aWeight.setX(1, weight);
        attr.aWeight.needsUpdate = true;
        renderer.setRenderTarget(output);
        renderer.render(scene, camera);
        const actual = await read(renderer, output);
        const hot = blendPremultStep(bg, [4.2, 2.3, 0.7, 0]);
        const expected = count && weight ? blendPremultStep(hot, [0.927, 0.081, 0.033, 0.15]) : bg;
        const at = 4 * (Math.floor(height / 2) * width + Math.floor(width / 2));
        close(actual.subarray(at, at + 4), expected, 0.008);
      }
      pair.dispose();
      renderer.render(scene, camera);
      const center = 4 * (Math.floor(height / 2) * width + Math.floor(width / 2));
      close((await read(renderer, output)).subarray(center, center + 4), bg);
    } finally { pair.dispose(); }
  } finally {
    card.dispose();
    for (const mesh of [background, wall]) { mesh.geometry.dispose(); mesh.material.dispose(); }
    for (const target of [output, half, full, ...native]) target.dispose();
    floatOutput?.dispose();
  }
}

test('Dawn renders HDR and smoke over color, clamped footprints and both depth conventions across binding switches', async t => {
  const probe = await probeOffscreenGpu();
  if (!probe.available) {
    assert.equal(probe.reason, 'Dawn 未找到可用的 WebGPU 适配器');
    return t.skip(probe.reason);
  }
  const requiredFeatures = ['core-features-and-limits', 'float32-blendable'].filter(f => probe.adapter.features.has(f));
  const device = await probe.adapter.requestDevice({ requiredFeatures });
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'self');
  try {
    globalThis.self = { requestAnimationFrame: () => 0, cancelAnimationFrame() {} };
    for (const reversedDepthBuffer of [false, true]) {
      let renderer;
      try {
        const canvas = { width, height, style: {}, getContext: () => null, addEventListener() {}, removeEventListener() {} };
        renderer = new THREE.WebGPURenderer({ canvas, device, antialias: false, reversedDepthBuffer });
        await renderer.init();
        assert.ok(renderer.backend.isWebGPUBackend);
        device.pushErrorScope('validation');
        try { await comparePixels(renderer, reversedDepthBuffer); }
        finally { assert.equal(await device.popErrorScope(), null); }
      } finally { await renderer?.dispose(); }
    }
  } finally {
    device.destroy();
    if (previous) Object.defineProperty(globalThis, 'self', previous);
    else delete globalThis.self;
  }
});
