#!/usr/bin/env node
// A 档确定性 32-bit 线性 OpenEXR 解析与曝光直方图门禁（MIT，零外部依赖、零 GPL）。
// 支持未压缩（NONE）、ZIPS（1 行 zlib）与 ZIP（16 行 zlib）扫描线 OpenEXR v2（FLOAT32 / HALF16 通道），
// 并内置纯代码 32-bit float EXR 写入器 writeExrFloat32 用于确定性夹具与回归测试。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine

import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import zlib from 'node:zlib';
import { pathToFileURL } from 'node:url';

const EXIT_OK = 0;
const EXIT_FAIL = 4;
const EXIT_USAGE = 2;

const EXR_MAGIC = 20000630; // 0x01312f76
const EXR_VERSION_NUMBER = 2;
const FLAG_TILED = 0x0200;
const FLAG_DEEP = 0x0800;
const FLAG_MULTIPART = 0x1000;

const COMP_NONE = 0;
const COMP_ZIPS = 2;
const COMP_ZIP = 3;

const PIXEL_UINT = 0;
const PIXEL_HALF = 1;
const PIXEL_FLOAT = 2;
const MAX_EXR_PIXELS = 67_108_864; // 8192 x 8192
// 单个解码块的字节上限：expectedSize 随 通道数×宽×行数 放大，解压与 predictor 都要在它之上再分配。
// 不另设通道数硬顶：重 AOV 合法的通道数没有上界，通道数带来的放大已被这里的 通道数×宽 乘积封住。
const MAX_EXR_BLOCK_BYTES = 256 * 1024 * 1024;

function pixelTypeBytes(pt) {
  if (pt === PIXEL_HALF) return 2;
  if (pt === PIXEL_FLOAT || pt === PIXEL_UINT) return 4;
  throw new Error(`unsupported EXR pixelType: ${pt}`);
}

function halfToFloat(h) {
  const s = (h & 0x8000) >> 15;
  const e = (h & 0x7c00) >> 10;
  const f = h & 0x03ff;
  if (e === 0) {
    return (s ? -1 : 1) * Math.pow(2, -14) * (f / 1024);
  }
  if (e === 0x1f) {
    return f ? NaN : ((s ? -1 : 1) * Infinity);
  }
  return (s ? -1 : 1) * Math.pow(2, e - 15) * (1 + f / 1024);
}

function readCString(buf, offset, limit) {
  const end = buf.indexOf(0, offset);
  if (end < 0 || end >= limit) throw new Error(`unterminated C string at offset ${offset}`);
  return { value: buf.subarray(offset, end).toString('ascii'), next: end + 1 };
}

function undoExrPredictor(raw) {
  const out = Buffer.from(raw);
  for (let i = 1; i < out.length; i++) {
    out[i] = (out[i - 1] + out[i] - 128) & 0xff;
  }
  const half = Math.ceil(out.length / 2);
  const deinterleaved = Buffer.allocUnsafe(out.length);
  for (let i = 0; i < half; i++) {
    deinterleaved[i * 2] = out[i];
    if (i * 2 + 1 < out.length) {
      deinterleaved[i * 2 + 1] = out[half + i];
    }
  }
  return deinterleaved;
}

