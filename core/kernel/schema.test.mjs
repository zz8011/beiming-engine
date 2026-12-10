import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { Script } from 'node:vm';
import { createNamedRng } from './rng.mjs';
import { defineSchema, patternRoute, schema, SchemaRegistry } from './schema.mjs';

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

test('trial short-circuits without 4096 diagnostic limit on large arrays', () => {
  const data = Array(5000).fill(1);
  const strings = { type: 'array', items: { type: 'string' } };
  const diagnostic = compile(strings);
  assert.equal(diagnostic(data), false);
  assert.equal(diagnostic.errors.at(-1).keyword, 'limit');
  for (const definition of [
    { anyOf: [strings, true] }, { oneOf: [strings, true] },
    { if: strings, then: false, else: true }, { not: strings },
  ]) {
    const validate = compile(definition);
    assert.ok(validate(data));
    assert.equal(validate.errors, null);
  }
});

test('schema-valued dependencies propagate success and failure through every trial applicator', () => {
  const dependency = { dependencies: { tag: { required: ['id'] } } };
  for (const [definition, expectsMatch] of [
    [{ anyOf: [dependency, false] }, true], [{ oneOf: [dependency, true] }, false],
    [{ not: dependency }, false], [{ if: dependency, then: true, else: false }, true],
  ]) {
    const validate = compile(definition);
    assert.equal(validate({ tag: 1 }), !expectsMatch);
    assert.equal(validate({ tag: 1, id: 1 }), expectsMatch);
    assert.equal(validate({}), expectsMatch);
  }
});

test('a foreign exception cannot signal a failed trial', () => {
  const failure = Object.assign(new Error('unreadable value'), { trialFailed: true });
  const unreadable = { get name() { throw failure; } };
  const validate = compile({ not: { const: unreadable } });
  assert.throws(() => validate({ name: 'x' }), error => error === failure);
});

test('jsonKey distinguishes non-JSON JavaScript values in const, enum and uniqueItems', () => {
  assert.equal(compile({ const: [1] })([0n]), false);
  assert.equal(compile({ const: [] })([undefined]), false);
  assert.equal(compile({ const: { a: null } })({ a: NaN }), false);
  assert.equal(compile({ const: { a: null } })({ a: Infinity }), false);
  assert.equal(compile({ const: { a: null } })({ a: -Infinity }), false);
  assert.ok(compile({ uniqueItems: true })([[], [undefined]]));
  assert.ok(compile({ uniqueItems: true })([{ a: null }, { a: NaN }]));
  assert.ok(compile({ uniqueItems: true })([{ a: undefined }, { a: null }]));
  assert.equal(compile({ uniqueItems: true })([NaN, NaN]), false);
  assert.equal(compile({ uniqueItems: true })([0, -0]), false);
  const sym = Symbol('s');
  assert.ok(compile({ const: sym })(sym));
  assert.equal(compile({ const: sym })(Symbol('s')), false);
  const registered = Symbol.for('x');
  assert.ok(compile({ const: [registered] })([Symbol.for('x')]));
  assert.ok(compile({ enum: [{ value: [registered] }] })({ value: [Symbol.for('x')] }));
  const unique = compile({ uniqueItems: true });
  assert.ok(unique([[registered], [1]]));
  assert.equal(unique([[registered], [Symbol.for('x')]]), false);
  assert.ok(unique([[sym], [Symbol('s')], [Symbol.for('s')]]));
  assert.equal(unique([{ value: sym }, { value: sym }]), false);
  const fn = () => {};
  assert.ok(compile({ const: fn })(fn));
  assert.equal(compile({ const: fn })(() => {}), false);
  assert.equal(compile({ const: undefined })(undefined), true);
  assert.equal(compile({ const: 1n })(1n), true);
});

test('strictNumbers rejects non-finite numbers by default and allows them when disabled', () => {
  assert.equal(compile({ type: 'number' })(NaN), false);
  assert.equal(compile({ type: 'number' })(Infinity), false);
  assert.equal(compile({ type: 'number' })(-Infinity), false);
  assert.equal(new SchemaRegistry({ strictNumbers: false }).compile({ type: 'number' })(NaN), true);
  assert.equal(new SchemaRegistry({ strictNumbers: false }).compile({ type: 'number' })(Infinity), true);
  assert.equal(new SchemaRegistry({ strictNumbers: false }).compile({ type: 'number' })(-Infinity), true);
});

