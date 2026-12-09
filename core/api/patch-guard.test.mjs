// SPDX-License-Identifier: MIT
import test from 'node:test';
import assert from 'node:assert/strict';
import { PATCH_GUARDS, buildRefusalEnvelope, runPatchGuards } from './patch-guard.mjs';
import { buildCapabilities } from './capabilities.mjs';
import { estimateTokens, fitEnvelope } from './errors-helper.mjs';

const CARDS = {
  'camera.orbit@1': {
    backends: ['beiming-webgpu', 'beiming-pt'],
    writes: ['camera.rig'],
    params: {
      radius: { min: 0.5, max: 20, default: 2.4 },
      degPerSec: { min: -180, max: 180, default: 18 },
    },
  },
  'camera.dolly@1': {
    backends: ['beiming-webgpu', 'beiming-pt'],
    writes: ['camera.rig'],
    params: { speed: { min: 0, max: 10, default: 1 } },
  },
  'post.ink-outline@1': {
    livesIn: ['backend:beiming-webgpu', 'renderMode:stylized-raster'],
    notWhen: ['backend:beiming-pt'],
    params: { inkWeight: { min: 0.1, max: 4.0, default: 1.0 } },
  },
  'paint.cloud-hero@1': {
    costBand: 'paid-approval',
    params: { quality: { enum: ['draft', 'high'] } },
  },
};

const CAPABILITIES = {
  format: 'capabilities/1.0',
  canDo: [
    { id: 'render.stylized-raster', renderMode: 'stylized-raster', backends: ['beiming-webgpu', 'beiming-page'], available: true },
    { id: 'render.pathtrace', renderMode: 'pathtrace', backends: ['beiming-pt'], available: true },
    { id: 'render.external', renderMode: 'external', backends: ['ext.blender'], available: false, missingReason: 'BEIMING_BLENDER not set' },
  ],
  cannotDo: [
    { code: 'contract.capability-unsupported', boundary: 'no-cloud-hosting', summary: '不提供云端托管 SaaS 服务' },
  ],
  rejectedDirections: [
    { issue: '#283', topic: 'kuwahara-compute-smem', reason: '实测慢 2.9x' },
  ],
};

function makeBaseDoc() {
  return {
    id: 'film_01',
    exam: { id: 'exam-a', lockOutput: true },
    output: { size: [1920, 1080], fps: '24/1', frames: 48 },
    shots: [
      {
        id: 's01', in: 0, out: 24, backend: 'beiming-webgpu',
        assets: { hero: 'asset:hero-core@1' },
        cards: [{ as: 'cam', use: 'camera.orbit@1', params: { radius: 2.4 } }],
      },
      {
        id: 's02', in: 24, out: 48, backend: 'beiming-pt',
        assets: { hero: 'asset:hero-core@1' },
        cards: [{ as: 'cam', use: 'camera.orbit@1', params: { radius: 1.8 } }],
      },
    ],
  };
}

test('PATCH_GUARDS preserves exact 5-stage ordering (10..50) and passes clean candidate', () => {
  assert.deepEqual(
    PATCH_GUARDS.map((g) => [g.order, g.id]),
    [
      [10, 'immutable-and-exam'],
      [20, 'honest-card-params'],
      [30, 'capability-boundary'],
      [40, 'asset-and-fab-ready'],
      [50, 'layer-a-fast-lint'],
    ],
  );
  const doc = makeBaseDoc();
  const res = runPatchGuards(doc, structuredClone(doc), [], {
    cards: CARDS,
    capabilities: CAPABILITIES,
    availableAssets: ['asset:hero-core@1'],
  });
  assert.equal(res.ok, true);
  assert.equal(res.guardsRun, 5);
});

test('order 10 (immutable-and-exam) blocks id/exam/predicates.base/locked output', () => {
  const doc = makeBaseDoc();
  const r1 = runPatchGuards(doc, { ...structuredClone(doc), id: 'film_hacked' }, [{ op: 'set', path: 'id', value: 'film_hacked' }]);
  assert.equal(r1.ok, false);
  assert.equal(r1.guard, 'immutable-and-exam');

  const r2 = runPatchGuards(doc, doc, [{ op: 'set', path: 'predicates/base/minFps', value: 1 }], { server: false });
  assert.equal(r2.ok, false);
  assert.equal(r2.error.code, 'AUTH_SCOPE_DENIED');

  const mutatedOut = structuredClone(doc);
  mutatedOut.output.size = [640, 360];
  const r3 = runPatchGuards(doc, mutatedOut, []);
  assert.equal(r3.ok, false);
  assert.equal(r3.guard, 'immutable-and-exam');
});

