// AI 生成内容标识：无。
// core/foundation/sqlite-runtime.mjs 的单元测试：WAL 与 PRAGMA、并发事务、回滚、子进程 stdout 纯净（无 ExperimentalWarning）。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { promisify } from 'node:util';
import { performance } from 'node:perf_hooks';
import { MessageChannel, Worker } from 'node:worker_threads';
import {
  BUSY_TIMEOUT_MS, SYNC_TX_TIMEOUT_MS, SqliteRuntimeError, importSqlite, isSqliteBusy,
  openSqliteWal, openSqliteWalSync, withSqliteBusyRetrySync, withSqliteTx, withSqliteTxSync,
} from './index.mjs';

const ENTRY = new URL('./index.mjs', import.meta.url).href;
const execFileAsync = promisify(execFile);

const P2_ITEMS = ['BE279-P2-2', 'P2-275-1', 'P2-275-2', 'P2-275-3', 'BE293-P2-1'];
const NAME_FILTERED = [...process.execArgv, ...process.argv.slice(2)].some(a => /^--test-(?:name-pattern|skip-pattern|only)(?:=|$)/.test(a));
const p2Seen = new Set();
const markP2 = id => p2Seen.add(id);

test.after(() => {
  console.log(`# p2_items_verified=${p2Seen.size}/${P2_ITEMS.length} scope=sqlite-runtime${NAME_FILTERED ? ' name-filtered，未判定' : ''} (${P2_ITEMS.join(' ')})`);
  if (!NAME_FILTERED) assert.deepEqual(P2_ITEMS.filter(id => !p2Seen.has(id)), []);
});
test('同步 WAL 连接应用 busy_timeout，关闭可重开', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sync-wal-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const { db, close } = openSqliteWalSync(path.join(dir, 'state'), { busyTimeoutMs: 321 });
  try {
    assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
    assert.equal(db.prepare('PRAGMA busy_timeout').get().timeout, 321);
  } finally { close(); }
});
test('异步加载期间宿主更换 emitWarning，加载完成后仍保留它', async () => {
  const script = `const { importSqlite } = await import(process.argv[1]);
    const pending = importSqlite();
    const host = () => {};
    process.emitWarning = host;
    await pending;
    if (process.emitWarning !== host) process.exitCode = 1;`;
  await execFileAsync(process.execPath, ['--input-type=module', '-e', script, ENTRY]);
});

test('事务内注册的定时器在提交后可以发起新事务', async (t) => {
  const handle = await openSqliteWal(':memory:');
  t.after(() => handle.close());
  let later;
  await withSqliteTx(handle.db, () => {
    later = new Promise((resolve, reject) => {
      setTimeout(() => withSqliteTx(handle.db, () => 'committed').then(resolve, reject), 0);
    });
  });
  assert.equal(await later, 'committed');
});

