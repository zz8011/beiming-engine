// 北冥仓库 · 离屏出片 · pull-lease/0.1 分布式切片调度与工作节点客户端（WP3）：
// 纯 Node 内置模块实现，严格遵守 pull-lease/0.1 HTTP 线协议（零逆向导入 beiming/），支持无状态抢单、心跳续租、超时回收重派、坏节点 Fail-Closed 隔离与内容寻址（CAS）流式核验。
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import process from 'node:process';
import { spawn } from 'node:child_process';
import { Readable } from 'node:stream';
import { fileURLToPath, URL } from 'node:url';
import { CliError } from '../../core/foundation/cli.mjs';

export const PULL_LEASE_FORMAT = 'pull-lease/0.1';
const PREFIX = '/pull-lease/v0.1';
const ROOT = fs.realpathSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..'));
const OFFSCREEN_CLI = path.join(ROOT, 'engine', 'offscreen', 'cli.mjs');
const FARM_CLI = path.join(ROOT, 'tools', 'offscreen', 'farm.mjs');
const STITCHABLE_SHARD = '--render-stitchable-shard';
const SEGMENT = /^[A-Za-z0-9_-]{1,128}$/, WORKER_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/, HEX64 = /^[0-9a-f]{64}$/;
const CAS_URI = /^cas:\/\/sha256\/([0-9a-f]{64})$/, BEARER = /^Bearer\s+(\S+)$/i, UNSAFE_TOKEN = /[\s\p{Cc}]/u;
const DEFAULT_MAX_BODY = 1 << 20, DEFAULT_MAX_ARTIFACT_BYTES = 512 * 1024 * 1024;
const DEFAULT_LEASE_MS = 60_000, DEFAULT_POLL_MS = 300, DEFAULT_MAX_WORKER_FAILURES = 3;

const HTTP_BY_PREFIX = [['usage.', 400], ['auth.', 403], ['contract.', 422], ['busy.', 409], ['env.', 503], ['timeout.', 504], ['failure.', 500]];
const EXIT_BY_PREFIX = [['usage.', 2], ['env.', 3], ['contract.', 4], ['auth.', 4], ['busy.', 5], ['timeout.', 124], ['failure.', 1]];
const httpStatusOf = (c) => HTTP_BY_PREFIX.find(([p]) => String(c).startsWith(p))?.[1] ?? 500;
const exitCodeOf = (c) => EXIT_BY_PREFIX.find(([p]) => String(c).startsWith(p))?.[1] ?? 1;
const pad = (n) => String(n).padStart(6, '0');
const nonEmpty = (v) => typeof v === 'string' && v.trim() !== '' && !v.includes('\0');
const safeToken = (v) => nonEmpty(v) && !UNSAFE_TOKEN.test(v);
const positive = (v) => Number.isSafeInteger(v) && v > 0;
const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const sha256Text = (s) => createHash('sha256').update(String(s), 'utf8').digest();
const okEnv = (data) => ({ format: PULL_LEASE_FORMAT, ok: true, data });
const errEnv = (code, message) => ({ format: PULL_LEASE_FORMAT, ok: false, exitCode: exitCodeOf(code), error: { code, message } });

export class PullLeaseError extends Error {
  constructor(code, message, { status = httpStatusOf(code), hint, exitCode = exitCodeOf(code), cause } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'PullLeaseError'; this.code = code; this.status = status; this.exitCode = exitCode;
    if (hint !== undefined) this.hint = hint;
  }
}

const describeError = (err) => {
  if (err instanceof Error) return { code: typeof err.code === 'string' ? err.code : null, message: err.message || err.name };
  if (typeof err === 'string') return { code: null, message: err };
  if (isPlainObject(err) && typeof err.message === 'string') return { code: typeof err.code === 'string' ? err.code : null, message: err.message };
  return { code: null, message: String(err) };
};

// 轮询等待保持定时器引用（不 unref），确保独立 worker 空转期间事件循环存活直到达到 idleExitMs 或收到中止信号
const sleep = (ms, signal) => new Promise((resolve) => {
  if (signal?.aborted) return resolve();
  const onAbort = () => { clearTimeout(t); resolve(); };
  const t = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
  signal?.addEventListener('abort', onAbort, { once: true });
});

const sha256File = (filePath) => new Promise((resolve, reject) => {
  const h = createHash('sha256'), s = fs.createReadStream(filePath);
  s.on('data', (c) => h.update(c)); s.once('error', reject); s.once('end', () => resolve(h.digest('hex')));
});

function sendJson(res, status, body, extra = {}) {
  if (res.writableEnded || res.destroyed || res.headersSent) return;
  const payload = `${JSON.stringify(body)}\n`;
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(payload), 'cache-control': 'no-store', ...extra });
  res.end(payload);
}

const verifyBearer = (req, expectedDigest) => {
  if (!expectedDigest) return true;
  const m = BEARER.exec(typeof req.headers.authorization === 'string' ? req.headers.authorization.trim() : '');
  return Boolean(m && timingSafeEqual(sha256Text(m[1]), expectedDigest));
};

/** 校验作品相对路径落在仓库 root 之内（拒绝对路径、..、NUL 与越界符号链接）。 */
export function resolveSafeWorkPath(root, workRel) {
  if (typeof workRel !== 'string' || !workRel.trim() || workRel.includes('\0') || path.isAbsolute(workRel)) {
    throw new CliError('contract.bad-path', `非法作品路径：${String(workRel)}`, null);
  }
  const realRoot = fs.realpathSync(root);
  const inside = (p) => { const r = path.relative(realRoot, p); return Boolean(r && r !== '..' && !r.startsWith(`..${path.sep}`) && !path.isAbsolute(r)); };
  const candidate = path.resolve(realRoot, workRel);
  if (!inside(candidate)) throw new CliError('contract.bad-path', `作品路径越出仓库根：${workRel}`, null);
  let realTarget;
  try { realTarget = fs.realpathSync(candidate); } catch { throw new CliError('contract.bad-path', `作品文件不存在：${workRel}`, null); }
  if (!inside(realTarget) || !fs.statSync(realTarget).isFile()) throw new CliError('contract.bad-path', `作品符号链接越界或非普通文件：${workRel}`, null);
  return realTarget;
}

export function assertShardId(id) {
  if (typeof id !== 'string' || !SEGMENT.test(id)) throw new PullLeaseError('contract.bad-path', `非法切片标识：${String(id)}`, { status: 422 });
  return id;
}

export function assertWorkerId(id) {
  if (typeof id !== 'string' || !WORKER_ID_RE.test(id)) throw new PullLeaseError('usage.bad-argument', `非法 workerId：${String(id)}`, { status: 400 });
  return id;
}

// ── 轻量本地 CAS（cas://sha256/<64hex>，流式摘要、原子落盘、硬链接或拷贝物化） ──

