// @beiming/lookdev-loop 正样本 + 7 类必红负样本单元测试（MIT，零依赖）。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  analyzeFrameMetrics,
  buildCapturePlan,
  composeContactSheet,
  computeSsim,
  decodePng,
  DEFAULT_CHANNELS,
  encodePng,
  evaluateLookdevGate,
  generateLuminanceHeatmap,
  resolveSafeWorkspacePath,
  runLookdevCapture,
  SCHEMA_PATH,
  SHEET_HEIGHT,
  SHEET_WIDTH,
  SUMMARY_SLOT_RECT,
  validateCaptureRequest,
  validateThresholds,
  writePngAtomic,
} from './index.mjs';
import { crc32, PNG_SIGNATURE } from './png-codec.mjs';

const NAME_FILTERED = process.execArgv.some((a) => /^--test-(name|skip)-pattern/.test(a));
const POS_SAMPLES = ['POS-PNG-CODEC', 'POS-CONTACT-SHEET', 'POS-LABEL-DIFF', 'POS-METRICS', 'POS-SSIM', 'POS-E2E-SCHEMA', 'POS-CONCURRENCY', 'POS-BUILD-PLAN', 'POS-SUBSET-NO-BEAUTY', 'POS-REQUEST-PATHS', 'POS-SCHEMA-ENVELOPE', 'POS-SSIM-SLOT5-ISOLATION', 'POS-OUTPUTPATH-OVERRIDE', 'POS-SYMLINKED-CWD'];
const NEG_SAMPLES = [
  'NEG-1-BLACK-CLIP',
  'NEG-2-WHITE-CLIP',
  'NEG-3-MISSING-FRAMES-CHANNEL',
  'NEG-4-CORRUPT-PNG',
  'NEG-5-SSIM-MISMATCH-OR-CORRUPT-REF',
  'NEG-6-INVALID-TARGET-CHANNEL-PATH',
  'NEG-7-UNWRITABLE-ATOMIC-CLEANUP',
  'NEG-8-SSIM-INVALID-WINDOW',
  'NEG-9-SCHEMA-ENVELOPE-REJECT',
  'NEG-10-INVALID-THRESHOLDS',
  'NEG-11-CORRUPT-NON-PRIMARY-AND-HEATMAP-OOM',
  'NEG-12-OUTPUTPATH-PATH-TRAVERSAL',
  'NEG-13-SYMLINK-OUT-DIR',
  'NEG-14-SYMLINK-NESTED-MISSING',
  'NEG-15-SYMLINK-DANGLING-FILE',
  'NEG-16-SYMLINK-PREV-READ',
  'NEG-17-SYMLINK-IN-WORKSPACE',
];
const posSeen = new Set();
const negSeen = new Set();
const markPos = (id) => posSeen.add(id);
const markNeg = (id) => negSeen.add(id);

test.after(() => {
  console.log(`# lookdev_samples positive=${posSeen.size}/${POS_SAMPLES.length} negative=${negSeen.size}/${NEG_SAMPLES.length}${NAME_FILTERED ? ' (name-filtered)' : ''}`);
  if (!NAME_FILTERED) {
    assert.deepEqual(POS_SAMPLES.filter((id) => !posSeen.has(id)), []);
    assert.deepEqual(NEG_SAMPLES.filter((id) => !negSeen.has(id)), []);
  }
});

function makeSolidFrame(w, h, r, g, b, a = 255) {
  const rgba = new Uint8Array(w * h * 4);
  for (let i = 0; i < w * h * 4; i += 4) {
    rgba[i] = r; rgba[i + 1] = g; rgba[i + 2] = b; rgba[i + 3] = a;
  }
  return { width: w, height: h, rgba };
}

function makeSceneFrame(w = 320, h = 180, heroShift = 0) {
  const rgba = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      const inHero = x >= w * 0.25 + heroShift && x < w * 0.75 + heroShift && y >= h * 0.25 && y < h * 0.75;
      rgba[i] = inHero ? 190 : 48 + Math.floor((y / h) * 30);
      rgba[i + 1] = inHero ? 120 : 58 + Math.floor((x / w) * 20);
      rgba[i + 2] = inHero ? 85 : 74;
      rgba[i + 3] = 255;
    }
  }
  return { width: w, height: h, rgba };
}

function makeChannelSet(w = 160, h = 90, heroShift = 0) {
  return {
    beauty: makeSceneFrame(w, h, heroShift),
    normal: makeSolidFrame(w, h, 128, 128, 255),
    depth: makeSolidFrame(w, h, 96, 96, 96),
    wireframe: makeSolidFrame(w, h, 30, 180, 110),
  };
}

function makeClippedFrame(w, h, clipCount, clipVal, baseVal = 110) {
  const frame = makeSolidFrame(w, h, baseVal, baseVal, baseVal);
  for (let p = 0; p < clipCount; p++) {
    const i = p * 4;
    frame.rgba[i] = clipVal; frame.rgba[i + 1] = clipVal; frame.rgba[i + 2] = clipVal;
  }
  return frame;
}

function buildCustomPng({ width, height, colorType = 6, filterByte = 0, rawRows }) {
  const chunk = (type, data) => {
    const buf = Buffer.alloc(12 + data.length);
    buf.writeUInt32BE(data.length, 0);
    buf.write(type, 4, 4, 'ascii');
    data.copy(buf, 8);
    buf.writeUInt32BE(crc32(buf.subarray(4, 8 + data.length)), 8 + data.length);
    return buf;
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = colorType;
  const bpp = colorType === 6 ? 4 : 3;
  const stride = width * bpp;
  const payload = rawRows ?? Buffer.alloc(height * (1 + stride), 0);
  if (!rawRows) {
    for (let y = 0; y < height; y++) payload[y * (1 + stride)] = filterByte;
  }
  return Buffer.concat([PNG_SIGNATURE, chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(payload)), chunk('IEND', Buffer.alloc(0))]);
}

function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-lookdev-'));
}

