// 北冥引擎 · 作业粒度旧存储的分片与租约适配器。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import { randomUUID } from 'node:crypto';
import {
  JobStoreError, TERMINAL_STATES, assertLease, deadline, invalid, needEpoch, needPositiveMs, needString,
  normalizeShards, rollupStatus, serialize, stale, validateCaps, validateStatus,
} from './sqlite-store.mjs';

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
  function shardOf(shardId) {
    const record = shards.get(needString(shardId, 'shardId'));
    if (!record) throw new JobStoreError('NOT_FOUND', `分片 ${shardId} 不存在`, { shardId });
    return record;
  }
  function conflict(jobId) { return new JobStoreError('CONFLICT_REV', `作业 ${jobId} 已存在或版本冲突`, { jobId }); }
  const view = (record) => Object.freeze(structuredClone(record));
  const list = (jobId) => (byJob.get(jobId) ?? []).map((id) => view(shards.get(id)));
  async function read(jobId) {
    const row = await legacyStore.getJob(jobId);
    if (!row) return null;
    if (!fsApi) return { ...row, jobId, rev: row.rev ?? 0 };
    return { ...row, jobId, status: row.state === 'canceled' ? 'cancelled' : row.state, rev: row.meta?.rev ?? 0 };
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
  async function commit(next) {
    const snapshot = list(next.jobId);
    snapshot[next.seq] = view(next);
    const counts = { queued: 0, running: 0, succeeded: 0, failed: 0, cancelled: 0 };
    for (const shard of snapshot) counts[shard.state] += 1;
    const current = await read(next.jobId);
    if (!current) throw new JobStoreError('NOT_FOUND', `作业 ${next.jobId} 不存在`, { jobId: next.jobId });
    await persist(next.jobId, rollupStatus(counts), snapshot, current);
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
        if (fsApi) Object.assign(input, { filmId: job.filmId ?? id, kind: job.kind ?? 'render', payload: job.payload ?? {},
          meta: { rev: 0, shards: initialShards(id, normalized) } });
        let record;
        try { record = fsApi ? await legacyStore.createJob(input) : await legacyStore.enqueueJob(input); }
        catch (err) { if (err?.code === 'busy.rev-conflict') throw conflict(id); throw err; }
        const jobId = needString(record?.id ?? record?.jobId ?? id, 'jobId');
        if (byJob.has(jobId)) throw conflict(jobId);
        const records = fsApi && jobId === id ? input.meta.shards : initialShards(jobId, normalized);
        const shardIds = records.map((shard) => shard.shardId);
        for (const shard of records) shards.set(shard.shardId, shard);
        byJob.set(jobId, shardIds);
        return Object.freeze({ jobId, shardIds: Object.freeze(shardIds) });
      });
    },
    async claim(workerId, caps, leaseTtlMs) {
      checkOpen();
      needString(workerId, 'workerId');
      validateCaps(caps);
      needPositiveMs(leaseTtlMs, 'leaseTtlMs');
      for (const jobId of caps.jobId === undefined ? byJob.keys() : [caps.jobId]) {
        checkOpen();
        const claim = await serialize(queues, jobId, async () => {
          const at = now();
          for (const id of byJob.get(jobId) ?? []) {
            const record = shards.get(id);
            if (record.deviceClass !== caps.deviceClass || !caps.backends.includes(record.backend)) continue;
            if (record.state !== 'queued' && !(record.state === 'running' && record.leaseExpiresAt <= at)) continue;
            const next = { ...record, state: 'running', epoch: record.epoch + 1, leaseExpiresAt: deadline(at, leaseTtlMs), workerId };
            await commit(next);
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
      return serialize(queues, shardOf(shardId).jobId, () => {
        const record = shards.get(shardId);
        const at = now();
        assertLease(record, shardId, epoch, at);
        shards.set(shardId, { ...record, leaseExpiresAt: deadline(at, extendMs),
          progress: progress === undefined ? record.progress : structuredClone(progress) });
      });
    },
    async finish(shardId, epoch, outcome) {
      checkOpen();
      needEpoch(epoch);
      if (!TERMINAL_STATES.includes(outcome?.status)) throw invalid('未知分片终态');
      return serialize(queues, shardOf(shardId).jobId, async () => {
        const record = shards.get(shardId);
        if (record.epoch !== epoch) throw stale(shardId, epoch, record);
        if (record.state === outcome.status) return;
        assertLease(record, shardId, epoch, now());
        await commit({ ...record, state: outcome.status, result: structuredClone(outcome), leaseExpiresAt: null });
      });
    },
    async updateJobStatus(jobId, status, expectedRev) {
      checkOpen();
      needString(jobId, 'jobId');
      validateStatus(status, expectedRev);
      return serialize(queues, jobId, async () => {
        const current = await read(jobId);
        if (!current) throw new JobStoreError('NOT_FOUND', `作业 ${jobId} 不存在`, { jobId });
        if (expectedRev !== undefined && current.rev !== expectedRev) throw conflict(jobId);
        const saved = fsApi ? current.meta?.shards : current.shards;
        const snapshot = byJob.has(jobId) ? list(jobId) : (Array.isArray(saved) ? saved : []);
        return persist(jobId, status, snapshot, current);
      });
    },
    async getJob(jobId) { checkOpen(); return read(needString(jobId, 'jobId')); },
    async listShards(jobId) { checkOpen(); return Object.freeze(list(needString(jobId, 'jobId'))); },
    async close() {
      closing ??= Promise.all([...queues.values()]).then(() => legacyStore.close?.());
      return closing;
    },
  });
}
