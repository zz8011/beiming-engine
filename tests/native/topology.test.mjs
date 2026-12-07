// 世界坐标下的拓扑指标、穿刺面数对和凸包形状。
import test from 'node:test';
import assert from 'node:assert/strict';
import { topologyMetrics, countPiercingPairs, checkHull, PIERCING_PAIR_BUDGET, PIERCING_SCAN_BUDGET } from '../../engine/native/bridge/topology.mjs';

function mesh(points, corners) {
  return { positions: new Float64Array(points.flat()), indices: new Uint32Array(corners) };
}
function near(actual, expected) {
  assert.ok(Math.abs(actual - expected) < 1e-12, `${actual} 与 ${expected} 不符`);
}
function equilateral(q) {
  near(q.min, 1);
  near(q.mean, 1);
  assert.equal(q.sliverPct, 0);
}

test('正八面体的六个顶点均为四度，八个等边面封闭', () => {
  const data = mesh([[1,0,0], [-1,0,0], [0,1,0], [0,-1,0], [0,0,1], [0,0,-1]],
    [0,2,4, 2,1,4, 1,3,4, 3,0,4, 2,0,5, 1,2,5, 3,1,5, 0,3,5]);
  const t = topologyMetrics(data);
  assert.equal(t.valIrr, 1);
  assert.equal(t.sl1k, 0);
  assert.equal(t.zfPct, 0);
  equilateral(t.triQuality);
});

test('正二十面体每个顶点的度均为五', () => {
  const phi = (1 + Math.sqrt(5)) / 2, points = [], corners = [];
  for (const a of [-1, 1]) for (const b of [-phi, phi]) points.push([0,a,b], [a,b,0], [b,0,a]);
  // 棱长为 2，三个顶点两两相邻即构成一个面。
  const adjacent = (a, b) => Math.abs(Math.hypot(...points[a].map((x, k) => x - points[b][k])) - 2) < 1e-12;
  for (let a = 0; a < points.length; a++) for (let b = 0; b < a; b++) for (let c = 0; c < b; c++) {
    if (adjacent(a, b) && adjacent(b, c) && adjacent(c, a)) corners.push(a, b, c);
  }
  assert.equal(corners.length, 3 * 20);
  const t = topologyMetrics(mesh(points, corners));
  assert.equal(t.valIrr, 0);
  equilateral(t.triQuality);
});

test('六边形扇只有外圈六点不规则，边界环计作一个小洞', () => {
  const points = [[0, 0, 0]], corners = [];
  for (let k = 0; k < 6; k++) {
    points.push([Math.cos(k * Math.PI / 3), Math.sin(k * Math.PI / 3), 0]);
    corners.push(0, k + 1, (k + 1) % 6 + 1);
  }
  const t = topologyMetrics(mesh(points, corners));
  assert.equal(t.valIrr, 6 / 7);
  assert.equal(t.sl1k, 1000 / 6);
  assert.equal(t.zfPct, 0);
  equilateral(t.triQuality);
});

test('规则三角网格平面的内部点均为六度，十六点的边界不计入小洞', () => {
  const points = [], corners = [], n = 5;
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
    points.push([x + y / 2, y * Math.sqrt(3) / 2, 0]);
    const i = y * n + x;
    if (x + 1 < n && y + 1 < n) corners.push(i, i+1, i+n, i+1, i+n+1, i+n);
  }
  const t = topologyMetrics(mesh(points, corners));
  assert.equal(t.valIrr, 16 / 25);
  assert.equal(t.sl1k, 0);
  equilateral(t.triQuality);
});

test('单个等腰直角三角形有三点边界环，未引用顶点不计', () => {
  const t = topologyMetrics(mesh([[0,0,0], [1,0,0], [0,1,0], [7,8,9]], [0,1,2]));
  assert.equal(t.valIrr, 1);
  assert.equal(t.sl1k, 1000);
  near(t.triQuality.min, Math.sqrt(3) / 2);
  near(t.triQuality.mean, Math.sqrt(3) / 2);
});

