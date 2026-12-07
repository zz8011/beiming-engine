// 北冥引擎 · 贴图精修：在模型表面跨缝补洞，去除烘入的明暗，按重要度保边锐化。
//   seamGraph(guide) → { offsets, neighbors, weights, cross, bridges, step }，压缩行邻接图、桥数与世界步长（米）。
//   fillUnseenTexels(rgba, guide, { graph }?) → { rgba, filled, bridged, unreached }，补色、跨桥到达和走不到的格数。
//   removeBakedShading(rgba, guide, { graph, sun, strength }?) → { rgba, parts }，按朝向、高度去光照及各部件的拟合结果。
//   sharpenImportant(rgba, guide, { graph, importance, mask, gate, amount }?) → { rgba, sharpened }，新图及锐化格数。
//   refineAtlas(rgba, guide, { importance, sun, strength, gate, amount }?)
//       → { rgba, filled, bridged, unreached, bridges, parts, sharpened, importantShare }，三步共用邻接图。
//   rgba 是显示编码的直通 RGBA，guide 含 width、height、pos、nrm、label，部件号 0 为空隙。
//   const r = consolidateAtlasViews(views, guide); const refined = refineAtlas(r.rgba, guide, { importance }); // refined.rgba 当一张新贴图用
//   补出来的格子一律不透明。要写回一张已有的旧图时，本次没被任何视角看到的格子不要盖掉旧图里已有的像素，由调用方自己保留。
//   engine/form/surface-weights.js 的每面 importance 约在 0.398 到 1.485 之间，直接投到贴图会全部通过默认门槛 0.35。调用方可先乘可见度或玩家路径权重。
import { estimatePlaneTolerance } from './jbu.js';
import { atlasAdjacency } from './consolidate.js';
import { hashi } from '../core/math.js';

const params = Object.freeze({
  planeFactor: 0.45, weightBase: 0.25, normalWeight: 0.75, radiusSteps: 2.6,
  uvExclusion: 2, bridgeDot: 0.55, bridgeWeight: 0.9,
  fadeMax: 0.65, fadeHops: 36, relaxScale: 32, minPasses: 12, maxPasses: 32, anchor: 0.015,
  octants: 8, libraryMax: 512, minGrainNeighbors: 2, libraryMin: 4, grainLimit: 28 / 255, grainGain: 0.85,
  hashX: 73856093, hashY: 19349663, hashZ: 83492791,
  srgbThreshold: 0.04045, linearThreshold: 0.0031308, slope: 12.92, offset: 0.055, scale: 1.055, gamma: 2.4,
  red: 0.2126, green: 0.7152, blue: 0.0722, minLuma: 1e-4,
  sun: Object.freeze([0.45, 0.78, 0.43]), strength: 0.85, smoothPasses: 8, selfWeight: 0.5,
  heightEpsilon: 1e-6, heightCenter: 0.5, fitMin: 8, ridge: 4, flatten: 0.28, shadeLimit: 0.65,
  gate: 0.35, amount: 0.45, sharpDot: 0.8, rangeScale: 0.22, sharpLimit: 0.22,
  boostMax: 1.25, boostBase: 0.35, boostRange: 0.15,
});

function check(array, Type, length, name) {
  if (!(array instanceof Type) || array.length !== length) throw new RangeError(name + ' 的数组类型或长度与尺寸不符');
}

function finite3(array, i) {
  return Number.isFinite(array[i]) && Number.isFinite(array[i + 1]) && Number.isFinite(array[i + 2]);
}

function hasColor(rgba, label, p) {
  return label[p] !== 0 && rgba[4 * p + 3] > 0 && finite3(rgba, 4 * p);
}

function clamp(x, lo, hi) {
  return Math.min(hi, Math.max(lo, x));
}

function dot(nrm, p, q) {
  const a = 3 * p, b = 3 * q;
  return nrm[a] * nrm[b] + nrm[a + 1] * nrm[b + 1] + nrm[a + 2] * nrm[b + 2];
}

