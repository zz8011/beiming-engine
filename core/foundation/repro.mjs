// 北冥引擎 · 一键复现包（仅 Node 标准库）。
// P0 异常（未捕获异常、渲染崩溃、校验失败）时调用 `writeReproBundle(runDir, payload)`，在 `<runDir>/repro/` 下写：
//   ir.json        当次的 FilmIR（完整输入）
//   lock.json      内容哈希锁与依赖版本
//   env.json       环境变量快照（凭据键的值替换成 [已脱敏]）
//   trace.ndjson   出事前的日志轨迹，一行一个 JSON
//   stderr.tail    子进程 stderr 的末 4KB
//   repro.sh       可执行（0755）的复现脚本：回到仓库根下记录的工作目录，原样重跑记录的 argv
// 先写同文件系统的暂存目录，完整后再替换 repro/；失败会清掉暂存目录，旧复现包保持完整。
// 复现包里不写宿主机绝对路径：工作目录按相对仓库根记录，argv 由调用方保证不含凭据（凭据请放进 env.json，会被脱敏）。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import fs from 'node:fs/promises';
import path from 'node:path';
import { atomicTempPath, atomicWriteFile } from './atomic-fs.mjs';
import { redactSecrets, tailBytes } from './logger.mjs';

export const REPRO_DIR_NAME = 'repro';
export const REPRO_FILES = Object.freeze(['ir.json', 'lock.json', 'env.json', 'trace.ndjson', 'stderr.tail', 'repro.sh']);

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
  if (typeof value !== 'string' || /[\0\r\n\\]/.test(value) || /^[A-Za-z]:/.test(value) || path.posix.isAbsolute(value)) return false;
  if (value === '') return !rootUp;
  const segments = value.split('/');
  if (rootUp) return segments.every((part) => part === '' || part === '.' || part === '..');
  const normalized = path.posix.normalize(value);
  return normalized !== '..' && !normalized.startsWith('../');
}

function checkPayload(payload) {
  const problems = [];
  const need = (name, ok, message) => { if (!ok) problems.push({ path: `/${name}`, message }); };
  need('argv', Array.isArray(payload.argv) && payload.argv.length > 0 && payload.argv.every((a) => typeof a === 'string' && a.length > 0 && !a.includes('\0')), '必填：非空字符串数组，第一项是可执行文件');
  need('cwd', payload.cwd === undefined || payload.cwd === null || validRelative(payload.cwd), '可选：相对仓库根的目录；禁止绝对路径、盘符、反斜杠、控制字符与 .. 逃逸');
  need('rootUp', payload.rootUp === undefined || payload.rootUp === null || validRelative(payload.rootUp, true), '可选：从 runDir 到仓库根的纯 ../ 相对路径；禁止绝对路径、盘符、反斜杠与控制字符');
  for (const name of ['ir', 'lock', 'env']) need(name, payload[name] !== undefined && payload[name] !== null, `必填：${name} 不能缺`);
  need('trace', payload.trace === undefined || Array.isArray(payload.trace) || typeof payload.trace === 'string', '可选：日志记录数组或 NDJSON 文本');
  return problems;
}

function toNdjson(trace) {
  if (trace === undefined) return '';
  if (typeof trace === 'string') {
    const lines = trace.split('\n');
    if (lines.at(-1) === '') lines.pop();
    return lines.map((line) => `${JSON.stringify(redactSecrets(JSON.parse(line)))}\n`).join('');
  }
  return trace.map((record) => `${JSON.stringify(redactSecrets(record))}\n`).join('');
}

/** repro.sh 正文：`set -eu`，进入记录的工作目录，原样重跑 argv；路径计算只用 path.posix。 */
export function renderReproScript(payload) {
  const problems = checkPayload(payload);
  if (problems.length) throw new ReproPayloadError(problems);
  // rootUp 相对 runDir（默认 runs/<runId>/ 上两层到仓库根）；脚本从 repro/ 出发，所以先加一层 ..。
  const root = path.posix.normalize(path.posix.join('..', payload.rootUp ?? '../..'));
  const relToCwd = payload.cwd ? path.posix.join(root, payload.cwd) : root;
  return ['#!/bin/sh', '# 北冥引擎 · 一键复现包（P0 异常时自动生成）。在仓库任意位置直接运行本文件即可原样重跑当次命令。', 'set -eu',
    `cd -- "$(dirname -- "$0")/"${shellQuote(relToCwd)}`, `exec ${payload.argv.map(shellQuote).join(' ')}`, ''].join('\n');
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
    ['ir.json', `${JSON.stringify(payload.ir, null, 2)}\n`],
    ['lock.json', `${JSON.stringify(payload.lock, null, 2)}\n`],
    ['env.json', `${JSON.stringify({ ...stamp, env: redactSecrets(payload.env ?? {}) }, null, 2)}\n`],
    ['trace.ndjson', trace],
    ['stderr.tail', redactSecrets(tailBytes(payload.stderr ?? ''))],
    ['repro.sh', script, 0o755],
  ];
  await fs.mkdir(path.dirname(dir), { recursive: true });
  const stage = atomicTempPath(dir);
  const backup = atomicTempPath(dir);
  await fs.mkdir(stage);
  let oldMoved = false;
  let installed = false;
  try {
    for (const [name, data, mode] of files) await atomicWriteFile(path.join(stage, name), data, { mode, signal });
    try { await fs.rename(dir, backup); oldMoved = true; } catch (err) { if (err.code !== 'ENOENT') throw err; }
    await fs.rename(stage, dir);
    installed = true;
    if (oldMoved) await fs.rm(backup, { recursive: true, force: true });
  } catch (err) {
    const cleanupErrors = [];
    if (!installed) {
      try { await fs.rm(stage, { recursive: true, force: true }); } catch (cleanupErr) { cleanupErrors.push(cleanupErr); }
      if (oldMoved) {
        try { await fs.rename(backup, dir); } catch (restoreErr) { cleanupErrors.push(restoreErr); }
      }
    }
    throw cleanupErrors.length ? new AggregateError([err, ...cleanupErrors], '复现包写入失败，且暂存清理或旧包恢复也失败') : err;
  }
  return { dir, files: REPRO_FILES };
}
