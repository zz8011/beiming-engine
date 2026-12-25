// core.timing-fs-hygiene：时序敏感测试与裸 rename/rm 调用只减不增棘轮门禁（acorn AST + realpathSync fail-closed）。
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { isSkipped } from '../../core/context.mjs';
import { isArchive } from './_shared.mjs';

export const BASELINE_FILE = 'tests/governance/timing-fs-baseline.json';
const RULE_ID = 'core.timing-fs-hygiene';
const HELPER_EXEMPT_FILES = new Set(['core/foundation/atomic-fs.mjs']);
const TEST_FILE_RE = /\.test\.(?:mjs|js)$/;
const JS_FILE_RE = /\.(?:mjs|js)$/;
// 与 eslint.config.js / lint-changed.mjs / core.links 对齐：packages/r3d/ 属 B 路线独立源码运行时子树（决定 D21）。
const SKIP_PREFIXES = ['node_modules/', 'out/', '.venv/', '.git/', 'target/', 'cases/vendor/', 'cases/source/', 'films/beiming-10s/src/', 'LICENSES/', 'docs/', 'tests/governance/fixtures/', 'packages/r3d/'];
const TRANSIENT_FILM_RE = /^(?:p06t-[a-z]+-\d+-\d+|c-e2e(?:-v)?-\d+)$/;
const ALL_MOCKED_APIS = new Set(['setTimeout', 'setInterval', 'Date', 'setImmediate']);
const TIMING_NAMES = new Set(['setTimeout', 'setInterval', 'delay', 'sleep']);
const TIMER_APIS = new Set(['setTimeout', 'setInterval']);
const GLOBALS = new Set(['globalThis', 'global', 'window']);
const FS_MUT = new Set(['rename', 'rm', 'renameSync', 'rmSync']);
const FS_SYNC_BARE = new Set(['renameSync', 'rmSync']);
const FS_NS = new Set(['fs', 'syncFs', 'fsp', 'fsPromises', 'promises']);
const MODULE_KINDS = new Map([
  ['node:fs', 'fs-ns'], ['fs', 'fs-ns'], ['node:fs/promises', 'fsp-ns'], ['fs/promises', 'fsp-ns'],
  ['node:timers', 'timers-ns'], ['timers', 'timers-ns'], ['node:timers/promises', 'timers-promises-ns'], ['timers/promises', 'timers-promises-ns'],
  ['node:perf_hooks', 'perf-hooks-ns'], ['perf_hooks', 'perf-hooks-ns'],
  ['node:test', 'test-ns'], ['test', 'test-ns'],
]);
const MODULE_NS_KINDS = new Set(['fs-ns', 'fsp-ns', 'timers-ns', 'timers-promises-ns', 'perf-hooks-ns', 'test-ns']);
const WALL_ASSIGN_RE = /^(?:t0|t1|start|started|begin|deadline|elapsed|duration|dt|took|cost)\w*$/;
const WALL_BIN_OPS = new Set(['-', '+', '*', '/', '<', '<=', '>', '>=', '==', '===', '!=', '!==']);
const WATCHDOG_RE = /^\s*(?:timing-)?watchdog\s*:\s*(.*)$/i;
const WATCHDOG_ALPHA_RE = /[A-Za-z0-9\u4e00-\u9fff]/;
const METRICS = [['timing', '裸定时器/墙钟差值', 'firstTimingLine'], ['rawFs', '裸 rename/rm', 'firstFsLine']];
const BLOCK_SCOPES = new Set(['Program', 'BlockStatement', 'CatchClause', 'ForStatement', 'ForInStatement', 'ForOfStatement']);
const FN_SCOPES = new Set(['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression']);
const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const isPlainObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const isValidRelKey = k => typeof k === 'string' && k.length > 0 && !k.includes('\\') && !k.startsWith('/') && !/^[A-Za-z]:/.test(k) && !k.includes('\0') && !k.endsWith('/') && !k.includes('//') && k.split('/').every(s => s !== '' && s !== '.' && s !== '..');
const unwrapChain = n => { while (n?.type === 'ChainExpression') n = n.expression; return n; };
const strLit = n => (n?.type === 'Literal' && typeof n.value === 'string' ? n.value : null);
const staticStr = n => strLit(n) ?? (n?.type === 'TemplateLiteral' && n.expressions.length === 0 && n.quasis.length === 1 ? (n.quasis[0].value?.cooked ?? null) : null);
const getPropName = n => (n?.type !== 'MemberExpression' ? null : (n.computed ? staticStr(n.property) : (n.property?.type === 'Identifier' ? n.property.name : null)));
const getKeyName = p => (!p.computed && p.key?.type === 'Identifier' ? p.key.name : staticStr(p.key));
const moduleKind = spec => (MODULE_KINDS.has(spec) ? { kind: MODULE_KINDS.get(spec) } : null);
const isExcludedRel = rel => SKIP_PREFIXES.some(pre => rel.startsWith(pre) || `${rel}/` === pre) || isSkipped(rel) || isArchive(rel);

