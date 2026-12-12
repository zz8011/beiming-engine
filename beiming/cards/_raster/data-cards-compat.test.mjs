// 六张纯数据卡（fx.post-state / motion.sweep-body / motion.roll-bank / motion.swim / motion.impulse / time.bake）
// 光栅路线（WebGPURenderer / TSL）兼容性与 2× 逐字节确定性回归验收。
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as THREE from 'three/webgpu';
import { float, uniform, vec3 } from 'three/tsl';
import { scanCardLeaks, validateCard } from '../validate-card.mjs';
import { evaluate as evalPostState } from '../time/fx-post-state/index.mjs';
import { evaluate as evalSweepBody } from '../motion/sweep-body/index.mjs';
import { DEFAULT_ROLL_BANK_CONFIG, evaluate as evalRollBank } from '../motion/roll-bank/index.mjs';
import { DEFAULT_SWIM_CONFIG, evaluate as evalSwim } from '../motion/swim/index.mjs';
import { evaluate as evalImpulse, evaluateImpulseStations } from '../motion/impulse/index.mjs';
import { evaluate as evalBake } from '../time/bake/index.mjs';
import { applyHeightFog } from './atmosphere/height-fog/raster.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const CARDS_ROOT = dirname(HERE);

const DATA_CARDS = [
  { id: 'fx.post-state', dir: 'time/fx-post-state' },
  { id: 'motion.sweep-body', dir: 'motion/sweep-body' },
  { id: 'motion.roll-bank', dir: 'motion/roll-bank' },
  { id: 'motion.swim', dir: 'motion/swim' },
  { id: 'motion.impulse', dir: 'motion/impulse' },
  { id: 'time.bake', dir: 'time/bake' },
];

const sha256 = (data) => createHash('sha256').update(data).digest('hex');

let cachedGpu = null;

function withTimeout(promise, ms, label) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
      timer.unref?.();
    }),
  ]).finally(() => clearTimeout(timer));
}

async function tryCreateWebGpuContext(width = 32, height = 32, timeoutMs = 5000) {
  if (!cachedGpu) {
    let webgpuMod;
    try {
      webgpuMod = await import('webgpu');
    } catch {
      return null;
    }
    Object.assign(globalThis, webgpuMod.globals);
    const gpu = webgpuMod.create([]);
    if (globalThis.navigator) {
      Object.defineProperty(globalThis.navigator, 'gpu', { value: gpu, configurable: true });
    } else {
      globalThis.navigator = { gpu };
    }
    cachedGpu = gpu;
  }
  const adapter = await withTimeout(cachedGpu.requestAdapter(), timeoutMs, 'requestAdapter');
  if (!adapter) return null;

  let deviceTimedOut = false;
  const devicePromise = adapter.requestDevice();
  devicePromise.then((lateDev) => {
    if (deviceTimedOut) lateDev?.destroy();
  }).catch(() => {});
  let device;
  try {
    device = await withTimeout(devicePromise, timeoutMs, 'requestDevice');
  } catch (err) {
    deviceTimedOut = true;
    throw err;
  }

  const prevSelf = globalThis.self;
  let renderer = null;
  let initialized = false;
  try {
    globalThis.self = { requestAnimationFrame: () => 0, cancelAnimationFrame: () => {} };
    const canvas = {
      width,
      height,
      style: {},
      addEventListener() {},
      removeEventListener() {},
      getContext() { return null; },
    };
    renderer = new THREE.WebGPURenderer({ canvas, device, antialias: false });
    await withTimeout(renderer.init(), timeoutMs, 'renderer.init');
    initialized = true;
    return {
      renderer,
      async dispose() {
        try {
          await withTimeout(renderer.dispose(), timeoutMs, 'renderer.dispose');
        } finally {
          try { device.destroy(); } finally { globalThis.self = prevSelf; }
        }
      },
    };
  } catch (err) {
    try {
      if (initialized) await withTimeout(renderer.dispose(), 1000, 'renderer.dispose');
    } finally {
      try { device.destroy(); } finally { globalThis.self = prevSelf; }
    }
    throw err;
  }
}

