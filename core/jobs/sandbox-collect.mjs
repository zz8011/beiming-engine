// 北冥引擎 · 工作区沙箱进程收集、残留回收与纯路径校验辅助模块。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { spawn, spawnSync } from 'node:child_process';
import { clearTimeout, setTimeout } from 'node:timers';
import { ensureWin32Reaper, reapWin32Orphans } from './win32-reaper.mjs';

export function codedError(code, message, details) {
  return Object.assign(new Error(message), { code }, details);
}

// 权威作业标识与路径校验（beiming/jobs/workspace.mjs 共同复用，消除双份内联漂移）。
function hasControlChar(text) {
  for (let index = 0; index < text.length; index += 1) {
    if (text.charCodeAt(index) <= 0x1f) return true;
  }
  return false;
}

export function checkJobId(id) {
  if (typeof id !== 'string' || !/^[a-z0-9][a-z0-9-]*$/.test(id) || /[^a-z0-9-]/.test(id)) {
    throw codedError('contract.bad-path', '作业标识只能使用小写字母、数字和连字符。');
  }
  return id;
}

export function safePath(root, relative) {
  if (typeof relative !== 'string' || hasControlChar(relative) || /[\\:<>"|?*]/.test(relative)) {
    throw codedError('contract.bad-path', '工作区路径必须是相对路径。');
  }
  let file = root;
  for (const segment of relative.split('/')) {
    if (!segment || /[. ]$/.test(segment) || /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(segment)) {
      throw codedError('contract.bad-path', '工作区路径含有非法段。');
    }
    file = path.join(file, segment);
    if (fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw codedError('contract.bad-path', '工作区路径不得经过符号链接。');
    }
  }
  return file;
}

const outputCap = 8 * 1024 * 1024;
const posix = process.platform !== 'win32';
const drainGraceMs = 300;
const exitWaitMs = 500;
const reapMaxWaitMs = 800;
const reapPollMs = 20;
const psTimeoutMs = 3000;
const psMaxPasses = 3;

function waitMs(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function trySignal(target, signal) {
  if (!Number.isInteger(target) || target === 0 || target === 1 || target === -1) return false;
  const abs = Math.abs(target);
  if (abs === process.pid || abs === process.ppid) return false;
  try {
    process.kill(target, signal);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

function groupAlive(pgid) {
  if (!posix || !Number.isInteger(pgid) || pgid <= 1) return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

function protectedPidsFrom(ppids, extra = []) {
  const protectedSet = new Set([1, process.pid, process.ppid, ...extra]);
  for (let cur = process.ppid, depth = 0; cur > 1 && depth < 64; cur = ppids.get(cur), depth += 1) {
    protectedSet.add(cur);
  }
  return protectedSet;
}

function treeDescendants(rootPid, ppids) {
  if (!Number.isInteger(rootPid) || rootPid <= 1) return [];
  const seen = new Set([rootPid]);
  const found = [];
  for (let grew = true; grew;) {
    grew = false;
    for (const [pid, ppid] of ppids) {
      if (!seen.has(pid) && seen.has(ppid)) {
        seen.add(pid);
        found.push(pid);
        grew = true;
      }
    }
  }
  return found;
}

// Linux 上直接读 /proc：无需起子进程，同时识别仍挂在父进程树上的子进程与携带本作业临时目录标记的独立会话后代。
function scanLinuxProc(marker, rootPid) {
  let entries;
  try {
    entries = fs.readdirSync('/proc');
  } catch {
    return null;
  }
  const ppids = new Map();
  const envMatched = [];
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    if (pid <= 1) continue;
    try {
      const stat = fs.readFileSync(`/proc/${name}/stat`, 'utf8');
      const closeIdx = stat.lastIndexOf(')');
      if (closeIdx !== -1) {
        const fields = stat.slice(closeIdx + 2).trim().split(/\s+/);
        const ppid = Number(fields[1]);
        if (Number.isInteger(ppid)) ppids.set(pid, ppid);
      }
    } catch {
      // 进程已退出或无权限读取
    }
    if (marker && pid !== process.pid && pid !== process.ppid) {
      try {
        const environ = fs.readFileSync(`/proc/${name}/environ`, 'utf8');
        if (environ.includes(marker)) envMatched.push(pid);
      } catch {
        // 进程已退出或属于其他用户
      }
    }
  }
  const protectedSet = protectedPidsFrom(ppids);
  const targets = new Set(envMatched);
  if (rootPid) {
    for (const pid of treeDescendants(rootPid, ppids)) targets.add(pid);
  }
  return [...targets].filter((pid) => pid > 1 && !protectedSet.has(pid));
}

// 流式读取 ps 输出（避免单次缓冲区上限截断），按本作业专属临时目录标记与父子关系定位残留后代。
// 非 Linux POSIX 自定义 PATH 不含 /bin 时 `ps` 会 ENOENT：按标准系统路径回退探测。
const psFallbackBins = ['/bin/ps', '/usr/bin/ps'];
export function scanPs(marker, rootPid, hostEnv = {}, { candidates = ['ps', ...psFallbackBins], spawnImpl = spawn } = {}) {
  const uid = typeof process.getuid === 'function' ? String(process.getuid()) : null;
  let args;
  if (process.platform === 'darwin') {
    args = uid !== null
      ? ['-E', '-x', '-U', uid, '-ww', '-o', 'pid=,ppid=,command=']
      : ['-E', '-axww', '-o', 'pid=,ppid=,command='];
  } else {
    args = ['eww', '-A', '-o', 'pid=,ppid=,command='];
  }
  const uniqueCandidates = [...new Set(candidates.filter(Boolean))];
  const tryAt = (index) => new Promise((resolve) => {
    if (index >= uniqueCandidates.length) { resolve([]); return; }
    const ps = spawnImpl(uniqueCandidates[index], args, { stdio: ['ignore', 'pipe', 'ignore'], env: { ...(hostEnv ?? {}), LC_ALL: 'C' } });
    const ppids = new Map();
    const envMatched = [];
    let carry = '';
    let settled = false;
    const handleLine = (line) => {
      const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
      if (!match) return;
      const pid = Number(match[1]);
      const ppid = Number(match[2]);
      ppids.set(pid, ppid);
      if (marker && match[3].includes(marker)) envMatched.push(pid);
    };
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(guard);
      if (carry) handleLine(carry);
      const protectedSet = protectedPidsFrom(ppids, Number.isInteger(ps.pid) ? [ps.pid] : []);
      const targets = new Set(envMatched);
      if (rootPid) {
        for (const pid of treeDescendants(rootPid, ppids)) targets.add(pid);
      }
      resolve([...targets].filter((pid) => pid > 1 && !protectedSet.has(pid)));
    };
    const guard = setTimeout(() => {
      try { ps.kill('SIGKILL'); } catch { /* 已退出 */ }
      if (!ps.stdout.destroyed) ps.stdout.destroy();
      finish();
    }, psTimeoutMs);
    ps.stdout.setEncoding('utf8');
    ps.stdout.on('data', (chunk) => {
      const text = carry + chunk;
      const lines = text.split('\n');
      carry = lines.pop() ?? '';
      for (const line of lines) handleLine(line);
    });
    ps.once('error', (error) => {
      if (settled) return;
      if (error?.code === 'ENOENT' && index + 1 < uniqueCandidates.length) {
        settled = true;
        clearTimeout(guard);
        tryAt(index + 1).then(resolve);
        return;
      }
      finish();
    });
    ps.once('close', finish);
  });
  return tryAt(0);
}

async function findPosixDescendants(marker, rootPid, hostEnv = {}) {
  if (process.platform === 'linux') {
    const found = scanLinuxProc(marker, rootPid);
    if (found !== null) return found;
  }
  return scanPs(marker, rootPid, hostEnv);
}

async function reapPosix({ childPid, marker, includeTree, killRoot, waitForExit, env }) {
  const validRoot = Number.isInteger(childPid) && childPid > 1;
  const killed = new Set();

  // 超时阶段主进程仍在时先拍一次进程树，避免主进程退出后后代改挂 1 号进程而丢失父子链。
  if (includeTree && validRoot) {
    const preTargets = await findPosixDescendants(marker, childPid, env);
    for (const pid of preTargets) killed.add(pid);
  }

  if (validRoot) {
    trySignal(-childPid, 'SIGKILL');
    if (killRoot) trySignal(childPid, 'SIGKILL');
  }
  for (const pid of killed) trySignal(pid, 'SIGKILL');

  if (waitForExit) await waitForExit();
  if (killed.size > 0) await waitMs(reapPollMs);

  // 主进程已退出后按本作业专属临时目录标记再扫，清理独立会话或脱离原进程组的残留后代。
  if (marker) {
    for (let pass = 0; pass < psMaxPasses; pass += 1) {
      const found = await findPosixDescendants(marker, null, env);
      if (validRoot) trySignal(-childPid, 'SIGKILL');
      let newlyKilled = false;
      for (const pid of found) {
        trySignal(pid, 'SIGKILL');
        if (!killed.has(pid)) {
          killed.add(pid);
          newlyKilled = true;
        }
      }
      if (!found.length) break;
      if (!newlyKilled && pass > 0) break;
      await waitMs(reapPollMs);
    }
  }

  const deadline = Date.now() + reapMaxWaitMs;
  while (Date.now() < deadline) {
    const anyAlive = (validRoot && groupAlive(childPid)) || [...killed].some((pid) => pidAlive(pid));
    if (!anyAlive) break;
    await waitMs(reapPollMs);
  }
}

function runWin32Taskkill(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  const result = spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
    stdio: 'ignore',
    windowsHide: true,
    timeout: 5000,
  });
  return result.status === 0;
}

export function collect(plan, timeoutMs, { marker = null, stopContainer = null, onSpawnError = null, env = {} } = {}) {
  const hostEnv = env ?? {};
  return new Promise((resolve, reject) => {
    const isHost = plan.backend !== 'oci';
    // Windows 宿主后端：收割器编译（仅首次）与作业并行，收尾时直接可用。
    if (isHost && !posix) ensureWin32Reaper({ env: hostEnv });
    const spawnedAtMs = Date.now();
    let exitedAtMs = null;
    // POSIX 上用 detached: true 建立独立进程组，超时或退出收尾时可整组终止且不波及宿主进程组。
    const child = spawn(plan.file, plan.args, {
      env: plan.env,
      cwd: plan.cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: posix,
      windowsHide: true,
    });
    const out = { stdout: '', stderr: '' };
    let timedOut = false;
    let exited = false;
    let pipesClosed = false;
    let exitCode = null;
    let exitSignal = null;
    let settled = false;
    let cleanupPromise = null;
    let drainTimer = null;
    let exitWaitTimer = null;
    let exitWaitResolve = null;

    const destroyStreams = () => {
      for (const name of ['stdout', 'stderr']) {
        if (child[name] && !child[name].destroyed) child[name].destroy();
      }
    };

    const wakeExitWaiter = () => {
      clearTimeout(exitWaitTimer);
      exitWaitTimer = null;
      if (exitWaitResolve) {
        const wake = exitWaitResolve;
        exitWaitResolve = null;
        wake();
      }
    };

    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(drainTimer);
      wakeExitWaiter();
      destroyStreams();
      resolve({ pid: Number.isInteger(child.pid) ? child.pid : null, code: exitCode, signal: exitSignal ?? (timedOut ? 'SIGKILL' : null), timedOut, ...out });
    };

    const waitForExit = () => (exited ? Promise.resolve() : new Promise((done) => {
      exitWaitResolve = done;
      exitWaitTimer = setTimeout(() => {
        exitWaitTimer = null;
        exitWaitResolve = null;
        done();
      }, exitWaitMs);
    }));

    const runCleanup = async ({ killRoot, includeTree }) => {
      if (!isHost) {
        if (killRoot || timedOut || exitCode === null) {
          stopContainer?.();
          if (posix) {
            trySignal(-child.pid, 'SIGKILL');
            if (killRoot) trySignal(child.pid, 'SIGKILL');
          } else if (killRoot) {
            runWin32Taskkill(child.pid);
          }
          if (killRoot) await waitForExit();
        }
        return;
      }
      if (posix) {
        await reapPosix({
          childPid: child.pid,
          marker,
          includeTree,
          killRoot,
          waitForExit: killRoot ? waitForExit : null,
          env: hostEnv,
        });
      } else {
        // 主进程已正常退出（killRoot: false）时不再白跑必然失败的同步 taskkill /T：根进程号已不在，
        // 甚至可能已被无关进程复用；直接按父进程链收残留后代。
        if (killRoot) {
          const killedTree = runWin32Taskkill(child.pid);
          await waitForExit();
          if (killedTree) return;
        }
        await reapWin32Orphans(child.pid, spawnedAtMs, exitedAtMs, { env: hostEnv });
      }
    };

    const ensureCleanup = (opts) => {
      if (!cleanupPromise) cleanupPromise = runCleanup(opts);
      return cleanupPromise;
    };

    const timer = setTimeout(() => {
      if (settled || exited) return;
      timedOut = true;
      // 超时立即销毁标准输出与标准错误管道，防止后代进程继承句柄拖住收尾。
      destroyStreams();
      ensureCleanup({ killRoot: true, includeTree: true }).then(finish, finish);
    }, timeoutMs);

    for (const name of ['stdout', 'stderr']) {
      child[name].setEncoding('utf8').on('data', (chunk) => {
        // 超过上限的输出丢掉，作业刷屏不拖垮宿主进程。
        if (out[name].length < outputCap) out[name] += chunk;
      });
    }

    child.once('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(drainTimer);
      wakeExitWaiter();
      destroyStreams();
      onSpawnError?.();
      reject(error.code === 'ENOENT' ? codedError('env.missing-tool', `找不到沙箱后端的可执行文件：${plan.file}`) : error);
    });

    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      exited = true;
      exitedAtMs = Date.now();
      exitCode = code;
      exitSignal = signal;
      wakeExitWaiter();
      if (timedOut) return;
      // 主进程退出后立刻清理同组与残留后代；期间继续排空已缓冲输出，清理完成后若管道仍未关则在短宽限后销毁返回。
      if (isHost && posix) trySignal(-child.pid, 'SIGKILL');
      ensureCleanup({ killRoot: false, includeTree: false }).then(() => {
        if (settled) return;
        if (pipesClosed) {
          finish();
          return;
        }
        drainTimer = setTimeout(finish, drainGraceMs);
      }, finish);
    });

    child.once('close', (code, signal) => {
      pipesClosed = true;
      if (!exited) {
        exited = true;
        exitedAtMs = Date.now();
        exitCode = code;
        exitSignal = signal;
      }
      if (settled || timedOut) return;
      ensureCleanup({ killRoot: false, includeTree: false }).then(finish, finish);
    });
  });
}
