import test from 'node:test';
import assert from 'node:assert/strict';
import { mulberry } from '../../engine/core/math.js';
import { buildAdjacency, buildBvh, closestPoint, countSelfIntersections, hashMesh, makeMesh, meshStats } from '../../engine/form/bvh.js';
import { localRemesh } from '../../engine/form/retopo.js';

const triple = (array, i) => array.slice(3 * i, 3 * i + 3);
const face = (mesh, t) => triple(mesh.tris, t);
const point = (mesh, v) => triple(mesh.verts, v);
const center = (mesh, t) => [0, 1, 2].map(k => Array.from(face(mesh, t), v => mesh.verts[3 * v + k]).reduce((a, b) => a + b) / 3);
const labels = (mesh, choose) => Uint8Array.from({ length: mesh.tris.length / 3 }, (_, t) => choose(center(mesh, t), t));
const top = ([, y]) => y > 0.25 ? 2 : 0;

function cube(n, amplitude = 0.4, seed = 281) {
  const verts = [], tris = [], shared = new Map(), random = mulberry(seed);
  for (let axis = 0; axis < 3; axis++) for (const sign of [-1, 1]) {
    const grid = [];
    for (let j = 0; j <= n; j++) for (let i = 0; i <= n; i++) {
      const q = [0, 0, 0];
      q[axis] = sign > 0 ? n : 0;
      q[(axis + 1) % 3] = i; q[(axis + 2) % 3] = j;
      const key = q.join('/');
      if (!shared.has(key)) {
        shared.set(key, verts.length / 3);
        verts.push(...q.map(x => x / n - 0.5));
      }
      grid.push(shared.get(key));
    }
    for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
      const h = j * (n + 1) + i;
      const [a, b, c, d] = [h, h + 1, h + n + 2, h + n + 1].map(v => grid[v]);
      tris.push(...(sign > 0 ? [a, b, c, a, c, d] : [a, c, b, a, d, c]));
    }
  }
  for (let i = 0; i < verts.length; i += 3) {
    if (verts[i + 1] !== 0.5 || Math.abs(verts[i]) === 0.5 || Math.abs(verts[i + 2]) === 0.5) continue;
    for (const k of [0, 2]) verts[i + k] += (random() * 2 - 1) * amplitude / n;
  }
  return makeMesh({ verts, tris });
}

function plane(n) {
  const verts = [], tris = [];
  for (let j = 0; j <= n; j++) for (let i = 0; i <= n; i++) verts.push(i / n, 0, j / n);
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
    const a = j * (n + 1) + i, b = a + 1, c = b + n + 1, d = c - 1;
    tris.push(a, d, c, a, c, b);
  }
  return makeMesh({ verts, tris });
}

// 正二十面体的每张面取重心格点。整数权重按原角点编号作键，使相邻面的公共边共用顶点。
function sphere(n) {
  const phi = (1 + Math.sqrt(5)) / 2, base = [];
  for (const a of [-1, 1]) for (const b of [-phi, phi]) base.push([0, a, b], [a, b, 0], [b, 0, a]);
  const verts = [], tris = [], shared = new Map();
  // 相邻与次近顶点的距离为 2 和 2φ，取两者中点避免依赖浮点数相等。
  const edge = (a, b) => Math.hypot(...base[a].map((v, k) => v - base[b][k])) < 1 + phi;
  for (let a = 0; a < 12; a++) for (let b = a + 1; b < 12; b++) for (let c = b + 1; c < 12; c++) {
    if (!edge(a, b) || !edge(a, c) || !edge(b, c)) continue;
    const cross = base[a][0] * (base[b][1] * base[c][2] - base[b][2] * base[c][1]) +
      base[a][1] * (base[b][2] * base[c][0] - base[b][0] * base[c][2]) +
      base[a][2] * (base[b][0] * base[c][1] - base[b][1] * base[c][0]);
    const grid = [];
    for (let i = 0; i <= n; i++) {
      grid[i] = [];
      for (let j = 0; j <= n - i; j++) {
        const weights = [[a, n - i - j], [b, i], [c, j]].filter(([, w]) => w);
        const key = weights.flat().join('/');
        if (!shared.has(key)) {
          const p = [0, 1, 2].map(k => weights.reduce((s, [v, w]) => s + w * base[v][k], 0));
          const size = Math.hypot(...p);
          shared.set(key, verts.length / 3);
          verts.push(...p.map(x => x / size));
        }
        grid[i].push(shared.get(key));
      }
    }
    function add(u, v, w) { tris.push(u, cross > 0 ? v : w, cross > 0 ? w : v); }
    for (let i = 0; i < n; i++) for (let j = 0; j < n - i; j++) {
      add(grid[i][j], grid[i + 1][j], grid[i][j + 1]);
      if (i + j + 1 < n) add(grid[i + 1][j], grid[i + 1][j + 1], grid[i][j + 1]);
    }
  }
  return makeMesh({ verts, tris });
}

