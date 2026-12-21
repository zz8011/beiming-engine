// 北冥引擎 · 工作台 Plan C（画面标点/框选、时间条剪辑、修改单、离线容灾与销毁零泄漏）端到端集成测试。
// SPDX-License-Identifier: MIT

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { createWorkbenchApp } from './app.mjs';

const okJson = (data) => ({ ok: true, status: 200, async json() { return data; } });
const tick = () => new Promise((r) => setTimeout(r, 0));

function makeMemStorage() {
  const map = new Map();
  return {
    map,
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)); },
    removeItem: (k) => { map.delete(k); },
  };
}

function makeFullDom({ withReview = true } = {}) {
  const docListeners = {};
  const doc = {
    activeElement: null,
    title: '',
    addEventListener(type, fn) { (docListeners[type] ??= []).push(fn); },
    removeEventListener(type, fn) {
      const list = docListeners[type];
      if (!list) return;
      const i = list.indexOf(fn);
      if (i >= 0) list.splice(i, 1);
    },
    dispatch(type, ev = {}) { for (const fn of [...(docListeners[type] ?? [])]) fn(ev); },
    _listeners: docListeners,
  };

  function matchesSimple(node, sel) {
    if (!node) return false;
    if (sel.startsWith('#')) return node.id === sel.slice(1);
    if (sel.startsWith('.')) return String(node.className).split(/\s+/).includes(sel.slice(1));
    const attrM = /^\[data-([a-z-]+)="([^"]*)"\]$/.exec(sel);
    if (attrM) {
      const key = attrM[1].replace(/-([a-z])/g, (_, c) => c.toUpperCase());
      return node.dataset?.[key] === attrM[2];
    }
    return String(node.tagName).toLowerCase() === sel.toLowerCase();
  }

  function matchesCompound(node, part) {
    const tokens = part.match(/#[A-Za-z0-9_-]+|\.[A-Za-z0-9_-]+|\[[^\]]+\]|[A-Za-z0-9_-]+/g) ?? [];
    return tokens.length > 0 && tokens.every((tok) => matchesSimple(node, tok));
  }

  function matchesSelector(node, rawSel) {
    const parts = rawSel.trim().split(/\s+/);
    if (!matchesCompound(node, parts[parts.length - 1])) return false;
    let cur = node.parentNode;
    for (let i = parts.length - 2; i >= 0; i -= 1) {
      while (cur && !matchesCompound(cur, parts[i])) cur = cur.parentNode;
      if (!cur) return false;
      cur = cur.parentNode;
    }
    return true;
  }

  const make = (tag) => {
    const node = {
      tagName: tag.toUpperCase(), id: '', children: [], parentNode: null,
      className: '', type: '', value: '', src: '', alt: '', title: '', hidden: false,
      disabled: false, readOnly: false, inert: false, tabIndex: -1, clientWidth: 0,
      naturalWidth: 0, naturalHeight: 0, offsetWidth: 0, offsetHeight: 0,
      dataset: {}, style: { setProperty(k, v) { this[k] = v; }, removeProperty(k) { delete this[k]; } },
      attrs: {}, listeners: {}, ownText: '', ownerDocument: doc,
      get textContent() { return this.ownText + this.children.map((c) => c.textContent).join(''); },
      set textContent(v) {
        this.ownText = String(v);
        for (const c of this.children) c.parentNode = null;
        this.children = [];
      },
      append(...nodes) {
        for (const n of nodes) {
          if (!n) continue;
          if (n.parentNode && n.parentNode !== this) n.remove?.();
          n.parentNode = this;
          this.children.push(n);
        }
      },
      insertBefore(n, ref) {
        if (n.parentNode) n.remove?.();
        n.parentNode = this;
        const idx = ref ? this.children.indexOf(ref) : -1;
        if (idx >= 0) this.children.splice(idx, 0, n);
        else this.children.push(n);
      },
      remove() {
        if (!this.parentNode) return;
        const i = this.parentNode.children.indexOf(this);
        if (i >= 0) this.parentNode.children.splice(i, 1);
        this.parentNode = null;
      },
      setAttribute(k, v) { this.attrs[k] = String(v); },
      getAttribute(k) { return this.attrs[k] ?? null; },
      focus() { doc.activeElement = this; },
      select() { this._selected = true; },
      setSelectionRange(a, b) { this._sel = [a, b]; },
      setPointerCapture() {},
      releasePointerCapture() {},
      getBoundingClientRect() { return this._rect ?? { left: 0, top: 0, width: 400, height: 225 }; },
      closest(sel) {
        for (let cur = this; cur; cur = cur.parentNode) if (matchesCompound(cur, sel)) return cur;
        return null;
      },
      addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); },
      removeEventListener(type, fn) {
        const list = this.listeners[type];
        if (!list) return;
        const i = list.indexOf(fn);
        if (i >= 0) list.splice(i, 1);
      },
      dispatch(type, ev = {}) {
        const event = { target: this, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, stopPropagation() {}, ...ev };
        for (const fn of [...(this.listeners[type] ?? [])]) fn(event);
        return event;
      },
      querySelectorAll(sel) {
        const selectors = sel.split(',').map((s) => s.trim()).filter(Boolean);
        const out = [];
        const walk = (n) => {
          for (const c of n.children) {
            if (selectors.some((s) => matchesSelector(c, s))) out.push(c);
            walk(c);
          }
        };
        walk(this);
        return out;
      },
      querySelector(sel) { return this.querySelectorAll(sel)[0] ?? null; },
    };
    return node;
  };

  const root = Object.assign(make('main'), { id: 'workbench-root', className: 'wb' });
  const downEl = Object.assign(make('div'), { id: 'wb-down', className: 'wb-down', hidden: true });
  const filmEl = Object.assign(make('h1'), { id: 'wb-film' });
  const revEl = Object.assign(make('span'), { id: 'wb-rev' });
  const linkEl = Object.assign(make('span'), { id: 'wb-link' });
  const frames = Object.assign(make('section'), { id: 'surface-frames' });
  const probe = Object.assign(make('section'), { id: 'surface-probe' });
  const review = Object.assign(make('section'), { id: 'surface-review' });
  const events = Object.assign(make('section'), { id: 'surface-events' });
  root.append(downEl, frames, probe, ...(withReview ? [review] : []), events);
  const byId = {
    'workbench-root': root, 'wb-down': downEl, 'wb-film': filmEl, 'wb-rev': revEl, 'wb-link': linkEl,
    'surface-frames': frames, 'surface-probe': probe, 'surface-events': events,
    ...(withReview ? { 'surface-review': review } : {}),
  };
  Object.assign(doc, {
    getElementById: (id) => byId[id] ?? null,
    createElement: make,
    createElementNS: (_ns, tag) => make(tag),
  });
  return { doc, root, downEl, frames, probe, review, events };
}

