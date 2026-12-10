// SPDX-License-Identifier: MIT
import test from 'node:test';
import assert from 'node:assert/strict';
import { binarySearchShotAtFrame, createIndexedFilmStore, tryComputeLocalizedDirtyScopes } from './patch-incremental.mjs';
import { CoreError } from './errors.mjs';

const throwsCode = (fn, code) => assert.throws(fn, (err) => err instanceof CoreError && err.code === code);

const twoShotDoc = () => ({
  shots: [
    { id: 's1', in: 0, out: 10, trackId: 't1', label: 'A' },
    { id: 's2', in: 10, out: 20, trackId: 't1', label: 'B' },
  ],
  events: [
    { id: 'e1', shotId: 's1', at: 0, note: 'root' },
    { id: 'e2', shotId: 's1', at: 'event(e1) + 4', note: 'mid' },
    { id: 'e3', shotId: 's2', at: 'event(e2) + 4', note: 'leaf' },
  ],
});

test('binarySearchShotAtFrame 二分定位覆盖镜头并在越界/非法帧 fail-safe', () => {
  const shots = [
    { id: 's1', in: 0, out: 10 },
    { id: 's2', in: 10, out: 20 },
  ];
  assert.equal(binarySearchShotAtFrame(shots, 0).id, 's1');
  assert.equal(binarySearchShotAtFrame(shots, 9).id, 's1');
  assert.equal(binarySearchShotAtFrame(shots, 10).id, 's2');
  assert.equal(binarySearchShotAtFrame(shots, 19).id, 's2');
  assert.equal(binarySearchShotAtFrame(shots, 20), null);
  assert.equal(binarySearchShotAtFrame([], 0), null);
  assert.equal(binarySearchShotAtFrame(shots, -1), null);
  assert.equal(binarySearchShotAtFrame(shots, 1.5), null);
});

test('store 提供 O(1) id->slot 与 O(log S) frame->shot 访问', () => {
  const store = createIndexedFilmStore(twoShotDoc());
  assert.equal(store.shotCount, 2);
  assert.equal(store.eventCount, 3);
  assert.equal(store.getShot(0).id, 's1');
  assert.equal(store.getShot('s2').id, 's2');
  assert.equal(store.getShot('nope'), undefined);
  assert.equal(store.getEvent('e2').id, 'e2');
  assert.equal(store.getEvent(1).id, 'e2');
  assert.equal(store.findShotAtFrame(5).id, 's1');
  assert.equal(store.findShotAtFrame(15).id, 's2');
});

test('局部 set/replace patch 仅脏命中镜头，未命中 sibling 保持引用共享（零全表深拷贝）', () => {
  const shots = [
    { id: 's1', in: 0, out: 10, trackId: 't1', label: 'A' },
    { id: 's2', in: 10, out: 20, trackId: 't1', label: 'B' },
  ];
  const store = createIndexedFilmStore({ shots, events: [] });
  const res = store.applyLocalizedPatch([{ op: 'set', path: '/shots/s1/label', value: 'A2' }]);
  assert.equal(res.normalized, true);
  assert.equal(res.mutatedNodes, 1);
  assert.equal(res.rev, 2);
  assert.deepEqual(res.dirty, { shotIds: ['s1'], trackIds: [], eventIds: [], global: false });
  assert.equal(store.getShot('s1').label, 'A2');
  assert.equal(store.getShot('s2'), shots[1]);
  const rep = store.applyLocalizedPatch([{ op: 'replace', path: '/shots/s1/label', value: 'A3' }]);
  assert.equal(rep.normalized, true);
  assert.equal(store.getShot('s1').label, 'A3');
});

test('镜头换轨返回旧 + 新轨道脏域', () => {
  const store = createIndexedFilmStore(twoShotDoc());
  const res = store.applyLocalizedPatch([{ op: 'set', path: '/shots/0/trackId', value: 't2' }]);
  assert.deepEqual(res.dirty.shotIds, ['s1']);
  assert.deepEqual(res.dirty.trackIds, ['t1', 't2']);
  assert.equal(store.getShot(0).trackId, 't2');
});

test('事件依赖追踪：改祖先事件脏域沿反向依赖索引传播到全部后代', () => {
  const store = createIndexedFilmStore(twoShotDoc());
  const res = store.applyLocalizedPatch([{ op: 'set', path: '/events/e1/note', value: 'x' }]);
  assert.deepEqual(res.dirty.eventIds, ['e1', 'e2', 'e3']);
  assert.deepEqual(res.dirty.shotIds, ['s1', 's2']);
  assert.equal(res.mutatedNodes, 1);
});

test('事件依赖改为回环时 Fail-Closed 抛 INVALID_REFERENCE_CYCLE', () => {
  const store = createIndexedFilmStore(twoShotDoc());
  throwsCode(() => store.applyLocalizedPatch([{ op: 'set', path: '/events/e2/at', value: 'event(e3) + 1' }]), 'INVALID_REFERENCE_CYCLE');
  assert.equal(store.getEvent('e2').at, 'event(e1) + 4');
});

test('多 op 中任一非法则整体原子回滚，rev 与内容均不变', () => {
  const store = createIndexedFilmStore(twoShotDoc());
  throwsCode(() => store.applyLocalizedPatch([
    { op: 'set', path: '/shots/s1/label', value: 'A2' },
    { op: 'set', path: '/shots/nope/label', value: 'X' },
  ]), 'INVALID_VALUE');
  assert.equal(store.rev, 1);
  assert.equal(store.getShot('s1').label, 'A');
});

test('空 patch 返回空脏域且 rev 不变', () => {
  const store = createIndexedFilmStore(twoShotDoc());
  const res = store.applyLocalizedPatch([]);
  assert.equal(res.rev, 1);
  assert.deepEqual(res.dirty, { shotIds: [], trackIds: [], eventIds: [], global: false });
  assert.equal(res.mutatedNodes, 0);
});

