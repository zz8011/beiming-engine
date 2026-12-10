#!/usr/bin/env node
// 北冥引擎 · beiming-raea IPC-JSONL 桥接 worker：把 caps/open/query/probe/render/close NDJSON 请求翻译到真实 D21 beiming-raea CLI 子命令。
// 全程异步 spawn 并追踪原生孙进程，确保取消/超时/SIGTERM/stdin 关闭时干净回收进程树，不留 GPU 孤儿进程。
// 绝不向 stdout 打印裸文本（否则破坏 JSONL 帧），诊断信息一律走 stderr；open 不空参 spawn beiming-raea。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { decodePngToRgba8 } from './png-rgba8.mjs';

const RAW = process.argv.slice(2);
function flagValue(name) {
  const i = RAW.indexOf(name);
  return i >= 0 && i + 1 < RAW.length ? RAW[i + 1] : null;
}
const raeaBin = flagValue('--raea-bin');

const CAPS = Object.freeze({
  format: 'caps/1.0',
  backendId: 'beiming-raea',
  renderMode: 'realtime-native',
  deviceClass: 'gpu',
  transport: 'ipc-jsonl',
  formats: Object.freeze(['rgba8']),
  aov: Object.freeze([]),
  sceneQuery: Object.freeze([]),
  determinism: 'hash-same-machine',
  maxResolution: Object.freeze([3840, 2160]),
  supportsProbe: true,
});

const CHILD_KILL_GRACE_MS = 100;
const MAX_CAPTURE_BYTES = 64 * 1024;

let tmpDirs = [];
let sessionState = { entry: null, width: null, height: null, fps: null };
const activeChildren = new Set();
// 在途回收链（child → Promise）与已回收集合：同一 child 只回收一次，停机须等在途链全部落定。
const reapsInFlight = new Map();
const reapedChildren = new WeakSet();
let shuttingDown = false;
let shutdownPromise = null;
let requestQueue = Promise.resolve();

function normalizeNonEmptyString(val) {
  return typeof val === 'string' && val.trim() ? val.trim() : null;
}

function normalizePositiveInt(val) {
  return Number.isSafeInteger(val) && val > 0 ? val : null;
}

/** 解析帧率：支持有限正数、有理数字符串（如 '24/1'、'30000/1001'）或正数字符串；非法值返回 null。 */
function parseFps(raw) {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw > 0 ? raw : null;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const slash = trimmed.indexOf('/');
    if (slash >= 0) {
      if (trimmed.indexOf('/', slash + 1) >= 0) return null;
      const num = Number(trimmed.slice(0, slash).trim());
      const den = Number(trimmed.slice(slash + 1).trim());
      if (!Number.isFinite(num) || !Number.isFinite(den) || num <= 0 || den <= 0) return null;
      const value = num / den;
      return Number.isFinite(value) && value > 0 ? value : null;
    }
    const value = Number(trimmed);
    return Number.isFinite(value) && value > 0 ? value : null;
  }
  return null;
}

function extractEntry(source) {
  if (!source || typeof source !== 'object') return null;
  return normalizeNonEmptyString(source.entry)
    ?? normalizeNonEmptyString(source.params?.entry)
    ?? normalizeNonEmptyString(source.scenePath)
    ?? normalizeNonEmptyString(source.scene?.entry)
    ?? normalizeNonEmptyString(source.scene?.scenePath)
    ?? normalizeNonEmptyString(source.module);
}

function extractSize(source) {
  if (!source || typeof source !== 'object') return { width: null, height: null };
  const res = Array.isArray(source.resolution)
    ? source.resolution
    : (Array.isArray(source.output?.size) ? source.output.size : null);
  return {
    width: normalizePositiveInt(source.width) ?? normalizePositiveInt(res?.[0]),
    height: normalizePositiveInt(source.height) ?? normalizePositiveInt(res?.[1]),
  };
}

function send(obj, onFlush) {
  const line = `${JSON.stringify(obj)}\n`;
  if (typeof onFlush === 'function') {
    try {
      process.stdout.write(line, onFlush);
    } catch {
      onFlush();
    }
    return;
  }
  try {
    process.stdout.write(line);
  } catch { /* 管道已关闭 */ }
}

function failResult(id, code, message) {
  send({ id, ok: false, error: { code, message } });
}

/** 运行时环境：防 BEIMING_RAEA_HOME 污染，并显式标记无源码树校验。 */
function runtimeEnv() {
  const env = { ...process.env, BEIMING_RAEA_NO_TREE: '1' };
  delete env.BEIMING_RAEA_HOME;
  return env;
}

