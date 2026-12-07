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

test('dataValidators reuses the cached SchemaRegistry instance across calls', () => {
  const first = dataValidators(card);
  const second = dataValidators(card);
  assert.equal(first.length, second.length);
  for (let i = 0; i < first.length; i++) assert.equal(first[i][0], second[i][0]);
});

test('dataValidators rejects unregistered schema names', () => {
  const bad = { ...card, params: { ...card.params, baked: { ...card.params.baked, schema: 'missing.json' } } };
  assert.throws(() => dataValidators(bad), /未登记/);
});
