// 北冥引擎 · 默认单机 node:sqlite WAL 作业存储（Job + Shard 双层模型 + 单调 epoch 围栏）。
// 只依赖 Node 标准库与 core/foundation/sqlite-runtime.mjs（openSqliteWal / withSqliteTx），不直连 node:sqlite。
// 围栏语义：每个分片有单调递增的 epoch；claim 一次 epoch + 1；heartbeat / finish 必须带对 epoch，
// 过时或被抢占的 epoch 一律抛 CONFLICT_LEASE_STALE（409 / busy.lease-fenced），绝不覆写新持有者的结果。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import { realpathSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { openSqliteWal, withSqliteTx } from '../foundation/sqlite-runtime.mjs';

export const DEVICE_CLASSES = Object.freeze(['gpu', 'cpu']);
export const TERMINAL_STATES = Object.freeze(['succeeded', 'failed', 'cancelled']);
const DEFAULT_SHARD_FRAMES = 24;

/** 规范错误码 → 兼容映射（Spec §2.3）：legacyCode / httpStatus / exitCode 三件套。 */
const ERROR_META = Object.freeze({
  CONFLICT_LEASE_STALE: { legacyCode: 'busy.lease-fenced', httpStatus: 409, exitCode: 5 },
  TIMEOUT_LEASE_EXPIRED: { legacyCode: 'busy.lease-expired', httpStatus: 504, exitCode: 124 },
  CONFLICT_REV: { legacyCode: 'contract.asset-conflict', httpStatus: 409, exitCode: 5 },
  INVALID_ARGUMENT: { legacyCode: 'usage.bad-argument', httpStatus: 400, exitCode: 2 },
  NOT_FOUND: { legacyCode: 'usage.bad-argument', httpStatus: 404, exitCode: 2 },
});

/** 作业存储的结构化错误：带 code / legacyCode / httpStatus / exitCode。 */
export class JobStoreError extends Error {
  constructor(code, message, details = {}) {
    const meta = ERROR_META[code] ?? ERROR_META.INVALID_ARGUMENT;
    super(message, details.cause ? { cause: details.cause } : undefined);
    this.name = 'JobStoreError';
    this.code = code;
    this.legacyCode = meta.legacyCode;
    this.httpStatus = meta.httpStatus;
    this.exitCode = meta.exitCode;
    for (const [key, value] of Object.entries(details)) if (key !== 'cause') this[key] = value;
  }
}

export const invalid = (message, details) => new JobStoreError('INVALID_ARGUMENT', message, details);
export const stale = (shardId, epoch, row) => new JobStoreError('CONFLICT_LEASE_STALE',
  `分片 ${shardId} 的 epoch ${epoch} 已过时（当前 epoch ${row?.epoch}，状态 ${row?.state}）`, { shardId, epoch, currentEpoch: row?.epoch ?? null });
const expired = (shardId, epoch, at) => new JobStoreError('TIMEOUT_LEASE_EXPIRED',
  `分片 ${shardId} 的租约已在 ${at} 过期（epoch ${epoch}）`, { shardId, epoch, leaseExpiresAt: at });

export function needString(value, name) {
  if (typeof value !== 'string' || value.trim() === '') throw invalid(`${name} 必须是非空字符串`);
  return value;
}
function needFrame(value, name) {
  if (!Number.isSafeInteger(value) || value < 0) throw invalid(`${name} 必须是非负安全整数`);
  return value;
}
function needDeviceClass(value, name = 'deviceClass') {
  if (!DEVICE_CLASSES.includes(value)) throw invalid(`${name} 只能是 ${DEVICE_CLASSES.join(' / ')}`);
  return value;
}
export function needEpoch(epoch) {
  if (!Number.isSafeInteger(epoch) || epoch < 1) throw invalid(`epoch 必须是 ≥ 1 的安全整数`);
  return epoch;
}
export function needPositiveMs(value, name) {
  if (!Number.isSafeInteger(value) || value <= 0) throw invalid(`${name} 必须是正整数毫秒`);
  return value;
}

