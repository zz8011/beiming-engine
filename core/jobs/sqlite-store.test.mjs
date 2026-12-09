// AI 生成内容标识：无。
// core/jobs/sqlite-store.mjs 的单元测试：Job + Shard 双层模型、单调 epoch 围栏、乐观锁 rev、重启持久化与既有存储薄适配。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import path from 'node:path';
import { openSqliteWal } from '../foundation/sqlite-runtime.mjs';
import { JobStoreError, SqliteJobStore, createLegacyJobStoreAdapter, createSqliteJobStore } from './index.mjs';

export const BEIMING_TEST_SERIAL = '断言 20 独立连接同进程并发 claim 墙钟耗时上界（零事件循环卡死）';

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

function connectionsFor(t, file) {
  return Promise.all(Array.from({ length: 20 }, async () => {
    const store = await createSqliteJobStore(file, { busyTimeoutMs: 100 });
    closeBeforeRm(t, () => store.close());
    return store;
  }));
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
  assert.equal(job.rev, 2);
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

  const connections = await connectionsFor(t, file);
  const start = performance.now();
  const claimed = await Promise.all(connections.map((store, i) => store.claim(`w${i}`, CAPS, 60_000)));
  const elapsed = performance.now() - start;
  t.diagnostic(`20 个独立连接并发领取用时 ${elapsed.toFixed(1)} ms`);
  assert.ok(elapsed < 1500, `同进程竞争耗时 ${elapsed} ms`);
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

  const connections = await connectionsFor(t, file);
  const results = await Promise.allSettled(connections.map((store) => store.updateJobStatus('job_1', 'running', startRev)));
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
  for (let i = 0; i < 5; i += 1) revs.push((await owner.updateJobStatus('job_1', 'running', (await owner.getJob('job_1')).rev)).rev);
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
  assert.equal((await second.getJob('job_1')).status, 'running');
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
  assert.equal((await store.getJob(jobId)).status, 'queued');
  const rest = await store.claim('w-new', CAPS, 1_000);
  await store.finish(rest.shardId, rest.epoch, { status: 'succeeded' });
  assert.equal((await store.getJob(jobId)).status, 'succeeded');
  assert.equal((await store.listShards(jobId)).every((s) => s.state === 'succeeded'), true);
  await store.close();
  assert.equal(jobs.size, 0, 'close 透传给既有存储');
  assert.throws(() => createLegacyJobStoreAdapter({}), (err) => err.code === 'INVALID_ARGUMENT');
});

test('四个独立 Node 进程竞争同一 WAL 文件的 40 个分片', async (t) => {
  const file = path.join(await tmp(t), 'jobs.sqlite');
  const owner = await createSqliteJobStore(file);
  closeBeforeRm(t, () => owner.close());
  await owner.enqueue(newJob({ shots: [{ id: 's', in: 0, out: 40 }], shardFrames: 1 }));
  const program = `
    const [module, file, worker] = process.argv.slice(1);
    const { createSqliteJobStore } = await import(module);
    const store = await createSqliteJobStore(file);
    const fs = await import('node:fs/promises');
    const path = await import('node:path');
    const { setTimeout: delay } = await import('node:timers/promises');
    const dir = path.dirname(file);
    const ids = [];
    try {
      await fs.writeFile(path.join(dir, worker + '.ready'), '');
      while ((await fs.readdir(dir)).filter((s) => s.endsWith('.ready')).length < 4) await delay(2);
      for (let i = 0; i < 10; i++) {
        const s = await store.claim(worker, { deviceClass: 'gpu', backends: ['webgpu'] }, 60000);
        ids.push(s.shardId);
        await store.finish(s.shardId, s.epoch, { status: 'succeeded' });
      }
    } finally { await store.close(); }
    console.log(JSON.stringify(ids));`;
  const run = promisify(execFile);
  const module = new URL('./index.mjs', import.meta.url).href;
  const workers = await Promise.allSettled(Array.from({ length: 4 }, (_, i) =>
    run(process.execPath, ['--input-type=module', '-e', program, module, file, `child${i}`], { timeout: 15000 })));
  const ids = workers.flatMap((result) => {
    if (result.status === 'rejected') throw result.reason;
    return JSON.parse(result.value.stdout);
  });
  assert.equal(new Set(ids).size, 40);
  assert.equal((await owner.getJob('job_1')).status, 'succeeded');
});

