// 北冥引擎 · 原子写文件（仅 Node 标准库）。
// 唯一随机后缀的临时文件：`open('wx')` 独占创建 → 写入 → `fsync` → `close` → `rename` 覆盖目标。
// 临时名 = `<目标名>.<pid>-<hrtime>-<randomBytes>.tmp`，同目录、同文件系统，两个写者永远不会共用同一个临时文件；
// 任何一步失败都删掉本次的临时文件再抛出，目标文件保持原样（要么是旧内容，要么是完整的新内容）。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import syncFs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const IS_WINDOWS = process.platform === 'win32';
/** Win32 瞬态文件冲突错误码（其余错误及非 win32 平台一律 fail-closed 立即抛出）。 */
export const WINDOWS_TRANSIENT_FS_CODES = Object.freeze(new Set(['EPERM', 'EBUSY', 'EACCES']));
/** Win32 递归删除瞬态错误码：在基础集合上补充 NTFS delete-pending 目录常见的 ENOTEMPTY。 */
const WINDOWS_TRANSIENT_RM_RECURSIVE_CODES = Object.freeze(new Set([...WINDOWS_TRANSIENT_FS_CODES, 'ENOTEMPTY']));
const WINDOWS_RENAME_RETRY = WINDOWS_TRANSIENT_FS_CODES;
const SETIMMEDIATE_RETRIES = 8;
const RENAME_DELAYS_MS = [2, 4, 6, 10, 15, 20, 25, 30, 35, ...Array(41).fill(40)]; // 第二阶段 50 档

// 退避序列：显式 delaysMs 优先，否则是 baseDelayMs 起步、maxDelayMs 封顶的指数序列。
// maxRetries 独立默认，baseDelayMs / maxDelayMs 无论有没有传 maxRetries 都生效：只传上限时不得回落到硬编码默认序列。
const DEFAULT_MAX_RETRIES = 5; // 配合默认 10/200 即 [10, 20, 40, 80, 160]
function resolveBackoffDelays({ delaysMs, maxRetries = DEFAULT_MAX_RETRIES, baseDelayMs = 10, maxDelayMs = 200 } = {}) {
  if (Array.isArray(delaysMs)) return delaysMs;
  return Array.from({ length: Math.max(0, maxRetries) }, (_, i) => Math.min(maxDelayMs, baseDelayMs * (2 ** i)));
}

// 同步原语不内置阻塞等待（INV-05 / REL-02：foundation 不得冻住主线程），调用方必须显式注入 sleepSync。
// 缺省即 fail-closed，挡住「忘传 sleeper → 0ms 空转耗尽重试」的静默回归；生产路径优先用异步 fsRetryRename / fsRetryRm。
function requireSleepSync(sleepSync, name) {
  if (typeof sleepSync !== 'function') throw new TypeError(`${name}: 必须显式传入 sleepSync（同步退避会阻塞调用线程，core 不内置阻塞等待）；生产路径请改用异步 fsRetryRename / fsRetryRm`);
}

/** 原子写失败。`stage` 是出错的步骤，`cause` 是底层错误，`cleanupErrors` 是清理临时文件时又出的错。 */
export class AtomicWriteError extends Error {
  constructor(stage, { target, temp, cause, cleanupErrors = [] }) {
    const detail = cleanupErrors.length ? `；清理临时文件也失败：${cleanupErrors.map((e) => e.message).join('；')}` : '';
    super(`原子写入失败（${stage}）：${target}${detail}`, { cause });
    this.name = 'AtomicWriteError';
    this.code = cause?.code ?? 'ATOMIC_WRITE_FAILED';
    this.stage = stage;
    this.target = target;
    this.temp = temp;
    this.cleanupErrors = cleanupErrors;
  }
}

function resolveTarget(targetPath) {
  if (typeof targetPath !== 'string' || targetPath.trim() === '') throw new TypeError('atomicWriteFile: targetPath 必须是非空字符串');
  return path.resolve(targetPath);
}

/** 临时文件名的随机段：pid + 单调高分辨率时间 + 密码学随机字节。 */
export function atomicTempSuffix() {
  return `${process.pid}-${process.hrtime.bigint().toString(36)}-${randomBytes(6).toString('hex')}`;
}

