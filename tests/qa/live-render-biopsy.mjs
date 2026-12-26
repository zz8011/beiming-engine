#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
// 北冥仓库 · 主干核心渲染链路 4 帧实渲真图业务活检门禁（无 GPU / 无浏览器）：
// 走真实链路 compileFilmIR → captureRun() + createOutputSink() → createCompositor → applyMieBloomFp16 → applyHalationFp16
// → packetToMuxBytes (AgX-MHC) → openRawVideoMux (FFmpeg H.264 BT.709) → FFmpeg 抽 4 帧 PNG
// → decodePng → evaluateFrameHealth → 帧间 frame_diff 硬校验；全路径 Fail-Closed，严禁假数组冒充渲染输出。
//   node tests/qa/live-render-biopsy.mjs [--out <目录>] [--report <文件>] [--size <WxH>] [--clean] [--json]
// 退出码：0 通过；1 活检失败/残留/跳过/损坏/半途出错；2 用法错误；3 运行环境缺失（缺 ffmpeg / ffprobe）。

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { spawnSync } from 'node:child_process';
import { createCompositor } from '../../core/comp/index.mjs';
import { applyHalationFp16, applyMieBloomFp16 } from '../../core/media/color/prelut-optics.mjs';
import { createRenderBackendRegistry, validateRenderBackend } from '../../core/kernel/spi.mjs';
import { CliError, defineCommand, isMain, runCli } from '../../core/foundation/cli.mjs';
import { ffmpegBins } from '../../core/foundation/config.mjs';
import { atomicWriteJson, fsRetryRm } from '../../core/foundation/atomic-fs.mjs';
import { decodePng } from '../../core/foundation/png.mjs';
import { evaluateFrameHealth } from '../../engine/look/frame-health-gate.js';

export const EXIT_CODE = Object.freeze({ OK: 0, FAIL: 1, USAGE: 2, ENV: 3 });
export const REQUIRED_FRAMES = 4;
export const DEFAULT_BIOPSY_SIZE = Object.freeze([64, 64]);
const MIN_FRAME_DIFF = 0.001;
const MANIFEST_NAME = 'biopsy-manifest.json';
const MP4_NAME = 'biopsy.mp4';
const FRAME_PREFIX = 'frame_';
const SCHEMA = 'beiming.live-render-biopsy/v1';

const sha256Hex = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const frameFileName = (i) => `${FRAME_PREFIX}${String(i).padStart(3, '0')}.png`;

// 仅在路径为普通文件或符号链接时移除陈旧 reportPath（pitfall-339-02：预检失败不得遗留旧通过报告）
async function removeStaleReport(reportPath) {
  if (!reportPath) return;
  const resolved = path.resolve(reportPath);
  try {
    const st = fs.lstatSync(resolved);
    if (st.isFile() || st.isSymbolicLink()) await fsRetryRm(resolved, { force: true });
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }
}

async function writeReportAtomic(reportPath, payload) {
  if (!reportPath) return;
  await atomicWriteJson(path.resolve(reportPath), payload, { mkdir: true });
}

function probeBinary(bin, args = ['-version'], env = process.env) {
  if (typeof bin !== 'string' || !bin) return false;
  const r = spawnSync(bin, args, { env, stdio: 'ignore', timeout: 10000, windowsHide: true });
  return !r.error && r.status === 0;
}

function parseSize(raw) {
  const m = /^(\d+)x(\d+)$/.exec(String(raw || ''));
  if (!m) return null;
  const w = Number(m[1]), h = Number(m[2]);
  if (!Number.isSafeInteger(w) || !Number.isSafeInteger(h) || w < 16 || h < 16 || w % 2 !== 0 || h % 2 !== 0) return null;
  return [w, h];
}

