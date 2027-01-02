// 北冥仓库 · 出片编排 · 子进程：超时、无输出看门狗、整棵进程树清理、信号转发、临时目录隔离。
// 现有渲染器（engine/render/{still,video}.mjs、mux.sh、native.mjs）在页面报错、缺 ffmpeg、收到 SIGTERM 时会挂住或留下
// 无头 Chrome / ffmpeg（加固计划 TOOLS-01、CODE-02）；这里在编排层兜住：任何失败路径都先收集整棵子进程树再逐个结束。
//
//   exec(cmd, args, { cwd, env, label, timeoutSec, stallSec, logFile, quiet, input, okCodes, sweep, ipcStop }) → Promise<{ code, stdout, stderr, seconds }>
//     ipcStop：子进程带 IPC 通道（Node 程序）。要停它时先发 { type: 'stop' }、最多等 STOP_GRACE_MS 让它自己收尾退出
//     （跨平台；Windows 上没有能让对方收尾的信号），等不到再结束整棵进程树
//     退出码非 0 → FilmError(1)；命令不存在 → FilmError(3)；超时 / 看门狗 → 结束进程树后 FilmError(124)
//     子进程的 stdout / stderr 都转给本进程的 stderr（stdout 只留给 --json 信封），同时写进 logFile；quiet 时只收集不转发
//     sweep（默认 true）：子进程正常退出后再扫一次它的进程组，结束遗留的孙进程（ffprobe 这类一次性查询传 false）
//   killAll(opts?)    结束所有在跑的子进程树并返回 { count, allExited, results }（信号处理与异常退出时调用）
//   which(cmd)        在 PATH 里找可执行文件（Windows 认 PATHEXT），找不到返回 null
//   isolatedEnv(base, tmpDir)  把 TMPDIR / TMP / TEMP 指到运行目录内，结束后整体删掉，$TMPDIR 不留文件
//
// 进程树：POSIX 上子进程以 detached 启动（自成进程组）；Playwright 也把浏览器放进独立进程组，所以只杀进程组不够——
// 先用 ps 列出整棵子孙树（在父进程死掉、子孙被系统收养之前），再对每个进程和它的进程组发 SIGTERM，宽限后 SIGKILL。
// Windows 上用 taskkill /T /F 结束整棵树。不会碰到本进程自己的进程组。
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { ffmpegFailureLines } from '../../../engine/offscreen/encode.mjs';
import { EXIT, FilmError } from './exit.mjs';

const WIN = process.platform === 'win32';
const active = new Set();   // { child, label }

export function which(cmd) {
  if (!cmd) return null;
  if (path.isAbsolute(cmd) || cmd.includes('/') || cmd.includes('\\')) return fs.existsSync(cmd) ? cmd : null;
  const exts = WIN ? (process.env.PATHEXT || '.EXE;.CMD;.BAT;.COM').split(';').map(e => e.toLowerCase()) : [''];
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const p = path.join(dir, WIN && !path.extname(cmd) ? cmd + ext : cmd);
      try { if (fs.statSync(p).isFile()) return p; } catch { /* 下一个 */ }
    }
  }
  return null;
}

function psTable() {
  try {
    const out = execFileSync('ps', ['-A', '-o', 'pid=,ppid=,pgid='], { encoding: 'utf8', timeout: 5000 });
    return out.split('\n').map(l => l.trim().split(/\s+/).map(Number)).filter(r => r.length === 3 && r.every(Number.isFinite))
      .map(([pid, ppid, pgid]) => ({ pid, ppid, pgid }));
  } catch { return []; }
}

// 以 root 为根的整棵树（按父子关系），再并上这些进程所在进程组的全部成员（父进程已死、成员被收养的情况）
function treeOf(rootPid, ownGroup) {
  const rows = psTable();
  const kids = new Map();
  for (const r of rows) { if (!kids.has(r.ppid)) kids.set(r.ppid, []); kids.get(r.ppid).push(r); }
  const tree = new Map([[rootPid, { pid: rootPid, pgid: rootPid }]]);
  const queue = [rootPid];
  while (queue.length) for (const k of kids.get(queue.shift()) || []) if (!tree.has(k.pid)) { tree.set(k.pid, k); queue.push(k.pid); }
  const groups = new Set([...tree.values()].map(p => p.pgid).filter(g => g > 1 && g !== ownGroup));
  for (const r of rows) if (groups.has(r.pgid) && !tree.has(r.pid)) tree.set(r.pid, r);
  tree.delete(process.pid);
  return { procs: [...tree.values()], groups: [...groups] };
}

