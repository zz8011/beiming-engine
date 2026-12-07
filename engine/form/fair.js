// 北冥引擎 · 三角网格的折痕保持光顺与几何审计。右手系，Y 向上，长度单位为米。
//   computeDihedralHygiene(mesh, {creaseDeg}?) → 硬棱长度占比、面板折角 RMS（度）、硬棱顶点标记。
//   computeVertexMeanCurvature(mesh) → 每顶点有向平均曲率（逆米），外凸为正。
//   fairPositions(mesh, {iters, tau, restore, creaseDeg}?) → 新位置、迭代状态、面板起伏、体积及最大位移。
//       每轮光顺加体积回正，每点最多移动 maxStep；收尾回正另算一步，也受此限。体积可能有余差，以 volumeRelDelta 为准。
//   auditGeometry(mesh, {bvh, gapTolRatio, macroShareThresh, creaseDeg, symSamples, maxPairs, seed}?)
//       → 连通件、接触岛、悬浮间隙、件内与跨件交对、面板起伏和两个竖直镜面的采样误差。
//       bvh 须由同一网格建成；建树后原地改过网格数组的要重建，这里查不出来。
//       intersectionsTruncated 为真时，跨件交对可能漏计，并岛可能不全，接触岛和悬浮件可能偏多；应调大 maxPairs 重算。
import { mulberry } from '../core/math.js';
import { makeMesh, meshBounds, meshStats, buildBvh, closestPoint, selfIntersectingTris } from './bvh.js';

const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
const squared = (x, y, z) => x * x + y * y + z * z;
const nextHalf = h => h % 3 === 2 ? h - 2 : h + 1;

function checkCrease(degrees) {
  if (!Number.isFinite(degrees) || degrees <= 0 || degrees > 180) throw new RangeError('creaseDeg 须在 (0, 180] 内');
}

// 稳定排序保留同一条边上的面号和角号；自环没有对应的无向边。
function edgeTable({ verts, tris }) {
  const n = verts.length / 3;
  const order = Uint32Array.from({ length: tris.length }, (_, h) => h);
  const lo = h => Math.min(tris[h], tris[nextHalf(h)]);
  const hi = h => Math.max(tris[h], tris[nextHalf(h)]);
  if (Number.isSafeInteger(n * n)) {
    const keys = Float64Array.from(order, h => lo(h) * n + hi(h));
    order.sort((a, b) => keys[a] - keys[b]);
  } else {
    order.sort((a, b) => lo(a) - lo(b) || hi(a) - hi(b));
  }
  const edges = [], edgeOfHalf = new Uint32Array(tris.length);
  for (let start = 0; start < order.length;) {
    const h = order[start], a = lo(h), b = hi(h);
    let end = start + 1;
    while (end < order.length && lo(order[end]) === a && hi(order[end]) === b) end++;
    if (a !== b) {
      for (let k = start; k < end; k++) edgeOfHalf[order[k]] = edges.length;
      const paired = end - start === 2;
      edges.push({ a, b, count: end - start, first: Math.floor(h / 3),
        opposed: paired && tris[h] !== tris[order[start + 1]] && Math.floor(h / 3) !== Math.floor(order[start + 1] / 3),
        second: paired ? Math.floor(order[start + 1] / 3) : -1 });
    }
    start = end;
  }
  return { edges, edgeOfHalf };
}

function writeAreaVector(p, a, b, c, out, k) {
  const ux = p[b] - p[a], uy = p[b + 1] - p[a + 1], uz = p[b + 2] - p[a + 2];
  const vx = p[c] - p[a], vy = p[c + 1] - p[a + 1], vz = p[c + 2] - p[a + 2];
  out[k] = uy * vz - uz * vy;
  out[k + 1] = uz * vx - ux * vz;
  out[k + 2] = ux * vy - uy * vx;
  return squared(out[k], out[k + 1], out[k + 2]);
}

function faceGeometry({ verts, tris }) {
  const vectors = new Float64Array(tris.length), twiceArea = new Float64Array(tris.length / 3);
  for (let k = 0; k < tris.length; k += 3) {
    twiceArea[k / 3] = Math.sqrt(writeAreaVector(verts, 3 * tris[k], 3 * tris[k + 1], 3 * tris[k + 2], vectors, k));
  }
  return { vectors, twiceArea };
}

