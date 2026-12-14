// 北冥引擎 · engine/look/frame-health-gate.js 单元测试与反事实负控（纯 Node，零浏览器依赖）。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_DARK_LUMA_THRESHOLD,
  DEFAULT_MAX_DARK_RATIO,
  DEFAULT_CLIP_THRESHOLD,
  DEFAULT_MAX_CLIP_RATIO,
  evaluateFrameHealth,
  evaluateNeutralConsistency,
} from './frame-health-gate.js';

let caseCount = 0;
const countCase = () => { caseCount += 1; };

after(() => {
  assert.ok(caseCount >= 10, `expected >= 10 executed cases, got ${caseCount}`);
  console.log(`# frame_health_cases=${caseCount}`);
});

function makeFloatFrame(width, height, r = 0.25, g = 0.45, b = 0.65, a = 1) {
  const buf = new Float32Array(width * height * 4);
  for (let i = 0; i < buf.length; i += 4) {
    buf[i] = r;
    buf[i + 1] = g;
    buf[i + 2] = b;
    buf[i + 3] = a;
  }
  return buf;
}

function makeU8Frame(width, height, r = 64, g = 128, b = 192, a = 255, Clamped = false) {
  const Ctor = Clamped ? Uint8ClampedArray : Uint8Array;
  const buf = new Ctor(width * height * 4);
  for (let i = 0; i < buf.length; i += 4) {
    buf[i] = r;
    buf[i + 1] = g;
    buf[i + 2] = b;
    buf[i + 3] = a;
  }
  return buf;
}

test('正对照：干净线性 Float32Array 彩色帧通过全部健康门禁', () => {
  countCase();
  const rgba = makeFloatFrame(10, 10, 0.22, 0.38, 0.51, 1.0);
  const res = evaluateFrameHealth(rgba, 10, 10);
  assert.equal(res.pass, true);
  assert.equal(res.format, 'float32');
  assert.equal(res.width, 10);
  assert.equal(res.height, 10);
  assert.equal(res.totalPixels, 100);
  assert.equal(res.nonFiniteCount, 0);
  assert.equal(res.darkCount, 0);
  assert.equal(res.darkRatio, 0);
  assert.equal(res.clipCount, 0);
  assert.equal(res.clipRatio, 0);
  assert.equal(res.neutralLeakCount, 0);
  assert.deepEqual(res.violations, []);
});

test('正对照：干净 Uint8Array 与 Uint8ClampedArray 帧通过健康门禁且边界像素准确', () => {
  countCase();
  const u8 = makeU8Frame(10, 10, 4, 4, 4, 255, false);
  const resU8 = evaluateFrameHealth(u8, 10, 10);
  assert.equal(resU8.pass, true);
  assert.equal(resU8.format, 'uint8');
  assert.equal(resU8.darkCount, 0);
  assert.equal(resU8.clipCount, 0);

  const clamped = makeU8Frame(10, 10, 254, 200, 100, 255, true);
  const resClamped = evaluateFrameHealth(clamped, 10, 10);
  assert.equal(resClamped.pass, true);
  assert.equal(resClamped.format, 'uint8');
  assert.equal(resClamped.clipCount, 0);
});

test('正对照：中性灰模式（Float32Array 与 Uint8Array）R===G===B 通过', () => {
  countCase();
  const f32 = makeFloatFrame(8, 8, 0.18, 0.18, 0.18, 1.0);
  const resF32 = evaluateNeutralConsistency(f32, 8, 8);
  assert.equal(resF32.pass, true);
  assert.equal(resF32.neutralLeakCount, 0);
  assert.deepEqual(resF32.violations, []);

  const u8 = makeU8Frame(8, 8, 128, 128, 128, 255);
  const resU8 = evaluateFrameHealth(u8, 8, 8, { mode: 'neutral' });
  assert.equal(resU8.pass, true);
  assert.equal(resU8.neutralLeakCount, 0);
});

