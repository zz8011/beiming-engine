// 北冥引擎 · 10k 节点与 1k 索引切片复杂度门禁测试（O(1)/O(affected) 零全表拷贝、零全表枚举 + 反作弊探针）。
// SPDX-License-Identifier: MIT

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildProxiedFilmDocument,
  runPatchAndEvalBench,
} from '../kernel/__bench__/patch-and-eval.bench.mjs';
import {
  buildProxiedIndexSlices,
  runIndexSearchBench,
} from '../api/index/__bench__/index-search.bench.mjs';

test('10k-event / 1k-shot kernel localized patch microbenchmark: fullCopies === 0, fullEnumerations === 0, 1ms lag sampled', async () => {
  const result = await runPatchAndEvalBench({ shotCount: 1000, eventCount: 10000, iterations: 200 });

  assert.equal(result.shotCount, 1000);
  assert.equal(result.eventCount, 10000);
  assert.equal(result.iterations, 200);
  assert.equal(result.counters.fullCopies, 0);
  assert.equal(result.counters.fullEnumerations, 0);
  assert.equal(result.counters.shotArrayEnumerations, 0);
  assert.equal(result.counters.eventArrayEnumerations, 0);
  assert.ok(result.counters.maxShotReadsInSingleOp <= 16, `expected O(log S) shot reads, got ${result.counters.maxShotReadsInSingleOp}`);
  assert.ok(result.counters.maxEventReadsInSingleOp <= 8, `expected O(affected) event reads, got ${result.counters.maxEventReadsInSingleOp}`);
  assert.equal(result.dirtyFastPathVerified, true);
  assert.equal(result.rollbackVerified, true);
  assert.ok(result.eventLoopLag.samples > 0, '1ms event loop lag sampler must record samples');
});

test('1k-slice bilingual compiled index microbenchmark: inverted posting traversal, fullCopies === 0, fullEnumerations === 0, token ceilings', async () => {
  const result = await runIndexSearchBench({ sliceCount: 1000, iterations: 200 });

  assert.equal(result.sliceCount, 1000);
  assert.ok(result.totalIndexedEntries >= 1000);
  assert.equal(result.iterations, 200);
  assert.equal(result.counters.fullCopies, 0);
  assert.equal(result.counters.fullEnumerations, 0);
  assert.equal(result.counters.bm25FullRowScans, 0);
  assert.equal(result.counters.sectionsTouchedDuringSearch, 0);
  assert.ok(result.counters.sectionParamsAccessedDuringGet >= 200, 'L2 params Proxy traps must fire on every get()');
  assert.equal(result.counters.unrelatedSectionsDuringGet, 0);
  assert.ok(result.maxCandidatesPerQuery < 200, `posting traversal should inspect far fewer than 1000 docs, got ${result.maxCandidatesPerQuery}`);
  assert.ok(result.maxL1Tokens < 1200, `L1 ceiling exceeded: ${result.maxL1Tokens}`);
  assert.ok(result.maxL2SliceTokens < 1500, `L2 ceiling exceeded: ${result.maxL2SliceTokens}`);
  assert.ok(result.eventLoopLag.samples > 0, '1ms event loop lag sampler must record samples');
});

test('Adversarial self-check: Proxy instrumentation genuinely catches O(N) full copy & full enumeration regressions', () => {
  // 1. Kernel harness catches a naive full array copy (`events.slice()`)
  const kHarness = buildProxiedFilmDocument({ shotCount: 100, eventCount: 1000 });
  kHarness.arm();
  kHarness.beginOp();
  const naiveCopy = kHarness.doc.events.slice();
  kHarness.endOp();
  kHarness.disarm();
  assert.equal(naiveCopy.length, 1000);
  assert.ok(kHarness.counters.fullCopies >= 1, 'Proxy must detect full array copy');
  assert.ok(kHarness.counters.fullEnumerations >= 1, 'Proxy must detect full enumeration');

  // 2. Index harness catches a naive full scan over all proxied docs & L2 section read during search
  const iHarness = buildProxiedIndexSlices(200);
  iHarness.arm();
  iHarness.beginOp('search');
  let touched = 0;
  for (const doc of iHarness.proxiedBm25Docs) {
    if (doc.sections) touched += 1;
  }
  iHarness.endOp();
  iHarness.disarm();
  assert.equal(touched, 200);
  assert.ok(iHarness.counters.fullEnumerations >= 1, 'Proxy must detect linear full scan');
  assert.ok(iHarness.counters.sectionsTouchedDuringSearch >= 200, 'Proxy must detect L2 section reads during search');
});
