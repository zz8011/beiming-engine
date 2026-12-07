// 北冥引擎 · 刚体物理量：对闭合三角网格作体积分，检查支撑面并纠正倾斜。
//   MATERIAL_DENSITIES：八种材料的密度表，单位 kg/m³。
//   inferDensityFromMaterial(name)：用中英文材料名查密度，未知材料取 1000 kg/m³。
//   computeBodyInertia(mesh, { density, targetMass })：单件或 [{ mesh, density }] → 质量、体积、质心、质心惯量和主轴。
//   computePhysicsReport(mesh, { density, targetMass, baseTol })：网格 → 同上，另含最低点高度、总高、支撑多边形、余量、稳定性和倾覆角。
//   stabilizePositions(mesh, { density, maxIter, power, marginRatio })：水平剪切 → 新位置、前后稳定性和余量、体积相对变化、迭代数。
//     power 为 1 时剪切是线性的，体积严格不变；默认 1.15 时面很粗的网格体积会有变化，以返回的 volumeRelDelta 为准。
import { clamp, DEG } from '../core/math.js';

export const MATERIAL_DENSITIES = Object.freeze({
  steel: 7850, aluminum: 2700, wood: 700, plastic: 1050,
  rubber: 1100, glass: 2500, stone: 2400, foam: 60,
});

const keywords = [
  ['foam', /泡沫|发泡|foam/i], ['steel', /钢|铁|steel|iron/i],
  ['aluminum', /铝|alumini?um/i], ['wood', /木|wood|timber/i],
  ['rubber', /橡胶|rubber/i], ['glass', /玻璃|glass/i],
  ['stone', /石|混凝土|stone|concrete/i], ['plastic', /塑料|塑胶|plastic/i],
];

export function inferDensityFromMaterial(name) {
  const entry = keywords.find(([, pattern]) => pattern.test(name ?? ''));
  return entry ? MATERIAL_DENSITIES[entry[0]] : 1000;
}

function point(verts, i) {
  return [verts[3 * i], verts[3 * i + 1], verts[3 * i + 2]];
}

function checkClosed({ verts, tris }) {
  if (!tris.length || tris.length % 3 || verts.length % 3) throw new RangeError('网格没有完整的三角形体积');
  // 缝线可复制顶点，闭合性按同位置的有向边抵消检验。
  const ids = new Map(), weld = [];
  for (let i = 0; i < verts.length / 3; i++) {
    const p = point(verts, i);
    if (!p.every(Number.isFinite)) throw new RangeError('网格坐标必须有限');
    const key = p.join(',');
    if (!ids.has(key)) ids.set(key, ids.size);
    weld.push(ids.get(key));
  }
  const balance = new Map();
  for (let i = 0; i < tris.length; i += 3) for (let j = 0; j < 3; j++) {
    const a = weld[tris[i + j]], b = weld[tris[i + (j + 1) % 3]];
    if (a === undefined || b === undefined) throw new RangeError('三角形顶点索引越界');
    if (a === b) continue;
    const key = Math.min(a, b) + ',' + Math.max(a, b);
    balance.set(key, (balance.get(key) ?? 0) + (a < b ? 1 : -1));
  }
  for (const count of balance.values()) if (count) throw new RangeError('网格不闭合或三角形绕序不一致');
}

function positive(value, label) {
  if (!Number.isFinite(value) || value <= 0) throw new RangeError(label + '必须为有限正数');
}

function integrate({ verts, tris }, density) {
  positive(density, '密度');
  // 在首个表面顶点建立局部原点，平移很远的物体也无需用两个巨大的世界惯量相减。
  const origin = point(verts, tris[0]);
  const pts = Array.from({ length: verts.length / 3 }, (_, i) => point(verts, i).map((x, j) => x - origin[j]));
  const first = [0, 0, 0], second = new Float64Array(9);
  let sixVolume = 0, absoluteSum = 0;
  for (let i = 0; i < tris.length; i += 3) {
    const a = pts[tris[i]], b = pts[tris[i + 1]], c = pts[tris[i + 2]];
    const v = a[0] * (b[1] * c[2] - b[2] * c[1]) + a[1] * (b[2] * c[0] - b[0] * c[2]) + a[2] * (b[0] * c[1] - b[1] * c[0]);
    sixVolume += v;
    absoluteSum += Math.abs(v);
    const sum = a.map((x, j) => x + b[j] + c[j]);
    // 均匀四面体的重心坐标均值为 1/4，二阶混合矩为 1/20，同项为 2/20。
    for (let j = 0; j < 3; j++) {
      first[j] += v * sum[j] / 4;
      for (let k = j; k < 3; k++) second[3 * j + k] += v / 20 * (sum[j] * sum[k] + a[j] * a[k] + b[j] * b[k] + c[j] * c[k]);
    }
  }
  // 与有向项的绝对和相比，低于浮点舍入尺度的剩余量无法辨认为有效体积。
  if (Math.abs(sixVolume) <= Number.EPSILON * absoluteSum) throw new RangeError('网格有向体积为零或接近零');
  const volume = Math.abs(sixVolume) / 6, mass = volume * density;
  const center = first.map(x => x / sixVolume);
  for (let i = 0; i < 3; i++) for (let j = i; j < 3; j++) {
    second[3 * i + j] = mass * (second[3 * i + j] / sixVolume - center[i] * center[j]);
  }
  const [xx, xy, xz, , yy, yz, , , zz] = second;
  const inertia = Float64Array.of(yy + zz, -xy, -xz, -xy, xx + zz, -yz, -xz, -yz, xx + yy);
  return { mass, volume, com: center.map((v, i) => v + origin[i]), inertia };
}

