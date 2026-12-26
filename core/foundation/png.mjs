// 北冥仓库 · 公共最小 PNG 编解码内核（只靠 Node 自带 zlib，不引第三方包）。
//   PngError                                         PNG 解析 / 编码错误类（code 字段：如 png.forbidden-chunk）
//   FORBIDDEN_PNG_CHUNKS                             拒收块表：acTL / fcTL / fdAT（APNG 动图）与 eXIf（EXIF 元数据）；
//                                                    chunks() 是所有读口的唯一入口，碰到就抛 PngError(code='png.forbidden-chunk')
//   readPngInfo(buf) → { width, height, bitDepth, colorType, interlace, chunks, srgb, gamma, iccp, text }
//   decodePng(buf)   → { width, height, channels: 4, data: Uint8Array(RGBA, 8 位) }
//                      支持色彩类型 0/2/3/4/6、位深 8/16（16 位取高字节）、tRNS 透明块、chunk CRC32 与 IEND 截断校验；
//                      不支持隔行扫描（Adam7）与 1/2/4 位深
//   decodePng16(buf, { scale8 = true } = {}) → { width, height, bitDepth, colorType, hasAlpha, data: Uint16Array(RGB 0..65535，无 YUV 转换) }
//                      色彩类型 0/2/6，位深 8（scale8=true 时 ×257 展开成 16 位强度；scale8=false 保留 0..255 原始整数给 ID Pass 分类标签）/16，非隔行；
//                      给 16 位块差门禁与 ID Pass shotcheck（tools/blender-farm/shotcheck.mjs）用
//   encodePng({ width, height, data, channels = 4 }) → Buffer   8 位灰度 / RGB / RGBA，滤波 0（优先原生 zlib.crc32，缺时回退纯 JS CRC32）
// 纯函数，不碰文件系统；由 tools/plates/lib.mjs、engine/offscreen 与 tools/baseline/lib/png.mjs 等统一复用。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import zlib from 'node:zlib';

const SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
// 拒收的块：APNG 动图（acTL/fcTL/fdAT）能拿第一帧骗过静态检查，eXIf 可带方向 / 元数据改写画面解释。
export const FORBIDDEN_PNG_CHUNKS = Object.freeze(['acTL', 'fcTL', 'fdAT', 'eXIf']);

export class PngError extends Error {
  constructor(m, code = null) {
    super(m);
    this.name = 'PngError';
    this.code = code;
  }
}

function asBuffer(buf) {
  if (Buffer.isBuffer(buf)) return buf;
  if (buf instanceof Uint8Array) return Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength);
  throw new PngError('不是 PNG 文件（文件头不对）');
}

let crcTable = null;
function jsCrc32(buf) {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
      crcTable[n] = c >>> 0;
    }
  }
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function crc32(buf) {
  return typeof zlib.crc32 === 'function' ? (zlib.crc32(buf) >>> 0) : jsCrc32(buf);
}

function* chunks(rawBuf) {
  const buf = asBuffer(rawBuf);
  if (buf.length < 8 || !buf.subarray(0, 8).equals(SIG)) throw new PngError('不是 PNG 文件（文件头不对）');
  let p = 8;
  while (p + 8 <= buf.length) {
    const len = buf.readUInt32BE(p);
    const type = buf.toString('latin1', p + 4, p + 8);
    if (FORBIDDEN_PNG_CHUNKS.includes(type)) {
      throw new PngError(`拒收 PNG 的 ${type} 块：${type === 'eXIf' ? 'EXIF 元数据' : 'APNG 动图'}不在静态验收范围内（只收单帧静态 PNG）`, 'png.forbidden-chunk');
    }
    if (p + 12 + len > buf.length) throw new PngError(`PNG 被截断（${type} 块不完整）`);
    const expected = buf.readUInt32BE(p + 8 + len);
    const actual = crc32(buf.subarray(p + 4, p + 8 + len));
    if (actual !== expected) throw new PngError(`PNG 数据块 ${type} CRC 校验失败`);
    yield { type, data: buf.subarray(p + 8, p + 8 + len) };
    p += 12 + len;
    if (type === 'IEND') return;
  }
  throw new PngError('PNG 没有 IEND（文件不完整）');
}

export function readPngInfo(buf) {
  const info = { chunks: [], srgb: null, gamma: null, iccp: null, text: {} };
  for (const c of chunks(buf)) {
    info.chunks.push(c.type);
    if (c.type === 'IHDR') {
      if (c.data.length !== 13) throw new PngError(`PNG IHDR 块长度应为 13 字节，收到 ${c.data.length}`);
      Object.assign(info, {
        width: c.data.readUInt32BE(0),
        height: c.data.readUInt32BE(4),
        bitDepth: c.data[8],
        colorType: c.data[9],
        interlace: c.data[12],
      });
    } else if (c.type === 'sRGB' && c.data.length >= 1) info.srgb = c.data[0];
    else if (c.type === 'gAMA' && c.data.length >= 4) info.gamma = c.data.readUInt32BE(0) / 100000;
    else if (c.type === 'iCCP') info.iccp = c.data.toString('latin1', 0, Math.max(0, c.data.indexOf(0)));
    else if (c.type === 'tEXt') {
      const z = c.data.indexOf(0);
      if (z > 0) info.text[c.data.toString('latin1', 0, z)] = c.data.toString('latin1', z + 1);
    }
  }
  if (!info.width || !info.height) throw new PngError('PNG 缺 IHDR 或宽高非法');
  return info;
}

