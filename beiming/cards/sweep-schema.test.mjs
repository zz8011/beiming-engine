import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { dataValidators } from './sweep-schema.mjs';

const card = JSON.parse(readFileSync(join(import.meta.dirname, 'assembly/dsl/card.json'), 'utf8'));

test('dataValidators loads validators for data params of a registered card', () => {
  const validators = dataValidators(card);
  assert.ok(validators.length > 0);
  const [[name, validate]] = validators;
  assert.equal(name, 'baked');
  assert.equal(typeof validate, 'function');
});

test('dataValidators reuses compiled functions across equivalent registered cards', () => {
  const first = dataValidators(card);
  const second = dataValidators(structuredClone(card));
  assert.strictEqual(first[0][1], second[0][1]);
  first[0].pop();
  assert.strictEqual(dataValidators(card)[0][1], second[0][1]);
});

test('unknown card IDs are rejected without inserting cache entries', t => {
  const id = 'assembly.missing';
  const set = t.mock.method(Map.prototype, 'set');
  assert.throws(() => dataValidators({ ...card, id }), /找不到/);
  assert.ok(set.mock.calls.every(call => call.arguments[0] !== id));
});

test('dataValidators rejects unregistered schema names', () => {
  const bad = { ...card, params: { ...card.params, baked: { ...card.params.baked, schema: 'missing.json' } } };
  assert.throws(() => dataValidators(bad), /未登记/);
});