function distance(pos, p, q) {
  const a = 3 * p, b = 3 * q;
  const x = pos[a] - pos[b], y = pos[a + 1] - pos[b + 1], z = pos[a + 2] - pos[b + 2];
  return Math.sqrt(x * x + y * y + z * z);
}

function edgeWeight({ pos, nrm }, p, q, step) {
  return (params.weightBase + params.normalWeight * Math.max(0, dot(nrm, p, q))) /
    (params.weightBase + distance(pos, p, q) / step);
}

function boundaryBridges({ width, pos, nrm, label }, boundary, radius) {
  const links = new Map(), buckets = new Map();
  if (!(radius > 0 && Number.isFinite(radius)) || !boundary.length) return links;
  const cell = (p, axis) => Math.floor(pos[3 * p + axis] / radius);
  const key = (x, y, z) => `${x},${y},${z}`;
  for (const p of boundary) {
    const k = key(cell(p, 0), cell(p, 1), cell(p, 2));
    if (!buckets.has(k)) buckets.set(k, []);
    buckets.get(k).push(p);
  }
  for (const p of boundary) {
    const cx = cell(p, 0), cy = cell(p, 1), cz = cell(p, 2);
    const px = p % width, py = Math.floor(p / width);
    let best = radius, nearest = -1;
    for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) for (let dz = -1; dz <= 1; dz++) {
      const bucket = buckets.get(key(cx + dx, cy + dy, cz + dz));
      if (!bucket) continue;
      for (const q of bucket) {
        if (p === q || label[p] !== label[q]) continue;
        if (Math.abs(q % width - px) <= params.uvExclusion &&
            Math.abs(Math.floor(q / width) - py) <= params.uvExclusion) continue;
        if (!(dot(nrm, p, q) >= params.bridgeDot)) continue;
        const d = distance(pos, p, q);
        if (d < best || (d === best && nearest >= 0 && q < nearest)) {
          best = d;
          nearest = q;
        }
      }
    }
    if (nearest < 0 || links.get(p)?.includes(nearest)) continue;
    if (!links.has(p)) links.set(p, []);
    if (!links.has(nearest)) links.set(nearest, []);
    links.get(p).push(nearest);
    links.get(nearest).push(p);
  }
  return links;
}

function buildGraph(guide, tolerance) {
  const step = tolerance / params.planeFactor;
  const { width, label, pos, nrm } = guide, n = label.length;
  const { linkX, linkY, texels } = atlasAdjacency(guide);
  const offsets = new Uint32Array(n + 1), boundary = [];
  for (const p of texels) {
    const degree = linkX[p] + (p % width ? linkX[p - 1] : 0) + linkY[p] + (p >= width ? linkY[p - width] : 0);
    offsets[p + 1] = degree;
    if (degree < 4 && finite3(pos, 3 * p) && finite3(nrm, 3 * p)) boundary.push(p);
  }
  const links = boundaryBridges(guide, boundary, params.radiusSteps * step);
  let crossEdges = 0;
  for (const p of boundary) {
    const count = links.get(p)?.length ?? 0;
    offsets[p + 1] += count;
    crossEdges += count;
  }
  for (let p = 0; p < n; p++) offsets[p + 1] += offsets[p];
  const neighbors = new Uint32Array(offsets[n]), weights = new Float64Array(offsets[n]), cross = new Uint8Array(offsets[n]);
  for (const p of texels) {
    let e = offsets[p];
    if (linkX[p]) neighbors[e++] = p + 1;
    if (p % width && linkX[p - 1]) neighbors[e++] = p - 1;
    if (linkY[p]) neighbors[e++] = p + width;
    if (p >= width && linkY[p - width]) neighbors[e++] = p - width;
    const bridges = links.get(p);
    if (bridges) for (const q of bridges) {
      cross[e] = 1;
      neighbors[e++] = q;
    }
    for (let i = offsets[p]; i < e; i++) {
      weights[i] = edgeWeight(guide, p, neighbors[i], step) * (cross[i] ? params.bridgeWeight : 1);
    }
  }
  return { offsets, neighbors, weights, cross, bridges: crossEdges / 2, step };
}

