// 北冥引擎 · 工作台时间条编辑单测：缩放窗口、虚拟缩略图、切分、选区、调长短、镜头重排与销毁清理。
// SPDX-License-Identifier: MIT

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { filmSpan } from './surface-strip.mjs';
import {
  MAX_ZOOM,
  MIN_SHOT_LABEL_PX,
  canSplitFrame,
  compactShotLabels,
  computeZoomWindow,
  formatFrameDelta,
  frameAtViewRatio,
  mountStripOverlays,
  mountStripToolbar,
  normalizeRange,
  ratioInView,
  visibleThumbCells,
} from './strip-editing.mjs';

function makeDomStub() {
  const docListeners = {};
  const doc = {
    activeElement: null,
    addEventListener(type, fn) { (docListeners[type] ??= []).push(fn); },
    removeEventListener(type, fn) {
      const list = docListeners[type];
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    },
    listenerCount(type) { return (docListeners[type] ?? []).length; },
    dispatch(type, ev = {}) { for (const fn of [...(docListeners[type] ?? [])]) fn(ev); },
  };
  const make = (tag) => {
    const node = {
      tagName: tag.toUpperCase(),
      children: [],
      className: '',
      type: '',
      value: '',
      title: '',
      placeholder: '',
      hidden: false,
      disabled: false,
      draggable: false,
      dataset: {},
      style: {},
      attrs: {},
      listeners: {},
      ownText: '',
      ownerDocument: doc,
      get textContent() { return this.ownText + this.children.map((c) => c.textContent).join(''); },
      set textContent(v) { this.ownText = String(v); this.children = []; },
      append(...nodes) { this.children.push(...nodes); },
      setAttribute(k, v) { this.attrs[k] = String(v); },
      getAttribute(k) { return this.attrs[k] ?? null; },
      focus() { doc.activeElement = this; },
      addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); },
      removeEventListener(type, fn) {
        const list = this.listeners[type];
        if (!list) return;
        const idx = list.indexOf(fn);
        if (idx >= 0) list.splice(idx, 1);
      },
      dispatch(type, ev = {}) { for (const fn of [...(this.listeners[type] ?? [])]) fn({ target: this, ...ev }); },
      querySelectorAll(sel) {
        const out = [];
        const isCls = sel.startsWith('.');
        const isAction = sel.startsWith('[data-action="');
        const key = isCls ? sel.slice(1) : (isAction ? sel.slice(14, -2) : sel.toUpperCase());
        const walk = (n) => {
          for (const c of n.children) {
            const hit = isCls
              ? String(c.className).split(/\s+/).includes(key)
              : (isAction ? c.dataset?.action === key : c.tagName === key);
            if (hit) out.push(c);
            walk(c);
          }
        };
        walk(this);
        return out;
      },
    };
    return node;
  };
  doc.createElement = make;
  return { doc, make };
}

/** 模拟 review-state.mjs (#455 契约)：支持 split/cut_range/range_note/trim(归零自动删)/reorder(复原自动删)。 */
function makeReviewStateStub() {
  let seq = 0;
  const state = { annotations: [], edits: [] };
  return {
    get annotations() { return [...state.annotations]; },
    get edits() { return [...state.edits]; },
    addAnnotation(a) {
      const item = { id: `n${++seq}`, ...a };
      state.annotations.push(item);
      return item;
    },
    addSplit({ shotId, atFrame, localFrame, note = '' }) {
      const hit = state.edits.find((e) => e.type === 'split' && e.atFrame === atFrame);
      if (hit) { hit.note = note; return hit; }
      const item = { id: `e${++seq}`, type: 'split', shotId, atFrame, localFrame, note };
      state.edits.push(item);
      return item;
    },
    addCutRange({ startFrame, endFrame, note = '' }) {
      const [s, e] = startFrame <= endFrame ? [startFrame, endFrame] : [endFrame, startFrame];
      const item = { id: `e${++seq}`, type: 'cut_range', startFrame: s, endFrame: e, note };
      state.edits.push(item);
      return item;
    },
    addRangeNote({ startFrame, endFrame, category = '其他', note }) {
      if (!String(note ?? '').trim()) return null;
      const [s, e] = startFrame <= endFrame ? [startFrame, endFrame] : [endFrame, startFrame];
      const item = { id: `e${++seq}`, type: 'range_note', startFrame: s, endFrame: e, category, note };
      state.edits.push(item);
      return item;
    },
    setTrim({ shotId, edge, fromFrame, toFrame, note = '' }) {
      const deltaFrames = toFrame - fromFrame;
      const idx = state.edits.findIndex((e) => e.type === 'trim' && e.shotId === shotId && e.edge === edge);
      if (deltaFrames === 0) {
        if (idx >= 0) state.edits.splice(idx, 1);
        return null;
      }
      const item = { id: idx >= 0 ? state.edits[idx].id : `e${++seq}`, type: 'trim', shotId, edge, fromFrame, toFrame, deltaFrames, note };
      if (idx >= 0) state.edits[idx] = item; else state.edits.push(item);
      return item;
    },
    setReorder({ fromOrder, toOrder, note = '' }) {
      const idx = state.edits.findIndex((e) => e.type === 'reorder');
      const same = fromOrder.length === toOrder.length && fromOrder.every((id, i) => id === toOrder[i]);
      if (same) {
        if (idx >= 0) state.edits.splice(idx, 1);
        return null;
      }
      const item = { id: idx >= 0 ? state.edits[idx].id : `e${++seq}`, type: 'reorder', fromOrder: [...fromOrder], toOrder: [...toOrder], note };
      if (idx >= 0) state.edits[idx] = item; else state.edits.push(item);
      return item;
    },
  };
}

