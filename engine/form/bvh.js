// 北冥引擎 · 三角网格与四叉包围盒层次。位置为右手系、Y 向上的米，逆时针为正面。
//   makeMesh(fields) → RawMesh；校验 verts、tris、可选 uvs、colors、triMat、triPart、partNames。
//   fromGeometry(geo, {part, mat, partName}?) → RawMesh；读取几何属性和可选索引，交错布局与归一化整数的属性按换算后的值读。
//   toGeometry(mesh, THREE) → 调用方提供的 BufferGeometry，位置降为单精度。
//   mergeMeshes(meshes, {partNames}?) → 按输入顺序合并的 RawMesh，每件占一个部件号。
//   meshBounds(mesh) → {min, max, center, size, diag}；空顶点集的尺寸与中心均为零。
//   buildAdjacency(mesh) → {triNbr, edgeCount, boundaryEdges, nonManifoldEdges, windingConflicts, triComp, components}。
//   meshStats(mesh) → {nVerts, nTris, area, volume, bounds, boundaryEdges, nonManifoldEdges, windingConflicts, components, watertight}。
//   hashMesh(mesh) → 包含可选通道存在标记的十六位十六进制摘要。
//   buildBvh(mesh, {bins, maxLeaf, originShift}?) → {mesh, shift, nodeCount, triOrder, bounds, ...内部数组}。
//   raycast(bvh, origin, dir, {tMin, tMax, backfaces}?) → 最近命中 {t, tri, u, v, backface} 或 null。
//   occluded(bvh, origin, dir, {tMin, tMax}?) → 射线在参数区间内是否命中任一面。
//   closestPtOnTri(p, a, b, c, out?) → 将最近点写入 out 并返回它，点均为三分量坐标。
//   closestPoint(bvh, p, {maxDist}?) → 最近点 {dist, point, tri, bary} 或 null。
//   selfIntersectingTris(bvh, {eps, maxPairs}?) → {pairs, within, cross, flags, truncated}。
//   countSelfIntersections(bvh, {eps}?) → {total, within, cross}；eps 为交线长度相对于包围盒对角线的下限。
//   buildSdfGrid3D(mesh, {res}?) → {dims, origin, h, data, signed, diag}，封闭部分内部距离为负。
//   sampleSdf3D(sdf, x, y, z) → 三线性插值距离（米），格外加上到格子盒的距离。
//   evalSdfAo13Tap(sdf, points, normals, {radius, weights}?) → 每点的环境开阔度 Float32Array，1 为全开。

function channel(value, name, Type, length) {
  if (!Array.isArray(value) && !(ArrayBuffer.isView(value) && typeof value.length === 'number')) {
    throw new TypeError(name + ' 必须是数值数组');
  }
  if (value.length !== length) throw new RangeError(name + ' 长度不正确');
  const result = value instanceof Type ? value : new Type(length);
  for (let i = 0; i < length; i++) {
    const x = value[i];
    if (!Number.isFinite(x)) throw new TypeError(name + ' 含有非有限数');
    if (result !== value) {
      result[i] = x;
      if (Type === Uint16Array || Type === Uint32Array) {
        if (result[i] !== x) throw new RangeError(name + ' 含有无效整数');
      } else if (!Number.isFinite(result[i])) {
        throw new RangeError(name + ' 超出浮点范围');
      }
    }
  }
  return result;
}

function triples(value, name, Type) {
  const result = channel(value, name, Type, value?.length);
  if (result.length % 3) throw new RangeError(name + ' 长度必须为 3 的倍数');
  return result;
}

export function makeMesh(fields) {
  const verts = triples(fields?.verts, 'verts', Float64Array);
  const tris = triples(fields.tris, 'tris', Uint32Array);
  const nV = verts.length / 3, nT = tris.length / 3;
  for (const v of tris) if (v >= nV) throw new RangeError('tris 顶点索引越界');
  const mesh = { verts, tris };
  if (fields.uvs !== undefined) mesh.uvs = channel(fields.uvs, 'uvs', Float32Array, 2 * nV);
  if (fields.colors !== undefined) mesh.colors = channel(fields.colors, 'colors', Float32Array, 3 * nV);
  if (fields.triMat !== undefined) mesh.triMat = channel(fields.triMat, 'triMat', Uint16Array, nT);
  if (fields.triPart !== undefined) mesh.triPart = channel(fields.triPart, 'triPart', Uint16Array, nT);
  if (fields.partNames !== undefined) {
    if (!Array.isArray(fields.partNames)) throw new TypeError('partNames 必须是名字数组');
    for (const name of fields.partNames) if (typeof name !== 'string') throw new TypeError('partNames 必须是字符串');
    mesh.partNames = fields.partNames;
  }
  return mesh;
}

function fillId(value, name, n) {
  if (!Number.isInteger(value) || value < 0 || value > 0xffff) throw new RangeError(name + ' 超出部件或材质号范围');
  return new Uint16Array(n).fill(value);
}

// 交错布局和归一化整数的属性不能直接读底层数组：按分量接口取前 size 个分量，取到的是换算后的浮点值。
// 普通属性（以及只有 array 的鸭子类型对象）原样返回底层数组。
function components(attr, size, Type) {
  if (!attr?.isInterleavedBufferAttribute && !attr?.normalized) return attr?.array;
  const out = new Type(attr.count * size), get = [attr.getX, attr.getY, attr.getZ];
  for (let i = 0; i < attr.count; i++) for (let c = 0; c < size; c++) out[i * size + c] = get[c].call(attr, i);
  return out;
}

export function fromGeometry(geo, { part, mat, partName } = {}) {
  const attrs = geo?.attributes;
  const verts = triples(components(attrs?.position, 3, Float64Array), 'verts', Float64Array);
  const tris = geo.index?.array ?? Uint32Array.from({ length: verts.length / 3 }, (_, i) => i);
  const fields = { verts, tris, uvs: attrs.uv && components(attrs.uv, 2, Float32Array) };
  if (attrs.color) {
    const { itemSize = 3 } = attrs.color, array = components(attrs.color, 3, Float32Array);
    // 按分量取出来的已经是三个分量一组；直接拿到底层数组时每组还是 itemSize 个。
    const step = array === attrs.color.array ? itemSize : 3;
    if (!Number.isInteger(itemSize) || itemSize < 3 || array?.length !== verts.length / 3 * step) {
      throw new RangeError('colors 分量或长度不正确');
    }
    fields.colors = step === 3 ? array : Float32Array.from({ length: verts.length },
      (_, i) => array[Math.floor(i / 3) * step + i % 3]);
  }
  if (part !== undefined) fields.triPart = fillId(part, 'triPart', tris.length / 3);
  if (mat !== undefined) fields.triMat = fillId(mat, 'triMat', tris.length / 3);
  if (partName !== undefined) {
    fields.partNames = Array.from({ length: (part ?? 0) + 1 }, (_, i) => 'part' + i);
    fields.partNames[part ?? 0] = partName;
  }
  return makeMesh(fields);
}

