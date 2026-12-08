// 北冥引擎 · 多视角表面颜色复核
//   surfaceLowPass(color, label, width, height, radius = 3) → Float64Array(3·width·height)
//     输入逐行 RGBA、部件标签和窗口半径，返回同标签邻域的 RGB 均值，背景为零。
//   crossViewAgreement(frames, { stride, margin, minCos, radius } = {}) → 全片、parts、pairs 的统计
//     每帧含宽高、颜色、世界位置、视距、法线、标签、列主序视图投影矩阵和眼点。
//     按步长采样，以边距和正对余弦筛选表面，返回匹配数、可比数、覆盖率及分频颜色误差和细节相关系数。

export function surfaceLowPass(color, label, width, height, radius = 3) {
  if (!Number.isInteger(radius) || radius < 0) throw new RangeError('radius 必须是非负整数');
  const low = new Float64Array(3 * width * height);
  for (let y = 0; y < height; y++) {
    const top = Math.max(0, y - radius), bottom = Math.min(height - 1, y + radius);
    for (let x = 0; x < width; x++) {
      const p = y * width + x, id = label[p];
      if (id === 0) continue;
      const left = Math.max(0, x - radius), right = Math.min(width - 1, x + radius);
      let r = 0, g = 0, b = 0, count = 0;
      for (let row = top; row <= bottom; row++) {
        const end = row * width + right;
        for (let q = row * width + left; q <= end; q++) {
          if (label[q] !== id) continue;
          r += color[4 * q];
          g += color[4 * q + 1];
          b += color[4 * q + 2];
          count++;
        }
      }
      low[3 * p] = r / count;
      low[3 * p + 1] = g / count;
      low[3 * p + 2] = b / count;
    }
  }
  return low;
}

function finiteVector(v, length) {
  if (v?.length !== length) return false;
  for (let i = 0; i < length; i++) if (!Number.isFinite(v[i])) return false;
  return true;
}

function checkFrame(frame, k) {
  const { width, height } = frame ?? {};
  if (!Number.isInteger(width) || width < 1 || !Number.isInteger(height) || height < 1) {
    throw new RangeError(`frames[${k}] 宽高必须是正整数`);
  }
  const n = width * height;
  for (const [name, type, size] of [
    ['color', Float32Array, 4 * n], ['pos', Float32Array, 3 * n], ['dist', Float32Array, n],
    ['nrm', Float32Array, 3 * n], ['label', Uint32Array, n],
  ]) {
    if (!(frame[name] instanceof type) || frame[name].length !== size) {
      throw new RangeError(`frames[${k}].${name} 的数组类型或长度与尺寸不符`);
    }
  }
  if (!finiteVector(frame.viewProj, 16)) throw new RangeError(`frames[${k}].viewProj 必须是 16 个有限数`);
  if (!finiteVector(frame.eye, 3)) throw new RangeError(`frames[${k}].eye 必须是 3 个有限数`);
}

function surfaceMask({ width, height, label, dist, eye, pos, nrm }, margin, minCos) {
  const mask = new Uint8Array(width * height);
  const offsets = [-margin, margin, -width * margin, width * margin];
  for (let y = margin; y < height - margin; y++) {
    for (let x = margin; x < width - margin; x++) {
      const p = y * width + x, id = label[p], d = dist[p];
      if (!id || !(d > 0)) continue;
      const tolerance = 0.06 * d + 0.03;
      if (!offsets.every(offset => label[p + offset] === id && Math.abs(dist[p + offset] - d) <= tolerance)) continue;
      const i = 3 * p, dx = eye[0] - pos[i], dy = eye[1] - pos[i + 1], dz = eye[2] - pos[i + 2];
      const length = Math.sqrt(dx * dx + dy * dy + dz * dz);
      const dot = nrm[i] * dx + nrm[i + 1] * dy + nrm[i + 2] * dz;
      if (dot / length >= minCos) mask[p] = 1;
    }
  }
  return mask;
}

