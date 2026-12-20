// 北冥引擎 · 工作台画面批注叠层与修改单面板单测（纯 Node 内存 DOM 桩，零浏览器依赖）。
// SPDX-License-Identifier: MIT

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createReviewState } from './review-state.mjs';
import {
  DRAG_THRESHOLD_PX,
  clampAnchorPos,
  clientToNormalized,
  contentImageRect,
  mountAnnotationOverlay,
} from './overlay-annotate.mjs';
import { mountReviewSurface } from './surface-review-view.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

function createDomStub() {
  const doc = { activeElement: null };
  function make(tag) {
    const node = {
      tagName: String(tag).toLowerCase(),
      children: [],
      parentNode: null,
      className: '',
      type: '',
      value: '',
      placeholder: '',
      title: '',
      hidden: false,
      disabled: false,
      readOnly: false,
      offsetWidth: 0,
      offsetHeight: 0,
      naturalWidth: 0,
      naturalHeight: 0,
      files: [],
      dataset: {},
      style: {},
      attrs: {},
      listeners: {},
      ownText: '',
      ownerDocument: doc,
      selected: false,
      animated: [],
      rect: { left: 0, top: 0, width: 320, height: 180 },
      get textContent() { return this.ownText + this.children.map((c) => c.textContent).join(''); },
      set textContent(v) {
        this.ownText = String(v);
        for (const c of this.children) c.parentNode = null;
        this.children = [];
      },
      append(...nodes) {
        for (const n of nodes) {
          if (n.parentNode) n.remove();
          n.parentNode = this;
          this.children.push(n);
        }
      },
      insertBefore(n, ref) {
        if (n.parentNode) n.remove();
        n.parentNode = this;
        const idx = ref ? this.children.indexOf(ref) : -1;
        if (idx >= 0) this.children.splice(idx, 0, n);
        else this.children.push(n);
      },
      remove() {
        if (!this.parentNode) return;
        const idx = this.parentNode.children.indexOf(this);
        if (idx >= 0) this.parentNode.children.splice(idx, 1);
        this.parentNode = null;
      },
      setAttribute(k, v) { this.attrs[k] = String(v); },
      getAttribute(k) { return this.attrs[k] ?? null; },
      getBoundingClientRect() { return { ...this.rect }; },
      focus() { doc.activeElement = this; },
      select() { this.selected = true; },
      setSelectionRange() { this.selected = true; },
      animate(kf, opts) { this.animated.push({ kf, opts }); return {}; },
      addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); },
      removeEventListener(type, fn) {
        const list = this.listeners[type];
        if (!list) return;
        const idx = list.indexOf(fn);
        if (idx >= 0) list.splice(idx, 1);
      },
      dispatch(type, ev = {}) {
        const event = { target: this, prevented: false, stopped: false, ...ev };
        event.preventDefault = () => { event.prevented = true; };
        event.stopPropagation = () => { event.stopped = true; };
        for (const fn of [...(this.listeners[type] ?? [])]) fn(event);
        return event;
      },
      querySelectorAll(sel) {
        const matchOne = (n, token) => (
          token.startsWith('.')
            ? String(n.className).split(/\s+/).includes(token.slice(1))
            : n.tagName === token.toLowerCase()
        );
        const tokens = sel.trim().split(/\s+/);
        let pool = [this];
        for (const token of tokens) {
          const next = [];
          const walk = (p) => {
            for (const c of p.children) {
              if (matchOne(c, token)) next.push(c);
              walk(c);
            }
          };
          for (const base of pool) walk(base);
          pool = [...new Set(next)];
        }
        return pool;
      },
      querySelector(sel) { return this.querySelectorAll(sel)[0] ?? null; },
    };
    return node;
  }
  doc.createElement = make;
  return { doc, make };
}

function fakeTimers() {
  const map = new Map();
  let next = 1;
  return {
    get size() { return map.size; },
    set(fn, ms) { const id = next++; map.set(id, { fn, ms }); return id; },
    clear(id) { map.delete(id); },
    fireAll() {
      const fns = [...map.values()].map((x) => x.fn);
      map.clear();
      for (const fn of fns) fn();
    },
  };
}

function memStorage() {
  const m = new Map();
  return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, String(v)) };
}

// ---------- 1. 纯几何与坐标换算 ----------

test('contentImageRect：16:9 落入正方形、竖幅落入宽框、自然尺寸为 0 兜底', () => {
  assert.deepEqual(
    contentImageRect({ left: 10, top: 20, width: 400, height: 400 }, 1920, 1080),
    { left: 10, top: 107.5, width: 400, height: 225 },
    '16:9 在正方形画框中上下留黑边，内容高度 225',
  );
  assert.deepEqual(
    contentImageRect({ left: 0, top: 0, width: 800, height: 400 }, 900, 1600),
    { left: 287.5, top: 0, width: 225, height: 400 },
    '竖幅 9:16 在宽框中左右留黑边，内容宽度 225',
  );
  assert.deepEqual(
    contentImageRect({ left: 5, top: 8, width: 640, height: 360 }, 0, 0),
    { left: 5, top: 8, width: 640, height: 360 },
    'naturalWidth/Height 为 0 时退回 viewRect',
  );
  assert.deepEqual(
    contentImageRect({ left: 5, top: 8, width: 640, height: 360 }, Number.NaN, 1080),
    { left: 5, top: 8, width: 640, height: 360 },
  );
});

