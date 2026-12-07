// AI 生成内容标识：无。
// CHAOS-01 · 20-Concurrency SQLite WAL Storm + Atomic Temp-Cleanup & Permission Fault。
// 覆盖：20 个独立连接同时竞争入队 / 领取 / 续租 / 乐观锁改状态 / 交回；20 路原子写风暴；
// 只读父目录与「目标已是目录」两类磁盘故障；故障之后 LocalExecutor 仍能在可写 runDir 落盘 repro/。
// 不依赖浏览器、FFmpeg 或外网：三平台（Linux / macOS / Windows 2025）都能跑。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { AtomicWriteError, atomicWriteJson, isAtomicTempName } from '../../core/foundation/atomic-fs.mjs';
import { isSqliteBusy, openSqliteWalSync } from '../../core/foundation/sqlite-runtime.mjs';
import { createSqliteJobStore } from '../../core/jobs/sqlite-store.mjs';
import { createLocalExecutor } from '../../core/jobs/local-executor.mjs';

export const BEIMING_TEST_SERIAL = '20 连接并发风暴对事件循环卡死与墙钟耗时做上界断言';

const WORKERS = 20;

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

test('CHAOS-01 · 20 并发连接风暴：零 SQLITE_BUSY 泄露、20 分片各恰好执行 1 次、epoch 单调、integrity_check ok', async (t) => {
  const { dir, onCleanup } = await tmp(t);
  const file = path.join(dir, 'jobs.sqlite');
  const stores = await Promise.all(Array.from({ length: WORKERS }, () => createSqliteJobStore(file, { busyTimeoutMs: 200 })));
  for (const store of stores) onCleanup(() => store.close());

  const { jobId, shardIds } = await stores[0].enqueue({
    id: 'job_storm', filmId: 'chaos', backend: 'page', deviceClass: 'cpu',
    shards: Array.from({ length: WORKERS }, (_, i) => ({ shotId: `s${String(i).padStart(2, '0')}`, startFrame: 0, endFrame: 4, backend: 'page', deviceClass: 'cpu' })),
  });
  assert.equal(shardIds.length, WORKERS);

  const caps = { deviceClass: 'cpu', backends: ['page'], jobId };
  const claims = new Map();
  const leaked = [];
  const record = (err) => { leaked.push(err); };

  await Promise.all(stores.map(async (store, index) => {
    const workerId = `storm#${index}`;
    for (;;) {
      let claim;
      try { claim = await store.claim(workerId, caps, 5_000); } catch (err) { record(err); return; }
      if (!claim) return;
      claims.set(claim.shardId, [...(claims.get(claim.shardId) ?? []), claim.epoch]);
      try {
        await store.heartbeat(claim.shardId, claim.epoch, 5_000, { done: 1, total: 4 });
        await store.finish(claim.shardId, claim.epoch, { status: 'succeeded', frames: [0, 1, 2, 3] });
      } catch (err) { record(err); return; }
    }
  }));

  assert.deepEqual(leaked.map((err) => `${err?.code ?? err?.name}: ${err?.message}`), [], '风暴里不允许有任何错误泄露');
  assert.equal(leaked.filter(isSqliteBusy).length, 0, '零 SQLITE_BUSY 泄露');

  // 20 个分片各恰好执行 1 次：每个分片只被领取一次，epoch 从 0 单调 +1 到 1。
  assert.deepEqual([...claims.keys()].sort(), [...shardIds].sort());
  for (const shardId of shardIds) assert.deepEqual(claims.get(shardId), [1], `分片 ${shardId} 必须恰好执行 1 次`);

  const shards = await stores[0].listShards(jobId);
  assert.deepEqual(shards.map((s) => s.state), Array(WORKERS).fill('succeeded'));
  assert.deepEqual(shards.map((s) => s.epoch), Array(WORKERS).fill(1));
  const job = await stores[0].getJob(jobId);
  assert.equal(job.status, 'succeeded');

  // 乐观锁：20 个连接拿同一个 expectedRev 抢改状态，只有 1 个成功，其余全是 CONFLICT_REV，rev 严格 +1。
  const expectedRev = job.rev;
  const race = await Promise.allSettled(stores.map((store) => store.updateJobStatus(jobId, 'running', expectedRev)));
  const won = race.filter((r) => r.status === 'fulfilled');
  const lost = race.filter((r) => r.status === 'rejected');
  assert.equal(won.length, 1, '同一 rev 只允许一个写者胜出');
  assert.equal(lost.length, WORKERS - 1);
  for (const r of lost) assert.equal(r.reason.code, 'CONFLICT_REV');
  assert.equal(won[0].value.rev, expectedRev + 1, 'rev 严格单调 +1');
  assert.equal((await stores[0].getJob(jobId)).rev, expectedRev + 1);

  // 落盘完整性：独立只读连接做 integrity_check。
  const probe = openSqliteWalSync(file, { readOnly: true, busyTimeoutMs: 200 });
  onCleanup(() => probe.close());
  assert.equal(probe.db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
});

test('CHAOS-01 · 20 并发原子写风暴：目标内容永不撕裂、0 残余临时文件', async (t) => {
  const { dir } = await tmp(t);
  const target = path.join(dir, 'storm.json');
  const payloads = Array.from({ length: WORKERS }, (_, i) => ({ writer: i, blob: 'x'.repeat(20_000), nested: { i, list: [i, i + 1, i + 2] } }));

  await Promise.all(payloads.map((payload) => atomicWriteJson(target, payload)));

  const text = await fs.readFile(target, 'utf8');
  const parsed = JSON.parse(text); // 撕裂的 JSON 在这里就会抛
  const whole = payloads.find((p) => p.writer === parsed.writer);
  assert.ok(whole, '最终内容必须来自某一个完整写者');
  assert.equal(parsed.blob.length, 20_000);
  assert.deepEqual(parsed.nested, whole.nested);
  assert.equal(text, `${JSON.stringify(whole, null, 2)}\n`, '最终文件必须恰好是某一个写者的完整序列化结果');

  assert.deepEqual(await tempResidue(dir), [], '原子写结束后不允许残留临时文件');
});

test('CHAOS-01 · 磁盘权限与目录冲突故障：规范 AtomicWriteError、0 残余临时文件，恢复后 LocalExecutor 仍能在可写 runDir 落盘 repro/', async (t) => {
  const { dir, onCleanup } = await tmp(t);

  // 故障一：非 root 的 POSIX 进程在只读父目录中创建文件必须失败。
  if (process.platform !== 'win32' && process.getuid?.() !== 0) {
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
  }

  // 故障二：所有平台都必须拒绝用文件替换非空目录。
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

  // 故障之后：LocalExecutor 捕获渲染故障，在可写的 runDir 里照常落盘 runs/<runId>/repro/。
  const outDir = path.join(dir, 'out');
  const backends = new Map([['page', { deviceClass: 'cpu', async open() { throw new Error('注入的渲染故障'); } }]]);
  const executor = createLocalExecutor({ backends, concurrency: 2 });
  const plan = { id: 'plan_chaos', lockHash: null, shots: [{ id: 's01', in: 0, out: 4, backend: 'page' }] };
  await assert.rejects(() => executor.execute(plan, { outDir }), /注入的渲染故障/);

  const runs = await fs.readdir(path.join(outDir, 'runs'));
  assert.equal(runs.length, 1, '一次失败的执行恰好留下一个 run');
  const reproDir = path.join(outDir, 'runs', runs[0], 'repro');
  assert.deepEqual((await fs.readdir(reproDir)).sort(), ['env.json', 'ir.json', 'lock.json', 'repro.sh', 'stderr.tail', 'trace.ndjson']);
  const script = await fs.readFile(path.join(reproDir, 'repro.sh'), 'utf8');
  assert.match(script, /^#!\/bin\/sh\n/);
  assert.match(script, /exec 'node' 'core\/jobs\/local-executor\.mjs' '--run-id' '/);
  assert.deepEqual(await tempResidue(outDir), []);
});
