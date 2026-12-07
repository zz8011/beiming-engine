// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createFsJobStore } from '../../beiming/jobs/interfaces.mjs';
import { createLegacyJobStoreAdapter, createLocalExecutor, JobStoreError } from '../../core/jobs/index.mjs';

const spec = { backend: 'webgpu', deviceClass: 'gpu', shots: [{ id: 's01', in: 0, out: 10 }], shardFrames: 5 };
const caps = { deviceClass: 'gpu', backends: ['webgpu'] };

async function fixture(t, options) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bm-legacy-fs-'));
  const disk = createFsJobStore(dir);
  const adapters = [];
  function open(store = createFsJobStore(dir)) {
    const adapter = createLegacyJobStoreAdapter(store, options);
    adapters.push(adapter);
    return adapter;
  }
  t.after(async () => {
    await Promise.all(adapters.map((adapter) => adapter.close()));
    await fs.rm(dir, { recursive: true, force: true });
  });
  return { dir, disk, owner: open(disk), peer: open(), open };
}

test('第二个适配器更新状态时保留已落盘的两个分片及其终态', async (t) => {
  const { disk, owner, peer } = await fixture(t);
  await owner.enqueue({ ...spec, id: 'j1' });
  const { shardId, epoch } = await owner.claim('w', caps, 60_000);
  await owner.finish(shardId, epoch, { status: 'cancelled' });
  const before = await disk.getJob('j1');
  assert.equal(before.state, 'canceled');
  assert.equal(before.attempt, 2);
  assert.equal(before.meta.shards.length, 2);
  await peer.updateJobStatus('j1', 'queued', 2);
  const after = await disk.getJob('j1');
  assert.deepEqual(after.meta.shards, before.meta.shards);
  assert.deepEqual([after.meta.rev, after.attempt], [3, 3]);
});

test('两个文件适配器用相同 rev 提交终态时恰好一胜一冲突', async (t) => {
  const { owner, peer } = await fixture(t);
  await owner.enqueue({ ...spec, id: 'j2' });
  const race = await Promise.allSettled([owner.updateJobStatus('j2', 'failed', 0), peer.updateJobStatus('j2', 'cancelled', 0)]);
  const wins = race.filter((r) => r.status === 'fulfilled');
  assert.equal(wins.length, 1);
  const { reason } = race.find((r) => r.status === 'rejected');
  assert.ok(reason instanceof JobStoreError);
  assert.equal(reason.code, 'CONFLICT_REV');
  const winner = await peer.getJob('j2');
  assert.deepEqual([winner.rev, winner.attempt, winner.status], [1, 1, wins[0].value.status]);
  assert.equal(winner.meta.shards.length, 2);
});

test('文件作业记录被外部删除后，分片提交报告 NOT_FOUND', async (t) => {
  const { dir, owner } = await fixture(t);
  await owner.enqueue({ ...spec, id: 'j3' });
  const { shardId, epoch } = await owner.claim('w', caps, 60_000);
  await fs.unlink(path.join(dir, 'jobs', 'j3.json'));
  await assert.rejects(owner.finish(shardId, epoch, { status: 'succeeded' }), { name: 'JobStoreError', code: 'NOT_FOUND' });
});

test('文件适配器拒收显式空白 ID，只为缺省 ID 生成标识', async (t) => {
  const { owner } = await fixture(t);
  for (const id of ['', '   ']) await assert.rejects(owner.enqueue({ ...spec, id }), { name: 'JobStoreError', code: 'INVALID_ARGUMENT' });
  for (const id of [null, undefined]) assert.match((await owner.enqueue({ ...spec, id })).jobId, /^job_/);
});

test('执行器直连文件适配器，长计划名与 FilmIR v1 哈希均可执行并回读', async (t) => {
  const { dir, disk, owner, peer } = await fixture(t);
  const backend = { deviceClass: 'cpu', open: () => ({
    renderFrame: (frame) => ({ frame, width: 1, height: 1, pixels: new Uint8Array(4) }), close() {},
  }) };
  const executor = createLocalExecutor({ backends: new Map([['cpu', backend]]), jobStore: owner });
  const lockHash = `sha256:${'a'.repeat(64)}`;
  for (const id of ['plan_2026_scene01_render_v0001', null]) {
    const planId = id ?? lockHash;
    const plan = { id, lockHash, shots: [{ id: 's01', backend: 'cpu', in: 0, out: 2 }] };
    const { jobId, frames } = await executor.execute(plan, { outDir: dir });
    assert.match(jobId, /^[A-Za-z0-9_-]{1,64}$/);
    assert.deepEqual(frames.map((packet) => packet.frame), [0, 1]);
    const raw = await disk.getJob(jobId);
    assert.equal(raw.filmId, id ?? `film_${createHash('sha256').update(lockHash).digest('hex').slice(0, 16)}`);
    assert.equal(raw.payload.planId, planId);
    const job = await peer.getJob(jobId);
    assert.deepEqual([job.status, job.filmId, job.meta.filmId], ['succeeded', planId, planId]);
  }
});

test('关闭后重开恢复两个分片和续期进度，其他实例可凭分片标识完成结算', async (t) => {
  let clock = 100;
  const { owner, peer, open } = await fixture(t, { now: () => clock });
  const jobId = 'j1';
  const { shardIds } = await owner.enqueue({ ...spec, id: jobId });
  const scoped = { ...caps, jobId };
  const first = await owner.claim('w1', scoped, 10);
  assert.equal(first.shardId, shardIds[0]);
  clock = 105;
  await peer.heartbeat(first.shardId, first.epoch, 100, { done: 2 });
  await Promise.all([owner.close(), peer.close()]);
  clock = 120;
  const reopened = open();
  const snapshot = await reopened.listShards(jobId);
  assert.deepEqual(snapshot.map((s) => s.shardId), shardIds);
  assert.deepEqual([snapshot[0].leaseExpiresAt, snapshot[0].progress], [205, { done: 2 }]);
  const second = await open().claim('w2', scoped, 100);
  assert.equal(second.shardId, shardIds[1]);
  await open().finish(first.shardId, first.epoch, { status: 'succeeded' });
  await reopened.finish(second.shardId, second.epoch, { status: 'succeeded' });
  assert.deepEqual((await reopened.listShards(jobId)).map((s) => s.state), ['succeeded', 'succeeded']);
  assert.equal((await reopened.getJob(jobId)).status, 'succeeded');
});

test('仓外输出的复现脚本只含可移植工作目录和默认入口', async (t) => {
  const { owner, dir } = await fixture(t);
  const backend = { deviceClass: 'cpu', open() { throw new Error('打开失败'); } };
  const executor = createLocalExecutor({ backends: new Map([['cpu', backend]]), jobStore: owner });
  const plan = { id: 'p', shots: [{ id: 's', backend: 'cpu', in: 0, out: 1 }] };
  await assert.rejects(executor.execute(plan, { outDir: dir }), /打开失败/);
  const [runId] = await fs.readdir(path.join(dir, 'runs'));
  const script = await fs.readFile(path.join(dir, 'runs', runId, 'repro', 'repro.sh'), 'utf8');
  assert.ok(script.includes(`cd -- "$(dirname -- "$0")/"'../../..'\n`));
  assert.ok(script.includes(`exec 'node' 'core/jobs/local-executor.mjs' '--run-id' '${runId}'\n`));
  const repo = path.resolve(import.meta.dirname, '../..');
  for (const host of [repo, path.basename(repo), dir, os.tmpdir()]) assert.ok(!script.includes(host));
  assert.doesNotMatch(script, /[A-Za-z]:[\\/]/);
});
