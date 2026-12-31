// E2 音画非对称装配编译器（asymmetric-assembler）：视频流 Closed-GOP 校验 + 严格 `-c:v copy` 拼接 + 逐包 SHA-256 逐位校验；
// 音频 Float32 PCM 帧界对齐 + 2–5ms 升余弦边界平滑 + 切点突变检测 + 单遍 AAC/Opus 编码 + EBU R128 门禁。
// 接口：DEFAULTS、AsymmetricAssemblerError、assembleAsymmetricAV()（详见导出与 tests/production/asymmetric-assembler.test.mjs）。
import { Buffer } from 'node:buffer';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { copyFile, open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, extname, join, resolve } from 'node:path';
import { pid } from 'node:process';
import { atomicTempPath, fsRetryRename, fsRetryRm, isPathInside } from '../../core/foundation/atomic-fs.mjs';

const VIDEO_PARAM_KEYS = Object.freeze([
  'codec_name', 'profile', 'pix_fmt', 'width', 'height',
  'r_frame_rate', 'time_base', 'color_space', 'color_transfer', 'color_primaries',
]);

export const DEFAULTS = Object.freeze({
  sampleRate: 48000, channels: 2, crossfadeMs: 3, minCrossfadeMs: 2, maxCrossfadeMs: 5,
  audioCodec: 'aac', targetLufs: -14.0, lufsTolerance: 1.0, maxTruePeakDbtp: -1.5,
  spliceDeltaThreshold: 0.25, spliceWindowSamples: 16, maxAlignDriftSamples: 2048,
});

export class AsymmetricAssemblerError extends Error {
  constructor(code, message, details = {}) { super(message); this.name = 'AsymmetricAssemblerError'; this.code = code; this.details = details; }
}
const checkAborted = signal => { if (signal?.aborted) throw new AsymmetricAssemblerError('E2_ABORTED', 'Assembly aborted by caller signal'); };

const assertFiniteIn = (val, name, min = -Infinity, max = Infinity, int = false) => {
  if (typeof val !== 'number' || !Number.isFinite(val) || (int && !Number.isInteger(val)) || !(val >= min && val <= max)) {
    throw new AsymmetricAssemblerError('E2_INVALID_INPUT', `Invalid ${name}: expected ${int ? 'integer' : 'finite number'} in [${min}, ${max}], got ${val}`, { name, value: val, min, max });
  }
  return val;
};
const validateNums = specs => { for (const [v, n, min, max, int] of specs) assertFiniteIn(v, n, min, max, int); };

async function spawnBin(bin, args, { onStdout, captureStdout = false, signal } = {}) {
  checkAborted(signal);
  return new Promise((res, rej) => {
    const child = spawn(bin, args, { stdio: ['ignore', (onStdout || captureStdout) ? 'pipe' : 'ignore', 'pipe'], windowsHide: true, signal });
    const out = captureStdout ? [] : null, errChunks = [];
    let errBytes = 0;
    child.stdout?.on('data', c => (onStdout ? onStdout(c) : out?.push(c)));
    child.stderr?.on('data', c => { errChunks.push(c); errBytes += c.length; while (errBytes > 65536 && errChunks.length > 1) errBytes -= errChunks.shift().length; });
    child.on('error', e => rej(signal?.aborted || e.name === 'AbortError'
      ? new AsymmetricAssemblerError('E2_ABORTED', `Process aborted: ${bin}`, { bin })
      : new AsymmetricAssemblerError('E2_PROCESS_FAILED', `${bin} failed: ${e.message}`, { bin })));
    child.on('close', code => {
      if (signal?.aborted) return rej(new AsymmetricAssemblerError('E2_ABORTED', `Process aborted: ${bin}`, { bin }));
      const stderr = Buffer.concat(errChunks).toString('utf8').trim();
      if (code !== 0) return rej(new AsymmetricAssemblerError('E2_PROCESS_FAILED', `${bin} failed (${code}): ${stderr.slice(-400)}`, { bin, exitCode: code, stderr }));
      res({ stdout: out ? Buffer.concat(out).toString('utf8') : '', stderr });
    });
  });
}

