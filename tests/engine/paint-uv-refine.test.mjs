import test from 'node:test';
import assert from 'node:assert/strict';
import { seamGraph, fillUnseenTexels, removeBakedShading, sharpenImportant, refineAtlas } from '../../engine/paint/uv-refine.js';
import { hashi } from '../../engine/core/math.js';

const lin = s => s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
const disp = l => l <= 0.0031308 ? 12.92 * l : 1.055 * Math.pow(l, 1 / 2.4) - 0.055;
const lum = (rgba, p) => 0.2126 * lin(rgba[4 * p]) + 0.7152 * lin(rgba[4 * p + 1]) + 0.0722 * lin(rgba[4 * p + 2]);
function blank(W, H) {
  return { width: W, height: H, pos: new Float32Array(3 * W * H), nrm: new Float32Array(3 * W * H), label: new Uint32Array(W * H) };
}
// 在 (x0, y0) 起画 cw×ch 格的一片；u、v 取纹素中心除以 s；place 返回 [位置, 法线]
function chart(g, x0, y0, cw, ch, s, lab, place) {
  for (let j = 0; j < ch; j++) for (let i = 0; i < cw; i++) {
    const p = (y0 + j) * g.width + x0 + i, [P, N] = place((i + 0.5) / s, (j + 0.5) / s);
    g.pos.set(P, 3 * p); g.nrm.set(N, 3 * p); g.label[p] = lab;
  }
}
// 条带：世界平面 z = 0 上 x∈[0,2]、y∈[0,1]，左右两半在贴图上分成相隔 12 格的两片；shift 把右片在世界里挪开
function strip(shift = 0) {
  const g = blank(48, 20);
  chart(g, 2, 2, 16, 16, 16, 1, (u, v) => [[u, v, 0], [0, 0, 1]]);
  chart(g, 30, 2, 16, 16, 16, 1, (u, v) => [[1 + u, v, shift], [0, 0, 1]]);
  return g;
}
// 颜色随世界 x 线性变化；hole 时右片贴着接缝的 8 列（x = 30…37）留空
function stripColor(g, hole = true) {
  const rgba = new Float32Array(4 * g.label.length);
  for (let p = 0; p < g.label.length; p++) {
    if (!g.label[p] || (hole && p % g.width >= 30 && p % g.width < 38)) continue;
    const wx = g.pos[3 * p];
    rgba.set([0.2 + 0.3 * wx, 0.5, 0.8 - 0.3 * wx, 1], 4 * p);
  }
  return rgba;
}
// 圆柱：一整片绕一圈，贴图左右两端在世界里挨着
function cylinder() {
  const g = blank(40, 20);
  chart(g, 4, 2, 32, 16, 1, 1, (u, v) => {
    const a = 2 * Math.PI * u / 32;
    return [[0.5 * Math.cos(a), v / 16, 0.5 * Math.sin(a)], [Math.cos(a), 0, Math.sin(a)]];
  });
  return g;
}
const cylTruth = (g, p) => {
  const x = g.pos[3 * p], z = g.pos[3 * p + 2], l = Math.sqrt(x * x + z * z);
  return [0.5 + 0.3 * x / l, 0.5 + 0.3 * z / l, 0.5];
};
function cylColor(g) { // 贴图最左 6 列（x = 4…9）留空
  const rgba = new Float32Array(4 * g.label.length);
  for (let p = 0; p < g.label.length; p++) {
    if (!g.label[p] || (p % 40 >= 4 && p % 40 < 10)) continue;
    rgba.set([...cylTruth(g, p), 1], 4 * p);
  }
  return rgba;
}
// 盒子：部件 1 是单位立方体的五个面（顶、+x、−x、+z、−z），各一片 16×16；部件 2 是一面高 2 米的竖墙
const FACES = [[2, 2], [22, 2], [42, 2], [2, 24], [22, 24]];
function box() {
  const g = blank(64, 48);
  const place = [
    (u, v) => [[-0.5 + u, 0.5, 0.5 - v], [0, 1, 0]],
    (u, v) => [[0.5, -0.5 + v, 0.5 - u], [1, 0, 0]],
    (u, v) => [[-0.5, -0.5 + v, -0.5 + u], [-1, 0, 0]],
    (u, v) => [[-0.5 + u, -0.5 + v, 0.5], [0, 0, 1]],
    (u, v) => [[0.5 - u, -0.5 + v, -0.5], [0, 0, -1]],
  ];
  FACES.forEach(([x, y], k) => chart(g, x, y, 16, 16, 16, 1, place[k]));
  chart(g, 42, 24, 16, 22, 11, 2, (u, v) => [[3 + u, v, 0], [0, 0, 1]]);
  return g;
}
// 底色 × 逐格颗粒 × 烘进去的光照：立方体按朝向（同默认 sun），竖墙按高度（底部 0.4、顶部 1.0）
function boxColor(g) {
  const SUN = [0.45, 0.78, 0.43], SL = Math.sqrt(SUN[0] * SUN[0] + SUN[1] * SUN[1] + SUN[2] * SUN[2]);
  const base = [0.55, 0.45, 0.35].map(lin), rgba = new Float32Array(4 * g.label.length);
  for (let p = 0; p < g.label.length; p++) {
    if (!g.label[p]) continue;
    const n = g.nrm.subarray(3 * p, 3 * p + 3), grain = 1 + 0.2 * (hashi(p) - 0.5);
    const shade = g.label[p] === 1 ? 0.25 + 0.75 * Math.max(0, (n[0] * SUN[0] + n[1] * SUN[1] + n[2] * SUN[2]) / SL)
      : 0.4 + 0.6 * g.pos[3 * p + 1] / 2;
    for (let c = 0; c < 3; c++) rgba[4 * p + c] = disp(base[c] * grain * shade);
    rgba[4 * p + 3] = 1;
  }
  return rgba;
}
const faceLogY = (rgba) => FACES.map(([x0, y0]) => {
  let s = 0; for (let j = 0; j < 16; j++) for (let i = 0; i < 16; i++) s += Math.log(lum(rgba, (y0 + j) * 64 + x0 + i));
  return s / 256;
});
const wallRatio = (rgba) => { // 墙顶一行与墙底一行的平均亮度之比
  let top = 0, bot = 0; for (let i = 0; i < 16; i++) { top += lum(rgba, 45 * 64 + 42 + i); bot += lum(rgba, 24 * 64 + 42 + i); }
  return top / bot;
};
// 锐化用：40×20，一片 32×16；每 8 格一个柔和台阶；x ≥ 20 重要度 1，其余 0.2
function ramp() {
  const g = blank(40, 20);
  chart(g, 4, 2, 32, 16, 16, 1, (u, v) => [[u, v, 0], [0, 0, 1]]);
  const rgba = new Float32Array(4 * 800), imp = new Float32Array(800);
  for (let p = 0; p < 800; p++) {
    if (!g.label[p]) continue;
    const x = p % 40, t = ((x - 4) % 8) / 7, v = 0.35 + 0.3 * t * t * (3 - 2 * t);
    rgba.set([v, v, v, 1], 4 * p);
    imp[p] = x >= 20 ? 1 : 0.2;
  }
  return { g, rgba, imp };
}

