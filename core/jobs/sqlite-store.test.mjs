// AI 生成内容标识：无。
// core/jobs/sqlite-store.mjs 的单元测试：Job + Shard 双层模型、单调 epoch 围栏、乐观锁 rev、重启持久化与既有存储薄适配。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { JobStoreError, SqliteJobStore, createLegacyJobStoreAdapter, createSqliteJobStore } from './index.mjs';

// node:test 的 t.after 按注册顺序（FIFO）执行：tmp() 里最先注册的删除钩子会先于之后注册的 store.close() 运行，
// Windows 上未释放的 SQLite 文件句柄会让 fs.rm 报 EBUSY。所以句柄关闭统一收进同一个钩子，并在删除目录之前 await。
const closers = new WeakMap();

function closeBeforeRm(t, close) {
  const list = closers.get(t);
  if (list) list.push(close);
  else t.after(close);
}

async function tmp(t) {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'bm-jobs-')));
  const list = [];
  closers.set(t, list);
  t.after(async () => {
    for (const close of list.splice(0).reverse()) await close(); // 严禁吞错：关闭失败要让测试失败
    await fs.rm(dir, { recursive: true, force: true });
  });
  return dir;
}

const newJob = (extra = {}) => ({ id: 'job_1', backend: 'webgpu', deviceClass: 'gpu', shots: [{ id: 's01', in: 0, out: 10 }], ...extra });
const CAPS = { deviceClass: 'gpu', backends: ['webgpu'] };

test('enqueue 按镜头自动切分并校验参数', async (t) => {
  const store = await createSqliteJobStore(path.join(await tmp(t), 'jobs.sqlite'));
  closeBeforeRm(t, () => store.close());
  const { jobId, shardIds } = await store.enqueue(newJob({ shardFrames: 4, payload: { planId: 'p1' } }));
  assert.equal(jobId, 'job_1');
  assert.deepEqual([...shardIds], ['job_1#0', 'job_1#1', 'job_1#2']);
  const shards = await store.listShards(jobId);
  assert.deepEqual(shards.map((s) => [s.shotId, s.startFrame, s.endFrame]), [['s01', 0, 4], ['s01', 4, 8], ['s01', 8, 10]]);
  assert.equal(shards[0].state, 'queued');
  assert.equal(shards[0].epoch, 0);
  assert.deepEqual((await store.getJob(jobId)).payload, { planId: 'p1' });
  assert.equal(await store.getJob('nope'), null);

  const bad = (extra) => store.enqueue({ id: 'job_bad', backend: 'webgpu', deviceClass: 'gpu', shots: [{ id: 's01', in: 0, out: 4 }], ...extra });
  await assert.rejects(() => bad({ deviceClass: 'tpu' }), (err) => err.code === 'INVALID_ARGUMENT' && err.httpStatus === 400 && err.legacyCode === 'usage.bad-argument');
  await assert.rejects(() => bad({ backend: '' }), (err) => err.code === 'INVALID_ARGUMENT');
  await assert.rejects(() => bad({ shots: [{ id: 's01', in: 5, out: 5 }] }), (err) => err.code === 'INVALID_ARGUMENT');
  await assert.rejects(() => bad({ shots: [] }), (err) => err.code === 'INVALID_ARGUMENT');
});

test('claim / heartbeat / finish 正常路径与终态幂等、防复写', async (t) => {
  const store = await createSqliteJobStore(path.join(await tmp(t), 'jobs.sqlite'));
  closeBeforeRm(t, () => store.close());
  await store.enqueue(newJob());
  const claimed = await store.claim('w1', CAPS, 5_000);
  assert.deepEqual({ ...claimed }, {
    shardId: 'job_1#0', jobId: 'job_1', shotId: 's01', startFrame: 0, endFrame: 10, deviceClass: 'gpu', backend: 'webgpu', epoch: 1, leaseExpiresAt: claimed.leaseExpiresAt,
  });
  assert.ok(Object.isFrozen(claimed));
  assert.equal(await store.claim('w2', { deviceClass: 'cpu', backends: ['webgpu'] }, 5_000), null, 'deviceClass 不匹配领不到');
  assert.equal(await store.claim('w2', { deviceClass: 'gpu', backends: ['blender'] }, 5_000), null, 'backend 不匹配领不到');

  await store.heartbeat(claimed.shardId, claimed.epoch, 9_000, { done: 3 });
  assert.deepEqual((await store.listShards('job_1'))[0].progress, { done: 3 });

  await store.finish(claimed.shardId, claimed.epoch, { status: 'succeeded', frames: [0, 1] });
  await store.finish(claimed.shardId, claimed.epoch, { status: 'succeeded', frames: [0, 1] }); // 幂等
  await assert.rejects(() => store.finish(claimed.shardId, claimed.epoch, { status: 'failed' }),
    (err) => err.code === 'CONFLICT_LEASE_STALE' && err.httpStatus === 409 && err.legacyCode === 'busy.lease-fenced' && err.exitCode === 5);
  const job = await store.getJob('job_1');
  assert.equal(job.status, 'succeeded');
  assert.equal(job.rev, 1);
  assert.equal((await store.listShards('job_1'))[0].result.status, 'succeeded');
});

