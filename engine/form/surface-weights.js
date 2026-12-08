// 北冥引擎 · 按几何估算逐面重要度与贴图密度。RawMesh 使用米、Y 朝上，返回值沿用输入面序。
//   面向人能走进去的场景，高度门槛按米设定。顶点按毫米分格，位置逐位相同的重复顶点一定合并。
//   相距不到一毫米但跨格的顶点不保证合并，凸曲率可能随整体平移而变化。
//   地面高度是全场一个数，坡地、多层地下室估不准时由调用方传 groundY。
//   SURFACE_CLASS_NAMES：冻结的类别号到英文名称表。
//   computeOpenness(mesh, {bvh, rays, radius}?) → Float32Array，近处余弦半球的可见份额。
//   computeCurvature(mesh, {scale}?) → {value, raw, smooth}，归一化凸曲率、每米凸转角与圆滑份额。
//   computeStaticLight(mesh, {bvh, sunAzimuthDeg, sunElevationDeg, sunIntensity, skyIntensity, bounce}?)
//       → Float32Array，直晒、天空与近处反弹合成的归一化亮度。太阳高度角 ≤ 0° 时直射为零，天空、反弹和参考亮度照常计算。
//   classifyFaces(mesh, {bvh, curvature, groundY}?) → {cls, groundY, shares}，类别号、地面高度和六类面积占比。
//   computeSurfaceWeights(mesh, {bvh, groundY, triChart, openness, curvature, light, classes}?)
//       → {openness, curvature, light, cls, groundY, importance, density}，曲率取 value，密度作用于边长。
//   weightOverlayColors(weights, kind) → Float32Array，每面三个 RGB 分量；kind 为标量字段名或 class。
import { clamp, DEG, lerp, seg } from '../core/math.js';
import { buildAdjacency, buildBvh, occluded, raycast } from './bvh.js';

export const SURFACE_CLASS_NAMES = Object.freeze(['floor', 'wall', 'ceiling', 'roof', 'organic', 'hard']);
const [FLOOR, WALL, CEILING, ROOF, ORGANIC, HARD] = [0, 1, 2, 3, 4, 5];
const CLASS_WEIGHT = [1, 1, 0.85, 0.9, 1.1, 1.05];
const MIN_AREA = 1e-9;
const GOLDEN_ANGLE = Math.PI * (3 - Math.sqrt(5));
const UP = [0, 1, 0];

function checkLength(array, length, name) {
  if (array?.length !== length) throw new RangeError(name + ' 长度不正确');
}

function checkBvh(mesh, bvh) {
  if (bvh !== undefined) checkLength(bvh.triOrder, mesh.tris.length / 3, 'bvh.triOrder');
}

function faceData({ verts, tris }) {
  const area = new Float64Array(tris.length / 3);
  const center = new Float64Array(tris.length), normal = new Float64Array(tris.length);
  for (let t = 0; t < area.length; t++) {
    const h = 3 * t, a = 3 * tris[h], b = 3 * tris[h + 1], c = 3 * tris[h + 2];
    const ux = verts[b] - verts[a], uy = verts[b+1] - verts[a+1], uz = verts[b+2] - verts[a+2];
    const vx = verts[c] - verts[a], vy = verts[c+1] - verts[a+1], vz = verts[c+2] - verts[a+2];
    const nx = uy*vz - uz*vy, ny = uz*vx - ux*vz, nz = ux*vy - uy*vx;
    const length = Math.hypot(nx, ny, nz);
    area[t] = length / 2;
    center[h] = verts[a] + (ux + vx) / 3;
    center[h+1] = verts[a+1] + (uy + vy) / 3;
    center[h+2] = verts[a+2] + (uz + vz) / 3;
    if (area[t] < MIN_AREA) continue;
    normal[h] = nx / length;
    normal[h+1] = ny / length;
    normal[h+2] = nz / length;
  }
  return { area, center, normal };
}

