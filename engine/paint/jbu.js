// 北冥引擎 · 联合双边上采样：按世界坐标切平面、法线和面号，将图集中的低分辨率值放大。
//   estimatePlaneTolerance(lowGuide, { lowMask }?) → 相邻同面样本的中位步长 × 比例（米），无可比样本返回 Infinity。
//       着色器的 invTol2 = 1 / 容差²；容差要用和 CPU 同一份掩码来估，两边才一致。
//   jointBilateralUpsampleScalar(lowValues, lowGuide, fullGuide, { lowMask, planeTolerance } = {}) → { data, valid }。
//   jointBilateralUpsampleRgba(lowRgba, lowGuide, fullGuide, 同上选项) → { data, valid }，输入输出均为线性直通 RGBA。
//   引导含 width、height、pos、nrm、label；data 为 Float32Array，valid 为 Uint8Array，0 留给下游补洞。
//   输出一律按高分辨率引导的尺寸分配；低分辨率一侧为空时全部无效。自动估容差只看掩码内的样本；
//   位置不是有限数的低分辨率样本不参与。
//   JBU_ATLAS_GLSL → GLSL ES 3.00 函数字符串；jbuUpsample 读值、位置与法线纹理、UV、高分几何和容差平方倒数，
//       写出直通 RGBA，返回是否有效。拼入使用 highp float 和 highp int 的着色器。
//       纹理约定：位置纹理的 w 存面号，法线纹理的 w 存掩码（有效 1.0、无效 0.0，不是 0 到 255 的字节值），
//       uv 取高分辨率像素中心。
import { clamp } from '../core/math.js';
import { glf } from '../shade/util.glsl.js';

const limits = Object.freeze({
  minTotal: 1e-8, fallbackMinGeo: 1e-3, minAlpha: 1e-6, minNormalLen: 1e-6,
  tolFactor: 0.45, normalDotMin: 0.9,
});

function checkArray(array, length, Type, name) {
  if (!ArrayBuffer.isView(array) || array.length !== length || (Type && !(array instanceof Type))) {
    throw new RangeError(`${name} 的数组类型或长度与引导尺寸不符`);
  }
}

function checkGuide({ width, height, pos, nrm, label }) {
  if (!Number.isInteger(width) || width < 0 || !Number.isInteger(height) || height < 0) {
    throw new RangeError('引导宽高必须是非负整数');
  }
  const count = width * height;
  checkArray(pos, 3 * count, Float32Array, 'pos');
  checkArray(nrm, 3 * count, Float32Array, 'nrm');
  checkArray(label, count, Uint32Array, 'label');
  for (let i = 0; i < count; i++) {
    if (label[i] >= 16_777_216) throw new RangeError('面号必须小于 2^24');
  }
  return count;
}

function inverseLength(x, y, z) {
  const len = Math.sqrt(x * x + y * y + z * z);
  return len >= limits.minNormalLen ? 1 / len : 0;
}

function unitNormals(nrm) {
  const unit = new Float64Array(nrm.length);
  for (let i = 0; i < nrm.length; i += 3) {
    const x = nrm[i], y = nrm[i + 1], z = nrm[i + 2];
    const inv = inverseLength(x, y, z);
    unit[i] = x * inv;
    unit[i + 1] = y * inv;
    unit[i + 2] = z * inv;
  }
  return unit;
}

function planeTolerance({ width, height, pos, label }, unit, mask) {
  if (!label.length) return Infinity;
  const steps = new Float64Array((width - 1) * height + width * (height - 1));
  let count = 0;
  function record(a, b) {
    if (!label[a] || label[a] !== label[b] || (mask && !(mask[a] && mask[b]))) return;
    const i = 3 * a, j = 3 * b;
    const dot = unit[i] * unit[j] + unit[i + 1] * unit[j + 1] + unit[i + 2] * unit[j + 2];
    if (!(dot >= limits.normalDotMin)) return;
    const dx = pos[j] - pos[i], dy = pos[j + 1] - pos[i + 1], dz = pos[j + 2] - pos[i + 2];
    const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (d > 0 && d < Infinity) steps[count++] = d;
  }
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      if (x + 1 < width) record(i, i + 1);
      if (y + 1 < height) record(i, i + width);
    }
  }
  if (!count) return Infinity;
  steps.subarray(0, count).sort();
  return limits.tolFactor * steps[Math.floor(count / 2)];
}

