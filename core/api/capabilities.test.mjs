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
  inspectFor3d,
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
      BEIMING_MINIMAX_KEY: sentinelToken,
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

// 共享元数据深冻结，防止就地变异污染后续调用（排在文件末尾确保隔离）。
test('EXP-PR59-P2-2: 共享元数据深冻结，就地变异 cannotDo / backend.aov 抛 TypeError 且不污染后续调用', () => {
  const caps = buildCapabilities();
  assert.throws(() => { caps.cannotDo[0].refusalCode = 'POLLUTED'; }, TypeError);
  assert.throws(() => { caps.canDo[0].backends.push('POLLUTED'); }, TypeError);
  assert.throws(() => { caps.domains[0].keyCapabilities.push('POLLUTED'); }, TypeError);
  const webgpu = caps.backends.find((b) => b.id === 'beiming-webgpu');
  assert.throws(() => { webgpu.aov.push('POLLUTED'); }, TypeError);
  assert.throws(() => { webgpu.aov[0] = 'POLLUTED'; }, TypeError);
  assert.throws(() => { webgpu.sceneQuery[0] = 'POLLUTED'; }, TypeError);

  const again = buildCapabilities();
  assert.deepEqual(again.backends.find((b) => b.id === 'beiming-webgpu').aov, ['depth', 'normal', 'objectId']);
  assert.equal(JSON.stringify(buildCapabilitiesRouter(again)).includes('POLLUTED'), false, '变异不得经模块级常量污染后续调用');
});

// Router 硬预算 < 1,500 tok，海量注入后端与 packProviders 均按需裁剪并保留完整 capabilities 视图。
test('EXP-PR59-P2-3: 250 个注入后端时 Router 仍 < 1,500 tok，完整清册保留在 capabilities 视图', () => {
  const injected = Array.from({ length: 250 }, (_, i) => ({ id: `ext.injected-backend-${i}` }));
  const caps = buildCapabilities({ backends: injected });
  assert.equal(caps.backends.length, 250 + CANONICAL_BACKEND_IDS.length, '完整后端清册不得被裁剪');
  const router = buildCapabilitiesRouter(caps);
  const tokens = estimateTokens(JSON.stringify(router));
  assert.ok(tokens < ROUTER_TOKEN_LIMIT, `Router 超出硬预算: ${tokens} >= ${ROUTER_TOKEN_LIMIT}`);
  assert.equal(router.nextStep, undefined, '超限后先摘除 nextStep');
  assert.ok(router.renderModes['stylized-raster'].includes('beiming-webgpu'), '规范后端不得被兜底裁剪掉');
  assert.ok(router.renderModes.external.some((id) => id.startsWith('ext.blender')), '规范外部后端同样保留');
  const kept = router.renderModes.external.filter((id) => id.startsWith('ext.injected-backend-')).length;
  assert.equal(router.renderModesOmitted + kept, 250, '收起与保留的注入后端数量守恒');
  assert.ok(router.renderModesOmitted > 0, '确实发生了兜底裁剪');
  assert.ok(kept > 0, '只裁到回到硬预算为止，不整段丢弃');

  // 250 注入后端 + 250 packProviders 同时超限时，packProviders 同样兜底裁剪至 < 1,500 tok。
  const packs = Array.from({ length: 250 }, (_, i) => ({ id: `pack-provider-${String(i).padStart(3, '0')}` }));
  const heavyCaps = buildCapabilities({ backends: injected, packs });
  assert.equal(heavyCaps.packProviders.length, 250, '完整 capabilities 视图保留全部 packProviders');
  const heavyRouter = buildCapabilitiesRouter(heavyCaps);
  const heavyTokens = estimateTokens(JSON.stringify(heavyRouter));
  assert.ok(heavyTokens < ROUTER_TOKEN_LIMIT, `Router(250 backends + 250 packs) 超预算: ${heavyTokens}`);
  assert.ok(heavyRouter.packProvidersOmitted > 0, 'packProviders 应触发兜底裁剪');
  assert.equal(heavyRouter.packProvidersOmitted + heavyRouter.packProviders.length, 250, 'packProviders 数量守恒');
});