const alive = pid => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
let ownGroup = null;
function myGroup() {
  if (ownGroup !== null || WIN) return ownGroup;
  try { ownGroup = Number(execFileSync('ps', ['-o', 'pgid=', '-p', String(process.pid)], { encoding: 'utf8', timeout: 5000 }).trim()); } catch { ownGroup = -1; }
  return ownGroup;
}

const sameInstance = (a, b) => Number.isFinite(a) && Number.isFinite(b) && a === b;

// 同一 PID 仍在后置快照时，只有双边都有启动时刻且精确不等（确认已换主）才算原实例已退；
// 任一侧启动时刻缺失则无法证实原实例已退出，fail-closed 视为仍存活。
const instanceGone = (row, prevStart) => {
  if (!row) return true;
  return Number.isFinite(prevStart) && Number.isFinite(row.start) ? row.start !== prevStart : false;
};

// Windows 进程表快照：PID → { ppid, start }（启动时刻取 Unix 毫秒）。查不到返回 null，调用方按无法证实身份/整树退出 fail-closed。
function winProcessSnapshot(timeoutMs) {
  const script = '[Console]::OutputEncoding=[Text.Encoding]::UTF8;'
    + '@(Get-CimInstance Win32_Process -ErrorAction Stop | Select-Object @{n="pid";e={[int]$_.ProcessId}},@{n="ppid";e={[int]$_.ParentProcessId}},@{n="start";e={if ($_.CreationDate) {[DateTimeOffset]::new($_.CreationDate.ToUniversalTime()).ToUnixTimeMilliseconds()} else {$null}}})'
    + '|ConvertTo-Json -Compress';
  try {
    const raw = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      encoding: 'utf8', timeout: timeoutMs, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, maxBuffer: 8 * 1024 * 1024,
    });
    const parsed = JSON.parse(raw.trim() || '[]');
    const rows = Array.isArray(parsed) ? parsed : [parsed];
    return new Map(rows.filter(r => Number.isInteger(r?.pid) && Number.isInteger(r?.ppid)).map(r => [r.pid, { ppid: r.ppid, start: r.start }]));
  } catch { return null; }
}

// Windows 上 PID 会被复用，已退父进程的旧 PID 仍挂在无关进程的 ppid 上：子进程启动时刻早于父实例时属于陈旧 PPID 链，不算本实例后代。
function winDescendants(table, rootPid, rootStart = null, extraSeeds = [], selfPid = process.pid) {
  const found = new Map(), queue = [[rootPid, table.get(rootPid)?.start ?? rootStart], ...extraSeeds];
  while (queue.length) {
    const [cur, curStart] = queue.shift();
    const owner = table.get(cur);
    const reusedAt = owner && instanceGone(owner, curStart) ? owner.start : null;
    for (const [pid, row] of table) {
      if (pid !== selfPid && pid !== rootPid && row.ppid === cur && !found.has(pid)) {
        if (Number.isFinite(curStart) && Number.isFinite(row.start) && row.start < curStart) continue;
        if (reusedAt !== null && Number.isFinite(row.start) && row.start >= reusedAt) continue;
        found.set(pid, row.start); queue.push([pid, row.start]);
      }
    }
  }
  return found;
}

