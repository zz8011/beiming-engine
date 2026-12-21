// SPDX-License-Identifier: MIT
// 修改单状态、归一化、导入导出、原型污染防护与存储容错单元测试。

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalJsonStringify, computeFilmDocDigest } from '../doc-digest.mjs';
import { formatFrameRange, isEditableTarget } from './dom.mjs';
import {
  REVIEW_SCHEMA,
  REVIEW_CATEGORIES,
  REVIEW_DIGEST_PREFIX,
  clampUnit,
  computeReviewDigest,
  formatCoord,
  buildReviewDocument,
  formatReviewForChat,
  parseReviewImport,
  createReviewState,
} from './review-state.mjs';

function memStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    map,
    getItem(k) { return map.has(k) ? map.get(k) : null; },
    setItem(k, v) { map.set(k, String(v)); },
  };
}

test('常量导出：schema 与 6 个中文分类冻结不可改', () => {
  assert.equal(REVIEW_SCHEMA, 'beiming.workbench-review/1');
  assert.deepEqual(REVIEW_CATEGORIES, ['构图', '光影', '动作', '字幕', '声音', '其他']);
  assert.equal(Object.isFrozen(REVIEW_CATEGORIES), true);
});

test('clampUnit：裁剪到 [0,1] 并保留 4 位小数，非法输入返回 null', () => {
  assert.equal(clampUnit(0), 0);
  assert.equal(clampUnit(1), 1);
  assert.equal(clampUnit(-0.25), 0);
  assert.equal(clampUnit(1.75), 1);
  assert.equal(Object.is(clampUnit(-0), 0), true);
  assert.equal(clampUnit(0.12345), 0.1235);
  assert.equal(clampUnit(0.12344), 0.1234);
  assert.equal(clampUnit('0.5'), 0.5);
  for (const bad of [NaN, Infinity, -Infinity, null, undefined, '', '   ', 'abc', true, false, {}, [], Symbol('x')]) {
    assert.equal(clampUnit(bad), null, `应拒绝 ${String(bad)}`);
  }
});

test('画面批注增改删：点/框归一化、过小框退化为点、空意见拒绝与防御性拷贝', () => {
  let clock = 1000;
  let changes = 0;
  const st = createReviewState({ filmId: 'f1', storage: null, now: () => (clock += 10), onChange: () => { changes += 1; } });

  assert.equal(st.addAnnotation({ shotId: 's01', frame: 10, kind: 'point', x: 0.5, y: 0.5, note: '   ' }), null);
  assert.equal(st.addAnnotation({ shotId: 's01', frame: 10, kind: 'point', x: NaN, y: 0.5, note: '无效坐标' }), null);
  assert.equal(st.addAnnotation({ shotId: 's01', frame: -1, kind: 'point', x: 0.5, y: 0.5, note: '负帧' }), null);
  assert.equal(st.count, 0);
  assert.equal(changes, 0);

  const a1 = st.addAnnotation({
    shotId: 's01', frame: 18, localFrame: 6, kind: 'point', x: 0.62346, y: -0.2,
    category: '构图', note: '  人物偏右  ', rev: 3, pendingOps: [{ op: 'set', path: 'shots/s01/yaw', value: 12 }],
  });
  assert.equal(a1.id, 'n1');
  assert.equal(a1.kind, 'point');
  assert.equal(a1.x, 0.6235);
  assert.equal(a1.y, 0);
  assert.equal(a1.note, '人物偏右');
  assert.equal(Object.hasOwn(a1, 'w'), false);
  assert.equal(Object.hasOwn(a1, 'h'), false);
  assert.equal(a1.localFrame, 6);
  assert.equal(a1.rev, 3);
  assert.deepEqual(a1.pendingOps, [{ op: 'set', path: 'shots/s01/yaw', value: 12 }]);

  // 过小框（w < 0.005 或 h < 0.005）退化为 point 且不带 w/h
  const tinyBox = st.addAnnotation({ shotId: 's01', frame: 20, kind: 'box', x: 0.3, y: 0.4, w: 0.004, h: 0.2, category: '未知类', note: '极小框' });
  assert.equal(tinyBox.id, 'n2');
  assert.equal(tinyBox.kind, 'point');
  assert.equal(tinyBox.category, '其他');
  assert.equal(Object.hasOwn(tinyBox, 'w'), false);
  assert.equal(Object.hasOwn(tinyBox, 'h'), false);

  // 合法框且超画幅裁剪
  const box = st.addAnnotation({ shotId: 's02', frame: 30, kind: 'box', x: 0.8, y: 0.7, w: 0.5, h: 0.5, category: '光影', note: '暗部提亮' });
  assert.equal(box.kind, 'box');
  assert.equal(box.w, 0.2);
  assert.equal(box.h, 0.3);

  // 更新：空 note 拒绝，合法更新成功，缩太小退化为点
  assert.equal(st.updateAnnotation('n3', { note: '   ' }), null);
  assert.equal(st.updateAnnotation('nope', { note: '不存在' }), null);
  const upd1 = st.updateAnnotation('n3', { note: '高光压一点', category: '动作', x: 0.2, y: 0.2, w: 0.3, h: 0.4 });
  assert.equal(upd1.note, '高光压一点');
  assert.equal(upd1.category, '动作');
  assert.equal(upd1.kind, 'box');
  const upd2 = st.updateAnnotation('n3', { w: 0.001, h: 0.2 });
  assert.equal(upd2.kind, 'point');
  assert.equal(Object.hasOwn(upd2, 'w'), false);

  // 防御性拷贝
  const list = st.annotations;
  list[0].note = '篡改';
  assert.equal(st.annotations[0].note, '人物偏右');

  assert.equal(st.removeAnnotation('n2'), true);
  assert.equal(st.removeAnnotation('n2'), false);
  assert.equal(st.count, 2);
});

