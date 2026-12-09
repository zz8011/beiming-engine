// SPDX-License-Identifier: MIT
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  REFUSAL_KEEP_MAX_TOKENS,
  estimateTokens,
  fitEnvelope,
  formatToolErrorEnvelope,
  trimRefusalKeep,
} from './errors-helper.mjs';

const minimalEnvelope = (data = {}, diagnostics = []) => ({
  format: 'envelope/0.1',
  ok: false,
  runId: 'run_1',
  exitCode: 1,
  error: null,
  errors: [],
  outputs: [],
  data,
  diagnostics,
  next: [],
});

test('estimateTokens approximates UTF-8 byte cost of strings and structured values', () => {
  assert.equal(estimateTokens(''), 0);
  assert.equal(typeof estimateTokens({ a: 1 }), 'number');
  assert.ok(estimateTokens('x'.repeat(1000)) > estimateTokens('x'.repeat(100)));
});

test('trimRefusalKeep bounds strings and objects to REFUSAL_KEEP_MAX_TOKENS', () => {
  const long = 'x'.repeat(2000);
  assert.ok(estimateTokens(long) > REFUSAL_KEEP_MAX_TOKENS);
  const trimmed = trimRefusalKeep(long);
  assert.ok(estimateTokens(trimmed) <= REFUSAL_KEEP_MAX_TOKENS);
  assert.ok(trimmed.endsWith('…'));

  const nested = { reason: '用户拒绝', detail: 'y'.repeat(2000) };
  const nestedTrimmed = trimRefusalKeep(nested);
  assert.ok(estimateTokens(nestedTrimmed) <= REFUSAL_KEEP_MAX_TOKENS);

  const small = { reason: '短文本' };
  assert.deepEqual(trimRefusalKeep(small), small);
});

test('fitEnvelope converges a 10000-char error message to the token budget', () => {
  const env = formatToolErrorEnvelope('run_1', new Error('x'.repeat(10000)));
  assert.ok(estimateTokens(env) > 400, 'fixture must exceed the budget before fitting');
  const out = fitEnvelope(env, 400);
  assert.ok(estimateTokens(out) <= 400, `expected <= 400 tokens, got ${estimateTokens(out)}`);
  assert.equal(out.data.truncated, true);
});

test('fitEnvelope keeps refusalKeep within REFUSAL_KEEP_MAX_TOKENS while converging the budget', () => {
  const env = minimalEnvelope({
    refusalKeep: { reason: '用户拒绝放行', detail: 'x'.repeat(2000) },
    noisy: 'y'.repeat(5000),
  });
  const out = fitEnvelope(env, 250);
  assert.ok(estimateTokens(out) <= 250, `expected <= 250 tokens, got ${estimateTokens(out)}`);
  assert.notEqual(out.data.refusalKeep, undefined, 'refusalKeep must survive data trimming');
  assert.ok(estimateTokens(out.data.refusalKeep) <= REFUSAL_KEEP_MAX_TOKENS);
});

test('fitEnvelope synchronizes counts when trimming a 100-item collection (non-zero stop)', () => {
  const items = Array.from({ length: 100 }, (_, i) => ({ id: `item-${i}`, text: 'x'.repeat(120) }));
  const env = minimalEnvelope({ items, expectedCount: 100, actualCount: 100 });
  const afterOne = structuredClone(env);
  afterOne.data = {
    items: afterOne.data.items.slice(0, 50),
    expectedCount: 100,
    actualCount: 50,
    itemsTotal: 100,
    truncated: true,
  };
  const limit = estimateTokens(afterOne);
  assert.ok(estimateTokens(env) > limit, '100 items must exceed the 50-item budget');

  const out = fitEnvelope(env, limit);
  assert.ok(estimateTokens(out) <= limit);
  assert.equal(out.data.items.length, 50);
  assert.equal(out.data.actualCount, 50, 'actualCount must follow the trimmed items length');
  assert.equal(out.data.expectedCount, 100, 'expectedCount must keep the original expected total');
  assert.equal(out.data.itemsTotal, 100);
});

