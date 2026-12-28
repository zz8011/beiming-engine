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

  // 负测 C：几何静止但颜色/alpha、自发光、灯光、UV、Shader uTime、无探针(opaque)全部保满 8 次，绝不误短路
  for (const mode of ['color-jump', 'emissive-jump', 'light-jump', 'uv-jump', 'shader-time', 'opaque']) {
    const adap = await captureMode(mode, { samples: 8, adaptiveShutter: true });
    const full = await captureMode(mode, { samples: 8, adaptiveShutter: false });
    assert.equal(adap.renderCalls, 8, `${mode} 必须强制保满 8 次，绝不误短路（actual=${adap.renderCalls}, reason=${adap.stats?.reason}）`);
    assert.equal(maxRgbDiff(adap.rgb, full.rgb), 0, `${mode} 自适应保满输出应与固定满采样逐像素一致`);
    if (mode !== 'opaque') {
      const single = await captureMode(mode, { samples: 1, adaptiveShutter: false });
      assert.ok(maxRgbDiff(adap.rgb, single.rgb) > 5, `${mode} 时间混合像素必须真实反映快门内外观变化`);
    }
  }
});
