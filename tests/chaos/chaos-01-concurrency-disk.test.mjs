// AI 生成内容标识：无。
// CHAOS-01 · 20-Concurrency SQLite WAL Storm + Atomic Temp-Cleanup & Permission Fault。
// 覆盖：20 个真实跨 isolate worker_threads 同时竞争入队 / 领取 / 续租 / 乐观锁改状态 / 交回；
// 20 路原子写风暴；只读父目录与「目标已是目录」两类磁盘故障；故障之后 LocalExecutor 仍能在可写 runDir 落盘 repro/。
// 不依赖浏览器、FFmpeg 或外网：三平台（Linux / macOS / Windows 2025）都能跑。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { MessageChannel, Worker, isMainThread, workerData } from 'node:worker_threads';
import { setTimeout as delay } from 'node:timers/promises';
import { AtomicWriteError, atomicWriteJson, isAtomicTempName } from '../../core/foundation/atomic-fs.mjs';
import { createLogger } from '../../core/foundation/logger.mjs';
import { isSqliteBusy, openSqliteWalSync, withSqliteTx } from '../../core/foundation/sqlite-runtime.mjs';
import { createSqliteJobStore } from '../../core/jobs/sqlite-store.mjs';
import { createLocalExecutor } from '../../core/jobs/local-executor.mjs';

export const BEIMING_TEST_SERIAL = '20 路真实跨 isolate worker_threads 并发与短持锁窗口均零 SQLITE_BUSY 泄露，墙钟上界见测试内断言';

const SELF_PATH = fileURLToPath(import.meta.url);
const WORKERS = 20;
const WALL_CLOCK_MS = 30_000;

// 清理统一收进同一个 t.after：先按注册的逆序关句柄 / 恢复权限，最后才删目录。
// Windows 上未释放的 SQLite 句柄或仍是 0o555 的目录会让 fs.rm 报 EBUSY / EPERM。
async function tmp(t) {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'bm-chaos01-')));
  const cleanups = [];
  t.after(async () => {
    for (const fn of cleanups.splice(0).reverse()) await fn(); // 严禁吞错：清理失败要让测试失败
    await fs.rm(dir, { recursive: true, force: true });
  });
  return { dir, onCleanup: (fn) => cleanups.push(fn) };
}

const tempResidue = async (dir) => (await fs.readdir(dir)).filter(isAtomicTempName);

async function workerRun(workerDataSpec) {
  const { file, workerIndex, port, busyTimeoutMs } = workerDataSpec;
  const store = await createSqliteJobStore(file, { busyTimeoutMs });
  try {
    const workerId = `storm#${workerIndex}`;
    const caps = { deviceClass: 'cpu', backends: ['page'], jobId: 'job_storm' };
    const claims = new Map();
    const leaked = [];

    port.postMessage('ready');
    await once(port, 'message');

    for (;;) {
      let claim;
      try { claim = await store.claim(workerId, caps, 5_000); } catch (err) { leaked.push(err); break; }
      if (!claim) break;
      claims.set(claim.shardId, [...(claims.get(claim.shardId) ?? []), claim.epoch]);
      try {
        await store.heartbeat(claim.shardId, claim.epoch, 5_000, { done: 1, total: 4 });
        await store.finish(claim.shardId, claim.epoch, { status: 'succeeded', frames: [0, 1, 2, 3] });
      } catch (err) { leaked.push(err); break; }
    }

    port.postMessage({
      claims: [...claims.entries()],
      leaked: leaked.map((err) => ({ code: err?.code ?? err?.name, message: err?.message, sqliteBusy: isSqliteBusy(err) })),
    });
  } finally {
    await store.close();
    port.close();
  }
}