test('事务获得写锁后采时、关闭排空、只读打开及范围校验', async (t) => {
  const file = path.join(await tmp(t), 'jobs.sqlite');
  let at = 100;
  const store = await createSqliteJobStore(file, { now: () => at });
  closeBeforeRm(t, () => store.close());
  const queued = store.enqueue(newJob());
  at = 101;
  await queued;
  assert.equal((await store.getJob('job_1')).createdAt, 101);
  const claim = store.claim('w', CAPS, 10);
  at = 102;
  const { shardId, epoch, leaseExpiresAt } = await claim;
  assert.equal(leaseExpiresAt, 112);
  const heartbeat = store.heartbeat(shardId, epoch, 10);
  at = 105;
  await heartbeat;
  assert.equal((await store.listShards('job_1'))[0].leaseExpiresAt, 115);
  const finish = store.finish(shardId, epoch, { status: 'succeeded' });
  at = 116;
  await assert.rejects(finish, { code: 'TIMEOUT_LEASE_EXPIRED' });
  await assert.rejects(store.claim('w', CAPS, Number.MAX_SAFE_INTEGER), { code: 'INVALID_ARGUMENT' });
  const update = store.updateJobStatus('job_1', 'cancelled');
  const reading = store.getJob('job_1');
  const listing = store.listShards('job_1');
  const closing = store.close();
  at = 117;
  await Promise.all([update, closing, store.close()]);
  assert.equal((await reading).status, 'cancelled');
  assert.equal((await listing).length, 1);
  for (const method of ['getJob', 'listShards']) await assert.rejects(store[method]('job_1'), { name: 'JobStoreError', code: 'INVALID_ARGUMENT' });
  const reader = await createSqliteJobStore(file, { readOnly: true });
  closeBeforeRm(t, () => reader.close());
  assert.equal((await reader.getJob('job_1')).updatedAt, 117);
  const empty = path.join(path.dirname(file), 'empty.sqlite');
  await fs.writeFile(empty, '');
  const emptyReader = await createSqliteJobStore(empty, { readOnly: true });
  closeBeforeRm(t, () => emptyReader.close());
});

test('重复 ID、JSON 错误、状态与 rev 校验、逐镜头设备与部分取消', async (t) => {
  const store = await createSqliteJobStore(':memory:');
  t.after(() => store.close());
  const cyclic = {}; cyclic.ref = cyclic;
  for (const payload of [1n, cyclic]) await assert.rejects(store.enqueue(newJob({ payload })), { code: 'INVALID_ARGUMENT' });
  const shots = [{ id: 's01', in: 0, out: 1 }, { id: 's02', in: 2, out: 1 }];
  await assert.rejects(store.enqueue(newJob({ shots })), { code: 'INVALID_ARGUMENT' });
  await assert.rejects(store.enqueue(newJob({ shardFrames: 0 })), /正整数帧/);
  shots[1] = { ...shots[1], out: 3, deviceClass: 'cpu' };
  await store.enqueue(newJob({ shots }));
  await assert.rejects(store.enqueue(newJob()), { code: 'CONFLICT_REV', httpStatus: 409, exitCode: 5 });
  for (const [status, rev] of [['typo', 0], ['queued', -1], ['queued', 0.5]]) {
    await assert.rejects(store.updateJobStatus('job_1', status, rev), { code: 'INVALID_ARGUMENT' });
  }
  assert.equal((await store.listShards('job_1'))[1].deviceClass, 'cpu');
  const first = await store.claim('w', CAPS, 5000);
  const parent = await store.getJob('job_1');
  assert.equal(parent.status, 'running');
  assert.equal(parent.rev, 1);
  await store.finish(first.shardId, first.epoch, { status: 'cancelled' });
  assert.equal((await store.getJob('job_1')).status, 'cancelled');
});