const CAM_CARD = [{ as: 'cam', use: 'camera.orbit@1', params: { startAzimuthDeg: 0, elevationDeg: 0, distance: 4 } }];

test('集成：默认开启标点、M 键切回准星且不破坏 applyCrosshairDrag、输入框与组合键不误触', () => {
  const dom = makeFullDom();
  const app = createWorkbenchApp({
    rootEl: dom.root,
    filmId: 'f_mode',
    initialShotId: 's01',
    cardsByShot: { s01: CAM_CARD, s02: CAM_CARD },
    shotRanges: new Map([['s01', [0, 24]], ['s02', [24, 48]]]),
    fetchImpl: async () => okJson({ ok: true, rev: 1, preview: { dataUrl: 'data:img' } }),
    setTimeoutImpl: () => 0,
    clearTimeoutImpl: () => {},
  });

  const view = dom.probe.querySelector('.wb-view');
  const annBtn = dom.probe.querySelector('.wb-ann-tog');
  const layer = dom.probe.querySelector('.wb-ann-layer');
  const crosshair = dom.probe.querySelector('.wb-crosshair');

  // 1. 默认开启标点：禁止准星 aimable 与点击
  assert.equal(app.annotating, true, '默认必须开启标点模式');
  assert.equal(annBtn.getAttribute('aria-pressed'), 'true');
  assert.equal('aimable' in view.dataset, false, '标点模式下不得显示准星');
  assert.equal('disabled' in layer.dataset, false);
  crosshair.dispatch('click', { clientX: 280, clientY: 100 });
  assert.equal(app.probeController.overlay.ops.length, 0, '标点模式下准星点击不得改写相机参数');

  // 2. 焦点位于输入框 / textarea / contentEditable 或带组合键时，M 键不切换
  const input = dom.doc.createElement('input');
  dom.doc.dispatch('keydown', { key: 'm', target: input });
  assert.equal(app.annotating, true, 'input 内按 M 不得切换模式');
  const ta = dom.doc.createElement('textarea');
  dom.doc.dispatch('keydown', { key: 'M', target: ta });
  assert.equal(app.annotating, true, 'textarea 内按 M 不得切换模式');
  const editable = Object.assign(dom.doc.createElement('div'), { isContentEditable: true });
  dom.doc.dispatch('keydown', { key: 'm', target: editable });
  assert.equal(app.annotating, true, 'contentEditable 内按 M 不得切换模式');
  dom.doc.dispatch('keydown', { key: 'm', ctrlKey: true });
  dom.doc.dispatch('keydown', { key: 'm', metaKey: true });
  dom.doc.dispatch('keydown', { key: 'm', altKey: true });
  assert.equal(app.annotating, true, '组合键 Ctrl/Meta/Alt+M 不得切换模式');

  // 3. 普通按 M 切回准星模式，透传给 applyCrosshairDrag
  dom.doc.dispatch('keydown', { key: 'm' });
  assert.equal(app.annotating, false);
  assert.equal(annBtn.getAttribute('aria-pressed'), 'false');
  assert.equal('aimable' in view.dataset, true, '关闭标点后恢复准星 aimable');
  assert.equal('disabled' in layer.dataset, true, '关闭标点后叠层 pointer-events 禁用以透传准星');
  crosshair.dispatch('click', { clientX: 280, clientY: 80 });
  assert.ok(app.probeController.overlay.ops.length >= 1, '切回准星后点击应触发 applyCrosshairDrag 写入相机参数');

  // 4. 点开关切回标点模式
  annBtn.dispatch('click');
  assert.equal(app.annotating, true);
  assert.equal('aimable' in view.dataset, false);
  app.dispose();
});

