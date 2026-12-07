import test from 'node:test';
import assert from 'node:assert/strict';
import { crossViewAgreement, surfaceLowPass } from '../../engine/look/proj-validate.js';

const col = (x, y, c) => 0.3 + 0.2 * x + 0.1 * y + 0.1 * c + 0.05 * ((Math.floor(x * 20) + Math.floor(y * 20)) & 1);
function frame(W, H, eye, tanHalf, { shift = 0 } = {}) {
  const n = W * H, aspect = W / H, f = 1 / tanHalf, near = 0.1, far = 100;
  const fr = { width: W, height: H, color: new Float32Array(4 * n), pos: new Float32Array(3 * n), dist: new Float32Array(n),
    nrm: new Float32Array(3 * n), label: new Uint32Array(n), eye: [...eye], viewProj: new Float64Array(16) };
  const M = fr.viewProj, p0 = f / aspect, p2 = (far + near) / (near - far), p3 = 2 * far * near / (near - far);
  M[0] = p0; M[5] = f; M[10] = p2; M[11] = -1; M[12] = -p0 * eye[0]; M[13] = -f * eye[1]; M[14] = p2 * -eye[2] + p3; M[15] = eye[2];
  for (let j = 0; j < H; j++) for (let i = 0; i < W; i++) {
    const nx = ((i + 0.5) / W) * 2 - 1, ny = 1 - ((j + 0.5) / H) * 2;
    const x = eye[0] + nx * tanHalf * aspect * eye[2], y = eye[1] + ny * tanHalf * eye[2];
    if (Math.abs(x) > 1 || Math.abs(y) > 1) continue;
    const p = j * W + i, l = x < 0 ? 1 : 2;
    fr.label[p] = l; fr.pos.set([x, y, 0], 3 * p); fr.nrm.set([0, 0, 1], 3 * p);
    fr.dist[p] = Math.hypot(x - eye[0], y - eye[1], eye[2]);
    for (let c = 0; c < 3; c++) fr.color[4 * p + c] = col(x, y, c) + (l === 2 ? shift : 0);
    fr.color[4 * p + 3] = 1;
  }
  return fr;
}
const A = frame(64, 48, [0, 0, 3], 0.4), B = frame(80, 60, [0.3, 0.1, 2.5], 0.45);

function near(actual, expected) {
  assert.ok(Number.isFinite(actual) && Math.abs(actual - expected) <= 1e-5, `${actual} 与 ${expected} 的差超过 1e-5`);
}

test('两张不同大小的画面按部件和有向视角对汇总', () => {
  const r = crossViewAgreement([A, B]);
  assert.equal(r.eligible, 863);
  assert.equal(r.samples, 792);
  near(r.support, 0.917729);
  near(r.mae, 0.610937);
  near(r.lowBandMae, 0.700844);
  near(r.highBandMae, 0.148795);
  near(r.highBandCorrelation, 0.997525);
  assert.deepEqual(r.parts.map(({ part, eligible, samples }) => [part, eligible, samples]), [[0, 419, 408], [1, 444, 384]]);
  near(r.parts[0].support, 0.973747);
  near(r.parts[0].mae, 0.585937);
  near(r.parts[1].support, 0.864865);
  near(r.parts[1].mae, 0.6375);
  assert.deepEqual(r.pairs.map(({ from, to, eligible, samples }) => [from, to, eligible, samples]), [[0, 1, 288, 288], [1, 0, 575, 504]]);
  assert.equal(r.pairs[0].support, 1);
  near(r.pairs[0].mae, 0.577734);
  assert.equal(r.pairs[0].highBandCorrelation, null);
  near(r.pairs[1].support, 0.876522);
  near(r.pairs[1].mae, 0.629911);
  near(r.pairs[1].highBandCorrelation, 0.997938);
});

test('单个部件偏色时匹配数固定，偏差落在底色', () => {
  const shifted = frame(80, 60, [0.3, 0.1, 2.5], 0.45, { shift: 0.2 });
  const r = crossViewAgreement([A, shifted]);
  assert.equal(r.eligible, 863);
  assert.equal(r.samples, 792);
  assert.equal(r.support, 792 / 863);
  near(r.parts[0].mae, 0.585937);
  near(r.parts[1].mae, 50.920313);
  near(r.parts[1].lowBandMae, 50.878148);
  near(r.parts[1].highBandMae, 0.073911);
  near(r.mae, 24.990483);
});

