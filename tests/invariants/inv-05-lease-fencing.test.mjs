import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { MessageChannel, Worker, isMainThread, workerData } from 'node:worker_threads';
import { createFsJobStore, createLocalPullQueue } from '../../beiming/jobs/interfaces.mjs';
import { createPullLeaseClient, createPullLeaseServer } from '../../beiming/jobs/pull-lease.mjs';

const count = 20;
const film = 'f_001';

async function writeRevision({ dir, writer, port }) {
  const records = createFsJobStore(join(dir, 'records'));
  let rev = (await records.getFilm(film)).rev;
  const go = once(port, 'message');
  port.postMessage('ready');
  await go;
  let conflicts = 0;
  for (;;) {
    try {
      const saved = await records.putFilmRev(film, rev, draft => { draft.writers.push(writer); });
      rev = saved.rev;
      break;
    } catch (err) {
      if (err.code !== 'busy.rev-conflict') throw err;
      conflicts++;
      rev = err.latestRev;
    }
  }
  port.postMessage({ rev, writer, conflicts });
  port.close();
}

if (!isMainThread) {
  await writeRevision(workerData);
} else test('INV-05 并发 CAS 与迟到租约提交', { timeout: 120_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'inv-05-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const records = createFsJobStore(join(dir, 'records'));
  await records.createFilm({ id: film, film: { writers: [] } });
  const indices = Array.from({ length: count }, (_, index) => index);
  const workers = indices.map(writer => {
    const { port1: port, port2 } = new MessageChannel();
    const worker = new Worker(new URL(import.meta.url), { workerData: { dir, writer, port: port2 }, transferList: [port2] });
    const failure = once(worker, 'error').then(([err]) => { throw err; });
    return { port, worker, receive: () => Promise.race([once(port, 'message'), failure]) };
  });
  try {
    const ready = await Promise.all(workers.map(actor => actor.receive()));
    assert.ok(ready.every(([message]) => message === 'ready'));
    const done = workers.map(actor => actor.receive().then(([result]) => result));
    for (const { port } of workers) port.postMessage('go');
    const results = await Promise.all(done);
    const final = await records.getFilm(film);
    assert.equal(final.rev, count + 1);
    assert.equal(new Set(final.film.writers).size, count);
    assert.equal(results.filter(result => result.conflicts > 0).length, count - 1);
    for (const { writer, rev } of results) assert.equal(final.film.writers[rev - 2], writer);
  } finally { await Promise.all(workers.map(({ worker, port }) => { port.close(); return worker.terminate(); })); }

  let now = 100;
  const root = join(dir, 'leases');
  const queue = createLocalPullQueue(root, { clock: () => now });
  const server = await createPullLeaseServer({ queue });
  t.after(() => server.close());
  const client = createPullLeaseClient({ baseUrl: server.url, workerId: 'worker' });
  await client.enqueue({ idempotencyKey: 'job', pool: 'p', lane: 'l', capsRequired: [], localityGroup: 'local', maxWallMs: 1000 });
  const claim = () => client.claim({ pools: ['p'], lanes: ['l'], localityGroup: 'local', leaseMs: 10 });
  const old = await claim();
  now += 11;
  const current = await claim();
  assert.equal(current.epoch, old.epoch + 1);
  const finish = (id, epoch) => client.complete(id, { epoch }, { epoch });
  const stale = { code: 'CONFLICT_LEASE_STALE', status: 409, legacyCode: 'busy.lease-fenced' };
  const late = () => Promise.all(indices.map(index => assert.rejects(finish(index % 2 ? old.leaseId : current.leaseId, old.epoch), stale)));
  const queueFile = join(root, 'queue.json');
  const leased = readFileSync(queueFile);
  await late();
  await assert.rejects(client.complete(current.leaseId, {}, { epoch: current.epoch, leaseEpoch: old.epoch }), stale);
  await assert.rejects(client.fail(current.leaseId, 'late', { epoch: current.epoch, fencingToken: old.epoch }), stale);
  await assert.rejects(client.heartbeat(current.leaseId, { leaseEpoch: current.epoch + 1 }), stale);
  assert.deepEqual(readFileSync(queueFile), leased);
  const outcome = { epoch: old.epoch, leaseEpoch: old.epoch };
  assert.deepEqual((await client.complete(current.leaseId, outcome, { epoch: current.epoch })).outcome, outcome);
  const committed = readFileSync(queueFile);
  await late();
  assert.deepEqual(readFileSync(queueFile), committed);
  assert.deepEqual(readdirSync(dir, { recursive: true }).filter(name => name.endsWith('.tmp')), []);
  for (const file of ['core/foundation/atomic-fs.mjs', 'core/foundation/sqlite-runtime.mjs']) {
    assert.doesNotMatch(readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8'), /Atomics\.wait/, file);
  }
});