/** 目标文件 `targetPath` 对应的临时文件完整路径（只算名字，不创建）。 */
export function atomicTempPath(targetPath) {
  const target = resolveTarget(targetPath);
  return path.join(path.dirname(target), `${path.basename(target)}.${atomicTempSuffix()}.tmp`);
}

/** 文件名是否像原子写留下的临时文件（崩溃后清扫用）。 */
export function isAtomicTempName(name) {
  return /^.+\.\d+-[0-9a-z]+-[0-9a-f]{12}\.tmp$/.test(name);
}

/** 同步 rename 交接，带 Windows EPERM/EACCES/EBUSY 重试（与 atomicWriteFile 内嵌循环同一条规则）。 */
export function renameSyncWithRetry(temp, target) {
  for (let attempt = 0; ; attempt++) {
    try { syncFs.renameSync(temp, target); return; } catch (err) {
      if (!IS_WINDOWS || !WINDOWS_RENAME_RETRY.has(err.code) || attempt >= SETIMMEDIATE_RETRIES) throw err;
      if (attempt === 0 && syncFs.lstatSync(target, { throwIfNoEntry: false })?.isDirectory()) throw err;
    }
  }
}

export function atomicWriteFileSync(targetPath, data, opts = {}) {
  const target = resolveTarget(targetPath);
  const dir = path.dirname(target);
  const temp = atomicTempPath(target);
  let fd, created = false, stage = 'mkdir';
  try {
    if (opts.mkdir) syncFs.mkdirSync(dir, { recursive: true });
    stage = 'open';
    const preserve = opts.mode === undefined && !IS_WINDOWS
      ? syncFs.statSync(target, { throwIfNoEntry: false }) : undefined;
    const mode = preserve ? preserve.mode & 0o777 : opts.mode;
    fd = syncFs.openSync(temp, 'wx', mode ?? 0o666);
    created = true;
    if (!IS_WINDOWS && mode !== undefined) syncFs.fchmodSync(fd, mode);
    stage = 'write';
    syncFs.writeFileSync(fd, data, opts.encoding);
    stage = 'fsync';
    syncFs.fsyncSync(fd);
    syncFs.closeSync(fd);
    fd = undefined;
    stage = 'rename';
    renameSyncWithRetry(temp, target);
    created = false;
    if (!IS_WINDOWS && opts.fsyncDir !== false) {
      stage = 'fsyncDir';
      fd = syncFs.openSync(dir, 'r');
      syncFs.fsyncSync(fd);
      syncFs.closeSync(fd);
      fd = undefined;
    }
  } catch (cause) {
    const cleanupErrors = [];
    if (fd !== undefined) try { syncFs.closeSync(fd); } catch (err) { cleanupErrors.push(err); }
    if (created) try { syncFs.unlinkSync(temp); } catch (err) { if (err.code !== 'ENOENT') cleanupErrors.push(err); }
    throw new AtomicWriteError(stage, { target, temp, cause, cleanupErrors });
  }
  return target;
}

async function syncDirectory(dir) {
  if (IS_WINDOWS) return; // Windows 不能对目录句柄 fsync，rename 本身已原子
  const handle = await fs.open(dir, 'r');
  try { await handle.sync(); } finally { await handle.close(); }
}

async function cleanup(handle, temp) {
  const errors = [];
  if (handle) {
    try { await handle.close(); } catch (err) { errors.push(err); }
  }
  try { await fs.unlink(temp); } catch (err) { if (err.code !== 'ENOENT') errors.push(err); }
  return errors;
}

// Windows NTFS 上同进程对同一目标的并发 rename 会自踩踏；按目标键做轻量进程内排队，
// 只串行 rename 交接这一步，之前的 open / write / fsync / close 仍完全并发。
const winRenameQueues = new Map();

