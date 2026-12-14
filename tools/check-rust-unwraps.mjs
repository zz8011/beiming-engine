#!/usr/bin/env node
// 北冥仓库 · 统一口径 Rust 生产代码 .unwrap() 扫描器（零外部依赖、词法 + 花括号深度感知）：
// 扫描 packages/forma 与 beiming/sources/core/path/src 的 Rust 源码，严格跳过：
//   - tests/、benches/、examples/、target/、research/ 目录；
//   - // 行注释、可嵌套 /* ... */ 块注释、普通字符串、原始字符串 r"..."/r#"..."#/br#"..."#、字符字面量（保留生命周期 'a）；
//   - #[cfg(test)] 及其复合条件 #[cfg(all(..., test, ...))] 修饰的整个 mod/fn/impl/item 块；
// 精确计数生产代码中的 .unwrap() 调用（不误伤 .unwrap_or / .unwrap_or_else / .unwrap_or_default / .unwrap_err）。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CliError, defineCommand, EXIT, isMain, runCli } from '../core/foundation/cli.mjs';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DEFAULT_ROOTS = Object.freeze(['packages/forma', 'beiming/sources/core/path/src']);
const SKIP_DIRS = new Set(['tests', 'benches', 'examples', 'target', 'research', 'node_modules', '.git']);

const toPosix = rel => rel.split(path.sep).join('/');

