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
const MAX_DEPTH = 64;
const WORDS = { null: null, Null: null, NULL: null, '~': null, true: true, True: true, TRUE: true, false: false, False: false, FALSE: false };
const ESCAPES = { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', 0: '\0', '\\': '\\', '"': '"', '/': '/' };

function unescapeDouble(s) {
  let out = '';
  for (let k = 0; k < s.length; k++) {
    if (s[k] !== '\\') { out += s[k]; continue; }
    const e = s[++k];
    if (e === undefined) throw new YamlError('双引号字符串以反斜杠结尾');
    if (e === 'u' || e === 'x') {
      const count = e === 'u' ? 4 : 2;
      const digits = s.slice(k + 1, k + 1 + count);
      if (digits.length !== count || !new RegExp(`^[0-9a-fA-F]{${count}}$`).test(digits)) {
        throw new YamlError(`非法的 \\${e} 转义`);
      }
      out += String.fromCharCode(Number.parseInt(digits, 16));
      k += count;
      continue;
    }
    if (!Object.hasOwn(ESCAPES, e)) throw new YamlError(`非法的 \\${e} 转义`);
    out += ESCAPES[e];
  }
  return out;
}

/**
 * 找出平铺标量里未加引号的 `: `（冒号后跟空白符）位置；没有则返回 -1。
 * YAML 1.2 不允许平铺标量出现 `: `：解析器会把它当成下一个键，`run: echo status: ready` 实际是
 * `run` 的值被截成 `echo status`、再冒出个 `status` 键。带引号的标量与冒号后紧跟非空白（`https://x`）都放行。
 * 引号只在标量起始位置或紧跟空白 / 标点时才生效（与 stripComment 同一规则），所以 don't 里的撇号不会误开引号。
 */
function findPlainColonSpace(text) {
  let quote = null;
  for (let k = 0; k < text.length; k++) {
    const c = text[k];
    if (quote) {
      if (c === '\\' && quote === '"') k++;
      else if (c === quote) {
        if (quote === "'" && text[k + 1] === "'") k++;
        else quote = null;
      }
      continue;
    }
    if ((c === '"' || c === "'") && (k === 0 || /[\s,:[\]{}]/.test(text[k - 1]))) { quote = c; continue; }
    if (c === ':' && k + 1 < text.length && /\s/.test(text[k + 1])) return k;
  }
  return -1;
}
/** 把一段标量文本解析成 JS 值；`failsafe` 下只认字符串（引号转义照常处理）。 */
function resolveScalar(text, failsafe) {
  const s = text.trim();
  if (s[0] === '"' || s[0] === "'") {
    const quoted = readQuoted(s, 0);
    if (!quoted || s.slice(quoted[1]).trim() !== '') throw new YamlError('带引号的标量没有闭合或闭合后还有多余内容');
    return quoted[0][0] === '"' ? unescapeDouble(quoted[0].slice(1, -1)) : quoted[0].slice(1, -1).replaceAll("''", "'");
  }
  if (s === '') return failsafe ? '' : null;
  // 平铺标量（含 failsafe）一律拒收未加引号的 `: `，宁可报错也不要静默按 YAML 1.2 的键值切分。
  const colon = findPlainColonSpace(s);
  if (colon >= 0) {
    throw new YamlError(`平铺标量里不能出现未加引号的 ": "（冒号后跟空白），请给整段值加引号：${s}`);
  }
  if (failsafe) return s;
  if (Object.hasOwn(WORDS, s)) return WORDS[s];
  if (INT.test(s)) return Number.isSafeInteger(Number(s)) ? Number(s) : s;
  if (HEX.test(s)) {
    const value = Number.parseInt(s, 16);
    return Number.isSafeInteger(value) ? value : s;
  }
  if (NUM.test(s)) return Number.isFinite(Number(s)) ? Number(s) : s;
  return s;
}
/** 去掉行尾注释。引号只在标量起始位置才生效，所以 don't 里的撇号不会把后半行吞进引号。 */
function stripComment(s, flow, line) {
  let quote = flow?.quote;
  for (let k = 0; k < s.length; k++) {
    const c = s[k];
    if (quote) {
      if (c === '\\' && quote === '"') k++;
      else if (c === quote) {
        if (quote === "'" && s[k + 1] === "'") k++;
        else quote = null;
      }
      continue;
    }
    if ((c === '"' || c === "'") && (k === 0 || /[\s,:[\]{}]/.test(s[k - 1]))) quote = c;
    else if (c === '#' && (k === 0 || /\s/.test(s[k - 1]))) { s = s.slice(0, k); break; }
    else if (flow && (c === '[' || c === '{')) flow.closers.push(c === '[' ? ']' : '}');
    else if (flow && (c === ']' || c === '}') && flow.closers.pop() !== c) {
      throw new YamlError(`流式集合的闭合符 ${c} 不匹配`, line);
    }
  }
  if (flow) flow.quote = quote;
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
  if (s === '' || SEQ_ITEM.test(s) || s[0] === '[' || s[0] === '{') return null;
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
  if (lines.at(-1) === '') lines.pop();
  const errors = [];
  const total = lines.length;
  let i = 0;
  const fail = (message, at = i) => errors.push(new YamlError(message, at + 1));
  const empty = () => new Scalar(failsafe ? '' : null);
  function scalar(source, at, flowText = '', offset = 0) {
    try { return new Scalar(resolveScalar(source, failsafe)); }
    catch (error) {
      if (!(error instanceof YamlError)) throw error;
      fail(error.message, at + flowText.slice(0, offset).split('\n').length - 1);
      return empty();
    }
  }
  const checkDepth = (depth, at = i) => {
    if (depth > MAX_DEPTH) throw new YamlError(`嵌套深度超过 ${MAX_DEPTH}`, at + 1);
  };
  /** 下一个有意义的行（跳过空行与整行注释）；块标量内容不走这里。 */
  const peek = (from = i) => {
    for (let j = from; j < total; j++) {
      const t = lines[j].trim();
      if (t !== '' && t[0] !== '#') return j;
    }
    return -1;
  };

  function parseFlow(s, depth = 0, at = i) {
    let k = 0;
    let tokenStart = 0;
    const ws = () => { while (k < s.length && /\s/.test(s[k])) k++; };
    const token = (stop) => {
      ws();
      tokenStart = k;
      if (s[k] === '"' || s[k] === "'") {
        const quoted = readQuoted(s, k);
        if (!quoted) throw new YamlError('带引号的标量没有闭合', at + s.slice(0, k).split('\n').length);
        k = quoted[1];
        return quoted[0];
      }
      const from = k;
      while (k < s.length && !stop.test(s[k])) k++;
      return s.slice(from, k).trim();
    };
    const items = (closer, make) => {
      const out = [];
      for (;;) {
        ws();
        if (s[k] === closer) { k++; return out; }
        if (k >= s.length) { fail('流式集合没有闭合', at); return out; }
        out.push(make());
        ws();
        if (s[k] === ',') { k++; continue; }
        if (s[k] === closer) { k++; return out; }
        fail('流式集合分隔符只能是逗号', at);
        return out;
      }
    };
    const node = (level) => {
      checkDepth(level, at);
      ws();
      if (s[k] === '[') { k++; return new Seq(items(']', () => node(level + 1))); }
      if (s[k] === '{') {
        k++;
        const seen = new Set();
        return new YamlMap(items('}', () => {
          const key = token(/[:,\]}]/);
          const keyNode = scalar(key, at, s, tokenStart);
          const name = String(keyNode.value);
          if (uniqueKeys && seen.has(name)) fail(`重复的键 ${name}`, at);
          seen.add(name);
          ws();
          const value = s[k] === ':' ? (k++, node(level + 1)) : empty();
          return new Pair(keyNode, value);
        }));
      }
      const value = token(/[,\]}]/);
      if (/^[&*!]/.test(value)) { fail(`不支持锚点、别名与标签：${value}`, at); return empty(); }
      return scalar(value, at, s, tokenStart);
    };
    const out = node(depth + 1);
    ws();
    if (k !== s.length) fail('流式集合之后还有多余内容', at);
    return out;
  }

  function readFlow(first, depth, at) {
    const flow = { closers: [], quote: null };
    const parts = [stripComment(first, flow, at + 1)];
    while (flow.closers.length && i < total) {
      parts.push(stripComment(lines[i], flow, i + 1));
      i++;
    }
    return parseFlow(parts.join('\n'), depth, at);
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
    while (body.length && body.at(-1) === null) { body.pop(); trailing++; }
    if (!body.length) return new Scalar(chomp === '+' ? '\n'.repeat(trailing) : '');
    const rows = body.map((row) => row ?? '');
    const out = m[1] === '|' ? rows.join('\n') : rows.reduce((acc, row, k) => (k === 0 ? row
      : row.trim() === '' ? `${acc}\n` : rows[k - 1].trim() === '' ? acc + row : `${acc} ${row}`), '');
    if (chomp === '-') return new Scalar(out);
    return new Scalar(chomp === '+' ? `${out}\n${'\n'.repeat(trailing)}` : `${out}\n`);
  }

  function parsePlain(first, ind) {
    const at = i - 1;
    const parts = [first];
    for (;;) {
      const j = peek();
      if (j < 0) break;
      const content = stripComment(lines[j].trim());
      if (indentOf(lines[j]) <= ind || splitKey(content) || SEQ_ITEM.test(content)) break;
      parts.push(content);
      i = j + 1;
    }
    return scalar(parts.join(' '), at);
  }

  function parseValue(rest, ind, depth) {
    checkDepth(depth, Math.max(0, i - 1));
    if (rest === '') {
      const j = peek();
      if (j >= 0 && (indentOf(lines[j]) > ind || (indentOf(lines[j]) === ind && SEQ_ITEM.test(lines[j].trim())))) return (i = j, parseNode(indentOf(lines[j]), depth + 1));
      return empty();
    }
    if (/^[&*!]/.test(rest)) { fail(`不支持锚点、别名与标签：${rest}`, Math.max(0, i - 1)); return empty(); }
    if (rest[0] === '|' || rest[0] === '>') return readBlock(rest, ind);
    if (rest[0] === '[' || rest[0] === '{') return readFlow(rest, depth, Math.max(0, i - 1));
    return parsePlain(rest, ind);
  }

  function parseMap(ind, depth) {
    const items = [];
    const seen = new Set();
    for (;;) {
      const j = peek();
      if (j < 0 || indentOf(lines[j]) < ind) break;
      if (indentOf(lines[j]) > ind) { fail('映射缩进异常', j); break; }
      const key = splitKey(stripComment(lines[j].trim()));
      if (!key) { fail('映射项缺少键', j); break; }
      i = j + 1;
      const keyNode = scalar(key.key, j);
      const name = String(keyNode.value);
      if (uniqueKeys && seen.has(name)) fail(`重复的键 ${name}`, j);
      seen.add(name);
      items.push(new Pair(keyNode, parseValue(key.rest, ind, depth + 1)));
    }
    return new YamlMap(items);
  }

  function parseSeq(ind, depth) {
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
        items.push(k >= 0 && indentOf(lines[k]) > ind ? (i = k, parseNode(indentOf(lines[k]), depth + 1)) : empty());
        continue;
      }
      if (/^[&*!]/.test(rest)) {
        fail(`不支持锚点、别名与标签：${rest}`, j);
        i = j + 1;
        items.push(empty());
        continue;
      }
      if (rest[0] === '|' || rest[0] === '>') {
        i = j + 1;
        items.push(readBlock(rest, ind));
        continue;
      }
      // 把 `- 键: 值` 改写成同列的 `键: 值`，后面的兄弟键就能按同一列继续收。
      lines[j] = ' '.repeat(itemIndent) + rest;
      i = j;
      items.push(parseNode(itemIndent, depth + 1));
    }
    return new Seq(items);
  }

  function parseNode(ind, depth = 0) {
    checkDepth(depth);
    const content = stripComment(lines[i].trim());
    if (content[0] === '[' || content[0] === '{') {
      const at = i++;
      return readFlow(content, depth, at);
    }
    if (SEQ_ITEM.test(content)) return parseSeq(ind, depth + 1);
    if (splitKey(content)) return parseMap(ind, depth + 1);
    i++;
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
  let contents = null;
  try { contents = parse(); }
  catch (error) {
    if (!(error instanceof YamlError)) throw error;
    errors.push(error);
  }
  return { contents, errors, warnings: [], toJS: () => toJS(contents) };
}
/** 解析成普通 JS 值；有任何解析错误就抛第一个。 */
export function parse(text, options = {}) {
  const doc = parseDocument(text, options);
  if (doc.errors.length) throw doc.errors[0];
  return doc.toJS();
}