const tetra = [[1,1,1], [1,-1,-1], [-1,1,-1], [-1,-1,1]];
const outward = [0,1,2, 0,3,1, 0,2,3, 1,3,2];

test('四面体一条棱多接一个零面积面：非流形边留下开链', () => {
  const t = topologyMetrics(mesh([...tetra, [1,0,0]], [...outward, 0,1,4]));
  assert.equal(t.valIrr, 1);
  assert.equal(t.sl1k, 0);
  assert.equal(t.zfPct, 20);
  assert.equal(t.triQuality.min, 0);
  near(t.triQuality.mean, 4 / 5);
  assert.equal(t.triQuality.sliverPct, 20);
});

test('同一面可贡献两条相同的半边，退化面的独立顶点仍计入度数', () => {
  const data = mesh([[0,0,0], [1,0,0], [0,1,0], [1,1,0]], [0,1,2, 0,1,1, 3,3,3]);
  const t = topologyMetrics(data);
  assert.equal(t.sl1k, 0);
  assert.equal(t.valIrr, 1);
  assert.equal(t.zfPct, 200 / 3);
  assert.equal(t.triQuality.sliverPct, 200 / 3);
});

test('空网格和世界面积门槛的边界', () => {
  assert.deepEqual(topologyMetrics(mesh([], [])), { valIrr: 0, sl1k: 0, zfPct: 0, triQuality: { min: 1, mean: 1, sliverPct: 0 } });
  const scaled = s => topologyMetrics(mesh([[0,0,0], [s,0,0], [0,s,0]], [0,1,2]));
  assert.deepEqual(scaled(1e-6).triQuality, { min: 0, mean: 0, sliverPct: 100 });
  assert.equal(scaled(1e-6).zfPct, 100);
  assert.equal(scaled(2e-6).zfPct, 0);
  near(scaled(2e-6).triQuality.min, Math.sqrt(3) / 2);
});

const base = [[0,0,0], [2,0,0], [0,2,0]];
const through = [[0.5,0.5,-1], [0.5,0.5,1], [-1,-1,0]];
function pair(other, ids = [0,1], corners = [0,1,2, 3,4,5]) {
  return countPiercingPairs({ ...mesh([...base, ...other], corners), triInstance: new Uint32Array(ids) });
}

test('竖边穿入面内部：无序对只计一次，按节点实例拆分', () => {
  assert.deepEqual(pair(through), { total: 1, within: 0, cross: 1 });
  assert.deepEqual(pair(through, [4,4]), { total: 1, within: 1, cross: 0 });
  assert.deepEqual(pair(through, [0,1], [3,4,5, 0,1,2]), { total: 1, within: 0, cross: 1 });
});

test('贴点、贴边、共面、退化、共用顶点号均不算穿刺', () => {
  const none = { total: 0, within: 0, cross: 0 };
  assert.deepEqual(pair(through.map(([x,y,z]) => [x,y,z+1])), none);
  assert.deepEqual(pair([[0,0,-1], [1,0,1], [2,0,-1]]), none);
  assert.deepEqual(pair([[0.1,0.1,0], [1,0.1,0], [0.1,1,0]]), none);
  assert.deepEqual(pair([through[0], through[1], through[1]]), none);
  assert.deepEqual(pair(through, [0,1], [0,1,2, 3,4,0]), none);
});

test('凸包先检查封闭有向边和被引用顶点数，再检查体积', () => {
  const data = mesh([...tetra, [500,500,500]], outward);
  const shape = (indices = data.indices, maxVerts = 4) => checkHull({ ...data, indices, name: 'UCX_solid_01', maxVerts });
  assert.deepEqual(shape(), { verts: 4, faces: 4, volume: 8/3 });
  assert.throws(() => shape(data.indices.slice(3)), { message: '不封闭（3 条边不是一正一反；同一位置的顶点要先焊接成同一个顶点号）' });
  assert.throws(() => shape(new Uint32Array([0,1,2, 2,1,0])), { message: '顶点 3 个，超出 4~4' });
  assert.throws(() => shape(data.indices.slice().reverse()), { message: '法线朝内或体积为零' });
});

