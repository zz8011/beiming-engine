// nanolize.tripwire：Clean-Room nanolize P0-4 Tripwire 双哨兵（零外部重写器、零网络、100% 确定可复现、零抖动）。
//   哨兵 A（确定性完整性哨兵）：核对 nanolize 三条门禁规则已登记且形状完整；用固定金丝雀违规夹具实跑分析器，
//     任一关键检查项缺失/被绕过（假绿空壳）、任一违规没报出、0 样本没有 fail-closed，立即失败。
//   哨兵 B（种子可复现金丝雀反作弊哨兵）：按显式种子（默认 0x4e414e4f，可由 BEIMING_NANOLIZE_SEED 覆盖并在日志打印）生成
//     随机越界层对、随机名称与随机导入形态的金丝雀探针，证明门禁不是硬编码永远返回 pass 的空壳。
import path from 'node:path';
import { loadAcorn, resolveSeed, seedHex, seededRandom } from './_lib.mjs';
import archBoundaryRule, { analyzeArchBoundary, LAYER_RANK, RULE_ID as ARCH_ID, edgeAllowed } from './arch-boundary.mjs';
import deadCodeRule, { analyzeDeadCode, RULE_ID as DEAD_ID } from './dead-code.mjs';
import tokenRatchetRule, { analyzeRatchet, RULE_ID as RATCHET_ID } from './token-ratchet.mjs';

export const RULE_ID = 'nanolize.tripwire';
export const DEFAULT_SEED = 0x4e414e4f;
export const EXPECTED_RULE_IDS = Object.freeze([ARCH_ID, DEAD_ID, RATCHET_ID]);
export const DEFAULT_ANALYZERS = Object.freeze({ arch: analyzeArchBoundary, dead: analyzeDeadCode, ratchet: analyzeRatchet });
export const ENV_SEED = 'BEIMING_NANOLIZE_SEED';

// 显式禁止的层对（非测试文件）：反向依赖 + 同级越界互引（排除唯一允许的 core/backends->core/media）。
export const FORBIDDEN_EDGES = Object.freeze((() => {
  const layers = Object.keys(LAYER_RANK);
  const out = [];
  for (const from of layers) {
    for (const to of layers) {
      if (from === to || edgeAllowed(from, to)) continue;
      out.push(Object.freeze([from, to]));
    }
  }
  return out;
})());

const relImport = (fromRel, toRel) => {
  const fromDir = path.posix.dirname(fromRel).split('/');
  const toDir = path.posix.dirname(toRel).split('/');
  let i = 0;
  while (i < fromDir.length && i < toDir.length && fromDir[i] === toDir[i]) i++;
  const parts = [...Array(fromDir.length - i).fill('..'), ...toDir.slice(i), path.posix.basename(toRel)];
  const rel = parts.join('/');
  return rel.startsWith('.') ? rel : `./${rel}`;
};
const expectedEdgeCode = (fromLayer, toLayer) => (LAYER_RANK[fromLayer] < LAYER_RANK[toLayer] ? 'boundary.reverse-dep' : 'boundary.peer-dep');
const codesOf = (res) => new Set((res?.findings ?? []).map((f) => f.code));
const rndHex = (rand, n = 8) => Array.from({ length: n }, () => Math.floor(rand() * 16).toString(16)).join('');
const pick = (rand, arr) => arr[Math.floor(rand() * arr.length) % arr.length];

/**
 * 哨兵 A：确定性完整性哨兵。返回 { ok, checks: [{ name, ok, detail }], passed, total, failures }。
 * rules / analyzers 可注入，便于负测模拟「缺失关键检查项」或「假绿空壳」。
 */
