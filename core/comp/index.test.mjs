import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  alphaOver,
  alphaOverToSrgb8Buffer,
  createCompPool,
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

test('扁平非对称矩形保留 HDR，透明背景清除前一帧', () => {
  const width = 4, height = 2;
  const compositor = createCompositor({ width, height });
  try {
    const rgba = [2.5, 1.5, 0.5, 0.5];
    const spec = { width, height, background: [0, 0, 0, 1] };
    const viaRect = compositor.composite({ ...spec, layers: [{ rgba, rect: [2, 1, 4, 2] }] });
    const viaFlat = compositor.composite({ ...spec, layers: [{ rgba, x0: 2, y0: 1, x1: 4, y1: 2 }] });
    assert.deepEqual(viaFlat, viaRect);
    assert.deepEqual(Array.from(viaFlat.subarray(20, 28)), [0, 0, 0, 255, 255, 225, 137, 255]);
    const zeroOriginRect = compositor.composite({ ...spec, layers: [{ rgba, rect: [0, 0, 2, 1] }] });
    const zeroOriginFlat = compositor.composite({ ...spec, layers: [{ rgba, x0: 0, y0: 0, x1: 2, y1: 1 }] });
    assert.deepEqual(zeroOriginFlat, zeroOriginRect);
    assert.deepEqual(Array.from(zeroOriginFlat.subarray(0, 12)), [255, 225, 137, 255, 255, 225, 137, 255, 0, 0, 0, 255]);
    const clear = compositor.composite({ width, height, background: [0, 0, 0, 0] });
    assert.deepEqual(clear, new Uint8Array(width * height * 4));
  } finally {
    compositor.dispose();
  }
});

test('createCompositor 扁平矩形与 rect 冲突或缺字段 Fail-Closed', () => {
  const compositor = createCompositor({ width: 2, height: 2 });
  assert.throws(
    () => compositor.composite({
      width: 2,
      height: 2,
      layers: [{ rgba: [1, 1, 1, 1], rect: [0, 0, 2, 2], x0: 0, y0: 0, x1: 2, y1: 1 }],
    }),
    (error) => error.code === 'INVALID_ARGUMENT',
  );
  assert.throws(
    () => compositor.composite({ width: 2, height: 2, layers: [{ rgba: [1, 1, 1, 1], x0: 0, y0: 0, x1: 2 }] }),
    (error) => error.code === 'INVALID_ARGUMENT',
  );
  assert.throws(
    () => compositor.composite({ width: 2, height: 2, layers: [{ rgba: [1, 1, 1, 1] }] }),
    (error) => error.code === 'INVALID_ARGUMENT',
  );
});

test('createCompositor 连续两帧返回独立缓冲且异常帧不污染下一帧', () => {
  const compositor = createCompositor({ width: 2, height: 2 });
  const spec = { width: 2, height: 2, background: [0, 0, 0, 1], layers: [{ rgba: [1, 0, 0, 1], rect: [0, 0, 2, 2] }] };
  const first = compositor.composite(spec);
  const second = compositor.composite(spec);
  assert.notEqual(first, second);
  first.fill(0);
  assert.deepEqual([...second.subarray(0, 4)], [255, 0, 0, 255]);

  assert.throws(
    () => compositor.composite({ width: 2, height: 2, layers: [{ rgba: [1, 1, 1, 1], rect: [0, 0, 3, 2] }] }),
    (error) => error.code === 'INVALID_ARGUMENT',
  );
  const after = compositor.composite(spec);
  assert.deepEqual([...after.subarray(0, 4)], [255, 0, 0, 255]);
});

test('createCompositor 入参与 compositeBuffers 严格校验', () => {
  assert.throws(() => createCompositor(null), (error) => error instanceof Error && error.code === 'INVALID_ARGUMENT' && error.path === '/');
  assert.throws(() => createCompositor([]), (error) => error.code === 'INVALID_ARGUMENT');
  assert.throws(() => createCompositor({ width: 2, height: 2, simd: 'false' }), (error) => error.code === 'INVALID_ARGUMENT' && error.path === '/simd');

  const compositor = createCompositor({ width: 4, height: 4 });
  const smallF32 = new Float32Array(16);
  const fullF32 = new Float32Array(64);
  const smallU8 = new Uint8Array(16);
  assert.throws(() => compositor.compositeBuffers(smallF32, fullF32), (error) => error.code === 'INVALID_ARGUMENT' && error.path === '/base');
  assert.throws(() => compositor.compositeBuffers(fullF32, smallF32), (error) => error.code === 'INVALID_ARGUMENT' && error.path === '/overlay');
  assert.throws(() => compositor.compositeBuffers(fullF32, fullF32, smallU8), (error) => error.code === 'INVALID_ARGUMENT' && error.path === '/out');
});