// 真实 CPU 渲染后端：createCompositor 分层合成 → 场景线性转浮点 → Mie Bloom → Halation → gbrpf32le 交 render()/AgX/FFmpeg
export function createBiopsyBackend({ id = 'page', onFrame } = {}) {
  return validateRenderBackend({
    id,
    deviceClass: 'cpu',
    async open(shot) {
      const [width, height] = shot.output.size;
      const compositor = createCompositor({ width, height, simd: true });
      const count = width * height;
      return {
        async renderFrame(frame) {
          if (typeof onFrame === 'function') await onFrame(frame);
          const t = frame / Math.max(1, REQUIRED_FRAMES - 1);
          const barW = Math.max(8, Math.floor(width * 0.28));
          const barH = Math.max(8, Math.floor(height * 0.42));
          const x0 = Math.min(width - barW, Math.round((width - barW) * (0.1 + 0.8 * t)));
          const y0 = Math.min(height - barH, Math.round((height - barH) * (0.15 + 0.7 * (1 - t))));
          const x1 = x0 + barW;
          const y1 = y0 + barH;
          const stripeX0 = Math.min(width - 6, Math.round(width * (0.72 - 0.52 * t)));
          const rgba8 = compositor.composite({
            width,
            height,
            background: [0.16 + 0.08 * t, 0.24, 0.38 - 0.1 * t, 1],
            layers: [
              { rgba: [0.1, 0.34, 0.48, 1], rect: [0, Math.floor(height * 0.55), width, height] },
              { rgba: [0.92, 0.58 + 0.2 * t, 0.22, 1], rect: [x0, y0, x1, y1] },
              { rgba: [0.22, 0.76, 0.68, 0.85], rect: [stripeX0, Math.floor(height * 0.2), stripeX0 + Math.max(4, Math.floor(width * 0.16)), Math.floor(height * 0.8)] },
            ],
          });
          // 还原到场景线性并施加 HDR 高光热点，驱动 Mie Bloom 与胶片 Halation，再经 AgX-MHC 滚降
          const lin = new Float32Array(count * 3);
          for (let i = 0; i < count; i++) {
            const x = i % width, y = Math.floor(i / width);
            const g = 0.04 * (x / Math.max(1, width - 1)) + 0.03 * (y / Math.max(1, height - 1));
            for (let c = 0; c < 3; c++) {
              const s = rgba8[i * 4 + c] / 255;
              const v = s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
              lin[i * 3 + c] = v + g;
            }
            if (x >= x0 && x < Math.min(x1, x0 + Math.max(3, Math.floor(barW * 0.35))) && y >= y0 && y < Math.min(y1, y0 + Math.max(3, Math.floor(barH * 0.35)))) {
              lin[i * 3] *= 2.4; lin[i * 3 + 1] *= 2.0; lin[i * 3 + 2] *= 1.5;
            }
          }
          const bloomed = applyMieBloomFp16({ rgb: lin, width, height, threshold: 0.9, strength: 0.2, radius: 4, sigma: 1.4 });
          const haloed = applyHalationFp16({ rgb: bloomed.rgb, width, height, threshold: 0.9, strength: 0.15, radius: 3, sigma: 1.2 });
          const gbr = new Float32Array(count * 3);
          for (let i = 0; i < count; i++) {
            gbr[i] = haloed.rgb[i * 3 + 1];
            gbr[count + i] = haloed.rgb[i * 3 + 2];
            gbr[count * 2 + i] = haloed.rgb[i * 3];
          }
          return { frame, width, height, colorSpace: 'linear-rec709', format: 'gbrpf32le', pixels: gbr };
        },
        async close() {
          compositor.dispose();
        },
      };
    },
  });
}

function lumaStatsFromRgba8(rgba) {
  const n = rgba.length / 4;
  let min = 1, max = 0, mean = 0, m2 = 0;
  for (let i = 0; i < n; i++) {
    const l = (0.2126 * rgba[i * 4] + 0.7152 * rgba[i * 4 + 1] + 0.0722 * rgba[i * 4 + 2]) / 255;
    if (l < min) min = l;
    if (l > max) max = l;
    const d = l - mean;
    mean += d / (i + 1);
    m2 += d * (l - mean);
  }
  return { lumaMin: min, lumaMax: max, lumaMean: mean, lumaStddev: n > 1 ? Math.sqrt(m2 / n) : 0 };
}

function computeFrameDiff(rgbaA, rgbaB) {
  const pxCount = rgbaA.length / 4;
  let sumAbs = 0, maxAbs = 0, changed = 0;
  for (let i = 0; i < pxCount; i++) {
    const o = i * 4;
    const dm = (Math.abs(rgbaA[o] - rgbaB[o]) + Math.abs(rgbaA[o + 1] - rgbaB[o + 1]) + Math.abs(rgbaA[o + 2] - rgbaB[o + 2])) / (255 * 3);
    sumAbs += dm;
    if (dm > maxAbs) maxAbs = dm;
    if (dm > 0) changed++;
  }
  return { meanAbsDiff: sumAbs / pxCount, maxAbsDiff: maxAbs, changedRatio: changed / pxCount };
}