test('集成：左右两块画面双向实时同步标记（点+框）及修改单点击跳帧高亮', () => {
  const dom = makeFullDom();
  const app = createWorkbenchApp({
    rootEl: dom.root,
    filmId: 'f_sync',
    initialShotId: 's01',
    shotRanges: new Map([['s01', [0, 24]], ['s02', [24, 48]]]),
    fetchImpl: async () => okJson({ ok: true, rev: 1, preview: { dataUrl: 'data:img' } }),
    setTimeoutImpl: () => 0,
    clearTimeoutImpl: () => {},
  });

  // 喂入左侧已出的帧，使左右同在 s01 第 6 帧
  app.handleEvent({ seq: 1, type: 'frame.ready', payload: { shotId: 's01', frame: 6, rev: 1, passes: { beauty: '/v1/f6.png' } } });
  assert.equal(app.framesState.selectedFrame, 6);
  assert.equal(app.probeController.overlay.frame, 6);

  const probeLayer = dom.probe.querySelector('.wb-ann-layer');
  const framesLayer = dom.frames.querySelector('.wb-ann-layer');
  assert.ok(probeLayer && framesLayer, '左右两块画面必须同时挂载批注叠层');

  // 在右侧画面单击标点并保存
  probeLayer.dispatch('pointerdown', { button: 0, pointerId: 1, clientX: 160, clientY: 90 });
  probeLayer.dispatch('pointerup', { button: 0, pointerId: 1, clientX: 160, clientY: 90 });
  const pChips = probeLayer.querySelectorAll('.wb-ann-chip');
  pChips[1].dispatch('click'); // 光影
  const pInput = probeLayer.querySelector('.wb-ann-input');
  pInput.value = '暗部拉亮一点';
  pInput.dispatch('keydown', { key: 'Enter' });

  // 左侧同帧立即同步显示该标点，修改单与时间条同步出现
  assert.equal(probeLayer.querySelectorAll('.wb-ann-pin').length, 1);
  assert.equal(framesLayer.querySelectorAll('.wb-ann-pin').length, 1, '右侧标点后左侧同帧立即可见');
  assert.equal(dom.review.querySelectorAll('.wb-rev-item').length, 1);
  assert.equal(dom.probe.querySelectorAll('.wb-reel-mark').length, 1);

  // 在左侧画面拖拽框选并保存
  framesLayer.dispatch('pointerdown', { button: 0, pointerId: 2, clientX: 40, clientY: 45 });
  framesLayer.dispatch('pointermove', { button: 0, pointerId: 2, clientX: 200, clientY: 135 });
  framesLayer.dispatch('pointerup', { button: 0, pointerId: 2, clientX: 200, clientY: 135 });
  const fInput = framesLayer.querySelector('.wb-ann-input');
  fInput.value = '裁切掉右上方穿帮';
  fInput.dispatch('keydown', { key: 'Enter' });

  assert.equal(framesLayer.querySelectorAll('.wb-ann-box').length, 1);
  assert.equal(probeLayer.querySelectorAll('.wb-ann-box').length, 1, '左侧框选后右侧同帧立即可见');
  assert.equal(dom.review.querySelectorAll('.wb-rev-item').length, 2);

  // 切到别的镜头与帧，原帧标记隐藏；点修改单帧号按钮跳回并双向高亮
  app.selectFrame({ shotId: 's02', frame: 30 });
  assert.equal(probeLayer.querySelectorAll('.wb-ann-pin').length, 0);
  assert.equal(framesLayer.querySelectorAll('.wb-ann-pin').length, 0);

  const firstFrameBtn = dom.review.querySelectorAll('.wb-rev-frame')[0];
  firstFrameBtn.dispatch('click');
  assert.equal(app.probeController.overlay.shotId, 's01');
  assert.equal(app.probeController.overlay.frame, 6);
  assert.equal(app.framesState.selectedShotId, 's01');
  assert.equal(app.framesState.selectedFrame, 6);
  assert.ok('active' in probeLayer.querySelectorAll('.wb-ann-pin')[0].dataset, '跳帧后右侧对应标记高亮');
  assert.ok('active' in framesLayer.querySelectorAll('.wb-ann-pin')[0].dataset, '跳帧后左侧对应标记同步高亮');
  app.dispose();
});

