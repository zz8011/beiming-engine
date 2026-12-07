// 北冥引擎 · 按面标签局部重划三角网格，锁住保护区和开口，保留逐点与逐面属性。
//   localRemesh(mesh, region, {iters = 3, targetEdge = null, smooth = 0.35}?) →
//   {mesh, vertMap, kTris, bandTris, editedBefore, editedAfter, seamEdges, icPct, targetEdge,
//    minQualityBefore, minQualityAfter, selfIntersections, rolledBack}。region 的 0/1/2 分别为保护、过渡、重做。
//   返回独立 RawMesh 和原顶点到输出的映射（删除为 −1）。自检失败时返回整块原几何与退回原因。
//   保护面排在输出最前、次序不变，顶点按映射重新编号，坐标与属性逐位不变。
//   分界折线的点集不变，输入拐点固定，直段点只沿硬边滑动；
//   折角小于百万分之一弧度的点按直段算，滑动后离原折线的偏差不超过段长的百万分之一。
//   局部质量下限取原邻域最小质量与 Q=0.2 的较小值；整块低于 min(输入最小质量, 0.05) 时退回。
//   质量优先于边长：对顶点动不了的窄带，拆开会更差的长边不拆，可以停在目标边长以上。
//   缠住的编辑面先解缠再重划，每轮只让其中的自由顶点作三维光顺，朝向检查只对缠住的面放开，整步被拒时改用小步。
//   同向共享的绕向冲突边及其两端固定；只共用一个顶点的几片扇面，那个顶点固定。
//   自交计数只检测不共顶点的面相穿，相邻两面之间的对折不可见，无法据此解缠；
//   交线短于输入包围盒对角线百万分之一的相穿不计，这个下限在一次调用里不变。重划中途新出现的相穿不逐轮标记，
//   由最后的整块自检把关：自交数多于输入，或有保护面新被穿入，就退回。
//   同一份输入的结果逐位确定；同一形状换一套顶点编号，等长边的处理次序会变，结果可以不同。
//   crossField(mesh, {creaseDeg = 30, iters = 8}?) → {dirs, locked, meanDevDeg}。按折痕角与平滑轮数求逐面四向场，
//   返回面内单位方向、逐面标记（0 自由、1 硬边锁定、2 退化）和非硬边两侧的平均十字夹角（度）。
//   quadRetopo(mesh, {creaseDeg = 30, minCornerDeg = 25, maxCornerDeg = 155, alignPasses = 3, allQuads = false}?)
//   → {mesh, quads, triQuad, nQuads, residualTris, quadTriRatio, angOutPct, meanAngleDevDeg}。按折痕与内角门槛
//   对齐并配对相邻三角形，可选全四边细分。前两个三角形组成首个四边形，依次类推，剩余三角形在末尾。
import { makeMesh, buildAdjacency, buildBvh, closestPoint, selfIntersectingTris, countSelfIntersections } from './bvh.js';

const ascending = (a, b) => a - b;
const byId = (a, b) => a.id - b.id;
const byEdge = (a, b) => a.a - b.a || a.b - b.b;
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const length = a => Math.hypot(a[0], a[1], a[2]);
const mid = (a, b) => a.map((v, k) => (v + b[k]) / 2);
const distance = (a, b) => length(sub(a, b));
const unit = a => { const n = length(a); return n ? a.map(x => x / n) : a; };
const Q = 0.2;

function areaVector(a, b, c) {
  const [x, y, z] = sub(b, a), [i, j, k] = sub(c, a);
  return [y * k - z * j, z * i - x * k, x * j - y * i];
}

function measure(a, b, c) {
  const normal = areaVector(a, b, c), area = length(normal);
  const ab = sub(b, a), bc = sub(c, b), ca = sub(a, c), sum = dot(ab, ab) + dot(bc, bc) + dot(ca, ca);
  return { normal, area, q: sum ? 2 * Math.sqrt(3) * area / sum : 0 };
}

function localFloor(faces) {
  return faces.reduce((q, f) => Math.min(q, f.shape.q), Q);
}

function triple(array, i) {
  return [array[3 * i], array[3 * i + 1], array[3 * i + 2]];
}

function corner(ids, a, b) {
  return ids.findIndex((v, i) => v === a && ids[(i + 1) % 3] === b);
}

function regularEdge({ a, b, faces }) {
  if (faces.length !== 2 || a === b) return false;
  // 与邻接统计一样，重复经过一条边的退化面按第一次经过的方向计。
  const start = ({ ids }) => ids.find((v, i) => {
    const w = ids[(i + 1) % 3];
    return (v === a && w === b) || (v === b && w === a);
  });
  return start(faces[0]) !== start(faces[1]);
}

function validate(region, n, iters, targetEdge, smooth) {
  if ((!Array.isArray(region) && !(region instanceof Uint8Array)) || region.length !== n) {
    throw new RangeError('region 必须是每面一个整数标签的数组');
  }
  for (const label of region) if (label !== 0 && label !== 1 && label !== 2) throw new RangeError('区域标签越界');
  if (!Number.isInteger(iters) || iters < 1 || iters > 10) throw new RangeError('iters 必须是 1 至 10 的整数');
  if (!Number.isFinite(smooth) || smooth < 0 || smooth > 0.85) throw new RangeError('smooth 超出范围');
  if (targetEdge !== null && (!Number.isFinite(targetEdge) || targetEdge <= 0)) throw new RangeError('targetEdge 必须为正有限数');
}

function partition(mesh, region, adjacency) {
  const labels = Uint8Array.from(region), { tris } = mesh, { triNbr } = adjacency;
  const locked = new Uint8Array(mesh.verts.length / 3), seams = [];
  if (adjacency.nonManifoldEdges || adjacency.windingConflicts) {
    const fans = new Map(), queue = [];
    const key = (a, b) => Math.min(a, b) + '/' + Math.max(a, b);
    for (let t = 0; t < labels.length; t++) {
      if (!labels[t]) queue.push(t);
      for (let i = 0; i < 3; i++) {
        if (triNbr[3 * t + i] !== -2) continue;
        const edge = key(tris[3 * t + i], tris[3 * t + (i + 1) % 3]);
        if (!fans.has(edge)) fans.set(edge, []);
        fans.get(edge).push(t);
      }
    }
    function protect(t) {
      if (labels[t]) { labels[t] = 0; queue.push(t); }
    }
    // 新降级的面也检查三边；一条非流形边只展开一次。
    for (let j = 0; j < queue.length; j++) {
      const t = queue[j], ids = triple(tris, t);
      for (let i = 0; i < 3; i++) {
        const a = ids[i], b = ids[(i + 1) % 3], other = triNbr[3 * t + i];
        if (other === -2) {
          const edge = key(a, b);
          for (const f of fans.get(edge) ?? []) protect(f);
          fans.delete(edge);
        } else if (other >= 0 && labels[other]) {
          const next = triple(tris, other);
          // 退化面可能正反两次经过同一条边。
          if (a === b || (corner(next, b, a) < 0 && !(corner(ids, b, a) >= 0 && corner(next, a, b) >= 0))) protect(other);
        }
      }
    }
  }
  let kTris = 0;
  for (let t = 0; t < labels.length; t++) {
    if (labels[t]) continue;
    const ids = triple(tris, t), firstSeam = seams.length;
    for (let i = 0; i < 3; i++) {
      const a = ids[i], b = ids[(i + 1) % 3], other = triNbr[3 * t + i];
      locked[a] = 1;
      if (other >= 0 && labels[other] && corner(triple(tris, other), b, a) >= 0) {
        // 一个退化面可能往返于同一条边，交界按无向边只计一次。
        if (!seams.slice(firstSeam).some(s => (s.a === a && s.b === b) || (s.a === b && s.b === a))) {
          seams.push({ a, b, f: kTris, i });
        }
      }
    }
    kTris++;
  }
  for (let t = 0; t < labels.length; t++) {
    if (labels[t] === 2 && triple(tris, t).some(v => locked[v])) labels[t] = 1;
  }
  return { labels, locked, seams, kTris };
}

