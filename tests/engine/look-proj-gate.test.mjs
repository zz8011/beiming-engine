import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applyGateWeights, detectViewPartConsensusOutliers, fitSurfelShConsistency, gateProjection,
} from '../../engine/look/proj-gate.js';

function plane(W, H, { pitch = 0.02, split = Infinity } = {}) {
  const n = W * H, pos = new Float32Array(3 * n), nrm = new Float32Array(3 * n), label = new Uint32Array(n);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = y * W + x;
    pos[3 * i] = x * pitch; pos[3 * i + 2] = y * pitch; nrm[3 * i + 1] = 1;
    label[i] = x >= split ? 2 : 1;
  }
  return { width: W, height: H, pos, nrm, label };
}
const tex = (x, y, c) => 0.2 + 0.6 * (((x * 7 + y * 13 + c * 5) % 17) / 16);
const smooth = (x, y, c) => 0.3 + 0.006 * x + 0.004 * y + 0.05 * c;
function view(guide, eye, { color = tex, glare = 0, offset = 0, trust = 1, interior = () => 1 } = {}) {
  const { width: W, height: H, label, pos } = guide, n = W * H;
  const rgba = new Float32Array(4 * n), t = new Float32Array(n), inn = new Float32Array(n);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = y * W + x;
    if (!label[i]) continue;
    const vx = eye[0] - pos[3*i], vy = eye[1] - pos[3*i+1], vz = eye[2] - pos[3*i+2];
    const len = Math.sqrt(vx*vx + vy*vy + vz*vz);
    for (let c = 0; c < 3; c++) rgba[4 * i + c] = color(x, y, c) + glare * (vx / len) + offset;
    rgba[4 * i + 3] = 1; t[i] = trust; inn[i] = interior(x, y);
  }
  return { rgba, trust: t, interior: inn };
}
const E8 = [[0.47,1.6,0.47],[1.67,1.2,0.47],[-0.73,1.2,0.47],[0.47,1.2,1.67],[0.47,1.2,-0.73],[1.32,1.2,1.32],[-0.38,1.2,-0.38],[1.32,1.2,-0.38]];
const E4 = [[0.48,2,0.48],[1.6,1.2,0.48],[-0.6,1.2,0.48],[0.48,1.2,1.6]];
const G = plane(48, 48, { split: 36 });

function close(actual, expected, tolerance = 1e-4) {
  assert.ok(Number.isFinite(actual) && Math.abs(actual - expected) <= tolerance, actual + ' 与期望 ' + expected + ' 不符');
}

function closeEach(actual, expected) {
  assert.equal(actual.length, expected.length);
  expected.forEach((value, i) => close(actual[i], value));
}

function smoothViews(glare, offset = 0) {
  return E8.map((eye, v) => view(G, eye, { color: smooth, glare, offset: v === 5 ? offset : 0 }));
}

function changedTexture(guide = G, changedView = 2, fromX = 36) {
  const color = (x, y, c) => x >= fromX ? 1 - tex(x, y, c) : tex(x, y, c);
  return E4.map((eye, v) => view(guide, eye, { color: v === changedView ? color : tex }));
}

test('一致的视角具有相近的面元残差', () => {
  const r = fitSurfelShConsistency(smoothViews(0), E8, G);
  assert.equal(r.surfels, 576);
  assert.deepEqual(r.outlierViews, []);
  close(r.medianRmse, 0.422237);
  close(r.meanRmse, 0.422958);
  assert.equal(r.perViewRmse.length, 8);
  for (const value of r.perViewRmse) assert.ok(value >= 0.4 && value <= 0.45);
});

test('随方向平滑变化的高光通过面元检测', () => {
  const r = fitSurfelShConsistency(smoothViews(0.15), E8, G);
  closeEach(r.perViewRmse, [1.9183, 15.1733, 18.0714, 2.6034, 0.9756, 9.6447, 12.5087, 10.9324]);
  close(r.medianRmse, 10.932361);
  assert.deepEqual(r.outlierViews, []);
});