function makeHelixTrajectory() {
  const controlPoints = [];
  for (let i = 0; i <= 16; i++) {
    const u = i / 16;
    const th = u * Math.PI * 2;
    controlPoints.push([14 * Math.cos(th), 4 + 22 * u, 14 * Math.sin(th)]);
  }
  return {
    controlPoints,
    timeKeys: [[0, 0], [3, 8], [6, 16]],
    timeKeyMode: 'cpIndex',
    arcLengthDivisions: 1600,
    railSampleSpacing: 0.25,
    impulses: [
      { t0: 1.5, duration: 1.8, dir: [0.3, 0.9, 0.2], amp: 2.0, reach: 14, whip: 30, tailFade: 0.25, envelope: 'smooth-window' },
    ],
  };
}

/** 将 motion.sweep-body 产出的脊线标架扫掠为可供 WebGPURenderer 消费的标准 BufferGeometry（管状网格）。 */
function buildTubeGeometryFromSpine(nodes, radius = 1.2, radialSegments = 8) {
  const ringCount = nodes.length;
  const vertCount = ringCount * radialSegments;
  const positions = new Float32Array(vertCount * 3);
  const normals = new Float32Array(vertCount * 3);
  const uvs = new Float32Array(vertCount * 2);
  const indices = new Uint16Array((ringCount - 1) * radialSegments * 6);

  for (let i = 0; i < ringCount; i++) {
    const { pos, nor, bin } = nodes[i];
    const vCoord = i / Math.max(1, ringCount - 1);
    for (let j = 0; j < radialSegments; j++) {
      const ang = (j / radialSegments) * Math.PI * 2;
      const ca = Math.cos(ang);
      const sa = Math.sin(ang);
      const nx = nor[0] * ca + bin[0] * sa;
      const ny = nor[1] * ca + bin[1] * sa;
      const nz = nor[2] * ca + bin[2] * sa;
      const idx = i * radialSegments + j;
      positions[idx * 3] = pos[0] + nx * radius;
      positions[idx * 3 + 1] = pos[1] + ny * radius;
      positions[idx * 3 + 2] = pos[2] + nz * radius;
      normals[idx * 3] = nx;
      normals[idx * 3 + 1] = ny;
      normals[idx * 3 + 2] = nz;
      uvs[idx * 2] = j / radialSegments;
      uvs[idx * 2 + 1] = vCoord;
    }
  }

  let ptr = 0;
  for (let i = 0; i < ringCount - 1; i++) {
    for (let j = 0; j < radialSegments; j++) {
      const nextJ = (j + 1) % radialSegments;
      const a = i * radialSegments + j;
      const b = (i + 1) * radialSegments + j;
      const c = (i + 1) * radialSegments + nextJ;
      const d = i * radialSegments + nextJ;
      indices[ptr++] = a;
      indices[ptr++] = b;
      indices[ptr++] = d;
      indices[ptr++] = b;
      indices[ptr++] = c;
      indices[ptr++] = d;
    }
  }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geometry.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
  geometry.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  geometry.setIndex(new THREE.BufferAttribute(indices, 1));
  geometry.computeBoundingBox();
  geometry.computeBoundingSphere();
  return geometry;
}

