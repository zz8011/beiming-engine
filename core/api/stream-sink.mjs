// 北冥引擎 · CompiledPlan 严格校验、输出流原子写入与 FFmpeg 容器流式封装。
// SPDX-License-Identifier: MIT
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { plainRecord } from '../kernel/errors.mjs';
import { isValidShotId } from '../kernel/otio-spine.mjs';
import { openRawVideoMux } from '../comp/stream-mux.mjs';
import { topLevelBoxesFile } from '../comp/faststart.mjs';
import { atomicTempPath } from '../foundation/index.mjs';
import { renameWithRetry } from '../foundation/atomic-fs.mjs';
import { ffmpegBins, ffmpegPath } from '../foundation/config.mjs';
import { assertPlainObject, envMissing, invalid } from './errors-helper.mjs';
import { containerCodecArgs, encodeStereoFloatWav, packetToMuxBytes, probeFfmpegEncoders } from './mux-codec.mjs';

const execFileAsync = promisify(execFile);

const LOCK_HASH_RE = /^sha256:[0-9a-f]{64}$/;
const FPS_RE = /^[1-9]\d*\/[1-9]\d*$/;
const UINT_STR_RE = /^(0|[1-9]\d*)$/;
const RAW_EXTS = new Set(['.rgba', '.raw']);
const CONTAINER_EXTS = new Set(['.mp4', '.m4v', '.mov', '.mkv', '.webm']);

export function assertValidPlan(value) {
  assertPlainObject(value, '');
  if (value.irVersion !== '1.0') throw invalid('CompiledPlan.irVersion 必须是 "1.0"', '/irVersion', value.irVersion);
  if (value.schemaVersion !== undefined && value.schemaVersion !== '1.0') {
    throw invalid('CompiledPlan.schemaVersion 必须为 "1.0" 或省略', '/schemaVersion', value.schemaVersion);
  }
  if (typeof value.lockHash !== 'string' || !LOCK_HASH_RE.test(value.lockHash)) {
    throw invalid('CompiledPlan.lockHash 必须匹配 sha256:<64位十六进制>', '/lockHash', value.lockHash);
  }
  if (!Number.isSafeInteger(value.seed) || value.seed < 0 || value.seed > 4294967295) {
    throw invalid('CompiledPlan.seed 必须是 uint32', '/seed', value.seed);
  }
  const out = value.output;
  if (!plainRecord(out)) throw invalid('CompiledPlan.output 必须是对象', '/output', out);
  if (!Array.isArray(out.size) || out.size.length !== 2
    || !out.size.every((n) => Number.isSafeInteger(n) && n > 0 && n % 2 === 0)) {
    throw invalid('CompiledPlan.output.size 必须是正偶数二元数组', '/output/size', out.size);
  }
  if (typeof out.fps !== 'string' || !FPS_RE.test(out.fps)) {
    throw invalid('CompiledPlan.output.fps 必须是正整数有理数 num/den', '/output/fps', out.fps);
  }
  if (!Number.isSafeInteger(out.frames) || out.frames <= 0) {
    throw invalid('CompiledPlan.output.frames 必须是正整数', '/output/frames', out.frames);
  }
  if (out.colorSpace !== undefined && out.colorSpace !== 'bt709') {
    throw invalid('CompiledPlan.output.colorSpace 必须是 bt709', '/output/colorSpace', out.colorSpace);
  }
  if (!Array.isArray(value.shots) || value.shots.length === 0) {
    throw invalid('CompiledPlan.shots 必须是非空数组', '/shots', value.shots);
  }
  const seenIds = new Set();
  let cursor = 0;
  for (let i = 0; i < value.shots.length; i++) {
    const shot = value.shots[i];
    const at = `/shots/${i}`;
    if (!plainRecord(shot)) throw invalid('镜头必须是对象', at, shot);
    if (!isValidShotId(shot.id) || seenIds.has(shot.id)) {
      throw invalid('镜头 id 必须唯一、非保留键且匹配 ^[A-Za-z][A-Za-z0-9_-]*$（<=64 字符）', `${at}/id`, shot.id);
    }
    seenIds.add(shot.id);
    if (!Number.isSafeInteger(shot.in) || shot.in !== cursor) {
      throw invalid(`镜头起点必须连续衔接 ${cursor}`, `${at}/in`, shot.in);
    }
    if (!Number.isSafeInteger(shot.out) || shot.out <= shot.in || shot.out > out.frames) {
      throw invalid('镜头终点必须是片长内且大于起点的整数', `${at}/out`, shot.out);
    }
    if (typeof shot.backend !== 'string' || !shot.backend.trim()) {
      throw invalid('镜头必须声明非空 backend', `${at}/backend`, shot.backend);
    }
    if (typeof shot.module !== 'string' || !shot.module.trim()) {
      throw invalid('镜头必须声明非空 module', `${at}/module`, shot.module);
    }
    if (shot.colorRef !== 'linear' && shot.colorRef !== 'srgb') {
      throw invalid('镜头 colorRef 必须是 linear 或 srgb', `${at}/colorRef`, shot.colorRef);
    }
    cursor = shot.out;
  }
  if (cursor !== out.frames) {
    throw invalid('镜头区间必须完整覆盖全片总帧数', '/shots', cursor);
  }
  if (value.events !== undefined) {
    if (!Array.isArray(value.events)) throw invalid('CompiledPlan.events 必须是数组', '/events', value.events);
    for (let i = 0; i < value.events.length; i++) {
      const ev = value.events[i];
      if (!plainRecord(ev) || typeof ev.id !== 'string' || !ev.id.trim()) {
        throw invalid('事件必须含非空 id', `/events/${i}`, ev);
      }
      if (ev.sampleIndex !== undefined && typeof ev.sampleIndex !== 'bigint'
        && (typeof ev.sampleIndex !== 'string' || !UINT_STR_RE.test(ev.sampleIndex))) {
        throw invalid('事件 sampleIndex 必须是 BigInt 或非负整数字符串', `/events/${i}/sampleIndex`, ev.sampleIndex);
      }
    }
  }
  if (value.audioPlan !== undefined && (!plainRecord(value.audioPlan) || !Number.isFinite(value.audioPlan.sampleRate) || value.audioPlan.sampleRate <= 0)) {
    throw invalid('CompiledPlan.audioPlan 必须是含有效 sampleRate 的对象', '/audioPlan', value.audioPlan);
  }
  if (value.delivery !== undefined && !plainRecord(value.delivery)) {
    throw invalid('CompiledPlan.delivery 必须是对象', '/delivery', value.delivery);
  }
  return value;
}

