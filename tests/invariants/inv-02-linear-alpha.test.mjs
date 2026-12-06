// INV-02 硬门：线性光预乘合成 & 非有限像素 Fail-Fast（BM-SPEC-2026-CORE-02 §4.2）。
// 三条断言：NaN / Infinity 必抛 VERIFY_PIXEL_NON_FINITE；极小 alpha=1e-4 解预乘无白边；
// 线性 0.5 白叠纯黑输出 sRGB 码值严格 188 ± 1。
import assert from 'node:assert/strict';
import test from 'node:test';
import { alphaOver, alphaOverToSrgb8, encodeSrgb8, premultiply, unpremultiply } from '../../core/comp/alpha-over.mjs';
import { CompInvariantError, PIXEL_NON_FINITE } from '../../core/comp/errors.mjs';
import { bakeSrgbLut, srgbEncode } from '../../core/comp/lut.mjs';

const isPixelNonFinite = (e) => e instanceof CompInvariantError && e.code === PIXEL_NON_FINITE;

test('INV-02a：注入 NaN / +Infinity / −Infinity 一律抛 VERIFY_PIXEL_NON_FINITE', () => {
  const good = Float32Array.from([0.2, 0.4, 0.6, 1]);
  const cases = [
    ['底图 R', () => alphaOver(Float32Array.from([Number.NaN, 0, 0, 1]), good, new Float32Array(4))],
    ['底图 G', () => alphaOver(Float32Array.from([0, Infinity, 0, 1]), good, new Float32Array(4))],
    ['底图 B', () => alphaOver(Float32Array.from([0, 0, -Infinity, 1]), good, new Float32Array(4))],
    ['底图 A', () => alphaOver(Float32Array.from([0, 0, 0, Number.NaN]), good, new Float32Array(4))],
    ['叠加层 R', () => alphaOver(good, Float32Array.from([Number.NaN, 0, 0, 1]), new Float32Array(4))],
    ['叠加层 A', () => alphaOver(good, Float32Array.from([0, 0, 0, Infinity]), new Float32Array(4))],
    ['编码', () => encodeSrgb8(Float32Array.from([0, 0, 0, Number.NaN]), new Uint8Array(4))],
    ['预乘', () => premultiply(Float32Array.from([0, 0, 0, -Infinity]))],
    ['解预乘', () => unpremultiply(Float32Array.from([0, 0, 0, Number.NaN]))],
  ];
  for (const [what, run] of cases) {
    assert.throws(run, isPixelNonFinite, `${what} 应当抛 ${PIXEL_NON_FINITE}`);
  }
  // 错误对象带得动定位信息：像素下标与通道名。
  try {
    alphaOver(good, Float32Array.from([0, 0, Number.NaN, 1]), new Float32Array(4));
    assert.fail('应当抛错');
  } catch (e) {
    assert.equal(e.code, PIXEL_NON_FINITE);
    assert.deepEqual([e.detail.index, e.detail.channel], [0, 'B']);
  }
});

test('INV-02d：预乘 / 解预乘必须强验 R/G/B/A 四路，a === 0 也不能静默归零', () => {
  const badValues = [Number.NaN, Infinity, -Infinity];
  const names = ['R', 'G', 'B', 'A'];
  for (const alpha of [0, 1, 0.5]) {
    for (let ch = 0; ch < 4; ch++) {
      for (const bad of badValues) {
        const px = [0.25, 0.25, 0.25, alpha];
        px[ch] = bad;
        for (const [what, fn] of [['预乘', premultiply], ['解预乘', unpremultiply]]) {
          try {
            fn(Float32Array.from(px));
            assert.fail(`${what} alpha=${alpha} ${names[ch]}=${bad} 应当报错`);
          } catch (e) {
            assert.ok(isPixelNonFinite(e), `${what} alpha=${alpha} ${names[ch]}=${bad}：${e}`);
            assert.deepEqual([e.detail.index, e.detail.channel], [0, names[ch]]);
          }
        }
      }
    }
  }
  // 多像素时报最小下标，而不是永远 0
  const many = new Float32Array(16);
  many.fill(0.5);
  many[2 * 4 + 1] = Number.NaN;
  try {
    unpremultiply(many);
    assert.fail('应当报错');
  } catch (e) {
    assert.deepEqual([e.detail.index, e.detail.channel], [2, 'G']);
  }
  // 合法像素不受影响：a === 0 且四路均有限时颜色仍归 0
  assert.deepEqual([...unpremultiply(Float32Array.from([0.3, 0.2, 0.1, 0]))], [0, 0, 0, 0]);
});

