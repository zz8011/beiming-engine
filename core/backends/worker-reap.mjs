// 北冥引擎 · IPC worker 孙进程树统一回收器（POSIX 进程组 SIGTERM → 宽限 → SIGKILL；Windows taskkill /T /F 再兜底 SIGKILL）。
// 严禁直读 process.env；同一 child 幂等回收且停机前排空所有在途回收链，防止 leader 先退后免疫 SIGTERM 的孙进程逃逸。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import { spawn } from 'node:child_process';

export const DEFAULT_CHILD_KILL_GRACE_MS = 100;
export const WIN32_TASKKILL_TIMEOUT_MS = 2_000;

/** 向 leader 自成的进程组发信号并返回是否送达；组已空（ESRCH）、无权（EPERM）或不支持进程组一律 false。signal=0 即存活探测。 */
export function signalProcessGroup(pid, signal) {
  if (process.platform === 'win32' || !pid) return false;
  try { process.kill(-pid, signal); return true; } catch { return false; }
}

export const processGroupAlive = (pid) => signalProcessGroup(pid, 0);

export function signalProcessTree(child, signal) {
  if (!child) return;
  if (signalProcessGroup(child.pid, signal)) return;
  try { child.kill(signal); } catch { /* 忽略已退出 */ }
}

/** Windows 上经 taskkill /PID <pid> /T /F 整树清理，限时超时后强杀 taskkill 本身并释放等待。 */
export function runWin32Taskkill(pid, { timeoutMs = WIN32_TASKKILL_TIMEOUT_MS } = {}) {
  if (process.platform !== 'win32' || !pid) return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (timer !== null) { clearTimeout(timer); timer = null; }
      resolve();
    };
    let killer;
    try {
      killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    } catch {
      finish();
      return;
    }
    timer = setTimeout(() => {
      try { killer.kill('SIGKILL'); } catch { /* 忽略 */ }
      finish();
    }, timeoutMs);
    timer.unref?.();
    killer.once('close', finish);
    killer.once('error', finish);
  });
}

/**
 * 创建 worker 专用的孙进程树回收器：
 * - track(child) / untrack(child)：维护当前活跃子进程集合；
 * - killAndReap(child)：同一 child 只跑一条回收链（并发复用同一 Promise，已落定的 child 不再发信号）；
 * - reapAll()：回收所有活跃子进程并等待全部在途回收链（含 leader 先退后的组级升级定时器）落定。
 */
export function createChildReaper({
  graceMs = DEFAULT_CHILD_KILL_GRACE_MS,
  taskkillTimeoutMs = WIN32_TASKKILL_TIMEOUT_MS,
} = {}) {
  const activeChildren = new Set();
  const reapsInFlight = new Map();
  const reapedChildren = new WeakSet();

  async function reapChildOnce(child) {
    if (child.exitCode !== null || child.signalCode !== null) {
      // 调用时 leader 已退出：组内仍有成员才先 SIGTERM、宽限后 SIGKILL；定时器必须 ref（事件循环可能已无 ref 句柄）。
      if (signalProcessGroup(child.pid, 'SIGTERM')) {
        await new Promise((resolve) => setTimeout(resolve, graceMs));
        if (processGroupAlive(child.pid)) signalProcessGroup(child.pid, 'SIGKILL');
      }
      activeChildren.delete(child);
      return;
    }
    await new Promise((resolve) => {
      let settled = false;
      let graceTimer = null;
      let hardTimer = null;
      let leaderGone = false;
      const done = () => {
        if (settled) return;
        settled = true;
        if (graceTimer !== null) { clearTimeout(graceTimer); graceTimer = null; }
        if (hardTimer !== null) { clearTimeout(hardTimer); hardTimer = null; }
        activeChildren.delete(child);
        resolve();
      };
      const onLeaderGone = () => {
        // exit 之后再来的 close/error 不得再触发 done：那会清掉尚在等待的组级升级定时器。
        if (leaderGone) return;
        if (process.platform === 'win32') { done(); return; }
        leaderGone = true;
        // leader 已退出且进程组已空：没有可升级的对象，立即完成；组内仍有成员则保留升级定时器。
        if (graceTimer !== null && !processGroupAlive(child.pid)) done();
      };
      child.once('exit', onLeaderGone);
      child.once('close', onLeaderGone);
      child.once('error', onLeaderGone);
      if (process.platform === 'win32' && child.pid) {
        // Windows 上严禁在 taskkill /T 之前调用 child.kill，否则父进程 cmd.exe 被 TerminateProcess 秒杀后
        // 会断掉进程树链路导致原生孙进程逃逸成为孤儿；须等待 taskkill /T /F 整树清理完成后再做兜底。
        void runWin32Taskkill(child.pid, { timeoutMs: taskkillTimeoutMs }).then(() => {
          if (settled) return;
          if (child.exitCode !== null || child.signalCode !== null) {
            done();
            return;
          }
          try { child.kill('SIGKILL'); } catch { /* 已退出 */ }
          hardTimer = setTimeout(done, graceMs);
          hardTimer.unref?.();
        });
      } else {
        signalProcessTree(child, 'SIGTERM');
        graceTimer = setTimeout(() => { // 不 unref：leader 先退出后要靠它保活到组级升级
          if (leaderGone) {
            // leader 已退出：组内仍有（含免疫 SIGTERM 的）成员才向整组补 SIGKILL，组已空即止。
            if (processGroupAlive(child.pid)) signalProcessGroup(child.pid, 'SIGKILL');
            done();
            return;
          }
          signalProcessTree(child, 'SIGKILL');
          hardTimer = setTimeout(done, graceMs);
          hardTimer.unref?.();
        }, graceMs);
      }
    });
  }

  function killAndReap(child) {
    if (!child || reapedChildren.has(child)) return Promise.resolve();
    if (!reapsInFlight.has(child)) {
      reapsInFlight.set(
        child,
        reapChildOnce(child).finally(() => {
          reapsInFlight.delete(child);
          reapedChildren.add(child);
        }),
      );
    }
    return reapsInFlight.get(child);
  }

  async function reapAll() {
    await Promise.all([...activeChildren].map((child) => killAndReap(child)));
    // 在途回收链（含 leader 已退后的组级升级定时器）全部落定后才返回，防止 process.exit 掐掉尚未发出的 SIGKILL。
    for (let pending = [...reapsInFlight.values()]; pending.length > 0; pending = [...reapsInFlight.values()]) {
      await Promise.allSettled(pending);
    }
  }

  return {
    activeChildren,
    track: (child) => { if (child) activeChildren.add(child); },
    untrack: (child) => { if (child) activeChildren.delete(child); },
    killAndReap,
    reapAll,
  };
}
