// 北冥引擎 · 原生层 · 命令行公共件：B 路线所有 Node 入口（prepare / sequence / bridge / runtime / 渲染入口）共用的
// 子进程（流式输出 + 超时 + 进程组清理）、清理登记与日志。参数解析、--help、--json 信封、退出码一律用仓库的命令约定库
// core/foundation/cli.mjs（docs/CLI.md，附录 C1 / C2），这里只做薄封装，不另造一套。
//
//   EXIT                      退出码（数值与 core/foundation/cli.mjs 的 EXIT 相同，名字短一些）：0 成功 · 1 运行失败 · 2 用法错误
//                             · 3 环境或依赖缺失 · 4 契约 / 验收不通过 · 5 资源忙 · 124 超时 · 130 / 143 收到 SIGINT / SIGTERM（已清理）
//   fail(exit, name, message, hint)   → core/foundation/cli.mjs 的 CliError，错误码 = <前缀>.<name>（usage / env / contract / busy /
//                             timeout / failure，前缀决定退出码）；message 说原因，hint 说下一步怎么做
//   bind(ctx)                 命令的 run(ctx) 第一行调用：日志与警告转给 ctx（--quiet、--json 信封的 warnings 都照约定走），
//                             并登记清理——收到 SIGINT / SIGTERM 或抛错时整组终止子进程、执行 onCleanup 登记的清理
//   log(msg) / warn(msg)      给人看的日志（stderr）；warn 同时进 --json 信封的 warnings 与 getWarnings()（渲染入口写进 run.json）
//   onCleanup(fn) / offCleanup(fn)   库函数（不拿 ctx）登记 / 取消清理
//   spawnStream(cmd, args, o) 异步子进程：逐行回调、可写日志文件、超时（exit 124）、独立进程组，信号到来时整组终止
//   runQuick(cmd, args, o)    短命令（版本探测、ffprobe）：同步执行、必带超时；找不到程序抛 exit 3
//   sha256File(path)          流式 SHA-256（大文件不整读进内存）
//   exitWith(codePromise)     直接执行时的出口：等 stdout / stderr 写完再退出（管道里的 JSON 不被截断，也不因残留句柄挂住）
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, readFileSync, readdirSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { CliError, EXIT as LIB_EXIT, defineCommand, envelope, isMain, runCli } from '../../core/foundation/cli.mjs';

export { CliError, defineCommand, envelope, isMain, runCli };

export const EXIT = Object.freeze({
  OK: LIB_EXIT.OK, FAIL: LIB_EXIT.FAILURE, USAGE: LIB_EXIT.USAGE, ENV: LIB_EXIT.ENVIRONMENT, CONTRACT: LIB_EXIT.CONTRACT,
  BUSY: LIB_EXIT.BUSY, TIMEOUT: LIB_EXIT.TIMEOUT, SIGINT: LIB_EXIT.SIGINT, SIGTERM: LIB_EXIT.SIGTERM,
});
const PREFIX = { [EXIT.FAIL]: 'failure', [EXIT.USAGE]: 'usage', [EXIT.ENV]: 'env', [EXIT.CONTRACT]: 'contract', [EXIT.BUSY]: 'busy', [EXIT.TIMEOUT]: 'timeout' };

export function fail(exit, name, message, hint = null) {
  return new CliError(`${PREFIX[exit] ?? 'failure'}.${name}`, message, { hint: hint || null, exitCode: exit });
}

// ── 日志：绑定了命令上下文就交给它（--quiet、信封 warnings），否则直接写 stderr（库函数被单测直接调用时） ──
let current = null;
const warnings = [];
export const log = msg => { if (current) current.log.info(String(msg)); else process.stderr.write(`${msg}\n`); };
/** 下载慢时每 10 秒说一次下到哪了：每收到一块调一次，传已下的字节数；total 不知道就只说已下的。 */
export function downloadNote(say, total) {
  const mb = n => (n / 1e6).toFixed(1);
  let said = Date.now();
  return bytes => {
    if (Date.now() - said < 10_000) return;
    said = Date.now();
    say(`  已下 ${mb(bytes)}${total ? ` / ${mb(total)}` : ''} MB`);
  };
}
export const warn = msg => {
  warnings.push(String(msg));
  if (current) current.warn('native.warning', String(msg)); else process.stderr.write(`提示：${msg}\n`);
};
export const getWarnings = () => [...warnings];

// ── 子进程与清理登记：信号到来或命令抛错时整组终止并确认后代清空，再跑清理钩子（后登记先执行） ──
const children = new Set();
const activeGroups = new Set();
const cleanups = [];
let killingChildrenPromise = null;
let activeCleanupPromise = null;
const POSIX_TERM_GRACE_MS = 1500;
const POSIX_KILL_WAIT_MS = 1500;
const MAX_CLEANUP_PASSES = 4;
export const onCleanup = fn => { cleanups.push(fn); return fn; };
export const offCleanup = fn => { const i = cleanups.indexOf(fn); if (i >= 0) cleanups.splice(i, 1); };

