// 北冥引擎 · Fail-Closed 行分隔 JSON 子进程渲染驱动（ipc-jsonl）。
// 支持 caps/1.0 握手 + open / render / query / probe / close、有界超时、AbortSignal 取消、
// stdin EPIPE 等异步流错误兜底、子进程干净回收与 FramePacket 严检。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import readline from 'node:readline';
import { CoreError, plainRecord } from '../kernel/errors.mjs';
import { validateFramePacket, validateRenderBackend } from '../kernel/spi.mjs';
import { getBuiltinCapsDescriptor, validateCapsDescriptor } from './caps.mjs';
import { assertFramePacket } from './frame-packet.mjs';

export const DEFAULT_IPC_TIMEOUT_MS = 15_000;
const KILL_GRACE_MS = 300;
const WIN32_TASKKILL_TIMEOUT_MS = 2_000;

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
    }, WIN32_TASKKILL_TIMEOUT_MS);
    timer.unref?.();
    killer.once('close', finish);
    killer.once('error', finish);
  });
}

function unavailableError(backendId, message, received = backendId) {
  return new CoreError({
    code: 'ENV_BACKEND_UNAVAILABLE',
    path: '/backend',
    received,
    expected: `可用的外部渲染后端可执行程序（${backendId}）`,
    message,
  });
}

function abortError(signal) {
  const reason = signal?.reason;
  if (reason instanceof Error) return reason;
  return new CoreError({
    code: 'INVALID_ARGUMENT',
    path: '/ipc/abort',
    received: 'AbortSignal',
    expected: '未被中止的后端请求',
    message: reason === undefined ? '后端请求被 AbortSignal 中止' : String(reason),
  });
}

function decodeBufferToTyped(raw, Ctor, fieldPath) {
  if (raw instanceof Ctor) return raw;
  if (typeof raw === 'string') {
    const buf = Buffer.from(raw, 'base64');
    if (buf.byteLength % Ctor.BYTES_PER_ELEMENT !== 0) {
      throw new CoreError({ code: 'INVALID_VALUE', path: fieldPath, expected: `${Ctor.name} 对齐字节流`, received: buf.byteLength });
    }
    const copy = new Uint8Array(buf.byteLength);
    copy.set(buf);
    return new Ctor(copy.buffer);
  }
  if (Array.isArray(raw)) return Ctor.from(raw);
  throw new CoreError({ code: 'INVALID_VALUE', path: fieldPath, expected: `base64 字符串或 ${Ctor.name} 像素数组`, received: typeof raw });
}

const FORMAT_CTOR = Object.freeze({ rgba8: Uint8Array, rgba16f: Uint16Array, gbrpf32le: Float32Array });

/** 将 ipc-jsonl 线缆帧结构解码为严格通过校验的 FramePacket。 */
export function decodeIpcFramePacket(raw) {
  if (!plainRecord(raw)) {
    throw new CoreError({ code: 'INVALID_VALUE', path: '/ipc/frame', expected: '帧包普通对象', received: raw });
  }
  const Ctor = FORMAT_CTOR[raw.format];
  if (!Ctor) {
    throw new CoreError({ code: 'INVALID_VALUE', path: '/ipc/frame/format', expected: 'rgba8 | rgba16f | gbrpf32le', received: raw.format });
  }
  const pixels = decodeBufferToTyped(raw.pixelsBase64 ?? raw.pixels, Ctor, '/ipc/frame/pixels');
  let aux;
  if (raw.aux !== undefined) {
    if (!plainRecord(raw.aux)) {
      throw new CoreError({ code: 'INVALID_VALUE', path: '/ipc/frame/aux', expected: 'AOV 辅助层对象映射', received: typeof raw.aux });
    }
    aux = new Map();
    for (const [name, entry] of Object.entries(raw.aux)) {
      const AuxCtor = name === 'objectId' ? Uint32Array : Float32Array;
      aux.set(name, decodeBufferToTyped(plainRecord(entry) ? (entry.base64 ?? entry.data) : entry, AuxCtor, `/ipc/frame/aux/${name}`));
    }
  }
  const packet = {
    frame: raw.frame,
    width: raw.width,
    height: raw.height,
    colorSpace: raw.colorSpace ?? (raw.format === 'rgba8' ? 'srgb' : 'linear-rec709'),
    format: raw.format,
    pixels,
    ...(aux ? { aux } : {}),
    ...(plainRecord(raw.telemetry) ? { telemetry: raw.telemetry } : {}),
  };
  assertFramePacket(packet);
  validateFramePacket(packet);
  return packet;
}