test('clientToNormalized：消除黑边偏移、四位小数并裁剪到 [0, 1]', () => {
  const square = { left: 10, top: 20, width: 400, height: 400 };
  // 16:9 在 square 内实际矩形是 left=10, top=107.5, width=400, height=225
  assert.deepEqual(clientToNormalized(210, 220, square, 1920, 1080), { x: 0.5, y: 0.5, inside: true });
  assert.deepEqual(clientToNormalized(10, 107.5, square, 1920, 1080), { x: 0, y: 0, inside: true });
  assert.deepEqual(clientToNormalized(410, 332.5, square, 1920, 1080), { x: 1, y: 1, inside: true });
  assert.deepEqual(clientToNormalized(210, 50, square, 1920, 1080), { x: 0.5, y: 0, inside: false }, '上黑边裁剪为 y=0 且 inside=false');
  assert.deepEqual(clientToNormalized(500, 400, square, 1920, 1080), { x: 1, y: 1, inside: false }, '右下越界裁剪为 (1, 1)');
  assert.equal(clientToNormalized(143.3333, 182.5, square, 1920, 1080).x, 0.3333, '四位小数精度');
});

test('clampAnchorPos：靠右边与底边点击时浮层严格留在画框与视口内', () => {
  const desktop = clampAnchorPos(0.95, 0.95, { left: 100, top: 80, width: 640, height: 360 }, { width: 300, height: 70 }, { width: 1440, height: 900 });
  assert.ok(desktop.left >= 6 && desktop.left + 300 <= 640 - 6, `宽屏右侧不得溢出: ${JSON.stringify(desktop)}`);
  assert.ok(desktop.top >= 6 && desktop.top + 70 <= 360 - 6, `宽屏底部不得溢出: ${JSON.stringify(desktop)}`);

  const mobile = clampAnchorPos(0.9, 0.9, { left: 14, top: 60, width: 362, height: 204 }, { width: 340, height: 90 }, { width: 390, height: 844 });
  assert.ok(14 + mobile.left >= 6 && 14 + mobile.left + 340 <= 390 - 6, `390px 窄屏左右不得溢出: ${JSON.stringify(mobile)}`);
  assert.ok(60 + mobile.top >= 6 && 60 + mobile.top + 90 <= 844 - 6, `390px 窄屏上下不得溢出: ${JSON.stringify(mobile)}`);
});

// ---------- 2. 画面批注叠层（overlay-annotate.mjs） ----------

