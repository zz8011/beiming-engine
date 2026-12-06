import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  clampShotSample,
  evalClosedForm,
  interpQuat,
  interpScalar,
  interpVec3,
  slerpQuat,
} from '../../core/kernel/interp.mjs';
import { createNamedRng, safeNoiseSeed } from '../../core/kernel/rng.mjs';
import {
  frameToRationalSeconds,
  frameToSampleIndex,
  frameToSeconds,
  normalizeFrameSub,
  parseRationalFps,
  shutterFrameSamples,
  shutterSubs,
} from '../../core/kernel/time.mjs';
import {
  interpQuat as legacyInterpQuat,
  interpVec3 as legacyInterpVec3,
} from '../../beiming/kernel/eval/interp.mjs';
import {
  frameToSampleIndex as legacyFrameToSampleIndex,
  normalizeFrameSub as legacyNormalizeFrameSub,
} from '../../beiming/kernel/eval/time.mjs';

function vec3Dist(a, b) {
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
}

function quatAngleDiff(q0, q1) {
  const difference = Math.hypot(...q0.map((v, i) => v - q1[i]));
  const sum = Math.hypot(...q0.map((v, i) => v + q1[i]));
  // 弦长 atan2 避免 acos 在 dot≈1 时把小角度量化成约 3e-8 的误差
  return 4 * Math.atan2(Math.min(difference, sum), Math.max(difference, sum));
}

test('INV-01: 匀速运动闭式解 vs 轨道插值（仅有 shotFrames 样本）在末帧 sub=0.25 差 < 1e-5', () => {
  const shotFrames = 24;
  const p0 = [1.5, -2.25, 0.75];
  const velocity = [0.4, -1.2, 2.5];
  const closedPos = (t) => [p0[0] + velocity[0] * t, p0[1] + velocity[1] * t, p0[2] + velocity[2] * t];
  const samples = Array.from({ length: shotFrames }, (_, f) => closedPos(f));

  for (const sub of [0.25, 0.125, 0.375, 0.75, 0.9]) {
    const f = shotFrames - 1;
    const expected = evalClosedForm(closedPos, f, sub, shotFrames);
    const actual = interpVec3(samples, f, sub, shotFrames);
    assert.ok(vec3Dist(actual, expected) < 1e-5, `sub=${sub}: actual=${actual}, expected=${expected}`);
  }

  // 标量轨道匀速运动末帧外推同样对齐闭式解
  const closedScalar = (t) => 10 + 3.75 * t;
  const scalarSamples = Array.from({ length: shotFrames }, (_, f) => closedScalar(f));
  const sActual = interpScalar(scalarSamples, shotFrames - 1, 0.25, shotFrames);
  const sExpected = evalClosedForm(closedScalar, shotFrames - 1, 0.25, shotFrames);
  assert.ok(Math.abs(sActual - sExpected) < 1e-5);
});

test('INV-01: 提供 shotFrames + 1 边界样本时末帧直接插值（覆盖非匀速曲线与单帧镜头）', () => {
  const shotFrames = 10;
  // 非匀速运动在 t = shotFrames 提供真实末边界样本，在末帧内线性插值应精确命中边界插值
  const samplesWithBoundary = Array.from({ length: shotFrames + 1 }, (_, f) => [f * f, 2 * f, -3 * f]);
  const f = shotFrames - 1;
  const sub = 0.25;
  const actual = interpVec3(samplesWithBoundary, f, sub, shotFrames);
  const expected = [
    samplesWithBoundary[f][0] * (1 - sub) + samplesWithBoundary[shotFrames][0] * sub,
    samplesWithBoundary[f][1] * (1 - sub) + samplesWithBoundary[shotFrames][1] * sub,
    samplesWithBoundary[f][2] * (1 - sub) + samplesWithBoundary[shotFrames][2] * sub,
  ];
  assert.ok(vec3Dist(actual, expected) < 1e-12);

  // 单帧镜头（shotFrames = 1）带边界样本时可正常插值，无边界样本时安全返回首帧
  assert.deepEqual(interpVec3([[0, 0, 0], [4, 8, 12]], 0, 0.25, 1), [1, 2, 3]);
  assert.deepEqual(interpVec3([[1, 2, 3]], 0, 0.25, 1), [1, 2, 3]);

  // 多镜头拼接数组（samples.length > shotFrames + 1）不跨硬切读取下个镜头样本，而按本镜头末两帧速度外推
  const shotA = [[0, 0, 0], [2, 0, 0], [4, 0, 0]];
  const shotB = [[100, 100, 100], [200, 200, 200]];
  const extrap = interpVec3([...shotA, ...shotB], 2, 0.25, 3);
  assert.ok(vec3Dist(extrap, [4.5, 0, 0]) < 1e-12);
});