/** 向 leader 自成的进程组发信号并返回是否送达；组已空（ESRCH）、无权（EPERM）或不支持进程组一律 false。signal=0 即存活探测。 */
function signalProcessGroup(pid, signal) {
  if (process.platform === 'win32' || !pid) return false;
  try { process.kill(-pid, signal); return true; } catch { return false; }
}
const processGroupAlive = (pid) => signalProcessGroup(pid, 0);

function signalProcessTree(child, signal) {
  if (signalProcessGroup(child?.pid, signal)) return;
  try { child.kill(signal); } catch { /* 忽略已退出 */ }
}

function runWin32Taskkill(pid) {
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
    }, 2000);
    timer.unref?.();
    killer.once('close', finish);
    killer.once('error', finish);
  });
}

/** 同一 child 只跑一条回收链：在途的复用同一 Promise；已落定的 child 不发信号（leader 早已退出，其组号可能已被别的进程组占用）。 */
function killAndReapChild(child) {
  if (!child || reapedChildren.has(child)) return Promise.resolve();
  if (!reapsInFlight.has(child)) {
    reapsInFlight.set(child, reapChildOnce(child).finally(() => { reapsInFlight.delete(child); reapedChildren.add(child); }));
  }
  return reapsInFlight.get(child);
}

/**
 * 终止并回收原生孙进程树（POSIX 进程组 SIGTERM → 宽限 → 组仍在才 SIGKILL；Windows 先 taskkill /T /F 整树清理再兜底 SIGKILL）。
 * 组级收尾独立于 leader 存活：leader 先退出不清组级升级定时器，免疫 SIGTERM 的同组孙进程在宽限期满后被 SIGKILL 补收；
 * leader 退出后只在组内仍有成员时才向整组发信号。
 */
async function reapChildOnce(child) {
  if (child.exitCode !== null || child.signalCode !== null) {
    // 调用时 leader 已退出：组内仍有成员才先 SIGTERM、宽限后 SIGKILL；定时器必须 ref（事件循环可能已无 ref 句柄）。
    if (signalProcessGroup(child.pid, 'SIGTERM')) {
      await new Promise((resolve) => setTimeout(resolve, CHILD_KILL_GRACE_MS));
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
      void runWin32Taskkill(child.pid).then(() => {
        if (settled) return;
        if (child.exitCode !== null || child.signalCode !== null) {
          done();
          return;
        }
        try { child.kill('SIGKILL'); } catch { /* 已退出 */ }
        hardTimer = setTimeout(done, CHILD_KILL_GRACE_MS);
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
        hardTimer = setTimeout(done, CHILD_KILL_GRACE_MS);
        hardTimer.unref?.();
      }, CHILD_KILL_GRACE_MS);
    }
  });
}

/** 异步有界调用真实 beiming-raea 二进制：保持事件循环活跃以便随时响应取消/SIGTERM 并回收孙进程。 */
function execRaeaAsync(args, { timeoutMs = 30_000 } = {}) {
  if (shuttingDown) {
    return Promise.resolve({ status: null, signal: 'SIGTERM', stdout: '', stderr: '', error: new Error('worker 正在关闭'), timedOut: false });
  }
  const isWin = process.platform === 'win32';
  const useShell = isWin && /\.(cmd|bat)$/i.test(raeaBin ?? '');
  const spawnOpts = isWin
    ? { env: runtimeEnv(), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, ...(useShell ? { shell: true } : {}) }
    : { env: runtimeEnv(), stdio: ['ignore', 'pipe', 'pipe'], detached: true };

  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(raeaBin, args, spawnOpts);
    } catch (err) {
      resolve({ status: null, signal: null, stdout: '', stderr: '', error: err, timedOut: false });
      return;
    }
    activeChildren.add(child);
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;
    let timer = null;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer !== null) { clearTimeout(timer); timer = null; }
      activeChildren.delete(child);
      resolve(result);
    };

    child.stdout?.on('data', (chunk) => {
      if (stdout.length < MAX_CAPTURE_BYTES) stdout += String(chunk).slice(0, MAX_CAPTURE_BYTES - stdout.length);
    });
    child.stderr?.on('data', (chunk) => {
      stderr = (stderr + String(chunk)).slice(-4096);
    });

    timer = setTimeout(() => {
      timedOut = true;
      void killAndReapChild(child).then(() => {
        finish({ status: null, signal: 'SIGKILL', stdout, stderr, error: new Error(`beiming-raea 执行超时（${timeoutMs}ms）`), timedOut: true });
      });
    }, timeoutMs);
    timer.unref?.();

    child.once('error', (err) => {
      finish({ status: null, signal: null, stdout, stderr, error: err, timedOut });
    });
    child.once('close', (code, signal) => {
      finish({ status: code, signal, stdout, stderr, error: timedOut ? new Error(`beiming-raea 执行超时（${timeoutMs}ms）`) : null, timedOut });
    });
  });
}