test('overlay-annotate：点击(<6px)建点、拖拽(>=6px)画框、Enter 保存、Esc 取消、帧隔离与高亮', () => {
  const { make } = createDomStub();
  const viewEl = make('div');
  viewEl.rect = { left: 0, top: 0, width: 400, height: 400 };
  const imgEl = make('img');
  imgEl.naturalWidth = 1920;
  imgEl.naturalHeight = 1080; // contentImageRect: top=87.5, h=225

  const state = createReviewState({ filmId: 'f_ui', storage: memStorage(), now: () => 1000 });
  let ctx = { shotId: 's01', frame: 18, localFrame: 18, rev: 3, pendingOps: [] };
  let enabled = true;
  const created = [];
  const selected = [];
  const overlay = mountAnnotationOverlay(viewEl, imgEl, {
    reviewState: state,
    getContext: () => ctx,
    isEnabled: () => enabled,
    onCreated: (a) => created.push(a),
    onSelected: (a) => selected.push(a),
  });

  const layer = overlay.el;
  assert.ok(layer, '应挂载 .wb-ann-layer');
  assert.equal(layer.style.top, '21.875%', '叠层应精确贴齐 object-fit:contain 内容框');
  assert.equal(layer.style.height, '56.25%');

  // 1) 点选（位移 < 6px）→ 打开 composer，默认分类「构图」
  layer.dispatch('pointerdown', { button: 0, pointerId: 1, clientX: 200, clientY: 200 });
  layer.dispatch('pointermove', { pointerId: 1, clientX: 203, clientY: 202 }); // dist ≈ 3.6 < 6
  const draftBox = layer.querySelector('.wb-ann-draft-box');
  assert.equal(draftBox.hidden, true, `拖拽距离 < ${DRAG_THRESHOLD_PX}px 不应显示虚线框`);
  layer.dispatch('pointerup', { pointerId: 1, clientX: 203, clientY: 202 });

  const composer = layer.querySelector('.wb-ann-composer');
  const draftPin = layer.querySelector('.wb-ann-draft-pin');
  const input = layer.querySelector('.wb-ann-input');
  assert.equal(composer.hidden, false, '点选后打开原位输入条');
  assert.equal(draftPin.hidden, false, '点选后显示待落点图钉');
  assert.equal(layer.querySelectorAll('.wb-ann-chip')[0].getAttribute('aria-pressed'), 'true', '默认选中「构图」');

  // 空输入回车不保存且标 invalid
  input.value = '   ';
  input.dispatch('keydown', { key: 'Enter' });
  assert.equal(state.annotations.length, 0);
  assert.equal('invalid' in input.dataset, true);

  // Esc 取消并隐藏草稿
  input.dispatch('keydown', { key: 'Escape' });
  assert.equal(composer.hidden, true);
  assert.equal(draftPin.hidden, true);

  // 重新点选、切换分类为「光影」后 Enter 保存
  layer.dispatch('pointerdown', { button: 0, pointerId: 2, clientX: 200, clientY: 200 });
  layer.dispatch('pointerup', { pointerId: 2, clientX: 200, clientY: 200 });
  layer.querySelectorAll('.wb-ann-chip')[1].dispatch('click'); // 光影
  input.value = '主体脸部偏暗';
  input.dispatch('keydown', { key: 'Enter' });
  assert.equal(composer.hidden, true);
  assert.equal(created.length, 1);
  assert.equal(created[0].kind, 'point');
  assert.equal(created[0].category, '光影');
  assert.equal(created[0].x, 0.5);
  assert.equal(created[0].y, 0.5);
  assert.equal(layer.querySelectorAll('.wb-ann-pin').length, 1);
  assert.equal(layer.querySelector('.wb-ann-pin').textContent, '1');

  // 2) 拖拽（>= 6px，含反向拖拽）→ 显示虚线框并保存 kind='box'
  layer.dispatch('pointerdown', { button: 0, pointerId: 3, clientX: 280, clientY: 245 });
  layer.dispatch('pointermove', { pointerId: 3, clientX: 120, clientY: 132.5 }); // dist > 6
  assert.equal(draftBox.hidden, false, '拖拽 >= 6px 实时显示虚线框');
  layer.dispatch('pointerup', { pointerId: 3, clientX: 120, clientY: 132.5 });
  assert.equal(composer.hidden, false);
  input.value = '这里边缘裁切太紧';
  input.dispatch('keydown', { key: 'Enter' });
  assert.equal(created.length, 2);
  assert.equal(created[1].kind, 'box');
  assert.equal(created[1].x, 0.3);
  assert.equal(created[1].y, 0.2);
  assert.equal(created[1].w, 0.4);
  assert.equal(created[1].h, 0.5);
  assert.equal(layer.querySelectorAll('.wb-ann-box').length, 1);
  assert.equal(layer.querySelector('.wb-ann-idx').textContent, '2');

  // 3) 点击已有标记 → 气泡、编辑、高亮、删除
  const firstPin = layer.querySelector('.wb-ann-pin');
  firstPin.dispatch('click');
  const pop = layer.querySelector('.wb-ann-pop');
  assert.equal(pop.hidden, false);
  assert.equal(selected.length, 1);
  assert.equal(layer.querySelector('.wb-ann-pop-note').textContent, '主体脸部偏暗');
  // 点击编辑 → 原位 composer 预填并更新
  layer.querySelectorAll('.wb-ann-pop-acts button')[0].dispatch('click');
  assert.equal(pop.hidden, true);
  assert.equal(composer.hidden, false);
  assert.equal(input.value, '主体脸部偏暗');
  input.value = '补光提亮半档';
  input.dispatch('keydown', { key: 'Enter' });
  assert.equal(state.annotations[0].note, '补光提亮半档');

  // highlight 聚焦并触发动效
  overlay.highlight(created[1].id);
  const boxMarker = layer.querySelector('.wb-ann-box');
  assert.equal('active' in boxMarker.dataset, true);
  assert.equal(boxMarker.animated.length, 1);

  // 切到另一帧 → 当前帧标记隐藏（仅渲染当前 shotId+frame）
  ctx = { shotId: 's01', frame: 24, localFrame: 24, rev: 3, pendingOps: [] };
  overlay.render();
  assert.equal(layer.querySelectorAll('.wb-ann-pin').length, 0);
  assert.equal(layer.querySelectorAll('.wb-ann-box').length, 0);

  // 切回原帧后删除第一条
  ctx = { shotId: 's01', frame: 18, localFrame: 18, rev: 3, pendingOps: [] };
  overlay.render();
  layer.querySelector('.wb-ann-pin').dispatch('click');
  layer.querySelectorAll('.wb-ann-pop-acts button')[1].dispatch('click'); // 删除
  assert.equal(state.annotations.length, 1);

  // 4) 禁用状态：data-disabled 置位，点击被忽略（透传准星）
  enabled = false;
  overlay.render();
  assert.equal('disabled' in layer.dataset, true);
  layer.dispatch('pointerdown', { button: 0, pointerId: 4, clientX: 200, clientY: 200 });
  layer.dispatch('pointerup', { pointerId: 4, clientX: 200, clientY: 200 });
  assert.equal(composer.hidden, true, '关闭批注模式时点击不得弹出输入条');

  // 5) dispose 清理节点与监听（幂等）
  overlay.dispose();
  assert.equal(viewEl.children.includes(layer), false);
  assert.equal(Object.values(layer.listeners).flat().length, 0, 'dispose 应注销全部叠层监听');
  overlay.dispose(); // 幂等
});

// ---------- 3. 修改单面板（surface-review-view.mjs） ----------