// 只把编辑区及其一圈保护面放入可变邻接表，保护顶点的完整度数仍可直接查询。
class Patch {
  constructor(mesh, labels, locked) {
    this.mesh = mesh;
    this.kVertex = locked;
    this.locked = locked.slice();
    this.points = Array.from({ length: locked.length }, (_, i) => triple(mesh.verts, i));
    this.rings = [];
    this.creases = [];
    this.stars = [];
    this.faces = new Array(labels.length);
    this.untangle = new Set();
    this.edited = 0;
    this.uvs = mesh.uvs && Array.from(mesh.uvs);
    this.colors = mesh.colors && Array.from(mesh.colors);
    const touched = new Uint8Array(locked.length);
    for (let t = 0; t < labels.length; t++) {
      if (labels[t]) for (const v of triple(mesh.tris, t)) touched[v] = 1;
    }
    for (let t = 0; t < labels.length; t++) {
      const ids = triple(mesh.tris, t);
      if (!labels[t] && !ids.some(v => touched[v])) continue;
      this.attach({ id: t, src: t, label: labels[t] }, ids);
      if (labels[t]) this.edited++;
    }
    // 拓扑编辑会临时拆下再挂回邻面，输入硬边的身份须独立于可变邻接表。
    for (const e of this.edges()) if (e.regular && this.hard(e)) this.addCrease(e.a, e.b);
    for (let v = 0; v < this.rings.length; v++) {
      if (!this.rings[v]) continue;
      const ridge = this.feature(v);
      if (!ridge || !this.singleFan(v)) { this.locked[v] = 1; continue; }
      if (ridge.length === 2) {
        const p = this.points[v], a = this.points[ridge[0]], b = this.points[ridge[1]];
        const u = sub(a, p), w = sub(b, p);
        if (dot(u, w) >= 0 || length(areaVector(p, a, b)) > 1e-6 * length(u) * length(w)) this.locked[v] = 1;
      }
    }
  }

  // 只共用一个顶点的几片扇面逐边看都正常，并边却会把它们一起拖走。
  singleFan(v) {
    const [first] = this.stars[v], seen = new Set([first]), queue = [first];
    for (const f of queue) {
      for (const w of f.ids) {
        if (w !== v) for (const g of this.rings[v].get(w).faces) if (!seen.has(g)) { seen.add(g); queue.push(g); }
      }
    }
    return seen.size === this.stars[v].size;
  }

  addCrease(a, b) {
    (this.creases[a] ??= new Set()).add(b);
    (this.creases[b] ??= new Set()).add(a);
  }

  attach(f, ids) {
    if (f.label === 2 && ids.some(v => this.kVertex[v])) f.label = 1;
    f.ids = ids;
    f.shape = measure(...ids.map(v => this.points[v]));
    this.faces[f.id] = f;
    for (const v of ids) {
      (this.stars[v] ??= new Set()).add(f);
      this.rings[v] ??= new Map();
    }
    for (let i = 0; i < 3; i++) {
      const a = ids[i], b = ids[(i + 1) % 3];
      let e = this.rings[a].get(b);
      if (!e) {
        e = { a: Math.min(a, b), b: Math.max(a, b), faces: [] };
        this.rings[a].set(b, e);
        this.rings[b].set(a, e);
      }
      if (!e.faces.includes(f)) {
        e.faces.push(f);
        e.regular = regularEdge(e);
      }
    }
  }

  detach(f) {
    for (let i = 0; i < 3; i++) {
      const a = f.ids[i], b = f.ids[(i + 1) % 3];
      this.stars[a].delete(f);
      const e = this.rings[a].get(b);
      if (!e) continue;
      const j = e.faces.indexOf(f);
      if (j >= 0) {
        e.faces.splice(j, 1);
        e.regular = regularEdge(e);
      }
      if (!e.faces.length) { this.rings[a].delete(b); this.rings[b].delete(a); }
    }
    this.faces[f.id] = null;
  }

  sameGroup(f, g) {
    const { triMat, triPart } = this.mesh;
    return triMat?.[f.src] === triMat?.[g.src] && triPart?.[f.src] === triPart?.[g.src];
  }

  hard(e) {
    if (!e.regular || this.creases[e.a]?.has(e.b)) return true;
    const [f, g] = e.faces;
    return !this.sameGroup(f, g) || dot(f.shape.normal, g.shape.normal) < 0.819152 * f.shape.area * g.shape.area;
  }

  // null 为固定，空数组为自由，两项为折线邻点。
  feature(v) {
    if (this.locked[v]) return null;
    const ridge = [];
    for (const [w, e] of this.rings[v]) {
      if (!e.regular) return null;
      if (this.hard(e)) ridge.push(w);
    }
    return ridge.length === 0 || ridge.length === 2 ? ridge.sort(ascending) : null;
  }

  edges() {
    const edges = [];
    for (let a = 0; a < this.rings.length; a++) {
      if (!this.rings[a]) continue;
      for (const [b, e] of this.rings[a]) {
        if (a <= b && e.faces.some(f => f.label)) edges.push(e);
      }
    }
    return edges;
  }

  averageChannels(u, v, dst) {
    for (const [data, width] of [[this.uvs, 2], [this.colors, 3]]) {
      if (data) for (let k = 0; k < width; k++) data[width * dst + k] = (data[width * u + k] + data[width * v + k]) / 2;
    }
  }
}

// 半边对一律写成 (a,b,c)、(b,a,d)，也排除了同向、重边和对顶点重合的两个面。
function pair(patch, a, b) {
  const edge = patch.rings[a]?.get(b);
  if (!edge?.regular || edge.faces.some(f => !f.label || f.tangled)) return null;
  let [f, g] = edge.faces;
  if (corner(f.ids, a, b) < 0) [f, g] = [g, f];
  const i = corner(f.ids, a, b), j = corner(g.ids, b, a);
  if (i < 0 || j < 0) return null;
  const c = f.ids[(i + 2) % 3], d = g.ids[(j + 2) % 3];
  return new Set([a, b, c, d]).size === 4 ? { f, g, c, d } : null;
}

function candidates(patch, threshold, long) {
  const result = [];
  for (const e of patch.edges()) {
    if (!e.regular || e.faces.some(f => !f.label || f.tangled)) continue;
    const dist = distance(patch.points[e.a], patch.points[e.b]);
    if (long ? dist > threshold : dist < threshold) result.push({ a: e.a, b: e.b, dist });
  }
  return result.sort((x, y) => (long ? y.dist - x.dist : x.dist - y.dist) || byEdge(x, y));
}

