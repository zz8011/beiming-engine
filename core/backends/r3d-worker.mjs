#!/usr/bin/env node
// 北冥引擎 · beiming-r3d IPC-JSONL 桥接 worker：把 caps/open/query/probe/render/close NDJSON 请求翻译到真实 D21 beiming-r3d CLI 子命令。
// 全程异步 spawn 并追踪原生孙进程，确保取消/超时/SIGTERM/stdin 关闭时干净回收进程树，不留 GPU 孤儿进程。
// 绝不向 stdout 打印裸文本（否则破坏 JSONL 帧），诊断信息一律走 stderr；open 不空参 spawn beiming-r3d。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { decodePngToRgba8 } from './png-rgba8.mjs';
import { createChildReaper } from './worker-reap.mjs';

const RAW = process.argv.slice(2);
function flagValue(name) {
  const i = RAW.indexOf(name);
  return i >= 0 && i + 1 < RAW.length ? RAW[i + 1] : null;
}
const r3dBin = flagValue('--r3d-bin');
const defaultWorkDir = flagValue('--work-dir');

const CAPS = Object.freeze({
  format: 'caps/1.0',
  backendId: 'beiming-r3d',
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

const MAX_CAPTURE_BYTES = 64 * 1024;
const HASH_CHUNK_BYTES = 1024 * 1024;

let tmpDirs = [];
let sessionState = { entry: null, width: null, height: null, fps: null, workDir: null };
const reaper = createChildReaper();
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

/** 运行时环境：防 BEIMING_R3D_HOME 污染，并显式标记无源码树校验。 */
function runtimeEnv() {
  const env = { ...process.env, BEIMING_R3D_NO_TREE: '1' };
  delete env.BEIMING_R3D_HOME;
  return env;
}

/** 异步有界调用真实 beiming-r3d 二进制：保持事件循环活跃以便随时响应取消/SIGTERM 并回收孙进程。 */
function execR3dAsync(args, { timeoutMs = 30_000, cwd = null } = {}) {
  if (shuttingDown) {
    return Promise.resolve({ status: null, signal: 'SIGTERM', stdout: '', stderr: '', error: new Error('worker 正在关闭'), timedOut: false });
  }
  const isWin = process.platform === 'win32';
  const useShell = isWin && /\.(cmd|bat)$/i.test(r3dBin ?? '');
  const cwdOpt = typeof cwd === 'string' && cwd.trim() ? { cwd: cwd.trim() } : {};
  const spawnOpts = isWin
    ? { env: runtimeEnv(), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, ...cwdOpt, ...(useShell ? { shell: true } : {}) }
    : { env: runtimeEnv(), stdio: ['ignore', 'pipe', 'pipe'], detached: true, ...cwdOpt };

  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(r3dBin, args, spawnOpts);
    } catch (err) {
      resolve({ status: null, signal: null, stdout: '', stderr: '', error: err, timedOut: false });
      return;
    }
    reaper.track(child);
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;
    let timer = null;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer !== null) { clearTimeout(timer); timer = null; }
      reaper.untrack(child);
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
      void reaper.killAndReap(child).then(() => {
        finish({ status: null, signal: 'SIGKILL', stdout, stderr, error: new Error(`beiming-r3d 执行超时（${timeoutMs}ms）`), timedOut: true });
      });
    }, timeoutMs);
    timer.unref?.();

    child.once('error', (err) => {
      finish({ status: null, signal: null, stdout, stderr, error: err, timedOut });
    });
    child.once('close', (code, signal) => {
      finish({ status: code, signal, stdout, stderr, error: timedOut ? new Error(`beiming-r3d 执行超时（${timeoutMs}ms）`) : null, timedOut });
    });
  });
}

function sha256FileSync(p) {
  const hash = createHash('sha256');
  const fd = fs.openSync(p, 'r');
  try {
    const buf = Buffer.allocUnsafe(HASH_CHUNK_BYTES);
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      hash.update(buf.subarray(0, n));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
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
  const r = await execR3dAsync(['--version'], { timeoutMs: 5000 });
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
  sessionState = { entry: null, width: null, height: null, fps: null, workDir: null };
  shutdownPromise = (async () => {
    await reaper.reapAll();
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
      if (!r3dBin) { failResult(id, 'ENV_BACKEND_UNAVAILABLE', '缺少 --r3d-bin 参数'); return; }
      if (!isExecutableFile(r3dBin)) { failResult(id, 'ENV_BACKEND_UNAVAILABLE', 'beiming-r3d 可执行文件不存在或不可执行'); return; }
      const shot = params?.shot;
      const fromShot = extractSize(shot);
      const fromParams = extractSize(params);
      sessionState = {
        entry: extractEntry(shot) ?? extractEntry(params),
        width: fromShot.width ?? fromParams.width,
        height: fromShot.height ?? fromParams.height,
        fps: parseFps(shot?.output?.fps) ?? parseFps(shot?.fps) ?? parseFps(params?.fps),
        workDir: normalizeNonEmptyString(shot?.workDir) ?? normalizeNonEmptyString(shot?.filmDir) ?? normalizeNonEmptyString(params?.workDir) ?? normalizeNonEmptyString(defaultWorkDir),
      };
      send({ id, ok: true, result: { opened: true, sessionId: `r3d-${process.pid}-${Date.now().toString(36)}`, binarySha256: sha256FileSync(r3dBin) } });
      return;
    }
    if (op === 'probe') {
      const v = await probeVersion();
      if (shuttingDown) return;
      if (!v.ok) { failResult(id, 'ENV_BACKEND_UNAVAILABLE', `probe 失败：${v.reason}`); return; }
      send({ id, ok: true, result: { ok: true, version: v.version, executable: r3dBin, frame: params?.frame ?? 0 } });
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
        failResult(id, 'CAPABILITY_UNSUPPORTED', 'R3D render 需要场景输入（entry/scenePath），本桥接不支持无场景渲染');
        return;
      }
      const frameRaw = params?.frame ?? opts?.frame ?? 0;
      const frame = Number.isSafeInteger(frameRaw) && frameRaw >= 0 ? frameRaw : 0;
      const fromParams = extractSize(params);
      const fromOpts = extractSize(opts);
      const width = fromParams.width ?? fromOpts.width ?? sessionState.width;
      const height = fromParams.height ?? fromOpts.height ?? sessionState.height;
      const fps = parseFps(opts?.fps) ?? parseFps(params?.fps) ?? sessionState.fps;
      const workDir = normalizeNonEmptyString(opts?.workDir) ?? normalizeNonEmptyString(params?.workDir) ?? sessionState.workDir;

      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-r3d-render-'));
      tmpDirs.push(tmpDir);
      const outFile = path.join(tmpDir, 'frame.png');
      const cliArgs = ['render', entry, '-o', outFile, '--frame', String(frame)];
      if (width !== null) cliArgs.push('--w', String(width));
      if (height !== null) cliArgs.push('--h', String(height));
      if (fps !== null) cliArgs.push('--fps', String(fps));

      try {
        const r = await execR3dAsync(cliArgs, { timeoutMs: 120_000, cwd: workDir });
        if (shuttingDown) return;
        if (r.error || r.status !== 0) {
          failResult(id, 'ENV_BACKEND_UNAVAILABLE', `beiming-r3d render 失败（code=${String(r.status ?? r.error?.code ?? 'spawn')}）：${String(r.stderr || r.error?.message || '').trim().slice(0, 300)}`);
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
