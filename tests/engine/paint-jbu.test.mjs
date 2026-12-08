import test from 'node:test';
import assert from 'node:assert/strict';
import {
  estimatePlaneTolerance, jointBilateralUpsampleRgba as rgba, jointBilateralUpsampleScalar as scalar,
  JBU_ATLAS_GLSL,
} from '../../engine/paint/jbu.js';

const up = [0, 1, 0];
const plane = (u, v) => [[u, 0, v], up, 1];

function guide(width, height, sample = plane) {
  const count = width * height;
  const pos = new Float32Array(3 * count), nrm = new Float32Array(3 * count), label = new Uint32Array(count);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const p = y * width + x;
      const [point, normal, id] = sample((x + 0.5) / width, (y + 0.5) / height);
      pos.set(point, 3 * p);
      nrm.set(normal, 3 * p);
      label[p] = id;
    }
  }
  return { width, height, pos, nrm, label };
}

function colors(count, sample) {
  const data = new Float32Array(4 * count);
  for (let i = 0; i < count; i++) data.set(sample(i), 4 * i);
  return data;
}

function near(actual, expected, tolerance) {
  assert.ok(Math.abs(actual - expected) < tolerance, `${actual} 与 ${expected} 相差应小于 ${tolerance}`);
}

const split = 129 / 256;
const left = Float32Array.of(0.9, 0.1, 0.1, 1), right = Float32Array.of(0.1, 0.2, 0.9, 1);
const surfaces = {
  '墙角': (u, v) => u < split ? [[u, 0, v], up, 1] : [[split, u - split, v], [1, 0, 0], 1],
  '台阶': (u, v) => [[u, u < split ? 0 : 2 / 64, v], up, 1],
  '共面异号': (u, v) => [[u, 0, v], up, u < split ? 1 : 2],
};
for (const [name, sample] of Object.entries(surfaces)) {
  test(`${name}的 4 倍放大全图有效，边缘颜色保真`, t => {
    const low = guide(64, 64, sample), full = guide(256, 256, sample);
    const input = colors(64 * 64, i => (i % 64 + 0.5) / 64 < split ? left : right);
    const { data, valid } = rgba(input, low, full);
    assert.ok(valid.every(v => v === 1));
    const errors = [0, 0, 0, 0];
    let control = 0;
    for (let p = 0; p < valid.length; p++) {
      const x = p % 256, expected = x < 129 ? left : right;
      // 各行颜色相同，普通双线性的纵向权重之和为一。
      const px = (x + 0.5) / 4 - 0.5, bx = Math.floor(px), ax = px - bx;
      const i = 4 * Math.max(0, bx), j = 4 * Math.min(63, bx + 1);
      for (let c = 0; c < 4; c++) {
        errors[c] = Math.max(errors[c], Math.abs(data[4 * p + c] - expected[c]));
        if (Math.abs(x - 129) <= 2) {
          const bilinear = (1 - ax) * input[i + c] + ax * input[j + c];
          control = Math.max(control, Math.abs(bilinear - expected[c]));
        }
      }
    }
    assert.ok(errors.every(e => e < 2 / 255));
    assert.ok(control > 0.2);
    t.diagnostic(`${name} RGBA 误差（1/255）[${errors.map(e => e * 255)}]，双线性最大误差 ${control}`);
  });
}

test('斜面上的世界坐标线性渐变在内部精确还原，边缘误差受半步长约束', () => {
  const ramp = (u, v) => [[u, 2 * u + v, v], [-4, 2, -2], 1];
  const low = guide(8, 8, ramp), full = guide(32, 32, ramp);
  const value = (g, i) => 0.25 * g.pos[3 * i] + 0.25 * g.pos[3 * i + 1] - 0.25 * g.pos[3 * i + 2];
  const input = Float32Array.from(low.label, (_, i) => value(low, i));
  const green = (g, i) => 1 - 0.75 * g.pos[3 * i + 2];
  const s = scalar(input, low, full);
  const r = rgba(colors(input.length, i => [input[i], green(low, i), -input[i], 0.75]), low, full);
  assert.ok(s.valid.every(v => v === 1));
  assert.deepEqual(r.valid, s.valid);
  for (let i = 0; i < s.valid.length; i++) {
    const x = i % 32, y = Math.floor(i / 32), v = value(full, i);
    const interior = x >= 4 && x < 28 && y >= 4 && y < 28;
    const tolerance = interior ? 1e-5 : 0.5 / 8 * 0.75;
    near(s.data[i], v, tolerance);
    for (const [c, expected] of [v, green(full, i), -v, 0.75].entries()) near(r.data[4 * i + c], expected, tolerance);
  }
});

