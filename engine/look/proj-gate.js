// 北冥引擎 · 多视角投射放行判定，按方向拟合与部件共识评估贴图观测。
//   fitSurfelShConsistency(views, eyes, guide, { stride, shReg }?) → 各视角残差、上中位数、
//       总体均方根、离群视角与面元数。eyes 是与视角对应的世界空间眼点，误差以 0–255 码值计。
//   detectViewPartConsensusOutliers(views, guide, { outlierRatio, minRmse, minTexels }?)
//       → { dropViewParts, dropViews, partConsistency }，按纹素重叠观测计算部件误差。
//   applyGateWeights(views, { dropViews, dropViewParts }, guide) → 降权后的观测数组。
//   gateProjection(views, eyes, guide, { attempt, maxRetries, protectHero }?) → 整批与逐视角判定、
//       离群视角与部件、溢色统计、两项检测结果及降权观测 weighted。
//   guide 提供宽高、位置、法线和部件标签，views 提供显示编码 RGBA、可信度和轮廓内部度。
//   retry 的视角换种子重画一次，将 attempt 加 1 后再判。escalate 时停止重画，按 weighted
//   整合并将结论交给人。weighted 可直接交给 consolidateAtlasViews，它再清溢色时会跳过已清零的观测。
import { carveSilhouetteBleed } from '../paint/consolidate.js';

function checkArray(array, type, length, name) {
  if (!(array instanceof type) || array.length !== length) {
    throw new RangeError(name + ' 的数组类型或长度与尺寸不符');
  }
}

function checkInputs(views, guide) {
  const { width, height } = guide ?? {};
  if (!Number.isInteger(width) || width < 1 || !Number.isInteger(height) || height < 1) {
    throw new RangeError('引导宽高必须是正整数');
  }
  const n = width * height;
  checkArray(guide.pos, Float32Array, 3 * n, 'guide.pos');
  checkArray(guide.nrm, Float32Array, 3 * n, 'guide.nrm');
  checkArray(guide.label, Uint32Array, n, 'guide.label');
  for (let k = 0; k < views.length; k++) {
    checkArray(views[k]?.rgba, Float32Array, 4 * n, 'views[' + k + '].rgba');
    checkArray(views[k]?.trust, Float32Array, n, 'views[' + k + '].trust');
  }
}

const seen = (view, p) => view.trust[p] > 0 && view.rgba[4 * p + 3] > 0;
const ascending = (a, b) => a - b;

function normalDot(nrm, i, j) {
  return nrm[i] * nrm[j] + nrm[i + 1] * nrm[j + 1] + nrm[i + 2] * nrm[j + 2];
}

function distanceSquared(pos, i, j) {
  const x = pos[i] - pos[j], y = pos[i + 1] - pos[j + 1], z = pos[i + 2] - pos[j + 2];
  return x * x + y * y + z * z;
}

function texelStep({ width, height, label, nrm, pos }) {
  let sum = 0, count = 0;
  for (let y = 0; y < height; y++) for (let x = 0; x + 1 < width; x++) {
    const p = y * width + x, i = 3 * p;
    if (label[p] && label[p] === label[p + 1] && normalDot(nrm, i, i + 3) >= 0.8) {
      sum += Math.sqrt(distanceSquared(pos, i, i + 3));
      count++;
    }
  }
  return count ? sum / count : 0;
}

function anchorAt({ width, height, label }, x, y, stride) {
  const half = Math.floor(stride / 2);
  const center = Math.min(height - 1, y + half) * width + Math.min(width - 1, x + half);
  if (label[center]) return center;
  for (let j = y; j < Math.min(y + stride, height); j++) {
    for (let i = x; i < Math.min(x + stride, width); i++) {
      const p = j * width + i;
      if (label[p]) return p;
    }
  }
  return -1;
}

function setDirection(basis, eye, pos, i) {
  const x = eye[0] - pos[i], y = eye[1] - pos[i + 1], z = eye[2] - pos[i + 2];
  const length = Math.sqrt(x * x + y * y + z * z);
  // 零向量除以 1 后仍是零向量。
  const divisor = length || 1;
  basis[1] = x / divisor;
  basis[2] = y / divisor;
  basis[3] = z / divisor;
}

