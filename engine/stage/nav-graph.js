// 北冥引擎 · 从三角网格烘焙步行导航图，在眼高采样视线并按原面号分配贴图密度。
//   bakeNavGraph(mesh, {bvh, spacing, seed, maxLandmarks}?) → 脚点、净空、围合、连通块、压缩邻接表和地标。
//   covered 每个节点一字节，眼点竖直向上 30 米内命中任一面记 1，露天记 0。
//   节点间距至少 0.5 米，抽稀仅合并高差小于 0.55 米的近点。
//   连边用半径 0.16 米的窄柱，站点和行走器用半径 0.32 米的身体，均用叠球覆盖台阶以上的身高。
//   整块露天且至少半数节点脚下另有楼层时判为孤立屋顶；仅在有其他类型的块时剔除。
//   simulateWalkGaze(mesh, {bvh, nav, walkers, steps, seed, reach, triChart}?) → 图、路线、访问次数、姿态数、逐面通量与密度、面积占比。
//   省略 nav 会按 bakeNavGraph 的默认参数建图，仿真的 seed 只控制路线和视线。密网格应传 triChart，否则只有射线命中的面能获得密度信号。
//   传了 triChart 后重要度、密度和两个面积占比都按片算：片里有一面被看到，整片面积都计入；hits、flux、minDist 仍是逐面的。
//   createWalker(mesh, {bvh, nav, start, yaw, pitch}?) → feet、yaw、pitch 与 look、step、eye、gaze，位置单位米，角度单位弧度。
// 连边以 0.16 米为最大落脚步距，较窄的地缝和仅比 0.55 米台阶高几毫米的薄墙都可能被跨过。
// 无向边只做单向验证，下行时从上一脚的头顶高度探地，可能先碰到低侧的顶板。
// 默认 spacing 随场景增大，长场景中的窄桥等通道需要调小 spacing 才易采到节点。
// 每根竖直采样列最多数 256 次命中（正反面都算），楼层叠得更多时最底下的几层采不到；层数上百时建图耗时按层数的平方涨。
// 为保留观众可达区域，孤立屋顶先按上述规则剔除，通不到主区的独立小平台还可能被连通块大小门槛剔除。
// 坡度取法线竖直分量的绝对值。单面房间绕序朝外时，腰部至少三向近距离命中背面会使室内地面点落选。
// 行走器遇阻只分试 X、Z 位移，贴斜墙时可能停住，不沿墙的切向投影移动。
import { clamp, mulberry } from '../core/math.js';
import { buildBvh, closestPoint, occluded, raycast } from '../form/bvh.js';

const EYE = 1.65, WAIST = 0.95, BODY = 1.80, RADIUS = 0.32, STEP = 0.55, PROBE = RADIUS/2;
const EDGE_RADIUS = RADIUS/2;
const MAX_COLUMN_HITS = 256;
const REACH = 55, UP = [0, 1, 0], DOWN = [0, -1, 0];
const D = Math.SQRT1_2;
const COMPASS = [[0, 0, -1], [-D, 0, -D], [-1, 0, 0], [-D, 0, D],
  [0, 0, 1], [D, 0, D], [1, 0, 0], [D, 0, -D]];
const S8 = [-0.7, -0.5, -0.3, -0.1, 0.1, 0.3, 0.5, 0.7];
const length = (x, y, z) => Math.sqrt(x*x + y*y + z*z);

function seededRandom(seed) {
  if (!Number.isInteger(seed) || seed < 0 || seed > 0xffffffff) throw new RangeError('seed 必须是 0 到 4294967295 的整数');
  return mulberry(seed);
}

function unit(x, y, z) {
  const d = length(x, y, z);
  return [x/d, y/d, z/d];
}

