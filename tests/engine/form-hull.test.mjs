import test from 'node:test';
import assert from 'node:assert/strict';
import { mulberry } from '../../engine/core/math.js';
import {
  computeConvexHull, hullPlanes, candidateAxes, splitTrisByPlane, decomposeConvexHulls,
  decomposeConvexHullsPerPart, hullSignedDistancePoint, hullPairIntersects, hullRayIntersect,
} from '../../engine/form/hull.js';

const dot = (a, b) => a.reduce((sum, v, i) => sum + v * b[i], 0);
const sub = (a, b) => a.map((x, i) => x - b[i]);
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const close = (a, b, eps = 1e-12) => assert.ok(Math.abs(a - b) <= eps, `${a} ≠ ${b}`);
const corners = [];
for (const x of [0, 1]) for (const y of [0, 1]) for (const z of [0, 1]) corners.push([x, y, z]);
const cube = () => computeConvexHull(corners.flat());
const points = mesh => Array.from({ length: mesh.verts.length / 3 }, (_, i) => Array.from(mesh.verts.subarray(3 * i, 3 * i + 3)));

function measures(mesh) {
  const pts = points(mesh);
  let area = 0, volume = 0;
  for (let t = 0; t < mesh.tris.length; t += 3) {
    const [a, b, c] = Array.from(mesh.tris.subarray(t, t + 3), i => pts[i]);
    const n = cross(sub(b, a), sub(c, a));
    area += Math.hypot(...n) / 2;
    volume += dot(a, n) / 6;
  }
  return { area, volume };
}

function closed(mesh) {
  const edges = new Map();
  for (let t = 0; t < mesh.tris.length; t += 3) for (let j = 0; j < 3; j++) {
    const a = mesh.tris[t + j], b = mesh.tris[t + (j + 1) % 3];
    assert.notEqual(a, b);
    const key = Math.min(a, b) + ',' + Math.max(a, b);
    if (!edges.has(key)) edges.set(key, []);
    edges.get(key).push(Math.sign(a - b));
  }
  for (const directions of edges.values()) assert.deepEqual(directions.sort(), [-1, 1]);
}

// 壳的厚度：模型坐标来自 32 位浮点，离壳不到「最大坐标绝对值 × 2^-20」的点算在壳上，不保证严格在内侧。
const SKIN = 2 ** -20;
const skinOf = pts => Math.max(...pts.flat().map(Math.abs)) * SKIN;
// 任意朝向、离原点几十米、坐标取成单精度：细分平面上的点离理想平面有 1e-6 米量级的偏差。
function noisy(pts, rand) {
  const [ca, sa, cb, sb, cc, sc] = [0, 0, 0].flatMap(() => { const t = rand() * 2 * Math.PI; return [Math.cos(t), Math.sin(t)]; });
  const offset = [0, 0, 0].map(() => rand() * 40 - 20);
  return pts.map(([x, y, z]) => {
    [x, y] = [ca * x - sa * y, sa * x + ca * y];
    [y, z] = [cb * y - sb * z, sb * y + cb * z];
    [x, z] = [cc * x - sc * z, sc * x + cc * z];
    return [x, y, z].map((v, i) => Math.fround(v + offset[i]));
  });
}
// 半边长 1 × 1.7 × 0.6 的盒子，每个面铺 (n+1)² 个点。
function gridBox(n) {
  const half = [1, 1.7, 0.6], out = [];
  for (let axis = 0; axis < 3; axis++) for (const side of [-1, 1]) for (let i = 0; i <= n; i++) for (let j = 0; j <= n; j++) {
    const p = [0, 0, 0];
    p[axis] = side * half[axis];
    p[(axis + 1) % 3] = (2 * i / n - 1) * half[(axis + 1) % 3];
    p[(axis + 2) % 3] = (2 * j / n - 1) * half[(axis + 2) % 3];
    out.push(p);
  }
  return out;
}
// n 边棱柱：上下两圈是角，中间两圈落在侧棱上，两个盖心落在盖面里。
function prism(n) {
  const out = [[0, 1, 0], [0, -1, 0]];
  for (let i = 0; i < n; i++) for (const y of [-1, -0.3, 0.4, 1]) out.push([Math.cos(2 * Math.PI * i / n), y, Math.sin(2 * Math.PI * i / n)]);
  return out;
}
// 经纬球：两极各一个点，中间 n-1 圈每圈 2n 个点，全部是角。
function globe(n) {
  const out = [[0, 1, 0], [0, -1, 0]];
  for (let i = 1; i < n; i++) for (let j = 0; j < 2 * n; j++) {
    const t = Math.PI * i / n, u = Math.PI * j / n;
    out.push([Math.sin(t) * Math.cos(u), Math.cos(t), Math.sin(t) * Math.sin(u)]);
  }
  return out;
}
const worstGap = (hull, pts) => Math.max(...pts.map(p => hullSignedDistancePoint(hull, p)));
function subsetOf(hull, pts) {
  const key = p => p.map(v => Object.is(v, -0) ? '-0' : String(v)).join(',');   // 正负零也要分得开
  const keys = new Set(pts.map(key));
  for (const p of points(hull)) assert.ok(keys.has(key(p)), '凸包顶点必须取自输入点');
}

