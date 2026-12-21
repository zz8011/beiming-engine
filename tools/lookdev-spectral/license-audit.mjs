// CC0-1.0 四栏许可 Fail-Closed 审计：每条 PBR 资产 / 工具记录必须四栏齐全且全部落在白名单内；
// 任一栏缺失、未知、命中显式黑名单、带地域限制都拒收。黑名单只负责给出明确原因，真正的安全由白名单兜底。
export const FIELDS = Object.freeze(['code_license', 'asset_or_weights_license', 'dep_model_licenses', 'geo_restrictions']);
export const BLOCKLIST = Object.freeze([
  'ubisoft-chord', 'nvdiffrast', 'ic-light', 'supermat', 'materialanything', 'blendluxcore', 'gatling',
  'research-only', 'non-commercial', 'gpl-3.0', 'agpl',
]);

const OSS = new Set(['mit', 'apache-2.0', 'bsd-3-clause']);
const UNKNOWN = new Set(['', 'unknown', 'n/a', 'na', 'tbd', 'null', 'undefined', '?', '-']);
// 记录里的写法千差万别（Non-Commercial / noncommercial），统一成连字符分词后按整词匹配，避免 "specific light" 误撞 ic-light
const words = s => `-${String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')}-`;
const BLOCK_WORDS = [...BLOCKLIST, 'noncommercial', 'researchonly', 'chord'].map(words);
const blocked = text => { const w = words(text); return BLOCK_WORDS.find(b => w.includes(b)); };

const list = v => (Array.isArray(v) ? v : [v]);
const strings = v => list(v).every(x => typeof x === 'string');

/** 单条记录的拒收原因；空数组才算通过。 */
export function auditRecord(rec) {
  if (!rec || typeof rec !== 'object' || Array.isArray(rec)) return ['record:not-an-object'];
  const why = [];
  const kind = rec.kind;
  if (kind !== 'pbr-asset' && kind !== 'tool') why.push('kind:must-be-pbr-asset-or-tool');
  if (typeof rec.id !== 'string' || !rec.id.trim()) why.push('id:missing');
  for (const f of FIELDS) {
    const v = rec[f];
    if (v === undefined || v === null || (Array.isArray(v) && !v.length) || !strings(v) || list(v).some(x => UNKNOWN.has(x.trim().toLowerCase()))) why.push(`${f}:missing-or-unknown`);
  }
  if (why.length) return why;
  const lic = f => list(rec[f]).map(x => x.trim().toLowerCase());
  const scanned = [rec.id, rec.name ?? '', ...FIELDS.flatMap(f => list(rec[f]))];
  for (const text of scanned) { const hit = blocked(text); if (hit) why.push(`blocklist:${hit.slice(1, -1)}`); }
  const okLic = (f, allowed, allowNone) => lic(f).every(x => allowed.has(x) || (allowNone && x === 'none'));
  const assetOk = kind === 'pbr-asset' ? lic('asset_or_weights_license').every(x => x === 'cc0-1.0') : okLic('asset_or_weights_license', new Set([...OSS, 'cc0-1.0']), true);
  // 工具的代码许可只认开源工具白名单；CC0 是资产 / 数据的许可，不能当工具代码许可放行
  if (!okLic('code_license', kind === 'tool' ? OSS : new Set([...OSS, 'cc0-1.0']))) why.push('code_license:not-allowlisted');
  if (!assetOk) why.push('asset_or_weights_license:not-allowlisted');
  if (!okLic('dep_model_licenses', new Set([...OSS, 'cc0-1.0']), true)) why.push('dep_model_licenses:not-allowlisted');
  if (!lic('geo_restrictions').every(x => x === 'none')) why.push('geo_restrictions:restricted');
  return why;
}

/** 审计一批记录；0 条记录直接判不通过（空样本不能当作"全部通过"）。 */
export function auditRecords(records) {
  const rows = Array.isArray(records) ? records : [];
  const failures = [];
  rows.forEach((rec, i) => { const reasons = auditRecord(rec); if (reasons.length) failures.push({ index: i, id: rec?.id ?? null, reasons }); });
  if (!rows.length) failures.push({ index: -1, id: null, reasons: ['records:empty'] });
  return { passed: failures.length === 0, audited: rows.length, failures };
}