test('surface-review-view：空态、筛选、列表行、跳帧、原位编辑、删除与清空撤回', () => {
  const { make } = createDomStub();
  const root = make('section');
  const state = createReviewState({ filmId: 'demo_film', storage: memStorage(), now: () => 2000 });
  const jumped = [];
  const picked = [];

  const view = mountReviewSurface(root, {
    reviewState: state,
    getExportContext: () => ({ film: { id: 'demo_film', baseRev: 5, fps: 24, size: [1920, 1080] }, shots: [{ id: 's01', start: 0, end: 48 }] }),
    onJump: (t) => jumped.push(t),
    onSelectAnnotation: (id) => picked.push(id),
  });

  // 空态：列表隐藏，单行提示可见，复制/下载/清空禁用，导入与查看 JSON 可用
  const listEl = root.querySelector('.wb-rev-list');
  const emptyEl = root.querySelector('.wb-rev-empty');
  const actsBtns = root.querySelectorAll('.wb-rev-acts button');
  const [copyBtn, copyJsonBtn, downloadBtn, importBtn, viewJsonBtn, clearBtn] = actsBtns;
  assert.equal(listEl.hidden, true);
  assert.equal(emptyEl.hidden, false);
  assert.equal(copyBtn.disabled, true);
  assert.equal(copyJsonBtn.disabled, true);
  assert.equal(downloadBtn.disabled, true);
  assert.equal(importBtn.disabled, false);
  assert.equal(viewJsonBtn.disabled, false);
  assert.equal(clearBtn.disabled, true);

  // 写入 1 条批注 + 5 类剪辑操作
  const ann = state.addAnnotation({ shotId: 's01', frame: 18, kind: 'point', x: 0.62, y: 0.31, category: '构图', note: '人物往右移一点' });
  state.addSplit({ shotId: 's01', atFrame: 24, note: '情绪转折' });
  state.addCutRange({ startFrame: 90, endFrame: 102, note: '节奏拖沓' });
  state.addRangeNote({ startFrame: 30, endFrame: 42, category: '动作', note: '脚步太快' });
  state.setTrim({ shotId: 's01', edge: 'end', fromFrame: 48, toFrame: 36, note: '' });
  state.setReorder({ fromOrder: ['s01', 's02'], toOrder: ['s02', 's01'], note: '倒叙开场' });
  view.render();

  assert.equal(emptyEl.hidden, true);
  assert.equal(listEl.hidden, false);
  assert.equal(copyBtn.disabled, false);
  assert.equal(copyBtn.textContent, '复制修改单 (6)');
  const tabs = root.querySelectorAll('.wb-rev-tab');
  assert.deepEqual(tabs.map((t) => t.textContent), ['全部 (6)', '批注 (1)', '剪辑 (5)']);

  // 检查列表项帧号、标签、坐标
  const rows = root.querySelectorAll('.wb-rev-item');
  assert.equal(rows.length, 6);
  assert.equal(rows[0].querySelector('.wb-rev-frame').textContent, '0018');
  assert.equal(rows[0].querySelector('.wb-rev-shot').textContent, 's01');
  assert.equal(rows[0].querySelector('.wb-rev-tag').textContent, '构图');
  assert.equal(rows[0].querySelector('.wb-rev-coord').textContent, '0.62, 0.31');
  assert.deepEqual(rows.slice(1).map((r) => r.querySelector('.wb-rev-tag').textContent), ['切分', '删段', '区间·动作', '调长 -12f', '重排']);
  assert.equal(rows[2].querySelector('.wb-rev-frame').textContent, '[0090, 0102)');

  // 点击帧号跳帧并选中批注
  rows[0].querySelector('.wb-rev-frame').dispatch('click');
  assert.deepEqual(jumped[0], { shotId: 's01', frame: 18 });
  assert.deepEqual(picked, [ann.id]);

  // 筛选标签切换
  tabs[1].dispatch('click'); // 批注
  assert.equal(root.querySelectorAll('.wb-rev-item').length, 1);
  tabs[2].dispatch('click'); // 剪辑
  assert.equal(root.querySelectorAll('.wb-rev-item').length, 5);
  tabs[0].dispatch('click'); // 全部

  // 原位编辑：Esc 取消、Enter 保存
  root.querySelectorAll('.wb-rev-item')[0].querySelector('.wb-rev-note').dispatch('click');
  let noteInp = root.querySelector('.wb-rev-note-input');
  assert.ok(noteInp);
  noteInp.value = '临时改动';
  noteInp.dispatch('keydown', { key: 'Escape' });
  assert.equal(state.annotations[0].note, '人物往右移一点', 'Esc 取消不得修改原值');

  root.querySelectorAll('.wb-rev-item')[0].querySelector('.wb-rev-note').dispatch('click');
  noteInp = root.querySelector('.wb-rev-note-input');
  noteInp.value = '往右偏移 10%';
  noteInp.dispatch('keydown', { key: 'Enter' });
  assert.equal(state.annotations[0].note, '往右偏移 10%');

  // 删除单条
  root.querySelectorAll('.wb-rev-item')[1].querySelector('.wb-rev-del').dispatch('click');
  assert.equal(state.count, 5);

  // 清空 + 恢复清空（一步撤回）
  clearBtn.dispatch('click');
  assert.equal(state.count, 0);
  assert.equal(clearBtn.textContent, '恢复清空');
  assert.equal(clearBtn.disabled, false);
  clearBtn.dispatch('click');
  assert.equal(state.count, 5);
  assert.equal(clearBtn.textContent, '清空');

  view.dispose();
  assert.equal(root.children.length, 0);
});

