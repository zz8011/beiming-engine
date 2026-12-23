// 确定性 2x3 网格 1920x1080 诊断 Contact Sheet 合成器与亮度热力图（MIT，零依赖）。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import crypto from 'node:crypto';
import { assertFrame } from './metrics.mjs';
import { encodePng, lookdevError, writePngAtomic } from './png-codec.mjs';

export const SHEET_WIDTH = 1920;
export const SHEET_HEIGHT = 1080;
export const SLOT_WIDTH = 640;
export const SLOT_HEIGHT = 540;
export const SUMMARY_SLOT_RECT = Object.freeze({ x: SLOT_WIDTH * 2, y: SLOT_HEIGHT, width: SLOT_WIDTH, height: SLOT_HEIGHT });
export const DEFAULT_CHANNELS = Object.freeze(['beauty', 'normal', 'depth', 'wireframe', 'luminance_heatmap']);
// 5x7 bitmap glyphs (each number is a 5-bit row, MSB on the left).
const FONT_5X7 = {
  A:[14,17,17,31,17,17,17], B:[30,17,17,30,17,17,30], C:[14,17,16,16,16,17,14], D:[28,18,17,17,17,18,28],
  E:[31,16,16,30,16,16,31], F:[31,16,16,30,16,16,16], G:[14,17,16,23,17,17,14], H:[17,17,17,31,17,17,17],
  I:[14,4,4,4,4,4,14], J:[7,2,2,2,18,18,12], K:[17,18,20,24,20,18,17], L:[16,16,16,16,16,16,31],
  M:[17,27,21,21,17,17,17], N:[17,25,21,19,17,17,17], O:[14,17,17,17,17,17,14], P:[30,17,17,30,16,16,16],
  Q:[14,17,17,17,21,18,13], R:[30,17,17,30,20,18,17], S:[15,16,16,14,1,1,30], T:[31,4,4,4,4,4,4],
  U:[17,17,17,17,17,17,14], V:[17,17,17,17,17,10,4], W:[17,17,17,21,21,27,17], X:[17,17,10,4,10,17,17],
  Y:[17,17,10,4,4,4,4], Z:[31,1,2,4,8,16,31], 0:[14,17,19,21,25,17,14], 1:[4,12,4,4,4,4,14],
  2:[14,17,1,6,8,16,31], 3:[30,1,1,14,1,1,30], 4:[2,6,10,18,31,2,2], 5:[31,16,30,1,1,17,14],
  6:[14,16,30,17,17,17,14], 7:[31,1,2,4,8,8,8], 8:[14,17,17,14,17,17,14], 9:[14,17,17,15,1,2,12],
  ' ':[0,0,0,0,0,0,0], '-':[0,0,0,31,0,0,0], '_':[0,0,0,0,0,0,31], '.':[0,0,0,0,0,12,12],
  ':':[0,12,12,0,12,12,0], '/':[1,2,4,4,8,16,0], '%':[25,25,2,4,8,19,19], '<':[2,4,8,16,8,4,2],
  '>':[8,4,2,1,2,4,8], '(':[2,4,8,8,8,4,2], ')':[8,4,2,2,2,4,8],
};
const HEAT_STOPS = [[0.02, 0, 0, 255], [0.25, 0, 255, 255], [0.5, 0, 255, 0], [0.75, 255, 255, 0], [0.96, 255, 0, 0]];
export function generateLuminanceHeatmap(frame) {
  assertFrame(frame, 'heatmap');
  const { width, height, rgba } = frame, out = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height * 4; i += 4) {
    const l = (0.2126 * rgba[i] + 0.7152 * rgba[i + 1] + 0.0722 * rgba[i + 2]) / 255;
    let c = l <= 0.02 ? [16, 0, 88] : l >= 0.96 ? [255, 0, 255] : null;
    if (!c) {
      for (let s = 0; s < HEAT_STOPS.length - 1; s++) {
        const a = HEAT_STOPS[s], b = HEAT_STOPS[s + 1];
        if (l >= a[0] && l < b[0]) { const t = (l - a[0]) / (b[0] - a[0]); c = [Math.round(a[1] + (b[1] - a[1]) * t), Math.round(a[2] + (b[2] - a[2]) * t), Math.round(a[3] + (b[3] - a[3]) * t)]; break; }
      }
    }
    out[i] = c[0]; out[i + 1] = c[1]; out[i + 2] = c[2]; out[i + 3] = 255;
  }
  return { width, height, rgba: out };
}
function resizeFrame(src, dstW, dstH, nearest = false) {
  const out = new Uint8Array(dstW * dstH * 4), { width: sw, height: sh, rgba } = src;
  for (let y = 0; y < dstH; y++) {
    const gy = ((y + 0.5) * sh) / dstH - 0.5, y0 = Math.max(0, Math.min(sh - 1, Math.floor(gy))), y1 = Math.min(sh - 1, y0 + 1), fy = Math.max(0, gy - y0);
    for (let x = 0; x < dstW; x++) {
      const gx = ((x + 0.5) * sw) / dstW - 0.5, di = (y * dstW + x) * 4;
      if (nearest) {
        const si = (Math.max(0, Math.min(sh - 1, Math.round(gy))) * sw + Math.max(0, Math.min(sw - 1, Math.round(gx)))) * 4;
        out[di] = rgba[si]; out[di + 1] = rgba[si + 1]; out[di + 2] = rgba[si + 2]; out[di + 3] = 255;
      } else {
        const x0 = Math.max(0, Math.min(sw - 1, Math.floor(gx))), x1 = Math.min(sw - 1, x0 + 1), fx = Math.max(0, gx - x0);
        const i00 = (y0 * sw + x0) * 4, i10 = (y0 * sw + x1) * 4, i01 = (y1 * sw + x0) * 4, i11 = (y1 * sw + x1) * 4;
        for (let c = 0; c < 3; c++) out[di + c] = Math.round((rgba[i00 + c] * (1 - fx) + rgba[i10 + c] * fx) * (1 - fy) + (rgba[i01 + c] * (1 - fx) + rgba[i11 + c] * fx) * fy);
        out[di + 3] = 255;
      }
    }
  }
  return out;
}
function fillRect(buf, w, h, x0, y0, rw, rh, rgb) {
  for (let y = Math.max(0, y0); y < Math.min(h, y0 + rh); y++) {
    for (let x = Math.max(0, x0); x < Math.min(w, x0 + rw); x++) {
      const i = (y * w + x) * 4;
      buf[i] = rgb[0]; buf[i + 1] = rgb[1]; buf[i + 2] = rgb[2]; buf[i + 3] = 255;
    }
  }
}
function drawLabel(buf, x0, y0, text, scale = 2, fg = [248, 250, 252], bg = [10, 14, 22]) {
  const up = String(text).toUpperCase().slice(0, 48), pad = 4;
  fillRect(buf, SHEET_WIDTH, SHEET_HEIGHT, x0, y0, up.length * 6 * scale + pad * 2, 7 * scale + pad * 2, bg);
  for (let ci = 0; ci < up.length; ci++) {
    const rows = FONT_5X7[up[ci]] ?? FONT_5X7[' '];
    for (let r = 0; r < 7; r++) for (let col = 0; col < 5; col++) {
      if ((rows[r] >> (4 - col)) & 1) fillRect(buf, SHEET_WIDTH, SHEET_HEIGHT, x0 + pad + (ci * 6 + col) * scale, y0 + pad + r * scale, scale, scale, fg);
    }
  }
}
function blitSlot(sheet, sx, sy, slotRgba) {
  for (let y = 0; y < SLOT_HEIGHT; y++) {
    sheet.set(slotRgba.subarray(y * SLOT_WIDTH * 4, (y + 1) * SLOT_WIDTH * 4), ((sy + y) * SHEET_WIDTH + sx) * 4);
  }
}
export function composeContactSheet({ frames, cameraRigId = 'default-rig', targetType = 'webgpu_url', channels = DEFAULT_CHANNELS, metrics = null, gate = null, outputPath = null }) {
  if (!frames || typeof frames !== 'object' || Array.isArray(frames) || Object.keys(frames).length === 0) throw lookdevError('MISSING_FRAMES', 'frames must be a non-empty object keyed by channel name');
  const sheet = new Uint8Array(SHEET_WIDTH * SHEET_HEIGHT * 4);
  fillRect(sheet, SHEET_WIDTH, SHEET_HEIGHT, 0, 0, SHEET_WIDTH, SHEET_HEIGHT, [18, 22, 30]);
  const resolved = { ...frames };
  for (const [k, f] of Object.entries(resolved)) assertFrame(f, k);
  const heatSrc = resolved.beauty ? 'beauty' : Object.keys(resolved).find((k) => k !== 'luminance_heatmap');
  if (!resolved.luminance_heatmap && channels.includes('luminance_heatmap') && heatSrc) resolved.luminance_heatmap = generateLuminanceHeatmap(resolved[heatSrc]);
  for (const ch of channels) if (!resolved[ch]) throw lookdevError('MISSING_CHANNEL', `required channel missing: ${ch}`);
  const reqSet = new Set(channels);
  const slots = [];
  for (let idx = 0; idx < 6; idx++) {
    const sx = (idx % 3) * SLOT_WIDTH, sy = Math.floor(idx / 3) * SLOT_HEIGHT;
    const ch = idx < 5 ? (reqSet.has(DEFAULT_CHANNELS[idx]) && resolved[DEFAULT_CHANNELS[idx]] ? DEFAULT_CHANNELS[idx] : 'unused') : 'summary';
    const label = idx < 5 ? `${idx + 1}:${ch}` : `RIG:${cameraRigId}`;
    if (idx < 5 && ch !== 'unused' && resolved[ch]) {
      blitSlot(sheet, sx, sy, resizeFrame(resolved[ch], SLOT_WIDTH, SLOT_HEIGHT, ch === 'wireframe'));
      drawLabel(sheet, sx + 10, sy + 10, label, 2);
      drawLabel(sheet, sx + 10, sy + SLOT_HEIGHT - 36, `RIG:${cameraRigId} ${targetType}`, 2, [203, 213, 225], [10, 14, 22]);
    } else if (idx === 5) {
      fillRect(sheet, SHEET_WIDTH, SHEET_HEIGHT, sx, sy, SLOT_WIDTH, SLOT_HEIGHT, [15, 20, 30]);
      const lines = [
        'BEIMING LOOKDEV 2X3', `RIG: ${cameraRigId}`, `TGT: ${targetType}`,
        `BLK: ${metrics ? metrics.black_clip_pct : 'N/A'}% (<28%)`, `WHT: ${metrics ? metrics.white_clip_pct : 'N/A'}% (<3%)`,
        `HERO: ${metrics ? metrics.hero_bbox_ratio : 'N/A'}`, `SSIM: ${metrics?.ssim ?? 'N/A'}`, `GATE: ${gate ? (gate.pass ? 'PASS' : 'FAIL') : 'N/A'}`,
      ];
      lines.forEach((line, li) => drawLabel(sheet, sx + 24, sy + 28 + li * 48, line, 2, li === 7 && gate && !gate.pass ? [255, 90, 90] : [248, 250, 252], [22, 30, 44]));
    } else {
      fillRect(sheet, SHEET_WIDTH, SHEET_HEIGHT, sx, sy, SLOT_WIDTH, SLOT_HEIGHT, [24, 28, 36]);
      drawLabel(sheet, sx + 10, sy + 10, `${idx + 1}:NOT-CAPTURED`, 2, [148, 163, 184], [12, 16, 24]);
    }
    slots.push({ index: idx, channel: ch, x: sx, y: sy, width: SLOT_WIDTH, height: SLOT_HEIGHT, label });
  }
  fillRect(sheet, SHEET_WIDTH, SHEET_HEIGHT, SLOT_WIDTH - 1, 0, 2, SHEET_HEIGHT, [71, 85, 105]);
  fillRect(sheet, SHEET_WIDTH, SHEET_HEIGHT, SLOT_WIDTH * 2 - 1, 0, 2, SHEET_HEIGHT, [71, 85, 105]);
  fillRect(sheet, SHEET_WIDTH, SHEET_HEIGHT, 0, SLOT_HEIGHT - 1, SHEET_WIDTH, 2, [71, 85, 105]);
  const png = encodePng(SHEET_WIDTH, SHEET_HEIGHT, sheet);
  const sha256 = crypto.createHash('sha256').update(png).digest('hex');
  return { width: SHEET_WIDTH, height: SHEET_HEIGHT, png, path: outputPath ? writePngAtomic(outputPath, png) : null, sha256, slots };
}