function createFarmCas(casDir) {
  fs.mkdirSync(casDir, { recursive: true });
  const root = fs.realpathSync(casDir);
  for (const sub of ['blobs', 'tmp']) fs.mkdirSync(path.join(root, sub), { recursive: true });
  const blobPath = (hex) => path.join(root, 'blobs', hex.slice(0, 2), hex);
  const hexOf = (uri) => {
    const m = typeof uri === 'string' ? CAS_URI.exec(uri) : null;
    if (!m) throw new PullLeaseError('usage.bad-argument', `非法 CAS 引用：${String(uri)}`, { status: 400 });
    return m[1];
  };
  return Object.freeze({
    root,
    async put(source, { maxBytes = Infinity, minBytes = 0, expectedSha256 = null } = {}) {
      const staging = path.join(root, 'tmp', `.put-${randomUUID()}`);
      const h = createHash('sha256');
      let bytes = 0, handle = null;
      try {
        handle = await fs.promises.open(staging, 'wx', 0o600);
        for await (const chunk of source) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          if ((bytes += buf.length) > maxBytes) throw new PullLeaseError('contract.over-budget', `切片体积超上限 ${maxBytes}。`, { status: 413 });
          h.update(buf);
          for (let off = 0; off < buf.length;) {
            const { bytesWritten } = await handle.write(buf, off, buf.length - off);
            if (bytesWritten <= 0) throw new Error('写入停滞');
            off += bytesWritten;
          }
        }
        await handle.close(); handle = null;
        const hex = h.digest('hex');
        if (bytes < minBytes) throw new PullLeaseError('contract.delivery-mismatch', '上传为空文件。', { status: 422 });
        if (expectedSha256 && hex !== expectedSha256) throw new PullLeaseError('contract.delivery-mismatch', '传输摘要不符。', { status: 422 });
        const blob = blobPath(hex);
        fs.mkdirSync(path.dirname(blob), { recursive: true });
        if (fs.lstatSync(blob, { throwIfNoEntry: false })?.isFile()) fs.rmSync(staging, { force: true });
        else { if (process.platform !== 'win32') fs.chmodSync(staging, 0o444); fs.renameSync(staging, blob); }
        return { uri: `cas://sha256/${hex}`, sha256: hex, bytes };
      } finally {
        if (handle) await handle.close().catch(() => {});
        try { fs.rmSync(staging, { force: true }); } catch { /* ignore */ }
      }
    },
    async stat(uri) {
      const hex = hexOf(uri), st = fs.lstatSync(blobPath(hex), { throwIfNoEntry: false });
      return st?.isFile() ? { uri, sha256: hex, bytes: st.size } : null;
    },
    async materializeLocal(uri, destPath) {
      const hex = hexOf(uri), blob = blobPath(hex);
      if (!fs.lstatSync(blob, { throwIfNoEntry: false })?.isFile()) throw new PullLeaseError('usage.bad-argument', `产物不存在：${uri}`, { status: 400 });
      const target = path.resolve(destPath), rel = path.relative(root, target);
      if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) throw new PullLeaseError('contract.bad-path', `物化目标不能落在 CAS 目录内：${target}`, { status: 422 });
      const cur = fs.lstatSync(target, { throwIfNoEntry: false });
      if (cur?.isSymbolicLink() || cur?.isDirectory()) throw new PullLeaseError('contract.bad-path', `非法物化目标：${target}`, { status: 422 });
      fs.mkdirSync(path.dirname(target), { recursive: true });
      const pending = path.join(path.dirname(target), `.mat-${randomUUID()}.tmp`);
      let linked = false;
      if (process.platform !== 'win32') { try { fs.linkSync(blob, pending); linked = true; } catch { /* copy fallback */ } }
      if (!linked) fs.copyFileSync(blob, pending, fs.constants.COPYFILE_EXCL);
      try { fs.renameSync(pending, target); } finally { try { fs.rmSync(pending, { force: true }); } catch { /* ignore */ } }
      return { uri, path: target, bytes: fs.lstatSync(target).size, linked };
    },
  });
}

// ── 轻量 pull-lease/0.1 队列 + Fail-Closed 守卫层 ──

function createFarmPullQueue(queueDir = null, { clock = () => Date.now(), defaultLeaseMs = DEFAULT_LEASE_MS, maxAttempts = 3 } = {}) {
  let file = null;
  if (queueDir) { fs.mkdirSync(queueDir, { recursive: true }); file = path.join(fs.realpathSync(queueDir), 'queue.json'); }
  const jobs = new Map();
  const persist = () => {
    if (!file) return;
    const tmp = `${file}.${process.pid}.${randomBytes(3).toString('hex')}.tmp`;
    try {
      fs.writeFileSync(tmp, `${JSON.stringify({ format: 'pull-queue/0.1', jobs: [...jobs.values()] })}\n`);
      fs.renameSync(tmp, file);
    } catch (err) {
      try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
      throw err;
    }
  };
  const envOf = (j) => ({ pool: j.spec.pool, lane: j.spec.lane, capsRequired: [...j.spec.capsRequired], localityGroup: j.spec.localityGroup, maxWallMs: j.spec.maxWallMs, payload: structuredClone(j.spec.payload), maxAttempts: j.maxAttempts });
  const leaseView = (j) => ({ leaseId: j.lease.leaseId, jobId: j.jobId, attempt: j.lease.attempt, workerId: j.lease.workerId, expiresAt: j.lease.expiresAt, envelope: envOf(j), partialArtifacts: structuredClone(j.partialArtifacts) });
  const snapOf = (j) => ({ jobId: j.jobId, state: j.state, attempt: j.attempt, maxAttempts: j.maxAttempts, envelope: envOf(j), partialArtifacts: structuredClone(j.partialArtifacts), lease: j.lease ? { workerId: j.lease.workerId, attempt: j.lease.attempt, expiresAt: j.lease.expiresAt, progress: structuredClone(j.lease.progress) } : null, outcome: structuredClone(j.outcome), lastError: structuredClone(j.lastError), enqueuedAt: j.enqueuedAt, updatedAt: j.updatedAt });
  const requeue = (j) => { jobs.delete(j.jobId); jobs.set(j.jobId, j); };
  const reapNow = () => {
    const at = Number(clock()), reaped = [];
    for (const j of [...jobs.values()]) {
      if (!j.lease || at <= j.lease.expiresAt) continue;
      const again = j.attempt < j.maxAttempts, lid = j.lease.leaseId;
      const next = { ...j, state: again ? 'queued' : 'failed', lease: null, lastError: { code: 'busy.lease-expired', message: `第 ${j.attempt} 轮租约过期，已被回收。`, retryable: again, attempt: j.attempt, at }, updatedAt: at };
      if (again) requeue(next); else jobs.set(next.jobId, next);
      reaped.push({ jobId: j.jobId, leaseId: lid, attempt: j.attempt, nextState: next.state });
    }
    if (reaped.length) persist();
    return { reaped };
  };
  const activeOf = (leaseId) => {
    if (!nonEmpty(leaseId)) throw new PullLeaseError('usage.bad-argument', 'leaseId 必须是非空字符串。', { status: 400 });
    const j = [...jobs.values()].find((c) => c.lease?.leaseId === leaseId);
    if (!j || Number(clock()) > j.lease.expiresAt) throw new PullLeaseError('busy.lease-expired', '租约已过期或已被收回。', { status: 409 });
    return j;
  };
  return Object.freeze({
    async enqueue(env) {
      if (!isPlainObject(env) || !nonEmpty(env.idempotencyKey) || !nonEmpty(env.pool) || !nonEmpty(env.lane) || !nonEmpty(env.localityGroup) || !Array.isArray(env.capsRequired) || !positive(env.maxWallMs)) {
        throw new PullLeaseError('usage.bad-argument', '作业信封字段不合法。', { status: 400 });
      }
      const attempts = env.maxAttempts ?? maxAttempts;
      if (!positive(attempts)) throw new PullLeaseError('usage.bad-argument', 'maxAttempts 必须是正整数。', { status: 400 });
      const spec = { idempotencyKey: env.idempotencyKey, pool: env.pool, lane: env.lane, capsRequired: [...new Set(env.capsRequired)].sort(), localityGroup: env.localityGroup, maxWallMs: env.maxWallMs, payload: structuredClone(env.payload ?? null), maxAttempts: attempts };
      const dup = [...jobs.values()].find((j) => j.spec.idempotencyKey === spec.idempotencyKey);
      if (dup) {
        if (JSON.stringify(dup.spec) !== JSON.stringify(spec)) throw new PullLeaseError('busy.rev-conflict', `幂等键 ${spec.idempotencyKey} 规格冲突。`, { status: 409 });
        return { jobId: dup.jobId, deduplicated: true, state: dup.state, attempt: dup.attempt };
      }
      const at = Number(clock());
      const job = { jobId: `j-${randomUUID()}`, spec, state: 'queued', attempt: 0, maxAttempts: attempts, partialArtifacts: [], lease: null, outcome: null, lastError: null, enqueuedAt: at, updatedAt: at };
      jobs.set(job.jobId, job); persist();
      return { jobId: job.jobId, deduplicated: false, state: 'queued', attempt: 0 };
    },
    async claim({ workerId, pools, lanes, caps = [], localityGroup, leaseMs = defaultLeaseMs } = {}) {
      if (!nonEmpty(workerId) || !nonEmpty(localityGroup) || !Array.isArray(pools) || !Array.isArray(lanes) || !Array.isArray(caps) || !positive(leaseMs)) {
        throw new PullLeaseError('usage.bad-argument', 'claim 参数不合法。', { status: 400 });
      }
      reapNow();
      const match = [...jobs.values()].find((j) => j.state === 'queued' && j.attempt < j.maxAttempts && pools.includes(j.spec.pool) && lanes.includes(j.spec.lane) && j.spec.capsRequired.every((c) => caps.includes(c)) && j.spec.localityGroup === localityGroup);
      if (!match) return null;
      const at = Number(clock());
      const lease = { leaseId: randomUUID(), workerId, attempt: match.attempt + 1, expiresAt: at + leaseMs, leaseMs, progress: null };
      const next = { ...match, state: 'leased', attempt: lease.attempt, lease, updatedAt: at };
      jobs.set(next.jobId, next); persist();
      return leaseView(next);
    },
    async heartbeat(leaseId, { progress, partialArtifacts = [], extendMs } = {}) {
      if (extendMs !== undefined && !positive(extendMs)) throw new PullLeaseError('usage.bad-argument', 'extendMs 必须是正整数。', { status: 400 });
      const j = activeOf(leaseId), at = Number(clock()), seen = new Set(j.partialArtifacts.map((a) => a.uri)), merged = [...j.partialArtifacts];
      for (const item of Array.isArray(partialArtifacts) ? partialArtifacts : []) {
        if (isPlainObject(item) && nonEmpty(item.uri) && !seen.has(item.uri)) { seen.add(item.uri); merged.push(structuredClone(item)); }
      }
      const next = { ...j, partialArtifacts: merged, lease: { ...j.lease, expiresAt: at + (extendMs ?? j.lease.leaseMs), progress: progress === undefined ? j.lease.progress : structuredClone(progress) }, updatedAt: at };
      jobs.set(next.jobId, next); persist();
      return leaseView(next);
    },
    async complete(leaseId, outcome = {}) {
      const j = activeOf(leaseId), next = { ...j, state: 'succeeded', lease: null, outcome: structuredClone(outcome), updatedAt: Number(clock()) };
      jobs.set(next.jobId, next); persist();
      return snapOf(next);
    },
    async fail(leaseId, error, { retryable = false } = {}) {
      const j = activeOf(leaseId), at = Number(clock()), again = retryable === true && j.attempt < j.maxAttempts;
      const next = { ...j, state: again ? 'queued' : 'failed', lease: null, lastError: { ...describeError(error), retryable: again, attempt: j.attempt, at }, updatedAt: at };
      if (again) requeue(next); else jobs.set(next.jobId, next);
      persist();
      return snapOf(next);
    },
    async reapExpiredLeases() { return reapNow(); },
    async getJob(jobId) { const j = jobs.get(jobId); return j ? snapOf(j) : null; },
    async listJobs({ state } = {}) { return [...jobs.values()].filter((j) => !state || j.state === state).map(snapOf); },
  });
}

