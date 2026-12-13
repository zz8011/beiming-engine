#!/usr/bin/env node
// 北冥仓库 · 远程 agent：由控制机（tools/remote/cli.mjs）每次上传到工作站的 <root>/bin/ 后执行，只用 Node 内置模块与 git，
// 不依赖工作站上的 shell 语法、也不依赖被渲染的那个提交里有没有本文件。
//   node agent.mjs <操作> <base64url JSON 令牌>
//   操作：hello（机器信息）、prepare（缓存仓库里有没有这个提交）、run（检出 → 整机锁 → setup → 命令 → 收集产物与哈希）、cleanup、record（读回持久化的运行记录）
// 输出：stdout 最后一行是一个 JSON 对象（C2 信封的字段 + 各操作的数据）；过程日志与被运行命令的全部输出都走 stderr（控制机实时转发）。
// 中断：run 时 stdin 被关闭（控制机退出或 ssh 断开）就先对远端命令的进程组发 SIGINT，等它最多 INNER_GRACE_MS 交回带用量的信封，
// 再整组 SIGKILL；照常写运行记录（已用耗时、命令信封里的用量），删除本次工作树、释放锁，退出 130，stdout 带运行记录。
//
// <root> 下的布局：repo.git（缓存的裸仓库，按提交保存 refs/beiming/<sha>）、runs/<run-id>/（每次一个独立工作树）、runs/<run-id>.json（运行记录）、
//                 locks/slot-<n>.json（整机槽位锁）、locks/deps.json（建共享依赖时的锁）、deps/venv-<锁文件哈希>/（按锁文件共享的 Python 环境）
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const AGENT_VERSION = 1;
// 中断后等远端命令自己收尾（打印带用量的信封）的上限；控制机等代理回报的上限 STOP_REPORT_MS 比它长，派发一侧的宽限期又比后者长
const INNER_GRACE_MS = 5000;
let op = '', token = '';
// 控制机被强杀时 stdin、stderr、stdout 的管道一起断开：之后只停止转发与输出，不因写管道出错退出，照常收集用量、写运行记录、清理
let stderrOpen = true;
const toStderr = d => { if (!stderrOpen) return; try { process.stderr.write(d); } catch { stderrOpen = false; } };
const log = s => toStderr(`[工作站] ${s}\n`);
// 写完再退出（管道上 stdout 可能是异步的；run 时 stdin 的监听也会让进程不退出）
// run 时远端命令还没开跑就结束（槽位被占、setup 失败、开跑前被中断……）：回报 notStarted，控制机据此出「未启动」回执
let commandStarted = false;
const preRunUsage = () => (op === 'run' && !commandStarted ? { notStarted: true } : {});
const done = (exitCode, data = {}, error = null) => {
  const text = JSON.stringify({ ok: exitCode === 0, exitCode, command: `remote-agent ${op}`, error, outputs: [], runJson: null, warnings: [], agentVersion: AGENT_VERSION, ...preRunUsage(), ...data }) + '\n';
  try { process.stdout.write(text, () => process.exit(exitCode)); } catch { process.exit(exitCode); }
};
const die = (exitCode, code, message, hint = null, data = {}) => {
  try { fs.writeSync(1, JSON.stringify({ ok: false, exitCode, command: `remote-agent ${op}`, error: { code, message, hint }, outputs: [], runJson: null, warnings: [], agentVersion: AGENT_VERSION, ...preRunUsage(), ...data }) + '\n'); } catch { /* stdout 已关闭 */ }
  process.exit(exitCode);
};

let req = null;
let ROOT = '';
let D = null;
let GIT = 'git';

function sh(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', windowsHide: true, maxBuffer: 64 << 20, ...opts });
  return { code: r.status, stdout: r.stdout || '', stderr: r.stderr || '', error: r.error };
}
const git = (args, opts) => sh(GIT, args, opts);
const sha256 = buf => createHash('sha256').update(buf).digest('hex');
function fileSha256(p) {
  const h = createHash('sha256');
  const fd = fs.openSync(p, 'r');
  const buf = Buffer.allocUnsafe(1 << 20);
  try { let n; while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) h.update(buf.subarray(0, n)); } finally { fs.closeSync(fd); }
  return h.digest('hex');
}
const venvPython = v => (process.platform === 'win32' ? path.join(v, 'Scripts', 'python.exe') : path.join(v, 'bin', 'python'));
const SHA = /^[0-9a-f]{40}$/;
const RUN = /^[0-9A-Za-z][0-9A-Za-z._-]{5,80}$/;

function machine() {
  const gpus = [];
  if (process.platform !== 'darwin') {
    const r = sh('nvidia-smi', ['--query-gpu=name,driver_version,memory.total,utilization.gpu', '--format=csv,noheader,nounits'], { timeout: 8000 });
    if (r.code === 0) for (const l of r.stdout.trim().split('\n').filter(Boolean)) { const [name, driver, mem, util] = l.split(',').map(s => s.trim()); gpus.push({ name, driver, memoryMiB: +mem, util: +util }); }
  }
  return {
    hostname: os.hostname(), platform: process.platform, arch: os.arch(), release: os.release(), cpu: os.cpus()[0]?.model || null, cpus: os.cpus().length,
    memoryGiB: +(os.totalmem() / 2 ** 30).toFixed(1), node: process.version, git: (git(['--version']).stdout || '').trim() || null, gpus,
  };
}
function ensureDirs() { for (const d of Object.values(D)) fs.mkdirSync(d, { recursive: true }); }
function ensureRepo() {
  if (!fs.existsSync(path.join(D.repo, 'HEAD'))) {
    const r = git(['init', '--bare', '--quiet', D.repo]);
    if (r.code !== 0) die(3, 'git-missing', `建缓存仓库失败：${(r.stderr || r.error?.message || '').trim()}`, '在工作站上安装 git，或在机器档案里把 git 写成完整路径');
  }
}

// ── 整机锁：文件独占创建；持有者进程已不在时接管 ──
// 僵尸不算活着：没有回收进程的环境（例如不带 init 的容器）里，退出的看守进程会一直留着僵尸，不能因此占住槽位
const zombie = pid => { if (process.platform !== 'linux') return false; try { const st = fs.readFileSync(`/proc/${pid}/stat`, 'utf8'); return st[st.lastIndexOf(')') + 2] === 'Z'; } catch { return false; } };
const alive = pid => { try { process.kill(pid, 0); } catch (e) { return e.code === 'EPERM'; } return !zombie(pid); };
// 本次作业的进程组（组号是远端命令首领的进程号）还有没有成员：true 有；false 已清空；null 确认不了。
// 首领已回收时，组里还有成员系统就不会把这个号再分给新进程；与组号同号的进程又出现了，说明号已被复用，不能再认这个组。
function groupAlive(pgid) {
  if (process.platform === 'win32' || !pgid) return null;
  try { process.kill(pgid, 0); return null; } catch (e) { if (e.code !== 'ESRCH') return null; }
  try { process.kill(-pgid, 0); return true; } catch (e) { return e.code === 'ESRCH' ? false : null; }
}
// 槽位持有者还在：代理进程活着，或它留下的、确认归属的进程组还有成员
const holderAlive = h => alive(h.pid) || (h.pgid ? groupAlive(h.pgid) === true : false);
const SHARING_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
const sleepBuf = new Int32Array(new SharedArrayBuffer(4));
function retrySharing(fn, retries = 20) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return fn();
    } catch (e) {
      if (!SHARING_CODES.has(e?.code) || attempt >= retries) throw e;
      Atomics.wait(sleepBuf, 0, 0, Math.min(40, 5 + attempt * 3));
    }
  }
}
const rmForce = p => retrySharing(() => fs.rmSync(p, { force: true }));

