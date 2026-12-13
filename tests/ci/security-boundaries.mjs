// 通过 AST 检查审批文件的安全读取，以及 filmId 和 URL 的校验值与实际使用值是否一致。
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

const unwrap = (n) => (n?.type === 'ChainExpression' ? unwrap(n.expression) : n);
const isCall = n => unwrap(n)?.type === 'CallExpression';
const isIdent = (n, name) => n?.type === 'Identifier' && n.name === name;
const memberName = (n) => {
  const m = unwrap(n);
  if (m?.type !== 'MemberExpression') return null;
  if (!m.computed && m.property?.type === 'Identifier') return m.property.name;
  if (m.computed && m.property?.type === 'Literal' && typeof m.property.value === 'string') return m.property.value;
  return null;
};
const objectName = (n) => (unwrap(n)?.type === 'Identifier' ? unwrap(n).name : null);

const FS_MODULE_SPECS = new Set(['fs', 'node:fs', 'fs/promises', 'node:fs/promises']);
const FS_PROMISES_SPECS = new Set(['fs/promises', 'node:fs/promises']);
const READ_FILE_METHODS = new Set(['readFile', 'readFileSync']);

// 从 Pattern（标识符或解构对象）收集被覆盖的标识符名，供作用域失效与解构追踪共用。
function patternIds(pat, acc = []) {
  if (!pat) return acc;
  if (pat.type === 'Identifier') acc.push(pat.name);
  else if (pat.type === 'AssignmentPattern') patternIds(pat.left, acc);
  else if (pat.type === 'RestElement') patternIds(pat.argument, acc);
  else if (pat.type === 'ArrayPattern') { for (const el of pat.elements) patternIds(el, acc); }
  else if (pat.type === 'ObjectPattern') {
    for (const p of pat.properties) {
      if (p.type === 'RestElement') patternIds(p.argument, acc);
      else patternIds(p.value, acc);
    }
  }
  return acc;
}

function isFsObject(node, fsObjects) {
  const e = unwrap(node);
  if (!e) return false;
  if (e.type === 'Identifier') return fsObjects.has(e.name);
  if (e.type === 'MemberExpression' && memberName(e) === 'promises') return isFsObject(e.object, fsObjects);
  return false;
}

function isFsMethodExpr(node, methodSet, fsObjects) {
  const e = unwrap(node);
  return e?.type === 'MemberExpression' && methodSet.has(memberName(e)) && isFsObject(e.object, fsObjects);
}

// 从解构模式（如 const { readFile, promises: { open } } = fs）提取 readFile / open / promises 别名。
function applyFsPattern(pat, fsObjects, readFileVars, openVars) {
  if (!pat) return;
  if (pat.type === 'Identifier') {
    fsObjects.add(pat.name);
    return;
  }
  if (pat.type !== 'ObjectPattern') return;
  for (const prop of pat.properties) {
    if (prop.type !== 'Property') continue;
    const key = !prop.computed && prop.key?.type === 'Identifier'
      ? prop.key.name
      : (prop.key?.type === 'Literal' && typeof prop.key.value === 'string' ? prop.key.value : null);
    if (!key) continue;
    const val = prop.value?.type === 'AssignmentPattern' ? prop.value.left : prop.value;
    if (READ_FILE_METHODS.has(key) && val?.type === 'Identifier') readFileVars.add(val.name);
    else if (key === 'open' && val?.type === 'Identifier') openVars.add(val.name);
    else if (key === 'promises') applyFsPattern(val, fsObjects, readFileVars, openVars);
  }
}

// 更新单个声明/赋值对 fsObjects / readFileVars / openVars 的影响（含本地非 fs 变量遮蔽清除）。
function updateFsBindings(lhs, rhs, fsObjects, readFileVars, openVars) {
  for (const id of patternIds(lhs)) {
    fsObjects.delete(id);
    readFileVars.delete(id);
    openVars.delete(id);
  }
  if (!rhs) return;
  if (isFsObject(rhs, fsObjects)) {
    applyFsPattern(lhs, fsObjects, readFileVars, openVars);
  } else if (lhs?.type === 'Identifier') {
    if (isFsMethodExpr(rhs, READ_FILE_METHODS, fsObjects)) readFileVars.add(lhs.name);
    else if (isFsMethodExpr(rhs, new Set(['open']), fsObjects)) openVars.add(lhs.name);
  }
}

