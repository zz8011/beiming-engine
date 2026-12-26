#!/usr/bin/env node
// 北冥公仓 · 静态字段消费检查（bob P0-5b）：校验 FilmIR / ext.blender 桥接契约字段在下游消费者里都有真实引用（防声明了被静默忽略）。
//   node tools/blender-farm/fields-consumption-check.mjs [--fields [<contract.json>]] [--root <仓库根>] [--json]
// 契约每组 { id, surfaces? | fields, declaredIn, consumers[] }；surfaces 从 core/backends/blender.mjs 的 BRIDGE_SURFACES 去掉 pass-through 取字段。
// 判定：字段至少在消费者源码里有真实引用（属性访问 / 对象键 / 字符串键）；0 样本判 FAIL。退出码：0 通过 · 2 用法/读不到文件 · 4 未消费或 0 样本。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isMain } from '../../core/foundation/cli.mjs';
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const DEFAULT_CONTRACT = 'tools/blender-farm/fields-contract.json';
export const EXIT = Object.freeze({ OK: 0, BAD_INPUT: 2, GATE: 4 });
const SCHEMA_FILE = 'core/backends/blender.mjs';
const usageError = message => Object.assign(new Error(message), { exitCode: EXIT.BAD_INPUT });
const esc = f => f.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** 字段 f 在源码里算「真实引用」的形态：属性访问（.f / ?.f）、对象键（f:）、字符串键（'f' / "f"）。 */
export const fieldRefRegex = f => new RegExp(`(?:\\?\\.|\\.)\\s*${esc(f)}\\b|\\b${esc(f)}\\s*:|\\[\\s*['"]${esc(f)}['"]\\s*\\]|['"]${esc(f)}['"]`);
/** 剥 JS/TS 注释：// 行注释与 /* *\/ 块注释换成空白；字符串 / 模板字面量 / 正则字面量里的 //、/* 原样保留（不误杀 URL、正则）。
 *  消费判定只在真实可执行代码上跑：只在注释里出现的字段不算消费（防「注释掉就绕过门禁」）。 */
