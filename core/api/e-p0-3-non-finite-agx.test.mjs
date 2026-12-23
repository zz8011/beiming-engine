// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
// E-P0-3 必红负测与 HDR AgX 视图链对齐测试：
// 1. validateFramePacket / assertFramePacket / packetToMuxBytes / compareFrameMetrics / diff / inspect /
//    webgpu backend / blender-worker 全链路对 NaN / +Inf / -Inf 像素一律 Fail-Closed 抛 VERIFY_PIXEL_NON_FINITE；
// 2. linear-rec709 浮点像素导出统一经 core/media/color/agx.mjs AgX 视图变换链，HDR 高光保留滚降层次不硬截断为 255；
// 3. 正常有限 sRGB / linear-rec709 帧（含黑帧对比）零回归。

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { CoreError } from '../kernel/errors.mjs';
import { assertFinitePixels, validateFramePacket } from '../kernel/spi.mjs';
import { assertFramePacket, createFramePacket, float32ToFloat16, rgba16fFromFloat32 } from '../backends/frame-packet.mjs';
import { createWebGpuRenderBackend } from '../backends/webgpu/backend.mjs';
import { createBlenderBackend } from '../backends/blender.mjs';
import { agxEval } from '../media/color/agx.mjs';
import { packetToMuxBytes } from './mux-codec.mjs';
import { compareFrameMetrics, exposure, normalizePixels } from './media-inspect.mjs';
import { diff, inspect } from './verbs.mjs';

const isNonFiniteError = (err) => err instanceof CoreError && err.code === 'VERIFY_PIXEL_NON_FINITE';
const agxBytes = (rgb) => agxEval(rgb, { look: 'mhc', encodeSrgb: true }).map((v) => Math.round(v * 255));

const stats = { pos_cases: 0, neg_cases: 0 };

function mkHalfPacket(bitsArray, overrides = {}) {
  const pixels = bitsArray instanceof Uint16Array ? bitsArray : Uint16Array.from(bitsArray);
  const pxCount = pixels.length / 4;
  return {
    frame: 0,
    width: pxCount,
    height: 1,
    colorSpace: 'linear-rec709',
    format: 'rgba16f',
    pixels,
    ...overrides,
  };
}

function mkGbrPacket(values, overrides = {}) {
  const pixels = values instanceof Float32Array ? values : Float32Array.from(values);
  const pxCount = pixels.length / 3;
  return {
    frame: 0,
    width: pxCount,
    height: 1,
    colorSpace: 'linear-rec709',
    format: 'gbrpf32le',
    pixels,
    ...overrides,
  };
}

async function writeExecutableStub(dir, baseName, jsSource) {
  const jsPath = path.join(dir, `${baseName}.cjs`);
  await fs.writeFile(jsPath, jsSource, 'utf8');
  if (process.platform === 'win32') {
    const cmd = path.join(dir, `${baseName}.cmd`);
    await fs.writeFile(cmd, `@"${process.execPath}" "${jsPath}" %*\r\n`, 'utf8');
    return cmd;
  }
  const sh = path.join(dir, baseName);
  await fs.writeFile(sh, `#!/bin/sh\nexec "${process.execPath}" "${jsPath}" "$@"\n`, 'utf8');
  await fs.chmod(sh, 0o755);
  return sh;
}

const MOCK_BLENDER_E_P0_3 = `
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const sha256 = (buf) => 'sha256:' + createHash('sha256').update(buf).digest('hex');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const job = JSON.parse(trimmed);
  const reply = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n');
  if (job.op === 'quit') { rl.close(); process.exit(0); }
  if (job.op === 'hello') { reply({ id: job.id, ok: true, result: { version: '5.2.3', backend: 'CPU' } }); return; }
  if (job.op === 'open') { reply({ id: job.id, ok: true, result: { entities: [], fps: job.fps, frames: job.frames } }); return; }
  if (job.op === 'render') {
    const [w, h] = job.plan.size;
    const outDir = path.join(job.workspace, job.dir);
    fs.mkdirSync(outDir, { recursive: true });
    const colorBuf = Buffer.alloc(w * h * 4 * 4);
    const mode = job.f;
    // mode 0: HDR linear [1.5,1.5,1.5,1], [2,4,8,1], [6,6,6,1], [0,0,0,1]
    // mode 1: R=NaN, alpha=1
    // mode 2: G=+Inf, alpha=1
    // mode 3: B=-Inf, alpha=1
    // mode 4: alpha=NaN
    // mode 5: R=NaN with alpha=0 (must still reject!)
    const hdr = [
      [1.5, 1.5, 1.5, 1.0],
      [2.0, 4.0, 8.0, 1.0],
      [6.0, 6.0, 6.0, 1.0],
      [0.0, 0.0, 0.0, 1.0],
    ];
    for (let i = 0; i < w * h; i++) {
      let px = hdr[i % hdr.length];
      if (mode === 1 && i === 0) px = [Number.NaN, 0.5, 0.5, 1.0];
      if (mode === 2 && i === 0) px = [0.5, Number.POSITIVE_INFINITY, 0.5, 1.0];
      if (mode === 3 && i === 0) px = [0.5, 0.5, Number.NEGATIVE_INFINITY, 1.0];
      if (mode === 4 && i === 0) px = [0.5, 0.5, 0.5, Number.NaN];
      if (mode === 5 && i === 0) px = [Number.NaN, 0.0, 0.0, 0.0];
      for (let c = 0; c < 4; c++) colorBuf.writeFloatLE(px[c], i * 16 + c * 4);
    }
    const colorRel = job.dir + '/color.f32';
    fs.writeFileSync(path.join(job.workspace, colorRel), colorBuf);
    reply({
      id: job.id, ok: true,
      result: {
        layers: { color: { file: colorRel, shape: [h, w, 4], components: ['R', 'G', 'B', 'A'], hash: sha256(colorBuf) } },
        f: job.f,
      },
    });
  }
});
`;

