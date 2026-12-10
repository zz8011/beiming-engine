// SPDX-License-Identifier: MIT
// 做法参考 pascalorg/editor@470a4857:packages/core/src/schema/base.ts:11-56
import { CoreError, plainRecord } from './errors.mjs';

let activeAllocator = null;
let fallbackCounter = 0;

function normalizeAllocator(seedOrCounter) {
  if (typeof seedOrCounter === 'function') return seedOrCounter;
  if (typeof seedOrCounter === 'number') {
    if (!Number.isSafeInteger(seedOrCounter) || seedOrCounter < 0) {
      throw new CoreError({
        code: 'INVALID_ARGUMENT',
        path: '/idAllocator',
        received: seedOrCounter,
        expected: '非负安全整数计数起点',
      });
    }
    let counter = seedOrCounter;
    return prefix => `${prefix}_${counter++}`;
  }
  if (typeof seedOrCounter === 'string') {
    const seed = seedOrCounter.trim();
    if (!seed) {
      throw new CoreError({
        code: 'INVALID_ARGUMENT',
        path: '/idAllocator',
        received: seedOrCounter,
        expected: '非空种子字符串',
      });
    }
    let counter = 1;
    return prefix => `${prefix}_${seed}_${counter++}`;
  }
  if (plainRecord(seedOrCounter)) {
    const start = seedOrCounter.start ?? 1;
    const sep = seedOrCounter.sep ?? '_';
    const basePrefix = seedOrCounter.prefix ?? '';
    if (!Number.isSafeInteger(start) || start < 0 || typeof sep !== 'string' || typeof basePrefix !== 'string') {
      throw new CoreError({
        code: 'INVALID_ARGUMENT',
        path: '/idAllocator',
        received: seedOrCounter,
        expected: '{ start?: 非负整数, sep?: 字符串, prefix?: 字符串 }',
      });
    }
    let counter = start;
    return prefix => (basePrefix ? `${basePrefix}${sep}${prefix}${sep}${counter++}` : `${prefix}${sep}${counter++}`);
  }
  throw new CoreError({
    code: 'INVALID_ARGUMENT',
    path: '/idAllocator',
    received: seedOrCounter,
    expected: '非负整数计数起点、种子字符串、配置对象或分配器函数',
  });
}

export function allocateId(prefix = 'id') {
  if (typeof prefix !== 'string' || !prefix.trim()) {
    throw new CoreError({
      code: 'INVALID_ARGUMENT',
      path: '/idAllocator/prefix',
      received: prefix,
      expected: '非空 ID 前缀字符串',
    });
  }
  if (activeAllocator) {
    const allocated = activeAllocator(prefix);
    if (typeof allocated !== 'string' || !allocated.trim()) {
      throw new CoreError({
        code: 'INVALID_VALUE',
        path: '/idAllocator/result',
        received: allocated,
        expected: '分配器返回的非空字符串 ID',
      });
    }
    return allocated;
  }
  fallbackCounter += 1;
  return `${prefix}_${fallbackCounter}`;
}

export function hasActiveIdAllocator() {
  return activeAllocator !== null;
}

export function withIdAllocator(seedOrCounter, fn) {
  if (typeof fn !== 'function' || Object.prototype.toString.call(fn) === '[object AsyncFunction]') {
    throw new CoreError({
      code: 'INVALID_ARGUMENT',
      path: '/idAllocator/fn',
      received: typeof fn,
      expected: '同步回调函数',
    });
  }
  const nextAllocator = normalizeAllocator(seedOrCounter);
  const previousAllocator = activeAllocator;
  activeAllocator = nextAllocator;
  try {
    const result = fn();
    if (typeof result?.then === 'function') {
      Promise.resolve(result).catch(() => {});
      throw new CoreError({ code: 'INVALID_ARGUMENT', path: '/idAllocator/fn', expected: '同步回调返回值' });
    }
    return result;
  } finally {
    activeAllocator = previousAllocator;
  }
}
