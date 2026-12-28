// 北冥引擎 · 确定性双语 BM25 检索引擎与硬约束分面过滤 + 零命中放宽提示。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import { tokenizeWithWeights } from './tokenizer.mjs';

export const VALID_NAMESPACES = Object.freeze(['card', 'recipe', 'asset', 'capability', 'prior', 'content']);
export const VALID_COST_BANDS = Object.freeze(['low', 'mid', 'high']);
export const VALID_GRADES = Object.freeze(['L1', 'L2']);
export const DEFAULT_IDF_CAP = 3.3;
export const DEFAULT_RANK_DECAY_BASE = 0.52;
export const DEFAULT_RANK_DECAY_START = 2;

/**
 * 判断两个词项的 Levenshtein 编辑距离是否严格等于 1（插入 / 删除 / 替换）。
 * 仅用于 didYouMean 建议，永不静默改写查询词。
 */
export function isEditDistanceOne(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a === b) return false;
  const la = a.length;
  const lb = b.length;
  if (Math.abs(la - lb) > 1) return false;
  if (la === lb) {
    let diffs = 0;
    for (let i = 0; i < la; i += 1) {
      if (a.charCodeAt(i) !== b.charCodeAt(i)) {
        diffs += 1;
        if (diffs > 1) return false;
      }
    }
    return diffs === 1;
  }
  const shorter = la < lb ? a : b;
  const longer = la < lb ? b : a;
  let i = 0;
  let j = 0;
  let skipped = false;
  while (i < shorter.length && j < longer.length) {
    if (shorter.charCodeAt(i) === longer.charCodeAt(j)) {
      i += 1;
      j += 1;
    } else {
      if (skipped) return false;
      skipped = true;
      j += 1;
    }
  }
  return true;
}

const GRADE_RANK = Object.freeze({ L1: 1, L2: 2 });
const NS_ORDER = Object.freeze({ capability: 0, recipe: 1, card: 2, asset: 3, prior: 4, content: 5 });

const FIELD_WEIGHTS = Object.freeze({
  id: 3.2,
  tags: 2.6,
  title: 2.4,
  intent: 1.9,
  appliesWhen: 1.4,
  body: 1.0,
});

// null-prototype + Object.hasOwn 查表，杜绝 'constructor'/'__proto__'/'toString' 经原型链命中
// Object.prototype 上的函数或对象（与 core/api/capabilities.mjs 的 BACKEND_ALIAS_NORM 同源）。
const BACKEND_ALIAS_NORM = Object.freeze(Object.assign(Object.create(null), {
  webgpu: 'beiming-webgpu',
  three: 'beiming-webgpu',
  'raster-tsl': 'beiming-webgpu',
  page: 'beiming-page',
  'legacy-page': 'beiming-page',
  r3d: 'beiming-r3d',
  'ext.r3d': 'beiming-r3d',
  pathtrace: 'beiming-pt',
  'ext.pt': 'beiming-pt',
  core: 'beiming-core-pt',
  'ext.vork': 'beiming-vork',
  vork: 'beiming-vork',
  blender: 'ext.blender',
}));

function toStringList(value) {
  if (value === undefined || value === null || value === '') return [];
  const raw = Array.isArray(value) ? value : [value];
  return raw.map((v) => String(v).trim()).filter(Boolean);
}

function normalizeBackends(values) {
  return toStringList(values).map((v) => {
    const key = v.toLowerCase();
    return Object.hasOwn(BACKEND_ALIAS_NORM, key) ? BACKEND_ALIAS_NORM[key] : v;
  });
}

function addFieldTokens(termMap, text, fieldWeight) {
  if (!text) return;
  const weighted = tokenizeWithWeights(text, { expandSynonyms: false });
  for (const [term, w] of weighted.entries()) {
    termMap.set(term, (termMap.get(term) ?? 0) + w * fieldWeight);
  }
}

