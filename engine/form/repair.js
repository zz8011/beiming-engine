// 北冥引擎 · 三角网格修复、坐标整备和拓扑测量。每次修复均返回独立的 RawMesh 和 removedDegenerate。
//   weld(mesh, {eps, preserveParts}?) → {mesh, merged, removedDegenerate}，按距离焊点。
//   repairNonManifold(mesh, {maxRounds}?) → {mesh, removedDuplicates, removedNonManifold, splitVertices, rounds, removedDegenerate}。
//   pruneComponents(mesh, {minRatio}?) → {mesh, removedComponents, removedTris, removedDegenerate}，按部件内面积裁剪。
//   fixNormals(mesh) → {mesh, flippedTris, flippedComponents, removedDegenerate}，统一绕向，闭合块朝外。
//   fillHoles(mesh, {maxEdges}?) → {mesh, filled, skipped, addedTris, removedDegenerate}，沿边界反向封口。
//     输入的绕向要一致；绕向有冲突时先调 fixNormals。
//     洞边上有共线点、耳切交不出合格面时，在洞中间加一个点改用扇形补（多一个顶点）。
//   alignPrincipal(mesh, {up}?) → {mesh, rotation, method, removedDegenerate}，绕原点应用按行存放的正交矩阵。
//   flattenBase(mesh, {tol}?) → {mesh, snapped, offset, removedDegenerate}，沿 Y 平移并压平底部。
//   simplifyPlanar(mesh, {angleDeg}?) → {mesh, removedVerts, removedDegenerate}，重铺平面与直折线上的顶点扇。
//   topologyStats(mesh) → {valIrr, sl1k, zfPct, minAngleDeg, maxAspect, boundaryLoops}，只读测量。
import { DEG } from '../core/math.js';
import { buildAdjacency, makeMesh, meshBounds } from './bvh.js';

const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot = (a, b) => a[0]*b[0] + a[1]*b[1] + a[2]*b[2];
const cross = (a, b) => [a[1]*b[2] - a[2]*b[1], a[2]*b[0] - a[0]*b[2], a[0]*b[1] - a[1]*b[0]];
const length = a => Math.hypot(...a);
const unit = a => { const n = length(a); return a.map(x => x / n); };
const next = h => h % 3 === 2 ? h - 2 : h + 1;
const edgeKey = (a, b) => a < b ? a + ':' + b : b + ':' + a;
// 字符串化把 -0 写成 0：几何上同一点，拓扑键必须相同；坐标本身不改。
const posKey = p => p.join(',');
const ascending = (a, b) => a - b;

function append(map, key, value) {
  if (!map.has(key)) map.set(key, []);
  map.get(key).push(value);
}

function normal(points, [a, b, c]) {
  return cross(sub(points[b], points[a]), sub(points[c], points[a]));
}

function degenerate(points, ids) {
  return ids[0] === ids[1] || ids[1] === ids[2] || ids[2] === ids[0] || normal(points, ids).every(x => x === 0);
}

// src 是输入面号，origin 是输入顶点号。选择、复制、重铺始终用这两个号追溯通道。
function unpack(mesh, keepDegenerate = false) {
  const points = [], origin = [], faces = [];
  let removedDegenerate = 0;
  for (let i = 0; i < mesh.verts.length; i += 3) {
    origin.push(i / 3);
    points.push([mesh.verts[i], mesh.verts[i+1], mesh.verts[i+2]]);
  }
  for (let i = 0; i < mesh.tris.length; i += 3) {
    const v = [mesh.tris[i], mesh.tris[i+1], mesh.tris[i+2]];
    if (degenerate(points, v)) {
      removedDegenerate++;
      if (!keepDegenerate) continue;
    }
    faces.push({ v, src: i / 3 });
  }
  return { mesh, points, origin, faces, removedDegenerate };
}

function pack(w, keep) {
  const verts = [], tris = [], fields = { verts, tris };
  for (const key of ['uvs', 'colors', 'triMat', 'triPart']) if (w.mesh[key]) fields[key] = [];
  if (w.mesh.partNames) fields.partNames = w.mesh.partNames.slice();
  const index = new Uint32Array(w.points.length);
  for (let i = 0; i < index.length; i++) {
    if (keep && !keep(i)) continue;
    index[i] = verts.length / 3;
    verts.push(...w.points[i]);
    const j = w.origin[i];
    if (fields.uvs) fields.uvs.push(w.mesh.uvs[2*j] ?? 0, w.mesh.uvs[2*j+1] ?? 0);
    if (fields.colors) {
      for (let k = 0; k < 3; k++) fields.colors.push(w.mesh.colors[3*j+k] ?? 0);
    }
  }
  for (const { v, src, dead } of w.faces) {
    if (dead) continue;
    tris.push(index[v[0]], index[v[1]], index[v[2]]);
    if (fields.triMat) fields.triMat.push(w.mesh.triMat[src]);
    if (fields.triPart) fields.triPart.push(w.mesh.triPart[src]);
  }
  return makeMesh(fields);
}