function near(value, expected, tolerance) {
  assert.ok(Math.abs(value - expected) < tolerance, `${value} 与 ${expected} 的差应小于 ${tolerance}`);
}

function samePixel(actual, expected, p) {
  for (let i = 4 * p; i < 4 * p + 4; i++) assert.ok(Object.is(actual[i], expected[i]), `通道下标 ${i}`);
}

function jump(rgba) {
  let total = 0;
  for (let y = 2; y < 18; y++) total += Math.abs(rgba[4 * (48 * y + 30)] - rgba[4 * (48 * y + 17)]);
  return total / 16;
}

function counts({ filled, bridged, unreached }) {
  return [filled, bridged, unreached];
}

test('条带按固定顺序存储片内邻居，跨缝桥成对且端点准确', () => {
  const { offsets, neighbors, cross, weights, bridges, step } = seamGraph(strip());
  assert.ok(offsets instanceof Uint32Array && neighbors instanceof Uint32Array);
  assert.ok(weights instanceof Float64Array && cross instanceof Uint8Array);
  assert.equal(bridges, 20);
  assert.equal(step, 0.0625);
  assert.equal(neighbors.length, 1960);
  assert.equal(weights.length, neighbors.length);
  assert.equal(cross.length, neighbors.length);
  assert.equal(cross.reduce((a, b) => a + b, 0), 40);
  assert.equal(offsets.length, 961);
  assert.equal(offsets[960], neighbors.length);
  const pair = (p, q) => 960 * p + q, expected = [], actual = [];
  for (let y = 2; y < 18; y++) expected.push(pair(48 * y + 17, 48 * y + 30));
  for (const y of [2, 17]) expected.push(pair(48 * y + 16, 48 * y + 30), pair(48 * y + 17, 48 * y + 31));
  for (let p = 0; p < 960; p++) for (let e = offsets[p]; e < offsets[p + 1]; e++) {
    const q = neighbors[e];
    if (!cross[e] || p >= q) continue;
    actual.push(pair(p, q));
    const reverse = neighbors.subarray(offsets[q], offsets[q + 1]).indexOf(p);
    assert.ok(reverse >= 0);
    assert.equal(cross[offsets[q] + reverse], 1);
    assert.equal(weights[e], weights[offsets[q] + reverse]);
  }
  assert.deepStrictEqual(actual.sort((a, b) => a - b), expected.sort((a, b) => a - b));
  const p = 3 * 48 + 3;
  assert.deepStrictEqual([...neighbors.subarray(offsets[p], offsets[p + 1])], [p + 1, p - 1, p + 48, p - 48]);
  assert.equal(weights[offsets[p]], 0.8);
});