test('E-P0-3 NEG-1: validateFramePacket / assertFramePacket / createFramePacket / rgba16fFromFloat32 拒收全部 NaN / ±Inf 坏帧', () => {
  const pktNan = mkHalfPacket(new Uint16Array(16).fill(0x7e00), { width: 2, height: 2 });
  const halfCases = [
    pktNan,
    mkHalfPacket([0x7c00, 0x0000, 0x0000, 0x3c00]), // +Inf R
    mkHalfPacket([0xfc00, 0x0000, 0x0000, 0x3c00]), // -Inf R
    mkHalfPacket([0x0000, 0x7e00, 0x0000, 0x3c00]), // qNaN G
    mkHalfPacket([0x0000, 0x0000, 0x7c01, 0x3c00]), // sNaN B
    mkHalfPacket([0x3c00, 0x3c00, 0x3c00, 0xfc00]), // -Inf A
  ];
  const f32Cases = [
    mkGbrPacket([Number.NaN, 0, 0]),
    mkGbrPacket([0, Number.POSITIVE_INFINITY, 0]),
    mkGbrPacket([0, 0, Number.NEGATIVE_INFINITY]),
  ];

  for (const pkt of [...halfCases, ...f32Cases]) {
    assert.throws(() => validateFramePacket(pkt), isNonFiniteError);
    stats.neg_cases++;
    assert.throws(() => assertFramePacket(pkt), isNonFiniteError);
    stats.neg_cases++;
    assert.throws(() => createFramePacket(pkt), isNonFiniteError);
    stats.neg_cases++;
  }

  for (const bad of [
    new Float32Array([Number.NaN, 0, 0, 1]),
    new Float32Array([0, Number.POSITIVE_INFINITY, 0, 1]),
    new Float32Array([0, 0, Number.NEGATIVE_INFINITY, 1]),
    new Float32Array([70000, 0, 0, 1]), // overflows binary16 to +Inf (0x7c00)
  ]) {
    assert.throws(() => rgba16fFromFloat32(bad), isNonFiniteError);
    stats.neg_cases++;
  }
});

test('E-P0-3 NEG-2: packetToMuxBytes 对 rgba16f / gbrpf32le 的 NaN / ±Inf 全路径 Fail-Closed', () => {
  const badPackets = [
    mkHalfPacket(new Uint16Array(16).fill(0x7e00), { width: 2, height: 2 }),
    mkHalfPacket([0x7c00, 0x3800, 0x3800, 0x3c00]),
    mkHalfPacket([0xfc00, 0x3800, 0x3800, 0x3c00]),
    mkHalfPacket([0x3800, 0x3800, 0x3800, 0x7e00]),
    mkGbrPacket([Number.NaN, 0.5, 0.5]),
    mkGbrPacket([0.5, Number.POSITIVE_INFINITY, 0.5]),
    mkGbrPacket([0.5, 0.5, Number.NEGATIVE_INFINITY]),
  ];
  for (const pkt of badPackets) {
    assert.throws(() => packetToMuxBytes(pkt, 'rgba'), isNonFiniteError);
    stats.neg_cases++;
    assert.throws(() => packetToMuxBytes(pkt, 'gbrpf32le'), isNonFiniteError);
    stats.neg_cases++;
  }
});

test('E-P0-3 NEG-3: compareFrameMetrics / diff / exposure / inspect 绝不把全 NaN 帧与黑帧判 identical: true', async () => {
  const pktNan = mkHalfPacket(new Uint16Array(16).fill(0x7e00), { width: 2, height: 2 });
  const pktZero = mkHalfPacket(new Uint16Array(16).fill(0x0000), { width: 2, height: 2 });
  const pktPosInf = mkHalfPacket([0x7c00, 0, 0, 0x3c00]);
  const pktNegInf = mkHalfPacket([0xfc00, 0, 0, 0x3c00]);
  const pktZero1 = mkHalfPacket([0, 0, 0, 0x3c00]);
  const gbrNan = mkGbrPacket([Number.NaN, 0, 0]);
  const gbrZero = mkGbrPacket([0, 0, 0]);

  for (const [a, b] of [
    [pktNan, pktZero],
    [pktZero, pktNan],
    [pktPosInf, pktZero1],
    [pktNegInf, pktZero1],
    [gbrNan, gbrZero],
    [gbrZero, gbrNan],
  ]) {
    assert.throws(() => compareFrameMetrics(a, b), isNonFiniteError);
    stats.neg_cases++;
  }

  assert.throws(() => diff({ frames: [pktNan] }, { frames: [pktZero] }), isNonFiniteError);
  stats.neg_cases++;
  assert.throws(() => exposure(pktNan), isNonFiniteError);
  stats.neg_cases++;
  await assert.rejects(() => inspect({ frames: [pktNan] }), isNonFiniteError);
  stats.neg_cases++;
  // 即便帧携带缓存 meta.exposure，存在非有限像素仍必须 Fail-Closed 拦截
  const spoofedNan = { ...pktNan, meta: { exposure: { meanLuma: 0, clippedHighRatio: 0, clippedLowRatio: 1, isBlack: true } } };
  await assert.rejects(() => inspect({ frames: [spoofedNan] }), isNonFiniteError);
  stats.neg_cases++;
});