export function toGeometry(mesh, THREE) {
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(mesh.verts), 3));
  geo.setIndex(new THREE.BufferAttribute(mesh.tris, 1));
  if (mesh.uvs) geo.setAttribute('uv', new THREE.BufferAttribute(mesh.uvs, 2));
  if (mesh.colors) geo.setAttribute('color', new THREE.BufferAttribute(mesh.colors, 3));
  return geo;
}

export function mergeMeshes(meshes, { partNames } = {}) {
  if (meshes.length > 0x10000) throw new RangeError('triPart 部件数超过可表示范围');
  if (partNames !== undefined && partNames?.length !== meshes.length) throw new RangeError('partNames 长度不正确');
  const nV = meshes.reduce((n, m) => n + m.verts.length / 3, 0);
  const nT = meshes.reduce((n, m) => n + m.tris.length / 3, 0);
  const out = { verts: new Float64Array(3 * nV), tris: new Uint32Array(3 * nT), triPart: new Uint16Array(nT),
    partNames: partNames ?? meshes.map((m, i) => m.partNames?.[0] ?? 'part' + i) };
  const common = key => meshes.length > 0 && meshes.every(m => m[key] !== undefined);
  if (common('uvs')) out.uvs = new Float32Array(2 * nV);
  if (common('colors')) out.colors = new Float32Array(3 * nV);
  if (common('triMat')) out.triMat = new Uint16Array(nT);
  let v = 0, t = 0;
  for (const [i, m] of meshes.entries()) {
    out.verts.set(m.verts, 3 * v);
    for (let j = 0; j < m.tris.length; j++) out.tris[3 * t + j] = m.tris[j] + v;
    out.triPart.fill(i, t, t + m.tris.length / 3);
    out.uvs?.set(m.uvs, 2 * v);
    out.colors?.set(m.colors, 3 * v);
    out.triMat?.set(m.triMat, t);
    v += m.verts.length / 3;
    t += m.tris.length / 3;
  }
  return makeMesh(out);
}

export function meshBounds({ verts }) {
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < verts.length; i += 3) {
    for (let k = 0; k < 3; k++) {
      min[k] = Math.min(min[k], verts[i + k]);
      max[k] = Math.max(max[k], verts[i + k]);
    }
  }
  if (!verts.length) { min.fill(0); max.fill(0); }
  const size = max.map((v, k) => v - min[k]);
  const center = max.map((v, k) => v / 2 + min[k] / 2);
  return { min, max, center, size, diag: Math.hypot(...size) };
}

export function buildAdjacency({ verts, tris }) {
  const nV = verts.length / 3, nT = tris.length / 3;
  const next = h => h % 3 === 2 ? h - 2 : h + 1;
  const lo = h => Math.min(tris[h], tris[next(h)]);
  const hi = h => Math.max(tris[h], tris[next(h)]);
  const order = Uint32Array.from({ length: tris.length }, (_, h) => h);
  // 两级整数比较等价于 lo*nV+hi；大网格的乘积可能超过双精度的精确整数位数。
  if (Number.isSafeInteger(nV * nV)) {
    const keys = Float64Array.from(order, h => lo(h) * nV + hi(h));
    order.sort((a, b) => keys[a] - keys[b]);
  } else {
    order.sort((a, b) => lo(a) - lo(b) || hi(a) - hi(b));
  }
  const parent = Uint32Array.from({ length: nT }, (_, i) => i);
  function root(i) {
    while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; }
    return i;
  }
  const triNbr = new Int32Array(tris.length).fill(-1);
  let edgeCount = 0, boundaryEdges = 0, nonManifoldEdges = 0, windingConflicts = 0;
  for (let i = 0; i < order.length;) {
    const h = order[i], a = lo(h), b = hi(h), first = Math.floor(h / 3);
    let j = i + 1, last = first, distinct = 1, secondHalf = h;
    while (j < order.length && lo(order[j]) === a && hi(order[j]) === b) {
      const t = Math.floor(order[j] / 3);
      // 稳定排序保留面号顺序；退化面重复经过一条边时只计一个面。
      if (t !== last) {
        if (++distinct === 2) secondHalf = order[j];
        parent[root(t)] = root(first);
        last = t;
      }
      j++;
    }
    edgeCount++;
    if (distinct === 1) boundaryEdges++;
    else if (distinct === 2) {
      if (tris[h] === tris[secondHalf]) windingConflicts++;
      for (let k = i; k < j; k++) triNbr[order[k]] = Math.floor(order[k] / 3) === first ? last : first;
    } else {
      nonManifoldEdges++;
      for (let k = i; k < j; k++) triNbr[order[k]] = -2;
    }
    i = j;
  }
  const labels = new Int32Array(nT).fill(-1), triComp = new Uint32Array(nT);
  let components = 0;
  for (let t = 0; t < nT; t++) {
    const r = root(t);
    if (labels[r] < 0) labels[r] = components++;
    triComp[t] = labels[r];
  }
  return { triNbr, edgeCount, boundaryEdges, nonManifoldEdges, windingConflicts, triComp, components };
}

const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross3 = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
function triangle({ tris, verts }, t) {
  const points = [];
  for (let i = 0; i < 3; i++) {
    const v = 3 * tris[3 * t + i];
    points.push([verts[v], verts[v + 1], verts[v + 2]]);
  }
  return points;
}

export function meshStats(mesh) {
  const { boundaryEdges, nonManifoldEdges, windingConflicts, components } = buildAdjacency(mesh);
  const nTris = mesh.tris.length / 3, bounds = meshBounds(mesh);
  const ref = bounds.center, netNormal = [0, 0, 0];
  let area = 0, sixVolume = 0;
  for (let t = 0; t < nTris; t++) {
    const [a, b, c] = triangle(mesh, t), normal = cross3(sub(b, a), sub(c, a));
    area += Math.hypot(...normal) / 2;
    sixVolume += dot(sub(a, ref), normal);
    for (let k = 0; k < 3; k++) netNormal[k] += normal[k];
  }
  const volume = (sixVolume + dot(ref, netNormal)) / 6;
  return { nVerts: mesh.verts.length / 3, nTris, area, volume, bounds, boundaryEdges, nonManifoldEdges,
    windingConflicts, components, watertight: nTris > 0 && !boundaryEdges && !nonManifoldEdges && !windingConflicts };
}

