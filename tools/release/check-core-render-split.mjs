// SPDX-License-Identifier: MIT
// 北冥 · Rust core-render 独立拆仓边界门禁（P4-S1）
// 校验 beiming/sources/core/path/Cargo.toml（crate beiming-core-path）的默认构建为纯数据模式（[features] default = []）、
// 生产依赖（[dependencies] / [build-dependencies] / [target.<cond>.*]，含 package = 重命名）零非可选脚本引擎依赖、
// 全部 path 依赖不逃出 crate（拒绝 POSIX 绝对、Windows 盘符、UNC 与 .. 逃逸），并扫描 src/**/*.rs 确保零非测试 unwrap 调用。
// TOML 用零依赖的严格解析器整份解析（语法错、重复键、重复表一律 Fail-Closed）；Rust 词法规则对齐 src/unwrap_guard.rs。
//   node tools/release/check-core-render-split.mjs [--json] [--root <仓库根>]
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const FORBIDDEN_PROD_DEPS = new Set(['rquickjs', 'base64', 'web-time']);
const CRATE_REL = ['beiming', 'sources', 'core', 'path'];
const MAX_TOML_DEPTH = 128;
const normCrate = (s) => s.toLowerCase().replaceAll('_', '-');

// ───────────────────────── 行号：预建行首偏移表 + 二分查找 O(log n) ─────────────────────────

export function lineIndex(text) {
  const starts = [0];
  for (let k = 0; k < text.length; k++) if (text.charCodeAt(k) === 10) starts.push(k + 1);
  return (idx) => {
    let lo = 0, hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid] <= idx) lo = mid; else hi = mid - 1;
    }
    return lo + 1;
  };
}

// ───────────────────────── 严格 TOML 解析器（零依赖状态机） ─────────────────────────

export class TomlError extends Error {
  constructor(message, line) { super(`TOML 第 ${line} 行：${message}`); this.name = 'TomlError'; this.line = line; }
}

const BARE_KEY = /[A-Za-z0-9_-]/;
const ESCAPES = { b: '\b', t: '\t', n: '\n', f: '\f', r: '\r', e: '\x1b', '"': '"', '\\': '\\' };
const INT_RE = /^[+-]?(?:0|[1-9](?:_?\d)*)$/;
const RADIX_RE = /^0(?:x[0-9A-Fa-f](?:_?[0-9A-Fa-f])*|o[0-7](?:_?[0-7])*|b[01](?:_?[01])*)$/;
const FLOAT_RE = /^[+-]?(?:0|[1-9](?:_?\d)*)(?:\.\d(?:_?\d)*)?(?:[eE][+-]?\d(?:_?\d)*)?$/;
const SPECIAL_FLOAT_RE = /^[+-]?(?:inf|nan)$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const DATETIME_RE = /^(?:\d{4}-\d{2}-\d{2}(?:[Tt ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:[Zz]|[+-]\d{2}:\d{2})?)?|\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)$/;