function combine(parts) {
  if (!parts.length) throw new RangeError('空的刚体组合没有体积');
  const mass = parts.reduce((sum, p) => sum + p.mass, 0);
  const volume = parts.reduce((sum, p) => sum + p.volume, 0);
  const com = parts[0].com.map((x, i) => x + parts.reduce((sum, p) => sum + p.mass * (p.com[i] - x), 0) / mass);
  const inertia = new Float64Array(9);
  for (const p of parts) {
    const r = p.com.map((x, i) => x - com[i]);
    for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) {
      const shift = i === j ? r[(i + 1) % 3] ** 2 + r[(i + 2) % 3] ** 2 : -r[i] * r[j];
      inertia[3 * i + j] += p.inertia[3 * i + j] + p.mass * shift;
    }
  }
  return { mass, volume, com, inertia };
}

function principalAxes(inertia) {
  const a = inertia.slice(), basis = Float64Array.of(1, 0, 0, 0, 1, 0, 0, 0, 1);
  const tol = Number.EPSILON * Math.max(a[0], a[4], a[8]);
  // 每步消去最大非对角元；三阶实对称阵二次收敛，32 步覆盖双精度。
  for (let step = 0; step < 32; step++) {
    let p = 0, q = 1;
    if (Math.abs(a[2]) > Math.abs(a[1])) q = 2;
    if (Math.abs(a[5]) > Math.abs(a[q])) { p = 1; q = 2; }
    const pp = 4 * p, qq = 4 * q, pq = 3 * p + q, off = a[pq];
    if (Math.abs(off) <= tol) break;
    const angle = Math.atan2(2 * off, a[pp] - a[qq]) / 2;
    const c = Math.cos(angle), s = Math.sin(angle);
    const app = a[pp], aqq = a[qq];
    a[pp] = c * c * app + 2 * s * c * off + s * s * aqq;
    a[qq] = s * s * app - 2 * s * c * off + c * c * aqq;
    a[pq] = a[3 * q + p] = 0;
    for (let k = 0; k < 3; k++) {
      const kp = 3 * k + p, kq = 3 * k + q;
      if (k !== p && k !== q) {
        const x = a[kp], y = a[kq];
        a[kp] = a[3 * p + k] = c * x + s * y;
        a[kq] = a[3 * q + k] = c * y - s * x;
      }
      const x = basis[kp], y = basis[kq];
      basis[kp] = c * x + s * y;
      basis[kq] = c * y - s * x;
    }
  }
  const order = [0, 1, 2].sort((i, j) => a[4 * j] - a[4 * i] || i - j);
  const moments = order.map(i => a[4 * i]);
  const axes = new Float64Array(9);
  for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) axes[3 * i + j] = basis[3 * i + order[j]];
  // 旋转的行列式原为 +1，奇排列使其变号。
  if ((order[1] - order[0]) * (order[2] - order[0]) * (order[2] - order[1]) < 0) {
    for (let k = 2; k < 9; k += 3) axes[k] = -axes[k];
  }
  return { moments, axes };
}

export function computeBodyInertia(mesh, { density = 1000, targetMass } = {}) {
  const bodyOf = (part, rho) => { checkClosed(part); return integrate(part, rho); };
  const body = Array.isArray(mesh)
    ? combine(mesh.map(p => bodyOf(p.mesh, p.density ?? density)))
    : bodyOf(mesh, density);
  if (targetMass !== undefined) {
    positive(targetMass, '目标质量');
    const scale = targetMass / body.mass;
    body.inertia = body.inertia.map(v => v * scale);
    body.mass = targetMass;
  }
  return { ...body, principal: principalAxes(body.inertia) };
}

const turn = (a, b, p) => (b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0]);