function sampleOrigin({ verts, tris }, h, center, normal, i, lift) {
  const origin = [center[h] + lift * normal[h], center[h+1] + lift * normal[h+1], center[h+2] + lift * normal[h+2]];
  if (i === 0) return origin;
  const a = 3 * tris[h], b = 3 * tris[h+1], c = 3 * tris[h+2];
  let u = (0.5 + i * 0.7548776662) % 1, v = (0.5 + i * 0.5698402910) % 1;
  if (u + v > 1) { u = 1 - u; v = 1 - v; }
  for (let axis = 0; axis < 3; axis++) {
    const g = center[h + axis], x = verts[a + axis];
    const delta = x - g + u * (verts[b + axis] - x) + v * (verts[c + axis] - x);
    origin[axis] = g + 0.9 * delta + lift * normal[h + axis];
  }
  return origin;
}

function hemisphereMean(mesh, { areaStep, maxPoints, rays, lift, degenerate, reference }, direct, sky) {
  const { area, normal, center } = faceData(mesh), result = new Float32Array(area.length);
  for (let t = 0; t < area.length; t++) {
    if (area[t] < MIN_AREA) { result[t] = degenerate; continue; }
    const h = 3 * t, nx = normal[h], ny = normal[h+1], nz = normal[h+2];
    const nearPole = Math.abs(ny) >= 0.99;
    const length = nearPole ? Math.hypot(ny, nz) : Math.hypot(nx, nz);
    const tx = nearPole ? 0 : nz / length, ty = nearPole ? -nz / length : 0;
    const tz = nearPole ? ny / length : -nx / length;
    const bx = ny*tz - nz*ty, by = nz*tx - nx*tz, bz = nx*ty - ny*tx;
    const k = clamp(Math.round(area[t] / areaStep), 1, maxPoints);
    let total = 0;
    for (let i = 0; i < k; i++) {
      const origin = sampleOrigin(mesh, h, center, normal, i, lift);
      let skySum = 0;
      for (let j = 0; j < rays; j++) {
        const m = j*k + i, s = (m + 0.5) / (k*rays), phi = m * GOLDEN_ANGLE;
        const x = Math.sqrt(s) * Math.cos(phi), y = Math.sqrt(s) * Math.sin(phi), z = Math.sqrt(1 - s);
        const dir = [x*tx + y*bx + z*nx, x*ty + y*by + z*ny, x*tz + y*bz + z*nz];
        skySum += sky(origin, dir);
      }
      total += direct(origin, nx, ny, nz) + skySum / rays;
    }
    result[t] = clamp(total / (k * reference));
  }
  return result;
}

export function computeOpenness(mesh, { bvh, rays = 4, radius = 1.12 } = {}) {
  checkBvh(mesh, bvh);
  if (!Number.isSafeInteger(rays) || rays <= 0) throw new RangeError('rays 必须为正整数');
  bvh ??= buildBvh(mesh);
  // 查询区间两端均闭，最小正数恰好排除距离为零的命中。
  const range = { tMin: Number.MIN_VALUE, tMax: radius };
  return hemisphereMean(mesh, { areaStep: 0.5, maxPoints: 16, rays, lift: 0.002, degenerate: 1, reference: 1 },
    () => 0, (origin, dir) => occluded(bvh, origin, dir, range) ? 0 : 1);
}

