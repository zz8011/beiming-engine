// SPDX-License-Identifier: MIT
// 北冥 · B 路线原生运行时的进程适配层（P4-S1）
// 把原生 GPU 运行时（RAEA_BIN 指向的仓外构建产物，见 D21）以子进程方式适配为 RenderBackend，目前只被测试使用；外形与 core/kernel/spi.mjs 的 validateRenderBackend、
// core/jobs/local-executor.mjs 的调用方式（open(shotPlan, signal) → session.renderFrame(frame, { aov }) → session.close()）一致。
// 零 beiming/* 与 core/* 静态依赖、零 process.env 直读；参数、二进制路径、环境变量、spawn 实现全部由调用方注入。
//
// 插件进程协议 beiming.native-plugin/1：
//   <binaryPath> [...args] --render-frame -
//   stdin  ：一行 JSON { protocol, shot, frame, aov }（大 frameDesc 走 stdin，避开 Windows 32KB 命令行上限）
//   stdout ：一份 JSON 帧包 { frame, width, height, colorSpace, format, pixels: <base64>, aux?: { <名>: <base64> }, telemetry? }
//   pixels 为小端字节：rgba8 每像素 4B（Uint8Array）、rgba16f 8B（Uint16Array）、gbrpf32le 12B（Float32Array）。
//   退出码 0 且 stdout、stderr 排干（'close'）后才解析；取消、超时、会话关闭与输出超限一律 SIGTERM → 宽限 → SIGKILL 回收整棵进程树。
import { Buffer } from 'node:buffer';
import { spawn as nodeSpawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import process from 'node:process';
import { setTimeout, clearTimeout } from 'node:timers';

const DEFAULT_TIMEOUT_MS = 120000;
const MAX_TIMER_MS = 2147483647;
const DEFAULT_KILL_GRACE_MS = 2000;
const DEFAULT_MAX_STDOUT_BYTES = 512 * 1024 * 1024;
const DEFAULT_MAX_STDERR_BYTES = 1024 * 1024;
export const PLUGIN_PROTOCOL = 'beiming.native-plugin/1';
const DEFAULT_TAGS = Object.freeze(['native-raea', 'external-plugin']);
const FORMATS = Object.freeze({ rgba8: [Uint8Array, 4], rgba16f: [Uint16Array, 4], gbrpf32le: [Float32Array, 3] });
const AUX_COMPONENTS = Object.freeze({ depth: 1, normal: 3, motion: 2, objectId: 1 });
const LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;
const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;

const unsafeKey = (key) => key === '__proto__' || key === 'constructor' || key === 'prototype';
const safeId = (v) => typeof v === 'string' && v.trim().length > 0 && !unsafeKey(v) && !v.includes('\0');
const plainRecord = (v) => v !== null && typeof v === 'object' && [null, Object.prototype].includes(Object.getPrototypeOf(v));
const nonnegative = (v) => Number.isSafeInteger(v) && v >= 0;
const positive = (v) => Number.isSafeInteger(v) && v > 0;
const eventTarget = (v) => v !== null && typeof v === 'object' && typeof v.addEventListener === 'function' && typeof v.removeEventListener === 'function';
const abortSignal = (v) => eventTarget(v) && typeof v.aborted === 'boolean';

// ───────────────────────── 错误：字段与 core/kernel/errors.mjs 的规范错误表一致 ─────────────────────────

export function createEnvMissingToolError(expected, cause) {
  const err = new Error(`缺少外部原生运行时：${expected}`, cause ? { cause } : undefined);
  Object.assign(err, {
    name: 'CoreError', code: 'ENV_MISSING_TOOL', httpStatus: 503, exitCode: 3, legacyCode: 'env.missing-tool',
    hint: '传入 binaryPath（外部原生运行时可执行文件的路径）；本机还没有 RAEA 时先运行 node engine/native/runtime.mjs fetch --accept-license',
  });
  return err;
}

export function createInvalidArgumentError(at, expected, received) {
  const err = new TypeError(`插件壳参数 ${at || '/'} 须为${expected}`);
  Object.assign(err, { code: 'INVALID_ARGUMENT', httpStatus: 400, exitCode: 2, legacyCode: 'contract.bad-value', path: at, expected, received: typeof received });
  return err;
}

export function createAbortError(reason) {
  const detail = reason instanceof Error ? reason.message : (reason === undefined ? '' : String(reason));
  const err = new Error(detail ? `渲染已取消：${detail}` : '渲染已取消', reason === undefined ? undefined : { cause: reason });
  Object.assign(err, { name: 'AbortError', code: 'ABORT_ERR' });
  return err;
}

export function createTimeoutError(ms) {
  const err = new Error(`插件壳渲染超时（${ms}ms）`);
  Object.assign(err, { name: 'TimeoutError', code: 'TIMEOUT_RENDER', httpStatus: 504, exitCode: 124, legacyCode: 'busy.lease-expired', timeoutMs: ms });
  return err;
}

function createPacketError(message) {
  const err = new Error(`外部渲染器帧包无效：${message}`);
  Object.assign(err, { name: 'CoreError', code: 'VERIFY_FRAME_PACKET', httpStatus: 422, exitCode: 4, legacyCode: 'verify.frame-packet' });
  return err;
}

function createCrashError(message, extra = {}) {
  const err = new Error(message);
  Object.assign(err, { name: 'CoreError', code: 'RENDER_BACKEND_CRASH', httpStatus: 500, exitCode: 1, legacyCode: 'internal.bug', ...extra });
  return err;
}

// ───────────────────────── 构造参数校验（与 validateRenderBackend 同口径，构造期 Fail-Closed） ─────────────────────────

function checkDataKeys(value, at, seen = new Set()) {
  if (value === null || typeof value !== 'object' || seen.has(value)) return;
  seen.add(value);
  if (!Array.isArray(value) && !plainRecord(value)) throw createInvalidArgumentError(at, '普通对象或数组', value);
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string' || unsafeKey(key)) throw createInvalidArgumentError(`${at}/${String(key)}`, '安全键名', key);
    const field = Object.getOwnPropertyDescriptor(value, key);
    if (!('value' in field)) throw createInvalidArgumentError(`${at}/${key}`, '数据字段', field.get);
    checkDataKeys(field.value, `${at}/${key}`, seen);
  }
}

