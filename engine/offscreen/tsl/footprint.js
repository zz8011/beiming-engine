// 北冥引擎 · 离屏出片 · 像素足迹带限、解析雅可比风场与 Beer-Lambert 透射率（TSL + JS 参考）。
// 提供三组确定性工具（支持 TSL 节点图构建与同公式纯 JS 参考校验，时间由调用方从整数帧 f 传入）：
//   1. 屏幕像素足迹与抗摩尔纹带限：projectedErrorPx / bandLimitAmplitude / footprintFade
//      （依据世界特征尺度、视角距离与视口分辨率算足迹，exp(-0.5 * (footprint * omega * 0.42)^2) 平滑压制高频，防慢推镜闪烁；零除零保护、严格正域）
//   2. 解析阵风响应与雅可比逆转置法线修正：windSample / windDeformPosition / windDeformNormal
//      （非均匀剪切形变下通过伴随/逆转置矩阵精确修正法线并安全归一）
//   3. 体积雾 / 水墨浓淡透射率与早停截断：beerLambertTransmittance（exp(-opticalDepth)，< 0.02 截断为 0）
//   另有工厂 footprintNodes(TSL) 与纯 JS 参考 *Ref 导出供无 GPU 数学与反事实测试使用。
//
// 数学配方改写自 gokayfem/glsl-studies@fbd8580b（MIT 许可）：
//   showcases/camera/fn-175-projectedErrorPx.glsl、common/wind.glsl、prompt.md
// 独立以 Three.js TSL 节点图与纯 JS 实现，不含 raw GLSL 字符串。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
// SPDX-FileCopyrightText: 2026 gokayfem (glsl-studies@fbd8580b, MIT)

export const FOOTPRINT_EPS = 1e-4;
export const BAND_LIMIT_SIGMA = 0.42;
export const BEER_LAMBERT_CUTOFF = 0.02;

const NORMAL_EPS = 1e-6;
const NODE_CACHE = new WeakMap();

function safeUnit3(v, fallback) {
  const x = Number(v?.[0] ?? 0);
  const y = Number(v?.[1] ?? 0);
  const z = Number(v?.[2] ?? 0);
  const len = Math.hypot(x, y, z);
  if (!Number.isFinite(len) || len <= NORMAL_EPS) return fallback;
  return [x / len, y / len, z / len];
}

