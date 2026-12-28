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
export { CONTENT_NAMESPACE, CONTENT_PACKAGE, PACK_KINDS, createContentPackProvider, inspectContentPack } from './content-provider.mjs';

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

/** 按 JSON.stringify 后的表示度量 token：key 与字符串值都必须计入引号与转义字符。 */
function jsonTokens(value) {
  return estimateTokens(JSON.stringify(value));
}

/**
 * 按 JSON 转义后的表示二分截断字符串，保证 estimateTokens(JSON.stringify(out)) <= maxTokens。
 * 通过 Array.from 按码点切片，绝不劈裂 UTF-16 代理对。
 */
function fitStringToJsonTokens(value, maxTokens) {
  const text = String(value ?? '');
  if (jsonTokens(text) <= maxTokens) return text;
  const suffix = '…';
  const chars = Array.from(text);
  if (estimateTokens(JSON.stringify(suffix)) >= maxTokens) return '';
  let lo = 0;
  let hi = chars.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    const candidate = chars.slice(0, mid).join('') + suffix;
    if (jsonTokens(candidate) <= maxTokens) lo = mid;
    else hi = mid - 1;
  }
  return lo > 0 ? chars.slice(0, lo).join('') + suffix : '';
}

/** 将字符串值截断到能装入 { ...kept, [key]: fitted } 的 JSON 预算内；放不下返回 null。 */
function fitStringIntoObject(kept, key, value, maxTokens) {
  const text = String(value ?? '');
  if (jsonTokens({ ...kept, [key]: text }) <= maxTokens) return text;
  const suffix = '…';
  const chars = Array.from(text);
  if (jsonTokens({ ...kept, [key]: suffix }) > maxTokens) return null;
  let lo = 0;
  let hi = chars.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    const candidate = { ...kept, [key]: chars.slice(0, mid).join('') + suffix };
    if (jsonTokens(candidate) <= maxTokens) lo = mid;
    else hi = mid - 1;
  }
  return lo > 0 ? chars.slice(0, lo).join('') + suffix : null;
}

export function fitSliceToTokens(value, maxTokens = L2_SLICE_TOKEN_LIMIT - 40) {
  if (jsonTokens(value) <= maxTokens) return value;
  if (typeof value === 'string') return fitStringToJsonTokens(value, maxTokens);
  // 预留给 `_truncated` 标记的 token 余量，保证即使追加截断标记也不超硬预算。
  const MARKER_TOKEN_MARGIN = 24;
  if (Array.isArray(value)) {
    const kept = [];
    const budget = Math.max(0, maxTokens - MARKER_TOKEN_MARGIN);
    for (const item of value) {
      if (jsonTokens([...kept, item]) <= budget) {
        kept.push(item);
        continue;
      }
      // 尝试截断当前项后纳入；仍放不下则停止继续收集。
      const room = Math.max(0, budget - jsonTokens(kept) - estimateTokens(JSON.stringify(null)));
      const fitted = fitSliceToTokens(item, room);
      if (jsonTokens([...kept, fitted]) <= budget) kept.push(fitted);
      break;
    }
    // 截断标记只在预算容纳时追加，确保不突破调用方给定的硬上限。
    const marker = { _truncated: true, omitted: value.length - kept.length };
    if (kept.length < value.length && jsonTokens([...kept, marker]) <= maxTokens) kept.push(marker);
    return kept;
  }
  if (value && typeof value === 'object') {
    const kept = {};
    const budget = Math.max(0, maxTokens - MARKER_TOKEN_MARGIN);
    let omitted = 0;
    for (const [k, v] of Object.entries(value)) {
      const candidate = { ...kept, [k]: v };
      if (jsonTokens(candidate) <= budget) {
        kept[k] = v;
        continue;
      }
      let fitted = null;
      if (typeof v === 'string') {
        fitted = fitStringIntoObject(kept, k, v, budget);
      } else if (Array.isArray(v) || (v && typeof v === 'object')) {
        const room = Math.max(0, budget - jsonTokens({ ...kept, [k]: null }));
        const trimmed = fitSliceToTokens(v, room);
        fitted = jsonTokens({ ...kept, [k]: trimmed }) <= budget ? trimmed : null;
      }
      if (fitted !== null && jsonTokens({ ...kept, [k]: fitted }) <= budget) {
        kept[k] = fitted;
      } else {
        omitted += 1;
      }
    }
    if (omitted > 0 && jsonTokens({ ...kept, _truncated: omitted }) <= maxTokens) kept._truncated = omitted;
    return kept;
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
        ...(compiled.providerErrors.length > 0
          ? { providerErrors: compiled.providerErrors.map((e) => ({ providerId: e.providerId, error: e.error })) }
          : {}),
      },
    };
    if (estimateTokens(JSON.stringify(out)) >= L0_ROUTER_TOKEN_LIMIT) {
      delete out.nextStep;
    }
    return out;
  }

  function fitDidYouMean(rawSuggestions, totalMatches, relaxedHints) {
    const fitted = [];
    for (const s of rawSuggestions ?? []) {
      const next = [...fitted, s];
      if (estimateTokens(JSON.stringify(next)) > 120) continue;
      const probe = { totalMatches, items: [], relaxedHints, didYouMean: next, tokenEstimate: 9999 };
      if (estimateTokens(JSON.stringify(probe)) >= L1_SEARCH_TOKEN_LIMIT - 200) break;
      fitted.push(s);
    }
    return fitted;
  }

  function search(query = '', filters = {}) {
    const raw = bm25.search(query, filters);
    const relaxedHints = raw.relaxedHints;
    const didYouMean = fitDidYouMean(raw.didYouMean, raw.totalMatches, relaxedHints);
    const items = [];

    for (const hit of raw.hits) {
      let item = formatL1Item(hit.doc);
      const probe = { totalMatches: raw.totalMatches, items: [...items, item], relaxedHints, didYouMean, tokenEstimate: 9999 };
      if (estimateTokens(JSON.stringify(probe)) < L1_SEARCH_TOKEN_LIMIT) {
        items.push(item);
        continue;
      }
      if (items.length === 0) {
        item = { ...item, notWhen: [], summary: truncateToTokens(item.summary, 45) };
        const minimalProbe = { totalMatches: raw.totalMatches, items: [item], relaxedHints, didYouMean, tokenEstimate: 9999 };
        if (estimateTokens(JSON.stringify(minimalProbe)) < L1_SEARCH_TOKEN_LIMIT) items.push(item);
      }
      break;
    }

    const response = {
      totalMatches: raw.totalMatches,
      items,
      relaxedHints,
      didYouMean,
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
      summary: entry.summary,
      tags: [...(entry.tags ?? [])],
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
      providerErrors: compiled.providerErrors.map((e) => ({ providerId: e.providerId, error: e.error })),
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