test('集成：时间条 50 镜长片缩放虚拟化、切分/选区循环播/删段/区间批注/调长短/重排与快捷键隔离', async () => {
  // A. 50 镜长片缩放 + 虚拟化缩略图 + 窄镜头标签防重叠
  const longDom = makeFullDom();
  const longRanges = new Map(Array.from({ length: 50 }, (_, i) => [`s${String(i + 1).padStart(2, '0')}`, [i * 24, (i + 1) * 24]]));
  const longApp = createWorkbenchApp({
    rootEl: longDom.root,
    filmId: 'f_long',
    shotRanges: longRanges,
    fetchImpl: async () => okJson({ ok: true, rev: 1 }),
  });
  const longTrack = longDom.probe.querySelector('.wb-reel-track');
  longTrack.clientWidth = 1000; // 50 镜各 20px < 34px
  longTrack._rect = { left: 0, top: 0, width: 1000, height: 62 };
  longApp.selectFrame({ shotId: 's25', frame: 24 * 24 });
  const compactShots = longDom.probe.querySelectorAll('.wb-reel-shot');
  assert.equal(compactShots.length, 50);
  assert.ok(compactShots.every((n) => 'compact' in n.dataset && n.textContent === '' && n.title.includes('s')), '宽 20px < 34px 的窄镜头隐藏文字仅留 title');
  assert.ok(longDom.probe.querySelectorAll('.wb-reel-cell').length <= 16, '50 镜长片仍只渲染少量虚拟化缩略图格');

  // Ctrl+滚轮放大并校验缩略图重算且镜头标签恢复显示
  longTrack.dispatch('wheel', { ctrlKey: true, deltaY: -100, clientX: 500 });
  longTrack.dispatch('wheel', { ctrlKey: true, deltaY: -100, clientX: 500 });
  longTrack.dispatch('wheel', { ctrlKey: true, deltaY: -100, clientX: 500 });
  const zoomedShots = longDom.probe.querySelectorAll('.wb-reel-shot');
  assert.ok(zoomedShots.length < 50, '放大后只渲染可见窗口内的镜头');
  assert.ok(zoomedShots.some((n) => n.textContent !== ''), '放大到宽 >= 34px 后恢复镜头文字');
  // 按 0 复位到 1×
  longTrack.dispatch('keydown', { key: '0' });
  assert.equal(longDom.probe.querySelectorAll('.wb-reel-shot').length, 50);
  longApp.dispose();

  // B. 切分 S、选区 I/O、选区循环播、区间批注（输入框打字不触发快捷键）、删此段、调长短与重排
  const dom = makeFullDom();
  const probedFrames = [];
  const app = createWorkbenchApp({
    rootEl: dom.root,
    filmId: 'f_edit',
    fps: 24,
    shotRanges: new Map([['s01', [0, 24]], ['s02', [24, 48]]]),
    fetchImpl: async (_url, init) => {
      if (init?.body) probedFrames.push(JSON.parse(init.body).frame);
      return okJson({ ok: true, rev: 1, preview: { dataUrl: 'data:x' } });
    },
  });
  const track = dom.probe.querySelector('.wb-reel-track');
  track._rect = { left: 0, top: 0, width: 480, height: 62 };
  const shotsRow = dom.probe.querySelector('.wb-reel-shots');
  shotsRow._rect = { left: 0, top: 0, width: 480, height: 16 };

  // 切分 S（第 10 帧）
  app.selectFrame({ shotId: 's01', frame: 10 });
  track.dispatch('keydown', { key: 's' });
  assert.equal(app.reviewState.edits.filter((e) => e.type === 'split').length, 1);
  assert.equal(dom.probe.querySelectorAll('.wb-reel-split').length, 1);

  // 入点 I (6) / 出点 O (14) + 区间循环播
  app.selectFrame({ shotId: 's01', frame: 6 });
  track.dispatch('keydown', { key: 'i' });
  app.selectFrame({ shotId: 's01', frame: 14 });
  track.dispatch('keydown', { key: 'o' });
  assert.equal(dom.probe.querySelector('.wb-reel-range').hidden, false);

  probedFrames.length = 0;
  const playRangeBtn = dom.probe.querySelector('[data-action="play-range"]');
  playRangeBtn.dispatch('click');
  await new Promise((r) => setTimeout(r, 110));
  playRangeBtn.dispatch('click');
  await tick();
  assert.ok(probedFrames.length > 0 && probedFrames.every((f) => f >= 6 && f < 14), `选区循环播帧号必须严格落在 [6, 14)，实得 ${JSON.stringify(probedFrames)}`);

  // 区间批注：输入框内键入 s/i/o/m 不触发任何快捷键
  dom.probe.querySelector('[data-action="range-note"]').dispatch('click');
  const noteInput = dom.probe.querySelector('.wb-edit-note-input');
  noteInput.focus();
  noteInput.dispatch('keydown', { key: 's' });
  dom.doc.dispatch('keydown', { key: 'm', target: noteInput });
  assert.equal(app.annotating, true, '区间批注框内输入 m 不得切换标点模式');
  assert.equal(app.reviewState.edits.filter((e) => e.type === 'split').length, 1, '区间批注框内输入 s 不得新增切分');
  noteInput.value = 'simo 节奏调整';
  noteInput.dispatch('keydown', { key: 'Enter' });
  assert.equal(app.reviewState.edits.filter((e) => e.type === 'range_note').length, 1);

  // Esc 清除选区，再切到 s02 区间 30–36 删此段并验证修改单点击跳帧准确落到 s02
  track.focus();
  track.dispatch('keydown', { key: 'Escape' });
  assert.equal(dom.probe.querySelector('.wb-reel-range').hidden, true, '按 Esc 必须清除选区');
  app.selectFrame({ shotId: 's02', frame: 30 });
  track.dispatch('keydown', { key: 'i' });
  app.selectFrame({ shotId: 's02', frame: 36 });
  track.dispatch('keydown', { key: 'o' });
  dom.probe.querySelector('[data-action="cut-range"]').dispatch('click');
  assert.equal(app.reviewState.edits.filter((e) => e.type === 'cut_range').length, 1);
  assert.equal(dom.probe.querySelectorAll('.wb-reel-cut').length, 1);

  app.selectFrame({ shotId: 's01', frame: 2 });
  const cutRowBtn = dom.review.querySelectorAll('.wb-rev-frame').find((b) => b.textContent === '[0030, 0036)');
  assert.ok(cutRowBtn);
  cutRowBtn.dispatch('click');
  assert.equal(app.probeController.overlay.shotId, 's02', '修改单中无 shotId 的删段条目跳帧必须按帧号落到 s02');
  assert.equal(app.probeController.overlay.frame, 30);

  // 边沿拖拽调长短与双击归零
  const s01End = dom.probe.querySelectorAll('.wb-trim-handle').find((h) => h.dataset.shotId === 's01' && h.dataset.edge === 'end');
  s01End.dispatch('pointerdown', { button: 0, pointerId: 3, clientX: 240 });
  s01End.dispatch('pointermove', { clientX: 300 }); // +60px -> +6f
  assert.equal(dom.probe.querySelector('.wb-trim-badge').textContent, '+6f');
  s01End.dispatch('pointerup', { clientX: 300 });
  assert.equal(app.reviewState.edits.find((e) => e.type === 'trim')?.deltaFrames, 6);
  s01End.dispatch('dblclick');
  assert.equal(app.reviewState.edits.find((e) => e.type === 'trim'), undefined, '双击调长手柄必须归零并删除记录');

  // 重排镜头与一键恢复
  dom.probe.querySelector('[data-action="toggle-reorder"]').dispatch('click');
  dom.probe.querySelectorAll('.wb-reorder-chip')[0].querySelector('[data-action="move-right"]').dispatch('click');
  assert.deepEqual(app.reviewState.edits.find((e) => e.type === 'reorder')?.toOrder, ['s02', 's01']);
  dom.probe.querySelector('[data-action="reset-order"]').dispatch('click');
  assert.equal(app.reviewState.edits.find((e) => e.type === 'reorder'), undefined, '恢复原序自动清除重排记录');
  app.dispose();
});

