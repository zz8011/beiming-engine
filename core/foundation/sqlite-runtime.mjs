// 北冥引擎 · node:sqlite 运行时封装（仅 Node 标准库）。
// 全仓要用 SQLite 的地方只从这里拿 `node:sqlite`，不直接 `import('node:sqlite')`：
//   · openSqliteWal(file) / openSqliteWalSync(file)：打开数据库并统一设置 WAL 日志、busy_timeout、synchronous = NORMAL；
//   · withSqliteTx(db, fn) / withSqliteTxSync(db, fn)：带忙锁退避重试的事务助手，写入锁冲突时等待重试，失败必回滚；
//   · withSqliteBusyRetrySync(db, fn)：带抖动短切片 busy_timeout 的同步只读/语句忙锁重试助手；
//   · importSqlite()：加载 node:sqlite，并屏蔽它那条已知的实验特性警告。
// Node 22 / 24 上 node:sqlite 在第一次加载时会向 stderr 打一条 ExperimentalWarning，污染 CLI 与 stdio MCP 的输出。
// 这里只在加载的那一刻拦下这一条已知的警告（SQLite is an experimental feature），其他警告照常发出，加载完就恢复。
// 正常同步等待复用 SQLite 原生短切片 busy_timeout（OS 级睡眠，避免跌入 100ms 饥饿长尾）；
// 仅当 SQLite 绕过原生睡眠返回未耗尽切片的瞬时 SQLITE_BUSY 时，才回退到有界 performance.now() JS 自旋退避（见 waitFastBackoffSync），异步事务用定时退避。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import { AsyncLocalStorage } from 'node:async_hooks';
import { performance } from 'node:perf_hooks';

export const BUSY_TIMEOUT_MS = 5_000;
export const SYNC_TX_TIMEOUT_MS = 30_000;
export const TX_RETRIES = 5;
const SYNC_SLICE_BASE_MS = 4;
const SYNC_SLICE_MAX_MS = 18;
const FAST_BACKOFF_BASE_MS = 4;
const FAST_BACKOFF_MAX_MS = 50;
const SLICE_CONSUMED_RATIO = 0.85;
const OPEN_FAST_RETRIES = TX_RETRIES * 2;
const OPEN_FAST_BACKOFF_BUDGET_MS = 200;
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

function nextSyncBusySliceMs(attempt, remainingMs) {
  if (remainingMs <= 15) return 1;
  // SQLite 默认 busy handler 延迟表为 {1, 2, 5, 10, 15, 20, 25, ..., 100}ms（前 4 项之和 18ms）。
  // 把单次切片控制在 [4, 18]ms 并带抖动，既始终使用 SQLite 内部 OS 睡眠，又绝不跌入 25/50/100ms 饥饿长尾。
  const cap = Math.min(SYNC_SLICE_BASE_MS * 2 ** Math.min(attempt, 3), SYNC_SLICE_MAX_MS);
  const min = Math.min(SYNC_SLICE_BASE_MS, cap);
  const jittered = min + Math.floor(Math.random() * (cap - min + 1));
  return Math.max(1, Math.min(Math.floor(remainingMs), jittered));
}

function nextFastBackoffMs(fastAttempt, remainingMs) {
  if (remainingMs <= 0) return 0;
  const cap = Math.min(FAST_BACKOFF_BASE_MS * 2 ** Math.min(fastAttempt - 1, 4), FAST_BACKOFF_MAX_MS);
  const min = Math.max(1, Math.ceil(cap / 2));
  const jittered = min + Math.floor(Math.random() * (cap - min + 1));
  return Math.min(remainingMs, jittered);
}

function didConsumeBusySlice(elapsedMs, sliceMs) {
  if (!(sliceMs > 0)) return false;
  // SQLite 真正走完原生 busy_timeout 切片时会睡满 sliceMs（保留 15% 容差防 OS 定时器舍入）；
  // 明显短于切片的 SQLITE_BUSY（含 Windows VM 调度抖动）视为未睡眠的瞬时快失败。
  return elapsedMs >= Math.max(1, sliceMs * SLICE_CONSUMED_RATIO);
}

