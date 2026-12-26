// nanolize.arch-boundary：AST/ESM 导入白名单架构防腐静检（acorn 精确解析，零新依赖）。
// 锁死 core/ 8 层与 packages/audio 的单向依赖白名单：禁止反向依赖、同层越界互引、越出 DAG 的导入、
// 仓库根路径逃逸、未声明的第三方包、非字面量动态 import()/require()/createRequire() 绕过，以及文件级循环依赖。
// 测试文件（*.test.*）只做语法与循环检查，不参与分层方向判定（与 beiming/kernel/guard.mjs 的口径一致）。
// fail-closed：缺受保护目录、0 样本、不可读目录/文件、符号链接逃逸/悬空/循环、语法错误一律报错。
import fs from 'node:fs';
import { collectFiles, loadAcorn, analyzeModuleSource, resolveRelative, findCycles, NODE_BUILTINS } from './_lib.mjs';

export const RULE_ID = 'nanolize.arch-boundary';
export const PROTECTED_ROOTS = Object.freeze(['core', 'packages/audio']);
export const LAYER_RANK = Object.freeze({
  'core/foundation': 0,
  'core/kernel': 1,
  'core/media': 2,
  'core/backends': 2,
  'packages/audio': 2,
  'core/comp': 3,
  'core/jobs': 3,
  'core/verify': 3.5,
  'core/api': 4,
});
// 同层同级之间只放行一条受审单向边：渲染后端消费纯几何/色彩媒体模块。
export const ALLOWED_PEER_EDGES = Object.freeze(new Set(['core/backends->core/media']));
// 经人工审查的 createRequire 点（可选原生加速/内容包解析，均带 try/catch 回退）：白名单放在同目录 JSON 数据文件里，
// 缺文件/损坏/结构非法在加载期抛错（repo-check 记为规则加载失败，fail-closed）。
export function loadCreateRequireAllowlist(fileUrl = new URL('./arch-boundary-allowlist.json', import.meta.url)) {
  const doc = JSON.parse(fs.readFileSync(fileUrl, 'utf8'));
  if (!doc || typeof doc !== 'object' || Array.isArray(doc) || doc.schemaVersion !== 1 || !Array.isArray(doc.createRequire)) {
    throw new Error('arch-boundary-allowlist.json 结构非法：需为 schemaVersion=1 且含 createRequire 数组');
  }
  const map = new Map();
  for (const e of doc.createRequire) {
    if (!e || typeof e.file !== 'string' || !e.file || typeof e.reason !== 'string' || !e.reason) throw new Error('arch-boundary-allowlist.json 条目须含非空 file 与 reason');
    if (!(e.file.startsWith('core/') || e.file.startsWith('packages/audio/'))) throw new Error(`arch-boundary-allowlist.json 条目不在受保护目录内：${e.file}`);
    if (map.has(e.file)) throw new Error(`arch-boundary-allowlist.json 条目重复：${e.file}`);
    map.set(e.file, e.reason);
  }
  return map;
}
export const CREATE_REQUIRE_ALLOWLIST = loadCreateRequireAllowlist();

const TEST_FILE_RE = /\.test\.(?:mjs|cjs|js)$/;

export function layerOf(rel) {
  if (rel.startsWith('core/')) { const p = rel.split('/'); return p.length >= 3 ? `core/${p[1]}` : null; }
  if (rel.startsWith('packages/audio/')) return 'packages/audio';
  return null;
}

export function edgeAllowed(from, to) {
  if (from === to) return true;
  if (ALLOWED_PEER_EDGES.has(`${from}->${to}`)) return true;
  const rf = LAYER_RANK[from]; const rt = LAYER_RANK[to];
  return rf !== undefined && rt !== undefined && rt < rf;
}

const packageRoot = (spec) => (spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0]);

