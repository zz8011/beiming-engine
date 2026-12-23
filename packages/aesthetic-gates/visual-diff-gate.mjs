// Clean-room 16-bit no-YUV 5-metric visual diff & inter-frame flicker gate.
// Zero external deps, zero YUV conversion (pure RGB48 uint16 plane).
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

export const SCHEMA_VERSION = 'beiming.visual-diff-gate.v1';
export const SCALE_16_TO_8 = 257.0;
export const DEFAULT_BLOCK_SIZE = 16;
export const DEFAULT_MAX_PIXELS = 3840 * 2160 * 2;
export const DEFAULT_FAR_CHANNEL_THRESHOLD = 8.0;
export const DEFAULT_ADAPTIVE_FACTOR = 1.5;
export const DEFAULT_THRESHOLDS = Object.freeze({ largest_block: 2.0, mean_block: 0.5, mean_pixel: 1.0, far_pixels_pct: 0.5, flicker: 2.0 });
export const MAX_ADAPTIVE_CAP = Object.freeze({ largest_block: 12.0, mean_block: 4.0, mean_pixel: 6.0, far_pixels_pct: 5.0, flicker: 12.0 });
const METRIC_KEYS = Object.freeze(['largest_block', 'mean_block', 'mean_pixel', 'far_pixels_pct', 'flicker']);
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
// Reject APNG animations and EXIF metadata that can mask or rotate frame content.
const FORBIDDEN_PNG_CHUNKS = new Set(['acTL', 'fcTL', 'fdAT', 'eXIf']);
const MAX_PNG_CHUNK_LEN = 0x7fffffff;

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[n] = c >>> 0;
  }
  return table;
})();

export class VisualDiffError extends Error {
  constructor(code, message, details = null) {
    super(message);
    this.name = 'VisualDiffError';
    this.code = code;
    this.details = details;
  }
}

const fail = (code, msg, details = null) => new VisualDiffError(code, msg, details);
const crc32 = buf => {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
const isInsideRoot = (target, root) => { const rel = path.relative(root, target); return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)); };
const assertPosInt = (v, label, max = Number.MAX_SAFE_INTEGER) => { if (!Number.isInteger(v) || v <= 0 || v > max) throw fail('INVALID_INPUT', `${label} must be an integer in [1, ${max}]`); return v; };
const assertMaxPixels = v => assertPosInt(v ?? DEFAULT_MAX_PIXELS, 'maxPixels', 134_217_728);
const toBuffer = (input, label = 'input') => {
  if (Buffer.isBuffer(input)) return input;
  if (input instanceof Uint8Array) return Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  throw fail('INVALID_INPUT', `${label} must be a Buffer or Uint8Array`);
};

function resolveSafeFilePath(filePath, allowedRoot = null) {
  if (typeof filePath !== 'string' || !filePath.trim()) throw fail('INVALID_INPUT', 'file path must be a non-empty string');
  if (filePath.includes('\0')) throw fail('PATH_ESCAPE', 'file path contains NUL byte');
  let absRoot = null;
  let realRoot = null;
  if (allowedRoot != null) {
    if (typeof allowedRoot !== 'string' || !allowedRoot.trim() || allowedRoot.includes('\0')) throw fail('INVALID_INPUT', 'allowedRoot must be a valid non-empty path');
    absRoot = path.resolve(allowedRoot);
    if (!fs.existsSync(absRoot)) throw fail('INVALID_INPUT', `allowedRoot does not exist: ${allowedRoot}`);
    realRoot = fs.realpathSync(absRoot);
  }
  const absTarget = absRoot ? path.resolve(absRoot, filePath) : path.resolve(filePath);
  if (absRoot && !isInsideRoot(absTarget, absRoot)) throw fail('PATH_ESCAPE', `path escapes allowedRoot: ${filePath}`);
  let lstat;
  try { lstat = fs.lstatSync(absTarget); } catch (err) { throw fail('INVALID_INPUT', `file not found or unreadable: ${filePath} (${err.code || err.message})`); }
  let resolved = absTarget;
  if (realRoot) {
    let realTarget;
    try {
      realTarget = fs.realpathSync(absTarget);
    } catch {
      if (lstat.isSymbolicLink()) {
        const linkDest = path.resolve(path.dirname(absTarget), fs.readlinkSync(absTarget));
        if (!isInsideRoot(linkDest, realRoot) && !isInsideRoot(linkDest, absRoot)) throw fail('PATH_ESCAPE', `dangling symlink escapes allowedRoot: ${filePath}`);
      }
      throw fail('INVALID_INPUT', `file target does not exist: ${filePath}`);
    }
    if (!isInsideRoot(realTarget, realRoot)) throw fail('PATH_ESCAPE', `symlink target escapes allowedRoot: ${filePath}`);
    resolved = realTarget;
  }
  if (!fs.statSync(resolved).isFile()) throw fail('INVALID_INPUT', `path is not a regular file: ${filePath}`);
  return resolved;
}