// 四列系数和三个颜色右端放在同一增广矩阵，共用主元与行消元。
function solveColors(system) {
  const m = system.slice(), k = new Float64Array(12);
  for (let col = 0; col < 4; col++) {
    let pivot = col;
    for (let row = col + 1; row < 4; row++) {
      if (Math.abs(m[7 * row + col]) > Math.abs(m[7 * pivot + col])) pivot = row;
    }
    const top = 7 * col;
    if (Math.abs(m[7 * pivot + col]) < 1e-10) continue;
    if (pivot !== col) for (let j = col; j < 7; j++) {
      const tmp = m[top + j];
      m[top + j] = m[7 * pivot + j];
      m[7 * pivot + j] = tmp;
    }
    for (let row = col + 1; row < 4; row++) {
      const start = 7 * row, factor = m[start + col] / m[top + col];
      for (let j = col; j < 7; j++) m[start + j] -= factor * m[top + j];
    }
  }
  for (let row = 3; row >= 0; row--) {
    const start = 7 * row, diag = m[start + row];
    if (Math.abs(diag) <= 1e-10) continue;
    for (let c = 0; c < 3; c++) {
      let rhs = m[start + 4 + c];
      for (let j = row + 1; j < 4; j++) rhs -= m[start + j] * k[3 * j + c];
      k[3 * row + c] = rhs / diag;
    }
  }
  for (let c = 0; c < 3; c++) k[c] = Math.min(255, Math.max(0, k[c]));
  return k;
}

function fitAnchor(views, eyes, guide, anchor, stride, radius2, shReg) {
  const { width, height, pos, nrm, label } = guide;
  const ay = Math.floor(anchor / width), ax = anchor - ay * width;
  const system = new Float64Array(4 * 7), basis = [1, 0, 0, 0];
  let total = 0;
  for (let y = Math.max(0, ay - stride); y <= Math.min(height - 1, ay + stride); y++) {
    for (let x = Math.max(0, ax - stride); x <= Math.min(width - 1, ax + stride); x++) {
      const p = y * width + x, i = 3 * p;
      if (label[p] !== label[anchor] || !(normalDot(nrm, i, 3 * anchor) >= 0.85)) continue;
      const d2 = distanceSquared(pos, i, 3 * anchor);
      if (!(d2 < radius2 || d2 === 0)) continue;
      const falloff = d2 === 0 ? 1 : 1 - d2 / radius2, ws = falloff * falloff;
      for (let v = 0; v < views.length; v++) {
        const view = views[v];
        if (!seen(view, p)) continue;
        const w = view.trust[p] * ws, rgba = view.rgba, pixel = 4 * p;
        const r = 255 * rgba[pixel], g = 255 * rgba[pixel + 1], b = 255 * rgba[pixel + 2];
        setDirection(basis, eyes[v], pos, i);
        for (let row = 0; row < 4; row++) {
          const t = w * basis[row], start = 7 * row;
          system[start] += t;
          system[start + 1] += t * basis[1];
          system[start + 2] += t * basis[2];
          system[start + 3] += t * basis[3];
          system[start + 4] += t * r;
          system[start + 5] += t * g;
          system[start + 6] += t * b;
        }
        total += w;
      }
    }
  }
  if (total <= 0) return null;
  system[0] += 1e-6;
  const reg = shReg * Math.max(total, 1e-3);
  for (let row = 1; row < 4; row++) system[7 * row + row] += reg;
  return solveColors(system);
}

