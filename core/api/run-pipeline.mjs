// 北冥引擎 · 流式重排帧执行桥与音轨加载/归一化辅助。
// SPDX-License-Identifier: MIT
import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { plainRecord } from '../kernel/errors.mjs';
import { createRenderBackendRegistry, validateFramePacket } from '../kernel/spi.mjs';
import { createSqliteJobStore, createLocalExecutor } from '../jobs/index.mjs';
import { createLogger } from '../foundation/index.mjs';
import { envMissing, invalid, newRunId, notFound, validateRunId } from './errors-helper.mjs';
import { pixelHash, spatialMeta, wavInfo } from './media-inspect.mjs';
import { resolveSandboxPath } from './transport.mjs';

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

export async function loadDeclaredTracks(plan, opts) {
  const tracks = plan?.audioPlan?.tracks;
  if (!Array.isArray(tracks) || tracks.length === 0) return null;
  const loaded = [];
  let maxSamples = Number(plan.audioPlan.totalSamples ?? 0);
  let baseRate = null;
  for (let i = 0; i < tracks.length; i++) {
    const track = tracks[i];
    const at = `/audio/tracks/${i}/path`;
    const filePath = opts.transportSandboxed
      ? await resolveSandboxPath(opts.sandboxRoot, track.path, { mode: 'read', at })
      : path.resolve(track.path);
    let bytes;
    try {
      bytes = await fs.readFile(filePath);
    } catch (err) {
      if (err?.code === 'ENOENT') throw notFound(`声明的音轨文件不存在: ${track.path}`, at, track.path);
      throw err;
    }
    if (!filePath.toLowerCase().endsWith('.wav')) {
      throw invalid('声明的音轨文件当前仅支持 WAV 格式', at, track.path);
    }
    const wav = wavInfo(bytes);
    if (baseRate === null) baseRate = wav.sampleRate;
    else if (wav.sampleRate !== baseRate) {
      throw invalid('多条声明音轨的采样率必须一致', at, { expected: baseRate, received: wav.sampleRate });
    }
    const offset = Number(track.sampleIndex ?? 0);
    maxSamples = Math.max(maxSamples, offset + wav.left.length);
    loaded.push({ wav, offset, gain: 10 ** ((track.gainDb ?? 0) / 20) });
  }
  const left = new Float32Array(maxSamples), right = new Float32Array(maxSamples);
  for (const { wav, offset, gain } of loaded) {
    for (let i = 0; i < wav.left.length; i++) {
      left[offset + i] += wav.left[i] * gain;
      right[offset + i] += wav.right[i] * gain;
    }
  }
  return { left, right, sampleRate: baseRate ?? plan.audioPlan.sampleRate ?? 48000, channels: 2 };
}

/**
 * 经 LocalExecutor 执行渲染并在消费侧按帧号做流式重排：
 * - 多镜头跨 deviceClass（如 cpu -> gpu -> cpu）乱序到达时，缓存提前帧并在 nextExpectedFrame 齐备后按序投递；
 * - 投递后立即释放像素引用，仅在 preview 或 keepPixels=true 时保留像素数组；
 * - LocalExecutor 使用独立临时目录作为内部兜底，绝不在 process.cwd() 创建 ./runs/。
 */
export async function captureRun(plan, opts, { selected = null, keepPixels = false, onOrderedPacket = null } = {}) {
  const registry = registryFor(opts);
  const ownStore = !opts.jobStore;
  const store = opts.jobStore ?? await createSqliteJobStore(':memory:');
  const id = resolveRunId(opts);
  const logger = opts.logger ?? createLogger({ runId: id, filmId: plan.id, stage: 'api', sink: opts.logSink });
  const expectedFrames = selected
    ? [...selected].sort((a, b) => a - b)
    : Array.from({ length: plan.output.frames }, (_, i) => i);
  const pending = new Map();
  const summaries = new Map();
  let nextIdx = 0;
  let deliveryChain = Promise.resolve();

  const sessions = new Map();
  const backends = {
    get(backendId) {
      if (!sessions.has(backendId)) {
        const backend = registry.get(backendId);
        if (!backend) throw envMissing('ENV_BACKEND_MISSING', `由运行时注册后端 ${backendId} 的实现`, '/shots/backend', backendId);
        sessions.set(backendId, {
          ...backend,
          async open(shot, signal) {
            const session = await backend.open(shot, signal);
            return {
              ...session,
              async renderFrame(frame, frameOpts) {
                const packet = validateFramePacket(await session.renderFrame(frame, frameOpts));
                const meta = spatialMeta(packet);
                const sha256 = pixelHash(packet);
                const ownedPixels = packet.pixels.slice();
                const ownedPacket = { ...packet, pixels: ownedPixels };
                summaries.set(packet.frame, keepPixels
                  ? { frame: packet.frame, width: packet.width, height: packet.height, format: packet.format, pixels: ownedPixels.slice(), sha256, meta }
                  : { frame: packet.frame, width: packet.width, height: packet.height, format: packet.format, sha256, meta });
                pending.set(packet.frame, ownedPacket);
                deliveryChain = deliveryChain.then(async () => {
                  while (nextIdx < expectedFrames.length && pending.has(expectedFrames[nextIdx])) {
                    const targetFrame = expectedFrames[nextIdx++];
                    const ready = pending.get(targetFrame);
                    pending.delete(targetFrame);
                    if (onOrderedPacket) await onOrderedPacket(ready, { plan, frame: targetFrame });
                    if (opts.onPacket) await opts.onPacket(ready, { plan, frame: targetFrame });
                    ready.pixels = null;
                  }
                });
                await deliveryChain;
                return packet;
              },
              async close() { await session.close(); },
            };
          },
        });
      }
      return sessions.get(backendId);
    },
  };

  let shots = plan.shots;
  if (selected) {
    shots = selected.map((frame, i) => {
      const source = plan.shots.find((shot) => frame >= shot.in && frame < shot.out);
      return { ...source, id: `preview_${i}`, in: frame, out: frame + 1 };
    });
  }

  const execScratch = path.join(os.tmpdir(), `bm-exec-${id}-${randomBytes(4).toString('hex')}`);
  try {
    const executor = createLocalExecutor({
      backends,
      jobStore: store,
      concurrency: 1,
      envSnapshot: opts.envSnapshot ?? {},
      logger,
    });
    const job = await executor.execute({ ...plan, shots }, { outDir: execScratch, jobId: id, signal: opts.signal });
    await deliveryChain;
    const frames = expectedFrames.map((frameNum) => summaries.get(frameNum)).filter(Boolean);
    return { id, job, frames };
  } finally {
    pending.clear();
    if (ownStore) await store.close();
    try {
      await fs.rm(execScratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 });
    } catch (err) {
      if (err?.code !== 'ENOENT') logger.error(err, { stage: 'api', code: 'SCRATCH_CLEANUP_FAILED' });
    }
  }
}