// 收集模块顶层的 fs 导入与解构绑定（不进入无关函数体，避免跨函数污染）。
function collectModuleBindings(ast) {
  const fsObjects = new Set(['fs', 'fsImpl']);
  const readFileVars = new Set();
  const openVars = new Set();
  const topEnv = new Map();
  for (const stmt of ast.body ?? []) {
    if (stmt.type === 'ImportDeclaration' && FS_MODULE_SPECS.has(stmt.source?.value)) {
      const isPromisesMod = FS_PROMISES_SPECS.has(stmt.source.value);
      for (const spec of stmt.specifiers ?? []) {
        if (spec.type === 'ImportDefaultSpecifier' || spec.type === 'ImportNamespaceSpecifier') {
          fsObjects.add(spec.local.name);
        } else if (spec.type === 'ImportSpecifier') {
          const imp = spec.imported?.name ?? spec.imported?.value;
          if (READ_FILE_METHODS.has(imp)) readFileVars.add(spec.local.name);
          else if (imp === 'open') openVars.add(spec.local.name);
          else if (!isPromisesMod && imp === 'promises') fsObjects.add(spec.local.name);
        }
      }
      continue;
    }
    const decl = stmt.type === 'ExportNamedDeclaration' ? stmt.declaration : stmt;
    if (decl?.type === 'VariableDeclaration') {
      for (const d of decl.declarations) {
        updateFsBindings(d.id, d.init, fsObjects, readFileVars, openVars);
        if (d.id?.type === 'Identifier' && d.init) {
          topEnv.set(d.id.name, { expr: d.init, version: 0, kind: 'module', snapEnv: new Map(topEnv) });
        }
      }
    } else if (stmt.type === 'ExpressionStatement' && stmt.expression?.type === 'AssignmentExpression') {
      updateFsBindings(stmt.expression.left, stmt.expression.right, fsObjects, readFileVars, openVars);
    }
  }
  return { fsObjects, readFileVars, openVars, topEnv };
}

function cloneState(s) {
  return {
    ctx: s.ctx,
    env: new Map(s.env),
    lstats: new Map(s.lstats),
    lstatCalls: new Map(s.lstatCalls),
    verifiedDirs: new Set(s.verifiedDirs),
    resolvedVars: new Set(s.resolvedVars),
    branchConds: [...s.branchConds],
  };
}

function mergeState(target, s1, s2) {
  const env = new Map();
  for (const [k, v1] of s1.env) {
    const v2 = s2.env.get(k);
    if (v2 && v1.version === v2.version) env.set(k, v1);
  }
  target.env = env;
  const lstats = new Map();
  for (const [k, v1] of s1.lstats) {
    if (s2.lstats.get(k) === v1) lstats.set(k, v1);
  }
  target.lstats = lstats;
  const lstatCalls = new Map();
  for (const [k, v1] of s1.lstatCalls) {
    const v2 = s2.lstatCalls.get(k);
    if (v2) {
      const inter = new Set([...v1].filter(x => v2.has(x)));
      if (inter.size) lstatCalls.set(k, inter);
    }
  }
  target.lstatCalls = lstatCalls;
  target.verifiedDirs = new Set([...s1.verifiedDirs].filter(x => s2.verifiedDirs.has(x)));
  target.resolvedVars = new Set([...s1.resolvedVars].filter(x => s2.resolvedVars.has(x)));
}

function invalidateLoopTargets(node, state) {
  const assigned = new Set();
  for (const n of collect(node, x => x.type === 'VariableDeclarator' || x.type === 'AssignmentExpression' || x.type === 'UpdateExpression')) {
    if (n.type === 'VariableDeclarator') patternIds(n.id).forEach(id => assigned.add(id));
    else if (n.type === 'AssignmentExpression') patternIds(n.left).forEach(id => assigned.add(id));
    else if (n.type === 'UpdateExpression' && n.argument?.type === 'Identifier') assigned.add(n.argument.name);
  }
  for (const id of assigned) {
    state.env.delete(id);
    state.resolvedVars.delete(id);
  }
}

