// 自适应快门子时刻运动模糊（P0-2）L2 必红负测与端到端回归测试
//   node --test tests/render/adaptive-shutter.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_STATIC_THRESHOLD_PX,
  chooseAdaptiveSampleCount,
  computeMaxPixelTravel,
  createAdaptiveShutterStats,
  detectAppearanceJump,
  planAdaptiveExposure,
  probeShutterTimes,
  projectWorldPointToScreen,
} from '../../engine/render/lib/adaptive-shutter.mjs';
import { bt709Yuv420ToRgb, captureGpuFrame } from '../../engine/render/lib/yuv.mjs';
import { openFilm, closeServer } from '../../engine/render/page.mjs';
import { browserOk } from '../ci/browser.mjs';

const FIX = 'tests/render/fixtures/adaptive-shutter';
const ID_VP = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
const baseSnapshot = (overrides = {}) => ({
  camera: { viewProj: ID_VP },
  objects: [{
    id: 'box-1',
    points: [[-0.2, -0.2, 0], [0.2, 0.2, 0]],
    materials: [{
      color: [0.3, 0.6, 0.9], opacity: 1, transparent: false,
      emissive: [0, 0, 0], emissiveIntensity: 0, roughness: 0.5, metalness: 0.1,
    }],
  }],
  lights: [{ id: 'sun', type: 'DirectionalLight', visible: true, intensity: 1, color: [1, 1, 1], position: [2, 3, 5] }],
  environment: { background: [0.06, 0.08, 0.11], fog: null },
  ...overrides,
});

const makeFakeGl = () => {
  const noop = () => {};
  return {
    RGBA8: 1, RGBA16F: 2, RGBA: 3, UNSIGNED_BYTE: 4, HALF_FLOAT: 5,
    VERTEX_SHADER: 6, FRAGMENT_SHADER: 7, COMPILE_STATUS: 8, LINK_STATUS: 9,
    FRAMEBUFFER: 10, COLOR_ATTACHMENT0: 11, TEXTURE_2D: 12, TEXTURE0: 13,
    TEXTURE_MIN_FILTER: 14, TEXTURE_MAG_FILTER: 15, TEXTURE_WRAP_S: 16, TEXTURE_WRAP_T: 17,
    NEAREST: 18, LINEAR: 19, CLAMP_TO_EDGE: 20, COLOR_BUFFER_BIT: 21,
    BLEND: 22, ONE: 23, ONE_MINUS_SRC_ALPHA: 24, CONSTANT_ALPHA: 25, ONE_MINUS_CONSTANT_ALPHA: 26,
    TRIANGLES: 27, UNPACK_FLIP_Y_WEBGL: 28, UNPACK_PREMULTIPLY_ALPHA_WEBGL: 29, PACK_ALIGNMENT: 30,
    getExtension: () => ({}), createShader: () => ({}), shaderSource: noop, compileShader: noop,
    getShaderParameter: () => true, createProgram: () => ({}), attachShader: noop, linkProgram: noop,
    getProgramParameter: () => true, deleteShader: noop, createVertexArray: () => ({}),
    createTexture: () => ({}), bindTexture: noop, texParameteri: noop, texImage2D: noop,
    createFramebuffer: () => ({}), bindFramebuffer: noop, framebufferTexture2D: noop,
    deleteFramebuffer: noop, deleteTexture: noop, getUniformLocation: () => ({}),
    viewport: noop, disable: noop, enable: noop, clearColor: noop, clear: noop,
    useProgram: noop, bindVertexArray: noop, uniform1i: noop, uniform1f: noop, uniform2f: noop, uniform4f: noop,
    activeTexture: noop, pixelStorei: noop, blendFunc: noop, blendColor: noop, drawArrays: noop,
    readPixels: (_x, _y, _w, _h, _f, _t, buf) => { buf.fill(128); },
  };
};

// ───────────────────────── 纯 Node 单元测试 ─────────────────────────

test('必红负测 A（单测）：静止镜头在 shutter>0, samples=8 时短路为 1 时刻', async () => {
  const plan = await planAdaptiveExposure({
    t: 0.5, samples: 8, shutter: 0.5, fps: 24, dur: 4, w: 640, h: 360,
    probe: () => baseSnapshot(),
  });
  assert.equal(plan.actualSamples, 1, '静止镜头应短路为 1 时刻');
  assert.equal(plan.times.length, 1);
  assert.equal(plan.times[0], 0.5);
  assert.equal(plan.reason, 'static-shortcut');
  assert.ok(plan.maxTravelPx <= DEFAULT_STATIC_THRESHOLD_PX);
  assert.equal(plan.appearanceJump, false);
});

