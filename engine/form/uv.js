// 北冥引擎 · 三角网格的贴图分片、米制展平、方形装箱与畸变度量。
// 覆盖率（三角形占图集的面积比）实测：硬表面与可展形状 0.65–0.84，球 0.60–0.66，圆环 0.46–0.47。
// 片按包围矩形装箱，弧形片在自己的矩形里只占一半上下；要再高得按片的真实轮廓装。
//   segmentCharts(mesh, {maxAngleDeg, minTris}?) → {triChart, charts}，按边生长并吸收小片。
//   unwrapCharts(mesh, triChart, {iterations, relax}?) → {mesh, vertChart, chartArea3d, chartAreaUv}，沿片界复制顶点。
//       顶点在片界处拆开后重新编号，输出只含被面引用的顶点；没被任何面引用的顶点重排后无从指到，不保留。
//   packCharts(mesh, vertChart, {padding, resolution, rotate, rule}?) → {mesh, scale, rects, coverage}，间距单位为像素。
//   buildAtlas(mesh, opts?) → {mesh, triChart, vertChart, charts, scale, rects, metrics, candidate, tried, refinement}。
//       refinement 记录入选布局为消除折叠而拆开的父片数 splitCharts 及最大减半层数 maxDepth。
//       search 默认按固定表选择角度倍数、splitFill 与 rule。关闭时沿用传入值，默认不切分。splitDepth 默认 3。
//       candidate 给出 index、angleFactor、splitFill、rule。tried 按序附上 coverage、texelCv、charts；间距放不下时前两项为 null。
//   atlasMetrics(mesh, {resolution}?) → {overlap, coverage, texelCv, stretchMax, flipped, outOfRange}，直接测量给定 UV。
//   auditUvHealth(mesh, {grid}?) → {missing, degenerate, outside, overlap, healthy, problems}，按世界面积和格心覆盖检查自带 UV。
//   partitionAuthoredCharts(mesh, {maxAnisotropy, grid}?) → {pinned, chartOf, charts, preservedCharts, unwrappedCharts, preservedSurface}，逐片筛查畸变与重叠。
//   unwrapPreservingSeams(mesh, opts?) → {mesh, pinned, islands, preservedCharts, unwrappedCharts, preservedSurface, gain, coverage}，只重展未保留的面，再按统一密度装箱。
//   joinRectStrips(mesh, {maxSize}?) → {mesh, before, islands, strips, joined}，沿共边拼接同密度的矩形片。
//   repackWeightedUv(mesh, {weight, seen, unseenScale, padding, resolution, rotate, rule}?) → {mesh, vertexSource, triIsland, islands, islandScale, gain}，按可见性分片后分配密度。
//   splitOversizedIslands(mesh, {limit, pages, share, normals}) → {mesh, normals, triSource, triPiece, cut, pieces, limit}，逐格裁剪并插值顶点属性。
//   packMultiPageUv(mesh, {pages, cls, padding, resolution, rotate, rule}?) → {mesh, vertexSource, triIsland, islands, pages, grid, gain, fill, triPage, fingerprint}，均衡分页并统一缩放。
//   layoutFingerprint(mesh) → 八位十六进制字符串，按三角形角序记录量化后的贴图布局。
import { DEG } from '../core/math.js';
import { buildAdjacency, makeMesh } from './bvh.js';

const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1]*b[2] - a[2]*b[1], a[2]*b[0] - a[0]*b[2], a[0]*b[1] - a[1]*b[0]];
const sum = (a, b) => [a[0]+b[0], a[1]+b[1], a[2]+b[2]];
const length = a => Math.hypot(...a);
const unit = a => { const n = length(a); return n ? a.map(x => x/n) : [0, 0, 0]; };
const nextEdge = h => h % 3 === 2 ? h - 2 : h + 1;

function delta(verts, a, b) {
  return [verts[3*b]-verts[3*a], verts[3*b+1]-verts[3*a+1], verts[3*b+2]-verts[3*a+2]];
}

function faceFrame({ verts, tris }, t, reverse = false) {
  const a = tris[3*t], b = tris[3*t+(reverse ? 2 : 1)], c = tris[3*t+(reverse ? 1 : 2)];
  const ab = delta(verts, a, b), ac = delta(verts, a, c);
  const normal = cross(ab, ac), twiceArea = length(normal), base = length(ab);
  // 保边长的局部三角形为 (0,0)、(base,0)、(x,y)，高度用叉积以避开近共线时的相减。
  return { normal, area: twiceArea/2, base, x: base ? dot(ab, ac)/base : 0, y: base ? twiceArea/base : 0 };
}

const meshFrames = mesh => Array.from({ length: mesh.tris.length/3 }, (_, t) => faceFrame(mesh,t));

function chartNeighbors(mesh) {
  const { triNbr } = buildAdjacency(mesh), { tris, triMat, triPart } = mesh;
  for (let h = 0; h < triNbr.length; h++) {
    const t = Math.floor(h/3), other = triNbr[h];
    if (other < 0) continue;
    const a = tris[h], b = tris[nextEdge(h)];
    let opposite = false;
    for (let j = 3*other; j < 3*other+3; j++) {
      if (tris[j] === b && tris[nextEdge(j)] === a) opposite = true;
    }
    if (!opposite || triMat?.[t] !== triMat?.[other] || triPart?.[t] !== triPart?.[other]) triNbr[h] = -1;
  }
  return triNbr;
}

function absorbSmall(mesh, { neighbors, order }, groups, labels, minTris, cosLimit) {
  for (let round = 0; round < 3; round++) {
    let changed = false;
    for (const [id, group] of groups.entries()) {
      if (!group.faces.length || group.faces.length >= minTris || !length(group.normal)) continue;
      const shared = new Map();
      for (const t of group.faces) {
        for (let k = 3*t; k < 3*t+3; k++) {
          const h = order[k];
          if (neighbors[h] < 0) continue;
          const other = labels[neighbors[h]];
          if (other === id) continue;
          const edge = delta(mesh.verts, mesh.tris[h], mesh.tris[nextEdge(h)]);
          shared.set(other, (shared.get(other) ?? 0) + length(edge));
        }
      }
      let best = -1, longest = 0, closest = -Infinity;
      const source = unit(group.normal);
      for (const [other, border] of shared) {
        const target = groups[other].normal;
        const alignment = dot(source,unit(target));
        if (!length(target) || alignment < cosLimit) continue;
        // 公共边等长时并入法线更近的片，减小合并后的投影压缩；再按片号。
        if (border > longest || (border === longest && (alignment > closest || (alignment === closest && other < best)))) {
          best = other; longest = border; closest = alignment;
        }
      }
      if (best < 0) continue;
      for (const t of group.faces) { labels[t] = best; groups[best].faces.push(t); }
      groups[best].normal = sum(groups[best].normal, group.normal);
      group.faces.length = 0;
      changed = true;
    }
    if (!changed) break;
  }
}

function growthData(mesh) {
  const frames = meshFrames(mesh), neighbors = chartNeighbors(mesh);
  // 邻面号固定访问顺序；保留半边号以便吸收时仍能找到正确的公共边。
  const order = Uint32Array.from(neighbors,(_,h) => h);
  for (let h = 0; h < order.length; h += 3)
    order.subarray(h,h+3).sort((a,b) => neighbors[a]-neighbors[b] || a-b);
  return { frames, dirs: frames.map(f => unit(f.normal)), neighbors, order };
}

export function segmentCharts(mesh, { maxAngleDeg = 16, minTris = 4 } = {}) {
  return growCharts(mesh,maxAngleDeg,minTris,growthData(mesh));
}

// 标签 -1 表示此次允许生长的面。半边只从队列访问一次，叉积之和即面积加权参考方向。
function growRegion(seed, id, cosLimit, labels, { frames, dirs, neighbors, order }) {
  const faces = [seed];
  let normal = frames[seed].normal, ref = dirs[seed];
  labels[seed] = id;
  for (let i = 0; i < faces.length; i++) {
    for (let k = 3*faces[i]; k < 3*faces[i]+3; k++) {
      const t = neighbors[order[k]];
      if (t < 0 || labels[t] !== -1 || !frames[t].area || !dot(ref,ref) || dot(ref,dirs[t]) < cosLimit) continue;
      labels[t] = id;
      faces.push(t);
      normal = sum(normal,frames[t].normal);
      ref = unit(normal);
    }
  }
  return { faces,normal };
}

// 三项点积与归一化各有舍入，使零度阈值也能接纳共面邻居。
const cosineLimit = degrees => Math.cos(degrees*DEG)-8*Number.EPSILON;

function growCharts(mesh, maxAngleDeg, minTris, data) {
  if (!(maxAngleDeg >= 0 && maxAngleDeg <= 180) || !Number.isInteger(minTris) || minTris < 0)
    throw new RangeError('无效的分片角度或最小面数');
  const labels = new Int32Array(data.frames.length).fill(-1), groups = [], limit = cosineLimit(maxAngleDeg);
  for (let t = 0; t < labels.length; t++) {
    if (labels[t] === -1) groups.push(growRegion(t,groups.length,limit,labels,data));
  }
  if (minTris > 1) absorbSmall(mesh,data,groups,labels,minTris,cosineLimit(Math.min(180,3*maxAngleDeg)));
  const ids = new Map();
  const triChart = Uint32Array.from(labels, id => {
    if (!ids.has(id)) ids.set(id, ids.size);
    return ids.get(id);
  });
  return { triChart, charts: ids.size };
}

const turn = (a, b, c) => (b[0]-a[0])*(c[1]-a[1]) - (b[1]-a[1])*(c[0]-a[0]);