test('桥只连接世界里靠近、部件相同且法线相容的边界', () => {
  assert.equal(seamGraph(strip(10)).bridges, 0);
  for (const [label, normal, expected] of [
    [2, [0, 0, 1], 0], [1, [0, Math.SQRT1_2, Math.SQRT1_2], 20], [1, [0, 0.866, 0.5], 0],
  ]) {
    const g = strip();
    for (let p = 0; p < 960; p++) if (g.label[p] && p % 48 >= 30) {
      g.label[p] = label;
      g.nrm.set(normal, 3 * p);
    }
    assert.equal(seamGraph(g).bridges, expected);
  }
  const graph = seamGraph(cylinder());
  assert.equal(graph.bridges, 20);
  near(graph.step, 0.0980171307, 1e-9);
});

test('条带跨缝补色留住原观测，挪开同一片时接缝阶跃增大', () => {
  const g = strip(), rgba = stripColor(g), fill = fillUnseenTexels(rgba, g);
  assert.deepStrictEqual(counts(fill), [128, 66, 0]);
  near(jump(fill.rgba), 0.0075119287, 1e-9);
  let maxError = 0;
  for (let p = 0; p < 960; p++) {
    if (g.label[p] && p % 48 >= 30 && p % 48 < 38) {
      const x = g.pos[3 * p], truth = [0.2 + 0.3 * x, 0.5, 0.8 - 0.3 * x];
      for (let c = 0; c < 3; c++) maxError = Math.max(maxError, Math.abs(fill.rgba[4 * p + c] - truth[c]));
      assert.equal(fill.rgba[4 * p + 3], 1);
    } else samePixel(fill.rgba, rgba, p);
  }
  near(maxError, 0.0285643935, 1e-9);
  assert.ok(maxError < 0.04);
  assert.deepStrictEqual(fillUnseenTexels(rgba, g, { graph: seamGraph(g) }), fill);
  const far = strip(10), isolated = fillUnseenTexels(stripColor(far), far);
  assert.deepStrictEqual(counts(isolated), [128, 0, 0]);
  const gap = jump(isolated.rgba);
  near(gap, 0.1265995614, 1e-9);
  assert.ok(gap > 0.1 && gap > 10 * jump(fill.rgba));
});

test('圆柱跨贴图两端补色，曲面接缝保留原有色差', () => {
  const g = cylinder(), fill = fillUnseenTexels(cylColor(g), g);
  assert.deepStrictEqual(counts(fill), [96, 48, 0]);
  let error = 0, seam = 0;
  for (let y = 2; y < 18; y++) {
    for (let x = 4; x < 10; x++) {
      const p = 40 * y + x, truth = cylTruth(g, p);
      for (let c = 0; c < 3; c++) error = Math.max(error, Math.abs(fill.rgba[4 * p + c] - truth[c]));
    }
    for (let c = 0; c < 2; c++) seam += Math.abs(fill.rgba[4 * (40 * y + 4) + c] - fill.rgba[4 * (40 * y + 35) + c]);
  }
  assert.ok(error < 0.08);
  assert.ok(seam / 16 >= 0.05 && seam / 16 <= 0.06);
});