test('必红负测 B（单测）：缓动按像素位移自适应缩减（1 < actual < samples），高速自动拉满 samples', async () => {
  // 缓动：快门 0.5/24s 内沿 X 轴移动 3.5 px（1000px 宽下 NDC Δx = 0.007）
  const slow = await planAdaptiveExposure({
    t: 0, samples: 8, shutter: 0.5, fps: 24, dur: 4, w: 1000, h: 500,
    probe: pt => {
      const dx = (pt / (0.5 / 24)) * 0.007;
      return baseSnapshot({ objects: [{ ...baseSnapshot().objects[0], points: [[-0.2 + dx, 0, 0], [0.2 + dx, 0, 0]] }] });
    },
  });
  assert.ok(slow.actualSamples > 1 && slow.actualSamples < 8, `缓动应自适应缩减，收到 ${slow.actualSamples}`);
  assert.equal(slow.reason, 'adaptive-reduced');
  assert.ok(slow.maxTravelPx > 3 && slow.maxTravelPx < 4);

  // 高速：快门内移动 40 px → 拉满 8 时刻
  const fast = await planAdaptiveExposure({
    t: 0, samples: 8, shutter: 0.5, fps: 24, dur: 4, w: 1000, h: 500,
    probe: pt => {
      const dx = (pt / (0.5 / 24)) * 0.08;
      return baseSnapshot({ objects: [{ ...baseSnapshot().objects[0], points: [[-0.2 + dx, 0, 0], [0.2 + dx, 0, 0]] }] });
    },
  });
  assert.equal(fast.actualSamples, 8);
  assert.equal(fast.reason, 'fast-motion-full');
});

test('必红负测 C（单测）：几何静止但材质/alpha/自发光/灯光/环境/UV/着色器时间跳变强制保满 samples', async () => {
  const cases = [
    ['color 跳变', pt => baseSnapshot({ objects: [{ ...baseSnapshot().objects[0], materials: [{ ...baseSnapshot().objects[0].materials[0], color: [pt * 20, 0.5, 0.5] }] }] })],
    ['opacity/alpha 跳变', pt => baseSnapshot({ objects: [{ ...baseSnapshot().objects[0], materials: [{ ...baseSnapshot().objects[0].materials[0], opacity: 1 - pt * 10 }] }] })],
    ['emissiveIntensity 跳变', pt => baseSnapshot({ objects: [{ ...baseSnapshot().objects[0], materials: [{ ...baseSnapshot().objects[0].materials[0], emissiveIntensity: pt > 0.005 ? 2 : 0 }] }] })],
    ['roughness/metalness 跳变', pt => baseSnapshot({ objects: [{ ...baseSnapshot().objects[0], materials: [{ ...baseSnapshot().objects[0].materials[0], roughness: 0.2 + pt * 10 }] }] })],
    ['灯光强度/颜色跳变', pt => baseSnapshot({ lights: [{ id: 'sun', type: 'DirectionalLight', visible: true, intensity: pt > 0 ? 3 : 1, color: [1, 1, 1], position: [2, 3, 5] }] })],
    ['环境/背景跳变', pt => baseSnapshot({ environment: { background: [pt * 10, 0.1, 0.1], fog: null } })],
    ['UV 滚动跳变', pt => baseSnapshot({ objects: [{ ...baseSnapshot().objects[0], materials: [{ ...baseSnapshot().objects[0].materials[0], map: { uuid: 'tex-1', offset: [pt * 10, 0], repeat: [1, 1], rotation: 0 } }] }] })],
    ['时间驱动 ShaderMaterial (uTime)', () => baseSnapshot({ objects: [{ ...baseSnapshot().objects[0], materials: [{ isShaderMaterial: true, uniforms: { uTime: { value: 0 } } }] }] })],
    ['程序纹理 / onBeforeCompile', () => baseSnapshot({ objects: [{ ...baseSnapshot().objects[0], materials: [{ procedural: true }] }] })],
    ['未知动态回调 / opaqueDynamic', () => ({ opaqueDynamic: true })],
  ];
  for (const [label, probe] of cases) {
    const plan = await planAdaptiveExposure({ t: 0, samples: 8, shutter: 0.5, fps: 24, dur: 4, w: 640, h: 360, probe });
    assert.equal(plan.actualSamples, 8, `${label} 必须强制保满 8 时刻，绝不误短路（reason=${plan.reason}）`);
    assert.equal(plan.appearanceJump, true, `${label} 应标记 appearanceJump=true`);
    assert.equal(plan.guarded, true, `${label} 应标记 guarded=true`);
  }
});

