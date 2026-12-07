// 北冥引擎 · Foundation 层 · 零依赖 YAML 子集解析器（0 导入，只用语言内建能力）。
// 覆盖本仓真实用到的写法：块映射、块序列（含 `- 键: 值` 与嵌套）、流式 [] / {}、块标量（| 与 >，带 +/- 截断与显式缩进）、
// 多行平铺标量、单双引号字符串、行尾注释、布尔 / 数字 / null。锚点、别名、标签、多文档（---）与合并键不支持，遇到就报错。
// 原型污染防护：映射键为 __proto__ / constructor / prototype 时 toJS() 直接抛错，绝不写进对象。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine

/** 解析错误。`line` 是 1 起的行号，解析器一次收集全部错误而不是遇到第一个就停。 */
export class YamlError extends Error {
  constructor(message, line = null) {
    super(line === null ? message : `${message}（第 ${line} 行）`);
    this.name = 'YamlError';
    this.line = line;
  }
}

class Scalar { constructor(value) { this.type = 'scalar'; this.value = value; } }
class Pair { constructor(key, value) { this.type = 'pair'; this.key = key; this.value = value; } }
class Seq { constructor(items) { this.type = 'seq'; this.items = items; } }
class YamlMap { constructor(items) { this.type = 'map'; this.items = items; } }

/** 文档 AST 的类型判定（与 `yaml` 包的同名导出同义）。 */
export const isScalar = (node) => node instanceof Scalar;
export const isPair = (node) => node instanceof Pair;
export const isSeq = (node) => node instanceof Seq;
export const isMap = (node) => node instanceof YamlMap;