export function createFarmQueueGuard(queue, { cas, maxWorkerFailures = DEFAULT_MAX_WORKER_FAILURES, onQuarantine = null, onReap = null } = {}) {
  const activeLeases = new Map(), consecutiveFailures = new Map(), quarantined = new Set();
  const strike = (workerId, reason) => {
    if (!workerId) return;
    const count = (consecutiveFailures.get(workerId) ?? 0) + 1;
    consecutiveFailures.set(workerId, count);
    if (count >= maxWorkerFailures && !quarantined.has(workerId)) { quarantined.add(workerId); onQuarantine?.({ workerId, failures: count, reason }); }
  };
  async function reapAndPenalize() {
    const res = await queue.reapExpiredLeases();
    for (const entry of res.reaped) {
      const meta = activeLeases.get(entry.leaseId);
      activeLeases.delete(entry.leaseId);
      if (meta) { strike(meta.workerId, 'lease-expired'); onReap?.({ ...entry, workerId: meta.workerId, shardId: meta.shardId }); }
    }
    return res;
  }
  return Object.freeze({
    isQuarantined: (w) => quarantined.has(w),
    quarantinedWorkers: () => [...quarantined],
    getActiveLease: (id) => activeLeases.get(id) ?? null,
    reapExpiredLeases: reapAndPenalize,
    enqueue: (env) => queue.enqueue(env),
    getJob: (id) => queue.getJob(id),
    listJobs: (o) => queue.listJobs(o),
    async claim(params) {
      assertWorkerId(params?.workerId);
      await reapAndPenalize();
      if (quarantined.has(params.workerId)) throw new PullLeaseError('auth.policy-denied', `工作节点 ${params.workerId} 连续异常，已被隔离。`, { status: 403 });
      const lease = await queue.claim(params);
      if (lease) { const p = lease.envelope?.payload ?? {}; activeLeases.set(lease.leaseId, { jobId: lease.jobId, workerId: lease.workerId, shardId: p.shardId, from: p.from, to: p.to }); }
      return lease;
    },
    async heartbeat(leaseId, opts) {
      await reapAndPenalize();
      const meta = activeLeases.get(leaseId);
      if (meta && quarantined.has(meta.workerId)) throw new PullLeaseError('auth.policy-denied', `工作节点 ${meta.workerId} 已被隔离，拒绝续租。`, { status: 403 });
      return queue.heartbeat(leaseId, opts);
    },
    async complete(leaseId, outcome) {
      await reapAndPenalize();
      const meta = activeLeases.get(leaseId);
      if (meta && quarantined.has(meta.workerId)) throw new PullLeaseError('auth.policy-denied', `工作节点 ${meta.workerId} 已被隔离，拒绝提交。`, { status: 403 });
      if (meta) {
        const enc = outcome?.encode;
        const badShape = !isPlainObject(outcome) || outcome.from !== meta.from || outcome.to !== meta.to || outcome.frames !== meta.to - meta.from || !HEX64.test(String(outcome.sha256 || '')) || typeof outcome.artifactUri !== 'string' || !isPlainObject(enc) || typeof enc.encoder !== 'string';
        let casStat = null;
        if (!badShape) { try { casStat = await cas.stat(outcome.artifactUri); } catch { casStat = null; } }
        if (badShape || !casStat || casStat.sha256 !== outcome.sha256 || casStat.bytes <= 0) {
          const reason = badShape ? '切片结果字段与租约规格不符' : '切片产物在 CAS 中缺失或摘要不符';
          activeLeases.delete(leaseId); strike(meta.workerId, reason);
          try { await queue.fail(leaseId, { code: 'contract.delivery-mismatch', message: reason }, { retryable: true }); } catch { /* ignore */ }
          throw new PullLeaseError('contract.delivery-mismatch', `${reason}，已拒收并回收重派。`, { status: 422 });
        }
      }
      const snap = await queue.complete(leaseId, outcome);
      if (meta) { activeLeases.delete(leaseId); consecutiveFailures.set(meta.workerId, 0); }
      return snap;
    },
    async fail(leaseId, error, opts) {
      const meta = activeLeases.get(leaseId);
      const snap = await queue.fail(leaseId, error, opts);
      if (meta) { activeLeases.delete(leaseId); strike(meta.workerId, error?.code || error?.message || 'failed'); }
      return snap;
    },
  });
}

