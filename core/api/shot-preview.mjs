// 北冥引擎 · 镜头带声硬编预演（全轴先算后切 + 硬编失败降级软编 + 320x180 灰屏单轨盲听 + 真音效溯源硬闸）。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { CoreError, plainRecord } from '../kernel/errors.mjs';
import { frameToSampleIndex } from '../kernel/time.mjs';
import { isFaststartFile, topLevelBoxesFile } from '../comp/faststart.mjs';
import { probeHardwareEncoder } from '../comp/hw-codec.mjs';
import { atomicTempPath, fsRetryRm, renameWithRetry } from '../foundation/atomic-fs.mjs';
import { ffmpegBins, ffmpegPath } from '../foundation/config.mjs';
import { evaluateRealSfxGate, parseWavPcm } from '../../packages/audio/sfx-provenance-gate.mjs';
import { attachEnvelope, envMissing, invalid, notFound, permissionDenied } from './errors-helper.mjs';
import { wavInfo } from './media-inspect.mjs';
import { packetToMuxBytes } from './mux-codec.mjs';
import { audioChannels, captureRun, loadDeclaredTracks, resolveRunId } from './run-pipeline.mjs';
import { assertValidPlan, writeAtomicTempAudio } from './stream-sink.mjs';
import { resolveSandboxPath } from './transport.mjs';

const execFileAsync = promisify(execFile);

export const DEFAULT_PREVIEW_DURATION_SEC = 2;
const DEFAULT_TRIM_TOLERANCE_SEC = 0.08;
export const BLIND_SLATE_SIZE = Object.freeze([320, 180]);
export const SOFTWARE_PREVIEW_ENCODER = 'libx264';

const PREVIEW_TIMEOUT_MS = 60_000;
const BLIND_SLATE_COLOR = '0x808080';
const FPS_RE = /^([1-9]\d*)\/([1-9]\d*)$/;
const realpathNativeSync = realpathSync.native ?? realpathSync;

function canonicalizeExistingAncestor(targetPath) {
  let cursor = targetPath;
  while (true) {
    try {
      lstatSync(cursor);
      try {
        const real = realpathNativeSync(cursor);
        const rel = path.relative(cursor, targetPath);
        return rel ? path.join(real, rel) : real;
      } catch {
        return targetPath;
      }
    } catch (err) {
      if (err?.code !== 'ENOENT' && err?.code !== 'ENOTDIR') return targetPath;
      const parent = path.dirname(cursor);
      if (parent === cursor) return targetPath;
      cursor = parent;
    }
  }
}

async function cleanupFile(filePath) {
  if (!filePath) return;
  try { await fsRetryRm(filePath, { force: true }); } catch { /* best-effort */ }
}

const defaultExecFile = (cmd, args, opts) => execFileAsync(cmd, args, {
  encoding: 'utf8', timeout: opts?.timeout ?? PREVIEW_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024, windowsHide: true, signal: opts?.signal,
});

async function resolveSafePath(userPath, { mode = 'write', at = '/out', sandboxRoot = null, transportSandboxed = false } = {}) {
  if (typeof userPath !== 'string' || !userPath.trim() || userPath.includes('\0')) {
    throw invalid('文件路径必须是非空且不含 NUL 的字符串', at, userPath);
  }
  if (transportSandboxed || sandboxRoot) {
    let normalized = userPath;
    if (path.isAbsolute(userPath)) {
      const abs = path.resolve(userPath);
      const canonicalParent = canonicalizeExistingAncestor(path.dirname(abs));
      normalized = path.join(canonicalParent, path.basename(abs));
    }
    return resolveSandboxPath(sandboxRoot, normalized, { mode, at });
  }
  const resolved = path.resolve(userPath);
  try {
    const lst = await fs.lstat(resolved);
    if (lst.isSymbolicLink()) throw permissionDenied('拒绝经由符号链接读写预演媒体文件', at, userPath);
    if (mode === 'read' && !lst.isFile()) throw invalid('输入媒体路径必须是普通文件', at, userPath);
  } catch (err) {
    if (err instanceof CoreError) throw err;
    if (err?.code === 'ENOENT') { if (mode === 'read') throw notFound(`输入媒体文件不存在: ${userPath}`, at, userPath); }
    else if (err?.code === 'EACCES' || err?.code === 'EPERM') throw permissionDenied(`媒体文件不可访问: ${err.code}`, at, userPath);
    else throw err;
  }
  return canonicalizeExistingAncestor(resolved);
}

