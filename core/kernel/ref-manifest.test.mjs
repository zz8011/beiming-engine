// SPDX-License-Identifier: MIT
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  COLLECTION_NAMESPACE_MAP,
  REF_MANIFEST,
  VALID_ON_DELETE,
  VALID_ON_RETIME,
  allocateId,
  applyDeletePolicy,
  discoverReferences,
  hasActiveIdAllocator,
  isReferenceFieldName,
  validateParentCycles,
  validateReferenceManifest,
  withIdAllocator,
} from './ref-manifest.mjs';
import { CoreError } from './errors.mjs';

test('REF_MANIFEST validates cleanly and covers *Id / *Ref / *Url namespaces and all policies', () => {
  assert.equal(validateReferenceManifest(REF_MANIFEST), true);
  assert.ok(REF_MANIFEST.length >= 40, `expected comprehensive manifest, got ${REF_MANIFEST.length}`);
  const kinds = new Set(REF_MANIFEST.map(r => r.kind));
  assert.deepEqual([...kinds].sort(), ['id', 'parent', 'ref', 'url']);
  const deletePolicies = new Set(REF_MANIFEST.map(r => r.onDelete));
  assert.deepEqual([...deletePolicies].sort(), [...VALID_ON_DELETE].sort());
  const retimePolicies = new Set(REF_MANIFEST.map(r => r.onRetime));
  for (const p of ['shift', 'anchor', 'clamp', 'preserve']) assert.ok(retimePolicies.has(p), `missing onRetime ${p}`);
  assert.ok(VALID_ON_RETIME.includes('reject'));
  assert.equal(COLLECTION_NAMESPACE_MAP.shots, 'shot');
  assert.equal(isReferenceFieldName('shotId'), true);
  assert.equal(isReferenceFieldName('assetRef'), true);
  assert.equal(isReferenceFieldName('mediaUrl'), true);
  assert.equal(isReferenceFieldName('id'), false);
  assert.throws(() => validateReferenceManifest([{ id: 'bad', ownerNamespace: 'shot', collectionPath: 'shots', field: 'xId', targetNamespace: 'shot', kind: 'id', onDelete: 'nope', onRetime: 'preserve' }]), CoreError);
});

test('discoverReferences extracts manifest *Id / *Ref / *Url links and FilmIR event() dependencies', () => {
  const doc = {
    styleRef: 'noir',
    scriptUrl: 'https://example.invalid/script.mjs',
    shots: [
      { id: 's1', assetRef: 'tex-hero', colorRef: 'srgb', packs: [{ ref: 'pack.cam@1', as: 'cam' }] },
      { id: 's2', parentId: 's1', trackId: 't1', overlay: { overlayRef: 'ov1', assetRef: 'tex-hud' } },
    ],
    events: [
      { id: 'e1', shotId: 's1', at: 6 },
      { id: 'e2', shotId: 's2', at: 'event(e1) + 4' },
    ],
    assets: [{ id: 'tex-hero', mediaUrl: 'https://example.invalid/hero.png' }],
  };
  const refs = discoverReferences(doc);
  const byRule = new Map(refs.map(r => [`${r.ruleId}:${r.value}`, r]));
  assert.equal(byRule.get('film.styleRef:noir')?.targetNamespace, 'style');
  assert.equal(byRule.get('film.scriptUrl:https://example.invalid/script.mjs')?.kind, 'url');
  assert.equal(byRule.get('shot.parentId:s1')?.ownerShotId, 's2');
  assert.equal(byRule.get('shot.assetRef:tex-hero')?.onDelete, 'freeze');
  assert.equal(byRule.get('shotPack.ref:pack.cam@1')?.ownerShotId, 's1');
  assert.equal(byRule.get('shotOverlay.assetRef:tex-hud')?.ownerShotId, 's2');
  assert.equal(byRule.get('event.at.eventRef:e1')?.targetNamespace, 'event');
  assert.equal(byRule.get('asset.mediaUrl:https://example.invalid/hero.png')?.kind, 'url');
});