async function readJsonBody(req, maxBytes = DEFAULT_MAX_BODY) {
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > maxBytes) throw new PullLeaseError('usage.bad-argument', `请求体超上限 ${maxBytes}。`, { status: 413 });
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if ((total += buf.length) > maxBytes) throw new PullLeaseError('usage.bad-argument', `请求体超上限 ${maxBytes}。`, { status: 413 });
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks, total).toString('utf8').trim();
  if (!raw) return {};
  let parsed;
  try { parsed = JSON.parse(raw); } catch { throw new PullLeaseError('usage.bad-argument', '请求体不是合法 JSON。', { status: 400 }); }
  if (!isPlainObject(parsed)) throw new PullLeaseError('usage.bad-argument', '请求体必须是 JSON 对象。', { status: 400 });
  return parsed;
}

const checkSegment = (value, what) => {
  if (typeof value !== 'string' || !SEGMENT.test(value)) {
    throw new PullLeaseError('usage.bad-argument', `${what} 只能含字母、数字、下划线或连字符，长度 1 到 128。`, { status: 400 });
  }
  return value;
};

const decodeSeg = (raw, what) => {
  let s;
  try { s = decodeURIComponent(raw); } catch { throw new PullLeaseError('usage.bad-argument', `${what} 编码非法。`, { status: 400 }); }
  return checkSegment(s, what);
};

/** 协调器 HTTP 服务：实现 pull-lease/0.1 全部路由，加 /farm/v0.1/artifacts/:shardId 与 /farm/v0.1/status。 */
export async function createPullLeaseFarmServer({
  queueDir = null, casDir, host = '127.0.0.1', port = 0, authToken = randomBytes(24).toString('hex'),
  defaultLeaseMs = DEFAULT_LEASE_MS, maxAttempts = 2, maxWorkerFailures = DEFAULT_MAX_WORKER_FAILURES,
  maxArtifactBytes = DEFAULT_MAX_ARTIFACT_BYTES, clock = () => Date.now(), onQuarantine = null, onReap = null,
} = {}) {
  if (!casDir) throw new PullLeaseError('usage.bad-argument', 'casDir 不能为空。', { status: 400 });
  if (authToken !== null && authToken !== undefined && !safeToken(authToken)) throw new PullLeaseError('usage.bad-argument', 'authToken 必须是不含空白与控制字符的非空字符串或 null。', { status: 400 });
  const cas = createFarmCas(casDir);
  const guardedQueue = createFarmQueueGuard(createFarmPullQueue(queueDir, { clock, defaultLeaseMs, maxAttempts }), { cas, maxWorkerFailures, onQuarantine, onReap });
  const expectedTokenDigest = authToken ? sha256Text(authToken) : null;
  let totalShards = 0;

  async function handlePullLeaseRoute(req, res, pathname) {
    const parts = pathname.slice(PREFIX.length + 1).split('/');
    let route = null;
    if (parts.length === 1 && parts[0] === 'enqueue') route = { allow: 'POST', run: async () => guardedQueue.enqueue(await readJsonBody(req)) };
    else if (parts.length === 1 && parts[0] === 'claim') route = { allow: 'POST', run: async () => guardedQueue.claim(await readJsonBody(req)) };
    else if (parts.length === 2 && parts[0] === 'jobs') route = { allow: 'GET', run: async () => { const j = await guardedQueue.getJob(decodeSeg(parts[1], 'jobId')); if (!j) throw new PullLeaseError('usage.bad-argument', '作业不存在。', { status: 404 }); return j; } };
    else if (parts.length === 3 && parts[0] === 'leases') {
      const lid = decodeSeg(parts[1], 'leaseId');
      if (parts[2] === 'heartbeat') route = { allow: 'POST', run: async () => guardedQueue.heartbeat(lid, await readJsonBody(req)) };
      else if (parts[2] === 'complete') route = { allow: 'POST', run: async () => guardedQueue.complete(lid, (await readJsonBody(req)).outcome) };
      else if (parts[2] === 'fail') route = { allow: 'POST', run: async () => { const b = await readJsonBody(req); return guardedQueue.fail(lid, b.error, { retryable: b.retryable }); } };
    }
    if (!route) throw new PullLeaseError('usage.bad-argument', `未知路径：${pathname}`, { status: 404 });
    if (req.method !== route.allow) return sendJson(res, 405, errEnv('usage.bad-argument', `只接受 ${route.allow}。`), { allow: route.allow, ...(req.readableEnded ? {} : { connection: 'close' }) });
    sendJson(res, 200, okEnv(await route.run()));
  }

  async function handleArtifactUpload(req, res, shardId) {
    assertShardId(shardId);
    await guardedQueue.reapExpiredLeases();
    const leaseId = typeof req.headers['x-lease-id'] === 'string' ? req.headers['x-lease-id'].trim() : '';
    const active = guardedQueue.getActiveLease(leaseId);
    if (!active || active.shardId !== shardId) throw new PullLeaseError('busy.lease-expired', `上传切片 ${shardId} 的租约无效或已过期。`, { status: 409 });
    if (guardedQueue.isQuarantined(active.workerId)) throw new PullLeaseError('auth.policy-denied', `工作节点 ${active.workerId} 已被隔离，拒绝上传。`, { status: 403 });
    const expectedSha = typeof req.headers['x-shard-sha256'] === 'string' ? req.headers['x-shard-sha256'].trim().toLowerCase() : null;
    if (expectedSha !== null && !HEX64.test(expectedSha)) throw new PullLeaseError('usage.bad-argument', 'x-shard-sha256 必须是 64 位小写 hex。', { status: 400 });
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > maxArtifactBytes) throw new PullLeaseError('contract.over-budget', `切片体积超上限 ${maxArtifactBytes}。`, { status: 413 });
    const stored = await cas.put(Readable.from(req), { maxBytes: maxArtifactBytes, minBytes: 1, expectedSha256: expectedSha });
    sendJson(res, 200, okEnv(stored));
  }

  const server = http.createServer(async (req, res) => {
    try {
      let pathname;
      try { pathname = new URL(req.url ?? '/', 'http://localhost').pathname; } catch { return sendJson(res, 400, errEnv('usage.bad-argument', '请求路径非法。')); }
      if (!verifyBearer(req, expectedTokenDigest)) return sendJson(res, 403, errEnv('auth.policy-denied', '缺少或错误的 Bearer 令牌。'), { connection: 'close' });
      if (pathname.startsWith(`${PREFIX}/`)) return await handlePullLeaseRoute(req, res, pathname);
      if (pathname === '/farm/v0.1/status') {
        if (req.method !== 'GET') return sendJson(res, 405, errEnv('usage.bad-argument', '只接受 GET。'), { allow: 'GET' });
        await guardedQueue.reapExpiredLeases();
        const jobs = await guardedQueue.listJobs(), c = { total: totalShards || jobs.length, queued: 0, leased: 0, succeeded: 0, failed: 0 };
        for (const j of jobs) c[j.state] = (c[j.state] ?? 0) + 1;
        return sendJson(res, 200, okEnv({ ...c, done: c.total > 0 && c.succeeded + c.failed >= c.total, quarantinedWorkers: guardedQueue.quarantinedWorkers() }));
      }
      if (pathname.startsWith('/farm/v0.1/artifacts/')) {
        if (req.method !== 'PUT') return sendJson(res, 405, errEnv('usage.bad-argument', '只接受 PUT。'), { allow: 'PUT' });
        let shardId;
        try { shardId = decodeURIComponent(pathname.slice('/farm/v0.1/artifacts/'.length)); } catch { return sendJson(res, 400, errEnv('usage.bad-argument', '切片标识编码非法。')); }
        return await handleArtifactUpload(req, res, shardId);
      }
      sendJson(res, 404, errEnv('usage.bad-argument', `未知路径：${pathname}`));
    } catch (error) {
      const known = error instanceof PullLeaseError, code = known ? error.code : 'usage.bad-argument';
      const status = known && Number.isInteger(error.status) ? error.status : (known ? httpStatusOf(code) : 500);
      if (status === 413) res.once('finish', () => req.destroy());
      sendJson(res, status, errEnv(code, known ? error.message : '服务端处理失败。'), (!req.readableEnded || status === 403 || status === 413) ? { connection: 'close' } : {});
    }
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, host, () => { server.off('error', reject); resolve(); }); });
  const addr = server.address(), url = `http://${addr.family === 'IPv6' ? `[${addr.address}]` : addr.address}:${addr.port}`;
  let closing = null;
  const close = () => (closing ??= new Promise((resolve, reject) => { server.closeIdleConnections?.(); server.close((e) => (e ? reject(e) : resolve())); server.closeAllConnections?.(); }));
  return Object.freeze({ server, url, port: addr.port, authToken, cas, queue: guardedQueue, setTotalShards: (n) => { totalShards = n; }, close });
}