test('INV-01: 显式 endSample 优先于末帧外推，兼容层不得静默丢弃 endSample', () => {
  const scalar = [0, 4];
  assert.equal(interpScalar(scalar, 1, 0.25, 2, { endSample: 12 }), 6);
  assert.equal(interpScalar([...scalar, 100], 1, 0.25, 2, { boundary: 'extrapolate' }), 5);
  assert.equal(interpScalar([4, 100], 0, 0.25, 1, { boundary: 'extrapolate' }), 4);
  assert.equal(interpScalar(scalar, 1, 0.25, 2, { endSample: 12, boundary: 'hold' }), 4);

  const vec = [[0, 0, 0], [4, 8, 12]];
  const end = [12, 20, 28];
  assert.deepEqual(interpVec3(vec, 1, 0.25, 2, { endSample: end }), [6, 11, 16]);
  assert.deepEqual(legacyInterpVec3(vec, 1, 0.25, 2, { endSample: end }), [6, 11, 16]);
  assert.deepEqual(legacyInterpVec3(vec, 1, 0.25, 2, { endSample: null }), vec[1]);
  let reads = 0;
  const inherited = Object.create({ get endSample() { reads++; return end; } });
  assert.deepEqual(legacyInterpVec3(vec, 1, 0.25, 2, inherited), [6, 11, 16]);
  assert.equal(reads, 1);
  assert.deepEqual(legacyInterpVec3(vec, 1, 0.25, 2, { endSample: end, boundary: 'hold' }), vec[1]);

  const q0 = [0, 0, 0, 1];
  const q1 = [0, 0, Math.sin(Math.PI / 8), Math.cos(Math.PI / 8)];
  const q2 = [0, 0, 1, 0];
  const expected = slerpQuat(q1, q2, 0.25);
  assert.ok(quatAngleDiff(interpQuat([q0, q1], 1, 0.25, 2, { endSample: q2 }), expected) < 1e-12);
  assert.ok(quatAngleDiff(legacyInterpQuat([q0, q1], 1, 0.25, 2, { endSample: q2 }), expected) < 1e-12);
  assert.deepEqual(legacyInterpQuat([q0, q1], 1, 0.25, 2, { endSample: q2, boundary: 'hold' }), q1);
});

test('INV-01: 匀速旋转四元数闭式解 vs 轨道插值（末帧外推 & 边界样本）在 sub=0.25 差 < 1e-5', () => {
  const shotFrames = 16;
  const omega = Math.PI / 12; // 每帧 15°
  const closedQuat = (t) => [0, 0, Math.sin((omega * t) / 2), Math.cos((omega * t) / 2)];
  const samples = Array.from({ length: shotFrames }, (_, f) => {
    const q = closedQuat(f);
    // 刻意在末帧翻转符号验证短弧对齐
    return f === shotFrames - 1 ? q.map((v) => -v) : q;
  });

  const f = shotFrames - 1;
  const actualExtrap = interpQuat(samples, f, 0.25, shotFrames);
  const expected = closedQuat(f + 0.25);
  assert.ok(Math.abs(Math.hypot(...actualExtrap) - 1) < 1e-12);
  assert.ok(quatAngleDiff(actualExtrap, expected) < 1e-5);

  // 提供 shotFrames + 1 边界样本时与闭式解误差同样 < 1e-5
  const samplesWithEnd = [...samples, closedQuat(shotFrames)];
  const actualBoundary = interpQuat(samplesWithEnd, f, 0.25, shotFrames);
  assert.ok(Math.abs(Math.hypot(...actualBoundary) - 1) < 1e-12);
  assert.ok(quatAngleDiff(actualBoundary, expected) < 1e-5);

  // 极小角速度（接近共线）末帧外推保持单位范数与精度
  const tinyOmega = 1e-4;
  const closedTiny = (t) => [0, Math.sin((tinyOmega * t) / 2), 0, Math.cos((tinyOmega * t) / 2)];
  const tinySamples = [closedTiny(0), closedTiny(1)];
  const tinyActual = interpQuat(tinySamples, 1, 0.25, 2);
  assert.ok(Math.abs(Math.hypot(...tinyActual) - 1) < 1e-12);
  assert.ok(quatAngleDiff(tinyActual, closedTiny(1.25)) < 1e-5);
});