function planes(mesh) {
  const values = hullPlanes(mesh);
  return Array.from({ length: values.length / 4 }, (_, i) => Array.from(values.subarray(4 * i, 4 * i + 4)));
}

test('面内点、棱上点、重复点和内部点都不占立方体顶点预算', () => {
  const input = [[0.5, 0.5, 1], [0, 0, 0.5], [0, 0.5, 0], [0.5, 0.5, 0.5], ...corners, ...corners].flat();
  const hull = computeConvexHull(input, { maxVerts: 8 });
  assert.ok(hull.verts instanceof Float64Array && hull.tris instanceof Uint32Array);
  assert.equal(hull.verts.length, 24);
  close(measures(hull).volume, 1);
  closed(hull);
  for (const [x, y, z, d] of planes(hull)) {
    close(Math.hypot(x, y, z), 1);
    close(d - (x + y + z) / 2, 0.5);
  }
  assert.deepEqual(computeConvexHull(input, { maxVerts: 8 }), hull);
});

test('固定种子点云全部落在闭合凸包内，截断预算和退化输入可重复', () => {
  const next = mulberry(152);
  const input = Float64Array.from({ length: 600 * 3 }, () => next());
  const hull = computeConvexHull(input, { maxVerts: 256 });
  closed(hull);
  for (const [x, y, z, d] of planes(hull)) for (let i = 0; i < input.length; i += 3) {
    assert.ok(x * input[i] + y * input[i + 1] + z * input[i + 2] <= d + 2 * SKIN);
  }
  const cloud = Array.from({ length: 600 }, (_, i) => Array.from(input.subarray(3 * i, 3 * i + 3)));
  assert.ok(worstGap(hull, cloud) <= 2 * skinOf(cloud), '棱和角外面也不许漏点');
  subsetOf(hull, cloud);
  const small = computeConvexHull(input, { maxVerts: 12 });
  assert.equal(small.verts.length / 3, 12);
  closed(small);
  assert.deepEqual(computeConvexHull(input, { maxVerts: 12 }), small);
  assert.equal(computeConvexHull(input, { maxVerts: 1 }).verts.length / 3, 4);
  assert.deepEqual(computeConvexHull(input, { maxVerts: 1000 }), hull);
  assert.equal(computeConvexHull(corners.slice(0, 3).flat()), null);
  assert.equal(computeConvexHull(corners.map(([x, y]) => [x, y, 2 * x - y]).flat()), null);
  assert.equal(computeConvexHull([0, 1, 2, 3].flatMap(x => [x, 2 * x, -x])), null);
});

test('包内和面、棱、角外的欧氏距离以及裁过半空间的射线区间', () => {
  const h = cube();
  for (const [p, distance] of [
    [[0.5, 0.25, 0.5], -0.25], [[1, 0.3, 0.5], 0], [[2, 0.3, 0.5], 1],
    [[2, 2, 0.5], Math.sqrt(2)], [[2, 2, 2], Math.sqrt(3)],
  ]) close(hullSignedDistancePoint(h, p), distance);
  assert.deepEqual(hullRayIntersect(h, [-1, 0.5, 0.5], [2, 0, 0]), { tEnter: 0.5, tExit: 1 });
  assert.deepEqual(hullRayIntersect(h, [-1, 0, 0.5], [1, 1, 0]), { tEnter: 1, tExit: 1 });
  assert.equal(hullRayIntersect(h, [2, 0, 0.5], [0, 1, 0]), null);
  assert.deepEqual(hullRayIntersect(h, [0.5, 0.5, 0.5], [0, 1, 0]), { tEnter: 0, tExit: 0.5 });
  assert.deepEqual(hullRayIntersect(h, [-1, 0.5, 0.5], [1, 0, 0], { tMin: 1.25, tMax: 1.75 }), { tEnter: 1.25, tExit: 1.75 });
  assert.equal(hullRayIntersect(h, [-1, 0.5, 0.5], [1, 0, 0], { tMax: 0.9 }), null);
});