export function estimatePlaneTolerance(lowGuide, { lowMask } = {}) {
  const count = checkGuide(lowGuide);
  if (lowMask !== undefined) checkArray(lowMask, count, Uint8Array, 'lowMask');
  return planeTolerance(lowGuide, unitNormals(lowGuide.nrm), lowMask);
}

function geoWeight(low, unit, mask, i, label, x, y, z, nx, ny, nz, invTol2) {
  if (low.label[i] !== label || (mask && !mask[i])) return 0;
  const p = 3 * i;
  const c = unit[p] * nx + unit[p + 1] * ny + unit[p + 2] * nz;
  if (!(c > 0)) return 0;
  const delta = (low.pos[p] - x) * nx + (low.pos[p + 1] - y) * ny + (low.pos[p + 2] - z) * nz;
  if (!Number.isFinite(delta)) return 0;
  const c2 = c * c, c4 = c2 * c2, c8 = c4 * c4;
  // 恰在切平面上的点深度权重为一，即便极小容差的平方倒数溢出。
  return delta === 0 || invTol2 === 0 ? c8 : Math.exp(-delta * delta * invTol2) * c8;
}

function upsample(values, low, full, channels, { lowMask, planeTolerance: tol }) {
  const lowCount = checkGuide(low), fullCount = checkGuide(full);
  const rgba = channels === 4;
  checkArray(values, channels * lowCount, rgba ? Float32Array : null, '低分辨率值');
  if (lowMask !== undefined) checkArray(lowMask, lowCount, Uint8Array, 'lowMask');
  if (tol !== undefined && !(typeof tol === 'number' && tol > 0)) throw new RangeError('planeTolerance 必须大于 0');

  const data = new Float32Array(channels * fullCount), valid = new Uint8Array(fullCount);
  if (!lowCount || !fullCount) return { data, valid };
  const unit = unitNormals(low.nrm);
  if (tol === undefined) tol = planeTolerance(low, unit, lowMask);
  const invTol2 = 1 / (tol * tol);
  const sx = low.width / full.width, sy = low.height / full.height;

  for (let fy = 0; fy < full.height; fy++) {
    const py = (fy + 0.5) * sy - 0.5, by = Math.floor(py), ay = py - by;
    for (let fx = 0; fx < full.width; fx++) {
      const f = fy * full.width + fx, label = full.label[f], h = 3 * f;
      if (!label) continue;
      const rx = full.nrm[h], ry = full.nrm[h + 1], rz = full.nrm[h + 2];
      const inv = inverseLength(rx, ry, rz);
      if (!inv) continue;
      const nx = rx * inv, ny = ry * inv, nz = rz * inv;
      const x = full.pos[h], y = full.pos[h + 1], z = full.pos[h + 2];
      const px = (fx + 0.5) * sx - 0.5, bx = Math.floor(px), ax = px - bx;
      const out = channels * f;
      let total = 0, alpha = 0, red = 0, green = 0, blue = 0;
      for (let j = 0; j <= 1; j++) {
        const row = clamp(by + j, 0, low.height - 1) * low.width;
        for (let i = 0; i <= 1; i++) {
          const p = row + clamp(bx + i, 0, low.width - 1);
          const spatial = (i ? ax : 1 - ax) * (j ? ay : 1 - ay);
          const w = spatial * geoWeight(low, unit, lowMask, p, label, x, y, z, nx, ny, nz, invTol2);
          if (!w) continue;
          total += w;
          if (rgba) {
            const k = 4 * p, wa = w * values[k + 3];
            alpha += wa;
            red += wa * values[k];
            green += wa * values[k + 1];
            blue += wa * values[k + 2];
          } else {
            red += w * Number(values[p]);
          }
        }
      }
      if (total >= limits.minTotal) {
        valid[f] = 1;
        if (rgba) {
          data[out + 3] = alpha / total;
          // 透明与否按混合后的不透明度判，不按权重和的绝对大小判。
          if (alpha >= limits.minAlpha * total) {
            data[out] = red / alpha;
            data[out + 1] = green / alpha;
            data[out + 2] = blue / alpha;
          }
        } else {
          data[out] = red / total;
        }
        continue;
      }

      let best = -1, bestGeo = limits.fallbackMinGeo, bestDist = Infinity;
      for (let j = -1; j <= 2; j++) {
        const qy = clamp(by + j, 0, low.height - 1), dy = qy - py;
        for (let i = -1; i <= 2; i++) {
          const qx = clamp(bx + i, 0, low.width - 1), dx = qx - px;
          const p = qy * low.width + qx;
          const g = geoWeight(low, unit, lowMask, p, label, x, y, z, nx, ny, nz, invTol2);
          const dist = dx * dx + dy * dy;
          if (g > bestGeo || (g === bestGeo && (dist < bestDist || (dist === bestDist && p < best)))) {
            best = p;
            bestGeo = g;
            bestDist = dist;
          }
        }
      }
      if (best >= 0) {
        valid[f] = 1;
        for (let c = 0; c < channels; c++) data[out + c] = Number(values[channels * best + c]);
      }
    }
  }
  return { data, valid };
}

