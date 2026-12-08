// 北冥引擎 · 环境穹顶：从画面中的天空提取按仰角变化的显示编码色。
//   skyGradient(shots, { clearance1024, minSamples }?)：输入视角、画面和物体掩码，返回
//       { colours, filledBins, samples }（32 档 RGB、有效档数与每档样本数），缺少天空时返回 null。
//   envDomeImage(gradient, { height }?)：把有效渐变变为 { width: 1, height, rgba }，第 0 行朝下。
//   const img = envDomeImage(skyGradient(shots));  // 已有有效天空时
//   const tex = new THREE.DataTexture(img.rgba, img.width, img.height);
//   tex.colorSpace = THREE.SRGBColorSpace; tex.magFilter = tex.minFilter = THREE.LinearFilter; tex.needsUpdate = true;
//   group.add(domePlate(tex, order, R, 0, 2 * Math.PI, -Math.PI / 2, Math.PI / 2));
import { chamferDistance } from '../paint/consolidate.js';
import { clamp, lerp, ss } from '../core/math.js';

const BINS = 32;
const LOW = 0.15;
const HIGH = Math.PI / 2;

function accumulate(shot, clearance1024, sum, samples) {
  const { image, solid, view } = shot ?? {};
  const { width, height, rgba } = image ?? {};
  if (!Number.isInteger(width) || width <= 0 || !Number.isInteger(height) || height <= 0 ||
      !(rgba instanceof Float32Array) || rgba.length !== 4 * width * height ||
      !(solid instanceof Uint8Array) || solid.length !== width * height) {
    throw new RangeError('画面、物体掩码与宽高不符');
  }
  const { dir, tanHalf, aspect } = view ?? {};
  const dx = dir?.[0], dy = dir?.[1], dz = dir?.[2];
  if (dir?.length !== 3 || ![dx, dy, dz].every(Number.isFinite) ||
      Math.abs(Math.hypot(dx, dy, dz) - 1) >= 1e-6 ||
      !Number.isFinite(tanHalf) || tanHalf <= 0 || !Number.isFinite(aspect) || aspect <= 0) {
    throw new RangeError('无效的视角');
  }
  const h = Math.sqrt(dx * dx + dz * dz);
  const upY = h < 1e-9 ? -dz : h;
  const dist = chamferDistance(solid, width, height);
  const clearance = clearance1024 * width / 1024;
  for (let y = 0; y < height; y += 2) {
    const vy = (1 - (y + 0.5) / height * 2) * tanHalf;
    for (let x = 0; x < width; x += 2) {
      const i = y * width + x, p = 4 * i;
      if (solid[i] || dist[i] < clearance) continue;
      if (rgba[p] === 0 && rgba[p + 1] === 0 && rgba[p + 2] === 0 && rgba[p + 3] === 0) continue;
      const vx = ((x + 0.5) / width * 2 - 1) * tanHalf * aspect;
      const sine = (dy + vy * upY) / Math.sqrt(1 + vx * vx + vy * vy);
      const e = Math.asin(clamp(sine, -1, 1));
      if (e < LOW) continue;
      const b = Math.round((e - LOW) / (HIGH - LOW) * (BINS - 1));
      for (let c = 0; c < 3; c++) sum[3 * b + c] += rgba[p + c];
      samples[b]++;
    }
  }
}

export function skyGradient(shots, { clearance1024 = 48, minSamples = 50 } = {}) {
  if (!Array.isArray(shots)) throw new RangeError('画面、物体掩码与宽高不符');
  const sum = new Float64Array(3 * BINS), samples = new Float64Array(BINS);
  for (const shot of shots) accumulate(shot, clearance1024, sum, samples);

  const valid = [];
  for (let b = 0; b < BINS; b++) {
    if (samples[b] === 0 || !(samples[b] > minSamples)) continue;
    valid.push(b);
    for (let c = 0; c < 3; c++) sum[3 * b + c] /= samples[b];
  }
  if (valid.length === 0) return null;

  let next = 0;
  for (let b = 0; b < BINS; b++) {
    if (b === valid[next]) { next++; continue; }
    const lo = valid[Math.max(0, next - 1)], hi = valid[Math.min(valid.length - 1, next)];
    const t = hi === lo ? 0 : (b - lo) / (hi - lo);
    for (let c = 0; c < 3; c++) sum[3 * b + c] = lerp(sum[3 * lo + c], sum[3 * hi + c], t);
  }
  const colours = new Float32Array(3 * BINS);
  for (let b = 0; b < BINS; b++) {
    const lo = Math.max(0, b - 2), hi = Math.min(BINS - 1, b + 2);
    for (let c = 0; c < 3; c++) {
      let total = 0;
      for (let i = lo; i <= hi; i++) total += sum[3 * i + c];
      colours[3 * b + c] = total / (hi - lo + 1);
    }
  }
  return { colours, filledBins: valid.length, samples };
}

export function envDomeImage(gradient, { height = 256 } = {}) {
  if (!Number.isInteger(height) || height < 2 || height > 4096) throw new RangeError('无效的穹顶图高度');
  const colours = gradient?.colours;
  if (!(colours instanceof Float32Array) || colours.length !== 3 * BINS) throw new RangeError('无效的天空渐变');
  function at(t, c) {
    const b = Math.floor(t), next = Math.min(BINS - 1, b + 1);
    return lerp(colours[3 * b + c], colours[3 * next + c], t - b);
  }
  const haze = [0, 1, 2].map(c => lerp(at(10.7, c), 1, 0.25));
  const rgba = new Uint8Array(4 * height);
  for (let y = 0; y < height; y++) {
    const e = -HIGH + (y + 0.5) / height * Math.PI;
    const t = clamp((e - LOW) / (HIGH - LOW)) * (BINS - 1), k = ss((e + 0.08) / (LOW + 0.08));
    for (let c = 0; c < 3; c++) rgba[4 * y + c] = Math.round(255 * clamp(lerp(haze[c], at(t, c), k)));
    rgba[4 * y + 3] = 255;
  }
  return { width: 1, height, rgba };
}
