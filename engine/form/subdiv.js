// 北冥引擎 · 三角网格 Loop 细分，可反推控制点，使极限曲面插值输入位置。
//   subdivideLoop(mesh, { levels = 1, compensate = true, creaseCos = 0.5, maxTris = 2_000_000 } = {})
//   输入 RawMesh、细分层数、补偿开关、折痕余弦门槛和面数上限。
//   levels 只接受 [1, 10] 内的整数，超出面数预算也会报错。
//   输入折痕的两条出边方向点积大于 −creaseCos 时固定该角点，各层继承；−1 关闭此判定。
//   只碰到一条折痕边的点（折痕的尽头）：开着补偿时固定不动，曲面照样穿过它；不补偿时按光滑点细分。
//   返回 { mesh, levels, tris, residual, capped, reverted, flipped }。
//   residual 是最终采用的控制点的最大极限位置误差（米）：开着补偿时是没补上的部分，不补偿时是细分本身让曲面
//   离开原顶点的距离（折痕尽头的点按光滑权重近似）。capped 是末轮限位点数。
//   reverted 是为避免翻面而清零补偿位移的拓扑点数：细分到最后一层后，逐面和它在输入里的祖先面比朝向，
//   反了就撤掉那个祖先面三个顶点的补偿重做，最多四轮；局部撤不动或四轮没撤干净就全部撤掉再试一次。
//   各轮里取反向面最少的一轮，一样少取先出现的，所以撤了也不见好时补偿原样保留。最多做六遍完整细分。
//   flipped 是最终结果里法向与祖先面法向点积不大于零的面数，零面积的面和垂直的面也算在内；
//   细分本身就翻面（不补偿也翻）时不为零。
//   每层细分后按坐标重新认同一个点：两处本不相连的面细分后恰好落到同一坐标，会被当成相连。
import { buildAdjacency, makeMesh } from './bvh.js';

const next = h => h % 3 === 2 ? h - 2 : h + 1;
const prev = h => h % 3 === 0 ? h + 2 : h - 1;

function edgeKey(a, b, stride) {
  const lo = Math.min(a, b), hi = Math.max(a, b);
  const key = lo * stride + hi;
  return Number.isSafeInteger(key) ? key : lo + ',' + hi;
}

function comparePosition(verts, a, b) {
  return verts[3*a] - verts[3*b] || verts[3*a+1] - verts[3*b+1] || verts[3*a+2] - verts[3*b+2];
}

function representatives(verts) {
  const order = Uint32Array.from({ length: verts.length / 3 }, (_, i) => i);
  order.sort((a, b) => comparePosition(verts, a, b) || a - b);
  const rep = new Uint32Array(order.length);
  let first = order[0];
  for (const i of order) {
    if (verts[3*i] !== verts[3*first] || verts[3*i+1] !== verts[3*first+1] ||
        verts[3*i+2] !== verts[3*first+2]) first = i;
    rep[i] = first;
  }
  return rep;
}

function areaVector(verts, tris, h, out, i) {
  const a = 3*tris[h], b = 3*tris[h+1], c = 3*tris[h+2];
  const u = verts[b] - verts[a], v = verts[b+1] - verts[a+1], w = verts[b+2] - verts[a+2];
  const x = verts[c] - verts[a], y = verts[c+1] - verts[a+1], z = verts[c+2] - verts[a+2];
  out[i] = v*z - w*y;
  out[i+1] = w*x - u*z;
  out[i+2] = u*y - v*x;
}

function faceNormals(verts, tris) {
  // 第四分量存模长，边上只需点积与乘法。
  const normals = new Float64Array(tris.length / 3 * 4);
  for (let h = 0, i = 0; h < tris.length; h += 3, i += 4) {
    areaVector(verts, tris, h, normals, i);
    normals[i+3] = Math.hypot(normals[i], normals[i+1], normals[i+2]);
  }
  return normals;
}

// 从一张关联面出发，只跨过含 v 的边；连不到的面属于另一片扇。
function fanSize(v, start, tris, triNbr, visited, stack) {
  stack.push(start);
  visited[start] = v;
  let count = 0;
  while (stack.length) {
    const t = stack.pop();
    count++;
    let h = 3*t;
    while (tris[h] !== v) h++;
    for (const other of [triNbr[h], triNbr[prev(h)]]) {
      if (other < 0 || visited[other] === v) continue;
      visited[other] = v;
      stack.push(other);
    }
  }
  return count;
}

const CREASE = -1, ANGLE_CREASE = -2;