export function writeExrFloat32(width, height, rgbaFloat32) {
  if (!Number.isInteger(width) || width <= 0 || !Number.isInteger(height) || height <= 0) {
    throw new RangeError('EXR dimensions must be positive integers');
  }
  if (!rgbaFloat32 || rgbaFloat32.length !== width * height * 4) {
    throw new RangeError(`expected ${width * height * 4} float values for RGBA buffer`);
  }

  const parts = [];
  const pushU32 = v => { const b = Buffer.allocUnsafe(4); b.writeUInt32LE(v >>> 0, 0); parts.push(b); };
  const pushAttr = (name, type, payload) => {
    parts.push(Buffer.from(`${name}\0`, 'ascii'));
    parts.push(Buffer.from(`${type}\0`, 'ascii'));
    pushU32(payload.byteLength);
    parts.push(payload);
  };

  // Magic + version (2, uncompressed scanline single-part)
  pushU32(EXR_MAGIC);
  pushU32(EXR_VERSION_NUMBER);

  // OpenEXR spec requires channels sorted alphabetically: A, B, G, R
  const chChunks = [];
  for (const chName of ['A', 'B', 'G', 'R']) {
    const ch = Buffer.alloc(chName.length + 1 + 16);
    ch.write(`${chName}\0`, 0, 'ascii');
    const o = chName.length + 1;
    ch.writeInt32LE(PIXEL_FLOAT, o); // pixelType
    ch.writeUInt8(0, o + 4); // pLinear
    ch.writeInt32LE(1, o + 8); // xSampling
    ch.writeInt32LE(1, o + 12); // ySampling
    chChunks.push(ch);
  }
  chChunks.push(Buffer.from([0]));
  pushAttr('channels', 'chlist', Buffer.concat(chChunks));

  pushAttr('compression', 'compression', Buffer.from([COMP_NONE]));

  const dataWindow = Buffer.allocUnsafe(16);
  dataWindow.writeInt32LE(0, 0);
  dataWindow.writeInt32LE(0, 4);
  dataWindow.writeInt32LE(width - 1, 8);
  dataWindow.writeInt32LE(height - 1, 12);
  pushAttr('dataWindow', 'box2i', dataWindow);
  pushAttr('displayWindow', 'box2i', Buffer.from(dataWindow));

  pushAttr('lineOrder', 'lineOrder', Buffer.from([0])); // INCREASING_Y

  const aspect = Buffer.allocUnsafe(4);
  aspect.writeFloatLE(1.0, 0);
  pushAttr('pixelAspectRatio', 'float', aspect);

  const center = Buffer.allocUnsafe(8);
  center.writeFloatLE(0.0, 0);
  center.writeFloatLE(0.0, 4);
  pushAttr('screenWindowCenter', 'v2f', center);

  const swWidth = Buffer.allocUnsafe(4);
  swWidth.writeFloatLE(1.0, 0);
  pushAttr('screenWindowWidth', 'float', swWidth);

  // End of header
  parts.push(Buffer.from([0]));

  const headerBuf = Buffer.concat(parts);
  const scanlineBytes = width * 4 * 4;
  const offsetTableBytes = height * 8;
  const dataStart = headerBuf.byteLength + offsetTableBytes;
  const offsetTable = Buffer.allocUnsafe(offsetTableBytes);
  const scanlines = [];

  for (let y = 0; y < height; y++) {
    offsetTable.writeBigUInt64LE(BigInt(dataStart + y * (8 + scanlineBytes)), y * 8);
    const block = Buffer.allocUnsafe(8 + scanlineBytes);
    block.writeInt32LE(y, 0);
    block.writeInt32LE(scanlineBytes, 4);
    let pos = 8;
    // Planar channel order matching sorted chlist: A, B, G, R
    const srcOffsets = [3, 2, 1, 0];
    for (const c of srcOffsets) {
      for (let x = 0; x < width; x++) {
        block.writeFloatLE(rgbaFloat32[(y * width + x) * 4 + c], pos);
        pos += 4;
      }
    }
    scanlines.push(block);
  }

  return Buffer.concat([headerBuf, offsetTable, ...scanlines]);
}