function compileDocument(doc) {
  const tf = new Map();
  addFieldTokens(tf, doc.id, FIELD_WEIGHTS.id);
  addFieldTokens(tf, (doc.tags ?? []).join(' '), FIELD_WEIGHTS.tags);
  addFieldTokens(tf, doc.title, FIELD_WEIGHTS.title);
  addFieldTokens(tf, doc.summary ?? doc.intent ?? '', FIELD_WEIGHTS.intent);
  addFieldTokens(tf, (doc.appliesWhen ?? []).join(' '), FIELD_WEIGHTS.appliesWhen);
  addFieldTokens(tf, doc.body ?? '', FIELD_WEIGHTS.body);

  let length = 0;
  for (const v of tf.values()) length += v;

  return Object.freeze({
    doc,
    tf,
    length: Math.max(1, length),
    idLower: String(doc.id ?? '').toLowerCase(),
    titleLower: String(doc.title ?? '').toLowerCase(),
    tagSet: new Set((doc.tags ?? []).map((t) => String(t).trim().toLowerCase()).filter(Boolean)),
    backendSet: new Set(normalizeBackends(doc.backends)),
    gradeRank: GRADE_RANK[doc.grade] ?? 1,
  });
}

function matchesFacets(compiled, facets) {
  const { nsSet, backendList, costSet, minGradeRank } = facets;
  const { doc, backendSet, gradeRank } = compiled;
  if (nsSet && !nsSet.has(doc.ns)) return false;
  if (costSet && !costSet.has(doc.costBand)) return false;
  if (minGradeRank > 1 && gradeRank < minGradeRank) return false;
  if (backendList && backendList.length > 0 && backendSet.size > 0) {
    let ok = false;
    for (const b of backendList) {
      if (backendSet.has(b) || (typeof b === 'string' && b.startsWith('ext.') && backendSet.has('ext.<id>'))) {
        ok = true;
        break;
      }
    }
    if (!ok) return false;
  }
  return true;
}

function normalizeFacets(filters = {}) {
  // EXP-PR53-P2-2：先对 ns 去重，重复 ns 不得让空查询 totalMatches 虚高或产生重复命中。
  const nsList = [...new Set(toStringList(filters.ns))];
  const backendList = normalizeBackends(filters.backends ?? filters.backend);
  const costList = toStringList(filters.costBand);
  const minGrade = filters.minGrade ? String(filters.minGrade).toUpperCase() : 'L1';
  return {
    nsList,
    nsSet: nsList.length > 0 ? new Set(nsList) : null,
    backendList: backendList.length > 0 ? backendList : null,
    costList,
    costSet: costList.length > 0 ? new Set(costList) : null,
    minGrade,
    minGradeRank: GRADE_RANK[minGrade] ?? 1,
  };
}

/**
 * 构建确定性 BM25 索引。
 */
