// 北冥引擎 · 网格拓扑、自交与碰撞凸包的只读统计。坐标已变换到世界空间，单位为米。
//   topologyMetrics({ positions, indices }) → { valIrr, sl1k, zfPct, triQuality: { min, mean, sliverPct } }
//   topologyOfParts(parts) 同上，parts 是若干 { positions, indices, edges? }，各自的顶点号互不相通；
//     edges 可传 edgeStats(indices) 的结果，同一份索引被多处引用时只统计一次。
//   countPiercingPairs({ positions, indices, triInstance, limit, budget }) → { total, within, cross }，triInstance 每面一个实例号；
//     数到超过 limit 对就停；包围盒相交的候选对超过 budget（默认 PIERCING_PAIR_BUDGET）、或扫描轴上的比较次数超过 scanBudget
//     （默认 PIERCING_SCAN_BUDGET）时抛出「自交检查没做完」。
//   checkHull({ name, positions, indices, maxVerts }) → { verts, faces, volume }，形状不合规时抛出原因。
//     凸性容差是自身对角线的百万分之一，再加上位置按 32 位浮点存带来的取整量（见函数内说明）。
//   positions 为 Float64Array，每顶点三个分量；indices 与 triInstance 为 Uint32Array，每面三个顶点号。
//
// 顶点按索引号区分：位置重合但索引不同的顶点不会合并，所以贴图接缝和硬边拆出的顶点也算边界，
// sl1k 统计的是按索引算的小边界环（3~8 个顶点围成的闭合边界），不只是几何上的破洞。
// checkHull 的封闭检查同样按索引：同一位置的顶点要在导出前焊接成同一个顶点号。

const point = (p, i) => [p[3 * i], p[3 * i + 1], p[3 * i + 2]];
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const length = a => Math.hypot(a[0], a[1], a[2]);

// 候选对上限，只数包围盒相交的面对（只在扫描轴上挨着、包围盒不相交的不计入，规整的百万面网格因此不会被判没做完）。
// 计入的候选被一侧或共面排除的每对约 10 纳秒，要完整求交线的约 1 微秒，
// 一亿对最坏也在两分钟内结束，低于素材准备默认 600 秒的时限；一万个包围盒完全重叠的共面面（约五千万对）仍能扫完。
export const PIERCING_PAIR_BUDGET = 100_000_000;
// 扫描轴上的比较次数上限（每次约 5 纳秒，两百亿次约两分钟）。规整的百万面网格约二十亿次；
// 海量面在扫描轴上全都重叠、只在另两个轴上分开时比较次数按面数平方涨，到这个数就报没做完。
export const PIERCING_SCAN_BUDGET = 20_000_000_000;

function vertexCount(indices) {
  let n = 0;
  for (const i of indices) if (i >= n) n = i + 1;
  return n;
}

// 半边按较小顶点号分桶，桶内按 2×较大顶点号+方向 排序，同一条无向边的半边因此相邻；
// visit(lo, hi, forward, reverse) 按 (lo, hi) 升序对每条无向边调用一次。
function forEachEdge(indices, n, visit) {
  const start = new Uint32Array(n + 1);
  for (let f = 0; f < indices.length; f += 3) for (let k = 0; k < 3; k++) {
    start[Math.min(indices[f + k], indices[f + (k + 1) % 3]) + 1]++;
  }
  for (let v = 0; v < n; v++) start[v + 1] += start[v];
  const fill = start.slice(0, n), half = n < 2 ** 31 ? new Uint32Array(indices.length) : new Float64Array(indices.length);
  for (let f = 0; f < indices.length; f += 3) for (let k = 0; k < 3; k++) {
    const a = indices[f + k], b = indices[f + (k + 1) % 3], lo = Math.min(a, b);
    half[fill[lo]++] = 2 * Math.max(a, b) + (a === lo ? 0 : 1);
  }
  for (let lo = 0; lo < n; lo++) {
    const end = start[lo + 1];
    let i = start[lo];
    if (end - i > 16) half.subarray(i, end).sort();
    else for (let j = i + 1; j < end; j++) {
      const x = half[j];
      let k = j;
      for (; k > i && half[k - 1] > x; k--) half[k] = half[k - 1];
      half[k] = x;
    }
    while (i < end) {
      const hi = Math.floor(half[i] / 2);
      let forward = 0, reverse = 0;
      for (; i < end && Math.floor(half[i] / 2) === hi; i++) {
        if (half[i] % 2) reverse++;
        else forward++;
      }
      visit(lo, hi, forward, reverse);
    }
  }
}