test('切平面距离的高斯权重与归一化法线余弦的八次方相乘', () => {
  const low = guide(2, 1, u => u < 0.5 ? [[-1, 0, 0], up, 1] : [[1, 1, 0], [3, 3, 0], 1]);
  const full = guide(1, 1, () => [[0, 0, 0], [0, 7, 0], 1]);
  const input = Uint8Array.of(0, 1);
  for (const [tol, weight] of [[2, Math.exp(-0.25) / 16], [Infinity, 1 / 16]]) {
    near(scalar(input, low, full, { planeTolerance: tol }).data[0], weight / (1 + weight), 1e-7);
  }
});

test('有效掩码挡住未赋值样本，图集空隙和过短法线均输出无效零', () => {
  const mapping = (u, v) => [[u, 0, v], v < 0.25 ? [0, 1e-7, 0] : up, u > 0.8 ? 0 : 1];
  const low = guide(8, 8, mapping), full = guide(32, 32, mapping);
  const lowMask = Uint8Array.from(low.label, (_, i) => i % 8 === 3 ? 0 : 255);
  const input = Float32Array.from(lowMask, (v, i) => v && low.nrm[3 * i + 1] >= 1e-6 ? 7 : 1e6);
  const s = scalar(input, low, full, { lowMask });
  const r = rgba(colors(input.length, i => [input[i], input[i], input[i], 1]), low, full, { lowMask });
  assert.deepEqual(r.valid, s.valid);
  for (let i = 0; i < s.valid.length; i++) {
    const valid = full.label[i] && full.nrm[3 * i + 1] >= 1e-6 ? 1 : 0;
    assert.equal(s.valid[i], valid);
    assert.equal(s.data[i], valid * 7);
    assert.deepEqual([...r.data.subarray(4 * i, 4 * i + 4)], [valid * 7, valid * 7, valid * 7, valid]);
  }
});

test('全无效的低引导和掩码、低分辨率采不到的窄面都留空', () => {
  const narrow = (u, v) => [[u, 0, v], up, u > 0.45 && u < 0.55 ? 2 : 1];
  const low = guide(4, 1, narrow), full = guide(16, 1, narrow);
  const input = new Uint16Array(4).fill(50);
  const thin = scalar(input, low, full);
  assert.ok(full.label.includes(2) && !low.label.includes(2));
  for (let i = 0; i < full.width; i++) {
    assert.equal(thin.valid[i], full.label[i] === 1 ? 1 : 0);
    assert.equal(thin.data[i], thin.valid[i] * 50);
  }
  const masked = scalar(input, low, full, { lowMask: new Uint8Array(4) });
  low.label.fill(0);
  assert.equal(estimatePlaneTolerance(low), Infinity);
  for (const result of [masked, scalar(input, low, full), rgba(new Float32Array(16).fill(3), low, full)]) {
    assert.ok(result.valid.every(v => v === 0));
    assert.ok(result.data.every(v => v === 0));
  }
});

test('4×4 补取依次比较几何权重、距离、行主序，直通颜色含透明度整份复制', () => {
  const low = guide(4, 4), full = guide(1, 1);
  const values = colors(16, i => [i, 2 * i, -i, 0]);
  const options = { lowMask: new Uint8Array(16), planeTolerance: 1 };
  const indices = [0, 1, 4]; // 到中心的距离平方分别为 4.5、2.5、2.5。
  for (const i of indices) options.lowMask[i] = 1;
  function winner(index) {
    const result = rgba(values, low, full, options);
    assert.equal(result.valid[0], 1);
    assert.deepEqual(result.data, values.slice(4 * index, 4 * index + 4));
  }
  winner(1);
  options.lowMask[1] = 0;
  winner(4);
  low.pos[3 * 4 + 1] = 0.5;
  winner(0);
  for (const i of indices) low.pos[3 * i + 1] = 3;
  const missing = rgba(values, low, full, options);
  assert.equal(missing.valid[0], 0);
  assert.deepEqual(missing.data, new Float32Array(4));
});