test('穿刺的顶点贴面比例、重心边距、共面距离与法向长度门槛分别生效', () => {
  // 两条候选边的投影都在底面内部，底面的边无法反向穿刺。
  const probe = (x, below, above, width) => pair([[x,0.5,-below], [x,0.5,above], [x,0.5 + width,above]]).total;
  assert.equal(probe(0.5, 0.5e-6, 1, 0.25), 0);
  assert.equal(probe(0.5, 2e-6, 1, 0.25), 1);
  assert.equal(probe(1e-6, 1, 1, 0.25), 0);
  assert.equal(probe(4e-6, 1, 1, 0.25), 1);
  // 离底面不到两面较大包围盒对角线的百亿分之一，按共面处理。
  assert.equal(probe(0.5, 1e-10, 1e-10, 0.25), 0);
  assert.equal(probe(0.5, 1e-9, 1e-9, 0.25), 1);
  // 法向长度（两倍面积）低于 1e-14 的面按退化面跳过。
  const tiny = h => pair([[0.5,0.5,-h], [0.5,0.5,h], [0.5,0.5 + h,h]]).total;
  assert.equal(tiny(5e-8), 0);
  assert.equal(tiny(1e-7), 1);
});

test('交线两端分别落在两面的边上、中段穿过两面内部，仍算一对穿插', () => {
  // 竖直面与底面交于 y=0.5 上 x∈[0,1.5]：两端在底面的两条边上，也在竖直面的两条边上。
  assert.deepEqual(pair([[0.75,0.5,-1], [-0.75,0.5,1], [2.25,0.5,1]]), { total: 1, within: 0, cross: 1 });
});

test('竖直面立在底面的边上、或从底面的边穿过，交线全在底面边界上，不算穿插', () => {
  const none = { total: 0, within: 0, cross: 0 };
  assert.deepEqual(pair([[0.5,0,0], [1.5,0,0], [1,0,1]]), none);
  assert.deepEqual(pair([[0.5,0,-1], [1.5,0,-1], [1,0,1]]), none);
});

test('数到超过上限即停，候选对预算用完时报没做完', () => {
  const shifted = through.map(([x,y,z]) => [x + 0.5, y, z]);
  const data = { ...mesh([...base, ...through, ...shifted], [0,1,2, 3,4,5, 6,7,8]), triInstance: new Uint32Array(3) };
  assert.equal(countPiercingPairs(data).total, 2);
  assert.equal(countPiercingPairs({ ...data, limit: 0 }).total, 1);
  assert.equal(countPiercingPairs({ ...data, limit: 1 }).total, 2);
  assert.ok(Number.isInteger(PIERCING_PAIR_BUDGET) && PIERCING_PAIR_BUDGET > 0);
  assert.throws(() => countPiercingPairs({ ...data, budget: 1 }), { message: '自交检查没做完：已扫 1 对候选，预算 1 对' });
});

test('预算只数包围盒相交的候选：规整的大平面不会因为扫描量大被判没做完', () => {
  const n = 30, points = [], corners = [];
  for (let y = 0; y <= n; y++) for (let x = 0; x <= n; x++) points.push([x, y, 0]);
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
    const a = y * (n + 1) + x, b = a + 1, c = a + n + 1, d = c + 1;
    corners.push(a, b, d, a, d, c);
  }
  const data = { ...mesh(points, corners), triInstance: new Uint32Array(corners.length / 3) };
  assert.deepEqual(countPiercingPairs({ ...data, budget: 50_000 }), { total: 0, within: 0, cross: 0 });
  // 只在扫描轴上挨着的面对不占候选预算，但扫描本身也有上限：排布极端的海量面到点就报没做完，不会一直跑
  assert.ok(Number.isInteger(PIERCING_SCAN_BUDGET) && PIERCING_SCAN_BUDGET > PIERCING_PAIR_BUDGET);
  assert.throws(() => countPiercingPairs({ ...data, scanBudget: 1000 }), { message: '自交检查没做完：扫描轴上已比较 1000 对面，预算 1000 对' });
});

