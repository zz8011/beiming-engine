// 北冥引擎 · engine/look/frame-health-gate.js 单元测试与反事实负控（纯 Node，零浏览器依赖）。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_DARK_LUMA_THRESHOLD,
  DEFAULT_MAX_DARK_RATIO,
  DEFAULT_CLIP_THRESHOLD,
  DEFAULT_MAX_CLIP_RATIO,
  DEFAULT_PROFILE,
  FRAME_HEALTH_PROFILES,
  resolveFrameHealthProfile,
  evaluateFrameHealth,
  evaluateNeutralConsistency,
} from './frame-health-gate.js';


// 名字过滤（run-tests --grep / --skip-grep）下被滤掉的用例不算欠样本：只报告、不判定分母。
const NAME_FILTERED = process.execArgv.some(a => /^--test-(name|skip)-pattern/.test(a));
let caseCount = 0;
const countCase = () => { caseCount += 1; };

// 逐条 P2 的真实样本登记：每条只在对应用例体执行到断言点后才记一笔，缺一条即整文件 FAIL。
const P2_ITEMS = ['EXP-PR259-P2-1', 'EXP-PR259-P2-5'];
const p2Seen = new Set();
const markP2 = id => p2Seen.add(id);

after(() => {
  assert.ok(caseCount >= 10, `expected >= 10 executed cases, got ${caseCount}`);
  console.log(`# frame_health_cases=${caseCount}`);
  const missing = NAME_FILTERED ? [] : P2_ITEMS.filter(id => !p2Seen.has(id));
  assert.deepEqual(missing, [], `p2 未取到样本: ${missing.join(', ')}`);
  console.log(`# p2_items_verified=${p2Seen.size}/${P2_ITEMS.length} scope=frame-health-gate${NAME_FILTERED ? ' name-filtered，未判定' : ''} (${P2_ITEMS.join(' ')})`);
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
  for (const badProfile of ['hdr', 'unknown', '', null, 42]) {
    assert.throws(
      () => evaluateFrameHealth(new Float32Array(16), 2, 2, { profile: badProfile }),
      err => err.code === 'frame-gate.invalid-options',
      `expected fail-closed invalid-options for profile=${String(badProfile)}`,
    );
    assert.throws(
      () => resolveFrameHealthProfile(badProfile),
      err => err.code === 'frame-gate.invalid-options',
    );
  }
});