function isIdentStart(ch) {
  return (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch === '_';
}

function isIdentPart(ch) {
  return isIdentStart(ch) || (ch >= '0' && ch <= '9');
}

/**
 * 词法扫描单个 Rust 文件，剥离注释、字符串与字符字面量，输出带行号的精简 token 流。
 * 保留生命周期标记（如 'a、'static），不将其误判为字符字面量。
 */
export function tokenizeRust(source) {
  const tokens = [];
  const n = source.length;
  const identifier = /(?:r#)?[_\p{XID_Start}]\p{XID_Continue}*/uy;
  let i = 0;
  let line = 1;

  while (i < n) {
    const ch = source[i];

    // 空白与换行
    if (ch === '\n') { line += 1; i += 1; continue; }
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\f') { i += 1; continue; }

    // 行注释 //
    if (ch === '/' && source[i + 1] === '/') {
      i += 2;
      while (i < n && source[i] !== '\n') i += 1;
      continue;
    }

    // 块注释 /* ... */（Rust 支持嵌套）
    if (ch === '/' && source[i + 1] === '*') {
      let depth = 1;
      i += 2;
      while (i < n && depth > 0) {
        if (source[i] === '\n') { line += 1; i += 1; }
        else if (source[i] === '/' && source[i + 1] === '*') { depth += 1; i += 2; }
        else if (source[i] === '*' && source[i + 1] === '/') { depth -= 1; i += 2; }
        else { i += 1; }
      }
      continue;
    }

    // 原始字符串 r"..." / r#"..."# / br"..." / br#"..."# / cr"..." / cr#"..."#
    const isRawPrefix = (ch === 'r' && (source[i + 1] === '"' || source[i + 1] === '#'))
      || ((ch === 'b' || ch === 'c') && source[i + 1] === 'r' && (source[i + 2] === '"' || source[i + 2] === '#'));
    if (isRawPrefix) {
      let j = ch === 'r' ? i + 1 : i + 2;
      let hashes = 0;
      while (j < n && source[j] === '#') { hashes += 1; j += 1; }
      if (source[j] === '"') {
        const startLine = line;
        i = j + 1;
        while (i < n) {
          if (source[i] === '\n') { line += 1; i += 1; continue; }
          if (source[i] === '"') {
            let k = 0;
            while (k < hashes && source[i + 1 + k] === '#') k += 1;
            if (k === hashes) { i += 1 + hashes; break; }
          }
          i += 1;
        }
        tokens.push({ kind: 'str', value: '""', line: startLine });
        continue;
      }
    }

    // 字节字符串 b"..." / C 字符串 c"..." / 普通字符串 "..."
    if (ch === '"' || ((ch === 'b' || ch === 'c') && source[i + 1] === '"')) {
      const startLine = line;
      i = ch === '"' ? i + 1 : i + 2;
      while (i < n) {
        if (source[i] === '\\') {
          if (source[i + 1] === '\n') line += 1;
          i += 2;
          continue;
        }
        if (source[i] === '\n') { line += 1; i += 1; continue; }
        if (source[i] === '"') { i += 1; break; }
        i += 1;
      }
      tokens.push({ kind: 'str', value: '""', line: startLine });
      continue;
    }

    // 字节字符字面量 b'x' / b'\n'
    if (ch === 'b' && source[i + 1] === "'") {
      const startLine = line;
      i += 2;
      if (source[i] === '\\') i += 2;
      while (i < n && source[i] !== "'" && source[i] !== '\n') i += 1;
      if (source[i] === "'") i += 1;
      tokens.push({ kind: 'char', value: "''", line: startLine });
      continue;
    }

    // 字符字面量 vs 生命周期 'a / 'static
    if (ch === "'") {
      const startLine = line;
      if (source[i + 1] === '\\') {
        // 与上方 b'\'' 对齐：整体跳过 '、\ 与被转义字符三码元，避免把被转义的 ' 当作闭合符而遗留孤立 '。
        i = Math.min(n, i + 3);
        while (i < n && source[i] !== "'" && source[i] !== '\n') i += 1;
        if (source[i] === "'") i += 1;
        tokens.push({ kind: 'char', value: "''", line: startLine });
        continue;
      }
      // 非 BMP 字符（如 '😀'）占 2 个 UTF-16 码元：按码点长度定位闭合 '
      const cpLen = (source.codePointAt(i + 1) ?? 0) > 0xffff ? 2 : 1;
      if (i + 1 + cpLen < n && source[i + 1 + cpLen] === "'" && source[i + 1] !== '\n') {
        i += 2 + cpLen;
        tokens.push({ kind: 'char', value: "''", line: startLine });
        continue;
      }
      // 否则视为生命周期前缀 'ident
      i += 1;
      identifier.lastIndex = i;
      const lifetime = identifier.exec(source);
      if (lifetime) {
        i = identifier.lastIndex;
        tokens.push({ kind: 'lifetime', value: `'${lifetime[0]}`, line: startLine });
      } else {
        tokens.push({ kind: 'sym', value: "'", line: startLine });
      }
      continue;
    }

    // 标识符 / 原始标识符 r#ident
    identifier.lastIndex = i;
    const ident = identifier.exec(source);
    if (ident) {
      i = identifier.lastIndex;
      const name = ident[0];
      tokens.push(name.startsWith('r#') ? { kind: 'ident', value: name.slice(2), raw: true, line } : { kind: 'ident', value: name, line });
      continue;
    }

    // 数字
    if (ch >= '0' && ch <= '9') {
      const startLine = line;
      const start = i;
      while (i < n && (isIdentPart(source[i]) || (source[i] === '.' && source[i + 1] !== '.' && !isIdentStart(source[i + 1] ?? '')))) {
        i += 1;
      }
      tokens.push({ kind: 'num', value: source.slice(start, i), line: startLine });
      continue;
    }

    // 单字符符号
    tokens.push({ kind: 'sym', value: ch, line });
    i += 1;
  }

  return tokens;
}

function isTestCfgAttr(tokens, hashIndex) {
  // 匹配「可证为 test-only」的 #[cfg(...)]（如 #[cfg(test)]、#[cfg(all(..., test, ...))]）以及独立 #[test] / #[*::test]；
  // #[cfg(any(test, ...))]、#[cfg(not(test))] 等并非 test-only，绝不跳过。
  let idx = hashIndex + 1;
  const isInner = tokens[idx]?.value === '!';
  if (isInner) idx += 1;
  if (tokens[idx]?.value !== '[') return { isAttr: false, isTest: false, end: hashIndex };
  const closeBracket = findBalanced(tokens, idx, '[', ']');
  if (closeBracket === -1) return { isAttr: true, isTest: false, end: hashIndex };

  const inner = tokens.slice(idx + 1, closeBracket);
  if (!isInner && inner.length === 1 && inner[0]?.kind === 'ident' && inner[0].value === 'test') {
    return { isAttr: true, isTest: true, end: closeBracket };
  }
  if (!isInner && inner.length >= 3 && inner[inner.length - 1]?.kind === 'ident' && inner[inner.length - 1].value === 'test'
    && inner[inner.length - 2]?.value === ':' && inner[inner.length - 3]?.value === ':') {
    return { isAttr: true, isTest: true, end: closeBracket };
  }
  if (inner[0]?.kind === 'ident' && inner[0].value === 'cfg' && inner[1]?.value === '(') {
    const parenClose = findBalanced(inner, 1, '(', ')');
    const expr = inner.slice(2, parenClose === -1 ? inner.length : parenClose);
    if (isProvablyTestOnly(expr)) {
      return { isAttr: true, isTest: true, end: closeBracket };
    }
  }
  return { isAttr: true, isTest: false, end: closeBracket };
}

// all 中任一条件、any 中全部条件可证为 test-only 时才能排除该项。
function isProvablyTestOnly(expr) {
  const r = parseCfgPredicate(expr, 0);
  return r.ok && r.end === expr.length && r.testOnly;
}

function parseCfgPredicate(tokens, start) {
  const first = tokens[start];
  if (!first || first.kind !== 'ident') return { ok: false, end: start, testOnly: false };

  // key = "value" 谓词（如 feature = "x" / target_os = "linux"）：不可证为 test-only
  if (tokens[start + 1]?.value === '=') {
    const end = start + 2 < tokens.length ? start + 3 : start + 2;
    return { ok: true, end, testOnly: false };
  }

  // 函数式谓词 all(...) / any(...) / not(...) / 其它未知
  if (tokens[start + 1]?.value === '(') {
    const close = findBalanced(tokens, start + 1, '(', ')');
    if (close === -1) return { ok: false, end: start, testOnly: false };
    const name = first.value;
    const args = splitTopLevelArgs(tokens, start + 2, close);
    if (name === 'all') {
      for (const [as, ae] of args) {
        const sub = parseCfgPredicate(tokens, as);
        if (sub.ok && sub.end === ae && sub.testOnly) return { ok: true, end: close + 1, testOnly: true };
      }
      return { ok: true, end: close + 1, testOnly: false };
    }
    if (name === 'any') {
      const testOnly = args.length > 0 && args.every(([as, ae]) => {
        const sub = parseCfgPredicate(tokens, as);
        return sub.ok && sub.end === ae && sub.testOnly;
      });
      return { ok: true, end: close + 1, testOnly };
    }
    return { ok: true, end: close + 1, testOnly: false };
  }

  // 裸标识符：只有 test 可证
  return { ok: true, end: start + 1, testOnly: first.value === 'test' };
}

/** 按顶层逗号切分谓词参数（只在括号/方括号/花括号深度为 0 的逗号处切分）。 */
function splitTopLevelArgs(tokens, start, end) {
  const args = [];
  let depth = 0;
  let cur = start;
  for (let i = start; i < end; i += 1) {
    const v = tokens[i].value;
    if (v === '(' || v === '[' || v === '{') depth += 1;
    else if (v === ')' || v === ']' || v === '}') depth -= 1;
    else if (v === ',' && depth === 0) { args.push([cur, i]); cur = i + 1; }
  }
  if (cur < end) args.push([cur, end]);
  return args;
}

function findBalanced(tokens, openIndex, openSym, closeSym) {
  if (tokens[openIndex]?.value !== openSym) return -1;
  let depth = 0;
  for (let i = openIndex; i < tokens.length; i += 1) {
    if (tokens[i].value === openSym) depth += 1;
    else if (tokens[i].value === closeSym) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

const ITEM_START = new Set(['unsafe', 'extern', 'const', 'static', 'fn', 'mod', 'struct', 'enum', 'trait', 'type', 'impl', 'use']);
const BLOCK_EXPR_START = new Set(['if', 'match', 'while', 'for', 'loop', 'unsafe', 'async', 'const']);
const GROUP_END = new Map([['(', ')'], ['[', ']'], ['{', '}']]);

function keywordOf(token) {
  return token?.kind === 'ident' && !token.raw ? token.value : undefined;
}

// 在当前分支的顶层分隔符之前查找 =>，忽略嵌套组。
function hasArmArrow(tokens, i) {
  let angles = 0;
  for (; i < tokens.length; i += 1) {
    const val = tokens[i].value;
    if (val === '=' && tokens[i + 1]?.value === '>') return true;
    if ([';', '}', ')', ']'].includes(val) || (val === ',' && !angles)) break;
    if (val === '<' && (angles || (tokens[i - 1]?.value === ':' && tokens[i - 2]?.value === ':'))) angles++;
    if (val === '>' && angles && tokens[i - 1]?.value !== '-') angles--;
    if (GROUP_END.has(val)) {
      i = findBalanced(tokens, i, val, GROUP_END.get(val));
      if (i < 0) break;
    }
  }
  return false;
}

function startsItem(tokens, head) {
  let i = head;
  if (keywordOf(tokens[i]) === 'async') i++;
  if (keywordOf(tokens[i]) === 'unsafe') i++;
  if (keywordOf(tokens[i]) === 'extern') {
    i++;
    if (tokens[i]?.kind === 'str') i++;
  }
  if (keywordOf(tokens[i]) === 'fn') return tokens[i + 1]?.kind === 'ident';
  const first = keywordOf(tokens[head]);
  return first !== 'async' && ITEM_START.has(first) && tokens[head + 1]?.value !== '{';
}

function skipTestItem(tokens, start) {
  let head = start;
  if (keywordOf(tokens[head]) === 'pub') {
    head += 1;
    if (tokens[head]?.value === '(') head = findBalanced(tokens, head, '(', ')') + 1;
  }
  const item = startsItem(tokens, head);
  let angleDepth = 0;
  let pattern = !item && tokens[start]?.value !== '{' && !BLOCK_EXPR_START.has(keywordOf(tokens[start]));
  for (let i = start; i < tokens.length; i += 1) {
    const val = tokens[i].value;
    if (['}', ')', ']'].includes(val)) return i;
    if (val === ';' || (val === ',' && !item && !angleDepth)) return i + 1;
    if (val === '=' && tokens[i + 1]?.value === '>') pattern = false;
    if (GROUP_END.has(val)) {
      const close = findBalanced(tokens, i, val, GROUP_END.get(val));
      if (close < 0) return i + 1;
      const next = tokens[close + 1]?.value;
      if (val === '{' && !angleDepth) {
        const structPattern = pattern && i > start && (tokens[i - 1].kind === 'ident' || tokens[i - 1].value === '>');
        const continues = structPattern && (next === '=' || next === '|' || keywordOf(tokens[close + 1]) === 'if') && hasArmArrow(tokens, close + 1);
        if (!continues) return close + 1;
      }
      i = close;
    } else if (val === '<') {
      if (tokens[i + 1]?.value === '=' || (tokens[i + 1]?.value === '<' && tokens[i - 1]?.kind === 'num')) i += 1;
      else if (item || angleDepth || tokens[i - 1]?.value === ':') angleDepth += 1;
    } else if (val === '>' && angleDepth && tokens[i - 1]?.value !== '-') angleDepth -= 1;
  }
  return tokens.length;
}

const BEFORE_NEGATION = new Set(['if', 'while', 'match', 'return', 'yield', 'in', 'break', 'as']);

function startsMacroGroup(tokens, open) {
  if (tokens[open - 1]?.value === '!') {
    const name = tokens[open - 2];
    return name?.kind === 'ident' && !BEFORE_NEGATION.has(keywordOf(name));
  }
  return tokens[open - 1]?.kind === 'ident' && tokens[open - 2]?.value === '!' && keywordOf(tokens[open - 3]) === 'macro_rules';
}

/** 统计单个 Rust 文件中位于生产作用域的 .unwrap() 行号。 */
export function findProductionUnwrapsInSource(source) {
  const tokens = tokenizeRust(source);
  const hits = [];
  const scopes = [{ open: -1, close: null, inMacro: false, acceptsInner: true }];
  for (let i = 0; i < tokens.length;) {
    const val = tokens[i].value;
    const scope = scopes.at(-1);
    if (val === '#') {
      const attr = isTestCfgAttr(tokens, i);
      if (attr.isAttr) {
        const isInner = tokens[i + 1]?.value === '!';
        const active = attr.isTest && (!isInner || scope.acceptsInner);
        if (!isInner) scope.acceptsInner = false;
        i = Math.max(i + 1, attr.end + 1);
        if (!active) continue;
        if (isInner) {
          // 连续内属性仅在文件或非宏花括号的开头生效，作用域止于配对的闭括号。
          if (scope.open < 0) break;
          const close = findBalanced(tokens, scope.open, '{', '}');
          if (close < 0) break;
          scopes.pop();
          i = close + 1;
        } else {
          while (tokens[i]?.value === '#' && tokens[i + 1]?.value === '[') {
            const close = findBalanced(tokens, i + 1, '[', ']');
            if (close < 0) break;
            i = close + 1;
          }
          i = skipTestItem(tokens, i);
        }
        continue;
      }
    }
    scope.acceptsInner = false;
    if (GROUP_END.has(val)) {
      // vec! 的参数按表达式解析，其他宏可把嵌套花括号作为任意 token 树。
      const vecArgs = tokens[i - 1]?.value === '!' && tokens[i - 2]?.value === 'vec';
      const macro = startsMacroGroup(tokens, i);
      const inMacro = scope.inMacro || (macro && !vecArgs);
      scopes.push({ open: i, close: GROUP_END.get(val), inMacro, acceptsInner: val === '{' && !macro && !inMacro });
    } else if (val === scope.close) scopes.pop();
    if (val === '.' && tokens[i + 1]?.value === 'unwrap' && tokens[i + 2]?.value === '(') hits.push({ line: tokens[i + 1].line });
    i += 1;
  }
  return hits;
}

function collectRustFiles(absRoot, scanRootRel) {
  const absStart = path.join(absRoot, scanRootRel);
  const files = [];
  if (!fs.existsSync(absStart)) {
    throw new CliError('usage.bad-root', `扫描目录不存在：${scanRootRel}`, `确认 --roots 里的目录在仓库内存在，当前根目录：${absRoot}`);
  }
  if (!fs.statSync(absStart).isDirectory()) {
    throw new CliError('usage.bad-root', `扫描路径不是目录：${scanRootRel}`, '确认 --roots 只包含目录，不要指向文件');
  }

  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name) && !entry.name.startsWith('.')) walk(full);
      } else if (entry.isFile() && entry.name.endsWith('.rs')) {
        files.push(toPosix(path.relative(absRoot, full)));
      }
    }
  };
  walk(absStart);
  return files.sort();
}