function geometry(mesh, bvh, nav) {
  const { tris, verts } = mesh, n = tris.length / 3;
  if (bvh && bvh.triOrder.length !== n) throw new RangeError('bvh 面数与 mesh 不一致');
  if (nav && nav.triCount !== n) throw new RangeError('nav 面数与 mesh 不一致');
  const normals = new Float32Array(tris.length), area = new Float64Array(n), standable = new Uint8Array(n);
  for (let t = 0; t < n; t++) {
    const k = 3*t, a = 3*tris[k], b = 3*tris[k+1], c = 3*tris[k+2];
    const bx = verts[b]-verts[a], by = verts[b+1]-verts[a+1], bz = verts[b+2]-verts[a+2];
    const cx = verts[c]-verts[a], cy = verts[c+1]-verts[a+1], cz = verts[c+2]-verts[a+2];
    const x = by*cz-bz*cy, y = bz*cx-bx*cz, z = bx*cy-by*cx;
    const d = length(x, y, z);
    area[t] = d/2;
    if (d > 0) {
      normals.set([x/d, y/d, z/d], k);
      standable[t] = Math.abs(y/d) >= 0.7; // 在法线降为单精度前判定临界坡度。
    }
  }
  return { bvh: bvh ?? buildBvh(mesh), normals, area, standable };
}

function groundProbe(scene, x, y, z, tMax) {
  const hit = raycast(scene.bvh, [x, y, z], DOWN, { tMax });
  return hit && { y: y-hit.t, standable: scene.standable[hit.tri] };
}

function bodyFits(bvh, x, y, z, r) {
  const low = STEP+r, span = BODY-r-low, gaps = Math.ceil(span/(1.2*r));
  const limit = { maxDist: r };
  for (let i = 0; i <= gaps; i++) {
    const h = low+span*(i/gaps);
    if (closestPoint(bvh, [x, y+h, z], limit)) return false;
  }
  return true;
}

function walkSegment(scene, ax, ay, az, bx, bz, radius) {
  const dx = bx-ax, dz = bz-az, steps = Math.max(1, Math.ceil(length(dx, 0, dz)/PROBE));
  let y = ay;
  for (let k = 1; k <= steps; k++) {
    const f = k/steps, x = ax+dx*f, z = az+dz*f;
    const ground = groundProbe(scene, x, y+BODY, z, BODY+STEP+0.05);
    if (!ground?.standable || Math.abs(ground.y-y) > STEP || !bodyFits(scene.bvh, x, ground.y, z, radius)) return null;
    y = ground.y;
  }
  return y;
}

function standingRoom(bvh, x, y, z) {
  if (!bodyFits(bvh, x, y, z, RADIUS)) return null;
  const waist = [x, y+WAIST, z], eye = [x, y+EYE, z];
  let clearance = 2.5, backs = 0, enclosure = 0;
  for (const dir of COMPASS) {
    const hit = raycast(bvh, waist, dir, { tMax: 2.5 });
    if (hit) {
      clearance = Math.min(clearance, hit.t);
      if (hit.backface) backs++;
    }
  }
  if (backs >= 3) return null;
  for (const dir of COMPASS) {
    const hit = raycast(bvh, eye, dir, { tMax: 30 });
    if (hit && !hit.backface) enclosure++;
  }
  const covered = occluded(bvh, eye, UP, { tMax: 30 });
  return { x, y, z, clearance, enclosure, covered };
}

function hasFloorBelow(scene, x, y, z) {
  let top = y-0.15;
  const bottom = top-30;
  for (let layer = 0; layer < MAX_COLUMN_HITS && top >= bottom; layer++) {
    const hit = raycast(scene.bvh, [x, top, z], DOWN, { tMax: top-bottom });
    if (!hit) break;
    // 向下射线命中正面时法线朝上，坡度复用降精度前的逐面判定。
    if (!hit.backface && scene.standable[hit.tri]) return true;
    top = top-hit.t-0.15;
  }
  return false;
}

