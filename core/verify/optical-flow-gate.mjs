// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
// 真像素光流 MotionTaste 与防静止/Ken Burns 塌缩硬闸（纯 JS 确定性块匹配 + 全局仿射残差，Fail-Closed，零重型依赖）。

export const OPTICAL_FLOW_GATE_CODES = Object.freeze({
  INVALID_INPUT: 'OPTICAL_FLOW_INVALID_INPUT', INSUFFICIENT_FRAMES: 'OPTICAL_FLOW_INSUFFICIENT_FRAMES',
  CORRUPT_FRAME: 'OPTICAL_FLOW_CORRUPT_FRAME', ENV_UNAVAILABLE: 'OPTICAL_FLOW_ENV_UNAVAILABLE',
  STALE_REPORT: 'OPTICAL_FLOW_STALE_REPORT', STATIC_COLLAPSE: 'OPTICAL_FLOW_STATIC_COLLAPSE',
  LOW_ACTIVE_RATIO: 'OPTICAL_FLOW_LOW_ACTIVE_RATIO', KEN_BURNS_COLLAPSE: 'OPTICAL_FLOW_KEN_BURNS_COLLAPSE',
  ADVISORY_OVERRIDE_FORBIDDEN: 'OPTICAL_FLOW_ADVISORY_OVERRIDE_FORBIDDEN',
});

export const DEFAULT_OPTICAL_FLOW_THRESHOLDS = Object.freeze({
  minFlowPx: 0.75, minActiveRatio: 0.08, minNonAffineResidual: 0.35,
  activePixelThresholdPx: 0.5, blockSize: 8, searchRadius: 6, step: 4, minPatchVariance: 16,
});

const isFin = (v) => typeof v === 'number' && Number.isFinite(v);
const round = (v, d = 4) => Math.round(v * 10 ** d) / 10 ** d;
const failResult = (errorCode, message, { metrics = null, advisory = null } = {}) => Object.freeze({
  status: 'FAIL',
  hardGate: Object.freeze({ verdict: 'fail', errorCode, reasons: Object.freeze([message]), metrics }),
  ...(advisory !== null ? { advisory } : {}),
});

function validateOpticalFlowConfig(cfg, width = null, height = null) {
  const bad = (message) => ({ ok: false, errorCode: OPTICAL_FLOW_GATE_CODES.INVALID_INPUT, message });
  if (!Number.isSafeInteger(cfg.step) || cfg.step < 1) return bad(`invalid threshold step: ${String(cfg.step)}`);
  if (!Number.isSafeInteger(cfg.blockSize) || cfg.blockSize < 2) return bad(`invalid threshold blockSize: ${String(cfg.blockSize)}`);
  if (!Number.isSafeInteger(cfg.searchRadius) || cfg.searchRadius < 1 || cfg.searchRadius > 64) return bad(`invalid threshold searchRadius: ${String(cfg.searchRadius)}`);
  if (!isFin(cfg.minPatchVariance) || cfg.minPatchVariance < 0) return bad(`invalid threshold minPatchVariance: ${String(cfg.minPatchVariance)}`);
  for (const k of ['minFlowPx', 'minActiveRatio', 'minNonAffineResidual', 'activePixelThresholdPx']) {
    if (!isFin(cfg[k]) || cfg[k] < 0) return bad(`invalid threshold ${k}: ${String(cfg[k])}`);
  }
  if (width !== null && height !== null && 2 * cfg.searchRadius + cfg.blockSize > Math.min(width, height)) {
    return bad(`geometry 2*searchRadius+blockSize (${2 * cfg.searchRadius + cfg.blockSize}) > min(${width}, ${height})`);
  }
  return { ok: true };
}

function solve3x3(A, b) {
  const M = A.map((row, i) => [...row, b[i]]);
  for (let col = 0; col < 3; col++) {
    let piv = col;
    for (let r = col + 1; r < 3; r++) if (Math.abs(M[r][col]) > Math.abs(M[piv][col])) piv = r;
    if (Math.abs(M[piv][col]) < 1e-9) return null;
    if (piv !== col) [M[col], M[piv]] = [M[piv], M[col]];
    const d = M[col][col];
    for (let j = col; j < 4; j++) M[col][j] /= d;
    for (let r = 0; r < 3; r++) {
      if (r === col) continue;
      const f = M[r][col];
      for (let j = col; j < 4; j++) M[r][j] -= f * M[col][j];
    }
  }
  return [M[0][3], M[1][3], M[2][3]];
}

