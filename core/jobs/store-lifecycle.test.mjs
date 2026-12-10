// SPDX-License-Identifier: MIT
import test from 'node:test';
import assert from 'node:assert/strict';
import { createLegacyJobStoreAdapter, createSqliteJobStore } from './index.mjs';

function legacyStorage() {
  const rows = new Map();
  return {
    getJob: (id) => structuredClone(rows.get(id)),
    enqueueJob(job) { rows.set(job.id, structuredClone(job)); return job; },
    updateJob(id, patch) { rows.set(id, { ...rows.get(id), ...structuredClone(patch) }); },
  };
}
const job = { id: 'film', backend: 'page', deviceClass: 'cpu', shots: [{ id: 's', in: 0, out: 2 }], shardFrames: 1 };
const caps = { jobId: job.id, deviceClass: 'cpu', backends: ['page'] };
for (const [kind, create] of Object.entries({ sqlite: () => createSqliteJobStore(':memory:'), legacy: () => createLegacyJobStoreAdapter(legacyStorage()) })) {
  test(`${kind} 已取消父作业在途分片收尾后保持终态`, async (t) => {
    const store = await create();
    t.after(() => store.close());
    await store.enqueue(job);
    const shard = await store.claim('w', caps, 5000);
    const { rev } = await store.getJob(job.id);
    await store.updateJobStatus(job.id, 'cancelled', rev);
    await store.finish(shard.shardId, shard.epoch, { status: 'succeeded' });
    assert.equal((await store.getJob(job.id)).status, 'cancelled');
    assert.equal(await store.claim('w', caps, 5000), null);
  });
  test(`${kind} 拒绝带空位的设备清单`, async (t) => {
    const store = await create();
    t.after(() => store.close());
    for (const deviceClasses of [Array(1), Array(2).fill('cpu', 0, 1)]) {
      await assert.rejects(store.claim('w', { ...caps, deviceClasses }, 5000), { code: 'INVALID_ARGUMENT' });
    }
  });
}

test('首次领用前重开通用适配器可读初始分片并认领', async () => {
  const backing = legacyStorage();
  const first = createLegacyJobStoreAdapter(backing);
  const { shardIds } = await first.enqueue(job);
  await first.close();
  const second = createLegacyJobStoreAdapter(backing);
  try {
    assert.deepEqual((await second.listShards(job.id)).map((s) => s.shardId), shardIds);
    assert.equal((await second.claim('w', caps, 5000)).shardId, shardIds[0]);
  } finally { await second.close(); }
});