function candidates(scene, spacing, rnd) {
  const { min, max, size } = scene.bvh.bounds, g = Math.max(0.45, 0.6*spacing), points = [];
  const nx = Math.ceil(size[0]/g), nz = Math.ceil(size[2]/g);
  for (let ix = 0; ix < nx; ix++) {
    for (let iz = 0; iz < nz; iz++) {
      const x = min[0]+ix*g+(0.25+0.5*rnd())*g, z = min[2]+iz*g+(0.25+0.5*rnd())*g;
      let top = max[1]+0.5;
      for (let layer = 0; layer < MAX_COLUMN_HITS; layer++) {
        const hit = groundProbe(scene, x, top, z, Infinity);
        if (!hit) break;
        if (hit.standable) {
          const p = standingRoom(scene.bvh, x, hit.y, z);
          if (p) points.push({ ...p, roofLike: !p.covered && hasFloorBelow(scene, x, p.y, z), order: points.length });
        }
        top = hit.y-0.15;
      }
    }
  }
  return points.sort((a, b) => b.clearance-a.clearance || a.order-b.order);
}

// 以抽稀间距分桶；近邻查询和连边查询共用已收节点的整数格号。
function spatialGrid(bounds, spacing) {
  const { min, size } = bounds, ngz = Math.floor(size[2]/spacing)+1, buckets = new Map();
  const cell = (x, axis) => Math.max(0, Math.floor((x-min[axis])/spacing));
  return {
    add(p, i) {
      const key = cell(p.x, 0)*ngz+cell(p.z, 2);
      if (!buckets.has(key)) buckets.set(key, []);
      buckets.get(key).push(i);
    },
    *near(p, radius) {
      const x1 = cell(p.x+radius, 0), z1 = Math.min(ngz-1, cell(p.z+radius, 2));
      for (let x = cell(p.x-radius, 0); x <= x1; x++) {
        for (let z = cell(p.z-radius, 2); z <= z1; z++) {
          const ids = buckets.get(x*ngz+z);
          if (ids) yield* ids;
        }
      }
    },
  };
}

function horizontalSq(a, b) {
  const x = b.x-a.x, z = b.z-a.z;
  return x*x+z*z;
}

function selectLandmarks(points, spacing, limit) {
  if (!points.length || !limit) return new Uint32Array();
  const center = { x: 0, z: 0 };
  for (const p of points) { center.x += p.x; center.z += p.z; }
  center.x /= points.length;
  center.z /= points.length;
  const distance = Float64Array.from(points, p => horizontalSq(p, center));
  const result = [], separation = 1.2*spacing;
  while (result.length < limit) {
    let best = 0;
    for (let i = 1; i < points.length; i++) if (distance[i] > distance[best]) best = i;
    if (result.length && distance[best] < separation*separation) break;
    if (!result.length) distance.fill(Infinity);
    result.push(best);
    const p = points[best];
    for (let i = 0; i < points.length; i++) {
      const dy = points[i].y-p.y;
      distance[i] = Math.min(distance[i], horizontalSq(p, points[i])+dy*dy);
    }
  }
  return Uint32Array.from(result);
}