test('剪辑调整：切分去重、选区交换归一化、调长归零自动删、重排还原自动删', () => {
  let clock = 2000;
  let changes = 0;
  const st = createReviewState({ filmId: 'f1', storage: null, now: () => (clock += 5), onChange: () => { changes += 1; } });

  // split 同帧去重并更新备注；省略 note 时保留旧备注
  const sp1 = st.addSplit({ shotId: 's01', atFrame: 12, localFrame: 12, note: '在此切开' });
  assert.equal(sp1.id, 'e1');
  const sp2 = st.addSplit({ shotId: 's01', atFrame: 12, note: '改为转场切点' });
  assert.equal(sp2.id, 'e1');
  assert.equal(sp2.note, '改为转场切点');
  assert.equal(st.edits.length, 1);
  const sp3 = st.addSplit({ shotId: 's01', atFrame: 12 });
  assert.equal(sp3.note, '改为转场切点');

  // cut_range & range_note 自动交换 start > end，相等或空说明拒绝
  assert.equal(st.addCutRange({ startFrame: 20, endFrame: 20 }), null);
  const cut = st.addCutRange({ startFrame: 40, endFrame: 24, note: '去掉停顿' });
  assert.equal(cut.startFrame, 24);
  assert.equal(cut.endFrame, 40);

  assert.equal(st.addRangeNote({ startFrame: 5, endFrame: 15, note: '  ' }), null);
  const rn = st.addRangeNote({ startFrame: 18, endFrame: 8, category: '字幕', note: '这里字幕太快' });
  assert.equal(rn.startFrame, 8);
  assert.equal(rn.endFrame, 18);
  assert.equal(rn.category, '字幕');

  // setTrim：按 (shotId, edge) 覆盖更新，delta === 0 自动删除
  const c0 = changes;
  assert.equal(st.setTrim({ shotId: 's01', edge: 'end', fromFrame: 24, toFrame: 24 }), null);
  assert.equal(changes, c0, '不存在调长时归零不触发多余 onChange');
  assert.equal(st.setTrim({ shotId: 's01', edge: 'middle', fromFrame: 10, toFrame: 20 }), null);

  const tr1 = st.setTrim({ shotId: 's01', edge: 'end', fromFrame: 24, toFrame: 30, note: '多留 6 帧' });
  assert.equal(tr1.deltaFrames, 6);
  const tr2 = st.setTrim({ shotId: 's01', edge: 'end', fromFrame: 24, toFrame: 18 });
  assert.equal(tr2.id, tr1.id);
  assert.equal(tr2.deltaFrames, -6);
  assert.equal(tr2.note, '多留 6 帧');
  const trStart = st.setTrim({ shotId: 's01', edge: 'start', fromFrame: 0, toFrame: 4 });
  assert.equal(trStart.edge, 'start');
  assert.equal(st.edits.filter((e) => e.type === 'trim').length, 2);
  // 归零自动删除 (s01, end)，保留 (s01, start)
  assert.equal(st.setTrim({ shotId: 's01', edge: 'end', fromFrame: 24, toFrame: 24 }), null);
  assert.equal(st.edits.filter((e) => e.type === 'trim').length, 1);

  // setReorder：单例覆盖，回到原序自动删除
  assert.equal(st.setReorder({ fromOrder: ['s01', 's02'], toOrder: ['s01', 's02'] }), null);
  const ro1 = st.setReorder({ fromOrder: ['s01', 's02', 's03'], toOrder: ['s02', 's01', 's03'], note: '先出特写' });
  assert.equal(ro1.type, 'reorder');
  const ro2 = st.setReorder({ fromOrder: ['s01', 's02', 's03'], toOrder: ['s03', 's02', 's01'] });
  assert.equal(ro2.id, ro1.id);
  assert.deepEqual(ro2.toOrder, ['s03', 's02', 's01']);
  assert.equal(st.setReorder({ fromOrder: ['s01', 's02', 's03'], toOrder: ['s01', 's02', 's03'] }), null);
  assert.equal(st.edits.filter((e) => e.type === 'reorder').length, 0);

  // updateEdit & removeEdit
  assert.equal(st.updateEdit(rn.id, { note: '   ' }), null, 'range_note 不允许改为空');
  const rnUpd = st.updateEdit(rn.id, { note: '字幕延后半秒', category: '声音' });
  assert.equal(rnUpd.note, '字幕延后半秒');
  assert.equal(rnUpd.category, '声音');
  assert.equal(st.updateEdit(cut.id, { note: '' }).note, '');
  assert.equal(st.removeEdit(cut.id), true);
  assert.equal(st.removeEdit(cut.id), false);
});

