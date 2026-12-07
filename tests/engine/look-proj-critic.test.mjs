import test from 'node:test';
import assert from 'node:assert/strict';
import {
  multiViewConsistency, surfaceDetail, bakedShading, frameArtifacts, repairBoxes,
  critiqueProjection, projectionRecord, DEFAULT_THRESHOLDS, PROJECTION_RECORD_VERSION,
} from '../../engine/look/proj-critic.js';

function plane(W, H, { pitch = 0.02, split = Infinity } = {}) {
  const n = W * H, pos = new Float32Array(3 * n), nrm = new Float32Array(3 * n), label = new Uint32Array(n);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = y * W + x;
    pos[3 * i] = x * pitch; pos[3 * i + 2] = y * pitch; nrm[3 * i + 1] = 1;
    label[i] = x >= split ? 2 : 1;
  }
  return { width: W, height: H, pos, nrm, label };
}
const smooth = (x, y, c) => 0.3 + 0.006 * x + 0.004 * y + 0.05 * c;
function view(guide, eye, { color = smooth, glare = 0, offset = 0, trust = 1 } = {}) {
  const { width: W, height: H, label, pos } = guide, n = W * H;
  const rgba = new Float32Array(4 * n), t = new Float32Array(n);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = y * W + x;
    if (!label[i]) continue;
    const vx = eye[0] - pos[3*i], vy = eye[1] - pos[3*i+1], vz = eye[2] - pos[3*i+2];
    const len = Math.sqrt(vx*vx + vy*vy + vz*vz);
    for (let c = 0; c < 3; c++) rgba[4 * i + c] = color(x, y, c) + glare * (vx / len) + offset;
    rgba[4 * i + 3] = 1; t[i] = typeof trust === 'function' ? trust(x, y) : trust;
  }
  return { rgba, trust: t };
}
const E8 = [[0.47,1.6,0.47],[1.67,1.2,0.47],[-0.73,1.2,0.47],[0.47,1.2,1.67],[0.47,1.2,-0.73],[1.32,1.2,1.32],[-0.38,1.2,-0.38],[1.32,1.2,-0.38]];
const cam = e => { const d = [0.47 - e[0], -e[1], 0.47 - e[2]], l = Math.sqrt(d[0]**2 + d[1]**2 + d[2]**2); return { position: e, dir: d.map(x => x / l), tanHalf: 0.5, height: 256 }; };
// 64×64 的画面：左半 128 灰，右半 (x·37 + y·11) % 200 + 20 的灰度，最上 4 行纯白，最右 4 列 alpha 0
function frame() {
  const W = 64, H = 64, data = new Uint8Array(4 * W * H);
  for (let i = 0; i < W * H; i++) {
    const x = i % W, y = (i - x) / W, v = y < 4 ? 255 : x < 32 ? 128 : (x * 37 + y * 11) % 200 + 20;
    data[4*i] = data[4*i+1] = data[4*i+2] = v; data[4*i+3] = x >= 60 ? 0 : 255;
  }
  return { data, width: W, height: H };
}

const G = plane(48, 48, { split: 36 }), cams = E8.map(cam), same = E8.map(e => view(G, e));
const approx = (actual, expected, tol = 1e-6) => assert.ok(Math.abs(actual - expected) <= tol, `${actual} 与 ${expected} 的差应 ≤ ${tol}`);
const nearVec = (actual, expected) => {
  assert.equal(actual.length, expected.length);
  expected.forEach((v, i) => approx(actual[i], v));
};
const throwsRange = (fn, message) => assert.throws(fn, { name: 'RangeError', message });
const seams = { contrast: 1.2, edges: 50 };

function rejectionInput() {
  const views = E8.map((e, k) => view(G, e, { offset: k === 5 ? 0.3 : 0 }));
  const atlas = same[0].rgba.slice();
  for (let p = 0; p < G.label.length; p++) if (p % 48 >= 36) atlas[4 * p + 3] = 0;
  const gate = {
    decision: 'retry', outlierViews: [5],
    dropViewParts: [{ view: 5, part: 1, rmse: 76.5 }, { view: 5, part: 0, rmse: 76.5 }],
  };
  return { views, cams, guide: G, atlas, seams: { contrast: 1.8, edges: 50 }, gate };
}

