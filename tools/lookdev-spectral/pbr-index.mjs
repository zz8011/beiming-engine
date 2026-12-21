// 离线确定性 PBR 索引：先过四栏许可审计（整张索引 fail-closed），再按类别硬过滤、颜色 / 亮度 / 高频纹理描述子排名取 Top-K。
// 不联网、不调外部 API；同分按 id 排序，保证相同输入永远同一输出。
import { auditRecords } from './license-audit.mjs';
import { fail, isNum } from './contract.mjs';

const unit = v => isNum(v) && v >= 0 && v <= 1;
const luma = ([r, g, b]) => 0.2126 * r + 0.7152 * g + 0.0722 * b;
const colorOk = c => Array.isArray(c) && c.length === 3 && c.every(unit);

/** 校验索引：许可审计 + 描述子范围；任何一条不过整张拒收。 */
export function validatePbrIndex(entries) {
  const audit = auditRecords(entries);
  const bad = [...audit.failures];
  (Array.isArray(entries) ? entries : []).forEach((e, i) => {
    if (e && e.kind !== 'pbr-asset') bad.push({ index: i, id: e.id ?? null, reasons: ['kind:index-accepts-pbr-asset-only'] });
    if (e && (typeof e.category !== 'string' || !e.category || !colorOk(e.meanColor) || !unit(e.hf))) bad.push({ index: i, id: e.id ?? null, reasons: ['descriptor:category-meanColor-hf-required'] });
  });
  return { passed: bad.length === 0, audited: audit.audited, failures: bad };
}

/** query: { category?, meanColor?: [r,g,b], hf?: 0..1 }；返回 Top-K（k 默认 5，上限 50）。 */
export function searchPbrIndex(entries, query = {}, k = 5) {
  const v = validatePbrIndex(entries);
  if (!v.passed) throw fail('pbr-index', `PBR 索引未通过四栏许可审计或描述子校验（${v.failures.length} 条），拒绝检索`, v);
  if (!Number.isInteger(k) || k < 1 || k > 50) throw fail('pbr-query', 'k 必须是 1..50 的整数');
  if (!query || typeof query !== 'object' || Array.isArray(query)) throw fail('pbr-query', 'query 必须是对象');
  if (query.category !== undefined && query.category !== null && typeof query.category !== 'string') throw fail('pbr-query', 'category 必须是字符串');
  if (query.meanColor !== undefined && !colorOk(query.meanColor)) throw fail('pbr-query', 'meanColor 必须是 [r,g,b]，各分量 0..1');
  if (query.hf !== undefined && !unit(query.hf)) throw fail('pbr-query', 'hf 必须在 0..1');
  const pool = query.category ? entries.filter(e => e.category === query.category) : entries;
  const score = e => {
    let d = 0;
    if (query.meanColor) d += query.meanColor.reduce((s, c, i) => s + (c - e.meanColor[i]) ** 2, 0) + 2 * (luma(query.meanColor) - luma(e.meanColor)) ** 2;
    if (query.hf !== undefined) d += 4 * (query.hf - e.hf) ** 2;
    return Math.sqrt(d);
  };
  return pool.map(e => ({ id: e.id, category: e.category, distance: Number(score(e).toFixed(6)) }))
    .sort((a, b) => a.distance - b.distance || (a.id < b.id ? -1 : 1)).slice(0, k);
}
