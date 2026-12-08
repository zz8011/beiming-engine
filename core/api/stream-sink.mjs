// 北冥引擎 · CompiledPlan 严格校验、输出流原子写入与 FFmpeg 容器流式封装。
// SPDX-License-Identifier: MIT
import fs from 'node:fs/promises';
import path from 'node:path';
import { plainRecord } from '../kernel/errors.mjs';
import { openRawVideoMux } from '../comp/stream-mux.mjs';
import { topLevelBoxesFile } from '../comp/faststart.mjs';
import { atomicTempPath } from '../foundation/index.mjs';
import { renameWithRetry } from '../foundation/atomic-fs.mjs';
import { ffmpegPath } from '../foundation/config.mjs';
import { assertPlainObject, envMissing, invalid } from './errors-helper.mjs';
import { containerCodecArgs, encodeStereoFloatWav, packetToMuxBytes, probeFfmpegEncoders } from './mux-codec.mjs';

const LOCK_HASH_RE = /^sha256:[0-9a-f]{64}$/;
const FPS_RE = /^[1-9]\d*\/[1-9]\d*$/;
const SHOT_ID_RE = /^[a-z][a-z0-9_-]*$/;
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
    if (typeof shot.id !== 'string' || !SHOT_ID_RE.test(shot.id) || seenIds.has(shot.id)) {
      throw invalid('镜头 id 必须唯一且匹配 ^[a-z][a-z0-9_-]*$', `${at}/id`, shot.id);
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
  if (useFfmpeg) {
    ffmpegBin = opts.ffmpeg ?? ffmpegPath;
    encoders = probeFfmpegEncoders(ffmpegBin);
    if (!encoders.available) {
      throw envMissing('ENV_FFMPEG_MISSING', '需要可用的 ffmpeg 可执行文件（或显式提供 muxFn）', '/out', ffmpegBin);
    }
    // 提前校验视频与音频编码器是否齐备，避免渲染完才失败或静默丢音轨。
    containerCodecArgs(ext, 'probe', encoders, masteredAudio ? 'probe.wav' : null, masteredAudio?.sampleRate ?? 48000);
  }

  let handle = null;
  let tempOut = null;
  let tempAudio = null;
  let bytesWritten = 0;
  let mux = null;
  let muxPixFmt = null;
  let muxWidth = null;
  let muxHeight = null;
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
          const args = containerCodecArgs(ext, tempOut, encoders, tempAudio, masteredAudio?.sampleRate ?? 48000);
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
