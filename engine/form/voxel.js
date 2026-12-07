// 北冥引擎 · 在规则格点上把三角网格重建为封闭外壳，填实被外表面包围的内腔。
//   voxelRemesh(mesh, {res = 64, maxCells = 4_500_000}?) 接受 RawMesh、最长边分辨率与格点预算。
//   返回 {mesh, res, h, grid, cells, tris, watertight, selfIntersections, rollback, earlyExit}。
//   h 为米，grid 数格点；新网格只携带位置、索引和输入已有的材质。
//   早退（empty 空、degenerate 全退化、planar 共面、unresolved 格点没采到表面）交回输入的完整副本，
//   全部通道都在；前三种不建格，格点数为零，unresolved 照实报建过的格子。厚度不到包围盒对角线百万分之一的按共面算。
//   重建前先焊点：只合并离同一个代表点不超过格距四十分之一的点，所以相距超过格距二十分之一的两点
//   不会被焊到一起；比格距四十分之一还小的零件焊成一点，不进输出；比一格还小的零件不保证采得到。
//   几何只由输入的几何决定：顶点怎么编号、面怎么排、每个面从哪个顶点写起都不影响输出的位置和索引。
//   材质取离新面重心最近的原面；两个原面一样近时取面号小的那个。
import { clamp } from '../core/math.js';
import { buildBvh, closestPoint, closestPtOnTri, countSelfIntersections, makeMesh,
  meshBounds, meshStats, selfIntersectingTris } from './bvh.js';
import { fillHoles, fixNormals, weld } from './repair.js';

const PAD = 3, BAND = 1.35, WALL = 0.92, ISO = 0.78;
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const cross = (a, b) => [a[1]*b[2] - a[2]*b[1], a[2]*b[0] - a[0]*b[2], a[0]*b[1] - a[1]*b[0]];
const dot = (a, b) => a[0]*b[0] + a[1]*b[1] + a[2]*b[2];
const point = (verts, i) => [verts[3*i], verts[3*i+1], verts[3*i+2]];
const next = h => h % 3 === 2 ? h - 2 : h + 1;

function classify({ verts, tris }, bounds, h) {
  if (!tris.length) return 'empty';
  if (!h) return 'degenerate';
  // 按最接近 h 的下侧二次幂缩放边向量：保留共线边的有效位，再用 h 度量点面距离。
  const unit = 2 ** Math.floor(Math.log2(h));
  let largest = 0, normal, origin;
  for (let t = 0; t < tris.length; t += 3) {
    const a = point(verts, tris[t]);
    const ab = sub(point(verts, tris[t+1]), a).map(x => x / unit);
    const ac = sub(point(verts, tris[t+2]), a).map(x => x / unit);
    const n = cross(ab, ac), area2 = Math.hypot(...n);
    if (area2 > largest) { largest = area2; normal = n; origin = a; }
  }
  if (largest === 0) return 'degenerate';
  const limit = 1e-6 * (bounds.diag / h) * largest;
  // 只看面用到的顶点：没被引用的孤点不该把共面的模型判成立体。
  for (const v of tris) {
    const i = 3*v, d = (verts[i]-origin[0])/h * normal[0] + (verts[i+1]-origin[1])/h * normal[1]
      + (verts[i+2]-origin[2])/h * normal[2];
    if (Math.abs(d) > limit) return null;
  }
  return 'planar';
}

// 焊接按顶点号先到先得、补洞按面的先后走；顶点按坐标、面按顶点号排好，结果才只由几何决定。
// 焊接前后各排一次：重合的点焊成一个之后，面的先后还留着焊接前的编号痕迹。
function canonical({ verts, tris }) {
  const n = verts.length/3, order = Array.from({ length: n }, (_, i) => i);
  order.sort((a, b) => verts[3*a]-verts[3*b] || verts[3*a+1]-verts[3*b+1] || verts[3*a+2]-verts[3*b+2]);
  const rank = new Uint32Array(n), sorted = new Float64Array(verts.length), faces = [];
  order.forEach((v, r) => { rank[v] = r; sorted.set(verts.subarray(3*v, 3*v+3), 3*r); });
  for (let t = 0; t < tris.length; t += 3) {
    const f = [rank[tris[t]], rank[tris[t+1]], rank[tris[t+2]]], k = f.indexOf(Math.min(...f));
    faces.push([f[k], f[(k+1)%3], f[(k+2)%3]]);
  }
  faces.sort((a, b) => a[0]-b[0] || a[1]-b[1] || a[2]-b[2]);
  return makeMesh({ verts: sorted, tris: faces.flat() });
}