function matchPixel(b, x, y, z, label) {
  const { viewProj: m, width, height, pos } = b;
  const w = m[3] * x + m[7] * y + m[11] * z + m[15];
  if (!(w > 0)) return -1;
  const nx = (m[0] * x + m[4] * y + m[8] * z + m[12]) / w;
  const ny = (m[1] * x + m[5] * y + m[9] * z + m[13]) / w;
  const nz = (m[2] * x + m[6] * y + m[10] * z + m[14]) / w;
  if (!(Math.abs(nx) < 1 && Math.abs(ny) < 1 && Math.abs(nz) <= 1)) return -1;
  const bx = Math.min(width - 1, Math.floor((nx * 0.5 + 0.5) * width));
  const by = Math.min(height - 1, Math.floor((0.5 - ny * 0.5) * height));
  const q = by * width + bx;
  if (!b.mask[q] || b.label[q] !== label) return -1;
  const dx = x - pos[3 * q], dy = y - pos[3 * q + 1], dz = z - pos[3 * q + 2];
  return Math.sqrt(dx * dx + dy * dy + dz * dz) <= 0.015 + 0.008 * b.dist[q] ? q : -1;
}

function accumulator() {
  return { eligible: 0, samples: 0, error: 0, lowError: 0, highError: 0, a: 0, b: 0, aa: 0, bb: 0, ab: 0 };
}

function addSample(groups, a, p, b, q) {
  let error = 0, lowError = 0, highError = 0;
  for (let c = 0; c < 3; c++) {
    const ca = a.color[4 * p + c] * 255, cb = b.color[4 * q + c] * 255;
    const la = a.low[3 * p + c] * 255, lb = b.low[3 * q + c] * 255;
    const ha = ca - la, hb = cb - lb;
    error += Math.abs(ca - cb);
    lowError += Math.abs(la - lb);
    highError += Math.abs(ha - hb);
    for (const group of groups) {
      group.a += ha;
      group.b += hb;
      group.aa += ha * ha;
      group.bb += hb * hb;
      group.ab += ha * hb;
    }
  }
  for (const group of groups) {
    group.samples++;
    group.error += error / 3;
    group.lowError += lowError / 3;
    group.highError += highError / 3;
  }
}

function summarize(s) {
  const { eligible, samples } = s;
  let highBandCorrelation = null;
  if (samples >= 20) {
    const m = 3 * samples, a = s.a / m, b = s.b / m;
    const va = s.aa / m - a * a, vb = s.bb / m - b * b;
    if (va > 1e-6 && vb > 1e-6) highBandCorrelation = (s.ab / m - a * b) / Math.sqrt(va * vb);
  }
  return {
    eligible, support: eligible ? samples / eligible : 0, samples,
    mae: samples ? s.error / samples : 0,
    lowBandMae: samples ? s.lowError / samples : 0,
    highBandMae: samples ? s.highError / samples : 0, highBandCorrelation,
  };
}

export function crossViewAgreement(frames, { stride = 2, margin = 2, minCos = 0.15, radius = 3 } = {}) {
  if (!Array.isArray(frames) || frames.length < 2) throw new RangeError('至少需要两帧');
  for (let k = 0; k < frames.length; k++) checkFrame(frames[k], k);
  if (!Number.isInteger(stride) || stride < 1) throw new RangeError('stride 必须是正整数');
  if (!Number.isInteger(margin) || margin < 1) throw new RangeError('margin 必须是正整数');
  if (!Number.isFinite(minCos) || minCos < 0 || minCos > 1) throw new RangeError('minCos 必须在 0 到 1 之间');

  const views = frames.map(f => ({
    ...f, low: surfaceLowPass(f.color, f.label, f.width, f.height, radius), mask: surfaceMask(f, margin, minCos),
  }));
  const total = accumulator(), byPart = new Map(), pairs = [];
  for (const [from, a] of views.entries()) {
    for (const [to, b] of views.entries()) {
      if (from === to) continue;
      const pair = accumulator();
      for (let y = 0; y < a.height; y += stride) {
        for (let x = 0; x < a.width; x += stride) {
          const p = y * a.width + x;
          if (!a.mask[p]) continue;
          const label = a.label[p], part = label - 1;
          if (!byPart.has(part)) byPart.set(part, accumulator());
          const group = byPart.get(part);
          total.eligible++;
          pair.eligible++;
          group.eligible++;
          const q = matchPixel(b, a.pos[3 * p], a.pos[3 * p + 1], a.pos[3 * p + 2], label);
          if (q >= 0) addSample([total, group, pair], a, p, b, q);
        }
      }
      pairs.push({ from, to, ...summarize(pair) });
    }
  }
  const parts = [...byPart.keys()].sort((a, b) => a - b).map(part => ({ part, ...summarize(byPart.get(part)) }));
  return { ...summarize(total), parts, pairs };
}
