// 北冥引擎 · 流式重排帧执行桥与音轨加载/归一化辅助。
// SPDX-License-Identifier: MIT
import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { CoreError, plainRecord } from '../kernel/errors.mjs';
import { frameToSampleIndex } from '../kernel/time.mjs';
import { createRenderBackendRegistry, validateFramePacket } from '../kernel/spi.mjs';
import { openRawVideoMux } from '../comp/stream-mux.mjs';
import { topLevelBoxesFile } from '../comp/faststart.mjs';
import { createSqliteJobStore, createLocalExecutor } from '../jobs/index.mjs';
import { createLogger } from '../foundation/index.mjs';
import { renameWithRetry } from '../foundation/atomic-fs.mjs';
import { ffmpegPath } from '../foundation/config.mjs';
import { attachEnvelope, envMissing, invalid, newRunId, notFound, validateRunId } from './errors-helper.mjs';
import { pixelHash, spatialMeta, wavInfo } from './media-inspect.mjs';
import { containerCodecArgs, packetToMuxBytes, probeFfmpegEncoders } from './mux-codec.mjs';
import { copyChunkBytes, writeAll } from './stream-sink.mjs';
import { resolveSandboxPath } from './transport.mjs';

const STREAM_RAW_EXTS = new Set(['.rgba', '.raw']);
const STREAM_CONTAINER_EXTS = new Set(['.mp4', '.m4v', '.mov', '.mkv', '.webm']);

async function unlinkPartFile(filePath) {
  if (!filePath) return;
  try { await fs.rm(filePath, { force: true, maxRetries: 5, retryDelay: 25 }); } catch (err) { void err; }
}