test('全透明图保留原值，孤片按部件均色或全局均色补齐', () => {
  const g = strip(10), empty = new Float32Array(4 * 960), unseen = fillUnseenTexels(empty, g);
  assert.deepStrictEqual(counts(unseen), [0, 0, 512]);
  assert.deepStrictEqual(unseen.rgba, empty);
  assert.notEqual(unseen.rgba, empty);
  const rgba = stripColor(g, false);
  for (let p = 0; p < 960; p++) if (p % 48 >= 30) rgba.fill(0, 4 * p, 4 * p + 4);
  const probe = 4 * (5 * 48 + 35);
  for (const label of [1, 2]) {
    for (let p = 0; p < 960; p++) if (g.label[p] && p % 48 >= 30) g.label[p] = label;
    const filled = fillUnseenTexels(rgba, g);
    assert.deepStrictEqual(counts(filled), [256, 0, 256]);
    assert.equal(filled.rgba[probe], Math.fround(0.35));
    assert.equal(filled.rgba[probe + 3], 1);
  }
});

const spread = values => Math.max(...values) - Math.min(...values);
const mean = values => values.reduce((a, b) => a + b, 0) / values.length;

test('去光照压平五面朝向与竖墙高度的明暗，保留各面颗粒', () => {
  const g = box(), rgba = boxColor(g), shade = removeBakedShading(rgba, g);
  const before = faceLogY(rgba), after = faceLogY(shade.rgba);
  near(spread(before), 1.2008100780, 1e-6);
  near(spread(after), 0.1901916273, 1e-6);
  assert.ok(1 - spread(after) / spread(before) > 0.8);
  near(mean(after), mean(before), 1e-6);
  FACES.forEach(([x0, y0], k) => {
    let ab = 0, aa = 0, bb = 0;
    for (let y = y0; y < y0 + 16; y++) for (let x = x0; x < x0 + 16; x++) {
      const p = 64 * y + x;
      const a = Math.log(lum(rgba, p)) - before[k], b = Math.log(lum(shade.rgba, p)) - after[k];
      aa += a * a; bb += b * b; ab += a * b;
    }
    assert.ok(ab / Math.sqrt(aa * bb) > 0.998);
  });
  near(wallRatio(rgba), 2.392766629, 1e-6);
  near(wallRatio(shade.rgba), 1.275046412, 1e-6);
  assert.deepStrictEqual(shade.parts.map(({ label, samples, fitted }) => ({ label, samples, fitted })), [
    { label: 1, samples: 1280, fitted: true }, { label: 2, samples: 352, fitted: true },
  ]);
  for (const { coefficients } of shade.parts) {
    assert.ok(Array.isArray(coefficients));
    assert.equal(coefficients.length, 6);
  }
  const wall = shade.parts[1].coefficients;
  near(wall[5], 0.7266889976, 1e-6);
  for (const c of wall.slice(2, 5)) near(c, 0, 1e-9);
  const zero = removeBakedShading(rgba, g, { strength: 0 });
  assert.deepStrictEqual(zero.rgba, rgba);
  assert.deepStrictEqual(zero.parts, shade.parts);
  near(spread(faceLogY(removeBakedShading(rgba, g, { strength: 0.5 }).rgba)), 0.6048534317, 1e-6);
});

test('部件只有四个样本时保留原色并报告样本数', () => {
  const g = blank(4, 4), rgba = new Float32Array(64);
  chart(g, 0, 0, 2, 2, 2, 7, (u, v) => [[u, v, 0], [0, 0, 1]]);
  for (let p = 0; p < 16; p++) if (g.label[p]) rgba.set([0.5, 0.4, 0.3, 1], 4 * p);
  const result = removeBakedShading(rgba, g);
  assert.deepStrictEqual(result.parts, [{ label: 7, samples: 4, fitted: false, coefficients: null }]);
  assert.deepStrictEqual(result.rgba, rgba);
});