test('E-P0-3 NEG-4: webgpu/backend 全部浮点导出路径对 NaN / ±Inf 抛 VERIFY_PIXEL_NON_FINITE', async (t) => {
  const badFrames = [
    { width: 1, height: 1, colorF32: new Float32Array([Number.NaN, 0, 0, 1]) },
    { width: 1, height: 1, colorF32: new Float32Array([Number.POSITIVE_INFINITY, 0, 0, 1]) },
    { width: 1, height: 1, colorF32: new Float32Array([0, 0, 0, Number.NEGATIVE_INFINITY]) },
    { width: 1, height: 1, colorSpace: 'linear-rec709', format: 'rgba16f', pixels: new Uint16Array([0x7e00, 0, 0, 0x3c00]) },
    { width: 1, height: 1, colorSpace: 'linear-rec709', format: 'rgba16f', pixels: new Uint16Array([0x7c00, 0, 0, 0x3c00]) },
    { width: 1, height: 1, colorSpace: 'linear-rec709', format: 'rgba16f', pixels: new Uint16Array([0, 0, 0, 0xfc00]) },
    { width: 1, height: 1, colorSpace: 'linear-rec709', format: 'gbrpf32le', pixels: new Float32Array([Number.NaN, 0, 0]) },
    { width: 1, height: 1, colorSpace: 'linear-rec709', format: 'gbrpf32le', pixels: new Float32Array([0, Number.POSITIVE_INFINITY, 0]) },
  ];
  const backend = createWebGpuRenderBackend({
    openOffscreenHost: async () => ({
      load: async () => ({}),
      renderFrame: async (_work, frame) => badFrames[frame],
      dispose: async () => {},
    }),
  });
  const session = await backend.open({ output: { size: [1, 1], fps: 24 }, module: 'm.mjs' });
  t.after(() => session.close());

  for (let i = 0; i < badFrames.length; i++) {
    for (const format of ['rgba8', 'rgba16f']) {
      await assert.rejects(() => session.renderFrame(i, { format }), isNonFiniteError);
      stats.neg_cases++;
    }
  }
});

test('E-P0-3 NEG-5 + POS-3: blender-worker 端到端对 NaN / ±Inf Fail-Closed，且 HDR 线性导出走 AgX 视图链', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'beiming-ep03-blender-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const mockBlender = await writeExecutableStub(dir, 'mock-blender', MOCK_BLENDER_E_P0_3);
  const mockWorkerPy = path.join(dir, 'mock-worker.py');
  await fs.writeFile(mockWorkerPy, '# mock\n', 'utf8');
  const entryPy = path.join(dir, 'shot.py');
  await fs.writeFile(entryPy, '# shot\n', 'utf8');

  const backend = createBlenderBackend({
    env: { BEIMING_BLENDER: mockBlender },
    pythonWorkerPath: mockWorkerPy,
    timeoutMs: 15_000,
  });
  const session = await backend.open({ entry: entryPy, output: { size: [4, 1], fps: '24/1' }, frames: 6 });
  t.after(() => session.close());

  // 正向 HDR AgX 滚降：mode 0 含 [1.5,1.5,1.5], [2,4,8], [6,6,6], [0,0,0]
  const hdrFrame = await session.renderFrame(0);
  const p0 = [...hdrFrame.pixels.slice(0, 4)];
  const p1 = [...hdrFrame.pixels.slice(4, 8)];
  const p2 = [...hdrFrame.pixels.slice(8, 12)];
  const p3 = [...hdrFrame.pixels.slice(12, 16)];
  assert.deepEqual(p0, [...agxBytes([1.5, 1.5, 1.5]), 255]);
  assert.deepEqual(p1, [...agxBytes([2.0, 4.0, 8.0]), 255]);
  assert.deepEqual(p2, [...agxBytes([6.0, 6.0, 6.0]), 255]);
  assert.deepEqual(p3, [0, 0, 0, 255]);
  assert.ok(p0[0] < p2[0] && p2[0] < 255, `HDR 1.5 vs 6.0 须单调递增且不硬截断为 255: ${p0[0]} vs ${p2[0]}`);
  assert.ok(p1[0] < p1[1] && p1[1] < p1[2] && p1[2] < 255, `HDR [2,4,8] 须保留 AgX 层次: ${p1}`);
  stats.pos_cases += 4;

  // 负向：mode 1..5 含 R=NaN, G=+Inf, B=-Inf, A=NaN, alpha=0+R=NaN 全报 VERIFY_PIXEL_NON_FINITE
  for (const mode of [1, 2, 3, 4, 5]) {
    await assert.rejects(() => session.renderFrame(mode), isNonFiniteError);
    stats.neg_cases++;
  }
});

