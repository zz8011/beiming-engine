// SPDX-License-Identifier: MIT
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  COMPILER_DERIVED_FIELDS,
  applyPatchTransaction,
  computeDirtyScopes,
  getSealedDerivedFields,
  isDerivedFieldSealed,
  retimeShot,
  sealDerivedFields,
  tryPatchTransaction,
  updateDerivedFields,
} from './patch-apply.mjs';
import * as kernelIndex from './index.mjs';
import { CoreError } from './errors.mjs';

function makeTimelineDoc() {
  return {
    irVersion: '1.0',
    seed: 7,
    output: { size: [1920, 1080], fps: '24/1', frames: 72 },
    posterFrame: 30,
    actorClockOrigin: { hero: 24, bg: 48 },
    shots: [
      { id: 's1', in: 0, out: 24, backend: 'page', module: 's1.mjs', colorRef: 'srgb', assetRef: 'tex-shared' },
      { id: 's2', in: 24, out: 48, backend: 'page', module: 's2.mjs', colorRef: 'srgb', assetRef: 'tex-shared' },
      { id: 's3', in: 48, out: 72, backend: 'page', module: 's3.mjs', colorRef: 'srgb' },
    ],
    tracks: [
      { id: 't-cam', shotId: 's1', kind: 'camera' },
      { id: 't-fx', shotId: 's2', kind: 'fx' },
    ],
    events: [
      { id: 'e1', shot: 's1', frame: 10, end: 24 },
      { id: 'e2', shot: 's2', frame: 24 },
      { id: 'e3', shot: 's3', frame: 60 },
    ],
    audio: {
      mode: 'track',
      tracks: [
        { id: 'bgm', path: 'bgm.wav', atFrame: 0, shotId: 's1' },
        { id: 'hit', path: 'hit.wav', atFrame: 24, shotId: 's2' },
        { id: 'outro', path: 'outro.wav', atFrame: 50, shotId: 's3' },
      ],
    },
    assets: [
      { id: 'tex-shared', mediaUrl: 'https://example.invalid/shared.png' },
      { id: 'tex-unused', mediaUrl: 'https://example.invalid/unused.png' },
    ],
    qa: {
      holds: [[24, 36]],
      intentional: [[50, 60]],
    },
  };
}

// 断言 call(doc) 抛出指定错误码，且原 doc 全程未被改动
function failsWith(code, doc, call) {
  const snap = JSON.stringify(doc);
  assert.throws(() => call(doc), err => err instanceof CoreError && err.code === code);
  assert.equal(JSON.stringify(doc), snap);
}

test('applyPatchTransaction enforces atomic rollback on parent cycles, range gaps, freeze violations, and invalid ops', () => {
  const doc = makeTimelineDoc();
  const snap = JSON.stringify(doc);

  // 1. 自引用父环 -> 原子回滚，原文档毫发无损
  assert.throws(
    () => applyPatchTransaction(doc, [
      { op: 'replace', path: '/shots/s1/module', value: 'mutated.mjs' },
      { op: 'set', path: '/shots/s1/parentId', value: 's1' },
    ]),
    err => err instanceof CoreError && err.code === 'INVALID_PARENT_CYCLE',
  );
  assert.equal(JSON.stringify(doc), snap);

  // 2. 3-hop 父环 -> 原子回滚
  assert.throws(
    () => applyPatchTransaction(doc, [
      { op: 'set', path: '/shots/s1/parentId', value: 's3' },
      { op: 'set', path: '/shots/s2/parentId', value: 's1' },
      { op: 'set', path: '/shots/s3/parentId', value: 's2' },
    ]),
    err => err instanceof CoreError && err.code === 'INVALID_PARENT_CYCLE',
  );
  assert.equal(JSON.stringify(doc), snap);

  // 3. 镜头区间断层 -> 原子回滚
  assert.throws(
    () => applyPatchTransaction(doc, [{ op: 'replace', path: '/shots/s1/out', value: 18 }]),
    err => err instanceof CoreError && err.code === 'INVALID_SHOT_RANGE',
  );
  assert.equal(JSON.stringify(doc), snap);

  // 4. 删除被冻结引用的共享资产 -> 原子回滚
  assert.throws(
    () => applyPatchTransaction(doc, [
      { op: 'replace', path: '/seed', value: 99 },
      { op: 'remove', path: '/assets/tex-shared' },
    ]),
    err => err instanceof CoreError && err.code === 'INVALID_REFERENCE_FROZEN',
  );
  assert.equal(JSON.stringify(doc), snap);

  // 5. 危险原型键与非有限数 -> 原子回滚
  assert.throws(
    () => applyPatchTransaction(doc, [{ op: 'set', path: '/__proto__/polluted', value: true }]),
    CoreError,
  );
  assert.throws(
    () => applyPatchTransaction(doc, [{ op: 'replace', path: '/seed', value: Number.NaN }]),
    CoreError,
  );
  assert.equal(JSON.stringify(doc), snap);

  // 6. tryPatchTransaction 返回 ok: false 且保留原文档
  const failed = tryPatchTransaction(doc, [{ op: 'remove', path: '/assets/tex-shared' }]);
  assert.equal(failed.ok, false);
  assert.equal(failed.doc, doc);
  assert.equal(JSON.stringify(doc), snap);
});

