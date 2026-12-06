// 北冥引擎 · node:sqlite 运行时封装（仅 Node 标准库）。
// 全仓要用 SQLite 的地方只从这里拿 `node:sqlite`，不直接 `import('node:sqlite')`：
//   · openSqliteWal(file)：打开数据库并统一设置 WAL 日志、busy_timeout、synchronous = NORMAL；
//   · withSqliteTx(db, fn)：带重试的事务助手，写入锁冲突时等待重试，失败必回滚；
//   · importSqlite()：加载 node:sqlite，并屏蔽它那条已知的实验特性警告。
// Node 22 / 24 上 node:sqlite 在第一次加载时会向 stderr 打一条 ExperimentalWarning，污染 CLI 与 stdio MCP 的输出。
// 这里只在加载的那一刻拦下这一条已知的警告（SQLite is an experimental feature），其他警告照常发出，加载完就恢复。
// 等锁交给 SQLite 自己的 busy_timeout，异步事务的重试用退避。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import { AsyncLocalStorage } from 'node:async_hooks';
import { performance } from 'node:perf_hooks';

export const BUSY_TIMEOUT_MS = 5_000;
export const TX_RETRIES = 5;
const SQLITE_WARNING = /SQLite is an experimental feature/;
const BUSY_CODES = new Set([5, 6]); // SQLITE_BUSY、SQLITE_LOCKED

/** SQLite 运行时不满足要求（Node 版本过旧、文件系统不支持 WAL）。 */
export class SqliteRuntimeError extends Error {
  constructor(code, message, { cause } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'SqliteRuntimeError';
    this.code = code;
  }
}

let sqliteModulePromise = null;
function filterSqliteWarning(original) {
  return function filtered(warning, ...rest) {
    const text = typeof warning === 'string' ? warning : warning?.message;
    const warnType = typeof rest[0] === 'string' ? rest[0] : rest[0]?.type;
    if (warnType === 'ExperimentalWarning' && SQLITE_WARNING.test(text ?? '')) return undefined;
    return original.call(process, warning, ...rest);
  };
}

export function openSqliteWalSync(file, { busyTimeoutMs = BUSY_TIMEOUT_MS, readOnly = false } = {}) {
  if (!Number.isSafeInteger(busyTimeoutMs) || busyTimeoutMs < 0) throw new RangeError('invalid busyTimeoutMs');
  const original = process.emitWarning;
  let sqlite;
  try {
    process.emitWarning = filterSqliteWarning(original);
    sqlite = process.getBuiltinModule('node:sqlite');
  } finally { process.emitWarning = original; }
  if (!sqlite) throw new SqliteRuntimeError('ENV_NODE_VERSION', '需要 Node 22.5 或更高版本');
  const deadline = performance.now() + busyTimeoutMs;
  for (let attempt = 0; ; attempt++) {
    const db = new sqlite.DatabaseSync(file, { readOnly });
    try {
      db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
      if (Object.values(db.prepare('PRAGMA busy_timeout').get())[0] !== busyTimeoutMs) throw new SqliteRuntimeError('SQLITE_BUSY_TIMEOUT', 'busy_timeout 没有生效');
      if (attempt > 0 && !readOnly) db.exec('BEGIN EXCLUSIVE; COMMIT');
      if (!readOnly && file !== ':memory:' && db.prepare('PRAGMA journal_mode').get().journal_mode.toLowerCase() !== 'wal') {
        if (db.prepare('PRAGMA journal_mode = WAL').get().journal_mode.toLowerCase() !== 'wal') {
          throw new SqliteRuntimeError('SQLITE_WAL_UNAVAILABLE', '无法启用 WAL');
        }
      }
      if (!readOnly) db.exec('PRAGMA synchronous = NORMAL');
      return { db, close: () => db.close() };
    } catch (err) {
      db.close();
      if (attempt >= TX_RETRIES || !isSqliteBusy(err) || performance.now() >= deadline) throw err;
    }
  }
}

