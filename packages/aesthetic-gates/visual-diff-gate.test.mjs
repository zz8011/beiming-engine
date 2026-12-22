// Positive, 7-class fail-closed negative, and 5-round stability tests for visual-diff-gate.
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';

import {
  DEFAULT_THRESHOLDS,
  MAX_ADAPTIVE_CAP,
  SCALE_16_TO_8,
  SCHEMA_VERSION,
  VisualDiffError,
  decodeMediaToRgb16ViaFfmpeg,
  decodePngToRgb16,
  evaluateSequenceVisualDiff16Bit,
  evaluateVisualDiff16Bit,
  inspectPngSecurity,
} from './index.mjs';

const NAME_FILTERED = process.execArgv.some(a => /^--test-(name|skip)-pattern/.test(a));
let positiveCount = 0;
let negativeCount = 0;
const classesSeen = new Set();
let stabilityRounds = 0;

const markPos = (n = 1) => { positiveCount += n; };
const markNeg = (cls, n = 1) => { classesSeen.add(cls); negativeCount += n; };

test.after(() => {
  console.log(`# visual_diff_gate_samples positive=${positiveCount} negative=${negativeCount} classes=${classesSeen.size}/7 stability_rounds=${stabilityRounds}/5${NAME_FILTERED ? ' name-filtered' : ''}`);
  if (!NAME_FILTERED) {
    assert.ok(positiveCount >= 8, `expected positive >= 8, got ${positiveCount}`);
    assert.ok(negativeCount >= 20, `expected negative >= 20, got ${negativeCount}`);
    assert.equal(classesSeen.size, 7, `expected all 7 negative classes, got ${[...classesSeen].sort().join(',')}`);
    assert.equal(stabilityRounds, 5, `expected 5 stability rounds, got ${stabilityRounds}`);
  }
});

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const t = Buffer.from(type, 'ascii');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
  return Buffer.concat([len, t, data, crc]);
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  return (pa <= pb && pa <= Math.abs(p - c)) ? a : (pb <= Math.abs(p - c) ? b : c);
}

function encodePng(width, height, pixels, { bitDepth = 16, colorType = 2, filterType = 0, interlace = 0, extraChunks = [] } = {}) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = bitDepth; ihdr[9] = colorType; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = interlace;
  const channels = colorType === 6 ? 4 : 3;
  const bpp = channels * (bitDepth === 16 ? 2 : 1);
  const stride = width * bpp;
  const raw = Buffer.alloc((stride + 1) * height);
  const prev = Buffer.alloc(stride);

  for (let y = 0; y < height; y++) {
    const cur = Buffer.alloc(stride);
    for (let x = 0; x < width; x++) {
      const pi = (y * width + x) * channels;
      const bi = x * bpp;
      for (let c = 0; c < channels; c++) {
        const v = pixels[pi + c];
        if (bitDepth === 16) cur.writeUInt16BE(v, bi + c * 2);
        else cur[bi + c] = v;
      }
    }
    const rowOff = y * (stride + 1);
    const ft = typeof filterType === 'function' ? filterType(y) : filterType;
    raw[rowOff] = ft;
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? cur[x - bpp] : 0;
      const b = prev[x];
      const c = x >= bpp ? prev[x - bpp] : 0;
      const pred = ft === 0 ? 0 : ft === 1 ? a : ft === 2 ? b : ft === 3 ? ((a + b) >>> 1) : paeth(a, b, c);
      raw[rowOff + 1 + x] = (cur[x] - pred) & 0xff;
    }
    cur.copy(prev);
  }
  const chunks = [sig, pngChunk('IHDR', ihdr), ...extraChunks, pngChunk('IDAT', zlib.deflateSync(raw)), pngChunk('IEND', Buffer.alloc(0))];
  return Buffer.concat(chunks);
}

function makeSolidFrame(width, height, r, g, b) {
  const data = new Uint16Array(width * height * 3);
  for (let i = 0; i < width * height; i++) {
    data[i * 3] = r; data[i * 3 + 1] = g; data[i * 3 + 2] = b;
  }
  return { width, height, data };
}

function cloneFrameWithOffset(frame, delta16) {
  const data = new Uint16Array(frame.data.length);
  for (let i = 0; i < data.length; i++) data[i] = Math.max(0, Math.min(65535, frame.data[i] + delta16));
  return { width: frame.width, height: frame.height, data };
}

