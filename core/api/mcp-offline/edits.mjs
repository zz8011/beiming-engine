// 北冥引擎 · MCP 确定性增量补丁原语：applyAtomicEdits / applyEditsToFile。
// 每条 [old, new] 必须在文本里恰好出现 1 次，且多条补丁命中的原文区间互不重叠（重复、包含、交错重叠都整批拒绝）：
// 命中 0 次给近似行；任一项非法或区间冲突就整批拒绝，原文件 0 字节改动。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import fs from 'node:fs/promises';
import { atomicWriteFile } from '../../foundation/index.mjs';
import { invalid, notFound, permissionDenied, wrapCoreError } from '../errors-helper.mjs';
import { resolveSandboxPath } from '../transport.mjs';

export const MAX_EDITS = 64;

/**
 * 逐个访问 part 的全部命中，重叠的也算（'aaa' 里的 'aa' 在第 0、1 位各一处）：每次只前进 1 个字符。
 * visit(行号, 该行文本) 返回 false 即停。行号随扫描位置递增，不逐次从头数换行。
 */
function eachHit(text, part, visit) {
  let line = 1;
  let start = 0;
  let end = text.indexOf('\n');
  let seen = 0;
  let textOfLine = '';
  for (let at = text.indexOf(part); at >= 0; at = text.indexOf(part, at + 1)) {
    while (end >= 0 && end < at) { start = end + 1; line += 1; end = text.indexOf('\n', start); }
    if (seen !== line) { seen = line; textOfLine = text.slice(start, end < 0 ? undefined : end); }
    if (visit(line, textOfLine) === false) return;
  }
}

function occurrences(text, part) {
  let count = 0;
  eachHit(text, part, () => { count += 1; });
  return count;
}

/** old 命中的行（最多 limit 行，重叠命中落在同一行只列一次）：行号加该行开头，帮调用方把 old 补成唯一。 */
function hitLines(text, part, limit) {
  const lines = new Set();
  eachHit(text, part, (line, textOfLine) => { lines.add(`L${line}: ${textOfLine.trim().slice(0, 80)}`); return lines.size < limit; });
  return [...lines];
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

/** 报错文案里引用 old 时压成一行并截短，免得整段补丁正文挤进 message。 */
function brief(value) {
  const oneLine = value.replace(/\s+/g, ' ');
  return oneLine.length > 40 ? `${oneLine.slice(0, 40)}…` : oneLine;
}

/** 纯函数：全部校验通过才返回新文本，任一条不合规直接抛错，绝不返回改了一半的结果。 */
export function applyAtomicEdits(text, edits) {
  if (typeof text !== 'string') throw invalid('文本字符串', '/text', typeof text);
  if (!Array.isArray(edits) || !edits.length || edits.length > MAX_EDITS) throw invalid(`1 到 ${MAX_EDITS} 条 [old, new]`, '/edits', edits);
  const spans = [];
  // 按下标走而不是 forEach：稀疏数组的空洞要在这里当非法项拦下，否则后面解构时会抛出原生 TypeError。
  for (let i = 0; i < edits.length; i += 1) {
    const pair = edits[i];
    const at = `/edits/${i}`;
    if (!Array.isArray(pair) || pair.length !== 2 || pair.some((part) => typeof part !== 'string')) throw invalid('[old, new]，两个字符串', at, pair);
    if (!pair[0]) throw invalid('非空的 old', `${at}/0`, pair[0]);
    if (pair[0] === pair[1]) throw invalid('old 与 new 不同的补丁（相同的是空操作）', at, pair);
    const count = occurrences(text, pair[0]);
    if (count !== 1) throw miss(text, pair[0], count, at);
    const start = text.indexOf(pair[0]);
    spans.push({ start, end: start + pair[0].length, old: pair[0], next: pair[1] });
  }
  spans.sort((a, b) => a.start - b.start);
  // 每条 old 在原文里各占一段，互不重叠：重复、包含、交错重叠都拒绝。
  // 否则按顺序替换时后一条会去改前一条刚写出来的字（new_0 里带着 old_1 时写出 my_ 这类残缺文本）。
  for (let k = 1; k < spans.length; k += 1) {
    const prev = spans[k - 1];
    const curr = spans[k];
    if (prev.end > curr.start) throw invalid(`各条 old 命中互不重叠的原文（「${brief(prev.old)}」与「${brief(curr.old)}」改到了同一段，并成一条再提交）`, '/edits', [prev.old, curr.old]);
  }
  // 只按已验证的原文区间拼接一次：任何 new 都不会再被后面的 old 匹配到。
  let out = '';
  let cursor = 0;
  for (const span of spans) {
    out += text.slice(cursor, span.start) + span.next;
    cursor = span.end;
  }
  return out + text.slice(cursor);
}

/** 落盘入口：路径先过沙箱（防 ..、绝对路径与符号链接逃逸），补丁在内存里算完才原子写。 */
export async function applyEditsToFile(file, edits, { sandboxRoot, at = '/file' } = {}) {
  const target = await resolveSandboxPath(sandboxRoot, file, { mode: 'write', at });
  const failed = (err) => {
    if (err?.code === 'ENOENT') return notFound('沙箱里已有的普通文件', at, file);
    if (err?.code === 'EISDIR' || err?.code === 'ENOTDIR') return invalid('沙箱里的普通文件（不是目录）', at, file);
    if (err?.code === 'EACCES' || err?.code === 'EPERM') return permissionDenied('沙箱里读得到的文件', at, file);
    return wrapCoreError(err, at, '读取待修改的文件');
  };
  // 先看是不是普通文件再读：目录、管道读不出文本，管道还会把调用挂住。
  const stat = await fs.stat(target).catch((err) => { throw failed(err); });
  if (!stat.isFile()) throw invalid('沙箱里的普通文件（不是目录或设备）', at, file);
  const original = await fs.readFile(target, 'utf8').catch((err) => { throw failed(err); });
  const next = applyAtomicEdits(original, edits);
  await atomicWriteFile(target, next);
  return { applied: edits.length, bytes: [Buffer.byteLength(original), Buffer.byteLength(next)] };
}
