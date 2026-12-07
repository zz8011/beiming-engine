// EXP-PR18-P2-1(b)：stitch.mjs 迁入的 assertNoTraps / assertPlainObject 独立回归。
// PR #18 删除 script-audio 时连带删掉了这组唯一覆盖；生产实现完好，这里把零陷阱校验的每一条拒收理由重新钉住，
// 任何一条被注释掉（变异 M5）都会立刻红灯。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CompError, assertNoTraps, assertPlainObject } from './index.mjs';

const isBad = (err) => err instanceof CompError && err.code === 'usage.bad-argument';

test('EXP-PR18-P2-1(b)：普通纯对象、数组与标量一律放行', () => {
  for (const value of [
    {}, { a: 1 }, { a: { b: [1, 2, { c: 3 }] } }, Object.create(null), [], [1, 2, 3],
    null, undefined, 0, 1, 'x', true, false, Number.NaN,
  ]) {
    assert.doesNotThrow(() => assertNoTraps(value, 'v'), `不应拒收 ${JSON.stringify(value) ?? String(value)}`);
  }
  assert.doesNotThrow(() => assertPlainObject({ a: 1, b: [2, { c: 3 }] }, 'v'));
  assert.doesNotThrow(() => assertPlainObject(Object.create(null), 'v'));
});

test('EXP-PR18-P2-1(b)：getter / setter 属性陷阱一律拒收（读取前先查描述符，throwing getter 不得被触发）', () => {
  let touched = false;
  const getter = { get a() { touched = true; throw new Error('getter 被触发'); } };
  assert.throws(() => assertNoTraps(getter, 'v'), isBad);
  assert.equal(touched, false, '不得先读值再校验，throwing getter 不能被触发');

  const setter = { set a(_v) { touched = true; } };
  assert.throws(() => assertNoTraps(setter, 'v'), isBad);
  assert.equal(touched, false);

  // 嵌套与数组元素同样拦。
  assert.throws(() => assertNoTraps({ outer: { get inner() { return 1; } } }, 'v'), isBad);
  assert.throws(() => assertNoTraps([{ get inner() { return 1; } }], 'v'), isBad);
  // Symbol 上的访问器同样拦。
  const sym = Symbol('s');
  const symAccessor = {};
  Object.defineProperty(symAccessor, sym, { get() { return 1; }, enumerable: true });
  assert.throws(() => assertNoTraps(symAccessor, 'v'), isBad);
  // 原型链上的访问器同样拦。
  const proto = { get inherited() { return 1; } };
  assert.throws(() => assertNoTraps(Object.create(proto), 'v'), isBad);
  // 不可枚举的访问器也不放过。
  const hidden = {};
  Object.defineProperty(hidden, 'h', { get() { return 1; }, enumerable: false });
  assert.throws(() => assertNoTraps(hidden, 'v'), isBad);
});

test('EXP-PR18-P2-1(b)：Proxy 一律拒收（本体与原型链上都不行）', () => {
  const proxy = new Proxy({ a: 1 }, {});
  assert.throws(() => assertNoTraps(proxy, 'v'), isBad);
  assert.throws(() => assertPlainObject(proxy, 'v'), isBad);
  assert.throws(() => assertNoTraps({ nested: proxy }, 'v'), isBad);
  assert.throws(() => assertNoTraps([proxy], 'v'), isBad);
  const proxiedProto = new Proxy({}, {});
  assert.throws(() => assertNoTraps(Object.create(proxiedProto), 'v'), isBad);
});

test('EXP-PR18-P2-1(b)：自定义原型与非法原型链一律拒收', () => {
  class Custom { constructor() { this.a = 1; } }
  assert.throws(() => assertNoTraps(new Custom(), 'v'), isBad);
  assert.throws(() => assertNoTraps(new Map(), 'v'), isBad);
  assert.throws(() => assertNoTraps(new Date(), 'v'), isBad);
  assert.throws(() => assertNoTraps(Object.create({ inherited: 1 }), 'v'), isBad);
  // 数组的原型必须是 Array.prototype。
  const fakeArray = Object.setPrototypeOf([], { evil: true });
  assert.throws(() => assertNoTraps(fakeArray, 'v'), isBad);
});

test('EXP-PR18-P2-1(b)：稀疏数组、多余属性与循环引用一律拒收', () => {
  const sparse = new Array(3);
  sparse[0] = 1;
  sparse[2] = 3;
  assert.throws(() => assertNoTraps(sparse, 'v'), isBad);
  const extra = [1, 2, 3];
  extra.leak = 'x';
  assert.throws(() => assertNoTraps(extra, 'v'), isBad);

  const cyclic = { a: 1 };
  cyclic.self = cyclic;
  assert.throws(() => assertNoTraps(cyclic, 'v'), isBad);
  const arrCycle = [];
  arrCycle.push(arrCycle);
  assert.throws(() => assertNoTraps(arrCycle, 'v'), isBad);
  // 同一对象在两处重复出现不算循环引用（seen 用完即删）。
  const shared = { a: 1 };
  assert.doesNotThrow(() => assertNoTraps({ x: shared, y: shared }, 'v'));
});

test('EXP-PR18-P2-1(b)：assertPlainObject 只收非空纯对象', () => {
  for (const value of [null, undefined, 0, 1, 'x', true, [], [1], new Map(), new Date(), () => {}]) {
    assert.throws(() => assertPlainObject(value, 'v'), isBad, `${String(value)} 必须被拒收`);
  }
  // 报错文案带得上 label，便于定位。
  assert.throws(() => assertPlainObject([], 'deliver 选项'), (err) => isBad(err) && /deliver 选项/.test(err.message));
});
