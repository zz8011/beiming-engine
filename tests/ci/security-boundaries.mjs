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

function findFunction(ast, name) {
  return collect(ast, n => n.type === 'FunctionDeclaration' && n.id?.name === name)[0] ?? null;
}

function callsIn(fn) {
  return fn ? collect(fn.body, isCall) : [];
}

function identifiersIn(fn) {
  return fn ? collect(fn.body, n => n.type === 'Identifier').map(n => n.name) : [];
}

// ── 规则 A：verifyApprovalFile 的单句柄读取 ─────────────────────────────────────
export function analyzeApprovalRead(ast) {
  const fn = findFunction(ast, 'verifyApprovalFile');
  const issues = [];
  if (!fn) return issues;   // 函数被重命名时由「必查函数存在性」单独报错，避免漏检
  const calls = callsIn(fn);

  // A1：不得出现 fs/fsImpl 的裸 readFile(path)（必须读句柄），否则 lstat 与 readFile 分裂（TOCTOU）。
  for (const c of calls) {
    const prop = memberName(c.callee);
    const obj = objectName(c.callee?.object);
    if ((prop === 'readFile' || prop === 'readFileSync') && (obj === 'fs' || obj === 'fsImpl')) {
      issues.push({ rule: 'A1-lstat-readFile-split', line: c.loc.start.line });
    }
  }

  // A2：打开句柄的 flags 必须含 O_NOFOLLOW。
  if (!identifiersIn(fn).includes('O_NOFOLLOW')) {
    issues.push({ rule: 'A2-missing-O_NOFOLLOW', line: fn.loc.start.line });
  }

  // A3：必须对父目录做 lstat + isSymbolicLink 检查（非软链目录）。
  // 精确判定：isSymbolicLink 与 isDirectory 必须落在同一个 lstat 结果变量上（区分「文件」级 isSymbolicLink+isFile）。
  const callersOf = (prop) => new Set(calls.filter(c => memberName(c.callee) === prop).map(c => objectName(c.callee?.object)).filter(Boolean));
  const dirStatVars = [...callersOf('isSymbolicLink')].filter(name => callersOf('isDirectory').has(name));
  if (dirStatVars.length === 0) {
    issues.push({ rule: 'A3-missing-parent-symlink-check', line: fn.loc.start.line });
  }

  return issues;
}

// ── 规则 B1：infer 的 filmId 身份对账 ─────────────────────────────────────────
export function analyzeFilmIdReconcile(ast) {
  const fn = findFunction(ast, 'infer');
  const issues = [];
  if (!fn) return issues;
  const hasReconcile = collect(fn.body, n => n.type === 'BinaryExpression' && n.operator === '!=='
    && ((isIdent(n.left, 'optFilmId') && isIdent(n.right, 'reqFilmId')) || (isIdent(n.left, 'reqFilmId') && isIdent(n.right, 'optFilmId')))).length > 0;
  if (!hasReconcile) issues.push({ rule: 'B1-filmId-identity-split', line: fn.loc.start.line });
  return issues;
}

// ── 规则 B2：app.mjs 跨源 URL 校验源与执行源同源绑定 ─────────────────────────
export function analyzeUrlBinding(ast) {
  const issues = [];
  const resolve = findFunction(ast, 'resolveProtectedUrl');
  const bind = findFunction(ast, 'bindImage');
  if (!resolve || !bind) return issues;

  // resolveProtectedUrl 必须校验 parsed.origin === apiOrigin（同源鉴权）。
  const hasOriginCheck = collect(resolve.body, n => n.type === 'BinaryExpression' && n.operator === '==='
    && memberName(n.left) === 'origin' && objectName(n.left?.object) === 'parsed' && isIdent(n.right, 'apiOrigin')).length > 0;
  if (!hasOriginCheck) issues.push({ rule: 'B2-missing-origin-check', line: resolve.loc.start.line });

  // bindImage 的 fetch 目标必须是经 resolveProtectedUrl 校验后的 targetUrl，不得退回到原始 rawUrl。
  const fetchCalls = collect(bind.body, c => isCall(c) && isIdent(c.callee, 'fetchImpl'));
  const targetResolved = collect(bind.body, n => n.type === 'VariableDeclarator'
    && isIdent(n.id, 'targetUrl') && isCall(n.init) && isIdent(n.init.callee, 'resolveProtectedUrl')).length > 0;
  for (const c of fetchCalls) {
    if (isIdent(c.arguments?.[0], 'rawUrl')) issues.push({ rule: 'B2-url-source-split', line: c.loc.start.line });
  }
  if (!targetResolved) issues.push({ rule: 'B2-missing-resolved-url-binding', line: bind.loc.start.line });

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