/** 严格解析一份 TOML 文档：返回原型为 null 的嵌套表（键名 __proto__ 只是普通键，不会污染原型）。任何语法错误抛 TomlError。 */
export function parseToml(input) {
  const src = input.charCodeAt(0) === 0xfeff ? input.slice(1) : input;
  const n = src.length;
  const lineOf = lineIndex(src);
  const kinds = new WeakMap(); // 表 → implicit | header | dotted | inline
  const tableArrays = new WeakSet(); // [[x]] 产生的表数组
  let i = 0;
  const fail = (msg, at = i) => { throw new TomlError(msg, lineOf(Math.min(at, n))); };
  const newTable = (kind) => { const t = Object.create(null); kinds.set(t, kind); return t; };
  const isTable = (v) => v !== null && typeof v === 'object' && kinds.has(v);
  const root = newTable('header');

  const skipWs = () => { while (src[i] === ' ' || src[i] === '\t') i++; };
  const skipComment = () => {
    if (src[i] !== '#') return;
    while (i < n && src[i] !== '\n') {
      const c = src.charCodeAt(i);
      if ((c < 0x20 && c !== 9 && !(c === 13 && src[i + 1] === '\n')) || c === 0x7f) fail('注释里含控制字符');
      i++;
    }
  };
  const newline = () => {
    if (src[i] === '\n') { i++; return true; }
    if (src[i] === '\r' && src[i + 1] === '\n') { i += 2; return true; }
    return false;
  };
  const expectEol = () => {
    skipWs(); skipComment();
    if (i < n && !newline()) fail(`行尾多余内容：${JSON.stringify(src.slice(i, i + 16))}`);
  };
  const skipBlank = () => { for (;;) { skipWs(); skipComment(); if (!newline()) return; } };
  const ctrl = (c) => (c < 0x20 && c !== 9) || c === 0x7f;

  function escape() {
    const e = src[i + 1];
    if (e === 'u' || e === 'U' || e === 'x') {
      const len = e === 'u' ? 4 : e === 'U' ? 8 : 2;
      const hex = src.slice(i + 2, i + 2 + len);
      if (!new RegExp(`^[0-9A-Fa-f]{${len}}$`).test(hex)) fail('非法 Unicode 转义');
      const cp = parseInt(hex, 16);
      if (cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) fail('Unicode 转义超出标量值范围');
      i += 2 + len;
      return String.fromCodePoint(cp);
    }
    if (!Object.hasOwn(ESCAPES, e)) fail(`非法转义 \\${e ?? ''}`);
    i += 2;
    return ESCAPES[e];
  }

  function basicString() {
    if (src.startsWith('"""', i)) {
      i += 3;
      newline();
      let out = '';
      for (;;) {
        if (i >= n) fail('多行基本字符串未闭合');
        if (src.startsWith('"""', i)) {
          let q = 3;
          while (src[i + q] === '"' && q < 5) q++;
          out += '"'.repeat(q - 3);
          i += q;
          return out;
        }
        const c = src[i];
        if (c === '\\') {
          let j = i + 1;
          while (src[j] === ' ' || src[j] === '\t') j++;
          if (src[j] === '\n' || (src[j] === '\r' && src[j + 1] === '\n')) {
            i = j;
            while (i < n && /[ \t\r\n]/.test(src[i])) i++;
            continue;
          }
          out += escape();
          continue;
        }
        if (c === '\r' && src[i + 1] === '\n') { out += '\r\n'; i += 2; continue; }
        if (c !== '\n' && ctrl(src.charCodeAt(i))) fail('字符串里含控制字符');
        out += c;
        i++;
      }
    }
    i++;
    let out = '';
    for (;;) {
      if (i >= n || src[i] === '\n') fail('基本字符串未闭合');
      const c = src[i];
      if (c === '"') { i++; return out; }
      if (c === '\\') { out += escape(); continue; }
      if (ctrl(src.charCodeAt(i))) fail('字符串里含控制字符');
      out += c;
      i++;
    }
  }

  function literalString() {
    if (src.startsWith("'''", i)) {
      i += 3;
      newline();
      const start = i;
      for (;;) {
        if (i >= n) fail('多行字面量字符串未闭合');
        if (src.startsWith("'''", i)) {
          let q = 3;
          while (src[i + q] === "'" && q < 5) q++;
          const out = src.slice(start, i) + "'".repeat(q - 3);
          i += q;
          return out;
        }
        const c = src.charCodeAt(i);
        if (c !== 10 && !(c === 13 && src[i + 1] === '\n') && ctrl(c)) fail('字符串里含控制字符');
        i++;
      }
    }
    const start = ++i;
    while (i < n && src[i] !== "'") {
      if (src[i] === '\n' || ctrl(src.charCodeAt(i))) fail('字面量字符串未闭合或含控制字符');
      i++;
    }
    if (i >= n) fail('字面量字符串未闭合');
    return src.slice(start, i++);
  }

  function keyPart() {
    if (src[i] === '"') { if (src.startsWith('"""', i)) fail('键名不能用多行字符串'); return basicString(); }
    if (src[i] === "'") { if (src.startsWith("'''", i)) fail('键名不能用多行字符串'); return literalString(); }
    const start = i;
    while (i < n && BARE_KEY.test(src[i])) i++;
    if (i === start) fail(`缺少键名：${JSON.stringify(src.slice(i, i + 16))}`);
    return src.slice(start, i);
  }

  function key() {
    const parts = [keyPart()];
    for (;;) {
      const save = i;
      skipWs();
      if (src[i] !== '.') { i = save; return parts; }
      if (parts.length >= MAX_TOML_DEPTH) fail(`嵌套深度超过上限 ${MAX_TOML_DEPTH}`);
      i++;
      skipWs();
      parts.push(keyPart());
    }
  }

  function scalar() {
    const start = i;
    while (i < n && /[0-9A-Za-z_:.+-]/.test(src[i])) i++;
    let tok = src.slice(start, i);
    if (DATE_RE.test(tok) && src[i] === ' ' && /^\d{2}:\d{2}/.test(src.slice(i + 1, i + 6))) {
      i++;
      while (i < n && /[0-9A-Za-z_:.+-]/.test(src[i])) i++;
      tok = src.slice(start, i);
    }
    if (tok === 'true') return true;
    if (tok === 'false') return false;
    if (INT_RE.test(tok)) return Number(tok.replaceAll('_', ''));
    if (RADIX_RE.test(tok)) return Number(tok.replaceAll('_', ''));
    if (FLOAT_RE.test(tok)) return Number(tok.replaceAll('_', ''));
    if (SPECIAL_FLOAT_RE.test(tok)) return tok.endsWith('nan') ? NaN : (tok.startsWith('-') ? -Infinity : Infinity);
    if (DATETIME_RE.test(tok)) return tok;
    return fail(`无法识别的值：${JSON.stringify(tok || src.slice(start, start + 16))}`, start);
  }

  function freeze(t) {
    kinds.set(t, 'inline');
    for (const v of Object.values(t)) if (isTable(v)) freeze(v);
  }

  function value(depth = 0) {
    const c = src[i];
    if (c === '"') return basicString();
    if (c === "'") return literalString();
    if (c === '[') {
      if (depth >= MAX_TOML_DEPTH) fail(`嵌套深度超过上限 ${MAX_TOML_DEPTH}`);
      i++;
      const arr = [];
      for (;;) {
        skipBlank();
        if (src[i] === ']') { i++; return arr; }
        if (i >= n) fail('数组未闭合');
        arr.push(value(depth + 1));
        skipBlank();
        if (src[i] === ',') { i++; continue; }
        if (src[i] === ']') { i++; return arr; }
        fail('数组元素之间缺少逗号');
      }
    }
    if (c === '{') {
      if (depth >= MAX_TOML_DEPTH) fail(`嵌套深度超过上限 ${MAX_TOML_DEPTH}`);
      i++;
      const t = newTable('dotted');
      for (;;) {
        skipBlank();
        if (src[i] === '}') { i++; break; }
        if (i >= n) fail('内联表未闭合');
        const ks = key();
        if (depth + ks.length > MAX_TOML_DEPTH) fail(`嵌套深度超过上限 ${MAX_TOML_DEPTH}`);
        skipWs();
        if (src[i] !== '=') fail('内联表键值缺少 =');
        i++;
        skipWs();
        assign(t, ks, value(depth + ks.length));
        skipBlank();
        if (src[i] === ',') { i++; continue; }
        if (src[i] === '}') { i++; break; }
        fail('内联表键值之间缺少逗号');
      }
      freeze(t);
      return t;
    }
    if (i >= n || c === '\n' || c === '\r' || c === '#') fail('缺少值');
    return scalar();
  }

  function assign(table, ks, v) {
    let t = table;
    for (const k of ks.slice(0, -1)) {
      if (!Object.hasOwn(t, k)) { t[k] = newTable('dotted'); t = t[k]; continue; }
      const next = t[k];
      if (!isTable(next) || kinds.get(next) === 'inline' || kinds.get(next) === 'header') fail(`点分键 ${ks.join('.')} 改写了已定义的值或表`);
      t = next;
    }
    const last = ks[ks.length - 1];
    if (Object.hasOwn(t, last)) fail(`重复键：${ks.join('.')}`);
    t[last] = v;
  }

  function header(ks, isArray) {
    let t = root;
    for (const k of ks.slice(0, -1)) {
      if (!Object.hasOwn(t, k)) { t[k] = newTable('implicit'); t = t[k]; continue; }
      let next = t[k];
      if (Array.isArray(next) && tableArrays.has(next)) next = next[next.length - 1];
      if (!isTable(next) || kinds.get(next) === 'inline') fail(`表头 [${ks.join('.')}] 穿过了非表的值`);
      t = next;
    }
    const last = ks[ks.length - 1];
    const existing = Object.hasOwn(t, last) ? t[last] : undefined;
    if (isArray) {
      if (existing === undefined) { const arr = []; tableArrays.add(arr); t[last] = arr; }
      else if (!Array.isArray(existing) || !tableArrays.has(existing)) fail(`[[${ks.join('.')}]] 与已定义的键冲突`);
      const item = newTable('header');
      t[last].push(item);
      return item;
    }
    if (existing === undefined) { t[last] = newTable('header'); return t[last]; }
    if (isTable(existing) && kinds.get(existing) === 'implicit') { kinds.set(existing, 'header'); return existing; }
    return fail(`重复定义表 [${ks.join('.')}]`);
  }

  let current = root;
  while (i < n) {
    skipWs();
    skipComment();
    if (newline()) continue;
    if (i >= n) break;
    if (src[i] === '[') {
      const isArray = src[i + 1] === '[';
      i += isArray ? 2 : 1;
      skipWs();
      const ks = key();
      skipWs();
      if (isArray ? !src.startsWith(']]', i) : src[i] !== ']') fail(`表头未闭合：${ks.join('.')}`);
      i += isArray ? 2 : 1;
      current = header(ks, isArray);
      expectEol();
      continue;
    }
    const ks = key();
    skipWs();
    if (src[i] !== '=') fail(`键 ${ks.join('.')} 后缺少 =`);
    i++;
    skipWs();
    assign(current, ks, value());
    expectEol();
  }
  return root;
}

