// 北冥仓库 · nanolize P0-4 共享底座（acorn AST/ESM 解析、fail-closed 目录扫描、Token/LOC 统计、种子可复现随机）。
// 只读、不联网、零新依赖；所有路径统一为 POSIX 相对路径。
import fs from 'node:fs';
import path from 'node:path';
import { builtinModules, createRequire, isBuiltin } from 'node:module';
import { isSkipped } from '../../core/context.mjs';
import { isArchive } from '../core/_shared.mjs';

export const JS_EXT_RE = /\.(?:mjs|cjs|js)$/;
export const TEST_FILE_RE = /\.test\.(?:mjs|cjs|js)$/;
export const RESOLVE_EXTS = Object.freeze(['', '.mjs', '.js', '.cjs', '/index.mjs', '/index.js', '/index.cjs']);
// Node 22 的 module.builtinModules 不一定列出 node:sqlite（Node 24 稳定列出）：显式补上，判定时再叠加 module.isBuiltin。
const EXTRA_NODE_BUILTINS = ['sqlite'];
export const NODE_BUILTINS = new Set([
  ...builtinModules.flatMap((n) => (n.startsWith('node:') ? [n, n.slice(5)] : [n, `node:${n}`])),
  ...EXTRA_NODE_BUILTINS.flatMap((n) => [n, `node:${n}`]),
]);

/** Node 内置模块判定（兼容 Node 22/24）：未知的伪造 node:xxx 与第三方包仍返回 false（fail-closed）。 */
export function isNodeBuiltin(spec) {
  if (typeof spec !== 'string' || !spec) return false;
  if (NODE_BUILTINS.has(spec) || NODE_BUILTINS.has(spec.replace(/^node:/, ''))) return true;
  try { return typeof isBuiltin === 'function' && isBuiltin(spec); } catch { return false; }
}

export async function loadAcorn() {
  try { return await import('acorn'); } catch (err) {
    if (err?.code !== 'ERR_MODULE_NOT_FOUND' && err?.code !== 'MODULE_NOT_FOUND') throw err;
    return createRequire(path.join(process.cwd(), 'package.json'))('acorn');
  }
}

export const toPosix = (p) => String(p).replace(/\\/g, '/');