function idList(value, at) {
  if (!Array.isArray(value) || !value.every(safeId)) throw createInvalidArgumentError(at, '安全字符串数组', value);
  return Object.freeze([...value]);
}

function normalizeCapabilities(capabilities) {
  if (capabilities === undefined) return Object.freeze({ tags: DEFAULT_TAGS });
  if (!plainRecord(capabilities)) throw createInvalidArgumentError('/capabilities', '后端能力对象（不接受数组或自定义原型）', capabilities);
  checkDataKeys(capabilities, '/capabilities');
  const out = { ...capabilities };
  for (const key of ['aov', 'sceneQuery']) if (out[key] !== undefined) out[key] = idList(out[key], `/capabilities/${key}`);
  out.tags = Object.freeze([...new Set([...DEFAULT_TAGS, ...(out.tags === undefined ? [] : idList(out.tags, '/capabilities/tags'))])]);
  return Object.freeze(out);
}

function clampMs(value, fallback, at) {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || Number.isNaN(value) || value <= 0) throw createInvalidArgumentError(at, '正毫秒数', value);
  return Math.min(Math.ceil(value), MAX_TIMER_MS);
}

function byteLimit(value, fallback, at) {
  if (value === undefined) return fallback;
  if (!positive(value)) throw createInvalidArgumentError(at, '正整数字节数', value);
  return value;
}

function normalizeEnv(env) {
  if (env === undefined) return Object.freeze({});
  if (!plainRecord(env)) throw createInvalidArgumentError('/env', '环境变量对象', env);
  const out = {};
  for (const key of Reflect.ownKeys(env)) {
    const value = env[key];
    if (typeof key !== 'string' || !key || key.includes('=') || key.includes('\0') || unsafeKey(key)) throw createInvalidArgumentError(`/env/${String(key)}`, '合法环境变量名', key);
    if (typeof value !== 'string' || value.includes('\0')) throw createInvalidArgumentError(`/env/${key}`, '不含空字节的字符串', value);
    out[key] = value;
  }
  return Object.freeze(out);
}

