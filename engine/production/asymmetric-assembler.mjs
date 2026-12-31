// E2 音画非对称装配编译器（asymmetric-assembler）：视频流 Closed-GOP 校验 + 严格 `-c:v copy` 拼接 + 逐包 SHA-256 逐位校验；
// 音频 Float32 PCM 帧界对齐 + 2–5ms 升余弦交叉淡化 + 切点突变检测 + 单遍 AAC/Opus 编码 + EBU R128 门禁。
// 接口：DEFAULTS、AsymmetricAssemblerError、assembleTimeline()（详见文件内导出与 tests/production/asymmetric-assembler.test.mjs）。
import { Buffer } from 'node:buffer';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { pid } from 'node:process';
import { promisify } from 'node:util';
import { fsRetryRename, fsRetryRm } from '../../core/foundation/atomic-fs.mjs';

const execFileAsync = promisify(execFile);
const MAX_BUFFER = 64 * 1024 * 1024;
const VIDEO_PARAM_KEYS = Object.freeze([
  'codec_name', 'profile', 'pix_fmt', 'width', 'height',
  'r_frame_rate', 'color_space', 'color_transfer', 'color_primaries',
]);

export const DEFAULTS = Object.freeze({
  sampleRate: 48000, channels: 2, crossfadeMs: 3, minCrossfadeMs: 2, maxCrossfadeMs: 5,
  audioCodec: 'aac', targetLufs: -14.0, lufsTolerance: 1.0, maxTruePeakDbtp: -1.5,
  spliceDeltaThreshold: 0.25, spliceWindowSamples: 16, maxAlignDriftSamples: 2048,
});

export class AsymmetricAssemblerError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'AsymmetricAssemblerError';
    this.code = code;
    this.details = details;
  }
}

const checkAborted = signal => {
  if (signal?.aborted) throw new AsymmetricAssemblerError('E2_ABORTED', 'Assembly aborted by caller signal');
};

async function runBin(bin, args, { encoding = 'utf8', signal } = {}) {
  checkAborted(signal);
  try {
    return await execFileAsync(bin, args, { encoding, maxBuffer: MAX_BUFFER, signal });
  } catch (err) {
    if (signal?.aborted || err.name === 'AbortError') {
      throw new AsymmetricAssemblerError('E2_ABORTED', `Process aborted: ${bin}`, { bin });
    }
    const stderr = typeof err.stderr === 'string'
      ? err.stderr.trim()
      : Buffer.isBuffer(err.stderr) ? err.stderr.toString('utf8').trim() : '';
    throw new AsymmetricAssemblerError('E2_PROCESS_FAILED', `${bin} failed (${err.code ?? 'err'}): ${stderr.slice(-400) || err.message}`, { bin, exitCode: err.code, stderr });
  }
}

export function assertSafePath(filePath, { baseDir = null, allowMissing = false, label = 'path' } = {}) {
  if (typeof filePath !== 'string' || filePath.trim() === '' || filePath.includes('\0')) {
    throw new AsymmetricAssemblerError('E2_PATH_SECURITY', `Invalid ${label}: non-empty path without NUL required`);
  }
  const resolved = resolve(filePath);
  if (baseDir !== null && baseDir !== undefined) {
    const rel = relative(resolve(baseDir), resolved);
    if (rel === '..' || rel.startsWith('..\\') || rel.startsWith('../') || isAbsolute(rel)) {
      throw new AsymmetricAssemblerError('E2_PATH_SECURITY', `Path escapes baseDir for ${label}: ${filePath}`, { filePath, baseDir });
    }
  }
  if (existsSync(resolved)) {
    const st = lstatSync(resolved);
    if (st.isSymbolicLink()) throw new AsymmetricAssemblerError('E2_PATH_SECURITY', `Symlink rejected for ${label}: ${filePath}`, { filePath });
    if (!allowMissing && !st.isFile()) throw new AsymmetricAssemblerError('E2_INPUT_MISSING', `Not a regular file for ${label}: ${filePath}`, { filePath });
  } else if (!allowMissing) {
    throw new AsymmetricAssemblerError('E2_INPUT_MISSING', `Missing input file for ${label}: ${filePath}`, { filePath });
  } else {
    let cur = dirname(resolved);
    while (cur && cur !== dirname(cur)) {
      if (existsSync(cur)) {
        if (lstatSync(cur).isSymbolicLink()) throw new AsymmetricAssemblerError('E2_PATH_SECURITY', `Symlinked parent rejected for ${label}: ${cur}`, { filePath });
        break;
      }
      cur = dirname(cur);
    }
  }
  return resolved;
}

