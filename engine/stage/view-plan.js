// 北冥引擎 · 视角规划。按右手系、Y 向上、米为单位，从真实机位探测三角面，再安排借色顺序。
//   sampleShotViews(table, {samplesPerShot}?) → 按全片帧号取样、镜头内连续静止去重的视角数组。
//   probeViewsCpu(mesh, views, {bvh, cellSize, probeSize, buckets}?) → 每个视角的升序格号、清晰度与画面构成。
//   orderAutoregressiveViews(lists, views, chosen, {painted, minShare, idealShare, parallel}?)
//       → 补桥后的 chosen、order、waves、hero、parent、context、affinity、weak、swaps。
//   computeBudgetAdvice({marginal, coverage, medianRatio}) → 建议张数 views、moreViewsHelp、瓶颈 limit、tailViews。
//   planObjectViews(mesh, {bvh, cellSize, probeSize, imageSize, atlasSide, pages, viewCap, parallel, goal, focus, sheet}?)
//       → 物件围拍、特征近景与内腔补拍计划，含逐张格表、覆盖曲线、借色顺序、并行波及预算。
//   planAdaptiveScene(mesh, {bvh, nav, gaze, weights, seed, standGap, groundPass, roofPass, orbitPass, ...成像与预算选项}?)
//       → 从人眼粗扫并按密度缺口补拍的同形计划，points 保存可站点的眼高位置。
// 规划判断只用方向向量和半视场正切，不用三角函数、指数、对数、幂或复合求模函数。
// 取样按帧顺序调用镜头自己的 update，会推进其场景状态。视角丢弃滚转，因此画面四角的覆盖可能改变。
// 角度仅用于还原相机（取样时也把输入视场换成正切）：
//   aimCamera(cam, new THREE.Vector3(...v.position), v.yaw, v.pitch);
//   cam.fov = v.fov; cam.aspect = v.aspect; cam.near = v.near; cam.far = v.far; cam.updateProjectionMatrix();
import { clamp, mulberry } from '../core/math.js';
import { buildAdjacency, buildBvh, occluded, raycast } from '../form/bvh.js';
import { computeCurvature, computeOpenness, computeSurfaceWeights } from '../form/surface-weights.js';
import { bakeNavGraph, simulateWalkGaze } from './nav-graph.js';

const length3 = (x, y, z) => Math.sqrt(x*x + y*y + z*z);
const numberArray = a => Array.isArray(a) || (ArrayBuffer.isView(a) && typeof a.length === 'number');

function finite(value, name) {
  if (typeof value !== 'number') throw new TypeError(name + ' 必须是数值');
  if (!Number.isFinite(value)) throw new RangeError(name + ' 必须是有限数');
  return value;
}

function positive(value, name) {
  if (finite(value, name) <= 0) throw new RangeError(name + ' 必须大于零');
  return value;
}

function integer(value, name, min, max) {
  if (typeof value !== 'number') throw new TypeError(name + ' 必须是整数');
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new RangeError(name + ' 必须是 ' + min + ' 到 ' + max + ' 的整数');
  }
}

function vector(value, name, size) {
  if (!numberArray(value)) throw new TypeError(name + ' 必须是数值数组');
  if (value.length !== size) throw new RangeError(name + ' 长度必须为 ' + size);
  for (const x of value) finite(x, name);
}

function checkLens(aspect, near, far) {
  positive(aspect, 'aspect');
  if (typeof far !== 'number') throw new TypeError('far 必须是数值');
  if (finite(near, 'near') < 0 || !(near < far)) throw new RangeError('裁面必须满足 0 ≤ near < far');
}

function makeView(kind, position, direction, tanHalf, { aspect = 1, near = 0.05, far = 2000, ...extra } = {}) {
  const d = positive(length3(...direction), 'dir 长度');
  const dir = Float64Array.from(direction, x => x / d);
  return { id: 0, kind, position: new Float64Array(position), dir, tanHalf, aspect, near, far,
    yaw: Math.atan2(-dir[0], -dir[2]), pitch: Math.asin(clamp(dir[1], -1, 1)),
    fov: 2 * Math.atan(tanHalf) * 180 / Math.PI, ...extra };
}

function checkCamera(camera) {
  vector(camera?.matrixWorld?.elements, 'camera.matrixWorld.elements', 16);
  const { aspect, near, far, fov, zoom = 1 } = camera;
  checkLens(aspect, near, far);
  if (positive(fov, 'camera.fov') >= 180) throw new RangeError('camera.fov 必须小于 180 度');
  positive(zoom, 'camera.zoom');
}

function shotView(camera, id, frame) {
  checkCamera(camera);
  const { aspect, near, far, fov, zoom = 1 } = camera, e = camera.matrixWorld.elements;
  const tanHalf = Math.tan(fov / 2 * Math.PI / 180) / zoom;
  return makeView('shot', [e[12], e[13], e[14]], [-e[8], -e[9], -e[10]], positive(tanHalf, 'tanHalf'),
    { aspect, near, far, shot: { id, frame } });
}

function sameFraming(a, b) {
  return a.tanHalf === b.tanHalf && a.aspect === b.aspect && a.near === b.near && a.far === b.far &&
    a.position.every((x, i) => Object.is(x, b.position[i])) && a.dir.every((x, i) => Object.is(x, b.dir[i]));
}

export function sampleShotViews(table, { samplesPerShot = 3 } = {}) {
  if (!Array.isArray(table?.list) || typeof table.at !== 'function') {
    throw new TypeError('table 需要镜头数组 list 和选帧函数 at');
  }
  if (!table.list.length) throw new RangeError('table.list 至少需要一个镜头');
  if (typeof table.total !== 'number') throw new TypeError('table.total 必须是帧数');
  if (!Number.isSafeInteger(table.total) || table.total <= 0) throw new RangeError('table.total 必须是正安全整数，请给定 dur');
  integer(samplesPerShot, 'samplesPerShot', 1, 64);
  for (const entry of table.list) {
    if (typeof entry?.shot?.update !== 'function') throw new TypeError('镜头必须提供 shot.update 函数');
    checkCamera(entry.shot.camera);
    integer(entry.inFrame, 'inFrame', 0, Number.MAX_SAFE_INTEGER);
    integer(entry.outFrame, 'outFrame', 0, table.total);
  }
  const fps = positive(table.at(0, 0, 0)?.ctx?.fps, 'ctx.fps');
  const views = [], intervals = Math.max(1, samplesPerShot - 1);
  for (const { inFrame, outFrame } of table.list) {
    let lastFrame = -1, lastView;
    // 按开始秒建表时两个切点可能落在同一帧，前一镜没有可采的帧。
    if (outFrame <= inFrame) continue;
    // 先取商和余数，整段帧数乘以采样下标可能超出安全整数。
    const span = outFrame - 1 - inFrame, stride = Math.floor(span / intervals), remainder = span % intervals;
    for (let s = 0; s < samplesPerShot; s++) {
      const f = inFrame + s * stride + Math.floor(s * remainder / intervals);
      if (f === lastFrame) continue;
      lastFrame = f;
      const t = f / fps, { entry, ctx } = table.at(t, f, f);
      entry.shot.update(t, f, ctx);
      const camera = entry.shot.camera;
      if (camera?.updateWorldMatrix) camera.updateWorldMatrix(true,false);
      else camera?.updateMatrixWorld?.(true);
      const v = shotView(camera, entry.id, f);
      if (lastView && sameFraming(lastView, v)) continue;
      v.id = views.length;
      views.push(v);
      lastView = v;
    }
  }
  return views;
}