export function assertSafePath(filePath, { baseDir = null, allowMissing = false, label = 'path' } = {}) {
  if (typeof filePath !== 'string' || filePath.trim() === '' || filePath.includes('\0')) {
    throw new AsymmetricAssemblerError('E2_PATH_SECURITY', `Invalid ${label}: non-empty path without NUL required`);
  }
  const resolved = resolve(filePath), baseResolved = baseDir !== null && baseDir !== undefined ? resolve(baseDir) : null;
  if (baseResolved) {
    if (!isPathInside(baseResolved, resolved)) throw new AsymmetricAssemblerError('E2_PATH_SECURITY', `Path escapes baseDir for ${label}: ${filePath}`, { filePath, baseDir });
    if (!existsSync(baseResolved)) throw new AsymmetricAssemblerError('E2_PATH_SECURITY', `Missing baseDir for ${label}: ${baseDir}`, { filePath, baseDir });
  }
  const exists = existsSync(resolved);
  if (exists) {
    const st = lstatSync(resolved);
    if (st.isSymbolicLink()) throw new AsymmetricAssemblerError('E2_PATH_SECURITY', `Symlink rejected for ${label}: ${filePath}`, { filePath });
    if (!allowMissing && !st.isFile()) throw new AsymmetricAssemblerError('E2_INPUT_MISSING', `Not a regular file for ${label}: ${filePath}`, { filePath });
  } else if (!allowMissing) {
    throw new AsymmetricAssemblerError('E2_INPUT_MISSING', `Missing input file for ${label}: ${filePath}`, { filePath });
  }
  let nearest = exists ? resolved : null;
  if (!baseResolved || resolved !== baseResolved) {
    for (let cur = dirname(resolved); cur && cur !== dirname(cur); cur = dirname(cur)) {
      if (baseResolved && (cur === baseResolved || !isPathInside(baseResolved, cur))) break;
      if (existsSync(cur)) {
        if (lstatSync(cur).isSymbolicLink()) throw new AsymmetricAssemblerError('E2_PATH_SECURITY', `Symlinked ancestor rejected for ${label}: ${cur}`, { filePath });
        if (!nearest) nearest = cur;
        if (!baseResolved) break;
      }
    }
  }
  if (baseResolved && !isPathInside(realpathSync(baseResolved), realpathSync(nearest ?? baseResolved))) {
    throw new AsymmetricAssemblerError('E2_PATH_SECURITY', `Canonical path escapes baseDir for ${label}: ${filePath}`, { filePath, baseDir });
  }
  return resolved;
}

export function parseRational(s) {
  const m = /^(\d+)(?:\/(\d+))?$/.exec(String(s ?? '').trim());
  if (!m) return null;
  const num = Number(m[1]), den = m[2] ? Number(m[2]) : 1;
  return Number.isSafeInteger(num) && Number.isSafeInteger(den) && num > 0 && den > 0 ? { num, den } : null;
}
export function exactSamplesPerFrame(sampleRate, fpsRatio) {
  const r = typeof fpsRatio === 'string' ? parseRational(fpsRatio) : fpsRatio;
  if (!Number.isSafeInteger(sampleRate) || sampleRate <= 0 || !r) return null;
  const total = BigInt(sampleRate) * BigInt(r.den), num = BigInt(r.num);
  if (total % num !== 0n) return null;
  const q = Number(total / num);
  return Number.isSafeInteger(q) && q > 0 ? q : null;
}
export const buildConcatManifest = entries => `${entries.map(e => `file '${e.path.replace(/\\/g, '/').replace(/'/g, "'\\''")}'\nduration ${e.durationSec.toFixed(6)}`).join('\n')}\n`;
const bsfArgsForCodec = c => (c === 'h264' ? ['-bsf:v', 'h264_mp4toannexb'] : c === 'hevc' ? ['-bsf:v', 'hevc_mp4toannexb'] : []);

function createAnnexBScanner(codec) {
  let carry = Buffer.alloc(0), firstVcl = null, idrCount = 0, openNal;
  const scan = (buf, final) => {
    const limit = final ? buf.length - 3 : buf.length - 4;
    let i = 0;
    for (; i < limit; i++) {
      const is3 = buf[i] === 0 && buf[i + 1] === 0 && buf[i + 2] === 1;
      const is4 = !is3 && i + 3 < buf.length && buf[i] === 0 && buf[i + 1] === 0 && buf[i + 2] === 0 && buf[i + 3] === 1;
      if (!is3 && !is4) continue;
      const start = is3 ? i + 3 : i + 4;
      if (start >= buf.length) break;
      const nal = codec === 'hevc' ? ((buf[start] >> 1) & 0x3f) : (buf[start] & 0x1f);
      if (codec === 'h264') { if (firstVcl === null && nal >= 1 && nal <= 5) firstVcl = nal; if (nal === 5) idrCount++; }
      else { if (nal === 19 || nal === 20) idrCount++; if (openNal === undefined && (nal === 21 || nal === 8 || nal === 9)) openNal = nal; }
      i = start;
    }
    return i;
  };
  return {
    push(chunk) { const buf = carry.length ? Buffer.concat([carry, chunk]) : chunk; carry = buf.subarray(scan(buf, false)); },
    finish() { if (carry.length >= 4) scan(carry, true); carry = Buffer.alloc(0); return { firstVcl, idrCount, openNal }; },
  };
}

