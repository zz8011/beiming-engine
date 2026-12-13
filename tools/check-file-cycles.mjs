#!/usr/bin/env node
// 北冥仓库 · 文件级 JS/MJS/CJS 循环依赖与 engine->tools 边数只减不增检查（独立于满行的 beiming/kernel/guard.mjs，基于 acorn AST + Tarjan SCC）：
// 在 git 仓库中仅扫描已跟踪（git ls-files --cached）的受管 JS/MJS/CJS 文件的相对导入（静态 import/export ... from、
// 字面量动态 import('...')、require('...')），避免未跟踪本地半成品语法错误挡住推送；
// 发现任何文件级环、解析错误或 engine/ -> tools/ 边数超过只减不增上限即失败（Fail-Closed，退出码 4）。
//   node tools/check-file-cycles.mjs [--root <目录>] [--json]
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import * as acorn from 'acorn';
import { defineCommand, EXIT, isMain, runCli } from './lib/cli.mjs';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// engine/ -> tools/ 边数只减不增上限（ratchet）：
// 仅保留 35 条 tools/lib/cli.mjs（清单第 10 项待入口收口后统一处理）+ 1 条 tools/env/lib/python.mjs
// （因 tools/env/doctor.mjs 与 checks.mjs 冻结期暂留，待解冻后迁入 core/foundation/）。
// 新代码严禁新增任何 engine/ -> tools/ 引用；后续每清掉一批必须同步下调此上限。
export const MAX_ENGINE_TO_TOOLS_EDGES = 36;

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

function walkAst(node, out) {
  if (!node || typeof node !== 'object') return;
  if (
    (node.type === 'ImportDeclaration' || node.type === 'ExportNamedDeclaration' || node.type === 'ExportAllDeclaration')
    && node.source?.type === 'Literal'
    && typeof node.source.value === 'string'
  ) {
    out.push({ spec: node.source.value, kind: 'static' });
  } else if (
    node.type === 'ImportExpression'
    && node.source?.type === 'Literal'
    && typeof node.source.value === 'string'
  ) {
    out.push({ spec: node.source.value, kind: 'dynamic' });
  } else if (
    node.type === 'CallExpression'
    && node.callee?.type === 'Identifier'
    && node.callee.name === 'require'
    && node.arguments?.[0]?.type === 'Literal'
    && typeof node.arguments[0].value === 'string'
  ) {
    out.push({ spec: node.arguments[0].value, kind: 'require' });
  }
  for (const key of Object.keys(node)) {
    const val = node[key];
    if (Array.isArray(val)) {
      for (const item of val) walkAst(item, out);
    } else if (val && typeof val.type === 'string') {
      walkAst(val, out);
    }
  }
}

function parseSource(file, source) {
  const firstType = file.endsWith('.cjs') ? 'script' : 'module';
  const secondType = firstType === 'module' ? 'script' : 'module';
  try {
    return { ast: acorn.parse(source, { ecmaVersion: 'latest', sourceType: firstType, allowHashBang: true }), error: null };
  } catch (firstErr) {
    try {
      return { ast: acorn.parse(source, { ecmaVersion: 'latest', sourceType: secondType, allowHashBang: true }), error: null };
    } catch {
      return { ast: null, error: firstErr.message };
    }
  }
}

