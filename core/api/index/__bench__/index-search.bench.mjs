// 北冥引擎 · 1k 切片双语 BM25 索引微基准（真实 Proxy 计数：fullCopies === 0, fullEnumerations === 0 + Token 上限 + 1ms Event Loop Lag）。
// SPDX-License-Identifier: MIT

import assert from 'node:assert/strict';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import {
  L1_SEARCH_TOKEN_LIMIT,
  L2_SLICE_TOKEN_LIMIT,
  createBm25Index,
  createCompiledIndex,
} from '../index.mjs';

const CLUSTERS = Object.freeze([
  { id: 'fog', zh: '高度雾 层次雾气', en: 'height fog atmospheric mist', backend: 'beiming-webgpu' },
  { id: 'ink', zh: '水墨 墨线 勾边', en: 'ink outline cel contour', backend: 'beiming-webgpu' },
  { id: 'cam', zh: '样条运镜 轨道相机', en: 'spline camera orbit dolly', backend: 'beiming-webgpu' },
  { id: 'pt', zh: '路径追踪 金属反射', en: 'pathtrace metallic cycles', backend: 'beiming-pt' },
  { id: 'sfx', zh: '节拍 拟音 鼓点', en: 'beat foley drums loudness', backend: 'beiming-webgpu' },
  { id: 'bloom', zh: '泛光 辉光 冲击波', en: 'bloom shockwave lens', backend: 'beiming-vork' },
  { id: 'cad', zh: '硬表面 道具 拓扑', en: 'forma cad prop mesh', backend: 'ext.blender' },
  { id: 'grade', zh: '调色 色管 曝光', en: 'color grade agx exposure', backend: 'beiming-raea' },
  { id: 'title', zh: '片头 字幕 排版', en: 'kinetic title typography', backend: 'beiming-page' },
  { id: 'water', zh: '水面 涟漪 倒影', en: 'water ripple reflection', backend: 'beiming-webgpu' },
  { id: 'cloth', zh: '布料 飘带 褶皱', en: 'cloth ribbon drape fold', backend: 'beiming-webgpu' },
  { id: 'cloud', zh: '云海 积云 霞岚', en: 'cloudscape cumulus sky', backend: 'beiming-raea' },
  { id: 'snow', zh: '飘雪 冰霜 结晶', en: 'snowfall frost crystal', backend: 'beiming-webgpu' },
  { id: 'fire', zh: '烈焰 火星 灼烧', en: 'flame ember ignite blaze', backend: 'beiming-vork' },
  { id: 'mech', zh: '齿轮 活塞 关节', en: 'gear piston actuator rig', backend: 'ext.blender' },
  { id: 'foliage', zh: '竹林 枝叶 摇曳', en: 'bamboo foliage sway canopy', backend: 'beiming-webgpu' },
  { id: 'shadow', zh: '投影 剪影 半影', en: 'shadow silhouette penumbra', backend: 'beiming-pt' },
  { id: 'grain', zh: '纸纹 胶粒 噪点', en: 'paper grain film stipple', backend: 'beiming-page' },
  { id: 'voice', zh: '旁白 混响 均衡', en: 'narration reverb eq vocal', backend: 'beiming-webgpu' },
  { id: 'cut', zh: '切镜 转场 叠化', en: 'transition dissolve wipe', backend: 'beiming-webgpu' },
]);

function computePercentiles(samples) {
  if (!samples.length) return { samples: 0, p50Ms: 0, p95Ms: 0, maxMs: 0 };
  const sorted = [...samples].sort((a, b) => a - b);
  const at = (q) => sorted[Math.min(sorted.length - 1, Math.floor(q * (sorted.length - 1)))];
  return {
    samples: sorted.length,
    p50Ms: Number(at(0.5).toFixed(3)),
    p95Ms: Number(at(0.95).toFixed(3)),
    maxMs: Number(sorted.at(-1).toFixed(3)),
  };
}

function startEventLoopLagSampler(intervalMs = 1) {
  const lags = [];
  let expected = performance.now() + intervalMs;
  const timer = setInterval(() => {
    const now = performance.now();
    lags.push(Math.max(0, now - expected));
    expected = now + intervalMs;
  }, intervalMs);
  return {
    stop() {
      clearInterval(timer);
      return computePercentiles(lags);
    },
  };
}

const yieldTick = () => new Promise((resolve) => setTimeout(resolve, 2));

/**
 * Build 1,000 bilingual slices with live Proxy traps on both document entries and all 4,000 L2 section payloads.
 */