test('propertyNames errors expose schema constraint params', () => {
  const pattern = compile({ propertyNames: { pattern: '^[a-z]+$' } });
  assert.equal(pattern({ A: 1 }), false);
  assert.equal(pattern.errors[0].params.pattern, '^[a-z]+$');
  assert.equal(pattern.errors[0].params.propertyName, 'A');
  const minMax = compile({ propertyNames: { minLength: 2, maxLength: 4 } });
  assert.equal(minMax({ a: 1 }), false);
  assert.equal(minMax.errors[0].params.minLength, 2);
  const enumNames = compile({ propertyNames: { enum: ['a', 'b'] } });
  assert.equal(enumNames({ c: 1 }), false);
  assert.equal(enumNames.errors[0].params.allowedValues.join(','), 'a,b');
  const constName = compile({ propertyNames: { const: 'a' } });
  assert.equal(constName({ b: 1 }), false);
  assert.equal(constName.errors[0].params.allowedValue, 'a');
  const registry = new SchemaRegistry({ schemas: [{ $id: 'name-rule', pattern: '^[a-z]+$' }] });
  const ref = registry.compile({ propertyNames: { $ref: 'name-rule', minLength: 2 } });
  assert.equal(ref({ A: 1 }), false);
  assert.equal(ref.errors[0].params.pattern, '^[a-z]+$');
  assert.equal(ref.errors[0].params.minLength, 2);
});

test('propertyNames bounds reference traversal and rejects inherited pointer targets', () => {
  const registry = new SchemaRegistry({ schemas: [{ $id: 'a', $ref: 'b' }, { $id: 'b', $ref: 'a' }] });
  const cycle = registry.compile({ propertyNames: { $ref: 'a' } });
  assert.ok(cycle({}));
  assert.equal(cycle({ name: 1 }), false);
  assert.equal(cycle.errors[0].keyword, 'limit');
  assert.throws(() => compile({ $defs: {}, propertyNames: { $ref: '#/$defs/constructor' } }), /Invalid schema/);
  for (let index = 0; index <= 64; index++) {
    registry.addSchema({ $id: `name${index}`, ...(index === 64 ? { const: 'end' } : { $ref: `name${index + 1}` }) });
  }
  const deep = registry.compile({ propertyNames: { $ref: 'name0', minLength: 2 } });
  assert.equal(deep({ x: 1 }), false);
  assert.deepEqual(deep.errors[0].params, { propertyName: 'x', minLength: 2 });
});

test('dotted entity names take the linear fast path across 10000 validations without bounded VM', t => {
  const dottedEntityPattern = '^[A-Za-z0-9_]+(\\.[A-Za-z0-9_]+)*$';
  assert.equal(patternRoute(dottedEntityPattern), 'linear');
  const runInContext = t.mock.method(Script.prototype, 'runInContext');
  const runInNewContext = t.mock.method(Script.prototype, 'runInNewContext');
  const validate = compile({ type: 'string', pattern: dottedEntityPattern });
  const invalidNames = ['.hero', 'hero.', 'hero..arm', 'hero/arm'];
  for (const name of invalidNames) assert.equal(validate(name), false);
  let passed = 0;
  for (let index = 0; index < 10000; index++) if (validate('hero.arm_01')) passed++;
  assert.equal(passed, 10000);
  assert.equal(runInContext.mock.callCount(), 0);
  assert.equal(runInNewContext.mock.callCount(), 0);
  const boundedPattern = '^[a-z_]+(_[a-z_]+)*$';
  assert.equal(patternRoute(boundedPattern), 'vm');
  const validateBounded = compile({ type: 'string', pattern: boundedPattern });
  assert.equal(validateBounded('hero_arm'), true);
  const controlVmCalls = runInContext.mock.callCount() + runInNewContext.mock.callCount();
  assert.ok(controlVmCalls >= 1, 'expected bounded VM control pattern to invoke vm.Script execution');
  t.diagnostic(`dotted entity fast path: ${passed} valid + ${invalidNames.length} invalid samples, 0 bounded VM calls; control VM calls ${controlVmCalls}`);
});