function convexHull(points, ids) {
  const sorted = points.slice().sort((a, b) => a[0]-b[0] || a[1]-b[1] || ids.get(a)-ids.get(b));
  function half(seq) {
    const hull = [];
    for (const p of seq) {
      while (hull.length >= 2 && turn(hull.at(-2), hull.at(-1), p) <= 0) hull.pop();
      hull.push(p);
    }
    hull.pop();
    return hull;
  }
  return half(sorted).concat(half(sorted.reverse()));
}

// 包围盒点积、差与面积乘积的浮点并列按相对误差判断，容差随单位缩放。
const tieTolerance = (a,b) => 32*Number.EPSILON*Math.max(Math.abs(a),Math.abs(b));

function alignRectangle(points, corners, vertices) {
  if (points.length === 1) return [[0, 0]];
  const ids = new Map(points.map((p,i) => [p,vertices[i]]));
  const hull = convexHull(points,ids), n = hull.length;
  let best = Infinity, bestAngle = Infinity, first = Infinity, second = Infinity, axis = [1,0], supports;
  for (let i = 0; i < n; i++) {
    const a = hull[i], b = hull[(i+1)%n], dx = b[0]-a[0], dy = b[1]-a[1], len = Math.hypot(dx, dy);
    if (!len) continue;
    const x = dx/len, y = dy/len;
    const axes = [[x,y], [-x,-y], [-y,x], [y,-x]];
    // 凸包逆时针转一周，每个方向的支点也只沿凸包前进一周。
    const project = (j, k) => axes[k][0]*hull[j][0] + axes[k][1]*hull[j][1];
    if (!supports) supports = axes.map((_, k) => {
      let s = 0;
      for (let j = 1; j < n; j++) if (project(j, k) > project(s, k)) s = j;
      return s;
    });
    const extents = supports.map((s, k) => {
      while (project((s+1)%n, k) > project(s, k)) s = (s+1)%n;
      supports[k] = s;
      return project(s, k);
    });
    const w = extents[0]+extents[1], h = extents[2]+extents[3];
    const square = Math.abs(w-h) <= tieTolerance(w,h);
    const along = square ? Math.abs(x) >= Math.abs(y) : w > h;
    const direction = along ? [x,y] : [-y,x], area = w*h;
    const angle = Math.atan2(Math.abs(direction[1]),Math.abs(direction[0]));
    const lo = Math.min(ids.get(a),ids.get(b)), hi = Math.max(ids.get(a),ids.get(b));
    const sameAngle = Math.abs(angle-bestAngle) <= tieTolerance(angle,bestAngle);
    const preferred = sameAngle ? lo < first || (lo === first && hi < second) : angle < bestAngle;
    if (!Number.isFinite(best) || (Math.abs(area-best) <= tieTolerance(area,best) ? preferred : area < best)) {
      best = area; bestAngle = angle; first = lo; second = hi; axis = direction;
    }
  }
  const [x, y] = axis;
  const rotated = points.map(([u,v]) => [u*x+v*y, v*x-u*y]);
  let left = Infinity, bottom = Infinity, right = -Infinity, top = -Infinity;
  for (const [u,v] of rotated) {
    left = Math.min(left,u); bottom = Math.min(bottom,v); right = Math.max(right,u); top = Math.max(top,v);
  }
  const cx = (left+right)/2, cy = (bottom+top)/2;
  let mx = 0, my = 0, areaSum = 0;
  for (const [i,j,k] of corners) {
    const a = rotated[i], b = rotated[j], c = rotated[k], weight = Math.abs(turn(a,b,c));
    mx += weight*((a[0]-cx)+(b[0]-cx)+(c[0]-cx))/3;
    my += weight*((a[1]-cy)+(b[1]-cy)+(c[1]-cy))/3;
    areaSum += weight;
  }
  const tolX = tieTolerance(mx,areaSum*(right-left)), tolY = tieTolerance(my,areaSum*(top-bottom));
  const flip = mx > tolX || (Math.abs(mx) <= tolX && my > tolY);
  return rotated.map(([u,v]) => flip ? [right-u,top-v] : [u-left,v-bottom]);
}

function relaxChart(initial, faces, iterations, relax) {
  let points = initial;
  const weights = new Float64Array(points.length);
  const signs = faces.map(({ ids: [a,b,c], area }) => {
    weights[a] += area; weights[b] += area; weights[c] += area;
    return Math.sign(turn(initial[a], initial[b], initial[c]));
  });
  for (let step = 0; step < iterations; step++) {
    const targets = points.map(() => [0,0]);
    for (const { ids, area, base, x, y } of faces) {
      if (!area) continue;
      const [a,b,c] = ids.map(i => points[i]);
      const u = (a[0]+b[0]+c[0])/3, v = (a[1]+b[1]+c[1])/3;
      const cx = (base+x)/3, cy = y/3;
      // 去质心后，最优转角的余弦与正弦正比于对应点的点积和与叉积和。
      const re = base*(b[0]-u) + x*(c[0]-u) + y*(c[1]-v);
      const im = base*(b[1]-v) + x*(c[1]-v) - y*(c[0]-u);
      const mag = Math.hypot(re, im), co = mag ? re/mag : 1, si = mag ? im/mag : 0;
      for (let k = 0; k < 3; k++) {
        const rx = (k === 1 ? base : k === 2 ? x : 0)-cx, ry = (k === 2 ? y : 0)-cy;
        targets[ids[k]][0] += area*(u + co*rx - si*ry);
        targets[ids[k]][1] += area*(v + si*rx + co*ry);
      }
    }
    points = points.map((p, i) => weights[i] ? p.map((s,k) => s + relax*(targets[i][k]/weights[i]-s)) : p);
  }
  return faces.some(({ ids: [a,b,c] }, i) => signs[i]*turn(points[a], points[b], points[c]) < 0) ? initial : points;
}

function chartTopology(mesh, triangles) {
  const local = new Map(), vertices = [];
  const corners = triangles.map(t => Array.from(mesh.tris.subarray(3*t,3*t+3), v => {
    if (!local.has(v)) { local.set(v,vertices.length); vertices.push(v); }
    return local.get(v);
  }));
  return { triangles, vertices, corners };
}

function flattenChart(mesh, triangles, frames, iterations, relax) {
  const piece = chartTopology(mesh,triangles);
  // 用种子面的顶点号固定刚性拟合的绕向，输入反绕时只镜像一次展开平面。
  const seed = 3*(triangles.find(t => frames[t].area) ?? triangles[0]);
  const reverse = mesh.tris[seed+1] > mesh.tris[seed+2];
  let normal = [0,0,0];
  const faces = triangles.map((t,i) => {
    const frame = reverse ? faceFrame(mesh,t,true) : frames[t], [a,b,c] = piece.corners[i];
    normal = sum(normal,frame.normal);
    return { ...frame, ids: reverse ? [a,c,b] : [a,b,c] };
  });
  const n = length(normal) ? unit(normal) : [0,0,1];
  // 选最不平行的坐标轴，叉积归一化不会放大接近零的噪声。
  const abs = n.map(Math.abs), axis = [0,0,0];
  axis[abs.indexOf(Math.min(...abs))] = 1;
  const u = unit(cross(axis, n)), v = cross(n, u);
  const initial = piece.vertices.map(i => {
    const d = delta(mesh.verts, piece.vertices[0], i);
    return [dot(d,u), dot(d,v)];
  });
  const points = relaxChart(initial,faces,iterations,relax);
  if (reverse) for (const p of points) p[1] = -p[1];
  piece.points = alignRectangle(points,piece.corners,piece.vertices);
  return piece;
}

function groupCount(labels, n) {
  if (labels.length !== n) throw new RangeError('片号数量与网格不符');
  let count = 0;
  for (const id of labels) {
    if (!Number.isInteger(id) || id < 0 || id >= n) throw new RangeError('片号越界');
    count = Math.max(count, id+1);
  }
  return count;
}

export function unwrapCharts(mesh, triChart, { iterations = 8, relax = 0.65 } = {}) {
  return unwrap(mesh,triChart,iterations,relax,meshFrames(mesh));
}

function groupFaces(triChart, charts) {
  const groups = Array.from({ length: charts }, () => []);
  triChart.forEach((id,t) => groups[id].push(t));
  return groups;
}

function unwrap(mesh, triChart, iterations, relax, frames, check) {
  if (!Number.isInteger(iterations) || iterations < 0 || !(relax >= 0 && relax <= 1))
    throw new RangeError('无效的松弛参数');
  const charts = groupCount(triChart, mesh.tris.length/3);
  const pieces = groupFaces(triChart,charts).map(triangles => {
    if (!triangles.length) throw new RangeError('片号必须连续');
    return flattenChart(mesh,triangles,frames,iterations,relax);
  });
  if (check) {
    const leaves = [], refinement = { splitCharts: 0, maxDepth: 0 };
    const allowed = new Int32Array(frames.length); // 只有当前父片的面会被标为 -1。
    function visit(piece, angle, depth) {
      if (!folded(piece,frames,check.resolution)) { leaves.push(piece); return; }
      const parent = piece.triangles;
      let groups;
      while (depth < 4) {
        depth++; angle /= 2;
        const limit = cosineLimit(angle);
        for (const t of parent) allowed[t] = -1;
        groups = [];
        for (const t of parent) {
          if (allowed[t] === -1) groups.push(growRegion(t,0,limit,allowed,check.data).faces);
        }
        // 成员相同则展开结果也相同，直接试下一层的角度。
        if (groups.length > 1) break;
      }
      if (!groups || groups.length === 1) groups = parent.map(t => [t]);
      refinement.splitCharts++;
      refinement.maxDepth = Math.max(refinement.maxDepth,depth);
      for (const group of groups) {
        group.sort((a,b) => a-b);
        visit(flattenChart(mesh,group,frames,iterations,relax),angle,depth);
      }
    }
    for (const p of pieces) visit(p,check.angle,0);
    return { ...numberedCharts(mesh,leaves,frames), refinement };
  }
  return assembleCharts(mesh,pieces,frames);
}