/** 流式模式直写原子汇：写入 `<out>.part.<pid>.<rand>`，全部 expectedFrames 写完且 mux 退出 0 才原子 rename；任何异常立刻杀 mux 并删临时文件。 */
function createStreamingPartWriter(plan, opts) {
  const { out, muxFn, signal } = opts;
  if (muxFn !== undefined && typeof muxFn !== 'function') throw invalid('muxFn 必须是函数', '/muxFn', typeof muxFn);
  if (typeof out !== 'string' || !out.trim()) throw invalid('out 必须是非空文件路径', '/out', out);
  const targetOut = path.resolve(out);
  const ext = path.extname(targetOut).toLowerCase();
  const useFfmpeg = Boolean(!muxFn && STREAM_CONTAINER_EXTS.has(ext));
  const useRawFile = Boolean(!muxFn && STREAM_RAW_EXTS.has(ext));
  if (!muxFn && !useFfmpeg && !useRawFile) throw invalid('流式输出未提供 muxFn 时仅允许容器扩展名或 .rgba/.raw', '/out', out);
  let ffmpegBin = null, encoders = null;
  if (useFfmpeg) {
    ffmpegBin = opts.ffmpeg ?? ffmpegPath;
    encoders = probeFfmpegEncoders(ffmpegBin);
    if (!encoders.available) throw envMissing('ENV_FFMPEG_MISSING', '需要可用的 ffmpeg 可执行文件（或显式提供 muxFn）', '/out', ffmpegBin);
    containerCodecArgs(ext, 'probe', encoders, null, 48000);
  }
  const partPath = `${targetOut}.part.${process.pid}.${randomBytes(4).toString('hex')}`;
  let handle = null, mux = null, muxPixFmt = null, bytesWritten = 0, partCreated = false, closed = false;

  const cleanupPart = async () => { if (partCreated) { partCreated = false; await unlinkPartFile(partPath); } };
  async function ensureHandle() {
    if (handle || closed) return handle;
    await fs.mkdir(path.dirname(targetOut), { recursive: true });
    if (closed) return null;
    const opened = await fs.open(partPath, 'wx', 0o666);
    partCreated = true;
    if (closed) {
      try { await opened.close(); } catch (err) { void err; }
      await cleanupPart();
      return null;
    }
    handle = opened;
    return handle;
  }

  return {
    partPath,
    async writePacket(packet, context) {
      if (closed) return;
      if (muxFn || useRawFile) {
        const raw = muxFn ? await muxFn(packet, context) : packet.pixels;
        if (closed || raw === undefined || raw === null) return;
        const copy = copyChunkBytes(raw);
        if (copy.byteLength === 0) return;
        const fh = await ensureHandle();
        if (!fh || closed) return;
        bytesWritten += await writeAll(fh, copy);
        return;
      }
      if (!mux) {
        await fs.mkdir(path.dirname(targetOut), { recursive: true });
        if (closed) return;
        partCreated = true;
        const hasLinear = Array.isArray(plan.shots) && plan.shots.some((s) => s.colorRef === 'linear');
        muxPixFmt = (hasLinear || packet.format !== 'rgba8') ? 'gbrpf32le' : 'rgba';
        const args = containerCodecArgs(ext, partPath, encoders, null, 48000);
        mux = openRawVideoMux({ ffmpeg: ffmpegBin, width: packet.width, height: packet.height, fps: plan.output.fps, pixFmt: muxPixFmt, args });
      }
      if (closed || !mux) return;
      const bytes = packetToMuxBytes(packet, muxPixFmt);
      await mux.write(bytes);
      bytesWritten += bytes.byteLength;
    },
    async finish() {
      if (closed) return null;
      try {
        if (useFfmpeg) {
          if (!mux) throw invalid('未收到任何渲染帧，无法生成容器文件', '/out', out);
          await mux.finish();
          mux = null;
          if ((ext === '.mp4' || ext === '.m4v' || ext === '.mov') && !topLevelBoxesFile(partPath).includes('ftyp')) {
            throw invalid('封装产物缺少有效 MP4 ftyp 盒', '/out', targetOut);
          }
        } else {
          if (!handle || bytesWritten === 0) { await this.abort(); throw invalid('流式落盘未产生任何媒体字节', '/out', out); }
          await handle.sync();
          await handle.close();
          handle = null;
        }
        await renameWithRetry(partPath, targetOut, signal);
        partCreated = false;
        return targetOut;
      } catch (error) {
        await this.abort(error);
        throw error;
      }
    },
    async abort(reason) {
      if (closed) return;
      closed = true;
      if (mux) { const m = mux; mux = null; try { await m.abort(reason); } catch (err) { void err; } }
      if (handle) { const h = handle; handle = null; try { await h.close(); } catch (err) { void err; } }
      await cleanupPart();
    },
  };
}

function duplicateFrameError(frame) {
  return attachEnvelope(new CoreError({
    code: 'VERIFY_DUPLICATE_FRAME', path: '/frames', received: frame,
    expected: '每个帧号在流式模式中仅允许到达一次', message: `流式模式收到重复帧 ${frame}`,
  }));
}

function extractShardPackets(shard) {
  if (Array.isArray(shard)) return shard;
  if (plainRecord(shard)) {
    if (Array.isArray(shard.frames)) return shard.frames;
    if (Array.isArray(shard.packets)) return shard.packets;
    if (Number.isSafeInteger(shard.frame)) return [shard];
  }
  throw invalid('onShardReady 分片载荷必须是 FramePacket、数组或含 frames/packets 的对象', '/shard', shard);
}

export const DEFAULT_BACKEND_REGISTRY = createRenderBackendRegistry();

export function registryFor(opts = {}) {
  return opts.backendRegistry ?? opts.backends ?? DEFAULT_BACKEND_REGISTRY;
}

export function resolveRunId(opts = {}) {
  return opts.runId === undefined ? newRunId() : validateRunId(opts.runId, '/runId');
}

function toFloatChannel(channel, at) {
  if (channel instanceof Float32Array) return channel;
  if (ArrayBuffer.isView(channel) || Array.isArray(channel)) return Float32Array.from(channel);
  throw invalid('声道必须是 Float32Array 或数字数组', at, typeof channel);
}