function protectedVertices(mesh, region) {
  const keep = new Set();
  for (let t = 0; t < region.length; t++) if (region[t] === 0) for (const v of face(mesh, t)) keep.add(v);
  return keep;
}

function checkProtected(input, region, result) {
  const { mesh, vertMap } = result;
  let i = 0;
  for (let t = 0; t < region.length; t++) {
    if (region[t]) continue;
    assert.deepEqual(face(mesh, i), face(input, t).map(v => vertMap[v]));
    for (const key of ['triMat', 'triPart']) if (input[key]) assert.equal(mesh[key][i], input[key][t]);
    i++;
  }
  assert.equal(i, result.kTris);
  for (const v of protectedVertices(input, region)) {
    assert.ok(vertMap[v] >= 0);
    for (const [key, width] of [['verts', 3], ['uvs', 2], ['colors', 3]]) {
      if (input[key]) for (let k = 0; k < width; k++) assert.ok(Object.is(mesh[key][width * vertMap[v] + k], input[key][width * v + k]));
    }
  }
}

function run(input, region, options, effective = region) {
  const hash = hashMesh(input), originalRegion = Array.from(region);
  const result = localRemesh(input, region, options), repeat = localRemesh(input, region, options);
  assert.equal(result.rolledBack, null);
  assert.equal(hashMesh(result.mesh), hashMesh(repeat.mesh));
  assert.deepEqual(result.vertMap, repeat.vertMap);
  assert.ok(result.vertMap instanceof Int32Array);
  assert.equal(result.vertMap.length, input.verts.length / 3);
  let next = 0;
  for (const v of result.vertMap) if (v !== -1) assert.equal(v, next++);
  assert.deepEqual(Object.keys(result.mesh).sort(), Object.keys(input).sort());
  for (const key of Object.keys(input)) {
    if (key === 'partNames') {
      assert.deepEqual(result.mesh[key], input[key]);
      assert.notEqual(result.mesh[key], input[key]);
    } else assert.notEqual(result.mesh[key].buffer, input[key].buffer);
  }
  if (repeat.mesh.verts.length) repeat.mesh.verts[0] += 1;
  assert.equal(hashMesh(input), hash);
  assert.deepEqual(Array.from(region), originalRegion);
  assert.equal(result.selfIntersections, countSelfIntersections(buildBvh(result.mesh)).total);
  assert.equal(result.icPct, 100);
  assert.equal(result.editedAfter, result.mesh.tris.length / 3 - result.kTris);
  assert.equal(result.editedBefore, region.length - result.kTris);
  checkProtected(input, effective, result);
  return result;
}

function checkCube(input, region) {
  const r = run(input, region);
  assert.equal(r.seamEdges, 32);
  assert.ok(r.bandTris > 0 && r.bandTris < r.editedAfter);
  assert.equal(r.targetEdge, 1 / 8);
  assert.ok(r.minQualityAfter > r.minQualityBefore);
  assert.ok(meshStats(r.mesh).watertight);
  assert.equal(r.selfIntersections, 0);
  assert.notEqual(hashMesh(r.mesh), hashMesh(input));
  const tree = buildBvh(input);
  let topFaces = 0;
  for (let t = r.kTris; t < r.mesh.tris.length / 3; t++) {
    if (center(input, closestPoint(tree, center(r.mesh, t)).tri)[1] !== 0.5) continue;
    topFaces++;
    for (const v of face(r.mesh, t)) assert.ok(Math.abs(r.mesh.verts[3 * v + 1] - 0.5) <= 1e-12);
  }
  assert.ok(topFaces > 0);
  // 独立核对每条输入交界边的两个输出面及其方向。
  const adj = buildAdjacency(input), outAdj = buildAdjacency(r.mesh);
  let kt = 0, seam = 0;
  for (let t = 0; t < region.length; t++) {
    if (region[t]) continue;
    for (let i = 0; i < 3; i++) {
      if (!region[adj.triNbr[3 * t + i]]) continue;
      const other = outAdj.triNbr[3 * kt + i];
      assert.ok(other >= r.kTris);
      const tri = face(r.mesh, other), a = r.vertMap[input.tris[3 * t + i]], b = r.vertMap[input.tris[3 * t + (i + 1) % 3]];
      assert.ok(tri.some((w, j) => w === b && tri[(j + 1) % 3] === a));
      seam++;
    }
    kt++;
  }
  assert.equal(seam, r.seamEdges);
  return r;
}