function withTempDir(prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try { return fn(dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test('positive: 16-bit RGB/RGBA & 8-bit PNG round-trip across all 5 filter types', () => {
  const w = 19, h = 11;
  const rgb16 = new Uint16Array(w * h * 3);
  const rgba16 = new Uint16Array(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    const r = (i * 131 + 17) & 0xffff;
    const g = (i * 257 + 1024) & 0xffff;
    const b = (65535 - i * 97) & 0xffff;
    rgb16[i * 3] = r; rgb16[i * 3 + 1] = g; rgb16[i * 3 + 2] = b;
    rgba16[i * 4] = r; rgba16[i * 4 + 1] = g; rgba16[i * 4 + 2] = b; rgba16[i * 4 + 3] = (i * 400) & 0xffff;
  }

  for (let ft = 0; ft <= 4; ft++) {
    const buf = encodePng(w, h, rgb16, { bitDepth: 16, colorType: 2, filterType: ft });
    const sec = inspectPngSecurity(buf);
    assert.equal(sec.ok, true);
    assert.equal(sec.code, 'OK');
    assert.equal(sec.bitDepth, 16);
    const decoded = decodePngToRgb16(buf);
    assert.deepEqual(decoded.data, rgb16, `filter ${ft} must round-trip losslessly`);
  }
  markPos(1);

  const rgbaBuf1 = encodePng(w, h, rgba16, { bitDepth: 16, colorType: 6, filterType: 4 });
  const rgbaA2 = Uint16Array.from(rgba16);
  for (let i = 0; i < w * h; i++) rgbaA2[i * 4 + 3] = 0;
  const rgbaBuf2 = encodePng(w, h, rgbaA2, { bitDepth: 16, colorType: 6, filterType: 2 });
  const repRgba = evaluateVisualDiff16Bit(rgbaBuf1, rgbaBuf2);
  assert.equal(repRgba.ok, true);
  assert.equal(repRgba.alpha_ignored, true);
  assert.equal(repRgba.metrics.mean_pixel, 0);
  markPos(1);

  const rgb8 = new Uint8Array(w * h * 3);
  const expected16 = new Uint16Array(w * h * 3);
  for (let i = 0; i < rgb8.length; i++) { rgb8[i] = (i * 37) & 0xff; expected16[i] = rgb8[i] * 257; }
  const buf8 = encodePng(w, h, rgb8, { bitDepth: 8, colorType: 2, filterType: y => y % 5 });
  assert.deepEqual(decodePngToRgb16(buf8).data, expected16);
  markPos(1);

  // Uint8Array slice with non-zero byteOffset
  const padded = Buffer.concat([Buffer.from([0xaa, 0xbb, 0xcc]), buf8, Buffer.from([0xdd])]);
  const view = new Uint8Array(padded.buffer, padded.byteOffset + 3, buf8.length);
  assert.deepEqual(decodePngToRgb16(view).data, expected16);
  markPos(1);
});

test('positive: 1 LSB/257 precision, partial tail block, static offset & adaptive 1.5x baseline', () => {
  const ref = makeSolidFrame(19, 17, 30000, 30000, 30000);
  const cand1 = cloneFrameWithOffset(ref, 1);
  const rep1 = evaluateVisualDiff16Bit(ref, cand1);
  assert.equal(rep1.schema_version, SCHEMA_VERSION);
  assert.equal(rep1.ok, true);
  assert.ok(Math.abs(rep1.metrics.mean_pixel - (1 / SCALE_16_TO_8)) < 1e-12);
  assert.ok(Math.abs(rep1.metrics.largest_block - (1 / SCALE_16_TO_8)) < 1e-12);
  assert.equal(rep1.metrics.flicker, 0);
  assert.equal(rep1.metrics.far_pixels_pct, 0);
  markPos(1);

  // Tail block coverage: mutate pixel (18, 16) in the 3x1 tail block
  const candTail = makeSolidFrame(19, 17, 30000, 30000, 30000);
  candTail.data[(16 * 19 + 18) * 3] = 30000 + 257 * 9;
  const repTail = evaluateVisualDiff16Bit(ref, candTail);
  assert.equal(repTail.ok, false);
  assert.equal(repTail.code, 'VISUAL_DIFF_FAILED');
  assert.ok(Math.abs(repTail.metrics.largest_block - 3.0) < 1e-12);
  markPos(1);

  // Static constant +1.0 step offset across 2 frames -> flicker === 0 (no flicker false positive)
  const baseSeq = [makeSolidFrame(16, 16, 20000, 20000, 20000), makeSolidFrame(16, 16, 20000, 20000, 20000)];
  const staticSeq = baseSeq.map(f => cloneFrameWithOffset(f, 257));
  const repStatic = evaluateSequenceVisualDiff16Bit(baseSeq, staticSeq);
  assert.equal(repStatic.metrics.flicker, 0);
  assert.equal(repStatic.frame_count, 2);
  assert.equal(repStatic.ok, false); // mean_block === 1.0 > 0.5 default
  assert.ok(repStatic.violations.every(v => v.metric !== 'flicker'));
  const repStaticAllowed = evaluateSequenceVisualDiff16Bit(baseSeq, staticSeq, { thresholds: { mean_block: 1.0 } });
  assert.equal(repStaticAllowed.ok, true);
  assert.equal(repStaticAllowed.metrics.flicker, 0);
  markPos(1);

  // 1.5x adaptive baseline using real random noise frames
  const rng = mulberry32(42);
  const w = 32, h = 32;
  const clean = makeSolidFrame(w, h, 32768, 32768, 32768);
  const addNoise = (base, amp) => {
    const out = new Uint16Array(base.data.length);
    for (let i = 0; i < out.length; i++) out[i] = Math.max(0, Math.min(65535, Math.round(base.data[i] + (rng() * 2 - 1) * amp)));
    return { width: w, height: h, data: out };
  };
  const noiseRun1 = addNoise(clean, 257 * 2);
  const noiseRun2 = addNoise(clean, 257 * 2);
  const singleBlockOffset = (delta8) => {
    const f = makeSolidFrame(w, h, 32768, 32768, 32768);
    for (let y = 0; y < 16; y++) for (let x = 0; x < 16; x++) f.data[(y * w + x) * 3] = 32768 + Math.round(257 * delta8);
    return f;
  };
  const baseMetrics = evaluateVisualDiff16Bit(noiseRun1, noiseRun2).metrics;
  const bn = { largest_block: 3.0, mean_block: 1.0, mean_pixel: 1.0, far_pixels_pct: 1.0, flicker: 3.0 };
  const pass14 = evaluateVisualDiff16Bit(clean, singleBlockOffset(4.2), { baselineNoise: bn });
  assert.equal(pass14.ok, true);
  assert.equal(pass14.adaptive_applied, true);
  assert.equal(pass14.effective_thresholds.largest_block, 4.5);
  const fail18 = evaluateVisualDiff16Bit(clean, singleBlockOffset(5.4), { baselineNoise: bn });
  assert.equal(fail18.ok, false);
  assert.deepEqual(fail18.violations.map(v => v.metric), ['largest_block']);
  // End-to-end baselineFrames auto-measurement (1.5x allows <= 1.5*base, rejects 1.8*base)
  const autoPass = evaluateVisualDiff16Bit(clean, singleBlockOffset(Math.max(DEFAULT_THRESHOLDS.largest_block, baseMetrics.largest_block) * 0.9), { baselineFrames: [noiseRun1, noiseRun2] });
  assert.equal(autoPass.adaptive_applied, true);
  assert.equal(autoPass.ok, true);
  const autoFail = evaluateVisualDiff16Bit(clean, singleBlockOffset(Math.max(DEFAULT_THRESHOLDS.largest_block, baseMetrics.largest_block) * 1.8), { baselineFrames: [noiseRun1, noiseRun2] });
  assert.equal(autoFail.ok, false);
  assert.ok(autoFail.violations.some(v => v.metric === 'largest_block'));
  markPos(1);
});

test('positive: defect detection (16x16 block shift, sign-flip flicker, far_pixels_pct exact boundary, ffmpeg rgb48le)', () => {
  const ref = makeSolidFrame(32, 32, 30000, 30000, 30000);
  const shifted = makeSolidFrame(32, 32, 30000, 30000, 30000);
  for (let y = 0; y < 16; y++) for (let x = 0; x < 16; x++) shifted.data[(y * 32 + x) * 3] = 30000 + 257 * 10;
  const repShift = evaluateVisualDiff16Bit(ref, shifted);
  assert.equal(repShift.ok, false);
  assert.equal(repShift.code, 'VISUAL_DIFF_FAILED');
  assert.ok(repShift.metrics.largest_block > 2.0);
  assert.ok(repShift.violations.some(v => v.metric === 'largest_block'));

  // Sign-flip inter-frame flicker: +1.5 on frame 0, -1.5 on frame 1 -> flicker === 3.0
  const base = makeSolidFrame(16, 16, 30000, 30000, 30000);
  const f0 = cloneFrameWithOffset(base, Math.round(257 * 1.5));
  const f1 = cloneFrameWithOffset(base, -Math.round(257 * 1.5));
  const repFlicker = evaluateSequenceVisualDiff16Bit([base, base], [f0, f1]);
  assert.equal(repFlicker.ok, false);
  assert.ok(Math.abs(repFlicker.metrics.flicker - 3.0) < 0.01, `got flicker=${repFlicker.metrics.flicker}`);
  assert.ok(repFlicker.violations.some(v => v.metric === 'flicker'));

  // Exact far_pixels_pct boundary: 2055 LSB (< 8.0) vs 2056 LSB (=== 8.0)
  const nearFar = makeSolidFrame(16, 16, 30000, 30000, 30000);
  nearFar.data[0] = 30000 + 2055;
  assert.equal(evaluateVisualDiff16Bit(base, nearFar).metrics.far_pixels_pct, 0);
  const atFar = makeSolidFrame(16, 16, 30000, 30000, 30000);
  atFar.data[0] = 30000 + 2056;
  assert.ok(Math.abs(evaluateVisualDiff16Bit(base, atFar).metrics.far_pixels_pct - (100 / 256)) < 1e-12);

  // worst_frame_index tracks frame 1 in a 3-frame sequence
  const repWorst = evaluateSequenceVisualDiff16Bit([base, base, base], [cloneFrameWithOffset(base, 100), cloneFrameWithOffset(base, 1500), cloneFrameWithOffset(base, 200)]);
  assert.equal(repWorst.worst_frame_index, 1);

  // Deterministic PAM rgb48be round-trip (zero external ffmpeg dependency; works on Linux/macOS/Windows)
  withTempDir('bm-vdiff-ff-', dir => {
    const pngPath = path.join(dir, 'sample16.png');
    const frameData = new Uint16Array(16 * 16 * 3);
    for (let i = 0; i < frameData.length; i++) frameData[i] = (i * 83) & 0xffff;
    fs.writeFileSync(pngPath, encodePng(16, 16, frameData, { bitDepth: 16, colorType: 2 }));
    const pamBuf = encodePamRgb48Be(16, 16, frameData);
    const frames = decodeMediaToRgb16ViaFfmpeg(pngPath, {
      width: 16,
      height: 16,
      frameCount: 1,
      allowedRoot: dir,
      runCommand: () => ({ status: 0, signal: null, error: null, stdout: pamBuf, stderr: Buffer.alloc(0) }),
    });
    assert.equal(frames.length, 1);
    assert.deepEqual(frames[0].data, frameData);
  });
  markPos(1);
});

function encodePamRgb48Be(width, height, data, { depth = 3, maxval = 65535, tupltype = 'RGB' } = {}) {
  const header = Buffer.from(`P7\nWIDTH ${width}\nHEIGHT ${height}\nDEPTH ${depth}\nMAXVAL ${maxval}\nTUPLTYPE ${tupltype}\nENDHDR\n`, 'ascii');
  const payload = Buffer.alloc(data.length * 2);
  for (let i = 0; i < data.length; i++) payload.writeUInt16BE(data[i], i * 2);
  return Buffer.concat([header, payload]);
}

test('ffmpeg P1-1 sandbox escape & P1-2 PAM dimension/frameCount fail-closed', () => {
  withTempDir('bm-vdiff-p1-', dir => {
    const root = path.join(dir, 'root');
    const outsideSecret = path.join(dir, 'secret.png');
    fs.mkdirSync(root);
    const makePattern = (w, h, seed) => {
      const d = new Uint16Array(w * h * 3);
      for (let i = 0; i < d.length; i++) d[i] = (i * 197 + seed) & 0xffff;
      return d;
    };
    const secret16 = makePattern(16, 16, 777);
    const asym16x12 = makePattern(16, 12, 1234);
    const png32x16 = makePattern(32, 16, 55);
    const png32x32 = makePattern(32, 32, 99);
    const secretBytes = encodePng(16, 16, secret16, { bitDepth: 16, colorType: 2 });
    fs.writeFileSync(outsideSecret, secretBytes);

    const ffconcatPath = path.join(root, 'playlist.ffconcat');
    const ffconcatBytes = Buffer.from('ffconcat version 1.0\nfile sym.png\n', 'utf8');
    fs.writeFileSync(ffconcatPath, ffconcatBytes);
    fs.symlinkSync(outsideSecret, path.join(root, 'sym.png'));
    const ffconcatAbsPath = path.join(root, 'playlist-abs.ffconcat');
    const ffconcatAbsBytes = Buffer.from(`ffconcat version 1.0\nfile ${outsideSecret}\n`, 'utf8');
    fs.writeFileSync(ffconcatAbsPath, ffconcatAbsBytes);

    const seqPatternPath = path.join(root, 'frame%04d.png');
    const seqPatternBytes = encodePng(16, 16, makePattern(16, 16, 11), { bitDepth: 16, colorType: 2 });
    fs.writeFileSync(seqPatternPath, seqPatternBytes);
    fs.symlinkSync(outsideSecret, path.join(root, 'frame0001.png'));

    const emptyPath = path.join(root, 'empty.png');
    fs.writeFileSync(emptyPath, Buffer.alloc(0));
    assert.throws(() => decodeMediaToRgb16ViaFfmpeg(emptyPath, { width: 16, height: 16, allowedRoot: root }), e => e.code === 'INVALID_INPUT');
    markNeg(2);

    // Non-function runCommand fails closed
    assert.throws(() => decodeMediaToRgb16ViaFfmpeg(seqPatternPath, { width: 16, height: 16, allowedRoot: root, runCommand: 'bad' }), e => e.code === 'INVALID_INPUT');

    // P1-1: verify sandboxed pipe:0 + -protocol_whitelist pipe contract (zero path/shell exposure)
    const calls = [];
    const strictPipeStub = (expectedStdin, stdoutBuf = Buffer.alloc(0), status = 0) => (bin, args, opts) => {
      calls.push({ bin, args, opts });
      assert.equal(opts.shell, false);
      assert.equal(opts.encoding, 'buffer');
      assert.ok(opts.timeout > 0);
      assert.ok(Buffer.isBuffer(opts.input));
      const wlIdx = args.indexOf('-protocol_whitelist');
      assert.ok(wlIdx >= 0 && args[wlIdx + 1] === 'pipe', 'must enforce -protocol_whitelist pipe');
      const inIdx = args.indexOf('-i');
      assert.ok(inIdx >= 0 && args[inIdx + 1] === 'pipe:0', 'must read strictly from pipe:0');
      assert.equal(args.includes('-nostdin'), false, 'must not pass -nostdin with pipe:0');
      assert.equal(args.includes('-f') && args[args.indexOf('-f') + 1] === 'image2pipe', true);
      assert.equal(args.includes('-vcodec') && args[args.indexOf('-vcodec') + 1] === 'pam', true);
      assert.equal(args.includes('-pix_fmt') && args[args.indexOf('-pix_fmt') + 1] === 'rgb48be', true);
      assert.ok(args.every(a => !String(a).includes(root) && !String(a).includes(outsideSecret)), 'must never pass filesystem paths to media subprocess');
      assert.deepEqual(opts.input, expectedStdin, 'must pipe exact single-file bytes, never symlink target');
      return { status, signal: null, error: null, stdout: stdoutBuf, stderr: status ? Buffer.from('Protocol not on whitelist') : Buffer.alloc(0) };
    };

    assert.throws(
      () => decodeMediaToRgb16ViaFfmpeg(ffconcatPath, { width: 16, height: 16, frameCount: 1, allowedRoot: root, runCommand: strictPipeStub(ffconcatBytes, Buffer.alloc(0), 234) }),
      e => e instanceof VisualDiffError && e.code === 'FFMPEG_FAILED',
    );
    assert.throws(
      () => decodeMediaToRgb16ViaFfmpeg(ffconcatAbsPath, { width: 16, height: 16, frameCount: 1, allowedRoot: root, runCommand: strictPipeStub(ffconcatAbsBytes, Buffer.alloc(0), 255) }),
      e => e instanceof VisualDiffError && e.code === 'FFMPEG_FAILED',
    );
    markNeg(4);

    // %04d filename receives exact literal file bytes via pipe:0, never frame0001.png symlink
    const seqRes = decodeMediaToRgb16ViaFfmpeg(seqPatternPath, {
      width: 16, height: 16, frameCount: 1, allowedRoot: root,
      runCommand: strictPipeStub(seqPatternBytes, encodePamRgb48Be(16, 16, makePattern(16, 16, 11))),
    });
    assert.deepEqual(seqRes[0].data, makePattern(16, 16, 11));
    assert.notDeepEqual(seqRes[0].data, secret16);
    const stubPatternPath = path.join(root, 'stub%04d.png');
    const stubBytes = Buffer.from('not-a-png');
    fs.writeFileSync(stubPatternPath, stubBytes);
    fs.symlinkSync(outsideSecret, path.join(root, 'stub0001.png'));
    assert.throws(
      () => decodeMediaToRgb16ViaFfmpeg(stubPatternPath, { width: 16, height: 16, frameCount: 1, allowedRoot: root, runCommand: strictPipeStub(stubBytes, Buffer.alloc(0), 183) }),
      e => e instanceof VisualDiffError && e.code === 'FFMPEG_FAILED',
    );
    markNeg(4);
    assert.equal(calls.length, 4);

    // P1-2: transposed dimensions, forged multi-frame, bad PAM header, truncated payload, trailing bytes
    const p16 = path.join(root, 'p16.png');
    const p32x16 = path.join(root, 'p32x16.png');
    const p32x32 = path.join(root, 'p32x32.png');
    const pAsym = path.join(root, 'asym16x12.png');
    const b16 = encodePng(16, 16, secret16, { bitDepth: 16, colorType: 2 });
    const b32x16 = encodePng(32, 16, png32x16, { bitDepth: 16, colorType: 2 });
    const b32x32 = encodePng(32, 32, png32x32, { bitDepth: 16, colorType: 2 });
    const bAsym = encodePng(16, 12, asym16x12, { bitDepth: 16, colorType: 2 });
    fs.writeFileSync(p16, b16);
    fs.writeFileSync(p32x16, b32x16);
    fs.writeFileSync(p32x32, b32x32);
    fs.writeFileSync(pAsym, bAsym);

    const pam16 = encodePamRgb48Be(16, 16, secret16);
    const pam32x16 = encodePamRgb48Be(32, 16, png32x16);
    const pam32x32 = encodePamRgb48Be(32, 32, png32x32);

    assert.throws(() => decodeMediaToRgb16ViaFfmpeg(p16, { width: 8, height: 32, allowedRoot: root, runCommand: strictPipeStub(b16, pam16) }), e => e.code === 'FFMPEG_DIMENSION_MISMATCH'); markNeg(6);
    assert.throws(() => decodeMediaToRgb16ViaFfmpeg(p32x16, { width: 16, height: 32, allowedRoot: root, runCommand: strictPipeStub(b32x16, pam32x16) }), e => e.code === 'FFMPEG_DIMENSION_MISMATCH'); markNeg(6);
    assert.throws(() => decodeMediaToRgb16ViaFfmpeg(p32x32, { width: 16, height: 16, frameCount: 4, allowedRoot: root, runCommand: strictPipeStub(b32x32, pam32x32) }), e => e.code === 'FFMPEG_DIMENSION_MISMATCH'); markNeg(6);
    assert.throws(() => decodeMediaToRgb16ViaFfmpeg(p16, { width: 16, height: 16, frameCount: 4, allowedRoot: root, runCommand: strictPipeStub(b16, pam16) }), e => e.code === 'FFMPEG_FRAME_COUNT_MISMATCH'); markNeg(6);
    // Wrong DEPTH / MAXVAL / TUPLTYPE, corrupt header, truncated payload, trailing bytes
    assert.throws(() => decodeMediaToRgb16ViaFfmpeg(p16, { width: 16, height: 16, allowedRoot: root, runCommand: strictPipeStub(b16, encodePamRgb48Be(16, 16, secret16, { depth: 4 })) }), e => e.code === 'FFMPEG_FAILED'); markNeg(6);
    assert.throws(() => decodeMediaToRgb16ViaFfmpeg(p16, { width: 16, height: 16, allowedRoot: root, runCommand: strictPipeStub(b16, encodePamRgb48Be(16, 16, secret16, { maxval: 255 })) }), e => e.code === 'FFMPEG_FAILED'); markNeg(6);
    assert.throws(() => decodeMediaToRgb16ViaFfmpeg(p16, { width: 16, height: 16, allowedRoot: root, runCommand: strictPipeStub(b16, encodePamRgb48Be(16, 16, secret16, { tupltype: 'RGB_ALPHA' })) }), e => e.code === 'FFMPEG_FAILED'); markNeg(6);
    assert.throws(() => decodeMediaToRgb16ViaFfmpeg(p16, { width: 16, height: 16, allowedRoot: root, runCommand: strictPipeStub(b16, Buffer.from('P6\n16 16\n65535\n')) }), e => e.code === 'FFMPEG_FAILED'); markNeg(6);
    assert.throws(() => decodeMediaToRgb16ViaFfmpeg(p16, { width: 16, height: 16, allowedRoot: root, runCommand: strictPipeStub(b16, pam16.subarray(0, pam16.length - 2)) }), e => e.code === 'FFMPEG_FAILED'); markNeg(6);
    assert.throws(() => decodeMediaToRgb16ViaFfmpeg(p16, { width: 16, height: 16, allowedRoot: root, runCommand: strictPipeStub(b16, Buffer.concat([pam16, Buffer.from([0])])) }), e => e.code === 'FFMPEG_FRAME_COUNT_MISMATCH'); markNeg(6);

    // Positive: asymmetric 16x12 16-bit RGB PNG round-trips losslessly through big-endian PAM rgb48be
    const decodedAsym = decodeMediaToRgb16ViaFfmpeg(pAsym, { width: 16, height: 12, frameCount: 1, allowedRoot: root, runCommand: strictPipeStub(bAsym, encodePamRgb48Be(16, 12, asym16x12)) });
    assert.equal(decodedAsym.length, 1);
    assert.equal(decodedAsym[0].width, 16);
    assert.equal(decodedAsym[0].height, 12);
    assert.deepEqual(decodedAsym[0].data, asym16x12);
    markPos(1);
  });
});

test('negative 7-class fail-closed matrix', () => {
  const valid = makeSolidFrame(16, 16, 10000, 10000, 10000);
  const validPng = encodePng(16, 16, valid.data, { bitDepth: 16, colorType: 2 });

  withTempDir('bm-vdiff-neg-', dir => {
    const root = path.join(dir, 'root');
    const outside = path.join(dir, 'outside.png');
    fs.mkdirSync(root);
    fs.writeFileSync(outside, validPng);
    const insidePng = path.join(root, 'ok.png');
    fs.writeFileSync(insidePng, validPng);

    // Class 1: missing artifact
    assert.equal(evaluateVisualDiff16Bit(path.join(root, 'nope.png'), insidePng).ok, false); markNeg(1);
    assert.equal(evaluateVisualDiff16Bit('', insidePng).code, 'INVALID_INPUT'); markNeg(1);
    assert.equal(evaluateVisualDiff16Bit('   ', insidePng).code, 'INVALID_INPUT'); markNeg(1);
    assert.throws(() => decodeMediaToRgb16ViaFfmpeg(path.join(root, 'nope.png'), { width: 16, height: 16 }), e => e.code === 'INVALID_INPUT'); markNeg(1);

    // Class 2: zero samples
    assert.equal(evaluateSequenceVisualDiff16Bit([], []).code, 'INVALID_INPUT'); markNeg(2);
    assert.equal(evaluateVisualDiff16Bit({ width: 0, height: 0, data: new Uint16Array(0) }, valid).code, 'INVALID_INPUT'); markNeg(2);
    assert.equal(evaluateVisualDiff16Bit({ width: 16, height: 16, data: new Uint16Array(0) }, valid).code, 'INVALID_INPUT'); markNeg(2);

    // Class 3: missing runtime (ffmpeg binary)
    assert.throws(
      () => decodeMediaToRgb16ViaFfmpeg(insidePng, { width: 16, height: 16, ffmpegBin: '/nonexistent/ffmpeg-missing-bin' }),
      e => e instanceof VisualDiffError && e.code === 'FFMPEG_UNAVAILABLE',
    ); markNeg(3);

    // Class 4: path escape (traversal, symlink, dangling symlink, NUL byte) & no cross-call state leak
    assert.equal(evaluateVisualDiff16Bit('../outside.png', insidePng, { allowedRoot: root }).code, 'PATH_ESCAPE'); markNeg(4);
    const symEscape = path.join(root, 'escape-sym.png');
    fs.symlinkSync(outside, symEscape);
    assert.equal(evaluateVisualDiff16Bit(symEscape, insidePng, { allowedRoot: root }).code, 'PATH_ESCAPE'); markNeg(4);
    const symDangling = path.join(root, 'dangling-escape.png');
    fs.symlinkSync(path.join(dir, 'does-not-exist.png'), symDangling);
    assert.equal(inspectPngSecurity(symDangling, { allowedRoot: root }).code, 'PATH_ESCAPE'); markNeg(4);
    assert.equal(evaluateVisualDiff16Bit('ok.png\0.txt', insidePng, { allowedRoot: root }).code, 'PATH_ESCAPE'); markNeg(4);
    const rA = evaluateVisualDiff16Bit(valid, cloneFrameWithOffset(valid, 257 * 5));
    rA.metrics.largest_block = 999;
    rA.violations.push({ metric: 'fake', actual: 1, limit: 0 });
    const rB = evaluateVisualDiff16Bit(valid, valid);
    assert.equal(rB.ok, true);
    assert.equal(rB.metrics.largest_block, 0);
    assert.equal(rB.violations.length, 0);

    // Class 5: reference-only / count mismatch / dimension mismatch
    assert.equal(evaluateVisualDiff16Bit(valid, undefined).code, 'INVALID_INPUT'); markNeg(5);
    assert.equal(evaluateVisualDiff16Bit(valid, null).code, 'INVALID_INPUT'); markNeg(5);
    assert.equal(evaluateSequenceVisualDiff16Bit([valid, valid], [valid]).code, 'INVALID_INPUT'); markNeg(5);
    assert.equal(evaluateVisualDiff16Bit(valid, makeSolidFrame(17, 16, 10000, 10000, 10000)).code, 'INVALID_INPUT'); markNeg(5);

    // Class 6: corrupt / tampered / forbidden chunks / zip bomb / malicious baselineNoise
    const badMagic = Buffer.from(validPng); badMagic[0] ^= 0xff;
    assert.equal(inspectPngSecurity(badMagic).code, 'PNG_CORRUPT'); markNeg(6);
    const badCrc = Buffer.from(validPng); badCrc[badCrc.length - 17] ^= 0x01;
    assert.equal(inspectPngSecurity(badCrc).code, 'PNG_CORRUPT'); markNeg(6);
    const trailing = Buffer.concat([validPng, Buffer.from([0xde, 0xad])]);
    assert.equal(inspectPngSecurity(trailing).code, 'PNG_CORRUPT'); markNeg(6);
    assert.equal(inspectPngSecurity(validPng.subarray(0, validPng.length - 12)).code, 'PNG_CORRUPT'); markNeg(6);

    for (const forbidden of ['acTL', 'fcTL', 'fdAT', 'eXIf']) {
      const injected = encodePng(16, 16, valid.data, { bitDepth: 16, colorType: 2, extraChunks: [pngChunk(forbidden, Buffer.alloc(4))] });
      assert.equal(inspectPngSecurity(injected).code, 'PNG_FORBIDDEN_CHUNK', `must reject ${forbidden}`);
      assert.equal(evaluateVisualDiff16Bit(injected, validPng).code, 'PNG_FORBIDDEN_CHUNK', `eval must reject ${forbidden}`);
      markNeg(6);
    }
    const interlaced = encodePng(16, 16, valid.data, { bitDepth: 16, colorType: 2, interlace: 1 });
    assert.equal(inspectPngSecurity(interlaced).code, 'PNG_CORRUPT'); markNeg(6);
    assert.equal(inspectPngSecurity(validPng, { maxPixels: 100 }).code, 'PNG_CORRUPT'); markNeg(6);
    const badNoiseBase = { largest_block: 1, mean_block: 0.2, mean_pixel: 0.2, far_pixels_pct: 0.2, flicker: 1 };
    assert.equal(evaluateVisualDiff16Bit(valid, valid, { baselineNoise: { ...badNoiseBase, largest_block: Number.NaN } }).code, 'INVALID_INPUT'); markNeg(6);
    assert.equal(evaluateVisualDiff16Bit(valid, valid, { baselineNoise: { ...badNoiseBase, flicker: -0.1 } }).code, 'INVALID_INPUT'); markNeg(6);
    assert.equal(evaluateVisualDiff16Bit(valid, valid, { baselineNoise: { ...badNoiseBase, largest_block: MAX_ADAPTIVE_CAP.largest_block + 0.01 } }).code, 'INVALID_INPUT'); markNeg(6);
    assert.equal(evaluateVisualDiff16Bit(valid, valid, { baselineNoise: badNoiseBase, adaptiveFactor: 2.5 }).code, 'INVALID_INPUT'); markNeg(6);
    assert.equal(evaluateVisualDiff16Bit(valid, valid, { baselineNoise: badNoiseBase, baselineFrames: [valid, valid] }).code, 'INVALID_INPUT'); markNeg(6);

    // Class 7: mid-sequence corruption & ffmpeg non-zero exit (cross-platform via process.execPath)
    const truncated = validPng.subarray(0, Math.floor(validPng.length / 2));
    assert.equal(evaluateSequenceVisualDiff16Bit([validPng, validPng, validPng], [validPng, truncated, validPng]).code, 'PNG_CORRUPT'); markNeg(7);
    assert.throws(
      () => decodeMediaToRgb16ViaFfmpeg(insidePng, { width: 16, height: 16, ffmpegBin: process.execPath }),
      e => e instanceof VisualDiffError && e.code === 'FFMPEG_FAILED',
    ); markNeg(7);
  });
});

test('positive & negative: real spawnSync benign EPIPE early-close exemption on large pipe:0 input', () => {
  const w = 4, h = 4;
  const frameData = new Uint16Array(w * h * 3);
  for (let i = 0; i < frameData.length; i++) frameData[i] = (i * 1361 + 17) & 0xffff;
  const validPam = encodePamRgb48Be(w, h, frameData);
  const truncPam = validPam.subarray(0, validPam.length - 2);
  const badHdrPam = Buffer.from('P6\n4 4\n65535\n', 'ascii');
  const shQuote = s => `'${String(s).replaceAll("'", "'\\''")}'`;

  withTempDir('bm-vdiff-epipe-', dir => {
    // >= 256 KiB exceeds default pipe buffers (Linux 64KiB / macOS 16KiB / Windows 4KiB) to force real OS EPIPE/ECONNRESET/EOF.
    const bigInputPath = path.join(dir, 'big-input.bin');
    fs.writeFileSync(bigInputPath, Buffer.alloc(512 * 1024, 0x42));

    const invokeChild = (name, payload, exitCode) => {
      const jsPath = path.join(dir, `${name}.mjs`);
      const body = `const buf = Buffer.from(${JSON.stringify(payload.toString('base64'))}, 'base64');\nprocess.stdout.write(buf, () => process.exit(${exitCode}));\n`;
      fs.writeFileSync(jsPath, body);
      if (process.platform === 'win32') {
        return decodeMediaToRgb16ViaFfmpeg(bigInputPath, {
          width: w,
          height: h,
          frameCount: 1,
          allowedRoot: dir,
          runCommand: (_bin, _args, opts) => spawnSync(process.execPath, [jsPath], opts),
        });
      }
      const wrapperPath = path.join(dir, `${name}.sh`);
      fs.writeFileSync(wrapperPath, `#!/bin/sh\nexec ${shQuote(process.execPath)} ${shQuote(jsPath)}\n`);
      fs.chmodSync(wrapperPath, 0o755);
      return decodeMediaToRgb16ViaFfmpeg(bigInputPath, {
        width: w,
        height: h,
        frameCount: 1,
        allowedRoot: dir,
        ffmpegBin: wrapperPath,
      });
    };

    // Positive: child skips stdin, emits valid 16-bit rgb48be PAM, exits 0 -> benign early-close exempted & exact pixels decoded.
    const frames = invokeChild('valid-early-exit', validPam, 0);
    assert.equal(frames.length, 1);
    assert.equal(frames[0].width, w);
    assert.equal(frames[0].height, h);
    assert.deepEqual(frames[0].data, frameData);
    markPos(1);

    // Negative (a): same large-stdin early close + valid PAM, but exit(1) -> must remain fail-closed.
    assert.throws(
      () => invokeChild('exit1-early-exit', validPam, 1),
      e => e instanceof VisualDiffError && e.code === 'FFMPEG_FAILED',
    );
    markNeg(7);

    // Negative (b): same large-stdin early close + exit(0), but truncated PAM -> must remain fail-closed.
    assert.throws(
      () => invokeChild('trunc-early-exit', truncPam, 0),
      e => e instanceof VisualDiffError && e.code === 'FFMPEG_FAILED',
    );
    markNeg(7);

    // Negative (c): same large-stdin early close + exit(0), but corrupt PAM header -> must remain fail-closed.
    assert.throws(
      () => invokeChild('corrupt-early-exit', badHdrPam, 0),
      e => e instanceof VisualDiffError && e.code === 'FFMPEG_FAILED',
    );
    markNeg(7);
  });
});

test('stability: 5 concurrent stress rounds with temp dir cleanup', async () => {
  const rounds = await Promise.all(Array.from({ length: 5 }, (_, idx) => new Promise((resolve, reject) => {
    setImmediate(() => {
      try {
        withTempDir(`bm-vdiff-r${idx}-`, dir => {
          const ref = makeSolidFrame(24, 20, 12000 + idx * 10, 22000, 32000);
          const refPath = path.join(dir, 'ref.png');
          const okPath = path.join(dir, 'ok.png');
          const badPath = path.join(dir, 'bad.png');
          fs.writeFileSync(refPath, encodePng(24, 20, ref.data, { bitDepth: 16, colorType: 2, filterType: idx % 5 }));
          fs.writeFileSync(okPath, encodePng(24, 20, cloneFrameWithOffset(ref, 10).data, { bitDepth: 16, colorType: 2 }));
          fs.writeFileSync(badPath, encodePng(24, 20, cloneFrameWithOffset(ref, 257 * 4).data, { bitDepth: 16, colorType: 2 }));
          const passRes = evaluateVisualDiff16Bit(refPath, okPath, { allowedRoot: dir });
          const failRes = evaluateVisualDiff16Bit(refPath, badPath, { allowedRoot: dir });
          assert.equal(passRes.ok, true);
          assert.equal(failRes.ok, false);
          assert.equal(failRes.code, 'VISUAL_DIFF_FAILED');
          assert.equal(evaluateVisualDiff16Bit('../ref.png', okPath, { allowedRoot: dir }).code, 'PATH_ESCAPE');
        });
        resolve(idx);
      } catch (err) {
        reject(err);
      }
    });
  })));
  stabilityRounds = rounds.length;
  assert.equal(stabilityRounds, 5);
});
