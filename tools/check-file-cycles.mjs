#!/usr/bin/env node
// 北冥仓库 · 文件级 JS/MJS/CJS 循环依赖与 engine->tools 精确边/动态加载守卫（独立于满行的 beiming/kernel/guard.mjs，基于 acorn AST + Tarjan SCC）：
// 在 git 仓库中仅扫描已跟踪（git ls-files --cached）的受管 JS/MJS/CJS 文件的相对导入（静态 import/export ... from、
// 字面量动态 import('...')、require('...')），避免未跟踪本地半成品语法错误挡住推送；
// 发现任何文件级环、解析错误、engine/ -> tools/ 超限或非允许目标边、以及 engine/ 新增非字面量动态导入或 createRequire 即失败（Fail-Closed，退出码 4）。
//   node tools/check-file-cycles.mjs [--root <目录>] [--json]
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import * as acorn from 'acorn';
import { defineCommand, EXIT, isMain, runCli } from './lib/cli.mjs';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// engine/ -> tools/ 精确边与只减不增上限（ratchet）：
// 仅允许指向 ALLOWED_ENGINE_TO_TOOLS_TARGETS 中的具体目标，防止删一条旧边再偷换一条新边绕过计数；
// 非 CLI 反向边已全部清零，仅余 35 条指向 tools/lib/cli.mjs（待 CLI 搬迁进 core/foundation/ 后归零）。
// 跨目录路径按段拼接，避免 tests/ci/tia-graph.mjs 将清单项误判为静态读取依赖边。
const seg = (...parts) => parts.join('/');
export const MAX_ENGINE_TO_TOOLS_EDGES = 35;
export const ALLOWED_ENGINE_TO_TOOLS_TARGETS = Object.freeze([seg('tools', 'lib', 'cli.mjs')]);

// engine/ 现存非字面量动态 import(expr) / require(expr) / createRequire 的只减不增清单（文件 → 现存次数）：
// 禁止在 engine/ 新增任何非字面量动态加载或 createRequire，防止绕过静态 engine -> tools 依赖边界检查。
// 清掉或删除对应文件后必须同步削减本清单。
export const ENGINE_DYNAMIC_LOAD_ALLOWLIST = Object.freeze({
  [seg('engine', 'look', 'r187-look-regression.test.mjs')]: 2,
  [seg('engine', 'native', 'bridge', 'browser.mjs')]: 2,
  [seg('engine', 'offscreen', 'host.mjs')]: 1,
  [seg('engine', 'offscreen', 'load.mjs')]: 1,
  [seg('engine', 'pathtrace', 'bundle.mjs')]: 1,
  [seg('engine', 'production', 'state.js')]: 1,
  [seg('engine', 'render', 'lib', 'patch-check.mjs')]: 1,
  [seg('engine', 'render', 'lib', 'record.mjs')]: 1,
  [seg('engine', 'render', 'native.mjs')]: 1,
  [seg('engine', 'shade', 'r187-toon-regression.test.mjs')]: 1,
  [seg('engine', 'shade', 'regression-reference.mjs')]: 2,
});

const JS_EXT_RE = /\.(?:mjs|cjs|js)$/;
const SKIP_PREFIX_RE = /^(?:cases\/(?:vendor|source)\/|packages\/raea\/|node_modules\/|out\/|_site\/|_previews\/|films\/[^/]+\/out\/)/;
const SKIP_PATH_RE = /(?:^|\/)(?:fixtures|__fixtures__)(?:\/|$)|\.min\.js$/;
const WALK_SKIP_DIRS = new Set(['.git', 'node_modules', 'out', '_site', '_previews', '.venv']);
const RESOLVE_EXTS = ['', '.mjs', '.js', '.cjs', '/index.mjs', '/index.js', '/index.cjs'];

function stripGitEnv() {
  return Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.toUpperCase().startsWith('GIT_')));
}

function isRegularFile(absPath) {
  try {
    const stat = fs.lstatSync(absPath);
    return !stat.isSymbolicLink() && stat.isFile();
  } catch {
    return false;
  }
}