function folded({ triangles, points, corners }, frames, resolution) {
  if (triangles.length === 1) return false;
  // 以落盘单精度和片的最大边长检查，避免世界单位或最终装箱缩放掩盖小片重叠。
  const uv = points.map(([x,y]) => [Math.fround(x),Math.fround(y)]);
  let size = 0;
  for (const [x,y] of uv) size = Math.max(size,x,y);
  if (!size) return triangles.some(t => frames[t].area > 0);
  for (const p of uv) { p[0] /= size; p[1] /= size; }
  const faces = [];
  for (let i = 0; i < triangles.length; i++) {
    const [a,b,c] = corners[i], tri = [uv[a],uv[b],uv[c]], signed = turn(...tri)/2;
    if (signed <= 0 && frames[triangles[i]].area > 0) return true;
    if (Math.abs(signed) > 1e-12) faces.push(tri);
  }
  return countOverlaps(faces,resolution,true) !== 0;
}

function assembleCharts(mesh, pieces, frames) {
  const out = { verts: [], tris: new Uint32Array(mesh.tris.length), uvs: [], vertChart: [] };
  if (mesh.colors) out.colors = [];
  const chartArea3d = new Float64Array(pieces.length), chartAreaUv = new Float64Array(pieces.length);
  for (const [id,{ triangles, vertices, corners, points }] of pieces.entries()) {
    const start = out.vertChart.length;
    vertices.forEach((v,i) => {
      out.verts.push(...mesh.verts.subarray(3*v,3*v+3));
      if (mesh.colors) out.colors.push(...mesh.colors.subarray(3*v,3*v+3));
      out.vertChart.push(id);
      out.uvs.push(Math.fround(points[i][0]), Math.fround(points[i][1]));
    });
    triangles.forEach((t,i) => {
      for (let k = 0; k < 3; k++) out.tris[3*t+k] = start+corners[i][k];
      chartArea3d[id] += frames[t].area;
      chartAreaUv[id] += Math.abs(turn(...uvTriangle(out,t)))/2;
    });
  }
  const result = makeMesh({ ...out, triMat: mesh.triMat?.slice(), triPart: mesh.triPart?.slice(), partNames: mesh.partNames?.slice() });
  return { mesh: result, vertChart: Uint32Array.from(out.vertChart), chartArea3d, chartAreaUv };
}

function planarPiece(mesh, triangles, align) {
  const piece = chartTopology(mesh,triangles);
  const points = piece.vertices.map(v => [mesh.uvs[2*v],mesh.uvs[2*v+1]]);
  // 每次从同一米制展开图取点，递归切分不会累积旋转舍入。
  piece.points = align ? alignRectangle(points,piece.corners,piece.vertices) : points;
  let w = 0, h = 0;
  for (const [u,v] of piece.points) { w = Math.max(w,u); h = Math.max(h,v); }
  return { ...piece, w, h, boxArea: w*h };
}

function cutPiece(mesh, piece, fill, depth, leaves) {
  const { triangles, corners, points, w, h, boxArea } = piece;
  let best, limit = 0.86*boxArea;
  if (depth > 0 && triangles.length >= 4 && boxArea > 0) {
    const area = corners.reduce((s,[a,b,c]) => s+Math.abs(turn(points[a],points[b],points[c]))/2,0);
    if (area < fill*boxArea) {
      for (const [axis,cut] of [[0,0.35*w],[0,0.5*w],[0,0.65*w],[1,0.5*h]]) {
        const sides = [[],[]];
        corners.forEach(([a,b,c],i) => {
          const centroid = (points[a][axis]+points[b][axis]+points[c][axis])/3;
          sides[Number(centroid >= cut)].push(triangles[i]);
        });
        if (sides.some(side => side.length < 2)) continue;
        const children = sides.map(side => planarPiece(mesh,side,true));
        const combined = children[0].boxArea+children[1].boxArea;
        // 切位依次为长轴的三处和短轴中点。节省量并列时保留在前的切位。
        if (combined < limit && (!best || limit-combined > tieTolerance(limit,combined))) {
          best = children; limit = combined;
        }
      }
    }
  }
  if (best) for (const child of best) cutPiece(mesh,child,fill,depth-1,leaves);
  else leaves.push(piece);
}

function splitCharts(flat, fill, depth, frames) {
  if (!fill || !depth) return flat;
  const leaves = [];
  for (const faces of groupFaces(flat.triChart,flat.charts)) {
    cutPiece(flat.mesh,planarPiece(flat.mesh,faces,false),fill,depth,leaves);
  }
  if (leaves.length === flat.charts) return flat;
  return numberedCharts(flat.mesh,leaves,frames);
}

function numberedCharts(mesh, leaves, frames) {
  leaves.sort((a,b) => a.triangles[0]-b.triangles[0]);
  const triChart = new Uint32Array(frames.length);
  leaves.forEach((leaf,id) => { for (const t of leaf.triangles) triChart[t] = id; });
  return { ...assembleCharts(mesh,leaves,frames), triChart, charts: leaves.length };
}

function chartBoxes(uvs, vertChart, count) {
  const boxes = Array.from({ length: count }, (_, id) => ({ id, x: Infinity, y: Infinity, right: -Infinity, top: -Infinity }));
  vertChart.forEach((id, i) => {
    const b = boxes[id], u = uvs[2*i], v = uvs[2*i+1];
    b.x = Math.min(b.x,u); b.y = Math.min(b.y,v);
    b.right = Math.max(b.right,u); b.top = Math.max(b.top,v);
  });
  for (const b of boxes) {
    if (!Number.isFinite(b.x)) throw new RangeError('片号必须连续');
    b.w = b.right-b.x; b.h = b.top-b.y;
  }
  return boxes.sort((a,b) => Math.max(b.w,b.h)-Math.max(a.w,a.h) || a.id-b.id);
}

function subtractRect(free, used) {
  const [x,y,r,t] = used, pieces = [], clipped = [];
  for (const f of free) {
    const [l,b,right,top] = f;
    if (x >= right || r <= l || y >= top || t <= b) { pieces.push(f); continue; }
    const start = pieces.length;
    if (x > l) pieces.push([l,b,x,top]);
    if (r < right) pieces.push([r,b,right,top]);
    if (y > b) pieces.push([l,b,right,y]);
    if (t < top) pieces.push([l,t,right,top]);
    for (let i = start; i < pieces.length; i++) clipped.push(i);
  }
  // 原表已去包含。新碎片是原矩形的子集，只有新碎片可能被包含；相同者保留较早一项。
  for (const i of clipped) {
    const [l,b,r,t] = pieces[i];
    for (let j = 0; j < pieces.length; j++) {
      const q = pieces[j];
      if (!q || j === i || q[0] > l || q[1] > b || q[2] < r || q[3] < t) continue;
      if (j < i || q[0] < l || q[1] < b || q[2] > r || q[3] > t) { pieces[i] = null; break; }
    }
  }
  return pieces.filter(Boolean);
}

function placeRectangles(boxes, scale, gap, rotate, rule) {
  let free = [[gap,gap,1,1]];
  const placements = [];
  for (const box of boxes) {
    let best;
    for (const [x,y,right,top] of free) {
      for (let swap = 0; swap <= Number(rotate && box.w !== box.h); swap++) {
        const w = scale*(swap ? box.h : box.w), h = scale*(swap ? box.w : box.h);
        const r = x+w+gap, t = y+h+gap, dw = right-r, dh = top-t;
        if (dw < 0 || dh < 0) continue;
        let first = 0, second = 0; // 左下规则仅比较下面的 y、x。
        if (rule === 'short-side') { first = Math.min(dw,dh); second = Math.max(dw,dh); }
        if (rule === 'area') { first = (right-x)*(top-y)-(w+gap)*(h+gap); second = Math.min(dw,dh); }
        if (!best || (first-best.first || second-best.second || y-best.y || x-best.x || swap-best.swap) < 0) {
          best = { x, y, r, t, w, h, swap, first, second };
        }
      }
    }
    if (!best) return null;
    placements[box.id] = best;
    free = subtractRect(free, [best.x,best.y,best.r,best.t]);
  }
  return placements;
}

function uvTriangle({ uvs, tris }, t) {
  const points = [];
  for (let h = 3*t; h < 3*t+3; h++) points.push([uvs[2*tris[h]], uvs[2*tris[h]+1]]);
  return points;
}

function packBoxes(mesh, vertChart, boxes, { padding = 4, resolution = 1024, rotate = true, rule = 'short-side' }) {
  if (!Number.isFinite(resolution) || resolution <= 0 || !Number.isFinite(padding) || padding < 0)
    throw new RangeError('无效的分辨率或间距');
  if (!['short-side','area','bottom-left'].includes(rule)) throw new RangeError('未知的装箱规则');
  const count = boxes.length, gap = padding/resolution;
  let placements = placeRectangles(boxes, 0, gap, rotate, rule);
  if (!placements) return null;
  const longest = count ? Math.max(boxes[0].w, boxes[0].h) : 0;
  let scale = 1;
  if (longest > 0) {
    // 严格大于最长边倒数的最小二次幂，二分不会给整像素矩形引入十进制舍入。
    let lo = 0, hi = 2**(Math.floor(-Math.log2(longest))+1);
    for (let i = 0; i < 14; i++) {
      const mid = (lo+hi)/2, trial = placeRectangles(boxes, mid, gap, rotate, rule);
      if (trial) { lo = mid; placements = trial; } else hi = mid;
    }
    if (lo === 0) return null;
    scale = lo;
  }
  const rects = new Float32Array(4*count), uvs = new Float32Array(mesh.uvs.length);
  const byId = [];
  for (const b of boxes) {
    byId[b.id] = b;
    const p = placements[b.id];
    rects.set([p.x,p.y,p.x+p.w,p.y+p.h], 4*b.id);
  }
  vertChart.forEach((id,i) => {
    const b = byId[id], p = placements[id], u = mesh.uvs[2*i]-b.x, v = mesh.uvs[2*i+1]-b.y;
    uvs[2*i] = p.x + scale*(p.swap ? b.h-v : u);
    uvs[2*i+1] = p.y + scale*(p.swap ? u : v);
  });
  return { mesh: makeMesh({ ...mesh, uvs }), scale, rects };
}