/** 把入队请求归一成显式分片列表：显式 shards 优先，否则按镜头与 shardFrames 自动切分。 */
export function normalizeShards(job) {
  if (!job || typeof job !== 'object') throw invalid('enqueue: job 必须是对象');
  const backend = needString(job.backend, 'backend');
  const deviceClass = needDeviceClass(job.deviceClass);
  const explicit = Array.isArray(job.shards) && job.shards.length > 0 ? job.shards : null;
  const shots = explicit ? null : (Array.isArray(job.shots) ? job.shots : null);
  if (!explicit && !shots?.length) throw invalid('enqueue: 必须提供非空 shards 或 shots');
  const step = job.shardFrames === undefined ? DEFAULT_SHARD_FRAMES : job.shardFrames;
  if (!Number.isSafeInteger(step) || step < 1) throw invalid('shardFrames 必须是正整数帧');
  const list = [];
  if (explicit) {
    for (const shard of explicit) {
      list.push({
        shotId: needString(shard?.shotId ?? shard?.id, 'shards[].shotId'),
        startFrame: needFrame(shard?.startFrame ?? shard?.in, 'shards[].startFrame'),
        endFrame: needFrame(shard?.endFrame ?? shard?.out, 'shards[].endFrame'),
        backend: shard?.backend === undefined ? backend : needString(shard.backend, 'shards[].backend'),
        deviceClass: shard?.deviceClass === undefined ? deviceClass : needDeviceClass(shard.deviceClass, 'shards[].deviceClass'),
      });
    }
  } else {
    for (const shot of shots) {
      const shotId = needString(shot?.id ?? shot?.shotId, 'shots[].id');
      const start = needFrame(shot?.in ?? shot?.startFrame, 'shots[].in');
      const end = needFrame(shot?.out ?? shot?.endFrame, 'shots[].out');
      if (end <= start) throw invalid(`镜头 ${shotId} 的 out 必须大于 in`);
      const shotDevice = shot.deviceClass === undefined ? deviceClass : needDeviceClass(shot.deviceClass);
      const shotBackend = shot?.backend === undefined ? backend : needString(shot.backend, 'shots[].backend');
      for (let from = start; from < end; from += step) {
        list.push({ shotId, startFrame: from, endFrame: Math.min(from + step, end), backend: shotBackend, deviceClass: shotDevice });
      }
    }
  }
  for (const shard of list) {
    if (shard.endFrame <= shard.startFrame) throw invalid(`分片 ${shard.shotId} 的 endFrame 必须大于 startFrame（${shard.startFrame}..${shard.endFrame}）`);
  }
  if (list.length === 0) throw invalid('enqueue: 切分后没有任何分片（检查各镜头的 in / out 与 shardFrames）');
  return list;
}

/** 围栏核验：epoch 必须精确匹配且分片仍在 running；租约超时单独报 TIMEOUT_LEASE_EXPIRED。 */
export function assertLease(row, shardId, epoch, now) {
  if (row.epoch !== epoch || row.state !== 'running') throw stale(shardId, epoch, row);
  if (row.leaseExpiresAt !== null && row.leaseExpiresAt !== undefined && row.leaseExpiresAt <= now) throw expired(shardId, epoch, row.leaseExpiresAt);
}

/** 分片状态汇总成作业状态。 */
export function rollupStatus(counts) {
  const total = counts.queued + counts.running + counts.succeeded + counts.failed + counts.cancelled;
  if (counts.running > 0) return 'running';
  if (counts.succeeded === total) return 'succeeded';
  if (counts.failed > 0) return 'failed';
  return counts.cancelled > 0 ? 'cancelled' : 'queued';
}

/**
 * 归一化设备类清单：优先取 caps.deviceClasses（非空有效数组，去重），向后兼容单个 caps.deviceClass；
 * 两者同时传入时都要校验合法并合并去重。抛出的失败都是 INVALID_ARGUMENT。
 */
export function normalizeDeviceClasses(caps) {
  const listed = caps?.deviceClasses;
  const single = caps?.deviceClass;
  if (listed === undefined && single === undefined) throw invalid('caps.deviceClass 或 caps.deviceClasses 必须提供');
  const classes = [];
  if (listed !== undefined) {
    if (!Array.isArray(listed) || listed.length === 0) throw invalid('caps.deviceClasses 必须是非空数组');
    for (const [index, value] of listed.entries()) classes.push(needDeviceClass(value, `caps.deviceClasses[${index}]`));
  }
  if (single !== undefined) classes.push(needDeviceClass(single, 'caps.deviceClass'));
  return [...new Set(classes)];
}

export function validateCaps(caps) {
  normalizeDeviceClasses(caps);
  if (!Array.isArray(caps.backends) || !caps.backends.length) throw invalid('caps.backends 必须是非空字符串数组');
  for (const id of caps.backends) needString(id, 'caps.backends[]');
  if (caps.jobId !== undefined) needString(caps.jobId, 'caps.jobId');
}