function collectJsFiles(root) {
  const gitMarker = path.join(root, '.git');
  if (fs.existsSync(gitMarker)) {
    const r = spawnSync('git', ['-C', root, 'ls-files', '-z', '--cached'], {
      encoding: 'utf8',
      timeout: 15_000,
      maxBuffer: 64 * 1024 * 1024,
      windowsHide: true,
      env: stripGitEnv(),
    });
    if (r.error || r.status !== 0) {
      const detail = r.error ? r.error.message : ((r.stderr || '').trim().split(/\r?\n/, 1)[0] || `exit ${r.status}`);
      return { ok: false, files: [], error: `git ls-files 失败：${detail}` };
    }
    const files = [...new Set(r.stdout.split('\0').filter(Boolean))]
      .filter((f) => JS_EXT_RE.test(f) && !SKIP_PREFIX_RE.test(f) && !SKIP_PATH_RE.test(f))
      .filter((f) => isRegularFile(path.join(root, f)))
      .sort();
    return { ok: true, files, error: null };
  }
  const files = [];
  const walk = (absDir, relPrefix) => {
    for (const ent of fs.readdirSync(absDir, { withFileTypes: true })) {
      if (ent.isSymbolicLink()) continue;
      if (ent.isDirectory()) {
        if (WALK_SKIP_DIRS.has(ent.name)) continue;
        const nextRel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
        if (SKIP_PREFIX_RE.test(`${nextRel}/`)) continue;
        walk(path.join(absDir, ent.name), nextRel);
      } else if (ent.isFile()) {
        const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
        if (JS_EXT_RE.test(rel) && !SKIP_PREFIX_RE.test(rel) && !SKIP_PATH_RE.test(rel)) files.push(rel);
      }
    }
  };
  walk(root, '');
  files.sort();
  return { ok: true, files, error: null };
}

function resolveRelative(fromFile, spec, fileSet) {
  if (!spec || !spec.startsWith('.')) return null;
  const base = path.posix.normalize(path.posix.join(path.posix.dirname(fromFile), spec));
  if (base === '..' || base.startsWith('../')) return null;
  for (const ext of RESOLVE_EXTS) {
    const candidate = base + ext;
    if (fileSet.has(candidate)) return candidate;
  }
  return null;
}

function staticStringValue(node) {
  if (!node) return null;
  if (node.type === 'Literal' && typeof node.value === 'string') return node.value;
  if (node.type === 'TemplateLiteral' && node.expressions.length === 0 && node.quasis.length === 1) {
    return node.quasis[0].value.cooked ?? node.quasis[0].value.raw;
  }
  return null;
}

function collectCreateRequireAliases(ast) {
  const aliases = new Set(['createRequire']);
  const walk = (node) => {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'ImportDeclaration') {
      for (const spec of node.specifiers ?? []) {
        if (spec.type === 'ImportSpecifier' && spec.imported?.name === 'createRequire' && spec.local?.name) {
          aliases.add(spec.local.name);
        }
      }
    } else if (node.type === 'VariableDeclarator' && node.id?.type === 'ObjectPattern') {
      for (const prop of node.id.properties ?? []) {
        if (prop.type === 'Property' && !prop.computed && prop.key?.name === 'createRequire' && prop.value?.type === 'Identifier') {
          aliases.add(prop.value.name);
        }
      }
    }
    for (const key of Object.keys(node)) {
      if (key === 'loc') continue;
      const val = node[key];
      if (Array.isArray(val)) {
        for (const item of val) walk(item);
      } else if (val && typeof val.type === 'string') {
        walk(val);
      }
    }
  };
  walk(ast);
  return aliases;
}

function walkAst(node, out, dynamicLoads, createRequireAliases) {
  if (!node || typeof node !== 'object') return;
  if (
    (node.type === 'ImportDeclaration' || node.type === 'ExportNamedDeclaration' || node.type === 'ExportAllDeclaration')
    && node.source?.type === 'Literal'
    && typeof node.source.value === 'string'
  ) {
    out.push({ spec: node.source.value, kind: 'static' });
  } else if (node.type === 'ImportExpression') {
    const lit = staticStringValue(node.source);
    if (lit !== null) {
      out.push({ spec: lit, kind: 'dynamic' });
    } else if (dynamicLoads) {
      dynamicLoads.push({ line: node.loc?.start?.line ?? 0, kind: 'dynamic-import' });
    }
  } else if (node.type === 'CallExpression') {
    const callee = node.callee;
    if (callee?.type === 'Identifier' && callee.name === 'require') {
      const lit = staticStringValue(node.arguments?.[0]);
      if (lit !== null) {
        out.push({ spec: lit, kind: 'require' });
      } else if (dynamicLoads) {
        dynamicLoads.push({ line: node.loc?.start?.line ?? 0, kind: 'dynamic-require' });
      }
    } else if (
      dynamicLoads
      && (
        (callee?.type === 'Identifier' && createRequireAliases.has(callee.name))
        || (callee?.type === 'MemberExpression' && !callee.computed && callee.property?.name === 'createRequire')
        || (callee?.type === 'MemberExpression' && callee.computed && staticStringValue(callee.property) === 'createRequire')
      )
    ) {
      dynamicLoads.push({ line: node.loc?.start?.line ?? 0, kind: 'createRequire' });
    }
  }
  for (const key of Object.keys(node)) {
    if (key === 'loc') continue;
    const val = node[key];
    if (Array.isArray(val)) {
      for (const item of val) walkAst(item, out, dynamicLoads, createRequireAliases);
    } else if (val && typeof val.type === 'string') {
      walkAst(val, out, dynamicLoads, createRequireAliases);
    }
  }
}