/** pull-lease/0.1 HTTP 客户端（与 beiming/jobs/pull-lease.mjs 线协议严格对齐）。 */
export function createFarmPullLeaseClient({ baseUrl, authToken = null, workerId = null, timeoutMs = 15_000 } = {}) {
  let origin;
  try {
    const u = new URL(baseUrl);
    if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.search || u.hash || u.username || u.password) throw new Error('url');
    origin = u.href.replace(/\/+$/, '');
  } catch { throw new PullLeaseError('usage.bad-argument', 'baseUrl 必须是合法的 http:// 或 https:// 地址且不含查询串、片段或凭据。', { status: 400 }); }
  if (authToken !== null && authToken !== undefined && !safeToken(authToken)) throw new PullLeaseError('usage.bad-argument', 'authToken 非法。', { status: 400 });
  if (workerId !== null && workerId !== undefined && !nonEmpty(workerId)) throw new PullLeaseError('usage.bad-argument', 'workerId 非法。', { status: 400 });
  if (!positive(timeoutMs)) throw new PullLeaseError('usage.bad-argument', 'timeoutMs 必须是正整数。', { status: 400 });
  async function req(method, pathname, body, { signal } = {}) {
    const headers = { accept: 'application/json', ...(authToken ? { authorization: `Bearer ${authToken}` } : {}), ...(body !== undefined ? { 'content-type': 'application/json; charset=utf-8' } : {}) };
    const timeoutSig = AbortSignal.timeout(timeoutMs);
    const reqSignal = signal ? AbortSignal.any([timeoutSig, signal]) : timeoutSig;
    const response = await fetch(`${origin}${PREFIX}${pathname}`, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined, redirect: 'error', signal: reqSignal });
    let parsed;
    try { parsed = JSON.parse(await response.text()); } catch { throw new PullLeaseError('usage.bad-argument', `非 JSON 响应（HTTP ${response.status}）。`, { status: response.status }); }
    if (!isPlainObject(parsed) || parsed.format !== PULL_LEASE_FORMAT || typeof parsed.ok !== 'boolean') throw new PullLeaseError('usage.bad-argument', `响应不合 ${PULL_LEASE_FORMAT} 协议。`, { status: response.status });
    if (!response.ok || !parsed.ok) {
      const err = isPlainObject(parsed.error) ? parsed.error : {}, code = typeof err.code === 'string' ? err.code : 'usage.bad-argument';
      throw new PullLeaseError(code, typeof err.message === 'string' ? err.message : `请求失败（HTTP ${response.status}）。`, { status: response.status, exitCode: Number.isInteger(parsed.exitCode) && parsed.exitCode >= 1 && parsed.exitCode <= 255 ? parsed.exitCode : exitCodeOf(code) });
    }
    return parsed.data;
  }
  return Object.freeze({
    baseUrl: origin,
    enqueue: (env) => req('POST', '/enqueue', env),
    claim: ({ workerId: id, pools, lanes, caps = [], localityGroup, leaseMs, signal } = {}) => req('POST', '/claim', { workerId: id ?? workerId, pools, lanes, caps, localityGroup, ...(leaseMs !== undefined ? { leaseMs } : {}) }, { signal }),
    heartbeat: (leaseId, { progress, partialArtifacts = [], extendMs, signal } = {}) => req('POST', `/leases/${checkSegment(leaseId, 'leaseId')}/heartbeat`, { partialArtifacts, ...(progress !== undefined ? { progress } : {}), ...(extendMs !== undefined ? { extendMs } : {}) }, { signal }),
    complete: (leaseId, outcome = {}, { signal } = {}) => req('POST', `/leases/${checkSegment(leaseId, 'leaseId')}/complete`, { outcome }, { signal }),
    fail: (leaseId, error, { retryable = false } = {}) => req('POST', `/leases/${checkSegment(leaseId, 'leaseId')}/fail`, { error: describeError(error), retryable: Boolean(retryable) }),
    getJob: (jobId) => req('GET', `/jobs/${checkSegment(jobId, 'jobId')}`),
  });
}