export function isInsideRoot(realPath, rootReal) {
  const a = process.platform === 'win32' ? rootReal.toLowerCase() : rootReal;
  const b = process.platform === 'win32' ? realPath.toLowerCase() : realPath;
  const rel = path.relative(a, b);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/** 统一换行与 BOM，保证跨平台（Windows CRLF）Token/LOC 统计完全一致。 */
export const normalizeSource = (source) => String(source).replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');

/** 行数：末尾单个换行不计一行，空文件 0 行。 */
export function countLoc(source) {
  const s = normalizeSource(source);
  if (!s) return 0;
  const parts = s.split('\n');
  return s.endsWith('\n') ? parts.length - 1 : parts.length;
}

/** 词法 Token 数（acorn tokenizer，含标点与字面量；语法错误抛错，由调用方 fail-closed）。 */
export function countTokens(source, acornMod) {
  const s = normalizeSource(source);
  const tokenizer = acornMod.tokenizer(s, { ecmaVersion: 'latest', sourceType: 'module', allowHashBang: true });
  let n = 0;
  for (;;) {
    const tok = tokenizer.getToken();
    if (tok.type.label === 'eof') break;
    n++;
  }
  return n;
}

export function findDuplicateJsonKey(text) {
  let i = 0;
  const n = text.length;
  const ws = () => { while (i < n && ' \t\r\n'.includes(text[i])) i++; };
  const readStr = () => { const s = i++; while (i < n) { const c = text[i++]; if (c === '\\') i++; else if (c === '"') return JSON.parse(text.slice(s, i)); } return ''; };
  const walk = () => {
    ws();
    const ch = text[i];
    if (ch === '{' || ch === '[') {
      const isObj = ch === '{';
      const seen = isObj ? new Set() : null;
      i++; ws();
      if (text[i] === (isObj ? '}' : ']')) { i++; return null; }
      while (i < n) {
        if (isObj) { ws(); const k = readStr(); if (seen.has(k)) return k; seen.add(k); ws(); i++; }
        const dup = walk(); if (dup !== null) return dup;
        ws();
        if (text[i] === ',') { i++; continue; }
        i++; return null;
      }
    } else if (ch === '"') readStr();
    else while (i < n && !',]} \t\r\n'.includes(text[i])) i++;
    return null;
  };
  return walk();
}

export function isValidRelKey(k) {
  return typeof k === 'string' && k.length > 0 && !k.includes('\\') && !k.startsWith('/') && !/^[A-Za-z]:/.test(k)
    && !k.includes('\0') && !k.endsWith('/') && !k.includes('//') && k.split('/').every((s) => s !== '' && s !== '.' && s !== '..');
}

/**
 * fail-closed 扫描一组目录：缺目录、0 样本、符号链接逃逸/悬空/循环、不可读目录或文件都报错误。
 * 共享默认排除（isSkipped / isArchive，含 .claude/worktrees 等）始终生效，skip 只叠加额外排除（OR），绝不覆盖默认排除。
 * 返回 { files: [{ rel, real, source }], findings: [{ code, file, message }] }。
 */
export function collectFiles(root, roots, { skip = null, read = true } = {}) {
  const shouldSkip = (rel) => isSkipped(rel) || isArchive(rel) || (typeof skip === 'function' && skip(rel));
  const findings = [];
  const files = [];
  let rootReal;
  try { rootReal = fs.realpathSync(root); } catch (err) {
    return { files, findings: [{ code: 'fs.root', file: null, message: `无法解析仓库根目录 realpath：${err?.message ?? err}` }] };
  }
  const visited = new Set([rootReal]);
  const err = (file, code, message) => findings.push({ code, file, message });
  const safeReal = (abs, rel, label) => {
    let real;
    try { real = fs.realpathSync(abs); } catch (e) { err(rel, 'fs.symlink', `${label}解析失败（${e?.code || 'ERROR'}：悬空/循环/不可访问）：${rel}`); return null; }
    if (!isInsideRoot(real, rootReal)) { err(rel, 'fs.symlink-escape', `${label}越界指向仓库外部：${rel}`); return null; }
    return real;
  };
  const walkDir = (dirReal, prefix) => {
    let entries;
    try { entries = fs.readdirSync(dirReal, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)); } catch (e) {
      err(prefix || null, 'fs.unreadable', `不可读目录 ${prefix || '.'}：${e?.message ?? e}`);
      return;
    }
    for (const ent of entries) {
      const rel = prefix ? `${prefix}/${ent.name}` : ent.name;
      if (shouldSkip(rel)) continue;
      const abs = path.join(dirReal, ent.name);
      let st;
      try { st = fs.lstatSync(abs); } catch (e) { err(rel, 'fs.unreadable', `无法读取条目元数据（${e?.code || 'ERROR'}）：${rel}`); continue; }
      if (st.isSymbolicLink()) {
        const target = safeReal(abs, rel, '符号链接');
        if (!target) continue;
        let tst;
        try { tst = fs.statSync(target); } catch (e) { err(rel, 'fs.symlink', `符号链接目标不可读（${e?.code || 'ERROR'}）：${rel}`); continue; }
        if (tst.isDirectory()) err(rel, 'fs.symlink', `符号链接指向仓库内目录（fail-closed，禁止经由符号链接绕过扫描）：${rel}`);
        else if (!tst.isFile()) err(rel, 'fs.symlink', `符号链接指向非普通文件（fail-closed）：${rel}`);
        else findings.push({ code: 'fs.symlink-skipped', file: rel, message: `跳过仓内文件符号链接（不跟随）：${rel}`, info: true });
        continue;
      }
      if (st.isDirectory()) {
        const nextReal = safeReal(abs, rel, '目录');
        if (nextReal && !visited.has(nextReal)) { visited.add(nextReal); walkDir(nextReal, rel); }
        continue;
      }
      if (!st.isFile() || !JS_EXT_RE.test(rel)) continue;
      const real = safeReal(abs, rel, '文件');
      if (!real) continue;
      let source = null;
      if (read) {
        try { source = fs.readFileSync(real, 'utf8'); } catch (e) {
          err(rel, 'fs.unreadable', `无法读取文件（UTF-8）：${e?.message ?? e}`);
          continue;
        }
      }
      files.push({ rel, real, source });
    }
  };
  for (const r of roots) {
    const clean = toPosix(r).replace(/\/+$/, '');
    const abs = path.join(rootReal, ...clean.split('/'));
    let st;
    try { st = fs.lstatSync(abs); } catch { err(clean, 'fs.missing-root', `受保护目录不存在：${clean}/`); continue; }
    if (st.isSymbolicLink()) { err(clean, 'fs.symlink', `受保护目录根是符号链接（fail-closed）：${clean}`); continue; }
    if (!st.isDirectory()) { err(clean, 'fs.missing-root', `受保护路径不是目录：${clean}`); continue; }
    const real = safeReal(abs, clean, '目录');
    if (real && !visited.has(real)) { visited.add(real); walkDir(real, clean); }
  }
  files.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  return { files, findings };
}

