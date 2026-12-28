// PR-E2：grainStart 防缓存雪崩 + extensions['beiming.look'] 多层线性合成与三级调色硬验收测试。
// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import {
  LOOK_BLEND_MODES,
  applyGradeLinearRgba,
  applyLookStack,
  bakeLut1D,
  blendLinearRgba,
  createCompositor,
} from './index.mjs';
import { addFrameNoise, frameNoise, noiseValue, resolveGrainFrame } from './noise.mjs';

const sha256 = (view) => crypto.createHash('sha256').update(Buffer.from(view.buffer, view.byteOffset, view.byteLength)).digest('hex');

// ── 1) grainStart 防缓存雪崩 ──────────────────────────────────────────────────
test('PR-E2 grainStart：缺省 0 与旧调用 100% 逐像素一致；删前序镜头后后续镜头噪点逐像素完全一致', () => {
  const seed = 20261229;
  const pixels = 64;
  // 缺省 grainStart = 0 与旧调用逐像素一致
  assert.deepEqual(frameNoise(seed, 5, pixels), frameNoise(seed, 5, pixels, { grainStart: 0 }));
  assert.equal(noiseValue(seed, 5, 17), noiseValue(seed, 5, 17, { grainStart: 0 }));

  // 场景：Shot 1 (24 帧) + Shot 2 (48 帧, grainStart=48)；删除 Shot 1 后 Shot 2 本地帧号仍按 grainStart=48 采样
  const extCut = { 'beiming.cut': { sourceStart: 12, sourceTotal: 120, grainStart: 48, sharedClockId: 'clk_main', cutMode: 'hard' } };
  for (const localFrame of [0, 7, 23, 47]) {
    const beforeDelete = frameNoise(seed, localFrame, pixels, { strength: 0.08, grainStart: 48 });
    const afterDeleteViaExt = frameNoise(seed, localFrame, pixels, { strength: 0.08, extensions: extCut });
    const directAbsolute = frameNoise(seed, 48 + localFrame, pixels, { strength: 0.08 });
    assert.deepEqual(afterDeleteViaExt, beforeDelete, `删除前序镜头后第 ${localFrame} 帧噪点必须逐像素一致`);
    assert.deepEqual(beforeDelete, directAbsolute, `grainStart 偏移必须等价于绝对帧号 48 + ${localFrame}`);
    // 若删掉 grainStart 偏移（退回 0），噪点必不相等（防空真）
    const withoutOffset = frameNoise(seed, localFrame, pixels, { strength: 0.08 });
    assert.notDeepEqual(beforeDelete, withoutOffset, 'grainStart=48 必须与 grainStart=0 产生不同噪点');
    // addFrameNoise 与 noiseValue 同口径
    const p1 = new Float32Array(pixels).fill(0.5);
    const p2 = new Float32Array(pixels).fill(0.5);
    addFrameNoise(p1, seed, localFrame, { strength: 0.08, extensions: extCut });
    addFrameNoise(p2, seed, 48 + localFrame, { strength: 0.08 });
    assert.deepEqual(p1, p2);
    assert.equal(noiseValue(seed, localFrame, 3, { extensions: extCut }), noiseValue(seed, 48 + localFrame, 3));
  }
});

test('PR-E2 grainStart 负测：负数/浮点/NaN/Infinity/溢出/非数字一律 fail-closed', () => {
  const badValues = [-1, -100, 1.5, NaN, Infinity, -Infinity, '48', null, {}, Number.MAX_SAFE_INTEGER + 1];
  for (const grainStart of badValues) {
    assert.throws(() => resolveGrainFrame(0, { grainStart }), { code: 'usage.bad-argument' }, `非法 grainStart=${String(grainStart)} 必拒`);
    assert.throws(() => frameNoise(7, 0, 16, { grainStart }), { code: 'usage.bad-argument' });
    assert.throws(() => noiseValue(7, 0, 0, { grainStart }), { code: 'usage.bad-argument' });
    assert.throws(
      () => frameNoise(7, 0, 16, { extensions: { 'beiming.cut': { grainStart } } }),
      { code: 'usage.bad-argument' },
    );
  }
  // grainStart + frameIndex 安全整数溢出必拒
  assert.throws(() => resolveGrainFrame(1, { grainStart: Number.MAX_SAFE_INTEGER }), { code: 'usage.bad-argument' });
  assert.throws(() => frameNoise(7, 10, 8, { grainStart: Number.MAX_SAFE_INTEGER - 5 }), { code: 'usage.bad-argument' });
});