function surfaceCells({ verts, tris }, cellSize, probeFootprint) {
  if (probeFootprint === undefined && cellSize !== undefined) positive(cellSize, 'cellSize');
  const n = tris.length / 3, cellStart = new Uint32Array(n + 1), side = new Uint8Array(n);
  const area = new Float64Array(n), normal = new Float64Array(tris.length);
  let sum = 0;
  for (let t = 0; t < n; t++) {
    const at = 3*t, a = 3*tris[at], b = 3*tris[at+1], c = 3*tris[at+2];
    const bx = verts[b]-verts[a], by = verts[b+1]-verts[a+1], bz = verts[b+2]-verts[a+2];
    const cx = verts[c]-verts[a], cy = verts[c+1]-verts[a+1], cz = verts[c+2]-verts[a+2];
    const x = by*cz-bz*cy, y = bz*cx-bx*cz, z = bx*cy-by*cx, d = length3(x, y, z);
    area[t] = d / 2;
    sum += area[t];
    if (d > 0 && Number.isFinite(d)) {
      normal[at] = x/d; normal[at+1] = y/d; normal[at+2] = z/d;
    }
  }
  // 规划器按典型机位的探测像素留出细分余量；单独探测空网格沿用一米格。
  if (cellSize === undefined) cellSize = Math.max(0.02, Math.sqrt(sum / 65536), probeFootprint ?? (sum === 0 ? 1 : 0));
  if (probeFootprint !== undefined && !(Number.isFinite(cellSize) && cellSize > 0)) throw new RangeError('cellSize 须为有限正数');
  for (let t = 0; t < n; t++) {
    const k = clamp(Math.ceil(Math.sqrt(area[t]) / cellSize), 1, 64);
    side[t] = k;
    const end = cellStart[t] + 2*k*k;
    if (end > 0xffffffff) throw new RangeError('cellStart 超出无符号 32 位格号范围，请增大 cellSize');
    cellStart[t+1] = end;
  }
  return { cellSize, cellStart, side, area, normal, cellCount: cellStart[n] };
}

function hitCell(surface, t, u, v) {
  const k = surface.side[t], a = u*k, b = v*k;
  const i = Math.min(k-1, Math.floor(a)), j = Math.min(k-1-i, Math.floor(b));
  const upper = i+j < k-1 && (a-i) + (b-j) > 1 ? 1 : 0;
  return surface.cellStart[t] + 2*(i*k+j) + upper;
}

function decodeCell(mesh, surface, cell) {
  if (!Number.isInteger(cell) || cell < 0 || cell >= surface.cellCount) return null;
  let lo = 0, hi = surface.side.length;
  while (lo + 1 < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (surface.cellStart[mid] <= cell) lo = mid;
    else hi = mid;
  }
  const tri = lo, k = surface.side[tri], local = cell - surface.cellStart[tri];
  const upper = local & 1, p = local >> 1, i = Math.floor(p/k), j = p % k;
  if (i+j+upper >= k) return null;
  const offset = upper ? 2/3 : 1/3, u = (i+offset)/k, v = (j+offset)/k;
  const at = 3*tri, a = 3*mesh.tris[at], b = 3*mesh.tris[at+1], c = 3*mesh.tris[at+2];
  const center = new Float64Array(3), xyz = mesh.verts;
  for (let d = 0; d < 3; d++) center[d] = xyz[a+d] + u*(xyz[b+d]-xyz[a+d]) + v*(xyz[c+d]-xyz[a+d]);
  return { tri, i, j, upper, area: surface.area[tri]/(k*k), center, normal: surface.normal.slice(at, at+3) };
}

function checkPose(v) {
  vector(v?.position, 'position', 3);
  vector(v.dir, 'dir', 3);
  if (Math.abs(length3(...v.dir) - 1) >= 1e-6) throw new RangeError('dir 必须是单位向量');
}

function patchStats(width, height, faces, depth, sign, normal, triPart) {
  const n = faces.length, parent = new Uint32Array(n), counts = new Uint32Array(n);
  for (let i = 0; i < n; i++) parent[i] = i;
  function root(i) {
    while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; }
    return i;
  }
  function join(a, b) {
    const ta = faces[a], tb = faces[b];
    if (tb < 0 || (triPart && triPart[ta] !== triPart[tb])) return;
    if (!(Math.max(depth[a], depth[b]) / Math.min(depth[a], depth[b]) <= 1.3)) return;
    const i = 3*ta, j = 3*tb;
    const dot = normal[i]*normal[j] + normal[i+1]*normal[j+1] + normal[i+2]*normal[j+2];
    if (sign[a]*sign[b]*dot < 0.9) return;
    const ra = root(a), rb = root(b);
    parent[Math.max(ra, rb)] = Math.min(ra, rb);
  }
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y*width+x;
      if (faces[i] < 0) continue;
      if (x+1 < width) join(i, i+1);
      if (y+1 < height) join(i, i+width);
    }
  }
  for (let i = 0; i < n; i++) if (faces[i] >= 0) counts[root(i)]++;
  let patches = 0, largest = 0;
  for (const count of counts) {
    if (count >= 0.004*n) { patches++; largest = Math.max(largest, count); }
  }
  return { patches, largest: largest/n };
}

function probeView(mesh, bvh, surface, view, width, buckets, only) {
  checkPose(view);
  const { position, dir, tanHalf, aspect, near, far } = view;
  positive(tanHalf, 'tanHalf');
  checkLens(aspect, near, far);
  const height = Math.max(1, Math.round(width / aspect)), n = width*height;
  if (n > 0xffffffff) throw new RangeError('aspect 太小，像素数超出无符号 32 位范围');
  const result = { cells: new Uint32Array(0), clarity: new Float32Array(0), empty: 1, patches: 0, largest: 0 };
  const bucket = buckets ? new Uint16Array(n).fill(0xffff) : null;
  if (bucket) result.bucket = bucket;
  if (!surface.cellCount) return result;

  const horizontal = length3(dir[0], 0, dir[2]);
  const rx = horizontal < 1e-9 ? 1 : -dir[2]/horizontal, rz = horizontal < 1e-9 ? 0 : dir[0]/horizontal;
  const ux = -rz*dir[1], uy = rz*dir[0]-rx*dir[2], uz = rx*dir[1];
  const faces = new Int32Array(n).fill(-1), depth = new Float64Array(n), sign = new Int8Array(n);
  const normal = surface.normal, best = new Map(), ray = [0, 0, 0], clip = { tMin: near, tMax: far };
  let hits = 0;
  for (let py = 0; py < height; py++) {
    const y = (1 - 2*(py+0.5)/height)*tanHalf;
    for (let px = 0; px < width; px++) {
      const x = (2*(px+0.5)/width - 1)*tanHalf*aspect;
      const dx = dir[0]+x*rx+y*ux, dy = dir[1]+y*uy, dz = dir[2]+x*rz+y*uz;
      const d = length3(dx, dy, dz);
      ray[0] = dx/d; ray[1] = dy/d; ray[2] = dz/d;
      const axial = ray[0]*dir[0] + ray[1]*dir[1] + ray[2]*dir[2];
      if (!(axial > 0)) continue;
      clip.tMin = near/axial; clip.tMax = far/axial;
      const hit = raycast(bvh, position, ray, clip);
      if (!hit) continue;
      hits++;
      const pixel = py*width+px, t = hit.tri, at = 3*t;
      const dot = ray[0]*normal[at] + ray[1]*normal[at+1] + ray[2]*normal[at+2];
      faces[pixel] = t; depth[pixel] = hit.t; sign[pixel] = dot > 0 ? -1 : 1;
      const ny = normal[at+1]*sign[pixel];
      if (bucket) {
        const part = Math.min(mesh.triPart?.[t] ?? 0, 16383);
        bucket[pixel] = (part << 2) | (ny > 0.6 ? 0 : ny < -0.6 ? 2 : 1);
      }
      if (surface.area[t] === 0 || (only && !only(t, position[1] + ray[1]*hit.t, ny))) continue;
      const cell = hitCell(surface, t, hit.u, hit.v), q = Math.abs(dot) / (tanHalf*Math.max(hit.t, 0.5));
      if (q > (best.get(cell) ?? -1)) best.set(cell, q);
    }
  }
  if (!hits) return result;
  result.cells = Uint32Array.from(best.keys()).sort();
  result.clarity = Float32Array.from(result.cells, cell => best.get(cell));
  result.empty = (n-hits)/n;
  return Object.assign(result, patchStats(width, height, faces, depth, sign, normal, mesh.triPart));
}

