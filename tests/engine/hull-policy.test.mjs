import test from 'node:test';
import assert from 'node:assert/strict';
import { decomposeConvexHulls, decomposeConvexHullsPerPart, hullPolicyGroups } from '../../engine/form/hull.js';
import { decodePolicyTable, encodePolicyTable } from '../../engine/form/policy-mlp.js';
import { mulberry } from '../../engine/core/math.js';
import { hullTrainingShape } from '../../tools/policy/hull-shapes.mjs';

function torus(R, r, nu, nv) {
  const verts = [], tris = [];
  const id = (i, j) => (i % nu) * nv + j % nv;
  for (let i = 0; i < nu; i++) for (let j = 0; j < nv; j++) {
    const u = 2 * Math.PI * i / nu, w = 2 * Math.PI * j / nv;
    verts.push((R + r * Math.cos(w)) * Math.cos(u), r * Math.sin(w), (R + r * Math.cos(w)) * Math.sin(u));
    const a = id(i, j), b = id(i + 1, j), c = id(i + 1, j + 1), d = id(i, j + 1);
    tris.push(a, c, b, a, d, c);
  }
  return { verts: Float64Array.from(verts), tris: Uint32Array.from(tris) };
}

function elbow() {
  const xy = [[0, 0], [4, 0], [4, 1], [1, 1], [1, 4], [0, 4]];
  const verts = Float64Array.from([0, 1].flatMap(z => xy.flatMap(([x, y]) => [x, y, z])));
  const tris = [];
  for (const [a, b, c] of [[0, 1, 2], [0, 2, 3], [0, 3, 5], [3, 4, 5]]) tris.push(a, c, b, a + 6, b + 6, c + 6);
  for (let a = 0; a < 6; a++) {
    const b = (a + 1) % 6;
    tris.push(a, b, b + 6, a, b + 6, a + 6);
  }
  return { verts, tris: Uint32Array.from(tris) };
}

test('关闭策略保留圆环和直角体的原始分解', () => {
  const ring = torus(1, 0.3, 24, 12);
  const off = decomposeConvexHulls(ring);
  assert.equal(off.hulls.length, 1);
  assert.equal(off.hullVolume, 2.4596707315582282);
  assert.ok(!('policy' in off));
  assert.deepStrictEqual(decomposeConvexHulls(ring, { policy: false }), off);
  const shape = elbow();
  const result = decomposeConvexHulls(shape, { maxHulls: 2 });
  assert.ok(!('policy' in result));
  assert.deepStrictEqual(decomposeConvexHulls(shape, { maxHulls: 2, policy: false }), result);
});

const dims = [16, 32, 16, 1];
function oorTable() {
  return decodePolicyTable(encodePolicyTable({
    dims, weights: dims.slice(1).map((m, l) => new Int8Array(dims[l] * m)),
    biases: dims.slice(1).map(m => new Float32Array(m)), scales: [1, 1, 1],
    inputLo: new Int8Array(16), inputHi: new Int8Array(16),
  }));
}

function randomTable() {
  const rand = mulberry(9);
  return decodePolicyTable(encodePolicyTable({
    dims, weights: dims.slice(1).map((m, l) => Int8Array.from({ length: dims[l] * m }, () => Math.floor(255 * rand()) - 127)),
    scales: [1e-4, 1e-3, 1e-3], biases: dims.slice(1).map(m => Float64Array.from({ length: m }, () => rand() - 0.5)),
    inputLo: new Int8Array(16).fill(-127), inputHi: new Int8Array(16).fill(127),
  }));
}

test('内置策略多看一步，将圆环分为八个凸包', () => {
  const on = decomposeConvexHulls(torus(1, 0.3, 24, 12), { policy: true });
  assert.equal(on.policy.accepted, true);
  assert.equal(on.hulls.length, 8);
  assert.ok(on.concavity <= 0.2);
  assert.ok(on.policy.lookaheadSplits >= 1);
  assert.equal(on.policy.fallbackSteps, 0);
  assert.equal(on.policy.heuristicHullVolume, 2.4596707315582282);
});

test('超范围时穷举，体积相同时保留原分解的每个字段', () => {
  for (const [shape, opts] of [[elbow(), { maxHulls: 2, policy: true }], [torus(1, 0.3, 24, 12), { policy: oorTable() }]]) {
    const { policy, ...rest } = decomposeConvexHulls(shape, opts);
    assert.equal(policy.accepted, false);
    if (opts.policy !== true) {
      assert.ok(policy.fallbackSteps >= 1);
      assert.equal(policy.lookaheadSplits, 0);
    }
    assert.deepStrictEqual(rest, decomposeConvexHulls(shape, { ...opts, policy: false }));
  }
});

