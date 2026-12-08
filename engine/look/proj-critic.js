// 北冥引擎 · 多视角投射评估，按表面纹素计算质量分并定位补画区域。
//   multiViewConsistency(views, guide) 从颜色、可信度和表面引导求重叠纹素的误差、一致性、占比与计数。
//   surfaceDetail(views, cams, guide) 从可见视角及相机投影求逐纹素最佳像素密度和上中位数。
//   bakedShading(rgba, guide, sunDir?) 从贴图、法线与光向求部件内明暗相关和受光背光亮度差。
//   frameArtifacts(frames) 从各帧的八位 RGBA 与宽高求裁切像素占比和死平块占比。
//   repairBoxes(cls, guide) 从缺画或低清分类和表面位置求场景半径与最多四个世界坐标修复框。
//   critiqueProjection({ views, cams, guide, atlas, seams, gate?, frames? }, thresholds?) 返回分数、判定、分项、指标、阈值、修复框与动作。
//   projectionRecord({ gate, critic, validation? }) 从判定、评分及可选复核结果提取可序列化的摘要。
//   DEFAULT_THRESHOLDS 为冻结的默认质量阈值；PROJECTION_RECORD_VERSION 为摘要格式版本。
export const DEFAULT_THRESHOLDS = Object.freeze({
  minCoverage: 0.88, minPxPerM: 42, maxSeamRatio: 1.35, minConsistency: 0.86, maxBakedShading: 0.28,
});
export const PROJECTION_RECORD_VERSION = 1;

const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
const positiveInt = x => Number.isInteger(x) && x > 0;
const finiteVec3 = v => v?.length === 3 && Number.isFinite(v[0]) && Number.isFinite(v[1]) && Number.isFinite(v[2]);
const luminance = (r, g, b) => 0.2126 * r + 0.7152 * g + 0.0722 * b;

function checkArray(value, type, size, name) {
  if (!(value instanceof type) || value.length !== size) {
    throw new RangeError(`${name} 的数组类型或长度与尺寸不符`);
  }
}

function checkGuide(guide) {
  if (!positiveInt(guide?.width) || !positiveInt(guide.height)) throw new RangeError('引导宽高必须是正整数');
  const n = guide.width * guide.height;
  checkArray(guide.pos, Float32Array, 3 * n, 'guide.pos');
  checkArray(guide.nrm, Float32Array, 3 * n, 'guide.nrm');
  checkArray(guide.label, Uint32Array, n, 'guide.label');
  return n;
}

function checkViews(views, n) {
  if (!Array.isArray(views)) throw new RangeError('views 必须是数组');
  for (let k = 0; k < views.length; k++) {
    checkArray(views[k]?.rgba, Float32Array, 4 * n, `views[${k}].rgba`);
    checkArray(views[k]?.trust, Float32Array, n, `views[${k}].trust`);
  }
}

const visible = (view, p) => view.trust[p] > 0 && view.rgba[4 * p + 3] > 0;

function variance(sum, sumSq, weight) {
  const mean = sum / weight;
  return Math.max(0, sumSq / weight - mean * mean);
}

export function multiViewConsistency(views, guide) {
  const n = checkGuide(guide);
  checkViews(views, n);
  let covered = 0, overlapTexels = 0, totalVariance = 0, totalWeight = 0;
  for (let p = 0; p < n; p++) {
    if (!guide.label[p]) continue;
    covered++;
    let count = 0, weight = 0, sr = 0, sg = 0, sb = 0, rr = 0, gg = 0, bb = 0;
    for (const view of views) {
      if (!visible(view, p)) continue;
      const w = view.trust[p], i = 4 * p;
      const r = view.rgba[i], g = view.rgba[i + 1], b = view.rgba[i + 2];
      sr += w * r; sg += w * g; sb += w * b;
      rr += w * r * r; gg += w * g * g; bb += w * b * b;
      weight += w;
      count++;
    }
    if (count < 2 || weight <= 1e-6) continue;
    const vs = (variance(sr, rr, weight) + variance(sg, gg, weight) + variance(sb, bb, weight)) / 3;
    totalVariance += weight * vs;
    totalWeight += weight;
    overlapTexels++;
  }
  const rmse = totalWeight ? Math.sqrt(totalVariance / totalWeight) : 0;
  return { rmse, consistency: clamp(1 - rmse, 0, 1), overlapShare: covered ? overlapTexels / covered : 0, overlapTexels, covered };
}