test('fail-closed 边界条件：缺探针、探针抛错、NaN/0 除/相机背面与空场景安全处理', async () => {
  // 无探针 / 探针抛错 → 保满
  const noProbe = await planAdaptiveExposure({ t: 0, samples: 6, shutter: 0.5, fps: 24, dur: 2, w: 320, h: 180, probe: null });
  assert.equal(noProbe.actualSamples, 6);
  assert.equal(noProbe.guarded, true);

  const errProbe = await planAdaptiveExposure({ t: 0, samples: 6, shutter: 0.5, fps: 24, dur: 2, w: 320, h: 180, probe: () => { throw new Error('boom'); } });
  assert.equal(errProbe.actualSamples, 6);
  assert.equal(errProbe.reason, 'fail-closed:probe-error');

  // 相机背面 cw<=0 / NaN / w=0 不产生 NaN 或除零异常
  const behind = projectWorldPointToScreen([0, 0, 1], [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, -1, 0, 0, 0, 0], 640, 360);
  assert.equal(behind.behind, true);
  assert.equal(computeMaxPixelTravel([baseSnapshot(), baseSnapshot()], 0, 360), Infinity);
  assert.equal(chooseAdaptiveSampleCount({ samples: 8, maxTravelPx: NaN, appearance: { jumped: false, guarded: false } }).count, 8);
  assert.deepEqual(probeShutterTimes(1, 0.5, 24, 1.005).map(v => +(v.toFixed(6))), [1, 1.004999, 1.004999]);

  // 空场景（0 对象，静态环境）安全短路
  const empty = await planAdaptiveExposure({ t: 0, samples: 8, shutter: 0.5, fps: 24, dur: 2, w: 320, h: 180, probe: () => baseSnapshot({ objects: [] }) });
  assert.equal(empty.actualSamples, 1);

  // detectAppearanceJump 对不足 2 个探针 fail-closed
  assert.equal(detectAppearanceJump([baseSnapshot()]).guarded, true);

  // 统计聚合器
  const stats = createAdaptiveShutterStats();
  stats.record({ requestedSamples: 8, actualSamples: 1, reason: 'static-shortcut', guarded: false });
  stats.record({ requestedSamples: 8, actualSamples: 3, reason: 'adaptive-reduced', guarded: false });
  stats.record({ requestedSamples: 8, actualSamples: 8, reason: 'light-change', appearanceJump: true, guarded: true });
  assert.deepEqual(stats.summary(), {
    frames: 3, requestedSubframes: 24, actualSubframes: 12,
    staticShortcuts: 1, adaptiveReduced: 1, fullSamples: 1, guardedFull: 1, savedSubframes: 12,
  });
});

test('必红负测 D（Codex #1）：静止父网格的 InstancedMesh 实例位移或不可确证实例必须保满 samples（绝不误判 static-shortcut）', async () => {
  const makeInstancedScene = (tx, count = 2, includeMatrix = true) => {
    const im = new Float32Array([
      1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, -0.3, 0, 0, 1,
      1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, tx, 0, 0, 1,
    ]);
    const inst = {
      uuid: 'inst-1',
      isMesh: true,
      isInstancedMesh: true,
      visible: true,
      count,
      matrixWorld: { elements: ID_VP },
      geometry: { boundingBox: { min: { x: -0.05, y: -0.05, z: -0.05 }, max: { x: 0.05, y: 0.05, z: 0.05 } } },
      instanceMatrix: includeMatrix ? { array: im, count } : null,
      material: { color: [0.3, 0.6, 0.9], roughness: 0.5, metalness: 0.1 },
    };
    return {
      scene: { children: [inst], traverse(fn) { fn(this); fn(inst); } },
      camera: { viewProj: ID_VP },
    };
  };

  // 静止父网格下实例 1 在快门内移动 40px（1000px 宽下 NDC Δx = 0.08）→ 保满 8 时刻
  const moving = await planAdaptiveExposure({
    t: 0, samples: 8, shutter: 0.5, fps: 24, dur: 2, w: 1000, h: 500,
    probe: pt => makeInstancedScene((pt / (0.5 / 24)) * 0.08),
  });
  assert.equal(moving.actualSamples, 8, `InstancedMesh 实例高速位移必须保满 8 时刻（reason=${moving.reason}）`);
  assert.notEqual(moving.reason, 'static-shortcut');
  assert.ok(moving.maxTravelPx > 35);

  // 不可确证实例（实例数超限或缺失 instanceMatrix）→ 保守 fail-closed 保满
  const tooMany = await planAdaptiveExposure({
    t: 0, samples: 8, shutter: 0.5, fps: 24, dur: 2, w: 1000, h: 500,
    probe: () => makeInstancedScene(0, 128, true),
  });
  assert.equal(tooMany.actualSamples, 8);
  assert.equal(tooMany.guarded, true);
  assert.equal(tooMany.reason, 'fail-closed:instanced-mesh');

  const noMatrix = await planAdaptiveExposure({
    t: 0, samples: 8, shutter: 0.5, fps: 24, dur: 2, w: 1000, h: 500,
    probe: () => makeInstancedScene(0, 2, false),
  });
  assert.equal(noMatrix.actualSamples, 8);
  assert.equal(noMatrix.guarded, true);

  // 全部实例确证静止时仍可安全短路
  const stillInst = await planAdaptiveExposure({
    t: 0, samples: 8, shutter: 0.5, fps: 24, dur: 2, w: 1000, h: 500,
    probe: () => makeInstancedScene(0.2),
  });
  assert.equal(stillInst.actualSamples, 1);
  assert.equal(stillInst.reason, 'static-shortcut');
});