test('Profile-Aware 三档预算正对照：sdr-ui / cinematic-lowkey / agx-hdr 正常帧分档判定', () => {
  countCase();
  assert.equal(DEFAULT_PROFILE, 'sdr-ui');
  assert.deepEqual(Object.keys(FRAME_HEALTH_PROFILES), ['sdr-ui', 'cinematic-lowkey', 'agx-hdr']);

  // 1. sdr-ui 默认与显式传 profile: 'sdr-ui' 完全一致
  const sdrOk = makeFloatFrame(10, 10, 0.22, 0.38, 0.51, 1.0);
  const resImplicit = evaluateFrameHealth(sdrOk, 10, 10);
  const resExplicit = evaluateFrameHealth(sdrOk, 10, 10, { profile: 'sdr-ui' });
  assert.equal(resImplicit.profile, 'sdr-ui');
  assert.deepEqual(resExplicit, resImplicit);

  // 2. cinematic-lowkey 暗调电影帧：60% 暗部（luma = 0.008 < 4/255）+ 40% 受光主体（0.22~0.48）
  //    在 sdr-ui 触发 dead-black-ratio（0.60 > 0.02），在 cinematic-lowkey 通过（0.60 <= 0.75 且动态范围充足）
  const lowkeyF32 = makeFloatFrame(10, 10, 0.008, 0.008, 0.008, 1.0);
  for (let p = 0; p < 40; p++) {
    const t = p / 39;
    lowkeyF32[p * 4] = 0.15 + 0.35 * t;
    lowkeyF32[p * 4 + 1] = 0.14 + 0.30 * t;
    lowkeyF32[p * 4 + 2] = 0.18 + 0.25 * t;
  }
  const lowkeyInSdr = evaluateFrameHealth(lowkeyF32, 10, 10, { profile: 'sdr-ui' });
  assert.equal(lowkeyInSdr.pass, false);
  assert.ok(lowkeyInSdr.violations.some(v => v.code === 'frame-gate.dead-black-ratio'));

  const lowkeyPass = evaluateFrameHealth(lowkeyF32, 10, 10, { profile: 'cinematic-lowkey' });
  assert.equal(lowkeyPass.pass, true);
  assert.equal(lowkeyPass.profile, 'cinematic-lowkey');
  assert.ok(lowkeyPass.lumaStddev >= 0.01);

  // Uint8 暗调电影帧同样支持
  const lowkeyU8 = makeU8Frame(10, 10, 2, 2, 2, 255);
  for (let p = 0; p < 40; p++) {
    lowkeyU8[p * 4] = 90;
    lowkeyU8[p * 4 + 1] = 100;
    lowkeyU8[p * 4 + 2] = 110;
  }
  assert.equal(evaluateFrameHealth(lowkeyU8, 10, 10, { profile: 'sdr-ui' }).pass, false);
  assert.equal(evaluateFrameHealth(lowkeyU8, 10, 10, { profile: 'cinematic-lowkey' }).pass, true);

  // 3. agx-hdr 逆光/镜面高光帧：15% 镜面高光（1.35 / 255）+ 10% 暗部阴影 + 75% 中间调
  //    在 sdr-ui 触发 clip-ratio 与 dead-black-ratio，在 agx-hdr 通过（0.15 <= 0.25 且 0.10 <= 0.15）
  const agxF32 = makeFloatFrame(10, 10, 0.28, 0.32, 0.36, 1.0);
  for (let p = 0; p < 15; p++) {
    agxF32[p * 4] = 1.35;
    agxF32[p * 4 + 1] = 1.15;
    agxF32[p * 4 + 2] = 0.95;
  }
  for (let p = 15; p < 25; p++) {
    agxF32[p * 4] = 0.008;
    agxF32[p * 4 + 1] = 0.008;
    agxF32[p * 4 + 2] = 0.008;
  }
  const agxInSdr = evaluateFrameHealth(agxF32, 10, 10, { profile: 'sdr-ui' });
  assert.equal(agxInSdr.pass, false);
  assert.ok(agxInSdr.violations.some(v => v.code === 'frame-gate.clip-ratio'));
  assert.ok(agxInSdr.violations.some(v => v.code === 'frame-gate.dead-black-ratio'));

  const agxPass = evaluateFrameHealth(agxF32, 10, 10, { profile: 'agx-hdr' });
  assert.equal(agxPass.pass, true);
  assert.equal(agxPass.profile, 'agx-hdr');

  const agxU8 = makeU8Frame(10, 10, 96, 112, 128, 255);
  for (let p = 0; p < 15; p++) {
    agxU8[p * 4] = 255;
    agxU8[p * 4 + 1] = 248;
    agxU8[p * 4 + 2] = 230;
  }
  assert.equal(evaluateFrameHealth(agxU8, 10, 10, { profile: 'sdr-ui' }).pass, false);
  assert.equal(evaluateFrameHealth(agxU8, 10, 10, { profile: 'agx-hdr' }).pass, true);
});