function crateLabelFor(relPath) {
  const formaCrate = /^packages\/forma\/crates\/([^/]+)\//.exec(relPath);
  if (formaCrate) return `packages/forma/crates/${formaCrate[1]}`;
  if (relPath.startsWith('packages/forma/')) return 'packages/forma';
  if (relPath.startsWith('beiming/sources/core/path/src/')) return 'beiming/sources/core/path';
  const parts = relPath.split('/');
  return parts.slice(0, Math.min(2, parts.length - 1)).join('/') || '.';
}

export function scanRustUnwraps({ root = ROOT, roots = DEFAULT_ROOTS, baseline = null, zero = false } = {}) {
  const absRoot = path.resolve(root);
  if (!fs.existsSync(absRoot)) {
    throw new CliError('usage.bad-root', `仓库根目录不存在：${absRoot}`, '确认 --root 指向真实仓库根，或省略 --root 使用当前仓库');
  }
  if (!fs.statSync(absRoot).isDirectory()) {
    throw new CliError('usage.bad-root', `仓库根不是目录：${absRoot}`, '确认 --root 指向目录而非文件');
  }

  const byFile = {};
  const byCrate = {};
  let totalFiles = 0;
  let totalUnwraps = 0;

  for (const scanRoot of roots) {
    for (const rel of collectRustFiles(absRoot, scanRoot)) {
      totalFiles += 1;
      const source = fs.readFileSync(path.join(absRoot, rel), 'utf8');
      const hits = findProductionUnwrapsInSource(source);
      const crate = crateLabelFor(rel);
      if (!(crate in byCrate)) byCrate[crate] = { files: 0, unwraps: 0 };
      byCrate[crate].files += 1;
      if (hits.length > 0) {
        byFile[rel] = { count: hits.length, lines: hits.map(h => h.line) };
        byCrate[crate].unwraps += hits.length;
        totalUnwraps += hits.length;
      }
    }
  }

  const violations = [];
  if (zero && totalUnwraps > 0) {
    for (const [file, info] of Object.entries(byFile)) {
      violations.push({
        kind: 'nonzero-unwrap',
        file,
        actual: info.count,
        allowed: 0,
        lines: info.lines,
        message: `${file} 存在 ${info.count} 处生产 .unwrap()（行：${info.lines.join(', ')}）`,
      });
    }
  }

  if (baseline != null) {
    if (typeof baseline !== 'object' || Array.isArray(baseline)) {
      throw new CliError('usage.bad-baseline', '--baseline 内容须为对象（{ files: { 文件: 非负整数 } }）', '例：{ "files": { "packages/forma/crates/demo/src/lib.rs": 3 } }');
    }
    const allowedMap = baseline.files && typeof baseline.files === 'object' && !Array.isArray(baseline.files) ? baseline.files : baseline;
    if (typeof allowedMap !== 'object' || Array.isArray(allowedMap)) {
      throw new CliError('usage.bad-baseline', '--baseline 的 files 字段须为对象（{ 文件: 非负整数 }）', '例：{ "files": { "packages/forma/crates/demo/src/lib.rs": 3 } }');
    }
    for (const [file, allowed] of Object.entries(allowedMap)) {
      if (!Number.isInteger(allowed) || allowed < 0) {
        throw new CliError('usage.bad-baseline', `--baseline 条目「${file}」须为有限非负整数，收到 ${JSON.stringify(allowed)}`, '基线值只能是 0、1、2 等整数，不要用字符串、小数、负数、NaN 或对象');
      }
    }
    for (const [file, info] of Object.entries(byFile)) {
      const allowed = Object.hasOwn(allowedMap, file) ? allowedMap[file] : 0;
      if (info.count > allowed) {
        violations.push({
          kind: 'baseline-exceeded',
          file,
          actual: info.count,
          allowed,
          lines: info.lines,
          message: `${file} 生产 .unwrap() 数量超基线（实际 ${info.count} > 基线 ${allowed}）`,
        });
      }
    }
    for (const [file, allowed] of Object.entries(allowedMap)) {
      const actual = byFile[file]?.count ?? 0;
      if (actual < allowed) {
        violations.push({
          kind: 'stale-baseline',
          file,
          actual,
          allowed,
          lines: byFile[file]?.lines ?? [],
          message: `${file} 基线已过期（登记 ${allowed}，实际 ${actual}），请缩减基线`,
        });
      }
    }
  }

  return {
    ok: violations.length === 0,
    roots: [...roots],
    totalFiles,
    totalUnwraps,
    byCrate,
    byFile,
    violations,
  };
}