test('必红负测 E（Codex #2）：MeshPhongMaterial.shininess / specular 及物理扩展高光透射属性跳变保满 samples', async () => {
  const cases = [
    ['MeshPhongMaterial.shininess', pt => baseSnapshot({ objects: [{ ...baseSnapshot().objects[0], materials: [{ type: 'MeshPhongMaterial', color: [0.2, 0.4, 0.6], specular: [0.1, 0.1, 0.1], shininess: pt > 0 ? 120 : 10 }] }] })],
    ['MeshPhongMaterial.specular', pt => baseSnapshot({ objects: [{ ...baseSnapshot().objects[0], materials: [{ type: 'MeshPhongMaterial', color: [0.2, 0.4, 0.6], specular: pt > 0 ? [1, 0.9, 0.2] : [0.05, 0.05, 0.05], shininess: 30 }] }] })],
    ['specularIntensity 跳变', pt => baseSnapshot({ objects: [{ ...baseSnapshot().objects[0], materials: [{ ...baseSnapshot().objects[0].materials[0], specularIntensity: pt > 0 ? 1 : 0 }] }] })],
    ['clearcoat / transmission 跳变', pt => baseSnapshot({ objects: [{ ...baseSnapshot().objects[0], materials: [{ ...baseSnapshot().objects[0].materials[0], clearcoat: pt > 0 ? 1 : 0, transmission: pt > 0 ? 0.5 : 0 }] }] })],
  ];
  for (const [label, probe] of cases) {
    const plan = await planAdaptiveExposure({ t: 0, samples: 8, shutter: 0.5, fps: 24, dur: 2, w: 640, h: 360, probe });
    assert.equal(plan.actualSamples, 8, `${label} 跳变必须保满 8 时刻（reason=${plan.reason}）`);
    assert.equal(plan.appearanceJump, true);
    assert.equal(plan.guarded, true);
  }
});

test('必红负测 F（Codex #3）：Structured Probe 跨调用复用且原地修改 camera.viewProj 与 environment 不污染已有快照', async () => {
  const sharedVp = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  const camPlan = await planAdaptiveExposure({
    t: 0, samples: 8, shutter: 0.5, fps: 24, dur: 2, w: 1000, h: 500,
    probe: pt => {
      sharedVp[12] = (pt / (0.5 / 24)) * 0.08; // 原地修改同一个 viewProj 数组（40px 位移）
      return {
        camera: { viewProj: sharedVp },
        objects: [{ id: 'static-box', points: [[-0.2, -0.2, 0], [0.2, 0.2, 0]], materials: [{ color: [0.5, 0.5, 0.5] }] }],
        lights: [],
        environment: null,
      };
    },
  });
  assert.equal(camPlan.actualSamples, 8, `复用可变 camera.viewProj 产生大位移绝不能误判 static-shortcut（reason=${camPlan.reason}）`);
  assert.equal(camPlan.reason, 'fast-motion-full');
  assert.ok(camPlan.maxTravelPx > 35);

  const sharedEnv = { background: [0.1, 0.1, 0.1], fog: { type: 'linear', color: [0, 0, 0], near: 1, far: 10 } };
  const envPlan = await planAdaptiveExposure({
    t: 0, samples: 8, shutter: 0.5, fps: 24, dur: 2, w: 640, h: 360,
    probe: pt => {
      sharedEnv.background[0] = 0.1 + pt * 20;
      sharedEnv.fog.near = 1 + pt * 50;
      return {
        camera: { viewProj: ID_VP },
        objects: [{ id: 'static-box', points: [[-0.2, -0.2, 0], [0.2, 0.2, 0]], materials: [{ color: [0.5, 0.5, 0.5] }] }],
        lights: [],
        environment: sharedEnv,
      };
    },
  });
  assert.equal(envPlan.actualSamples, 8, `复用可变 environment 对象变化绝不能误判 static-shortcut（reason=${envPlan.reason}）`);
  assert.equal(envPlan.appearanceJump, true);
  assert.equal(envPlan.guarded, true);
  assert.equal(envPlan.reason, 'environment-change');
});