test('相交、分开、贴面，以及面法线投影全部重叠的错位长条', () => {
  const h = cube();
  const shifted = x => computeConvexHull(corners.flatMap(([a, b, c]) => [a + x, b, c]));
  assert.equal(hullPairIntersects(h, shifted(0.9)), true);
  assert.equal(hullPairIntersects(h, shifted(1)), false);
  assert.equal(hullPairIntersects(h, shifted(2)), false);
  const r = Math.SQRT1_2, v = [r, 0.5, 0.5], w = [0, -r, r], s = cross(w, v);
  const basis = [v, s.map((x, i) => r * (x + w[i])), w.map((x, i) => r * (x - s[i]))];
  const rods = corners.map(([x, y, z]) => [(x - 0.5) * 10, (y - 0.5) * 0.2, (z - 0.5) * 0.2]);
  const a = computeConvexHull(rods.flat());
  const bar = gap => computeConvexHull(rods.flatMap(p => w.map((k, j) => gap * k + p.reduce((sum, x, i) => sum + x * basis[i][j], 0))));
  const b = bar(0.3);
  for (const n of [...planes(a), ...planes(b)].map(f => f.slice(0, 3))) {
    const u = points(a).map(p => dot(n, p)), v = points(b).map(p => dot(n, p));
    assert.ok(Math.min(Math.max(...u), Math.max(...v)) > Math.max(Math.min(...u), Math.min(...v)));
  }
  assert.equal(hullPairIntersects(a, b), false);
  assert.equal(hullPairIntersects(b, a), false);
  assert.equal(hullPairIntersects(a, bar(0.27)), true);
});

test('倾斜矩形的面积加权主轴有固定符号，平行方向只收录一次', () => {
  const c = Math.sqrt(3) / 2, s = 0.5;
  const xy = [[-3, -1], [3, -1], [3, 1], [-3, 1], [0, 0]];
  const mesh = { verts: Float64Array.from(xy.flatMap(([x, y]) => [c * x - s * y, s * x + c * y, 0])),
    tris: Uint32Array.of(0, 1, 4, 1, 2, 4, 2, 3, 4, 3, 0, 4) };
  const axes = candidateAxes(mesh);
  assert.equal(axes.length, 5);
  for (const v of [[c, s, 0], [-s, c, 0]]) assert.ok(axes.some(n => Math.abs(dot(n, v) - 1) < 1e-12));
});

test('平面裁剪保持面积、半空间和逐面的部件及材质', () => {
  const mesh = cube();
  mesh.triPart = Uint16Array.from(mesh.tris.filter((_, i) => i % 3 === 0), (_, i) => i);
  mesh.triMat = mesh.triPart.map(i => i + 10);
  mesh.partNames = Array.from(mesh.triPart, i => 'piece' + i);
  for (const [normal, d] of [[[1, 0.5, -0.25], 0.6], [[1, 0, 0], 1]]) {
    const { front, back } = splitTrisByPlane(mesh, normal, d);
    close(measures(front).area + measures(back).area, 6);
    const labels = new Set();
    for (const [piece, sign] of [[front, 1], [back, -1]]) {
      for (const p of points(piece)) assert.ok(sign * (dot(normal, p) - d) >= -1e-12);
      assert.deepEqual(piece.partNames, mesh.partNames);
      assert.equal(piece.triPart.length, piece.tris.length / 3);
      for (let i = 0; i < piece.triPart.length; i++) {
        labels.add(piece.triPart[i]);
        assert.equal(piece.triMat[i], piece.triPart[i] + 10);
      }
    }
    assert.deepEqual([...labels].sort((a, b) => a - b), Array.from(mesh.triPart));
  }
});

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

test('闭合直角体的最佳二分与单包体积，凸件停止切分', () => {
  const mesh = elbow();
  closed(mesh);
  close(measures(mesh).volume, 7);
  const single = decomposeConvexHulls(mesh, { maxHulls: 1 });
  assert.deepEqual(single.names, ['UCX_mesh_01']);
  assert.ok(single.concavity > 0.2);
  close(single.hullVolume, 11.5);
  const pair = decomposeConvexHulls(mesh, { maxHulls: 2 });
  assert.deepEqual(pair.names, ['UCX_mesh_01', 'UCX_mesh_02']);
  assert.ok(pair.concavity < 0.02);
  close(pair.hullVolume, 7);
  for (const h of pair.hulls) closed(h);
  assert.deepEqual(decomposeConvexHulls(mesh, { maxHulls: 2 }), pair);
  assert.deepEqual(decomposeConvexHullsPerPart(mesh, { maxHulls: 2 }), pair);
  assert.equal(decomposeConvexHulls(cube()).hulls.length, 1);
});