function sharpTurn(verts, i, [a, b], creaseCos) {
  const x = verts[3*a]-verts[3*i], y = verts[3*a+1]-verts[3*i+1], z = verts[3*a+2]-verts[3*i+2];
  const u = verts[3*b]-verts[3*i], v = verts[3*b+1]-verts[3*i+1], w = verts[3*b+2]-verts[3*i+2];
  // 两个长度先相乘，判定不随两条边谁先谁后变。
  return x*u + y*v + z*w > -creaseCos * (Math.hypot(x,y,z) * Math.hypot(u,v,w));
}

function topology(mesh, rep, creaseCos, inherited, corners, pinDarts) {
  const n = rep.length, raw = mesh.tris;
  const welded = new Uint32Array(raw.length), parent = new Uint32Array(raw.length / 3);
  const marked = new Set();
  let faces = 0;
  for (let h = 0; h < raw.length; h += 3) {
    const a = rep[raw[h]], b = rep[raw[h+1]], c = rep[raw[h+2]];
    if (inherited) {
      for (let k = h; k < h+3; k++) {
        if (inherited[k]) marked.add(edgeKey(rep[raw[k]], rep[raw[next(k)]], n));
      }
    }
    if (a === b || b === c || c === a) continue;
    welded[3*faces] = a; welded[3*faces+1] = b; welded[3*faces+2] = c;
    parent[faces++] = h / 3;
  }
  const tris = welded.subarray(0, 3*faces);
  const { triNbr } = buildAdjacency({ verts: mesh.verts, tris });
  const normals = creaseCos > -1 ? faceNormals(mesh.verts, tris) : null;
  const rings = new Array(n), creases = new Array(n), masks = new Array(n);
  const singular = new Uint8Array(n), incidence = new Uint32Array(n), start = new Uint32Array(n);
  const edges = new Map(), opposite = new Uint32Array(tris.length);
  for (let h = 0; h < tris.length; h++) {
    const t = Math.floor(h / 3), a = tris[h], b = tris[next(h)], other = triNbr[h];
    incidence[a]++;
    start[a] = t;
    const key = edgeKey(a, b, n);
    if (edges.has(key)) continue;
    (rings[a] ??= []).push(b);
    (rings[b] ??= []).push(a);
    if (other === -2) singular[a] = singular[b] = 1;
    let angle = marked.has(key);
    if (normals && other >= 0) {
      const i = 4*t, j = 4*other;
      const dot = normals[i]*normals[j] + normals[i+1]*normals[j+1] + normals[i+2]*normals[j+2];
      // 两个模长先相乘：乘法可交换，判定不随两个面谁先谁后变。
      angle = dot < creaseCos * (normals[i+3] * normals[j+3]);
    }
    if (angle || other < 0 || mesh.triPart?.[parent[t]] !== mesh.triPart?.[parent[other]]) {
      edges.set(key, angle ? ANGLE_CREASE : CREASE);
      (creases[a] ??= []).push(b);
      (creases[b] ??= []).push(a);
    } else {
      let k = 3*other;
      while (tris[k] === a || tris[k] === b) k++;
      opposite[h] = tris[k];
      edges.set(key, h);
    }
  }
  const visited = new Int32Array(faces).fill(-1), stack = [];
  for (const v of corners) singular[rep[v]] = 1;
  const compare = (a, b) => comparePosition(mesh.verts, a, b);
  for (let i = 0; i < n; i++) {
    const ring = rings[i], sharp = creases[i]?.length ?? 0;
    if (!ring || singular[i] || sharp >= 3 || (!sharp && ring.length < 3)) continue;
    if (fanSize(i, start[i], tris, triNbr, visited, stack) !== incidence[i]) continue;
    if ((sharp === 1 && pinDarts) ||
        (sharp === 2 && creaseCos > -1 && sharpTurn(mesh.verts, i, creases[i], creaseCos))) {
      corners.push(i);
      continue;
    }
    ring.sort(compare);
    masks[i] = sharp === 2 ? creases[i].sort(compare) : ring;
  }
  return { rings, masks, edges, opposite, tris };
}

// 非角点的模板长度 2 表示折痕曲线，至少 3 表示曲面的一环。
function evaluate(points, i, mask, limit, out) {
  const n = mask.length;
  const weight = limit ? (n === 2 ? 1/6 : n === 3 ? 1/5 : 1/(2*n))
    : (n === 2 ? 1/8 : n === 3 ? 3/16 : 3/(8*n));
  const self = limit ? (n === 2 ? 2/3 : n === 3 ? 2/5 : 1/2)
    : (n === 2 ? 3/4 : n === 3 ? 7/16 : 5/8);
  let x = 0, y = 0, z = 0;
  for (const j of mask) {
    x += points[3*j]; y += points[3*j+1]; z += points[3*j+2];
  }
  out[0] = self*points[3*i] + weight*x;
  out[1] = self*points[3*i+1] + weight*y;
  out[2] = self*points[3*i+2] + weight*z;
}