const noRoom = () => new RangeError('给定间距和分辨率无法容纳所有片');

export function packCharts(mesh, vertChart, opts = {}) {
  const boxes = chartBoxes(mesh.uvs,vertChart,groupCount(vertChart,mesh.verts.length/3));
  const packed = packBoxes(mesh,vertChart,boxes,opts);
  if (!packed) throw noRoom();
  let coverage = 0;
  for (let t = 0; t < mesh.tris.length/3; t++) coverage += Math.abs(turn(...uvTriangle(packed.mesh,t)))/2;
  const result = makeMesh({ verts: mesh.verts.slice(), tris: mesh.tris.slice(), uvs: packed.mesh.uvs,
    colors: mesh.colors?.slice(), triMat: mesh.triMat?.slice(), triPart: mesh.triPart?.slice(), partNames: mesh.partNames?.slice() });
  return { ...packed, mesh: result, coverage };
}

// 用三个有向半平面裁剪三角形，逆时针与顺时针的输入走相同的内侧判定。
function intersectionArea(polygon, boundary) {
  const sign = Math.sign(turn(...boundary));
  for (let i = 0; i < 3; i++) {
    const a = boundary[i], b = boundary[(i+1)%3];
    const side = polygon.map(p => sign*turn(a,b,p));
    if (side.every(d => d <= 0)) return 0;
    if (side.every(d => d >= 0)) continue;
    const clipped = [];
    for (let j = 0; j < polygon.length; j++) {
      const k = (j+1)%polygon.length, p = polygon[j], q = polygon[k];
      if (side[j] >= 0) clipped.push(p);
      if ((side[j] < 0 && side[k] > 0) || (side[j] > 0 && side[k] < 0)) {
        const f = side[j]/(side[j]-side[k]);
        clipped.push([p[0]+f*(q[0]-p[0]), p[1]+f*(q[1]-p[1])]);
      }
    }
    polygon = clipped;
  }
  let twice = 0;
  for (let i = 2; i < polygon.length; i++) twice += turn(polygon[0],polygon[i-1],polygon[i]);
  return Math.abs(twice)/2;
}

function countOverlaps(triangles, resolution, firstOnly = false) {
  if (triangles.length < 2) return 0;
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  const bounds = triangles.map(([a,b,c]) => {
    const l = Math.min(a[0],b[0],c[0]), r = Math.max(a[0],b[0],c[0]);
    const d = Math.min(a[1],b[1],c[1]), t = Math.max(a[1],b[1],c[1]);
    x0 = Math.min(x0,l); x1 = Math.max(x1,r); y0 = Math.min(y0,d); y1 = Math.max(y1,t);
    return [l,d,r,t];
  });
  // 每轴约 √面数个桶，四分之一像素内的边界候选交给精确裁剪；真正的重叠按面积计。
  const side = Math.ceil(Math.sqrt(triangles.length)), tolerance = 0.25/resolution;
  const w = Math.max((x1-x0)/side,tolerance), h = Math.max((y1-y0)/side,tolerance);
  const cell = (v, origin, size) => Math.min(side-1, Math.max(0, Math.floor((v-origin)/size)));
  const buckets = new Map(), seen = new Int32Array(triangles.length).fill(-1);
  let overlap = 0;
  for (const [i, [l,b,r,t]] of bounds.entries()) {
    const left = cell(l-tolerance,x0,w), right = cell(r+tolerance,x0,w);
    const bottom = cell(b-tolerance,y0,h), top = cell(t+tolerance,y0,h);
    for (let y = bottom; y <= top; y++) for (let x = left; x <= right; x++) {
      const key = y*side+x;
      let bucket = buckets.get(key);
      if (!bucket) { bucket = []; buckets.set(key,bucket); }
      for (const j of bucket) {
        if (seen[j] === i) continue;
        seen[j] = i;
        const q = bounds[j];
        if (r <= q[0] || t <= q[1] || l >= q[2] || b >= q[3]) continue;
        if (intersectionArea(triangles[i],triangles[j]) > 1e-12) {
          if (firstOnly) return 1;
          overlap++;
        }
      }
      bucket.push(i);
    }
  }
  return overlap;
}

function stretch({ base, x, y }, [a,b,c], density) {
  if (!density) return Infinity;
  const ux = (b[0]-a[0])/base, vx = (b[1]-a[1])/base;
  const uy = (c[0]-a[0]-x*ux)/y, vy = (c[1]-a[1]-x*vx)/y;
  const xx = ux*ux+vx*vx, yy = uy*uy+vy*vy, xy = ux*uy+vx*vy;
  // 最大特征值除以 |det J|，避免用两项近似相等的数相减求小奇异值。
  return (xx+yy+Math.hypot(xx-yy,2*xy))/(2*density);
}

export function atlasMetrics(mesh, { resolution = 1024 } = {}) {
  return measureAtlas(mesh,resolution,meshFrames(mesh));
}

function measureAtlas(mesh, resolution, frames) {
  if (!Number.isFinite(resolution) || resolution <= 0 || !mesh.uvs) throw new RangeError('需要有效分辨率与贴图坐标');
  let coverage = 0, positive = 0, negative = 0, outOfRange = 0, stretchMax = 1;
  let weight = 0, mean = 0, varianceSum = 0;
  const triangles = [];
  for (let i = 0; i < mesh.uvs.length; i += 2) {
    const u = mesh.uvs[i], v = mesh.uvs[i+1];
    if (u < 0 || u > 1 || v < 0 || v > 1) outOfRange++;
  }
  for (let t = 0; t < mesh.tris.length/3; t++) {
    const tri = uvTriangle(mesh,t), signed = turn(...tri)/2, areaUv = Math.abs(signed);
    coverage += areaUv;
    if (signed > 0) positive++;
    if (signed < 0) negative++;
    if (areaUv > 1e-12) triangles.push(tri);
    const frame = frames[t];
    if (!frame.area) continue;
    const density = areaUv/frame.area, d = density-mean;
    weight += frame.area;
    mean += d*(frame.area/weight);
    varianceSum += frame.area*d*(density-mean);
    stretchMax = Math.max(stretchMax, stretch(frame,tri,density));
  }
  const texelCv = mean ? Math.sqrt(Math.max(0,varianceSum)/weight)/mean : 0;
  return { overlap: countOverlaps(triangles,resolution), coverage, texelCv, stretchMax,
    flipped: Math.min(positive,negative), outOfRange };
}

// 第一项保留原布局。圆环、球与高细分球的实测分别选出以下三个角度；
// 同角度相邻以复用展开图。填充率超过 0.86 的无重叠片在面积上已经不可能省足 14%。
const candidates = [
  [1, 0, 'short-side'],
  [19/16, 0.86, 'short-side'],
  [21.5/16, 0.75, 'area'],
  [21.5/16, 0.75, 'bottom-left'],
  [29.5/16, 0.86, 'short-side'],
];

export function buildAtlas(mesh, opts = {}) {
  const { search = true, maxAngleDeg = 16, minTris = 4, splitDepth = 3, splitFill = 0, rule = 'short-side',
    iterations = 8, relax = 0.65, resolution = 1024 } = opts;
  if (!(splitFill >= 0 && splitFill <= 1) || !Number.isInteger(splitDepth) || splitDepth < 0)
    throw new RangeError('无效的切分阈值或深度');
  if (!(maxAngleDeg >= 0 && maxAngleDeg <= 180)) throw new RangeError('无效的分片角度');
  const table = search ? candidates : [[1,splitFill,rule]], tried = [];
  const data = growthData(mesh), { frames } = data;
  let lastAngle, flat, best, bestScore = -Infinity;
  const layouts = new Map();
  for (const [index,[angleFactor,fill,packingRule]] of table.entries()) {
    const angle = Math.min(180,maxAngleDeg*angleFactor);
    if (angle !== lastAngle) {
      const seg = growCharts(mesh,angle,minTris,data);
      if (!flat || flat.refinement.splitCharts || seg.charts !== flat.charts || !seg.triChart.every((c,t) => c === flat.triChart[t])) {
        flat = unwrap(mesh,seg.triChart,iterations,relax,frames,{ angle,data,resolution });
        layouts.clear();
      }
      lastAngle = angle;
    }
    if (!layouts.has(fill)) {
      const cut = splitCharts(flat,fill,splitDepth,frames);
      layouts.set(fill,{ cut, boxes: chartBoxes(cut.mesh.uvs,cut.vertChart,cut.charts) });
    }
    const { cut, boxes } = layouts.get(fill);
    const candidate = { index, angleFactor, splitFill: fill, rule: packingRule };
    const packed = packBoxes(cut.mesh,cut.vertChart,boxes,{ ...opts, rule: packingRule });
    if (!packed) {
      tried.push({ ...candidate, coverage: null, texelCv: null, charts: cut.charts });
      continue;
    }
    const metrics = measureAtlas(packed.mesh,resolution,frames);
    const { coverage, texelCv, overlap, flipped, outOfRange } = metrics;
    tried.push({ ...candidate, coverage, texelCv, charts: cut.charts });
    const score = coverage-0.08*texelCv;
    if (!overlap && !flipped && !outOfRange && score > bestScore) {
      best = { ...packed, triChart: cut.triChart, vertChart: cut.vertChart, charts: cut.charts, metrics, candidate,
        refinement: flat.refinement };
      bestScore = score;
    }
  }
  if (!best) {
    if (tried.every(row => row.coverage === null)) throw noRoom();
    throw new Error('没有无重叠、无翻转且全部坐标在图内的候选');
  }
  return { ...best, tried };
}