export function seamGraph(guide) {
  const tolerance = estimatePlaneTolerance(guide);
  return buildGraph(guide, tolerance);
}

function resolveGraph(graph, guide, tolerance) {
  if (graph === undefined) return buildGraph(guide, tolerance);
  if (!(graph?.offsets instanceof Uint32Array) || graph.offsets.length !== guide.label.length + 1) {
    throw new RangeError('graph 与引导尺寸不符');
  }
  return graph;
}

function grainKey(label, nrm, p) {
  const i = 3 * p;
  const octant = (nrm[i] >= 0 ? 1 : 0) | (nrm[i + 1] >= 0 ? 2 : 0) | (nrm[i + 2] >= 0 ? 4 : 0);
  return label[p] * params.octants + octant;
}

function grainLibrary(rgba, { label, nrm }, { offsets, neighbors }, src) {
  const library = new Map();
  for (let p = 0; p < label.length; p++) {
    if (src[p] !== p) continue;
    const key = grainKey(label, nrm, p);
    let bucket = library.get(key);
    if (bucket?.length === params.libraryMax) continue;
    let red = 0, green = 0, blue = 0, count = 0;
    for (let e = offsets[p]; e < offsets[p + 1]; e++) {
      const q = neighbors[e];
      if (src[q] !== q) continue;
      red += rgba[4 * q]; green += rgba[4 * q + 1]; blue += rgba[4 * q + 2];
      count++;
    }
    if (count < params.minGrainNeighbors) continue;
    if (!bucket) {
      bucket = [];
      library.set(key, bucket);
    }
    const limit = params.grainLimit;
    bucket.push([clamp(rgba[4 * p] - red / count, -limit, limit),
      clamp(rgba[4 * p + 1] - green / count, -limit, limit),
      clamp(rgba[4 * p + 2] - blue / count, -limit, limit)]);
  }
  return library;
}