// Windows 上 taskkill /T 枚举子进程期间目标进程自行退出时会返回 1/255（而非 128），不能只看根进程不在就判整树退出：
// 工具报错（ETIMEDOUT/ENOENT）一律 fail-closed；非 0/128 退出码须核实终止前快照里的后代全部退出；
// 补杀前须核验根进程启动时刻未变（防 PID 复用误杀无关进程）；全程共用同一个单调截止点，总预算不超 taskkillTimeoutMs + forceWaitMs。
export async function killTreeWin32(pid, {
  forceWaitMs = 2000, taskkillTimeoutMs = 15000, expectedStart = null, selfPid = process.pid, now = () => performance.now(),
  taskkill = timeout => spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true, timeout }),
  isAlive = alive, snapshot = winProcessSnapshot, sleep = ms => new Promise(r => setTimeout(r, ms)),
} = {}) {
  if (!pid || !isAlive(pid)) return { count: 0, exited: true };
  const deadline = now() + taskkillTimeoutMs + forceWaitMs;
  const remaining = () => deadline - now();
  // Node 子进程超时要求无符号整数：performance.now() 的小数毫秒必须向下取整，且剩余预算耗尽后不再起子进程。
  const takeSnapshot = () => {
    const rem = remaining();
    return rem <= 0 ? null : snapshot(Math.max(1, Math.min(3000, Math.floor(rem))));
  };
  const snap = takeSnapshot();
  const rootStart = expectedStart ?? snap?.get(pid)?.start ?? null;
  const descendants = snap ? winDescendants(snap, pid, rootStart, [], selfPid) : new Map();
  const treeExited = (r, after = takeSnapshot()) => {
    if (r?.error) return false;
    if (r?.status === 0 || r?.status === 128) return true;
    if (!snap || !after) return false;
    // 后置快照中仍能沿父子链追溯到的进程（已排除陈旧 PPID 链）均为存活后代；原登记后代须确认 PID 消失或双边时刻非空且换主。
    if (winDescendants(after, pid, rootStart, descendants, selfPid).size > 0) return false;
    for (const [dPid, dStart] of descendants) if (!instanceGone(after.get(dPid), dStart)) return false;
    return true;
  };
  let lastResult = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    const rem = remaining();
    if (rem <= 0) return { count: 1, exited: false };
    if (attempt === 1) {
      // 首轮后根进程可能已退出且 PID 被无关进程复用：无法证实仍是同一实例时绝不补杀；
      // 根进程在快照期间已退出且消失时，直接用该快照核实整棵树退出，不误报 false。
      const retrySnap = takeSnapshot();
      if (!sameInstance(rootStart, retrySnap?.get(pid)?.start)) {
        return { count: 1, exited: (!isAlive(pid) || Boolean(retrySnap && !retrySnap.has(pid))) && treeExited(lastResult, retrySnap) };
      }
    }
    const timeout = remaining();
    if (timeout <= 0) return { count: 1, exited: false };
    const r = taskkill(Math.max(1, Math.floor(timeout)));
    lastResult = r;
    const waitUntil = Math.min(deadline, now() + forceWaitMs);
    while (isAlive(pid) && now() < waitUntil) await sleep(Math.min(50, waitUntil - now()));
    if (!isAlive(pid)) return { count: 1, exited: treeExited(r) };
    if (r?.error || r?.status === 0 || r?.status === 128) break;
  }
  return { count: 1, exited: false };
}

// 结束 pid 为根的整棵进程树（含被 Playwright 放进独立进程组的浏览器）；返回 { count, exited }（exited 为 true 表示整棵树确已退出）
export async function killTree(pid, { graceMs = 2500, forceWaitMs = 2000 } = {}) {
  if (!pid) return { count: 0, exited: true };
  if (WIN) return killTreeWin32(pid, { forceWaitMs });
  const mine = myGroup();
  const { procs, groups } = treeOf(pid, mine);
  const send = sig => {
    for (const g of groups) { try { process.kill(-g, sig); } catch { /* 组已不在 */ } }
    for (const p of procs) { try { process.kill(p.pid, sig); } catch { /* 已退出 */ } }
  };
  const stillAlive = () => procs.some(p => alive(p.pid));
  if (!stillAlive()) return { count: 0, exited: true };
  send('SIGTERM');
  const until = performance.now() + graceMs;
  while (performance.now() < until && stillAlive()) await new Promise(r => setTimeout(r, 100));
  if (stillAlive()) {
    send('SIGKILL');
    const killUntil = performance.now() + forceWaitMs;
    while (performance.now() < killUntil && stillAlive()) await new Promise(r => setTimeout(r, 50));
  }
  return { count: procs.length, exited: !stillAlive() };
}

export const STOP_GRACE_MS = 10000;
const childDone = child => child.exitCode !== null || child.signalCode !== null;

// 子进程确认退出后，管道写端已关闭，等流把内核缓冲区里残余字节吐完再触发 onStopped/destroy，避免双管乱序丢尾行
function drainChildStreams(child, maxWaitMs = 100) {
  const streams = [child.stdout, child.stderr].filter(s => s && !s.destroyed && !s.readableEnded && !s.closed);
  if (!streams.length) return Promise.resolve();
  return new Promise(resolve => {
    let left = streams.length;
    let settled = false;
    const cleanups = [];
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      for (const fn of cleanups) fn();
      resolve();
    };
    const oneDone = () => {
      if (--left <= 0) finish();
    };
    for (const s of streams) {
      const onDone = () => {
        s.off('end', onDone);
        s.off('close', onDone);
        s.off('error', onDone);
        oneDone();
      };
      s.once('end', onDone);
      s.once('close', onDone);
      s.once('error', onDone);
      cleanups.push(() => { s.off('end', onDone); s.off('close', onDone); s.off('error', onDone); });
    }
    const timer = setTimeout(finish, maxWaitMs);
    timer.unref?.();
  });
}