const twoShotSpan = filmSpan(new Map([['s01', [0, 24]], ['s02', [24, 48]]]));
const threeShotSpan = filmSpan(new Map([['s01', [0, 24]], ['s02', [24, 48]], ['s03', [48, 72]]]));

test('computeZoomWindow：zoom=1、首尾居中钳制、极短 4 帧片与 2000 帧长片边界', () => {
  const full = computeZoomWindow(twoShotSpan, { zoom: 1, centerFrame: 12 });
  assert.deepEqual(full, { lo: 0, hi: 48, zoom: 1, maxZoom: 6, isZoomed: false });

  // 极短 4 帧片：maxZoom 钳为 1，不允许放大越界
  const tiny = computeZoomWindow({ lo: 0, hi: 4 }, { zoom: 8, centerFrame: 2 });
  assert.deepEqual(tiny, { lo: 0, hi: 4, zoom: 1, maxZoom: 1, isZoomed: false });

  // 单帧片：hi > lo 恒成立
  const oneFrame = computeZoomWindow({ lo: 10, hi: 11 }, { zoom: 4, centerFrame: 10 });
  assert.equal(oneFrame.lo, 10);
  assert.equal(oneFrame.hi, 11);
  assert.equal(oneFrame.isZoomed, false);

  // 2000 帧长片：maxZoom 封顶 32，首尾不越界且窗口宽度保持一致
  const longSpan = { lo: 0, hi: 2000 };
  const mid = computeZoomWindow(longSpan, { zoom: 99, centerFrame: 1000 });
  assert.equal(mid.maxZoom, MAX_ZOOM);
  assert.equal(mid.zoom, MAX_ZOOM);
  assert.equal(mid.isZoomed, true);
  assert.ok(Number.isInteger(mid.lo) && Number.isInteger(mid.hi) && mid.hi > mid.lo);
  assert.ok(mid.lo > 900 && mid.hi < 1100);

  const nearStart = computeZoomWindow(longSpan, { zoom: 10, centerFrame: 5 });
  assert.equal(nearStart.lo, 0);
  assert.equal(nearStart.hi, 200);
  assert.equal(nearStart.isZoomed, true);

  const nearEnd = computeZoomWindow(longSpan, { zoom: 10, centerFrame: 1995 });
  assert.equal(nearEnd.lo, 1800);
  assert.equal(nearEnd.hi, 2000);
  assert.equal(nearEnd.isZoomed, true);

  // 非零起点 + 异常入参回退
  const shifted = computeZoomWindow({ lo: 100, hi: 300 }, { zoom: Number.NaN });
  assert.deepEqual(shifted, { lo: 100, hi: 300, zoom: 1, maxZoom: 25, isZoomed: false });
});