function splitLong(patch, L, cap) {
  const used = new Set();
  for (const { a, b } of candidates(patch, 4 * L / 3, true)) {
    if (patch.edited + 2 > cap) break;
    const edge = patch.rings[a].get(b);
    if (!edge?.regular || edge.faces.some(f => used.has(f) || !f.label || f.tangled)) continue;
    const midpoint = mid(patch.points[a], patch.points[b]), hard = patch.hard(edge);
    // 对顶点受约束时，拆出的细长面后续光顺未必修得回来，先不拆。
    if (edge.faces.some(f => {
      const tip = f.ids.find(v => v !== a && v !== b);
      if (tip === undefined || patch.feature(tip)?.length === 0) return false;
      const p = patch.points[tip], floor = Math.min(f.shape.q, Q);
      return measure(patch.points[a], midpoint, p).q < floor || measure(midpoint, patch.points[b], p).q < floor;
    })) continue;
    const w = patch.points.length;
    patch.points.push(midpoint);
    patch.averageChannels(a, b, w);
    if (hard) {
      patch.creases[a]?.delete(b);
      patch.creases[b]?.delete(a);
      patch.addCrease(a, w);
      patch.addCrease(w, b);
    }
    for (const parent of [...edge.faces].sort(byId)) {
      const ids = parent.ids, forward = corner(ids, a, b);
      const i = forward >= 0 ? forward : corner(ids, b, a);
      const u = ids[i], v = ids[(i + 1) % 3], tip = ids[(i + 2) % 3];
      used.add(parent);
      patch.detach(parent);
      patch.attach(parent, [u, w, tip]);
      const child = { id: patch.faces.length, src: parent.src, label: parent.label };
      patch.attach(child, [w, v, tip]);
      used.add(child);
    }
    patch.edited += 2;
  }
}

function collapseShort(patch, L, minArea) {
  const short = 4 * L / 5, maxLength = 4 * L / 3;
  for (const { a, b } of candidates(patch, short, false)) {
    const side = pair(patch, a, b);
    if (!side || distance(patch.points[a], patch.points[b]) >= short) continue;
    const { f, g, c, d } = side;
    if (!patch.sameGroup(f, g) || patch.rings[c].size < 4 || patch.rings[d].size < 4) continue;
    let u = a, v = b;
    if (patch.feature(v)?.length !== 0) [u, v] = [v, u];
    if (patch.feature(v)?.length !== 0) continue;
    const move = patch.feature(u)?.length === 0;
    const p = move ? mid(patch.points[u], patch.points[v]) : patch.points[u];
    const link = new Set([...patch.rings[u].keys(), ...patch.rings[v].keys()]);
    if (patch.rings[u].size + patch.rings[v].size - link.size !== 2) continue;
    link.delete(u); link.delete(v);
    if ([...link].some(w => distance(p, patch.points[w]) > maxLength)) continue;
    const incident = [...new Set([...patch.stars[u], ...patch.stars[v]])].sort(byId);
    if (incident.some(h => h.tangled)) continue;
    const floor = localFloor(incident);
    const safe = incident.every(h => {
      if (h === f || h === g) return true;
      const next = measure(...h.ids.map(w => w === u || w === v ? p : patch.points[w]));
      return next.q >= floor && next.area > minArea && dot(next.normal, h.shape.normal) > 0.25 * next.area * h.shape.area;
    });
    if (!safe) continue;
    for (const h of incident) patch.detach(h);
    if (move) {
      patch.averageChannels(u, v, u);
      patch.points[u] = p;
    }
    patch.points[v] = null;
    for (const h of incident) {
      if (h === f || h === g) continue;
      patch.attach(h, h.ids.map(w => w === v ? u : w));
    }
    patch.edited -= 2;
  }
}

function flipEdges(patch, minArea, qualityOnly = false) {
  const used = new Set();
  for (const { a, b } of patch.edges().sort(byEdge)) {
    const side = pair(patch, a, b);
    if (!side || used.has(side.f) || used.has(side.g) || patch.hard(patch.rings[a].get(b))) continue;
    const { f, g, c, d } = side;
    if (patch.rings[c].has(d)) continue;
    const before = Math.min(f.shape.q, g.shape.q);
    if (qualityOnly && before >= Q) continue;
    const left = [c, a, d], right = [d, b, c];
    const shapes = [left, right].map(tri => measure(...tri.map(v => patch.points[v])));
    const after = Math.min(shapes[0].q, shapes[1].q);
    if (after < Math.min(before, Q)) continue;
    if (!(before < Q && after > before)) {
      if (qualityOnly) continue;
      const ids = [a, b, c, d];
      let gain = 0;
      for (let i = 0; i < 4; i++) {
        const ring = patch.rings[ids[i]];
        const error = ring.size - ([...ring.values()].some(e => e.faces.length === 1) ? 4 : 6);
        gain += Math.abs(error) - Math.abs(error + (i < 2 ? -1 : 1));
      }
      if (gain <= 0) continue;
    }
    const n1 = unit(f.shape.normal), n2 = unit(g.shape.normal), avg = unit(n1.map((x, k) => x + n2[k]));
    if (!shapes.every(s => s.area > minArea && dot(s.normal, avg) >= 0.35 * s.area)) continue;
    patch.detach(f); patch.detach(g);
    for (const [face, tri] of [[f, left], [g, right]]) {
      patch.attach(face, tri);
      used.add(face);
    }
  }
}

function smoothVertices(patch, smooth, minArea, reference) {
  for (let v = 0; v < patch.points.length; v++) {
    if (!patch.stars[v]?.size) continue;
    const ridge = patch.feature(v);
    if (!ridge) continue;
    const incident = [...patch.stars[v]].sort(byId), p = patch.points[v];
    let step = incident.some(f => f.label === 1) ? smooth / 2 : smooth;
    const untangle = !ridge.length && patch.untangle.has(v);
    const neighbors = ridge.length ? ridge : [...patch.rings[v].keys()].sort(ascending);
    const d = [0, 0, 0];
    for (const w of neighbors) for (let k = 0; k < 3; k++) d[k] += patch.points[w][k] - p[k];
    for (let k = 0; k < 3; k++) d[k] /= neighbors.length;
    if (ridge.length) {
      const t = unit(sub(patch.points[ridge[1]], patch.points[ridge[0]])), advance = dot(d, t);
      for (let k = 0; k < 3; k++) d[k] = advance * t[k];
      step /= 2;
    } else if (!untangle) {
      const sum = [0, 0, 0];
      for (const f of incident) for (let k = 0; k < 3; k++) sum[k] += f.shape.normal[k];
      const n = unit(sum), height = dot(d, n);
      for (let k = 0; k < 3; k++) d[k] -= height * n[k];
    }
    const floor = localFloor(incident);
    // 解缠的整步可能越过没缠住的邻面，被拒后改用小步。
    for (const scale of untangle ? [1, 0.25, 0.0625] : [1]) {
      let q = p.map((x, k) => x + scale * step * d[k]);
      if (!untangle && !ridge.length) {
        const hit = closestPoint(reference, q);
        if (!hit) break;
        q = hit.point;
      }
      const shapes = incident.map(f => measure(...f.ids.map(w => w === v ? q : patch.points[w])));
      if (!shapes.every((s, i) => s.q >= floor && s.area > minArea && ((untangle && incident[i].tangled) ||
        dot(s.normal, incident[i].shape.normal) > 0.1 * s.area * incident[i].shape.area))) continue;
      patch.points[v] = q;
      for (let i = 0; i < incident.length; i++) incident[i].shape = shapes[i];
      break;
    }
  }
}

