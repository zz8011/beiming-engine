// 北冥引擎 · LocalExecutor 单机分片执行器。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import { createHash, randomBytes } from 'node:crypto';
import { realpathSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, types } from 'node:util';
import { createLogger, redactSecrets } from '../foundation/logger.mjs';
import { SECRET_KEY } from '../foundation/redact-json.mjs';
import { writeReproBundle } from '../foundation/repro.mjs';
import { createSqliteJobStore, JobStoreError } from './sqlite-store.mjs';

function shotPlanOf(plan, shot) {
  const selected = shot.plan ?? shot.compiled ?? {};
  return { planId: plan.id ?? plan.lockHash, output: plan.output, lockHash: plan.lockHash ?? null,
    ...(plan.seed !== undefined ? { seed: plan.seed } : {}), ...shot, ...selected,
    input: selected.input ?? shot.input ?? plan.input, env: selected.env ?? shot.env ?? plan.env };
}

function normalizeShots(plan) {
  if (!plan || typeof plan !== 'object') throw new TypeError('execute: plan 必须是 CompiledPlan 对象');
  const id = plan.id ?? plan.lockHash;
  if (typeof id !== 'string' || !id.trim()) throw new TypeError('execute: plan.id 或 lockHash 必须是非空字符串');
  if (!Array.isArray(plan.shots) || !plan.shots.length) throw new TypeError('execute: plan.shots 必须是非空数组');
  const ids = new Set();
  return plan.shots.map((shot, index) => {
    const id = shot?.id ?? shot?.shotId;
    const start = shot?.in ?? shot?.startFrame;
    const end = shot?.out ?? shot?.endFrame;
    if (typeof id !== 'string' || !id.trim() || ids.has(id)) throw new TypeError(`shots[${index}].id 必须是唯一非空字符串`);
    ids.add(id);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end <= start) {
      throw new TypeError(`镜头 ${id} 的帧区间必须满足 0 ≤ in < out`);
    }
    if (typeof shot.backend !== 'string' || !shot.backend.trim()) throw new TypeError(`镜头 ${id} 缺少 backend`);
    return { ...shot, id, start, end };
  });
}

function hashPixels(packet, frame) {
  if (packet?.frame !== frame || !Number.isSafeInteger(packet.width) || packet.width < 1 ||
      !Number.isSafeInteger(packet.height) || packet.height < 1 || !types.isTypedArray(packet.pixels) || !packet.pixels.byteLength) {
    throw new TypeError(`第 ${frame} 帧的 FramePacket 必须带正确帧号、有效尺寸与 pixels TypedArray`);
  }
  const { buffer, byteOffset, byteLength } = packet.pixels;
  return createHash('sha256').update(Buffer.from(buffer, byteOffset, byteLength)).digest('hex');
}

function jsonSafe(value, parents = new WeakSet(), depth = 0) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'bigint') return String(value);
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'object' || parents.has(value)) return undefined;
  if (depth > 12) return '[已截断]';
  parents.add(value);
  try {
    if (types.isDate(value)) return Date.prototype.toJSON.call(value);
    if (ArrayBuffer.isView(value)) return { __typedArray: value.constructor?.name ?? 'TypedArray',
      length: value.length ?? value.byteLength, byteLength: value.byteLength };
    if (value instanceof EventTarget || types.isMap(value) || types.isSet(value) || types.isRegExp(value) ||
        types.isPromise(value) || types.isNativeError(value) || types.isWeakMap(value) || types.isWeakSet(value)) return undefined;
    const array = Array.isArray(value);
    const result = array ? new Array(value.length).fill(null) : Object.create(null);
    for (const key of Object.keys(value)) {
      if (array && !/^(0|[1-9]\d*)$/.test(key)) continue;
      try {
        const item = jsonSafe(value[key], parents, depth + 1);
        if (item !== undefined) result[key] = item;
      } catch { continue; } // 单个 getter 失效时继续投影其余字段。
    }
    return result;
  } catch { return undefined; } // Proxy 已撤销或对象拒绝枚举。
  finally { parents.delete(value); }
}