export function hashMesh(mesh) {
  // 标准 32 位偏移基及其逐位反码作两路初值，乘数为 FNV 的 32 位素数。
  let a = 0x811c9dc5, b = ~a;
  function byte(x) {
    a = Math.imul(a ^ x, 0x01000193);
    b = Math.imul(b ^ x, 0x01000193);
  }
  function length(n) {
    // 七位有效载荷加一位续标，通道边界可从字节流唯一解出。
    while (n >= 128) { byte(n % 128 + 128); n = Math.floor(n / 128); }
    byte(n);
  }
  for (const key of ['verts', 'tris', 'uvs', 'colors', 'triMat', 'triPart', 'partNames']) {
    const data = mesh[key];
    byte(data === undefined ? 0 : 1);
    if (data === undefined) continue;
    length(data.length);
    if (key === 'partNames') {
      for (const name of data) {
        length(name.length);
        for (let i = 0; i < name.length; i++) {
          const unit = name.charCodeAt(i);
          byte(unit & 255); byte(unit >>> 8);
        }
      }
    } else {
      for (const x of new Uint8Array(data.buffer, data.byteOffset, data.byteLength)) byte(x);
    }
  }
  const hex = x => (x >>> 0).toString(16).padStart(8, '0');
  return hex(a) + hex(b);
}

function clearBox(box, off) {
  box[off] = box[off + 1] = box[off + 2] = Infinity;
  box[off + 3] = box[off + 4] = box[off + 5] = -Infinity;
}

function growBox(dst, off, src, pos) {
  for (let k = 0; k < 3; k++) {
    dst[off + k] = Math.min(dst[off + k], src[pos + k]);
    dst[off + k + 3] = Math.max(dst[off + k + 3], src[pos + k + 3]);
  }
}

function halfArea(box, i) {
  const x = box[i + 3] - box[i], y = box[i + 4] - box[i + 1], z = box[i + 5] - box[i + 2];
  return x * y + y * z + z * x;
}

const f32 = new Float32Array(1), bits = new Uint32Array(f32.buffer);
function outward(world, shift, sign) {
  const relative = world - shift;
  f32[0] = relative;
  if (sign * (f32[0] - relative) < 0 || sign * (shift + f32[0] - world) < 0) {
    // 单精度位模式按绝对值递增；有符号零单独跨到目标方向的最小非零值。
    if (f32[0] === 0) bits[0] = sign < 0 ? 0x80000001 : 1;
    else bits[0] += f32[0] > 0 ? sign : -sign;
  }
  return f32[0];
}

export function buildBvh(mesh, { bins = 8, maxLeaf = 4, originShift = true } = {}) {
  if (!Number.isSafeInteger(bins) || bins < 2) throw new RangeError('bins 至少为两个整数箱');
  if (!Number.isSafeInteger(maxLeaf) || maxLeaf < 1) throw new RangeError('maxLeaf 必须为正整数');
  const bounds = meshBounds(mesh), shift = originShift ? [...bounds.center] : [0, 0, 0];
  const { verts, tris } = mesh, n = tris.length / 3;
  const triOrder = Uint32Array.from({ length: n }, (_, i) => i);
  const capacity = n ? 2 * n - 1 : 0; // 二叉满树的节点数为叶数的两倍减一。
  const boxes = new Float64Array(6 * capacity), left = new Uint32Array(capacity);
  const starts = new Uint32Array(capacity), ends = new Uint32Array(capacity);
  const triBoxes = new Float64Array(6 * n), centers = new Float64Array(3 * n);
  for (let t = 0; t < n; t++) {
    const a = 3 * tris[3 * t], b = 3 * tris[3 * t + 1], c = 3 * tris[3 * t + 2];
    for (let k = 0; k < 3; k++) {
      const x = verts[a + k], y = verts[b + k], z = verts[c + k];
      triBoxes[6 * t + k] = Math.min(x, y, z);
      triBoxes[6 * t + k + 3] = Math.max(x, y, z);
      centers[3 * t + k] = x / 3 + y / 3 + z / 3;
    }
  }
  const scratch = new Uint32Array(n), binBox = new Float64Array(6 * bins);
  const counts = new Uint32Array(bins), rightCost = new Float64Array(bins);
  const centroidBox = new Float64Array(6), running = new Float64Array(6);
  const binOf = (t, axis) => Math.min(bins - 1, Math.floor(bins *
    ((centers[3 * t + axis] - centroidBox[axis]) / (centroidBox[axis + 3] - centroidBox[axis]))));

  let binaryCount = n ? 1 : 0;
  ends[0] = n;
  for (let node = 0; node < binaryCount; node++) {
    const begin = starts[node], end = ends[node], off = 6 * node;
    clearBox(boxes, off);
    clearBox(centroidBox, 0);
    for (let i = begin; i < end; i++) {
      const t = triOrder[i];
      growBox(boxes, off, triBoxes, 6 * t);
      for (let k = 0; k < 3; k++) {
        const x = centers[3 * t + k];
        centroidBox[k] = Math.min(centroidBox[k], x);
        centroidBox[k + 3] = Math.max(centroidBox[k + 3], x);
      }
    }
    if (end - begin <= maxLeaf) continue;
    let bestCost = Infinity, axis = -1, cut = 0, split = Math.floor((begin + end) / 2);
    for (let k = 0; k < 3; k++) {
      if (centroidBox[k] === centroidBox[k + 3]) continue;
      counts.fill(0);
      for (let j = 0; j < bins; j++) clearBox(binBox, 6 * j);
      for (let i = begin; i < end; i++) {
        const t = triOrder[i], j = binOf(t, k);
        counts[j]++;
        growBox(binBox, 6 * j, triBoxes, 6 * t);
      }
      let population = 0;
      clearBox(running, 0);
      for (let j = bins - 1; j > 0; j--) {
        population += counts[j];
        growBox(running, 0, binBox, 6 * j);
        rightCost[j] = population ? population * halfArea(running, 0) : Infinity;
      }
      population = 0;
      clearBox(running, 0);
      for (let j = 0; j < bins - 1; j++) {
        population += counts[j];
        growBox(running, 0, binBox, 6 * j);
        if (!population) continue;
        const cost = population * halfArea(running, 0) + rightCost[j + 1];
        if (cost < bestCost) {
          bestCost = cost; axis = k; cut = j; split = begin + population;
        }
      }
    }
    // 重心全重合时保留原顺序对半分，仍保证叶容量。
    if (axis >= 0) {
      let low = begin, high = split;
      for (let i = begin; i < end; i++) {
        const t = triOrder[i];
        if (binOf(t, axis) <= cut) scratch[low++] = t;
        else scratch[high++] = t;
      }
      triOrder.set(scratch.subarray(begin, end), begin);
    }
    left[node] = binaryCount;
    starts[binaryCount] = begin; ends[binaryCount++] = split;
    starts[binaryCount] = split; ends[binaryCount++] = end;
  }

  const queue = new Uint32Array(binaryCount), frontier = new Uint32Array(4);
  const packed = new Float32Array(6 * binaryCount), first = new Uint32Array(binaryCount);
  const childCount = new Uint8Array(binaryCount), leafSize = new Uint32Array(binaryCount);
  let nodeCount = n ? 1 : 0;
  for (let node = 0; node < nodeCount; node++) {
    const src = queue[node];
    for (let k = 0; k < 6; k++) packed[6 * node + k] = outward(boxes[6 * src + k], shift[k % 3], k < 3 ? -1 : 1);
    if (!left[src]) {
      first[node] = starts[src];
      leafSize[node] = ends[src] - starts[src];
      continue;
    }
    frontier[0] = left[src]; frontier[1] = left[src] + 1;
    let count = 2;
    while (count < 4) {
      let choice = -1, largest = -1;
      for (let j = 0; j < count; j++) {
        const child = frontier[j], area = halfArea(boxes, 6 * child);
        if (left[child] && area > largest) { largest = area; choice = j; }
      }
      if (choice < 0) break;
      const child = left[frontier[choice]];
      frontier.copyWithin(choice + 2, choice + 1, count);
      frontier[choice] = child; frontier[choice + 1] = child + 1;
      count++;
    }
    first[node] = nodeCount; childCount[node] = count;
    queue.set(frontier.subarray(0, count), nodeCount);
    nodeCount += count;
  }
  return { mesh, shift, nodeCount, triOrder, bounds, _boxes: packed.slice(0, 6 * nodeCount),
    _first: first.slice(0, nodeCount), _childCount: childCount.slice(0, nodeCount), _leafSize: leafSize.slice(0, nodeCount) };
}

