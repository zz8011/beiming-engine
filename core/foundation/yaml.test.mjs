// core/foundation/yaml.mjs 的单测：只认本仓真实用到的 YAML 子集，锚点 / 别名 / 标签 / 多文档必须报错。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import assert from 'node:assert/strict';
import test from 'node:test';
import { YamlError, isMap, isPair, isScalar, isSeq, parse, parseDocument } from './yaml.mjs';

test('块映射、块序列与嵌套', () => {
  assert.deepEqual(parse('a: 1\nb:\n  - x\n  - y\n'), { a: 1, b: ['x', 'y'] });
  assert.deepEqual(parse('steps:\n  - name: a\n    with:\n      k: v\n  - name: b\n'), {
    steps: [{ name: 'a', with: { k: 'v' } }, { name: 'b' }],
  });
  assert.deepEqual(parse('key:\n- a\n- b\n'), { key: ['a', 'b'] }, '序列可以与键同列');
  assert.deepEqual(parse('a:\n  - - 1\n    - 2\n'), { a: [[1, 2]] }, '嵌套序列');
});

test('标量类型：布尔 / 数字 / null / 字符串，on 与版本号保持字符串', () => {
  assert.deepEqual(parse('a: true\nb: false\nc: null\nd: ~\ne: 1.5\nf: -3\ng: 0x1f\nh: 1.2.3\ni: on\nj: ubuntu-24.04\nk:\n'), {
    a: true, b: false, c: null, d: null, e: 1.5, f: -3, g: 31, h: '1.2.3', i: 'on', j: 'ubuntu-24.04', k: null,
  });
});

test('引号、转义与行尾注释', () => {
  assert.deepEqual(parse('a: "x # y"\nb: \'it\'\'s\'\nc: "tab\\there"\nd: "A"\n'), { a: 'x # y', b: "it's", c: 'tab\there', d: 'A' });
  assert.deepEqual(parse("# 整行注释\na: 1 # 行尾注释\n# 中间注释\nb: 2\n"), { a: 1, b: 2 });
  assert.deepEqual(parse("a: don't stop # c\n"), { a: "don't stop" }, '平铺标量里的撇号不是引号');
  assert.deepEqual(parse('a: http://x/y\n'), { a: 'http://x/y' }, '冒号后不跟空白就不是键');
});

test('块标量：字面量、折叠与三种截断', () => {
  assert.deepEqual(parse('run: |\n  line1\n  line2\nnext: 1\n'), { run: 'line1\nline2\n', next: 1 });
  assert.deepEqual(parse('run: |-\n  line1\n  line2\nnext: 1\n'), { run: 'line1\nline2', next: 1 });
  assert.deepEqual(parse('run: >-\n  a b\n  c d\nnext: 1\n'), { run: 'a b c d', next: 1 });
  assert.deepEqual(parse('run: |+\n  a\n\nnext: 1\n'), { run: 'a\n\n', next: 1 });
  assert.deepEqual(parse('run: |\n  a: b\n  # 不是注释\n  - 不是序列\nnext: 2\n'), { run: 'a: b\n# 不是注释\n- 不是序列\n', next: 2 });
});

test('流式集合与多行平铺标量', () => {
  assert.deepEqual(parse('a: [1, 2, "x, y"]\nb: {c: 1, d: e}\n'), { a: [1, 2, 'x, y'], b: { c: 1, d: 'e' } });
  assert.deepEqual(parse('a: one\n  two\nb: 3\n'), { a: 'one two', b: 3 });
});

test('YAML 1.2 的 JSON 子集：根流式集合与冒号后无空白的引号键', () => {
  const compact = '{"a":{"b":"c"},"d":[1,true,null],"e":"x:y"}';
  assert.deepEqual(parse(compact), { a: { b: 'c' }, d: [1, true, null], e: 'x:y' });
  assert.deepEqual(parse('[{"a":1},2,false]'), [{ a: 1 }, 2, false]);
  assert.deepEqual(parse('"a":1\n\'b\':{"c":2}\n'), { a: 1, b: { c: 2 } });
  assert.deepEqual(parseDocument(compact, { schema: 'failsafe', stringKeys: true }).toJS(), {
    a: { b: 'c' }, d: ['1', 'true', 'null'], e: 'x:y',
  });
});