test('buildReviewDocument 与 formatReviewForChat：确定性排序、中文摘要与聊天代码块往返', () => {
  const doc = buildReviewDocument({
    film: { id: 'demo', baseRev: 5, fps: 24, size: [1920, 1080] },
    shots: [{ id: 's01', start: 0, end: 24 }, { id: 's02', start: 24, end: 48 }],
    exportedAt: '2026-12-15T00:00:00.000Z',
    annotations: [
      { id: 'n2', shotId: 's02', frame: 30, kind: 'box', x: 0.1, y: 0.2, w: 0.3, h: 0.4, category: '光影', note: '暗了', createdAt: 100 },
      { id: 'n3', shotId: 's01', frame: 10, kind: 'point', x: 0.5, y: 0.5, category: '构图', note: '第二条', createdAt: 200 },
      { id: 'n1', shotId: 's01', frame: 10, kind: 'point', x: 0.4, y: 0.4, category: '构图', note: '第一条', createdAt: 100 },
    ],
    edits: [
      { id: 'e4', type: 'reorder', fromOrder: ['s01', 's02'], toOrder: ['s02', 's01'], note: '对调', createdAt: 10 },
      { id: 'e3', type: 'trim', shotId: 's01', edge: 'end', fromFrame: 24, toFrame: 18, deltaFrames: -6, note: '', createdAt: 20 },
      { id: 'e2', type: 'cut_range', startFrame: 12, endFrame: 20, note: '删拖沓', createdAt: 30 },
      { id: 'e1', type: 'split', shotId: 's01', atFrame: 12, note: '切开', createdAt: 40 },
    ],
    pendingParamOps: [{ op: 'set', path: 'shots/s01/camera/yawDeg', value: -5 }],
  });

  assert.equal(doc.schema, REVIEW_SCHEMA);
  assert.equal(doc.exportedAt, '2026-12-15T00:00:00.000Z');
  assert.deepEqual(doc.film, { id: 'demo', baseRev: 5, fps: 24, size: [1920, 1080], totalFrames: 48 });
  assert.deepEqual(doc.annotations.map((a) => a.id), ['n1', 'n3', 'n2'], '按 frame 升序再 createdAt 升序');
  assert.deepEqual(doc.edits.map((e) => e.id), ['e1', 'e2', 'e3', 'e4'], 'edits 确定性排序，reorder 排末尾');
  assert.match(doc.summary, /画面批注（3 条）/);
  assert.match(doc.summary, /剪辑调整（4 条）/);
  assert.match(doc.summary, /未提交参数改动（1 处）/);

  const chatText = formatReviewForChat(doc, { includeSummary: true });
  assert.match(chatText, /^以下是我对影片「demo」（版本 5）的修改意见（共 3 条画面批注、4 条剪辑调整、1 处未提交参数改动）：/);
  assert.match(chatText, /```json\n\{[\s\S]*\}\n```$/);

  const rawJson = formatReviewForChat(doc, { includeSummary: false });
  assert.equal(rawJson, JSON.stringify(doc, null, 2));

  // 聊天文本直接粘贴回 parseReviewImport，无损往返
  const roundTrip = parseReviewImport(chatText, { span: { lo: 0, hi: 48 } });
  assert.equal(roundTrip.ok, true);
  assert.deepEqual(roundTrip.warnings, []);
  assert.equal(roundTrip.annotations.length, 3);
  assert.equal(roundTrip.edits.length, 4);
  assert.equal(roundTrip.annotations[2].kind, 'box');
  assert.equal(roundTrip.edits[2].deltaFrames, -6);
});

test('parseReviewImport：围栏提取、裸对象兼容、裁剪告警与原型污染严防', () => {
  // 1. 严防 __proto__ / constructor / prototype（顶层与深层）
  const attacks = [
    '{"schema":"beiming.workbench-review/1","__proto__":{"polluted":true},"annotations":[]}',
    '{"annotations":[{"shotId":"s01","frame":1,"x":0.5,"y":0.5,"note":"ok","__proto__":{"polluted":true}}]}',
    '{"constructor":{"prototype":{"polluted":true}},"annotations":[]}',
    '{"edits":[{"type":"split","atFrame":5,"prototype":{"polluted":true}}]}',
    '{"annotations":[{"shotId":"s01","frame":1,"x":0.5,"y":0.5,"note":"ok","pendingOps":[{"path":"a","value":{"constructor":1}}]}]}',
  ];
  for (const payload of attacks) {
    const res = parseReviewImport(payload);
    assert.equal(res.ok, false, `必须拒绝：${payload}`);
    assert.match(res.error, /非法键名/);
  }
  assert.equal(({}).polluted, undefined);

  // 2. 非法格式与错误 schema
  assert.equal(parseReviewImport('   ').ok, false);
  assert.equal(parseReviewImport('[]').ok, false);
  assert.equal(parseReviewImport('{"schema":"other/9","annotations":[]}').ok, false);
  assert.equal(parseReviewImport('{"foo":1}').ok, false);
  assert.equal(parseReviewImport('{"annotations":"bad"}').ok, false);

  // 3. 裸 { annotations, edits } + 多代码块提取 + 越界裁剪与警告
  const pasted = [
    '先贴一段普通说明：',
    '```',
    '不是 json',
    '```',
    '真正的修改单如下：',
    '```json',
    JSON.stringify({
      annotations: [
        { shotId: 's01', frame: 99, kind: 'box', x: 1.5, y: -0.3, w: 0.002, h: 0.4, category: '怪类', note: '越界且过小' },
        { shotId: 's01', frame: 5, kind: 'point', x: 0.5, y: 0.5, note: '' },
      ],
      edits: [
        { type: 'split', atFrame: 80, shotId: 's02' },
        { type: 'cut_range', startFrame: 50, endFrame: 20 },
        { type: 'trim', shotId: 's01', edge: 'end', fromFrame: 24, toFrame: 24 },
        { type: 'reorder', fromOrder: ['s01'], toOrder: ['s01'] },
        { type: 'unknown_op', foo: 1 },
      ],
    }),
    '```',
  ].join('\n');

  const res = parseReviewImport(pasted, { span: { lo: 0, hi: 48 } });
  assert.equal(res.ok, true);
  assert.equal(res.annotations.length, 1);
  assert.equal(res.annotations[0].frame, 47);
  assert.equal(res.annotations[0].x, 1);
  assert.equal(res.annotations[0].y, 0);
  assert.equal(res.annotations[0].kind, 'point', '过小框转为点');
  assert.equal(res.annotations[0].category, '其他');
  assert.equal(res.edits.length, 2);
  assert.equal(res.edits[0].atFrame, 47);
  assert.equal(res.edits[1].startFrame, 20);
  assert.equal(res.edits[1].endFrame, 48);
  assert.ok(res.warnings.length >= 6);
});

