// 北冥引擎 · 三层编译索引统一门面（L0 Router < 1,500 tok / L1 Search < 1,200 tok / L2 Get < 1,500 tok/slice）。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import { buildCapabilitiesRouter } from '../capabilities.mjs';
import { createBm25Index, VALID_NAMESPACES } from './bm25.mjs';
import { compileIndexSources } from './compiler.mjs';
import { estimateTokens, truncateToTokens } from './tokenizer.mjs';

export { estimateTokens, tokenize, truncateToTokens } from './tokenizer.mjs';
export { createBm25Index, VALID_NAMESPACES, VALID_COST_BANDS, VALID_GRADES } from './bm25.mjs';
export { BUILTIN_RECIPES, BUILTIN_ASSETS, BUILTIN_PRIORS, loadCardsFromRoot } from './compiler.mjs';

export const L0_ROUTER_TOKEN_LIMIT = 1500;
export const L1_SEARCH_TOKEN_LIMIT = 1200;
export const L1_ITEM_SUMMARY_TOKEN_LIMIT = 90;
export const L2_SLICE_TOKEN_LIMIT = 1500;

const VALID_SECTIONS = Object.freeze(['params', 'blueprint', 'pitfalls', 'examples']);

function formatL1Item(doc) {
  return {
    id: doc.id,
    ns: doc.ns,
    title: truncateToTokens(doc.title, 40),
    summary: truncateToTokens(doc.summary, L1_ITEM_SUMMARY_TOKEN_LIMIT),
    backends: [...(doc.backends ?? [])].slice(0, 7),
    grade: doc.grade,
    costBand: doc.costBand,
    notWhen: (doc.notWhen ?? []).slice(0, 3).map((n) => truncateToTokens(n, 32)),
  };
}

const serializedTokens = (value) => estimateTokens(JSON.stringify(value));

/** 按 JSON 序列化后的 UTF-8 预算二分截断字符串，计入引号与反斜杠转义开销。 */
function truncateStringForJsonBudget(value, maxTokens) {
  const text = String(value ?? '');
  if (!Number.isFinite(maxTokens) || maxTokens <= 0) return '';
  if (serializedTokens(text) <= maxTokens) return text;
  const suffix = '…';
  if (serializedTokens(suffix) >= maxTokens) return '';
  const chars = Array.from(text);
  let lo = 0;
  let hi = chars.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (serializedTokens(`${chars.slice(0, mid).join('')}${suffix}`) <= maxTokens) lo = mid;
    else hi = mid - 1;
  }
  return lo > 0 ? `${chars.slice(0, lo).join('')}${suffix}` : '';
}

function fitSliceToTokens(value, maxTokens = L2_SLICE_TOKEN_LIMIT - 40) {
  if (serializedTokens(value) <= maxTokens) return value;
  if (typeof value === 'string') return truncateStringForJsonBudget(value, maxTokens);
  if (Array.isArray(value)) {
    const kept = [];
    for (const item of value) {
      const next = [...kept, item];
      if (serializedTokens(next) <= maxTokens - 12) kept.push(item);
      else break;
    }
    const omitted = value.length - kept.length;
    if (omitted === 0) return kept;
    let out = [...kept, { _truncated: true, omitted }];
    if (serializedTokens(out) > maxTokens) out = [...kept, { _truncated: true }];
    while (serializedTokens(out) > maxTokens && kept.length > 0) {
      kept.pop();
      out = [...kept, { _truncated: true, omitted: value.length - kept.length }];
      if (serializedTokens(out) > maxTokens) out = [...kept, { _truncated: true }];
    }
    return serializedTokens(out) <= maxTokens ? out : { _truncated: true, omitted: value.length };
  }
  if (value && typeof value === 'object') {
    const kept = {};
    let omitted = 0;
    for (const [k, v] of Object.entries(value)) {
      const candidate = { ...kept, [k]: v };
      if (serializedTokens(candidate) <= maxTokens - 20) {
        kept[k] = v;
      } else if (typeof v === 'string') {
        const room = maxTokens - serializedTokens(kept) - estimateTokens(JSON.stringify(k)) - 24;
        if (room > 8) kept[k] = truncateStringForJsonBudget(v, room);
        else omitted += 1;
      } else if (Array.isArray(v)) {
        const room = maxTokens - serializedTokens(kept) - estimateTokens(JSON.stringify(k)) - 24;
        if (room > 16) kept[k] = fitSliceToTokens(v, room);
        else omitted += 1;
      } else {
        omitted += 1;
      }
    }
    if (omitted > 0) kept._truncated = omitted;
    // 硬校验：序列化后仍超预算时逐键回退到最小安全表示。
    while (serializedTokens(kept) > maxTokens && Object.keys(kept).length > 1) {
      const keys = Object.keys(kept);
      if (keys[keys.length - 1] === '_truncated') delete kept._truncated;
      else delete kept[keys[keys.length - 1]];
      omitted += 1;
      kept._truncated = omitted;
    }
    return serializedTokens(kept) <= maxTokens ? kept : { _truncated: true, omitted: omitted + 1 };
  }
  return value;
}

function parseRequestedSections(sections) {
  if (!sections) return [...VALID_SECTIONS];
  const raw = Array.isArray(sections) ? sections : String(sections).split(',');
  const cleaned = raw.map((s) => String(s).trim()).filter((s) => VALID_SECTIONS.includes(s));
  return cleaned.length > 0 ? [...new Set(cleaned)] : [...VALID_SECTIONS];
}