test('必红负测 G（Node 隔离验证 · L1 R1 P2）：陈旧 state.adaptivePlan 在 first 抛错或 adaptive:false / 参数变更时绝不被 remaining 误消费', async () => {
  const prevWindow = globalThis.window;
  const prevDoc = globalThis.document;
  const prevStyle = globalThis.getComputedStyle;
  let capturedFn = null;
  let renderCalls = 0;
  let shouldThrowRender = false;
  const noop = () => {};
  const fakeGl = makeFakeGl();

  globalThis.window = {
    __BEIMING_FAULTS: [],
    __BEIMING_SHUTTER_PROBE__: () => ({
      scene: {
        children: [{ isMesh: true, visible: true, uuid: 'b1', matrixWorld: { elements: ID_VP }, geometry: { boundingBox: { min: { x: -0.1, y: -0.1, z: 0 }, max: { x: 0.1, y: 0.1, z: 0 } } }, material: { color: [0.5, 0.5, 0.5] } }],
        traverse() {},
      },
      camera: { projectionMatrix: { elements: ID_VP }, matrixWorldInverse: { elements: ID_VP } },
    }),
    render: async () => {
      renderCalls++;
      if (shouldThrowRender) throw new Error('first-subframe-boom');
    },
  };
  globalThis.document = {
    body: {},
    documentElement: {},
    createElement: () => ({ width: 0, height: 0, getContext: () => fakeGl }),
    querySelectorAll: () => [],
  };
  globalThis.getComputedStyle = () => ({ backgroundColor: 'rgb(0,0,0)' });
  try {
    const film = {
      failed: null,
      check: noop,
      page: { evaluate: async (fn, arg) => { capturedFn = fn; return fn(arg); } },
    };

    // 1) first 阶段规划后、子帧 0 渲染抛错 → state.adaptivePlan 必须被清空为 null
    shouldThrowRender = true;
    await assert.rejects(
      () => captureGpuFrame(film, 0.25, { w: 16, h: 16, samples: 8, shutter: 0.5, fps: 24, dur: 2, afterFirstSample: async () => {} }),
      /first-subframe-boom/,
    );
    assert.equal(globalThis.window.__BEIMING_GPU_CAPTURE.adaptivePlan, null, 'first 异常路径必须清空 state.adaptivePlan');

    // 2) first 正常规划并残留 static-shortcut plan，随后以 adaptive:false 进入 remaining → 绝不消费残留 plan，必须跑满 7 个剩余子帧并清零
    shouldThrowRender = false;
    await capturedFn({ times: [0, 0.01, 0.02, 0.03, 0.04, 0.05, 0.06, 0.07], format: 'yuv420', w: 16, h: 16, adaptive: true, shutter: 0.5, fps: 24, dur: 2, phase: 'first' });
    assert.ok(globalThis.window.__BEIMING_GPU_CAPTURE.adaptivePlan, 'first 成功后应暂存 plan');
    renderCalls = 0;
    const resNoAdap = await capturedFn({ times: [0, 0.01, 0.02, 0.03, 0.04, 0.05, 0.06, 0.07], format: 'yuv420', w: 16, h: 16, adaptive: false, shutter: 0.5, fps: 24, dur: 2, phase: 'remaining' });
    assert.equal(renderCalls, 7, 'adaptive:false 进入 remaining 不得消费陈旧 static-shortcut plan');
    assert.equal(resNoAdap.shutterStats, null);
    assert.equal(globalThis.window.__BEIMING_GPU_CAPTURE.adaptivePlan, null);

    // 3) first 残留 plan 绑定 (t0=0, dt, samples=8, shutter=0.5)，参数 t0 / shutter / samples 任一变更进入 remaining → 回退常规时刻表并清零
    for (const mutated of [
      { times: [0.5, 0.51, 0.52, 0.53, 0.54, 0.55, 0.56, 0.57], shutter: 0.5, fps: 24 },
      { times: [0, 0.01, 0.02, 0.03, 0.04, 0.05, 0.06, 0.07], shutter: 0.25, fps: 24 },
      { times: [0, 0.01, 0.02, 0.03], shutter: 0.5, fps: 24 },
    ]) {
      await capturedFn({ times: [0, 0.01, 0.02, 0.03, 0.04, 0.05, 0.06, 0.07], format: 'yuv420', w: 16, h: 16, adaptive: true, shutter: 0.5, fps: 24, dur: 2, phase: 'first' });
      renderCalls = 0;
      const resMismatch = await capturedFn({ ...mutated, format: 'yuv420', w: 16, h: 16, adaptive: true, dur: 2, phase: 'remaining' });
      assert.equal(renderCalls, mutated.times.length - 1, '参数指纹不匹配时应回退常规时刻表');
      assert.equal(resMismatch.shutterStats, null);
      assert.equal(globalThis.window.__BEIMING_GPU_CAPTURE.adaptivePlan, null);
    }
  } finally {
    globalThis.window = prevWindow;
    globalThis.document = prevDoc;
    globalThis.getComputedStyle = prevStyle;
  }
});

// ───────────────────────── 双端 fail-closed 回归（Three.js 形态场景，规划器与 yuv 页内路径同测）─────────────────────────

const runYuvShutter = async probe => {
  const prev = { window: globalThis.window, document: globalThis.document, style: globalThis.getComputedStyle };
  const noop = () => {};
  let stats = null;
  globalThis.window = { __BEIMING_FAULTS: [], __BEIMING_SHUTTER_PROBE__: probe, render: async () => {} };
  globalThis.document = { body: {}, documentElement: {}, createElement: () => ({ width: 0, height: 0, getContext: () => makeFakeGl() }), querySelectorAll: () => [] };
  globalThis.getComputedStyle = () => ({ backgroundColor: 'rgb(0,0,0)' });
  try {
    const film = { failed: null, check: noop, page: { evaluate: async (fn, arg) => fn(arg) } };
    await captureGpuFrame(film, 0, { w: 16, h: 16, samples: 8, shutter: 0.5, fps: 24, dur: 2, onShutterStats: s => { stats = s; } });
  } finally {
    globalThis.window = prev.window; globalThis.document = prev.document; globalThis.getComputedStyle = prev.style;
  }
  return stats;
};
const threeMesh = (over = {}) => ({
  isMesh: true, visible: true, uuid: 'm1', matrixWorld: { elements: ID_VP },
  geometry: { boundingBox: { min: { x: -0.1, y: -0.1, z: 0 }, max: { x: 0.1, y: 0.1, z: 0 } } },
  material: { color: [0.5, 0.5, 0.5] }, ...over,
});
const threeScene = ({ mesh = threeMesh(), lights = [], background, environment, proj = ID_VP } = {}) => {
  const kids = [mesh, ...lights].filter(Boolean);
  return {
    scene: { children: kids, background, environment, traverse() {} },
    camera: { projectionMatrix: { elements: proj }, matrixWorldInverse: { elements: ID_VP } },
  };
};
const rectLight = (pt, { rot = 0, width = 2, height = 2 } = {}) => {
  const c = Math.cos(rot), s = Math.sin(rot);
  return { isLight: true, isRectAreaLight: true, type: 'RectAreaLight', uuid: 'rect', width, height, intensity: 1, color: [1, 1, 1], matrixWorld: { elements: [c, s, 0, 0, -s, c, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1] } };
};
const videoTex = () => ({ isTexture: true, isVideoTexture: true, uuid: 'vid', version: 0 });
const canvasTex = () => ({ isTexture: true, isCanvasTexture: true, uuid: 'cnv', version: 0 });