test('INV-01: 四元数末帧外推在 dot=0.999501 时不走线性近似，角度误差 < 1e-10 rad', () => {
  const dot = 0.999501;
  const theta = Math.acos(dot);
  const qPrev = [0, 0, 0, 1];
  const qCurr = [0, 0, Math.sin(theta / 2), Math.cos(theta / 2)];
  for (const sub of [0.25, 0.99]) {
    const actual = interpQuat([qPrev, qCurr], 1, sub, 2);
    const expected = [0, 0, Math.sin((1 + sub) * theta / 2), Math.cos((1 + sub) * theta / 2)];
    assert.ok(Math.abs(Math.hypot(...actual) - 1) < 1e-12);
    assert.ok(quatAngleDiff(actual, expected) < 1e-10, `sub=${sub}: ${quatAngleDiff(actual, expected)}`);
  }
});

test('INV-01: normalizeFrameSub 对微小负子帧与极端边界恒满足整数 frame\' 与 0 <= sub\' < 1', () => {
  const edgeSubs = [
    -Number.EPSILON / 4,
    -Number.EPSILON / 2,
    -Number.EPSILON,
    -1e-16,
    -1e-17,
    -1e-30,
    -Number.MIN_VALUE,
    -0,
    0,
    Number.MIN_VALUE,
    Number.EPSILON / 4,
    1 - 1e-17,
    1 - Number.EPSILON / 2,
    1 - Number.EPSILON,
    1,
    1 + Number.EPSILON,
    2 - Number.EPSILON / 4,
    -1,
    -1 - Number.EPSILON / 4,
    -2.75,
    3.25,
  ];
  const frames = [0, 1, 24, 100000, 1_000_000_000, 1_000_000_000_000];

  for (const frame of frames) {
    for (const sub of edgeSubs) {
      const res = normalizeFrameSub(frame, sub);
      assert.equal(Number.isSafeInteger(res.frame), true, `frame=${frame}, sub=${sub}`);
      assert.equal(res.sub >= 0 && res.sub < 1, true, `frame=${frame}, sub=${sub} -> ${JSON.stringify(res)}`);
      assert.equal(Object.is(res.sub, -0), false, `sub 不能为 -0: frame=${frame}, sub=${sub}`);
      assert.equal(Object.is(res.frame, -0), false, `frame 不能为 -0: frame=${frame}, sub=${sub}`);
    }
  }

  // 关键回归点：-Number.EPSILON / 4 归约到当前帧 sub=0，绝不产生 (frame-1, 1)
  assert.deepEqual(normalizeFrameSub(10, -Number.EPSILON / 4), { frame: 10, sub: 0 });
  assert.deepEqual(normalizeFrameSub(0, -Number.EPSILON / 4), { frame: 0, sub: 0 });
  assert.deepEqual(normalizeFrameSub(1_000_000_000, -Number.EPSILON / 4), { frame: 1_000_000_000, sub: 0 });
  assert.deepEqual(normalizeFrameSub(5, 1 - 1e-17), { frame: 6, sub: 0 });
  assert.deepEqual(normalizeFrameSub(5, -0.25), { frame: 4, sub: 0.75 });

  // 与 center / end 快门窗口组合后全部满足不变量
  for (const pos of ['start', 'center', 'end']) {
    const pairs = shutterFrameSamples(12, 180, 8, pos);
    assert.equal(pairs.length, 8);
    for (const pair of pairs) {
      assert.equal(Number.isSafeInteger(pair.frame), true);
      assert.equal(pair.sub >= 0 && pair.sub < 1, true);
      assert.equal(clampShotSample(pair.frame, pair.sub, 24), pair.frame + pair.sub);
    }
  }

  // 确认原 shutterSubs 负相位经过 normalizeFrameSub 后与 shutterFrameSamples 一致
  const rawCenter = shutterSubs(180, 4, 'center');
  assert.deepEqual(
    rawCenter.map((s) => normalizeFrameSub(12, s)),
    shutterFrameSamples(12, 180, 4, 'center'),
  );

  // 非法入参必抛 RangeError，包括整帧偏移与帧号发生大数抵消的情形
  for (const [f, s] of [
    [1.5, 0], [NaN, 0], [0, NaN], [0, Infinity], [0, -Infinity], [Number.MAX_SAFE_INTEGER, 2],
    [Number.MAX_SAFE_INTEGER, -(2 ** 53)], [0, 2 ** 53], [0, -(2 ** 53)],
  ]) {
    assert.throws(() => normalizeFrameSub(f, s), RangeError);
  }
});