function bake(scene, { spacing, seed = 1, maxLandmarks = 10 } = {}) {
  const { bounds } = scene.bvh, points = [], triCount = scene.area.length;
  spacing ??= Math.max(1.35, length(bounds.size[0], 0, bounds.size[2])/50);
  if (!Number.isFinite(spacing) || spacing < 0.5) throw new RangeError('spacing 须为至少 0.5 米的有限数');
  if (!Number.isSafeInteger(maxLandmarks) || maxLandmarks < 0) throw new RangeError('maxLandmarks 必须为非负整数');
  const grid = spatialGrid(bounds, spacing), rnd = seededRandom(seed);
  for (const p of triCount ? candidates(scene, spacing, rnd) : []) {
    let crowded = false;
    for (const i of grid.near(p, spacing)) {
      if (horizontalSq(p, points[i]) < spacing*spacing && Math.abs(p.y-points[i].y) < STEP) {
        crowded = true;
        break;
      }
    }
    if (!crowded) { grid.add(p, points.length); points.push(p); }
  }

  const parent = Uint32Array.from(points, (_, i) => i), rows = points.map(() => []);
  function root(i) {
    while (i !== parent[i]) { parent[i] = parent[parent[i]]; i = parent[i]; }
    return i;
  }
  const range = 2.5*spacing;
  for (const [i, a] of points.entries()) {
    for (const j of grid.near(a, range)) {
      if (j <= i) continue;
      const b = points[j], horizontal = horizontalSq(a, b), dy = b.y-a.y;
      if (horizontal > range*range || Math.abs(dy) > 2.2) continue;
      const y = walkSegment(scene, a.x, a.y, a.z, b.x, b.z, EDGE_RADIUS);
      if (y === null || Math.abs(y-b.y) > 0.1) continue;
      const cost = Math.sqrt(horizontal+dy*dy)*(1+0.3*Math.max(0, 1-Math.min(a.clearance, b.clearance)));
      rows[i].push([j, cost]);
      rows[j].push([i, cost]);
      const ri = root(i), rj = root(j);
      parent[Math.max(ri, rj)] = Math.min(ri, rj);
    }
  }
  const sizes = new Uint32Array(points.length), roofNodes = new Uint32Array(points.length);
  const hasCover = new Uint8Array(points.length);
  for (let i = 0; i < points.length; i++) {
    const r = root(i);
    sizes[r]++;
    if (points[i].covered) hasCover[r] = 1;
    if (points[i].roofLike) roofNodes[r]++;
  }
  const isolatedRoof = r => !hasCover[r] && 2*roofNodes[r] >= sizes[r];
  const discardRoofs = sizes.some((size, r) => size > 0 && !isolatedRoof(r));
  let largest = 0;
  for (let r = 0; r < sizes.length; r++) {
    if (discardRoofs && isolatedRoof(r)) sizes[r] = 0;
    largest = Math.max(largest, sizes[r]);
  }
  const minimum = Math.max(2, Math.ceil(0.25*largest)), labels = new Map();
  const kept = [], ids = new Uint32Array(points.length), blocks = [], starts = [0], neighbors = [], costs = [];
  for (let i = 0; i < points.length; i++) {
    const r = root(i);
    if (sizes[r] < minimum) continue;
    if (!labels.has(r)) labels.set(r, labels.size);
    blocks.push(labels.get(r));
    ids[i] = kept.length;
    kept.push(points[i]);
  }
  for (let i = 0; i < points.length; i++) {
    if (sizes[root(i)] < minimum) continue;
    for (const [j, cost] of rows[i].sort((a, b) => a[0]-b[0])) {
      neighbors.push(ids[j]);
      costs.push(cost);
    }
    starts.push(neighbors.length);
  }
  const feet = new Float64Array(3*kept.length);
  kept.forEach(({ x, y, z }, i) => feet.set([x, y, z], 3*i));
  return { count: kept.length, feet, clearance: Float32Array.from(kept, p => p.clearance),
    enclosure: Uint8Array.from(kept, p => p.enclosure), covered: Uint8Array.from(kept, p => p.covered),
    component: Uint32Array.from(blocks), adjStart: Uint32Array.from(starts),
    adjTo: Uint32Array.from(neighbors), adjCost: Float64Array.from(costs),
    landmarks: selectLandmarks(kept, spacing, maxLandmarks), spacing, triCount };
}

export function bakeNavGraph(mesh, { bvh, ...options } = {}) {
  return bake(geometry(mesh, bvh), options);
}

