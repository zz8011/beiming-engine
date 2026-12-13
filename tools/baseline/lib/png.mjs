// 北冥仓库 · 基线工具 PNG 读写：复用公共内核 core/foundation/png.mjs（含 IEND/CRC 校验、8/16 位、tRNS 与原生 zlib.crc32），
// 按基线约定提供 8 位 RGB 接口与像素哈希。
//
//   decodePNG(buf)                    → { width, height, rgb }   rgb 是去掉 α 的 RGB 字节（截图背景不透明，α 恒为 255）
//   encodePNG({ width, height, rgb }) → Buffer
//   pixelSha256(img)                  → 像素哈希：sha256("RGB8 <宽>x<高>\n" + RGB 字节)。只看像素，不受 PNG 压缩参数影响
import crypto from 'node:crypto';
import { PngError, decodePng, encodePng } from '../../../core/foundation/png.mjs';

export function decodePNG(buf) {
  const { width, height, data } = decodePng(buf);
  const n = width * height;
  const rgb = Buffer.allocUnsafe(n * 3);
  for (let i = 0, o = 0, s = 0; i < n; i++, o += 3, s += 4) {
    rgb[o] = data[s];
    rgb[o + 1] = data[s + 1];
    rgb[o + 2] = data[s + 2];
  }
  return { width, height, rgb };
}

export function encodePNG({ width, height, rgb }) {
  if (!rgb || rgb.length !== width * height * 3) throw new PngError('encodePNG：RGB 字节数与宽高不符');
  return encodePng({ width, height, data: rgb, channels: 3 });
}

export function pixelSha256({ width, height, rgb }) {
  return crypto.createHash('sha256').update(`RGB8 ${width}x${height}\n`).update(rgb).digest('hex');
}