test('createCompositor 图层 alpha 越界与 NaN 分别 Fail-Closed', () => {
  const compositor = createCompositor({ width: 2, height: 2 });
  for (const alpha of [-0.5, 2]) {
    assert.throws(
      () => compositor.composite({ width: 2, height: 2, layers: [{ rgba: [1, 1, 1, alpha], rect: [0, 0, 2, 2] }] }),
      (error) => error.code === 'INVALID_ARGUMENT' && error.path === '/layers/0/rgba/3',
    );
  }
  assert.throws(
    () => compositor.composite({ width: 2, height: 2, layers: [{ rgba: [1, 1, 1, NaN], rect: [0, 0, 2, 2] }] }),
    (error) => error.code === 'VERIFY_PIXEL_NON_FINITE',
  );
});

test('createCompositor 1080p 整帧合成耗时实测', () => {
  const width = 1920;
  const height = 1080;
  const compositor = createCompositor({ width, height });
  const layers = [
    { rgba: [0.2, 0.3, 0.4, 0.9], rect: [0, 0, 1920, 1080] },
    { rgba: [1, 1, 1, 0.5], rect: [100, 100, 1820, 980] },
  ];
  const began = performance.now();
  const out = compositor.composite({ width, height, background: [0, 0, 0, 1], layers });
  const ms = performance.now() - began;
  assert.equal(out.length, width * height * 4);
  console.log(`[perf] createCompositor 1080p 整帧合成：${ms.toFixed(1)} ms（${(1000 / Math.max(ms, 0.001)).toFixed(1)} fps）`);
});

test('createCompositor 与缓冲区原语对非法 pool Fail-Closed', () => {
  for (const badPool of [{ active: true }, {}, true, false, 0, 123, 'pool', []]) {
    assert.throws(
      () => createCompositor({ width: 2, height: 2, pool: badPool }),
      (error) => error.name === 'CoreError' && error.code === 'INVALID_ARGUMENT' && error.path === '/pool',
    );
  }
  const f32 = new Float32Array([0, 0, 0, 1]);
  const u8 = new Uint8Array(4);
  for (const badPool of [{ active: true }, 123, {}]) {
    assert.throws(() => alphaOver(f32, f32, new Float32Array(4), { pool: badPool }), (error) => error.code === 'usage.bad-argument');
    assert.throws(() => encodeSrgb8Buffer(f32, u8, { pool: badPool }), (error) => error.code === 'usage.bad-argument');
    assert.throws(() => alphaOverToSrgb8Buffer(f32, f32, u8, { pool: badPool }), (error) => error.code === 'usage.bad-argument');
  }
  const pool = createCompPool({ threads: 1, arenaBytes: 262144 });
  const compositor = createCompositor({ width: 2, height: 2, pool });
  try {
    const out = compositor.composite({
      width: 2,
      height: 2,
      background: [0, 0, 0, 1],
      layers: [{ rgba: [1, 1, 1, 0.5], rect: [0, 0, 2, 2] }],
    });
    assert.ok(Math.abs(out[0] - 188) <= 1);
  } finally {
    compositor.dispose();
    pool.close();
  }
});

test('createCompositor 扁平矩形非整数坐标报错 path 指向具体字段', () => {
  const compositor = createCompositor({ width: 4, height: 4 });
  try {
    const cases = [
      [{ x0: 0.5, y0: 0, x1: 2, y1: 2 }, '/layers/0/x0'],
      [{ x0: 0, y0: '0', x1: 2, y1: 2 }, '/layers/0/y0'],
      [{ x0: 0, y0: 0, x1: Number.NaN, y1: 2 }, '/layers/0/x1'],
      [{ x0: 0, y0: 0, x1: 2, y1: 1.5 }, '/layers/0/y1'],
    ];
    for (const [rectFields, expectedPath] of cases) {
      assert.throws(
        () => compositor.composite({ width: 4, height: 4, layers: [{ rgba: [1, 1, 1, 1], ...rectFields }] }),
        (error) => error.name === 'CoreError' && error.code === 'INVALID_ARGUMENT' && error.path === expectedPath,
      );
    }
    assert.throws(
      () => compositor.composite({
        width: 4,
        height: 4,
        layers: [
          { rgba: [1, 0, 0, 1], x0: 0, y0: 0, x1: 2, y1: 2 },
          { rgba: [0, 1, 0, 1], x0: 0, y0: 0, x1: 2.5, y1: 2 },
        ],
      }),
      (error) => error.name === 'CoreError' && error.code === 'INVALID_ARGUMENT' && error.path === '/layers/1/x1',
    );
  } finally {
    compositor.dispose();
  }
});