test('扰动立方体顶面后，局部质量提高，交界闭合且顶面共面', () => {
  const m = cube(8);
  checkCube(m, labels(m, top));
});

test('保护顶点排在最前时，保护面的索引与顶点字节保持原位', () => {
  const m = cube(8), region = labels(m, top), keep = protectedVertices(m, region);
  const order = Array.from({ length: m.verts.length / 3 }, (_, v) => v).sort((a, b) => Number(keep.has(b)) - Number(keep.has(a)) || a - b);
  const map = new Uint32Array(order.length);
  order.forEach((v, i) => { map[v] = i; });
  const input = makeMesh({ verts: order.flatMap(v => [...point(m, v)]), tris: m.tris.map(v => map[v]) });
  const { mesh, kTris } = checkCube(input, region);
  assert.deepEqual(mesh.tris.slice(0, 3 * kTris), input.tris.filter((_, h) => !region[Math.floor(h / 3)]));
  for (let h = 0; h < 3 * keep.size; h++) assert.ok(Object.is(mesh.verts[h], input.verts[h]));
});

test('细分球全保护时独立复制，全编辑时保持水密与体积', () => {
  const m = sphere(8);
  assert.equal(m.tris.length / 3, 20 * 8 ** 2);
  const region = new Uint8Array(m.tris.length / 3);
  const keep = run(m, region);
  assert.equal(hashMesh(keep.mesh), hashMesh(m));
  assert.equal(keep.editedAfter, 0);
  const all = run(m, region.fill(2)), before = meshStats(m), after = meshStats(all.mesh);
  assert.equal(all.seamEdges, 0);
  assert.equal(all.kTris, 0);
  assert.ok(after.watertight);
  assert.equal(all.selfIntersections, 0);
  assert.ok(Math.abs(after.volume / before.volume - 1) <= 0.01);
});

test('编辑区贴着开口时，边界坐标及边数不变，内部保持共面', () => {
  const m = plane(12), region = labels(m, ([x,,z]) => x < 0.6 && z < 0.7 ? 2 : 0);
  const r = run(m, region);
  for (let v = 0; v < m.verts.length / 3; v++) {
    const [x,,z] = point(m, v);
    if ([x, z].some(s => s === 0 || s === 1)) assert.deepEqual(point(r.mesh, r.vertMap[v]), point(m, v));
  }
  assert.equal(meshStats(r.mesh).boundaryEdges, meshStats(m).boundaryEdges);
  for (let h = 1; h < r.mesh.verts.length; h += 3) assert.ok(Math.abs(r.mesh.verts[h]) <= 1e-12);
  assert.notEqual(hashMesh(m), hashMesh(r.mesh));
});

function checkGroups(input, r, key) {
  const tree = buildBvh(input), adj = buildAdjacency(r.mesh);
  let borders = 0;
  for (let t = r.kTris; t < r.mesh.tris.length / 3; t++) {
    const hit = closestPoint(tree, center(r.mesh, t));
    assert.equal(r.mesh[key][t], input[key][hit.tri]);
    for (let j = 0; j < 3; j++) {
      const other = adj.triNbr[3 * t + j];
      if (other < 0 || r.mesh[key][other] === r.mesh[key][t]) continue;
      const k = key === 'triPart' ? 1 : 0, split = key === 'triPart' ? 0 : 0.5;
      for (const i of [j, (j + 1) % 3]) assert.ok(Math.abs(r.mesh.verts[3 * r.mesh.tris[3 * t + i] + k] - split) <= 1e-12);
      borders++;
    }
  }
  assert.ok(borders > 0);
}

test('立方体腰带重划后，部件边界仍在赤道上', () => {
  const m = cube(8);
  m.triPart = Uint16Array.from(labels(m, ([, y]) => y > 0 ? 1 : 0));
  m.partNames = ['下部', '上部'];
  checkGroups(m, run(m, labels(m, ([, y]) => Math.abs(y) < 0.3 ? 2 : 0)), 'triPart');
});

