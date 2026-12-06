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
import { promisify } from 'node:util';
import { BUSY_TIMEOUT_MS, SqliteRuntimeError, importSqlite, openSqliteWal, withSqliteTx } from './sqlite-runtime.mjs';

const ENTRY = new URL('./index.mjs', import.meta.url).href;
const execFileAsync = promisify(execFile);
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

test('importSqlite 返回 DatabaseSync；内存数据库同样可以配合事务助手使用', async () => {
  assert.equal(typeof (await importSqlite()).DatabaseSync, 'function');
  const handle = await openSqliteWal(':memory:');
  assert.equal(await withSqliteTx(handle.db, (db) => { db.exec('CREATE TABLE t (v TEXT)'); return db.prepare('SELECT 1 AS one').get().one; }), 1);
  await handle.close();
});