test('frameAtViewRatio 与 ratioInView：双向映射在 49 帧窗口下无浮点误差，越界钳制', () => {
  const vs = { lo: 100, hi: 149 };
  assert.equal(frameAtViewRatio(vs, -1), 100);
  assert.equal(frameAtViewRatio(vs, 0), 100);
  assert.equal(frameAtViewRatio(vs, 1), 148);
  assert.equal(frameAtViewRatio(vs, 2), 148);
  assert.equal(ratioInView(vs, 50), 0);
  assert.equal(ratioInView(vs, 100), 0);
  assert.equal(ratioInView(vs, 149), 1);
  assert.equal(ratioInView(vs, 999), 1);
  for (let f = vs.lo; f < vs.hi; f += 1) {
    assert.equal(frameAtViewRatio(vs, ratioInView(vs, f)), f, `第 ${f} 帧双向换算必须精确还原`);
  }
});

test('visibleThumbCells 与 compactShotLabels：50 镜头长片虚拟窗与窄标签自动隐藏不崩溃', () => {
  const shots = Array.from({ length: 50 }, (_, i) => ({
    id: `s${String(i + 1).padStart(2, '0')}`,
    start: i * 24,
    end: (i + 1) * 24,
  }));
  const fullSpan = { shots, lo: 0, hi: 1200 };

  // 放大到 [480, 600)（s21..s25）：虚拟缩略图只落在该切片内
  const zoomed = computeZoomWindow(fullSpan, { zoom: 10, centerFrame: 540 });
  const cells = visibleThumbCells(zoomed, shots, 12);
  assert.equal(cells.length, 12);
  assert.ok(cells.every((c) => c.frame >= zoomed.lo && c.frame < zoomed.hi));
  assert.ok(cells.every((c) => /^s2[1-5]$/.test(c.shotId)));

  // 全片 50 镜头放进 600px：每镜头 12px < 34px，全部收起文字但保留完整 title
  const cramped = compactShotLabels(fullSpan, shots, 600);
  assert.equal(cramped.length, 50);
  assert.ok(cramped.every((item) => item.widthPx < MIN_SHOT_LABEL_PX && item.hideText === true));
  assert.equal(cramped[0].title, 's01 0000–0024 (24f)');
  assert.equal(cramped[49].title, 's50 1176–1200 (24f)');

  // 放大后仅 5 个镜头可见，每镜头 120px >= 34px，恢复显示文字
  const roomy = compactShotLabels(zoomed, shots, 600);
  assert.equal(roomy.length, 5);
  assert.ok(roomy.every((item) => item.hideText === false));

  // 部分裁剪的镜头仍保留完整原始区间 tooltip
  const partial = compactShotLabels({ lo: 10, hi: 40 }, shots, 300);
  assert.equal(partial.length, 2);
  assert.equal(partial[0].visStart, 10);
  assert.equal(partial[0].visEnd, 24);
  assert.equal(partial[0].title, 's01 0000–0024 (24f)');

  // 未量到宽度时（0）安全不崩溃
  assert.equal(compactShotLabels(fullSpan, shots, 0).length, 50);
});

test('切分：镜头内部帧允许切分，镜头首尾边界禁用且快捷键被拒', () => {
  assert.equal(canSplitFrame(twoShotSpan, 0), false);
  assert.equal(canSplitFrame(twoShotSpan, 1), true);
  assert.equal(canSplitFrame(twoShotSpan, 12), true);
  assert.equal(canSplitFrame(twoShotSpan, 22), true);
  assert.equal(canSplitFrame(twoShotSpan, 23), false);
  assert.equal(canSplitFrame(twoShotSpan, 24), false);
  assert.equal(canSplitFrame(twoShotSpan, 30), true);
  assert.equal(canSplitFrame(twoShotSpan, 47), false);

  const { doc } = makeDomStub();
  const reviewState = makeReviewStateStub();
  let cur = { shotId: 's01', frame: 0 };
  const splitEvents = [];
  const tb = mountStripToolbar(doc, {
    span: twoShotSpan,
    reviewState,
    getCurrent: () => cur,
    onSplit: (p) => splitEvents.push(p),
  });
  const splitBtn = tb.el.querySelectorAll('[data-action="split"]')[0];

  // 起点 0：禁用且按 S 不写入
  assert.equal(splitBtn.disabled, true);
  tb.handleKey({ key: 's' });
  assert.equal(reviewState.edits.length, 0);

  // 终点边界 23：禁用且不写入
  cur = { shotId: 's01', frame: 23 };
  tb.render();
  assert.equal(splitBtn.disabled, true);
  splitBtn.dispatch('click');
  assert.equal(reviewState.edits.length, 0);

  // 有效内部帧 12：可用，点击后记录 split 并回调
  cur = { shotId: 's01', frame: 12 };
  tb.render();
  assert.equal(splitBtn.disabled, false);
  splitBtn.dispatch('click');
  assert.equal(reviewState.edits.length, 1);
  assert.deepEqual(splitEvents, [{ shotId: 's01', atFrame: 12, localFrame: 12 }]);
  assert.equal(reviewState.edits[0].type, 'split');
  assert.equal(reviewState.edits[0].atFrame, 12);
  tb.dispose();
});

