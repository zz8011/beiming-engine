// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import test from 'node:test';
import { allocateId, hasActiveIdAllocator, withIdAllocator } from './id-allocator.mjs';

test('缺省计数分配递增且前缀非法时按规范报错', () => {
  assert.equal(hasActiveIdAllocator(), false);
  const a = allocateId('shot');
  const b = allocateId('shot');
  assert.match(a, /^shot_\d+$/);
  assert.match(b, /^shot_\d+$/);
  assert.notEqual(a, b);
  for (const bad of ['', '   ', 42, null]) {
    assert.throws(() => allocateId(bad), { name: 'CoreError', code: 'INVALID_ARGUMENT', path: '/idAllocator/prefix' });
  }
  assert.match(allocateId(), /^id_\d+$/);
});

test('withIdAllocator 支持数字/种子/配置/函数四种起点且作用域结束恢复', () => {
  assert.equal(hasActiveIdAllocator(), false);
  assert.deepEqual(withIdAllocator(7, () => [allocateId('n'), allocateId('n'), allocateId('m')]), ['n_7', 'n_8', 'm_9']);
  assert.equal(hasActiveIdAllocator(), false);
  assert.deepEqual(withIdAllocator('take', () => [allocateId('s'), allocateId('s')]), ['s_take_1', 's_take_2']);
  assert.deepEqual(withIdAllocator({ prefix: 'v4', sep: '-', start: 10 }, () => [allocateId('a'), allocateId('b')]), ['v4-a-10', 'v4-b-11']);
  assert.equal(withIdAllocator(prefix => `fixed_${prefix}`, () => allocateId('x')), 'fixed_x');
  assert.equal(hasActiveIdAllocator(), false);
});

test('非法分配器入参与非法返回值按规范报错，异常后仍恢复作用域', () => {
  for (const bad of [-1, 1.5, '', '   ', { start: -2 }, { sep: 3 }]) {
    assert.throws(() => withIdAllocator(bad, () => {}), { name: 'CoreError', code: 'INVALID_ARGUMENT', path: '/idAllocator' });
  }
  assert.throws(() => withIdAllocator(0, 'not-fn'), { name: 'CoreError', code: 'INVALID_ARGUMENT', path: '/idAllocator/fn' });
  assert.throws(() => withIdAllocator(() => '', () => allocateId('z')), { name: 'CoreError', code: 'INVALID_VALUE', path: '/idAllocator/result' });
  assert.equal(hasActiveIdAllocator(), false);
  const outer = withIdAllocator(1, () => {
    assert.throws(() => withIdAllocator(() => null, () => allocateId('inner')), { name: 'CoreError', code: 'INVALID_VALUE', path: '/idAllocator/result' });
    return allocateId('outer');
  });
  assert.equal(outer, 'outer_1');
  assert.equal(hasActiveIdAllocator(), false);
});

test('异步回调在调用前拒绝，返回 Promise 时恢复外层分配器', () => {
  const error = { name: 'CoreError', code: 'INVALID_ARGUMENT', path: '/idAllocator/fn' };
  let entered = false;
  withIdAllocator(3, () => {
    assert.throws(() => withIdAllocator(8, async () => { entered = true; }), error);
    assert.equal(entered, false);
    assert.throws(() => withIdAllocator(8, () => Promise.resolve(1)), error);
    assert.equal(allocateId(), 'id_3');
  });
  assert.equal(hasActiveIdAllocator(), false);
});