function meshBvh(mesh, bvh) {
  if (bvh === undefined) return buildBvh(mesh);
  if (bvh.mesh !== mesh) throw new RangeError('bvh 不是由这张网格建成的');
  if (bvh.triOrder.length !== mesh.tris.length/3) throw new RangeError('bvh 面数必须与 mesh 一致');
  return bvh;
}

export function probeViewsCpu(mesh, views, { bvh, cellSize, probeSize = 48, buckets = false } = {}) {
  if (!Array.isArray(views)) throw new TypeError('views 必须是视角数组');
  integer(probeSize, 'probeSize', 1, 512);
  if (bvh !== undefined && !bvh?.triOrder) throw new TypeError('bvh 必须包含三角面次序 triOrder');
  const surface = surfaceCells(mesh, cellSize);
  bvh = meshBvh(mesh,bvh);
  return Array.from(views, view => probeView(mesh, bvh, surface, view, probeSize, buckets));
}

function sceneScale(views, chosen) {
  const low = [Infinity, Infinity, Infinity], high = [-Infinity, -Infinity, -Infinity];
  for (const id of chosen) {
    const p = views[id].position;
    for (let j = 0; j < 3; j++) { low[j] = Math.min(low[j], p[j]); high[j] = Math.max(high[j], p[j]); }
  }
  const diag = length3(high[0]-low[0], high[1]-low[1], high[2]-low[2]);
  return Number.isFinite(diag) && diag > 1 ? 1.4*diag : 20;
}

function viewAffinity(a, b, scale) {
  const s = Math.max(1, 0.35*scale), look = clamp(0.22*scale, 1.5, 8);
  const p = a.position, q = b.position, d = a.dir, e = b.dir;
  const x = length3(p[0]-q[0], p[1]-q[1], p[2]-q[2]) / s;
  const y = length3((p[0]+look*d[0])-(q[0]+look*e[0]), (p[1]+look*d[1])-(q[1]+look*e[1]),
    (p[2]+look*d[2])-(q[2]+look*e[2])) / (1.15*s);
  const pos = 1/(1+x+x*x/2), conv = 1/(1+y+y*y/2);
  const dirSim = 0.5 + 0.5*clamp(d[0]*e[0] + d[1]*e[1] + d[2]*e[2], -1, 1);
  return clamp(0.40*pos*(0.2+0.8*Math.max(dirSim, conv)) + 0.35*dirSim + 0.25*conv);
}

function colorBand(c, ideal) {
  if (c <= 1e-4) return 0;
  if (c <= ideal) { const t = c/ideal; return t*(2-t); }
  const o = (c-ideal)/(1-ideal);
  return Math.max(0.2, 1-0.75*o*o);
}

function fraction(cells, contains) {
  let count = 0;
  for (const cell of cells) if (contains(cell)) count++;
  return cells.length ? count/cells.length : 0;
}

function selectHero(lists, chosen, hits) {
  let maxSize = 1, hero = -1, high = -1;
  for (const id of chosen) maxSize = Math.max(maxSize, lists[id].cells.length);
  for (const [i, id] of chosen.entries()) {
    const cells = lists[id].cells, share = fraction(cells, cell => hits.get(cell) >= 2);
    const score = cells.length/maxSize * (0.60 + 0.35*share + 0.05*(1-i/chosen.length));
    if (score > high) { high = score; hero = id; }
  }
  return hero;
}

function addHits(hits, cells, delta) {
  for (const cell of cells) hits.set(cell, (hits.get(cell) ?? 0) + delta);
}

function bridgeViews(lists, views, chosen, hero, hits, painted, minShare, scale) {
  const count = cell => (hits.get(cell) ?? 0) + (painted?.[cell] === 1 ? 1 : 0);
  const selected = new Set(chosen);
  let swaps = 0;
  while (swaps < Math.min(4, chosen.length)) {
    let slot = -1, lowest = minShare;
    for (const [i, id] of chosen.entries()) {
      const cells = lists[id].cells;
      if (id === hero || !cells.length) continue;
      const share = fraction(cells, cell => count(cell) >= 2);
      if (share < lowest) { slot = i; lowest = share; }
    }
    if (slot < 0) break;
    const old = chosen[slot], oldCells = lists[old].cells;
    addHits(hits, oldCells, -1);
    const unique = new Set();
    for (const cell of oldCells) if (!count(cell)) unique.add(cell);
    let best = -1, high = -1;
    for (let id = 0; id < lists.length; id++) {
      const cells = lists[id].cells;
      if (selected.has(id) || cells.length < 16) continue;
      let overlap = 0, retained = 0;
      for (const cell of cells) {
        if (count(cell)) overlap++;
        else if (unique.has(cell)) retained++;
      }
      const ov = overlap/cells.length;
      if (ov < Math.max(minShare, lowest+0.08)) continue;
      const otherNew = cells.length-overlap-retained;
      const keep = unique.size ? (retained+0.65*otherNew)/unique.size : 1;
      if (keep < 0.78) continue;
      let nearest = 0;
      for (const other of chosen) if (other !== old) nearest = Math.max(nearest, viewAffinity(views[id], views[other], scale));
      const score = keep*(0.45 + 0.35*colorBand(ov, 0.32) + 0.20*nearest);
      if (score > high) { high = score; best = id; }
    }
    if (best < 0) { addHits(hits, oldCells, 1); break; }
    chosen[slot] = best;
    selected.delete(old);
    selected.add(best);
    addHits(hits, lists[best].cells, 1);
    swaps++;
  }
  return swaps;
}

function rankViews(lists, views, chosen, hero, painted, minShare, idealShare, scale) {
  const n = chosen.length, order = new Uint32Array(n), parent = new Int32Array(n).fill(-1);
  const context = new Float64Array(n), affinity = new Float64Array(n), weak = [];
  if (!n) return { order, parent, context, affinity, weak: new Uint32Array(0) };
  order[0] = hero; affinity[0] = 1;
  const done = new Set(lists[hero].cells), seen = cell => done.has(cell) || painted?.[cell] === 1;
  const placed = new Set([hero]), nearest = new Float64Array(n).fill(-1), second = new Float64Array(n);
  const closestId = new Int32Array(n);
  for (let step = 1; step < n; step++) {
    const prev = order[step-1];
    let slot = -1, high = -Infinity, anchored = false, bestShare = 0;
    for (const [i, id] of chosen.entries()) {
      if (placed.has(id)) continue;
      // 只加入上一张的新相近度，平手保留先画的父视角。
      const a = viewAffinity(views[id], views[prev], scale);
      if (a > nearest[i]) { second[i] = nearest[i]; nearest[i] = a; closestId[i] = prev; }
      else if (a > second[i]) second[i] = a;
      const ctx = fraction(lists[id].cells, seen), eligible = ctx >= 0.5*minShare;
      if (anchored && !eligible) continue;
      const continuity = step === 1 ? nearest[i] : 0.65*nearest[i] + 0.35*second[i];
      const score = 0.48*colorBand(ctx, idealShare) + 0.32*continuity + 0.14*(1-ctx) + 0.06*(1-i/n);
      if ((eligible && !anchored) || score > high) {
        slot = i; high = score; bestShare = ctx; anchored = eligible;
      }
    }
    const id = chosen[slot];
    order[step] = id; context[step] = bestShare; affinity[step] = nearest[slot]; parent[step] = closestId[slot];
    if (!anchored) weak.push(id);
    placed.add(id);
    for (const cell of lists[id].cells) done.add(cell);
  }
  return { order, parent, context, affinity, weak: Uint32Array.from(weak) };
}