test('容差取同面近同向右邻、下邻的非零距离上中位数', () => {
  const low = guide(3, 1);
  low.pos.set([0, 0, 0, 2, 0, 0, 8, 0, 0]);
  low.nrm.set([0, 0.25, 0, 0, 8, 0, 0, 3, 0]);
  near(estimatePlaneTolerance(low), 6 * 0.45, 1e-12);
  low.nrm.set([1, 1, 0], 6);
  near(estimatePlaneTolerance(low), 2 * 0.45, 1e-12);
  low.pos[3] = 0;
  assert.equal(estimatePlaneTolerance(low), Infinity);
  const vertical = guide(1, 4);
  near(estimatePlaneTolerance(vertical), 0.25 * 0.45, 1e-12);
  const diagonal = guide(2, 2);
  diagonal.label.set([0, 1, 1, 0]);
  assert.equal(estimatePlaneTolerance(diagonal), Infinity);
});

test('主窗口有正权重但总量不足时转入补取，达到门槛时保留主窗口结果', () => {
  const low = guide(4, 4), full = guide(1, 1);
  const input = Uint16Array.from(low.label, (_, i) => i + 1);
  const options = { lowMask: new Uint8Array(16), planeTolerance: 1 };
  options.lowMask[5] = 1;
  low.pos[3 * 5 + 1] = 5; // 主窗口 W = exp(-25)/4，补取窗口也无合格样本。
  const empty = scalar(input, low, full, options);
  assert.equal(empty.valid[0], 0);
  assert.equal(empty.data[0], 0);
  options.lowMask[0] = 1;
  assert.equal(scalar(input, low, full, options).data[0], input[0]);
  low.pos[3 * 5 + 1] = 4; // W = exp(-16)/4，主窗口已有足够权重。
  near(scalar(input, low, full, options).data[0], input[5], 1e-6);
});

test('缩放世界坐标保持输出，采样密度翻倍让容差减半', () => {
  // 125/64 米缩小千倍后为 1/512 米，三组坐标都能用 Float32 精确表示。
  const extent = 125 / 64;
  const scene = scale => (u, v) => [[extent * u * scale, (u < split ? 0 : extent / 32) * scale, extent * v * scale], up, 1];
  function run(scale) {
    const low = guide(16, 16, scene(scale)), full = guide(64, 64, scene(scale));
    const input = Uint8Array.from(low.label, (_, i) => i % 16);
    return {
      tol: estimatePlaneTolerance(low),
      s: scalar(input, low, full),
      r: rgba(colors(input.length, i => [input[i], -input[i], input[i], 0.75]), low, full),
    };
  }
  const base = run(1);
  assert.ok(Number.isFinite(base.tol) && base.tol > 0);
  for (const k of [1e-3, 1e3]) {
    const scaled = run(k);
    near(scaled.tol / (k * base.tol), 1, 1e-9);
    for (const key of ['s', 'r']) {
      assert.deepEqual(scaled[key].valid, base[key].valid);
      for (let i = 0; i < scaled[key].data.length; i++) near(scaled[key].data[i], base[key].data[i], 1e-6);
    }
  }
  const double = guide(32, 32, scene(1)), full = guide(128, 128, scene(1));
  near(estimatePlaneTolerance(double) / base.tol, 0.5, 0.5e-6);
  assert.ok(scalar(double.label, double, full).valid.every(v => v === 1));
});

test('不透明灰度与标量一致，预乘混合屏蔽透明样本的 RGB', () => {
  const low = guide(5, 3), full = guide(20, 12);
  const input = Int16Array.from(low.label, (_, i) => i * i - 50);
  const mask = Uint8Array.from(input, (_, i) => i % 4);
  const s = scalar(input, low, full, { lowMask: mask });
  const r = rgba(colors(input.length, i => [input[i], input[i], input[i], 1]), low, full, { lowMask: mask });
  assert.deepEqual(r.valid, s.valid);
  for (let i = 0; i < s.data.length; i++) {
    for (let c = 0; c < 3; c++) near(r.data[4 * i + c], s.data[i], 1e-6);
    assert.equal(r.data[4 * i + 3], s.valid[i]);
  }
  const pair = guide(2, 1), middle = guide(1, 1);
  const mixed = Float32Array.of(800, -10, 600, 0, 1, 0.5, 0.25, 0.5);
  assert.deepEqual(rgba(mixed, pair, middle).data, Float32Array.of(1, 0.5, 0.25, 0.25));
  mixed[7] = 0;
  const clear = rgba(mixed, pair, middle);
  assert.equal(clear.valid[0], 1);
  assert.deepEqual(clear.data, new Float32Array(4));
  mixed[7] = 2e-7;
  assert.deepEqual(rgba(mixed, pair, middle).data, Float32Array.of(0, 0, 0, mixed[7] / 2));
});

