import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { URL } from 'node:url';
import {
  POLICY_TABLES, decodePolicyTable, encodePolicyTable, evalInt8Mlp, formatPolicyTables,
  loadPolicy, policyInputInRange, policyTableBytes, quantizePolicyInput,
} from '../../engine/form/policy-mlp.js';

const TOY = {
  dims: [3, 4, 2],
  weights: [[12, -7, 33, 0, 127, -127, -45, 9, 1, 100, -3, 64], [5, -20, 77, -1, -90, 11, 0, 42]],
  scales: [0.0003, 0.0021],
  biases: [[0.25, -0.5, 0.125, 0.03], [-0.2, 0.7]],
  inputLo: [0, -127, -10],
  inputHi: [127, 127, 127],
};
const WEIGHTS = 'DPkhAH+B0wkBZP1ABexN/6YLACpSSZ05AACAPgAAAL8AAAA+j8L1PCegCTvNzEy+MzMzPw==';
const RANGE = 'AIH2f39/';
const ENTRY = { dims: [3, 4, 2], weights: WEIGHTS, range: RANGE };
const START = '// === POLICY_WEIGHTS_START ===\n';
const END = '// === POLICY_WEIGHTS_END ===\n';
const OPEN = 'export const POLICY_TABLES = Object.freeze({\n';
const CLOSE = '});\n';

function throwsRange(fn, message) {
  assert.throws(fn, { name: 'RangeError', message });
}

test('六种结构的字节数与宽度边界', () => {
  for (const [dims, bytes] of [
    [[16, 32, 16, 1], 1248], [[16, 32, 16, 12], 1468], [[12, 24, 12, 1], 748],
    [[14, 24, 12, 1], 796], [[16, 24, 12, 1], 844], [[12, 16, 8, 4], 476],
  ]) assert.strictEqual(policyTableBytes(dims), bytes);
  for (const dims of [[3], [3, 0], [3, 2.5], [3, 257], Array(9).fill(1), Array(2), null]) {
    throwsRange(() => policyTableBytes(dims), '网络结构必须是 2 到 8 项、每项 1 到 256 的整数');
  }
});

test('权重和输入范围按已知字节编码，解码保留各层的数值与类型', () => {
  const encoded = encodePolicyTable(TOY);
  assert.deepStrictEqual(encoded, ENTRY);
  assert.notStrictEqual(encoded.dims, TOY.dims);
  const table = decodePolicyTable(ENTRY);
  assert.strictEqual(table.bytes, 52);
  assert.deepStrictEqual(table.dims, TOY.dims);
  assert.notStrictEqual(table.dims, ENTRY.dims);
  assert.deepStrictEqual(table.weights, TOY.weights.map(layer => Int8Array.from(layer)));
  assert.deepStrictEqual(table.scales, TOY.scales.map(Math.fround));
  assert.deepStrictEqual(table.biases, TOY.biases.map(layer => Float32Array.from(layer)));
  assert.deepStrictEqual(table.inputLo, Int8Array.of(0, -127, -10));
  assert.deepStrictEqual(table.inputHi, Int8Array.of(127, 127, 127));
  const copy = decodePolicyTable(ENTRY);
  assert.deepStrictEqual(copy, table);
  for (const key of ['dims', 'scales', 'weights', 'biases', 'inputLo', 'inputHi']) {
    assert.notStrictEqual(copy[key], table[key]);
  }
  for (const key of ['weights', 'biases']) {
    for (let l = 0; l < table[key].length; l++) assert.notStrictEqual(copy[key][l].buffer, table[key][l].buffer);
  }
  assert.notStrictEqual(copy.inputLo.buffer, table.inputLo.buffer);
  assert.notStrictEqual(copy.inputHi.buffer, table.inputHi.buffer);
});

test('七组特征逐项核对量化、两次求值、输入原值和训练范围', () => {
  const table = decodePolicyTable(ENTRY);
  for (const [features, input, first, second, inRange] of [
    [[0, 0, 0], [0, 0, 0], 0.5286999940872192, -0.723800003528595, true],
    [[0.5, -0.5, 1], [64, -64, 127], 0.16329999268054962, 0.5613999962806702, true],
    [[1, 1, 1], [127, 127, 127], 0.10029999911785126, 1.6953999996185303, true],
    [[0.25, 0.75, -0.04], [32, 95, -5], -4.664599418640137, 4.685799598693848, true],
    [[0.1, -0.9, 0.3], [13, -114, 38], 0.02049998939037323, -1.253000020980835, true],
    [[2, 0, 0], [127, 0, 0], -0.2168000042438507, 7.201599597930908, false],
    [[0, 0, -0.2], [0, 0, -25], -0.1412000060081482, 1.0233999490737915, false],
  ]) {
    const before = features.slice();
    assert.deepStrictEqual(quantizePolicyInput(features), Int32Array.from(input));
    const output = evalInt8Mlp(table, features);
    assert.ok(output instanceof Float64Array);
    assert.strictEqual(output.length, 2);
    assert.strictEqual(output[0], first);
    assert.strictEqual(output[1], second);
    assert.deepStrictEqual(evalInt8Mlp(table, features), output);
    assert.strictEqual(policyInputInRange(table, features), inRange);
    assert.deepStrictEqual(features, before);
  }
  assert.deepStrictEqual(evalInt8Mlp(table, Float32Array.of(0.5, -0.5, 1)), evalInt8Mlp(table, [0.5, -0.5, 1]));
  assert.deepStrictEqual(table, decodePolicyTable(ENTRY));
});