test('开放网格用整件凸包归一凹度；各部件至少一包，余量按体积分', () => {
  const h = cube();
  const open = { ...h, tris: h.tris.slice(0, -3) };
  const single = decomposeConvexHulls(open, { maxHulls: 1 });
  // 少一个三角形的单位立方体：以包围盒中心为参考点，剩下 11 个三角形各占 1/12。
  close(single.concavity, 1 / 12);
  const a = elbow();
  const b = a.verts.map((v, i) => 2 * v + (i % 3 === 0 ? 10 : 0));
  const mesh = { verts: Float64Array.of(...a.verts, ...b), tris: Uint32Array.of(...a.tris, ...a.tris.map(i => i + a.verts.length / 3)),
    triPart: Uint16Array.from({ length: 2 * a.tris.length / 3 }, (_, i) => Number(i >= a.tris.length / 3)), partNames: ['small', 'large'] };
  const result = decomposeConvexHullsPerPart(mesh, { maxHulls: 3 });
  assert.deepEqual(result.names, ['UCX_small_01', 'UCX_large_01', 'UCX_large_02']);
  close(result.hullVolume, 11.5 + 8 * 7);
  close(result.concavity, (result.hullVolume - 63) / 63);
  assert.deepEqual(decomposeConvexHullsPerPart(mesh, { maxHulls: 1 }).names, ['UCX_small_01', 'UCX_large_01']);
});

test('带单精度误差的细分盒在任意朝向和位置下只留 8 个角，闭合并包住全部点', () => {
  const rand = mulberry(517);
  for (const n of [6, 12]) for (const maxVerts of [8, 32, 64, 256]) for (let trial = 0; trial < 20; trial++) {
    const pts = noisy(gridBox(n), rand), label = `n=${n} maxVerts=${maxVerts} 第 ${trial} 次`;
    const hull = computeConvexHull(pts.flat(), { maxVerts });
    assert.equal(hull.verts.length / 3, 8, label);
    assert.equal(hull.tris.length / 3, 12, label);
    closed(hull);
    subsetOf(hull, pts);
    assert.ok(worstGap(hull, pts) <= 2 * skinOf(pts), label);
    close(measures(hull).volume, 2 * 3.4 * 1.2, 1e-4);
  }
});

test('带单精度误差的棱柱和球：侧棱上和盖面里的点不成为顶点，角一个不少', () => {
  const rand = mulberry(518);
  for (const [make, n, maxVerts, expected] of [[prism, 24, 64, 48], [prism, 24, 256, 48], [prism, 64, 256, 128], [globe, 8, 256, 114]]) {
    for (let trial = 0; trial < 10; trial++) {
      const pts = noisy(make(n), rand), label = `${make.name}(${n}) maxVerts=${maxVerts} 第 ${trial} 次`;
      const hull = computeConvexHull(pts.flat(), { maxVerts });
      assert.equal(hull.verts.length / 3, expected, label);
      closed(hull);
      subsetOf(hull, pts);
      assert.ok(worstGap(hull, pts) <= 2 * skinOf(pts), label);
      assert.deepEqual(computeConvexHull(pts.flat(), { maxVerts }), hull);
    }
  }
});

test('顶点预算不够时仍然闭合、用满预算，预算越大漏在壳外的距离越小', () => {
  const rand = mulberry(519);
  for (let trial = 0; trial < 5; trial++) {
    const pts = noisy(globe(16), rand);
    let last = Infinity;
    for (const maxVerts of [16, 32, 64, 256]) {
      const hull = computeConvexHull(pts.flat(), { maxVerts });
      assert.equal(hull.verts.length / 3, maxVerts);
      closed(hull);
      subsetOf(hull, pts);
      const gap = worstGap(hull, pts);
      assert.ok(gap <= last + skinOf(pts), `maxVerts=${maxVerts}：${gap} > ${last}`);
      last = gap;
    }
    assert.ok(last < 0.02, `256 个顶点的球漏在外面 ${last}`);
  }
});