export function isPlan(value) {
  try {
    assertValidPlan(value);
    return true;
  } catch {
    return false;
  }
}

export function copyChunkBytes(data) {
  if (typeof data === 'string') return Buffer.from(data, 'utf8');
  if (ArrayBuffer.isView(data)) {
    const copy = Buffer.allocUnsafe(data.byteLength);
    copy.set(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
    return copy;
  }
  if (data instanceof ArrayBuffer) {
    const copy = Buffer.allocUnsafe(data.byteLength);
    copy.set(new Uint8Array(data));
    return copy;
  }
  throw invalid('muxFn 返回值必须是 Buffer、TypedArray、ArrayBuffer 或字符串', '/muxFn', typeof data);
}

/**
 * 落盘产物 Post-Encode 复测（Exact Frame-Count Delivery Gate + AAC EBU R128 Verification）：
 * - ffprobe -count_frames 实测视频流帧数必须 === plan.output.frames（防 -shortest 静默截断后谎报）；
 * - 计划声明有音轨而容器无音轨 → Fail-Closed；有音轨时跑 ebur128 复测编码后 Integrated LUFS / True Peak，
 *   超 plan.audioPlan.loudness/truePeak 门限即报错（绝不掩盖 AAC 编码漂移）。
 * 全程异步子进程（不透出同步阻塞，并发 render() 的租约续期定时器不被卡住），signal 可中止复测。
 * 返回实测报告；任何一步失败抛 code=VERIFY_DELIVERY 的错误。
 */
export async function verifyContainerDelivery({ ffmpeg, ffprobe, filePath, plan, expectAudio, signal }) {
  let probe;
  try {
    probe = await execFileAsync(ffprobe, ['-v', 'error', '-count_frames', '-show_entries', 'stream=codec_type,nb_read_frames,duration:format=duration', '-of', 'json', filePath], { encoding: 'utf8', timeout: 60000, maxBuffer: 32 * 1024 * 1024, windowsHide: true, signal });
  } catch (err) {
    throw envMissing('VERIFY_DELIVERY', '落盘产物复测需要可用 ffprobe', '/out', err?.message ?? String(err));
  }
  const probeDoc = JSON.parse(probe.stdout || '{"streams":[]}');
  const streams = probeDoc.streams ?? [];
  const video = streams.find((s) => s.codec_type === 'video');
  const audio = streams.find((s) => s.codec_type === 'audio');
  const report = { frames: video ? Number(video.nb_read_frames) : null, hasAudio: Boolean(audio) };
  if (!video || report.frames !== plan.output.frames) {
    throw envMissing('VERIFY_DELIVERY', `落盘视频帧数必须 === plan.output.frames=${plan.output.frames}（实测 ${report.frames}）`, '/out', filePath);
  }
  if (expectAudio && !audio) throw envMissing('VERIFY_DELIVERY', '计划声明有音轨但落盘容器无音轨', '/out', filePath);
  if (!audio) return report;
  let loud;
  try {
    loud = await execFileAsync(ffmpeg, ['-hide_banner', '-nostdin', '-i', filePath, '-map', '0:a:0', '-vn', '-af', 'ebur128=peak=true', '-f', 'null', '-'], { encoding: 'utf8', timeout: 120000, maxBuffer: 32 * 1024 * 1024, windowsHide: true, signal });
  } catch (err) {
    throw envMissing('VERIFY_DELIVERY', '落盘音轨 ebur128 复测失败', '/out', err?.message ?? String(err));
  }
  const summary = /Summary:[\s\S]*?I:\s*(-?[\d.]+|-inf)\s*LUFS[\s\S]*?Peak:\s*(-?[\d.]+|-inf)\s*dB/.exec(loud.stderr || '');
  if (!summary) throw envMissing('VERIFY_DELIVERY', '落盘音轨 ebur128 复测无 Summary 输出', '/out', (loud.stderr || '').trim().slice(-400));
  const integrated = Number(summary[1]);
  const truePeak = Number(summary[2]);
  const targetLoudness = plan.audioPlan?.loudness ?? -14;
  const targetPeak = plan.audioPlan?.truePeak ?? -1;
  report.lufs = integrated;
  report.truePeakDbtp = truePeak;
  report.targets = { loudness: targetLoudness, truePeak: targetPeak };
  // BS.1770 积分以 400ms 块为窗：不足 1s 的短音轨 Integrated LUFS 是零填充测量伪影（编码前后都会失真），
  // 跳过积分门只保真峰值门；真交付片（秒级）不受影响。True Peak 是采样级量，任何时长都有效。
  // 防 Fail-Open：仅当「实测流时长 < 1s」且「计划时长 < 1s」才允许跳过；流缺 duration 时回退容器总时长，
  // 再退 plan.output.frames/fps，仍不可得按长片执行门禁（绝不把「缺失」当「短」）。
  const streamDuration = Number(audio.duration);
  const formatDuration = Number(probeDoc.format?.duration);
  const planDuration = planTargetDurationSec(plan);
  const measuredDuration = Number.isFinite(streamDuration) && streamDuration > 0
    ? streamDuration
    : Number.isFinite(formatDuration) && formatDuration > 0 ? formatDuration : planDuration;
  const isShortClip = Number.isFinite(measuredDuration) && measuredDuration < 1
    && Number.isFinite(planDuration) && planDuration < 1;
  if (!isShortClip && Math.abs(integrated - targetLoudness) > 1 + 1e-9) {
    throw envMissing('VERIFY_DELIVERY', `编码后 Integrated LUFS ${integrated.toFixed(1)} 偏离目标 ${targetLoudness} 超过 1 LU`, '/out', report);
  }
  if (isShortClip) report.lufsSkippedShortClip = true;
  if (truePeak > targetPeak + 1e-9) {
    throw envMissing('VERIFY_DELIVERY', `编码后 True Peak ${truePeak.toFixed(1)} dBTP 超过门限 ${targetPeak} dBTP`, '/out', report);
  }
  return report;
}

/**
 * 由 plan.output.frames/fps 推导目标时长（秒），用于音轨 apad+atrim 精确对齐。
 */
export function planTargetDurationSec(plan) {
  const [num, den] = String(plan.output.fps).split('/').map(Number);
  if (!Number.isFinite(num) || !Number.isFinite(den) || num <= 0) return null;
  return (plan.output.frames * den) / num;
}

async function cleanupFile(filePath) {
  if (!filePath) return;
  try {
    await fs.rm(filePath, { force: true, maxRetries: 5, retryDelay: 25 });
  } catch (err) {
    void err;
  }
}

/**
 * 原子写入合流用 .tmp.wav：失败（非 EEXIST）时清理半截文件；写完发现已关闭则清理并返回 null。
 */
export async function writeAtomicTempAudio(targetOut, masteredAudio, isClosed = () => false) {
  const candidateAudio = `${atomicTempPath(targetOut)}.wav`;
  try {
    await fs.writeFile(candidateAudio, encodeStereoFloatWav(masteredAudio), { flag: 'wx', mode: 0o600 });
  } catch (err) {
    if (err?.code !== 'EEXIST') await cleanupFile(candidateAudio);
    throw err;
  }
  if (isClosed()) {
    await cleanupFile(candidateAudio);
    return null;
  }
  return candidateAudio;
}

/**
 * 循环写满整个 buffer：FileHandle.write() 可能短写，逐段推进 offset 直到全部落盘；
 * 一次写 0 字节视为句柄异常，显式抛错，绝不静默截断。
 */
export async function writeAll(fh, bytes) {
  let offset = 0;
  while (offset < bytes.byteLength) {
    const { bytesWritten } = await fh.write(bytes, offset, bytes.byteLength - offset);
    if (!(bytesWritten > 0)) throw invalid(`文件写入未前进（已写 ${offset}/${bytes.byteLength} 字节）`, '/out');
    offset += bytesWritten;
  }
  return offset;
}

/**
 * 为 render() 建立流式落盘汇：
 * - 提供 muxFn 时按序接收帧、立即拷贝字节并流式写入临时文件后原子重命名；
 * - 无 muxFn 时仅允许 .rgba/.raw 裸像素或通过 core/comp/stream-mux.mjs 真 FFmpeg 容器封装（缺 ffmpeg Fail-Closed 抛 ENV_FFMPEG_MISSING）。
 */
export function createOutputSink(plan, opts = {}) {
  const { out, muxFn, signal, masteredAudio = null } = opts;
  if (muxFn !== undefined && typeof muxFn !== 'function') throw invalid('muxFn 必须是函数', '/muxFn', typeof muxFn);
  if (out !== undefined && (typeof out !== 'string' || !out.trim())) throw invalid('out 必须是非空文件路径', '/out', out);

  const targetOut = out ? path.resolve(out) : null;
  const ext = targetOut ? path.extname(targetOut).toLowerCase() : '';
  const useFfmpeg = Boolean(targetOut && !muxFn && CONTAINER_EXTS.has(ext));
  const useRawFile = Boolean(targetOut && !muxFn && RAW_EXTS.has(ext));

  if (targetOut && !muxFn && !useFfmpeg && !useRawFile) {
    throw invalid('未提供 muxFn 时仅允许容器扩展名（.mp4/.mov/.mkv/.webm）或裸像素扩展名（.rgba/.raw）', '/out', out);
  }

  let ffmpegBin = null;
  let encoders = null;
  let ffprobeBin = null;
  const muxOpts = { colorSpace: plan.output.colorSpace ?? 'bt709', targetDurationSec: masteredAudio ? planTargetDurationSec(plan) : null };
  if (useFfmpeg) {
    ffmpegBin = opts.ffmpeg ?? ffmpegPath;
    ffprobeBin = opts.ffprobe ?? ffmpegBins().ffprobe;
    encoders = probeFfmpegEncoders(ffmpegBin);
    if (!encoders.available) {
      throw envMissing('ENV_FFMPEG_MISSING', '需要可用的 ffmpeg 可执行文件（或显式提供 muxFn）', '/out', ffmpegBin);
    }
    // 提前校验视频与音频编码器是否齐备，避免渲染完才失败或静默丢音轨。
    containerCodecArgs(ext, 'probe', encoders, masteredAudio ? 'probe.wav' : null, masteredAudio?.sampleRate ?? 48000, muxOpts);
  }

  let handle = null;
  let tempOut = null;
  let tempAudio = null;
  let bytesWritten = 0;
  let mux = null;
  let muxPixFmt = null;
  let muxWidth = null;
  let muxHeight = null;
  let deliveryReport = null;
  let closed = false;

  async function ensureFileHandle() {
    if (handle) return handle;
    if (closed) return null;
    await fs.mkdir(path.dirname(targetOut), { recursive: true });
    if (closed) return null;
    const candidate = atomicTempPath(targetOut);
    const opened = await fs.open(candidate, 'wx', 0o666);
    if (closed) {
      try { await opened.close(); } catch (err) { void err; }
      await cleanupFile(candidate);
      return null;
    }
    tempOut = candidate;
    handle = opened;
    return handle;
  }

  return {
    /** finish() 落盘复测（ffprobe 帧数 + ebur128 响度/真峰值）的实测报告，无 ffmpeg 落盘时为 null。 */
    get deliveryReport() {
      return deliveryReport;
    },

    async writePacket(packet, context) {
      if (closed) return;
      if (muxFn) {
        const chunk = await muxFn(packet, context);
        if (closed) return;
        if (targetOut && chunk !== undefined && chunk !== null) {
          const copy = copyChunkBytes(chunk);
          if (copy.byteLength > 0) {
            const fh = await ensureFileHandle();
            if (!fh || closed) return;
            bytesWritten += await writeAll(fh, copy);
          }
        }
        return;
      }
      if (useRawFile) {
        const fh = await ensureFileHandle();
        if (!fh || closed) return;
        const copy = copyChunkBytes(packet.pixels);
        bytesWritten += await writeAll(fh, copy);
        return;
      }
      if (useFfmpeg) {
        if (!mux) {
          await fs.mkdir(path.dirname(targetOut), { recursive: true });
          if (closed) return;
          const candidateOut = atomicTempPath(targetOut);
          let candidateAudio = null;
          if (masteredAudio) {
            candidateAudio = await writeAtomicTempAudio(targetOut, masteredAudio, () => closed);
            if (!candidateAudio) return;
            // post-await closure recheck：await 恢复的微任务间隙内 abort() 可能已执行，此处到 openRawVideoMux 之间无 await。
            if (closed) {
              await cleanupFile(candidateAudio);
              return;
            }
          }
          tempOut = candidateOut;
          tempAudio = candidateAudio;
          const hasLinearShot = Array.isArray(plan.shots) && plan.shots.some((s) => s.colorRef === 'linear');
          muxPixFmt = (hasLinearShot || packet.format !== 'rgba8') ? 'gbrpf32le' : 'rgba';
          muxWidth = packet.width;
          muxHeight = packet.height;
          const args = containerCodecArgs(ext, tempOut, encoders, tempAudio, masteredAudio?.sampleRate ?? 48000, muxOpts);
          mux = openRawVideoMux({ ffmpeg: ffmpegBin, width: muxWidth, height: muxHeight, fps: plan.output.fps, pixFmt: muxPixFmt, args });
        }
        if (closed || !mux) return;
        if (packet.width !== muxWidth || packet.height !== muxHeight) {
          throw invalid(`帧尺寸 ${packet.width}x${packet.height} 与封装管道 ${muxWidth}x${muxHeight} 不一致`, '/output/size', [packet.width, packet.height]);
        }
        const bytes = packetToMuxBytes(packet, muxPixFmt);
        await mux.write(bytes);
        bytesWritten += bytes.byteLength;
      }
    },

    async finish() {
      if (!targetOut) return null;
      if (useFfmpeg) {
        if (!mux) throw invalid('未收到任何渲染帧，无法生成容器文件', '/out', out);
        try {
          await mux.finish();
          mux = null;
          if ((ext === '.mp4' || ext === '.m4v' || ext === '.mov') && !topLevelBoxesFile(tempOut).includes('ftyp')) {
            throw invalid('封装产物缺少有效 MP4 ftyp 盒', '/out', targetOut);
          }
          // Post-Encode 复测：帧数 / 音轨存在性 / AAC 响度真峰值，任何违约 Fail-Closed，绝不带病 rename 成交付产物。
          deliveryReport = await verifyContainerDelivery({ ffmpeg: ffmpegBin, ffprobe: ffprobeBin, filePath: tempOut, plan, expectAudio: Boolean(masteredAudio), signal });
          await renameWithRetry(tempOut, targetOut, signal);
          tempOut = null;
          return targetOut;
        } finally {
          const staleAudio = tempAudio;
          tempAudio = null;
          await cleanupFile(staleAudio);
          if (tempOut) {
            const staleOut = tempOut;
            tempOut = null;
            await cleanupFile(staleOut);
          }
        }
      }
      if (!handle || bytesWritten === 0) {
        await this.abort();
        throw invalid('落盘需要 muxFn 产生媒体字节', '/out', out);
      }
      await handle.sync();
      await handle.close();
      handle = null;
      await renameWithRetry(tempOut, targetOut, signal);
      tempOut = null;
      return targetOut;
    },

    async abort(reason) {
      if (closed) return;
      closed = true;
      if (mux) {
        const activeMux = mux;
        mux = null;
        try { await activeMux.abort(reason); } catch (err) { void err; }
      }
      if (handle) {
        const activeHandle = handle;
        handle = null;
        try { await activeHandle.close(); } catch (err) { void err; }
      }
      const staleAudio = tempAudio;
      tempAudio = null;
      await cleanupFile(staleAudio);
      if (tempOut) {
        const stale = tempOut;
        tempOut = null;
        await cleanupFile(stale);
      }
    },
  };
}