/** 协调器入队、轮询回收过期租约、按原切片序物化 CAS 产物并核验摘要。 */
export async function schedulePullLeaseShards({
  server, shards, basePayload, runId = randomBytes(6).toString('hex'), pool = 'offscreen', lane = 'render',
  capsRequired = ['webgpu'], localityGroup = 'local', leaseMs = DEFAULT_LEASE_MS, retries = 1,
  pollMs = DEFAULT_POLL_MS, farmTimeoutMs = null, workDir, signal = null, hasLiveWorkers = null, onShardDone = null,
}) {
  server.setTotalShards(shards.length);
  const jobIds = [];
  for (let i = 0; i < shards.length; i++) {
    const [from, to] = shards[i], shardId = `shard-${pad(from)}-${pad(to)}`;
    const enq = await server.queue.enqueue({ idempotencyKey: `${runId}:${shardId}`, pool, lane, capsRequired, localityGroup, maxWallMs: Math.max(leaseMs * 4, 600_000), maxAttempts: retries + 1, payload: { ...basePayload, shardIndex: i, shardId, from, to } });
    jobIds.push({ index: i, jobId: enq.jobId, from, to, shardId });
  }
  const deadline = farmTimeoutMs ? Date.now() + farmTimeoutMs : Infinity, results = new Array(shards.length);
  for (;;) {
    if (signal?.aborted) throw new CliError('signal.sigint', '协调器已中止。', null);
    await server.queue.reapExpiredLeases();
    let pending = 0, leased = 0;
    const unfinished = [];
    for (const item of jobIds) {
      if (results[item.index]) continue;
      const snap = await server.queue.getJob(item.jobId);
      if (snap.state === 'succeeded') {
        const out = snap.outcome, target = path.join(workDir, `${item.shardId}.mp4`);
        await server.cas.materializeLocal(out.artifactUri, target);
        const actualSha = await sha256File(target);
        if (actualSha !== out.sha256) throw new CliError('contract.delivery-mismatch', `切片 ${item.from}:${item.to} 物化摘要不符`, null);
        results[item.index] = { ok: true, from: item.from, to: item.to, file: target, frames: out.frames, seconds: out.seconds, renderFps: out.renderFps, encode: out.encode, adapter: out.adapter ?? null, workerId: out.workerId ?? null, sha256: actualSha, frameHashes: out.frameHashes ?? null, attempts: snap.attempt };
        onShardDone?.(results[item.index], item.index);
      } else if (snap.state === 'failed') {
        results[item.index] = { ok: false, from: item.from, to: item.to, file: path.join(workDir, `${item.shardId}.mp4`), attempts: snap.attempt, error: { code: snap.lastError?.code || 'failure.shard', message: snap.lastError?.message || `切片 ${item.from}:${item.to} 渲染失败` } };
        onShardDone?.(results[item.index], item.index);
      } else { pending++; if (snap.state === 'leased') leased++; unfinished.push({ item, snap }); }
    }
    if (pending === 0) break;
    if (hasLiveWorkers && !hasLiveWorkers() && leased === 0) {
      const envOnly = unfinished.length > 0 && unfinished.every(({ snap }) => String(snap.lastError?.code || '').startsWith('env.'));
      const firstErr = unfinished.find(({ snap }) => snap.lastError)?.snap.lastError;
      const summary = unfinished.map(({ item }) => `${item.from}:${item.to}`).join('、');
      throw new CliError(
        envOnly ? 'env.shards' : 'failure.shards',
        `所有活跃工作节点已退出或被隔离，仍有 ${unfinished.length}/${shards.length} 个切片未完成（${summary}）：${firstErr?.message || '无可用节点'}`,
        null,
      );
    }
    if (Date.now() > deadline) throw new CliError('timeout.budget', `pull-lease 切片调度超时（剩余 ${pending}/${shards.length} 片）`, '确认工作节点在线或调大 --farm-timeout-ms');
    await sleep(pollMs, signal);
  }
  // 独立工作节点靠轮询 /status 的 done 收工，而调用方拿到结果就关服务：留两个轮询周期让它们看到 done，
  // 不然空等着的节点下一次领活连不上，会按内部错误非 0 退出。受管的本机节点由调用方结束，不用等。
  if (!hasLiveWorkers) await sleep(2 * pollMs, signal);
  return results;
}

function uploadFileHttp({ url, authToken, leaseId, sha256, filePath, timeoutMs = 60_000, signal }) {
  const validLeaseId = checkSegment(leaseId, 'leaseId');
  return new Promise((resolve, reject) => {
    const parsed = new URL(url), mod = parsed.protocol === 'https:' ? https : http;
    const headers = { 'content-type': 'video/mp4', 'content-length': String(fs.statSync(filePath).size), 'x-lease-id': validLeaseId, 'x-shard-sha256': sha256, ...(authToken ? { authorization: `Bearer ${authToken}` } : {}) };
    const read = fs.createReadStream(filePath);
    let settled = false;
    const finish = (err, val) => { if (settled) return; settled = true; read.destroy(); if (err) { req.destroy(); reject(err); } else resolve(val); };
    const req = mod.request(parsed, { method: 'PUT', headers, timeout: timeoutMs, signal }, (res) => {
      let body = '';
      res.setEncoding('utf8'); res.on('data', (c) => { body += c; }); res.once('error', finish);
      res.once('end', () => {
        let json = null;
        try { json = JSON.parse(body); } catch { /* ignore */ }
        if (res.statusCode >= 200 && res.statusCode < 300 && json?.ok) return finish(null, json.data);
        finish(new PullLeaseError(typeof json?.error?.code === 'string' ? json.error.code : 'failure.source-worker', json?.error?.message || `上传切片失败（HTTP ${res.statusCode}）`, { status: res.statusCode ?? 500 }));
      });
    });
    req.once('timeout', () => finish(new Error(`上传超时（>${timeoutMs}ms）`)));
    read.once('error', finish); req.once('error', finish); read.pipe(req);
  });
}

async function fetchStatus({ baseUrl, authToken, timeoutMs = 10_000, signal = null }) {
  const timeoutSig = AbortSignal.timeout(timeoutMs);
  const reqSignal = signal ? AbortSignal.any([timeoutSig, signal]) : timeoutSig;
  const res = await fetch(`${baseUrl}/farm/v0.1/status`, { headers: { accept: 'application/json', ...(authToken ? { authorization: `Bearer ${authToken}` } : {}) }, redirect: 'error', signal: reqSignal });
  if (!res.ok) { await res.body?.cancel?.().catch(() => {}); return null; }
  const json = await res.json();
  return json?.ok ? json.data : null;
}

const parseEnvelope = (text) => {
  const s = String(text || '').trim();
  for (const cand of [s, s.slice(s.indexOf('{')), s.split('\n').reverse().find((l) => l.trim().startsWith('{')) ?? '']) {
    try { const j = JSON.parse(cand); if (j && 'exitCode' in j && 'ok' in j) return j; } catch { /* next */ }
  }
  return null;
};

/** 默认离屏渲染子进程执行器：跨节点无状态调用本机 engine/offscreen/cli.mjs（Fail-Closed 拒绝 daemon 模式）。 */
export function createOffscreenSubprocessExecutor({ root = ROOT, daemonOverride = null, socketOverride = null } = {}) {
  if ((daemonOverride && daemonOverride !== 'off') || socketOverride) throw new CliError('usage.bad-value', 'pull-lease 暂不支持 --daemon / --socket（租约失效时无法取消守护进程内渲染）', '去掉 --daemon / --socket');
  const realRoot = fs.realpathSync(root);
  return async function executeOffscreenShard(payload, { outFile, signal }) {
    if ((payload.daemon && payload.daemon !== 'off') || payload.socket) throw new PullLeaseError('usage.bad-argument', 'pull-lease 暂不支持 daemon 执行模式。', { status: 400 });
    if (signal?.aborted) throw new PullLeaseError('busy.lease-expired', '租约已失效，已中止渲染子进程。', { status: 409 });
    const safeWork = resolveSafeWorkPath(realRoot, payload.work);
    const entry = payload.stitchable ? [FARM_CLI, STITCHABLE_SHARD] : [OFFSCREEN_CLI];
    const argv = [
      ...entry, 'render', path.relative(realRoot, safeWork).split(path.sep).join('/'),
      '--out', outFile, '--frames', `${payload.from}:${payload.to}`, '--size', payload.size, '--fps', String(payload.fps),
      '--inflight', String(payload.inflight), '--mode', payload.mode, '--encoder', payload.encoder, '--daemon', 'off',
      ...(payload.pixFmt ? ['--pix-fmt', payload.pixFmt] : []), '--crf', String(payload.crf), '--cq', String(payload.cq),
      '--qp', String(payload.qp), '--preset', payload.preset, ...(payload.query ? ['--query', payload.query] : []),
      '--gop', String(payload.gop), '--timescale', String(payload.timescale), '--frame-hashes', 'on', '--json',
    ];
    const r = await new Promise((resolve) => {
      let stdout = '', stderr = '', killTimer = null;
      const child = spawn(process.execPath, argv, { cwd: realRoot, windowsHide: true });
      const onAbort = () => {
        try { child.kill('SIGTERM'); } catch { /* exited */ }
        killTimer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* exited */ } }, 300);
        killTimer.unref?.();
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      child.stdout.on('data', (d) => { stdout += d; }); child.stderr.on('data', (d) => { stderr = (stderr + d).slice(-8192); });
      const done = (res) => { if (killTimer) clearTimeout(killTimer); signal?.removeEventListener('abort', onAbort); resolve(res); };
      child.once('error', (err) => done({ code: null, stdout, stderr: `${stderr}${err.message}` }));
      child.once('close', (code) => done({ code: code ?? 1, stdout, stderr }));
    });
    if (signal?.aborted) throw new PullLeaseError('busy.lease-expired', '租约已失效，已中止渲染子进程。', { status: 409 });
    if (r.code !== 0 || !fs.existsSync(outFile)) throw new PullLeaseError(r.code === 3 ? 'env.missing-tool' : 'failure.source-worker', `切片 ${payload.from}:${payload.to} 渲染失败（退出码 ${r.code}）：${String(r.stderr || '').trim().split('\n').slice(-3).join(' / ')}`);
    const env = parseEnvelope(r.stdout);
    if (!env?.ok) throw new PullLeaseError('failure.source-worker', `切片 ${payload.from}:${payload.to} 缺少成功信封。`);
    const d = env.data;
    if (d.frames !== payload.to - payload.from) throw new PullLeaseError('contract.delivery-mismatch', `切片 ${payload.from}:${payload.to} 帧数 ${d.frames} ≠ ${payload.to - payload.from}。`, { status: 422 });
    return { frames: d.frames, seconds: d.seconds, renderFps: d.renderFps, encode: { encoder: d.encoder, mode: d.mode, pixFmt: d.pixFmt, cq: d.cq ?? null, qp: d.qp ?? null }, adapter: d.adapter ?? null, frameHashes: d.frameHashes ?? null };
  };
}