function markTangled(patch, flags, packedIndex = null) {
  patch.untangle.clear();
  let tangled = false;
  for (const f of patch.faces) {
    if (!f?.label) continue;
    // 初次标记按输入面号；重检时，pack 把所有编辑面按内部面号接在保护面后。
    f.tangled = flags[packedIndex === null ? f.id : packedIndex++] !== 0;
    if (!f.tangled) continue;
    tangled = true;
    for (const v of f.ids) if (patch.feature(v)?.length === 0) patch.untangle.add(v);
  }
  return tangled;
}

function medianLength(patch, seams) {
  const lengths = (seams.length ? seams : patch.edges()).map(({ a, b }) => distance(patch.points[a], patch.points[b]));
  lengths.sort(ascending);
  return lengths[Math.floor(lengths.length / 2)] ?? 0;
}

function quality(mesh, t) {
  return measure(...triple(mesh.tris, t).map(v => triple(mesh.verts, v)));
}

function pack(input, labels, kTris, patch) {
  const n = input.verts.length / 3, total = patch?.points.length ?? n;
  const map = new Int32Array(total).fill(-1);
  let count = 0;
  for (let v = 0; v < total; v++) if (patch?.points[v] !== null) map[v] = count++;
  const editedAfter = patch?.edited ?? labels.length - kTris;
  const out = { verts: new Float64Array(3 * count), tris: new Uint32Array(3 * (kTris + editedAfter)) };
  for (const [key, width] of [['uvs', 2], ['colors', 3]]) {
    if (!input[key]) continue;
    out[key] = new Float32Array(width * count);
    const channel = patch?.[key] ?? input[key];
    for (let v = 0; v < total; v++) if (map[v] >= 0) {
      for (let k = 0; k < width; k++) out[key][width * map[v] + k] = channel[width * v + k];
    }
  }
  if (input.partNames) out.partNames = [...input.partNames];
  if (patch) {
    for (let v = 0; v < total; v++) if (map[v] >= 0) out.verts.set(patch.points[v], 3 * map[v]);
  } else out.verts.set(input.verts);
  for (const key of ['triPart', 'triMat']) if (input[key]) out[key] = new Uint16Array(kTris + editedAfter);
  let bandTris = 0, keep = 0, edit = kTris;
  function write(ids, src, label) {
    const t = label ? edit++ : keep++;
    for (let i = 0; i < 3; i++) out.tris[3 * t + i] = map[ids[i]];
    if (out.triPart) out.triPart[t] = input.triPart[src];
    if (out.triMat) out.triMat[t] = input.triMat[src];
    if (label === 1) bandTris++;
  }
  for (let t = 0; t < labels.length; t++) {
    if (!labels[t] || !patch) write(triple(input.tris, t), t, labels[t]);
  }
  if (patch) for (const f of patch.faces) if (f?.label) write(f.ids, f.src, f.label);
  return { mesh: makeMesh(out), vertMap: map.slice(0, n), kTris, bandTris, editedAfter };
}

function integrity(out, seams, adjacency) {
  const { mesh, kTris, vertMap } = out;
  let intact = 0;
  for (const { f, i, a, b } of seams) {
    const h = 3 * f + i, other = adjacency.triNbr[h], u = vertMap[a], v = vertMap[b];
    if (other >= kTris && mesh.tris[h] === u && mesh.tris[3 * f + (i + 1) % 3] === v &&
        corner(triple(mesh.tris, other), v, u) >= 0) intact++;
  }
  return seams.length ? 100 * intact / seams.length : 100;
}

function inspect(out, patch, seams, adjacency, degenerate, minArea, minQualityBefore) {
  const topology = buildAdjacency(out.mesh), icPct = integrity(out, seams, topology);
  if (icPct < 100) return { rolledBack: 'interface' };
  if (['boundaryEdges', 'nonManifoldEdges', 'windingConflicts'].some(key => topology[key] > adjacency[key])) {
    return { rolledBack: 'topology' };
  }
  let minQualityAfter = 1, t = out.kTris;
  for (const f of patch.faces) {
    if (!f?.label) continue;
    const { q, area } = quality(out.mesh, t++);
    minQualityAfter = Math.min(minQualityAfter, q);
    if (area <= minArea && !(degenerate.has(f.id) &&
        f.ids.every((v, i) => v === patch.mesh.tris[3 * f.id + i]))) return { rolledBack: 'geometry' };
  }
  if (minQualityAfter < Math.min(minQualityBefore, 0.05)) return { rolledBack: 'geometry' };
  return { rolledBack: null, icPct, minQualityAfter };
}

export function localRemesh(mesh, region, { iters = 3, targetEdge = null, smooth = 0.35 } = {}) {
  validate(region, mesh.tris.length / 3, iters, targetEdge, smooth);
  const adjacency = buildAdjacency(mesh);
  const { labels, locked, seams, kTris } = partition(mesh, region, adjacency);
  const editedBefore = labels.length - kTris, tree = buildBvh(mesh);
  if (!editedBefore) {
    return { ...pack(mesh, labels, kTris, null), editedBefore, seamEdges: 0, icPct: 100,
      targetEdge: targetEdge ?? 0, minQualityBefore: 1, minQualityAfter: 1,
      selfIntersections: countSelfIntersections(tree).total, rolledBack: null };
  }
  const patch = new Patch(mesh, labels, locked);
  // 交线长度的下限在一次调用里固定为输入包围盒对角线的百万分之一，不随重划后的包围盒变。
  const { diag } = tree.bounds;
  const crossing = bvh => selfIntersectingTris(bvh, { maxPairs: Infinity,
    eps: bvh.bounds.diag === diag || !bvh.bounds.diag ? 1e-6 : 1e-6 * diag / bvh.bounds.diag });
  const hits = crossing(tree), originalHits = hits.within + hits.cross;
  let tangled = markTangled(patch, hits.flags);
  const reference = tangled ? buildBvh({ verts: mesh.verts, tris: mesh.tris.filter((_, h) => !hits.flags[Math.floor(h / 3)]) }) : tree;
  function refreshTangled() {
    const current = pack(mesh, labels, kTris, patch).mesh;
    return markTangled(patch, crossing(buildBvh(current)).flags, kTris);
  }
  const L = targetEdge ?? medianLength(patch, seams), minArea = 1e-12 * L * L;
  let minQualityBefore = 1;
  const degenerate = new Set();
  for (let t = 0; t < labels.length; t++) {
    if (!labels[t]) continue;
    const { q, area } = quality(mesh, t);
    if (area <= minArea) degenerate.add(t);
    minQualityBefore = Math.min(minQualityBefore, q);
  }
  for (let i = 0; i < iters; i++) {
    if (i && tangled) tangled = refreshTangled();
    if (L > 0) {
      splitLong(patch, L, 6 * editedBefore + 64);
      collapseShort(patch, L, minArea);
      flipEdges(patch, minArea);
    }
    smoothVertices(patch, smooth, minArea, reference);
  }
  if (L > 0) {
    if (tangled) refreshTangled();
    flipEdges(patch, minArea, true);
  }
  const stats = { editedBefore, seamEdges: seams.length, targetEdge: L, minQualityBefore };
  const out = pack(mesh, labels, kTris, patch);
  const checked = inspect(out, patch, seams, adjacency, degenerate, minArea, minQualityBefore);
  if (!checked.rolledBack) {
    const after = crossing(buildBvh(out.mesh)), selfIntersections = after.within + after.cross;
    // 总数没涨也可能是解开一处、另穿了一张原本没事的保护面。
    let pierced = selfIntersections > originalHits;
    for (let t = 0, i = 0; t < labels.length; t++) if (!labels[t] && after.flags[i++] && !hits.flags[t]) pierced = true;
    if (!pierced) return { ...out, ...stats, ...checked, selfIntersections };
    checked.rolledBack = 'geometry';
  }
  const copy = pack(mesh, labels, kTris, null);
  return { ...copy, ...stats, icPct: integrity(copy, seams, buildAdjacency(copy.mesh)), minQualityAfter: minQualityBefore,
    selfIntersections: countSelfIntersections(buildBvh(copy.mesh)).total, rolledBack: checked.rolledBack };
}

