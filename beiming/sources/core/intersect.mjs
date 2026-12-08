// 核心帧源的穿插查询（帧源接口契约的 intersect）：照 Blender 帧源 query.py 的 penetration 在双精度里算，结果的写法也同它。
// 一对实体的穿插深度：一方表面上的采样点（顶点、三角形重心、与对方表面交线上的点）落在另一方闭合网格的严格内部时，到对方表面的最远距离；
// 两方都闭合时共有包围盒的中心也算一个采样点（重合的实体表面采样全落在边界上）。不超过 tol 的不报。
// 网格不闭合（有边不正好被两个三角形共用）就不从它判内部。内部按三条固定方向射线的奇偶性投票（多数算数），法线朝向、镜像变换都不影响。
import { Buffer } from 'node:buffer';

/** 结果最多留几项，排法同 measure.js 的 answerQuery：value 大的在前，一样大的按 a、b 的码点序 */
export const QUERY_MAX = 50;
// 表面上的数值噪声算贴着，不算穿插（同 query.py）
const SURFACE_EPS = 1e-8;

const dot = (u, v) => u[0] * v[0] + u[1] * v[1] + u[2] * v[2];
const sub = (u, v) => [u[0] - v[0], u[1] - v[1], u[2] - v[2]];
const lerp = (u, v, t) => [u[0] + (v[0] - u[0]) * t, u[1] + (v[1] - u[1]) * t, u[2] + (v[2] - u[2]) * t];
const cross = (u, v) => [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
const dist2 = (a, b) => { const d = sub(a, b); return dot(d, d); };
const normal = ([a, b, c]) => cross(sub(b, a), sub(c, a));
const centroid = (ps) => [0, 1, 2].map((i) => ps.reduce((s, p) => s + p[i], 0) / ps.length);
const edges = ([a, b, c]) => [[a, b], [b, c], [c, a]];

function bounds(points) {
  const b = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
  for (const p of points) for (let i = 0; i < 3; i++) { b[i] = Math.min(b[i], p[i]); b[i + 3] = Math.max(b[i + 3], p[i]); }
  return b;
}
const union = (boxes) => bounds(boxes.flatMap((b) => [b.slice(0, 3), b.slice(3)]));
/** 两个包围盒之间距离的平方，相交或贴着是 0 */
const boxDist2 = (a, b) => [0, 1, 2].reduce((s, i) => s + Math.max(0, a[i] - b[i + 3], b[i] - a[i + 3]) ** 2, 0);
const pointBox2 = (p, b) => [0, 1, 2].reduce((s, i) => s + Math.max(0, b[i] - p[i], p[i] - b[i + 3]) ** 2, 0);

// 点落在三角形里（含边）：点积按 |n|² 缩放，共享边上留舍入大小的余量
const inFace = (p, tri, n) => edges(tri).every(([a, b]) => dot(cross(sub(b, a), sub(p, a)), n) >= -1e-14 * dot(n, n));

/** 不与三角形共面的线段穿过三角形（含边）时的参数 t ∈ [0, 1]，否则 null */
function segmentFace(a, b, tri, n) {
  const d = sub(b, a), denom = dot(n, d);
  if (denom === 0) return null;
  const t = dot(n, sub(tri[0], a)) / denom;
  return t >= 0 && t <= 1 && inFace(lerp(a, b, t), tri, n) ? t : null;
}

function projectSegment(p, a, b) {
  const d = sub(b, a), l2 = dot(d, d);
  return lerp(a, b, l2 ? Math.min(1, Math.max(0, dot(sub(p, a), d) / l2)) : 0);
}

/** 三角形上离 p 最近的点 */
function projectTriangle(p, tri) {
  const n = normal(tri), n2 = dot(n, n);
  if (n2) {
    const t = dot(sub(p, tri[0]), n) / n2, q = sub(p, n.map((v) => t * v));
    if (inFace(q, tri, n)) return q;
  }
  let best = null, d = Infinity;
  for (const [a, b] of edges(tri)) { const q = projectSegment(p, a, b), e = dist2(p, q); if (e < d) { d = e; best = q; } }
  return best;
}

/** 射线（起点 o、单位方向 d）打三角形的参数 t（含边），打不到 null（Möller–Trumbore） */
function rayTriangle(o, d, [a, b, c]) {
  const e1 = sub(b, a), e2 = sub(c, a), p = cross(d, e2), det = dot(e1, p);
  if (det === 0) return null;
  const s = sub(o, a), u = dot(s, p) / det;
  if (u < 0 || u > 1) return null;
  const q = cross(s, e1), v = dot(d, q) / det;
  if (v < 0 || u + v > 1) return null;
  return dot(e2, q) / det;
}

function rayHitsBox(o, d, b) {
  let lo = 0, hi = Infinity;
  for (let i = 0; i < 3; i++) {
    if (d[i] === 0) { if (o[i] < b[i] || o[i] > b[i + 3]) return false; continue; }
    const t0 = (b[i] - o[i]) / d[i], t1 = (b[i + 3] - o[i]) / d[i];
    lo = Math.max(lo, Math.min(t0, t1)); hi = Math.min(hi, Math.max(t0, t1));
    if (lo > hi) return false;
  }
  return true;
}

/**
 * 一个网格实例：points 是世界坐标的顶点，faces 是焊过的三角形下标（见 source.mjs 的拓扑），closed 是拓扑上闭不闭合。
 * 三角形的层次包围盒头一次用时才建。
 */
export function meshOf(points, faces, closed) {
  const tris = faces.map((f) => f.map((i) => points[i]));
  const box = bounds(faces.flatMap((f) => f.map((i) => points[i])));
  return { points, faces, tris, closed, box, size: Math.max(box[3] - box[0], box[4] - box[1], box[5] - box[2]), node: null, boxes: null };
}

function tree(m) {
  if (m.node) return m.node;
  m.boxes = m.tris.map(bounds);
  const build = (ids) => {
    const box = union(ids.map((i) => m.boxes[i]));
    if (ids.length <= 4) return { box, ids };
    const ext = [0, 1, 2].map((i) => box[i + 3] - box[i]), ax = ext.indexOf(Math.max(...ext));
    ids.sort((i, j) => (m.boxes[i][ax] + m.boxes[i][ax + 3]) - (m.boxes[j][ax] + m.boxes[j][ax + 3]));
    const h = ids.length >> 1;
    return { box, l: build(ids.slice(0, h)), r: build(ids.slice(h)) };
  };
  m.node = build(m.tris.map((_, i) => i));
  return m.node;
}

/** 网格表面上离 p 最近的点 */
function nearest(m, p) {
  let best = Infinity, at = m.tris[0][0];
  const visit = (n) => {
    if (pointBox2(p, n.box) >= best) return;
    if (n.ids) {
      for (const i of n.ids) { const q = projectTriangle(p, m.tris[i]), d = dist2(p, q); if (d < best) { best = d; at = q; } }
      return;
    }
    const [x, y] = pointBox2(p, n.l.box) <= pointBox2(p, n.r.box) ? [n.l, n.r] : [n.r, n.l];
    visit(x); visit(y);
  };
  visit(tree(m));
  return at;
}

const DIRECTIONS = [[1, 0.431, 0.217], [0.183, 1, 0.727], [0.653, 0.159, 1]].map((v) => v.map((x) => x / Math.hypot(...v)));

/** p 在闭合网格里面：三条射线各数穿过几次表面（离上一次不到 eps 的不重数，同 query.py 逐次挪 eps 再打），奇数的过半就算 */
function inside(m, p) {
  const eps = m.size * 2 ** -22;
  let votes = 0;
  for (const d of DIRECTIONS) {
    const ts = [];
    const visit = (n) => {
      if (!rayHitsBox(p, d, n.box)) return;
      if (n.ids) { for (const i of n.ids) { const t = rayTriangle(p, d, m.tris[i]); if (t !== null && t >= 0) ts.push(t); } return; }
      visit(n.l); visit(n.r);
    };
    visit(tree(m));
    ts.sort((x, y) => x - y);
    let odd = false, next = 0;
    for (const t of ts) if (t >= next) { odd = !odd; next = t + eps; }
    votes += odd ? 1 : 0;
  }
  return votes >= 2;
}

/** 两个网格包围盒相交的三角形对（交线采样只从真穿过对方三角形的边上取，多给的对不影响结果） */
function overlaps(a, b) {
  const out = [];
  const visit = (x, y) => {
    if (boxDist2(x.box, y.box) > 0) return;
    if (x.ids && y.ids) {
      for (const i of x.ids) for (const j of y.ids) if (boxDist2(a.boxes[i], b.boxes[j]) === 0) out.push([i, j]);
      return;
    }
    // 先拆不是叶子的一边；两边都不是叶子时拆大的那边
    const extent = (b) => Math.max(b[3] - b[0], b[4] - b[1], b[5] - b[2]);
    if (x.ids || (!y.ids && extent(y.box) > extent(x.box))) { visit(x, y.l); visit(x, y.r); } else { visit(x.l, y); visit(x.r, y); }
  };
  visit(tree(a), tree(b));
  return out;
}

/** 交线采样：被对方表面切开的边，切开后每一段的中点；每个被穿过的三角形上全部穿点的重心 */
function intersectionSamples(src, tgt, hits) {
  const cuts = new Map(), faceHits = new Map(), out = [];
  const hit = (i, p) => (faceHits.get(i) ?? faceHits.set(i, new Map()).get(i)).set(p.join(), p);
  for (const [i, j] of hits) {
    const s = src.tris[i], t = tgt.tris[j], ns = normal(s), nt = normal(t);
    for (const [x, y] of edges(src.faces[i])) {
      const [lo, hi] = x < y ? [x, y] : [y, x], p = src.points[lo], q = src.points[hi];
      const u = segmentFace(p, q, t, nt);
      if (u === null) continue;
      const key = `${lo},${hi}`;
      (cuts.get(key) ?? cuts.set(key, { lo, hi, ts: new Set() }).get(key)).ts.add(u);
      hit(i, lerp(p, q, u));
    }
    for (const [p, q] of edges(t)) { const u = segmentFace(p, q, s, ns); if (u !== null) hit(i, lerp(p, q, u)); }
  }
  for (const { lo, hi, ts } of cuts.values()) {
    const ends = [...new Set([0, 1, ...ts])].sort((x, y) => x - y);
    for (let k = 0; k + 1 < ends.length; k++) out.push(lerp(src.points[lo], src.points[hi], (ends[k] + ends[k + 1]) / 2));
  }
  for (const ps of faceHits.values()) out.push(centroid([...ps.values()]));
  return out;
}

/** 一对网格的穿插：超过 threshold 的最大采样深度与那一点 [depth, at]，没有 null */
export function penetration(a, b, threshold) {
  const shared = [0, 1, 2].map((i) => Math.max(a.box[i], b.box[i])).concat([0, 1, 2].map((i) => Math.min(a.box[i + 3], b.box[i + 3])));
  if ([0, 1, 2].some((i) => shared[i] > shared[i + 3])) return null;
  let depth = Math.max(threshold, SURFACE_EPS), at = null;
  tree(a); tree(b);
  const hits = overlaps(a, b);
  for (const [src, tgt, ov] of [[a, b, hits], [b, a, hits.map(([i, j]) => [j, i])]]) {
    if (!tgt.closed) continue;
    const samples = new Map();
    for (const t of src.tris) for (const p of [...t, centroid(t)]) samples.set(p.join(), p);
    for (const p of intersectionSamples(src, tgt, ov)) samples.set(p.join(), p);
    for (const p of samples.values()) {
      if ([0, 1, 2].some((i) => p[i] <= tgt.box[i] || p[i] >= tgt.box[i + 3])) continue;
      const d = Math.sqrt(dist2(p, nearest(tgt, p)));
      if (d > depth && inside(tgt, p)) { depth = d; at = p; }
    }
  }
  if (a.closed && b.closed && [0, 1, 2].every((i) => shared[i] < shared[i + 3])) {
    const c = lerp(shared.slice(0, 3), shared.slice(3), 0.5);
    const d = Math.min(...[a, b].map((m) => Math.sqrt(dist2(c, nearest(m, c)))));
    if (d > depth && inside(a, c) && inside(b, c)) { depth = d; at = c; }
  }
  return at ? [depth, at] : null;
}

const utf8 = (s) => Buffer.from(s ?? '', 'utf8');
const byBytes = (x, y) => Buffer.compare(utf8(x), utf8(y));

/** 要查的实体对：照 of、against 的方向，每个无序对只出一次（同 query.py 的 candidate_pairs） */
function pairsOf(of, against) {
  if (!against) return of.flatMap((a, i) => of.slice(i + 1).map((b) => [a, b]));
  const order = new Map(of.map((n, i) => [n, i])), right = new Set(against), out = [];
  for (const a of of) for (const b of against) if (a !== b && (!right.has(a) || (order.get(b) ?? order.get(a)) >= order.get(a))) out.push([a, b]);
  return out;
}

/**
 * 穿插查询的结果（QueryResult）：meshes 是 { 实体名: [网格实例] }（这一帧不画的实体没有这一项），of、against 是 planQuery 配好的实体名，tol 米。
 * 每对实体只报最深的一处：{ a, value: 深度（米）, unit: 'm', at: [x, y, z], b }。
 */
export function intersectQuery(meshes, of, against, tol) {
  const items = [];
  for (const [a, b] of pairsOf(of, against)) {
    const ma = meshes[a], mb = meshes[b];
    if (!ma?.length || !mb?.length || boxDist2(union(ma.map((m) => m.box)), union(mb.map((m) => m.box))) > 0) continue;
    let best = tol, at = null;
    for (const x of ma) for (const y of mb) {
      if (x === y || boxDist2(x.box, y.box) > 0) continue;
      const hit = penetration(x, y, best);
      if (hit) [best, at] = hit;
    }
    if (!at) continue;
    if (![best, ...at].every(Number.isFinite)) throw new Error(`intersect 查询里 ${a} 的坐标不是有限的数`);
    items.push({ a, value: best + 0, unit: 'm', at: at.map((v) => v + 0), b });
  }
  items.sort((x, y) => y.value - x.value || byBytes(x.a, y.a) || byBytes(x.b, y.b));
  const cut = items.length - QUERY_MAX;
  return { kind: 'intersect', items: items.slice(0, QUERY_MAX), ...(cut > 0 ? { truncated: cut } : {}) };
}