test('多视角误差按重叠纹素和可见权重累计', () => {
  assert.deepEqual(multiViewConsistency(same, G), { rmse: 0, consistency: 1, overlapShare: 1, overlapTexels: 2304, covered: 2304 });
  const glare = multiViewConsistency(E8.map(e => view(G, e, { glare: 0.15 })), G);
  approx(glare.rmse, 0.067542);
  approx(glare.consistency, 0.932458);
  const half = E8.map((e, k) => view(G, e, { trust: k === 0 ? 1 : x => x < 24 ? 1 : 0 }));
  assert.deepEqual(multiViewConsistency(half, G), { rmse: 0, consistency: 1, overlapShare: 0.5, overlapTexels: 1152, covered: 2304 });

  const one = plane(1, 1), a = view(one, E8[0], { color: () => 0.25 });
  const b = view(one, E8[1], { color: () => 0.75, trust: 0.05 });
  const w = b.trust[0];
  approx(multiViewConsistency([a, b], one).rmse, 0.5 * Math.sqrt(w) / (1 + w));
  b.rgba[3] = 0;
  assert.equal(multiViewConsistency([a, b], one).overlapTexels, 0);
  b.rgba[3] = 1;
  a.trust[0] = b.trust[0] = 1e-7;
  assert.equal(multiViewConsistency([a, b], one).overlapTexels, 0);
  one.label[0] = 0;
  assert.equal(multiViewConsistency([a, b], one).covered, 0);
});

test('清晰度只取可见且在相机前方的最大投影密度', () => {
  const detail = surfaceDetail(same, cams, G);
  approx(detail.pxPerM, 177.987461);
  assert.ok(detail.best instanceof Float64Array);
  approx(detail.best[0], 208.448402, 1e-5);
  throwsRange(() => surfaceDetail(same, cams.slice(1), G), 'cams 的个数必须与视角数相同');
  for (const invalid of [{ position: [] }, { dir: [NaN, 0, 0] }, { tanHalf: 0 }, { height: 1.5 }]) {
    throwsRange(() => surfaceDetail([same[0]], [{ ...cams[0], ...invalid }], G), 'cams[0] 需要 position、dir、tanHalf > 0 和正整数 height');
  }
  const g = plane(2, 1), v = view(g, E8[0]);
  v.rgba[7] = 0;
  const behind = { ...cams[0], dir: [0, 1, 0] };
  assert.deepEqual(surfaceDetail([v], [behind], g), { best: new Float64Array(2), pxPerM: 0 });
  assert.deepEqual(surfaceDetail([v], [cams[0]], g), { best: new Float64Array([160, 0]), pxPerM: 160 });
});

test('烘入明暗由部件内部的相关与亮度差识别', () => {
  const g = plane(16, 16), atlas = new Float32Array(4 * 256);
  for (let p = 0; p < 256; p++) {
    const dark = p % 16 >= 8;
    if (dark) g.nrm.set([-1, 0, 0], 3 * p);
    const v = (dark ? 0.25 : 0.7) + 0.01 * (Math.floor(p / 16) % 3);
    atlas.set([v, v, v, 1], 4 * p);
  }
  const baked = bakedShading(atlas, g);
  approx(baked.correlation, 0.998980);
  approx(baked.directionalSpread, 1.575659);
  const input = { guide: g, views: [view(g, E8[0])], cams: [cams[0]], atlas, seams };
  assert.deepEqual(critiqueProjection(input).actions, [{ op: 'uvRefine', reason: '烘进贴图的明暗相关 1.00，高于 0.28', params: {} }]);
  assert.equal(critiqueProjection(input).verdict, 'needs-repair');
  for (let p = 0; p < 256; p++) atlas.fill(0.5 + 0.01 * (p % 3), 4 * p, 4 * p + 3);
  const clean = bakedShading(atlas, g);
  approx(clean.correlation, 0.004737);
  approx(clean.directionalSpread, 0.000336);
  for (let p = 0; p < 256; p++) if (p % 16 >= 8) g.label[p] = 2;
  assert.deepEqual(bakedShading(atlas, g), { correlation: 0, directionalSpread: 0 });
  throwsRange(() => bakedShading(atlas, g, [0, 0, 0]), 'sunDir 不能是零向量');
});