export function parseExrBuffer(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input);
  if (buf.byteLength < 8) {
    throw new Error(`EXR file truncated: ${buf.byteLength} bytes`);
  }
  const magic = buf.readUInt32LE(0);
  if (magic !== EXR_MAGIC) {
    throw new Error(`invalid EXR magic 0x${magic.toString(16)}, expected 0x${EXR_MAGIC.toString(16)}`);
  }
  const versionField = buf.readUInt32LE(4);
  const version = versionField & 0xff;
  if (version !== EXR_VERSION_NUMBER) {
    throw new Error(`unsupported EXR version ${version}, expected ${EXR_VERSION_NUMBER}`);
  }
  const flags = versionField & ~0xff;
  if (flags & FLAG_TILED) throw new Error('tiled EXR is not supported by deterministic scanline gate');
  if (flags & FLAG_DEEP) throw new Error('deep EXR is not supported by deterministic scanline gate');
  if (flags & FLAG_MULTIPART) throw new Error('multi-part EXR is not supported by deterministic scanline gate');

  let offset = 8;
  const attrs = {};
  while (offset < buf.byteLength) {
    if (buf[offset] === 0) {
      offset++;
      break;
    }
    const nameRes = readCString(buf, offset, buf.byteLength);
    offset = nameRes.next;
    const typeRes = readCString(buf, offset, buf.byteLength);
    offset = typeRes.next;
    if (offset + 4 > buf.byteLength) throw new Error(`truncated attribute size for "${nameRes.value}"`);
    const size = buf.readUInt32LE(offset);
    offset += 4;
    if (offset + size > buf.byteLength) throw new Error(`truncated attribute value for "${nameRes.value}"`);
    const value = buf.subarray(offset, offset + size);
    offset += size;
    attrs[nameRes.value] = { type: typeRes.value, value };
  }

  if (!attrs.channels || !attrs.dataWindow) {
    throw new Error('EXR header missing required "channels" or "dataWindow" attribute');
  }
  const compression = attrs.compression ? attrs.compression.value.readUInt8(0) : COMP_NONE;
  if (compression !== COMP_NONE && compression !== COMP_ZIPS && compression !== COMP_ZIP) {
    throw new Error(`unsupported EXR compression code ${compression} (supported: NONE=0, ZIPS=2, ZIP=3)`);
  }

  const dw = attrs.dataWindow.value;
  if (dw.byteLength !== 16) throw new Error('invalid dataWindow attribute length');
  const xMin = dw.readInt32LE(0);
  const yMin = dw.readInt32LE(4);
  const xMax = dw.readInt32LE(8);
  const yMax = dw.readInt32LE(12);
  const width = xMax - xMin + 1;
  const height = yMax - yMin + 1;
  if (
    !Number.isSafeInteger(width) || !Number.isSafeInteger(height) ||
    width <= 0 || height <= 0
  ) {
    throw new Error(`invalid EXR dataWindow dimensions ${width}x${height}`);
  }
  const totalPixels = width * height;
  if (!Number.isSafeInteger(totalPixels) || totalPixels > MAX_EXR_PIXELS) {
    throw new Error(`EXR dimensions ${width}x${height} (${totalPixels} pixels) exceed max allowed (${MAX_EXR_PIXELS})`);
  }

  const chBuf = attrs.channels.value;
  const channels = [];
  let chOff = 0;
  while (chOff < chBuf.byteLength) {
    if (chBuf[chOff] === 0) break;
    const cName = readCString(chBuf, chOff, chBuf.byteLength);
    chOff = cName.next;
    if (chOff + 16 > chBuf.byteLength) throw new Error('truncated channel descriptor in EXR header');
    const pixelType = chBuf.readInt32LE(chOff);
    const bytes = pixelTypeBytes(pixelType);
    channels.push({ name: cName.value, pixelType, bytes });
    chOff += 16;
  }
  if (channels.length === 0) throw new Error('EXR channels list is empty');

  const linesPerBlock = compression === COMP_ZIP ? 16 : 1;
  const chunkCount = Math.ceil(height / linesPerBlock);
  const offsetTableEnd = offset + chunkCount * 8;
  if (offsetTableEnd > buf.byteLength) {
    throw new Error('EXR scanline offset table truncated');
  }
  const offsets = [];
  const seenOffsets = new Set();
  for (let i = 0; i < chunkCount; i++) {
    const pos = Number(buf.readBigUInt64LE(offset + i * 8));
    if (!Number.isSafeInteger(pos) || pos < offsetTableEnd || pos + 8 > buf.byteLength) {
      throw new Error(`invalid EXR scanline chunk offset ${pos} at chunk ${i}`);
    }
    if (seenOffsets.has(pos)) {
      throw new Error(`duplicate EXR scanline chunk offset ${pos} at chunk ${i}`);
    }
    seenOffsets.add(pos);
    offsets.push(pos);
  }

  const bytesPerPixel = channels.reduce((sum, c) => sum + c.bytes, 0);
  const chIndex = new Map(channels.map((c, idx) => [c.name, idx]));
  const rIdx = chIndex.has('R') ? chIndex.get('R') : (chIndex.has('Y') ? chIndex.get('Y') : null);
  const gIdx = chIndex.has('G') ? chIndex.get('G') : rIdx;
  const bIdx = chIndex.has('B') ? chIndex.get('B') : rIdx;
  if (rIdx === null) throw new Error('EXR file contains neither RGB nor Y luminance channel');

  const rgb = new Float32Array(totalPixels * 3);
  const seenYCoords = new Set();
  const coveredRows = new Uint8Array(height);
  let coveredRowCount = 0;
  for (let ci = 0; ci < chunkCount; ci++) {
    const start = offsets[ci];
    const yCoord = buf.readInt32LE(start);
    const packedSize = buf.readUInt32LE(start + 4);
    const dataStart = start + 8;
    if (dataStart + packedSize > buf.byteLength) {
      throw new Error(`truncated EXR scanline block ${ci}`);
    }
    if (yCoord < yMin || yCoord > yMax) {
      throw new Error(`EXR scanline block ${ci} yCoord ${yCoord} out of dataWindow [${yMin}, ${yMax}]`);
    }
    const relY = yCoord - yMin;
    if (relY % linesPerBlock !== 0) {
      throw new Error(`EXR scanline block ${ci} yCoord ${yCoord} not aligned to block step ${linesPerBlock}`);
    }
    if (seenYCoords.has(yCoord)) {
      throw new Error(`duplicate EXR scanline block yCoord ${yCoord} at chunk ${ci}`);
    }
    seenYCoords.add(yCoord);
    const rowCount = Math.min(linesPerBlock, height - relY);
    const expectedSize = rowCount * width * bytesPerPixel;
    if (!Number.isSafeInteger(expectedSize) || expectedSize <= 0) {
      throw new Error(`invalid EXR expected block size ${expectedSize} at chunk ${ci}`);
    }
    if (expectedSize > MAX_EXR_BLOCK_BYTES) {
      throw new Error(`EXR expected block size ${expectedSize} at chunk ${ci} exceeds max allowed (${MAX_EXR_BLOCK_BYTES})`);
    }
    let raw = buf.subarray(dataStart, dataStart + packedSize);
    if (compression === COMP_ZIPS || compression === COMP_ZIP) {
      if (packedSize > expectedSize) {
        throw new Error(`EXR compressed block ${ci} packedSize (${packedSize}) exceeds expectedSize (${expectedSize})`);
      }
      if (packedSize < expectedSize) {
        const inflated = zlib.inflateSync(raw, { maxOutputLength: expectedSize });
        if (inflated.byteLength !== expectedSize) {
          throw new Error(`decompressed EXR block ${ci} size mismatch (${inflated.byteLength} !== ${expectedSize})`);
        }
        raw = undoExrPredictor(inflated);
      }
    } else if (packedSize !== expectedSize) {
      throw new Error(`uncompressed EXR block ${ci} size mismatch (${packedSize} !== ${expectedSize})`);
    }
    if (raw.byteLength !== expectedSize) {
      throw new Error(`EXR block ${ci} decoded size mismatch (${raw.byteLength} !== ${expectedSize})`);
    }
    let pos = 0;
    for (let ry = 0; ry < rowCount; ry++) {
      const dstY = relY + ry;
      if (dstY < 0 || dstY >= height) {
        throw new Error(`EXR scanline row ${dstY} out of bounds [0, ${height})`);
      }
      if (coveredRows[dstY] !== 0) {
        throw new Error(`duplicate EXR scanline row ${dstY}`);
      }
      coveredRows[dstY] = 1;
      coveredRowCount++;
      const channelPlanes = [];
      for (const ch of channels) {
        const vals = new Float32Array(width);
        for (let x = 0; x < width; x++) {
          if (ch.pixelType === PIXEL_FLOAT) vals[x] = raw.readFloatLE(pos);
          else if (ch.pixelType === PIXEL_HALF) vals[x] = halfToFloat(raw.readUInt16LE(pos));
          else vals[x] = raw.readUInt32LE(pos);
          pos += ch.bytes;
        }
        channelPlanes.push(vals);
      }
      for (let x = 0; x < width; x++) {
        const out = (dstY * width + x) * 3;
        rgb[out] = channelPlanes[rIdx][x];
        rgb[out + 1] = channelPlanes[gIdx][x];
        rgb[out + 2] = channelPlanes[bIdx][x];
      }
    }
  }
  if (coveredRowCount !== height) {
    throw new Error(`EXR scanlines incomplete: covered ${coveredRowCount} of ${height} rows`);
  }

  return { width, height, compression, channels: channels.map(c => c.name), rgb };
}

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor((sorted.length - 1) * p)));
  return sorted[idx];
}