export async function probeVideoSegment(filePath, { ffprobeBin = 'ffprobe', ffmpegBin = 'ffmpeg', signal } = {}) {
  let raw;
  try {
    const res = await spawnBin(ffprobeBin, [
      '-v', 'error', '-select_streams', 'v:0', '-show_streams', '-show_packets',
      '-show_entries', 'stream=codec_name,profile,pix_fmt,width,height,r_frame_rate,time_base,color_space,color_transfer,color_primaries:packet=pts,dts,duration,flags',
      '-of', 'json', filePath,
    ], { captureStdout: true, signal });
    raw = JSON.parse(res.stdout);
  } catch (err) {
    if (err instanceof AsymmetricAssemblerError && err.code === 'E2_ABORTED') throw err;
    throw new AsymmetricAssemblerError('E2_PROBE_FAILED', `Failed to probe video segment: ${filePath}`, { filePath, cause: err.message });
  }
  const stream = raw?.streams?.[0], packets = Array.isArray(raw?.packets) ? raw.packets : [];
  if (!stream || packets.length === 0) throw new AsymmetricAssemblerError('E2_PROBE_FAILED', `No video stream/packets: ${filePath}`, { filePath });
  const fpsRatio = parseRational(stream.r_frame_rate), timeBase = parseRational(stream.time_base);
  if (!fpsRatio) throw new AsymmetricAssemblerError('E2_PROBE_FAILED', `Invalid r_frame_rate (${stream.r_frame_rate}): ${filePath}`, { filePath });
  if (!timeBase) throw new AsymmetricAssemblerError('E2_PROBE_FAILED', `Invalid time_base (${stream.time_base}): ${filePath}`, { filePath });
  const fps = fpsRatio.num / fpsRatio.den;

  const videoParams = Object.fromEntries(VIDEO_PARAM_KEYS.map(k => [k, stream[k] ?? 'unknown']));
  const firstFlags = String(packets[0].flags ?? '');
  if (!firstFlags.startsWith('K')) throw new AsymmetricAssemblerError('E2_NOT_CLOSED_GOP', `Segment does not start on keyframe/IDR: ${filePath}`, { filePath, firstFlags });
  let lastKeyframePts = Number(packets[0].pts), keyframeCount = 0;
  const ptsList = [];
  for (let i = 0; i < packets.length; i++) {
    const pts = Number(packets[i].pts), flags = String(packets[i].flags ?? '');
    if (flags.includes('D')) throw new AsymmetricAssemblerError('E2_NOT_CLOSED_GOP', `Discarded packet at ${i}: ${filePath}`, { filePath, index: i });
    if (!Number.isFinite(pts)) throw new AsymmetricAssemblerError('E2_NON_CFR_TIMING', `Missing packet PTS at ${i}: ${filePath}`, { filePath, index: i });
    ptsList.push(pts);
    if (flags.startsWith('K')) { keyframeCount++; lastKeyframePts = pts; }
    else if (Number.isFinite(lastKeyframePts) && pts < lastKeyframePts) {
      throw new AsymmetricAssemblerError('E2_NOT_CLOSED_GOP', `Open-GOP leading B-frame (pts ${pts} < keyframe ${lastKeyframePts}): ${filePath}`, { filePath, index: i, pts, lastKeyframePts });
    }
  }
  const expectedTicks = (timeBase.den * fpsRatio.den) / (timeBase.num * fpsRatio.num), tickTol = Math.max(1, expectedTicks * 0.02);
  ptsList.sort((a, b) => a - b);
  for (let i = 1; i < ptsList.length; i++) {
    const dt = ptsList[i] - ptsList[i - 1];
    if (!(dt > 0) || !(Math.abs(dt - expectedTicks) <= tickTol)) {
      throw new AsymmetricAssemblerError('E2_NON_CFR_TIMING', `Non-CFR frame interval at ${i} (dt=${dt}, expected=${expectedTicks}): ${filePath}`, { filePath, index: i, dt, expectedTicks });
    }
  }
  // Bitstream-level Closed-GOP check: reject H.264 non-IDR I-frames & HEVC CRA/RASL (streamed, O(1) memory).
  if (videoParams.codec_name === 'h264' || videoParams.codec_name === 'hevc') {
    const scanner = createAnnexBScanner(videoParams.codec_name);
    await spawnBin(ffmpegBin, ['-loglevel', 'error', '-i', filePath, '-map', '0:v:0', '-c:v', 'copy', ...bsfArgsForCodec(videoParams.codec_name), '-f', videoParams.codec_name, '-'], { onStdout: c => scanner.push(c), signal });
    const { firstVcl, idrCount, openNal } = scanner.finish();
    if (videoParams.codec_name === 'h264' && (firstVcl !== 5 || idrCount < keyframeCount)) {
      throw new AsymmetricAssemblerError('E2_NOT_CLOSED_GOP', `H.264 Open-GOP (firstVcl=${firstVcl}, idr=${idrCount} < kf=${keyframeCount}): ${filePath}`, { filePath, firstVcl, idrCount, keyframeCount });
    }
    if (videoParams.codec_name === 'hevc' && (openNal !== undefined || idrCount < keyframeCount)) {
      throw new AsymmetricAssemblerError('E2_NOT_CLOSED_GOP', `HEVC Open-GOP (openNal=${openNal}, idr=${idrCount} < kf=${keyframeCount}): ${filePath}`, { filePath, openNal, idrCount, keyframeCount });
    }
  }
  return { videoParams, frameCount: packets.length, fps, fpsRatio, videoDurationSec: (packets.length * fpsRatio.den) / fpsRatio.num, keyframeCount, closedGop: true };
}