// ───────────────────────── Cargo.toml 契约 ─────────────────────────

const isRecord = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const DEP_KINDS = [['dependencies', true], ['build-dependencies', true], ['build_dependencies', true], ['dev-dependencies', false], ['dev_dependencies', false]];

/** 归并全部依赖表：顶层与 [target.<cond>.*]（cond 可为带引号的 cfg(...) 或裸目标三元组）；prod=false 只有 dev 依赖。 */
export function collectDependencyTables(doc) {
  const tables = [], problems = [];
  const add = (where, table, prod) => {
    if (table === undefined) return;
    if (!isRecord(table)) { problems.push(`${where} 须为表`); return; }
    tables.push({ where, table, prod });
  };
  for (const [k, prod] of DEP_KINDS) add(k, doc[k], prod);
  if (doc.target !== undefined) {
    if (!isRecord(doc.target)) problems.push('target 须为表');
    else for (const cond of Object.keys(doc.target)) {
      const t = doc.target[cond];
      if (!isRecord(t)) { problems.push(`target.${JSON.stringify(cond)} 须为表`); continue; }
      for (const [k, prod] of DEP_KINDS) add(`target.${JSON.stringify(cond)}.${k}`, t[k], prod);
    }
  }
  return { tables, problems };
}

function depSpec(where, name, spec, problems) {
  if (typeof spec === 'string') return { version: spec };
  if (isRecord(spec)) return spec;
  problems.push(`${where}.${name} 须为版本字符串或表`);
  return null;
}