export function surfaceDetail(views, cams, guide) {
  const n = checkGuide(guide);
  checkViews(views, n);
  if (!Array.isArray(cams) || cams.length !== views.length) throw new RangeError('cams 的个数必须与视角数相同');
  for (let k = 0; k < cams.length; k++) {
    const c = cams[k];
    if (!finiteVec3(c?.position) || !finiteVec3(c.dir) || !Number.isFinite(c.tanHalf) || c.tanHalf <= 0 || !positiveInt(c.height)) {
      throw new RangeError(`cams[${k}] 需要 position、dir、tanHalf > 0 和正整数 height`);
    }
  }
  const best = new Float64Array(n), samples = [], { pos, label } = guide;
  for (let p = 0; p < n; p++) {
    if (!label[p]) continue;
    const i = 3 * p, x = pos[i], y = pos[i + 1], z = pos[i + 2];
    for (let k = 0; k < views.length; k++) {
      if (!visible(views[k], p)) continue;
      const { position, dir, tanHalf, height } = cams[k];
      const zc = (x - position[0]) * dir[0] + (y - position[1]) * dir[1] + (z - position[2]) * dir[2];
      if (zc > 0) best[p] = Math.max(best[p], height / (2 * tanHalf * zc));
    }
    if (best[p] > 0) samples.push(p);
  }
  samples.sort((a, b) => best[a] - best[b] || a - b);
  return { best, pxPerM: samples.length ? best[samples[Math.floor(samples.length / 2)]] : 0 };
}

const linear = c => c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);

export function bakedShading(rgba, guide, sunDir = [0.45, 0.78, 0.43]) {
  const n = checkGuide(guide);
  checkArray(rgba, Float32Array, 4 * n, 'rgba');
  if (!finiteVec3(sunDir)) throw new RangeError('sunDir 必须是三个有限数');
  // 先按最大分量缩放，任意非零有限方向都能归一化。
  const scale = Math.max(Math.abs(sunDir[0]), Math.abs(sunDir[1]), Math.abs(sunDir[2]));
  if (!scale) throw new RangeError('sunDir 不能是零向量');
  const x = sunDir[0] / scale, y = sunDir[1] / scale, z = sunDir[2] / scale;
  const len = Math.sqrt(x * x + y * y + z * z), sx = x / len, sy = y / len, sz = z / len;
  const { label, nrm } = guide, parts = new Map();
  const logY = new Float64Array(n), irr = new Float64Array(n);
  for (let p = 0; p < n; p++) {
    const j = 4 * p, i = 3 * p;
    if (!label[p] || !(rgba[j + 3] >= 0.5)) continue;
    const Y = Math.max(1e-4, luminance(linear(rgba[j]), linear(rgba[j + 1]), linear(rgba[j + 2])));
    const ndl = Math.max(0, nrm[i] * sx + nrm[i + 1] * sy + nrm[i + 2] * sz);
    logY[p] = Math.log(Y);
    irr[p] = 0.7 * ndl + 0.3 * (0.5 + 0.5 * nrm[i + 1]);
    let s = parts.get(label[p]);
    if (!s) {
      s = { count: 0, sumY: 0, sumI: 0, lit: 0, litY: 0, dark: 0, darkY: 0, yy: 0, ii: 0, yi: 0 };
      parts.set(label[p], s);
    }
    s.count++;
    s.sumY += logY[p]; s.sumI += irr[p];
    if (ndl >= 0.35) { s.lit++; s.litY += Y; }
    if (ndl <= 0.08) { s.dark++; s.darkY += Y; }
  }
  for (let p = 0; p < n; p++) {
    if (!label[p] || !(rgba[4 * p + 3] >= 0.5)) continue;
    const s = parts.get(label[p]);
    const dy = logY[p] - s.sumY / s.count, di = irr[p] - s.sumI / s.count;
    s.yy += dy * dy; s.ii += di * di; s.yi += dy * di;
  }
  let correlation = 0, corrCount = 0, spread = 0, spreadCount = 0;
  for (const key of [...parts.keys()].sort((a, b) => a - b)) {
    const s = parts.get(key);
    if (s.count >= 16 && s.ii / s.count > 0.004 && s.yy > 1e-8) {
      correlation += s.count * (Math.abs(s.yi) / Math.sqrt(s.yy * s.ii));
      corrCount += s.count;
    }
    if (s.lit >= 8 && s.dark >= 8) {
      const lit = s.litY / s.lit, dark = s.darkY / s.dark, mean = (lit + dark) / 2;
      if (mean > 1e-4) {
        spread += (s.lit + s.dark) * (Math.abs(lit - dark) / mean);
        spreadCount += s.lit + s.dark;
      }
    }
  }
  return { correlation: corrCount ? correlation / corrCount : 0, directionalSpread: spreadCount ? spread / spreadCount : 0 };
}

