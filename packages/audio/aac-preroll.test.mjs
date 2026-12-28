// PR-E2：AAC_PREROLL_SAMPLES = 1024 与零尾缀裁剪原语单测。
// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AAC_PREROLL_SAMPLES,
  MAX_AAC_PREROLL_SAMPLES,
  computeAacPrerollPlan,
  normalizeAacPrerollSamples,
  trimAacPrerollSamples,
} from './index.mjs';

test('PR-E2 AAC_PREROLL_SAMPLES 标准常量与确定性零尾缀裁剪计划', () => {
  assert.equal(AAC_PREROLL_SAMPLES, 1024);
  assert.equal(normalizeAacPrerollSamples(), 1024);
  assert.equal(normalizeAacPrerollSamples(0), 0);
  assert.equal(normalizeAacPrerollSamples(2048), 2048);

  const plan = computeAacPrerollPlan(48000);
  assert.equal(plan.aacPrerollSamples, 1024);
  assert.equal(plan.targetSamples, 48000);
  assert.equal(plan.preTrimSamples, 49024);
  assert.equal(plan.trimStartSample, 1024);
  assert.equal(plan.trimEndSample, 49024);
  assert.equal(plan.trimmedSamples, 48000);
  assert.equal(plan.tailErrorSamples, 0);

  // 模拟含 1024 前置延迟 + 48000 有效载荷 + 128 尾部帧填充的解码缓冲
  const decoded = new Float32Array(1024 + 48000 + 128);
  for (let i = 0; i < 48000; i++) decoded[1024 + i] = (i % 97) / 97;
  const trimmed = trimAacPrerollSamples(decoded, 48000);
  assert.equal(trimmed.length, 48000, '裁剪后尾缀误差必须严格为 0 样本');
  assert.equal(trimmed[0], decoded[1024]);
  assert.equal(trimmed[47999], decoded[1024 + 47999]);
});

test('PR-E2 aacPrerollSamples 负测：负数/浮点/NaN/Infinity/超界/溢出/短缓冲一律 fail-closed', () => {
  for (const bad of [-1, -1024, 1.5, NaN, Infinity, -Infinity, '1024', null, MAX_AAC_PREROLL_SAMPLES + 1]) {
    assert.throws(() => normalizeAacPrerollSamples(bad), RangeError, `非法 aacPrerollSamples=${String(bad)} 必拒`);
    assert.throws(() => computeAacPrerollPlan(48000, { aacPrerollSamples: bad }), RangeError);
  }
  assert.throws(() => computeAacPrerollPlan(0), RangeError);
  assert.throws(() => computeAacPrerollPlan(-100), RangeError);
  assert.throws(() => computeAacPrerollPlan(Number.MAX_SAFE_INTEGER, { aacPrerollSamples: 1024 }), RangeError);
  assert.throws(() => trimAacPrerollSamples(new Float32Array(1024 + 100), 200), RangeError);
});