test('surface-review-view：剪贴板成功、失败降级选中 JSON、下载文件名、查看 JSON、导入成功与报错', async () => {
  const { make } = createDomStub();
  const root = make('section');
  const timers = fakeTimers();
  const state = createReviewState({ filmId: 'clip_01', storage: memStorage(), now: () => 3000 });
  state.addAnnotation({ shotId: 's01', frame: 12, kind: 'point', x: 0.25, y: 0.75, category: '字幕', note: '字号加大' });

  const copied = [];
  const downloads = [];
  let shouldFailCopy = false;
  const view = mountReviewSurface(root, {
    reviewState: state,
    getExportContext: () => ({ film: { id: 'clip_01', baseRev: 7, fps: 24 }, shots: [{ id: 's01', start: 0, end: 48 }], span: { lo: 0, hi: 48 } }),
    clipboardImpl: {
      async writeText(t) {
        if (shouldFailCopy) throw new Error('NotAllowedError');
        copied.push(t);
      },
    },
    downloadImpl: (payload) => downloads.push(payload),
    setTimeoutImpl: timers.set,
    clearTimeoutImpl: timers.clear,
  });

  const [copyBtn, copyJsonBtn, downloadBtn, importBtn, viewJsonBtn] = root.querySelectorAll('.wb-rev-acts button');
  const statusEl = root.querySelector('.wb-rev-status');
  const jsonBox = root.querySelector('.wb-rev-json');

  // 1) 复制修改单成功：包含中文摘要与 JSON 块，显示「已复制」并在 1.6s 后清除
  assert.equal(await view.copyFormatted(true), true);
  assert.equal(copied.length, 1);
  assert.ok(copied[0].includes('clip_01') && copied[0].includes('```json'));
  assert.equal(statusEl.textContent, '已复制');
  assert.equal(timers.size, 1);
  timers.fireAll();
  assert.equal(statusEl.textContent, '');

  // 2) 仅 JSON 复制成功
  assert.equal(await view.copyFormatted(false), true);
  assert.equal(JSON.parse(copied[1]).schema, 'beiming.workbench-review/1');

  // 3) 剪贴板失败降级：自动展开 JSON 框、选中文本、显示中文提示
  shouldFailCopy = true;
  assert.equal(await view.copyFormatted(true), false);
  assert.equal(jsonBox.hidden, false);
  assert.equal(jsonBox.selected, true);
  assert.ok(jsonBox.value.includes('字号加大'));
  assert.equal(statusEl.textContent, '剪贴板受限，已选中下方内容请按 Cmd/Ctrl+C');
  assert.equal('warn' in statusEl.dataset, true);

  // 4) 查看 JSON 切换 + 下载 .json
  viewJsonBtn.dispatch('click'); // 关
  assert.equal(jsonBox.hidden, true);
  viewJsonBtn.dispatch('click'); // 开（切回实时 JSON）
  assert.equal(jsonBox.hidden, false);
  assert.equal(JSON.parse(jsonBox.value).film.baseRev, 7);

  downloadBtn.dispatch('click');
  assert.equal(downloads.length, 1);
  assert.equal(downloads[0].filename, 'clip_01-review-v7.json');
  assert.equal(JSON.parse(downloads[0].content).annotations.length, 1);

  // 5) 导入抽屉：空内容/非法键名报错，合法 JSON 合并与替换成功
  importBtn.dispatch('click');
  const drawer = root.querySelector('.wb-rev-import');
  const importInput = root.querySelector('.wb-rev-import-text');
  const errEl = root.querySelector('.wb-rev-error');
  const [replaceBtn, mergeBtn] = root.querySelectorAll('.wb-rev-import-acts button');
  assert.equal(drawer.hidden, false);

  replaceBtn.dispatch('click');
  assert.equal(errEl.hidden, false, '空输入必须内联报错');

  importInput.value = '{"__proto__":{"polluted":true}}';
  replaceBtn.dispatch('click');
  assert.equal(errEl.hidden, false, '原型污染键名必须报错并留在抽屉');
  assert.equal(drawer.hidden, false);

  // 合并导入（带 fenced markdown）
  importInput.value = '回复如下：\n```json\n{"schema":"beiming.workbench-review/1","annotations":[{"shotId":"s01","frame":30,"kind":"point","x":0.5,"y":0.5,"category":"声音","note":"背景声略大"}],"edits":[]}\n```';
  mergeBtn.dispatch('click');
  assert.equal(drawer.hidden, true, '导入成功后关闭抽屉');
  assert.equal(state.annotations.length, 2, '合并导入保留原有并追加新批注');

  // 替换导入
  importBtn.dispatch('click');
  importInput.value = JSON.stringify({ schema: 'beiming.workbench-review/1', annotations: [], edits: [{ type: 'split', shotId: 's01', atFrame: 20, note: '新切点' }] });
  replaceBtn.dispatch('click');
  assert.equal(state.annotations.length, 0);
  assert.equal(state.edits.length, 1);

  // 文件选择器导入 .json
  importBtn.dispatch('click');
  const fileInput = root.querySelector('.wb-rev-file');
  fileInput.files = [{
    async text() {
      return JSON.stringify({
        schema: 'beiming.workbench-review/1',
        annotations: [{ shotId: 's01', frame: 6, kind: 'point', x: 0.1, y: 0.2, category: '构图', note: '文件导入批注' }],
        edits: [],
      });
    },
  }];
  fileInput.dispatch('change');
  await new Promise((r) => setTimeout(r, 0));
  assert.ok(importInput.value.includes('文件导入批注'));
  replaceBtn.dispatch('click');
  assert.equal(state.annotations.length, 1);
  assert.equal(state.annotations[0].note, '文件导入批注');

  // 6) dispose 清理待执行定时器与监听
  shouldFailCopy = false;
  copyBtn.dispatch('click');
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(timers.size, 1);
  view.dispose();
  assert.equal(timers.size, 0, 'dispose 必须清掉状态提示定时器');
  view.dispose();
  assert.equal(copyJsonBtn.listeners.click?.length ?? 0, 0, 'dispose 必须移除动作栏监听');
});