test('E-P0-3 POS-1: packetToMuxBytes 与 webgpu/backend 线性 HDR 导出走 AgX 视图链且保持单调滚降', async (t) => {
  const hdrLevels = [1.5, 2.0, 4.0, 6.0, 8.0];
  const halfPixels = new Uint16Array(hdrLevels.length * 4);
  const gbrPixels = new Float32Array(hdrLevels.length * 3);
  for (let i = 0; i < hdrLevels.length; i++) {
    const v = hdrLevels[i];
    const h = float32ToFloat16(v);
    halfPixels[i * 4] = h;
    halfPixels[i * 4 + 1] = h;
    halfPixels[i * 4 + 2] = h;
    halfPixels[i * 4 + 3] = 0x3c00;
    gbrPixels[i] = v;
    gbrPixels[hdrLevels.length + i] = v;
    gbrPixels[hdrLevels.length * 2 + i] = v;
  }

  for (const pkt of [
    mkHalfPacket(halfPixels, { width: hdrLevels.length, height: 1 }),
    mkGbrPacket(gbrPixels, { width: hdrLevels.length, height: 1 }),
  ]) {
    const rgbaBytes = packetToMuxBytes(pkt, 'rgba');
    const mapped = hdrLevels.map((_, i) => rgbaBytes[i * 4]);
    const expected = hdrLevels.map((v) => agxBytes([v, v, v])[0]);
    assert.deepEqual(mapped, expected);
    for (let i = 1; i < mapped.length; i++) {
      assert.ok(mapped[i] > mapped[i - 1], `HDR 级别 ${hdrLevels[i - 1]} -> ${hdrLevels[i]} 须严格单调递增: ${mapped}`);
    }
    assert.ok(mapped.at(-1) < 255, `HDR 8.0 不应被硬截断成 255: ${mapped}`);
    stats.pos_cases++;

    const planarBuf = packetToMuxBytes(pkt, 'gbrpf32le');
    const planar = new Float32Array(planarBuf.buffer, planarBuf.byteOffset, planarBuf.byteLength / 4);
    for (let i = 1; i < hdrLevels.length; i++) {
      assert.ok(planar[i] > planar[i - 1] && planar[i] < 1.0);
    }
    stats.pos_cases++;
  }

  // [2.0, 4.0, 8.0] RGB 三通道经 AgX 导出保留可区分层次
  const rgbHalf = mkHalfPacket([float32ToFloat16(2.0), float32ToFloat16(4.0), float32ToFloat16(8.0), 0x3c00]);
  const rgbOut = [...packetToMuxBytes(rgbHalf, 'rgba').subarray(0, 3)];
  assert.deepEqual(rgbOut, agxBytes([2.0, 4.0, 8.0]));
  assert.ok(rgbOut[0] < rgbOut[1] && rgbOut[1] < rgbOut[2] && rgbOut[2] < 255);
  stats.pos_cases++;

  // webgpu/backend colorF32 / rgba16f / gbrpf32le 线性转 rgba8 同口径走 AgX
  const gpuBackend = createWebGpuRenderBackend({
    openOffscreenHost: async () => ({
      load: async () => ({}),
      renderFrame: async (_work, frame) => {
        if (frame === 0) return { width: 1, height: 1, colorF32: new Float32Array([2.0, 4.0, 8.0, 1.0]) };
        if (frame === 1) return { width: 1, height: 1, colorSpace: 'linear-rec709', format: 'rgba16f', pixels: new Uint16Array([float32ToFloat16(2.0), float32ToFloat16(4.0), float32ToFloat16(8.0), 0x3c00]) };
        return { width: 1, height: 1, colorSpace: 'linear-rec709', format: 'gbrpf32le', pixels: new Float32Array([4.0, 8.0, 2.0]) };
      },
      dispose: async () => {},
    }),
  });
  const session = await gpuBackend.open({ output: { size: [1, 1], fps: 24 }, module: 'm.mjs' });
  t.after(() => session.close());
  for (const frame of [0, 1, 2]) {
    const pkt = await session.renderFrame(frame, { format: 'rgba8' });
    assert.deepEqual([...pkt.pixels], [...agxBytes([2.0, 4.0, 8.0]), 255]);
    stats.pos_cases++;
  }
  // 负向：非法 colorRef 必须被 validateFramePacket / assertFramePacket / packetToMuxBytes 拒收
  const badRefPkt = mkHalfPacket([0x3c00, 0x3c00, 0x3c00, 0x3c00], { colorRef: 'invalid-ref' });
  assert.throws(() => validateFramePacket(badRefPkt), (err) => err instanceof CoreError);
  assert.throws(() => assertFramePacket(badRefPkt), (err) => err.code === 'contract.bad-frame-packet');
  assert.throws(() => packetToMuxBytes(badRefPkt, 'rgba'), (err) => err instanceof CoreError);
  stats.neg_cases += 3;

  // 负向：display-referred rgba16f 含 NaN/±Inf 依然必须 100% Fail-Closed 抛 VERIFY_PIXEL_NON_FINITE
  const badDisplayNan = mkHalfPacket([0x7e00, 0x3c00, 0x3c00, 0x3c00], { colorRef: 'display' });
  assert.throws(() => validateFramePacket(badDisplayNan), isNonFiniteError);
  assert.throws(() => assertFramePacket(badDisplayNan), isNonFiniteError);
  assert.throws(() => packetToMuxBytes(badDisplayNan, 'rgba'), isNonFiniteError);
  assert.throws(() => packetToMuxBytes(badDisplayNan, 'gbrpf32le'), isNonFiniteError);
  stats.neg_cases += 4;
});