test('INV-02b：极小 alpha = 1e-4 预乘 / 解预乘不出白边、不溢出', () => {
  const premul = Float32Array.from([1e-4, 1e-4, 1e-4, 1e-4]);
  const straight = unpremultiply(Float32Array.from(premul));
  for (const v of straight) assert.ok(Number.isFinite(v) && v >= 0 && v <= 1 + 1e-6, `解预乘越界：${v}`);

  // 8 位输出：alpha 量化成 0 的像素颜色必须归零，否则透明边缘会带白边。
  const out = new Uint8Array(4);
  encodeSrgb8(premul, out);
  assert.deepEqual([...out], [0, 0, 0, 0]);

  // alpha 量化成 1 的最窄一档：预乘 0.5/255 解预乘后是线性 0.5（码值 188），不被放大成纯白。
  const oneStep = Float32Array.from([0.5 / 255, 0.5 / 255, 0.5 / 255, 1 / 255]);
  const narrow = new Uint8Array(4);
  encodeSrgb8(oneStep, narrow);
  assert.equal(narrow[3], 1);
  for (let c = 0; c < 3; c++) assert.ok(Math.abs(narrow[c] - 188) <= 1, `最窄一档通道 ${c} = ${narrow[c]}`);

  // 极小 alpha 叠在底图上：底图颜色原样透出，不被白边污染。
  const base = Float32Array.from([0.05, 0.05, 0.05, 1]);
  const merged = alphaOver(base, Float32Array.from(premul), new Float32Array(4));
  const merged8 = new Uint8Array(4);
  encodeSrgb8(merged, merged8);
  assert.equal(merged8[3], 255);
  for (let c = 0; c < 3; c++) assert.ok(Math.abs(merged8[c] - Math.round(255 * srgbEncode(0.05))) <= 1, `通道 ${c} = ${merged8[c]}`);
});

test('INV-02c：线性 0.5 白叠纯黑，输出 sRGB 码值严格 188 ± 1', () => {
  // alphaOver 默认就地写回底图，所以每个用例各拿一份新的底图。
  const black = () => Float32Array.from([0, 0, 0, 1]);
  const base = black();
  const layer = Float32Array.from([0.5, 0.5, 0.5, 1]);
  const out = new Uint8Array(4);
  alphaOverToSrgb8(base, layer, out);
  assert.deepEqual([...out], [188, 188, 188, 255]);
  for (let c = 0; c < 3; c++) assert.ok(Math.abs(out[c] - 188) <= 1);

  // 半透明白（预乘 0.25、alpha 0.5）叠在不透明纯黑上：合成结果线性 0.25、alpha 1，码值 137。
  const half = new Uint8Array(4);
  alphaOverToSrgb8(black(), Float32Array.from([0.25, 0.25, 0.25, 0.5]), half);
  assert.deepEqual([...half], [137, 137, 137, 255]);

  // 整幅 1080p 的同一口径：整片取一个码值，逐像素一致。
  const pixels = 1920 * 1080;
  const wideBase = new Float32Array(pixels * 4);
  const wideLayer = new Float32Array(pixels * 4);
  for (let i = 0; i < pixels * 4; i += 4) {
    wideLayer[i] = 0.5; wideLayer[i + 1] = 0.5; wideLayer[i + 2] = 0.5; wideLayer[i + 3] = 1;
    wideBase[i + 3] = 1;
  }
  const wide = new Uint8Array(pixels * 4);
  alphaOverToSrgb8(wideBase, wideLayer, wide);
  for (let i = 0; i < pixels * 4; i += 4) {
    assert.ok(Math.abs(wide[i] - 188) <= 1 && wide[i + 1] === wide[i] && wide[i + 2] === wide[i] && wide[i + 3] === 255, `像素 ${i / 4}`);
  }
  // 查表口径与解析式一致：0.5 → 0.735356983…
  const lut = bakeSrgbLut();
  assert.ok(Math.abs(lut.table[2048] - srgbEncode(0.5)) < 1e-6);
});