// ── 2) extensions['beiming.look'] 多层合成 + 三级 grade + raw: true ────────────
test('PR-E2 beiming.look：多层按顺序合成（5 种 blendMode）+ CDL/三级 grade + LUT + raw:true 直通', () => {
  assert.deepEqual(LOOK_BLEND_MODES, ['normal', 'add', 'multiply', 'screen', 'overlay']);
  const base = new Float32Array([0.4, 0.3, 0.2, 1.0, 0.7, 0.5, 0.1, 1.0]);
  const layerA = new Float32Array([0.2, 0.4, 0.6, 1.0, 0.2, 0.4, 0.6, 1.0]);
  const layerB = new Float32Array([0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5]);

  // 逐一验证 5 种 blendMode 确定性数学
  for (const blendMode of LOOK_BLEND_MODES) {
    const out = blendLinearRgba(base, layerA, undefined, { opacity: 0.5, blendMode });
    assert.equal(out.length, base.length);
    assert.ok(out.every(Number.isFinite));
  }
  // 顺序敏感性：先 add 再 multiply !== 先 multiply 再 add
  const resolver = new Map([['fx/a.mjs', layerA], ['fx/b.mjs', layerB]]);
  const orderAB = applyLookStack(base, {
    layers: [
      { module: 'fx/a.mjs', opacity: 0.6, blendMode: 'add' },
      { module: 'fx/b.mjs', opacity: 0.8, blendMode: 'multiply' },
    ],
  }, { resolveLayer: resolver });
  const orderBA = applyLookStack(base, {
    layers: [
      { module: 'fx/b.mjs', opacity: 0.8, blendMode: 'multiply' },
      { module: 'fx/a.mjs', opacity: 0.6, blendMode: 'add' },
    ],
  }, { resolveLayer: resolver });
  assert.notDeepEqual(orderAB, orderBA, 'layers[] 必须按声明顺序合成');

  // linear 3-way lift/gamma/gain 调色
  const gradedCdl = applyGradeLinearRgba(base, {
    lift: [0.02, 0.0, -0.01],
    gamma: [1.1, 1.0, 0.9],
    gain: [1.2, 1.0, 0.8],
  });
  assert.notDeepEqual(gradedCdl, base);
  assert.equal(gradedCdl[3], 1.0, 'alpha 通道保持不变');

  // 三级 pre / look / post + 安全 LUT 路径
  const lut = bakeLut1D((x) => Math.min(1, Math.max(0, x * 0.9 + 0.05)), { size: 256, lo: 0, hi: 1 });
  const graded3 = applyLookStack(base, {
    'beiming.look': {
      layers: [{ module: 'fx/a.mjs', opacity: 0.4, blendMode: 'screen', params: { radius: 4 } }],
      grade: {
        pre: { exposure: 0.25 },
        look: { contrast: 1.15, saturation: 1.1, lut: 'luts/film-soft.cube' },
        post: { lift: [0.01, 0.01, 0.01], gain: [0.98, 1.0, 1.02] },
      },
    },
  }, { resolveLayer: resolver, resolveLut: (p) => (p === 'luts/film-soft.cube' ? lut : null) });
  assert.notDeepEqual(graded3, base);
  assert.ok(graded3.every(Number.isFinite));

  // raw: true 确定性直通：跳过所有 layers 与 grade，像素逐比特不变
  const rawPass = applyLookStack(base, {
    layers: [{ module: 'fx/a.mjs', opacity: 0.9, blendMode: 'add' }],
    grade: { gain: [2, 2, 2] },
    raw: true,
  }, { resolveLayer: () => { throw new Error('raw:true 不得调用 resolveLayer'); } });
  assert.deepEqual(rawPass, base, 'raw: true 必须逐像素直通原帧');

  // createCompositor 集成：无 beiming.look 时像素哈希 100% 不变；raw:true 与无扩展像素哈希一致
  const comp = createCompositor({ width: 4, height: 4, simd: false });
  try {
    const specBase = { width: 4, height: 4, background: [0.2, 0.3, 0.4, 1], layers: [{ rgba: [0.8, 0.2, 0.1, 0.5], rect: [0, 0, 2, 2] }] };
    const hashBase = sha256(comp.composite(specBase));
    const hashNoLook = sha256(comp.composite({ ...specBase, extensions: {} }));
    const hashRaw = sha256(comp.composite({
      ...specBase,
      extensions: { 'beiming.look': { layers: [{ module: 'fx/glow.mjs', opacity: 1, blendMode: 'add' }], grade: { gain: [3, 3, 3] }, raw: true } },
    }));
    const hashGraded = sha256(comp.composite({
      ...specBase,
      extensions: { 'beiming.look': { layers: [{ module: 'fx/glow.mjs', opacity: 0.5, blendMode: 'add' }], grade: { gain: [1.5, 1.2, 0.9] } } },
      resolveLayer: () => new Float32Array(4 * 4 * 4).fill(0.1).map((v, i) => (i % 4 === 3 ? 1 : v)),
    }));
    assert.equal(hashNoLook, hashBase, '无 beiming.look 时像素哈希必须 100% 不变');
    assert.equal(hashRaw, hashBase, 'raw: true 在合成器中必须与无外观直通哈希一致');
    assert.notEqual(hashGraded, hashBase, '开启 layers + grade 后像素哈希必须变化');
  } finally {
    comp.dispose();
  }
});