function readHeaderBytes(filePath, maxBytes = 64) {
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.alloc(maxBytes);
    const n = fs.readSync(fd, buf, 0, maxBytes, 0);
    return buf.subarray(0, n);
  } finally {
    fs.closeSync(fd);
  }
}

function lstatOrNull(target) {
  try {
    return { stat: fs.lstatSync(target), error: null };
  } catch (err) {
    if (err?.code === 'ENOENT') return { stat: null, error: null };
    return { stat: null, error: err };
  }
}

function detectStaleEntries(outDir) {
  const outInfo = lstatOrNull(outDir);
  if (outInfo.error) return ['.'];
  if (!outInfo.stat) return [];
  if (outInfo.stat.isSymbolicLink() || !outInfo.stat.isDirectory()) return ['.'];
  const hits = [];
  for (const name of [MP4_NAME, MANIFEST_NAME, 'reference']) {
    const info = lstatOrNull(path.join(outDir, name));
    if (info.stat || info.error) hits.push(name);
  }
  const framesDir = path.join(outDir, 'frames');
  const framesInfo = lstatOrNull(framesDir);
  if (framesInfo.error) {
    hits.push('frames');
  } else if (framesInfo.stat) {
    if (framesInfo.stat.isSymbolicLink() || !framesInfo.stat.isDirectory()) {
      hits.push('frames');
    } else {
      try {
        for (const f of fs.readdirSync(framesDir)) hits.push(path.join('frames', f));
      } catch {
        hits.push('frames');
      }
    }
  }
  return hits;
}