test('I/O 选区规范化（O < I 自动对调）、删此段、区间批注、缩放键与输入框内忽略快捷键', () => {
  assert.deepEqual(normalizeRange(30, 10, twoShotSpan), { inFrame: 10, outFrame: 30 });
  assert.equal(normalizeRange(10, 10, twoShotSpan), null);
  assert.deepEqual(normalizeRange(10, 11, twoShotSpan), { inFrame: 10, outFrame: 11 });
  assert.equal(normalizeRange(100, 120, twoShotSpan), null);

  const { doc, make } = makeDomStub();
  const reviewState = makeReviewStateStub();
  let cur = { shotId: 's02', frame: 30 };
  let range = null;
  let down = false;
  const played = [];
  const zooms = [];
  const tb = mountStripToolbar(doc, {
    span: twoShotSpan,
    reviewState,
    getCurrent: () => cur,
    getRange: () => range,
    onRangeChange: (r) => { range = r; },
    onPlayRange: (r) => played.push(r),
    onZoomChange: (z) => zooms.push(z),
    isDown: () => down,
  });

  const ctx = tb.el.querySelectorAll('.wb-edit-ctx')[0];
  const readout = tb.el.querySelectorAll('.wb-edit-range')[0];
  const playRangeBtn = tb.el.querySelectorAll('[data-action="play-range"]')[0];
  const cutRangeBtn = tb.el.querySelectorAll('[data-action="cut-range"]')[0];
  const noteRangeBtn = tb.el.querySelectorAll('[data-action="range-note"]')[0];
  const noteRow = tb.el.querySelectorAll('.wb-edit-note')[0];
  const noteInput = tb.el.querySelectorAll('.wb-edit-note-input')[0];
  const zoomResetBtn = tb.el.querySelectorAll('[data-action="zoom-reset"]')[0];

  assert.equal(ctx.hidden, true, '无选区时隐藏上下文按钮');
  assert.equal(zoomResetBtn.disabled, true, '1× 时重置缩放按钮禁用');

  // 先在 30 设入点 I，再到 10 设出点 O（O < I）：自动对调为 [10, 30)
  assert.equal(tb.handleKey({ key: 'i' }), true);
  assert.equal(ctx.hidden, true);
  assert.equal(readout.textContent, '[0030, …)');
  cur = { shotId: 's01', frame: 10 };
  assert.equal(tb.handleKey({ key: 'O' }), true);
  assert.deepEqual(range, { inFrame: 10, outFrame: 30 });
  assert.equal(ctx.hidden, false);
  assert.equal(readout.textContent, '[0010, 0030) (20f)');

  // 播选区：在线可播，后台停了时禁用播选区但不影响批注/删段
  playRangeBtn.dispatch('click');
  assert.deepEqual(played, [{ inFrame: 10, outFrame: 30 }]);
  down = true;
  tb.render();
  assert.equal(playRangeBtn.disabled, true);
  assert.equal(cutRangeBtn.disabled, false);

  // 区间批注：打开单行输入，回车保存，输入框聚焦时工具栏快捷键必须忽略
  noteRangeBtn.dispatch('click');
  assert.equal(noteRow.hidden, false);
  noteInput.focus();
  assert.equal(tb.handleKey({ key: 's', target: noteInput }), false, '焦点在 input 内不触发切分快捷键');
  assert.equal(tb.handleKey({ key: '+', target: make('textarea') }), false, 'target 为 textarea 时忽略快捷键');
  noteInput.value = '节奏偏慢，缩短两拍';
  noteInput.dispatch('keydown', { key: 'Enter' });
  assert.equal(noteRow.hidden, true);
  assert.equal(reviewState.edits.length, 1);
  assert.equal(reviewState.edits[0].type, 'range_note');
  assert.equal(reviewState.edits[0].startFrame, 10);
  assert.equal(reviewState.edits[0].endFrame, 30);
  assert.equal(reviewState.edits[0].note, '节奏偏慢，缩短两拍');

  // 删此段：记录 cut_range 并清空选区
  doc.activeElement = null;
  cutRangeBtn.dispatch('click');
  assert.equal(range, null);
  assert.equal(ctx.hidden, true);
  const cut = reviewState.edits.find((e) => e.type === 'cut_range');
  assert.ok(cut);
  assert.equal(cut.startFrame, 10);
  assert.equal(cut.endFrame, 30);

  // 缩放快捷键：+ 放大，0 复原
  assert.equal(tb.handleKey({ key: '+' }), true);
  assert.deepEqual(zooms, [2]);
  assert.equal(zoomResetBtn.disabled, false);
  assert.equal(zoomResetBtn.textContent, '2×');
  assert.equal(tb.handleKey({ key: '0' }), true);
  assert.deepEqual(zooms, [2, 1]);
  assert.equal(zoomResetBtn.disabled, true);
  // I10/O10 保持未完成；I10/O11 生成单帧半开区间 [0010, 0011) (1f)
  tb.el.querySelectorAll('[data-action="clear-range"]')[0].dispatch('click');
  cur = { shotId: 's01', frame: 10 };
  tb.handleKey({ key: 'i' });
  tb.handleKey({ key: 'o' });
  assert.deepEqual(range, { inFrame: 10, outFrame: null });
  assert.equal(ctx.hidden, true);
  cur = { shotId: 's01', frame: 11 };
  tb.handleKey({ key: 'o' });
  assert.deepEqual(range, { inFrame: 10, outFrame: 11 });
  assert.equal(readout.textContent, '[0010, 0011) (1f)');
  tb.dispose();
});