const isAsciiType = b => { for (let i = 0; i < 4; i++) { if (!((b[i] >= 65 && b[i] <= 90) || (b[i] >= 97 && b[i] <= 122))) return false; } return true; };

function parsePngChunks(buf, maxPixels) {
  const err = (code, message, chunkTypes = [], forbiddenChunks = []) => ({ ok: false, code, message, chunkTypes, forbiddenChunks });
  if (buf.length < 8 || !buf.subarray(0, 8).equals(PNG_SIGNATURE)) return err('PNG_CORRUPT', 'invalid PNG signature');
  const chunkTypes = [];
  const idatChunks = [];
  const forbiddenChunks = [];
  let ihdr = null;
  let seenIend = false;
  let offset = 8;

  while (offset < buf.length) {
    if (buf.length - offset < 12) return err('PNG_CORRUPT', 'truncated PNG chunk header', chunkTypes, forbiddenChunks);
    const len = buf.readUInt32BE(offset);
    if (len > MAX_PNG_CHUNK_LEN || offset + 12 + len > buf.length) return err('PNG_CORRUPT', `invalid chunk length ${len} at ${offset}`, chunkTypes, forbiddenChunks);
    const typeSlice = buf.subarray(offset + 4, offset + 8);
    if (!isAsciiType(typeSlice)) return err('PNG_CORRUPT', `non-ASCII chunk type at ${offset}`, chunkTypes, forbiddenChunks);
    const type = typeSlice.toString('ascii');
    const data = buf.subarray(offset + 8, offset + 8 + len);
    if (crc32(buf.subarray(offset + 4, offset + 8 + len)) !== buf.readUInt32BE(offset + 8 + len)) return err('PNG_CORRUPT', `CRC32 mismatch in ${type}`, chunkTypes, forbiddenChunks);
    chunkTypes.push(type);
    if (FORBIDDEN_PNG_CHUNKS.has(type)) {
      forbiddenChunks.push(type);
      return err('PNG_FORBIDDEN_CHUNK', `forbidden PNG chunk: ${type}`, chunkTypes, forbiddenChunks);
    }
    if (type === 'IHDR') {
      if (ihdr || chunkTypes.length !== 1 || len !== 13) return err('PNG_CORRUPT', 'invalid or misplaced IHDR chunk', chunkTypes, forbiddenChunks);
      const width = data.readUInt32BE(0), height = data.readUInt32BE(4);
      const [bitDepth, colorType, compression, filter, interlace] = [data[8], data[9], data[10], data[11], data[12]];
      if (width <= 0 || height <= 0 || width > maxPixels || height > maxPixels || width * height > maxPixels) return err('PNG_CORRUPT', `PNG dimensions ${width}x${height} invalid or exceed maxPixels=${maxPixels}`, chunkTypes, forbiddenChunks);
      if ((bitDepth !== 8 && bitDepth !== 16) || (colorType !== 2 && colorType !== 6)) return err('PNG_CORRUPT', `unsupported PNG format bitDepth=${bitDepth} colorType=${colorType}`, chunkTypes, forbiddenChunks);
      if (compression !== 0 || filter !== 0 || interlace !== 0) return err('PNG_CORRUPT', `unsupported PNG compression/filter/interlace (${compression}/${filter}/${interlace})`, chunkTypes, forbiddenChunks);
      ihdr = { width, height, bitDepth, colorType, interlace, hasAlpha: colorType === 6 };
    } else if (type === 'IDAT') {
      if (!ihdr) return err('PNG_CORRUPT', 'IDAT before IHDR', chunkTypes, forbiddenChunks);
      idatChunks.push(data);
    } else if (type === 'IEND') {
      if (len !== 0 || offset + 12 + len !== buf.length) return err('PNG_CORRUPT', 'invalid IEND or trailing bytes after IEND', chunkTypes, forbiddenChunks);
      seenIend = true;
      break;
    }
    offset += 12 + len;
  }
  if (!ihdr || !idatChunks.length || !seenIend) return err('PNG_CORRUPT', 'PNG missing required IHDR/IDAT/IEND chunk', chunkTypes, forbiddenChunks);
  return { ok: true, code: 'OK', ...ihdr, chunkTypes, idatChunks, forbiddenChunks };
}