// 二叉小顶堆按代价、节点号排序；旧代价在弹出时丢弃。
function shortestPath(nav, from, to) {
  if (nav.component[from] !== nav.component[to]) return [];
  const dist = new Float64Array(nav.count).fill(Infinity), prev = new Uint32Array(nav.count);
  const heap = [[0, from]];
  const before = (a, b) => a[0] < b[0] || (a[0] === b[0] && a[1] < b[1]);
  dist[from] = 0;
  while (heap.length) {
    const [cost, i] = heap[0], last = heap.pop();
    if (heap.length) {
      let k = 0;
      while (2*k+1 < heap.length) {
        let child = 2*k+1;
        if (child+1 < heap.length && before(heap[child+1], heap[child])) child++;
        if (!before(heap[child], last)) break;
        heap[k] = heap[child];
        k = child;
      }
      heap[k] = last;
    }
    if (cost !== dist[i]) continue;
    if (i === to) {
      const path = [to];
      while (path.at(-1) !== from) path.push(prev[path.at(-1)]);
      return path.reverse();
    }
    for (let e = nav.adjStart[i]; e < nav.adjStart[i+1]; e++) {
      const j = nav.adjTo[e], next = cost+nav.adjCost[e];
      if (next >= dist[j]) continue;
      dist[j] = next;
      prev[j] = i;
      const entry = [next, j];
      let k = heap.length;
      while (k > 0) {
        const p = Math.floor((k-1)/2);
        if (!before(entry, heap[p])) break;
        heap[k] = heap[p];
        k = p;
      }
      heap[k] = entry;
    }
  }
  return [];
}

function walkRoutes(nav, walkers, steps, rnd) {
  const visits = new Uint32Array(nav.count), nodes = [], start = [0];
  const { feet, adjStart, adjTo } = nav;
  const lm = nav.landmarks.length >= 2 ? nav.landmarks : Uint32Array.from(visits, (_, i) => i);
  function record(route) {
    if (!route.length) return;
    for (const i of route) { visits[i]++; nodes.push(i); }
    start.push(nodes.length);
  }
  const m = lm.length;
  for (let r = 0; m && r < Math.max(walkers, Math.min(18, 2*m)); r++) {
    const a = lm[r%m], b = lm[(r+1+Math.floor(rnd()*Math.max(1, m-1)))%m];
    if (a !== b) record(shortestPath(nav, a, b));
  }
  for (let b = 0; m && b < walkers; b++) {
    const route = [lm[b%m]];
    let previous = -1, lastDir;
    for (let s = 0; s < steps; s++) {
      const i = route.at(-1), a = 3*i;
      let best = -1, bestScore = -Infinity, bestDir;
      for (let e = adjStart[i]; e < adjStart[i+1]; e++) {
        const j = adjTo[e], k = 3*j;
        const dir = unit(feet[k]-feet[a], feet[k+1]-feet[a+1], feet[k+2]-feet[a+2]);
        let score = -1.2*visits[j]+0.9*rnd()-2.5*(j === previous);
        if (lastDir) score += 0.65*(lastDir[0]*dir[0]+lastDir[1]*dir[1]+lastDir[2]*dir[2]);
        if (score > bestScore) { bestScore = score; best = j; bestDir = dir; }
      }
      if (best < 0) break;
      route.push(best);
      previous = i;
      lastDir = bestDir;
    }
    record(route);
  }
  return { visits, walks: { start: Uint32Array.from(start), nodes: Uint32Array.from(nodes) } };
}

function gazeFan(bvh, eye, g, reach, sample) {
  const [gx, gy, gz] = g, horizontal = length(gx, 0, gz);
  // 水平投影在单位向量的舍入精度以内时，用世界 X 轴确定扇面的右方。
  const rx = horizontal > Number.EPSILON ? -gz/horizontal : 1;
  const rz = horizontal > Number.EPSILON ? gx/horizontal : 0;
  const ux = -rz*gy, uy = rz*gx-rx*gz, uz = rx*gy;
  let slot = 0;
  for (const x of [-0.6, 0, 0.6]) {
    for (const y of [-0.4, 0, 0.3]) {
      const dir = unit(gx+x*rx+y*ux, gy+y*uy, gz+x*rz+y*uz);
      const weight = x && y ? 0.65 : x || y ? 0.85 : 1;
      sample(slot++, dir, raycast(bvh, eye, dir, { tMin: 0.08, tMax: reach }), weight);
    }
  }
}