function parseAst(rel, source, acornMod) {
  const normalized = normalizeSource(source);
  const tryParse = (sourceType) => acornMod.parse(normalized, { ecmaVersion: 'latest', sourceType, locations: true, allowHashBang: true });
  try { return { ok: true, ast: tryParse(rel.endsWith('.cjs') ? 'script' : 'module'), normalized }; } catch (err) {
    if (rel.endsWith('.mjs')) return { ok: false, error: { line: err?.loc?.line ?? 1, message: err?.message ?? String(err) } };
    try { return { ok: true, ast: tryParse('script'), normalized }; } catch (err2) {
      return { ok: false, error: { line: err2?.loc?.line ?? err?.loc?.line ?? 1, message: err2?.message ?? err?.message ?? String(err2) } };
    }
  }
}

const staticStr = (n) => (n?.type === 'Literal' && typeof n.value === 'string'
  ? n.value
  : (n?.type === 'TemplateLiteral' && n.expressions.length === 0 && n.quasis.length === 1 ? (n.quasis[0].value?.cooked ?? null) : null));

/**
 * 解析一个模块：静态/重导出/字面量动态 import/require/createRequire、导出名与非字面量动态加载。
 * 返回 { ok, imports, exports, exportAll, dynamicBypass, syntaxError }。
 */