/**
 * 纯分析器：files 为受保护目录下全部 JS 文件 [{ rel, source }]；fileSet 为可解析目标集合（缺省用 files 自身）。
 * 返回 { findings: [{ code, file, line?, message, hint? }], stats: { files, edges } }。
 */
export function analyzeArchBoundary({ files, fileSet = null, acornMod, allowedPackages = new Set(), createRequireAllowlist = CREATE_REQUIRE_ALLOWLIST }) {
  const findings = [];
  const add = (code, file, message, extra = {}) => findings.push({ code, file, ...extra, message });
  if (!files.length) {
    add('boundary.zero-samples', null, '受保护目录没有扫描到任何 JS 文件（0 样本防护）');
    return { findings, stats: { files: 0, edges: 0 } };
  }
  const set = fileSet ?? new Set(files.map((f) => f.rel));
  const edges = new Map();
  let edgeCount = 0;

  for (const { rel, source } of files) {
    const isTest = TEST_FILE_RE.test(rel);
    const fromLayer = layerOf(rel);
    const info = analyzeModuleSource(rel, source, acornMod);
    if (!info.ok) {
      add('boundary.parse-error', rel, `AST 解析失败（fail-closed）：${info.syntaxError.message}`, { line: info.syntaxError.line });
      continue;
    }
    if (!isTest && fromLayer && !Object.hasOwn(LAYER_RANK, fromLayer)) {
      add('boundary.unknown-layer', rel, `core/ 下存在未登记层级目录 ${rel.split('/').slice(0, 2).join('/')}`);
      continue;
    }
    if (!isTest) {
      for (const b of info.dynamicBypass) {
        if (b.kind === 'createRequire' && createRequireAllowlist.has(rel)) continue;
        add('boundary.dynamic-bypass', rel, `禁止动态加载绕过静态边界检查：${b.message}`, { line: b.line });
      }
    }
    for (const imp of info.imports) {
      const spec = imp.specifier;
      if (spec === null) continue; // 非字面量已在 dynamicBypass 报出
      if (typeof spec !== 'string') continue;
      if (!spec.startsWith('.')) {
        if (spec.startsWith('/') || /^[A-Za-z]:[\\/]/.test(spec) || spec.startsWith('\\')) {
          if (!isTest) add('boundary.path-escape', rel, `导入路径越界（绝对路径）：${spec}`, { line: imp.line });
          continue;
        }
        if (NODE_BUILTINS.has(spec) || NODE_BUILTINS.has(spec.replace(/^node:/, ''))) continue;
        if (!isTest && !allowedPackages.has(packageRoot(spec))) {
          add('boundary.undeclared-package', rel, `受保护目录导入了未声明的第三方包：${spec}`, { line: imp.line, hint: '只在 dependencies / optionalDependencies 里声明过的运行时包才可导入' });
        }
        continue;
      }
      const target = resolveRelative(rel, spec, set);
      if (target === 'ESCAPE') {
        add('boundary.path-escape', rel, `相对导入越过仓库根目录：${spec}`, { line: imp.line });
        continue;
      }
      if (target === null) {
        // 受保护目录内的文件才需要能解析到目标；指向受保护目录外且不存在的路径直接算越界/悬空
        const base = resolveTargetPath(rel, spec);
        if (base && (base.startsWith('core/') || base.startsWith('packages/audio/'))) {
          if (!isTest) add('boundary.unresolved-import', rel, `相对导入解析不到目标文件：${spec}`, { line: imp.line });
        } else if (!isTest) {
          add('boundary.outside-dag', rel, `受保护目录越界导入 DAG 之外：${spec}`, { line: imp.line, hint: 'core/ 与 packages/audio 只能互相导入，不得引用 beiming/、engine/、tools/ 等目录' });
        }
        continue;
      }
      const toLayer = layerOf(target);
      if (!toLayer) {
        if (!isTest) add('boundary.outside-dag', rel, `受保护目录越界导入 DAG 之外：${spec} → ${target}`, { line: imp.line });
        continue;
      }
      if (!isTest) {
        edgeCount++;
        if (!edges.has(rel)) edges.set(rel, new Set());
        edges.get(rel).add(target);
        if (fromLayer && LAYER_RANK[fromLayer] !== undefined) {
          if (toLayer !== fromLayer && (LAYER_RANK[toLayer] ?? -1) > LAYER_RANK[fromLayer]) {
            add('boundary.reverse-dep', rel, `违反分层方向：${fromLayer}(L${LAYER_RANK[fromLayer]}) 反向依赖 ${toLayer}(L${LAYER_RANK[toLayer]})（${spec}）`, { line: imp.line });
          } else if (toLayer !== fromLayer && LAYER_RANK[toLayer] === LAYER_RANK[fromLayer] && !ALLOWED_PEER_EDGES.has(`${fromLayer}->${toLayer}`)) {
            add('boundary.peer-dep', rel, `禁止同层越界互引：${fromLayer} → ${toLayer}（${spec}）`, { line: imp.line, hint: '同层同级只放行受审边 core/backends->core/media' });
          }
        }
      }
      if (!edges.has(rel)) edges.set(rel, new Set());
      edges.get(rel).add(target);
    }
  }

  for (const scc of findCycles(edges)) {
    const rel = scc[0];
    add('boundary.cycle', rel, `检测到文件级循环依赖环：${scc.join(' <-> ')}`);
  }
  return { findings, stats: { files: files.length, edges: edgeCount } };
}