function toJsonData(value, at) {
  try {
    const text = JSON.stringify(value, (_key, v) => {
      if (typeof v === 'bigint') return String(v);
      if (typeof v === 'function' || typeof v === 'symbol' || eventTarget(v)) return undefined;
      return v;
    });
    return text === undefined ? null : JSON.parse(text);
  } catch (e) {
    throw Object.assign(createInvalidArgumentError(at, '可序列化为 JSON 的数据', value), { cause: e });
  }
}

// ───────────────────────── 帧包：字节长度精确校验 + 对齐后再建 TypedArray 视图 ─────────────────────────

function toTypedArray(Type, bytes) {
  const size = Type.BYTES_PER_ELEMENT;
  if (bytes.byteLength % size !== 0) throw createPacketError(`字节长度 ${bytes.byteLength} 不是 ${Type.name} 元素宽度 ${size} 的整数倍`);
  if (size === 1) return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let src = bytes;
  if (bytes.byteOffset % size !== 0 || !LITTLE_ENDIAN) {
    src = new Uint8Array(bytes.byteLength); // 起点不满足 2B / 4B 对齐（或大端宿主）时先复制成独立对齐缓冲
    src.set(bytes);
    if (!LITTLE_ENDIAN) for (let k = 0; k < src.length; k += size) src.subarray(k, k + size).reverse();
  }
  return new Type(src.buffer, src.byteOffset, src.byteLength / size);
}

/** 按 format 把小端字节转为 validateFramePacket 认的像素视图：rgba8 → Uint8Array（n×4B）、rgba16f → Uint16Array（n×8B）、gbrpf32le → Float32Array（n×12B）。 */
export function framePixelsFromBytes(format, width, height, bytes) {
  if (typeof format !== 'string' || !Object.hasOwn(FORMATS, format)) throw createPacketError(`format 须为 rgba8 / rgba16f / gbrpf32le，实际 ${String(format)}`);
  if (!positive(width) || !positive(height)) throw createPacketError('width / height 须为正整数');
  if (!(bytes instanceof Uint8Array)) throw createPacketError('像素字节须为 Uint8Array');
  const [Type, channels] = FORMATS[format];
  const expected = width * height * channels * Type.BYTES_PER_ELEMENT;
  if (!Number.isSafeInteger(expected)) throw createPacketError('帧尺寸溢出');
  if (bytes.byteLength !== expected) throw createPacketError(`pixels 字节长度 ${bytes.byteLength} 与 ${format} ${width}×${height} 应有的 ${expected} 不符`);
  return toTypedArray(Type, bytes);
}

function base64Bytes(text, at) {
  if (typeof text !== 'string' || text.length % 4 !== 0 || !BASE64_RE.test(text)) throw createPacketError(`${at} 须为完整的 base64 字符串（疑似截断）`);
  return Buffer.from(text, 'base64');
}

