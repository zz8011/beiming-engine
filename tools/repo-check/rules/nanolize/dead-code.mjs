// nanolize.dead-code：静态导出/引用图驱动的死导出与孤儿模块门禁（acorn AST，零新依赖，fail-closed）。
// 根集合：package.json 的 exports / main / bin 指向的文件（公开面，整模块视为已用）+ 全仓 JS 消费者的静态/动态字面量导入。
// 命名空间导入（import * as）或动态字面量导入把目标模块视为整模块已用；re-export 只在被下游真正消费时才算活引用。
// 孤儿模块：受保护目录内非测试 JS 文件，既不是公开入口、也未被任何文件导入或文本引用，且不是带「// 用法：」/ shebang 的手工 CLI 入口。
// 棘轮基线（tests/governance/nanolize-dead-code-baseline.json）：允许保留历史存量，只减不增；清零项必须移出基线。
import fs from 'node:fs';
import path from 'node:path';
import { collectFiles, loadAcorn, analyzeModuleSource, resolveRelative, findDuplicateJsonKey, isValidRelKey, isInsideRoot } from './_lib.mjs';

export const RULE_ID = 'nanolize.dead-code';
export const BASELINE_FILE = 'tests/governance/nanolize-dead-code-baseline.json';
export const PROTECTED_ROOTS = Object.freeze(['core', 'packages/audio']);
export const CONSUMER_ROOTS = Object.freeze(['beiming', 'engine', 'tools', 'routes', 'tests', 'scripts', 'examples', 'evals', 'site', 'lab', 'packages', '.githooks', '.claude']);
const TEST_FILE_RE = /\.test\.(?:mjs|cjs|js)$/;
const MANUAL_ENTRY_RE = /^(?:#![^\n]*\n)?(?:(?:\s*\/\/[^\n]*\n){0,8}?\s*\/\/\s*用法[：:]\s*(?:node\s+)?\S+)/;
const SKIP_EXTRA = (rel) => rel.startsWith('packages/r3d/') || rel.startsWith('packages/for3d/') || rel.split('/').includes('__fixtures__') || rel.split('/').includes('node_modules');

export function parseBaseline(raw) {
  let parsed;
  try { parsed = JSON.parse(raw); } catch (err) { return { ok: false, error: `无法解析死代码基线 ${BASELINE_FILE}：${err?.message ?? err}` }; }
  const dup = findDuplicateJsonKey(raw);
  if (dup !== null) return { ok: false, error: `${BASELINE_FILE} 存在重复 JSON 键：${dup}` };
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || parsed.schemaVersion !== 1 || parsed.rule !== RULE_ID) {
    return { ok: false, error: `${BASELINE_FILE} 结构非法：需为 schemaVersion=1、rule="${RULE_ID}"` };
  }
  const deadExports = parsed.deadExports ?? {};
  const orphans = parsed.orphans ?? [];
  if (!deadExports || typeof deadExports !== 'object' || Array.isArray(deadExports)) return { ok: false, error: `${BASELINE_FILE} 的 deadExports 须为对象` };
  for (const [rel, names] of Object.entries(deadExports)) {
    if (!isValidRelKey(rel)) return { ok: false, error: `${BASELINE_FILE} deadExports 含非法路径：${JSON.stringify(rel)}` };
    if (!Array.isArray(names) || names.some((n) => typeof n !== 'string' || !n)) return { ok: false, error: `${BASELINE_FILE} deadExports.${rel} 须为非空字符串数组` };
  }
  if (!Array.isArray(orphans) || orphans.some((o) => !isValidRelKey(o))) return { ok: false, error: `${BASELINE_FILE} 的 orphans 须为相对路径数组` };
  return { ok: true, deadExports, orphans: new Set(orphans) };
}