const parseFrameRate = s => {
  const m = /^(\d+)(?:\/(\d+))?$/.exec(String(s ?? '').trim());
  if (!m) return NaN;
  const den = m[2] ? Number(m[2]) : 1;
  return den > 0 ? Number(m[1]) / den : NaN;
};

const bsfArgsForCodec = c => (c === 'h264' ? ['-bsf:v', 'h264_mp4toannexb'] : c === 'hevc' ? ['-bsf:v', 'hevc_mp4toannexb'] : []);

function scanAnnexBNals(buf, codec) {
  const nals = [];
  for (let i = 0; i < buf.length - 4; i++) {
    if (buf[i] === 0 && buf[i + 1] === 0 && (buf[i + 2] === 1 || (buf[i + 2] === 0 && buf[i + 3] === 1))) {
      const start = buf[i + 2] === 1 ? i + 3 : i + 4;
      nals.push(codec === 'hevc' ? ((buf[start] >> 1) & 0x3f) : (buf[start] & 0x1f));
      i = start;
    }
  }
  return nals;
}

export async function probeVideoSegment(filePath, { ffprobeBin = 'ffprobe', ffmpegBin = 'ffmpeg', signal } = {}) {
  let raw;
  try {
    const res = await runBin(ffprobeBin, [
      '-v', 'error', '-select_streams', 'v:0', '-show_streams', '-show_packets',
      '-show_entries', 'stream=codec_name,profile,pix_fmt,width,height,r_frame_rate,color_space,color_transfer,color_primaries:packet=pts,dts,flags',
      '-of', 'json', filePath,
    ], { signal });
    raw = JSON.parse(res.stdout);
  } catch (err) {
    if (err instanceof AsymmetricAssemblerError && err.code === 'E2_ABORTED') throw err;
    throw new AsymmetricAssemblerError('E2_PROBE_FAILED', `Failed to probe video segment: ${filePath}`, { filePath, cause: err.message });
  }
  const stream = raw?.streams?.[0];
  const packets = Array.isArray(raw?.packets) ? raw.packets : [];
  if (!stream || packets.length === 0) throw new AsymmetricAssemblerError('E2_PROBE_FAILED', `No video stream/packets: ${filePath}`, { filePath });
  const fps = parseFrameRate(stream.r_frame_rate);
  if (!(fps > 0)) throw new AsymmetricAssemblerError('E2_PROBE_FAILED', `Invalid r_frame_rate (${stream.r_frame_rate}): ${filePath}`, { filePath });

  const videoParams = Object.fromEntries(VIDEO_PARAM_KEYS.map(k => [k, stream[k] ?? 'unknown']));
  const firstFlags = String(packets[0].flags ?? '');
  if (!firstFlags.startsWith('K')) {
    throw new AsymmetricAssemblerError('E2_NOT_CLOSED_GOP', `Segment does not start on keyframe/IDR: ${filePath}`, { filePath, firstFlags });
  }
  let lastKeyframePts = Number(packets[0].pts);
  let keyframeCount = 0;
  for (let i = 0; i < packets.length; i++) {
    const pts = Number(packets[i].pts);
    const flags = String(packets[i].flags ?? '');
    if (flags.includes('D')) throw new AsymmetricAssemblerError('E2_NOT_CLOSED_GOP', `Discarded packet at ${i}: ${filePath}`, { filePath, index: i });
    if (flags.startsWith('K')) { keyframeCount++; lastKeyframePts = pts; }
    else if (Number.isFinite(pts) && Number.isFinite(lastKeyframePts) && pts < lastKeyframePts) {
      throw new AsymmetricAssemblerError('E2_NOT_CLOSED_GOP', `Open-GOP leading B-frame (pts ${pts} < keyframe ${lastKeyframePts}): ${filePath}`, { filePath, index: i, pts, lastKeyframePts });
    }
  }
  // Bitstream-level Closed-GOP check: reject H.264 non-IDR I-frames & HEVC CRA/RASL.
  if (videoParams.codec_name === 'h264' || videoParams.codec_name === 'hevc') {
    const { stdout } = await runBin(ffmpegBin, [
      '-loglevel', 'error', '-i', filePath, '-map', '0:v:0', '-c:v', 'copy',
      ...bsfArgsForCodec(videoParams.codec_name), '-f', videoParams.codec_name, '-',
    ], { encoding: 'buffer', signal });
    const nals = scanAnnexBNals(stdout, videoParams.codec_name);
    if (videoParams.codec_name === 'h264') {
      const firstVcl = nals.find(n => n >= 1 && n <= 5);
      const idrCount = nals.filter(n => n === 5).length;
      if (firstVcl !== 5 || idrCount < keyframeCount) {
        throw new AsymmetricAssemblerError('E2_NOT_CLOSED_GOP', `H.264 Open-GOP (firstVcl=${firstVcl}, idr=${idrCount} < kf=${keyframeCount}): ${filePath}`, { filePath, firstVcl, idrCount, keyframeCount });
      }
    } else {
      const idrCount = nals.filter(n => n === 19 || n === 20).length;
      const openNal = nals.find(n => n === 21 || n === 8 || n === 9);
      if (openNal !== undefined || idrCount < keyframeCount) {
        throw new AsymmetricAssemblerError('E2_NOT_CLOSED_GOP', `HEVC Open-GOP (openNal=${openNal}, idr=${idrCount} < kf=${keyframeCount}): ${filePath}`, { filePath, openNal, idrCount, keyframeCount });
      }
    }
  }
  return { videoParams, frameCount: packets.length, fps, keyframeCount, closedGop: true };
}