// 纯函数 Fail-Closed 产物核验器（覆盖 7 类负样本的核心断言逻辑）
export function evaluateBiopsyArtifacts({
  outDir,
  expectedWidth = DEFAULT_BIOPSY_SIZE[0],
  expectedHeight = DEFAULT_BIOPSY_SIZE[1],
  expectedFrames = REQUIRED_FRAMES,
  expectedRunId = null,
  checksMeta = null,
  profile = 'agx-hdr',
} = {}) {
  const base = { ok: false, code: null, error: null, frames: [], diffs: [], checksTotal: 0, checksPassed: 0, checksSkipped: 0 };
  const fail = (code, error, extra = {}) => ({ ...base, ...extra, ok: false, code, error });

  if (!Number.isSafeInteger(expectedFrames) || expectedFrames < REQUIRED_FRAMES) {
    return fail('biopsy.invalid-options', `expectedFrames 必须是 >= ${REQUIRED_FRAMES} 的整数，实际为 ${String(expectedFrames)}`);
  }

  // ② 测试全跳过或无有效执行
  if (checksMeta) {
    const total = Number(checksMeta.total ?? 0);
    const passed = Number(checksMeta.passed ?? 0);
    const skipped = Number(checksMeta.skipped ?? 0);
    if (total <= 0 || skipped >= total || passed <= 0 || skipped > 0) {
      return fail('biopsy.all-skipped', `活检校验未真实执行或存在跳过（total=${total}, passed=${passed}, skipped=${skipped}）`, {
        checksTotal: total, checksPassed: passed, checksSkipped: skipped,
      });
    }
  }

  if (typeof outDir !== 'string' || !outDir.trim()) {
    return fail('biopsy.missing-artifact', `输出目录为空或非法：${String(outDir)}`);
  }
  const resolvedOut = path.resolve(outDir);
  const outInfo = lstatOrNull(resolvedOut);
  if (outInfo.error) {
    return fail('biopsy.corrupted-input', `读取输出目录状态失败：${outInfo.error.message}`);
  }
  if (!outInfo.stat) {
    return fail('biopsy.missing-artifact', `输出目录不存在：${resolvedOut}`);
  }
  if (outInfo.stat.isSymbolicLink() || !outInfo.stat.isDirectory()) {
    return fail('biopsy.corrupted-input', `输出目录必须是真实目录（拒绝符号链接或普通文件）：${resolvedOut}`);
  }

  // ⑤ 仅参考项可用：存在 reference 目录或 ref_*.png 且无真实候选帧
  const framesDir = path.join(resolvedOut, 'frames');
  const framesInfo = lstatOrNull(framesDir);
  if (framesInfo.error) {
    return fail('biopsy.corrupted-input', `读取帧目录状态失败：${framesInfo.error.message}`);
  }
  if (framesInfo.stat && (framesInfo.stat.isSymbolicLink() || !framesInfo.stat.isDirectory())) {
    return fail('biopsy.corrupted-input', 'frames 必须是真实目录，拒绝符号链接或普通文件');
  }
  let frameEntries = [];
  if (framesInfo.stat) {
    try { frameEntries = fs.readdirSync(framesDir); }
    catch (err) { return fail('biopsy.corrupted-input', `读取帧目录内容失败：${err.message}`); }
  }
  const candidatePngs = frameEntries.filter((f) => f.startsWith(FRAME_PREFIX) && f.endsWith('.png'));
  const refInfo = lstatOrNull(path.join(resolvedOut, 'reference'));
  if (refInfo.error) {
    return fail('biopsy.corrupted-input', `读取 reference 状态失败：${refInfo.error.message}`);
  }
  const hasRefOnly = (Boolean(refInfo.stat) || frameEntries.some((f) => f.startsWith('ref_'))) && candidatePngs.length === 0;
  if (hasRefOnly) {
    return fail('biopsy.reference-only', '仅发现参考基线文件，缺少本次实渲候选帧');
  }

  // ④ 残留 / 清单 runId 不匹配 + ⑤ 角色为 reference
  const manifestPath = path.join(resolvedOut, MANIFEST_NAME);
  const manifestInfo = lstatOrNull(manifestPath);
  if (manifestInfo.error) {
    return fail('biopsy.corrupted-input', `读取清单状态失败：${manifestInfo.error.message}`);
  }
  if (expectedRunId !== null && !manifestInfo.stat) {
    return fail('biopsy.missing-artifact', `缺少本次运行清单：${MANIFEST_NAME}`);
  }
  if (manifestInfo.stat) {
    if (manifestInfo.stat.isSymbolicLink() || !manifestInfo.stat.isFile()) {
      return fail('biopsy.corrupted-input', `清单必须是普通文件，拒绝符号链接或目录：${MANIFEST_NAME}`);
    }
    if (manifestInfo.stat.size <= 0) {
      return fail('biopsy.missing-artifact', `清单文件为空：${MANIFEST_NAME}`);
    }
    let manifest;
    try { manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')); }
    catch (err) { return fail('biopsy.corrupted-input', `清单损坏无法解析：${err.message}`); }
    if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
      return fail('biopsy.corrupted-input', `清单 JSON 结构非法：${MANIFEST_NAME}`);
    }
    if (manifest.role === 'reference') return fail('biopsy.reference-only', '清单标记为 reference，不能充当实渲活检产物');
    if (expectedRunId !== null && manifest.runId !== expectedRunId) {
      return fail('biopsy.stale-artifact', `发现残留产物：清单 runId=${String(manifest.runId)} !== 当前 ${expectedRunId}`);
    }
  }

  // ① 缺产物 / ⑥ 损坏：mp4 必须是可读非空普通文件且含 ISO BMFF ftyp 盒
  const mp4Path = path.join(resolvedOut, MP4_NAME);
  const mp4Info = lstatOrNull(mp4Path);
  if (mp4Info.error) {
    return fail('biopsy.corrupted-input', `读取视频产物状态失败：${mp4Info.error.message}`);
  }
  if (!mp4Info.stat) {
    return fail('biopsy.missing-artifact', `缺少视频产物：${MP4_NAME}`);
  }
  if (mp4Info.stat.isSymbolicLink() || !mp4Info.stat.isFile()) {
    return fail('biopsy.corrupted-input', `视频产物必须是普通文件，拒绝符号链接或目录：${MP4_NAME}`);
  }
  if (mp4Info.stat.size <= 0) {
    return fail('biopsy.missing-artifact', `视频产物为空：${MP4_NAME}`);
  }
  let mp4Header;
  try { mp4Header = readHeaderBytes(mp4Path, 64); }
  catch (err) { return fail('biopsy.corrupted-input', `读取视频产物头部失败：${err.message}`); }
  if (!mp4Header.includes(Buffer.from('ftyp'))) {
    return fail('biopsy.corrupted-input', `视频产物缺少合法 ISO BMFF ftyp 盒：${MP4_NAME}`);
  }

  if (!framesInfo.stat) {
    return fail('biopsy.missing-artifact', '缺少帧目录：frames');
  }

  const frames = [];
  const decodedBuffers = [];
  let checksTotal = 0, checksPassed = 0;

  for (let i = 0; i < expectedFrames; i++) {
    const file = path.join(framesDir, frameFileName(i));
    checksTotal++;
    const stInfo = lstatOrNull(file);
    if (stInfo.error) {
      return fail('biopsy.corrupted-input', `读取第 ${i} 帧状态失败：${stInfo.error.message}`, { frames, checksTotal, checksPassed });
    }
    if (!stInfo.stat) {
      return fail('biopsy.missing-artifact', `缺少第 ${i} 帧：${frameFileName(i)}`, { frames, checksTotal, checksPassed });
    }
    if (stInfo.stat.isSymbolicLink() || !stInfo.stat.isFile()) {
      return fail('biopsy.corrupted-input', `第 ${i} 帧必须是普通文件，拒绝符号链接或目录：${frameFileName(i)}`, { frames, checksTotal, checksPassed });
    }
    let bytes;
    try { bytes = fs.readFileSync(file); }
    catch (err) { return fail('biopsy.corrupted-input', `读取第 ${i} 帧失败：${err.message}`, { frames, checksTotal, checksPassed }); }
    if (bytes.length === 0) return fail('biopsy.missing-artifact', `第 ${i} 帧文件为空：${frameFileName(i)}`, { frames, checksTotal, checksPassed });

    let img;
    try { img = decodePng(bytes); }
    catch (err) { return fail('biopsy.corrupted-input', `第 ${i} 帧 PNG 不可读或已损坏：${err.message}`, { frames, checksTotal, checksPassed }); }
    if (img.width !== expectedWidth || img.height !== expectedHeight) {
      return fail('biopsy.dimension-mismatch', `第 ${i} 帧尺寸 ${img.width}x${img.height} !== 期望 ${expectedWidth}x${expectedHeight}`, { frames, checksTotal, checksPassed });
    }
    const stats = lumaStatsFromRgba8(img.data);
    if (stats.lumaMax < 24 / 255 || stats.lumaMean < 0.02) {
      return fail('biopsy.degenerate-black', `第 ${i} 帧近纯黑（mean=${stats.lumaMean.toFixed(4)}, max=${stats.lumaMax.toFixed(4)}）`, { frames, checksTotal, checksPassed });
    }
    if (stats.lumaMin > 240 / 255 || stats.lumaMean > 0.96) {
      return fail('biopsy.degenerate-white', `第 ${i} 帧近纯白（mean=${stats.lumaMean.toFixed(4)}, min=${stats.lumaMin.toFixed(4)}）`, { frames, checksTotal, checksPassed });
    }
    if (stats.lumaStddev < 0.015) {
      return fail('biopsy.low-variance', `第 ${i} 帧方差过低（stddev=${stats.lumaStddev.toFixed(4)}）`, { frames, checksTotal, checksPassed });
    }
    const health = evaluateFrameHealth(img.data, img.width, img.height, { profile });
    if (!health.pass) {
      return fail('biopsy.health-failed', `第 ${i} 帧健康门禁未通过：${health.violations.map((v) => v.code).join(',')}`, { frames, checksTotal, checksPassed });
    }
    checksPassed++;
    decodedBuffers.push(img.data);
    frames.push({
      index: i, path: file, bytes: bytes.length, width: img.width, height: img.height,
      ...stats, healthPass: health.pass, sha256: sha256Hex(bytes),
    });
  }

  // 帧间真实动态变化校验：每对相邻帧与首尾帧均必须严格高于正阈值，拒绝 [A, A, A, B] 等局部定格
  const diffs = [];
  for (let i = 1; i < decodedBuffers.length; i++) {
    checksTotal++;
    const d = computeFrameDiff(decodedBuffers[i - 1], decodedBuffers[i]);
    diffs.push({ from: i - 1, to: i, ...d });
    if (!(d.meanAbsDiff > MIN_FRAME_DIFF && d.changedRatio > 0)) {
      return fail('biopsy.static-frames', `帧 ${i - 1}→${i} 无真实像素变化（meanAbsDiff=${d.meanAbsDiff.toFixed(6)}）`, { frames, diffs, checksTotal, checksPassed });
    }
    checksPassed++;
  }
  if (decodedBuffers.length >= 2) {
    checksTotal++;
    const span = computeFrameDiff(decodedBuffers[0], decodedBuffers[decodedBuffers.length - 1]);
    diffs.push({ from: 0, to: decodedBuffers.length - 1, ...span });
    if (!(span.meanAbsDiff > MIN_FRAME_DIFF && span.changedRatio > 0)) {
      return fail('biopsy.static-frames', `首尾帧无真实像素变化（meanAbsDiff=${span.meanAbsDiff.toFixed(6)}）`, { frames, diffs, checksTotal, checksPassed });
    }
    checksPassed++;
  }

  return { ok: true, code: null, error: null, frames, diffs, checksTotal, checksPassed, checksSkipped: 0 };
}