/** 将 RGBA/RGB/灰度像素帧转为 Float32Array 灰度平面，损坏或截断缓冲直接 fail-closed。 */
export function toGrayscalePlane(frame) {
  const bad = (message) => ({ ok: false, errorCode: OPTICAL_FLOW_GATE_CODES.CORRUPT_FRAME, message });
  if (!frame || typeof frame !== 'object' || Array.isArray(frame)) return bad('frame must be a pixel object');
  const { width, height } = frame;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 16 || height < 16) return bad(`invalid frame dimensions ${width}x${height}`);
  const buf = frame.rgba ?? frame.rgb ?? frame.gray ?? frame.data;
  const ch = frame.rgba ? 4 : frame.rgb ? 3 : frame.gray ? 1 : frame.channels;
  const isFloat = buf instanceof Float32Array || buf instanceof Float64Array;
  const isByte = buf instanceof Uint8Array || buf instanceof Uint8ClampedArray;
  if ((!isFloat && !isByte) || (ch !== 1 && ch !== 3 && ch !== 4)) return bad('frame lacks valid Uint8/Float32 pixel buffer or channels (1/3/4)');
  const n = width * height;
  if (buf.length !== n * ch) return bad(`pixel buffer length ${buf.length} !== ${n * ch}`);
  const gray = new Float32Array(n);
  const scale = isFloat ? (frame.normalizedFloat === false ? 1 : 255) : 1;
  for (let i = 0, p = 0; i < n; i++, p += ch) {
    const r = buf[p], g = ch === 1 ? r : buf[p + 1], b = ch === 1 ? r : buf[p + 2];
    if (isFloat && (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b))) return bad(`non-finite pixel at index ${i}`);
    gray[i] = (0.299 * r + 0.587 * g + 0.114 * b) * scale;
  }
  return { ok: true, width, height, gray };
}