test('双端 fail-closed：静止 Three 场景仍可 static-shortcut（对照）', async () => {
  const probe = () => threeScene();
  const plan = await planAdaptiveExposure({ t: 0, samples: 8, shutter: 0.5, fps: 24, dur: 2, w: 16, h: 16, probe });
  assert.equal(plan.reason, 'static-shortcut');
  assert.equal((await runYuvShutter(probe)).reason, 'static-shortcut');
});

test('双端 fail-closed：几何 buffer 原地修改 / version / drawRange / index 变化（含过时 boundingBox）必须保满 samples', async () => {
  const mk = () => {
    const pos = { version: 0, count: 3, itemSize: 3, array: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]) };
    const index = { version: 0, count: 3, itemSize: 1, array: new Uint16Array([0, 1, 2]) };
    const geometry = { attributes: { position: pos }, index, drawRange: { start: 0, count: Infinity }, boundingBox: { min: { x: -0.1, y: -0.1, z: 0 }, max: { x: 0.1, y: 0.1, z: 0 } } };
    return { pos, index, geometry };
  };
  const cases = [
    ['position 原地改写且 version 不变', (pt, g) => { g.pos.array[3] = pt > 0 ? 9 : 1; }],
    ['position version 递增', (pt, g) => { g.pos.version = pt > 0 ? 1 : 0; }],
    ['drawRange.count 变化', (pt, g) => { g.geometry.drawRange.count = pt > 0 ? 2 : Infinity; }],
    ['index 内容变化', (pt, g) => { g.index.array[1] = pt > 0 ? 2 : 1; }],
    ['attribute needsUpdate 脏标', (pt, g) => { g.pos.needsUpdate = true; }],
  ];
  for (const [label, mutate] of cases) {
    const g = mk();
    const probe = pt => { mutate(pt, g); return threeScene({ mesh: threeMesh({ geometry: g.geometry }) }); };
    const plan = await planAdaptiveExposure({ t: 0, samples: 8, shutter: 0.5, fps: 24, dur: 2, w: 16, h: 16, probe });
    assert.equal(plan.actualSamples, 8, `${label}（规划器 reason=${plan.reason}）`);
    const g2 = mk();
    const st = await runYuvShutter(pt => { mutate(pt, g2); return threeScene({ mesh: threeMesh({ geometry: g2.geometry }) }); });
    assert.equal(st.actualSamples, 8, `${label}（yuv reason=${st.reason}）`);
  }
});

test('双端 fail-closed：ShaderMaterial uniform 与 scene.background/environment 动态纹理必须保满 samples', async () => {
  const shader = value => threeMesh({ material: { isShaderMaterial: true, uniforms: { uMap: { value } } } });
  const cases = [
    ['uniform VideoTexture', () => threeScene({ mesh: shader(videoTex()) })],
    ['uniform CanvasTexture', () => threeScene({ mesh: shader(canvasTex()) })],
    ['uniform needsUpdate 纹理', () => threeScene({ mesh: shader({ isTexture: true, needsUpdate: true, uuid: 't' }) })],
    ['background VideoTexture', () => threeScene({ background: videoTex() })],
    ['environment CanvasTexture', () => threeScene({ environment: canvasTex() })],
  ];
  for (const [label, probe] of cases) {
    const plan = await planAdaptiveExposure({ t: 0, samples: 8, shutter: 0.5, fps: 24, dur: 2, w: 16, h: 16, probe });
    assert.equal(plan.actualSamples, 8, `${label}（规划器 reason=${plan.reason}）`);
    const st = await runYuvShutter(probe);
    assert.equal(st.actualSamples, 8, `${label}（yuv reason=${st.reason}）`);
  }
  // 嵌套数组中的动态纹理（规划器端可解析）
  const nested = await planAdaptiveExposure({ t: 0, samples: 8, shutter: 0.5, fps: 24, dur: 2, w: 16, h: 16, probe: () => threeScene({ mesh: shader([videoTex()]) }) });
  assert.equal(nested.actualSamples, 8);
  assert.equal(nested.reasons ?? nested.appearanceReasons.includes('dynamic-texture:shader-uniform'), true);
});

test('双端 fail-closed：空场景下相机在纹理 background / environment 前移动必须保满 samples', async () => {
  const still = { isTexture: true, uuid: 'sky', version: 1 };
  for (const slot of ['background', 'environment']) {
    const probe = pt => threeScene({ mesh: null, [slot]: still, proj: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, pt * 10, 0, 0, 1] });
    const plan = await planAdaptiveExposure({ t: 0, samples: 8, shutter: 0.5, fps: 24, dur: 2, w: 16, h: 16, probe });
    assert.equal(plan.actualSamples, 8, `${slot}（规划器 reason=${plan.reason}）`);
    assert.notEqual(plan.reason, 'static-shortcut');
    const st = await runYuvShutter(probe);
    assert.equal(st.actualSamples, 8, `${slot}（yuv reason=${st.reason}）`);
  }
  // 对照：相机不动时纹理背景仍可 static-shortcut
  const calm = () => threeScene({ mesh: null, background: still });
  assert.equal((await planAdaptiveExposure({ t: 0, samples: 8, shutter: 0.5, fps: 24, dur: 2, w: 16, h: 16, probe: calm })).reason, 'static-shortcut');
});