export function fillUnseenTexels(rgba, guide, { graph } = {}) {
  const tolerance = estimatePlaneTolerance(guide);
  const { label, pos, nrm, width, height } = guide, n = label.length;
  check(rgba, Float32Array, 4 * n, 'rgba');
  graph = resolveGraph(graph, guide, tolerance);
  const { offsets, neighbors, weights, cross, step } = graph;
  const out = new Float32Array(rgba), src = new Int32Array(n).fill(-1), queue = new Uint32Array(n), holes = [];
  const means = new Map(), global = [0, 0, 0, 0];
  let tail = 0;
  for (let p = 0; p < n; p++) {
    if (!label[p]) continue;
    if (!hasColor(rgba, label, p)) {
      holes.push(p);
      continue;
    }
    src[p] = p;
    queue[tail++] = p;
    if (!means.has(label[p])) means.set(label[p], [0, 0, 0, 0]);
    const sum = means.get(label[p]);
    for (let c = 0; c < 3; c++) {
      sum[c] += rgba[4 * p + c];
      global[c] += rgba[4 * p + c];
    }
    sum[3]++; global[3]++;
  }
  if (!tail || !holes.length) return { rgba: out, filled: 0, bridged: 0, unreached: holes.length };
  for (const id of [...means.keys()].sort((a, b) => a - b)) {
    const mean = means.get(id);
    for (let c = 0; c < 3; c++) mean[c] /= mean[3];
  }
  for (let c = 0; c < 3; c++) global[c] /= global[3];

  // 所有观测先入队，随后追加的纹素按层、按邻接顺序取出。
  const hops = new Uint32Array(n), crossed = new Uint8Array(n);
  for (let head = 0; head < tail; head++) {
    const p = queue[head];
    for (let e = offsets[p]; e < offsets[p + 1]; e++) {
      const q = neighbors[e];
      if (src[q] >= 0) continue;
      src[q] = src[p]; hops[q] = hops[p] + 1; crossed[q] = crossed[p] | cross[e];
      queue[tail++] = q;
    }
  }
  let buf = new Float64Array(3 * n), bridged = 0, unreached = 0;
  for (let p = 0; p < n; p++) {
    if (!label[p]) continue;
    if (src[p] === p) {
      for (let c = 0; c < 3; c++) buf[3 * p + c] = rgba[4 * p + c];
      continue;
    }
    const mean = means.get(label[p]) ?? global;
    if (src[p] < 0) {
      unreached++;
      for (let c = 0; c < 3; c++) buf[3 * p + c] = mean[c];
    } else {
      bridged += crossed[p];
      const f = Math.min(params.fadeMax, hops[p] / params.fadeHops);
      for (let c = 0; c < 3; c++) buf[3 * p + c] = rgba[4 * src[p] + c] * (1 - f) + mean[c] * f;
    }
  }
  let next = buf.slice();
  const passes = clamp(Math.ceil(Math.max(width, height) / params.relaxScale), params.minPasses, params.maxPasses);
  for (let pass = 0; pass < passes; pass++) {
    for (const p of holes) {
      let red = 0, green = 0, blue = 0, ws = 0;
      for (let e = offsets[p]; e < offsets[p + 1]; e++) {
        const j = 3 * neighbors[e], w = weights[e];
        red += w * buf[j]; green += w * buf[j + 1]; blue += w * buf[j + 2]; ws += w;
      }
      if (ws > 0) {
        const mean = means.get(label[p]) ?? global, k = params.anchor;
        next[3 * p] = (red + k * mean[0]) / (ws + k);
        next[3 * p + 1] = (green + k * mean[1]) / (ws + k);
        next[3 * p + 2] = (blue + k * mean[2]) / (ws + k);
      }
    }
    [buf, next] = [next, buf];
  }
  const library = grainLibrary(rgba, guide, graph, src), inv = step < Infinity ? 1 / step : 0;
  for (const p of holes) {
    const i = 3 * p, bucket = library.get(grainKey(label, nrm, p));
    let grain;
    if (bucket && bucket.length >= params.libraryMin && finite3(pos, i)) {
      const h = Math.imul(Math.round(pos[i] * inv), params.hashX) ^
        Math.imul(Math.round(pos[i + 1] * inv), params.hashY) ^ Math.imul(Math.round(pos[i + 2] * inv), params.hashZ);
      grain = bucket[Math.floor(hashi(h) * bucket.length)];
    }
    for (let c = 0; c < 3; c++) out[4 * p + c] = clamp(buf[i + c] + (grain ? params.grainGain * grain[c] : 0), 0, 1);
    out[4 * p + 3] = 1;
  }
  return { rgba: out, filled: holes.length, bridged, unreached };
}

function toLinear(value) {
  const s = clamp(value, 0, 1);
  return s <= params.srgbThreshold ? s / params.slope : Math.pow((s + params.offset) / params.scale, params.gamma);
}

function toDisplay(value) {
  const l = clamp(value, 0, 1);
  return l <= params.linearThreshold ? params.slope * l : params.scale * Math.pow(l, 1 / params.gamma) - params.offset;
}

function applyGain(out, rgba, p, k) {
  if (k === 0) return;
  const gain = Math.exp(k);
  for (let i = 4 * p; i < 4 * p + 3; i++) out[i] = toDisplay(toLinear(rgba[i]) * gain);
}

function logLuminance(rgba, { label, pos, nrm }, needPosition) {
  const values = new Float64Array(label.length).fill(NaN);
  for (let p = 0; p < label.length; p++) {
    if (!hasColor(rgba, label, p) || !finite3(nrm, 3 * p) || (needPosition && !finite3(pos, 3 * p))) continue;
    const i = 4 * p;
    const y = params.red * toLinear(rgba[i]) + params.green * toLinear(rgba[i + 1]) + params.blue * toLinear(rgba[i + 2]);
    values[p] = Math.log(Math.max(params.minLuma, y));
  }
  return values;
}

function smoothEnvelope(env, { offsets, neighbors, weights }) {
  let next = env.slice();
  for (let pass = 0; pass < params.smoothPasses; pass++) {
    for (let p = 0; p < env.length; p++) {
      if (Number.isNaN(env[p])) continue;
      let s = params.selfWeight * env[p], ws = params.selfWeight;
      for (let e = offsets[p]; e < offsets[p + 1]; e++) {
        const value = env[neighbors[e]];
        if (Number.isNaN(value)) continue;
        s += weights[e] * value;
        ws += weights[e];
      }
      next[p] = s / ws;
    }
    [env, next] = [next, env];
  }
  return env;
}