export function computeStaticLight(mesh, { bvh, sunAzimuthDeg = 45, sunElevationDeg = 50,
  sunIntensity = 2.7, skyIntensity = 2.1, bounce = 0.35 } = {}) {
  checkBvh(mesh, bvh);
  bvh ??= buildBvh(mesh);
  const az = sunAzimuthDeg * DEG, el = sunElevationDeg * DEG;
  const sun = [Math.sin(az) * Math.cos(el), Math.sin(el), Math.cos(az) * Math.cos(el)];
  const reference = Math.max(0.1, sunIntensity * Math.max(0.25, sun[1]) + skyIntensity);
  const range = { tMin: Number.MIN_VALUE, tMax: 80 };
  return hemisphereMean(mesh, { areaStep: 1, maxPoints: 8, rays: 4, lift: 0.005, degenerate: 0.5, reference },
    (origin, nx, ny, nz) => {
      const nL = nx*sun[0] + ny*sun[1] + nz*sun[2];
      return sunElevationDeg > 0 && nL > 0.01 && !occluded(bvh, origin, sun, range) ? sunIntensity * nL : 0;
    }, (origin, dir) => {
      const hit = raycast(bvh, origin, dir, range);
      return skyIntensity * (hit ? 0.22 * (bounce + 0.25) * Math.min(1, hit.t / 4)
        : 0.65 + 0.35 * Math.max(0, dir[1]));
    });
}

function weldedCorners({ verts, tris }) {
  // 三个整数逐级排序，避免打包大坐标时丢低位；同格保留首个原始顶点的位置。
  const grid = verts.map(x => Math.round(x / 1e-3));
  const order = Uint32Array.from({ length: verts.length / 3 }, (_, v) => v);
  const compare = (a, b) => grid[3*a] - grid[3*b] || grid[3*a+1] - grid[3*b+1] || grid[3*a+2] - grid[3*b+2];
  order.sort(compare);
  const id = new Uint32Array(order.length);
  let first = order[0];
  for (const v of order) {
    if (compare(first, v)) first = v;
    id[v] = first;
  }
  return tris.map(v => id[v]);
}

function curvatureOf(mesh, { area, normal, center }, welded, scale) {
  const n = area.length, convex = new Float64Array(n), concave = new Float64Array(n), rounded = new Float64Array(n);
  const faces = Uint32Array.from({ length: n }, (_, t) => t).filter(t => area[t] >= MIN_AREA);
  const tris = faces.length === n ? welded : welded.filter((_, h) => area[Math.floor(h / 3)] >= MIN_AREA);
  const { verts } = mesh, { triNbr } = buildAdjacency({ verts, tris });
  for (let f = 0; f < faces.length; f++) {
    const t = faces[f], h = 3*t;
    const i0 = welded[h], i1 = welded[h+1], i2 = welded[h+2];
    const collapsed = i0 === i1 || i1 === i2 || i2 === i0;
    for (let edge = 0; edge < 3; edge++) {
      const other = triNbr[3*f + edge];
      if (other <= f) continue;
      const q = faces[other], j = 3*q;
      const d = normal[h]*normal[j] + normal[h+1]*normal[j+1] + normal[h+2]*normal[j+2];
      if (d < -0.985) continue;
      // 反余弦在零附近丢精度，切得很密的曲面相邻面只差零点几度：用叉积长度求角。
      const angle = Math.atan2(Math.hypot(normal[h+1]*normal[j+2] - normal[h+2]*normal[j+1],
        normal[h+2]*normal[j] - normal[h]*normal[j+2], normal[h]*normal[j+1] - normal[h+1]*normal[j]), d);
      if (angle < 1e-6) continue;
      const a = 3*welded[h + edge], b = 3*welded[h + (edge+1)%3];
      // 面内两点焊到同格时，折回的同一条边只累计一次。
      if (a === b || (collapsed && edge !== (i0 === i1 ? 1 : 0))) continue;
      let sigma = 0, reach = 0;
      for (let axis = 0; axis < 3; axis++) {
        const mid = verts[a+axis] + (verts[b+axis] - verts[a+axis]) / 2;
        sigma += (center[j+axis] - mid) * normal[h+axis] + (center[h+axis] - mid) * normal[j+axis];
        reach += Math.abs(center[j+axis] - mid) + Math.abs(center[h+axis] - mid);
      }
      // 凹凸按两面重心离棱的距离的比例判，面再小也分得出。
      if (Math.abs(sigma) <= 1e-8 * reach) continue;
      const tau = 0.5 * angle * Math.hypot(verts[b]-verts[a], verts[b+1]-verts[a+1], verts[b+2]-verts[a+2]);
      const sum = sigma < 0 ? convex : concave;
      sum[t] += tau;
      sum[q] += tau;
      if (sigma < 0 && angle < 1.1) { rounded[t] += tau; rounded[q] += tau; }
    }
  }
  const raw = new Float32Array(n), value = new Float32Array(n), smooth = new Float32Array(n);
  for (let t = 0; t < n; t++) {
    if (convex[t] > 0) {
      const c = convex[t] / area[t];
      raw[t] = c;
      value[t] = c / (c + scale);
      smooth[t] = rounded[t] / (convex[t] + concave[t]);
    }
  }
  return { value, raw, smooth };
}