test('根流式集合优先于键拆分，支持带空格 JSON、序列项与跨行格式化 JSON', () => {
  assert.deepEqual(parse('{a: 1}'), { a: 1 });
  assert.deepEqual(parse('{"a": 1, "b": 2}'), { a: 1, b: 2 });
  assert.deepEqual(parse('[{"a": 1}]'), [{ a: 1 }]);
  assert.deepEqual(parse('- {a: 1}\n- {b: 2}\n'), [{ a: 1 }, { b: 2 }]);
  assert.deepEqual(parse('{\n  "a": 1,\n  "b": [2, 3]\n}'), { a: 1, b: [2, 3] });
  assert.deepEqual(parse('verify: {\n  "parity": {"truth": "lab://synthetic/truth"}\n}\n'), {
    verify: { parity: { truth: 'lab://synthetic/truth' } },
  });
});

test('流式映射查重、引号闭合、单引号注释与严格十六进制转义', () => {
  assert.throws(() => parse('{"a":1,"a":2}'), /重复的键 a/);
  assert.throws(() => parse('verify: {parity: {truth: first, truth: second}}'), /重复的键 truth/);
  for (const source of ['truth: "abc', 'truth: "abc\\', 'a: {k: "unterminated}']) {
    assert.throws(() => parse(source), YamlError, source);
  }
  assert.deepEqual(parse("note: 'it''s # not a comment'\n"), { note: "it's # not a comment" });
  for (const source of ['a: "\\uhello"', 'a: "\\xZZ"']) assert.throws(() => parse(source), YamlError);
  assert.equal(parse('a: "\\u0041\\x42"').a, 'AB');
});

test('跨行流式集合去除注释，保留标量里的撇号、转义与井号', () => {
  for (const [source, expected] of [
    ['verify: {\n  parity: {\n    # laboratory reference\n    truth: "lab://synthetic/truth"\n  }\n}',
      { verify: { parity: { truth: 'lab://synthetic/truth' } } }],
    ['verify: {\n  parity: { truth: "x" } # note with [unclosed\n}', { verify: { parity: { truth: 'x' } } }],
    ["{ note: don't break, ok: true }", { note: "don't break", ok: true }],
    [`{ a: "say \\" # [", b: 'it''s # }', c: tag#id }`, { a: 'say " # [', b: "it's # }", c: 'tag#id' }],
  ]) {
    const doc = parseDocument(source);
    assert.deepEqual(doc.errors, []);
    assert.deepEqual(doc.toJS(), expected);
  }
  const [error] = parseDocument('a: [\n  {x: 1]\n}').errors;
  assert.ok(error instanceof YamlError);
  assert.equal(error.line, 2);
});

test('parseDocument 将引号和转义错误记录到对应行', () => {
  for (const source of ['truth: "abc', 'truth: "\\uhello"', 'truth: "\\xZZ"', 'truth: {"key": "\\xZZ"}']) {
    const doc = parseDocument(`ok: 1\n${source}`);
    assert.ok(doc.errors[0] instanceof YamlError);
    assert.equal(doc.errors[0].line, 2);
    assert.throws(() => parse(`ok: 1\n${source}`), { name: 'YamlError', line: 2 });
  }
});

test('空块标量在后继键与文件结尾处按 clip、strip、keep 保留空行', () => {
  for (const header of ['|', '>']) {
    for (const suffix of ['', '-', '+']) {
      for (const blanks of ['', '\n', '\n\n']) {
        const expected = suffix === '+' ? blanks : '';
        assert.deepEqual(parse(`a: ${header}${suffix}\n${blanks}b: 1\n`), { a: expected, b: 1 });
        assert.deepEqual(parse(`a: ${header}${suffix}\n${blanks}`), { a: expected });
      }
    }
  }
});