test('inspectFor3d 与 capabilities.for3d 汇报内置 beiming-for3D WASM 就绪状态、零宿主路径泄漏且深冻结', () => {
  const ready = inspectFor3d();
  assert.equal(ready.bundled, true);
  assert.equal(ready.available, true);
  assert.equal(ready.status, '就绪');
  assert.equal(ready.runtime, 'wasm');
  assert.equal(ready.cli, 'beiming for3d');
  assert.equal(ready.mcp, 'beiming for3d mcp');
  assert.deepEqual([...ready.tools], ['eval', 'inspect', 'tx', 'export']);
  assert.throws(() => { ready.tools.push('x'); }, TypeError);

  const missing = inspectFor3d({ statSync: () => undefined });
  assert.equal(missing.bundled, false);
  assert.equal(missing.available, false);
  assert.equal(missing.status, '未内置');

  const caps = buildCapabilities({ root: '/opt/secret-host/repo' });
  assert.equal(caps.for3d.available, true);
  assert.equal(caps.for3d.mcp, 'beiming for3d mcp');
  assert.throws(() => { caps.for3d.available = false; }, TypeError);

  const router = buildCapabilitiesRouter(caps);
  assert.deepEqual(router.for3d, { available: true, runtime: 'wasm', cli: 'beiming for3d', mcp: 'beiming for3d mcp' });
  assert.ok(estimateTokens(JSON.stringify(router)) < ROUTER_TOKEN_LIMIT, '加入 for3d 后 Router 仍须 < 1,500 tok');
  assert.equal(JSON.stringify({ caps, router }).includes('/Users/'), false, 'for3d 探针不得泄漏宿主机路径');
  assert.equal(JSON.stringify({ caps, router }).includes('/opt/secret-host'), false, '不得泄漏传入 root 路径');
});

test('EXP-PR245-P2-1: contentPack 超预算时优先收敛为 5 个摘要字段，保留注入后端与 packProviders', () => {
  const bloatedPack = {
    package: 'beiming-engine',
    installed: false,
    status: '未装',
    version: '2.0.0',
    namespace: 'content',
    counts: { style: 1, card: 2, manual: 3, template: 4 },
    totalItems: 10,
    fetchHint: 'fetch-hint',
    installHint: 'install-hint',
    reason: 'x'.repeat(6000),
  };
  const caps = buildCapabilities({
    backends: [{ id: 'ext.keep-me' }],
    packs: [{ id: 'keep-pack' }],
    contentPack: bloatedPack,
  });
  const router = buildCapabilitiesRouter(caps);
  assert.ok(estimateTokens(JSON.stringify(router)) < ROUTER_TOKEN_LIMIT, '裁剪后 Router 必须 < 1,500 tok');
  assert.equal(router.nextStep, undefined, '超预算先摘除 nextStep');
  assert.deepEqual(
    Object.keys(router.contentPack).sort(),
    ['counts', 'installed', 'package', 'status', 'version'],
    'contentPack 必须收窄为仅保留摘要字段',
  );
  assert.equal(router.contentPack.reason, undefined);
  assert.equal(router.contentPack.installHint, undefined);
  assert.equal(router.contentPack.fetchHint, undefined);
  assert.equal(router.contentPack.namespace, undefined);
  assert.equal(router.contentPack.totalItems, undefined);
  assert.deepEqual(router.contentPack.counts, { style: 1, card: 2, manual: 3, template: 4 });
  assert.ok(router.renderModes.external.includes('ext.keep-me'), '前置收敛 contentPack 后应保留注入后端');
  assert.deepEqual(router.packProviders, ['keep-pack'], '前置收敛 contentPack 后应保留 packProviders');
  assert.equal(router.renderModesOmitted, undefined);
  assert.equal(router.packProvidersOmitted, undefined);

  // 未超预算时不得误裁 contentPack 扩展字段
  const normalCaps = buildCapabilities({
    contentPack: { ...bloatedPack, installed: true, status: '已装', reason: undefined },
  });
  const normalRouter = buildCapabilitiesRouter(normalCaps);
  assert.ok(estimateTokens(JSON.stringify(normalRouter)) < ROUTER_TOKEN_LIMIT);
  assert.equal(normalRouter.contentPack.namespace, 'content');
  assert.equal(normalRouter.contentPack.fetchHint, 'fetch-hint');
});