test('存储持久化、配额异常容错、清空一步撤回、替换/合并导入与 dispose', () => {
  const backing = memStorage();
  let clock = 5000;
  let calls = 0;
  const st1 = createReviewState({ filmId: 'filmA', storage: backing, now: () => (clock += 1), onChange: () => { calls += 1; } });

  st1.addAnnotation({ shotId: 's01', frame: 5, x: 0.2, y: 0.3, category: '构图', note: '第一条' });
  st1.addSplit({ shotId: 's01', atFrame: 12, note: '切分' });
  assert.equal(backing.map.has('beiming.wb.review.v1:filmA'), true);
  assert.equal(st1.lastStorageError, '');

  // 重新实例化同片号，自动加载且 ID 计数器不撞车
  const st2 = createReviewState({ filmId: 'filmA', storage: backing, now: () => (clock += 1) });
  assert.equal(st2.count, 2);
  const a2 = st2.addAnnotation({ shotId: 's01', frame: 6, x: 0.4, y: 0.4, note: '第二条' });
  assert.equal(a2.id, 'n2');

  // clearAll & undoClear
  assert.equal(st2.canUndoClear, false);
  assert.equal(st2.clearAll(), true);
  assert.equal(st2.count, 0);
  assert.equal(st2.canUndoClear, true);
  assert.equal(st2.clearAll(), false, '空表再清不覆盖已有撤销快照');
  assert.equal(st2.canUndoClear, true);
  assert.equal(st2.undoClear(), true);
  assert.equal(st2.count, 3);
  assert.equal(st2.canUndoClear, false);
  assert.equal(st2.undoClear(), false);

  // importFromText：replace 保存撤回快照，merge 避让重复 ID
  const exported = formatReviewForChat(st2.exportDocument({ film: { baseRev: 2 } }));
  const rep = st2.importFromText(JSON.stringify({ annotations: [{ id: 'n1', shotId: 's02', frame: 1, x: 0.1, y: 0.1, note: '新单' }], edits: [] }), { mode: 'replace' });
  assert.equal(rep.ok, true);
  assert.equal(st2.count, 1);
  assert.equal(st2.canUndoClear, true);
  assert.equal(st2.undoClear(), true);
  assert.equal(st2.count, 3);

  const merged = st2.importFromText(exported, { mode: 'merge' });
  assert.equal(merged.ok, true);
  assert.equal(st2.annotations.length, 4, '合并保留既有并避让重复 ID');
  assert.equal(new Set(st2.annotations.map((a) => a.id)).size, 4);
  assert.equal(st2.edits.length, 1, '同帧切分合并去重');
  assert.equal(st2.importFromText(exported, { mode: 'bad' }).ok, false);

  // 配额满 / 隐私模式报错不崩并记录 lastStorageError
  let failWrite = true;
  const flakyStorage = {
    getItem() { throw new Error('SecurityError: blocked'); },
    setItem() { if (failWrite) throw new Error('QuotaExceededError'); },
  };
  const st3 = createReviewState({ filmId: 'priv', storage: flakyStorage });
  assert.match(st3.lastStorageError, /SecurityError/);
  assert.ok(st3.addAnnotation({ shotId: 's01', frame: 0, x: 0.5, y: 0.5, note: '内存照常可用' }));
  assert.match(st3.lastStorageError, /QuotaExceededError/);
  failWrite = false;
  st3.addSplit({ shotId: 's01', atFrame: 4 });
  assert.equal(st3.lastStorageError, '', '恢复可写后清空错误');

  // dispose 后不再触发 onChange
  const beforeDispose = calls;
  st1.dispose();
  st1.addAnnotation({ shotId: 's01', frame: 1, x: 0.1, y: 0.1, note: '静默' });
  assert.equal(calls, beforeDispose);
});
test('CAS 摘要：computeReviewDigest 同构 SHA-256 与 doc-digest / WebCrypto 比特一致，导出文档默认携带', async () => {
  const st = createReviewState({ filmId: 'cas_dig', storage: memStorage() });
  st.addAnnotation({ shotId: 's01', frame: 1, x: 0.2, y: 0.3, note: '偏色' });
  st.addSplit({ shotId: 's01', atFrame: 4 });
  const d1 = st.digest;
  assert.match(d1, /^sha256:[0-9a-f]{64}$/, '摘要为规范 sha256:<64位小写hex>');
  assert.equal(REVIEW_DIGEST_PREFIX, 'sha256:');
  const payload = { annotations: st.annotations, edits: st.edits };
  assert.equal(d1, computeReviewDigest(payload), '与纯函数一致');
  assert.equal(d1, computeFilmDocDigest(payload), '与 core/api/doc-digest.mjs 100% 比特一致');

  const subtleBuf = await globalThis.crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(canonicalJsonStringify(payload)),
  );
  const subtleDigest = `sha256:${Array.from(new Uint8Array(subtleBuf), (b) => b.toString(16).padStart(2, '0')).join('')}`;
  assert.equal(d1, subtleDigest, '与 WebCrypto crypto.subtle.digest("SHA-256") 100% 比特一致');

  // 键序无关：同样条目换个键序必须得到同一摘要（键集合相同，只换插入顺序）
  const a = st.annotations[0];
  const shuffled = Object.fromEntries(Object.entries(a).reverse());
  assert.deepEqual(Object.keys(shuffled).sort(), Object.keys(a).sort(), '自检：仅键序不同');
  assert.equal(computeReviewDigest({ annotations: [shuffled], edits: [] }), computeReviewDigest({ annotations: [a], edits: [] }));
  const dBefore = d1;
  st.addAnnotation({ shotId: 's01', frame: 2, x: 0.5, y: 0.5, note: '再改' });
  assert.notEqual(st.digest, dBefore, '内容变化摘要必须变化');
  // 导出默认携带 stateDigest；显式 null 去掉；导入文档原样透出
  const doc = st.exportDocument({ film: { baseRev: 3 } });
  assert.equal(doc.film.baseRev, 3);
  assert.equal(doc.stateDigest, st.digest, '导出文档默认带 stateDigest');
  assert.equal(buildReviewDocument({ annotations: [], edits: [], stateDigest: null }).stateDigest, undefined, '显式 null 不携带');
  const parsed = parseReviewImport(JSON.stringify(doc));
  assert.equal(parsed.baseRev, 3, 'parseReviewImport 透出 baseRev');
  assert.equal(parsed.stateDigest, st.digest, 'parseReviewImport 透出 stateDigest');
});