function distance(p, a, q, b) {
  return Math.sqrt(squared(p[a] - q[b], p[a + 1] - q[b + 1], p[a + 2] - q[b + 2]));
}

function hygiene({ verts, tris }, { edges }, { vectors, twiceArea }, creaseDeg) {
  const creaseVerts = new Uint8Array(tris.length ? verts.length / 3 : 0);
  let sharp = 0, smooth = 0, smoothSq = 0, total = 0;
  for (const { a, b, count, first, second } of edges) {
    if (count !== 2 || first === second || twiceArea[first] <= 1e-15 || twiceArea[second] <= 1e-15) continue;
    const length = distance(verts, 3 * a, verts, 3 * b);
    if (length <= 1e-12) continue;
    const f = 3 * first, g = 3 * second;
    const ax = vectors[f] / twiceArea[first], ay = vectors[f + 1] / twiceArea[first], az = vectors[f + 2] / twiceArea[first];
    const bx = vectors[g] / twiceArea[second], by = vectors[g + 1] / twiceArea[second], bz = vectors[g + 2] / twiceArea[second];
    const sine = Math.sqrt(squared(ay * bz - az * by, az * bx - ax * bz, ax * by - ay * bx));
    const degrees = Math.atan2(sine, ax * bx + ay * by + az * bz) * (180 / Math.PI);
    total += length;
    if (degrees >= creaseDeg) {
      sharp += length;
      creaseVerts[a] = creaseVerts[b] = 1;
    } else {
      smooth += length;
      smoothSq += length * degrees * degrees;
    }
  }
  return { sharpEdgeFrac: total > 1e-12 ? sharp / total : 0, panelRmsDeg: smooth > 1e-12 ? Math.sqrt(smoothSq / smooth) : 0, creaseVerts };
}

export function computeDihedralHygiene(mesh, { creaseDeg = 45 } = {}) {
  mesh = makeMesh(mesh);
  checkCrease(creaseDeg);
  return hygiene(mesh, edgeTable(mesh), faceGeometry(mesh), creaseDeg);
}

function laplacian({ verts, tris }, { edges, edgeOfHalf }, { twiceArea }) {
  const n = verts.length / 3, mass = new Float64Array(n), weights = new Float64Array(edges.length);
  let totalArea = 0;
  for (let f = 0; f < twiceArea.length; f++) {
    if (twiceArea[f] <= 1e-16) continue;
    const area = twiceArea[f] / 2;
    totalArea += area;
    for (let h = 3 * f; h < 3 * f + 3; h++) {
      const opposite = nextHalf(h), i = tris[h], a = 3 * i, b = 3 * tris[opposite], c = 3 * tris[nextHalf(opposite)];
      mass[i] += area / 3;
      let dot = 0;
      for (let k = 0; k < 3; k++) dot += (verts[b + k] - verts[a + k]) * (verts[c + k] - verts[a + k]);
      weights[edgeOfHalf[opposite]] += clamp(dot / twiceArea[f], 0, 1e4) / 2;
    }
  }
  const minMass = Math.max(totalArea / n * 1e-8, 1e-15);
  const rows = new Uint32Array(n + 1), diag = new Float64Array(n);
  for (let e = 0; e < edges.length; e++) {
    if (weights[e] <= 0) continue;
    rows[edges[e].a + 1]++;
    rows[edges[e].b + 1]++;
  }
  for (let i = 0; i < n; i++) {
    rows[i + 1] += rows[i];
    mass[i] = Math.max(mass[i], minMass);
  }
  const cursor = rows.slice(), cols = new Uint32Array(rows[n]), values = new Float64Array(rows[n]);
  // 按 (a,b) 递增写入：每行先收到更小的邻居，再收到更大的邻居，列已排好序。
  for (let e = 0; e < edges.length; e++) {
    const w = weights[e];
    if (w <= 0) continue;
    const { a, b } = edges[e], left = cursor[a]++, right = cursor[b]++;
    cols[left] = b; cols[right] = a;
    values[left] = values[right] = w;
    diag[a] += w; diag[b] += w;
  }
  return { mass, diag, rows, cols, values };
}