async function loadAcorn() {
  try { return await import('acorn'); } catch (err) {
    if (err?.code !== 'ERR_MODULE_NOT_FOUND' && err?.code !== 'MODULE_NOT_FOUND') throw err;
    return createRequire(path.join(process.cwd(), 'package.json'))('acorn');
  }
}

function isInsideRoot(realPath, rootReal) {
  const rel = path.relative(process.platform === 'win32' ? rootReal.toLowerCase() : rootReal, process.platform === 'win32' ? realPath.toLowerCase() : realPath);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function findDuplicateJsonKey(text) {
  let i = 0;
  const n = text.length;
  const ws = () => { while (i < n && ' \t\r\n'.includes(text[i])) i++; };
  const readStr = () => { const s = i++; while (i < n) { const c = text[i++]; if (c === '\\') i++; else if (c === '"') return JSON.parse(text.slice(s, i)); } return ''; };
  const walk = () => {
    ws();
    const ch = text[i];
    if (ch === '{' || ch === '[') {
      const isObj = ch === '{'; const seen = isObj ? new Set() : null;
      i++; ws(); if (text[i] === (isObj ? '}' : ']')) { i++; return null; }
      while (i < n) {
        if (isObj) { ws(); const k = readStr(); if (seen.has(k)) return k; seen.add(k); ws(); i++; }
        const dup = walk(); if (dup !== null) return dup;
        ws(); if (text[i] === ',') { i++; continue; }
        i++; return null;
      }
    } else if (ch === '"') readStr();
    else while (i < n && !',]} \t\r\n'.includes(text[i])) i++;
    return null;
  };
  return walk();
}

export function loadBaseline(ctx) {
  let raw;
  try { raw = typeof ctx.read === 'function' ? ctx.read(BASELINE_FILE) : fs.readFileSync(ctx.abs(BASELINE_FILE), 'utf8'); } catch (err) {
    return { ok: false, error: `缺少或无法读取棘轮基线 ${BASELINE_FILE}：${err?.message ?? err}` };
  }
  let parsed;
  try { parsed = JSON.parse(raw); } catch (err) { return { ok: false, error: `无法解析 ${BASELINE_FILE}：${err?.message ?? err}` }; }
  const dup = findDuplicateJsonKey(raw);
  if (dup !== null) return { ok: false, error: `${BASELINE_FILE} 存在重复 JSON 键：${dup}` };
  if (!isPlainObj(parsed) || parsed.schemaVersion !== 1 || parsed.rule !== RULE_ID || !isPlainObj(parsed.files)) {
    return { ok: false, error: `${BASELINE_FILE} 结构非法：需为 schemaVersion=1、rule="${RULE_ID}" 且含 files 对象` };
  }
  for (const [k, v] of Object.entries(parsed.files)) {
    if (!isValidRelKey(k)) return { ok: false, error: `${BASELINE_FILE} 含非法路径键：${JSON.stringify(k)}` };
    const entries = isPlainObj(v) ? Object.entries(v) : [];
    if (!entries.length) return { ok: false, error: `${BASELINE_FILE} 中 ${k} 必须为非空对象` };
    for (const [m, cap] of entries) {
      if ((m !== 'timing' && m !== 'rawFs') || !Number.isSafeInteger(cap) || cap <= 0) return { ok: false, error: `${BASELINE_FILE} 中 ${k}.${m} 必须为正整数（仅允许 timing/rawFs）` };
    }
  }
  return { ok: true, files: parsed.files };
}

function parseWithAcorn(rel, source, acornMod) {
  const tryParse = sourceType => { const comments = []; return { ast: acornMod.parse(source, { ecmaVersion: 'latest', sourceType, locations: true, allowHashBang: true, onComment: comments }), comments }; };
  try { return { ok: true, ...tryParse('module') }; } catch (err) {
    if (rel.endsWith('.mjs')) return { ok: false, error: { line: err?.loc?.line ?? 1, message: err?.message ?? String(err) } };
    try { return { ok: true, ...tryParse('script') }; } catch (err2) { return { ok: false, error: { line: err2?.loc?.line ?? err?.loc?.line ?? 1, message: err2?.message ?? err?.message ?? String(err2) } }; }
  }
}

function collectWatchdogLines(source, comments) {
  const exempt = new Set(); const lines = source.split(/\r?\n/);
  const ok = txt => { const m = WATCHDOG_RE.exec(txt); return Boolean(m && m[1].trim().length >= 2 && WATCHDOG_ALPHA_RE.test(m[1].trim())); };
  for (const c of comments) {
    const parts = c.type === 'Block' ? c.value.split(/\r?\n/).map(l => l.replace(/^\s*\*\s?/, '')) : [c.value];
    if (!parts.some(ok)) continue;
    const { line: sLine, column: sCol } = c.loc.start; const { line: eLine, column: eCol } = c.loc.end;
    exempt.add(eLine);
    if (!(lines[sLine - 1] ?? '').slice(0, sCol).trim() && (c.type !== 'Block' || !(lines[eLine - 1] ?? '').slice(eCol).trim())) exempt.add(eLine + 1);
  }
  return exempt;
}

function parseEnableApis(args) {
  if (!args.length) return new Set(ALL_MOCKED_APIS);
  if (args.length !== 1 || args[0]?.type !== 'ObjectExpression') return new Set();
  let apis = null;
  for (const p of args[0].properties) {
    const key = p.type === 'Property' && !p.computed && p.kind === 'init' ? getKeyName(p) : null;
    if (key !== 'apis' && key !== 'now') return new Set();
    if (key === 'apis') {
      if (apis !== null || p.value.type !== 'ArrayExpression') return new Set();
      apis = new Set();
      for (const el of p.value.elements) { const n = strLit(el); if (!n || !ALL_MOCKED_APIS.has(n)) return new Set(); apis.add(n); }
    }
  }
  return apis ?? new Set(ALL_MOCKED_APIS);
}

function derivePropBinding(base, prop) {
  if (!base || !prop) return null;
  if (prop === 'default' && MODULE_NS_KINDS.has(base.kind)) return base;
  if (base.kind === 'fs-ns' && prop === 'promises') return { kind: 'fsp-ns' };
  if ((base.kind === 'fs-ns' || base.kind === 'fsp-ns') && FS_MUT.has(prop)) return { kind: 'fs-rm' };
  if (base.kind === 'timers-ns' && prop === 'promises') return { kind: 'timers-promises-ns' };
  if ((base.kind === 'timers-ns' || base.kind === 'timers-promises-ns') && TIMER_APIS.has(prop)) return { kind: 'timer-fn', api: prop };
  if (base.kind === 'perf-hooks-ns' && prop === 'performance') return { kind: 'perf-obj' };
  if (base.kind === 'test-ns' && prop === 'mock') return { kind: 'mock-obj', key: 'mock' };
  if (base.kind === 'mock-obj' && prop === 'timers') return { kind: 'timers-ctrl', key: `${base.key}.timers` };
  if (base.kind === 'raw-obj' && prop === 'mock') return { kind: 'mock-obj', key: `${base.key}.mock` };
  return null;
}

const lookup = (name, scopes) => { for (let i = scopes.length - 1; i >= 0; i--) if (scopes[i].bindings.has(name)) return scopes[i].bindings.get(name); return null; };
const memberKey = (expr, scopes) => {
  expr = unwrapChain(expr);
  if (expr?.type === 'Identifier') return lookup(expr.name, scopes)?.key ?? expr.name;
  if (expr?.type === 'MemberExpression') { const p = getPropName(expr); const o = memberKey(expr.object, scopes); return p && o ? `${o}.${p}` : null; }
  return expr?.type === 'ThisExpression' ? 'this' : null;
};

function resolveExprBinding(expr, scopes) {
  expr = unwrapChain(expr);
  if (!expr) return null;
  if (expr.type === 'AwaitExpression') return resolveExprBinding(expr.argument, scopes);
  if (expr.type === 'ImportExpression') return moduleKind(staticStr(expr.source));
  if (expr.type === 'Identifier') return lookup(expr.name, scopes);
  if (expr.type === 'CallExpression') {
    const c = unwrapChain(expr.callee);
    const mod = c?.type === 'Identifier' && c.name === 'require' && !lookup('require', scopes) && expr.arguments.length === 1 ? staticStr(expr.arguments[0]) : null;
    return mod ? moduleKind(mod) : null;
  }
  if (expr.type === 'MemberExpression') {
    const prop = getPropName(expr); if (!prop) return null;
    const obj = unwrapChain(expr.object); const base = resolveExprBinding(obj, scopes);
    const derived = derivePropBinding(base, prop); if (derived) return derived;
    if (prop === 'promises' && (!base || base.kind === 'shadowed' || base.kind === 'raw-obj')) return { kind: 'fsp-ns' };
    if (prop === 'mock' && (!base || base.kind === 'shadowed' || base.kind === 'raw-obj')) { const k = memberKey(obj, scopes); return k ? { kind: 'mock-obj', key: `${k}.mock` } : null; }
  }
  return null;
}

function resolveTimersCtrlKey(expr, scopes) {
  expr = unwrapChain(expr);
  if (expr?.type === 'Identifier') { const b = lookup(expr.name, scopes); return b?.kind === 'timers-ctrl' ? b.key : null; }
  if (expr?.type === 'MemberExpression' && getPropName(expr) === 'timers') {
    const obj = unwrapChain(expr.object);
    if (obj?.type === 'Identifier') { const b = lookup(obj.name, scopes); return b?.kind === 'mock-obj' ? `${b.key}.timers` : (!b && obj.name === 'mock' ? 'mock.timers' : null); }
    const mb = resolveExprBinding(obj, scopes);
    return mb?.kind === 'mock-obj' ? `${mb.key}.timers` : null;
  }
  return null;
}

function bindPattern(pat, src, sc) {
  if (!pat) return;
  if (pat.type === 'Identifier') sc.bindings.set(pat.name, src ?? { kind: 'shadowed', key: `${pat.name}@${sc.id}` });
  else if (pat.type === 'AssignmentPattern') bindPattern(pat.left, src, sc);
  else if (pat.type === 'RestElement') bindPattern(pat.argument, null, sc);
  else if (pat.type === 'ArrayPattern') for (const el of pat.elements) bindPattern(el, null, sc);
  else if (pat.type === 'ObjectPattern') for (const p of pat.properties) bindPattern(p.type === 'RestElement' ? p.argument : p.value, p.type === 'RestElement' ? null : derivePropBinding(src, getKeyName(p)), sc);
}

const isGlobalOrId = (node, name, scopes) => {
  node = unwrapChain(node);
  if (node?.type === 'Identifier') return node.name === name && !lookup(name, scopes);
  const o = node?.type === 'MemberExpression' && getPropName(node) === name ? unwrapChain(node.object) : null;
  return Boolean(o?.type === 'Identifier' && GLOBALS.has(o.name) && !lookup(o.name, scopes));
};

const isApiMocked = (api, scopes) => {
  for (let i = scopes.length - 1; i >= 0; i--) {
    for (const set of scopes[i].mockTimers.values()) if (set.has(api)) return true;
    if (scopes[i].isFn) break;
  }
  return false;
};

const clearMockKey = (key, scopes) => { for (let i = scopes.length - 1; i >= 0; i--) { scopes[i].mockTimers.delete(key); if (scopes[i].isFn) break; } };

export function parseAndScan(rel, source, acornMod) {
  const parsed = parseWithAcorn(rel, source, acornMod);
  if (!parsed.ok) return { timing: 0, rawFs: 0, firstTimingLine: null, firstFsLine: null, parseErrors: [parsed.error] };
  const isTest = TEST_FILE_RE.test(rel);
  const checkRawFs = !HELPER_EXEMPT_FILES.has(rel);
  const watchdogLines = collectWatchdogLines(source, parsed.comments);
  const timingNodes = new Set(); const rawFsNodes = new Set();
  let firstTimingLine = null; let firstFsLine = null; let nextScopeId = 1;
  const scopes = []; const stack = [];
  const mkScope = isFn => ({ id: nextScopeId++, isFn, bindings: new Map(), mockTimers: new Map() });
  const shadow = (sc, name) => sc?.bindings.set(name, { kind: 'shadowed', key: `${name}@${sc.id}` });
  const recordTiming = (node, api) => {
    const line = node.loc?.start?.line ?? 1;
    if (timingNodes.has(node) || watchdogLines.has(line) || (api && isApiMocked(api, scopes))) return;
    timingNodes.add(node); if (firstTimingLine === null || line < firstTimingLine) firstTimingLine = line;
  };
  const recordRawFs = node => {
    const line = node.loc?.start?.line ?? 1;
    if (rawFsNodes.has(node)) return;
    rawFsNodes.add(node); if (firstFsLine === null || line < firstFsLine) firstFsLine = line;
  };

  function checkCall(node) {
    const callee = unwrapChain(node.callee);
    if (callee?.type === 'Identifier') {
      const b = lookup(callee.name, scopes);
      if (isTest && (b?.kind === 'timer-fn' || (!b && TIMING_NAMES.has(callee.name)))) recordTiming(node, b?.api ?? (TIMER_APIS.has(callee.name) ? callee.name : null));
      if (checkRawFs && (b?.kind === 'fs-rm' || (!b && FS_SYNC_BARE.has(callee.name)))) recordRawFs(node);
      return;
    }
    if (callee?.type !== 'MemberExpression') return;
    const prop = getPropName(callee);
    let up = stack.length - 1; if (stack[up]?.type === 'ChainExpression') up--;
    const eff = stack[up];
    const ctrlKey = (prop === 'enable' || prop === 'reset') ? resolveTimersCtrlKey(callee.object, scopes) : null;
    if (ctrlKey && prop === 'reset') clearMockKey(ctrlKey, scopes);
    else if (ctrlKey && prop === 'enable' && stack[stack.length - 1]?.type === 'ExpressionStatement' && (stack[stack.length - 2]?.type === 'BlockStatement' || stack[stack.length - 2]?.type === 'Program')) {
      const cur = scopes[scopes.length - 1]; const apis = parseEnableApis(node.arguments);
      if (cur && apis.size) cur.mockTimers.set(ctrlKey, apis); else cur?.mockTimers.delete(ctrlKey);
    }
    const o = unwrapChain(callee.object);
    if (isTest && TIMER_APIS.has(prop)) {
      const ob = resolveExprBinding(o, scopes);
      if (ob?.kind === 'timers-ns' || ob?.kind === 'timers-promises-ns' || (!ob && o?.type === 'Identifier' && GLOBALS.has(o.name))) recordTiming(node, prop);
    }
    if (isTest && prop === 'now') {
      const isDate = isGlobalOrId(callee.object, 'Date', scopes);
      const isPerf = !isDate && (isGlobalOrId(callee.object, 'performance', scopes) || resolveExprBinding(callee.object, scopes)?.kind === 'perf-obj');
      if (isDate || isPerf) {
        const hit = (eff?.type === 'BinaryExpression' && WALL_BIN_OPS.has(eff.operator)) || (eff?.type === 'VariableDeclarator' && eff.id?.type === 'Identifier' && WALL_ASSIGN_RE.test(eff.id.name)) || (eff?.type === 'AssignmentExpression' && eff.left?.type === 'Identifier' && WALL_ASSIGN_RE.test(eff.left.name));
        if (hit) recordTiming(node, isDate ? 'Date' : null);
      }
    }
    if (checkRawFs && FS_MUT.has(prop)) {
      const isPromisesProp = o?.type === 'MemberExpression' && getPropName(o) === 'promises';
      const ob = isPromisesProp
        ? (() => {
          const oo = unwrapChain(o.object);
          const oob = resolveExprBinding(oo, scopes);
          return (oob?.kind === 'fs-ns' || (!oob && oo?.type === 'Identifier' && FS_NS.has(oo.name))) ? { kind: 'fsp-ns' } : null;
        })()
        : resolveExprBinding(o, scopes);
      if (ob?.kind === 'fs-ns' || ob?.kind === 'fsp-ns' || (!ob && o?.type === 'Identifier' && FS_NS.has(o.name))) recordRawFs(node);
    }
  }

  function visit(node) {
    if (!node?.type) return;
    const t = node.type;
    if (BLOCK_SCOPES.has(t)) {
      const sc = mkScope(t === 'Program'); scopes.push(sc);
      if (t === 'CatchClause' && node.param) bindPattern(node.param, null, sc);
      walkChildren(node); scopes.pop(); return;
    }
    if (FN_SCOPES.has(t)) {
      if (t === 'FunctionDeclaration' && node.id?.name) shadow(scopes[scopes.length - 1], node.id.name);
      const sc = mkScope(true); scopes.push(sc);
      if (t === 'FunctionExpression' && node.id?.name) shadow(sc, node.id.name);
      for (const p of node.params) bindPattern(p, null, sc);
      stack.push(node); visit(node.body); stack.pop(); scopes.pop(); return;
    }
    if (t === 'ClassDeclaration' && node.id?.name) shadow(scopes[scopes.length - 1], node.id.name);
    if (t === 'ImportDeclaration') {
      const mk = moduleKind(node.source?.value); const cur = scopes[scopes.length - 1];
      for (const s of node.specifiers) { const imp = s.imported?.name ?? s.imported?.value; cur?.bindings.set(s.local.name, (s.type === 'ImportSpecifier' && imp !== 'default' ? derivePropBinding(mk, imp) : mk) ?? { kind: 'shadowed', key: `${s.local.name}@${cur.id}` }); }
      return;
    }
    if (t === 'VariableDeclarator') {
      if (node.init) { stack.push(node); visit(node.init); stack.pop(); }
      const cur = scopes[scopes.length - 1]; let src = node.init ? resolveExprBinding(node.init, scopes) : null;
      if ((!src || src.kind === 'shadowed') && node.init && node.id.type === 'ObjectPattern') { const k = memberKey(node.init, scopes); if (k) src = { kind: 'raw-obj', key: k }; }
      if (cur) bindPattern(node.id, src, cur);
      return;
    }
    if (t === 'CallExpression') checkCall(node);
    walkChildren(node);
  }

  function walkChildren(node) {
    stack.push(node);
    for (const k of Object.keys(node)) {
      if (k === 'loc' || k === 'start' || k === 'end' || k === 'type') continue;
      const v = node[k];
      if (Array.isArray(v)) { for (const c of v) if (c?.type) visit(c); }
      else if (v?.type) visit(v);
    }
    stack.pop();
  }

  visit(parsed.ast);
  return { timing: timingNodes.size, rawFs: rawFsNodes.size, firstTimingLine, firstFsLine, parseErrors: [] };
}

function collectFiles(ctx) {
  const findings = []; const files = [];
  const errOf = (file, message) => findings.push({ level: 'error', file, message });
  let rootReal;
  try { rootReal = fs.realpathSync(ctx.root); } catch (err) { return { files, findings: [{ level: 'error', file: null, message: `无法解析仓库根目录 realpath：${err?.message ?? err}` }] }; }
  const visited = new Set([rootReal]);
  const safeReal = (abs, rel, label) => {
    let real;
    try { real = fs.realpathSync(abs); } catch (err) { errOf(rel, `${label}解析失败（${err?.code || 'ERROR'}：悬空/循环/不可访问）：${err?.message ?? err}`); return null; }
    if (!isInsideRoot(real, rootReal)) { errOf(rel, `${label}越界指向仓库外部：${rel}`); return null; }
    return real;
  };
  const isTransientUntrackedFilm = rel => {
    const segs = rel.split('/');
    if (segs[0] !== 'films' || !segs[1] || !TRANSIENT_FILM_RE.test(segs[1])) return false;
    const g = ctx.git(['ls-files', '--', `films/${segs[1]}`]);
    return Boolean(g.ok && !g.stdout.trim());
  };
  const checkSymlinkTarget = (abs, rel) => {
    const targetReal = safeReal(abs, rel, '符号链接');
    if (!targetReal) return;
    const targetRel = path.relative(rootReal, targetReal).split(path.sep).join('/');
    let targetSt;
    try { targetSt = fs.statSync(targetReal); } catch (err) { errOf(rel, `符号链接目标元数据读取失败（${err?.code || 'ERROR'}）：${err?.message ?? err}`); return; }
    if (targetSt.isDirectory()) { errOf(rel, `符号链接指向仓内目录（fail-closed，禁止经由符号链接进入目录或绕过排除规则）：${rel} -> ${targetRel || '.'}`); return; }
    if (!targetSt.isFile()) { errOf(rel, `符号链接指向非普通文件目标（fail-closed）：${rel} -> ${targetRel || '.'}`); return; }
    if (isExcludedRel(targetRel) || HELPER_EXEMPT_FILES.has(targetRel) || isTransientUntrackedFilm(targetRel)) { errOf(rel, `符号链接指向排除或豁免目标（fail-closed）：${rel} -> ${targetRel}`); return; }
    if (TEST_FILE_RE.test(rel) && !TEST_FILE_RE.test(targetRel)) { errOf(rel, `测试文件符号链接指向非测试目标（fail-closed）：${rel} -> ${targetRel}`); return; }
    if (JS_FILE_RE.test(rel) && !JS_FILE_RE.test(targetRel)) { errOf(rel, `脚本符号链接指向非 JS 目标（fail-closed）：${rel} -> ${targetRel}`); return; }
    findings.push({ level: 'info', file: rel, message: `跳过仓内符号链接（不跟随递归）：${rel}` });
  };
  const walkDir = (dirReal, prefix) => {
    let entries;
    try { entries = fs.readdirSync(dirReal, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)); } catch (err) { errOf(prefix || null, `不可读目录 ${prefix || '.'}：${err?.message ?? err}`); return; }
    for (const ent of entries) {
      const rel = prefix ? `${prefix}/${ent.name}` : ent.name;
      if (isExcludedRel(rel)) continue;
      const abs = path.join(dirReal, ent.name);
      let st;
      try { st = fs.lstatSync(abs); } catch (err) { errOf(rel, `无法读取条目元数据（${err?.code || 'ERROR'}）：${err?.message ?? err}`); continue; }
      if (st.isSymbolicLink()) checkSymlinkTarget(abs, rel);
      else if (st.isDirectory()) {
        const segs = rel.split('/');
        if (segs[0] === 'films' && segs.length === 2 && isTransientUntrackedFilm(rel)) continue;
        const nextReal = safeReal(abs, rel, '目录');
        if (nextReal && !visited.has(nextReal)) { visited.add(nextReal); walkDir(nextReal, rel); }
      } else if (st.isFile() && JS_FILE_RE.test(rel)) {
        const fileReal = safeReal(abs, rel, '文件'); if (fileReal) files.push({ rel, fileReal });
      }
    }
  };
  walkDir(rootReal, ''); files.sort((a, b) => a.rel.localeCompare(b.rel));
  return { files, findings };
}

