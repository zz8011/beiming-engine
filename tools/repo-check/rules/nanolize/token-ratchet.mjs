// nanolize.token-loc-ratchet：受保护核心目录 Token/LOC 单调棘轮基线（只减不增，新增核心文件零豁免，fail-closed）。
// 统计口径：先统一 BOM 与 CRLF→LF（跨平台确定）；LOC = 换行行数（末尾单个换行不计）；Token = acorn tokenizer 词法 Token 数。
// 允许变小，但变小必须同步下调基线锁死战果；超过基线、未登记的新核心文件、过期基线条目、语法错误一律报错。
import fs from 'node:fs';
import { collectFiles, loadAcorn, normalizeSource, countLoc, countTokens, findDuplicateJsonKey, isValidRelKey } from './_lib.mjs';

export const RULE_ID = 'nanolize.token-loc-ratchet';
export const BASELINE_FILE = 'tests/governance/nanolize-token-ratchet-baseline.json';
export const PROTECTED_ROOTS = Object.freeze(['core', 'packages/audio']);
const TEST_FILE_RE = /\.test\.(?:mjs|cjs|js)$/;
const BENCH_PATH_RE = /(?:^|\/)__bench__(?:\/|$)/;
export const isTrackedCoreSource = (rel) => !TEST_FILE_RE.test(rel) && !BENCH_PATH_RE.test(rel);

export function parseBaseline(raw) {
  let parsed;
  try { parsed = JSON.parse(raw); } catch (err) { return { ok: false, error: `无法解析棘轮基线 ${BASELINE_FILE}：${err?.message ?? err}` }; }
  const dup = findDuplicateJsonKey(raw);
  if (dup !== null) return { ok: false, error: `${BASELINE_FILE} 存在重复 JSON 键：${dup}` };
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || parsed.schemaVersion !== 1 || parsed.rule !== RULE_ID) {
    return { ok: false, error: `${BASELINE_FILE} 结构非法：需为 schemaVersion=1、rule="${RULE_ID}"` };
  }
  if (!parsed.files || typeof parsed.files !== 'object' || Array.isArray(parsed.files)) return { ok: false, error: `${BASELINE_FILE} 缺少 files 对象` };
  const files = {};
  for (const [rel, v] of Object.entries(parsed.files)) {
    if (!isValidRelKey(rel)) return { ok: false, error: `${BASELINE_FILE} 含非法路径键：${JSON.stringify(rel)}` };
    if (!v || typeof v !== 'object' || !Number.isSafeInteger(v.loc) || !Number.isSafeInteger(v.tokens) || v.loc <= 0 || v.tokens <= 0) {
      return { ok: false, error: `${BASELINE_FILE} 中 ${rel} 的 loc / tokens 必须为正整数` };
    }
    files[rel] = { loc: v.loc, tokens: v.tokens };
  }
  return { ok: true, files };
}

/** 统计一组文件的 LOC 与 Token；语法错误返回 { ok:false, error }。 */
export function measureFiles(files, acornMod) {
  const out = {};
  for (const { rel, source } of files) {
    const normalized = normalizeSource(source);
    if (!normalized.trim()) { out[rel] = { loc: 0, tokens: 0 }; continue; }
    let tokens;
    try {
      // tokenizer 对部分语法错误不抛错：先经完整 parser 做语法校验（.js 允许回退 script 模式），再计词法 Token。
      const firstType = rel.endsWith('.cjs') ? 'script' : 'module';
      try { acornMod.parse(normalized, { ecmaVersion: 'latest', sourceType: firstType, allowHashBang: true }); } catch (err) {
        if (firstType !== 'module') throw err;
        acornMod.parse(normalized, { ecmaVersion: 'latest', sourceType: 'script', allowHashBang: true });
      }
      tokens = countTokens(normalized, acornMod);
    } catch (err) {
      return { ok: false, error: { rel, line: err?.loc?.line ?? 1, message: err?.message ?? String(err) } };
    }
    out[rel] = { loc: countLoc(normalized), tokens };
  }
  return { ok: true, files: out };
}