function lapRow({ rows, cols, values, diag }, i, x, stride = 1, axis = 0) {
  let neighbors = 0;
  for (let k = rows[i]; k < rows[i + 1]; k++) neighbors += values[k] * x[stride * cols[k] + axis];
  return diag[i] * x[stride * i + axis] - neighbors;
}

function vertexAreaVectors({ verts, tris }, { vectors }) {
  const sums = new Float64Array(verts.length);
  for (let h = 0; h < tris.length; h++) {
    const a = 3 * tris[h], f = h - h % 3;
    for (let k = 0; k < 3; k++) sums[a + k] += vectors[f + k];
  }
  return sums;
}

export function computeVertexMeanCurvature(mesh) {
  mesh = makeMesh(mesh);
  const { verts, tris } = mesh;
  if (!tris.length) return new Float64Array(0);
  const faces = faceGeometry(mesh), L = laplacian(mesh, edgeTable(mesh), faces);
  const sums = vertexAreaVectors(mesh, faces), raw = new Float64Array(L.mass.length);
  for (let i = 0; i < raw.length; i++) {
    const a = 3 * i, length = Math.sqrt(squared(sums[a], sums[a + 1], sums[a + 2]));
    if (length <= 1e-15) continue;
    let dot = 0;
    for (let k = 0; k < 3; k++) dot += lapRow(L, i, verts, 3, k) * (sums[a + k] / length);
    const h = dot / (2 * L.mass[i]);
    raw[i] = Number.isFinite(h) ? h : 0;
  }
  const weighted = new Float64Array(raw.length), areas = new Float64Array(raw.length);
  for (let f = 0; f < faces.twiceArea.length; f++) {
    const area = faces.twiceArea[f] / 2;
    if (area <= 1e-16) continue;
    const h = 3 * f, mean = (raw[tris[h]] + raw[tris[h + 1]] + raw[tris[h + 2]]) / 3;
    for (let k = h; k < h + 3; k++) {
      weighted[tris[k]] += area * mean;
      areas[tris[k]] += area;
    }
  }
  return raw.map((h, i) => areas[i] > 1e-16 ? 0.5 * (h + weighted[i] / areas[i]) : h);
}

// 仅在自由顶点上取内积。初始矩阵乘保留边界值，后续搜索方向的边界值恒为零。
function solve(L, initial, alpha, mask, maxIterations) {
  const { mass, diag, rows, cols, values } = L, n = mass.length, x = initial.slice();
  const r = new Float64Array(n), p = new Float64Array(n), ap = new Float64Array(n), inv = new Float64Array(n);
  let bSq = 0, rSq = 0, rz = 0;
  for (let i = 0; i < n; i++) {
    if (mask[i] === 0) continue;
    const b = mass[i] * initial[i];
    let boundary = 0;
    for (let k = rows[i]; k < rows[i + 1]; k++) {
      if (mask[cols[k]] === 0) boundary += values[k] * initial[cols[k]];
    }
    const freeRhs = b + alpha * boundary;
    bSq += freeRhs * freeRhs;
    r[i] = b - (mass[i] * x[i] + alpha * lapRow(L, i, x));
    inv[i] = 1 / Math.max(mass[i] + alpha * diag[i], 1e-24);
    p[i] = r[i] * inv[i];
    rSq += r[i] * r[i];
    rz += r[i] * p[i];
  }
  if (bSq <= 1e-30 && rSq <= 1e-30) return { x, converged: true };
  const tolerance = 1e-12 * (bSq <= 1e-30 ? rSq : bSq);
  for (let step = 0; step < maxIterations && rSq > tolerance && rz > 1e-30; step++) {
    let pAp = 0;
    for (let i = 0; i < n; i++) {
      if (mask[i] === 0) continue;
      ap[i] = mass[i] * p[i] + alpha * lapRow(L, i, p);
      pAp += p[i] * ap[i];
    }
    if (pAp <= 1e-30 || !Number.isFinite(pAp)) break;
    const length = rz / pAp;
    let nextRz = 0;
    rSq = 0;
    for (let i = 0; i < n; i++) {
      if (mask[i] === 0) continue;
      x[i] += length * p[i];
      r[i] -= length * ap[i];
      rSq += r[i] * r[i];
      nextRz += r[i] * (r[i] * inv[i]);
    }
    const beta = nextRz / rz;
    for (let i = 0; i < n; i++) if (mask[i] !== 0) p[i] = r[i] * inv[i] + beta * p[i];
    rz = nextRz;
  }
  return { x, converged: rSq <= tolerance };
}