test('SHA-256 跨端同构与负向边界：空对象、中文/Emoji UTF-8、多块边界、嵌套键乱序与微小变更抗碰撞', async () => {
  // 1. 空状态与默认参数
  const emptyCanonical = { annotations: [], edits: [] };
  const emptyDigest = computeReviewDigest({});
  assert.equal(emptyDigest, computeReviewDigest(undefined));
  assert.equal(emptyDigest, computeReviewDigest(null));
  assert.equal(emptyDigest, computeFilmDocDigest(emptyCanonical));
  assert.equal(
    emptyDigest,
    `sha256:${createHash('sha256').update(canonicalJsonStringify(emptyCanonical)).digest('hex')}`,
  );

  // 2. 中文、Emoji（4 字节 UTF-8 代理对）、多块消息长度（跨越 55/56/64/65 字节边界）与嵌套键乱序 + undefined 剔除
  const nestedA = {
    annotations: [
      {
        id: 'n1',
        shotId: 's01',
        frame: 12,
        kind: 'box',
        x: 0.125,
        y: 0.25,
        w: 0.3,
        h: 0.4,
        category: '光影',
        note: '北冥🎬中文多字节与长文本填充—校验 SHA-256 分块填充边界 0123456789abcdef',
        pendingOps: [
          { op: 'set', path: 'shots/s01/look', value: { z: 2, a: 1, nested: { b: '乙', a: '甲', skip: undefined } } },
        ],
        extraUndefined: undefined,
      },
    ],
    edits: [
      { id: 'e1', type: 'range_note', startFrame: 0, endFrame: 24, category: '构图', note: '反光✨压暗' },
    ],
  };
  const nestedB = {
    edits: [
      { note: '反光✨压暗', category: '构图', endFrame: 24, startFrame: 0, type: 'range_note', id: 'e1' },
    ],
    annotations: [
      {
        pendingOps: [
          { value: { nested: { a: '甲', b: '乙' }, a: 1, z: 2 }, path: 'shots/s01/look', op: 'set' },
        ],
        note: '北冥🎬中文多字节与长文本填充—校验 SHA-256 分块填充边界 0123456789abcdef',
        category: '光影',
        h: 0.4,
        w: 0.3,
        y: 0.25,
        x: 0.125,
        kind: 'box',
        frame: 12,
        shotId: 's01',
        id: 'n1',
      },
    ],
  };
  const digestA = computeReviewDigest(nestedA);
  const digestB = computeReviewDigest(nestedB);
  assert.equal(digestA, digestB, '深层嵌套键乱序与 undefined 剔除后摘要必须完全一致');
  assert.equal(digestA, computeFilmDocDigest(nestedA), '与 doc-digest.mjs 比特一致');
  const subtleHash = await globalThis.crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(canonicalJsonStringify(nestedA)),
  );
  const subtleHex = Array.from(new Uint8Array(subtleHash), (b) => b.toString(16).padStart(2, '0')).join('');
  assert.equal(digestA, `sha256:${subtleHex}`, '与 WebCrypto SHA-256 比特一致');

  // 3. 微小变更抗碰撞（1 个字段数字/字符微调必须产出完全不同的摘要）
  const mutatedNote = structuredClone(nestedA);
  mutatedNote.annotations[0].note = `${mutatedNote.annotations[0].note} `;
  assert.notEqual(computeReviewDigest(mutatedNote), digestA);
  const mutatedCoord = structuredClone(nestedA);
  mutatedCoord.annotations[0].x = 0.1251;
  assert.notEqual(computeReviewDigest(mutatedCoord), digestA);

  // 4. CAS expectedDigest 同时兼容带前缀 sha256:<64hex>、裸 <64hex> 与大小写规范化，非法/错摘要严格拒写
  const st = createReviewState({ filmId: 'cas_sha_compat', storage: memStorage() });
  st.addAnnotation({ shotId: 's01', frame: 3, x: 0.4, y: 0.4, note: '原单' });
  const bareHex = st.digest.slice('sha256:'.length);
  const wrongSha = `sha256:${'0'.repeat(64)}`;
  const failWrong = st.importFromText(JSON.stringify({ annotations: [], edits: [] }), { mode: 'replace', expectedDigest: wrongSha });
  assert.equal(failWrong.ok, false);
  assert.equal(failWrong.code, 'CONFLICT_REV');
  assert.equal(st.count, 1);

  const okBare = st.importFromText(
    JSON.stringify({ annotations: [{ id: 'n2', shotId: 's01', frame: 4, x: 0.5, y: 0.5, note: '裸hex命中' }], edits: [] }),
    { mode: 'replace', expectedDigest: bareHex.toUpperCase() },
  );
  assert.equal(okBare.ok, true, '裸 64 位 hex（含大写）与 sha256: 前缀等价');
  assert.equal(st.annotations[0].note, '裸hex命中');
});