test('随机策略在八个造型上可重复，安全盖板逐件生效', () => {
  const table = randomTable();
  for (let seed = 30000; seed < 30008; seed++) {
    const shape = hullTrainingShape(seed);
    const on = decomposeConvexHulls(shape, { policy: table }), off = decomposeConvexHulls(shape);
    assert.ok(on.hullVolume <= off.hullVolume);
    assert.deepStrictEqual(decomposeConvexHulls(shape, { policy: table }), on);
    const { policy, ...rest } = on;
    if (!policy.accepted) assert.deepStrictEqual(rest, off);
  }
});

test('任一切面得分非有限时，整步回退且不多切一刀', () => {
  const shape = torus(1, 0.3, 12, 6), table = randomTable();
  table.biases[2][0] = NaN;
  const { policy, ...rest } = decomposeConvexHulls(shape, { policy: table });
  assert.deepStrictEqual(rest, decomposeConvexHulls(shape));
  assert.ok(policy.fallbackSteps > 0);
  assert.equal(policy.lookaheadSplits, 0);
  assert.equal(policy.accepted, false);
});

test('两个部件共用预算并累计每件的策略统计', () => {
  const a = elbow(), b = torus(1, 0.3, 12, 6);
  const mesh = {
    verts: Float64Array.of(...a.verts, ...b.verts.map((x, i) => i % 3 === 0 ? x + 10 : x)),
    tris: Uint32Array.of(...a.tris, ...b.tris.map(i => i + a.verts.length / 3)),
    triPart: new Uint16Array((a.tris.length + b.tris.length) / 3).fill(1, a.tris.length / 3),
  };
  const off = decomposeConvexHullsPerPart(mesh);
  assert.deepStrictEqual(decomposeConvexHullsPerPart(mesh, { policy: false }), off);
  assert.ok(!('policy' in off));
  const on = decomposeConvexHullsPerPart(mesh, { policy: true });
  assert.ok(on.hullVolume <= off.hullVolume);
  for (const key of ['accepted', 'fallbackSteps', 'lookaheadSplits']) assert.ok(Number.isInteger(on.policy[key]));
  assert.ok(on.policy.accepted >= 0 && on.policy.accepted <= 2);
  assert.deepStrictEqual(decomposeConvexHullsPerPart(a, { policy: true }), decomposeConvexHulls(a, { policy: true }));
});

test('圆环的两步精确下降及中切面的几何特征', () => {
  const { groups, count, concavity } = hullPolicyGroups(torus(1, 0.3, 16, 8));
  assert.equal(count, 8);
  assert.ok(Math.abs(concavity - 0.187) < 0.001);
  assert.deepStrictEqual(groups.map(g => g.features.length), [21, 21, 21, 35, 35, 35, 35]);
  const best = Math.max(...groups[0].targets), index = groups[0].targets.indexOf(best);
  assert.ok(Math.abs(best - 0.22107) < 1e-4);
  assert.equal(index % 7, 3);
  const f = groups[0].features[index];
  assert.deepStrictEqual([f[0], f[1], f[2], f[3], f[6]], [0.5, 0, 1, 0, 1]);
  assert.ok(Math.abs(f[4] - 0.5) < 1e-9);
  for (const { features, targets } of groups) {
    assert.ok(targets instanceof Float64Array && targets.length === features.length);
    assert.ok(targets.every(x => x >= 0 && x <= 1));
    assert.ok(features.every(x => x instanceof Float64Array && x.length === 16 && x.every(Number.isFinite)));
  }
  assert.deepStrictEqual(hullPolicyGroups({ verts: new Float64Array(), tris: new Uint32Array() }), { groups: [], count: 0, concavity: 0 });
});

test('拒绝无效策略、编码表和结构不符的解码表', () => {
  const entry = encodePolicyTable({ dims: [1, 1], weights: [[0]], scales: [1], biases: [[0]], inputLo: [0], inputHi: [0] });
  for (const policy of ['x', {}, { dims }, entry, decodePolicyTable(entry), null, 0]) {
    assert.throws(() => decomposeConvexHulls(elbow(), { policy }),
      { name: 'RangeError', message: '凸包策略必须是 true 或 16→32→16→1 的已解码权重表' });
  }
});

test('不带策略时照旧只在切分循环里读上限：空网格配非数字上限仍返回空结果', () => {
  const empty = { verts: new Float32Array(0), tris: new Uint32Array(0) };
  assert.deepStrictEqual(decomposeConvexHulls(empty, { maxHulls: 2n }), { hulls: [], names: [], concavity: 0, hullVolume: 0 });
});