test('同一相机拍两次，表面完全匹配', () => {
  const r = crossViewAgreement([A, frame(64, 48, [0, 0, 3], 0.4)]);
  assert.equal(r.eligible, 576);
  assert.equal(r.support, 1);
  assert.equal(r.mae, 0);
  assert.equal(r.highBandCorrelation, 1);
});

test('对方看不到时仍保留可比点', () => {
  const r = crossViewAgreement([A, frame(64, 48, [5, 5, 3], 0.1)]);
  assert.equal(r.eligible, 288);
  assert.equal(r.support, 0);
  assert.equal(r.samples, 0);
  assert.equal(r.mae, 0);
  assert.equal(r.lowBandMae, 0);
  assert.equal(r.highBandMae, 0);
  assert.equal(r.highBandCorrelation, null);
  assert.equal(r.pairs[1].eligible, 0);
  assert.equal(r.pairs[1].support, 0);
});

test('步长为一时逐像素复核', () => {
  const r = crossViewAgreement([A, B], { stride: 1 });
  assert.equal(r.eligible, 3406);
  near(r.support, 0.930123);
  near(r.mae, 0.621804);
});

test('两侧都检验深度跳变和正对阈值，位置超差只扣匹配数', () => {
  const a = frame(3, 3, [0.25, 0, 3], 0.01);
  const b = frame(3, 3, [0.25, 0, 3], 0.01);
  function counts() {
    return crossViewAgreement([a, b], { stride: 1, margin: 1 }).pairs.map(p => [p.eligible, p.samples]);
  }
  assert.deepEqual(counts(), [[1, 1], [1, 1]]);
  b.dist[1] += 1;
  assert.deepEqual(counts(), [[1, 0], [0, 0]]);
  b.dist[1] = a.dist[1];
  b.nrm.set([1, 0, 0], 3 * 4);
  assert.deepEqual(counts(), [[1, 0], [0, 0]]);
  b.nrm.set([0, 0, 1], 3 * 4);
  b.pos[3 * 4 + 2] = -0.1;
  assert.deepEqual(counts(), [[1, 0], [1, 0]]);
});

test('方形低通只取同部件的像素，输出逐像素 RGB', () => {
  const c = Float32Array.from([0, 0.3, 1, 0.6, 0.9, 0.5].flatMap(v => [v, v, v, 1]));
  const label = new Uint32Array([1, 1, 2, 1, 1, 2]);
  const low = surfaceLowPass(c, label, 3, 2, 1);
  assert.ok(low instanceof Float64Array);
  assert.equal(low.length, 18);
  [0.45, 0.45, 0.75, 0.45, 0.45, 0.75].forEach((v, p) => {
    for (let i = 0; i < 3; i++) near(low[3 * p + i], v);
  });
  label[2] = 0;
  assert.deepEqual([...surfaceLowPass(c, label, 3, 2, 0).slice(6, 9)], [0, 0, 0]);
  assert.throws(() => surfaceLowPass(c, label, 3, 2, -1), { name: 'RangeError', message: 'radius 必须是非负整数' });
});

test('同一输入的两次汇总逐位相同', () => {
  assert.equal(JSON.stringify(crossViewAgreement([A, B])), JSON.stringify(crossViewAgreement([A, B])));
});

test('按字段和选项顺序报告原文错误', () => {
  for (const [frames, options, message] of [
    [[A], {}, '至少需要两帧'],
    [[A, null], {}, 'frames[1] 宽高必须是正整数'],
    [[A, { ...B, color: new Float64Array(B.color.length), pos: [] }], {}, 'frames[1].color 的数组类型或长度与尺寸不符'],
    [[A, { ...B, dist: B.dist.subarray(1) }], {}, 'frames[1].dist 的数组类型或长度与尺寸不符'],
    [[{ ...A, viewProj: A.viewProj.slice(1) }, B], {}, 'frames[0].viewProj 必须是 16 个有限数'],
    [[A, { ...B, eye: [0, Infinity, 1] }], { stride: 0 }, 'frames[1].eye 必须是 3 个有限数'],
    [[A, B], { stride: 0, margin: 0 }, 'stride 必须是正整数'],
    [[A, B], { margin: 0, minCos: 2 }, 'margin 必须是正整数'],
    [[A, B], { minCos: 2 }, 'minCos 必须在 0 到 1 之间'],
    [[A, B], { radius: 0.5 }, 'radius 必须是非负整数'],
  ]) {
    assert.throws(() => crossViewAgreement(frames, options), { name: 'RangeError', message });
  }
});