export default {
  id: RULE_ID,
  title: '时序敏感测试与裸 rename/rm 调用只减不增棘轮门禁（AST + realpathSync fail-closed）',
  async run(ctx) {
    let acornMod;
    try { acornMod = await loadAcorn(); } catch (err) { return [{ level: 'error', file: null, message: `无法加载 acorn 解析器（fail-closed）：${err?.message ?? err}` }]; }
    const baseline = loadBaseline(ctx);
    if (!baseline.ok) return [{ level: 'error', file: BASELINE_FILE, message: baseline.error, hint: `修正 ${BASELINE_FILE}` }];
    const { files, findings } = collectFiles(ctx);
    if (!files.length && !findings.some(f => f.level === 'error')) return [...findings, { level: 'error', file: null, message: '未扫描到任何 .js/.mjs 文件（0 样本防护）' }];
    const seen = new Set();
    const downMsg = (rel, m, cur, cap) => `${rel} 的 ${m} 已降至 ${cur} < 基线 ${cap}，请同步下调基线锁死战果${cur === 0 ? '（清零项须移出）' : ''}`;
    for (const { rel, fileReal } of files) {
      seen.add(rel);
      let source;
      try { source = fs.readFileSync(fileReal, 'utf8'); } catch (err) { findings.push({ level: 'error', file: rel, message: `无法读取文件（UTF-8）：${err?.message ?? err}` }); continue; }
      const res = parseAndScan(rel, source, acornMod);
      if (res.parseErrors.length) { for (const pe of res.parseErrors) findings.push({ level: 'error', file: rel, line: pe.line, message: `AST 解析失败（fail-closed）：${pe.message}` }); continue; }
      const base = hasOwn(baseline.files, rel) ? baseline.files[rel] : {};
      for (const [m, label, lineKey] of METRICS) {
        const cur = res[m]; const cap = hasOwn(base, m) ? base[m] : 0;
        if (cur > cap) findings.push({ level: 'error', file: rel, line: res[lineKey] ?? 1, message: cap === 0 ? `新增${label}违规（当前 ${cur} 处）` : `${label}超过棘轮基线：当前 ${cur} > 基线 ${cap}`, hint: m === 'timing' ? '改用确定性信号或 mock.timers，或添加 // watchdog: <原因>' : '改用 core/foundation/atomic-fs.mjs' });
        else if (cur < cap) findings.push({ level: 'error', file: BASELINE_FILE, message: downMsg(rel, m, cur, cap), hint: `更新 ${BASELINE_FILE}` });
      }
    }
    for (const [rel, base] of Object.entries(baseline.files)) {
      if (seen.has(rel)) continue;
      for (const [m] of METRICS) if (hasOwn(base, m)) findings.push({ level: 'error', file: BASELINE_FILE, message: downMsg(rel, m, 0, base[m]), hint: `更新 ${BASELINE_FILE}` });
    }
    if (!findings.some(f => f.level === 'error')) findings.push({ level: 'info', message: `已扫描 ${files.length} 个 .js/.mjs 文件，棘轮基线锁定 ${Object.keys(baseline.files).length} 个文件，0 新增，0 过期` });
    return findings;
  },
};
