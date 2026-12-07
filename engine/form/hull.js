// 北冥引擎 · 碰撞凸包：在右手米制坐标里构壳、切分并查询三角网格。
//   computeConvexHull(points, { maxVerts })：摊平的 xyz 点列 → 限顶点数的闭合外向网格，退化时返回 null。
//     壳厚 tol = max(包围盒对角线 × 32ε, 最大坐标绝对值 × 2^-20)，厚度内的点视为在壳上。
//     面内点和棱上点不占预算；有余量时全部输入点的有向距离至多为 2 × tol。
//     预算内按壳外欧氏距离从远到近扩壳，加大预算时最大漏距不增加。
//     顶点逐位取自输入，结果可重复。每条边及其反向各出现一次，构成闭合外向二维流形。
//   hullPlanes(hull)：凸包 → 每面四个数的单位外法线与平面偏移。
//   candidateAxes(mesh)：三角网格 → 世界轴和按面积加权的主轴方向列表。
//   splitTrisByPlane(mesh, normal, d)：按法线和偏移裁剪 → 保留面标签的 { front, back }，切面敞开。
//   decomposeConvexHulls(mesh, { maxHulls, maxVertsPerHull, concavity, name, policy })：网格与预算 → 凸包、名字、凹度和总体积。
//     开放网格以自身包围盒中心为参考点估算有向体积。
//     顶点预算不够时壳比真实凸包小，报的凹度会偏小。
//     默认仍只看一刀；打开 policy 后会多看一步，只有总体积严格下降才采用策略结果。
//   hullPolicyGroups(mesh, { maxHulls, maxVertsPerHull, concavity })：网格与预算 → 逐块的切面特征与两步下降目标、最终块数和凹度。
//   decomposeConvexHullsPerPart(mesh, opts)：按部件体积分配同一预算（每件至少一个，部件比预算多时按部件数给），返回同样的分解结果。
//   hullSignedDistancePoint(hull, p)：凸包与 xyz 点 → 表面有向欧氏距离，内部为负。
//   hullPairIntersects(a, b)：两个凸包 → 内部是否重叠。
//   hullRayIntersect(hull, origin, dir, { tMin, tMax })：射线与参数范围 → { tEnter, tExit } 或 null。
import { evalInt8Mlp, policyInputInRange, loadPolicy } from './policy-mlp.js';
import { clamp, DEG } from '../core/math.js';

const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const length = a => Math.hypot(...a);
const unit = a => { const n = length(a); return a.map(x => x / n); };
const vertex = (verts, id) => [verts[3 * id], verts[3 * id + 1], verts[3 * id + 2]];
const normalOf = (a, b, c) => cross(sub(b, a), sub(c, a));
// 三维点积、叉积、归一化累积数次舍入，容差随几何尺度缩放。
const roundoff = 32 * Number.EPSILON;
const world = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];

function pointsOf(verts) {
  if (verts.length % 3) throw new RangeError('坐标必须为完整的 xyz 三元组');
  return Array.from({ length: verts.length / 3 }, (_, i) => vertex(verts, i));
}

function bounds(points) {
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (const p of points) for (let i = 0; i < 3; i++) {
    if (!Number.isFinite(p[i])) throw new RangeError('凸包坐标必须有限');
    lo[i] = Math.min(lo[i], p[i]);
    hi[i] = Math.max(hi[i], p[i]);
  }
  return { lo, hi };
}

function boxCenter(lo, hi) {
  return lo.map((x, i) => x + (hi[i] - x) / 2);
}

function farthest(points, indices, score, threshold) {
  let id = -1;
  for (const i of indices) {
    const value = score(points[i]);
    if (value > threshold) { threshold = value; id = i; }
  }
  return id;
}

function makeFace(points, a, b, c) {
  const origin = points[a], u = sub(points[b], origin), v = sub(points[c], origin), n = cross(u, v);
  // 各分量乘积的绝对值之和给出行列式舍入误差的尺度。
  const error = [0, 1, 2].map(i => {
    const j = (i + 1) % 3, k = (i + 2) % 3;
    return roundoff * (Math.abs(u[j] * v[k]) + Math.abs(u[k] * v[j]));
  });
  return { ids: [a, b, c], origin, n, normal: unit(n), error };
}

const bits = new DataView(new ArrayBuffer(8));
function latticeInteger(x) {
  // 有限双精度数都是 2^-1074 的整数倍，仅对符号不确定的行列式取这个公分母。
  bits.setFloat64(0, x);
  const word = bits.getBigUint64(0), exponent = Number((word >> 52n) & 2047n);
  let significand = word & ((1n << 52n) - 1n);
  if (exponent) significand = ((1n << 52n) | significand) << BigInt(exponent - 1);
  return x < 0 ? -significand : significand;
}

function visible(face, p, points, exact) {
  // 壳厚用于选点；缝合的两侧用同一个严格的定向谓词。
  const w = sub(p, face.origin), det = dot(face.n, w);
  const err = face.error[0] * Math.abs(w[0]) + face.error[1] * Math.abs(w[1]) + face.error[2] * Math.abs(w[2]);
  if (Math.abs(det) > err || err === 0) return det > 0;
  const integerPoint = q => {
    if (!exact.has(q)) exact.set(q, q.map(latticeInteger));
    return exact.get(q);
  };
  const a = integerPoint(face.origin);
  const offset = q => integerPoint(q).map((x, i) => x - a[i]);
  if (!face.exactNormal) {
    const [x, y, z] = offset(points[face.ids[1]]), [u, v, w] = offset(points[face.ids[2]]);
    face.exactNormal = [y * w - z * v, z * u - x * w, x * v - y * u];
  }
  const [x, y, z] = offset(p), n = face.exactNormal;
  return n[0] * x + n[1] * y + n[2] * z > 0n;
}