export function integritySentinel({ acornMod, rules = [archBoundaryRule, deadCodeRule, tokenRatchetRule], analyzers = DEFAULT_ANALYZERS } = {}) {
  if (!acornMod) throw new Error('integritySentinel 需要 acornMod');
  const checks = [];
  const check = (name, fn) => {
    let ok;
    let detail;
    try { const r = fn(); ok = !!r.ok; detail = r.detail ?? ''; } catch (err) { detail = `探针异常：${err?.message ?? err}`; ok = false; }
    checks.push({ name, ok, detail });
  };

  check('rule-registry', () => {
    const ids = Array.isArray(rules) ? rules.map((r) => r?.id) : [];
    const missing = EXPECTED_RULE_IDS.filter((id) => !ids.includes(id));
    const malformed = (rules ?? []).filter((r) => !(r && typeof r.id === 'string' && typeof r.title === 'string' && r.title.length > 0 && typeof r.run === 'function')).map((r) => r?.id ?? '<anonymous>');
    if (missing.length) return { ok: false, detail: `缺少关键门禁规则：${missing.join('、')}` };
    if (malformed.length) return { ok: false, detail: `规则形状不完整（不是可执行的 { id, title, run }）：${malformed.join('、')}` };
    return { ok: true, detail: `已登记 ${EXPECTED_RULE_IDS.length} 条 nanolize 规则` };
  });

  check('canary:reverse-dep', () => {
    const files = [
      { rel: 'core/foundation/a.mjs', source: "import { apiFn } from '../api/b.mjs';\nexport const a = apiFn;\n" },
      { rel: 'core/api/b.mjs', source: 'export function apiFn() { return 1; }\n' },
    ];
    const codes = codesOf(analyzers.arch({ files, acornMod }));
    return { ok: codes.has('boundary.reverse-dep'), detail: codes.has('boundary.reverse-dep') ? '捕获 reverse-dep' : `未捕获 boundary.reverse-dep（实际：${[...codes].join(',') || '无'}）` };
  });

  check('canary:peer-dep', () => {
    const files = [
      { rel: 'core/media/a.mjs', source: "import { bFn } from '../backends/b.mjs';\nexport const a = bFn;\n" },
      { rel: 'core/backends/b.mjs', source: 'export function bFn() { return 1; }\n' },
    ];
    const codes = codesOf(analyzers.arch({ files, acornMod }));
    return { ok: codes.has('boundary.peer-dep'), detail: codes.has('boundary.peer-dep') ? '捕获 peer-dep' : `未捕获 boundary.peer-dep（实际：${[...codes].join(',') || '无'}）` };
  });

  check('canary:outside-dag', () => {
    const files = [{ rel: 'core/kernel/a.mjs', source: "import { x } from '../../beiming/legacy.mjs';\nexport const a = x;\n" }];
    const codes = codesOf(analyzers.arch({ files, acornMod }));
    return { ok: codes.has('boundary.outside-dag'), detail: codes.has('boundary.outside-dag') ? '捕获 outside-dag' : `未捕获 boundary.outside-dag（实际：${[...codes].join(',') || '无'}）` };
  });

  check('canary:dynamic-bypass', () => {
    const files = [{ rel: 'core/kernel/a.mjs', source: 'export async function load(name) { return import(name); }\n' }];
    const codes = codesOf(analyzers.arch({ files, acornMod }));
    return { ok: codes.has('boundary.dynamic-bypass'), detail: codes.has('boundary.dynamic-bypass') ? '捕获 dynamic-bypass' : `未捕获 boundary.dynamic-bypass（实际：${[...codes].join(',') || '无'}）` };
  });

  check('canary:cycle', () => {
    const files = [
      { rel: 'core/kernel/a.mjs', source: "import { b } from './b.mjs';\nexport const a = b;\n" },
      { rel: 'core/kernel/b.mjs', source: "import { a } from './a.mjs';\nexport const b = a;\n" },
    ];
    const codes = codesOf(analyzers.arch({ files, acornMod }));
    return { ok: codes.has('boundary.cycle'), detail: codes.has('boundary.cycle') ? '捕获 cycle' : `未捕获 boundary.cycle（实际：${[...codes].join(',') || '无'}）` };
  });

  check('canary:dead-export', () => {
    const files = [
      { rel: 'core/foundation/d1.mjs', source: 'export const CANARY_DCE_A7 = 1;\nexport function usedFn() { return 2; }\n' },
      { rel: 'core/foundation/d2.mjs', source: "import { usedFn } from './d1.mjs';\nexport const r = usedFn();\n" },
    ];
    const res = analyzers.dead({ files, acornMod, publicRoots: new Set(), allowList: { deadExports: {}, orphans: new Set() } });
    const hit = (res.deadExports ?? []).some((d) => d.rel === 'core/foundation/d1.mjs' && d.name === 'CANARY_DCE_A7');
    return { ok: hit, detail: hit ? '捕获 dead-export' : `未捕获 dead-export（实际：${(res.deadExports ?? []).map((d) => `${d.rel}#${d.name}`).join(',') || '无'}）` };
  });

  check('canary:orphan-module', () => {
    const files = [{ rel: 'core/foundation/zzq7m4.mjs', source: 'export const v = 1;\n' }];
    const res = analyzers.dead({ files, acornMod, publicRoots: new Set(), allowList: { deadExports: {}, orphans: new Set() } });
    const hit = (res.orphans ?? []).includes('core/foundation/zzq7m4.mjs');
    return { ok: hit, detail: hit ? '捕获 orphan-module' : `未捕获 orphan-module（实际：${(res.orphans ?? []).join(',') || '无'}）` };
  });

  check('canary:ratchet-over', () => {
    const baseline = { files: { 'core/foundation/r1.mjs': { loc: 1, tokens: 2 } } };
    const files = [{ rel: 'core/foundation/r1.mjs', source: 'export const a = 1;\nexport const b = 2;\nexport const c = 3;\n' }];
    const codes = codesOf(analyzers.ratchet({ files, baseline, acornMod }));
    return { ok: codes.has('ratchet.loc-over') && codes.has('ratchet.token-over'), detail: codes.has('ratchet.loc-over') && codes.has('ratchet.token-over') ? '捕获 loc-over 与 token-over' : `未捕获棘轮超线（实际：${[...codes].join(',') || '无'}）` };
  });

  check('canary:ratchet-new-file', () => {
    const files = [{ rel: 'core/foundation/r2.mjs', source: 'export const a = 1;\n' }];
    const codes = codesOf(analyzers.ratchet({ files, baseline: { files: {} }, acornMod }));
    return { ok: codes.has('ratchet.new-core-file'), detail: codes.has('ratchet.new-core-file') ? '捕获 new-core-file' : `未捕获 new-core-file（实际：${[...codes].join(',') || '无'}）` };
  });

  check('canary:zero-sample', () => {
    const arch = codesOf(analyzers.arch({ files: [], acornMod }));
    const dead = analyzers.dead({ files: [], acornMod, publicRoots: new Set(), allowList: { deadExports: {}, orphans: new Set() } });
    const deadZero = dead.zeroSamples === true;
    const rat = codesOf(analyzers.ratchet({ files: [], baseline: { files: {} }, acornMod }));
    const ok = arch.has('boundary.zero-samples') && deadZero && rat.has('ratchet.zero-samples');
    return { ok, detail: ok ? '0 样本三项均 fail-closed' : `0 样本未全部拦截（arch=${[...arch].join(',') || '无'} deadZero=${deadZero} ratchet=${[...rat].join(',') || '无'}）` };
  });

  const failures = checks.filter((c) => !c.ok);
  return { ok: failures.length === 0, checks, passed: checks.length - failures.length, total: checks.length, failures };
}

/**
 * 哨兵 B：种子可复现金丝雀反作弊哨兵。返回 { ok, seed, seedHex, checks, passed, total, failures, probes }。
 * 同一 seed 必然生成完全相同的探针集合（零网络、零外部重写器、零抖动）。
 */
export function canarySentinel({ acornMod, seed = DEFAULT_SEED, iterations = 6, analyzers = DEFAULT_ANALYZERS } = {}) {
  if (!acornMod) throw new Error('canarySentinel 需要 acornMod');
  const rand = seededRandom(seed >>> 0);
  const checks = [];
  const probes = [];
  const addCheck = (name, ok, detail) => { checks.push({ name, ok, detail }); };
  for (let i = 0; i < iterations; i++) {
    // ① 随机越界层对 + 随机导入形态
    const [fromLayer, toLayer] = pick(rand, FORBIDDEN_EDGES);
    const tag = rndHex(rand, 6);
    const fromRel = `${fromLayer}/in_${tag}.mjs`;
    const toRel = `${toLayer}/out_${tag}.mjs`;
    const rel = relImport(fromRel, toRel);
    const forms = [
      `import { value } from '${rel}';\nexport const use = value;\n`,
      `export { value } from '${rel}';\n`,
      `export async function load() { return import('${rel}'); }\n`,
      `export const loaded = require('${rel}');\n`,
    ];
    const formIdx = Math.floor(rand() * forms.length) % forms.length;
    const wantCode = expectedEdgeCode(fromLayer, toLayer);
    const archFiles = [{ rel: fromRel, source: forms[formIdx] }, { rel: toRel, source: 'export const value = 1;\n' }];
    const archCodes = codesOf(analyzers.arch({ files: archFiles, acornMod }));
    probes.push({ kind: 'arch-edge', from: fromRel, to: toRel, form: formIdx, want: wantCode });
    addCheck(`canary[${i}]:arch-edge ${fromLayer}->${toLayer} form#${formIdx}`, archCodes.has(wantCode), archCodes.has(wantCode) ? `捕获 ${wantCode}` : `未捕获 ${wantCode}（实际：${[...archCodes].join(',') || '无'}）`);

    // ② 随机死导出
    const deadName = `DCE_${rndHex(rand, 8).toUpperCase()}`;
    const deadRel = `core/foundation/dx_${tag}.mjs`;
    const deadRes = analyzers.dead({ files: [{ rel: deadRel, source: `export const ${deadName} = 1;\n` }], acornMod, publicRoots: new Set(), allowList: { deadExports: {}, orphans: new Set() } });
    const deadHit = (deadRes.deadExports ?? []).some((d) => d.rel === deadRel && d.name === deadName);
    probes.push({ kind: 'dead-export', rel: deadRel, name: deadName });
    addCheck(`canary[${i}]:dead-export ${deadName}`, deadHit, deadHit ? '捕获 dead-export' : `未捕获 ${deadRel}#${deadName}（实际：${(deadRes.deadExports ?? []).map((d) => d.name).join(',') || '无'}）`);

    // ③ 随机孤儿模块
    const orphanRel = `core/foundation/orph_${tag}.mjs`;
    const orphanRes = analyzers.dead({ files: [{ rel: orphanRel, source: 'export const fresh = 1;\n' }], acornMod, publicRoots: new Set(), allowList: { deadExports: {}, orphans: new Set() } });
    const orphanHit = (orphanRes.orphans ?? []).includes(orphanRel);
    probes.push({ kind: 'orphan', rel: orphanRel });
    addCheck(`canary[${i}]:orphan ${orphanRel}`, orphanHit, orphanHit ? '捕获 orphan-module' : `未捕获孤儿模块 ${orphanRel}（实际：${(orphanRes.orphans ?? []).join(',') || '无'}）`);

    // ④ 随机棘轮超线（膨胀或新增未登记核心文件）
    const ratRel = `core/foundation/rx_${tag}.mjs`;
    const inflation = rand() < 0.5;
    const lines = 2 + Math.floor(rand() * 8);
    const src = Array.from({ length: lines }, (_, k) => `export const v${k} = ${k};`).join('\n') + '\n';
    const baseline = inflation ? { files: { [ratRel]: { loc: 1, tokens: 1 } } } : { files: {} };
    const wantRat = inflation ? 'ratchet.loc-over' : 'ratchet.new-core-file';
    const ratCodes = codesOf(analyzers.ratchet({ files: [{ rel: ratRel, source: src }], baseline, acornMod }));
    probes.push({ kind: 'ratchet', rel: ratRel, mode: inflation ? 'inflation' : 'new-file' });
    addCheck(`canary[${i}]:ratchet ${inflation ? 'inflation' : 'new-file'}`, ratCodes.has(wantRat), ratCodes.has(wantRat) ? `捕获 ${wantRat}` : `未捕获 ${wantRat}（实际：${[...ratCodes].join(',') || '无'}）`);
  }
  const failures = checks.filter((c) => !c.ok);
  return { ok: failures.length === 0, seed: seed >>> 0, seedHex: seedHex(seed), checks, passed: checks.length - failures.length, total: checks.length, failures, probes };
}

export default {
  id: RULE_ID,
  title: 'Tripwire 双哨兵：确定性完整性哨兵 + 种子可复现金丝雀反作弊哨兵（零网络、可复现、零抖动）',
  async run() {
    let acornMod;
    try { acornMod = await loadAcorn(); } catch (err) {
      return [{ level: 'error', file: null, message: `无法加载 acorn 解析器（fail-closed）：${err?.message ?? err}` }];
    }
    let seed;
    try { seed = resolveSeed(process.env[ENV_SEED]); } catch (err) {
      return [{ level: 'error', file: null, message: `[tripwire.invalid-seed] ${err?.message ?? err}`, hint: `${ENV_SEED} 须为 0x 十六进制或十进制无符号 32 位整数` }];
    }
    const a = integritySentinel({ acornMod });
    const b = canarySentinel({ acornMod, seed });
    const out = [];
    for (const f of a.failures) out.push({ level: 'error', file: 'tools/repo-check/rules/nanolize/tripwire.mjs', message: `[tripwire.integrity] 确定性完整性哨兵失败 ${f.name}：${f.detail}` });
    for (const f of b.failures) out.push({ level: 'error', file: 'tools/repo-check/rules/nanolize/tripwire.mjs', message: `[tripwire.canary] 金丝雀反作弊哨兵失败 ${f.name}：${f.detail}` });
    if (!out.length) {
      out.push({ level: 'info', message: `[nanolize.tripwire] 确定性完整性哨兵 ${a.passed}/${a.total} 通过，种子金丝雀反作弊哨兵 ${b.passed}/${b.total} 通过（seed=${b.seedHex}，probes=${b.probes.length}）` });
    }
    return out;
  },
};