function makeSets(n) {
  const parent = new Int32Array(n).map((_, i) => i);
  const find = v => {
    while (parent[v] !== v) v = parent[v] = parent[parent[v]];
    return v;
  };
  return { find, union: (a, b) => { parent[find(a)] = find(b); } };
}

// 只依赖索引：被引用的顶点数、度数偏离 6 至少 2 的顶点数、3~8 个顶点的闭合边界环数。
export function edgeStats(indices) {
  const n = vertexCount(indices);
  const degree = new Uint32Array(n), boundary = new Uint8Array(n), sets = makeSets(n);
  let hasBoundary = false;
  forEachEdge(indices, n, (lo, hi, forward, reverse) => {
    if (lo === hi) return;
    degree[lo]++;
    degree[hi]++;
    if (forward + reverse === 1) {
      boundary[lo] = Math.min(boundary[lo] + 1, 3);
      boundary[hi] = Math.min(boundary[hi] + 1, 3);
      sets.union(lo, hi);
      hasBoundary = true;
    }
  });
  const used = new Uint8Array(n);
  for (const i of indices) used[i] = 1;
  let vertices = 0, irregular = 0;
  for (let v = 0; v < n; v++) if (used[v]) {
    vertices++;
    if (Math.abs(degree[v] - 6) >= 2) irregular++;
  }
  let loops = 0;
  if (hasBoundary) {
    const size = new Uint32Array(n), open = new Uint8Array(n);
    for (let v = 0; v < n; v++) if (boundary[v]) {
      const root = sets.find(v);
      size[root]++;
      if (boundary[v] !== 2) open[root] = 1;
    }
    for (let v = 0; v < n; v++) if (boundary[v] && sets.find(v) === v && !open[v] && size[v] >= 3 && size[v] <= 8) loops++;
  }
  return { vertices, irregular, loops };
}

export function topologyOfParts(parts) {
  let faces = 0, vertices = 0, irregular = 0, loops = 0, zero = 0, slivers = 0, sum = 0, min = 1;
  for (const { positions, indices, edges = edgeStats(indices) } of parts) {
    faces += indices.length / 3;
    vertices += edges.vertices;
    irregular += edges.irregular;
    loops += edges.loops;
    for (let i = 0; i < indices.length; i += 3) {
      const a = 3 * indices[i], b = 3 * indices[i + 1], c = 3 * indices[i + 2];
      const ab0 = positions[b] - positions[a], ab1 = positions[b + 1] - positions[a + 1], ab2 = positions[b + 2] - positions[a + 2];
      const ac0 = positions[c] - positions[a], ac1 = positions[c + 1] - positions[a + 1], ac2 = positions[c + 2] - positions[a + 2];
      const bc0 = positions[c] - positions[b], bc1 = positions[c + 1] - positions[b + 1], bc2 = positions[c + 2] - positions[b + 2];
      const area = Math.hypot(ab1 * ac2 - ab2 * ac1, ab2 * ac0 - ab0 * ac2, ab0 * ac1 - ab1 * ac0) / 2;
      const sides = (ab0 * ab0 + ab1 * ab1 + ab2 * ab2) + (ac0 * ac0 + ac1 * ac1 + ac2 * ac2) + (bc0 * bc0 + bc1 * bc1 + bc2 * bc2);
      let q = 0;
      if (area < 1e-12) zero++;
      else if (sides > 1e-20) q = Math.min(1, 4 * Math.sqrt(3) * area / sides);
      min = Math.min(min, q);
      sum += q;
      if (q < 0.30) slivers++;
    }
  }
  if (!faces) return { valIrr: 0, sl1k: 0, zfPct: 0, triQuality: { min: 1, mean: 1, sliverPct: 0 } };
  return { valIrr: irregular / vertices, sl1k: 1000 * loops / faces, zfPct: 100 * zero / faces,
    triQuality: { min, mean: sum / faces, sliverPct: 100 * slivers / faces } };
}