function compact(w) {
  const used = new Uint8Array(w.points.length);
  for (const f of w.faces) if (!f.dead) for (const v of f.v) used[v] = 1;
  return pack(w, i => used[i]);
}

function parts(w) {
  const groups = new Map();
  for (const f of w.faces) append(groups, w.mesh.triPart?.[f.src] ?? 0, f);
  return groups.values();
}

function duplicate(w, v) {
  w.origin.push(w.origin[v]);
  return w.points.push([...w.points[v]]) - 1;
}

function adjacency(w, faces, aliases) {
  const tris = Uint32Array.from(faces.flatMap(f => aliases ? f.v.map(i => aliases[i]) : f.v));
  return { tris, ...buildAdjacency({ verts: w.mesh.verts, tris }) };
}

function discardCollapsed(w) {
  for (const f of w.faces) {
    if (degenerate(w.points, f.v)) { f.dead = true; w.removedDegenerate++; }
  }
}

export function weld(mesh, { eps = 1e-4, preserveParts } = {}) {
  const w = unpack(mesh), groups = [...parts(w)];
  // 按去退化面之前的部件号定：只剩退化面的部件仍占着顶点，不隔离会把别的部件焊过去。
  preserveParts ??= new Set(mesh.triPart ?? []).size > 1;
  eps = Math.max(1e-8, eps);
  const claimed = new Set();
  let merged = 0;
  for (const faces of preserveParts ? groups : [w.faces]) {
    const vertices = preserveParts ? [...new Set(faces.flatMap(f => f.v))].sort(ascending) : w.points.keys();
    const grid = new Map(), remap = new Map();
    for (const v of vertices) {
      const p = w.points[v], [x, y, z] = p.map(c => Math.floor(c / eps));
      let winner = Infinity;
      for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) for (let dz = -1; dz <= 1; dz++) {
        const bucket = grid.get([x+dx, y+dy, z+dz].join(','));
        if (bucket) for (const i of bucket) {
          if (i < winner && length(sub(p, w.points[i])) <= eps) winner = i;
        }
      }
      if (winner !== Infinity) {
        remap.set(v, remap.get(winner));
        merged++;
      } else {
        append(grid, [x,y,z].join(','), v);
        remap.set(v, claimed.has(v) ? duplicate(w, v) : v);
        claimed.add(v);
      }
    }
    for (const f of faces) f.v = f.v.map(v => remap.get(v));
  }
  discardCollapsed(w);
  return { mesh: compact(w), merged, removedDegenerate: w.removedDegenerate };
}

function vertexStars(faces) {
  const stars = new Map();
  for (const f of faces) for (const v of f.v) append(stars, v, f);
  return stars;
}

function splitFans(w, faces) {
  let split = 0;
  const stars = vertexStars(faces);
  for (const v of [...stars.keys()].sort(ascending)) {
    const star = stars.get(v);
    const spokes = new Map();
    for (const f of star) for (const i of f.v) if (i !== v) append(spokes, i, f);
    const seen = new Set(), fans = [];
    let anyClosed = false;
    for (const seed of star) {
      if (seen.has(seed)) continue;
      const queue = [seed];
      seen.add(seed);
      let closed = true;
      for (let j = 0; j < queue.length; j++) for (const i of queue[j].v) {
        if (i === v) continue;
        const around = spokes.get(i);
        if (around.length !== 2) closed = false;
        for (const f of around) if (!seen.has(f)) { seen.add(f); queue.push(f); }
      }
      fans.push(queue);
      anyClosed ||= closed;
    }
    if (anyClosed) for (const fan of fans.slice(1)) {
      const id = duplicate(w, v);
      for (const f of fan) f.v[f.v.indexOf(v)] = id;
      split++;
    }
  }
  return split;
}

export function repairNonManifold(mesh, { maxRounds = 8 } = {}) {
  const w = unpack(mesh);
  let removedDuplicates = 0, removedNonManifold = 0, splitVertices = 0;
  for (const group of parts(w)) {
    const seen = new Set(), faces = [];
    for (const f of group) {
      const key = [...f.v].sort(ascending).join(',');
      if (seen.has(key)) { f.dead = true; removedDuplicates++; }
      else { seen.add(key); faces.push(f); }
    }
    if (maxRounds >= 1) {
      const { tris, triNbr, nonManifoldEdges } = adjacency(w, faces);
      if (nonManifoldEdges) {
        const edges = new Map(), areas = new Float64Array(faces.length);
        for (let h = 0; h < tris.length; h++) if (triNbr[h] === -2) {
          const t = Math.floor(h / 3);
          areas[t] = length(normal(w.points, faces[t].v));
          append(edges, edgeKey(tris[h], tris[next(h)]), t);
        }
        for (const incident of edges.values()) {
          let first = -1, second = -1;
          // 半边已按面号扫描，相同面积的后来者不挤掉先到者。
          for (const t of incident) {
            if (first < 0 || areas[t] > areas[first]) { second = first; first = t; }
            else if (second < 0 || areas[t] > areas[second]) second = t;
          }
          for (const t of incident) if (t !== first && t !== second && !faces[t].dead) {
            faces[t].dead = true;
            removedNonManifold++;
          }
        }
      }
    }
    splitVertices += splitFans(w, faces.filter(f => !f.dead));
  }
  // 同轮删除各超额边的淘汰面并集；删面只会降低边的重数，一轮后已达不动点。
  return { mesh: pack(w), removedDuplicates, removedDegenerate: w.removedDegenerate,
    removedNonManifold, splitVertices, rounds: Number(removedNonManifold > 0) };
}