test('集成：修改单复制/下载/本地保存/清空撤回/导入往返（含防原型污染）与极简 DOM 兼容', async () => {
  const storage = makeMemStorage();
  const copied = [];
  const downloads = [];
  const dom = makeFullDom();
  const app = createWorkbenchApp({
    rootEl: dom.root,
    filmId: 'f_rt',
    initialRev: 2,
    fps: 24,
    size: [1920, 1080],
    shotRanges: new Map([['s01', [0, 24]], ['s02', [24, 48]]]),
    storage,
    clipboardImpl: { writeText: async (t) => { copied.push(t); } },
    downloadImpl: (payload) => { downloads.push(payload); },
    fetchImpl: async () => okJson({ ok: true, rev: 2 }),
  });

  app.reviewState.addAnnotation({ shotId: 's01', frame: 4, x: 0.25, y: 0.75, category: '构图', note: '主体左移' });
  app.reviewState.addSplit({ shotId: 's01', atFrame: 12, note: '换景别' });

  // 复制修改单与下载
  const [copyBtn, , downloadBtn, , , clearBtn] = dom.review.querySelectorAll('.wb-rev-acts button');
  copyBtn.dispatch('click');
  await tick();
  assert.equal(copied.length, 1);
  assert.match(copied[0], /主体左移/);
  assert.match(copied[0], /```json/);
  assert.match(copied[0], /"beiming\.workbench-review\/1"/);

  downloadBtn.dispatch('click');
  assert.equal(downloads.length, 1);
  assert.equal(downloads[0].filename, 'f_rt-review-v2.json');
  const exportedJson = JSON.parse(downloads[0].content);
  assert.deepEqual(exportedJson.film.size, [1920, 1080]);
  assert.equal(exportedJson.film.baseRev, 2);
  assert.equal(exportedJson.film.totalFrames, 48);

  // 清空 + 一步恢复清空
  clearBtn.dispatch('click');
  assert.equal(app.reviewState.count, 0);
  assert.equal(clearBtn.textContent, '恢复清空');
  clearBtn.dispatch('click');
  assert.equal(app.reviewState.count, 2);

  // 刷新页面（用同一份 storage 重新初始化）自动恢复
  app.dispose();
  const dom2 = makeFullDom();
  const app2 = createWorkbenchApp({
    rootEl: dom2.root,
    filmId: 'f_rt',
    initialRev: 2,
    shotRanges: new Map([['s01', [0, 24]], ['s02', [24, 48]]]),
    storage,
    fetchImpl: async () => okJson({ ok: true, rev: 2 }),
  });
  assert.equal(app2.reviewState.count, 2, '刷新重建后必须从存储自动恢复修改单');

  // 导入面板：拒绝原型污染，接受带围栏的聊天修改单往返
  const [, , , importBtn2] = dom2.review.querySelectorAll('.wb-rev-acts button');
  importBtn2.dispatch('click');
  const importTa = dom2.review.querySelector('.wb-rev-import-text');
  const [replaceBtn, mergeBtn] = dom2.review.querySelectorAll('.wb-rev-import-acts button');
  importTa.value = '{"__proto__":{"polluted":1},"annotations":[]}';
  replaceBtn.dispatch('click');
  assert.equal(dom2.review.querySelector('.wb-rev-error').hidden, false);
  assert.equal(Object.prototype.polluted, undefined);
  assert.equal(app2.reviewState.count, 2, '非法导入不得破坏既有数据');

  importTa.value = copied[0];
  mergeBtn.dispatch('click');
  assert.equal(app2.reviewState.annotations.length, 2, '合并导入保留旧批注并追加新批注');
  assert.equal(app2.reviewState.edits.length, 1, '同帧切分合并去重');
  app2.dispose();

  // 极简 DOM（无 #surface-review）优雅跳过不抛错
  const minDom = makeFullDom({ withReview: false });
  const minApp = createWorkbenchApp({ rootEl: minDom.root, filmId: 'f_min', shotRanges: new Map([['s01', [0, 12]]]) });
  assert.equal(minApp.annotating, true);
  minApp.dispose();
});

test('集成：后台停机（data-down）不冻结修改单与画面批注，且 app.dispose() 后零 /probe 泄漏', async () => {
  const dom = makeFullDom();
  const copied = [];
  const downloads = [];
  const probeCalls = [];
  const sseErrors = [];
  class FakeES {
    constructor() { this.handlers = {}; sseErrors.push(this); }
    addEventListener(type, fn) { (this.handlers[type] ??= []).push(fn); }
    emitError() { for (const fn of this.handlers.error ?? []) fn(); }
    close() { this.closed = true; }
  }
  const app = createWorkbenchApp({
    rootEl: dom.root,
    filmId: 'f_down',
    fps: 24,
    cardsByShot: { s01: CAM_CARD },
    shotRanges: new Map([['s01', [0, 24]]]),
    EventSourceImpl: FakeES,
    clipboardImpl: { writeText: async (t) => { copied.push(t); } },
    downloadImpl: (payload) => { downloads.push(payload); },
    fetchImpl: async (url, init) => {
      if (String(url).includes('/probe')) probeCalls.push(JSON.parse(init.body));
      return okJson({ ok: true, rev: 1, preview: { dataUrl: 'data:img' } });
    },
  });

  app.reviewState.addAnnotation({ shotId: 's01', frame: 0, x: 0.5, y: 0.5, category: '构图', note: '停机前记下的批注' });
  // 即使停机前处于准星模式，停机后画面批注叠层仍恢复可用
  app.setAnnotating(false);
  assert.equal(app.annotating, false);

  app.connect();
  // 连续 3 次网络断连进入 data-down
  sseErrors[0].emitError();
  sseErrors[0].emitError();
  sseErrors[0].emitError();

  assert.equal('down' in dom.root.dataset, true, '连续 3 次失败后进入 data-down');
  assert.equal(dom.review.inert, false, '后台停机时 #surface-review 绝不被冻结');
  assert.equal(dom.probe.querySelector('.wb-ann-layer').inert, false, '后台停机时画面批注叠层不被冻结');
  assert.equal('disabled' in dom.probe.querySelector('.wb-ann-layer').dataset, false, '停机后准星已冻结，画面批注叠层应可查看与编辑');
  assert.equal(dom.probe.querySelector('.wb-reel').inert, true, '时间条按第 12 条冻结');
  assert.equal(dom.probe.querySelector('.wb-crosshair').inert, true, '准星按第 12 条冻结');

  // 停机时依然可以展开 JSON、复制修改单、下载、且点帧号不发 /probe 请求
  const beforeCalls = probeCalls.length;
  const [copyBtn, , downloadBtn, , viewJsonBtn] = dom.review.querySelectorAll('.wb-rev-acts button');
  viewJsonBtn.dispatch('click');
  assert.equal(dom.review.querySelector('.wb-rev-json').hidden, false);
  copyBtn.dispatch('click');
  await tick();
  assert.equal(copied.length, 1);
  downloadBtn.dispatch('click');
  assert.equal(downloads.length, 1);
  dom.review.querySelector('.wb-rev-frame').dispatch('click');
  assert.equal(probeCalls.length, beforeCalls, '后台停机时点修改单帧号不得发 /probe 请求');

  // 验证 dispose() 后彻底清除全局键盘监听与任何延迟 /probe 泄漏
  app.dispose();
  assert.equal(dom.doc._listeners.keydown?.length ?? 0, 0, 'dispose 后必须移除 document keydown 监听');
  const callsAfterDispose = probeCalls.length;
  await new Promise((r) => setTimeout(r, 420));
  assert.equal(probeCalls.length, callsAfterDispose, 'app.dispose() 后不得再发任何 /probe 请求');
});

test('回归-1：修改单原位编辑期间并发 /probe 回包与 SSE 重连不得卸载输入框或清空用户输入', async () => {
  const dom = makeFullDom();
  let releaseProbe;
  const sseList = [];
  class FakeES {
    constructor() { this.h = {}; sseList.push(this); }
    addEventListener(type, fn) { (this.h[type] ??= []).push(fn); }
    emit(type) { for (const fn of this.h[type] ?? []) fn(); }
    close() {}
  }
  const app = createWorkbenchApp({
    rootEl: dom.root,
    filmId: 'f_inline_edit',
    debounceMs: 0,
    shotRanges: new Map([['s01', [0, 24]]]),
    EventSourceImpl: FakeES,
    fetchImpl: () => new Promise((resolve) => {
      releaseProbe = () => resolve(okJson({ ok: true, rev: 1, preview: { dataUrl: 'data:ok' } }));
    }),
  });
  app.connect();
  app.reviewState.addAnnotation({ shotId: 's01', frame: 6, x: 0.5, y: 0.5, category: '构图', note: '原批注' });

  // 点修改单帧号触发防抖 /probe，随即进入原位编辑并打字
  dom.review.querySelector('.wb-rev-frame').dispatch('click');
  dom.review.querySelector('.wb-rev-note').dispatch('click');
  const inputBefore = dom.review.querySelector('.wb-rev-note-input');
  assert.ok(inputBefore);
  inputBefore.focus();
  inputBefore.value = '用户正在输入的新批注';

  // 等待防抖发起 /probe 后放行回包，再模拟 SSE 重连事件
  await new Promise((r) => setTimeout(r, 10));
  releaseProbe?.();
  await tick();
  sseList[0].emit('open');

  const inputAfter = dom.review.querySelector('.wb-rev-note-input');
  assert.equal(inputAfter, inputBefore, '并发试渲回包与 SSE 重连不得重建原位编辑输入框');
  assert.equal(inputAfter.value, '用户正在输入的新批注', '用户输入草稿不得被重置回原批注');
  assert.equal(dom.doc.activeElement, inputBefore, '输入框焦点必须保持');
  app.dispose();
});

test('回归-2：合法导入的无 shotId 批注与切分在画面可见，且点时间条标记不误清同镜头未提交改动', () => {
  const dom = makeFullDom();
  const asked = [];
  const app = createWorkbenchApp({
    rootEl: dom.root,
    filmId: 'f_noshot',
    initialShotId: 's01',
    cardsByShot: { s01: CAM_CARD, s02: CAM_CARD },
    shotRanges: new Map([['s01', [0, 24]], ['s02', [24, 48]]]),
    confirmImpl: (msg) => { asked.push(msg); return true; },
    fetchImpl: async () => okJson({ ok: true, rev: 1, preview: { dataUrl: 'data:x' } }),
    setTimeoutImpl: () => 0,
    clearTimeoutImpl: () => {},
  });

  const imported = app.reviewState.importFromText(JSON.stringify({
    schema: 'beiming.workbench-review/1',
    annotations: [{ frame: 10, kind: 'point', x: 0.5, y: 0.5, note: '无镜头号批注' }],
    edits: [{ type: 'split', atFrame: 12, note: '无镜头号切分' }],
  }), { mode: 'replace' });
  assert.equal(imported.ok, true);

  // 跳到 s01 第 10 帧：无 shotId 的批注必须在画面可见且可高亮
  app.selectFrame({ shotId: 's01', frame: 10 });
  const pins = dom.probe.querySelectorAll('.wb-ann-pin');
  assert.equal(pins.length, 1, '无 shotId 的合法批注在所属帧必须显示在画面上');

  // 在 s01 制造 1 处未提交参数改动，点时间条第 10 帧批注点与第 12 帧切分点均不得误判跨镜
  app.probeController.setCardParam('cam', 'distance', 6).catch(() => {});
  assert.equal(app.probeController.overlay.ops.length, 1);

  dom.probe.querySelector('.wb-reel-mark').dispatch('click');
  dom.probe.querySelector('.wb-reel-split').dispatch('click');
  assert.deepEqual(asked, [], '同镜头内无 shotId 标记跳帧不得弹出跨镜确认框');
  assert.equal(app.probeController.overlay.shotId, 's01');
  assert.equal(app.probeController.overlay.frame, 12);
  assert.equal(app.probeController.overlay.ops.length, 1, '同镜头未提交参数改动不得被清空');
  app.dispose();
});

test('回归-3：「重排镜头」芯片在试渲回包时不重建、输入法组字不误提交、切回准星自动收起气泡', async () => {
  const dom = makeFullDom();
  const app = createWorkbenchApp({
    rootEl: dom.root,
    filmId: 'f_reorder_keep',
    cardsByShot: { s01: CAM_CARD, s02: CAM_CARD },
    shotRanges: new Map([['s01', [0, 24]], ['s02', [24, 48]]]),
    fetchImpl: async () => okJson({ ok: true, rev: 1, preview: { dataUrl: 'data:ok' } }),
  });

  // 展开重排镜头，模拟开始拖拽后并发一次试渲回包
  dom.probe.querySelector('[data-action="toggle-reorder"]').dispatch('click');
  const chipBefore = dom.probe.querySelectorAll('.wb-reorder-chip')[0];
  assert.ok(chipBefore);
  chipBefore.dispatch('dragstart', { dataTransfer: { setData() {} } });
  await app.probeController.dispatchProbe();
  const chipAfter = dom.probe.querySelectorAll('.wb-reorder-chip')[0];
  assert.equal(chipAfter, chipBefore, '顺序未变时试渲回包不得卸载重建重排芯片');
  assert.ok(chipBefore.parentNode, '拖拽中的重排芯片必须留在 DOM 中');

  // 区间批注框在 IME 组字态按回车不得提前提交
  const track = dom.probe.querySelector('.wb-reel-track');
  app.selectFrame({ shotId: 's01', frame: 2 });
  track.dispatch('keydown', { key: 'i' });
  app.selectFrame({ shotId: 's01', frame: 8 });
  track.dispatch('keydown', { key: 'o' });
  dom.probe.querySelector('[data-action="range-note"]').dispatch('click');
  const noteInput = dom.probe.querySelector('.wb-edit-note-input');
  noteInput.value = '组字中';
  noteInput.dispatch('keydown', { key: 'Enter', isComposing: true });
  assert.equal(app.reviewState.edits.filter((e) => e.type === 'range_note').length, 0, 'isComposing 回车不得提前保存区间批注');

  // 展开标记气泡后按 M 切回准星，气泡自动收起不挡画面
  app.reviewState.addAnnotation({ shotId: 's01', frame: 8, x: 0.4, y: 0.4, note: '打开气泡' });
  const pin = dom.probe.querySelector('.wb-ann-pin');
  pin.dispatch('click');
  assert.equal(dom.probe.querySelector('.wb-ann-pop').hidden, false);
  dom.doc.activeElement = null;
  dom.doc.dispatch('keydown', { key: 'm' });
  assert.equal(app.annotating, false);
  assert.equal(dom.probe.querySelector('.wb-ann-pop').hidden, true, '关闭标点模式时必须收起已展开的气泡');
  app.dispose();
});
test('CAS-集成：导入冲突在 app 层保持结构化 CONFLICT_REV 且零状态修改', () => {
  const dom = makeFullDom();
  const app = createWorkbenchApp({
    rootEl: dom.root,
    filmId: 'f_cas_int',
    initialShotId: 's01',
    cardsByShot: { s01: CAM_CARD },
    shotRanges: new Map([['s01', [0, 24]]]),
    fetchImpl: async () => okJson({ ok: true, rev: 1, preview: { dataUrl: 'data:x' } }),
    setTimeoutImpl: () => 0,
    clearTimeoutImpl: () => {},
  });

  app.reviewState.addAnnotation({ shotId: 's01', frame: 4, x: 0.3, y: 0.3, note: '原单' });
  const digest = app.reviewState.digest;
  const snapshotBefore = JSON.stringify({ annotations: app.reviewState.annotations, edits: app.reviewState.edits });

  const conflict = app.reviewState.importFromText(JSON.stringify({
    schema: 'beiming.workbench-review/1',
    annotations: [{ frame: 10, kind: 'point', x: 0.5, y: 0.5, note: '迟到批注' }],
    edits: [],
  }), { mode: 'replace', expectedDigest: 'ffffffffffffffff' });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.code, 'CONFLICT_REV');
  assert.equal(conflict.expectedDigest, 'ffffffffffffffff');
  assert.equal(conflict.actualDigest, digest);
  assert.match(conflict.error, /CAS 校验失败/, 'UI 侧可直接展示 error 文案');
  assert.equal(JSON.stringify({ annotations: app.reviewState.annotations, edits: app.reviewState.edits }), snapshotBefore, '冲突零状态修改');

  const okImport = app.reviewState.importFromText(JSON.stringify({
    schema: 'beiming.workbench-review/1',
    annotations: [{ frame: 10, kind: 'point', x: 0.5, y: 0.5, note: '迟到批注' }],
    edits: [],
  }), { mode: 'replace', expectedDigest: digest });
  assert.equal(okImport.ok, true, '摘要命中放行');
  assert.equal(app.reviewState.annotations.length, 1);
  app.dispose();
});

test('BE244-P2-4-集成: 修改单中超范围 trim 条目点击跳转经 app.mjs jumpReview 钳位到所属镜头范围', () => {
  const dom = makeFullDom();
  const app = createWorkbenchApp({
    rootEl: dom.root,
    filmId: 'f_trim_int',
    initialShotId: 's01',
    cardsByShot: { s01: CAM_CARD, s02: CAM_CARD },
    shotRanges: new Map([['s01', [0, 24]], ['s02', [24, 48]]]),
    fetchImpl: async () => okJson({ ok: true, rev: 1, preview: { dataUrl: 'data:x' } }),
    setTimeoutImpl: () => 0,
    clearTimeoutImpl: () => {},
  });
  app.reviewState.setTrim({ shotId: 's01', edge: 'end', fromFrame: 24, toFrame: 40 });
  const trimBtn = dom.review.querySelectorAll('.wb-rev-frame')[0];
  assert.ok(trimBtn);
  trimBtn.dispatch('click');
  assert.equal(app.probeController.overlay.shotId, 's01');
  assert.equal(app.probeController.overlay.frame, 23);
  assert.equal(app.framesState.selectedFrame, 23);
  app.dispose();
});

const NAME_FILTERED_INT = process.execArgv.some((a) => /^--test-(name|skip)-pattern/.test(a));
const P2_INT_ITEMS = ['BE292-P2-2'];
const p2IntSeen = new Set();
after(() => {
  const missing = NAME_FILTERED_INT ? [] : P2_INT_ITEMS.filter((id) => !p2IntSeen.has(id));
  assert.deepEqual(missing, [], `review-integration P2 未取到样本: ${missing.join(', ')}`);
  console.log(`# p2_items_verified=${p2IntSeen.size}/${P2_INT_ITEMS.length} scope=review-integration${NAME_FILTERED_INT ? ' name-filtered，未判定' : ''} (${P2_INT_ITEMS.join(' ')})`);
});

test('BE292-P2-2: 未经视图层预钳位的越界 split/annotation 跳转仍被 app.mjs jumpReview 钳位到所属镜头范围', () => {
  const dom = makeFullDom();
  const app = createWorkbenchApp({
    rootEl: dom.root,
    filmId: 'f_jump_clamp',
    initialShotId: 's01',
    cardsByShot: { s01: CAM_CARD, s02: CAM_CARD },
    shotRanges: new Map([['s01', [0, 24]], ['s02', [24, 48]]]),
    fetchImpl: async () => okJson({ ok: true, rev: 1, preview: { dataUrl: 'data:x' } }),
    setTimeoutImpl: () => 0,
    clearTimeoutImpl: () => {},
  });

  // split 与 annotation 在 surface-review-view 中不做 clampFrameToRange 预钳位，直接检验 app.mjs jumpReview 防线
  app.reviewState.addSplit({ shotId: 's01', atFrame: 40 });
  app.reviewState.addSplit({ shotId: 's02', atFrame: 5 });
  app.reviewState.addAnnotation({ shotId: 's01', frame: 99, x: 0.5, y: 0.5, note: '越界批注' });

  const buttons = dom.review.querySelectorAll('.wb-rev-frame');
  const s01HighSplit = buttons.find((b) => b.textContent === '0040');
  const s02LowSplit = buttons.find((b) => b.textContent === '0005');
  const s01HighAnn = buttons.find((b) => b.textContent === '0099');
  assert.ok(s01HighSplit && s02LowSplit && s01HighAnn);

  s01HighSplit.dispatch('click');
  assert.equal(app.probeController.overlay.shotId, 's01');
  assert.equal(app.probeController.overlay.frame, 23, '上界越界 split 必须由 jumpReview 钳位至 s01 末帧 23');
  assert.equal(app.framesState.selectedFrame, 23);

  s02LowSplit.dispatch('click');
  assert.equal(app.probeController.overlay.shotId, 's02');
  assert.equal(app.probeController.overlay.frame, 24, '下界越界 split 必须由 jumpReview 钳位至 s02 首帧 24');
  assert.equal(app.framesState.selectedFrame, 24);

  s01HighAnn.dispatch('click');
  assert.equal(app.probeController.overlay.shotId, 's01');
  assert.equal(app.probeController.overlay.frame, 23, '上界越界 annotation 必须由 jumpReview 钳位至 s01 末帧 23');
  assert.equal(app.framesState.selectedFrame, 23);

  app.dispose();
  p2IntSeen.add('BE292-P2-2');
});