test('深度上限、流式与块序列标签拒收、块标量边界和安全十六进制整数', () => {
  const deepFlow = `${'['.repeat(70)}1${']'.repeat(70)}`;
  const deepBlock = Array.from({ length: 70 }, (_, n) => `${' '.repeat(n * 2)}a:`).join('\n');
  assert.throws(() => parse(deepFlow), YamlError);
  assert.throws(() => parse(deepBlock), YamlError);
  assert.throws(() => parse('a: [*alias, &anch 1, !!str 2]'), YamlError);
  assert.throws(() => parse('- *alias\n- !!str 1\n'), YamlError);
  assert.deepEqual(parse('a: |\nb: 1\n'), { a: '', b: 1 });
  assert.deepEqual(parse('- |\n  hello\n'), ['hello\n']);
  const hex = '0x20000000000001';
  assert.equal(parse(`a: ${hex}`).a, hex);
});

test('failsafe：标量一律当字符串', () => {
  const doc = parseDocument('a: 1\nb: true\nc:\nd: [1, 2]\n', { schema: 'failsafe', stringKeys: true });
  assert.deepEqual(doc.errors, []);
  assert.deepEqual(doc.warnings, []);
  assert.deepEqual(doc.toJS(), { a: '1', b: 'true', c: '', d: ['1', '2'] });
});

test('重复键、锚点、别名、标签与多文档一律报错', () => {
  assert.throws(() => parse('a: 1\na: 2\n'), /重复的键 a/);
  assert.throws(() => parse('a: &x 1\nb: *x\n'), YamlError);
  assert.throws(() => parse('a: !!str 1\n'), YamlError);
  assert.throws(() => parse('---\na: 1\n'), /不支持多文档/);
  const doc = parseDocument('a: 1\na: 2\n');
  assert.equal(doc.errors.length, 1);
  assert.equal(doc.errors[0].line, 2, '错误带 1 起的行号');
  assert.doesNotThrow(() => parseDocument('a: 1\na: 2\n', { uniqueKeys: false }), '关掉 uniqueKeys 后重复键不报错');
});

test('文档 AST：isMap / isPair / isScalar / isSeq 可遍历', () => {
  const doc = parseDocument('scripts:\n  setup: node x\nshared:\n  - node_modules\n  - .venv\n');
  assert.deepEqual(doc.errors, []);
  assert.ok(isMap(doc.contents));
  const [scripts, shared] = doc.contents.items;
  assert.ok(isPair(scripts) && isScalar(scripts.key));
  assert.equal(scripts.key.value, 'scripts');
  assert.ok(isMap(scripts.value));
  assert.ok(isSeq(shared.value));
  assert.deepEqual(shared.value.items.map((item) => item.value), ['node_modules', '.venv']);
  assert.deepEqual(doc.toJS(), { scripts: { setup: 'node x' }, shared: ['node_modules', '.venv'] });
});

test('原型污染：危险键一律拒绝，对象原型不被写脏', () => {
  for (const key of ['__proto__', 'constructor', 'prototype']) assert.throws(() => parse(`${key}:\n  polluted: true\n`), /不安全的键/);
  for (const key of ['__proto__', 'constructor', 'prototype']) assert.throws(() => parse(`{"safe":{"${key}":1}}`), /不安全的键/);
  assert.throws(() => parse('{"__proto__":1}'), /不安全的键/);
  assert.equal({}.polluted, undefined);
});