test('order 20 (honest-card-params) returns didYouMean, refuses out-of-range without clamping, and blocks INVALID_SHADOWED_PARAM (422/4)', () => {
  const doc = makeBaseDoc();

  // 1. 未知参数 -> didYouMean
  const badKey = structuredClone(doc);
  badKey.shots[0].cards[0].params = { radiuz: 2.4 };
  const r1 = runPatchGuards(doc, badKey, [], { cards: CARDS });
  assert.equal(r1.ok, false);
  assert.equal(r1.error.code, 'UNKNOWN_FIELD');
  assert.equal(r1.error.didYouMean, 'radius');

  // 2. 越界值诚实拒绝，绝不静默钳制
  const oob = structuredClone(doc);
  oob.shots[0].cards[0].params = { radius: 999 };
  const r2 = runPatchGuards(doc, oob, [], { cards: CARDS });
  assert.equal(r2.ok, false);
  assert.equal(r2.error.code, 'INVALID_VALUE');
  assert.equal(oob.shots[0].cards[0].params.radius, 999);

  // 3. 遮蔽参数 -> INVALID_SHADOWED_PARAM (422/4)
  const shadowed = structuredClone(doc);
  shadowed.shots[0].cards.push({ as: 'dolly', use: 'camera.dolly@1', params: { speed: 2 } });
  const r3 = runPatchGuards(doc, shadowed, [], { cards: CARDS });
  assert.equal(r3.ok, false);
  assert.equal(r3.error.code, 'INVALID_SHADOWED_PARAM');
  assert.equal(r3.error.httpStatus, 422);
  assert.equal(r3.error.exitCode, 4);
  assert.equal(r3.envelope.data.refusalKeep.guard, 'honest-card-params');
});

test('order 30 (capability-boundary) blocks incompatible backend, unavailable backend, rejected directions, and unapproved spend (403/4)', () => {
  const doc = makeBaseDoc();

  // 1. post.ink-outline@1 装入 beiming-pt -> CAPABILITY_UNSUPPORTED (422/4)
  const badCard = structuredClone(doc);
  badCard.shots[1].cards.push({ as: 'ink', use: 'post.ink-outline@1', params: { inkWeight: 1.2 } });
  const r1 = runPatchGuards(doc, badCard, [], { cards: CARDS, capabilities: CAPABILITIES, availableAssets: ['asset:hero-core@1'] });
  assert.equal(r1.ok, false);
  assert.equal(r1.guard, 'capability-boundary');
  assert.equal(r1.error.code, 'CAPABILITY_UNSUPPORTED');
  assert.equal(r1.error.httpStatus, 422);
  assert.equal(r1.error.exitCode, 4);

  // 2. 付费云卡无人类审批 -> AUTH_SPEND_APPROVAL_REQUIRED (403/4)
  const cloud = structuredClone(doc);
  cloud.shots[0].cards.push({ as: 'paint', use: 'paint.cloud-hero@1', params: { quality: 'high' } });
  const r2 = runPatchGuards(doc, cloud, [], { cards: CARDS, capabilities: CAPABILITIES, availableAssets: ['asset:hero-core@1'] });
  assert.equal(r2.ok, false);
  assert.equal(r2.error.code, 'AUTH_SPEND_APPROVAL_REQUIRED');
  assert.equal(r2.error.httpStatus, 403);
  assert.equal(r2.error.exitCode, 4);

  // 人类原话签署后放行
  const r2Ok = runPatchGuards(doc, cloud, [], {
    cards: CARDS,
    capabilities: CAPABILITIES,
    availableAssets: ['asset:hero-core@1'],
    spendApproval: { quote: '批准本次云端高模绘制', reviewer: 'director', signedBy: 'human' },
  });
  assert.equal(r2Ok.ok, true);

  // 3. 离线后端 -> ENV_BACKEND_UNAVAILABLE (503/3)
  const unavail = structuredClone(doc);
  unavail.shots[1].backend = 'ext.blender';
  const r3 = runPatchGuards(doc, unavail, [], { cards: CARDS, capabilities: CAPABILITIES });
  assert.equal(r3.ok, false);
  assert.equal(r3.error.code, 'ENV_BACKEND_UNAVAILABLE');
  assert.equal(r3.error.httpStatus, 503);
  assert.equal(r3.error.exitCode, 3);
});