test('validateParentCycles rejects self-parenting, N-hop cycles, cross-field cycles, and FilmIR event cycles', () => {
  // 无环层级应通过
  assert.equal(validateParentCycles({
    shots: [{ id: 's1' }, { id: 's2', parentId: 's1' }, { id: 's3', parentId: 's2' }],
    events: [{ id: 'e1', at: 0 }, { id: 'e2', at: 'event(e1) + 4' }],
  }), true);

  // 自引用环
  assert.throws(
    () => validateParentCycles({ shots: [{ id: 's1', parentId: 's1' }] }),
    err => err instanceof CoreError && err.code === 'INVALID_PARENT_CYCLE' && err.path === '/shots/0/parentId' && JSON.stringify(err.received) === JSON.stringify(['s1', 's1']),
  );

  // 3-hop 镜头父环
  assert.throws(
    () => validateParentCycles({
      shots: [
        { id: 'a', parentId: 'c' },
        { id: 'b', parentId: 'a' },
        { id: 'c', parentId: 'b' },
      ],
    }),
    err => err instanceof CoreError && err.code === 'INVALID_PARENT_CYCLE' && err.received.length === 4 && err.received[0] === err.received.at(-1),
  );

  // 跨字段事件父环（parentId + parentEventId）
  assert.throws(
    () => validateParentCycles({
      events: [
        { id: 'e1', parentId: 'e2' },
        { id: 'e2', parentEventId: 'e1' },
      ],
    }),
    err => err instanceof CoreError && err.code === 'INVALID_PARENT_CYCLE',
  );

  // FilmIR event(id) 依赖环
  assert.throws(
    () => validateParentCycles({
      events: [
        { id: 'e1', at: 'event(e2) + 2' },
        { id: 'e2', at: 'event(e1) + 2' },
      ],
    }),
    err => err instanceof CoreError && err.code === 'INVALID_EVENT_CYCLE',
  );

  // 分镜头作用域隔离：不同镜头内同名 layer 不串环，同镜头内成环必拦
  assert.equal(validateParentCycles({
    shots: [
      { id: 's1', layers: [{ id: 'l1' }, { id: 'l2', parentId: 'l1' }] },
      { id: 's2', layers: [{ id: 'l1', parentId: 'l2' }, { id: 'l2' }] },
    ],
  }), true);
  assert.throws(
    () => validateParentCycles({
      shots: [{ id: 's1', layers: [{ id: 'l1', parentId: 'l2' }, { id: 'l2', parentId: 'l1' }] }],
    }),
    err => err instanceof CoreError && err.code === 'INVALID_PARENT_CYCLE',
  );
});

test('applyDeletePolicy enforces drop, cascade, and freeze with pre-flight atomic rollback', () => {
  const baseDoc = {
    shots: [
      { id: 's1', assetRef: 'asset-hero' },
      { id: 's2', parentId: 's1' },
    ],
    events: [
      { id: 'e1', shotId: 's1', frame: 4 },
      { id: 'e2', shotId: 's2', frame: 30 },
    ],
    transitions: [{ id: 'tr1', fromShotId: 's1', toShotId: 's2' }],
    overlays: [{ id: 'ov1', shotId: 's1' }],
  };
  const beforeSnap = JSON.stringify(baseDoc);

  // freeze：asset-hero 仍被 s1 引用，严禁删除且原文档不变
  assert.throws(
    () => applyDeletePolicy(baseDoc, 'asset', 'asset-hero'),
    err => err instanceof CoreError && err.code === 'INVALID_REFERENCE_FROZEN' && err.path === '/shots/0/assetRef',
  );
  assert.equal(JSON.stringify(baseDoc), beforeSnap);

  // 级联触发冻结预检：若存活事件 e2 依赖将被级联删除的 e1，则整次删除在提交前原子拒绝
  const transitiveFreezeDoc = {
    shots: [{ id: 's1' }, { id: 's2' }],
    events: [
      { id: 'e1', shotId: 's1', at: 4 },
      { id: 'e2', shotId: 's2', at: 'event(e1) + 6' },
    ],
  };
  const tfSnap = JSON.stringify(transitiveFreezeDoc);
  assert.throws(
    () => applyDeletePolicy(transitiveFreezeDoc, 'shot', 's1'),
    err => err instanceof CoreError && err.code === 'INVALID_REFERENCE_FROZEN' && err.path === '/events/1/at',
  );
  assert.equal(JSON.stringify(transitiveFreezeDoc), tfSnap);

  // drop + cascade 组合：删除 s1 -> 级联删 e1、tr1，清空 s2.parentId 与 ov1.shotId，原文档不变
  const { doc: after, cascaded, dropped } = applyDeletePolicy(baseDoc, 'shot', 's1');
  assert.equal(JSON.stringify(baseDoc), beforeSnap);
  assert.deepEqual(after.events.map(e => e.id), ['e2']);
  assert.deepEqual(after.transitions, []);
  assert.equal(Object.hasOwn(after.shots[1], 'parentId'), false);
  assert.equal(Object.hasOwn(after.overlays[0], 'shotId'), false);
  assert.ok(cascaded.some(c => c.ownerId === 'e1'));
  assert.ok(cascaded.some(c => c.ownerId === 'tr1'));
  assert.ok(dropped.some(d => d.path === '/shots/1/parentId'));
  assert.ok(dropped.some(d => d.path === '/overlays/0/shotId'));
});

