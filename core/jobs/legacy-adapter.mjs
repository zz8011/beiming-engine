// 北冥引擎 · 作业粒度旧存储的分片与租约适配器。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import { createHash, randomUUID } from 'node:crypto';
import {
  JobStoreError, TERMINAL_STATES, assertLease, deadline, invalid, needEpoch, needPositiveMs, needString,
  normalizeDeviceClasses, normalizeShards, rollupStatus, serialize, stale, validateCaps, validateStatus,
} from './sqlite-store.mjs';

// 文件存储的标识符必须能安全用作 Windows 文件名。
function fsFilmId(filmId) {
  needString(filmId, 'filmId');
  if (/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(filmId) && !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(filmId)) return filmId;
  return `film_${createHash('sha256').update(filmId).digest('hex').slice(0, 16)}`;
}

export function createLegacyJobStoreAdapter(legacyStore, { now = () => Date.now() } = {}) {
  const fsApi = typeof legacyStore?.createJob === 'function' && typeof legacyStore?.updateJobState === 'function';
  if (typeof legacyStore?.getJob !== 'function' || (!fsApi &&
      (typeof legacyStore.enqueueJob !== 'function' || typeof legacyStore.updateJob !== 'function'))) {
    throw invalid('旧存储必须提供作业创建、读取与更新方法');
  }
  const byJob = new Map();
  const shards = new Map();
  const queues = new Map();
  let closing;
  function checkOpen() { if (closing) throw invalid('作业存储已关闭'); }
  function withShard(shardId, operation) {
    needString(shardId, 'shardId');
    const separator = shardId.lastIndexOf('#');
    const missing = () => new JobStoreError('NOT_FOUND', `分片 ${shardId} 不存在`, { shardId });
    if (separator <= 0) throw missing();
    const jobId = shardId.slice(0, separator);
    return serialize(queues, jobId, async () => {
      const current = await hydrate(jobId);
      const record = shards.get(shardId);
      if (!current || !record) throw missing();
      return operation(record, current);
    });
  }
  function conflict(jobId) { return new JobStoreError('CONFLICT_REV', `作业 ${jobId} 已存在或版本冲突`, { jobId }); }
  const view = (record) => Object.freeze(structuredClone(record));
  const list = (jobId) => (byJob.get(jobId) ?? []).map((id) => view(shards.get(id)));
  async function read(jobId) {
    const row = await legacyStore.getJob(jobId);
    if (!row) return null;
    if (!fsApi) return { ...row, jobId, rev: row.rev ?? 0 };
    return { ...row, jobId, filmId: row.meta?.filmId ?? row.filmId, status: row.state === 'canceled' ? 'cancelled' : row.state, rev: row.meta?.rev ?? 0 };
  }
  function indexShards(jobId, records) {
    const ids = records.map((record) => record.shardId);
    for (const record of records) shards.set(record.shardId, record);
    byJob.set(jobId, ids);
    return ids;
  }
  // 在作业队列内读同一版分片与 attempt，提交时用该 attempt 检测其他实例的竞争写入。
  async function hydrate(jobId) {
    const current = await read(jobId);
    const saved = fsApi ? current?.meta?.shards : current?.shards;
    if (!current || Array.isArray(saved)) {
      for (const id of byJob.get(jobId) ?? []) shards.delete(id);
      if (current) indexShards(jobId, saved);
      else byJob.delete(jobId);
    }
    return current;
  }
  async function persist(jobId, status, snapshot, current) {
    const rev = current.rev + 1;
    if (fsApi) {
      const state = status === 'cancelled' ? 'canceled' : status;
      try {
        await legacyStore.updateJobState(jobId, current.attempt, { state, nextAttempt: current.attempt + 1, meta: { rev, shards: snapshot } });
      } catch (err) {
        if (err?.code === 'busy.rev-conflict') throw conflict(jobId);
        throw err;
      }
    } else {
      await legacyStore.updateJob(jobId, { status, shards: snapshot, rev });
    }
    return Object.freeze({ jobId, status, rev });
  }
  function initialShards(jobId, normalized) {
    return normalized.map((shard, seq) => ({ ...shard, shardId: `${jobId}#${seq}`, seq, jobId,
      state: 'queued', epoch: 0, workerId: null, leaseExpiresAt: null, progress: null, result: null }));
  }
  // 同一作业的 claim / finish / heartbeat / 手动更新共用队列。写盘失败时旧快照仍然有效。
  async function commit(next, current) {
    const snapshot = list(next.jobId);
    snapshot[next.seq] = view(next);
    const counts = { queued: 0, running: 0, succeeded: 0, failed: 0, cancelled: 0 };
    for (const shard of snapshot) counts[shard.state] += 1;
    await persist(next.jobId, current.status === 'cancelled' ? 'cancelled' : rollupStatus(counts), snapshot, current);
    shards.set(next.shardId, next);
  }

  return Object.freeze({
    async enqueue(job) {
      checkOpen();
      const normalized = normalizeShards(job);
      const id = needString(job.id ?? `job_${randomUUID()}`, 'jobId');
      return serialize(queues, id, async () => {
        if (byJob.has(id) || await read(id)) throw conflict(id);
        const input = { id, filmId: job.filmId ?? null, backend: job.backend, deviceClass: job.deviceClass,
          status: 'queued', payload: job.payload ?? null };
        const initial = initialShards(id, normalized);
        if (fsApi) {
          const filmId = job.filmId ?? id;
          Object.assign(input, { filmId: fsFilmId(filmId), kind: job.kind ?? 'render', payload: job.payload ?? {},
            meta: { filmId, rev: 0, shards: initial } });
        } else {
          input.shards = initial;
        }
        let record;
        try { record = fsApi ? await legacyStore.createJob(input) : await legacyStore.enqueueJob(input); }
        catch (err) { if (err?.code === 'busy.rev-conflict') throw conflict(id); throw err; }
        const jobId = needString(record?.id ?? record?.jobId ?? id, 'jobId');
        if (byJob.has(jobId)) throw conflict(jobId);
        const records = jobId === id ? initial : initialShards(jobId, normalized);
        if (!fsApi && (jobId !== id || !Array.isArray(record?.shards))) {
          // 部分旧接口仅返回 ID，或仅在 updateJob 中接受分片快照。
          if (jobId !== id || !Array.isArray((await read(jobId))?.shards)) await legacyStore.updateJob(jobId, { shards: records });
        }
        const shardIds = indexShards(jobId, records);
        return Object.freeze({ jobId, shardIds: Object.freeze(shardIds) });
      });
    },
    async claim(workerId, caps, leaseTtlMs) {
      checkOpen();
      needString(workerId, 'workerId');
      validateCaps(caps);
      needPositiveMs(leaseTtlMs, 'leaseTtlMs');
      const classes = normalizeDeviceClasses(caps);
      // 文件存储没有 listJobs()，全局 claim 只能扫描本实例已知作业。
      for (const jobId of caps.jobId === undefined ? byJob.keys() : [caps.jobId]) {
        checkOpen();
        const claim = await serialize(queues, jobId, async () => {
          const current = await hydrate(jobId);
          if (!current || TERMINAL_STATES.includes(current.status)) return null;
          const at = now();
          for (const id of byJob.get(jobId) ?? []) {
            const record = shards.get(id);
            if (!classes.includes(record.deviceClass) || !caps.backends.includes(record.backend)) continue;
            if (record.state !== 'queued' && !(record.state === 'running' && record.leaseExpiresAt <= at)) continue;
            const next = { ...record, state: 'running', epoch: record.epoch + 1, leaseExpiresAt: deadline(at, leaseTtlMs), workerId };
            await commit(next, current);
            return view(next);
          }
          return null;
        });
        if (claim) return claim;
      }
      return null;
    },
    async heartbeat(shardId, epoch, extendMs, progress) {
      checkOpen();
      needEpoch(epoch);
      needPositiveMs(extendMs, 'extendMs');
      return withShard(shardId, async (record, current) => {
        const at = now();
        assertLease(record, shardId, epoch, at);
        await commit({ ...record, leaseExpiresAt: deadline(at, extendMs),
          progress: progress === undefined ? record.progress : structuredClone(progress) }, current);
      });
    },
    async finish(shardId, epoch, outcome) {
      checkOpen();
      needEpoch(epoch);
      if (!TERMINAL_STATES.includes(outcome?.status)) throw invalid('未知分片终态');
      return withShard(shardId, async (record, current) => {
        if (record.epoch !== epoch) throw stale(shardId, epoch, record);
        if (record.state === outcome.status) return;
        assertLease(record, shardId, epoch, now());
        await commit({ ...record, state: outcome.status, result: structuredClone(outcome), leaseExpiresAt: null }, current);
      });
    },
    async updateJobStatus(jobId, status, expectedRev) {
      checkOpen();
      needString(jobId, 'jobId');
      validateStatus(status, expectedRev);
      return serialize(queues, jobId, async () => {
        const current = await hydrate(jobId);
        if (!current) throw new JobStoreError('NOT_FOUND', `作业 ${jobId} 不存在`, { jobId });
        if (expectedRev !== undefined && current.rev !== expectedRev) throw conflict(jobId);
        return persist(jobId, status, list(jobId), current);
      });
    },
    async getJob(jobId) { checkOpen(); return read(needString(jobId, 'jobId')); },
    async listShards(jobId) {
      checkOpen();
      return serialize(queues, needString(jobId, 'jobId'), async () => {
        await hydrate(jobId);
        return Object.freeze(list(jobId));
      });
    },
    async close() {
      closing ??= Promise.all([...queues.values()]).then(() => legacyStore.close?.());
      return closing;
    },
  });
}