test('6 张纯数据卡：无浏览器 / 无 WebGL2 依赖且源码零 WebGL 专属假定', () => {
  assert.equal(typeof globalThis.window, 'undefined');
  assert.equal(typeof globalThis.document, 'undefined');
  assert.equal(typeof globalThis.WebGLRenderingContext, 'undefined');
  assert.equal(typeof globalThis.WebGL2RenderingContext, 'undefined');

  const forbidden = /\b(?:WebGLRenderingContext|WebGL2RenderingContext|onBeforeCompile|ShaderChunk|gl_FragColor)\b|\b(?:window|document)\.|from\s+['"][^'"]*(?:three|engine\/)/;
  for (const { id, dir } of DATA_CARDS) {
    const cardPath = join(CARDS_ROOT, dir, 'card.json');
    const rawCard = readFileSync(cardPath, 'utf8');
    assert.deepEqual(scanCardLeaks(rawCard), [], `${id} card.json 含泄露项`);
    const card = JSON.parse(rawCard);
    assert.deepEqual(validateCard(card), { ok: true, schemaErrors: [], violations: {}, leaks: [] }, `${id} card.json 校验失败`);
    assert.equal(card.id, id);
    assert.deepEqual(card.livesIn, ['data']);
    assert.equal(card.impl[0].shape, 'evaluate');

    const src = readFileSync(join(CARDS_ROOT, dir, 'index.mjs'), 'utf8');
    assert.equal(forbidden.test(src), false, `${id}/index.mjs 不应包含浏览器/WebGL/three/engine 专属假定`);
  }
});

test('6 张纯数据卡：无浏览器环境 2× 运行逐字节确定性（SHA-256 完全一致）与乱序抽帧一致', () => {
  const postParams = {
    exposure: 1.0,
    bloom: 0.08,
    ao: 0.85,
    shaft: 0.9,
    god: 0.5,
    ca: 0.005,
    vignette: 0.4,
    fadeInSec: 0.4,
    fadeOutStartSec: 8.5,
    durationSec: 10.0,
    events: [
      { kind: 'pulse', at: 2.0, attack: 0.04, release: 0.3, flash: 0.9, exposure: 0.2, bloom: 0.06, shake: 0.5, kick: 0.8, preDip: 0.2 },
      { kind: 'strike', at: 4.0, tau: 0.07, restrikeDelay: 0.1, restrikeGain: 0.5, restrikeTau: 0.05, window: 0.6, flash: 0.4, shake: 0.2, fringe: 0.35 },
      { kind: 'ring', at: 2.0, duration: 0.9, center: [0.5, 0.5], radius0: 0.05, radiusMax: 0.6, rate: 2.5, strength: 0.02, decay: 0.25, attack: 0.03, widthMin: 0.02, widthFactor: 0.1, squash: 0.85, angleDeg: 10 },
    ],
  };

  const sweepParams = {
    trajectory: makeHelixTrajectory(),
    bodyLength: 24,
    segments: 48,
    sampleCount: 25,
    swimAmplitude: 1,
    swimCalm: 1,
    swimStir: 0.2,
    swimPhaseDeg: 12,
    bankGain: 0.42,
    scriptedRollDeg: 8,
    maxRollStepDeg: 5,
    maxTwistStepDeg: 6,
  };

  const rollParams = {
    config: DEFAULT_ROLL_BANK_CONFIG,
    maxRollStepDeg: 5,
    maxTwistStepDeg: 6,
    scriptedRollDeg: 18,
    speed: 24,
    viewRollWeight: 0.5,
  };

  const swimStations = Array.from({ length: 16 }, (_, i) => ({ s: i * 5, tan: [0.4, 0.15, -0.904157066] }));
  const swimParams = {
    config: DEFAULT_SWIM_CONFIG,
    amplitude: 1,
    calm: 0.9,
    stir: 0.3,
    phaseDeg: 25,
    bodyLength: 120,
    speed: 22,
    headS: 260,
    sPhase: 8,
  };

  const impulseParams = {
    events: [
      { t0: 0.4, duration: 1.4, dir: [0.2, 0.9, -0.3], amp: 2.5, reach: 16, whip: 35, tailFade: 0.25, envelope: 'smooth-window' },
      { t0: 1.0, duration: 1.2, dir: [-0.5, 0.5, 0.7], amp: 1.6, reach: 20, whip: 0, envelope: 'attack-decay', attack: 0.1, release: 0.35 },
    ],
    arclength: 6,
    bodyLength: 100,
    velocityDt: 5e-4,
  };

  const bakeParams = {
    spec: {
      durationS: 3.0,
      sampleHz: 30,
      substeps: 2,
      warmupSteps: 12,
      interpolation: 'cubic',
      tracks: [
        { id: 'banner-a', lengthM: 1.6, drag: 0.085, damping: 0.32, windBase: [2.1, -0.9], gustAmp: 4.8, gustTimeS: 0.9 },
        { id: 'lantern-b', lengthM: 1.2, drag: 0.09, damping: 0.28, windBase: [1.5, 0.7], gustAmp: 3.6, gustTimeS: 1.4 },
      ],
    },
  };

  const runners = [
    ['fx.post-state', [0, 120, 123, 246, 510], (f) => evalPostState({ fps: '60/1', shot: { in: 0 } }, postParams, f, 0.25)],
    ['motion.sweep-body', [60, 120, 180, 240], (f) => evalSweepBody({ fps: 60 }, sweepParams, f, 0)],
    ['motion.roll-bank', [0, 15, 35, 70], (f) => evalRollBank({ fps: 60, observerPos: [0, 12, 55] }, rollParams, f, 0)],
    ['motion.swim', [0, 20, 55, 110], (f) => evalSwim({ fps: 60, stations: swimStations }, swimParams, f, 0.5)],
    ['motion.impulse', [30, 60, 90, 130], (f) => evalImpulse({ fps: 60 }, impulseParams, f, 0.25)],
    ['time.bake', [0, 24, 66, 120], (f) => evalBake({ fps: 60 }, bakeParams, f, 0.25)],
  ];

  for (const [id, frames, runFrame] of runners) {
    const run1 = frames.map(runFrame);
    const run2 = frames.map(runFrame);
    const digest1 = sha256(JSON.stringify(run1));
    const digest2 = sha256(JSON.stringify(run2));
    assert.equal(digest1, digest2, `${id} 2× 连续运行 SHA-256 不一致`);

    // 逆序 / 交错抽帧逐字节一致
    for (let i = frames.length - 1; i >= 0; i--) {
      assert.equal(
        sha256(JSON.stringify(runFrame(frames[i]))),
        sha256(JSON.stringify(run1[i])),
        `${id} 乱序抽帧 frame=${frames[i]} 与顺序结果不一致`,
      );
    }
  }
});

test('6 张纯数据卡：几何、姿态与时间轨道可直接绑定 BufferGeometry / Matrix4 / TSL uniform 供 WebGPURenderer 消费', () => {
  // 1. motion.sweep-body -> THREE.BufferGeometry + NodeMaterial（2× 几何缓冲逐字节一致）
  const sweepParams = {
    trajectory: makeHelixTrajectory(),
    bodyLength: 24,
    segments: 40,
    sampleCount: 21,
    swimAmplitude: 1,
    swimCalm: 1,
    swimStir: 0,
    swimPhaseDeg: 0,
    bankGain: 0.42,
    scriptedRollDeg: 0,
    maxRollStepDeg: 5,
    maxTwistStepDeg: 6,
  };
  const s1 = evalSweepBody({ fps: 60 }, sweepParams, 180, 0);
  const s2 = evalSweepBody({ fps: 60 }, sweepParams, 180, 0);
  const geo1 = buildTubeGeometryFromSpine(s1.spine.nodes);
  const geo2 = buildTubeGeometryFromSpine(s2.spine.nodes);

  const pos1 = geo1.getAttribute('position');
  const nrm1 = geo1.getAttribute('normal');
  const idx1 = geo1.getIndex();
  assert.equal(pos1.count, 21 * 8);
  assert.equal(idx1.count, 20 * 8 * 6);
  for (let i = 0; i < pos1.array.length; i++) {
    assert.ok(Number.isFinite(pos1.array[i]), '顶点坐标必须全部有限');
    assert.ok(Number.isFinite(nrm1.array[i]), '顶点法线必须全部有限');
  }
  assert.equal(
    sha256(Buffer.from(pos1.array.buffer)),
    sha256(Buffer.from(geo2.getAttribute('position').array.buffer)),
    'sweep-body 产出的 BufferGeometry 顶点缓冲 2× 必须逐字节一致',
  );
  assert.equal(
    sha256(Buffer.from(idx1.array.buffer)),
    sha256(Buffer.from(geo2.getIndex().array.buffer)),
  );
  const stdMat = new THREE.MeshStandardNodeMaterial();
  const mesh = new THREE.Mesh(geo1, stdMat);
  assert.equal(mesh.geometry, geo1);
  assert.equal(mesh.material.isNodeMaterial, true);

  // 2. motion.roll-bank -> 正交右手 Matrix4 / Quaternion（InstancedMesh 消费形态）
  const rb = evalRollBank({ fps: 60, observerPos: [0, 15, 50] }, {
    config: DEFAULT_ROLL_BANK_CONFIG,
    maxRollStepDeg: 5,
    maxTwistStepDeg: 6,
    scriptedRollDeg: 15,
    speed: 25,
    viewRollWeight: 0.4,
  }, 30, 0);
  const basis = new THREE.Matrix4();
  const quat = new THREE.Quaternion();
  assert.ok(Array.isArray(rb.frames) && rb.frames.length > 0);
  for (const fr of rb.frames) {
    const t = new THREE.Vector3(...fr.tangent);
    const n = new THREE.Vector3(...fr.normal);
    const b = new THREE.Vector3(...fr.binormal);
    basis.makeBasis(t, n, b);
    assert.ok(Math.abs(basis.determinant() - 1) < 1e-5, '标架矩阵行列式必须为 +1');
    quat.setFromRotationMatrix(basis);
    assert.ok(Math.abs(quat.length() - 1) < 1e-6, '四元数必须为单位长度');
  }

  // 3. motion.swim + motion.impulse -> Float32 BufferAttribute
  const swimStations = Array.from({ length: 8 }, (_, i) => ({ s: i * 8, tan: [0, 0, -1] }));
  const swimOut = evalSwim({ fps: 60, stations: swimStations }, {
    config: DEFAULT_SWIM_CONFIG,
    amplitude: 1,
    calm: 1,
    stir: 0.2,
    phaseDeg: 0,
    bodyLength: 100,
    speed: 20,
    headS: 100,
    sPhase: 0,
  }, 40, 0);
  const impStations = evaluateImpulseStations(
    [{ t0: 0.2, duration: 1.2, dir: [0, 1, 0], amp: 2, reach: 16, whip: 20, envelope: 'smooth-window' }],
    0.8,
    swimStations.map((st) => st.s),
  );
  const offsetBuf = new Float32Array(swimStations.length * 3);
  for (let i = 0; i < swimStations.length; i++) {
    const sw = swimOut.swim.stations[i].offset;
    const im = impStations[i].offset;
    offsetBuf[i * 3] = sw[0] + im[0];
    offsetBuf[i * 3 + 1] = sw[1] + im[1];
    offsetBuf[i * 3 + 2] = sw[2] + im[2];
  }
  const offsetAttr = new THREE.BufferAttribute(offsetBuf, 3);
  assert.equal(offsetAttr.count, 8);
  assert.ok(Array.from(offsetAttr.array).every(Number.isFinite));

  // 4. fx.post-state + time.bake -> TSL uniform 节点
  const ps = evalPostState({ fps: '60/1', shot: { in: 0 } }, {
    exposure: 1.1,
    bloom: 0.1,
    ao: 0.8,
    shaft: 1.0,
    god: 0.5,
    ca: 0.004,
    vignette: 0.35,
    fadeInSec: 0,
    fadeOutStartSec: -1,
    durationSec: 10,
    events: [{ kind: 'pulse', at: 1.0, attack: 0.05, release: 0.3, flash: 0.8 }],
  }, 63, 0).postState;
  const bk = evalBake({ fps: 60 }, {
    spec: {
      durationS: 2.0,
      sampleHz: 30,
      substeps: 2,
      warmupSteps: 10,
      interpolation: 'cubic',
      tracks: [{ id: 'pendulum', lengthM: 1.5, drag: 0.088, damping: 0.3, windBase: [2.0, -0.5], gustAmp: 4.0, gustTimeS: 0.6 }],
    },
  }, 45, 0).baked;

  const uExposure = uniform(ps.exposure);
  const uFlash = uniform(ps.flash);
  const uSway = uniform(new THREE.Vector3(bk.tracks.pendulum.hx, 0, bk.tracks.pendulum.hz));
  assert.equal(uExposure.isNode, true);
  assert.equal(uFlash.isNode, true);
  assert.equal(uSway.isNode, true);
  assert.ok(Number.isFinite(uExposure.value) && Number.isFinite(uFlash.value));
  assert.ok(Number.isFinite(uSway.value.x) && Number.isFinite(uSway.value.z));

  geo1.dispose();
  geo2.dispose();
  stdMat.dispose();
});

test('6 张纯数据卡：sweep-body BufferGeometry + TSL uniform + 高度雾在 WebGPURenderer 下 2× 渲染逐字节一致', async (t) => {
  const ctx = await tryCreateWebGpuContext(32, 32);
  if (!ctx) {
    t.skip('当前环境无可用 WebGPU 适配器，跳过离屏渲染确定性实测');
    return;
  }
  const { renderer } = ctx;
  const sweepParams = {
    trajectory: makeHelixTrajectory(),
    bodyLength: 24,
    segments: 40,
    sampleCount: 25,
    swimAmplitude: 1,
    swimCalm: 1,
    swimStir: 0.1,
    swimPhaseDeg: 0,
    bankGain: 0.42,
    scriptedRollDeg: 0,
    maxRollStepDeg: 5,
    maxTwistStepDeg: 6,
  };
  const spineOut = evalSweepBody({ fps: 60 }, sweepParams, 180, 0);
  const geo = buildTubeGeometryFromSpine(spineOut.spine.nodes, 2.2, 10);
  const center = geo.boundingSphere.center;

  const postOut = evalPostState({ fps: '60/1', shot: { in: 0 } }, {
    exposure: 1.0,
    bloom: 0.08,
    ao: 0.9,
    shaft: 1.0,
    god: 0.5,
    ca: 0.005,
    vignette: 0.4,
    fadeInSec: 0,
    fadeOutStartSec: -1,
    durationSec: 10,
    events: [{ kind: 'pulse', at: 3.0, attack: 0.05, release: 0.4, flash: 0.4 }],
  }, 183, 0).postState;

  const uGain = uniform(postOut.exposure);
  const mat = new THREE.MeshBasicNodeMaterial();
  mat.colorNode = vec3(0.8, 0.35, 0.15).mul(float(uGain));

  const scene = new THREE.Scene();
  const fogHandle = applyHeightFog(scene, { mistDensity: 0.004, airDensity: 0.001, flash: postOut.flash });
  const mesh = new THREE.Mesh(geo, mat);
  scene.add(mesh);

  const cam = new THREE.PerspectiveCamera(50, 1, 0.1, 500);
  cam.position.set(center.x, center.y + 6, center.z + 36);
  cam.lookAt(center);
  const rt = new THREE.RenderTarget(32, 32);

  try {
    renderer.setRenderTarget(rt);
    renderer.render(scene, cam);
    const px1 = await renderer.readRenderTargetPixelsAsync(rt, 0, 0, 32, 32);

    renderer.setRenderTarget(rt);
    renderer.render(scene, cam);
    const px2 = await renderer.readRenderTargetPixelsAsync(rt, 0, 0, 32, 32);

    const h1 = sha256(px1);
    const h2 = sha256(px2);
    assert.equal(h1, h2, 'WebGPURenderer 2× 渲染 sweep-body 几何必须逐字节一致');

    // 确认几何确实被光栅化（存在非黑前景像素）
    let nonZero = 0;
    for (let i = 0; i < px1.length; i += 4) {
      if (px1[i] > 0 || px1[i + 1] > 0 || px1[i + 2] > 0) nonZero++;
    }
    assert.ok(nonZero > 20, `sweep-body 几何应命中有效前景像素，实测 nonZero=${nonZero}`);
  } finally {
    fogHandle.dispose();
    geo.dispose();
    mat.dispose();
    rt.dispose();
    await ctx.dispose();
  }
});
