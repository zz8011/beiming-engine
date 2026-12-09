// 北冥引擎 · 10k 事件节点 / 1k 镜头复杂度微基准（真实 Proxy 计数：fullCopies === 0, fullEnumerations === 0 + 1ms Event Loop Lag）。
// SPDX-License-Identifier: MIT

import assert from 'node:assert/strict';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { computeDirtyScopes } from '../patch-apply.mjs';
import { createIndexedFilmStore } from '../patch-incremental.mjs';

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
 * Wrap a 1,000-shot / 10,000-event FilmIR document with live Proxy traps.
 * Traps remain dormant during one-time store index build and activate once `armed = true`.
 */
export function buildProxiedFilmDocument({ shotCount = 1000, eventCount = 10000 } = {}) {
  let armed = false;
  const counters = {
    fullCopies: 0,
    fullEnumerations: 0,
    shotSlotReads: 0,
    eventSlotReads: 0,
    shotArrayEnumerations: 0,
    eventArrayEnumerations: 0,
    shotNodesTouched: 0,
    eventNodesTouched: 0,
    maxShotReadsInSingleOp: 0,
    maxEventReadsInSingleOp: 0,
  };

  let opShotSlots = new Set();
  let opEventSlots = new Set();

  function wrapNode(raw, kind, slot) {
    return new Proxy(raw, {
      get(target, prop, receiver) {
        if (armed) {
          if (kind === 'shot') opShotSlots.add(slot);
          else opEventSlots.add(slot);
        }
        return Reflect.get(target, prop, receiver);
      },
      ownKeys(target) {
        if (armed) {
          if (kind === 'shot') opShotSlots.add(slot);
          else opEventSlots.add(slot);
        }
        return Reflect.ownKeys(target);
      },
    });
  }

  const rawShots = [];
  for (let i = 0; i < shotCount; i += 1) {
    const id = `s${String(i).padStart(4, '0')}`;
    rawShots.push(wrapNode({
      id,
      in: i * 24,
      out: (i + 1) * 24,
      backend: 'beiming-webgpu',
      trackId: `tr_${i % 16}`,
      cards: [{ as: 'grade', use: 'post.grade-cl@1', params: { exposure: 0, contrast: 1 } }],
    }, 'shot', i));
  }

  const rawEvents = [];
  const eventsPerShot = Math.max(1, Math.floor(eventCount / shotCount));
  for (let i = 0; i < eventCount; i += 1) {
    const shotIdx = Math.min(shotCount - 1, Math.floor(i / eventsPerShot));
    const shotId = `s${String(shotIdx).padStart(4, '0')}`;
    const id = `ev${String(i).padStart(5, '0')}`;
    const localOffset = i % eventsPerShot;
    const parentId = localOffset > 0 && localOffset % 5 === 0 ? `ev${String(i - 1).padStart(5, '0')}` : undefined;
    rawEvents.push(wrapNode({
      id,
      shotId,
      frame: shotIdx * 24 + (localOffset % 24),
      trackId: `aud_${i % 6}`,
      gain: 1.0,
      ...(parentId ? { parentId } : {}),
    }, 'event', i));
  }

  const wrapCollection = (arr, kind) => new Proxy(arr, {
    get(target, prop, receiver) {
      if (armed) {
        if (prop === Symbol.iterator || prop === 'slice' || prop === 'map' || prop === 'filter' || prop === 'forEach') {
          if (kind === 'shot') counters.shotArrayEnumerations += 1;
          else counters.eventArrayEnumerations += 1;
          counters.fullEnumerations += 1;
          if (prop === 'slice' || prop === 'map') counters.fullCopies += 1;
        } else if (typeof prop === 'string' && /^(0|[1-9]\d*)$/.test(prop)) {
          const idx = Number(prop);
          if (kind === 'shot') {
            counters.shotSlotReads += 1;
            opShotSlots.add(idx);
          } else {
            counters.eventSlotReads += 1;
            opEventSlots.add(idx);
          }
        }
      }
      return Reflect.get(target, prop, receiver);
    },
    ownKeys(target) {
      if (armed) {
        if (kind === 'shot') counters.shotArrayEnumerations += 1;
        else counters.eventArrayEnumerations += 1;
        counters.fullEnumerations += 1;
      }
      return Reflect.ownKeys(target);
    },
  });

  const shotsProxy = wrapCollection(rawShots, 'shot');
  const eventsProxy = wrapCollection(rawEvents, 'event');

  const doc = {
    irVersion: '1.0',
    id: 'bench-film-10k',
    seed: 42,
    output: { fps: 24, frames: shotCount * 24, size: [1920, 1080] },
    shots: shotsProxy,
    events: eventsProxy,
  };

  function beginOp() {
    opShotSlots = new Set();
    opEventSlots = new Set();
  }

  function endOp() {
    const sCount = opShotSlots.size;
    const eCount = opEventSlots.size;
    counters.shotNodesTouched += sCount;
    counters.eventNodesTouched += eCount;
    if (sCount > counters.maxShotReadsInSingleOp) counters.maxShotReadsInSingleOp = sCount;
    if (eCount > counters.maxEventReadsInSingleOp) counters.maxEventReadsInSingleOp = eCount;
    if (sCount >= Math.floor(shotCount * 0.5)) {
      counters.fullEnumerations += 1;
      counters.fullCopies += 1;
    }
    if (eCount >= Math.floor(eventCount * 0.5)) {
      counters.fullEnumerations += 1;
      counters.fullCopies += 1;
    }
  }

  return {
    doc,
    counters,
    arm() { armed = true; },
    disarm() { armed = false; },
    beginOp,
    endOp,
  };
}