export function stripJsComments(source) {
  const out = [], n = source.length;
  // 关键字后可接表达式/正则字面量（return /re/、throw /re/）；普通标识符后的 / 仍按除号处理（a / b // comment）
  const REGEX_AFTER_KEYWORDS = new Set(['return', 'throw', 'case', 'yield', 'await', 'typeof', 'void', 'delete', 'in', 'instanceof', 'of', 'new', 'else', 'do']);
  const prevToken = () => {
    let k = out.length - 1;
    while (k >= 0 && /\s/.test(out[k])) k--;
    if (k < 0) return { char: '', word: '' };
    const c = out[k];
    if (!/[A-Za-z0-9_$]/.test(c)) return { char: c, word: '' };
    let s = k; while (s >= 0 && /[A-Za-z0-9_$]/.test(out[s])) s--;
    return { char: c, word: out.slice(s + 1, k + 1).join('') };
  };
  // 正则起始判定：前一个 token 是运算符/定界符，或是允许后接表达式的关键字；division 场景原样拷贝，不吞代码
  const regexAllowed = () => {
    const { char, word } = prevToken();
    if (!char) return true;
    if ('(,=:[!&|?{};~+-*%<>'.includes(char)) return true;
    return word !== '' && REGEX_AFTER_KEYWORDS.has(word);
  };
  let i = 0;
  while (i < n) {
    const ch = source[i], nx = source[i + 1];
    if (ch === '/' && nx === '/') { while (i < n && source[i] !== '\n') { out.push(' '); i++; } continue; }
    if (ch === '/' && nx === '*') {
      out.push(' ', ' '); i += 2;
      while (i < n && !(source[i] === '*' && source[i + 1] === '/')) { out.push(source[i] === '\n' ? '\n' : ' '); i++; }
      if (i < n) { out.push(' ', ' '); i += 2; }
      continue;
    }
    if (ch === '/' && regexAllowed()) {
      out.push(ch); i++;
      let inClass = false;
      while (i < n) {
        const c = source[i];
        if (c === '\\' && i + 1 < n) { out.push(c, source[i + 1]); i += 2; continue; }
        if (c === '\n') break;
        out.push(c);
        if (c === '[') inClass = true; else if (c === ']') inClass = false; else if (c === '/' && !inClass) { i++; break; }
        i++;
      }
      continue;
    }
    if (ch === '\'' || ch === '"' || ch === '`') {
      const quote = ch; out.push(ch); i++;
      while (i < n) {
        const c = source[i];
        if (c === '\\' && i + 1 < n) { out.push(c, source[i + 1]); i += 2; continue; }
        out.push(c); i++;
        if (c === quote) break;
      }
      continue;
    }
    out.push(ch); i++;
  }
  return out.join('');
}
export async function checkFieldsConsumption({ root = REPO_ROOT, contractPath = null } = {}) {
  const absContract = contractPath ? path.resolve(contractPath) : path.join(root, DEFAULT_CONTRACT);
  let contract;
  try { contract = JSON.parse(fs.readFileSync(absContract, 'utf8')); } catch (e) { throw usageError(`读不了字段契约 ${absContract}：${e.code ?? e.message}`); }
  if (!contract || contract.schemaVersion !== 1 || !Array.isArray(contract.groups) || contract.groups.length === 0) throw usageError(`字段契约 ${absContract} 要满足 { schemaVersion: 1, groups: [...] } 且 groups 非空`);
  const schema = await import(pathToFileURL(path.join(root, SCHEMA_FILE)).href);
  const cache = new Map();
  const readConsumer = rel => {
    if (!cache.has(rel)) { const abs = path.join(root, rel); cache.set(rel, fs.existsSync(abs) ? stripJsComments(fs.readFileSync(abs, 'utf8')) : null); }
    return cache.get(rel);
  };
  const findings = [], groups = [];
  let consumed = 0, total = 0, passthrough = 0;
  for (const [gi, g] of contract.groups.entries()) {
    const id = g?.id ?? `group[${gi}]`;
    let fields = Array.isArray(g?.fields) ? [...g.fields] : [], pass = [];
    for (const s of Array.isArray(g?.surfaces) ? g.surfaces : []) {
      if (typeof schema.consumedBridgeFields !== 'function') { findings.push({ level: 'error', code: 'fields.bad-schema', group: id, message: `blender.mjs 缺 consumedBridgeFields()，无法展开 surface ${s}` }); continue; }
      try { fields.push(...schema.consumedBridgeFields(s)); pass.push(...(schema.BRIDGE_PASSTHROUGH_FIELDS?.[s] ?? [])); } catch (e) { findings.push({ level: 'error', code: 'fields.unknown-surface', group: id, message: e.message }); }
    }
    fields = [...new Set(fields)];
    const consumers = Array.isArray(g?.consumers) ? g.consumers : [], texts = [];
    for (const rel of consumers) {
      const t = readConsumer(rel);
      if (t === null) findings.push({ level: 'error', code: 'fields.missing-consumer', group: id, message: `消费者文件不存在：${rel}` });
      else texts.push(t);
    }
    const unconsumed = fields.filter(f => !texts.some(t => fieldRefRegex(f).test(t)));
    total += fields.length; consumed += fields.length - unconsumed.length; passthrough += new Set(pass).size;
    for (const f of unconsumed) findings.push({ level: 'error', code: 'fields.unconsumed', group: id, field: f, message: `字段 ${f} 在 ${g?.declaredIn ?? '契约'} 里声明了，但消费者（${consumers.join(', ') || '无'}）里没有真实引用：下游会静默忽略它` });
    groups.push({ id, declaredIn: g?.declaredIn ?? null, consumers, consumed: fields.length - unconsumed.length, total: fields.length, unconsumed, passthrough: [...new Set(pass)] });
  }
  if (total === 0) findings.push({ level: 'error', code: 'fields.no-samples', message: '0 样本：契约里没有任何可检查字段，不能判通过（字段分母为空）' });
  const pct = total ? Math.round((consumed / total) * 1000) / 10 : 0, ok = findings.length === 0;
  return { ok, exitCode: ok ? EXIT.OK : EXIT.GATE, code: ok ? 'ok' : (total === 0 ? 'fields.no-samples' : 'fields.unconsumed'), contract: absContract, consumed, total, pct, passthrough, groups, findings };
}
export function parseFieldOpts(argv) {
  const o = { json: false, root: REPO_ROOT, contractPath: null, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i], [flag, inline = null] = a.includes('=') ? [a.slice(0, a.indexOf('=')), a.slice(a.indexOf('=') + 1)] : [a, null];
    if (flag === '--help' || flag === '-h') o.help = true;
    else if (flag === '--json') o.json = true;
    else if (flag === '--fields') { const next = inline ?? argv[i + 1]; if (next !== undefined && !next.startsWith('--')) { o.contractPath = next; if (inline === null) i++; } }   // 裸 --fields 用默认契约
    else if (flag === '--root') { const next = inline ?? argv[++i]; if (!next) throw usageError('--root 缺值'); o.root = path.resolve(next); }
    else throw usageError(`未知选项 ${a}（可用：--fields [<contract.json>] / --root <仓库根> / --json / --help）`);
  }
  return o;
}
export function formatSummary(r) {
  const lines = [`fields-consumption: ${r.groups.length} 组契约，CONSUMED ${r.consumed}/${r.total}（${r.pct}%），pass-through ${r.passthrough}（放行但不计入分母）`];
  for (const g of r.groups) lines.push(`  ${g.id.padEnd(24)} ${g.consumed}/${g.total}${g.unconsumed.length ? `  未消费：${g.unconsumed.join(', ')}` : ''}`);
  for (const f of r.findings) lines.push(`FAIL ${f.code}：${f.message}`);
  lines.push(r.ok ? `fields-consumption PASS（CONSUMED ${r.consumed}/${r.total}）` : `fields-consumption FAIL（${r.code}）`);
  return `${lines.join('\n')}\n`;
}
export async function main(argv = process.argv.slice(2), io = { stdout: process.stdout, stderr: process.stderr }) {
  let o;
  try { o = parseFieldOpts(argv); } catch (e) { io.stderr.write(`${e.message}\n`); return e.exitCode ?? EXIT.BAD_INPUT; }
  if (o.help) { io.stdout.write('用法：node tools/blender-farm/fields-consumption-check.mjs [--fields [<contract.json>]] [--root <仓库根>] [--json]\n'); return EXIT.OK; }
  let r;
  try { r = await checkFieldsConsumption({ root: o.root, contractPath: o.contractPath }); } catch (e) { io.stderr.write(`${e.message}\n`); return e.exitCode ?? EXIT.BAD_INPUT; }
  if (o.json) io.stdout.write(`${JSON.stringify(r)}\n`); else (r.ok ? io.stdout : io.stderr).write(formatSummary(r));
  return r.exitCode;
}
if (isMain(import.meta.url)) process.exitCode = await main();
