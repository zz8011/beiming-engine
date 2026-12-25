import { isArchive } from './_shared.mjs';

export const BASELINE_FILE = 'tests/governance/timing-fs-baseline.json';
const HELPER_EXEMPT_FILES = new Set(['core/foundation/atomic-fs.mjs']);
const SKIP_PREFIXES = [
  'node_modules/', 'out/', '.venv/', '.git/', 'target/',
  'cases/vendor/', 'cases/source/', 'films/beiming-10s/src/', 'LICENSES/', 'docs/',
  'tests/governance/fixtures/',
];
const JS_FILE_RE = /\.(?:mjs|js)$/;
const TEST_FILE_RE = /\.test\.(?:mjs|js)$/;
const WATCHDOG_TOKEN_RE = /^\s*(?:timing-)?watchdog\s*:\s*(.*)$/i;
const TIMING_CALL_RE = /(?<![.\w$])(?:setTimeout|setInterval|delay|sleep)\s*\(/g;
const MOCK_TIMERS_ENABLE_RE = /\bmock\.timers\.enable\s*\(/g;
const MOCK_TIMERS_RESET_RE = /\bmock\.timers\.reset\s*\(/g;
const ALL_MOCKED_APIS = new Set(['setTimeout', 'setInterval', 'Date', 'setImmediate']);
const KNOWN_TIMER_OPTIONS = new Set(['apis', 'now']);
const WALL_CLOCK_RE = /(?:Date|performance)\.now\s*\(\s*\)\s*(?:[-+*/<>]=?|===?|!==?)|[-+*/<>]=?\s*(?:Date|performance)\.now\s*\(\s*\)|\b(?:t0|t1|start|started|begin|deadline|elapsed|duration|dt|took|cost)\w*\s*=\s*(?:Date|performance)\.now\s*\(\s*\)/g;
const RAW_FS_RE = /(?<![.\w$])(?:renameSync|rmSync)\s*\(|\b(?:fs|syncFs|fsp|fsPromises|promises)\.(?:rename|rm|renameSync|rmSync)\s*\(/g;
const REGEX_PREV_TOKENS = new Set(['(', '[', '{', ',', ';', '=', ':', '?', '!', '&', '|', '^', '~', '+', '-', '*', '%', '<', '>']);
const REGEX_PREV_WORDS = new Set(['return', 'throw', 'case', 'yield', 'await', 'typeof', 'void', 'delete', 'in', 'of', 'new', 'else', 'do']);
const STATIC_APIS_ARRAY_RE = /^\[\s*(?:'[^'\\\n]*'|"[^"\\\n]*")(?:\s*,\s*(?:'[^'\\\n]*'|"[^"\\\n]*"))*\s*,?\s*\]$/;
const STRING_ITEM_RE = /'([^'\\\n]*)'|"([^"\\\n]*)"/g;
const SEMANTIC_CHAR_RE = /[A-Za-z0-9\u4e00-\u9fff]/g;

/**
 * 轻量 JS 词法扫描（确定性、无回溯）：
 * - code：字符串/模板文本/正则/注释全部替换为等长空格（换行保留），用于结构与偏移计算；
 * - raw：仅注释替换为空格，字符串保留，用于读出 apis: [...] 的字面量；
 * - comments：每个下标对应源码行，元素为该行**真实注释 token** 的文本（字符串里的伪注释不入列）。
 */
export function lexSource(src) {
  const n = src.length;
  const code = [];
  const raw = [];
  const comments = [];
  const tplStack = [];
  let lineIdx = 0;
  let i = 0;
  let prevSig = '';
  let prevWord = '';

  const advance = (ch) => { if (ch === '\n') lineIdx += 1; };
  const blankOf = (ch) => (ch === '\n' ? '\n' : ' ');
  const emitCode = (ch) => { code.push(ch); raw.push(ch); advance(ch); };
  const emitBlank = (ch) => { const c = blankOf(ch); code.push(c); raw.push(c); advance(ch); };
  const emitStr = (ch) => { code.push(blankOf(ch)); raw.push(ch); advance(ch); };
  const addComment = (text) => { if (text) (comments[lineIdx] ??= []).push(text); };
  const canStartRegex = () => prevSig === '' || REGEX_PREV_TOKENS.has(prevSig) || REGEX_PREV_WORDS.has(prevWord);

  const scanTemplateChunk = () => {
    while (i < n) {
      const ch = src[i];
      if (ch === '\\') { emitStr(ch); i += 1; if (i < n) { emitStr(src[i]); i += 1; } continue; }
      if (ch === '`') { emitStr(ch); i += 1; prevSig = '`'; prevWord = ''; return; }
      if (ch === '$' && src[i + 1] === '{') {
        code.push(' ', ' ');
        raw.push('$', '{');
        i += 2;
        tplStack.push(0);
        prevSig = '{';
        prevWord = '';
        return;
      }
      emitStr(ch);
      i += 1;
    }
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
      let text = '';
      emitBlank('/'); emitBlank('*'); i += 2;
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) {
        if (src[i] === '\n') { addComment(text); text = ''; }
        text += src[i];
        emitBlank(src[i]);
        i += 1;
      }
      if (i < n) { emitBlank('*'); emitBlank('/'); i += 2; }
      addComment(text);
      continue;
    }
    if (ch === '\'' || ch === '"') {
      const quote = ch;
      emitStr(ch); i += 1;
      while (i < n) {
        const c = src[i];
        if (c === '\\') { emitStr(c); i += 1; if (i < n) { emitStr(src[i]); i += 1; } continue; }
        emitStr(c); i += 1;
        if (c === quote) break;
      }
      prevSig = quote; prevWord = '';
      continue;
    }
    if (ch === '`') {
      emitStr(ch); i += 1;
      scanTemplateChunk();
      continue;
    }
    if (ch === '/' && canStartRegex()) {
      let inClass = false;
      emitStr(ch); i += 1;
      while (i < n) {
        const c = src[i];
        if (c === '\n') break;
        if (c === '\\') { emitStr(c); i += 1; if (i < n) { emitStr(src[i]); i += 1; } continue; }
        if (c === '[') inClass = true;
        else if (c === ']') inClass = false;
        emitStr(c); i += 1;
        if (c === '/' && !inClass) break;
      }
      while (i < n && /[a-z]/i.test(src[i])) { emitStr(src[i]); i += 1; }
      prevSig = '/'; prevWord = '';
      continue;
    }
    if (ch === '{' && tplStack.length) {
      tplStack[tplStack.length - 1] += 1;
    } else if (ch === '}' && tplStack.length) {
      if (tplStack[tplStack.length - 1] === 0) {
        tplStack.pop();
        code.push(' '); raw.push('}');
        i += 1;
        scanTemplateChunk();
        continue;
      }
      tplStack[tplStack.length - 1] -= 1;
    }
    emitCode(ch);
    if (/[A-Za-z0-9_$]/.test(ch)) {
      prevWord = /[A-Za-z0-9_$]/.test(prevSig) ? prevWord + ch : ch;
      prevSig = ch;
    } else if (!/\s/.test(ch)) {
      prevSig = ch;
      prevWord = '';
    }
    i += 1;
  }
  return { code: code.join(''), raw: raw.join(''), comments };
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

/** 扫描单个 JS/MJS 文件的时序违规与裸 fs 违规计数及首行号（按源码字符偏移顺序统一处理事件）。 */
export function scanTimingAndFs(rel, source) {
  const lex = lexSource(source);
  const code = lex.code;
  const codeLines = code.split('\n');
  const starts = lineStartsOf(code);
  const isTest = TEST_FILE_RE.test(rel);
  const skipFs = HELPER_EXEMPT_FILES.has(rel);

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
  if (isTest) {
    pushMatches(TIMING_CALL_RE, code, 'timing', events);
    pushMatches(WALL_CLOCK_RE, code, 'wall', events);
  }
  if (!skipFs) pushMatches(RAW_FS_RE, code, 'fs', events);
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
      mockStack.push({ depth: ev.depth, apis: parseMockedApis(code, lex.raw, ev.open) });
      continue;
    }
    if (ev.type === 'reset') {
      while (mockStack.length && mockStack[mockStack.length - 1].depth >= ev.depth) mockStack.pop();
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
      if (mocked && mocked.has(ev.text.replace(/\s*\($/, ''))) continue;
    } else if (mocked && mocked.has('Date') && ev.text.includes('Date.now') && !ev.text.includes('performance.now')) {
      continue;
    }
    timing += 1;
    if (!firstTimingLine) firstTimingLine = lineIdx + 1;
  }
  return { timing, rawFs, firstTimingLine, firstFsLine };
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

export default {
  id: 'core.timing-fs-hygiene',
  title: '时序敏感测试与裸 rename/rm 只减不增棘轮门禁',
  run(ctx, opts = {}) {
    const baseline = loadBaseline(ctx);
    if (!baseline.ok) {
      return [{ level: 'error', file: BASELINE_FILE, message: baseline.error, hint: `修正 ${BASELINE_FILE} 格式` }];
    }

    // 读失败一律 fail-closed 报错：不可读文件不得被静默跳过而让门禁假通过。
    const readFile = opts.readFile ?? ((rel) => ctx.read(rel));
    const allFiles = ctx.memo('timing-fs:all-files', () => ctx.walk('.'));
    const actual = new Map();
    const out = [];
    for (const rel of allFiles) {
      if (!JS_FILE_RE.test(rel) || isArchive(rel) || SKIP_PREFIXES.some(pre => rel.startsWith(pre))) continue;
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
    }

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

    if (!out.length) {
      out.push({
        level: 'info',
        message: `timing-fs 棘轮基线锁定 ${Object.keys(baseline.files).length} 个存量文件，0 新增，0 超标，0 待下调`,
      });
    }
    return out;
  },
};
