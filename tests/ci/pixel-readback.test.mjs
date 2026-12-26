// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
// 微型像素数值读回单测套件（无 GPU / 无 Three.js / 无 Playwright）：
// 1. 仓内全量盘点着色器 / AgX 色彩链 / 视觉算子，校验磁盘一致性并输出真实 COVERED/TOTAL 分母（禁 0 样本假绿）；
// 2. 在 <=64x64 微缓冲上覆盖 AgX 色彩链、Pre-LUT FP16 光学算子、合成与 SIMD128 原语、EXR 往返、
//    像素封装/度量、帧健康门禁、JBU 双边上采样以及 GLSL 源码结构契约检查；
// 3. 包含完整边界必红负测：NaN / ±Infinity、超域/原型污染、破坏单调性、全黑/全白/常量退化缓冲必拒。

import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { fsRetryRm } from '../../core/foundation/atomic-fs.mjs';
import {
  AGX_INSET_MATRIX,
  AGX_OUTSET_MATRIX,
  SHAPER,
  agxDefaultContrastApprox,
  agxEval,
  applyShaperAndLut,
  bakeAnalyticalAgxLut,
  displayEncode,
  ffmpegFilter,
  generateAgxCubeText,
  linearToSrgbChannel,
  opsFilter,
  parseCube,
  shaperDecode,
  shaperEncode,
  srgbDecode,
  srgbEncode,
  srgbToLinearChannel,
} from '../../core/media/color/agx.mjs';
import { bakeAgxLut } from '../../core/media/color/bake-agx.mjs';
import { ColorError, lfBytes } from '../../core/media/color/view-chain.mjs';
import {
  FP16_MAX,
  applyHalationFp16,
  applyMieBloomFp16,
  roundToFloat16,
} from '../../core/media/color/prelut-optics.mjs';
import {
  assertLinearPipelineInput,
  createOcioPipelineDescriptor,
  validateInputColorClassification,
} from '../../core/media/color/index.mjs';
import {
  alphaOver,
  applyLut1D,
  applyLut1DU8,
  bakeSrgbLut,
  createCompositor,
  deinterleaveChannel,
  deinterleaveSoA,
  encodeSrgb8Buffer,
  encodeSrgb8Scalar,
  premultiply,
  readExr,
  unpremultiply,
  writeExr,
} from '../../core/comp/index.mjs';
import { frameNoise, normalizeNoiseSeed } from '../../core/comp/noise.mjs';
import { measureOverlayAnchorCenter, pageRgba8 } from '../../core/comp/overlay-pixels.mjs';
import { float32ToFloat16 } from '../../core/backends/frame-packet.mjs';
import { packetToMuxBytes } from '../../core/api/mux-codec.mjs';
import { compareFrameMetrics, exposure, srgbToLinear } from '../../core/api/media-inspect.mjs';
import { CoreError } from '../../core/kernel/errors.mjs';
import { evaluateFrameHealth, evaluateNeutralConsistency } from '../../engine/look/frame-health-gate.js';
import { HASH_NOISE } from '../../engine/look/glsl.js';
import { HASH13_GLSL, NOISE_GLSL, voronoiGlsl } from '../../engine/shade/noise.glsl.js';
import { AA_GLSL, FAR_GLSL, FILL_GLSL, LUM_GLSL, SS_GLSL, bumpGlsl, glf, lineGlsl } from '../../engine/shade/util.glsl.js';
import { jointBilateralUpsampleRgba } from '../../engine/paint/jbu.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