function checkDefaultFeatures(doc) {
  const features = doc.features;
  if (features === undefined) return { ok: false, detail: '缺少 [features] 与显式 default = []' };
  if (!isRecord(features)) return { ok: false, detail: '[features] 须为表' };
  const defaults = features.default;
  if (defaults === undefined) return { ok: false, detail: '[features] 缺少显式 default = []' };
  if (!Array.isArray(defaults)) return { ok: false, detail: `default features 须为数组，实际：${JSON.stringify(defaults)}` };
  if (defaults.length) return { ok: false, detail: `default features 必须为空数组（纯数据默认构建），实际含：${defaults.map(String).join(', ')}` };
  return { ok: true, detail: 'default = []' };
}

function checkProductionDeps(doc) {
  const { tables, problems } = collectDependencyTables(doc);
  const bad = [];
  const inherited = [];
  for (const { where, table, prod } of tables) {
    for (const name of Object.keys(table)) {
      const spec = depSpec(where, name, table[name], problems);
      if (!spec) continue;
      // workspace 继承把版本、来源与可选性全交给本 crate 之外的 workspace 根解析，本门禁无从判定，一律 Fail-Closed 拒收
      //（只认显式 workspace = false：true 与任何非布尔值都不放行）。
      if (spec.workspace !== undefined && spec.workspace !== false) { inherited.push(`${where}.${name}`); continue; }
      if (!prod) continue;
      const pkg = typeof spec.package === 'string' ? spec.package : name;
      if (!FORBIDDEN_PROD_DEPS.has(normCrate(name)) && !FORBIDDEN_PROD_DEPS.has(normCrate(pkg))) continue;
      if (spec.optional === true) continue;
      bad.push(pkg === name ? `${where}.${name}` : `${where}.${name}（package = "${pkg}"）`);
    }
  }
  if (problems.length || bad.length || inherited.length) {
    return {
      ok: false,
      detail: [...problems,
        ...(bad.length ? [`生产依赖含非可选禁用 crate：${bad.join(', ')}`] : []),
        ...(inherited.length ? [`依赖含 workspace 继承（本 crate 外解析，无法判定来源）：${inherited.join(', ')}`] : []),
      ].join('；'),
    };
  }
  return { ok: true, detail: '生产依赖未含非可选 rquickjs / base64 / web-time，且无 workspace 继承依赖' };
}