export function validateStatus(status, expectedRev) {
  if (!['queued', 'running', ...TERMINAL_STATES].includes(status)) throw invalid('未知作业状态');
  if (expectedRev !== undefined) needFrame(expectedRev, 'expectedRev');
}

export function deadline(now, ttl) {
  if (!Number.isSafeInteger(now + ttl)) throw invalid('租约截止时间超出安全整数范围');
  return now + ttl;
}

function encode(value) {
  try {
    const json = JSON.stringify(value);
    if (json === undefined) throw new TypeError('值不能序列化');
    return json;
  } catch (cause) { throw invalid('作业数据必须能序列化为 JSON', { cause }); }
}

// 队尾只表示上一操作已经结束；异常仍由发起该操作的调用方接收。
export function serialize(queues, key, operation) {
  const run = (queues.get(key) ?? Promise.resolve()).then(operation);
  const clean = () => { if (queues.get(key) === tail) queues.delete(key); };
  const tail = run.then(clean, clean);
  queues.set(key, tail);
  return run;
}
const fileLocks = new Map();

const SCHEMA = `
CREATE TABLE IF NOT EXISTS bm_jobs (
  job_id TEXT PRIMARY KEY,
  film_id TEXT,
  status TEXT NOT NULL DEFAULT 'queued',
  rev INTEGER NOT NULL DEFAULT 0,
  payload_json TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS bm_shards (
  shard_id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL REFERENCES bm_jobs(job_id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  shot_id TEXT NOT NULL,
  start_frame INTEGER NOT NULL,
  end_frame INTEGER NOT NULL,
  device_class TEXT NOT NULL,
  backend TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'queued',
  epoch INTEGER NOT NULL DEFAULT 0,
  worker_id TEXT,
  lease_expires_at INTEGER,
  progress_json TEXT,
  result_json TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS bm_shards_claim ON bm_shards (state, device_class, backend, lease_expires_at, seq);
CREATE INDEX IF NOT EXISTS bm_shards_job ON bm_shards (job_id, seq);
`;

const parseJson = (text) => (text === null || text === undefined ? null : JSON.parse(text));

function shardFromRow(row) {
  return Object.freeze({
    shardId: row.shard_id, jobId: row.job_id, seq: row.seq, shotId: row.shot_id,
    startFrame: row.start_frame, endFrame: row.end_frame, deviceClass: row.device_class, backend: row.backend,
    state: row.state, epoch: row.epoch, workerId: row.worker_id, leaseExpiresAt: row.lease_expires_at,
    progress: parseJson(row.progress_json), result: parseJson(row.result_json),
    createdAt: row.created_at, updatedAt: row.updated_at,
  });
}

function jobFromRow(row) {
  return Object.freeze({
    jobId: row.job_id, filmId: row.film_id, status: row.status, rev: row.rev,
    payload: parseJson(row.payload_json), createdAt: row.created_at, updatedAt: row.updated_at,
  });
}

const claimFrom = (row, epoch, leaseExpiresAt) => Object.freeze({
  shardId: row.shard_id, jobId: row.job_id, shotId: row.shot_id, startFrame: row.start_frame, endFrame: row.end_frame,
  deviceClass: row.device_class, backend: row.backend, epoch, leaseExpiresAt,
});

/** node:sqlite WAL 作业存储。`createSqliteJobStore(file, opts)` 打开；`opts.now` 可注入时钟（单测用）。 */
export class SqliteJobStore {
  #handle;
  #db;
  #now;
  #closing;
  #key;
  #queue;
  #ready;

  constructor(handle, { now = () => Date.now(), readOnly = false } = {}) {
    this.#handle = handle;
    this.#db = handle.db;
    this.#now = now;
    this.#db.exec('PRAGMA foreign_keys = ON');
    const file = handle.path ?? ':memory:';
    this.#key = file === ':memory:' ? this.#db : realpathSync(path.resolve(file));
    if (file !== ':memory:' && process.platform === 'win32') this.#key = this.#key.toLowerCase();
    this.#queue = file === ':memory:' ? new Map() : fileLocks;
    this.#ready = readOnly ? Promise.resolve() : serialize(this.#queue, this.#key, () => withSqliteTx(this.#db, (db) => db.exec(SCHEMA)));
  }

