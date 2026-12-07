// 北冥引擎 · LocalExecutor：ClusterExecutor SPI 的默认单机实现（mode: 'local'）。
// 流程：按镜头把 CompiledPlan 切片入队 JobStore → 并发 claim → backend.open → 逐帧 renderFrame → 定期 heartbeat → finish。
// 任何未预期异常（P0）都会先落一键复现包（outDir/runs/<runId>/repro/）并写完整 NDJSON 服务端日志，再把原始错误抛给调用方。
// 只依赖 Node 标准库与 core/foundation/*；不读 process.env（环境快照由调用方经 envSnapshot 传入）。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createLogger } from '../foundation/logger.mjs';
import { writeReproBundle } from '../foundation/repro.mjs';
import { createSqliteJobStore } from './sqlite-store.mjs';

const DEFAULT_LEASE_TTL_MS = 30_000;
const DEFAULT_HEARTBEAT_EVERY = 8;

const registryOf = (backends) => {
  if (backends instanceof Map) return (id) => backends.get(id);
  if (typeof backends?.get === 'function') return (id) => backends.get(id);
  throw new TypeError('createLocalExecutor: backends 必须是 Map 或带 get(id) 的注册表');
};

function shotPlanOf(plan, shot) {
  return shot.plan ?? shot.compiled ?? { ...shot, planId: plan.id, output: plan.output, lockHash: plan.lockHash ?? null };
}

function normalizeShots(plan) {
  if (!plan || typeof plan !== 'object') throw new TypeError('execute: plan 必须是 CompiledPlan 对象');
  if (typeof plan.id !== 'string' || plan.id.trim() === '') throw new TypeError('execute: plan.id 必须是非空字符串');
  if (!Array.isArray(plan.shots) || plan.shots.length === 0) throw new TypeError('execute: plan.shots 必须是非空数组');
  return plan.shots.map((shot, index) => {
    const id = shot?.id ?? shot?.shotId;
    const start = shot?.in ?? shot?.startFrame;
    const end = shot?.out ?? shot?.endFrame;
    if (typeof id !== 'string' || id.trim() === '') throw new TypeError(`execute: plan.shots[${index}].id 必须是非空字符串`);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end <= start) {
      throw new TypeError(`execute: plan.shots[${index}] 的帧区间必须满足 in < out（收到 ${start}..${end}）`);
    }
    if (typeof shot?.backend !== 'string' || shot.backend.trim() === '') throw new TypeError(`execute: plan.shots[${index}].backend 必须是非空字符串`);
    return { id, start, end, backend: shot.backend };
  });
}

function hashPixels(packet) {
  const pixels = packet?.pixels;
  if (!pixels || !ArrayBuffer.isView(pixels)) throw new TypeError('renderFrame 必须返回带 pixels TypedArray 的 FramePacket');
  return createHash('sha256').update(Buffer.from(pixels.buffer, pixels.byteOffset, pixels.byteLength)).digest('hex');
}

/**
 * 建单机执行器。
 * @param {object} opts { backends, jobStore?, concurrency?, leaseTtlMs?, heartbeatEvery?, envSnapshot?, argv?, logger?, workerId?, now? }
 */