test('顶点插值保留通道范围，逐面材质与最近原面一致', () => {
  const m = plane(12), random = mulberry(19);
  m.uvs = Float32Array.from({ length: m.verts.length / 3 * 2 }, () => random());
  m.colors = Float32Array.from(m.verts, () => 2 * random() - 1);
  m.verts[0] = m.uvs[0] = m.colors[0] = -0;
  m.triMat = Uint16Array.from(labels(m, ([x]) => x > 0.5 ? 9 : 4));
  m.triPart = Uint16Array.from(m.triMat, id => id === 9 ? 2 : 1);
  const region = labels(m, ([, , z]) => z > 0.2 ? 2 : 0), opts = { targetEdge: 1 / 24 };
  const r = run(m, region, opts), oldCount = r.vertMap.filter(v => v >= 0).length;
  assert.ok(r.mesh.verts.length / 3 > oldCount);
  for (const [key, width] of [['colors', 3], ['uvs', 2]]) {
    assert.equal(r.mesh[key].length, r.mesh.verts.length / 3 * width);
    for (let k = 0; k < width; k++) {
      const values = m[key].filter((_, i) => i % width === k), lo = Math.min(...values), hi = Math.max(...values);
      for (let j = oldCount * width + k; j < r.mesh[key].length; j += width) assert.ok(r.mesh[key][j] >= lo && r.mesh[key][j] <= hi);
    }
  }
  for (const key of ['triMat', 'triPart']) assert.equal(r.mesh[key].length, r.mesh.tris.length / 3);
  checkGroups(m, r, 'triMat');
});

test('显式半格边长加密编辑区，中位边长落在目标区间', () => {
  const m = plane(16), region = labels(m, ([x,,z]) => x > 0.125 && x < 0.875 && z > 0.125 && z < 0.875 ? 2 : 0);
  const L = 1 / 32, r = run(m, region, { targetEdge: L }), edges = new Map();
  assert.equal(r.targetEdge, L);
  assert.ok(r.editedAfter > 2 * r.editedBefore);
  for (let t = r.kTris; t < r.mesh.tris.length / 3; t++) {
    const tri = face(r.mesh, t);
    for (let j = 0; j < 3; j++) {
      const a = tri[j], b = tri[(j + 1) % 3], key = Math.min(a, b) + '/' + Math.max(a, b);
      edges.set(key, Math.hypot(...point(r.mesh, a).map((x, k) => x - r.mesh.verts[3 * b + k])));
    }
  }
  const sorted = [...edges.values()].sort((a, b) => a - b), median = sorted[Math.floor(sorted.length / 2)];
  assert.ok(median >= 0.75 * L && median <= 1.4 * L);
});

test('非流形交界降级，同向坏边上的保护继续传播', () => {
  const m = makeMesh({ verts: [0,0,0, 1,0,0, 0,1,0, 0,0,1, 0,-1,0, 1,1,0], tris: [0,1,2, 1,0,3, 0,1,4, 1,4,5] });
  const r = run(m, [0, 2, 2, 1], {}, [0, 0, 0, 0]);
  assert.equal(r.kTris, 4);
  assert.equal(hashMesh(r.mesh), hashMesh(m));
});

test('网格折回一层后，沿法向穿过邻面的一点得到解缠', () => {
  const n = 16, m = plane(n), region = labels(m, ([x,,z]) => x < 0.45 && z > 0.2 && z < 0.8 ? 2 : 0);
  for (let v = 0; v < m.verts.length / 3; v++) {
    const i = v % (n + 1);
    if (i <= n / 2) continue;
    m.verts[3 * v] = (n + 1 - i) / n;
    m.verts[3 * v + 1] = 0.014;
  }
  assert.equal(countSelfIntersections(buildBvh(m)).total, 0);
  m.verts[3 * (8 * (n + 1) + 4) + 1] = 0.023;
  const before = countSelfIntersections(buildBvh(m)).total;
  assert.ok(before > 0);
  const r = run(m, region);
  assert.ok(r.selfIntersections < before);
});

test('并边从输出移除顶点，保留输入孤点及确定性编号', () => {
  const m = plane(8);
  m.verts[3 * 40] = m.verts[3 * 39] + 0.001;
  const input = makeMesh({ verts: [...m.verts, -0, 4, 5], tris: m.tris });
  const r = run(input, labels(input, ([x]) => x > 0.15 ? 2 : 0), { targetEdge: 0.2 });
  assert.ok(r.vertMap.includes(-1));
  assert.deepEqual(point(r.mesh, r.vertMap.at(-1)), point(input, input.verts.length / 3 - 1));
});

test('空网格、重复索引、零面积面与零目标中位数', () => {
  const empty = makeMesh({ verts: [], tris: [] });
  const r = run(empty, []);
  assert.equal(hashMesh(empty), hashMesh(r.mesh));
  const m = makeMesh({ verts: [0,0,0, 1,0,0, 2,0,0, 3,0,0], tris: [0,1,2, 3,3,3] });
  const flat = run(m, [0, 2]);
  assert.equal(flat.targetEdge, 0);
  assert.equal(flat.minQualityAfter, 0);
});