export function buildProxiedIndexSlices(sliceCount = 1000) {
  let armed = false;
  let phase = 'idle'; // 'search' | 'get' | 'idle'
  let opDocsTouched = new Set();
  let opSectionAccesses = [];

  const counters = {
    fullCopies: 0,
    fullEnumerations: 0,
    bm25FullRowScans: 0,
    sectionsTouchedDuringSearch: 0,
    sectionParamsAccessedDuringGet: 0,
    unrelatedSectionsDuringGet: 0,
    maxDocsTouchedPerSearch: 0,
    totalDocsTouchedInSearch: 0,
  };

  function wrapSection(obj, sliceIdx, secName) {
    return new Proxy(obj, {
      get(target, prop, receiver) {
        if (armed) {
          opSectionAccesses.push({ sliceIdx, secName, prop: String(prop) });
          if (phase === 'search') counters.sectionsTouchedDuringSearch += 1;
          else if (phase === 'get') {
            if (secName === 'params') counters.sectionParamsAccessedDuringGet += 1;
            else counters.unrelatedSectionsDuringGet += 1;
          }
        }
        return Reflect.get(target, prop, receiver);
      },
      ownKeys(target) {
        if (armed) {
          opSectionAccesses.push({ sliceIdx, secName, prop: 'ownKeys' });
          if (phase === 'search') counters.sectionsTouchedDuringSearch += 1;
          else if (phase === 'get') {
            if (secName === 'params') counters.sectionParamsAccessedDuringGet += 1;
            else counters.unrelatedSectionsDuringGet += 1;
          }
        }
        return Reflect.ownKeys(target);
      },
    });
  }

  const rawEntries = [];
  const rawProxiedBm25Docs = [];

  for (let i = 0; i < sliceCount; i += 1) {
    const cluster = CLUSTERS[i % CLUSTERS.length];
    const subBucket = Math.floor(i / CLUSTERS.length);
    const id = `bench:${cluster.id}:slice_${String(i).padStart(4, '0')}`;
    const uniqueTag = `${cluster.id}b${subBucket}`;
    const sections = {
      params: wrapSection({ sliceIdx: i, cluster: cluster.id, strength: Number(((i % 10) * 0.1).toFixed(2)), bucket: subBucket }, i, 'params'),
      blueprint: wrapSection({ shotBackend: cluster.backend, cardRef: `${id}@1`, stage: subBucket }, i, 'blueprint'),
      pitfalls: wrapSection({ notes: [`avoid-overdraw-${i}`] }, i, 'pitfalls'),
      examples: wrapSection({ call: `index.get("${id}", { sections: ["params"] })` }, i, 'examples'),
    };
    const entry = {
      id,
      ns: 'recipe',
      grade: i % 3 === 0 ? 'L2' : 'L1',
      costBand: i % 3 === 0 ? 'low' : (i % 3 === 1 ? 'mid' : 'high'),
      backends: [cluster.backend],
      title: `${cluster.zh} ${uniqueTag} / ${cluster.en} ${uniqueTag}`,
      summary: `${cluster.zh} (${cluster.en}) ${id} ${uniqueTag}`,
      notWhen: ['incompatible-mode'],
      appliesWhen: [cluster.id, uniqueTag],
      tags: [cluster.id, uniqueTag, `s${i}`],
      body: `${cluster.zh} ${cluster.en} ${uniqueTag}`,
      sections,
    };
    rawEntries.push(entry);

    rawProxiedBm25Docs.push(new Proxy(entry, {
      get(target, prop, receiver) {
        if (armed) {
          opDocsTouched.add(i);
          if (phase === 'search' && prop === 'sections') counters.sectionsTouchedDuringSearch += 1;
        }
        return Reflect.get(target, prop, receiver);
      },
      ownKeys(target) {
        if (armed) opDocsTouched.add(i);
        return Reflect.ownKeys(target);
      },
    }));
  }

  // 集合数组本身包裹 Proxy，拦截 slice/map/展开/枚举等 O(N) 全表拷贝盲区。
  const proxiedBm25Docs = new Proxy(rawProxiedBm25Docs, {
    get(target, prop, receiver) {
      if (armed && typeof prop === 'string' && /^\d+$/.test(prop)) {
        opDocsTouched.add(Number(prop));
      }
      return Reflect.get(target, prop, receiver);
    },
    ownKeys(target) {
      if (armed) {
        counters.fullEnumerations += 1;
        counters.fullCopies += 1;
      }
      return Reflect.ownKeys(target);
    },
  });

  function beginOp(nextPhase) {
    phase = nextPhase;
    opDocsTouched = new Set();
    opSectionAccesses = [];
  }

  function endOp() {
    const count = opDocsTouched.size;
    if (phase === 'search') {
      counters.totalDocsTouchedInSearch += count;
      if (count > counters.maxDocsTouchedPerSearch) counters.maxDocsTouchedPerSearch = count;
    }
    if (count >= Math.floor(sliceCount * 0.5)) {
      counters.fullEnumerations += 1;
      counters.fullCopies += 1;
    }
    phase = 'idle';
  }

  return {
    rawEntries,
    proxiedBm25Docs,
    counters,
    arm() { armed = true; },
    disarm() { armed = false; },
    beginOp,
    endOp,
  };
}