test('single-pass retimeShot supports ripple extend/shrink and roll forward/backward with strict conflict rollback', () => {
  const doc = makeTimelineDoc();
  const snap = JSON.stringify(doc);

  // 1. ripple 延长 s2 (+12)：s1 不动，s2/s3 及下游事件、音轨、QA 区间、总帧数同步单遍平移
  const extended = retimeShot(doc, 's2', { length: 36 }, { mode: 'ripple' });
  assert.equal(JSON.stringify(doc), snap);
  assert.equal(extended.retime.delta, 12);
  assert.equal(extended.doc.shots[0].out, 24);
  assert.deepEqual([extended.doc.shots[1].in, extended.doc.shots[1].out], [24, 60]);
  assert.deepEqual([extended.doc.shots[2].in, extended.doc.shots[2].out], [60, 84]);
  assert.equal(extended.doc.output.frames, 84);
  assert.equal(extended.doc.actorClockOrigin.bg, 60);
  assert.equal(extended.doc.events[2].frame, 72);
  assert.equal(extended.doc.audio.tracks[2].atFrame, 62);
  assert.deepEqual(extended.doc.qa.intentional[0], [62, 72]);
  assert.equal(extended.dirty.global, true);
  assert.deepEqual(extended.dirty.shotIds, ['s2', 's3']);

  // 2. ripple 缩短 s1 (-6) 到 18：安全无冲突（e1 在 10，posterFrame 在 30）
  const shrunk = retimeShot(doc, 's1', { out: 18 }, { mode: 'ripple' });
  assert.equal(shrunk.doc.output.frames, 66);
  assert.equal(shrunk.doc.posterFrame, 24);
  assert.equal(shrunk.doc.events[0].end, 18);
  assert.equal(shrunk.doc.events[1].frame, 18);
  assert.equal(shrunk.doc.audio.tracks[1].atFrame, 18);

  // 3. ripple 缩短落入事件帧 (e1=10) -> 冲突拒绝且原文档不变
  assert.throws(
    () => retimeShot(doc, 's1', { out: 8 }, { mode: 'ripple' }),
    err => err instanceof CoreError && err.code === 'INVALID_RETIME_CONFLICT',
  );
  assert.equal(JSON.stringify(doc), snap);

  // 4. 节拍锁定时间轴禁止 ripple
  const beatDoc = { ...structuredClone(doc), drive: 'beat' };
  assert.throws(
    () => retimeShot(beatDoc, 's1', { out: 30 }, { mode: 'ripple' }),
    err => err instanceof CoreError && err.code === 'INVALID_RETIME_CONFLICT',
  );

  // 5. roll 移动 s1/s2 切点从 24 -> 28：总帧数不变，切点锚定事件/音轨/QA 边缘/actorClockOrigin 同步跟进，s3 不脏
  const rolled = retimeShot(doc, 's1', { out: 28 }, { mode: 'roll' });
  assert.equal(rolled.doc.output.frames, 72);
  assert.equal(rolled.doc.shots[0].out, 28);
  assert.equal(rolled.doc.shots[1].in, 28);
  assert.equal(rolled.doc.events[0].end, 28);
  assert.equal(rolled.doc.events[1].frame, 28);
  assert.equal(rolled.doc.audio.tracks[1].atFrame, 28);
  assert.deepEqual(rolled.doc.qa.holds[0], [28, 36]);
  assert.equal(rolled.doc.actorClockOrigin.hero, 28);
  assert.equal(rolled.dirty.global, false);
  assert.deepEqual(rolled.dirty.shotIds, ['s1', 's2']);

  // 6. roll 不可作用于最后镜头，且与窗口内事件冲突时回滚
  assert.throws(() => retimeShot(doc, 's3', { out: 80 }, { mode: 'roll' }), err => err instanceof CoreError && err.code === 'INVALID_RETIME_CONFLICT');
  assert.throws(() => retimeShot(doc, 's1', { out: 8 }, { mode: 'roll' }), err => err instanceof CoreError && err.code === 'INVALID_RETIME_CONFLICT');
  assert.equal(JSON.stringify(doc), snap);
});