function parallelWaves(lists, { order, parent, affinity }, painted, minShare, parallel) {
  const waves = [], done = new Set(), seen = cell => done.has(cell) || painted?.[cell] === 1;
  const completed = new Set([-1]), prepainted = new Set();
  const hasPaint = painted?.includes(1);
  if (hasPaint) for (const id of order) {
    const cells = lists[id].cells;
    if (cells.length && cells.every(c => painted[c] === 1)) prepainted.add(id);
  }
  let pending = Array.from(order.keys());
  if (pending.length && !hasPaint) {
    waves.push([pending.shift()]);
    completed.add(order[0]);
    for (const cell of lists[order[0]].cells) done.add(cell);
  }
  while (pending.length) {
    const wave = [], reserved = new Set();
    for (const threshold of [minShare, 0.35*minShare, 0]) {
      for (const i of pending) {
        if (!completed.has(parent[i]) && !prepainted.has(parent[i])) continue;
        const cells = lists[order[i]].cells;
        if (fraction(cells, seen) < threshold || fraction(cells, cell => reserved.has(cell)) > 0.02) continue;
        wave.push(i);
        for (const cell of cells) reserved.add(cell);
        if (wave.length === parallel) break;
      }
      if (wave.length) break;
    }
    // 门槛为零且本波尚无视角时，待画列表的第一张必然可加入。
    waves.push(wave);
    // 本波借用开工前就已画满的颜色时，无须依赖同波或后波中的那个候选。
    for (const i of wave) if (!completed.has(parent[i])) { parent[i] = -1; affinity[i] = 1; }
    for (const i of wave) {
      completed.add(order[i]);
      for (const cell of lists[order[i]].cells) done.add(cell);
    }
    const scheduled = new Set(wave);
    pending = pending.filter(i => !scheduled.has(i));
  }
  return waves;
}

function ratio(value, name) {
  if (finite(value, name) < 0 || value > 1) throw new RangeError(name + ' 必须在 0 到 1 之间');
}

export function orderAutoregressiveViews(lists, views, chosen, { painted, minShare = 0.15, idealShare = 0.35, parallel = 1 } = {}) {
  if (!Array.isArray(lists) || !Array.isArray(views)) throw new TypeError('lists 与 views 必须是数组');
  if (lists.length !== views.length) throw new RangeError('lists 与 views 长度必须相等');
  if (!numberArray(chosen)) throw new TypeError('chosen 必须是下标数组');
  if (painted !== undefined && !(painted instanceof Uint8Array)) throw new TypeError('painted 必须是 Uint8Array');
  ratio(minShare, 'minShare'); ratio(idealShare, 'idealShare');
  integer(parallel, 'parallel', 1, Number.MAX_SAFE_INTEGER);
  const selected = new Set();
  for (const id of chosen) {
    if (!Number.isInteger(id) || id < 0 || id >= lists.length || selected.has(id)) {
      throw new RangeError('chosen 下标必须是范围内且不重复的整数');
    }
    selected.add(id);
  }
  for (let i = 0; i < lists.length; i++) {
    checkPose(views[i]);
    if (!numberArray(lists[i]?.cells)) throw new TypeError('lists 每项的 cells 必须是格号数组');
  }
  const ids = Uint32Array.from(chosen), scale = sceneScale(views, ids), hits = new Map();
  for (const id of ids) addHits(hits, lists[id].cells, 1);
  const hero = selectHero(lists, ids, hits);
  const swaps = bridgeViews(lists, views, ids, hero, hits, painted, minShare, scale);
  const ranked = rankViews(lists, views, ids, hero, painted, minShare, idealShare, scale);
  const waves = parallelWaves(lists, ranked, painted, minShare, parallel);
  return { chosen: ids, ...ranked, waves, hero, swaps };
}

export function computeBudgetAdvice({ marginal, coverage, medianRatio }) {
  if (!Array.isArray(marginal)) throw new TypeError('marginal 必须是增量数组');
  ratio(coverage, 'coverage');
  if (finite(medianRatio, 'medianRatio') < 0) throw new RangeError('medianRatio 必须非负');
  let views = marginal.length, tailViews = 0;
  for (const [i, m] of marginal.entries()) {
    if (finite(m, 'marginal 增量') < 0) throw new RangeError('marginal 增量必须非负');
    if (m < 0.008) views = Math.min(views, Math.max(1, i));
    if (m < 0.015) tailViews++;
  }
  return { views, moreViewsHelp: marginal.at(-1) >= 0.01 && coverage < 0.9,
    limit: medianRatio >= 1 ? 'layout' : medianRatio < 0.65 ? 'views' : 'balanced', tailViews };
}

const dot3 = (a, b) => a[0]*b[0] + a[1]*b[1] + a[2]*b[2];
const sub3 = (a, b) => [a[0]-b[0], a[1]-b[1], a[2]-b[2]];
const cross3 = (a, b) => [a[1]*b[2]-a[2]*b[1], a[2]*b[0]-a[0]*b[2], a[0]*b[1]-a[1]*b[0]];
const unit = v => { const d = length3(...v); return v.map(x => x/d); };
const along = (p, d, s) => [p[0]+s*d[0], p[1]+s*d[1], p[2]+s*d[2]];
const utility = r => 2.5*r/(1+1.5*r);

function countOption(v, name, min, max = Number.MAX_SAFE_INTEGER) {
  if (!Number.isSafeInteger(v) || v < min || v > max) throw new RangeError(name + ' 必须是 ' + min + ' 到 ' + max + ' 的整数');
}

function planning(mesh, { bvh, probeSize = 48, imageSize = 1024, atlasSide = 4096, pages = 1,
  viewCap = 36, parallel = 1, goal }, defaultGoal) {
  if (goal === undefined) goal = defaultGoal;
  if (!(Number.isFinite(goal) && goal > 0 && goal <= 1)) throw new RangeError('goal 必须大于零且不超过一');
  countOption(viewCap, 'viewCap', 1, 256);
  countOption(parallel, 'parallel', 1);
  countOption(probeSize, 'probeSize', 1, 512);
  for (const [name, v] of [['imageSize', imageSize], ['atlasSide', atlasSide], ['pages', pages]]) countOption(v, name, 1);
  if (bvh !== undefined && !bvh?.triOrder) throw new RangeError('bvh 面数必须与 mesh 一致');
  bvh = meshBvh(mesh,bvh);
  return { mesh, bvh, bounds: bvh.bounds, probeSize, imageSize, atlasSide, pages, viewCap, parallel, goal, probed: [] };
}

function setTargets(plan, weight, density) {
  const { area, side, cellStart, cellCount } = plan.surface;
  const cellTri = new Uint32Array(cellCount), cellArea = new Float64Array(area.length);
  let sum = 0;
  for (let t = 0; t < area.length; t++) {
    const dens = density ? density[t] : 1;
    sum += area[t]*dens*dens;
    cellArea[t] = area[t]/(side[t]*side[t]);
    cellTri.fill(t, cellStart[t], cellStart[t+1]);
  }
  const base = sum ? plan.atlasSide*Math.sqrt(0.7*plan.pages/sum) : 1;
  const rho = Float64Array.from(area, (_, t) => base*(density ? density[t] : 1));
  Object.assign(plan, { weight, cellTri, cellArea, rho });
}

function probeBatch(plan, views, only, scale = 1) {
  const group = views.map(view => ({ view, scale,
    list: probeView(plan.mesh, plan.bvh, plan.surface, view, plan.probeSize, false, only) }));
  for (const item of group) plan.probed.push(item);
  return group;
}

function cellMask(plan, group) {
  const mask = new Uint8Array(plan.surface.cellCount);
  for (const { list } of group) for (const c of list.cells) mask[c] = 1;
  return mask;
}

function reachableShares(plan, group, skip) {
  const n = plan.surface.cellCount, reachable = new Uint8Array(n), share = new Float64Array(n);
  for (const { list: { cells, clarity } } of group) {
    for (let i = 0; i < cells.length; i++) if (clarity[i] > 0 && !skip?.[cells[i]]) reachable[cells[i]] = 1;
  }
  let sum = 0;
  for (let c = 0; c < n; c++) if (reachable[c]) {
    const t = plan.cellTri[c];
    share[c] = plan.cellArea[t]*plan.weight[t];
    sum += share[c];
  }
  if (sum) for (let c = 0; c < n; c++) share[c] /= sum;
  return { reachable, share };
}