/**
 * Run the 1,000-slice bilingual compiled-index & inverted-posting BM25 microbenchmark.
 */
export async function runIndexSearchBench({
  sliceCount = 1000,
  iterations = 200,
} = {}) {
  const harness = buildProxiedIndexSlices(sliceCount);
  const compiledIndex = createCompiledIndex({
    cards: [],
    packProviders: [{
      id: 'bench-1k-pack',
      exportIndexEntries: () => harness.rawEntries,
    }],
  });
  const bm25 = createBm25Index(harness.proxiedBm25Docs);

  harness.arm();
  const sampler = startEventLoopLagSampler(1);
  const searchLatenciesMs = [];
  const getLatenciesMs = [];
  let maxL1Tokens = 0;
  let maxL2SliceTokens = 0;
  let maxCandidatesPerQuery = 0;
  let eventLoopLag;

  const tStart = performance.now();
  try {
    await yieldTick();

    for (let i = 0; i < iterations; i += 1) {
      const cluster = CLUSTERS[i % CLUSTERS.length];
      const subBucket = (i * 7) % Math.max(1, Math.floor(sliceCount / CLUSTERS.length));
      const uniqueTag = `${cluster.id}b${subBucket}`;
      const query = i % 2 === 0
        ? `${cluster.zh.split(' ')[0]} ${uniqueTag}`
        : `${cluster.en.split(' ')[0]} ${uniqueTag}`;

      // 1. Direct inverted-posting BM25 traversal check on 1,000 proxied docs
      harness.beginOp('search');
      const s0 = performance.now();
      const bmRes = bm25.search(query, { ns: 'recipe', limit: 6 });
      const bmStats = bm25.getLastQueryStats();
      harness.counters.bm25FullRowScans += bmStats.fullRowScans;
      if (bmStats.candidatesEvaluated > maxCandidatesPerQuery) {
        maxCandidatesPerQuery = bmStats.candidatesEvaluated;
      }
      assert.ok(bmRes.totalMatches >= 1, `expected >= 1 hit for query "${query}"`);

      // 2. Full compiledIndex L1 search (token ceiling < 1,200, 0 L2 sections touched)
      const l1 = compiledIndex.search(query, { ns: 'recipe', limit: 6 });
      searchLatenciesMs.push(performance.now() - s0);
      harness.endOp();

      assert.ok(l1.totalMatches >= 1);
      assert.ok(l1.tokenEstimate < L1_SEARCH_TOKEN_LIMIT, `L1 tokenEstimate ${l1.tokenEstimate} >= ${L1_SEARCH_TOKEN_LIMIT}`);
      if (l1.tokenEstimate > maxL1Tokens) maxL1Tokens = l1.tokenEstimate;

      // 3. Selective L2 get(id, { sections: ['params'] }) (token ceiling < 1,500, 0 unrelated sections touched)
      const targetId = l1.items[0].id;
      harness.beginOp('get');
      const g0 = performance.now();
      const l2 = compiledIndex.get(targetId, { sections: ['params'] });
      getLatenciesMs.push(performance.now() - g0);
      harness.endOp();

      assert.ok(l2 && l2.id === targetId);
      assert.ok(l2.sliceTokens.params < L2_SLICE_TOKEN_LIMIT, `L2 sliceTokens ${l2.sliceTokens.params} >= ${L2_SLICE_TOKEN_LIMIT}`);
      if (l2.sliceTokens.params > maxL2SliceTokens) maxL2SliceTokens = l2.sliceTokens.params;

      if ((i + 1) % 40 === 0) await yieldTick();
    }

    await yieldTick();
  } finally {
    harness.disarm();
    eventLoopLag = sampler.stop();
  }
  const totalMs = Number((performance.now() - tStart).toFixed(3));

  assert.equal(harness.counters.fullCopies, 0, `expected 0 full copies, got ${harness.counters.fullCopies}`);
  assert.equal(harness.counters.fullEnumerations, 0, `expected 0 full enumerations, got ${harness.counters.fullEnumerations}`);
  assert.equal(harness.counters.bm25FullRowScans, 0);
  assert.equal(harness.counters.sectionsTouchedDuringSearch, 0);
  assert.equal(harness.counters.unrelatedSectionsDuringGet, 0);

  return {
    bench: 'api-index-search-1k-slices',
    sliceCount,
    totalIndexedEntries: compiledIndex.stats().totalEntries,
    postingTerms: bm25.postingTerms,
    iterations,
    totalMs,
    searchLatencyMs: computePercentiles(searchLatenciesMs),
    getLatencyMs: computePercentiles(getLatenciesMs),
    maxCandidatesPerQuery,
    maxL1Tokens,
    maxL2SliceTokens,
    counters: { ...harness.counters },
    eventLoopLag,
  };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const result = await runIndexSearchBench();
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}