function footprint(verts, cutoff) {
  const points = [];
  for (let i = 0; i < verts.length; i += 3) if (verts[i + 1] <= cutoff) points.push([verts[i], verts[i + 2]]);
  points.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const unique = points.filter((p, i) => !i || p[0] !== points[i - 1][0] || p[1] !== points[i - 1][1]);
  if (unique.length < 3) return unique;
  const chain = order => {
    const out = [];
    for (const p of order) {
      while (out.length >= 2 && turn(out.at(-2), out.at(-1), p) <= 0) out.pop();
      out.push(p);
    }
    out.pop();
    return out;
  };
  return chain(unique).concat(chain(unique.reverse()));
}

function nearestBoundary(polygon, p) {
  let inside = polygon.length >= 3, best = Infinity, nearest;
  for (let i = 0; i < polygon.length; i++) {
    const a = polygon[i], b = polygon[(i + 1) % polygon.length];
    const x = b[0] - a[0], z = b[1] - a[1], lengthSq = x * x + z * z;
    const t = lengthSq ? clamp(((p[0] - a[0]) * x + (p[1] - a[1]) * z) / lengthSq) : 0;
    const q = [a[0] + t * x, a[1] + t * z], d = Math.hypot(p[0] - q[0], p[1] - q[1]);
    if (d < best) { best = d; nearest = q; }
    if (turn(a, b, p) < 0) inside = false;
  }
  return { nearest, margin: inside ? best : -best };
}

export function computePhysicsReport(mesh, { density = 1000, targetMass, baseTol = 0.015 } = {}) {
  const body = computeBodyInertia(mesh, { density, targetMass });
  // 没被任何三角形用到的顶点不属于这件东西，不参与找最低点和支撑面。
  const verts = [...new Set(mesh.tris)].flatMap(i => point(mesh.verts, i));
  let yMin = Infinity, yMax = -Infinity;
  for (let i = 1; i < verts.length; i += 3) {
    yMin = Math.min(yMin, verts[i]);
    yMax = Math.max(yMax, verts[i]);
  }
  const height = yMax - yMin;
  const polygon = footprint(verts, yMin + Math.max(height * baseTol, 1e-3));
  let area = 0;
  for (let i = 2; i < polygon.length; i++) area += turn(polygon[0], polygon[i - 1], polygon[i]) / 2;
  const { margin } = nearestBoundary(polygon, [body.com[0], body.com[2]]);
  const tipAngleDeg = Math.atan2(margin, Math.max(body.com[1] - yMin, 1e-6)) / DEG;
  return { ...body, yMin, height, support: { polygon: polygon.flat(), area }, margin, stable: margin > 0, tipAngleDeg };
}

export function stabilizePositions(mesh, { density = 1000, maxIter = 5, power = 1.15, marginRatio = 0.1 } = {}) {
  positive(power, '高度权重指数');
  const verts = new Float64Array(mesh.verts), moved = { ...mesh, verts };
  const before = computePhysicsReport(moved, { density });
  let after = before, iterations = 0;
  while (!after.stable && after.support.area > 0 && iterations < Math.floor(maxIter)) {
    const { polygon } = after.support;
    const ring = [];
    for (let i = 0; i < polygon.length; i += 2) ring.push(polygon.slice(i, i + 2));
    const p = [after.com[0], after.com[2]], { nearest } = nearestBoundary(ring, p);
    const center = ring[0].map((x, j) => x + ring.reduce((sum, q) => sum + (q[j] - x), 0) / ring.length);
    // 边界点向内点插值后，到每条边的余量至少为内点内切半径的指定比例。
    const delta = nearest.map((q, j) => q - p[j] + clamp(marginRatio) * (center[j] - q));
    const weights = new Float64Array(verts.length / 3);
    for (let i = 0; i < weights.length; i++) weights[i] = clamp((verts[3 * i + 1] - after.yMin) / after.height) ** power;
    const apply = (out, factor) => {
      for (let i = 0; i < weights.length; i++) {
        if (!weights[i]) continue;
        out[3 * i] = verts[3 * i] + weights[i] * factor * delta[0];
        out[3 * i + 2] = verts[3 * i + 2] + weights[i] * factor * delta[1];
      }
    };
    // 高度非线性时，跨三个高度的三角面在连续剪切下会弯曲；返回直面网格的实测体积变化。
    // 用同一三角网格积分一次试位移，求单位剪切实际带动质心的比例。
    const trial = verts.slice();
    apply(trial, 1);
    const { com } = integrate({ ...mesh, verts: trial }, density);
    const response = (com[0] - p[0]) * delta[0] + (com[2] - p[1]) * delta[1];
    if (response <= 0) break;
    apply(verts, (delta[0] ** 2 + delta[1] ** 2) / response);
    iterations++;
    after = computePhysicsReport(moved, { density });
  }
  return {
    verts, stableBefore: before.stable, stableAfter: after.stable, marginBefore: before.margin, marginAfter: after.margin,
    volumeRelDelta: Math.abs(after.volume - before.volume) / before.volume, iterations,
  };
}