export const topologyMetrics = mesh => topologyOfParts([mesh]);

function triangle(positions, indices, f) {
  const a = point(positions, indices[f]), b = point(positions, indices[f + 1]), c = point(positions, indices[f + 2]);
  const ab = sub(b, a), ac = sub(c, a), normal = cross(ab, ac);
  return { a, b, c, ab, ac, normal, normalLength: length(normal) };
}

// 重心坐标边距：交线段两端都离同一条边不到这个比例时，按贴在这条边上处理。
const EDGE_MARGIN = 1e-6;

function barycentric(t, p) {
  const ap = sub(p, t.a), d00 = dot(t.ab, t.ab), d01 = dot(t.ab, t.ac), d11 = dot(t.ac, t.ac);
  const d20 = dot(ap, t.ab), d21 = dot(ap, t.ac), denom = d00 * d11 - d01 * d01;
  const v = (d11 * d20 - d01 * d21) / denom, w = (d00 * d21 - d01 * d20) / denom;
  return [1 - v - w, v, w];
}

function onOneEdge(t, p, q) {
  const bp = barycentric(t, p), bq = barycentric(t, q);
  return bp.some((x, k) => x <= EDGE_MARGIN && bq[k] <= EDGE_MARGIN);
}

// 三角形 t 与另一面所在平面的交集：顶点到平面的距离先按容差归零，再取落在平面上的顶点和跨过平面的边上的交点。
function crossing(t, distances, tol) {
  const corners = [t.a, t.b, t.c];
  const snap = Math.max(tol, 1e-6 * Math.max(...distances.map(Math.abs)));
  const d = distances.map(x => (Math.abs(x) <= snap ? 0 : x));
  const points = [];
  for (let k = 0; k < 3; k++) {
    const j = (k + 1) % 3;
    if (d[k] === 0) points.push(corners[k]);
    if (d[k] * d[j] < 0) {
      const s = d[k] / (d[k] - d[j]);
      points.push(corners[k].map((x, i) => x + (corners[j][i] - x) * s));
    }
  }
  return points;
}

// 两面的交线各自在对方平面上截出一段；两段在交线上有正长度的重叠，且重叠段不贴在任一面的同一条边上，才算穿插。
function piercing(positions, indices, i, j, tol) {
  for (let k = 0; k < 3; k++) {
    const v = indices[i + k];
    if (v === indices[j] || v === indices[j + 1] || v === indices[j + 2]) return false;
  }
  const a = triangle(positions, indices, i), b = triangle(positions, indices, j);
  const ua = a.normal.map(x => x / a.normalLength), ub = b.normal.map(x => x / b.normalLength);
  const pa = crossing(a, [a.a, a.b, a.c].map(p => dot(sub(p, b.a), ub)), tol);
  const pb = crossing(b, [b.a, b.b, b.c].map(p => dot(sub(p, a.a), ua)), tol);
  if (pa.length < 2 || pb.length < 2) return false;
  const line = cross(ua, ub), span = length(line);
  if (span < 1e-12) return false;
  const along = points => {
    const s = points.map(p => dot(p, line));
    return s[0] <= s[1] ? { s0: s[0], s1: s[1], p0: points[0], p1: points[1] } : { s0: s[1], s1: s[0], p0: points[1], p1: points[0] };
  };
  const sa = along(pa), sb = along(pb);
  const lo = Math.max(sa.s0, sb.s0), hi = Math.min(sa.s1, sb.s1);
  if (!(hi - lo > tol * span)) return false;
  const at = (seg, s) => seg.p0.map((x, k) => x + (seg.p1[k] - x) * (s - seg.s0) / (seg.s1 - seg.s0));
  return !onOneEdge(a, at(sa, lo), at(sa, hi)) && !onOneEdge(b, at(sb, lo), at(sb, hi));
}