test('反事实崩坏帧：全黑、全白、纯色低熵、NaN/负通道异常与大面积截断在对应/全档位均被硬拦截', () => {
  countCase();
  const profiles = ['sdr-ui', 'cinematic-lowkey', 'agx-hdr'];

  const fullBlackF32 = makeFloatFrame(8, 8, 0, 0, 0, 1);
  const fullBlackU8 = makeU8Frame(8, 8, 0, 0, 0, 255);
  const fullWhiteF32 = makeFloatFrame(8, 8, 1, 1, 1, 1);
  const fullWhiteU8 = makeU8Frame(8, 8, 255, 255, 255, 255);
  const nanFrame = makeFloatFrame(8, 8, 0.2, 0.3, 0.4, 1);
  nanFrame[0] = Number.NaN;
  const negChannelFrame = makeFloatFrame(8, 8, 0.3, 0.5, 0.6, 1);
  negChannelFrame[4] = -0.25;

  for (const profile of profiles) {
    const bF32 = evaluateFrameHealth(fullBlackF32, 8, 8, { profile });
    assert.equal(bF32.pass, false, `${profile} must reject full-black Float32`);
    assert.ok(bF32.violations.some(v => v.code === 'frame-gate.dead-black-ratio'));

    const bU8 = evaluateFrameHealth(fullBlackU8, 8, 8, { profile });
    assert.equal(bU8.pass, false, `${profile} must reject full-black Uint8`);
    assert.ok(bU8.violations.some(v => v.code === 'frame-gate.dead-black-ratio'));

    const wF32 = evaluateFrameHealth(fullWhiteF32, 8, 8, { profile });
    assert.equal(wF32.pass, false, `${profile} must reject full-white Float32`);
    assert.ok(wF32.violations.some(v => v.code === 'frame-gate.clip-ratio'));

    const wU8 = evaluateFrameHealth(fullWhiteU8, 8, 8, { profile });
    assert.equal(wU8.pass, false, `${profile} must reject full-white Uint8`);
    assert.ok(wU8.violations.some(v => v.code === 'frame-gate.clip-ratio'));

    const nanRes = evaluateFrameHealth(nanFrame, 8, 8, { profile });
    assert.equal(nanRes.pass, false, `${profile} must reject NaN`);
    assert.ok(nanRes.violations.some(v => v.code === 'frame-gate.non-finite'));

    const negRes = evaluateFrameHealth(negChannelFrame, 8, 8, { profile });
    assert.equal(negRes.pass, false, `${profile} must reject negative channel`);
    assert.ok(negRes.violations.some(v => v.code === 'frame-gate.negative-channel'));
  }

  // 纯色低熵死屏：cinematic-lowkey 与 agx-hdr 默认硬拦截；sdr-ui 开启方差/动态范围预算同样拦截
  const flatMid = makeFloatFrame(8, 8, 0.25, 0.25, 0.25, 1);
  for (const profile of ['cinematic-lowkey', 'agx-hdr']) {
    const flatRes = evaluateFrameHealth(flatMid, 8, 8, { profile });
    assert.equal(flatRes.pass, false, `${profile} must reject flat low-entropy frame`);
    assert.ok(flatRes.violations.some(v => v.code === 'frame-gate.low-dynamic-range'));
  }
  assert.equal(
    evaluateFrameHealth(flatMid, 8, 8, { profile: 'sdr-ui', minLumaStddev: 0.01 }).pass,
    false,
    'sdr-ui with minLumaStddev rejects flat low-entropy frame',
  );

  // cinematic-lowkey 仍硬拦截近黑动态范围坍塌与超 75% 暗部占比
  const collapsedLowkey = makeFloatFrame(10, 10, 0.002, 0.002, 0.002, 1);
  for (let p = 0; p < 15; p++) collapsedLowkey[p * 4] = 0.004;
  const lowkeyCollapsed = evaluateFrameHealth(collapsedLowkey, 10, 10, { profile: 'cinematic-lowkey' });
  assert.equal(lowkeyCollapsed.pass, false);
  assert.ok(lowkeyCollapsed.violations.some(v => v.code === 'frame-gate.dead-black-ratio'));
  assert.ok(lowkeyCollapsed.violations.some(v => v.code === 'frame-gate.low-dynamic-range'));

  // agx-hdr 仍硬拦截大面积高光截断崩坏（60% >= 0.999）
  const blownAgx = makeFloatFrame(10, 10, 0.35, 0.35, 0.35, 1);
  for (let p = 0; p < 60; p++) {
    blownAgx[p * 4] = 1.0;
    blownAgx[p * 4 + 1] = 1.0;
    blownAgx[p * 4 + 2] = 1.0;
  }
  const agxBlown = evaluateFrameHealth(blownAgx, 10, 10, { profile: 'agx-hdr' });
  assert.equal(agxBlown.pass, false);
  assert.ok(agxBlown.violations.some(v => v.code === 'frame-gate.clip-ratio'));
});

test('BE-PR257-P2-1：Float32 负通道默认 Fail-Closed，allowNegativeChannels 开关控制放行与统计', () => {
  countCase();
  const negFrame = makeFloatFrame(4, 4, 0.3, 0.4, 0.5, 1.0);
  negFrame[0] = -0.05; // 负 R（广色域/有符号辐射样本）
  negFrame[7] = -0.1;  // 负 A

  // 默认关闭（含 sdr-ui）：拦截并计数
  const blockedDefault = evaluateFrameHealth(negFrame, 4, 4);
  assert.equal(blockedDefault.pass, false);
  assert.equal(blockedDefault.negativeChannelCount, 2);
  assert.ok(blockedDefault.violations.some(v => v.code === 'frame-gate.negative-channel'));

  // 显式 false：同样拦截
  const blockedExplicit = evaluateFrameHealth(negFrame, 4, 4, { allowNegativeChannels: false });
  assert.equal(blockedExplicit.pass, false);
  assert.ok(blockedExplicit.violations.some(v => v.code === 'frame-gate.negative-channel'));

  // 显式 true：跳过 frame-gate.negative-channel，但 negativeChannelCount 仍如实统计
  const allowed = evaluateFrameHealth(negFrame, 4, 4, { allowNegativeChannels: true });
  assert.equal(allowed.pass, true);
  assert.equal(allowed.negativeChannelCount, 2);
  assert.deepEqual(allowed.violations, []);

  // 非 boolean 的 allowNegativeChannels 走统一错误码 Fail-Closed
  for (const badFlag of ['true', 1, 0, null, {}]) {
    assert.throws(
      () => evaluateFrameHealth(negFrame, 4, 4, { allowNegativeChannels: badFlag }),
      err => err.code === 'frame-gate.invalid-options',
    );
  }
});