test('旧存储写回失败可重试，并发结算保留两份分片对象', async (t) => {
  const jobs = new Map();
  let fail = false, writing = false;
  const legacy = {
    async enqueueJob(job) { jobs.set(job.id, { ...job, rev: 0 }); return job; },
    async getJob(id) { return jobs.get(id); },
    async updateJob(id, patch) {
      assert.equal(writing, false);
      writing = true;
      try {
        await delay(2);
        if (fail) throw new Error('写入失败');
        jobs.set(id, { ...jobs.get(id), ...patch });
      } finally { writing = false; }
    },
  };
  let reads = 0;
  const store = createLegacyJobStoreAdapter(legacy, { now: () => ++reads });
  t.after(() => store.close());
  await store.enqueue(newJob({ id: 'other' }));
  await store.enqueue(newJob({ shardFrames: 5 }));
  await assert.rejects(store.enqueue(newJob()), { code: 'CONFLICT_REV' });
  await assert.rejects(store.claim('w', { ...CAPS, backends: [''] }, 5000), { code: 'INVALID_ARGUMENT' });
  await assert.rejects(store.listShards(''), { code: 'INVALID_ARGUMENT' });
  const caps = { ...CAPS, jobId: 'job_1' };
  const [a, b] = await Promise.all([store.claim('a', caps, 5000), store.claim('b', caps, 5000)]);
  assert.deepEqual([a.jobId, b.jobId], ['job_1', 'job_1']);
  const before = reads;
  await store.heartbeat(a.shardId, a.epoch, 5000);
  assert.equal(reads, before + 1);
  const finish = (s) => store.finish(s.shardId, s.epoch, { status: 'succeeded' });
  fail = true;
  await assert.rejects(finish(a), /写入失败/);
  assert.equal((await store.listShards('job_1'))[0].state, 'running');
  fail = false;
  await Promise.all([finish(a), finish(b)]);
  assert.deepEqual(jobs.get('job_1').shards.map((s) => [s.shardId, s.state]), [[a.shardId, 'succeeded'], [b.shardId, 'succeeded']]);
  assert.equal(jobs.get('job_1').status, 'succeeded');
  await store.close();
  await assert.rejects(store.getJob('job_1'), { code: 'INVALID_ARGUMENT' });
});

test('heartbeat 与 finish 遇到 UPDATE 零行均拒绝并保持父作业 rev', async (t) => {
  const file = path.join(await tmp(t), 'jobs.sqlite');
  const store = await createSqliteJobStore(file);
  closeBeforeRm(t, () => store.close());
  await store.enqueue(newJob());
  const { shardId, epoch } = await store.claim('w', CAPS, 60_000);
  const connection = await openSqliteWal(file);
  try { connection.db.exec('CREATE TRIGGER ignore_shard BEFORE UPDATE ON bm_shards BEGIN SELECT RAISE(IGNORE); END;'); }
  finally { await connection.close(); }
  await assert.rejects(store.heartbeat(shardId, epoch, 1000), { code: 'CONFLICT_LEASE_STALE' });
  await assert.rejects(store.finish(shardId, epoch, { status: 'succeeded' }), { code: 'CONFLICT_LEASE_STALE' });
  assert.equal((await store.getJob('job_1')).rev, 1);
});

test('BEFORE UPDATE IGNORE 拦截作业版本写入后重读并报告冲突', async (t) => {
  const file = path.join(await tmp(t), 'jobs.sqlite');
  const store = await createSqliteJobStore(file);
  closeBeforeRm(t, () => store.close());
  await store.enqueue(newJob());
  const connection = await openSqliteWal(file);
  try { connection.db.exec('CREATE TRIGGER ignore_job BEFORE UPDATE ON bm_jobs BEGIN SELECT RAISE(IGNORE); END;'); }
  finally { await connection.close(); }
  await assert.rejects(store.updateJobStatus('job_1', 'failed', 0), { name: 'JobStoreError', code: 'CONFLICT_REV', currentRev: 0 });
  assert.equal((await store.getJob('job_1')).status, 'queued');
});

test('SQLite 拒收显式空白 ID，只为缺省 ID 生成标识', async (t) => {
  const store = await createSqliteJobStore(':memory:');
  t.after(() => store.close());
  for (const id of ['', '   ']) await assert.rejects(store.enqueue(newJob({ id })), { name: 'JobStoreError', code: 'INVALID_ARGUMENT' });
  for (const id of [null, undefined]) assert.match((await store.enqueue(newJob({ id }))).jobId, /^job_/);
});

test('跨作业按创建时间先后领完每个作业的分片', async (t) => {
  let clock = 0;
  const store = await createSqliteJobStore(':memory:', { now: () => ++clock });
  t.after(() => store.close());
  for (const id of ['z', 'a']) await store.enqueue(newJob({ id, shardFrames: 5 }));
  for (const shardId of ['z#0', 'z#1', 'a#0', 'a#1']) assert.equal((await store.claim('w', CAPS, 1000)).shardId, shardId);
});