test('长度、区域标签和数值参数越界时抛出 RangeError', () => {
  const m = plane(1);
  for (const region of [[], [0, 3], [0, 1.5], [0, NaN], new Array(2)]) {
    assert.throws(() => localRemesh(m, region), RangeError);
  }
  for (const options of [{ iters: 0 }, { iters: 11 }, { iters: 1.5 }, { targetEdge: 0 }, { targetEdge: -1 },
    { targetEdge: Infinity }, { smooth: -0.1 }, { smooth: 0.9 }, { smooth: NaN }]) {
    assert.throws(() => localRemesh(m, [0, 2], options), RangeError);
  }
});

test('显式过渡带的伞形位移为重做区一半', () => {
  const verts = [0.1, 0, 0], tris = [];
  for (let j = 0; j < 6; j++) {
    const angle = j * Math.PI / 3;
    verts.push(Math.cos(angle), 0, Math.sin(angle));
    tris.push(0, (j + 1) % 6 + 1, j + 1);
  }
  const m = makeMesh({ verts, tris }), opts = { iters: 1, targetEdge: 1, smooth: 0.5 };
  const band = run(m, Array(6).fill(1), opts), full = run(m, Array(6).fill(2), opts);
  assert.equal(band.bandTris, 6);
  assert.equal(full.bandTris, 0);
  assert.ok(Math.abs(band.mesh.verts[0] - 0.075) < 1e-12);
  assert.ok(Math.abs(full.mesh.verts[0] - 0.05) < 1e-12);
});

test('按索引拆开的贴图缝保留两侧开口及各自的 UV', () => {
  const base = plane(4), verts = [...base.verts], tris = [...base.tris], copies = new Map();
  for (let t = 0; t < tris.length / 3; t++) {
    if (center(base, t)[0] < 0.5) continue;
    for (let i = 3 * t; i < 3 * t + 3; i++) {
      const v = tris[i];
      if (verts[3 * v] !== 0.5) continue;
      if (!copies.has(v)) { copies.set(v, verts.length / 3); verts.push(...point(base, v)); }
      tris[i] = copies.get(v);
    }
  }
  const uvs = Array.from({ length: verts.length / 3 }, (_, v) => [v < base.verts.length / 3 ? 0 : 1, verts[3 * v + 2]]).flat();
  const m = makeMesh({ verts, tris, uvs }), r = run(m, labels(m, () => 2), { targetEdge: 0.125 });
  for (const pair of copies) for (const v of pair) {
    const w = r.vertMap[v];
    assert.ok(w >= 0);
    assert.deepEqual(point(r.mesh, w), point(m, v));
    assert.deepEqual(r.mesh.uvs.slice(2 * w, 2 * w + 2), m.uvs.slice(2 * v, 2 * v + 2));
  }
  assert.equal(meshStats(r.mesh).boundaryEdges, meshStats(m).boundaryEdges);
});

test('每轮每面只拆一次，极短目标遵守面数上限', () => {
  const m = plane(1), region = [2, 2];
  const once = run(m, region, { iters: 1, targetEdge: 0.001 }), ten = run(m, region, { iters: 10, targetEdge: 0.001 });
  assert.equal(once.editedAfter, 4);
  assert.equal(ten.editedAfter, 6 * ten.editedBefore + 64);
});

test('同向共享边保持原样，新增退化面时整块按保护优先顺序退回', () => {
  for (const reason of [null, 'geometry']) {
    const m = makeMesh({
      verts: [0,0,0, 4,0,0, 1,0,0, 2,1,0, 5,0,0, 6,0,0, 5,1,0, 9,9,9],
      tris: [0,1,2, 4,5,6, ...(reason === 'geometry' ? [1,0,3] : [0,1,3])],
      triMat: [2, 7, 4], partNames: ['外壳'],
    });
    const region = [2, 0, 2], hash = hashMesh(m), options = { iters: 1, targetEdge: 1 };
    const r = localRemesh(m, region, options), again = localRemesh(m, region, options);
    assert.equal(r.rolledBack, reason);
    assert.equal(buildAdjacency(r.mesh).windingConflicts, buildAdjacency(m).windingConflicts);
    assert.deepEqual(again, r);
    assert.equal(r.icPct, 100);
    assert.equal(r.editedAfter, r.editedBefore);
    assert.equal(r.minQualityAfter, r.minQualityBefore);
    assert.equal(r.selfIntersections, countSelfIntersections(buildBvh(r.mesh)).total);
    assert.deepEqual(r.mesh.tris, new Uint32Array([4,5,6, ...m.tris.slice(0, 3), ...m.tris.slice(6)]));
    assert.deepEqual(r.mesh.triMat, new Uint16Array([7,2,4]));
    assert.deepEqual(r.vertMap, Int32Array.from({ length: 8 }, (_, i) => i));
    assert.deepEqual(r.mesh.verts, m.verts);
    assert.notEqual(r.mesh.verts.buffer, m.verts.buffer);
    checkProtected(m, region, r);
    r.mesh.verts[0] = 7;
    assert.equal(hashMesh(m), hash);
  }
});