/**
 * 构建三层编译索引实例：
 * - router(): L0 路由清单（< 1,500 tok）
 * - search(query, filters): L1 双语 BM25 + 硬约束分面检索（< 1,200 tok，0 命中必带 relaxedHints[]）
 * - get(id, { sections }): L2 按节渐进披露（每节切片 < 1,500 tok）
 * - ready(): 等待异步 PackProvider 完成加载并重建索引
 */
export function createCompiledIndex(options = {}) {
  const compiled = compileIndexSources(options);
  let excludedL0Count = compiled.excludedL0Count;
  let bm25 = createBm25Index([...compiled.byId.values()]);
  let readyPromise = null;

  function rebuildBm25() {
    bm25 = createBm25Index([...compiled.byId.values()]);
  }

  async function ready() {
    if (readyPromise) return readyPromise;
    readyPromise = (async () => {
      if (compiled.pendingProviders.length === 0) return api;
      const settled = await Promise.allSettled(
        compiled.pendingProviders.map(async ({ providerId, promise }) => ({
          providerId,
          result: await promise,
        })),
      );
      let changed = false;
      for (const item of settled) {
        if (item.status !== 'fulfilled') continue;
        const { added, droppedL0 } = compiled.ingestBatch(item.value.result, item.value.providerId);
        excludedL0Count += droppedL0;
        if (added > 0) changed = true;
      }
      compiled.pendingProviders.length = 0;
      if (changed) rebuildBm25();
      return api;
    })();
    return readyPromise;
  }

  function countsByNamespace() {
    const counts = Object.fromEntries(VALID_NAMESPACES.map((ns) => [ns, 0]));
    for (const doc of compiled.byId.values()) {
      if (Object.hasOwn(counts, doc.ns)) counts[doc.ns] += 1;
    }
    return counts;
  }

  function router() {
    const capRouter = buildCapabilitiesRouter(compiled.capabilities);
    const out = {
      ...capRouter,
      index: {
        totalEntries: compiled.byId.size,
        byNamespace: countsByNamespace(),
        packProviders: compiled.providerIds,
      },
    };
    if (estimateTokens(JSON.stringify(out)) >= L0_ROUTER_TOKEN_LIMIT) {
      delete out.nextStep;
    }
    return out;
  }

  function search(query = '', filters = {}) {
    const raw = bm25.search(query, filters);
    const relaxedHints = raw.relaxedHints;
    const items = [];

    for (const hit of raw.hits) {
      let item = formatL1Item(hit.doc);
      const probe = { totalMatches: raw.totalMatches, items: [...items, item], relaxedHints, tokenEstimate: 9999 };
      if (estimateTokens(JSON.stringify(probe)) < L1_SEARCH_TOKEN_LIMIT) {
        items.push(item);
        continue;
      }
      if (items.length === 0) {
        item = { ...item, notWhen: [], summary: truncateToTokens(item.summary, 45) };
        const minimalProbe = { totalMatches: raw.totalMatches, items: [item], relaxedHints, tokenEstimate: 9999 };
        if (estimateTokens(JSON.stringify(minimalProbe)) < L1_SEARCH_TOKEN_LIMIT) items.push(item);
      }
      break;
    }

    const response = {
      totalMatches: raw.totalMatches,
      items,
      relaxedHints,
      tokenEstimate: 0,
    };
    const settleTokens = () => {
      for (let i = 0; i < 3; i += 1) {
        const next = estimateTokens(JSON.stringify(response));
        if (next === response.tokenEstimate) break;
        response.tokenEstimate = next;
      }
    };
    settleTokens();
    if (response.tokenEstimate >= L1_SEARCH_TOKEN_LIMIT && response.items.length > 1) {
      while (response.items.length > 1 && response.tokenEstimate >= L1_SEARCH_TOKEN_LIMIT) {
        response.items.pop();
        settleTokens();
      }
    }
    return response;
  }

  function resolveEntry(id) {
    if (typeof id !== 'string' || !id.trim()) return null;
    const key = id.trim();
    if (compiled.byId.has(key)) return compiled.byId.get(key);
    if (key.startsWith('card:') && compiled.byId.has(key.slice(5))) return compiled.byId.get(key.slice(5));
    if (compiled.byId.has(`card:${key}`)) return compiled.byId.get(`card:${key}`);
    return null;
  }

  function get(id, { sections } = {}) {
    const entry = resolveEntry(id);
    if (!entry) return null;
    const requested = parseRequestedSections(sections);
    const outSections = {};
    const sliceTokens = {};
    for (const sec of requested) {
      const rawSlice = entry.sections?.[sec] ?? {};
      const fitted = fitSliceToTokens(rawSlice, L2_SLICE_TOKEN_LIMIT - 40);
      outSections[sec] = fitted;
      sliceTokens[sec] = estimateTokens(JSON.stringify(fitted));
    }
    return {
      id: entry.id,
      ns: entry.ns,
      title: entry.title,
      grade: entry.grade,
      costBand: entry.costBand,
      backends: [...entry.backends],
      sections: outSections,
      sliceTokens,
    };
  }

  function stats() {
    return {
      totalEntries: compiled.byId.size,
      byNamespace: countsByNamespace(),
      excludedL0Count,
      packProviders: [...compiled.providerIds],
    };
  }

  const api = Object.freeze({
    router,
    search,
    get,
    ready,
    stats,
    capabilities: compiled.capabilities,
  });
  return api;
}

/** 异步便捷入口：构建索引并自动等待所有异步 PackProvider 就绪。 */
export async function createCompiledIndexAsync(options = {}) {
  const idx = createCompiledIndex(options);
  return idx.ready();
}
