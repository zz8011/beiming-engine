// 北冥 API 服务进程收尾守卫：
// 1. superviseServerProcess：在独立监督进程中托管工作进程，即时响应 SIGINT/SIGTERM/SIGHUP/IPC stop，
//    硬截止路径零同步 ps/PowerShell（POSIX 直接按组/受管 PID 强杀，Windows 并发 taskkill 并限幅），隔离 stdout/stderr EPIPE。
// 2. installServerShutdown：收尾期屏蔽抢先 process.exit，预热共享内存看门狗（直读受管 PID 与监督存活），
//    监听监督 IPC 断开防 Windows 按 PID 停服务留孤儿，并原子写出定长计量回执（BEIMING_USAGE_RECEIPT）。
import { execFile, execFileSync, spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { createLogger } from '../../core/foundation/logger.mjs';
import { listManagedEntries, listManagedPids, onManagedPidChange } from '../host/page/gpu.mjs';
const logger = createLogger({ stage: 'shutdown' }), STDERR_SAFE_CODES = new Set(['EPIPE', 'ERR_STREAM_WRITE_AFTER_END', 'EBADF']), // 脱离 attachStdioGuard 时可吞的断管类错误码
  report = (error, code) => { if (!process.stderr.writable || process.stderr.writableEnded) return; try { logger.error(error, { code }); } catch (e) { if (!STDERR_SAFE_CODES.has(e?.code)) throw e; } }, reportUnexpected = (error, code, expected = []) => { if (!expected.includes(error?.code)) report(error, code); };
export const STOP_DEADLINE_MS = 30_000; export const watchdogStderrReport = (logger) => { const SAFE = new Set(['EPIPE', 'ERR_STREAM_WRITE_AFTER_END', 'EBADF']); return (error, code) => { if (!(process.stderr?.writable && !process.stderr.writableEnded)) return; try { logger.error(error, { code }); } catch (e) { if (!SAFE.has(e?.code)) throw e; } }; }; // 看门狗 Worker 内联脚本专用的断管隔离写出口（主线程 report() 的 Worker 版，按 toString() 注入故必须自包含）：stderr 已断时跳过，写入抛出的断管类错误码吞掉、其余照常上抛——断管绝不阻断 killTrees() 与末尾 SIGKILL
// 主线程接手收尾后汇总、写回执等同步工作的上限：Windows CI 上实测同步写回执最长约 0.4 秒，留足余量；超过仍由看门狗强杀并清理进程树
export const FINALIZE_BUDGET_MS = 2_000;
// 看门狗在停机截止后多等这么久仍不见主线程进收尾，才按同步死锁强杀
export const WATCHDOG_LAG_MS = 200;
export const USAGE_RECEIPT_ENV = 'BEIMING_USAGE_RECEIPT';
const EXIT_SIGINT = 130, EXIT_SIGTERM = 143, EXISTING_USAGE_MAX_BYTES = 2 << 20, WATCHDOG_MAX_PIDS = 64;
const DISALLOWED_USAGE_EXTS = new Set([
  '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.py', '.rs', '.wgsl', '.wesl', '.glsl',
  '.sh', '.bash', '.zsh', '.ps1', '.bat', '.cmd', '.html', '.htm', '.css', '.md', '.txt',
  '.mp4', '.mov', '.mkv', '.webm', '.avi', '.wav', '.flac', '.mp3', '.aac', '.ogg',
  '.png', '.jpg', '.jpeg', '.webp', '.exr', '.gif', '.svg',
  '.ttf', '.otf', '.woff', '.woff2', '.stl', '.glb', '.gltf', '.blend',
  '.zip', '.tar', '.gz', '.7z', '.lock', '.toml', '.yaml', '.yml',
]);
function resolveCanonicalPath(p, depth = 0) {
  const abs = path.resolve(p);
  if (depth > 32) return abs;
  const parts = [];
  let cur = abs;
  for (;;) {
    try {
      const real = fs.realpathSync(cur);
      return parts.length ? path.join(real, ...parts.reverse()) : real;
    } catch (e) {
      if (e?.code !== 'ENOENT' && e?.code !== 'ENOTDIR') return abs;
      let lst;
      try { lst = fs.lstatSync(cur, { throwIfNoEntry: false }); } catch { return abs; }
      if (lst?.isSymbolicLink()) {
        const target = path.resolve(path.dirname(cur), fs.readlinkSync(cur));
        return resolveCanonicalPath(parts.length ? path.join(target, ...parts.reverse()) : target, depth + 1);
      }
      const parent = path.dirname(cur);
      if (parent === cur) return abs;
      parts.push(path.basename(cur));
      cur = parent;
    }
  }
}

function isVerifiedUsageRecord(j) {
  if (!j || typeof j !== 'object' || Array.isArray(j)) return false;
  if (j.schemaVersion !== 1 || typeof j.command !== 'string' || !j.command.trim()) return false;
  return Boolean((j.usage && typeof j.usage === 'object' && !Array.isArray(j.usage) && typeof j.usage.final === 'boolean')
    || (j.metered === true && typeof j.final === 'boolean'));
}

/** 守卫独立回执目标路径：隔离全部 FS 探测，拒末级与任意现存祖先悬空符号链接、非目录、源码/媒体扩展名与未核验文件 */
export function checkUsageTargetSafety(file) {
  try {
    if (typeof file !== 'string' || !file.trim()) return { ok: false, reason: '回执路径为空' };
    const abs = path.resolve(file.trim());
    const rawExt = path.extname(abs).toLowerCase();
    if (DISALLOWED_USAGE_EXTS.has(rawExt)) return { ok: false, reason: `禁止向源码或媒体文件扩展名写入计量记录（${rawExt}）` };
    if (fs.lstatSync(abs, { throwIfNoEntry: false })?.isSymbolicLink()) return { ok: false, reason: '目标路径是符号链接，拒绝写入或替换' };
    for (let cur = path.dirname(abs), prev = ''; cur !== prev; prev = cur, cur = path.dirname(cur)) {
      let lst;
      try { lst = fs.lstatSync(cur, { throwIfNoEntry: false }); } catch (e) { return { ok: false, reason: `目标祖先路径不可访问（${e?.code ?? 'error'}）` }; }
      if (!lst) continue;
      if (lst.isSymbolicLink()) {
        let st = null;
        try { st = fs.statSync(cur, { throwIfNoEntry: false }); } catch { st = null; }
        if (!st) return { ok: false, reason: '目标祖先目录包含悬空符号链接，拒绝写入' };
        if (!st.isDirectory()) return { ok: false, reason: '目标祖先符号链接未指向目录，拒绝写入' };
      } else if (!lst.isDirectory()) {
        return { ok: false, reason: '目标祖先路径已存在且不是目录' };
      }
    }
    const canonParent = resolveCanonicalPath(path.dirname(abs));
    const parentStat = fs.statSync(canonParent, { throwIfNoEntry: false });
    if (parentStat && !parentStat.isDirectory()) return { ok: false, reason: '目标父路径已存在且不是目录' };
    const resolvedTarget = path.join(canonParent, path.basename(abs));
    const targetExt = path.extname(resolvedTarget).toLowerCase();
    if (DISALLOWED_USAGE_EXTS.has(targetExt)) return { ok: false, reason: `禁止向源码或媒体文件扩展名写入计量记录（${targetExt}）` };
    if (fs.lstatSync(resolvedTarget, { throwIfNoEntry: false })?.isSymbolicLink()) return { ok: false, reason: '解析后的目标路径是符号链接，拒绝写入或替换' };
    const st = fs.statSync(resolvedTarget, { throwIfNoEntry: false });
    if (st) {
      if (!st.isFile()) return { ok: false, reason: '目标路径已存在且不是常规文件' };
      if (st.size > EXISTING_USAGE_MAX_BYTES) return { ok: false, reason: '目标文件过大，拒绝覆盖' };
      let parsed = null;
      try { parsed = JSON.parse(fs.readFileSync(resolvedTarget, 'utf8')); } catch (error) { if (!(error instanceof SyntaxError)) throw error; }
      if (!isVerifiedUsageRecord(parsed)) return { ok: false, reason: '目标路径已存在且不是已核验的计量记录' };
    }
    return { ok: true, target: resolvedTarget, dir: canonParent, reason: null };
  } catch (e) {
    return { ok: false, reason: `回执路径校验失败（${e?.code ?? e?.message ?? 'unknown'}）` };
  }
}

export function compactUsageRecords(records, limit = 128) {
  if (!Array.isArray(records) || records.length === 0) return [];
  if (records.length <= limit) return records;
  const head = Math.floor((limit - 1) / 2), tail = limit - 1 - head, mid = records.slice(head, records.length - tail);
  let omittedFinal = 0, omittedGap = 0, omittedMs = 0, omittedFrames = 0;
  for (const r of mid) {
    if (r?.status === 'final') {
      omittedFinal += 1;
      if (Number.isFinite(r.gpuSeconds)) omittedMs += Math.round(r.gpuSeconds * 1000);
      if (Number.isSafeInteger(r.renderedFrames)) omittedFrames += r.renderedFrames;
    } else omittedGap += 1;
  }
  return [
    ...records.slice(0, head),
    { summarized: true, omittedCount: mid.length, omittedFinal, omittedGap, gpuSeconds: +(omittedMs / 1000).toFixed(3), renderedFrames: omittedFrames },
    ...records.slice(records.length - tail),
  ];
}

/** 原子写出独立定长计量回执（BEIMING_USAGE_RECEIPT）；全程异常隔离 */
export function writeUsageReceipt(body, { file = process.env[USAGE_RECEIPT_ENV] } = {}) {
  let tmp = null, fd = null;
  try {
    if (typeof file !== 'string' || !file.trim()) return false;
    const safety = checkUsageTargetSafety(file);
    if (!safety.ok) return false;
    const target = safety.target;
    const payload = {
      schemaVersion: 1,
      command: String(body?.command || 'beiming/api/cli.mjs serve'),
      metered: true,
      final: Boolean(body?.final),
      ...(body?.cost && { cost: body.cost }),
      ...(body?.costGap && { costGap: body.costGap }),
      ...(body?.partialCost && { partialCost: body.partialCost }),
      ...(Array.isArray(body?.usageRecords) && body.usageRecords.length > 0 && { usageRecords: compactUsageRecords(body.usageRecords) }),
    };
    fs.mkdirSync(safety.dir, { recursive: true });
    for (let i = 0; i < 16; i++) {
      const cand = `${target}.${process.pid}-${randomBytes(6).toString('hex')}.tmp`;
      try { fd = fs.openSync(cand, 'wx'); tmp = cand; break; } catch (e) { if (e?.code !== 'EEXIST') throw e; }
    }
    if (!tmp) return false;
    fs.writeFileSync(fd, `${JSON.stringify(payload, null, 2)}\n`);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmp, target);
    return true;
  } catch (error) { report(error, 'shutdown.usage-receipt-write');
    if (fd !== null) { try { fs.closeSync(fd); } catch (closeError) { reportUnexpected(closeError, 'shutdown.usage-receipt-close', ['EBADF']); } }
    if (tmp) { try { fs.rmSync(tmp, { force: true }); } catch (rmError) { reportUnexpected(rmError, 'shutdown.usage-receipt-cleanup', ['ENOENT']); } }
    return false;
  }
}