test('E-P0-3 CODEX-R1: display-encoded sRGB 经 WebGPU rgba16f → packetToMuxBytes 绝不二次 AgX，与 rgba8 色彩一致（±1 LSB）', async (t) => {
  const samples = [
    [255, 255, 255, 255],
    [128, 128, 128, 255],
    [188, 0, 255, 255],
    [0, 0, 0, 255],
  ];
  // 覆盖两种离屏宿主返回形态：裸 Uint8Array 与结构化 { format: 'rgba8', colorSpace: 'srgb', pixels }
  const rawModes = [
    (px) => new Uint8Array(px),
    (px) => ({ width: 1, height: 1, colorSpace: 'srgb', format: 'rgba8', pixels: new Uint8Array(px) }),
  ];

  for (const wrapRaw of rawModes) {
    const backend = createWebGpuRenderBackend({
      openOffscreenHost: async () => ({
        load: async () => ({}),
        renderFrame: async (_work, frame) => wrapRaw(samples[frame]),
        dispose: async () => {},
      }),
    });
    const session = await backend.open({ output: { size: [1, 1], fps: 24 }, module: 'm.mjs' });
    t.after(() => session.close());

    for (let i = 0; i < samples.length; i++) {
      const pkt8 = await session.renderFrame(i, { format: 'rgba8' });
      const pkt16 = await session.renderFrame(i, { format: 'rgba16f' });
      assert.equal(pkt16.colorSpace, 'linear-rec709');
      assert.equal(pkt16.colorRef, 'display');
      assert.equal(validateFramePacket(pkt16), pkt16);
      assert.equal(assertFramePacket(pkt16), pkt16);

      const bytes8 = [...packetToMuxBytes(pkt8, 'rgba')];
      const bytes16 = [...packetToMuxBytes(pkt16, 'rgba')];
      for (let c = 0; c < 4; c++) {
        assert.ok(
          Math.abs(bytes16[c] - bytes8[c]) <= 1,
          `样本 ${JSON.stringify(samples[i])} 通道 ${c} 发生二次 tone-mapping 偏色：rgba8=${bytes8[c]} vs rgba16f=${bytes16[c]}`,
        );
      }
      if (i === 0) assert.deepEqual(bytes16, [255, 255, 255, 255], '纯白 255 绝不可被二次 AgX 压灰为 194');
      if (i === 1) assert.ok(Math.abs(bytes16[0] - 128) <= 1, `中灰 128 不可压成 122，实际 ${bytes16[0]}`);

      const planar8Buf = packetToMuxBytes(pkt8, 'gbrpf32le');
      const planar16Buf = packetToMuxBytes(pkt16, 'gbrpf32le');
      const planar8 = new Float32Array(planar8Buf.buffer, planar8Buf.byteOffset, planar8Buf.byteLength / 4);
      const planar16 = new Float32Array(planar16Buf.buffer, planar16Buf.byteOffset, planar16Buf.byteLength / 4);
      for (let c = 0; c < 3; c++) {
        assert.ok(Math.abs(planar16[c] - planar8[c]) <= 1 / 255 + 1e-4, `gbrpf32le 通道 ${c} 偏差过大：${planar8[c]} vs ${planar16[c]}`);
      }
      stats.pos_cases++;
    }
  }
});

