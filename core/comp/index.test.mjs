import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  alphaOverToSrgb8Buffer,
  createCompositor,
  encodeSrgb8,
  encodeSrgb8Buffer,
  encodeSrgb8Scalar,
  premultiply,
  unpremultiply,
} from './index.mjs';

test('标量 encodeSrgb8 与整帧 encodeSrgb8Buffer 签名不互相覆盖', () => {
  assert.notEqual(encodeSrgb8, encodeSrgb8Buffer, '标量回退不得被数组版覆盖');
  assert.equal(encodeSrgb8(0.5), 188);
  assert.equal(encodeSrgb8(0), 0);
  assert.equal(encodeSrgb8(1), 255);

  const out = new Uint8Array(4);
  encodeSrgb8Buffer(new Float32Array([0.5, 0.5, 0.5, 1]), out);
  assert.equal(out[0], 188);
  assert.equal(out[3], 255);

  const scalarOut = new Uint8Array(4);
  encodeSrgb8Scalar(new Float32Array([0.5, 0.5, 0.5, 1]), scalarOut);
  assert.equal(scalarOut[0], 188);
  assert.equal(scalarOut[3], 255);
});

test('createCompositor 纯黑叠半透纯白输出 sRGB 码值 188±1', () => {
  const compositor = createCompositor({ width: 2, height: 2 });
  const out = compositor.composite({
    width: 2,
    height: 2,
    background: [0, 0, 0, 1],
    layers: [{ rgba: [1, 1, 1, 0.5], rect: [0, 0, 2, 2] }],
  });
  assert.equal(out.length, 16);
  for (let i = 0; i < 16; i += 4) {
    assert.ok(Math.abs(out[i] - 188) <= 1, `R=${out[i]}`);
    assert.ok(Math.abs(out[i + 1] - 188) <= 1, `G=${out[i + 1]}`);
    assert.ok(Math.abs(out[i + 2] - 188) <= 1, `B=${out[i + 2]}`);
    assert.equal(out[i + 3], 255);
  }
});

test('createCompositor 标量回退 simd=false 保持同一 188 不变量', () => {
  const compositor = createCompositor({ width: 2, height: 2, simd: false });
  const out = compositor.composite({
    width: 2,
    height: 2,
    background: [0, 0, 0, 1],
    layers: [{ rgba: [1, 1, 1, 0.5], rect: [0, 0, 2, 2] }],
  });
  assert.ok(Math.abs(out[0] - 188) <= 1);
  assert.equal(out[3], 255);
});

test('createCompositor 多矩形层按序叠加且边缘像素正确', () => {
  const compositor = createCompositor({ width: 4, height: 4 });
  const out = compositor.composite({
    width: 4,
    height: 4,
    background: [0, 0, 0, 1],
    layers: [
      { rgba: [1, 0, 0, 1], rect: [0, 0, 2, 4] },
      { rgba: [0, 1, 0, 1], rect: [2, 0, 4, 4] },
    ],
  });
  // 左上角是左半红色矩形，右上角是右半绿色矩形。
  assert.deepEqual([...out.subarray(0, 4)], [255, 0, 0, 255]);
  assert.deepEqual([...out.subarray(8, 12)], [0, 255, 0, 255]);
});

test('createCompositor 半透白叠不透红保持直通 alpha 语义', () => {
  const compositor = createCompositor({ width: 2, height: 2 });
  const out = compositor.composite({
    width: 2,
    height: 2,
    background: [1, 0, 0, 1],
    layers: [{ rgba: [1, 1, 1, 0.5], rect: [0, 0, 1, 1] }],
  });
  // 左上角像素：半透白叠不透红。
  assert.equal(out[0], 255);
  assert.ok(Math.abs(out[1] - 188) <= 1, `G=${out[1]}`);
  assert.ok(Math.abs(out[2] - 188) <= 1, `B=${out[2]}`);
  assert.equal(out[3], 255);
  // 其余像素仍是纯红背景。
  assert.deepEqual([...out.subarray(4, 8)], [255, 0, 0, 255]);
});

test('createCompositor 尺寸与入参严格校验', () => {
  assert.throws(() => createCompositor({ width: 3, height: 2 }), (error) => error.code === 'INVALID_ARGUMENT');
  assert.throws(() => createCompositor({ width: 0, height: 2 }), (error) => error.code === 'INVALID_ARGUMENT');
  assert.throws(() => createCompositor({ width: 8193, height: 2 }), (error) => error.code === 'INVALID_ARGUMENT');
  assert.throws(() => createCompositor({ width: 2.5, height: 2 }), (error) => error.code === 'INVALID_ARGUMENT');

  const compositor = createCompositor({ width: 2, height: 2 });
  assert.throws(() => compositor.composite({ width: 4, height: 2 }), (error) => error.code === 'INVALID_ARGUMENT');
  assert.throws(() => compositor.composite({ width: 2, height: 2, background: [0, 0, 0, 2] }), (error) => error.code === 'INVALID_ARGUMENT');
  assert.throws(() => compositor.composite({ width: 2, height: 2, background: [0, 0, 0] }), (error) => error.code === 'INVALID_ARGUMENT');
  assert.throws(() => compositor.composite({ width: 2, height: 2, layers: 'x' }), (error) => error.code === 'INVALID_ARGUMENT');
  assert.throws(
    () => compositor.composite({ width: 2, height: 2, layers: [{ rgba: [1, 1, 1, 1], rect: [0, 0, 3, 2] }] }),
    (error) => error.code === 'INVALID_ARGUMENT',
  );
  assert.throws(
    () => compositor.composite({ width: 2, height: 2, layers: [{ rgba: [1, 1, 1, 1], rect: [1, 0, 1, 2] }] }),
    (error) => error.code === 'INVALID_ARGUMENT',
  );
});