export async function hashVideoElementaryStream(filePath, codecName, { ffmpegBin = 'ffmpeg', signal } = {}) {
  const { stdout } = await runBin(ffmpegBin, [
    '-loglevel', 'error', '-i', filePath, '-map', '0:v:0', '-c:v', 'copy',
    ...bsfArgsForCodec(codecName), '-f', 'framehash', '-hash', 'sha256', '-',
  ], { signal });
  const packetHashes = stdout.split(/\r?\n/).filter(l => l.trim() && !l.startsWith('#')).map(l => l.split(',').pop().trim());
  const streamSha256 = createHash('sha256').update(packetHashes.join('\n')).digest('hex');
  return { packetCount: packetHashes.length, packetHashes, streamSha256 };
}

export function applyRaisedCosineCrossfade(segmentsPcm, {
  sampleRate = DEFAULTS.sampleRate, channels = DEFAULTS.channels, crossfadeMs = DEFAULTS.crossfadeMs,
} = {}) {
  if (!Array.isArray(segmentsPcm) || segmentsPcm.length === 0) {
    throw new AsymmetricAssemblerError('E2_INVALID_INPUT', 'segmentsPcm must be a non-empty array');
  }
  if (crossfadeMs < DEFAULTS.minCrossfadeMs || crossfadeMs > DEFAULTS.maxCrossfadeMs) {
    throw new AsymmetricAssemblerError('E2_INVALID_INPUT', `crossfadeMs must be in [${DEFAULTS.minCrossfadeMs}, ${DEFAULTS.maxCrossfadeMs}], got ${crossfadeMs}`);
  }
  const fadeSamples = Math.round((crossfadeMs / 1000) * sampleRate);
  const segFrames = segmentsPcm.map(s => Math.floor(s.length / channels));
  const totalSamples = segFrames.reduce((a, b) => a + b, 0);
  const out = new Float32Array(totalSamples * channels);
  const spliceOffsets = [];
  if (segmentsPcm.length === 1) { out.set(segmentsPcm[0]); return { pcm: out, totalSamples, fadeSamples, spliceOffsets }; }

  for (let i = 0; i < segFrames.length; i++) {
    if (segFrames[i] < fadeSamples * 2) {
      throw new AsymmetricAssemblerError('E2_AUDIO_FRAME_BOUNDARY', `Segment ${i} too short (${segFrames[i]}) for ${crossfadeMs}ms crossfade`);
    }
  }
  let writeFrame = 0;
  for (let i = 0; i < segmentsPcm.length; i++) {
    const seg = segmentsPcm[i];
    const frames = segFrames[i];
    if (i === 0) { out.set(seg.subarray(0, frames * channels), 0); writeFrame = frames; continue; }
    const overlapStart = writeFrame - fadeSamples;
    spliceOffsets.push(overlapStart + Math.floor(fadeSamples / 2));
    for (let n = 0; n < fadeSamples; n++) {
      const t = fadeSamples > 1 ? n / (fadeSamples - 1) : 1;
      const wOut = 0.5 * (1 + Math.cos(Math.PI * t));
      const wIn = 0.5 * (1 - Math.cos(Math.PI * t));
      const dst = (overlapStart + n) * channels;
      const src = n * channels;
      for (let c = 0; c < channels; c++) out[dst + c] = out[dst + c] * wOut + seg[src + c] * wIn;
    }
    out.set(seg.subarray(fadeSamples * channels, frames * channels), writeFrame * channels);
    writeFrame += frames - fadeSamples;
  }
  // Micro fade-out on last 1ms before trailing zero-pad so end boundary is click-free.
  const endFade = Math.min(Math.round(sampleRate * 0.001), writeFrame);
  for (let n = 0; n < endFade; n++) {
    const g = 0.5 * (1 + Math.cos(Math.PI * (n / Math.max(1, endFade - 1))));
    const base = (writeFrame - endFade + n) * channels;
    for (let c = 0; c < channels; c++) out[base + c] *= g;
  }
  return { pcm: out, totalSamples, fadeSamples, spliceOffsets };
}