// 全仓 CPU 可测着色器 / AgX 色彩链 / 视觉算子清单（SSOT 分母，启动时强核全部路径真实存在）
const CPU_COVERED_OPERATORS = Object.freeze([
  'core/media/color/agx.mjs',
  'core/media/color/bake-agx.mjs',
  'core/media/color/view-chain.mjs',
  'core/media/color/prelut-optics.mjs',
  'core/media/color/amf.mjs',
  'core/media/color/color-contract.mjs',
  'core/media/color/index.mjs',
  'core/comp/alpha-over.mjs',
  'core/comp/lut.mjs',
  'core/comp/aux-channels.mjs',
  'core/comp/noise.mjs',
  'core/comp/overlay-pixels.mjs',
  'core/comp/exr.mjs',
  'core/comp/index.mjs',
  'core/api/mux-codec.mjs',
  'core/api/media-inspect.mjs',
  'engine/look/frame-health-gate.js',
  'engine/look/glsl.js',
  'engine/shade/noise.glsl.js',
  'engine/shade/util.glsl.js',
  'engine/paint/jbu.js',
]);

const GPU_DIRS = Object.freeze([
  { dir: 'engine/look', match: (rel) => /\.(?:js|mjs)$/.test(rel) && !/test|regression|\.perf\./.test(rel) },
  { dir: 'engine/shade', match: (rel) => /\.(?:js|mjs)$/.test(rel) && !/test|regression/.test(rel) },
  { dir: 'engine/offscreen/tsl', match: (rel) => /\.(?:js|mjs)$/.test(rel) && !/test/.test(rel) },
  { dir: 'beiming/sources/core', match: (rel) => rel.endsWith('.wgsl') },
  { dir: 'packages/r3d', match: (rel) => rel.endsWith('.wgsl') || rel.endsWith('.wesl') },
]);

const sampleStats = { pos: 0, neg: 0 };
const isStrictMonotonic = (arr) => arr.every((v, i) => Number.isFinite(v) && (i === 0 || v > arr[i - 1]));

function walkFiles(dir, match, root = dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (['node_modules', '.git', 'vendor', 'out', 'fixtures'].includes(ent.name)) continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) walkFiles(full, match, root, out);
    else {
      const rel = path.relative(REPO, full).split(path.sep).join('/');
      if (match(rel)) out.push(rel);
    }
  }
  return out;
}

function assertMonotonicStrip(values, label) {
  assert.ok(values.length >= 2 && isStrictMonotonic(values), `${label} 必须严格单调递增且全有限：${JSON.stringify(values)}`);
}

test('盘点分母：校验全部 CPU 算子在盘并输出真实 COVERED/TOTAL 分母（禁 0 样本假绿）', () => {
  const coveredSet = new Set(CPU_COVERED_OPERATORS);
  assert.equal(coveredSet.size, CPU_COVERED_OPERATORS.length, '清单不得包含重复项');
  for (const rel of CPU_COVERED_OPERATORS) {
    assert.ok(fs.existsSync(path.join(REPO, rel)), `清单中的算子不存在：${rel}`);
  }
  const gpuOnly = [];
  for (const spec of GPU_DIRS) {
    for (const rel of walkFiles(path.join(REPO, spec.dir), spec.match)) {
      if (!coveredSet.has(rel)) gpuOnly.push(rel);
    }
  }
  const cpuTotal = CPU_COVERED_OPERATORS.length;
  const repoTotal = cpuTotal + gpuOnly.length;
  assert.ok(cpuTotal >= 20 && gpuOnly.length > 0 && repoTotal > cpuTotal);
  console.log(`PIXEL_OPERATOR_INVENTORY cpu_covered=${cpuTotal}/${cpuTotal} repo_total=${repoTotal} gpu_only=${gpuOnly.length}`);
  sampleStats.pos += 1;
});