test('CAS 导入：expectedRev / expectedDigest 命中放行，失配结构化冲突且零状态修改', () => {
  const st = createReviewState({ filmId: 'cas_imp', storage: memStorage() });
  st.addAnnotation({ shotId: 's01', frame: 1, x: 0.2, y: 0.3, note: '原单' });
  const snapshotBefore = JSON.stringify({ annotations: st.annotations, edits: st.edits });
  const digest = st.digest;
  const countBefore = st.annotations.length + st.edits.length;

  // 失配 expectedDigest：结构化冲突，绝不改状态
  const badDigest = st.importFromText(JSON.stringify({ annotations: [], edits: [] }), { mode: 'replace', expectedDigest: 'deadbeefdeadbeef' });
  assert.equal(badDigest.ok, false);
  assert.equal(badDigest.code, 'CONFLICT_REV');
  assert.equal(badDigest.expectedDigest, 'deadbeefdeadbeef');
  assert.equal(badDigest.actualDigest, digest);
  assert.match(badDigest.error, /CAS 校验失败/);
  assert.equal(st.annotations.length, 1, '冲突后状态不动');
  assert.equal(JSON.stringify({ annotations: st.annotations, edits: st.edits }), snapshotBefore, '零状态修改');

  // 失配 expectedRev（工作簿条目计数）：同样结构化冲突
  const badRev = st.importFromText(JSON.stringify({ annotations: [], edits: [] }), { mode: 'replace', expectedRev: 99 });
  assert.equal(badRev.ok, false);
  assert.equal(badRev.code, 'CONFLICT_REV');
  assert.equal(badRev.expectedRev, 99);
  assert.equal(badRev.actualRev, countBefore);

  // 双命中：放行 replace
  const good = st.importFromText(JSON.stringify({ annotations: [{ id: 'n9', shotId: 's01', frame: 2, x: 0.5, y: 0.5, note: '新单' }], edits: [] }), { mode: 'replace', expectedRev: countBefore, expectedDigest: digest });
  assert.equal(good.ok, true);
  assert.equal(st.annotations.length, 1);
  assert.equal(st.annotations[0].id, 'n9');
  // 不传 CAS 选项的旧调用方完全不受影响
  const legacy = st.importFromText(JSON.stringify({ annotations: [], edits: [] }), { mode: 'replace' });
  assert.equal(legacy.ok, true);
});