function collectGaze(scene, feet, walks, reach, rnd, energy) {
  const { area, normals } = scene;
  const hits = new Uint32Array(area.length), flux = new Float64Array(area.length);
  const minDist = new Float32Array(area.length).fill(Infinity);
  function sample(slot, dir, hit, weight) {
    if (!hit) return;
    const t = hit.tri, k = 3*t;
    const c = Math.abs(normals[k]*dir[0]+normals[k+1]*dir[1]+normals[k+2]*dir[2]);
    if (c < 0.12) return;
    hits[t]++;
    minDist[t] = Math.min(minDist[t], hit.t);
    const projected = weight*c*Math.sqrt(c), distance = Math.max(hit.t, 0.75);
    flux[t] += projected/(distance*Math.max(area[t], 0.04));
    if (energy) energy[t] += projected/distance;
  }
  const { start, nodes } = walks;
  for (let row = 0; row+1 < start.length; row++) {
    const lo = start[row], hi = start[row+1];
    for (let i = lo; i < hi; i++) {
      const a = 3*nodes[Math.max(lo, i-1)], b = 3*nodes[Math.min(hi-1, i+1)], k = 3*nodes[i];
      const dx = feet[b]-feet[a], dz = feet[b+2]-feet[a+2], d = length(dx, 0, dz);
      const [hx, , hz] = d ? [dx/d, 0, dz/d] : COMPASS[Math.floor(rnd()*8)];
      const eye = [feet[k], feet[k+1]+EYE, feet[k+2]];
      const look = (s, u) => gazeFan(scene.bvh, eye, unit(hx-s*hz, u, hz+s*hx), reach, sample);
      look(0, -0.04);
      look(0.45, 0.03);
      look(-0.45, 0.03);
      look(S8[Math.floor(rnd()*8)], -0.14);
    }
  }
  return { hits, flux, minDist, poses: 4*nodes.length };
}

function weights(area, flux) {
  const importance = new Float32Array(area.length), density = new Float32Array(area.length).fill(0.5);
  const seen = [];
  let total = 0, visible = 0, high = 0;
  for (let t = 0; t < area.length; t++) {
    total += area[t];
    if (flux[t] > 0) { seen.push(t); visible += area[t]; }
  }
  seen.sort((a, b) => flux[a]-flux[b] || a-b);
  let sum = 0, reference = 1e-12;
  for (const t of seen) {
    sum += area[t];
    if (sum >= 0.85*visible) { reference = Math.max(reference, flux[t]); break; }
  }
  for (let t = 0; t < area.length; t++) {
    if (!flux[t]) continue;
    const s = flux[t]/reference;
    importance[t] = Math.min(1, 1.1*s/(s+0.1));
    density[t] = 0.7+0.55*importance[t];
    if (importance[t] >= 0.55) high += area[t];
  }
  return { importance, density, seenShare: total ? visible/total : 0, highShare: total ? high/total : 0 };
}

function chartWeights(area, energy, triChart) {
  const ids = new Map();
  const group = triChart.map(id => {
    if (!ids.has(id)) ids.set(id, ids.size);
    return ids.get(id);
  });
  const chartArea = new Float64Array(ids.size), chartFlux = new Float64Array(ids.size);
  for (let t = 0; t < group.length; t++) {
    chartArea[group[t]] += area[t];
    chartFlux[group[t]] += energy[t];
  }
  for (let i = 0; i < ids.size; i++) chartFlux[i] /= Math.max(chartArea[i], 0.04);
  const charts = weights(chartArea, chartFlux);
  return { ...charts, importance: Float32Array.from(group, i => charts.importance[i]),
    density: Float32Array.from(group, i => charts.density[i]) };
}

