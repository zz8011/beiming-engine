// 北冥引擎 · 一键复现包（仅 Node 标准库）。
// P0 异常（未捕获异常、渲染崩溃、校验失败）时调用 `writeReproBundle(runDir, payload)`，在 `<runDir>/repro/` 下写：
//   ir.json        当次的 FilmIR（完整输入）
//   lock.json      内容哈希锁与依赖版本
//   env.json       环境变量快照（凭据键的值替换成 [已脱敏]）
//   trace.ndjson   出事前的日志轨迹，一行一个 JSON
//   stderr.tail    子进程 stderr 的末 4KB
//   repro.sh       可执行（0755）的复现脚本：回到仓库根下记录的工作目录，原样重跑记录的 argv
// 首次发布整个暂存目录；更新时保留 repro/，逐文件原子替换，同进程写者按目录排队。
// 复现包里不写宿主机绝对路径：工作目录按相对仓库根记录，argv 由调用方保证不含凭据（凭据请放进 env.json，会被脱敏）。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import fs from 'node:fs/promises';
import path from 'node:path';
import { AtomicWriteError, atomicTempPath, renameWithRetry } from './atomic-fs.mjs';
import { redactSecrets, redactedStderrTail } from './logger.mjs';

export const REPRO_DIR_NAME = 'repro';
export const REPRO_FILES = Object.freeze(['ir.json', 'lock.json', 'env.json', 'trace.ndjson', 'stderr.tail', 'repro.sh']);
const writes = new Map();
const pendingParents = new Map();

/** 复现包的输入不合法。`problems` 列出每一条（字段名、收到的值、应当是什么）。 */
export class ReproPayloadError extends Error {
  constructor(problems) {
    super(`复现包输入不合法（${problems.length} 项）：${problems.map((p) => `${p.path}：${p.message}`).join('；')}`);
    this.name = 'ReproPayloadError';
    this.code = 'REPRO_PAYLOAD_INVALID';
    this.problems = problems;
  }
}