test('INV-01: BigInt 有理数 FPS 解析与 30 分钟 24000/1001 & 30000/1001 零漂移换算', () => {
  assert.deepEqual(parseRationalFps('24/1'), { num: 24n, den: 1n });
  assert.deepEqual(parseRationalFps('48/2'), { num: 24n, den: 1n });
  assert.deepEqual(parseRationalFps('24000/1001'), { num: 24000n, den: 1001n });
  assert.deepEqual(parseRationalFps('30000/1001'), { num: 30000n, den: 1001n });
  assert.deepEqual(parseRationalFps(24), { num: 24n, den: 1n });
  assert.deepEqual(parseRationalFps({ num: 60000n, den: 2002n }), { num: 30000n, den: 1001n });

  for (const bad of ['23.976', '0/1', '24/0', '-24/1', '024/1', '', 23.976, 0, -24, NaN, Infinity, null]) {
    assert.throws(() => parseRationalFps(bad), (err) => err instanceof RangeError || err instanceof TypeError);
  }

  const sampleRate = 48000;

  // 1) 24000/1001 @ 48kHz：每帧精确 = 2002 samples，30 分钟 43200 帧（及 43157 帧）零漂移
  for (const frame of [0, 1, 24000, 43157, 43200]) {
    const idx = frameToSampleIndex(frame, '24000/1001', sampleRate);
    assert.equal(idx, frame * 2002);
  }
  assert.deepEqual(frameToRationalSeconds(43200, '24000/1001'), { num: 9009n, den: 5n });
  assert.equal(frameToSeconds(43200, '24000/1001'), 1801.8);
  assert.equal(frameToSeconds(24000, '24000/1001'), 1001);

  // 2) 30000/1001 @ 48kHz：每帧精确 = 1601.6 samples（8008/5），30 分钟 54000 帧与 53946 帧零累积漂移
  assert.equal(frameToSampleIndex(54000, '30000/1001', sampleRate), 86486400);
  assert.deepEqual(frameToRationalSeconds(54000, '30000/1001'), { num: 9009n, den: 5n });
  assert.equal(frameToSeconds(54000, '30000/1001'), 1801.8);
  assert.equal(frameToSeconds(30000, '30000/1001'), 1001);

  // 模拟 30 分钟 10 镜头切分（总计 53946 帧，每镜头非 5 的倍数），验证全局 BigInt 换算误差恒 <= 0.5 sample（< 1 sample）
  const shotLengths = [5394, 5395, 5394, 5395, 5394, 5395, 5394, 5395, 5395, 5395];
  let cursorFrame = 0;
  for (const len of shotLengths) {
    cursorFrame += len;
    const sampleIdx = frameToSampleIndex(cursorFrame, '30000/1001', sampleRate);
    const exactNum = BigInt(cursorFrame) * 1001n * BigInt(sampleRate);
    const diffTwice = exactNum * 2n - BigInt(sampleIdx) * 30000n * 2n;
    const absDiffTwice = diffTwice < 0n ? -diffTwice : diffTwice;
    // |sampleIdx - exact| <= 0.5 sample 等价于 |2 * (exactNum - sampleIdx * den)| <= den
    assert.ok(absDiffTwice <= 30000n, `帧 ${cursorFrame} 采样误差超过 0.5 sample`);
  }
  assert.equal(cursorFrame, 53946);
  // 精确值 53946 * 1001 * 48000 / 30000 = 86399913.6 -> 86399914
  assert.equal(frameToSampleIndex(53946, '30000/1001', sampleRate), 86399914);
  assert.equal(frameToSampleIndex(53946, '30000/1001', sampleRate, 'floor'), 86399913);
  assert.equal(frameToSampleIndex(53946, '30000/1001', sampleRate, 'ceil'), 86399914);
});