function sixVolume(p, a, b, c, o) {
  const bx = p[b] - o[0], by = p[b + 1] - o[1], bz = p[b + 2] - o[2];
  const cx = p[c] - o[0], cy = p[c + 1] - o[1], cz = p[c + 2] - o[2];
  return (p[a] - o[0]) * (by * cz - bz * cy) + (p[a + 1] - o[1]) * (bz * cx - bx * cz)
    + (p[a + 2] - o[2]) * (bx * cy - by * cx);
}

function volume({ verts, tris }, center) {
  let sum = 0;
  for (let h = 0; h < tris.length; h += 3) sum += sixVolume(verts, 3 * tris[h], 3 * tris[h + 1], 3 * tris[h + 2], center);
  return sum / 6;
}

function projectVolume(mesh, center, target, mask, diag, passes) {
  const { verts } = mesh;
  for (let pass = 0; pass < passes; pass++) {
    const err = target - volume(mesh, center);
    if (Math.abs(err) <= 1e-4 * Math.abs(target)) break;
    const sums = vertexAreaVectors(mesh, faceGeometry(mesh));
    let derivative = 0;
    for (let i = 0; i < mask.length; i++) {
      if (mask[i] === 0) continue;
      const a = 3 * i;
      derivative += mask[i] * Math.sqrt(squared(sums[a], sums[a + 1], sums[a + 2])) / 6;
    }
    if (derivative <= 1e-12) break;
    const step = clamp(0.75 * err / derivative, -0.025 * diag, 0.025 * diag);
    for (let i = 0; i < mask.length; i++) {
      if (mask[i] === 0) continue;
      const a = 3 * i, length = Math.sqrt(squared(sums[a], sums[a + 1], sums[a + 2]));
      if (length > 1e-15) for (let k = a; k < a + 3; k++) verts[k] += sums[k] / length * step * mask[i];
    }
  }
}

function displacements(mesh, L, mask, time, restore, result) {
  const axes = [];
  for (let k = 0; k < 3; k++) {
    const initial = Float64Array.from({ length: mask.length }, (_, i) => mesh.verts[3 * i + k]);
    const diffused = solve(L, initial, time, mask, 40);
    if (!diffused.converged) result.unconvergedSolves++;
    const d = diffused.x;
    for (let i = 0; i < d.length; i++) d[i] -= initial[i];
    axes.push(d);
  }
  for (const d of axes) {
    if (!d.every(Number.isFinite)) return null;
  }
  if (restore > 0) {
    for (const d of axes) {
      const pull = solve(L, d, 12 * time, mask, 35);
      if (!pull.converged) result.unconvergedSolves++;
      for (let i = 0; i < d.length; i++) if (Number.isFinite(pull.x[i])) d[i] -= restore * pull.x[i];
    }
  }
  const delta = new Float64Array(mesh.verts.length);
  for (let i = 0; i < mask.length; i++) {
    for (let k = 0; k < 3; k++) delta[3 * i + k] = mask[i] * axes[k][i];
  }
  return delta;
}

function limitSteps(delta, limit) {
  for (let a = 0; a < delta.length; a += 3) {
    const length = Math.sqrt(squared(delta[a], delta[a + 1], delta[a + 2]));
    if (length > limit) for (let k = a; k < a + 3; k++) delta[k] *= limit / length;
  }
}

function collapses({ tris }, candidate, protectedFaces, threshold) {
  const vector = [0, 0, 0];
  for (let f = 0; f < protectedFaces.length; f++) {
    if (!protectedFaces[f]) continue;
    const h = 3 * f;
    if (writeAreaVector(candidate, 3 * tris[h], 3 * tris[h + 1], 3 * tris[h + 2], vector, 0) <= threshold) return true;
  }
  return false;
}