function formatHuman(result) {
  const lines = [
    `北冥仓库 · Rust 生产 .unwrap() 扫描（目录：${result.roots.join(', ')}）`,
    `总计：扫描 ${result.totalFiles} 个生产 .rs 文件，发现 ${result.totalUnwraps} 处生产 .unwrap()`,
  ];
  for (const [crate, stats] of Object.entries(result.byCrate).sort(([a], [b]) => a.localeCompare(b))) {
    lines.push(`  - ${crate.padEnd(36)} ${String(stats.unwraps).padStart(4)} 处（${stats.files} 文件）`);
  }
  if (result.violations.length > 0) {
    lines.push('', '[违规]');
    for (const v of result.violations) {
      lines.push(`  [FAIL:${v.kind}] ${v.message}`);
    }
  }
  return lines.join('\n');
}

const command = defineCommand({
  name: 'check-rust-unwraps',
  summary: '统一口径统计 packages/forma 与 beiming/sources/core/path/src 的 Rust 生产 .unwrap()（跳过 #[cfg(test)] 与 tests/benches/examples）',
  usage: ['node tools/check-rust-unwraps.mjs [--roots <目录,…>] [--baseline <基线.json>] [--zero] [--json]'],
  options: {
    root: { type: 'string', arg: '<仓库根>', describe: '指定仓库根目录（默认当前仓库）' },
    roots: { type: 'list', split: ',', arg: '<目录,…>', describe: '指定扫描子目录列表' },
    baseline: { type: 'string', arg: '<基线.json>', describe: '按基线 JSON 文件执行只减不增门禁（超基线或过期均退出 4）' },
    zero: { type: 'boolean', describe: '要求生产 .unwrap() 总数为 0，否则退出 4' },
  },
  async run(ctx) {
    const repoRoot = ctx.opts.root ?? ROOT;
    const roots = ctx.opts.roots?.length ? ctx.opts.roots : DEFAULT_ROOTS;
    let baseline = null;
    if (ctx.opts.baseline) {
      const absBaseline = path.resolve(repoRoot, ctx.opts.baseline);
      baseline = JSON.parse(fs.readFileSync(absBaseline, 'utf8'));
    }
    const result = scanRustUnwraps({
      root: repoRoot,
      roots,
      baseline,
      zero: Boolean(ctx.opts.zero),
    });
    ctx.out(formatHuman(result));
    return {
      exitCode: result.ok ? EXIT.OK : EXIT.CONTRACT,
      error: result.ok
        ? null
        : {
          code: 'contract.rust-unwraps',
          message: `Rust 生产 .unwrap() 门禁未通过（${result.violations.length} 项违规，总计 ${result.totalUnwraps} 处）`,
          hint: '用 Result/? 或显式错误处理替代生产路径中的 .unwrap()',
        },
      data: result,
      outputs: [],
    };
  },
});

if (isMain(import.meta.url)) {
  await runCli(command);
}