function uvIslands({ verts, tris, uvs, triPart }, cls) {
  const parent = Uint32Array.from({ length: tris.length/3 }, (_, t) => t);
  function root(t) {
    while (parent[t] !== t) { parent[t] = parent[parent[t]]; t = parent[t]; }
    return t;
  }
  const first = new Map();
  for (let t = 0; t < parent.length; t++) {
    const prefix = (triPart?.[t] ?? 0) + ':' + (cls?.[t] ?? 0) + '|';
    for (let h = 3*t; h < 3*t+3; h++) {
      const i = tris[h], p = 3*i, u = 2*i;
      const key = prefix + Math.round(verts[p]*1000) + ',' + Math.round(verts[p+1]*1000) + ',' +
        Math.round(verts[p+2]*1000) + '|' + Math.round(uvs[u]*100000) + ',' + Math.round(uvs[u+1]*100000);
      const other = first.get(key);
      if (other === undefined) first.set(key,t);
      else parent[root(t)] = root(other);
    }
  }
  const ids = new Map();
  const of = Uint32Array.from(parent, (_, t) => {
    const id = root(t);
    if (!ids.has(id)) ids.set(id,ids.size);
    return ids.get(id);
  });
  return { of, count: ids.size };
}

function worldArea({ verts, tris }, t) {
  const a = tris[3*t], n = cross(delta(verts,a,tris[3*t+1]),delta(verts,a,tris[3*t+2]));
  return Math.sqrt(dot(n,n))/2;
}

function checkGrid(grid) {
  if (!Number.isInteger(grid) || grid < 1 || grid > 4096) throw new RangeError('无效的检查格数');
}

const outsideUnit = tri => tri.some(([u,v]) => u < -1e-4 || u > 1+1e-4 || v < -1e-4 || v > 1+1e-4);

function rasterUvCells([[u0,v0],[u1,v1],[u2,v2]], grid, visit) {
  const x0 = u0*grid, y0 = v0*grid, x1 = u1*grid, y1 = v1*grid, x2 = u2*grid, y2 = v2*grid;
  const dx1 = x1-x0, dy1 = y1-y0, dx2 = x2-x0, dy2 = y2-y0;
  const det = dx1*dy2-dx2*dy1, d = Math.abs(det);
  if (d < 1e-12) return;
  const sign = det < 0 ? -1 : 1;
  const left = Math.max(0,Math.floor(Math.min(x0,x1,x2))), right = Math.min(grid-1,Math.ceil(Math.max(x0,x1,x2)));
  const bottom = Math.max(0,Math.floor(Math.min(y0,y1,y2))), top = Math.min(grid-1,Math.ceil(Math.max(y0,y1,y2)));
  for (let j = bottom; j <= top; j++) {
    const y = j+0.5-y0;
    for (let i = left; i <= right; i++) {
      const x = i+0.5-x0, a = sign*(x*dy2-dx2*y), b = sign*(dx1*y-x*dy1);
      if (a > 0 && b > 0 && a+b < d) visit(j*grid+i);
    }
  }
}

export function auditUvHealth(mesh, { grid = 512 } = {}) {
  checkGrid(grid);
  const missing = { missing: true, degenerate: 1, outside: 0, overlap: 0, healthy: false, problems: ['没有贴图坐标'] };
  if (!mesh.uvs || !mesh.tris.length) return missing;
  const hits = new Uint8Array(grid*grid);
  let covered = 0, repeated = 0;
  function hit(cell) {
    if (hits[cell] === 0) { hits[cell] = 1; covered++; }
    else if (hits[cell] === 1) { hits[cell] = 2; repeated++; }
  }
  let total = 0, degenerateArea = 0, outsideArea = 0;
  let left = Infinity, right = -Infinity, bottom = Infinity, top = -Infinity;
  for (let t = 0; t < mesh.tris.length/3; t++) {
    const area = worldArea(mesh,t), tri = uvTriangle(mesh,t);
    for (const [u,v] of tri) {
      left = Math.min(left,u); right = Math.max(right,u);
      bottom = Math.min(bottom,v); top = Math.max(top,v);
    }
    total += area;
    if (area === 0) continue;
    if (Math.abs(turn(...tri))/2 < 1e-11) degenerateArea += area;
    if (outsideUnit(tri)) outsideArea += area;
    else rasterUvCells(tri,grid,hit);
  }
  if (total <= 0 || (right-left < 1e-9 && top-bottom < 1e-9)) return missing;
  const degenerate = degenerateArea/total, outside = outsideArea/total, overlap = covered ? repeated/covered : 0;
  const problems = [];
  if (degenerate > 0.02) problems.push('贴图坐标退化的表面占 '+(100*degenerate).toFixed(1)+'%');
  if (outside > 0.02) problems.push('贴图坐标超出单位方格的表面占 '+(100*outside).toFixed(1)+'%');
  if (overlap > 0.02) problems.push('被两个以上三角形同时占用的格子占 '+(100*overlap).toFixed(1)+'%');
  return { missing: false, degenerate, outside, overlap, healthy: !problems.length, problems };
}

function uvAnisotropy({ verts, tris }, t, [[u,v],[u1,v1],[u2,v2]], det) {
  const a = tris[3*t], e1 = delta(verts,a,tris[3*t+1]), e2 = delta(verts,a,tris[3*t+2]);
  const su = e1.map((x,i) => (x*(v2-v)-e2[i]*(v1-v))/det);
  const sv = e1.map((x,i) => (e2[i]*(u1-u)-x*(u2-u))/det);
  const p = dot(su,su), q = dot(su,sv), r = dot(sv,sv), n = cross(su,sv);
  const big = (p+r+Math.sqrt((p-r)*(p-r)+4*q*q))/2, small = Math.max(1e-18,dot(n,n)/big);
  return Math.min(50,Math.sqrt(big/small));
}

function rejectUvOverlaps(mesh, charts, grid) {
  const last = new Uint32Array(grid*grid), hits = new Uint8Array(grid*grid);
  function scan(chart, visit) {
    const stamp = chart.id+1;
    const mark = cell => {
      const first = last[cell] !== stamp;
      last[cell] = stamp;
      visit(cell,first);
    };
    for (const t of chart.faces) rasterUvCells(uvTriangle(mesh,t),grid,mark);
  }
  const parts = new Map();
  for (const chart of charts) {
    if (!chart.keep) continue;
    let repeated = 0;
    scan(chart,(cell,first) => {
      if (first) { chart.covered++; hits[cell] = 1; }
      else if (hits[cell] === 1) { repeated++; hits[cell] = 2; }
    });
    if (chart.covered && repeated/chart.covered > 0.02) { chart.keep = false; continue; }
    if (!parts.has(chart.part)) parts.set(chart.part,[]);
    parts.get(chart.part).push(chart);
  }
  for (const part of [...parts.keys()].sort((a,b) => a-b)) {
    const remaining = parts.get(part);
    while (remaining.length > 1) {
      last.fill(0); hits.fill(0);
      for (const chart of remaining) scan(chart,(cell,first) => {
        if (first && hits[cell] < 2) hits[cell]++;
      });
      last.fill(0);
      let loser, worst = 0.02;
      for (const chart of remaining) {
        let collided = 0;
        scan(chart,(cell,first) => { if (first && hits[cell] === 2) collided++; });
        const ratio = chart.covered ? collided/chart.covered : 0;
        if (ratio > worst || (ratio === worst && loser &&
          (chart.world < loser.world || (chart.world === loser.world && chart.id > loser.id)))) {
          loser = chart; worst = ratio;
        }
      }
      if (!loser) break;
      loser.keep = false;
      remaining.splice(remaining.indexOf(loser),1);
    }
  }
}

export function partitionAuthoredCharts(mesh, { maxAnisotropy = 2.5, grid = 256 } = {}) {
  if (!mesh.uvs) throw new RangeError('需要贴图坐标');
  if (!Number.isFinite(maxAnisotropy) || maxAnisotropy < 1 || maxAnisotropy > 50) throw new RangeError('无效的各向异性上限');
  checkGrid(grid);
  const { of: chartOf, count } = uvIslands(mesh);
  const charts = Array.from({ length: count }, (_,id) => ({ id, faces: [], world: 0, outside: 0, degenerate: 0,
    positive: 0, negative: 0, anisotropy: 0, covered: 0 }));
  const areas = new Float64Array(chartOf.length);
  let total = 0;
  for (let t = 0; t < chartOf.length; t++) {
    const chart = charts[chartOf[t]], tri = uvTriangle(mesh,t), det = turn(...tri), area = worldArea(mesh,t);
    areas[t] = area; total += area; chart.world += area;
    chart.part = mesh.triPart?.[t] ?? 0;
    if (outsideUnit(tri)) chart.outside += area;
    else if (area > 0) chart.faces.push(t);
    if (area > 0 && Math.abs(det)/2 < 1e-11) { chart.degenerate += area; continue; }
    if (det > 0) chart.positive += area;
    if (det < 0) chart.negative += area;
    if (area > 1e-10 && Math.abs(det) > 1e-12) chart.anisotropy += area*uvAnisotropy(mesh,t,tri,det);
  }
  for (const c of charts) {
    c.keep = c.world > 1e-10 && c.degenerate/c.world <= 0.02 && c.outside/c.world <= 0.02 &&
      Math.min(c.positive,c.negative)/c.world <= 0.02 && c.anisotropy/c.world <= maxAnisotropy;
  }
  rejectUvOverlaps(mesh,charts,grid);
  let preservedArea = 0, preservedCharts = 0, unwrappedCharts = 0;
  for (const c of charts) {
    if (c.keep) preservedCharts++;
    else if (c.world > 0) unwrappedCharts++;
  }
  const pinned = Uint8Array.from(chartOf,(id,t) => {
    if (charts[id].keep) preservedArea += areas[t];
    return Number(charts[id].keep);
  });
  return { pinned, chartOf, charts: count, preservedCharts, unwrappedCharts, preservedSurface: total ? preservedArea/total : 0 };
}