function materialBorder(m) {
  const { triNbr } = buildAdjacency(m), segments = [];
  for (let h = 0; h < triNbr.length; h++) {
    const t = Math.floor(h / 3), other = triNbr[h];
    if (other <= t || m.triMat[t] === m.triMat[other]) continue;
    segments.push([point(m, m.tris[h]), point(m, m.tris[3 * t + (h + 1) % 3])]);
  }
  return segments;
}

const gap = (a, b) => Math.hypot(...a.map((x, k) => x - b[k]));
const perimeter = edges => edges.reduce((s, [a, b]) => s + gap(a, b), 0);

function segmentDistance(p, a, b) {
  const d = b.map((x, k) => x - a[k]);
  const t = Math.max(0, Math.min(1, d.reduce((s, x, k) => s + x * (p[k] - a[k]), 0) /
    d.reduce((s, x) => s + x * x, 0)));
  return gap(p, a.map((x, k) => x + t * d[k]));
}

for (const targetEdge of [null, 1 / 24]) test('弯曲材质分界的点集与总长保持，目标边长 ' + targetEdge, t => {
  const m = plane(12), random = mulberry(5);
  for (let v = 0; v < m.verts.length / 3; v++) {
    const [x,,z] = point(m, v);
    if (x === 0 || x === 1 || z === 0 || z === 1) continue;
    for (const k of [0, 2]) m.verts[3 * v + k] += (random() * 2 - 1) * 0.4 / 12;
  }
  m.triMat = Uint16Array.from(labels(m, ([x]) => Number(x > 0.5)));
  const r = run(m, labels(m, () => 2), { targetEdge }), tree = buildBvh(m);
  const original = materialBorder(m), border = materialBorder(r.mesh);
  assert.ok(original.length && border.length);
  const deviation = Math.max(...border.flat().map(p => Math.min(...original.map(([a, b]) => segmentDistance(p, a, b)))));
  const lengthChange = Math.abs(perimeter(border) - perimeter(original));
  let wrong = 0;
  for (let i = 0; i < r.editedAfter; i++) {
    if (r.mesh.triMat[i] !== m.triMat[closestPoint(tree, center(r.mesh, i)).tri]) wrong++;
  }
  const summary = '偏移=' + deviation + ' 长差=' + lengthChange + ' 材质错配=' + wrong;
  t.diagnostic(summary);
  assert.ok(deviation <= 1e-12 && lengthChange <= 1e-12 && wrong === 0, summary);
});

test('带盖圆柱上下圈的四十八个拐点逐位固定', () => {
  const n = 24, verts = [], tris = [];
  for (const y of [-0.5, 0.5]) for (let i = 0; i < n; i++) {
    const a = 2 * Math.PI * i / n;
    verts.push(Math.cos(a), y, Math.sin(a));
  }
  verts.push(0, -0.5, 0, 0, 0.5, 0);
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    tris.push(i, i + n, j + n, i, j + n, j, 2 * n, i, j, 2 * n + 1, j + n, i + n);
  }
  const m = makeMesh({ verts, tris }), r = run(m, labels(m, () => 2));
  for (let v = 0; v < 2 * n; v++) assert.deepEqual(point(r.mesh, r.vertMap[v]), point(m, v));
});

test('四档扰动、十五个种子的最差三角形质量', t => {
  let better = 0, equal = 0, worse = 0, rollback = 0, violations = 0;
  for (const amp of [0.25, 0.4, 0.49, 0.6]) for (let seed = 1; seed <= 15; seed++) {
    const m = cube(8, amp, seed), r = localRemesh(m, labels(m, top));
    if (r.rolledBack !== null) rollback++;
    else if (r.minQualityAfter < Math.min(r.minQualityBefore, 0.05)) violations++;
    if (r.minQualityAfter > r.minQualityBefore) better++;
    else if (r.minQualityAfter === r.minQualityBefore) equal++;
    else worse++;
  }
  const summary = '变好=' + better + ' 持平=' + equal + ' 变差=' + worse + ' 退回=' + rollback + ' 低于下限=' + violations;
  t.diagnostic(summary);
  // 持平的是最差的面落在不许动的地方；变差的那一例仍远高于质量下限。
  assert.ok(violations === 0 && rollback === 0 && worse <= 1 && better >= 54, summary);
});