// 共享流敏感 AST 遍历器（不跨入嵌套函数体，由 onNestedFn 按需显式处理）。
// 返回 boolean：当前节点是否必然通过 return / throw 终止后续执行。
function walkFlow(node, state, handlers, remaining = []) {
  if (!node) return false;
  switch (node.type) {
    case 'BlockStatement': {
      for (let i = 0; i < node.body.length; i++) {
        if (walkFlow(node.body[i], state, handlers, node.body.slice(i + 1))) return true;
      }
      return false;
    }
    case 'ExpressionStatement':
      walkFlow(node.expression, state, handlers);
      return false;
    case 'VariableDeclaration':
      for (const d of node.declarations) {
        if (d.init) walkFlow(d.init, state, handlers);
        handlers.onAssign?.(d.id, d.init ?? null, d, state);
      }
      return false;
    case 'ReturnStatement':
      if (node.argument) walkFlow(node.argument, state, handlers);
      return true;
    case 'ThrowStatement':
      if (node.argument) walkFlow(node.argument, state, handlers);
      return true;
    case 'BreakStatement':
    case 'ContinueStatement':
      return true;
    case 'IfStatement': {
      walkFlow(node.test, state, handlers);
      handlers.onIf?.(node, state, remaining);
      const savedBranchConds = state.branchConds;
      const sThen = cloneState(state);
      sThen.branchConds.push({ expr: node.test, negated: false, env: new Map(state.env) });
      const thenExits = walkFlow(node.consequent, sThen, handlers);
      const sElse = cloneState(state);
      sElse.branchConds.push({ expr: node.test, negated: true, env: new Map(state.env) });
      const elseExits = node.alternate ? walkFlow(node.alternate, sElse, handlers) : false;
      if (thenExits && elseExits) return true;
      if (thenExits) Object.assign(state, sElse);
      else if (elseExits) Object.assign(state, sThen);
      else mergeState(state, sThen, sElse);
      state.branchConds = savedBranchConds;
      return false;
    }
    case 'TryStatement': {
      const sTry = cloneState(state);
      const tryExits = walkFlow(node.block, sTry, handlers);
      let catchExits = false;
      const sCatch = cloneState(state);
      if (node.handler) {
        for (const id of patternIds(node.handler.param)) { sCatch.env.delete(id); sCatch.resolvedVars.delete(id); }
        catchExits = walkFlow(node.handler.body, sCatch, handlers);
      }
      if (!node.handler) {
        if (!tryExits) Object.assign(state, sTry);
      } else if (!tryExits && !catchExits) {
        mergeState(state, sTry, sCatch);
      } else if (!tryExits) {
        Object.assign(state, sTry);
      } else if (!catchExits) {
        Object.assign(state, sCatch);
      }
      if (node.finalizer) {
        const finExits = walkFlow(node.finalizer, state, handlers);
        if (finExits) return true;
      }
      return Boolean(node.handler ? (tryExits && catchExits) : tryExits);
    }
    case 'SwitchStatement': {
      walkFlow(node.discriminant, state, handlers);
      const branchStates = [];
      let allExit = node.cases.some(c => c.test === null);
      for (const c of node.cases) {
        if (c.test) walkFlow(c.test, state, handlers);
        const sc = cloneState(state);
        let exited = false;
        for (let i = 0; i < c.consequent.length; i++) {
          if (walkFlow(c.consequent[i], sc, handlers, c.consequent.slice(i + 1))) { exited = true; break; }
        }
        if (!exited) { allExit = false; branchStates.push(sc); }
      }
      if (branchStates.length === 1) Object.assign(state, branchStates[0]);
      else if (branchStates.length > 1) {
        let acc = branchStates[0];
        for (let i = 1; i < branchStates.length; i++) { mergeState(acc, acc, branchStates[i]); }
        Object.assign(state, acc);
      }
      return allExit && branchStates.length === 0;
    }
    case 'WhileStatement':
    case 'DoWhileStatement':
    case 'ForStatement':
    case 'ForOfStatement':
    case 'ForInStatement': {
      invalidateLoopTargets(node, state);
      if (node.init) walkFlow(node.init, state, handlers);
      if (node.test) walkFlow(node.test, state, handlers);
      if (node.right) walkFlow(node.right, state, handlers);
      const sBody = cloneState(state);
      walkFlow(node.body, sBody, handlers);
      if (node.update) walkFlow(node.update, sBody, handlers);
      mergeState(state, state, sBody);
      return false;
    }
    case 'AssignmentExpression':
      walkFlow(node.right, state, handlers);
      handlers.onAssign?.(node.left, node.right, node, state);
      return false;
    case 'UpdateExpression':
      if (node.argument?.type === 'Identifier') {
        state.env.delete(node.argument.name);
        state.resolvedVars.delete(node.argument.name);
      }
      return false;
    case 'CallExpression':
      walkFlow(node.callee, state, handlers);
      for (const a of node.arguments) walkFlow(a, state, handlers);
      handlers.onCall?.(node, state);
      return false;
    case 'FunctionDeclaration':
    case 'FunctionExpression':
    case 'ArrowFunctionExpression':
      handlers.onNestedFn?.(node, state);
      return false;
    default: {
      for (const k of Object.keys(node)) {
        if (k === 'loc' || k === 'start' || k === 'end' || k === 'range') continue;
        const v = node[k];
        if (Array.isArray(v)) { for (const c of v) if (c && typeof c === 'object') walkFlow(c, state, handlers); }
        else if (v && typeof v === 'object') walkFlow(v, state, handlers);
      }
      return false;
    }
  }
}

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

// ── 规则 A：verifyApprovalFile 的单句柄读取 ─────────────────────────────────────
function extractLstatTarget(expr, fsObjects) {
  const e = unwrap(expr);
  if (!e) return null;
  if (e.type === 'AwaitExpression') return extractLstatTarget(e.argument, fsObjects);
  if (!isCall(e)) return null;
  const callee = unwrap(e.callee);
  if (memberName(callee) === 'lstat' && isFsObject(callee.object, fsObjects)) {
    return e.arguments?.[0] ?? null;
  }
  // 仅剥离 .catch(...) 等保持原 promise 值的尾链，不把 .stat() 当成 .lstat()。
  if (callee?.type === 'MemberExpression' && memberName(callee) === 'catch' && isCall(callee.object)) {
    return extractLstatTarget(callee.object, fsObjects);
  }
  return null;
}

