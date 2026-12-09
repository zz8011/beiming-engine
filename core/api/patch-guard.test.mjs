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