export function checkExrExposure(input, options = {}) {
  const {
    highlightThreshold = 1.0,
    blackThreshold = 0.001,
    maxHighlightClip = 0.02,
    maxCrushedBlack = 0.05,
  } = options;
  if (!Number.isFinite(highlightThreshold) || !Number.isFinite(blackThreshold) || blackThreshold < 0 || highlightThreshold < blackThreshold) {
    throw new RangeError('highlightThreshold/blackThreshold must be finite numbers with 0 <= blackThreshold <= highlightThreshold');
  }
  if (!Number.isFinite(maxHighlightClip) || maxHighlightClip < 0 || maxHighlightClip > 1 || !Number.isFinite(maxCrushedBlack) || maxCrushedBlack < 0 || maxCrushedBlack > 1) {
    throw new RangeError('maxHighlightClip and maxCrushedBlack must be finite numbers in [0, 1]');
  }

  const img = parseExrBuffer(input);
  const pixelCount = img.width * img.height;
  const finiteLums = [];
  let highlightClipped = 0;
  let channelClipped = 0;
  let crushedBlack = 0;
  let nanOrInf = 0;
  let sumLum = 0;
  const histogramBins = new Array(16).fill(0); // log2 bins from -8..+8

  for (let i = 0; i < pixelCount; i++) {
    const r = img.rgb[i * 3];
    const g = img.rgb[i * 3 + 1];
    const b = img.rgb[i * 3 + 2];
    if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) {
      nanOrInf++;
      continue;
    }
    const y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    if (!Number.isFinite(y)) {
      nanOrInf++;
      continue;
    }
    finiteLums.push(y);
    sumLum += y;
    if (y > highlightThreshold) highlightClipped++;
    if (r > highlightThreshold || g > highlightThreshold || b > highlightThreshold) channelClipped++;
    if (y < blackThreshold) crushedBlack++;

    const log2Val = y > 0 ? Math.log2(y) : -8;
    const bin = Math.min(15, Math.max(0, Math.floor(log2Val + 8)));
    histogramBins[bin]++;
  }

  finiteLums.sort((a, b) => a - b);
  const highlight_clip_ratio = pixelCount > 0 ? highlightClipped / pixelCount : 0;
  const channel_clip_ratio = pixelCount > 0 ? channelClipped / pixelCount : 0;
  const crushed_black_ratio = pixelCount > 0 ? crushedBlack / pixelCount : 0;
  const nan_or_inf_ratio = pixelCount > 0 ? nanOrInf / pixelCount : 0;

  const violations = [];
  if (pixelCount <= 0) {
    violations.push({
      code: 'ZERO_PIXELS',
      ratio: 0,
      message: 'EXR contains 0 pixels — fail-closed to prevent fake green',
    });
  }
  if (nan_or_inf_ratio > 0) {
    violations.push({
      code: 'NON_FINITE_PIXELS',
      ratio: nan_or_inf_ratio,
      message: `${nanOrInf} pixel(s) contain NaN/Infinity (ratio=${nan_or_inf_ratio.toFixed(6)})`,
    });
  }
  if (highlight_clip_ratio >= maxHighlightClip) {
    violations.push({
      code: 'HIGHLIGHT_CLIP_EXCEEDED',
      ratio: highlight_clip_ratio,
      threshold: maxHighlightClip,
      message: `highlight_clip_ratio (${highlight_clip_ratio.toFixed(6)}) >= limit (${maxHighlightClip})`,
    });
  }
  if (crushed_black_ratio >= maxCrushedBlack) {
    violations.push({
      code: 'CRUSHED_BLACK_EXCEEDED',
      ratio: crushed_black_ratio,
      threshold: maxCrushedBlack,
      message: `crushed_black_ratio (${crushed_black_ratio.toFixed(6)}) >= limit (${maxCrushedBlack})`,
    });
  }

  return {
    gate: 'exr-exposure-gate',
    pass: violations.length === 0,
    width: img.width,
    height: img.height,
    pixelCount,
    denominator: pixelCount,
    nonFiniteCount: nanOrInf,
    compression: img.compression,
    channels: img.channels,
    highlight_clip_ratio,
    channel_clip_ratio,
    crushed_black_ratio,
    nan_or_inf_ratio,
    thresholds: {
      highlightThreshold,
      blackThreshold,
      maxHighlightClip,
      maxCrushedBlack,
    },
    stats: {
      minLuminance: finiteLums.length ? finiteLums[0] : null,
      maxLuminance: finiteLums.length ? finiteLums[finiteLums.length - 1] : null,
      meanLuminance: finiteLums.length ? sumLum / finiteLums.length : null,
      p01: percentile(finiteLums, 0.01),
      p50: percentile(finiteLums, 0.5),
      p95: percentile(finiteLums, 0.95),
      p99: percentile(finiteLums, 0.99),
    },
    histogramLog2Bins: histogramBins,
    violations,
  };
}