function exteriorEdgeSq(p, a, b, n) {
  const x = b[0] - a[0], y = b[1] - a[1], z = b[2] - a[2];
  const px = p[0] - a[0], py = p[1] - a[1], pz = p[2] - a[2];
  if ((y * pz - z * py) * n[0] + (z * px - x * pz) * n[1] + (x * py - y * px) * n[2] >= 0) return Infinity;
  const t = clamp((px * x + py * y + pz * z) / (x * x + y * y + z * z));
  return (px - t * x) ** 2 + (py - t * y) ** 2 + (pz - t * z) ** 2;
}

function triangleDistanceSq(p, a, b, c, n, height) {
  const edge = Math.min(exteriorEdgeSq(p, a, b, n), exteriorEdgeSq(p, b, c, n), exteriorEdgeSq(p, c, a, n));
  return edge === Infinity ? height * height : edge;
}

function planeHeight(p, face) {
  const a = face.origin, n = face.normal;
  return (p[0] - a[0]) * n[0] + (p[1] - a[1]) * n[1] + (p[2] - a[2]) * n[2];
}

function outsideDistanceSq(p, points, faces, tol) {
  let nearest = Infinity, highest = -Infinity;
  for (const f of faces) {
    const h = planeHeight(p, f);
    if (h > highest) highest = h;
    if (h > 0 && h * h < nearest) nearest = Math.min(nearest, triangleDistanceSq(p, f.origin, points[f.ids[1]], points[f.ids[2]], f.normal, h));
  }
  if (highest <= 0) return 0;
  // 接近支承平面时，可见性的舍入误差可能漏掉最近面；薄尖角处也必须测欧氏距离。
  if (highest <= tol && nearest > tol * tol) for (const f of faces) {
    const h = planeHeight(p, f);
    if (h <= 0 && h * h < nearest) nearest = Math.min(nearest, triangleDistanceSq(p, f.origin, points[f.ids[1]], points[f.ids[2]], f.normal, h));
  }
  return nearest;
}

// 从给定点集中找一个距离 p 不超过 tol 的凸组合。每步只保留最近的点、线段或三角形。
function nearConvex(p, neighbors, tol) {
  if (!neighbors.length) return false;
  const offsets = neighbors.map(q => sub(q, p));
  let simplex = [offsets[0]], closest = offsets[0], sq = dot(closest, closest);
  while (sq > tol * tol) {
    let support = offsets[0], low = dot(closest, support);
    for (let i = 1; i < offsets.length; i++) {
      const d = dot(closest, offsets[i]);
      if (d < low) { low = d; support = offsets[i]; }
    }
    if (low > tol * Math.sqrt(sq) || simplex.includes(support)) return false;
    const vertices = [...simplex, support];
    const previous = sq;
    // 新的最近特征必含刚加入的支点；四面体没有朝向原点的外面时就包含原点。
    const offer = (q, feature) => {
      const d = dot(q, q);
      if (d < sq) { sq = d; closest = q; simplex = feature; }
    };
    offer(support, [support]);
    let outside = false;
    for (let i = 0; i < vertices.length - 1; i++) {
      const a = vertices[i], edge = sub(support, a), t = -dot(a, edge) / dot(edge, edge);
      if (t > 0 && t < 1) offer(a.map((x, k) => x + t * edge[k]), [a, support]);
      for (let j = i + 1; j < vertices.length - 1; j++) {
        const b = vertices[j], n = normalOf(a, b, support), nn = dot(n, n);
        if (!nn) continue;
        const h = dot(n, a);
        if (vertices.length === 4) {
          const other = vertices[3 - i - j];
          if (Math.sign(-h) * Math.sign(dot(n, sub(other, a))) < 0) outside = true;
        }
        if ([[a, b], [b, support], [support, a]].every(([u, v]) => dot(n, cross(sub(v, u), u)) <= 0)) {
          offer(n.map(x => x * (h / nn)), [a, b, support]);
        }
      }
    }
    if (vertices.length === 4) {
      const n = normalOf(...vertices.slice(0, 3)), side = dot(n, sub(support, vertices[0]));
      if (side && !outside && Math.sign(-dot(n, vertices[0])) * Math.sign(side) >= 0) return true;
    }
    if (sq >= previous) return false;
  }
  return true;
}

function tetrahedron(points, indices, center, tol, exact) {
  const a = farthest(points, indices, p => length(sub(p, center)), -1);
  const b = farthest(points, indices, p => length(sub(p, points[a])), tol);
  if (b < 0) return [];
  const ab = unit(sub(points[b], points[a]));
  // 同一厚度内的种子候选，取离中心最远的端点，避开细分面和棱的中段。
  const outerSeed = score => {
    const top = farthest(points, indices, score, tol);
    if (top < 0) return -1;
    const cut = Math.max(tol, score(points[top]) - tol);
    return farthest(points, indices.filter(i => score(points[i]) >= cut), p => length(sub(p, center)), -1);
  };
  const c = outerSeed(p => length(cross(ab, sub(p, points[a]))));
  if (c < 0) return [];
  const n = unit(normalOf(points[a], points[b], points[c]));
  const d = outerSeed(p => Math.abs(dot(n, sub(p, points[a]))));
  if (d < 0) return [];
  return [[a, b, c, d], [a, d, b, c], [b, d, c, a], [c, d, a, b]].map(([i, j, k, opposite]) => {
    const f = makeFace(points, i, j, k);
    return visible(f, points[opposite], points, exact) ? makeFace(points, i, k, j) : f;
  });
}