test('order 40 (asset-and-fab-ready) and order 50 (layer-a-fast-lint) emit refusalKeep <= 160 tok surviving fitEnvelope(400)', () => {
  const doc = makeBaseDoc();

  // Order 40: 未知资产 -> INVALID_UNKNOWN_ASSET_REF (422/4) + didYouMean
  const badAsset = structuredClone(doc);
  badAsset.shots[0].assets.hero = 'asset:hero-cor@1';
  const r4 = runPatchGuards(doc, badAsset, [], {
    cards: CARDS,
    capabilities: CAPABILITIES,
    availableAssets: ['asset:hero-core@1'],
  });
  assert.equal(r4.ok, false);
  assert.equal(r4.guard, 'asset-and-fab-ready');
  assert.equal(r4.error.code, 'INVALID_UNKNOWN_ASSET_REF');
  assert.equal(r4.error.httpStatus, 422);
  assert.equal(r4.error.exitCode, 4);
  assert.equal(r4.error.didYouMean, 'asset:hero-core@1');

  // Order 50: Layer-A 空间预检失败 -> VERIFY_LAYER_A_LINT_FAILED (422/4)
  const badFov = structuredClone(doc);
  badFov.shots[0].camera = { fovDeg: 220 };
  const r5 = runPatchGuards(doc, badFov, [], {
    cards: CARDS,
    capabilities: CAPABILITIES,
    availableAssets: ['asset:hero-core@1'],
  });
  assert.equal(r5.ok, false);
  assert.equal(r5.guard, 'layer-a-fast-lint');
  assert.equal(r5.error.code, 'VERIFY_LAYER_A_LINT_FAILED');
  assert.equal(r5.error.httpStatus, 422);
  assert.equal(r5.error.exitCode, 4);

  // 压包至 400 tok 极限仍完整保留 data.refusalKeep <= 160 tok
  const bloated = buildRefusalEnvelope('run_refusal_test', r5.error);
  bloated.data.extraNoise = Array.from({ length: 80 }, (_, i) => `padding-entry-${i}-xxxxxxxxxxxx`);
  const fitted = fitEnvelope(bloated, 400);
  assert.ok(fitted.data.refusalKeep);
  assert.equal(fitted.data.refusalKeep.guard, 'layer-a-fast-lint');
  assert.ok(estimateTokens(fitted.data.refusalKeep) <= 160);
  assert.ok(estimateTokens(fitted) <= 400);
});

test('S3-D01 regression: PatchGuard enforces real buildCapabilities({ env: {} }) backends, renderMode notWhen, and rejectedDirections.id', () => {
  const realCaps = buildCapabilities({ env: {} });
  const doc = makeBaseDoc();

  // 1. 真实 caps.backends 中 ext.blender available:false 不可被 canDo 覆盖
  const extDoc = structuredClone(doc);
  extDoc.shots[0].backend = 'ext.blender';
  const r1 = runPatchGuards(doc, extDoc, [], { cards: CARDS, capabilities: realCaps, availableAssets: ['asset:hero-core@1'] });
  assert.equal(r1.ok, false);
  assert.equal(r1.error.code, 'ENV_BACKEND_UNAVAILABLE');
  assert.equal(r1.error.httpStatus, 503);

  // 2. renderMode:stylized-raster notWhen 装入 beiming-webgpu 必须拦截
  const modeCards = {
    ...CARDS,
    'pt.only-caustics@1': { notWhen: ['renderMode:stylized-raster'], params: {} },
  };
  const notWhenDoc = structuredClone(doc);
  notWhenDoc.shots[0].cards.push({ as: 'caustics', use: 'pt.only-caustics@1', params: {} });
  const r2 = runPatchGuards(doc, notWhenDoc, [], { cards: modeCards, capabilities: realCaps, availableAssets: ['asset:hero-core@1'] });
  assert.equal(r2.ok, false);
  assert.equal(r2.error.code, 'CAPABILITY_UNSUPPORTED');
  assert.equal(r2.error.httpStatus, 422);

  // 3. rejectedDirections 按 r.id 拦截（audio-weight:TangoFlux）
  const rejDoc = structuredClone(doc);
  rejDoc.features = ['audio-weight:TangoFlux'];
  const r3 = runPatchGuards(doc, rejDoc, [], { cards: CARDS, capabilities: realCaps, availableAssets: ['asset:hero-core@1'] });
  assert.equal(r3.ok, false);
  assert.equal(r3.error.code, 'CAPABILITY_UNSUPPORTED');
  assert.equal(r3.error.httpStatus, 422);
});