test('柔和台阶只在高重要度区增强，平坦处无增益', () => {
  const { g, rgba, imp } = ramp(), sharp = sharpenImportant(rgba, g, { importance: imp });
  assert.equal(sharp.sharpened, 256);
  let before = 0, after = 0, largest = 0;
  for (let p = 0; p < 800; p++) {
    const x = p % 40;
    if (!g.label[p] || x < 20) {
      samePixel(sharp.rgba, rgba, p);
      continue;
    }
    assert.notEqual(sharp.rgba[4 * p], rgba[4 * p]);
    if (x < 35) {
      before += Math.abs(rgba[4 * p] - rgba[4 * (p + 1)]);
      after += Math.abs(sharp.rgba[4 * p] - sharp.rgba[4 * (p + 1)]);
    }
    largest = Math.max(largest, Math.abs(Math.log(lum(sharp.rgba, p)) - Math.log(lum(rgba, p))));
  }
  near(before, 14.39999914, 1e-6);
  near(after, 14.66256654, 1e-6);
  near(largest, 0.0223273256, 1e-6);
  assert.ok(largest <= 0.22);
  assert.equal(sharpenImportant(rgba, g).sharpened, 512);
  for (const options of [{ mask: new Uint8Array(800) }, { amount: 0 }]) {
    assert.deepStrictEqual(sharpenImportant(rgba, g, options), { rgba, sharpened: 0 });
  }
  for (let p = 0; p < 800; p++) if (g.label[p]) rgba.set([0.5, 0.5, 0.5, 1], 4 * p);
  assert.deepStrictEqual(sharpenImportant(rgba, g), { rgba, sharpened: 0 });
});

test('跨缝桥可以补色，但锐化在三维折角处停止', () => {
  const g = strip(), rgba = stripColor(g, false);
  for (let p = 0; p < 960; p++) {
    if (!g.label[p]) continue;
    const right = p % 48 >= 30, value = right ? 0.5 : 0.4;
    rgba.set([value, value, value, 1], 4 * p);
    if (right) g.nrm.set([0, Math.SQRT1_2, Math.SQRT1_2], 3 * p);
  }
  const graph = seamGraph(g);
  assert.equal(graph.bridges, 20);
  assert.deepStrictEqual(sharpenImportant(rgba, g, { graph }), { rgba, sharpened: 0 });
});

test('总入口按原观测掩码锐化，重要面积按所有表面计算', () => {
  const g = strip(), rgba = stripColor(g), importance = new Float32Array(960).fill(1);
  const all = refineAtlas(rgba, g, { importance });
  assert.deepStrictEqual(counts(all), [128, 66, 0]);
  assert.equal(all.bridges, 20);
  assert.equal(all.parts.length, 1);
  const [{ label, samples, fitted }] = all.parts;
  assert.deepStrictEqual({ label, samples, fitted }, { label: 1, samples: 512, fitted: true });
  assert.equal(all.sharpened, 384);
  assert.equal(all.importantShare, 1);
  for (let p = 0; p < 960; p++) importance[p] = p % 48 < 30 ? 1 : 0.2;
  const left = refineAtlas(rgba, g, { importance });
  assert.equal(left.sharpened, 256);
  assert.equal(left.importantShare, 0.5);
  const fill = fillUnseenTexels(rgba, g), shade = removeBakedShading(fill.rgba, g);
  for (let p = 0; p < 960; p++) if (!rgba[4 * p + 3]) samePixel(all.rgba, shade.rgba, p);
});

test('无效颜色计为空洞，无效几何不参与去光照，空隙保留全部通道', () => {
  const g = strip(), rgba = stripColor(g, false), start = 48 * 5 + 8;
  rgba.set([-0, NaN, 0.75, 1], 0);
  rgba[4 * start + 3] = NaN;
  rgba[4 * (start + 1)] = Infinity;
  rgba[4 * (start + 2) + 3] = 0.375;
  g.pos[3 * (start + 3)] = NaN;
  g.nrm[3 * (start + 4)] = NaN;
  const fill = fillUnseenTexels(rgba, g);
  assert.deepStrictEqual(counts(fill), [2, 0, 0]);
  for (const p of [start, start + 1]) {
    assert.equal(fill.rgba[4 * p + 3], 1);
    assert.ok(fill.rgba.subarray(4 * p, 4 * p + 3).every(Number.isFinite));
  }
  samePixel(fill.rgba, rgba, 0);
  samePixel(fill.rgba, rgba, start + 2);
  const shade = removeBakedShading(rgba, g);
  assert.equal(shade.parts[0].samples, 508);
  for (const p of [0, start, start + 1, start + 3, start + 4]) samePixel(shade.rgba, rgba, p);
  assert.equal(shade.rgba[4 * (start + 2) + 3], 0.375);
});