export function analyzeModuleSource(rel, source, acornMod) {
  const parsed = parseAst(rel, source, acornMod);
  if (!parsed.ok) return { ok: false, syntaxError: parsed.error, imports: [], exports: new Map(), exportAll: [], dynamicBypass: [] };
  const imports = [];
  const exports = new Map();
  const exportAll = [];
  const dynamicBypass = [];
  const addExport = (name, line) => { if (!exports.has(name)) exports.set(name, line); };

  // 动态加载绕过防线：追踪 'module'/'node:module' 导入绑定（命名别名/默认/命名空间）、静态成员访问（含计算属性与可选链）
  // 以及简单局部赋值/解构别名，防止 createRequire 与 module.require / globalThis.require / global.require 改名绕过门禁。
  const unwrapChain = (n) => { while (n?.type === 'ChainExpression') n = n.expression; return n; };
  const memberProp = (m) => (m?.type === 'MemberExpression' ? (m.computed ? staticStr(m.property) : (m.property?.type === 'Identifier' ? m.property.name : null)) : null);
  const memberObjectName = (m) => { const o = unwrapChain(m?.object); return o?.type === 'Identifier' ? o.name : null; };
  const MODULE_SPECS = new Set(['module', 'node:module']);
  const moduleObjects = new Set();
  const createRequireLocals = new Set();
  const createRequireAliases = new Set();
  const requireAliases = new Set();
  const isModuleObject = (name) => name !== null && (moduleObjects.has(name) || name === 'module');
  const isRequireHost = (name) => name !== null && (moduleObjects.has(name) || name === 'module' || name === 'globalThis' || name === 'global');
  const isModuleRequireCall = (expr) => {
    const c = unwrapChain(expr);
    if (c?.type !== 'CallExpression') return false;
    const callee = unwrapChain(c.callee);
    return callee?.type === 'Identifier' && callee.name === 'require' && MODULE_SPECS.has(staticStr(c.arguments[0]));
  };
  const addAliasFromExpr = (localName, init) => {
    if (!localName || !init) return;
    const src = unwrapChain(init);
    if (src?.type === 'MemberExpression') {
      const prop = memberProp(src);
      const objName = memberObjectName(src);
      if (prop === 'createRequire' && (isModuleObject(objName) || objName === 'globalThis' || objName === 'global')) createRequireAliases.add(localName);
      else if (prop === 'require' && isRequireHost(objName)) requireAliases.add(localName);
      return;
    }
    if (src?.type === 'Identifier') {
      if (src.name === 'createRequire' || createRequireLocals.has(src.name) || createRequireAliases.has(src.name)) createRequireAliases.add(localName);
      else if (src.name === 'require' || requireAliases.has(src.name)) requireAliases.add(localName);
    }
  };
  const classifyCall = (callee) => {
    const c = unwrapChain(callee);
    if (c?.type === 'Identifier') {
      if (c.name === 'require' || requireAliases.has(c.name)) return 'require';
      if (c.name === 'createRequire' || createRequireLocals.has(c.name) || createRequireAliases.has(c.name)) return 'createRequire';
      return null;
    }
    if (c?.type === 'MemberExpression') {
      const prop = memberProp(c);
      const objName = memberObjectName(c);
      if (prop === 'createRequire' && (isModuleObject(objName) || objName === 'globalThis' || objName === 'global')) return 'createRequire';
      if (prop === 'require' && isRequireHost(objName)) return 'require';
    }
    return null;
  };

  const visit = (node) => {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'ImportDeclaration') {
      const spec = staticStr(node.source);
      const line = node.loc?.start.line ?? 0;
      const names = node.specifiers.map((s) => ({
        imported: s.type === 'ImportNamespaceSpecifier' ? '*' : s.type === 'ImportDefaultSpecifier' ? 'default' : (s.imported.name ?? s.imported.value),
        local: s.local?.name ?? null,
      }));
      imports.push({ kind: 'static', specifier: spec, line, names });
      if (MODULE_SPECS.has(spec)) {
        for (const s of node.specifiers) {
          const local = s.local?.name;
          if (!local) continue;
          if (s.type === 'ImportNamespaceSpecifier' || s.type === 'ImportDefaultSpecifier') moduleObjects.add(local);
          else {
            const imported = s.imported?.name ?? s.imported?.value;
            if (imported === 'createRequire') createRequireLocals.add(local);
            else if (imported === 'require') requireAliases.add(local);
          }
        }
      }
    } else if (node.type === 'VariableDeclaration') {
      for (const decl of node.declarations) {
        if (decl.id?.type === 'Identifier') {
          addAliasFromExpr(decl.id.name, decl.init);
        } else if (decl.id?.type === 'ObjectPattern' && decl.init) {
          const init = unwrapChain(decl.init);
          const initObjName = init?.type === 'Identifier' ? init.name : null;
          const fromModule = isModuleObject(initObjName) || isModuleRequireCall(init);
          const fromRequireHost = isRequireHost(initObjName) || isModuleRequireCall(init);
          if (!fromModule && !fromRequireHost) continue;
          for (const prop of decl.id.properties) {
            if (prop.type !== 'Property') continue;
            const key = prop.computed ? staticStr(prop.key) : (prop.key?.type === 'Identifier' ? prop.key.name : staticStr(prop.key));
            const localName = prop.value?.type === 'Identifier' ? prop.value.name : null;
            if (!localName) continue;
            if (key === 'createRequire' && fromModule) createRequireAliases.add(localName);
            else if (key === 'require' && fromRequireHost) requireAliases.add(localName);
          }
        }
      }
    } else if (node.type === 'ExportNamedDeclaration') {
      const line = node.loc?.start.line ?? 0;
      if (node.source) {
        const spec = staticStr(node.source);
        const names = node.specifiers.map((s) => ({ imported: s.local.name, exported: s.exported.name ?? s.exported.value }));
        imports.push({ kind: 'reexport', specifier: spec, line, names });
        for (const n of names) addExport(n.exported, line);
      } else if (node.declaration) {
        const d = node.declaration;
        if (d.type === 'VariableDeclaration') { for (const decl of d.declarations) if (decl.id?.type === 'Identifier') addExport(decl.id.name, line); }
        else if (d.id?.type === 'Identifier') addExport(d.id.name, line);
      } else {
        for (const s of node.specifiers) addExport(s.exported.name ?? s.exported.value, line);
      }
    } else if (node.type === 'ExportDefaultDeclaration') {
      addExport('default', node.loc?.start.line ?? 0);
    } else if (node.type === 'ExportAllDeclaration') {
      const spec = staticStr(node.source);
      const line = node.loc?.start.line ?? 0;
      // export * as library from './leaf.mjs'：Acorn 同样产生 ExportAllDeclaration，但带 node.exported。
      // 它不是普通 export *：登记具名导出 library，并让消费者对 library 的需求传播为目标模块的整模块消费（*）。
      const nsName = node.exported ? (staticStr(node.exported) ?? (node.exported.type === 'Identifier' ? node.exported.name : null)) : null;
      if (nsName !== null) {
        addExport(nsName, line);
        imports.push({ kind: 'reexport', specifier: spec, line, names: [{ imported: '*', exported: nsName }] });
      } else {
        exportAll.push({ specifier: spec, line });
        imports.push({ kind: 'reexport', specifier: spec, line, names: [{ imported: '*', exported: '*' }], all: true });
      }
    } else if (node.type === 'ImportExpression') {
      const spec = staticStr(node.source);
      const line = node.loc?.start.line ?? 0;
      if (spec === null) dynamicBypass.push({ kind: 'dynamic-import', line, message: '动态 import() 的参数不是静态字符串字面量' });
      else imports.push({ kind: 'dynamic', specifier: spec, line, names: [] });
    } else if (node.type === 'CallExpression') {
      const kind = classifyCall(node.callee);
      if (kind === 'require') {
        const spec = staticStr(node.arguments[0]);
        const line = node.loc?.start.line ?? 0;
        if (spec === null) dynamicBypass.push({ kind: 'require', line, message: 'require() 的参数不是静态字符串字面量' });
        else imports.push({ kind: 'require', specifier: spec, line, names: [] });
      } else if (kind === 'createRequire') {
        dynamicBypass.push({ kind: 'createRequire', line: node.loc?.start.line ?? 0, message: '使用了 createRequire 动态加载（需显式登记受审文件）' });
      }
    }
    for (const k of Object.keys(node)) {
      const v = node[k];
      if (Array.isArray(v)) { for (const item of v) visit(item); } else if (v && typeof v === 'object' && typeof v.type === 'string') visit(v);
    }
  };
  visit(parsed.ast);
  return { ok: true, imports, exports, exportAll, dynamicBypass };
}