export function fairPositions(mesh, { iters = 3, tau = 0.0025, restore = 0.35, creaseDeg = 60 } = {}) {
  mesh = makeMesh(mesh);
  checkCrease(creaseDeg);
  if (!Number.isInteger(iters) || iters < 1 || iters > 16) throw new RangeError('iters 须为 1 至 16 的整数');
  if (!Number.isFinite(tau) || tau <= 0 || tau > 0.2) throw new RangeError('tau 须在 (0, 0.2] 内');
  if (!Number.isFinite(restore) || restore < 0 || restore > 0.95) throw new RangeError('restore 须在 [0, 0.95] 内');
  const { verts, tris } = mesh, bounds = meshBounds(mesh), diag = Math.max(bounds.diag, 1e-6);
  const topo = edgeTable(mesh), faces = faceGeometry(mesh), panelDeg = Math.min(creaseDeg, 45);
  const panel = hygiene(mesh, topo, faces, panelDeg), volumeBefore = volume(mesh, bounds.center);
  const result = { verts: new Float64Array(verts), iterations: 0, aborted: null, unconvergedSolves: 0, pinnedCount: 0,
    panelRmsBefore: panel.panelRmsDeg, panelRmsAfter: panel.panelRmsDeg, volumeBefore, volumeAfter: volumeBefore,
    volumeRelDelta: 0, maxDisplacement: 0 };
  if (verts.length < 12 || tris.length < 12) return result;

  const crease = creaseDeg === panelDeg ? panel : hygiene(mesh, topo, faces, creaseDeg);
  const mask = Float64Array.from(crease.creaseVerts, (hard, i) => {
    const h = clamp((verts[3 * i + 1] - bounds.min[1]) / (0.06 * Math.max(bounds.size[1], 1e-6)), 0, 1);
    const weight = h * h * (3 - 2 * h);
    return hard || weight <= 1e-9 ? 0 : weight;
  });
  for (const { a, b, count } of topo.edges) if (count !== 2) mask[a] = mask[b] = 0;
  for (const m of mask) if (m === 0) result.pinnedCount++;
  const lengths = Float64Array.from(tris, (v, h) => distance(verts, 3 * v, verts, 3 * tris[nextHalf(h)])).sort();
  const maxStep = Math.min(0.025 * diag, 0.35 * Math.max(lengths[Math.floor(lengths.length / 2)], 1e-9));
  const time = tau * 0.25 * diag * diag, threshold = 1e-16 * diag * diag;
  const protectedFaces = Uint8Array.from(faces.twiceArea, (_, i) =>
    squared(faces.vectors[3 * i], faces.vectors[3 * i + 1], faces.vectors[3 * i + 2]) > threshold);
  const closed = Math.abs(volumeBefore) > 1e-12 && topo.edges.every(edge => edge.opposed) && meshStats(mesh).watertight;
  function project(start, candidate, passes) {
    if (!closed) return candidate;
    const trial = { verts: candidate.slice(), tris };
    projectVolume(trial, bounds.center, volumeBefore, mask, diag, passes);
    for (let a = 0; a < start.length; a += 3) {
      const length = distance(trial.verts, a, start, a);
      if (length <= maxStep) continue;
      const scale = maxStep / length;
      for (let k = a; k < a + 3; k++) trial.verts[k] = start[k] + (trial.verts[k] - start[k]) * scale;
    }
    // 整步回正压塌面时把修正量减半再试两次；候选与整步都在限步之内，中间的点也在。
    for (let scale = 1; scale >= 0.25; scale /= 2) {
      const verts = scale === 1 ? trial.verts : candidate.map((x, i) => x + scale * (trial.verts[i] - x));
      if (!collapses(trial, verts, protectedFaces, threshold)) return verts;
    }
    return candidate;
  }
  const current = { verts: result.verts, tris };
  for (let round = 0; round < iters; round++) {
    const L = laplacian(current, topo, round ? faceGeometry(current) : faces);
    const d = displacements(current, L, mask, time, restore, result);
    if (!d) { result.aborted = 'nonFinite'; break; }
    limitSteps(d, maxStep);
    let candidate = current.verts.map((x, i) => d[i] === 0 ? x : x + d[i]);
    if (collapses(current, candidate, protectedFaces, threshold)) {
      candidate = current.verts.map((x, i) => d[i] === 0 ? x : x + 0.25 * d[i]);
      if (collapses(current, candidate, protectedFaces, threshold)) { result.aborted = 'collapse'; break; }
    }
    current.verts = project(current.verts, candidate, 6);
    result.iterations++;
  }
  current.verts = project(current.verts, current.verts, 8);
  result.verts = current.verts;
  result.volumeAfter = volume(current, bounds.center);
  if (Math.abs(volumeBefore) > 1e-12) result.volumeRelDelta = Math.abs(result.volumeAfter - volumeBefore) / Math.abs(volumeBefore);
  result.panelRmsAfter = hygiene(current, topo, faceGeometry(current), panelDeg).panelRmsDeg;
  for (let a = 0; a < verts.length; a += 3) result.maxDisplacement = Math.max(result.maxDisplacement, distance(verts, a, current.verts, a));
  return result;
}