for (const status of ['succeeded', 'failed']) test(`旧 epoch 重复提交相同终态 ${status} 仍被围栏拒绝`, async (t) => {
  let clock = 10;
  const store = await createSqliteJobStore(':memory:', { now: () => clock });
  t.after(() => store.close());
  await store.enqueue(newJob());
  const old = await store.claim('old', CAPS, 1);
  clock++;
  const fresh = await store.claim('fresh', CAPS, 10);
  await store.finish(fresh.shardId, fresh.epoch, { status });
  await assert.rejects(store.finish(old.shardId, old.epoch, { status }), { name: 'JobStoreError', code: 'CONFLICT_LEASE_STALE' });
});

test('claim 跨多个 deviceClasses 按全局 seq 领取（CPU→GPU→CPU）', async (t) => {
  const store = await createSqliteJobStore(':memory:');
  t.after(() => store.close());
  await store.enqueue({ id: 'mix', backend: 'cpu-a', deviceClass: 'cpu', shots: [
    { id: 's0', in: 0, out: 1, deviceClass: 'cpu', backend: 'cpu-a' },
    { id: 's1', in: 1, out: 2, deviceClass: 'gpu', backend: 'gpu-b' },
    { id: 's2', in: 2, out: 3, deviceClass: 'cpu', backend: 'cpu-a' },
  ] });
  const caps = { deviceClasses: ['cpu', 'gpu'], backends: ['cpu-a', 'gpu-b'] };
  const seen = [];
  let claim;
  while ((claim = await store.claim('w', caps, 5000))) {
    seen.push(claim.shotId);
    await store.finish(claim.shardId, claim.epoch, { status: 'succeeded' });
  }
  assert.deepEqual(seen, ['s0', 's1', 's2']);
  assert.equal((await store.getJob('mix')).status, 'succeeded');
});

test('updateJobStatus cancelled 后 claim 返回 null，作业与分片保持终态', async (t) => {
  const store = await createSqliteJobStore(':memory:');
  t.after(() => store.close());
  await store.enqueue(newJob());
  await store.updateJobStatus('job_1', 'cancelled');
  assert.equal(await store.claim('w', CAPS, 5000), null);
  assert.equal((await store.getJob('job_1')).status, 'cancelled');
  assert.equal((await store.listShards('job_1'))[0].state, 'queued');
});

test('legacy-adapter 跨 deviceClasses 按全局 seq 领取且父作业终态不再 claim', async (t) => {
  const jobs = new Map();
  const legacy = {
    enqueueJob: (job) => { const record = { ...job, rev: 0 }; jobs.set(job.id, record); return record; },
    getJob: (id) => jobs.get(id) ?? null,
    updateJob: (id, patch) => { const record = { ...jobs.get(id), ...patch, rev: jobs.get(id).rev + 1 }; jobs.set(id, record); return record; },
    close: () => { jobs.clear(); },
  };
  const store = createLegacyJobStoreAdapter(legacy);
  t.after(() => store.close());
  await store.enqueue({ id: 'mix', backend: 'cpu-a', deviceClass: 'cpu', shots: [
    { id: 's0', in: 0, out: 1, deviceClass: 'cpu', backend: 'cpu-a' },
    { id: 's1', in: 1, out: 2, deviceClass: 'gpu', backend: 'gpu-b' },
    { id: 's2', in: 2, out: 3, deviceClass: 'cpu', backend: 'cpu-a' },
  ] });
  const caps = { deviceClasses: ['cpu', 'gpu'], backends: ['cpu-a', 'gpu-b'] };
  const seen = [];
  let claim;
  while ((claim = await store.claim('w', caps, 5000))) {
    seen.push(claim.shotId);
    await store.finish(claim.shardId, claim.epoch, { status: 'succeeded' });
  }
  assert.deepEqual(seen, ['s0', 's1', 's2']);

  await store.enqueue({ id: 'cancel', backend: 'cpu-a', deviceClass: 'cpu', shots: [{ id: 's', in: 0, out: 1 }] });
  await store.updateJobStatus('cancel', 'cancelled');
  assert.equal(await store.claim('w', { deviceClass: 'cpu', backends: ['cpu-a'] }, 5000), null);
  assert.equal((await store.getJob('cancel')).status, 'cancelled');
});