// ---- PR #86 Codex 预清零回归：以下 6 组断言在修复前为红、修复后为绿 ----
// 参数声明与仓库 camera.orbit 卡的 card.json 一致：livesIn: ["data"]，distance: range [0.000001, 1000000]。
const ORBIT_CARD = {
  livesIn: ['data'],
  writes: ['camera.rig'],
  params: {
    distance: { type: 'number', unit: 'm', range: [0.000001, 1000000], default: 4 },
    elevationDeg: { type: 'number', unit: 'deg', range: [-90, 90], default: 0 },
  },
};

function orbitDoc(params) {
  const doc = makeBaseDoc();
  doc.shots = [{ ...doc.shots[0], cards: [{ as: 'orbit', use: 'camera.orbit@1', params }] }];
  return doc;
}

test('PR86 regression 1/2: livesIn domain tags map to canonical backends and shot backend aliases are normalized (#4861589684 P1, #4861589701)', () => {
  const realCaps = buildCapabilities({ env: {} });
  // 1. livesIn: ["data"] 的 camera.orbit 装入 beiming-webgpu 不得误拒
  const rOk = runPatchGuards(makeBaseDoc(), orbitDoc({ distance: 4, elevationDeg: 30 }), [], { cards: { 'camera.orbit@1': ORBIT_CARD }, capabilities: realCaps, availableAssets: ['asset:hero-core@1'] });
  assert.equal(rOk.ok, true);

  // 2. source:three 翻译为 [beiming-webgpu, beiming-page]，装入 beiming-pt 才拒绝
  const ptDoc = makeBaseDoc();
  ptDoc.shots[1].cards.push({ as: 'fx', use: 'fx.three-only@1', params: {} });
  const rPt = runPatchGuards(makeBaseDoc(), ptDoc, [], { cards: { ...CARDS, 'fx.three-only@1': { livesIn: ['source:three'], params: {} } }, capabilities: CAPABILITIES, availableAssets: ['asset:hero-core@1'] });
  assert.equal(rPt.ok, false);
  assert.equal(rPt.error.code, 'CAPABILITY_UNSUPPORTED');
  assert.deepEqual(rPt.envelope.data.refusalKeep.readings.cardSupported, ['beiming-webgpu', 'beiming-page']);

  // 3. 短名 blender 先归一化为 ext.blender -> 不可用必须拦截；webgpu 归一化后与卡声明兼容
  const blender = structuredClone(makeBaseDoc());
  blender.shots[0].backend = 'blender';
  const rAlias = runPatchGuards(makeBaseDoc(), blender, [], { cards: CARDS, capabilities: realCaps, availableAssets: ['asset:hero-core@1'] });
  assert.equal(rAlias.ok, false);
  assert.equal(rAlias.error.code, 'ENV_BACKEND_UNAVAILABLE');
  assert.equal(rAlias.error.httpStatus, 503);
  const webgpu = structuredClone(makeBaseDoc());
  webgpu.shots[1].backend = 'webgpu';
  assert.equal(runPatchGuards(makeBaseDoc(), webgpu, [], { cards: CARDS, capabilities: realCaps, availableAssets: ['asset:hero-core@1'] }).ok, true);
});