/** 把插件 stdout 的 JSON 帧包解码为 FramePacket；与 core/kernel/spi.mjs 的 validateFramePacket 同口径，不合规抛 VERIFY_FRAME_PACKET。 */
export function decodeFramePacket(raw, { expectedFrame } = {}) {
  if (!plainRecord(raw)) throw createPacketError('须为 JSON 对象');
  for (const key of Object.keys(raw)) if (unsafeKey(key)) throw createPacketError(`含不安全键 ${key}`);
  for (const key of ['frame', 'width', 'height', 'colorSpace', 'format', 'pixels']) if (!Object.hasOwn(raw, key)) throw createPacketError(`缺少 ${key}`);
  const { frame, width, height, colorSpace, format } = raw;
  if (!nonnegative(frame)) throw createPacketError('frame 须为非负整数');
  if (expectedFrame !== undefined && frame !== expectedFrame) throw createPacketError(`帧号 ${frame} 与请求的 ${expectedFrame} 不符`);
  if (!positive(width) || !positive(height)) throw createPacketError('width / height 须为正整数');
  if (colorSpace !== 'linear-rec709' && colorSpace !== 'srgb') throw createPacketError('colorSpace 须为 linear-rec709 或 srgb');
  const packet = { frame, width, height, colorSpace, format, pixels: framePixelsFromBytes(format, width, height, base64Bytes(raw.pixels, '/pixels')) };
  if (raw.aux !== undefined) {
    if (!plainRecord(raw.aux)) throw createPacketError('aux 须为对象');
    const aux = new Map();
    const count = width * height;
    for (const key of Object.keys(raw.aux)) {
      if (!safeId(key)) throw createPacketError(`aux 含不安全键 ${key}`);
      const plane = toTypedArray(key === 'objectId' ? Uint32Array : Float32Array, base64Bytes(raw.aux[key], `/aux/${key}`));
      const want = Object.hasOwn(AUX_COMPONENTS, key) ? count * AUX_COMPONENTS[key] : null;
      if (want === null ? (plane.length === 0 || plane.length % count !== 0) : plane.length !== want) throw createPacketError(`aux.${key} 长度 ${plane.length} 与帧尺寸不符`);
      aux.set(key, plane);
    }
    packet.aux = aux;
  }
  if (raw.telemetry !== undefined) {
    if (!plainRecord(raw.telemetry)) throw createPacketError('telemetry 须为对象');
    try { checkDataKeys(raw.telemetry, '/telemetry'); } catch (e) { throw createPacketError(e.message); }
    for (const key of ['entities', 'texts']) if (raw.telemetry[key] !== undefined && !Array.isArray(raw.telemetry[key])) throw createPacketError(`telemetry.${key} 须为数组`);
    packet.telemetry = raw.telemetry;
  }
  return packet;
}

// ───────────────────────── 子进程树回收 ─────────────────────────

const GROUP_KILL = process.platform !== 'win32';

/** 读 /proc/<pid>/stat 的状态字段（Z = 僵尸）与进程组号；进程名可含空格与括号，一律按最后一个 ')' 定位字段。读不到返回 null。 */
export function readProcStat(pid, readFile = fs.readFileSync) {
  try {
    const stat = readFile(`/proc/${pid}/stat`, 'utf8');
    if (typeof stat !== 'string') return null;
    const close = stat.lastIndexOf(')');
    if (close < 0) return null;
    const fields = stat.slice(close + 1).trim().split(/\s+/);
    const state = fields[0], pgrp = Number(fields[2]); // 最后一个 ')' 之后依次是 state、ppid、pgrp
    if (!state || !Number.isInteger(pgrp)) return null;
    return { state, pgrp };
  } catch { return null; }
}

/** Linux 上列出某个进程组里的全部成员状态；读不到 /proc 时返回 null（由调用方保守判活）。 */
export function groupMemberStates(groupPid, { readdir = fs.readdirSync, readFile = fs.readFileSync } = {}) {
  let names;
  try { names = readdir('/proc'); } catch { return null; }
  if (!Array.isArray(names)) return null;
  const states = [];
  for (const name of names) {
    if (!/^\d+$/.test(String(name))) continue;
    const stat = readProcStat(Number(name), readFile);
    if (stat && stat.pgrp === groupPid) states.push(stat.state);
  }
  return states;
}

/**
 * POSIX 进程组里是否还有「活着的」成员：直接子进程的 'close' 只说明它自己退了、管道排干了，不证明组里的后代都没了（ESRCH 才算空）。
 * Linux 下 kill(-pgid, 0) 对僵尸也算成功（僵尸仍占进程表项），无 init 的容器里没人收尸就会一直「活着」，
 * 于是整组只剩 Z 态僵尸时必须判为已退出，否则会误报 RENDER_BACKEND_CRASH(unreaped:true)。
 * 非 Linux、或读不到 /proc / 一个成员都列不出时保守判活（Fail-Closed，照旧升级 SIGKILL）。
 */