function fitControls(verts, { rings, masks }) {
  let points = verts.slice(), updated = verts.slice();
  const limits = new Float64Array(masks.length), value = [0, 0, 0];
  for (let i = 0; i < masks.length; i++) {
    if (!masks[i]) continue;
    let sum = 0;
    for (const j of rings[i]) {
      sum += Math.hypot(verts[3*i]-verts[3*j], verts[3*i+1]-verts[3*j+1], verts[3*i+2]-verts[3*j+2]);
    }
    // 限位只防发散；会翻面的位移交给后面的翻面检查按点撤掉，不在这里一刀切地压小。
    limits[i] = 2.5 * sum / rings[i].length;
  }
  let capped = 0;
  for (let round = 0; round < 20; round++) {
    capped = 0;
    for (let i = 0; i < masks.length; i++) {
      if (!masks[i]) continue;
      evaluate(points, i, masks[i], true, value);
      const off = 3*i;
      for (let k = 0; k < 3; k++) updated[off+k] = points[off+k] + 1.15 * (verts[off+k] - value[k]);
      const x = updated[off]-verts[off], y = updated[off+1]-verts[off+1], z = updated[off+2]-verts[off+2];
      const length = Math.hypot(x, y, z);
      if (length > limits[i]) {
        const scale = limits[i] / length;
        updated[off] = verts[off] + x*scale;
        updated[off+1] = verts[off+1] + y*scale;
        updated[off+2] = verts[off+2] + z*scale;
        capped++;
      }
    }
    [points, updated] = [updated, points];
  }
  return { points, capped };
}

function limitResidual(verts, points, masks) {
  let residual = 0;
  const value = [0, 0, 0];
  for (let i = 0; i < masks.length; i++) {
    if (!masks[i]) continue;
    evaluate(points, i, masks[i], true, value);
    residual = Math.max(residual, Math.hypot(value[0]-verts[3*i], value[1]-verts[3*i+1], value[2]-verts[3*i+2]));
  }
  return residual;
}

function refine(mesh, rep, topo, points, carryAngles) {
  const raw = mesh.tris, n = rep.length, mids = new Uint32Array(raw.length), rawEdges = new Map();
  for (let h = 0; h < raw.length; h++) {
    const key = edgeKey(raw[h], raw[next(h)], n);
    let mid = rawEdges.get(key);
    if (mid === undefined) {
      mid = n + rawEdges.size;
      rawEdges.set(key, mid);
    }
    mids[h] = mid;
  }
  const size = n + rawEdges.size, verts = new Float64Array(3*size), tris = new Uint32Array(4*raw.length);
  const result = { verts, tris }, channels = [];
  for (const [name, width] of [['uvs', 2], ['colors', 3]]) {
    if (!mesh[name]) continue;
    const values = new Float32Array(width*size);
    values.set(mesh[name]);
    channels.push([values, width]);
    result[name] = values;
  }
  for (const name of ['triPart', 'triMat']) {
    if (!mesh[name]) continue;
    const values = new Uint16Array(tris.length / 3);
    for (let i = 0; i < mesh[name].length; i++) values.fill(mesh[name][i], 4*i, 4*i+4);
    result[name] = values;
  }
  if (mesh.partNames) result.partNames = mesh.partNames.slice();
  const value = [0, 0, 0];
  for (let i = 0; i < n; i++) {
    const r = rep[i];
    if (r !== i) verts.copyWithin(3*i, 3*r, 3*r+3);
    else if (topo.masks[i]) {
      evaluate(points, i, topo.masks[i], false, value);
      verts.set(value, 3*i);
    } else verts.set(points.subarray(3*r, 3*r+3), 3*i);
  }

  const inherited = carryAngles ? new Uint8Array(tris.length) : null;
  // 父面的三条边，在四个子面的 12 个半边槽中各占两段。
  const childHalves = [[0, 3], [4, 7], [8, 2]];
  let nextMid = n;
  for (let h = 0; h < raw.length; h += 3) {
    const a = raw[h], b = raw[h+1], c = raw[h+2], ab = mids[h], bc = mids[h+1], ca = mids[h+2];
    tris.set([a, ab, ca, ab, b, bc, ca, bc, c, ab, bc, ca], 4*h);
    for (let k = h; k < h+3; k++) {
      const u = raw[k], v = raw[next(k)], p = rep[u], q = rep[v], mid = mids[k];
      const edge = topo.edges.get(edgeKey(p, q, n));
      if (inherited && edge === ANGLE_CREASE) {
        const [first, second] = childHalves[k-h];
        inherited[4*h+first] = inherited[4*h+second] = 1;
      }
      if (mid !== nextMid) continue;
      nextMid++;
      for (let d = 0; d < 3; d++) {
        const ends = points[3*p+d] + points[3*q+d];
        verts[3*mid+d] = edge >= 0 ? 3/8*ends +
          1/8*(points[3*topo.tris[prev(edge)]+d] + points[3*topo.opposite[edge]+d]) : ends/2;
      }
      for (const [values, width] of channels) {
        for (let d = 0; d < width; d++) values[width*mid+d] = (values[width*u+d]+values[width*v+d])/2;
      }
    }
  }
  return { mesh: makeMesh(result), inherited };
}