function expandHull(points, faces, eye, exact) {
  const horizon = new Map(), kept = [];
  for (const face of faces) {
    if (!visible(face, points[eye], points, exact)) { kept.push(face); continue; }
    for (let e = 0; e < 3; e++) {
      const i = face.ids[e], j = face.ids[(e + 1) % 3];
      if (!horizon.delete(j + ',' + i)) horizon.set(i + ',' + j, [i, j]);
    }
  }
  // 凸体的严格可见面构成一个圆盘。只沿完整的单环缝合，顶点不会分叉。
  const next = new Map(horizon.values());
  if (next.size < 3 || next.size !== horizon.size) return null;
  const start = next.keys().next().value;
  let i = start, count = 0;
  do {
    const j = next.get(i);
    if (j === undefined || ++count > next.size) return null;
    kept.push(makeFace(points, i, j, eye));
    i = j;
  } while (i !== start);
  return count === next.size ? kept : null;
}

function hullIds(faces) {
  return [...new Set(faces.flatMap(f => f.ids))].sort((a, b) => a - b);
}

function removableVertex(points, faces, ids, tol, skip) {
  const rings = new Map(ids.map(i => [i, new Set()]));
  for (const { ids: [a, b, c] } of faces) {
    rings.get(a).add(b).add(c);
    rings.get(b).add(a).add(c);
    rings.get(c).add(a).add(b);
  }
  return ids.find(i => !skip.has(i) && nearConvex(points[i], Array.from(rings.get(i), j => points[j]), tol));
}

function farthestOutside(points, indices, faces, upper, tol) {
  let best = tol * tol, eye = -1;
  for (const i of indices) {
    if (upper[i] <= best) continue;
    const d = upper[i] = outsideDistanceSq(points[i], points, faces, tol);
    if (d > best) { best = d; eye = i; }
  }
  return eye;
}

// 只有可能把面内点或棱上点当角时才求整件的角点集。普通点云按预算逐点停止。
function ambiguousCorner(points, i, center, tol) {
  const p = points[i], radial = sub(p, center), threshold = tol * length(radial);
  if (points.every(q => q === p || dot(radial, sub(p, q)) > threshold)) return false;
  return nearConvex(p, points.filter(q => q !== p), tol);
}

function growHull(points, indices, faces, maxFaces, tol, exact, history) {
  // 新壳包含旧壳，前一轮的欧氏距离仍是上界。
  const upper = new Float64Array(points.length).fill(Infinity);
  while (faces.length < maxFaces) {
    const eye = farthestOutside(points, indices, faces, upper, tol);
    if (eye < 0) break;
    upper[eye] = 0;
    const expanded = expandHull(points, faces, eye, exact);
    if (expanded) { faces = expanded; history?.push(eye); }
  }
  return faces;
}

// 顶点上限 256 对应的面数。求整件角点集时也不越过它：真实角点更多的形体本来就要按预算截断。
const HARD_FACES = 2 * 256 - 4;

function reducedHull(points, indices, faces, center, tol, exact) {
  // 「离邻居的凸组合不到一个壳厚」和「离重建后的壳超过一个壳厚」是两把尺子，同一个点可能删了又被纳入。
  // 这样的点记下来不再试，轮数也有上限；任何一轮停下，手里都是一张完整的壳。
  const kept = new Set();
  for (let rounds = hullIds(faces).length + 8; rounds > 0; rounds--) {
    const ids = hullIds(faces), redundant = removableVertex(points, faces, ids, tol, kept);
    if (redundant === undefined) return faces;
    const remaining = ids.filter(i => i !== redundant);
    if (remaining.length < 4) return [];
    faces = tetrahedron(points, remaining, center, tol, exact);
    if (!faces.length) return [];
    const initial = new Set(hullIds(faces));
    for (const i of remaining) {
      if (!initial.has(i)) faces = expandHull(points, faces, i, exact) ?? faces;
    }
    // 删除顶点后整壳重建，重新测原始输入，以免多次简化积累漏距。
    faces = growHull(points, indices, faces, HARD_FACES, tol, exact);
    if (faces.some(f => f.ids.includes(redundant))) kept.add(redundant);
  }
  return faces;
}