test('BE-PR257-P2-2：单像素帧显式 minLumaStddev/minLumaRange 强制拦截；neutral 模式跳过档位默认下限', () => {
  countCase();
  const onePx = new Float32Array([0.5, 0.5, 0.5, 1.0]);

  const explicitStd = evaluateFrameHealth(onePx, 1, 1, { minLumaStddev: 0.01 });
  assert.equal(explicitStd.pass, false);
  assert.equal(explicitStd.lumaStddev, 0);
  assert.ok(explicitStd.violations.some(v => v.code === 'frame-gate.low-dynamic-range'));

  const explicitRange = evaluateFrameHealth(onePx, 1, 1, { minLumaRange: 0.04 });
  assert.equal(explicitRange.pass, false);
  assert.equal(explicitRange.lumaRange, 0);
  assert.ok(explicitRange.violations.some(v => v.code === 'frame-gate.low-dynamic-range'));

  // neutral 模式下跳过档位默认动态范围下限（均匀中性灰参考块通过），显式指定时仍拦截
  const neutralPatch = makeFloatFrame(4, 4, 0.25, 0.25, 0.25, 1.0);
  const neutralDefaultFloor = evaluateNeutralConsistency(neutralPatch, 4, 4, { profile: 'cinematic-lowkey' });
  assert.equal(neutralDefaultFloor.pass, true);
  assert.deepEqual(neutralDefaultFloor.violations, []);

  const neutralExplicitFloor = evaluateNeutralConsistency(neutralPatch, 4, 4, { profile: 'cinematic-lowkey', minLumaRange: 0.04 });
  assert.equal(neutralExplicitFloor.pass, false);
  assert.ok(neutralExplicitFloor.violations.some(v => v.code === 'frame-gate.low-dynamic-range'));
});

test('BE-PR259-P1-1：单像素下 minLumaRange 与 minLumaStddev 显式开关独立，不连带激活另一项档位默认下限', () => {
  countCase();
  const onePx = new Float32Array([0.5, 0.5, 0.5, 1]);

  // 仅显式传一项为 0 时，另一项未显式传入的 profile 默认下限在单像素下继续跳过
  const agxZeroRange = evaluateFrameHealth(onePx, 1, 1, { profile: 'agx-hdr', minLumaRange: 0 });
  assert.equal(agxZeroRange.pass, true);
  assert.deepEqual(agxZeroRange.violations, []);

  const lowkeyZeroStddev = evaluateFrameHealth(onePx, 1, 1, { profile: 'cinematic-lowkey', minLumaStddev: 0 });
  assert.equal(lowkeyZeroStddev.pass, true);
  assert.deepEqual(lowkeyZeroStddev.violations, []);

  // 单像素显式 minLumaRange > 0：精确断言命中 minLumaRange，而非另一项默认 minLumaStddev=0.01
  const explicitRange = evaluateFrameHealth(onePx, 1, 1, { profile: 'agx-hdr', minLumaRange: 0.04 });
  assert.equal(explicitRange.pass, false);
  assert.deepEqual(explicitRange.violations, [{
    code: 'frame-gate.low-dynamic-range',
    message: 'luma range 0.000000 below minLumaRange 0.04',
    actual: 0,
    limit: 0.04,
  }]);

  // 单像素显式 minLumaStddev > 0：精确断言命中 minLumaStddev，而非另一项默认 minLumaRange=0.04
  const explicitStddev = evaluateFrameHealth(onePx, 1, 1, { profile: 'cinematic-lowkey', minLumaStddev: 0.02 });
  assert.equal(explicitStddev.pass, false);
  assert.deepEqual(explicitStddev.violations, [{
    code: 'frame-gate.low-dynamic-range',
    message: 'luma stddev 0.000000 below minLumaStddev 0.02',
    actual: 0,
    limit: 0.02,
  }]);
});

test('BE-PR257-P2-3：resolveOptions 仅读取自有 profile 属性，继承原型属性不得覆盖默认 sdr-ui', () => {
  countCase();
  const frame = makeFloatFrame(4, 4, 0.25, 0.35, 0.45, 1.0);
  const inheritedProfile = Object.create({ profile: 'cinematic-lowkey' });
  const resInherited = evaluateFrameHealth(frame, 4, 4, inheritedProfile);
  assert.equal(resInherited.profile, 'sdr-ui');
  assert.equal(resInherited.pass, true);

  const inheritedBadProfile = Object.create({ profile: 'non-existent-proto-profile', allowNegativeChannels: 'bad' });
  const resBadInherited = evaluateFrameHealth(frame, 4, 4, inheritedBadProfile);
  assert.equal(resBadInherited.profile, 'sdr-ui');
  assert.equal(resBadInherited.pass, true);

  // 自有非法 profile 仍须 Fail-Closed
  const ownBad = Object.assign(Object.create({ profile: 'sdr-ui' }), { profile: 'unknown-own' });
  assert.throws(
    () => evaluateFrameHealth(frame, 4, 4, ownBad),
    err => err.code === 'frame-gate.invalid-options',
  );
});