test('方向正则与采样步长对偏色视角的判定', () => {
  const views = smoothViews(0.15, 0.3);
  const r = fitSurfelShConsistency(views, E8, G);
  close(r.perViewRmse[5], 68.5784);
  close(r.medianRmse, 14.554223);
  assert.deepEqual(r.outlierViews, [5]);
  for (const [stride, count] of [[1, 2304], [3, 256], [5, 100]]) {
    const sample = fitSurfelShConsistency(views, E8, G, { stride });
    assert.equal(sample.surfels, count);
    assert.deepEqual(sample.outlierViews, [5]);
  }
  for (const [shReg, expected] of [[0, [1, 3, 5]], [0.1, [3, 5]], [1, [2, 5]]]) {
    assert.deepEqual(fitSurfelShConsistency(views, E8, G, { shReg }).outlierViews, expected);
  }
  for (const offset of [0.12, 0.2]) {
    assert.deepEqual(fitSurfelShConsistency(smoothViews(0.15, offset), E8, G).outlierViews, [5]);
  }
});

test('四个视角的方向样本仍可拟合', () => {
  const views = E4.map((eye, v) => view(G, eye, { color: smooth, glare: 0.15, offset: v === 3 ? 0.2 : 0 }));
  assert.deepEqual(fitSurfelShConsistency(views, E4, G).outlierViews, []);
});

test('共识误差定位到换纹理的部件', () => {
  const r = detectViewPartConsensusOutliers(changedTexture(), G);
  assert.equal(r.dropViewParts.length, 1);
  const { rmse, ratio, ...entry } = r.dropViewParts[0];
  assert.deepEqual(entry, { view: 2, part: 1, texels: 576 });
  close(rmse, 93.689594);
  close(ratio, 11.711199);
  assert.deepEqual(r.dropViews, []);
  assert.equal(r.partConsistency.length, 2);
  const [first, second] = r.partConsistency;
  assert.equal(first.part, 1);
  assert.equal(first.overlapTexels, 2304);
  close(first.meanRmse, 46.844797);
  assert.deepEqual(second, { part: 0, meanRmse: 0, overlapTexels: 6912 });
});

test('两个坏部件触发整视角降权，主视角只标部件', () => {
  const guide = plane(48, 48, { split: 24 });
  for (const v of [2, 0]) {
    const r = detectViewPartConsensusOutliers(changedTexture(guide, v, 0), guide);
    assert.deepEqual(r.dropViewParts.map(e => [e.view, e.part]), [[v, 0], [v, 1]]);
    closeEach(r.dropViewParts.map(e => e.rmse), [93.694113, 93.690159]);
    assert.deepEqual(r.dropViews, v === 0 ? [] : [2]);
  }
});

test('降权复制受影响的可信度并叠乘两种权重', () => {
  const views = changedTexture();
  const weighted = applyGateWeights(views, detectViewPartConsensusOutliers(views, G), G);
  assert.notStrictEqual(weighted, views);
  assert.notStrictEqual(weighted[2], views[2]);
  assert.strictEqual(weighted[2].rgba, views[2].rgba);
  assert.strictEqual(weighted[2].interior, views[2].interior);
  for (const v of [0, 1, 3]) assert.strictEqual(weighted[v], views[v]);
  const both = applyGateWeights(views, { dropViews: [3], dropViewParts: [{ view: 3, part: 0 }] }, G);
  for (let p = 0; p < G.label.length; p++) {
    assert.equal(weighted[2].trust[p], G.label[p] === 2 ? 0.019999999552965164 : 1);
    assert.equal(both[3].trust[p], G.label[p] === 2 ? 0.05000000074505806 : 0.0010000000474974513);
    for (const v of views) assert.equal(v.trust[p], 1);
  }
  for (const drops of [{ dropViews: [8] }, { dropViewParts: [{ view: 0.1, part: 0 }] }]) {
    assert.throws(() => applyGateWeights(views, drops, G), { name: 'RangeError', message: '降权的视角号超出范围' });
  }
});