function checkUntangling(t, m, region, opts, strict) {
  const before = countSelfIntersections(buildBvh(m)).total, r = localRemesh(m, region, opts);
  const after = countSelfIntersections(buildBvh(r.mesh)).total;
  const summary = '自交=' + before + '→' + after + ' 退回=' + r.rolledBack;
  t.diagnostic(summary);
  assert.ok(before > 0 && r.rolledBack === null && (strict ? after < before : after <= before), summary);
  assert.equal(r.selfIntersections, after);
  checkProtected(m, region, r);
  return r;
}

test('穿过邻层的平面在加密时减少自交', t => {
  const base = plane(12), tip = 6 * 13 + 6, end = base.verts.length / 3;
  const m = makeMesh({ verts: [...base.verts, 0.1,0.015,0.1, 0.95,0.015,0.2, 0.55,0.015,0.95],
    tris: [...base.tris, end, end + 1, end + 2] });
  const region = labels(m, ([x,,z], i) => i < base.tris.length / 3 && x > 0.2 && x < 0.8 && z > 0.2 && z < 0.8 ? 2 : 0);
  m.verts[3 * tip + 1] = 0.025;
  checkUntangling(t, m, region, { targetEdge: 1 / 24 }, true);
});

test('立方体顶面压穿底面后仍能局部重划', t => {
  const m = cube(8, 0), region = labels(m, top);
  for (let v = 0; v < m.verts.length / 3; v++) {
    const [x, y, z] = point(m, v);
    if (x === 0 && y === 0.5 && z === 0) m.verts[3 * v + 1] = -0.65;
  }
  checkUntangling(t, m, region, {}, false);
});

test('尖刺穿片时保留缠住面的拓扑', t => {
  const m = makeMesh({ verts: [0,1,0, -1,-1,-1, 1,-1,-1, 1,-1,1, -1,-1,1, -3,0,-2, 3,0,-2, 0,0,3],
    tris: [0,1,2, 0,2,3, 0,3,4, 0,4,1, 5,6,7] });
  const r = checkUntangling(t, m, [2, 2, 2, 2, 0], { targetEdge: 0.5 }, false);
  assert.deepEqual(Array.from(r.mesh.tris.subarray(3)), Array.from(m.tris.subarray(0, 12), v => r.vertMap[v]));
});

test('解缠只放开缠住的面，没缠住的邻面不翻面', () => {
  // 凹扇面的中心往邻点平均位置走，会越过凹角；只有右侧一张面被保护片穿过。
  const m = makeMesh({ verts: [0,0,0, -1,-1,0, 4,-1,0, 4,1,0, 0.1,0.1,0, 0.1,1,0, -1,1,0, 3,-0.5,-1, 3,0.5,-1, 3,0,1],
    tris: [0,1,2, 0,2,3, 0,3,4, 0,4,5, 0,5,6, 0,6,1, 7,8,9] });
  const r = localRemesh(m, [2, 2, 2, 2, 2, 2, 0], { iters: 1, targetEdge: 4, smooth: 0.85 });
  assert.equal(r.rolledBack, null);
  for (let t = r.kTris; t < r.mesh.tris.length / 3; t++) {
    const [a, b, c] = Array.from(face(r.mesh, t), v => point(r.mesh, v));
    assert.ok((b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]) > 0);
  }
});

test('解缠的整步会翻面时改用小步，仍把相穿解开', () => {
  // 中心略微抬起，上方贴着一张只盖住右半边的水平保护片；左上那张细长面没被穿到。
  const m = makeMesh({ verts: [0,0,0.01, -1,-1,0, 4,-1,0, 4,1,0, 0.1,0.1,0, 0.1,1,0, -1,1,0,
    0.02,-0.2,0.0099, 1,0,0.0099, 0.02,0.2,0.0099], tris: [0,1,2, 0,2,3, 0,3,4, 0,4,5, 0,5,6, 0,6,1, 7,8,9] });
  const r = localRemesh(m, [2, 2, 2, 2, 2, 2, 0], { targetEdge: 4 });
  assert.deepEqual([countSelfIntersections(buildBvh(m)).total, r.selfIntersections, r.rolledBack], [3, 0, null]);
  for (let t = r.kTris; t < r.mesh.tris.length / 3; t++) {
    const [a, b, c] = Array.from(face(r.mesh, t), v => point(r.mesh, v));
    assert.ok((b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]) > 0);
  }
});