export function countPiercingPairs({ positions, indices, triInstance, limit = Infinity, budget = PIERCING_PAIR_BUDGET, scanBudget = PIERCING_SCAN_BUDGET }) {
  const faces = indices.length / 3, boxes = new Float64Array(6 * faces);
  // 每面单位法向与平面偏移，内层循环先用它排除整面落在对方一侧或与对方共面的候选。
  const planes = new Float64Array(4 * faces), size = new Float64Array(faces);
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  const live = [];
  for (let f = 0; f < faces; f++) {
    for (let k = 0; k < 3; k++) {
      const a = positions[3 * indices[3 * f] + k], b = positions[3 * indices[3 * f + 1] + k], c = positions[3 * indices[3 * f + 2] + k];
      const min = Math.min(a, b, c), max = Math.max(a, b, c);
      boxes[6 * f + k] = min;
      boxes[6 * f + 3 + k] = max;
      lo[k] = Math.min(lo[k], min);
      hi[k] = Math.max(hi[k], max);
    }
    size[f] = Math.hypot(boxes[6 * f + 3] - boxes[6 * f], boxes[6 * f + 4] - boxes[6 * f + 1], boxes[6 * f + 5] - boxes[6 * f + 2]);
    const t = triangle(positions, indices, 3 * f);
    if (t.normalLength < 1e-14) continue;
    for (let k = 0; k < 3; k++) planes[4 * f + k] = t.normal[k] / t.normalLength;
    planes[4 * f + 3] = planes[4 * f] * t.a[0] + planes[4 * f + 1] * t.a[1] + planes[4 * f + 2] * t.a[2];
    live.push(f);
  }
  const spans = sub(hi, lo), axis = spans.indexOf(Math.max(...spans));
  const order = Uint32Array.from(live).sort((a, b) => boxes[6 * a + axis] - boxes[6 * b + axis] || a - b);
  // 按扫描顺序连续存放包围盒，内层扫描只访问当前轴上仍有重叠的区间。
  const sorted = new Float64Array(6 * order.length);
  for (let i = 0; i < order.length; i++) for (let k = 0; k < 3; k++) {
    const src = 6 * order[i] + (axis + k) % 3;
    sorted[6 * i + k] = boxes[src];
    sorted[6 * i + k + 3] = boxes[src + 3];
  }
  // 返回 1：整面在平面一侧；2：整面贴在平面上；0：跨过平面。
  const side = (plane, face, tol) => {
    let above = 0, below = 0;
    for (let k = 0; k < 3; k++) {
      const v = 3 * indices[3 * face + k];
      const d = planes[plane] * positions[v] + planes[plane + 1] * positions[v + 1] + planes[plane + 2] * positions[v + 2] - planes[plane + 3];
      if (d > tol) above++;
      else if (d < -tol) below++;
    }
    return above === 3 || below === 3 ? 1 : above + below === 0 ? 2 : 0;
  };
  let within = 0, crossCount = 0, scanned = 0, compared = 0;
  for (let i = 0; i < sorted.length; i += 6) {
    const f = order[i / 6];
    for (let j = i + 6; j < sorted.length && sorted[j] <= sorted[i + 3]; j += 6) {
      if (compared === scanBudget) throw new Error(`自交检查没做完：扫描轴上已比较 ${compared} 对面，预算 ${scanBudget} 对`);
      compared++;
      if (sorted[j + 1] > sorted[i + 4] || sorted[j + 4] < sorted[i + 1]
        || sorted[j + 2] > sorted[i + 5] || sorted[j + 5] < sorted[i + 2]) continue;
      if (scanned === budget) throw new Error(`自交检查没做完：已扫 ${scanned} 对候选，预算 ${budget} 对`);
      scanned++;
      const g = order[j / 6], tol = 1e-10 * Math.max(size[f], size[g]);
      if (side(4 * f, g, tol) || side(4 * g, f, tol)) continue;
      if (piercing(positions, indices, 3 * f, 3 * g, tol)) {
        if (triInstance[f] === triInstance[g]) within++;
        else crossCount++;
        if (within + crossCount > limit) return { total: within + crossCount, within, cross: crossCount };
      }
    }
  }
  return { total: within + crossCount, within, cross: crossCount };
}