test('E-P0-3 R2-P1-1: 错位 TypedArray/Buffer 视图与截断短缓冲全链路 Fail-Closed（绝不静默放行 NaN/±Inf 或归零）', async () => {
  const isCoreError = (err) => err instanceof CoreError;

  // 1) assertFinitePixels 错位视图与 Buffer 绕过必须全部抛 CoreError Fail-Closed
  const f32Nan = new Float32Array([Number.NaN, 0, 0, 1]);
  assert.throws(() => assertFinitePixels('rgba16f', f32Nan), isCoreError);
  stats.neg_cases++;

  for (const hBits of [0x7e00, 0x7c00, 0xfc00]) {
    const rawHalfBuf = Buffer.from(new Uint16Array([hBits, 0, 0, 0x3c00]).buffer);
    assert.throws(() => assertFinitePixels('rgba16f', rawHalfBuf), isCoreError);
    stats.neg_cases++;
    assert.throws(() => assertFinitePixels('rgba16f', new Uint8Array(rawHalfBuf)), isCoreError);
    stats.neg_cases++;
  }
  for (const badF32 of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    const rawF32Buf = Buffer.from(new Float32Array([badF32, 0, 0, 1]).buffer);
    assert.throws(() => assertFinitePixels('gbrpf32le', rawF32Buf), isCoreError);
    stats.neg_cases++;
    assert.throws(() => assertFinitePixels('rgba32f', rawF32Buf), isCoreError);
    stats.neg_cases++;
  }
  // Uint16Array 传 gbrpf32le / rgba32f / rgba8、同字节宽错位视图（Int16Array / Uint32Array / Int8Array）、DataView、null、非 TypedArray、未知格式全拒收
  assert.throws(() => assertFinitePixels('gbrpf32le', new Uint16Array(3)), isCoreError);
  assert.throws(() => assertFinitePixels('rgba32f', new Uint16Array(4)), isCoreError);
  assert.throws(() => assertFinitePixels('rgba8', new Uint16Array(4)), isCoreError);
  assert.throws(() => assertFinitePixels('rgba16f', new Int16Array([0x0000, 0, 0, 0x3c00])), isCoreError);
  assert.throws(() => assertFinitePixels('gbrpf32le', new Uint32Array([0x7fc00000, 0, 0])), isCoreError);
  assert.throws(() => assertFinitePixels('rgba32f', new Int32Array([0x7fc00000, 0, 0, 0x3f800000])), isCoreError);
  assert.throws(() => assertFinitePixels('rgba8', new Int8Array(4)), isCoreError);
  assert.throws(() => assertFinitePixels('rgba16f', new DataView(new ArrayBuffer(8))), isCoreError);
  assert.throws(() => assertFinitePixels('rgba16f', null), isCoreError);
  assert.throws(() => assertFinitePixels('rgba16f', [0, 0, 0, 0x3c00]), isCoreError);
  assert.throws(() => assertFinitePixels('unknown_fmt', new Uint8Array(4)), isCoreError);
  stats.neg_cases += 11;

  // detached ArrayBuffer 必须 Fail-Closed
  const detAb = new ArrayBuffer(8);
  const detView = new Uint16Array(detAb);
  structuredClone(detAb, { transfer: [detAb] });
  assert.throws(() => assertFinitePixels('rgba16f', detView, '/pixels', { width: 1, height: 1 }), isCoreError);
  stats.neg_cases++;

  // 最小长度强校：2x2 需要 16 个 rgba16f / 12 个 gbrpf32le / 16 个 rgba8 / 16 个 rgba32f
  assert.throws(() => assertFinitePixels('rgba16f', new Uint16Array(4), '/pixels', { width: 2, height: 2 }), isCoreError);
  assert.throws(() => assertFinitePixels('gbrpf32le', new Float32Array(3), '/pixels', { width: 2, height: 2 }), isCoreError);
  assert.throws(() => assertFinitePixels('rgba32f', new Float32Array(4), '/pixels', { width: 2, height: 2 }), isCoreError);
  assert.throws(() => assertFinitePixels('rgba8', new Uint8Array(4), '/pixels', { width: 2, height: 2 }), isCoreError);
  stats.neg_cases += 4;

  // 2) media-inspect（normalizePixels / exposure / compareFrameMetrics / inspect）错位视图与截断短缓冲全拒收
  const wrongViewFrames = [
    { frame: 0, width: 1, height: 1, colorSpace: 'linear-rec709', format: 'rgba16f', pixels: f32Nan },
    { frame: 0, width: 1, height: 1, colorSpace: 'linear-rec709', format: 'rgba16f', pixels: Buffer.from(new Uint16Array([0x7e00, 0, 0, 0x3c00]).buffer) },
    { frame: 0, width: 1, height: 1, colorSpace: 'linear-rec709', format: 'gbrpf32le', pixels: Buffer.from(new Float32Array([Number.NaN, 0, 0]).buffer) },
    { frame: 0, width: 1, height: 1, colorSpace: 'linear-rec709', format: 'gbrpf32le', pixels: new Uint16Array(3) },
  ];
  const validHalf1 = mkHalfPacket([0, 0, 0, 0x3c00]);
  for (const badFrame of wrongViewFrames) {
    assert.throws(() => normalizePixels(badFrame), isCoreError);
    assert.throws(() => exposure(badFrame), isCoreError);
    assert.throws(() => compareFrameMetrics(badFrame, validHalf1), isCoreError);
    await assert.rejects(() => inspect({ frames: [badFrame] }), isCoreError);
    stats.neg_cases += 4;
  }

  // 3) 截断短缓冲（< width * height * channels）全链路 Fail-Closed
  const truncatedFrames = [
    { frame: 0, width: 2, height: 2, colorSpace: 'linear-rec709', format: 'rgba16f', pixels: new Uint16Array(4) },
    { frame: 0, width: 2, height: 2, colorSpace: 'linear-rec709', format: 'rgba16f', pixels: new Uint16Array([0x7e00, 0, 0, 0x3c00]) },
    { frame: 0, width: 2, height: 2, colorSpace: 'linear-rec709', format: 'gbrpf32le', pixels: new Float32Array(3) },
    { frame: 0, width: 2, height: 2, colorSpace: 'srgb', format: 'rgba8', pixels: new Uint8Array(4) },
  ];
  const validHalf2x2 = mkHalfPacket(new Uint16Array(16), { width: 2, height: 2 });
  for (const shortPkt of truncatedFrames) {
    assert.throws(() => validateFramePacket(shortPkt), isCoreError);
    assert.throws(() => assertFramePacket(shortPkt), (err) => err.code === 'contract.bad-frame-packet' || err instanceof CoreError);
    assert.throws(() => exposure(shortPkt), isCoreError);
    assert.throws(() => compareFrameMetrics(shortPkt, validHalf2x2), isCoreError);
    await assert.rejects(() => inspect({ frames: [shortPkt] }), isCoreError);
    assert.throws(() => packetToMuxBytes(shortPkt, 'rgba'), isCoreError);
    assert.throws(() => packetToMuxBytes(shortPkt, 'gbrpf32le'), isCoreError);
    stats.neg_cases += 7;
  }

  // 4) packetToMuxBytes 错位视图（Buffer / Float32Array 传 rgba16f、Buffer / Uint16Array 传 gbrpf32le）必须抛 CoreError
  for (const badFrame of wrongViewFrames) {
    assert.throws(() => packetToMuxBytes(badFrame, 'rgba'), isCoreError);
    assert.throws(() => packetToMuxBytes(badFrame, 'gbrpf32le'), isCoreError);
    stats.neg_cases += 2;
  }

  // 5) 正常合法的 rgba8 / rgba16f / gbrpf32le / rgba32f 正测零回归
  assert.ok(assertFinitePixels('rgba8', new Uint8Array(16), '/pixels', { width: 2, height: 2 }));
  assert.ok(assertFinitePixels('rgba8', new Uint8ClampedArray(16), '/pixels', { width: 2, height: 2 }));
  assert.ok(assertFinitePixels('rgba16f', new Uint16Array(16).fill(0x3c00), '/pixels', { width: 2, height: 2 }));
  assert.ok(assertFinitePixels('gbrpf32le', new Float32Array(12).fill(0.5), '/pixels', { width: 2, height: 2 }));
  assert.ok(assertFinitePixels('rgba32f', new Float32Array(16).fill(1.25), '/pixels', { width: 2, height: 2 }));
  stats.pos_cases += 5;
});