  static async open(file, opts = {}) {
    const handle = await openSqliteWal(file, opts);
    try {
      const store = new SqliteJobStore(handle, opts);
      await store.#ready;
      return store;
    } catch (err) { await handle.close(); throw err; }
  }

  #queued(fn) {
    if (this.#closing) throw invalid('作业存储已关闭');
    return serialize(this.#queue, this.#key, async () => {
      await this.#ready;
      return fn(this.#db);
    });
  }

  #tx(fn) { return this.#queued((db) => withSqliteTx(db, fn)); }

  #rollup(db, jobId, now) {
    const counts = { queued: 0, running: 0, succeeded: 0, failed: 0, cancelled: 0 };
    for (const row of db.prepare('SELECT state, COUNT(*) AS n FROM bm_shards WHERE job_id = ? GROUP BY state').all(jobId)) {
      if (Object.hasOwn(counts, row.state)) counts[row.state] = Number(row.n);
    }
    db.prepare(`UPDATE bm_jobs SET status = CASE WHEN status = 'cancelled' THEN status ELSE ? END,
      rev = rev + 1, updated_at = ? WHERE job_id = ?`).run(rollupStatus(counts), now, jobId);
  }

  async enqueue(job) {
    const shards = normalizeShards(job);
    const jobId = needString(job.id ?? `job_${randomUUID()}`, 'jobId');
    return this.#tx((db) => {
      const now = this.#now();
      if (db.prepare('SELECT 1 FROM bm_jobs WHERE job_id = ?').get(jobId)) {
        throw new JobStoreError('CONFLICT_REV', `作业 ${jobId} 已存在`, { jobId });
      }
      db.prepare('INSERT INTO bm_jobs (job_id, film_id, status, rev, payload_json, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?, ?)')
        .run(jobId, job.filmId ?? null, 'queued', job.payload === undefined ? null : encode(job.payload), now, now);
      const insert = db.prepare(`INSERT INTO bm_shards
        (shard_id, job_id, seq, shot_id, start_frame, end_frame, device_class, backend, state, epoch, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'queued', 0, ?, ?)`);
      const shardIds = shards.map((shard, seq) => {
        const shardId = `${jobId}#${seq}`;
        insert.run(shardId, jobId, seq, shard.shotId, shard.startFrame, shard.endFrame, shard.deviceClass, shard.backend, now, now);
        return shardId;
      });
      return Object.freeze({ jobId, shardIds: Object.freeze(shardIds) });
    });
  }

  async claim(workerId, caps, leaseTtlMs) {
    needString(workerId, 'workerId');
    validateCaps(caps);
    needPositiveMs(leaseTtlMs, 'leaseTtlMs');
    const classes = normalizeDeviceClasses(caps);
    return this.#tx((db) => {
      const now = this.#now();
      const leaseExpiresAt = deadline(now, leaseTtlMs);
      const row = db.prepare(`SELECT s.* FROM bm_shards s JOIN bm_jobs j ON s.job_id = j.job_id
        WHERE s.device_class IN (${classes.map(() => '?').join(', ')})
          AND s.backend IN (${caps.backends.map(() => '?').join(', ')})
          AND j.status IN ('queued', 'running')
          ${caps.jobId === undefined ? '' : 'AND s.job_id = ?'}
          AND (s.state = 'queued' OR (s.state = 'running' AND s.lease_expires_at IS NOT NULL AND s.lease_expires_at <= ?))
        ORDER BY j.created_at ASC, s.seq ASC, s.shard_id ASC LIMIT 1`).get(...classes, ...caps.backends, ...(caps.jobId === undefined ? [] : [caps.jobId]), now);
      if (!row) return null;
      const epoch = row.epoch + 1;
      const done = db.prepare(`UPDATE bm_shards SET state = 'running', epoch = ?, worker_id = ?, lease_expires_at = ?, updated_at = ?
        WHERE shard_id = ? AND epoch = ?`).run(epoch, workerId, leaseExpiresAt, now, row.shard_id, row.epoch);
      if (done.changes !== 1) throw stale(row.shard_id, row.epoch, row);
      this.#rollup(db, row.job_id, now);
      return claimFrom(row, epoch, leaseExpiresAt);
    });
  }

  async heartbeat(shardId, epoch, extendMs, progress) {
    needString(shardId, 'shardId');
    needEpoch(epoch);
    needPositiveMs(extendMs, 'extendMs');
    return this.#tx((db) => {
      const now = this.#now();
      const row = db.prepare('SELECT * FROM bm_shards WHERE shard_id = ?').get(shardId);
      if (!row) throw new JobStoreError('NOT_FOUND', `分片 ${shardId} 不存在`, { shardId });
      assertLease({ epoch: row.epoch, state: row.state, leaseExpiresAt: row.lease_expires_at }, shardId, epoch, now);
      const progressJson = progress === undefined ? row.progress_json : encode(progress ?? null);
      const result = db.prepare('UPDATE bm_shards SET lease_expires_at = ?, progress_json = ?, updated_at = ? WHERE shard_id = ? AND epoch = ?')
        .run(deadline(now, extendMs), progressJson, now, shardId, epoch);
      if (result.changes !== 1) throw stale(shardId, epoch, row);
    });
  }

  async finish(shardId, epoch, outcome) {
    needString(shardId, 'shardId');
    needEpoch(epoch);
    if (!TERMINAL_STATES.includes(outcome?.status)) throw invalid(`outcome.status 只能是 ${TERMINAL_STATES.join(' / ')}`);
    return this.#tx((db) => {
      const now = this.#now();
      const row = db.prepare('SELECT * FROM bm_shards WHERE shard_id = ?').get(shardId);
      if (!row) throw new JobStoreError('NOT_FOUND', `分片 ${shardId} 不存在`, { shardId });
      if (row.epoch !== epoch) throw stale(shardId, epoch, row);
      if (row.state !== 'running') {
        if (row.state === outcome.status) return; // 终态幂等：同一结论重复提交不算错
        throw stale(shardId, epoch, row); // 终态防复写：绝不覆写已落定的结果
      }
      if (row.lease_expires_at !== null && row.lease_expires_at <= now) throw expired(shardId, epoch, row.lease_expires_at);
      const result = db.prepare(`UPDATE bm_shards SET state = ?, result_json = ?, lease_expires_at = NULL, updated_at = ?
        WHERE shard_id = ? AND epoch = ?`).run(outcome.status, encode(outcome), now, shardId, epoch);
      if (result.changes !== 1) throw stale(shardId, epoch, row);
      this.#rollup(db, row.job_id, now);
    });
  }

  /** 乐观锁改作业状态：expectedRev 与当前 rev 不符即抛 CONFLICT_REV（409）。 */
  async updateJobStatus(jobId, status, expectedRev) {
    needString(jobId, 'jobId');
    validateStatus(status, expectedRev);
    return this.#tx((db) => {
      const now = this.#now();
      const row = db.prepare('SELECT * FROM bm_jobs WHERE job_id = ?').get(jobId);
      if (!row) throw new JobStoreError('NOT_FOUND', `作业 ${jobId} 不存在`, { jobId });
      if (expectedRev !== undefined && row.rev !== expectedRev) {
        throw new JobStoreError('CONFLICT_REV', `作业 ${jobId} 的 rev 已从 ${expectedRev} 变为 ${row.rev}`, { jobId, expectedRev, currentRev: row.rev });
      }
      const result = db.prepare('UPDATE bm_jobs SET status = ?, rev = rev + 1, updated_at = ? WHERE job_id = ? AND rev = ?').run(status, now, jobId, row.rev);
      if (result.changes !== 1) {
        const current = db.prepare('SELECT rev FROM bm_jobs WHERE job_id = ?').get(jobId);
        if (!current) throw new JobStoreError('NOT_FOUND', `作业 ${jobId} 不存在`, { jobId });
        throw new JobStoreError('CONFLICT_REV', `作业 ${jobId} 的版本更新未生效`, { jobId, expectedRev: row.rev, currentRev: current.rev });
      }
      return Object.freeze({ jobId, status, rev: row.rev + 1 });
    });
  }

  async getJob(jobId) {
    return this.#queued((db) => {
      const row = db.prepare('SELECT * FROM bm_jobs WHERE job_id = ?').get(needString(jobId, 'jobId'));
      return row ? jobFromRow(row) : null;
    });
  }

  async listShards(jobId) {
    return this.#queued((db) => Object.freeze(db.prepare('SELECT * FROM bm_shards WHERE job_id = ? ORDER BY seq ASC')
      .all(needString(jobId, 'jobId')).map(shardFromRow)));
  }

  async close() {
    this.#closing ??= serialize(this.#queue, this.#key, () => this.#handle.close());
    return this.#closing;
  }
}

export async function createSqliteJobStore(file, opts = {}) {
  return SqliteJobStore.open(file, opts);
}

export { createLegacyJobStoreAdapter } from './legacy-adapter.mjs';
