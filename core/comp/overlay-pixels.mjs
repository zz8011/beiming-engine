// 透明叠加序列的像素原语：页面颜色层（预乘线性浮点 RGBA）→ 直通 8 位 RGBA，以及亮点的像素中心质心量测。
import { badArgument, pixelNonFinite } from './errors.mjs';
import { srgbEncode } from './lut.mjs';

/**
 * 页面 WebGL 在透明底上混合，颜色层是预乘的线性 RGB。先钳制浮点透明度再解预乘并做 sRGB 编码。
 * bytes 是 Float32 小端的 RGBA，rgba 是要填的 Uint8 RGBA（长度必须与 bytes 对应）。
 */
export function pageRgba8(bytes, rgba, invalid = badArgument) {
  if (bytes.length !== rgba.length * 4 || rgba.length % 4) throw invalid('页面颜色层尺寸与 meta 不一致');
  for (let i = 0; i < rgba.length; i += 4) {
    const rawAlpha = bytes.readFloatLE((i + 3) * 4);
    for (let channel = 0; channel < 4; channel++) {
      const value = bytes.readFloatLE((i + channel) * 4);
      if (!Number.isFinite(value)) throw pixelNonFinite(i / 4, 'RGBA'[channel], value);
    }
    const alpha = Math.min(1, Math.max(0, rawAlpha));
    rgba[i + 3] = Math.round(alpha * 255);
    for (let c = 0; c < 3; c++) rgba[i + c] = rgba[i + 3] ? Math.round(255 * srgbEncode(bytes.readFloatLE((i + c) * 4) / alpha)) : 0;
  }
}

/** 读 8 位 RGB(A) 中亮点的像素中心质心。roi 为半开像素窗口，RGBA 时也用阈值排除透明像素。 */
export function measureOverlayAnchorCenter(pixels, { size, channels = 3, roi, threshold = 235 } = {}, invalid = badArgument) {
  const [width, height] = Array.isArray(size) ? size : [];
  const bounds = roi ?? [0, 0, width, height];
  if (size?.length !== 2 || ![width, height].every((n) => Number.isSafeInteger(n) && n > 0) || ![3, 4].includes(channels)
      || !(pixels instanceof Uint8Array || pixels instanceof Uint8ClampedArray) || pixels.length !== width * height * channels
      || !Array.isArray(bounds) || bounds.length !== 4 || !Array.from(bounds).every(Number.isInteger)
      || !Number.isFinite(threshold) || threshold < 0 || threshold > 255) throw invalid('质心量测需要匹配的 RGB(A) 像素、整数窗口和 8 位阈值');
  const [x0, y0, x1, y1] = bounds;
  let sx = 0, sy = 0, count = 0;
  for (let y = Math.max(0, y0); y < Math.min(height, y1); y++) {
    for (let x = Math.max(0, x0); x < Math.min(width, x1); x++) {
      const i = (y * width + x) * channels;
      if (Math.min(pixels[i], pixels[i + 1], pixels[i + 2], channels === 4 ? pixels[i + 3] : 255) < threshold) continue;
      sx += x + 0.5;
      sy += y + 0.5;
      count++;
    }
  }
  return count ? [sx / count, sy / count] : null;
}