const paeth = (a, b, c) => {
  const p = a + b - c;
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
};

export function decodePng(buf) {
  let ihdr = null, plte = null, trns = null;
  const idat = [];
  for (const c of chunks(buf)) {
    if (c.type === 'IHDR') ihdr = c.data;
    else if (c.type === 'PLTE') plte = c.data;
    else if (c.type === 'tRNS') trns = c.data;
    else if (c.type === 'IDAT') idat.push(c.data);
  }
  if (!ihdr || ihdr.length !== 13) throw new PngError('PNG 缺 IHDR');
  const W = ihdr.readUInt32BE(0), H = ihdr.readUInt32BE(4), depth = ihdr[8], ct = ihdr[9], inter = ihdr[12];
  if (!W || !H) throw new PngError(`PNG 宽高非法（${W}×${H}）`);
  const ch = CHANNELS[ct];
  if (!ch) throw new PngError(`不认识的 PNG 色彩类型 ${ct}`);
  if (inter) throw new PngError('不支持隔行扫描（Adam7）的 PNG：先另存为非隔行');
  if (depth !== 8 && depth !== 16) throw new PngError(`不支持位深 ${depth}：先转成 8 位 PNG`);
  if (ct === 3 && depth !== 8) throw new PngError(`索引色 PNG 不支持位深 ${depth}`);
  if (ct === 3 && (!plte || plte.length < 3 || plte.length % 3 !== 0)) throw new PngError('索引色 PNG 缺合法 PLTE');

  let trnsGray = -1, trnsRgb = null;
  if (ct === 0 && trns) {
    if (trns.length !== 2) throw new PngError(`灰度 PNG 的 tRNS 块长度应为 2 字节，收到 ${trns.length}`);
    trnsGray = trns.readUInt16BE(0);
  } else if (ct === 2 && trns) {
    if (trns.length !== 6) throw new PngError(`真彩 PNG 的 tRNS 块长度应为 6 字节，收到 ${trns.length}`);
    trnsRgb = [trns.readUInt16BE(0), trns.readUInt16BE(2), trns.readUInt16BE(4)];
  }

  let raw;
  try {
    raw = zlib.inflateSync(Buffer.concat(idat));
  } catch (e) {
    throw new PngError(`PNG 像素数据损坏（${e.message}）`);
  }
  const bpp = (ch * depth) / 8, stride = W * bpp;
  if (raw.length < H * (stride + 1)) throw new PngError('PNG 像素数据不完整');

  const cur = new Uint8Array(stride), prev = new Uint8Array(stride);
  const out = new Uint8Array(W * H * 4);
  const step = depth / 8;
  const plteEntries = plte ? plte.length / 3 : 0;

  for (let y = 0; y < H; y++) {
    const f = raw[y * (stride + 1)];
    const row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0, b = prev[i], c = i >= bpp ? prev[i - bpp] : 0, x = row[i];
      if (f === 0) cur[i] = x;
      else if (f === 1) cur[i] = (x + a) & 255;
      else if (f === 2) cur[i] = (x + b) & 255;
      else if (f === 3) cur[i] = (x + ((a + b) >> 1)) & 255;
      else if (f === 4) cur[i] = (x + paeth(a, b, c)) & 255;
      else throw new PngError(`第 ${y} 行的滤波类型 ${f} 不合法`);
    }
    for (let x = 0; x < W; x++) {
      const s = x * bpp, o = (y * W + x) * 4;
      const v = k => cur[s + k * step];      // 16 位取高字节
      const sample = k => (depth === 16 ? (cur[s + k * 2] << 8) | cur[s + k * 2 + 1] : cur[s + k]);
      if (ct === 6) {
        out[o] = v(0); out[o + 1] = v(1); out[o + 2] = v(2); out[o + 3] = v(3);
      } else if (ct === 2) {
        out[o] = v(0); out[o + 1] = v(1); out[o + 2] = v(2);
        out[o + 3] = trnsRgb && sample(0) === trnsRgb[0] && sample(1) === trnsRgb[1] && sample(2) === trnsRgb[2] ? 0 : 255;
      } else if (ct === 0) {
        out[o] = out[o + 1] = out[o + 2] = v(0);
        out[o + 3] = trnsGray >= 0 && sample(0) === trnsGray ? 0 : 255;
      } else if (ct === 4) {
        out[o] = out[o + 1] = out[o + 2] = v(0); out[o + 3] = v(1);
      } else {
        const idx = cur[s];
        if (idx >= plteEntries) throw new PngError(`索引色 PNG 调色板索引 ${idx} 越界（共 ${plteEntries} 项）`);
        out[o] = plte[idx * 3]; out[o + 1] = plte[idx * 3 + 1]; out[o + 2] = plte[idx * 3 + 2];
        out[o + 3] = trns && idx < trns.length ? trns[idx] : 255;
      }
    }
    prev.set(cur);
  }
  return { width: W, height: H, channels: 4, data: out };
}

