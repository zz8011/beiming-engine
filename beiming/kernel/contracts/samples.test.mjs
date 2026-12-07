import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { counterexample } from './samples.mjs';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'samples-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'examples'));
  mkdirSync(join(dir, 'counterexamples'));
  writeFileSync(join(dir, 'examples', 'base.json'), JSON.stringify({ a: { b: 1 }, list: [1, 2] }));
  writeFileSync(join(dir, 'counterexamples', 'direct.json'), JSON.stringify({ reason: 'direct' }));
  return dir;
}

test('counterexample returns seeded sample with edits applied and cloned', t => {
  const dir = fixture(t);
  const result = counterexample(dir, { file: 'out.json', seed: 'base.json', edits: [[['a', 'b'], 2]] });
  assert.deepEqual(result, { a: { b: 2 }, list: [1, 2] });
});

test('counterexample deletes array elements and properties', t => {
  const dir = fixture(t);
  const removedArray = counterexample(dir, { file: 'out.json', seed: 'base.json', edits: [[['list', 0]]] });
  assert.deepEqual(removedArray, { a: { b: 1 }, list: [2] });
  const removedProp = counterexample(dir, { file: 'out.json', seed: 'base.json', edits: [[['a', 'b']]] });
  assert.deepEqual(removedProp, { a: {}, list: [1, 2] });
});

test('counterexample rejects invalid edits before mutating sample', t => {
  const dir = fixture(t);
  assert.throws(() => counterexample(dir, { file: 'out.json', seed: 'base.json', edits: 'not-array' }), /Invalid edits/);
  assert.throws(() => counterexample(dir, { file: 'out.json', seed: 'base.json', edits: [[['a', 'missing']]] }), /Missing sample path/);
});

test('counterexample isolates nested replacements when reusing an entry', t => {
  const dir = fixture(t);
  const entry = { file: 'out.json', seed: 'base.json', edits: [[['a'], { injected: true }]] };
  const first = counterexample(dir, entry);
  first.a.injected = false;
  const second = counterexample(dir, entry);
  assert.equal(second.a.injected, true);
});

test('counterexample returns direct counterexample without seed', t => {
  const dir = fixture(t);
  const result = counterexample(dir, { file: 'direct.json', edits: [] });
  assert.deepEqual(result, { reason: 'direct' });
});