export async function hashVideoElementaryStream(filePath, codecName, { ffmpegBin = 'ffmpeg', signal } = {}) {
  const packetHashes = [];
  const hasher = createHash('sha256');
  let rem = '';
  const pushLine = line => {
    const t = line.trim();
    if (!t || t.startsWith('#')) return;
    const h = t.split(',').pop().trim();
    if (packetHashes.length > 0) hasher.update('\n');
    hasher.update(h);
    packetHashes.push(h);
  };
  await spawnBin(ffmpegBin, ['-loglevel', 'error', '-i', filePath, '-map', '0:v:0', '-c:v', 'copy', ...bsfArgsForCodec(codecName), '-f', 'framehash', '-hash', 'sha256', '-'], {
    signal,
    onStdout(chunk) { const lines = (rem + chunk.toString('utf8')).split(/\r?\n/); rem = lines.pop() ?? ''; for (const l of lines) pushLine(l); },
  });
  if (rem) pushLine(rem);
  return { packetCount: packetHashes.length, packetHashes, streamSha256: hasher.digest('hex') };
}
export function applyRaisedCosineCrossfade(segmentsPcm, {
  sampleRate = DEFAULTS.sampleRate, channels = DEFAULTS.channels, crossfadeMs = DEFAULTS.crossfadeMs,
} = {}) {
  if (!Array.isArray(segmentsPcm) || segmentsPcm.length === 0) throw new AsymmetricAssemblerError('E2_INVALID_INPUT', 'segmentsPcm must be a non-empty array');
  validateNums([[sampleRate, 'sampleRate', 1, Infinity, true], [channels, 'channels', 1, Infinity, true], [crossfadeMs, 'crossfadeMs', DEFAULTS.minCrossfadeMs, DEFAULTS.maxCrossfadeMs]]);
  const fadeSamples = Math.round((crossfadeMs / 1000) * sampleRate);
  if (!(fadeSamples >= 1)) throw new AsymmetricAssemblerError('E2_INVALID_INPUT', `crossfadeMs (${crossfadeMs}) yields zero fadeSamples at ${sampleRate} Hz`);
  const segFrames = segmentsPcm.map(s => Math.floor(s.length / channels));
  const totalSamples = segFrames.reduce((a, b) => a + b, 0);
  const out = new Float32Array(totalSamples * channels);
  const spliceOffsets = [], segmentStarts = [];
  if (segmentsPcm.length === 1) { out.set(segmentsPcm[0]); segmentStarts.push(0); return { pcm: out, totalSamples, fadeSamples, spliceOffsets, segmentStarts }; }

  for (let i = 0; i < segFrames.length; i++) {
    if (segFrames[i] < fadeSamples * 2) throw new AsymmetricAssemblerError('E2_AUDIO_FRAME_BOUNDARY', `Segment ${i} too short (${segFrames[i]}) for ${crossfadeMs}ms crossfade`);
  }
  const halfFade = Math.max(1, Math.floor(fadeSamples / 2));
  let writeFrame = 0;
  for (let i = 0; i < segmentsPcm.length; i++) {
    const seg = segmentsPcm[i], frames = segFrames[i];
    segmentStarts.push(writeFrame);
    out.set(seg.subarray(0, frames * channels), writeFrame * channels);
    if (i > 0) {
      spliceOffsets.push(writeFrame);
      for (let n = 0; n < halfFade; n++) {
        const wOut = 0.5 * (1 + Math.cos(Math.PI * ((n + 1) / halfFade)));
        const wIn = 0.5 * (1 - Math.cos(Math.PI * (n / halfFade)));
        const outBase = (writeFrame - halfFade + n) * channels, inBase = (writeFrame + n) * channels;
        for (let c = 0; c < channels; c++) { out[outBase + c] *= wOut; out[inBase + c] *= wIn; }
      }
    }
    writeFrame += frames;
  }
  // Micro fade-out on last 1ms so end boundary is click-free.
  const endFade = Math.min(Math.round(sampleRate * 0.001), writeFrame);
  for (let n = 0; n < endFade; n++) {
    const g = 0.5 * (1 + Math.cos(Math.PI * (n / Math.max(1, endFade - 1))));
    const base = (writeFrame - endFade + n) * channels;
    for (let c = 0; c < channels; c++) out[base + c] *= g;
  }
  return { pcm: out, totalSamples, fadeSamples, spliceOffsets, segmentStarts };
}