test('INV-01: frameToSeconds 子帧与 frameToSampleIndex 非默认采样率、非法舍入及安全整数边界', () => {
  const huge = 10n ** 400n;
  assert.equal(frameToSeconds(huge / 2n, huge), 0.5);
  assert.equal(frameToSeconds(1, 10n ** 310n), 1e-310);
  assert.equal(frameToSeconds(0, { num: huge + 1n, den: huge }, 0.25), 0.25);
  assert.equal(frameToSeconds(1, 1n << 1075n), 0);
  assert.equal(frameToSeconds(3, 1n << 1075n), 2 * Number.MIN_VALUE);
  assert.equal(frameToSeconds(1, { num: huge, den: huge + 1n }, Number.MIN_VALUE), 1);
  assert.ok(Math.abs(frameToSeconds(10, '24/1', 0.25) - 10.25 / 24) < 1e-15);
  assert.ok(Math.abs(frameToSeconds(10, '24/1', -0.25) - 9.75 / 24) < 1e-15);
  assert.ok(Math.abs(frameToSeconds(10, '24000/1001', 0.5) - (10.5 * 1001) / 24000) < 1e-15);
  assert.throws(() => frameToSeconds(0, '24/1', -0.25), RangeError);
  assert.throws(() => frameToSeconds(10n, '24/1', 0.25), TypeError);
  assert.throws(() => frameToSeconds(10, '24/1', NaN), { name: 'RangeError', message: /子帧相位必须是有限数/ });

  assert.equal(frameToSampleIndex(24000, '24000/1001', 44100), 44144100);
  assert.equal(frameToSampleIndex(1, '30000/1001', 96000, 'round'), 3203);
  assert.equal(frameToSampleIndex(1, '30000/1001', 96000, 'floor'), 3203);
  assert.equal(frameToSampleIndex(1, '30000/1001', 96000, 'ceil'), 3204);
  assert.throws(() => frameToSampleIndex(1, '24/1', 44100, 'nearest'), RangeError);

  const maxSafe = BigInt(Number.MAX_SAFE_INTEGER);
  assert.equal(frameToSampleIndex(maxSafe, '1/1', 1), Number.MAX_SAFE_INTEGER);
  assert.throws(() => frameToSampleIndex(maxSafe, '1/1', 2), RangeError);
  assert.throws(() => frameToSampleIndex(maxSafe, '1/1', 48000), RangeError);
});