/**
 * Run the 10,000-event / 1,000-shot localized patch & dirty-scope microbenchmark.
 */
export async function runPatchAndEvalBench({
  shotCount = 1000,
  eventCount = 10000,
  iterations = 200,
} = {}) {
  const harness = buildProxiedFilmDocument({ shotCount, eventCount });
  const store = createIndexedFilmStore(harness.doc);
  harness.arm();

  const sampler = startEventLoopLagSampler(1);
  const opLatenciesMs = [];
  let rollbackVerified;
  let dirtyFastPathVerified;
  let totalDirtyShots = 0;
  let totalDirtyEvents = 0;
  let eventLoopLag;

  const tStart = performance.now();
  try {
    // Yield once so 1ms Event Loop Lag sampler always registers baseline ticks
    await yieldTick();

    for (let i = 0; i < iterations; i += 1) {
      harness.beginOp();
      const opStart = performance.now();
      if (i % 2 === 0) {
        const shotIdx = (i * 13) % shotCount;
        const shotId = `s${String(shotIdx).padStart(4, '0')}`;
        const res = store.applyLocalizedPatch([
          { op: 'set', path: `/shots/${shotId}/cards/0/params/exposure`, value: Number(((i % 20) * 0.05).toFixed(2)) },
        ]);
        assert.deepEqual(res.dirty.shotIds, [shotId]);
        assert.equal(res.dirty.global, false);
        totalDirtyShots += res.dirty.shotIds.length;
      } else {
        const evIdx = (i * 97) % eventCount;
        const evId = `ev${String(evIdx).padStart(5, '0')}`;
        const res = store.applyLocalizedPatch([
          { op: 'set', path: `/events/${evId}/gain`, value: Number((0.5 + (i % 10) * 0.05).toFixed(2)) },
        ]);
        assert.ok(res.dirty.eventIds.includes(evId));
        assert.ok(res.dirty.shotIds.length >= 1);
        assert.equal(res.dirty.global, false);
        totalDirtyShots += res.dirty.shotIds.length;
        totalDirtyEvents += res.dirty.eventIds.length;
      }
      opLatenciesMs.push(performance.now() - opStart);
      harness.endOp();
      if ((i + 1) % 40 === 0) await yieldTick();
    }

    // Verify localized computeDirtyScopes fast path touches 0 events on a shot-only update
    harness.beginOp();
    const targetShotIdx = 321;
    const prevShot = harness.doc.shots[targetShotIdx];
    const nextShotsSparse = Object.assign([], { length: shotCount });
    nextShotsSparse[targetShotIdx] = { ...prevShot, cards: [{ as: 'grade', use: 'post.grade-cl@1', params: { exposure: 0.9 } }] };
    const nextDoc = { ...harness.doc, shots: nextShotsSparse };
    const dirtyFast = computeDirtyScopes(
      harness.doc,
      nextDoc,
      [{ op: 'set', path: `/shots/${targetShotIdx}/cards/0/params/exposure`, value: 0.9 }],
    );
    assert.deepEqual(dirtyFast.shotIds, [`s${String(targetShotIdx).padStart(4, '0')}`]);
    assert.equal(dirtyFast.global, false);
    harness.endOp();
    dirtyFastPathVerified = true;

    // Verify atomic rollback on parent cycle without touching untouched nodes
    harness.beginOp();
    const revBefore = store.rev;
    assert.throws(
      () => store.applyLocalizedPatch([{ op: 'set', path: '/events/ev00004/parentId', value: 'ev00005' }]),
      (err) => err?.code === 'INVALID_REFERENCE_CYCLE',
    );
    assert.equal(store.rev, revBefore);
    harness.endOp();
    rollbackVerified = true;

    await yieldTick();
  } finally {
    harness.disarm();
    eventLoopLag = sampler.stop();
  }
  const totalMs = Number((performance.now() - tStart).toFixed(3));

  assert.equal(harness.counters.fullCopies, 0, `expected 0 full copies, got ${harness.counters.fullCopies}`);
  assert.equal(harness.counters.fullEnumerations, 0, `expected 0 full enumerations, got ${harness.counters.fullEnumerations}`);
  assert.equal(harness.counters.shotArrayEnumerations, 0);
  assert.equal(harness.counters.eventArrayEnumerations, 0);

  return {
    bench: 'kernel-patch-and-eval-10k',
    shotCount,
    eventCount,
    iterations,
    totalMs,
    opLatencyMs: computePercentiles(opLatenciesMs),
    counters: { ...harness.counters },
    totalDirtyShots,
    totalDirtyEvents,
    dirtyFastPathVerified,
    rollbackVerified,
    eventLoopLag,
  };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const result = await runPatchAndEvalBench();
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}