test('ambiguous separators use the bounded VM and propagate timeouts through negation', t => {
  const calls = t.mock.method(Script.prototype, 'runInContext', (_context, options) => {
    assert.equal(options.timeout, 100);
    throw Object.assign(new Error('timed out'), { code: 'ERR_SCRIPT_EXECUTION_TIMEOUT' });
  });
  const ambiguous = { pattern: '^[a-z_]+(_[a-z_]+)*$' };
  for (const definition of [ambiguous, { not: ambiguous }]) {
    const validate = compile(definition);
    assert.equal(validate('hero_arm'), false);
    assert.equal(validate.errors[0].keyword, 'limit');
  }
  assert.equal(calls.mock.callCount(), 2);
});

test('ReDoS timeout fails closed directly and under not', () => {
  const evil = '^(([a-z])+.)+[A-Z]([a-z])+$';
  const validate = compile({ pattern: evil });
  assert.equal(validate('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'), false);
  assert.equal(validate.errors[0].keyword, 'limit');
  const negated = compile({ not: { pattern: evil } });
  assert.equal(negated('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'), false);
  assert.equal(negated.errors[0].keyword, 'limit');
});

test('deterministic lock and contract patterns run linearly without VM timeout overhead', t => {
  const calls = t.mock.method(Script.prototype, 'runInContext', () => {
    throw new Error('deterministic pattern should not enter bounded VM');
  });
  const cases = [
    ['^(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)$', ['0.1.0', '12.34.56'], ['01.0.0', '1.2', '1.2.3.4']],
    ['^(blender|three|core|legacy-page|ext\\.[a-z0-9][a-z0-9-]*)$', ['three', 'ext.foo-1'], ['unknown', 'ext.']],
    ['^[a-z][a-z0-9-]*(\\.[a-z][a-z0-9-]*)+$', ['overlay.title', 'a.b.c-1'], ['single', '.a.b', 'a..b']],
    ['^asset:[a-z0-9][a-z0-9-]*@[1-9][0-9]*$', ['asset:rtx-card@1'], ['asset:rtx@0', 'rtx@1']],
    ['^[1-9][0-9]*/[1-9][0-9]*$', ['24/1', '30000/1001'], ['0/1', '24']],
    ['^[a-z][a-z0-9-]*(\\.[a-z][a-z0-9-]*)+@[1-9][0-9]*$', ['overlay.title@1'], ['overlay.title@0']],
  ];
  for (const [pattern, valid, invalid] of cases) {
    const validate = compile({ type: 'string', pattern });
    for (const value of valid) assert.equal(validate(value), true, `${pattern} should accept ${value}`);
    for (const value of invalid) assert.equal(validate(value), false, `${pattern} should reject ${value}`);
  }
  assert.equal(calls.mock.callCount(), 0);
});

