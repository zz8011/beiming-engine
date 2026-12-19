// 北冥引擎 · 子进程树管理器（仅 Node 标准库）。
// `runSubprocess(cmd, args, opts)` 统一启动外部命令：捕获输出、单调时钟超时（performance.now()）、AbortSignal、
// 整棵进程树的级联清理。超时、中止或输出超限时先对整个进程组发 SIGTERM，宽限期后发 SIGKILL，不留僵尸与孤儿。
//   · POSIX：`detached: true` 让子进程成为新进程组的组长，之后用 `kill(-pid)` 对整组发信号；
//   · Windows：`taskkill /pid <pid> /T /F` 结束进程树。
// 结局约定：子进程自己退出（无论退出码是多少）都 resolve，结果里 `ok` 说明退出码是否为 0；
// 超时、中止、启动失败、输出超过 maxBuffer 才 reject，错误码分别是 PROC_TIMEOUT / PROC_ABORTED / PROC_SPAWN / PROC_MAX_BUFFER。
// 注意：POSIX 上进程组是独立会话，本进程被 SIGKILL 时子进程组不会跟着退出，调用方要在退出流程里自己收尾。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import { spawn } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { redactedStderrTail } from './logger.mjs';

const IS_WINDOWS = process.platform === 'win32';
const MAX_TIMER_MS = 2_147_483_647;
export const DEFAULT_TIMEOUT_MS = 120_000;
export const DEFAULT_GRACE_MS = 5_000;
export const DEFAULT_MAX_BUFFER = 16 * 1024 * 1024;

/** 子进程没有正常跑完。`code` 是 PROC_TIMEOUT / PROC_ABORTED / PROC_SPAWN / PROC_MAX_BUFFER / PROC_UNKILLABLE；
 *  `detail` 带完整 argv、cwd、exitCode、signal、durationMs 与末 4KB stderr；`killError` 是结束进程树时出的错（有才带）。 */