export function detectSpliceDiscontinuity(pcm, spliceOffsets, {
  channels = DEFAULTS.channels, windowSamples = DEFAULTS.spliceWindowSamples, threshold = DEFAULTS.spliceDeltaThreshold,
} = {}) {
  validateNums([[channels, 'channels', 1, Infinity, true], [windowSamples, 'windowSamples', 0, Infinity, true], [threshold, 'threshold', 0]]);
  const totalFrames = Math.floor(pcm.length / channels), violations = [];
  const d2At = (f, c) => Math.abs(pcm[f * channels + c] - 2 * pcm[(f - 1) * channels + c] + pcm[(f - 2) * channels + c]);
  let maxDelta = 0;
  for (const center of spliceOffsets) {
    const start = Math.max(2, center - windowSamples), end = Math.min(totalFrames - 1, center + windowSamples);
    let ctxMax = 0, spliceMax = 0, worstFrame = start, worstChannel = 0;
    const scanCtx = (lo, hi) => { for (let f = lo; f <= hi; f++) for (let c = 0; c < channels; c++) { const d = d2At(f, c); if (Number.isFinite(d) && d > ctxMax) ctxMax = d; } };
    scanCtx(Math.max(2, start - 64), start - 1);
    scanCtx(end + 1, Math.min(totalFrames - 1, end + 64));
    const limit = Math.max(threshold, ctxMax * 1.5 + 0.02);
    for (let f = start; f <= end; f++) for (let c = 0; c < channels; c++) {
      const d = d2At(f, c);
      if (!Number.isFinite(d)) { spliceMax = Infinity; worstFrame = f; worstChannel = c; break; }
      if (d > spliceMax) { spliceMax = d; worstFrame = f; worstChannel = c; }
    }
    if (!Number.isFinite(spliceMax) || spliceMax > maxDelta) maxDelta = spliceMax;
    if (!(spliceMax <= limit)) violations.push({ center, worstFrame, worstChannel, delta: Number.isFinite(spliceMax) ? Number(spliceMax.toFixed(6)) : spliceMax, threshold: Number(limit.toFixed(6)) });
  }
  return { ok: violations.length === 0, maxDelta: Number.isFinite(maxDelta) ? Number(maxDelta.toFixed(6)) : maxDelta, threshold, spliceCount: spliceOffsets.length, violations };
}
async function writeFloat32Wav(filePath, pcm, sampleRate, channels) {
  const bytes = pcm.byteLength, hdr = Buffer.alloc(44);
  hdr.write('RIFF', 0); hdr.writeUInt32LE(36 + bytes, 4); hdr.write('WAVE', 8);
  hdr.write('fmt ', 12); hdr.writeUInt32LE(16, 16); hdr.writeUInt16LE(3, 20);
  hdr.writeUInt16LE(channels, 22); hdr.writeUInt32LE(sampleRate, 24);
  hdr.writeUInt32LE(sampleRate * channels * 4, 28); hdr.writeUInt16LE(channels * 4, 32); hdr.writeUInt16LE(32, 34);
  hdr.write('data', 36); hdr.writeUInt32LE(bytes, 40);
  const fh = await open(filePath, 'w');
  try {
    await fh.write(hdr);
    const view = Buffer.from(pcm.buffer, pcm.byteOffset, bytes);
    for (let off = 0; off < view.length; ) off += (await fh.write(view, off, Math.min(16 * 1024 * 1024, view.length - off))).bytesWritten;
  } finally { await fh.close(); }
}