test('叠加层与调长短手柄：刻度/切分跳转、拖拽精确计算 deltaFrames、双击归零', () => {
  const { doc, make } = makeDomStub();
  const reviewState = makeReviewStateStub();
  reviewState.addAnnotation({ shotId: 's01', frame: 6, category: '构图', note: '主体偏左' });
  reviewState.addSplit({ shotId: 's01', atFrame: 12, localFrame: 12, note: '换景别' });
  reviewState.addCutRange({ startFrame: 30, endFrame: 42, note: '删冗余' });

  const trackEl = make('div');
  const shotsRowEl = make('div');
  trackEl.getBoundingClientRect = () => ({ left: 0, width: 480 });
  shotsRowEl.getBoundingClientRect = () => ({ left: 0, width: 480 });

  const jumped = [];
  const trimEvents = [];
  const ov = mountStripOverlays(doc, {
    trackEl,
    shotsRowEl,
    span: twoShotSpan,
    reviewState,
    onJumpFrame: (p) => jumped.push(p),
    onTrimCommit: (p) => trimEvents.push(p),
  });
  ov.render({ viewSpan: { lo: 0, hi: 48 }, range: { inFrame: 4, outFrame: 16 }, activeFrame: 6 });

  const marks = trackEl.querySelectorAll('.wb-reel-mark');
  const splits = trackEl.querySelectorAll('.wb-reel-split');
  const cuts = trackEl.querySelectorAll('.wb-reel-cut');
  const rangeBar = trackEl.querySelectorAll('.wb-reel-range')[0];
  assert.equal(marks.length, 1);
  assert.equal(splits.length, 1);
  assert.equal(cuts.length, 1);
  assert.equal(rangeBar.hidden, false);
  assert.match(splits[0].title, /换景别/);

  // 点击批注刻度与切分刀线均跳转到准确帧
  marks[0].dispatch('click');
  splits[0].dispatch('click');
  assert.deepEqual(jumped.map((j) => `${j.shotId}:${j.frame}`), ['s01:6', 's01:12']);

  // 拖拽 s01 终点手柄：48 帧 / 480px = 0.1 帧/px，右拖 120px = +12f
  const s01End = shotsRowEl.querySelectorAll('.wb-trim-handle')
    .find((h) => h.dataset.shotId === 's01' && h.dataset.edge === 'end');
  const badge = shotsRowEl.querySelectorAll('.wb-trim-badge')[0];
  assert.ok(s01End);
  assert.equal(formatFrameDelta(12), '+12f');
  assert.equal(formatFrameDelta(-8), '-8f');

  s01End.dispatch('pointerdown', { button: 0, pointerId: 1, clientX: 240 });
  s01End.dispatch('pointermove', { clientX: 360 });
  assert.equal(badge.hidden, false);
  assert.equal(badge.textContent, '+12f');
  s01End.dispatch('pointerup', { clientX: 360 });
  assert.equal(badge.hidden, true);
  assert.equal(trimEvents.length, 1);
  assert.deepEqual(trimEvents[0], { shotId: 's01', edge: 'end', fromFrame: 24, toFrame: 36, deltaFrames: 12 });
  assert.equal(reviewState.edits.find((e) => e.type === 'trim')?.deltaFrames, 12);
  // 提交后选区高亮仍保留
  assert.equal(rangeBar.hidden, false);

  // 在 +12f 基础上左拖 200px（-20f）→ 总增量 -8f（toFrame = 16）
  s01End.dispatch('pointerdown', { button: 0, pointerId: 2, clientX: 360 });
  s01End.dispatch('pointermove', { clientX: 160 });
  assert.equal(badge.textContent, '-8f');
  s01End.dispatch('pointerup', { clientX: 160 });
  assert.equal(trimEvents[1].deltaFrames, -8);
  assert.equal(reviewState.edits.find((e) => e.type === 'trim')?.toFrame, 16);

  // 双击手柄归零，自动删除 trim 编辑记录
  s01End.dispatch('dblclick');
  assert.equal(trimEvents[2].deltaFrames, 0);
  assert.equal(reviewState.edits.find((e) => e.type === 'trim'), undefined);
  ov.dispose();
});

