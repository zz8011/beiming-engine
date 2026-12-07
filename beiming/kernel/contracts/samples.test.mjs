import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { counterexample } from './samples.mjs';

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'samples-'));
  mkdirSync(join(dir, 'examples'));
  mkdirSync(join(dir, 'counterexamples'));
  writeFileSync(join(dir, 'examples', 'base.json'), JSON.stringify({ a: { b: 1 }, list: [1, 2] }));
  writeFileSync(join(dir, 'counterexamples', 'direct.json'), JSON.stringify({ reason: 'direct' }));
  return dir;
}

test('counterexample returns seeded sample with edits applied and cloned', () => {
  const dir = fixture();
  const result = counterexample(dir, { file: 'out.json', seed: 'base.json', edits: [[['a', 'b'], 2]] });
  assert.deepEqual(result, { a: { b: 2 }, list: [1, 2] });
});

test('counterexample deletes array elements and properties', () => {
  const dir = fixture();
  const removedArray = counterexample(dir, { file: 'out.json', seed: 'base.json', edits: [[['list', 0]]] });
  assert.deepEqual(removedArray, { a: { b: 1 }, list: [2] });
  const removedProp = counterexample(dir, { file: 'out.json', seed: 'base.json', edits: [[['a', 'b']]] });
  assert.deepEqual(removedProp, { a: {}, list: [1, 2] });
});

test('counterexample rejects invalid edits before mutating sample', () => {
  const dir = fixture();
  assert.throws(() => counterexample(dir, { file: 'out.json', seed: 'base.json', edits: 'not-array' }), /Invalid edits/);
  assert.throws(() => counterexample(dir, { file: 'out.json', seed: 'base.json', edits: [[['a', 'missing']]] }), /Missing sample path/);
});

test('counterexample clones nested values so caller cannot pollute cache', () => {
  const dir = fixture();
  const first = counterexample(dir, { file: 'out.json', seed: 'base.json', edits: [[['a'], { injected: true }]] });
  first.a.injected = false;
  const second = counterexample(dir, { file: 'out.json', seed: 'base.json', edits: [[['a'], { injected: true }]] });
  assert.equal(second.a.injected, true);
});

test('counterexample returns direct counterexample without seed', () => {
  const dir = fixture();
  const result = counterexample(dir, { file: 'direct.json', edits: [] });
  assert.deepEqual(result, { reason: 'direct' });
});