export function detectSpliceDiscontinuity(pcm, spliceOffsets, {
  channels = DEFAULTS.channels, windowSamples = DEFAULTS.spliceWindowSamples, threshold = DEFAULTS.spliceDeltaThreshold,
} = {}) {
  const totalFrames = Math.floor(pcm.length / channels);
  let maxDelta = 0;
  const violations = [];
  for (const center of spliceOffsets) {
    const start = Math.max(1, center - windowSamples);
    const end = Math.min(totalFrames - 1, center + windowSamples);
    let spliceMax = 0, worstFrame = start, worstChannel = 0;
    for (let f = start; f <= end; f++) {
      for (let c = 0; c < channels; c++) {
        const d = Math.abs(pcm[f * channels + c] - pcm[(f - 1) * channels + c]);
        if (d > spliceMax) { spliceMax = d; worstFrame = f; worstChannel = c; }
      }
    }
    if (spliceMax > maxDelta) maxDelta = spliceMax;
    if (spliceMax > threshold) violations.push({ center, worstFrame, worstChannel, delta: Number(spliceMax.toFixed(6)), threshold });
  }
  return { ok: violations.length === 0, maxDelta: Number(maxDelta.toFixed(6)), threshold, spliceCount: spliceOffsets.length, violations };
}

function writeFloat32Wav(filePath, pcm, sampleRate, channels) {
  const bytes = pcm.byteLength;
  const hdr = Buffer.alloc(44);
  hdr.write('RIFF', 0); hdr.writeUInt32LE(36 + bytes, 4); hdr.write('WAVE', 8);
  hdr.write('fmt ', 12); hdr.writeUInt32LE(16, 16); hdr.writeUInt16LE(3, 20);
  hdr.writeUInt16LE(channels, 22); hdr.writeUInt32LE(sampleRate, 24);
  hdr.writeUInt32LE(sampleRate * channels * 4, 28); hdr.writeUInt16LE(channels * 4, 32); hdr.writeUInt16LE(32, 34);
  hdr.write('data', 36); hdr.writeUInt32LE(bytes, 40);
  writeFileSync(filePath, Buffer.concat([hdr, Buffer.from(pcm.buffer, pcm.byteOffset, bytes)]));
}