/** 16 位 RGB 解码（0..65535，无 YUV 转换）：色彩类型 0/2/6，位深 8/16，非隔行；8 位 alpha 仅保留标记。
 *  scale8 默认 true：8 位样本 ×257 展成 16 位强度（图像差分用）；scale8:false 保留原始整数（8 位 0..255 / 16 位 0..65535，ID Pass 分类标签用）。 */
export function decodePng16(rawBuf, { scale8 = true } = {}) {
  let ihdr = null; const idat = [];
  for (const c of chunks(rawBuf)) { if (c.type === 'IHDR') ihdr = c.data; else if (c.type === 'IDAT') idat.push(c.data); }
  if (!ihdr || ihdr.length !== 13) throw new PngError('PNG 缺 IHDR');
  const W = ihdr.readUInt32BE(0), H = ihdr.readUInt32BE(4), depth = ihdr[8], ct = ihdr[9], inter = ihdr[12];
  if (!W || !H) throw new PngError(`PNG 宽高非法（${W}×${H}）`);
  if (inter) throw new PngError('不支持隔行扫描（Adam7）的 PNG：先另存为非隔行');
  if (depth !== 8 && depth !== 16) throw new PngError(`不支持位深 ${depth}：先转成 8 或 16 位 PNG`);
  if (ct !== 0 && ct !== 2 && ct !== 6) throw new PngError(`decodePng16 只收灰度 / RGB / RGBA（色彩类型 0/2/6），收到 ${ct}`);
  let raw; try { raw = zlib.inflateSync(Buffer.concat(idat)); } catch (e) { throw new PngError(`PNG 像素数据损坏（${e.message}）`); }
  const srcCh = CHANNELS[ct], bpp = (srcCh * depth) / 8, stride = W * bpp;
  if (raw.length < H * (stride + 1)) throw new PngError('PNG 像素数据不完整');
  const cur = new Uint8Array(stride), prev = new Uint8Array(stride), out = new Uint16Array(W * H * 3);
  const sample = k => (depth === 16 ? (cur[k * 2] << 8) | cur[k * 2 + 1] : (scale8 ? cur[k] * 257 : cur[k]));
  for (let y = 0; y < H; y++) {
    const f = raw[y * (stride + 1)], row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0, b = prev[i], c = i >= bpp ? prev[i - bpp] : 0, x = row[i];
      if (f === 0) cur[i] = x; else if (f === 1) cur[i] = (x + a) & 255; else if (f === 2) cur[i] = (x + b) & 255;
      else if (f === 3) cur[i] = (x + ((a + b) >> 1)) & 255; else if (f === 4) cur[i] = (x + paeth(a, b, c)) & 255;
      else throw new PngError(`第 ${y} 行的滤波类型 ${f} 不合法`);
    }
    for (let x = 0; x < W; x++) {
      const o = (y * W + x) * 3;
      if (ct === 0) { const g = sample(x); out[o] = g; out[o + 1] = g; out[o + 2] = g; }
      else { out[o] = sample(x * srcCh); out[o + 1] = sample(x * srcCh + 1); out[o + 2] = sample(x * srcCh + 2); }
    }
    prev.set(cur);
  }
  return { width: W, height: H, bitDepth: depth, colorType: ct, hasAlpha: ct === 6, data: out };
}

function chunk(type, data) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, 'latin1');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, crc]);
}

export function encodePng({ width, height, data, channels = 4 }) {
  const ct = { 1: 0, 3: 2, 4: 6 }[channels];
  if (ct === undefined) throw new PngError(`encodePng 只支持 1 / 3 / 4 通道，收到 ${channels}`);
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new PngError(`encodePng：宽高必须是正整数（收到 ${width}×${height}）`);
  }
  const stride = width * channels;
  if (!data || data.length !== height * stride) {
    throw new PngError(`encodePng：像素字节数与宽高通道不符（期望 ${height * stride}，收到 ${data?.length ?? 0}）`);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = ct;
  const raw = Buffer.allocUnsafe(height * (stride + 1));
  const src = Buffer.isBuffer(data) ? data : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0;
    src.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  return Buffer.concat([SIG, chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