const DEG = Math.PI / 180;

function cross(a, b) {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}

function transport(dir, edge, from, to) {
  const along = dot(dir, edge), across = dot(dir, cross(from, edge)), w = cross(to, edge);
  return [along * edge[0] + across * w[0], along * edge[1] + across * w[1], along * edge[2] + across * w[2]];
}

function rep4(d, u, n) {
  const alpha = dot(d, u), beta = dot(d, cross(n, u));
  if (Math.abs(alpha) >= Math.abs(beta)) return alpha >= 0 ? d : [-d[0], -d[1], -d[2]];
  const r = cross(n, d);
  return beta >= 0 ? [-r[0], -r[1], -r[2]] : r;
}

// 在面内基底下，由三条边的顶点法线差拟合对称二阶形式。
function curvatureDirection(ids, vn, edges, start, n, meanLength) {
  const e0 = unit(edges[start]), f0 = cross(n, e0);
  let a = 0, b = 0, c = 0, d = 0, e = 0, r0 = 0, r1 = 0, r2 = 0;
  for (let i = 0; i < 3; i++) {
    const edge = edges[start + i], dn = sub(vn[ids[(i + 1) % 3]], vn[ids[i]]);
    const x = dot(edge, e0), y = dot(edge, f0), du = dot(dn, e0), dv = dot(dn, f0);
    a += x * x;
    b += x * y;
    c += y * y + x * x;
    d += x * y;
    e += y * y;
    r0 += x * du;
    r1 += y * du + x * dv;
    r2 += y * dv;
  }
  const det = a * (c * e - d * d) - (b * b) * e;
  if (det === 0) return null;
  const L = (r0 * (c * e - d * d) - b * (r1 * e - d * r2)) / det;
  const M = (a * (r1 * e - d * r2) - r0 * (b * e)) / det;
  const N = (a * (c * r2 - r1 * d) - b * (b * r2) + r0 * (b * d)) / det;
  if (!(Math.hypot(L - N, 2 * M) * meanLength > 1e-9)) return null;
  const theta = 0.5 * Math.atan2(2 * M, L - N), cos = Math.cos(theta), sin = Math.sin(theta);
  return unit(e0.map((x, k) => cos * x + sin * f0[k]));
}

function crossFieldData(mesh, creaseDeg, iters) {
  const { verts, tris, triMat, triPart } = mesh, count = tris.length / 3;
  const adjacency = buildAdjacency(mesh), { triNbr } = adjacency;
  const normals = new Array(count), vn = Array.from({ length: verts.length / 3 }, () => [0, 0, 0]);
  const edges = new Array(tris.length), lengths = new Float64Array(tris.length);
  let totalLength = 0;
  for (let t = 0; t < count; t++) {
    const ids = triple(tris, t), points = ids.map(v => triple(verts, v));
    const area = areaVector(points[0], points[1], points[2]);
    normals[t] = area;
    for (let i = 0; i < 3; i++) {
      const h = 3 * t + i, sum = vn[ids[i]];
      for (let k = 0; k < 3; k++) sum[k] += area[k];
      edges[h] = sub(points[(i + 1) % 3], points[i]);
      lengths[h] = length(edges[h]);
      totalLength += lengths[h];
    }
  }
  const lm = count ? totalLength / tris.length : 0, minArea = 1e-12 * lm * lm;
  const locked = new Uint8Array(count), hard = new Uint8Array(tris.length);
  for (let t = 0; t < count; t++) {
    if (length(normals[t]) <= minArea) locked[t] = 2;
    normals[t] = unit(normals[t]);
  }
  for (let v = 0; v < vn.length; v++) vn[v] = unit(vn[v]);

  let field = new Array(count);
  const queue = [], cosCrease = Math.cos(creaseDeg * DEG);
  for (let t = 0; t < count; t++) {
    const start = 3 * t, ids = triple(tris, t);
    let longest = -1;
    for (let i = 0; i < 3; i++) {
      const h = start + i, o = triNbr[h];
      if (o < 0 || locked[t] === 2 || locked[o] === 2 ||
          corner(triple(tris, o), ids[(i + 1) % 3], ids[i]) < 0 ||
          triMat?.[t] !== triMat?.[o] || triPart?.[t] !== triPart?.[o] || dot(normals[t], normals[o]) < cosCrease) {
        hard[h] = 1;
        if (longest < 0 || lengths[h] > lengths[longest]) longest = h;
      }
    }
    if (longest >= 0) {
      if (locked[t] !== 2) locked[t] = 1;
      field[t] = lengths[longest] ? unit(edges[longest]) : [1, 0, 0];
    } else {
      const meanLength = (lengths[start] + lengths[start + 1] + lengths[start + 2]) / 3;
      field[t] = curvatureDirection(ids, vn, edges, start, normals[t], meanLength);
    }
    if (locked[t] !== 2 && field[t]) queue.push(t);
    // 曲率拟合用原边向量，后续各轮转平只用单位边。
    for (let h = start; h < start + 3; h++) edges[h] = unit(edges[h]);
  }

  let head = 0, seed = 0;
  while (true) {
    while (head < queue.length) {
      const t = queue[head++];
      for (let h = 3 * t; h < 3 * t + 3; h++) {
        const o = triNbr[h];
        if (hard[h] || field[o]) continue;
        field[o] = unit(transport(field[t], edges[h], normals[t], normals[o]));
        queue.push(o);
      }
    }
    // 无种子的连通片从最小面号起步，游标只向前走。
    while (seed < count && field[seed]) seed++;
    if (seed === count) break;
    const n = normals[seed], axis = Math.abs(n[0]) > 0.9 ? [0, 0, 1] : [1, 0, 0];
    const height = dot(axis, n);
    field[seed] = unit(axis.map((x, k) => x - height * n[k]));
    queue.push(seed);
  }

  let next = field.slice();
  for (let round = 0; round < iters; round++) {
    for (let t = 0; t < count; t++) {
      if (locked[t]) continue;
      const u = field[t], n = normals[t], sum = [0.5 * u[0], 0.5 * u[1], 0.5 * u[2]];
      // 自由面的三条边均非硬边，都有非退化邻面。
      for (let h = 3 * t; h < 3 * t + 3; h++) {
        const o = triNbr[h], w = locked[o] === 1 ? 2 : 1;
        const g = rep4(transport(field[o], edges[h], normals[o], n), u, n);
        for (let k = 0; k < 3; k++) sum[k] += w * g[k];
      }
      const height = dot(sum, n), pr = sum.map((x, k) => x - height * n[k]);
      next[t] = length(pr) > 1e-12 ? unit(pr) : u;
    }
    [field, next] = [next, field];
  }

  const dirs = new Float64Array(tris.length);
  let sumDeg = 0, pairs = 0;
  for (let t = 0; t < count; t++) {
    const u = field[t], n = normals[t];
    dirs.set(u, 3 * t);
    for (let h = 3 * t; h < 3 * t + 3; h++) {
      const o = triNbr[h];
      if (hard[h] || o <= t) continue;
      const g = unit(rep4(transport(field[o], edges[h], normals[o], n), u, n));
      sumDeg += Math.acos(Math.max(-1, Math.min(1, dot(g, u)))) / DEG;
      pairs++;
    }
  }
  return { dirs, locked, meanDevDeg: pairs ? sumDeg / pairs : 0, normals, hard, adjacency, minArea };
}

