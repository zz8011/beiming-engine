// 北冥引擎 · 零依赖纯 Node PNG 解码器（支持 8-bit RGB/RGBA、全 5 种 PNG 滤波与 CRC32 校验，输出 rgba8）。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import { inflateSync } from 'node:zlib';

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MAX_PNG_DIM = 16384;

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf, start, end) {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/** 零依赖纯 Node PNG 解码器：校验签名、CRC32、IHDR、IDAT 解压、5 种 PNG filter 还原并输出 rgba8 Buffer。 */
export function decodePngToRgba8(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 33 || !buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new Error('缺少合法 PNG 文件签名');
  }
  let offset = 8;
  let ihdr = null;
  let sawIend = false;
  const idatChunks = [];

  while (offset + 12 <= buf.length) {
    const length = buf.readUInt32BE(offset);
    const type = buf.toString('ascii', offset + 4, offset + 8);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > buf.length) throw new Error(`PNG 块 ${type} 长度越界`);
    const expectedCrc = buf.readUInt32BE(dataEnd);
    const actualCrc = crc32(buf, offset + 4, dataEnd);
    if (actualCrc !== expectedCrc) throw new Error(`PNG 块 ${type} CRC32 校验失败`);

    if (ihdr === null) {
      if (type !== 'IHDR' || length !== 13) throw new Error('PNG 首个块必须是 13 字节 IHDR');
      const width = buf.readUInt32BE(dataStart);
      const height = buf.readUInt32BE(dataStart + 4);
      const bitDepth = buf[dataStart + 8];
      const colorType = buf[dataStart + 9];
      const compression = buf[dataStart + 10];
      const filterMethod = buf[dataStart + 11];
      const interlace = buf[dataStart + 12];
      if (width === 0 || height === 0 || width > MAX_PNG_DIM || height > MAX_PNG_DIM) {
        throw new Error(`PNG 尺寸非法：${width}x${height}`);
      }
      if (bitDepth !== 8) throw new Error(`不支持的 PNG 位深：${bitDepth}（仅支持 8-bit）`);
      if (colorType !== 2 && colorType !== 6) {
        throw new Error(`不支持的 PNG 颜色类型：${colorType}（仅支持 RGB=2 与 RGBA=6）`);
      }
      if (compression !== 0 || filterMethod !== 0) {
        throw new Error(`不支持的 PNG 压缩/滤波方法：compression=${compression}, filter=${filterMethod}`);
      }
      if (interlace !== 0) throw new Error(`不支持隔行扫描 PNG（interlace=${interlace}）`);
      ihdr = { width, height, colorType };
    } else if (type === 'IDAT') {
      idatChunks.push(buf.subarray(dataStart, dataEnd));
    } else if (type === 'IEND') {
      sawIend = true;
      break;
    }
    offset = dataEnd + 4;
  }

  if (!ihdr || idatChunks.length === 0 || !sawIend) {
    throw new Error('PNG 结构不完整（缺少 IHDR、IDAT 或 IEND）');
  }

  const inflated = inflateSync(Buffer.concat(idatChunks));
  const { width, height, colorType } = ihdr;
  const bpp = colorType === 6 ? 4 : 3;
  const stride = width * bpp;
  const expectedBytes = height * (1 + stride);
  if (inflated.length !== expectedBytes) {
    throw new Error(`PNG 解压长度不符：实际 ${inflated.length}，期望 ${expectedBytes}`);
  }

  const rgba = Buffer.allocUnsafe(width * height * 4);
  let prev = new Uint8Array(stride);
  let cur = new Uint8Array(stride);
  let inPos = 0;

  for (let y = 0; y < height; y++) {
    const filterType = inflated[inPos++];
    if (filterType === 0) {
      for (let x = 0; x < stride; x++) cur[x] = inflated[inPos++];
    } else if (filterType === 1) {
      for (let x = 0; x < stride; x++) {
        const left = x >= bpp ? cur[x - bpp] : 0;
        cur[x] = (inflated[inPos++] + left) & 0xff;
      }
    } else if (filterType === 2) {
      for (let x = 0; x < stride; x++) {
        cur[x] = (inflated[inPos++] + prev[x]) & 0xff;
      }
    } else if (filterType === 3) {
      for (let x = 0; x < stride; x++) {
        const left = x >= bpp ? cur[x - bpp] : 0;
        cur[x] = (inflated[inPos++] + ((left + prev[x]) >> 1)) & 0xff;
      }
    } else if (filterType === 4) {
      for (let x = 0; x < stride; x++) {
        const left = x >= bpp ? cur[x - bpp] : 0;
        const up = prev[x];
        const upLeft = x >= bpp ? prev[x - bpp] : 0;
        cur[x] = (inflated[inPos++] + paethPredictor(left, up, upLeft)) & 0xff;
      }
    } else {
      throw new Error(`非法 PNG 滤波类型：${filterType}`);
    }

    const rowOut = y * width * 4;
    if (colorType === 6) {
      rgba.set(cur, rowOut);
    } else {
      for (let px = 0; px < width; px++) {
        const src = px * 3;
        const dst = rowOut + px * 4;
        rgba[dst] = cur[src];
        rgba[dst + 1] = cur[src + 1];
        rgba[dst + 2] = cur[src + 2];
        rgba[dst + 3] = 255;
      }
    }
    const swap = prev;
    prev = cur;
    cur = swap;
  }

  return { width, height, rgba };
}