test('画面统计排除透明裁切像素和最外圈块', () => {
  assert.deepEqual(frameArtifacts([frame()]), { clippedShare: 0.0625, flatBlockShare: 0.5 });
  assert.deepEqual(frameArtifacts([]), { clippedShare: 0, flatBlockShare: 0 });
  const data = new Uint8ClampedArray([255, 0, 0, 16, 2, 0, 1, 255, 3, 0, 0, 255, 255, 255, 255, 15]);
  assert.deepEqual(frameArtifacts([{ data, width: 4, height: 1 }]), { clippedShare: 2 / 3, flatBlockShare: 0 });
  throwsRange(() => frameArtifacts([{ data, width: 4, height: 2 }]), 'frames[0] 需要正整数宽高和长度为 4·宽·高 的 8 位 RGBA');
});

function cornerBoxes(size, pitch, corner) {
  const g = plane(size, size, { pitch }), cls = new Uint8Array(size * size);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    if (x < corner && y < corner) cls[y * size + x] = x < corner / 2 ? 1 : 2;
    if (x >= size - 3 && y >= size - 3) cls[y * size + x] = 2;
  }
  return repairBoxes(cls, g);
}

function checkBox(box, center, half, radius, texels, reason, part = 0) {
  nearVec(box.center, center);
  approx(box.half, half);
  approx(box.radius, radius);
  nearVec(box.min, box.center.map(v => v - box.half));
  nearVec(box.max, box.center.map(v => v + box.half));
  assert.deepEqual(box.normal, [0, 1, 0]);
  assert.equal(box.texels, texels);
  assert.equal(box.reason, reason);
  assert.equal(box.part, part);
}

test('小场景修复框随簇半径缩放', () => {
  const { sceneRadius, boxes } = cornerBoxes(32, 0.01, 4);
  approx(sceneRadius, 0.219203);
  assert.equal(boxes.length, 1);
  checkBox(boxes[0], [0.1176, 0, 0.1176], 0.340118, 0.272095, 25, 'low-detail');
  const empty = plane(1, 1);
  empty.label[0] = 0;
  assert.deepEqual(repairBoxes(new Uint8Array([1]), empty), { sceneRadius: 0, boxes: [] });
});

test('分开的簇分别按半径和场景下限取框', () => {
  const { sceneRadius, boxes } = cornerBoxes(64, 0.1, 10);
  approx(sceneRadius, 4.454773);
  assert.equal(boxes.length, 2);
  checkBox(boxes[0], [0.45, 0, 0.45], 0.795495, 0.636396, 100, 'unpainted');
  checkBox(boxes[1], [6.2, 0, 6.2], 0.668216, 0.141422, 9, 'low-detail');
});

test('大场景取前四簇并封顶，并列簇按首纹素排序', () => {
  const { sceneRadius, boxes } = cornerBoxes(64, 0.5, 10);
  approx(sceneRadius, 22.273864);
  assert.equal(boxes.length, 4);
  checkBox(boxes[0], [1.25, 0, 1.25], 1.6, 1.767767, 36, 'unpainted');
  checkBox(boxes[1], [3.75, 0, 1.25], 1.6, 1.457738, 24, 'low-detail');
  checkBox(boxes[2], [1.25, 0, 3.75], 1.6, 1.457738, 24, 'unpainted');
  checkBox(boxes[3], [3.75, 0, 3.75], 1.6, 1.060660, 16, 'low-detail');
  throwsRange(() => repairBoxes(new Uint8Array(1), G), 'cls 的数组类型或长度与尺寸不符');
});