test('租约过期被接管后，迟到的旧 epoch 100% 被围栏拒绝（INV-05）', async (t) => {
  const dir = await tmp(t);
  const file = path.join(dir, 'jobs.sqlite');
  let clock = 1_000;
  const now = () => clock;
  const old = await createSqliteJobStore(file, { now });
  closeBeforeRm(t, () => old.close());
  await old.enqueue(newJob());
  const first = await old.claim('w-old', CAPS, 1_000);
  assert.equal(first.epoch, 1);

  clock = 2_500; // 租约已过期
  const fresh = await createSqliteJobStore(file, { now });
  closeBeforeRm(t, () => fresh.close());
  const second = await fresh.claim('w-new', CAPS, 1_000);
  assert.equal(second.epoch, 2, '过期租约被接管时 epoch 单调 +1');
  assert.equal(second.shardId, first.shardId);

  const stale = (err) => err instanceof JobStoreError && err.code === 'CONFLICT_LEASE_STALE' && err.httpStatus === 409
    && err.legacyCode === 'busy.lease-fenced' && err.exitCode === 5;
  await assert.rejects(() => old.heartbeat(first.shardId, first.epoch, 1_000), stale);
  await assert.rejects(() => old.finish(first.shardId, first.epoch, { status: 'failed' }), stale);

  await fresh.finish(second.shardId, second.epoch, { status: 'succeeded', frames: [0] });
  const shard = (await fresh.listShards('job_1'))[0];
  assert.equal(shard.state, 'succeeded', '新持有者的结果未被污染');
  assert.equal(shard.epoch, 2);
  assert.deepEqual(shard.result.frames, [0]);
});

test('租约超时但未被接管：heartbeat 抛 TIMEOUT_LEASE_EXPIRED（504 / 124）', async (t) => {
  let clock = 1_000;
  const store = await createSqliteJobStore(path.join(await tmp(t), 'jobs.sqlite'), { now: () => clock });
  closeBeforeRm(t, () => store.close());
  await store.enqueue(newJob());
  const claimed = await store.claim('w1', CAPS, 1_000);
  clock = 5_000;
  await assert.rejects(() => store.heartbeat(claimed.shardId, claimed.epoch, 1_000),
    (err) => err.code === 'TIMEOUT_LEASE_EXPIRED' && err.httpStatus === 504 && err.legacyCode === 'busy.lease-expired' && err.exitCode === 124);
  await assert.rejects(() => store.finish(claimed.shardId, claimed.epoch, { status: 'succeeded' }),
    (err) => err.code === 'TIMEOUT_LEASE_EXPIRED', '租约已失效：finish 同样不得写结果');
  assert.equal((await store.listShards('job_1'))[0].state, 'running');
});

test('20 并发 worker 抢领 20 个分片：零重复、epoch 严格单调', async (t) => {
  const dir = await tmp(t);
  const file = path.join(dir, 'jobs.sqlite');
  const owner = await createSqliteJobStore(file);
  closeBeforeRm(t, () => owner.close());
  await owner.enqueue(newJob({ shots: [{ id: 's01', in: 0, out: 20 }], shardFrames: 1 }));

  const claimed = (await Promise.all(Array.from({ length: 20 }, (_, index) => owner.claim(`w${index}`, CAPS, 60_000)))).filter(Boolean);
  assert.equal(claimed.length, 20);
  assert.equal(new Set(claimed.map((c) => c.shardId)).size, 20, '同一分片绝不被两个 worker 领走');
  assert.deepEqual([...new Set(claimed.map((c) => c.epoch))], [1]);

  await Promise.all(claimed.map((c) => owner.finish(c.shardId, c.epoch, { status: 'succeeded', frames: [c.startFrame] })));
  const shards = await owner.listShards('job_1');
  assert.equal(shards.filter((s) => s.state === 'succeeded').length, 20, '账本零丢失');
  assert.equal((await owner.getJob('job_1')).status, 'succeeded');
});