/** 计算相邻两帧灰度平面的真实像素光流位移场与全局仿射（Ken Burns）残差。 */
export function computeOpticalFlowPair(prevGray, nextGray, width, height, opts = {}) {
  if (opts !== undefined && (opts === null || typeof opts !== 'object' || Array.isArray(opts))) {
    return { ok: false, errorCode: OPTICAL_FLOW_GATE_CODES.INVALID_INPUT, message: 'opts must be a plain object', meanFlowPx: 0, p90FlowPx: 0, activeMotionRatio: 0, nonAffineResidual: 0, totalBlocks: 0, texturedBlocks: 0 };
  }
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 2 || height < 2 || !prevGray || !nextGray || prevGray.length < width * height || nextGray.length < width * height) {
    return { ok: false, errorCode: OPTICAL_FLOW_GATE_CODES.INVALID_INPUT, message: 'invalid dimensions or grayscale plane buffers', meanFlowPx: 0, p90FlowPx: 0, activeMotionRatio: 0, nonAffineResidual: 0, totalBlocks: 0, texturedBlocks: 0 };
  }
  const cfg = { ...DEFAULT_OPTICAL_FLOW_THRESHOLDS, ...opts };
  const valid = validateOpticalFlowConfig(cfg, width, height);
  if (!valid.ok) {
    return { ok: false, errorCode: valid.errorCode, message: valid.message, meanFlowPx: 0, p90FlowPx: 0, activeMotionRatio: 0, nonAffineResidual: 0, totalBlocks: 0, texturedBlocks: 0 };
  }
  const B = cfg.blockSize, R = cfg.searchRadius, step = cfg.step, minVar = cfg.minPatchVariance, actTh = cfg.activePixelThresholdPx;
  const span = 2 * R + 1, sadGrid = new Float64Array(span * span), vectors = [];
  let totalBlocks = 0, activeBlocks = 0;

  for (let by = R; by <= height - R - B; by += step) {
    for (let bx = R; bx <= width - R - B; bx += step) {
      totalBlocks++;
      let sum = 0, sumSq = 0;
      for (let y = 0; y < B; y++) {
        const row = (by + y) * width + bx;
        for (let x = 0; x < B; x++) { const v = prevGray[row + x]; sum += v; sumSq += v * v; }
      }
      const area = B * B, mean = sum / area;
      if (sumSq / area - mean * mean < minVar) continue;
      let bestSad = Infinity, bestDx = 0, bestDy = 0, bestDist = Infinity;
      for (let dy = -R; dy <= R; dy++) {
        for (let dx = -R; dx <= R; dx++) {
          let sad = 0;
          for (let y = 0; y < B; y++) {
            const pRow = (by + y) * width + bx, nRow = (by + dy + y) * width + (bx + dx);
            for (let x = 0; x < B; x++) sad += Math.abs(prevGray[pRow + x] - nextGray[nRow + x]);
          }
          sadGrid[(dy + R) * span + (dx + R)] = sad;
          const dist = dx * dx + dy * dy;
          if (sad < bestSad - 1e-6 || (Math.abs(sad - bestSad) <= 1e-6 && dist < bestDist)) { bestSad = sad; bestDx = dx; bestDy = dy; bestDist = dist; }
        }
      }
      const sub = (a, c, b) => { const d = a - 2 * c + b; return d > 1e-6 ? Math.max(-0.5, Math.min(0.5, 0.5 * (a - b) / d)) : 0; };
      const idx = (bestDy + R) * span + (bestDx + R);
      const sx = bestSad > 1e-6 && Math.abs(bestDx) < R ? sub(sadGrid[idx - 1], sadGrid[idx], sadGrid[idx + 1]) : 0;
      const sy = bestSad > 1e-6 && Math.abs(bestDy) < R ? sub(sadGrid[idx - span], sadGrid[idx], sadGrid[idx + span]) : 0;
      const vx = bestDx + sx, vy = bestDy + sy, mag = Math.hypot(vx, vy);
      if (mag >= actTh) activeBlocks++;
      vectors.push({ u: (bx + B / 2 - width / 2) / (width / 2), v: (by + B / 2 - height / 2) / (height / 2), vx, vy, mag });
    }
  }
  if (!totalBlocks || !vectors.length) return { ok: true, meanFlowPx: 0, p90FlowPx: 0, activeMotionRatio: 0, nonAffineResidual: 0, totalBlocks, texturedBlocks: 0 };
  const mags = vectors.map((p) => p.mag).sort((a, b) => a - b);
  const meanFlowPx = mags.reduce((s, x) => s + x, 0) / mags.length;
  const p90FlowPx = mags[Math.min(mags.length - 1, Math.floor(0.9 * (mags.length - 1)))];

  // 最小二乘拟合 6 参数全局仿射位移场（覆盖平移/缩放/旋转/剪切 Ken Burns 伪运动），残差即真实主体/视差运动。
  let nonAffineResidual = 0;
  if (vectors.length >= 4) {
    const ATA = [[0, 0, 0], [0, 0, 0], [0, 0, 0]], bxV = [0, 0, 0], byV = [0, 0, 0];
    for (const p of vectors) {
      const f = [1, p.u, p.v];
      for (let i = 0; i < 3; i++) { bxV[i] += f[i] * p.vx; byV[i] += f[i] * p.vy; for (let j = 0; j < 3; j++) ATA[i][j] += f[i] * f[j]; }
    }
    const cx = solve3x3(ATA, bxV), cy = solve3x3(ATA, byV);
    if (cx && cy) {
      let resSum = 0;
      for (const p of vectors) resSum += Math.hypot(p.vx - (cx[0] + cx[1] * p.u + cx[2] * p.v), p.vy - (cy[0] + cy[1] * p.u + cy[2] * p.v));
      nonAffineResidual = resSum / vectors.length;
    }
  }
  return { ok: true, meanFlowPx: round(meanFlowPx), p90FlowPx: round(p90FlowPx), activeMotionRatio: round(activeBlocks / totalBlocks), nonAffineResidual: round(nonAffineResidual), totalBlocks, texturedBlocks: vectors.length };
}