export function createLocalExecutor(opts = {}) {
  const {
    backends, jobStore = null, concurrency = 1, leaseTtlMs = DEFAULT_LEASE_TTL_MS,
    heartbeatEvery = DEFAULT_HEARTBEAT_EVERY, envSnapshot = {}, argv = null, logger = null,
    workerId = `local-${randomBytes(4).toString('hex')}`, now = () => Date.now(),
  } = opts;
  const lookup = registryOf(backends);
  if (!Number.isSafeInteger(concurrency) || concurrency < 1) throw new TypeError('createLocalExecutor: concurrency 必须是 ≥ 1 的整数');

  async function runShard(claimed, context) {
    const backend = lookup(claimed.backend);
    if (!backend) throw new TypeError(`后端 ${claimed.backend} 未注册`);
    const shot = context.shots.find((entry) => entry.id === claimed.shotId);
    const session = await backend.open(shotPlanOf(context.plan, shot), context.signal);
    const frames = [];
    try {
      for (let frame = claimed.startFrame; frame < claimed.endFrame; frame += 1) {
        if (context.signal?.aborted) throw context.signal.reason ?? new Error('已取消');
        const packet = await session.renderFrame(frame, { aov: context.aov });
        const entry = Object.freeze({ shotId: claimed.shotId, frame, backend: claimed.backend, hash: hashPixels(packet), width: packet.width ?? null, height: packet.height ?? null });
        frames.push(entry);
        context.done += 1;
        context.trace.push({ ts: new Date(now()).toISOString(), level: 'info', code: 'frame.done', shotId: claimed.shotId, frame, shardId: claimed.shardId });
        context.onProgress?.(Object.freeze({ type: 'frame', shotId: claimed.shotId, frame, shardId: claimed.shardId, done: context.done, total: context.total }));
        if (frames.length % heartbeatEvery === 0) {
          await context.store.heartbeat(claimed.shardId, claimed.epoch, leaseTtlMs, { done: frames.length, total: claimed.endFrame - claimed.startFrame });
        }
      }
      await context.store.finish(claimed.shardId, claimed.epoch, { status: 'succeeded', frames: frames.map((entry) => entry.frame), hashes: frames.map((entry) => entry.hash) });
      return Object.freeze({ shardId: claimed.shardId, shotId: claimed.shotId, backend: claimed.backend, status: 'succeeded', frames });
    } catch (err) {
      const cancelled = Boolean(context.signal?.aborted);
      const status = cancelled ? 'cancelled' : 'failed';
      try {
        await context.store.finish(claimed.shardId, claimed.epoch, { status, error: { message: String(err?.message ?? err), code: err?.code ?? null } });
      } catch (finishErr) {
        context.log.error(finishErr, { stage: 'jobs', code: 'SHARD_FINISH_FAILED', shotId: claimed.shotId, shardId: claimed.shardId });
      }
      if (!cancelled) context.failures.push(err);
      return Object.freeze({ shardId: claimed.shardId, shotId: claimed.shotId, backend: claimed.backend, status, frames });
    } finally {
      await session.close();
      context.closed += 1;
    }
  }

  async function worker(index, context) {
    const id = `${workerId}#${index}`;
    for (;;) {
      if (context.signal?.aborted) return;
      let claimed = null;
      for (const deviceClass of context.deviceClasses) {
        claimed = await context.store.claim(id, { deviceClass, backends: context.backendIds }, leaseTtlMs);
        if (claimed) break;
      }
      if (!claimed) return;
      context.trace.push({ ts: new Date(now()).toISOString(), level: 'info', code: 'shard.claim', shotId: claimed.shotId, shardId: claimed.shardId, epoch: claimed.epoch });
      context.results.push(await runShard(claimed, context));
    }
  }

  async function execute(plan, execOpts = {}) {
    const { outDir, signal = null, onProgress = undefined } = execOpts;
    if (typeof outDir !== 'string' || outDir.trim() === '') throw new TypeError('execute: outDir 必须是非空字符串');
    const shots = normalizeShots(plan);
    const runId = `run_${now().toString(36)}_${randomBytes(4).toString('hex')}`;
    const runDir = path.join(outDir, 'runs', runId);
    const log = logger ?? createLogger({ runId, filmId: plan.id, stage: 'jobs' });
    await fs.mkdir(runDir, { recursive: true });
    const ownsStore = !jobStore;
    const store = jobStore ?? await createSqliteJobStore(path.join(outDir, 'jobs.sqlite'), { now });
    const backendIds = [...new Set(shots.map((shot) => shot.backend))];
    const deviceClasses = [...new Set(backendIds.map((id) => lookup(id)?.deviceClass ?? 'cpu'))];
    const context = {
      plan, shots, signal, store, log, onProgress, runId,
      aov: plan.aov ?? plan.delivery?.aov ?? [],
      backendIds, deviceClasses,
      total: shots.reduce((sum, shot) => sum + (shot.end - shot.start), 0),
      done: 0, closed: 0, failures: [], results: [], trace: [],
    };
    log.boundary('job.start', { shotId: null, frame: null });
    try {
      const enqueued = await store.enqueue({
        id: plan.id, filmId: plan.id, backend: backendIds[0], deviceClass: deviceClasses[0],
        shards: shots.map((shot) => ({ shotId: shot.id, startFrame: shot.start, endFrame: shot.end, backend: shot.backend })),
        payload: { planId: plan.id, lockHash: plan.lockHash ?? null, output: plan.output ?? null },
      });
      context.trace.push({ ts: new Date(now()).toISOString(), level: 'info', code: 'job.enqueued', jobId: enqueued.jobId, shards: enqueued.shardIds.length });
      await Promise.all(Array.from({ length: Math.min(concurrency, enqueued.shardIds.length) }, (_, index) => worker(index, context)));
      const shards = Object.freeze(context.results.map((result) => result).sort((a, b) => a.shardId.localeCompare(b.shardId)));
      const frames = Object.freeze(shards.flatMap((result) => result.frames).sort((a, b) => (a.shotId === b.shotId ? a.frame - b.frame : a.shotId.localeCompare(b.shotId))));
      if (context.failures.length > 0) throw context.failures[0];
      if (signal?.aborted) throw signal.reason ?? new Error('已取消');
      log.boundary('job.done', { shotId: null, frame: null });
      return Object.freeze({ runId, planId: plan.id, mode: 'local', jobId: enqueued.jobId, shards, frames, closedSessions: context.closed });
    } catch (err) {
      if (signal?.aborted && err === signal.reason) throw err; // 取消不是 P0：不落复现包
      log.error(err, { stage: 'jobs', shotId: null, frame: null, code: err?.code ?? 'INTERNAL_BUG' });
      try {
        await writeReproBundle(runDir, {
          runId,
          ir: plan,
          lock: { lockHash: plan.lockHash ?? null, shots: shots.map((shot) => ({ id: shot.id, backend: shot.backend })) },
          env: envSnapshot,
          argv: argv ?? [process.execPath, ...process.argv.slice(1)],
          trace: context.trace,
          stderr: String(err?.stack ?? err?.message ?? err),
        });
      } catch (bundleErr) {
        log.error(bundleErr, { stage: 'jobs', code: 'REPRO_BUNDLE_FAILED' });
      }
      throw err; // 严禁吞错：原样抛给调用方
    } finally {
      if (ownsStore) await store.close();
    }
  }

  return Object.freeze({ mode: 'local', execute });
}