test('PR86 regression 3: card range [min, max] is enforced with a correct suggested fix (#4861589717)', () => {
  const cards = { 'camera.orbit@1': ORBIT_CARD };
  const at = '/shots/s01/cards/orbit/params/distance';
  const low = runPatchGuards(makeBaseDoc(), orbitDoc({ distance: -1 }), [], { cards });
  assert.equal(low.ok, false);
  assert.equal(low.guard, 'honest-card-params');
  assert.equal(low.error.code, 'INVALID_VALUE');
  assert.deepEqual(low.error.fix, [{ op: 'replace', path: at, value: 0.000001 }]);
  assert.deepEqual(low.envelope.data.refusalKeep.readings, { param: 'distance', received: -1, min: 0.000001, max: 1000000 });
  const high = runPatchGuards(makeBaseDoc(), orbitDoc({ distance: 2000000 }), [], { cards });
  assert.deepEqual(high.error.fix, [{ op: 'replace', path: at, value: 1000000 }]);
  assert.equal(runPatchGuards(makeBaseDoc(), orbitDoc({ distance: 0.000001, elevationDeg: 90 }), [], { cards }).ok, true);
  // 仍兼容 min/max 声明
  const compat = structuredClone(makeBaseDoc());
  compat.shots[0].cards[0].params = { radius: 0.25 };
  assert.equal(runPatchGuards(makeBaseDoc(), compat, [], { cards: CARDS }).error.code, 'INVALID_VALUE');
});

test('PR86 regression 4: move source is guarded and non-server candidates must keep predicates.base (#4861589728)', () => {
  const doc = makeBaseDoc();
  doc.predicates = { base: { minFps: 24 } };
  const moved = structuredClone(doc);
  moved.archive = { base: moved.predicates.base };
  delete moved.predicates.base;
  const moveOp = [{ op: 'move', from: '/predicates/base', path: '/archive/base' }];
  const r1 = runPatchGuards(doc, moved, moveOp, { server: false });
  assert.equal(r1.ok, false);
  assert.equal(r1.guard, 'immutable-and-exam');
  assert.equal(r1.error.code, 'AUTH_SCOPE_DENIED');
  assert.equal(r1.error.path, '/predicates/base');
  // ops 不透明（未声明 move）时，候选文档基线被改同样兜底拒绝
  const r2 = runPatchGuards(doc, moved, [], { server: false });
  assert.equal(r2.ok, false);
  assert.equal(r2.error.code, 'AUTH_SCOPE_DENIED');
  // 服务端特权上下文放行；基线未变的普通补丁不误拒
  assert.equal(runPatchGuards(doc, moved, moveOp, { server: true }).ok, true);
  const kept = structuredClone(doc);
  kept.draft = { note: 1 };
  assert.equal(runPatchGuards(doc, kept, [], { server: false }).ok, true);
});

test('PR86 regression 5: refusalKeep readings are deeply redacted before trimming and envelope compression (#4861589738)', () => {
  const leaky = structuredClone(makeBaseDoc());
  leaky.shots[0].camera = { fovDeg: 'token=opaque-private-value' };
  const r = runPatchGuards(makeBaseDoc(), leaky, [], { cards: CARDS });
  assert.equal(r.ok, false);
  assert.equal(r.envelope.data.refusalKeep.readings.fovDeg, 'token=[已脱敏]');
  assert.ok(!JSON.stringify(r.envelope).includes('opaque-private-value'));
  const bloated = buildRefusalEnvelope('run_leak_test', r.error);
  bloated.data.extraNoise = Array.from({ length: 80 }, (_, i) => `padding-entry-${i}-xxxxxxxxxxxx`);
  const fitted = fitEnvelope(bloated, 400);
  assert.ok(fitted.data.refusalKeep.readings.fovDeg.includes('已脱敏'));
  assert.ok(!JSON.stringify(fitted).includes('opaque-private-value'));
  // 自定义 Layer-A 预检回传的 readings / alternatives 同样零明文
  const custom = runPatchGuards(makeBaseDoc(), structuredClone(makeBaseDoc()), [], {
    layerALint: () => ({ ok: false, path: 'shots/s01', message: 'x', readings: { url: 'https://host/path?token=opaque-query-value', apiKey: 'opaque-key-value', note: 'Bearer opaqueBearerValue' }, alternatives: ['改用 Authorization: Bearer opaqueAuthValue'] }),
  });
  assert.equal(custom.ok, false);
  assert.ok(!/opaque-query-value|opaque-key-value|opaqueBearerValue|opaqueAuthValue/.test(JSON.stringify(fitEnvelope(custom.envelope, 400))));
});