async function windowsRenameWithRetry(temp, target, signal) {
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted();
    try { return await fs.rename(temp, target); } catch (err) {
      if (!WINDOWS_RENAME_RETRY.has(err?.code) || attempt >= SETIMMEDIATE_RETRIES + RENAME_DELAYS_MS.length) throw err;
      // 目录目标在第一次失败时即 fail-fast，避免每次退避都额外开句柄。
      if (attempt === 0) {
        const targetStat = await fs.lstat(target).catch(() => null);
        if (targetStat?.isDirectory()) throw err;
      }
      // 首批让出跳过 Windows 定时器量化，与同进程 setImmediate 读者在句柄关闭后的空隙交错。
      if (attempt < SETIMMEDIATE_RETRIES) {
        await new Promise((resolve) => setImmediate(resolve));
        signal?.throwIfAborted();
        continue;
      }
      const delay = RENAME_DELAYS_MS[attempt - SETIMMEDIATE_RETRIES];
      const jitter = Math.floor(Math.random() * Math.max(1, Math.floor(delay / 2)));
      try { await sleep(delay + jitter, undefined, { signal }); }
      catch (cause) { signal?.throwIfAborted(); throw cause; }
    }
  }
}

export async function renameWithRetry(temp, target, signal) {
  signal?.throwIfAborted();
  if (!IS_WINDOWS) return fs.rename(temp, target);
  const key = path.resolve(target).toLowerCase();
  const prev = winRenameQueues.get(key);
  const slot = Promise.withResolvers();
  const tail = (async () => {
    try { await prev; await slot.promise; }
    finally { if (winRenameQueues.get(key) === tail) winRenameQueues.delete(key); }
  })();
  winRenameQueues.set(key, tail);
  try {
    if (prev && signal) {
      const cancelled = Promise.withResolvers();
      const onAbort = () => cancelled.reject(signal.reason);
      signal.addEventListener('abort', onAbort, { once: true });
      try { await Promise.race([prev, cancelled.promise]); }
      finally { signal.removeEventListener('abort', onAbort); }
    } else if (prev) {
      await prev;
    }
    return await windowsRenameWithRetry(temp, target, signal);
  } finally {
    slot.resolve();
  }
}

/**
 * 原子地把 `data` 写到 `targetPath`。
 * @param {string} targetPath 目标文件
 * @param {string|Buffer|Uint8Array|DataView} data 内容
 * @param {object} [opts]
 * @param {number} [opts.mode=0o666] 新建文件的权限位（已存在的目标文件保留原权限）
 * @param {string} [opts.encoding] `data` 是字符串时的编码
 * @param {boolean} [opts.mkdir=false] 目标目录不存在时一并创建
 * @param {boolean} [opts.fsyncDir=true] rename 之后 fsync 所在目录（Windows 上恒不执行）
 * @param {AbortSignal} [opts.signal] 中止信号：写入途中中止则丢弃临时文件，目标不变
 * @returns {Promise<string>} 目标文件的绝对路径
 */
export async function atomicWriteFile(targetPath, data, opts = {}) {
  const { encoding, mkdir = false, fsyncDir = !IS_WINDOWS, signal } = opts;
  signal?.throwIfAborted();
  const target = resolveTarget(targetPath);
  const dir = path.dirname(target);
  const temp = atomicTempPath(target);
  let handle = null;
  let created = false;
  let stage = 'mkdir';
  try {
    if (mkdir) await fs.mkdir(dir, { recursive: true });
    let mode = opts.mode;
    let preserveMode = null;
    if (mode === undefined) {
      mode = 0o666;
      if (!IS_WINDOWS) {
        stage = 'stat';
        try {
          preserveMode = (await fs.stat(target)).mode & 0o777;
          mode = preserveMode;
        } catch (err) { if (err.code !== 'ENOENT') throw err; }
      }
    }
    stage = 'open';
    handle = await fs.open(temp, 'wx', mode);
    created = true;
    if (preserveMode !== null) {
      stage = 'chmod';
      await handle.chmod(preserveMode); // open(mode) 会受 umask 影响，已有文件必须精确保留权限
    }
    stage = 'write';
    await handle.writeFile(data, encoding ? { encoding } : undefined);
    signal?.throwIfAborted(); // 中止的写入绝不提升为目标文件
    stage = 'fsync';
    await handle.sync();
    await handle.close();
    handle = null;
    stage = 'rename';
    signal?.throwIfAborted();
    await renameWithRetry(temp, target, signal);
  } catch (err) {
    // open('wx') 返回 EEXIST 时临时路径属于别的写者，绝不能删除；只有本次成功创建的才清。
    const cleanupErrors = created ? await cleanup(handle, temp) : [];
    if (!cleanupErrors.length && stage === 'rename' && signal?.aborted && err === signal.reason) throw err;
    throw new AtomicWriteError(stage, { target, temp, cause: err, cleanupErrors });
  }
  if (fsyncDir) {
    try { await syncDirectory(dir); } catch (cause) {
      // 目标文件已经换好，只是目录项还没落盘：如实报出，不回滚已完成的 rename
      throw new AtomicWriteError('fsyncDir', { target, temp, cause });
    }
  }
  return target;
}