/** 校验并解析「全轴先算后切」预演窗口（默认 2s，越界/非正数/非法容差 Fail-Closed）。 */
export function resolvePreviewWindow(plan, opts = {}) {
  assertValidPlan(plan);
  const m = FPS_RE.exec(String(plan.output.fps));
  if (!m) throw invalid('plan.output.fps 必须是正整数有理数 num/den', '/output/fps', plan.output.fps);
  const num = Number(m[1]), den = Number(m[2]);
  const fullDurationSec = (plan.output.frames * den) / num;
  let shotStartSec = 0, shotEndSec = fullDurationSec;
  if (opts.shotId !== undefined) {
    if (typeof opts.shotId !== 'string' || !opts.shotId.trim()) throw invalid('shotId 必须是非空字符串', '/shotId', opts.shotId);
    const shot = plan.shots.find((s) => s.id === opts.shotId);
    if (!shot) throw invalid(`未找到镜头 ${opts.shotId}`, '/shotId', opts.shotId);
    shotStartSec = (shot.in * den) / num;
    shotEndSec = (shot.out * den) / num;
  }
  const startSec = opts.startSec === undefined ? shotStartSec : opts.startSec;
  if (typeof startSec !== 'number' || !Number.isFinite(startSec) || startSec < 0 || startSec >= fullDurationSec) {
    throw invalid(`startSec 必须在 [0, ${fullDurationSec}) 内的有限数`, '/startSec', startSec);
  }
  const checkPos = (v, field) => {
    if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) throw invalid(`${field} 必须是有限正数`, `/${field}`, v);
  };
  let durationSec;
  if (opts.durationSec !== undefined) {
    checkPos(opts.durationSec, 'durationSec');
    if (opts.endSec !== undefined) {
      if (typeof opts.endSec !== 'number' || !Number.isFinite(opts.endSec) || opts.endSec <= startSec) throw invalid('endSec 必须大于 startSec', '/endSec', opts.endSec);
      if (Math.abs((startSec + opts.durationSec) - opts.endSec) > 1e-6) throw invalid('durationSec 与 endSec - startSec 冲突', '/durationSec', { startSec, durationSec: opts.durationSec, endSec: opts.endSec });
    }
    durationSec = opts.durationSec;
  } else if (opts.endSec !== undefined) {
    if (typeof opts.endSec !== 'number' || !Number.isFinite(opts.endSec) || opts.endSec <= startSec) throw invalid('endSec 必须是大于 startSec 的有限数', '/endSec', opts.endSec);
    durationSec = opts.endSec - startSec;
  } else {
    durationSec = Math.min(DEFAULT_PREVIEW_DURATION_SEC, shotEndSec - startSec);
  }
  const endSec = startSec + durationSec;
  if (endSec > fullDurationSec + 1e-6) {
    throw invalid(`预演窗口 [${startSec}, ${endSec}] 超出全片总时长 ${fullDurationSec}s`, '/durationSec', { startSec, durationSec, fullDurationSec });
  }
  const toleranceSec = opts.trimToleranceSec ?? DEFAULT_TRIM_TOLERANCE_SEC;
  if (typeof toleranceSec !== 'number' || !Number.isFinite(toleranceSec) || toleranceSec <= 0 || toleranceSec > 0.5) {
    throw invalid('trimToleranceSec 必须在 (0, 0.5] 内的有限数', '/trimToleranceSec', toleranceSec);
  }
  const startFrame = Math.floor((startSec * num) / den);
  const endFrame = Math.min(plan.output.frames, Math.max(startFrame + 1, Math.ceil((endSec * num) / den)));
  return Object.freeze({
    strategy: 'full-axis-render-then-trim', fullDurationSec, startSec, endSec, durationSec,
    startFrame, endFrame, fps: plan.output.fps, toleranceSec,
  });
}