/** 评估真实像素帧序列的 MotionTaste 光流下限与 Ken Burns 塌缩硬闸（双栏物理隔离、Fail-Closed）。 */
export function evaluateOpticalFlowMotionGate(input, options = {}) {
  const rawTh = options.thresholds ?? input?.thresholds;
  const advisory = input?.advisoryScore !== undefined ? Object.freeze({ score: input.advisoryScore, note: 'advisory-only; never overrides hardGate' }) : null;
  if (input?.overrideWithAdvisory === true || options.overrideWithAdvisory === true) return failResult(OPTICAL_FLOW_GATE_CODES.ADVISORY_OVERRIDE_FORBIDDEN, 'advisory score cannot override optical-flow hard gate', { advisory });
  if (typeof input?.envUnavailableReason === 'string' && input.envUnavailableReason.trim()) return failResult(OPTICAL_FLOW_GATE_CODES.ENV_UNAVAILABLE, `environment unavailable: ${input.envUnavailableReason.trim()}`, { advisory });
  const expId = options.expectedRunId ?? input?.expectedRunId;
  if (expId !== undefined && (typeof expId !== 'string' || !expId.trim() || input?.reportRunId !== expId)) return failResult(OPTICAL_FLOW_GATE_CODES.STALE_REPORT, `runId mismatch: expected ${String(expId)}, saw ${String(input?.reportRunId)}`, { advisory });
  if (rawTh !== undefined && (rawTh === null || typeof rawTh !== 'object' || Array.isArray(rawTh))) return failResult(OPTICAL_FLOW_GATE_CODES.INVALID_INPUT, 'thresholds must be a plain object', { advisory });
  const cfg = { ...DEFAULT_OPTICAL_FLOW_THRESHOLDS, ...(rawTh ?? {}) };
  const validCfg = validateOpticalFlowConfig(cfg);
  if (!validCfg.ok) return failResult(validCfg.errorCode, validCfg.message, { advisory });
  const allowStatic = input?.allowStaticSlate === true;
  if (allowStatic && (typeof input?.staticSlateReason !== 'string' || !input.staticSlateReason.trim())) return failResult(OPTICAL_FLOW_GATE_CODES.INVALID_INPUT, 'allowStaticSlate requires non-empty staticSlateReason', { advisory });
  const frames = input?.frames;
  if (!Array.isArray(frames) || frames.length < 2) return failResult(OPTICAL_FLOW_GATE_CODES.INSUFFICIENT_FRAMES, `requires >= 2 real pixel frames, saw ${Array.isArray(frames) ? frames.length : 0}`, { advisory });
  const planes = [];
  for (let i = 0; i < frames.length; i++) {
    const p = toGrayscalePlane(frames[i]);
    if (!p.ok) return failResult(p.errorCode, `frames[${i}]: ${p.message}`, { advisory });
    if (i > 0 && (p.width !== planes[0].width || p.height !== planes[0].height)) return failResult(OPTICAL_FLOW_GATE_CODES.CORRUPT_FRAME, `frames[${i}] dimensions ${p.width}x${p.height} !== ${planes[0].width}x${planes[0].height}`, { advisory });
    planes.push(p);
  }
  const validGeom = validateOpticalFlowConfig(cfg, planes[0].width, planes[0].height);
  if (!validGeom.ok) return failResult(validGeom.errorCode, validGeom.message, { advisory });
  const pairs = [];
  for (let i = 1; i < planes.length; i++) {
    const pair = computeOpticalFlowPair(planes[i - 1].gray, planes[i].gray, planes[0].width, planes[0].height, cfg);
    if (pair.ok === false) return failResult(pair.errorCode ?? OPTICAL_FLOW_GATE_CODES.INVALID_INPUT, pair.message ?? 'optical flow calculation failed', { advisory });
    pairs.push(pair);
  }
  const avg = (fn) => round(pairs.reduce((s, p) => s + fn(p), 0) / pairs.length);
  const metrics = Object.freeze({
    frameCount: planes.length, pairCount: pairs.length, meanFlowPx: avg((p) => p.meanFlowPx),
    p90FlowPx: round(Math.max(...pairs.map((p) => p.p90FlowPx))), activeMotionRatio: avg((p) => p.activeMotionRatio),
    nonAffineResidual: avg((p) => p.nonAffineResidual), texturedBlocks: pairs.reduce((s, p) => s + p.texturedBlocks, 0), allowStaticSlate: allowStatic,
  });
  if (!allowStatic) {
    if (metrics.meanFlowPx < cfg.minFlowPx) return failResult(OPTICAL_FLOW_GATE_CODES.STATIC_COLLAPSE, `meanFlowPx ${metrics.meanFlowPx} < minFlowPx ${cfg.minFlowPx}`, { metrics, advisory });
    if (metrics.activeMotionRatio < cfg.minActiveRatio) return failResult(OPTICAL_FLOW_GATE_CODES.LOW_ACTIVE_RATIO, `activeMotionRatio ${metrics.activeMotionRatio} < minActiveRatio ${cfg.minActiveRatio}`, { metrics, advisory });
    if (metrics.nonAffineResidual < cfg.minNonAffineResidual) return failResult(OPTICAL_FLOW_GATE_CODES.KEN_BURNS_COLLAPSE, `nonAffineResidual ${metrics.nonAffineResidual} < minNonAffineResidual ${cfg.minNonAffineResidual} (uniform global pan/zoom Ken Burns collapse)`, { metrics, advisory });
  }
  return Object.freeze({ status: 'PASS', hardGate: Object.freeze({ verdict: 'pass', errorCode: null, reasons: Object.freeze([]), metrics }), ...(advisory !== null ? { advisory } : {}) });
}