export function computeCurvature(mesh, { scale = 1.5 } = {}) {
  return curvatureOf(mesh, faceData(mesh), weldedCorners(mesh), scale);
}

const ORGANIC_WORDS = new Set(['tree', 'plant', 'bush', 'foliage', 'leaf', 'leaves', 'rock', 'statue', 'cloth', 'fabric', 'character', 'animal']);
const HARD_WORDS = new Set(['machine', 'vehicle', 'car', 'crate', 'barrel', 'pipe', 'door', 'window', 'rail', 'ladder', 'lamp', 'chair', 'table']);
const STRUCTURE_WORDS = new Set(['floor', 'ground', 'wall', 'ceiling']), ROOF_WORDS = new Set(['roof']);

function partClass(name) {
  // 驼峰、数字和符号处分词，复数去掉词尾再查；整词才算，carpet 不是 car。
  const words = name.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z]+/);
  const has = set => words.some(w => set.has(w) || (w.endsWith('s') && (set.has(w.slice(0, -1)) || set.has(w.slice(0, -2)))));
  // 名字里带地面、墙这类结构词的（草坪地面、门厅地面）按几何归类，不让里面的单字抢先。
  if (!has(STRUCTURE_WORDS) && !/地面|地板|地坪|楼板|墙|天花|顶棚|吊顶/.test(name)) {
    if (has(ORGANIC_WORDS) || /树|灌木|草丛|植物|植被|雕像|石像|岩石|布料|窗帘|织物/.test(name)) return ORGANIC;
    if (has(HARD_WORDS) || /箱|门|窗|管道|机器/.test(name)) return HARD;
  }
  if (has(ROOF_WORDS) || /屋顶|屋面/.test(name)) return ROOF;
}

function estimateGround({ area, center, normal }, { tris, verts }) {
  if (!tris.length) return 0;
  let minY = Infinity, maxY = -Infinity;
  for (const vertex of tris) {
    const y = verts[3*vertex + 1];
    minY = Math.min(minY, y);
    maxY = Math.max(maxY, y);
  }
  const limit = minY + 0.6 * (maxY - minY), bins = new Map();
  for (let t = 0; t < area.length; t++) {
    const y = center[3*t+1];
    if (y > limit || normal[3*t+1] < 0.75) continue;
    const bin = Math.round(y / 0.5) * 0.5;
    bins.set(bin, (bins.get(bin) ?? 0) + area[t]);
  }
  let ground = minY, best = 0;
  for (const [bin, sum] of bins) {
    if (sum > best || (sum === best && bin < ground)) { best = sum; ground = bin; }
  }
  return ground;
}