// 各层细分一口气做完；第一层用给定的控制点，之后各层用上一层的结果。
function refineAll(input, rep, topo, points, levels, creaseCos, corners) {
  let { mesh, inherited } = refine(input, rep, topo, points, levels > 1 && creaseCos > -1);
  for (let layer = 1; layer < levels; layer++) {
    const r = representatives(mesh.verts), t = topology(mesh, r, -1, inherited, corners, false);
    ({ mesh, inherited } = refine(mesh, r, t, mesh.verts, layer+1 < levels && creaseCos > -1));
  }
  return mesh;
}

// 每个输入面的后代在输出里连续占 span 个面；返回有反向后代的输入面号和反向面总数。
function flippedParents(out, parents, span) {
  const normal = [0, 0, 0], faces = [];
  let count = 0;
  for (let f = 0, i = 0; i < parents.length; f++, i += 4) {
    if (parents[i+3] === 0) continue;
    let bad = 0;
    for (let k = 3*f*span; k < 3*(f+1)*span; k += 3) {
      areaVector(out.verts, out.tris, k, normal, 0);
      if (parents[i]*normal[0] + parents[i+1]*normal[1] + parents[i+2]*normal[2] <= 0) bad++;
    }
    if (bad) { faces.push(f); count += bad; }
  }
  return { faces, count };
}

export function subdivideLoop(mesh, { levels = 1, compensate = true, creaseCos = 0.5, maxTris = 2_000_000 } = {}) {
  if (!Number.isInteger(levels) || levels < 1 || levels > 10) throw new RangeError('levels 必须是 [1, 10] 内的整数');
  if (typeof compensate !== 'boolean') throw new RangeError('compensate 必须是布尔值');
  if (!Number.isInteger(maxTris) || maxTris < 1) throw new RangeError('maxTris 必须是正整数');
  if (!Number.isFinite(creaseCos) || creaseCos < -1 || creaseCos > 1) throw new RangeError('creaseCos 必须在 [-1, 1] 内');
  mesh = makeMesh(mesh);
  const count = mesh.tris.length / 3;
  if (!count) {
    const copy = Object.fromEntries(Object.entries(mesh).map(([key, values]) => [key, values.slice()]));
    return { mesh: makeMesh(copy), levels, tris: 0, residual: 0, capped: 0, reverted: 0, flipped: 0 };
  }
  const tris = count * 4 ** levels;
  if (tris > maxTris) {
    throw new RangeError('细分将生成 ' + tris + ' 个面，上限为 ' + maxTris);
  }
  const input = mesh.verts, rep = representatives(input), corners = [];
  const topo = topology(mesh, rep, creaseCos, null, corners, compensate);
  const parents = faceNormals(input, mesh.tris);
  let points = input, capped = 0, reverted = 0, best;
  if (compensate) ({ points, capped } = fitControls(input, topo));
  for (let round = 0; ; round++) {
    const out = refineAll(mesh, rep, topo, points, levels, creaseCos, corners);
    const bad = flippedParents(out, parents, 4 ** levels);
    // 撤了补偿反向面没变少就不采用：又细又尖的形状不补偿时曲面缩得更厉害，反向面反而更多。
    if (!best || bad.count < best.flipped) {
      best = { mesh: out, flipped: bad.count, reverted, points: compensate ? points.slice() : points };
    }
    if (!compensate || !bad.count) break;
    let changed = 0;
    const reset = v => {
      const k = 3*v;
      if (points[k] === input[k] && points[k+1] === input[k+1] && points[k+2] === input[k+2]) return;
      points.set(input.subarray(k, k+3), k);
      changed++;
    };
    if (round < 4) for (const f of bad.faces) for (let h = 3*f; h < 3*f+3; h++) reset(rep[mesh.tris[h]]);
    // 那几个角已经没有补偿可撤，或者四轮还没撤干净：全撤一次，好不好由上面的比较定。
    if (!changed) for (let v = 0; v < rep.length; v++) if (rep[v] === v) reset(v);
    if (!changed) break;
    reverted += changed;
  }
  return { mesh: best.mesh, levels, tris, residual: limitResidual(input, best.points, topo.masks), capped,
    reverted: best.reverted, flipped: best.flipped };
}