/** 加载 node:sqlite；并发调用共享一次加载，只屏蔽已知的实验特性警告，失败后允许重试。 */
export function importSqlite() {
  if (sqliteModulePromise) return sqliteModulePromise;
  const original = process.emitWarning;
  const filtered = filterSqliteWarning(original);
  process.emitWarning = filtered;
  const pending = (async () => {
    try {
      return await import('node:sqlite');
    } catch (err) {
      if (err?.code === 'ERR_UNKNOWN_BUILTIN_MODULE') {
        throw new SqliteRuntimeError('ENV_NODE_VERSION', `当前 Node ${process.version} 没有 node:sqlite，需要 Node 22.5 或更高版本`, { cause: err });
      }
      throw err;
    } finally {
      if (process.emitWarning === filtered) process.emitWarning = original;
    }
  })();
  sqliteModulePromise = pending;
  pending.catch(() => { if (sqliteModulePromise === pending) sqliteModulePromise = null; });
  return pending;
}

/** 这个错误是不是「数据库被锁」(SQLITE_BUSY / SQLITE_LOCKED)？ */
export function isSqliteBusy(err) {
  const code = err?.errcode ?? err?.errCode;
  if (Number.isInteger(code) && BUSY_CODES.has(code & 0xff)) return true;
  return typeof err?.message === 'string' && /database is (locked|busy)/i.test(err.message);
}

/**
 * 打开 WAL 数据库。
 * @param {string} file 数据库文件路径（目录必须已存在），或 ':memory:'
 * @param {object} [opts] { busyTimeoutMs = 5000, readOnly = false }
 * @returns {Promise<{ db: import('node:sqlite').DatabaseSync, path: string, close(): Promise<void> }>}
 * @throws {SqliteRuntimeError} ENV_NODE_VERSION（Node 太旧）、SQLITE_WAL_UNAVAILABLE（文件系统不支持 WAL）
 */
export async function openSqliteWal(file, opts = {}) {
  const { DatabaseSync } = await importSqlite();
  const { busyTimeoutMs = BUSY_TIMEOUT_MS, readOnly = false } = opts;
  const target = String(file);
  const db = new DatabaseSync(target, { readOnly });
  try {
    // busy_timeout 必须最先设置：切换日志模式要读数据库头，别的连接正在写时同样会撞锁
    const timeout = Number(busyTimeoutMs);
    if (!Number.isInteger(timeout) || timeout < 0) throw new RangeError(`openSqliteWal: busyTimeoutMs 必须是非负整数，收到 ${busyTimeoutMs}`);
    db.exec(`PRAGMA busy_timeout = ${timeout}`);
    if (Object.values(db.prepare('PRAGMA busy_timeout').get())[0] !== timeout) throw new SqliteRuntimeError('SQLITE_BUSY_TIMEOUT', 'busy_timeout 没有生效');
    if (!readOnly) {
      const mode = await setWalMode(db, target, timeout);
      if (target !== ':memory:' && String(mode?.journal_mode).toLowerCase() !== 'wal') {
        throw new SqliteRuntimeError('SQLITE_WAL_UNAVAILABLE', `数据库 ${target} 所在的文件系统不支持 WAL（journal_mode = ${mode?.journal_mode}）`);
      }
      db.exec('PRAGMA synchronous = NORMAL');
    }
  } catch (err) {
    db.close();
    throw err;
  }
  return Object.freeze({
    db,
    path: target,
    /** 关闭数据库；文件数据库先把 WAL 合并回主文件，避免留下 -wal / -shm 文件。 */
    close: async () => {
      try {
        if (!readOnly && target !== ':memory:') {
          try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch (err) { if (!isSqliteBusy(err)) throw err; }
        }
      } finally {
        db.close();
      }
    },
  });
}

