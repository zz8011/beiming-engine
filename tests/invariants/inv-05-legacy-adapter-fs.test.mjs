// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createFsJobStore } from '../../beiming/jobs/interfaces.mjs';
import { createLegacyJobStoreAdapter, JobStoreError } from '../../core/jobs/index.mjs';

const spec = { backend: 'webgpu', deviceClass: 'gpu', shots: [{ id: 's01', in: 0, out: 10 }], shardFrames: 5 };
const caps = { deviceClass: 'gpu', backends: ['webgpu'] };

async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bm-legacy-fs-'));
  const disk = createFsJobStore(dir);
  const owner = createLegacyJobStoreAdapter(disk);
  const peer = createLegacyJobStoreAdapter(createFsJobStore(dir));
  t.after(async () => {
    await Promise.all([owner.close(), peer.close()]);
    await fs.rm(dir, { recursive: true, force: true });
  });
  return { dir, disk, owner, peer };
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