function exprCarriesNoFollow(expr, env, seen = new Set()) {
  const e = unwrap(expr);
  if (!e) return false;
  if (e.type === 'Identifier') {
    if (e.name === 'O_NOFOLLOW') return true;
    const binding = env.get(e.name);
    if (!binding || seen.has(e.name)) return false;
    const nextSeen = new Set(seen);
    nextSeen.add(e.name);
    return exprCarriesNoFollow(binding.expr, binding.snapEnv ?? env, nextSeen);
  }
  if (e.type === 'MemberExpression') return memberName(e) === 'O_NOFOLLOW';
  if (e.type === 'BinaryExpression' && e.operator === '|') {
    return exprCarriesNoFollow(e.left, env, seen) || exprCarriesNoFollow(e.right, env, seen);
  }
  if (e.type === 'LogicalExpression' && (e.operator === '||' || e.operator === '??')) {
    return exprCarriesNoFollow(e.left, env, seen);
  }
  if (e.type === 'ConditionalExpression') {
    return exprCarriesNoFollow(e.consequent, env, seen) && exprCarriesNoFollow(e.alternate, env, seen);
  }
  if (e.type === 'SequenceExpression') {
    return exprCarriesNoFollow(e.expressions?.[e.expressions.length - 1], env, seen);
  }
  return false;
}

function canonicalDirKey(expr, env, seen = new Set()) {
  const e = unwrap(expr);
  if (!e) return null;
  if (e.type === 'Identifier') {
    const binding = env.get(e.name);
    if (!binding) return `free:${e.name}`;
    if (binding.kind === 'param') return `param:${e.name}`;
    if (seen.has(binding.version)) return `v:${binding.version}`;
    const nextSeen = new Set(seen);
    nextSeen.add(binding.version);
    const inner = unwrap(binding.expr);
    if (inner?.type === 'Identifier') return canonicalDirKey(inner, binding.snapEnv ?? env, nextSeen);
    if (isCall(inner) && memberName(inner.callee) === 'resolve' && objectName(inner.callee?.object) === 'path') {
      return `resolve(${inner.arguments.map(a => canonicalDirKey(a, binding.snapEnv ?? env, nextSeen)).join(',')})`;
    }
    return `v:${binding.version}`;
  }
  if (isCall(e) && memberName(e.callee) === 'resolve' && objectName(e.callee?.object) === 'path') {
    return `resolve(${e.arguments.map(a => canonicalDirKey(a, env, seen)).join(',')})`;
  }
  if (isCall(e) && memberName(e.callee) === 'dirname' && objectName(e.callee?.object) === 'path' && e.arguments?.[0]) {
    return `dirname:${canonicalDirKey(e.arguments[0], env, seen)}`;
  }
  return null;
}

function parentDirKeysOf(expr, env, seen = new Set()) {
  const keys = new Set();
  const direct = canonicalDirKey(expr, env, seen);
  if (direct) keys.add(`dirname:${direct}`);
  const e = unwrap(expr);
  if (!e) return keys;
  if (e.type === 'Identifier') {
    const binding = env.get(e.name);
    if (binding?.expr && !seen.has(binding.version)) {
      const nextSeen = new Set(seen);
      nextSeen.add(binding.version);
      for (const k of parentDirKeysOf(binding.expr, binding.snapEnv ?? env, nextSeen)) keys.add(k);
    }
    return keys;
  }
  if (isCall(e)) {
    const m = memberName(e.callee);
    if ((m === 'join' || m === 'resolve') && objectName(e.callee?.object) === 'path' && e.arguments?.length === 2) {
      const k = canonicalDirKey(e.arguments[0], env, seen);
      if (k) keys.add(k);
    }
    return keys;
  }
  if (e.type === 'TemplateLiteral' && e.quasis?.[0]?.value?.raw === '' && e.expressions?.length >= 1) {
    const afterFirst = e.quasis[1]?.value?.raw ?? '';
    const rest = e.quasis.slice(1).map(q => q.value?.raw ?? '').join('');
    if ((afterFirst.startsWith('/') || afterFirst.startsWith('\\')) && !/[\\/]/.test(rest.slice(1))) {
      const k = canonicalDirKey(e.expressions[0], env, seen);
      if (k) keys.add(k);
    }
  }
  if (e.type === 'BinaryExpression' && e.operator === '+' && e.right?.type === 'Literal' && typeof e.right.value === 'string') {
    const s = e.right.value;
    if ((s.startsWith('/') || s.startsWith('\\')) && !/[\\/]/.test(s.slice(1))) {
      const k = canonicalDirKey(e.left, env, seen);
      if (k) keys.add(k);
    }
  }
  return keys;
}