/** path 依赖的跨平台逃逸判定：返回违规原因，合规返回 null。 */
export function pathEscape(p) {
  if (typeof p !== 'string' || !p) return 'path 须为非空字符串';
  if (p.includes('\0')) return '含空字节';
  if (/^[\\/]{2}/.test(p)) return 'UNC 路径';
  if (/^[A-Za-z]:/.test(p)) return 'Windows 盘符路径';
  if (p.startsWith('/') || p.startsWith('\\')) return '绝对路径';
  if (p.startsWith('~')) return '主目录路径';
  if (p.split(/[\\/]+/).includes('..')) return '.. 父目录逃逸';
  return null;
}

function checkPathDeps(doc, crateDir = null) {
  const { tables, problems } = collectDependencyTables(doc);
  const entries = tables.map(({ where, table }) => ({ where, table }));
  if (doc.patch !== undefined && !isRecord(doc.patch)) problems.push('patch 须为表');
  else if (isRecord(doc.patch)) for (const reg of Object.keys(doc.patch)) entries.push({ where: `patch.${JSON.stringify(reg)}`, table: doc.patch[reg] });
  if (doc.replace !== undefined) entries.push({ where: 'replace', table: doc.replace });
  let realCrate = null;
  if (crateDir) { try { realCrate = fs.realpathSync(crateDir); } catch { /* 仓目录未落盘时仅词法校验 */ } }
  const bad = [];
  const inherited = [];
  for (const { where, table } of entries) {
    if (!isRecord(table)) { problems.push(`${where} 须为表`); continue; }
    for (const name of Object.keys(table)) {
      const spec = depSpec(where, name, table[name], problems);
      if (!spec) continue;
      // workspace 继承的依赖由 crate 外的 workspace 根解析，path / 来源都不可判定：Fail-Closed 拒收，不做词法放行
      //（只认显式 workspace = false：true 与任何非布尔值都不放行）。
      if (spec.workspace !== undefined && spec.workspace !== false) { inherited.push(`${where}.${name}`); continue; }
      if (spec.path === undefined) continue;
      let why = pathEscape(spec.path);
      if (!why && realCrate) {
        try {
          const rel = path.relative(realCrate, fs.realpathSync(path.resolve(realCrate, spec.path)));
          if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) why = '符号链接逃出 crate';
        } catch { /* 目标尚未落盘 */ }
      }
      if (why) bad.push(`${where}.${name}.path = ${String(spec.path)}（${why}）`);
    }
  }
  if (problems.length || bad.length || inherited.length) {
    return {
      ok: false,
      detail: [...problems,
        ...(bad.length ? [`发现仓外/绝对 path 依赖：${bad.join(', ')}`] : []),
        ...(inherited.length ? [`依赖含 workspace 继承（path 由 crate 外的 workspace 根决定，无法判定）：${inherited.join(', ')}`] : []),
      ].join('；'),
    };
  }
  return { ok: true, detail: 'path 依赖均在 crate 内，且无 workspace 继承依赖' };
}