function components(welded, triPart, area, { value, smooth }) {
  const n = area.length, parent = Uint32Array.from({ length: n }, (_, t) => t);
  function root(t) {
    while (parent[t] !== t) { parent[t] = parent[parent[t]]; t = parent[t]; }
    return t;
  }
  const owner = new Map();
  for (let t = 0; t < n; t++) {
    const part = triPart?.[t] ?? 0;
    for (let corner = 0; corner < 3; corner++) {
      // 顶点号占 32 位，部件号占 16 位，组合整数可精确表示。
      const key = welded[3*t + corner] * 65536 + part, first = owner.get(key);
      if (first === undefined) owner.set(key, t);
      else parent[root(t)] = root(first);
    }
  }
  const size = new Float64Array(n), count = new Uint32Array(n), curve = new Float64Array(n);
  const rounded = new Float64Array(n), curvedArea = new Float64Array(n);
  for (let t = 0; t < n; t++) {
    const r = parent[t] = root(t);
    size[r] += area[t];
    count[r]++;
    curve[r] += value[t] * area[t];
    if (value[t] > 0.08) {
      rounded[r] += smooth[t] * area[t];
      curvedArea[r] += area[t];
    }
  }
  return { parent, size, count, curve, rounded, curvedArea };
}

function checkCurvature(curvature, n) {
  for (const key of ['value', 'raw', 'smooth']) checkLength(curvature?.[key], n, 'curvature.' + key);
}

export function classifyFaces(mesh, { bvh, curvature, groundY } = {}) {
  checkBvh(mesh, bvh);
  const faces = faceData(mesh), { area, normal, center } = faces, n = area.length;
  if (curvature !== undefined) checkCurvature(curvature, n);
  const welded = weldedCorners(mesh);
  curvature ??= curvatureOf(mesh, faces, welded, 1.5);
  bvh ??= buildBvh(mesh);
  groundY ??= estimateGround(faces, mesh);
  const { parent, size, count, curve, rounded, curvedArea } = components(welded, mesh.triPart, area, curvature);
  const total = area.reduce((sum, a) => sum + a, 0), small = Math.min(20, 0.08 * total);
  const names = mesh.partNames?.map(partClass), cls = new Uint8Array(n), shares = new Float64Array(6);
  const range = { tMin: Number.MIN_VALUE, tMax: 20 };
  for (let t = 0; t < n; t++) {
    const r = parent[t], h = 3*t, y = center[h+1], ny = normal[h+1], named = names?.[mesh.triPart?.[t]];
    let category;
    if (named === ORGANIC || named === HARD) category = named;
    else if (named === ROOF && ny > 0.25) category = ROOF;
    else if (size[r] < small && curve[r] > 0.25 * size[r] && count[r] >= 8) {
      category = count[r] >= 20 && rounded[r] > 0.6 * curvedArea[r] ? ORGANIC : HARD;
    } else if (ny < -0.7 && y > groundY + 1.8) category = CEILING;
    else if (ny > 0.7 && Math.abs(y - groundY) < 1.2) category = FLOOR;
    else if (ny > 0.35 && y > groundY + 2) {
      category = occluded(bvh, [center[h], y + 0.05, center[h+2]], UP, range) ? FLOOR : ROOF;
    } else if (ny > 0.7) category = FLOOR;
    else if (curvature.value[t] > 0.65 && size[r] < 30) category = HARD;
    else category = WALL;
    cls[t] = category;
    shares[category] += area[t];
  }
  if (total > 0) for (let c = 0; c < shares.length; c++) shares[c] /= total;
  return { cls, groundY, shares };
}

// 这三个十进制边界的最近单精度数均落在区间外，改用朝区间内相邻的单精度数。
const IMPORTANCE_LOW = 0.3978000283241272, IMPORTANCE_HIGH = 1.4849998950958252;
const densityLimit = x => clamp(x, 0.7000000476837158, 1.25);

