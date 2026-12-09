// 北冥引擎 · capabilities/1.0 与 L0 Router 单元测试。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildCapabilities,
  buildCapabilitiesRouter,
  CANONICAL_BACKEND_IDS,
  canonicalBackendId,
  CAPABILITIES_FORMAT,
  RENDER_MODES,
  ROUTER_TOKEN_LIMIT,
} from './capabilities.mjs';
import { estimateTokens } from './index/tokenizer.mjs';

test('capabilities/1.0 覆盖 4 renderMode、8 规范 backendId、5 能力域与边界声明', () => {
  const caps = buildCapabilities({ root: '.' });
  assert.equal(caps.format, CAPABILITIES_FORMAT);
  assert.deepEqual([...caps.renderModes], [...RENDER_MODES]);
  assert.equal(caps.renderModes.length, 4);

  const backendIds = caps.backends.map((b) => b.id);
  for (const id of CANONICAL_BACKEND_IDS) {
    assert.ok(backendIds.includes(id), `缺少规范后端: ${id}`);
  }
  assert.equal(caps.domains.length, 5);
  assert.deepEqual(
    caps.domains.map((d) => d.id),
    ['render', 'geometry3d', 'paint-dcc', 'audio', 'control-qa'],
  );
  assert.ok(caps.canDo.length >= 6);
  assert.ok(caps.cannotDo.length >= 5);
  assert.ok(caps.cannotDo.some((c) => c.id === 'no-bim-aec'));
  assert.ok(caps.cannotDo.some((c) => c.id === 'no-realtime-3d-gui-editor'));
  assert.ok(caps.cannotDo.some((c) => c.id === 'no-unapproved-paid-aigc'));
});

test('rejectedDirections 显式覆盖 #286 四项非商用音频权重与 #283 四项负优化否决', () => {
  const caps = buildCapabilities();
  const rejectedIds = new Set(caps.rejectedDirections.map((r) => r.id));

  for (const audioId of [
    'audio-weight:TangoFlux',
    'audio-weight:HunyuanVideo-Foley',
    'audio-weight:ThinkSound',
    'audio-weight:MMAudio',
  ]) {
    assert.ok(rejectedIds.has(audioId), `缺少 #286 否决权重: ${audioId}`);
  }

  for (const optId of [
    'opt-rejected:kuwahara-compute-smem',
    'opt-rejected:wp0.4-retain',
    'opt-rejected:wp1.1-merge',
    'opt-rejected:wp5-speculative',
  ]) {
    assert.ok(rejectedIds.has(optId), `缺少 #283 否决优化: ${optId}`);
  }

  assert.equal(caps.spendApprovalRequired.policy, 'D08/#518');
  assert.equal(caps.spendApprovalRequired.humanOnly, true);
  assert.equal(caps.spendApprovalRequired.mcpExposed, false);
  assert.equal(caps.spendApprovalRequired.refusalCode, 'AUTH_SPEND_APPROVAL_REQUIRED');
});

test('buildCapabilitiesRouter 严守 < 1,500 tok 硬预算并保留关键边界与否决清单', () => {
  const caps = buildCapabilities({
    root: '.',
    backends: [{ id: 'beiming-webgpu' }, { id: 'ext.custom-gpu' }],
    packs: [{ id: 'mit' }],
  });
  const router = buildCapabilitiesRouter(caps);
  const serialized = JSON.stringify(router);
  const tokens = estimateTokens(serialized);
  assert.ok(tokens < ROUTER_TOKEN_LIMIT, `Router 超出预算: ${tokens} >= ${ROUTER_TOKEN_LIMIT}`);
  assert.equal(router.view, 'router');
  assert.deepEqual(router.rejectedDirections.nonCommercialAudioWeights286, [
    'TangoFlux',
    'HunyuanVideo-Foley',
    'ThinkSound',
    'MMAudio',
  ]);
  assert.deepEqual(router.rejectedDirections.negativeOpts283, [
    'Kuwahara Compute+SMEM',
    'WP0.4 retain',
    'WP1.1 merge',
    'WP5',
  ]);
  assert.equal(router.spendApprovalRequired.mcpExposed, false);
  assert.ok(router.renderModes.external.includes('ext.custom-gpu'));
});

test('P1-2 原型链注入防护：canonicalBackendId 拒绝危险属性名且 buildCapabilities 不泄漏函数', () => {
  for (const id of ['constructor', '__proto__', 'prototype', 'toString', 'valueOf', 'hasOwnProperty']) {
    let out = null;
    assert.doesNotThrow(() => { out = canonicalBackendId(id); }, `canonicalBackendId(${id}) 不得抛错`);
    assert.notEqual(typeof out, 'function', `canonicalBackendId(${id}) 不得返回函数`);
    assert.ok(out === null || typeof out === 'string', `canonicalBackendId(${id}) 只能返回字符串或 null`);
  }
  assert.equal(canonicalBackendId('constructor'), null);
  assert.equal(canonicalBackendId('blender'), 'ext.blender');
  assert.equal(canonicalBackendId('pathtrace'), 'beiming-pt');

  const caps = buildCapabilities({ backends: ['constructor', '__proto__', 'toString', 'hasOwnProperty', 'valueOf'] });
  assert.ok(caps.backends.every((b) => typeof b.id === 'string'));
  assert.ok(!caps.backends.some((b) => b.id === 'constructor' || b.id === '__proto__' || b.id === 'toString'));
  assert.equal(JSON.stringify(caps).includes('[Function'), false, '不得序列化出函数');
});

test('零宿主路径与密钥泄漏：传入敏感 root 与 env 绝不出现在输出中', () => {
  const sentinelPath = '/opt/private-host-dir/studio-secret';
  const sentinelToken = 'sk-top-secret-token-99999';
  const caps = buildCapabilities({
    root: sentinelPath,
    env: {
      BEIMING_PT_BIN: `${sentinelPath}/pt-bin`,
      BEIMING_BLENDER: `${sentinelPath}/blender`,
      BEIMING_API_TOKEN: sentinelToken,
      FFMPEG: `${sentinelPath}/ffmpeg`,
    },
  });
  const router = buildCapabilitiesRouter(caps);
  const combined = JSON.stringify({ caps, router });
  assert.equal(combined.includes(sentinelPath), false, '宿主路径泄漏');
  assert.equal(combined.includes(sentinelToken), false, '密钥令牌泄漏');
  assert.equal(caps.runtimeHints.ffmpegConfigured, true);
  const pt = caps.backends.find((b) => b.id === 'beiming-pt');
  assert.equal(pt?.available, true);
});