test('非法 patch 边界一律 Fail-Closed', () => {
  const store = createIndexedFilmStore(twoShotDoc());
  throwsCode(() => store.applyLocalizedPatch([{ op: 'set', path: '/lockHash/x/x', value: 1 }]), 'INVALID_DERIVED_FIELD_MUTATION');
  throwsCode(() => store.applyLocalizedPatch([{ op: 'set', path: '/shots/s1/deviceClass', value: 'gpu' }]), 'INVALID_DERIVED_FIELD_MUTATION');
  throwsCode(() => store.applyLocalizedPatch([{ op: 'set', path: '/events/e1/sampleIndex', value: 3 }]), 'INVALID_DERIVED_FIELD_MUTATION');
  throwsCode(() => store.applyLocalizedPatch([{ op: 'set', path: '/shots/s1/in', value: 5 }]), 'INVALID_VALUE');
  throwsCode(() => store.applyLocalizedPatch([{ op: 'set', path: '/shots/s1/out', value: 15 }]), 'INVALID_VALUE');
  throwsCode(() => store.applyLocalizedPatch([{ op: 'set', path: '/shots/s1/id', value: 's9' }]), 'INVALID_VALUE');
  throwsCode(() => store.applyLocalizedPatch([{ op: 'set', path: '/events/e1/id', value: 'e9' }]), 'INVALID_VALUE');
  throwsCode(() => store.applyLocalizedPatch([{ op: 'add', path: '/shots/s1/label', value: 'x' }]), 'INVALID_ARGUMENT');
  throwsCode(() => store.applyLocalizedPatch([{ op: 'set', path: '/shots/s1/label' }]), 'INVALID_ARGUMENT');
  throwsCode(() => store.applyLocalizedPatch([{ op: 'set', path: '/shots/s1', value: 'x' }]), 'INVALID_VALUE');
  throwsCode(() => store.applyLocalizedPatch([{ op: 'set', path: '/assets/s1/x', value: 'x' }]), 'INVALID_VALUE');
  throwsCode(() => store.applyLocalizedPatch([{ op: 'set', path: '/shots/s9/label', value: 'x' }]), 'INVALID_VALUE');
  throwsCode(() => store.applyLocalizedPatch([{ op: 'replace', path: '/shots/s1/nope', value: 1 }]), 'INVALID_VALUE');
});

test('tryComputeLocalizedDirtyScopes 局部命中返回脏域，结构性变更回退 null（全量 diff）', () => {
  const events = [];
  const prev = { shots: [{ id: 's1', trackId: 't1' }, { id: 's2', trackId: 't1' }], events };
  const next = { shots: [{ id: 's1', trackId: 't2' }, { id: 's2', trackId: 't1' }], events };
  const ops = [{ op: 'set', path: '/shots/0/trackId', value: 't2' }];
  assert.deepEqual(tryComputeLocalizedDirtyScopes(prev, next, ops), { shotIds: ['s1'], trackIds: ['t1', 't2'], global: false });

  assert.equal(tryComputeLocalizedDirtyScopes(prev, next, []), null);
  assert.equal(tryComputeLocalizedDirtyScopes(prev, { ...next, irVersion: 2 }, ops), null);
  assert.equal(tryComputeLocalizedDirtyScopes(prev, { ...next, assets: [] }, ops), null);
  assert.equal(tryComputeLocalizedDirtyScopes(prev, { shots: next.shots.slice(0, 1), events }, ops), null);
  assert.equal(tryComputeLocalizedDirtyScopes(prev, { shots: next.shots, events: [] }, ops), null);
  assert.equal(tryComputeLocalizedDirtyScopes(prev, next, [{ op: 'set', path: '/shots/0/in', value: 0 }]), null);
  assert.equal(tryComputeLocalizedDirtyScopes(prev, next, [{ op: 'set', path: '/shots/s1/label', value: 'x' }]), null);
  assert.equal(tryComputeLocalizedDirtyScopes(prev, next, [{ op: 'set', path: '/events/0/note', value: 'x' }]), null);
});

test('暂存图只拒绝最终回环，允许依赖重复、菱形汇合和同批换边', () => {
  const store = createIndexedFilmStore({ events: ['a', 'b', 'c', 'd'].map(id => ({ id, at: 0 })) });
  const set = (id, field, value) => ({ op: 'set', path: `/events/${id}/${field}`, value });
  throwsCode(() => store.applyLocalizedPatch([set('a', 'at', 'event(b)'), set('b', 'at', 'event(a)')]), 'INVALID_REFERENCE_CYCLE');
  assert.equal(store.rev, 1);
  assert.equal(store.getEvent('a').at, 0);
  store.applyLocalizedPatch([set('b', 'at', 'event(a)'), set('b', 'parentId', 'a'), set('c', 'at', 'event(a)'),
    set('d', 'at', 'event(b)'), set('d', 'parentId', 'c')]);
  store.applyLocalizedPatch([set('a', 'at', 'event(c)'), set('c', 'at', 0)]);
  assert.equal(store.getEvent('a').at, 'event(c)');
});

test('无镜头绑定的表达式事件使变更前后及依赖事件完整失效', () => {
  const doc = twoShotDoc();
  doc.events = [{ id: 'root', at: 1 }, { id: 'child', at: 'event(root) + 10' }];
  const store = createIndexedFilmStore(doc);
  const change = (id, value) => store.applyLocalizedPatch([{ op: 'set', path: `/events/${id}/at`, value }]).dirty;
  assert.equal(change('root', 2).global, true);
  assert.equal(change('child', 12).global, true);
  assert.equal(change('child', 'cut(1)').global, true);
});