function cross3(a, b) {
  return [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
}

function dot3(a, b) {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function windBasisRef(windDir) {
  const d = safeUnit3(windDir, [1, 0, 0]);
  const rawSide = cross3([0, 1, 0], d);
  const s = safeUnit3(rawSide, [0, 0, 1]);
  const kWave = [d[0] + s[0] * 0.35, d[1] + 0.45 + s[1] * 0.35, d[2] + s[2] * 0.35];
  const kGust = [d[0] * 0.7 - s[0] * 0.5, d[1] * 0.7 + 0.25 - s[1] * 0.5, d[2] * 0.7 - s[2] * 0.5];
  const a1 = [d[0], d[1] - 0.15, d[2]];
  const a2 = s;
  return { kWave, kGust, a1, a2 };
}

function windEvalRef(pos, time, windDir, strength, freq, speed, gust) {
  const p = [Number(pos[0]), Number(pos[1]), Number(pos[2])];
  const { kWave, kGust, a1, a2 } = windBasisRef(windDir);
  const k1 = freq;
  const k2 = freq * 1.63;
  const w1 = speed;
  const w2 = speed * 1.37;
  const phase1 = dot3(p, kWave) * k1 - time * w1;
  const phase2 = dot3(p, kGust) * k2 - time * w2;
  const phaseF = phase1 * 0.7 + phase2 * 0.5;

  const g = strength * (Math.sin(phase1) + gust * Math.sin(phase2));
  const f = strength * 0.35 * Math.cos(phaseF);
  const v = [
    a1[0] * g + a2[0] * f,
    a1[1] * g + a2[1] * f,
    a1[2] * g + a2[2] * f,
  ];

  const c1 = Math.cos(phase1) * k1;
  const c2 = gust * Math.cos(phase2) * k2;
  const gradG = [
    strength * (c1 * kWave[0] + c2 * kGust[0]),
    strength * (c1 * kWave[1] + c2 * kGust[1]),
    strength * (c1 * kWave[2] + c2 * kGust[2]),
  ];

  const sf = -strength * 0.35 * Math.sin(phaseF);
  const gradF = [
    sf * (0.7 * k1 * kWave[0] + 0.5 * k2 * kGust[0]),
    sf * (0.7 * k1 * kWave[1] + 0.5 * k2 * kGust[1]),
    sf * (0.7 * k1 * kWave[2] + 0.5 * k2 * kGust[2]),
  ];

  return { p, g, v, a1, a2, gradG, gradF };
}

// ── 纯 JS 确定性参考实现（与下方 TSL 节点逐项同式，供 CPU 验证与反事实负控） ────────────────────────

export function projectedErrorPxRef(worldScale, dist, viewportPx, tanHalfFov = 1) {
  const safeScale = Math.max(worldScale, 0);
  const safeVp = Math.max(viewportPx, 0);
  const safeDist = Math.max(dist, FOOTPRINT_EPS);
  const safeTan = Math.max(tanHalfFov, FOOTPRINT_EPS);
  return (safeScale * safeVp) / (2 * safeDist * safeTan);
}

export function bandLimitAmplitudeRef(footprint, omega, sigma = BAND_LIMIT_SIGMA) {
  const safeFootprint = Math.max(footprint, 0);
  const safeOmega = Math.max(omega, 0);
  const safeSigma = Math.max(sigma, 0);
  const x = safeFootprint * safeOmega * safeSigma;
  return Math.exp(-0.5 * x * x);
}

export function footprintFadeRef(worldScale, dist, viewportPx, omega, tanHalfFov = 1, sigma = BAND_LIMIT_SIGMA) {
  const safeScale = Math.max(worldScale, FOOTPRINT_EPS);
  const safeVp = Math.max(viewportPx, FOOTPRINT_EPS);
  const px = projectedErrorPxRef(safeScale, dist, safeVp, tanHalfFov);
  const footprint = 1 / Math.max(px, FOOTPRINT_EPS * 1e-2);
  return bandLimitAmplitudeRef(footprint, omega, sigma);
}

export function windSampleRef(pos, time = 0, windDir = [1, 0, 0], strength = 0.15, freq = 1.8, speed = 2.0, gust = 0.45) {
  const { v, g } = windEvalRef(pos, time, windDir, strength, freq, speed, gust);
  return [v[0], v[1], v[2], g];
}

export function windDeformPositionRef(pos, time = 0, windDir = [1, 0, 0], strength = 0.15, freq = 1.8, speed = 2.0, gust = 0.45, heightPivot = 0, heightScale = 1) {
  const { p, v } = windEvalRef(pos, time, windDir, strength, freq, speed, gust);
  const safeHeightScale = Math.max(heightScale, 0);
  const h = Math.max(p[1] - heightPivot, 0);
  const b = h * h * safeHeightScale;
  return [p[0] + v[0] * b, p[1] + v[1] * b, p[2] + v[2] * b];
}

export function windDeformNormalRef(pos, normal, time = 0, windDir = [1, 0, 0], strength = 0.15, freq = 1.8, speed = 2.0, gust = 0.45, heightPivot = 0, heightScale = 1) {
  const { v, a1, a2, gradG, gradF } = windEvalRef(pos, time, windDir, strength, freq, speed, gust);
  const safeHeightScale = Math.max(heightScale, 0);
  const h = Math.max(Number(pos[1]) - heightPivot, 0);
  const b = h * h * safeHeightScale;
  const dbdy = 2 * h * safeHeightScale;

  const dvdx = [a1[0] * gradG[0] + a2[0] * gradF[0], a1[1] * gradG[0] + a2[1] * gradF[0], a1[2] * gradG[0] + a2[2] * gradF[0]];
  const dvdy = [a1[0] * gradG[1] + a2[0] * gradF[1], a1[1] * gradG[1] + a2[1] * gradF[1], a1[2] * gradG[1] + a2[2] * gradF[1]];
  const dvdz = [a1[0] * gradG[2] + a2[0] * gradF[2], a1[1] * gradG[2] + a2[1] * gradF[2], a1[2] * gradG[2] + a2[2] * gradF[2]];

  const c0 = [1 + dvdx[0] * b, dvdx[1] * b, dvdx[2] * b];
  const c1 = [dvdy[0] * b + v[0] * dbdy, 1 + dvdy[1] * b + v[1] * dbdy, dvdy[2] * b + v[2] * dbdy];
  const c2 = [dvdz[0] * b, dvdz[1] * b, 1 + dvdz[2] * b];

  const cof0 = cross3(c1, c2);
  const cof1 = cross3(c2, c0);
  const cof2 = cross3(c0, c1);
  const det = dot3(c0, cof0);
  const orient = det < 0 ? -1 : 1;

  const nx = Number(normal[0]);
  const ny = Number(normal[1]);
  const nz = Number(normal[2]);
  const tx = (cof0[0] * nx + cof1[0] * ny + cof2[0] * nz) * orient;
  const ty = (cof0[1] * nx + cof1[1] * ny + cof2[1] * nz) * orient;
  const tz = (cof0[2] * nx + cof1[2] * ny + cof2[2] * nz) * orient;
  return safeUnit3([tx, ty, tz], safeUnit3(normal, [0, 1, 0]));
}

export function beerLambertTransmittanceRef(opticalDepth, cutoff = BEER_LAMBERT_CUTOFF) {
  const safeDepth = Math.max(opticalDepth, 0);
  const safeCutoff = Math.max(cutoff, 0);
  const t = Math.exp(-safeDepth);
  return t < safeCutoff ? 0 : t;
}

// ── Three.js WebGPU TSL 节点构建工厂 ──────────────────────────────────────────────────────────

export function footprintNodes(TSL) {
  if (NODE_CACHE.has(TSL)) return NODE_CACHE.get(TSL);

  const {
    Fn, float, vec3, vec4,
    exp, max, sin, cos, dot, cross, length, select,
  } = TSL;

  const safeNormalize = (v, fallback) => {
    const len = length(v);
    return select(len.greaterThan(NORMAL_EPS), v.div(len), fallback);
  };

  const windBasisNode = windDir => {
    const d = safeNormalize(windDir, vec3(1, 0, 0));
    const s = safeNormalize(cross(vec3(0, 1, 0), d), vec3(0, 0, 1));
    const kWave = d.add(vec3(0, 0.45, 0)).add(s.mul(0.35));
    const kGust = d.mul(0.7).add(vec3(0, 0.25, 0)).sub(s.mul(0.5));
    const a1 = d.add(vec3(0, -0.15, 0));
    const a2 = s;
    return { kWave, kGust, a1, a2 };
  };

  const windEvalNode = (pos, time, windDir, strength, freq, speed, gust) => {
    const { kWave, kGust, a1, a2 } = windBasisNode(windDir);
    const k1 = freq;
    const k2 = freq.mul(1.63);
    const w1 = speed;
    const w2 = speed.mul(1.37);
    const phase1 = dot(pos, kWave).mul(k1).sub(time.mul(w1));
    const phase2 = dot(pos, kGust).mul(k2).sub(time.mul(w2));
    const phaseF = phase1.mul(0.7).add(phase2.mul(0.5));

    const g = strength.mul(sin(phase1).add(gust.mul(sin(phase2))));
    const f = strength.mul(0.35).mul(cos(phaseF));
    const v = a1.mul(g).add(a2.mul(f));

    const c1 = cos(phase1).mul(k1);
    const c2 = gust.mul(cos(phase2)).mul(k2);
    const gradG = kWave.mul(c1).add(kGust.mul(c2)).mul(strength);
    const sf = strength.mul(-0.35).mul(sin(phaseF));
    const gradF = kWave.mul(k1.mul(0.7)).add(kGust.mul(k2.mul(0.5))).mul(sf);

    return { g, v, a1, a2, gradG, gradF };
  };

  const projectedErrorPxFn = Fn(([
    worldScale,
    dist,
    viewportPx,
    tanHalfFov = float(1),
  ]) => {
    const safeScale = max(float(worldScale), 0);
    const safeVp = max(float(viewportPx), 0);
    const safeDist = max(float(dist), FOOTPRINT_EPS);
    const safeTan = max(float(tanHalfFov), FOOTPRINT_EPS);
    return safeScale.mul(safeVp).div(safeDist.mul(safeTan).mul(2));
  });

  const bandLimitAmplitudeFn = Fn(([
    footprint,
    omega,
    sigma = float(BAND_LIMIT_SIGMA),
  ]) => {
    const safeFootprint = max(float(footprint), 0);
    const safeOmega = max(float(omega), 0);
    const safeSigma = max(float(sigma), 0);
    const x = safeFootprint.mul(safeOmega).mul(safeSigma);
    return exp(x.mul(x).mul(-0.5));
  });

  const footprintFadeFn = Fn(([
    worldScale,
    dist,
    viewportPx,
    omega,
    tanHalfFov = float(1),
    sigma = float(BAND_LIMIT_SIGMA),
  ]) => {
    const safeScale = max(float(worldScale), FOOTPRINT_EPS);
    const safeVp = max(float(viewportPx), FOOTPRINT_EPS);
    const px = projectedErrorPxFn(safeScale, dist, safeVp, tanHalfFov);
    const footprint = float(1).div(max(px, FOOTPRINT_EPS * 1e-2));
    return bandLimitAmplitudeFn(footprint, omega, sigma);
  });

  const windSampleFn = Fn(([
    pos,
    time = float(0),
    windDir = vec3(1, 0, 0),
    strength = float(0.15),
    freq = float(1.8),
    speed = float(2.0),
    gust = float(0.45),
  ]) => {
    const { g, v } = windEvalNode(
      vec3(pos), float(time), vec3(windDir), float(strength), float(freq), float(speed), float(gust),
    );
    return vec4(v, g);
  });

  const windDeformPositionFn = Fn(([
    pos,
    time = float(0),
    windDir = vec3(1, 0, 0),
    strength = float(0.15),
    freq = float(1.8),
    speed = float(2.0),
    gust = float(0.45),
    heightPivot = float(0),
    heightScale = float(1),
  ]) => {
    const p = vec3(pos);
    const { v } = windEvalNode(
      p, float(time), vec3(windDir), float(strength), float(freq), float(speed), float(gust),
    );
    const safeHeightScale = max(float(heightScale), 0);
    const h = max(p.y.sub(float(heightPivot)), 0);
    const b = h.mul(h).mul(safeHeightScale);
    return p.add(v.mul(b));
  });

  const windDeformNormalFn = Fn(([
    pos,
    normal,
    time = float(0),
    windDir = vec3(1, 0, 0),
    strength = float(0.15),
    freq = float(1.8),
    speed = float(2.0),
    gust = float(0.45),
    heightPivot = float(0),
    heightScale = float(1),
  ]) => {
    const p = vec3(pos);
    const n = vec3(normal);
    const { v, a1, a2, gradG, gradF } = windEvalNode(
      p, float(time), vec3(windDir), float(strength), float(freq), float(speed), float(gust),
    );
    const safeHeightScale = max(float(heightScale), 0);
    const h = max(p.y.sub(float(heightPivot)), 0);
    const b = h.mul(h).mul(safeHeightScale);
    const dbdy = h.mul(2).mul(safeHeightScale);

    const dvdx = a1.mul(gradG.x).add(a2.mul(gradF.x));
    const dvdy = a1.mul(gradG.y).add(a2.mul(gradF.y));
    const dvdz = a1.mul(gradG.z).add(a2.mul(gradF.z));

    const c0 = vec3(1, 0, 0).add(dvdx.mul(b));
    const c1 = vec3(0, 1, 0).add(dvdy.mul(b)).add(v.mul(dbdy));
    const c2 = vec3(0, 0, 1).add(dvdz.mul(b));

    const cof0 = cross(c1, c2);
    const cof1 = cross(c2, c0);
    const cof2 = cross(c0, c1);
    const det = dot(c0, cof0);
    const orient = select(det.lessThan(0), float(-1), float(1));

    const adjN = cof0.mul(n.x).add(cof1.mul(n.y)).add(cof2.mul(n.z)).mul(orient);
    const fallback = safeNormalize(n, vec3(0, 1, 0));
    return safeNormalize(adjN, fallback);
  });

  const beerLambertTransmittanceFn = Fn(([
    opticalDepth,
    cutoff = float(BEER_LAMBERT_CUTOFF),
  ]) => {
    const safeDepth = max(float(opticalDepth), 0);
    const safeCutoff = max(float(cutoff), 0);
    const t = exp(safeDepth.negate());
    return select(t.lessThan(safeCutoff), float(0), t);
  });

  const api = {
    projectedErrorPx: projectedErrorPxFn,
    bandLimitAmplitude: bandLimitAmplitudeFn,
    footprintFade: footprintFadeFn,
    windSample: windSampleFn,
    windDeformPosition: windDeformPositionFn,
    windDeformNormal: windDeformNormalFn,
    beerLambertTransmittance: beerLambertTransmittanceFn,
  };
  NODE_CACHE.set(TSL, api);
  return api;
}

export function projectedErrorPx(TSL, worldScale, dist, viewportPx, tanHalfFov) {
  return footprintNodes(TSL).projectedErrorPx(worldScale, dist, viewportPx, tanHalfFov);
}

export function bandLimitAmplitude(TSL, footprint, omega, sigma) {
  return footprintNodes(TSL).bandLimitAmplitude(footprint, omega, sigma);
}

export function footprintFade(TSL, worldScale, dist, viewportPx, omega, tanHalfFov, sigma) {
  return footprintNodes(TSL).footprintFade(worldScale, dist, viewportPx, omega, tanHalfFov, sigma);
}

export function windSample(TSL, pos, time, windDir, strength, freq, speed, gust) {
  return footprintNodes(TSL).windSample(pos, time, windDir, strength, freq, speed, gust);
}

export function windDeformPosition(TSL, pos, time, windDir, strength, freq, speed, gust, heightPivot, heightScale) {
  return footprintNodes(TSL).windDeformPosition(pos, time, windDir, strength, freq, speed, gust, heightPivot, heightScale);
}

export function windDeformNormal(TSL, pos, normal, time, windDir, strength, freq, speed, gust, heightPivot, heightScale) {
  return footprintNodes(TSL).windDeformNormal(pos, normal, time, windDir, strength, freq, speed, gust, heightPivot, heightScale);
}

export function beerLambertTransmittance(TSL, opticalDepth, cutoff) {
  return footprintNodes(TSL).beerLambertTransmittance(opticalDepth, cutoff);
}