export function publicRootsOf(pkg) {
  const out = new Set();
  if (!pkg || typeof pkg !== 'object') return out;
  const add = (v) => { if (typeof v === 'string') out.add(v.replace(/^\.\//, '')); };
  if (pkg.exports) {
    const walk = (v) => { if (typeof v === 'string') add(v); else if (v && typeof v === 'object') for (const x of Object.values(v)) walk(x); };
    walk(pkg.exports);
  }
  add(pkg.main);
  if (pkg.bin && typeof pkg.bin === 'object') for (const v of Object.values(pkg.bin)) add(v);
  return out;
}

/**
 * 纯分析器：files 为全仓扫描到的 JS 文件 [{ rel, source }]（至少包含受保护目录与消费者）。
 * 返回 { deadExports: [{ rel, name, line }], orphans: [rel], manualEntries: [rel], stats: { files, protectedFiles, consumers } }。
 */
export function analyzeDeadCode({ files, acornMod, publicRoots = new Set(), allowList = { deadExports: {}, orphans: new Set() } }) {
  const byRel = new Map(files.map((f) => [f.rel, f]));
  const fileSet = new Set(byRel.keys());
  const protectedFiles = files.filter((f) => PROTECTED_ROOTS.some((r) => f.rel.startsWith(`${r}/`)) && !TEST_FILE_RE.test(f.rel));
  if (!protectedFiles.length) {
    return { deadExports: [], orphans: [], rawDeadExports: [], rawOrphans: [], manualEntries: [], zeroSamples: true, stats: { files: files.length, protectedFiles: 0, consumers: files.length } };
  }

  const parsed = new Map(); // rel -> { exports: Map(name->line), exportAll: [{specifier,line}], imports: [...], parseError }
  for (const f of files) {
    const info = analyzeModuleSource(f.rel, f.source, acornMod);
    parsed.set(f.rel, info);
  }

  const demand = new Map(); // rel -> Set(name | '*')
  const demandAll = new Set();
  const demandName = (rel, name) => {
    if (name === '*') { demandAll.add(rel); return; }
    if (!demand.has(rel)) demand.set(rel, new Set());
    demand.get(rel).add(name);
  };
  for (const r of publicRoots) demandAll.add(r);

  // 引用边与重导出链：在全部已扫描模块间建边（含 tools/、engine/ 等非受保护消费方/barrel），
  // 需求得能跨非受保护 barrel 一路传播到受保护叶子模块；只有在最终报告死导出/孤儿时才限定为受保护文件。
  const reexportLinks = []; // { from: exporter, exported: 'default'|name|'*', target, imported: name|'*' }
  const moduleUsed = new Set();
  const referencedNames = new Map(); // target -> Set(imported names) 仅非重导出引用
  for (const f of files) {
    const info = parsed.get(f.rel);
    if (!info?.ok) continue;
    for (const imp of info.imports) {
      if (typeof imp.specifier !== 'string') continue;
      const target = resolveRelative(f.rel, imp.specifier, fileSet);
      if (!target || target === 'ESCAPE') continue;
      if (imp.kind === 'dynamic' || imp.kind === 'require') {
        moduleUsed.add(target); demandName(target, '*'); continue;
      }
      if (imp.kind === 'reexport') {
        if (imp.all || (imp.names.length === 1 && imp.names[0].imported === '*' && imp.names[0].exported === '*')) reexportLinks.push({ from: f.rel, exported: '*', target, imported: '*' });
        else for (const n of imp.names) reexportLinks.push({ from: f.rel, exported: n.exported, target, imported: n.imported });
        continue;
      }
      moduleUsed.add(target);
      if (!referencedNames.has(target)) referencedNames.set(target, new Set());
      for (const n of imp.names) {
        if (n.imported === '*') { demandName(target, '*'); referencedNames.get(target).add('*'); }
        else { demandName(target, n.imported); referencedNames.get(target).add(n.imported); }
      }
    }
  }
  // 固定点：重导出链只在导出端被下游需求时才把需求传给源头
  let changed = true;
  while (changed) {
    changed = false;
    for (const link of reexportLinks) {
      const exporterAll = demandAll.has(link.from);
      const exporterNames = demand.get(link.from);
      if (link.exported === '*') {
        const needAll = exporterAll || (exporterNames && exporterNames.size > 0 && !link.from);
        // export *：本模块被命名导入时按名字向下传；被整模块/公开入口导入时整模块下传
        if (exporterAll) { if (!demandAll.has(link.target)) { demandAll.add(link.target); changed = true; } }
        else if (exporterNames) {
          for (const n of [...exporterNames]) {
            // 仅当本文件没有自己声明同名导出时，名字透传给 export * 目标
            const own = parsed.get(link.from)?.exports;
            if (own && own.has(n)) continue;
            if (!demand.has(link.target)) demand.set(link.target, new Set());
            if (!demand.get(link.target).has(n)) { demand.get(link.target).add(n); changed = true; }
          }
        }
        void needAll;
      } else if (exporterAll || exporterNames?.has(link.exported)) {
        // 具名重导出只传播被重导出的那一个名字；只有整模块通配（export * as ns，imported === '*'）才传播到目标模块的 '*'。
        // 公开入口或被 import * 的 barrel 做具名重导出时，不得把目标模块所有未转发导出放大成活引用。
        const want = link.imported;
        if (want === '*') { if (!demandAll.has(link.target)) { demandAll.add(link.target); changed = true; } }
        else {
          if (!demand.has(link.target)) demand.set(link.target, new Set());
          if (!demand.get(link.target).has(want)) { demand.get(link.target).add(want); changed = true; }
        }
      }
    }
  }

  const rawDeadExports = [];
  const maybeDead = [];
  for (const f of protectedFiles) {
    if (publicRoots.has(f.rel)) continue;
    const info = parsed.get(f.rel);
    if (!info?.ok) continue;
    const all = demandAll.has(f.rel);
    const names = demand.get(f.rel) ?? new Set();
    for (const [name, line] of [...info.exports.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
      if (all || names.has(name)) continue;
      maybeDead.push({ rel: f.rel, name, line });
    }
  }
  // 保守判定：名字在其它文件的文本/标识符里出现过（对象方法、字符串键动态访问、文档契约等）就不算死导出
  const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  for (const cand of maybeDead) {
    const re = new RegExp(`\\b${escapeRe(cand.name)}\\b`);
    let mentioned = false;
    for (const other of files) {
      if (other.rel === cand.rel) continue;
      if (re.test(other.source)) { mentioned = true; break; }
    }
    if (!mentioned) rawDeadExports.push(cand);
  }

  // 文本引用集合：除导入外的字符串/注释/doc/config 里点名或用法注释都算「非孤儿」
  const rawOrphans = [];
  const manualEntries = [];
  const sources = [...files].map((f) => ({ rel: f.rel, source: f.source }));
  for (const f of protectedFiles) {
    if (publicRoots.has(f.rel) || moduleUsed.has(f.rel)) continue;
    if (MANUAL_ENTRY_RE.test(f.source)) { manualEntries.push(f.rel); continue; }
    const base = path.posix.basename(f.rel);
    let mentioned = false;
    for (const other of sources) {
      if (other.rel === f.rel) continue;
      if (other.source.includes(f.rel) || other.source.includes(base) || other.source.includes(base.replace(/\.(mjs|cjs|js)$/, ''))) { mentioned = true; break; }
    }
    if (mentioned) continue;
    rawOrphans.push(f.rel);
  }
  // 基线条目只用于抑制「新增违规」；raw* 供过期基线（freshness）判定使用，避免存量项被误判为过期。
  const deadExports = rawDeadExports.filter((d) => !(allowList.deadExports[d.rel] ?? []).includes(d.name));
  const orphans = rawOrphans.filter((rel) => !allowList.orphans.has(rel));
  return { deadExports, orphans, rawDeadExports, rawOrphans, manualEntries, stats: { files: files.length, protectedFiles: protectedFiles.length, consumers: files.length - protectedFiles.length } };
}

function loadBaseline(ctx) {
  let raw;
  try { raw = typeof ctx.read === 'function' ? ctx.read(BASELINE_FILE) : fs.readFileSync(ctx.abs(BASELINE_FILE), 'utf8'); } catch (err) {
    return { ok: false, error: `缺少或无法读取死代码基线 ${BASELINE_FILE}：${err?.message ?? err}` };
  }
  return parseBaseline(raw);
}

export function analyzeDeadCodeFindings({ files, acornMod, publicRoots, baseline }) {
  const { deadExports, orphans, rawDeadExports, rawOrphans, manualEntries, zeroSamples, stats } = analyzeDeadCode({ files, acornMod, publicRoots, allowList: baseline });
  const findings = [];
  if (zeroSamples) findings.push({ level: 'error', code: 'dead-code.zero-samples', file: null, message: '[dead-code.zero-samples] 受保护目录没有扫描到任何 JS 文件（0 样本防护）' });
  for (const d of deadExports) findings.push({ level: 'error', code: 'dead-code.dead-export', file: d.rel, line: d.line || undefined, message: `[dead-code.dead-export] 死导出：${d.rel} 导出的 ${d.name} 在全仓没有任何消费方`, hint: '删除该 export（若仅本文件内部使用则去掉 export 关键字），或补齐真实调用方' });
  for (const o of orphans) findings.push({ level: 'error', code: 'dead-code.orphan-module', file: o, message: `[dead-code.orphan-module] 孤儿模块：${o} 未被任何文件导入或引用`, hint: '删除该文件，或在文件头写明「// 用法：node <路径>」登记为手工入口' });
  // 基线过期检查：拿未过滤的 raw 集合对照基线——存量仍在则不放行误报，已恢复使用或已清理/删除才要求同步下调。
  const liveDead = new Map();
  for (const d of rawDeadExports) { if (!liveDead.has(d.rel)) liveDead.set(d.rel, new Set()); liveDead.get(d.rel).add(d.name); }
  for (const [rel, names] of Object.entries(baseline.deadExports ?? {})) {
    for (const n of names) {
      if (!liveDead.get(rel)?.has(n)) findings.push({ level: 'error', code: 'dead-code.stale-baseline', file: BASELINE_FILE, message: `[dead-code.stale-baseline] 基线里的死导出 ${rel}#${n} 已不再是存量（文件/导出已清理或已恢复使用），请同步下调基线` });
    }
  }
  for (const rel of baseline.orphans ?? []) {
    if (!rawOrphans.includes(rel)) findings.push({ level: 'error', code: 'dead-code.stale-baseline', file: BASELINE_FILE, message: `[dead-code.stale-baseline] 基线里的孤儿模块 ${rel} 已不存在或已恢复引用，请同步移出基线` });
  }
  if (!findings.some((f) => f.level === 'error')) {
    findings.push({ level: 'info', message: `死代码静检：${stats.protectedFiles} 个受保护文件、${stats.files} 个全仓 JS 文件（消费者 ${stats.consumers} 个），新增死导出 ${deadExports.length} 个、新增孤儿模块 ${orphans.length} 个、登记手工入口 ${manualEntries.length} 个，存量基线 ${Object.keys(baseline.deadExports ?? {}).length} 文件 / ${(baseline.orphans ?? []).size} 孤儿（未新增），raw 存量死导出 ${rawDeadExports.length} 个 / 孤儿 ${rawOrphans.length} 个` });
  }
  return findings;
}

export default {
  id: RULE_ID,
  title: '死导出与孤儿模块静检：受保护目录导出/引用图 + 只减不增存量基线（fail-closed）',
  async run(ctx) {
    let acornMod;
    try { acornMod = await loadAcorn(); } catch (err) {
      return [{ level: 'error', file: null, message: `无法加载 acorn 解析器（fail-closed）：${err?.message ?? err}` }];
    }
    const baseline = loadBaseline(ctx);
    if (!baseline.ok) return [{ level: 'error', file: BASELINE_FILE, message: baseline.error, hint: `修正 ${BASELINE_FILE}` }];
    let rootReal;
    try { rootReal = fs.realpathSync(ctx.root); } catch (err) {
      return [{ level: 'error', file: null, message: `无法解析仓库根目录 realpath：${err?.message ?? err}` }];
    }
    const { files: protectedFiles, findings: io1 } = collectFiles(ctx.root, PROTECTED_ROOTS, { skip: (rel) => SKIP_EXTRA(rel) });
    const ioErrors = io1.filter((f) => !f.info);
    if (ioErrors.length) return ioErrors.map((f) => ({ level: 'error', file: f.file, message: `[${f.code}] ${f.message}` }));
    if (protectedFiles.length === 0) return [{ level: 'error', file: null, message: '受保护目录没有扫描到任何 JS 文件（0 样本防护）' }];
    const all = new Map(protectedFiles.map((f) => [f.rel, f]));
    const consumerIoInfos = [];
    for (const r of CONSUMER_ROOTS) {
      const abs = path.join(rootReal, ...r.split('/'));
      // fail-closed：消费方根目录只允许「不存在」（ENOENT）跳过；符号链接（仓内/仓外/悬空/循环）与其它 lstat/realpath 错误一律报错，绝不 continue。
      let st;
      try { st = fs.lstatSync(abs); } catch (err) {
        if (err?.code === 'ENOENT') continue;
        return [{ level: 'error', file: r, message: `[fs.unreadable] 无法读取消费方目录元数据（${err?.code || 'ERROR'}）：${r}` }];
      }
      if (st.isSymbolicLink()) {
        let targetReal;
        try { targetReal = fs.realpathSync(abs); } catch (err) {
          return [{ level: 'error', file: r, message: `[fs.symlink] 消费方根目录是悬空/循环符号链接（fail-closed）：${r}` }];
        }
        if (!isInsideRoot(targetReal, rootReal)) return [{ level: 'error', file: r, message: `[fs.symlink-escape] 消费方根目录符号链接越界指向仓库外部（fail-closed）：${r}` }];
        return [{ level: 'error', file: r, message: `[fs.symlink] 消费方根目录是符号链接（fail-closed，禁止经由符号链接绕行扫描）：${r}` }];
      }
      let real;
      try { real = fs.realpathSync(abs); } catch (err) {
        return [{ level: 'error', file: r, message: `[fs.symlink] 消费方目录 realpath 解析失败（${err?.code || 'ERROR'}：悬空/循环/不可访问）：${r}` }];
      }
      if (!isInsideRoot(real, rootReal)) return [{ level: 'error', file: r, message: `[fs.symlink-escape] 消费方目录越界指向仓库外部：${r}` }];
      const { files, findings } = collectFiles(ctx.root, [r], { skip: (rel) => SKIP_EXTRA(rel) });
      const errs = findings.filter((f) => !f.info);
      if (errs.length) return errs.map((f) => ({ level: 'error', file: f.file, message: `[${f.code}] ${f.message}` }));
      consumerIoInfos.push(...findings.filter((f) => f.info));
      for (const f of files) if (!all.has(f.rel)) all.set(f.rel, f);
    }
    const allFiles = [...all.values()].sort((a, b) => (a.rel < b.rel ? -1 : 1));
    const findings = analyzeDeadCodeFindings({ files: allFiles, acornMod, publicRoots: publicRootsOf(ctx.pkg), baseline });
    // 消费方文件语法错误同样 fail-closed（解析失败可能掩盖真实引用）
    for (const f of allFiles) {
      const info = analyzeModuleSource(f.rel, f.source, acornMod);
      if (!info.ok) findings.push({ level: 'error', file: f.rel, line: info.syntaxError.line, message: `[dead-code.parse-error] AST 解析失败（fail-closed）：${info.syntaxError.message}` });
    }
    for (const i of consumerIoInfos) findings.push({ level: 'info', file: i.file, message: i.message });
    return findings;
  },
};
