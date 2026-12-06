import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { MessageChannel, Worker, isMainThread, workerData } from 'node:worker_threads';
import { issueAccountToken, revokeToken, verifyToken, listTokens } from '../../beiming/api/auth.mjs';
import { createStore } from '../../beiming/api/store.mjs';
import { createWork } from '../../beiming/api/work.mjs';
import { createFsJobStore, createLocalPullQueue } from '../../beiming/jobs/interfaces.mjs';
import { createPullLeaseClient, createPullLeaseServer } from '../../beiming/jobs/pull-lease.mjs';

const count = 20;
const film = 'f_001';

async function writeRevision({ dir, writer, port }) {
  const api = createStore(dir);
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
  api.ledger(film, { step: 'revision', rev, writer });
  api.updateMeta(film, meta => { meta.writers.push(writer); });
  const name = `worker-${writer}`;
  const token = issueAccountToken(dir, { name });
  const revoked = issueAccountToken(dir, { name: `revoke-${writer}` });
  assert.ok(revokeToken(dir, revoked));
  port.postMessage({ rev, writer, conflicts, token, revoked });
  port.close();
}

if (!isMainThread) {
  await writeRevision(workerData);
} else test('INV-05 并发 CAS、真实账本与迟到租约提交', { timeout: 120_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'inv-05-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const api = createStore(dir);
  const work = createWork({ store: api });
  api.writeMeta(film, { writers: [] });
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
    const delegateJobs = indices.map(writer => work.submitDelegate(film, async () => ({ status: 'succeeded', writer })));
    await Promise.all(delegateJobs.map(job => work.wait(film, job, 30)));
    for (const [writer, job] of delegateJobs.entries()) assert.equal(work.view(film, job).outcome.data.writer, writer);
    const results = await Promise.all(done);
    const final = await records.getFilm(film);
    assert.equal(final.rev, count + 1);
    assert.equal(new Set(final.film.writers).size, count);
    assert.equal(results.filter(result => result.conflicts > 0).length, count - 1);
    for (const { writer, rev, token, revoked } of results) {
      assert.equal(final.film.writers[rev - 2], writer);
      assert.deepEqual(verifyToken(dir, token), { kind: 'account', name: `worker-${writer}` });
      assert.equal(verifyToken(dir, revoked), null);
    }
    assert.equal(listTokens(dir).length, count);
    assert.equal(new Set(api.readMeta(film).writers).size, count);
  } finally { await Promise.all(workers.map(({ worker, port }) => { port.close(); return worker.terminate(); })); }

  const ledger = join(dir, 'meta', `${film}.ledger.jsonl`);
  const bytes = readFileSync(ledger, 'utf8');
  const lines = bytes.split('\n');
  assert.equal(lines.pop(), '');
  const rows = lines.map(line => JSON.parse(line));
  assert.deepEqual(rows.map(row => row.seq), Array.from({ length: count * 2 }, (_, index) => index + 1));
  assert.deepEqual(rows.filter(row => row.step === 'revision').map(row => row.rev).sort((a, b) => a - b), indices.map(index => index + 2));
  assert.equal(new Set(rows.filter(row => row.step === 'job.delegate').map(row => row.job)).size, count);

  const workspace = api.workspace(film);
  const originals = { 'film.json': '{"rev":2}\n', 'film.lock': 'original lock\n', rev: '2\n', 'shots/intro.js': 'original shot\n' };
  for (const [name, text] of Object.entries(originals)) writeFileSync(workspace.resolve(name), text);
  assert.throws(() => api.commit(film, {}, 3, { expectedRev: 1, files: { 'shots/intro.js': 'changed' } }),
    { status: 409, code: 'busy.rev-conflict', data: { latestRev: 2 } });
  for (const [name, text] of Object.entries(originals)) assert.equal(readFileSync(workspace.resolve(name), 'utf8'), text);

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
  assert.equal(readFileSync(ledger, 'utf8'), bytes);
  assert.deepEqual(readdirSync(dir, { recursive: true }).filter(name => name.endsWith('.tmp')), []);
  for (const file of ['beiming/api/auth.mjs', 'core/foundation/atomic-fs.mjs', 'core/foundation/sqlite-runtime.mjs']) {
    assert.doesNotMatch(readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8'), /Atomics\.wait/, file);
  }
});