// ───────────────────────── Rust 源码：非测试 unwrap 调用（对齐 src/unwrap_guard.rs） ─────────────────────────

const isIdent = (c) => c !== undefined && /[A-Za-z0-9_]/.test(c);

/** 把注释（含嵌套块注释）、字符串、raw string 与字符字面量换成空格，换行保留（长度不变、行号不变）。 */
export function blankRustLiterals(src) {
  const n = src.length;
  const ranges = [];
  let i = 0;
  while (i < n) {
    const c = src[i], d = src[i + 1];
    let end = -1;
    if (c === '/' && d === '/') {
      end = src.indexOf('\n', i);
      if (end < 0) end = n;
    } else if (c === '/' && d === '*') {
      let depth = 1, k = i + 2;
      while (k < n && depth > 0) {
        if (src[k] === '/' && src[k + 1] === '*') { depth++; k += 2; } else if (src[k] === '*' && src[k + 1] === '/') { depth--; k += 2; } else k++;
      }
      end = k;
    } else if (c === 'r' && (d === '"' || d === '#') && (!isIdent(src[i - 1]) || (/[bc]/.test(src[i - 1]) && !isIdent(src[i - 2])))) {
      let j = i + 1;
      while (src[j] === '#') j++;
      if (src[j] === '"') {
        const term = `"${'#'.repeat(j - i - 1)}`;
        const at = src.indexOf(term, j + 1);
        end = at < 0 ? n : at + term.length;
      }
    } else if (c === '"') {
      let j = i + 1;
      while (j < n && src[j] !== '"') j += src[j] === '\\' ? 2 : 1;
      end = Math.min(j + 1, n);
    } else if (c === "'") {
      if (d === '\\') {
        let j = i + 3; // 跳过 '\ 与被转义的那一个字符（'\'' 与 '\\' 都在这里吃掉）
        while (j < n && src[j] !== "'" && src[j] !== '\n') j++;
        if (src[j] === "'") end = j + 1;
      } else if (d !== undefined && d !== '\n') {
        const len = src.codePointAt(i + 1) > 0xffff ? 2 : 1;
        if (src[i + 1 + len] === "'") end = i + 2 + len; // 否则是生命周期或循环标签，撇号原样留下
      }
    }
    if (end > i) { ranges.push([i, end]); i = end; } else i++;
  }
  let out = '', last = 0;
  for (const [a, b] of ranges) { out += src.slice(last, a) + src.slice(a, b).replace(/[^\n]/g, ' '); last = b; }
  return out + src.slice(last);
}

const UFCS_QUAL_RE = /^(?:::\s*)?(?:[A-Za-z_][A-Za-z0-9_]*\s*::\s*)*(?:Option|Result)(?![A-Za-z0-9_])\s*(?:<[\s\S]*>)?$/;
const turbofishAt = (s, i) => { let k = i - 1; while (k > 0 && /\s/.test(s[k])) k--; return s[k] === ':' && s[k - 1] === ':'; };

function isUfcsUnwrap(s, i) {
  let b = i - 1;
  while (b >= 0 && /\s/.test(s[b])) b--;
  if (s[b] !== ':' || s[b - 1] !== ':') return false;
  for (b -= 2; b >= 0 && /\s/.test(s[b]);) b--;
  if (b < 0) return false;
  if (s[b] === '>') {
    let ang = 1, k = b - 1;
    while (k >= 0 && ang > 0 && b - k < 512) {
      if (s[k] === '>' && s[k - 1] === '-') { k -= 2; continue; }
      if (s[k] === '>') ang++; else if (s[k] === '<') ang--;
      k--;
    }
    if (ang !== 0) return false;
    let p = k;
    while (p >= 0 && /\s/.test(s[p])) p--;
    if (s[p] === ':' && s[p - 1] === ':') { for (b = p - 2; b >= 0 && /\s/.test(s[b]);) b--; }
    else { const inner = s.slice(k + 2, b).trim(); return !/\bas\b/.test(inner) && UFCS_QUAL_RE.test(inner); }
  }
  const end = b + 1;
  while (b >= 0 && isIdent(s[b])) b--;
  return s.slice(b + 1, end) === 'Option' || s.slice(b + 1, end) === 'Result';
}