/** `JSON.stringify(value, null, space)` 加换行后原子写入；无法序列化或结果为 undefined 时在碰磁盘前抛错。 */
export async function atomicWriteJson(targetPath, value, opts = {}) {
  const { space = 2, ...rest } = opts;
  const json = JSON.stringify(value, null, space);
  if (json === undefined) throw new TypeError('atomicWriteJson: value 必须能序列化成 JSON 值');
  return atomicWriteFile(targetPath, `${json}\n`, rest);
}

const WINDOWS_LINK_RETRIES = 3;

function isExactFileIdentity(st) {
  const inoOk = typeof st?.ino === 'bigint' ? st.ino > 0n : Number.isSafeInteger(st?.ino) && st.ino > 0;
  const devOk = typeof st?.dev === 'bigint' ? st.dev >= 0n : Number.isSafeInteger(st?.dev) && st.dev >= 0;
  return inoOk && devOk;
}

function hasHardlinkCount(st) {
  return typeof st?.nlink === 'bigint' ? st.nlink >= 2n : Number.isSafeInteger(st?.nlink) && st.nlink >= 2;
}

/** `target` 是否等于 `root` 或在其之下；两者都须是解析过符号链接的真实路径（Windows 下不分大小写）。路径围栏的唯一权威判定。 */
export function isPathInside(root, target) { const rel = path.relative(root, target); return rel.split(path.sep)[0] !== '..' && !path.isAbsolute(rel); }

/**
 * 不覆盖地建硬链：把普通文件 `sourcePath` 链接为 `targetPath`。目标只要已经存在（文件、目录、悬空符号链接都算）就拒绝，
 * 源与目标逐字节原样不动。链接本身由 `link(2)` 一步建立，这一步也不跟随目标、不覆盖，所以并发抢同一个名字时恰好一个成功。
 * `root` 必填：源与目标所在的目录解析完符号链接后都要还在 `root` 之内（`..` 与逐级符号链接逃出围栏一律拒绝）。
 * 建链后复核目标与源是同一个 inode：lstat 与 link 之间源被换成符号链接时（Linux 的 link 不跟随，会链到符号链接本身）撤掉新链再报错。
 * @param {string} sourcePath 普通文件（不能是符号链接）
 * @param {string} targetPath 尚不存在的路径，所在目录须已存在
 * @param {object} opts
 * @param {string} opts.root 源与目标的围栏目录
 * @param {AbortSignal} [opts.signal] 中止信号（只在建链前生效，已建好的硬链不回滚）
 * @param {boolean} [opts.fsyncDir] 非 Windows 默认 fsync 目标目录
 * @returns {Promise<string>} 目标文件的绝对路径；被拒绝时抛 `AtomicWriteError`，`code` 为 `EEXIST` / `EOUTSIDE_ROOT` / `ESOURCE_SYMLINK` 等
 */