export function pruneComponents(mesh, { minRatio = 0.01 } = {}) {
  const w = unpack(mesh);
  let removedComponents = 0, removedTris = 0;
  for (const group of parts(w)) {
    const { triComp, components } = adjacency(w, group), areas = new Float64Array(components);
    let largest = 0;
    for (let i = 0; i < group.length; i++) {
      areas[triComp[i]] += length(normal(w.points, group[i].v));
      largest = Math.max(largest, areas[triComp[i]]);
    }
    const small = Uint8Array.from(areas, a => a < largest * minRatio);
    for (const flag of small) removedComponents += flag;
    for (let i = 0; i < group.length; i++) if (small[triComp[i]]) { group[i].dead = true; removedTris++; }
  }
  return { mesh: compact(w), removedComponents, removedTris, removedDegenerate: w.removedDegenerate };
}

function aliasesByPosition(points) {
  const ids = new Map();
  return points.map((p, i) => {
    const key = posKey(p);
    if (!ids.has(key)) ids.set(key, i);
    return ids.get(key);
  });
}

export function fixNormals(mesh) {
  const w = unpack(mesh), aliases = aliasesByPosition(w.points);
  let flippedTris = 0, flippedComponents = 0;
  for (const faces of parts(w)) {
    const { tris, triNbr } = adjacency(w, faces, aliases);
    const flip = new Int8Array(faces.length).fill(-1);
    for (let seed = 0; seed < faces.length; seed++) {
      if (flip[seed] >= 0) continue;
      const queue = [seed], origin = w.points[faces[seed].v[0]], junctions = new Map();
      flip[seed] = 0;
      let closed = true, volume6 = 0;
      for (let i = 0; i < queue.length; i++) {
        const t = queue[i], v = faces[t].v;
        volume6 += (flip[t] ? -1 : 1) * dot(sub(w.points[v[0]], origin), normal(w.points, v));
        for (let h = 3*t; h < 3*t+3; h++) {
          const n = triNbr[h];
          if (n === -1) { closed = false; continue; }
          if (n === -2) {
            // 两个闭壳可以共用一条边。只数属于当前传播块的半边，不越过它。
            const key = edgeKey(tris[h],tris[next(h)]);
            junctions.set(key,(junctions.get(key) ?? 0)+1);
            continue;
          }
          if (flip[n] >= 0) continue;
          let same = 0;
          for (let e = 3*n; e < 3*n+3; e++) {
            if (tris[e] === tris[h] && tris[next(e)] === tris[next(h)]) same = 1;
          }
          flip[n] = flip[t] ^ same;
          queue.push(n);
        }
      }
      for (const count of junctions.values()) if (count === 1) closed = false;
      const inward = closed && volume6 < 0;
      if (inward) flippedComponents++;
      for (const t of queue) if (flip[t] ^ Number(inward)) {
        const v = faces[t].v;
        [v[1], v[2]] = [v[2], v[1]];
        flippedTris++;
      }
    }
  }
  return { mesh: pack(w), flippedTris, flippedComponents, removedDegenerate: w.removedDegenerate };
}

// 按面号和局部边号起步，沿原边反向走。回到路径上的任何一点即剪出一个简单环。
function boundaryRings({ tris, triNbr }) {
  const exits = new Map(), incidents = new Map(), used = new Uint8Array(tris.length), rings = [];
  for (let h = 0; h < tris.length; h++) if (triNbr[h] === -1) {
    append(exits, tris[next(h)], h);
    append(incidents, tris[h], h);
    append(incidents, tris[next(h)], h);
  }
  function available(list) {
    while (list?.length && used[list.at(-1)]) list.pop();
    return list?.at(-1);
  }
  for (const list of exits.values()) list.reverse();
  for (const list of incidents.values()) list.reverse();
  for (let start = 0; start < tris.length; start++) {
    if (triNbr[start] !== -1 || used[start]) continue;
    let h = start, v = tris[next(h)];
    const path = [v], edges = [], at = new Map([[v, 0]]);
    while (h !== undefined) {
      used[h] = 1;
      edges.push(h);
      v = v === tris[h] ? tris[next(h)] : tris[h];
      if (at.has(v)) {
        const k = at.get(v), ring = path.slice(k);
        if (ring.length >= 3) rings.push({ ring, face: Math.floor(edges[k] / 3) });
        for (let i = k+1; i < path.length; i++) at.delete(path[i]);
        path.length = k+1;
        edges.length = k;
      } else { at.set(v, path.length); path.push(v); }
      // 朝向混乱时仍可按无向边测量边界。
      h = available(exits.get(v)) ?? available(incidents.get(v));
    }
  }
  return rings;
}