/** 返回非测试代码里 unwrap 调用的 { line, snippet }：`.unwrap(`（点、名字、括号间可有空白与换行）与 Option:: / Result:: 的 UFCS 调用。 */
export function findUnwraps(srcText) {
  const s = blankRustLiterals(srcText);
  const lineOf = lineIndex(srcText);
  const lines = srcText.split('\n');
  const problems = [];
  const testScopes = []; // 测试作用域所在的大括号深度
  const pushScope = (d) => { if (testScopes[testScopes.length - 1] !== d) testScopes.push(d); };
  let depth = 0, paren = 0, angle = 0;
  let pending = null; // #[cfg(test)] / #[test] 之后、条目结束（{…}、; 或 ,）之前
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '#' && (s[i + 1] === '[' || (s[i + 1] === '!' && s[i + 2] === '['))) {
      let k = s.indexOf('[', i) + 1, bd = 1;
      while (k < s.length && bd > 0) { if (s[k] === '[') bd++; else if (s[k] === ']') bd--; k++; }
      const attr = s.slice(i, k).replace(/\s+/g, '');
      if (attr === '#![cfg(test)]') pushScope(depth);
      else if (attr === '#[cfg(test)]' || attr === '#[test]') { pending = { paren, depth, value: false, stmt: false }; angle = 0; }
      i = k - 1;
      continue;
    }
    if (ch === '(' || ch === '[') { paren++; continue; }
    if (ch === ')' || ch === ']') { paren--; continue; }
    if (pending && depth === pending.depth && paren === pending.paren) {
      if (ch === ';') { pending = null; angle = 0; continue; }
      // 类型 / 泛型参数里 < > 计作尖括号；值表达式（= 之后、if 守卫、=> 分支体）里只认 turbofish ::< 或已入泛型 angle > 0。
      if (ch === '<') {
        if (s[i + 1] === '=' || (pending.value && angle === 0 && s[i + 1] === '<')) { i++; continue; }
        if (!pending.value || angle > 0 || turbofishAt(s, i)) angle++;
        continue;
      }
      if (ch === '>') {
        if (s[i - 1] === '-') continue;
        if (s[i + 1] === '=' && angle === 0) { i++; continue; }
        if (angle > 0) angle--;
        continue;
      }
      if (ch === '=') {
        if (s[i + 1] === '=') { i++; continue; }
        if (s[i + 1] === '>') { if (angle === 0) pending.value = true; i++; continue; }
        if (angle === 0 && s[i - 1] !== '!') { if (!pending.value) pending.stmt = true; pending.value = true; }
        continue;
      }
      if (angle === 0 && ((s.startsWith('if', i) && !isIdent(s[i + 2])) || (s.startsWith('while', i) && !isIdent(s[i + 5])) || (s.startsWith('match', i) && !isIdent(s[i + 5]))) && !isIdent(s[i - 1])) { pending.value = true; i += ch === 'i' ? 1 : 4; continue; }
      if (ch === ',' && angle === 0) { pending = null; continue; }
    }
    if (ch === '{') {
      depth++;
      if (pending && !pending.stmt && angle === 0 && depth - 1 === pending.depth && paren === pending.paren) { pushScope(depth); pending = null; }
      continue;
    }
    if (ch === '}') {
      while (testScopes.length && testScopes[testScopes.length - 1] >= depth) testScopes.pop();
      depth--;
      if (pending && depth < pending.depth) { pending = null; angle = 0; }
      continue;
    }
    if (ch !== 'u' || !s.startsWith('unwrap', i) || isIdent(s[i - 1]) || isIdent(s[i + 6])) continue;
    let j = i + 6;
    while (j < s.length && /\s/.test(s[j])) j++;
    if (s[j] !== '(') continue;
    let b = i - 1;
    while (b >= 0 && /\s/.test(s[b])) b--;
    const dotCall = s[b] === '.' && s[b - 1] !== '.';
    if (!dotCall && !isUfcsUnwrap(s, i)) continue;
    if (testScopes.length || pending) continue;
    const line = lineOf(i);
    problems.push({ line, snippet: lines[line - 1].trim() });
  }
  return problems;
}