function shadingSun(sun, strength) {
  if (!(strength >= 0 && strength <= 1)) throw new RangeError('strength 必须在 0 到 1 之间');
  const length = sun?.length === 3 && finite3(sun, 0)
    ? Math.sqrt(sun[0] * sun[0] + sun[1] * sun[1] + sun[2] * sun[2]) : NaN;
  if (!(length > 0 && Number.isFinite(length))) throw new RangeError('sun 必须是有限的非零向量');
  return [sun[0] / length, sun[1] / length, sun[2] / length];
}

function features(f, { pos, nrm }, p, sun, { lo, hi }) {
  const i = 3 * p, x = nrm[i], y = nrm[i + 1], z = nrm[i + 2];
  f[0] = 1;
  f[1] = Math.max(0, x * sun[0] + y * sun[1] + z * sun[2]);
  f[2] = x; f[3] = y; f[4] = z;
  f[5] = hi - lo > params.heightEpsilon ? (pos[i + 1] - lo) / (hi - lo) - params.heightCenter : 0;
}

function solveRidge(A, b) {
  const m = Array.from({ length: 6 }, (_, r) => {
    const row = new Float64Array(7);
    row.set(A.subarray(6 * r, 6 * r + 6));
    if (r > 0) row[r] += params.ridge;
    row[6] = b[r];
    return row;
  });
  for (let k = 0; k < 6; k++) {
    let pivot = k;
    for (let r = k + 1; r < 6; r++) if (Math.abs(m[r][k]) > Math.abs(m[pivot][k])) pivot = r;
    if (pivot !== k) [m[k], m[pivot]] = [m[pivot], m[k]];
    for (let r = k + 1; r < 6; r++) {
      const t = m[r][k] / m[k][k];
      for (let c = k; c <= 6; c++) m[r][c] -= t * m[k][c];
    }
  }
  const x = new Array(6);
  for (let r = 5; r >= 0; r--) {
    let sum = 0;
    for (let c = r + 1; c < 6; c++) sum += m[r][c] * x[c];
    x[r] = (m[r][6] - sum) / m[r][r];
  }
  return x;
}

export function removeBakedShading(rgba, guide, { graph, sun = params.sun, strength = params.strength } = {}) {
  const tolerance = estimatePlaneTolerance(guide);
  const { label, pos } = guide, n = label.length;
  check(rgba, Float32Array, 4 * n, 'rgba');
  const direction = shadingSun(sun, strength);
  graph = resolveGraph(graph, guide, tolerance);
  const env = smoothEnvelope(logLuminance(rgba, guide, true), graph);
  const groups = new Map();
  for (let p = 0; p < n; p++) {
    if (Number.isNaN(env[p])) continue;
    const id = label[p], y = pos[3 * p + 1];
    if (!groups.has(id)) groups.set(id, { lo: y, hi: y, A: new Float64Array(36), b: new Float64Array(6), count: 0, sumEnv: 0 });
    const group = groups.get(id);
    group.lo = Math.min(group.lo, y);
    group.hi = Math.max(group.hi, y);
  }
  const f = new Float64Array(6);
  for (let p = 0; p < n; p++) {
    if (Number.isNaN(env[p])) continue;
    const group = groups.get(label[p]), { A, b } = group;
    features(f, guide, p, direction, group);
    for (let r = 0; r < 6; r++) {
      for (let c = 0; c < 6; c++) A[6 * r + c] += f[r] * f[c];
      b[r] += f[r] * env[p];
    }
    group.count++;
    group.sumEnv += env[p];
  }
  const out = new Float32Array(rgba), parts = [];
  for (const id of [...groups.keys()].sort((a, b) => a - b)) {
    const group = groups.get(id), fitted = group.count >= params.fitMin;
    group.coefficients = fitted ? solveRidge(group.A, group.b) : null;
    group.meanEnv = group.sumEnv / group.count;
    parts.push({ label: id, samples: group.count, fitted, coefficients: group.coefficients });
  }
  if (strength === 0) return { rgba: out, parts };
  for (let p = 0; p < n; p++) {
    if (Number.isNaN(env[p])) continue;
    const group = groups.get(label[p]);
    if (!group.coefficients) continue;
    features(f, guide, p, direction, group);
    let pred = 0;
    for (let k = 0; k < 6; k++) pred += group.coefficients[k] * f[k];
    const corr = strength * ((pred - group.meanEnv) + params.flatten * (env[p] - pred));
    applyGain(out, rgba, p, -clamp(corr, -params.shadeLimit, params.shadeLimit));
  }
  return { rgba: out, parts };
}

