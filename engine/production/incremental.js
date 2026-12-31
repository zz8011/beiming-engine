// 北冥引擎 · 增量编译依赖分析与保守失效（Fail-Closed）契约
// 规则：未显式声明纯局部时钟（dependencies.clock === 'local'）或存在全局时间 / 前序状态 / 共享资产 / 随机流 / 音频 / 全局参数耦合的镜头，
// 一律保守失效（宁可重算，绝不静默复用脏缓存）。
// 页面经 timeline.js 直接 import 本模块：这里不能出现任何 Node 内置依赖（node:crypto 会让浏览器端整张模块图解析失败），
// 摘要用 engine/core/hash.js 的纯 JS SHA-256，与 node:crypto 逐位相同。
import { sha256Hex } from '../core/hash.js';

const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const isTextList = v => Array.isArray(v) && v.every(x => typeof x === 'string');

export const CLOCK_DOMAINS = ['local', 'global'];
export const DEPENDENCY_FIELDS = ['clock', 'priorState', 'sharedAssets', 'randomStream', 'audio', 'globalParams', 'overlayIsolated'];

/** 键排序后的确定性 JSON 序列化（与 timeline.js 的 stableStringify 同一规范）。 */
function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (isObj(value)) {
    return `{${Object.keys(value).sort().filter(k => value[k] !== undefined)
      .map(k => `${JSON.stringify(k)}:${stableJson(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

const escapeRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const GLOBAL_TIME_PARAM_RE = /^[$_]?(?:t|tg|time|globalTime|globalT)$/i;
const IDENT_RE = /^[A-Za-z_$][\w$]*$/;

const PUNCT = ['>>>=', '===', '!==', '>>>', '<<=', '>>=', '**=', '&&=', '||=', '??=', '...', '=>', '==', '!=', '<=', '>=', '&&', '||', '??', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '<<', '>>', '++', '--', '?.'];   // 多字符标点按最长匹配
const REGEX_AFTER_KW = new Set(['return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'await', 'case', 'do', 'else', 'yield', 'throw']);
const ID_CH = /[\w$]/, BRACKET_PAIR = { '(': ')', '[': ']', '{': '}', '${': '}' };
const regexAfter = prev => prev === null || REGEX_AFTER_KW.has(prev) || (!/^[\w$]/.test(prev) && ![')', ']', '}', '++', '--'].includes(prev));

/** 确定性词法扫描：返回 { toks, clean }（扫不动返回 null）。clean 与源码等长，注释换成空格且坐标不变；toks 的 k ∈ id / p / str / re / tpl，字面量内容不产出 id / 标点 / 注释。 */
function tokenize(src) {
  const toks = [], cs = src.split(''), tpl = [], blank = (a, b) => { for (let k = a; k < b; k++) if (cs[k] !== '\n' && cs[k] !== '\r') cs[k] = ' '; };
  let i = 0, prev = null;
  while (i < src.length) {
    const c = src[i];
    if (tpl.length && !tpl[tpl.length - 1]) {                                   // 模板文本：到 ` 或 ${ 为止
      const s = i;
      while (i < src.length && src[i] !== '`' && !(src[i] === '$' && src[i + 1] === '{')) i += src[i] === '\\' ? 2 : 1;
      if (i > s) toks.push({ k: 'tpl', v: src.slice(s, i), s, e: i });
      if (src[i] === '`') { i++; toks.push({ k: 'tpl', v: '`', s: i - 1, e: i }); prev = 'str'; tpl.pop(); continue; }
      if (src[i] !== '$') return null;
      i += 2; toks.push({ k: 'p', v: '${', s: i - 2, e: i }); prev = '${'; tpl[tpl.length - 1] = 1; continue;
    }
    if (/\s/.test(c)) { i++; continue; }
    if (c === '/' && src[i + 1] === '/') { const s = i; while (i < src.length && src[i] !== '\n') i++; blank(s, i); continue; }
    if (c === '/' && src[i + 1] === '*') { const s = i, e2 = src.indexOf('*/', i + 2); if (e2 < 0) { blank(s, src.length); return null; } i = e2 + 2; blank(s, i); continue; }
    if (c === "'" || c === '"') {
      const s = i;
      for (i++; i < src.length && src[i] !== c; i += src[i] === '\\' ? 2 : 1);
      if (i >= src.length) return null;
      i++; toks.push({ k: 'str', v: src.slice(s, i), s, e: i }); prev = 'str'; continue;
    }
    if (c === '`') { i++; tpl.push(0); continue; }
    if (c === '/' && regexAfter(prev)) {
      const s = i; let cls = false;
      for (i++; i < src.length; i++) {
        const d = src[i];
        if (d === '\\') { i++; continue; }
        if (d === '\n') return null;
        if (d === '[') cls = true; else if (d === ']') cls = false;
        else if (d === '/' && !cls) { i++; break; }
      }
      if (src[i - 1] !== '/') return null;
      while (/[a-z]/i.test(src[i] ?? '')) i++;
      toks.push({ k: 're', v: src.slice(s, i), s, e: i }); prev = 're'; continue;
    }
    if (ID_CH.test(c)) {
      const s = i;
      while (i < src.length && ID_CH.test(src[i])) i++;
      toks.push({ k: 'id', v: src.slice(s, i), s, e: i });
      prev = toks[toks.length - 2]?.v === '.' || toks[toks.length - 2]?.v === '?.' ? 'prop' : src.slice(s, i);   // 属性名（x.in / x.return）不是关键字
      continue;
    }
    if (c === '{' && tpl.length && tpl[tpl.length - 1] > 0) tpl[tpl.length - 1]++;
    if (c === '}' && tpl.length && tpl[tpl.length - 1] > 0) tpl[tpl.length - 1]--;
    const op = PUNCT.find(p => src.startsWith(p, i)) ?? c, s = i;
    i += op.length; toks.push({ k: 'p', v: op, s, e: i }); prev = op;
  }
  return tpl.length ? null : { toks, clean: cs.join('') };
}

/** 去注释（词法感知：字符串 / 模板 / 正则里的注释符号不算注释、不吞代码）；扫不动的源码返回 null。 */
const stripComments = code => tokenize(code)?.clean ?? null;
/** 形参是否被读取（token 流）：属性访问（. / ?. 后）、对象键（{ 或 , 后跟 :）、赋值目标（后跟单个 =）与箭头形参不算；比较（t  === 1 / t\n == 1）、复合赋值、自增自减、三元、case、模板插值算读取；字符串 / 正则里的同名不算；扫描不动按读到算。 */
function paramIsRead(body, name) {
  const lex = tokenize(body);
  if (!lex) return true;
  const { toks } = lex;
  for (let k = 0; k < toks.length; k++) {
    const t = toks[k];
    if (t.k !== 'id' || t.v !== name) continue;
    const prev = toks[k - 1], next = toks[k + 1];
    if (prev?.k === 'p' && (prev.v === '.' || prev.v === '?.')) continue;
    if (next?.k === 'p' && next.v === ':' && prev?.k === 'p' && (prev.v === '{' || prev.v === ',')) continue;
    if (next?.k === 'p' && (next.v === '=' || next.v === '=>')) continue;
    return true;
  }
  return false;
}

const UPDATE_SIG_PATTERNS = [
  /(?:async\s+)?function\s+update\s*\(([^)]*)\)\s*\{/g,
  /(?<![\w$.])update\s*[:=]\s*(?:async\s*)?function(?:\s+[A-Za-z_$][\w$]*)?\s*\(([^)]*)\)\s*\{/g,
  /(?<![\w$.])update\s*[:=]\s*(?:async\s+)?\(([^)]*)\)\s*=>/g,
  /(?<![\w$.])update\s*[:=]\s*(?:async\s*)?([A-Za-z_$][\w$]*)\s*=>/g,
  /(?<![\w$.])(?:async\s+)?update\s*\(([^)]*)\)\s*\{/g,
];

function collectUpdateDefs(stripped) {
  const defs = [], seen = new Set();
  for (const re of UPDATE_SIG_PATTERNS) {
    for (const m of stripped.matchAll(re)) {
      if (seen.has(m.index)) continue;
      seen.add(m.index);
      defs.push({ index: m.index, end: m.index + m[0].length, params: (m[1] ?? '').trim(), isArrow: !m[0].endsWith('{') });
    }
  }
  return defs.sort((a, b) => a.index - b.index);
}

/**
 * 轻量静态审计：检测镜头源码是否在 update(...) 中读取全局时间 t。
 * 覆盖 function update(...)、方法简写 update(...) {、箭头函数 update: (...) => / update = (...) => 与模板插值 ${t}。
 * 命中或无法识别 update 签名时一律 Fail-Closed 返回 usesGlobalTime: true，防止 film.json 误标 local 导致静默脏缓存命中。
 */
const auditMemo = new Map();
export function auditShotSourceClock(sourceCode) {
  const key = typeof sourceCode === 'string' ? sourceCode : String(sourceCode);
  let hit = auditMemo.get(key);
  if (hit === undefined) { if (auditMemo.size >= 128) auditMemo.clear(); hit = auditUncached(sourceCode); auditMemo.set(key, hit); }
  return hit;
}

function auditUncached(sourceCode) {
  if (typeof sourceCode !== 'string' || !sourceCode.trim()) {
    return { usesGlobalTime: true, reason: 'unparsed-update', reasons: ['unparsed-update'] };
  }
  const stripped = stripComments(sourceCode);
  if (stripped === null) return { usesGlobalTime: true, reason: 'unlexable-source', reasons: ['unlexable-source'] };
  const reasons = [];

  // 收集所有已知形式的 update 定义（函数声明、函数表达式、箭头函数、对象/类方法简写），避免误匹配调用点 foo.update(...)
  const sigPatterns = UPDATE_SIG_PATTERNS;
  const seenOffsets = new Set();
  let matchedUpdate = false;
  let unparsedParam = false;

  for (const re of sigPatterns) {
    for (const m of stripped.matchAll(re)) {
      if (seenOffsets.has(m.index)) continue;
      seenOffsets.add(m.index);
      matchedUpdate = true;
      const rawParams = (m[1] ?? '').trim();
      const body = stripped.slice(m.index + m[0].length);
      if (!rawParams) continue;
      const params = rawParams.split(',').map(p => p.split('=')[0].trim());
      if (params.some(p => !IDENT_RE.test(p))) {
        unparsedParam = true;
        continue;
      }
      const globalCandidates = [];
      if (params.length === 1) {
        if (GLOBAL_TIME_PARAM_RE.test(params[0])) globalCandidates.push(params[0]);
      } else {
        globalCandidates.push(params[1]);
        if (GLOBAL_TIME_PARAM_RE.test(params[0])) globalCandidates.push(params[0]);
      }
      for (const tName of new Set(globalCandidates)) {
        if (paramIsRead(body, tName)) {
          reasons.push(`update() reads global time parameter '${tName}'`);
        }
      }
    }
  }

  if ([...stripped.matchAll(SHADER_TIME_RE)].length > 0) reasons.push('shader uniform uTime bound to global t');
  if (/\bparams\s*=\s*\{[^}]*[,{\s][$_]?t\s*[,}]/.test(stripped)) reasons.push('render params pass global t');

  if ((!matchedUpdate || unparsedParam) && reasons.length === 0) {
    return { usesGlobalTime: true, reason: 'unparsed-update', reasons: ['unparsed-update'] };
  }
  return { usesGlobalTime: reasons.length > 0, ...(reasons.length > 0 ? { reason: reasons[0] } : {}), reasons };
}

// token 流配平：open 是 ( [ { ${ 的下标，返回配对闭括号的下标；类型对不上或没闭合返回 -1
function scanBalanced(toks, open) {
  const stack = [];
  for (let k = open; k < toks.length; k++) {
    const t = toks[k];
    if (t.k !== 'p') continue;
    if (t.v in BRACKET_PAIR) stack.push(BRACKET_PAIR[t.v]);
    else if (t.v === ')' || t.v === ']' || t.v === '}') { if (stack.pop() !== t.v) return -1; if (!stack.length) return k; }
  }
  return -1;
}
function isBalanced(toks) {
  const stack = [];
  for (const t of toks) if (t.k === 'p') {
    if (t.v in BRACKET_PAIR) stack.push(BRACKET_PAIR[t.v]);
    else if ((t.v === ')' || t.v === ']' || t.v === '}') && stack.pop() !== t.v) return false;
  }
  return !stack.length;
}
/** 实参：toks[open] 是 '('、toks[close] 是配对的 ')'，返回顶层实参的 token 区间 [[a, b), …]（空实参不算） */
function splitArgs(toks, open, close) {
  const out = [];
  let depth = 0, start = open + 1;
  for (let k = open + 1; k < close; k++) {
    const t = toks[k];
    if (t.k !== 'p') continue;
    if (t.v in BRACKET_PAIR) depth++;
    else if (t.v === ')' || t.v === ']' || t.v === '}') depth--;
    else if (t.v === ',' && depth === 0) { out.push([start, k]); start = k + 1; }
  }
  out.push([start, close]);
  return out.filter(([a, b]) => b > a);
}
const PARAM_HEAD_KW = new Set(['if', 'for', 'while', 'switch', 'catch', 'with', 'return', 'typeof', 'void', 'delete', 'await', 'new', 'throw', 'yield', 'do', 'else', 'case', 'in', 'of', 'instanceof', 'function']);
const ASSIGN_OPS = new Set(['+=', '-=', '*=', '/=', '%=', '**=', '&&=', '||=', '??=', '&=', '|=', '^=', '<<=', '>>=', '>>>=']);
// 从 toks[k] 向前找最近的未配对 (；途经未配对的 { [ 时交给 cont 决定继续（true）还是停（false）
function backParen(toks, k, cont) {
  let depth = 0;
  for (let j = k - 1; j >= 0; j--) {
    const v = toks[j].k === 'p' ? toks[j].v : null;
    if (v === ')' || v === ']' || v === '}') depth++;
    else if (v === '(' || v === '[' || v === '{') {
      if (depth > 0) { depth--; continue; }
      if (v === '(') return j;
      if (!cont(j)) return -1;
    }
  }
  return -1;
}
// 形参表：具名 / 匿名函数、方法简写、箭头、catch、for 头（含多参、默认值、解构形参、rest）
function inParamList(toks, k) {
  const o = backParen(toks, k, j => { const p = toks[j - 1]; return p?.k === 'p' && ['(', ',', '[', ':'].includes(p.v); });
  if (o < 0) return toks[k + 1]?.v === '=>';
  const close = scanBalanced(toks, o), prev = toks[o - 1], after = toks[close + 1];
  if (close < 0) return false;
  if (after?.v === '=>') return true;
  if (prev?.k === 'id' && (prev.v === 'catch' || prev.v === 'for' || prev.v === 'function')) return true;
  if (prev?.k === 'id' && toks[o - 2]?.v === 'function') return true;
  return prev?.k === 'id' && !PARAM_HEAD_KW.has(prev.v) && after?.v === '{';
}
// 解构模式（声明解构、赋值解构左值、形参解构）；对象字面量的键值不算
function inDestructure(toks, k) {
  let depth = 0, open = -1;
  for (let j = k - 1; j >= 0 && open < 0; j--) {
    const v = toks[j].k === 'p' ? toks[j].v : null;
    if (v === ')' || v === ']' || v === '}') depth++;
    else if (v === '(' || v === '[' || v === '{') { if (depth) depth--; else if (v === '(') return false; else open = j; }
  }
  if (open < 0) return false;
  const close = scanBalanced(toks, open), before = toks[open - 1], after = toks[close + 1];
  return close >= 0 && ((before?.k === 'id' && ['const', 'let', 'var'].includes(before.v)) || after?.v === '=' || (before?.v === '(' && inParamList(toks, k)));
}
// 绑定 / 重绑定位置：声明名、赋值目标、自增自减、rest、解构目标、形参表
function isBindingAt(toks, k) {
  const prev = toks[k - 1], next = toks[k + 1];
  if (prev?.k === 'id' && ['const', 'let', 'var', 'function', 'class', 'catch', 'for'].includes(prev.v)) return true;
  if (prev?.k === 'p' && (prev.v === '...' || prev.v === '++' || prev.v === '--')) return true;
  if (next?.k === 'p' && (next.v === '=' || next.v === '++' || next.v === '--' || ASSIGN_OPS.has(next.v))) return true;
  return inParamList(toks, k) || inDestructure(toks, k);
}

// P1-C：update 体内页面时间名只有被所属 update 形参或更内层形参 / 块级局部声明遮蔽时才豁免。
const CTRL_HEAD = new Set(['if', 'while', 'switch', 'for', 'with', 'catch', 'else', 'do', 'try', 'finally', 'return', 'typeof', 'void', 'delete', 'await', 'new', 'throw', 'yield', 'in', 'of', 'instanceof', 'case']);
const sameLine = (clean, a, b) => !/[\r\n]/.test(clean.slice(a, b));
// 形参表括号：箭头 / catch / 函数与方法简写；方法简写要求 `)` 与 `{` 同行，防把 `foo(a, t)\n{` 的 ASI 块误判成形参表
function paramParenKind(toks, clean, o, c) {
  const after = toks[c + 1], before = toks[o - 1];
  if (after?.k === 'p' && after.v === '=>') return 'arrow';
  if (before?.k === 'id' && before.v === 'catch') return 'catch';
  if (after?.k !== 'p' || after.v !== '{' || before?.k !== 'id' || CTRL_HEAD.has(before.v)) return null;
  if (before.v === 'function' || toks[o - 2]?.v === 'function' || toks[o - 3]?.v === 'function') return 'fn';
  return sameLine(clean, toks[c].e, after.s) ? 'fn' : null;
}
// 形参名（解构段跳过，按未遮蔽 Fail-Closed）；复用 splitArgs 的顶层逗号切分
const paramNames = (toks, o, c) => splitArgs(toks, o, c).map(([a, b]) => { const p = toks[a]?.v === '...' ? a + 1 : a; return toks[p]?.k === 'id' && (b - p === 1 || toks[p + 1]?.v === '=') ? toks[p].v : null; }).filter(Boolean);
const stmtPos = (toks, k) => { let p = toks[k - 1]; if (p?.k === 'id' && p.v === 'async') p = toks[k - 2]; return !p || (p.k === 'p' && ';{}'.includes(p.v)) || (p.k === 'id' && (p.v === 'export' || p.v === 'default')); };
function isBindToken(toks, clean, k) {   // 该 token 本身是形参 / 声明绑定名，不是读取
  const prev = toks[k - 1], next = toks[k + 1], pv = prev?.k === 'p' ? prev.v : null;
  if (next?.k === 'p' && next.v === '=>') return true;
  if (prev?.k === 'id' && ['const', 'let', 'var', 'function', 'class', 'catch'].includes(prev.v)) return true;
  if (pv !== '(' && pv !== ',' && pv !== '...') return false;
  const o = backParen(toks, k, j => { const p = toks[j - 1]; return p?.k === 'p' && ['(', ',', '[', ':'].includes(p.v); }), c = o < 0 ? -1 : scanBalanced(toks, o);
  return c >= k && paramParenKind(toks, clean, o, c) && (pv === '...' || (next?.k === 'p' && [',', ')', '=', '}'].includes(next.v)));
}
// 声明关键字 const/let/var 之后的顶层声明名（到分号为止）是否含 name 且位于 occ 之前或就是 occ
function declHas(toks, j, occ, name) {
  let d = 0, first = true;
  for (let p = j + 1; p <= occ; p++) {
    const tp = toks[p];
    if (tp.k === 'p') {
      if (tp.v in BRACKET_PAIR) d++;
      else if (tp.v === ')' || tp.v === ']' || tp.v === '}') { if (!d) return false; d--; }
      else if (!d && tp.v === ';') return false;
      else if (!d && tp.v === ',') first = true;
      continue;
    }
    if (d || !first) continue;
    first = false;
    const q = tp.v === '...' ? p + 1 : p;
    if (toks[q]?.k === 'id' && toks[q].v === name) return true;
  }
  return false;
}
function isShadowedInUpdate(toks, clean, def, occ, name) {
  if (def.paramNames.includes(name)) return true;
  const open = def.openTok;
  for (let j = open + 1; j < occ; j++) {   // 更内层形参（块体箭头 / 函数 / 方法 / catch）
    const t = toks[j];
    if (t.k === 'id' && t.v === name && toks[j + 1]?.v === '=>') {
      const b0 = j + 2, bEnd = scanBalanced(toks, b0);
      if (bEnd > 0 && occ >= b0 && occ < bEnd) return true;
    }
    if (t.k !== 'p' || t.v !== '(') continue;
    const c = scanBalanced(toks, j), kind = c < 0 ? null : paramParenKind(toks, clean, j, c);
    if (!kind || !paramNames(toks, j, c).includes(name)) continue;
    const b0 = kind === 'arrow' ? c + 2 : c + 1, bEnd = scanBalanced(toks, b0);
    if (bEnd > 0 && occ >= b0 && occ < bEnd) return true;
  }
  const blocks = [open];   // occ 的祖先块链（含 update 函数体）
  for (let j = open + 1; j < occ; j++) if (toks[j].k === 'p') {
    if (toks[j].v === '{' || toks[j].v === '${') blocks.push(j);
    else if (toks[j].v === '}' && blocks.length > 1) blocks.pop();
  }
  for (const b of blocks) {
    let depth = 0;
    for (let j = b + 1; j < occ; j++) {
      const t = toks[j];
      if (t.k === 'p') { if (t.v in BRACKET_PAIR) depth++; else if (t.v === ')' || t.v === ']' || t.v === '}') depth--; continue; }
      if (depth) continue;
      if ((t.v === 'const' || t.v === 'let' || t.v === 'var') && declHas(toks, j, occ, name)) return true;
      if ((t.v === 'function' || t.v === 'class') && stmtPos(toks, j)) {
        const q = toks[j + 1]?.v === '*' ? j + 2 : j + 1;
        if (toks[q]?.k === 'id' && toks[q].v === name) return true;
      }
    }
  }
  return false;
}

const SHADER_TIME_RE = /\buTime\.value\s*=\s*[$_]?t(?![\w$])/g;

// collectShotSources 把入口文件与一层 import 分开传；入口或 import 里出现这个内部边界标记就拒证，不许伪造边界
export const SHOT_SOURCE_FILE_MARK = '/* shot-source-file */';

/**
 * 镜头时钟证明（只加条件不放宽，入参是 { entry, imports } 或单字符串整段当入口）：uTime 绑 t 的赋值都在某个 update 函数体内；
 * 入口只调一次 pageTiming 并绑成 timing，只有一处 `const { … } = timing.at(<纯标识符>)` 解构且键只能是 shot / localFrame / clockT / local（可重命名，不许 rest / 计算键 / 默认值 / 未知键）；
 * timing 只许读 fps / width / height、那一处解构里调 at、或作单向只写 sink 的值（Object.assign(window, { …, TIMELINE: timing, … }) 或 window.TIMELINE = timing，且必须是返回值未被消费的独立表达式语句），入口与 import 里不许读 TIMELINE（含字符串 / 模板键；window[...] 动态键无法静态证明非 TIMELINE 时拒证）；
 * localFrame / clockT 解构外不得出现在绑定位置；页面时间名（timing.at 的入参）只能交给 timing.at 或当函数形参；update 只以「接收者.update(…, clockT, …)」出现，其他实参不含页面时间名；update 体内引用页面时间名须被所属 update 形参或更内层形参 / 块级局部声明遮蔽。词法管不到的：Date.now() 这类同值别的时间源；import 里的 update 调用不算调用点。
 */
const proofMemo = new Map();
export function proveShotLocalClock(input) {
  const key = typeof input === 'string' ? `s:${input}` : isObj(input) ? `o:${JSON.stringify([input.entry, input.imports])}` : 'x';
  let hit = proofMemo.get(key);
  if (hit === undefined) { if (proofMemo.size >= 128) proofMemo.clear(); hit = proveUncached(input); proofMemo.set(key, hit); }
  return hit;
}

function proveUncached(input) {
  const fail = reason => ({ proven: false, reasons: [reason] });
  const entrySrc = typeof input === 'string' ? input : (isObj(input) && typeof input.entry === 'string' ? input.entry : null);
  const importSrcs = typeof input === 'string' ? [] : (isObj(input) ? (input.imports === undefined ? [] : (isTextList(input.imports) ? input.imports : null)) : null);
  if (entrySrc === null || importSrcs === null || !entrySrc.trim()) return fail('missing-shot-source');
  if (entrySrc.includes(SHOT_SOURCE_FILE_MARK) || importSrcs.some(s => s.includes(SHOT_SOURCE_FILE_MARK))) return fail('source contains internal boundary marker');
  const entryLex = tokenize(entrySrc), fullSrc = [entrySrc, ...importSrcs].join('\n'), fullLex = tokenize(fullSrc);
  if (!entryLex || !fullLex) return fail('unlexable-source');
  const page = entryLex.clean, toks = entryLex.toks, fullClean = fullLex.clean, fullToks = fullLex.toks;
  if (!isBalanced(toks) || !isBalanced(fullToks)) return fail('unbalanced-source');
  // update 定义与 uTime 绑定（全文本按 token 精确配平）
  const defs = [];
  for (const d of collectUpdateDefs(fullClean)) {
    const params = d.params ? d.params.split(',').map(p => p.split('=')[0].trim()) : [];
    if (d.isArrow) return fail('arrow-function update is not provable');
    if (params.some(p => !IDENT_RE.test(p))) return fail('unparsed-update');
    const openTok = fullToks.findIndex(t => t.k === 'p' && t.s === d.end - 1 && t.v === '{'), closeTok = openTok < 0 ? -1 : scanBalanced(fullToks, openTok);
    if (closeTok < 0) return fail('unbalanced-source');
    defs.push({ ...d, paramNames: params, openTok, closeTok, clocks: (params.length === 1 ? params : [params[1], ...(GLOBAL_TIME_PARAM_RE.test(params[0]) ? [params[0]] : [])]).filter(p => params.length > 1 || GLOBAL_TIME_PARAM_RE.test(p)), body: [fullToks[openTok].s, fullToks[closeTok].e] });
  }
  if (!defs.length) return fail('unparsed-update');
  for (const m of fullClean.matchAll(SHADER_TIME_RE)) {
    const owner = defs.find(d => m.index > d.body[0] && m.index < d.body[1]);
    if (!owner || !owner.clocks.includes(`${m[0].includes('_t') ? '_' : ''}t`)) return fail('shader uTime bound outside update() body');
  }
  // pageTiming 只调一次、绑成 timing 一次；timing.at 解构只有一处，键只能是 { shot, localFrame, clockT, local }
  const timingBinds = [], destructs = [];
  let pageTimingCalls = 0;
  for (let k = 0; k < toks.length; k++) {
    const t = toks[k];
    if (t.k !== 'id') continue;
    if (t.v === 'pageTiming' && toks[k + 1]?.v === '(') pageTimingCalls++;
    if (t.v === 'const' && toks[k + 1]?.v === 'timing' && toks[k + 2]?.v === '=' && toks[k + 3]?.v === 'pageTiming' && toks[k + 4]?.v === '(') timingBinds.push(k + 1);
    if (t.v !== 'const' || toks[k + 1]?.k !== 'p' || toks[k + 1].v !== '{') continue;
    const close = scanBalanced(toks, k + 1);
    if (close < 0) return fail('unbalanced-source');
    if (toks[close + 1]?.v === '=' && toks[close + 2]?.v === 'timing' && toks[close + 3]?.v === '.' && toks[close + 4]?.v === 'at' && toks[close + 5]?.v === '(') destructs.push({ open: k + 1, close, atClose: scanBalanced(toks, close + 5) });
  }
  if (pageTimingCalls !== 1 || timingBinds.length !== 1) return fail('timing must be bound once to pageTiming() (exactly once)');
  if (destructs.length !== 1) return fail('timing.at() destructure must be bound exactly once');
  const dest = destructs[0], KEYS = ['shot', 'localFrame', 'clockT', 'local'];
  if (dest.atClose < 0) return fail('unbalanced-source');
  const atArg = toks.slice(dest.close + 6, dest.atClose);
  if (atArg.length !== 1 || atArg[0].k !== 'id') return fail('timing.at() argument is not a plain identifier');
  const keys = [];
  for (let j = dest.open + 1, segStart = j; j <= dest.close; j++) {
    if (j < dest.close && !(toks[j].k === 'p' && toks[j].v === ',')) continue;
    const seg = toks.slice(segStart, j);
    segStart = j + 1;
    if (!seg.length) continue;
    if (seg.length === 1 && seg[0].k === 'id') keys.push(seg[0].v);
    else if (seg.length === 3 && seg[0].k === 'id' && seg[1].v === ':' && seg[2].k === 'id') keys.push(seg[0].v);
    else return fail('timing.at() destructure may only bind shot, localFrame, clockT, local');
  }
  if (keys.some(x => !KEYS.includes(x)) || !keys.includes('localFrame') || !keys.includes('clockT')) return fail('timing.at() destructure does not bind localFrame and clockT (allowed keys: shot, localFrame, clockT, local)');
  // 单向只写 sink：Object.assign(window, { …, TIMELINE: timing, … }) 或 window.TIMELINE = timing；
  // 表达式结果必须未被任何方式消费（独立表达式语句），否则赋值返回值可被赋值 / 传参 / 返回 / 成员访问继续使用。别处的 TIMELINE 一律算读。
  const sinkTiming = new Set(), sinkKey = new Set();
  const stmtStart = k => { const p = toks[k - 1]; return !p || (p.k === 'p' && ';{}'.includes(p.v)); };
  const stmtEnd = k => { const n = toks[k + 1]; return !n || (n.k === 'p' && ';}'.includes(n.v)); };
  const CONSUMED = 'TIMELINE export must be a standalone statement whose value is unused';
  for (let k = 0; k < toks.length; k++) {
    if (toks[k].k !== 'id') continue;
    if (toks[k].v === 'window' && toks[k + 1]?.v === '.' && toks[k + 2]?.k === 'id' && toks[k + 2].v === 'TIMELINE' && toks[k + 3]?.v === '=' && toks[k + 4]?.k === 'id' && toks[k + 4].v === 'timing') {
      if (!stmtStart(k) || !stmtEnd(k + 4)) return fail(CONSUMED);
      sinkKey.add(k + 2); sinkTiming.add(k + 4);
    }
    if (toks[k].v !== 'Object' || toks[k + 1]?.v !== '.' || toks[k + 2]?.v !== 'assign' || toks[k + 3]?.v !== '(') continue;
    const close = scanBalanced(toks, k + 3), args = close < 0 ? [] : splitArgs(toks, k + 3, close);
    if (args.length < 2 || args[0][1] - args[0][0] !== 1 || toks[args[0][0]].v !== 'window') continue;
    const hits = [];
    for (let m = 1; m < args.length; m++) {
      const [s, e] = args[m];
      if (e - s < 2 || toks[s].v !== '{' || scanBalanced(toks, s) !== e - 1) continue;
      const take = (a, b) => { if (b - a === 3 && toks[a].v === 'TIMELINE' && toks[a + 1].v === ':' && toks[a + 2].v === 'timing') hits.push([a, a + 2]); };
      let depth = 0, ks = s + 1;
      for (let j = s + 1; j < e - 1; j++) {
        const tj = toks[j];
        if (tj.k !== 'p') continue;
        if (tj.v in BRACKET_PAIR) depth++;
        else if (tj.v === ')' || tj.v === ']' || tj.v === '}') depth--;
        else if (tj.v === ',' && depth === 0) { take(ks, j); ks = j + 1; }
      }
      take(ks, e - 1);
    }
    if (!hits.length) continue;
    if (close < 0 || !stmtStart(k) || !stmtEnd(close)) return fail(CONSUMED);
    for (const [a, b] of hits) { sinkKey.add(a); sinkTiming.add(b); }
  }
  // 模板键：扫描器把无插值模板文本产出为 tpl 文本 token、结束反引号另为一个 tpl token；window[...] 动态键无法静态证明非 TIMELINE 即拒证
  const tlName = t => (t.k === 'id' && t.v === 'TIMELINE') || (t.k === 'str' && t.v.slice(1, -1) === 'TIMELINE') || (t.k === 'tpl' && t.v === 'TIMELINE');
  const winKey = (all, k) => {
    if (all[k].k !== 'id' || all[k].v !== 'window' || all[k + 1]?.v !== '[') return false;
    const c = scanBalanced(all, k + 1), key = c < 0 ? null : all.slice(k + 2, c);
    return !key || !((key.length === 1 && key[0].k === 'str') || (key.length === 2 && key[0].k === 'tpl' && key[1].k === 'tpl' && key[1].v === '`'));
  };
  for (let k = 0; k < fullToks.length; k++) {
    const t = fullToks[k], imported = t.s >= entrySrc.length;
    if (t.k === 'id' && t.v === 'TIMELINE' && (imported || !sinkKey.has(k))) return fail(imported ? 'TIMELINE is read in an imported module' : 'TIMELINE is read; only a write-only window.TIMELINE export is allowed');
    if (t.k !== 'id' && tlName(t)) return fail(imported ? 'TIMELINE is read in an imported module' : 'TIMELINE is read via a string key');
    if (winKey(fullToks, k)) return fail(imported ? 'window[...] computed key cannot be proven not TIMELINE in an imported module' : 'window[...] computed key cannot be proven not TIMELINE');
  }
  // timing：绑定处、唯一解构调用、单向 sink 之外只许读 fps / width / height；localFrame / clockT 解构外不得被重新绑定
  for (let k = 0; k < toks.length; k++) {
    const t = toks[k];
    if (t.k !== 'id' || t.v !== 'timing' || timingBinds[0] === k || k === dest.close + 2 || sinkTiming.has(k)) continue;
    if (toks[k + 1]?.k === 'p' && toks[k + 1].v === '.' && toks[k + 2]?.k === 'id' && ['fps', 'width', 'height'].includes(toks[k + 2].v)) continue;
    return fail('timing rebound: only fps / width / height reads, the one timing.at() destructure, and a write-only window.TIMELINE export are allowed');
  }
  for (const name of ['localFrame', 'clockT']) for (let k = 0; k < toks.length; k++) {
    if (toks[k].k === 'id' && toks[k].v === name && !(k >= dest.open && k <= dest.close) && isBindingAt(toks, k)) return fail(`'${name}' rebound outside the one timing.at() destructure`);
  }
  // 页面时间名（timing.at 的入参）只能交给 timing.at、当函数形参；先收 update 调用点，再查名字出现位置
  const atCalls = [...page.matchAll(/\btiming\s*\.\s*at\s*\(\s*([A-Za-z_$][\w$]*)\s*\)/g)];
  if (!atCalls.length || atCalls.length !== [...page.matchAll(/\btiming\s*\.\s*at\s*\(/g)].length) return fail('timing.at() argument is not a plain identifier');
  const roots = new Set(atCalls.map(m => m[1])), entryDefs = collectUpdateDefs(page);
  let callSites = 0;
  for (let k = 0; k < toks.length; k++) {
    const t = toks[k];
    if (t.k !== 'id' || t.v !== 'update' || entryDefs.some(d => t.s >= d.index && t.s < d.end)) continue;
    if (!(toks[k - 1]?.v === '.' && toks[k + 1]?.v === '(')) return fail('update referenced outside a proven call site');
    const close = scanBalanced(toks, k + 1);
    if (close < 0) return fail('unbalanced-source');
    const args = splitArgs(toks, k + 1, close);
    if (args.length < 2 || args[1][1] - args[1][0] !== 1 || toks[args[1][0]].k !== 'id' || toks[args[1][0]].v !== 'clockT') return fail('update() clock argument is not clockT');
    callSites++;
    for (let m = 0; m < args.length; m++) if (m !== 1) for (let j = args[m][0]; j < args[m][1]; j++) if (toks[j].k === 'id' && roots.has(toks[j].v)) return fail('update() receives page-global time');
  }
  if (!callSites) return fail('no update() call site');
  const paramLists = [...page.matchAll(/\bfunction\s+[\w$]+\s*(\([^()]*\))|(\([^()]*\)|[A-Za-z_$][\w$]*)\s*=>/g)].map(m => { const a = m.index + m[0].indexOf(m[1] ?? m[2]); return [a + (m[1] ? 1 : 0), a + (m[1] ?? m[2]).length]; });
  for (const m of page.matchAll(new RegExp(`(?<![\\w$.])(${[...roots].map(escapeRe).join('|')})(?![\\w$])`, 'g'))) {
    const owner = defs.find(d => m.index > d.body[0] && m.index < d.body[1]);
    if (owner) {   // update 体内：只有确实被所属 update 形参或更内层形参 / 块级局部声明遮蔽时才豁免
      const kTok = fullToks.findIndex(t => t.s === m.index), tok = kTok < 0 ? null : fullToks[kTok];
      if (!tok || tok.k !== 'id' || tok.v !== m[1]) continue;   // 字面量 / 模板文本里的同名不是标识符引用
      const prev = fullToks[kTok - 1], next = fullToks[kTok + 1];
      if (prev?.k === 'p' && (prev.v === '{' || prev.v === ',') && next?.k === 'p' && next.v === ':') continue;   // 对象键
      if (isBindToken(fullToks, fullClean, kTok)) continue;
      if (isShadowedInUpdate(fullToks, fullClean, owner, kTok, m[1])) continue;
      return fail(`page time '${m[1]}' is read inside update() without a shadowing binding`);
    }
    const list = paramLists.find(([a, b]) => m.index >= a && m.index < b), before = page.slice(0, m.index), after = page.slice(m.index + m[1].length);
    const ok = (/^\s*:/.test(after) && /[{,]\s*$/.test(before)) || (list ? !page.slice(list[0], m.index).includes('=') : atCalls.some(c => m.index > c.index && m.index < c.index + c[0].length));
    if (!ok) return fail(`page time '${m[1]}' escapes timing.at() and parameter lists`);
  }
  return { proven: true, reasons: [] };
}


/**
 * 解析镜头的有效依赖契约（Fail-Closed 默认值）。
 * 未声明时默认 clock='global'、randomStream='global'、audio=true（若片含音频/节拍）、globalParams=true、overlayIsolated=false。
 */
export function resolveShotDependencies(film, shotId, context = {}) {
  const shots = Array.isArray(film?.shots) ? film.shots : [];
  const idx = shots.findIndex(s => s?.id === shotId);
  if (idx < 0) return null;
  const s = shots[idx];
  const raw = isObj(s.dependencies) ? s.dependencies : {};
  const transition = s.transition ?? 'cut';
  const sequential = s.evaluation === 'sequential' || transition === 'continuous' || transition === 'dissolve';

  // 前序状态：sequential / continuous / dissolve 强制依赖前序镜头；否则按显式声明。
  // 声明写错（类型不对、镜头 id 不存在）或漏写都按「依赖全部前序镜头」算：少算一个依赖就会静默复用脏缓存，多算只是多重渲。
  let priorState = false;
  let priorShots = [];
  const allPrior = () => shots.slice(0, idx).map(x => x.id);
  const declared = isTextList(raw.priorState) ? [...new Set(raw.priorState)] : null;
  if (sequential || raw.priorState === true || (raw.priorState !== undefined && raw.priorState !== false && !declared)) {
    priorState = true;
    priorShots = allPrior();
  } else if (declared?.length > 0) {
    priorState = true;
    priorShots = declared.every(pid => shots.some(x => x?.id === pid)) ? declared : allPrior();
  }

  // 时钟域：默认 Fail-Closed = 'global'；仅当显式声明 'local' 且无前序状态耦合且通过源码审计时允许 'local'
  // 若调用方传入了 shotSources，但对应镜头源码缺失/不可读，一律 fail-closed 视为 usesGlobalTime=true
  const hasShotSources = isObj(context.shotSources);
  const declaredLocal = raw.clock === 'local';
  let sourceAudit = { usesGlobalTime: false, reasons: [] };
  if (hasShotSources) {
    const src = context.shotSources[shotId];
    const srcText = typeof src === 'string' ? src : (isObj(src) && typeof src.entry === 'string' && (src.imports === undefined || isTextList(src.imports)) ? [src.entry, ...(src.imports ?? [])].join('\n') : null);
    if (srcText?.trim()) {
      sourceAudit = auditShotSourceClock(srcText);
    } else if (declaredLocal) {
      sourceAudit = { usesGlobalTime: true, reason: 'missing-shot-source', reasons: ['missing-shot-source'] };
    }
  }
  // 镜头时钟证明（只加条件不放宽）：审计原因只有「update 读时钟形参 / 把 t 绑给 shader uTime」、镜头声明了 clockOriginFrame、整份源码过 proveShotLocalClock
  // 才翻回 local。unparsed-update、missing-shot-source、render params 传 t 一律不翻；没有原点也不翻——原点默认等于入点，时钟跟着全局位置走。
  let clockProof = 'none';
  const readsClock = sourceAudit.usesGlobalTime && sourceAudit.reasons.length > 0
    && sourceAudit.reasons.every(r => r.startsWith('update() reads global time parameter') || r === 'shader uniform uTime bound to global t');
  if (declaredLocal && !priorState && readsClock) {
    const proof = Number.isInteger(s.clockOriginFrame) && s.clockOriginFrame >= 0 ? proveShotLocalClock(context.shotSources[shotId]) : { proven: false, reasons: ['clock-origin-missing'] };
    if (proof.proven) { sourceAudit = { usesGlobalTime: false, reasons: [] }; clockProof = 'shot-clock'; }
    else clockProof = `unproven(${proof.reasons[0]})`;
  }
  const clock = (declaredLocal && !priorState && !sourceAudit.usesGlobalTime) ? 'local' : 'global';

  // 共享资产：显式声明或继承作品级 assets
  const sharedAssets = Array.isArray(raw.sharedAssets)
    ? [...new Set(raw.sharedAssets.map(String))].sort()
    : (Array.isArray(film?.assets) ? [...new Set(film.assets.map(String))].sort() : []);

  // 随机流：未声明时默认 'global'（受全局位置或片级 seed 约束）
  let randomStream = 'global';
  if (raw.randomStream === 'local') randomStream = 'local';
  else if (isObj(raw.randomStream) && raw.randomStream.seed !== undefined) randomStream = { seed: raw.randomStream.seed };

  // 音频包络 / 节拍依赖：未显式置 false 且作品有音频/节拍/事件音频时默认 true
  const hasAudioMeta = Boolean(film?.audio || film?.tempo || film?.timeline || (film?.events ?? []).some(e => e?.audio || e?.beat));
  const audio = raw.audio === false ? false : (Array.isArray(raw.audio) ? [...raw.audio].map(String).sort() : (raw.audio === true || hasAudioMeta));

  // 全局参数（曝光 / 配色 / 画风锁定）：未显式置 false 时默认 true
  const globalParams = raw.globalParams === false
    ? false
    : (Array.isArray(raw.globalParams) ? [...raw.globalParams].map(String).sort() : true);

  // 叠加层隔离（字幕/价格/文案独立合成快速路径）：必须显式声明 true
  const overlayIsolated = raw.overlayIsolated === true;

  return {
    clock,
    declaredClock: raw.clock ?? 'undeclared',
    clockProof,
    sourceAudit,
    priorState,
    priorShots,
    sharedAssets,
    randomStream,
    audio,
    globalParams,
    overlayIsolated,
  };
}

function collectQaRangesForShot(film, s, localMode) {
  const qa = film?.qa;
  if (!isObj(qa)) return [];
  const out = [];
  for (const list of ['intentional', 'holds', 'blackouts', 'flashes']) {
    if (!Array.isArray(qa[list])) continue;
    for (const it of qa[list]) {
      if (!isObj(it)) continue;
      const a = Number.isInteger(it.from) ? it.from : it.in;
      const b = Number.isInteger(it.to) ? it.to : it.out;
      if (!Number.isInteger(a) || !Number.isInteger(b)) continue;
      if (a < s.out && b > s.in) {
        const lo = Math.max(a, s.in), hi = Math.min(b, s.out);
        out.push(localMode ? [list, lo - s.in, hi - s.in] : [list, lo, hi]);
      }
    }
  }
  if (Array.isArray(qa.waivers)) {
    for (const w of qa.waivers) {
      if (!isObj(w) || !Array.isArray(w.frames) || w.frames.length !== 2) continue;
      const [a, b] = w.frames;
      if (Number.isInteger(a) && Number.isInteger(b) && a < s.out && b > s.in) {
        const lo = Math.max(a, s.in), hi = Math.min(b, s.out);
        out.push(localMode ? ['qa.waivers', lo - s.in, hi - s.in] : ['qa.waivers', lo, hi]);
      }
    }
  }
  return out.sort((x, y) => x[1] - y[1] || x[2] - y[2] || x[0].localeCompare(y[0]));
}

const isOverlayEvent = e => e?.domain === 'overlay' || e?.domain === 'text' || e?.layer === 'overlay';

function extractOverlayPayload(film, s, localMode) {
  const shotPrefix = `${s.id}-`;
  const filmTexts = Array.isArray(film?.texts)
    ? film.texts.filter(t => t?.shot === s.id || String(t?.id ?? '').startsWith(shotPrefix) || !t?.shot)
    : [];
  const overlayEvents = (film?.events ?? [])
    .filter(e => e?.shot === s.id && isOverlayEvent(e))
    .map(e => localMode
      ? { ...e, frame: e.frame - s.in, end: e.end === undefined ? undefined : e.end - s.in }
      : { ...e })
    .sort((a, b) => a.frame - b.frame || String(a.id).localeCompare(String(b.id)));
  return {
    shotOverlay: s.overlay ?? null,
    subtitles: s.subtitles ?? null,
    prices: s.prices ?? null,
    texts: filmTexts,
    overlayEvents,
  };
}

/**
 * 一次顶层调用内的镜头签名器：每个镜头只算一次，前序镜头只带定长 SHA-256 摘要（摘要里已含它的前序），
 * 顺序镜头链的耗时与体积都是 O(N)。前序若嵌完整签名原文会逐镜翻倍（12 个顺序镜头约 10 MB），不能那么写。
 * 记忆只活在一次调用里：跨调用留着会读到改过的片。
 */
function createSigner(film, context) {
  const shots = Array.isArray(film?.shots) ? film.shots : [];
  const memo = new Map();
  const sign = (shotId, visiting) => {
    if (memo.has(shotId)) return memo.get(shotId);
    const s = shots.find(x => x?.id === shotId);
    if (!s) return null;
    const o = film?.output ?? {};
    const deps = resolveShotDependencies(film, shotId, context);
    const localMode = deps.clock === 'local';

    // 若 overlayIsolated=true，base 层剥离纯叠加层字段，交由 overlay 层独立签名
    const { in: _in, out: _out, actorClockOrigin, overlay: _ov, subtitles: _sub, prices: _pr, ...baseFields } = s;
    const shotFields = deps.overlayIsolated ? baseFields : { ...baseFields, overlay: _ov, subtitles: _sub, prices: _pr };

    const origins = isObj(actorClockOrigin)
      ? Object.fromEntries(Object.entries(actorClockOrigin).map(([k, f]) => [k, localMode ? f - s.in : f]))
      : undefined;

    // 叠加层隔离时，文本事件上挂的音频 / 节拍 cue 仍属于画面层：改了 cue 要整镜重渲，不能判成只重做叠加层
    const events = (film?.events ?? [])
      .filter(e => e?.shot === s.id && (!deps.overlayIsolated || !isOverlayEvent(e) || e?.audio !== undefined || e?.beat !== undefined))
      .map(e => {
        const base = deps.overlayIsolated && isOverlayEvent(e) ? { id: e.id, frame: e.frame, end: e.end, audio: e.audio, beat: e.beat } : e;
        return localMode ? { ...base, frame: base.frame - s.in, end: base.end === undefined ? undefined : base.end - s.in } : { ...base };
      })
      .sort((a, b) => a.frame - b.frame || String(a.id).localeCompare(String(b.id)));

    const ranges = collectQaRangesForShot(film, s, localMode);

    // 前序镜头的定长摘要；声明成环（A 的前序写了 B、B 又写 A）时停在这里，并将 truncated 向上传播禁止祖先记忆化
    const priorDigests = [];
    let truncated = false;
    if (deps.priorState && deps.priorShots.length > 0) {
      visiting.add(shotId);
      for (const pid of deps.priorShots) {
        const prev = visiting.has(pid) ? null : sign(pid, visiting);
        if (prev) {
          priorDigests.push([pid, prev.digest]);
          if (prev.truncated) truncated = true;
        } else {
          truncated = true;
        }
      }
      visiting.delete(shotId);
    }

    // 共享资产哈希绑定
    const assetHashes = isObj(context.assetHashes) ? context.assetHashes : null;
    const sharedAssetBindings = deps.sharedAssets.length > 0
      ? deps.sharedAssets.map(a => [a, assetHashes ? (assetHashes[a] ?? null) : null])
      : (assetHashes ? Object.entries(assetHashes).sort(([a], [b]) => a.localeCompare(b)) : undefined);

    // 随机流绑定
    const randomBinding = deps.randomStream === 'local'
      ? { mode: 'local', seed: s.seed ?? null }
      : (isObj(deps.randomStream)
        ? { mode: 'seed', seed: deps.randomStream.seed }
        : { mode: 'global', in: s.in, out: s.out, filmSeed: context.seed ?? film?.seed ?? null });

    // 音频包络/节拍绑定
    const audioBinding = deps.audio === false ? undefined : {
      scope: deps.audio,
      audio: film?.audio ?? null,
      tempo: film?.tempo ?? null,
      timeline: film?.timeline ?? null,
      digest: context.audioDigest ?? null,
    };

    // 全局参数（曝光/配色/画风）绑定
    const globalParamsBinding = deps.globalParams === false ? undefined : {
      scope: deps.globalParams,
      style: film?.style ?? null,
      globalParams: film?.globalParams ?? null,
      runtime: context.globalParams ?? null,
    };

    // 叠加层载荷前移至 sign() 内计算，并纳入顶层 film.fonts；未隔离时并入 base 单一真源（同步进 digest / priorDigests / shotSignature）
    const overlayPayload = {
      ...extractOverlayPayload(film, s, localMode),
      fonts: film?.fonts ?? null,
      fontsDigest: context.fontsDigest ?? null,
      overlayAssetDigest: context.overlayAssetDigest ?? null,
    };
    const overlayRaw = stableJson(overlayPayload);

    const raw = stableJson({
      sigVersion: 2,
      clock: deps.clock,
      fps: o.fps,
      width: o.width,
      height: o.height,
      length: s.out - s.in,
      ...(localMode ? {} : { globalIn: s.in, globalOut: s.out }),
      shot: shotFields,
      ...(localMode ? { originsLocal: origins } : { originsGlobal: origins }),
      events,
      ranges,
      priorDigests,
      sharedAssets: sharedAssetBindings,
      randomStream: randomBinding,
      audio: audioBinding,
      globalParams: globalParamsBinding,
      ...(deps.overlayIsolated ? {} : { overlay: overlayPayload }),
    });
    const entry = { shot: s, raw, overlayRaw, digest: sha256Hex(raw), deps, truncated };
    // 被环截断（含上游子调用截断）的结果取决于从哪个镜头进来，不能留给别的入口复用
    if (!truncated) memo.set(shotId, entry);
    return entry;
  };
  return { film, context, sign };
}

/**
 * 单镜的依赖感知签名原文（JSON 文本，前序镜头以定长摘要出现）。默认 Fail-Closed：
 * 仅当镜头显式声明纯局部时钟（且无前序耦合与全局时间源码读取）时，才剥离全局 in/out 偏移。
 * 没有这个镜头返回 null。
 */
export function computeShotSignature(film, shotId, context = {}) {
  return createSigner(film, context).sign(shotId, new Set())?.raw ?? null;
}

/**
 * 分层缓存签名：区分 base（3D/相机/材质/灯光/时钟）与 overlay（字幕/价格/文案/字体），
 * 未显式声明 overlayIsolated 时默认把 overlay 并入 base（Fail-Closed，与 priorDigests 单一真源一致）。
 */
function layerSignatures(signer, shotId) {
  const entry = signer.sign(shotId, new Set());
  if (!entry) return null;
  const { film } = signer;
  const { raw: baseRaw, overlayRaw, digest: base, deps } = entry;
  const overlay = sha256Hex(overlayRaw);
  const composite = sha256Hex(`${base}|${overlay}|${film?.output?.width ?? 0}x${film?.output?.height ?? 0}@${film?.output?.fps ?? 0}`);
  return { base, overlay, composite, deps, baseRaw, overlayRaw };
}

export function shotLayerSignatures(film, shotId, context = {}) {
  return layerSignatures(createSigner(film, context), shotId);
}

/** 计算整片增量依赖摘要（供 build.mjs / frames.mjs 纳入缓存键）：整片共用一份签名记忆，镜头数再多也只各算一次。 */
export function filmIncrementalDigest(film, context = {}) {
  const signer = createSigner(film, context);
  return (Array.isArray(film?.shots) ? film.shots : []).map(s => {
    const sig = layerSignatures(signer, s.id);
    return { id: s.id, clock: sig.deps.clock, overlayIsolated: sig.deps.overlayIsolated, base: sig.base, overlay: sig.overlay, composite: sig.composite };
  });
}

/** 对比改稿前后两版 film，输出分层失效计划（整镜重渲 / 仅叠加层重合成 / 完全复用）。 */
export function planIncrementalInvalidation(beforeFilm, afterFilm, beforeCtx = {}, afterCtx = beforeCtx) {
  const beforeSigner = createSigner(beforeFilm, beforeCtx);
  const afterSigner = createSigner(afterFilm, afterCtx);
  const beforeMap = new Map((beforeFilm?.shots ?? []).map(s => [s.id, layerSignatures(beforeSigner, s.id)]));
  const reusedShots = [];
  const overlayOnlyShots = [];
  const fullRebuildShots = [];
  const details = [];

  for (const s of afterFilm?.shots ?? []) {
    const prev = beforeMap.get(s.id);
    const next = layerSignatures(afterSigner, s.id);
    let action = 'full-rebuild';
    let reason = 'new-shot';
    if (prev) {
      if (prev.composite === next.composite) {
        action = 'reuse';
        reason = 'unchanged';
      } else if (next.deps.overlayIsolated && prev.base === next.base && prev.overlay !== next.overlay) {
        action = 'overlay-only';
        reason = 'overlay-changed';
      } else {
        action = 'full-rebuild';
        reason = prev.deps.clock === 'global' || next.deps.clock === 'global' ? 'base-or-global-clock-changed' : 'base-changed';
      }
    }
    if (action === 'reuse') reusedShots.push(s.id);
    else if (action === 'overlay-only') overlayOnlyShots.push(s.id);
    else fullRebuildShots.push(s.id);
    details.push({ id: s.id, frames: s.out - s.in, action, reason, clock: next.deps.clock, overlayIsolated: next.deps.overlayIsolated });
  }

  return {
    reusedShots,
    overlayOnlyShots,
    fullRebuildShots,
    invalidatedShots: [...overlayOnlyShots, ...fullRebuildShots],
    details,
  };
}