function paintability(dir, { empty, patches, largest }, ctx) {
  const s = Math.abs(dir[1]);
  let score = s <= 0.3420201433 ? 1 : Math.max(0.1, 1-0.9*(s-0.3420201433)/0.4771319010);
  if (largest > 0.5 && ctx < 0.3) score *= 0.3;
  if (patches < 2) score *= 0.3;
  if (empty > 0.6) score *= 0.6;
  return clamp(score);
}

function pixelRatio(plan, item, i) {
  return item.scale*item.list.clarity[i]*plan.imageSize/2 / plan.rho[plan.cellTri[item.list.cells[i]]];
}

function priorResolution(plan, group) {
  const have = new Float32Array(plan.surface.cellCount);
  for (const item of group) {
    const cells = item.list.cells;
    for (let i = 0; i < cells.length; i++) have[cells[i]] = Math.max(have[cells[i]], Math.min(1, pixelRatio(plan, item, i)));
  }
  return have;
}

function select(plan, group, { viewCap, goal, skip, have = new Float32Array(plan.surface.cellCount), paint = false, minMarginal = 0.003 }) {
  const { share } = reachableShares(plan, group, skip);
  const earned = new Float64Array(have.length), chosen = [], marginal = [], used = new Uint8Array(group.length);
  let coverage = 0;
  for (let c = 0; c < have.length; c++) { earned[c] = share[c]*utility(have[c]); coverage += earned[c]; }
  // 各候选的格分辨率和可获得的效用不随选择次序改变。
  const offers = group.map((item) => {
    const cells = item.list.cells, r = new Float64Array(cells.length), value = new Float64Array(cells.length);
    for (let i = 0; i < cells.length; i++) {
      r[i] = Math.min(1, pixelRatio(plan, item, i));
      value[i] = share[cells[i]]*utility(r[i]);
    }
    return { r, value };
  });
  while (chosen.length < viewCap && coverage < goal) {
    let best = -1, high = -1, bestGain = 0;
    for (let k = 0; k < group.length; k++) {
      const { view, list } = group[k], { cells } = list;
      if (used[k] || !cells.length) continue;
      const { r, value } = offers[k];
      let g = 0, seen = 0;
      for (let i = 0; i < cells.length; i++) {
        const c = cells[i];
        if (have[c] > 0.05) seen++;
        if (r[i] > have[c]) g += value[i]-earned[c];
      }
      if (g < minMarginal) continue;
      const score = g*(paint ? paintability(view.dir, list, seen/cells.length) : 1);
      if (score > high) { best = k; high = score; bestGain = g; }
    }
    if (best < 0) break;
    const { cells } = group[best].list, { r, value } = offers[best];
    for (let i = 0; i < cells.length; i++) {
      const c = cells[i];
      if (skip?.[c] || r[i] <= have[c]) continue;
      have[c] = r[i]; earned[c] = value[i];
    }
    coverage += bestGain;
    chosen.push(best); marginal.push(bestGain); used[best] = 1;
  }
  return { chosen, marginal, coverage: clamp(coverage), have };
}

function sortMain(plan, pool, selection, prior) {
  return orderAutoregressiveViews(pool.map(item => item.list), pool.map(item => item.view), selection.chosen,
    { painted: cellMask(plan, prior), parallel: plan.parallel });
}

function finishPlan(plan, mode, main, sel, rank, before, after, points, rounds) {
  const first = before.length, ordered = [...before, ...Array.from(rank.order, k => main[k]), ...after];
  const views = ordered.map(({ view }, id) => ({ ...view, id })), cells = ordered.map(item => item.list);
  const waves = mode === 'object' && first ? [before.map((_, i) => i)] : before.map((_, i) => [i]);
  for (const wave of rank.waves) waves.push(wave.map(i => first+i));
  for (let i = first+rank.order.length; i < views.length; i++) waves.push([i]);
  const index = new Int32Array(main.length).fill(-1);
  rank.order.forEach((k, i) => { index[k] = first+i; });
  const chain = { hero: rank.hero < 0 ? -1 : index[rank.hero], parent: rank.parent.map(k => k < 0 ? -1 : index[k]),
    context: rank.context, affinity: rank.affinity, weak: rank.weak.map(k => index[k]), swaps: rank.swaps };

  const { reachable, share } = reachableShares(plan, plan.probed), best = new Float64Array(reachable.length);
  const predicted = new Float64Array(views.length);
  let total = 0;
  for (const [k,item] of ordered.entries()) {
    for (let i = 0; i < item.list.cells.length; i++) {
      const c = item.list.cells[i], r = pixelRatio(plan, item, i);
      if (r <= best[c]) continue;
      total += share[c]*(utility(Math.min(1,r))-utility(Math.min(1,best[c])));
      best[c] = r;
    }
    predicted[k] = clamp(total);
  }
  const ids = [];
  let area = 0, medianRatio = 0;
  for (let c = 0; c < reachable.length; c++) if (reachable[c]) { ids.push(c); area += plan.cellArea[plan.cellTri[c]]; }
  ids.sort((a, b) => best[a]-best[b] || a-b);
  let accumulated = 0;
  for (const c of ids) {
    accumulated += plan.cellArea[plan.cellTri[c]];
    if (accumulated >= area/2) { medianRatio = best[c]; break; }
  }
  return { mode, views, waves, cells, predicted, coverage: predicted.at(-1) ?? 0,
    cellSize: plan.surface.cellSize, cellCount: plan.surface.cellCount, candidates: plan.probed.length, rounds,
    chain, budget: computeBudgetAdvice({ marginal: sel.marginal, coverage: sel.coverage, medianRatio }),
    points: Float64Array.from(points.flat()) };
}

function triPoint(mesh, t, u, v) {
  const { verts, tris } = mesh, a = 3*tris[3*t], b = 3*tris[3*t+1], c = 3*tris[3*t+2];
  return [0,1,2].map(d => verts[a+d] + u*(verts[b+d]-verts[a+d]) + v*(verts[c+d]-verts[a+d]));
}

function spatialKey(bounds, gap) {
  // 混合进制按格坐标、法线分量的字典序编码。大场景用整数运算保留低位的朝向键。
  const ny = BigInt(Math.floor(bounds.size[1]/gap))+1n, nz = BigInt(Math.floor(bounds.size[2]/gap))+1n;
  return (p, n) => {
    const xyz = p.map((x, d) => Math.floor((x-bounds.min[d])/gap));
    const face = (Math.round(n[0])+1)*9 + (Math.round(n[1])+1)*3 + Math.round(n[2])+1;
    return ((BigInt(xyz[0])*ny+BigInt(xyz[1]))*nz+BigInt(xyz[2]))*27n+BigInt(face);
  };
}

function binFor(bins, key) {
  let bin = bins.get(key);
  if (!bin) {
    bin = { key, sum: [0,0,0], normal: [0,0,0], mass: 0, density: 0, score: 0,
      low: [Infinity,Infinity,Infinity], high: [-Infinity,-Infinity,-Infinity] };
    bins.set(key, bin);
  }
  return bin;
}

function grow(bin, point) {
  for (let d = 0; d < 3; d++) {
    bin.low[d] = Math.min(bin.low[d], point[d]);
    bin.high[d] = Math.max(bin.high[d], point[d]);
  }
}

function boundFace(bin, mesh, t) {
  for (let j = 0; j < 3; j++) {
    const at = 3*mesh.tris[3*t+j];
    grow(bin, mesh.verts.subarray(at, at+3));
  }
}

function accumulate(bin, p, n, mass, area, score) {
  for (let d = 0; d < 3; d++) { bin.sum[d] += mass*p[d]; bin.normal[d] += area*n[d]; }
  bin.mass += mass; bin.score += score;
}

const halfDiagonal = bin => length3(...sub3(bin.high, bin.low))/2;
const binCenter = bin => bin.sum.map(x => x/bin.mass);
function topBins(bins, limit) {
  return [...bins.values()].sort((a,b) => b.score-a.score || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)).slice(0,limit);
}