// 兄弟按盒子的进入参数或距离下界排序，逆序入栈，使最近的孩子先出栈。
function visitNear(bvh, score, limit, visitTri) {
  if (!bvh.nodeCount) return false;
  const nodes = [0], scores = [score(0)], kids = new Uint32Array(4), keys = new Float64Array(4);
  while (nodes.length) {
    const node = nodes.pop(), key = scores.pop();
    if (key === Infinity || key > limit()) continue;
    const first = bvh._first[node], count = bvh._childCount[node];
    if (!count) {
      const end = first + bvh._leafSize[node];
      for (let i = first; i < end; i++) if (visitTri(bvh.triOrder[i])) return true;
      continue;
    }
    let used = 0;
    for (let j = first; j < first + count; j++) {
      const value = score(j);
      if (value === Infinity || value > limit()) continue;
      let i = used++;
      while (i && keys[i - 1] < value) { keys[i] = keys[i - 1]; kids[i] = kids[i - 1]; i--; }
      keys[i] = value; kids[i] = j;
    }
    for (let i = 0; i < used; i++) { nodes.push(kids[i]); scores.push(keys[i]); }
  }
  return false;
}

function trace(bvh, origin, dir, tMin, tMax, backfaces, any) {
  const { _boxes: boxes, mesh: { verts, tris }, shift } = bvh;
  let best = null, far = tMax, kz = 0;
  for (let k = 1; k < 3; k++) if (Math.abs(dir[k]) > Math.abs(dir[kz])) kz = k;
  if (!dir[kz] || tMin > far) return any ? false : null;
  let kx = (kz + 1) % 3, ky = (kz + 2) % 3;
  if (dir[kz] < 0) [kx, ky] = [ky, kx];
  const sx = dir[kx] / dir[kz], sy = dir[ky] / dir[kz];
  function entry(node) {
    let lo = tMin, hi = far;
    for (let k = 0; k < 3; k++) {
      const low = boxes[6 * node + k] + shift[k], high = boxes[6 * node + k + 3] + shift[k];
      if (!dir[k]) {
        if (origin[k] < low || origin[k] > high) return Infinity;
      } else {
        const a = (low - origin[k]) / dir[k], b = (high - origin[k]) / dir[k];
        lo = Math.max(lo, Math.min(a, b)); hi = Math.min(hi, Math.max(a, b));
        if (hi < lo) return Infinity;
      }
    }
    return lo;
  }
  function hit(tri) {
    const a = tris[3 * tri] * 3, b = tris[3 * tri + 1] * 3, c = tris[3 * tri + 2] * 3;
    // 取主轴剪切投影，射线化为投影原点，共边两侧使用同一对二维乘积。
    const az = verts[a + kz] - origin[kz], bz = verts[b + kz] - origin[kz], cz = verts[c + kz] - origin[kz];
    const ax = verts[a + kx] - origin[kx] - sx * az, ay = verts[a + ky] - origin[ky] - sy * az;
    const bx = verts[b + kx] - origin[kx] - sx * bz, by = verts[b + ky] - origin[ky] - sy * bz;
    const cx = verts[c + kx] - origin[kx] - sx * cz, cy = verts[c + ky] - origin[ky] - sy * cz;
    let w = bx * cy - by * cx, u = cx * ay - cy * ax, v = ax * by - ay * bx;
    if (w === 0 && u === 0 && v === 0) {
      // 远处射线可能使三个投影坐标舍入到同一点，从原始顶点差恢复投影边。
      const ez = verts[b + kz] - verts[a + kz], fz = verts[c + kz] - verts[a + kz];
      const ex = verts[b + kx] - verts[a + kx] - sx * ez, ey = verts[b + ky] - verts[a + ky] - sy * ez;
      const fx = verts[c + kx] - verts[a + kx] - sx * fz, fy = verts[c + ky] - verts[a + ky] - sy * fz;
      u = ay * fx - ax * fy; v = ax * ey - ay * ex;
      w = ex * fy - ey * fx - u - v;
    }
    if ((w < 0 || u < 0 || v < 0) && (w > 0 || u > 0 || v > 0)) return false;
    const det = w + u + v, backface = det > 0;
    if (det === 0 || (!backfaces && backface)) return false;
    const t = ((w * az + u * bz + v * cz) / det) / dir[kz];
    if (t < tMin || t > far || (best && t === far && tri >= best.tri)) return false;
    if (any) return true;
    far = t; best = { t, tri, u: u / det, v: v / det, backface };
    return false;
  }
  const found = visitNear(bvh, entry, () => far, hit);
  return any ? found : best;
}