export function simulateWalkGaze(mesh, { bvh, nav, walkers = 8, steps = 28, seed = 23, reach = REACH, triChart } = {}) {
  if (![walkers, steps].every(n => Number.isSafeInteger(n) && n >= 0)) throw new RangeError('walkers 和 steps 必须为非负整数');
  if (triChart && (!(triChart instanceof Uint32Array) || triChart.length !== mesh.tris.length/3)) {
    throw new RangeError('triChart 须为每面一个无符号整数');
  }
  const rnd = seededRandom(seed), scene = geometry(mesh, bvh, nav);
  nav ??= bake(scene);
  const routes = walkRoutes(nav, walkers, steps, rnd);
  const energy = triChart ? new Float64Array(scene.area.length) : null;
  const gaze = collectGaze(scene, nav.feet, routes.walks, reach, rnd, energy);
  const result = triChart ? chartWeights(scene.area, energy, triChart) : weights(scene.area, gaze.flux);
  return { nav, ...routes, ...gaze, ...result };
}

export function createWalker(mesh, { bvh, nav, start, yaw = 0, pitch = 0 } = {}) {
  const scene = geometry(mesh, bvh, nav);
  if (!start) nav ??= bake(scene);
  let feet;
  if (!start && nav.count) {
    const k = 3*(nav.landmarks[0] ?? 0);
    feet = nav.feet.slice(k, k+3);
  } else {
    const { center, max } = scene.bvh.bounds;
    feet = Float64Array.from(start ?? [center[0], max[1], center[2]]);
    const ground = start
      ? groundProbe(scene, feet[0], feet[1]+STEP, feet[2], STEP+2)
      : groundProbe(scene, feet[0], max[1], feet[2], Infinity);
    if (ground?.standable) feet[1] = ground.y;
  }
  const eye = () => [feet[0], feet[1]+EYE, feet[2]];
  function move(dx, dz) {
    const [x, y, z] = feet, bx = x+dx, bz = z+dz;
    if (bx === x && bz === z) return false;
    const by = walkSegment(scene, x, y, z, bx, bz, RADIUS);
    if (by === null) return false;
    feet.set([bx, by, bz]);
    return true;
  }
  return {
    feet, get yaw() { return yaw; }, get pitch() { return pitch; }, eye,
    look(dYaw, dPitch) { yaw += dYaw; pitch = clamp(pitch+dPitch, -1.45, 1.45); },
    step({ forward = 0, right = 0, run = false }, dt) {
      dt = clamp(dt, 0, 0.1);
      const steps = Math.max(1, Math.ceil(dt/0.012)), scale = (run ? 8 : 4.2)*dt/steps/Math.max(1, length(forward, 0, right));
      const sin = Math.sin(yaw), cos = Math.cos(yaw);
      const dx = (right*cos-forward*sin)*scale, dz = (-forward*cos-right*sin)*scale;
      let moved = false, blocked = false;
      if (dx || dz) {
        for (let k = 0; k < steps; k++) {
          if (move(dx, dz) || (dx && dz && (move(dx, 0) || move(0, dz)))) moved = true;
          else blocked = true;
        }
      }
      return { moved, blocked };
    },
    gaze() {
      const dir = new Float64Array(27), tri = new Int32Array(9), t = new Float64Array(9), weight = new Float32Array(9);
      const cos = Math.cos(pitch), g = [-Math.sin(yaw)*cos, Math.sin(pitch), -Math.cos(yaw)*cos];
      gazeFan(scene.bvh, eye(), g, REACH, (i, direction, hit, w) => {
        dir.set(direction, 3*i);
        tri[i] = hit?.tri ?? -1;
        t[i] = hit?.t ?? Infinity;
        weight[i] = w;
      });
      return { dir, tri, t, weight };
    },
  };
}
