// 北冥引擎 · 随包离线文档检索：docs find / docs cat / spec。回包一律 <= 1,200 tokens，只给索引或单条，不整库 dump。
// Fail-Closed：文档 ID 与符号名只收安全标识，路径分隔符、..、绝对路径一律 INVALID_ARGUMENT；不存在给 NOT_FOUND。两种都附近似候选。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import fs from 'node:fs';
import path from 'node:path';
import { REPO_ROOT } from '../../foundation/index.mjs';
import { CONTRACT_VERSION, buildToolDefinitions } from '../contract.mjs';
import { invalid, notFound } from '../errors-helper.mjs';
import { estimateTokens, fitSliceToTokens } from '../index/index.mjs';
import { CODING_RULES, CONTACT_SHEET_SOP, DOCS_INDEX_VERSION, IRON_RULES, SYMBOL_SPECS } from './rules.mjs';

export const DOCS_TOKEN_BUDGET = 1200;
// 版本元数据读的是包根下的 package.json；包根的算法取 foundation 那一份，不按本文件的目录深度再拼一遍。
export { REPO_ROOT as PACKAGE_ROOT };
// 只收安全标识：开头是字母或数字，其余限 . _ : -；出现 ..（R01..、a..b）按越界输入拒绝，不落到 NOT_FOUND。
const SAFE_ID_RE = /^(?!.*\.\.)[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/;
// 符号名同理，另许开头的 -（--python-exit-code）；不放行 :，报错文案与此一致。
const SAFE_SYMBOL_RE = /^(?!.*\.\.)[-A-Za-z_][-\w.]{0,63}$/;
const FIND_LIMIT = 8;
// 与 MCP tools/list 同一份声明：schema 取 untuple 之后的那份，不再自己拼。
const VERB_DEFS = buildToolDefinitions();

const withSymbols = (r) => ({ ...r, symbols: SYMBOL_SPECS.filter((s) => s.rule === r.id).map((s) => s.symbol) });
/** 检索集合：编码硬规、铁律、看片 SOP、8 个契约动词。 */
const DOCS = [...CODING_RULES, ...IRON_RULES].map(withSymbols).concat(
  [{ ...CONTACT_SHEET_SOP, body: CONTACT_SHEET_SOP.steps.join('\n') }],
  VERB_DEFS.map((verb) => ({ id: `verb:${verb.name}`, title: verb.title, body: verb.description, verb })),
);
const DOC_IDS = DOCS.map((d) => d.id);
const SYMBOLS = [...SYMBOL_SPECS.map((s) => s.symbol), ...VERB_DEFS.map((v) => v.name)];

/** 版本同步元数据：包版本取自随包的 package.json，契约版本与 MCP 工具声明同源。 */
export function docsMeta(root = REPO_ROOT) {
  let version = null;
  try { version = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version ?? null; } catch { /* 取不到就报 null，不猜一个版本号 */ }
  return { version, contract: CONTRACT_VERSION, docs: DOCS_INDEX_VERSION };
}

function editDistance(a, b, cap) {
  if (Math.abs(a.length - b.length) > cap) return cap + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i += 1) {
    const row = [i];
    for (let j = 1; j <= b.length; j += 1) row[j] = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    if (Math.min(...row) > cap) return cap + 1;
    prev = row;
  }
  return prev[b.length];
}

/** 近似候选：包含关系或编辑距离 <= 2，近的排前面；一个都不像时给检索集合的头几条，提示永不为空。 */
export function nearCandidates(query, names = [...DOC_IDS, ...SYMBOLS], limit = 3) {
  const key = String(query).toLowerCase();
  if (/^[a-z0-9._:-]+$/i.test(key)) {
    const dist = (name) => { const low = name.toLowerCase(); return low.includes(key) || key.includes(low) ? 0 : editDistance(key, low, 2); };
    const near = names.filter((name) => dist(name) <= 2).sort((a, b) => dist(a) - dist(b));
    if (near.length) return near.slice(0, limit);
  }
  return names.slice(0, limit);
}

function rejected(error, query, names) {
  error.didYouMean = nearCandidates(query, names);
  return error;
}

function fit(payload) {
  const meta = docsMeta();
  return { meta, ...fitSliceToTokens(payload, DOCS_TOKEN_BUDGET - estimateTokens(JSON.stringify(meta)) - 8) };
}

/** docs find：不传关键词给精炼 core 索引（只有 id 与标题）；传了给命中条目加摘要，按相关度排。 */
export function findDocs(query) {
  const terms = String(query ?? '').toLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length) return fit({ total: DOCS.length, items: DOCS.map(({ id, title }) => ({ id, title })) });
  const scored = DOCS.map((doc) => {
    const hay = `${doc.id} ${doc.title} ${doc.body} ${(doc.symbols ?? []).join(' ')}`.toLowerCase();
    const words = hay.split(/[^\p{L}\p{N}_-]+/u);
    return { doc, score: terms.reduce((sum, t) => sum + (hay.includes(t) ? 2 : 0) + (words.includes(t) ? 1 : 0), 0) };
  }).filter((hit) => hit.score > 0).sort((a, b) => b.score - a.score || a.doc.id.localeCompare(b.doc.id));
  return fit({ total: scored.length, items: scored.slice(0, FIND_LIMIT).map(({ doc }) => ({ id: doc.id, title: doc.title, summary: doc.body })) });
}

/** docs cat：按 ID 取一条正文。 */
export function catDoc(id) {
  if (typeof id !== 'string' || !SAFE_ID_RE.test(id)) {
    throw rejected(invalid('文档 ID：字母或数字开头，只含 . _ : -，不含路径分隔符与 ..', '/id', id), String(id ?? ''), DOC_IDS);
  }
  const doc = DOCS.find((d) => d.id === id);
  if (!doc) throw rejected(notFound('已登记的文档 ID（先用 docs find 查）', '/id', id), id, DOC_IDS);
  const { verb, ...entry } = doc;
  return fit({ doc: entry });
}

/** spec：按符号名取单条精准 spec；8 个契约动词给标题、说明与入参 schema。 */
export function lookupSpec(symbol) {
  if (typeof symbol !== 'string' || !SAFE_SYMBOL_RE.test(symbol)) {
    throw rejected(invalid('符号名：字母、数字、_ . -，不含路径分隔符、.. 与空白', '/symbol', symbol), String(symbol ?? ''), SYMBOLS);
  }
  const spec = SYMBOL_SPECS.find((s) => s.symbol === symbol);
  if (spec) return fit({ spec });
  const verb = VERB_DEFS.find((v) => v.name === symbol);
  if (verb) return fit({ spec: { symbol, kind: 'verb', rule: null, contract: CONTRACT_VERSION, title: verb.title, description: verb.description, inputSchema: verb.inputSchema } });
  throw rejected(notFound('已登记的符号（docs find 不带关键词可列出全部）', '/symbol', symbol), symbol, SYMBOLS);
}