export function raycast(bvh, origin, dir, { tMin = 0, tMax = Infinity, backfaces = true } = {}) {
  return trace(bvh, origin, dir, tMin, tMax, backfaces, false);
}

export function occluded(bvh, origin, dir, { tMin = 0, tMax = Infinity } = {}) {
  return trace(bvh, origin, dir, tMin, tMax, true, true);
}

function nearestOnTri(p, a, b, c, out) {
  const pts = [a, b, c], ab = sub(b, a), ac = sub(c, a), ap = sub(p, a);
  const normal = cross3(ab, ac);
  function vertex(i) {
    for (let k = 0; k < 3; k++) out[k] = pts[i][k];
    const bary = [0, 0, 0];
    bary[i] = 1;
    return bary;
  }
  function edge(i, j, s) {
    if (s <= 0) return vertex(i);
    if (s >= 1) return vertex(j);
    const e = sub(pts[j], pts[i]), perpendicular = cross3(sub(p, pts[i]), e);
    const onLine = perpendicular.every(x => x === 0);
    for (let k = 0; k < 3; k++) out[k] = onLine ? p[k] : pts[i][k] + s * e[k];
    const bary = [0, 0, 0];
    bary[i] = 1 - s; bary[j] = s;
    return bary;
  }
  if (normal.every(x => x === 0)) {
    // 共线三点的凸包就是最长边；全重合时固定返回第一个顶点。
    const edges = [ab, sub(c, b), sub(a, c)], lengths = edges.map(e => dot(e, e));
    let k = 0;
    for (let i = 1; i < 3; i++) if (lengths[i] > lengths[k]) k = i;
    return lengths[k] ? edge(k, (k + 1) % 3, dot(sub(p, pts[k]), edges[k]) / lengths[k]) : vertex(0);
  }
  const d1 = dot(ab, ap), d2 = dot(ac, ap);
  if (d1 <= 0 && d2 <= 0) return vertex(0);
  const bp = sub(p, b), d3 = dot(ab, bp), d4 = dot(ac, bp);
  if (d3 >= 0 && d4 <= d3) return vertex(1);
  const vc = d1 * d4 - d3 * d2;
  if (vc <= 0 && d1 >= 0 && d3 <= 0) return edge(0, 1, d1 / (d1 - d3));
  const cp = sub(p, c), d5 = dot(ab, cp), d6 = dot(ac, cp);
  if (d6 >= 0 && d5 <= d6) return vertex(2);
  const vb = d5 * d2 - d1 * d6;
  if (vb <= 0 && d2 >= 0 && d6 <= 0) return edge(0, 2, d2 / (d2 - d6));
  const va = d3 * d6 - d5 * d4;
  if (va <= 0 && d4 >= d3 && d5 >= d6) return edge(1, 2, (d4 - d3) / ((d4 - d3) + (d5 - d6)));
  const sum = va + vb + vc, bary = [va / sum, vb / sum, vc / sum];
  const onPlane = dot(normal, ap) === 0;
  for (let k = 0; k < 3; k++) out[k] = onPlane ? p[k] : a[k] + (ab[k] * bary[1] + ac[k] * bary[2]);
  return bary;
}

export function closestPtOnTri(p, a, b, c, out = [0, 0, 0]) {
  nearestOnTri(p, a, b, c, out);
  return out;
}

export function closestPoint(bvh, p, { maxDist = Infinity } = {}) {
  if (maxDist < 0) return null;
  let best = null, limit = maxDist;
  const { _boxes: boxes, shift } = bvh;
  function boxDist(node) {
    let sum = 0;
    for (let k = 0; k < 3; k++) {
      const off = 6 * node + k;
      const delta = Math.max(0, boxes[off] + shift[k] - p[k], p[k] - (boxes[off + 3] + shift[k]));
      sum += delta * delta;
    }
    return Math.sqrt(sum);
  }
  visitNear(bvh, boxDist, () => limit, tri => {
    const [a, b, c] = triangle(bvh.mesh, tri), point = [0, 0, 0];
    const bary = nearestOnTri(p, a, b, c, point), delta = sub(p, point), dist = Math.sqrt(dot(delta, delta));
    if (dist < limit || (dist === limit && (!best || tri < best.tri))) {
      best = { dist, point, tri, bary };
      limit = dist;
    }
    return false;
  });
  return best;
}

// 接近平面时，六个有符号乘积的舍入误差可能改变符号。只在误差界内用二进制整数重算。
const doubleWord = new DataView(new ArrayBuffer(8));
function exactPlaneValue(a, b, c, p) {
  let base = Infinity;
  const parts = [...a, ...b, ...c, ...p].map(x => {
    doubleWord.setFloat64(0, x);
    const bits = doubleWord.getBigUint64(0), exponent = Number((bits >> 52n) & 2047n);
    const fraction = bits & ((1n << 52n) - 1n);
    const mantissa = (bits >> 63n ? -1n : 1n) * (exponent ? (1n << 52n) + fraction : fraction);
    const power = Math.max(exponent, 1) - 1023 - 52;
    if (mantissa) base = Math.min(base, power);
    return [mantissa, power];
  });
  const q = parts.map(([m, e]) => m && (m << BigInt(e - base)));
  const [x, y, z] = [3, 6, 9].map(i => [q[i] - q[0], q[i + 1] - q[1], q[i + 2] - q[2]]);
  const det = dot(cross3(x, y), z);
  if (!det) return 0;
  const abs = det < 0n ? -det : det;
  const extra = Math.max(0, abs.toString(2).length - 53);
  return (det < 0n ? -1 : 1) * Number(abs >> BigInt(extra)) * 2 ** (3 * base + extra);
}

function planeValues([a, b, c], points) {
  const u = sub(b, a), v = sub(c, a), n = cross3(u, v);
  const magnitude = [Math.abs(u[1] * v[2]) + Math.abs(u[2] * v[1]),
    Math.abs(u[2] * v[0]) + Math.abs(u[0] * v[2]), Math.abs(u[0] * v[1]) + Math.abs(u[1] * v[0])];
  return points.map(p => {
    const d = sub(p, a), value = dot(n, d), scale = dot(magnitude, d.map(Math.abs));
    // 坐标差、两次乘法及各级加减共不超过八级舍入，按绝对乘积和估计误差。
    return !scale || Math.abs(value) > 8 * Number.EPSILON * scale ? value : exactPlaneValue(a, b, c, p);
  });
}