test('重排镜头：←/→ 与拖拽生成 reorder 编辑，复原顺序时自动删除该编辑', () => {
  const { doc } = makeDomStub();
  const reviewState = makeReviewStateStub();
  const reorders = [];
  const tb = mountStripToolbar(doc, {
    span: threeShotSpan,
    reviewState,
    onReorder: (p) => reorders.push(p),
  });

  const tog = tb.el.querySelectorAll('[data-action="toggle-reorder"]')[0];
  const row = tb.el.querySelectorAll('.wb-reorder-row')[0];
  assert.equal(row.hidden, true);

  tog.dispatch('click');
  assert.equal(row.hidden, false);
  assert.equal(tb.el.querySelectorAll('[data-action="reset-order"]')[0].hidden, true);

  // s01 右移 → ['s02', 's01', 's03']
  const firstRight = tb.el.querySelectorAll('.wb-reorder-chip')[0].querySelectorAll('[data-action="move-right"]')[0];
  firstRight.dispatch('click');
  assert.deepEqual(reviewState.edits.find((e) => e.type === 'reorder')?.toOrder, ['s02', 's01', 's03']);
  assert.equal(tb.el.querySelectorAll('[data-action="reset-order"]')[0].hidden, false);

  // s01（现在在下标 1）左移回原位 → 删除 reorder 编辑
  const secondLeft = tb.el.querySelectorAll('.wb-reorder-chip')[1].querySelectorAll('[data-action="move-left"]')[0];
  secondLeft.dispatch('click');
  assert.equal(reviewState.edits.find((e) => e.type === 'reorder'), undefined);
  assert.equal(tb.el.querySelectorAll('[data-action="reset-order"]')[0].hidden, true);

  // 拖拽 s03 到 s01 位置 → ['s03', 's01', 's02']，再点恢复顺序删除编辑
  const chips = tb.el.querySelectorAll('.wb-reorder-chip');
  chips[2].dispatch('dragstart', {});
  chips[0].dispatch('drop', {});
  assert.deepEqual(reviewState.edits.find((e) => e.type === 'reorder')?.toOrder, ['s03', 's01', 's02']);
  tb.el.querySelectorAll('[data-action="reset-order"]')[0].dispatch('click');
  assert.equal(reviewState.edits.find((e) => e.type === 'reorder'), undefined);
  assert.equal(reorders.length, 4);
  tb.dispose();
});