test('fitEnvelope synchronizes returnedFrames and eventCounts when collections are squeezed', () => {
  const frames = Array.from({ length: 100 }, (_, i) => ({ id: `frame-${i}`, text: 'f'.repeat(150) }));
  const events = Array.from({ length: 100 }, (_, i) => ({ id: `event-${i}`, text: 'e'.repeat(150) }));
  const env = minimalEnvelope({
    frames,
    returnedFrames: 100,
    events,
    eventCounts: { expectedCount: 100, actualCount: 100 },
  });

  const out = fitEnvelope(env, 200);
  assert.ok(estimateTokens(out) <= 200);
  assert.equal(out.data.returnedFrames, out.data.frames.length, 'returnedFrames must follow the trimmed frames length');
  assert.equal(out.data.eventCounts.actualCount, out.data.events.length, 'eventCounts.actualCount must follow the trimmed events length');
});

test('fitEnvelope zeroes counts when collections are dropped as non-scalars', () => {
  const items = Array.from({ length: 100 }, (_, i) => ({ id: `item-${i}`, text: 'x'.repeat(120) }));
  const env = minimalEnvelope({ items, expectedCount: 100, actualCount: 100, blob: 'z'.repeat(5000) });

  const out = fitEnvelope(env, 300);
  assert.ok(estimateTokens(out) <= 300);
  assert.equal('items' in out.data, false, 'oversized collection must be removed');
  assert.equal(out.data.actualCount, 0, 'actualCount must be zeroed after collection removal');
  assert.equal(out.data.expectedCount, 100, 'expectedCount must keep the original expected total');
});

test('fitEnvelope removes diagnostics by index so duplicated references are not over-deleted', () => {
  const dup = { code: 'DUP', layer: 'L1', severity: 'warning', message: 'w'.repeat(400) };
  const env = minimalEnvelope({}, [dup, dup]);
  const afterOne = structuredClone(env);
  afterOne.diagnostics = [afterOne.diagnostics[0]];
  afterOne.data = { truncated: true, diagnosticsTotal: 2 };
  const limit = estimateTokens(afterOne);
  assert.ok(estimateTokens(env) > limit, 'two duplicate diagnostics must exceed the one-diagnostic budget');

  const out = fitEnvelope(env, limit);
  assert.equal(out.diagnostics.length, 1, 'only one of the duplicated entries should be removed');
  assert.equal(out.data.diagnosticsTotal, 2);
  assert.deepEqual(out.diagnostics[0], dup);
});

test('fitEnvelope filters diagnostics against the original index snapshot (no double-shift)', () => {
  const w0 = { code: 'warning0', layer: 'L1', severity: 'warning', message: 'w'.repeat(400) };
  const w1 = { code: 'warning1', layer: 'L1', severity: 'warning', message: 'w'.repeat(400) };
  const e1 = { code: 'error1', layer: 'L1', severity: 'error', message: 'e'.repeat(400) };
  const env = minimalEnvelope({}, [w0, w1, e1]);
  const afterTwo = structuredClone(env);
  afterTwo.diagnostics = [afterTwo.diagnostics[2]];
  afterTwo.data = { truncated: true, diagnosticsTotal: 3 };
  const limit = estimateTokens(afterTwo);
  assert.ok(estimateTokens(env) > limit, 'three diagnostics must exceed the one-diagnostic budget');

  const out = fitEnvelope(env, limit);
  assert.equal(out.diagnostics.length, 1, 'exactly one diagnostic should remain');
  assert.equal(out.diagnostics[0].code, 'error1', 'the non-warning error must survive index-stable removal');
  assert.equal(out.data.diagnosticsTotal, 3);
});

test('fitEnvelope keeps an empty message instead of backfilling when the budget is tiny', () => {
  const out = fitEnvelope(formatToolErrorEnvelope('run_1', new Error('x'.repeat(10000))), 10);
  assert.equal(out.error.message, '', 'tiny budgets must not restore the 10000-char original message');
});