function sfxGateFailError(result, at = '/sfxProvenance') {
  const raw = result?.hardGate?.errorCode || 'SFX_PROVENANCE_FAILED';
  const code = raw.startsWith('VERIFY_') ? raw : `VERIFY_${raw}`;
  const msg = result?.hardGate?.reasons?.join('; ') || '真音效溯源与声学门禁未通过';
  return attachEnvelope(new CoreError({ code, path: at, expected: '真实音效库来源且通过声学物理检测', received: result?.hardGate ?? null, message: msg }));
}

function verifyPreviewSfxGate(opts, fullAudio, runId) {
  const topExpectedRunId = opts.expectedRunId;
  const baseOpts = {
    ...(opts.sfxThresholds ? { thresholds: opts.sfxThresholds } : {}),
    ...(opts.overrideWithAdvisory === true ? { overrideWithAdvisory: true } : {}),
  };
  const items = Array.isArray(opts.sfxAssets) ? opts.sfxAssets : [{
    provenance: opts.sfxProvenance ?? null,
    samples: fullAudio.mono,
    sampleRate: fullAudio.sampleRate,
    ...(opts.advisoryScore !== undefined ? { advisoryScore: opts.advisoryScore } : {}),
    ...(opts.reportRunId !== undefined ? { reportRunId: opts.reportRunId } : {}),
    ...(opts.envUnavailableReason !== undefined ? { envUnavailableReason: opts.envUnavailableReason } : {}),
  }];
  if (items.length === 0) {
    const emptyOpts = topExpectedRunId !== undefined ? { ...baseOpts, expectedRunId: topExpectedRunId } : baseOpts;
    throw sfxGateFailError(evaluateRealSfxGate({ provenance: null, samples: fullAudio.mono, sampleRate: fullAudio.sampleRate }, emptyOpts), '/sfxAssets');
  }
  const entries = items.map((raw, i) => {
    const item = plainRecord(raw) ? raw : {};
    const basePayload = item.wavBuffer !== undefined || item.samples !== undefined ? item : { ...item, samples: fullAudio.mono, sampleRate: fullAudio.sampleRate };
    const payload = (item.reportRunId === undefined && opts.reportRunId !== undefined)
      ? { ...basePayload, reportRunId: opts.reportRunId }
      : basePayload;
    const expectedRunId = topExpectedRunId ?? (payload.reportRunId !== undefined ? runId : undefined);
    const itemOpts = expectedRunId !== undefined ? { ...baseOpts, expectedRunId } : baseOpts;
    const gate = evaluateRealSfxGate(payload, itemOpts);
    if (gate.status !== 'PASS') throw sfxGateFailError(gate, Array.isArray(opts.sfxAssets) ? `/sfxAssets/${i}` : '/sfxProvenance');
    return Object.freeze({ provenance: gate.hardGate.provenance, metrics: gate.hardGate.metrics });
  });
  return Object.freeze({ status: 'PASS', checkedCount: entries.length, entries: Object.freeze(entries) });
}