export function inspectPngSecurity(input, options = {}) {
  const maxPixels = assertMaxPixels(options.maxPixels);
  let buf;
  try {
    buf = typeof input === 'string' ? fs.readFileSync(resolveSafeFilePath(input, options.allowedRoot ?? null)) : toBuffer(input, 'PNG input');
  } catch (err) {
    return { ok: false, code: err instanceof VisualDiffError ? err.code : 'INVALID_INPUT', message: err.message, chunkTypes: [], forbiddenChunks: [] };
  }
  const parsed = parsePngChunks(buf, maxPixels);
  if (!parsed.ok) return parsed;
  const { idatChunks, ...summary } = parsed;
  return { ...summary, idatCount: idatChunks.length };
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  return (pa <= pb && pa <= Math.abs(p - c)) ? a : (pb <= Math.abs(p - c) ? b : c);
}

export function decodePngToRgb16(input, options = {}) {
  const maxPixels = assertMaxPixels(options.maxPixels);
  const buf = typeof input === 'string' ? fs.readFileSync(resolveSafeFilePath(input, options.allowedRoot ?? null)) : toBuffer(input, 'PNG input');
  const parsed = parsePngChunks(buf, maxPixels);
  if (!parsed.ok) throw fail(parsed.code, parsed.message);
  const { width, height, bitDepth, colorType, hasAlpha, idatChunks } = parsed;
  const bpp = (hasAlpha ? 4 : 3) * (bitDepth === 16 ? 2 : 1);
  const stride = width * bpp, expectedRawLen = (stride + 1) * height;
  if (!Number.isSafeInteger(expectedRawLen) || expectedRawLen <= 0) throw fail('PNG_CORRUPT', 'decoded PNG buffer size overflow');
  let raw;
  try { raw = zlib.inflateSync(Buffer.concat(idatChunks), { maxOutputLength: expectedRawLen }); } catch (err) { throw fail('PNG_CORRUPT', `PNG zlib inflate failed: ${err.message}`); }
  if (raw.length !== expectedRawLen) throw fail('PNG_CORRUPT', `PNG inflated length mismatch: expected ${expectedRawLen}, got ${raw.length}`);
  const out = new Uint16Array(width * height * 3), prevRow = new Uint8Array(stride), curRow = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1);
    const ftype = raw[rowStart];
    if (ftype > 4) throw fail('PNG_CORRUPT', `invalid PNG filter type ${ftype} at row ${y}`);
    for (let x = 0; x < stride; x++) {
      const val = raw[rowStart + 1 + x];
      const a = x >= bpp ? curRow[x - bpp] : 0;
      const b = prevRow[x];
      const c = x >= bpp ? prevRow[x - bpp] : 0;
      const recon = ftype === 0 ? val : ftype === 1 ? val + a : ftype === 2 ? val + b : ftype === 3 ? val + ((a + b) >>> 1) : val + paeth(a, b, c);
      curRow[x] = recon & 0xff;
    }
    const rowDst = y * width * 3;
    for (let x = 0; x < width; x++) {
      const s = x * bpp;
      const d = rowDst + x * 3;
      if (bitDepth === 16) {
        out[d] = (curRow[s] << 8) | curRow[s + 1]; out[d + 1] = (curRow[s + 2] << 8) | curRow[s + 3]; out[d + 2] = (curRow[s + 4] << 8) | curRow[s + 5];
      } else {
        out[d] = curRow[s] * 257; out[d + 1] = curRow[s + 1] * 257; out[d + 2] = curRow[s + 2] * 257;
      }
    }
    prevRow.set(curRow);
  }
  return { width, height, data: out, hasAlpha, bitDepth, colorType };
}

