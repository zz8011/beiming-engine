// 确定性像素统计、主体包围盒占比、窗口 SSIM Diff 与审片门禁（MIT，零依赖）。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import { lookdevError, MAX_PNG_DIM, MAX_PNG_PIXELS } from './png-codec.mjs';

export const DEFAULT_THRESHOLDS = Object.freeze({ blackClipMaxPct: 28, whiteClipMaxPct: 3 });
const THRESH_KEYS = new Set(['black_clip_max_pct', 'white_clip_max_pct', 'min_ssim']);
const BLACK_LEVEL = 4, WHITE_LEVEL = 251, SSIM_C1 = (0.01 * 255) ** 2, SSIM_C2 = (0.03 * 255) ** 2;
const lumAt = (rgba, i) => 0.2126 * rgba[i] + 0.7152 * rgba[i + 1] + 0.0722 * rgba[i + 2];
const round4 = (v) => Math.round(v * 10000) / 10000;
const spanDist = (v, lo, hi) => (v < lo ? lo - v : v > hi ? v - hi : 0);

export function assertFrame(frame, label = 'frame') {
  if (!frame || typeof frame !== 'object' || !Number.isInteger(frame.width) || !Number.isInteger(frame.height) || frame.width < 1 || frame.height < 1) throw lookdevError('INVALID_FRAME', `${label} missing valid width/height`);
  if (frame.width > MAX_PNG_DIM || frame.height > MAX_PNG_DIM || frame.width * frame.height > MAX_PNG_PIXELS) throw lookdevError('INVALID_FRAME', `${label} dimensions exceed cap (${MAX_PNG_DIM})`);
  if (!(frame.rgba instanceof Uint8Array) || frame.rgba.length !== frame.width * frame.height * 4) throw lookdevError('INVALID_FRAME', `${label} RGBA buffer length mismatch`);
}
export function validateThresholds(thresholds) {
  if (thresholds === undefined) return { black_clip_max_pct: DEFAULT_THRESHOLDS.blackClipMaxPct, white_clip_max_pct: DEFAULT_THRESHOLDS.whiteClipMaxPct };
  if (!thresholds || typeof thresholds !== 'object' || Array.isArray(thresholds) || ![Object.prototype, null].includes(Object.getPrototypeOf(thresholds))) throw lookdevError('INVALID_THRESHOLDS', 'thresholds must be a plain object');
  for (const k of Object.keys(thresholds)) if (!THRESH_KEYS.has(k)) throw lookdevError('INVALID_THRESHOLDS', `unknown threshold key: ${k}`);
  const bMax = 'black_clip_max_pct' in thresholds ? thresholds.black_clip_max_pct : DEFAULT_THRESHOLDS.blackClipMaxPct;
  const wMax = 'white_clip_max_pct' in thresholds ? thresholds.white_clip_max_pct : DEFAULT_THRESHOLDS.whiteClipMaxPct;
  if (typeof bMax !== 'number' || !Number.isFinite(bMax) || bMax <= 0 || bMax > 100 || typeof wMax !== 'number' || !Number.isFinite(wMax) || wMax <= 0 || wMax > 100) throw lookdevError('INVALID_THRESHOLDS', 'clip thresholds must be finite numbers in (0, 100]');
  const out = { black_clip_max_pct: bMax, white_clip_max_pct: wMax };
  if ('min_ssim' in thresholds) {
    const ms = thresholds.min_ssim;
    if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < -1 || ms > 1) throw lookdevError('INVALID_THRESHOLDS', `min_ssim must be a finite number in [-1, 1], got ${String(ms)}`);
    out.min_ssim = ms;
  }
  return out;
}
export function analyzeFrameMetrics(frame, opts = {}) {
  assertFrame(frame);
  const { width: w, height: h, rgba } = frame, total = w * h, hist = new Uint32Array(256);
  const blackLvl = opts.blackLevel ?? BLACK_LEVEL, whiteLvl = opts.whiteLevel ?? WHITE_LEVEL, bgTol = opts.bgTolerance ?? 18;
  const corners = [[0, 0], [w - 1, 0], [0, h - 1], [w - 1, h - 1]].map(([x, y]) => (y * w + x) * 4);
  const rVals = corners.map((o) => rgba[o]), gVals = corners.map((o) => rgba[o + 1]), bVals = corners.map((o) => rgba[o + 2]);
  const rLo = Math.min(...rVals), rHi = Math.max(...rVals), gLo = Math.min(...gVals), gHi = Math.max(...gVals), bLo = Math.min(...bVals), bHi = Math.max(...bVals);
  let black = 0, white = 0, lumSum = 0, minX = w, minY = h, maxX = -1, maxY = -1;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4, r = rgba[i], g = rgba[i + 1], b = rgba[i + 2], l = lumAt(rgba, i);
      if (r <= blackLvl && g <= blackLvl && b <= blackLvl) black++;
      if (r >= whiteLvl && g >= whiteLvl && b >= whiteLvl) white++;
      lumSum += l; hist[Math.min(255, Math.max(0, Math.round(l)))]++;
      if (rgba[i + 3] > 16 && Math.max(spanDist(r, rLo, rHi), spanDist(g, gLo, gHi), spanDist(b, bLo, bHi)) > bgTol) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  let acc = 0, p95 = 0;
  for (let b = 0; b < 256; b++) { acc += hist[b]; if (acc >= total * 0.95) { p95 = b / 255; break; } }
  return {
    black_clip_pct: round4((black / total) * 100), white_clip_pct: round4((white / total) * 100),
    hero_bbox_ratio: round4((maxX >= minX && maxY >= minY ? (maxX - minX + 1) * (maxY - minY + 1) : 0) / total),
    mean_luminance: round4(lumSum / (total * 255)), luminance_p95: round4(p95),
  };
}
export function computeSsim(frameA, frameB, opts = {}) {
  assertFrame(frameA, 'current'); assertFrame(frameB, 'previous');
  if (frameA.width !== frameB.width || frameA.height !== frameB.height) throw lookdevError('DIMENSION_MISMATCH', `SSIM size mismatch: ${frameA.width}x${frameA.height} vs ${frameB.width}x${frameB.height}`);
  const { width: w, height: h, rgba: a } = frameA, b = frameB.rgba, win = opts.windowSize ?? 8, diffThresh = opts.diffThreshold ?? 6, ex = opts.excludeRect ?? null;
  if (!Number.isInteger(win) || win < 1 || win > MAX_PNG_DIM) throw lookdevError('INVALID_WINDOW_SIZE', `windowSize must be an integer in [1, ${MAX_PNG_DIM}], got ${String(win)}`);
  if (typeof diffThresh !== 'number' || !Number.isFinite(diffThresh) || diffThresh < 0 || diffThresh > 255) throw lookdevError('INVALID_DIFF_THRESHOLD', `diffThreshold must be a finite number in [0, 255], got ${String(diffThresh)}`);
  if (ex !== null && (!ex || typeof ex !== 'object' || Array.isArray(ex) || !Number.isInteger(ex.x) || !Number.isInteger(ex.y) || !Number.isInteger(ex.width) || !Number.isInteger(ex.height) || ex.x < 0 || ex.y < 0 || ex.width < 1 || ex.height < 1)) throw lookdevError('INVALID_EXCLUDE_RECT', 'excludeRect must have integer x>=0, y>=0, width>=1, height>=1');
  const inEx = (x, y) => ex && x >= ex.x && x < ex.x + ex.width && y >= ex.y && y < ex.y + ex.height;
  let diffPx = 0, totalPx = 0, ssimSum = 0, changed = 0, blocks = 0;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    if (inEx(x, y)) continue;
    const i = (y * w + x) * 4; totalPx++;
    if (Math.max(Math.abs(a[i] - b[i]), Math.abs(a[i + 1] - b[i + 1]), Math.abs(a[i + 2] - b[i + 2])) > diffThresh) diffPx++;
  }
  for (let by = 0; by < h; by += win) {
    const bh = Math.min(win, h - by);
    for (let bx = 0; bx < w; bx += win) {
      const bw = Math.min(win, w - bx);
      let mx = 0, my = 0, xx = 0, yy = 0, xy = 0, n = 0;
      for (let dy = 0; dy < bh; dy++) for (let dx = 0; dx < bw; dx++) {
        if (inEx(bx + dx, by + dy)) continue;
        const i = ((by + dy) * w + bx + dx) * 4, lx = lumAt(a, i), ly = lumAt(b, i);
        mx += lx; my += ly; xx += lx * lx; yy += ly * ly; xy += lx * ly; n++;
      }
      if (!n) continue;
      mx /= n; my /= n;
      const vx = Math.max(0, xx / n - mx * mx), vy = Math.max(0, yy / n - my * my), cxy = xy / n - mx * my;
      const s = ((2 * mx * my + SSIM_C1) * (2 * cxy + SSIM_C2)) / ((mx * mx + my * my + SSIM_C1) * (vx + vy + SSIM_C2));
      ssimSum += s; if (s < 0.95) changed++; blocks++;
    }
  }
  if (!blocks || !totalPx) throw lookdevError('INVALID_FRAME', 'no comparable pixels after excludeRect');
  return { ssim: round4(ssimSum / blocks), diff_ratio: round4(diffPx / totalPx), changed_region_ratio: round4(changed / blocks), block_count: blocks };
}
export function evaluateLookdevGate({ metrics, ssimResult = null, thresholds = {} }) {
  let outThresh;
  try { outThresh = validateThresholds(thresholds); }
  catch (err) { return { pass: false, errors: [{ code: err.code || 'INVALID_THRESHOLDS', message: err.message }], thresholds: { black_clip_max_pct: DEFAULT_THRESHOLDS.blackClipMaxPct, white_clip_max_pct: DEFAULT_THRESHOLDS.whiteClipMaxPct } }; }
  if (!metrics || !Number.isFinite(metrics.black_clip_pct) || !Number.isFinite(metrics.white_clip_pct) || metrics.black_clip_pct < 0 || metrics.black_clip_pct > 100 || metrics.white_clip_pct < 0 || metrics.white_clip_pct > 100) return { pass: false, errors: [{ code: 'INVALID_METRICS', message: 'metrics missing, non-finite, or clip pct outside [0, 100]' }], thresholds: outThresh };
  if (ssimResult != null && (!Number.isFinite(ssimResult.ssim) || ssimResult.ssim < -1 || ssimResult.ssim > 1)) return { pass: false, errors: [{ code: 'INVALID_METRICS', message: `ssim outside [-1, 1]: ${String(ssimResult?.ssim)}` }], thresholds: outThresh };
  const errors = [];
  if (metrics.black_clip_pct >= outThresh.black_clip_max_pct) errors.push({ code: 'BLACK_CLIP_EXCEEDED', message: `black_clip_pct=${metrics.black_clip_pct} >= ${outThresh.black_clip_max_pct}` });
  if (metrics.white_clip_pct >= outThresh.white_clip_max_pct) errors.push({ code: 'WHITE_CLIP_EXCEEDED', message: `white_clip_pct=${metrics.white_clip_pct} >= ${outThresh.white_clip_max_pct}` });
  if ('min_ssim' in outThresh && (!ssimResult || !Number.isFinite(ssimResult.ssim) || ssimResult.ssim < outThresh.min_ssim)) errors.push({ code: 'SSIM_BELOW_MIN', message: `ssim=${ssimResult?.ssim ?? 'null'} < ${outThresh.min_ssim}` });
  return { pass: errors.length === 0, errors, thresholds: outThresh };
}