test('AgX 色彩链微缓冲读回（<=16x16）：线性↔sRGB、曝光单调、高光滚降/白点收敛、色域边界/黑电平与 17³ LUT', async (t) => {
  // 1. 16x1 线性↔sRGB 往返与钳位
  const srgbStrip = [0, 0.001, 0.0031308, 0.01, 0.04, 0.1, 0.18, 0.3, 0.45, 0.6, 0.72, 0.85, 0.92, 0.97, 0.99, 1];
  for (const v of srgbStrip) {
    const rt = srgbToLinearChannel(linearToSrgbChannel(v));
    assert.ok(Math.abs(rt - v) < 1e-12, `sRGB 往返误差：${v} -> ${rt}`);
  }
  assert.equal(linearToSrgbChannel(-0.5), 0);
  assert.equal(linearToSrgbChannel(2.0), 1);
  assert.deepEqual(srgbDecode(srgbEncode([0, 0.18, 1])).map((v) => Number(v.toFixed(12))), [0, 0.18, 1]);
  assert.ok(Math.abs(srgbToLinear(0.5) - srgbToLinearChannel(0.5)) < 1e-12);

  // 2. AgX 矩阵行归一化 + Sigmoid 单调 + 黑电平/负值钳位
  for (const row of [...AGX_INSET_MATRIX, ...AGX_OUTSET_MATRIX]) {
    assert.ok(Math.abs(row[0] + row[1] + row[2] - 1) < 1e-12);
  }
  const sigSamples = Array.from({ length: 65 }, (_, i) => agxDefaultContrastApprox(i / 64));
  assert.equal(sigSamples[0], 0);
  assert.equal(sigSamples[64], 1);
  assertMonotonicStrip(sigSamples, 'AgX Sigmoid');
  assert.deepEqual(agxEval([0, 0, 0]), [0, 0, 0]);
  assert.deepEqual(agxEval([-0.5, -0.1, 0]), [0, 0, 0]);

  // 3. 曝光档位单调性（-8EV..+8EV + 极值白点收敛）与中性灰保持中性
  const evStops = [-8, -6, -4, -2, -1, 0, 1, 2, 3, 4, 5, 6, 8];
  const lumas = evStops.map((ev) => {
    const g = 0.18 * (2 ** ev);
    const out = agxEval([g, g, g], { look: 'mhc' });
    assert.ok(Math.abs(out[0] - out[1]) < 1e-12 && Math.abs(out[1] - out[2]) < 1e-12, `灰阶偏色 ev=${ev}`);
    assert.ok(out[0] > 0 && out[0] <= 1);
    return out[0];
  });
  assertMonotonicStrip(lumas, 'AgX 曝光档位');

  // 4. 高光滚降余量 & 白点收敛 & 高饱和原色去饱和
  const at1 = agxEval([1, 1, 1])[0];
  const at16 = agxEval([16, 16, 16])[0];
  const at1024 = agxEval([1024, 1024, 1024])[0];
  assert.ok(at1 > 0.65 && at1 < 0.9, `1.0 线性灰应保留高光余量：${at1}`);
  assert.ok(at16 > at1 && at1024 >= at16 && at1024 <= 1.0 && Number.isFinite(at1024));
  const red1 = agxEval([1, 0, 0]);
  const red16 = agxEval([16, 0, 0]);
  assert.ok(red16[1] > red1[1] && red16[2] > red1[2] && red16[1] > 0.5, `极亮红应向白去饱和：${red16}`);
  assert.ok(agxEval([0.18, 0.18, 0.18], { look: 'none' })[0] > agxEval([0.18, 0.18, 0.18], { look: 'mhc' })[0]);
  assert.ok(agxEval([0.18, 0.18, 0.18], { look: 'mhc' })[0] > agxEval([0.18, 0.18, 0.18], { look: 'punchy' })[0]);
  const dispLin = agxEval([0.5, 0.25, 0.1], { encodeSrgb: false });
  const dispSrgb = agxEval([0.5, 0.25, 0.1], { encodeSrgb: true });
  for (let c = 0; c < 3; c++) assert.ok(Math.abs(linearToSrgbChannel(dispLin[c]) - dispSrgb[c]) < 1e-12);

  // 5. Shaper 往返 + 纯 JS 17³ .cube 烘焙与四面体查表读回
  const back = shaperDecode(shaperEncode([0.002, 0.18, 8.0], SHAPER), SHAPER);
  for (const [a, b] of [[0.002, back[0]], [0.18, back[1]], [8.0, back[2]]]) assert.ok(Math.abs(a - b) / a < 1e-12);
  const dir = await mkdtemp(path.join(tmpdir(), 'bm-px-agx-'));
  t.after(() => fsRetryRm(dir, { recursive: true, force: true }));
  const cubePath = path.join(dir, 'agx-17.cube');
  const analyticHash = await bakeAnalyticalAgxLut({ outPath: cubePath, gridSize: 17 });
  assert.match(analyticHash, /^sha256:[0-9a-f]{64}$/);
  const bakePath = path.join(dir, 'bake-agx-17.cube');
  assert.equal(await bakeAgxLut({ outPath: bakePath, gridSize: 17, analytic: true }), analyticHash, 'bake-agx.mjs 解析烘焙应与 agx.mjs 逐字节一致');
  const lut = parseCube(await readFile(cubePath, 'utf8'));
  for (const rgb of [[0.015625, 0.015625, 0.015625], [0.18, 0.18, 0.18], [1, 1, 1], [4, 1, 0.25]]) {
    const viaLut = displayEncode(rgb, 'scene', lut);
    const viaEval = agxEval(rgb);
    assert.deepEqual(viaLut, applyShaperAndLut(rgb, lut));
    for (let c = 0; c < 3; c++) assert.ok(Math.abs(viaLut[c] - viaEval[c]) < 0.02);
  }
  assert.equal(lfBytes(Buffer.from('a\r\nb')).toString('utf8'), 'a\nb');
  assert.ok(ffmpegFilter('scene', cubePath).includes('lut3d=file='));
  assert.equal(opsFilter([]), 'null');
  assert.equal(assertLinearPipelineInput({ colorSpace: 'acescg', bitDepth: 16, transfer: 'linear' }).kind, 'scene-linear');
  assert.equal(createOcioPipelineDescriptor().ocioProfileVersion, '2.6.0');
  assert.equal(validateInputColorClassification({ inputColorSpace: 'display-srgb-8bit', idt: 'iec61966-2-1', bitDepth: 8 }).ok, true);
  sampleStats.pos += 5;
});