const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const INT = /^[-+]?\d+$/;
const HEX = /^0x[0-9a-fA-F]+$/;
const NUM = /^[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?$/;
const SEQ_ITEM = /^-(\s|$)/;
const WORDS = { null: null, Null: null, NULL: null, '~': null, true: true, True: true, TRUE: true, false: false, False: false, FALSE: false };
const ESCAPES = { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', 0: '\0', '\\': '\\', '"': '"', '/': '/' };

const unescapeDouble = (s) => s.replace(/\\(u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|.)/g, (_, e) => (
  e[0] === 'u' || e[0] === 'x' ? String.fromCharCode(Number.parseInt(e.slice(1), 16)) : ESCAPES[e] ?? e
));

/** 把一段标量文本解析成 JS 值；`failsafe` 下只认字符串（引号转义照常处理）。 */
function resolveScalar(text, failsafe) {
  const s = text.trim();
  if (s.length >= 2 && s[0] === '"' && s.at(-1) === '"') return unescapeDouble(s.slice(1, -1));
  if (s.length >= 2 && s[0] === "'" && s.at(-1) === "'") return s.slice(1, -1).replaceAll("''", "'");
  if (s === '') return failsafe ? '' : null;
  if (failsafe) return s;
  if (Object.hasOwn(WORDS, s)) return WORDS[s];
  if (INT.test(s)) return Number.isSafeInteger(Number(s)) ? Number(s) : s;
  if (HEX.test(s)) return Number.parseInt(s, 16);
  if (NUM.test(s)) return Number.isFinite(Number(s)) ? Number(s) : s;
  return s;
}
/** 去掉行尾注释。引号只在标量起始位置才生效，所以 don't 里的撇号不会把后半行吞进引号。 */
function stripComment(s) {
  let quote = null;
  for (let k = 0; k < s.length; k++) {
    const c = s[k];
    if (quote) {
      if (c === '\\' && quote === '"') k++;
      else if (c === quote) quote = null;
      continue;
    }
    if ((c === '"' || c === "'") && (k === 0 || /[\s:,[{-]/.test(s[k - 1]))) quote = c;
    else if (c === '#' && (k === 0 || /\s/.test(s[k - 1]))) return s.slice(0, k);
  }
  return s;
}
/** 读出带引号的字符串，返回 [文本, 结束下标]；没闭合返回 null。 */
function readQuoted(s, from) {
  const quote = s[from];
  let k = from + 1;
  while (k < s.length) {
    if (quote === '"' && s[k] === '\\') { k += 2; continue; }
    if (s[k] !== quote) { k++; continue; }
    if (quote === "'" && s[k + 1] === "'") { k += 2; continue; }
    return [s.slice(from, k + 1), k + 1];
  }
  return null;
}
/** 拆 `键: 值`。平铺键的冒号必须跟空白或行尾；带引号的键与 JSON 一样，冒号后不要求空白。 */
function splitKey(s) {
  if (s === '' || SEQ_ITEM.test(s)) return null;
  if (s[0] === '"' || s[0] === "'") {
    const quoted = readQuoted(s, 0);
    if (!quoted || s[quoted[1]] !== ':') return null;
    return { key: quoted[0], rest: s.slice(quoted[1] + 1).trim() };
  }
  const m = /^(.*?):(?:\s+(.*))?$/.exec(s);
  return m ? { key: m[1].trim(), rest: (m[2] ?? '').trim() } : null;
}
const indentOf = (line) => line.length - line.trimStart().length;

function createParser(text, { failsafe = false, uniqueKeys = true } = {}) {
  const lines = String(text).replace(/\r\n?/g, '\n').split('\n');
  const errors = [];
  const total = lines.length;
  let i = 0;
  const fail = (message, at = i) => errors.push(new YamlError(message, at + 1));
  const empty = () => new Scalar(failsafe ? '' : null);
  /** 下一个有意义的行（跳过空行与整行注释）；块标量内容不走这里。 */
  const peek = (from = i) => {
    for (let j = from; j < total; j++) {
      const t = lines[j].trim();
      if (t !== '' && t[0] !== '#') return j;
    }
    return -1;
  };

  function parseFlow(s) {
    let k = 0;
    const ws = () => { while (k < s.length && /\s/.test(s[k])) k++; };
    const token = (stop) => {
      ws();
      const quoted = (s[k] === '"' || s[k] === "'") ? readQuoted(s, k) : null;
      if (quoted) { k = quoted[1]; return quoted[0]; }
      const from = k;
      while (k < s.length && !stop.test(s[k])) k++;
      return s.slice(from, k).trim();
    };
    const items = (closer, make) => {
      const out = [];
      for (;;) {
        ws();
        if (s[k] === closer) { k++; return out; }
        if (k >= s.length) { fail('流式集合没有闭合'); return out; }
        out.push(make());
        ws();
        if (s[k] === ',') { k++; continue; }
        if (s[k] === closer) { k++; return out; }
        fail('流式集合分隔符只能是逗号');
        return out;
      }
    };
    const node = () => {
      ws();
      if (s[k] === '[') { k++; return new Seq(items(']', node)); }
      if (s[k] === '{') {
        k++;
        return new YamlMap(items('}', () => {
          const key = token(/[:,\]}]/);
          ws();
          const value = s[k] === ':' ? (k++, node()) : empty();
          return new Pair(new Scalar(resolveScalar(key, failsafe)), value);
        }));
      }
      return new Scalar(resolveScalar(token(/[,\]}]/), failsafe));
    };
    const out = node();
    ws();
    if (k !== s.length) fail('流式集合之后还有多余内容');
    return out;
  }

  function readBlock(header, parentIndent) {
    const m = /^([|>])([+-]?)(\d*)([+-]?)$/.exec(header);
    if (!m) { fail(`不支持的块标量头 ${header}`); return new Scalar(''); }
    const chomp = m[2] || m[4] || '';
    const body = [];
    let contentIndent = m[3] ? parentIndent + Number(m[3]) : 0;
    let trailing = 0;
    while (i < total) {
      const line = lines[i];
      if (line.trim() === '') { body.push(null); i++; continue; }
      const li = indentOf(line);
      if (li <= parentIndent) break;
      if (!contentIndent) contentIndent = li;
      if (li < contentIndent) break;
      body.push(line.slice(contentIndent));
      i++;
    }
    while (body.length && body.at(-1) === null) { body.pop(); trailing++; i--; }
    const rows = body.map((row) => row ?? '');
    const out = m[1] === '|' ? rows.join('\n') : rows.reduce((acc, row, k) => (k === 0 ? row
      : row.trim() === '' ? `${acc}\n` : rows[k - 1].trim() === '' ? acc + row : `${acc} ${row}`), '');
    if (chomp === '-') return new Scalar(out);
    return new Scalar(chomp === '+' ? `${out}\n${'\n'.repeat(trailing)}` : `${out}\n`);
  }

  function parsePlain(first, ind) {
    const parts = [first];
    for (;;) {
      const j = peek();
      if (j < 0) break;
      const content = stripComment(lines[j].trim());
      if (indentOf(lines[j]) <= ind || splitKey(content) || SEQ_ITEM.test(content)) break;
      parts.push(content);
      i = j + 1;
    }
    return new Scalar(resolveScalar(parts.join(' '), failsafe));
  }

  function parseValue(rest, ind) {
    if (rest === '') {
      const j = peek();
      if (j >= 0 && (indentOf(lines[j]) > ind || (indentOf(lines[j]) === ind && SEQ_ITEM.test(lines[j].trim())))) return (i = j, parseNode(indentOf(lines[j])));
      return empty();
    }
    if (/^[&*!]/.test(rest)) { fail(`不支持锚点、别名与标签：${rest}`); return empty(); }
    if (rest[0] === '|' || rest[0] === '>') return readBlock(rest, ind);
    if (rest[0] === '[' || rest[0] === '{') return parseFlow(rest);
    return parsePlain(rest, ind);
  }

  function parseMap(ind) {
    const items = [];
    const seen = new Set();
    for (;;) {
      const j = peek();
      if (j < 0 || indentOf(lines[j]) < ind) break;
      if (indentOf(lines[j]) > ind) { fail('映射缩进异常', j); break; }
      const key = splitKey(stripComment(lines[j].trim()));
      if (!key) { fail('映射项缺少键', j); break; }
      i = j + 1;
      const keyNode = new Scalar(resolveScalar(key.key, failsafe));
      const name = String(keyNode.value);
      if (uniqueKeys && seen.has(name)) fail(`重复的键 ${name}`, j);
      seen.add(name);
      items.push(new Pair(keyNode, parseValue(key.rest, ind)));
    }
    return new YamlMap(items);
  }

  function parseSeq(ind) {
    const items = [];
    for (;;) {
      const j = peek();
      if (j < 0 || indentOf(lines[j]) < ind) break;
      const li = indentOf(lines[j]);
      if (li > ind) { fail('序列缩进异常', j); break; }
      const line = lines[j];
      if (!SEQ_ITEM.test(line.trim())) break;
      const after = line.slice(li + 1);
      const itemIndent = li + 1 + (after.length - after.trimStart().length);
      const rest = stripComment(after.trim());
      if (rest === '') {
        i = j + 1;
        const k = peek();
        items.push(k >= 0 && indentOf(lines[k]) > ind ? (i = k, parseNode(indentOf(lines[k]))) : empty());
        continue;
      }
      // 把 `- 键: 值` 改写成同列的 `键: 值`，后面的兄弟键就能按同一列继续收。
      lines[j] = ' '.repeat(itemIndent) + rest;
      i = j;
      items.push(parseNode(itemIndent));
    }
    return new Seq(items);
  }

  function parseNode(ind) {
    const content = stripComment(lines[i].trim());
    if (SEQ_ITEM.test(content)) return parseSeq(ind);
    if (splitKey(content)) return parseMap(ind);
    i++;
    if (content[0] === '[' || content[0] === '{') return parseFlow(content);
    return parsePlain(content, ind);
  }

  function parse() {
    const j = peek(0);
    if (j < 0) return new Scalar(null);
    if (lines[j].trim() === '---') { fail('不支持多文档（---）', j); return new Scalar(null); }
    i = j;
    const node = parseNode(indentOf(lines[j]));
    const rest = peek();
    if (rest >= 0) fail('根节点之后还有多余内容', rest);
    return node;
  }

  return { parse, errors };
}
function toJS(node) {
  if (isScalar(node)) return node.value;
  if (isSeq(node)) return node.items.map(toJS);
  if (isMap(node)) {
    const out = {};
    for (const pair of node.items) {
      const key = String(toJS(pair.key));
      if (UNSAFE_KEYS.has(key)) throw new YamlError(`拒绝不安全的键 ${key}`);
      out[key] = toJS(pair.value);
    }
    return out;
  }
  return null;
}
/** 解析成文档对象：`contents` 是 AST，`errors` / `warnings` 是问题列表，`toJS()` 给普通 JS 值。`schema: 'failsafe'` 时标量一律当字符串；`uniqueKeys`（默认 true）为假时重复键不报错。 */
export function parseDocument(text, options = {}) {
  const { parse, errors } = createParser(text, {
    failsafe: options.schema === 'failsafe',
    uniqueKeys: options.uniqueKeys !== false,
  });
  const contents = parse();
  return { contents, errors, warnings: [], toJS: () => toJS(contents) };
}
/** 解析成普通 JS 值；有任何解析错误就抛第一个。 */
export function parse(text, options = {}) {
  const doc = parseDocument(text, options);
  if (doc.errors.length) throw doc.errors[0];
  return doc.toJS();
}