function identical(actual, expected) {
  if (ArrayBuffer.isView(expected)) {
    assert.equal(actual.constructor, expected.constructor);
    assert.equal(actual.length, expected.length);
    for (let i = 0; i < expected.length; i++) assert.ok(Object.is(actual[i], expected[i]), `数组下标 ${i}`);
  } else if (expected !== null && typeof expected === 'object') {
    assert.deepStrictEqual(Object.keys(actual).sort(), Object.keys(expected).sort());
    for (const key of Object.keys(expected)) identical(actual[key], expected[key]);
  } else assert.ok(Object.is(actual, expected));
}

test('五个入口逐元素可复现，输入颜色、引导、重要度、掩码与图均保留', () => {
  const g = strip(), rgba = stripColor(g), graph = seamGraph(g);
  const importance = new Float32Array(960).fill(0.7);
  const options = { importance, mask: Uint8Array.from(g.label), graph };
  const inputs = { rgba, g, options }, original = structuredClone(inputs);
  for (const run of [() => seamGraph(g), () => fillUnseenTexels(rgba, g, options), () => removeBakedShading(rgba, g, options),
    () => sharpenImportant(rgba, g, options), () => refineAtlas(rgba, g, { importance })]) {
    const first = run(), snapshot = structuredClone(first);
    identical(inputs, original);
    identical(run(), snapshot);
    identical(inputs, original);
    if (first.rgba) assert.notEqual(first.rgba.buffer, rgba.buffer);
  }
});

test('零宽或零高输出空图和零计数，无可比样本时步长为无穷', () => {
  for (const g of [blank(0, 0), blank(0, 5), blank(3, 0)]) {
    const rgba = new Float32Array(0), graph = seamGraph(g);
    assert.deepStrictEqual(graph, { offsets: new Uint32Array([0]), neighbors: new Uint32Array(0), weights: new Float64Array(0),
      cross: new Uint8Array(0), bridges: 0, step: Infinity });
    assert.deepStrictEqual(fillUnseenTexels(rgba, g), { rgba, filled: 0, bridged: 0, unreached: 0 });
    assert.deepStrictEqual(refineAtlas(rgba, g), { rgba, filled: 0, bridged: 0, unreached: 0, bridges: 0,
      parts: [], sharpened: 0, importantShare: 0 });
  }
});

test('入参按引导、颜色、重要度与掩码、数值、图的次序检查', () => {
  const g = strip(), rgba = stripColor(g), graph = seamGraph(blank(1, 1));
  const importance = new Float64Array(960), mask = new Int32Array(960);
  const rejects = (fn, message) => assert.throws(fn, { name: 'RangeError', message });
  for (const run of [fillUnseenTexels, removeBakedShading, sharpenImportant, refineAtlas]) {
    rejects(() => run(new Float32Array(3), g, { importance, graph }), 'rgba 的数组类型或长度与尺寸不符');
    assert.throws(() => run(rgba, { ...g, label: new Int32Array(960) }), RangeError);
  }
  assert.throws(() => seamGraph({ ...g, label: new Int32Array(960) }), RangeError);
  for (const run of [removeBakedShading, refineAtlas]) {
    rejects(() => run(rgba, g, { strength: 1.5, graph }), 'strength 必须在 0 到 1 之间');
    for (const sun of [[0, 0, 0], [1, 2], [0, Infinity, 1], null]) {
      rejects(() => run(rgba, g, { sun, graph }), 'sun 必须是有限的非零向量');
    }
  }
  for (const run of [sharpenImportant, refineAtlas]) {
    rejects(() => run(rgba, g, { importance, mask, gate: NaN, graph }), 'importance 的数组类型或长度与尺寸不符');
    rejects(() => run(rgba, g, { amount: -1, graph }), 'amount 必须是非负有限数');
    rejects(() => run(rgba, g, { gate: NaN, graph }), 'gate 必须是有限数');
  }
  rejects(() => sharpenImportant(rgba, g, { mask, gate: NaN, graph }), 'mask 的数组类型或长度与尺寸不符');
  for (const run of [fillUnseenTexels, removeBakedShading, sharpenImportant]) {
    rejects(() => run(rgba, g, { graph }), 'graph 与引导尺寸不符');
    rejects(() => run(rgba, g, { graph: { offsets: new Int32Array(961) } }), 'graph 与引导尺寸不符');
  }
});