export async function atomicLinkNoClobber(sourcePath, targetPath, { root, platform = process.platform, linkFn = fs.link, lstatFn = fs.lstat, sleepFn = sleep, fsyncDir = !IS_WINDOWS, signal } = {}) {
  signal?.throwIfAborted();
  if (typeof root !== 'string' || root.trim() === '') throw new TypeError('atomicLinkNoClobber: 必须传入 root（源与目标都要落在其内的目录），没有围栏就不做链接');
  if ([sourcePath, targetPath].some((p) => typeof p !== 'string' || p.trim() === '')) throw new TypeError('atomicLinkNoClobber: sourcePath / targetPath 必须是非空字符串');
  const source = path.resolve(sourcePath);
  const target = path.resolve(targetPath);
  const refuse = (code, detail) => Object.assign(new Error(detail), { code });
  const cleanupErrors = [];
  let stage = 'fence';
  try {
    const realRoot = await fs.realpath(root);
    for (const file of [source, target]) {
      if (!isPathInside(realRoot, await fs.realpath(path.dirname(file)))) throw refuse('EOUTSIDE_ROOT', `${file} 越出 root`);
    }
    stage = 'stat';
    // Windows NTFS 的 64 位 File Reference Number（16 位序列号 + 48 位 MFT 索引）常超过 2^53-1；
    // 必须用 bigint: true 才能避免相邻 MFT 索引在双精度 Number 中截断折叠到同一值。
    const src = await lstatFn(source, { bigint: true });
    if (src.isSymbolicLink()) throw refuse('ESOURCE_SYMLINK', '源是符号链接');
    if (!src.isFile()) throw refuse('ESOURCE_NOT_FILE', '源不是普通文件');
    // 目标已存在与 link() 自己报的 EEXIST 记同一个 stage：调用方只认 code === 'EEXIST'，不必区分是谁先拦下的
    stage = 'link';
    const exists = await lstatFn(target).then(() => true, (err) => { if (err.code !== 'ENOENT') throw err; return false; });
    if (exists) throw refuse('EEXIST', '目标已存在');
    stage = 'link';
    for (let attempt = 0; ; attempt++) {
      signal?.throwIfAborted();
      try { await linkFn(source, target); break; } catch (cause) {
        // EEXIST 永不重试：它正是这里要拦的「目标已存在」（lstat 之后才被别人建出来的也算）
        if (cause?.code === 'EEXIST' || platform !== 'win32' || !WINDOWS_TRANSIENT_FS_CODES.has(cause?.code) || attempt >= WINDOWS_LINK_RETRIES) throw cause;
        await sleepFn(RENAME_DELAYS_MS[attempt], undefined, { signal });
      }
    }
    stage = 'verify';
    const linked = await lstatFn(target, { bigint: true });
    if (!linked.isFile() || !isExactFileIdentity(src) || !isExactFileIdentity(linked) || !hasHardlinkCount(linked) || linked.ino !== src.ino || linked.dev !== src.dev) {
      await fsRetryRm(target, { force: true, platform, sleepFn }).catch((err) => cleanupErrors.push(err));
      throw refuse('ELINK_MISMATCH', '建出的硬链不指向源文件');
    }
    if (fsyncDir) { stage = 'fsyncDir'; await syncDirectory(path.dirname(target)); }
  } catch (cause) {
    throw new AtomicWriteError(stage, { target, cause, cleanupErrors });
  }
  return target;
}

/** 同步 rename 有界退避：仅 win32 且命中 retryCodes 时重试，目录目标首错即抛，其余错误与非 win32 零重试 fail-closed。sleepSync 必须显式注入（缺省抛 TypeError）。 */
export function fsRetryRenameSync(src, dst, opts = {}) {
  const { platform = process.platform, renameFn = syncFs.renameSync, lstatFn = syncFs.lstatSync, sleepSync, retryCodes = WINDOWS_TRANSIENT_FS_CODES, signal } = opts;
  requireSleepSync(sleepSync, 'fsRetryRenameSync');
  const delays = resolveBackoffDelays(opts);
  signal?.throwIfAborted();
  if (platform !== 'win32') return renameFn(src, dst);
  for (let attempt = 0; ; attempt += 1) {
    signal?.throwIfAborted();
    try { return renameFn(src, dst); } catch (err) {
      if (!retryCodes.has(err?.code) || attempt >= delays.length) throw err;
      if (attempt === 0) {
        let isDir = false;
        try { isDir = Boolean(lstatFn(dst, { throwIfNoEntry: false })?.isDirectory()); } catch { /* 保留原错 */ }
        if (isDir) throw err;
      }
      sleepSync(delays[attempt]);
    }
  }
}