test('着色器输出四个共享浮点常数和可拼接函数', () => {
  const constants = [...JBU_ATLAS_GLSL.matchAll(/const float (JBU_\w+)\s*=\s*([\d.eE+-]+);/g)];
  assert.deepEqual(constants.map(([, name, value]) => [name, Number(value)]), [
    ['JBU_MIN_TOTAL', 1e-8], ['JBU_FALLBACK_MIN_GEO', 1e-3],
    ['JBU_MIN_ALPHA', 1e-6], ['JBU_MIN_NORMAL_LEN', 1e-6],
  ]);
  assert.match(JBU_ATLAS_GLSL, /bool jbuUpsample\(/);
  assert.doesNotMatch(JBU_ATLAS_GLSL, /\bpow\s*\(/);
  let depth = 0;
  for (const char of JBU_ATLAS_GLSL) {
    if (char === '{') depth++;
    if (char === '}') depth--;
    assert.ok(depth >= 0);
  }
  assert.equal(depth, 0);
});

test('相同输入可重复调用，所有输入数组只读，每次独立分配输出', () => {
  const low = guide(3, 2), full = guide(7, 5);
  const input = Float64Array.from(low.label, (_, i) => (i + 1) / 3);
  const color = colors(input.length, i => [input[i], -input[i], 0.5, 0.75]);
  const lowMask = Uint8Array.of(1, 0, 1, 1, 1, 0);
  const arrays = [low.pos, low.nrm, low.label, full.pos, full.nrm, full.label, input, color, lowMask];
  const copies = arrays.map(a => a.slice());
  estimatePlaneTolerance(low);
  for (const [fn, values] of [[scalar, input], [rgba, color]]) {
    const a = fn(values, low, full, { lowMask }), b = fn(values, low, full, { lowMask });
    assert.deepEqual(a, b);
    assert.notEqual(a.data.buffer, b.data.buffer);
    assert.notEqual(a.valid.buffer, b.valid.buffer);
  }
  assert.deepEqual(arrays, copies);
});

test('零宽高、单样本、等尺寸以及任意标量类型化数组', () => {
  const normal = guide(3, 5);
  for (const empty of [guide(0, 2), guide(2, 0)]) {
    assert.equal(estimatePlaneTolerance(empty), Infinity);
    for (const [low, full] of [[empty, normal], [normal, empty]]) {
      for (const [fn, channels] of [[scalar, 1], [rgba, 4]]) {
        // 输出按高分辨率一侧的尺寸分配：低分辨率为空时每个高分辨率像素都读得到「无效」。
        const n = full.label.length;
        assert.deepEqual(fn(new Float32Array(channels * low.label.length), low, full),
          { data: new Float32Array(channels * n), valid: new Uint8Array(n) });
      }
    }
  }
  const one = guide(1, 1), color = Float32Array.of(-0.25, 0.9, 0.3, 0.6);
  for (const full of [one, normal]) {
    const r = rgba(color, one, full), s = scalar(BigInt64Array.of(-13n), one, full);
    assert.ok(s.data.every(v => v === -13));
    assert.ok(r.valid.every(v => v === 1));
    assert.deepEqual(r.valid, s.valid);
    assert.deepEqual(r.data, colors(full.label.length, () => color));
  }
  const tilted = guide(4, 3, (u, v) => [[u, v, u + v], [3, 3, -3], 1]);
  const values = Float32Array.from(tilted.label, (_, i) => i / 3);
  const input = colors(values.length, i => [values[i], values[i] / 3, 0.8, 0.7]);
  for (const [fn, v] of [[scalar, values], [rgba, input]]) {
    const result = fn(v, tilted, tilted);
    assert.ok(result.valid.every(x => x === 1));
    assert.deepEqual(result.data, v);
  }
});

test('输入尺寸、类型、浮点面号上界及显式深度容差均检查', () => {
  const g = guide(1, 1), input = Float32Array.of(2);
  for (const bad of [{ width: -1 }, { height: 0.5 }, { width: NaN }, { pos: new Float32Array(4) },
    { nrm: new Float32Array(2) }, { label: new Uint32Array(2) }, { label: Uint32Array.of(2 ** 24) }]) {
    const broken = { ...g, ...bad };
    assert.throws(() => estimatePlaneTolerance(broken), RangeError);
    assert.throws(() => scalar(input, broken, g), RangeError);
    assert.throws(() => scalar(input, g, broken), RangeError);
  }
  for (const tol of [-1, 0, NaN]) assert.throws(() => scalar(input, g, g, { planeTolerance: tol }), RangeError);
  assert.throws(() => scalar(input, g, g, { lowMask: new Uint8Array(0) }), RangeError);
  assert.throws(() => scalar(input, g, g, { lowMask: new Float32Array(1) }), RangeError);
  assert.throws(() => scalar(new Uint8Array(2), g, g), RangeError);
  assert.throws(() => scalar([1], g, g), RangeError);
  assert.throws(() => rgba(new Float32Array(3), g, g), RangeError);
  assert.throws(() => rgba(new Uint8Array(4), g, g), RangeError);
  g.label[0] = 2 ** 24 - 1;
  assert.deepEqual(scalar(input, g, g, { planeTolerance: Number.MIN_VALUE }).data, input);
});

test('几何权重很小但有效时，不透明颜色照样取到样本的颜色，不被当成透明写成黑色', () => {
  // 两条法线夹角约 82 度：c⁸ ≈ 1e-7，落在「总权重够、绝对值却很小」的区间。
  const tilt = 0.1334, low = guide(1, 1, () => [[0, 0, 0], [Math.sqrt(1 - tilt * tilt), tilt, 0], 1]);
  const full = guide(1, 1, () => [[0, 0, 0], up, 1]);
  const color = rgba(Float32Array.of(0.25, 0.5, 0.75, 1), low, full, { planeTolerance: Infinity });
  assert.deepEqual(Array.from(color.valid), [1]);
  [0.25, 0.5, 0.75, 1].forEach((v, c) => near(color.data[c], v, 1e-6));
  const value = scalar(Float32Array.of(0.5), low, full, { planeTolerance: Infinity });
  near(value.data[0], 0.5, 1e-6);
  assert.match(JBU_ATLAS_GLSL, /alpha >= JBU_MIN_ALPHA \* total/);
});

test('容差按数值大小取中位数，不按字典序', () => {
  // 步长 2 和 10：按字典序排会把 10 排在 2 前面，上中位数就取错成 2。
  const low = guide(3, 1);
  low.pos.set([0, 0, 0, 2, 0, 0, 12, 0, 0]);
  near(estimatePlaneTolerance(low), 10 * 0.45, 1e-12);
});

test('自动估容差只看掩码内的样本：把被屏蔽的样本挪远不改变结果', () => {
  // 有效样本之间步长 1，容差 0.45；目标点离切平面 4，远在容差之外，应当无效。
  // 被屏蔽的样本若参与估计，挪远后容差被撑大，目标点就会变成有效。
  const full = guide(1, 1, () => [[0.5, 4, 0.5], up, 1]);
  const run = far => {
    const low = guide(3, 1);
    low.pos.set([0, 0, 0, 1, 0, 0, far, 0, 0]);
    return scalar(Float32Array.of(5, 5, 9), low, full, { lowMask: Uint8Array.of(1, 1, 0) });
  };
  const a = run(2), b = run(200);
  assert.deepEqual(a, { data: Float32Array.of(0), valid: Uint8Array.of(0) });
  assert.deepEqual(b, a);
  // 镜像一遍：被屏蔽的是一对样本里靠前的那个。
  const mirrored = guide(3, 1);
  mirrored.pos.set([200, 0, 0, 1, 0, 0, 0, 0, 0]);
  const mask = Uint8Array.of(0, 1, 1);
  assert.deepEqual(scalar(Float32Array.of(9, 5, 5), mirrored, full, { lowMask: mask }), a);
  // 公开的估计函数收同一份掩码，给着色器算容差时两边一致。
  near(estimatePlaneTolerance(mirrored, { lowMask: mask }), 0.45, 1e-12);
  near(estimatePlaneTolerance(mirrored), 199 * 0.45, 1e-9);
  assert.throws(() => estimatePlaneTolerance(mirrored, { lowMask: Uint8Array.of(1) }), RangeError);
});

test('位置不是有限数的低分辨率样本不参与，只剩它时输出无效', () => {
  const full = guide(1, 1);
  for (const bad of [NaN, Infinity]) {
    const low = guide(1, 1);
    low.pos[1] = bad;
    for (const [fn, channels] of [[scalar, 1], [rgba, 4]]) {
      const out = fn(new Float32Array(channels).fill(1), low, full);
      assert.deepEqual(out, { data: new Float32Array(channels), valid: Uint8Array.of(0) });
    }
  }
});

test('相邻样本间的步长为无穷大时不计入容差的中位数', () => {
  const low = guide(3, 1);
  low.pos.set([0, 0, 0, 1, 0, 0, Infinity, 0, 0]);
  near(estimatePlaneTolerance(low), 0.45, 1e-12);
});
