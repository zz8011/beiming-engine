#!/usr/bin/env node
// 北冥引擎 · 离线文档命令行（beiming content docs / beiming content spec）：随包索引检索与单符号 spec，不依赖常驻进程与内容包。
// 分派统一走 core/api/mcp-offline/hub.mjs 的 callOfflineTool；stdout 只承载结果或 JSON 错误信封。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { formatErrorEnvelope } from '../kernel/errors.mjs';
import { exitCodeFor, invalid, newRunId, wrapCoreError } from './errors-helper.mjs';
import { wireValue } from './transport.mjs';
import { callOfflineTool } from './mcp-offline/hub.mjs';

const HELP = `用法：node core/api/offline-cli.mjs docs [find [关键词…] | cat <文档ID>] [--json]
      node core/api/offline-cli.mjs spec <符号名> [--json]

docs 不带参数列出随包文档索引（id 与标题）；find 按关键词检索；cat 按 ID 取单条正文。
spec 按符号名取单条精准说明，契约动词给与 MCP tools/list 同源的入参 schema。
--json 只输出一个 JSON 对象。`;

function real(file) {
  let resolved;
  try { resolved = fs.realpathSync(file); } catch { resolved = path.resolve(file); }
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function isMain(entry = process.argv[1]) {
  return Boolean(entry) && real(entry) === real(fileURLToPath(import.meta.url));
}

// 只认 --json 与 --help；其余以 - 开头的令牌原样留给动作解析（spec 的符号名可以以 - 开头，如 --python-exit-code）。
function splitFlags(argv) {
  const tokens = [];
  let json = false;
  let help = false;
  for (const arg of argv) {
    if (arg === '--json') json = true;
    else if (arg === '--help' || arg === '-h') help = true;
    else tokens.push(arg);
  }
  return { tokens, json, help };
}

async function dispatch(tokens) {
  const [action, ...tail] = tokens;
  if (action === 'docs') {
    if (!tail.length) return callOfflineTool('docs', {});
    if (tail[0] === 'find') return callOfflineTool('docs', { op: 'find', q: tail.slice(1).join(' ') });
    if (tail[0] === 'cat') {
      if (tail.length !== 2) throw invalid('一个文档 ID：docs cat <id>', '/arguments/id', tail.slice(1));
      return callOfflineTool('docs', { op: 'cat', id: tail[1] });
    }
    throw invalid('find 或 cat（docs 不带参数列出索引）', '/arguments/op', tail[0]);
  }
  if (action === 'spec') {
    if (tail.length !== 1) throw invalid('一个符号名：spec <symbol>', '/arguments/symbol', tail);
    return callOfflineTool('spec', { symbol: tail[0] });
  }
  throw invalid('子命令（docs / spec）', '/action', action ?? null);
}

function formatText(result) {
  if (result.doc) return `${result.doc.id} · ${result.doc.title}\n\n${result.doc.body}`;
  if (result.spec) return JSON.stringify(result.spec, null, 2);
  const meta = result.meta ?? {};
  const lines = [`共 ${result.total} 条（版本 ${meta.version ?? '未知'}，契约 ${meta.contract ?? '未知'}）`];
  for (const item of result.items ?? []) lines.push(item.summary ? `${item.id}\t${item.title}\t${item.summary}` : `${item.id}\t${item.title}`);
  return lines.join('\n');
}

export async function runOfflineCli(argv, io = {}) {
  const output = io.output ?? process.stdout;
  const errorOutput = io.error ?? process.stderr;
  const { tokens, json, help } = splitFlags(argv);
  if (help) {
    output.write(json ? `${JSON.stringify({ ok: true, help: HELP })}\n` : `${HELP}\n`);
    return 0;
  }
  try {
    const result = await dispatch(tokens);
    output.write(`${json ? JSON.stringify(wireValue(result)) : formatText(result)}\n`);
    return 0;
  } catch (error) {
    const core = wrapCoreError(error, '/content', '命令成功执行');
    const envelope = formatErrorEnvelope(newRunId(), [core]);
    (json ? output : errorOutput).write(`${JSON.stringify(envelope)}\n`);
    return exitCodeFor(core);
  }
}

if (isMain()) process.exitCode = await runOfflineCli(process.argv.slice(2));