test('dispose() 幂等性：重复销毁不抛错，拖拽中途销毁清空全部 doc 监听并卸载叠加层', () => {
  const { doc, make } = makeDomStub();
  const reviewState = makeReviewStateStub();
  const tb = mountStripToolbar(doc, { span: twoShotSpan, reviewState, getCurrent: () => ({ shotId: 's01', frame: 10 }) });
  tb.dispose();
  tb.dispose();
  assert.equal(tb.handleKey({ key: 's' }), false);
  assert.equal(reviewState.edits.length, 0);

  const trackEl = make('div');
  const shotsRowEl = make('div');
  trackEl.getBoundingClientRect = () => ({ left: 0, width: 480 });
  const ov = mountStripOverlays(doc, { trackEl, shotsRowEl, span: twoShotSpan, reviewState });
  ov.render({ viewSpan: { lo: 0, hi: 48 } });
  assert.equal(trackEl.children.length, 1);
  assert.equal(shotsRowEl.children.length, 1);

  // 模拟拖拽中途直接 dispose：doc 上临时绑定的 pointer 监听必须彻底归零
  const handle = shotsRowEl.querySelectorAll('.wb-trim-handle')[0];
  handle.dispatch('pointerdown', { button: 0, pointerId: 9, clientX: 100 });
  assert.equal(doc.listenerCount('pointermove'), 1);
  ov.dispose();
  ov.dispose();
  assert.equal(doc.listenerCount('pointermove'), 0);
  assert.equal(doc.listenerCount('pointerup'), 0);
  assert.equal(trackEl.children.length, 0);
  assert.equal(shotsRowEl.children.length, 0);
  ov.render({ viewSpan: { lo: 0, hi: 48 } });
  assert.equal(trackEl.children.length, 0, 'dispose 后再次 render 不得重新挂载节点');
});

const NAME_FILTERED_STRIP = process.execArgv.some((a) => /^--test-(name|skip)-pattern/.test(a));
const P2_STRIP_ITEMS = ['BE244-P2-7', 'BE290-P2-5', 'BE290-P2-6'];
const p2StripSeen = new Set();
after(() => {
  const missing = NAME_FILTERED_STRIP ? [] : P2_STRIP_ITEMS.filter((id) => !p2StripSeen.has(id));
  assert.deepEqual(missing, [], `strip-editing P2 未取到样本: ${missing.join(', ')}`);
  console.log(`# p2_items_verified=${p2StripSeen.size}/${P2_STRIP_ITEMS.length} scope=strip-editing${NAME_FILTERED_STRIP ? ' name-filtered，未判定' : ''} (${P2_STRIP_ITEMS.join(' ')})`);
});

test('BE244-P2-7: 重入 trim pointerdown 先调 finishDrag(false) 收敛旧拖拽，不泄漏监听且不误提交旧句柄', () => {
  const { doc, make } = makeDomStub();
  const reviewState = makeReviewStateStub();
  const trackEl = make('div');
  const shotsRowEl = make('div');
  trackEl.getBoundingClientRect = () => ({ left: 0, width: 480 });
  shotsRowEl.getBoundingClientRect = () => ({ left: 0, width: 480 });
  const trimEvents = [];
  const ov = mountStripOverlays(doc, {
    trackEl, shotsRowEl, span: twoShotSpan, reviewState,
    onTrimCommit: (p) => trimEvents.push(p),
  });
  ov.render({ viewSpan: { lo: 0, hi: 48 } });
  const allHandles = shotsRowEl.querySelectorAll('.wb-trim-handle');
  const s01End = allHandles.find((h) => h.dataset.shotId === 's01' && h.dataset.edge === 'end');
  const s02End = allHandles.find((h) => h.dataset.shotId === 's02' && h.dataset.edge === 'end');

  // 开始拖拽 s01 终点，未释放就重入按下 s02 终点
  s01End.dispatch('pointerdown', { button: 0, pointerId: 1, clientX: 240 });
  s01End.dispatch('pointermove', { clientX: 300 });
  assert.equal('dragging' in s01End.dataset, true);
  assert.equal(doc.listenerCount('pointermove'), 1);

  s02End.dispatch('pointerdown', { button: 0, pointerId: 2, clientX: 480 });
  assert.equal('dragging' in s01End.dataset, false, '重入时旧手柄必须清除 dragging 态');
  assert.equal('dragging' in s02End.dataset, true, '新手柄应进入 dragging 态');
  assert.equal(doc.listenerCount('pointermove'), 1, '不得泄漏重复 pointermove 监听');
  assert.equal(doc.listenerCount('pointerup'), 1, '不得泄漏重复 pointerup 监听');
  assert.equal(doc.listenerCount('pointercancel'), 1, '不得泄漏重复 pointercancel 监听');
  assert.equal(trimEvents.length, 0, '旧拖拽必须被放弃而非提交');

  // 完成新拖拽只提交 s02 一次
  doc.dispatch('pointermove', { clientX: 540, stopPropagation() {} });
  doc.dispatch('pointerup', { clientX: 540, stopPropagation() {} });
  assert.equal(trimEvents.length, 1);
  assert.equal(trimEvents[0].shotId, 's02');
  assert.equal(trimEvents[0].deltaFrames, 6);
  assert.equal(doc.listenerCount('pointermove'), 0);
  ov.dispose();
  p2StripSeen.add('BE244-P2-7');
});