function* spiralAngles(count) {
  const cg = -0.73736887807831974, sg = 0.67549029426152385;
  let cs = 1, sn = 0;
  for (let i = 0; i < count; i++) {
    yield [cs,sn];
    const x = cs*cg-sn*sg, z = sn*cg+cs*sg, len = length3(x,0,z);
    cs = x/len; sn = z/len;
  }
}

const opposite = v => [-v[0], -v[1], -v[2]];
function shellRadius(plan, d, radius) {
  const origin = along(plan.bounds.center, d, 4*radius);
  const hit = raycast(plan.bvh, origin, opposite(d), { tMax: 4*radius });
  return hit ? 4*radius-hit.t : radius;
}

function outerViews(plan, radius, count, ring) {
  const views = [], center = plan.bounds.center;
  let i = 0;
  for (const [cs,sn] of spiralAngles(count)) {
    const y = (1-2*(i++ + 0.5)/count)*0.985;
    if (ring && Math.abs(y) > 0.65) continue;
    const r = Math.sqrt(1-y*y), d = unit([r*cs,y,r*sn]);
    const dist = Math.max((ring ? 1.75 : 2.35)*radius, shellRadius(plan,d,radius)+Math.max(0.15,0.45*radius));
    const tanHalf = ring ? clamp(0.95*radius/dist,0.3838640350,0.7265425280) : clamp(1.18*radius/dist,0.3443276133,0.6745085168);
    const pos = along(center,d,dist);
    views.push(makeView(ring ? 'ring' : 'shell', pos, sub3(center,pos), tanHalf));
  }
  return views;
}

function featureTargets(plan, radius, named, curvature, openness) {
  const { mesh, surface, bounds } = plan, groups = new Map(), bins = new Map();
  const comp = named.some(Boolean) ? buildAdjacency(mesh).triComp : null;
  const key = spatialKey(bounds, Math.max(0.08,0.35*radius));
  for (let t = 0; t < surface.side.length; t++) {
    if (named[mesh.triPart?.[t]]) {
      const bin = binFor(groups, comp[t]);
      bin.firstTri ??= t;
      bin.score += surface.area[t]; boundFace(bin, mesh, t);
    }
    const sigma = curvature[t]*(0.35+0.65*openness[t]), area = surface.area[t];
    if (sigma < 0.28 || area < 1e-9) continue;
    const p = triPoint(mesh,t,1/3,1/3), n = surface.normal.subarray(3*t,3*t+3);
    const bin = binFor(bins, key(p,n));
    accumulate(bin,p,n,1,area,sigma*Math.sqrt(area+1e-6)); boundFace(bin,mesh,t);
  }
  const targets = [...groups.values()].sort((a,b) => a.firstTri-b.firstTri).map(bin => {
    const p = bin.low.map((v,i) => v/2+bin.high[i]/2), outward = sub3(p,bounds.center);
    return { p, n: unit(dot3(outward,outward) <= 1e-6 ? [0,0.3,1] : outward),
      size: Math.max(0.06*radius,halfDiagonal(bin)), priority: 100+bin.score, whole: true };
  });
  for (const bin of topBins(bins,20)) {
    if (dot3(bin.normal,bin.normal) < 1e-10) continue;
    targets.push({ p: binCenter(bin), n: unit(bin.normal), size: Math.max(0.08*radius,halfDiagonal(bin)), priority: bin.score });
  }
  return targets.sort((a,b) => b.priority-a.priority);
}

function localBasis(n) {
  const tangent = unit(cross3(Math.abs(n[1]) < 0.95 ? [0,1,0] : [1,0,0], n));
  return [tangent, cross3(n,tangent), n];
}

function localDir([t,b,n], x, y, z, tilt) {
  const e = unit([0,1,2].map(i => x*t[i]+y*b[i]+z*n[i]));
  if (Math.abs(e[1]) <= 0.985) return e;
  e[0] += tilt;
  return unit(e);
}

function freshPosition(seen, pos, p, gap) {
  const key = [...pos,...p].map(x => Math.round(x/gap)).join(',');
  if (seen.has(key)) return false;
  seen.add(key);
  return true;
}

function featureViews(plan, radius, target, seen) {
  const { p, n, size, whole } = target, basis = localBasis(n), views = [];
  const dist = Math.max(0.2, Math.min(2.1*radius,Math.max(0.85*radius,2.3*size)));
  for (const [x,y,z] of [[0,0,1],[0.55,0,0.835],[-0.55,0,0.835],[0,0.55,0.835],[0,-0.55,0.835]]) {
    const e = localDir(basis,x,y,z,0.18), pos = along(p,e,dist);
    const hit = raycast(plan.bvh,pos,opposite(e),{ tMax: dist });
    if (hit && hit.t < dist-(whole ? size : 0)-0.04*radius) continue;
    const outward = sub3(pos,plan.bounds.center);
    if (dot3(outward,outward) && raycast(plan.bvh,pos,unit(outward),{ tMax: 3*radius })?.backface) continue;
    if (!freshPosition(seen,pos,p,Math.max(0.05,0.18*radius))) continue;
    views.push(makeView('feature',pos,sub3(p,pos),clamp(1.9*size/dist,0.3838640350,0.6745085168)));
    if (views.length === (whole ? 3 : 2)) break;
  }
  return views;
}

function gapTargets(plan, have, skip, gap, count, objectRadius) {
  const bins = new Map(), key = spatialKey(plan.bounds,gap), { mesh, surface, weight, cellTri } = plan;
  for (let c = 0; c < surface.cellCount; c++) {
    if (skip?.[c]) continue;
    const rem = 1-utility(have[c]), delta = weight[cellTri[c]]*rem;
    if (objectRadius ? have[c] >= 0.2 : rem < 0.12 || delta < 0.15) continue;
    const cell = decodeCell(mesh,surface,c);
    if (!cell || !cell.area) continue;
    const { center, normal, area, tri } = cell, bin = binFor(bins,key(center,normal));
    accumulate(bin,center,normal,area,area,objectRadius ? area : delta*area);
    grow(bin,center); bin.density += plan.rho[tri]*area;
  }
  const targets = [];
  for (const bin of topBins(bins,count)) {
    const lenSq = dot3(bin.normal,bin.normal);
    if (objectRadius ? lenSq <= 1e-8 : lenSq < 1e-10) continue;
    targets.push({ p: binCenter(bin), n: unit(bin.normal), density: bin.density/bin.mass,
      size: objectRadius ? Math.max(0.06*objectRadius,0.8*gap) : Math.max(0.75,halfDiagonal(bin)) });
  }
  return targets;
}

function escapeViews(plan, radius, { p,n,size }, seen) {
  const basis = localBasis(n), start = along(p,n,Math.max(0.005,0.015*radius));
  const exits = [], range = { tMax: Math.max(0.5,2.2*radius) };
  function tryExit(x,y,z) {
    const e = localDir(basis,x,y,z,0.14);
    if (!occluded(plan.bvh,start,e,range)) exits.push({ e,z });
  }
  tryExit(0,0,1);
  let i = 1;
  for (const [cs,sn] of spiralAngles(25)) {
    const z = 0.94-0.8*(i++-0.5)/25, r = Math.sqrt(1-z*z);
    tryExit(r*cs,r*sn,z);
  }
  for (const exit of exits) {
    let neighbors = 0;
    for (const other of exits) if (exit !== other && dot3(exit.e,other.e) > 0.78) neighbors++;
    exit.score = (0.35+0.65*exit.z)*(1+0.25*neighbors);
  }
  const picked = [], views = [];
  for (const { e } of exits.sort((a,b) => b.score-a.score)) {
    if (picked.some(d => dot3(d,e) > 0.82)) continue;
    picked.push(e);
    if (picked.length === 2) break;
  }
  for (const e of picked) {
    const outer = Math.max(0.2*radius,shellRadius(plan,e,radius));
    const dist = Math.max(0.35*radius,Math.min(2.25*radius,Math.max(outer-dot3(sub3(p,plan.bounds.center),e)+0.45*radius,2.1*size)));
    const pos = along(p,e,dist), ray = sub3(start,pos), len = length3(...ray);
    const hit = len && raycast(plan.bvh,pos,unit(ray),{ tMax: len });
    if (hit && hit.t < len-Math.max(0.02,0.04*radius)) continue;
    if (!freshPosition(seen,pos,p,Math.max(0.05,0.16*radius))) continue;
    views.push(makeView('escape',pos,sub3(p,pos),clamp(1.85*Math.max(size,0.22*radius)/dist,0.3639702343,0.6494075932)));
  }
  return views;
}

