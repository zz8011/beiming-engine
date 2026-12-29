// 北冥仓库 · 确定性静态扫描：渲染路径里不许出现会让「同一个 t 画出不同的图」的写法。
//   Math.random、Date.now、performance.now、new Date、crypto.getRandomValues
// 注释与字符串里的字样不算。允许的两种情况：
//   1) 同一行或上一行写 `// determinism-ok: <理由>`（例如只用于计时打日志）
//   2) tools/baseline/determinism-allow.json 里登记的存量问题（写明理由与谁来修），只减不增
//
//   scanFiles(root, files, allow) → { findings: [{ file, line, col, api, text, allowed, reason? }], errors, allowedCount }
//   defaultTargets(root)          → 默认扫描范围：engine 下浏览器端代码 + films/** + routes 模版（不含 Node 端工具、out/、node_modules）
//   listFiles(root, rels)         → 展开目录，只取 .js .mjs .ts .tsx .html
import fs from 'node:fs';
import path from 'node:path';

export const APIS = [
  { api: 'Math.random', re: /\bMath\s*\.\s*random\b/g },
  { api: 'Date.now', re: /\bDate\s*\.\s*now\b/g },
  { api: 'performance.now', re: /\bperformance\s*\.\s*now\b/g },
  { api: 'new Date', re: /\bnew\s+Date\b/g },
  { api: 'crypto.getRandomValues', re: /\bgetRandomValues\b/g },
];
const EXT = new Set(['.js', '.mjs', '.ts', '.tsx', '.html']);
const SKIP_DIRS = new Set(['node_modules', 'out', '.git', '__pycache__', 'tools']);
// engine 下跑在 Node 里的部分（渲染驱动、生产契约、原生桥）不在浏览器渲染路径上
const NODE_SIDE = [/^engine\/render\//, /^engine\/production\//, /^engine\/native\/bridge\//, /^engine\/native\/[^/]+\.mjs$/, /^engine\/audio\//];

const REGEX_KEYWORDS = new Set([
  'return', 'case', 'throw', 'delete', 'void', 'typeof', 'yield', 'await',
  'in', 'instanceof', 'else', 'do', 'default', 'new',
]);
const EXPR_KEYWORDS = new Set([
  'return', 'case', 'throw', 'delete', 'void', 'typeof', 'yield', 'await',
  'in', 'instanceof', 'default', 'new',
]);
const CTRL_KEYWORDS = new Set(['if', 'while', 'for', 'with']);
const isIdentStart = c => (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c === '_' || c === '$' || c.charCodeAt(0) > 127;
const isIdentPart = c => isIdentStart(c) || (c >= '0' && c <= '9');

function scanRegexEnd(src, start) {
  let j = start + 1, inClass = false;
  while (j < src.length) {
    const ch = src[j];
    if (ch === '\n' || ch === '\r' || ch === '\u2028' || ch === '\u2029') return -1;
    if (ch === '\\') {
      if (j + 1 >= src.length) return -1;
      const nx = src[j + 1];
      if (nx === '\n' || nx === '\r' || nx === '\u2028' || nx === '\u2029') return -1;
      j += 2;
      continue;
    }
    if (inClass) {
      if (ch === ']') inClass = false;
      j++;
      continue;
    }
    if (ch === '[') { inClass = true; j++; continue; }
    if (ch === '/') {
      j++;
      while (j < src.length && /[A-Za-z]/.test(src[j])) j++;
      return j;
    }
    j++;
  }
  return -1;
}

// 把注释、字符串与正则字面量替换成空格（保留换行与列号），只留代码
export function stripCode(src) {
  let out = '', i = 0, state = 'code', quote = '';
  let regexAllowed = true, expectExpr = false, afterDot = false, lastCtrl = false;
  let afterAsyncExpr = false, afterExport = false, afterExportDefault = false;
  let pendingFn = null, nextBraceKind = null;
  const tplStack = [];     // 每层模板插值：{ braces, scopeDepth }
  const makeScope = (kind, extra = {}) => ({
    kind, isObject: false, closeAsExpr: false, isCtrl: false, fnKind: null, ternary: 0, classHeaders: [], ...extra,
  });
  const scopeStack = [makeScope('root')];
  const resetTransient = () => {
    afterDot = false;
    lastCtrl = false;
    afterAsyncExpr = false;
    afterExport = false;
    afterExportDefault = false;
    pendingFn = null;
    nextBraceKind = null;
  };
  while (i < src.length) {
    const c = src[i], n = src[i + 1];
    if (state === 'code') {
      if (c === '/' && n === '/') { state = 'line'; out += '  '; i += 2; continue; }
      if (c === '/' && n === '*') { state = 'block'; out += '  '; i += 2; continue; }
      if (c === '"' || c === "'" || c === '`') { state = 'str'; quote = c; out += ' '; i++; continue; }
      if (c === '<' && n === '/') {
        out += '</'; i += 2; regexAllowed = false; expectExpr = false; resetTransient(); continue;
      }
      if (c === '/' && regexAllowed) {
        const end = scanRegexEnd(src, i);
        if (end !== -1) {
          out += ' '.repeat(end - i);
          i = end;
          regexAllowed = false; expectExpr = false; resetTransient();
          continue;
        }
      }
      if (c === ' ' || c === '\t' || c === '\r' || c === '\n' || c === '\f' || c === '\v') {
        out += c; i++; continue;
      }
      if (isIdentStart(c)) {
        let j = i + 1;
        while (j < src.length && isIdentPart(src[j])) j++;
        const word = src.slice(i, j);
        const top = scopeStack[scopeStack.length - 1];
        if (!afterDot && word === 'async') {
          const prevExpr = expectExpr && !afterExportDefault;
          regexAllowed = false; expectExpr = false; resetTransient();
          afterAsyncExpr = prevExpr;
        } else if (!afterDot && word === 'export') {
          regexAllowed = false; expectExpr = false; resetTransient();
          afterExport = true;
        } else if (!afterDot && word === 'default' && afterExport) {
          regexAllowed = true; expectExpr = true; resetTransient();
          afterExportDefault = true;
        } else if (!afterDot && word === 'function') {
          const isFnExpr = (expectExpr && !afterExportDefault) || afterAsyncExpr;
          regexAllowed = false; expectExpr = false; resetTransient();
          pendingFn = isFnExpr ? 'fn-expr' : 'fn-decl';
        } else if (!afterDot && word === 'class') {
          top.classHeaders.push({
            isExpr: expectExpr && !afterExportDefault,
            sawName: false,
            inExtends: false,
            isExportDefault: afterExportDefault,
          });
          regexAllowed = false; expectExpr = false; resetTransient();
        } else if (!afterDot && word === 'extends' && top.classHeaders.length) {
          top.classHeaders[top.classHeaders.length - 1].inExtends = true;
          regexAllowed = false; expectExpr = true; resetTransient();
        } else {
          if (!afterDot && top.classHeaders.length) {
            const cls = top.classHeaders[top.classHeaders.length - 1];
            if (!cls.inExtends && !cls.sawName) cls.sawName = true;
          }
          const keepFn = !afterDot && pendingFn && !REGEX_KEYWORDS.has(word) ? pendingFn : null;
          regexAllowed = !afterDot && REGEX_KEYWORDS.has(word);
          expectExpr = !afterDot && EXPR_KEYWORDS.has(word);
          const ctrl = !afterDot && CTRL_KEYWORDS.has(word);
          resetTransient();
          lastCtrl = ctrl;
          pendingFn = keepFn;
        }
        out += word; i = j; continue;
      }
      if ((c >= '0' && c <= '9') || (c === '.' && n >= '0' && n <= '9')) {
        let j = i + 1;
        while (j < src.length && (isIdentPart(src[j]) || src[j] === '.')) j++;
        regexAllowed = false; expectExpr = false; resetTransient();
        out += src.slice(i, j); i = j; continue;
      }
      if (c === '.' && n === '.' && src[i + 2] === '.') {
        out += '...'; i += 3; regexAllowed = true; expectExpr = true; resetTransient(); continue;
      }
      if (c === '?' && n === '.' && !(src[i + 2] >= '0' && src[i + 2] <= '9')) {
        out += '?.'; i += 2; regexAllowed = false; expectExpr = false; resetTransient(); afterDot = true; continue;
      }
      if (c === '?' && n === '?') {
        const step = src[i + 2] === '=' ? 3 : 2;
        out += src.slice(i, i + step); i += step; regexAllowed = true; expectExpr = true; resetTransient(); continue;
      }
      if (c === '?') {
        scopeStack[scopeStack.length - 1].ternary++;
        out += '?'; i++; regexAllowed = true; expectExpr = true; resetTransient(); continue;
      }
      if (c === ':') {
        const top = scopeStack[scopeStack.length - 1];
        if (top.ternary > 0) {
          top.ternary--;
          expectExpr = true;
        } else if (top.isObject) {
          expectExpr = true;
        } else {
          expectExpr = false;
        }
        regexAllowed = true; resetTransient();
        out += ':'; i++; continue;
      }
      if (c === '=' && n === '>') {
        out += '=>'; i += 2; regexAllowed = true; expectExpr = false; resetTransient(); continue;
      }
      if (c === ';') {
        scopeStack[scopeStack.length - 1].classHeaders.length = 0;
        out += ';'; i++; regexAllowed = true; expectExpr = false; resetTransient(); continue;
      }
      if (c === '.' || c === '#') {
        out += c; i++; regexAllowed = false; expectExpr = false; resetTransient(); afterDot = true; continue;
      }
      if ((c === '+' && n === '+') || (c === '-' && n === '-')) {
        out += c + n; i += 2; resetTransient(); continue;
      }
      if (c === '(') {
        scopeStack.push(makeScope('paren', { isCtrl: lastCtrl, fnKind: pendingFn }));
        regexAllowed = true; expectExpr = true; resetTransient();
        out += c; i++; continue;
      }
      if (c === ')') {
        const top = scopeStack.length > 1 && scopeStack[scopeStack.length - 1].kind === 'paren' ? scopeStack.pop() : null;
        regexAllowed = top ? top.isCtrl : false;
        expectExpr = false; resetTransient();
        nextBraceKind = top?.fnKind || null;
        out += c; i++; continue;
      }
      if (c === '[') {
        scopeStack.push(makeScope('bracket'));
        regexAllowed = true; expectExpr = true; resetTransient();
        out += c; i++; continue;
      }
      if (c === ']') {
        if (scopeStack.length > 1 && scopeStack[scopeStack.length - 1].kind === 'bracket') scopeStack.pop();
        regexAllowed = false; expectExpr = false; resetTransient();
        out += c; i++; continue;
      }
      if (c === '{') {
        const top = scopeStack[scopeStack.length - 1];
        let isObject = false;
        let closeAsExpr = false;
        if (nextBraceKind) {
          // 函数体（含函数表达式与函数声明）自身仍是语句上下文，且不得抢占外层 class extends 的类体
          closeAsExpr = nextBraceKind === 'fn-expr';
        } else if (expectExpr) {
          isObject = true;
          closeAsExpr = true;
        } else if (top.classHeaders.length) {
          const cls = top.classHeaders.pop();
          closeAsExpr = cls.isExpr || (!cls.sawName && !cls.isExportDefault);
        }
        if (tplStack.length) tplStack[tplStack.length - 1].braces++;
        scopeStack.push(makeScope('brace', { isObject, closeAsExpr }));
        regexAllowed = true; expectExpr = false; resetTransient();
        out += c; i++; continue;
      }
      if (c === '}') {
        if (tplStack.length && tplStack[tplStack.length - 1].braces === 0) {
          const top = tplStack.pop();
          scopeStack.length = top.scopeDepth;
          state = 'str'; quote = '`';
          out += ' '; i++; continue;
        }
        if (tplStack.length) tplStack[tplStack.length - 1].braces--;
        const closed = scopeStack.length > 1 && scopeStack[scopeStack.length - 1].kind === 'brace'
          ? scopeStack.pop()
          : null;
        // 表达式结尾的 `}`（对象字面量 / 函数表达式 / 类表达式）后 `/` 是除法；语句块结尾的 `}` 后 `/` 可起正则
        regexAllowed = !closed?.closeAsExpr;
        expectExpr = false; resetTransient();
        out += c; i++; continue;
      }
      const keepFnStar = c === '*' ? pendingFn : null;
      out += c; i++;
      regexAllowed = true; expectExpr = true; resetTransient();
      pendingFn = keepFnStar;
      continue;
    }
    if (state === 'line') { if (c === '\n') { state = 'code'; out += '\n'; } else out += ' '; i++; continue; }
    if (state === 'block') {
      if (c === '*' && n === '/') { state = 'code'; out += '  '; i += 2; continue; }
      out += c === '\n' ? '\n' : ' '; i++; continue;
    }
    // 字符串：保留续行换行；模版字符串里的 ${…} 切回代码态继续词法扫描
    if (c === '\\') {
      if (i + 1 >= src.length) { out += ' '; i++; continue; }
      if (n === '\n') { out += ' \n'; i += 2; continue; }
      if (n === '\r' && src[i + 2] === '\n') { out += '  \n'; i += 3; continue; }
      out += '  '; i += 2; continue;
    }
    if (quote === '`' && c === '$' && n === '{') {
      tplStack.push({ braces: 0, scopeDepth: scopeStack.length });
      scopeStack.push(makeScope('tpl'));
      state = 'code';
      regexAllowed = true; expectExpr = true; resetTransient();
      out += '  '; i += 2; continue;
    }
    if (c === quote) {
      state = 'code';
      regexAllowed = false; expectExpr = false; resetTransient();
      out += ' '; i++; continue;
    }
    if (quote !== '`' && c === '\n') {
      state = 'code';
      regexAllowed = true; expectExpr = false; resetTransient();
      out += '\n'; i++; continue;
    }
    out += c === '\n' ? '\n' : ' '; i++;
  }
  return out;
}

// HTML 只看 <script> 里的内容（其余替换成空格，保留行号）
function scriptOnly(html) {
  let out = '', last = 0;
  for (const m of html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)) {
    const start = m.index + m[0].indexOf(m[1]);
    out += html.slice(last, start).replace(/[^\n]/g, ' ') + m[1];
    last = start + m[1].length;
  }
  return out + html.slice(last).replace(/[^\n]/g, ' ');
}

export function listFiles(root, rels) {
  const out = [];
  const walk = abs => {
    const st = fs.statSync(abs, { throwIfNoEntry: false });
    if (!st) return;
    if (st.isFile()) { if (EXT.has(path.extname(abs).toLowerCase())) out.push(abs); return; }
    for (const e of fs.readdirSync(abs, { withFileTypes: true })) {
      if (e.isDirectory() && (SKIP_DIRS.has(e.name) || e.name.startsWith('.'))) continue;
      walk(path.join(abs, e.name));
    }
  };
  for (const r of rels) walk(path.join(root, r));
  return [...new Set(out)].map(f => path.relative(root, f).split(path.sep).join('/'))
    .filter(r => !NODE_SIDE.some(re => re.test(r))).sort();
}

export function defaultTargets(root) {
  const t = ['engine'];
  if (fs.existsSync(path.join(root, 'films'))) t.push('films');
  for (const r of ['routes/a-webgl/template', 'routes/b-native/template', 'routes/c-style/template', 'routes/d-pathtrace/template']) {
    if (fs.existsSync(path.join(root, r))) t.push(r);
  }
  return t;
}

export function loadAllow(file) {
  if (!fs.existsSync(file)) return [];
  const j = JSON.parse(fs.readFileSync(file, 'utf8'));
  return (j.allow || []).map(a => ({ ...a, re: new RegExp(a.match) }));
}

export function scanFiles(root, files, allow = []) {
  const findings = [];
  for (const rel of files) {
    const raw = fs.readFileSync(path.join(root, rel), 'utf8');
    const src = rel.endsWith('.html') ? scriptOnly(raw) : raw;
    const code = stripCode(src).split('\n'), lines = raw.split('\n');
    code.forEach((line, i) => {
      for (const { api, re } of APIS) {
        re.lastIndex = 0;
        for (const m of line.matchAll(re)) {
          const text = (lines[i] || '').trim();
          const ok = /determinism-ok\s*:\s*\S/.test(lines[i] || '') || /determinism-ok\s*:\s*\S/.test(lines[i - 1] || '');
          const a = allow.find(x => x.file === rel && x.api === api && x.re.test(text));
          findings.push({ file: rel, line: i + 1, col: m.index + 1, api, text: text.slice(0, 160), allowed: ok || !!a, ...(a ? { reason: a.reason, owner: a.owner } : ok ? { reason: '行内 determinism-ok' } : {}) });
        }
      }
    });
  }
  const errors = findings.filter(f => !f.allowed);
  return { findings, errors, allowedCount: findings.length - errors.length, files: files.length };
}