export function frameArtifacts(frames) {
  if (!Array.isArray(frames)) throw new RangeError('frames 必须是数组');
  let pixels = 0, clipped = 0, blocks = 0, flat = 0;
  for (let k = 0; k < frames.length; k++) {
    const { data, width, height } = frames[k] ?? {};
    if (!positiveInt(width) || !positiveInt(height) || !(data instanceof Uint8Array || data instanceof Uint8ClampedArray)
        || data.length !== 4 * width * height) {
      throw new RangeError(`frames[${k}] 需要正整数宽高和长度为 4·宽·高 的 8 位 RGBA`);
    }
    for (let i = 0; i < data.length; i += 4) {
      if (data[i + 3] < 16) continue;
      pixels++;
      const max = Math.max(data[i], data[i + 1], data[i + 2]);
      if (max >= 253 || max <= 2) clipped++;
    }
    for (let by = 1; by < Math.floor(height / 8) - 1; by++) {
      for (let bx = 1; bx < Math.floor(width / 8) - 1; bx++) {
        let sum = 0, sumSq = 0, saturation = 0;
        for (let dy = 0; dy < 8; dy++) {
          let i = 4 * ((by * 8 + dy) * width + bx * 8);
          for (let dx = 0; dx < 8; dx++, i += 4) {
            const r = data[i], g = data[i + 1], b = data[i + 2];
            const Y = luminance(r, g, b) / 255;
            sum += Y; sumSq += Y * Y;
            saturation += (Math.max(r, g, b) - Math.min(r, g, b)) / 255;
          }
        }
        blocks++;
        if (variance(sum, sumSq, 64) < 1.2e-5 && saturation / 64 < 0.02) flat++;
      }
    }
  }
  return { clippedShare: pixels ? clipped / pixels : 0, flatBlockShare: blocks ? flat / blocks : 0 };
}

function makeBox(members, cls, { pos, nrm, label }, sceneRadius) {
  const texels = members.length, center = [0, 0, 0], normal = [0, 0, 0];
  let unpainted = 0;
  for (const p of members) {
    if (cls[p] === 1) unpainted++;
    for (let c = 0; c < 3; c++) {
      center[c] += pos[3 * p + c]; normal[c] += nrm[3 * p + c];
    }
  }
  const len = Math.sqrt(normal[0] * normal[0] + normal[1] * normal[1] + normal[2] * normal[2]);
  for (let c = 0; c < 3; c++) {
    center[c] /= texels;
    if (len) normal[c] /= len;
  }
  let nearestSq = Infinity, farthestSq = 0, part = 0;
  for (const p of members) {
    const i = 3 * p, x = pos[i] - center[0], y = pos[i + 1] - center[1], z = pos[i + 2] - center[2];
    const d2 = x * x + y * y + z * z;
    farthestSq = Math.max(farthestSq, d2);
    if (d2 < nearestSq) { nearestSq = d2; part = label[p] - 1; }
  }
  const radius = Math.sqrt(farthestSq), half = Math.min(1.6, Math.max(0.15 * sceneRadius, 1.25 * radius));
  return {
    center, half, min: center.map(v => v - half), max: center.map(v => v + half),
    radius, normal, texels, part, reason: 2 * unpainted >= texels ? 'unpainted' : 'low-detail',
  };
}

