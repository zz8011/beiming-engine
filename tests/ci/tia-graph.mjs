// 确定性静态依赖图（Synapse TIA 单源构建器）：供 tests/ci/ci-filter.mjs（--tia 文件级影响分析）与
// tests/ci/ci-plan.test.mjs（ORACLE 0 漏检不变量守卫）共用，纯 Node 内置模块、零第三方依赖（可在 filter 作业 npm ci 前直接运行）。
// 闭包口径 = 相对 JS/ESM import / export / import() / require / new URL(..., import.meta.url)、
// Python 包内/点分模块 import（含 python -m pkg.mod），叠加命中已跟踪文件的字符串字面量（指向代码文件时继续传递）。
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { discover, OPT_IN_DOMAINS } from '../../tools/run-tests.mjs';
import { DISCOVERED_TEST_RE, isGoldenPixelPath, isSmokePath } from './shards.mjs';

const CODE_EXT_RE = /\.(?:mjs|js|cjs|py)$/;
const IGNORED_CODE_PREFIX_RE = /^(?:cases|node_modules|out|\.venv)\//;
const IMPORT_CLAUSE = '(?:type\\s+)?(?:\\*(?:\\s+as\\s+[\\w$]+)?|\\{[^;\'"`()=[\\]{}]*\\}|[\\w$]+(?:\\s*,\\s*(?:\\*\\s+as\\s+[\\w$]+|\\{[^;\'"`()=[\\]{}]*\\}))?)';
const IMPORT_RE = new RegExp(
  [
    `(?:^|[^\\w$.])(?:import|export)(?:\\s+|(?=[{*]))${IMPORT_CLAUSE}\\s*from\\s*["']([^"'\\n]+)["']`,
    `(?:^|[\\n;])[ \\t]*import[ \\t]*["']([^"'\\n]+)["']`,
    `(?:^|[^\\w$.])import\\s*\\(\\s*["']([^"'\\n]+)["']\\s*\\)`,
    `\\bnew\\s+URL\\(\\s*["']([^"'\\n]+)["']\\s*,\\s*import\\.meta\\.url\\b`,
  ].join('|'),
  'g',
);
const JS_TRIVIA = String.raw`\s*(?:(?:/\*(?:[^*]|\*(?!/))*\*/|//[^\r\n]*)\s*)*`;
const REQUIRE_RE = new RegExp(String.raw`(?<![$\p{ID_Continue}])(?:module((?:\s*\))*)${JS_TRIVIA}(?:\.|\?\.)${JS_TRIVIA})?require\s*(?:\?\.\s*)?\(\s*["']([^"'\n]+)["']\s*\)`, 'gu');
const JS_QUOTED_OR_COMMENT = /"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|`(?:\\[\s\S]|[^`\\])*`|\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/g;
const CONTROL_HEAD = /(?<![$\p{ID_Continue}])(?:if|while|with|for(?:\s+await)?)$/u;
const GROUP_PREFIX_KEYWORD = /(?<![$\p{ID_Continue}])(?:return|throw|yield|await|void|typeof|delete|case|in|instanceof|new|else|do|export\s+default)$/u;
const PY_FROM_PAREN_RE = /(?:^|;)[ \t]*from[ \t]+(\.+[\w.]*|[\w.]+)[ \t]+import[ \t]*\(([^)]*)\)/gm;
const PY_FROM_LINE_RE = /(?:^|;)[ \t]*from[ \t]+(\.+[\w.]*|[\w.]+)[ \t]+import[ \t]+([^(\n#;\\]+(?:\\\r?\n[^#\n;\\]+)*)/gm;
const PY_IMPORT_LINE_RE = /(?:^|;)[ \t]*import[ \t]+([^\n#;\\]+(?:\\\r?\n[^#\n;\\]+)*)/gm;
const STRING_LITERAL_RE = /["'`]([^"'\n]{3,200})["'`]/g;
const PY_DOTTED_RE = /^[a-z]\w*(?:\.\w+)+$/;
const JS_EXTS = ['', '.js', '.mjs', '.cjs', '/index.js', '/index.mjs'];

function isPy(file) {
  return file.endsWith('.py');
}

function followsKeyword(prefix, pattern) {
  const match = pattern.exec(prefix);
  return match !== null && !prefix.slice(0, match.index).trimEnd().endsWith('.');
}

function followsControlHeader(prefix, forIterable = false) {
  // 字符串里的括号不参与控制流头的配对。
  const text = prefix.replace(JS_QUOTED_OR_COMMENT, ' ');
  let depth = forIterable ? 1 : 0;
  for (let i = text.length - 1; i >= 0; i--) {
    if (text[i] === ')') depth++;
    if (text[i] === '(' && --depth === 0) {
      const head = text.slice(0, i).trimEnd();
      return followsKeyword(head, CONTROL_HEAD) && (!forIterable || /for(?:\s+await)?$/.test(head));
    }
  }
  return false;
}

function isCommonJsRoot(source, start, closes = '') {
  for (const ch of closes) {
    if (ch !== ')') continue;
    while (start > 0 && /\s/.test(source[start - 1])) start -= 1;
    start -= 1;
    if (source[start] !== '(') return false;
  }
  let prefix = source.slice(0, start).trimEnd();
  if (prefix.endsWith('*/') || (/\s/.test(source[start - 1]) && prefix.includes('//'))) {
    prefix = prefix.replace(JS_QUOTED_OR_COMMENT, token => token.startsWith('/') ? ' ' : token).trimEnd();
  }
  if (prefix.endsWith('.')) return prefix.endsWith('...');
  if (!closes || !/[$\p{ID_Continue}\])'"`]$/u.test(prefix)) return true;
  if (prefix.endsWith(')')) return followsControlHeader(prefix);
  if (/[$\p{ID_Continue}\]}]\s+of$/u.test(prefix)) return followsControlHeader(prefix, true);
  return followsKeyword(prefix, GROUP_PREFIX_KEYWORD);
}

function extractJsSpecs(source) {
  const specs = [...source.matchAll(IMPORT_RE)].map(match => match[1] || match[2] || match[3] || match[4]);
  if (!source.includes('require')) return specs;
  for (const match of source.matchAll(REQUIRE_RE)) {
    const [, closes, spec] = match;
    if (isCommonJsRoot(source, match.index, closes)) specs.push(spec);
  }
  return specs;
}

function extractPySpecs(source) {
  // 字符串和注释中的分号不能开始导入语句；保留真正语句之间的换行。
  const src = source.replace(/"""(?:\\[\s\S]|(?!""")[^\\])*"""|'''(?:\\[\s\S]|(?!''')[^\\])*'''|"(?:\\[\s\S]|[^"\\\n])*"|'(?:\\[\s\S]|[^'\\\n])*'|#[^\n]*/g, ' ');
  const specs = [];
  const addFrom = (baseMod, rawNames) => {
    specs.push(baseMod);
    const cleaned = rawNames.replace(/#[^\n]*/g, '').replace(/\\\r?\n/g, ' ');
    for (const part of cleaned.split(',')) {
      const name = part.trim().split(/\s+as\s+/)[0]?.trim();
      if (!name || name === '*' || !/^\w+$/.test(name)) continue;
      specs.push(baseMod.endsWith('.') ? `${baseMod}${name}` : `${baseMod}.${name}`);
    }
  };
  for (const m of src.matchAll(PY_FROM_PAREN_RE)) addFrom(m[1], m[2]);
  for (const m of src.matchAll(PY_FROM_LINE_RE)) addFrom(m[1], m[2]);
  for (const m of src.matchAll(PY_IMPORT_LINE_RE)) {
    const cleaned = m[1].replace(/\\\r?\n/g, ' ');
    for (const part of cleaned.split(',')) {
      const name = part.trim().split(/\s+as\s+/)[0]?.trim();
      if (name && /^[\w.]+$/.test(name)) specs.push(name);
    }
  }
  return specs;
}

function pyTarget(code, file, spec) {
  let base = '';
  let mod = spec;
  if (mod[0] === '.') {
    const dots = mod.match(/^\.+/)[0].length;
    const joined = path.posix.normalize(path.posix.join(path.posix.dirname(file), ...Array(dots - 1).fill('..')));
    base = joined === '.' ? '' : joined;
    mod = mod.slice(dots);
  }
  const words = mod ? mod.split('.').filter(Boolean) : [];
  for (let i = words.length; i > 0; i--) {
    const b = [base, ...words.slice(0, i)].filter(Boolean).join('/');
    if (code.has(`${b}/__init__.py`)) return `${b}/__init__.py`;
    if (code.has(`${b}.py`)) return `${b}.py`;
  }
  if (base && code.has(`${base}/__init__.py`)) return `${base}/__init__.py`;
  return null;
}

function jsTarget(code, file, spec) {
  if (!spec.startsWith('.')) return null;
  const base = path.posix.normalize(path.posix.join(path.posix.dirname(file), spec));
  return JS_EXTS.map(ext => base + ext).find(c => code.has(c)) ?? null;
}

function collectClosure(seeds, code, reach, refs) {
  const out = new Set(seeds);
  for (const f of [...out]) {
    if (!code.has(f)) continue;
    for (const x of reach(f)) {
      out.add(x);
      for (const r of refs.get(x) ?? []) out.add(r);
    }
  }
  return out;
}

export function buildTiaGraph(repoRoot, { trackedFiles = null, suites = null } = {}) {
  const activeSuites = suites ?? discover(repoRoot).filter(s => !OPT_IN_DOMAINS.has(s.domain));
  const defaultTests = new Set(activeSuites.flatMap(s => s.files));

  let gitTracked = trackedFiles;
  if (!Array.isArray(gitTracked)) {
    const ls = spawnSync('git', ['ls-files', '-z'], { cwd: repoRoot, encoding: 'utf8', maxBuffer: 1 << 28 });
    if (ls.error || ls.status !== 0) {
      throw new Error(`读不到 git 文件清单：${(ls.stderr || ls.error?.message || `exit ${ls.status}`).trim()}`);
    }
    gitTracked = ls.stdout.split('\0').filter(Boolean);
  }

  const tracked = new Set([...gitTracked, ...defaultTests].filter(Boolean));
  const code = new Map();
  for (const f of tracked) {
    if (!CODE_EXT_RE.test(f) || IGNORED_CODE_PREFIX_RE.test(f)) continue;
    const abs = path.join(repoRoot, f);
    if (!fs.lstatSync(abs, { throwIfNoEntry: false })?.isFile()) continue;
    code.set(f, fs.readFileSync(abs, 'utf8'));
  }

  const deps = new Map();
  const refs = new Map();
  for (const [f, src] of code) {
    const out = new Set();
    const literals = new Set();
    const specs = isPy(f) ? extractPySpecs(src) : extractJsSpecs(src);
    for (const s of specs) {
      const target = isPy(f) ? pyTarget(code, f, s) : jsTarget(code, f, s);
      if (target) out.add(target);
    }
    for (const m of src.matchAll(STRING_LITERAL_RE)) {
      const s = m[1];
      const rel = /^\.\.?\//.test(s) ? path.posix.normalize(path.posix.join(path.posix.dirname(f), s)) : s;
      if (tracked.has(rel)) {
        literals.add(rel);
        if (code.has(rel)) out.add(rel);
      } else if (PY_DOTTED_RE.test(s)) {
        const target = pyTarget(code, f, s);
        if (target) out.add(target);
      }
    }
    deps.set(f, out);
    refs.set(f, literals);
  }

  const reachCache = new Map();
  const reach = f => {
    if (reachCache.has(f)) return reachCache.get(f);
    const acc = new Set([f]);
    for (const q = [f]; q.length;) {
      for (const d of deps.get(q.pop()) ?? []) {
        if (!acc.has(d)) {
          acc.add(d);
          q.push(d);
        }
      }
    }
    reachCache.set(f, acc);
    return acc;
  };

  const seen = new Map();
  const revTests = new Map();
  for (const t of defaultTests) {
    const s = new Set(reach(t));
    for (const x of [...s]) {
      for (const r of refs.get(x) ?? []) s.add(r);
    }
    seen.set(t, s);
    for (const x of s) {
      let bucket = revTests.get(x);
      if (!bucket) {
        bucket = new Set();
        revTests.set(x, bucket);
      }
      bucket.add(t);
    }
  }

  const pixelSeeds = [...tracked].filter(f => (isGoldenPixelPath(f) || f.startsWith('tools/baseline/')) && !DISCOVERED_TEST_RE.test(f));
  const pixelClosure = collectClosure(pixelSeeds, code, reach, refs);

  const smokeSeeds = [...tracked].filter(f => isSmokePath(f) && !DISCOVERED_TEST_RE.test(f));
  const smokeClosure = collectClosure(smokeSeeds, code, reach, refs);

  const hit = (t, p) => {
    const k = p.replace(/\/$/, '');
    const set = seen.get(t);
    if (!set) return false;
    if (set.has(k)) return true;
    const prefix = `${k}/`;
    for (const x of set) if (x.startsWith(prefix)) return true;
    return false;
  };

  return {
    tracked,
    code,
    tests: [...defaultTests],
    hit,
    reads: (t, u) => Boolean(seen.get(t)?.has(u)),
    affectedTests: file => revTests.get(file) ?? new Set(),
    pixelClosure,
    smokeClosure,
  };
}