test('EXP-PR17-R3-P2-2：平铺标量里的未加引号 ": " 一律报错（failsafe 与 strict 都拦）', () => {
  // 核心回归：`run: echo status: ready` 以前被静默切成 run="echo status" 再冒出个 status 键。
  assert.throws(() => parse('run: echo status: ready', { strict: true }), YamlError);
  assert.throws(() => parse('run: echo status: ready'), /平铺标量里不能出现未加引号的/);
  assert.throws(() => parse('run: echo status: ready', { schema: 'failsafe' }), /平铺标量里不能出现未加引号的/);
  // parseDocument 记录进 doc.errors，不抛。
  const doc = parseDocument('run: echo status: ready\n');
  assert.equal(doc.errors.length, 1);
  assert.equal(doc.errors[0].line, 1);
  assert.match(doc.errors[0].message, /平铺标量里不能出现未加引号的/);
  // 其它形态：多行平铺标量拼出 ": "、流式值、冒号后是制表符。
  assert.throws(() => parse('run: echo status:\n  ready\n'), /平铺标量里不能出现未加引号的/);
  assert.throws(() => parse('run: [echo status: ready]\n'), /平铺标量里不能出现未加引号的/);
  assert.throws(() => parse('run: echo status:\tready\n'), /平铺标量里不能出现未加引号的/);
  assert.throws(() => parse('run: echo status: ready\n', { schema: 'failsafe' }), YamlError);
  // 序列项与根节点上的 `echo status: ready` 按 YAML 1.2 本来就是映射（键里没有 ": "），不算平铺标量，不误报。
  assert.deepEqual(parse('steps:\n  - echo status: ready\n'), { steps: [{ 'echo status': 'ready' }] });
  assert.deepEqual(parse('echo status: ready\n'), { 'echo status': 'ready' });
});

test('EXP-PR17-R3-P2-2：合法写法零误杀——URL、时间、带引号字符串与冒号在末尾', () => {
  assert.equal(parse('url: https://example.com/a:b\n').url, 'https://example.com/a:b');
  assert.equal(parse('at: 12:30:45\n').at, '12:30:45');
  assert.equal(parse('scheme: a:b\n').scheme, 'a:b');
  assert.equal(parse('run: "echo status: ready"\n').run, 'echo status: ready');
  assert.equal(parse("run: 'echo status: ready'\n").run, 'echo status: ready');
  assert.equal(parse('run: |\n  echo status: ready\n').run, 'echo status: ready\n', '块标量不受影响');
  assert.equal(parse('note: don\'t panic\n').note, "don't panic", '撇号不会误开引号');
  assert.equal(parse('trailing: ends with colon:\n').trailing, 'ends with colon:');
  assert.equal(parse('url: https://example.com\n', { schema: 'failsafe' }).url, 'https://example.com');
  assert.deepEqual(parse('{"a": "b: c"}\n'), { a: 'b: c' });
  assert.deepEqual(parse('a: "b: c"\nd: \'e: f\'\n'), { a: 'b: c', d: 'e: f' });
});

test('PR20-R2-P2-2：平铺标量内嵌引号后的 ": " 不再放行（strict 与 failsafe 都拦）', () => {
  // 整段带引号的标量由 resolveScalar 处理；进入 findPlainColonSpace 的只可能是平铺标量，
  // 中途的引号不是标量引号，`echo "status: ready"` 里的 ": " 同样要拦下。
  assert.throws(() => parse('run: echo "status: ready"', { strict: true }), YamlError);
  assert.throws(() => parse('run: echo "status: ready"'), /平铺标量里不能出现未加引号的/);
  assert.throws(() => parse('run: echo "status: ready"', { schema: 'failsafe' }), /平铺标量里不能出现未加引号的/);
  assert.throws(() => parse("run: echo 'status: ready'"), YamlError);
  assert.throws(() => parse('run: echo "a" && echo "status: ready"'), YamlError);
  // parseDocument 记录进 doc.errors，不抛。
  const doc = parseDocument('run: echo "status: ready"\n');
  assert.equal(doc.errors.length, 1);
  assert.match(doc.errors[0].message, /平铺标量里不能出现未加引号的/);
  // 整段加引号的写法照旧零误杀。
  assert.equal(parse("run: 'echo \"status: ready\"'\n").run, 'echo "status: ready"');
  assert.equal(parse('run: echo "status:ready"\n').run, 'echo "status:ready"', '冒号后不跟空白仍放行');
  assert.equal(parse("note: don't panic\n").note, "don't panic", '撇号不误开引号');
});