export async function runLiveRenderBiopsy({
  outDir,
  reportPath = null,
  size = DEFAULT_BIOPSY_SIZE,
  clean = false,
  ffmpegBin,
  ffprobeBin,
  env = process.env,
  backendFactory = createBiopsyBackend,
  // 只在函数 API 上可注入，CLI 入口不传：不装 FFmpeg 的单测分片用它声明 ffmpeg/ffprobe 在不在，预检之后的链路照旧走真实代码。
  probeBinary: probe = probeBinary,
} = {}) {
  const startedAt = Date.now();
  const runId = `biopsy_${crypto.randomBytes(6).toString('hex')}`;
  const finish = async (exitCode, { writeFailureReport = false, ...payload }) => {
    const out = { schema: SCHEMA, runId, exitCode, expectedFrames: REQUIRED_FRAMES, durationMs: Date.now() - startedAt, ...payload };
    if (reportPath && (exitCode === EXIT_CODE.OK || writeFailureReport)) await writeReportAtomic(reportPath, out);
    return out;
  };

  // 预检前一律先清陈旧 reportPath（pitfall-339-02）
  if (outDir !== undefined && outDir !== null && (typeof outDir !== 'string' || !outDir.trim())) {
    await removeStaleReport(reportPath);
    return finish(EXIT_CODE.USAGE, { ok: false, code: 'usage.bad-out', error: `非法输出目录：${JSON.stringify(outDir)}`, renderedFrames: 0, frames: [], diffs: [], checksTotal: 0, checksPassed: 0, checksSkipped: 0 });
  }
  if (!Array.isArray(size) || size.length !== 2 || size.some((n) => !Number.isSafeInteger(n) || n < 16 || n % 2 !== 0)) {
    await removeStaleReport(reportPath);
    return finish(EXIT_CODE.USAGE, { ok: false, code: 'usage.bad-size', error: `非法尺寸：${JSON.stringify(size)}`, renderedFrames: 0, frames: [], diffs: [], checksTotal: 0, checksPassed: 0, checksSkipped: 0 });
  }
  const [width, height] = size;

  const bins = ffmpegBins(env);
  const resolvedFfmpeg = ffmpegBin ?? bins.ffmpeg;
  const resolvedFfprobe = ffprobeBin ?? bins.ffprobe;
  // 逐个探测并点名缺席者：只报「缺 ffmpeg/ffprobe」时分不清到底缺哪一个，也就无法证明失败不是另一个工具造成的
  const missing = [['ffmpeg', resolvedFfmpeg], ['ffprobe', resolvedFfprobe]].filter(([, bin]) => !probe(bin, ['-version'], env));
  if (missing.length > 0) {
    await removeStaleReport(reportPath);
    return finish(EXIT_CODE.ENV, { ok: false, code: 'ENV_MISSING', error: `缺少可用的 ${missing.map(([name]) => name).join(' 与 ')}（-version 预检未通过）：${missing.map(([, bin]) => bin).join('，')}`, renderedFrames: 0, frames: [], diffs: [], checksTotal: 0, checksPassed: 0, checksSkipped: 0 });
  }

  const ownsTmp = outDir === undefined || outDir === null;
  const resolvedOut = ownsTmp ? fs.mkdtempSync(path.join(os.tmpdir(), 'bm-biopsy-')) : path.resolve(outDir);
  const framesDir = path.join(resolvedOut, 'frames');
  const mp4Path = path.join(resolvedOut, MP4_NAME);
  const manifestPath = path.join(resolvedOut, MANIFEST_NAME);
  let startedRender = false;

  try {
    if (!ownsTmp) {
      const stale = detectStaleEntries(resolvedOut);
      if (stale.length > 0 && !clean) {
        await removeStaleReport(reportPath);
        return finish(EXIT_CODE.FAIL, {
          ok: false, code: 'biopsy.stale-artifact',
          error: `输出目录存在上次残留产物（加 --clean 或使用新目录）：${stale.join(', ')}`,
          renderedFrames: 0, frames: [], diffs: [], checksTotal: 0, checksPassed: 0, checksSkipped: 0,
        });
      }
      if (clean && fs.existsSync(resolvedOut)) {
        await fsRetryRm(framesDir, { recursive: true, force: true });
        await fsRetryRm(mp4Path, { force: true });
        await fsRetryRm(manifestPath, { force: true });
      }
    }
    await removeStaleReport(reportPath);

    startedRender = true;
    fs.mkdirSync(framesDir, { recursive: true });
    const spec = {
      irVersion: '1.0', id: `live-biopsy-${runId}`, seed: 17,
      output: { size: [width, height], fps: '24/1', frames: REQUIRED_FRAMES },
      shots: [{ id: 'biopsy', in: 0, out: REQUIRED_FRAMES, backend: 'page', module: 'biopsy.mjs', colorRef: 'linear' }],
    };
    const reg = createRenderBackendRegistry({ builtins: false, backends: [backendFactory({ id: 'page' })] });
    // 直引实现子模块绕开 verbs.mjs -> repro-helper.mjs -> core/api/index/bm25.mjs 传递依赖，
    // 且动态加载避免 --help / 未知参数在无 packages/ 的契约测试沙盒里提前加载 packages/audio。
    const [{ compileFilmIR }, { createOutputSink }, { captureRun }] = await Promise.all([
      import('../../core/kernel/film-ir.mjs'),
      import('../../core/api/stream-sink.mjs'),
      import('../../core/api/run-pipeline.mjs'),
    ]);
    const plan = compileFilmIR(spec, { backends: reg });
    let sink = createOutputSink(plan, { out: mp4Path, ffmpeg: resolvedFfmpeg, ffprobe: resolvedFfprobe, runId });
    try {
      await captureRun(plan, { backendRegistry: reg, runId }, {
        keepPixels: false,
        onOrderedPacket: (packet, context) => sink.writePacket(packet, context),
        onAbort: (reason) => sink?.abort(reason),
      });
      await sink.finish();
      sink = null;
    } catch (renderErr) {
      if (sink) await sink.abort(renderErr);
      throw renderErr;
    }
    const extract = spawnSync(resolvedFfmpeg, ['-hide_banner', '-nostdin', '-v', 'error', '-y', '-i', mp4Path, '-fps_mode', 'passthrough', '-frames:v', String(REQUIRED_FRAMES), '-start_number', '0', path.join(framesDir, `${FRAME_PREFIX}%03d.png`)], { env, encoding: 'utf8', timeout: 30000, windowsHide: true });
    if (extract.error || extract.status !== 0) throw new Error(`ffmpeg 抽帧失败：${extract.error?.message ?? extract.stderr?.trim() ?? extract.status}`);
    fs.writeFileSync(manifestPath, JSON.stringify({ schema: SCHEMA, runId, role: 'candidate', width, height, frames: REQUIRED_FRAMES }, null, 2) + '\n', 'utf8');
    const verdict = evaluateBiopsyArtifacts({ outDir: resolvedOut, expectedWidth: width, expectedHeight: height, expectedFrames: REQUIRED_FRAMES, expectedRunId: runId });
    const reportedFrames = ownsTmp ? verdict.frames.map((f) => ({ ...f, path: null })) : verdict.frames;
    return await finish(verdict.ok ? EXIT_CODE.OK : EXIT_CODE.FAIL, {
      ...verdict,
      frames: reportedFrames,
      ephemeral: ownsTmp,
      renderedFrames: verdict.frames.length,
      mp4Path: ownsTmp ? null : mp4Path,
      writeFailureReport: !verdict.ok,
    });
  } catch (err) {
    // 仅清理本轮真正开始写入后的产物：预检或残留冲突失败严禁删掉用户目录中的已有文件
    if (!ownsTmp && startedRender) {
      for (const [target, recursive] of [[framesDir, true], [mp4Path, false], [manifestPath, false]]) {
        try { await fsRetryRm(target, { recursive, force: true }); } catch { /* ignore */ }
      }
    }
    await removeStaleReport(reportPath);
    const isEnvErr = err?.code === 'ENV_FFMPEG_MISSING' || err?.code === 'ENV_MISSING';
    return await finish(isEnvErr ? EXIT_CODE.ENV : EXIT_CODE.FAIL, {
      ok: false,
      code: isEnvErr ? err.code : 'biopsy.mid-run-error',
      error: err?.message ?? String(err),
      renderedFrames: 0,
      frames: [],
      diffs: [],
      checksTotal: 0,
      checksPassed: 0,
      checksSkipped: 0,
      writeFailureReport: true,
    });
  } finally {
    if (ownsTmp) await fsRetryRm(resolvedOut, { recursive: true, force: true, maxRetries: 5, baseDelayMs: 25 });
  }
}