function waitExit(child, ms) {
  if (childDone(child)) return Promise.resolve(true);
  return new Promise(resolve => {
    let settled = false;
    const done = ok => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.off('exit', onExit);
      child.off('close', onExit);
      resolve(ok);
    };
    const onExit = () => done(true);
    const timer = setTimeout(() => done(childDone(child)), ms);
    timer.unref?.();
    child.once('exit', onExit);
    child.once('close', onExit);
  });
}

// 先请子进程自己停（IPC 停止通知），等它退出；等不到（或没有 IPC 通道）再强杀进程树并等 exit 确认退出。
// 超时与取消复用同一个进行中的停止请求（entry.stopping），同一子进程只发一次 IPC stop，避免收尾中收到第二次而提前退出。
// 返回 { label, pid, graceful, exited }：exited 为 true 表示子进程与整棵树都已确认退出。
function stopEntry(entry, opts = {}) {
  if (entry.stopping) return entry.stopping;
  // 停止瞬间同步通知调用方（冻结显卡秒计量等），同一子进程只触发一次
  if (!entry.stopNotified) {
    entry.stopNotified = true;
    try { entry.onStop?.(); } catch { /* 钩子异常不得阻断杀进程 */ }
  }
  const notifyStopped = res => {
    try { entry.onStopped?.(res); } catch { /* 尽力而为 */ }
    return res;
  };
  const run = (async () => {
    const { child } = entry;
    const graceMs = opts.stopGraceMs ?? entry.stopGraceMs ?? STOP_GRACE_MS;
    const killGraceMs = opts.killGraceMs ?? entry.killGraceMs ?? 2500;
    const forceWaitMs = opts.forceWaitMs ?? entry.forceWaitMs ?? 2000;
    const killer = opts.killTree ?? entry.killTree ?? killTree;
    const finishStop = async (graceful, exited) => {
      if (exited) await drainChildStreams(child);
      return notifyStopped({ label: entry.label, pid: child.pid ?? null, graceful, exited });
    };
    if (childDone(child)) {
      const swept = child.pid ? await killer(child.pid, { graceMs: Math.min(killGraceMs, 1500), forceWaitMs }) : { count: 0, exited: true };
      return finishStop(true, Boolean(swept?.exited));
    }
    if (entry.ipcStop && !entry.ipcSent && child.connected) {
      entry.ipcSent = true;
      try { child.send({ type: 'stop' }); } catch { /* 通道已断 */ }
      if (await waitExit(child, graceMs)) {
        const swept = child.pid ? await killer(child.pid, { graceMs: Math.min(killGraceMs, 1500), forceWaitMs }) : { count: 0, exited: true };
        return finishStop(true, childDone(child) && Boolean(swept?.exited));
      }
    }
    const tree = child.pid ? await killer(child.pid, { graceMs: killGraceMs, forceWaitMs }) : { count: 0, exited: true };
    const exited = tree?.exited ? await waitExit(child, forceWaitMs) : childDone(child);
    return finishStop(false, Boolean(tree?.exited) && exited);
  })();
  entry.stopping = run;
  run.then(res => {
    if (!res.exited && entry.stopping === run) entry.stopping = null;
  }, () => {
    if (entry.stopping === run) entry.stopping = null;
  });
  return run;
}

export async function killAll(opts = {}) {
  const list = [...active];
  const results = await Promise.all(list.map(async entry => {
    const res = await stopEntry(entry, opts).catch(() => ({ label: entry.label, pid: entry.child.pid ?? null, graceful: false, exited: false }));
    if (res.exited || childDone(entry.child)) active.delete(entry);
    return res;
  }));
  return { count: results.length, allExited: results.every(r => r.exited), results };
}
export const activeCount = () => active.size;

export function isolatedEnv(base, tmpDir) {
  fs.mkdirSync(tmpDir, { recursive: true });
  return { ...base, TMPDIR: tmpDir, TMP: tmpDir, TEMP: tmpDir, PYTHONDONTWRITEBYTECODE: '1' };
}

function abortError(signal, label) {
  const r = signal?.reason;
  if (r instanceof Error) return r;
  const err = new FilmError(EXIT.RUN, 'aborted', typeof r === 'string' && r ? r : `${label} 已中止（AbortSignal）`);
  err.name = 'AbortError';
  return err;
}