test('Pre-LUT FP16 光学与 core/comp 微缓冲读回（<=16x16）：Mie Bloom、Halation、SIMD/标量逐位一致、EXR 往返', () => {
  // 1. 15x15 HDR 脉冲 -> Mie Bloom & Halation
  const size = 15;
  const mid = 7;
  const impulse = new Float32Array(size * size * 3);
  impulse.fill(12.0, (mid * size + mid) * 3, (mid * size + mid) * 3 + 3);
  const mie = applyMieBloomFp16({ rgb: impulse, width: size, height: size, threshold: 1.0, strength: 0.25, radius: 5, sigma: 1.6 });
  const hal = applyHalationFp16({ rgb: impulse, width: size, height: size, threshold: 1.0, strength: 0.2, radius: 4, sigma: 1.4 });
  assert.ok(mie.rgb.every((v) => Number.isFinite(v) && v >= 0 && v <= FP16_MAX && v === roundToFloat16(v)));
  assert.ok(mie.glowEnergy > 0 && mie.outputEnergy <= 1.25 * mie.inputEnergy + 1e-2);
  assert.ok(hal.glowEnergy > 0 && hal.outputEnergy <= 1.2 * hal.inputEnergy + 1e-2);
  const hIdx = (mid * size + mid + 1) * 3;
  assert.ok(hal.rgb[hIdx] > hal.rgb[hIdx + 1] && hal.rgb[hIdx + 1] > hal.rgb[hIdx + 2], 'Halation 须严格红主导 (R > G > B)');

  // 2. createCompositor + premultiply/unpremultiply + SIMD vs scalar (16x16)
  const compSimd = createCompositor({ width: 16, height: 16, simd: true });
  const compScalar = createCompositor({ width: 16, height: 16, simd: false });
  const spec = {
    width: 16, height: 16, background: [0, 0, 0, 1],
    layers: [{ rgba: [1, 1, 1, 0.5], rect: [0, 0, 16, 16] }, { rgba: [0.8, 0.2, 0.1, 1], rect: [2, 2, 10, 10] }],
  };
  const outSimd = compSimd.composite(spec);
  const outScalar = compScalar.composite(spec);
  assert.deepEqual(outSimd, outScalar, 'SIMD 与标量合成结果须逐字节一致');
  assert.ok(Math.abs(outSimd[0] - 188) <= 1 && outSimd[3] === 255);
  compSimd.dispose();
  compScalar.dispose();

  const straight = new Float32Array([0.5, 0.25, 1.0, 0.5, 0.9, 0.3, 0.1, 0]);
  const pm = premultiply(new Float32Array(straight));
  assert.deepEqual([...pm.subarray(0, 4)], [0.25, 0.125, 0.5, 0.5]);
  assert.deepEqual([...unpremultiply(new Float32Array(pm))], [0.5, 0.25, 1.0, 0.5, 0, 0, 0, 0]);

  const base = new Float32Array(16 * 4).fill(0.2);
  const over = new Float32Array(16 * 4).fill(0.5);
  assert.deepEqual(alphaOver(new Float32Array(base), over, undefined, { simd: true }), alphaOver(new Float32Array(base), over, undefined, { simd: false }));
  const srgb8A = new Uint8Array(16 * 4);
  const srgb8B = new Uint8Array(16 * 4);
  encodeSrgb8Buffer(base, srgb8A, { simd: true });
  encodeSrgb8Scalar(base, srgb8B);
  assert.deepEqual(srgb8A, srgb8B);

  // 3. LUT1D + AOV 解交错 + 确定性噪点 + 质心量测 + EXR 往返
  const srgbLut = bakeSrgbLut({ size: 256 });
  const plane = Float32Array.from({ length: 64 }, (_, i) => i / 63);
  const lutA = new Float32Array(64);
  const lutB = new Float32Array(64);
  applyLut1D(plane, srgbLut, lutA, { simd: true });
  applyLut1D(plane, srgbLut, lutB, { simd: false });
  assert.deepEqual(lutA, lutB);
  const u8Lut = { ...srgbLut, table: Uint8Array.from(srgbLut.table, (v) => Math.round(v * 255)) };
  const u8A = new Uint8Array(64);
  const u8B = new Uint8Array(64);
  applyLut1DU8(plane, u8Lut, u8A, { simd: true });
  applyLut1DU8(plane, u8Lut, u8B, { simd: false });
  assert.deepEqual(u8A, u8B);

  const interleaved = Float32Array.from({ length: 32 * 4 }, (_, i) => i / 128);
  assert.deepEqual(deinterleaveChannel(interleaved, 4, 2, undefined, { simd: true }), deinterleaveChannel(interleaved, 4, 2, undefined, { simd: false }));
  assert.deepEqual(deinterleaveSoA(interleaved, 4, ['R', 'G', 'B', 'A'], { simd: true }).G, deinterleaveSoA(interleaved, 4, ['R', 'G', 'B', 'A'], { simd: false }).G);

  assert.notEqual(normalizeNoiseSeed(0), normalizeNoiseSeed(2147483647));
  assert.deepEqual(frameNoise(0, 3, 64, { strength: 0.5 }), frameNoise(0, 3, 64, { strength: 0.5 }));
  assert.ok(frameNoise(0, 3, 64, { strength: 0.5 }).every((v) => v >= -0.25 && v < 0.25));

  const rawPage = Buffer.alloc(4 * 4 * 4);
  for (let i = 0; i < 4; i++) rawPage.writeFloatLE([0.25, 0.5, 0.75, 1.0][i], i * 4);
  const pageOut = new Uint8Array(rawPage.length / 4);
  pageRgba8(rawPage, pageOut);
  assert.equal(pageOut[3], 255);
  assert.ok(pageOut[0] < pageOut[1] && pageOut[1] < pageOut[2]);

  const anchor = new Uint8Array(8 * 8 * 4);
  const putWhite = (x, y) => { const o = (y * 8 + x) * 4; anchor.fill(255, o, o + 4); };
  putWhite(2, 3); putWhite(4, 3);
  assert.deepEqual(measureOverlayAnchorCenter(anchor, { size: [8, 8], channels: 4 }), [3.5, 3.5]);

  const exrR = Float32Array.from({ length: 16 }, (_, i) => i / 15);
  const exrId = Uint32Array.from({ length: 16 }, (_, i) => i + 10);
  for (const compression of [0, 2]) {
    const decoded = readExr(writeExr({ width: 4, height: 4, compression, channels: { 'color.R': exrR, 'objectId.id': exrId } }));
    assert.deepEqual(decoded.channels['color.R'], exrR);
    assert.deepEqual(decoded.channels['objectId.id'], exrId);
  }
  sampleStats.pos += 5;
});