function dominant(v) {
  let k = 0;
  for (let i = 1; i < 3; i++) if (Math.abs(v[i]) > Math.abs(v[k])) k = i;
  return k;
}

const turn = (a,b,c) => (b[0]-a[0])*(c[1]-a[1]) - (b[1]-a[1])*(c[0]-a[0]);

function ringNormal(points, ring) {
  const n = [0,0,0], ref = points[ring[0]];
  for (let i = 0; i < ring.length; i++) {
    const term = cross(sub(points[ring[i]], ref), sub(points[ring[(i+1)%ring.length]], ref));
    for (let k = 0; k < 3; k++) n[k] += term[k];
  }
  return n;
}

function projectRing(points, ring) {
  const n = ringNormal(points, ring), ref = points[ring[0]];
  if (!length(n)) return null;
  // 避开与法线最接近的坐标轴建正交基，保留投影平面内的面积、周长比例。
  const axis = unit(n), k = dominant(axis), seed = [0,0,0];
  seed[(k+1)%3] = 1;
  const u = unit(cross(seed, axis)), v = cross(axis, u);
  const xy = ring.map(i => { const d = sub(points[i], ref); return [dot(d,u), dot(d,v)]; });
  return xy.every(p => Number.isFinite(p[0]) && Number.isFinite(p[1])) ? xy : null;
}

function segmentsMeet(a,b,c,d) {
  if ([0,1].some(k => Math.max(a[k],b[k]) < Math.min(c[k],d[k]) ||
    Math.max(c[k],d[k]) < Math.min(a[k],b[k]))) return false;
  return Math.sign(turn(a,b,c))*Math.sign(turn(a,b,d)) <= 0 &&
    Math.sign(turn(c,d,a))*Math.sign(turn(c,d,b)) <= 0;
}

// 在局部缓冲区内试切，失败时不留下半个补片。
function clip(points, ring, occupied, valid = () => true) {
  const xy = projectRing(points, ring);
  if (!xy) return null;
  const count = ring.length, order = ring.map((_,i) => i), result = [];
  for (let i = 0; i < count; i++) for (let j = i+2; j < count; j++) {
    if ((j+1)%count !== i && segmentsMeet(xy[i], xy[(i+1)%count], xy[j], xy[(j+1)%count])) return null;
  }
  // 逐轮结果与每轮全量重算相同：切掉 b 只改变两个邻居的三角形；
  // 其余候选三角形不变，删点只会解除遮挡，故只需为被 b 挡住的候选重找挡路点。
  const prev = order.map(i => (i+count-1)%count), after = order.map(i => (i+1)%count);
  const alive = new Uint8Array(count).fill(1), quality = new Float64Array(count), blocker = new Int32Array(count);
  const findBlocker = b => {
    const a = prev[b], c = after[b];
    for (let i = after[c]; i !== a; i = after[i]) {
      if (turn(xy[a],xy[b],xy[i]) >= 0 && turn(xy[b],xy[c],xy[i]) >= 0 && turn(xy[c],xy[a],xy[i]) >= 0) return i;
    }
    return -1;
  };
  const evaluate = b => {
    const a = prev[b], c = after[b], area2 = turn(xy[a],xy[b],xy[c]);
    quality[b] = -1;
    blocker[b] = -1;
    if (area2 <= 0 || occupied(ring[a],ring[c]) || !valid([ring[a],ring[b],ring[c]])) return;
    const dist = (i,k) => Math.hypot(xy[i][0]-xy[k][0], xy[i][1]-xy[k][1]);
    quality[b] = area2 / (dist(a,b)+dist(b,c)+dist(c,a))**2;
    blocker[b] = findBlocker(b);
  };
  for (let b = 0; b < count; b++) evaluate(b);
  for (let left = count; left > 3; left--) {
    let best = -1;
    for (let b = 0; b < count; b++) {
      // 溢出成 NaN 的质量分不算合法耳。
      if (!alive[b] || blocker[b] >= 0 || !(quality[b] >= 0)) continue;
      if (best < 0 || quality[b] > quality[best] || (quality[b] === quality[best] && ring[b] < ring[best])) best = b;
    }
    if (best < 0) return null;
    const a = prev[best], c = after[best];
    result.push([ring[a], ring[best], ring[c]]);
    alive[best] = 0;
    after[a] = c; prev[c] = a;
    evaluate(a); evaluate(c);
    for (let b = after[c]; b !== a; b = after[b]) if (blocker[b] === best) blocker[b] = findBlocker(b);
  }
  const rest = order.filter(i => alive[i]);
  const last = rest.map(i => ring[i]);
  if (turn(...rest.map(i => xy[i])) <= 0 || !valid(last)) return null;
  result.push(last);
  return result;
}