export function groupAlive(groupPid, { platform = process.platform, probe = (pgid) => process.kill(-pgid, 0), ...scan } = {}) {
  if (!groupPid) return false;
  try { probe(groupPid); } catch (e) { return e?.code !== 'ESRCH'; }
  if (platform !== 'linux') return true;
  const states = groupMemberStates(groupPid, scan);
  if (!states || !states.length) return true;
  return states.some((state) => state !== 'Z');
}

function signalTree(child, signal) {
  if (!child) return;
  const pid = Number.isInteger(child.pid) && child.pid > 0 ? child.pid : null;
  if (process.platform === 'win32' && pid) {
    const res = spawnSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true, timeout: 15000 });
    if (res.error || (res.status !== 0 && child.exitCode == null && child.signalCode == null)) { try { child.kill('SIGKILL'); } catch { /* 已退出 */ } }
    return;
  }
  if (GROUP_KILL && pid) {
    try { process.kill(-pid, signal); return; } catch (e) { if (e?.code === 'ESRCH' && (child.exitCode != null || child.signalCode != null)) return; }
  }
  try { child.kill(signal); } catch { /* 已退出 */ }
}

// ───────────────────────── 工厂 ─────────────────────────

export function createNativePluginShellBackend(options = {}) {
  if (!plainRecord(options)) throw createInvalidArgumentError('', '插件壳选项对象（不接受数组或自定义原型）', options);
  for (const key of Reflect.ownKeys(options)) if (typeof key !== 'string' || unsafeKey(key)) throw createInvalidArgumentError(`/${String(key)}`, '安全键名', key);
  const { binaryPath } = options;
  if (binaryPath === undefined || binaryPath === null || binaryPath === '') throw createEnvMissingToolError('binaryPath 未提供');
  if (typeof binaryPath !== 'string' || !binaryPath.trim() || binaryPath.includes('\0')) throw createInvalidArgumentError('/binaryPath', '不含空字节的非空路径字符串', binaryPath);
  const args = options.args === undefined ? [] : options.args;
  if (!Array.isArray(args) || !args.every((a) => typeof a === 'string' && !a.includes('\0'))) throw createInvalidArgumentError('/args', '不含空字节的字符串数组', args);
  if (options.spawnImpl !== undefined && typeof options.spawnImpl !== 'function') throw createInvalidArgumentError('/spawnImpl', '函数', options.spawnImpl);
  const spawnImpl = options.spawnImpl ?? nodeSpawn;
  const id = options.id ?? 'native-raea';
  if (!safeId(id)) throw createInvalidArgumentError('/id', '非空安全字符串', id);
  const deviceClass = options.deviceClass ?? 'gpu';
  if (deviceClass !== 'cpu' && deviceClass !== 'gpu') throw createInvalidArgumentError('/deviceClass', 'cpu 或 gpu', deviceClass);
  const capabilities = normalizeCapabilities(options.capabilities);
  const limits = Object.freeze({
    timeoutMs: clampMs(options.timeoutMs, DEFAULT_TIMEOUT_MS, '/timeoutMs'),
    killGraceMs: clampMs(options.killGraceMs, DEFAULT_KILL_GRACE_MS, '/killGraceMs'),
    maxStdoutBytes: byteLimit(options.maxStdoutBytes, DEFAULT_MAX_STDOUT_BYTES, '/maxStdoutBytes'),
    maxStderrBytes: byteLimit(options.maxStderrBytes, DEFAULT_MAX_STDERR_BYTES, '/maxStderrBytes'),
  });
  const env = normalizeEnv(options.env); // 默认 {}：不透传宿主 process.env
  const argv = Object.freeze([...args, '--render-frame', '-']);
  const allowedAov = new Set(capabilities.aov ?? []);

  function runChild(payload, { signals, expectedFrame, live }) {
    let resolveReaped;
    const handle = { cancel: null, reaped: new Promise((r) => { resolveReaped = r; }) };
    live.add(handle);
    return new Promise((resolve, reject) => {
      const out = [], err = [];
      let outBytes = 0, errBytes = 0, failure = null, settled = false, exited = false, terminating = false, waitingGroup = false;
      let child, timer = null, groupPid = null;
      const timers = new Set();
      const listeners = [];
      const later = (fn, ms) => { const t = setTimeout(() => { timers.delete(t); fn(); }, ms); timers.add(t); };
      function settle(error, value) {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        for (const t of timers) clearTimeout(t);
        for (const [signal, fn] of listeners) signal.removeEventListener('abort', fn);
        live.delete(handle);
        resolveReaped();
        if (error) reject(error); else resolve(value);
      }
      // 收尾入口：组已空就结算；还有幸存后代就保持（或发起）SIGTERM → 宽限 → SIGKILL 升级，轮询到 ESRCH 再结算。
      function finish(error, value) {
        if (settled) return;
        if (!groupAlive(groupPid)) { settle(error, value); return; }
        if (!terminating) {
          terminating = true; // 正常退出却留下后代：同样回收，不漏进程
          if (timer) { clearTimeout(timer); timer = null; }
          signalTree(child, 'SIGTERM');
          later(() => signalTree(child, 'SIGKILL'), limits.killGraceMs);
        }
        if (waitingGroup) return;
        waitingGroup = true;
        const deadline = Date.now() + 3 * limits.killGraceMs;
        const poll = () => {
          if (!groupAlive(groupPid)) { settle(error, value); return; }
          if (Date.now() >= deadline) {
            signalTree(child, 'SIGKILL');
            settle(Object.assign(error ?? createCrashError('外部渲染器的后代进程未能回收'), { unreaped: true }));
            return;
          }
          later(poll, Math.min(25, limits.killGraceMs));
        };
        poll();
      }
      function terminate(reason) {
        failure ??= reason;
        out.length = 0;
        err.length = 0;
        if (terminating || settled) return;
        terminating = true;
        if (timer) { clearTimeout(timer); timer = null; }
        signalTree(child, 'SIGTERM');
        later(() => {
          signalTree(child, 'SIGKILL'); // 宽限期内没退（或孙进程还在组里）就强杀整棵树
          later(() => {
            // 逃出进程组的孙进程还攥着管道时 'close' 不会来：销毁管道，进程已退出就收尾
            for (const stream of [child.stdout, child.stderr, child.stdin]) stream?.destroy?.();
            if (exited) finish(failure);
            else later(() => settle(Object.assign(failure, { unreaped: true })), limits.killGraceMs);
          }, limits.killGraceMs);
        }, limits.killGraceMs);
      }
      handle.cancel = terminate;
      try {
        child = spawnImpl(binaryPath, [...argv], { env: { ...env }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, shell: false, detached: GROUP_KILL });
      } catch (e) {
        settle(e?.code === 'ENOENT' ? createEnvMissingToolError(binaryPath, e) : e);
        return;
      }
      if (!child || typeof child.on !== 'function') { settle(createInvalidArgumentError('/spawnImpl', '返回 EventEmitter 式子进程的函数', child)); return; }
      if (GROUP_KILL && Number.isInteger(child.pid) && child.pid > 0) groupPid = child.pid;
      child.on('error', (e) => {
        if (!Number.isInteger(child.pid) && !exited) settle(e?.code === 'ENOENT' ? createEnvMissingToolError(binaryPath, e) : e); // 没起来：不会有 'close'
        else terminate(e);
      });
      child.on('exit', () => { exited = true; });
      child.on('close', (code, signal) => {
        exited = true;
        if (failure) { finish(failure); return; }
        if (code !== 0) {
          const stderr = Buffer.concat(err).toString('utf8').trim();
          finish(createCrashError(`外部渲染器退出码 ${code ?? `null（信号 ${signal}）`}${stderr ? `：${stderr}` : ''}`, { exitStatus: code, signal: signal ?? null }));
          return;
        }
        let raw;
        try { raw = JSON.parse(Buffer.concat(out).toString('utf8')); } catch (e) { finish(createPacketError(`无法解析 JSON：${e.message}`)); return; }
        try { finish(null, decodeFramePacket(raw, { expectedFrame })); } catch (e) { finish(e); }
      });
      child.stdout?.on('data', (d) => {
        outBytes += d.length;
        if (outBytes > limits.maxStdoutBytes) terminate(createCrashError(`外部渲染器 stdout 超过上限 ${limits.maxStdoutBytes} 字节`, { code: 'RENDER_OUTPUT_LIMIT' }));
        else if (!failure) out.push(d);
      });
      child.stderr?.on('data', (d) => {
        errBytes += d.length;
        if (errBytes > limits.maxStderrBytes) terminate(createCrashError(`外部渲染器 stderr 超过上限 ${limits.maxStderrBytes} 字节`, { code: 'RENDER_OUTPUT_LIMIT' }));
        else if (!failure) err.push(d);
      });
      if (child.stdin) {
        child.stdin.on?.('error', () => {}); // 插件不读 stdin 就退出时的 EPIPE 不当崩溃；结果以退出码与帧包为准
        child.stdin.end(payload);
      }
      timer = setTimeout(() => terminate(createTimeoutError(limits.timeoutMs)), limits.timeoutMs);
      for (const signal of signals) {
        if (signal?.aborted) { terminate(createAbortError(signal.reason)); break; }
        const onAbort = () => terminate(createAbortError(signal.reason));
        signal.addEventListener('abort', onAbort, { once: true });
        listeners.push([signal, onAbort]);
      }
    });
  }

  function openSession(shot, sessionSignal) {
    const live = new Set();
    let closed = false, closing = null;
    async function renderFrame(frame, opts = {}) {
      if (closed) throw Object.assign(new Error('插件壳会话已关闭'), { code: 'SESSION_CLOSED' });
      const o = abortSignal(opts) ? { signal: opts } : opts; // 兼容旧 render(frameDesc, signal)
      if (!plainRecord(o)) throw createInvalidArgumentError('/opts', '渲染选项对象', o);
      if (o.signal !== undefined && !abortSignal(o.signal)) throw createInvalidArgumentError('/opts/signal', 'AbortSignal', o.signal);
      let desc, expectedFrame;
      if (nonnegative(frame)) { desc = { frame }; expectedFrame = frame; } else if (plainRecord(frame)) {
        desc = toJsonData(frame, '/frame');
        if (desc.frame !== undefined && !nonnegative(desc.frame)) throw createInvalidArgumentError('/frame/frame', '非负整数帧', desc.frame);
        expectedFrame = desc.frame;
      } else throw createInvalidArgumentError('/frame', '非负整数帧或帧描述对象', frame);
      const aov = o.aov ?? [];
      if (!Array.isArray(aov) || aov.some((name) => !allowedAov.has(name))) throw createInvalidArgumentError('/opts/aov', `capabilities.aov（${[...allowedAov].join('、') || '空'}）的子集`, aov);
      const signals = [sessionSignal, o.signal].filter(Boolean);
      for (const signal of signals) if (signal.aborted) throw createAbortError(signal.reason);
      const payload = `${JSON.stringify({ protocol: PLUGIN_PROTOCOL, shot, frame: desc, aov })}\n`;
      return runChild(payload, { signals, expectedFrame, live });
    }
    function close() {
      if (closing) return closing;
      closed = true;
      closing = (async () => {
        const runs = [...live];
        for (const run of runs) run.cancel(createAbortError(new Error('插件壳会话已关闭')));
        await Promise.all(runs.map((run) => run.reaped)); // 在途子进程实际回收后才算关闭
      })();
      return closing;
    }
    return Object.freeze({ renderFrame, render: renderFrame, close });
  }

  return Object.freeze({
    id,
    deviceClass,
    capabilities,
    limits,
    async open(shotPlan, signal = shotPlan?.env?.signal) {
      if (signal !== undefined && signal !== null && !abortSignal(signal)) throw createInvalidArgumentError('/signal', 'AbortSignal', signal);
      if (signal?.aborted) throw createAbortError(signal.reason);
      if (shotPlan !== undefined && shotPlan !== null && (typeof shotPlan !== 'object' || Array.isArray(shotPlan))) throw createInvalidArgumentError('/shotPlan', '镜头计划对象', shotPlan);
      return openSession(shotPlan == null ? null : toJsonData(shotPlan, '/shotPlan'), signal ?? null);
    },
  });
}