export function fitSurfelShConsistency(views, eyes, guide, { stride = 2, shReg = 0.35 } = {}) {
  checkInputs(views, guide);
  if (!Array.isArray(eyes) || eyes.length !== views.length) throw new RangeError('eyes 的个数必须与视角数相同');
  for (let v = 0; v < eyes.length; v++) {
    const e = eyes[v];
    if (e?.length !== 3 || !Number.isFinite(e[0]) || !Number.isFinite(e[1]) || !Number.isFinite(e[2])) {
      throw new RangeError('eyes[' + v + '] 必须是三个有限数');
    }
  }
  if (!Number.isInteger(stride) || stride < 1 || stride > 64) throw new RangeError('无效的面元步长');
  if (!Number.isFinite(shReg) || shReg < 0) throw new RangeError('无效的方向项正则系数');
  const radius = 2 * stride * texelStep(guide), surfels = [];
  for (let y = 0; y < guide.height; y += stride) for (let x = 0; x < guide.width; x += stride) {
    const anchor = anchorAt(guide, x, y, stride);
    if (anchor < 0) continue;
    const k = fitAnchor(views, eyes, guide, anchor, stride, radius * radius, shReg);
    if (k) surfels.push({ anchor, k });
  }

  const basis = [1, 0, 0, 0], perViewRmse = [], outlierViews = [];
  let total = 0, count = 0;
  for (let v = 0; v < views.length; v++) {
    let sum = 0, observed = 0;
    for (const { anchor, k } of surfels) {
      if (!seen(views[v], anchor)) continue;
      setDirection(basis, eyes[v], guide.pos, 3 * anchor);
      let error = 0;
      for (let c = 0; c < 3; c++) {
        const prediction = k[c] + k[3 + c] * basis[1] + k[6 + c] * basis[2] + k[9 + c] * basis[3];
        const diff = prediction - 255 * views[v].rgba[4 * anchor + c];
        error += diff * diff;
      }
      sum += error / 3;
      total += error / 3;
      observed++;
    }
    perViewRmse.push(observed ? Math.sqrt(sum / observed) : null);
    count += observed;
  }
  const sorted = perViewRmse.filter(value => value !== null).sort(ascending);
  const medianRmse = sorted[Math.floor(sorted.length / 2)] ?? null;
  for (let v = 0; v < perViewRmse.length; v++) {
    if (medianRmse > 0.5 && perViewRmse[v] > 1.75 * medianRmse + 4) outlierViews.push(v);
  }
  return { perViewRmse, medianRmse, meanRmse: count ? Math.sqrt(total / count) : null, outlierViews, surfels: surfels.length };
}

function median(values) {
  values.sort(ascending);
  const mid = Math.floor(values.length / 2);
  return (values[Math.ceil(values.length / 2) - 1] + values[mid]) / 2;
}

const emptyStats = () => ({ error: 0, weight: 0, texels: 0 });

function accumulate(stats, error, weight) {
  stats.error += weight * error;
  stats.weight += weight;
  stats.texels++;
}

function collectPartErrors(views, label) {
  const parts = new Map(), visible = [], colors = [], consensus = [0, 0, 0];
  for (let p = 0; p < label.length; p++) {
    if (!label[p]) continue;
    visible.length = 0;
    for (let v = 0; v < views.length; v++) if (seen(views[v], p)) visible.push(v);
    if (visible.length < 2) continue;
    const part = label[p] - 1, pixel = 4 * p;
    if (!parts.has(part)) parts.set(part, { total: emptyStats(), byView: views.map(emptyStats) });
    const { total, byView } = parts.get(part);
    colors.length = visible.length;
    for (let c = 0; c < 3; c++) {
      for (let j = 0; j < visible.length; j++) colors[j] = 255 * views[visible[j]].rgba[pixel + c];
      consensus[c] = colors.length === 2 ? 0.6 * colors[0] + 0.4 * colors[1] : median(colors);
    }
    for (const v of visible) {
      const { rgba, trust } = views[v];
      let error = 0;
      for (let c = 0; c < 3; c++) {
        const diff = 255 * rgba[pixel + c] - consensus[c];
        error += diff * diff;
      }
      accumulate(byView[v], error / 3, trust[p]);
      accumulate(total, error / 3, trust[p]);
    }
  }
  return parts;
}