export function computeConvexHull(points, { maxVerts = 64 } = {}) {
  const input = pointsOf(points);
  if (input.length < 4) return null;
  const { lo, hi } = bounds(input), diagonal = length(sub(hi, lo));
  if (!diagonal) return null;
  const tol = Math.max(diagonal * roundoff, 2 ** -20 * Math.max(...lo.map(Math.abs), ...hi.map(Math.abs)));
  const grid = diagonal * 1e-9, seen = new Set();
  const pts = input.filter(p => {
    const key = Math.round((p[0] - lo[0]) / grid) + ',' + Math.round((p[1] - lo[1]) / grid) + ',' + Math.round((p[2] - lo[2]) / grid);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  if (pts.length < 4) return null;
  const indices = pts.map((_, i) => i), center = boxCenter(lo, hi), exact = new Map();
  const seed = tetrahedron(pts, indices, center, tol, exact);
  if (!seed.length) return null;
  const limit = clamp(Math.floor(maxVerts), 4, 256);
  // 闭合三角壳 F = 2V - 4。保留选点顺序，预算截断的结果必须是同一条扩壳序列的前缀。
  const maxFaces = 2 * limit - 4, seeds = hullIds(seed), history = seeds.slice();
  let faces = growHull(pts, indices, seed, maxFaces, tol, exact, history);
  const capped = faces.length === maxFaces;
  if (!capped || history.some(i => ambiguousCorner(pts, i, center, tol))) {
    if (capped) faces = growHull(pts, indices, faces, HARD_FACES, tol, exact);
    faces = reducedHull(pts, indices, faces, center, tol, exact);
    if (!faces.length) return null;
    if (faces.length > maxFaces) {
      const corners = hullIds(faces);
      const start = seeds.every(i => corners.includes(i)) ? seed : tetrahedron(pts, corners, center, tol, exact);
      if (!start.length) return null;
      faces = growHull(pts, corners, start, maxFaces, tol, exact);
    }
  }
  const ids = hullIds(faces);
  const index = new Map(ids.map((id, i) => [id, i]));
  return { verts: Float64Array.from(ids.flatMap(id => pts[id])), tris: Uint32Array.from(faces.flatMap(f => f.ids.map(id => index.get(id)))) };
}

function forTriangles(mesh, visit) {
  const points = pointsOf(mesh.verts);
  for (let i = 0; i < mesh.tris.length; i += 3) visit(points[mesh.tris[i]], points[mesh.tris[i + 1]], points[mesh.tris[i + 2]], i / 3);
}

export function hullPlanes(hull) {
  const planes = new Float64Array(hull.tris.length / 3 * 4);
  forTriangles(hull, (a, b, c, i) => {
    const n = unit(normalOf(a, b, c));
    planes.set([...n, dot(n, a)], 4 * i);
  });
  return planes;
}

export function hullSignedDistancePoint(hull, p) {
  const { verts, tris } = hull;
  for (const id of tris) {
    const i = 3 * id;
    if (p[0] === verts[i] && p[1] === verts[i + 1] && p[2] === verts[i + 2]) return 0;
  }
  let maxHeight = -Infinity, nearest = Infinity;
  const a = [0, 0, 0], b = [0, 0, 0], c = [0, 0, 0];
  for (let t = 0; t < tris.length; t += 3) {
    const i = 3 * tris[t], j = 3 * tris[t + 1], k = 3 * tris[t + 2];
    for (let axis = 0; axis < 3; axis++) {
      a[axis] = verts[i + axis]; b[axis] = verts[j + axis]; c[axis] = verts[k + axis];
    }
    const n = normalOf(a, b, c), h = dot(n, sub(p, a)) / length(n);
    maxHeight = Math.max(maxHeight, h);
    if (h * h < nearest) nearest = Math.min(nearest, triangleDistanceSq(p, a, b, c, n, h));
  }
  return maxHeight <= 0 ? maxHeight : Math.sqrt(nearest);
}

export function candidateAxes(mesh) {
  const axes = world.map(axis => axis.slice());
  const base = vertex(mesh.verts, mesh.tris[0]);
  const weights = new Float64Array(mesh.verts.length / 3);
  forTriangles(mesh, (a, b, c, i) => {
    const area2 = length(normalOf(a, b, c));
    for (let j = 0; j < 3; j++) weights[mesh.tris[3 * i + j]] += area2;
  });
  const total = weights.reduce((a, b) => a + b, 0);
  if (!total) return axes;
  const pts = pointsOf(mesh.verts).map(p => sub(p, base));
  const mean = world.map((_, j) => pts.reduce((sum, p, i) => sum + weights[i] * p[j], 0) / total);
  const cov = world.map(() => [0, 0, 0]);
  for (let i = 0; i < pts.length; i++) {
    const q = sub(pts[i], mean);
    for (let j = 0; j < 3; j++) for (let k = 0; k < 3; k++) cov[j][k] += weights[i] * q[j] * q[k];
  }
  const bilinear = (a, b) => dot(a, cov.map(row => dot(row, b)));
  const basis = world.map(axis => axis.slice());
  // 每次平面旋转消去一个协方差交叉项；三阶矩阵按每对方向循环至双精度。
  const tol = roundoff * (cov[0][0] + cov[1][1] + cov[2][2]);
  for (let sweep = 0; sweep < 32; sweep++) {
    let changed = false;
    for (const [i, j] of [[0, 1], [0, 2], [1, 2]]) {
      const a = basis[i], b = basis[j], ab = bilinear(a, b);
      if (Math.abs(ab) <= tol) continue;
      const angle = Math.atan2(2 * ab, bilinear(a, a) - bilinear(b, b)) / 2;
      const c = Math.cos(angle), s = Math.sin(angle);
      basis[i] = a.map((v, k) => c * v + s * b[k]);
      basis[j] = b.map((v, k) => c * v - s * a[k]);
      changed = true;
    }
    if (!changed) break;
  }
  for (const v of basis) {
    const abs = v.map(Math.abs);
    const n = v[abs.indexOf(Math.max(...abs))] < 0 ? v.map(x => -x) : v;
    if (axes.every(axis => Math.abs(dot(axis, n)) <= Math.cos(8 * DEG))) axes.push(n);
  }
  return axes;
}

function meshBuilder(source) {
  const verts = [], tris = [], parts = [], mats = [], ids = new Map();
  const put = p => {
    const key = p.join(',');
    if (!ids.has(key)) { ids.set(key, verts.length / 3); verts.push(...p); }
    return ids.get(key);
  };
  return {
    add(a, b, c, face) {
      if (!length(normalOf(a, b, c))) return;
      tris.push(put(a), put(b), put(c));
      if (source.triPart) parts.push(source.triPart[face]);
      if (source.triMat) mats.push(source.triMat[face]);
    },
    finish() {
      const mesh = { verts: Float64Array.from(verts), tris: Uint32Array.from(tris) };
      if (source.triPart) mesh.triPart = Uint16Array.from(parts);
      if (source.triMat) mesh.triMat = Uint16Array.from(mats);
      if (source.partNames) mesh.partNames = source.partNames.slice();
      return mesh;
    },
  };
}

export function splitTrisByPlane(mesh, normal, d) {
  const front = meshBuilder(mesh), back = meshBuilder(mesh);
  const pts = pointsOf(mesh.verts), heights = pts.map(p => dot(normal, p) - d);
  for (let t = 0; t < mesh.tris.length; t += 3) {
    const ids = mesh.tris.subarray(t, t + 3);
    const [a, b, c] = Array.from(ids, i => pts[i]);
    if (ids.every(i => heights[i] === 0)) {
      // 平面上的原面只归入实体所在侧，保留面积且不把空侧的凸包撑大。
      (dot(normalOf(a, b, c), normal) > 0 ? back : front).add(a, b, c, t / 3);
      continue;
    }
    const pos = [], neg = [];
    for (let e = 0; e < 3; e++) {
      const i = ids[e], j = ids[(e + 1) % 3], h = heights[i], k = heights[j];
      if (h >= 0) pos.push(pts[i]);
      if (h <= 0) neg.push(pts[i]);
      if ((h > 0 && k < 0) || (h < 0 && k > 0)) {
        // 沿负侧到正侧求交，复制了缝线顶点的相邻面也会得到逐位相同的交点。
        const u = h < 0 ? i : j, v = h < 0 ? j : i, f = heights[u] / (heights[u] - heights[v]);
        const cut = pts[u].map((x, axis) => x + f * (pts[v][axis] - x));
        pos.push(cut);
        neg.push(cut);
      }
    }
    for (let j = 2; j < pos.length; j++) front.add(pos[0], pos[j - 1], pos[j], t / 3);
    for (let j = 2; j < neg.length; j++) back.add(neg[0], neg[j - 1], neg[j], t / 3);
  }
  return { front: front.finish(), back: back.finish() };
}

function volume(mesh, origin = vertex(mesh.verts, mesh.tris[0])) {
  let six = 0;
  forTriangles(mesh, (a, b, c) => { six += dot(sub(a, origin), cross(sub(b, origin), sub(c, origin))); });
  return Math.abs(six) / 6;
}

function isClosed(mesh) {
  const balance = new Map();
  const keys = pointsOf(mesh.verts).map(p => p.join(','));
  for (let i = 0; i < mesh.tris.length; i += 3) for (let e = 0; e < 3; e++) {
    const a = keys[mesh.tris[i + e]], b = keys[mesh.tris[i + (e + 1) % 3]];
    if (a === b) continue;
    const key = a < b ? a + ':' + b : b + ':' + a;
    balance.set(key, (balance.get(key) ?? 0) + (a < b ? 1 : -1));
  }
  return [...balance.values()].every(v => v === 0);
}

function projection(points, axis, origin) {
  let lo = Infinity, hi = -Infinity;
  for (const p of points) {
    const v = axis[0] * (p[0] - origin[0]) + axis[1] * (p[1] - origin[1]) + axis[2] * (p[2] - origin[2]);
    if (v < lo) lo = v;
    if (v > hi) hi = v;
  }
  return [lo, hi];
}

function makePiece(mesh, maxVerts, origin) {
  const hull = computeConvexHull(mesh.verts, { maxVerts });
  if (!hull) return null;
  const size = volume(hull);
  return { mesh, hull, size, gap: size - volume(mesh, origin) };
}

function bestSplit(piece, maxVerts) {
  const pts = pointsOf(piece.mesh.verts);
  let best = null, size = piece.size;
  for (const axis of candidateAxes(piece.mesh)) {
    const [lo, hi] = projection(pts, axis, pts[0]);
    for (let k = 1; k <= 7; k++) {
      const shift = lo + (hi - lo) * k / 8;
      const origin = pts[0].map((x, i) => x + shift * axis[i]);
      const { front, back } = splitTrisByPlane(piece.mesh, axis, dot(axis, pts[0]) + shift);
      // 以切面为四面体参考原点，本次缺失的封口对体积估计贡献为零。
      const a = makePiece(front, maxVerts, origin), b = makePiece(back, maxVerts, origin);
      if (a && b && a.size + b.size < size) { best = [a, b]; size = a.size + b.size; }
    }
  }
  return best;
}

function volumeReference(mesh, singleVolume) {
  const closed = isClosed(mesh);
  let origin;
  if (!closed) {
    // 只看被三角形用到的顶点：没被用到的不属于这件东西。
    const { lo, hi } = bounds(Array.from(new Set(mesh.tris), i => vertex(mesh.verts, i)));
    origin = boxCenter(lo, hi);
  }
  const solid = volume(mesh, origin);
  return { solid, denominator: closed && solid > 0 ? solid : singleVolume };
}

function rootPiece(mesh, maxVertsPerHull) {
  // 只有被三角形引用的顶点属于这件实体。
  const builder = meshBuilder(mesh);
  forTriangles(mesh, (a, b, c, i) => builder.add(a, b, c, i));
  return makePiece(builder.finish(), maxVertsPerHull);
}

function pickPiece(pieces) {
  let pick = -1;
  for (let i = 0; i < pieces.length; i++) {
    if (pieces[i].gap > -Infinity && (pick < 0 || pieces[i].gap > pieces[pick].gap)) pick = i;
  }
  return pick;
}

function hullResult(pieces, hullVolume, solid, denominator, name) {
  return {
    hulls: pieces.map(p => p.hull), names: pieces.map((_, i) => 'UCX_' + name + '_' + String(i + 1).padStart(2, '0')),
    concavity: (hullVolume - solid) / denominator, hullVolume,
  };
}

function decomposeOriginal(root, { maxHulls, maxVertsPerHull, concavity, name }) {
  if (!root) return { hulls: [], names: [], concavity: 0, hullVolume: 0 };
  const { solid, denominator } = volumeReference(root.mesh, root.size);
  const pieces = [root];
  let hullVolume = root.size;
  while (pieces.length < Math.floor(maxHulls) && (hullVolume - solid) / denominator > concavity) {
    const pick = pickPiece(pieces);
    if (pick < 0) break;
    const part = pieces[pick], pair = bestSplit(part, maxVertsPerHull);
    const gain = pair ? part.size - pair[0].size - pair[1].size : 0;
    if (gain < 0.005 * hullVolume) { part.gap = -Infinity; continue; }
    pieces.splice(pick, 1, ...pair);
    // 只接受总体积单调下降的切分，因此当前结果就是历轮最优。
    hullVolume = pieces.reduce((sum, p) => sum + p.size, 0);
  }
  return hullResult(pieces, hullVolume, solid, denominator, name);
}

function splitCandidates(piece, steps) {
  const points = pointsOf(piece.mesh.verts), base = points[0];
  const candidates = [];
  for (const [a, axis] of candidateAxes(piece.mesh).entries()) {
    const [lo, hi] = projection(points, axis, base), span = hi - lo;
    for (const k of steps) {
      const shift = lo + span * k / 8;
      candidates.push({ a, axis, k, span, d: dot(axis, base) + shift, origin: base.map((x, i) => x + shift * axis[i]) });
    }
  }
  return candidates;
}

function exactSplit(piece, { axis, d, origin }, maxVerts) {
  const { front, back } = splitTrisByPlane(piece.mesh, axis, d);
  const a = makePiece(front, maxVerts, origin), b = makePiece(back, maxVerts, origin);
  return a && b ? [a, b] : null;
}

function emptyBox() {
  return { lo: [Infinity, Infinity, Infinity], hi: [-Infinity, -Infinity, -Infinity] };
}

function includePoint(box, p) {
  for (let j = 0; j < 3; j++) {
    box.lo[j] = Math.min(box.lo[j], p[j]);
    box.hi[j] = Math.max(box.hi[j], p[j]);
  }
}

function boxVolume({ lo, hi }) {
  return lo[0] > hi[0] ? 0 : (hi[0] - lo[0]) * (hi[1] - lo[1]) * (hi[2] - lo[2]);
}

function planeFeatures(piece, { a, axis, k, span, d }, maxSpan, { C, hullVolume, count, maxHulls }) {
  const u = unit(cross(Math.abs(axis[1]) < 0.9 ? world[1] : world[0], axis)), v = cross(axis, u);
  const whole = emptyBox(), left = emptyBox(), right = emptyBox();
  const plane = emptyBox(), section = emptyBox();
  let area = 0, leftArea = 0, crossing = 0, slab = 0, wall = 0, nl = 0, nr = 0;
  forTriangles(piece.mesh, (p0, p1, p2) => {
    const n = normalOf(p0, p1, p2), a2 = length(n);
    if (!a2) return;
    const points = [p0, p1, p2], heights = points.map(p => dot(axis, p) - d);
    const center = (heights[0] + heights[1] + heights[2]) / 3, ar = a2 / 2;
    area += ar;
    if (center <= 0) { leftArea += ar; nl++; } else nr++;
    if (Math.abs(center) <= 0.06 * span) slab += ar;
    if (Math.abs(center) <= 0.04 * span && Math.abs(dot(n, axis)) / a2 > 0.82) wall += ar;
    if (Math.min(...heights) < 0 && Math.max(...heights) > 0) crossing += ar;
    for (let e = 0; e < 3; e++) {
      const p = points[e], next = (e + 1) % 3, h = heights[e], hn = heights[next];
      includePoint(whole, p);
      includePoint(plane, [dot(p, u), dot(p, v), 0]);
      if (h <= 0) includePoint(left, p);
      if (h >= 0) includePoint(right, p);
      if ((h < 0 && hn > 0) || (h > 0 && hn < 0)) {
        const t = h / (h - hn), m = p.map((x, j) => x + (points[next][j] - x) * t);
        includePoint(left, m);
        includePoint(right, m);
        includePoint(section, [dot(m, u), dot(m, v), 0]);
      }
    }
  });
  const fl = 1e-6 * length(sub(whole.hi, whole.lo));
  const p2 = Math.max(plane.hi[0] - plane.lo[0], fl) * Math.max(plane.hi[1] - plane.lo[1], fl);
  const x2 = section.lo[0] === Infinity ? 0 : (section.hi[0] - section.lo[0]) * (section.hi[1] - section.lo[1]);
  const vl = boxVolume(left), vr = boxVolume(right), vol = boxVolume(whole), f = k / 8;
  return Float64Array.of(f, Math.abs(2 * f - 1), span / maxSpan, a >= 3 ? 1 : 0,
    leftArea / area, crossing / area, 2 * Math.min(nl, nr) / (nl + nr), slab / area, wall / area,
    Math.min(vl / piece.size, 2) / 2, Math.min(vr / piece.size, 2) / 2, clamp((vol - vl - vr) / vol, -0.5, 1),
    clamp(x2 / p2), Math.min(Math.min(vl, vr) / piece.size, 2) / 2, clamp(C),
    clamp(0.5 * piece.size / hullVolume + 0.5 * (maxHulls - count) / maxHulls));
}

function secondGain(piece, maxVerts) {
  let size = piece.size;
  for (const candidate of splitCandidates(piece, [2, 4, 6])) {
    const pair = exactSplit(piece, candidate, maxVerts);
    if (pair) size = Math.min(size, pair[0].size + pair[1].size);
  }
  return piece.size - size;
}

function teacherSplit(piece, candidates, features, maxVerts, groups) {
  const targets = new Float64Array(candidates.length);
  let best = null, score = 0;
  for (const [i, candidate] of candidates.entries()) {
    const pair = exactSplit(piece, candidate, maxVerts);
    if (!pair) continue;
    const [a, b] = pair, g1 = piece.size - a.size - b.size;
    const g2 = secondGain(a, maxVerts) + secondGain(b, maxVerts);
    targets[i] = clamp((g1 + g2) / piece.size);
    if (targets[i] > score) { score = targets[i]; best = pair; }
  }
  if (score <= 0.005) return null;
  groups.push({ features, targets });
  return best;
}

function rankedSplit(piece, candidates, features, maxVerts, ctx, table, stats) {
  const ranked = [];
  for (const [i, x] of features.entries()) {
    const score = policyInputInRange(table, x) ? evalInt8Mlp(table, x)[0] : NaN;
    if (!Number.isFinite(score)) {
      stats.fallbackSteps++;
      const pair = bestSplit(piece, maxVerts);
      return pair && piece.size - pair[0].size - pair[1].size >= 0.005 * ctx.hullVolume ? pair : null;
    }
    ranked.push({ i, score });
  }
  ranked.sort((a, b) => b.score - a.score || a.i - b.i);
  let first = null, best = null, size = piece.size;
  for (const { i } of ranked.slice(0, 8)) {
    const pair = exactSplit(piece, candidates[i], maxVerts);
    if (!pair) continue;
    first ??= pair;
    const sum = pair[0].size + pair[1].size;
    if (sum < size) { size = sum; best = pair; }
  }
  if (best && piece.size - size >= 0.005 * ctx.hullVolume) return best;
  if (first && ctx.count + 2 <= ctx.maxHulls) { stats.lookaheadSplits++; return first; }
  return null;
}

// 两条路径在同一块、同一预算下提取特征；采样记录最终分解，运行时保留历史最小体积。
function guidedPieces(root, { maxHulls, maxVertsPerHull, concavity }, table, groups, stats) {
  const { solid, denominator } = volumeReference(root.mesh, root.size);
  const pieces = [root];
  let hullVolume = root.size, bestPieces = pieces.slice(), bestVolume = hullVolume;
  while (pieces.length < maxHulls && (hullVolume - solid) / denominator > concavity) {
    const pick = pickPiece(pieces);
    if (pick < 0) break;
    const piece = pieces[pick], candidates = splitCandidates(piece, [1, 2, 3, 4, 5, 6, 7]);
    const maxSpan = Math.max(...candidates.map(c => c.span));
    const ctx = { C: (hullVolume - solid) / denominator, count: pieces.length, hullVolume, maxHulls };
    const features = candidates.map(c => planeFeatures(piece, c, maxSpan, ctx));
    const pair = table ? rankedSplit(piece, candidates, features, maxVertsPerHull, ctx, table, stats)
      : teacherSplit(piece, candidates, features, maxVertsPerHull, groups);
    if (!pair) { piece.gap = -Infinity; continue; }
    pieces.splice(pick, 1, ...pair);
    hullVolume = pieces.reduce((sum, p) => sum + p.size, 0);
    if (table && hullVolume < bestVolume) { bestVolume = hullVolume; bestPieces = pieces.slice(); }
  }
  return { pieces: table ? bestPieces : pieces, hullVolume: table ? bestVolume : hullVolume, solid, denominator };
}

export function hullPolicyGroups(mesh, { maxHulls = 8, maxVertsPerHull = 32, concavity = 0.05 } = {}) {
  const groups = [], root = rootPiece(mesh, maxVertsPerHull);
  if (!root) return { groups, count: 0, concavity: 0 };
  const result = guidedPieces(root, { maxHulls: Math.floor(maxHulls), maxVertsPerHull, concavity }, null, groups);
  return { groups, count: result.pieces.length, concavity: (result.hullVolume - result.solid) / result.denominator };
}

function policyTable(policy) {
  if (policy === true) {
    const table = loadPolicy('hull');
    if (!table) throw new RangeError('还没有凸包策略的权重表，先运行 tools/policy/distill.mjs hull');
    return table;
  }
  const dims = [16, 32, 16, 1];
  if (policy?.dims?.length !== dims.length || !dims.every((n, i) => policy.dims[i] === n)
    || policy.bytes !== 1248 || !(policy.inputLo instanceof Int8Array) || policy.inputLo.length !== 16
    || !(policy.inputHi instanceof Int8Array) || policy.inputHi.length !== 16
    || policy.scales?.length !== 3 || policy.weights?.length !== 3 || policy.biases?.length !== 3
    || !dims.slice(1).every((n, l) => typeof policy.scales[l] === 'number'
      && policy.weights[l] instanceof Int8Array && policy.weights[l].length === n * dims[l]
      && policy.biases[l] instanceof Float32Array && policy.biases[l].length === n)) {
    throw new RangeError('凸包策略必须是 true 或 16→32→16→1 的已解码权重表');
  }
  return policy;
}

export function decomposeConvexHulls(mesh, { maxHulls = 8, maxVertsPerHull = 32, concavity = 0.05, name = 'mesh', policy = false } = {}) {
  const table = policy === false ? null : policyTable(policy);
  // 不带策略的路径照旧只在循环里读上限，空网格时不碰它。
  const opts = { maxHulls, maxVertsPerHull, concavity, name };
  const root = rootPiece(mesh, maxVertsPerHull);
  const heuristic = decomposeOriginal(table && root ? { ...root } : root, opts);
  if (!table) return heuristic;
  const stats = { fallbackSteps: 0, lookaheadSplits: 0 };
  let result = heuristic;
  if (root) {
    const { pieces, hullVolume, solid, denominator } = guidedPieces(root, { ...opts, maxHulls: Math.floor(maxHulls) }, table, null, stats);
    result = hullResult(pieces, hullVolume, solid, denominator, name);
  }
  const accepted = result.hullVolume < heuristic.hullVolume;
  return { ...(accepted ? result : heuristic),
    policy: { accepted, policyHullVolume: result.hullVolume, heuristicHullVolume: heuristic.hullVolume, ...stats } };
}

export function decomposeConvexHullsPerPart(mesh, opts = {}) {
  if (!mesh.triPart) return decomposeConvexHulls(mesh, opts);
  const summary = opts.policy === undefined || opts.policy === false ? null : { accepted: 0, fallbackSteps: 0, lookaheadSplits: 0 };
  if (summary) policyTable(opts.policy);
  const groups = new Map();
  forTriangles(mesh, (a, b, c, i) => {
    const id = mesh.triPart[i];
    if (!groups.has(id)) groups.set(id, meshBuilder(mesh));
    groups.get(id).add(a, b, c, i);
  });
  const parts = [];
  for (const id of [...groups.keys()].sort((a, b) => a - b)) {
    const part = groups.get(id).finish();
    const hull = computeConvexHull(part.verts, { maxVerts: opts.maxVertsPerHull });
    if (hull) parts.push({ id, mesh: part, size: volume(hull), count: 1 });
  }
  // 每件至少一个凸包：部件比预算多时按部件数给，不让多部件模型在默认预算下报错。
  let seats = Math.max(Math.floor(opts.maxHulls ?? 8), parts.length);
  let pool = parts.slice();
  while (pool.length) {
    const total = pool.reduce((sum, p) => sum + p.size, 0);
    for (const p of pool) p.quota = seats * p.size / total;
    const eligible = pool.filter(p => p.quota >= 1);
    if (eligible.length === pool.length) break;
    seats -= pool.length - eligible.length;
    pool = eligible;
  }
  for (const p of pool) { p.count = Math.floor(p.quota); seats -= p.count; }
  pool.sort((a, b) => (b.quota - b.count) - (a.quota - a.count) || a.id - b.id);
  for (let i = 0; i < seats && i < pool.length; i++) pool[i].count++;
  const hulls = [], names = [];
  let hullVolume = 0;
  for (const p of parts) {
    const result = decomposeConvexHulls(p.mesh, { ...opts, maxHulls: p.count, name: mesh.partNames?.[p.id] ?? 'part' + p.id });
    hulls.push(...result.hulls);
    names.push(...result.names);
    hullVolume += result.hullVolume;
    if (summary) {
      summary.accepted += Number(result.policy.accepted);
      summary.fallbackSteps += result.policy.fallbackSteps;
      summary.lookaheadSplits += result.policy.lookaheadSplits;
    }
  }
  const reference = volumeReference(mesh, 0);
  if (!reference.denominator && parts.length) {
    const points = parts.flatMap(p => Array.from(p.mesh.verts));
    const hull = computeConvexHull(points, { maxVerts: opts.maxVertsPerHull });
    if (hull) reference.denominator = volume(hull);
  }
  const result = { hulls, names, concavity: reference.denominator ? (hullVolume - reference.solid) / reference.denominator : 0, hullVolume };
  if (summary) result.policy = summary;
  return result;
}

function directions(mesh, points) {
  const edges = [], normals = [], seen = new Set();
  for (let t = 0; t < mesh.tris.length; t += 3) {
    const [i, j, k] = mesh.tris.subarray(t, t + 3);
    normals.push(unit(normalOf(points[i], points[j], points[k])));
    for (const [a, b] of [[i, j], [j, k], [k, i]]) {
      const key = Math.min(a, b) + ',' + Math.max(a, b);
      if (!seen.has(key)) { seen.add(key); edges.push(unit(sub(points[b], points[a]))); }
    }
  }
  return { edges, normals };
}

export function hullPairIntersects(a, b) {
  const pa = pointsOf(a.verts), pb = pointsOf(b.verts);
  const da = directions(a, pa), db = directions(b, pb);
  const separates = axis => {
    const [lo, hi] = projection(pa, axis, pa[0]), [low, high] = projection(pb, axis, pa[0]);
    const tol = roundoff * Math.max(hi - lo, high - low);
    return hi - low <= tol || high - lo <= tol;
  };
  if (da.normals.some(separates) || db.normals.some(separates)) return false;
  for (const u of da.edges) for (const v of db.edges) {
    const axis = cross(u, v);
    if (length(axis) > roundoff && separates(axis)) return false;
  }
  return true;
}

export function hullRayIntersect(hull, origin, dir, { tMin = 0, tMax = Infinity } = {}) {
  let tEnter = tMin, tExit = tMax;
  forTriangles(hull, (a, b, c) => {
    const n = normalOf(a, b, c), speed = dot(n, dir), distance = dot(n, sub(a, origin));
    if (speed === 0) { if (distance < 0) tEnter = Infinity; }
    else if (speed < 0) tEnter = Math.max(tEnter, distance / speed);
    else tExit = Math.min(tExit, distance / speed);
  });
  return tEnter <= tExit && tEnter !== Infinity ? { tEnter, tExit } : null;
}
