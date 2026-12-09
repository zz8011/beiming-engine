// 北冥引擎 · Fail-Closed 行分隔 JSON 子进程渲染驱动（ipc-jsonl）。
// 支持 caps/1.0 握手 + open / render / query / probe / close、有界超时、子进程干净回收与 FramePacket 严检。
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

function unavailableError(backendId, message, received = backendId) {
  return new CoreError({
    code: 'ENV_BACKEND_UNAVAILABLE',
    path: '/backend',
    received,
    expected: `可用的外部渲染后端可执行程序（${backendId}）`,
    message,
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

/** 创建行分隔 JSON 子进程 IPC 客户端（Fail-Closed、单请求超时与异常安全销毁）。 */
export function createIpcJsonlClient({
  backendId = 'ext.ipc',
  command,
  args = [],
  cwd = undefined,
  env = {},
  timeoutMs = DEFAULT_IPC_TIMEOUT_MS,
  spawnFn = spawn,
} = {}) {
  if (typeof command !== 'string' || !command.trim()) {
    throw unavailableError(backendId, `后端 ${backendId} 未配置可执行命令路径`, command);
  }
  const child = spawnFn(command, Array.isArray(args) ? args : [], {
    cwd,
    env: plainRecord(env) ? { ...env } : {},
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });

  const pending = new Map();
  let nextId = 1;
  let closed = false;
  let stderrTail = '';
  let cachedCaps = null;

  function failAllPending(error) {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    pending.clear();
  }

  async function terminateChild() {
    if (closed) return;
    closed = true;
    try { child.stdin?.end(); } catch { /* 管道可能已关闭 */ }
    if (child.exitCode !== null || child.killed) return;
    await new Promise((resolve) => {
      let settled = false;
      const done = () => { if (!settled) { settled = true; resolve(); } };
      child.once('exit', done);
      try { child.kill('SIGTERM'); } catch { done(); }
      const force = setTimeout(() => {
        if (child.exitCode === null) {
          try { child.kill('SIGKILL'); } catch { /* 忽略已退出 */ }
        }
        done();
      }, KILL_GRACE_MS);
      force.unref?.();
    });
  }

  child.stderr?.on('data', (chunk) => {
    stderrTail = (stderrTail + String(chunk)).slice(-2048);
  });

  child.on('error', (err) => {
    failAllPending(unavailableError(backendId, `无法启动后端子进程 ${backendId}：${err.message}`, command));
  });

  child.on('exit', (code, signal) => {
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
    pending.delete(msg.id);
    clearTimeout(entry.timer);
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
    if (closed || child.exitCode !== null) {
      return Promise.reject(unavailableError(backendId, `后端子进程 ${backendId} 已关闭`));
    }
    const id = nextId++;
    const limit = Number.isFinite(reqOpts.timeoutMs) ? reqOpts.timeoutMs : timeoutMs;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        const err = new CoreError({
          code: 'TIMEOUT_RENDER',
          path: `/ipc/${op}`,
          received: limit,
          expected: `子进程 ${backendId} 在 ${limit}ms 内响应 ${op}`,
        });
        reject(err);
        void terminateChild();
      }, limit);
      timer.unref?.();
      pending.set(id, { op, resolve, reject, timer });
      try {
        child.stdin.write(`${JSON.stringify({ id, op, params })}\n`);
      } catch (writeErr) {
        clearTimeout(timer);
        pending.delete(id);
        reject(unavailableError(backendId, `写入子进程 ${backendId} 失败：${writeErr.message}`));
      }
    });
  }

  async function handshake() {
    if (cachedCaps) return cachedCaps;
    const rawCaps = await request('caps', { expectedFormat: 'caps/1.0' });
    cachedCaps = validateCapsDescriptor(rawCaps);
    return cachedCaps;
  }

  async function close() {
    if (!closed && child.exitCode === null) {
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
    async open(shot) {
      let resolvedCommand = command;
      if (typeof preflightCheck === 'function') {
        const pre = await preflightCheck({ id, shot, command, env });
        if (typeof pre?.binaryPath === 'string' && pre.binaryPath.trim()) resolvedCommand = pre.binaryPath.trim();
      }
      if (!resolvedCommand || !commandExistsOnDisk(resolvedCommand)) {
        throw unavailableError(id, `后端 ${id} 缺少可执行文件：${String(resolvedCommand ?? '<unset>')}`, resolvedCommand);
      }
      const client = createIpcJsonlClient({ backendId: id, command: resolvedCommand, args, cwd, env, timeoutMs, spawnFn });
      try {
        const caps = await client.handshake();
        await client.request('open', { shot });
        return Object.freeze({
          caps,
          executorDigest: caps.executorDigest ?? executorDigest ?? null,
          async renderFrame(frame, opts = {}) {
            const wire = await client.request('render', { frame, opts });
            return decodeIpcFramePacket(wire);
          },
          async query(q = {}) {
            return client.request('query', q);
          },
          async probe(overlay = {}) {
            return client.request('probe', overlay);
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