test('近共面和近共线的点不会让凸包裂开或把点漏在外面', () => {
  for (const pts of [
    [[0, 0, 0], [0, 0, 1], [0, 1, 1e-8], [1, 0, 2e-8], [1, 1, 0], [0.5, -1e-8, 1e-8], [0.5, 1, 0]],
    [[0, 0, 1], [0, 1, 0], [0, 1, 1], [1, 1, 0], [1, 1, 1], [0.25, 1 + 2e-15, 1]],
  ]) {
    const hull = computeConvexHull(pts.flat());
    closed(hull);
    subsetOf(hull, pts);
    assert.ok(worstGap(hull, pts) <= 2 * skinOf(pts));
  }
});

test('不闭合网格的凹度不随网格在世界里的位置变化', () => {
  const h = cube();
  const open = { ...h, tris: h.tris.slice(0, -3) };
  const here = decomposeConvexHulls(open, { maxHulls: 1 });
  close(here.concavity, 1 / 12);
  for (const shift of [[10, 0, 0], [-7, 300, 0.5]]) {
    const moved = { ...open, verts: open.verts.map((v, i) => v + shift[i % 3]) };
    close(decomposeConvexHulls(moved, { maxHulls: 1 }).concavity, 1 / 12, 1e-9);
  }
});

test('删了又会被重新纳入的点不会让构壳停不下来', () => {
  // 转过一个角度的立方体八个角，外加一个贴着一个面、略微鼓出去的点：
  // 它离邻居不到一个壳厚（像是多余的），离八个角的壳又超过一个壳厚（必须纳入）。
  const pts = [];
  for (const x of [-1, 1]) for (const y of [-1, 1]) for (const z of [-1, 1]) pts.push([0.6 * x - 0.8 * z, y, 0.8 * x + 0.6 * z]);
  pts.push([-1.0625010681152343, -0.5, 0.2500008010864256]);
  const hull = computeConvexHull(pts.flat(), { maxVerts: 32 });
  closed(hull);
  subsetOf(hull, pts);
  assert.ok(hull.verts.length / 3 <= 9);
  assert.ok(worstGap(hull, pts) <= 2 * skinOf(pts));
  assert.deepEqual(computeConvexHull(pts.flat(), { maxVerts: 32 }), hull);
});

test('两万个点的球带一对几乎重合的离群点，小预算下不去求整件的壳', () => {
  // 最先被选中的那个点旁边有个不到一个壳厚的孪生点，会被怀疑是多余的角；
  // 这时也只许在顶点上限以内找角点，不能把两万个点的壳全部建出来。
  const n = 20000, pts = [];
  for (let i = 0; i < n; i++) {
    const y = 1 - 2 * (i + 0.5) / n, r = Math.sqrt(1 - y * y), a = i * 2.399963229728653;
    pts.push([r * Math.cos(a) + 3, y - 2, r * Math.sin(a) + 5]);
  }
  pts.push([4.001, -2, 5], [4.001, -2 + 2e-6, 5]);
  const hull = computeConvexHull(pts.flat(), { maxVerts: 32 });
  closed(hull);
  subsetOf(hull, pts);
  assert.equal(hull.verts.length / 3, 32);
  const big = computeConvexHull(pts.flat(), { maxVerts: 256 });
  closed(big);
  assert.ok(big.verts.length / 3 <= 256);
  assert.ok(worstGap(big, pts) <= worstGap(hull, pts), '预算加大，漏在外面的距离不增');
});

test('不闭合的分件网格：没被三角形用到的顶点不改变凹度', () => {
  // 单位立方体去掉 x = 1 的两片三角形
  const open = cube(), keep = [];
  for (let t = 0; t < open.tris.length; t += 3) {
    const tri = Array.from(open.tris.subarray(t, t + 3));
    if (!tri.every(i => open.verts[3 * i] === 1)) keep.push(...tri);
  }
  const mesh = { verts: open.verts, tris: Uint32Array.from(keep), triPart: new Uint16Array(keep.length / 3), partNames: ['box'] };
  // 多出来的点放在缺口朝着的那一侧：参考点要是被它带偏，估出来的体积就变了
  const padded = { ...mesh, verts: Float64Array.from([...mesh.verts, 100, 0, 0]) };
  const a = decomposeConvexHullsPerPart(mesh, { maxHulls: 1 }), b = decomposeConvexHullsPerPart(padded, { maxHulls: 1 });
  close(a.concavity, 1 / 6);   // 从盒心看五个面各占六分之一，缺的那一面就是凹度
  close(b.concavity, a.concavity);
});