export function fillHoles(mesh, { maxEdges = 512 } = {}) {
  const w = unpack(mesh);
  let filled = 0, skipped = 0, addedTris = 0;
  for (const group of parts(w)) {
    const adj = adjacency(w, group);
    if (!adj.boundaryEdges) continue;
    const edges = new Set();
    for (let h = 0; h < adj.tris.length; h++) edges.add(edgeKey(adj.tris[h], adj.tris[next(h)]));
    for (const { ring, face } of boundaryRings(adj)) {
      if (ring.length > maxEdges) { skipped++; continue; }
      // 投影舍入、质心落在环上或环外、坐标溢出都会交出零面积、反向或非有限的面，一律不收；
      // 环法向溢出时单位化得 NaN，这个洞同样不补。
      const n = unit(ringNormal(w.points, ring));
      const acceptable = patch => patch && patch.every(ids => {
        const m = normal(w.points, ids), p = ids.map(i => w.points[i]);
        const edge2 = Math.max(...p.map((a,i) => { const d = sub(p[(i+1)%3], a); return dot(d,d); }));
        return length(m) > 1e-12*edge2 && dot(m, n) > 0;
      });
      let patch = clip(w.points, ring, (a,b) => edges.has(edgeKey(a,b)));
      if (!acceptable(patch)) {
        const center = [0,0,0];
        for (const v of ring) for (let k = 0; k < 3; k++) center[k] += w.points[v][k] / ring.length;
        const v = w.points.push(center) - 1;
        w.origin.push(-1);
        patch = ring.map((a,i) => [a, ring[(i+1)%ring.length], v]);
        if (!acceptable(patch)) {
          w.points.pop(); w.origin.pop();
          skipped++;
          continue;
        }
      }
      for (const v of patch) {
        w.faces.push({ v, src: group[face].src });
        for (let i = 0; i < 3; i++) edges.add(edgeKey(v[i],v[(i+1)%3]));
      }
      filled++;
      addedTris += patch.length;
    }
  }
  return { mesh: pack(w), filled, skipped, addedTris, removedDegenerate: w.removedDegenerate };
}

function principalAxes(matrix) {
  const axes = [[1,0,0], [0,1,0], [0,0,1]];
  // 每次消去绝对值最大的非对角元；收敛尺度取双精度相对舍入误差。
  // 三维循环在收敛区为二次收敛，以尾数位数作为旋转次数上界。
  for (let step = 0; step < 53; step++) {
    let p = 0, q = 1;
    for (const [i,j] of [[0,2],[1,2]]) if (Math.abs(matrix[i][j]) > Math.abs(matrix[p][q])) { p = i; q = j; }
    const off = matrix[p][q];
    if (Math.abs(off) <= Number.EPSILON * Math.max(matrix[0][0],matrix[1][1],matrix[2][2])) break;
    const theta = Math.atan2(2*off, matrix[q][q]-matrix[p][p]) / 2;
    const c = Math.cos(theta), s = Math.sin(theta), k = 3-p-q;
    const pp = matrix[p][p], qq = matrix[q][q], kp = matrix[k][p], kq = matrix[k][q];
    matrix[p][p] = c*c*pp - 2*s*c*off + s*s*qq;
    matrix[q][q] = s*s*pp + 2*s*c*off + c*c*qq;
    matrix[p][q] = matrix[q][p] = 0;
    matrix[p][k] = matrix[k][p] = c*kp-s*kq;
    matrix[q][k] = matrix[k][q] = s*kp+c*kq;
    for (let j = 0; j < 3; j++) {
      const a = axes[p][j], b = axes[q][j];
      axes[p][j] = c*a-s*b;
      axes[q][j] = s*a+c*b;
    }
  }
  let shortest = 0;
  for (const i of [1,2]) if (matrix[i][i] < matrix[shortest][shortest]) shortest = i;
  const [a,b] = [0,1,2].filter(i => i !== shortest);
  return matrix[a][a] >= matrix[b][b] ? [axes[shortest],axes[b],axes[a]] : [axes[shortest],axes[a],axes[b]];
}