function isProcessGroupAlive(pgid) {
  if (!Number.isInteger(pgid) || pgid <= 0 || process.platform === 'win32') return false;
  try {
    process.kill(-pgid, 0);
  } catch (e) {
    // ESRCH 表示整个进程组已退出并回收；EPERM 说明进程组仍在（Linux 下无 reaper 时的 Z/X 僵尸态由下方 /proc 排除）
    return e?.code === 'EPERM';
  }
  if (process.platform === 'linux') {
    try {
      const entries = readdirSync('/proc');
      let parsed = 0;
      for (const name of entries) {
        if (!/^\d+$/.test(name)) continue;
        let stat;
        try {
          stat = readFileSync(`/proc/${name}/stat`, 'utf8');
        } catch {
          continue;
        }
        const rparen = stat.lastIndexOf(')');
        if (rparen < 0) continue;
        const fields = stat.slice(rparen + 1).trim().split(/\s+/);
        if (fields.length < 3) continue;
        parsed++;
        const state = fields[0];
        const pgrp = Number(fields[2]);
        if (pgrp === pgid && state !== 'Z' && state !== 'X' && state !== 'x') {
          return true;
        }
      }
      if (parsed > 0) return false;
    } catch {
      // /proc 不可读时保守回退为 true，保持与 kill(-pgid, 0) 语义一致
    }
  }
  return true;
}

function killProcessGroup(pgid, signal) {
  if (!Number.isInteger(pgid) || pgid <= 0 || process.platform === 'win32') return;
  try {
    process.kill(-pgid, signal);
  } catch { /* ESRCH：整个进程组已退出 */ }
}

function killTree(child, signal = 'SIGTERM', { includeGroup = false } = {}) {
  if (!Number.isInteger(child?.pid) || child.pid <= 0) return;
  const alive = child.exitCode === null && child.signalCode === null;
  if (process.platform === 'win32') {
    if (!alive) return;
    try { spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { timeout: 10000, windowsHide: true }); } catch { /* 已退出 */ }
    return;
  }
  if (!alive && !includeGroup && !children.has(child)) return;
  try {
    process.kill(-child.pid, signal);
  } catch {
    if (alive) { try { child.kill(signal); } catch { /* 已退出 */ } }
  }
}

function waitChildClose(child, ms = POSIX_TERM_GRACE_MS) {
  if (!children.has(child) && (child.exitCode !== null || child.signalCode !== null || !child.pid)) {
    return Promise.resolve(true);
  }
  return new Promise(resolve => {
    let settled = false;
    const done = ok => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.off('close', onDone);
      child.off('error', onDone);
      resolve(ok);
    };
    const onDone = () => done(true);
    const timer = setTimeout(() => done(!children.has(child) && (child.exitCode !== null || child.signalCode !== null)), ms);
    child.once('close', onDone);
    child.once('error', onDone);
  });
}

async function waitProcessGroupGone(pgid, ms = POSIX_TERM_GRACE_MS) {
  if (!Number.isInteger(pgid) || pgid <= 0 || process.platform === 'win32') return true;
  if (!isProcessGroupAlive(pgid)) return true;
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await new Promise(resolve => {
      const t = setTimeout(() => {
        clearTimeout(t);
        resolve();
      }, Math.min(25, remaining));
    });
    if (!isProcessGroupAlive(pgid)) return true;
  }
  return !isProcessGroupAlive(pgid);
}

async function waitProcessGroupReap(pgid, { graceMs = POSIX_TERM_GRACE_MS, killMs = POSIX_KILL_WAIT_MS } = {}) {
  if (!Number.isInteger(pgid) || pgid <= 0 || process.platform === 'win32') return true;
  if (!isProcessGroupAlive(pgid)) {
    activeGroups.delete(pgid);
    return true;
  }
  killProcessGroup(pgid, 'SIGTERM');
  if (await waitProcessGroupGone(pgid, graceMs)) {
    activeGroups.delete(pgid);
    return true;
  }
  // 宽限期满仍有后代滞留在进程组（含忽略 SIGTERM 的孙进程）：立即升级 SIGKILL 整组清理并等到清空
  killProcessGroup(pgid, 'SIGKILL');
  const gone = await waitProcessGroupGone(pgid, killMs);
  activeGroups.delete(pgid);
  return gone;
}