test('withIdAllocator guarantees deterministic IDs, nesting, and try/finally restoration on throw', () => {
  assert.equal(hasActiveIdAllocator(), false);

  const run1 = withIdAllocator(10, () => [allocateId('shot'), allocateId('shot'), allocateId('track')]);
  const run2 = withIdAllocator(10, () => [allocateId('shot'), allocateId('shot'), allocateId('track')]);
  assert.deepEqual(run1, ['shot_10', 'shot_11', 'track_12']);
  assert.deepEqual(run1, run2);
  assert.equal(hasActiveIdAllocator(), false);

  // 嵌套作用域 + 种子字符串 + 配置对象 + 自定义函数
  const nested = withIdAllocator('demo', () => {
    const outer1 = allocateId('shot');
    const inner = withIdAllocator({ prefix: 'v4', start: 1, sep: '-' }, () => [allocateId('ev'), allocateId('ev')]);
    const custom = withIdAllocator(p => `custom:${p}`, () => allocateId('cue'));
    const outer2 = allocateId('shot');
    return { outer1, inner, custom, outer2 };
  });
  assert.deepEqual(nested, {
    outer1: 'shot_demo_1',
    inner: ['v4-ev-1', 'v4-ev-2'],
    custom: 'custom:cue',
    outer2: 'shot_demo_2',
  });
  assert.equal(hasActiveIdAllocator(), false);

  // 回调抛错时必须通过 try/finally 恢复外层分配器
  const restored = withIdAllocator(1, () => {
    const first = allocateId('s');
    assert.throws(() => withIdAllocator(99, () => {
      assert.equal(allocateId('s'), 's_99');
      throw new Error('boom');
    }), /boom/);
    const second = allocateId('s');
    return [first, second];
  });
  assert.deepEqual(restored, ['s_1', 's_2']);
  assert.equal(hasActiveIdAllocator(), false);

  // 非法参数拒绝
  assert.throws(() => withIdAllocator(-1, () => {}), CoreError);
  assert.throws(() => withIdAllocator(1, 'not-a-fn'), CoreError);
});

test('级联删除的图层与同名镜头局部图层隔离', () => {
  const local = [{ id: 'parent' }, { id: 'child', parentId: 'parent' }];
  const doc = { shots: [{ id: 'a' }, { id: 'b', layers: local }],
    layers: [{ id: 'parent', shotId: 'a' }, { id: 'child', parentId: 'parent' }] };
  validateParentCycles(doc, REF_MANIFEST, { strictParentExists: true });
  const result = applyDeletePolicy(doc, 'shot', 'a');
  assert.deepEqual(result.doc.layers, [{ id: 'child' }]);
  assert.deepEqual(result.doc.shots[1].layers, local);
  const nested = applyDeletePolicy(doc, 'layer', 'parent', REF_MANIFEST, { scopeKey: '/shots/1/layers' });
  assert.deepEqual(nested.doc.layers, doc.layers);
  assert.deepEqual(nested.doc.shots[1].layers[1], { id: 'child' });
});