test('半整数远离零取整；非有限乘积按零求值且超出范围', () => {
  const table = decodePolicyTable(ENTRY);
  assert.deepStrictEqual(quantizePolicyInput([0.5, -0.5, 2, -3, NaN, Infinity]), Int32Array.of(64, -64, 127, -127, 0, 0));
  for (const x of [NaN, Infinity, -Infinity, Number.MAX_VALUE]) {
    assert.strictEqual(policyInputInRange(table, [x, 0, 0]), false);
    assert.deepStrictEqual(evalInt8Mlp(table, [x, 0, 0]), evalInt8Mlp(table, [0, 0, 0]));
  }
  assert.strictEqual(policyInputInRange(table, [0, -1, -10 / 127]), true);
  assert.strictEqual(policyInputInRange(table, [0, -2, 0]), false);
});

test('单层权重后从奇数字节读缩放，乘积先舍入才能与偏置抵消', () => {
  const table = decodePolicyTable(encodePolicyTable({
    dims: [1, 1], weights: [[3]], scales: [0.1], biases: [[-0.3]], inputLo: [-127], inputHi: [127],
  }));
  assert.strictEqual(evalInt8Mlp(table, [1 / 127])[0], 0);
});

test('拒绝错误的特征宽度、分层参数和输入范围', () => {
  const table = decodePolicyTable(ENTRY);
  throwsRange(() => evalInt8Mlp(table, [0, 0]), '特征个数与网络输入宽度不符');
  throwsRange(() => policyInputInRange(table, [0, 0, 0, 0]), '特征个数与网络输入宽度不符');
  const reject = (patch, message) => throwsRange(() => encodePolicyTable({ ...TOY, ...patch }), message);
  reject({ weights: [] }, '权重个数与网络结构不符');
  reject({ weights: [TOY.weights[0].slice(1), TOY.weights[1]] }, '权重个数与网络结构不符');
  for (const weight of [128, 1.5]) {
    reject({ weights: [TOY.weights[0].with(0, weight), TOY.weights[1]] }, '权重必须是 -127 到 127 的整数');
  }
  for (const scales of [[], ...[0, NaN, Number.MAX_VALUE, Number.MIN_VALUE].map(x => [1, x])]) {
    reject({ scales }, '每层缩放必须是有限正数');
  }
  for (const biases of [[], [TOY.biases[0], [0]], [TOY.biases[0], [NaN, 0]], [TOY.biases[0], [0, Number.MAX_VALUE]]]) {
    reject({ biases }, '偏置个数或数值不对');
  }
  const message = '输入范围必须是 -127 到 127 的整数且下限不大于上限';
  reject({ inputLo: [0, -127, -128] }, message);
  reject({ inputLo: [0, -127, 1], inputHi: [127, 127, 0] }, message);
  reject({ inputHi: [127, 127, 1.5] }, message);
  reject({ inputHi: [] }, message);
});

test('损坏的编码和截短的字节段各自给出长度错误', () => {
  for (const weights of [WEIGHTS.slice(0, -4), '?']) {
    throwsRange(() => decodePolicyTable({ ...ENTRY, weights }), '策略权重表长度与网络结构不符');
  }
  throwsRange(() => decodePolicyTable({ ...ENTRY, range: btoa('ab') }), '策略输入范围表长度与网络结构不符');
});

test('整段源码逐字节可重写，表名使用码点顺序', () => {
  const toy = encodePolicyTable(TOY);
  const row = name => `  ${name}: Object.freeze({ dims: [3, 4, 2], weights: '${WEIGHTS}', range: '${RANGE}' }),\n`;
  assert.strictEqual(formatPolicyTables({}), START + OPEN + CLOSE + END);
  assert.strictEqual(formatPolicyTables({ toy }), START + OPEN + row('toy') + CLOSE + END);
  assert.strictEqual(formatPolicyTables({ b: toy, a: toy }), START + OPEN + row('a') + row('b') + CLOSE + END);
  for (const name of ['Toy', '1a', 'a-b']) {
    throwsRange(() => formatPolicyTables({ [name]: toy }), '策略名只能用小写字母开头的字母和数字');
  }
  throwsRange(() => formatPolicyTables({ toy: { ...toy, range: '?' } }), '策略输入范围表长度与网络结构不符');
  assert.ok(Object.isFrozen(POLICY_TABLES));
  assert.strictEqual(loadPolicy('nope'), null);
  assert.strictEqual(loadPolicy('constructor'), null);
});

test('源码中只有一对标记，替换为非空表后按名共享解码结果', async () => {
  const source = readFileSync(new URL('../../engine/form/policy-mlp.js', import.meta.url), 'utf8');
  for (const marker of [START, END]) assert.strictEqual(source.split(marker.trimEnd()).length - 1, 1);
  assert.ok(source.includes('\n' + START));
  const section = source.slice(source.indexOf(START), source.indexOf(END) + END.length);
  assert.strictEqual(section, formatPolicyTables(POLICY_TABLES));
  const rewritten = source.replace(section, formatPolicyTables({ toy: ENTRY }));
  const module = await import(`data:text/javascript;charset=utf-8,${encodeURIComponent(rewritten)}`);
  assert.ok(Object.isFrozen(module.POLICY_TABLES.toy));
  assert.deepStrictEqual(module.loadPolicy('toy'), decodePolicyTable(ENTRY));
  assert.strictEqual(module.loadPolicy('toy'), module.loadPolicy('toy'));
});

test('内置凸包策略的结构与权重字节数', () => {
  const hull = loadPolicy('hull');
  assert.deepStrictEqual(hull.dims, [16, 32, 16, 1]);
  assert.strictEqual(hull.bytes, 1248);
});