/** 纯分析器：files 为受保护核心源文件 [{ rel, source }]（不含测试与 __bench__）。 */
export function analyzeRatchet({ files, baseline, acornMod }) {
  const findings = [];
  const add = (code, file, message, extra = {}) => findings.push({ level: 'error', code, file, ...extra, message: `[${code}] ${message}` });
  if (!files.length) return { findings: [{ level: 'error', code: 'ratchet.zero-samples', file: null, message: '[ratchet.zero-samples] 受保护核心目录没有扫描到任何源文件（0 样本防护）' }], stats: { files: 0, loc: 0, tokens: 0, baseLoc: 0, baseTokens: 0 } };
  const measured = measureFiles(files, acornMod);
  if (!measured.ok) {
    add('ratchet.parse-error', measured.error.rel, `AST 词法解析失败（fail-closed）：${measured.error.message}`, { line: measured.error.line });
    return { findings, stats: { files: files.length, loc: 0, tokens: 0, baseLoc: 0, baseTokens: 0 } };
  }
  const base = baseline.files ?? {};
  const seen = new Set();
  let loc = 0; let tokens = 0; let baseLoc = 0; let baseTokens = 0;
  for (const rel of Object.keys(measured.files).sort()) {
    const cur = measured.files[rel];
    seen.add(rel);
    if (!Object.hasOwn(base, rel)) {
      add('ratchet.new-core-file', rel, `受保护核心目录新增了未登记基线的文件 ${rel}（LOC ${cur.loc}、Token ${cur.tokens}；新增核心文件零豁免，需显式登记基线并评审）`);
      continue;
    }
    const cap = base[rel];
    loc += cur.loc; tokens += cur.tokens; baseLoc += cap.loc; baseTokens += cap.tokens;
    if (cur.loc > cap.loc) add('ratchet.loc-over', rel, `LOC 超过棘轮基线：当前 ${cur.loc} > 基线 ${cap.loc}`, { hint: '精简或拆分；确需增长须评审后同步更新基线' });
    if (cur.tokens > cap.tokens) add('ratchet.token-over', rel, `Token 数超过棘轮基线：当前 ${cur.tokens} > 基线 ${cap.tokens}`, { hint: '精简逻辑；确需增长须评审后同步更新基线' });
    if (cur.loc < cap.loc || cur.tokens < cap.tokens) add('ratchet.baseline-stale', BASELINE_FILE, `${rel} 已收缩（LOC ${cur.loc}/${cap.loc}，Token ${cur.tokens}/${cap.tokens}），请同步下调基线锁死战果`);
  }
  for (const rel of Object.keys(base).sort()) {
    if (seen.has(rel)) continue;
    add('ratchet.baseline-stale', BASELINE_FILE, `基线条目 ${rel} 已不存在或不再受保护，请同步移出基线`);
    baseLoc += base[rel].loc; baseTokens += base[rel].tokens;
  }
  if (!findings.some((f) => f.level === 'error')) {
    findings.push({ level: 'info', message: `Token/LOC 棘轮：受保护核心源文件 ${files.length} 个，LOC 合计 ${loc}（基线 ${baseLoc}），Token 合计 ${tokens}（基线 ${baseTokens}），0 新增 / 0 超线 / 0 过期` });
  }
  return { findings, stats: { files: files.length, loc, tokens, baseLoc, baseTokens } };
}

export default {
  id: RULE_ID,
  title: '核心目录 Token/LOC 单调棘轮基线：超线或新增未登记核心文件必红（只减不增，fail-closed）',
  async run(ctx) {
    let acornMod;
    try { acornMod = await loadAcorn(); } catch (err) {
      return [{ level: 'error', file: null, message: `无法加载 acorn 解析器（fail-closed）：${err?.message ?? err}` }];
    }
    let raw;
    try { raw = typeof ctx.read === 'function' ? ctx.read(BASELINE_FILE) : fs.readFileSync(ctx.abs(BASELINE_FILE), 'utf8'); } catch (err) {
      return [{ level: 'error', file: BASELINE_FILE, message: `缺少或无法读取棘轮基线 ${BASELINE_FILE}：${err?.message ?? err}` }];
    }
    const baseline = parseBaseline(raw);
    if (!baseline.ok) return [{ level: 'error', file: BASELINE_FILE, message: baseline.error, hint: `修正 ${BASELINE_FILE}` }];
    const { files, findings: ioFindings } = collectFiles(ctx.root, PROTECTED_ROOTS);
    const ioErrors = ioFindings.filter((f) => !f.info);
    if (ioErrors.length) return ioErrors.map((f) => ({ level: 'error', file: f.file, message: `[${f.code}] ${f.message}` }));
    if (files.length === 0) return [{ level: 'error', file: null, message: '受保护核心目录没有扫描到任何 JS 文件（0 样本防护）' }];
    const scoped = files.filter((f) => isTrackedCoreSource(f.rel));
    const { findings } = analyzeRatchet({ files: scoped, baseline, acornMod });
    const out = findings.map((f) => ({ level: f.level, file: f.file, line: f.line, message: f.message, hint: f.hint }));
    for (const i of ioFindings.filter((f) => f.info)) out.push({ level: 'info', file: i.file, message: i.message });
    return out;
  },
};