/** 扫描指定根目录的 JS/MJS/CJS 文件级循环依赖（Tarjan 强连通分量）与 engine/ -> tools/ 边数只减不增上限。 */
export function checkFileCycles({ root = ROOT, maxEngineToToolsEdges = MAX_ENGINE_TO_TOOLS_EDGES } = {}) {
  const absRoot = path.resolve(root);
  const collected = collectJsFiles(absRoot);
  if (!collected.ok) {
    return {
      ok: false,
      filesScanned: 0,
      cycles: [],
      parseErrors: [{ file: '.', message: collected.error }],
      engineToTools: { count: 0, limit: maxEngineToToolsEdges, exceeded: false, edges: [] },
    };
  }
  const files = collected.files;
  const fileSet = new Set(files);
  const graph = new Map();
  const parseErrors = [];

  for (const file of files) {
    const source = fs.readFileSync(path.join(absRoot, file), 'utf8');
    const parsed = parseSource(file, source);
    if (!parsed.ast) {
      parseErrors.push({ file, message: parsed.error });
      graph.set(file, []);
      continue;
    }
    const rawImports = [];
    walkAst(parsed.ast, rawImports);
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
  const engineToToolsExceeded = engineToToolsEdges.length > maxEngineToToolsEdges;

  return {
    ok: cycles.length === 0 && parseErrors.length === 0 && !engineToToolsExceeded,
    filesScanned: files.length,
    cycles,
    parseErrors,
    engineToTools: {
      count: engineToToolsEdges.length,
      limit: maxEngineToToolsEdges,
      exceeded: engineToToolsExceeded,
      edges: engineToToolsEdges,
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
  if (result.engineToTools.exceeded) {
    lines.push(
      `  [ENGINE->TOOLS] engine/ 引用 tools/ 的边数为 ${result.engineToTools.count}，超过只减不增上限 ${result.engineToTools.limit}`,
    );
    lines.push(
      '    共享基础工具（不依赖上层的纯模块）请放到 core/foundation/（决定 A 已放行）；仅引擎自用的代码请放回 engine/，不得新增 engine/ -> tools/ 引用',
    );
    for (const edge of result.engineToTools.edges) {
      lines.push(`    ${edge.from} --(${edge.kind})--> ${edge.to}`);
    }
  }
  lines.push(
    `文件级环检：扫描 ${result.filesScanned} 个文件，发现 ${result.cycles.length} 处循环依赖，${result.parseErrors.length} 个解析错误，engine->tools 边 ${result.engineToTools.count}/${result.engineToTools.limit}`,
  );
  return lines.join('\n');
}

export const command = defineCommand({
  name: 'check-file-cycles',
  summary: '基于 acorn AST 扫描全仓 JS/MJS/CJS 文件级循环依赖及 engine->tools 边数只减不增上限（Fail-Closed）',
  usage: ['node tools/check-file-cycles.mjs [--root <目录>] [--json]'],
  options: {
    root: { type: 'string', arg: '<目录>', describe: '指定仓库根目录（默认当前仓库）' },
  },
  exitCodes: { 0: '零文件级循环依赖、零解析错误且 engine->tools 边数未超上限', 2: '用法错误', 4: '发现文件级循环依赖、解析错误或 engine->tools 边数超上限' },
  run(ctx) {
    const result = checkFileCycles({ root: ctx.opts.root ?? ROOT });
    ctx.out(formatHuman(result));
    const reasons = [];
    if (result.cycles.length > 0) reasons.push(`${result.cycles.length} 处文件级循环依赖`);
    if (result.parseErrors.length > 0) reasons.push(`${result.parseErrors.length} 个解析错误`);
    if (result.engineToTools.exceeded) {
      reasons.push(`engine->tools 边数 ${result.engineToTools.count} 超过只减不增上限 ${result.engineToTools.limit}`);
    }
    const hints = [];
    if (result.cycles.length > 0 || result.parseErrors.length > 0) {
      hints.push('拆分共享常量/核心纯库模块或删除多余双向再导出，使文件依赖图成为严格 DAG');
    }
    if (result.engineToTools.exceeded) {
      hints.push('不依赖上层的共享工具请放到 core/foundation/，仅引擎自用的请放回 engine/，不得新增 engine/ -> tools/ 引用');
    }
    return {
      exitCode: result.ok ? EXIT.OK : EXIT.CONTRACT,
      error: result.ok
        ? null
        : {
          code: result.engineToTools.exceeded && result.cycles.length === 0 && result.parseErrors.length === 0
            ? 'contract.engine-to-tools-ratchet'
            : 'contract.file-cycles',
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