async function prepareFullAxisAndTrimmedAudio(plan, opts, window) {
  let audio;
  if (opts.audioPath !== undefined) {
    const safeAudio = await resolveSafePath(opts.audioPath, { mode: 'read', at: '/audioPath', sandboxRoot: opts.sandboxRoot, transportSandboxed: opts.transportSandboxed });
    const bytes = await fs.readFile(safeAudio);
    const parsed = parseWavPcm(bytes);
    if (!parsed.ok) throw invalid(`输入音频 WAV 损坏或不支持: ${parsed.message}`, '/audioPath', opts.audioPath);
    if (parsed.channels === 2) {
      try {
        const stereo = wavInfo(bytes);
        audio = { left: stereo.left, right: stereo.right, sampleRate: stereo.sampleRate, channels: 2 };
      } catch {
        const f32 = Float32Array.from(parsed.samples);
        audio = { left: f32, right: new Float32Array(f32), sampleRate: parsed.sampleRate, channels: 2 };
      }
    } else {
      const f32 = Float32Array.from(parsed.samples);
      audio = { left: f32, right: new Float32Array(f32), sampleRate: parsed.sampleRate, channels: 2 };
    }
  } else if (opts.audio !== undefined) {
    audio = audioChannels(opts.audio);
  } else {
    audio = await loadDeclaredTracks(plan, opts);
  }
  if (!audio) throw envMissing('ENV_AUDIO_UNRENDERED', '带声预演/盲听必须提供音频（opts.audio、opts.audioPath 或 plan.audioPlan.tracks）', '/audio', 'absent');
  const fullSamples = frameToSampleIndex(plan.output.frames, plan.output.fps, Math.max(1, Math.round(audio.sampleRate)));
  const fullLeft = new Float32Array(fullSamples), fullRight = new Float32Array(fullSamples);
  fullLeft.set(audio.left.subarray(0, Math.min(audio.left.length, fullSamples)));
  fullRight.set(audio.right.subarray(0, Math.min(audio.right.length, fullSamples)));
  const mono = new Float64Array(fullSamples);
  for (let i = 0; i < fullSamples; i++) mono[i] = 0.5 * (fullLeft[i] + fullRight[i]);
  const startSample = Math.max(0, Math.round(window.startSec * audio.sampleRate));
  const endSample = Math.min(fullSamples, Math.max(startSample + 1, Math.round(window.endSec * audio.sampleRate)));
  return {
    full: { left: fullLeft, right: fullRight, mono, sampleRate: audio.sampleRate },
    trimmed: { left: fullLeft.slice(startSample, endSample), right: fullRight.slice(startSample, endSample), sampleRate: audio.sampleRate, channels: 2 },
  };
}

function videoEncoderArgs(encoder) {
  switch (encoder) {
    case 'h264_nvenc': return ['-c:v', 'h264_nvenc', '-preset', 'p1', '-cq', '24', '-pix_fmt', 'yuv420p'];
    case 'h264_amf': return ['-c:v', 'h264_amf', '-quality', 'speed', '-pix_fmt', 'yuv420p'];
    case 'h264_vaapi': return ['-c:v', 'h264_vaapi', '-pix_fmt', 'yuv420p'];
    case 'h264_qsv': return ['-c:v', 'h264_qsv', '-preset', 'veryfast', '-pix_fmt', 'yuv420p'];
    case 'h264_videotoolbox': return ['-c:v', 'h264_videotoolbox', '-q:v', '65', '-pix_fmt', 'yuv420p'];
    default: return ['-c:v', SOFTWARE_PREVIEW_ENCODER, '-preset', 'veryfast', '-crf', '23', '-pix_fmt', 'yuv420p'];
  }
}

