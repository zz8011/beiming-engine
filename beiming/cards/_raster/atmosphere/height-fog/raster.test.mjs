// atmo.height-fog（TSL 光栅实现）自测：与 three.js 逐点数值校验、水平射线极限、俯拍防溢出、交错释放栈、参数拒收及 WebGPURenderer 实测。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as THREE from 'three/webgpu';
import { fog as tslFog, float, vec3 } from 'three/tsl';
import {
  evaluateHeightFog as evalThreeFog,
  opticalDepth as opticalDepthThree,
} from '../../../atmosphere/height-fog/three.js';
import {
  DEFAULT_FOG_PARAMS,
  applyHeightFog,
  create,
  createHeightFogNode,
  evaluateHeightFog,
  opticalDepth,
  validateFogParams,
} from './raster.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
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

async function tryCreateWebGpuContext(width = 3, height = 3, timeoutMs = 5000) {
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

test('atmo.height-fog raster：纯 TSL 实现，零 GLSL 字符串拼接且零 engine 导入', () => {
  const src = readFileSync(join(HERE, 'raster.mjs'), 'utf8');
  assert.ok(!src.includes('GLSL_'), '不应包含 GLSL 片段常量');
  assert.ok(!src.includes('gl_FragColor'), '不应包含 GLSL gl_FragColor');
  assert.ok(!src.includes('#include <fog_fragment>'), '不应包含 GLSL 锚点替换');
  assert.ok(!src.includes('onBeforeCompile'), '不应触碰 onBeforeCompile');
  assert.ok(!/from\s+['"][^'"]*engine\//.test(src), '严禁导入 engine 目录下模块');
});

test('atmo.height-fog raster：对照 three.js 逐点数值一致（水平射线极限、大高差俯拍、高度上下界、power/HG 双相位）', () => {
  const baseCol = [0.12, 0.18, 0.25];
  const cases = [
    // 精确水平射线 dy = 0
    { cam: [0, 20, 0], wp: [0, 20, -200], params: { heightScale: 28, mistDensity: 0.0023, airDensity: 0.0006 } },
    // 极小俯仰角（跨过 |delta| = 1e-3 泰勒切换边界）
    { cam: [0, 20, 0], wp: [0, 20 + 1e-6, -200], params: { heightScale: 28, mistDensity: 0.0023, airDensity: 0.0006 } },
    { cam: [0, 20, 0], wp: [0, 20 - 1e-4, -200], params: { heightScale: 28, mistDensity: 0.0023, airDensity: 0.0006 } },
    { cam: [0, 20, 0], wp: [0, 20 + 0.028, -200], params: { heightScale: 28, mistDensity: 0.0023, airDensity: 0.0006 } },
    { cam: [0, 20, 0], wp: [0, 20 - 0.05, -200], params: { heightScale: 28, mistDensity: 0.0023, airDensity: 0.0006 } },
    // 大高差俯拍（heightScale=1，y0=105 -> y1=0，在 f32 下旧写法会 0 * -Inf = NaN）
    { cam: [0, 105, 0], wp: [0, 0, -100], params: { heightScale: 1, mistDensity: 0.0023, airDensity: 0.0006, floorY: -10 } },
    // 高度下界 floorY 夹取
    { cam: [0, -50, 0], wp: [0, -30, -180], params: { floorY: -10 } },
    { cam: [0, -25, 0], wp: [0, 40, -180], params: { floorY: -10 } },
    // 高度上界（超过 airSkyK smoothstep(40, 260) 上界）
    { cam: [0, 20, 0], wp: [0, 320, -400], params: { dusk: 0.35, gloom: 0.25, flash: 0.4 } },
    // 迎太阳 vs 背太阳（power 与 hg 相位）
    { cam: [0, 15, 0], wp: [0, 75, -220], params: { sunDir: [0, 0.3, -0.953939], phaseMode: 'power', sunLit: 1.4 } },
    { cam: [0, 15, 0], wp: [0, 75, 220], params: { sunDir: [0, 0.3, -0.953939], phaseMode: 'power', sunLit: 1.4 } },
    { cam: [0, 15, 0], wp: [0, 75, -220], params: { sunDir: [0, 0.3, -0.953939], phaseMode: 'hg', hgG: 0.72, dusk: 0.5 } },
    { cam: [0, 15, 0], wp: [0, 75, 220], params: { sunDir: [0, 0.3, -0.953939], phaseMode: 'hg', hgG: -0.4, gloom: 0.6 } },
    // 零距离与零密度
    { cam: [5, 10, 5], wp: [5, 10, 5], params: {} },
    { cam: [0, 10, 0], wp: [0, 10, -100], params: { mistDensity: 0, airDensity: 0 } },
  ];

  for (const c of cases) {
    const refTau = opticalDepthThree(c.cam, c.wp, c.params);
    const gotTau = opticalDepth(c.cam, c.wp, c.params);
    assert.ok(Number.isFinite(gotTau.total) && Number.isFinite(gotTau.factor));
    assert.ok(Math.abs(gotTau.mist - refTau.mist) < 1e-12, `mist 偏差: ${gotTau.mist} vs ${refTau.mist}`);
    assert.ok(Math.abs(gotTau.air - refTau.air) < 1e-12, `air 偏差: ${gotTau.air} vs ${refTau.air}`);
    assert.ok(Math.abs(gotTau.factor - refTau.factor) < 1e-12, `factor 偏差: ${gotTau.factor} vs ${refTau.factor}`);

    const refEval = evalThreeFog(baseCol, c.wp, c.cam, c.params);
    const gotEval = evaluateHeightFog(baseCol, c.wp, c.cam, c.params);
    for (let ch = 0; ch < 3; ch++) {
      assert.ok(Math.abs(gotEval.color[ch] - refEval.color[ch]) < 1e-12, `color[${ch}] 偏差`);
      assert.ok(Math.abs(gotEval.fogColor[ch] - refEval.fogColor[ch]) < 1e-12, `fogColor[${ch}] 偏差`);
    }
  }

  // 俯拍大高差 CPU 雾因子校验（≈ 0.08623）及极端高度（y0=1000, heightScale=1，连 float64 exp(1000) 都溢出时仍有限准确）
  const steep = opticalDepth([0, 105, 0], [0, 0, -100], { heightScale: 1, mistDensity: 0.0023, airDensity: 0.0006 });
  assert.ok(Math.abs(steep.factor - 0.08623015) < 1e-5, `steep factor=${steep.factor}`);
  const extreme = opticalDepth([0, 1000, 0], [0, 0, -100], { heightScale: 1, mistDensity: 0.0023, airDensity: 0.0006 });
  assert.ok(Number.isFinite(extreme.total) && Number.isFinite(extreme.factor) && extreme.factor > 0);

  // 负高度极小 heightScale=0.1 / 0.01 与 mistDensity=0 短路：CPU 必须 100% 有限无 NaN
  for (const negCase of [
    { heightScale: 0.1, floorY: -10, mistDensity: 0.0023, airDensity: 0.0006 },
    { heightScale: 0.01, floorY: -10, mistDensity: 0.0023, airDensity: 0.0006 },
    { heightScale: 0.1, floorY: -10, mistDensity: 0, airDensity: 0.0006 },
    { heightScale: 0.01, floorY: -10, mistDensity: 0, airDensity: 0.0006 },
  ]) {
    const ev = evaluateHeightFog(baseCol, [0, 0, -10], [0, -20, 0], negCase);
    assert.ok(Number.isFinite(ev.factor), `factor 必须有限: ${ev.factor}`);
    for (let ch = 0; ch < 3; ch++) {
      assert.ok(Number.isFinite(ev.fogColor[ch]), `fogColor[${ch}] 出现 NaN/Inf`);
      assert.ok(Number.isFinite(ev.color[ch]), `color[${ch}] 出现 NaN/Inf`);
    }
    if (negCase.mistDensity === 0) {
      assert.equal(ev.mist, 0, 'mistDensity=0 时 mist 光学厚度必须精确为 0');
      assert.ok(ev.factor > 0 && ev.factor < 0.05);
    } else {
      assert.equal(ev.factor, 1, '极端负高度高光学厚度下 factor 应收敛至 1');
    }
  }

  // 水平射线极限解析公式直接校验
  const exactHoriz = opticalDepth([0, 20, 0], [0, 20, -200], DEFAULT_FOG_PARAMS);
  const expectedMist = DEFAULT_FOG_PARAMS.mistDensity * 200 * Math.exp(-20 / DEFAULT_FOG_PARAMS.heightScale);
  assert.ok(Math.abs(exactHoriz.mist - expectedMist) < 1e-12);
});

test('atmo.height-fog raster：负密度、非有限参数、越界参数与非法场景全部拒收', () => {
  const badParamsList = [
    { mistDensity: -0.001 },
    { airDensity: -1e-6 },
    { mistDensity: Number.NaN },
    { airDensity: Number.POSITIVE_INFINITY },
    { heightScale: 0 },
    { heightScale: -10 },
    { heightScale: Number.NaN },
    { floorY: Number.NEGATIVE_INFINITY },
    { dusk: -0.1 },
    { dusk: 1.1 },
    { gloom: Number.NaN },
    { gloom: 1.5 },
    { sunLit: -0.5 },
    { flash: -1 },
    { phaseMode: 'mie' },
    { hgG: 1.0 },
    { hgG: -1.0 },
    { hgG: Number.NaN },
    { sunDir: [0, 0, 0] },
    { sunDir: [1, Number.NaN, 0] },
    { sunDir: [1, 0] },
    { sunColor: [-0.1, 0.5, 0.5] },
    { sunColor: [1, Number.POSITIVE_INFINITY, 0] },
  ];

  for (const bad of badParamsList) {
    assert.throws(() => validateFogParams(bad), { code: 'usage.bad-argument' });
    assert.throws(() => createHeightFogNode(bad), { code: 'usage.bad-argument' });
  }

  for (const badScene of [null, undefined, 42, 'scene', {}]) {
    assert.throws(() => applyHeightFog(badScene, {}), { code: 'usage.bad-argument' });
  }

  const fogNodeHandle = createHeightFogNode({ mistDensity: 0.003, dusk: 0.2 });
  const prevMist = fogNodeHandle.uniforms.uFogParams.value.y;
  const prevDusk = fogNodeHandle.uniforms.uFogEnv.value.y;
  assert.throws(() => fogNodeHandle.setState({ mistDensity: 0.01, airDensity: -0.5 }), { code: 'usage.bad-argument' });
  assert.equal(fogNodeHandle.uniforms.uFogParams.value.y, prevMist);
  assert.equal(fogNodeHandle.uniforms.uFogEnv.value.y, prevDusk);
  fogNodeHandle.dispose();
});

test('atmo.height-fog raster：双实例交错释放不复活已释放雾节点，且动态更新与精确释放还原正常', () => {
  const scene = new THREE.Scene();
  assert.equal(Object.hasOwn(scene, 'fogNode'), false);

  // 1. A -> B 挂载，先释放 A 再释放 B：B 释放时必须恢复 original（undefined），绝不复活已释放的 A
  const fogA = applyHeightFog(scene, { mistDensity: 0.002 });
  const fogB = applyHeightFog(scene, { mistDensity: 0.005 });
  assert.equal(scene.fogNode, fogB.fogNode);
  assert.equal(fogA.dispose(), true);
  assert.equal(scene.fogNode, fogB.fogNode, '先释放 A 时 B 保持生效');
  assert.equal(fogB.dispose(), true);
  assert.equal(Object.hasOwn(scene, 'fogNode'), false, 'A、B 均释放后不得复活 A');
  assert.equal(scene.fogNode, undefined);

  // 2. 预存原节点 + applyHeightFog 与 create().attachToScene 混挂交错释放
  const prevFog = tslFog(vec3(0.5, 0.5, 0.5), float(0.2));
  scene.fogNode = prevFog;
  const instA = applyHeightFog(scene, { mistDensity: 0.002 });
  const cardB = create({ THREE }, { mistDensity: 0.004, dusk: 0.1 });
  const detachB = cardB.attachToScene(scene);
  assert.equal(scene.fogNode, cardB.fogNode);
  instA.dispose();
  assert.equal(scene.fogNode, cardB.fogNode);
  detachB();
  assert.equal(scene.fogNode, prevFog, '混挂先卸 A 再卸 B 必须精确恢复原 prevFog');

  // 3. 后进先出（A -> B，先卸 B 恢复 A，再卸 A 恢复 prevFog）
  const lifoA = applyHeightFog(scene, { mistDensity: 0.003 });
  const lifoB = applyHeightFog(scene, { mistDensity: 0.006 });
  assert.equal(scene.fogNode, lifoB.fogNode);
  lifoB.dispose();
  assert.equal(scene.fogNode, lifoA.fogNode, '先卸 B 应回退至仍存活的 A');
  lifoA.dispose();
  assert.equal(scene.fogNode, prevFog);

  // 4. 外部第三方在 A/B 之间直接替换 scene.fogNode：先卸 B 恢复外部节点，再卸 A 仍保留外部节点
  const extScene1 = new THREE.Scene();
  const extFog = tslFog(vec3(0.2, 0.7, 0.4), float(0.35));
  const extA1 = applyHeightFog(extScene1, { mistDensity: 0.002 });
  extScene1.fogNode = extFog;
  const extB1 = applyHeightFog(extScene1, { mistDensity: 0.005 });
  assert.equal(extScene1.fogNode, extB1.fogNode);
  extB1.dispose();
  assert.equal(extScene1.fogNode, extFog, '先卸 B 必须恢复第三方外部 fogNode，不得回退到旧代 A');
  extA1.dispose();
  assert.equal(extScene1.fogNode, extFog, '再卸 A 必须继续保留第三方外部 fogNode');

  // 同上顺序反过来（先卸 A 再卸 B）同样最终保留外部节点
  const extScene2 = new THREE.Scene();
  const extA2 = applyHeightFog(extScene2, { mistDensity: 0.002 });
  extScene2.fogNode = extFog;
  const extB2 = applyHeightFog(extScene2, { mistDensity: 0.005 });
  extA2.dispose();
  assert.equal(extScene2.fogNode, extB2.fogNode);
  extB2.dispose();
  assert.equal(extScene2.fogNode, extFog, '先卸 A 再卸 B 仍必须保留第三方外部 fogNode');

  // 5. 动态更新 uniform、reset、apply 无残留与 meta
  cardB.apply(10, 0, { dusk: 0.9, phaseMode: 'hg', hgG: 0.5, flash: 0.8 });
  assert.equal(cardB.uniforms.uFogSunCol.value.w, 1);
  assert.equal(cardB.uniforms.uFogSunDir.value.w, 0.5);
  assert.equal(cardB.meta().dusk, 0.9);
  cardB.apply(11, 0, null);
  assert.equal(cardB.meta().dusk, 0.1, 'apply 不带覆盖时须恢复初值，不残留上一帧状态');
  assert.equal(cardB.uniforms.uFogSunCol.value.w, 0);
  cardB.dispose();
});

test('atmo.height-fog raster：WebGPURenderer 离屏浮点渲染与 three.js 解析解逐点对拍（含俯拍防溢出）及负对照', async (t) => {
  const ctx = await tryCreateWebGpuContext(3, 3);
  if (!ctx) {
    t.skip('当前环境无可用 WebGPU 适配器，跳过离屏 GPU 对拍');
    return;
  }
  const { renderer } = ctx;
  const scene = new THREE.Scene();
  const cam = new THREE.PerspectiveCamera(45, 1, 0.1, 2000);
  const baseRgb = [0.15, 0.25, 0.35];
  const mat = new THREE.MeshBasicNodeMaterial();
  mat.colorNode = vec3(baseRgb[0], baseRgb[1], baseRgb[2]);
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(400, 400), mat);
  scene.add(mesh);
  const rt = new THREE.RenderTarget(3, 3, { type: THREE.FloatType });

  const renderCenterRgb = async () => {
    renderer.setRenderTarget(rt);
    renderer.render(scene, cam);
    const px = await renderer.readRenderTargetPixelsAsync(rt, 0, 0, 3, 3);
    const center = (1 * 3 + 1) * 4;
    return [px[center], px[center + 1], px[center + 2]];
  };

  const aimAt = (camPos, wp) => {
    cam.position.set(camPos[0], camPos[1], camPos[2]);
    cam.lookAt(wp[0], wp[1], wp[2]);
    cam.updateMatrixWorld(true);
    mesh.position.set(wp[0], wp[1], wp[2]);
    mesh.lookAt(camPos[0], camPos[1], camPos[2]);
    mesh.updateMatrixWorld(true);
  };

  const assertCloseRgb = (actual, expected, tol, label) => {
    for (let ch = 0; ch < 3; ch++) {
      assert.ok(Number.isFinite(actual[ch]), `${label} 通道 ${ch} 出现非有限值: ${actual[ch]}`);
      assert.ok(
        Math.abs(actual[ch] - expected[ch]) <= tol,
        `${label} 通道 ${ch} 偏差过大: GPU=${actual[ch]} vs three.js=${expected[ch]} (tol=${tol})`,
      );
    }
  };

  try {
    const fogHandle = applyHeightFog(scene, {
      heightScale: 28,
      mistDensity: 0.0023,
      airDensity: 0.0006,
      floorY: -10,
      sunDir: [0.25, 0.35, -0.9027735],
      sunColor: [1.0, 0.66, 0.38],
      phaseMode: 'power',
      sunLit: 1.0,
      dusk: 0.0,
      gloom: 0.0,
      flash: 0.0,
    });

    // 1. 水平射线 dy = 0
    const horizCam = [0, 20, 0];
    const horizWp = [0, 20, -180];
    aimAt(horizCam, horizWp);
    const gpuHoriz = await renderCenterRgb();
    const refHoriz = evalThreeFog(baseRgb, horizWp, horizCam, fogHandle.getState());
    assertCloseRgb(gpuHoriz, refHoriz.color, 1e-4, '水平射线 dy=0');

    // 2. 低谷 vs 高空分层对照
    const lowCam = [0, 5, 0];
    const lowWp = [0, 5, -200];
    aimAt(lowCam, lowWp);
    const gpuLow = await renderCenterRgb();
    const refLow = evalThreeFog(baseRgb, lowWp, lowCam, fogHandle.getState());
    assertCloseRgb(gpuLow, refLow.color, 1e-4, '低谷水平射线');

    const highCam = [0, 140, 0];
    const highWp = [0, 140, -200];
    aimAt(highCam, highWp);
    const gpuHigh = await renderCenterRgb();
    const refHigh = evalThreeFog(baseRgb, highWp, highCam, fogHandle.getState());
    assertCloseRgb(gpuHigh, refHigh.color, 1e-4, '高空水平射线');

    const deltaLow = Math.hypot(gpuLow[0] - baseRgb[0], gpuLow[1] - baseRgb[1], gpuLow[2] - baseRgb[2]);
    const deltaHigh = Math.hypot(gpuHigh[0] - baseRgb[0], gpuHigh[1] - baseRgb[1], gpuHigh[2] - baseRgb[2]);
    assert.ok(deltaLow > deltaHigh * 2.0, `低谷雾效应应显著强于高空: low=${deltaLow}, high=${deltaHigh}`);

    // 3. 俯拍 f32 防溢出回归：heightScale=1，相机 [0, 105, 0] 俯拍 [0, 0, -100]（0 NaN，精确对齐 CPU 参考 factor ≈ 0.08623）
    fogHandle.setState({ heightScale: 1.0, mistDensity: 0.0023, airDensity: 0.0006, floorY: -10 });
    const steepCam = [0, 105, 0];
    const steepWp = [0, 0, -100];
    aimAt(steepCam, steepWp);
    const gpuSteep = await renderCenterRgb();
    const refSteep = evalThreeFog(baseRgb, steepWp, steepCam, fogHandle.getState());
    assert.ok(Math.abs(refSteep.factor - 0.08623015) < 1e-5);
    assertCloseRgb(gpuSteep, refSteep.color, 1e-4, '俯拍大高差 heightScale=1 防 f32 溢出');

    // 3b. 负高度极小 heightScale=0.1 / 0.01 与 mistDensity=0 零密度短路（0 NaN，GPU 对齐对数域 CPU 解）
    const negCam = [0, -20, 0];
    const negWp = [0, 0, -10];
    aimAt(negCam, negWp);
    for (const [label, patch] of [
      ['负高度 heightScale=0.1 双层', { heightScale: 0.1, floorY: -10, mistDensity: 0.0023, airDensity: 0.0006 }],
      ['负高度 heightScale=0.01 双层', { heightScale: 0.01, floorY: -10, mistDensity: 0.0023, airDensity: 0.0006 }],
      ['负高度 heightScale=0.1 零雾密度', { heightScale: 0.1, floorY: -10, mistDensity: 0, airDensity: 0.0006 }],
    ]) {
      fogHandle.setState(patch);
      const gpuNeg = await renderCenterRgb();
      const refNeg = evaluateHeightFog(baseRgb, negWp, negCam, fogHandle.getState());
      assertCloseRgb(gpuNeg, refNeg.color, 1e-4, label);
    }

    // 4. 动态更新 uniform 至 HG 相位 + 暮光 + 闪光 + 斜向大高差
    fogHandle.setState({ heightScale: 28, mistDensity: 0.0023, airDensity: 0.0006, phaseMode: 'hg', hgG: 0.65, dusk: 0.6, gloom: 0.3, flash: 0.4 });
    const slopeCam = [0, -25, 0];
    const slopeWp = [0, 120, -240];
    aimAt(slopeCam, slopeWp);
    const gpuHg = await renderCenterRgb();
    const refHg = evalThreeFog(baseRgb, slopeWp, slopeCam, fogHandle.getState());
    assertCloseRgb(gpuHg, refHg.color, 1e-4, '动态更新 HG 相位 + 斜向射线');

    // 5. 负对照：卸载 scene.fogNode 后渲染结果必须回退为裸基色
    fogHandle.dispose();
    aimAt(lowCam, lowWp);
    const gpuNoFog = await renderCenterRgb();
    assertCloseRgb(gpuNoFog, baseRgb, 1e-4, '负对照：卸载高度雾后应恢复原始基色');
    const negDiff = Math.hypot(gpuLow[0] - gpuNoFog[0], gpuLow[1] - gpuNoFog[1], gpuLow[2] - gpuNoFog[2]);
    assert.ok(negDiff > 0.1, `负对照有雾/无雾差异必须显著，实测=${negDiff}`);
  } finally {
    mesh.geometry.dispose();
    mat.dispose();
    rt.dispose();
    await ctx.dispose();
  }
});