function scanReadFileInNode(node, fsObjects, readFileVars, issues) {
  const localFs = new Set(fsObjects);
  const localRf = new Set(readFileVars);
  const localOpen = new Set();
  const walk = (n) => {
    if (!n || typeof n !== 'object') return;
    if (Array.isArray(n)) { for (const c of n) walk(c); return; }
    if (n.type === 'VariableDeclarator') {
      walk(n.init);
      updateFsBindings(n.id, n.init ?? null, localFs, localRf, localOpen);
      return;
    }
    if (n.type === 'AssignmentExpression') {
      walk(n.right);
      updateFsBindings(n.left, n.right, localFs, localRf, localOpen);
      return;
    }
    if (n.type === 'FunctionDeclaration' || n.type === 'FunctionExpression' || n.type === 'ArrowFunctionExpression') {
      const childFs = new Set(localFs);
      const childRf = new Set(localRf);
      for (const p of n.params ?? []) {
        for (const id of patternIds(p)) { childFs.delete(id); childRf.delete(id); }
      }
      scanReadFileInNode(n.body, childFs, childRf, issues);
      return;
    }
    if (n.type === 'CallExpression') {
      const callee = unwrap(n.callee);
      if (isFsMethodExpr(callee, READ_FILE_METHODS, localFs) || (callee?.type === 'Identifier' && localRf.has(callee.name))) {
        issues.push({ rule: 'A1-lstat-readFile-split', line: n.loc.start.line });
      }
    }
    for (const k of Object.keys(n)) {
      if (k === 'loc' || k === 'start' || k === 'end' || k === 'range') continue;
      const v = n[k];
      if (v && typeof v === 'object') walk(v);
    }
  };
  walk(node);
}

export function analyzeApprovalRead(ast) {
  const fn = findFunction(ast, 'verifyApprovalFile');
  if (!fn) return [missingGuard('verifyApprovalFile')];
  const issues = [];
  const { fsObjects, readFileVars, openVars, topEnv } = collectModuleBindings(ast);

  // A1：拦截 fs/fsImpl/fs.promises 的裸 readFile/readFileSync（含解构导入与解构赋值）。
  const fnFsObjects = new Set(fsObjects);
  const fnReadFileVars = new Set(readFileVars);
  const fnOpenVars = new Set(openVars);
  for (const p of fn.params ?? []) {
    for (const id of patternIds(p)) {
      if (id !== 'fsImpl' && id !== 'fs') fnFsObjects.delete(id);
      fnReadFileVars.delete(id);
      fnOpenVars.delete(id);
    }
  }
  scanReadFileInNode(fn.body, fnFsObjects, fnReadFileVars, issues);

  // A2 / A3：流敏感追踪 open() 的 flags 参数（O_NOFOLLOW）与父目录 lstat 绑定。
  const initEnv = new Map(topEnv);
  for (const p of fn.params ?? []) {
    for (const id of patternIds(p)) {
      initEnv.set(id, { expr: null, version: 0, kind: 'param', snapEnv: new Map() });
    }
  }
  const state = {
    ctx: { nextVer: 1, fsObjects: new Set(fnFsObjects), readFileVars: new Set(fnReadFileVars), openVars: new Set(fnOpenVars) },
    env: initEnv,
    lstats: new Map(),
    lstatCalls: new Map(),
    verifiedDirs: new Set(),
    resolvedVars: new Set(),
    branchConds: [],
  };

  let openCount = 0;
  let allOpensHaveNoFollow = true;
  let allOpensHaveVerifiedParent = true;

  walkFlow(fn.body, state, {
    onAssign(lhs, rhs, _node, s) {
      updateFsBindings(lhs, rhs, s.ctx.fsObjects, s.ctx.readFileVars, s.ctx.openVars);
      if (lhs?.type !== 'Identifier') {
        for (const id of patternIds(lhs)) s.env.delete(id);
        return;
      }
      const ver = s.ctx.nextVer++;
      const snapEnv = new Map(s.env);
      s.env.set(lhs.name, { expr: rhs, version: ver, kind: 'var', snapEnv });
      const lstatTarget = rhs ? extractLstatTarget(rhs, s.ctx.fsObjects) : null;
      if (lstatTarget) {
        const dirKey = canonicalDirKey(lstatTarget, snapEnv);
        if (dirKey) s.lstats.set(ver, dirKey);
      }
    },
    onCall(c, s) {
      const callee = unwrap(c.callee);
      const prop = memberName(callee);
      if (prop === 'isSymbolicLink' || prop === 'isDirectory') {
        const obj = unwrap(callee?.object);
        if (obj?.type === 'Identifier') {
          const binding = s.env.get(obj.name);
          if (binding && s.lstats.has(binding.version)) {
            let called = s.lstatCalls.get(binding.version);
            if (!called) { called = new Set(); s.lstatCalls.set(binding.version, called); }
            called.add(prop);
            if (called.has('isSymbolicLink') && called.has('isDirectory')) {
              s.verifiedDirs.add(s.lstats.get(binding.version));
            }
          }
        }
      }
      const isOpen = isFsMethodExpr(callee, new Set(['open']), s.ctx.fsObjects)
        || (callee?.type === 'Identifier' && s.ctx.openVars.has(callee.name));
      if (isOpen) {
        openCount++;
        const flagsArg = c.arguments?.[1];
        if (!flagsArg || !exprCarriesNoFollow(flagsArg, s.env)) {
          allOpensHaveNoFollow = false;
        }
        const pathArg = c.arguments?.[0];
        const parentKeys = pathArg ? parentDirKeysOf(pathArg, s.env) : new Set();
        const hasParent = [...parentKeys].some(k => s.verifiedDirs.has(k));
        if (!hasParent) {
          allOpensHaveVerifiedParent = false;
        }
      }
    },
  });

  if (openCount === 0 || !allOpensHaveNoFollow) {
    issues.push({ rule: 'A2-missing-O_NOFOLLOW', line: fn.loc.start.line });
  }
  if (openCount === 0 || !allOpensHaveVerifiedParent) {
    issues.push({ rule: 'A3-missing-parent-symlink-check', line: fn.loc.start.line });
  }

  return issues;
}

