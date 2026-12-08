import test from 'node:test';
import assert from 'node:assert/strict';
import { buildBvh, makeMesh } from '../../engine/form/bvh.js';
import { readScreenGeometry } from '../../engine/paint/atlas-project.js';
import { anchorNotes, blendNoteRegion, placeLabel, visibleNotes } from '../../engine/stage/pin-notes.js';
import { aim, cpuReadback } from './lib/atlas-scenes.mjs';

const mesh = makeMesh({
  verts: [-2, 0, 0, 2, 0, 0, 2, 2, 0, -2, 2, 0, -2, 0, 4, 2, 0, 4, 2, 0, 0, -2, 0, 0],
  tris: [0, 1, 2, 0, 2, 3, 4, 5, 6, 4, 6, 7], triPart: [0, 0, 1, 1],
});
const notes = [
  { text: ' 挂一张海报 ', point: [0.3, 1, 0.2], width: 0.6 },
  { text: '刷一道黄线', point: [-1, 0.05, 1], end: [1, 0.05, 1], width: 0.2 },
];
const bvh = buildBvh(mesh), anchored = anchorNotes(notes, bvh);
const front = aim([0, 1, 3], [0, 1, 0]), floor = aim([0, 2.5, 3], [0, 0, 1]);
function geometry(view, scene = mesh) {
  const { att0, att1 } = cpuReadback(scene, view, 64, 64);
  return readScreenGeometry(att0, att1, 64, 64);
}
const frontScreen = geometry(front), floorScreen = geometry(floor);
const before = new Uint8Array(4 * 64 * 64).fill(100), after = new Uint8ClampedArray(before.length).fill(200);
function near(actual, expected, tolerance) {
  assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} 与 ${expected} 的差应不超过 ${tolerance}`);
}

test('钉在最近的表面，保留绕序法线、原点偏移与线段两端', () => {
  const [poster, line] = anchored;
  assert.equal(poster.id, 0);
  assert.equal(poster.text, '挂一张海报');
  assert.deepEqual(poster.normal, [0, 0, 1]);
  assert.equal(poster.tri, 0);
  assert.equal(poster.end, null);
  assert.equal(line.id, 1);
  assert.deepEqual(line.normal, [0, 1, 0]);
  assert.equal(line.tri, 3);
  for (const [point, expected] of [[poster.point, [0.3, 1, 0]], [line.point, [-1, 0, 1]], [line.end, [1, 0, 1]]]) {
    assert.ok(Array.isArray(point));
    expected.forEach((v, k) => near(point[k], v, 1e-12));
  }
  near(poster.offset, 0.2, 1e-12);
  assert.equal(poster.width, 0.6);
  const defaults = anchorNotes(notes.map(({ text, point, end }) => ({ text, point: Float64Array.from(point), end })), bvh);
  assert.deepEqual(defaults.map(n => n.width), [0.5, 0.2]);
});

test('批注拒绝无效文字、坐标、宽度和无法提供法线的网格', () => {
  for (const text of ['  ', 3]) {
    assert.throws(() => anchorNotes([notes[0], { ...notes[0], text }], bvh), { name: 'TypeError', message: /批注 1/ });
  }
  for (const invalid of [{ point: [0, NaN, 0] }, { point: Array(3) }, { end: [0, 0] },
    { width: 0 }, { width: -1 }, { width: null }, { width: Infinity }]) {
    assert.throws(() => anchorNotes([{ ...notes[0], ...invalid }], bvh), RangeError);
  }
  const empty = buildBvh(makeMesh({ verts: [], tris: [] }));
  assert.throws(() => anchorNotes(notes, empty), { name: 'RangeError', message: '网格里没有三角形，批注钉不上' });
  const thin = buildBvh(makeMesh({ verts: [0, 0, 0, 2, 0, 0, 1, 1e-12, 0], tris: [0, 1, 2] }));
  assert.throws(() => anchorNotes(notes, thin), { name: 'RangeError', message: '批注 0 落在退化三角形 0 上' });
});

test('正面只看到完整海报', () => {
  const result = visibleNotes(anchored, frontScreen, front);
  assert.deepEqual(result.map(n => n.id), [0]);
  const [poster] = result;
  assert.ok(poster.mask instanceof Uint8Array);
  assert.equal(poster.mask.length, 64 * 64);
  assert.ok(poster.ring instanceof Float64Array);
  assert.equal(poster.ring.length, 64);
  assert.equal(poster.count, 160);
  near(poster.ringArea, 157.8449, 1e-3);
  near(poster.facing, 0.995037, 1e-6);
  assert.equal(poster.visibleShare, 1);
  assert.equal(poster.framed, true);
  assert.equal(poster.usable, true);
  assert.equal(poster.bare, 1);
});

test('从薄墙背面看不到正面的批注', () => {
  const back = aim([0, 1, -3], [0, 1, 0]);
  assert.deepEqual(visibleNotes(anchored, geometry(back), back), []);
});

test('斜看时海报过斜，黄线超出画框', () => {
  const side = aim([2.8, 1, 0.6], [0, 1, 0]);
  const [poster, line] = visibleNotes(anchored, geometry(side), side);
  assert.equal(poster.count, 54);
  near(poster.facing, 0.233373, 1e-6);
  assert.equal(poster.usable, false);
  assert.equal(line.count, 67);
  assert.equal(line.framed, false);
  assert.equal(line.usable, false);
});

test('俯看地面时黄线完整可用，海报超出画框，批注按序号返回', () => {
  const result = visibleNotes(anchored.toReversed(), floorScreen, floor);
  assert.deepEqual(result.map(n => n.id), [0, 1]);
  const [poster, line] = result;
  assert.equal(line.count, 190);
  near(line.ringArea, 166.2337, 1e-3);
  near(line.facing, 0.780869, 1e-6);
  assert.equal(line.usable, true);
  assert.equal(poster.count, 59);
  assert.equal(poster.framed, false);
  assert.equal(poster.usable, false);
});

test('墙前挡板遮住海报，只认领露出的墙面', () => {
  const blocked = makeMesh({
    verts: [...mesh.verts, 0.1, 0.5, 0.5, 1, 0.5, 0.5, 1, 1.5, 0.5, 0.1, 1.5, 0.5],
    tris: [...mesh.tris, 8, 9, 10, 8, 10, 11], triPart: [...mesh.triPart, 2, 2],
  });
  const screen = geometry(front, blocked);
  const [poster] = visibleNotes(anchored, screen, front);
  assert.equal(poster.count, 24);
  near(poster.visibleShare, 0.152, 1e-3);
  assert.equal(poster.usable, false);
  assert.ok(poster.mask.every((v, i) => !v || screen.label[i] === 1));
});

test('未绘比例只统计批注占用的像素', () => {
  const painted = Uint8Array.from({ length: 64 * 64 }, (_, i) => (i % 2 === 0 ? 1 : 0));
  assert.equal(visibleNotes(anchored, frontScreen, front, { painted })[0].bare, 0.5);
  assert.throws(() => visibleNotes(anchored, frontScreen, front, { painted: painted.subarray(1) }), RangeError);
});

test('轮廓穿过近裁剪面时，即使仍有像素也不算完整', () => {
  const view = aim([1, 1, 3], [0.3, 1, 0], { near: Math.hypot(0.7, 3) });
  const [poster] = visibleNotes([anchored[0]], geometry(view), view);
  assert.ok(poster.count > 0);
  assert.ok(poster.ring.every(v => v > 2 && v < 62));
  assert.equal(poster.framed, false);
  assert.equal(poster.visibleShare, 0);
  assert.equal(poster.usable, false);
});

test('线段跨面时按三维距离、起点面法线和前景标记认领像素', () => {
  const line = anchorNotes([{ text: '接缝', point: [0, 1, 0], end: [0, 0, 1], width: 0.2 }], bvh);
  // 前两个样本在同一画面行：空间中一个在线段中点，一个贴墙但远离线段。
  const screen = {
    width: 5, height: 1, label: Uint32Array.of(1, 1, 1, 1, 0),
    pos: Float32Array.of(0, 0.5, 0.5, 0, 0.5, 0, 0, 0, 1, 0, 1, 0, 0, 1, 0),
    nrm: Float32Array.of(0, 0, 1, 0, 0, 1, 0, 1, 0, 0, 0, -1, 0, 0, 1),
  };
  assert.deepEqual(visibleNotes(line, screen, front)[0].mask, Uint8Array.of(1, 0, 0, 0, 0));
});

test('标签优先放下方，上方空间不足时贴边，超宽框从左边距开始', () => {
  const { ring } = visibleNotes(anchored, floorScreen, floor)[1];
  const small = placeLabel(ring, 30, 8, 64, 64);
  assert.equal(small.below, true);
  assert.equal(small.x, 17);
  near(small.y, 35.3689, 1e-3);
  near(small.tip[0], 32, 1e-12);
  near(small.tip[1], 33.7689, 1e-3);
  const tall = placeLabel(ring, 30, 40, 64, 64);
  assert.equal(tall.below, false);
  assert.equal(tall.y, 0.8);
  assert.equal(tall.tip[1], Math.min(...ring.filter((_, i) => i % 2 === 1)));
  assert.equal(placeLabel(ring, 70, 8, 64, 64).x, 0.8);
});

test('局部融合只投回批注与倒角渐变边', () => {
  const [{ mask }] = visibleNotes(anchored, frontScreen, front);
  const out = blendNoteRegion(before, after, mask, 64, 64);
  assert.ok(out instanceof Uint8ClampedArray);
  assert.equal(out.length, before.length);
  let opaque = 0, red = 0, firstEdge = -1;
  for (let i = 0; i < mask.length; i++) {
    red += out[4 * i];
    if (out[4 * i + 3] === 255) {
      opaque++;
      if (!mask[i] && firstEdge < 0) firstEdge = i;
    } else assert.deepEqual([...out.subarray(4 * i, 4 * i + 4)], [0, 0, 0, 0]);
    if (mask[i]) assert.deepEqual([...out.subarray(4 * i, 4 * i + 4)], [200, 200, 200, 255]);
  }
  assert.equal(opaque, 220);
  assert.equal(red, 40694);
  assert.equal(firstEdge, 1571);
  assert.deepEqual([...out.subarray(4 * firstEdge, 4 * firstEdge + 4)], [133, 133, 133, 255]);
  assert.deepEqual(blendNoteRegion(before, after, new Uint8Array(mask.length), 64, 64), new Uint8ClampedArray(out.length));
  assert.throws(() => blendNoteRegion(before.subarray(4), after, mask, 64, 64), RangeError);
  assert.throws(() => blendNoteRegion(before, after.subarray(4), mask, 64, 64), RangeError);
  assert.throws(() => blendNoteRegion(before, after, mask.subarray(1), 64, 64), RangeError);
});

test('两次筛选和融合的掩码、轮廓及像素逐字节相同', () => {
  const first = visibleNotes(anchored, floorScreen, floor), second = visibleNotes(anchored, floorScreen, floor);
  assert.equal(first.length, 2);
  assert.equal(second.length, 2);
  for (const [i, note] of first.entries()) {
    assert.deepEqual(note.mask, second[i].mask);
    assert.deepEqual(new Uint8Array(note.ring.buffer), new Uint8Array(second[i].ring.buffer));
    assert.deepEqual(blendNoteRegion(before, after, note.mask, 64, 64), blendNoteRegion(before, after, second[i].mask, 64, 64));
  }
});