test('createCompositor NaN/Infinity Fail-Fast 抛 VERIFY_PIXEL_NON_FINITE', () => {
  const compositor = createCompositor({ width: 2, height: 2 });
  assert.throws(
    () => compositor.composite({ width: 2, height: 2, background: [NaN, 0, 0, 1] }),
    (error) => error.code === 'VERIFY_PIXEL_NON_FINITE',
  );
  assert.throws(
    () => compositor.composite({ width: 2, height: 2, background: [0, 0, 0, NaN] }),
    (error) => error.code === 'VERIFY_PIXEL_NON_FINITE',
  );
  assert.throws(
    () => compositor.composite({ width: 2, height: 2, layers: [{ rgba: [0, 0, 0, Infinity], rect: [0, 0, 2, 2] }] }),
    (error) => error.code === 'VERIFY_PIXEL_NON_FINITE',
  );
  assert.throws(
    () => compositor.composite({ width: 2, height: 2, layers: [{ rgba: [0, -Infinity, 0, 1], rect: [0, 0, 2, 2] }] }),
    (error) => error.code === 'VERIFY_PIXEL_NON_FINITE',
  );
  const okBase = new Float32Array(16);
  const nanOverlay = new Float32Array(16);
  nanOverlay[0] = Number.NaN;
  assert.throws(
    () => compositor.compositeBuffers(okBase, nanOverlay),
    (error) => error.code === 'VERIFY_PIXEL_NON_FINITE',
  );
  const infOverlay = new Float32Array(16);
  infOverlay[1] = Number.POSITIVE_INFINITY;
  assert.throws(
    () => compositor.compositeBuffers(okBase, infOverlay),
    (error) => error.code === 'VERIFY_PIXEL_NON_FINITE',
  );
});

test('createCompositor dispose 后禁止继续合成', () => {
  const compositor = createCompositor({ width: 2, height: 2 });
  compositor.dispose();
  assert.throws(() => compositor.composite({ width: 2, height: 2 }), (error) => error.code === 'INVALID_STATE');
  assert.throws(
    () => compositor.compositeBuffers(new Float32Array(16), new Float32Array(16)),
    (error) => error.code === 'INVALID_STATE',
  );
  compositor.dispose();
});

test('createCompositor compositeBuffers 直调预乘 Alpha-Over 编码', () => {
  const compositor = createCompositor({ width: 2, height: 2 });
  const base = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1]);
  const overlay = new Float32Array([0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5]);
  const out = compositor.compositeBuffers(base, overlay);
  assert.ok(out instanceof Uint8Array);
  assert.equal(out.length, 16);
  assert.equal(out[0], 188);
  assert.equal(out[3], 255);

  const given = new Uint8Array(16);
  assert.equal(compositor.compositeBuffers(base, overlay, given), given);
  assert.equal(given[0], 188);
});

test('createCompositor 复用预乘与编码原语', () => {
  const straight = new Float32Array([0.5, 0.5, 0.5, 0.5]);
  const premultiplied = premultiply(straight);
  assert.deepEqual([...premultiplied], [0.25, 0.25, 0.25, 0.5]);
  const roundTrip = unpremultiply(premultiplied);
  assert.ok(Math.abs(roundTrip[0] - 0.5) < 1e-6);

  const base = new Float32Array([0, 0, 0, 1]);
  const overlay = new Float32Array([0.5, 0.5, 0.5, 0.5]);
  const out = new Uint8Array(4);
  assert.equal(alphaOverToSrgb8Buffer(base, overlay, out), out);
  assert.equal(out[0], 188);
});

test('createCompositor 1080p 整帧合成耗时实测与像素不变量验证', () => {
  const width = 1920;
  const height = 1080;
  const compositor = createCompositor({ width, height });
  const spec = {
    width,
    height,
    background: [0, 0, 0, 1],
    layers: [{ rgba: [1, 1, 1, 0.5], rect: [0, 0, width, height] }],
  };
  // 预热一次后取 3 帧平均耗时，并验证 1080p 输出维持 188±1 线性合成不变量。
  compositor.composite(spec);
  const runs = 3;
  const began = performance.now();
  let out;
  for (let i = 0; i < runs; i++) out = compositor.composite(spec);
  const ms = (performance.now() - began) / runs;
  assert.equal(out.length, width * height * 4);
  assert.ok(Math.abs(out[0] - 188) <= 1, `1080p 首像素 R=${out[0]}`);
  assert.equal(out[3], 255);
  assert.ok(Number.isFinite(ms) && ms >= 0);
  compositor.dispose();
  console.log(`[perf] createCompositor 1080p 整帧合成（3 帧均值）：${ms.toFixed(2)} ms/帧（${(1000 / Math.max(ms, 0.001)).toFixed(1)} fps）`);
});