export function repairBoxes(cls, guide) {
  const n = checkGuide(guide);
  checkArray(cls, Uint8Array, n, 'cls');
  const { pos, nrm, label } = guide, groups = new Map();
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  for (let p = 0; p < n; p++) {
    if (cls[p] > 2) throw new RangeError('cls 的数组类型或长度与尺寸不符');
    if (!label[p]) continue;
    const i = 3 * p;
    for (let c = 0; c < 3; c++) {
      min[c] = Math.min(min[c], pos[i + c]);
      max[c] = Math.max(max[c], pos[i + c]);
    }
    if (!cls[p]) continue;
    const key = `${Math.floor(pos[i] / 2.8)},${Math.floor(pos[i + 1] / 2.8)},${Math.floor(pos[i + 2] / 2.8)},` +
      `${Math.round(nrm[i])},${Math.round(nrm[i + 1])},${Math.round(nrm[i + 2])}`;
    const members = groups.get(key);
    if (members) members.push(p);
    else groups.set(key, [p]);
  }
  if (min[0] === Infinity) return { sceneRadius: 0, boxes: [] };
  const x = max[0] - min[0], y = max[1] - min[1], z = max[2] - min[2];
  const sceneRadius = Math.sqrt(x * x + y * y + z * z) / 2;
  const largest = [...groups.values()].sort((a, b) => b.length - a.length || a[0] - b[0]).slice(0, 4);
  return { sceneRadius, boxes: largest.map(m => makeBox(m, cls, guide, sceneRadius)) };
}