function sheetViews(plan, radius) {
  const a = 0.5455036074, b = 0.3090169944, c = 0.7790598896;
  return [[a,b,c],[c,b,-a],[-a,b,-c],[-c,b,a]].map(raw => {
    const d = unit(raw), dist = Math.max(0.3,2.55*radius,shellRadius(plan,d,radius)+Math.max(0.2,0.55*radius));
    const pos = along(plan.bounds.center,d,dist);
    return makeView('sheet',pos,sub3(plan.bounds.center,pos),clamp(1.14*radius/dist,0.3249196962,0.5543090515));
  });
}

export function planObjectViews(mesh, opts = {}) {
  const plan = planning(mesh,opts,0.995), { focus = [], sheet = false } = opts;
  if (!Array.isArray(focus) || [...focus].some(s => typeof s !== 'string')) throw new TypeError('focus 必须是字符串数组');
  const terms = focus.map(s => s.trim().toLowerCase()).filter(Boolean);
  const named = mesh.triPart && mesh.partNames ? mesh.partNames.map(name => terms.some(s => name.toLowerCase().includes(s))) : [];
  const radius = Math.max(0.1,length3(...plan.bounds.size)/2);
  plan.surface = surfaceCells(mesh,opts.cellSize,(4/plan.probeSize)*radius);
  const open = computeOpenness(mesh,{ bvh: plan.bvh, radius: Math.max(0.25,0.8*radius) });
  const curve = computeCurvature(mesh,{ scale: 1.5/clamp(radius,0.25,2) }).value;
  const weight = Float64Array.from(open,(o,t) => (0.45+0.55*o)*(1+0.55*curve[t])*(named[mesh.triPart?.[t]] ? 2 : 1));
  setTargets(plan,weight);
  const seen = new Set(), seenEscape = new Set(), { goal, viewCap } = plan;
  let main = [], first = [];
  if (plan.surface.area.some(a => a > 0)) {
    const views = [...outerViews(plan,radius,42,false),...outerViews(plan,radius,16,true)];
    for (const target of featureTargets(plan,radius,named,curve,open)) views.push(...featureViews(plan,radius,target,seen));
    main = probeBatch(plan,views);
    const draft = select(plan,main,{ viewCap: Math.max(6,Math.ceil(0.7*viewCap)), goal });
    const extra = [];
    for (const target of gapTargets(plan,draft.have,null,Math.max(0.06,0.25*radius),20,radius)) {
      extra.push(...featureViews(plan,radius,target,seen),...escapeViews(plan,radius,target,seenEscape));
    }
    main.push(...probeBatch(plan,extra));
    if (sheet && viewCap >= 4) first = probeBatch(plan,sheetViews(plan,radius),undefined,0.5);
  }
  const sel = select(plan,main,{ viewCap: viewCap-first.length, goal, have: priorResolution(plan,first) });
  const rank = sortMain(plan,main,sel,first);
  return finishPlan(plan,'object',main,sel,rank,first,[],[],1);
}

// 站点按水平圆盘和高度差去重，屋顶点按球去重；两种邻域都只与相邻的整数格相交。
function spacedPoints(gap, floorGap) {
  const buckets = new Map(), vertical = floorGap ?? gap, squared = gap*gap;
  return (x,y,z) => {
    const ix = Math.floor(x/gap), iy = Math.floor(y/vertical), iz = Math.floor(z/gap);
    for (let dx = -1; dx <= 1; dx++) {
      const column = buckets.get(ix+dx);
      if (!column) continue;
      for (let dz = -1; dz <= 1; dz++) {
        const levels = column.get(iz+dz);
        if (!levels) continue;
        for (let dy = -1; dy <= 1; dy++) {
          const points = levels.get(iy+dy);
          if (!points) continue;
          for (const p of points) {
            const a = p[0]-x, b = p[1]-y, c = p[2]-z;
            if (floorGap === undefined ? a*a+b*b+c*c < squared : a*a+c*c < squared && Math.abs(b) < floorGap) return false;
          }
        }
      }
    }
    if (!buckets.has(ix)) buckets.set(ix,new Map());
    const column = buckets.get(ix);
    if (!column.has(iz)) column.set(iz,new Map());
    const levels = column.get(iz);
    if (!levels.has(iy)) levels.set(iy,[]);
    levels.get(iy).push([x,y,z]);
    return true;
  };
}

function standingPoints(nav, gap) {
  const points = [], floors = [];
  const accept = spacedPoints(gap,2);
  for (let i = 0; i < nav.count; i++) {
    const x = nav.feet[3*i], y = nav.feet[3*i+1], z = nav.feet[3*i+2];
    if (!accept(x,y,z)) continue;
    points.push([x,y+1.65,z]); floors.push(y);
  }
  return { points, floors };
}

function groundBatch(plan, points, floors) {
  const views = [], levels = new Set(floors.map(y => Math.round(y*4)));
  for (const [i,[x,,z]] of points.entries()) {
    const y = floors[i], hit = raycast(plan.bvh,[x,y+0.1,z],[0,1,0]);
    const h = Math.min(3.5,hit ? hit.t-0.2 : Infinity);
    if (h >= 2) views.push(makeView('ground',[x,y+h,z],[0,-0.9993908270,-0.03489949670],1,{ baseY: y }));
  }
  return probeBatch(plan,views,(_t,y,ny) => {
    if (ny <= 0.7) return false;
    // 每米四档，0.4 米以内的档位离最近整数档至多两档。
    const nearest = Math.round(4*y);
    for (let offset = -2; offset <= 2; offset++) {
      const level = nearest+offset;
      if (levels.has(level) && Math.abs(level/4-y) < 0.4) return true;
    }
    return false;
  });
}

const CARDINAL = [[0,-1],[-1,0],[0,1],[1,0]];
const rotateXZ = ([x,z], c,s) => [x*c+z*s,z*c-x*s];
function roofBatch(plan, cls, rnd, roofPass) {
  const { mesh,surface } = plan, views = [], gap = 8.25, accept = spacedPoints(gap);
  const roof = t => cls[t] === 3 && surface.normal[3*t+1] > 0.25;
  for (let t = 0; t < cls.length; t++) {
    if (!roof(t)) continue;
    const m = 4*surface.area[t]/(gap*gap), whole = Math.floor(m), count = whole+(rnd() < m-whole ? 1 : 0);
    for (let i = 0; i < count; i++) {
      let u = rnd(), v = rnd();
      if (u+v > 1) { u = 1-u; v = 1-v; }
      const p = triPoint(mesh,t,u,v);
      if (!accept(...p)) continue;
      const n = surface.normal.subarray(3*t,3*t+3), l = length3(n[0],0,n[2]);
      let headings = CARDINAL;
      if (l >= 0.2) {
        const f = [-n[0]/l,-n[2]/l];
        headings = [f,rotateXZ(f,0.7648421873,-0.6442176872),rotateXZ(f,0.7648421873,0.6442176872)];
      }
      // 用指定的纵分量补足单位长度，避免两个截短的三角常数经归一化后改变俯角。
      const y = -0.7660444431, horizontal = Math.sqrt(1-y*y), origin = along(p,n,0.05);
      for (const [x,z] of headings) {
        const s = horizontal/length3(x,0,z), dir = [x*s,y,z*s];
        if (!occluded(plan.bvh,origin,opposite(dir),{ tMax: 15 })) {
          views.push(makeView('rooftop',along(p,dir,-15),dir,0.5773502692));
        }
      }
    }
  }
  // 每张预算预留四个取点、每点四个方向。超额时按生成次序等分，取每段中间的机位。
  const cap = 16*roofPass;
  const candidates = views.length <= cap ? views : Array.from({ length: cap },(_,i) => views[Math.floor((i+0.5)*views.length/cap)]);
  return probeBatch(plan,candidates,roof);
}