// ── 规则 B1：infer 的 filmId 身份对账 ─────────────────────────────────────────
function resolveFilmIdOrigin(expr, env, seen = new Set()) {
  const e = unwrap(expr);
  if (!e) return null;
  if (e.type === 'AwaitExpression') return resolveFilmIdOrigin(e.argument, env, seen);
  if (isCall(e)) return e.arguments?.[0] ? resolveFilmIdOrigin(e.arguments[0], env, seen) : null;
  if (e.type === 'MemberExpression' && memberName(e) === 'filmId' && e.object?.type === 'Identifier') {
    const objName = e.object.name;
    if (objName !== 'opts' && objName !== 'request') return null;
    const binding = env.get(objName);
    if (binding && binding.kind !== 'param') return null;
    return objName;
  }
  if (e.type === 'Identifier') {
    const binding = env.get(e.name);
    if (!binding?.expr || seen.has(binding.version)) return null;
    const nextSeen = new Set(seen);
    nextSeen.add(binding.version);
    return resolveFilmIdOrigin(binding.expr, binding.snapEnv ?? env, nextSeen);
  }
  return null;
}

function isFilmIdCompare(node, env) {
  const e = unwrap(node);
  if (!e || e.type !== 'BinaryExpression') return null;
  if (!['!==', '!=', '===', '=='].includes(e.operator)) return null;
  const lName = e.left?.type === 'Identifier' ? e.left.name : null;
  const rName = e.right?.type === 'Identifier' ? e.right.name : null;
  const lOrig = resolveFilmIdOrigin(e.left, env);
  const rOrig = resolveFilmIdOrigin(e.right, env);
  const isEq = e.operator === '===' || e.operator === '==';
  const namedPair = (lName === 'optFilmId' && rName === 'reqFilmId') || (lName === 'reqFilmId' && rName === 'optFilmId');
  const validSources = (lOrig === 'opts' && rOrig === 'request') || (lOrig === 'request' && rOrig === 'opts');
  if (validSources) return { kind: 'valid', isEq };
  if (namedPair) return { kind: 'source-mismatch', isEq };
  return null;
}

function invertTernary(v) {
  if (v === 'TRUE') return 'FALSE';
  if (v === 'FALSE') return 'TRUE';
  return 'UNKNOWN';
}

function evalFilmIdCond(expr, mode, env, seen = new Set(), meta = { validCompares: 0, sourceMismatch: false }) {
  const e = unwrap(expr);
  if (!e) return 'UNKNOWN';
  if (e.type === 'Literal') {
    if (typeof e.value === 'boolean') return e.value ? 'TRUE' : 'FALSE';
    return 'UNKNOWN';
  }
  const cmp = isFilmIdCompare(e, env);
  if (cmp) {
    if (cmp.kind === 'source-mismatch') {
      meta.sourceMismatch = true;
      return 'UNKNOWN';
    }
    meta.validCompares++;
    const eqHold = mode === 'EQUAL';
    return (cmp.isEq ? eqHold : !eqHold) ? 'TRUE' : 'FALSE';
  }
  if (e.type === 'UnaryExpression' && e.operator === '!') {
    return invertTernary(evalFilmIdCond(e.argument, mode, env, seen, meta));
  }
  if (e.type === 'LogicalExpression' && e.operator === '&&') {
    const l = evalFilmIdCond(e.left, mode, env, seen, meta);
    const r = evalFilmIdCond(e.right, mode, env, seen, meta);
    if (l === 'FALSE' || r === 'FALSE') return 'FALSE';
    if (l === 'TRUE' && r === 'TRUE') return 'TRUE';
    return 'UNKNOWN';
  }
  if (e.type === 'LogicalExpression' && e.operator === '||') {
    const l = evalFilmIdCond(e.left, mode, env, seen, meta);
    const r = evalFilmIdCond(e.right, mode, env, seen, meta);
    if (l === 'TRUE' || r === 'TRUE') return 'TRUE';
    if (l === 'FALSE' && r === 'FALSE') return 'FALSE';
    return 'UNKNOWN';
  }
  if (e.type === 'Identifier') {
    const orig = resolveFilmIdOrigin(e, env);
    if (orig === 'opts' || orig === 'request') return 'TRUE';
    const binding = env.get(e.name);
    if (binding?.expr && !seen.has(binding.version)) {
      const nextSeen = new Set(seen);
      nextSeen.add(binding.version);
      return evalFilmIdCond(binding.expr, mode, binding.snapEnv ?? env, nextSeen, meta);
    }
    return 'UNKNOWN';
  }
  return 'UNKNOWN';
}