test('computeDirtyScopes computes exact before ∪ after union across shots, tracks, shared events, assets, and globals', () => {
  const doc = makeTimelineDoc();

  // 1. 事件从 s1 重绑定到 s3 -> before(s1) ∪ after(s3) 双侧同时失效
  const retargeted = applyPatchTransaction(doc, [
    { op: 'replace', path: '/events/e1/shot', value: 's3' },
    { op: 'replace', path: '/events/e1/frame', value: 52 },
  ]);
  assert.equal(retargeted.dirty.global, false);
  assert.deepEqual(retargeted.dirty.shotIds, ['s1', 's3']);

  // 2. 删除末端镜头 s3（仅在 before）+ 同步 frames -> s3 必须出现在 dirty.shotIds（无 stale 残留）
  const deleted = applyPatchTransaction(doc, [
    { op: 'remove', path: '/shots/s3' },
    { op: 'replace', path: '/output/frames', value: 48 },
  ]);
  assert.equal(deleted.dirty.global, true);
  assert.ok(deleted.dirty.shotIds.includes('s3'));

  // 3. 新增镜头 s4（仅在 after）-> s4 必须出现在 dirty.shotIds
  const added = applyPatchTransaction(doc, [
    { op: 'add', path: '/shots/-', value: { id: 's4', in: 72, out: 96, backend: 'page', module: 's4.mjs', colorRef: 'srgb' } },
    { op: 'replace', path: '/output/frames', value: 96 },
  ]);
  assert.deepEqual(added.dirty.shotIds, ['s4']);

  // 4. 修改共享资产 tex-shared -> 引用它的 s1 与 s2 同时脏，未引用的 s3 保持干净
  const assetEdited = applyPatchTransaction(doc, [
    { op: 'replace', path: '/assets/tex-shared/mediaUrl', value: 'https://example.invalid/shared-v2.png' },
  ]);
  assert.equal(assetEdited.dirty.global, false);
  assert.deepEqual(assetEdited.dirty.shotIds, ['s1', 's2']);

  // 5. 修改轨道 t-fx 并把其 shotId 从 s2 改到 s3 -> trackIds=[t-fx], shotIds=[s2, s3]
  const trackEdited = applyPatchTransaction(doc, [
    { op: 'replace', path: '/tracks/t-fx/shotId', value: 's3' },
  ]);
  assert.deepEqual(trackEdited.dirty.trackIds, ['t-fx']);
  assert.deepEqual(trackEdited.dirty.shotIds, ['s2', 's3']);

  // 6. 事件依赖链传递：evChild 通过 event(evParent) 依赖，修改 evParent 同时使 evChild 所在镜头失效
  const depDoc = {
    shots: [
      { id: 'a', in: 0, out: 24 },
      { id: 'b', in: 24, out: 48 },
    ],
    events: [
      { id: 'evParent', at: 6 },
      { id: 'evChild', shotId: 'b', at: 'event(evParent) + 20' },
    ],
  };
  const depRes = applyPatchTransaction(depDoc, [{ op: 'replace', path: '/events/evParent/at', value: 8 }]);
  assert.deepEqual(depRes.dirty.shotIds, ['a', 'b']);

  // 7. 局部 QA 区间修改仅使重叠镜头脏（global: false），全片输出尺寸修改触发 global: true
  const qaEdited = applyPatchTransaction(doc, [{ op: 'replace', path: '/qa/intentional/0', value: [52, 62] }]);
  assert.equal(qaEdited.dirty.global, false);
  assert.deepEqual(qaEdited.dirty.shotIds, ['s3']);
  const globalEdited = applyPatchTransaction(doc, [{ op: 'replace', path: '/output/size', value: [1280, 720] }]);
  assert.equal(globalEdited.dirty.global, true);

  // 8. 无实际变动的直接 computeDirtyScopes 返回空集合
  assert.deepEqual(computeDirtyScopes(doc, structuredClone(doc), []), { shotIds: [], trackIds: [], global: false });
});