test('surface-review-view：默认 Blob 下载即时 revokeObjectURL，且空剪贴板环境优雅降级', async () => {
  const { make } = createDomStub();
  const root = make('section');
  const state = createReviewState({ filmId: 'blob_film', storage: memStorage(), now: () => 4000 });
  state.addAnnotation({ shotId: 's01', frame: 4, kind: 'point', x: 0.5, y: 0.5, category: '构图', note: '居中' });

  const created = [];
  const revoked = [];
  const origCreate = URL.createObjectURL;
  const origRevoke = URL.revokeObjectURL;
  URL.createObjectURL = () => { const u = `blob:rev-${created.length}`; created.push(u); return u; };
  URL.revokeObjectURL = (u) => { revoked.push(u); };
  try {
    const view = mountReviewSurface(root, {
      reviewState: state,
      getExportContext: () => ({ film: { id: 'blob_film', baseRev: 2 } }),
      clipboardImpl: {}, // 无 writeText，验证降级
    });
    const [, , downloadBtn] = root.querySelectorAll('.wb-rev-acts button');
    downloadBtn.dispatch('click');
    assert.equal(created.length, 1);
    assert.deepEqual(revoked, created, '下载触发后必须立即 revokeObjectURL');

    assert.equal(await view.copyFormatted(false), false);
    assert.equal(root.querySelector('.wb-rev-json').hidden, false);
    assert.equal(root.querySelector('.wb-rev-status').textContent, '剪贴板受限，已选中下方内容请按 Cmd/Ctrl+C');
    view.dispose();
  } finally {
    URL.createObjectURL = origCreate;
    URL.revokeObjectURL = origRevoke;
  }
});

// ---------- 4. 净室与预算守卫 ----------