export function detectViewPartConsensusOutliers(views, guide, { outlierRatio = 1.45, minRmse = 22, minTexels = 24 } = {}) {
  checkInputs(views, guide);
  if (!Number.isFinite(outlierRatio) || outlierRatio < 1) throw new RangeError('无效的离群倍数');
  if (!Number.isFinite(minRmse) || minRmse < 0) throw new RangeError('无效的最小离群误差');
  if (!Number.isInteger(minTexels) || minTexels < 1) throw new RangeError('无效的最少纹素数');
  const parts = collectPartErrors(views, guide.label);
  const participating = views.map(() => 0), bad = views.map(() => 0);
  const dropViewParts = [], dropViews = [], partConsistency = [];
  const enough = s => s.texels >= minTexels && s.weight > 1e-6;
  const worstFirst = (a, b) => b.rmse - a.rmse || a.view - b.view || a.part - b.part;
  for (const part of [...parts.keys()].sort(ascending)) {
    const { total, byView } = parts.get(part);
    if (enough(total)) {
      partConsistency.push({ part, meanRmse: Math.sqrt(total.error / total.weight), overlapTexels: total.texels });
    }
    const entries = [];
    for (let view = 0; view < views.length; view++) {
      const s = byView[view];
      if (!enough(s)) continue;
      participating[view]++;
      entries.push({ view, part, rmse: Math.sqrt(s.error / s.weight), texels: s.texels });
    }
    if (entries.length < 3) continue;
    const med = Math.max(8, median(entries.map(e => e.rmse)));
    const maxDrop = Math.max(1, Math.floor((entries.length - 1) / 3));
    const candidates = entries.filter(e => e.rmse >= minRmse && e.rmse / med >= outlierRatio * (e.view === 0 ? 1.35 : 1));
    for (const e of candidates.sort(worstFirst).slice(0, maxDrop)) {
      dropViewParts.push({ ...e, ratio: e.rmse / med });
      bad[e.view]++;
    }
  }
  for (let v = 1; v < views.length; v++) {
    if (bad[v] >= 2 && bad[v] / participating[v] >= 0.5) dropViews.push(v);
  }
  dropViewParts.sort(worstFirst);
  partConsistency.sort((a, b) => b.meanRmse - a.meanRmse || a.part - b.part);
  return { dropViewParts, dropViews, partConsistency };
}

export function applyGateWeights(views, { dropViews = [], dropViewParts = [] }, guide) {
  checkInputs(views, guide);
  const weighted = views.slice();
  function checkView(v) {
    if (!Number.isInteger(v) || v < 0 || v >= views.length) throw new RangeError('降权的视角号超出范围');
  }
  function writableTrust(v) {
    if (weighted[v] === views[v]) weighted[v] = { ...views[v], trust: views[v].trust.slice() };
    return weighted[v].trust;
  }
  for (const v of dropViews) {
    checkView(v);
    const trust = writableTrust(v);
    for (let p = 0; p < trust.length; p++) trust[p] *= 0.05;
  }
  for (const { view, part } of dropViewParts) {
    checkView(view);
    for (let p = 0; p < guide.label.length; p++) {
      if (guide.label[p] === part + 1) writableTrust(view)[p] *= 0.02;
    }
  }
  return weighted;
}

export function gateProjection(views, eyes, guide, { attempt = 0, maxRetries = 1, protectHero = false } = {}) {
  checkInputs(views, guide);
  if (!Number.isInteger(attempt) || attempt < 0) throw new RangeError('attempt 必须是非负整数');
  if (!Number.isInteger(maxRetries) || maxRetries < 0) throw new RangeError('maxRetries 必须是非负整数');
  const { views: clean, mask, texels, observations } = carveSilhouetteBleed(views, guide, { protectHero });
  const sh = fitSurfelShConsistency(clean, eyes, guide, { stride: Math.max(2, Math.round(guide.width / 64)) });
  const consensus = detectViewPartConsensusOutliers(clean, guide);
  const { dropViewParts } = consensus;
  const outliers = new Set([...sh.outlierViews, ...consensus.dropViews]);
  const outlierViews = [...outliers].sort(ascending);
  const weighted = applyGateWeights(clean, { dropViews: outlierViews, dropViewParts }, guide);
  const severity = ['accept', 'mask_parts', 'retry', 'escalate'];
  let decision = 'accept';
  const reports = views.map((view, v) => {
    const parts = new Set(dropViewParts.filter(e => e.view === v).map(e => e.part));
    let observed = 0, carved = 0, masked = 0;
    for (let p = 0; p < guide.label.length; p++) {
      if (!guide.label[p] || !seen(view, p)) continue;
      observed++;
      if (clean[v].trust[p] === 0) carved++;
      else if (parts.has(guide.label[p] - 1)) masked++;
    }
    const dropShare = observed ? (carved + masked) / observed : 0;
    let verdict = parts.size ? 'mask_parts' : 'accept';
    if (outliers.has(v) || dropShare >= 0.48) verdict = attempt < maxRetries ? 'retry' : 'escalate';
    if (severity.indexOf(verdict) > severity.indexOf(decision)) decision = verdict;
    return { view: v, decision: verdict, observed, carved, masked, dropShare, badParts: [...parts].sort(ascending) };
  });
  return { decision, views: reports, outlierViews, dropViewParts, bleed: { mask, texels, observations }, sh, consensus, weighted };
}