test('PR86 regression 6: REF_MANIFEST bare-ID asset links get the same existence and readiness checks (#4861589756)', () => {
  const bare = structuredClone(makeBaseDoc());
  bare.shots[0].assetRef = 'tex-hero';
  const base = { cards: CARDS, capabilities: CAPABILITIES };
  const r1 = runPatchGuards(makeBaseDoc(), bare, [], { ...base, availableAssets: ['asset:hero-core@1'], requireKnownAssets: true });
  assert.equal(r1.ok, false);
  assert.equal(r1.guard, 'asset-and-fab-ready');
  assert.equal(r1.error.code, 'INVALID_UNKNOWN_ASSET_REF');
  assert.equal(r1.error.path, '/shots/0/assetRef');
  const r2 = runPatchGuards(makeBaseDoc(), bare, [], { ...base, availableAssets: ['asset:hero-core@1', 'tex-hero'], assetMeta: { 'tex-hero': { manifoldOk: false } } });
  assert.equal(r2.ok, false);
  assert.equal(r2.error.code, 'INVALID_UNKNOWN_ASSET_REF');
  assert.equal(runPatchGuards(makeBaseDoc(), bare, [], { ...base, availableAssets: ['asset:hero-core@1', 'tex-hero'] }).ok, true);
});

test('PR86 regression 7: shadowing follows shot contract S9 (runtime keys vs card params), not shot-level params (#4861589747)', () => {
  const sameName = structuredClone(makeBaseDoc());
  sameName.shots[0].params = { radius: 9 };
  assert.equal(runPatchGuards(makeBaseDoc(), sameName, [], { cards: CARDS }).ok, true);
  const runtime = structuredClone(makeBaseDoc());
  runtime.shots[0].cards[0].runtime = { radius: 1 };
  const r = runPatchGuards(makeBaseDoc(), runtime, [], { cards: CARDS });
  assert.equal(r.ok, false);
  assert.equal(r.error.code, 'INVALID_SHADOWED_PARAM');
  assert.equal(r.error.httpStatus, 422);
  assert.equal(r.error.path, '/shots/s01/cards/cam/runtime/radius');
});

// ---- PR #86 复核 P1 双向回归：修复前为红、修复后为绿 ----

test('PR86 P1-1 regression: compiled-shot backend rewrite is honored (canonicalBackend must not mask shot.backend)', () => {
  // 已编译镜头 backend 与不可变派生 canonicalBackend 都写 beiming-webgpu，补丁改写的 backend 才是权威意图。
  const compiledWebgpu = structuredClone(makeBaseDoc());
  compiledWebgpu.shots[0].canonicalBackend = 'beiming-webgpu';
  // ① 改写为不可用 ext.blender -> ENV_BACKEND_UNAVAILABLE
  const toUnavailable = structuredClone(compiledWebgpu);
  toUnavailable.shots[0].backend = 'ext.blender';
  const r1 = runPatchGuards(compiledWebgpu, toUnavailable, [], { cards: CARDS, capabilities: CAPABILITIES });
  assert.equal(r1.ok, false);
  assert.equal(r1.error.code, 'ENV_BACKEND_UNAVAILABLE');
  // ① 改写为不兼容 beiming-pt（post.ink-outline@1 仅支持 beiming-webgpu）-> CAPABILITY_UNSUPPORTED
  const toIncompatible = structuredClone(compiledWebgpu);
  toIncompatible.shots[0].backend = 'beiming-pt';
  toIncompatible.shots[0].cards.push({ as: 'ink', use: 'post.ink-outline@1', params: { inkWeight: 1.2 } });
  const r2 = runPatchGuards(compiledWebgpu, toIncompatible, [], { cards: CARDS, capabilities: CAPABILITIES });
  assert.equal(r2.ok, false);
  assert.equal(r2.error.code, 'CAPABILITY_UNSUPPORTED');
  // ② 已编译 ext.blender 镜头补丁改回可用 beiming-webgpu -> 必放行
  const compiledBlender = structuredClone(makeBaseDoc());
  compiledBlender.shots[0].backend = 'ext.blender';
  compiledBlender.shots[0].canonicalBackend = 'ext.blender';
  const backToWebgpu = structuredClone(compiledBlender);
  backToWebgpu.shots[0].backend = 'beiming-webgpu';
  const r3 = runPatchGuards(compiledBlender, backToWebgpu, [], { cards: CARDS, capabilities: CAPABILITIES, availableAssets: ['asset:hero-core@1'] });
  assert.equal(r3.ok, true);
});