export function exec(cmd, args, o = {}) {
  const {
    cwd, env = process.env, label = path.basename(cmd), timeoutSec = 0, stallSec = 0, logFile = null, quiet = false, input = null,
    okCodes = [0], sweep = true, ipcStop = false, stopGraceMs = STOP_GRACE_MS, killGraceMs = 2500, forceWaitMs = 2000, killTree: killTreeFn = killTree,
    onStdoutLine = null, onStderrLine = null, onStop = null, onStopped = null, signal = null,
  } = o;
  if (signal?.aborted) return Promise.reject(abortError(signal, label));
  const resolved = which(cmd);
  if (!resolved) {
    return Promise.reject(new FilmError(EXIT.ENV, 'missing-tool', `找不到可执行文件「${cmd}」（${label}）`,
      cmd === 'sh' ? '这一步要 POSIX sh：macOS / Linux 自带；Windows 请装 Git Bash 并把 sh 放进 PATH（P04·R3 的 mux.mjs 合入后去掉此依赖）'
        : cmd === 'ffmpeg' || cmd === 'ffprobe' ? '安装 FFmpeg ≥ 7（带 libx264、aac、loudnorm、ebur128）并放进 PATH'
          : /python/i.test(cmd) ? '设 PYTHON=<装了 requirements.txt 依赖的 python>，或把 python3 放进 PATH'
            : `安装 ${cmd} 或检查 PATH`));
  }
  return new Promise((resolve, reject) => {
    const t0 = performance.now();
    let log = null;
    if (logFile) { fs.mkdirSync(path.dirname(logFile), { recursive: true }); log = fs.createWriteStream(logFile, { flags: 'a' }); log.write(`$ ${[cmd, ...args].join(' ')}\n`); }
    // Windows 上 .cmd/.bat 需要 shell；其余一律不经 shell（参数里的空格与中文原样传）
    const useShell = WIN && /\.(cmd|bat)$/i.test(resolved);
    const child = spawn(resolved, args, { cwd, env, detached: !WIN, shell: useShell, windowsHide: true, stdio: [input === null ? 'ignore' : 'pipe', 'pipe', 'pipe', ...(ipcStop ? ['ipc'] : [])] });
    const entry = { child, label, ipcStop, stopGraceMs, killGraceMs, forceWaitMs, killTree: killTreeFn, ipcSent: false, stopNotified: false, onStop, onStopped, stopping: null };
    active.add(entry);
    let stdout = '', stderr = '', last = performance.now(), done = false, why = null;
    const tail = s => s.length > 400000 ? s.slice(-400000) : s;
    const stop = reason => {
      if (done || why) return;
      why = reason;
      stopEntry(entry).then(res => {
        finish(null, child.exitCode, child.signalCode, res);
      }, () => {
        finish(null, child.exitCode, child.signalCode, { label: entry.label, pid: child.pid ?? null, graceful: false, exited: false });
      });
    };
    const onAbort = () => stop('abort');
    // 按行转交（onStdoutLine / onStderrLine）：半行先留着，等下一段或进程结束
    const carry = new Map();
    const passLines = (onLine, s, end = false) => {
      if (!onLine) return;
      const lines = ((carry.get(onLine) ?? '') + s).split(/\r?\n/);
      carry.set(onLine, end ? '' : lines.pop());
      for (const line of lines) if (line || !end) onLine(line, onAbort);
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    const onData = (buf, isErr) => {
      last = performance.now();
      const s = buf.toString();
      if (isErr) stderr = tail(stderr + s); else stdout = tail(stdout + s);
      passLines(isErr ? onStderrLine : onStdoutLine, s);
      if (log) log.write(s);
      // 并行的另一步已经失败、这个子进程是被叫停的：它收尾时那几句只进日志，别排在真正的原因前面
      if (!quiet && !signal?.aborted) process.stderr.write(s);
    };
    child.stdout.on('data', b => onData(b, false));
    child.stderr.on('data', b => onData(b, true));
    child.stdout.on('end', () => passLines(onStdoutLine, '', true));
    child.stderr.on('end', () => passLines(onStderrLine, '', true));
    if (input !== null) { child.stdin.on('error', () => {}); child.stdin.end(input); }
    const timers = [];
    if (timeoutSec > 0) timers.push(setTimeout(() => stop('timeout'), timeoutSec * 1000));
    if (stallSec > 0) timers.push(setInterval(() => { if (performance.now() - last > stallSec * 1000) stop('stall'); }, 1000));
    const finish = (err, code, sig, stopRes = null) => {
      if (done) return;
      done = true;
      if (signal) signal.removeEventListener('abort', onAbort);
      passLines(onStderrLine, '', true);
      passLines(onStdoutLine, '', true);
      timers.forEach(t => { clearTimeout(t); clearInterval(t); });
      const seconds = Math.max(0, (performance.now() - t0) / 1000);
      const settle = async () => {
        let res = stopRes;
        if (!res && entry.stopping) res = await entry.stopping.catch(() => ({ exited: false }));
        else if (!res && sweep && !WIN && child.pid) res = await killTreeFn(child.pid, { graceMs: 1500, forceWaitMs }).catch(() => ({ exited: false }));
        if (why) { child.stdout?.destroy(); child.stderr?.destroy(); }
        const exited = err ? true : res ? Boolean(res.exited) && childDone(child) : childDone(child);
        if (exited || childDone(child)) active.delete(entry);
        else child.once('close', () => active.delete(entry));
        const end = () => {
          if (err) return reject(new FilmError(EXIT.ENV, 'spawn-failed', `无法启动 ${label}：${err.message}`, '检查命令是否已安装、PATH 与权限'));
          if (why === 'timeout') return reject(new FilmError(EXIT.TIMEOUT, 'timeout', `${label} 超过 ${timeoutSec} 秒未完成，已结束它的整棵进程树`, '加大 --timeout，或先用 --size 小画幅 / --frames 少量帧确认页面能正常出帧', { stdout, stderr, seconds, exited }));
          if (why === 'stall') return reject(new FilmError(EXIT.TIMEOUT, 'stalled', `${label} 连续 ${stallSec} 秒没有任何输出，判为挂住，已结束它的整棵进程树`, '多半是页面 render(t) 抛错或 READY 一直不置；先 node tools/film/cli.mjs check <作品目录> 看页面契约', { stdout, stderr, seconds, exited }));
          if (why === 'abort' && signal?.aborted) {
            const ae = abortError(signal, label);
            if (ae && typeof ae === 'object' && !ae.details) ae.details = { stdout, stderr, seconds, exited };
            return reject(ae);
          }
          if (!okCodes.includes(code)) {
            const lines = (stderr.trim() || stdout.trim()).split('\n').filter(l => l.trim());
            // 原因在「错误」那一行，或顶格的「XxxError: …」（Node 后面还会打印整个对象）；FFmpeg 的原因在前面，最后只有一句 Conversion failed!；
            // 都没有就取最后一句有字的，跳过跟在后面的提示、报错的代码位置和 Node 的版本号。
            // 「XxxError」的调用栈后面又顶格说了别的，多半是脚本接住它、接着干，最后因为别的事退出：两句都说
            const at = lines.findLastIndex(l => /^[\w.]*(?:Error|Exception)\b[^:]*: \S/.test(l)), rest = lines.slice(at + 1);
            const last = rest.slice(rest.findLastIndex(l => /^(\s|\}|Node\.js v\d)/.test(l)) + 1).findLast(l => !/^(提示：|下一步：|note: |Conversion failed!)/.test(l));
            const cause = lines.findLast(l => /^错误(\[[^\]]*\])?：/.test(l)) ?? (at < 0 ? null : [lines[at], last].filter(Boolean).join('；'))
              ?? (lines.at(-1)?.startsWith('Conversion failed!') ? ffmpegFailureLines(stderr)[0] : null)
              ?? lines.findLast(l => /[\p{L}\p{N}]/u.test(l) && !/^\s*(提示：|下一步：|note: |at )|^Node\.js v\d/.test(l)) ?? lines.at(-1) ?? '';
            const lastLine = cause.trim().replace(/^错误(\[[^\]]*\])?：/, '');
            return reject(new FilmError(EXIT.RUN, 'step-failed', `${label} 失败（退出码 ${code ?? sig}）${lastLine ? `：${lastLine.slice(0, 300)}` : ''}`, logFile ? `完整输出见 ${logFile}` : null, { code, signal: sig, stdout, stderr, seconds, exited }));
          }
          resolve({ code, stdout, stderr, seconds, exited });
        };
        if (log) log.end(end); else end();
      };
      void settle();
    };
    child.on('error', e => finish(e));
    child.on('close', (code, signal) => finish(null, code, signal));
  });
}
