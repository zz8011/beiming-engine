import fs from 'node:fs';
import path from 'node:path';
import { isSkipped } from '../../core/context.mjs';
import { isArchive } from './_shared.mjs';

export const BASELINE_FILE = 'tests/governance/timing-fs-baseline.json';
const HELPER_EXEMPT_FILES = new Set(['core/foundation/atomic-fs.mjs']);
// 与 ctx.walk 的全局忽略（isSkipped）互补的本规则私有前缀；两者取并集，保证遍历范围与历史行为对齐。
const SKIP_PREFIXES = [
  'node_modules/', 'out/', '.venv/', '.git/', 'target/',
  'cases/vendor/', 'cases/source/', 'films/beiming-10s/src/', 'LICENSES/', 'docs/',
  'tests/governance/fixtures/',
];
const JS_FILE_RE = /\.(?:mjs|js)$/;
const TEST_FILE_RE = /\.test\.(?:mjs|js)$/;
const WATCHDOG_TOKEN_RE = /^\s*(?:timing-)?watchdog\s*:\s*(.*)$/i;
// 裸计时调用允许可选链 setTimeout?.( / delay?.(；命中文本的 api 名在 push 时解析到 ev.api。
const TIMING_CALL_RE = /(?<![.\w$])(?:setTimeout|setInterval|delay|sleep)\s*(?:\?\s*\.\s*)?\(/g;
// globalThis/global/window 上的计时调用（含可选链），与是否 import 无关。
const GLOBAL_TIMER_RE = /(?<![.\w$])(?:globalThis|global|window)(?:\s*(?:\?\s*)?\.\s*)*(?:setTimeout|setInterval)(?![\w$])\s*(?:\?\s*\.\s*)?\(/g;
const MOCK_TIMERS_ENABLE_RE = /\bmock\.timers\.enable\s*\(/g;
const MOCK_TIMERS_RESET_RE = /\bmock\.timers\.reset\s*\(/g;
const ALL_MOCKED_APIS = new Set(['setTimeout', 'setInterval', 'Date', 'setImmediate']);
const KNOWN_TIMER_OPTIONS = new Set(['apis', 'now']);
const WALL_CLOCK_RE = /(?:Date|performance)\.now\s*\(\s*\)\s*(?:[-+*/<>]=?|===?|!==?)|[-+*/<>]=?\s*(?:Date|performance)\.now\s*\(\s*\)|\b(?:t0|t1|start|started|begin|deadline|elapsed|duration|dt|took|cost)\w*\s*=\s*(?:Date|performance)\.now\s*\(\s*\)/g;
const RAW_FS_RE = /(?<![.\w$])(?:renameSync|rmSync)\s*\(|\b(?:fs|syncFs|fsp|fsPromises|promises)\.(?:rename|rm|renameSync|rmSync)\s*\(/g;
// ESM import 解析：语句内不允许出现引号/分号，防止跨语句吞噬（多行花括号子句可跨行）。
const IMPORT_RE = /^[ \t]*import[ \t]+(?!\()([^;'"]*?)[ \t]+from[ \t]*(['"])(node:)?(fs|fs\/promises|timers|timers\/promises)\2/gm;
const STAR_CLAUSE_RE = /^\*[ \t]+as[ \t]+([A-Za-z_$][\w$]*)$/;
const DEFAULT_NAMED_CLAUSE_RE = /^([A-Za-z_$][\w$]*)[ \t]*,[ \t]*([\s\S]*)$/;
const NAMED_CLAUSE_RE = /^\{([\s\S]*)\}$/;
const NAMED_ITEM_RE = /^([A-Za-z_$][\w$]*)(?:[ \t]+as[ \t]+([A-Za-z_$][\w$]*))?$/;
const FS_RM_NAMES = new Set(['rm', 'rename']);
const FS_RM_SYNC_NAMES = new Set(['rmSync', 'renameSync']);
const TIMER_CALL_NAMES = new Set(['setTimeout', 'setInterval']);
const CONTROL_HEADER_WORDS = new Set(['if', 'while', 'for', 'with']);
const REGEX_PREV_TOKENS = new Set(['(', '[', '{', ',', ';', '=', ':', '?', '!', '&', '|', '^', '~', '+', '-', '*', '%', '<', '>']);
const REGEX_PREV_WORDS = new Set(['return', 'throw', 'case', 'yield', 'await', 'typeof', 'void', 'delete', 'in', 'of', 'new', 'else', 'do']);
const STATIC_APIS_ARRAY_RE = /^\[\s*(?:'[^'\\\n]*'|"[^"\\\n]*")(?:\s*,\s*(?:'[^'\\\n]*'|"[^"\\\n]*"))*\s*,?\s*\]$/;
const STRING_ITEM_RE = /'([^'\\\n]*)'|"([^"\\\n]*)"/g;
const SEMANTIC_CHAR_RE = /[A-Za-z0-9\u4e00-\u9fff]/g;
const TRANSIENT_TEST_FILM = /^(?:p06t-[a-z]+-\d+-\d+|c-e2e(?:-v)?-\d+)$/;

/**
 * 轻量 JS 词法扫描（确定性、无回溯）：
 * - code：字符串/模板文本/正则/注释全部替换为等长空格（换行保留），用于结构与偏移计算；
 * - raw：仅注释替换为空格，字符串保留，用于读出 apis: [...] 与 import 子句的字面量；
 * - comments：每个下标对应源码行，元素为该行**真实注释 token** 的文本（字符串里的伪注释不入列）；
 * - lexErrors：EOF 未闭合的字符串/模板/块注释/正则（fail-closed，绝不静默吞噬后续源码）。
 *
 * 控制头消歧：追踪 if/while/for/with 紧跟的 (...) 括号栈——闭合该控制头的 `)` 之后的 `/`
 * 按正则字面量解析（含 [...] 字符类与 \/ 转义），修复 `if (a) /"/.test(b)` 被误判除号后
 * `"` 吞噬至 EOF 的漏洞；其余前缀 token（=、(、[、{、,、;、:、?、!、return、=> 等）维持正则判定。
 */
export function lexSource(src) {
  const n = src.length;
  const code = [];
  const raw = [];
  const comments = [];
  const lexErrors = [];
  const tplStack = [];
  const parenStack = [];
  let lineIdx = 0;
  let i = 0;
  let prevSig = '';
  let prevWord = '';
  let wordPrefix = '';
  let regexAfterControlParen = false;

  const advance = (ch) => { if (ch === '\n') lineIdx += 1; };
  const blankOf = (ch) => (ch === '\n' ? '\n' : ' ');
  const emitCode = (ch) => { code.push(ch); raw.push(ch); advance(ch); };
  const emitBlank = (ch) => { const c = blankOf(ch); code.push(c); raw.push(c); advance(ch); };
  const emitStr = (ch) => { code.push(blankOf(ch)); raw.push(ch); advance(ch); };
  const addComment = (text) => { if (text) (comments[lineIdx] ??= []).push(text); };
  const canStartRegex = () => prevSig === '' || REGEX_PREV_TOKENS.has(prevSig)
    // 属性名语境（c.in / c.of）不是正则前缀：要求词首前一个有效字符不是 `.`。
    || (REGEX_PREV_WORDS.has(prevWord) && wordPrefix !== '.')
    || regexAfterControlParen;

  /** 模板字符串主体扫描：返回 'closed'（遇 ` 收尾）、'expr'（遇 ${ 转表达式）或 'eof'。 */
  const scanTemplateChunk = () => {
    while (i < n) {
      const ch = src[i];
      if (ch === '\\') { emitStr(ch); i += 1; if (i < n) { emitStr(src[i]); i += 1; } continue; }
      if (ch === '`') { emitStr(ch); i += 1; prevSig = '`'; prevWord = ''; return 'closed'; }
      if (ch === '$' && src[i + 1] === '{') {
        code.push(' ', ' ');
        raw.push('$', '{');
        i += 2;
        tplStack.push(0);
        prevSig = '{';
        prevWord = '';
        return 'expr';
      }
      emitStr(ch);
      i += 1;
    }
    return 'eof';
  };

  while (i < n) {
    const ch = src[i];
    const next = src[i + 1];
    if (ch === '/' && next === '/') {
      let text = '';
      emitBlank('/'); emitBlank('/'); i += 2;
      while (i < n && src[i] !== '\n') { text += src[i]; emitBlank(src[i]); i += 1; }
      addComment(text);
      continue;
    }
    if (ch === '/' && next === '*') {
      const startLine = lineIdx;
      let text = '';
      emitBlank('/'); emitBlank('*'); i += 2;
      let closed = false;
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) {
        if (src[i] === '\n') { addComment(text); text = ''; }
        text += src[i];
        emitBlank(src[i]);
        i += 1;
      }
      if (i < n) { closed = true; emitBlank('*'); emitBlank('/'); i += 2; }
      if (!closed) lexErrors.push({ kind: 'block-comment', line: startLine + 1 });
      addComment(text);
      continue;
    }
    if (ch === '\'' || ch === '"') {
      const quote = ch;
      const startLine = lineIdx;
      emitStr(ch); i += 1;
      let closed = false;
      while (i < n) {
        const c = src[i];
        if (c === '\\') { emitStr(c); i += 1; if (i < n) { emitStr(src[i]); i += 1; } continue; }
        emitStr(c); i += 1;
        if (c === quote) { closed = true; break; }
      }
      if (!closed) lexErrors.push({ kind: 'string', line: startLine + 1 });
      prevSig = quote; prevWord = '';
      regexAfterControlParen = false;
      continue;
    }
    if (ch === '`') {
      emitStr(ch); i += 1;
      const state = scanTemplateChunk();
      if (state === 'eof') lexErrors.push({ kind: 'template', line: lineIdx + 1 });
      regexAfterControlParen = false;
      continue;
    }
    if (ch === '/' && canStartRegex()) {
      const startLine = lineIdx;
      let inClass = false;
      emitStr(ch); i += 1;
      let closed = false;
      while (i < n) {
        const c = src[i];
        if (c === '\n') break; // 行尾未闭合按除法表达式容错，不记错（JS 正则不能跨行）
        if (c === '\\') { emitStr(c); i += 1; if (i < n) { emitStr(src[i]); i += 1; } continue; }
        if (c === '[') inClass = true;
        else if (c === ']') inClass = false;
        emitStr(c); i += 1;
        if (c === '/' && !inClass) { closed = true; break; }
      }
      // EOF 仍未闭合的正则字面量：语法上必错，fail-closed 上报，绝不静默吞掉后续源码。
      if (!closed && i >= n) lexErrors.push({ kind: 'regex', line: startLine + 1 });
      while (i < n && /[a-z]/i.test(src[i])) { emitStr(src[i]); i += 1; }
      prevSig = '/'; prevWord = '';
      regexAfterControlParen = false;
      continue;
    }
    if (ch === '{' && tplStack.length) {
      tplStack[tplStack.length - 1] += 1;
    } else if (ch === '}' && tplStack.length) {
      if (tplStack[tplStack.length - 1] === 0) {
        tplStack.pop();
        code.push(' '); raw.push('}');
        i += 1;
        if (scanTemplateChunk() === 'eof') lexErrors.push({ kind: 'template', line: lineIdx + 1 });
        continue;
      }
      tplStack[tplStack.length - 1] -= 1;
    }
    emitCode(ch);
    if (/[A-Za-z0-9_$]/.test(ch)) {
      if (!/[A-Za-z0-9_$]/.test(prevSig)) wordPrefix = prevSig;
      prevWord = /[A-Za-z0-9_$]/.test(prevSig) ? prevWord + ch : ch;
      prevSig = ch;
    } else if (!/\s/.test(ch)) {
      if (ch === '(') {
        parenStack.push(CONTROL_HEADER_WORDS.has(prevWord) ? 'ctl' : 'plain');
        regexAfterControlParen = false;
      } else if (ch === ')') {
        regexAfterControlParen = parenStack.pop() === 'ctl';
      } else {
        regexAfterControlParen = false;
      }
      prevSig = ch;
      prevWord = '';
    }
    i += 1;
  }
  // `${` 表达式内直接 EOF：模板未收尾，fail-closed。
  if (tplStack.length) lexErrors.push({ kind: 'template', line: lineIdx + 1 });
  return { code: code.join(''), raw: raw.join(''), comments, lexErrors };
}

/** 剥离 JS 注释、字符串与正则字面量（保留换行对齐行号，保留模板表达式 `${...}` 内部代码）。 */
export function stripCommentsAndStrings(src) {
  return lexSource(src).code;
}

/** watchdog 理由：去空白后 >= 4 字符且至少含 2 个语义字符（字母/数字/汉字），拒空白与纯符号填充。 */
function isValidWatchdogReason(reason) {
  const trimmed = reason.trim();
  if (trimmed.length < 4) return false;
  const semantic = trimmed.match(SEMANTIC_CHAR_RE);
  return (semantic ? semantic.length : 0) >= 2;
}

function lineHasValidWatchdog(comments, idx) {
  for (const text of comments[idx] ?? []) {
    const m = WATCHDOG_TOKEN_RE.exec(text);
    if (m && isValidWatchdogReason(m[1])) return true;
  }
  return false;
}

/** 仅真实注释 token 可豁免；上一行必须是无任何代码 token 的纯注释行，行尾注释不得串扰下一行。 */
function isWatchdogAnnotated(comments, codeLines, idx) {
  if (lineHasValidWatchdog(comments, idx)) return true;
  if (idx === 0) return false;
  if (/\S/.test(codeLines[idx - 1] ?? '')) return false;
  return lineHasValidWatchdog(comments, idx - 1);
}

/** 在去字符串/注释的 code 上做括号平衡，返回与 openIdx 配对的收尾下标；未闭合返回 -1。 */
function findMatchingParen(code, openIdx) {
  let depth = 0;
  for (let i = openIdx; i < code.length; i += 1) {
    const ch = code[i];
    if (ch === '(' || ch === '[' || ch === '{') depth += 1;
    else if (ch === ')' || ch === ']' || ch === '}') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** apis 值必须是纯字符串字面量数组；含动态表达式/变量一律 fail-closed 返回空集。 */
function parseApisValue(text) {
  const trimmed = text.trim();
  if (!STATIC_APIS_ARRAY_RE.test(trimmed)) return new Set();
  const apis = new Set();
  STRING_ITEM_RE.lastIndex = 0;
  for (const m of trimmed.matchAll(STRING_ITEM_RE)) apis.add(m[1] ?? m[2]);
  return apis;
}

/** 从 rawArgs（注释已置空、字符串保留）解析单个对象属性键；仅接受标识符或无转义单/双引号字符串。 */
function readObjectKey(rawArgs, start, end) {
  let i = start;
  while (i < end && /\s/.test(rawArgs[i])) i += 1;
  if (i >= end) return null;
  const ch = rawArgs[i];
  if (ch === '\'' || ch === '"') {
    let j = i + 1;
    while (j < end && rawArgs[j] !== ch) {
      if (rawArgs[j] === '\\' || rawArgs[j] === '\n') return null;
      j += 1;
    }
    if (j >= end) return null;
    return { key: rawArgs.slice(i + 1, j), end: j + 1 };
  }
  if (/[A-Za-z_$]/.test(ch)) {
    let j = i + 1;
    while (j < end && /[A-Za-z0-9_$]/.test(rawArgs[j])) j += 1;
    return { key: rawArgs.slice(i, j), end: j };
  }
  return null;
}

/** 按顶层逗号切分对象字面量主体（利用已去注释/字符串的 codeArgs 追踪嵌套括号）。 */
function splitTopLevelEntries(codeArgs, start, end) {
  const entries = [];
  let depth = 0;
  let segStart = start;
  for (let i = start; i < end; i += 1) {
    const ch = codeArgs[i];
    if (ch === '(' || ch === '[' || ch === '{') depth += 1;
    else if (ch === ')' || ch === ']' || ch === '}') {
      if (depth === 0) return null;
      depth -= 1;
    } else if (ch === ',' && depth === 0) {
      entries.push([segStart, i]);
      segStart = i + 1;
    }
  }
  if (depth !== 0) return null;
  entries.push([segStart, end]);
  return entries;
}

/**
 * 括号平衡解析 mock.timers.enable(...) 的参数（不受行数限制，可越过内部注释与嵌套括号）：
 * - enable() 或仅含已知无害选项（now）的对象字面量 → Node 默认语义，全部 timer API；
 * - 显式静态 apis / 'apis' / "apis": [...] → 仅列出的 API；
 * - 括号未闭合 / 参数为变量或表达式 / 含 spread(...x) / 含未知或不可识别属性 / 重复键 / apis 不可静态解析 → fail-closed 空集（绝不回退全集）。
 */
function parseMockedApis(code, raw, openIdx) {
  const close = findMatchingParen(code, openIdx);
  if (close < 0) return new Set();
  const codeArgs = code.slice(openIdx + 1, close);
  const rawArgs = raw.slice(openIdx + 1, close);
  if (codeArgs.trim() === '') return new Set(ALL_MOCKED_APIS);
  const objStart = codeArgs.indexOf('{');
  if (objStart < 0 || /\S/.test(codeArgs.slice(0, objStart))) return new Set();
  const objEnd = findMatchingParen(codeArgs, objStart);
  if (objEnd < 0 || /\S/.test(codeArgs.slice(objEnd + 1))) return new Set();

  const entries = splitTopLevelEntries(codeArgs, objStart + 1, objEnd);
  if (!entries) return new Set();

  const seenKeys = new Set();
  let apisResult = null;
  for (const [entryStart, entryEnd] of entries) {
    let ks = entryStart;
    while (ks < entryEnd && /\s/.test(rawArgs[ks])) ks += 1;
    if (ks >= entryEnd) continue;
    // 含展开语法（...opts）无法静态确定被 mock 的 API 集合，必须 fail-closed。
    if (codeArgs.slice(ks, entryEnd).startsWith('...')) return new Set();

    const parsedKey = readObjectKey(rawArgs, ks, entryEnd);
    if (!parsedKey || !KNOWN_TIMER_OPTIONS.has(parsedKey.key) || seenKeys.has(parsedKey.key)) {
      return new Set();
    }
    let colonIdx = parsedKey.end;
    while (colonIdx < entryEnd && /\s/.test(codeArgs[colonIdx])) colonIdx += 1;
    if (codeArgs[colonIdx] !== ':') return new Set();

    seenKeys.add(parsedKey.key);
    if (parsedKey.key === 'apis') {
      apisResult = parseApisValue(rawArgs.slice(colonIdx + 1, entryEnd));
    }
  }
  return apisResult ?? new Set(ALL_MOCKED_APIS);
}

function activeMockedApis(mockStack) {
  const merged = new Set();
  for (const entry of mockStack) {
    for (const api of entry.apis) merged.add(api);
  }
  return merged;
}

function lineStartsOf(code) {
  const starts = [0];
  for (let i = 0; i < code.length; i += 1) if (code[i] === '\n') starts.push(i + 1);
  return starts;
}

function lineIndexOf(starts, offset) {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= offset) lo = mid; else hi = mid - 1;
  }
  return lo;
}

function pushMatches(re, code, type, events) {
  re.lastIndex = 0;
  for (const m of code.matchAll(re)) events.push({ offset: m.index, type, text: m[0] });
}

/** 区间去重后压入事件：同一调用只允许命中一次（RAW_FS_RE 与新导入感知检测可能重叠）。 */
function pushUniqueMatches(re, code, type, events, ranges, apiOf) {
  re.lastIndex = 0;
  for (const m of code.matchAll(re)) {
    const start = m.index;
    const end = start + m[0].length;
    if (ranges.some(([rs, re2]) => start < re2 && end > rs)) continue;
    ranges.push([start, end]);
    events.push({ offset: start, type, text: m[0], ...(apiOf ? { api: apiOf(m[0]) } : {}) });
  }
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const namesAlt = (names) => [...names].sort((a, b) => b.length - a.length).map(escapeRe).join('|');
const OPT_CHAIN = String.raw`\s*(?:\?\s*\.\s*)?`;
/** 成员访问点：普通 . 与可选链 ?. 均可。 */
const MEMBER_DOT = String.raw`\s*(?:\?\s*)?\.\s*`;
/** 解构/别名直调：rm(...) / rm?.(...) / mv(...)。 */
const bareCallPattern = (names) => `(?<![.\\w$])(?:${namesAlt(names)})${OPT_CHAIN}\\(`;
/** 命名空间/默认导入成员链：nodeFs.rmSync(...) / nodeFs?.promises?.rm?.(...) / fs.rm?.(...)。 */
const fsChainPattern = (names) => `(?<![.\\w$])(?:${namesAlt(names)})${MEMBER_DOT}(?:promises${MEMBER_DOT})?(?:rmSync|renameSync|rm|rename)(?![\\w$])${OPT_CHAIN}\\(`;
/** timers 命名空间成员链：timers.setTimeout(...) / timers?.setTimeout?.(...)。 */
const timerChainPattern = (names) => `(?<![.\\w$])(?:${namesAlt(names)})${MEMBER_DOT}(?:setTimeout|setInterval)(?![\\w$])${OPT_CHAIN}\\(`;
const leadingApi = (text) => /^[A-Za-z]+/.exec(text)[0];
const timerApiIn = (text) => /setTimeout|setInterval/.exec(text)[0];

/**
 * 解析文件内的 ESM import 绑定（仅 fs/fs/promises/timers/timers/promises，支持 node: 前缀、
 * 多行花括号子句、单/双引号、默认/命名空间/命名解构与别名）；只认真实导入，局部同名变量不误报。
 */
function parseImportBindings(raw) {
  const bindings = { fsBare: new Set(), fsNs: new Set(), timingBare: new Set(), timingNs: new Set() };
  IMPORT_RE.lastIndex = 0;
  for (const m of raw.matchAll(IMPORT_RE)) {
    const clause = m[1].trim();
    const module = m[4];
    const isFs = module === 'fs' || module === 'fs/promises';
    const addNamed = (imported, local) => {
      if (isFs) {
        if (module === 'fs' && FS_RM_SYNC_NAMES.has(imported)) bindings.fsBare.add(local);
        else if (FS_RM_NAMES.has(imported)) bindings.fsBare.add(local);
        else if (module === 'fs' && imported === 'promises') bindings.fsNs.add(local);
      } else if (TIMER_CALL_NAMES.has(imported)) {
        bindings.timingBare.add(local);
      }
    };
    const parseNamed = (inner) => {
      for (const item of inner.split(',')) {
        const t = item.trim();
        if (!t) continue;
        const im = NAMED_ITEM_RE.exec(t);
        if (!im) return; // 无法静态识别的条目：整个子句不作数，fail-closed 不加绑定
        addNamed(im[1], im[2] ?? im[1]);
      }
    };
    const star = STAR_CLAUSE_RE.exec(clause);
    if (star) {
      (isFs ? bindings.fsNs : bindings.timingNs).add(star[1]);
      continue;
    }
    if (clause.startsWith('{')) {
      const named = NAMED_CLAUSE_RE.exec(clause);
      if (named) parseNamed(named[1]);
      continue;
    }
    const defNamed = DEFAULT_NAMED_CLAUSE_RE.exec(clause);
    if (defNamed) {
      (isFs ? bindings.fsNs : bindings.timingNs).add(defNamed[1]);
      const rest = defNamed[2].trim();
      if (rest.startsWith('{')) {
        const named = NAMED_CLAUSE_RE.exec(rest);
        if (named) parseNamed(named[1]);
      } else {
        const star2 = STAR_CLAUSE_RE.exec(rest);
        if (star2) (isFs ? bindings.fsNs : bindings.timingNs).add(star2[1]);
      }
      continue;
    }
    // 纯默认导入：fs 的默认导出是命名空间对象；timers 的默认导出同样是计时器命名空间。
    if (/^[A-Za-z_$][\w$]*$/.test(clause)) {
      (isFs ? bindings.fsNs : bindings.timingNs).add(clause);
    }
  }
  return bindings;
}

/**
 * 判定 mock.timers.enable(...) 是否位于「不得授予豁免」的位置：
 * - 无花括号控制流单语句体：if/while/for/with (...) 之后，或 else/do 之后（两 token 间仅空白）；
 * - 单表达式箭头函数体：=> 之后（两 token 间仅空白，非 => { ... } 块体）。
 * 这些位置会随控制流条件/调用时机跳过执行，豁免入栈会泄漏到后续真实计时调用，一律 fail-closed。
 */
function isUnreliableEnablePosition(code, offset) {
  let j = offset - 1;
  while (j >= 0 && /\s/.test(code[j])) j -= 1;
  if (j < 0) return false;
  const ch = code[j];
  if (/[A-Za-z0-9_$]/.test(ch)) {
    let k = j;
    while (k >= 0 && /[A-Za-z0-9_$]/.test(code[k])) k -= 1;
    const word = code.slice(k + 1, j + 1);
    return word === 'else' || word === 'do';
  }
  if (ch === ')') {
    let depth = 0;
    let k = j;
    for (; k >= 0; k -= 1) {
      if (code[k] === ')') depth += 1;
      else if (code[k] === '(') {
        depth -= 1;
        if (depth === 0) break;
      }
    }
    if (k < 0) return false;
    let m = k - 1;
    while (m >= 0 && /\s/.test(code[m])) m -= 1;
    let s = m;
    while (s >= 0 && /[A-Za-z0-9_$]/.test(code[s])) s -= 1;
    return CONTROL_HEADER_WORDS.has(code.slice(s + 1, m + 1));
  }
  if (ch === '>') {
    let m = j - 1;
    while (m >= 0 && /\s/.test(code[m])) m -= 1;
    return code[m] === '=';
  }
  return false;
}

/** 扫描单个 JS/MJS 文件的时序违规与裸 fs 违规计数及首行号（按源码字符偏移顺序统一处理事件）。 */
export function scanTimingAndFs(rel, source) {
  const lex = lexSource(source);
  const code = lex.code;
  const codeLines = code.split('\n');
  const starts = lineStartsOf(code);
  const isTest = TEST_FILE_RE.test(rel);
  const skipFs = HELPER_EXEMPT_FILES.has(rel);
  const bindings = parseImportBindings(lex.raw);

  const events = [];
  const depthBefore = new Int32Array(code.length + 1);
  let depth = 0;
  for (let i = 0; i < code.length; i += 1) {
    depthBefore[i] = depth;
    const ch = code[i];
    if (ch === '{') depth += 1;
    else if (ch === '}' && depth > 0) {
      depth -= 1;
      events.push({ offset: i, type: 'close', depth });
    }
  }
  depthBefore[code.length] = depth;

  pushMatches(MOCK_TIMERS_ENABLE_RE, code, 'enable', events);
  for (const ev of events) {
    if (ev.type === 'enable') ev.open = code.indexOf('(', ev.offset);
  }
  pushMatches(MOCK_TIMERS_RESET_RE, code, 'reset', events);
  const fsRanges = [];
  const timingRanges = [];
  if (isTest) {
    pushUniqueMatches(TIMING_CALL_RE, code, 'timing', events, timingRanges, leadingApi);
    pushUniqueMatches(GLOBAL_TIMER_RE, code, 'timing', events, timingRanges, timerApiIn);
    if (bindings.timingNs.size) pushUniqueMatches(new RegExp(timerChainPattern(bindings.timingNs), 'g'), code, 'timing', events, timingRanges, timerApiIn);
    if (bindings.timingBare.size) pushUniqueMatches(new RegExp(bareCallPattern(bindings.timingBare), 'g'), code, 'timing', events, timingRanges, leadingApi);
    pushMatches(WALL_CLOCK_RE, code, 'wall', events);
  }
  if (!skipFs) {
    pushUniqueMatches(RAW_FS_RE, code, 'fs', events, fsRanges);
    if (bindings.fsNs.size) pushUniqueMatches(new RegExp(fsChainPattern(bindings.fsNs), 'g'), code, 'fs', events, fsRanges);
    if (bindings.fsBare.size) pushUniqueMatches(new RegExp(bareCallPattern(bindings.fsBare), 'g'), code, 'fs', events, fsRanges);
  }
  for (const ev of events) if (ev.depth === undefined) ev.depth = depthBefore[ev.offset];
  events.sort((a, b) => a.offset - b.offset);

  let timing = 0;
  let rawFs = 0;
  let firstTimingLine = 0;
  let firstFsLine = 0;
  const mockStack = [];

  for (const ev of events) {
    if (ev.type === 'close') {
      while (mockStack.length && mockStack[mockStack.length - 1].depth > ev.depth) mockStack.pop();
      continue;
    }
    if (ev.type === 'enable') {
      // 无花括号控制流/单表达式箭头体内的 enable 不授予任何豁免（fail-closed 不入栈）。
      if (!isUnreliableEnablePosition(code, ev.offset)) {
        mockStack.push({ depth: ev.depth, apis: parseMockedApis(code, lex.raw, ev.open) });
      }
      continue;
    }
    if (ev.type === 'reset') {
      // Node 语义上 reset() 重置该 mock 上下文全部计时器：清掉所有外层残留的豁免，
      // 保证嵌套块（finally/子块）里的 reset 之后外层真实计时调用绝不被误豁免。
      mockStack.length = 0;
      continue;
    }
    const lineIdx = lineIndexOf(starts, ev.offset);
    const line = codeLines[lineIdx] ?? '';
    if (/\bfunction\s*\*?\s*$/.test(line.slice(0, ev.offset - starts[lineIdx]))) continue;
    if (ev.type === 'fs') {
      rawFs += 1;
      if (!firstFsLine) firstFsLine = lineIdx + 1;
      continue;
    }
    if (isWatchdogAnnotated(lex.comments, codeLines, lineIdx)) continue;
    const mocked = mockStack.length ? activeMockedApis(mockStack) : null;
    if (ev.type === 'timing') {
      if (mocked && mocked.has(ev.api)) continue;
    } else if (mocked && mocked.has('Date') && ev.text.includes('Date.now') && !ev.text.includes('performance.now')) {
      continue;
    }
    timing += 1;
    if (!firstTimingLine) firstTimingLine = lineIdx + 1;
  }
  return { timing, rawFs, firstTimingLine, firstFsLine, lexErrors: lex.lexErrors };
}

function loadBaseline(ctx) {
  if (!ctx.exists(BASELINE_FILE)) return { ok: true, files: {} };
  let parsed;
  try { parsed = ctx.readJson(BASELINE_FILE); } catch (err) {
    return { ok: false, error: `无法解析 ${BASELINE_FILE}：${err.message}` };
  }
  if (!parsed || typeof parsed !== 'object' || !parsed.files || typeof parsed.files !== 'object' || Array.isArray(parsed.files)) {
    return { ok: false, error: `${BASELINE_FILE} 缺少合法的 files 对象` };
  }
  for (const [rel, entry] of Object.entries(parsed.files)) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      return { ok: false, error: `${BASELINE_FILE} 中 ${rel} 条目须为对象` };
    }
    for (const [k, v] of Object.entries(entry)) {
      if ((k !== 'timing' && k !== 'rawFs') || !Number.isInteger(v) || v <= 0) {
        return { ok: false, error: `${BASELINE_FILE} 中 ${rel}.${k} 须为正整数（清零项须移出基线）` };
      }
    }
  }
  return { ok: true, files: parsed.files };
}

/** 与 ctx.walk 同源的瞬态测试影片目录判断（untracked 的 films/p06t-* / c-e2e-*）。 */
function isUntrackedTransientTestFilmDir(ctx, rel) {
  const segs = rel.split('/');
  if (segs[0] !== 'films' || segs.length !== 2 || !TRANSIENT_TEST_FILM.test(segs[1])) return false;
  const probe = () => {
    const r = ctx.git ? ctx.git(['ls-files', '--', rel]) : { ok: false, stdout: '' };
    return !(r.ok && r.stdout.trim());
  };
  return ctx.memo ? ctx.memo(`timing-fs:transient:${rel}`, probe) : probe();
}

/**
 * symlink 分类（fail-closed 但不误伤合法占位）：
 * - 原始目标（readlink，未解析）落在仓库内 → 'inside'：一律不跟随读取；含 tracked 的本地资产
 *   占位悬空链接（如 packages/r3d bench 的 media 链接），其不存在也不构成仓库外泄通道；
 * - 原始目标在仓库外（或读不到原始目标）→ realpath 实测：落在仓库内仍 'inside'，
 *   落在仓库外 → 'outside'，解析失败（悬空）→ 'dangling'，后两者一律 error。
 */
function classifySymlink(fsP, absLink, rootAbs) {
  const inRepo = (p) => {
    const relToRoot = path.relative(rootAbs, p);
    return relToRoot === '' || (!relToRoot.startsWith('..') && !path.isAbsolute(relToRoot));
  };
  try {
    const rawTarget = fsP.readlinkSync(absLink);
    if (inRepo(path.resolve(path.dirname(absLink), rawTarget))) return 'inside';
  } catch { /* 读不到原始目标（如注入桩），直接 realpath 实测 */ }
  let real;
  try { real = fsP.realpathSync(absLink); } catch { return 'dangling'; }
  return inRepo(real) ? 'inside' : 'outside';
}

/**
 * 独立严格目录遍历（P1-1：绝不复用会静默吞错的共享遍历）：
 * - readdirSync/lstatSync/realpathSync 抛错（chmod 000 目录 EACCES 等）→ level:'error' fail-closed；
 * - symlink 一律不跟随读取：仓外/悬空 → error；仓库内合法 symlink → info 记录后跳过（目标在真实路径照常扫描）；
 * - 忽略集合 = ctx.walk 的 isSkipped ∪ 本规则 SKIP_PREFIXES，与历史扫描范围完全对齐。
 */
function collectFiles(ctx, fsP, findings) {
  const rootAbs = ctx.root ?? ctx.abs('.');
  const files = [];
  const notes = [];
  const go = (rel) => {
    const abs = rel === '.' ? rootAbs : path.join(rootAbs, ...rel.split('/'));
    let ents;
    try {
      ents = fsP.readdirSync(abs, { withFileTypes: true });
    } catch (err) {
      findings.push({
        level: 'error',
        file: rel,
        message: `目录不可读，按 fail-closed 记为违规（${err?.code ?? err?.message ?? 'unknown'}）`,
        hint: '修复该目录的权限后重跑；门禁不允许静默跳过不可读目录',
      });
      return;
    }
    for (const ent of ents) {
      const child = rel === '.' ? ent.name : `${rel}/${ent.name}`;
      if (isSkipped(child)) continue;
      if (SKIP_PREFIXES.some((pre) => child === pre.slice(0, -1) || child.startsWith(pre))) continue;
      if (isUntrackedTransientTestFilmDir(ctx, child)) continue;
      const absChild = path.join(abs, ent.name);
      let lst;
      try {
        lst = fsP.lstatSync(absChild);
      } catch (err) {
        findings.push({
          level: 'error',
          file: child,
          message: `无法 lstat，按 fail-closed 记为违规（${err?.code ?? err?.message ?? 'unknown'}）`,
          hint: '修复后重跑；门禁不允许静默跳过无法 stat 的条目',
        });
        continue;
      }
      if (lst.isSymbolicLink()) {
        const kind = classifySymlink(fsP, absChild, rootAbs);
        if (kind === 'inside') {
          notes.push({
            level: 'info',
            file: child,
            message: '仓库内 symlink 已跳过且不跟随读取；其目标文件在真实路径照常扫描',
            hint: '如需纳入门禁扫描请改为实体文件或硬链接',
          });
        } else {
          findings.push({
            level: 'error',
            file: child,
            message: kind === 'dangling'
              ? '悬空 symlink（realpath 目标不存在），按 fail-closed 记为违规'
              : '指向仓库外部的 symlink，按 fail-closed 记为违规（严禁跟随读取）',
            hint: '删除该 symlink 或改为实体文件后重跑',
          });
        }
        continue;
      }
      if (lst.isDirectory()) { go(child); continue; }
      if (lst.isFile() && JS_FILE_RE.test(child) && !isArchive(child)) files.push(child);
    }
  };
  go('.');
  return { files: files.sort(), notes };
}

export default {
  id: 'core.timing-fs-hygiene',
  title: '时序敏感测试与裸 rename/rm 只减不增棘轮门禁',
  run(ctx, opts = {}) {
    const baseline = loadBaseline(ctx);
    if (!baseline.ok) {
      return [{ level: 'error', file: BASELINE_FILE, message: baseline.error, hint: `修正 ${BASELINE_FILE} 格式` }];
    }

    // 读失败/遍历失败一律 fail-closed 报错：不可读目录、仓外/悬空 symlink 不得被静默跳过而让门禁假通过。
    const fsP = opts.fs ?? fs;
    const readFile = opts.readFile ?? ((rel) => ctx.read(rel));
    const out = [];
    const { files, notes } = collectFiles(ctx, fsP, out);
    const actual = new Map();
    for (const rel of files) {
      let text;
      try {
        text = readFile(rel);
      } catch (err) {
        out.push({
          level: 'error',
          file: rel,
          message: `无法读取文件，按 fail-closed 记为违规（${err?.code ?? err?.message ?? 'unknown'}）`,
          hint: '修复该文件的权限/编码后重跑；门禁不允许静默跳过不可读文件',
        });
        continue;
      }
      if (typeof text !== 'string') {
        out.push({
          level: 'error',
          file: rel,
          message: '读取结果不是文本，按 fail-closed 记为违规',
          hint: '确认该文件为 UTF-8 文本后重跑',
        });
        continue;
      }
      const hit = scanTimingAndFs(rel, text);
      if (hit.timing > 0 || hit.rawFs > 0) actual.set(rel, hit);
      for (const le of hit.lexErrors) {
        const kindLabel = { string: '字符串', template: '模板字符串', 'block-comment': '块注释', regex: '正则字面量' }[le.kind] ?? le.kind;
        out.push({
          level: 'error',
          file: rel,
          line: le.line,
          message: `EOF 未闭合${kindLabel}，按 fail-closed 记为违规（词法层绝不静默吞噬后续源码）`,
          hint: '补全闭合符号后重跑',
        });
      }
    }
    out.push(...notes);

    const seen = new Set([...actual.keys(), ...Object.keys(baseline.files)]).values();
    for (const rel of [...seen].sort()) {
      const hit = actual.get(rel) ?? { timing: 0, rawFs: 0, firstTimingLine: 0, firstFsLine: 0 };
      const base = baseline.files[rel] ?? {};
      for (const [metric, label, line, hint] of [
        ['timing', '裸定时器/墙钟差值', hit.firstTimingLine, '改用 mock.timers / 屏障同步 / 注入时钟，或仅对防挂死看门狗补充 // watchdog: <非断言尺子原因>'],
        ['rawFs', '裸 rename/rm', hit.firstFsLine, '改用 core/foundation/atomic-fs.mjs 的 fsRetryRename/fsRetryRm（或同步版）或 tests/ci/helpers.mjs 的 removeTempDir'],
      ]) {
        const cur = hit[metric];
        const cap = base[metric] ?? 0;
        if (cur > cap) {
          out.push({
            level: 'error',
            file: rel,
            ...(line ? { line } : {}),
            message: cap === 0
              ? `新增${label}违规 ${cur} 处（新文件/已清零项零豁免）`
              : `${label}超过棘轮基线：当前 ${cur} > 基线 ${cap}`,
            hint,
          });
        } else if (cur < cap) {
          out.push({
            level: 'error',
            file: BASELINE_FILE,
            message: `${rel} 的 ${metric} 已降至 ${cur} < 基线 ${cap}，请同步下调基线锁死战果${cur === 0 ? '（清零项须移出）' : ''}`,
            hint: `更新 ${BASELINE_FILE} 中 ${rel}.${metric} 为 ${cur === 0 ? '删除' : cur}`,
          });
        }
      }
    }

    if (!out.some((f) => f.level === 'error')) {
      out.push({
        level: 'info',
        message: `timing-fs 棘轮基线锁定 ${Object.keys(baseline.files).length} 个存量文件，0 新增，0 超标，0 待下调`,
      });
    }
    return out;
  },
};
