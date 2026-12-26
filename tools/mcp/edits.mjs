// 北冥引擎 · MCP 确定性增量补丁原语：applyAtomicEdits / applyEditsToFile。
// 每条 [old, new] 必须在文本里恰好出现 1 次：命中 0 次给近似行，多于 1 次或任一项非法就整批拒绝，原文件 0 字节改动。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import fs from 'node:fs/promises';
import { atomicWriteFile } from '../../core/foundation/atomic-fs.mjs';
import { invalid, notFound } from '../../core/api/errors-helper.mjs';
import { resolveSandboxPath } from '../../core/api/transport.mjs';

export const MAX_EDITS = 64;
const occurrences = (text, part) => text.split(part).length - 1;

/** old 命中的行（最多 limit 处）：行号加该行开头，帮调用方把 old 补成唯一。 */
function hitLines(text, part, limit) {
  const lines = [];
  for (let from = 0; lines.length < limit;) {
    const at = text.indexOf(part, from);
    if (at < 0) break;
    const start = text.lastIndexOf('\n', at) + 1;
    const end = text.indexOf('\n', at);
    lines.push(`L${text.slice(0, at).split('\n').length}: ${text.slice(start, end < 0 ? undefined : end).trim().slice(0, 80)}`);
    from = at + part.length;
  }
  return lines;
}

/** old 一处都没命中时，找与它共享双字片段最多的两行：near it: 行号 内容。 */
const bigrams = (text) => new Set(text.toLowerCase().match(/[^\s]{2}/g));
function nearIt(text, old) {
  const wanted = bigrams(old);
  return text.split('\n').map((line, i) => ({ line: i + 1, text: line.trim().slice(0, 80), shared: [...bigrams(line)].filter((g) => wanted.has(g)).length }))
    .filter((hit) => hit.shared > 0).sort((a, b) => b.shared - a.shared || a.line - b.line).slice(0, 2)
    .map((hit) => `near it: L${hit.line} ${hit.text}`);
}

function miss(text, old, count, at) {
  if (count === 0) return Object.assign(notFound('在文本里恰好出现 1 次的 old', at, old), { didYouMean: nearIt(text, old) });
  return Object.assign(invalid(`在文本里恰好出现 1 次的 old（命中 ${count} 次，多带一行上下文让它唯一）`, at, old), { didYouMean: hitLines(text, old, 3) });
}

/** 纯函数：全部校验通过才返回新文本，任一条不合规直接抛错，绝不返回改了一半的结果。 */
export function applyAtomicEdits(text, edits) {
  if (typeof text !== 'string') throw invalid('文本字符串', '/text', typeof text);
  if (!Array.isArray(edits) || !edits.length || edits.length > MAX_EDITS) throw invalid(`1 到 ${MAX_EDITS} 条 [old, new]`, '/edits', edits);
  edits.forEach((pair, i) => {
    const at = `/edits/${i}`;
    if (!Array.isArray(pair) || pair.length !== 2 || pair.some((part) => typeof part !== 'string')) throw invalid('[old, new]，两个字符串', at, pair);
    if (!pair[0]) throw invalid('非空的 old', `${at}/0`, pair[0]);
    if (pair[0] === pair[1]) throw invalid('old 与 new 不同的补丁（相同的是空操作）', at, pair);
    const count = occurrences(text, pair[0]);
    if (count !== 1) throw miss(text, pair[0], count, at);
  });
  let out = text;
  for (const [oldText, newText] of edits) {
    // 前一条的 new 可能让这一条的 old 不再唯一：同样整批拒绝，不猜改哪一处。
    if (occurrences(out, oldText) !== 1) throw invalid('应用前序补丁后仍然恰好出现 1 次的 old', '/edits', [oldText, newText]);
    out = out.replace(oldText, () => newText);
  }
  return out;
}

/** 落盘入口：路径先过沙箱（防 ..、绝对路径与符号链接逃逸），补丁在内存里算完才原子写。 */
export async function applyEditsToFile(file, edits, { sandboxRoot, at = '/file' } = {}) {
  const target = await resolveSandboxPath(sandboxRoot, file, { mode: 'write', at });
  const original = await fs.readFile(target, 'utf8').catch((err) => {
    if (err?.code === 'ENOENT') throw notFound('沙箱里已有的文件', at, file);
    throw err;
  });
  const next = applyAtomicEdits(original, edits);
  await atomicWriteFile(target, next);
  return { applied: edits.length, bytes: [Buffer.byteLength(original), Buffer.byteLength(next)] };
}