test('覆盖和清晰度达标时返回分项、修复框和通过结论', () => {
  const atlas = same[0].rgba.slice();
  for (let y = 40; y < 48; y++) for (let x = 40; x < 48; x++) atlas[4 * (y * 48 + x) + 3] = 0;
  const gate = { decision: 'accept', outlierViews: [], dropViewParts: [] };
  const input = { views: same, cams, guide: G, atlas, seams, gate, frames: [frame()] };
  const r = critiqueProjection(input);
  approx(r.score, 97.625);
  assert.equal(r.verdict, 'pass');
  assert.deepEqual(r.parts, { coverage: 35, detail: 20, seams: 23.625, fidelity: 19 });
  assert.deepEqual(r.thresholds, DEFAULT_THRESHOLDS);
  assert.ok(Object.isFrozen(DEFAULT_THRESHOLDS));
  approx(r.metrics.coverage, 0.972222);
  approx(r.metrics.sceneRadius, 0.664680);
  assert.equal(r.repairBoxes.length, 1);
  checkBox(r.repairBoxes[0], [0.87, 0, 0.87], 0.123744, Math.sqrt(2) * 0.07, 64, 'unpainted', 1);
  assert.deepEqual(r.actions, []);

  const coarse = critiqueProjection(input, { minPxPerM: 500 });
  assert.equal(coarse.actions[0].reason, '表面清晰度 178.0 像素/米，低于 500');
  assert.equal(coarse.actions[0].params.views, 2);
  for (const decision of ['retry', 'escalate']) {
    assert.equal(critiqueProjection({ ...input, gate: { ...gate, decision } }).verdict, 'needs-repair');
  }
  for (const [edges, verdict] of [[20, 'pass'], [21, 'needs-repair']]) {
    assert.equal(critiqueProjection({ ...input, seams: { contrast: 1.5, edges } }).verdict, verdict);
  }
});

const consolidateAction = {
  op: 'consolidate', reason: '离群视角 1 个、离群（视角，部件）2 对，降权后重新整合',
  params: { dropViews: [5], dropViewParts: [{ view: 5, part: 1 }, { view: 5, part: 0 }] },
};
const coverageReason = '已绘制表面 75.0%，低于 88%';

test('覆盖不足和偏色按顺序触发整合、补画及小部件动作', () => {
  const input = rejectionInput(), r = critiqueProjection(input, { minPxPerM: 500 });
  approx(r.score, 72.274044);
  assert.equal(r.verdict, 'needs-repair');
  for (const [k, v] of Object.entries({ coverage: 29.829545, detail: 7.119498, seams: 18.125, fidelity: 17.2 })) approx(r.parts[k], v);
  approx(r.metrics.consistency, 0.900784);
  assert.deepEqual(r.metrics.outlierViews, [5]);
  assert.equal(r.metrics.partOutliers, 2);
  assert.equal(r.actions.length, 2);
  assert.deepEqual(r.actions[0], consolidateAction);
  const [target] = r.actions[1].params.targets;
  checkBox(target, [0.47, 0, 0.47], 0.830850, 0.664680, 2304, 'low-detail');
  assert.deepEqual(r.actions[1], { op: 'topUp', reason: coverageReason, params: { views: 5, targets: [target] } });

  const splitGuide = plane(48, 48);
  for (let p = 0; p < G.label.length; p++) {
    if (G.label[p] === 2) splitGuide.label[p] = p % 48 < 42 ? 3 : 2;
  }
  const split = critiqueProjection({ ...input, guide: splitGuide });
  assert.deepEqual(split.actions[2], { op: 'parts', reason: '部件 1、2 超过 35% 未绘制', params: { parts: [1, 2] } });
  const whole = { ...input, atlas: same[0].rgba, gate: null, seams };
  assert.equal(critiqueProjection(whole, { minConsistency: 0.95 }).verdict, 'needs-repair');
});