function combineAnd(a, b) {
  if (a === 'FALSE' || b === 'FALSE') return 'FALSE';
  if (a === 'TRUE' && b === 'TRUE') return 'TRUE';
  return 'UNKNOWN';
}

function evalWithPath(condExpr, env, branchConds, mode, meta) {
  let acc = evalFilmIdCond(condExpr, mode, env, new Set(), meta);
  for (const bc of branchConds) {
    let v = evalFilmIdCond(bc.expr, mode, bc.env, new Set(), meta);
    if (bc.negated) v = invertTernary(v);
    acc = combineAnd(acc, v);
  }
  return acc;
}

function isRefusalReturnArg(arg) {
  const e = unwrap(arg);
  if (!e) return false;
  if (e.type === 'Literal' && e.value === false) return true;
  if (e.type === 'ObjectExpression') {
    return e.properties.some(p => p.type === 'Property' && !p.computed
      && p.key?.type === 'Identifier' && p.key.name === 'ok'
      && p.value?.type === 'Literal' && p.value.value === false);
  }
  if (isCall(e)) {
    const m = memberName(e.callee);
    const o = objectName(e.callee?.object);
    if (o === 'Promise' && m === 'reject') return true;
  }
  return false;
}

function isRefusalStmt(stmt) {
  if (!stmt) return false;
  if (stmt.type === 'ThrowStatement') return true;
  if (stmt.type === 'ReturnStatement') return isRefusalReturnArg(stmt.argument);
  if (stmt.type === 'BlockStatement') {
    for (const s of stmt.body) {
      if (isRefusalStmt(s)) return true;
      if (s.type === 'ReturnStatement') return false;
    }
    return false;
  }
  return false;
}

function alwaysExitsNonRefusal(stmt) {
  if (!stmt) return false;
  if (stmt.type === 'ReturnStatement') return !isRefusalReturnArg(stmt.argument);
  if (stmt.type === 'BlockStatement') {
    for (const s of stmt.body) {
      if (s.type === 'ThrowStatement') return false;
      if (s.type === 'ReturnStatement') return !isRefusalReturnArg(s.argument);
    }
  }
  return false;
}

function remainingWillRefuse(stmts) {
  for (const s of stmts ?? []) {
    if (s.type === 'ThrowStatement') return true;
    if (s.type === 'ReturnStatement') return isRefusalReturnArg(s.argument);
    if (s.type === 'IfStatement' || s.type === 'SwitchStatement') return false;
  }
  return false;
}

