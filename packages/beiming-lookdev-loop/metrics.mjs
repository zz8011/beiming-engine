// 确定性像素统计、主体包围盒占比、窗口 SSIM Diff 与审片门禁（MIT，零依赖）。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import { lookdevError, MAX_PNG_DIM } from './png-codec.mjs';

export const DEFAULT_THRESHOLDS = Object.freeze({ blackClipMaxPct: 28, whiteClipMaxPct: 3 });
const BLACK_LEVEL = 4, WHITE_LEVEL = 251, SSIM_C1 = (0.01 * 255) ** 2, SSIM_C2 = (0.03 * 255) ** 2;
const lumAt = (rgba, i) => 0.2126 * rgba[i] + 0.7152 * rgba[i + 1] + 0.0722 * rgba[i + 2];
const round4 = (v) => Math.round(v * 10000) / 10000;
const spanDist = (v, lo, hi) => (v < lo ? lo - v : v > hi ? v - hi : 0);

function assertFrame(frame, label = 'frame') {
  if (!frame || !Number.isInteger(frame.width) || !Number.isInteger(frame.height) || frame.width < 1 || frame.height < 1) throw lookdevError('INVALID_FRAME', `${label} missing valid width/height`);
  if (frame.width > MAX_PNG_DIM || frame.height > MAX_PNG_DIM || !frame.rgba || frame.rgba.length !== frame.width * frame.height * 4) throw lookdevError('INVALID_FRAME', `${label} RGBA buffer length mismatch or over cap`);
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
  const { width: w, height: h, rgba: a } = frameA, b = frameB.rgba, win = opts.windowSize ?? 8, diffThresh = opts.diffThreshold ?? 6;
  if (!Number.isInteger(win) || win < 1) throw lookdevError('INVALID_WINDOW_SIZE', `windowSize must be a positive integer, got ${String(win)}`);
  let diffPx = 0, ssimSum = 0, changed = 0, blocks = 0;
  for (let i = 0; i < w * h * 4; i += 4) if (Math.max(Math.abs(a[i] - b[i]), Math.abs(a[i + 1] - b[i + 1]), Math.abs(a[i + 2] - b[i + 2])) > diffThresh) diffPx++;
  for (let by = 0; by < h; by += win) {
    const bh = Math.min(win, h - by);
    for (let bx = 0; bx < w; bx += win) {
      const bw = Math.min(win, w - bx), n = bw * bh;
      let mx = 0, my = 0, xx = 0, yy = 0, xy = 0;
      for (let dy = 0; dy < bh; dy++) for (let dx = 0; dx < bw; dx++) {
        const i = ((by + dy) * w + bx + dx) * 4, lx = lumAt(a, i), ly = lumAt(b, i);
        mx += lx; my += ly; xx += lx * lx; yy += ly * ly; xy += lx * ly;
      }
      mx /= n; my /= n;
      const vx = Math.max(0, xx / n - mx * mx), vy = Math.max(0, yy / n - my * my), cxy = xy / n - mx * my;
      const s = ((2 * mx * my + SSIM_C1) * (2 * cxy + SSIM_C2)) / ((mx * mx + my * my + SSIM_C1) * (vx + vy + SSIM_C2));
      ssimSum += s; if (s < 0.95) changed++; blocks++;
    }
  }
  return { ssim: round4(blocks ? ssimSum / blocks : 0), diff_ratio: round4(diffPx / (w * h)), changed_region_ratio: round4(blocks ? changed / blocks : 0), block_count: blocks };
}
export function evaluateLookdevGate({ metrics, ssimResult = null, thresholds = {} }) {
  const blackMax = thresholds.black_clip_max_pct ?? DEFAULT_THRESHOLDS.blackClipMaxPct;
  const whiteMax = thresholds.white_clip_max_pct ?? DEFAULT_THRESHOLDS.whiteClipMaxPct;
  const outThresh = { black_clip_max_pct: blackMax, white_clip_max_pct: whiteMax };
  if (thresholds.min_ssim !== undefined) outThresh.min_ssim = thresholds.min_ssim;
  const errors = [];
  if (!Number.isFinite(blackMax) || blackMax <= 0 || blackMax > 100 || !Number.isFinite(whiteMax) || whiteMax <= 0 || whiteMax > 100) {
    return { pass: false, errors: [{ code: 'INVALID_THRESHOLDS', message: 'clip thresholds must be in (0, 100]' }], thresholds: outThresh };
  }
  if (!metrics || !Number.isFinite(metrics.black_clip_pct) || !Number.isFinite(metrics.white_clip_pct)) {
    return { pass: false, errors: [{ code: 'INVALID_METRICS', message: 'metrics missing or non-finite' }], thresholds: outThresh };
  }
  if (metrics.black_clip_pct >= blackMax) errors.push({ code: 'BLACK_CLIP_EXCEEDED', message: `black_clip_pct=${metrics.black_clip_pct} >= ${blackMax}` });
  if (metrics.white_clip_pct >= whiteMax) errors.push({ code: 'WHITE_CLIP_EXCEEDED', message: `white_clip_pct=${metrics.white_clip_pct} >= ${whiteMax}` });
  if (thresholds.min_ssim !== undefined && (!ssimResult || !Number.isFinite(ssimResult.ssim) || ssimResult.ssim < thresholds.min_ssim)) {
    errors.push({ code: 'SSIM_BELOW_MIN', message: `ssim=${ssimResult?.ssim ?? 'null'} < ${thresholds.min_ssim}` });
  }
  return { pass: errors.length === 0, errors, thresholds: outThresh };
}