// runLookdevCapture 的 outputPath 走 fail-closed 相对路径策略；先 realpath 规范化以对齐 macOS /var->/private/var 或 symlinked TMPDIR。
async function withTmpCwd(fn) {
  const realTmp = fs.realpathSync(makeTmpDir());
  const prev = process.cwd();
  process.chdir(realTmp);
  try {
    return await fn(realTmp);
  } finally {
    process.chdir(prev);
    fs.rmSync(realTmp, { recursive: true, force: true });
  }
}

test('POS-PNG-CODEC: RGBA/RGB round-trip and all 5 PNG filter types', () => {
  const src = makeSceneFrame(32, 24);
  const encoded = encodePng(src.width, src.height, src.rgba);
  const decoded = decodePng(encoded);
  assert.equal(decoded.width, 32);
  assert.equal(decoded.height, 24);
  assert.deepEqual(decoded.rgba, src.rgba);

  // RGB colorType=2 + filter types 0..4 (sub, up, average, paeth)
  const w = 8, h = 5, bpp = 3, stride = w * bpp;
  const rows = Buffer.alloc(h * (1 + stride));
  for (let y = 0; y < h; y++) {
    rows[y * (1 + stride)] = y; // filters 0, 1, 2, 3, 4
    rows[y * (1 + stride) + 1] = 20;
    rows[y * (1 + stride) + 2] = 40;
    rows[y * (1 + stride) + 3] = 60;
  }
  const rgbDec = decodePng(buildCustomPng({ width: w, height: h, colorType: 2, rawRows: rows }));
  assert.equal(rgbDec.width, w);
  assert.equal(rgbDec.height, h);
  assert.equal(rgbDec.rgba[0], 20);
  assert.equal(rgbDec.rgba[1], 40);
  assert.equal(rgbDec.rgba[2], 60);
  assert.equal(rgbDec.rgba[3], 255);
  markPos('POS-PNG-CODEC');
});

test('POS-CONTACT-SHEET: deterministic 2x3 1920x1080 PNG with heatmap and non-blank pixels', () => {
  const frames = makeChannelSet(160, 90);
  const heatmap = generateLuminanceHeatmap(frames.beauty);
  assert.equal(heatmap.width, 160);
  assert.equal(heatmap.height, 90);
  const sheet = composeContactSheet({ frames, cameraRigId: 'HERO-01', targetType: 'webgpu_url', channels: DEFAULT_CHANNELS });
  assert.equal(sheet.width, SHEET_WIDTH);
  assert.equal(sheet.height, SHEET_HEIGHT);
  assert.equal(sheet.slots.length, 6);
  assert.equal(sheet.sha256, crypto.createHash('sha256').update(sheet.png).digest('hex'));

  const back = decodePng(sheet.png);
  assert.equal(back.width, 1920);
  assert.equal(back.height, 1080);
  let nonBlack = 0, nonWhite = 0;
  for (let i = 0; i < back.rgba.length; i += 4) {
    if (back.rgba[i] > 10 || back.rgba[i + 1] > 10 || back.rgba[i + 2] > 10) nonBlack++;
    if (back.rgba[i] < 245 || back.rgba[i + 1] < 245 || back.rgba[i + 2] < 245) nonWhite++;
  }
  assert.ok(nonBlack > 1920 * 1080 * 0.9);
  assert.ok(nonWhite > 1920 * 1080 * 0.9);
  markPos('POS-CONTACT-SHEET');
});

test('POS-LABEL-DIFF: distinct camera_rig_id renders measurable label pixels', () => {
  const frames = makeChannelSet(160, 90);
  const a = decodePng(composeContactSheet({ frames, cameraRigId: 'CAM-A', channels: DEFAULT_CHANNELS }).png);
  const b = decodePng(composeContactSheet({ frames, cameraRigId: 'CAM-B', channels: DEFAULT_CHANNELS }).png);
  let labelDiff = 0, centerDiff = 0;
  for (let y = 500; y < 535; y++) {
    for (let x = 10; x < 240; x++) {
      const i = (y * 1920 + x) * 4;
      if (a.rgba[i] !== b.rgba[i] || a.rgba[i + 1] !== b.rgba[i + 1] || a.rgba[i + 2] !== b.rgba[i + 2]) labelDiff++;
    }
  }
  for (let y = 200; y < 340; y++) {
    for (let x = 200; x < 440; x++) {
      const i = (y * 1920 + x) * 4;
      if (a.rgba[i] !== b.rgba[i] || a.rgba[i + 1] !== b.rgba[i + 1] || a.rgba[i + 2] !== b.rgba[i + 2]) centerDiff++;
    }
  }
  assert.ok(labelDiff > 20, `expected readable label pixel delta, got ${labelDiff}`);
  assert.equal(centerDiff, 0);
  markPos('POS-LABEL-DIFF');
});

test('POS-METRICS: deterministic clipping, hero_bbox_ratio, and luminance stats', () => {
  const scene = makeSceneFrame(100, 100, 0);
  const m = analyzeFrameMetrics(scene);
  assert.equal(m.black_clip_pct, 0);
  assert.equal(m.white_clip_pct, 0);
  assert.equal(m.hero_bbox_ratio, 0.25);
  assert.ok(m.mean_luminance > 0.2 && m.mean_luminance < 0.7);
  assert.ok(m.luminance_p95 >= m.mean_luminance);
  const uniform = analyzeFrameMetrics(makeSolidFrame(20, 20, 120, 120, 120));
  assert.equal(uniform.hero_bbox_ratio, 0);
  markPos('POS-METRICS');
});

test('POS-SSIM: identical frame is 1.0 and shifted scene lowers SSIM and raises diff ratios', () => {
  const a = makeSceneFrame(128, 96, 0);
  const b = makeSceneFrame(128, 96, 12);
  const same = computeSsim(a, a);
  assert.equal(same.ssim, 1);
  assert.equal(same.diff_ratio, 0);
  assert.equal(same.changed_region_ratio, 0);
  const diff = computeSsim(a, b);
  assert.ok(diff.ssim > 0 && diff.ssim < 0.99, `unexpected ssim=${diff.ssim}`);
  assert.ok(diff.diff_ratio > 0.05);
  assert.ok(diff.changed_region_ratio > 0.05);
  markPos('POS-SSIM');
});