test('INV-01: createNamedRng 乱序调用确定性逐位一致、流间严格隔离且防 0 撞锁', () => {
  const indices = [0, 1, 2, 7, 15, 63, 128, 1024, 65537, 4294967296 + 9];
  const shuffled = [4294967296 + 9, 128, 0, 65537, 7, 1024, 2, 63, 1, 15];

  const rngA = createNamedRng(42, 'shot01/particles/sparks');
  const rngB = createNamedRng(42, 'shot01/particles/sparks');
  assert.notEqual(rngB.u32At(9), rngB.u32At(2 ** 32 + 9));
  const distractor = createNamedRng(42, 'shot01/particles/smoke');

  // 顺序游标与 u32At / nextAt 逐位一致
  const seqU32 = Array.from({ length: 32 }, () => rngA.u32());
  const seqNext = Array.from({ length: 32 }, (_, i) => rngB.nextAt(i));
  for (let i = 0; i < 32; i++) {
    assert.equal(rngB.u32At(i), seqU32[i]);
    assert.equal(seqNext[i], seqU32[i] / 4294967296);
    assert.ok(seqNext[i] >= 0 && seqNext[i] < 1);
  }

  // 乱序调用穿插其他流，结果与原序逐位一致
  const byOrder = new Map(indices.map((idx) => [idx, rngA.u32At(idx)]));
  const byShuffle = new Map();
  for (const idx of shuffled) {
    distractor.next();
    byShuffle.set(idx, rngB.u32At(idx));
  }
  for (const idx of indices) {
    assert.equal(byShuffle.get(idx), byOrder.get(idx), `index=${idx} 乱序不一致`);
    assert.equal(rngB.nextAt(idx), byOrder.get(idx) / 4294967296);
  }

  // 不同流名与 fork 子流互不相同且完全确定
  assert.notDeepEqual(
    Array.from({ length: 16 }, (_, i) => rngA.u32At(i)),
    Array.from({ length: 16 }, (_, i) => distractor.u32At(i)),
  );
  const child1 = rngA.fork('ember');
  const child2 = createNamedRng(42, 'shot01/particles/sparks/ember');
  assert.deepEqual(
    Array.from({ length: 16 }, (_, i) => child1.u32At(i)),
    Array.from({ length: 16 }, (_, i) => child2.u32At(i)),
  );

  // 防 0 撞锁：seed = 0 / 2147483646 / 2147483647 / 4294967295 互异、非退化、可复现
  const seeds = [0, 2147483646, 2147483647, 4294967295];
  const mappedSeeds = [0, 2147483647, 4294967295].map((s) => safeNoiseSeed(s));
  assert.equal(new Set(mappedSeeds).size, 3);
  assert.ok(mappedSeeds.every((s) => Number.isInteger(s) && s >= 1 && s <= 2147483646));

  const seqs = seeds.map((s) => {
    const r = createNamedRng(s, 'comp/grain');
    return Array.from({ length: 16 }, (_, i) => r.u32At(i));
  });
  for (let i = 0; i < seqs.length; i++) {
    for (let j = i + 1; j < seqs.length; j++) {
      assert.notDeepEqual(seqs[i], seqs[j], `seeds ${seeds[i]} vs ${seeds[j]} 不应碰撞`);
    }
  }
  // seed = 0 不能退化为全 0 或常数序列
  assert.ok(new Set(seqs[0]).size > 12);
  // 再次创建完全可复现
  const replayZero = createNamedRng(0, 'comp/grain');
  assert.deepEqual(Array.from({ length: 16 }, (_, i) => replayZero.u32At(i)), seqs[0]);

  // 对象冻结 & 非法输入拒绝
  assert.throws(() => { rngA.streamName = 'hacked'; }, TypeError);
  assert.throws(() => createNamedRng(-1, 'a'), RangeError);
  assert.throws(() => createNamedRng(4294967296, 'a'), RangeError);
  assert.throws(() => createNamedRng(1, ''), RangeError);
  assert.throws(() => createNamedRng(1, 123), TypeError);
  assert.throws(() => rngA.u32At(-1), RangeError);
  assert.throws(() => rngA.u32At(1.5), RangeError);
});

test('INV-01: beiming/kernel/eval/{time,interp}.mjs 薄转发兼容校验', () => {
  assert.deepEqual(legacyNormalizeFrameSub(10, -Number.EPSILON / 4), { frame: 10, sub: 0 });
  assert.equal(legacyFrameToSampleIndex(43200, '24000/1001', 48000), 86486400);

  // 旧入口默认维持既有末帧 hold 兼容契约，显式传 extrapolate 则启用外推
  const track = [[0, 0, 0], [4, 8, 12]];
  assert.deepEqual(legacyInterpVec3(track, 1, 0.25, 2), [4, 8, 12]);
  assert.deepEqual(legacyInterpVec3(track, 1, 0.25, 2, { boundary: 'extrapolate' }), [5, 10, 15]);

  const qTrack = [[0, 0, 0, 1], [0, 0, Math.sin(Math.PI / 8), Math.cos(Math.PI / 8)]];
  assert.deepEqual(legacyInterpQuat(qTrack, 1, 0.25, 2), qTrack[1]);
  const qExtrap = legacyInterpQuat(qTrack, 1, 0.25, 2, { boundary: 'extrapolate' });
  const qTarget = [0, 0, Math.sin((1.25 * Math.PI) / 8), Math.cos((1.25 * Math.PI) / 8)];
  assert.ok(quatAngleDiff(qExtrap, qTarget) < 1e-12);

  // slerpQuat 保持既有契约
  assert.throws(() => slerpQuat([0, 0, 0, 1], [0, 0, 0, 1], 1.1), RangeError);
});
