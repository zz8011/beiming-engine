// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
// DirectorSpec v2 独立一键直吞 CLI 与 API：Fail-Closed 校验、编译 FilmIR / OTIO 并事务性原子落盘。
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, unlinkSync } from 'node:fs';
import { lstat, open, unlink } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { setTimeout as sleep } from 'node:timers/promises';
import { atomicWriteFile, atomicWriteJson } from '../foundation/atomic-fs.mjs';
import { isMain } from '../foundation/cli.mjs';
import {
  compileDirectorSpecToFilmIR,
  compileDirectorSpecToOtio,
  createDirectorSpecBackendRegistry,
  validateDirectorSpec,
} from '../kernel/director-spec.mjs';
import { CoreError, plainRecord } from '../kernel/errors.mjs';
import { compileFilmIR } from '../kernel/film-ir.mjs';

export const INGEST_RECEIPT_VERSION = 'beiming.directorspec.ingest_receipt.v1';
// 输入 JSON 体积上限：按句柄 fstat + 有界 readSync 双重把关，打开期间膨胀也读不进内存。
export const MAX_SPEC_BYTES = 8 * 1024 * 1024;

// Cross-Process Output Directory Lock：outDir 内原子锁文件（open 'wx' + PID/时间戳元数据），EEXIST 退避重试至超时 fail-closed，mtime 过期强拆 stale，finally 先关 fd 再 unlink（仅 win32 对 delete-pending EPERM/EBUSY/EACCES 做有界退避）。
const OUTDIR_LOCK_NAME = '.beiming-ingest.lock';
const LOCK_TIMEOUT_MS = 30_000;
const LOCK_STALE_MS = 30_000;
const LOCK_RETRY_MIN_MS = 4, LOCK_RETRY_MAX_MS = 60;
const WINDOWS_TRANSIENT_LOCK_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const WIN_LOCK_RETRY_DELAYS_MS = Object.freeze([0, 2, 5, 10, 20, 40, 80, 120]);
const DEFAULT_LOCK_FS = Object.freeze({ lstat, open, unlink });

const sha256Hex = data => createHash('sha256').update(data).digest('hex');

function serializeFilmIrInput(plan) {
  return {
    irVersion: plan.irVersion,
    id: plan.id,
    seed: plan.seed,
    output: { size: [...plan.output.size], fps: plan.output.fps, frames: plan.output.frames, colorSpace: plan.output.colorSpace },
    shots: plan.shots.map(({ deviceClass: _d, canonicalBackend: _c, ...rest }) => rest),
    ...(plan.events.length ? {
      events: plan.events.map(({ frame: _f, sampleIndex: _s, ...ev }) => ev),
    } : {}),
    extensions: plan.extensions,
  };
}