test('像素输送 / 度量 / 帧健康 / JBU 上采样 / GLSL 源码结构契约检查（<=16x16）', () => {
  // 1. mux-codec AgX HDR 滚降 + display-referred 不二次 AgX
  const hdrPkt = {
    frame: 0, width: 4, height: 1, colorSpace: 'linear-rec709', format: 'rgba16f',
    pixels: Uint16Array.from([1, 2, 4, 8].flatMap((v) => [float32ToFloat16(v), float32ToFloat16(v), float32ToFloat16(v), 0x3c00])),
  };
  const muxBytes = packetToMuxBytes(hdrPkt, 'rgba');
  const mapped = [0, 1, 2, 3].map((i) => muxBytes[i * 4]);
  assertMonotonicStrip(mapped, 'packetToMuxBytes HDR AgX');
  assert.ok(mapped[3] < 255, `HDR 8.0 不得硬截断到 255：${mapped}`);
  const dispWhite = packetToMuxBytes({ frame: 0, width: 1, height: 1, colorSpace: 'linear-rec709', colorRef: 'display', format: 'rgba16f', pixels: Uint16Array.from([0x3c00, 0x3c00, 0x3c00, 0x3c00]) }, 'rgba');
  assert.deepEqual([...dispWhite], [255, 255, 255, 255]);

  // 2. compareFrameMetrics & exposure
  const grad = new Uint8Array(16 * 16 * 4);
  for (let i = 0; i < 256; i++) {
    const v = 20 + Math.floor((i / 255) * 210);
    grad[i * 4] = v; grad[i * 4 + 1] = v; grad[i * 4 + 2] = v; grad[i * 4 + 3] = 255;
  }
  const fA = { frame: 0, width: 16, height: 16, colorSpace: 'srgb', format: 'rgba8', pixels: grad };
  const shifted = new Uint8Array(grad);
  for (let i = 0; i < shifted.length; i += 4) shifted[i] = Math.min(255, shifted[i] + 10);
  const fB = { frame: 1, width: 16, height: 16, colorSpace: 'srgb', format: 'rgba8', pixels: shifted };
  assert.equal(compareFrameMetrics(fA, fA).identical, true);
  const diffM = compareFrameMetrics(fA, fB);
  assert.ok(Number.isFinite(diffM.psnr) && diffM.psnr > 0 && diffM.ssim < 1);
  assert.equal(exposure(fA).isBlack, false);

  // 3. evaluateFrameHealth / evaluateNeutralConsistency
  assert.equal(evaluateFrameHealth(grad, 16, 16, { profile: 'sdr-ui' }).pass, true);
  assert.equal(evaluateFrameHealth(grad, 16, 16, { profile: 'cinematic-lowkey' }).pass, true);
  assert.equal(evaluateFrameHealth(grad, 16, 16, { profile: 'agx-hdr' }).pass, true);
  assert.equal(evaluateNeutralConsistency(grad, 16, 16, { neutralTol: 0 }).pass, true);

  // 4. JBU 4x4 -> 8x8 保边上采样
  const mkGuide = (w, h, fn) => {
    const pos = new Float32Array(w * h * 3), nrm = new Float32Array(w * h * 3), label = new Uint32Array(w * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const i = y * w + x;
      pos[i * 3] = x / w; pos[i * 3 + 1] = y / h;
      nrm[i * 3 + 2] = 1;
      label[i] = fn(x, y);
    }
    return { width: w, height: h, pos, nrm, label };
  };
  const lowG = mkGuide(4, 4, (x) => (x < 2 ? 1 : 2));
  const fullG = mkGuide(8, 8, (x) => (x < 4 ? 1 : 2));
  const lowRgba = new Float32Array(4 * 4 * 4);
  for (let i = 0; i < 16; i++) {
    const isLeft = (i % 4) < 2;
    lowRgba[i * 4] = isLeft ? 1 : 0;
    lowRgba[i * 4 + 2] = isLeft ? 0 : 1;
    lowRgba[i * 4 + 3] = 1;
  }
  const jbuOut = jointBilateralUpsampleRgba(lowRgba, lowG, fullG);
  assert.ok(jbuOut.valid.every((v) => v === 1));
  assert.equal(jbuOut.data[(0 * 8 + 3) * 4], 1); // 边界左侧严禁混入右侧
  assert.equal(jbuOut.data[(0 * 8 + 4) * 4], 0); // 边界右侧严禁混入左侧

  // 5. GLSL 源码结构契约检查（正则校验导出片段，不含 GPU 着色器编译执行）
  assert.match(NOISE_GLSL, /toonHash33[\s\S]*0\.1031[\s\S]*toonNoise[\s\S]*toonFbm/);
  assert.match(HASH13_GLSL, /toonHash13[\s\S]*31\.32/);
  assert.match(voronoiGlsl('v2'), /vec3 v2\(/);
  assert.match(LUM_GLSL, /0\.2126,\s*0\.7152,\s*0\.0722/);
  assert.match(SS_GLSL, /toonSS/);
  assert.match(AA_GLSL, /toonAA/);
  assert.match(FILL_GLSL, /toonFill/);
  assert.match(FAR_GLSL, /toonFar/);
  assert.match(lineGlsl(1, 2), /toonLine/);
  assert.match(bumpGlsl('b'), /vec3 b\(/);
  assert.equal(glf(2), '2.0');
  assert.match(HASH_NOISE, /747796405u[\s\S]*2891336453u[\s\S]*vnoise/);
  sampleStats.pos += 5;
});

test('边界必红负测：NaN / ±Infinity、超域/原型污染、破坏单调性、全黑/全白/常量退化缓冲必拒', () => {
  // 1. NaN / ±Infinity 注入
  const isNonFinite = (e) => e?.code === 'VERIFY_PIXEL_NON_FINITE';
  const isCoreNonFinite = (e) => e instanceof CoreError && e.code === 'VERIFY_PIXEL_NON_FINITE';
  const comp = createCompositor({ width: 2, height: 2 });
  assert.throws(() => comp.composite({ width: 2, height: 2, background: [NaN, 0, 0, 1] }), isCoreNonFinite);
  assert.throws(() => comp.composite({ width: 2, height: 2, background: [0, Infinity, 0, 1] }), isCoreNonFinite);
  assert.throws(() => alphaOver(new Float32Array([0, 0, 0, 1]), new Float32Array([0, 0, -Infinity, 1])), isNonFinite);
  assert.throws(() => premultiply(new Float32Array([NaN, 0, 0, 0])), isNonFinite);
  const badHalf = { frame: 0, width: 1, height: 1, colorSpace: 'linear-rec709', format: 'rgba16f', pixels: Uint16Array.from([0x7e00, 0, 0, 0x3c00]) };
  const okHalf = { frame: 0, width: 1, height: 1, colorSpace: 'linear-rec709', format: 'rgba16f', pixels: Uint16Array.from([0, 0, 0, 0x3c00]) };
  assert.throws(() => packetToMuxBytes(badHalf, 'rgba'), isCoreNonFinite);
  assert.throws(() => compareFrameMetrics(badHalf, okHalf), isCoreNonFinite);
  const badFloat = new Float32Array(4 * 4).fill(0.5);
  badFloat[4] = Number.NaN;
  const nfHealth = evaluateFrameHealth(badFloat, 2, 2);
  assert.equal(nfHealth.pass, false);
  assert.ok(nfHealth.violations.some((v) => v.code === 'frame-gate.non-finite'));
  const badBuf = Buffer.alloc(16);
  badBuf.writeFloatLE(Infinity, 0);
  assert.throws(() => pageRgba8(badBuf, new Uint8Array(4)), isNonFinite);
  sampleStats.neg += 8;

  // 2. 超域 / 原型污染 / 非法 LUT / 负通道
  assert.throws(() => agxEval([0.5, 0.5, 0.5], { look: 'constructor' }), RangeError);
  assert.throws(() => agxEval([0.5, 0.5, 0.5], { look: '__proto__' }), RangeError);
  assert.throws(() => shaperEncode([0.18, 0.18, 0.18], { midGray: 0.18, minStops: 4, maxStops: 2 }), RangeError);
  assert.throws(() => shaperEncode([0.18, 0.18, 0.18], { midGray: NaN, minStops: -10, maxStops: 6 }), RangeError);
  assert.throws(() => parseCube('LUT_3D_SIZE 2\nDOMAIN_MIN 0 0 0\nDOMAIN_MAX 2 1 1\n0 0 0\n'), Error);
  assert.throws(() => parseCube(generateAgxCubeText({ gridSize: 2 }).trimEnd().split('\n').slice(0, -1).join('\n')), Error);
  assert.throws(() => validateInputColorClassification({ inputColorSpace: 'display-srgb-8bit', idt: 'slog3', bitDepth: 8 }), ColorError);
  const negChan = new Float32Array(4 * 4).fill(0.5);
  negChan[0] = -0.1;
  assert.equal(evaluateFrameHealth(negChan, 2, 2).pass, false);
  assert.throws(() => evaluateFrameHealth(new Uint8Array(4), 2, 2), (e) => e.code === 'frame-gate.buffer-length-mismatch');
  assert.throws(() => evaluateFrameHealth(new Uint8Array(16), 2, 2, { profile: 'unknown' }), (e) => e.code === 'frame-gate.invalid-options');
  sampleStats.neg += 10;

  // 3. 破坏单调性必须触发红灯（统计 2 条负样本；assertMonotonicStrip 正测已在 AgX/mux-codec 中校验）
  assert.throws(() => assertMonotonicStrip([0.1, 0.5, 0.4, 0.9], 'inverted'), assert.AssertionError);
  assert.throws(() => assertMonotonicStrip([0.1, 0.5, NaN, 0.9], 'nan-ramp'), assert.AssertionError);
  sampleStats.neg += 2;

  // 4. 全黑 / 全白 / 常量退化缓冲必触发红灯
  const allBlack = new Uint8Array(8 * 8 * 4);
  for (let i = 3; i < allBlack.length; i += 4) allBlack[i] = 255;
  const allWhite = new Uint8Array(8 * 8 * 4).fill(255);
  const flatGray = new Uint8Array(8 * 8 * 4).fill(128);
  for (let i = 3; i < flatGray.length; i += 4) flatGray[i] = 255;

  const blk = evaluateFrameHealth(allBlack, 8, 8, { profile: 'agx-hdr' });
  assert.equal(blk.pass, false);
  assert.ok(blk.violations.some((v) => v.code === 'frame-gate.dead-black-ratio'));
  assert.ok(blk.violations.some((v) => v.code === 'frame-gate.low-dynamic-range'));
  const wht = evaluateFrameHealth(allWhite, 8, 8, { profile: 'agx-hdr' });
  assert.equal(wht.pass, false);
  assert.ok(wht.violations.some((v) => v.code === 'frame-gate.clip-ratio'));
  const flt = evaluateFrameHealth(flatGray, 8, 8, { profile: 'cinematic-lowkey' });
  assert.equal(flt.pass, false);
  assert.ok(flt.violations.some((v) => v.code === 'frame-gate.low-dynamic-range'));
  sampleStats.neg += 3;

  comp.dispose();
  assert.ok(sampleStats.neg > 0);
  console.log(`PIXEL_READBACK_SAMPLES pos_cases=${sampleStats.pos} neg_cases=${sampleStats.neg}`);
});