function seal(mesh) {
  const welded = canonical(weld(canonical(mesh), { eps: 0.025, preserveParts: false }).mesh);
  return fillHoles(fixNormals(welded).mesh, { maxEdges: 1024 }).mesh;
}

function distanceBand({ verts, tris }, grid, cells) {
  const [nx, ny] = grid, distances = new Float64Array(cells).fill(Infinity);
  const p = [0, 0, 0], q = [0, 0, 0];
  for (let t = 0; t < tris.length; t += 3) {
    const a = point(verts, tris[t]), b = point(verts, tris[t+1]), c = point(verts, tris[t+2]);
    const n = cross(sub(b, a), sub(c, a)), limit = BAND * Math.hypot(...n);
    const lo = a.map((v, k) => Math.max(1, Math.ceil(Math.min(v, b[k], c[k]) - BAND)));
    const hi = a.map((v, k) => Math.min(grid[k]-2, Math.floor(Math.max(v, b[k], c[k]) + BAND)));
    for (let z = lo[2]; z <= hi[2]; z++) {
      p[2] = z;
      for (let y = lo[1]; y <= hi[1]; y++) {
        p[1] = y;
        const row = nx * (y + ny*z), yz = (y-a[1])*n[1] + (z-a[2])*n[2];
        for (let x = lo[0]; x <= hi[0]; x++) {
          if (Math.abs((x-a[0])*n[0] + yz) > limit) continue;
          p[0] = x;
          closestPtOnTri(p, a, b, c, q);
          const d = Math.hypot(x-q[0], y-q[1], z-q[2]);
          if (d <= BAND && d < distances[row+x]) distances[row+x] = d;
        }
      }
    }
  }
  return distances;
}

function exteriorField(d, [nx, ny, nz]) {
  const layer = nx*ny, outside = new Uint8Array(d.length), queue = new Uint32Array(d.length);
  let head = 0, tail = 0;
  function visit(i) {
    if (!outside[i] && d[i] > WALL) { outside[i] = 1; queue[tail++] = i; }
  }
  visit(0);
  while (head < tail) {
    const i = queue[head++], x = i % nx, y = Math.floor(i / nx) % ny;
    if (x) visit(i-1);
    if (x+1 < nx) visit(i+1);
    if (y) visit(i-nx);
    if (y+1 < ny) visit(i+nx);
    if (i >= layer) visit(i-layer);
    if (i < layer*(nz-1)) visit(i+layer);
  }
  // 边界一层一定在外部，只有内部格点才需要访问六邻居。
  for (let i = 0; i < d.length; i++) {
    if (outside[i]) d[i] = Math.min(d[i], BAND) - ISO;
    else if (d[i] > WALL) d[i] = -1;
    else if (outside[i-1] || outside[i+1] || outside[i-nx] || outside[i+nx] || outside[i-layer] || outside[i+layer]) {
      const phi = d[i] - ISO;
      d[i] = Math.abs(phi) < 1e-7 ? -1e-7 : phi;
    } else d[i] = -ISO;
  }
  return d;
}

const corners = Array.from({ length: 8 }, (_, i) => [i & 1, (i >> 1) & 1, i >> 2]);

// 预先按八角符号编排六个四面体。三条切边的中点就能定绕向：
// 沿各边在开区间内移动交点时，三点不会共线，朝外的绕向始终相同。
function cubeCase(mask) {
  const cuts = [];
  for (const a of [1, 2, 4]) for (const b of [1, 2, 4]) {
    if (a === b) continue;
    const tet = [0, a, a+b, 7];
    const inside = tet.filter(i => mask & (1 << i)), outside = tet.filter(i => !(mask & (1 << i)));
    if (!inside.length || !outside.length) continue;
    const outward = [0, 0, 0];
    for (let k = 0; k < 3; k++) {
      for (const i of outside) outward[k] += corners[i][k] / outside.length;
      for (const i of inside) outward[k] -= corners[i][k] / inside.length;
    }
    function emit(edges) {
      const [p,q,r] = edges.map(([i,j]) => corners[i].map((v,k) => (v+corners[j][k])/2));
      if (dot(cross(sub(q,p), sub(r,p)), outward) < 0) [edges[1],edges[2]] = [edges[2],edges[1]];
      for (const [i,j] of edges) cuts.push(8*Math.min(i,j) + Math.max(i,j));
    }
    if (inside.length === 2) {
      const [i,j] = inside, [u,v] = outside;
      emit([[i,u], [i,v], [j,v]]);
      emit([[i,u], [j,v], [j,u]]);
    } else {
      const [one, three] = inside.length === 1 ? [inside, outside] : [outside, inside];
      emit(three.map(i => [one[0],i]));
    }
  }
  return cuts;
}
const cases = Array.from({ length: 1 << 8 }, (_, mask) => cubeCase(mask));