test('PR-E2 beiming.look 负测：非法 blendMode / opacity / 原型键 / 路径逃逸 / 非法 grade 一律 fail-closed', () => {
  const base = new Float32Array([0.5, 0.5, 0.5, 1.0]);
  const layer = new Float32Array([0.2, 0.2, 0.2, 1.0]);
  const resolver = new Map([['fx/ok.mjs', layer]]);

  // 未知 blendMode 与越界 opacity
  assert.throws(() => applyLookStack(base, { layers: [{ module: 'fx/ok.mjs', blendMode: 'difference' }] }, { resolveLayer: resolver }), { code: 'INVALID_ARGUMENT' });
  for (const opacity of [-0.01, 1.01, NaN, Infinity, '0.5']) {
    assert.throws(() => applyLookStack(base, { layers: [{ module: 'fx/ok.mjs', opacity }] }, { resolveLayer: resolver }), { code: 'INVALID_ARGUMENT' });
  }
  // 路径逃逸（module 与 grade.look.lut）
  const winDrivePath = `${String.fromCharCode(67)}:${String.fromCharCode(92)}lut.cube`;
  for (const badPath of ['../secret.cube', '/etc/passwd', winDrivePath, 'luts//a.cube', 'luts/a b.cube', 'luts/\0x.cube']) {
    assert.throws(() => applyLookStack(base, { layers: [{ module: badPath }] }, { resolveLayer: resolver }), { code: 'INVALID_ARGUMENT' });
    assert.throws(() => applyGradeLinearRgba(base, { look: { lut: badPath } }, undefined, { resolveLut: () => null }), { code: 'INVALID_ARGUMENT' });
  }
  // 原型链保留键防御（JSON.parse 构造真实 own "__proto__" / "constructor"）
  const protoParams = JSON.parse('{"__proto__": {"polluted": 1}}');
  assert.throws(() => applyLookStack(base, { layers: [{ module: 'fx/ok.mjs', params: protoParams }] }, { resolveLayer: resolver }), { code: 'INVALID_ARGUMENT' });
  const protoGrade = JSON.parse('{"constructor": {"x": 1}, "gain": [1, 1, 1]}');
  assert.throws(() => applyGradeLinearRgba(base, protoGrade), { code: 'INVALID_ARGUMENT' });
  // 非法 grade 数值（gamma <= 0 / NaN / 未知字段 / 混用顶层字段）
  assert.throws(() => applyGradeLinearRgba(base, { gamma: [0, 1, 1] }), { code: 'INVALID_ARGUMENT' });
  assert.throws(() => applyGradeLinearRgba(base, { gamma: [-1, 1, 1] }), { code: 'INVALID_ARGUMENT' });
  assert.throws(() => applyGradeLinearRgba(base, { gain: [NaN, 1, 1] }), { code: 'INVALID_ARGUMENT' });
  assert.throws(() => applyGradeLinearRgba(base, { lift: [2, 0, 0] }), { code: 'INVALID_ARGUMENT' });
  assert.throws(() => applyGradeLinearRgba(base, { pre: { unknownKey: 1 } }), { code: 'INVALID_ARGUMENT' });
  // 非有限像素 fail-closed
  assert.throws(() => blendLinearRgba(new Float32Array([NaN, 0, 0, 1]), layer), { code: 'VERIFY_PIXEL_NON_FINITE' });
});