test('边界容限：恰好 2% 死黑与 1% 过曝通过门限', () => {
  countCase();
  assert.equal(DEFAULT_MAX_DARK_RATIO, 0.02);
  assert.equal(DEFAULT_MAX_CLIP_RATIO, 0.01);
  assert.ok(Math.abs(DEFAULT_DARK_LUMA_THRESHOLD - 4 / 255) < 1e-12);
  assert.equal(DEFAULT_CLIP_THRESHOLD, 0.999);

  const rgba = makeFloatFrame(10, 10, 0.3, 0.3, 0.3, 1);
  // 2 / 100 = 2% dead-black
  for (let p = 0; p < 2; p++) {
    rgba[p * 4] = 0.005;
    rgba[p * 4 + 1] = 0.005;
    rgba[p * 4 + 2] = 0.005;
  }
  // 1 / 100 = 1% clipped
  rgba[10 * 4] = 0.999;
  const res = evaluateFrameHealth(rgba, 10, 10);
  assert.equal(res.pass, true);
  assert.equal(res.darkCount, 2);
  assert.equal(res.clipCount, 1);
});

test('负控：单像素 NaN 或 ±Infinity 触发 frame-gate.non-finite 失败', () => {
  countCase();
  for (const badVal of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    const rgba = makeFloatFrame(8, 8, 0.3, 0.4, 0.5, 1);
    rgba[4 * 7 + 1] = badVal;
    const res = evaluateFrameHealth(rgba, 8, 8);
    assert.equal(res.pass, false);
    assert.equal(res.nonFiniteCount, 1);
    assert.ok(res.violations.some(v => v.code === 'frame-gate.non-finite'));
  }
});

test('负控：2.5% 死黑占比触发 frame-gate.dead-black-ratio 失败', () => {
  countCase();
  const rgba = makeFloatFrame(20, 10, 0.4, 0.4, 0.4, 1); // 200 pixels
  for (let p = 0; p < 5; p++) { // 5 / 200 = 2.5%
    rgba[p * 4] = 0.005;
    rgba[p * 4 + 1] = 0.005;
    rgba[p * 4 + 2] = 0.005;
  }
  const res = evaluateFrameHealth(rgba, 20, 10);
  assert.equal(res.pass, false);
  assert.equal(res.darkCount, 5);
  assert.equal(res.darkRatio, 0.025);
  assert.ok(res.violations.some(v => v.code === 'frame-gate.dead-black-ratio'));

  // u8 亮度 < 4/255 同样触发
  const u8 = makeU8Frame(20, 10, 60, 60, 60);
  for (let p = 0; p < 5; p++) {
    u8[p * 4] = 3;
    u8[p * 4 + 1] = 3;
    u8[p * 4 + 2] = 3;
  }
  const resU8 = evaluateFrameHealth(u8, 20, 10);
  assert.equal(resU8.pass, false);
  assert.equal(resU8.darkCount, 5);
  assert.ok(resU8.violations.some(v => v.code === 'frame-gate.dead-black-ratio'));
});

test('负控：1.5% 过曝占比（Float32 >= 0.999 与 u8 >= 255）触发 frame-gate.clip-ratio 失败', () => {
  countCase();
  const f32 = makeFloatFrame(20, 10, 0.4, 0.4, 0.4, 1); // 200 pixels
  for (let p = 0; p < 3; p++) f32[p * 4] = 0.999; // 3 / 200 = 1.5%
  const resF32 = evaluateFrameHealth(f32, 20, 10);
  assert.equal(resF32.pass, false);
  assert.equal(resF32.clipCount, 3);
  assert.equal(resF32.clipRatio, 0.015);
  assert.ok(resF32.violations.some(v => v.code === 'frame-gate.clip-ratio'));

  const u8 = makeU8Frame(20, 10, 80, 80, 80);
  for (let p = 0; p < 3; p++) u8[p * 4 + 2] = 255;
  const resU8 = evaluateFrameHealth(u8, 20, 10);
  assert.equal(resU8.pass, false);
  assert.equal(resU8.clipCount, 3);
  assert.ok(resU8.violations.some(v => v.code === 'frame-gate.clip-ratio'));
});

test('负控：中性灰模式下单像素偏色触发 frame-gate.neutral-color-leak 失败', () => {
  countCase();
  const f32 = makeFloatFrame(8, 8, 0.5, 0.5, 0.5, 1);
  f32[4 * 9 + 0] = 0.5005;
  const resF32 = evaluateNeutralConsistency(f32, 8, 8);
  assert.equal(resF32.pass, false);
  assert.equal(resF32.neutralLeakCount, 1);
  assert.ok(resF32.violations.some(v => v.code === 'frame-gate.neutral-color-leak'));

  const u8 = makeU8Frame(8, 8, 128, 128, 128);
  u8[4 * 3 + 1] = 129;
  const resU8 = evaluateNeutralConsistency(u8, 8, 8);
  assert.equal(resU8.pass, false);
  assert.equal(resU8.neutralLeakCount, 1);
  assert.ok(resU8.violations.some(v => v.code === 'frame-gate.neutral-color-leak'));
});

