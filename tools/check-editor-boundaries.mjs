#!/usr/bin/env node
// 北冥仓库 · 编辑器与纯核 ESM 边界闭包门（基于既有的 acorn@8.19.0，零新依赖）：
// 递归遍历 4 组关键入口的真实静态 ESM 导入/重导出闭包，拦截越界包、越界目录，
// 并显式阻断非字面量动态 import(expr)、require(...) 与 import.meta.glob(...) 绕过。
import fs from 'node:fs';
import { builtinModules } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as acorn from 'acorn';
import { defineCommand, EXIT, isMain, runCli } from '../core/foundation/cli.mjs';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const NODE_BUILTINS = new Set(builtinModules.flatMap(name => (name.startsWith('node:') ? [name, name.slice(5)] : [name, `node:${name}`])));
const JS_EXTENSIONS = ['.mjs', '.js', '.cjs', '.jsx'];

export const DEFAULT_POLICIES = Object.freeze([
  {
    id: 'kernel-eval',
    entries: ['beiming/kernel/eval/index.mjs'],
    optional: false,
    forbidNode: true,
    allowNodeBuiltins: [],
    forbidPackages: [/^three(?:$|[/-])/i, /^@?playwright(?:$|[/-])/i],
    forbidPaths: ['core/backends', 'core/comp', 'core/jobs', 'core/api', 'core/media/geom', 'packages/raea'],
  },
  {
    id: 'kernel-film-ir',
    entries: ['core/kernel/film-ir.mjs'],
    optional: false,
    forbidNode: true,
    // core/kernel/film-ir.mjs 与 spi.mjs 仅使用 node:crypto 计算确定性 SHA-256 锁哈希，禁止其它所有 Node 宿主 API。
    allowNodeBuiltins: ['node:crypto'],
    forbidPackages: [/^three(?:$|[/-])/i, /^@?playwright(?:$|[/-])/i],
    forbidPaths: ['core/backends', 'core/comp', 'core/jobs', 'core/api', 'core/media/geom', 'packages/raea'],
  },
  {
    id: 'media-geom-pure',
    entries: ['core/media/geom/index.mjs'],
    optional: true,
    forbidNode: true,
    allowNodeBuiltins: [],
    forbidPackages: [/^three(?:$|[/-])/i],
    forbidPaths: ['core/backends', 'core/comp', 'core/jobs', 'core/api'],
  },
  {
    id: 'style-lib-pure',
    entries: ['core/media/style/index.mjs', 'packages/style-lib/index.mjs'],
    optional: true,
    forbidNode: true,
    allowNodeBuiltins: [],
    forbidPackages: [/^three(?:$|[/-])/i, /^@?playwright(?:$|[/-])/i],
    forbidPaths: [],
  },
  {
    id: 'workbench-spa',
    entries: ['core/api/workbench/app.mjs'],
    optional: true,
    forbidNode: true,
    allowNodeBuiltins: [],
    forbidPackages: [
      /^react(?:$|[/-])/i,
      /^@react-three(?:$|\/)/i,
      /^zustand(?:$|\/)/i,
      /^next(?:$|\/)/i,
      /^web-ifc(?:$|\/)/i,
      /^three(?:$|[/-])/i,
    ],
    forbidPaths: [],
  },
]);

// 跨平台字符串归一化：Windows 反斜杠与正斜杠都统一为 POSIX `/`（盘符 / UNC 字符串转相对路径用）。
function toPosixPath(p) {
  return p.replace(/\\/g, '/');
}

// Windows 盘符绝对路径（`C:\` / `C:/`）或 UNC / scheme-relative 绝对路径（`\\` / `//`）。
const WINDOWS_ABS_PATH_RE = /^(?:[a-zA-Z]:[\\/]|[\\/]{2})/;
function isWindowsAbsPath(p) {
  return WINDOWS_ABS_PATH_RE.test(p);
}

/**
 * 纯函数（不触盘）：把「文件系统绝对路径」归一化为相对仓库根的 POSIX 相对路径。
 * - 仓库根为 Windows 路径（盘符 / UNC）时按 path.win32 语义比较：盘符与各级目录大小写不敏感，反斜杠与正斜杠等价；
 * - 仓库根为 POSIX 路径时，任何 Windows 盘符 / UNC 路径都不可能落在其内 → outsideRepo（Fail-Closed）。
 */