function extract(phi, [nx, ny, nz]) {
  const offsets = corners.map(([x,y,z]) => x + nx*(y + ny*z));
  const edges = new Map(), verts = [], tris = [], local = new Int32Array(64);
  for (let z = 0; z < nz-1; z++) for (let y = 0; y < ny-1; y++) for (let x = 0; x < nx-1; x++) {
    const base = x + nx*(y + ny*z);
    let mask = 0;
    for (let i = 0; i < 8; i++) if (phi[base+offsets[i]] < 0) mask |= 1 << i;
    if (!mask || mask === 255) continue;
    local.fill(-1);
    for (const edge of cases[mask]) {
      if (local[edge] < 0) {
        const a = edge >> 3, b = edge & 7, i = base+offsets[a], j = base+offsets[b];
        const key = i*phi.length + j;
        let v = edges.get(key);
        if (v === undefined) {
          v = verts.length / 3;
          edges.set(key, v);
          const t = clamp(phi[i] / (phi[i]-phi[j]), 1e-4, 1-1e-4);
          const p = corners[a], q = corners[b];
          verts.push(x+p[0]+t*(q[0]-p[0]), y+p[1]+t*(q[1]-p[1]), z+p[2]+t*(q[2]-p[2]));
        }
        local[edge] = v;
      }
      // 每个面使用三条不同的边，交点均严格在边内，因此没有重合顶点。
      tris.push(local[edge]);
    }
  }
  return makeMesh({ verts, tris });
}

// 每条有向半边只出现一次；在封闭且绕向一致的表面，出半边恰好枚举去重后的邻点。
function vertexStars({ verts, tris }) {
  const offsets = new Uint32Array(verts.length/3 + 1), corners = new Uint32Array(tris.length);
  for (const i of tris) offsets[i+1]++;
  for (let i = 1; i < offsets.length; i++) offsets[i] += offsets[i-1];
  const cursor = offsets.slice();
  for (let c = 0; c < tris.length; c++) corners[cursor[tris[c]]++] = c;
  return { offsets, corners };
}

function smooth({ verts, tris }, { offsets, corners }) {
  let src = verts, dst = new Float64Array(verts.length);
  for (const factor of [0.33, -0.34, 0.33, -0.34]) {
    for (let v = 0; v < offsets.length-1; v++) {
      const p = 3*v, count = offsets[v+1]-offsets[v];
      let dx = 0, dy = 0, dz = 0;
      for (let i = offsets[v]; i < offsets[v+1]; i++) {
        const q = 3*tris[next(corners[i])];
        dx += src[q] - src[p]; dy += src[q+1] - src[p+1]; dz += src[q+2] - src[p+2];
      }
      dst[p] = src[p] + factor*dx/count;
      dst[p+1] = src[p+1] + factor*dy/count;
      dst[p+2] = src[p+2] + factor*dz/count;
    }
    [src, dst] = [dst, src];
  }
}

function acceptsMove({ verts, tris }, { offsets, corners }, v, dx, dy, dz) {
  const p = 3*v;
  for (let i = offsets[v]; i < offsets[v+1]; i++) {
    const c = next(corners[i]), a = 3*tris[c], b = 3*tris[next(c)];
    const ex = verts[b]-verts[a], ey = verts[b+1]-verts[a+1], ez = verts[b+2]-verts[a+2];
    const rx = verts[p]-verts[a], ry = verts[p+1]-verts[a+1], rz = verts[p+2]-verts[a+2];
    const nx = ey*rz-ez*ry, ny = ez*rx-ex*rz, nz = ex*ry-ey*rx;
    const mx = nx + ey*dz-ez*dy, my = ny + ez*dx-ex*dz, mz = nz + ex*dy-ey*dx;
    const len = Math.hypot(mx,my,mz);
    if (len <= 1e-12 || nx*mx+ny*my+nz*mz <= 0.30*len*Math.hypot(nx,ny,nz)) return false;
  }
  return true;
}