async function waitChildExit(child, { graceMs = POSIX_TERM_GRACE_MS, killMs = POSIX_KILL_WAIT_MS } = {}) {
  const pgid = child.pid;
  if (process.platform === 'win32') {
    return waitChildClose(child, graceMs + killMs);
  }
  const waitBoth = async budgetMs => {
    const deadline = Date.now() + budgetMs;
    const closed = await waitChildClose(child, budgetMs);
    if (!closed) return false;
    const remaining = Math.max(0, deadline - Date.now());
    return waitProcessGroupGone(pgid, remaining);
  };
  if (await waitBoth(graceMs)) {
    if (Number.isInteger(pgid) && pgid > 0) activeGroups.delete(pgid);
    return true;
  }
  // 宽限期满仍有子进程或孙进程滞留在进程组（含忽略 SIGTERM 的后代）：立即升级 SIGKILL 整组清理并等到 ESRCH
  killTree(child, 'SIGKILL', { includeGroup: true });
  const gone = await waitBoth(killMs);
  if (Number.isInteger(pgid) && pgid > 0) activeGroups.delete(pgid);
  return gone;
}

export function cleanupAll() {
  if (activeCleanupPromise) return activeCleanupPromise;
  let finished = false;
  const run = (async () => {
    const attemptedChildren = new Set();
    const attemptedPgids = new Set();
    let allExited = true;
    let passes = 0;
    try {
      while (passes < MAX_CLEANUP_PASSES) {
        passes++;
        // 先收敛本轮及期间新增的全部子进程与活跃进程组，再统一评估 allExited 并执行清理钩子
        let reapPasses = 0;
        while (reapPasses < MAX_CLEANUP_PASSES) {
          reapPasses++;
          const list = [...children].filter(c => !attemptedChildren.has(c));
          const childPgids = new Set(list.map(c => c.pid).filter(p => Number.isInteger(p) && p > 0));
          const orphanPgids = process.platform === 'win32'
            ? []
            : [...activeGroups].filter(pgid => !childPgids.has(pgid) && !attemptedPgids.has(pgid));
          if (reapPasses > 1 && list.length === 0 && orphanPgids.length === 0) break;
          for (const c of list) attemptedChildren.add(c);
          for (const pgid of childPgids) attemptedPgids.add(pgid);
          for (const pgid of orphanPgids) attemptedPgids.add(pgid);

          const initialSignal = process.platform === 'win32' ? 'SIGKILL' : 'SIGTERM';
          for (const c of list) killTree(c, initialSignal, { includeGroup: true });
          const waitPromise = Promise.all([
            ...list.map(c => waitChildExit(c, { graceMs: POSIX_TERM_GRACE_MS, killMs: POSIX_KILL_WAIT_MS })),
            ...orphanPgids.map(pgid => waitProcessGroupReap(pgid, { graceMs: POSIX_TERM_GRACE_MS, killMs: POSIX_KILL_WAIT_MS })),
          ]);
          killingChildrenPromise = waitPromise;
          const exited = await waitPromise;
          if (!exited.every(Boolean)) allExited = false;
          const hasMoreChildren = [...children].some(c => !attemptedChildren.has(c));
          const hasMoreGroups = process.platform !== 'win32' && [...activeGroups].some(pgid => !attemptedPgids.has(pgid));
          if (!hasMoreChildren && !hasMoreGroups) break;
        }
        const trackedPgids = process.platform === 'win32'
          ? []
          : [...new Set([...attemptedPgids, ...activeGroups])];
        const finalAllExited = allExited
          && [...children].every(c => c.exitCode !== null || c.signalCode !== null)
          && trackedPgids.every(pgid => !isProcessGroupAlive(pgid));
        allExited = finalAllExited;
        for (const fn of cleanups.splice(0).reverse()) {
          try { await fn({ allExited }); } catch { /* 清理尽力而为 */ }
        }
        const hasNewChildren = [...children].some(c => !attemptedChildren.has(c));
        const hasNewGroups = process.platform !== 'win32' && [...activeGroups].some(pgid => !attemptedPgids.has(pgid));
        if (!hasNewChildren && !hasNewGroups && cleanups.length === 0) break;
      }
      return { allExited };
    } finally {
      finished = true;
      killingChildrenPromise = null;
      if (activeCleanupPromise === run) activeCleanupPromise = null;
    }
  })();
  if (!finished) activeCleanupPromise = run;
  return run;
}

export function bind(ctx) {
  current = ctx;
  ctx.onCleanup(cleanupAll);
  return ctx;
}

