// 轻量纯 Node RGBA PNG 编解码与原子写入（零依赖，严格校验签名/IHDR/CRC/防炸弹上限）。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

export const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
export const MAX_PNG_DIM = 8192;
export const MAX_PNG_PIXELS = 67_108_864;
export const MAX_PNG_BYTES = 128 * 1024 * 1024;
const CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  CRC_TABLE[i] = c >>> 0;
}
export function lookdevError(code, message) {
  const err = new Error(`[${code}] ${message}`);
  err.code = code;
  return err;
}
export function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function assertDims(width, height) {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) throw lookdevError('PNG_INVALID_DIM', `invalid dimensions: ${width}x${height}`);
  if (width > MAX_PNG_DIM || height > MAX_PNG_DIM || width * height > MAX_PNG_PIXELS) throw lookdevError('PNG_DIM_EXCEEDED', `dimensions exceed cap (${MAX_PNG_DIM}): ${width}x${height}`);
}
function paeth(a, b, c) {
  const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}
function makeChunk(type, data) {
  const buf = Buffer.allocUnsafe(12 + data.length);
  buf.writeUInt32BE(data.length, 0);
  buf.write(type, 4, 4, 'ascii');
  data.copy(buf, 8);
  buf.writeUInt32BE(crc32(buf.subarray(4, 8 + data.length)), 8 + data.length);
  return buf;
}
export function encodePng(width, height, rgba) {
  assertDims(width, height);
  const expected = width * height * 4;
  if (!rgba || rgba.length !== expected) throw lookdevError('PNG_BUFFER_MISMATCH', `expected ${expected} RGBA bytes, got ${rgba?.length ?? 0}`);
  const stride = width * 4, raw = Buffer.allocUnsafe(height * (1 + stride));
  for (let y = 0; y < height; y++) {
    raw[y * (1 + stride)] = 0;
    Buffer.from(rgba.buffer, rgba.byteOffset + y * stride, stride).copy(raw, y * (1 + stride) + 1);
  }
  const ihdr = Buffer.allocUnsafe(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([PNG_SIGNATURE, makeChunk('IHDR', ihdr), makeChunk('IDAT', zlib.deflateSync(raw, { level: 6 })), makeChunk('IEND', Buffer.alloc(0))]);
}
export function decodePng(input) {
  if (!(input instanceof Uint8Array) || input.length < 33 || input.length > MAX_PNG_BYTES) throw lookdevError('PNG_INVALID_INPUT', 'PNG buffer missing, truncated, or exceeds size cap');
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  if (!buf.subarray(0, 8).equals(PNG_SIGNATURE)) throw lookdevError('PNG_BAD_SIGNATURE', 'invalid PNG magic signature');
  let offset = 8, width = 0, height = 0, bpp = 0, colorType = -1, sawIhdr = false, sawIend = false;
  const idat = [];
  while (offset < buf.length) {
    if (offset + 12 > buf.length) throw lookdevError('PNG_TRUNCATED', `truncated chunk at ${offset}`);
    const len = buf.readUInt32BE(offset);
    if (offset + 12 + len > buf.length) throw lookdevError('PNG_TRUNCATED', `chunk overruns buffer at ${offset}`);
    const type = buf.subarray(offset + 4, offset + 8).toString('ascii');
    const data = buf.subarray(offset + 8, offset + 8 + len);
    if (crc32(buf.subarray(offset + 4, offset + 8 + len)) !== buf.readUInt32BE(offset + 8 + len)) throw lookdevError('PNG_CRC_MISMATCH', `CRC mismatch in chunk ${type}`);
    offset += 12 + len;
    if (!sawIhdr) {
      if (type !== 'IHDR' || len !== 13) throw lookdevError('PNG_BAD_IHDR', 'first chunk must be 13-byte IHDR');
      width = data.readUInt32BE(0); height = data.readUInt32BE(4); assertDims(width, height); colorType = data[9];
      if (data[8] !== 8 || (colorType !== 2 && colorType !== 6) || data[10] || data[11] || data[12]) throw lookdevError('PNG_UNSUPPORTED', `unsupported PNG format (depth=${data[8]}, color=${colorType})`);
      bpp = colorType === 6 ? 4 : 3; sawIhdr = true;
    } else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') { sawIend = true; break; }
  }
  if (!sawIhdr || !sawIend || idat.length === 0) throw lookdevError('PNG_TRUNCATED', 'missing IHDR, IDAT, or IEND');
  const stride = width * bpp, expected = height * (1 + stride);
  let inflated;
  try { inflated = zlib.inflateSync(Buffer.concat(idat), { maxOutputLength: expected }); }
  catch (err) { throw lookdevError('PNG_INFLATE_FAILED', `IDAT inflate failed: ${err.message}`); }
  if (inflated.length !== expected) throw lookdevError('PNG_TRUNCATED', `expected ${expected} raw bytes, got ${inflated.length}`);
  const raw = new Uint8Array(width * height * bpp);
  for (let y = 0; y < height; y++) {
    const f = inflated[y * (1 + stride)], src = y * (1 + stride) + 1, dst = y * stride;
    if (f > 4) throw lookdevError('PNG_BAD_FILTER', `invalid filter ${f} on row ${y}`);
    for (let i = 0; i < stride; i++) {
      const x = inflated[src + i], a = i >= bpp ? raw[dst + i - bpp] : 0;
      const b = y > 0 ? raw[dst - stride + i] : 0, c = y > 0 && i >= bpp ? raw[dst - stride + i - bpp] : 0;
      raw[dst + i] = (f === 0 ? x : f === 1 ? x + a : f === 2 ? x + b : f === 3 ? x + ((a + b) >> 1) : x + paeth(a, b, c)) & 0xff;
    }
  }
  if (colorType === 6) return { width, height, rgba: raw };
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0, j = 0; i < width * height; i++, j += 3) {
    rgba[i * 4] = raw[j]; rgba[i * 4 + 1] = raw[j + 1]; rgba[i * 4 + 2] = raw[j + 2]; rgba[i * 4 + 3] = 255;
  }
  return { width, height, rgba };
}
export function readFileNoFollow(absPath, { maxBytes = MAX_PNG_BYTES, rejectHardLink = true, statOnly = false, errCode = 'PATH_TRAVERSAL' } = {}) {
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
  let fd;
  try { fd = fs.openSync(absPath, flags); } catch (err) { throw lookdevError(err?.code === 'ELOOP' ? 'PATH_TRAVERSAL' : errCode, `cannot open file safely: ${path.basename(absPath)} (${err?.code ?? err?.message})`); }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw lookdevError(errCode, `not a regular file: ${path.basename(absPath)}`);
    if (rejectHardLink && st.nlink > 1) throw lookdevError('PATH_TRAVERSAL', `hardlink rejected: ${path.basename(absPath)}`);
    if (statOnly) return null;
    if (st.size > maxBytes) throw lookdevError('PNG_INVALID_INPUT', `file exceeds byte cap (${maxBytes}): ${path.basename(absPath)}`);
    const buf = Buffer.allocUnsafe(st.size);
    let off = 0;
    while (off < st.size) { const n = fs.readSync(fd, buf, off, st.size - off, off); if (n === 0) break; off += n; }
    return off === st.size ? buf : buf.subarray(0, off);
  } finally { fs.closeSync(fd); }
}
export function writePngAtomic(filePath, pngBuf) {
  if (!Buffer.isBuffer(pngBuf) || pngBuf.length < 33 || !pngBuf.subarray(0, 8).equals(PNG_SIGNATURE)) throw lookdevError('PNG_INVALID_INPUT', 'refusing to write invalid PNG buffer');
  const abs = path.resolve(filePath);
  const tmp = path.join(path.dirname(abs), `.${path.basename(abs)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  try {
    fs.writeFileSync(tmp, pngBuf, { flag: 'wx' });
    fs.renameSync(tmp, abs);
    return abs;
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch { /* temp file may not exist */ }
    throw lookdevError('PNG_WRITE_FAILED', `atomic write failed for ${path.basename(abs)}: ${err.message}`);
  }
}