function sha256FileSync(p) {
  return createHash('sha256').update(fs.readFileSync(p)).digest('hex');
}

function isExecutableFile(p) {
  try {
    if (!fs.statSync(p).isFile()) return false;
    if (process.platform !== 'win32') fs.accessSync(p, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** 异步有界探针：读 --version 首行作为运行时版本元数据。 */
async function probeVersion() {
  const r = await execRaeaAsync(['--version'], { timeoutMs: 5000 });
  const first = String(r.stdout ?? '').trim().split(/\r?\n/)[0]?.trim();
  if (r.error) return { ok: false, reason: r.error.message };
  if (r.status !== 0 || !first) return { ok: false, reason: `--version 失败（code=${String(r.status)}）` };
  return { ok: true, version: first };
}

function removeDirQuiet(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 忽略清理失败 */ }
}

function cleanupTmp() {
  for (const d of tmpDirs) removeDirQuiet(d);
  tmpDirs = [];
}

/** 幂等停机：回收所有活跃原生孙进程树并等在途回收链落定，清理临时目录，关闭 readline 后退出。 */
function shutdownAndExit(code = 0, replyId = null) {
  if (shutdownPromise) return shutdownPromise;
  shuttingDown = true;
  sessionState = { entry: null, width: null, height: null, fps: null };
  shutdownPromise = (async () => {
    await Promise.all([...activeChildren].map((child) => killAndReapChild(child)));
    // 在途回收链（含 leader 已退后的组级升级定时器）全部落定后才退出，否则 process.exit 会掐掉尚未发出的 SIGKILL。
    for (let pending = [...reapsInFlight.values()]; pending.length > 0; pending = [...reapsInFlight.values()]) await Promise.allSettled(pending);
    cleanupTmp();
    rl.close();
    if (replyId !== null) {
      let exited = false;
      const exitNow = () => {
        if (exited) return;
        exited = true;
        process.exit(code);
      };
      const fallback = setTimeout(exitNow, 50);
      fallback.unref?.();
      send({ id: replyId, ok: true, result: { closed: true } }, exitNow);
      return;
    }
    process.exit(code);
  })();
  return shutdownPromise;
}

async function handle(req) {
  if (shuttingDown) return;
  const { id, op, params } = req;
  try {
    if (op === 'caps') {
      send({ id, ok: true, result: CAPS });
      return;
    }
    if (op === 'open') {
      if (!raeaBin) { failResult(id, 'ENV_BACKEND_UNAVAILABLE', '缺少 --raea-bin 参数'); return; }
      if (!isExecutableFile(raeaBin)) { failResult(id, 'ENV_BACKEND_UNAVAILABLE', 'beiming-raea 可执行文件不存在或不可执行'); return; }
      const shot = params?.shot;
      const fromShot = extractSize(shot);
      const fromParams = extractSize(params);
      sessionState = {
        entry: extractEntry(shot) ?? extractEntry(params),
        width: fromShot.width ?? fromParams.width,
        height: fromShot.height ?? fromParams.height,
        fps: parseFps(shot?.output?.fps) ?? parseFps(shot?.fps) ?? parseFps(params?.fps),
      };
      send({ id, ok: true, result: { opened: true, sessionId: `raea-${process.pid}-${Date.now().toString(36)}`, binarySha256: sha256FileSync(raeaBin) } });
      return;
    }
    if (op === 'probe') {
      const v = await probeVersion();
      if (shuttingDown) return;
      if (!v.ok) { failResult(id, 'ENV_BACKEND_UNAVAILABLE', `probe 失败：${v.reason}`); return; }
      send({ id, ok: true, result: { ok: true, version: v.version, executable: raeaBin, frame: params?.frame ?? 0 } });
      return;
    }
    if (op === 'query') {
      const v = await probeVersion();
      if (shuttingDown) return;
      if (!v.ok) { failResult(id, 'ENV_BACKEND_UNAVAILABLE', `query 失败：${v.reason}`); return; }
      send({ id, ok: true, result: { version: v.version } });
      return;
    }
    if (op === 'render') {
      const opts = params?.opts;
      const entry = extractEntry(params) ?? extractEntry(opts) ?? sessionState.entry;
      if (!entry) {
        failResult(id, 'CAPABILITY_UNSUPPORTED', 'RAEA render 需要场景输入（entry/scenePath），本桥接不支持无场景渲染');
        return;
      }
      const frameRaw = params?.frame ?? opts?.frame ?? 0;
      const frame = Number.isSafeInteger(frameRaw) && frameRaw >= 0 ? frameRaw : 0;
      const fromParams = extractSize(params);
      const fromOpts = extractSize(opts);
      const width = fromParams.width ?? fromOpts.width ?? sessionState.width;
      const height = fromParams.height ?? fromOpts.height ?? sessionState.height;
      const fps = parseFps(opts?.fps) ?? parseFps(params?.fps) ?? sessionState.fps;

      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-raea-render-'));
      tmpDirs.push(tmpDir);
      const outFile = path.join(tmpDir, 'frame.png');
      const cliArgs = ['render', entry, '-o', outFile, '--frame', String(frame)];
      if (width !== null) cliArgs.push('--w', String(width));
      if (height !== null) cliArgs.push('--h', String(height));
      if (fps !== null) cliArgs.push('--fps', String(fps));

      try {
        const r = await execRaeaAsync(cliArgs, { timeoutMs: 120_000 });
        if (shuttingDown) return;
        if (r.error || r.status !== 0) {
          failResult(id, 'ENV_BACKEND_UNAVAILABLE', `beiming-raea render 失败（code=${String(r.status ?? r.error?.code ?? 'spawn')}）：${String(r.stderr || r.error?.message || '').trim().slice(0, 300)}`);
          return;
        }
        let rawPng;
        try {
          rawPng = fs.readFileSync(outFile);
        } catch (err) {
          failResult(id, 'INVALID_VALUE', `render 未生成可读取的 PNG 输出文件：${err.message}`);
          return;
        }
        let decoded;
        try {
          decoded = decodePngToRgba8(rawPng);
        } catch (err) {
          failResult(id, 'INVALID_VALUE', `render 输出 PNG 解码失败：${err.message}`);
          return;
        }
        send({
          id,
          ok: true,
          result: {
            frame,
            width: decoded.width,
            height: decoded.height,
            colorSpace: 'srgb',
            format: 'rgba8',
            pixelsBase64: decoded.rgba.toString('base64'),
          },
        });
      } finally {
        removeDirQuiet(tmpDir);
        tmpDirs = tmpDirs.filter((d) => d !== tmpDir);
      }
      return;
    }
    failResult(id, 'INVALID_ARGUMENT', `未知 op：${String(op)}`);
  } catch (err) {
    if (!shuttingDown) failResult(id, 'INTERNAL_BUG', err?.message ?? String(err));
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (shuttingDown) return;
  const trimmed = line.trim();
  if (!trimmed) return;
  let req;
  try {
    req = JSON.parse(trimmed);
  } catch {
    send({ id: null, ok: false, error: { code: 'INVALID_JSON', message: '请求行不是合法 JSON' } });
    return;
  }
  if (!req || typeof req !== 'object' || Array.isArray(req) || !Number.isFinite(req.id)) {
    send({ id: null, ok: false, error: { code: 'INVALID_VALUE', message: '请求必须是带数字 id 的对象' } });
    return;
  }
  // close 立即抢占停机，绕过串行队列以立刻回收在途原生孙进程。
  if (req.op === 'close') {
    void shutdownAndExit(0, req.id);
    return;
  }
  requestQueue = requestQueue.then(() => handle(req)).catch((err) => {
    if (!shuttingDown) failResult(req.id, 'INTERNAL_BUG', err?.message ?? String(err));
  });
});

// 宿主关闭 stdin（EPIPE/abort/close）或发送 SIGTERM/SIGINT 时立即异步回收所有活跃原生孙进程并退出。
rl.on('close', () => { void shutdownAndExit(0); });
process.stdin.on('close', () => { void shutdownAndExit(0); });
process.stdin.on('end', () => { void shutdownAndExit(0); });
process.stdin.on('error', () => { void shutdownAndExit(0); });
process.on('SIGTERM', () => { void shutdownAndExit(0); });
process.on('SIGINT', () => { void shutdownAndExit(0); });