test('module-private Symbol derived-field guard seals compiler fields against direct mutation, patch overwrite, and JSON leakage', () => {
  const doc = makeTimelineDoc();
  doc.lockHash = 'sha256:aaa';
  doc.shots[0].deviceClass = 'cpu';
  doc.shots[0].canonicalBackend = 'beiming-page';
  doc.shots[0].derivedTag = 'compiled-v1';

  sealDerivedFields(doc, ['lockHash']);
  sealDerivedFields(doc.shots[0], ['deviceClass', 'canonicalBackend', 'derivedTag']);

  assert.equal(isDerivedFieldSealed(doc, 'lockHash'), true);
  assert.deepEqual(getSealedDerivedFields(doc.shots[0]), ['canonicalBackend', 'derivedTag', 'deviceClass']);
  assert.ok(COMPILER_DERIVED_FIELDS.includes('lockHash'));

  // 1. 直接赋值抛 TypeError（strict mode）
  assert.throws(() => { doc.lockHash = 'sha256:hack'; }, TypeError);
  assert.throws(() => { doc.shots[0].derivedTag = 'hack'; }, TypeError);

  // 2. 序列化零泄漏：Object.keys 与 JSON.stringify 不含任何 Symbol 守卫键
  const serialized = JSON.stringify(doc.shots[0]);
  assert.equal(serialized.includes('derived-seal'), false);
  assert.equal(serialized.includes('derived-write'), false);
  assert.equal(Object.keys(doc.shots[0]).some(k => k.includes('Symbol')), false);

  // 3. 外部补丁无法改写编译派生字段或自定义封存字段，也无法通过整块替换/移除绕过
  assert.throws(
    () => applyPatchTransaction(doc, [{ op: 'replace', path: '/lockHash', value: 'sha256:bbb' }]),
    err => err instanceof CoreError && err.code === 'INVALID_DERIVED_FIELD_MUTATION',
  );
  assert.throws(
    () => applyPatchTransaction(doc, [{ op: 'replace', path: '/shots/s1/derivedTag', value: 'tampered' }]),
    err => err instanceof CoreError && err.code === 'INVALID_DERIVED_FIELD_MUTATION',
  );
  assert.throws(
    () => applyPatchTransaction(doc, [{ op: 'replace', path: '/shots/s1', value: { id: 's1', in: 0, out: 24, module: 'x.mjs', deviceClass: 'gpu', canonicalBackend: 'beiming-page', derivedTag: 'tampered' } }]),
    err => err instanceof CoreError && err.code === 'INVALID_DERIVED_FIELD_MUTATION',
  );
  assert.throws(
    () => applyPatchTransaction(doc, [{ op: 'remove', path: '/shots/s1' }]),
    err => err instanceof CoreError && err.code === 'INVALID_DERIVED_FIELD_MUTATION',
  );

  // 4. 编辑同对象上未封存字段应成功，且结果对象自动继承封存保护
  const ok = applyPatchTransaction(doc, [{ op: 'replace', path: '/shots/s1/module', value: 's1-v2.mjs' }]);
  assert.equal(ok.doc.shots[0].module, 's1-v2.mjs');
  assert.equal(isDerivedFieldSealed(ok.doc.shots[0], 'derivedTag'), true);
  assert.throws(() => { ok.doc.shots[0].derivedTag = 'still-sealed'; }, TypeError);

  // 5. 内核授权写入器 updateDerivedFields 可合法更新并重新封存
  updateDerivedFields(ok.doc, { lockHash: 'sha256:updated' });
  assert.equal(ok.doc.lockHash, 'sha256:updated');
  assert.throws(() => { ok.doc.lockHash = 'blocked-again'; }, TypeError);

  // 6. core/kernel/index.mjs 桶导出完整可用
  assert.equal(typeof kernelIndex.applyPatchTransaction, 'function');
  assert.equal(typeof kernelIndex.computeDirtyScopes, 'function');
  assert.equal(typeof kernelIndex.validateParentCycles, 'function');
  assert.equal(typeof kernelIndex.withIdAllocator, 'function');
});