test('20 并发乐观锁更新 rev：恰好一次成功，其余 CONFLICT_REV，rev 严格单调', async (t) => {
  const dir = await tmp(t);
  const file = path.join(dir, 'jobs.sqlite');
  const owner = await createSqliteJobStore(file);
  closeBeforeRm(t, () => owner.close());
  await owner.enqueue(newJob());
  const startRev = (await owner.getJob('job_1')).rev;

  const results = await Promise.allSettled(Array.from({ length: 20 }, (_, index) => owner.updateJobStatus('job_1', `running-${index}`, startRev)));
  const ok = results.filter((r) => r.status === 'fulfilled');
  const conflict = results.filter((r) => r.status === 'rejected');
  assert.equal(ok.length, 1);
  assert.equal(conflict.length, 19);
  for (const r of conflict) {
    assert.equal(r.reason.code, 'CONFLICT_REV');
    assert.equal(r.reason.httpStatus, 409);
    assert.equal(r.reason.legacyCode, 'contract.asset-conflict');
  }
  assert.equal((await owner.getJob('job_1')).rev, startRev + 1);

  const revs = [];
  for (let i = 0; i < 5; i += 1) revs.push((await owner.updateJobStatus('job_1', `step-${i}`, (await owner.getJob('job_1')).rev)).rev);
  assert.deepEqual(revs, revs.map((_, i) => startRev + 2 + i), 'rev 严格单调递增');
});

test('close 后重开完整恢复状态，且不留 -wal / -shm 残余', async (t) => {
  const dir = await tmp(t);
  const file = path.join(dir, 'jobs.sqlite');
  const first = await createSqliteJobStore(file);
  await first.enqueue(newJob({ shots: [{ id: 's01', in: 0, out: 6 }], shardFrames: 2 }));
  const claimed = await first.claim('w1', CAPS, 60_000);
  await first.heartbeat(claimed.shardId, claimed.epoch, 60_000, { done: 1 });
  await first.close();
  assert.deepEqual((await fs.readdir(dir)).filter((name) => name.endsWith('-wal') || name.endsWith('-shm')), [], '关闭时已把 WAL 合并回主文件');

  const second = await createSqliteJobStore(file);
  closeBeforeRm(t, () => second.close());
  const shards = await second.listShards('job_1');
  assert.equal(shards.length, 3);
  assert.equal(shards[0].state, 'running');
  assert.equal(shards[0].epoch, 1);
  assert.equal(shards[0].workerId, 'w1');
  assert.deepEqual(shards[0].progress, { done: 1 });
  assert.equal((await second.getJob('job_1')).status, 'queued');
  assert.equal(second instanceof SqliteJobStore, true);
  const again = await second.claim('w2', CAPS, 60_000);
  assert.equal(again.shardId, 'job_1#1');
});

test('createLegacyJobStoreAdapter 桥接既有作业粒度存储并保留 epoch 围栏', async (t) => {
  const jobs = new Map();
  const legacy = {
    enqueueJob: (job) => { const record = { ...job, rev: 0 }; jobs.set(job.id, record); return record; },
    getJob: (id) => jobs.get(id) ?? null,
    updateJob: (id, patch) => { const record = { ...jobs.get(id), ...patch, rev: jobs.get(id).rev + 1 }; jobs.set(id, record); return record; },
    close: () => { jobs.clear(); },
  };
  let clock = 1_000;
  const store = createLegacyJobStoreAdapter(legacy, { now: () => clock });
  const { jobId, shardIds } = await store.enqueue(newJob({ shardFrames: 5 }));
  assert.deepEqual([...shardIds], ['job_1#0', 'job_1#1']);
  assert.equal((await store.getJob(jobId)).status, 'queued');

  const first = await store.claim('w-old', CAPS, 1_000);
  clock = 3_000;
  const second = await store.claim('w-new', CAPS, 1_000);
  assert.equal(second.epoch, 2);
  await assert.rejects(() => store.heartbeat(first.shardId, first.epoch, 1_000), (err) => err.code === 'CONFLICT_LEASE_STALE');
  await assert.rejects(() => store.finish(first.shardId, first.epoch, { status: 'failed' }), (err) => err.code === 'CONFLICT_LEASE_STALE');
  await store.finish(second.shardId, second.epoch, { status: 'succeeded' });
  assert.equal((await store.getJob(jobId)).status, 'running');
  const rest = await store.claim('w-new', CAPS, 1_000);
  await store.finish(rest.shardId, rest.epoch, { status: 'succeeded' });
  assert.equal((await store.getJob(jobId)).status, 'succeeded');
  assert.equal((await store.listShards(jobId)).every((s) => s.state === 'succeeded'), true);
  await store.close();
  assert.equal(jobs.size, 0, 'close 透传给既有存储');
  assert.throws(() => createLegacyJobStoreAdapter({}), (err) => err.code === 'INVALID_ARGUMENT');
});
