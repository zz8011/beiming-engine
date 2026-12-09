// 北冥引擎 · 10k 节点与 1k 索引切片复杂度门禁测试（O(1)/O(affected) 零全表拷贝、零全表枚举 + 反作弊探针）。
// SPDX-License-Identifier: MIT

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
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

test('Guard Clause #3 regression: subprocess must drain the event loop naturally even when the bench throws (Codex P2 #4863385773)', () => {
  // 反作弊补强：旧探测用顶层 `await fn()`，抛错时 unhandledRejection 会先杀进程——即使 1ms interval 已泄漏也瞬间退出，
  // 造成假绿。新探测把预期 rejection 捕获、设 process.exitCode = 0，且绝不 process.exit() / 放任 unhandledRejection，
  // 事件循环只能因 sampler.stop() 清掉定时器而自然退出：修前必挂起(timeout 红)，修后快速自然退出(绿)。
  const kernelUrl = new URL('../kernel/__bench__/patch-and-eval.bench.mjs', import.meta.url).href;
  const indexUrl = new URL('../api/index/__bench__/index-search.bench.mjs', import.meta.url).href;
  const cases = [
    { name: 'kernel patch-and-eval', moduleUrl: kernelUrl, fn: 'runPatchAndEvalBench', args: { shotCount: 10, eventCount: 100, iterations: 1 } },
    { name: 'api index-search', moduleUrl: indexUrl, fn: 'runIndexSearchBench', args: { sliceCount: 0, iterations: 1 } },
  ];

  for (const { name, moduleUrl, fn, args } of cases) {
    const script = `import { ${fn} } from ${JSON.stringify(moduleUrl)};
let unhandled = false;
process.on('unhandledRejection', (reason) => { unhandled = true; console.error('UNHANDLED_REJECTION', reason); });
let caught = false;
try { await ${fn}(${JSON.stringify(args)}); } catch { caught = true; }
process.exitCode = (caught && !unhandled) ? 0 : 9;
console.log(\`PROBE caught=\${caught} unhandled=\${unhandled}\`);
`;
    const res = spawnSync(process.execPath, ['--input-type=module', '-e', script], { timeout: 5000, encoding: 'utf8' });
    assert.equal(res.error, undefined, `${name}: subprocess must not hang on a leaked 1ms setInterval (${res.error?.code ?? 'ok'})`);
    assert.equal(res.status, 0, `${name}: subprocess must exit naturally with code 0, got status=${res.status} signal=${res.signal}`);
    assert.match(res.stdout, /PROBE caught=true unhandled=false/, `${name}: probe must catch the expected rejection without an unhandledRejection`);
  }
});