export function checkExrFile(filePath, options = {}) {
  const abs = path.resolve(filePath);
  const buf = fs.readFileSync(abs);
  return { file: abs, ...checkExrExposure(buf, options) };
}

function numOpt(args, flag, fallback) {
  const i = args.indexOf(flag);
  if (i < 0) return fallback;
  const v = Number(args[i + 1]);
  if (!Number.isFinite(v)) throw new RangeError(`${flag} requires a finite number`);
  return v;
}

function main(argv) {
  const args = argv.slice(2);
  if (args.includes('--help') || args.includes('-h') || args.length === 0) {
    process.stdout.write('Usage: node packages/aesthetic-gates/exr-exposure-gate.mjs <frame.exr> [--json] [--max-highlight-clip 0.02] [--max-crushed-black 0.05] [--highlight-threshold 1.0] [--black-threshold 0.001]\n');
    return args.length === 0 ? EXIT_USAGE : EXIT_OK;
  }
  const jsonOut = args.includes('--json');
  const flagsWithVal = new Set(['--max-highlight-clip', '--max-crushed-black', '--highlight-threshold', '--black-threshold']);
  let file = null;
  for (let i = 0; i < args.length; i++) {
    if (flagsWithVal.has(args[i])) { i++; continue; }
    if (!args[i].startsWith('-')) { file = args[i]; break; }
  }
  if (!file) {
    process.stderr.write('Missing EXR file path\n');
    return EXIT_USAGE;
  }
  let res;
  try {
    res = checkExrFile(file, {
      maxHighlightClip: numOpt(args, '--max-highlight-clip', 0.02),
      maxCrushedBlack: numOpt(args, '--max-crushed-black', 0.05),
      highlightThreshold: numOpt(args, '--highlight-threshold', 1.0),
      blackThreshold: numOpt(args, '--black-threshold', 0.001),
    });
  } catch (err) {
    res = { gate: 'exr-exposure-gate', file: path.resolve(file), pass: false, highlight_clip_ratio: null, crushed_black_ratio: null, violations: [{ code: 'LOAD_ERROR', message: String(err.message || err) }] };
  }
  if (jsonOut) {
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
  } else {
    process.stdout.write(`[exr-exposure-gate] ${res.pass ? 'PASS' : 'FAIL'} ${res.file} (highlight_clip_ratio=${res.highlight_clip_ratio}, crushed_black_ratio=${res.crushed_black_ratio})\n`);
    for (const v of res.violations || []) process.stdout.write(`  - [${v.code}] ${v.message}\n`);
  }
  return res.pass ? EXIT_OK : EXIT_FAIL;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  process.exitCode = main(process.argv);
}