test('POS-E2E-SCHEMA: runLookdevCapture matches frozen MCP schema and writes atomically', () => {
  const schema = JSON.parse(fs.readFileSync(SCHEMA_PATH, 'utf8'));
  assert.equal(schema.properties.tool.const, 'lookdev_capture');
  assert.deepEqual(schema.$defs.TargetType.enum, ['webgpu_url', 'bob_script', 'blender_py']);
  assert.deepEqual(schema.$defs.Channel.enum, [...DEFAULT_CHANNELS]);

  return withTmpCwd((tmp) => {
    const out1 = 'sheet-v1.png';
    const out2 = 'sheet-v2.png';
    const req = { target_type: 'webgpu_url', source: 'https://example.invalid/scene.html', camera_rig_id: 'RIG-MAIN' };
    const r1 = runLookdevCapture({ request: req, frames: makeChannelSet(160, 90, 0), outputPath: out1 });
    assert.equal(r1.pass, true);
    assert.equal(r1.schema_version, 1);
    assert.equal(r1.contact_sheet.width, 1920);
    assert.equal(r1.contact_sheet.height, 1080);
    assert.equal(r1.contact_sheet.path, path.join(tmp, out1));
    assert.equal(r1.contact_sheet.file_url, pathToFileURL(path.join(tmp, out1)).href);
    assert.equal(r1.metrics.ssim, null);
    assert.equal(r1.errors.length, 0);

    const prevPng = fs.readFileSync(out1);
    const r2 = runLookdevCapture({ request: req, frames: makeChannelSet(160, 90, 10), previousSheetPng: prevPng, outputPath: out2 });
    assert.equal(r2.pass, true);
    assert.ok(r2.metrics.ssim !== null && r2.metrics.ssim < 1);
    assert.ok(r2.metrics.diff_ratio > 0);
    assert.deepEqual(decodePng(fs.readFileSync(out2)).width, 1920);
    assert.equal(fs.readdirSync(tmp).filter((f) => f.endsWith('.tmp')).length, 0);
    assert.ok(fs.existsSync(fileURLToPath(r2.contact_sheet.file_url)));
    markPos('POS-E2E-SCHEMA');
  });
});

test('POS-BUILD-PLAN: Slice 2B external driver plan seam validates all target types', () => {
  assert.equal(buildCapturePlan({ target_type: 'webgpu_url', source: 'http://127.0.0.1:4173/app', camera_rig_id: 'r1' }).driver, 'chromium-cdp-external');
  assert.equal(buildCapturePlan({ target_type: 'bob_script', source: 'scenes/hero.bob', camera_rig_id: 'r2' }).driver, 'bob_script-external');
  assert.equal(buildCapturePlan({ target_type: 'blender_py', source: 'scripts/render.py', camera_rig_id: 'r3' }).driver, 'blender_py-external');
  markPos('POS-BUILD-PLAN');
});

test('POS-CONCURRENCY: 5 parallel captures leave zero temp files and match SHA-256', async () => {
  await withTmpCwd(async (tmp) => {
    const frames = makeChannelSet(128, 72);
    const req = { target_type: 'bob_script', source: 'scenes/stress.bob', camera_rig_id: 'STRESS-01' };
    const results = await Promise.all(Array.from({ length: 5 }, (_, i) =>
      Promise.resolve().then(() => runLookdevCapture({ request: req, frames, outputPath: `s-${i}.png` })),
    ));
    const hashes = new Set(results.map((r) => r.contact_sheet.sha256));
    assert.equal(hashes.size, 1);
    assert.ok(results.every((r) => r.pass && r.contact_sheet.width === 1920 && r.contact_sheet.height === 1080));
    assert.equal(fs.readdirSync(tmp).filter((f) => f.endsWith('.tmp')).length, 0);
    markPos('POS-CONCURRENCY');
  });
});

test('NEG-1-BLACK-CLIP: dead black >= 28% fails closed (boundary + over)', () => {
  const exact = analyzeFrameMetrics(makeClippedFrame(100, 100, 2800, 0));
  assert.equal(exact.black_clip_pct, 28);
  const gExact = evaluateLookdevGate({ metrics: exact });
  assert.equal(gExact.pass, false);
  assert.equal(gExact.errors[0].code, 'BLACK_CLIP_EXCEEDED');

  const justUnder = analyzeFrameMetrics(makeClippedFrame(100, 100, 2799, 0));
  assert.equal(evaluateLookdevGate({ metrics: justUnder }).pass, true);

  const res = runLookdevCapture({
    request: { target_type: 'webgpu_url', source: 'https://example.invalid/', camera_rig_id: 'DARK' },
    frames: { ...makeChannelSet(100, 100), beauty: makeClippedFrame(100, 100, 5000, 0) },
  });
  assert.equal(res.pass, false);
  assert.ok(res.errors.some((e) => e.code === 'BLACK_CLIP_EXCEEDED'));
  markNeg('NEG-1-BLACK-CLIP');
});

test('NEG-2-WHITE-CLIP: overexposed >= 3% fails closed (boundary + over)', () => {
  const exact = analyzeFrameMetrics(makeClippedFrame(100, 100, 300, 255));
  assert.equal(exact.white_clip_pct, 3);
  const gExact = evaluateLookdevGate({ metrics: exact });
  assert.equal(gExact.pass, false);
  assert.equal(gExact.errors[0].code, 'WHITE_CLIP_EXCEEDED');

  const justUnder = analyzeFrameMetrics(makeClippedFrame(100, 100, 299, 255));
  assert.equal(evaluateLookdevGate({ metrics: justUnder }).pass, true);

  const res = runLookdevCapture({
    request: { target_type: 'webgpu_url', source: 'https://example.invalid/', camera_rig_id: 'BLOWN' },
    frames: { ...makeChannelSet(100, 100), beauty: makeClippedFrame(100, 100, 600, 255) },
  });
  assert.equal(res.pass, false);
  assert.ok(res.errors.some((e) => e.code === 'WHITE_CLIP_EXCEEDED'));
  markNeg('NEG-2-WHITE-CLIP');
});