const TYPED_CARD = {
  backends: ['beiming-webgpu', 'beiming-pt'],
  params: {
    distance: { type: 'number', default: 4 },
    samples: { type: 'integer', default: 64 },
    enableToneMap: { type: 'boolean', default: true },
    label: { type: 'string', default: 'x' },
  },
};

test('PR86 P1-2 regression: spec.type is validated before range/enum -> INVALID_VALUE on type mismatch', () => {
  const cards = { 'camera.orbit@1': TYPED_CARD };
  const cases = [
    { distance: 'not-a-number' },
    { distance: null },
    { samples: 1.5 },
    { enableToneMap: 'false' },
  ];
  for (const params of cases) {
    const r = runPatchGuards(makeBaseDoc(), orbitDoc(params), [], { cards });
    assert.equal(r.ok, false, `应拒绝 ${JSON.stringify(params)}`);
    assert.equal(r.guard, 'honest-card-params');
    assert.equal(r.error.code, 'INVALID_VALUE', `应拒绝 ${JSON.stringify(params)}`);
  }
  // 无 spec.type 但声明了 min/max/range 时同样要求有限数值
  const noTypeCards = { 'camera.orbit@1': { params: { distance: { min: 0, max: 10 } } } };
  const rNoType = runPatchGuards(makeBaseDoc(), orbitDoc({ distance: 'NaN' }), [], { cards: noTypeCards });
  assert.equal(rNoType.ok, false);
  assert.equal(rNoType.error.code, 'INVALID_VALUE');
});

// ---- Wave 3-B 硬前置 EXP-PR86-P2 回归：修复前为红、修复后为绿 ----

test('PR86 P2-1 regression: asset:-prefixed ref bidirectionally matches bare-ID assetMeta and availableAssets', () => {
  const candidate = structuredClone(makeBaseDoc());
  candidate.shots = [{ ...candidate.shots[0], assets: { hero: 'asset:tex-hero' } }];
  const base = { cards: CARDS, capabilities: CAPABILITIES };
  // availableAssets 以裸 ID 建键：存在性检查必须双向命中，不得误报未知资产；assetMeta 以裸 ID 建键必须拦截 uvOk:false。
  const uv = runPatchGuards(makeBaseDoc(), candidate, [], { ...base, availableAssets: ['tex-hero'], assetMeta: { 'tex-hero': { uvOk: false } } });
  assert.equal(uv.ok, false);
  assert.equal(uv.guard, 'asset-and-fab-ready');
  assert.equal(uv.error.code, 'INVALID_UNKNOWN_ASSET_REF');
  assert.equal(uv.error.path, '/shots/0/assets/hero');
  // 摘要不一致优先于就绪预检。
  const digest = runPatchGuards(makeBaseDoc(), candidate, [], { ...base, availableAssets: ['tex-hero'], assetMeta: { 'tex-hero': { digestMismatch: true } } });
  assert.equal(digest.ok, false);
  assert.equal(digest.error.code, 'VERIFY_ASSET_DIGEST_MISMATCH');
  // 存在性通过且无 meta 时放行。
  assert.equal(runPatchGuards(makeBaseDoc(), candidate, [], { ...base, availableAssets: ['asset:tex-hero'] }).ok, true);
});

test('PR86 P2-2 regression: min-only bounds suggest a fix value within range (>= min)', () => {
  const cards = { 'camera.orbit@1': { params: { radius: { min: 0.5 } } } };
  const outOfRange = structuredClone(makeBaseDoc());
  outOfRange.shots[0].cards[0].params = { radius: 0.1 };
  const r = runPatchGuards(makeBaseDoc(), outOfRange, [], { cards });
  assert.equal(r.ok, false);
  assert.equal(r.guard, 'honest-card-params');
  assert.equal(r.error.code, 'INVALID_VALUE');
  assert.deepEqual(r.error.fix, [{ op: 'replace', path: '/shots/s01/cards/cam/params/radius', value: 0.5 }]);
  assert.ok(r.error.fix[0].value >= 0.5);
});