test('双端 fail-closed：自定义 material.onBeforeRender 必须保满 samples', async () => {
  const probe = () => threeScene({ mesh: threeMesh({ material: { color: [0.5, 0.5, 0.5], onBeforeRender() { this.hits = (this.hits ?? 0) + 1; } } }) });
  const plan = await planAdaptiveExposure({ t: 0, samples: 8, shutter: 0.5, fps: 24, dur: 2, w: 16, h: 16, probe });
  assert.equal(plan.actualSamples, 8, plan.reason);
  assert.equal((await runYuvShutter(probe)).actualSamples, 8);
  const empty = () => threeScene({ mesh: threeMesh({ material: { color: [0.5, 0.5, 0.5], onBeforeRender() {} } }) });
  assert.equal((await planAdaptiveExposure({ t: 0, samples: 8, shutter: 0.5, fps: 24, dur: 2, w: 16, h: 16, probe: empty })).reason, 'static-shortcut');
});

test('双端 fail-closed：RectAreaLight 朝向与 width/height 变化必须保满 samples', async () => {
  const cases = [
    ['旋转朝向', pt => rectLight(pt, { rot: pt > 0 ? 0.8 : 0 })],
    ['width', pt => rectLight(pt, { width: pt > 0 ? 4 : 2 })],
    ['height', pt => rectLight(pt, { height: pt > 0 ? 4 : 2 })],
  ];
  for (const [label, mk] of cases) {
    const probe = pt => threeScene({ lights: [mk(pt)] });
    const plan = await planAdaptiveExposure({ t: 0, samples: 8, shutter: 0.5, fps: 24, dur: 2, w: 16, h: 16, probe });
    assert.equal(plan.actualSamples, 8, `${label}（规划器 reason=${plan.reason}）`);
    const st = await runYuvShutter(probe);
    assert.equal(st.actualSamples, 8, `${label}（yuv reason=${st.reason}）`);
  }
  const still = () => threeScene({ lights: [rectLight(0)] });
  assert.equal((await planAdaptiveExposure({ t: 0, samples: 8, shutter: 0.5, fps: 24, dur: 2, w: 16, h: 16, probe: still })).reason, 'static-shortcut');
});

// ───────────────────────── 真浏览器 WebGL2 + Three.js 端到端负测 ─────────────────────────

const browserSkip = !browserOk && '缺少 headless-shell，跳过真浏览器测试';

async function captureMode(mode, { t = 0.25, w = 160, h = 96, samples = 8, shutter = 0.5, adaptiveShutter = true, afterFirstSample = null } = {}) {
  const film = await openFilm(FIX, { w, h, query: `mode=${mode}&dur=2&fps=24`, gpu: 'software-ok', angle: process.env.BEIMING_ANGLE || 'swiftshader', handleSignals: false });
  try {
    await film.page.evaluate(() => { window.__RENDER_CALLS__ = 0; });
    let stats = null;
    const buf = await captureGpuFrame(film, t, {
      w, h, format: 'yuv420', samples, shutter, fps: 24, dur: 2,
      adaptiveShutter, onShutterStats: s => { stats = s; }, afterFirstSample,
    });
    const renderCalls = await film.page.evaluate(() => window.__RENDER_CALLS__);
    return { buf, rgb: bt709Yuv420ToRgb(buf, w, h), renderCalls, stats };
  } finally {
    await film.close();
  }
}

function maxRgbDiff(a, b) {
  assert.equal(a.length, b.length);
  let m = 0;
  for (let i = 0; i < a.length; i++) { const d = Math.abs(a[i] - b[i]); if (d > m) m = d; }
  return m;
}