function checkPagePacking(padding, resolution, rule) {
  if (!Number.isFinite(resolution) || resolution <= 0 || !Number.isFinite(padding) || padding < 0)
    throw new RangeError('无效的分辨率或间距');
  if (!['short-side','area','bottom-left'].includes(rule)) throw new RangeError('未知的装箱规则');
}

function packUvPages(mesh, { of, count }, scale, pageOf, pages,
  { padding = 4, resolution = 1024, rotate = true, rule = 'short-side' } = {}) {
  checkPagePacking(padding,resolution,rule);
  const side = Math.round(Math.sqrt(pages)), gap = padding/resolution;
  const boxes = Array.from({ length: count }, (_,id) => ({
    id, left: Infinity, bottom: Infinity, right: -Infinity, top: -Infinity, vertices: new Map(),
  }));
  for (let t = 0; t < of.length; t++) {
    const b = boxes[of[t]];
    for (let j = 3*t; j < 3*t+3; j++) {
      const i = 2*mesh.tris[j], u = mesh.uvs[i], v = mesh.uvs[i+1];
      b.left = Math.min(b.left,u); b.right = Math.max(b.right,u);
      b.bottom = Math.min(b.bottom,v); b.top = Math.max(b.top,v);
    }
  }
  const lists = Array.from({ length: pages }, () => []);
  let longest = 0;
  for (const b of boxes) {
    b.w = (b.right-b.left)*scale[b.id]; b.h = (b.top-b.bottom)*scale[b.id];
    longest = Math.max(longest,b.w,b.h);
    lists[pageOf[b.id]].push(b);
  }
  for (const list of lists) list.sort((a,b) => Math.max(b.w,b.h)-Math.max(a.w,a.h) || a.id-b.id);
  function place(gain) {
    const result = [];
    for (const list of lists) {
      const page = placeRectangles(list,gain,gap,rotate,rule);
      if (!page) return null;
      result.push(page);
    }
    return result;
  }
  let placements = place(0), gain = 1;
  if (!placements) throw noRoom();
  if (longest > 0) {
    let lo = 0, hi = 1;
    while (hi*longest <= 1) hi *= 2;
    while (hi/2*longest > 1) hi /= 2;
    for (let i = 0; i < 14; i++) {
      const mid = (lo+hi)/2, trial = place(mid);
      if (trial) { lo = mid; placements = trial; } else hi = mid;
    }
    if (!lo) throw noRoom();
    gain = lo;
  }
  const fill = new Float64Array(pages);
  for (const b of boxes) fill[pageOf[b.id]] += b.w*gain*b.h*gain;
  const verts = [], tris = new Uint32Array(mesh.tris.length), uvs = [], colors = mesh.colors ? [] : undefined, sources = [];
  for (let t = 0; t < of.length; t++) {
    const id = of[t], b = boxes[id], page = pageOf[id], p = placements[page][id];
    for (let j = 3*t; j < 3*t+3; j++) {
      const i = mesh.tris[j];
      let v = b.vertices.get(i);
      if (v === undefined) {
        v = sources.length; sources.push(i); b.vertices.set(i,v);
        verts.push(mesh.verts[3*i],mesh.verts[3*i+1],mesh.verts[3*i+2]);
        if (colors) colors.push(mesh.colors[3*i],mesh.colors[3*i+1],mesh.colors[3*i+2]);
        const du = (mesh.uvs[2*i]-b.left)*scale[id], dv = (mesh.uvs[2*i+1]-b.bottom)*scale[id];
        uvs.push((page%side+p.x+gain*(p.swap ? b.h-dv : du))/side,
          (Math.floor(page/side)+p.y+gain*(p.swap ? du : dv))/side);
      }
      tris[j] = v;
    }
  }
  const packed = makeMesh({ verts, tris, uvs, colors, triMat: mesh.triMat?.slice(),
    triPart: mesh.triPart?.slice(), partNames: mesh.partNames?.slice() });
  return { mesh: packed, vertexSource: Uint32Array.from(sources), gain, fill };
}

function withRebuiltFaces(mesh, pinned, options) {
  const faces = [];
  for (let t = 0; t < pinned.length; t++) if (!pinned[t]) faces.push(t);
  if (!faces.length) return mesh;
  const tris = new Uint32Array(3*faces.length);
  faces.forEach((t,i) => tris.set(mesh.tris.subarray(3*t,3*t+3),3*i));
  const sub = makeMesh({ verts: mesh.verts, colors: mesh.colors, tris, partNames: mesh.partNames,
    triMat: mesh.triMat && Uint16Array.from(faces,t => mesh.triMat[t]),
    triPart: mesh.triPart && Uint16Array.from(faces,t => mesh.triPart[t]) });
  const rebuilt = buildAtlas(sub,options).mesh;
  const offset = mesh.verts.length/3, combined = mesh.tris.slice();
  faces.forEach((t,i) => {
    for (let k = 0; k < 3; k++) combined[3*t+k] = offset+rebuilt.tris[3*i+k];
  });
  function append(a,b) {
    const result = new a.constructor(a.length+b.length);
    result.set(a); result.set(b,a.length);
    return result;
  }
  return makeMesh({ ...mesh, tris: combined, verts: append(mesh.verts,rebuilt.verts),
    uvs: append(mesh.uvs ?? new Float32Array(2*offset),rebuilt.uvs),
    colors: mesh.colors && append(mesh.colors,rebuilt.colors) });
}

export function unwrapPreservingSeams(mesh, opts = {}) {
  const { maxAnisotropy = 2.5, grid = 256, maxAngleDeg = 16, minTris = 4, iterations = 8, relax = 0.65,
    padding = 4, resolution = 1024, rotate = true, rule = 'short-side' } = opts;
  checkPagePacking(padding,resolution,rule);
  if (!mesh.tris.length) throw new RangeError('网格没有三角形');
  const { pinned, preservedCharts, unwrappedCharts, preservedSurface } = mesh.uvs && !auditUvHealth(mesh).missing ?
    partitionAuthoredCharts(mesh,{ maxAnisotropy, grid }) :
    { pinned: new Uint8Array(mesh.tris.length/3), preservedCharts: 0, unwrappedCharts: 0, preservedSurface: 0 };
  const packing = { padding, resolution, rotate, rule };
  const combined = withRebuiltFaces(mesh,pinned,{ ...packing, search: false, maxAngleDeg, minTris, iterations, relax });
  const islands = uvIslands(combined,pinned);
  const world = new Float64Array(islands.count), uv = new Float64Array(islands.count);
  islands.of.forEach((id,t) => {
    world[id] += worldArea(combined,t);
    uv[id] += Math.abs(turn(...uvTriangle(combined,t)))/2;
  });
  const scale = world.map((w,id) => w > 1e-12 && uv[id] > 1e-12 ? Math.sqrt(w/uv[id]) : 1);
  const packed = packUvPages(combined,islands,scale,new Uint32Array(islands.count),1,packing);
  let coverage = 0;
  for (let t = 0; t < pinned.length; t++) coverage += Math.abs(turn(...uvTriangle(packed.mesh,t)))/2;
  return { mesh: packed.mesh, pinned, islands: islands.count, preservedCharts, unwrappedCharts, preservedSurface, gain: packed.gain, coverage };
}

function requireUv(mesh) {
  if (!mesh || typeof mesh !== 'object' || !mesh.uvs) throw new RangeError('需要贴图坐标');
}

function checkFaceValues(values, count, name, valid) {
  if (values === undefined) return;
  if ((!Array.isArray(values) && !ArrayBuffer.isView(values)) || values.length !== count)
    throw new RangeError(name+' 长度不正确');
  for (const x of values) if (!valid(x)) throw new RangeError(name+' 含有无效值');
}

function islandBounds(mesh, { of, count }) {
  const boxes = Array.from({ length: count }, (_,id) => ({
    id, minU: Infinity, minV: Infinity, maxU: -Infinity, maxV: -Infinity,
  }));
  of.forEach((id,t) => {
    const b = boxes[id];
    b.part = mesh.triPart?.[t] ?? 0;
    for (let h = 3*t; h < 3*t+3; h++) {
      const i = 2*mesh.tris[h], u = mesh.uvs[i], v = mesh.uvs[i+1];
      b.minU = Math.min(b.minU,u); b.minV = Math.min(b.minV,v);
      b.maxU = Math.max(b.maxU,u); b.maxV = Math.max(b.maxV,v);
    }
  });
  for (const b of boxes) { b.w = b.maxU-b.minU; b.h = b.maxV-b.minV; }
  return boxes;
}

const difference = (a,b) => [a[0]-b[0],a[1]-b[1],a[2]-b[2]];
const magnitude = a => Math.sqrt(dot(a,a));

