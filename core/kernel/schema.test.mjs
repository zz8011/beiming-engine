import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createNamedRng } from './rng.mjs';
import { defineSchema, schema, SchemaRegistry } from './schema.mjs';

const compile = definition => new SchemaRegistry().compile(definition);

test('seeded DSL objects accept boundary values and reject independent structural mutations', () => {
  const rng = createNamedRng(20261207, 'schema-dsl');
  for (let index = 0; index < 128; index++) {
    const low = rng.u32() % 100;
    const high = low + 1 + rng.u32() % 100;
    const key = `field/${index}~`;
    const shape = schema.object({ [key]: schema.array(schema.integer({ minimum: low, maximum: high }), { minItems: 1, maxItems: 2, uniqueItems: true }) });
    const validate = compile(shape);
    assert.ok(validate({ [key]: [low, high] }));
    for (const [value, keyword] of [
      [{}, 'required'], [{ [key]: [low], extra: index }, 'additionalProperties'],
      [{ [key]: [low - 1] }, 'minimum'], [{ [key]: [high + 1] }, 'maximum'],
      [{ [key]: [] }, 'minItems'], [{ [key]: [low, high, low] }, 'maxItems'],
      [{ [key]: [low, low] }, 'uniqueItems'], [{ [key]: ['0'] }, 'type'],
    ]) {
      assert.equal(validate(value), false);
      const error = validate.errors.find(item => item.keyword === keyword);
      assert.ok(error, keyword);
      if (keyword === 'type') assert.equal(error.instancePath, `/field~1${index}~0/0`);
    }
    assert.throws(() => compile(schema.string({ pattern: `[${index}` })));
  }
});

test('applicators and dependencies compose with tuple tails, string lengths and decimal bounds', () => {
  for (const [definition, valid, invalid] of [
    [{ prefixItems: [{ const: 'a' }], items: false }, [['a'], []], [['b'], ['a', 2]]],
    [{ items: { type: 'integer' }, contains: { const: 1 }, minContains: 1, maxContains: 2 }, [[1], [1, 1]], [[0], [1, 1, 1]]],
    [{ oneOf: [{ type: 'number' }, { enum: [1, 'a'] }] }, [3, 'a'], [1, null]],
    [{ anyOf: [{ const: false }, { allOf: [{ type: 'string' }, { not: { const: '' } }] }] }, [false, 'a'], [true, '']],
    [{ if: { required: ['first'] }, then: { required: ['second'] }, else: { required: ['third'] } }, [{ first: 1, second: 2 }, { third: 3 }], [{}, { first: 1 }]],
    [{ dependencies: { tag: ['id'], id: { required: ['version'] } }, dependentRequired: { version: ['name'] } }, [{}, { tag: '', id: 1, version: 1, name: '' }], [{ tag: '' }, { id: 1 }, { version: 1 }]],
    [{ patternProperties: { '^x': { type: 'string' }, 'z$': { minLength: 2 } }, additionalProperties: false }, [{ xz: 'ab' }], [{ xz: 'x' }, { y: '' }]],
    [{ minLength: 1, maxLength: 1, pattern: '^.$' }, ['猫', '🎥'], ['', 'ab']],
    [{ multipleOf: 0.1, exclusiveMinimum: -1, exclusiveMaximum: 1 }, [0.3, -0.9], [0.31, -1, 1]],
    [{ enum: [{ a: 1, b: 2 }] }, [{ b: 2, a: 1 }], [{ a: 1 }]],
  ]) {
    const validate = compile(definition);
    for (const value of valid) assert.equal(validate(value), true, JSON.stringify({ definition, value }));
    for (const value of invalid) assert.equal(validate(value), false, JSON.stringify({ definition, value }));
  }
});

test('registered references retain document scope and recursive limits fail closed under negation', () => {
  const registry = new SchemaRegistry({ schemas: [
    { $id: 'tree/node', $defs: { node: schema.object({ name: schema.string(), children: schema.array({ $ref: '#/$defs/node' }) }) }, $ref: '#/$defs/node' },
    { $id: 'root', definitions: { external: { $ref: 'tree/node' } }, $ref: '#/definitions/external' },
  ] });
  const validate = registry.getSchema('root');
  assert.ok(validate({ name: 'a', children: [{ name: 'b', children: [] }] }));
  assert.equal(validate({ name: 'a', children: [{ name: null, children: [] }] }), false);
  assert.equal(validate.errors[0].instancePath, '/children/0/name');
  const circular = { name: 'a', children: [] };
  circular.children.push(circular);
  assert.equal(validate(circular), false);
  const loop = compile({ not: { $ref: '#' } });
  assert.equal(loop(0), false);
  assert.equal(loop.errors[0].keyword, 'limit');
  assert.throws(() => registry.compile({ $ref: 'missing' }));
  assert.throws(() => registry.compile({ properties: { absent: { unsupported: true } } }));
});

test('instance and schema maps only consult own keys and report deterministic escaped paths', () => {
  const validate = compile(JSON.parse('{"type":"object","properties":{"__proto__":{"type":"string"}},"required":["__proto__"],"additionalProperties":false}'));
  assert.ok(validate(JSON.parse('{"__proto__":"value"}')));
  assert.equal(validate(Object.create({ ['__proto__']: 'value' })), false);
  assert.equal(validate.errors[0].keyword, 'required');
  assert.equal(validate({ constructor: 123 }), false);
  assert.equal(validate.errors[1].params.additionalProperty, 'constructor');
  assert.throws(() => compile({ definitions: {}, $ref: '#/definitions/constructor' }));
  assert.equal(compile({ properties: { data: { type: 'object' } } })({ data: undefined }), false);
});

test('exported DSL documents are independent, formats and limits fail closed', () => {
  const source = schema.object({ day: schema.string({ format: 'date' }) });
  const compiled = defineSchema(source);
  compiled.toJsonSchema().required.length = 0;
  delete source.properties.day;
  assert.ok(compiled.validate({ day: '2024-02-29' }));
  assert.equal(compiled.validate({ day: '2025-02-29' }), false);
  assert.equal(compiled.validate({}), false);
  assert.throws(() => compile({ format: 'unregistered' }));
  const cycle = {};
  cycle.value = cycle;
  assert.equal(compile(true)(cycle), false);
  assert.equal(compile({ uniqueItems: true })([{ a: 1, b: 2 }, { b: 2, a: 1 }]), false);
});