/** 异步 rename 有界退避：仅 win32 且命中 retryCodes 时重试，响应 AbortSignal，其余错误与非 win32 零重试 fail-closed。 */
export async function fsRetryRename(src, dst, opts = {}) {
  const { platform = process.platform, renameFn = fs.rename, lstatFn = fs.lstat, sleepFn = sleep, retryCodes = WINDOWS_TRANSIENT_FS_CODES, signal } = opts;
  const delays = resolveBackoffDelays(opts);
  signal?.throwIfAborted();
  if (platform !== 'win32') return renameFn(src, dst);
  for (let attempt = 0; ; attempt += 1) {
    signal?.throwIfAborted();
    try { return await renameFn(src, dst); } catch (err) {
      if (!retryCodes.has(err?.code) || attempt >= delays.length) throw err;
      if (attempt === 0) {
        const st = await Promise.resolve().then(() => lstatFn(dst)).catch(() => null);
        if (st?.isDirectory()) throw err;
      }
      await sleepFn(delays[attempt], undefined, { signal });
      signal?.throwIfAborted();
    }
  }
}

/** 同步 rm 有界退避：仅 win32 且命中 retryCodes（recursive:true 默认含 ENOTEMPTY）时重试，非 win32 与非瞬态错误零重试 fail-closed。sleepSync 必须显式注入（缺省抛 TypeError）。 */
export function fsRetryRmSync(target, opts = {}) {
  const { recursive = false, force = false, platform = process.platform, rmFn = syncFs.rmSync, sleepSync, beforeRetry, signal } = opts;
  requireSleepSync(sleepSync, 'fsRetryRmSync');
  const retryCodes = opts.retryCodes ?? (recursive ? WINDOWS_TRANSIENT_RM_RECURSIVE_CODES : WINDOWS_TRANSIENT_FS_CODES);
  const rmOpts = { recursive, force };
  const delays = resolveBackoffDelays(opts);
  signal?.throwIfAborted();
  if (platform !== 'win32') return rmFn(target, rmOpts);
  // 统一走有界指数退避循环，不再分流原生 maxRetries fast-path：原生 rmSync 不重试 EACCES、
  // 无指数退避与 maxDelayMs 封顶，与 retryCodes/maxDelayMs 声明的契约不一致（M6 掏空即红的唯一权威路径）。
  for (let attempt = 0; ; attempt += 1) {
    signal?.throwIfAborted();
    try { return rmFn(target, rmOpts); } catch (err) {
      if (!retryCodes.has(err?.code) || attempt >= delays.length) throw err;
      beforeRetry?.(target, err, attempt);
      sleepSync(delays[attempt]);
    }
  }
}

/** 异步 rm 有界退避：仅 win32 且命中 retryCodes（recursive:true 默认含 ENOTEMPTY）时重试，响应 AbortSignal，非 win32 与非瞬态错误零重试 fail-closed。 */
export async function fsRetryRm(target, opts = {}) {
  const { recursive = false, force = false, platform = process.platform, rmFn = fs.rm, sleepFn = sleep, beforeRetry, signal } = opts;
  const retryCodes = opts.retryCodes ?? (recursive ? WINDOWS_TRANSIENT_RM_RECURSIVE_CODES : WINDOWS_TRANSIENT_FS_CODES);
  const rmOpts = { recursive, force };
  const delays = resolveBackoffDelays(opts);
  signal?.throwIfAborted();
  if (platform !== 'win32') return rmFn(target, rmOpts);
  for (let attempt = 0; ; attempt += 1) {
    signal?.throwIfAborted();
    try { return await rmFn(target, rmOpts); } catch (err) {
      if (!retryCodes.has(err?.code) || attempt >= delays.length) throw err;
      if (beforeRetry) await beforeRetry(target, err, attempt);
      await sleepFn(delays[attempt], undefined, { signal });
      signal?.throwIfAborted();
    }
  }
}