function jsonBytes(value) {
  return Buffer.from(`${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function resolveAllowedRoot(allowedRoot) {
  if (typeof allowedRoot !== 'string' || allowedRoot.trim().length === 0 || allowedRoot.includes('\0')) {
    throw new CoreError({ code: 'INVALID_ARGUMENT', path: '/allowedRoot', received: allowedRoot, expected: '非空且存在的允许根目录路径' });
  }
  try {
    const absRoot = path.resolve(allowedRoot);
    const realRoot = realpathSync(absRoot);
    if (!lstatSync(realRoot).isDirectory()) {
      throw new Error('NOT_DIRECTORY');
    }
    return { absRoot, realRoot };
  } catch (cause) {
    // 裸 Node 错误（ENOENT/TypeError 等）不得越过 API 边界。
    throw new CoreError({ code: 'INVALID_ARGUMENT', path: '/allowedRoot', received: allowedRoot, expected: '存在的允许根目录目录', message: `无法访问 allowedRoot: ${cause?.code ?? cause?.message}` });
  }
}

function readSpecFile(filePath, allowedRoot) {
  const invalidInput = (received, expected, message) => new CoreError({ code: 'INVALID_ARGUMENT', path: '/input', received, expected, ...(message ? { message } : {}) });
  const symlinkForbidden = (expected) => new CoreError({ code: 'DIRECTORSPEC_SYMLINK_FORBIDDEN', path: '/input', received: filePath, expected });
  if (typeof filePath !== 'string' || filePath.trim().length === 0 || filePath.includes('\0')) {
    throw invalidInput(filePath, '非空 DirectorSpec JSON 文件路径');
  }
  const resolved = path.resolve(filePath);
  let root = null;
  if (allowedRoot !== undefined) {
    root = resolveAllowedRoot(allowedRoot);
    if (!isWithinRoot(root.absRoot, resolved) && !isWithinRoot(root.realRoot, resolved)) {
      throw symlinkForbidden('位于允许目录内的输入文件');
    }
  }
  // 逐级核对父目录：任一非豁免父级是符号链接即拒绝（allowedRoot 自身及之上的软链祖先不越界扫）。
  const sysAncestors = root === null ? tmpSystemAncestors() : null;
  for (let cur = path.dirname(resolved); ; cur = path.dirname(cur)) {
    if (root !== null && (cur === root.absRoot || cur === root.realRoot)) break;
    let st;
    try {
      st = lstatSync(cur);
    } catch {
      break; // 父目录不可达时交给下面的 open 报 INVALID_ARGUMENT
    }
    if (st.isSymbolicLink() && !(sysAncestors?.has(cur) ?? false)) {
      throw symlinkForbidden('父目录链路不含符号链接的输入文件');
    }
    if (path.dirname(cur) === cur) break;
  }
  let fd;
  try {
    // O_NONBLOCK 防无写端 POSIX FIFO 在 openSync 阶段永久阻塞事件循环，交由 fstatSync(fd).isFile() 立即拒绝。
    fd = openSync(resolved, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  } catch (cause) {
    if (cause?.code === 'ELOOP') throw symlinkForbidden('非符号链接的普通 JSON 文件');
    throw invalidInput(filePath, '存在且可读的 DirectorSpec JSON 文件', `无法访问输入文件: ${cause?.code ?? cause?.message}`);
  }
  let raw;
  try {
    const fst = fstatSync(fd);
    if (!fst.isFile()) {
      throw invalidInput(filePath, '普通 JSON 文件');
    }
    if (fst.size > MAX_SPEC_BYTES) {
      throw invalidInput(`${fst.size} bytes`, `<= ${MAX_SPEC_BYTES} bytes`);
    }
    if (constants.O_NOFOLLOW === undefined) {
      // Windows 无 O_NOFOLLOW：打开后用路径 lstat 与句柄 fstat 对账，路径若被换成软链/其它文件即拒绝。
      const lst = lstatSync(resolved);
      if (lst.isSymbolicLink()) throw symlinkForbidden('非符号链接的普通 JSON 文件');
      if (!lst.isFile() || (fst.ino !== 0 && (lst.dev !== fst.dev || lst.ino !== fst.ino))) {
        throw invalidInput(filePath, '普通 JSON 文件', '输入文件在打开期间被替换');
      }
    }
    const buf = Buffer.allocUnsafe(Math.min(fst.size, MAX_SPEC_BYTES) + 1);
    let total = 0;
    for (;;) {
      const n = readSync(fd, buf, total, buf.length - total, null);
      if (n === 0) break;
      total += n;
      if (total > MAX_SPEC_BYTES) {
        throw invalidInput(`> ${MAX_SPEC_BYTES} bytes`, `<= ${MAX_SPEC_BYTES} bytes`, '输入文件超过体积上限');
      }
    }
    raw = buf.subarray(0, total);
  } catch (cause) {
    if (cause instanceof CoreError) throw cause;
    throw invalidInput(filePath, '存在且可读的 DirectorSpec JSON 文件', `无法读取输入文件: ${cause?.code ?? cause?.message}`);
  } finally {
    closeSync(fd);
  }
  let real;
  try {
    real = realpathSync(resolved);
  } catch (cause) {
    throw invalidInput(filePath, '存在且可读的 DirectorSpec JSON 文件', `无法解析输入文件真实路径: ${cause?.code ?? cause?.message}`);
  }
  if (root !== null && (real === root.realRoot || !isWithinRoot(root.realRoot, real))) {
    throw symlinkForbidden('位于允许目录内的输入文件');
  }
  let parsed;
  try {
    parsed = JSON.parse(raw.toString('utf8'));
  } catch (cause) {
    throw new CoreError({ code: 'INVALID_JSON', path: '/input', received: filePath, expected: '合法 UTF-8 JSON', message: `DirectorSpec JSON 解析失败: ${cause.message}` });
  }
  return { spec: parsed, inputPath: real, inputSha256: sha256Hex(raw) };
}

function isWithinRoot(realRoot, candidate) {
  const rel = path.relative(realRoot, candidate);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

// 仅放行系统临时目录之上的 OS 级符号链接（如 macOS /var -> /private/var、/tmp -> /private/tmp），避免误伤合法 mkdtempSync 路径。
function tmpSystemAncestors() {
  const allowed = new Set();
  if (process.platform === 'darwin') {
    allowed.add('/tmp');
    allowed.add('/var');
  }
  const tmpAbs = path.resolve(tmpdir());
  let realTmp;
  try { realTmp = realpathSync(tmpAbs); } catch { return allowed; }
  if (realTmp !== tmpAbs) {
    let cur = tmpAbs;
    while (true) {
      try { if (lstatSync(cur).isSymbolicLink()) allowed.add(cur); } catch { /* 忽略不可达祖先 */ }
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  }
  return allowed;
}

function assertWritableOutDir(outDir, allowedRoot) {
  if (typeof outDir !== 'string' || outDir.trim().length === 0 || outDir.includes('\0')) {
    throw new CoreError({ code: 'INVALID_ARGUMENT', path: '/outDir', received: outDir, expected: '非空且不含空字节的输出目录路径' });
  }
  let absRoot, realRoot;
  if (allowedRoot !== undefined) ({ absRoot, realRoot } = resolveAllowedRoot(allowedRoot));
  const resolved = path.resolve(outDir);
  if (allowedRoot !== undefined && !isWithinRoot(absRoot, resolved) && !isWithinRoot(realRoot, resolved)) {
    throw new CoreError({ code: 'DIRECTORSPEC_SYMLINK_FORBIDDEN', path: '/outDir', received: outDir, expected: '位于 allowedRoot 内的输出目录' });
  }
  const missingSegs = [];
  let deepestExisting = null;
  let cur = resolved;
  const sysAncestors = allowedRoot === undefined ? tmpSystemAncestors() : null;
  // 绕过 existsSync 直接逐级 lstatSync，拦截悬空 symlink 与任意父级 symlink 逃逸。
  while (true) {
    let st = null;
    try {
      st = lstatSync(cur);
    } catch (err) {
      if (err?.code !== 'ENOENT' && err?.code !== 'ENOTDIR') {
        throw new CoreError({ code: 'INVALID_ARGUMENT', path: '/outDir', received: outDir, expected: '可访问的普通目录路径', message: `无法访问输出目录: ${err?.code ?? err?.message}` });
      }
    }
    if (st) {
      if (!deepestExisting) deepestExisting = cur;
      // 到达 allowedRoot 即停止向上扫描（其上的软链祖先不属于 outDir 链路）；豁免软链检查仍要求 cur !== resolved。
      const atAllowedRoot = allowedRoot !== undefined && (cur === absRoot || cur === realRoot);
      const isRootBoundary = cur !== resolved && atAllowedRoot;
      const isSysLinkAllowed = cur !== resolved && sysAncestors !== null && sysAncestors.has(cur);
      if (st.isSymbolicLink()) {
        if (!isRootBoundary && !isSysLinkAllowed) {
          throw new CoreError({ code: 'DIRECTORSPEC_SYMLINK_FORBIDDEN', path: '/outDir', received: outDir, expected: '路径链路不含符号链接的普通目录' });
        }
      } else if (!st.isDirectory()) {
        throw new CoreError({ code: 'INVALID_ARGUMENT', path: '/outDir', received: outDir, expected: '普通目录路径（禁止常规文件或其他特殊文件）' });
      }
      if (atAllowedRoot) break;
    } else {
      missingSegs.unshift(path.basename(cur));
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  if (!deepestExisting) {
    throw new CoreError({ code: 'INVALID_ARGUMENT', path: '/outDir', received: outDir, expected: '具有存在父目录的输出路径' });
  }
  const targetReal = path.join(realpathSync(deepestExisting), ...missingSegs);
  if (allowedRoot !== undefined && !isWithinRoot(realRoot, targetReal)) {
    throw new CoreError({ code: 'DIRECTORSPEC_SYMLINK_FORBIDDEN', path: '/outDir', received: outDir, expected: '位于 allowedRoot 内的输出目录' });
  }
  if (missingSegs.length > 0) {
    mkdirSync(resolved, { recursive: true });
  }
  const postStat = lstatSync(resolved);
  if (postStat.isSymbolicLink()) {
    throw new CoreError({ code: 'DIRECTORSPEC_SYMLINK_FORBIDDEN', path: '/outDir', received: outDir, expected: '非符号链接的普通目录路径' });
  }
  if (!postStat.isDirectory()) {
    throw new CoreError({ code: 'INVALID_ARGUMENT', path: '/outDir', received: outDir, expected: '普通目录路径（禁止常规文件或其他特殊文件）' });
  }
  const finalReal = realpathSync(resolved);
  if (allowedRoot !== undefined && !isWithinRoot(realRoot, finalReal)) {
    throw new CoreError({ code: 'DIRECTORSPEC_SYMLINK_FORBIDDEN', path: '/outDir', received: outDir, expected: '位于 allowedRoot 内的输出目录' });
  }
  return finalReal;
}

function lockError(code, received, expected, message) {
  return new CoreError({ code, path: '/outDir', received, expected, ...(message ? { message } : {}) });
}

async function waitLockRetry(delayMs, sleepFn) {
  // 首批零延迟走 setImmediate，避开 Windows 15.6ms 定时器量化让句柄尽快 close。
  if (delayMs === 0 && sleepFn === sleep) {
    await new Promise((resolve) => setImmediate(resolve));
    return;
  }
  await sleepFn(delayMs);
}

async function probeLockState(lockPath, stage, fsOps, isWindows) {
  let st;
  try {
    st = await fsOps.lstat(lockPath);
  } catch (err) {
    if (err?.code === 'ENOENT') return { kind: 'missing', stat: null, err: null };
    if (isWindows && WINDOWS_TRANSIENT_LOCK_CODES.has(err?.code)) return { kind: 'transient', stat: null, err };
    throw lockError('DIRECTORSPEC_OUTDIR_LOCK_FAILED', err?.code ?? err?.message, '可检查的目录排他锁文件', `输出目录锁${stage}失败: ${err?.message ?? err}`);
  }
  // lstat 不跟随：悬空/外指软链、目录、FIFO 一律 Fail-Closed，绝不重试、绝不 unlink 外部目标。
  if (st.isSymbolicLink() || !st.isFile()) {
    throw lockError('DIRECTORSPEC_SYMLINK_FORBIDDEN', OUTDIR_LOCK_NAME, '普通目录锁文件（禁止符号链接或目录）');
  }
  return { kind: 'file', stat: st, err: null };
}

/** 原子创建 outDir 排他锁；返回持有中的句柄，调用方必须在 finally 走 releaseOutDirLock。 */
export async function acquireOutDirLock(dir, { fsOps = DEFAULT_LOCK_FS, platform = process.platform, sleepFn = sleep, now = Date.now } = {}) {
  const isWindows = platform === 'win32';
  const lockPath = path.join(dir, OUTDIR_LOCK_NAME);
  const meta = `${JSON.stringify({ pid: process.pid, hostname: hostname(), created_at: new Date().toISOString() })}\n`;
  const deadline = now() + LOCK_TIMEOUT_MS;
  let winTransientAttempt = 0;
  const retryWinTransient = async (err, expected, label) => {
    const remain = deadline - now();
    if (!isWindows || !WINDOWS_TRANSIENT_LOCK_CODES.has(err?.code) || winTransientAttempt >= WIN_LOCK_RETRY_DELAYS_MS.length || remain <= 0) {
      throw lockError('DIRECTORSPEC_OUTDIR_LOCK_FAILED', err?.code ?? err?.message, expected, `${label}: ${err?.message ?? err}`);
    }
    const waitMs = Math.min(WIN_LOCK_RETRY_DELAYS_MS[winTransientAttempt++], Math.max(remain, 1));
    await waitLockRetry(waitMs, sleepFn);
  };
  for (let attempt = 0; ; attempt++) {
    // 预检 lstat（不跟随）：Windows NTFS 下 open('wx') 会跟随悬空软链并创建外部目标文件，必须先于 open 截断。
    const pre = await probeLockState(lockPath, '预检', fsOps, isWindows);
    if (pre.kind === 'transient') { await retryWinTransient(pre.err, '可检查的目录排他锁文件', '输出目录锁预检失败'); continue; }
    let handle;
    try {
      handle = await fsOps.open(lockPath, 'wx', 0o666);
      // 极端竞态复核：若 open 前瞬间被替换为软链或非普通文件，立即关句柄并 Fail-Closed（绝不 unlink）。
      await probeLockState(lockPath, '复核', fsOps, false);
      await handle.writeFile(meta, 'utf8');
      await handle.sync();
      return { lockPath, handle };
    } catch (err) {
      try { await handle?.close(); } catch { /* 保留主错误 */ }
      if (err instanceof CoreError) throw err;
      const errCode = err?.code;
      if (errCode !== 'EEXIST') {
        // Windows 上目录/软链占锁或 NTFS delete-pending 均可能抛 EPERM/EBUSY/EACCES，先 lstat 区分非普通文件。
        if (errCode === 'EPERM' || errCode === 'EBUSY' || errCode === 'EACCES' || errCode === 'EISDIR') {
          await probeLockState(lockPath, '检查', fsOps, isWindows);
        }
        await retryWinTransient(err, '可创建的目录排他锁文件', '输出目录锁创建失败');
        continue;
      }
      const remain = deadline - now();
      if (remain <= 0) {
        throw lockError('DIRECTORSPEC_OUTDIR_LOCK_TIMEOUT', OUTDIR_LOCK_NAME, `其它写入者在 ${LOCK_TIMEOUT_MS}ms 内释放锁（或清理 stale 锁）`, '获取输出目录排他锁超时（另一进程长时间占用同一 outDir）');
      }
      const check = await probeLockState(lockPath, '检查', fsOps, isWindows);
      if (check.kind === 'missing') continue; // 锁恰被释放，立即重试
      if (check.kind === 'transient') { await retryWinTransient(check.err, '可检查的目录排他锁文件', '输出目录锁检查失败'); continue; }
      if (now() - Number(check.stat.mtimeMs) > LOCK_STALE_MS) {
        try {
          await fsOps.unlink(lockPath);
          continue;
        } catch (unlinkErr) {
          if (unlinkErr?.code === 'ENOENT') continue; // 另一并发者已先清理 stale 锁，立即重试
          await retryWinTransient(unlinkErr, '可清理的过期目录排他锁文件', '清理过期输出目录锁失败');
          continue;
        }
      }
      winTransientAttempt = 0;
      const backoff = Math.min(LOCK_RETRY_MIN_MS * 2 ** attempt + Math.floor(Math.random() * LOCK_RETRY_MIN_MS), LOCK_RETRY_MAX_MS, Math.max(remain, 1));
      await sleepFn(Math.max(1, backoff));
    }
  }
}

/** 无条件释放锁：先关 fd 再删锁文件，仅 win32 句柄释放滞后按 EPERM/EBUSY/EACCES 退避重试，确保零残留锁文件。 */
export async function releaseOutDirLock(lock, { fsOps = DEFAULT_LOCK_FS, platform = process.platform, sleepFn = sleep } = {}) {
  const isWindows = platform === 'win32';
  try { await lock.handle.close(); } catch { /* 释放尽力而为；极端残留由 stale 检测兜底 */ }
  for (let attempt = 0; attempt < 6; attempt++) {
    try { await fsOps.unlink(lock.lockPath); return; } catch (err) {
      if (err?.code === 'ENOENT') return;
      if (!isWindows || !WINDOWS_TRANSIENT_LOCK_CODES.has(err?.code) || attempt === 5) return;
      await sleepFn(5 * (attempt + 1));
    }
  }
}

/** 以 outDir 目录级排他锁保护整个 backup -> stage/write -> receipt -> rollback 事务（跨进程/协程安全）。 */
async function withOutDirLock(outDir, fn, allowedRoot) {
  const dir = assertWritableOutDir(outDir, allowedRoot);
  const lock = await acquireOutDirLock(dir);
  try {
    return await fn(dir);
  } finally {
    await releaseOutDirLock(lock);
  }
}

// 预检全部目标文件并备份已有内容；任意步骤失败时恢复被覆盖文件并删除新建文件，保证输出三件套整体原子。
async function writeOutputsAtomic(outDir, entries, allowedRoot) {
  const dir = assertWritableOutDir(outDir, allowedRoot);
  const backups = new Map();
  for (const [name] of entries) {
    const target = path.join(dir, name);
    let st;
    try { st = lstatSync(target); } catch (err) {
      if (err?.code === 'ENOENT') continue;
      throw err;
    }
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new CoreError({ code: 'INVALID_ARGUMENT', path: `/outDir/${name}`, received: name, expected: '可覆盖的普通文件或不存在（禁止目录/符号链接）', message: `输出目标已存在且不是普通文件 (EISDIR): ${name}` });
    }
    backups.set(target, { data: readFileSync(target), mode: st.mode & 0o777 });
  }
  const created = [], overwritten = [];
  try {
    for (const [name, payload] of entries) {
      const target = path.join(dir, name);
      const isExisting = backups.has(target);
      await atomicWriteJson(target, payload, { mkdir: false });
      if (isExisting) overwritten.push(target);
      else created.push(target);
    }
  } catch (cause) {
    for (const target of overwritten.reverse()) {
      const backup = backups.get(target);
      try { await atomicWriteFile(target, backup.data, { mode: backup.mode, mkdir: false }); } catch { /* 保留主错误 */ }
    }
    for (const file of created) {
      try { unlinkSync(file); } catch { /* 保留主错误 */ }
    }
    throw cause;
  }
  return dir;
}

/** 校验并编译 DirectorSpec v2 为 FilmIR 与 OTIO 侧车，可选原子写入 outDir 并生成 ingest-receipt.json。 */
export async function ingestDirectorSpec(inputSpecOrPath, options = {}) {
  if (!plainRecord(options)) {
    throw new CoreError({ code: 'DIRECTORSPEC_INVALID_OPTIONS', path: '/options', received: typeof options, expected: '选项对象' });
  }
  const { outDir, allowedRoot, ...compilerOpts } = options;
  let loaded;
  if (typeof inputSpecOrPath === 'string') {
    loaded = readSpecFile(inputSpecOrPath, allowedRoot);
  } else if (plainRecord(inputSpecOrPath)) {
    if (allowedRoot !== undefined) resolveAllowedRoot(allowedRoot); // 对象输入不使用 allowedRoot，但非法值不得被静默忽略
    loaded = { spec: inputSpecOrPath, inputPath: null, inputSha256: sha256Hex(jsonBytes(inputSpecOrPath)) };
  } else {
    throw new CoreError({ code: 'INVALID_ARGUMENT', path: '/input', received: typeof inputSpecOrPath, expected: 'DirectorSpec 文件路径或纯对象' });
  }
  const validated = validateDirectorSpec(loaded.spec, compilerOpts);
  const filmIr = compileDirectorSpecToFilmIR(validated, compilerOpts);
  const revalidated = compileFilmIR(serializeFilmIrInput(filmIr), {
    backends: compilerOpts.backends ?? createDirectorSpecBackendRegistry(),
  });
  if (revalidated.lockHash !== filmIr.lockHash) {
    throw new CoreError({ code: 'VERIFY_DIGEST_MISMATCH', path: '/lockHash', received: revalidated.lockHash, expected: filmIr.lockHash });
  }
  const otio = compileDirectorSpecToOtio(validated, compilerOpts);
  const filmIrPayload = JSON.parse(JSON.stringify(filmIr, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)));
  const receipt = {
    schema_version: INGEST_RECEIPT_VERSION,
    spec_schema_version: validated.schema_version,
    film_id: filmIr.id,
    input_path: loaded.inputPath,
    input_sha256: loaded.inputSha256,
    outputs: {
      film_ir: { file: 'film-ir.json', sha256: sha256Hex(jsonBytes(filmIrPayload)) },
      timeline_otio: { file: 'timeline.otio', sha256: sha256Hex(jsonBytes(otio)) },
    },
    shots: filmIr.shots.length,
    events: filmIr.events.length,
    frames: filmIr.output.frames,
    fps: filmIr.output.fps,
    resolution: [...filmIr.output.size],
    lock_hash: filmIr.lockHash,
    validate_film_ir: 'pass',
  };
  let resolvedOutDir = null;
  if (outDir !== undefined) {
    resolvedOutDir = await withOutDirLock(outDir, (dir) => writeOutputsAtomic(dir, [
      ['film-ir.json', filmIrPayload],
      ['timeline.otio', otio],
      ['ingest-receipt.json', receipt],
    ], allowedRoot), allowedRoot);
  }
  return { ok: true, outDir: resolvedOutDir, receipt, filmIr: filmIrPayload, otio };
}

function parseCliArgs(argv) {
  const parsed = { input: undefined, outDir: undefined, allowHybridTier: false, refClass: undefined, json: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--input' && i + 1 < argv.length) parsed.input = argv[++i];
    else if (arg === '--out-dir' && i + 1 < argv.length) parsed.outDir = argv[++i];
    else if (arg === '--ref-class' && i + 1 < argv.length) parsed.refClass = argv[++i];
    else if (arg === '--allow-hybrid') parsed.allowHybridTier = true;
    else if (arg === '--json') parsed.json = true;
    else throw new CoreError({ code: 'INVALID_ARGUMENT', path: `/argv/${i}`, received: arg, expected: '--input <path> [--out-dir <dir>] [--allow-hybrid] [--ref-class <class>] [--json]' });
  }
  if (!parsed.input) {
    throw new CoreError({ code: 'INVALID_ARGUMENT', path: '/input', received: undefined, expected: '必须提供 --input <director.spec.v2.json>' });
  }
  return parsed;
}

async function runCli(argv) {
  let asJson = argv.includes('--json');
  try {
    const args = parseCliArgs(argv);
    asJson = args.json;
    const result = await ingestDirectorSpec(args.input, {
      ...(args.outDir !== undefined ? { outDir: args.outDir } : {}),
      ...(args.allowHybridTier ? { allowHybridTier: true } : {}),
      ...(args.refClass !== undefined ? { refClass: args.refClass } : {}),
    });
    const summary = { ok: true, out_dir: result.outDir, ...result.receipt };
    process.stdout.write(asJson
      ? `${JSON.stringify(summary)}\n`
      : `DirectorSpec v2 ingest OK: film_id=${summary.film_id} shots=${summary.shots} events=${summary.events} frames=${summary.frames} lock_hash=${summary.lock_hash}\n`);
    return 0;
  } catch (err) {
    const core = err instanceof CoreError ? err : new CoreError({ code: 'INVALID_ARGUMENT', path: '/ingest', received: err?.code ?? err?.name ?? 'error', expected: '可写输出目录与合法 DirectorSpec 输入', message: err?.message ?? String(err) });
    const compatPreflight = core.details?.compatPreflight;
    const payload = { ok: false, error: core.toJSON(), ...(compatPreflight ? { compatPreflight } : {}) };
    const out = asJson ? `${JSON.stringify(payload)}\n` : `DirectorSpec v2 ingest FAILED [${core.code}] ${core.path}: ${core.message}\n`;
    process.stderr.write(out);
    return core.exitCode || 1;
  }
}

if (isMain(import.meta.url)) {
  process.exitCode = await runCli(process.argv.slice(2));
}