/** 创建行分隔 JSON 子进程 IPC 客户端（Fail-Closed、单请求超时、session/单次 AbortSignal 取消与异常安全销毁）。 */
export function createIpcJsonlClient({
  backendId = 'ext.ipc',
  command,
  args = [],
  cwd = undefined,
  env = {},
  timeoutMs = DEFAULT_IPC_TIMEOUT_MS,
  spawnFn = spawn,
  sessionSignal = null,
} = {}) {
  if (typeof command !== 'string' || !command.trim()) {
    throw unavailableError(backendId, `后端 ${backendId} 未配置可执行命令路径`, command);
  }
  if (sessionSignal?.aborted) {
    throw abortError(sessionSignal);
  }
  // 未注入 env（或空对象）时让子进程继承宿主环境，避免缺失 PATH 等系统键无故破坏 spawn。
  const spawnEnv = plainRecord(env) && Object.keys(env).length > 0 ? { ...env } : undefined;
  const useShell = process.platform === 'win32' && /\.(cmd|bat)$/i.test(command);
  const child = spawnFn(command, Array.isArray(args) ? args : [], {
    cwd,
    env: spawnEnv,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    ...(useShell ? { shell: true } : {}),
  });

  const pending = new Map();
  let nextId = 1;
  let closed = false;
  let terminatePromise = null;
  let stderrTail = '';
  let cachedCaps = null;

  function failAllPending(error) {
    for (const entry of [...pending.values()]) entry.reject(error);
    pending.clear();
  }

  const onSessionAbort = () => {
    failAllPending(abortError(sessionSignal));
    void terminateChild();
  };
  if (sessionSignal) {
    sessionSignal.addEventListener('abort', onSessionAbort, { once: true });
  }
  function detachSessionSignal() {
    if (sessionSignal) sessionSignal.removeEventListener('abort', onSessionAbort);
  }

  function terminateChild() {
    if (terminatePromise) return terminatePromise;
    closed = true;
    detachSessionSignal();
    terminatePromise = (async () => {
      try { child.stdin?.end?.(); } catch { /* 管道可能已关闭 */ }
      try { child.stdin?.destroy?.(); } catch { /* 管道可能已关闭 */ }
      if (child.exitCode !== null || child.signalCode !== null) return;
      await new Promise((resolve) => {
        let settled = false;
        let force = null;
        let hard = null;
        const done = () => {
          if (settled) return;
          settled = true;
          if (force !== null) { clearTimeout(force); force = null; }
          if (hard !== null) { clearTimeout(hard); hard = null; }
          child.off?.('exit', done);
          child.off?.('close', done);
          resolve();
        };
        child.once('exit', done);
        child.once('close', done);
        if (process.platform === 'win32') {
          // Windows 上 child.kill('SIGTERM') 直接 TerminateProcess 会留下孙进程孤儿；
          // 先靠关闭 stdin 触发 worker 优雅回收孙进程树，宽限期满再用 taskkill /T /F 强清整棵树。
          force = setTimeout(() => {
            force = null;
            if (settled || child.exitCode !== null || child.signalCode !== null) { done(); return; }
            void runWin32Taskkill(child.pid).then(() => {
              if (settled) return;
              if (child.exitCode === null && child.signalCode === null) {
                try { child.kill('SIGKILL'); } catch { /* 忽略已退出 */ }
              }
              if (child.exitCode !== null || child.signalCode !== null) { done(); return; }
              hard = setTimeout(done, KILL_GRACE_MS);
              hard.unref?.();
            });
          }, KILL_GRACE_MS);
          force.unref?.();
          return;
        }
        try { child.kill('SIGTERM'); } catch { done(); return; }
        force = setTimeout(() => {
          force = null;
          if (settled) return;
          if (child.exitCode === null && child.signalCode === null) {
            try { child.kill('SIGKILL'); } catch { /* 忽略已退出 */ }
          }
          if (child.exitCode !== null || child.signalCode !== null) { done(); return; }
          hard = setTimeout(done, KILL_GRACE_MS);
          hard.unref?.();
        }, KILL_GRACE_MS);
        force.unref?.();
      });
    })();
    return terminatePromise;
  }

  // 异步 EPIPE / ERR_STREAM_DESTROYED 等流错误统一走同一条失败路径，绝不抛未捕获错误崩掉宿主进程。
  function failTransport(err) {
    if (closed) return;
    const message = err?.message ?? String(err);
    failAllPending(unavailableError(backendId, `后端子进程 ${backendId} 传输失败：${message}`));
    void terminateChild();
  }

  child.stdin?.on('error', failTransport);
  child.stdout?.on('error', failTransport);
  child.stderr?.on('data', (chunk) => {
    stderrTail = (stderrTail + String(chunk)).slice(-2048);
  });
  child.stderr?.on('error', failTransport);

  child.on('error', (err) => {
    failAllPending(unavailableError(backendId, `无法启动后端子进程 ${backendId}：${err.message}`, command));
  });

  child.on('exit', (code, signal) => {
    detachSessionSignal();
    if (pending.size > 0) {
      failAllPending(unavailableError(
        backendId,
        `后端子进程 ${backendId} 异常退出（code=${String(code)}, signal=${String(signal)}）${stderrTail ? `：${stderrTail.trim()}` : ''}`,
      ));
    }
  });

  const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch (parseErr) {
      const err = new CoreError({ code: 'INVALID_JSON', path: '/ipc/stdout', received: trimmed.slice(0, 120), expected: '行分隔 JSON 响应', message: `IPC 响应 JSON 非法：${parseErr.message}` });
      failAllPending(err);
      void terminateChild();
      return;
    }
    if (!plainRecord(msg) || !pending.has(msg.id)) return;
    const entry = pending.get(msg.id);
    if (msg.ok === true) {
      entry.resolve(msg.result);
    } else {
      const errObj = plainRecord(msg.error) ? msg.error : {};
      entry.reject(new CoreError({
        code: typeof errObj.code === 'string' ? errObj.code : 'INTERNAL_BUG',
        path: typeof errObj.path === 'string' ? errObj.path : `/ipc/${entry.op}`,
        message: typeof errObj.message === 'string' ? errObj.message : `IPC ${entry.op} 调用失败`,
        received: errObj.received,
        expected: errObj.expected ?? '子进程操作成功',
      }));
    }
  });

  function request(op, params = {}, reqOpts = {}) {
    if (sessionSignal?.aborted) return Promise.reject(abortError(sessionSignal));
    const signal = reqOpts.signal;
    if (signal?.aborted) return Promise.reject(abortError(signal));
    if (closed || child.exitCode !== null || child.signalCode !== null) {
      return Promise.reject(unavailableError(backendId, `后端子进程 ${backendId} 已关闭`));
    }
    if (child.stdin.destroyed || !child.stdin.writable) {
      return Promise.reject(unavailableError(backendId, `后端子进程 ${backendId} 的标准输入不可写（进程可能已退出）`));
    }
    const id = nextId++;
    const limit = Number.isFinite(reqOpts.timeoutMs) ? reqOpts.timeoutMs : timeoutMs;
    return new Promise((resolve, reject) => {
      let timer = null;
      let onAbort = null;
      const cleanup = () => {
        if (timer !== null) { clearTimeout(timer); timer = null; }
        if (onAbort !== null && signal) signal.removeEventListener('abort', onAbort);
        pending.delete(id);
      };
      const entry = { op, timer: null, onAbort: null, resolve: null, reject: null };
      entry.resolve = (value) => { cleanup(); resolve(value); };
      entry.reject = (err) => { cleanup(); reject(err); };
      timer = setTimeout(() => {
        entry.reject(new CoreError({
          code: 'TIMEOUT_RENDER',
          path: `/ipc/${op}`,
          received: limit,
          expected: `子进程 ${backendId} 在 ${limit}ms 内响应 ${op}`,
        }));
        void terminateChild();
      }, limit);
      timer.unref?.();
      entry.timer = timer;
      if (signal && signal !== sessionSignal) {
        onAbort = () => {
          entry.reject(abortError(signal));
          void terminateChild();
        };
        entry.onAbort = onAbort;
        signal.addEventListener('abort', onAbort, { once: true });
      }
      pending.set(id, entry);
      try {
        child.stdin.write(`${JSON.stringify({ id, op, params })}\n`);
      } catch (writeErr) {
        entry.reject(unavailableError(backendId, `写入子进程 ${backendId} 失败：${writeErr.message}`));
      }
    });
  }

  async function handshake(signal) {
    if (cachedCaps) return cachedCaps;
    const rawCaps = await request('caps', { expectedFormat: 'caps/1.0' }, { signal });
    cachedCaps = validateCapsDescriptor(rawCaps);
    return cachedCaps;
  }

  async function close() {
    detachSessionSignal();
    if (!closed && child.exitCode === null && child.signalCode === null) {
      try { await request('close', {}, { timeoutMs: Math.min(1000, timeoutMs) }); } catch { /* 尽力通知关闭 */ }
    }
    rl.close();
    await terminateChild();
  }

  return Object.freeze({ handshake, request, close, getCaps: () => cachedCaps });
}