export function audioChannels(audio) {
  if (!audio) return null;
  if (!plainRecord(audio)) throw invalid('audio 必须是含等长 left/right PCM 的对象', '/audio', audio);
  if (!audio.left || !audio.right) throw invalid('audio 必须提供等长 left/right PCM', '/audio');
  const left = toFloatChannel(audio.left, '/audio/left');
  const right = toFloatChannel(audio.right, '/audio/right');
  if (left.length !== right.length) {
    throw invalid('audio 左右声道长度必须相等', '/audio', { left: left.length, right: right.length });
  }
  const sampleRate = audio.sampleRate ?? 48000;
  if (!Number.isFinite(sampleRate) || sampleRate <= 0) {
    throw invalid('audio.sampleRate 必须是有限正数', '/audio/sampleRate', sampleRate);
  }
  for (let i = 0; i < left.length; i++) {
    if (!Number.isFinite(left[i]) || !Number.isFinite(right[i])) {
      throw invalid('audio PCM 样本必须是有限数', '/audio', i);
    }
  }
  return { left, right, sampleRate, channels: 2 };
}

export function cloneTypedPixels(pixels) {
  if (pixels instanceof Float32Array) {
    const out = new Float32Array(pixels.length);
    out.set(pixels);
    return out;
  }
  if (pixels instanceof Uint16Array) {
    const out = new Uint16Array(pixels.length);
    out.set(pixels);
    return out;
  }
  const out = new Uint8Array(pixels.length);
  out.set(pixels);
  return out;
}

function resampleChannel(src, srcRate, targetRate) {
  if (srcRate === targetRate || src.length === 0) return src;
  const dstLen = Math.max(1, Math.round((src.length * targetRate) / srcRate));
  const out = new Float32Array(dstLen);
  const ratio = srcRate / targetRate;
  const last = src.length - 1;
  for (let i = 0; i < dstLen; i++) {
    const pos = i * ratio;
    const idx = Math.floor(pos);
    const frac = pos - idx;
    const s0 = idx <= last ? src[idx] : src[last];
    const s1 = idx + 1 <= last ? src[idx + 1] : s0;
    out[i] = s0 + (s1 - s0) * frac;
  }
  return out;
}

export async function loadDeclaredTracks(plan, opts) {
  const tracks = plan?.audioPlan?.tracks;
  if (!Array.isArray(tracks) || tracks.length === 0) return null;
  const targetSampleRate = plan.audioPlan?.sampleRate ?? 48000;
  const loaded = [];
  // limit 是混音上限：显式 totalSamples 或按 plan.output.frames/fps 推导的目标采样数（推导即契约上限）。
  // 超长 WAV 必须在这里截断到片内，绝不做整条母带后再裁——否则片外尾音参与响度归一化，
  // 交付段实测会偏离目标 LUFS（Codex：2s 计划 + 4s 前弱后强 WAV 母带后交付段 -33.66 LUFS）。
  const hasDeclaredLimit = plan.audioPlan?.totalSamples !== undefined && plan.audioPlan?.totalSamples !== null;
  let limit;
  if (hasDeclaredLimit) {
    limit = Number(plan.audioPlan.totalSamples);
    if (!Number.isSafeInteger(limit) || limit < 0) {
      throw invalid('audioPlan.totalSamples 必须是非负安全整数', '/audioPlan/totalSamples', plan.audioPlan.totalSamples);
    }
  } else {
    try {
      limit = frameToSampleIndex(plan.output.frames, plan.output.fps, targetSampleRate);
    } catch {
      throw invalid('plan.output.frames/fps 无法推导音轨目标采样数，请在 audioPlan 声明 totalSamples', '/audioPlan/totalSamples', undefined);
    }
  }
  const maxSamples = limit;
  for (let i = 0; i < tracks.length; i++) {
    const track = tracks[i];
    const at = `/audio/tracks/${i}/path`;
    const filePath = opts.transportSandboxed
      ? await resolveSandboxPath(opts.sandboxRoot, track.path, { mode: 'read', at })
      : path.resolve(track.path);
    if (!filePath.toLowerCase().endsWith('.wav')) {
      throw invalid('声明的音轨文件当前仅支持 WAV 格式', at, track.path);
    }
    let bytes;
    try {
      bytes = await fs.readFile(filePath);
    } catch (err) {
      if (err?.code === 'ENOENT') throw notFound(`声明的音轨文件不存在: ${track.path}`, at, track.path);
      throw err;
    }
    const wav = wavInfo(bytes);
    const resampledLeft = resampleChannel(wav.left, wav.sampleRate, targetSampleRate);
    const resampledRight = resampleChannel(wav.right, wav.sampleRate, targetSampleRate);
    const offset = Number(track.sampleIndex ?? 0);
    if (!Number.isSafeInteger(offset) || offset < 0) {
      throw invalid('音轨采样偏移必须是非负安全整数', `/audio/tracks/${i}/sampleIndex`, track.sampleIndex);
    }
    loaded.push({ left: resampledLeft, right: resampledRight, offset, gain: 10 ** ((track.gainDb ?? 0) / 20) });
  }
  const left = new Float32Array(maxSamples), right = new Float32Array(maxSamples);
  for (const { left: srcL, right: srcR, offset, gain } of loaded) {
    if (offset >= maxSamples) continue;
    const end = Math.min(srcL.length, maxSamples - offset);
    for (let i = 0; i < end; i++) {
      left[offset + i] += srcL[i] * gain;
      right[offset + i] += srcR[i] * gain;
    }
  }
  return { left, right, sampleRate: targetSampleRate, channels: 2 };
}