// 仅在 SQLite 绕过原生 busy_timeout 睡眠返回未耗尽切片的瞬时 SQLITE_BUSY（如 Windows WAL 关闭删 -wal/-shm、
// 恢复或锁升级切换窗口）时走有界指数抖动 performance.now() 自旋退避，防止 0ms 紧循环瞬间耗尽重试；
// 此处有意不使用共享内存同步等待原语（对齐 REL-02 避免冻结主线程，且受 inv-05-lease-fencing.test.mjs 源码正则守卫约束）。
function waitFastBackoffSync(fastAttempt, remainingMs) {
  const delayMs = nextFastBackoffMs(fastAttempt, remainingMs);
  if (delayMs <= 0) return 0;
  const until = performance.now() + delayMs;
  let now = performance.now();
  while (now < until) now = performance.now();
  return delayMs;
}

function readBusyTimeout(db) {
  if (typeof db.prepare !== 'function') return null;
  const row = db.prepare('PRAGMA busy_timeout').get();
  if (!row || typeof row !== 'object') return null;
  const value = Object.values(row)[0];
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function restoreBusyTimeout(db, savedTimeout, suppressError) {
  if (savedTimeout === null) return;
  try {
    db.exec(`PRAGMA busy_timeout = ${savedTimeout}`);
  } catch (err) {
    if (!suppressError) throw err;
  }
}

// ROLLBACK 失败不得盖掉原始错误：只吞「已无活动事务」（SQLite 已自动回滚），其余照常上抛。
function rollbackQuietly(db) {
  try {
    db.exec('ROLLBACK');
  } catch (rollbackError) {
    if (!/no transaction is active/i.test(String(rollbackError?.message ?? ''))) throw rollbackError;
  }
}

function attachRollbackError(err, rollbackErr) {
  if (err && (typeof err === 'object' || typeof err === 'function') && Object.isExtensible(err)) {
    err.rollbackError = rollbackErr;
  }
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
  let fastRetries = 0;
  let fastBackoffMs = 0;
  for (let attempt = 0; ; attempt++) {
    const attemptStart = performance.now();
    let probeTimeout = 0;
    let db = null;
    try {
      db = new sqlite.DatabaseSync(file, { readOnly });
      const remaining = deadline - performance.now();
      probeTimeout = busyTimeoutMs === 0 ? 0 : nextSyncBusySliceMs(attempt, remaining);
      db.exec(`PRAGMA busy_timeout = ${probeTimeout}`);
      if (attempt > 0) {
        if (!readOnly) db.exec('BEGIN EXCLUSIVE; COMMIT');
        else db.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get();
      }
      if (!readOnly && file !== ':memory:' && db.prepare('PRAGMA journal_mode').get().journal_mode.toLowerCase() !== 'wal') {
        if (db.prepare('PRAGMA journal_mode = WAL').get().journal_mode.toLowerCase() !== 'wal') {
          throw new SqliteRuntimeError('SQLITE_WAL_UNAVAILABLE', '无法启用 WAL');
        }
      }
      if (!readOnly) db.exec('PRAGMA synchronous = NORMAL');
      db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
      if (Object.values(db.prepare('PRAGMA busy_timeout').get())[0] !== busyTimeoutMs) {
        throw new SqliteRuntimeError('SQLITE_BUSY_TIMEOUT', 'busy_timeout 没有生效');
      }
      return { db, close: () => db.close() };
    } catch (err) {
      if (db) {
        try { db.close(); } catch (closeErr) { attachRollbackError(err, closeErr); }
      }
      if (!isSqliteBusy(err) || busyTimeoutMs === 0) throw err;
      const now = performance.now();
      if (now >= deadline) throw err;
      if (!didConsumeBusySlice(now - attemptStart, probeTimeout)) {
        fastRetries += 1;
        const spinBudget = OPEN_FAST_BACKOFF_BUDGET_MS - fastBackoffMs;
        if (fastRetries > OPEN_FAST_RETRIES || spinBudget <= 0) throw err;
        fastBackoffMs += waitFastBackoffSync(fastRetries, Math.min(deadline - now, spinBudget));
      }
      // 已真消耗 busy_timeout 切片时不递增也不归零 fastRetries，防止偶发长停顿重置自旋预算。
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

const syncTxActive = new WeakSet();

function validateSyncRetryOpts(caller, opts) {
  const { timeoutMs, retries = TX_RETRIES, onRollback } = opts;
  if (!Number.isSafeInteger(retries) || retries < 0) throw new RangeError(`${caller}: retries 必须是非负安全整数，收到 ${retries}`);
  if (timeoutMs !== undefined && (!Number.isSafeInteger(timeoutMs) || timeoutMs < 0)) {
    throw new RangeError(`${caller}: timeoutMs 必须是非负安全整数，收到 ${timeoutMs}`);
  }
  if (onRollback !== undefined && typeof onRollback !== 'function') {
    throw new TypeError(`${caller}: onRollback 必须是函数`);
  }
  return { timeoutMs, retries, onRollback };
}

function isThenable(value) {
  return value !== null && (typeof value === 'object' || typeof value === 'function') && typeof value.then === 'function';
}

/**
 * 在同步 SQLite 读取/查询外层套用抖动短切片 `PRAGMA busy_timeout` 重试（仅针对 SQLITE_BUSY / SQLITE_LOCKED）。
 * 非锁错误立即原样上抛；退出前恢复连接原有的 `PRAGMA busy_timeout`。
 * @template T
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {(db: import('node:sqlite').DatabaseSync) => T} fn
 * @param {{ timeoutMs?: number, retries?: number }} [opts]
 * @returns {T}
 */
export function withSqliteBusyRetrySync(db, fn, opts = {}) {
  if (!db || typeof db.exec !== 'function') throw new TypeError('withSqliteBusyRetrySync: 第一个参数必须是 node:sqlite 的 DatabaseSync');
  if (typeof fn !== 'function') throw new TypeError('withSqliteBusyRetrySync: 第二个参数必须是函数');
  const { timeoutMs, retries } = validateSyncRetryOpts('withSqliteBusyRetrySync', opts);
  const savedTimeout = readBusyTimeout(db);
  const budgetMs = timeoutMs ?? (savedTimeout && savedTimeout > 0 ? savedTimeout : BUSY_TIMEOUT_MS);
  const deadline = performance.now() + budgetMs;
  let fastRetries = 0;
  let timeoutChanged = false;
  for (let attempt = 0; ; attempt++) {
    let slice = 0;
    if (savedTimeout !== null) {
      const remaining = deadline - performance.now();
      slice = (budgetMs === 0 || retries === 0) ? budgetMs : nextSyncBusySliceMs(attempt, remaining);
      db.exec(`PRAGMA busy_timeout = ${slice}`);
      timeoutChanged = true;
    }
    const attemptStart = performance.now();
    try {
      const value = fn(db);
      if (isThenable(value)) throw new TypeError('withSqliteBusyRetrySync: 回调必须是同步函数，不能返回 Promise');
      if (timeoutChanged) {
        restoreBusyTimeout(db, savedTimeout, false);
        timeoutChanged = false;
      }
      return value;
    } catch (err) {
      const now = performance.now();
      const canRetry = isSqliteBusy(err) && retries > 0 && budgetMs > 0 && now < deadline;
      if (canRetry) {
        if (savedTimeout === null) {
          fastRetries += 1;
          if (fastRetries <= retries) continue;
        } else if (!didConsumeBusySlice(now - attemptStart, slice)) {
          fastRetries += 1;
          if (fastRetries <= retries) {
            waitFastBackoffSync(fastRetries, deadline - now);
            continue;
          }
        } else {
          // 已真消耗 busy_timeout 切片时不递增也不归零 fastRetries，防止偶发长停顿重置快失败预算。
          continue;
        }
      }
      if (timeoutChanged) restoreBusyTimeout(db, savedTimeout, true);
      throw err;
    }
  }
}

/**
 * 在同步 `BEGIN IMMEDIATE` 事务内运行 `fn(db)`：成功提交，出错必回滚并原样抛出；
 * 仅对 `SQLITE_BUSY` / `SQLITE_LOCKED` 按抖动短切片 `PRAGMA busy_timeout` 重试至时间预算耗尽（复用 SQLite 原生 OS 睡眠）。
 * 同一连接上禁止嵌套调用（立即抛 `SQLITE_TX_NESTED`）；可选 `onRollback(err)` 在 SQLite 回滚前补偿外部镜像文件。
 * @template T
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {(db: import('node:sqlite').DatabaseSync) => T} fn
 * @param {{ timeoutMs?: number, retries?: number, onRollback?: (err: unknown) => void }} [opts]
 * @returns {T}
 */
export function withSqliteTxSync(db, fn, opts = {}) {
  if (!db || typeof db.exec !== 'function') throw new TypeError('withSqliteTxSync: 第一个参数必须是 node:sqlite 的 DatabaseSync');
  if (typeof fn !== 'function') throw new TypeError('withSqliteTxSync: 第二个参数必须是函数');
  if (syncTxActive.has(db)) throw new SqliteRuntimeError('SQLITE_TX_NESTED', '不能在同一个数据库连接的事务里再嵌套 withSqliteTxSync');
  const { timeoutMs, retries, onRollback } = validateSyncRetryOpts('withSqliteTxSync', opts);
  const savedTimeout = readBusyTimeout(db);
  const budgetMs = timeoutMs ?? (savedTimeout && savedTimeout > 0 ? savedTimeout : BUSY_TIMEOUT_MS);
  const deadline = performance.now() + budgetMs;
  let fastRetries = 0;
  let txBodyRetries = 0;
  let timeoutChanged = false;
  syncTxActive.add(db);
  try {
    for (let attempt = 0; ; attempt++) {
      let slice = 0;
      if (savedTimeout !== null) {
        const remaining = deadline - performance.now();
        slice = (budgetMs === 0 || retries === 0) ? budgetMs : nextSyncBusySliceMs(attempt, remaining);
        db.exec(`PRAGMA busy_timeout = ${slice}`);
        timeoutChanged = true;
      }
      const attemptStart = performance.now();
      let inTransaction = false;
      try {
        db.exec('BEGIN IMMEDIATE');
        inTransaction = true;
      } catch (err) {
        const now = performance.now();
        const canRetry = isSqliteBusy(err) && retries > 0 && budgetMs > 0 && now < deadline;
        if (canRetry) {
          if (savedTimeout === null) {
            fastRetries += 1;
            if (fastRetries <= retries) continue;
          } else if (!didConsumeBusySlice(now - attemptStart, slice)) {
            fastRetries += 1;
            if (fastRetries <= retries) {
              waitFastBackoffSync(fastRetries, deadline - now);
              continue;
            }
          } else {
            // 已真消耗 busy_timeout 切片时不递增也不归零 fastRetries，防止偶发长停顿重置快失败预算。
            continue;
          }
        }
        if (timeoutChanged) {
          restoreBusyTimeout(db, savedTimeout, true);
          timeoutChanged = false;
        }
        throw err;
      }
      const txStart = performance.now();
      let bodyTimeout = savedTimeout ?? 0;
      let commitStart = txStart;
      let value;
      try {
        if (timeoutChanged) {
          const remaining = Math.max(0, Math.floor(deadline - txStart));
          bodyTimeout = budgetMs > 0
            ? Math.max(savedTimeout, Math.min(budgetMs, Math.max(1, remaining)))
            : savedTimeout;
          if (bodyTimeout === savedTimeout) {
            restoreBusyTimeout(db, savedTimeout, false);
            timeoutChanged = false;
          } else {
            db.exec(`PRAGMA busy_timeout = ${bodyTimeout}`);
          }
        }
        value = fn(db);
        if (isThenable(value)) throw new TypeError('withSqliteTxSync: 事务回调必须是同步函数，不能返回 Promise');
        commitStart = performance.now();
        db.exec('COMMIT');
        inTransaction = false;
      } catch (err) {
        const errAt = performance.now();
        let rollbackErr;
        if (inTransaction) {
          if (onRollback) {
            try { onRollback(err); } catch (hookErr) { rollbackErr = hookErr; }
          }
          try { rollbackQuietly(db); } catch (sqlRollbackErr) { rollbackErr ??= sqlRollbackErr; }
        }
        if (rollbackErr !== undefined) {
          attachRollbackError(err, rollbackErr);
          throw err;
        }
        const now = performance.now();
        txBodyRetries += 1;
        const canRetry = isSqliteBusy(err) && retries > 0 && txBodyRetries <= retries && budgetMs > 0 && now < deadline;
        if (canRetry) {
          if (savedTimeout !== null && !didConsumeBusySlice(errAt - commitStart, bodyTimeout)) {
            waitFastBackoffSync(txBodyRetries, deadline - now);
          }
          continue;
        }
        throw err;
      }
      // COMMIT 成功后移出事务 try/catch 恢复 busy_timeout，避免恢复异常误触发回滚/onRollback 或重跑已提交事务体。
      if (timeoutChanged) {
        timeoutChanged = false;
        restoreBusyTimeout(db, savedTimeout, false);
      }
      return value;
    }
  } finally {
    if (timeoutChanged) restoreBusyTimeout(db, savedTimeout, true);
    syncTxActive.delete(db);
  }
}