export function crossField(mesh, { creaseDeg = 30, iters = 8 } = {}) {
  if (!Number.isFinite(creaseDeg) || creaseDeg < 5 || creaseDeg > 89) {
    throw new RangeError('creaseDeg 必须在 5 到 89 度之间');
  }
  if (!Number.isInteger(iters) || iters < 0 || iters > 64) throw new RangeError('iters 必须是 0 到 64 的整数');
  const { dirs, locked, meanDevDeg } = crossFieldData(mesh, creaseDeg, iters);
  return { dirs, locked, meanDevDeg };
}

const angleDeg = cosine => Math.acos(Math.max(-1, Math.min(1, cosine))) / DEG;
const clamp01 = x => Math.max(0, Math.min(1, x));
const edgeRatio = (x, y) => Math.min(x, y) / Math.max(x, y);
const quadEdgeKey = (a, b) => Math.min(a, b) + '/' + Math.max(a, b);
const diagonalRange = 1 - Math.SQRT1_2;

function meshPoints(mesh) {
  return Array.from({ length: mesh.verts.length / 3 }, (_, v) => triple(mesh.verts, v));
}

function meanEdgeLength(tris, points) {
  let sum = 0;
  for (let h = 0; h < tris.length; h += 3) {
    for (let i = 0; i < 3; i++) sum += distance(points[tris[h + i]], points[tris[h + (i + 1) % 3]]);
  }
  return tris.length ? sum / tris.length : 0;
}

function faceAxes(field) {
  const u = field.normals.map((_, t) => triple(field.dirs, t));
  const v = field.normals.map((n, t) => cross(n, u[t]));
  return (d, t) => Math.max(Math.abs(dot(d, u[t])), Math.abs(dot(d, v[t])));
}

// 非硬边的两面必反向共边。记录翻边前的四角，每次只用本轮尚未改写的两面。
function softEdges(tris, { hard, adjacency }) {
  const edges = [];
  for (let h = 0; h < tris.length; h++) {
    const t0 = Math.floor(h / 3), t1 = adjacency.triNbr[h];
    if (hard[h] || t1 <= t0) continue;
    const i = h % 3, a = tris[h], b = tris[3 * t0 + (i + 1) % 3], c = tris[3 * t0 + (i + 2) % 3];
    const other = triple(tris, t1), d = other[(other.indexOf(a) + 1) % 3];
    edges.push({ t0, t1, a, b, c, d, lo: Math.min(a, b), hi: Math.max(a, b) });
  }
  return edges.sort((p, q) => p.lo - q.lo || p.hi - q.hi);
}

function triangleCost(x, y, z) {
  const [s0, s1, s2] = [x, y, z].sort(ascending);
  return s0 + s1 + (1 - s2);
}

function alignQuads(work, field, ref, minArea, cosCrease) {
  const { tris } = work, points = meshPoints(work), alpha = faceAxes(field);
  const edges = new Set(), val = new Uint32Array(points.length), locked = new Uint8Array(points.length);
  const touched = new Uint8Array(tris.length / 3);
  for (let h = 0; h < tris.length; h++) {
    const a = tris[h], b = tris[h % 3 === 2 ? h - 2 : h + 1];
    const key = quadEdgeKey(a, b);
    if (a !== b && !edges.has(key)) {
      edges.add(key);
      val[a]++; val[b]++;
    }
    if (field.hard[h]) locked[a] = locked[b] = 1;
  }
  for (const { t0, t1, a, b, c, d } of softEdges(tris, field)) {
    if (touched[t0] || touched[t1] || c === d || edges.has(quadEdgeKey(c, d))) continue;
    const pa = points[a], pb = points[b], pc = points[c], pd = points[d];
    const n0 = areaVector(pc, pa, pd), n1 = areaVector(pd, pb, pc);
    if (length(n0) <= minArea || length(n1) <= minArea) continue;
    const old0 = areaVector(pa, pb, pc), old1 = areaVector(pb, pa, pd);
    const nref = unit(old0.map((x, k) => x + old1[k])), u0 = unit(n0), u1 = unit(n1);
    if (dot(u0, nref) < 0.70 || dot(u1, nref) < 0.70 || dot(u0, u1) < cosCrease) continue;
    function diag(p, q) {
      const e = sub(q, p);
      if (!length(e)) return 0;
      const u = unit(e);
      return clamp01((1 - 0.5 * (alpha(u, t0) + alpha(u, t1))) / diagonalRange);
    }
    const ab = diag(pa, pb), bc = diag(pb, pc), ca = diag(pc, pa);
    const ad = diag(pa, pd), db = diag(pd, pb), cd = diag(pc, pd);
    const oldCost = triangleCost(ab, bc, ca) + triangleCost(ab, ad, db);
    const newCost = triangleCost(ca, ad, cd) + triangleCost(db, bc, cd);
    // (v−6)² 减去变度后的平方：两个端点各少一邻点，两个对角各多一邻点。
    const valGain = 2 * (val[a] + val[b] - val[c] - val[d]) - 4;
    if (oldCost - newCost + 0.25 * valGain <= 0.12) continue;
    tris.set([c, a, d], 3 * t0);
    tris.set([d, b, c], 3 * t1);
    edges.delete(quadEdgeKey(a, b)); edges.add(quadEdgeKey(c, d));
    val[a]--; val[b]--; val[c]++; val[d]++;
    touched[t0] = touched[t1] = 1;
  }

  // 由翻边后的面重建一环。目标取自同一快照，折叠检查用已接受的最新位置。
  const current = points.slice(), incident = points.map(() => []);
  for (let h = 0; h < tris.length; h++) incident[tris[h]].push(Math.floor(h / 3));
  for (let v = 0; v < points.length; v++) {
    if (locked[v] || val[v] < 3) continue;
    const neighbors = new Set();
    for (const t of incident[v]) for (let i = 0; i < 3; i++) {
      const w = tris[3 * t + i];
      if (w !== v) neighbors.add(w);
    }
    const sum = [0, 0, 0], ring = [...neighbors].sort(ascending);
    for (const w of ring) for (let k = 0; k < 3; k++) sum[k] += points[w][k];
    const target = points[v].map((x, k) => x + 0.25 * (sum[k] / ring.length - x));
    const q = closestPoint(ref, target)?.point ?? target;
    const valid = incident[v].every(t => {
      const ids = triple(tris, t), tri = ids.map(w => current[w]);
      const before = areaVector(...tri);
      tri[ids.indexOf(v)] = q;
      const after = areaVector(...tri), size = length(after);
      return size > minArea && dot(after, before) > 0.45 * length(before) * size;
    });
    if (valid) {
      current[v] = q;
      work.verts.set(q, 3 * v);
    }
  }
}