export async function measureLoudness(filePath, { ffmpegBin = 'ffmpeg', ownWav = false, signal } = {}) {
  const { stderr } = await runBin(ffmpegBin, [
    '-hide_banner', '-nostats', ...(ownWav ? ['-f', 'wav'] : []),
    '-i', filePath, '-vn', '-af', 'ebur128=peak=true:framelog=quiet', '-f', 'null', '-',
  ], { signal });
  let integratedLufs = null, truePeakDbtp = null, lra = null;
  for (const line of stderr.split(/\r?\n/)) {
    const t = line.trim().split(/\s+/);
    if (t[0] === 'I:') integratedLufs = Number(t[1]);
    else if (t[0] === 'Peak:') truePeakDbtp = Number(t[1]);
    else if (t[0] === 'LRA:') lra = Number(t[1]);
  }
  if (!Number.isFinite(integratedLufs) || !Number.isFinite(truePeakDbtp)) {
    throw new AsymmetricAssemblerError('E2_LOUDNESS_OUT_OF_SPEC', `Unable to measure EBU R128 loudness: ${filePath}`, { filePath, integratedLufs, truePeakDbtp });
  }
  return { integratedLufs, truePeakDbtp, lra };
}

export async function verifyLoudness(filePath, {
  targetLufs = DEFAULTS.targetLufs, lufsTolerance = DEFAULTS.lufsTolerance, maxTruePeakDbtp = DEFAULTS.maxTruePeakDbtp, ffmpegBin = 'ffmpeg', signal,
} = {}) {
  const m = await measureLoudness(filePath, { ffmpegBin, signal });
  if (Math.abs(m.integratedLufs - targetLufs) > lufsTolerance || m.truePeakDbtp > maxTruePeakDbtp) {
    throw new AsymmetricAssemblerError('E2_LOUDNESS_OUT_OF_SPEC', `EBU R128 out of spec: I=${m.integratedLufs} LUFS (target ${targetLufs}±${lufsTolerance}), TP=${m.truePeakDbtp} dBTP (max ${maxTruePeakDbtp})`, { ...m, targetLufs, lufsTolerance, maxTruePeakDbtp });
  }
  return { ok: true, ...m, targetLufs, lufsTolerance, maxTruePeakDbtp };
}