test('E-P0-3 C3-P1-1: normalizePixels 对普通 JS Array 严格校验类型/范围/有限性与稀疏空洞（杜绝 TypedArray.from 静默归零）', async () => {
  const isInvalidValue = (err) => err instanceof CoreError && err.code === 'INVALID_VALUE';
  const sparse4 = new Array(4);
  sparse4[3] = 0x3c00;
  const sparse3 = new Array(3);
  sparse3[2] = 1.0;

  // 1) rgba16f Array: NaN / ±Inf -> VERIFY_PIXEL_NON_FINITE；非法字符串/null/越界/小数/稀疏空洞 -> INVALID_VALUE
  assert.throws(() => normalizePixels({ width: 1, height: 1, format: 'rgba16f', pixels: [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 0x3c00] }), isNonFiniteError);
  assert.throws(() => normalizePixels({ width: 1, height: 1, format: 'rgba16f', pixels: [0x7e00, 0, 0, 0x3c00] }), isNonFiniteError);
  stats.neg_cases += 2;
  for (const badArr of [
    ['NaN', 'Infinity', null, 0x3c00],
    [65536, 0, 0, 0],
    [-1, 0, 0, 0],
    [1.5, 0, 0, 0],
    [undefined, 0, 0, 0],
    sparse4,
  ]) {
    assert.throws(() => normalizePixels({ width: 1, height: 1, format: 'rgba16f', pixels: badArr }), isInvalidValue);
    stats.neg_cases++;
  }

  // 2) rgba8 Array: NaN/±Inf -> VERIFY_PIXEL_NON_FINITE；null/越界/小数/稀疏空洞 -> INVALID_VALUE
  assert.throws(() => normalizePixels({ width: 1, height: 1, format: 'rgba8', pixels: [Number.NaN, 0, 0, 255] }), isNonFiniteError);
  assert.throws(() => normalizePixels({ width: 1, height: 1, format: 'rgba8', pixels: [Number.POSITIVE_INFINITY, 0, 0, 255] }), isNonFiniteError);
  stats.neg_cases += 2;
  for (const badArr of [
    [null, 0, 0, 255],
    [256, 0, 0, 255],
    [-1, 0, 0, 255],
    [12.5, 0, 0, 255],
    sparse4,
  ]) {
    assert.throws(() => normalizePixels({ width: 1, height: 1, format: 'rgba8', pixels: badArr }), isInvalidValue);
    stats.neg_cases++;
  }

  // 3) gbrpf32le / rgba32f Array: null/字符串/稀疏空洞 -> INVALID_VALUE；NaN/±Inf -> VERIFY_PIXEL_NON_FINITE（绝不静默归零返 psnr: Infinity）
  const gbrZero = mkGbrPacket([0, 0, 0]);
  for (const [format, badNull, badStr, badNan, badSparse] of [
    ['gbrpf32le', [null, null, null], ['NaN', 0, 0], [Number.NaN, 0, 0], sparse3],
    ['rgba32f', [null, null, null, null], ['NaN', 0, 0, 1], [Number.NaN, 0, 0, 1], sparse4],
  ]) {
    assert.throws(() => normalizePixels({ width: 1, height: 1, format, pixels: badNull }), isInvalidValue);
    assert.throws(() => normalizePixels({ width: 1, height: 1, format, pixels: badStr }), isInvalidValue);
    assert.throws(() => normalizePixels({ width: 1, height: 1, format, pixels: badSparse }), isInvalidValue);
    assert.throws(() => normalizePixels({ width: 1, height: 1, format, pixels: badNan }), isNonFiniteError);
    stats.neg_cases += 4;
  }
  const fakeNullFrame = { frame: 0, width: 1, height: 1, colorSpace: 'linear-rec709', format: 'gbrpf32le', pixels: [null, null, null] };
  assert.throws(() => compareFrameMetrics(fakeNullFrame, gbrZero), isInvalidValue);
  await assert.rejects(() => inspect({ frames: [fakeNullFrame] }), isInvalidValue);
  stats.neg_cases += 2;

  // 正测：合法普通数组仍正常解码
  assert.deepEqual([...normalizePixels({ width: 1, height: 1, format: 'rgba16f', pixels: [0x3c00, 0x3800, 0, 0x3c00] })], [0x3c00, 0x3800, 0, 0x3c00]);
  assert.deepEqual([...normalizePixels({ width: 1, height: 1, format: 'rgba8', pixels: [0, 128, 255, 255] })], [0, 128, 255, 255]);
  assert.deepEqual([...normalizePixels({ width: 1, height: 1, format: 'gbrpf32le', pixels: [0.25, 0.5, 0.75] })], [0.25, 0.5, 0.75]);
  stats.pos_cases += 3;
});