test('retimeShot roll rejects span events at the old cut whose end would cross the new cut', () => {
  // 贴旧切点起播的区间事件（下镜绑定 end=26 / 无镜头绑定 end=28 贴边）终点不超新切点 -> 负时长：冲突且原文档不变；否则随切点推进
  for (const bind of [{ shot: 's2', end: 26 }, { end: 28 }]) failsWith('INVALID_RETIME_CONFLICT', { ...makeTimelineDoc(), events: [{ id: 'ex', frame: 24, ...bind }] }, d => retimeShot(d, 's1', { out: 28 }, { mode: 'roll' }));
  const rolled = retimeShot({ ...makeTimelineDoc(), events: [{ id: 'ex', frame: 24, end: 30 }, { id: 'cap', frame: 24, end: 24 }, { id: 'pt', frame: 24 }] }, 's1', { out: 28 }, { mode: 'roll' });
  assert.deepEqual(rolled.doc.events, [{ id: 'ex', frame: 28, end: 30 }, { id: 'cap', frame: 28, end: 28 }, { id: 'pt', frame: 28 }]);
});

test('derived guard blocks nested-seal bypass and derived tampering on JSON-deserialized documents', () => {
  // 1. 嵌套封存：s1 封存 deviceClass 且子 meta 封存 nestedSealed；整对象替换保留 deviceClass 但篡改子树 -> 拒绝
  const sealed = makeTimelineDoc();
  for (const shot of sealed.shots.slice(0, 2)) sealDerivedFields(shot, ['deviceClass'], { deviceClass: 'cpu' });
  sealDerivedFields(Object.assign(sealed.shots[0], { meta: { nestedSealed: 'x' } }).meta, ['nestedSealed']);
  failsWith('INVALID_DERIVED_FIELD_MUTATION', sealed, d => applyPatchTransaction(d, [{ op: 'replace', path: '/shots/s1', value: { ...d.shots[0], meta: { nestedSealed: 'tampered' } } }]));
  // 仅自身封存（s2）且派生值保留的整对象替换合法，结果继承封存
  const kept = applyPatchTransaction(sealed, [{ op: 'replace', path: '/shots/s2', value: { ...sealed.shots[1], module: 's2-v2.mjs' } }]);
  assert.deepEqual([isDerivedFieldSealed(kept.doc.shots[1], 'deviceClass'), kept.doc.shots[1].module], [true, 's2-v2.mjs']);
  // 2. 反序列化文档（无 Symbol 封存）：叶子改写、整对象/整数组篡改、add 数组语法糖与下标注入一律拒绝
  const plain = () => JSON.parse(JSON.stringify(sealed)), s9 = { id: 's9', in: 72, out: 96, backend: 'page', module: 's9.mjs', colorRef: 'srgb' };
  for (const ops of [
    [{ op: 'replace', path: '/shots/s1/deviceClass', value: 'gpu' }],
    [{ op: 'replace', path: '/shots/s1', value: { ...plain().shots[0], deviceClass: 'gpu' } }],
    [{ op: 'replace', path: '/shots', value: plain().shots.map((s, i) => (i === 1 ? { ...s, deviceClass: 'gpu' } : s)) }],
    [{ op: 'add', path: '/shots', value: { ...s9, deviceClass: 'gpu' } }],
    [{ op: 'add', path: '/shots/-', value: { ...s9, deviceClass: 'gpu' } }],
    [{ op: 'replace', path: '/events/e1', value: { ...plain().events[0], sampleIndex: 3 } }],
    [{ op: 'replace', path: '/audioPlan', value: { mode: 'a', totalSamples: 5, tracks: [{ id: 'a1', sampleIndex: 9 }] } }],
    [{ op: 'replace', path: '/audioPlan/tracks', value: [{ id: 'a1', sampleIndex: 9 }] }],
  ]) failsWith('INVALID_DERIVED_FIELD_MUTATION', { ...plain(), audioPlan: { mode: 'a', totalSamples: 5, tracks: [{ id: 'a1', sampleIndex: 2 }] } }, d => applyPatchTransaction(d, ops));
  // 合法编辑：保留派生值的整对象替换与无派生字段的新增照常成功
  const legal = applyPatchTransaction(plain(), [{ op: 'replace', path: '/shots/s1', value: { ...plain().shots[0], module: 's1-v2.mjs' } }, { op: 'add', path: '/shots/-', value: s9 }, { op: 'replace', path: '/output/frames', value: 96 }]);
  assert.deepEqual(legal.doc.shots.map(s => [s.module, s.deviceClass]), [['s1-v2.mjs', 'cpu'], ['s2.mjs', 'cpu'], ['s3.mjs', undefined], ['s9.mjs', undefined]]);
});