export const command = defineCommand({
  name: 'ci-biopsy',
  summary: '主干核心渲染链路 4 帧实渲真图业务活检门禁（无 GPU / 无浏览器）',
  usage: ['node tests/qa/live-render-biopsy.mjs [--out <目录>] [--report <文件>] [--size <WxH>] [--clean] [--json]'],
  options: {
    out: { type: 'string', arg: '<目录>', describe: '产物输出目录（不传时使用隔离临时目录并自动清理）' },
    report: { type: 'string', arg: '<文件>', describe: '写出活检 JSON 报告的路径（预检失败时先清陈旧报告）' },
    size: { type: 'string', arg: '<WxH>', describe: '渲染尺寸，偶数 WxH（>=16，默认 64x64）' },
    clean: { type: 'boolean', describe: '清理输出目录中的旧活检产物后重新运行' },
  },
  exitCodes: {
    0: '活检通过',
    1: '活检失败、产物残留、损坏或半途出错',
    2: '用法错误（非法尺寸或空 --out）',
    3: '缺少可用 ffmpeg/ffprobe 或所需 H.264 编码器',
  },
  async run(ctx) {
    if (ctx.opts.out != null && !ctx.opts.out.trim()) {
      await removeStaleReport(ctx.opts.report ?? null);
      throw new CliError('usage.bad-out', '非法输出目录：--out 不能为空字符串', { hint: '省略 --out 使用临时目录，或传入有效目录路径' });
    }
    let size = DEFAULT_BIOPSY_SIZE;
    if (ctx.opts.size != null) {
      const parsed = parseSize(ctx.opts.size);
      if (!parsed) {
        await removeStaleReport(ctx.opts.report ?? null);
        throw new CliError('usage.bad-size', `非法尺寸：${ctx.opts.size}`, { hint: '--size 须写成偶数 WxH（>=16）' });
      }
      size = parsed;
    }
    const res = await runLiveRenderBiopsy({
      outDir: ctx.opts.out ?? undefined,
      reportPath: ctx.opts.report ?? null,
      size,
      clean: Boolean(ctx.opts.clean),
      env: ctx.env,
    });
    if (!ctx.json) {
      ctx.out(`[biopsy] ok=${res.ok} exit=${res.exitCode} frames=${res.renderedFrames}/${res.expectedFrames} checks=${res.checksPassed}/${res.checksTotal} skipped=${res.checksSkipped}${res.error ? ` err=${res.error}` : ''}`);
    }
    if (res.ok) return { exitCode: EXIT_CODE.OK, data: res };
    const code = res.exitCode === EXIT_CODE.ENV ? 'env.missing-media-tools' : (res.code ?? 'failure.biopsy');
    return { exitCode: res.exitCode, data: res, error: new CliError(code, res.error ?? '活检失败', { exitCode: res.exitCode }) };
  },
});

if (isMain(import.meta.url)) {
  runCli(command);
}