/**
 * 经 LocalExecutor 执行渲染并在消费侧按帧号做流式重排：
 * - 多镜头跨 deviceClass（如 cpu -> gpu -> cpu）乱序到达时，缓存提前帧并在 nextExpectedFrame 齐备后按序投递；
 * - 投递后立即释放像素引用，仅在 preview 或 keepPixels=true 时保留像素数组；
 * - LocalExecutor 使用独立临时目录作为内部兜底，绝不在 process.cwd() 创建 ./runs/。
 * - 支持通过 opts.executor 或 opts.createExecutor 注入外部（异构集群）执行器；外部执行器直接带回的帧与 renderFrame 帧走同一入队/有序投递路径。
 */
export async function captureRun(plan, opts, { selected = null, keepPixels = false, onOrderedPacket = null, onAbort = null, inspect = false, aov = undefined } = {}) {
  const registry = registryFor(opts);
  const ownStore = !opts.jobStore;
  const store = opts.jobStore ?? await createSqliteJobStore(':memory:');
  const id = resolveRunId(opts);
  const logger = opts.logger ?? createLogger({ runId: id, filmId: plan.id, stage: 'api', sink: opts.logSink });
  const expectedFrames = selected
    ? [...selected].sort((a, b) => a - b)
    : Array.from({ length: plan.output.frames }, (_, i) => i);
  const expectedSet = new Set(expectedFrames);
  const isStreaming = opts.streaming === true;
  const streamingWriter = (isStreaming && opts.out && !onOrderedPacket)
    ? createStreamingPartWriter(plan, opts)
    : null;
  const pendingByFrame = new Map();
  const seenFrames = new Set();
  const summaries = new Map();
  const sourceShots = new Map();
  let nextCursor = 0;
  let deliveryChain = Promise.resolve();
  let closed = false;
  let abortCleanup;
  let streamError = null;

  const abortDownstream = async (reason) => {
    closed = true;
    pendingByFrame.clear();
    if (streamingWriter) {
      try { await streamingWriter.abort(reason); } catch (abortErr) { void abortErr; }
    }
    if (typeof onAbort === 'function') {
      try { await onAbort(reason); } catch (abortErr) { void abortErr; }
    }
  };

  const startAbort = (reason) => (abortCleanup ??= abortDownstream(reason));
  const onSignal = () => { void startAbort(opts.signal.reason); };

  let shots = plan.shots;
  if (selected) {
    shots = selected.map((frame, i) => {
      const source = plan.shots.find((shot) => frame >= shot.in && frame < shot.out);
      const previewShotId = `preview_${i}`;
      sourceShots.set(previewShotId, source);
      return { ...source, id: previewShotId, in: frame, out: frame + 1 };
    });
  }

  const sessions = new Map();

  // 帧尺寸统一校验：renderFrame 直送、流式分片与外部执行器批量带回共用，
  // 任一帧尺寸与 plan.output.size 不一致都在入队/投递/落盘前整批拒收。
  const validatePacketDimensions = (packet) => {
    const expectedSize = plan?.output?.size;
    if (Array.isArray(expectedSize) && expectedSize.length === 2
        && (packet.width !== expectedSize[0] || packet.height !== expectedSize[1])) {
      throw invalid(`与 plan.output.size 一致的帧尺寸 ${expectedSize[0]}x${expectedSize[1]}`,
        '/output/size', `${packet.width}x${packet.height}`);
    }
  };

  const assertStreamFrame = (frame, extraSeen = null) => {
    if (!expectedSet.has(frame)) throw invalid('流式分片帧号必须在 expectedFrames 范围内', '/frames', frame);
    if (seenFrames.has(frame) || summaries.has(frame) || pendingByFrame.has(frame) || extraSeen?.has(frame)) {
      throw duplicateFrameError(frame);
    }
  };

  // 单帧入队 + 按连续帧游标 nextCursor 滑动窗口有序投递：renderFrame、onShardReady 与外部执行器直返帧共用。
  const enqueuePacket = (packet, { rejectDuplicate = false } = {}) => {
    if (closed) return;
    validatePacketDimensions(packet);
    if (rejectDuplicate) assertStreamFrame(packet.frame);
    seenFrames.add(packet.frame);
    const meta = spatialMeta(packet);
    const sha256 = pixelHash(packet);
    const ownedPixels = cloneTypedPixels(packet.pixels);
    const ownedPacket = { ...packet, pixels: ownedPixels };
    const colorRefField = packet.colorRef !== undefined ? { colorRef: packet.colorRef } : {};
    summaries.set(packet.frame, keepPixels
      ? { frame: packet.frame, width: packet.width, height: packet.height, colorSpace: packet.colorSpace, ...colorRefField, format: packet.format, pixels: cloneTypedPixels(ownedPixels), sha256, meta, telemetry: packet.telemetry ?? null, ...(packet.aux?.size ? { aux: packet.aux } : {}) }
      : { frame: packet.frame, width: packet.width, height: packet.height, colorSpace: packet.colorSpace, ...colorRefField, format: packet.format, sha256, meta });
    pendingByFrame.set(packet.frame, ownedPacket);
    deliveryChain = deliveryChain.then(async () => {
      if (closed) return;
      while (!closed && nextCursor < expectedFrames.length && pendingByFrame.has(expectedFrames[nextCursor])) {
        opts.signal?.throwIfAborted();
        const targetFrame = expectedFrames[nextCursor++];
        const ready = pendingByFrame.get(targetFrame);
        pendingByFrame.delete(targetFrame);
        if (streamingWriter) await streamingWriter.writePacket(ready, { plan, frame: targetFrame });
        if (onOrderedPacket) await onOrderedPacket(ready, { plan, frame: targetFrame });
        if (closed) { ready.pixels = null; return; }
        opts.signal?.throwIfAborted();
        if (opts.onPacket) await opts.onPacket(ready, { plan, frame: targetFrame });
        ready.pixels = null;
      }
    });
    return deliveryChain;
  };

  const handleShardReady = async (shard) => {
    if (streamError) throw streamError;
    try {
      opts.signal?.throwIfAborted();
      if (closed) throw invalid('流式运行已关闭，拒绝继续接收分片', '/shard');
      const batchSeen = new Set();
      const validated = extractShardPackets(shard).map((entry) => {
        const packet = validateFramePacket(entry);
        validatePacketDimensions(packet);
        assertStreamFrame(packet.frame, batchSeen);
        batchSeen.add(packet.frame);
        return packet;
      });
      for (const packet of validated) {
        opts.signal?.throwIfAborted();
        await enqueuePacket(packet, { rejectDuplicate: true });
      }
    } catch (err) {
      streamError ??= err;
      await startAbort(err);
      throw err;
    }
  };

  const backends = {
    get(backendId) {
      if (!sessions.has(backendId)) {
        const backend = registry.get(backendId);
        if (!backend) throw envMissing('ENV_BACKEND_MISSING', `由运行时注册后端 ${backendId} 的实现`, '/shots/backend', backendId);
        const wrapped = Object.create(backend, {
          id: { value: backend.id, enumerable: true },
          deviceClass: { value: backend.deviceClass, enumerable: true },
          ...(backend.capabilities !== undefined ? { capabilities: { value: backend.capabilities, enumerable: true } } : {}),
          open: {
            enumerable: true,
            async value(shot, signal) {
              const sourceShot = sourceShots.get(shot.id);
              const { env: shotEnv, ...restShot } = shot;
              const hasEnv = shotEnv !== undefined || opts.env !== undefined;
              const forwardShot = {
                ...restShot,
                ...(sourceShot
                  ? {
                    id: sourceShot.id,
                    in: sourceShot.in,
                    out: sourceShot.out,
                    start: sourceShot.in,
                    end: sourceShot.out,
                  }
                  : {}),
                output: shot.output ?? plan.output,
                module: shot.module ?? sourceShot?.module,
                colorRef: shot.colorRef ?? sourceShot?.colorRef,
                ...(hasEnv ? { env: shotEnv ?? opts.env } : {}),
              };
              const session = await backend.open(forwardShot, signal);
              return Object.create(session, {
                renderFrame: {
                  enumerable: true,
                  async value(frame, frameOpts) {
                    if (closed) return null;
                    const raw = await session.renderFrame(frame, frameOpts);
                    if (closed) return null;
                    const packet = validateFramePacket(raw);
                    await enqueuePacket(packet);
                    return packet;
                  },
                },
                close: {
                  enumerable: true,
                  async value() { await session.close(); },
                },
              });
            },
          },
        });
        sessions.set(backendId, wrapped);
      }
      return sessions.get(backendId);
    },
  };

  const execScratch = path.join(os.tmpdir(), `bm-exec-${id}-${randomBytes(4).toString('hex')}`);
  let failed = false;
  let failReason = null;
  try {
    opts.signal?.addEventListener('abort', onSignal, { once: true });
    opts.signal?.throwIfAborted();
    // 外部执行器注入：executor 与 createExecutor 互斥；结果必须是带 execute 方法的非空对象（Fail-Closed）。
    if (opts.executor !== undefined && opts.createExecutor !== undefined) {
      throw invalid('executor 与 createExecutor 不能同时传入', '/options/executor', { executor: typeof opts.executor, createExecutor: typeof opts.createExecutor });
    }
    let executor;
    if (opts.createExecutor !== undefined) {
      if (typeof opts.createExecutor !== 'function') {
        throw invalid('createExecutor 必须是函数', '/options/createExecutor', typeof opts.createExecutor);
      }
      executor = await opts.createExecutor({ backends, jobStore: store, concurrency: 1, envSnapshot: opts.envSnapshot ?? {}, logger });
    } else if (opts.executor !== undefined) {
      executor = opts.executor;
    } else {
      executor = createLocalExecutor({
        backends,
        jobStore: store,
        concurrency: 1,
        envSnapshot: opts.envSnapshot ?? {},
        logger,
      });
    }
    if (!executor || typeof executor !== 'object' || typeof executor.execute !== 'function') {
      throw invalid('executor 必须是非空对象且具备可调用的 execute 方法', '/options/executor', executor === null ? null : typeof executor);
    }
    const job = await executor.execute(
      { ...plan, jobId: id, shots },
      {
        outDir: execScratch,
        jobId: id,
        signal: opts.signal,
        backends,
        selectedFrames: selected ?? null,
        ...(aov !== undefined ? { aov } : {}),
        ...(inspect ? { inspect: true } : {}),
        onShardReady: isStreaming ? handleShardReady : undefined,
      },
    );
    if (streamError) throw streamError;
    opts.signal?.throwIfAborted();
    // 方式 B：外部执行器（如远程集群）自己调度 worker 并把未经过 renderFrame 的帧直接带回 job.frames / job.packets。
    // 非对象条目（如 LocalExecutor 的帧号数组）与已进入 summaries 的帧一律跳过，其余按 expectedFrames 顺序走同一入队/投递路径。
    const returned = new Map();
    for (const list of [job?.frames, job?.packets]) {
      if (!Array.isArray(list)) continue;
      for (const entry of list) {
        if (entry === null || typeof entry !== 'object') continue;
        if (summaries.has(entry.frame)) continue;
        returned.set(entry.frame, entry);
      }
    }
    const incompleteFramesError = (missing, received) => attachEnvelope(new CoreError({
      code: 'VERIFY_INCOMPLETE_FRAMES',
      path: '/frames',
      expected: expectedFrames.length,
      received,
      message: `执行器返回的帧集不完整：期望 ${expectedFrames.length} 帧，实际 ${received} 帧，缺失 [${missing.join(', ')}]`,
    }));
    // 先校验全部由外部执行器带回的 packet，并在投递任何帧前核对 expectedFrames 完整性；
    // 避免中途某帧校验失败或缺帧时提前触发 enqueuePacket / onOrderedPacket / sink.writePacket / opts.onPacket。
    const toEnqueue = [];
    for (const frameNum of expectedFrames) {
      if (summaries.has(frameNum)) continue;
      const entry = returned.get(frameNum);
      if (entry === undefined) continue;
      const packet = validateFramePacket(entry);
      validatePacketDimensions(packet);
      toEnqueue.push(packet);
    }
    const missingBeforeDelivery = expectedFrames.filter((frameNum) => !summaries.has(frameNum) && !returned.has(frameNum));
    if (missingBeforeDelivery.length > 0) {
      throw incompleteFramesError(missingBeforeDelivery, expectedFrames.length - missingBeforeDelivery.length);
    }
    for (const packet of toEnqueue) {
      opts.signal?.throwIfAborted();
      await enqueuePacket(packet);
    }
    await deliveryChain;
    opts.signal?.throwIfAborted();
    // 投递链排空后复核 expectedFrames 完整性，残缺或空帧集一律抛 VERIFY_INCOMPLETE_FRAMES 拒收。
    if (nextCursor !== expectedFrames.length || summaries.size !== expectedFrames.length) {
      const missing = expectedFrames.filter((frameNum) => !summaries.has(frameNum));
      throw incompleteFramesError(missing, summaries.size);
    }
    const writtenPath = streamingWriter ? await streamingWriter.finish() : null;
    const frames = expectedFrames.map((frameNum) => summaries.get(frameNum)).filter(Boolean);
    return writtenPath ? { id, job, frames, out: writtenPath } : { id, job, frames };
  } catch (err) {
    failed = true;
    failReason = opts.signal?.aborted ? opts.signal.reason : err;
    throw failReason;
  } finally {
    opts.signal?.removeEventListener('abort', onSignal);
    closed = true;
    pendingByFrame.clear();
    if (failed || opts.signal?.aborted) {
      await startAbort(failReason ?? opts.signal?.reason);
    }
    // 先置关闭标记并（失败/取消时）先行触发 onAbort / streamingWriter.abort 解除下游背压，再循环排空在途投递链，杜绝死等与失败后的残档与回调。
    let drained = null;
    while (drained !== deliveryChain) {
      drained = deliveryChain;
      await drained.catch(() => {});
    }
    if (ownStore) await store.close();
    try {
      await fs.rm(execScratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 });
    } catch (err) {
      if (err?.code !== 'ENOENT') logger.error(err, { stage: 'api', code: 'SCRATCH_CLEANUP_FAILED' });
    }
  }
}