function checkSourceUnwraps(srcDir) {
  if (!fs.existsSync(srcDir)) return { ok: false, detail: `src 目录不存在：${srcDir}` };
  const files = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(p);
      else if (entry.isFile() && entry.name.endsWith('.rs')) files.push(p);
    }
  };
  try { walk(srcDir); } catch (e) { return { ok: false, detail: `读取 src 目录失败：${e.message}` }; }
  if (!files.length) return { ok: false, detail: `src 目录不含任何 .rs 源文件：${srcDir}` };
  const problems = [];
  for (const file of files.sort()) {
    const rel = path.relative(srcDir, file).split(path.sep).join('/');
    let src;
    try { src = fs.readFileSync(file, 'utf8'); } catch (e) { return { ok: false, detail: `读取源文件 ${rel} 失败：${e.message}` }; }
    for (const u of findUnwraps(src)) problems.push(`${rel}:${u.line}: ${u.snippet}`);
  }
  if (problems.length) return { ok: false, detail: `非测试 .unwrap()：${problems.join(', ')}` };
  return { ok: true, detail: `扫描 ${files.length} 个 .rs 源文件，无非测试 .unwrap()` };
}

/** 整包检查：任何失败（含 Cargo.toml 缺失、读不出、TOML 语法错）都返回结构化 { ok: false, errors }，不抛异常。 */
export function checkCoreRenderSplit(cargoPath, srcDir) {
  const errors = [];
  const checks = {};
  let doc = null;
  let text = null;
  try { text = fs.readFileSync(cargoPath, 'utf8'); } catch (e) {
    checks.manifest = { ok: false, detail: e.code === 'ENOENT' ? `Cargo.toml 不存在：${cargoPath}` : `读不出 Cargo.toml：${e.message}` };
  }
  if (text !== null) {
    try {
      doc = parseToml(text);
      const name = isRecord(doc.package) ? doc.package.name : undefined;
      checks.manifest = typeof name === 'string' && name ? { ok: true, detail: `crate ${name}` } : { ok: false, detail: '[package].name 缺失' };
    } catch (e) {
      checks.manifest = { ok: false, detail: e instanceof TomlError ? e.message : `解析失败：${e.message}` };
    }
  }
  if (doc) {
    checks.defaultFeatures = checkDefaultFeatures(doc);
    checks.productionDeps = checkProductionDeps(doc);
    checks.pathDeps = checkPathDeps(doc, path.dirname(cargoPath));
  }
  checks.unwraps = checkSourceUnwraps(srcDir);
  for (const [name, result] of Object.entries(checks)) if (!result.ok) errors.push(`${name}: ${result.detail}`);
  return {
    ok: errors.length === 0,
    crate: doc && isRecord(doc.package) && typeof doc.package.name === 'string' ? doc.package.name : null,
    cratePath: cargoPath,
    srcDir,
    checks,
    errors,
  };
}

function main(argv) {
  const json = argv.includes('--json');
  const rootAt = argv.indexOf('--root');
  if (rootAt >= 0 && (!argv[rootAt + 1] || argv[rootAt + 1].startsWith('--'))) {
    process.stderr.write('用法：node tools/release/check-core-render-split.mjs [--json] [--root <仓库根>]\n');
    process.exitCode = 2;
    return;
  }
  const repo = rootAt >= 0 ? path.resolve(argv[rootAt + 1]) : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
  const crate = path.join(repo, ...CRATE_REL);
  const result = checkCoreRenderSplit(path.join(crate, 'Cargo.toml'), path.join(crate, 'src'));
  if (json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    for (const error of result.errors) process.stdout.write(`FAIL  ${error}\n`);
    for (const [name, r] of Object.entries(result.checks)) if (r.ok) process.stdout.write(`OK    ${name}: ${r.detail}\n`);
    process.stdout.write(result.ok ? `core-render 拆仓边界检查通过（crate ${result.crate}）。\n` : 'core-render 拆仓边界检查未通过。\n');
  }
  if (!result.ok) process.exitCode = 1;
}

const real = (p) => { try { return (fs.realpathSync.native ?? fs.realpathSync)(p); } catch { return path.resolve(p); } };
if (process.argv[1]) {
  const a = real(path.resolve(process.argv[1])), b = real(fileURLToPath(import.meta.url));
  if (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b) main(process.argv.slice(2));
}