export function relativizeWithinRoot(root, abs) {
  const win32Root = isWindowsAbsPath(root);
  const sameFlavor = win32Root ? isWindowsAbsPath(abs) : path.posix.isAbsolute(abs);
  if (!sameFlavor) {
    return { outsideRepo: true, rel: toPosixPath(abs) };
  }
  const rel = (win32Root ? path.win32 : path.posix).relative(root, abs);
  const relPosix = toPosixPath(rel);
  const outside = relPosix.startsWith('..')
    || (win32Root ? path.win32.isAbsolute(relPosix) : path.posix.isAbsolute(relPosix));
  return outside ? { outsideRepo: true, rel: relPosix } : { outsideRepo: false, rel: relPosix };
}

function realpathOrResolve(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

export function isWithin(relPath, prefix, caseInsensitive = false) {
  const cleanPrefix = prefix.replace(/\/+$/, '');
  const a = caseInsensitive ? relPath.toLowerCase() : relPath;
  const b = caseInsensitive ? cleanPrefix.toLowerCase() : cleanPrefix;
  return a === b || a.startsWith(`${b}/`);
}

export function resolveLocalModule(root, fromRel, specifier) {
  const fromAbs = path.join(root, fromRel);
  let baseAbs;
  try {
    const resolvedUrl = new URL(specifier, pathToFileURL(fromAbs));
    baseAbs = fileURLToPath(resolvedUrl);
  } catch (err) {
    return { error: `无法解析的相对模块导入 ${specifier}：${err.message}` };
  }
  const candidates = [
    baseAbs,
    ...JS_EXTENSIONS.map(ext => `${baseAbs}${ext}`),
    ...JS_EXTENSIONS.map(ext => path.join(baseAbs, `index${ext}`)),
  ];
  for (const candidate of candidates) {
    try {
      if (fs.statSync(candidate).isFile()) {
        const realAbs = fs.realpathSync(candidate);
        return relativizeWithinRoot(root, realAbs);
      }
    } catch (err) {
      if (err?.code !== 'ENOENT' && err?.code !== 'ENOTDIR') throw err;
    }
  }
  return null;
}

function isFsPathSpecifier(specifier) {
  return specifier.startsWith('./')
    || specifier.startsWith('../')
    || /^file:/i.test(specifier)
    || path.isAbsolute(specifier)
    || isWindowsAbsPath(specifier);
}

function resolveFsPathSpecifier(root, fromRel, specifier) {
  if (specifier.startsWith('./') || specifier.startsWith('../')) {
    return resolveLocalModule(root, fromRel, specifier);
  }

  // UNC / scheme-relative 绝对路径（`\\` / `//`）保守 Fail-Closed（保持 Linux 行为不变）。
  if (/^[\\/]{2}/.test(specifier)) {
    return { outsideRepo: true, rel: specifier.replace(/\\/g, '/') };
  }

  let abs;
  if (/^[a-zA-Z]:[\\/]/.test(specifier)) {
    // Windows 盘符绝对路径：仅当仓库根同为 Windows 路径（Windows 主机）时才可能落在其内；
    // 否则（POSIX 主机）Fail-Closed 判定为越出仓库，与历史行为一致。
    if (!isWindowsAbsPath(root)) {
      return { outsideRepo: true, rel: specifier.replace(/\\/g, '/') };
    }
    abs = specifier;
  } else {
    try {
      if (/^file:/i.test(specifier)) {
        // 非本机 file:// 主机名：Windows 的 fileURLToPath 会返回 UNC 路径（随后 stat 触发 SMB 探测并抛 UNKNOWN），与 Linux 一致 Fail-Closed。
        const parsed = new URL(specifier);
        if (parsed.hostname && parsed.hostname.toLowerCase() !== 'localhost') {
          return { error: `无法解析的文件系统导入 ${specifier}：禁止非本机 file:// 主机名 ${parsed.hostname}` };
        }
        abs = fileURLToPath(parsed);
      } else {
        abs = path.resolve(specifier);
      }
    } catch (err) {
      return { error: `无法解析的文件系统导入 ${specifier}：${err.message}` };
    }
  }

  // 纵深防线：UNC 路径一律判定越出仓库，绝不对其 stat（避免 SMB 网络探测与非 ENOENT/ENOTDIR 崩溃）。
  if (/^[\\/]{2}/.test(abs)) return { outsideRepo: true, rel: toPosixPath(abs) };

  let isFile = false;
  try {
    isFile = fs.statSync(abs).isFile();
  } catch (err) {
    if (err?.code !== 'ENOENT' && err?.code !== 'ENOTDIR') throw err;
  }
  if (!isFile) return null;

  const realAbs = fs.realpathSync(abs);
  return relativizeWithinRoot(root, realAbs);
}

function walkAst(node, visitor) {
  if (!node || typeof node !== 'object') return;
  visitor(node);
  for (const key of Object.keys(node)) {
    if (key === 'start' || key === 'end' || key === 'loc') continue;
    const value = node[key];
    if (Array.isArray(value)) {
      for (const item of value) {
        if (item && typeof item.type === 'string') walkAst(item, visitor);
      }
    } else if (value && typeof value.type === 'string') {
      walkAst(value, visitor);
    }
  }
}

function staticMemberProperty(member) {
  if (!member.computed && member.property?.type === 'Identifier') {
    return member.property.name;
  }
  if (member.computed) {
    if (member.property?.type === 'Literal' && typeof member.property.value === 'string') {
      return member.property.value;
    }
    if (member.property?.type === 'TemplateLiteral'
      && member.property.expressions.length === 0
      && member.property.quasis.length === 1) {
      return member.property.quasis[0].value.cooked ?? member.property.quasis[0].value.raw;
    }
  }
  return null;
}

export function analyzeModuleAst(source, relPath) {
  let ast;
  try {
    ast = acorn.parse(source, {
      ecmaVersion: 'latest',
      sourceType: 'module',
      allowHashBang: true,
      locations: true,
    });
  } catch (err) {
    return {
      specifiers: [],
      bypasses: [{
        kind: 'parse-error',
        file: relPath,
        line: err?.loc?.line ?? 1,
        message: `Acorn 无法解析 ESM 源码：${err.message}`,
      }],
    };
  }

  const specifiers = [];
  const bypasses = [];

  walkAst(ast, node => {
    const line = node.loc?.start?.line ?? 1;
    if (node.type === 'ImportDeclaration' && node.source?.type === 'Literal' && typeof node.source.value === 'string') {
      specifiers.push({ specifier: node.source.value, line });
      return;
    }
    if ((node.type === 'ExportNamedDeclaration' || node.type === 'ExportAllDeclaration')
      && node.source?.type === 'Literal' && typeof node.source.value === 'string') {
      specifiers.push({ specifier: node.source.value, line });
      return;
    }
    if (node.type === 'ImportExpression') {
      const src = node.source;
      if (src?.type === 'Literal' && typeof src.value === 'string') {
        specifiers.push({ specifier: src.value, line });
      } else if (src?.type === 'TemplateLiteral' && src.expressions.length === 0 && src.quasis.length === 1) {
        specifiers.push({ specifier: src.quasis[0].value.cooked ?? src.quasis[0].value.raw, line });
      } else {
        bypasses.push({
          kind: 'dynamic-import',
          file: relPath,
          line,
          message: '禁止非字面量动态 import(expr)，静态边界闭包要求全部模块引用可判定',
        });
      }
      return;
    }
    if (node.type === 'CallExpression') {
      const callee = node.callee;
      if (callee?.type === 'Identifier' && callee.name === 'require') {
        bypasses.push({
          kind: 'require-call',
          file: relPath,
          line,
          message: '禁止调用 require(...)，静态边界闭包仅允许可分析的 ESM 导入',
        });
        return;
      }
      if (callee?.type === 'MemberExpression') {
        const prop = staticMemberProperty(callee);
        if (prop === 'require'
          && callee.object?.type === 'Identifier' && callee.object.name === 'module') {
          bypasses.push({
            kind: 'require-call',
            file: relPath,
            line,
            message: '禁止调用 module.require(...)，静态边界闭包仅允许可分析的 ESM 导入',
          });
          return;
        }
        if ((prop === 'glob' || prop === 'globEager')
          && callee.object?.type === 'MetaProperty'
          && callee.object.meta?.name === 'import'
          && callee.object.property?.name === 'meta') {
          bypasses.push({
            kind: 'import-meta-glob',
            file: relPath,
            line,
            message: `禁止调用 import.meta.${prop}(...)，静态边界闭包禁止通配动态装载`,
          });
        }
      }
    }
  });

  return { specifiers, bypasses };
}

export function checkSpecifierAgainstPolicy(specifier, resolvedRel, policy, { caseInsensitive = false } = {}) {
  const allowNode = new Set(policy.allowNodeBuiltins ?? []);
  const isNodeSpec = specifier.startsWith('node:') || NODE_BUILTINS.has(specifier);
  if (policy.forbidNode && isNodeSpec) {
    const normalized = specifier.startsWith('node:') ? specifier : `node:${specifier}`;
    if (!allowNode.has(specifier) && !allowNode.has(normalized)) {
      return { kind: 'forbidden-node-builtin', reason: `边界 ${policy.id} 禁止导入 Node 内置模块 ${specifier}` };
    }
  }
  for (const re of policy.forbidPackages ?? []) {
    if (re.test(specifier)) {
      return { kind: 'forbidden-package', reason: `边界 ${policy.id} 禁止导入受限包 ${specifier}` };
    }
  }
  if (resolvedRel) {
    for (const forbiddenDir of policy.forbidPaths ?? []) {
      if (isWithin(resolvedRel, forbiddenDir, caseInsensitive)) {
        return { kind: 'forbidden-path', reason: `边界 ${policy.id} 禁止跨界导入 ${resolvedRel}（禁止目录 ${forbiddenDir}）` };
      }
    }
  }
  return null;
}

export function checkEditorBoundaries({ root = ROOT, policies = DEFAULT_POLICIES, requireAll = false } = {}) {
  const absRoot = realpathOrResolve(path.resolve(root));
  const caseInsensitive = isWindowsAbsPath(absRoot);
  const reports = [];
  const leaks = [];

  for (const policy of policies) {
    const existingEntries = policy.entries.filter(rel => {
      try {
        return fs.statSync(path.join(absRoot, rel)).isFile();
      } catch {
        return false;
      }
    });

    if (existingEntries.length === 0) {
      if (policy.optional && !requireAll) {
        reports.push({ id: policy.id, status: 'skipped-absent', entries: policy.entries, filesScanned: 0, leaks: 0 });
        continue;
      }
      const missingLeak = {
        policy: policy.id,
        kind: 'missing-entrypoint',
        file: policy.entries[0],
        line: 1,
        specifier: null,
        chain: [policy.entries[0]],
        message: `缺少必需边界入口：${policy.entries.join(' / ')}`,
      };
      leaks.push(missingLeak);
      reports.push({ id: policy.id, status: 'failed', entries: policy.entries, filesScanned: 0, leaks: 1 });
      continue;
    }

    const visited = new Set();
    const policyLeaks = [];

    const visit = (relFile, chain) => {
      if (visited.has(relFile)) return;
      visited.add(relFile);
      const source = fs.readFileSync(path.join(absRoot, relFile), 'utf8');
      const { specifiers, bypasses } = analyzeModuleAst(source, relFile);

      for (const bypass of bypasses) {
        policyLeaks.push({
          policy: policy.id,
          kind: bypass.kind,
          file: relFile,
          line: bypass.line,
          specifier: null,
          chain: [...chain],
          message: bypass.message,
        });
      }

      for (const { specifier, line } of specifiers) {
        if (!isFsPathSpecifier(specifier)) {
          const violation = checkSpecifierAgainstPolicy(specifier, null, policy);
          if (violation) {
            policyLeaks.push({
              policy: policy.id,
              kind: violation.kind,
              file: relFile,
              line,
              specifier,
              chain: [...chain, specifier],
              message: violation.reason,
            });
          }
          continue;
        }

        const resolved = resolveFsPathSpecifier(absRoot, relFile, specifier);
        if (resolved?.error) {
          policyLeaks.push({
            policy: policy.id,
            kind: 'invalid-file-url',
            file: relFile,
            line,
            specifier,
            chain: [...chain, specifier],
            message: resolved.error,
          });
          continue;
        }
        if (!resolved) {
          policyLeaks.push({
            policy: policy.id,
            kind: 'unresolved-import',
            file: relFile,
            line,
            specifier,
            chain: [...chain, specifier],
            message: `边界 ${policy.id} 存在无法解析的文件系统导入 ${specifier}`,
          });
          continue;
        }
        if (resolved.outsideRepo) {
          policyLeaks.push({
            policy: policy.id,
            kind: 'outside-repo',
            file: relFile,
            line,
            specifier,
            chain: [...chain, resolved.rel],
            message: `边界 ${policy.id} 禁止越出仓库根导入 ${specifier}`,
          });
          continue;
        }
        const violation = checkSpecifierAgainstPolicy(specifier, resolved.rel, policy, { caseInsensitive });
        if (violation) {
          policyLeaks.push({
            policy: policy.id,
            kind: violation.kind,
            file: relFile,
            line,
            specifier,
            target: resolved.rel,
            chain: [...chain, resolved.rel],
            message: violation.reason,
          });
          continue;
        }
        const ext = path.extname(resolved.rel).toLowerCase();
        if (ext === '' || JS_EXTENSIONS.includes(ext)) {
          visit(resolved.rel, [...chain, resolved.rel]);
        }
      }
    };

    for (const entry of existingEntries) {
      const realEntryAbs = fs.realpathSync(path.join(absRoot, entry));
      const canonicalEntry = relativizeWithinRoot(absRoot, realEntryAbs);
      if (canonicalEntry.outsideRepo) {
        policyLeaks.push({
          policy: policy.id,
          kind: 'outside-repo',
          file: entry,
          line: 1,
          specifier: entry,
          chain: [entry, canonicalEntry.rel],
          message: `边界 ${policy.id} 入口解析到仓库根之外：${canonicalEntry.rel}`,
        });
        continue;
      }
      const entryViolation = checkSpecifierAgainstPolicy(entry, canonicalEntry.rel, policy, { caseInsensitive });
      if (entryViolation) {
        policyLeaks.push({
          policy: policy.id,
          kind: entryViolation.kind,
          file: entry,
          line: 1,
          specifier: entry,
          target: canonicalEntry.rel,
          chain: [entry, canonicalEntry.rel],
          message: entryViolation.reason,
        });
        continue;
      }
      visit(canonicalEntry.rel, [canonicalEntry.rel]);
    }

    leaks.push(...policyLeaks);
    reports.push({
      id: policy.id,
      status: policyLeaks.length === 0 ? 'pass' : 'fail',
      entries: existingEntries,
      filesScanned: visited.size,
      leaks: policyLeaks.length,
    });
  }

  return {
    ok: leaks.length === 0,
    reports,
    leaks,
    totalFilesScanned: reports.reduce((sum, item) => sum + item.filesScanned, 0),
  };
}

function formatHuman(result) {
  const lines = ['北冥仓库 · ESM 静态边界闭包检查'];
  for (const r of result.reports) {
    const tag = r.status === 'pass' ? 'OK  ' : r.status === 'skipped-absent' ? 'SKIP' : 'FAIL';
    lines.push(`  ${tag}  ${r.id.padEnd(18)} ${r.entries.join(', ')} (${r.filesScanned} 文件, ${r.leaks} 泄漏)`);
  }
  for (const leak of result.leaks) {
    lines.push(`  [FAIL:${leak.policy}:${leak.kind}] ${leak.file}:${leak.line} ${leak.message}`);
    lines.push(`    链路: ${leak.chain.join(' -> ')}`);
  }
  lines.push(`总计：扫描 ${result.totalFilesScanned} 个模块，发现 ${result.leaks.length} 个边界泄漏。`);
  return lines.join('\n');
}

const command = defineCommand({
  name: 'check-editor-boundaries',
  summary: '基于 acorn 递归检查 4 组纯核与工作台入口的 ESM 静态边界闭包（禁动态绕过）',
  usage: ['node tools/check-editor-boundaries.mjs [--root <目录>] [--require-all] [--json]'],
  options: {
    root: { type: 'string', arg: '<目录>', describe: '指定仓库根目录（默认当前仓库）' },
    'require-all': { type: 'boolean', describe: '要求所有可选边界入口必须存在，否则报错' },
  },
  async run(ctx) {
    const result = checkEditorBoundaries({
      root: ctx.opts.root ?? ROOT,
      requireAll: Boolean(ctx.opts['require-all']),
    });
    ctx.out(formatHuman(result));
    return {
      exitCode: result.ok ? EXIT.OK : EXIT.CONTRACT,
      error: result.ok
        ? null
        : {
          code: 'contract.editor-boundaries',
          message: `发现 ${result.leaks.length} 个 ESM 静态边界泄漏`,
          hint: '清理受限包/跨层导入，或移除非字面量 import(expr) / require() / import.meta.glob()',
        },
      data: result,
      outputs: [],
    };
  },
});

if (isMain(import.meta.url)) {
  await runCli(command);
}