/** pull-lease 工作节点主循环：抢单 → 定时心跳续租 → 流式上传 CAS → complete/fail，异常达阈值 Fail-Closed 退出。 */
export async function runPullLeaseWorker({
  baseUrl, authToken = null,
  workerId = `w-${os.hostname().replace(/[^A-Za-z0-9_-]/g, '').slice(0, 16) || 'node'}-${process.pid}-${randomBytes(3).toString('hex')}`,
  pools = ['offscreen'], lanes = ['render'], caps = ['webgpu'], localityGroup = 'local',
  leaseMs = DEFAULT_LEASE_MS, heartbeatMs = Math.max(500, Math.floor(leaseMs / 3)),
  pollMs = DEFAULT_POLL_MS, idleExitMs = 15_000, maxConsecutiveFailures = DEFAULT_MAX_WORKER_FAILURES,
  uploadTimeoutMs = 120_000, requestTimeoutMs = 15_000, workDir = null,
  executor = createOffscreenSubprocessExecutor(), uploadArtifact = null, signal = null, onEvent = null,
}) {
  assertWorkerId(workerId);
  const client = createFarmPullLeaseClient({ baseUrl, authToken, workerId, timeoutMs: requestTimeoutMs });
  const tempBase = workDir ? path.resolve(workDir) : os.tmpdir();
  fs.mkdirSync(tempBase, { recursive: true });
  const scratchDir = fs.mkdtempSync(path.join(tempBase, '.offscreen-worker-'));
  let completed = 0, failed = 0, consecutive = 0, quarantined = false, failureLimitReached = false, idleSince = null, lastError = null;
  try {
    for (;;) {
      if (signal?.aborted) break;
      let lease;
      const claimStart = performance.now();
      try { lease = await client.claim({ pools, lanes, caps, localityGroup, leaseMs, signal }); }
      catch (err) {
        if (signal?.aborted) break;
        if (err instanceof PullLeaseError && (err.code === 'auth.policy-denied' || err.code === 'auth.unauthorized')) {
          if (!/隔离/.test(err.message)) throw err;
          quarantined = true; lastError = { code: err.code, message: err.message }; onEvent?.({ type: 'quarantined', workerId, message: err.message }); break;
        }
        const st = await fetchStatus({ baseUrl: client.baseUrl, authToken, timeoutMs: requestTimeoutMs, signal }).catch(() => null);
        if (signal?.aborted || st?.done) break;
        throw err;
      }
      if (!lease) {
        if (signal?.aborted) break;
        const st = await fetchStatus({ baseUrl: client.baseUrl, authToken, timeoutMs: requestTimeoutMs, signal }).catch(() => null);
        if (signal?.aborted || st?.done) break;
        if (idleSince === null) idleSince = Date.now();
        if (idleExitMs > 0 && Date.now() - idleSince >= idleExitMs) break;
        await sleep(pollMs, signal); continue;
      }
      idleSince = null;
      checkSegment(lease.leaseId, 'leaseId');
      const payload = lease.envelope?.payload ?? {}, shardId = assertShardId(payload.shardId || `shard-${pad(payload.from)}-${pad(payload.to)}`);
      const outFile = path.join(scratchDir, `${shardId}-${lease.attempt}.mp4`);
      const hbAbort = new AbortController();
      const leaseAbort = new AbortController(), onOuterAbort = () => { hbAbort.abort(); leaseAbort.abort(); };
      signal?.addEventListener('abort', onOuterAbort, { once: true });
      if (signal?.aborted) { hbAbort.abort(); leaseAbort.abort(); }
      if (leaseAbort.signal.aborted) {
        signal?.removeEventListener('abort', onOuterAbort);
        break;
      }
      const claimRtt = Math.max(0, performance.now() - claimStart);
      const maxWallMs = lease.envelope?.maxWallMs;
      const wallBudgetMs = positive(maxWallMs) ? maxWallMs : null;
      let leaseLost = false, budgetExceeded = false, leaseFinished = false, hbInFlight = false, completing = false, confirmedDeadline = performance.now() + leaseMs, deadlineTimer = null, budgetTimer = null;
      const armDeadline = (ms) => {
        if (deadlineTimer) { clearTimeout(deadlineTimer); deadlineTimer = null; }
        if (leaseFinished || leaseLost || budgetExceeded || leaseAbort.signal.aborted) return;
        confirmedDeadline = performance.now() + ms;
        // 活动租约的本地截止守卫保持引用（不 unref），确保协调器断联后事件循环不早退；finally 中严格 clearTimeout 零泄漏
        deadlineTimer = setTimeout(() => { if (!leaseFinished && !leaseAbort.signal.aborted) { leaseLost = true; hbAbort.abort(); leaseAbort.abort(); } }, Math.max(1, ms));
      };
      armDeadline(Math.max(1, leaseMs - claimRtt));
      const startedAt = Date.now();
      const renewForBudgetTeardown = () => {
        if (hbInFlight || leaseFinished || leaseLost || completing || hbAbort.signal.aborted) return;
        hbInFlight = true;
        // 执行器收到 abort 后可能还需要一段退出宽限（如子进程 SIGTERM→SIGKILL）；发一次有界续租并兜住同步异常，保护收尾期间不阻断 leaseAbort.abort
        try {
          Promise.resolve(client.heartbeat(lease.leaseId, { progress: { shardId, elapsedMs: Date.now() - startedAt, state: 'aborting' }, extendMs: leaseMs, signal: hbAbort.signal }))
            .catch(() => {})
            .finally(() => { hbInFlight = false; });
        } catch {
          hbInFlight = false;
        }
      };
      if (wallBudgetMs !== null) {
        // 不可被心跳续期重置的墙钟预算守卫：触顶时以 timeout.budget 中止执行，finally 中严格 clearTimeout 零泄漏
        budgetTimer = setTimeout(() => {
          if (!leaseFinished && !leaseAbort.signal.aborted) {
            budgetExceeded = true;
            renewForBudgetTeardown();
            leaseAbort.abort(new PullLeaseError('timeout.budget', `切片 ${shardId} 超过墙钟预算 ${wallBudgetMs}ms，已中止。`, { status: 504 }));
          }
        }, Math.min(wallBudgetMs, 0x7fffffff));
      }
      let hbTimer = null;
      const scheduleHb = (delay) => {
        if (leaseFinished || leaseLost || budgetExceeded || leaseAbort.signal.aborted) return;
        if (hbTimer) { clearTimeout(hbTimer); hbTimer = null; }
        hbTimer = setTimeout(runHeartbeat, Math.max(0, delay));
        hbTimer.unref?.();
      };
      async function runHeartbeat() {
        hbTimer = null;
        if (hbInFlight || leaseFinished || leaseLost || budgetExceeded || leaseAbort.signal.aborted) return;
        if (performance.now() >= confirmedDeadline) { leaseLost = true; hbAbort.abort(); leaseAbort.abort(); return; }
        hbInFlight = true;
        const hbStart = performance.now();
        let succeeded = false;
        try {
          // 心跳使用独立 hbAbort：预算触顶中止执行器时不得误杀已在途的续租请求，避免收尾期间租约过期导致 /fail 报 409 丢失 timeout.budget
          await client.heartbeat(lease.leaseId, { progress: { shardId, elapsedMs: Date.now() - startedAt, state: 'rendering' }, extendMs: leaseMs, signal: hbAbort.signal });
          succeeded = true;
          if (leaseFinished || leaseLost || budgetExceeded || leaseAbort.signal.aborted) return;
          armDeadline(Math.max(1, leaseMs - (performance.now() - hbStart)));
          onEvent?.({ type: 'heartbeat', workerId, shardId, leaseId: lease.leaseId });
        } catch (err) {
          if (leaseFinished || budgetExceeded || leaseAbort.signal.aborted) return;
          if (err instanceof PullLeaseError && (err.code === 'busy.lease-expired' || err.code === 'auth.policy-denied')) {
            leaseLost = true; if (err.code === 'auth.policy-denied') quarantined = true; hbAbort.abort(); leaseAbort.abort();
          } else if (performance.now() >= confirmedDeadline) {
            leaseLost = true; hbAbort.abort(); leaseAbort.abort();
          }
        } finally {
          hbInFlight = false;
          if (!leaseFinished && !leaseLost && !budgetExceeded && !leaseAbort.signal.aborted) {
            // 自重排 setTimeout 链：慢心跳跨越周期后立即续租不丢 tick；瞬态失败时保留退避间隔避免忙等热循环
            const elapsed = performance.now() - hbStart;
            scheduleHb(succeeded ? Math.max(0, heartbeatMs - elapsed) : Math.max(10, heartbeatMs - elapsed));
          }
        }
      }
      scheduleHb(Math.max(0, heartbeatMs - claimRtt));
      onEvent?.({ type: 'claimed', workerId, shardId, attempt: lease.attempt, leaseId: lease.leaseId });
      try {
        if (leaseAbort.signal.aborted) throw new PullLeaseError(budgetExceeded ? 'timeout.budget' : 'busy.lease-expired', budgetExceeded ? `切片 ${shardId} 超过墙钟预算 ${wallBudgetMs}ms，已中止。` : '渲染期间租约已失效。', { status: budgetExceeded ? 504 : 409 });
        const result = await executor(payload, { outFile, lease, signal: leaseAbort.signal });
        if (budgetExceeded) throw new PullLeaseError('timeout.budget', `切片 ${shardId} 超过墙钟预算 ${wallBudgetMs}ms，已中止。`, { status: 504 });
        if (leaseLost || leaseAbort.signal.aborted) throw new PullLeaseError('busy.lease-expired', '渲染期间租约已失效。', { status: 409 });
        const sha256 = await sha256File(outFile);
        const uploaded = uploadArtifact
          ? await uploadArtifact({ shardId, leaseId: lease.leaseId, sha256, filePath: outFile, signal: leaseAbort.signal })
          : await uploadFileHttp({ url: `${client.baseUrl}/farm/v0.1/artifacts/${encodeURIComponent(shardId)}`, authToken, leaseId: lease.leaseId, sha256, filePath: outFile, timeoutMs: uploadTimeoutMs, signal: leaseAbort.signal });
        if (budgetExceeded) throw new PullLeaseError('timeout.budget', `切片 ${shardId} 超过墙钟预算 ${wallBudgetMs}ms，已中止。`, { status: 504 });
        if (leaseLost || leaseAbort.signal.aborted) throw new PullLeaseError('busy.lease-expired', '渲染期间租约已失效。', { status: 409 });
        completing = true;
        await client.complete(lease.leaseId, { shardIndex: payload.shardIndex, shardId, from: payload.from, to: payload.to, frames: result.frames, seconds: result.seconds, renderFps: result.renderFps, encode: result.encode, adapter: result.adapter ?? null, frameHashes: result.frameHashes ?? null, sha256, artifactUri: uploaded.uri, workerId }, { signal: leaseAbort.signal });
        if (budgetExceeded) throw new PullLeaseError('timeout.budget', `切片 ${shardId} 超过墙钟预算 ${wallBudgetMs}ms，已中止。`, { status: 504 });
        if (leaseLost || leaseAbort.signal.aborted) throw new PullLeaseError('busy.lease-expired', '渲染期间租约已失效。', { status: 409 });
        completed++; consecutive = 0;
        onEvent?.({ type: 'completed', workerId, shardId, frames: result.frames, seconds: result.seconds });
      } catch (rawErr) {
        if (!budgetExceeded && signal?.aborted) break;
        const err = budgetExceeded
          ? new PullLeaseError('timeout.budget', `切片 ${shardId} 超过墙钟预算 ${wallBudgetMs}ms，已中止。`, { status: 504, cause: rawErr })
          : rawErr;
        failed++; consecutive++;
        lastError = { code: err?.code ?? 'failure.source-worker', message: String(err?.message ?? err) };
        const isLost = !budgetExceeded && (leaseLost || (err instanceof PullLeaseError && err.code === 'busy.lease-expired'));
        if (!isLost) { try { await client.fail(lease.leaseId, describeError(err), { retryable: true }); } catch (failErr) { if (failErr instanceof PullLeaseError && failErr.code === 'auth.policy-denied') quarantined = true; } }
        onEvent?.({ type: 'failed', workerId, shardId, code: lastError.code, message: lastError.message });
        if (consecutive >= maxConsecutiveFailures) failureLimitReached = true;
        if (String(err?.code || '').startsWith('env.') || quarantined || failureLimitReached) break;
      } finally {
        leaseFinished = true;
        hbAbort.abort();
        if (hbTimer) { clearTimeout(hbTimer); hbTimer = null; }
        if (deadlineTimer) { clearTimeout(deadlineTimer); deadlineTimer = null; }
        if (budgetTimer) { clearTimeout(budgetTimer); budgetTimer = null; }
        signal?.removeEventListener('abort', onOuterAbort);
        try { fs.rmSync(outFile, { force: true }); } catch { /* ignore */ }
      }
    }
  } finally {
    try { fs.rmSync(scratchDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
  return { workerId, completed, failed, quarantined, failureLimitReached, lastError };
}