const held = new Map();
const readLockMeta = p => {
  try { return JSON.parse(retrySharing(() => fs.readFileSync(p, 'utf8'), 4)); } catch { return null; }
};
const lockIdentity = cur => (cur ? (cur.token || `${cur.pid}:${cur.startedAt || ''}`) : null);
const isOwnedLock = (p, token) => {
  const cur = readLockMeta(p);
  return Boolean(cur && cur.token === token && cur.pid === process.pid);
};
function releaseLock(p) {
  const token = held.get(p);
  if (!token) return;
  held.delete(p);
  try {
    if (isOwnedLock(p, token)) rmForce(p);
  } catch { /* 尽力 */ }
}
function writeExclusiveLock(p, lockInfo) {
  retrySharing(() => fs.writeFileSync(p, JSON.stringify(lockInfo), { flag: 'wx' }));
}
function tryReapStaleLock(p, staleId) {
  const reapPath = `${p}.reap`;
  const reapToken = randomBytes(12).toString('hex');
  const reapInfo = { pid: process.pid, host: os.hostname(), token: reapToken, startedAt: new Date().toISOString() };
  try {
    writeExclusiveLock(reapPath, reapInfo);
  } catch (e) {
    if (e?.code !== 'EEXIST') throw e;
    const reapCur = readLockMeta(reapPath);
    if (reapCur && reapCur.host === os.hostname() && !holderAlive(reapCur)) {
      try {
        if (Date.now() - fs.statSync(reapPath).mtimeMs > 1000) rmForce(reapPath);
      } catch { /* 已被其他进程清理 */ }
    }
    return false;
  }
  try {
    const latest = readLockMeta(p);
    if (!latest || lockIdentity(latest) !== staleId || latest.host !== os.hostname() || holderAlive(latest)) return false;
    rmForce(p);
    return true;
  } finally {
    try { if (isOwnedLock(reapPath, reapToken)) rmForce(reapPath); } catch { /* 尽力 */ }
  }
}
function tryLock(p, info, allowReap = true) {
  const token = randomBytes(12).toString('hex');
  const lockInfo = { ...info, token };
  try {
    writeExclusiveLock(p, lockInfo);
    held.set(p, token);
    return true;
  } catch (e) {
    if (e?.code !== 'EEXIST') throw e;
    const cur = readLockMeta(p);
    if (allowReap && cur && cur.host === os.hostname() && !holderAlive(cur)) {
      if (tryReapStaleLock(p, lockIdentity(cur))) return tryLock(p, info, false);
    }
    return false;
  }
}
function releaseAll() { for (const p of [...held.keys()]) releaseLock(p); }
process.on('exit', releaseAll);
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function acquire(names, waitSec, info) {
  const deadline = Date.now() + Math.max(0, waitSec) * 1000;
  for (;;) {
    for (const n of names) { const p = path.join(D.locks, n); if (tryLock(p, info)) return p; }
    if (Date.now() >= deadline) {
      const holders = names.map(n => { try { return JSON.parse(fs.readFileSync(path.join(D.locks, n), 'utf8')); } catch { return null; } }).filter(Boolean);
      return { busy: holders };
    }
    await sleep(2000);
  }
}