function commandExistsOnDisk(command) {
  if (typeof command !== 'string' || !command.trim()) return false;
  if (command.includes('/') || command.includes('\\')) return fs.existsSync(command);
  return true;
}

/** 构造实现 RenderBackend SPI 的 ipc-jsonl 子进程渲染后端适配器。 */
export function createIpcJsonlBackend({
  id,
  command = null,
  args = [],
  cwd = undefined,
  env = {},
  timeoutMs = DEFAULT_IPC_TIMEOUT_MS,
  deviceClass = 'gpu',
  capabilities = null,
  executorDigest = undefined,
  spawnFn = spawn,
  preflightCheck = null,
} = {}) {
  const defaultCaps = getBuiltinCapsDescriptor(id);
  const resolvedCapabilities = capabilities ?? Object.freeze({
    aov: Object.freeze([...(defaultCaps?.aov ?? [])]),
    sceneQuery: Object.freeze([...(defaultCaps?.sceneQuery ?? [])]),
  });

  return validateRenderBackend(Object.freeze({
    id,
    canonicalId: id,
    deviceClass: deviceClass ?? defaultCaps?.deviceClass ?? 'gpu',
    capabilities: resolvedCapabilities,
    ...(executorDigest ? { executorDigest } : {}),
    async open(shot, signal) {
      if (signal?.aborted) throw abortError(signal);
      let resolvedCommand = command;
      let resolvedArgs = args;
      if (typeof preflightCheck === 'function') {
        const pre = await preflightCheck({ id, shot, command, env });
        if (typeof pre?.command === 'string' && pre.command.trim()) resolvedCommand = pre.command.trim();
        else if (typeof pre?.binaryPath === 'string' && pre.binaryPath.trim()) resolvedCommand = pre.binaryPath.trim();
        if (Array.isArray(pre?.args)) resolvedArgs = pre.args;
      }
      if (signal?.aborted) throw abortError(signal);
      if (!resolvedCommand || !commandExistsOnDisk(resolvedCommand)) {
        throw unavailableError(id, `后端 ${id} 缺少可执行文件：${String(resolvedCommand ?? '<unset>')}`, resolvedCommand);
      }
      const client = createIpcJsonlClient({
        backendId: id,
        command: resolvedCommand,
        args: resolvedArgs,
        cwd,
        env,
        timeoutMs,
        spawnFn,
        sessionSignal: signal ?? null,
      });
      try {
        const caps = await client.handshake(signal);
        await client.request('open', { shot }, { signal });
        return Object.freeze({
          caps,
          executorDigest: caps.executorDigest ?? executorDigest ?? null,
          async renderFrame(frame, opts = {}, sig) {
            const wire = await client.request('render', { frame, opts }, { signal: sig });
            return decodeIpcFramePacket(wire);
          },
          async query(q = {}, sig) {
            return client.request('query', q, { signal: sig });
          },
          async probe(overlay = {}, sig) {
            return client.request('probe', overlay, { signal: sig });
          },
          async close() {
            await client.close();
          },
        });
      } catch (err) {
        await client.close().catch(() => {});
        throw err;
      }
    },
  }));
}