function quadCandidate(edge, points, alpha, limits) {
  const { a, b, c, d, t0, t1 } = edge;
  // 硬边已剔除退化面，各面内部三点互异，只剩两个对角可能重合。
  if (c === d) return null;
  const ids = [a, d, b, c], pts = ids.map(v => points[v]);
  const [pa, pd, pb, pc] = pts, n0 = areaVector(pa, pb, pc), n1 = areaVector(pb, pa, pd);
  const { minArea, minLength, creaseDeg, minCornerDeg, maxCornerDeg } = limits;
  if (length(n0) <= minArea || length(n1) <= minArea) return null;
  const dih = angleDeg(dot(unit(n0), unit(n1)));
  if (dih > creaseDeg) return null;
  const nq = unit(n0.map((x, k) => x + n1[k]));
  if (dot(areaVector(pa, pd, pc), nq) <= minArea || dot(areaVector(pb, pc, pd), nq) <= minArea) return null;
  const angles = [], lengths = [];
  let dev = 0, fieldDev = 0;
  for (let k = 0; k < 4; k++) {
    const u = sub(pts[(k + 1) % 4], pts[k]), w = sub(pts[(k + 3) % 4], pts[k]);
    const lu = length(u), lw = length(w);
    if (lu <= minLength || lw <= minLength || dot(cross(u, w), nq) <= minArea) return null;
    const ang = angleDeg(dot(u, w) / (lu * lw));
    if (ang < minCornerDeg || ang > maxCornerDeg) return null;
    angles.push(ang); lengths.push(lu);
    dev += Math.abs(ang - 90);
    fieldDev += (1 - alpha(unit(u), k < 2 ? t1 : t0)) / diagonalRange;
  }
  const [e0, e1, e2, e3] = lengths;
  const A = clamp01(dev / 4 / 90), H = clamp01(dih / creaseDeg);
  const Y = 1 - 0.5 * (edgeRatio(e0, e2) + edgeRatio(e1, e3));
  const G = 1 - Math.min(1, distance(pb, pa) / distance(pc, pd));
  const R = 1 - edgeRatio((e0 + e2) / 2, (e1 + e3) / 2), Fd = clamp01(fieldDev / 4);
  const cost = 1.6 * A + 1.2 * H + 0.6 * Y + 0.4 * G + 0.2 * R + 0.8 * Fd;
  return { ids, angles, t0, t1, weight: Math.max(10 - cost, 1) };
}

function matchQuads(edges, count) {
  const adj = Array.from({ length: count }, () => []);
  for (let e = 0; e < edges.length; e++) {
    adj[edges[e].t0].push(e);
    adj[edges[e].t1].push(e);
  }
  const partner = new Int32Array(count).fill(-1), partnerEdge = new Int32Array(count).fill(-1);
  const other = (e, v) => edges[e].t0 === v ? edges[e].t1 : edges[e].t0;
  const weight = e => edges[e].weight;
  function match(e) {
    const { t0, t1 } = edges[e];
    partner[t0] = t1; partner[t1] = t0;
    partnerEdge[t0] = partnerEdge[t1] = e;
  }

  const active = Uint8Array.from(adj, row => row.length), leaves = [];
  for (let t = 0; t < count; t++) if (active[t] === 1) leaves.push(t);
  leaves.sort((x, y) => weight(adj[y][0]) - weight(adj[x][0]) || x - y);
  for (let i = 0; i < leaves.length; i++) {
    const u = leaves[i];
    if (partner[u] >= 0 || active[u] !== 1) continue;
    let e = adj[u].find(id => partner[other(id, u)] < 0);
    if (e === undefined) continue;
    const v = other(e, u);
    for (const id of adj[v]) {
      const x = other(id, v);
      if (x !== u && partner[x] < 0 && active[x] === 1 && weight(id) > weight(e)) e = id;
    }
    match(e);
    for (const t of [other(e, v), v]) for (const id of adj[t]) {
      const x = other(id, t);
      if (partner[x] < 0 && active[x] > 0 && --active[x] === 1) leaves.push(x);
    }
  }
  const order = edges.map((_, e) => e).sort((i, j) => weight(j) - weight(i) || i - j);
  for (const e of order) if (partner[edges[e].t0] < 0 && partner[edges[e].t1] < 0) match(e);

  function improvePath(start) {
    const path = [start], added = [];
    let best = 1e-7, bestEdges, last;
    function visit(x, gain) {
      for (const e of adj[x]) {
        const y = other(e, x);
        if (partner[x] === y || path.includes(y)) continue;
        const py = partner[y];
        if (py >= 0 && path.includes(py)) continue;
        const delta = py < 0 ? gain + weight(e) : gain + weight(e) - weight(partnerEdge[y]);
        added.push(e);
        if (delta > best) {
          best = delta;
          bestEdges = added.slice();
          last = y;
        }
        if (py >= 0 && added.length < 5) {
          path.push(y, py);
          visit(py, delta);
          path.length -= 2;
        }
        added.pop();
      }
    }
    visit(start, 0);
    if (!bestEdges) return false;
    const displaced = partner[last];
    if (displaced >= 0) partner[displaced] = partnerEdge[displaced] = -1;
    for (const e of bestEdges) match(e);
    return true;
  }

  for (let pass = 0; pass < 6; pass++) {
    let changed = false;
    for (let s = 0; s < count; s++) if (partner[s] < 0 && adj[s].length && improvePath(s)) changed = true;
    for (let a = 0; a < count; a++) {
      const b = partner[a];
      if (b <= a) continue;
      for (const ac of adj[a]) {
        const c = other(ac, a), d = partner[c];
        if (c === b || d < 0 || d === a || d === b) continue;
        const bd = adj[b].find(id => other(id, b) === d);
        if (bd === undefined || weight(ac) + weight(bd) - weight(partnerEdge[a]) - weight(partnerEdge[c]) <= 1e-7) continue;
        match(ac); match(bd);
        changed = true;
        break;
      }
    }
    if (!changed) break;
  }
  const faces = [], residual = [];
  for (let t = 0; t < count; t++) {
    if (partner[t] < 0) residual.push(t);
    else if (t < partner[t]) faces.push(edges[partnerEdge[t]]);
  }
  return { faces, residual };
}