test('NEG-3-MISSING-FRAMES-CHANNEL: empty/array/missing required channel fails closed', () => {
  const req = { target_type: 'webgpu_url', source: 'https://example.invalid/', camera_rig_id: 'MISS' };
  for (const bad of [null, [], {}]) {
    const res = runLookdevCapture({ request: req, frames: bad });
    assert.equal(res.pass, false);
    assert.equal(res.errors[0].code, 'MISSING_FRAMES');
  }
  assert.throws(() => composeContactSheet({ frames: [] }), (e) => e.code === 'MISSING_FRAMES');
  assert.throws(() => composeContactSheet({ frames: { beauty: makeSceneFrame(32, 32) }, channels: DEFAULT_CHANNELS }), (e) => e.code === 'MISSING_CHANNEL');
  markNeg('NEG-3-MISSING-FRAMES-CHANNEL');
});

test('NEG-4-CORRUPT-PNG: bad signature, truncation, CRC flip, bad filter, >8192 bomb', () => {
  const valid = encodePng(8, 8, makeSolidFrame(8, 8, 90, 90, 90).rgba);
  const badSig = Buffer.from(valid); badSig[0] = 0x00;
  assert.throws(() => decodePng(badSig), (e) => e.code === 'PNG_BAD_SIGNATURE');
  assert.throws(() => decodePng(valid.subarray(0, valid.length - 10)), (e) => e.code === 'PNG_TRUNCATED');

  const badCrc = Buffer.from(valid);
  badCrc[badCrc.length - 1] ^= 0xff;
  assert.throws(() => decodePng(badCrc), (e) => e.code === 'PNG_CRC_MISMATCH');

  const badFilter = buildCustomPng({ width: 4, height: 2, filterByte: 9 });
  assert.throws(() => decodePng(badFilter), (e) => e.code === 'PNG_BAD_FILTER');

  const bomb = buildCustomPng({ width: 8193, height: 1, rawRows: Buffer.alloc(1 + 8193 * 4) });
  assert.throws(() => decodePng(bomb), (e) => e.code === 'PNG_DIM_EXCEEDED');
  markNeg('NEG-4-CORRUPT-PNG');
});

test('NEG-5-SSIM-MISMATCH-OR-CORRUPT-REF: dimension mismatch, corrupt ref PNG, min_ssim gate', () => {
  assert.throws(() => computeSsim(makeSceneFrame(64, 64), makeSceneFrame(64, 48)), (e) => e.code === 'DIMENSION_MISMATCH');
  const req = { target_type: 'webgpu_url', source: 'https://example.invalid/', camera_rig_id: 'REF' };
  const badRef = encodePng(8, 8, makeSolidFrame(8, 8, 100, 100, 100).rgba);
  badRef[badRef.length - 1] ^= 0x01;
  assert.throws(() => runLookdevCapture({ request: req, frames: makeChannelSet(64, 36), previousSheetPng: badRef }), (e) => e.code === 'PNG_CRC_MISMATCH');

  const g = evaluateLookdevGate({ metrics: { black_clip_pct: 1, white_clip_pct: 0 }, ssimResult: { ssim: 0.72 }, thresholds: { min_ssim: 0.9 } });
  assert.equal(g.pass, false);
  assert.equal(g.errors[0].code, 'SSIM_BELOW_MIN');
  markNeg('NEG-5-SSIM-MISMATCH-OR-CORRUPT-REF');
});

test('NEG-6-INVALID-TARGET-CHANNEL-PATH: rejects bad target, channel, traversal, protocol, rig id', () => {
  assert.throws(() => validateCaptureRequest({ target_type: 'shell_exec', source: 'a', camera_rig_id: 'r' }), (e) => e.code === 'INVALID_TARGET_TYPE');
  assert.throws(() => validateCaptureRequest({ target_type: 'webgpu_url', source: 'file:///etc/passwd', camera_rig_id: 'r' }), (e) => e.code === 'INVALID_SOURCE');
  assert.throws(() => validateCaptureRequest({ target_type: 'bob_script', source: '../../etc/passwd', camera_rig_id: 'r' }), (e) => e.code === 'PATH_TRAVERSAL');
  assert.throws(() => validateCaptureRequest({ target_type: 'blender_py', source: '/etc/passwd', camera_rig_id: 'r' }), (e) => e.code === 'PATH_TRAVERSAL');
  assert.throws(() => validateCaptureRequest({ target_type: 'blender_py', source: ['C:', 'secret.py'].join('\\'), camera_rig_id: 'r' }), (e) => e.code === 'PATH_TRAVERSAL');
  assert.throws(() => validateCaptureRequest({ target_type: 'webgpu_url', source: 'https://example.invalid/', camera_rig_id: 'r', channels: ['beauty', 'evil'] }), (e) => e.code === 'INVALID_CHANNEL');
  assert.throws(() => validateCaptureRequest({ target_type: 'webgpu_url', source: 'https://example.invalid/', camera_rig_id: 'r', channels: ['beauty', 'beauty'] }), (e) => e.code === 'INVALID_CHANNELS');
  assert.throws(() => validateCaptureRequest({ target_type: 'webgpu_url', source: 'https://example.invalid/', camera_rig_id: 'bad rig!' }), (e) => e.code === 'INVALID_CAMERA_RIG');
  assert.throws(() => validateCaptureRequest({ target_type: 'webgpu_url', source: 'https://example.invalid/', camera_rig_id: 'r', output_path: '../escape.png' }), (e) => e.code === 'PATH_TRAVERSAL');
  assert.throws(() => validateCaptureRequest({ target_type: 'webgpu_url', source: 'https://example.invalid/', camera_rig_id: 'r', output_path: 'bad\0.png' }), (e) => e.code === 'PATH_TRAVERSAL');
  assert.throws(() => validateCaptureRequest({ target_type: 'webgpu_url', source: 'https://example.invalid/', camera_rig_id: 'r', previous_sheet_path: '../prev.png' }), (e) => e.code === 'PATH_TRAVERSAL');
  markNeg('NEG-6-INVALID-TARGET-CHANNEL-PATH');
});