function parsePamFrames(buf, width, height, frameCount) {
  const frameBytes = width * height * 6, sampleCount = width * height * 3, frames = [];
  let offset = 0;
  while (offset < buf.length) {
    if (frames.length >= frameCount) throw fail('FFMPEG_FRAME_COUNT_MISMATCH', `unexpected trailing data after ${frameCount} PAM frame(s)`);
    if (buf.subarray(offset, offset + 3).toString('ascii') !== 'P7\n') throw fail('FFMPEG_FAILED', `invalid PAM header magic at byte ${offset}`);
    const endIdx = buf.indexOf('ENDHDR\n', offset + 3, 'ascii');
    if (endIdx < 0 || endIdx - offset > 512) throw fail('FFMPEG_FAILED', `missing or oversized PAM ENDHDR at byte ${offset}`);
    const hdr = {};
    for (const line of buf.subarray(offset + 3, endIdx).toString('ascii').split('\n')) {
      if (!line) continue;
      const m = /^([A-Z]+)\s+(\S+)$/.exec(line);
      if (!m || m[1] in hdr) throw fail('FFMPEG_FAILED', `malformed or duplicate PAM header line: ${line}`);
      hdr[m[1]] = m[2];
    }
    const w = Number(hdr.WIDTH), h = Number(hdr.HEIGHT), depth = Number(hdr.DEPTH), maxval = Number(hdr.MAXVAL);
    if (!Number.isInteger(w) || !Number.isInteger(h) || w !== width || h !== height) {
      throw fail('FFMPEG_DIMENSION_MISMATCH', `PAM frame ${frames.length} dimensions ${hdr.WIDTH}x${hdr.HEIGHT} != expected ${width}x${height}`);
    }
    if (depth !== 3 || maxval !== 65535 || hdr.TUPLTYPE !== 'RGB') {
      throw fail('FFMPEG_FAILED', `unsupported PAM format DEPTH=${hdr.DEPTH} MAXVAL=${hdr.MAXVAL} TUPLTYPE=${hdr.TUPLTYPE}`);
    }
    offset = endIdx + 7;
    if (buf.length - offset < frameBytes) throw fail('FFMPEG_FAILED', `truncated PAM frame ${frames.length} payload`);
    const data = new Uint16Array(sampleCount);
    for (let i = 0; i < sampleCount; i++) data[i] = buf.readUInt16BE(offset + i * 2);
    frames.push({ width, height, data, hasAlpha: false });
    offset += frameBytes;
  }
  if (frames.length !== frameCount) throw fail('FFMPEG_FRAME_COUNT_MISMATCH', `expected ${frameCount} PAM frame(s), got ${frames.length}`);
  return frames;
}

export function decodeMediaToRgb16ViaFfmpeg(filePath, options = {}) {
  const maxPixels = assertMaxPixels(options.maxPixels);
  const width = assertPosInt(options.width, 'width', maxPixels), height = assertPosInt(options.height, 'height', maxPixels);
  if (width * height > maxPixels) throw fail('INVALID_INPUT', `dimensions ${width}x${height} exceed maxPixels=${maxPixels}`);
  const frameCount = assertPosInt(options.frameCount ?? 1, 'frameCount', 10000);
  const maxInputBytes = assertPosInt(options.maxInputBytes ?? 256 * 1024 * 1024, 'maxInputBytes', 1024 * 1024 * 1024);
  const ffmpegBin = options.ffmpegBin ?? 'ffmpeg';
  if (typeof ffmpegBin !== 'string' || !ffmpegBin.trim() || ffmpegBin.includes('\0')) throw fail('INVALID_INPUT', 'ffmpegBin must be a non-empty string');
  const timeoutMs = options.timeoutMs ?? 30_000;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw fail('INVALID_INPUT', 'timeoutMs must be positive finite');
  const safePath = resolveSafeFilePath(filePath, options.allowedRoot ?? null);
  const st = fs.statSync(safePath);
  if (!st.isFile() || st.size <= 0 || st.size > maxInputBytes) throw fail('INVALID_INPUT', `media file empty or exceeds maxInputBytes=${maxInputBytes}`);
  const mediaBuf = fs.readFileSync(safePath);
  if (!mediaBuf.length || mediaBuf.length > maxInputBytes) throw fail('INVALID_INPUT', `media file empty or exceeds maxInputBytes=${maxInputBytes}`);
  const frameBytes = width * height * 6, expectedBytes = frameBytes * frameCount;
  if (!Number.isSafeInteger(expectedBytes) || expectedBytes <= 0) throw fail('INVALID_INPUT', 'expected PAM byte size overflow');
  const args = ['-v', 'error', '-protocol_whitelist', 'pipe', '-i', 'pipe:0', '-frames:v', String(frameCount), '-f', 'image2pipe', '-vcodec', 'pam', '-pix_fmt', 'rgb48be', 'pipe:1'];
  const runCmd = options.runCommand ?? spawnSync;
  if (typeof runCmd !== 'function') throw fail('INVALID_INPUT', 'runCommand must be a function');
  const proc = runCmd(ffmpegBin, args, { input: mediaBuf, shell: false, timeout: timeoutMs, maxBuffer: options.maxBuffer ?? (expectedBytes + frameCount * 256 + 1024), encoding: 'buffer' });
  if (proc.error && !(proc.status === 0 && !proc.signal && ['EPIPE', 'ECONNRESET', 'EOF'].includes(proc.error.code))) throw fail(proc.error.code === 'ENOENT' ? 'FFMPEG_UNAVAILABLE' : 'FFMPEG_FAILED', `ffmpeg failed (${proc.error.code || proc.error.message})`);
  if (proc.signal) throw fail('FFMPEG_FAILED', `ffmpeg terminated by signal ${proc.signal}`);
  if (proc.status !== 0) throw fail('FFMPEG_FAILED', `ffmpeg exited with status ${proc.status}${proc.stderr?.length ? `: ${proc.stderr.toString('utf8').trim().slice(0, 240)}` : ''}`);
  if (!proc.stdout?.length) throw fail('FFMPEG_FAILED', 'ffmpeg produced empty PAM output');
  return parsePamFrames(proc.stdout, width, height, frameCount);
}