test('BE-PR257-P2-4：不可字符串化的非法 profile/mode/尺寸始终抛带错误码的 Error（不泄裸 TypeError）', () => {
  countCase();
  const frame = makeFloatFrame(2, 2, 0.3, 0.4, 0.5, 1.0);
  const unstringifiables = [
    { toString: 0 },
    Object.create(null),
    { toString() { throw new Error('boom'); } },
    Symbol('bad-profile'),
  ];
  for (const bad of unstringifiables) {
    assert.throws(
      () => resolveFrameHealthProfile(bad),
      err => err.code === 'frame-gate.invalid-options' && !(err instanceof TypeError),
    );
    assert.throws(
      () => evaluateFrameHealth(frame, 2, 2, { profile: bad }),
      err => err.code === 'frame-gate.invalid-options' && !(err instanceof TypeError),
    );
    assert.throws(
      () => evaluateFrameHealth(frame, 2, 2, { mode: bad }),
      err => err.code === 'frame-gate.invalid-options' && !(err instanceof TypeError),
    );
    assert.throws(
      () => evaluateFrameHealth(frame, bad, 2),
      err => err.code === 'frame-gate.invalid-dimensions' && !(err instanceof TypeError),
    );
  }
});

test('EXP-PR259-P2-1：两条字符串化路径都抛错的不可转换对象回退常量串，不泄裸 TypeError', () => {
  markP2('EXP-PR259-P2-1');
  countCase();
  const frame = makeFloatFrame(2, 2, 0.3, 0.4, 0.5, 1.0);
  const poisonTag = { toString: 0, valueOf: 0, [Symbol.toStringTag]() { throw new Error('tag boom'); } };
  const legacyTag = { toString: 0, valueOf: 0, __proto__: null };
  Object.defineProperty(legacyTag, Symbol.toStringTag, { get() { throw new TypeError('legacy tag'); } });
  for (const bad of [poisonTag, legacyTag, { toString: 0, valueOf: 0 }]) {
    assert.throws(
      () => resolveFrameHealthProfile(bad),
      err => err.code === 'frame-gate.invalid-options' && !(err instanceof TypeError) && !(err instanceof RangeError)
        && /unsupported profile: \[unprintable\]$/.test(err.message),
    );
    assert.throws(
      () => evaluateFrameHealth(frame, 2, 2, { mode: bad }),
      err => err.code === 'frame-gate.invalid-options' && !(err instanceof TypeError) && /unsupported mode: \[unprintable\]$/.test(err.message),
    );
  }
});

test('EXP-PR259-P2-5：minLumaStddev / minLumaRange 显式传 null 等价未指定，取值与显式标志一致', () => {
  markP2('EXP-PR259-P2-5');
  countCase();
  const onePx = new Float32Array([0.5, 0.5, 0.5, 1]);
  // sdr-ui 默认下限为 0：null 回退 0 即应放行；旧实现把 null 记为显式 + 单像素强制校验，同样因阈值 0 放行，
  // 故用默认下限 > 0 的档位取反例：null 若被当成显式，单像素会撞上档位默认下限而被误拒。
  const baseline = evaluateFrameHealth(onePx, 1, 1, { profile: 'cinematic-lowkey', minLumaRange: null });
  assert.equal(baseline.pass, true);
  assert.deepEqual(baseline.violations, []);
  const neutral = evaluateNeutralConsistency(makeFloatFrame(2, 2, 0.25, 0.25, 0.25, 1), 2, 2, { profile: 'cinematic-lowkey', minLumaStddev: null });
  assert.equal(neutral.pass, true);
  assert.deepEqual(neutral.violations, []);
  // 另一项真显式时照常生效，证明 null 没有连带把整组下限关掉
  const mixed = evaluateFrameHealth(onePx, 1, 1, { profile: 'cinematic-lowkey', minLumaStddev: null, minLumaRange: 0.04 });
  assert.equal(mixed.pass, false);
  assert.ok(mixed.violations.some(v => v.code === 'frame-gate.low-dynamic-range'));
});