test('解开一处却新穿一张保护面时，自交总数没涨也退回', () => {
  // 浅锥的尖顶穿过上片；尖顶往下收后离开上片，锥面却收进了原本罩在里面的下片。
  const m = makeMesh({ verts: [0,0.3,0, -1,0,-1, 1,0,-1, 1,0,1, -1,0,1, -0.5,0.27,-0.5, 0.5,0.27,-0.5, 0,0.27,0.6,
    -0.5,0.09,-0.4, 0.5,0.09,-0.4, 0,0.09,0.5], tris: [0,1,2, 0,2,3, 0,3,4, 0,4,1, 5,6,7, 8,9,10] });
  const r = localRemesh(m, [2, 2, 2, 2, 0, 0], { iters: 1, targetEdge: 2.5, smooth: 0.5 });
  assert.deepEqual([r.rolledBack, r.selfIntersections], ['geometry', 4]);
  assert.deepEqual(r.mesh.verts, m.verts);
});

test('重划缩小了包围盒时，自交的长度下限仍按输入算', () => {
  // 两张小保护片的交线只比输入的下限短万分之一；鼓包被并掉后包围盒变矮，按新包围盒算就会多数出一对。
  const base = plane(4), verts = Array.from(base.verts), end = verts.length / 3;
  verts[3 * 12 + 1] = 0.05;
  const l = 1e-6 * Math.hypot(1, 0.05, 1) * (1 - 1e-4);
  verts.push(0.09,0.03,0.09, 0.11,0.03,0.09, 0.1,0.03,0.12, 0.1 - l,0.029,0.1, 0.1 + l,0.029,0.1, 0.1,0.031,0.1);
  const m = makeMesh({ verts, tris: [...base.tris, end,end + 1,end + 2, end + 3,end + 4,end + 5] });
  const region = new Uint8Array(m.tris.length / 3).fill(2).fill(0, base.tris.length / 3);
  const r = localRemesh(m, region, { targetEdge: 0.5 });
  assert.deepEqual([r.rolledBack, r.selfIntersections], [null, 0]);
  assert.ok(r.editedAfter < r.editedBefore);
  let top = 0;
  for (let v = 0; v < r.mesh.verts.length / 3; v++) top = Math.max(top, r.mesh.verts[3 * v + 1]);
  assert.ok(top < 0.05);
});

test('对顶点固定的普通长边不拆出比原来更差的面', () => {
  const m = makeMesh({ verts: [0,0,0, 2,0,0, 0,0.25,0, 2,-0.25,0], tris: [0,1,2, 1,0,3] });
  const r = localRemesh(m, [2, 2], { iters: 1, targetEdge: 0.9, smooth: 0 });
  assert.equal(r.rolledBack, null);
  assert.ok(r.minQualityAfter >= r.minQualityBefore);
});

test('只共用一个顶点的两片扇面不被并边拖到一起', () => {
  // 竖直小扇面绕着平面的一个内部顶点，两片只在这一点相接，每条边各自都正常。
  const base = plane(4), hub = 6, end = base.verts.length / 3, [x, , z] = point(base, hub), r = 0.1;
  const m = makeMesh({ verts: [...base.verts, x + r,r,z, x - r,r,z, x - r,-r,z, x + r,-r,z],
    tris: [...base.tris, hub,end,end + 1, hub,end + 1,end + 2, hub,end + 2,end + 3, hub,end + 3,end] });
  const out = localRemesh(m, new Uint8Array(m.tris.length / 3).fill(2), { iters: 1, targetEdge: 0.375, smooth: 0 });
  assert.equal(out.rolledBack, null);
  assert.ok(out.editedAfter < out.editedBefore);
  assert.deepEqual(point(out.mesh, out.vertMap[hub]), point(m, hub));
});

test('细分球单个反向面锁住冲突边，其余面继续重划', () => {
  const m = sphere(5);
  m.tris.subarray(0, 3).reverse();
  const before = buildAdjacency(m).windingConflicts;
  assert.equal(before, 3);
  const r = localRemesh(m, labels(m, () => 2), { targetEdge: 0.15 });
  assert.equal(r.rolledBack, null);
  assert.equal(buildAdjacency(r.mesh).windingConflicts, before);
  for (const v of face(m, 0)) assert.deepEqual(point(r.mesh, r.vertMap[v]), point(m, v));
  assert.ok(r.editedAfter !== r.editedBefore || hashMesh(r.mesh) !== hashMesh(m));
});

test('双面重合三角片拆分产生非流形边时退回', () => {
  const m = makeMesh({ verts: [0,0,0, 3,0,0, 0,1,0], tris: [0,1,2, 2,1,0] });
  assert.equal(buildAdjacency(m).nonManifoldEdges, 0);
  const r = localRemesh(m, [2, 2], { iters: 1, targetEdge: 1 });
  assert.equal(r.rolledBack, 'topology');
  assert.equal(hashMesh(m), hashMesh(r.mesh));
});