function eyeViews(points, rnd) {
  const h = Math.SQRT1_2, headings = [[0,-1],[-h,-h],[-1,0],[-h,h],[0,1],[h,h],[1,0],[h,-h]];
  const views = [];
  for (const p of points) {
    const tau = rnd()*0.4142135624, den = 1+tau*tau, c = (1-tau*tau)/den, s = 2*tau/den;
    for (const heading of headings) {
      const [x,z] = rotateXZ(heading,c,s);
      views.push(makeView('eye',p,[x,0.1051042353,z],1));
    }
  }
  return views;
}

function lookKey(p, dir, tanHalf) {
  return [...p.map(Math.round),...dir.map(x => Math.round(x*6)),Math.round(tanHalf*10)].join(',');
}

function lookViews(plan, targets, points, seen, limit) {
  const views = [];
  for (const { p,n,density } of targets) {
    const nearest = points.map((point,i) => {
      const diff = sub3(p,point);
      return { i,diff,squared: dot3(diff,diff) };
    }).sort((a,b) => a.squared-b.squared || a.i-b.i);
    let accepted = 0;
    for (const { i,diff,squared } of nearest) {
      const dist = Math.sqrt(squared);
      if (dist > 15) break;
      if (dist < 1.5) continue;
      const eye = points[i], dir = diff.map(x => x/dist), cosv = -dot3(n,dir);
      if (cosv < 0.25) continue;
      const hit = raycast(plan.bvh,eye,dir,{ tMax: dist });
      if (hit && hit.t < dist-0.3) continue;
      accepted++;
      const tight = clamp(plan.imageSize*cosv/(2*dist*density),0.6008606190,0.9004040443);
      const h = length3(dir[0],0,dir[2]), ymax = 0.3338068592;
      if (h > 0) {
        if (Math.abs(dir[1]) > ymax) {
          const scale = Math.sqrt(1-ymax*ymax)/h;
          dir[0] *= scale; dir[1] = Math.sign(dir[1])*ymax; dir[2] *= scale;
        }
        for (const tanHalf of tight < 0.7812856265 ? [tight,0.9325150861] : [tight]) {
          const key = lookKey(eye,dir,tanHalf);
          if (seen.has(key)) continue;
          seen.add(key); views.push(makeView('look',eye,dir,tanHalf));
        }
      }
      if (accepted === limit) break;
    }
  }
  return views;
}

function orbitViews(bounds, count) {
  const a = 0.3826834324, b = 0.7071067812, c = 0.9238795325;
  const headings = [[0,1],[a,c],[b,b],[c,a],[1,0],[c,-a],[b,-b],[a,-c],
    [0,-1],[-a,-c],[-b,-b],[-c,-a],[-1,0],[-c,a],[-b,b],[-a,c]];
  const { center: [x,,z], size, min, max } = bounds, rh = length3(size[0],0,size[2])/2, views = [];
  function ring(n, radius, y, targetY) {
    for (let j = 0; j < n; j++) {
      const [hx,hz] = headings[j*16/n], pos = [x+hx*radius,y,z+hz*radius], dir = sub3([x,targetY,z],pos);
      if (dot3(dir,dir)) views.push(makeView('orbit',pos,dir,0.7002075382));
    }
  }
  ring(count,0.9*rh,max[1]+0.55*rh,min[1]);
  ring(2*count,1.05*rh,min[1]+Math.min(12,0.45*size[1]),min[1]+3);
  return views;
}

export function planAdaptiveScene(mesh, opts = {}) {
  const { seed = 7, standGap = 4, groundPass = 0, roofPass = 0, orbitPass = 0 } = opts;
  countOption(seed,'seed',0,4294967293);
  countOption(groundPass,'groundPass',0,64); countOption(roofPass,'roofPass',0,64);
  if (![0,4,8].includes(orbitPass)) throw new RangeError('orbitPass 必须是 0、4 或 8');
  if (!Number.isFinite(standGap) || standGap <= 0) throw new RangeError('standGap 必须是正有限数');
  const plan = planning(mesh,opts,0.97), { bvh, goal, viewCap } = plan, n = mesh.tris.length/3;
  const { nav = bakeNavGraph(mesh,{ bvh }), gaze, weights } = opts;
  if (nav?.triCount !== n) throw new RangeError('nav.triCount 必须等于面数');
  if (gaze !== undefined && gaze?.importance?.length !== n) throw new RangeError('gaze.importance 长度必须等于面数');
  if (weights !== undefined) for (const key of ['importance','density','cls']) {
    if (weights?.[key]?.length !== n) throw new RangeError('weights.'+key+' 长度必须等于面数');
  }
  if (!nav.count) {
    const { probeSize, imageSize, atlasSide, pages, parallel } = plan;
    return planObjectViews(mesh,{ bvh, probeSize,imageSize,atlasSide,pages,viewCap,parallel,
      ...(opts.goal === undefined ? {} : { goal: opts.goal }),
      ...(opts.cellSize === undefined ? {} : { cellSize: opts.cellSize }) });
  }
  plan.surface = surfaceCells(mesh,opts.cellSize,(3/plan.probeSize)*standGap);
  const g = (gaze ?? simulateWalkGaze(mesh,{ bvh,nav })).importance, w = weights ?? computeSurfaceWeights(mesh,{ bvh });
  setTargets(plan,Float64Array.from(w.importance,(v,t) => v*(g[t] > 0 ? 0.15+1.65*g[t] : 0.04)),w.density);
  const { points,floors } = standingPoints(nav,standGap);
  const ground = groundPass ? groundBatch(plan,points,floors) : [];
  const floorSel = select(plan,ground,{ viewCap: groundPass, goal: 0.98, paint: true }).chosen.map(i => ground[i]);
  const roofs = roofPass ? roofBatch(plan,w.cls,mulberry(seed+2),roofPass) : [];
  const roofSel = select(plan,roofs,{ viewCap: roofPass, goal: 0.98 }).chosen.map(i => roofs[i]);
  const skip = cellMask(plan,[...floorSel,...roofSel]);
  const main = probeBatch(plan,eyeViews(points,mulberry(seed+1)));
  const seen = new Set(main.map(({ view: v }) => lookKey(v.position,v.dir,v.tanHalf)));
  let rounds = 1;
  for (let j = 1; j <= (viewCap >= 8 ? 2 : 1); j++) {
    const draft = select(plan,main,{ viewCap: Math.max(2,Math.ceil(viewCap*(j === 1 ? 0.5 : 0.85))), goal,skip,paint: true });
    const targets = gapTargets(plan,draft.have,skip,j === 1 ? 2.6 : 1.8,j === 1 ? 36 : 24);
    const extra = lookViews(plan,targets,points,seen,j === 1 ? 3 : 2);
    if (!extra.length) break;
    main.push(...probeBatch(plan,extra)); rounds++;
  }
  const sel = select(plan,main,{ viewCap,goal,skip,paint: true }), rank = sortMain(plan,main,sel,floorSel);
  const after = [...roofSel];
  if (orbitPass) {
    const air = probeBatch(plan,orbitViews(plan.bounds,orbitPass));
    const have = priorResolution(plan,[...floorSel,...Array.from(rank.order,i => main[i])]);
    const airSel = select(plan,air,{ viewCap: 2*orbitPass,goal,have,skip: cellMask(plan,roofSel) });
    after.push(...airSel.chosen.map(i => air[i]));
  }
  return finishPlan(plan,'scene',main,sel,rank,floorSel,after,points,rounds);
}