test('小面积部件降权后放行', () => {
  const r = gateProjection(changedTexture(), E4, G);
  assert.equal(r.decision, 'mask_parts');
  assert.deepEqual(r.views[2], { view: 2, decision: 'mask_parts', observed: 2304, carved: 0, masked: 576, dropShare: 0.25, badParts: [1] });
  for (const v of [0, 1, 3]) {
    assert.equal(r.views[v].decision, 'accept');
    assert.equal(r.views[v].dropShare, 0);
  }
  assert.deepEqual(r.outlierViews, []);
  assert.equal(r.weighted[2].trust[0], 1);
  assert.equal(r.weighted[2].trust[40], 0.019999999552965164);
});

test('偏色视角重画，用尽次数后交给人', () => {
  const views = smoothViews(0, 0.3);
  const r = gateProjection(views, E8, G, { attempt: 0 });
  assert.equal(r.decision, 'retry');
  assert.deepEqual(r.views[5], { view: 5, decision: 'retry', observed: 2304, carved: 0, masked: 2304, dropShare: 1, badParts: [0, 1] });
  assert.deepEqual(r.outlierViews, [5]);
  assert.deepEqual(r.sh.outlierViews, [5]);
  assert.deepEqual(r.consensus.dropViews, [5]);
  assert.deepEqual(r.dropViewParts.map(e => [e.view, e.part]), [[5, 1], [5, 0]]);
  for (const e of r.dropViewParts) close(e.rmse, 76.5, 1e-3);
  closeEach(r.sh.perViewRmse, [9.3851, 14.3203, 5.0567, 15.8559, 3.5371, 59.0962, 2.0437, 8.5305]);
  assert.equal(r.weighted[5].trust[0], 0.0010000000474974513);
  for (let v = 0; v < views.length; v++) if (v !== 5) {
    assert.equal(r.views[v].decision, 'accept');
    assert.strictEqual(r.weighted[v], views[v]);
  }
  for (const [maxRetries, expected] of [[1, 'escalate'], [2, 'retry']]) {
    const result = gateProjection(views, E8, G, { attempt: 1, maxRetries });
    assert.equal(result.decision, expected);
    assert.equal(result.views[5].decision, expected);
  }
});

test('清轮廓光晕时只计入确有色差的窄带', () => {
  const H = plane(48, 48, { split: 24 }), eyes = [[0.47, 1.6, 0.47], [1.2, 1.2, 0.47]];
  const band = x => x >= 10 && x < 16, interior = x => band(x) ? 0.5 : 1;
  const color = (x, y, c) => band(x) ? [0.95, 0.1, 0.1][c] : tex(x, y, c);
  const views = [view(H, eyes[0]), view(H, eyes[1], { color, interior })];
  const r = gateProjection(views, eyes, H);
  assert.equal(r.decision, 'accept');
  assert.equal(r.bleed.texels, 288);
  assert.equal(r.bleed.observations, 288);
  for (let p = 0; p < H.label.length; p++) assert.equal(r.bleed.mask[p], Number(band(p % H.width)));
  assert.deepEqual(r.views[1], { view: 1, decision: 'accept', observed: 2304, carved: 288, masked: 0, dropShare: 0.125, badParts: [] });
  assert.equal(r.views[0].carved, 0);
  assert.equal(gateProjection([views[0], view(H, eyes[1], { interior })], eyes, H).bleed.texels, 0);
});