export async function assembleAsymmetricAV(options = {}) {
  const {
    segments, outputPath, baseDir = null, audioCodec = DEFAULTS.audioCodec,
    audioBitrate = audioCodec === 'opus' ? '192k' : '256k', sampleRate = DEFAULTS.sampleRate,
    channels = DEFAULTS.channels, crossfadeMs = DEFAULTS.crossfadeMs, targetLufs = DEFAULTS.targetLufs,
    lufsTolerance = DEFAULTS.lufsTolerance, maxTruePeakDbtp = DEFAULTS.maxTruePeakDbtp,
    spliceDeltaThreshold = DEFAULTS.spliceDeltaThreshold, spliceWindowSamples = DEFAULTS.spliceWindowSamples,
    strictExactSamples = false, maxAlignDriftSamples = strictExactSamples ? 0 : DEFAULTS.maxAlignDriftSamples,
    ffmpegBin = 'ffmpeg', ffprobeBin = 'ffprobe', signal,
  } = options;

  checkAborted(signal);
  if (!Array.isArray(segments) || segments.length === 0) throw new AsymmetricAssemblerError('E2_INVALID_INPUT', 'segments must be a non-empty array');
  if (audioCodec !== 'aac' && audioCodec !== 'opus') throw new AsymmetricAssemblerError('E2_INVALID_INPUT', `Unsupported audioCodec: ${audioCodec}`);
  if (crossfadeMs < DEFAULTS.minCrossfadeMs || crossfadeMs > DEFAULTS.maxCrossfadeMs) {
    throw new AsymmetricAssemblerError('E2_INVALID_INPUT', `crossfadeMs must be in [${DEFAULTS.minCrossfadeMs}, ${DEFAULTS.maxCrossfadeMs}]`);
  }
  const safeOut = assertSafePath(outputPath, { baseDir, allowMissing: true, label: 'outputPath' });
  const normalizedSegs = segments.map((s, idx) => {
    const obj = typeof s === 'string' ? { path: s } : s;
    if (!obj || typeof obj.path !== 'string') throw new AsymmetricAssemblerError('E2_INVALID_INPUT', `Segment ${idx} missing path`);
    const safePath = assertSafePath(obj.path, { baseDir, label: `segments[${idx}].path` });
    const safeAudio = obj.audioPath ? assertSafePath(obj.audioPath, { baseDir, label: `segments[${idx}].audioPath` }) : safePath;
    if (obj.audioOffsetSamples !== undefined && (!Number.isInteger(obj.audioOffsetSamples) || obj.audioOffsetSamples < 0)) {
      throw new AsymmetricAssemblerError('E2_AUDIO_FRAME_BOUNDARY', `Segment ${idx} audioOffsetSamples must be a non-negative integer`);
    }
    return { ...obj, path: safePath, audioPath: safeAudio, unmodified: obj.unmodified !== false };
  });

  // 1. Probe all video segments: Closed-GOP + identical coding params.
  const probed = [];
  for (let i = 0; i < normalizedSegs.length; i++) {
    const info = await probeVideoSegment(normalizedSegs[i].path, { ffprobeBin, ffmpegBin, signal });
    if (i > 0) {
      for (const k of VIDEO_PARAM_KEYS) {
        if (info.videoParams[k] !== probed[0].videoParams[k]) {
          throw new AsymmetricAssemblerError('E2_VIDEO_PARAM_MISMATCH', `Segment ${i} '${k}' mismatch: ${info.videoParams[k]} !== ${probed[0].videoParams[k]}`, { index: i, key: k, expected: probed[0].videoParams[k], actual: info.videoParams[k] });
        }
      }
    }
    probed.push(info);
  }
  const fps = probed[0].fps;
  const samplesPerFrame = sampleRate / fps;
  if (!Number.isInteger(samplesPerFrame)) {
    throw new AsymmetricAssemblerError('E2_AUDIO_FRAME_BOUNDARY', `Non-integer samplesPerFrame (${sampleRate}/${fps}=${samplesPerFrame})`, { sampleRate, fps, samplesPerFrame });
  }

  // 2. Pre-concat elementary stream SHA-256 per segment.
  const codecName = probed[0].videoParams.codec_name;
  const preHashes = [];
  for (let i = 0; i < normalizedSegs.length; i++) {
    const h = await hashVideoElementaryStream(normalizedSegs[i].path, codecName, { ffmpegBin, signal });
    if (normalizedSegs[i].expectedVideoSha256 && h.streamSha256 !== normalizedSegs[i].expectedVideoSha256) {
      throw new AsymmetricAssemblerError('E2_VIDEO_SHA256_MISMATCH', `Segment ${i} pre-concat video SHA-256 mismatch`, { index: i, expected: normalizedSegs[i].expectedVideoSha256, actual: h.streamSha256 });
    }
    preHashes.push(h);
  }

  const workDir = mkdtempSync(join(tmpdir(), `beiming-e2-${pid}-`));
  const outExt = extname(safeOut) || (audioCodec === 'opus' ? '.mkv' : '.mp4');
  const partialOut = join(workDir, `partial-${pid}${outExt}`);
  try {
    // 3. Strict -c:v copy video concat (never re-encodes).
    const concatList = join(workDir, 'concat.txt');
    writeFileSync(concatList, `${normalizedSegs.map(s => `file '${s.path.replace(/\\/g, '/').replace(/'/g, "'\\''")}'`).join('\n')}\n`, 'utf8');
    const concatVideo = join(workDir, 'video-copy.mp4');
    await runBin(ffmpegBin, ['-y', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', concatList, '-map', '0:v:0', '-c:v', 'copy', '-an', concatVideo], { signal });

    // 4. Audio layer: Float32 PCM frame-boundary alignment, crossfade, discontinuity check.
    const pcmSegments = [];
    for (let i = 0; i < normalizedSegs.length; i++) {
      const seg = normalizedSegs[i];
      const { stdout: rawPcm } = await runBin(ffmpegBin, [
        '-loglevel', 'error', '-i', seg.audioPath, '-vn',
        '-ar', String(sampleRate), '-ac', String(channels), '-f', 'f32le', '-c:a', 'pcm_f32le', 'pipe:1',
      ], { encoding: 'buffer', signal });
      const off = seg.audioOffsetSamples ?? 0;
      const decoded = new Float32Array(rawPcm.buffer, rawPcm.byteOffset, Math.floor(rawPcm.byteLength / 4));
      const avail = Math.floor(decoded.length / channels) - off;
      const expected = seg.expectedAudioSamples ?? (probed[i].frameCount * samplesPerFrame);
      if (!Number.isInteger(expected) || expected <= 0 || avail <= 0 || Math.abs(avail - expected) > maxAlignDriftSamples) {
        throw new AsymmetricAssemblerError('E2_AUDIO_FRAME_BOUNDARY', `Segment ${i} audio frame mismatch (avail=${avail}, expected=${expected}, maxDrift=${maxAlignDriftSamples})`, { index: i, avail, expected, maxAlignDriftSamples });
      }
      const aligned = new Float32Array(expected * channels);
      aligned.set(decoded.subarray(off * channels, (off + Math.min(avail, expected)) * channels), 0);
      pcmSegments.push(aligned);
    }
    const assembled = applyRaisedCosineCrossfade(pcmSegments, { sampleRate, channels, crossfadeMs });
    const spliceCheck = detectSpliceDiscontinuity(assembled.pcm, assembled.spliceOffsets, { channels, windowSamples: spliceWindowSamples, threshold: spliceDeltaThreshold });
    if (!spliceCheck.ok) {
      throw new AsymmetricAssemblerError('E2_AUDIO_SPLICE_DISCONTINUITY', `Splice discontinuity (maxDelta=${spliceCheck.maxDelta} > ${spliceDeltaThreshold})`, spliceCheck);
    }

    // 5. EBU R128 loudness calibration + single-pass AAC/Opus encode.
    const wavPath = join(workDir, 'assembled.wav');
    writeFloat32Wav(wavPath, assembled.pcm, sampleRate, channels);
    const rawLoud = await measureLoudness(wavPath, { ffmpegBin, ownWav: true, signal });
    if (!(rawLoud.integratedLufs > -69)) throw new AsymmetricAssemblerError('E2_LOUDNESS_OUT_OF_SPEC', `Audio effectively silent (${rawLoud.integratedLufs} LUFS)`);
    const encAudio = join(workDir, `encoded.${audioCodec === 'opus' ? 'opus' : 'm4a'}`);
    const codecArgs = audioCodec === 'opus' ? ['-c:a', 'libopus', '-b:a', audioBitrate, '-vbr', 'on'] : ['-c:a', 'aac', '-b:a', audioBitrate];
    let gainDb = targetLufs - rawLoud.integratedLufs;
    let lim = Math.max(0.0625, Math.min(0.84, 10 ** ((maxTruePeakDbtp - 0.3) / 20)));
    for (let pass = 0; pass < 3; pass++) {
      const af = `aresample=async=1:first_pts=0,volume=${gainDb.toFixed(2)}dB,aresample=192000,alimiter=limit=${lim.toFixed(4)}:attack=1:release=60:level=0:latency=1,aresample=${sampleRate}`;
      await runBin(ffmpegBin, ['-y', '-loglevel', 'error', '-f', 'wav', '-i', wavPath, '-af', af, ...codecArgs, encAudio], { signal });
      const m = await measureLoudness(encAudio, { ffmpegBin, signal });
      const okI = Math.abs(m.integratedLufs - targetLufs) <= Math.min(0.3, lufsTolerance);
      const okP = m.truePeakDbtp <= maxTruePeakDbtp;
      if (okI && okP) break;
      if (!okP) lim = Math.max(0.0625, lim * 10 ** (-(m.truePeakDbtp - (maxTruePeakDbtp - 0.2)) / 20));
      if (!okI) gainDb += targetLufs - m.integratedLufs;
    }

    // 6. Mux video (-c:v copy) + encoded audio (-c:a copy) into partial output.
    const movFlags = outExt.toLowerCase() === '.mp4' ? ['-movflags', '+faststart'] : [];
    await runBin(ffmpegBin, ['-y', '-loglevel', 'error', '-i', concatVideo, '-i', encAudio, '-map', '0:v:0', '-map', '1:a:0', '-c:v', 'copy', '-c:a', 'copy', ...movFlags, partialOut], { signal });

    // 7. Post-mux bit-exact video SHA-256 + EBU R128 loudness gate.
    const postHash = await hashVideoElementaryStream(partialOut, codecName, { ffmpegBin, signal });
    const segmentReports = [];
    let cursor = 0;
    for (let i = 0; i < normalizedSegs.length; i++) {
      const count = preHashes[i].packetCount;
      const slice = postHash.packetHashes.slice(cursor, cursor + count);
      cursor += count;
      const postSha256 = createHash('sha256').update(slice.join('\n')).digest('hex');
      const bitExact = slice.length === count && postSha256 === preHashes[i].streamSha256;
      if (normalizedSegs[i].unmodified && !bitExact) {
        throw new AsymmetricAssemblerError('E2_VIDEO_SHA256_MISMATCH', `Post-concat SHA-256 mismatch on unmodified segment ${i}`, { index: i, expected: preHashes[i].streamSha256, actual: postSha256 });
      }
      segmentReports.push({ index: i, path: normalizedSegs[i].path, packetCount: count, preSha256: preHashes[i].streamSha256, postSha256, bitExact, unmodified: normalizedSegs[i].unmodified });
    }
    const loudness = await verifyLoudness(partialOut, { targetLufs, lufsTolerance, maxTruePeakDbtp, ffmpegBin, signal });

    mkdirSync(dirname(safeOut), { recursive: true });
    try { await fsRetryRename(partialOut, safeOut, { signal }); } catch (err) {
      if (signal?.aborted || err?.name === 'AbortError') throw new AsymmetricAssemblerError('E2_ABORTED', 'Assembly aborted by caller signal');
      copyFileSync(partialOut, safeOut);
    }
    return {
      ok: true, outputPath: safeOut, audioCodec,
      videoVerification: { sampleDenominator: normalizedSegs.length, totalPackets: postHash.packetCount, allBitExact: segmentReports.every(r => r.bitExact), closedGopVerified: true, codecParams: probed[0].videoParams, segments: segmentReports },
      audioVerification: { sampleRate, channels, fps, samplesPerFrame, crossfadeMs, fadeSamples: assembled.fadeSamples, totalSamples: assembled.totalSamples, spliceCheck, loudness },
    };
  } finally {
    await fsRetryRm(workDir, { recursive: true, force: true });
  }
}