export function createBm25Index(
  documents = [],
  {
    k1 = 1.5,
    b = 0.75,
    idfCap = DEFAULT_IDF_CAP,
    rankDecayBase = DEFAULT_RANK_DECAY_BASE,
    rankDecayStart = DEFAULT_RANK_DECAY_START,
    enableDidYouMean = true,
  } = {},
) {
  const rows = documents.map(compileDocument);
  const totalDocs = rows.length;
  const df = new Map();
  const postings = new Map();
  const idIndex = new Map();
  const nsIndex = new Map();
  let sumLength = 0;

  for (let idx = 0; idx < totalDocs; idx += 1) {
    const row = rows[idx];
    sumLength += row.length;
    if (row.idLower && !idIndex.has(row.idLower)) idIndex.set(row.idLower, idx);
    let nsBucket = nsIndex.get(row.doc.ns);
    if (!nsBucket) {
      nsBucket = [];
      nsIndex.set(row.doc.ns, nsBucket);
    }
    nsBucket.push(idx);
    for (const [term, freq] of row.tf.entries()) {
      df.set(term, (df.get(term) ?? 0) + 1);
      let list = postings.get(term);
      if (!list) {
        list = [];
        postings.set(term, list);
      }
      list.push({ idx, tf: freq });
    }
  }
  const avgLen = totalDocs > 0 ? sumLength / totalDocs : 1;
  let lastQueryStats = {
    totalDocs,
    postingsVisited: 0,
    candidatesEvaluated: 0,
    fullRowScans: 0,
  };

  function idf(term) {
    const freq = df.get(term) ?? 0;
    if (freq === 0) return 0;
    const raw = Math.log(1 + (totalDocs - freq + 0.5) / (freq + 0.5));
    return Number.isFinite(idfCap) && idfCap > 0 ? Math.min(raw, idfCap) : raw;
  }

  function aggregateContribs(contribs) {
    const n = contribs.length;
    if (n === 0) return 0;
    if (n === 1) return contribs[0];
    if (rankDecayBase === 1 || n <= rankDecayStart) {
      let sum = 0;
      for (let i = 0; i < n; i += 1) sum += contribs[i];
      return sum;
    }
    contribs.sort((a, z) => z - a);
    let sum = 0;
    for (let i = 0; i < n; i += 1) {
      const k = i + 1;
      const decay = k > rankDecayStart ? rankDecayBase ** (k - rankDecayStart) : 1;
      sum += contribs[i] * decay;
    }
    return sum;
  }

  function buildDidYouMean(rawQuery) {
    if (!enableDidYouMean) return [];
    const trimmed = String(rawQuery ?? '').trim();
    if (!trimmed) return [];
    const primary = tokenizeWithWeights(trimmed, { expandSynonyms: false, includeBigrams: false });
    const suggestions = [];
    const seen = new Set();
    for (const tok of primary.keys()) {
      if (tok.length < 3 || postings.has(tok)) continue;
      const matches = [];
      for (const vocab of postings.keys()) {
        if (vocab.length >= 3 && isEditDistanceOne(tok, vocab)) {
          matches.push({ term: vocab, df: df.get(vocab) ?? 0 });
        }
      }
      matches.sort((a, z) => (z.df - a.df) || (a.term < z.term ? -1 : Number(a.term > z.term)));
      for (const m of matches.slice(0, 2)) {
        const key = `${tok}\0${m.term}`;
        if (seen.has(key)) continue;
        seen.add(key);
        suggestions.push({ token: tok, suggestion: m.term, editDistance: 1, df: m.df });
        if (suggestions.length >= 5) return suggestions;
      }
    }
    return suggestions;
  }

  function applyExactBoost(row, baseScore, rawLower) {
    let score = baseScore;
    if (rawLower.length >= 2) {
      if (row.idLower === rawLower) score += 12.0;
      else if (row.idLower.includes(rawLower)) score += 6.0;
      if (row.titleLower.includes(rawLower)) score += 3.5;
      if (row.tagSet.has(rawLower)) score += 4.5;
    }
    return score;
  }

  function runQuery(rawQuery, facets, { recordStats = false } = {}) {
    const trimmed = String(rawQuery ?? '').trim();
    const rawLower = trimmed.toLowerCase();
    const rawSlots = trimmed
      ? trimmed.replace(/([a-z0-9])([A-Z])/g, '$1 $2').split(/[\s\p{P}]+/u).filter(Boolean)
      : [];
    // 无空格中文短语拆为独立概念主词槽，避免单字直接命中吞掉同一短语内其他概念的跨语同义词。
    const conceptSlots = [];
    for (const slot of rawSlots) {
      if (/[\u4e00-\u9fff]/.test(slot)) {
        for (const pTerm of tokenizeWithWeights(slot, { expandSynonyms: false }).keys()) conceptSlots.push(pTerm);
      } else {
        conceptSlots.push(slot);
      }
    }
    const slotQueries = conceptSlots.map((slot) => tokenizeWithWeights(slot, { expandSynonyms: true })).filter((m) => m.size > 0);
    const hits = [];

    if (slotQueries.length === 0) {
      const idxs = facets.nsList.length > 0
        ? facets.nsList.flatMap((ns) => nsIndex.get(ns) ?? [])
        : null;
      const sourceCount = idxs ? idxs.length : totalDocs;
      for (let i = 0; i < sourceCount; i += 1) {
        const row = rows[idxs ? idxs[i] : i];
        if (!matchesFacets(row, facets)) continue;
        hits.push({ doc: row.doc, score: 0, gradeRank: row.gradeRank });
      }
      if (recordStats) {
        lastQueryStats = {
          totalDocs,
          postingsVisited: 0,
          candidatesEvaluated: sourceCount,
          fullRowScans: idxs ? 0 : 1,
        };
      }
    } else {
      const candidateContribs = new Map();
      const seenDirectByDoc = new Map();
      const seenSynByDoc = new Map();
      let postingsVisited = 0;

      for (let sIdx = 0; sIdx < slotQueries.length; sIdx += 1) {
        const slotWeights = slotQueries[sIdx];
        const slotDirectDocs = new Set();
        const slotSynBest = new Map();

        for (const [term, qWeight] of slotWeights.entries()) {
          const list = postings.get(term);
          if (!list) continue;
          const termIdf = idf(term);
          if (termIdf === 0) continue;
          const isDirect = qWeight >= 0.85;
          for (let i = 0; i < list.length; i += 1) {
            const { idx, tf: freq } = list[i];
            postingsVisited += 1;
            const row = rows[idx];
            const norm = freq + k1 * (1 - b + (b * row.length) / avgLen);
            const contrib = qWeight * termIdf * ((freq * (k1 + 1)) / norm);
            if (isDirect) {
              // 先记 slotDirectDocs 再跳过重复主词，防止重复词查询（如 `fog fog`）在后续词槽泄漏同义词回声。
              slotDirectDocs.add(idx);
              let seenTerms = seenDirectByDoc.get(idx);
              if (!seenTerms) {
                seenTerms = new Set();
                seenDirectByDoc.set(idx, seenTerms);
              }
              if (seenTerms.has(term)) continue;
              seenTerms.add(term);
              let arr = candidateContribs.get(idx);
              if (!arr) {
                arr = [];
                candidateContribs.set(idx, arr);
              }
              arr.push(contrib);
            } else {
              const prev = slotSynBest.get(idx);
              if (!prev || contrib > prev.contrib) slotSynBest.set(idx, { term, contrib });
            }
          }
        }
        // 同词槽若已直接命中，则不再叠加该词的同义词回声，防止单一泛词同义词扇出淹没精准多词召回；
        // 未直接命中时取该词槽最强 1 条同义词贡献（按文档去重），完整保留跨语召回。
        for (const [idx, bestSyn] of slotSynBest.entries()) {
          if (slotDirectDocs.has(idx)) continue;
          let seenSyn = seenSynByDoc.get(idx);
          if (!seenSyn) {
            seenSyn = new Set();
            seenSynByDoc.set(idx, seenSyn);
          }
          if (seenSyn.has(bestSyn.term)) continue;
          seenSyn.add(bestSyn.term);
          let arr = candidateContribs.get(idx);
          if (!arr) {
            arr = [];
            candidateContribs.set(idx, arr);
          }
          arr.push(bestSyn.contrib);
        }
      }
      if (rawLower.length >= 2) {
        const exactIdx = idIndex.get(rawLower);
        if (exactIdx !== undefined && !candidateContribs.has(exactIdx)) {
          candidateContribs.set(exactIdx, []);
        }
      }
      for (const [idx, contribs] of candidateContribs.entries()) {
        const row = rows[idx];
        if (!matchesFacets(row, facets)) continue;
        const baseScore = aggregateContribs(contribs);
        const score = applyExactBoost(row, baseScore, rawLower);
        if (score > 0) hits.push({ doc: row.doc, score, gradeRank: row.gradeRank });
      }
      if (recordStats) {
        lastQueryStats = {
          totalDocs,
          postingsVisited,
          candidatesEvaluated: candidateContribs.size,
          fullRowScans: 0,
        };
      }
    }

    hits.sort((a, z) => {
      if (z.score !== a.score) return z.score - a.score;
      if (z.gradeRank !== a.gradeRank) return z.gradeRank - a.gradeRank;
      const nsDiff = (NS_ORDER[a.doc.ns] ?? 9) - (NS_ORDER[z.doc.ns] ?? 9);
      if (nsDiff !== 0) return nsDiff;
      return a.doc.id < z.doc.id ? -1 : Number(a.doc.id > z.doc.id);
    });
    return hits;
  }

  function buildRelaxedHints(rawQuery, facets) {
    const hints = [];
    const checks = [
      { key: 'ns', active: facets.nsList.length > 0, value: facets.nsList.join(','), relaxed: { ...facets, nsList: [], nsSet: null } },
      { key: 'backends', active: Boolean(facets.backendList), value: (facets.backendList ?? []).join(','), relaxed: { ...facets, backendList: null } },
      { key: 'costBand', active: facets.costList.length > 0, value: facets.costList.join(','), relaxed: { ...facets, costList: [], costSet: null } },
      { key: 'minGrade', active: facets.minGradeRank > 1, value: facets.minGrade, relaxed: { ...facets, minGrade: 'L1', minGradeRank: 1 } },
    ];

    for (const item of checks) {
      if (!item.active) continue;
      const count = runQuery(rawQuery, item.relaxed).length;
      if (count > 0) {
        hints.push({
          filter: item.key,
          removedValue: item.value,
          wouldMatch: count,
          suggestion: `放宽 ${item.key}=${item.value} 后可命中 ${count} 条`,
        });
      }
    }

    const noFacets = { nsList: [], nsSet: null, backendList: null, costList: [], costSet: null, minGrade: 'L1', minGradeRank: 1 };
    const hasAnyFacet = checks.some((c) => c.active);
    if (hints.length === 0 && hasAnyFacet) {
      const noFacetHits = runQuery(rawQuery, noFacets).length;
      if (noFacetHits > 0) {
        hints.push({
          filter: 'facets',
          removedValue: 'all',
          wouldMatch: noFacetHits,
          suggestion: `清空全部分面过滤条件后可命中 ${noFacetHits} 条`,
        });
      }
    }

    const trimmed = String(rawQuery ?? '').trim();
    if (hints.length === 0 && trimmed) {
      const facetsOnlyCount = runQuery('', facets).length;
      hints.push({
        filter: 'query',
        removedValue: trimmed,
        wouldMatch: facetsOnlyCount > 0 ? facetsOnlyCount : totalDocs,
        suggestion: facetsOnlyCount > 0
          ? `未找到与 "${trimmed}" 匹配的词项；可改用领域词（如 fog/ink/camera/audio/for3d/recipe）或浏览当前分面下 ${facetsOnlyCount} 条候选`
          : `未找到与 "${trimmed}" 匹配的条目；可清空筛选后在 ${totalDocs} 条能力/配方/卡项中检索`,
      });
    }

    if (hints.length === 0) {
      hints.push({
        filter: 'facets',
        removedValue: 'all',
        wouldMatch: totalDocs,
        suggestion: `当前条件无命中，可清空条件查看全部 ${totalDocs} 条索引项`,
      });
    }

    return hints.slice(0, 4);
  }

  function search(query = '', filters = {}) {
    const facets = normalizeFacets(filters);
    const limit = Number.isInteger(filters.limit) && filters.limit > 0 ? Math.min(filters.limit, 24) : 8;
    const matched = runQuery(query, facets, { recordStats: true });
    const relaxedHints = matched.length === 0 ? buildRelaxedHints(query, facets) : [];
    const didYouMean = buildDidYouMean(query);
    return {
      totalMatches: matched.length,
      hits: matched.slice(0, limit),
      relaxedHints,
      didYouMean,
    };
  }

  return Object.freeze({
    size: totalDocs,
    postingTerms: postings.size,
    getIdf: (term) => idf(String(term ?? '').toLowerCase()),
    getLastQueryStats: () => ({ ...lastQueryStats }),
    search,
  });
}