export function checkHull({ positions, indices, maxVerts = 256 }) {
  const n = vertexCount(indices);
  let bad = 0;
  forEachEdge(indices, n, (lo, hi, forward, reverse) => { if (forward !== 1 || reverse !== 1) bad++; });
  if (bad) throw new Error(`不封闭（${bad} 条边不是一正一反；同一位置的顶点要先焊接成同一个顶点号）`);
  const used = new Set(indices), verts = used.size, faces = indices.length / 3;
  if (verts < 4 || verts > maxVerts) throw new Error(`顶点 ${verts} 个，超出 4~${maxVerts}`);
  const sets = makeSets(n);
  for (let i = 0; i < indices.length; i += 3) {
    sets.union(indices[i], indices[i + 1]);
    sets.union(indices[i], indices[i + 2]);
  }
  const shells = new Set([...used].map(sets.find)).size;
  if (shells > 1) throw new Error(`有 ${shells} 个互不相连的外壳，一个凸包只能有一个`);
  // 在凸包附近选原点，避免远离世界原点的小凸包在有向体积求和时丢失精度。
  const origin = point(positions, indices[0]);
  let sixVolume = 0;
  for (let i = 0; i < indices.length; i += 3) {
    const t = triangle(positions, indices, i);
    sixVolume += dot(sub(t.a, origin), t.normal);
  }
  if (!(sixVolume > 0)) throw new Error('法线朝内或体积为零');
  const lo = [...origin], hi = [...origin];
  for (const v of used) for (let k = 0; k < 3; k++) {
    lo[k] = Math.min(lo[k], positions[3 * v + k]);
    hi[k] = Math.max(hi[k], positions[3 * v + k]);
  }
  // 凸性按包围盒对角线归一后的坐标判断，容差与凸包的绝对大小无关。
  const scale = length(sub(hi, lo)), unit = new Float64Array(positions.length);
  for (const v of used) for (let k = 0; k < 3; k++) unit[3 * v + k] = (positions[3 * v + k] - origin[k]) / scale;
  // 位置在文件里按 32 位浮点存，每个顶点最多被取整挪动 e（每个分量半个末位）。面的平面跟着它的三个顶点偏转，
  // 至多约 4e/h（h 为面最短的高），离面上一点 r 远的顶点因此会显得在面外 2e + 4e·r/h；这部分不算凹。
  // 细长的面平面本来就定不准，只管得住近处的顶点；真正的凹陷远大于这个量，照样判得出
  // （凹陷点四周全是细长面时最迟钝：判得出的下限约为邻接面数 × e 的一半）。
  // shortcut: 存储精度按世界坐标的量级估。文件里的坐标很大、再由节点平移拉回原点附近时会估得太紧（合格的凸包仍可能被判不凸），
  //   位置按整数量化存时也不准；出现这类误判时改成由调用方按访问器里的坐标量级传精度。
  let reach = 0;
  for (const v of used) for (let k = 0; k < 3; k++) reach = Math.max(reach, Math.abs(positions[3 * v + k]));
  const e = Math.sqrt(3) * 2 ** -24 * reach / scale;
  for (let f = 0; f < faces; f++) {
    const plane = triangle(unit, indices, 3 * f);
    if (plane.normalLength < 1e-14) continue;
    const h = plane.normalLength / Math.max(length(plane.ab), length(plane.ac), length(sub(plane.c, plane.b)));
    for (const v of used) {
      const p = sub(point(unit, v), plane.a), d = dot(p, plane.normal) / plane.normalLength;
      if (d > 1e-6 + e * (2 + 4 * length(p) / h)) throw new Error(`不凸（顶点 ${v} 在面 ${f} 外 ${d * scale} 米）`);
    }
  }
  return { verts, faces, volume: sixVolume / 6 };
}