function straddles(d) {
  return Math.min(...d) < 0 && Math.max(...d) > 0;
}

function section(points, distances, ref) {
  const ends = [];
  for (let i = 0; i < 3; i++) {
    const j = (i + 1) % 3, d = distances[i], e = distances[j];
    if (!d) ends.push(sub(points[i], ref));
    else if ((d < 0 && e > 0) || (d > 0 && e < 0)) {
      const s = d / (d - e);
      ends.push(points[i].map((v, k) => (v - ref[k]) + s * (points[j][k] - v)));
    }
  }
  return ends;
}

function crosses(a, b, minLength) {
  const da = planeValues(b, a);
  if (!straddles(da)) return false;
  const db = planeValues(a, b);
  if (!straddles(db)) return false;
  const [a0, a1] = section(a, da, a[0]), [b0, b1] = section(b, db, a[0]);
  const delta = sub(a1, a0);
  let k = 0;
  for (let i = 1; i < 3; i++) if (Math.abs(delta[i]) > Math.abs(delta[k])) k = i;
  const length = Math.hypot(...delta);
  if (length <= minLength) return false;
  const lo = Math.max(Math.min(a0[k], a1[k]), Math.min(b0[k], b1[k]));
  const hi = Math.min(Math.max(a0[k], a1[k]), Math.max(b0[k], b1[k]));
  return hi - lo > minLength * (Math.abs(delta[k]) / length);
}

function intersections(bvh, eps, maxPairs, collect) {
  if (!Number.isFinite(eps) || eps < 0) throw new RangeError('eps 必须为非负有限数');
  if (maxPairs !== Infinity && (!Number.isSafeInteger(maxPairs) || maxPairs < 0)) throw new RangeError('maxPairs 必须为非负整数');
  const { mesh, shift, _boxes: boxes, triOrder } = bvh, { tris, triPart } = mesh;
  const n = tris.length / 3, minLength = eps * bvh.bounds.diag;
  const pairs = collect ? [] : null, flags = collect ? new Uint8Array(n) : null;
  let within = 0, cross = 0, truncated = false;
  const stack = [], candidates = [], box = new Float64Array(6);
  for (let i = 0; i < n && !truncated; i++) {
    const a = triangle(mesh, i), indices = tris.subarray(3 * i, 3 * i + 3);
    for (let k = 0; k < 3; k++) {
      box[k] = Math.min(a[0][k], a[1][k], a[2][k]);
      box[k + 3] = Math.max(a[0][k], a[1][k], a[2][k]);
    }
    candidates.length = 0;
    stack.push(0);
    while (stack.length) {
      const node = stack.pop(), off = 6 * node;
      let k = 0;
      for (; k < 3; k++) {
        if (boxes[off + k] + shift[k] > box[k + 3] || boxes[off + k + 3] + shift[k] < box[k]) break;
      }
      if (k < 3) continue;
      const first = bvh._first[node], children = bvh._childCount[node];
      if (children) {
        for (let s = first; s < first + children; s++) stack.push(s);
      } else {
        for (let s = first; s < first + bvh._leafSize[node]; s++) {
          const j = triOrder[s];
          if (j > i && !indices.includes(tris[3 * j]) && !indices.includes(tris[3 * j + 1]) &&
              !indices.includes(tris[3 * j + 2])) candidates.push(j);
        }
      }
    }
    if (collect) candidates.sort((x, y) => x - y);
    for (const j of candidates) {
      if (!crosses(a, triangle(mesh, j), minLength)) continue;
      if (within + cross === maxPairs) { truncated = true; break; }
      if (!triPart || triPart[i] === triPart[j]) within++;
      else cross++;
      if (collect) { pairs.push(i, j); flags[i] = flags[j] = 1; }
    }
  }
  return collect ? { pairs: Uint32Array.from(pairs), within, cross, flags, truncated } : { total: within + cross, within, cross };
}

export function selfIntersectingTris(bvh, { eps = 1e-6, maxPairs = 1000000 } = {}) {
  return intersections(bvh, eps, maxPairs, true);
}

export function countSelfIntersections(bvh, { eps = 1e-6 } = {}) {
  return intersections(bvh, eps, Infinity, false);
}

function seedSdf(mesh, dims, cost, feature) {
  const [nx, ny] = dims, lo = [0, 0, 0], hi = [0, 0, 0];
  const p = [0, 0, 0], q = [0, 0, 0];
  for (let t = 0; t < mesh.tris.length / 3; t++) {
    const [a, b, c] = triangle(mesh, t);
    for (let axis = 0; axis < 3; axis++) {
      lo[axis] = Math.max(0, Math.ceil(Math.min(a[axis], b[axis], c[axis]) - 1));
      hi[axis] = Math.min(dims[axis] - 1, Math.floor(Math.max(a[axis], b[axis], c[axis]) + 1));
    }
    for (let k = lo[2]; k <= hi[2]; k++) {
      p[2] = k;
      for (let j = lo[1]; j <= hi[1]; j++) {
        p[1] = j;
        for (let i = lo[0]; i <= hi[0]; i++) {
          p[0] = i;
          closestPtOnTri(p, a, b, c, q);
          const sq = (i - q[0]) ** 2 + (j - q[1]) ** 2 + (k - q[2]) ** 2;
          const at = (k * ny + j) * nx + i;
          if (sq <= 1 && sq < cost[at]) {
            cost[at] = sq;
            feature[at] = t;
          }
        }
      }
    }
  }
}

// 每条格线只保留下包络上的抛物线；同步保存代价与种子面号，整行即可原地写回。
function transformSdfAxis(cost, feature, n, stride) {
  const sites = new Int32Array(n), starts = new Float64Array(n);
  const costs = new Float64Array(n), seeds = new Int32Array(n);
  for (let block = 0; block < cost.length; block += stride * n) {
    for (let offset = 0; offset < stride; offset++) {
      const base = block + offset;
      let top = -1;
      for (let p = 0; p < n; p++) {
        const at = base + p * stride, f = cost[at];
        if (f === Infinity) continue;
        let start = -Infinity;
        while (top >= 0) {
          const v = sites[top];
          start = (f - costs[top] + (p - v) * (p + v)) / (2 * (p - v));
          if (start > starts[top]) break;
          top--;
        }
        top++;
        starts[top] = top === 0 ? -Infinity : start;
        sites[top] = p;
        costs[top] = f;
        seeds[top] = feature[at];
      }
      if (top < 0) continue;
      let winner = 0;
      for (let p = 0; p < n; p++) {
        while (winner < top && starts[winner + 1] < p) winner++;
        const at = base + p * stride;
        // 其他格点至少相隔一格，不能改善一格内的精确种子。
        if (cost[at] <= 1) continue;
        cost[at] = costs[winner] + (p - sites[winner]) ** 2;
        feature[at] = seeds[winner];
      }
    }
  }
}