test('CAS 显式语义：导出文档的 stateDigest 不再隐式充当导入前置条件（Explicit CAS Precondition）', () => {
  // stA 有 1 条批注；导出文档默认携带 stateDigest = stA.digest
  const stA = createReviewState({ filmId: 'cas_explicit_a', storage: memStorage() });
  stA.addAnnotation({ shotId: 's01', frame: 3, x: 0.2, y: 0.3, note: '原单' });
  const text = JSON.stringify(stA.exportDocument({ film: { baseRev: 1 } }));

  // 空工作台导入同一份文本（不传任何 CAS 选项）必须成功——stateDigest 与空表摘要必然失配，
  // 修复前回退逻辑会把它隐式当成前置条件，误报 CONFLICT_REV。
  const stEmpty = createReviewState({ filmId: 'cas_explicit_b', storage: memStorage() });
  const intoEmpty = stEmpty.importFromText(text);
  assert.equal(intoEmpty.ok, true, '空工作台无 CAS 选项导入必须成功');
  assert.equal(stEmpty.count, 1);
  assert.equal(stEmpty.annotations[0].note, '原单');

  // 不同状态的 stB（已有自己的批注）同样放行
  const stB = createReviewState({ filmId: 'cas_explicit_c', storage: memStorage() });
  stB.addAnnotation({ shotId: 's02', frame: 9, x: 0.7, y: 0.7, note: '他单' });
  const intoB = stB.importFromText(text, { mode: 'merge' });
  assert.equal(intoB.ok, true, '不同状态工作台无 CAS 选项导入必须成功');
  assert.equal(stB.count, 2);

  // 显式传错 expectedDigest 依然返 CONFLICT_REV，且零状态修改
  const snapBefore = JSON.stringify({ annotations: stB.annotations, edits: stB.edits });
  const bad = stB.importFromText(text, { mode: 'replace', expectedDigest: 'deadbeefdeadbeef' });
  assert.equal(bad.ok, false);
  assert.equal(bad.code, 'CONFLICT_REV');
  assert.equal(bad.expectedDigest, 'deadbeefdeadbeef');
  assert.equal(bad.actualDigest, stB.digest);
  assert.equal(JSON.stringify({ annotations: stB.annotations, edits: stB.edits }), snapBefore, '冲突后零状态修改');

  // 显式传对 stB 自己的摘要则放行
  const good = stB.importFromText(text, { mode: 'replace', expectedDigest: stB.digest });
  assert.equal(good.ok, true, '显式传对当前工作台摘要必须放行');
  assert.equal(stB.annotations[0].note, '原单');
});

test('BE244-P2-2/P2-3: 半开帧区间摘要与 SSOT 导出（formatFrameRange/formatCoord/isEditableTarget/REVIEW_SCHEMA）', () => {
  const doc = buildReviewDocument({
    edits: [
      { id: 'e1', type: 'cut_range', startFrame: 10, endFrame: 11, note: '单帧' },
      { id: 'e2', type: 'range_note', startFrame: 12, endFrame: 15, category: '构图', note: '偏右' },
    ],
  });
  assert.match(doc.summary, /\[帧区间 \[0010, 0011\)，共 1 帧\] 删段：单帧/);
  assert.match(doc.summary, /\[帧区间 \[0012, 0015\)，共 3 帧\] \[构图\] 区间批注：偏右/);
  assert.equal(formatFrameRange(10, 11), '[0010, 0011)');
  assert.equal(formatCoord({ kind: 'point', x: 0.25, y: 0.5 }), '0.25, 0.50');
  assert.equal(formatCoord({ kind: 'box', x: 0.1, y: 0.2, w: 0.3, h: 0.4 }), '0.10, 0.20 · 0.30×0.40');
  assert.equal(isEditableTarget({ tagName: 'INPUT' }), true);
  assert.equal(isEditableTarget({ tagName: 'DIV', isContentEditable: true }), true);
  assert.equal(isEditableTarget({ tagName: 'BUTTON' }), false);

  const here = path.dirname(fileURLToPath(import.meta.url));
  const read = (f) => fs.readFileSync(path.join(here, f), 'utf8');
  assert.equal(read('surface-review-view.mjs').includes("'beiming.workbench-review/1'"), false);
  assert.equal(/function\s+formatCoord\b/.test(read('surface-review-view.mjs')), false);
  assert.equal(/function\s+formatCoord\b/.test(read('overlay-annotate.mjs')), false);
  assert.equal(/const\s+isEditableTarget\b/.test(read('app.mjs')), false);
  assert.equal(/const\s+isTextInput\b/.test(read('strip-editing.mjs')), false);
  assert.equal(/const\s+pad4\b/.test(read('review-state.mjs')), false);
});

const NAME_FILTERED_STATE = process.execArgv.some((a) => /^--test-(name|skip)-pattern/.test(a));
const P2_STATE_ITEMS = ['BE244-P2-8', 'BE292-P2-1'];
const p2StateSeen = new Set();
after(() => {
  const missing = NAME_FILTERED_STATE ? [] : P2_STATE_ITEMS.filter((id) => !p2StateSeen.has(id));
  assert.deepEqual(missing, [], `review-state P2 未取到样本: ${missing.join(', ')}`);
  console.log(`# p2_items_verified=${p2StateSeen.size}/${P2_STATE_ITEMS.length} scope=review-state${NAME_FILTERED_STATE ? ' name-filtered，未判定' : ''} (${P2_STATE_ITEMS.join(' ')})`);
});