function chartDensity(mesh, triChart, importance) {
  const { area } = faceData(mesh), charts = new Map();
  for (let t = 0; t < importance.length; t++) {
    const id = triChart[t];
    let chart = charts.get(id);
    if (!chart) { chart = { area: 0, weighted: 0, sum: 0, count: 0 }; charts.set(id, chart); }
    chart.area += area[t];
    chart.weighted += importance[t] * area[t];
    chart.sum += importance[t];
    chart.count++;
  }
  // 全零面积的片没有面积均值，按面等权可保持同片同密度。
  for (const chart of charts.values()) {
    chart.density = densityLimit(chart.area ? chart.weighted / chart.area : chart.sum / chart.count);
  }
  return Float32Array.from(triChart, id => charts.get(id).density);
}

export function computeSurfaceWeights(mesh, { bvh, groundY, triChart, openness, curvature, light, classes } = {}) {
  const n = mesh.tris.length / 3;
  checkBvh(mesh, bvh);
  if (openness !== undefined) checkLength(openness, n, 'openness');
  if (light !== undefined) checkLength(light, n, 'light');
  if (curvature !== undefined) checkCurvature(curvature, n);
  if (classes !== undefined) {
    checkLength(classes?.cls, n, 'classes.cls');
    checkLength(classes?.shares, 6, 'classes.shares');
    for (let t = 0; t < n; t++) {
      const id = classes.cls[t];
      if (!Number.isInteger(id) || id < FLOOR || id > HARD) throw new RangeError('classes.cls 的类别号须在 0 到 5 之间');
    }
  }
  if (triChart !== undefined) checkLength(triChart, n, 'triChart');
  if (!openness || !light || !classes) bvh ??= buildBvh(mesh);
  openness ??= computeOpenness(mesh, { bvh });
  curvature ??= computeCurvature(mesh);
  light ??= computeStaticLight(mesh, { bvh });
  classes ??= classifyFaces(mesh, { bvh, groundY, curvature });
  const { cls } = classes, importance = new Float32Array(n);
  for (let t = 0; t < n; t++) {
    const o = openness[t], wOpen = 0.65 + 0.35 * clamp((o - 0.45) / 0.35);
    const wLight = 0.72 + 0.28 * clamp((light[t] - 0.08) / 0.37);
    const weight = wOpen * wLight * (1 + 0.35 * curvature.value[t] * o) * CLASS_WEIGHT[cls[t]];
    importance[t] = clamp(weight, IMPORTANCE_LOW, IMPORTANCE_HIGH);
  }
  const density = triChart ? chartDensity(mesh, triChart, importance) : importance.map(densityLimit);
  return { openness, curvature: curvature.value, light, cls, groundY: classes.groundY, importance, density };
}

// 等距三段保持标量等步长；低值深蓝，经海蓝、青绿到高亮橙黄。
const RAMP = [[16,35,84], [23,107,158], [36,201,188], [255,181,59]];
// 色相区分类别：地面赭黄、墙灰蓝、顶棚紫、屋顶朱红、有机体叶绿、硬表面亮蓝。
const CLASS_RGB = [[193,150,83], [136,155,172], [172,115,207], [219,85,64], [72,176,87], [50,130,225]];

export function weightOverlayColors(weights, kind) {
  const categorical = kind === 'class';
  if (!categorical && !['openness', 'curvature', 'light', 'importance', 'density'].includes(kind)) {
    throw new RangeError('未知的面着色字段');
  }
  const field = categorical ? weights.cls : weights[kind], rgb = new Float32Array(3 * field.length);
  for (let t = 0; t < field.length; t++) {
    if (categorical) {
      const color = CLASS_RGB[field[t]];
      for (let c = 0; c < 3; c++) rgb[3*t+c] = color[c] / 255;
    } else {
      let v = field[t];
      if (kind === 'importance') v = seg(v, 0.3978, 1.485);
      if (kind === 'density') v = seg(v, 0.7, 1.25);
      const pos = 3 * clamp(v), i = Math.min(2, Math.floor(pos));
      for (let c = 0; c < 3; c++) rgb[3*t+c] = lerp(RAMP[i][c], RAMP[i+1][c], pos-i) / 255;
    }
  }
  return rgb;
}