test('干净观测原样放行，空观测无残差', () => {
  const views = E4.map(eye => view(G, eye)), r = gateProjection(views, E4, G);
  assert.equal(r.decision, 'accept');
  assert.deepEqual(r.outlierViews, []);
  assert.deepEqual(r.dropViewParts, []);
  views.forEach((v, i) => assert.strictEqual(r.weighted[i], v));

  // 中心在空白处，块内仅一个表面纹素，间距与看向眼点的向量都为零。
  const g = plane(2, 2);
  g.label.fill(0, 1);
  const one = view(g, E4[0]);
  const fit = () => fitSurfelShConsistency([one], [[0, 0, 0]], g, { shReg: 0 });
  const single = fit();
  assert.equal(single.surfels, 1);
  // 唯一观测权重为 1，常数项对角增加 1e-6，残差就是颜色乘相应的收缩比例。
  const rgb = one.rgba.subarray(0, 3);
  const rms = 255 * Math.sqrt(rgb.reduce((sum, c) => sum + c * c, 0) / 3);
  close(single.meanRmse, rms * 1e-6 / (1 + 1e-6), 1e-12);
  one.rgba[3] = 0;
  assert.deepEqual(fit(), { perViewRmse: [null], medianRmse: null, meanRmse: null, outlierViews: [], surfels: 0 });
});

test('重复判定的统计与降权数组逐位相同', () => {
  const views = smoothViews(0, 0.3);
  const run = () => gateProjection(views, E8, G, { attempt: 0 });
  const summary = r => JSON.stringify(r, (key, value) => key === 'weighted' || key === 'mask' ? undefined : value);
  const a = run(), b = run();
  assert.equal(summary(a), summary(b));
  assert.deepEqual(a.weighted[5].trust, b.weighted[5].trust);
  assert.deepEqual(a.bleed.mask, b.bleed.mask);
});

test('各入口报告准确的数组、眼点与选项错误', () => {
  const views = E4.map(eye => view(G, eye));
  const fails = (call, message) => assert.throws(call, { name: 'RangeError', message });
  fails(() => gateProjection([], E4, { width: 0, height: 1 }), '引导宽高必须是正整数');
  const bad = [{ ...views[0], rgba: views[0].rgba.subarray(4) }, ...views.slice(1)];
  for (const call of [
    () => fitSurfelShConsistency(bad, E4, G), () => detectViewPartConsensusOutliers(bad, G),
    () => applyGateWeights(bad, {}, G), () => gateProjection(bad, E4, G),
  ]) fails(call, 'views[0].rgba 的数组类型或长度与尺寸不符');
  for (const field of ['pos', 'nrm', 'label']) {
    fails(() => applyGateWeights(views, {}, { ...G, [field]: [] }), 'guide.' + field + ' 的数组类型或长度与尺寸不符');
  }
  fails(() => gateProjection([{ ...views[0], trust: [] }], E4, G), 'views[0].trust 的数组类型或长度与尺寸不符');
  fails(() => fitSurfelShConsistency(views, E4.slice(1), G), 'eyes 的个数必须与视角数相同');
  fails(() => fitSurfelShConsistency(views, [E4[0], [0, NaN, 1], ...E4.slice(2)], G), 'eyes[1] 必须是三个有限数');
  fails(() => fitSurfelShConsistency(views, E4, G, { stride: 0 }), '无效的面元步长');
  fails(() => fitSurfelShConsistency(views, E4, G, { shReg: -1 }), '无效的方向项正则系数');
  fails(() => detectViewPartConsensusOutliers(views, G, { outlierRatio: 0.5 }), '无效的离群倍数');
  fails(() => detectViewPartConsensusOutliers(views, G, { minRmse: Infinity }), '无效的最小离群误差');
  fails(() => detectViewPartConsensusOutliers(views, G, { minTexels: 0 }), '无效的最少纹素数');
  fails(() => gateProjection(views, E4, G, { attempt: -1 }), 'attempt 必须是非负整数');
  fails(() => gateProjection(views, E4, G, { maxRetries: -1 }), 'maxRetries 必须是非负整数');
});