function project(mesh, stars, sealed) {
  const { verts } = mesh, tree = buildBvh(sealed), target = new Float64Array(verts.length);
  for (const blend of [0.60, 0.75]) {
    for (let i = 0; i < verts.length; i += 3) target.set(closestPoint(tree, point(verts, i/3)).point, i);
    for (let i = 0; i < verts.length; i += 3) {
      let dx = (target[i]-verts[i])*blend, dy = (target[i+1]-verts[i+1])*blend, dz = (target[i+2]-verts[i+2])*blend;
      const len = Math.hypot(dx,dy,dz);
      if (len < 1e-9) continue;
      if (len > 0.85) { dx *= 0.85/len; dy *= 0.85/len; dz *= 0.85/len; }
      if (acceptsMove(mesh, stars, i/3, dx, dy, dz)) {
        verts[i] += dx; verts[i+1] += dy; verts[i+2] += dz;
      }
    }
  }
}

function restore(mesh, { offsets, corners }, base) {
  const { verts, tris } = mesh;
  for (let round = 0; round <= 4; round++) {
    const hits = selfIntersectingTris(buildBvh(mesh));
    if (!hits.pairs.length) return round ? 'local' : 'none';
    if (round === 4) break;
    const marked = new Uint8Array(verts.length/3);
    for (let i = 0; i < tris.length; i++) if (hits.flags[Math.floor(i/3)]) marked[tris[i]] = 1;
    if (round) {
      for (let v = 0; v < marked.length; v++) if (marked[v] === 1) {
        for (let i = offsets[v]; i < offsets[v+1]; i++) marked[tris[next(corners[i])]] ||= 2;
      }
    }
    for (let i = 0; i < verts.length; i++) if (marked[Math.floor(i/3)]) {
      verts[i] = round < 2 ? (verts[i]+base[i])/2 : base[i];
    }
  }
  verts.set(base);
  return 'full';
}

function transferMaterials(out, original) {
  const tree = buildBvh(original), { verts, tris } = out, p = [0, 0, 0];
  out.triMat = new Uint16Array(tris.length/3);
  for (let i = 0; i < tris.length; i += 3) {
    const a = 3*tris[i], b = 3*tris[i+1], c = 3*tris[i+2];
    for (let k = 0; k < 3; k++) p[k] = (verts[a+k]+verts[b+k]+verts[c+k])/3;
    out.triMat[i/3] = original.triMat[closestPoint(tree, p).tri];
  }
}

function report(mesh, res, h, grid, cells, rollback, earlyExit) {
  return { mesh, res, h, grid, cells, tris: mesh.tris.length/3, watertight: meshStats(mesh).watertight,
    selfIntersections: countSelfIntersections(buildBvh(mesh)).total, rollback, earlyExit };
}

export function voxelRemesh(mesh, { res = 64, maxCells = 4_500_000 } = {}) {
  if (!Number.isInteger(res) || res < 16 || res > 256) throw new RangeError('res 必须是 [16, 256] 内的整数');
  const bounds = meshBounds(mesh), longest = Math.max(...bounds.size), h = longest/res;
  const early = (reason, grid = [0,0,0], cells = 0) => {
    const copy = {};
    for (const [key, channel] of Object.entries(mesh)) copy[key] = channel.slice();
    return report(makeMesh(copy), res, h, grid, cells, 'none', reason);
  };
  const reason = classify(mesh, bounds, h);
  if (reason) return early(reason);
  const dimensions = r => bounds.size.map(s => Math.max(2, Math.ceil(s/longest*r)) + 2*PAD + 1);
  const product = ([x,y,z]) => x*y*z;
  const grid = dimensions(res), cells = product(grid);
  if (!(cells <= maxCells)) {
    let r = res-1;
    while (r >= 16 && !(product(dimensions(r)) <= maxCells)) r--;
    throw new RangeError(`需要 ${cells} 个格点，上限 ${maxCells}，可用最大 res：${r >= 16 ? r : '无（最小为 16）'}`);
  }
  // 先减边界再换单位，避免在大平移坐标上加减以米计的外扩量。
  const work = makeMesh({ verts: mesh.verts.map((v,i) => (v-bounds.min[i%3])/h + PAD), tris: mesh.tris.slice() });
  const sealed = seal(work);
  if (!sealed.tris.length) return early('degenerate');
  const field = exteriorField(distanceBand(sealed, grid, cells), grid);
  const out = extract(field, grid);
  if (!out.tris.length) return early('unresolved', grid, cells);
  const base = out.verts.slice(), stars = vertexStars(out);
  smooth(out, stars);
  project(out, stars, sealed);
  const rollback = restore(out, stars, base);
  for (let i = 0; i < out.verts.length; i++) out.verts[i] = (out.verts[i]-PAD)*h + bounds.min[i%3];
  if (mesh.triMat) transferMaterials(out, mesh);
  return report(out, res, h, grid, cells, rollback, null);
}
