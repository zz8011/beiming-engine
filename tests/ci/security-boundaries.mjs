// 北冥 CI 静态守卫 · 2B-3「symlink-check-write-identity-split」的 AST 扫描器（PR #136/#137 复发根因）。
// 不变量：
//   规则 A（TOCTOU / Symlink）：安全边界文件读取（verifyApprovalFile）不得 lstat 后另行 readFile(path) 分裂，
//     必须校验父目录非软链（lstat + isSymbolicLink）并走 O_NOFOLLOW 单句柄读取；
//   规则 B（校验源与执行源同源绑定）：infer 不得把 opts.filmId 与 request.filmId 分裂；
//     createAuthImageLoader 的跨源 URL 鉴权不得出现「校验 URL 与实际 fetch URL」分裂。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as acorn from 'acorn';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function parse(src) {
  return acorn.parse(src, { ecmaVersion: 'latest', sourceType: 'module', locations: true });
}

// 轻量递归遍历（acorn AST 无环；跳过 loc/start/end 元数据）。
function collect(node, pred, acc = []) {
  if (!node || typeof node !== 'object') return acc;
  if (Array.isArray(node)) { for (const c of node) collect(c, pred, acc); return acc; }
  if (pred(node)) acc.push(node);
  for (const k of Object.keys(node)) {
    if (k === 'loc' || k === 'start' || k === 'end' || k === 'range') continue;
    const v = node[k];
    if (v && typeof v === 'object') collect(v, pred, acc);
  }
  return acc;
}

const isCall = n => n?.type === 'CallExpression';
const isIdent = (n, name) => n?.type === 'Identifier' && n.name === name;
const memberName = (n) => {
  if (n?.type !== 'MemberExpression') return null;
  if (!n.computed && n.property?.type === 'Identifier') return n.property.name;
  return null;
};
const objectName = (n) => (n?.type === 'Identifier' ? n.name : null);

// 必查函数：函数声明，或变量声明里的箭头函数 / 函数表达式（返回函数体节点，保证 .body 与 .loc 可用）。
function findFunction(ast, name) {
  const decl = collect(ast, n => n.type === 'FunctionDeclaration' && n.id?.name === name)[0];
  if (decl) return decl;
  const varDecl = collect(ast, n => n.type === 'VariableDeclarator'
    && n.id?.type === 'Identifier' && n.id.name === name
    && (n.init?.type === 'ArrowFunctionExpression' || n.init?.type === 'FunctionExpression'))[0];
  return varDecl?.init ?? null;
}

// 找不到必查目标函数时 Fail-Closed：绝不允许静默 return []（守卫被改名/改写即漏检）。
function missingGuard(name) {
  return { rule: 'missing-guard-function', target: name, line: 1 };
}

function callsIn(fn) {
  return fn ? collect(fn.body, isCall) : [];
}