function listWindowsDirectChildren(parentPid, execFileSyncImpl = execFileSync) {
  if (!Number.isSafeInteger(parentPid) || parentPid <= 1) return [];
  try {
    const out = execFileSyncImpl('powershell', ['-NoProfile', '-NonInteractive', '-Command', `(Get-CimInstance Win32_Process -Filter 'ParentProcessId=${parentPid}').ProcessId`], { encoding: 'utf8', windowsHide: true, timeout: 3000 });
    return out.split(/\s+/).map(Number).filter((p) => Number.isSafeInteger(p) && p > 4 && p !== parentPid);
  } catch { return []; }
}

function parsePosixDescendants(psOutput, parentPid, extraRoots = [], { includeChildrenOfParent = true, ownPid = process.pid } = {}) {
  const rows = [], byPid = new Map(), kids = new Map();
  for (const line of String(psOutput ?? '').split('\n')) {
    const p = line.trim().split(/\s+/).map(Number);
    if (p.length !== 3 || !p.every(Number.isFinite)) continue;
    const row = { pid: p[0], ppid: p[1], pgid: p[2] };
    rows.push(row); byPid.set(row.pid, row); (kids.get(row.ppid) ?? kids.set(row.ppid, []).get(row.ppid)).push(row);
  }
  const own = byPid.get(parentPid) ?? byPid.get(ownPid), selfRow = byPid.get(ownPid);
  const protectedPids = new Set([1, parentPid, ownPid]), protectedGroups = new Set([0, 1]);
  if (own?.pgid > 1) protectedGroups.add(own.pgid);
  if (selfRow?.pgid > 1) protectedGroups.add(selfRow.pgid);
  for (let cur = own?.ppid, d = 0; cur > 1 && d < 64; d += 1) {
    protectedPids.add(cur);
    const anc = byPid.get(cur);
    if (anc?.pgid > 1) protectedGroups.add(anc.pgid);
    cur = anc?.ppid ?? 0;
  }
  const descendants = new Map(), queue = includeChildrenOfParent ? [parentPid] : [];
  for (const pid of extraRoots) if (!protectedPids.has(pid)) { descendants.set(pid, byPid.get(pid) ?? { pid, ppid: 0, pgid: 0 }); queue.push(pid); }
  while (queue.length) for (const ch of kids.get(queue.shift()) ?? []) if (!protectedPids.has(ch.pid) && !descendants.has(ch.pid)) { descendants.set(ch.pid, ch); queue.push(ch.pid); }
  const ownedGroups = new Set();
  for (const d of descendants.values()) if (d.pgid === d.pid && d.pgid > 1 && !protectedGroups.has(d.pgid)) ownedGroups.add(d.pgid);
  for (const r of rows) if (ownedGroups.has(r.pgid) && !protectedPids.has(r.pid) && !descendants.has(r.pid)) descendants.set(r.pid, r);
  return { descendants, ownedGroups };
}