function planeClusters(samples) {
  const groups = [], threshold = Math.cos(10*DEG);
  for (const { n, weight } of samples) {
    let best, cosine = -1;
    for (const g of groups) {
      const d = Math.abs(dot(n,g.axis));
      if (d >= threshold && d > cosine) { best = g; cosine = d; }
    }
    if (!best) { best = { axis: n, sum: [0,0,0], area: 0 }; groups.push(best); }
    const signed = dot(n,best.axis) < 0 ? -weight : weight;
    for (let k = 0; k < 3; k++) best.sum[k] += signed*n[k];
    best.area += weight;
    best.axis = unit(best.sum);
  }
  return groups;
}

function canonical(axis) {
  return axis[dominant(axis)] < 0 ? axis.map(x => -x) : axis;
}

export function alignPrincipal(mesh, { up = 'y' } = {}) {
  if (up !== 'y' && up !== 'z') throw new RangeError("up 只接受 'y' 或 'z'");
  const w = unpack(mesh), weights = new Float64Array(w.points.length), samples = [];
  const rotation = new Float64Array([1,0,0,0,1,0,0,0,1]);
  let method = 'pca';
  if (w.faces.length) {
    const ref = w.points[w.faces[0].v[0]], center = [0,0,0];
    let total = 0;
    for (const { v } of w.faces) {
      const raw = normal(w.points,v), weight = length(raw);
      samples.push({ n: raw.map(x => x/weight), weight });
      total += weight;
      for (const i of v) weights[i] += weight/3;
    }
    for (let i = 0; i < weights.length; i++) for (let k = 0; k < 3; k++) {
      center[k] += (w.points[i][k]-ref[k])*(weights[i]/total);
    }
    const cov = [[0,0,0],[0,0,0],[0,0,0]];
    for (let i = 0; i < weights.length; i++) {
      const d = sub(sub(w.points[i],ref),center);
      for (let k = 0; k < 3; k++) for (let j = 0; j < 3; j++) cov[k][j] += d[k]*d[j]*(weights[i]/total);
    }
    const axes = principalAxes(cov), groups = planeClusters(samples);
    const largest = groups.reduce((a,b) => b.area > a.area ? b : a);
    let vertical = axes[0];
    if (largest.area >= total/4) {
      method = 'planes';
      const sum = [0,0,0], threshold = Math.cos(12*DEG);
      for (const { n, weight } of samples) {
        const d = dot(largest.axis,n);
        if (Math.abs(d) >= threshold) for (let k = 0; k < 3; k++) sum[k] += Math.sign(d)*weight*n[k];
      }
      if (length(sum)) vertical = unit(sum);
      else vertical = largest.axis;
    }
    vertical = canonical(vertical);
    let min = Infinity, max = -Infinity;
    for (const p of w.points) {
      const y = dot(sub(p,ref),vertical);
      min = Math.min(min,y); max = Math.max(max,y);
    }
    if (dot(center,vertical) > min/2 + max/2) vertical = vertical.map(x => -x);
    let second;
    for (const g of groups) {
      if (Math.abs(dot(g.axis,vertical)) <= Math.sin(10*DEG) && (!second || g.area > second.area)) second = g;
    }
    const project = axis => { const h = dot(axis,vertical); return axis.map((x,k) => x-h*vertical[k]); };
    let horizontal = project(second?.axis ?? axes[2]);
    if (length(horizontal) <= Number.EPSILON) horizontal = project(axes[1]);
    // 叉积再正交化，避免近乎平行的投影放大法线方向的舍入误差。
    const side = unit(cross(vertical,horizontal)), x = canonical(unit(cross(side,vertical)));
    const rows = up === 'y' ? [x, vertical, cross(x,vertical)] : [x, cross(vertical,x), vertical];
    rotation.set(rows.flat());
    w.points = w.points.map(p => rows.map(axis => dot(axis,p)));
  }
  return { mesh: pack(w), rotation, method, removedDegenerate: w.removedDegenerate };
}

export function flattenBase(mesh, { tol } = {}) {
  const w = unpack(mesh), bounds = meshBounds(mesh), base = bounds.min[1];
  tol ??= Math.max(bounds.size[1]*1e-3, 1e-6);
  let snapped = 0, changed = base !== 0;
  for (const p of w.points) {
    p[1] -= base;
    if (p[1] <= tol) {
      changed ||= p[1] !== 0;
      p[1] = 0;
      snapped++;
    }
  }
  discardCollapsed(w);
  return { mesh: pack(w), snapped: changed ? snapped : 0, offset: base === 0 ? 0 : -base,
    removedDegenerate: w.removedDegenerate };
}

// 去掉中心顶点后，各邻面剩下的有向边必须首尾相接且恰好走完一圈。
function orderedFan(v, star) {
  const forward = new Map();
  for (const f of star) {
    const k = f.v.indexOf(v), a = f.v[(k+1)%3], b = f.v[(k+2)%3];
    if (forward.has(a)) return null;
    forward.set(a, { b, f });
  }
  const ring = [], faces = [];
  const start = forward.keys().next().value;
  let i = start;
  do {
    const edge = forward.get(i);
    if (!edge) return null;
    ring.push(i); faces.push(edge.f);
    forward.delete(i);
    i = edge.b;
  } while (i !== start);
  return forward.size ? null : { ring, faces };
}