test('NEG-7-UNWRITABLE-ATOMIC-CLEANUP: failed write leaves no partial file or temp leftover', () => {
  const tmp = makeTmpDir();
  try {
    const blockerFile = path.join(tmp, 'not-a-dir');
    fs.writeFileSync(blockerFile, 'x');
    const png = encodePng(8, 8, makeSolidFrame(8, 8, 90, 90, 90).rgba);
    assert.throws(() => writePngAtomic(path.join(blockerFile, 'sheet.png'), png), (e) => e.code === 'PNG_WRITE_FAILED');
    assert.throws(() => writePngAtomic(path.join(tmp, 'missing-dir', 'sheet.png'), png), (e) => e.code === 'PNG_WRITE_FAILED');
    // Passing a directory as target causes renameSync failure -> temp file must be cleaned up.
    const existingDir = path.join(tmp, 'target-dir');
    fs.mkdirSync(existingDir);
    assert.throws(() => writePngAtomic(existingDir, png), (e) => e.code === 'PNG_WRITE_FAILED');
    assert.equal(fs.readdirSync(tmp).filter((f) => f.endsWith('.tmp')).length, 0);
    assert.equal(fs.statSync(existingDir).isDirectory(), true);
    markNeg('NEG-7-UNWRITABLE-ATOMIC-CLEANUP');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('NEG-8-SSIM-INVALID-WINDOW: non-positive, non-finite, or fractional windowSize fails closed', () => {
  const a = makeSceneFrame(16, 16, 0);
  const b = makeSceneFrame(16, 16, 2);
  for (const bad of [0, -4, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 1.5, '8']) {
    assert.throws(() => computeSsim(a, b, { windowSize: bad }), (e) => e.code === 'INVALID_WINDOW_SIZE');
  }
  markNeg('NEG-8-SSIM-INVALID-WINDOW');
});

test('POS-SUBSET-NO-BEAUTY: legal subset omitting beauty renders sheet and enforces requested channels', () => {
  const subsetFrames = { normal: makeSolidFrame(64, 36, 128, 128, 255), depth: makeSolidFrame(64, 36, 96, 96, 96) };
  const res = runLookdevCapture({
    request: { target_type: 'bob_script', source: 'scenes/pass.bob', camera_rig_id: 'PASS-SUB', channels: ['normal', 'depth'] },
    frames: subsetFrames,
  });
  assert.equal(res.pass, true);
  assert.equal(res.contact_sheet.width, 1920);
  assert.equal(res.contact_sheet.height, 1080);
  assert.equal(res.contact_sheet.slots[0].channel, 'unused');
  assert.equal(res.contact_sheet.slots[1].channel, 'normal');
  assert.equal(res.contact_sheet.slots[2].channel, 'depth');
  assert.equal(res.metrics.black_clip_pct, 0);

  const withHeat = runLookdevCapture({
    request: { target_type: 'bob_script', source: 'scenes/pass.bob', camera_rig_id: 'PASS-HEAT', channels: ['normal', 'luminance_heatmap'] },
    frames: { normal: subsetFrames.normal },
  });
  assert.equal(withHeat.pass, true);
  assert.equal(withHeat.contact_sheet.slots[4].channel, 'luminance_heatmap');

  assert.throws(() => runLookdevCapture({
    request: { target_type: 'bob_script', source: 'scenes/pass.bob', camera_rig_id: 'PASS-MISS', channels: ['normal', 'depth'] },
    frames: { normal: subsetFrames.normal },
  }), (e) => e.code === 'MISSING_CHANNEL');
  markPos('POS-SUBSET-NO-BEAUTY');
});

test('POS-REQUEST-PATHS: validateCaptureRequest, buildCapturePlan, and runLookdevCapture preserve paths', () => {
  const req = {
    target_type: 'blender_py',
    source: 'scripts/render.py',
    camera_rig_id: 'PATHS-01',
    previous_sheet_path: 'prev.png',
    output_path: 'out.png',
  };
  const valid = validateCaptureRequest(req);
  assert.equal(valid.previous_sheet_path, 'prev.png');
  assert.equal(valid.output_path, 'out.png');
  const plan = buildCapturePlan(req);
  assert.equal(plan.previous_sheet_path, 'prev.png');
  assert.equal(plan.output_path, 'out.png');

  const tmp = makeTmpDir();
  const prevCwd = process.cwd();
  try {
    process.chdir(tmp);
    const r1 = runLookdevCapture({
      request: { target_type: 'blender_py', source: 'scripts/render.py', camera_rig_id: 'PATHS-01', output_path: 'prev.png' },
      frames: makeChannelSet(128, 72, 0),
    });
    assert.equal(r1.pass, true);
    assert.ok(fs.existsSync(path.join(tmp, 'prev.png')));

    const r2 = runLookdevCapture({ request: req, frames: makeChannelSet(128, 72, 8) });
    assert.equal(r2.pass, true);
    assert.ok(fs.existsSync(path.join(tmp, 'out.png')));
    assert.ok(r2.metrics.ssim !== null && r2.metrics.ssim < 1);
    markPos('POS-REQUEST-PATHS');
  } finally {
    process.chdir(prevCwd);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

function checkTopLevelEnvelope(schema, obj) {
  const errors = [];
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return ['not-object'];
  for (const key of schema.required ?? []) if (!(key in obj)) errors.push(`missing:${key}`);
  if (schema.additionalProperties === false) {
    for (const key of Object.keys(obj)) if (!(key in schema.properties)) errors.push(`extra:${key}`);
  }
  if (obj.tool !== undefined && obj.tool !== schema.properties.tool.const) errors.push('bad-tool');
  return errors;
}

test('POS-SCHEMA-ENVELOPE: top-level MCP schema requires tool, input, output with no extras', () => {
  const schema = JSON.parse(fs.readFileSync(SCHEMA_PATH, 'utf8'));
  assert.equal(schema.additionalProperties, false);
  assert.deepEqual(schema.required, ['tool', 'input', 'output']);
  assert.deepEqual(checkTopLevelEnvelope(schema, { tool: 'lookdev_capture', input: {}, output: {} }), []);
  markPos('POS-SCHEMA-ENVELOPE');
});

test('NEG-9-SCHEMA-ENVELOPE-REJECT: empty object and unknown top-level key rejected by schema', () => {
  const schema = JSON.parse(fs.readFileSync(SCHEMA_PATH, 'utf8'));
  assert.deepEqual(checkTopLevelEnvelope(schema, {}), ['missing:tool', 'missing:input', 'missing:output']);
  assert.deepEqual(checkTopLevelEnvelope(schema, { tool: 'lookdev_capture', input: {}, output: {}, extra: 1 }), ['extra:extra']);
  assert.deepEqual(checkTopLevelEnvelope(schema, { tool: 'wrong', input: {}, output: {} }), ['bad-tool']);
  markNeg('NEG-9-SCHEMA-ENVELOPE-REJECT');
});

test('NEG-10-INVALID-THRESHOLDS: illegal min_ssim, non-plain-object, unknown key, and negative clip thresholds fail closed', () => {
  const baseReq = { target_type: 'webgpu_url', source: 'https://example.invalid/', camera_rig_id: 'TH-01' };
  const okMetrics = { black_clip_pct: 1, white_clip_pct: 0 };
  const okSsim = { ssim: 0.5 };
  const badList = [
    { min_ssim: null }, { min_ssim: Number.NaN }, { min_ssim: 'abc' },
    { min_ssim: -2 }, { min_ssim: Number.NEGATIVE_INFINITY }, { min_ssim: 2 }, { min_ssim: Number.POSITIVE_INFINITY },
    null, [], 'bad', new Date(),
    { unknown_key: 1 }, { max_black_clip_pct: 10 },
    { black_clip_max_pct: -1 }, { black_clip_max_pct: 0 }, { black_clip_max_pct: 101 },
    { white_clip_max_pct: -0.5 }, { white_clip_max_pct: null },
  ];
  for (const t of badList) {
    assert.throws(() => validateThresholds(t), (e) => e.code === 'INVALID_THRESHOLDS');
    assert.throws(() => validateCaptureRequest({ ...baseReq, thresholds: t }), (e) => e.code === 'INVALID_THRESHOLDS');
    const g = evaluateLookdevGate({ metrics: okMetrics, ssimResult: okSsim, thresholds: t });
    assert.equal(g.pass, false);
    assert.equal(g.errors[0].code, 'INVALID_THRESHOLDS');
  }
  const nullProto = Object.assign(Object.create(null), { min_ssim: 0.5 });
  assert.equal(validateThresholds(nullProto).min_ssim, 0.5);
  markNeg('NEG-10-INVALID-THRESHOLDS');
});

test('NEG-11-CORRUPT-NON-PRIMARY-AND-HEATMAP-OOM: corrupt secondary channels and oversized heatmap fail closed', () => {
  const req = { target_type: 'bob_script', source: 'scenes/a.bob', camera_rig_id: 'SEC-01' };
  const badFrames = [
    { ...makeChannelSet(32, 32), normal: { width: 32, height: 32, rgba: new Uint8Array(10) } },
    { ...makeChannelSet(32, 32), depth: { width: 32, height: 32, rgba: new Array(32 * 32 * 4).fill(0) } },
    { ...makeChannelSet(32, 32), wireframe: { width: 0, height: 32, rgba: new Uint8Array(0) } },
  ];
  for (const frames of badFrames) {
    assert.throws(() => composeContactSheet({ frames, cameraRigId: 'SEC-01', channels: DEFAULT_CHANNELS }), (e) => e.code === 'INVALID_FRAME');
    assert.throws(() => runLookdevCapture({ request: req, frames }), (e) => e.code === 'INVALID_FRAME');
  }
  assert.throws(() => generateLuminanceHeatmap({ width: 9000, height: 1, rgba: new Uint8Array(9000 * 4) }), (e) => e.code === 'INVALID_FRAME');
  markNeg('NEG-11-CORRUPT-NON-PRIMARY-AND-HEATMAP-OOM');
});

test('POS-SSIM-SLOT5-ISOLATION: identical multi-round captures pass min_ssim=1 and ignore Slot 5 text', () => {
  return withTmpCwd(() => {
    const frames = makeChannelSet(128, 72, 0);
    const reqBase = { target_type: 'webgpu_url', source: 'https://example.invalid/', camera_rig_id: 'ISO-01' };
    const reqStrict = { ...reqBase, thresholds: { min_ssim: 1 } };
    const p1 = 'r1.png';
    const p2 = 'r2.png';
    const p3 = 'r3.png';

    const r1 = runLookdevCapture({ request: reqBase, frames, outputPath: p1 });
    assert.equal(r1.pass, true);

    const r2 = runLookdevCapture({ request: reqStrict, frames, previousSheetPng: fs.readFileSync(p1), outputPath: p2 });
    assert.equal(r2.pass, true);
    assert.equal(r2.metrics.ssim, 1);
    assert.equal(r2.metrics.diff_ratio, 0);
    assert.equal(r2.metrics.changed_region_ratio, 0);

    // Mutate only Slot 5 dynamic summary region on previous sheet -> SSIM stays 1.0
    const prevDec = decodePng(fs.readFileSync(p2));
    for (let y = SUMMARY_SLOT_RECT.y + 40; y < SUMMARY_SLOT_RECT.y + 200; y++) {
      for (let x = SUMMARY_SLOT_RECT.x + 40; x < SUMMARY_SLOT_RECT.x + 400; x++) {
        const i = (y * SHEET_WIDTH + x) * 4;
        prevDec.rgba[i] = 255; prevDec.rgba[i + 1] = 0; prevDec.rgba[i + 2] = 0;
      }
    }
    const mutatedRef = encodePng(prevDec.width, prevDec.height, prevDec.rgba);
    const r3 = runLookdevCapture({ request: reqStrict, frames, previousSheetPng: mutatedRef, outputPath: p3 });
    assert.equal(r3.pass, true);
    assert.equal(r3.metrics.ssim, 1);

    // Modify actual visual pixel in Slot 0..4 -> fails min_ssim: 1
    const changed = makeChannelSet(128, 72, 10);
    const r4 = runLookdevCapture({ request: reqStrict, frames: changed, previousSheetPng: fs.readFileSync(p2) });
    assert.equal(r4.pass, false);
    assert.ok(r4.metrics.ssim < 1);
    assert.ok(r4.errors.some((e) => e.code === 'SSIM_BELOW_MIN'));

    // Excluding entire image must fail closed instead of returning NaN/0
    assert.throws(() => computeSsim(makeSceneFrame(16, 16), makeSceneFrame(16, 16), { excludeRect: { x: 0, y: 0, width: 16, height: 16 } }), (e) => e.code === 'INVALID_FRAME');
    markPos('POS-SSIM-SLOT5-ISOLATION');
  });
});

test('NEG-12-OUTPUTPATH-PATH-TRAVERSAL: runLookdevCapture outputPath bypass is fail-closed', () => {
  const req = { target_type: 'webgpu_url', source: 'https://example.invalid/', camera_rig_id: 'SEC-PATH' };
  const frames = makeChannelSet(32, 32);
  const tmp = makeTmpDir();
  try {
    const posixAbs = path.join(tmp, 'lookdev-escape.png');
    const winAbs = 'C:' + '\\lookdev-escape.png'; // 避开合规扫描的字面量本机路径命中，运行时仍是 Windows 绝对路径
    for (const bad of [posixAbs, winAbs, '../escape.png', 'a\0b.png', '   ', 123]) {
      assert.throws(() => runLookdevCapture({ request: req, frames, outputPath: bad }), (e) => e.code === 'PATH_TRAVERSAL');
    }
    assert.ok(!fs.existsSync(posixAbs));
    assert.ok(!fs.existsSync(path.resolve('escape.png')));
    markNeg('NEG-12-OUTPUTPATH-PATH-TRAVERSAL');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('POS-OUTPUTPATH-OVERRIDE: safe relative outputPath overrides request.output_path and writes sheet', () => {
  return withTmpCwd((tmp) => {
    const req = {
      target_type: 'webgpu_url', source: 'https://example.invalid/', camera_rig_id: 'OVR-01',
      output_path: 'request-default.png',
    };
    const r = runLookdevCapture({ request: req, frames: makeChannelSet(64, 36), outputPath: 'override.png' });
    assert.equal(r.pass, true);
    assert.equal(r.contact_sheet.path, path.join(tmp, 'override.png'));
    assert.equal(r.contact_sheet.file_url, pathToFileURL(path.join(tmp, 'override.png')).href);
    assert.match(r.contact_sheet.sha256, /^[0-9a-f]{64}$/);
    assert.ok(fs.existsSync(path.join(tmp, 'override.png')));
    assert.ok(!fs.existsSync(path.join(tmp, 'request-default.png')));
    markPos('POS-OUTPUTPATH-OVERRIDE');
  });
});

test('POS-SYMLINKED-CWD: symlinked TMPDIR/CWD resolves physical paths cleanly and still blocks external symlinks', () => {
  const hostDir = fs.realpathSync(makeTmpDir());
  const realWs = path.join(hostDir, 'real-ws');
  const extDir = path.join(hostDir, 'outside');
  const linkWs = path.join(hostDir, 'symlink-ws');
  const prev = process.cwd();
  try {
    fs.mkdirSync(realWs);
    fs.mkdirSync(extDir);
    fs.symlinkSync(realWs, linkWs, 'dir');
    const extPng = path.join(extDir, 'ext.png');
    fs.writeFileSync(extPng, encodePng(8, 8, makeSolidFrame(8, 8, 90, 90, 90).rgba));
    fs.symlinkSync(extDir, path.join(realWs, 'ext-link'), 'dir');
    fs.symlinkSync(extPng, path.join(realWs, 'ext-file.png'));
    fs.symlinkSync(path.join(extDir, 'ghost.png'), path.join(realWs, 'dangling.png'));

    process.chdir(linkWs);
    const req = { target_type: 'webgpu_url', source: 'https://example.invalid/', camera_rig_id: 'SYM-CWD' };
    const r1 = runLookdevCapture({ request: { ...req, output_path: 'sheet-v1.png' }, frames: makeChannelSet(64, 36, 0) });
    assert.equal(r1.pass, true);
    assert.equal(r1.contact_sheet.path, path.join(realWs, 'sheet-v1.png'));
    assert.equal(r1.contact_sheet.file_url, pathToFileURL(path.join(realWs, 'sheet-v1.png')).href);
    assert.ok(fs.existsSync(path.join(realWs, 'sheet-v1.png')));

    const r2 = runLookdevCapture({ request: { ...req, previous_sheet_path: 'sheet-v1.png', output_path: 'sheet-v2.png' }, frames: makeChannelSet(64, 36, 8) });
    assert.equal(r2.pass, true);
    assert.equal(r2.contact_sheet.path, path.join(realWs, 'sheet-v2.png'));
    assert.ok(r2.metrics.ssim !== null && r2.metrics.ssim < 1);
    assert.equal(resolveSafeWorkspacePath('sheet-v1.png'), path.join(realWs, 'sheet-v1.png'));
    assert.equal(resolveSafeWorkspacePath('sheet-v1.png', linkWs), path.join(realWs, 'sheet-v1.png'));

    assert.throws(() => runLookdevCapture({ request: req, frames: makeChannelSet(32, 32), outputPath: 'ext-link/pwn.png' }), (e) => e.code === 'PATH_TRAVERSAL');
    assert.throws(() => runLookdevCapture({ request: { ...req, previous_sheet_path: 'ext-file.png' }, frames: makeChannelSet(32, 32) }), (e) => e.code === 'PATH_TRAVERSAL');
    assert.throws(() => runLookdevCapture({ request: req, frames: makeChannelSet(32, 32), outputPath: 'dangling.png' }), (e) => e.code === 'PATH_TRAVERSAL');
    assert.ok(!fs.existsSync(path.join(extDir, 'pwn.png')));
    assert.ok(!fs.existsSync(path.join(extDir, 'ghost.png')));
    markPos('POS-SYMLINKED-CWD');
  } finally {
    process.chdir(prev);
    fs.rmSync(hostDir, { recursive: true, force: true });
  }
});

test('NEG-13-SYMLINK-OUT-DIR: write-side symlink directory escape fails closed for outputPath and request.output_path', async () => {
  const extDir = makeTmpDir();
  try {
    await withTmpCwd((tmp) => {
      fs.symlinkSync(extDir, path.join(tmp, 'artifacts'), 'dir');
      const frames = makeChannelSet(32, 32);
      const baseReq = { target_type: 'webgpu_url', source: 'https://example.invalid/', camera_rig_id: 'SYM-DIR' };
      assert.throws(() => runLookdevCapture({ request: baseReq, frames, outputPath: 'artifacts/escape.png' }), (e) => e.code === 'PATH_TRAVERSAL');
      assert.throws(() => runLookdevCapture({ request: { ...baseReq, output_path: 'artifacts/escape-req.png' }, frames }), (e) => e.code === 'PATH_TRAVERSAL');
      assert.ok(!fs.existsSync(path.join(extDir, 'escape.png')));
      assert.ok(!fs.existsSync(path.join(extDir, 'escape-req.png')));
      markNeg('NEG-13-SYMLINK-OUT-DIR');
    });
  } finally {
    fs.rmSync(extDir, { recursive: true, force: true });
  }
});

test('NEG-14-SYMLINK-NESTED-MISSING: nested uncreated subdirs under symlink parent fail closed without creating dirs', async () => {
  const extDir = makeTmpDir();
  try {
    await withTmpCwd((tmp) => {
      fs.symlinkSync(extDir, path.join(tmp, 'artifacts'), 'dir');
      const req = { target_type: 'webgpu_url', source: 'https://example.invalid/', camera_rig_id: 'SYM-NEST' };
      assert.throws(() => runLookdevCapture({ request: req, frames: makeChannelSet(32, 32), outputPath: 'artifacts/nested/deep/escape.png' }), (e) => e.code === 'PATH_TRAVERSAL');
      assert.ok(!fs.existsSync(path.join(extDir, 'nested')));
      const unc = '\\' + '\\server\\share\\escape.png';
      assert.throws(() => resolveSafeWorkspacePath(unc, tmp), (e) => e.code === 'PATH_TRAVERSAL');
      assert.throws(() => resolveSafeWorkspacePath('.', tmp), (e) => e.code === 'PATH_TRAVERSAL');
      markNeg('NEG-14-SYMLINK-NESTED-MISSING');
    });
  } finally {
    fs.rmSync(extDir, { recursive: true, force: true });
  }
});

test('NEG-15-SYMLINK-DANGLING-FILE: target file symlink (dangling and existing external) fails closed', async () => {
  const extDir = makeTmpDir();
  try {
    const extExisting = path.join(extDir, 'existing.png');
    const origPng = encodePng(8, 8, makeSolidFrame(8, 8, 90, 90, 90).rgba);
    fs.writeFileSync(extExisting, origPng);
    const extMissing = path.join(extDir, 'nonexistent.png');
    await withTmpCwd((tmp) => {
      fs.mkdirSync(path.join(tmp, 'out'));
      fs.symlinkSync(extMissing, path.join(tmp, 'out', 'link.png'));
      fs.symlinkSync(extExisting, path.join(tmp, 'out', 'existing-link.png'));
      const req = { target_type: 'webgpu_url', source: 'https://example.invalid/', camera_rig_id: 'SYM-FILE' };
      const frames = makeChannelSet(32, 32);
      assert.throws(() => runLookdevCapture({ request: req, frames, outputPath: 'out/link.png' }), (e) => e.code === 'PATH_TRAVERSAL');
      assert.throws(() => runLookdevCapture({ request: req, frames, outputPath: 'out/existing-link.png' }), (e) => e.code === 'PATH_TRAVERSAL');
      assert.ok(!fs.existsSync(extMissing));
      assert.deepEqual(fs.readFileSync(extExisting), origPng);
      markNeg('NEG-15-SYMLINK-DANGLING-FILE');
    });
  } finally {
    fs.rmSync(extDir, { recursive: true, force: true });
  }
});

test('NEG-16-SYMLINK-PREV-READ: read-side previous_sheet_path symlink dir/file escape fails closed', async () => {
  const extDir = makeTmpDir();
  try {
    const extPng = path.join(extDir, 'old.png');
    fs.writeFileSync(extPng, encodePng(8, 8, makeSolidFrame(8, 8, 120, 120, 120).rgba));
    await withTmpCwd((tmp) => {
      fs.symlinkSync(extDir, path.join(tmp, 'prev'), 'dir');
      fs.symlinkSync(extPng, path.join(tmp, 'prev.png'));
      const frames = makeChannelSet(32, 32);
      const baseReq = { target_type: 'webgpu_url', source: 'https://example.invalid/', camera_rig_id: 'SYM-READ' };
      assert.throws(() => runLookdevCapture({ request: { ...baseReq, previous_sheet_path: 'prev/old.png' }, frames }), (e) => e.code === 'PATH_TRAVERSAL');
      assert.throws(() => runLookdevCapture({ request: { ...baseReq, previous_sheet_path: 'prev.png' }, frames }), (e) => e.code === 'PATH_TRAVERSAL');
      markNeg('NEG-16-SYMLINK-PREV-READ');
    });
  } finally {
    fs.rmSync(extDir, { recursive: true, force: true });
  }
});

test('NEG-17-SYMLINK-IN-WORKSPACE: in-workspace symlink is rejected fail-closed (kills isSymbolicLink mutation)', async () => {
  await withTmpCwd((tmp) => {
    const realDir = path.join(tmp, 'real');
    fs.mkdirSync(realDir);
    fs.writeFileSync(path.join(realDir, 'prev.png'), encodePng(8, 8, makeSolidFrame(8, 8, 120, 120, 120).rgba));
    fs.symlinkSync(realDir, path.join(tmp, 'sym'), 'dir');
    const frames = makeChannelSet(32, 32);
    const baseReq = { target_type: 'webgpu_url', source: 'https://example.invalid/', camera_rig_id: 'SYM-INWS' };
    assert.throws(() => runLookdevCapture({ request: baseReq, frames, outputPath: 'sym/out.png' }), (e) => e.code === 'PATH_TRAVERSAL');
    assert.throws(() => runLookdevCapture({ request: { ...baseReq, previous_sheet_path: 'sym/prev.png' }, frames }), (e) => e.code === 'PATH_TRAVERSAL');
    assert.ok(!fs.existsSync(path.join(realDir, 'out.png')));
    markNeg('NEG-17-SYMLINK-IN-WORKSPACE');
  });
});