function reproValue(value) {
  const safe = jsonSafe(value);
  return safe && typeof safe === 'object' ? redactSecrets(safe) : {};
}

function errorStacks(err, seen = new Set()) {
  if (seen.has(err)) return '';
  seen.add(err);
  const stacks = [String(err?.stack ?? err)];
  if (err instanceof AggregateError) for (const child of err.errors) stacks.push(errorStacks(child, seen));
  if (err?.cause != null) stacks.push(errorStacks(err.cause, seen));
  return stacks.filter(Boolean).join('\n');
}

function reproArgv(argv) {
  if (!Array.isArray(argv) || !argv.length || !argv[0]) throw new TypeError('argv 必须包含可执行命令');
  let secretValue = false;
  return Array.from(argv, (arg, index) => {
    if (index === 0 && arg === process.execPath) return 'node';
    if (typeof arg !== 'string' || arg.includes('\0') || /(?:^|=)(?:\/|[A-Za-z]:|\\)/.test(arg)) {
      throw new TypeError(`argv[${index}] 必须是可移植参数，禁止宿主机绝对路径`);
    }
    if (secretValue) { secretValue = false; return '[已脱敏]'; }
    const [key] = arg.split('=', 1);
    if (SECRET_KEY.test(key) && (arg.startsWith('-') || arg.includes('='))) {
      if (key !== arg) return `${key}=[已脱敏]`;
      secretValue = true;
    }
    return redactSecrets(arg);
  });
}

export class LocalExecutorError extends Error {
  constructor(code, message) { super(message); this.name = 'LocalExecutorError'; this.code = code; }
}

const entryFile = fileURLToPath(import.meta.url);
const repoRoot = path.resolve(path.dirname(entryFile), '../..');

function validRelative(value) {
  if (!value.trim() || value.includes('\\') || /^[A-Za-z]:/.test(value) || path.posix.isAbsolute(value)) return false;
  if (Array.from(value).some((ch) => ch < ' ' || ch === '\x7f')) return false;
  const normalized = path.posix.normalize(value);
  return normalized !== '..' && !normalized.startsWith('../');
}