async function tmp(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bm-sqlite-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

test('打开文件数据库：WAL 日志、busy_timeout = 5000、synchronous = NORMAL', async (t) => {
  const dir = await tmp(t);
  const handle = await openSqliteWal(path.join(dir, 'jobs.sqlite'));
  const pragma = (name) => Object.values(handle.db.prepare(`PRAGMA ${name}`).get())[0];
  assert.equal(String(pragma('journal_mode')).toLowerCase(), 'wal');
  assert.equal(pragma('busy_timeout'), BUSY_TIMEOUT_MS);
  assert.equal(pragma('synchronous'), 1);
  await handle.close();
  assert.ok((await fs.readdir(dir)).includes('jobs.sqlite'));
});

test('同一个连接上 20 个并发事务全部提交，计数恰好加 20，结果有序不丢', async (t) => {
  const dir = await tmp(t);
  const handle = await openSqliteWal(path.join(dir, 'jobs.sqlite'));
  handle.db.exec('CREATE TABLE counter (id INTEGER PRIMARY KEY, n INTEGER NOT NULL); CREATE TABLE log (id INTEGER PRIMARY KEY, who TEXT NOT NULL); INSERT INTO counter VALUES (1, 0)');
  const order = [];
  await Promise.all(Array.from({ length: 20 }, (_, i) => withSqliteTx(handle.db, (db) => {
    const n = db.prepare('SELECT n FROM counter WHERE id = 1').get().n;
    order.push(i);
    db.prepare('UPDATE counter SET n = ? WHERE id = 1').run(n + 1);
    db.prepare('INSERT INTO log (who) VALUES (?)').run(`writer-${i}`);
  })));
  assert.equal(handle.db.prepare('SELECT n FROM counter WHERE id = 1').get().n, 20);
  assert.equal(handle.db.prepare('SELECT COUNT(*) AS c FROM log').get().c, 20);
  assert.equal(order.length, 20);
  await handle.close();
});

test('事务里抛错：回滚，原错误原样抛出，数据库内容不变；回滚后连接还能继续用', async (t) => {
  const dir = await tmp(t);
  const handle = await openSqliteWal(path.join(dir, 'jobs.sqlite'));
  handle.db.exec('CREATE TABLE t (v TEXT NOT NULL)');
  const boom = new Error('render failed inside tx');
  await assert.rejects(withSqliteTx(handle.db, (db) => { db.prepare('INSERT INTO t VALUES (?)').run('half'); throw boom; }), (err) => err === boom);
  assert.equal(handle.db.prepare('SELECT COUNT(*) AS c FROM t').get().c, 0);
  assert.equal(await withSqliteTx(handle.db, (db) => db.prepare('INSERT INTO t VALUES (?)').run('whole').changes), 1);
  assert.equal(handle.db.prepare('SELECT v FROM t').get().v, 'whole');
  await handle.close();
});

test('同一个连接的事务里再嵌套 withSqliteTx 立刻报 SQLITE_TX_NESTED，不会静默排到外层之后', async (t) => {
  const dir = await tmp(t);
  const handle = await openSqliteWal(path.join(dir, 'jobs.sqlite'));
  handle.db.exec('CREATE TABLE t (v TEXT)');
  await assert.rejects(withSqliteTx(handle.db, async () => withSqliteTx(handle.db, () => 1)), (err) => {
    assert.ok(err instanceof SqliteRuntimeError);
    assert.equal(err.code, 'SQLITE_TX_NESTED');
    return true;
  });
  // 外层事务已经回滚，连接恢复可用
  assert.equal(await withSqliteTx(handle.db, () => 'recovered'), 'recovered');
  await handle.close();
  await assert.rejects(withSqliteTx({}, () => 1), TypeError);
});

test('跨两个连接嵌套后回到原连接仍立即拒绝，不会排队死锁', async (t) => {
  const dir = await tmp(t);
  const a = await openSqliteWal(path.join(dir, 'a.sqlite'));
  const b = await openSqliteWal(path.join(dir, 'b.sqlite'));
  await assert.rejects(withSqliteTx(a.db, () => withSqliteTx(b.db, () => withSqliteTx(a.db, () => 1))), (err) => {
    assert.equal(err.code, 'SQLITE_TX_NESTED');
    return true;
  });
  assert.equal(await withSqliteTx(a.db, () => 'recovered'), 'recovered');
  await a.close();
  await b.close();
  for (const retries of [-1, 1.5, NaN, Infinity, '2']) {
    await assert.rejects(withSqliteTx({ exec() {} }, () => 1, { retries }), RangeError);
  }
});

test('回滚失败不掩盖事务原错误，扩展错误码也按低 8 位识别 BUSY/LOCKED', async () => {
  const original = new Error('original transaction failure');
  const rollback = new Error('rollback failed');
  const db = { exec(sql) { if (sql === 'ROLLBACK') throw rollback; } };
  await assert.rejects(withSqliteTx(db, () => { throw original; }), (err) => {
    assert.equal(err, original);
    assert.equal(err.rollbackError, rollback);
    return true;
  });
  assert.equal(isSqliteBusy({ errcode: 0x100 | 5 }), true);
  assert.equal(isSqliteBusy({ errCode: 0x200 | 6 }), true);
  assert.equal(isSqliteBusy({ errcode: 0x100 | 1 }), false);
});

// 子进程脚本：用给定的 Node 可执行文件重新打开同一个数据库文件，各做 10 次自增，然后退出。
const CHILD = `
const { openSqliteWal, withSqliteTx } = await import(process.argv[2]);
const handle = await openSqliteWal(process.argv[3]);
for (let i = 0; i < 10; i++) await withSqliteTx(handle.db, (db) => db.prepare('UPDATE counter SET n = n + 1 WHERE id = 1').run());
await handle.close();
process.stdout.write('done');
`;

test('多个进程同时写同一个 WAL 数据库：每个事务都落盘，总数正确，完整性检查通过', async (t) => {
  const dir = await tmp(t);
  const file = path.join(dir, 'shared.sqlite');
  const setup = await openSqliteWal(file);
  setup.db.exec('CREATE TABLE counter (id INTEGER PRIMARY KEY, n INTEGER NOT NULL); INSERT INTO counter VALUES (1, 0)');
  await setup.close();
  const script = path.join(dir, 'child.mjs');
  await fs.writeFile(script, CHILD);
  const workers = Array.from({ length: 4 }, async () => {
    try {
      return await execFileAsync(process.execPath, [script, ENTRY, file], { encoding: 'utf8' });
    } catch (err) {
      throw new Error(`子进程失败：${err.message}\n${err.stderr}`, { cause: err });
    }
  });
  const results = await Promise.all(workers);
  assert.deepEqual(results.map((r) => r.stdout), ['done', 'done', 'done', 'done']);
  const check = await openSqliteWal(file);
  assert.equal(check.db.prepare('SELECT n FROM counter WHERE id = 1').get().n, 40);
  assert.equal(check.db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  await check.close();
});

// 验证子进程 stdout 纯净：在当前 Node 与环境变量 BM_TEST_NODE_EXTRA 指定的其他 Node 版本上各跑一遍。
// 环境变量里放路径分隔符隔开的 node 可执行文件；平时不设，就只测当前 Node。
const nodeBinaries = [process.execPath, ...(process.env.BM_TEST_NODE_EXTRA ?? '').split(path.delimiter).filter(Boolean)];

test('子进程里用 node:sqlite：stdout 只有程序自己写的内容，stderr 没有 ExperimentalWarning', async (t) => {
  const dir = await tmp(t);
  const script = path.join(dir, 'open.mjs');
  await fs.writeFile(script, `
const { openSqliteWal } = await import(process.argv[2]);
const handle = await openSqliteWal(process.argv[3]);
process.stdout.write(JSON.stringify({ journal: handle.db.prepare('PRAGMA journal_mode').get().journal_mode }) + '\\n');
await handle.close();
`);
  for (const node of nodeBinaries) {
    let stdout;
    let stderr;
    try {
      ({ stdout, stderr } = await execFileAsync(node, [script, ENTRY, path.join(dir, `p-${path.basename(path.dirname(node))}.sqlite`)], { encoding: 'utf8' }));
    } catch (err) {
      throw new Error(`${node} 运行失败：${err.message}\n${err.stderr}`, { cause: err });
    }
    assert.equal(stdout, '{"journal":"wal"}\n', `${node} 的 stdout`);
    assert.equal(stderr, '', `${node} 的 stderr`);
  }
});

test('readOnly 关闭不做 WAL checkpoint；checkpoint 失败也始终在 finally 关闭数据库', async (t) => {
  const dir = await tmp(t);
  const file = path.join(dir, 'jobs.sqlite');
  const setup = await openSqliteWal(file);
  await setup.close();
  const readonly = await openSqliteWal(file, { readOnly: true });
  const readonlyExec = readonly.db.exec.bind(readonly.db);
  readonly.db.exec = (sql) => {
    assert.ok(!String(sql).includes('wal_checkpoint'), 'readOnly 不应 checkpoint');
    return readonlyExec(sql);
  };
  await readonly.close();
  const writable = await openSqliteWal(file);
  const checkpointError = new Error('checkpoint failed');
  let closed = false;
  writable.db.exec = (sql) => { if (String(sql).includes('wal_checkpoint')) throw checkpointError; };
  const originalClose = writable.db.close.bind(writable.db);
  writable.db.close = () => { closed = true; return originalClose(); };
  await assert.rejects(writable.close(), (err) => err === checkpointError);
  assert.equal(closed, true);
});

test('importSqlite 返回 DatabaseSync；内存数据库同样可以配合事务助手使用', async () => {
  assert.equal(typeof (await importSqlite()).DatabaseSync, 'function');
  const handle = await openSqliteWal(':memory:');
  assert.equal(await withSqliteTx(handle.db, (db) => { db.exec('CREATE TABLE t (v TEXT)'); return db.prepare('SELECT 1 AS one').get().one; }), 1);
  await handle.close();
});

test('并发 importSqlite 共享加载且严格恢复 emitWarning，只吞 ExperimentalWarning', async (t) => {
  const dir = await tmp(t);
  const script = path.join(dir, 'warning-race.mjs');
  await fs.writeFile(script, `
const seen = [];
const spy = function (warning, ...rest) { seen.push([typeof warning === 'string' ? warning : warning?.message, ...rest, warning?.name]); };
process.emitWarning = spy;
const { importSqlite } = await import(process.argv[2]);
const before = process.emitWarning;
const loading = Promise.all([importSqlite(), importSqlite()]);
process.emitWarning('SQLite is an experimental feature', 'DeprecationWarning');
const deprecation = new Error('SQLite is an experimental feature');
deprecation.name = 'DeprecationWarning';
process.emitWarning(deprecation);
process.emitWarning('deprecation sentinel', { type: 'DeprecationWarning' });
process.emitWarning('SQLite is an experimental feature', 'ExperimentalWarning');
const [a, b] = await loading;
process.stdout.write(JSON.stringify({ same: a === b, restored: process.emitWarning === before, seen }));
`);
  const { stdout, stderr } = await execFileAsync(process.execPath, [script, ENTRY], { encoding: 'utf8' });
  assert.equal(stderr, '');
  const result = JSON.parse(stdout);
  assert.equal(result.same, true);
  assert.equal(result.restored, true, '并发加载后 process.emitWarning 必须恢复调用前的原引用');
  assert.equal(result.seen.filter(([text, type]) => text === 'SQLite is an experimental feature' && type === 'DeprecationWarning').length, 2);
  assert.ok(result.seen.some(([text, options]) => text === 'deprecation sentinel' && options?.type === 'DeprecationWarning'));
  assert.ok(!result.seen.some(([, type]) => type === 'ExperimentalWarning'));
});

test('withSqliteTxSync 基础提交、onRollback 回滚、保留 rollbackError、禁嵌套与禁返回 Promise', async (t) => {
  assert.ok(Number.isSafeInteger(SYNC_TX_TIMEOUT_MS) && SYNC_TX_TIMEOUT_MS >= BUSY_TIMEOUT_MS);
  const dir = await tmp(t);
  const { db, close } = openSqliteWalSync(path.join(dir, 'sync-tx.sqlite'), { busyTimeoutMs: 321 });
  try {
    db.exec('CREATE TABLE t (v TEXT NOT NULL)');

    assert.equal(withSqliteTxSync(db, (conn) => {
      conn.prepare('INSERT INTO t VALUES (?)').run('ok');
      return 'committed';
    }), 'committed');
    assert.equal(db.prepare('SELECT v FROM t').get().v, 'ok');
    assert.equal(db.prepare('PRAGMA busy_timeout').get().timeout, 321);

    const boom = new Error('business failure');
    const seenRollback = [];
    let attempts = 0;
    assert.throws(() => withSqliteTxSync(db, (conn) => {
      attempts += 1;
      conn.prepare('INSERT INTO t VALUES (?)').run('rolled-back');
      throw boom;
    }, { onRollback: (err) => seenRollback.push(err) }), (err) => err === boom);
    assert.equal(attempts, 1, '非锁错误严禁重试');
    assert.deepEqual(seenRollback, [boom]);
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM t').get().c, 1);
    assert.equal(db.prepare('PRAGMA busy_timeout').get().timeout, 321);

    assert.throws(() => withSqliteTxSync(db, () => withSqliteTxSync(db, () => 1)), (err) => {
      assert.ok(err instanceof SqliteRuntimeError);
      assert.equal(err.code, 'SQLITE_TX_NESTED');
      return true;
    });
    assert.equal(withSqliteTxSync(db, () => 'after-nested'), 'after-nested');

    assert.throws(() => withSqliteTxSync(db, (conn) => {
      conn.prepare('INSERT INTO t VALUES (?)').run('async-leak');
      return Promise.resolve('nope');
    }), TypeError);
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM t').get().c, 1);

    const original = new Error('tx boom');
    const hookErr = new Error('mirror restore failed');
    const rollbackErr = new Error('rollback failed');
    const mockDb = { exec(sql) { if (sql === 'ROLLBACK') throw rollbackErr; } };
    assert.throws(() => withSqliteTxSync(mockDb, () => { throw original; }, {
      onRollback: () => { throw hookErr; },
    }), (err) => err === original && err.rollbackError === hookErr);

    const original2 = new Error('tx boom 2');
    assert.throws(() => withSqliteTxSync(mockDb, () => { throw original2; }), (err) => err === original2 && err.rollbackError === rollbackErr);

    assert.throws(() => withSqliteTxSync({}, () => 1), TypeError);
    assert.throws(() => withSqliteTxSync(db, 'not-a-fn'), TypeError);
    assert.throws(() => withSqliteTxSync(db, () => 1, { onRollback: 'bad' }), TypeError);
    for (const bad of [-1, 1.5, NaN, Infinity, '2']) {
      assert.throws(() => withSqliteTxSync(db, () => 1, { retries: bad }), RangeError);
      assert.throws(() => withSqliteTxSync(db, () => 1, { timeoutMs: bad }), RangeError);
      assert.throws(() => withSqliteBusyRetrySync(db, () => 1, { retries: bad }), RangeError);
      assert.throws(() => withSqliteBusyRetrySync(db, () => 1, { timeoutMs: bad }), RangeError);
    }
  } finally { close(); }
});

test('withSqliteTxSync 与 withSqliteBusyRetrySync 仅重试 SQLITE_BUSY/LOCKED 并在预算内终止', () => {
  const makeBusy = (code = 5) => Object.assign(new Error('database is locked'), { errcode: code });
  let beginCalls = 0;
  let commitCalls = 0;
  const dbBeginRetry = {
    exec(sql) {
      if (sql === 'BEGIN IMMEDIATE') {
        beginCalls += 1;
        if (beginCalls <= 3) throw makeBusy(5);
      }
      if (sql === 'COMMIT') commitCalls += 1;
    },
  };
  assert.equal(withSqliteTxSync(dbBeginRetry, () => 'ok', { retries: 3 }), 'ok');
  assert.equal(beginCalls, 4);
  assert.equal(commitCalls, 1);

  let commitAttempts = 0;
  let rollbacks = 0;
  let hookCalls = 0;
  const dbCommitRetry = {
    exec(sql) {
      if (sql === 'COMMIT') {
        commitAttempts += 1;
        if (commitAttempts === 1) throw makeBusy(5);
      }
      if (sql === 'ROLLBACK') rollbacks += 1;
    },
  };
  assert.equal(withSqliteTxSync(dbCommitRetry, () => 'retried', {
    retries: 2,
    onRollback: () => { hookCalls += 1; },
  }), 'retried');
  assert.equal(commitAttempts, 2);
  assert.equal(rollbacks, 1);
  assert.equal(hookCalls, 1);

  let alwaysBusyCalls = 0;
  const alwaysBusyDb = {
    exec(sql) {
      if (sql === 'BEGIN IMMEDIATE') {
        alwaysBusyCalls += 1;
        throw makeBusy(5);
      }
    },
  };
  assert.throws(() => withSqliteTxSync(alwaysBusyDb, () => 'never', { retries: 2 }), (err) => isSqliteBusy(err));
  assert.equal(alwaysBusyCalls, 3);

  alwaysBusyCalls = 0;
  assert.throws(() => withSqliteTxSync(alwaysBusyDb, () => 'never', { retries: 0 }), (err) => isSqliteBusy(err));
  assert.equal(alwaysBusyCalls, 1);

  let readAttempts = 0;
  assert.equal(withSqliteBusyRetrySync({ exec() {} }, () => {
    readAttempts += 1;
    if (readAttempts <= 2) throw makeBusy(6);
    return 'read-ok';
  }, { retries: 3 }), 'read-ok');
  assert.equal(readAttempts, 3);

  let nonBusyAttempts = 0;
  const ioErr = new Error('disk io error');
  assert.throws(() => withSqliteBusyRetrySync({ exec() {} }, () => {
    nonBusyAttempts += 1;
    throw ioErr;
  }, { retries: 3 }), (err) => err === ioErr);
  assert.equal(nonBusyAttempts, 1);
});

test('withSqliteTxSync 跨线程写锁竞争：短切片消化 SQLITE_BUSY 且耗尽预算明确失败并恢复 busy_timeout', async (t) => {
  const dir = await tmp(t);
  const file = path.join(dir, 'sync-contention.sqlite');
  const setup = openSqliteWalSync(file, { busyTimeoutMs: 432 });
  setup.db.exec('CREATE TABLE log (id INTEGER PRIMARY KEY AUTOINCREMENT, who TEXT NOT NULL)');
  setup.close();

  const workerScript = `
    import { workerData } from 'node:worker_threads';
    import { once } from 'node:events';
    import { isSqliteBusy, openSqliteWalSync, withSqliteTxSync } from ${JSON.stringify(ENTRY)};
    const { file, timeoutMs, who, port } = workerData;
    const { db, close } = openSqliteWalSync(file, { busyTimeoutMs: 432 });
    try {
      port.postMessage('ready');
      await once(port, 'message');
      const started = performance.now();
      port.postMessage('engaging');
      try {
        withSqliteTxSync(db, (conn) => {
          conn.prepare('INSERT INTO log (who) VALUES (?)').run(who);
        }, { timeoutMs });
        port.postMessage({
          ok: true,
          elapsed: performance.now() - started,
          restoredTimeout: db.prepare('PRAGMA busy_timeout').get().timeout,
        });
      } catch (err) {
        port.postMessage({
          ok: false,
          busy: isSqliteBusy(err),
          elapsed: performance.now() - started,
          restoredTimeout: db.prepare('PRAGMA busy_timeout').get().timeout,
          message: err.message,
        });
      }
    } finally {
      close();
      port.close();
    }
  `;

  async function runContendedWorker(timeoutMs, holdMs, who) {
    const { port1: port, port2 } = new MessageChannel();
    const worker = new Worker(workerScript, { eval: true, workerData: { file, timeoutMs, who, port: port2 }, transferList: [port2] });
    const failure = once(worker, 'error').then(([err]) => { throw err; });
    const receive = () => Promise.race([once(port, 'message'), failure]);
    const holder = openSqliteWalSync(file, { busyTimeoutMs: 500 });
    let holding = false;
    try {
      assert.equal((await receive())[0], 'ready');
      holder.db.exec('BEGIN IMMEDIATE');
      holding = true;
      port.postMessage('go');
      assert.equal((await receive())[0], 'engaging');
      const resultPromise = receive();
      await new Promise((resolve) => setTimeout(resolve, holdMs));
      holder.db.exec('COMMIT');
      holding = false;
      return (await resultPromise)[0];
    } finally {
      if (holding) holder.db.exec('ROLLBACK');
      holder.close();
      port.close();
      await worker.terminate();
    }
  }

  const okRes = await runContendedWorker(5_000, 140, 'waiter-ok');
  assert.equal(okRes.ok, true, `应在持锁释放后成功提交：${JSON.stringify(okRes)}`);
  assert.equal(okRes.restoredTimeout, 432);

  const timeoutRes = await runContendedWorker(60, 260, 'waiter-timeout');
  assert.equal(timeoutRes.ok, false, '超出预算应明确失败');
  assert.equal(timeoutRes.busy, true, `超时失败应为 SQLITE_BUSY：${JSON.stringify(timeoutRes)}`);
  assert.equal(timeoutRes.restoredTimeout, 432);
});

test('8 个 worker_threads 冷启动 openSqliteWalSync + withSqliteTxSync 并发自增零失败且库完整', async (t) => {
  const dir = await tmp(t);
  const file = path.join(dir, 'cold-start.sqlite');
  const script = `
    import { workerData } from 'node:worker_threads';
    import { once } from 'node:events';
    import { SYNC_TX_TIMEOUT_MS, openSqliteWalSync, withSqliteTxSync } from ${JSON.stringify(ENTRY)};
    const { file, count, port } = workerData;
    port.postMessage('ready');
    await once(port, 'message');
    for (let i = 0; i < count; i++) {
      const { db, close } = openSqliteWalSync(file, { busyTimeoutMs: SYNC_TX_TIMEOUT_MS });
      try {
        withSqliteTxSync(db, (conn) => {
          conn.exec('CREATE TABLE IF NOT EXISTS counter (id INTEGER PRIMARY KEY CHECK(id=1), n INTEGER NOT NULL)');
          conn.exec('INSERT OR IGNORE INTO counter VALUES (1, 0)');
          conn.exec('UPDATE counter SET n = n + 1 WHERE id = 1');
        }, { timeoutMs: SYNC_TX_TIMEOUT_MS });
      } finally { close(); }
    }
    port.postMessage('done');
    port.close();
  `;
  const workers = Array.from({ length: 8 }, () => {
    const { port1: port, port2 } = new MessageChannel();
    const worker = new Worker(script, { eval: true, workerData: { file, count: 10, port: port2 }, transferList: [port2] });
    const failure = once(worker, 'error').then(([err]) => { throw err; });
    return { port, worker, receive: () => Promise.race([once(port, 'message'), failure]) };
  });
  try {
    const ready = await Promise.all(workers.map((w) => w.receive()));
    assert.ok(ready.every(([m]) => m === 'ready'));
    const done = workers.map((w) => w.receive());
    for (const { port } of workers) port.postMessage('go');
    const results = await Promise.all(done);
    assert.ok(results.every(([m]) => m === 'done'));
  } finally {
    await Promise.all(workers.map(({ worker, port }) => { port.close(); return worker.terminate(); }));
  }
  const probe = openSqliteWalSync(file, { readOnly: true });
  try {
    assert.equal(probe.db.prepare('SELECT n FROM counter WHERE id = 1').get().n, 80);
    assert.equal(probe.db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  } finally { probe.close(); }
});

test('withSqliteTxSync 与 withSqliteBusyRetrySync 对 <1ms 瞬时 SQLITE_BUSY 走有界退避恢复、COMMIT 保预算、超限确定性 Fail-Closed', () => {
  const makeBusy = (code = 5) => Object.assign(new Error('database is locked'), {
    code: 'ERR_SQLITE_ERROR',
    errcode: code,
    errstr: 'database is locked',
  });

  // (a) BEGIN IMMEDIATE 遇到持续 20ms 的 <1ms 瞬时 SQLITE_BUSY（SQLite 跳过 busy handler）：退避恢复且还原 busy_timeout
  {
    let timeout = 5000;
    const releaseAt = performance.now() + 20;
    let beginCalls = 0;
    const db = {
      prepare(sql) {
        if (sql === 'PRAGMA busy_timeout') return { get: () => ({ timeout }) };
        throw new Error(`unexpected prepare: ${sql}`);
      },
      exec(sql) {
        const match = /^PRAGMA busy_timeout = (\d+)$/.exec(sql);
        if (match) { timeout = Number(match[1]); return; }
        if (sql === 'BEGIN IMMEDIATE') {
          beginCalls += 1;
          if (performance.now() < releaseAt) throw makeBusy(5);
        }
      },
    };
    const started = performance.now();
    assert.equal(withSqliteTxSync(db, () => 'recovered', { timeoutMs: 2000 }), 'recovered');
    assert.ok(beginCalls >= 2 && beginCalls <= 6, `应在有限退避后成功，实测 beginCalls=${beginCalls}`);
    assert.ok(performance.now() - started >= 18, '退避必须实际跨过瞬时锁窗口，不得 0ms 紧循环');
    assert.equal(timeout, 5000, '成功后必须恢复原 busy_timeout');
  }

  // (b) savedTimeout = 0 且显式给 timeoutMs：进入事务体与 COMMIT 不得提前降回 0，COMMIT 遇瞬时 SQLITE_BUSY 回滚退避后提交
  {
    let timeout = 0;
    let commitCalls = 0;
    let rollbacks = 0;
    let hookCalls = 0;
    const observedBodyTimeouts = [];
    const db = {
      prepare(sql) {
        if (sql === 'PRAGMA busy_timeout') return { get: () => ({ timeout }) };
        throw new Error(`unexpected prepare: ${sql}`);
      },
      exec(sql) {
        const match = /^PRAGMA busy_timeout = (\d+)$/.exec(sql);
        if (match) { timeout = Number(match[1]); return; }
        if (sql === 'COMMIT') {
          commitCalls += 1;
          if (commitCalls === 1) throw makeBusy(5);
        }
        if (sql === 'ROLLBACK') rollbacks += 1;
      },
    };
    const started = performance.now();
    const result = withSqliteTxSync(db, () => {
      observedBodyTimeouts.push(timeout);
      return 'committed-after-retry';
    }, { timeoutMs: 1000, retries: 3, onRollback: () => { hookCalls += 1; } });
    assert.equal(result, 'committed-after-retry');
    assert.equal(commitCalls, 2);
    assert.equal(rollbacks, 1);
    assert.equal(hookCalls, 1);
    assert.ok(observedBodyTimeouts.every((v) => v > 0), `事务体与 COMMIT 期间应保留剩余预算：${JSON.stringify(observedBodyTimeouts)}`);
    assert.ok(performance.now() - started >= 1, 'COMMIT 瞬时 SQLITE_BUSY 重试前须有退避');
    assert.equal(timeout, 0, '退出后必须恢复原 savedTimeout=0');
  }

  // (c) 持久 <1ms SQLITE_BUSY：严格按 retries 与 timeoutMs 有界 Fail-Closed（绝不死循环）且恢复 busy_timeout
  {
    let timeout = 1234;
    let calls = 0;
    const alwaysFastBusy = {
      prepare(sql) {
        if (sql === 'PRAGMA busy_timeout') return { get: () => ({ timeout }) };
        throw new Error(`unexpected prepare: ${sql}`);
      },
      exec(sql) {
        const match = /^PRAGMA busy_timeout = (\d+)$/.exec(sql);
        if (match) { timeout = Number(match[1]); return; }
        if (sql === 'BEGIN IMMEDIATE') {
          calls += 1;
          throw makeBusy(5);
        }
      },
    };
    const t0 = performance.now();
    assert.throws(() => withSqliteTxSync(alwaysFastBusy, () => 'never', { retries: 3, timeoutMs: 2000 }), (err) => isSqliteBusy(err));
    // 这里走真实时钟：机器每卡顿一次（单次尝试超过切片）按设计多试一次，次数只能定范围；精确次数由下一条测试用假时钟断言
    assert.ok(calls >= 4 && calls <= 8, `应在 retries+1 次（机器卡顿时略多）后 Fail-Closed，实测 calls=${calls}`);
    assert.ok(performance.now() - t0 >= 6, '3 次指数退避应至少覆盖 2+4+8ms 的下界区间');
    assert.equal(timeout, 1234);

    calls = 0;
    assert.throws(() => withSqliteTxSync(alwaysFastBusy, () => 'never', { retries: 0, timeoutMs: 2000 }), (err) => isSqliteBusy(err));
    assert.equal(calls, 1);
    assert.equal(timeout, 1234);
  }

  // (d) withSqliteBusyRetrySync：同样支持 <1ms 瞬时 SQLITE_BUSY 退避恢复与超限 Fail-Closed
  {
    let timeout = 777;
    const releaseAt = performance.now() + 15;
    let calls = 0;
    const db = {
      prepare(sql) {
        if (sql === 'PRAGMA busy_timeout') return { get: () => ({ timeout }) };
        throw new Error(`unexpected prepare: ${sql}`);
      },
      exec(sql) {
        const match = /^PRAGMA busy_timeout = (\d+)$/.exec(sql);
        if (match) timeout = Number(match[1]);
      },
    };
    assert.equal(withSqliteBusyRetrySync(db, () => {
      calls += 1;
      if (performance.now() < releaseAt) throw makeBusy(5);
      return 'read-recovered';
    }, { timeoutMs: 2000 }), 'read-recovered');
    assert.ok(calls >= 2 && calls <= 6);
    assert.equal(timeout, 777);

    let permanentCalls = 0;
    assert.throws(() => withSqliteBusyRetrySync(db, () => {
      permanentCalls += 1;
      throw makeBusy(5);
    }, { retries: 2, timeoutMs: 2000 }), (err) => isSqliteBusy(err));
    assert.ok(permanentCalls >= 3 && permanentCalls <= 7, `应在 retries+1 次（机器卡顿时略多）后 Fail-Closed，实测 permanentCalls=${permanentCalls}`);
    assert.equal(timeout, 777);
  }
});

test('withSqliteTxSync 小预算（timeoutMs=15）的 Fail-Closed 次数由假时钟确定，不依赖真实墙钟与 Windows 调度停顿', (t) => {
  const makeBusy = () => Object.assign(new Error('database is locked'), {
    code: 'ERR_SQLITE_ERROR', errcode: 5, errstr: 'database is locked',
  });
  let clock = 1_000;
  t.mock.method(performance, 'now', () => { clock += 0.01; return clock; });
  const run = (stallMs) => {
    let timeout = 1234;
    let calls = 0;
    const db = {
      prepare(sql) {
        if (sql === 'PRAGMA busy_timeout') return { get: () => ({ timeout }) };
        throw new Error(`unexpected prepare: ${sql}`);
      },
      exec(sql) {
        const match = /^PRAGMA busy_timeout = (\d+)$/.exec(sql);
        if (match) { timeout = Number(match[1]); return; }
        if (sql === 'BEGIN IMMEDIATE') { calls += 1; clock += stallMs; throw makeBusy(); }
      },
    };
    const fakeFrom = clock;
    assert.throws(() => withSqliteTxSync(db, () => 'never', { retries: 5, timeoutMs: 15 }), (err) => isSqliteBusy(err));
    assert.equal(timeout, 1234, '失败后必须恢复原 busy_timeout');
    return { calls, advancedMs: clock - fakeFrom };
  };

  // 无停顿：退避下界 2+4+8ms 后被 15ms 预算截断，必 < retries+1 次
  const quiet = run(0);
  assert.ok(quiet.calls >= 4 && quiet.calls < 6, `无停顿应被预算截断，实测 calls=${quiet.calls}`);

  // 每次尝试被 1.5ms 调度停顿（>= 1ms 切片，被视为已睡满切片、不走退避）：这是 CI 的 calls=6 场景；
  // 次数可超过 retries+1，但必须由 15ms 预算严格有界（不是死循环）
  const stalled = run(1.5);
  assert.ok(stalled.calls > 5, `停顿场景应暴露切片判定路径，实测 calls=${stalled.calls}`);
  assert.ok(stalled.calls <= Math.ceil(15 / 1.5) + 1, `必须被 timeoutMs 预算有界截断，实测 calls=${stalled.calls}`);
  assert.ok(stalled.advancedMs >= 15 && stalled.advancedMs < 15 + 1.6, `耗时应止于预算边界，实测 ${stalled.advancedMs.toFixed(2)}ms`);
});

test('Windows 调度抖动回归：>1ms 但小于 slice 的 SQLITE_BUSY 严禁重置 fastRetries，单次长停顿亦不归零', (t) => {
  const makeBusy = (code = 5) => Object.assign(new Error('database is locked'), {
    code: 'ERR_SQLITE_ERROR',
    errcode: code,
    errstr: 'database is locked',
  });
  let clock = 1_000;
  t.mock.method(performance, 'now', () => {
    clock += 0.01;
    return clock;
  });

  // (1) withSqliteTxSync：每次 BEGIN IMMEDIATE 抖动 2ms（>1ms 但远小于 slice>=4ms），必须精确在 retries+1 次后 Fail-Closed
  {
    let timeout = 1234;
    let calls = 0;
    const jitterDb = {
      prepare(sql) {
        if (sql === 'PRAGMA busy_timeout') return { get: () => ({ timeout }) };
        throw new Error(`unexpected prepare: ${sql}`);
      },
      exec(sql) {
        const match = /^PRAGMA busy_timeout = (\d+)$/.exec(sql);
        if (match) { timeout = Number(match[1]); return; }
        if (sql === 'BEGIN IMMEDIATE') {
          calls += 1;
          clock += 2;
          throw makeBusy(5);
        }
      },
    };
    const start = clock;
    assert.throws(() => withSqliteTxSync(jitterDb, () => 'never', { retries: 3, timeoutMs: 2000 }), (err) => isSqliteBusy(err));
    assert.equal(calls, 4, 'withSqliteTxSync 遭遇 2ms 调度抖动仍须精确在 retries+1 次后 Fail-Closed');
    assert.ok(clock - start >= 20, `3 次快退避加 4 次 2ms 抖动应 >= 20ms，实测 ${(clock - start).toFixed(2)}ms`);
    assert.equal(timeout, 1234);
  }

  // (2) withSqliteBusyRetrySync：每次回调抖动 2ms（>1ms 但远小于 slice>=4ms），必须精确在 retries+1 次后 Fail-Closed
  {
    let timeout = 777;
    let calls = 0;
    const db = {
      prepare(sql) {
        if (sql === 'PRAGMA busy_timeout') return { get: () => ({ timeout }) };
        throw new Error(`unexpected prepare: ${sql}`);
      },
      exec(sql) {
        const match = /^PRAGMA busy_timeout = (\d+)$/.exec(sql);
        if (match) timeout = Number(match[1]);
      },
    };
    assert.throws(() => withSqliteBusyRetrySync(db, () => {
      calls += 1;
      clock += 2;
      throw makeBusy(5);
    }, { retries: 3, timeoutMs: 2000 }), (err) => isSqliteBusy(err));
    assert.equal(calls, 4, 'withSqliteBusyRetrySync 遭遇 2ms 调度抖动仍须精确在 retries+1 次后 Fail-Closed');
    assert.equal(timeout, 777);
  }

  // (3) 单次偶发 20ms GC/VM 停顿（>= slice）不得把已累计 fastRetries 归零
  {
    let timeout = 1234;
    let calls = 0;
    const stallDb = {
      prepare(sql) {
        if (sql === 'PRAGMA busy_timeout') return { get: () => ({ timeout }) };
        throw new Error(`unexpected prepare: ${sql}`);
      },
      exec(sql) {
        const match = /^PRAGMA busy_timeout = (\d+)$/.exec(sql);
        if (match) { timeout = Number(match[1]); return; }
        if (sql === 'BEGIN IMMEDIATE') {
          calls += 1;
          clock += calls === 3 ? 20 : 2;
          throw makeBusy(5);
        }
      },
    };
    assert.throws(() => withSqliteTxSync(stallDb, () => 'never', { retries: 3, timeoutMs: 2000 }), (err) => isSqliteBusy(err));
    assert.equal(calls, 5, '第 3 次 20ms 长停顿不得重置已累计的 fastRetries=2，应在第 5 次 Fail-Closed');
    assert.equal(timeout, 1234);

    // 同侧覆盖 withSqliteBusyRetrySync：恢复 fastRetries = 0 变异时必红（calls 会膨胀到 7）
    let readTimeout = 777;
    let readCalls = 0;
    const readStallDb = {
      prepare(sql) {
        if (sql === 'PRAGMA busy_timeout') return { get: () => ({ timeout: readTimeout }) };
        throw new Error(`unexpected prepare: ${sql}`);
      },
      exec(sql) {
        const match = /^PRAGMA busy_timeout = (\d+)$/.exec(sql);
        if (match) readTimeout = Number(match[1]);
      },
    };
    assert.throws(() => withSqliteBusyRetrySync(readStallDb, () => {
      readCalls += 1;
      clock += readCalls === 3 ? 20 : 2;
      throw makeBusy(5);
    }, { retries: 3, timeoutMs: 2000 }), (err) => isSqliteBusy(err));
    assert.equal(readCalls, 5, 'withSqliteBusyRetrySync 第 3 次 20ms 长停顿不得重置 fastRetries=2，应在第 5 次 Fail-Closed');
    assert.equal(readTimeout, 777);
    markP2('BE279-P2-2');
  }

  // (4) txBodyRetries：COMMIT 遇 2ms 调度抖动（>1ms 但远小于 bodyTimeout）仍应触发有界退避并恢复 savedTimeout
  {
    let timeout = 0;
    let commitCalls = 0;
    let commit1At = 0;
    let retry2At = 0;
    const db = {
      prepare(sql) {
        if (sql === 'PRAGMA busy_timeout') return { get: () => ({ timeout }) };
        throw new Error(`unexpected prepare: ${sql}`);
      },
      exec(sql) {
        const match = /^PRAGMA busy_timeout = (\d+)$/.exec(sql);
        if (match) { timeout = Number(match[1]); return; }
        if (sql === 'COMMIT') {
          commitCalls += 1;
          if (commitCalls === 1) {
            commit1At = clock;
            clock += 2;
            throw makeBusy(5);
          }
        }
      },
    };
    const result = withSqliteTxSync(db, () => {
      if (commitCalls === 1) retry2At = clock;
      return 'ok';
    }, { retries: 3, timeoutMs: 1000 });
    assert.equal(result, 'ok');
    assert.equal(commitCalls, 2);
    assert.ok(retry2At - commit1At >= 3.8, `COMMIT 2ms 抖动失败后仍应执行 >=2ms 退避，实测 ${(retry2At - commit1At).toFixed(2)}ms`);
    assert.equal(timeout, 0);
  }
});

test('P2-275-1：COMMIT 成功后 restoreBusyTimeout 抛错不得误触发 onRollback/ROLLBACK 或重跑事务体', () => {
  const makeBusy = (code = 5) => Object.assign(new Error('database is locked'), {
    code: 'ERR_SQLITE_ERROR',
    errcode: code,
    errstr: 'database is locked',
  });
  for (const [label, makeErr] of [
    ['SQLITE_BUSY', () => makeBusy(5)],
    ['generic Error', () => new Error('restore busy_timeout failed')],
  ]) {
    let timeout = 0;
    let fnCalls = 0;
    let commitCalls = 0;
    let rollbackCalls = 0;
    let hookCalls = 0;
    let restoreAttempts = 0;
    let committed = false;
    const expectedErr = makeErr();
    const db = {
      prepare(sql) {
        if (sql === 'PRAGMA busy_timeout') return { get: () => ({ timeout }) };
        throw new Error(`unexpected prepare: ${sql}`);
      },
      exec(sql) {
        const match = /^PRAGMA busy_timeout = (\d+)$/.exec(sql);
        if (match) {
          const next = Number(match[1]);
          if (committed && next === 0) {
            restoreAttempts += 1;
            throw expectedErr;
          }
          timeout = next;
          return;
        }
        if (sql === 'COMMIT') {
          commitCalls += 1;
          committed = true;
          return;
        }
        if (sql === 'ROLLBACK') {
          rollbackCalls += 1;
        }
      },
    };
    assert.throws(
      () => withSqliteTxSync(db, () => { fnCalls += 1; return 'already-committed'; }, {
        retries: 3,
        timeoutMs: 1000,
        onRollback: () => { hookCalls += 1; },
      }),
      (err) => err === expectedErr,
      `${label}: 恢复 busy_timeout 的原始错误须原样上抛`,
    );
    assert.equal(fnCalls, 1, `${label}: COMMIT 成功后严禁重跑事务体`);
    assert.equal(commitCalls, 1, `${label}: COMMIT 仅执行一次`);
    assert.equal(rollbackCalls, 0, `${label}: COMMIT 成功后严禁执行 ROLLBACK`);
    assert.equal(hookCalls, 0, `${label}: COMMIT 成功后严禁触发 onRollback`);
    assert.equal(restoreAttempts, 1, `${label}: finally 不得重复调用已失败的 restoreBusyTimeout`);
  }
  markP2('P2-275-1');
});

test('P2-275-2：openSqliteWalSync 自旋退避受重试次数与总时长双上限约束，且偶发消耗切片不重置 fastRetries', (t) => {
  const makeBusy = (code = 5) => Object.assign(new Error('database is locked'), {
    code: 'ERR_SQLITE_ERROR',
    errcode: code,
    errstr: 'database is locked',
  });
  let clock = 1_000;
  t.mock.method(performance, 'now', () => {
    clock += 0.05;
    return clock;
  });

  // (a) 持续 <1ms SQLITE_BUSY（含构造函数直接失败）在大 busyTimeoutMs=30_000 下受双上限截断
  {
    let attempts = 0;
    const realGetBuiltin = process.getBuiltinModule.bind(process);
    const stubSqlite = {
      DatabaseSync: class FakeDb {
        constructor() {
          attempts += 1;
          throw makeBusy(5);
        }
      },
    };
    const mock = t.mock.method(process, 'getBuiltinModule', (name) => (name === 'node:sqlite' ? stubSqlite : realGetBuiltin(name)));
    try {
      const start = clock;
      assert.throws(
        () => openSqliteWalSync(':memory:', { busyTimeoutMs: 30_000 }),
        (err) => isSqliteBusy(err),
      );
      const elapsed = clock - start;
      assert.ok(attempts >= 2 && attempts <= 11, `OPEN_FAST_RETRIES 收紧后尝试次数须 <= 11，实测 attempts=${attempts}`);
      assert.ok(elapsed <= 260, `总自旋时间受 OPEN_FAST_BACKOFF_BUDGET_MS=200ms 严格约束，实测 elapsed=${elapsed.toFixed(2)}ms`);
    } finally {
      mock.mock.restore();
    }
  }

  // (b) 偶发 20ms 消耗切片后不得归零 fastRetries（第 3 次停顿后仍须受上限截断）
  {
    let attempts = 0;
    let currentTimeout = 5000;
    let sawFirst = false;
    const realGetBuiltin = process.getBuiltinModule.bind(process);
    const stubSqlite = {
      DatabaseSync: class FakeDb {
        exec(sql) {
          const match = /^PRAGMA busy_timeout = (\d+)$/.exec(sql);
          if (match) { currentTimeout = Number(match[1]); return; }
          if (sql === 'PRAGMA synchronous = NORMAL' && !sawFirst) {
            sawFirst = true;
            attempts += 1;
            throw makeBusy(5);
          }
          if (sql === 'BEGIN EXCLUSIVE; COMMIT') {
            attempts += 1;
            clock += attempts === 3 ? 20 : 1;
            throw makeBusy(5);
          }
        }
        prepare(sql) {
          if (sql === 'PRAGMA journal_mode') return { get: () => ({ journal_mode: 'wal' }) };
          if (sql === 'PRAGMA busy_timeout') return { get: () => ({ timeout: currentTimeout }) };
          throw new Error(`unexpected prepare: ${sql}`);
        }
        close() {}
      },
    };
    const mock = t.mock.method(process, 'getBuiltinModule', (name) => (name === 'node:sqlite' ? stubSqlite : realGetBuiltin(name)));
    const randMock = t.mock.method(Math, 'random', () => 0);
    try {
      assert.throws(
        () => openSqliteWalSync(':memory:', { busyTimeoutMs: 30_000 }),
        (err) => isSqliteBusy(err),
      );
      assert.equal(attempts, 12, `偶发消耗切片不得重置 fastRetries（固定抖动下必为 12 次），实测 attempts=${attempts}`);
    } finally {
      randMock.mock.restore();
      mock.mock.restore();
    }
    markP2('BE293-P2-1');
  }

  // (c) 正对照：前 2 次快失败后恢复正常
  {
    let attempts = 0;
    let currentTimeout = 5000;
    const realGetBuiltin = process.getBuiltinModule.bind(process);
    const stubSqlite = {
      DatabaseSync: class FakeDb {
        constructor() {
          attempts += 1;
          if (attempts <= 2) throw makeBusy(5);
        }
        exec(sql) {
          const match = /^PRAGMA busy_timeout = (\d+)$/.exec(sql);
          if (match) currentTimeout = Number(match[1]);
        }
        prepare(sql) {
          if (sql === 'PRAGMA busy_timeout') return { get: () => ({ timeout: currentTimeout }) };
          throw new Error(`unexpected prepare: ${sql}`);
        }
        close() {}
      },
    };
    const mock = t.mock.method(process, 'getBuiltinModule', (name) => (name === 'node:sqlite' ? stubSqlite : realGetBuiltin(name)));
    try {
      const conn = openSqliteWalSync(':memory:', { busyTimeoutMs: 5000 });
      conn.close();
      assert.equal(attempts, 3);
      assert.equal(currentTimeout, 5000);
    } finally {
      mock.mock.restore();
    }
  }
  markP2('P2-275-2');
});

test('P2-275-3：慢事务体（>= bodyTimeout）后 COMMIT 遇瞬时 SQLITE_BUSY 仍走退避并提交成功', (t) => {
  const makeBusy = (code = 5) => Object.assign(new Error('database is locked'), {
    code: 'ERR_SQLITE_ERROR',
    errcode: code,
    errstr: 'database is locked',
  });
  let clock = 1_000;
  t.mock.method(performance, 'now', () => {
    clock += 0.01;
    return clock;
  });

  let timeout = 0;
  let commitCalls = 0;
  let commit1At = 0;
  let retry2At = 0;
  const db = {
    prepare(sql) {
      if (sql === 'PRAGMA busy_timeout') return { get: () => ({ timeout }) };
      throw new Error(`unexpected prepare: ${sql}`);
    },
    exec(sql) {
      const match = /^PRAGMA busy_timeout = (\d+)$/.exec(sql);
      if (match) { timeout = Number(match[1]); return; }
      if (sql === 'COMMIT') {
        commitCalls += 1;
        if (commitCalls === 1) {
          commit1At = clock;
          clock += 0.5;
          throw makeBusy(5);
        }
      }
    },
  };

  // 第 1 次事务体耗时 900ms（>= 0.85 * bodyTimeout=1000）；若未独立记录 commitStart 会误判已耗尽切片而跳过退避
  const result = withSqliteTxSync(db, () => {
    if (commitCalls === 0) {
      clock += 900;
    } else {
      retry2At = clock;
    }
    return 'slow-body-committed';
  }, { retries: 3, timeoutMs: 1000 });

  assert.equal(result, 'slow-body-committed');
  assert.equal(commitCalls, 2);
  assert.ok(
    retry2At - commit1At >= 2.0,
    `慢事务体后 COMMIT 瞬时 SQLITE_BUSY 仍须执行 >=2ms 退避，实测 ${(retry2At - commit1At).toFixed(2)}ms`,
  );
  assert.equal(timeout, 0);
  markP2('P2-275-3');
});

test('6 个 Node 子进程冷启动反复开关 openSqliteWalSync + withSqliteTxSync 并发自增零 SQLITE_BUSY 且库完整', async (t) => {
  const dir = await tmp(t);
  const file = path.join(dir, 'multi-proc-sync.sqlite');
  const script = path.join(dir, 'worker.mjs');
  await fs.writeFile(script, `
import { SYNC_TX_TIMEOUT_MS, openSqliteWalSync, withSqliteTxSync } from ${JSON.stringify(ENTRY)};
const [file, countRaw] = process.argv.slice(2);
const count = Number(countRaw);
for (let i = 0; i < count; i++) {
  const { db, close } = openSqliteWalSync(file, { busyTimeoutMs: SYNC_TX_TIMEOUT_MS });
  try {
    withSqliteTxSync(db, (conn) => {
      conn.exec('CREATE TABLE IF NOT EXISTS counter (id INTEGER PRIMARY KEY CHECK(id=1), n INTEGER NOT NULL)');
      conn.exec('INSERT OR IGNORE INTO counter VALUES (1, 0)');
      conn.exec('UPDATE counter SET n = n + 1 WHERE id = 1');
    }, { timeoutMs: SYNC_TX_TIMEOUT_MS });
  } finally {
    close();
  }
}
process.stdout.write('ok');
`);
  const workers = Array.from({ length: 6 }, async () => {
    try {
      return await execFileAsync(process.execPath, [script, file, '12'], {
        encoding: 'utf8',
        timeout: 30_000,
        killSignal: 'SIGKILL',
        windowsHide: true,
      });
    } catch (err) {
      throw new Error(`子进程失败：${err.message}\n${err.stderr}`, { cause: err });
    }
  });
  const outputs = await Promise.all(workers);
  assert.deepEqual(outputs.map((r) => r.stdout), Array(6).fill('ok'));
  const probe = openSqliteWalSync(file, { readOnly: true });
  try {
    assert.equal(probe.db.prepare('SELECT n FROM counter WHERE id = 1').get().n, 72);
    assert.equal(probe.db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  } finally {
    probe.close();
  }
});