function sdfVertexOrder(a, b) {
  return a[1] - b[1] || a[2] - b[2] || a[0] - b[0];
}

// 两个相邻面从同一端点计算边函数，只在最后恢复方向。
function sdfEdgeValue(a, b, y, z) {
  if (sdfVertexOrder(a, b) > 0) return -sdfEdgeValue(b, a, y, z);
  return (b[1] - a[1]) * (z - a[2]) - (b[2] - a[2]) * (y - a[1]);
}

function ownsSdfEdge(a, b, value) {
  return value > 0 || (value === 0 && (b[2] > a[2] || (b[2] === a[2] && b[1] < a[1])));
}

function sdfEdgeX(a, b, y, z) {
  if (sdfVertexOrder(a, b) > 0) [a, b] = [b, a];
  if (y === b[1] && z === b[2]) return b[0];
  const dy = b[1] - a[1], dz = b[2] - a[2];
  const f = Math.abs(dy) >= Math.abs(dz) ? (y - a[1]) / dy : (z - a[2]) / dz;
  return a[0] + f * (b[0] - a[0]);
}

function signSdf(mesh, { dims: [nx, ny, nz], data }) {
  const { triNbr, triComp, components } = buildAdjacency(mesh);
  const { tris } = mesh;
  const closed = new Uint8Array(components).fill(1);
  for (let edge = 0; edge < triNbr.length; edge++) {
    const t = Math.floor(edge / 3), a = tris[edge], b = tris[3 * t + (edge + 1) % 3];
    const nb = 3 * triNbr[edge];
    if (nb < 0 || a === b || !((tris[nb] === b && tris[nb + 1] === a) ||
        (tris[nb + 1] === b && tris[nb + 2] === a) || (tris[nb + 2] === b && tris[nb] === a))) {
      closed[triComp[t]] = 0;
    }
  }
  if (!closed.includes(1)) return false;

  const lines = Array.from({ length: ny * nz }, () => []);
  for (let t = 0; t < triComp.length; t++) {
    if (!closed[triComp[t]]) continue;
    let [a, b, c] = triangle(mesh, t);
    const sign = Math.sign(sdfEdgeValue(a, b, c[1], c[2]));
    if (!sign) continue;
    if (sign < 0) [b, c] = [c, b]; // 统一按逆时针投影应用左上规则，穿越仍用原绕序。
    const y0 = Math.ceil(Math.min(a[1], b[1], c[1])), y1 = Math.floor(Math.max(a[1], b[1], c[1]));
    const z0 = Math.ceil(Math.min(a[2], b[2], c[2])), z1 = Math.floor(Math.max(a[2], b[2], c[2]));
    for (let z = z0; z <= z1; z++) {
      for (let y = y0; y <= y1; y++) {
        const wa = sdfEdgeValue(b, c, y, z), wb = sdfEdgeValue(c, a, y, z), wc = sdfEdgeValue(a, b, y, z);
        if (!ownsSdfEdge(b, c, wa) || !ownsSdfEdge(c, a, wb) || !ownsSdfEdge(a, b, wc)) continue;
        // 轮廓棱两侧若同时记数，用同一条边插值，使反向穿越在完全相同的 x 抵消。
        let x;
        if (wa === 0) x = sdfEdgeX(b, c, y, z);
        else if (wb === 0) x = sdfEdgeX(c, a, y, z);
        else if (wc === 0) x = sdfEdgeX(a, b, y, z);
        else x = a[0] + (wb * (b[0] - a[0]) + wc * (c[0] - a[0])) / (wa + wb + wc);
        lines[z * ny + y].push({ x, sign });
      }
    }
  }
  for (let line = 0; line < lines.length; line++) {
    const hits = lines[line].sort((a, b) => a.x - b.x);
    let end = hits.length, winding = 0;
    for (let x = nx - 1; x >= 0; x--) {
      while (end && hits[end - 1].x > x) winding += hits[--end].sign;
      if (winding) data[line * nx + x] *= -1;
    }
  }
  return true;
}

export function buildSdfGrid3D(mesh, { res = 48 } = {}) {
  if (!Number.isInteger(res) || res < 16 || res > 96) throw new RangeError('res 必须是 16 到 96 的整数');
  const { min, size, diag } = meshBounds(mesh), longest = Math.max(...size);
  if (!mesh.tris.length || !longest) throw new RangeError('距离场需要三角形及非零范围');
  const pad = 0.12 * longest, h = (longest + 2 * pad) / (res - 1);
  const origin = min.map(x => x - pad), dims = size.map(s => Math.ceil((s + 2 * pad) / h - 1e-9) + 1);
  if (!Number.isFinite(h) || h <= 0 || !dims.every(n => Number.isInteger(n) && n > 0) || !Number.isFinite(diag * diag)) {
    throw new RangeError('距离场格距、格点数或包围盒尺度超出范围');
  }
  const [nx, ny, nz] = dims, n = nx * ny * nz;
  const sdf = { dims, origin, h, data: new Float32Array(n), signed: false, diag };
  const gridMesh = { tris: mesh.tris, verts: Float64Array.from(mesh.verts, (x, i) => (x - origin[i % 3]) / h) };
  const cost = new Float64Array(n).fill(Infinity), feature = new Int32Array(n);
  seedSdf(gridMesh, dims, cost, feature);
  transformSdfAxis(cost, feature, nx, 1);
  transformSdfAxis(cost, feature, ny, nx);
  transformSdfAxis(cost, feature, nz, nx * ny);
  const p = [0, 0, 0], q = [0, 0, 0];
  for (let k = 0; k < nz; k++) {
    p[2] = k;
    for (let j = 0; j < ny; j++) {
      p[1] = j;
      for (let i = 0; i < nx; i++) {
        p[0] = i;
        const at = (k * ny + j) * nx + i, [a, b, c] = triangle(gridMesh, feature[at]);
        closestPtOnTri(p, a, b, c, q);
        // 向上舍入，单精度存储仍保留距表面的上界。
        sdf.data[at] = outward(h * Math.hypot(i - q[0], j - q[1], k - q[2]), 0, 1);
      }
    }
  }
  if (!sdf.data.every(Number.isFinite)) throw new RangeError('距离超出单精度有限范围');
  sdf.signed = signSdf(gridMesh, sdf);
  return sdf;
}