function quadMetrics(faces) {
  let outside = 0, sum = 0;
  for (const { angles } of faces) for (const angle of angles) {
    if (angle < 30 || angle > 150) outside++;
    sum += Math.abs(angle - 90);
  }
  const count = 4 * faces.length;
  return { angOutPct: count ? outside / count * 100 : 0, meanAngleDevDeg: count ? sum / count : 0 };
}

function pairUp(mesh, field, limits) {
  const points = meshPoints(mesh), alpha = faceAxes(field), edges = [];
  for (const edge of softEdges(mesh.tris, field)) {
    const candidate = quadCandidate(edge, points, alpha, limits);
    if (candidate) edges.push(candidate);
  }
  const pairs = matchQuads(edges, mesh.tris.length / 3);
  return { ...pairs, ...quadMetrics(pairs.faces) };
}

function subdivideQuads(source, pairs, ref) {
  const verts = Array.from(source.verts), channels = [];
  if (source.uvs) channels.push(['uvs', 2, Array.from(source.uvs)]);
  if (source.colors) channels.push(['colors', 3, Array.from(source.colors)]);
  const faces = [], middle = new Map();
  function addPoint(ids) {
    const p = [0, 0, 0], v = verts.length / 3;
    for (const id of ids) for (let k = 0; k < 3; k++) p[k] += verts[3 * id + k];
    for (let k = 0; k < 3; k++) p[k] /= ids.length;
    const hit = closestPoint(ref, p);
    verts.push(...(hit ? p.map((x, k) => x + 0.5 * (hit.point[k] - x)) : p));
    for (const [, width, values] of channels) for (let k = 0; k < width; k++) {
      let sum = 0;
      for (const id of ids) sum += values[width * id + k];
      values.push(sum / ids.length);
    }
    return v;
  }
  function split(ids, t0) {
    const mids = ids.map((a, i) => {
      const b = ids[(i + 1) % ids.length], key = quadEdgeKey(a, b);
      if (!middle.has(key)) middle.set(key, addPoint([a, b]));
      return middle.get(key);
    });
    const center = addPoint(ids), [a, b, c, d] = ids, [ab, bc, cd, da] = mids;
    function add(ring) {
      const pts = ring.map(v => triple(verts, v));
      const angles = pts.map((p, i) => {
        const u = sub(pts[(i + 1) % 4], p), w = sub(pts[(i + 3) % 4], p);
        const denom = length(u) * length(w);
        return denom ? angleDeg(dot(u, w) / denom) : 0;
      });
      faces.push({ ids: ring, angles, t0 });
    }
    add([a, ab, center, mids.at(-1)]);
    add([ab, b, bc, center]);
    if (ids.length === 4) {
      add([center, bc, c, cd]);
      add([da, center, cd, d]);
    } else add([cd, center, bc, c]);
  }
  for (const { ids, t0 } of pairs.faces) split(ids, t0);
  for (const t of pairs.residual) split(triple(source.tris, t), t);
  const geometry = { ...source, verts: new Float64Array(verts) };
  for (const [key, , values] of channels) geometry[key] = new Float32Array(values);
  return { geometry, pairs: { faces, residual: [], ...quadMetrics(faces) } };
}

function packQuads(source, pairs, ref) {
  let geometry = source;
  if (ref) ({ geometry, pairs } = subdivideQuads(source, pairs, ref));
  const { faces, residual, angOutPct, meanAngleDevDeg } = pairs;
  const nQuads = faces.length, residualTris = residual.length, nTris = 2 * nQuads + residualTris;
  const tris = new Uint32Array(3 * nTris), quads = new Uint32Array(4 * nQuads), triQuad = new Int32Array(nTris).fill(-1);
  const out = { verts: ref ? geometry.verts : geometry.verts.slice(), tris };
  for (const key of ['uvs', 'colors']) if (geometry[key]) out[key] = ref ? geometry[key] : geometry[key].slice();
  if (source.partNames) out.partNames = source.partNames.slice();
  for (const key of ['triMat', 'triPart']) if (source[key]) out[key] = new Uint16Array(nTris);
  function write(t, ids, src) {
    tris.set(ids, 3 * t);
    if (out.triMat) out.triMat[t] = source.triMat[src];
    if (out.triPart) out.triPart[t] = source.triPart[src];
  }
  for (let q = 0; q < nQuads; q++) {
    const { ids, t0 } = faces[q], [a, b, c, d] = ids;
    quads.set(ids, 4 * q);
    write(2 * q, [a, b, c], t0);
    write(2 * q + 1, [a, c, d], t0);
    triQuad[2 * q] = triQuad[2 * q + 1] = q;
  }
  for (let i = 0; i < residualTris; i++) write(2 * nQuads + i, triple(source.tris, residual[i]), residual[i]);
  return { mesh: makeMesh(out), quads, triQuad, nQuads, residualTris, quadTriRatio: nTris ? 2 * nQuads / nTris : 0,
    angOutPct, meanAngleDevDeg };
}

export function quadRetopo(mesh, { creaseDeg = 30, minCornerDeg = 25, maxCornerDeg = 155, alignPasses = 3, allQuads = false } = {}) {
  if (!Number.isFinite(creaseDeg) || creaseDeg < 5 || creaseDeg > 89) throw new RangeError('creaseDeg 必须在 5 到 89 度之间');
  if (!Number.isFinite(minCornerDeg) || minCornerDeg < 1 || minCornerDeg > 89) throw new RangeError('minCornerDeg 必须在 1 到 89 度之间');
  if (!Number.isFinite(maxCornerDeg) || maxCornerDeg < 91 || maxCornerDeg > 179) throw new RangeError('maxCornerDeg 必须在 91 到 179 度之间');
  if (!Number.isInteger(alignPasses) || alignPasses < 0 || alignPasses > 10) throw new RangeError('alignPasses 必须是 0 到 10 的整数');
  if (typeof allQuads !== 'boolean') throw new TypeError('allQuads 必须是布尔值');
  if (!mesh.tris.length) return packQuads(mesh, { faces: [], residual: [], angOutPct: 0, meanAngleDevDeg: 0 }, null);

  const align = alignPasses > 0 && mesh.tris.length >= 6;
  const ref = align || allQuads ? buildBvh(mesh) : null;
  const lm = meanEdgeLength(mesh.tris, meshPoints(mesh)), minArea = 1e-12 * lm * lm;
  const limits = { creaseDeg, minCornerDeg, maxCornerDeg, minArea, minLength: 1e-6 * lm };
  const initial = crossFieldData(mesh, creaseDeg, 8);
  let selected = mesh, pairs = pairUp(mesh, initial, limits);
  if (align) {
    const work = { ...mesh, verts: mesh.verts.slice(), tris: mesh.tris.slice() }, cosCrease = Math.cos(creaseDeg * DEG);
    for (let pass = 0; pass < alignPasses; pass++) {
      alignQuads(work, pass ? crossFieldData(work, creaseDeg, 8) : initial, ref, minArea, cosCrease);
    }
    const aligned = pairUp(work, crossFieldData(work, creaseDeg, 8), limits);
    if (aligned.faces.length > pairs.faces.length ||
        (aligned.faces.length === pairs.faces.length && aligned.meanAngleDevDeg < pairs.meanAngleDevDeg)) {
      selected = work;
      pairs = aligned;
    }
  }
  return packQuads(selected, pairs, allQuads ? ref : null);
}