/** 切到 WAL。别的进程正开着这个数据库时切换日志模式可能立刻报「database is locked」（SQLite 不对它调用 busy handler），所以按异步退避重试。 */
async function setWalMode(db, target, timeoutMs) {
  const deadline = performance.now() + timeoutMs;
  for (let attempt = 0; ; attempt++) {
    try {
      return db.prepare('PRAGMA journal_mode = WAL').get();
    } catch (err) {
      if ((attempt >= TX_RETRIES && performance.now() >= deadline) || !isSqliteBusy(err)) throw err;
      await new Promise((resolve) => setTimeout(resolve, backoffMs(attempt)));
    }
  }
}

const txLocks = new WeakMap(); // 每个连接一条事务队列：同一个连接上的事务排队执行，不会交错
const txContexts = new WeakMap(); // 每个连接独立的 AsyncLocalStorage，跨库嵌套后仍能识别回到原库的嵌套
function txContextFor(db) {
  let context = txContexts.get(db);
  if (!context) { context = new AsyncLocalStorage(); txContexts.set(db, context); }
  return context;
}

function backoffMs(attempt) {
  return Math.min(10 * 2 ** attempt, 100);
}

/**
 * 在一个 IMMEDIATE 事务里运行 `fn(db)`，成功提交，出错回滚并把原错误原样抛出。
 * `BEGIN IMMEDIATE` 或提交时遇到锁冲突（另一个连接正在写）就按 10ms 起步的异步退避重试，最多 `retries` 次；
 * 因此 `fn` 应当只做幂等的数据库操作（重试会整段重跑），不要在里面做写文件之类的外部副作用。
 * 同一个连接上的事务排队串行执行；在事务里再嵌套调用同一个连接的 withSqliteTx 会立刻抛 SQLITE_TX_NESTED（不会静默排到外层事务之后）。
 * @template T
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {(db: import('node:sqlite').DatabaseSync) => T | Promise<T>} fn
 * @param {{ retries?: number }} [opts]
 * @returns {Promise<T>}
 */
export async function withSqliteTx(db, fn, opts = {}) {
  if (!db || typeof db.exec !== 'function') throw new TypeError('withSqliteTx: 第一个参数必须是 node:sqlite 的 DatabaseSync');
  const context = txContextFor(db);
  if (context.getStore()?.active) throw new SqliteRuntimeError('SQLITE_TX_NESTED', '不能在同一个数据库连接的事务里再嵌套 withSqliteTx');
  const { retries = TX_RETRIES } = opts;
  if (!Number.isInteger(retries) || retries < 0) throw new RangeError(`withSqliteTx: retries 必须是非负整数，收到 ${retries}`);
  const previous = txLocks.get(db) ?? Promise.resolve();
  const state = { active: true };
  const run = previous.then(() => context.run(state, async () => {
    try { return await runWithRetry(db, fn, retries); }
    finally { state.active = false; }
  }));
  // 队列记的是「已结束」信号：上一个事务的失败已经交给它自己的调用方，不该把后面排队的事务一起带倒
  const settled = run.then(() => undefined, () => undefined).finally(() => { if (txLocks.get(db) === settled) txLocks.delete(db); });
  txLocks.set(db, settled);
  return run;
}

async function runWithRetry(db, fn, retries) {
  for (let attempt = 0; ; attempt++) {
    try {
      db.exec('BEGIN IMMEDIATE');
    } catch (err) {
      if (attempt >= retries || !isSqliteBusy(err)) throw err;
      await new Promise((resolve) => setTimeout(resolve, backoffMs(attempt)));
      continue;
    }
    try {
      const value = await fn(db);
      db.exec('COMMIT');
      return value;
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch (rollbackErr) {
        // 原错误必须原样抛出；可扩展的 Error 上附 rollbackError，避免回滚异常掩盖真正原因。
        if (err && (typeof err === 'object' || typeof err === 'function') && Object.isExtensible(err)) err.rollbackError = rollbackErr;
        throw err;
      }
      if (attempt >= retries || !isSqliteBusy(err)) throw err;
      await new Promise((resolve) => setTimeout(resolve, backoffMs(attempt)));
    }
  }
}