async function encodeWithHwFallback({ ffmpegBin, buildArgs, tempOut, probeExec, exec, timeout, signal }) {
  const probe = probeHardwareEncoder({ codecMode: 'fast', ffmpeg: ffmpegBin, ...(probeExec ? { exec: probeExec } : {}) });
  if (probe.reason === 'exec-error' && probe.errorCode === 'ENOENT') {
    throw envMissing('ENV_FFMPEG_MISSING', '预演编码需要可用的 ffmpeg 可执行文件', '/ffmpeg', ffmpegBin);
  }
  const runEncode = async (encoder) => {
    await exec(ffmpegBin, buildArgs(encoder, tempOut), { timeout, signal });
    const st = await fs.stat(tempOut).catch(() => null);
    if (!st || !st.isFile() || st.size === 0) throw new Error(`编码器 ${encoder} 未产出非空媒体文件`);
  };
  let actualEncoder = SOFTWARE_PREVIEW_ENCODER;
  let fallbackReason = probe.reason ?? null;
  if (probe.encoder) {
    try {
      await runEncode(probe.encoder);
      actualEncoder = probe.encoder;
      fallbackReason = null;
    } catch (hwErr) {
      await cleanupFile(tempOut);
      fallbackReason = `hw-encode-failed:${probe.encoder}:${hwErr?.code || hwErr?.signal || 'runtime-error'}`;
      try { await runEncode(SOFTWARE_PREVIEW_ENCODER); } catch (swErr) {
        await cleanupFile(tempOut);
        throw envMissing('ENV_ENCODE_FAILED', `硬编(${probe.encoder})与软编(${SOFTWARE_PREVIEW_ENCODER})均失败`, '/out', swErr?.message ?? String(swErr));
      }
    }
  } else {
    try { await runEncode(SOFTWARE_PREVIEW_ENCODER); } catch (swErr) {
      await cleanupFile(tempOut);
      throw envMissing('ENV_ENCODE_FAILED', `软编(${SOFTWARE_PREVIEW_ENCODER})失败`, '/out', swErr?.message ?? String(swErr));
    }
  }
  return Object.freeze({
    requestedMode: 'fast', probedEncoder: probe.encoder, candidates: probe.candidates,
    encoder: actualEncoder, isHardware: actualEncoder !== SOFTWARE_PREVIEW_ENCODER, fallbackReason,
  });
}

async function verifyPreviewOutput({ ffprobeBin, filePath, window, expectedSize = null, exec, timeout, signal }) {
  const st = await fs.stat(filePath).catch(() => null);
  if (!st || !st.isFile() || st.size === 0) throw envMissing('VERIFY_DELIVERY', '预演产物缺失或为空文件', '/out', filePath);
  if (!topLevelBoxesFile(filePath).includes('ftyp')) throw envMissing('VERIFY_DELIVERY', '预演产物缺少有效 MP4 ftyp 盒', '/out', filePath);
  let probeRes;
  try {
    probeRes = await exec(ffprobeBin, ['-v', 'error', '-show_entries', 'stream=codec_type,width,height,duration:format=duration', '-of', 'json', filePath], { timeout, signal });
  } catch (err) {
    throw envMissing('VERIFY_DELIVERY', '预演产物 ffprobe 复测失败', '/out', err?.message ?? String(err));
  }
  let doc;
  try { doc = JSON.parse(probeRes?.stdout || '{}'); } catch { throw envMissing('VERIFY_DELIVERY', 'ffprobe 输出不是合法 JSON', '/out', filePath); }
  const streams = Array.isArray(doc.streams) ? doc.streams : [];
  const video = streams.find((s) => s.codec_type === 'video'), audio = streams.find((s) => s.codec_type === 'audio');
  if (!video) throw envMissing('VERIFY_DELIVERY', '预演产物缺少视频流', '/out', filePath);
  if (!audio) throw envMissing('VERIFY_DELIVERY', '预演产物缺少音频流', '/out', filePath);
  if (expectedSize && (Number(video.width) !== expectedSize[0] || Number(video.height) !== expectedSize[1])) {
    throw envMissing('VERIFY_DELIVERY', `预演分辨率必须为 ${expectedSize[0]}x${expectedSize[1]}，实测 ${video.width}x${video.height}`, '/out', filePath);
  }
  const posDur = (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : null; };
  const formatDur = posDur(doc.format?.duration);
  const videoDur = posDur(video.duration) ?? formatDur;
  const audioDur = posDur(audio.duration) ?? formatDur;
  const rawDur = formatDur ?? videoDur ?? audioDur;
  if (rawDur === null || videoDur === null || audioDur === null) throw envMissing('VERIFY_DELIVERY', '预演产物缺少有效时长元数据', '/out', filePath);
  for (const [stream, dur] of [['video', videoDur], ['audio', audioDur], ['format', rawDur]]) {
    const delta = Math.abs(dur - window.durationSec);
    if (delta > window.toleranceSec) {
      throw envMissing('VERIFY_PREVIEW_TRIM', `预演 ${stream} 时长偏差 ${delta.toFixed(3)}s 超过容差 ${window.toleranceSec}s`, '/out', {
        stream, expectedDurationSec: window.durationSec, actualDurationSec: dur, trimDeltaSec: delta, toleranceSec: window.toleranceSec,
      });
    }
  }
  const trimDeltaSec = Math.max(Math.abs(videoDur - window.durationSec), Math.abs(audioDur - window.durationSec), Math.abs(rawDur - window.durationSec));
  return Object.freeze({
    fileBytes: st.size, width: Number(video.width), height: Number(video.height),
    actualDurationSec: rawDur, trimDeltaSec: Math.round(trimDeltaSec * 10000) / 10000,
    faststart: isFaststartFile(filePath), outputSha256: createHash('sha256').update(await fs.readFile(filePath)).digest('hex'),
  });
}