function parseSource(file, source) {
  const firstType = file.endsWith('.cjs') ? 'script' : 'module';
  const secondType = firstType === 'module' ? 'script' : 'module';
  try {
    return { ast: acorn.parse(source, { ecmaVersion: 'latest', sourceType: firstType, allowHashBang: true, locations: true }), error: null };
  } catch (firstErr) {
    try {
      return { ast: acorn.parse(source, { ecmaVersion: 'latest', sourceType: secondType, allowHashBang: true, locations: true }), error: null };
    } catch {
      return { ast: null, error: firstErr.message };
    }
  }
}

/** 扫描指定根目录的 JS/MJS/CJS 文件级循环依赖、engine/ -> tools/ 精确边限制与 engine/ 动态加载只减不增清单。 */
export function checkFileCycles({
  root = ROOT,
  maxEngineToToolsEdges = MAX_ENGINE_TO_TOOLS_EDGES,
  allowedEngineToToolsTargets = ALLOWED_ENGINE_TO_TOOLS_TARGETS,
  engineDynamicLoadAllowlist = ENGINE_DYNAMIC_LOAD_ALLOWLIST,
} = {}) {
  const absRoot = path.resolve(root);
  const collected = collectJsFiles(absRoot);
  if (!collected.ok) {
    return {
      ok: false,
      filesScanned: 0,
      cycles: [],
      parseErrors: [{ file: '.', message: collected.error }],
      engineToTools: {
        count: 0,
        limit: maxEngineToToolsEdges,
        allowedTargets: [...allowedEngineToToolsTargets],
        exceeded: false,
        disallowedEdges: [],
        edges: [],
      },
      engineDynamicLoads: { count: 0, violations: [], occurrences: [] },
    };
  }
  const files = collected.files;
  const fileSet = new Set(files);
  const graph = new Map();
  const parseErrors = [];
  const engineDynamicOccurrences = [];

  for (const file of files) {
    const source = fs.readFileSync(path.join(absRoot, file), 'utf8');
    const parsed = parseSource(file, source);
    if (!parsed.ast) {
      parseErrors.push({ file, message: parsed.error });
      graph.set(file, []);
      continue;
    }
    const rawImports = [];
    const fileDynamicLoads = file.startsWith('engine/') ? [] : null;
    const createRequireAliases = fileDynamicLoads ? collectCreateRequireAliases(parsed.ast) : null;
    walkAst(parsed.ast, rawImports, fileDynamicLoads, createRequireAliases);
    if (fileDynamicLoads && fileDynamicLoads.length > 0) {
      for (const hit of fileDynamicLoads) {
        engineDynamicOccurrences.push({ file, line: hit.line, kind: hit.kind });
      }
    }
    const seen = new Set();
    const edges = [];
    for (const imp of rawImports) {
      const target = resolveRelative(file, imp.spec, fileSet);
      if (!target) continue;
      const edgeKey = `${target}\0${imp.kind}`;
      if (seen.has(edgeKey)) continue;
      seen.add(edgeKey);
      edges.push({ to: target, kind: imp.kind });
    }
    graph.set(file, edges);
  }

  let nextIdx = 0;
  const index = new Map();
  const low = new Map();
  const onStack = new Set();
  const stack = [];
  const cycles = [];

  const strongconnect = (v) => {
    index.set(v, nextIdx);
    low.set(v, nextIdx);
    nextIdx += 1;
    stack.push(v);
    onStack.add(v);
    for (const edge of graph.get(v) ?? []) {
      const w = edge.to;
      if (!index.has(w)) {
        strongconnect(w);
        low.set(v, Math.min(low.get(v), low.get(w)));
      } else if (onStack.has(w)) {
        low.set(v, Math.min(low.get(v), index.get(w)));
      }
    }
    if (low.get(v) === index.get(v)) {
      const members = [];
      let w;
      do {
        w = stack.pop();
        onStack.delete(w);
        members.push(w);
      } while (w !== v);
      const isSelfLoop = members.length === 1 && (graph.get(v) ?? []).some((e) => e.to === v);
      if (members.length > 1 || isSelfLoop) {
        members.sort();
        const memberSet = new Set(members);
        const edges = [];
        for (const u of members) {
          for (const e of graph.get(u) ?? []) {
            if (memberSet.has(e.to)) edges.push({ from: u, to: e.to, kind: e.kind });
          }
        }
        cycles.push({ files: members, edges });
      }
    }
  };

  for (const file of files) {
    if (!index.has(file)) strongconnect(file);
  }
  cycles.sort((a, b) => a.files[0].localeCompare(b.files[0]));

  const allowedTargetSet = new Set(allowedEngineToToolsTargets);
  const engineToToolsEdges = [];
  for (const file of files) {
    if (!file.startsWith('engine/')) continue;
    for (const edge of graph.get(file) ?? []) {
      if (edge.to.startsWith('tools/')) {
        engineToToolsEdges.push({ from: file, to: edge.to, kind: edge.kind });
      }
    }
  }
  engineToToolsEdges.sort(
    (a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to) || a.kind.localeCompare(b.kind),
  );
  const disallowedEdges = engineToToolsEdges.filter((edge) => !allowedTargetSet.has(edge.to));
  const engineToToolsExceeded = engineToToolsEdges.length > maxEngineToToolsEdges;

  engineDynamicOccurrences.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.kind.localeCompare(b.kind));
  const dynamicCountByFile = new Map();
  for (const occ of engineDynamicOccurrences) {
    dynamicCountByFile.set(occ.file, (dynamicCountByFile.get(occ.file) ?? 0) + 1);
  }
  const dynamicViolations = [];
  for (const [file, count] of [...dynamicCountByFile.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const allowed = Object.hasOwn(engineDynamicLoadAllowlist, file) ? engineDynamicLoadAllowlist[file] : 0;
    if (count > allowed) {
      dynamicViolations.push({
        file,
        count,
        allowed,
        occurrences: engineDynamicOccurrences.filter((o) => o.file === file),
      });
    }
  }

  return {
    ok: cycles.length === 0
      && parseErrors.length === 0
      && !engineToToolsExceeded
      && disallowedEdges.length === 0
      && dynamicViolations.length === 0,
    filesScanned: files.length,
    cycles,
    parseErrors,
    engineToTools: {
      count: engineToToolsEdges.length,
      limit: maxEngineToToolsEdges,
      allowedTargets: [...allowedEngineToToolsTargets],
      exceeded: engineToToolsExceeded,
      disallowedEdges,
      edges: engineToToolsEdges,
    },
    engineDynamicLoads: {
      count: engineDynamicOccurrences.length,
      violations: dynamicViolations,
      occurrences: engineDynamicOccurrences,
    },
  };
}