function disjointSets(n) {
  const parent = Uint32Array.from({ length: n }, (_, i) => i);
  function root(i) {
    while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; }
    return i;
  }
  function join(a, b) {
    a = root(a); b = root(b);
    parent[Math.max(a, b)] = Math.min(a, b);
  }
  return { root, join };
}

function componentsOf({ verts, tris, triPart }, { edges }, { twiceArea }, center) {
  const vertices = disjointSets(verts.length / 3);
  for (let h = 0; h < tris.length; h += 3) {
    vertices.join(tris[h], tris[h + 1]);
    vertices.join(tris[h], tris[h + 2]);
  }
  const pieces = [], labels = new Uint32Array(twiceArea.length), byRoot = new Map();
  let totalArea = 0;
  for (let f = 0; f < labels.length; f++) {
    const h = 3 * f, r = vertices.root(tris[h]);
    if (!byRoot.has(r)) {
      byRoot.set(r, pieces.length);
      pieces.push({ faces: [], parts: new Set(), area: 0, sixVol: 0, closed: true, share: 0 });
    }
    const id = byRoot.get(r), piece = pieces[id];
    labels[f] = id;
    piece.faces.push(f);
    if (triPart) piece.parts.add(triPart[f]);
    piece.area += twiceArea[f] / 2;
    totalArea += twiceArea[f] / 2;
    piece.sixVol += sixVolume(verts, 3 * tris[h], 3 * tris[h + 1], 3 * tris[h + 2], center);
  }
  for (const { opposed, first } of edges) if (!opposed) pieces[labels[first]].closed = false;
  let closedVolume = 0, totalShare = 0;
  for (const p of pieces) {
    p.volume = p.closed ? Math.abs(p.sixVol / 6) : 0;
    if (p.volume > 1e-15) closedVolume += p.volume;
  }
  for (const p of pieces) {
    p.share = p.volume > 1e-15 ? p.volume / closedVolume : totalArea > 0 ? p.area / totalArea : 0;
    totalShare += p.share;
  }
  // 全部面均无面积时，各件没有可区分的权重，均分以保持占比之和为一。
  for (const p of pieces) p.share = totalShare > 0 ? p.share / totalShare : 1 / pieces.length;
  return { pieces, labels };
}

function pieceSurface({ verts, tris }, faces) {
  const localIds = new Map(), localVerts = [], localTris = new Uint32Array(3 * faces.length);
  let write = 0;
  for (const f of faces) {
    for (let h = 3 * f; h < 3 * f + 3; h++) {
      const id = tris[h];
      if (!localIds.has(id)) {
        localIds.set(id, localIds.size);
        localVerts.push(verts[3 * id], verts[3 * id + 1], verts[3 * id + 2]);
      }
      localTris[write++] = localIds.get(id);
    }
  }
  const mesh = { verts: Float64Array.from(localVerts), tris: localTris };
  return { mesh, bounds: meshBounds(mesh), bvh: null };
}

function boxGap(a, b) {
  let sum = 0;
  for (let k = 0; k < 3; k++) {
    const d = Math.max(0, a.min[k] - b.max[k], b.min[k] - a.max[k]);
    sum += d * d;
  }
  return Math.sqrt(sum);
}

function vertexGap(source, target, limit, firstHit) {
  const p = [0, 0, 0], verts = source.mesh.verts, { min, max } = target.bounds;
  let best = Infinity;
  for (let a = 0; a < verts.length; a += 3) {
    let boxSq = 0;
    for (let k = 0; k < 3; k++) {
      p[k] = verts[a + k];
      const outside = Math.max(min[k] - p[k], p[k] - max[k], 0);
      boxSq += outside * outside;
    }
    const lowerBound = Math.sqrt(boxSq);
    if (lowerBound > limit || (!firstHit && lowerBound === limit)) continue;
    target.bvh ??= buildBvh(target.mesh);
    const hit = closestPoint(target.bvh, p, { maxDist: limit });
    if (hit) {
      if (firstHit) return hit.dist;
      limit = best = hit.dist;
    }
  }
  return best;
}