test('film contract linear patterns take the linear fast path and never enter the bounded VM', t => {
  const calls = t.mock.method(Script.prototype, 'runInContext', () => {
    throw new Error('audited linear pattern should not enter bounded VM');
  });
  const contract = path => JSON.parse(readFileSync(new URL(`../../beiming/kernel/contracts/${path}`, import.meta.url), 'utf8'));
  const film = contract('film/schema/film.schema.json');
  const check = contract('film/schema/film-check.schema.json');
  const lock = contract('lock/schema/lock.schema.json');
  const cases = [
    [film.$defs.color.pattern, ['#1A2B3C'], ['#1a2b3c', '#FFF', '1A2B3C', '#GGGGGG']],
    [film.$defs.freeKey.pattern, ['hero.title', 'a-b_c'], ['a/b', 'a#b', 'a b', 'a\nb', '']],
    [check.properties.ext.propertyNames.pattern, ['vendor.plugin_1.v2', 'a.B', 'a..b'], ['a', '.a.b', 'A.b', 'a/b', 'a b', '']],
    [film.properties.predicates.properties.base.items.pattern, ['floor@1', 'template:title@12'], ['floor@0', 'template:@1', 'x@1', 'floor@1 ', 'Floor@1']],
    [film.properties.overlays.items.properties.anchor.pattern, ['screen', 'hero.arm_01#Hand_L', 'hero#a'], ['hero#', '#a', 'hero.arm#a#b', 'hero.arm#', 'hero..arm#a']],
    [film.$defs.moment.anyOf[1].pattern, ['cut(0)', 'cut(12) + 3', 'event(onset) - 2'], ['cut(00)', 'cut(1) + 0', 'event(A)', 'cut(1) ', 'cut(01)']],
    [lock.$defs.hash.pattern, [`sha256:${'a'.repeat(64)}`], [`sha256:${'a'.repeat(63)}`, `sha256:${'g'.repeat(64)}`]],
    [film.$defs.id.pattern, ['f-001', 'a'], ['A', '', 'a_b']],
    [film.properties.delivery.properties.master.pattern, ['title', '0a-1'], ['', '.a', 'a_b']],
    [film.properties.overlays.items.properties.id.pattern, ['tracks0', 'a'], ['a-b', 'A', '']],
    [film.properties.id.pattern, ['f_001-a', 'a'], ['-a', 'A', 'a.b']],
  ];
  let samples = 0;
  for (const [pattern, valid, invalid] of cases) {
    const validate = compile({ type: 'string', pattern });
    for (const value of valid) {
      samples++;
      assert.equal(validate(value), true, `${pattern} should accept ${JSON.stringify(value)}`);
    }
    for (const value of invalid) {
      samples++;
      assert.equal(validate(value), false, `${pattern} should reject ${JSON.stringify(value)}`);
    }
  }
  assert.equal(calls.mock.callCount(), 0);
  t.diagnostic(`film contract: ${cases.length} linear patterns, ${samples} samples, ${calls.mock.callCount()} bounded VM entries`);
});

test('lookahead and ambiguous nested-quantifier patterns stay behind the 100ms bounded VM', t => {
  const calls = t.mock.method(Script.prototype, 'runInContext', (_context, options) => {
    assert.equal(options.timeout, 100);
    throw Object.assign(new Error('timed out'), { code: 'ERR_SCRIPT_EXECUTION_TIMEOUT' });
  });
  // 未登记的路径前瞻和歧义嵌套量词均须经过有界 VM。
  const guarded = [
    '^(?!/)(?![\\s\\S]*(^|/)\\.\\.(/|$))[^\\\\:]+$',
    '^(?!/)(?!.*(^|/)\\.\\.(/|$))[^\\\\]+$',
    '^(a+)+$', '^(a+)*$', '^(a*)*$', '^(a|a)+$', '^(a+)+b$',
  ];
  for (const pattern of guarded) {
    calls.mock.resetCalls();
    const validate = compile({ type: 'string', pattern });
    assert.equal(validate('screen'), false, pattern);
    assert.equal(validate.errors[0].keyword, 'limit', pattern);
    const negated = compile({ not: { type: 'string', pattern } });
    assert.equal(negated('screen'), false, pattern);
    assert.equal(negated.errors[0].keyword, 'limit', pattern);
    assert.ok(calls.mock.callCount() > 0, `pattern bypassed VM sandbox: ${pattern}`);
  }
  assert.equal(calls.mock.callCount(), 2);
  t.diagnostic(`${guarded.length} guarded patterns x (direct, not) = ${guarded.length * 2} bounded VM entries, every one with timeout 100`);
});

test('unaudited backtracking patterns always execute inside bounded VM sandbox', t => {
  const calls = t.mock.method(Script.prototype, 'runInContext', (_context, options) => {
    assert.equal(options.timeout, 100);
    return false;
  });
  const patterns = [
    '^a+b{0,1}a+b{0,1}a+b{0,1}a+b{0,1}c$',
    '^(a+b*){9}c$',
    `^${'a?'.repeat(26)}a+b$`,
    `^${'a{1,2}'.repeat(24)}b$`,
    `^${'a{0,2}'.repeat(15)}c$`,
    '^(\\t+){9}x$',
    '^x(\\.a+)+b*a+b*a+b*a+c$',
    '^a+(\\.b+)*a+c$',
    '^(a|a){25}b$',
    '^(a|aa){24}b$',
  ];
  for (const pattern of patterns) {
    calls.mock.resetCalls();
    const validate = compile({ type: 'string', pattern });
    assert.equal(validate('a'), false, pattern);
    assert.ok(calls.mock.callCount() > 0, `pattern bypassed VM sandbox: ${pattern}`);
  }
});