// ── 子进程：输出转到 stderr；记住 stdout 尾部以便读取 C2 信封 ──
// 信号只发给本次亲手起的进程、进程组或经确认归属的后代，从不按名字找进程。
// Linux 上远端命令跑在一个「子进程回收者」小壳里（python3 标准库，prctl PR_SET_CHILD_SUBREAPER）：命令的后代不论另开进程组还是另开会话，
// 首领退出后都会挂到小壳下面，小壳按 /proc 里的父子关系从自己往下数整棵树，树空了才报 empty 并退出，所以小壳活着就等于这棵树还没清空。
// 其他平台（或 Linux 上没有 python3、prctl 不可用）只能盯首领的进程组，另开组或会话的后代管不到，用量一律标不完整（cleanup-untracked）。
// cleanup：complete 已清空；tree-alive 正常结束后还有后代在跑（不强杀，槽位留给它们）；incomplete 强杀后仍没清空；unconfirmed 确认不了。
const KILL_CONFIRM_MS = 3000;
const PIPE_DRAIN_MS = 1000;
const LEFTOVER_WAIT_MS = 1000;
const REAPER = String.raw`
import ctypes, json, os, signal, sys, time
def say(o):
    try: os.write(3, (json.dumps(o) + '\n').encode())
    except OSError: pass
if ctypes.CDLL(None, use_errno=True).prctl(36, 1, 0, 0, 0) != 0: sys.exit(97)
kill = False
def term(s, f):
    global kill
    kill = True
signal.signal(signal.SIGTERM, term)
signal.signal(signal.SIGINT, lambda s, f: None)
signal.signal(signal.SIGHUP, lambda s, f: None)
me = os.getpid()
try:
    leader = os.posix_spawnp(sys.argv[2], sys.argv[2:], dict(os.environ), setsigdef=(signal.SIGPIPE, signal.SIGINT, signal.SIGTERM, signal.SIGHUP), file_actions=[(os.POSIX_SPAWN_CLOSE, 3)])
except OSError as e:
    say({'spawnError': str(e)})
    sys.exit(96)
say({'leader': leader})
def tree():
    kids = {}
    for d in os.listdir('/proc'):
        if not d.isdigit(): continue
        try:
            with open('/proc/' + d + '/stat', 'rb') as f: st = f.read()
        except OSError: continue
        rest = st[st.rindex(b')') + 2:].split()
        if rest[0] == b'Z': continue
        kids.setdefault(int(rest[1]), []).append(int(d))
    out, todo = [], [me]
    while todo:
        for k in kids.get(todo.pop(), []):
            out.append(k)
            todo.append(k)
    return out
done = False
while True:
    while True:
        try: pid, status = os.waitpid(-1, os.WNOHANG)
        except ChildProcessError: break
        if pid == 0: break
        if pid == leader and not done:
            done = True
            say({'exit': os.waitstatus_to_exitcode(status)})
    left = tree()
    if done and not left:
        say({'empty': True})
        if sys.argv[1]:
            try: open(sys.argv[1], 'w').close()
            except OSError: pass
        break
    if kill:
        for p in left:
            try: os.kill(p, signal.SIGKILL)
            except OSError: pass
    time.sleep(0.05)
`;
let child = null;
const isNodeBin = bin => bin === process.execPath || /(?:^|[\\/])node(?:\.exe)?$/i.test(String(bin || ''));
// 只按本进程亲手起的子进程（及它的进程组）发信号；Windows 强杀整棵进程树（优雅停止先走 IPC，见 stopChildGracefully）
function killTree(c, sig = 'SIGKILL') {
  if (!c || c.exitCode !== null || c.signalCode !== null) return;
  try { if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(c.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }); else process.kill(-c.pid, sig); } catch { try { c.kill(sig); } catch { /* 已退出 */ } }
}
// 优雅停止远端命令：Windows 上先通过 IPC 发 { type: 'stop' } 让直连渲染器落盘独立计量回执并清理子进程，
// 超过 graceMs 仍未退出再 taskkill /T /F；POSIX 上先对进程组发 SIGINT，非受控树到点强杀
export function stopChildGracefully(c, { platform = process.platform, graceMs = INNER_GRACE_MS, kill = killTree } = {}) {
  if (!c || c.exitCode !== null || c.signalCode !== null) return { method: 'already-exited' };
  c.stopDeadline = Date.now() + graceMs;
  if (platform === 'win32') {
    let sent = false;
    if (typeof c.send === 'function' && c.connected !== false) {
      try { c.send({ type: 'stop' }); sent = true; } catch { sent = false; }
    }
    if (sent) {
      const timer = setTimeout(() => kill(c, 'SIGKILL'), graceMs);
      timer.unref?.();
      c.once?.('exit', () => clearTimeout(timer));
      return { method: 'ipc', timer };
    }
    kill(c, 'SIGKILL');
    return { method: 'kill' };
  }
  kill(c, 'SIGINT');
  if (!c.tracked) {
    const timer = setTimeout(() => kill(c, 'SIGKILL'), graceMs);
    timer.unref?.();
    c.once?.('exit', () => clearTimeout(timer));
    return { method: 'sigint', timer };
  }
  return { method: 'sigint' };
}
async function clearGroup(pgid, untilMs) {
  let killed = false;
  for (;;) {
    const state = groupAlive(pgid);
    if (state === false) return 'complete';
    if (state === null) return 'unconfirmed';
    if (Date.now() >= untilMs) {
      if (killed) return 'incomplete';
      try { process.kill(-pgid, 'SIGKILL'); } catch { /* 下一轮再看 */ }
      killed = true;
      untilMs = Date.now() + KILL_CONFIRM_MS;
    }
    await sleep(50);
  }
}
const signalNumber = sig => ({ SIGHUP: 1, SIGINT: 2, SIGKILL: 9, SIGTERM: 15 }[sig] || os.constants.signals[sig] || 1);
// 树空了之后小壳在 treeMark 留一个标记文件：代理已经退出时，记录靠它补成「已清空」（见 record 操作）
// 起子进程，交回 { code, signal, exitKnown, tail, cleanup, tree, holderPid }。
// 停止由 abort 设 c.stopDeadline：先对进程组发 SIGINT，到点还没清空就强杀整棵树（Linux）或整组（其他平台）。
function runChild(cmd, args, { cwd, env, treeMark = '' }) {
  const bin = cmd === 'node' ? process.execPath : cmd;
  return process.platform === 'linux' ? runTracked(bin, args, { cwd, env, treeMark }) : runGrouped(bin, args, { cwd, env });
}
const TAIL_LIMIT = 1 << 20;
const RECEIPT_MAX_BYTES = 256 << 10;
const OUTPUTS_MANIFEST_MAX_BYTES = 32 << 20;
const USAGE_RECEIPT_ENV = 'BEIMING_USAGE_RECEIPT';
const OUTPUTS_MANIFEST_ENV = 'BEIMING_OUTPUTS_MANIFEST';
function writeJsonAtomicExclusive(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let tmp = null, fd = null;
  for (let i = 0; i < 16; i++) {
    const cand = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
    try { fd = fs.openSync(cand, 'wx'); tmp = cand; break; } catch (e) { if (e.code !== 'EEXIST') throw e; }
  }
  if (!tmp) throw new Error(`无法在目录内独占创建临时文件：${path.dirname(file)}`);
  try {
    fs.writeFileSync(fd, JSON.stringify(value, null, 2) + '\n');
    fs.closeSync(fd);
    fd = null;
    retrySharing(() => fs.renameSync(tmp, file));
  } catch (e) {
    if (fd !== null) { try { fs.closeSync(fd); } catch { /* 已关 */ } }
    try { rmForce(tmp); } catch { /* 尽力 */ }
    throw e;
  }
}
async function withRecordLock(runId, fn, waitMs = 5000) {
  ensureDirs();
  const lockPath = path.join(D.locks, `record-${runId}.json`);
  const info = { pid: process.pid, host: os.hostname(), runId, startedAt: new Date().toISOString() };
  const boundedWait = Number.isFinite(waitMs) && waitMs >= 0 ? Math.min(waitMs, 5000) : 5000;
  const deadline = Date.now() + boundedWait;
  let locked = false;
  for (;;) {
    if (tryLock(lockPath, info)) { locked = true; break; }
    if (Date.now() >= deadline) break;
    await sleep(20);
  }
  try {
    return await fn(locked);
  } finally {
    if (locked) releaseLock(lockPath);
  }
}
function collectOutput(c, state) {
  c.stdout.on('data', d => {
    toStderr(d);
    const next = state.tail + d.toString('utf8');
    if (next.length > TAIL_LIMIT) {
      state.truncated = true;
      state.tail = next.slice(-TAIL_LIMIT);
    } else {
      state.tail = next;
    }
  });
  c.stderr.on('data', d => toStderr(d));
  c.stdout.on('close', () => { state.closed = true; });
}
async function drain(c, state) {
  for (const end = Date.now() + PIPE_DRAIN_MS; !state.closed && Date.now() < end;) await sleep(20);
  if (!state.closed) { c.stdout.destroy(); c.stderr.destroy(); }
}
export function runGrouped(bin, args, { cwd, env, forceIpc = false, onSpawn = null } = {}) {
  return new Promise(resolve => {
    const state = { tail: '', closed: false, truncated: false };
    let c, settled = false;
    const useIpc = (process.platform === 'win32' || forceIpc) && isNodeBin(bin);
    const stdio = useIpc ? ['ignore', 'pipe', 'pipe', 'ipc'] : ['ignore', 'pipe', 'pipe'];
    try { c = child = spawn(bin, args, { cwd, env, windowsHide: true, detached: process.platform !== 'win32', stdio }); } catch (e) { return resolve({ code: null, signal: null, exitKnown: false, error: e, tail: '', stdoutTruncated: false, cleanup: 'complete', tree: 'untracked' }); }
    c.stopDeadline = null;
    c.useIpcStop = useIpc;
    onSpawn?.(c);
    const finish = r => { if (settled) return; settled = true; child = null; resolve({ tail: state.tail, stdoutTruncated: state.truncated, tree: 'untracked', ...r }); };
    collectOutput(c, state);
    c.on('error', e => { if (c.pid === undefined) finish({ code: null, signal: null, exitKnown: false, error: e, cleanup: 'complete' }); });
    c.on('exit', async (code, signal) => {
      try { if (c.connected) c.disconnect(); } catch { /* 已断开 */ }
      const cleanup = process.platform === 'win32' ? 'complete' : await clearGroup(c.pid, c.stopDeadline ?? Date.now());
      await drain(c, state);
      finish({ code: code ?? 128 + signalNumber(signal), signal: signal ? signalNumber(signal) : null, exitKnown: true, cleanup, pgid: c.pid });
    });
  });
}
function runTracked(bin, args, { cwd, env, treeMark }) {
  return new Promise(resolve => {
    const state = { tail: '', closed: false, truncated: false };
    let c, settled = false, ctl = '', leader = null, exitValue = null, empty = false, reaperGone = false;
    try { c = child = spawn('python3', ['-c', REAPER, treeMark, bin, ...args], { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe', 'pipe'] }); } catch { return resolve(runGrouped(bin, args, { cwd, env })); }
    c.stopDeadline = null;
    const finish = r => { if (settled) return; settled = true; child = null; resolve({ tail: state.tail, stdoutTruncated: state.truncated, tree: 'tracked', ...r }); };
    collectOutput(c, state);
    c.stdio[3].on('data', d => {
      ctl += d.toString('utf8');
      for (let i; (i = ctl.indexOf('\n')) >= 0;) {
        let m = null;
        try { m = JSON.parse(ctl.slice(0, i)); } catch { /* 坏行 */ }
        ctl = ctl.slice(i + 1);
        if (m?.leader) leader = m.leader;
        if (m && 'exit' in m) exitValue = m.exit;
        if (m?.empty) empty = true;
      }
    });
    c.stdio[3].on('error', () => {});
    // 没有 python3 或回收者设不上：退回只盯进程组
    c.on('error', () => { if (c.pid === undefined && !settled) { settled = true; child = null; resolve(runGrouped(bin, args, { cwd, env })); } });
    c.on('exit', code => {
      reaperGone = true;
      if (leader === null && (code === 97 || code === 96) && !settled) {
        settled = true; child = null;
        resolve(code === 97 ? runGrouped(bin, args, { cwd, env }) : { code: null, signal: null, exitKnown: false, error: new Error('无法启动远端命令'), tail: state.tail, cleanup: 'complete', tree: 'tracked' });
      }
    });
    c.tracked = true;
    (async () => {
      // 首领退出后最多再等 LEFTOVER_WAIT_MS 看树空没空；被中断时到 stopDeadline 请小壳强杀整棵树，再等 KILL_CONFIRM_MS
      let killed = false, waitUntil = null;
      for (;;) {
        if (empty || reaperGone || settled) break;
        const deadline = c.stopDeadline;
        if (deadline !== null && !killed && Date.now() >= deadline) {
          try { process.kill(c.pid, 'SIGTERM'); } catch { /* 已退出 */ }
          killed = true;
          waitUntil = Date.now() + KILL_CONFIRM_MS;
        }
        if (exitValue !== null && deadline === null && waitUntil === null) waitUntil = Date.now() + LEFTOVER_WAIT_MS;
        if (waitUntil !== null && Date.now() >= waitUntil && (killed || deadline === null)) break;
        await sleep(20);
      }
      if (settled) return;
      const cleanup = empty ? 'complete' : reaperGone ? 'unconfirmed' : killed ? 'incomplete' : 'tree-alive';
      await drain(c, state);
      const exitKnown = exitValue !== null;
      finish({
        code: !exitKnown ? null : exitValue >= 0 ? exitValue : 128 - exitValue, signal: exitKnown && exitValue < 0 ? -exitValue : null, exitKnown,
        cleanup, ...(cleanup === 'tree-alive' || cleanup === 'incomplete' ? { holderPid: c.pid } : {}),
      });
      if (!empty) c.unref();   // 小壳留着看守剩下的后代，树空了自己退出
    })();
  });
}
// 命令的最终 C2 信封：仓库命令行 --json 时标准输出只有一个信封、写在最后（可能是多行缩进格式）。
// 只认标准输出末尾那一个完整的信封：从末尾往前找顶格的「{」，那里到末尾整段要能解析成一个对象；前面的阶段输出一概不认。
// 信封里的退出码还要与命令实际的退出码一致，否则不认（被截断、被杀时留下的旧信封不算最终）。
function finalEnvelope(text, { code, exitKnown } = {}) {
  const tail = text.replace(/\s+$/, '');
  for (let i = tail.length - 1; i >= 0; i--) {
    if (tail[i] !== '{' || (i > 0 && tail[i - 1] !== '\n')) continue;
    let j;
    try { j = JSON.parse(tail.slice(i)); } catch { continue; }
    if (!j || typeof j !== 'object' || Array.isArray(j) || !('exitCode' in j) || !('ok' in j)) return null;
    if (exitKnown && j.exitCode !== code) return null;
    return j;
  }
  return null;
}
// 命令信封里的用量：仓库命令行（tools/lib 的 C2 信封）把它放在 data.cost；直接写在顶层 cost 的也认
function envelopeCost(envelope) {
  const cost = envelope?.cost ?? envelope?.data?.cost;
  return cost && typeof cost === 'object' && !Array.isArray(cost) ? cost : null;
}
// 命令自己声明的用量缺口（例如走常驻守护进程、运行时缺逐帧计量）：放在 data.costGap 或顶层 costGap，即使退出码 0 也标不完整进待补账
function envelopeCostGap(envelope) {
  const gap = envelope?.costGap ?? envelope?.data?.costGap;
  return typeof gap === 'string' && gap.trim() ? gap.trim() : null;
}
// 命令交回的分批已核实小计与逐批证据（某批失测时保全其余有效批次，不因单批缺口丢掉全部账据）
function cleanPartialCost(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (!(typeof raw.gpuSeconds === 'number' && Number.isFinite(raw.gpuSeconds) && raw.gpuSeconds >= 0)) return null;
  if (!(Number.isSafeInteger(raw.renderedFrames) && raw.renderedFrames >= 0)) return null;
  return { gpuSeconds: raw.gpuSeconds, renderedFrames: raw.renderedFrames };
}
function cleanUsageRecords(raw) {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const out = raw.slice(0, 128).filter(item => item && typeof item === 'object' && !Array.isArray(item));
  return out.length ? out : null;
}
const envelopePartialCost = envelope => cleanPartialCost(envelope?.partialCost ?? envelope?.data?.partialCost);
const envelopeUsageRecords = envelope => cleanUsageRecords(envelope?.usageRecords ?? envelope?.data?.usageRecords);

const DIRECT_RENDER_NPM_SCRIPTS = new Set([
  'stills', 'video', 'video:4k', 'b:render', 'c:build', 'beiming:build',
  'offscreen:compare', 'offscreen:bench', 'offscreen:farm',
  'lookdev:sweep', 'golden', 'determinism', 'native:bridge', 'native:sequence', 'ci:smoke',
]);
const DIRECT_RENDER_ENTRY_RE = /(?:^|\/)(?:engine\/render\/(?:video|still|native|build)\.mjs|tools\/film\/beiming\.mjs|tools\/offscreen\/(?:compare|bench|farm)\.mjs|tools\/lookdev\/sweep\.mjs|tools\/baseline\/(?:golden|determinism)\.mjs|engine\/native\/(?:bridge\/export|sequence)\.mjs|tests\/ci\/smoke-render\.mjs)$/i;

// 识别会消耗 GPU 帧渲染的全部仓库入口（覆盖直接 node 入口、统一入口 beiming 的子命令与 package.json 全部渲染 npm 脚本（含已删的旧名，远端可能是旧检出），排除 --help / -h / --version / --plan / --check-only）：
// 这些入口即使退出码 0，若没有有效定稿独立回执（BEIMING_USAGE_RECEIPT），一律不得判 complete，必须进待补账
export function isRenderCommand(cmd) {
  if (!Array.isArray(cmd) || !cmd.length) return false;
  const norm = cmd.map(a => String(a || '').replace(/\\/g, '/'));
  if (norm.some(a => a === '--help' || a === '-h' || a === '--version' || a === '--plan' || a === '--check-only')) return false;
  const firstPosAfter = idx => {
    for (let i = idx + 1; i < norm.length; i++) {
      if (norm[i] === '--') continue;
      if (!norm[i].startsWith('-')) return norm[i];
    }
    return null;
  };
  for (let i = 0; i < norm.length; i++) {
    const tok = norm[i];
    if (DIRECT_RENDER_ENTRY_RE.test(tok)) return true;
    if (/(?:^|\/)engine\/offscreen\/cli\.mjs$/i.test(tok)) {
      return ['render', 'stills', 'batch'].includes(firstPosAfter(i));
    }
    if (/(?:^|\/)tools\/film\/cli\.mjs$/i.test(tok)) {
      return ['build', 'animatic', 'stills', 'render'].includes(firstPosAfter(i));
    }
    // 统一入口：beiming <子命令> 或 node tools/cli.mjs <子命令>（第一个词是程序名才算 beiming，免得把 films/beiming 这类参数当成入口）
    if (/(?:^|\/)tools\/cli\.mjs$/i.test(tok) || (i === 0 && /(?:^|\/)beiming(?:\.cmd)?$/i.test(tok))) {
      const sub = firstPosAfter(i);
      const next = firstPosAfter(norm.indexOf(sub, i + 1));
      if (sub === 'film') return ['build', 'animatic', 'stills', 'render'].includes(next);
      if (sub === 'offscreen') return ['render', 'stills', 'batch'].includes(next);
      if (sub === 'b') return next === 'render';
      return false;
    }
    if ((tok === 'npm' || /(?:^|\/)npm(?:\.cmd)?$/i.test(tok)) && (norm[i + 1] === 'run' || norm[i + 1] === 'run-script')) {
      let j = i + 2;
      while (j < norm.length && norm[j].startsWith('-') && norm[j] !== '--') {
        if (norm[j] === '--prefix' || norm[j] === '-C') j += 2;
        else j += 1;
      }
      const script = norm[j];
      if (!script) continue;
      if (DIRECT_RENDER_NPM_SCRIPTS.has(script)) return true;
      if (script === 'film') return ['build', 'animatic', 'stills', 'render'].includes(firstPosAfter(j));
      if (script === 'offscreen') return ['render', 'stills', 'batch'].includes(firstPosAfter(j));
    }
  }
  return false;
}

// 独立完整产物清单（BEIMING_OUTPUTS_MANIFEST，位于工作树之外）：防止海量静帧撑爆 stdout 尾部 1 MiB 导致产物无法核验
export function readOutputsManifestFile(file, { code, exitKnown } = {}) {
  if (!file || !fs.existsSync(file)) return null;
  try {
    const st = fs.statSync(file);
    if (!st.isFile() || st.size > OUTPUTS_MANIFEST_MAX_BYTES) return { corrupt: true };
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!j || typeof j !== 'object' || Array.isArray(j) || j.schemaVersion !== 1 || !Array.isArray(j.outputs)) return { corrupt: true };
    if (exitKnown && typeof j.exitCode === 'number' && j.exitCode !== code) return { corrupt: true };
    return { corrupt: false, outputs: j.outputs, runJson: typeof j.runJson === 'string' ? j.runJson : null };
  } catch {
    return { corrupt: true };
  }
}

// 独立定长计量回执（BEIMING_USAGE_RECEIPT，位于工作树之外）：不受 stdout 尾部 1 MiB 截断影响，且在取消清树后依然保留
function readUsageReceiptFile(file) {
  if (!file || !fs.existsSync(file)) return null;
  try {
    const st = fs.statSync(file);
    if (!st.isFile() || st.size > RECEIPT_MAX_BYTES) return { corrupt: true };
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!j || typeof j !== 'object' || Array.isArray(j)) return { corrupt: true };
    const cost = j.cost && typeof j.cost === 'object' && !Array.isArray(j.cost) ? j.cost : null;
    const costGap = typeof j.costGap === 'string' && j.costGap.trim() ? j.costGap.trim() : null;
    return {
      corrupt: false,
      command: typeof j.command === 'string' ? j.command : null,
      final: j.final === true,
      cost,
      costGap,
      partialCost: cleanPartialCost(j.partialCost),
      usageRecords: cleanUsageRecords(j.usageRecords),
    };
  } catch {
    return { corrupt: true };
  }
}

// 合并独立回执与信封证据：
//   · 已知渲染入口（requireReceipt=true）强制要求有效定稿独立回执；缺回执或未定稿时绝不采信 stdout 信封为完整 cost，
//     只将 stdout 证据保留进 partialCost / envelope 供待补账复核；
//   · 非渲染命令优先认有效回执，其次认信封，stdout 被截断导致信封丢失时标 envelope-truncated 进待补账
export function resolveUsageEvidence({ envelope, receipt, stdoutTruncated = false, requireReceipt = false }) {
  const envCost = envelopeCost(envelope);
  const envGap = envelopeCostGap(envelope);
  const envPartial = envelopePartialCost(envelope);
  const envRecords = envelopeUsageRecords(envelope);
  let cost = null, costGap = null;
  let partialCost = receipt ? (receipt.partialCost ?? envPartial) : envPartial;
  const usageRecords = receipt ? (receipt.usageRecords ?? envRecords) : envRecords;
  if (receipt) {
    if (receipt.corrupt || !receipt.final) {
      costGap = 'receipt-not-final';
      if (!partialCost) partialCost = cleanPartialCost(envCost);
    } else if (usableCost(receipt.cost) && !receipt.costGap) {
      cost = receipt.cost;
    } else {
      costGap = receipt.costGap || envGap || 'receipt-no-cost';
      if (!partialCost) partialCost = cleanPartialCost(envCost);
    }
  } else if (requireReceipt) {
    costGap = envGap || 'receipt-missing';
    if (!partialCost) partialCost = cleanPartialCost(envCost);
  } else {
    cost = envCost;
    costGap = envGap;
    if (!usableCost(cost) && !costGap && stdoutTruncated && !envelope) {
      costGap = 'envelope-truncated';
    }
  }
  const usageReceipt = (receipt || cost || costGap || partialCost || usageRecords) ? {
    fromFile: Boolean(receipt),
    ...(receipt && { final: !receipt.corrupt && receipt.final === true, command: receipt.command ?? null }),
    ...(cost && { cost }),
    ...(costGap && { costGap }),
    ...(partialCost && { partialCost }),
    ...(usageRecords && { usageRecords }),
  } : null;
  return { cost, costGap, partialCost, usageRecords, usageReceipt };
}
// 能证明「用量完整」的 cost：普通对象，且显卡秒已知（gpuSeconds 是不小于 0 的有限数，或有逐帧耗时）。空对象不算。
const usableCost = cost => cost !== null && typeof cost === 'object' && !Array.isArray(cost) &&
  ((typeof cost.gpuSeconds === 'number' && Number.isFinite(cost.gpuSeconds) && cost.gpuSeconds >= 0) || (Array.isArray(cost.frameMetas) && cost.frameMetas.length > 0));
// 运行记录里「用量是否完整」的唯一判断（「未启动」回执由控制机另出）。能判完整的只有两种：
//   命令以退出码 0 正常结束、没被中断、且没有声明 costGap（报没报 cost 都算），或者交回了能用的 cost；同时整棵进程树已确认清空。
// 缺什么写进 usageGaps：no-cost 加上退出的情形（interrupted / exit-nonzero / exit-signal / exit-unknown）或 cost-gap:<原因>，cleanup-* 是清理的情形。
function usageVerdict({ aborted, run, cost, costGap = null }) {
  const gaps = [];
  const cleanExit = !aborted && run.exitKnown && run.signal === null && run.code === 0;
  if (!usableCost(cost)) {
    if (!cleanExit) {
      gaps.push('no-cost', aborted ? 'interrupted' : !run.exitKnown ? 'exit-unknown' : run.signal !== null ? 'exit-signal' : 'exit-nonzero');
      if (costGap) gaps.push(`cost-gap:${costGap}`);
    } else if (costGap) {
      gaps.push('no-cost', `cost-gap:${costGap}`);
    }
  }
  if (run.tree !== 'tracked') gaps.push('cleanup-untracked');
  if (run.cleanup !== 'complete') gaps.push(`cleanup-${run.cleanup}`);
  return { usage: gaps.length ? 'incomplete' : 'complete', usageGaps: gaps };
}

// ── 产物收集：精确路径、目录（递归）、含 * 或 ** 的模式；只收工作树内的文件 ──
function walk(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (e.name !== '.git' && e.name !== 'node_modules' && e.name !== '.venv') walk(p, out); } else if (e.isFile()) out.push(p);
  }
  return out;
}
const toRel = (base, p) => path.relative(base, p).split(path.sep).join('/');
function globRe(pat) {
  let re = '';
  for (let i = 0; i < pat.length; i++) {
    const c = pat[i];
    if (c === '*' && pat[i + 1] === '*') { re += '.*'; i++; if (pat[i + 1] === '/') i++; } else if (c === '*') re += '[^/]*'; else if (c === '?') re += '[^/]'; else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}
function collect(base, patterns) {
  const files = new Set();
  for (const raw of patterns) {
    const pat = String(raw).replace(/\\/g, '/').replace(/^\.\//, '');
    const abs = path.resolve(base, pat);
    if (!abs.startsWith(base + path.sep) && abs !== base) continue;
    if (!/[*?]/.test(pat)) {
      if (fs.existsSync(abs)) (fs.statSync(abs).isDirectory() ? walk(abs) : [abs]).forEach(f => files.add(f));
      continue;
    }
    const segs = pat.split('/');
    const fixed = segs.slice(0, segs.findIndex(x => /[*?]/.test(x))).join('/');
    const re = globRe(pat);
    for (const f of walk(path.join(base, fixed))) if (re.test(toRel(base, f))) files.add(f);
  }
  return [...files].sort().map(f => { const st = fs.statSync(f); return { path: toRel(base, f), size: st.size, sha256: fileSha256(f) }; });
}

function removeWorktree(runDir) {
  if (fs.existsSync(runDir)) {
    const r = git(['-C', D.repo, 'worktree', 'remove', '--force', runDir]);
    if (r.code !== 0) fs.rmSync(runDir, { recursive: true, force: true });
  }
  git(['-C', D.repo, 'worktree', 'prune']);
}

async function opRun() {
  const { sha, runId } = req;
  if (!SHA.test(sha || '') || !RUN.test(runId || '')) die(2, 'usage', 'sha 或 runId 不合法');
  if (!Array.isArray(req.cmd) || !req.cmd.length) die(2, 'usage', '缺少要运行的命令');
  ensureDirs(); ensureRepo();
  const runDir = path.join(D.runs, runId);
  const t0 = Date.now(), timing = {};
  let aborted = false;
  const abort = () => {
    if (aborted) return;
    aborted = true;
    if (commandStarted && child) {
      // 命令在跑：让它自己收尾，下面的主流程等本次的进程组清空后照常写运行记录（Windows 先走 IPC 通知收尾落盘回执，超时再强杀）
      log('控制机已断开：中断远端命令，写运行记录后清理');
      stopChildGracefully(child);
      return;
    }
    log('控制机已断开：结束子进程、删除本次工作树、释放锁');
    killTree(child);
    try { removeWorktree(runDir); } catch { /* 尽力 */ }
    releaseAll();
    die(130, 'interrupted', '远端命令开跑之前被中断，没有运行记录', null, { runId, sha, manifestPath: null, manifest: null });
  };
  if (req.watchStdin) { process.stdin.on('end', abort); process.stdin.on('close', abort); process.stdin.resume(); }
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, abort);   // 本机传输时 Ctrl+C 也会直接送到 agent
  if (req.bundle) {
    const b = path.join(D.runs, `${runId}.bundle`);
    const r = git(['-C', D.repo, 'fetch', '--quiet', b, `refs/beiming/run:refs/beiming/${sha}`]);
    fs.rmSync(b, { force: true });
    if (r.code !== 0) die(1, 'bundle-failed', `导入代码包失败：${r.stderr.trim()}`, '重跑；仍失败时运行 remote cleanup 后再试');
  }
  if (git(['-C', D.repo, 'cat-file', '-e', `${sha}^{commit}`]).code !== 0) die(1, 'commit-missing', `缓存仓库里没有提交 ${sha}`, '重跑（控制机会重新发送代码包）');
  if (fs.existsSync(runDir)) die(2, 'usage', `运行目录已存在：${runDir}`, '换一个 runId，或先 remote cleanup');
  const wt = git(['-C', D.repo, 'worktree', 'add', '--detach', '--quiet', runDir, sha]);
  if (wt.code !== 0) die(1, 'worktree-failed', `检出 ${sha.slice(0, 12)} 失败：${wt.stderr.trim()}`, '检查工作站磁盘空间与 root 权限');
  timing.checkout = (Date.now() - t0) / 1000;
  const info = { pid: process.pid, host: os.hostname(), runId, sha, startedAt: new Date().toISOString() };
  const slot = await acquire(Array.from({ length: req.slots || 1 }, (_, i) => `slot-${i}.json`), req.wait || 0, info);
  if (slot.busy) { removeWorktree(runDir); die(5, 'busy', `工作站的 ${req.slots || 1} 个远程槽位都被占用：${slot.busy.map(h => `${h.runId}（${h.startedAt}）`).join('、')}`, '等它结束，或加 --wait <秒> 排队'); }
  const env = { ...process.env, ...(req.env || {}), PYTHONUTF8: '1' };
  let setupResult = null, venv = null;
  if (req.setup) {
    const setupJs = path.join(runDir, 'tools', 'env', 'setup.mjs');
    if (!fs.existsSync(setupJs)) { removeWorktree(runDir); die(3, 'setup-missing', `提交 ${sha.slice(0, 12)} 里没有 tools/env/setup.mjs（早于环境工具）`, '换新一点的提交，或加 --no-setup 并在机器档案的 env 里给出 BEIMING_PYTHON 等'); }
    const lockFile = path.join(runDir, 'requirements.lock');
    venv = path.join(D.deps, `venv-${fs.existsSync(lockFile) ? sha256(fs.readFileSync(lockFile)).slice(0, 12) : 'nolock'}`);
    const depsLock = await acquire(['deps.json'], 1800, info);
    if (depsLock.busy) { removeWorktree(runDir); die(5, 'busy', '共享依赖正被另一个任务建立，超过 30 分钟', '稍后重跑'); }
    log(`setup（共享 Python 环境 ${path.basename(venv)}）…`);
    const t1 = Date.now();
    const s = await runChild('node', [setupJs, '--json', '--venv', venv, '--no-hooks'], { cwd: runDir, env });
    releaseLock(depsLock);
    setupResult = finalEnvelope(s.tail, s);
    timing.setup = (Date.now() - t1) / 1000;
    if (s.code !== 0) {
      removeWorktree(runDir);
      return done(s.code || 1, { runId, sha, machine: machine(), timing, setup: setupResult }, { code: 'setup-failed', message: `工作站上 setup 失败（退出码 ${s.code}）：${setupResult?.error?.message || ''}`, hint: setupResult?.error?.hint || '看上面转发的日志' });
    }
    env.BEIMING_PYTHON = venvPython(venv);
  }
  // 本次的进程没确认清空时不交还槽位：Linux 上锁的持有者换成看守整棵树的小壳（树空了它才退出），
  // 其他平台强杀后进程组仍有成员时记下组号（见 holderAlive）。都清空了、或连归属都确认不了时照常释放，记在运行记录的 cleanup 里。
  const keepSlotIfLeft = res => {
    if (typeof slot !== 'string') return;
    const holder = res.holderPid ? { pid: res.holderPid } : res.cleanup === 'incomplete' && res.pgid ? { pgid: res.pgid } : null;
    if (!holder) return;
    try { fs.writeFileSync(slot, JSON.stringify({ ...info, ...holder, leftover: true })); held.delete(slot); } catch { /* 写不了就照常释放 */ }
  };
  log(`运行：${req.cmd.join(' ')}`);
  const t2 = Date.now();
  commandStarted = true;
  const treeMark = path.join(D.runs, `${runId}.tree-empty`);
  const receiptPath = path.join(D.runs, `${runId}.usage.json`);
  const outputsManifestPath = path.join(D.runs, `${runId}.outputs.json`);
  fs.rmSync(receiptPath, { force: true });
  fs.rmSync(outputsManifestPath, { force: true });
  env[USAGE_RECEIPT_ENV] = receiptPath;
  env[OUTPUTS_MANIFEST_ENV] = outputsManifestPath;
  const r = await runChild(req.cmd[0], req.cmd.slice(1), { cwd: runDir, env, treeMark });
  // 标记只给「代理走了之后树才空」的情形用；树在代理眼前清空（或确认不了）的，标记当场删掉，不留在运行目录里
  if (r.cleanup !== 'tree-alive') fs.rmSync(treeMark, { force: true });
  timing.command = (Date.now() - t2) / 1000;
  const envelope = finalEnvelope(r.tail, r);
  const receipt = readUsageReceiptFile(receiptPath);
  const outputsManifest = readOutputsManifestFile(outputsManifestPath, r);
  const evidence = resolveUsageEvidence({
    envelope,
    receipt,
    stdoutTruncated: Boolean(r.stdoutTruncated),
    requireReceipt: isRenderCommand(req.cmd),
  });
  // 产物清单优先认完整信封，信封因 stdout 超限被截断时回退独立产物清单（BEIMING_OUTPUTS_MANIFEST）；
  // 若非中断且截断/清单损坏导致产物不可核验，必须标 outputsUnverifiable=true，控制机据此禁止删除远端工作树并返回取回失败
  let declaredOutputs = [];
  let outputsUnverifiable = false;
  if (!aborted) {
    if (envelope && Array.isArray(envelope.outputs)) {
      declaredOutputs = envelope.outputs;
    } else if (outputsManifest && !outputsManifest.corrupt) {
      declaredOutputs = outputsManifest.outputs;
    } else if ((r.stdoutTruncated && !envelope) || outputsManifest?.corrupt) {
      outputsUnverifiable = true;
    }
  }
  // 中断后不收产物（工作树马上删掉），运行记录只为带回已用的耗时、已确认用量与分批核实证据
  const patterns = aborted ? [] : [...(req.fetch || []), ...declaredOutputs.map(o => o?.path).filter(Boolean)];
  const files = collect(runDir, patterns);
  timing.total = (Date.now() - t0) / 1000;
  const manifest = {
    schemaVersion: 1, runId, sha, command: req.cmd, exitCode: aborted ? 130 : r.code, exitSignal: r.signal ?? null, exitKnown: r.exitKnown,
    error: aborted ? 'interrupted' : r.error ? String(r.error.message || r.error) : null,
    machine: machine(), env: Object.keys(req.env || {}), venv: venv ? path.basename(venv) : null, setup: setupResult ? { ok: setupResult.ok, steps: setupResult.steps } : null,
    stdoutTruncated: Boolean(r.stdoutTruncated),
    ...(outputsUnverifiable && { outputsUnverifiable: true }),
    ...(evidence.usageReceipt && { usageReceipt: evidence.usageReceipt }),
    envelope: envelope ? {
      ok: envelope.ok, exitCode: envelope.exitCode, command: envelope.command, error: envelope.error, outputs: envelope.outputs, runJson: envelope.runJson,
      // 作业自己回报的用量（显卡秒、分档 token 等）、用量缺口与分批证据原样带回，由控制机一侧按账本口径清洗
      ...(envelopeCost(envelope) && { cost: envelopeCost(envelope) }),
      ...(envelopeCostGap(envelope) && { costGap: envelopeCostGap(envelope) }),
      ...(envelopePartialCost(envelope) && { partialCost: envelopePartialCost(envelope) }),
      ...(envelopeUsageRecords(envelope) && { usageRecords: envelopeUsageRecords(envelope) }),
    } : null,
    files, timing, finishedAt: new Date().toISOString(),
    // 本次作业起的进程清没清空（tree：整棵树能不能确认）；没清空时可能还在消耗没记进来的显卡时间
    cleanup: r.cleanup, tree: r.tree,
    ...usageVerdict({ aborted, run: r, cost: evidence.cost, costGap: evidence.costGap }),
  };
  const manifestPath = path.join(D.runs, `${runId}.json`);
  if (aborted) {
    let written = true;
    try { writeJsonAtomicExclusive(manifestPath, manifest); } catch (e) { written = false; log(`写运行记录失败：${e.message}`); }
    try { removeWorktree(runDir); } catch { /* 尽力 */ }
    keepSlotIfLeft(r);
    releaseAll();
    // 运行记录没写成就不交回：控制机据此告知「没拿到用量」，不当成零
    return done(130, { runId, sha, manifestPath: written ? manifestPath : null, manifest: written ? manifest : null },
      { code: 'interrupted', message: written ? '控制机已断开，远端命令已中断，运行记录已写' : '控制机已断开，远端命令已中断，但运行记录没写成', hint: '重新运行同一条命令' });
  }
  writeJsonAtomicExclusive(manifestPath, manifest);
  keepSlotIfLeft(r);
  releaseAll();
  if (req.watchStdin) { process.stdin.off('end', abort); process.stdin.off('close', abort); process.stdin.pause(); }
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.off(sig, abort);
  const code = r.error ? 3 : r.code;
  done(code, { runId, sha, runDir, manifestPath, manifest },
    code === 0 ? null : { code: r.error ? 'command-missing' : 'command-failed', message: r.error ? `无法启动 ${req.cmd[0]}：${r.error.message}` : `命令退出码 ${r.code}${envelope?.error ? `：${envelope.error.message}` : ''}`, hint: envelope?.error?.hint || '看上面转发的日志' });
}

function opCleanup() {
  ensureDirs();
  const ids = req.runId ? [req.runId] : [];
  if (req.stale) {
    const maxAge = (req.days ?? 7) * 86400_000;
    for (const e of fs.readdirSync(D.runs, { withFileTypes: true })) {
      if (!e.isDirectory()) continue;
      const lockedBy = fs.readdirSync(D.locks).map(n => { try { return JSON.parse(fs.readFileSync(path.join(D.locks, n), 'utf8')); } catch { return null; } }).filter(h => h && holderAlive(h)).map(h => h.runId);
      if (lockedBy.includes(e.name)) continue;
      if (Date.now() - fs.statSync(path.join(D.runs, e.name)).mtimeMs > maxAge || req.all) ids.push(e.name);
    }
    for (const n of fs.readdirSync(D.locks)) {
      const p = path.join(D.locks, n);
      let h = null;
      try { h = JSON.parse(fs.readFileSync(p, 'utf8')); } catch { /* 坏锁 */ }
      if (!h || (h.host === os.hostname() && !holderAlive(h))) fs.rmSync(p, { force: true });
    }
  }
  const removed = [];
  // 还有本次作业的进程在跑（槽位被它的看守占着）的运行目录不删
  const busyRuns = new Set(fs.readdirSync(D.locks).map(n => { try { return JSON.parse(fs.readFileSync(path.join(D.locks, n), 'utf8')); } catch { return null; } }).filter(h => h && h.leftover && holderAlive(h)).map(h => h.runId));
  for (const id of ids) {
    if (!RUN.test(id) || busyRuns.has(id)) continue;
    removeWorktree(path.join(D.runs, id));
    fs.rmSync(path.join(D.runs, `${id}.bundle`), { force: true });
    fs.rmSync(path.join(D.runs, `${id}.tree-empty`), { force: true });
    fs.rmSync(path.join(D.runs, `${id}.usage.json`), { force: true });
    fs.rmSync(path.join(D.runs, `${id}.outputs.json`), { force: true });
    removed.push(id);
  }
  if (fs.existsSync(path.join(D.repo, 'HEAD'))) git(['-C', D.repo, 'worktree', 'prune']);
  done(0, { removed });
}

function recordUsageForUpgrade(latest) {
  const requireReceipt = isRenderCommand(latest.command);
  const rcpt = latest.usageReceipt;
  const fromValidFile = rcpt?.fromFile === true && rcpt?.final === true;
  if (requireReceipt) {
    if (fromValidFile && usableCost(rcpt.cost) && !rcpt.costGap) return { cost: rcpt.cost, costGap: null };
    return { cost: null, costGap: rcpt?.costGap || latest.envelope?.costGap || (rcpt?.fromFile ? 'receipt-not-final' : 'receipt-missing') };
  }
  if (rcpt?.fromFile) {
    if (fromValidFile && usableCost(rcpt.cost) && !rcpt.costGap) return { cost: rcpt.cost, costGap: null };
    return { cost: null, costGap: rcpt?.costGap || latest.envelope?.costGap || 'receipt-not-final' };
  }
  const cost = rcpt?.cost ?? latest.envelope?.cost ?? null;
  const costGap = rcpt?.costGap ?? latest.envelope?.costGap ?? (latest.stdoutTruncated && !latest.envelope ? 'envelope-truncated' : null);
  return { cost, costGap };
}

async function main() {
  [op, token] = process.argv.slice(2);
  process.stderr.on('error', () => { stderrOpen = false; });
  process.stdout.on('error', () => {});
  try { req = JSON.parse(Buffer.from(token || '', 'base64url').toString('utf8')); } catch { die(2, 'usage', '参数令牌无法解析', '由 tools/remote/cli.mjs 调用，不要手动运行'); }
  if (!req.root) die(2, 'usage', '缺 root');
  ROOT = path.resolve(req.root);
  D = { repo: path.join(ROOT, 'repo.git'), runs: path.join(ROOT, 'runs'), locks: path.join(ROOT, 'locks'), deps: path.join(ROOT, 'deps'), bin: path.join(ROOT, 'bin') };
  GIT = req.git || 'git';

  if (op === 'hello') { ensureDirs(); done(0, { machine: machine(), root: ROOT }); }
  else if (op === 'prepare') {
    ensureDirs(); ensureRepo();
    const have = SHA.test(req.sha || '') && git(['-C', D.repo, 'cat-file', '-e', `${req.sha}^{commit}`]).code === 0;
    const tips = git(['-C', D.repo, 'for-each-ref', '--sort=-committerdate', '--count=50', '--format=%(objectname)', 'refs/beiming/']).stdout.split('\n').filter(s => SHA.test(s));
    done(0, { have, tips, machine: machine(), runId: `${new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15)}-${(req.sha || '').slice(0, 7)}-${randomBytes(2).toString('hex')}` });
  }
  else if (op === 'run') await opRun();
  else if (op === 'cleanup') opCleanup();
  else if (op === 'record') {
    // 取回工作站上持久化的运行记录（控制机断连或被强杀后补账用）
    if (!RUN.test(req.runId || '')) die(2, 'usage', 'runId 不合法');
    const file = path.join(D.runs, `${req.runId}.json`);
    const treeEmptyPath = path.join(D.runs, `${req.runId}.tree-empty`);
    const readRecord = () => {
      let raw;
      try {
        raw = retrySharing(() => fs.readFileSync(file, 'utf8'));
      } catch (e) {
        if (e?.code === 'ENOENT') die(1, 'record-missing', `工作站上没有运行记录 ${req.runId}`);
        die(1, 'record-read-failed', `读取工作站运行记录 ${req.runId} 失败（${e?.code || 'ERR'}）：${e?.message || e}`);
      }
      let rec = null;
      try {
        rec = JSON.parse(raw);
      } catch (e) {
        die(1, 'record-corrupt', `工作站运行记录 ${req.runId} JSON 损坏：${e?.message || e}`);
      }
      if (rec?.runId !== req.runId) die(1, 'record-missing', `工作站上的运行记录编号不符：${req.runId}`);
      return rec;
    };
    let record = readRecord();
    // 收尾时还有后代在跑（tree-alive），之后看守的小壳确认树已清空：在每轮独占锁内重新读盘并独占写盘；
    // 锁超时未取得锁（!locked）时严禁无锁写回或删标记，只读最新记录返回
    if (record.cleanup === 'tree-alive' && fs.existsSync(treeEmptyPath)) {
      record = await withRecordLock(req.runId, locked => {
        const latest = readRecord();
        if (!locked) return latest;
        if (latest.cleanup !== 'tree-alive' || latest.usage === 'complete') {
          if (latest.cleanup === 'complete') rmForce(treeEmptyPath);
          return latest;
        }
        if (!fs.existsSync(treeEmptyPath)) return latest;
        const run = { exitKnown: latest.exitKnown !== false, code: latest.exitCode, signal: latest.exitSignal ?? null, tree: latest.tree, cleanup: 'complete' };
        const { cost, costGap } = recordUsageForUpgrade(latest);
        const upgraded = { ...latest, cleanup: run.cleanup, treeEmptied: true, ...usageVerdict({ aborted: latest.error === 'interrupted', run, cost, costGap }) };
        writeJsonAtomicExclusive(file, upgraded);
        rmForce(treeEmptyPath);
        return upgraded;
      }, req.lockWaitMs);
    }
    // 运行目录还在（产物没取回就被中断时保留着）：交回它的位置，控制机据此补取产物
    const runDir = path.join(D.runs, req.runId);
    done(0, { record, runDir: fs.existsSync(runDir) ? runDir : null });
  }
  else die(2, 'usage', `不认识的操作：${op}`, '可选：hello、prepare、run、cleanup、record');
}

const isSelfMain = () => {
  if (!process.argv[1]) return false;
  try {
    const real = p => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
    return real(path.resolve(process.argv[1])) === real(fileURLToPath(import.meta.url));
  } catch { return false; }
};
if (isSelfMain()) await main();