function gapToIsland(surface, members) {
  function bothWays(other, limit) {
    const forward = Math.min(limit, vertexGap(surface, other, limit, false));
    return Math.min(forward, vertexGap(other, surface, forward, false));
  }
  if (members.length === 1) return bothWays(members[0], Infinity);
  const order = members.map(other => ({ other, lower: boxGap(surface.bounds, other.bounds) }));
  order.sort((a, b) => a.lower - b.lower);
  let gap = Infinity;
  for (const { other, lower } of order) {
    if (lower >= gap) break;
    gap = bothWays(other, gap);
  }
  return gap;
}

function classifyIslands(mesh, pieces, islands, tol, macroShareThresh, report) {
  if (pieces.length === 1) { report.contactIslands = 1; return; }
  const surfaces = pieces.map(p => pieceSurface(mesh, p.faces));
  const order = pieces.map((_, i) => i).sort((a, b) => surfaces[a].bounds.min[0] - surfaces[b].bounds.min[0] || a - b);
  for (let i = 0; i < order.length; i++) {
    const a = order[i], left = surfaces[a], box = left.bounds;
    for (let j = i + 1; j < order.length; j++) {
      const b = order[j], right = surfaces[b], other = right.bounds;
      if (other.min[0] - tol > box.max[0] + tol) break;
      if (other.min[1] - tol > box.max[1] + tol || box.min[1] - tol > other.max[1] + tol ||
          other.min[2] - tol > box.max[2] + tol || box.min[2] - tol > other.max[2] + tol) continue;
      if (islands.root(a) === islands.root(b)) continue;
      if (vertexGap(left, right, tol, true) <= tol || vertexGap(right, left, tol, true) <= tol) islands.join(a, b);
    }
  }
  const shares = new Float64Array(pieces.length);
  for (let i = 0; i < pieces.length; i++) shares[islands.root(i)] += pieces[i].share;
  let main = 0;
  for (let i = 0; i < pieces.length; i++) {
    if (islands.root(i) !== i) continue;
    report.contactIslands++;
    if (shares[i] > shares[main]) main = i;
  }
  const members = surfaces.filter((_, i) => islands.root(i) === main);
  let minGap = Infinity;
  for (let comp = 0; comp < pieces.length; comp++) {
    if (islands.root(comp) === main) continue;
    const piece = pieces[comp], macro = piece.share > macroShareThresh;
    const gap = gapToIsland(surfaces[comp], members);
    report.floating.push({ comp, parts: [...piece.parts].sort((a, b) => a - b), share: piece.share, macro, gap });
    if (macro) report.macroDisconnectedCount++;
    else report.microFloatingCount++;
    report.floatingShare += piece.share;
    minGap = Math.min(minGap, gap);
  }
  report.floatingShare = Math.min(1, report.floatingShare);
  report.minFloatingGap = report.floating.length ? minGap : 0;
}