function checkSharp(gate, amount) {
  if (!Number.isFinite(gate)) throw new RangeError('gate 必须是有限数');
  if (!(Number.isFinite(amount) && amount >= 0)) throw new RangeError('amount 必须是非负有限数');
}

export function sharpenImportant(rgba, guide, { graph, importance, mask, gate = params.gate, amount = params.amount } = {}) {
  const tolerance = estimatePlaneTolerance(guide);
  const { label, nrm } = guide, n = label.length;
  check(rgba, Float32Array, 4 * n, 'rgba');
  if (importance !== undefined) check(importance, Float32Array, n, 'importance');
  if (mask !== undefined) check(mask, Uint8Array, n, 'mask');
  checkSharp(gate, amount);
  graph = resolveGraph(graph, guide, tolerance);
  const out = new Float32Array(rgba);
  let sharpened = 0;
  if (amount === 0) return { rgba: out, sharpened };
  const logY = logLuminance(rgba, guide, false), { offsets, neighbors, weights } = graph;
  for (let p = 0; p < n; p++) {
    const imp = importance ? importance[p] : 1;
    if (Number.isNaN(logY[p]) || (mask && !mask[p]) || !(imp >= gate)) continue;
    let s = 0, ws = 0;
    for (let e = offsets[p]; e < offsets[p + 1]; e++) {
      const q = neighbors[e];
      if (Number.isNaN(logY[q]) || !(dot(nrm, p, q) >= params.sharpDot)) continue;
      const diff = logY[p] - logY[q], w = weights[e] * Math.exp(-Math.abs(diff) / params.rangeScale);
      s += w * diff; ws += w;
    }
    if (!(ws > 0)) continue;
    const boost = Math.min(params.boostMax, params.boostBase + (imp - gate) / Math.max(params.boostRange, 1 - gate));
    const corr = clamp(s / ws * amount * boost, -params.sharpLimit, params.sharpLimit);
    if (corr === 0) continue;
    applyGain(out, rgba, p, corr);
    sharpened++;
  }
  return { rgba: out, sharpened };
}

export function refineAtlas(rgba, guide, { importance, sun = params.sun, strength = params.strength,
  gate = params.gate, amount = params.amount } = {}) {
  const tolerance = estimatePlaneTolerance(guide);
  const { label } = guide, n = label.length;
  check(rgba, Float32Array, 4 * n, 'rgba');
  if (importance !== undefined) check(importance, Float32Array, n, 'importance');
  shadingSun(sun, strength);
  checkSharp(gate, amount);
  const graph = buildGraph(guide, tolerance), mask = new Uint8Array(n);
  let surface = 0, important = 0;
  for (let p = 0; p < n; p++) {
    if (!label[p]) continue;
    surface++;
    if (!importance || importance[p] >= gate) important++;
    mask[p] = hasColor(rgba, label, p);
  }
  const fill = fillUnseenTexels(rgba, guide, { graph });
  const shade = removeBakedShading(fill.rgba, guide, { graph, sun, strength });
  const sharp = sharpenImportant(shade.rgba, guide, { graph, importance, mask, gate, amount });
  return { rgba: sharp.rgba, filled: fill.filled, bridged: fill.bridged, unreached: fill.unreached,
    bridges: graph.bridges, parts: shade.parts, sharpened: sharp.sharpened, importantShare: surface ? important / surface : 0 };
}