function stripRectangle(mesh, box, faces) {
  let area = 0, largest = 0, face;
  for (const t of faces) {
    const size = Math.abs(turn(...uvTriangle(mesh,t)))/2;
    area += size;
    if (size > largest) { largest = size; face = t; }
  }
  if (face === undefined || !box.w || !box.h || area < 0.998*box.w*box.h) return null;
  // 面积凑满还不够，只用一次的边必须正好围成包围盒的四边，叠放的面不能借出不存在的边。
  const once = new Map(), key = v => Math.round(mesh.uvs[2*v]*100000)+','+Math.round(mesh.uvs[2*v+1]*100000);
  for (const t of faces) for (let k = 0; k < 3; k++) {
    const p = mesh.tris[3*t+k], q = mesh.tris[3*t+(k+1)%3], e = [key(p),key(q)].sort().join('|');
    if (once.has(e)) once.set(e,null);
    else once.set(e,[mesh.uvs[2*p],mesh.uvs[2*p+1],mesh.uvs[2*q],mesh.uvs[2*q+1]]);
  }
  const tol = 1e-4*Math.max(box.w,box.h), on = (a,b,x) => Math.abs(a-x) <= tol && Math.abs(b-x) <= tol;
  let border = 0;
  for (const e of once.values()) if (e) {
    const [u0,v0,u1,v1] = e;
    if (!on(u0,u1,box.minU) && !on(u0,u1,box.maxU) && !on(v0,v1,box.minV) && !on(v0,v1,box.maxV)) return null;
    border += Math.hypot(u1-u0,v1-v0);
  }
  if (Math.abs(border-2*(box.w+box.h)) > 1e-3*(box.w+box.h)) return null;
  const [a,b,c] = uvTriangle(mesh,face), det = turn(a,b,c);
  if (Math.abs(det) < 1e-14) return null;
  const i = mesh.tris[3*face], origin = mesh.verts.subarray(3*i,3*i+3);
  const ab = delta(mesh.verts,i,mesh.tris[3*face+1]), ac = delta(mesh.verts,i,mesh.tris[3*face+2]);
  const du = ab.map((x,j) => (x*(c[1]-a[1])-ac[j]*(b[1]-a[1]))/det);
  const dv = ab.map((x,j) => (ac[j]*(b[0]-a[0])-x*(c[0]-a[0]))/det);
  const lu = magnitude(du), lv = magnitude(dv);
  if (!lu || Math.abs(lu-lv) > 0.02*Math.max(lu,lv) || Math.abs(dot(du,dv)) > 0.02*lu*lv) return null;
  const at = (u,v) => du.map((x,j) => origin[j]+x*(u-a[0])+dv[j]*(v-a[1]));
  for (const t of faces) for (let h = 3*t; h < 3*t+3; h++) {
    const v = mesh.tris[h], p = at(mesh.uvs[2*v],mesh.uvs[2*v+1]);
    if (magnitude(difference(p,mesh.verts.subarray(3*v,3*v+3))) > 0.002) return null;
  }
  const { minU, minV, maxU, maxV } = box;
  const corners = [at(minU,minV),at(maxU,minV),at(maxU,maxV),at(minU,maxV)];
  const points = corners.map(p => p.map(x => Math.round(x*1000)).join(','));
  const edges = points.map((x,j) => {
    const y = points[(j+1)%4];
    return x < y ? x+'|'+y : y+'|'+x;
  });
  return { ...box, w: box.w*lu, h: box.h*lv, scale: 1/lu, faces, corners, edges };
}

function growStrip(seed, exit, edges, used, cap) {
  const across = (r,j) => j%2 ? r.w : r.h;
  const chain = [{ rect: seed, entry: (exit+2)%4 }], members = new Set([seed]);
  let extent = across(seed,exit);
  for (const forward of [true,false]) {
    for (;;) {
      const { rect, entry } = forward ? chain.at(-1) : chain[0];
      const edge = rect.edges[forward ? (entry+2)%4 : entry];
      const next = edges.get(edge).find(({ rect: r }) => !members.has(r) && !used.has(r) &&
        r.part === seed.part && Math.abs(r.scale-seed.scale) <= 0.02*seed.scale);
      if (!next) break;
      const extra = across(next.rect,next.entry);
      if ((extent+extra)*seed.scale > cap) break;
      extent += extra; members.add(next.rect);
      if (forward) chain.push(next);
      else chain.unshift({ rect: next.rect, entry: (next.entry+2)%4 });
    }
  }
  return chain;
}

function writeStrip(mesh, uvs, chain, seed) {
  let from, offset = 0;
  for (const { rect, entry: j } of chain) {
    const c = rect.corners, swap = from && magnitude(difference(c[j],from)) > 0.002;
    const ea = c[swap ? (j+1)%4 : j], eb = c[swap ? j : (j+1)%4], fa = c[(j+(swap ? 2 : 3))%4];
    const edge = difference(eb,ea), across = difference(fa,ea), width = magnitude(edge), depth = magnitude(across);
    const along = edge.map(x => x/width), over = across.map(x => x/depth);
    for (const t of rect.faces) for (let h = 3*t; h < 3*t+3; h++) {
      const v = mesh.tris[h], d = difference(mesh.verts.subarray(3*v,3*v+3),ea);
      uvs[2*v] = seed.minU+dot(d,along)*seed.scale;
      uvs[2*v+1] = seed.minV+(offset+dot(d,over))*seed.scale;
    }
    offset += depth; from = fa;
  }
}

export function joinRectStrips(mesh, { maxSize } = {}) {
  requireUv(mesh);
  if (maxSize !== undefined && !(Number.isFinite(maxSize) && maxSize > 0)) throw new RangeError('无效的条带长度上限');
  const islands = uvIslands(mesh), groups = groupFaces(islands.of,islands.count), edges = new Map(), rects = [];
  let longest = 0;
  for (const b of islandBounds(mesh,islands)) {
    longest = Math.max(longest,b.w,b.h);
    const rect = stripRectangle(mesh,b,groups[b.id]);
    if (!rect) continue;
    rects.push(rect);
    rect.edges.forEach((key,entry) => {
      if (!edges.has(key)) edges.set(key,[]);
      edges.get(key).push({ rect, entry });
    });
  }
  rects.sort((a,b) => Math.max(b.w,b.h)-Math.max(a.w,a.h) || a.id-b.id);
  const used = new Set(), uvs = mesh.uvs.slice();
  let strips = 0;
  for (const r of rects) {
    if (used.has(r)) continue;
    for (const exit of r.w >= r.h ? [2,1] : [1,2]) {
      const chain = growStrip(r,exit,edges,used,maxSize ?? longest);
      if (chain.length < 2) continue;
      writeStrip(mesh,uvs,chain,r);
      for (const { rect } of chain) used.add(rect);
      strips++;
      break;
    }
  }
  const result = makeMesh({ verts: mesh.verts.slice(), tris: mesh.tris.slice(), uvs, colors: mesh.colors?.slice(),
    triMat: mesh.triMat?.slice(), triPart: mesh.triPart?.slice(), partNames: mesh.partNames?.slice() });
  return { mesh: result, before: islands.count, islands: islands.count-used.size+strips, strips, joined: used.size };
}

export function repackWeightedUv(mesh, { weight, seen, unseenScale = 0.3, ...packing } = {}) {
  requireUv(mesh);
  const n = mesh.tris.length/3;
  checkFaceValues(weight,n,'weight',x => Number.isFinite(x) && x > 0);
  checkFaceValues(seen,n,'seen',x => x === 0 || x === 1);
  if (!(Number.isFinite(unseenScale) && unseenScale > 0 && unseenScale <= 1)) throw new RangeError('无效的看不见片缩放');
  const islands = uvIslands(mesh,seen), scale = new Float64Array(islands.count).fill(1);
  const weighted = new Float64Array(islands.count), surface = new Float64Array(islands.count);
  islands.of.forEach((id,t) => {
    if (seen?.[t] === 0) scale[id] = unseenScale;
    else if (weight) {
      const area = worldArea(mesh,t)+1e-12;
      surface[id] += area; weighted[id] += area*weight[t];
    }
  });
  for (let id = 0; id < scale.length; id++) if (surface[id]) scale[id] = weighted[id]/surface[id];
  // 装箱从有限的二次幂开始二分，双精度的最大二次幂为最大有限数除以其尾数。
  const largestPower = Number.MAX_VALUE/(2-Number.EPSILON);
  const longest = islandBounds(mesh,islands).reduce((n,b) => Math.max(n,Math.max(b.w,b.h)*scale[b.id]),0);
  if (!Number.isFinite(longest) || (longest > 0 && longest*largestPower <= 1)) throw noRoom();
  const { mesh: result, vertexSource, gain } = packUvPages(mesh,islands,scale,new Uint8Array(islands.count),1,packing);
  // 密度比例过悬殊时，小比例片的坐标写进单精度后会重合。
  for (let t = 0; t < n; t++) if (turn(...uvTriangle(mesh,t)) && !turn(...uvTriangle(result,t)))
    throw new RangeError('权重比例过大，第 '+t+' 个面的贴图坐标在单精度下坍缩');
  return { mesh: result, vertexSource, triIsland: islands.of, islands: islands.count, islandScale: scale, gain };
}

function checkPages(pages) {
  if (![1,4,16].includes(pages)) throw new RangeError('页数只能是 1、4 或 16');
}

function clipUvPolygon(poly, axis, line, sign, tol) {
  const d = poly.map(p => sign*(p[axis]-line)), snap = d.map(x => Math.abs(x) <= tol ? 0 : x);
  // 整块都贴在格线上时按重心归到一侧，格线两侧的判定互补，同一块不会两边都出。
  if (snap.every(x => x === 0)) {
    const side = d.reduce((s,x) => s+x,0);
    return side > 0 || (side === 0 && sign > 0) ? poly : [];
  }
  const clipped = [];
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i], b = poly[(i+1)%poly.length], da = snap[i], db = snap[(i+1)%poly.length];
    if (da >= 0) clipped.push(a);
    if ((da < 0 && db > 0) || (da > 0 && db < 0)) {
      const f = da/(da-db), p = a.map((x,k) => x+(b[k]-x)*f);
      p[axis] = line;
      clipped.push(p);
    }
  }
  return clipped;
}