/** 单引号 shell 字面量：单引号外面没有任何字符会被 shell 解释。 */
export function shellQuote(value) {
  const text = String(value);
  if (text.includes('\0')) throw new TypeError('shellQuote: 参数里不能有 NUL 字符');
  return `'${text.replace(/'/g, `'\\''`)}'`;
}

function validRelative(value, rootUp = false) {
  if (typeof value !== 'string' || value.includes('\\') || /^[A-Za-z]:/.test(value) || path.posix.isAbsolute(value)) return false;
  if (Array.from(value).some((char) => char < ' ' || char === '\x7f')) return false;
  if (value === '') return !rootUp;
  const segments = value.split('/');
  if (rootUp) return segments.every((part) => part === '' || part === '.' || part === '..');
  const normalized = path.posix.normalize(value);
  return normalized !== '..' && !normalized.startsWith('../');
}

function checkPayload(payload) {
  const problems = [];
  const need = (name, ok, message) => { if (!ok) problems.push({ path: `/${name}`, message }); };
  need('argv', Array.isArray(payload.argv) && payload.argv[0]?.length > 0 && Array.from(payload.argv).every((arg) => typeof arg === 'string' && !arg.includes('\0')), '必填：字符串数组，第一项是非空可执行文件');
  need('cwd', payload.cwd === undefined || payload.cwd === null || validRelative(payload.cwd), '可选：相对仓库根的目录；禁止绝对路径、盘符、反斜杠、控制字符与 .. 逃逸');
  need('rootUp', payload.rootUp === undefined || payload.rootUp === null || validRelative(payload.rootUp, true), '可选：从 runDir 到仓库根的纯 ../ 相对路径；禁止绝对路径、盘符、反斜杠与控制字符');
  for (const name of ['ir', 'lock', 'env']) need(name, payload[name] !== undefined && payload[name] !== null, `必填：${name} 不能缺`);
  need('trace', payload.trace === undefined || Array.isArray(payload.trace) || typeof payload.trace === 'string', '可选：日志记录数组或 NDJSON 文本');
  return problems;
}

function redactJsonValue(name, value) {
  let json;
  try {
    json = JSON.stringify(value, (_, entry) => {
      if (['undefined', 'function', 'symbol'].includes(typeof entry) || (typeof entry === 'number' && !Number.isFinite(entry))) throw new TypeError('非 JSON 值');
      return entry;
    });
  } catch {
    throw new ReproPayloadError([{ path: `/${name}`, message: '必须能序列化成 JSON 值' }]);
  }
  return redactSecrets(JSON.parse(json));
}

function toNdjson(trace) {
  if (trace === undefined) return '';
  if (typeof trace === 'string') {
    const lines = trace.split('\n');
    if (lines.at(-1) === '') lines.pop();
    return lines.map((line) => `${JSON.stringify(redactSecrets(JSON.parse(line)))}\n`).join('');
  }
  return Array.from(trace, (record, index) => `${JSON.stringify(redactJsonValue(`trace/${index}`, record))}\n`).join('');
}

/** repro.sh 正文：`set -eu`，进入记录的工作目录，原样重跑 argv；路径计算只用 path.posix。 */
export function renderReproScript(payload) {
  const problems = checkPayload(payload);
  if (problems.length) throw new ReproPayloadError(problems);
  // repro.sh 保留调用方 argv（含空参数）与 cwd 的语义；rootUp 相对 runDir，脚本从 repro/ 出发。
  const root = path.posix.normalize(path.posix.join('..', payload.rootUp ?? '../..'));
  const relToCwd = payload.cwd ? path.posix.join(root, payload.cwd) : root;
  return ['#!/bin/sh', '# 北冥引擎 · 一键复现包（P0 异常时自动生成）。在仓库任意位置直接运行本文件即可原样重跑当次命令。', 'set -eu',
    `cd -- "$(dirname -- "$0")/"${shellQuote(relToCwd)}`, `exec ${payload.argv.map(shellQuote).join(' ')}`, ''].join('\n');
}

function jsonFile(name, value) {
  const json = JSON.stringify(value, null, 2);
  if (json === undefined) throw new ReproPayloadError([{ path: `/${name}`, message: '必须能序列化成 JSON 值' }]);
  return `${json}\n`;
}

async function updateExisting(dir, stage, declaredModes, signal) {
  signal?.throwIfAborted();
  const backup = atomicTempPath(dir);
  await fs.mkdir(backup, { mode: 0o700 });
  const undo = [];
  try {
    const existing = new Set(await fs.readdir(dir));
    for (const name of REPRO_FILES) {
      const target = path.join(dir, name);
      const saved = path.join(backup, name);
      const hadFile = existing.delete(name);
      const staged = path.join(stage, name);
      if (hadFile) {
        await fs.cp(target, saved, { verbatimSymlinks: true });
        // 只在调用方没显式声明权限时继承旧文件权限；显式声明的（如 repro.sh 的 0o755）按声明保持。
        if (process.platform !== 'win32' && declaredModes[name] === undefined) {
          const stat = await fs.lstat(saved);
          if (stat.isFile()) await fs.chmod(staged, stat.mode & 0o777);
        }
      }
      await renameWithRetry(staged, target, signal);
      undo.push(hadFile ? () => renameWithRetry(saved, target) : () => fs.unlink(target));
    }
    for (const name of existing) {
      const target = path.join(dir, name);
      const saved = path.join(backup, name);
      await renameWithRetry(target, saved, signal);
      undo.push(() => renameWithRetry(saved, target));
    }
  } catch (err) {
    const failures = [];
    for (const restore of undo.reverse()) {
      try { await restore(); } catch (cause) { failures.push(cause); }
    }
    if (failures.length) throw new AggregateError([err, ...failures], `恢复失败，备份保留在 ${backup}`, { cause: err });
    await fs.rm(backup, { recursive: true });
    throw err;
  }
  await fs.rm(backup, { recursive: true });
}

async function stageFile(target, data, mode, signal) {
  let handle = null;
  let step = 'open';
  try {
    signal?.throwIfAborted();
    handle = await fs.open(target, 'wx', mode ?? 0o666);
    step = 'write';
    await handle.writeFile(data);
    signal?.throwIfAborted();
    step = 'fsync';
    await handle.sync();
    const closing = handle;
    handle = null;
    await closing.close();
  } catch (err) {
    const cleanupErrors = [];
    if (handle) {
      try { await handle.close(); } catch (cause) { cleanupErrors.push(cause); }
    }
    throw new AtomicWriteError(step, { target, temp: target, cause: err, cleanupErrors });
  }
}

async function publish(dir, files, signal) {
  signal?.throwIfAborted();
  const existing = await fs.lstat(dir).catch((err) => { if (err.code !== 'ENOENT') throw err; });
  // 目标存在却不是目录：先失败，不建暂存目录也不写暂存文件。
  if (existing && !existing.isDirectory()) throw new TypeError(`复现包目标必须是目录：${dir}`);
  const stage = atomicTempPath(dir);
  await fs.mkdir(stage, existing ? { mode: 0o700 } : undefined);
  let published = false;
  try {
    // 私有暂存目录内直接并发写并 fsync 六个文件，避免 6 次冗余 .tmp+rename 与 6 轮串行 FlushFileBuffers 阻塞 HTTP 500 兜底路径。
    // 用 allSettled 等所有在途句柄关闭后再抛首错，避免 Windows 上 finally 清理 stage 时遇未关闭句柄 EBUSY。
    const results = await Promise.allSettled(files.map(([name, data, mode]) => stageFile(path.join(stage, name), data, mode, signal)));
    const failed = results.find((entry) => entry.status === 'rejected');
    if (failed) throw failed.reason;
    if (process.platform !== 'win32') {
      const dirHandle = await fs.open(stage, 'r');
      try { await dirHandle.sync(); } finally { await dirHandle.close(); }
    }
    if (!existing) {
      await renameWithRetry(stage, dir, signal);
      published = true;
    } else {
      await updateExisting(dir, stage, Object.fromEntries(files.map(([name, , mode]) => [name, mode])), signal);
    }
  } finally {
    if (!published) await fs.rm(stage, { recursive: true, force: true });
  }
}

function resolveParent(parent) {
  if (!pendingParents.has(parent)) {
    const pending = fs.mkdir(parent, { recursive: true }).then(() => fs.realpath(parent));
    pendingParents.set(parent, pending.finally(() => pendingParents.delete(parent)));
  }
  return pendingParents.get(parent);
}

/**
 * 写出一套复现包。
 * @param {string} runDir 运行目录（如 runs/<runId>），复现包写在它的 repro/ 子目录
 * @param {object} payload { ir, lock, env, argv: string[], cwd?: string, rootUp?: string, trace?: Array|string, stderr?: string, runId?: string }
 * @returns {Promise<{ dir: string, files: string[] }>} 复现包目录与文件名列表
 */
export async function writeReproBundle(runDir, payload, opts = {}) {
  const { signal } = opts;
  signal?.throwIfAborted();
  const script = renderReproScript(payload); // 先把输入与序列化全部验完，再碰磁盘
  const trace = toNdjson(payload.trace);
  const dir = path.join(path.resolve(String(runDir)), REPRO_DIR_NAME);
  const stamp = { runId: payload.runId ?? null, createdAt: new Date().toISOString() };
  const files = [
    ['ir.json', jsonFile('ir', payload.ir)],
    ['lock.json', jsonFile('lock', payload.lock)],
    // env.json 记录调用方传入的环境快照，保留其键和值类型并脱敏。
    ['env.json', jsonFile('env', { ...stamp, env: redactJsonValue('env', payload.env) })],
    ['trace.ndjson', trace],
    ['stderr.tail', redactedStderrTail(payload.stderr)],
    ['repro.sh', script, 0o755],
  ];
  const canonical = path.join(await resolveParent(path.dirname(dir)), path.basename(dir));
  const key = process.platform === 'win32' ? canonical.toLowerCase() : canonical;
  const previous = writes.get(key) ?? Promise.resolve();
  const run = previous.then(() => publish(canonical, files, signal));
  const settled = run.then(() => undefined, () => undefined);
  writes.set(key, settled);
  try {
    await run;
  } finally {
    if (writes.get(key) === settled) writes.delete(key);
  }
  return { dir, files: REPRO_FILES };
}