test('BE244-P2-8: extractJsonCandidate 跳过备注正文内的 ```json 示例块并命中真实修改单块，仍严防原型污染', () => {
  const realDoc = {
    schema: REVIEW_SCHEMA,
    annotations: [{ shotId: 's01', frame: 8, kind: 'point', x: 0.4, y: 0.6, category: '构图', note: '真实批注' }],
    edits: [],
  };

  // 1) 备注包含合法无关 ```json 块，真实修改单在末尾
  const withExample = [
    '说明里引用了一段普通 JSON：',
    '```json',
    '{"example": true, "foo": 123}',
    '```',
    '以下是修改单：',
    '```json',
    JSON.stringify(realDoc),
    '```',
  ].join('\n');
  const r1 = parseReviewImport(withExample);
  assert.equal(r1.ok, true);
  assert.equal(r1.annotations.length, 1);
  assert.equal(r1.annotations[0].note, '真实批注');

  // 2) 备注包含语法错误 ```json 块，真实修改单在末尾
  const withBroken = ['```json', '{not valid json', '```', '```json', JSON.stringify(realDoc), '```'].join('\n');
  const r2 = parseReviewImport(withBroken);
  assert.equal(r2.ok, true);
  assert.equal(r2.annotations[0].note, '真实批注');

  // 3) formatReviewForChat 导出的批注正文自身内嵌 ```json 块，往返导入不误撞
  const docWithFenceNote = buildReviewDocument({
    film: { id: 'f_fence', baseRev: 2 },
    annotations: [{ id: 'n1', shotId: 's01', frame: 5, kind: 'point', x: 0.5, y: 0.5, category: '其他', note: '参考：\n```json\n{"hint":1}\n```' }],
  });
  const roundTrip = parseReviewImport(formatReviewForChat(docWithFenceNote));
  assert.equal(roundTrip.ok, true);
  assert.equal(roundTrip.annotations.length, 1);
  assert.match(roundTrip.annotations[0].note, /"hint":1/);

  // 4) 前置引用了一个空 schema 示例块，应优先选取末尾真实修改单块
  const withQuotedSchema = [
    '```json',
    JSON.stringify({ schema: REVIEW_SCHEMA, annotations: [], edits: [] }),
    '```',
    '```json',
    JSON.stringify(realDoc),
    '```',
  ].join('\n');
  const r4 = parseReviewImport(withQuotedSchema);
  assert.equal(r4.ok, true);
  assert.equal(r4.annotations.length, 1);

  // 5) 负向：任一 fence 含原型污染键名仍必须拒写
  const poisoned = ['```json', '{"ok":true}', '```', '```json', '{"schema":"beiming.workbench-review/1","__proto__":{"polluted":true},"annotations":[]}', '```'].join('\n');
  const r5 = parseReviewImport(poisoned);
  assert.equal(r5.ok, false);
  assert.match(r5.error, /非法键名/);

  // 6) 负向：仅含非修改单 JSON 块仍报错
  const onlyOther = ['```json', '{"foo":1}', '```'].join('\n');
  const r6 = parseReviewImport(onlyOther);
  assert.equal(r6.ok, false);
  assert.match(r6.error, /缺少 schema/);
  p2StateSeen.add('BE244-P2-8');
});

test('BE292-P2-1: extractJsonCandidate 通用围栏成对跳过非 json 代码块，避免闭围栏错配回落 firstJson', () => {
  const realDoc = {
    schema: REVIEW_SCHEMA,
    annotations: [{ shotId: 's01', frame: 12, kind: 'point', x: 0.3, y: 0.7, category: '光影', note: '真实修改单' }],
    edits: [],
  };

  // 前置无关 ```json + ```js + 末尾真实 ```json
  const mixedFences = [
    '说明里先有一段普通 JSON：',
    '```json',
    '{"example": true}',
    '```',
    '中间夹了一段 JS 代码：',
    '```js',
    'const sample = { note: "not json" };',
    '```',
    '还有带 info string 的代码块：',
    '```python title="demo"',
    'print("skip me")',
    '```',
    '末尾才是真实修改单：',
    '```json',
    JSON.stringify(realDoc),
    '```',
  ].join('\n');
  const r1 = parseReviewImport(mixedFences);
  assert.equal(r1.ok, true, `应跳过非 json 围栏并命中末尾真实修改单，实得 ${JSON.stringify(r1)}`);
  assert.equal(r1.annotations.length, 1);
  assert.equal(r1.annotations[0].note, '真实修改单');

  // 负向：前置无关 ```json + ```js + 末尾含非法键名的 ```json 仍须拒写
  const poisonedMixed = [
    '```json',
    '{"example": true}',
    '```',
    '```js',
    'const a = 1;',
    '```',
    '```json',
    '{"schema":"beiming.workbench-review/1","__proto__":{"polluted":true},"annotations":[]}',
    '```',
  ].join('\n');
  const r2 = parseReviewImport(poisonedMixed);
  assert.equal(r2.ok, false);
  assert.match(r2.error, /非法键名/);

  // 负向：仅含 ```js 围栏且正文形似修改单 JSON 不得误收
  const onlyJs = ['```js', JSON.stringify(realDoc), '```'].join('\n');
  const r3 = parseReviewImport(onlyJs);
  assert.equal(r3.ok, false);

  // 负向：前置无关 ```json 后跟正文以 { 开头的 ```js 块，不得误当 plain JSON 围栏
  const jsBrace = ['```json', '{"foo":1}', '```', '```js', '{ return 1; }', '```'].join('\n');
  const r4 = parseReviewImport(jsBrace);
  assert.equal(r4.ok, false);
  assert.match(r4.error, /缺少 schema/);

  // 单行 fenced JSON 回落仍可用
  const singleLine = `\`\`\`json ${JSON.stringify(realDoc)} \`\`\``;
  const r5 = parseReviewImport(singleLine);
  assert.equal(r5.ok, true);
  assert.equal(r5.annotations[0].note, '真实修改单');
  p2StateSeen.add('BE292-P2-1');
});