// 切块遍历的候选格总数上限，超过时输出面数与内存都会失控。
const MAX_SPLIT_CELLS = 1 << 22;

function faceCells({ tris, uvs }, t, { minU, minV, nx, ny, cw, ch }) {
  const cell = (x,lo,size,n) => n === 1 ? 0 : Math.min(n-1,Math.max(0,Math.floor((x-lo)/size)));
  let left = Infinity, right = -Infinity, down = Infinity, up = -Infinity;
  for (let h = 3*t; h < 3*t+3; h++) {
    const u = uvs[2*tris[h]], v = uvs[2*tris[h]+1];
    left = Math.min(left,u); right = Math.max(right,u); down = Math.min(down,v); up = Math.max(up,v);
  }
  return [cell(left,minU,cw,nx),cell(right,minU,cw,nx),cell(down,minV,ch,ny),cell(up,minV,ch,ny)];
}

function splitFaceCells(tri, [left,right,down,up], box, emit) {
  const { minU, minV, nx, ny, cw, ch, base } = box, det = turn(...tri), sign = Math.sign(det);
  // 贴线容差与退化门槛都按格和原面的尺度取，极扁的面切开后不会整块判成退化；绕向反了的碎片只是舍入噪声。
  const floor = 1e-9*Math.min(Math.abs(det),cw*ch), tu = 1e-6*cw, tv = 1e-6*ch;
  let emitted = false;
  for (let j = down; j <= up; j++) for (let i = left; i <= right; i++) {
    let p = tri;
    if (i > 0) p = clipUvPolygon(p,0,minU+i*cw,1,tu);
    if (i+1 < nx) p = clipUvPolygon(p,0,minU+(i+1)*cw,-1,tu);
    if (j > 0) p = clipUvPolygon(p,1,minV+j*ch,1,tv);
    if (j+1 < ny) p = clipUvPolygon(p,1,minV+(j+1)*ch,-1,tv);
    for (let q = 1; q+1 < p.length; q++) {
      if (sign*turn(p[0],p[q],p[q+1]) > floor) { emit(p[0],p[q],p[q+1],base+j*nx+i); emitted = true; }
    }
  }
  // 贴图面积为零的面裁不出碎片，整面按重心归格原样输出，不能从结果里消失。
  if (!emitted) {
    const cell = (x,lo,size,a,b) => Math.min(b,Math.max(a,Math.floor((x-lo)/size)));
    const i = cell((tri[0][0]+tri[1][0]+tri[2][0])/3,minU,cw,left,right), j = cell((tri[0][1]+tri[1][1]+tri[2][1])/3,minV,ch,down,up);
    emit(...tri,base+j*nx+i);
  }
}

export function splitOversizedIslands(mesh, { limit, pages, share = 0.5, normals, maxCells = MAX_SPLIT_CELLS } = {}) {
  requireUv(mesh);
  if ((limit === undefined) === (pages === undefined)) throw new RangeError('limit 与 pages 必须且只能给一个');
  if (normals !== undefined) {
    if (normals?.length !== mesh.verts.length) throw new RangeError('normals 长度不正确');
    for (let i = 0; i < normals.length; i++) if (!Number.isFinite(normals[i])) throw new RangeError('normals 含有非有限数');
  }
  if (pages !== undefined) {
    checkPages(pages);
    if (!(Number.isFinite(share) && share > 0 && share <= 1)) throw new RangeError('无效的页内占比');
  } else if (!(typeof limit === 'number' && limit > 0)) throw new RangeError('无效的岛长度上限');
  const islands = uvIslands(mesh), boxes = islandBounds(mesh,islands);
  if (pages !== undefined) {
    const area = boxes.reduce((s,b) => s+b.w*b.h,0);
    limit = area > 0 ? share*Math.sqrt(area/pages) : Infinity;
  }
  let base = 0, cut = 0, pieces = 0;
  for (const b of boxes) {
    b.nx = Math.max(1,Math.ceil(b.w/limit-1e-6)); b.ny = Math.max(1,Math.ceil(b.h/limit-1e-6));
    b.cw = b.w/b.nx; b.ch = b.h/b.ny; b.base = base;
    const count = b.nx*b.ny;
    base += count;
    // 块号从零起，最大块号必须能写进 Uint32Array。
    if (base > 0x100000000) throw new RangeError('无效的岛长度上限');
    if (count > 1) { cut++; pieces += count; }
  }
  let candidates = 0;
  islands.of.forEach((id,t) => {
    const b = boxes[id];
    if (b.nx === 1 && b.ny === 1) return;
    const [left,right,down,up] = faceCells(mesh,t,b);
    candidates += (right-left+1)*(up-down+1);
  });
  if (candidates > maxCells) throw new RangeError(`切块需要遍历 ${candidates} 个候选格，超过上限 ${maxCells}`);
  const verts = [], tris = [], uvs = [], colors = mesh.colors ? [] : undefined, outNormals = normals ? [] : null;
  const sources = [], pieceIds = [], reused = new Map();
  function attributes(i) {
    const p = [mesh.uvs[2*i],mesh.uvs[2*i+1],mesh.verts[3*i],mesh.verts[3*i+1],mesh.verts[3*i+2]];
    if (normals) p.push(normals[3*i],normals[3*i+1],normals[3*i+2]);
    if (colors) p.push(mesh.colors[3*i],mesh.colors[3*i+1],mesh.colors[3*i+2]);
    return p;
  }
  function vertex(p,t) {
    const id = verts.length/3;
    uvs.push(p[0],p[1]); verts.push(p[2],p[3],p[4]);
    if (outNormals) {
      let n = [p[5],p[6],p[7]], len = magnitude(n);
      if (len <= 1e-12) {
        const a = mesh.tris[3*t];
        n = cross(delta(mesh.verts,a,mesh.tris[3*t+1]),delta(mesh.verts,a,mesh.tris[3*t+2]));
        len = magnitude(n);
        if (len <= 1e-15) { n = [0,1,0]; len = 1; }
      }
      outNormals.push(n[0]/len,n[1]/len,n[2]/len);
    }
    if (colors) colors.push(p.at(-3),p.at(-2),p.at(-1));
    return id;
  }
  islands.of.forEach((id,t) => {
    const b = boxes[id];
    if (b.nx === 1 && b.ny === 1) {
      for (let h = 3*t; h < 3*t+3; h++) {
        const i = mesh.tris[h];
        if (!reused.has(i)) reused.set(i,vertex(attributes(i),t));
        tris.push(reused.get(i));
      }
      sources.push(t); pieceIds.push(b.base);
    } else {
      const tri = [attributes(mesh.tris[3*t]),attributes(mesh.tris[3*t+1]),attributes(mesh.tris[3*t+2])];
      splitFaceCells(tri,faceCells(mesh,t,b),b,(a,b,c,piece) => {
        tris.push(vertex(a,t),vertex(b,t),vertex(c,t));
        sources.push(t); pieceIds.push(piece);
      });
    }
  });
  const triSource = Uint32Array.from(sources);
  const result = makeMesh({ verts, tris, uvs, colors, triPart: mesh.triPart && Uint16Array.from(triSource,t => mesh.triPart[t]),
    triMat: mesh.triMat && Uint16Array.from(triSource,t => mesh.triMat[t]), partNames: mesh.partNames?.slice() });
  return { mesh: result, normals: outNormals && Float32Array.from(outNormals), triSource, triPiece: Uint32Array.from(pieceIds), cut, pieces, limit };
}

export function packMultiPageUv(mesh, { pages = 1, cls, ...packing } = {}) {
  requireUv(mesh);
  checkPages(pages);
  checkFaceValues(cls,mesh.tris.length/3,'cls',x => Number.isInteger(x) && x >= 0);
  const islands = uvIslands(mesh,cls), groups = new Map();
  let total = 0;
  for (const b of islandBounds(mesh,islands)) {
    b.area = b.w*b.h;
    if (!groups.has(b.part)) groups.set(b.part,{ part: b.part, area: 0, boxes: [] });
    const group = groups.get(b.part);
    group.boxes.push(b); group.area += b.area; total += b.area;
  }
  const load = new Float64Array(pages), pageOf = new Uint8Array(islands.count), share = total/pages;
  function emptiest() {
    let page = 0;
    for (let i = 1; i < pages; i++) if (load[i] < load[page]) page = i;
    return page;
  }
  for (const group of [...groups.values()].sort((a,b) => b.area-a.area || a.part-b.part)) {
    const together = group.area <= 0.25*share, groupPage = together ? emptiest() : undefined;
    if (!together) group.boxes.sort((a,b) => b.area-a.area || a.id-b.id);
    for (const b of group.boxes) {
      const page = groupPage ?? emptiest();
      pageOf[b.id] = page; load[page] += b.area;
    }
  }
  const packed = packUvPages(mesh,islands,new Float64Array(islands.count).fill(1),pageOf,pages,packing);
  return { ...packed, triIsland: islands.of, islands: islands.count, pages, grid: Math.round(Math.sqrt(pages)),
    triPage: Uint8Array.from(islands.of,id => pageOf[id]), fingerprint: layoutFingerprint(packed.mesh) };
}

export function layoutFingerprint(mesh) {
  requireUv(mesh);
  let h = 0x811c9dc5;
  for (const v of mesh.tris) for (let axis = 0; axis < 2; axis++) {
    const q = Math.round(mesh.uvs[2*v+axis]*4096) & 0xffff;
    h = Math.imul(h ^ (q & 255),0x01000193);
    h = Math.imul(h ^ (q >>> 8),0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8,'0');
}