export function critiqueProjection({ views, cams, guide, atlas, seams, gate = null, frames = [] }, thresholds = {}) {
  const n = checkGuide(guide), th = { ...DEFAULT_THRESHOLDS, ...thresholds };
  for (const key of Reflect.ownKeys(th)) {
    if (!Object.hasOwn(DEFAULT_THRESHOLDS, key) || !Number.isFinite(th[key]) || th[key] < 0) {
      throw new RangeError(`无效的阈值 ${String(key)}`);
    }
  }
  checkArray(atlas, Float32Array, 4 * n, 'atlas');
  if (!Number.isFinite(seams?.contrast) || !Number.isInteger(seams.edges)) throw new RangeError('seams 需要 contrast 和 edges');
  const mv = multiViewConsistency(views, guide), det = surfaceDetail(views, cams, guide);
  const baked = bakedShading(atlas, guide), art = frameArtifacts(frames);
  const cls = new Uint8Array(n), byPart = new Map();
  let covered = 0, painted = 0;
  for (let p = 0; p < n; p++) {
    if (!guide.label[p]) continue;
    covered++;
    const part = guide.label[p] - 1;
    let s = byPart.get(part);
    if (!s) { s = { part, count: 0, missing: 0 }; byPart.set(part, s); }
    s.count++;
    if (atlas[4 * p + 3] > 0) {
      painted++;
      if (det.best[p] < th.minPxPerM) cls[p] = 2;
    } else {
      s.missing++;
      cls[p] = 1;
    }
  }
  const coverage = covered ? painted / covered : 0, { sceneRadius, boxes } = repairBoxes(cls, guide);
  const outliers = gate ? gate.outlierViews : [], partOutliers = gate ? gate.dropViewParts : [];
  const seamPart = clamp(1 - Math.max(0, seams.contrast - 1.05) / 1.5, 0, 1);
  const mvPart = clamp(mv.consistency / Math.max(0.1, th.minConsistency), 0, 1);
  const parts = {
    coverage: 35 * Math.min(1, coverage / Math.max(0.01, th.minCoverage)),
    detail: 20 * Math.min(1, det.pxPerM / Math.max(1, th.minPxPerM)),
    seams: 25 * (0.55 * seamPart + 0.45 * mvPart),
    fidelity: 20 * Math.max(0, 1 - Math.max(0, baked.correlation - 0.15) * 0.8 - art.clippedShare * 0.8
      - Math.min(0.45, 0.07 * partOutliers.length)),
  };
  const score = clamp(parts.coverage + parts.detail + parts.seams + parts.fidelity, 0, 100);
  const lowCov = coverage < th.minCoverage, lowDetail = det.pxPerM < th.minPxPerM;
  const highBaked = baked.correlation > th.maxBakedShading, actions = [];
  if (outliers.length || partOutliers.length) {
    actions.push({
      op: 'consolidate', reason: `离群视角 ${outliers.length} 个、离群（视角，部件）${partOutliers.length} 对，降权后重新整合`,
      params: { dropViews: [...outliers], dropViewParts: partOutliers.map(({ view, part }) => ({ view, part })) },
    });
  }
  if (lowCov || lowDetail) {
    const topUp = clamp(Math.ceil(Math.max(0, th.minCoverage - coverage) * 16) + (lowDetail ? 2 : 0), 2, 12);
    const reason = lowCov ? `已绘制表面 ${(coverage * 100).toFixed(1)}%，低于 ${Math.round(th.minCoverage * 100)}%`
      : `表面清晰度 ${det.pxPerM.toFixed(1)} 像素/米，低于 ${th.minPxPerM}`;
    actions.push({ op: 'topUp', reason, params: { views: topUp, targets: boxes.slice(0, 2) } });
  }
  if (lowCov) {
    // 入选部件的「未绘制比例 × 个数」就是未绘制数，用整数比较可保留并列次序。
    const targets = [...byPart.values()].filter(s => s.count > 24 && s.count < 0.25 * covered && s.missing / s.count >= 0.35)
      .sort((a, b) => b.missing - a.missing || a.part - b.part).slice(0, 3).map(s => s.part);
    if (targets.length) actions.push({ op: 'parts', reason: `部件 ${targets.join('、')} 超过 35% 未绘制`, params: { parts: targets } });
  }
  if (highBaked) {
    actions.push({ op: 'uvRefine', reason: `烘进贴图的明暗相关 ${baked.correlation.toFixed(2)}，高于 ${th.maxBakedShading}`, params: {} });
  }
  const needsRepair = lowCov || lowDetail || highBaked || (seams.edges > 20 && seams.contrast > th.maxSeamRatio)
    || (mv.overlapShare > 0.05 && mv.consistency < th.minConsistency) || gate?.decision === 'retry' || gate?.decision === 'escalate';
  const metrics = {
    coverage, pxPerM: det.pxPerM, consistency: mv.consistency, rmse: mv.rmse, overlapShare: mv.overlapShare,
    seamContrast: seams.contrast, seamEdges: seams.edges, bakedShading: baked.correlation, directionalSpread: baked.directionalSpread,
    ...art, outlierViews: [...outliers], partOutliers: partOutliers.length, sceneRadius,
  };
  return { score, verdict: needsRepair ? 'needs-repair' : 'pass', parts, metrics, thresholds: th, repairBoxes: boxes, actions };
}

export function projectionRecord({ gate, critic, validation = null }) {
  if (!Array.isArray(gate?.views)) throw new RangeError('gate 需要 gateProjection 的返回值');
  if (!Number.isFinite(critic?.score)) throw new RangeError('critic 需要 critiqueProjection 的返回值');
  return {
    version: PROJECTION_RECORD_VERSION,
    gate: {
      decision: gate.decision, outlierViews: [...gate.outlierViews],
      views: gate.views.map(({ view, decision, observed, carved, masked, dropShare, badParts }) =>
        ({ view, decision, observed, carved, masked, dropShare, badParts: [...badParts] })),
    },
    critic: {
      score: critic.score, verdict: critic.verdict, parts: { ...critic.parts },
      metrics: { ...critic.metrics, outlierViews: [...critic.metrics.outlierViews] },
      actions: critic.actions.map(({ op, reason }) => ({ op, reason })),
    },
    validation: validation === null ? null : {
      support: validation.support, mae: validation.mae, lowBandMae: validation.lowBandMae, highBandMae: validation.highBandMae,
      highBandCorrelation: validation.highBandCorrelation,
      parts: validation.parts.map(({ part, samples, support, mae }) => ({ part, samples, support, mae })),
    },
  };
}