function uvSeams(w, group) {
  const uv = w.mesh.uvs, first = new Map(), seams = new Set();
  if (uv) for (const v of vertexStars(group).keys()) {
    const key = posKey(w.points[v]), i = first.get(key);
    if (i === undefined) first.set(key, v);
    else if (uv[2*i] !== uv[2*v] || uv[2*i+1] !== uv[2*v+1]) seams.add(key);
  }
  return seams;
}

function replacement(w, v, star, occupied, limit) {
  if (star.size < 3) return null;
  const fan = orderedFan(v,star);
  if (!fan) return null;
  const { ring, faces } = fan;
  const mat = w.mesh.triMat?.[faces[0].src];
  if (faces.some(f => w.mesh.triMat?.[f.src] !== mat)) return null;
  const normals = faces.map(f => unit(normal(w.points,f.v)));
  function coplanar(ns) {
    for (let i = 1; i < ns.length; i++) for (let j = 0; j < i; j++) if (dot(ns[i],ns[j]) < limit) return false;
    return true;
  }
  const cut = (polygon,ns) => clip(w.points, polygon, occupied, ids => {
    const n = unit(normal(w.points,ids));
    return ns.every(other => dot(n,other) >= limit);
  });
  if (coplanar(normals)) return cut(ring,normals);
  // 直折线必须把环切成两段连续的平面扇。相邻面超出容差的位置必为分界；
  // 在两类容差重叠处枚举其余可能的端点，避免按遇见顺序贪心错分。
  const order = ring.map((_,i) => i).sort((i,j) => ring[i]-ring[j]);
  const required = order.filter(i => dot(normals[i],normals.at(i-1)) < limit);
  if (required.length > 2) return null;
  const spokes = ring.map(i => unit(sub(w.points[i],w.points[v])));
  for (const i of required.length ? [required[0]] : order) for (const j of required.length === 2 ? [required[1]] : order) {
    const a = Math.min(i,j), b = Math.max(i,j), span = b-a;
    if (span < 2 || ring.length-span < 2 || -dot(spokes[a],spokes[b]) < limit || occupied(ring[a],ring[b])) continue;
    const left = normals.slice(a,b), right = normals.slice(b).concat(normals.slice(0,a));
    if (!coplanar(left) || !coplanar(right)) continue;
    const first = cut(ring.slice(a,b+1),left);
    if (!first) continue;
    const second = cut(ring.slice(b).concat(ring.slice(0,a+1)),right);
    if (second) return first.concat(second);
  }
  return null;
}

// 两个分片线性函数在同一多边形上处处相等，当且仅当在公共细分的顶点上相等：环上的点必然相等，
// 另需比较被移除点本身，以及旧辐条与新对角线的交点。任何一处差出可见量时保留这颗点。
function interpolates(w, v, star, patch, limit) {
  const { uvs, colors } = w.mesh;
  if (!uvs && !colors) return true;
  const p = w.points[v];
  let best, weights, lowest = -Infinity;
  for (const ids of patch) {
    const [a,b,c] = ids.map(i => w.points[i]), n = normal(w.points, ids), nn = dot(n,n);
    const wa = dot(cross(sub(c,b), sub(p,b)), n)/nn, wb = dot(cross(sub(a,c), sub(p,c)), n)/nn;
    const ws = [wa, wb, 1-wa-wb], low = Math.min(...ws);
    if (low > lowest) { lowest = low; best = ids; weights = ws; }
  }
  // 坐标极小或极大时权重下溢成 NaN，找不到所在的面，只能保留。点落在边上时最小权重带舍入。
  if (!(lowest >= -1e-9)) return false;
  const differs = (data, size, tol, oldIds, oldWs, newIds, newWs) => {
    for (let k = 0; k < size; k++) {
      let before = 0, after = 0;
      for (let i = 0; i < oldIds.length; i++) before += oldWs[i]*data[size*w.origin[oldIds[i]]+k];
      for (let i = 0; i < newIds.length; i++) after += newWs[i]*data[size*w.origin[newIds[i]]+k];
      if (!(Math.abs(after - before) <= tol)) return true;
    }
    return false;
  };
  const same = (...args) => !(colors && differs(colors, 3, 1/255, ...args)) && !(uvs && differs(uvs, 2, 1e-5, ...args));
  if (!same([v], [1], best, weights)) return false;
  const { ring, faces } = orderedFan(v, star), at = new Map(ring.map((r,i) => [r,i]));
  const faceNormals = faces.map(f => unit(normal(w.points, f.v)));
  for (const ids of patch) {
    const n = unit(normal(w.points, ids)), k = dominant(n);
    const flat = i => [w.points[i][(k+1)%3], w.points[i][(k+2)%3]];
    for (let e = 0; e < 3; e++) {
      const a = ids[e], b = ids[(e+1)%3], gap = (at.get(b)-at.get(a)+ring.length) % ring.length;
      // 环边不是内部边；内部边在相邻两个新面里各出现一次，只算一次。
      if (gap === 1 || gap === ring.length-1 || a > b) continue;
      const A = flat(v), C = flat(a), D = flat(b), cd = [D[0]-C[0], D[1]-C[1]], ac = [C[0]-A[0], C[1]-A[1]];
      for (let i = 0; i < ring.length; i++) {
        const r = ring[i];
        // 只比与这张新面同一平面的辐条：直折线另一侧的辐条投影过来会假相交。
        if (r === a || r === b || !(dot(faceNormals[i], n) >= limit || dot(faceNormals.at(i-1), n) >= limit)) continue;
        const B = flat(r), ab = [B[0]-A[0], B[1]-A[1]], den = ab[0]*cd[1] - ab[1]*cd[0];
        const s = (ac[0]*cd[1] - ac[1]*cd[0])/den, t = (ac[0]*ab[1] - ac[1]*ab[0])/den;
        if (s > 0 && s < 1 && t > 0 && t < 1 && !same([v,r], [1-s,s], [a,b], [1-t,t])) return false;
      }
    }
  }
  return true;
}