test('ReDoS bypass patterns hit 100ms VM timeout and fail closed directly and under negation', () => {
  const cases = [
    ['^a+b{0,1}a+b{0,1}a+b{0,1}a+b{0,1}c$', 'a'.repeat(400) + '!', true],
    [`^${'a?'.repeat(26)}a+b$`, 'a'.repeat(27), false],
    [`^${'a{1,2}'.repeat(32)}b$`, 'a'.repeat(48) + '!', true],
    ['^(\\t+){9}x$', '\t'.repeat(45) + '!', false],
    ['^x(\\.a+)+b*a+b*a+b*a+c$', 'x.a' + 'a'.repeat(400) + '!', false],
    ['^(a|a){30}b$', 'a'.repeat(30) + '!', true],
    ['^(a+)+$', 'a'.repeat(64) + '!', true],
  ];
  for (const [pattern, input, checkNegated] of cases) {
    const validate = compile({ type: 'string', pattern });
    assert.equal(validate(input), false, `direct should fail closed: ${pattern}`);
    assert.equal(validate.errors[0].keyword, 'limit', `direct should report limit: ${pattern}`);
    if (checkNegated) {
      const negated = compile({ not: { type: 'string', pattern } });
      assert.equal(negated(input), false, `negated should fail closed: ${pattern}`);
      assert.equal(negated.errors[0].keyword, 'limit', `negated should report limit: ${pattern}`);
    }
  }
});

test('recursive metadata schemas are explicitly forbidden at compile time while flat metadata and non-metadata recursion remain allowed', () => {
  // 1. 直接自引用 metadata
  assert.throws(
    () => compile({
      type: 'object',
      properties: {
        metadata: {
          type: 'object',
          additionalProperties: { $ref: '#/properties/metadata' },
        },
      },
    }),
    /recursive metadata schema is forbidden/,
  );

  // 2. $defs 先于 properties 声明的间接递归 metadata（防止 cache 命中漏检）
  assert.throws(
    () => compile({
      $defs: {
        MetaValue: {
          anyOf: [
            { type: 'string' },
            { type: 'object', additionalProperties: { $ref: '#/$defs/MetaValue' } },
          ],
        },
      },
      type: 'object',
      properties: {
        metadata: { $ref: '#/$defs/MetaValue' },
      },
    }),
    /recursive metadata schema is forbidden/,
  );

  // 3. 互递归 metadata（MetaObj <-> MetaArr）与回指根对象 #
  assert.throws(
    () => compile({
      $defs: {
        MetaObj: { type: 'object', additionalProperties: { $ref: '#/$defs/MetaArr' } },
        MetaArr: { type: 'array', items: { $ref: '#/$defs/MetaObj' } },
      },
      type: 'object',
      properties: { metadata: { $ref: '#/$defs/MetaObj' } },
    }),
    /recursive metadata schema is forbidden/,
  );
  assert.throws(
    () => compile({
      type: 'object',
      properties: { metadata: { $ref: '#' } },
    }),
    /recursive metadata schema is forbidden/,
  );

  // 4. 扁平 metadata、菱形无环 DAG $ref、以及非 metadata 的递归 tree 节点均继续允许
  const validWithFlatMeta = compile({
    $defs: {
      Scalar: { type: ['string', 'number', 'boolean', 'null'] },
      TreeNode: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          children: { type: 'array', items: { $ref: '#/$defs/TreeNode' } },
          metadata: {
            type: 'object',
            properties: {
              author: { $ref: '#/$defs/Scalar' },
              source: { $ref: '#/$defs/Scalar' },
            },
            additionalProperties: { $ref: '#/$defs/Scalar' },
          },
        },
      },
    },
    $ref: '#/$defs/TreeNode',
  });
  assert.equal(validWithFlatMeta({
    id: 'root',
    metadata: { author: 'beiming', source: 'v4', rev: 2 },
    children: [{ id: 'child', metadata: { author: 'ok' }, children: [] }],
  }), true);
  assert.equal(validWithFlatMeta({ id: 'root', metadata: { nested: { disallowed: true } } }), false);
});