async function runPreviewPipeline(plan, opts, { mode, expectedSize = null, slate = null, prepareVideo }) {
  const runId = resolveRunId(opts);
  const window = resolvePreviewWindow(plan, opts);
  const targetOut = await resolveSafePath(opts.out, { mode: 'write', at: '/out', sandboxRoot: opts.sandboxRoot, transportSandboxed: opts.transportSandboxed });
  if (path.extname(targetOut).toLowerCase() !== '.mp4') throw invalid('预演输出文件必须为 .mp4', '/out', opts.out);
  const { full, trimmed } = await prepareFullAxisAndTrimmedAudio(plan, opts, window);
  const sfxGate = verifyPreviewSfxGate(opts, full, runId);

  const ffmpegBin = opts.ffmpeg ?? ffmpegPath;
  const ffprobeBin = opts.ffprobe ?? ffmpegBins().ffprobe;
  const exec = opts.exec ?? defaultExecFile;
  const timeout = opts.timeoutMs ?? PREVIEW_TIMEOUT_MS;
  await fs.mkdir(path.dirname(targetOut), { recursive: true });
  const tempOut = `${atomicTempPath(targetOut)}.mp4`;
  let tempAudio = null, extraTemp = null, renamed = false;
  try {
    const vid = await prepareVideo({ window, targetOut, runId });
    extraTemp = vid.tempFile ?? null;
    tempAudio = await writeAtomicTempAudio(targetOut, trimmed);
    const codec = await encodeWithHwFallback({
      ffmpegBin, tempOut, probeExec: opts.probeExec, exec, timeout, signal: opts.signal,
      buildArgs: (encoder, outFile) => [
        '-y', '-hide_banner', '-nostdin',
        ...vid.inputArgs,
        '-i', tempAudio,
        '-map', '0:v:0', '-map', '1:a:0',
        ...(vid.filterArgs ?? []),
        ...videoEncoderArgs(encoder),
        '-c:a', 'aac', '-b:a', '192k', '-ar', String(trimmed.sampleRate),
        '-t', String(window.durationSec), '-movflags', '+faststart', outFile,
      ],
    });
    const verified = await verifyPreviewOutput({ ffprobeBin, filePath: tempOut, window, expectedSize, exec, timeout, signal: opts.signal });
    await renameWithRetry(tempOut, targetOut, opts.signal);
    renamed = true;
    const winOut = Object.freeze({ ...window, actualDurationSec: verified.actualDurationSec, trimDeltaSec: verified.trimDeltaSec });
    return Object.freeze({
      ok: true, mode, runId, out: targetOut, ...(slate ? { slate } : {}), window: winOut, codec, sfxGate,
      proof: Object.freeze({
        runId, mode, out: targetOut, fileBytes: verified.fileBytes, width: verified.width, height: verified.height,
        faststart: verified.faststart, outputSha256: verified.outputSha256,
        ...(slate ? { slate } : {}), window: winOut, codec, sfxGate,
      }),
    });
  } finally {
    await cleanupFile(extraTemp);
    await cleanupFile(tempAudio);
    if (!renamed) await cleanupFile(tempOut);
  }
}