function normalizeFrame(input, options, maxPixels, label) {
  if (input == null) throw fail('INVALID_INPUT', `${label} is missing`);
  if (typeof input === 'string' || Buffer.isBuffer(input) || input instanceof Uint8Array) {
    return decodePngToRgb16(input, { maxPixels, allowedRoot: options.allowedRoot ?? null });
  }
  if (typeof input !== 'object' || !(input.data instanceof Uint16Array)) {
    throw fail('INVALID_INPUT', `${label} must be an Rgb16Frame, PNG Buffer/Uint8Array, or PNG file path`);
  }
  assertPosInt(input.width, `${label}.width`, maxPixels);
  assertPosInt(input.height, `${label}.height`, maxPixels);
  if (input.width * input.height > maxPixels) throw fail('INVALID_INPUT', `${label} exceeds maxPixels=${maxPixels}`);
  if (input.data.length !== input.width * input.height * 3) throw fail('INVALID_INPUT', `${label}.data length must equal ${input.width * input.height * 3}, got ${input.data.length}`);
  return { width: input.width, height: input.height, data: input.data, hasAlpha: Boolean(input.hasAlpha) };
}

function computePairMetrics(ref, cand, blockSize, farThreshold) {
  const { width, height } = ref;
  const bxCount = Math.ceil(width / blockSize);
  const blockCount = bxCount * Math.ceil(height / blockSize);
  const sumDiff = new Float64Array(blockCount * 3);
  const blockCounts = new Uint32Array(blockCount);
  const signedBlockDiff = new Float64Array(blockCount * 3);
  let pixelAbsSum = 0;
  let farCount = 0;

  for (let y = 0; y < height; y++) {
    const byOff = ((y / blockSize) | 0) * bxCount;
    const rowOff = y * width * 3;
    for (let x = 0; x < width; x++) {
      const bIdx = byOff + ((x / blockSize) | 0);
      const b3 = bIdx * 3;
      const p = rowOff + x * 3;
      const dR = cand.data[p] - ref.data[p], dG = cand.data[p + 1] - ref.data[p + 1], dB = cand.data[p + 2] - ref.data[p + 2];
      sumDiff[b3] += dR; sumDiff[b3 + 1] += dG; sumDiff[b3 + 2] += dB;
      blockCounts[bIdx]++;
      const aR = Math.abs(dR), aG = Math.abs(dG), aB = Math.abs(dB);
      pixelAbsSum += aR + aG + aB;
      if (aR / SCALE_16_TO_8 >= farThreshold || aG / SCALE_16_TO_8 >= farThreshold || aB / SCALE_16_TO_8 >= farThreshold) farCount++;
    }
  }
  let largestBlock = 0, blockAbsSum = 0;
  for (let b = 0; b < blockCount; b++) {
    const cnt = blockCounts[b], b3 = b * 3;
    for (let c = 0; c < 3; c++) {
      const signed = (sumDiff[b3 + c] / cnt) / SCALE_16_TO_8;
      signedBlockDiff[b3 + c] = signed;
      const abs = Math.abs(signed);
      if (abs > largestBlock) largestBlock = abs;
      blockAbsSum += abs;
    }
  }
  const pixelCount = width * height;
  return {
    largest_block: largestBlock,
    mean_block: blockAbsSum / (blockCount * 3),
    mean_pixel: (pixelAbsSum / (pixelCount * 3)) / SCALE_16_TO_8,
    far_pixels_pct: (farCount / pixelCount) * 100,
    signedBlockDiff,
  };
}