test('中性灰容差 neutralTol：容差内通过、超出容差失败', () => {
  countCase();
  const f32 = makeFloatFrame(4, 4, 0.5, 0.5, 0.5, 1);
  f32[0] = 0.5005;
  assert.equal(evaluateNeutralConsistency(f32, 4, 4, { neutralTol: 1e-3 }).pass, true);
  f32[4] = 0.502;
  const res = evaluateNeutralConsistency(f32, 4, 4, { neutralTol: 1e-3 });
  assert.equal(res.pass, false);
  assert.equal(res.neutralLeakCount, 1);
});

test('回归：8-bit 中性灰差值在整数域比较，单字节容差不被浮点舍入误拒（PR #249 Codex 行评）', () => {
  countCase();
  // [32, 33, 32]：旧实现逐通道先除 255 再相减，|32/255 - 33/255| 因舍入 > 1/255 被误拒；
  // 整数域 |32-33|/255 === 1/255，恰好落在容差内应通过。
  assert.equal(evaluateNeutralConsistency(new Uint8Array([32, 33, 32, 255]), 1, 1, { neutralTol: 1 / 255 }).pass, true);
  // 超出一个字节（32 vs 34）仍须被拒，确保没有把比较放宽过头。
  assert.equal(evaluateNeutralConsistency(new Uint8Array([32, 34, 32, 255]), 1, 1, { neutralTol: 1 / 255 }).pass, false);
  // Uint8ClampedArray 走同一整数域路径。
  assert.equal(
    evaluateNeutralConsistency(new Uint8ClampedArray([32, 33, 32, 255]), 1, 1, { neutralTol: 1 / 255 }).pass,
    true,
  );
});

test('回归：Float32 中性灰校验覆盖 R-B 跨度，单调 RGB 不得绕过容差（PR #249 Codex #4920519025）', () => {
  countCase();
  // [0.5, 0.509, 0.518]：相邻差 <= 0.01 但 |r-b| = 0.018 > 0.01，必须报漏色；
  // 旧实现只看 |r-g| 与 |g-b|，会误放行。
  const res = evaluateNeutralConsistency(new Float32Array([0.5, 0.509, 0.518, 1.0]), 1, 1, { neutralTol: 0.01 });
  assert.equal(res.pass, false);
  assert.equal(res.neutralLeakCount, 1);
  assert.ok(res.violations.some(v => v.code === 'frame-gate.neutral-color-leak'));
  // 容差确实覆盖 R-B 跨度时仍须通过。
  assert.equal(evaluateNeutralConsistency(new Float32Array([0.5, 0.509, 0.518, 1.0]), 1, 1, { neutralTol: 0.02 }).pass, true);
});

test('Fail-Closed：非法尺寸、不支持缓冲类型、截断长度与非法选项均抛显式错误码', () => {
  countCase();
  assert.throws(
    () => evaluateFrameHealth(new Float32Array(16), 0, 4),
    err => err.code === 'frame-gate.invalid-dimensions',
  );
  assert.throws(
    () => evaluateFrameHealth(new Float32Array(16), 2, -2),
    err => err.code === 'frame-gate.invalid-dimensions',
  );
  assert.throws(
    () => evaluateFrameHealth(new Int32Array(16), 2, 2),
    err => err.code === 'frame-gate.unsupported-buffer',
  );
  assert.throws(
    () => evaluateFrameHealth(new Float32Array(12), 2, 2),
    err => err.code === 'frame-gate.buffer-length-mismatch',
  );
  assert.throws(
    () => evaluateFrameHealth(new Float32Array(16), 2, 2, { mode: 'grayscale' }),
    err => err.code === 'frame-gate.invalid-options',
  );
  assert.throws(
    () => evaluateFrameHealth(new Float32Array(16), 2, 2, { maxDarkRatio: 1.5 }),
    err => err.code === 'frame-gate.invalid-options',
  );
});