/** 320x180 中性灰屏单轨盲听封装（隔离画面偏见，强挂接真音效溯源硬闸与硬编降级）。 */
export function renderBlindAudioSlate(plan, opts = {}) {
  const [w, h] = BLIND_SLATE_SIZE;
  const stemName = typeof opts.stemName === 'string' && opts.stemName.trim() ? opts.stemName.trim() : 'mix';
  const slate = Object.freeze({ width: w, height: h, color: '#808080', stemName });
  return runPreviewPipeline(plan, opts, {
    mode: 'blind-audio',
    expectedSize: BLIND_SLATE_SIZE,
    slate,
    prepareVideo: ({ window }) => ({
      inputArgs: ['-f', 'lavfi', '-i', `color=c=${BLIND_SLATE_COLOR}:s=${w}x${h}:r=${window.fps}:d=${window.durationSec}`],
    }),
  });
}

/** 2s 带声硬编预演（全轴先算后切 + 硬编失败 Fail-Closed 降级软编 + 真音效溯源硬闸）。 */
export function renderShotPreview(plan, opts = {}) {
  if (opts.blindAudio === true) return renderBlindAudioSlate(plan, opts);
  return runPreviewPipeline(plan, opts, {
    mode: 'clip',
    prepareVideo: async ({ window, targetOut, runId }) => {
      if (opts.sourceVideoPath !== undefined) {
        const src = await resolveSafePath(opts.sourceVideoPath, { mode: 'read', at: '/sourceVideoPath', sandboxRoot: opts.sandboxRoot, transportSandboxed: opts.transportSandboxed });
        return { inputArgs: ['-i', src], filterArgs: ['-vf', `trim=start=${window.startSec}:duration=${window.durationSec},setpts=PTS-STARTPTS`] };
      }
      const scale = opts.scale ?? 0.5;
      if (typeof scale !== 'number' || !Number.isFinite(scale) || scale <= 0 || scale > 1) throw invalid('scale 必须在 (0,1] 内', '/scale', scale);
      const scaledSize = plan.output.size.map((n) => Math.max(2, 2 * Math.round((n * scale) / 2)));
      // 预演帧捕获只取帧（keepPixels），绝不允许流式直写：须显式覆盖 streaming 并剔除 out/muxFn，
      // 否则调用方传入的 streaming:true 会让 captureRun 绕过 resolveSafePath/sandboxRoot 直写（含相对路径逃逸 CWD）并可能覆写目标 out。
      const captureOpts = { ...opts, runId, streaming: false };
      delete captureOpts.out;
      delete captureOpts.muxFn;
      const captured = await captureRun(Object.freeze({ ...plan, output: { ...plan.output, size: scaledSize } }), captureOpts, { keepPixels: true });
      const windowFrames = captured.frames.filter((f) => f.frame >= window.startFrame && f.frame < window.endFrame);
      const tempRaw = `${atomicTempPath(targetOut)}.rgba`;
      try {
        await fs.writeFile(tempRaw, Buffer.concat(windowFrames.map((f) => packetToMuxBytes(f, 'rgba'))), { mode: 0o600 });
      } catch (err) {
        await cleanupFile(tempRaw);
        throw err;
      }
      return { tempFile: tempRaw, inputArgs: ['-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', `${scaledSize[0]}x${scaledSize[1]}`, '-r', window.fps, '-i', tempRaw] };
    },
  });
}