function formatHuman(result) {
  const lines = [];
  for (const err of result.parseErrors) {
    lines.push(`  [PARSE] ${err.file}: ${err.message}`);
  }
  for (const cycle of result.cycles) {
    lines.push(`  [CYCLE] ${cycle.files.join(' <-> ')}`);
    for (const edge of cycle.edges) {
      lines.push(`    ${edge.from} --(${edge.kind})--> ${edge.to}`);
    }
    lines.push(
      '    拆环做法：把环上双方共用的常量/纯逻辑抽到独立底层模块（只被单向引用），或删除多余的双向再导出/无必要的动态 import()，使文件依赖图成为严格 DAG',
    );
  }
  if (result.engineToTools.disallowedEdges.length > 0) {
    const allowDesc = result.engineToTools.allowedTargets.length
      ? `仅允许指向 ${result.engineToTools.allowedTargets.join('、')}`
      : '不再允许任何 engine/ -> tools/ 引用';
    lines.push(
      `  [ENGINE->TOOLS] 发现 ${result.engineToTools.disallowedEdges.length} 条非允许目标的 engine/ -> tools/ 边（${allowDesc}）`,
    );
    lines.push(
      '    共享基础工具（不依赖上层的纯模块）请放到 core/foundation/（决定 D23 已放行）；仅引擎自用的代码请放回 engine/，不得新增 engine/ -> tools/ 引用',
    );
    for (const edge of result.engineToTools.disallowedEdges) {
      lines.push(`    ${edge.from} --(${edge.kind})--> ${edge.to}`);
    }
  }
  if (result.engineToTools.exceeded) {
    lines.push(
      `  [ENGINE->TOOLS] engine/ 引用 tools/ 的边数为 ${result.engineToTools.count}，超过只减不增上限 ${result.engineToTools.limit}`,
    );
    lines.push(
      '    共享基础工具（不依赖上层的纯模块）请放到 core/foundation/（决定 D23 已放行）；仅引擎自用的代码请放回 engine/，不得新增 engine/ -> tools/ 引用',
    );
    for (const edge of result.engineToTools.edges) {
      lines.push(`    ${edge.from} --(${edge.kind})--> ${edge.to}`);
    }
  }
  if (result.engineDynamicLoads.violations.length > 0) {
    lines.push(
      `  [ENGINE-DYNAMIC-LOAD] 发现 ${result.engineDynamicLoads.violations.length} 个 engine/ 文件新增了非字面量动态 import()、动态 require() 或 createRequire`,
    );
    lines.push(
      '    为防止绕过 engine/ -> tools/ 静态边界，engine/ 禁止新增非字面量动态导入或 createRequire；请改用静态 import 或把共享模块放到 core/foundation/',
    );
    for (const v of result.engineDynamicLoads.violations) {
      const locs = v.occurrences.map((o) => `L${o.line}(${o.kind})`).join('、');
      lines.push(`    ${v.file}: 检测到 ${v.count} 处（只减不增上限 ${v.allowed}）— ${locs}`);
    }
  }
  lines.push(
    `文件级环检：扫描 ${result.filesScanned} 个文件，发现 ${result.cycles.length} 处循环依赖，${result.parseErrors.length} 个解析错误，engine->tools 边 ${result.engineToTools.count}/${result.engineToTools.limit}（违规目标 ${result.engineToTools.disallowedEdges.length}），engine 动态加载违规 ${result.engineDynamicLoads.violations.length}`,
  );
  return lines.join('\n');
}