function symmetry({ verts, tris }, { twiceArea }, bvh, center, diag, samples, seed) {
  const cdf = new Float64Array(twiceArea.length);
  let total = 0, areaSum = 0, xSum = 0, zSum = 0;
  for (let f = 0; f < cdf.length; f++) {
    const area = twiceArea[f] / 2;
    total += area;
    cdf[f] = total;
    if (area <= 1e-18) continue;
    const a = 3 * tris[3 * f], b = 3 * tris[3 * f + 1], c = 3 * tris[3 * f + 2];
    xSum += area * ((verts[a] - center[0]) + (verts[b] - center[0]) + (verts[c] - center[0])) / 3;
    zSum += area * ((verts[a + 2] - center[2]) + (verts[b + 2] - center[2]) + (verts[c + 2] - center[2])) / 3;
    areaSum += area;
  }
  if (total <= 1e-16) return { symErrX: 0, symErrZ: 0, symErr: 0 };
  const cx = center[0] + (areaSum > 1e-15 ? xSum / areaSum : 0);
  const cz = center[2] + (areaSum > 1e-15 ? zSum / areaSum : 0);
  const rnd = mulberry(seed), p = [0, 0, 0];
  let dx = 0, dz = 0;
  for (let s = 0; s < samples; s++) {
    const target = rnd() * total;
    let lo = 0, hi = cdf.length - 1;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (cdf[mid] >= target) hi = mid;
      else lo = mid + 1;
    }
    let u = rnd(), v = rnd();
    if (u + v > 1) { u = 1 - u; v = 1 - v; }
    const a = 3 * tris[3 * lo], b = 3 * tris[3 * lo + 1], c = 3 * tris[3 * lo + 2];
    for (let k = 0; k < 3; k++) p[k] = (1 - u - v) * verts[a + k] + u * verts[b + k] + v * verts[c + k];
    dx += closestPoint(bvh, [2 * cx - p[0], p[1], p[2]]).dist;
    dz += closestPoint(bvh, [p[0], p[1], 2 * cz - p[2]]).dist;
  }
  const symErrX = dx / (samples * diag), symErrZ = dz / (samples * diag);
  return { symErrX, symErrZ, symErr: Math.min(symErrX, symErrZ) };
}

function sameValues(a, b) {
  return a === b || (a.length === b?.length && a.every((value, i) => value === b[i]));
}

export function auditGeometry(mesh, { bvh, gapTolRatio = 0.004, macroShareThresh = 0.005, creaseDeg = 45,
  symSamples = 512, maxPairs = 250000, seed = 1 } = {}) {
  mesh = makeMesh(mesh);
  checkCrease(creaseDeg);
  if (!Number.isFinite(gapTolRatio) || gapTolRatio < 0 || gapTolRatio > 0.1) throw new RangeError('gapTolRatio 须在 [0, 0.1] 内');
  if (!Number.isFinite(macroShareThresh) || macroShareThresh < 0 || macroShareThresh >= 1) throw new RangeError('macroShareThresh 须在 [0, 1) 内');
  if (!Number.isInteger(symSamples) || symSamples < 32 || symSamples > 2048) throw new RangeError('symSamples 须为 32 至 2048 的整数');
  if (!Number.isSafeInteger(maxPairs) || maxPairs <= 0) throw new RangeError('maxPairs 须为正安全整数');
  if (!Number.isInteger(seed)) throw new RangeError('seed 须为整数');
  if (bvh !== undefined && (!sameValues(mesh.verts, bvh?.mesh?.verts) || !sameValues(mesh.tris, bvh?.mesh?.tris))) {
    throw new RangeError('bvh 不是由这个网格建的');
  }
  const report = { components: 0, contactIslands: 0, macroDisconnectedCount: 0, microFloatingCount: 0,
    floatingShare: 0, minFloatingGap: 0, floating: [], withinIntersections: 0, crossIntersections: 0, intersectingFaces: 0,
    intersectionsTruncated: false, sharpEdgeFrac: 0, panelRmsDeg: 0, symErrX: 0, symErrZ: 0, symErr: 0 };
  if (!mesh.tris.length) return report;
  bvh ??= buildBvh(mesh);
  const bounds = meshBounds(mesh), diag = Math.max(bounds.diag, 1e-6);
  const topo = edgeTable(mesh), faces = faceGeometry(mesh);
  const { pieces, labels } = componentsOf(mesh, topo, faces, bounds.center);
  const islands = disjointSets(pieces.length);
  report.components = pieces.length;
  const { pairs, flags, truncated } = selfIntersectingTris(bvh, { maxPairs });
  for (let k = 0; k < pairs.length; k += 2) {
    const a = labels[pairs[k]], b = labels[pairs[k + 1]];
    if (a === b) report.withinIntersections++;
    else { report.crossIntersections++; islands.join(a, b); }
  }
  for (const flag of flags) report.intersectingFaces += flag;
  report.intersectionsTruncated = truncated;
  classifyIslands(mesh, pieces, islands, Math.max(1e-6, gapTolRatio * diag), macroShareThresh, report);
  const panel = hygiene(mesh, topo, faces, creaseDeg);
  report.sharpEdgeFrac = panel.sharpEdgeFrac;
  report.panelRmsDeg = panel.panelRmsDeg;
  return Object.assign(report, symmetry(mesh, faces, bvh, bounds.center, diag, symSamples, seed));
}