export async function publishFileAtomic(srcPath, destPath, { renameFn = fsRetryRename, copyFn = copyFile, rmFn = fsRetryRm, signal } = {}) {
  mkdirSync(dirname(destPath), { recursive: true });
  try { await renameFn(srcPath, destPath, { signal }); } catch (err) {
    if (signal?.aborted || err?.name === 'AbortError') throw new AsymmetricAssemblerError('E2_ABORTED', 'Assembly aborted by caller signal');
    if (err?.code !== 'EXDEV') throw err;
    const stageTemp = atomicTempPath(destPath);
    try { await copyFn(srcPath, stageTemp); await renameFn(stageTemp, destPath, { signal }); } catch (copyErr) {
      await rmFn(stageTemp, { force: true }).catch(() => {});
      if (signal?.aborted || copyErr?.name === 'AbortError') throw new AsymmetricAssemblerError('E2_ABORTED', 'Assembly aborted by caller signal');
      throw copyErr;
    }
  }
}
export async function measureLoudness(filePath, { ffmpegBin = 'ffmpeg', ownWav = false, signal } = {}) {
  const { stderr } = await spawnBin(ffmpegBin, ['-hide_banner', '-nostats', ...(ownWav ? ['-f', 'wav'] : []), '-i', filePath, '-vn', '-af', 'ebur128=peak=true:framelog=quiet', '-f', 'null', '-'], { signal });
  let integratedLufs = null, truePeakDbtp = null, lra = null;
  for (const line of stderr.split(/\r?\n/)) {
    const t = line.trim().split(/\s+/);
    if (t[0] === 'I:') integratedLufs = Number(t[1]);
    else if (t[0] === 'Peak:') truePeakDbtp = Number(t[1]);
    else if (t[0] === 'LRA:') lra = Number(t[1]);
  }
  if (!Number.isFinite(integratedLufs) || !Number.isFinite(truePeakDbtp)) throw new AsymmetricAssemblerError('E2_LOUDNESS_OUT_OF_SPEC', `Unable to measure EBU R128 loudness: ${filePath}`, { filePath, integratedLufs, truePeakDbtp });
  return { integratedLufs, truePeakDbtp, lra };
}
export async function verifyLoudness(filePath, { targetLufs = DEFAULTS.targetLufs, lufsTolerance = DEFAULTS.lufsTolerance, maxTruePeakDbtp = DEFAULTS.maxTruePeakDbtp, ffmpegBin = 'ffmpeg', signal } = {}) {
  validateNums([[targetLufs, 'targetLufs'], [lufsTolerance, 'lufsTolerance', 0], [maxTruePeakDbtp, 'maxTruePeakDbtp']]);
  const m = await measureLoudness(filePath, { ffmpegBin, signal });
  if (!Number.isFinite(m.integratedLufs) || !Number.isFinite(m.truePeakDbtp) || !(Math.abs(m.integratedLufs - targetLufs) <= lufsTolerance) || !(m.truePeakDbtp <= maxTruePeakDbtp)) {
    throw new AsymmetricAssemblerError('E2_LOUDNESS_OUT_OF_SPEC', `EBU R128 out of spec: I=${m.integratedLufs} LUFS (target ${targetLufs}±${lufsTolerance}), TP=${m.truePeakDbtp} dBTP (max ${maxTruePeakDbtp})`, { ...m, targetLufs, lufsTolerance, maxTruePeakDbtp });
  }
  return { ok: true, ...m, targetLufs, lufsTolerance, maxTruePeakDbtp };
}
export async function assembleAsymmetricAV(options = {}) {
  const {
    segments, outputPath, baseDir = null, audioCodec = DEFAULTS.audioCodec, audioBitrate = audioCodec === 'opus' ? '192k' : '256k',
    sampleRate = DEFAULTS.sampleRate, channels = DEFAULTS.channels, crossfadeMs = DEFAULTS.crossfadeMs,
    targetLufs = DEFAULTS.targetLufs, lufsTolerance = DEFAULTS.lufsTolerance, maxTruePeakDbtp = DEFAULTS.maxTruePeakDbtp,
    spliceDeltaThreshold = DEFAULTS.spliceDeltaThreshold, spliceWindowSamples = DEFAULTS.spliceWindowSamples,
    strictExactSamples = false, maxAlignDriftSamples = strictExactSamples ? 0 : DEFAULTS.maxAlignDriftSamples,
    ffmpegBin = 'ffmpeg', ffprobeBin = 'ffprobe', signal,
  } = options;
  checkAborted(signal);
  if (!Array.isArray(segments) || segments.length === 0) throw new AsymmetricAssemblerError('E2_INVALID_INPUT', 'segments must be a non-empty array');
  if (audioCodec !== 'aac' && audioCodec !== 'opus') throw new AsymmetricAssemblerError('E2_INVALID_INPUT', `Unsupported audioCodec: ${audioCodec}`);
  validateNums([
    [sampleRate, 'sampleRate', 1, Infinity, true], [channels, 'channels', 1, Infinity, true], [crossfadeMs, 'crossfadeMs', DEFAULTS.minCrossfadeMs, DEFAULTS.maxCrossfadeMs],
    [targetLufs, 'targetLufs'], [lufsTolerance, 'lufsTolerance', 0], [maxTruePeakDbtp, 'maxTruePeakDbtp'],
    [spliceDeltaThreshold, 'spliceDeltaThreshold', 0], [spliceWindowSamples, 'spliceWindowSamples', 0, Infinity, true], [maxAlignDriftSamples, 'maxAlignDriftSamples', 0, Infinity, true],
  ]);
  const safeOut = assertSafePath(outputPath, { baseDir, allowMissing: true, label: 'outputPath' });
  const normalizedSegs = segments.map((s, idx) => {
    const obj = typeof s === 'string' ? { path: s } : s;
    if (!obj || typeof obj.path !== 'string') throw new AsymmetricAssemblerError('E2_INVALID_INPUT', `Segment ${idx} missing path`);
    const safePath = assertSafePath(obj.path, { baseDir, label: `segments[${idx}].path` });
    const safeAudio = obj.audioPath ? assertSafePath(obj.audioPath, { baseDir, label: `segments[${idx}].audioPath` }) : safePath;
    if (obj.audioOffsetSamples !== undefined && (!Number.isInteger(obj.audioOffsetSamples) || obj.audioOffsetSamples < 0)) throw new AsymmetricAssemblerError('E2_AUDIO_FRAME_BOUNDARY', `Segment ${idx} audioOffsetSamples must be a non-negative integer`);
    if (obj.expectedAudioSamples !== undefined) assertFiniteIn(obj.expectedAudioSamples, 'expectedAudioSamples', 1, Infinity, true);
    return { ...obj, path: safePath, audioPath: safeAudio, unmodified: obj.unmodified !== false };
  });

  // 1. Probe all video segments: Closed-GOP + identical coding params (including time_base).
  const probed = [];
  for (let i = 0; i < normalizedSegs.length; i++) {
    const info = await probeVideoSegment(normalizedSegs[i].path, { ffprobeBin, ffmpegBin, signal });
    if (i > 0) for (const k of VIDEO_PARAM_KEYS) if (info.videoParams[k] !== probed[0].videoParams[k]) {
      throw new AsymmetricAssemblerError('E2_VIDEO_PARAM_MISMATCH', `Segment ${i} '${k}' mismatch: ${info.videoParams[k]} !== ${probed[0].videoParams[k]}`, { index: i, key: k, expected: probed[0].videoParams[k], actual: info.videoParams[k] });
    }
    probed.push(info);
  }
  const fps = probed[0].fps, samplesPerFrame = exactSamplesPerFrame(sampleRate, probed[0].fpsRatio);
  if (samplesPerFrame === null) throw new AsymmetricAssemblerError('E2_AUDIO_FRAME_BOUNDARY', `Non-integer samplesPerFrame (${sampleRate} * ${probed[0].fpsRatio.den} / ${probed[0].fpsRatio.num})`, { sampleRate, fpsRatio: probed[0].fpsRatio });
  const codecName = probed[0].videoParams.codec_name, preHashes = [];
  for (let i = 0; i < normalizedSegs.length; i++) {
    const h = await hashVideoElementaryStream(normalizedSegs[i].path, codecName, { ffmpegBin, signal });
    if (normalizedSegs[i].expectedVideoSha256 && h.streamSha256 !== normalizedSegs[i].expectedVideoSha256) {
      throw new AsymmetricAssemblerError('E2_VIDEO_SHA256_MISMATCH', `Segment ${i} pre-concat video SHA-256 mismatch`, { index: i, expected: normalizedSegs[i].expectedVideoSha256, actual: h.streamSha256 });
    }
    preHashes.push(h);
  }
  const workDir = mkdtempSync(join(tmpdir(), `beiming-e2-${pid}-`));
  const outExt = extname(safeOut) || (audioCodec === 'opus' ? '.mkv' : '.mp4'), partialOut = join(workDir, `partial-${pid}${outExt}`);
  try {
    // 3. Extract video-only intermediate streams (-c:v copy -an) & concat with video-derived durations.
    const videoOnlySegs = [];
    for (let i = 0; i < normalizedSegs.length; i++) {
      const vPath = join(workDir, `v-${i}.mp4`);
      await spawnBin(ffmpegBin, ['-y', '-loglevel', 'error', '-i', normalizedSegs[i].path, '-map', '0:v:0', '-c:v', 'copy', '-an', vPath], { signal });
      videoOnlySegs.push({ path: vPath, durationSec: probed[i].videoDurationSec });
    }
    const concatList = join(workDir, 'concat.txt'), concatVideo = join(workDir, 'video-copy.mp4');
    writeFileSync(concatList, buildConcatManifest(videoOnlySegs), 'utf8');
    await spawnBin(ffmpegBin, ['-y', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', concatList, '-map', '0:v:0', '-c:v', 'copy', '-an', concatVideo], { signal });
    for (const v of videoOnlySegs) await fsRetryRm(v.path, { force: true });

    // 4. Audio layer: spool Float32 PCM to temp file (no 64 MiB limit), frame-boundary align, crossfade.
    const pcmSegments = [], bytesPerFrame = channels * 4;
    for (let i = 0; i < normalizedSegs.length; i++) {
      const seg = normalizedSegs[i], pcmFile = join(workDir, `seg-${i}.f32`);
      await spawnBin(ffmpegBin, ['-y', '-loglevel', 'error', '-i', seg.audioPath, '-vn', '-ar', String(sampleRate), '-ac', String(channels), '-f', 'f32le', '-c:a', 'pcm_f32le', pcmFile], { signal });
      const off = seg.audioOffsetSamples ?? 0, avail = Math.floor(statSync(pcmFile).size / bytesPerFrame) - off;
      const expected = seg.expectedAudioSamples ?? (probed[i].frameCount * samplesPerFrame);
      if (!Number.isInteger(expected) || !(expected > 0) || !(avail > 0) || !(Math.abs(avail - expected) <= maxAlignDriftSamples)) {
        throw new AsymmetricAssemblerError('E2_AUDIO_FRAME_BOUNDARY', `Segment ${i} audio frame mismatch (avail=${avail}, expected=${expected}, maxDrift=${maxAlignDriftSamples})`, { index: i, avail, expected, maxAlignDriftSamples });
      }
      const aligned = new Float32Array(expected * channels), copyFrames = Math.min(avail, expected), fh = await open(pcmFile, 'r');
      try {
        const dst = Buffer.from(aligned.buffer, aligned.byteOffset, copyFrames * bytesPerFrame);
        for (let pos = 0; pos < dst.length; ) { const r = await fh.read(dst, pos, dst.length - pos, off * bytesPerFrame + pos); if (!r.bytesRead) break; pos += r.bytesRead; }
      } finally { await fh.close(); }
      await fsRetryRm(pcmFile, { force: true });
      pcmSegments.push(aligned);
    }
    const assembled = applyRaisedCosineCrossfade(pcmSegments, { sampleRate, channels, crossfadeMs });
    const spliceCheck = detectSpliceDiscontinuity(assembled.pcm, assembled.spliceOffsets, { channels, windowSamples: Math.max(spliceWindowSamples, assembled.fadeSamples), threshold: spliceDeltaThreshold });
    if (!spliceCheck.ok) throw new AsymmetricAssemblerError('E2_AUDIO_SPLICE_DISCONTINUITY', `Splice discontinuity (maxDelta=${spliceCheck.maxDelta} > ${spliceDeltaThreshold})`, spliceCheck);

    // 5. EBU R128 loudness calibration + single-pass AAC/Opus encode.
    const wavPath = join(workDir, 'assembled.wav');
    await writeFloat32Wav(wavPath, assembled.pcm, sampleRate, channels);
    const rawLoud = await measureLoudness(wavPath, { ffmpegBin, ownWav: true, signal });
    if (!(rawLoud.integratedLufs > -69)) throw new AsymmetricAssemblerError('E2_LOUDNESS_OUT_OF_SPEC', `Audio effectively silent (${rawLoud.integratedLufs} LUFS)`);
    const encAudio = join(workDir, `encoded.${audioCodec === 'opus' ? 'opus' : 'm4a'}`);
    const codecArgs = audioCodec === 'opus' ? ['-c:a', 'libopus', '-b:a', audioBitrate, '-vbr', 'on'] : ['-c:a', 'aac', '-b:a', audioBitrate];
    let gainDb = targetLufs - rawLoud.integratedLufs, lim = Math.max(0.0625, Math.min(0.84, 10 ** ((maxTruePeakDbtp - 0.3) / 20)));
    for (let pass = 0; pass < 3; pass++) {
      const af = `aresample=async=1:first_pts=0,volume=${gainDb.toFixed(2)}dB,aresample=192000,alimiter=limit=${lim.toFixed(4)}:attack=1:release=60:level=0:latency=1,aresample=${sampleRate}`;
      await spawnBin(ffmpegBin, ['-y', '-loglevel', 'error', '-f', 'wav', '-i', wavPath, '-af', af, ...codecArgs, encAudio], { signal });
      const m = await measureLoudness(encAudio, { ffmpegBin, signal });
      const okI = Number.isFinite(m.integratedLufs) && Math.abs(m.integratedLufs - targetLufs) <= Math.min(0.3, lufsTolerance);
      const okP = Number.isFinite(m.truePeakDbtp) && m.truePeakDbtp <= maxTruePeakDbtp;
      if (okI && okP) break;
      if (!okP) lim = Math.max(0.0625, lim * 10 ** (-(m.truePeakDbtp - (maxTruePeakDbtp - 0.2)) / 20));
      if (!okI) gainDb += targetLufs - m.integratedLufs;
    }

    // 6. Mux video (-c:v copy) + encoded audio (-c:a copy) into partial output.
    const movFlags = outExt.toLowerCase() === '.mp4' ? ['-movflags', '+faststart'] : [];
    await spawnBin(ffmpegBin, ['-y', '-loglevel', 'error', '-i', concatVideo, '-i', encAudio, '-map', '0:v:0', '-map', '1:a:0', '-c:v', 'copy', '-c:a', 'copy', ...movFlags, partialOut], { signal });

    // 7. Post-mux bit-exact video SHA-256 + EBU R128 loudness gate.
    const postHash = await hashVideoElementaryStream(partialOut, codecName, { ffmpegBin, signal }), segmentReports = [];
    for (let i = 0, cursor = 0; i < normalizedSegs.length; i++) {
      const count = preHashes[i].packetCount, slice = postHash.packetHashes.slice(cursor, cursor + count);
      cursor += count;
      const postSha256 = createHash('sha256').update(slice.join('\n')).digest('hex'), bitExact = slice.length === count && postSha256 === preHashes[i].streamSha256;
      if (normalizedSegs[i].unmodified && !bitExact) throw new AsymmetricAssemblerError('E2_VIDEO_SHA256_MISMATCH', `Post-concat SHA-256 mismatch on unmodified segment ${i}`, { index: i, expected: preHashes[i].streamSha256, actual: postSha256 });
      segmentReports.push({ index: i, path: normalizedSegs[i].path, packetCount: count, preSha256: preHashes[i].streamSha256, postSha256, bitExact, unmodified: normalizedSegs[i].unmodified });
    }
    const loudness = await verifyLoudness(partialOut, { targetLufs, lufsTolerance, maxTruePeakDbtp, ffmpegBin, signal });
    await publishFileAtomic(partialOut, safeOut, { signal });
    return {
      ok: true, outputPath: safeOut, audioCodec,
      videoVerification: { sampleDenominator: normalizedSegs.length, totalPackets: postHash.packetCount, allBitExact: segmentReports.every(r => r.bitExact), closedGopVerified: true, codecParams: probed[0].videoParams, segments: segmentReports },
      audioVerification: { sampleRate, channels, fps, samplesPerFrame, crossfadeMs, fadeSamples: assembled.fadeSamples, totalSamples: assembled.totalSamples, segmentStarts: assembled.segmentStarts, spliceCheck, loudness },
    };
  } finally { await fsRetryRm(workDir, { recursive: true, force: true }); }
}