export const command = defineCommand({
  name: 'check-file-cycles',
  summary: '基于 acorn AST 扫描全仓 JS/MJS/CJS 文件级循环依赖、engine->tools 精确边限制与 engine 动态加载只减不增清单（Fail-Closed）',
  usage: ['node tools/check-file-cycles.mjs [--root <目录>] [--json]'],
  options: {
    root: { type: 'string', arg: '<目录>', describe: '指定仓库根目录（默认当前仓库）' },
  },
  exitCodes: { 0: '零文件级循环依赖、零解析错误且 engine->tools 与动态加载检查全部通过', 2: '用法错误', 4: '发现文件级循环依赖、解析错误或 engine->tools / 动态加载违规' },
  run(ctx) {
    const result = checkFileCycles({ root: ctx.opts.root ?? ROOT });
    ctx.out(formatHuman(result));
    const reasons = [];
    if (result.cycles.length > 0) reasons.push(`${result.cycles.length} 处文件级循环依赖`);
    if (result.parseErrors.length > 0) reasons.push(`${result.parseErrors.length} 个解析错误`);
    if (result.engineToTools.disallowedEdges.length > 0) {
      reasons.push(`${result.engineToTools.disallowedEdges.length} 条非允许目标的 engine->tools 边`);
    }
    if (result.engineToTools.exceeded) {
      reasons.push(`engine->tools 边数 ${result.engineToTools.count} 超过只减不增上限 ${result.engineToTools.limit}`);
    }
    if (result.engineDynamicLoads.violations.length > 0) {
      reasons.push(`${result.engineDynamicLoads.violations.length} 个 engine/ 文件存在未登记的非字面量动态导入或 createRequire`);
    }
    const hints = [];
    if (result.cycles.length > 0 || result.parseErrors.length > 0) {
      hints.push('拆分共享常量/核心纯库模块或删除多余双向再导出，使文件依赖图成为严格 DAG');
    }
    if (result.engineToTools.exceeded || result.engineToTools.disallowedEdges.length > 0 || result.engineDynamicLoads.violations.length > 0) {
      hints.push('不依赖上层的共享工具请放到 core/foundation/，仅引擎自用的请放回 engine/，不得新增 engine/ -> tools/ 引用或非字面量动态加载/createRequire');
    }
    const onlyRatchet = (result.engineToTools.exceeded || result.engineToTools.disallowedEdges.length > 0 || result.engineDynamicLoads.violations.length > 0)
      && result.cycles.length === 0 && result.parseErrors.length === 0;
    return {
      exitCode: result.ok ? EXIT.OK : EXIT.CONTRACT,
      error: result.ok
        ? null
        : {
          code: onlyRatchet ? 'contract.engine-to-tools-ratchet' : 'contract.file-cycles',
          message: `发现 ${reasons.join('、')}`,
          hint: hints.join('；'),
        },
      data: result,
      outputs: [],
    };
  },
});

if (isMain(import.meta.url)) {
  await runCli(command);
}