test('BE290-P2-5: 播放头钳位在 [span.lo, span.hi - 1] 下可通过 I/O 选中包含整片末帧的半开区间', () => {
  const { doc } = makeDomStub();
  let cur = { shotId: 's02', frame: 40 };
  let range = null;
  const tb = mountStripToolbar(doc, {
    span: twoShotSpan,
    getCurrent: () => cur,
    getRange: () => range,
    onRangeChange: (r) => { range = r; },
  });
  const readout = tb.el.querySelectorAll('.wb-edit-range')[0];

  // I=40，末帧 47 首次按 O 维持严格半开 [40, 47)；再按一次 O 扩至 [40, 48) 含末帧 47；第三次幂等不变
  tb.handleKey({ key: 'i' });
  cur = { shotId: 's02', frame: 47 };
  tb.handleKey({ key: 'o' });
  assert.deepEqual(range, { inFrame: 40, outFrame: 47 });
  assert.equal(readout.textContent, '[0040, 0047) (7f)');
  tb.handleKey({ key: 'o' });
  assert.deepEqual(range, { inFrame: 40, outFrame: 48 });
  assert.equal(readout.textContent, '[0040, 0048) (8f)');
  tb.handleKey({ key: 'o' });
  assert.deepEqual(range, { inFrame: 40, outFrame: 48 });

  // I=O=末帧 47：直接选中单末帧 [47, 48)
  tb.el.querySelectorAll('[data-action="clear-range"]')[0].dispatch('click');
  cur = { shotId: 's02', frame: 47 };
  tb.handleKey({ key: 'i' });
  tb.handleKey({ key: 'o' });
  assert.deepEqual(range, { inFrame: 47, outFrame: 48 });
  assert.equal(readout.textContent, '[0047, 0048) (1f)');

  // 先在末帧连按两次 O 设右边界为 48，再回 40 按 I 得到 [40, 48)
  tb.el.querySelectorAll('[data-action="clear-range"]')[0].dispatch('click');
  cur = { shotId: 's02', frame: 47 };
  tb.handleKey({ key: 'o' });
  assert.deepEqual(range, { inFrame: null, outFrame: 47 });
  tb.handleKey({ key: 'o' });
  assert.deepEqual(range, { inFrame: null, outFrame: 48 });
  cur = { shotId: 's02', frame: 40 };
  tb.handleKey({ key: 'i' });
  assert.deepEqual(range, { inFrame: 40, outFrame: 48 });

  // 负对照：非末帧 I=O 仍保持未完成态，不误扩展为单帧
  tb.el.querySelectorAll('[data-action="clear-range"]')[0].dispatch('click');
  cur = { shotId: 's01', frame: 10 };
  tb.handleKey({ key: 'i' });
  tb.handleKey({ key: 'o' });
  assert.deepEqual(range, { inFrame: 10, outFrame: null });
  tb.dispose();
  p2StripSeen.add('BE290-P2-5');
});

test('BE290-P2-6: normalizeRange 裁剪后恰好空区间 (hi === lo) 必须返回 null', () => {
  // 贴合右边界：lo=48, hi=48（若 hi > lo 放宽为 hi >= lo 会误返回 {48, 48}）
  assert.equal(normalizeRange(48, 60, twoShotSpan), null);
  assert.equal(normalizeRange(60, 48, twoShotSpan), null);
  // 贴合左边界（非零 span.lo）：lo=10, hi=10
  const offsetSpan = { lo: 10, hi: 48 };
  assert.equal(normalizeRange(0, 10, offsetSpan), null);
  assert.equal(normalizeRange(10, 0, offsetSpan), null);
  // 正对照：交叠恰好 1 帧仍正常返回
  assert.deepEqual(normalizeRange(47, 60, twoShotSpan), { inFrame: 47, outFrame: 48 });
  assert.deepEqual(normalizeRange(0, 11, offsetSpan), { inFrame: 10, outFrame: 11 });
  p2StripSeen.add('BE290-P2-6');
});