async function lockWorkerRun(workerDataSpec) {
  const { file, port, busyTimeoutMs } = workerDataSpec;
  const handle = openSqliteWalSync(file, { busyTimeoutMs, readOnly: false });
  try {
    port.postMessage('ready');
    await once(port, 'message');
    // 唤醒后再回传 'engaging' 就绪握手，主线程收到后才开始 lockMs 计时并释放锁，消除高负载 CI 竞态。
    const started = performance.now();
    port.postMessage('engaging');
    let leaked = null;
    try {
      await withSqliteTx(handle.db, (db) => {
        db.exec('CREATE TABLE IF NOT EXISTS bm_lock_probe (id INTEGER PRIMARY KEY)');
        db.prepare('INSERT INTO bm_lock_probe(id) VALUES(?)').run(Date.now());
      });
    } catch (err) {
      leaked = { code: err?.code ?? err?.name, message: err?.message, sqliteBusy: isSqliteBusy(err) };
    }
    port.postMessage({ elapsed: performance.now() - started, leaked });
  } finally {
    handle.close();
    port.close();
  }
}

if (!isMainThread) {
  if (workerData.mode === 'lock') {
    await lockWorkerRun(workerData);
  } else {
    await workerRun(workerData);
  }
} else {

test('CHAOS-01 · 20 真实 worker_threads 并发风暴：零 SQLITE_BUSY 泄露、20 分片各恰好执行 1 次、epoch 单调、integrity_check ok', { timeout: WALL_CLOCK_MS }, async (t) => {
  const { dir, onCleanup } = await tmp(t);
  const file = path.join(dir, 'jobs.sqlite');

  // 主线程先创建作业与 20 个分片，作为所有 worker 竞争的目标。
  const seedStore = await createSqliteJobStore(file);
  onCleanup(() => seedStore.close());
  const { jobId, shardIds } = await seedStore.enqueue({
    id: 'job_storm', filmId: 'chaos', backend: 'page', deviceClass: 'cpu',
    shards: Array.from({ length: WORKERS }, (_, i) => ({ shotId: `s${String(i).padStart(2, '0')}`, startFrame: 0, endFrame: 4, backend: 'page', deviceClass: 'cpu' })),
  });
  assert.equal(shardIds.length, WORKERS);

  const indices = Array.from({ length: WORKERS }, (_, i) => i);
  const workers = indices.map((index) => {
    const { port1: port, port2 } = new MessageChannel();
    const worker = new Worker(SELF_PATH, {
      workerData: { file, workerIndex: index, port: port2 },
      transferList: [port2],
    });
    const failure = once(worker, 'error').then(([err]) => { throw err; });
    return { port, worker, receive: () => Promise.race([once(port, 'message'), failure]) };
  });

  try {
    const ready = await Promise.all(workers.map((actor) => actor.receive()));
    assert.ok(ready.every(([message]) => message === 'ready'));

    const started = Date.now();
    const done = workers.map((actor) => actor.receive().then(([result]) => result));
    for (const { port } of workers) port.postMessage('go');
    const results = await Promise.all(done);
    const elapsed = Date.now() - started;
    assert.ok(elapsed < WALL_CLOCK_MS, `20 worker 并发风暴应在 ${WALL_CLOCK_MS}ms 内完成，实际 ${elapsed}ms`);

    const claims = new Map();
    const leaked = [];
    for (const result of results) {
      for (const [shardId, epochs] of result.claims) {
        claims.set(shardId, [...(claims.get(shardId) ?? []), ...epochs]);
      }
      leaked.push(...result.leaked);
    }

    assert.deepEqual(leaked.map((err) => `${err?.code ?? err?.name}: ${err?.message}`), [], '风暴里不允许有任何错误泄露');
    assert.equal(leaked.filter((err) => err.sqliteBusy).length, 0, '零 SQLITE_BUSY 泄露');

    // 20 个分片各恰好执行 1 次：每个分片只被领取一次，epoch 从 0 单调 +1 到 1。
    assert.deepEqual([...claims.keys()].sort(), [...shardIds].sort());
    for (const shardId of shardIds) assert.deepEqual(claims.get(shardId), [1], `分片 ${shardId} 必须恰好执行 1 次`);

    const shards = await seedStore.listShards(jobId);
    assert.deepEqual(shards.map((s) => s.state), Array(WORKERS).fill('succeeded'));
    assert.deepEqual(shards.map((s) => s.epoch), Array(WORKERS).fill(1));
    const job = await seedStore.getJob(jobId);
    assert.equal(job.status, 'succeeded');

    // 乐观锁：20 个连接拿同一个 expectedRev 抢改状态，只有 1 个成功，其余全是 CONFLICT_REV，rev 严格 +1。
    const expectedRev = job.rev;
    const stores = await Promise.all(Array.from({ length: WORKERS }, () => createSqliteJobStore(file)));
    for (const store of stores) onCleanup(() => store.close());
    const race = await Promise.allSettled(stores.map((store) => store.updateJobStatus(jobId, 'running', expectedRev)));
    const won = race.filter((r) => r.status === 'fulfilled');
    const lost = race.filter((r) => r.status === 'rejected');
    assert.equal(won.length, 1, '同一 rev 只允许一个写者胜出');
    assert.equal(lost.length, WORKERS - 1);
    for (const r of lost) assert.equal(r.reason.code, 'CONFLICT_REV');
    assert.equal(won[0].value.rev, expectedRev + 1, 'rev 严格单调 +1');
    assert.equal((await seedStore.getJob(jobId)).rev, expectedRev + 1);
  } finally {
    await Promise.all(workers.map(({ worker, port }) => { port.close(); return worker.terminate(); }));
  }

  // 落盘完整性：独立只读连接做 integrity_check。
  const probe = openSqliteWalSync(file, { readOnly: true });
  onCleanup(() => probe.close());
  assert.equal(probe.db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
});

test('CHAOS-01 · 短持锁窗口：worker 在 BEGIN IMMEDIATE 阻塞期间真实消化 SQLITE_BUSY 而非空转', { timeout: WALL_CLOCK_MS }, async (t) => {
  const { dir, onCleanup } = await tmp(t);
  const file = path.join(dir, 'lock_probe.sqlite');

  const { port1: port, port2 } = new MessageChannel();
  const worker = new Worker(SELF_PATH, {
    workerData: { file, port: port2, busyTimeoutMs: 5_000, mode: 'lock' },
    transferList: [port2],
  });
  const failure = once(worker, 'error').then(([err]) => { throw err; });
  const receive = () => Promise.race([once(port, 'message'), failure]);

  try {
    const [ready] = await receive();
    assert.equal(ready, 'ready');

    const holder = openSqliteWalSync(file, { busyTimeoutMs: 200, readOnly: false });
    onCleanup(() => holder.close());
    holder.db.exec('BEGIN IMMEDIATE');
    let holding = true;

    const started = performance.now();
    const lockMs = 50;
    try {
      port.postMessage('go');
      const [engaging] = await receive();
      assert.equal(engaging, 'engaging', '主线程必须收到 worker 就绪握手后再计时释放锁');

      const holdStart = performance.now();
      await delay(lockMs + 5);
      while (performance.now() - holdStart < lockMs + 5) await delay(5);
    } finally {
      if (holding) {
        holding = false;
        holder.db.exec('ROLLBACK');
      }
    }

    const [result] = await receive();
    const elapsed = performance.now() - started;
    assert.equal(result.leaked, null, `worker 不应泄露 SQLITE_BUSY 错误：${JSON.stringify(result.leaked)}`);
    assert.ok(result.elapsed >= lockMs, `worker 应至少等待锁窗口 ${lockMs}ms，实际 ${result.elapsed.toFixed(1)}ms`);
    assert.ok(elapsed < WALL_CLOCK_MS, `短持锁窗口测试应在 ${WALL_CLOCK_MS}ms 内完成，实际 ${elapsed.toFixed(1)}ms`);
  } finally {
    port.close();
    await worker.terminate();
  }

  const probe = openSqliteWalSync(file, { readOnly: true, busyTimeoutMs: 200 });
  onCleanup(() => probe.close());
  assert.equal(probe.db.prepare('SELECT COUNT(*) AS n FROM bm_lock_probe').get().n, 1, '释放锁后 worker 事务必须成功提交');
  assert.equal(probe.db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
});

test('CHAOS-01 · 20 并发原子写风暴：目标内容永不撕裂、0 残余临时文件', { timeout: WALL_CLOCK_MS }, async (t) => {
  const { dir } = await tmp(t);
  const target = path.join(dir, 'storm.json');
  const payloads = Array.from({ length: WORKERS }, (_, i) => ({ writer: i, blob: 'x'.repeat(20_000), nested: { i, list: [i, i + 1, i + 2] } }));

  const started = Date.now();
  await Promise.all(payloads.map((payload) => atomicWriteJson(target, payload)));
  const elapsed = Date.now() - started;
  assert.ok(elapsed < WALL_CLOCK_MS, `20 并发原子写应在 ${WALL_CLOCK_MS}ms 内完成，实际 ${elapsed}ms`);

  const text = await fs.readFile(target, 'utf8');
  const parsed = JSON.parse(text); // 撕裂的 JSON 在这里就会抛
  const whole = payloads.find((p) => p.writer === parsed.writer);
  assert.ok(whole, '最终内容必须来自某一个完整写者');
  assert.equal(parsed.blob.length, 20_000);
  assert.deepEqual(parsed.nested, whole.nested);
  assert.equal(text, `${JSON.stringify(whole, null, 2)}\n`, '最终文件必须恰好是某一个写者的完整序列化结果');

  assert.deepEqual(await tempResidue(dir), [], '原子写结束后不允许残留临时文件');
});

test('CHAOS-01 · 磁盘权限与目录冲突故障：规范 AtomicWriteError、0 残余临时文件与 LocalExecutor 可写/不可写 runs 降级', { timeout: WALL_CLOCK_MS }, async (t) => {
  const readonlySkip = process.platform === 'win32'
    ? 'Windows 不支持 POSIX chmod(0o555) 目录只读语义，跳过 POSIX 只读父目录子测（目录冲突与不可写 runs 降级在全平台执行）'
    : process.getuid?.() === 0
      ? '当前进程以 root (uid=0) 运行，内核绕过 POSIX chmod(0o555) 权限检查，跳过只读父目录子测'
      : false;

  // 故障一：非 root 的 POSIX 进程在只读父目录中创建文件必须失败；不可测环境以显式 skip 诊断，严禁静默跳过。
  await t.test('POSIX 只读父目录拒绝原子写且 0 残余临时文件', { skip: readonlySkip }, async (st) => {
    const { dir, onCleanup } = await tmp(st);
    const locked = path.join(dir, 'readonly');
    await fs.mkdir(locked);
    await fs.chmod(locked, 0o555);
    onCleanup(async () => { await fs.chmod(locked, 0o755); });
    const lockedTarget = path.join(locked, 'out.json');
    await assert.rejects(() => atomicWriteJson(lockedTarget, { a: 1 }), (err) => {
      assert.ok(err instanceof AtomicWriteError, '必须是规范 AtomicWriteError');
      assert.equal(err.stage, 'open');
      assert.ok(['EACCES', 'EPERM'].includes(err.code), `意外的 errno：${err.code}`);
      assert.equal(err.target, path.resolve(lockedTarget));
      return true;
    });
    assert.deepEqual(await tempResidue(locked), [], '失败路径不允许残留临时文件');
    assert.deepEqual(await fs.readdir(locked), [], '失败路径不允许留下任何文件');
  });

  // 故障二：全平台拒绝用文件替换非空目录，保留原哨兵文件且 0 残余临时文件。
  await t.test('全平台目录冲突：拒绝用文件覆盖非空目录且 0 残余临时文件', async (st) => {
    const { dir } = await tmp(st);
    const asDir = path.join(dir, 'target-is-a-directory');
    await fs.mkdir(asDir);
    const sentinel = path.join(asDir, 'keep.txt');
    await fs.writeFile(sentinel, 'keep');
    await assert.rejects(() => atomicWriteJson(asDir, { a: 1 }), (err) => {
      assert.ok(err instanceof AtomicWriteError, '必须是规范 AtomicWriteError');
      assert.ok(['EISDIR', 'EPERM', 'EACCES', 'ENOTEMPTY', 'EEXIST'].includes(err.code), `意外的 errno：${err.code}`);
      return true;
    });
    assert.equal(await fs.readFile(sentinel, 'utf8'), 'keep', '目录冲突后必须保留哨兵文件');
    assert.deepEqual(await tempResidue(dir), [], '失败路径不允许残留临时文件');
  });

  // 故障三：LocalExecutor 捕获渲染故障，在可写 runDir 完整落盘 runs/<runId>/repro/。
  await t.test('LocalExecutor 故障后在可写 runDir 完整落盘 repro/', async (st) => {
    const { dir } = await tmp(st);
    const outDir = path.join(dir, 'out');
    const logs = [];
    const logger = createLogger({ sink: { write(line) { logs.push(JSON.parse(line)); } } });
    const backends = new Map([['page', { deviceClass: 'cpu', async open() { throw new Error('注入的渲染故障'); } }]]);
    const executor = createLocalExecutor({ backends, concurrency: 2, logger });
    const plan = { id: 'plan_chaos', lockHash: null, shots: [{ id: 's01', in: 0, out: 4, backend: 'page' }] };

    const started = Date.now();
    await assert.rejects(() => executor.execute(plan, { outDir }), /注入的渲染故障/);
    const elapsed = Date.now() - started;
    assert.ok(elapsed < WALL_CLOCK_MS, `LocalExecutor 故障降级应在 ${WALL_CLOCK_MS}ms 内完成，实际 ${elapsed}ms`);

    const runs = await fs.readdir(path.join(outDir, 'runs'));
    assert.equal(runs.length, 1, '一次失败的执行恰好留下一个 run');
    const reproDir = path.join(outDir, 'runs', runs[0], 'repro');
    assert.deepEqual((await fs.readdir(reproDir)).sort(), ['env.json', 'ir.json', 'lock.json', 'repro.sh', 'stderr.tail', 'trace.ndjson']);
    const script = await fs.readFile(path.join(reproDir, 'repro.sh'), 'utf8');
    assert.match(script, /^#!\/bin\/sh\n/);
    assert.match(script, /exec 'node' 'core\/jobs\/local-executor\.mjs' '--run-id' '/);
    assert.equal(logs.some((entry) => entry.code === 'REPRO_BUNDLE_FAILED'), false, '可写 runDir 不应触发 REPRO_BUNDLE_FAILED');
    assert.deepEqual(await tempResidue(outDir), []);
  });

  // 故障四：全平台实证 LocalExecutor 面对不可写 runs 路径（预先建为普通文件）时的真实降级：
  // writeReproBundle 失败后记录 REPRO_BUNDLE_FAILED，且原始渲染错误原样传播绝不被吞没。
  await t.test('全平台 LocalExecutor 不可写 runs 降级：记录 REPRO_BUNDLE_FAILED 且原错误不被吞没', async (st) => {
    const { dir } = await tmp(st);
    const outDir = path.join(dir, 'out-unwritable-runs');
    await fs.mkdir(outDir, { recursive: true });
    const runsBlocker = path.join(outDir, 'runs');
    await fs.writeFile(runsBlocker, 'blocker-file');

    const logs = [];
    const logger = createLogger({ sink: { write(line) { logs.push(JSON.parse(line)); } } });
    const rootCause = Object.assign(new Error('注入的渲染原错误'), { code: 'INJECTED_RENDER_FAULT' });
    const backends = new Map([['page', { deviceClass: 'cpu', async open() { throw rootCause; } }]]);
    const executor = createLocalExecutor({ backends, concurrency: 1, logger });
    const plan = { id: 'plan_unwritable_runs', lockHash: null, shots: [{ id: 's01', in: 0, out: 4, backend: 'page' }] };

    const started = Date.now();
    await assert.rejects(() => executor.execute(plan, { outDir }), (err) => err === rootCause);
    const elapsed = Date.now() - started;
    assert.ok(elapsed < WALL_CLOCK_MS, `不可写 runs 降级应在 ${WALL_CLOCK_MS}ms 内完成，实际 ${elapsed}ms`);

    const reproFailed = logs.find((entry) => entry.level === 'error' && entry.stage === 'jobs' && entry.code === 'REPRO_BUNDLE_FAILED');
    assert.ok(reproFailed, `writeReproBundle 失败时必须记录 REPRO_BUNDLE_FAILED，实际日志：${JSON.stringify(logs)}`);
    assert.ok(logs.some((entry) => entry.level === 'error' && entry.code === 'INJECTED_RENDER_FAULT'), '原始渲染故障必须同样记录到结构化日志');
    assert.equal(await fs.readFile(runsBlocker, 'utf8'), 'blocker-file', '占位的 runs 普通文件不得被覆盖或破坏');
    assert.deepEqual(await tempResidue(outDir), [], '降级路径不允许残留临时文件');
  });
});
}