test('applyPatchTransaction routes whole-collection removal, replacement, and moves through the delete policy', () => {
  // 被冻结引用的实体不得经整集合删除/清空、搬离集合或原地改 id 消失；失败后原文档完好
  for (const ops of [
    [{ op: 'remove', path: '/assets' }],
    [{ op: 'replace', path: '/assets', value: [] }],
    [{ op: 'move', from: '/assets/tex-shared', path: '/trash' }],
    [{ op: 'replace', path: '/assets/tex-shared/id', value: 'tex-renamed' }],
  ]) failsWith('INVALID_REFERENCE_FROZEN', makeTimelineDoc(), d => applyPatchTransaction(d, ops));
  // 未被引用的实体移出集合不受限；非冻结策略同样生效：drop 摘除悬空引用，cascade 级联清空依赖实体
  assert.deepEqual(applyPatchTransaction(makeTimelineDoc(), [{ op: 'move', from: '/assets/tex-unused', path: '/trash' }]).doc.assets.map(a => a.id), ['tex-shared']);
  assert.deepEqual(applyPatchTransaction({ shots: [{ id: 's1', in: 0, out: 24, cameraId: 'cam-a' }], cameras: [{ id: 'cam-a' }], output: { frames: 24 } }, [{ op: 'remove', path: '/cameras' }]).doc.shots, [{ id: 's1', in: 0, out: 24 }]);
  assert.deepEqual(applyPatchTransaction(makeTimelineDoc(), [{ op: 'remove', path: '/shots' }]).doc.events, []);
});

test('共享资源沿事件时间、嵌套音频和中间资源失效', () => {
  const doc = makeTimelineDoc();
  doc.assets.push({ id: 'tex', version: 1 });
  doc.shaders = [{ id: 'sh', version: 1 }];
  doc.shots[0].shaderRef = 'sh';
  doc.shots[2].overlayRef = 'ov';
  doc.overlays = [{ id: 'ov', assetRef: 'tex' }];
  doc.events = [{ id: 'a', at: 2 }, { id: 'b', at: 'event(a) + 24', audio: { audioRef: 'tex' } }];
  const edit = (path, value) => applyPatchTransaction(doc, [{ op: 'replace', path, value }]).dirty.shotIds;
  assert.deepEqual(edit('/shaders/sh/version', 2), ['s1']);
  assert.deepEqual(edit('/assets/tex/version', 2), ['s2', 's3']);
  assert.deepEqual(edit('/events/a/at', 26), ['s1', 's2', 's3']);
});

test('生产 QA 区间、跨切点事件尾与镜头局部时钟随改时更新', () => {
  const doc = makeTimelineDoc();
  doc.events[0].end = 40;
  doc.shots[1].actorClockOrigin = { hero: 24, other: 18 };
  doc.qa = { holds: [{ from: 10, to: 24 }], intentional: [{ in: 24, out: 36 }], waivers: [{ frames: [24, 32] }] };
  for (const out of [20, 28]) {
    const rolled = retimeShot(doc, 's1', { out }, { mode: 'roll' }).doc;
    assert.equal(rolled.events[0].end, 40);
    assert.deepEqual(rolled.shots[1].actorClockOrigin, { hero: out, other: 18 });
    assert.deepEqual(rolled.qa, { holds: [{ from: 10, to: out }], intentional: [{ in: out, out: 36 }], waivers: [{ frames: [out, 32] }] });
  }
  const ripple = retimeShot(doc, 's1', { out: 28 }).doc;
  assert.deepEqual(ripple.shots[1].actorClockOrigin, { hero: 28, other: 22 });
  assert.deepEqual(ripple.qa.waivers[0].frames, [28, 36]);
  assert.deepEqual(applyPatchTransaction(doc, [{ op: 'replace', path: '/qa/intentional/0/out', value: 50 }]).dirty.shotIds, ['s2', 's3']);
  failsWith('INVALID_RETIME_CONFLICT', doc, d => retimeShot(d, 's1', { out: 33 }, { mode: 'roll' }));
});

test('策略级联与摘除都须通过封存检查', () => {
  const op = [{ op: 'remove', path: '/shots/s' }];
  const doc = { shots: [{ id: 's' }], events: [{ id: 'e', shotId: 's', sampleIndex: 123 }] };
  sealDerivedFields(doc.events[0], ['sampleIndex']);
  failsWith('INVALID_DERIVED_FIELD_MUTATION', doc, d => applyPatchTransaction(d, op));
  const other = { shots: [{ id: 's' }], overlays: [{ id: 'o', shotId: 's' }] };
  sealDerivedFields(other.overlays[0], ['shotId']);
  failsWith('INVALID_DERIVED_FIELD_MUTATION', other, d => applyPatchTransaction(d, op));
});