test('E-P0-3 C3-P1-2: 省略 width/height 或传入 { width: undefined, height: undefined } 全链路 Fail-Closed 抛 CoreError', async () => {
  const isInvalidValue = (err) => err instanceof CoreError && err.code === 'INVALID_VALUE';

  // 1) assertFinitePixels 显式带 width/height 键但值为 undefined 必须抛 CoreError('INVALID_VALUE')；不传 opts 仍正常通过
  assert.throws(() => assertFinitePixels('rgba8', new Uint8Array(4), { width: undefined, height: undefined }), isInvalidValue);
  assert.throws(() => assertFinitePixels('rgba8', new Uint8Array(4), '/pixels', { width: undefined, height: undefined }), isInvalidValue);
  assert.throws(() => assertFinitePixels('rgba16f', new Uint16Array(4), { width: undefined }), isInvalidValue);
  assert.throws(() => assertFinitePixels('gbrpf32le', new Float32Array(3), { height: undefined }), isInvalidValue);
  stats.neg_cases += 4;
  assert.ok(assertFinitePixels('rgba8', new Uint8Array(4)));
  assert.ok(assertFinitePixels('rgba8', new Uint8Array(4), '/pixels', undefined));
  stats.pos_cases += 2;

  // 2) 省略 width/height 的帧对象传给 packetToMuxBytes / exposure / compareFrameMetrics / inspect 全部 Fail-Closed 抛 CoreError
  const noDimFrames = [
    { frame: 0, colorSpace: 'srgb', format: 'rgba8', pixels: new Uint8Array(4) },
    { frame: 0, colorSpace: 'linear-rec709', format: 'rgba16f', pixels: new Uint16Array(4) },
    { frame: 0, colorSpace: 'linear-rec709', format: 'gbrpf32le', pixels: new Float32Array(3) },
  ];
  const validHalf = mkHalfPacket([0, 0, 0, 0x3c00]);
  for (const frame of noDimFrames) {
    assert.throws(() => packetToMuxBytes(frame, 'rgba'), isInvalidValue);
    assert.throws(() => packetToMuxBytes(frame, 'gbrpf32le'), isInvalidValue);
    assert.throws(() => exposure(frame), isInvalidValue);
    assert.throws(() => compareFrameMetrics(frame, validHalf), isInvalidValue);
    await assert.rejects(() => inspect({ frames: [frame] }), isInvalidValue);
    stats.neg_cases += 5;
  }
});

test('E-P0-3 POS-2: 正常有限边界值与黑帧对比零回归，输出真实样本分母', () => {
  // 最大有限 binary16 (65504 = 0x7bff)、最小负有限 (-65504 = 0xfbff)、次正规 (0x0001)、±0 (0x0000 / 0x8000) 均须通过
  const finiteHalf = mkHalfPacket([0x7bff, 0xfbff, 0x0001, 0x8000]);
  assert.equal(validateFramePacket(finiteHalf), finiteHalf);
  assert.equal(assertFramePacket(finiteHalf), finiteHalf);
  stats.pos_cases += 2;

  // 黑帧 vs 黑帧仍返回 identical: true, ssim: 1, psnr: Infinity
  const blackHalfA = mkHalfPacket(new Uint16Array(16).fill(0x0000), { width: 2, height: 2 });
  const blackHalfB = mkHalfPacket(new Uint16Array(16).fill(0x0000), { width: 2, height: 2 });
  assert.deepEqual(compareFrameMetrics(blackHalfA, blackHalfB), { psnr: Infinity, ssim: 1, identical: true });
  const blackDiff = diff({ frames: [blackHalfA] }, { frames: [blackHalfB] });
  assert.deepEqual(blackDiff.frames[0], { frame: 0, psnr: Infinity, ssim: 1, identical: true });
  stats.pos_cases += 2;

  const blackSrgb = { frame: 0, width: 2, height: 2, colorSpace: 'srgb', format: 'rgba8', pixels: new Uint8Array(16) };
  assert.deepEqual(compareFrameMetrics(blackSrgb, blackSrgb), { psnr: Infinity, ssim: 1, identical: true });
  stats.pos_cases++;

  assert.ok(stats.pos_cases > 0 && stats.neg_cases > 0);
  console.log(`E-P0-3_SAMPLE_DENOMINATOR pos_cases=${stats.pos_cases} neg_cases=${stats.neg_cases}`);
});