test('净室、美学与行数预算守卫', () => {
  const annSrc = fs.readFileSync(path.join(HERE, 'overlay-annotate.mjs'), 'utf8');
  const revSrc = fs.readFileSync(path.join(HERE, 'surface-review-view.mjs'), 'utf8');
  const cssSrc = fs.readFileSync(path.join(HERE, 'styles-review.css'), 'utf8');

  assert.ok(annSrc.split('\n').length - 1 <= 420, 'overlay-annotate.mjs 必须 <= 420 行');
  assert.ok(revSrc.split('\n').length - 1 <= 420, 'surface-review-view.mjs 必须 <= 420 行');
  assert.ok(cssSrc.split('\n').length - 1 <= 320, 'styles-review.css 必须 <= 320 行');

  const spdxMit = ['SPDX', 'License-Identifier: MIT'].join('-');
  for (const [name, src] of [['overlay-annotate.mjs', annSrc], ['surface-review-view.mjs', revSrc]]) {
    assert.ok(src.includes(spdxMit), `${name} 缺少 MIT 头`);
    assert.equal(/from\s+['"]node:|process\.env|\bimport\s*\(|catch\s*(?:\([^)]*\))?\s*\{\s*\}/.test(src), false, `${name} 不得含禁用模式`);
  }
  assert.equal(/gradient\(|box-shadow\s*:|#[0-9a-f]{3,8}\b|\brgba?\(|\boklch\(/i.test(cssSrc), false, 'styles-review.css 仅使用 styles.css 变量，零渐变零阴影零硬编码色值');
  assert.ok(cssSrc.includes('@media (max-width: 720px)'), '缺少窄屏响应式规则');
  assert.ok(cssSrc.includes('@media (prefers-reduced-motion: reduce)'), '缺少减少动态效果规则');
});

test('BE244-P2-1: 本地存储失败展示独立 role=alert 警告，不被复制提示清除，恢复后自动隐藏', async () => {
  const { make } = createDomStub();
  const root = make('section');
  let failWrite = true;
  const flaky = {
    getItem() { throw new Error('SecurityError: blocked'); },
    setItem() { if (failWrite) throw new Error('QuotaExceededError: full'); },
  };
  const state = createReviewState({ filmId: 'f_warn', storage: flaky, now: () => 5000 });
  const timers = fakeTimers();
  const view = mountReviewSurface(root, {
    reviewState: state,
    clipboardImpl: { async writeText() {} },
    setTimeoutImpl: timers.set,
    clearTimeoutImpl: timers.clear,
  });
  const warnEl = root.querySelector('.wb-rev-storage-warn');
  assert.ok(warnEl);
  assert.equal(warnEl.getAttribute('role'), 'alert');
  assert.equal(warnEl.hidden, false);
  assert.match(warnEl.textContent, /SecurityError: blocked/);

  state.addAnnotation({ shotId: 's01', frame: 2, x: 0.5, y: 0.5, note: '仅内存保存' });
  view.render();
  assert.equal(warnEl.hidden, false);
  assert.match(warnEl.textContent, /QuotaExceededError: full/);

  assert.equal(await view.copyFormatted(true), true);
  assert.equal(root.querySelector('.wb-rev-status').textContent, '已复制');
  timers.fireAll();
  assert.equal(root.querySelector('.wb-rev-status').textContent, '');
  assert.equal(warnEl.hidden, false, '复制提示结束不得清除存储告警');
  assert.match(warnEl.textContent, /QuotaExceededError: full/);

  failWrite = false;
  state.addSplit({ shotId: 's01', atFrame: 6 });
  view.render();
  assert.equal(warnEl.hidden, true);
  assert.equal(warnEl.textContent, '');
  view.dispose();
});

// 逐条 P2 的真实样本登记（与 PR #291 同口径；名字过滤时不判定分母）。
const NAME_FILTERED_UI = process.execArgv.some((a) => /^--test-(name|skip)-pattern/.test(a));
const P2_UI_ITEMS = ['BE244-P2-4', 'BE244-P2-5', 'BE244-P2-6'];
const p2UiSeen = new Set();
after(() => {
  const missing = NAME_FILTERED_UI ? [] : P2_UI_ITEMS.filter((id) => !p2UiSeen.has(id));
  assert.deepEqual(missing, [], `review-ui P2 未取到样本: ${missing.join(', ')}`);
  console.log(`# p2_items_verified=${p2UiSeen.size}/${P2_UI_ITEMS.length} scope=review-ui${NAME_FILTERED_UI ? ' name-filtered，未判定' : ''} (${P2_UI_ITEMS.join(' ')})`);
});

test('BE244-P2-4: trim 点击跳转按 shot/film 有效帧范围 clamp（负值与超上限均安全收敛）', () => {
  const { make } = createDomStub();
  const root = make('section');
  const state = createReviewState({ filmId: 'f_trim_clamp', storage: memStorage(), now: () => 6000 });
  state.setTrim({ shotId: 's01', edge: 'end', fromFrame: 24, toFrame: 36, note: '超出 s01 上限' });
  state.setTrim({ shotId: 's02', edge: 'end', fromFrame: 48, toFrame: 60, note: '超出整片上限' });
  const jumped = [];
  let ctx = {
    film: { id: 'f_trim_clamp', baseRev: 1 },
    shots: [{ id: 's01', start: 0, end: 24 }, { id: 's02', start: 24, end: 48 }],
    span: { lo: 0, hi: 48, shots: [{ id: 's01', start: 0, end: 24 }, { id: 's02', start: 24, end: 48 }] },
  };
  const view = mountReviewSurface(root, { reviewState: state, getExportContext: () => ctx, onJump: (t) => jumped.push(t) });
  const frameBtns = () => root.querySelectorAll('.wb-rev-frame');
  frameBtns()[0].dispatch('click');
  frameBtns()[1].dispatch('click');
  assert.deepEqual(jumped, [{ shotId: 's01', frame: 23 }, { shotId: 's02', frame: 47 }], 'trim 超上限必须 clamp 到所属镜头末帧');

  // 负值 toFrame（导入/异常态）与仅 span 兜底：s02=[24,48) 内负值应收敛到 24；无 shot 命中时按 span [10, 30) clamp
  const stateNeg = createReviewState({
    filmId: 'f_trim_neg',
    storage: {
      getItem: () => JSON.stringify({
        schema: 'beiming.workbench-review/1',
        annotations: [],
        edits: [
          { id: 'e1', type: 'trim', shotId: 's02', edge: 'start', fromFrame: 24, toFrame: -5, deltaFrames: -29 },
          { id: 'e2', type: 'trim', shotId: 's99', edge: 'end', fromFrame: 20, toFrame: 99, deltaFrames: 79 },
        ],
      }),
      setItem() {},
    },
  });
  // normalizeEdit 拒绝负值 trim（保留正值 e2），再构造只读 state 桩覆盖 describeEdit 的防御性负值 clamp。
  const negState = {
    annotations: [],
    edits: [
      { id: 'e1', type: 'trim', shotId: 's02', edge: 'start', fromFrame: 24, toFrame: -5, deltaFrames: -29 },
      { id: 'e2', type: 'trim', shotId: 's99', edge: 'end', fromFrame: 20, toFrame: 99, deltaFrames: 79 },
    ],
  };
  assert.deepEqual(stateNeg.edits.map((e) => e.id), ['e2']);
  const negJumps = [];
  const rootNeg = make('section');
  ctx = { shots: [{ id: 's02', start: 24, end: 48 }], span: { lo: 10, hi: 30, shots: [{ id: 's02', start: 24, end: 48 }] } };
  const negView = mountReviewSurface(rootNeg, { reviewState: negState, getExportContext: () => ctx, onJump: (t) => negJumps.push(t) });
  rootNeg.querySelectorAll('.wb-rev-frame').forEach((b) => b.dispatch('click'));
  assert.deepEqual(negJumps, [{ shotId: 's02', frame: 24 }, { shotId: 's99', frame: 29 }], '负值 clamp 到镜头起点，未知镜头 clamp 到整片末帧');

  // 无任何 shot/span 边界时负值退回 0
  const bareJumps = [];
  const rootBare = make('section');
  const bareView = mountReviewSurface(rootBare, {
    reviewState: { annotations: [], edits: [{ id: 'e1', type: 'trim', shotId: 's01', edge: 'start', fromFrame: 0, toFrame: -7, deltaFrames: -7 }] },
    onJump: (t) => bareJumps.push(t),
  });
  rootBare.querySelector('.wb-rev-frame').dispatch('click');
  assert.deepEqual(bareJumps, [{ shotId: 's01', frame: 0 }]);

  bareView.dispose();
  negView.dispose();
  view.dispose();
  p2UiSeen.add('BE244-P2-4');
});

test('BE244-P2-5: 只读 JSON 视图在仅 exportedAt 推进的并发重绘下不重写 value、保留选区，实质变更时正常刷新', async () => {
  const { make } = createDomStub();
  const root = make('section');
  let clock = 10000;
  let baseRev = 1;
  const state = createReviewState({ filmId: 'f_json_sel', storage: memStorage(), now: () => (clock += 1000) });
  state.addAnnotation({ shotId: 's01', frame: 2, x: 0.5, y: 0.5, category: '构图', note: '初始' });

  const view = mountReviewSurface(root, {
    reviewState: state,
    getExportContext: () => ({ film: { id: 'f_json_sel', baseRev, fps: 24 }, shots: [{ id: 's01', start: 0, end: 24 }] }),
    clipboardImpl: { async writeText() { throw new Error('NotAllowedError'); } },
  });
  const [, , , , viewJsonBtn] = root.querySelectorAll('.wb-rev-acts button');
  const jsonBox = root.querySelector('.wb-rev-json');
  let rawVal = jsonBox.value;
  let writeCount = 0;
  Object.defineProperty(jsonBox, 'value', {
    configurable: true,
    get() { return rawVal; },
    set(v) { writeCount += 1; rawVal = v; },
  });

  // 打开 JSON 视图：首绘写入一次
  viewJsonBtn.dispatch('click');
  assert.equal(writeCount, 1);
  const firstExportedAt = JSON.parse(jsonBox.value).exportedAt;
  jsonBox.selectionStart = 5;
  jsonBox.selectionEnd = 18;

  // 模拟并发重绘且 clock 大幅前进（仅 exportedAt 改变）：绝不得重写 jsonBox.value
  clock += 60000;
  view.render();
  view.render();
  assert.equal(writeCount, 1, '仅 exportedAt 变化时不得重写只读 JSON 文本框');
  assert.equal(jsonBox.selectionStart, 5);
  assert.equal(jsonBox.selectionEnd, 18);
  assert.equal(JSON.parse(jsonBox.value).exportedAt, firstExportedAt);

  // 实质内容变更（baseRev 递增）时必须刷新
  baseRev = 2;
  view.render();
  assert.equal(writeCount, 2, '实质内容变化时必须刷新 JSON 视图');
  assert.equal(JSON.parse(jsonBox.value).film.baseRev, 2);

  // 关闭再打开时刷新时间戳
  viewJsonBtn.dispatch('click');
  viewJsonBtn.dispatch('click');
  assert.equal(writeCount, 3, '手动重开 JSON 视图应刷新最新快照');

  // 剪贴板失败降级文本在并发重绘下也不得重复赋值破坏选区
  assert.equal(await view.copyFormatted(true), false);
  const afterFallbackWrites = writeCount;
  clock += 5000;
  view.render();
  assert.equal(writeCount, afterFallbackWrites, '降级文案在无内容变更重绘下不得重写');
  view.dispose();
  p2UiSeen.add('BE244-P2-5');
});

test('BE244-P2-6: releasePointerCapture 在 capture 丢失/NotFoundError 时安全守卫不抛异常，非预期错误仍抛出', () => {
  const { make } = createDomStub();
  const makeOverlay = (layerOverrides) => {
    const viewEl = make('div');
    viewEl.rect = { left: 0, top: 0, width: 320, height: 180 };
    const imgEl = make('img');
    const state = createReviewState({ filmId: 'f_cap', storage: memStorage(), now: () => 1000 });
    const ov = mountAnnotationOverlay(viewEl, imgEl, {
      reviewState: state,
      getContext: () => ({ shotId: 's01', frame: 0 }),
      isEnabled: () => true,
    });
    Object.assign(ov.el, layerOverrides);
    return ov;
  };

  // 1) hasPointerCapture 返回 false：跳过 releasePointerCapture 且正常弹出输入条
  let released = 0;
  const ovLost = makeOverlay({
    hasPointerCapture: () => false,
    releasePointerCapture: () => { released += 1; },
  });
  ovLost.el.dispatch('pointerdown', { button: 0, pointerId: 7, clientX: 100, clientY: 90 });
  ovLost.el.dispatch('pointerup', { pointerId: 7, clientX: 100, clientY: 90 });
  assert.equal(released, 0, 'hasPointerCapture=false 时不得调用 releasePointerCapture');
  assert.equal(ovLost.el.querySelector('.wb-ann-composer').hidden, false, '仍应正常打开批注输入条');
  ovLost.dispose();

  // 2) hasPointerCapture 返回 true 但 releasePointerCapture 抛 NotFoundError / InvalidStateError：安全吞掉
  for (const errName of ['NotFoundError', 'InvalidStateError']) {
    const ovErr = makeOverlay({
      hasPointerCapture: () => true,
      releasePointerCapture: () => { const e = new Error('capture lost'); e.name = errName; throw e; },
    });
    ovErr.el.dispatch('pointerdown', { button: 0, pointerId: 8, clientX: 100, clientY: 90 });
    assert.doesNotThrow(() => ovErr.el.dispatch('pointerup', { pointerId: 8, clientX: 100, clientY: 90 }));
    assert.equal(ovErr.el.querySelector('.wb-ann-composer').hidden, false);
    ovErr.dispose();
  }

  // 3) 非预期错误（如 TypeError）必须继续抛出（Fail-Loud）
  const ovBoom = makeOverlay({
    hasPointerCapture: () => true,
    releasePointerCapture: () => { throw new TypeError('unexpected failure'); },
  });
  ovBoom.el.dispatch('pointerdown', { button: 0, pointerId: 9, clientX: 100, clientY: 90 });
  assert.throws(() => ovBoom.el.dispatch('pointerup', { pointerId: 9, clientX: 100, clientY: 90 }), TypeError);
  ovBoom.dispose();
  p2UiSeen.add('BE244-P2-6');
});