test('凸包须是一个连通外壳，凸性按自身尺度判断', () => {
  const twin = mesh([...tetra, ...tetra], [...outward, ...outward.map(i => i + 4)]);
  assert.throws(() => checkHull({ ...twin, name: 'UCX_twin_01' }), { message: '有 2 个互不相连的外壳，一个凸包只能有一个' });
  const cubePoints = [[-1,-1,-1], [1,-1,-1], [1,1,-1], [-1,1,-1], [-1,-1,1], [1,-1,1], [1,1,1], [-1,1,1]];
  const cubeCorners = [0,2,1, 0,3,2, 4,5,6, 4,6,7, 0,1,5, 0,5,4, 1,2,6, 1,6,5, 2,3,7, 2,7,6, 3,0,4, 3,4,7];
  const dented = cubePoints.map((p, i) => (i === 6 ? p.map(x => x - 0.1) : p).map(x => x * 1e-8));
  assert.throws(() => checkHull({ ...mesh(dented, cubeCorners), name: 'UCX_tiny_01' }), /^Error: 不凸（顶点 \d+ 在面 \d+ 外 .* 米）$/);
});

test('凸包的位置按 32 位浮点存：被取整带出平面的顶点不算凹，真凹陷照样判得出', () => {
  // 斜放的二十四边棱柱（半径 30 米、高 20 米），盖子从一个顶点扇形剖分；dent 把顶盖上的一个顶点沿轴往里压。
  const prism = (offset, dent = 0) => {
    const n = 24, points = [], corners = [];
    for (const y of [0, 20]) for (let i = 0; i < n; i++) {
      const a = 2 * Math.PI * i / n;
      points.push([30 * Math.cos(a), y - (i === 0 && y ? dent : 0), 30 * Math.sin(a)]);
    }
    // 绕 x 转 0.6、再绕 z 转 0.4 弧度：盖子不和坐标轴对齐，取整才会把共面的顶点带出平面。
    const cx = Math.cos(0.6), sx = Math.sin(0.6), cz = Math.cos(0.4), sz = Math.sin(0.4);
    for (const p of points) {
      const x = p[0], y = cx * p[1] - sx * p[2], z = sx * p[1] + cx * p[2];
      p[0] = cz * x - sz * y + offset[0]; p[1] = sz * x + cz * y + offset[1]; p[2] = z + offset[2];
    }
    for (let i = 1; i < n - 1; i++) corners.push(0, i, i + 1, n, n + i + 1, n + i);
    for (let i = 0; i < n; i++) { const j = (i + 1) % n; corners.push(i, n + i, n + j, i, n + j, j); }
    return mesh(points, corners);
  };
  const stored = data => ({ ...data, positions: Float64Array.from(Float32Array.from(data.positions)), name: 'UCX_prism_01' });
  const volume = 24 / 2 * 30 * 30 * Math.sin(2 * Math.PI / 24) * 20;
  for (const offset of [[0, 0, 0], [120, 40, -90], [1200, 400, -900]]) {
    const shape = checkHull(stored(prism(offset)));
    assert.equal(shape.verts, 48);
    assert.equal(shape.faces, 92);
    assert.ok(Math.abs(shape.volume / volume - 1) < 1e-5, `偏移 ${offset}：体积 ${shape.volume}`);
  }
  // 压进去半毫米（对角线的十万分之一不到）就判得出；取整量在这个位置约 0.015 毫米。
  for (const dent of [0.0005, 0.05]) {
    assert.throws(() => checkHull(stored(prism([120, 40, -90], dent))), /^Error: 不凸（顶点 \d+ 在面 \d+ 外 .* 米）$/);
  }
});