function resolveTargetPath(fromRel, spec) {
  // 不依赖目标存在，只算 POSIX 相对路径（越界返回 null）
  const parts = fromRel.split('/').slice(0, -1);
  for (const seg of spec.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') { if (!parts.length) return null; parts.pop(); } else parts.push(seg);
  }
  return parts.join('/');
}

export default {
  id: RULE_ID,
  title: '模块边界防腐静检：core/ 8 层与 packages/audio 的 AST/ESM 导入白名单（反向/越界/环/动态绕过，fail-closed）',
  async run(ctx) {
    let acornMod;
    try { acornMod = await loadAcorn(); } catch (err) {
      return [{ level: 'error', file: null, message: `无法加载 acorn 解析器（fail-closed）：${err?.message ?? err}` }];
    }
    const { files, findings: ioFindings } = collectFiles(ctx.root, PROTECTED_ROOTS);
    const out = ioFindings.filter((f) => !f.info).map((f) => ({ level: 'error', file: f.file, message: `[${f.code}] ${f.message}` }));
    const infos = ioFindings.filter((f) => f.info);
    if (out.length) return out;
    if (files.length === 0) return [{ level: 'error', file: null, message: '受保护目录没有扫描到任何 JS 文件（0 样本防护）' }];
    const pkg = ctx.pkg ?? {};
    const deps = new Set([
      ...Object.keys(pkg.dependencies ?? {}), ...Object.keys(pkg.optionalDependencies ?? {}),
      // 可选原生加速器只在 try/catch 里探测，缺失即回退纯 JS 实现
      'uWebSockets.js',
    ]);
    const { findings, stats } = analyzeArchBoundary({ files, acornMod, allowedPackages: deps });
    const res = findings.map((f) => ({ level: 'error', file: f.file, line: f.line, message: `[${f.code}] ${f.message}`, hint: f.hint }));
    for (const i of infos) res.push({ level: 'info', file: i.file, message: i.message });
    if (!res.some((f) => f.level === 'error')) {
      res.push({ level: 'info', message: `已扫描 ${stats.files} 个受保护文件（${PROTECTED_ROOTS.join(' + ')}），解析 import 边 ${stats.edges} 条，0 反向/越界/环/动态绕过（白名单 ${Object.keys(LAYER_RANK).length} 层、允许同层边 ${ALLOWED_PEER_EDGES.size} 条）` });
    }
    return res;
  },
};