/** 跨平台同步清理受管子进程树：Windows taskkill /T /F；POSIX 仅按父子关系与自建进程组强杀，绝不误伤共享组旁观进程 */
export function killManagedProcessTrees({
  parentPid = process.pid, managedPids = listManagedPids(), includeChildrenOfParent = true,
  platform = process.platform, psTimeoutMs = 5000, execFileSyncImpl = execFileSync, spawnSyncImpl = spawnSync, killImpl = process.kill.bind(process),
} = {}) {
  const roots = new Set();
  for (const p of managedPids ?? []) if (Number.isSafeInteger(p) && p > 1 && p !== process.pid && p !== parentPid) roots.add(p);
  if (platform === 'win32') {
    if (includeChildrenOfParent) for (const ch of listWindowsDirectChildren(parentPid, execFileSyncImpl)) roots.add(ch);
    let count = 0;
    for (const pid of roots) { try { spawnSyncImpl('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true, timeout: 3000 }); count += 1; } catch (error) { reportUnexpected(error, 'shutdown.taskkill', ['ESRCH']); } }
    return count;
  }
  let out;
  try { out = execFileSyncImpl('ps', ['-A', '-o', 'pid=,ppid=,pgid='], { encoding: 'utf8', timeout: psTimeoutMs }); }
  catch (error) { report(error, 'shutdown.process-scan'); for (const pid of roots) { try { killImpl(pid, 'SIGKILL'); } catch (killError) { reportUnexpected(killError, 'shutdown.process-kill', ['ESRCH']); } } return roots.size; }
  const { descendants, ownedGroups } = parsePosixDescendants(out, parentPid, [...roots], { includeChildrenOfParent });
  for (const g of ownedGroups) { try { killImpl(-g, 'SIGKILL'); } catch (error) { reportUnexpected(error, 'shutdown.process-group-kill', ['ESRCH']); } }
  for (const pid of descendants.keys()) { try { killImpl(pid, 'SIGKILL'); } catch (error) { reportUnexpected(error, 'shutdown.process-kill', ['ESRCH']); } }
  return descendants.size;
}

export const killDescendantTrees = (parentPid = process.pid) => killManagedProcessTrees({ parentPid });

function killEntriesFastPosix(entries, protectedPids = new Set([1, process.pid])) {
  for (const entry of entries) {
    const pid = entry?.pid;
    if (!Number.isSafeInteger(pid) || pid <= 1 || protectedPids.has(pid)) continue;
    if (entry.detached) { try { process.kill(-pid, 'SIGKILL'); } catch (error) { reportUnexpected(error, 'shutdown.process-group-kill', ['ESRCH']); } }
    try { process.kill(pid, 'SIGKILL'); } catch (error) { reportUnexpected(error, 'shutdown.process-kill', ['ESRCH']); }
  }
}

/**
 * 看门狗工作线程的守候循环。原样嵌进工作线程（Function#toString）运行；测试直接调用并注入依赖，逐步制造线程交错。
 * 共享状态 ctrl[0]：0 待命，1 守候截止，2 已停，3 主线程收尾中，4 看门狗已接管强杀。
 * 任何强杀（截止到点或孤儿到点）前都先用 CAS 把所见状态改成 4：主线程同时接手收尾或停看门狗时只有一方成功。
 */
export function watchdogLoop({ ctrl, dl, now, supAlive, supervisorPid, graceNs, killTrees, wait }) {
  const takeOverKill = (from) => Atomics.compareExchange(ctrl, 0, from, 4) === from;
  let orphanDl = null;
  for (;;) {
    const st = Atomics.load(ctrl, 0);
    if (st === 2 || st === 4) return;
    if (st === 0) {
      if (supervisorPid > 1 && !supAlive()) {
        if (orphanDl === null) orphanDl = now() + graceNs;
        const left = orphanDl - now();
        if (left <= 0n) { if (takeOverKill(0)) { killTrees(); return; } continue; }
        wait(0, Math.max(1, Math.min(100, Math.ceil(Number(left) / 1e6))));
      } else wait(0, supervisorPid > 1 ? 100 : Infinity);
      continue;
    }
    // st 为 1（守候截止）或 3（主线程收尾中）
    const left = Atomics.load(dl, 0) - now();
    if (left <= 0n) { if (takeOverKill(st)) { killTrees(); return; } continue; }
    wait(st, Math.max(1, Math.min(250, Math.ceil(Number(left) / 1e6))));
  }
}

/**
 * 主线程这一侧对看门狗的操作（共享内存 + 工作线程句柄）。收尾结束只经 release 交还：
 * 看门狗已接管强杀（状态 4）时不终止它，主线程原地等它杀完，免得半途打断它的进程树清理。
 */
export function watchdogControl(sab, worker) {
  const ctrl = new Int32Array(sab, 0, 2), deadlineView = new BigInt64Array(sab, 8, 1);
  return {
    arm(deadlineNs) {
      if (Atomics.load(ctrl, 0) !== 0) return; // 收尾已在 runShutdown 里同步接手或停掉时不再重新上弦
      Atomics.store(deadlineView, 0, deadlineNs);
      if (Atomics.compareExchange(ctrl, 0, 0, 1) === 0) Atomics.notify(ctrl, 0, 1);
    },
    // 主线程接手收尾：强杀时限只延后不提前，原子地从待命或守候换成收尾中；看门狗已接管强杀（状态 4）就不再换
    finalizing(budgetMs) {
      const want = process.hrtime.bigint() + BigInt(budgetMs) * 1_000_000n;
      if (want > Atomics.load(deadlineView, 0)) Atomics.store(deadlineView, 0, want);
      const st = Atomics.load(ctrl, 0);
      if ((st === 0 || st === 1) && Atomics.compareExchange(ctrl, 0, st, 3) === st) Atomics.notify(ctrl, 0, 1);
    },
    // 交还看门狗：没接管强杀就停掉它；已接管就等它杀完（它最后会杀本进程），超过 waitMs 仍没被杀才交回，按原路退出
    release(waitMs) {
      for (;;) {
        const st = Atomics.load(ctrl, 0);
        if (st === 2) return true;
        if (st === 4) { Atomics.wait(ctrl, 0, 4, waitMs); return false; }
        if (Atomics.compareExchange(ctrl, 0, st, 2) === st) {
          Atomics.notify(ctrl, 0, 1);
          worker.terminate().catch(() => {});
          return true;
        }
      }
    },
  };
}
function createPrewarmedWatchdog(parentPid = process.pid, { supervisorPid = null, workerDetached = false, supervisorGraceMs = 1500 } = {}) {
  try {
    const sab = new SharedArrayBuffer(16 + WATCHDOG_MAX_PIDS * 8);
    const ctrl = new Int32Array(sab, 0, 2), pidSlots = new Int32Array(sab, 16, WATCHDOG_MAX_PIDS * 2);
    const script = `import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { parentPort, workerData } from 'node:worker_threads'; import { createLogger } from ${JSON.stringify(new URL('../../core/foundation/logger.mjs', import.meta.url).href)};
const { sab, parentPid, supervisorPid, workerDetached, supervisorGraceMs, maxPids } = workerData;
const ctrl = new Int32Array(sab, 0, 2), dl = new BigInt64Array(sab, 8, 1), slots = new Int32Array(sab, 16, maxPids * 2);
const logger = createLogger({ stage: 'shutdown-watchdog' }), report = (${watchdogStderrReport.toString()})(logger), reportUnexpected = (error, code, expected = []) => { if (!expected.includes(error?.code)) report(error, code); };
const watchdogLoop = ${watchdogLoop.toString()};
const readManaged = () => {
  const n = Math.min(maxPids, Math.max(0, Atomics.load(ctrl, 1))), out = [];
  for (let i = 0; i < n; i++) { const pid = Atomics.load(slots, i * 2), f = Atomics.load(slots, i * 2 + 1); if (pid > 1 && pid !== parentPid) out.push({ pid, detached: (f & 1) === 1 }); }
  return out;
};
const supAlive = () => { if (!(supervisorPid > 1)) return true; try { process.kill(supervisorPid, 0); return true; } catch (e) { return e && e.code === 'EPERM'; } };
const killTrees = () => {
  const managed = readManaged();
  if (process.platform === 'win32') {
    for (const m of managed) { try { spawn('taskkill', ['/PID', String(m.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }).unref(); } catch (error) { reportUnexpected(error, 'watchdog.taskkill', ['ESRCH']); } }
    try { spawnSync('taskkill', ['/PID', String(parentPid), '/T', '/F'], { stdio: 'ignore', windowsHide: true, timeout: 250 }); } catch (error) { reportUnexpected(error, 'watchdog.taskkill', ['ESRCH']); }
    try { process.kill(parentPid, 'SIGKILL'); } catch (error) { reportUnexpected(error, 'watchdog.parent-kill', ['ESRCH']); }
    return;
  }
  for (const m of managed) { if (m.detached) { try { process.kill(-m.pid, 'SIGKILL'); } catch (error) { reportUnexpected(error, 'watchdog.process-group-kill', ['ESRCH']); } } try { process.kill(m.pid, 'SIGKILL'); } catch (error) { reportUnexpected(error, 'watchdog.process-kill', ['ESRCH']); } }
  if (workerDetached) { try { process.kill(-parentPid, 'SIGKILL'); } catch (error) { reportUnexpected(error, 'watchdog.parent-group-kill', ['ESRCH']); } try { process.kill(parentPid, 'SIGKILL'); } catch (error) { reportUnexpected(error, 'watchdog.parent-kill', ['ESRCH']); } return; }
  try {
    const rows = [], byPid = new Map(), kids = new Map();
    for (const l of execFileSync('ps', ['-A', '-o', 'pid=,ppid=,pgid='], { encoding: 'utf8', timeout: 200 }).split('\\n')) {
      const p = l.trim().split(/\\s+/).map(Number); if (p.length !== 3 || !p.every(Number.isFinite)) continue;
      const r = { pid: p[0], ppid: p[1], pgid: p[2] }; rows.push(r); byPid.set(r.pid, r);
      if (!kids.has(r.ppid)) kids.set(r.ppid, []); kids.get(r.ppid).push(r);
    }
    const own = byPid.get(parentPid), pPids = new Set([1, parentPid]), pGrps = new Set([0, 1]);
    if (own && own.pgid > 1) pGrps.add(own.pgid);
    for (let cur = own ? own.ppid : 0, d = 0; cur > 1 && d < 64; d++) { pPids.add(cur); const a = byPid.get(cur); if (a && a.pgid > 1) pGrps.add(a.pgid); cur = a ? a.ppid : 0; }
    const desc = new Map(), q = [parentPid];
    while (q.length) for (const c of kids.get(q.shift()) || []) if (!pPids.has(c.pid) && !desc.has(c.pid)) { desc.set(c.pid, c); q.push(c.pid); }
    const oGrps = new Set();
    for (const d of desc.values()) if (d.pgid === d.pid && d.pgid > 1 && !pGrps.has(d.pgid)) oGrps.add(d.pgid);
    for (const r of rows) if (oGrps.has(r.pgid) && !pPids.has(r.pid) && !desc.has(r.pid)) desc.set(r.pid, r);
    for (const g of oGrps) { try { process.kill(-g, 'SIGKILL'); } catch (error) { reportUnexpected(error, 'watchdog.process-group-kill', ['ESRCH']); } }
    for (const pid of desc.keys()) { try { process.kill(pid, 'SIGKILL'); } catch (error) { reportUnexpected(error, 'watchdog.process-kill', ['ESRCH']); } }
  } catch (error) { report(error, 'watchdog.process-scan'); }
  try { process.kill(parentPid, 'SIGKILL'); } catch (error) { reportUnexpected(error, 'watchdog.parent-kill', ['ESRCH']); }
};
parentPort.postMessage('ready');
watchdogLoop({
  ctrl, dl, now: () => process.hrtime.bigint(), supAlive, supervisorPid,
  graceNs: BigInt(supervisorGraceMs) * 1_000_000n, killTrees, wait: (v, ms) => Atomics.wait(ctrl, 0, v, ms),
});`;
    const worker = new Worker(new URL(`data:text/javascript,${encodeURIComponent(script)}`), {
      workerData: {
        sab, parentPid,
        supervisorPid: Number.isSafeInteger(supervisorPid) && supervisorPid > 1 ? supervisorPid : 0,
        workerDetached: Boolean(workerDetached), supervisorGraceMs: Math.max(200, Math.round(supervisorGraceMs)), maxPids: WATCHDOG_MAX_PIDS,
      },
    });
    worker.on('error', () => {});
    worker.unref();
    // 工作线程进入守候循环前回报一次就绪；起不来或先退出时给 false，等它的人不会挂住
    const ready = new Promise((resolve) => {
      worker.once('message', (m) => resolve(m === 'ready'));
      worker.once('error', () => resolve(false));
      worker.once('exit', () => resolve(false));
    });
    return {
      ready,
      setManaged(entries) {
        const list = Array.isArray(entries) ? entries.slice(0, WATCHDOG_MAX_PIDS) : [];
        let n = 0;
        for (const e of list) {
          const pid = Number(e?.pid);
          if (!Number.isSafeInteger(pid) || pid <= 1 || pid === parentPid) continue;
          Atomics.store(pidSlots, n * 2, pid);
          Atomics.store(pidSlots, n * 2 + 1, e?.detached ? 1 : 0);
          n += 1;
        }
        Atomics.store(ctrl, 1, n);
      },
      ...watchdogControl(sab, worker),
    };
  } catch { return { ready: Promise.resolve(false), setManaged() {}, arm() {}, finalizing() {}, release() { return true; } }; }
}

function receiptBodyFromSummary(command, summary, fallbackGap, { final = true, overrideInflightGap = false } = {}) {
  if (final && summary?.complete === true && summary.cost && !summary.costGap) {
    return { command, final: true, cost: summary.cost, ...(Array.isArray(summary.usageRecords) && summary.usageRecords.length > 0 && { usageRecords: summary.usageRecords }) };
  }
  const partial = summary?.partialCost ?? summary?.cost ?? null, rawGap = summary?.costGap;
  const costGap = (overrideInflightGap && (!rawGap || rawGap === 'jobs-still-running')) ? (fallbackGap || rawGap || 'cleanup-failed') : (rawGap || fallbackGap || 'cleanup-failed');
  return { command, final, costGap, ...(partial && { partialCost: partial }), ...(Array.isArray(summary?.usageRecords) && summary.usageRecords.length > 0 && { usageRecords: summary.usageRecords }) };
}

/** 兜底回执：确认回执还不存在或不是定稿才写；已是定稿、或读不准（例如一次 I/O 错误）就不写，免得把完整用量覆盖成不完整 */
export function writeFallbackReceipt(file, body) {
  const safety = checkUsageTargetSafety(file);
  if (!safety.ok) return false;
  let text;
  try { text = fs.readFileSync(safety.target, 'utf8'); } catch (e) { if (e?.code !== 'ENOENT') return false; }
  if (text !== undefined) {
    let parsed = null;
    try { parsed = JSON.parse(text); } catch (error) { if (!(error instanceof SyntaxError)) throw error; }
    if (parsed?.metered === true && parsed?.final === true) return false;
  }
  return writeUsageReceipt(body, { file });
}

// 监督进程硬截止时写兜底回执的子进程：从标准输入读完 { file, body } 才动回执。回执所在的卷卡死（包括内核里杀不掉的等待）只卡住它，不卡监督进程
const FALLBACK_WRITER_SRC = `import { writeFallbackReceipt } from ${JSON.stringify(import.meta.url)};
let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => { raw += d; });
process.stdin.on('end', () => { try { const { file, body } = JSON.parse(raw); process.exitCode = writeFallbackReceipt(file, body) ? 0 : 3; } catch { process.exitCode = 1; } });`;

function attachStdioGuard() {
  let outClosed = !process.stdout.writable || process.stdout.destroyed;
  let errClosed = !process.stderr.writable || process.stderr.destroyed;
  const onOut = () => { outClosed = true; }, onErr = () => { errClosed = true; };
  process.stdout.on('error', onOut); process.stdout.on('close', onOut);
  process.stderr.on('error', onErr); process.stderr.on('close', onErr);
  return {
    writeOut(chunk) { if (!outClosed && !process.stdout.destroyed && process.stdout.writable) { try { process.stdout.write(chunk, () => {}); } catch { outClosed = true; } } },
    writeErr(chunk) { if (!errClosed && !process.stderr.destroyed && process.stderr.writable) { try { process.stderr.write(chunk, () => {}); } catch { errClosed = true; } } },
    flushAndExit(realExit, code, capMs = 150) {
      let exited = false;
      const bye = () => { if (!exited) { exited = true; realExit(code); } };
      const canOut = !outClosed && !process.stdout.destroyed && process.stdout.writable;
      const canErr = !errClosed && !process.stderr.destroyed && process.stderr.writable;
      if (!canOut && !canErr) { bye(); return; }
      const t = setTimeout(bye, Math.max(10, capMs)); t.unref?.();
      const flushErr = () => { if (!canErr) { bye(); return; } try { process.stderr.write('', bye); } catch { bye(); } };
      if (!canOut) { flushErr(); return; }
      try { process.stdout.write('', flushErr); } catch { flushErr(); }
    },
    dispose() {
      process.stdout.removeListener('error', onOut); process.stdout.removeListener('close', onOut);
      process.stderr.removeListener('error', onErr); process.stderr.removeListener('close', onErr);
    },
  };
}

function startAsyncChildPreScan(targetPid, { timeoutMs = 2000, getExtraRoots = () => [], onFound } = {}) {
  if (!Number.isSafeInteger(targetPid) || targetPid <= 1) return { cancel() {} };
  const timeout = Math.max(50, Math.min(timeoutMs, 2000));
  let proc = null;
  try {
    proc = process.platform === 'win32'
      ? execFile('powershell', ['-NoProfile', '-NonInteractive', '-Command', `(Get-CimInstance Win32_Process -Filter 'ParentProcessId=${targetPid}').ProcessId`], { encoding: 'utf8', windowsHide: true, timeout }, (err, out) => {
        proc = null;
        const entries = [];
        if (!err && out) {
          for (const pid of out.split(/\s+/).map(Number)) {
            if (Number.isSafeInteger(pid) && pid > 4 && pid !== process.pid && pid !== targetPid) entries.push({ pid, detached: true });
          }
        }
        onFound?.(entries);
      })
      : execFile('ps', ['-A', '-o', 'pid=,ppid=,pgid='], { encoding: 'utf8', timeout }, (err, out) => {
        proc = null;
        const entries = [];
        if (!err && out) {
          const { descendants, ownedGroups } = parsePosixDescendants(out, targetPid, getExtraRoots(), { includeChildrenOfParent: true });
          for (const pid of descendants.keys()) entries.push({ pid, detached: ownedGroups.has(pid) });
        }
        onFound?.(entries);
      });
    proc.unref?.();
  } catch (error) { report(error, 'shutdown.async-prescan-start'); }
  return { cancel() { if (proc) { try { proc.kill('SIGKILL'); } catch (error) { reportUnexpected(error, 'shutdown.prescan-kill', ['ESRCH']); } proc = null; } } };
}

function killWindowsRootsConcurrent(roots, onDone, capMs = 120) {
  const list = [...roots].filter((pid) => Number.isSafeInteger(pid) && pid > 4 && pid !== process.pid);
  if (!list.length) { onDone(); return; }
  const killers = [];
  for (const pid of list) {
    try {
      const k = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      k.unref?.();
      killers.push(new Promise((r) => { k.once('exit', r); k.once('error', r); }));
    } catch (error) { reportUnexpected(error, 'shutdown.concurrent-taskkill-start', ['ESRCH']); }
  }
  if (!killers.length) { onDone(); return; }
  let settled = false;
  const done = () => { if (!settled) { settled = true; onDone(); } };
  const cap = setTimeout(done, capMs);
  cap.unref?.();
  Promise.allSettled(killers).then(() => { clearTimeout(cap); done(); });
}

/** 独立监督进程：即时接管停止信号，硬截止路径零同步 ps/串行 PowerShell，显式处理 stdout/stderr EPIPE */
export function superviseServerProcess({
  execPath = process.execPath, args, env = process.env, stopDeadlineMs = STOP_DEADLINE_MS,
  receiptFile = env[USAGE_RECEIPT_ENV] || null, command = 'beiming/api/cli.mjs serve',
} = {}) {
  const limitMs = Number.isFinite(stopDeadlineMs) && stopDeadlineMs > 0 ? Math.round(stopDeadlineMs) : STOP_DEADLINE_MS;
  const realExit = process.exit.bind(process), stdio = attachStdioGuard();
  if (receiptFile) writeUsageReceipt({ command, final: false }, { file: receiptFile });
  const workerDetached = process.platform !== 'win32';
  const child = spawn(execPath, args, { env, detached: workerDetached, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  child.stdout?.on('data', (c) => stdio.writeOut(c));
  child.stderr?.on('data', (c) => stdio.writeErr(c));

  let signalled = false, shuttingCode = null, finished = false, forcing = false, deadlineTimer = null, lastSummary = null, activeProbe = null;
  const workerManagedPids = new Map(), preScannedTargets = new Map();

  child.on('message', (msg) => {
    if (msg?.type === 'usage' && msg.summary && typeof msg.summary === 'object') lastSummary = msg.summary;
    else if (msg?.type === 'managed-pids' && Array.isArray(msg.entries)) {
      workerManagedPids.clear();
      for (const e of msg.entries) {
        const pid = Number(e?.pid);
        if (Number.isSafeInteger(pid) && pid > 1 && pid !== process.pid && pid !== child.pid) workerManagedPids.set(pid, { pid, detached: Boolean(e?.detached) });
      }
    }
  });

  const cancelProbe = () => { activeProbe?.cancel(); activeProbe = null; };
  const kickOffAsyncPreScan = () => {
    if (!child.pid || activeProbe) return;
    activeProbe = startAsyncChildPreScan(child.pid, {
      timeoutMs: limitMs,
      getExtraRoots: () => [...workerManagedPids.keys()],
      onFound: (entries) => { activeProbe = null; for (const e of entries) preScannedTargets.set(e.pid, e); },
    });
  };

  const finishWithExit = (code, flushCapMs = 150) => {
    if (finished) return;
    finished = true; clearTimeout(deadlineTimer); cancelProbe(); cleanupListeners();
    stdio.flushAndExit(realExit, code, flushCapMs);
  };
  const hasExited = (cp) => cp.exitCode !== null || cp.signalCode !== null;
  // 工作进程确实退出了才写兜底回执：它被杀之前可能刚好提交了定稿，先读后写会把定稿覆盖成不完整。
  // 等满 capMs 仍没退出（杀不掉）就不写，回执保持它自己最后写下的内容
  const afterWorkerExit = (capMs, onExit, onGiveUp) => {
    if (!child.pid || hasExited(child)) { onExit(); return; }
    const go = () => { clearTimeout(timer); onExit(); };
    const timer = setTimeout(() => { child.removeListener('exit', go); onGiveUp(); }, capMs);
    child.once('exit', go);
  };
  const startFallbackWriter = () => {
    try {
      const w = spawn(execPath, ['--input-type=module', '-e', FALLBACK_WRITER_SRC], { env, stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true });
      w.on('error', () => {});
      w.stdin.on('error', () => {});
      return w;
    } catch (error) { report(error, 'shutdown.fallback-writer-start'); return null; }
  };
  // 硬截止只做一次：先发出强杀，确认工作进程退出后再交给子进程写兜底回执；监督进程最多等收尾上限，到点按原码退出
  const forceTerminate = (code, gap) => {
    if (finished || forcing) return;
    forcing = true;
    clearTimeout(deadlineTimer); cancelProbe();
    let writer = null;
    // 放弃等待时结束写回执的子进程：它即使卡在内核里，这次调用一返回就会结束，不会迟到地把这一轮的兜底提交到之后复用同一路径的运行上
    const finish = () => {
      clearTimeout(budget);
      if (writer && !hasExited(writer)) { try { writer.kill('SIGKILL'); } catch (error) { reportUnexpected(error, 'shutdown.fallback-writer-kill', ['ESRCH']); } }
      finishWithExit(code, 25);
    };
    const budget = setTimeout(finish, FINALIZE_BUDGET_MS);
    const writeFallback = () => {
      if (!writer || hasExited(writer)) { finish(); return; }
      writer.once('exit', finish);
      writer.once('error', finish);
      try { writer.stdin.end(JSON.stringify({ file: receiptFile, body: receiptBodyFromSummary(command, lastSummary, gap, { final: false, overrideInflightGap: true }) })); } catch { finish(); }
    };
    const afterKill = () => afterWorkerExit(FINALIZE_BUDGET_MS / 2, writeFallback, finish);
    const combined = new Map([...preScannedTargets, ...workerManagedPids]);
    if (process.platform === 'win32') {
      const roots = new Set([...(child.pid ? [child.pid] : []), ...combined.keys()]);
      // 并发 taskkill /T /F 跑完再兜底 child.kill，避免工作进程先退出导致 /T 无法沿父子链清理后代；回调推后一拍，写回执的子进程已在下面拉起
      killWindowsRootsConcurrent(roots, () => setImmediate(() => { try { child.kill('SIGKILL'); } catch (error) { reportUnexpected(error, 'shutdown.worker-kill', ['ESRCH']); } afterKill(); }), 250);
    } else {
      killEntriesFastPosix(combined.values(), new Set([1, process.pid, child.pid].filter(Boolean)));
      if (child.pid) {
        if (workerDetached) { try { process.kill(-child.pid, 'SIGKILL'); } catch (error) { reportUnexpected(error, 'shutdown.worker-group-kill', ['ESRCH']); } }
        try { process.kill(child.pid, 'SIGKILL'); } catch (error) { reportUnexpected(error, 'shutdown.worker-kill', ['ESRCH']); }
      }
      try { child.kill('SIGKILL'); } catch (error) { reportUnexpected(error, 'shutdown.worker-kill', ['ESRCH']); }
    }
    if (receiptFile) writer = startFallbackWriter();
    if (process.platform !== 'win32') afterKill();
  };

  const onStop = (sig, explicitCode) => {
    const code = explicitCode ?? (sig === 'SIGINT' ? EXIT_SIGINT : EXIT_SIGTERM);
    if (finished) return;
    if (signalled) { forceTerminate(code, 'interrupted-force-exit'); return; }
    signalled = true; shuttingCode = code;
    kickOffAsyncPreScan();
    const deadlineNs = process.hrtime.bigint() + BigInt(limitMs) * 1_000_000n;
    const arm = () => {
      const leftMs = Number(deadlineNs - process.hrtime.bigint()) / 1e6;
      if (leftMs <= 0) { forceTerminate(code, 'shutdown-timeout'); return; }
      deadlineTimer = setTimeout(arm, Math.max(1, Math.ceil(leftMs)));
    };
    arm();
    try {
      if (child.connected) child.send({ type: 'stop', code, signal: sig, force: false });
      else if (process.platform !== 'win32' && child.pid) process.kill(child.pid, sig === 'SIGINT' ? 'SIGINT' : 'SIGTERM');
    } catch (error) { reportUnexpected(error, 'shutdown.stop-signal', ['ESRCH']); try { if (process.platform !== 'win32' && child.pid) process.kill(child.pid, 'SIGTERM'); } catch (killError) { reportUnexpected(killError, 'shutdown.stop-signal-fallback', ['ESRCH']); } }
  };

  const sigHandlers = [['SIGINT', () => onStop('SIGINT', EXIT_SIGINT)], ['SIGTERM', () => onStop('SIGTERM', EXIT_SIGTERM)], ['SIGHUP', () => onStop('SIGHUP', EXIT_SIGTERM)]];
  for (const [sig, fn] of sigHandlers) process.on(sig, fn);
  let onParentIpc = null;
  if (process.send) { onParentIpc = (m) => { if (m?.type === 'stop') onStop('SIGTERM', EXIT_SIGTERM); }; process.on('message', onParentIpc); process.channel?.unref?.(); }
  const cleanupListeners = () => { for (const [sig, fn] of sigHandlers) process.removeListener(sig, fn); if (onParentIpc) process.removeListener('message', onParentIpc); };

  return new Promise((resolve) => {
    child.once('error', () => { forceTerminate(signalled ? shuttingCode : 1, 'worker-spawn-failed'); resolve(); });
    child.once('exit', (code, signal) => {
      if (finished || forcing) return resolve();
      finishWithExit(signalled ? (code === EXIT_SIGINT || code === EXIT_SIGTERM ? code : shuttingCode) : (code ?? (signal ? 1 : 0)));
      resolve();
    });
  });
}

/** 为 API 服务进程安装信号、IPC 停止及监督断开收尾守卫 */
export function installServerShutdown({
  api = null, stopDeadlineMs = STOP_DEADLINE_MS, receiptFile = process.env[USAGE_RECEIPT_ENV] || null,
  command = 'beiming/api/cli.mjs serve', isSupervisedWorker = false,
} = {}) {
  const limitMs = Number.isFinite(stopDeadlineMs) && stopDeadlineMs > 0 ? Math.round(stopDeadlineMs) : STOP_DEADLINE_MS;
  const realExit = process.exit.bind(process), stdio = attachStdioGuard();
  const hasSupIpc = Boolean(isSupervisedWorker && process.send);
  let boundApi = api, signalled = false, closeStarted = false, finalized = false, pendingCode = null, activeDeadlineNs = null, disposed = false, mainTimer = null;
  let activePreScan = null, preScanDone = false;
  const preScannedTargets = new Map();
  const watchdog = createPrewarmedWatchdog(process.pid, {
    supervisorPid: hasSupIpc ? process.ppid : null,
    workerDetached: hasSupIpc && process.platform !== 'win32',
    supervisorGraceMs: Math.min(limitMs + 200, 3000),
  });
  watchdog.setManaged(listManagedEntries());
  const unsubscribePids = onManagedPidChange((entries) => watchdog.setManaged(entries));
  if (receiptFile) writeUsageReceipt({ command, final: false }, { file: receiptFile });

  const readSummary = (opts) => { try { return typeof boundApi?.usageSummary === 'function' ? boundApi.usageSummary(opts) : null; } catch { return null; } };
  const cancelPreScan = () => { activePreScan?.cancel(); activePreScan = null; };
  const exitFlushed = (code, capMs = 150) => { clearTimeout(mainTimer); cancelPreScan(); watchdog.release(FINALIZE_BUDGET_MS); stdio.flushAndExit(realExit, code, capMs); };
  // 硬截止/收尾清理绝不调用同步 PowerShell（避免卡死主线程被看门狗以退出码 1 抢杀）；Windows 仅对受管与异步预扫目标并发 taskkill，空集零外部进程
  const killOwnChildrenFast = (onDone, { allowPosixFallback = false } = {}) => {
    cancelPreScan();
    const combined = new Map();
    for (const e of preScannedTargets.values()) if (e?.pid > 1 && e.pid !== process.pid) combined.set(e.pid, e);
    for (const e of listManagedEntries()) if (e?.pid > 1 && e.pid !== process.pid) combined.set(e.pid, e);
    if (process.platform === 'win32') {
      killWindowsRootsConcurrent(combined.keys(), onDone, 120);
      return;
    }
    killEntriesFastPosix(combined.values(), new Set([1, process.pid]));
    if (allowPosixFallback && combined.size === 0 && !preScanDone) {
      try { killManagedProcessTrees({ parentPid: process.pid, psTimeoutMs: 120 }); } catch (error) { report(error, 'shutdown.sync-process-cleanup'); }
    }
    onDone();
  };
  // 主线程一进收尾就与看门狗交接：截止后 200ms 的强杀时限延后到收尾上限，慢盘上同步写回执能写完再按原码退出，真卡住的仍被强杀
  const forceExitWithGap = (code, gap) => {
    if (finalized) return;
    finalized = true;
    clearTimeout(mainTimer);
    watchdog.finalizing(FINALIZE_BUDGET_MS);
    try { if (receiptFile) writeUsageReceipt(receiptBodyFromSummary(command, readSummary({ complete: false, costGap: gap }), gap, { final: true, overrideInflightGap: true }), { file: receiptFile }); } catch (error) { report(error, 'shutdown.final-receipt-write'); }
    // 写完回执交还看门狗：它还没接管强杀就停掉，免得与 realExit(code) 竞态以退出码 1 抢杀；已接管就等它杀完，不半途打断它清理进程树
    watchdog.release(FINALIZE_BUDGET_MS);
    killOwnChildrenFast(() => realExit(code), { allowPosixFallback: gap === 'interrupted-force-exit' });
  };
  const finalizeClose = (code, closeRes) => {
    if (finalized) return;
    if (activeDeadlineNs !== null && process.hrtime.bigint() >= activeDeadlineNs) { forceExitWithGap(code, 'shutdown-timeout'); return; }
    finalized = true;
    clearTimeout(mainTimer);
    watchdog.finalizing(FINALIZE_BUDGET_MS);
    const complete = Boolean(closeRes?.complete), costGap = closeRes?.costGap ?? (complete ? null : 'cleanup-failed');
    const summary = closeRes?.usage ?? readSummary({ complete, costGap });
    const trulyComplete = Boolean(complete && summary?.complete !== false && !summary?.costGap);
    try {
      if (receiptFile) {
        const body = trulyComplete
          ? receiptBodyFromSummary(command, summary ?? { complete: true, cost: { gpuSeconds: 0, renderedFrames: 0 }, costGap: null, usageRecords: [] }, null)
          : receiptBodyFromSummary(command, summary, costGap || 'cleanup-failed');
        writeUsageReceipt(body, { file: receiptFile });
      }
    } catch (error) { report(error, 'shutdown.close-receipt-write'); }
    watchdog.release(FINALIZE_BUDGET_MS);
    const expired = activeDeadlineNs !== null && process.hrtime.bigint() >= activeDeadlineNs;
    if (!trulyComplete || expired) {
      killOwnChildrenFast(() => (expired ? realExit(code) : exitFlushed(code)));
      return;
    }
    exitFlushed(code);
  };
  const closeBoundApi = (code) => {
    if (!boundApi || finalized || closeStarted) return;
    closeStarted = true;
    const leftMs = activeDeadlineNs !== null ? Math.max(1, Math.floor(Number(activeDeadlineNs - process.hrtime.bigint()) / 1e6)) : limitMs;
    Promise.resolve().then(() => boundApi.close({ timeoutMs: leftMs })).then(
      (res) => finalizeClose(code, res ?? { complete: true }),
      () => finalizeClose(code, { complete: false, costGap: 'cleanup-failed' }),
    );
  };
  const runShutdown = (code) => {
    activeDeadlineNs = process.hrtime.bigint() + BigInt(limitMs) * 1_000_000n;
    process.exit = () => {};
    if (!activePreScan) {
      activePreScan = startAsyncChildPreScan(process.pid, {
        timeoutMs: limitMs,
        getExtraRoots: listManagedPids,
        onFound: (entries) => { activePreScan = null; preScanDone = true; for (const e of entries) preScannedTargets.set(e.pid, e); },
      });
    }
    const arm = () => {
      const leftMs = Number(activeDeadlineNs - process.hrtime.bigint()) / 1e6;
      if (leftMs <= 0) { forceExitWithGap(code, 'shutdown-timeout'); return; }
      mainTimer = setTimeout(arm, Math.max(1, Math.ceil(leftMs)));
    };
    arm();
    watchdog.arm(activeDeadlineNs + BigInt(WATCHDOG_LAG_MS) * 1_000_000n);
    closeBoundApi(code);
  };
  const onSignal = (sig, explicitCode, { force = false } = {}) => {
    if (disposed) return;
    const code = explicitCode ?? (sig === 'SIGINT' ? EXIT_SIGINT : EXIT_SIGTERM);
    if (signalled) {
      if (isSupervisedWorker && !force) return;
      forceExitWithGap(code, 'interrupted-force-exit');
      return;
    }
    signalled = true; pendingCode = code; runShutdown(code);
  };

  const handlers = [['SIGINT', () => onSignal('SIGINT', EXIT_SIGINT)], ['SIGTERM', () => onSignal('SIGTERM', EXIT_SIGTERM)], ['SIGHUP', () => onSignal('SIGHUP', EXIT_SIGTERM)]];
  for (const [sig, fn] of handlers) process.on(sig, fn);
  let onIpc = null, onIpcDisconnect = null;
  if (process.send) {
    onIpc = (m) => { if (m?.type === 'stop') { const c = m.code === EXIT_SIGINT ? EXIT_SIGINT : EXIT_SIGTERM; onSignal(c === EXIT_SIGINT ? 'SIGINT' : 'SIGTERM', c, { force: m.force === true }); } };
    process.on('message', onIpc);
    if (isSupervisedWorker) {
      onIpcDisconnect = () => onSignal('SIGTERM', EXIT_SIGTERM, { force: false });
      process.on('disconnect', onIpcDisconnect);
      // 监督进程在装上监听之前就已断开时 disconnect 事件早已发过，补一次，否则工作进程会一直跑成孤儿
      // （Windows 上工作进程一般在监督进程的作业对象里，会随它一起被系统结束，这里两个平台都补查）
      if (process.connected === false) onIpcDisconnect();
    }
    process.channel?.unref?.();
  }

  return {
    isSignalled: () => signalled,
    watchdogReady: () => watchdog.ready,
    setApi(nextApi) { boundApi = nextApi; if (signalled && pendingCode !== null) closeBoundApi(pendingCode); },
    abortStartup(gap = 'startup-failed') { if (signalled && pendingCode !== null) { forceExitWithGap(pendingCode, gap); return true; } this.dispose(); return false; },
    dispose() {
      if (disposed) return;
      disposed = true; unsubscribePids(); cancelPreScan();
      for (const [sig, fn] of handlers) process.removeListener(sig, fn);
      if (onIpc) process.removeListener('message', onIpc);
      if (onIpcDisconnect) process.removeListener('disconnect', onIpcDisconnect);
      clearTimeout(mainTimer); watchdog.release(FINALIZE_BUDGET_MS); stdio.dispose();
      if (!finalized) process.exit = realExit;
    },
  };
}