// ── 规则 A：verifyApprovalFile 的单句柄读取 ─────────────────────────────────────
export function analyzeApprovalRead(ast) {
  const fn = findFunction(ast, 'verifyApprovalFile');
  if (!fn) return [missingGuard('verifyApprovalFile')];
  const issues = [];
  const calls = callsIn(fn);

  // A1：不得出现 fs/fsImpl 的裸 readFile(path)（必须读句柄），否则 lstat 与 readFile 分裂（TOCTOU）。
  for (const c of calls) {
    const prop = memberName(c.callee);
    const obj = objectName(c.callee?.object);
    if ((prop === 'readFile' || prop === 'readFileSync') && (obj === 'fs' || obj === 'fsImpl')) {
      issues.push({ rule: 'A1-lstat-readFile-split', line: c.loc.start.line });
    }
  }

  // 绑定来源表（声明与赋值），供 A2 / A3 追踪参数与变量来源共用。
  const sourceOf = new Map();
  for (const n of collect(fn.body, n => n.type === 'VariableDeclarator' || n.type === 'AssignmentExpression')) {
    if (n.type === 'VariableDeclarator' && n.id?.type === 'Identifier') sourceOf.set(n.id.name, n.init);
    else if (n.type === 'AssignmentExpression' && n.left?.type === 'Identifier') sourceOf.set(n.left.name, n.right);
  }

  // A2：open 调用的 flags 参数必须真正携带 O_NOFOLLOW（追踪参数来源）。
  // 只在函数体里搜 O_NOFOLLOW 标识符，会让「安全 flags 声明保留但未传入 open」逃逸。
  const hasNoFollow = (expr) => Boolean(expr) && collect(expr, n => n.type === 'Identifier' && n.name === 'O_NOFOLLOW').length > 0;
  const openCalls = calls.filter(c => memberName(c.callee) === 'open' && ['fs', 'fsImpl'].includes(objectName(c.callee?.object)));
  const openCarriesNoFollow = openCalls.some(c => {
    const flagsArg = c.arguments?.[1];
    if (!flagsArg) return false;
    return hasNoFollow(flagsArg) || (flagsArg.type === 'Identifier' && hasNoFollow(sourceOf.get(flagsArg.name)));
  });
  if (!openCarriesNoFollow) {
    issues.push({ rule: 'A2-missing-O_NOFOLLOW', line: fn.loc.start.line });
  }

  // A3：父目录非软链校验——isSymbolicLink 与 isDirectory 必须落在同一个、且源自 *.lstat(...) 的变量上。
  // 来源追踪拒绝 *.stat(...) 与未知来源（防 lstat→stat 逃逸），也不接受仅文件级的 isSymbolicLink+isFile。
  const callersOf = (prop) => new Set(calls.filter(c => memberName(c.callee) === prop).map(c => objectName(c.callee?.object)).filter(Boolean));
  const dirStatVars = [...callersOf('isSymbolicLink')].filter(name => callersOf('isDirectory').has(name));
  const isLstatCall = (expr) => {
    if (!expr) return false;
    if (expr.type === 'AwaitExpression') return isLstatCall(expr.argument);
    if (!isCall(expr)) return false;
    const prop = memberName(expr.callee);
    if (prop === 'lstat') return true;
    // 明确拒绝其他文件系统读调用（stat/readFile/open 等），未知 callee 也拒绝。
    if (expr.callee?.type === 'MemberExpression' && isCall(expr.callee.object)) {
      return isLstatCall(expr.callee.object);   // 剥掉 .catch(() => null) 等链式调用
    }
    return false;
  };
  if (!dirStatVars.some(name => isLstatCall(sourceOf.get(name)))) {
    issues.push({ rule: 'A3-missing-parent-symlink-check', line: fn.loc.start.line });
  }

  return issues;
}

// ── 规则 B1：infer 的 filmId 身份对账 ─────────────────────────────────────────
export function analyzeFilmIdReconcile(ast) {
  const fn = findFunction(ast, 'infer');
  if (!fn) return [missingGuard('infer')];
  const issues = [];
  const hasReconcile = collect(fn.body, n => n.type === 'BinaryExpression' && n.operator === '!=='
    && ((isIdent(n.left, 'optFilmId') && isIdent(n.right, 'reqFilmId')) || (isIdent(n.left, 'reqFilmId') && isIdent(n.right, 'optFilmId')))).length > 0;
  if (!hasReconcile) issues.push({ rule: 'B1-filmId-identity-split', line: fn.loc.start.line });

  // B1-来源：被比较的两个绑定必须各自源自 opts.filmId 与 request.filmId。
  // 只认比较的标识符名，会让「两个绑定取自同一输入」的混用逃逸（比较退化成同值自比，恒不成立）。
  const sourceOf = new Map();
  for (const n of collect(fn.body, n => n.type === 'VariableDeclarator' || n.type === 'AssignmentExpression')) {
    if (n.type === 'VariableDeclarator' && n.id?.type === 'Identifier') sourceOf.set(n.id.name, n.init);
    else if (n.type === 'AssignmentExpression' && n.left?.type === 'Identifier') sourceOf.set(n.left.name, n.right);
  }
  const bindingSource = (name) => {
    const init = sourceOf.get(name);
    if (!init) return null;
    const e = init.type === 'AwaitExpression' ? init.argument : init;
    return isCall(e) ? (e.arguments?.[0] ?? null) : e;   // 取首个实参作为来源
  };
  const isInputFilmId = (expr, objName) => expr?.type === 'MemberExpression'
    && objectName(expr.object) === objName && memberName(expr) === 'filmId';
  if (!isInputFilmId(bindingSource('optFilmId'), 'opts') || !isInputFilmId(bindingSource('reqFilmId'), 'request')) {
    issues.push({ rule: 'B1-filmId-source-mismatch', line: fn.loc.start.line });
  }
  return issues;
}