export function spawnStream(cmd, args, { cwd, env, timeoutMs = 0, onLine, logFile, quiet = false, label = cmd } = {}) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(cmd, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32', windowsHide: true });
    } catch (e) { reject(fail(EXIT.ENV, 'spawn', `无法启动 ${label}：${e.message}`)); return; }
    const pgid = process.platform !== 'win32' && Number.isInteger(child.pid) && child.pid > 0 ? child.pid : null;
    children.add(child);
    if (pgid !== null) activeGroups.add(pgid);
    const sink = logFile ? createWriteStream(logFile) : null;
    const buf = { stdout: '', stderr: '' }, rest = { stdout: '', stderr: '' };
    let timedOut = false, timer = null, killTimer = null;
    if (timeoutMs > 0) timer = setTimeout(() => {
      timedOut = true; killTree(child, 'SIGTERM', { includeGroup: true });
      killTimer = setTimeout(() => killTree(child, 'SIGKILL', { includeGroup: true }), POSIX_TERM_GRACE_MS);
    }, timeoutMs);
    const feed = (stream, chunk) => {
      const s = chunk.toString('utf8');
      sink?.write(s);
      if (buf[stream].length < 8 * 1024 * 1024) buf[stream] += s;
      const lines = (rest[stream] + s).split(/\r?\n/);
      rest[stream] = lines.pop();
      for (const l of lines) { onLine?.(l, stream); if (!quiet) log(`  │ ${l}`); }
    };
    child.stdout.on('data', c => feed('stdout', c));
    child.stderr.on('data', c => feed('stderr', c));
    child.on('error', e => {
      clearTimeout(timer); clearTimeout(killTimer); children.delete(child);
      if (pgid !== null && !isProcessGroupAlive(pgid)) activeGroups.delete(pgid);
      sink?.end();
      reject(e.code === 'ENOENT'
        ? fail(EXIT.ENV, 'missing-program', `找不到可执行文件：${cmd}`, '检查路径或 PATH；Windows 上要写到 .exe')
        : fail(EXIT.ENV, 'spawn', `无法启动 ${label}：${e.message}`));
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer); clearTimeout(killTimer); children.delete(child);
      for (const k of ['stdout', 'stderr']) if (rest[k]) { onLine?.(rest[k], k); if (!quiet) log(`  │ ${rest[k]}`); }
      const done = async () => {
        // cleanupAll 正在整组终止并等待后代 ESRCH 时，不抢先放行上层 finally / 回滚 rename
        if (killingChildrenPromise) await killingChildrenPromise.catch(() => {});
        if (timedOut) {
          if (pgid !== null && isProcessGroupAlive(pgid)) {
            if (!await waitProcessGroupGone(pgid, POSIX_TERM_GRACE_MS)) {
              killProcessGroup(pgid, 'SIGKILL');
              await waitProcessGroupGone(pgid, POSIX_KILL_WAIT_MS);
            }
          }
          // 若在 waitProcessGroupGone 期间并发触发了 cleanupAll，等待其进程组收割完成
          if (killingChildrenPromise) await killingChildrenPromise.catch(() => {});
          if (pgid !== null) activeGroups.delete(pgid);
          reject(fail(EXIT.TIMEOUT, 'process', `${label} 超过 ${Math.round(timeoutMs / 1000)} 秒未结束，已终止`, '确认没有卡死后用 --timeout 放宽，或先用 --at 渲几帧定位'));
        } else {
          if (pgid !== null && !isProcessGroupAlive(pgid)) activeGroups.delete(pgid);
          resolve({ code, signal, stdout: buf.stdout, stderr: buf.stderr });
        }
      };
      if (sink) sink.end(() => { void done(); }); else void done();
    });
  });
}

export function runQuick(cmd, args, { cwd, env, timeoutMs = 20000, label = cmd, input } = {}) {
  const p = spawnSync(cmd, args, { cwd, env, input, encoding: 'utf8', timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: 64 * 1024 * 1024, windowsHide: true });
  if (p.error?.code === 'ENOENT') throw fail(EXIT.ENV, 'missing-program', `找不到 ${label}（${cmd}）`, '装好后放进 PATH，或用对应环境变量指定完整路径');
  if (p.error?.code === 'ETIMEDOUT') throw fail(EXIT.TIMEOUT, 'process', `${label} 超过 ${Math.round(timeoutMs / 1000)} 秒未结束，已终止`);
  if (p.error) throw fail(EXIT.ENV, 'spawn', `${label} 无法运行：${p.error.message}`);
  return p;
}

export function sha256File(path) {
  return new Promise((resolve, reject) => {
    const h = createHash('sha256');
    createReadStream(path).on('data', d => h.update(d)).on('error', reject).on('end', () => resolve(h.digest('hex')));
  });
}

export async function exitWith(codePromise) {
  const code = await codePromise;
  if (code === EXIT.SIGINT || code === EXIT.SIGTERM) {
    // 收到信号：命令约定库的信号处理还在收尾（清理、写 --json 信封），由它退出进程；这里不抢先退出，10 秒兜底
    setTimeout(() => process.exit(code), 10000);
    return;
  }
  await new Promise(r => process.stdout.write('', r));
  await new Promise(r => process.stderr.write('', r));
  process.exit(code);
}