test('真浏览器 L2 必红负测 A/B/C：静止短路 1 次、缓动缩减、外观跳变强制保满且像素一致', { skip: browserSkip, timeout: 120000 }, async t => {
  t.after(closeServer);

  // 负测 A：静止镜头短路为 1 次 render，且与固定 8 次满采样像素等价
  const staticFull = await captureMode('static', { samples: 8, adaptiveShutter: false });
  const staticAdap = await captureMode('static', { samples: 8, adaptiveShutter: true });
  assert.equal(staticFull.renderCalls, 8, '基线固定满采样应跑 8 次');
  assert.equal(staticAdap.renderCalls, 1, '自适应快门静止镜头必须短路为 1 次 render');
  assert.equal(staticAdap.stats.reason, 'static-shortcut');
  assert.ok(maxRgbDiff(staticAdap.rgb, staticFull.rgb) <= 1, '静止镜头 1 时刻短路输出应与 8 时刻满采样像素等价');

  // 两阶段 QA（afterFirstSample）静止镜头同样只跑 1 次 render
  let qaHookCalls = 0;
  const staticQa = await captureMode('static', { samples: 8, adaptiveShutter: true, afterFirstSample: async () => { qaHookCalls++; } });
  assert.equal(staticQa.renderCalls, 1);
  assert.equal(qaHookCalls, 1);

  // 负测 B：缓动按像素位移缩减，快动拉满 8 次
  const slow = await captureMode('slow', { samples: 8, adaptiveShutter: true });
  assert.ok(slow.renderCalls > 1 && slow.renderCalls < 8, `缓动应缩减至 (1, 8)，实际 ${slow.renderCalls}`);
  assert.equal(slow.stats.reason, 'adaptive-reduced');
  const fast = await captureMode('fast', { samples: 8, adaptiveShutter: true });
  assert.equal(fast.renderCalls, 8, '高速运动应自动拉满 8 次');
  assert.equal(fast.stats.reason, 'fast-motion-full');

  // 负测 C：几何静止但颜色/alpha、自发光、灯光、UV、Shader uTime、无探针(opaque)、Phong specular/shininess 全部保满 8 次，绝不误短路
  for (const mode of ['color-jump', 'emissive-jump', 'light-jump', 'uv-jump', 'shader-time', 'phong-jump', 'opaque']) {
    const adap = await captureMode(mode, { samples: 8, adaptiveShutter: true });
    const full = await captureMode(mode, { samples: 8, adaptiveShutter: false });
    assert.equal(adap.renderCalls, 8, `${mode} 必须强制保满 8 次，绝不误短路（actual=${adap.renderCalls}, reason=${adap.stats?.reason}）`);
    assert.equal(maxRgbDiff(adap.rgb, full.rgb), 0, `${mode} 自适应保满输出应与固定满采样逐像素一致`);
    if (mode !== 'opaque') {
      const single = await captureMode(mode, { samples: 1, adaptiveShutter: false });
      assert.ok(maxRgbDiff(adap.rgb, single.rgb) > 5, `${mode} 时间混合像素必须真实反映快门内外观变化`);
    }
  }

  // 负测 D（真浏览器 · Codex #1）：静止父网格下的 InstancedMesh 实例位移必须保满 8 次，不触发 static-shortcut
  const instAdap = await captureMode('instanced-move', { samples: 8, adaptiveShutter: true });
  const instFull = await captureMode('instanced-move', { samples: 8, adaptiveShutter: false });
  const instSingle = await captureMode('instanced-move', { samples: 1, adaptiveShutter: false });
  assert.equal(instAdap.renderCalls, 8, `InstancedMesh 实例位移必须保满 8 次（actual=${instAdap.renderCalls}, reason=${instAdap.stats?.reason}）`);
  assert.notEqual(instAdap.stats?.reason, 'static-shortcut');
  assert.equal(maxRgbDiff(instAdap.rgb, instFull.rgb), 0);
  assert.ok(maxRgbDiff(instAdap.rgb, instSingle.rgb) > 5, 'InstancedMesh 位移应产生真实运动模糊差异');

  // 负测 G（真浏览器 · L1 R1 P2）：first 异常抛错或 afterFirstSample 中断后的 state.adaptivePlan 隔离
  const film = await openFilm(FIX, { w: 160, h: 96, query: 'mode=static&dur=2&fps=24', gpu: 'software-ok', angle: process.env.BEIMING_ANGLE || 'swiftshader', handleSignals: false });
  try {
    await film.page.evaluate(() => {
      const orig = window.render;
      window.__ORIG_RENDER__ = orig;
      window.__THROW_NEXT__ = true;
      window.render = t => {
        if (window.__THROW_NEXT__) { window.__THROW_NEXT__ = false; throw new Error('boom-first-subframe'); }
        return orig(t);
      };
    });
    await assert.rejects(
      () => captureGpuFrame(film, 0.25, { w: 160, h: 96, format: 'yuv420', samples: 8, shutter: 0.5, fps: 24, dur: 2, afterFirstSample: async () => {} }),
      /boom-first-subframe/,
    );
    const leakedPlan = await film.page.evaluate(() => window.__BEIMING_GPU_CAPTURE?.adaptivePlan ?? null);
    assert.equal(leakedPlan, null, '真浏览器 first 子帧 0 抛错后不得残留 state.adaptivePlan');

    // 若 afterFirstSample 抛错使 static-shortcut plan 暂留在 state，随后以 adaptiveShutter:false（或变更 t）重跑，绝不误消费旧 plan
    await assert.rejects(
      () => captureGpuFrame(film, 0.25, {
        w: 160, h: 96, format: 'yuv420', samples: 8, shutter: 0.5, fps: 24, dur: 2,
        afterFirstSample: async () => { throw new Error('after-first-abort'); },
      }),
      /after-first-abort/,
    );
    await film.page.evaluate(() => { window.__RENDER_CALLS__ = 0; });
    await captureGpuFrame(film, 0.25, {
      w: 160, h: 96, format: 'yuv420', samples: 8, shutter: 0.5, fps: 24, dur: 2,
      adaptiveShutter: false, afterFirstSample: async () => {},
    });
    assert.equal(await film.page.evaluate(() => window.__RENDER_CALLS__), 8, 'adaptiveShutter:false 必须跑满 8 次，不被陈旧 static-shortcut 污染');
    assert.equal(await film.page.evaluate(() => window.__BEIMING_GPU_CAPTURE?.adaptivePlan ?? null), null);
  } finally {
    await film.close();
  }
});