export function analyzeFilmIdReconcile(ast) {
  const fn = findFunction(ast, 'infer');
  if (!fn) return [missingGuard('infer')];
  const issues = [];

  const initEnv = new Map();
  for (const p of fn.params ?? []) {
    const id = p.type === 'AssignmentPattern' ? p.left : p;
    if (id?.type === 'Identifier') initEnv.set(id.name, { expr: null, version: 0, kind: 'param', snapEnv: new Map() });
  }
  const state = {
    ctx: { nextVer: 1 },
    env: initEnv,
    lstats: new Map(),
    lstatCalls: new Map(),
    verifiedDirs: new Set(),
    resolvedVars: new Set(),
    branchConds: [],
  };

  let hasValidReconcile = false;
  let hasSourceMismatch = false;

  walkFlow(fn.body, state, {
    onAssign(lhs, rhs, _node, s) {
      if (lhs?.type !== 'Identifier') {
        for (const id of patternIds(lhs)) s.env.delete(id);
        return;
      }
      const ver = s.ctx.nextVer++;
      const snapEnv = new Map(s.env);
      s.env.set(lhs.name, { expr: rhs, version: ver, kind: 'var', snapEnv });
    },
    onIf(ifNode, s, remaining) {
      const meta = { validCompares: 0, sourceMismatch: false };
      const onDiffer = evalWithPath(ifNode.test, s.env, s.branchConds, 'DIFFER', meta);
      const onEqual = evalWithPath(ifNode.test, s.env, s.branchConds, 'EQUAL', meta);
      if (meta.sourceMismatch) hasSourceMismatch = true;
      if (meta.validCompares === 0) return;

      if (onDiffer === 'TRUE' && onEqual === 'FALSE' && isRefusalStmt(ifNode.consequent)) {
        hasValidReconcile = true;
      } else if (onDiffer === 'FALSE' && onEqual === 'TRUE' && ifNode.alternate && isRefusalStmt(ifNode.alternate) && !isRefusalStmt(ifNode.consequent)) {
        hasValidReconcile = true;
      } else if (onDiffer === 'FALSE' && onEqual === 'TRUE' && !ifNode.alternate && alwaysExitsNonRefusal(ifNode.consequent) && remainingWillRefuse(remaining)) {
        hasValidReconcile = true;
      }
    },
  });

  // 即使未进入有效拒绝分支，若当前作用域中 optFilmId / reqFilmId 存在且来源不匹配，也报告来源错位。
  const optBinding = state.env.get('optFilmId');
  const reqBinding = state.env.get('reqFilmId');
  if (optBinding && resolveFilmIdOrigin({ type: 'Identifier', name: 'optFilmId' }, state.env) !== 'opts') {
    hasSourceMismatch = true;
  }
  if (reqBinding && resolveFilmIdOrigin({ type: 'Identifier', name: 'reqFilmId' }, state.env) !== 'request') {
    hasSourceMismatch = true;
  }

  if (!hasValidReconcile) issues.push({ rule: 'B1-filmId-identity-split', line: fn.loc.start.line });
  if (hasSourceMismatch) issues.push({ rule: 'B1-filmId-source-mismatch', line: fn.loc.start.line });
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
    // 正向白名单 + 流敏感覆写撤销：fetchImpl(arg0) 必须是来自 resolveProtectedUrl 的绑定且在调用点未被后续重赋值覆盖。
    const state = {
      ctx: { nextVer: 1 },
      env: new Map(),
      lstats: new Map(),
      lstatCalls: new Map(),
      verifiedDirs: new Set(),
      resolvedVars: new Set(),
      branchConds: [],
    };
    const unverifiedWrites = [];
    const deferredFetches = [];
    let fetchCount = 0;

    const handleAssign = (lhs, rhs, node, s, inCallback = false, localShadowed = null) => {
      const rhsExpr = unwrap(rhs);
      const isResolvedCall = Boolean(rhsExpr && isCall(rhsExpr) && isIdent(rhsExpr.callee, 'resolveProtectedUrl'));
      if (lhs?.type === 'Identifier' && isResolvedCall) {
        s.resolvedVars.add(lhs.name);
      } else {
        for (const id of patternIds(lhs)) {
          s.resolvedVars.delete(id);
          if (!localShadowed?.has(id)) {
            unverifiedWrites.push({ name: id, pos: node.start ?? Infinity });
          }
        }
      }
    };

    const walkCallback = (fnNode, outerVars, createdAt) => {
      const cbState = cloneState(state);
      cbState.resolvedVars = new Set(outerVars);
      const localShadowed = new Set();
      for (const p of fnNode.params ?? []) {
        for (const id of patternIds(p)) {
          cbState.resolvedVars.delete(id);
          localShadowed.add(id);
        }
      }
      const visitCb = {
        onAssign(lhs, rhs, node, s) {
          handleAssign(lhs, rhs, node, s, true, localShadowed);
          for (const id of patternIds(lhs)) localShadowed.add(id);
        },
        onCall(c, s) {
          if (!isIdent(c.callee, 'fetchImpl')) return;
          fetchCount++;
          const arg0 = c.arguments?.[0];
          if (!(arg0?.type === 'Identifier' && s.resolvedVars.has(arg0.name))) {
            issues.push({ rule: 'B2-url-source-split', line: c.loc.start.line });
          } else if (!localShadowed.has(arg0.name)) {
            deferredFetches.push({ name: arg0.name, createdAt, line: c.loc.start.line });
          }
        },
        onNestedFn(innerFn, s) {
          walkCallback(innerFn, s.resolvedVars, createdAt);
        },
      };
      walkFlow(fnNode.body, cbState, visitCb);
    };

    walkFlow(bind.body, state, {
      onAssign(lhs, rhs, node, s) {
        handleAssign(lhs, rhs, node, s, false);
      },
      onCall(c, s) {
        if (!isIdent(c.callee, 'fetchImpl')) return;
        fetchCount++;
        const arg0 = c.arguments?.[0];
        if (!(arg0?.type === 'Identifier' && s.resolvedVars.has(arg0.name))) {
          issues.push({ rule: 'B2-url-source-split', line: c.loc.start.line });
        }
      },
      onNestedFn(fnNode, s) {
        walkCallback(fnNode, s.resolvedVars, fnNode.start);
      },
    });

    for (const df of deferredFetches) {
      if (unverifiedWrites.some(w => w.name === df.name && w.pos > df.createdAt)) {
        issues.push({ rule: 'B2-url-source-split', line: df.line });
      }
    }
    if (fetchCount === 0) {
      issues.push({ rule: 'B2-missing-fetch-binding', line: bind.loc.start.line });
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