// ── 规则 B2：app.mjs 跨源 URL 校验源与执行源同源绑定 ─────────────────────────
export function analyzeUrlBinding(ast) {
  const issues = [];
  const resolve = findFunction(ast, 'resolveProtectedUrl');
  const bind = findFunction(ast, 'bindImage');
  if (!resolve) issues.push(missingGuard('resolveProtectedUrl'));
  if (!bind) issues.push(missingGuard('bindImage'));

  if (resolve) {
    // resolveProtectedUrl 必须校验 parsed.origin === apiOrigin（同源鉴权）。
    const hasOriginCheck = collect(resolve.body, n => n.type === 'BinaryExpression' && n.operator === '==='
      && memberName(n.left) === 'origin' && objectName(n.left?.object) === 'parsed' && isIdent(n.right, 'apiOrigin')).length > 0;
    if (!hasOriginCheck) issues.push({ rule: 'B2-missing-origin-check', line: resolve.loc.start.line });
  }

  if (bind) {
    // 正向白名单：fetch 目标必须绑定自 resolveProtectedUrl 的返回值（校验源与执行源同源），
    // 且每次 fetchImpl(arg0) 的 arg0 必须是该绑定标识符本身——黑名单裸 rawUrl 会被 rawUrl.trim() 等表达式绕过。
    const resolvedVars = new Set();
    for (const n of collect(bind.body, n => n.type === 'VariableDeclarator' || n.type === 'AssignmentExpression')) {
      const init = n.type === 'VariableDeclarator' ? n.init : n.right;
      if (init && isCall(init) && isIdent(init.callee, 'resolveProtectedUrl')) {
        const id = n.type === 'VariableDeclarator' ? n.id : n.left;
        if (id?.type === 'Identifier') resolvedVars.add(id.name);
      }
    }
    const fetchCalls = collect(bind.body, c => isCall(c) && isIdent(c.callee, 'fetchImpl'));
    if (fetchCalls.length === 0) {
      issues.push({ rule: 'B2-missing-fetch-binding', line: bind.loc.start.line });
    }
    for (const c of fetchCalls) {
      const arg0 = c.arguments?.[0];
      if (!(arg0?.type === 'Identifier' && resolvedVars.has(arg0.name))) {
        issues.push({ rule: 'B2-url-source-split', line: c.loc.start.line });
      }
    }
  }

  return issues;
}

// ── 仓库级检查：真实主干必须零问题 ─────────────────────────────────────────────
export function checkSecurityBoundaries(root = ROOT) {
  const findings = [];
  const scan = (rel, analyzer) => {
    const file = path.join(root, rel);
    if (!fs.existsSync(file)) {
      findings.push({ file: rel, rule: 'missing-guard-subject', line: 0 });
      return;
    }
    for (const issue of analyzer(parse(fs.readFileSync(file, 'utf8')))) {
      findings.push({ file: rel, ...issue });
    }
  };
  scan('core/api/infer/gateway.mjs', analyzeApprovalRead);
  scan('core/api/infer/gateway.mjs', analyzeFilmIdReconcile);
  scan('core/api/workbench/app.mjs', analyzeUrlBinding);
  return findings;
}