function checkSdfGrid({ dims, h, data, origin }) {
  if (dims?.length !== 3 || !Number.isFinite(h) || h <= 0 || origin?.length !== 3 ||
      data?.length !== dims[0] * dims[1] * dims[2]) throw new TypeError('无效的距离场格子');
  for (let axis = 0; axis < 3; axis++) {
    if (!Number.isInteger(dims[axis]) || dims[axis] < 2 || !Number.isFinite(origin[axis])) {
      throw new TypeError('无效的距离场格点数或原点');
    }
  }
}

function sdfLerp(a, b, f) {
  return a + (b - a) * f;
}

export function sampleSdf3D(sdf, x, y, z) {
  checkSdfGrid(sdf);
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) throw new TypeError('采样坐标必须有限');
  const { dims: [nx, ny, nz], origin, h, data } = sdf;
  const gx = (x - origin[0]) / h, gy = (y - origin[1]) / h, gz = (z - origin[2]) / h;
  const cx = Math.min(nx - 1, Math.max(0, gx)), cy = Math.min(ny - 1, Math.max(0, gy));
  const cz = Math.min(nz - 1, Math.max(0, gz));
  const i = Math.min(Math.floor(cx), nx - 2), j = Math.min(Math.floor(cy), ny - 2), k = Math.min(Math.floor(cz), nz - 2);
  const fx = cx - i, fy = cy - j, fz = cz - k;
  const a = (k * ny + j) * nx + i, b = a + nx, c = a + nx * ny, d = c + nx;
  const low = sdfLerp(sdfLerp(data[a], data[a + 1], fx), sdfLerp(data[b], data[b + 1], fx), fy);
  const high = sdfLerp(sdfLerp(data[c], data[c + 1], fx), sdfLerp(data[d], data[d + 1], fx), fy);
  const dx = Math.max(0, origin[0] - x, x - (origin[0] + h * (nx - 1)));
  const dy = Math.max(0, origin[1] - y, y - (origin[1] + h * (ny - 1)));
  const dz = Math.max(0, origin[2] - z, z - (origin[2] + h * (nz - 1)));
  return sdfLerp(low, high, fz) + Math.hypot(dx, dy, dz);
}

const sdfAoWeights = [0.03, 0.03, 0.21, 0, 0.07, 0, 0, 0.51, 0, 0.13, 0.02, 0, 0];

function normalizedSdfWeights(weights) {
  if (!(Array.isArray(weights) || ArrayBuffer.isView(weights)) || weights.length !== 13) {
    throw new RangeError('weights 需要 13 个权重');
  }
  for (const w of weights) if (!Number.isFinite(w) || w < 0) throw new RangeError('weights 必须为非负有限数');
  const max = Math.max(...weights);
  if (max === 0) throw new RangeError('weights 的和必须大于零');
  // 先按最大权重缩放，使总和在 [1, 13] 内，包括极大和次正规权重。
  const scaled = Float64Array.from(weights, w => w / max);
  const sum = scaled.reduce((a, b) => a + b, 0);
  return scaled.map(w => w / sum);
}

export function evalSdfAo13Tap(sdf, points, normals, { radius = 0.1 * sdf.diag, weights } = {}) {
  checkSdfGrid(sdf);
  if (!Number.isFinite(radius) || radius <= 0) throw new RangeError('radius 必须为有限正数');
  const normalized = weights === undefined ? sdfAoWeights : normalizedSdfWeights(weights);
  for (const array of [points, normals]) {
    if (!(array instanceof Float32Array || array instanceof Float64Array)) throw new TypeError('点和法线需要浮点数组');
  }
  if (points.length % 3 || points.length !== normals.length) throw new RangeError('点和法线需要等长的三分量坐标');

  const c1 = 0.766044443118978, s1 = 0.6427876096865393, c2 = 0.42261826174069944, s2 = 0.6408563820557885;
  const inner = 0.5 * radius, outer = 0.7 * radius;
  // 每项为沿 N、T、B 的位移；第一项也是开阔平面的参考距离。
  const taps = [
    [0.15 * radius, 0, 0], [0.35 * radius, 0, 0], [0.60 * radius, 0, 0], [0.95 * radius, 0, 0],
    [inner*c1, inner*s1, 0], [inner*c1, 0, inner*s1], [inner*c1, -inner*s1, 0], [inner*c1, 0, -inner*s1],
    [outer*c2, outer*s2, outer*s2], [outer*c2, -outer*s2, outer*s2],
    [outer*c2, -outer*s2, -outer*s2], [outer*c2, outer*s2, -outer*s2], [1.5 * sdf.h, 0, 0],
  ];
  const phi = new Float64Array(13), innerRing = phi.subarray(4, 8), outerRing = phi.subarray(8, 12);
  const result = new Float32Array(points.length / 3);
  for (let i = 0; i < result.length; i++) {
    const p = 3 * i, x = points[p], y = points[p + 1], z = points[p + 2];
    const nx = normals[p], ny = normals[p + 1], nz = normals[p + 2];
    if (![x, y, z, nx, ny, nz].every(Number.isFinite)) throw new TypeError('点或法线含非有限数');
    // 先除以最大分量，使有限的大法线在归一化前不会溢出。
    const scale = Math.max(Math.abs(nx), Math.abs(ny), Math.abs(nz)) || 1;
    const len = Math.hypot(nx / scale, ny / scale, nz / scale);
    if (scale * len < 1e-12) throw new RangeError('点 ' + i + ' 的法线过短');
    const n = [nx / scale / len, ny / scale / len, nz / scale / len];
    const tangent = Math.abs(n[1]) < 0.9 ? [n[2], 0, -n[0]] : [0, -n[2], n[1]];
    const tLen = Math.hypot(...tangent), t = tangent.map(v => v / tLen), b = cross3(n, t);
    for (let j = 0; j < taps.length; j++) {
      const [dn, dt, db] = taps[j];
      const dist = sampleSdf3D(sdf, x + (dn*n[0] + dt*t[0] + db*b[0]),
        y + (dn*n[1] + dt*t[1] + db*b[1]), z + (dn*n[2] + dt*t[2] + db*b[2]));
      phi[j] = dist <= 0 ? 0 : Math.min(1, dist / dn);
    }
    innerRing.sort();
    outerRing.sort();
    let sum = 0;
    for (let j = 0; j < phi.length; j++) sum += normalized[j] * phi[j];
    result[i] = Math.max(0, Math.min(1, sum));
  }
  return result;
}