export function simplifyPlanar(mesh, { angleDeg = 1 } = {}) {
  const w = unpack(mesh), deleted = new Set(), limit = Math.cos(angleDeg*DEG);
  for (const group of parts(w)) {
    const stars = vertexStars(group), seams = uvSeams(w,group);
    for (const [v,faces] of stars) stars.set(v,new Set(faces));
    const vertices = [...stars.keys()].sort(ascending);
    const occupied = (a,b) => {
      for (const f of stars.get(a)) if (f.v.includes(b)) return true;
      return false;
    };
    let changed;
    do {
      changed = false;
      for (const v of vertices) {
        const star = stars.get(v);
        if (!star.size || (seams.size && seams.has(posKey(w.points[v])))) continue;
        const patch = replacement(w,v,star,occupied,limit);
        if (!patch || !interpolates(w,v,star,patch,limit)) continue;
        const src = star.values().next().value.src;
        for (const f of star) {
          f.dead = true;
          for (const id of f.v) stars.get(id).delete(f);
        }
        for (const ids of patch) {
          const f = { v: ids, src };
          w.faces.push(f);
          for (const id of ids) stars.get(id).add(f);
        }
        deleted.add(v);
        changed = true;
      }
    } while (changed);
  }
  for (const f of w.faces) if (!f.dead) for (const v of f.v) deleted.delete(v);
  return { mesh: pack(w, i => !deleted.has(i)), removedVerts: deleted.size, removedDegenerate: w.removedDegenerate };
}

export function topologyStats(mesh) {
  const w = unpack(mesh, true), count = mesh.tris.length/3;
  let irregular = 0, interior = 0, small = 0, boundaryLoops = 0, minAngle = Infinity, maxAspect = 0;
  for (const group of parts(w)) {
    const adj = adjacency(w,group), neighbors = new Map(), boundary = new Set();
    for (let h = 0; h < adj.tris.length; h++) {
      const a = adj.tris[h], b = adj.tris[next(h)];
      if (!neighbors.has(a)) neighbors.set(a,new Set());
      if (!neighbors.has(b)) neighbors.set(b,new Set());
      if (a !== b) { neighbors.get(a).add(b); neighbors.get(b).add(a); }
      if (adj.triNbr[h] === -1) { boundary.add(a); boundary.add(b); }
    }
    for (const [v,adjacent] of neighbors) if (!boundary.has(v)) {
      interior++;
      if (Math.abs(adjacent.size-6) >= 2) irregular++;
    }
    for (const { ring } of boundaryRings(adj)) {
      boundaryLoops++;
      if (ring.length <= 8) small++;
    }
    for (const { v } of group) {
      const edges = v.map((a,i) => sub(w.points[v[(i+1)%3]],w.points[a]));
      const area2 = length(normal(w.points,v)), longest = Math.max(...edges.map(length));
      if (!area2) continue;
      maxAspect = Math.max(maxAspect, longest*(longest/area2));
      for (let i = 0; i < 3; i++) minAngle = Math.min(minAngle, Math.atan2(area2,-dot(edges[i],edges.at(i-1))));
    }
  }
  return { valIrr: interior ? irregular/interior : 0, sl1k: count ? small/count*1000 : 0,
    zfPct: count ? w.removedDegenerate/count*100 : 0, minAngleDeg: minAngle === Infinity ? 0 : minAngle/DEG,
    maxAspect, boundaryLoops };
}