/** 按 POSIX 相对路径解析相对导入；找不到返回 null。 */
export function resolveRelative(fromRel, specifier, fileSet) {
  if (typeof specifier !== 'string' || !specifier.startsWith('.')) return null;
  const base = path.posix.normalize(path.posix.join(path.posix.dirname(fromRel), specifier));
  if (base === '..' || base.startsWith('../') || base.startsWith('/')) return 'ESCAPE';
  for (const ext of RESOLVE_EXTS) if (fileSet.has(base + ext)) return base + ext;
  return null;
}

/** Tarjan SCC：返回长度 > 1 的强连通分量（已排序）。 */
export function findCycles(edges) {
  let next = 0;
  const idx = new Map(); const low = new Map(); const onStack = new Set(); const stack = []; const sccs = [];
  const visit = (u) => {
    idx.set(u, next); low.set(u, next); next++; stack.push(u); onStack.add(u);
    for (const v of [...(edges.get(u) ?? [])].sort()) {
      if (!idx.has(v)) { visit(v); low.set(u, Math.min(low.get(u), low.get(v))); }
      else if (onStack.has(v)) low.set(u, Math.min(low.get(u), idx.get(v)));
    }
    if (low.get(u) === idx.get(u)) {
      const comp = [];
      for (;;) { const w = stack.pop(); onStack.delete(w); comp.push(w); if (w === u) break; }
      if (comp.length > 1) sccs.push(comp.sort());
    }
  };
  for (const u of [...edges.keys()].sort()) if (!idx.has(u)) visit(u);
  return sccs;
}

/** 种子可复现的 32 位 PRNG（mulberry32）；返回 [0,1) 浮点生成器。 */
export function seededRandom(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 解析随机种子：默认 0x4e414e4f（"NANO"）；环境变量可覆盖，非法值抛错（fail-closed）。 */
export function resolveSeed(raw) {
  if (raw === undefined || raw === null || raw === '') return 0x4e414e4f;
  const s = String(raw).trim();
  if (!/^(?:0x[0-9a-fA-F]{1,8}|[0-9]{1,10})$/.test(s)) throw new Error(`种子非法（应为 0x 十六进制或十进制无符号 32 位整数）：${JSON.stringify(s)}`);
  const n = Number(s);
  if (!Number.isSafeInteger(n) || n < 0 || n > 0xffffffff) throw new Error(`种子超出 32 位无符号整数范围：${JSON.stringify(s)}`);
  return n >>> 0;
}

export const seedHex = (seed) => `0x${(seed >>> 0).toString(16).padStart(8, '0')}`;