export function jointBilateralUpsampleScalar(lowValues, lowGuide, fullGuide, options = {}) {
  return upsample(lowValues, lowGuide, fullGuide, 1, options);
}

export function jointBilateralUpsampleRgba(lowRgba, lowGuide, fullGuide, options = {}) {
  return upsample(lowRgba, lowGuide, fullGuide, 4, options);
}

export const JBU_ATLAS_GLSL = /* glsl */`
const float JBU_MIN_TOTAL = ${glf(limits.minTotal)};
const float JBU_FALLBACK_MIN_GEO = ${glf(limits.fallbackMinGeo)};
const float JBU_MIN_ALPHA = ${glf(limits.minAlpha)};
const float JBU_MIN_NORMAL_LEN = ${glf(limits.minNormalLen)};

float jbuGeo(highp sampler2D lowPos, highp sampler2D lowNrm, ivec2 q,
             vec3 fullPos, vec3 n, float label, float invTol2) {
  vec4 p = texelFetch(lowPos, q, 0), r = texelFetch(lowNrm, q, 0);
  if (p.w != label || r.w < 0.5 || length(r.xyz) < JBU_MIN_NORMAL_LEN) return 0.0;
  float c = max(0.0, dot(normalize(r.xyz), n));
  float c2 = c * c, c4 = c2 * c2, c8 = c4 * c4;
  float delta = dot(p.xyz - fullPos, n);
  return delta == 0.0 || invTol2 == 0.0 ? c8 : exp(-delta * delta * invTol2) * c8;
}

bool jbuUpsample(highp sampler2D lowValue, highp sampler2D lowPos, highp sampler2D lowNrm,
                 vec2 uv, vec3 fullPos, vec3 fullNrm, float fullLabel, float invTol2, out vec4 result) {
  result = vec4(0.0);
  if (fullLabel == 0.0 || length(fullNrm) < JBU_MIN_NORMAL_LEN) return false;
  ivec2 size = textureSize(lowPos, 0);
  if (any(lessThanEqual(size, ivec2(0)))) return false;
  vec3 n = normalize(fullNrm);
  vec2 p = uv * vec2(size) - 0.5, a = fract(p);
  ivec2 base = ivec2(floor(p));
  float total = 0.0, alpha = 0.0;
  vec3 rgb = vec3(0.0);
  for (int j = 0; j <= 1; ++j) {
    for (int i = 0; i <= 1; ++i) {
      ivec2 q = clamp(base + ivec2(i, j), ivec2(0), size - 1);
      float spatial = (i == 1 ? a.x : 1.0 - a.x) * (j == 1 ? a.y : 1.0 - a.y);
      float w = spatial * jbuGeo(lowPos, lowNrm, q, fullPos, n, fullLabel, invTol2);
      if (w == 0.0) continue;
      vec4 v = texelFetch(lowValue, q, 0);
      total += w;
      float wa = w * v.a;
      alpha += wa;
      rgb += wa * v.rgb;
    }
  }
  if (total >= JBU_MIN_TOTAL) {
    result = vec4(alpha >= JBU_MIN_ALPHA * total ? rgb / alpha : vec3(0.0), alpha / total);
    return true;
  }
  ivec2 best = ivec2(-1);
  float bestGeo = JBU_FALLBACK_MIN_GEO, bestDist = 0.0;
  for (int j = -1; j <= 2; ++j) {
    for (int i = -1; i <= 2; ++i) {
      ivec2 q = clamp(base + ivec2(i, j), ivec2(0), size - 1);
      float g = jbuGeo(lowPos, lowNrm, q, fullPos, n, fullLabel, invTol2);
      vec2 d = vec2(q) - p;
      float dist = dot(d, d);
      bool earlier = q.y < best.y || (q.y == best.y && q.x < best.x);
      if (g > bestGeo || (g == bestGeo && (best.x < 0 || dist < bestDist || (dist == bestDist && earlier)))) {
        best = q;
        bestGeo = g;
        bestDist = dist;
      }
    }
  }
  if (best.x < 0) return false;
  result = texelFetch(lowValue, best, 0);
  return true;
}
`;