function resolveThresholds(custom) {
  const out = { ...DEFAULT_THRESHOLDS };
  if (custom == null) return out;
  if (typeof custom !== 'object' || Array.isArray(custom)) throw fail('INVALID_INPUT', 'thresholds must be a plain object');
  for (const key of Object.keys(custom)) {
    if (!METRIC_KEYS.includes(key)) throw fail('INVALID_INPUT', `unknown threshold metric: ${key}`);
    const v = custom[key];
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) throw fail('INVALID_INPUT', `threshold ${key} must be a non-negative finite number`);
    out[key] = v;
  }
  return out;
}

function validateBaselineNoise(noise) {
  if (!noise || typeof noise !== 'object' || Array.isArray(noise)) throw fail('INVALID_INPUT', 'baselineNoise must be a plain object');
  const clean = {};
  for (const key of METRIC_KEYS) {
    const v = noise[key];
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > MAX_ADAPTIVE_CAP[key]) {
      throw fail('INVALID_INPUT', `baselineNoise.${key} must be finite in [0, ${MAX_ADAPTIVE_CAP[key]}]`);
    }
    clean[key] = v;
  }
  return clean;
}

function computeSequenceMetrics(refList, candList, options, maxPixels, blockSize, farThreshold) {
  if (!Array.isArray(refList) || !Array.isArray(candList)) throw fail('INVALID_INPUT', 'refFrames and candFrames must be arrays');
  if (!refList.length || !candList.length) throw fail('INVALID_INPUT', 'frame sequences must not be empty');
  if (refList.length !== candList.length) throw fail('INVALID_INPUT', `frame count mismatch: ref=${refList.length}, cand=${candList.length}`);
  let width = 0, height = 0, alphaIgnored = false, prevSigned = null, worstIndex = 0;
  const worst = { largest_block: 0, mean_block: 0, mean_pixel: 0, far_pixels_pct: 0, flicker: 0 };
  let bestKey = [-1, -1, -1, -1];
  for (let t = 0; t < refList.length; t++) {
    const ref = normalizeFrame(refList[t], options, maxPixels, `refFrames[${t}]`);
    const cand = normalizeFrame(candList[t], options, maxPixels, `candFrames[${t}]`);
    if (ref.width !== cand.width || ref.height !== cand.height) throw fail('INVALID_INPUT', `frame ${t} dimension mismatch: ref=${ref.width}x${ref.height}, cand=${cand.width}x${cand.height}`);
    if (t === 0) { width = ref.width; height = ref.height; }
    else if (ref.width !== width || ref.height !== height) throw fail('INVALID_INPUT', `frame ${t} dimension changed within sequence`);
    if (ref.hasAlpha || cand.hasAlpha) alphaIgnored = true;
    const pm = computePairMetrics(ref, cand, blockSize, farThreshold);
    const key = [pm.largest_block, pm.mean_block, pm.mean_pixel, pm.far_pixels_pct];
    if (key.some((v, i) => v > bestKey[i] && key.slice(0, i).every((p, j) => p === bestKey[j]))) { bestKey = key; worstIndex = t; }
    for (const k of ['largest_block', 'mean_block', 'mean_pixel', 'far_pixels_pct']) if (pm[k] > worst[k]) worst[k] = pm[k];
    if (prevSigned) {
      for (let i = 0; i < pm.signedBlockDiff.length; i++) {
        const delta = Math.abs(pm.signedBlockDiff[i] - prevSigned[i]);
        if (delta > worst.flicker) worst.flicker = delta;
      }
    }
    prevSigned = pm.signedBlockDiff;
  }
  return { frameCount: refList.length, dimensions: { width, height }, alphaIgnored, metrics: worst, worstIndex };
}