test('阈值、接缝、引导、观测和贴图按输入字段报错', () => {
  const input = rejectionInput();
  throwsRange(() => critiqueProjection(input, { minCoverage: -1 }), '无效的阈值 minCoverage');
  throwsRange(() => critiqueProjection(input, { foo: 1 }), '无效的阈值 foo');
  throwsRange(() => critiqueProjection(input, { maxSeamRatio: Infinity }), '无效的阈值 maxSeamRatio');
  throwsRange(() => critiqueProjection({ ...input, seams: {} }), 'seams 需要 contrast 和 edges');
  throwsRange(() => critiqueProjection({ ...input, atlas: new Float64Array(input.atlas) }), 'atlas 的数组类型或长度与尺寸不符');
  throwsRange(() => bakedShading(null, G), 'rgba 的数组类型或长度与尺寸不符');
  throwsRange(() => multiViewConsistency(same, { ...G, height: 0 }), '引导宽高必须是正整数');
  for (const key of ['pos', 'nrm', 'label']) {
    throwsRange(() => multiViewConsistency(same, { ...G, [key]: [] }), `guide.${key} 的数组类型或长度与尺寸不符`);
  }
  for (const key of ['rgba', 'trust']) {
    throwsRange(() => surfaceDetail([same[0], { ...same[1], [key]: [] }], cams, G), `views[1].${key} 的数组类型或长度与尺寸不符`);
  }
});

test('记录只保留判定、评分、复核摘要并独立复制数组', () => {
  const critic = critiqueProjection(rejectionInput(), { minPxPerM: 500 });
  const row = { view: 5, decision: 'retry', observed: 2304, carved: 0, masked: 2304, dropShare: 1, badParts: [0, 1] };
  const gate = { decision: 'retry', outlierViews: [5], dropViewParts: [], views: [{ ...row, extra: 1 }], weighted: [1] };
  const r = projectionRecord({ gate, critic });
  assert.deepEqual(Object.keys(r), ['version', 'gate', 'critic', 'validation']);
  assert.equal(PROJECTION_RECORD_VERSION, 1);
  assert.equal(r.version, 1);
  assert.equal(r.validation, null);
  assert.deepEqual(r.gate, { decision: 'retry', outlierViews: [5], views: [row] });
  assert.deepEqual(r.critic, {
    score: critic.score, verdict: critic.verdict, parts: critic.parts, metrics: critic.metrics,
    actions: [{ op: 'consolidate', reason: consolidateAction.reason }, { op: 'topUp', reason: coverageReason }],
  });
  assert.deepEqual(JSON.parse(JSON.stringify(r)), r);
  r.gate.outlierViews.push(9);
  r.gate.views[0].badParts.pop();
  r.critic.metrics.outlierViews.pop();
  assert.deepEqual(gate.outlierViews, [5]);
  assert.deepEqual(gate.views[0].badParts, [0, 1]);
  assert.deepEqual(critic.metrics.outlierViews, [5]);
  const summary = { support: 0.5, mae: 3, lowBandMae: 2, highBandMae: 1, highBandCorrelation: null };
  const part = { part: 0, samples: 5, support: 0.5, mae: 3 };
  const validation = { ...summary, eligible: 10, parts: [{ ...part, lowBandMae: 2 }], pairs: [] };
  const record = projectionRecord({ gate, critic, validation });
  assert.deepEqual(record.validation, { ...summary, parts: [part] });
  record.validation.parts[0].samples++;
  assert.equal(validation.parts[0].samples, 5);
  throwsRange(() => projectionRecord({ gate: {}, critic: {} }), 'gate 需要 gateProjection 的返回值');
  throwsRange(() => projectionRecord({ gate, critic: {} }), 'critic 需要 critiqueProjection 的返回值');
});

test('同一批输入连续评分的序列化结果逐位相同，输入保持原值', () => {
  const input = rejectionInput(), before = structuredClone(input);
  const run = () => JSON.stringify(critiqueProjection(input, { minPxPerM: 500 }));
  assert.equal(run(), run());
  assert.deepEqual(input, before);
});