export class SubprocessError extends Error {
  constructor(code, message, detail, { cause, killError } = {}) {
    super(killError ? `${message}；结束进程树也失败：${killError.message}` : message, cause ? { cause } : undefined);
    this.name = 'SubprocessError';
    this.code = code;
    this.detail = detail;
    this.killError = killError ?? null;
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function readProcStatDetailed(statPath, readFile = readFileSync) {
  let stat;
  try {
    stat = readFile(statPath, 'utf8');
  } catch (err) {
    const code = err?.code;
    if (code === 'ENOENT' || code === 'ESRCH') return { kind: 'missing' };
    if (code === 'EACCES' || code === 'EPERM') return { kind: 'denied' };
    return { kind: 'error' };
  }
  if (typeof stat !== 'string') return { kind: 'error' };
  const close = stat.lastIndexOf(')');
  if (close < 0) return { kind: 'error' };
  const fields = stat.slice(close + 1).trim().split(/\s+/);
  const state = fields[0];
  const pgrp = Number(fields[2]);
  if (!state || !Number.isInteger(pgrp)) return { kind: 'error' };
  return { kind: 'ok', state, pgrp };
}

/** 解析 Linux `/proc/<pid>/stat` 中的状态字符与进程组号；进程名可含空格与括号，按最后一个 `)` 定位字段。 */
export function readProcStat(pid, readFile = readFileSync) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  const res = readProcStatDetailed(`/proc/${pid}/stat`, readFile);
  return res.kind === 'ok' ? { state: res.state, pgrp: res.pgrp } : null;
}

const isTerminatedProcState = (state) => state === 'Z' || state === 'X';

function hasLiveProcTask(pid, readdir = readdirSync, readFile = readFileSync) {
  let tids;
  try {
    tids = readdir(`/proc/${pid}/task`);
  } catch (err) {
    return err?.code !== 'ENOENT';
  }
  if (!Array.isArray(tids)) return true;
  for (const tid of tids) {
    if (!/^\d+$/.test(String(tid))) continue;
    const res = readProcStatDetailed(`/proc/${pid}/task/${tid}/stat`, readFile);
    if (res.kind === 'missing') continue;
    if (res.kind !== 'ok' || !isTerminatedProcState(res.state)) return true;
  }
  return false;
}

/**
 * 扫描 POSIX 进程组：`alive` 表示仍有非僵尸存活成员（Linux 下读 `/proc/<pid>/stat` 与 `/proc/<pid>/task/*`，排除全员 `Z`/`X` 态）；
 * `hasKernelGroup` 表示内核里进程组还在，`sawDenied` 表示扫描遇到无权读取的条目。其余平台与错误码一律保守判活。
 */
function scanGroupState(
  pgid,
  { platform = process.platform, probe = (id) => process.kill(-id, 0), readdir = readdirSync, readFile = readFileSync } = {},
) {
  if (!Number.isInteger(pgid) || pgid <= 0) return { alive: false, hasKernelGroup: false, sawDenied: false };
  const gone = () => ({ alive: false, hasKernelGroup: false, sawDenied: false });
  const live = (sawDenied) => ({ alive: true, hasKernelGroup: true, sawDenied });
  try { probe(pgid); } catch (err) { return err?.code === 'ESRCH' ? gone() : live(false); }
  if (platform !== 'linux') return live(false);
  const leader = readProcStatDetailed(`/proc/${pgid}/stat`, readFile);
  if (leader.kind === 'error') return live(false);
  let sawDenied = leader.kind === 'denied';
  if (leader.kind === 'ok' && leader.pgrp === pgid && (!isTerminatedProcState(leader.state) || hasLiveProcTask(pgid, readdir, readFile))) {
    return live(false);
  }
  let names;
  try { names = readdir('/proc'); } catch { return live(sawDenied); }
  if (!Array.isArray(names)) return live(sawDenied);
  let sawMember = false;
  for (const name of names) {
    if (!/^\d+$/.test(String(name))) continue;
    const pid = Number(name);
    const res = readProcStatDetailed(`/proc/${pid}/stat`, readFile);
    if (res.kind === 'missing') continue;
    if (res.kind === 'denied') sawDenied = true;
    else if (res.kind === 'error') return live(false);
    else if (res.pgrp === pgid) {
      sawMember = true;
      if (!isTerminatedProcState(res.state) || hasLiveProcTask(pid, readdir, readFile)) return live(false);
    }
  }
  if (sawMember) return { alive: false, hasKernelGroup: true, sawDenied };
  try { probe(pgid); return live(sawDenied); } catch (err) { return err?.code === 'ESRCH' ? gone() : live(sawDenied); }
}

/** 判定 POSIX 进程组是否仍有非僵尸存活成员；Linux 下检查 `/proc/<pid>/stat` 及 `/proc/<pid>/task/*` 排除全员 `Z`/`X` 态，其余平台与错误码保持原有语义。 */
export function groupAlive(pgid, opts) {
  return scanGroupState(pgid, opts).alive;
}

/**
 * 结束整棵进程树。`graceful` 为真时先发 `signal`，等进程组里的进程全部退出（最多 graceMs），还在就发 SIGKILL。
 * 宽限期内进程组仍存活、或扫描遇到无权读取的成员时等满 graceMs 再发 SIGKILL；进程组已消失或全员可见且只剩 Z/X 态时直接返回。
 * 进程组已经不存在（ESRCH）算成功；其他发送失败原样抛出。
 */
export async function killProcessTree(pid, { graceful = true, graceMs = DEFAULT_GRACE_MS, signal = 'SIGTERM' } = {}) {
  if (!Number.isInteger(pid) || pid <= 0) throw new RangeError(`killProcessTree: pid 必须是正整数，收到 ${pid}`);
  if (IS_WINDOWS) {
    // Windows 没有信号与进程组：taskkill /T 沿父子关系结束整棵树，/F 强制结束。退出码 128 表示进程已经不存在。
    await new Promise((resolve, reject) => {
      const killer = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      killer.once('error', (cause) => reject(new Error(`无法运行 taskkill：${cause.message}`, { cause })));
      killer.once('exit', (code) => (code === 0 || code === 128 ? resolve() : reject(new Error(`taskkill 退出码 ${code}`))));
    });
    return;
  }
  const send = (sig) => {
    try { process.kill(-pid, sig); return true; } catch (err) { if (err.code === 'ESRCH') return false; throw err; }
  };
  if (!send(graceful ? signal : 'SIGKILL')) return;
  if (graceful) {
    const deadline = performance.now() + graceMs;
    // 已消失（ESRCH）或全员可见且只剩 Z/X 态即为结束；仍在运行或可见性不完整（遇到无权读取的条目）时等满宽限期再补发 SIGKILL
    const done = () => {
      const st = scanGroupState(pid);
      return !st.hasKernelGroup || (!st.alive && !st.sawDenied);
    };
    while (performance.now() < deadline) {
      if (done()) return;
      await sleep(25);
    }
    if (done()) return;
    send('SIGKILL');
  }
  const deadline = performance.now() + Math.max(graceMs, 200);
  while (groupAlive(pid) && performance.now() < deadline) await sleep(25);
  if (groupAlive(pid)) throw new Error(`SIGKILL 之后进程组 ${pid} 仍然存活`);
}

/**
 * 运行外部命令并等待它结束。
 * @param {string} cmd 可执行文件
 * @param {string[]} [args] 参数（不经 shell，不做任何拼接与转义）
 * @param {object} [opts]
 * @param {string} [opts.cwd]
 * @param {Record<string,string>} [opts.env] 默认继承当前进程的环境
 * @param {number} [opts.timeoutMs=120000] 超时毫秒数；传 0 表示不设超时
 * @param {AbortSignal} [opts.signal]
 * @param {string|Buffer} [opts.input] 写进子进程 stdin 的内容（默认不给子进程接 stdin）
 * @param {number} [opts.maxBuffer=16777216] stdout 与 stderr 合计的上限，超过就结束进程树并 reject
 * @param {number} [opts.graceMs=5000] 发 SIGTERM 之后等子进程自己退出的时间，过后 SIGKILL
 * @param {boolean} [opts.capture=true] false 时子进程输出直接透传到当前进程的 stdio，结果里的 stdout / stderr 为空串
 * @returns {Promise<{ ok: boolean, exitCode: number|null, signal: string|null, stdout: string, stderr: string, durationMs: number, pid: number, argv: string[], stdinError?: string }>}
 */
export async function runSubprocess(cmd, args = [], opts = {}) {
  const { cwd, env, timeoutMs = DEFAULT_TIMEOUT_MS, signal, input, maxBuffer = DEFAULT_MAX_BUFFER, graceMs = DEFAULT_GRACE_MS, capture = true } = opts;
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0 || timeoutMs > MAX_TIMER_MS) throw new RangeError(`runSubprocess: timeoutMs 必须在 0..${MAX_TIMER_MS} 范围内，收到 ${timeoutMs}`);
  if (!Number.isFinite(graceMs) || graceMs < 0 || graceMs * 3 + 1000 > MAX_TIMER_MS) throw new RangeError(`runSubprocess: graceMs 超出定时器范围，收到 ${graceMs}`);
  if (!Number.isSafeInteger(maxBuffer) || maxBuffer < 0) throw new RangeError(`runSubprocess: maxBuffer 必须是非负安全整数，收到 ${maxBuffer}`);
  if (input !== undefined && typeof input !== 'string' && !ArrayBuffer.isView(input)) throw new TypeError('runSubprocess: input 必须是字符串或 ArrayBuffer 视图');
  const stdinData = ArrayBuffer.isView(input) ? Buffer.from(input.buffer, input.byteOffset, input.byteLength) : input;
  const argv = [cmd, ...args];
  if (signal?.aborted) {
    const detail = { argv, cwd: cwd ?? null, pid: null, durationMs: 0, exitCode: null, signal: null, stdout: '', stderr: '' };
    throw new SubprocessError('PROC_ABORTED', `已被调用方中止：${argv.join(' ')}`, detail, { cause: signal.reason });
  }
  const started = performance.now(); // 单调时钟：系统时间被改动不影响超时与耗时
  return new Promise((resolve, reject) => {
    const out = [];
    const errChunks = [];
    const state = { closed: false, settled: false, killing: null, killError: null, hardTimer: null, stdinError: undefined, bytes: 0 };
    let child;
    let timer = null;
    let failure = null; // 先记下失败原因，等子进程确实退出、进程树清干净之后再 reject
    const cleanup = () => {
      clearTimeout(timer);
      clearTimeout(state.hardTimer);
      timer = null;
      state.hardTimer = null;
      signal?.removeEventListener?.('abort', onAbort);
    };
    const spawnError = (err) => {
      cleanup();
      reject(new SubprocessError('PROC_SPAWN', `无法启动 ${cmd}：${err.message}`, { argv, cwd: cwd ?? null, stderr: err.message }, { cause: err }));
    };
    const result = () => ({
      argv, cwd: cwd ?? null, pid: child.pid ?? null, durationMs: performance.now() - started,
      exitCode: child.exitCode, signal: child.signalCode,
      stdout: capture ? Buffer.concat(out).toString('utf8') : '', stderr: capture ? Buffer.concat(errChunks).toString('utf8') : '',
      ...(state.stdinError === undefined ? {} : { stdinError: state.stdinError }),
    });
    const settle = () => {
      if (state.settled || !state.closed || state.killing) return;
      state.settled = true;
      cleanup();
      const r = result();
      if (failure) reject(new SubprocessError(failure.code, `${failure.message}：${argv.join(' ')}`, { ...r, stderr: redactedStderrTail(r.stderr) }, { cause: failure.cause, killError: state.killError }));
      else resolve({ ...r, ok: r.exitCode === 0 });
    };
    const abort = (code, message, cause) => {
      if (failure || state.settled) return;
      failure = { code, message, cause };
      if (child.pid === undefined) { // spawn 尚未拿到 pid（如 ENOENT）：没有进程树可杀，直接按当前失败收尾
        state.closed = true;
        settle();
        return;
      }
      // SIGKILL 也没能让子进程退出时不能无限等下去
      state.hardTimer = setTimeout(() => {
        if (state.settled) return;
        state.settled = true;
        cleanup();
        const r = result();
        reject(new SubprocessError('PROC_UNKILLABLE', `结束进程树之后子进程仍不退出：${argv.join(' ')}`, { ...r, stderr: redactedStderrTail(r.stderr) }, { cause: state.killError }));
      }, graceMs * 3 + 1_000);
      state.killing = killProcessTree(child.pid, { graceMs })
        .catch((err) => { state.killError = err; })
        .finally(() => { state.killing = null; settle(); });
    };
    function onAbort() { abort('PROC_ABORTED', '已被调用方中止', signal.reason); }

    try {
      const output = capture ? 'pipe' : 'inherit';
      const stdin = input !== undefined ? 'pipe' : capture ? 'ignore' : 'inherit';
      child = spawn(cmd, args, { cwd, env, detached: !IS_WINDOWS, windowsHide: true, stdio: [stdin, output, output] });
      child.once('error', (err) => {
        if (child.pid !== undefined) { if (!failure) failure = { code: 'PROC_SPAWN', message: `子进程出错：${err.message}`, cause: err }; return; }
        if (!failure) failure = { code: 'PROC_SPAWN', message: `无法启动 ${cmd}：${err.message}`, cause: err };
        state.closed = true;
        settle();
      });
      if (capture) {
        const collect = (chunks) => (chunk) => {
          if (failure || state.settled) return;
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          const remaining = maxBuffer - state.bytes;
          const take = Math.min(remaining, buf.length);
          if (take > 0) chunks.push(take === buf.length ? buf : buf.subarray(0, take));
          state.bytes += take;
          if (buf.length > remaining) {
            abort('PROC_MAX_BUFFER', `输出超过 ${maxBuffer} 字节`);
            child.stdout.resume();
            child.stderr.resume();
            child.stdout.destroy();
            child.stderr.destroy();
          }
        };
        child.stdout.on('data', collect(out));
        child.stderr.on('data', collect(errChunks));
      }
      if (input !== undefined) {
        child.stdin.on('error', (err) => { state.stdinError = err.code ?? err.message; });
        child.stdin.end(stdinData);
      }
      child.once('close', () => { state.closed = true; settle(); });
      if (timeoutMs > 0) timer = setTimeout(() => abort('PROC_TIMEOUT', `超过 ${timeoutMs}ms 未结束`), timeoutMs);
      if (signal) {
        if (signal.aborted) onAbort();
        else signal.addEventListener('abort', onAbort, { once: true });
      }
    } catch (err) {
      state.settled = true;
      if (!child) return spawnError(err);
      // 先用句柄同步终止直接子进程：Windows 的 taskkill 是另起的进程，启动这段时间里子进程照常运行；
      // 紧随其后的整树清理负责孙进程（此刻子进程刚起，尚未有机会派生）。
      child.kill('SIGKILL');
      const killed = child.pid ? killProcessTree(child.pid, { graceful: false, graceMs }) : Promise.resolve();
      killed.finally(cleanup).then(() => reject(err), (cause) =>
        reject(new AggregateError([err, cause], '子进程初始化及进程树清理失败', { cause: err })));
    }
  });
}
