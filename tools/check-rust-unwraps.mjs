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
import { defineCommand, EXIT, isMain, runCli } from './lib/cli.mjs';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DEFAULT_ROOTS = Object.freeze(['packages/forma', 'beiming/sources/core/path/src']);
const SKIP_DIRS = new Set(['tests', 'benches', 'examples', 'target', 'research', 'node_modules', '.git']);

function toPosix(rel) {
  return rel.split(path.sep).join('/');
}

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
        i += 2;
        while (i < n && source[i] !== "'" && source[i] !== '\n') i += 1;
        if (source[i] === "'") i += 1;
        tokens.push({ kind: 'char', value: "''", line: startLine });
        continue;
      }
      if (i + 2 < n && source[i + 2] === "'" && source[i + 1] !== '\n') {
        i += 3;
        tokens.push({ kind: 'char', value: "''", line: startLine });
        continue;
      }
      // 否则视为生命周期前缀 'ident
      i += 1;
      if (i < n && isIdentStart(source[i])) {
        const start = i;
        while (i < n && isIdentPart(source[i])) i += 1;
        tokens.push({ kind: 'lifetime', value: `'${source.slice(start, i)}`, line: startLine });
      } else {
        tokens.push({ kind: 'sym', value: "'", line: startLine });
      }
      continue;
    }

    // 标识符 / 原始标识符 r#ident
    if (ch === 'r' && source[i + 1] === '#' && isIdentStart(source[i + 2] ?? '')) {
      const startLine = line;
      i += 2;
      const start = i;
      while (i < n && isIdentPart(source[i])) i += 1;
      tokens.push({ kind: 'ident', value: source.slice(start, i), line: startLine });
      continue;
    }

    if (isIdentStart(ch)) {
      const startLine = line;
      const start = i;
      while (i < n && isIdentPart(source[i])) i += 1;
      tokens.push({ kind: 'ident', value: source.slice(start, i), line: startLine });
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
  // 匹配 #[cfg(test)]、#[cfg(all(..., test, ...))]、#[cfg(any(..., test, ...))] 以及独立 #[test] / #[*::test]；排除 #[cfg(not(test))]
  let idx = hashIndex + 1;
  if (tokens[idx]?.value === '!') return { isAttr: true, isTest: false, end: findBalanced(tokens, idx + 1, '[', ']') };
  if (tokens[idx]?.value !== '[') return { isAttr: false, isTest: false, end: hashIndex };
  const closeBracket = findBalanced(tokens, idx, '[', ']');
  if (closeBracket === -1) return { isAttr: true, isTest: false, end: hashIndex };

  const inner = tokens.slice(idx + 1, closeBracket);
  if (inner.length === 1 && inner[0]?.kind === 'ident' && inner[0].value === 'test') {
    return { isAttr: true, isTest: true, end: closeBracket };
  }
  if (inner.length >= 3 && inner[inner.length - 1]?.kind === 'ident' && inner[inner.length - 1].value === 'test'
    && inner[inner.length - 2]?.value === ':' && inner[inner.length - 3]?.value === ':') {
    return { isAttr: true, isTest: true, end: closeBracket };
  }
  if (inner[0]?.kind === 'ident' && inner[0].value === 'cfg' && inner[1]?.value === '(') {
    const parenClose = findBalanced(inner, 1, '(', ')');
    const expr = inner.slice(2, parenClose === -1 ? inner.length : parenClose);
    if (containsPositiveTestCfg(expr)) {
      return { isAttr: true, isTest: true, end: closeBracket };
    }
  }
  return { isAttr: true, isTest: false, end: closeBracket };
}

function containsPositiveTestCfg(exprTokens) {
  let notDepth = 0;
  let parenDepth = 0;
  const notStarts = [];
  for (let i = 0; i < exprTokens.length; i += 1) {
    const t = exprTokens[i];
    if (t.kind === 'ident' && t.value === 'not' && exprTokens[i + 1]?.value === '(') {
      notDepth += 1;
      notStarts.push(parenDepth + 1);
      continue;
    }
    if (t.value === '(') {
      parenDepth += 1;
      continue;
    }
    if (t.value === ')') {
      if (notStarts.length && notStarts[notStarts.length - 1] === parenDepth) {
        notStarts.pop();
        notDepth -= 1;
      }
      parenDepth -= 1;
      continue;
    }
    if (t.kind === 'ident' && t.value === 'test' && notDepth === 0) {
      const next = exprTokens[i + 1]?.value;
      const prev = exprTokens[i - 1]?.value;
      if (next !== '=' && prev !== '=') return true;
    }
  }
  return false;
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

/**
 * 统计单个 Rust 文件中非 #[cfg(test)] 区域内的生产 .unwrap() 出现位置（行号数组）。
 */
export function findProductionUnwrapsInSource(source) {
  const tokens = tokenizeRust(source);
  const hits = [];
  let i = 0;

  while (i < tokens.length) {
    // 识别 #[cfg(test)] 修饰的整个 item（跳过后续附加属性，直到对应 { ... } 闭合或 ; 结束）
    if (tokens[i].kind === 'sym' && tokens[i].value === '#') {
      const attr = isTestCfgAttr(tokens, i);
      if (attr.isAttr) {
        if (!attr.isTest) {
          i = Math.max(i + 1, attr.end + 1);
          continue;
        }
        i = Math.max(i + 1, attr.end + 1);
        // 跳过同个 item 上的其余 #[...] 属性
        while (i < tokens.length && tokens[i].kind === 'sym' && tokens[i].value === '#' && tokens[i + 1]?.value === '[') {
          const nextEnd = findBalanced(tokens, i + 1, '[', ']');
          if (nextEnd === -1) break;
          i = nextEnd + 1;
        }
        // 前进到该 item 的闭合 } 或终止 ;
        let braceDepth = 0;
        let sawBrace = false;
        while (i < tokens.length) {
          const val = tokens[i].value;
          if (val === '{') {
            braceDepth += 1;
            sawBrace = true;
          } else if (val === '}') {
            braceDepth -= 1;
            if (sawBrace && braceDepth === 0) {
              i += 1;
              break;
            }
          } else if (val === ';' && braceDepth === 0) {
            i += 1;
            break;
          }
          i += 1;
        }
        continue;
      }
    }

    // 匹配生产 .unwrap(
    if (tokens[i].kind === 'sym' && tokens[i].value === '.'
      && tokens[i + 1]?.kind === 'ident' && tokens[i + 1].value === 'unwrap'
      && tokens[i + 2]?.kind === 'sym' && tokens[i + 2].value === '(') {
      hits.push({ line: tokens[i + 1].line });
      i += 3;
      continue;
    }

    i += 1;
  }

  return hits;
}

function collectRustFiles(absRoot, scanRootRel) {
  const absStart = path.join(absRoot, scanRootRel);
  const files = [];
  if (!fs.existsSync(absStart)) return files;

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

  if (baseline && typeof baseline === 'object') {
    const allowedMap = baseline.files && typeof baseline.files === 'object' ? baseline.files : baseline;
    for (const [file, info] of Object.entries(byFile)) {
      const allowed = Object.hasOwn(allowedMap, file) ? Number(allowedMap[file]) : 0;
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
    for (const [file, rawAllowed] of Object.entries(allowedMap)) {
      const allowed = Number(rawAllowed);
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