function inRepo(dir) {
  const relative = path.relative(repoRoot, dir);
  return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`);
}

function reproLocation(runDir, workDir) {
  const relative = path.relative(runDir, workDir);
  const fallback = { rootUp: '../..', cwd: '.' };
  if (path.isAbsolute(relative)) return fallback;
  const parts = relative.split(path.sep);
  let levels = 0;
  while (parts[levels] === '..') levels++;
  const rootUp = parts.slice(0, levels).join('/') || '.';
  const cwd = parts.slice(levels).join('/') || '.';
  const common = path.resolve(runDir, rootUp);
  // 跨卷、攀至文件系统根或跨出项目才相交时，从 outDir 重放。
  if (common === path.parse(common).root || (!inRepo(common) && cwd !== '.') || !validRelative(cwd)) return fallback;
  return { rootUp, cwd };
}

const lostLease = (err) => ['TIMEOUT_LEASE_EXPIRED', 'CONFLICT_LEASE_STALE'].includes(err?.code);
const cancelled = (err, signal) => (signal?.aborted && err === signal.reason) || err?.name === 'AbortError' || err?.code === 'ABORT_ERR';

export function createLocalExecutor(opts = {}) {
  const { backends, jobStore, concurrency = 1, leaseTtlMs = 30_000, heartbeatEvery = 8,
    envSnapshot = {}, workerId = `local-${randomBytes(4).toString('hex')}`, now = Date.now } = opts;
  if (typeof backends?.get !== 'function') throw new TypeError('backends 必须带 get(id)');
  for (const [name, value] of Object.entries({ concurrency, leaseTtlMs, heartbeatEvery })) {
    if (!Number.isSafeInteger(value) || value < 1) throw new TypeError(`${name} 必须是正整数`);
  }

  const customArgv = opts.argv === undefined ? null : reproArgv(opts.argv);

  async function runShard(claim, ctx) {
    const { shardId, shotId, epoch, backend, startFrame, endFrame } = claim;
    const { store, controller } = ctx;
    let signal = ctx.signal;
    const frames = [];
    let session, pending, leaseError, timer, stopped = false;
    let status = 'succeeded';
    let error;
    const interval = Math.max(10, Math.floor(leaseTtlMs / 3));
    function scheduleRenew(delay) {
      if (stopped) return;
      clearTimeout(timer); // 逐帧 renew 可能先于定时器启动心跳，重排前清掉旧定时器，保证至多一个。
      timer = setTimeout(renew, delay);
    }
    function renew() {
      if (stopped || leaseError) return;
      if (pending) return pending;
      const started = now();
      pending = Promise.resolve().then(() => store.heartbeat(shardId, epoch, leaseTtlMs,
        { done: frames.length, total: endFrame - startFrame })).catch((err) => {
        leaseError = err;
        ctx.fail(err);
      }).finally(() => {
        pending = undefined;
        // 心跳耗时跨越一个周期时立即续租，绝不静默丢 tick（否则劣化成 2×interval）。
        if (!stopped && !leaseError) scheduleRenew(Math.max(0, interval - (now() - started)));
      });
      return pending;
    }
    scheduleRenew(interval);
    try {
      const shotPlan = shotPlanOf(ctx.plan, ctx.shots.get(shotId));
      if (shotPlan.env?.signal) signal = AbortSignal.any([signal, shotPlan.env.signal]);
      signal.throwIfAborted();
      session = await ctx.backends.get(backend).open(shotPlan, signal);
      for (let frame = startFrame; frame < endFrame; frame += 1) {
        signal.throwIfAborted();
        const packet = await session.renderFrame(frame, ctx.inspect ? { aov: ctx.aov, inspect: true } : { aov: ctx.aov });
        signal.throwIfAborted();
        frames.push(Object.freeze({ shotId, frame, backend, hash: hashPixels(packet, frame), width: packet.width, height: packet.height }));
        ctx.done += 1;
        ctx.trace.push({ ts: new Date(now()).toISOString(), level: 'info', code: 'frame.done', shotId, frame, shardId });
        ctx.onProgress?.(Object.freeze({ type: 'frame', shotId, frame, shardId, done: ctx.done, total: ctx.total }));
        if (frames.length % heartbeatEvery === 0) await renew();
      }
      signal.throwIfAborted();
    } catch (err) {
      error = err;
      // 兄弟分片可能在收到级联取消的同时独立报错；保留各自的异常栈。
      if (cancelled(err, signal) || cancelled(err, ctx.external)) {
        status = 'cancelled';
        controller.abort(err);
      } else {
        status = 'failed';
        ctx.fail(err);
      }
    } finally {
      try {
        if (session) { await session.close(); ctx.closed += 1; }
      } catch (err) {
        ctx.log.error(err, { stage: 'jobs', code: 'SHARD_CLOSE_FAILED', shotId, shardId });
        status = 'failed';
        error ??= err;
        ctx.fail(err);
      } finally {
        stopped = true;
        clearTimeout(timer);
        await pending;
      }
    }
    if (leaseError && lostLease(leaseError)) return;
    if (leaseError) { status = 'failed'; error ??= leaseError; }
    if (status === 'succeeded' && signal.aborted) {
      status = 'cancelled';
      error = signal.reason;
      controller.abort(error);
    }
    const outcome = status === 'succeeded' ? { status, frames: frames.map((f) => f.frame), hashes: frames.map((f) => f.hash) }
      : { status, error: { message: String(error?.message ?? error), code: error?.code ?? null } };
    await store.finish(shardId, epoch, outcome);
    ctx.results.push(Object.freeze({ shardId, shotId, backend, status, frames }));
  }

  async function worker(index, ctx) {
    try {
      while (!ctx.signal.aborted) {
        if (ctx.signal.aborted) return;
        const caps = { jobId: ctx.jobId, deviceClasses: ctx.deviceClasses,
          ...(ctx.deviceClasses.length === 1 ? { deviceClass: ctx.deviceClasses[0] } : {}), backends: ctx.backendIds };
        let claim;
        try {
          claim = await ctx.store.claim(`${workerId}#${index}`, caps, leaseTtlMs);
        } catch (err) {
          // 仅为注入的不兼容旧 mock jobStore（只认单数 deviceClass）降级；正常混合设备类绝不回退。
          const lacksDeviceClass = err instanceof JobStoreError && err.code === 'INVALID_ARGUMENT'
            && /caps\.deviceClass/.test(err.message ?? '') && ctx.deviceClasses.length > 1;
          if (!lacksDeviceClass) throw err;
          claim = null;
          for (const deviceClass of ctx.deviceClasses) {
            if (ctx.signal.aborted) return;
            claim = await ctx.store.claim(`${workerId}#${index}`, { jobId: ctx.jobId, deviceClass, backends: ctx.backendIds }, leaseTtlMs);
            if (claim) break;
          }
        }
        if (!claim) return;
        if (claim.jobId !== ctx.jobId) {
          throw new LocalExecutorError('CLAIM_JOB_MISMATCH', `领取的分片属于 ${claim.jobId}，期望 ${ctx.jobId}`);
        }
        ctx.trace.push({ ts: new Date(now()).toISOString(), level: 'info', code: 'shard.claim', shotId: claim.shotId, shardId: claim.shardId, epoch: claim.epoch });
        await runShard(claim, ctx);
      }
    } catch (err) {
      const wasCancelled = cancelled(err, ctx.external) || cancelled(err, ctx.signal);
      ctx.controller.abort(err);
      if (!wasCancelled || lostLease(err)) throw err;
    }
  }

  async function execute(plan, execOpts = {}) {
    const { outDir, signal, onProgress, aov, inspect } = execOpts;
    if (typeof outDir !== 'string' || !outDir.trim()) throw new TypeError('execute: outDir 必须是非空字符串');
    const shots = normalizeShots(plan);
    const planId = plan.id ?? plan.lockHash;
    const backendIds = [...new Set(shots.map((shot) => shot.backend))];
    const selectedBackends = new Map(backendIds.map((id) => {
      const backend = backends.get(id);
      if (!backend) throw new JobStoreError('INVALID_ARGUMENT', `后端 ${id} 未注册`);
      return [id, backend];
    }));
    const runId = `run_${now().toString(36)}_${randomBytes(12).toString('hex')}`;
    const runDir = path.join(outDir, 'runs', runId);
    const log = opts.logger ?? createLogger({ runId, filmId: planId, stage: 'jobs' });
    signal?.throwIfAborted();
    if (!jobStore) await fs.mkdir(outDir, { recursive: true });
    const store = jobStore ?? await createSqliteJobStore(path.join(outDir, 'jobs.sqlite'), { now });
    const controller = new AbortController();
    const failures = [];
    const ctx = {
      plan, shots: new Map(shots.map((shot) => [shot.id, shot])), store, log, onProgress,
      controller, external: signal, signal: signal ? AbortSignal.any([signal, controller.signal]) : controller.signal,
      fail(err) { failures.push(err); controller.abort(err); },
      aov: aov ?? plan.aov ?? plan.delivery?.aov ?? [], inspect: Boolean(inspect ?? plan.inspect), backendIds, backends: selectedBackends,
      deviceClasses: [...new Set([...selectedBackends.values()].map((backend) => backend.deviceClass))],
      total: shots.reduce((sum, shot) => sum + shot.end - shot.start, 0), done: 0, closed: 0, results: [], trace: [],
    };
    try {
      log.boundary('job.start', { shotId: null, frame: null });
      const enqueued = await store.enqueue({
        id: execOpts.jobId ?? opts.jobId ?? runId, filmId: planId, backend: backendIds[0], deviceClass: selectedBackends.get(backendIds[0]).deviceClass,
        shards: shots.map((shot) => ({ shotId: shot.id, startFrame: shot.start, endFrame: shot.end, backend: shot.backend, deviceClass: selectedBackends.get(shot.backend).deviceClass })),
        payload: { planId, lockHash: plan.lockHash ?? null, output: plan.output ?? null },
      });
      ctx.jobId = enqueued.jobId;
      ctx.trace.push({ ts: new Date(now()).toISOString(), level: 'info', code: 'job.enqueued', jobId: ctx.jobId, shards: enqueued.shardIds.length });
      const workers = Array.from({ length: Math.min(concurrency, enqueued.shardIds.length) }, (_, i) => worker(i, ctx));
      for (const result of await Promise.allSettled(workers)) {
        if (result.status === 'rejected') failures.push(result.reason);
      }
      if (failures.length > 1) throw new AggregateError(failures, '多个分片操作失败');
      if (failures.length) throw failures[0];
      ctx.signal.throwIfAborted();
      const completed = new Set(ctx.results.map((result) => result.shardId));
      if (ctx.results.length !== enqueued.shardIds.length || ctx.done !== ctx.total || !enqueued.shardIds.every((id) => completed.has(id))) {
        throw new LocalExecutorError('EXECUTION_INCOMPLETE', `作业 ${ctx.jobId} 分片 ${completed.size}/${enqueued.shardIds.length}，帧 ${ctx.done}/${ctx.total}`);
      }
      const seq = new Map(enqueued.shardIds.map((id, i) => [id, i]));
      const shards = Object.freeze(ctx.results.sort((a, b) => seq.get(a.shardId) - seq.get(b.shardId)));
      const frames = Object.freeze(shards.flatMap((result) => result.frames));
      log.boundary('job.done', { shotId: null, frame: null });
      return Object.freeze({ runId, planId, mode: 'local', jobId: ctx.jobId, shards, frames, closedSessions: ctx.closed });
    } catch (err) {
      if (!failures.length && cancelled(err, ctx.signal)) throw err;
      for (const failure of failures.length ? failures : [err]) {
        log.error(failure, { stage: 'jobs', shotId: null, frame: null, code: failure?.code ?? 'INTERNAL_BUG' });
      }
      try {
        const workDir = execOpts.workDir ?? opts.workDir ?? (customArgv ? process.cwd() : repoRoot);
        const location = reproLocation(runDir, workDir);
        const rootUp = opts.rootUp ?? location.rootUp;
        const cwd = opts.cwd ?? location.cwd;
        const replayDir = path.resolve(runDir, rootUp, cwd);
        // 两端都在本仓内时，相对路径最多回到仓根；仓外始终使用固定入口。
        const entry = inRepo(replayDir) ? path.relative(replayDir, entryFile).split(path.sep).join('/') : 'core/jobs/local-executor.mjs';
        const argv = customArgv ?? reproArgv(['node', entry, '--run-id', runId]);
        await writeReproBundle(runDir, {
          runId, ir: reproValue(plan), env: reproValue(envSnapshot),
          lock: reproValue({ lockHash: plan.lockHash ?? null, shots: shots.map(({ id, backend }) => ({ id, backend })) }),
          argv, rootUp, cwd,
          trace: ctx.trace, stderr: errorStacks(err),
        });
      } catch (bundleErr) { log.error(bundleErr, { stage: 'jobs', code: 'REPRO_BUNDLE_FAILED' }); }
      throw err;
    } finally {
      if (!jobStore) await store.close();
    }
  }
  return Object.freeze({ mode: 'local', execute });
}

function realEntry(file) {
  try { return realpathSync(file); } catch { return path.resolve(file); }
}

if (process.argv[1] && realEntry(process.argv[1]) === realEntry(entryFile)) {
  try {
    const { values } = parseArgs({ options: { 'run-id': { type: 'string' }, repro: { type: 'string' } } });
    const runId = values['run-id'];
    if (!runId?.trim()) throw new TypeError('--run-id 必须是非空字符串');
    if (values.repro !== undefined) {
      if (!validRelative(values.repro)) throw new TypeError('--repro 必须是相对目录');
      for (const file of ['ir.json', 'lock.json']) JSON.parse(await fs.readFile(path.join(values.repro, file), 'utf8'));
    }
    console.log(JSON.stringify({ runId, repro: values.repro ?? null }));
  } catch (err) {
    console.error(err.message);
    process.exitCode = 2;
  }
}
