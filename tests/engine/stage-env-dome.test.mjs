import test from 'node:test';
import assert from 'node:assert/strict';
import { skyGradient, envDomeImage } from '../../engine/stage/env-dome.js';

function shot(dir, colourOf, solidRows = 32, { w = 64, h = 64, aspect = 1 } = {}) {
  const rgba = new Float32Array(4 * w * h), solid = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      rgba.set([...colourOf(x, y), 1], 4 * i);
      solid[i] = Number(y >= h - solidRows);
    }
  }
  return { view: { dir, tanHalf: 1, aspect }, image: { width: w, height: h, rgba }, solid };
}

const blue = () => [0.4, 0.55, 0.8];
const total = samples => samples.reduce((a, b) => a + b, 0);
const opts = { minSamples: 5 };

function near(actual, expected, epsilon) {
  assert.equal(actual.length, expected.length);
  expected.forEach((v, i) => assert.ok(Math.abs(actual[i] - v) < epsilon, [i, actual[i], v].join(' / ')));
}

test('均匀天空按有效档计数，图像从地面雾色过渡到天顶', () => {
  const uni = shot([0, 0, -1], blue);
  assert.equal(skyGradient([]), null);
  assert.equal(skyGradient([uni]), null);
  const g = skyGradient([uni], opts);
  assert.equal(g.filledBins, 15);
  assert.deepEqual(g.samples, Float64Array.of(20,22,29,31,31,33,30,32,36,39,39,38,27,20,6, ...Array(17).fill(0)));
  assert.equal(total(g.samples), 433);
  for (let b = 0; b < 32; b++) near(g.colours.subarray(3*b, 3*b+3), blue(), 1e-7);
  const twice = skyGradient([uni, uni], opts);
  assert.equal(total(twice.samples), 866);
  assert.deepEqual(twice.colours, g.colours);
  const haze = [140,169,217,255], sky = [102,140,204,255];
  const small = envDomeImage(g, { height: 8 });
  assert.equal(small.width, 1);
  assert.equal(small.height, 8);
  assert.deepEqual([...small.rgba], [...Array(4).fill(haze), ...Array(4).fill(sky)].flat());
  const { rgba } = envDomeImage(g, { height: 64 });
  for (const [row, bytes] of [[0,haze], [29,haze], [30,haze], [31,[135,165,215,255]],
    [32,[124,157,211,255]], [33,[112,148,207,255]], [34,[103,141,204,255]], [35,sky], [63,sky]]) {
    assert.deepEqual([...rgba.subarray(4*row, 4*row+4)], bytes);
  }
});

test('仰拍渐变保持行方向、样本分布和逐字节确定性', () => {
  const up = shot([0, Math.SQRT1_2, -Math.SQRT1_2], (x, y) => [y/63, 0.5, 1-y/63], 0);
  const before = structuredClone(up);
  const g = skyGradient([up], opts);
  assert.equal(g.filledBins, 30);
  assert.deepEqual([...g.samples], [26,36,35,36,28,31,32,31,32,32,27,31,32,32,31,34,37,39,41,39,34,35,26,25,23,22,17,15,12,10,4,1]);
  for (const [bin, r, b] of [[0,0.818092,0.181909], [10,0.524932,0.475068],
    [20,0.192338,0.807662], [31,0.044444,0.955556]]) {
    near(g.colours.subarray(3*bin, 3*bin+3), [r, 0.5, b], 1e-6);
  }
  const image = envDomeImage(g, { height: 16 });
  assert.deepEqual([...image.rgba], [...Array(8).fill([160,159,159,255]).flat(),
    202,132,61,255, 190,128,65,255, 155,128,100,255, 119,128,136,255,
    77,128,178,255, 48,128,207,255, 32,128,223,255, 15,128,240,255]);
  const repeat = skyGradient([up], opts);
  for (const key of ['colours', 'samples']) assert.deepEqual(new Uint8Array(g[key].buffer), new Uint8Array(repeat[key].buffer));
  assert.deepEqual(up, before);
});

test('稀疏视角之间的空档按两个有效端点插值，样本门槛为严格大于', () => {
  function pixel(bin, value) {
    const angle = 0.15 + bin / 31 * (Math.PI / 2 - 0.15);
    return shot([0, Math.sin(angle), -Math.cos(angle)], () => [value, 0, 0], 0, { w: 1, h: 1 });
  }
  const shots = [pixel(6, 0), pixel(26, 1)];
  assert.equal(skyGradient(shots, { minSamples: 1 }), null);
  const g = skyGradient(shots, { minSamples: 0 });
  assert.equal(g.filledBins, 2);
  assert.equal(g.colours[0], 0);
  assert.equal(g.colours[3*16], 0.5);
  assert.equal(g.colours[3*31], 1);
});

test('竖直视角正确分档，跳过透明黑和过近的物体轮廓', () => {
  const up = shot([0, 1, 0], () => [0.2, 0.3, 0.4], 0);
  const g = skyGradient([up], opts);
  assert.equal(g.filledBins, 19);
  assert.deepEqual([...g.samples], [...Array(10).fill(0), 3,27,58,89,134,122,97,82,77,62,53,47,38,33,25,25,15,15,11,7,3,1]);
  for (let y = 0; y < 64; y++) up.solid.fill(1, y*64+28, y*64+36);
  for (const [clearance1024, count] of [[0,896], [48,832], [96,736], [160,608]]) {
    assert.equal(total(skyGradient([up], { minSamples: 0, clearance1024 }).samples), count);
  }
  up.image.rgba.fill(0);
  assert.equal(skyGradient([up], { minSamples: 0 }), null);
});

test('宽画面的仰角使用水平纵横比', () => {
  const wide = shot([0, 0, -1], blue, 16, { w: 128, h: 64, aspect: 2 });
  const g = skyGradient([wide], opts);
  assert.equal(g.filledBins, 15);
  assert.deepEqual([...g.samples.slice(0, 15)], [42,65,75,77,80,81,81,66,61,52,42,38,27,20,6]);
});

test('拒绝错误的画面、视角、输出高度和渐变数组', () => {
  const s = shot([0, 0, -1], blue);
  for (const bad of [{ ...s.image, rgba: s.image.rgba.slice(1) }, { ...s.image, width: 0 }]) {
    assert.throws(() => skyGradient([{ ...s, image: bad }]), { name: 'RangeError', message: '画面、物体掩码与宽高不符' });
  }
  for (const bad of [{ dir: [0, 0, -2] }, { tanHalf: 0 }]) {
    assert.throws(() => skyGradient([{ ...s, view: { ...s.view, ...bad } }]), { name: 'RangeError', message: '无效的视角' });
  }
  assert.throws(() => envDomeImage(null, { height: 1 }), { name: 'RangeError', message: '无效的穹顶图高度' });
  assert.throws(() => envDomeImage({ colours: new Float32Array(95) }), { name: 'RangeError', message: '无效的天空渐变' });
});