const buildErrorReport = (code, message, thresholds = { ...DEFAULT_THRESHOLDS }) => ({
  schema_version: SCHEMA_VERSION, ok: false, code, frame_count: 0, dimensions: null, alpha_ignored: false, metrics: null,
  thresholds, effective_thresholds: { ...thresholds }, adaptive_applied: false, worst_frame_index: -1,
  violations: [{ metric: 'input', actual: code, limit: 'valid', message }],
});

export function evaluateSequenceVisualDiff16Bit(refFrames, candFrames, options = {}) {
  let thresholds = { ...DEFAULT_THRESHOLDS };
  try {
    thresholds = resolveThresholds(options.thresholds);
    const maxPixels = assertMaxPixels(options.maxPixels);
    const blockSize = assertPosInt(options.blockSize ?? DEFAULT_BLOCK_SIZE, 'blockSize', 4096);
    const farThreshold = options.farChannelThreshold ?? DEFAULT_FAR_CHANNEL_THRESHOLD;
    if (typeof farThreshold !== 'number' || !Number.isFinite(farThreshold) || farThreshold < 0) throw fail('INVALID_INPUT', 'farChannelThreshold must be a non-negative finite number');
    const adaptiveFactor = options.adaptiveFactor ?? DEFAULT_ADAPTIVE_FACTOR;
    if (typeof adaptiveFactor !== 'number' || !Number.isFinite(adaptiveFactor) || adaptiveFactor < 1.0 || adaptiveFactor > 2.0) throw fail('INVALID_INPUT', 'adaptiveFactor must be finite in [1.0, 2.0]');
    if (options.baselineNoise != null && options.baselineFrames != null) throw fail('INVALID_INPUT', 'specify at most one of baselineNoise or baselineFrames');

    const seq = computeSequenceMetrics(refFrames, candFrames, options, maxPixels, blockSize, farThreshold);
    const effective = { ...thresholds };
    let adaptiveApplied = false;
    if (options.baselineNoise != null || options.baselineFrames != null) {
      let noise;
      if (options.baselineNoise != null) {
        noise = validateBaselineNoise(options.baselineNoise);
      } else {
        if (!Array.isArray(options.baselineFrames) || options.baselineFrames.length !== 2) throw fail('INVALID_INPUT', 'baselineFrames must be a 2-element tuple [run1, run2]');
        const b0 = Array.isArray(options.baselineFrames[0]) ? options.baselineFrames[0] : [options.baselineFrames[0]];
        const b1 = Array.isArray(options.baselineFrames[1]) ? options.baselineFrames[1] : [options.baselineFrames[1]];
        const baseSeq = computeSequenceMetrics(b0, b1, options, maxPixels, blockSize, farThreshold);
        if (baseSeq.dimensions.width !== seq.dimensions.width || baseSeq.dimensions.height !== seq.dimensions.height) throw fail('INVALID_INPUT', 'baselineFrames dimensions must match evaluated frames');
        noise = validateBaselineNoise(baseSeq.metrics);
      }
      for (const k of METRIC_KEYS) effective[k] = Math.max(thresholds[k], noise[k] * adaptiveFactor);
      adaptiveApplied = true;
    }
    const violations = METRIC_KEYS.filter(k => seq.metrics[k] > effective[k]).map(k => ({ metric: k, actual: seq.metrics[k], limit: effective[k] }));
    const ok = violations.length === 0;
    return { schema_version: SCHEMA_VERSION, ok, code: ok ? 'OK' : 'VISUAL_DIFF_FAILED', frame_count: seq.frameCount, dimensions: seq.dimensions, alpha_ignored: seq.alphaIgnored, metrics: seq.metrics, thresholds, effective_thresholds: effective, adaptive_applied: adaptiveApplied, worst_frame_index: seq.worstIndex, violations };
  } catch (err) {
    return buildErrorReport(err instanceof VisualDiffError ? err.code : 'INVALID_INPUT', err.message, thresholds);
  }
}

export function evaluateVisualDiff16Bit(ref, cand, options = {}) {
  if (Array.isArray(ref) || Array.isArray(cand)) return buildErrorReport('INVALID_INPUT', 'use evaluateSequenceVisualDiff16Bit for frame arrays');
  return evaluateSequenceVisualDiff16Bit([ref], [cand], options);
}
