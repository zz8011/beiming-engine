// 北冥引擎 · 工作台画面批注叠层：坐标换算、点选与框选标记、原位批注气泡。
// SPDX-License-Identifier: MIT

import { T_MOMENT, elFactory, play, setChildren, setFlag, setText } from './dom.mjs';
import { REVIEW_CATEGORIES, formatCoord } from './review-state.mjs';

export const DEFAULT_REVIEW_CATEGORIES = REVIEW_CATEGORIES;
export const DRAG_THRESHOLD_PX = 6;

const clamp01 = (v) => (Number.isFinite(v) ? Math.round(Math.min(1, Math.max(0, v)) * 10000) / 10000 : 0);

/** 计算 object-fit: contain 图片在 viewRect 内的真实绘制矩形（去除黑边偏移）；自然尺寸无效时退回 viewRect。 */
export function contentImageRect(viewRect, naturalW, naturalH) {
  const left = Number(viewRect?.left) || 0;
  const top = Number(viewRect?.top) || 0;
  const width = Math.max(0, Number(viewRect?.width) || 0);
  const height = Math.max(0, Number(viewRect?.height) || 0);
  const nw = Number(naturalW);
  const nh = Number(naturalH);
  if (!(width > 0) || !(height > 0) || !(nw > 0) || !(nh > 0) || !Number.isFinite(nw) || !Number.isFinite(nh)) {
    return { left, top, width, height };
  }
  const imgRatio = nw / nh;
  if (imgRatio > width / height) {
    const h = width / imgRatio;
    return { left, top: top + (height - h) / 2, width, height: h };
  }
  const w = height * imgRatio;
  return { left: left + (width - w) / 2, top, width: w, height };
}

/** 将客户端指针坐标换算为图片内容框内的归一化 [0, 1] 坐标（保留 4 位小数）及是否在图内。 */
export function clientToNormalized(clientX, clientY, viewRect, naturalW, naturalH) {
  const rect = contentImageRect(viewRect, naturalW, naturalH);
  if (!(rect.width > 0) || !(rect.height > 0)) return { x: 0, y: 0, inside: false };
  const rx = (Number(clientX) - rect.left) / rect.width;
  const ry = (Number(clientY) - rect.top) / rect.height;
  const inside = Number.isFinite(rx) && Number.isFinite(ry) && rx >= 0 && rx <= 1 && ry >= 0 && ry <= 1;
  return { x: clamp01(rx), y: clamp01(ry), inside };
}

function clampAxis(anchor, len, origin, size, viewLen) {
  const pad = 6;
  const maxEnd = viewLen > 0 ? Math.min(Math.max(len - pad, size + pad), viewLen - pad - origin) : len - pad;
  const minStart = viewLen > 0 ? Math.max(pad - origin, Math.min(pad, maxEnd - size)) : pad;
  let pos = anchor * len + 8;
  if (pos + size > maxEnd) pos = Math.min(anchor * len - size - 8, maxEnd - size);
  return Math.round(Math.max(minStart, Math.min(pos, Math.max(minStart, maxEnd - size))));
}

/** 计算浮层相对叠层的安全像素偏移，确保右侧与底部不溢出画框或视口。 */
export function clampAnchorPos(anchorX, anchorY, layerRect, popSize, viewport) {
  const lw = layerRect?.width > 0 ? layerRect.width : 320;
  const lh = layerRect?.height > 0 ? layerRect.height : 180;
  const pw = popSize?.width > 0 ? popSize.width : 280;
  const ph = popSize?.height > 0 ? popSize.height : 68;
  return {
    left: clampAxis(anchorX, lw, Number(layerRect?.left) || 0, pw, viewport?.width || 0),
    top: clampAxis(anchorY, lh, Number(layerRect?.top) || 0, ph, viewport?.height || 0),
  };
}

function isInside(node, roots) {
  for (let cur = node; cur; cur = cur.parentNode) if (roots.includes(cur)) return true;
  return false;
}

function setPctBox(node, x, y, w, h) {
  if (!node.style) return;
  node.style.left = `${x * 100}%`;
  node.style.top = `${y * 100}%`;
  if (w != null) node.style.width = `${w * 100}%`;
  if (h != null) node.style.height = `${h * 100}%`;
}

/** 在画面画框 viewEl 上挂载批注叠层（零框架、默认开启、禁用时 pointer-events: none 透传到底层准星）。 */
export function mountAnnotationOverlay(viewEl, imgEl, {
  reviewState, getContext, isEnabled, categories = DEFAULT_REVIEW_CATEGORIES, onCreated, onSelected,
} = {}) {
  const doc = viewEl?.ownerDocument ?? globalThis.document;
  if (!viewEl || !doc) return { el: null, render() {}, highlight() {}, close() {}, dispose() {} };

  const el = elFactory(doc);
  const btn = (cls, text) => { const n = el('button', cls, text); n.type = 'button'; return n; };
  const cats = Array.isArray(categories) && categories.length > 0 ? categories : DEFAULT_REVIEW_CATEGORIES;
  const resolveImg = () => (typeof imgEl === 'function' ? imgEl() : imgEl);
  const enabled = () => (typeof isEnabled === 'function' ? Boolean(isEnabled()) : true);
  const ctxOf = () => (typeof getContext === 'function' ? (getContext() ?? {}) : {});

  const layer = el('div', 'wb-ann-layer');
  const markersBox = el('div', 'wb-ann-markers');
  const draftPin = el('span', 'wb-ann-draft-pin');
  const draftBox = el('div', 'wb-ann-draft-box');
  draftPin.hidden = true;
  draftBox.hidden = true;

  // 原位单行批注输入条
  const composer = el('div', 'wb-ann-composer');
  composer.hidden = true;
  const catsRow = el('div', 'wb-ann-cats');
  const catBtns = cats.map((cat) => { const n = btn('wb-ann-chip', cat); n.dataset.cat = cat; return n; });
  catsRow.append(...catBtns);
  const noteInput = el('input', 'wb-ann-input');
  noteInput.type = 'text';
  noteInput.placeholder = '写下修改意见，回车保存';
  noteInput.setAttribute('aria-label', '修改意见');
  const saveBtn = btn('wb-btn wb-btn-primary wb-btn-s', '保存');
  const cancelBtn = btn('wb-btn wb-btn-quiet wb-btn-s', '取消');
  const composerActs = el('div', 'wb-ann-btns');
  composerActs.append(saveBtn, cancelBtn);
  composer.append(catsRow, noteInput, composerActs);

  // 点击已有标记时展开的原位气泡
  const pop = el('div', 'wb-ann-pop');
  pop.hidden = true;
  const popHead = el('div', 'wb-ann-pop-head');
  const popCat = el('span', 'wb-ann-pop-cat');
  const popCoord = el('span', 'wb-ann-pop-coord n');
  popHead.append(popCat, popCoord);
  const popNote = el('div', 'wb-ann-pop-note');
  const popActs = el('div', 'wb-ann-pop-acts');
  const popEditBtn = btn('wb-btn wb-btn-s', '编辑');
  const popDelBtn = btn('wb-btn wb-btn-quiet wb-btn-s', '删除');
  const popCloseBtn = btn('wb-btn wb-btn-quiet wb-btn-s', '关闭');
  popActs.append(popEditBtn, popDelBtn, popCloseBtn);
  pop.append(popHead, popNote, popActs);

  layer.append(markersBox, draftPin, draftBox, composer, pop);
  viewEl.append(layer);

  let disposed = false;
  let drag = null;
  let draft = null;
  let openPopId = null;
  let activeId = null;
  const markerMap = new Map();
  const cleanups = [];

  const listen = (target, type, fn) => {
    if (!target?.addEventListener) return;
    target.addEventListener(type, fn);
    cleanups.push(() => target.removeEventListener?.(type, fn));
  };

  function viewMetrics() {
    const viewRect = viewEl.getBoundingClientRect?.() ?? { left: 0, top: 0, width: 320, height: 180 };
    const img = resolveImg();
    const natW = Number(img?.naturalWidth) || 0;
    const natH = Number(img?.naturalHeight) || 0;
    return { viewRect, natW, natH, contentRect: contentImageRect(viewRect, natW, natH) };
  }

  function syncLayerBox() {
    const { viewRect, contentRect } = viewMetrics();
    if (!layer.style) return contentRect;
    if (viewRect.width > 0 && viewRect.height > 0) {
      setPctBox(
        layer,
        (contentRect.left - viewRect.left) / viewRect.width,
        (contentRect.top - viewRect.top) / viewRect.height,
        contentRect.width / viewRect.width,
        contentRect.height / viewRect.height,
      );
    } else setPctBox(layer, 0, 0, 1, 1);
    return contentRect;
  }

  function placeFloating(node, anchorX, anchorY, fallback) {
    const layerRect = layer.getBoundingClientRect?.() ?? syncLayerBox();
    const r = node.getBoundingClientRect?.();
    const pos = clampAnchorPos(
      anchorX, anchorY, layerRect,
      { width: node.offsetWidth || r?.width || fallback.width, height: node.offsetHeight || r?.height || fallback.height },
      { width: globalThis.innerWidth || 0, height: globalThis.innerHeight || 0 },
    );
    if (node.style) { node.style.left = `${pos.left}px`; node.style.top = `${pos.top}px`; }
  }

  function syncChips() {
    const cur = draft?.category ?? cats[0];
    for (const b of catBtns) {
      const on = b.dataset.cat === cur;
      setFlag(b, 'on', on);
      b.setAttribute('aria-pressed', String(on));
    }
  }

  function closeComposer() {
    draft = null;
    composer.hidden = true;
    draftPin.hidden = true;
    draftBox.hidden = true;
    setFlag(noteInput, 'invalid', false);
  }
  function closePop() { openPopId = null; pop.hidden = true; }
  function close() { drag = null; closeComposer(); closePop(); }

  function openComposer(nextDraft, initialNote = '') {
    closePop();
    const ctx = ctxOf();
    draft = { ...nextDraft, category: nextDraft.category || cats[0], shotId: ctx.shotId ?? '', frame: ctx.frame ?? 0 };
    draftPin.hidden = !(draft.mode === 'create' && draft.kind !== 'box');
    draftBox.hidden = !(draft.mode === 'create' && draft.kind === 'box');
    if (!draftBox.hidden) setPctBox(draftBox, draft.x, draft.y, draft.w, draft.h);
    if (!draftPin.hidden) setPctBox(draftPin, draft.x, draft.y);
    syncChips();
    noteInput.value = initialNote;
    setFlag(noteInput, 'invalid', false);
    composer.hidden = false;
    placeFloating(composer, draft.x, draft.kind === 'box' ? Math.min(1, draft.y + (draft.h || 0)) : draft.y, { width: 300, height: 68 });
    noteInput.focus?.();
  }

  function saveComposer() {
    if (!draft) return;
    const note = noteInput.value.trim();
    if (!note) { setFlag(noteInput, 'invalid', true); noteInput.focus?.(); return; }
    if (draft.mode === 'edit') {
      const updated = reviewState?.updateAnnotation?.(draft.id, { category: draft.category, note });
      if (updated) { activeId = updated.id; closeComposer(); render(); }
      return;
    }
    const ctx = ctxOf();
    const created = reviewState?.addAnnotation?.({
      shotId: ctx.shotId ?? '', frame: ctx.frame ?? 0, localFrame: ctx.localFrame,
      kind: draft.kind, x: draft.x, y: draft.y, ...(draft.kind === 'box' ? { w: draft.w, h: draft.h } : {}),
      category: draft.category, note, rev: ctx.rev, pendingOps: ctx.pendingOps,
    });
    if (created) { activeId = created.id; closeComposer(); render(); onCreated?.(created); }
  }

  function currentFrameAnnotations() {
    const ctx = ctxOf();
    const list = Array.isArray(reviewState?.annotations) ? reviewState.annotations : [];
    return list.filter((a) => a != null && Number(a.frame) === Number(ctx.frame) && (!ctx.shotId || !a.shotId || a.shotId === ctx.shotId));
  }

  function openPopFor(ann) {
    closeComposer();
    openPopId = ann.id;
    activeId = ann.id;
    setText(popCat, ann.category || cats[cats.length - 1]);
    setText(popCoord, formatCoord(ann));
    setText(popNote, ann.note || '');
    pop.hidden = false;
    placeFloating(pop, ann.x, ann.kind === 'box' ? Math.min(1, ann.y + (ann.h || 0)) : ann.y, { width: 220, height: 86 });
    render();
    onSelected?.(ann);
  }

  const stopPtr = (ev) => { ev.stopPropagation?.(); };
  listen(composer, 'pointerdown', stopPtr);
  listen(pop, 'pointerdown', stopPtr);
  for (const b of catBtns) {
    listen(b, 'click', () => { if (!draft) return; draft.category = b.dataset.cat; syncChips(); noteInput.focus?.(); });
  }
  listen(noteInput, 'input', () => setFlag(noteInput, 'invalid', false));
  listen(noteInput, 'keydown', (ev) => {
    if (ev.isComposing) return;
    if (ev.key === 'Enter') { ev.preventDefault?.(); saveComposer(); }
    else if (ev.key === 'Escape') { ev.preventDefault?.(); closeComposer(); }
  });
  listen(saveBtn, 'click', saveComposer);
  listen(cancelBtn, 'click', closeComposer);
  listen(popEditBtn, 'click', () => {
    const ann = currentFrameAnnotations().find((a) => a.id === openPopId);
    if (!ann) return;
    openComposer({ mode: 'edit', id: ann.id, kind: ann.kind || 'point', x: ann.x, y: ann.y, w: ann.w, h: ann.h, category: ann.category || cats[0] }, ann.note || '');
  });
  listen(popDelBtn, 'click', () => {
    if (!openPopId) return;
    const id = openPopId;
    closePop();
    if (activeId === id) activeId = null;
    reviewState?.removeAnnotation?.(id);
    render();
  });
  listen(popCloseBtn, 'click', closePop);

  listen(layer, 'pointerdown', (ev) => {
    if (disposed || !enabled() || (ev.button != null && ev.button !== 0)) return;
    if (isInside(ev.target, [composer, pop, markersBox])) return;
    const { viewRect, natW, natH } = viewMetrics();
    const start = clientToNormalized(ev.clientX, ev.clientY, viewRect, natW, natH);
    closePop();
    if (!start.inside) return;
    const sx = Number(ev.clientX) || 0;
    const sy = Number(ev.clientY) || 0;
    drag = { pointerId: ev.pointerId, sx, sy, lx: sx, ly: sy, startX: start.x, startY: start.y, isBox: false, viewRect, natW, natH };
    layer.setPointerCapture?.(ev.pointerId);
  });

  listen(layer, 'pointermove', (ev) => {
    if (!drag) return;
    drag.lx = Number(ev.clientX ?? drag.lx);
    drag.ly = Number(ev.clientY ?? drag.ly);
    if (!drag.isBox && Math.hypot(drag.lx - drag.sx, drag.ly - drag.sy) < DRAG_THRESHOLD_PX) return;
    drag.isBox = true;
    const cur = clientToNormalized(drag.lx, drag.ly, drag.viewRect, drag.natW, drag.natH);
    draftBox.hidden = false;
    setPctBox(draftBox, Math.min(drag.startX, cur.x), Math.min(drag.startY, cur.y), Math.abs(cur.x - drag.startX), Math.abs(cur.y - drag.startY));
  });

  listen(layer, 'pointerup', (ev) => {
    if (!drag) return;
    const d = drag;
    drag = null;
    if (typeof layer.releasePointerCapture === 'function' && (typeof layer.hasPointerCapture !== 'function' || layer.hasPointerCapture(d.pointerId))) {
      try { layer.releasePointerCapture(d.pointerId); } catch (err) {
        if (err?.name !== 'NotFoundError' && err?.name !== 'InvalidStateError') throw err;
      }
    }
    const cx = Number(ev.clientX ?? d.lx);
    const cy = Number(ev.clientY ?? d.ly);
    const cur = clientToNormalized(cx, cy, d.viewRect, d.natW, d.natH);
    if (d.isBox || Math.hypot(cx - d.sx, cy - d.sy) >= DRAG_THRESHOLD_PX) {
      openComposer({
        mode: 'create', kind: 'box',
        x: clamp01(Math.min(d.startX, cur.x)), y: clamp01(Math.min(d.startY, cur.y)),
        w: clamp01(Math.abs(cur.x - d.startX)), h: clamp01(Math.abs(cur.y - d.startY)),
      });
    } else openComposer({ mode: 'create', kind: 'point', x: d.startX, y: d.startY });
  });

  listen(layer, 'pointercancel', () => { if (!drag) return; drag = null; if (!draft) draftBox.hidden = true; });
  listen(resolveImg(), 'load', () => { if (!disposed) syncLayerBox(); });
  const resizeObs = typeof globalThis.ResizeObserver === 'function'
    ? new globalThis.ResizeObserver(() => { if (!disposed) syncLayerBox(); })
    : null;
  resizeObs?.observe?.(viewEl);

  function render() {
    if (disposed) return;
    const attached = layer.parentNode === viewEl || (Array.isArray(viewEl.children) && viewEl.children.includes(layer));
    if (!attached) viewEl.append(layer);
    const on = enabled();
    setFlag(layer, 'disabled', !on);
    if (!on) close();
    syncLayerBox();

    const ctx = ctxOf();
    if (draft && (draft.shotId !== (ctx.shotId ?? '') || Number(draft.frame) !== Number(ctx.frame ?? 0))) closeComposer();

    const items = currentFrameAnnotations();
    markerMap.clear();
    const nodes = items.map((ann, idx) => {
      const num = String(idx + 1);
      const isBox = ann.kind === 'box' && ann.w > 0 && ann.h > 0;
      const node = btn(isBox ? 'wb-ann-box' : 'wb-ann-pin', isBox ? '' : num);
      node.dataset.annId = ann.id;
      node.title = `[${ann.category || cats[cats.length - 1]}] ${ann.note || ''}`;
      node.setAttribute('aria-label', `批注 ${num}：${ann.category || ''}，${ann.note || ''}`);
      setFlag(node, 'active', ann.id === activeId);
      setPctBox(node, clamp01(ann.x), clamp01(ann.y), isBox ? clamp01(ann.w) : null, isBox ? clamp01(ann.h) : null);
      if (isBox) node.append(el('span', 'wb-ann-idx', num));
      node.addEventListener('pointerdown', stopPtr);
      node.addEventListener('click', (ev) => { ev.stopPropagation?.(); openPopFor(ann); });
      markerMap.set(ann.id, node);
      return node;
    });
    setChildren(markersBox, nodes);
    if (openPopId && !items.some((a) => a.id === openPopId)) closePop();
  }

  function highlight(id) {
    if (disposed) return;
    activeId = id ?? null;
    render();
    const node = id != null ? markerMap.get(id) : null;
    if (!node) return;
    node.focus?.();
    const isBox = String(node.className).includes('wb-ann-box');
    play(node, isBox ? [{ opacity: 0.4 }, { opacity: 1 }] : [
      { transform: 'translate(-50%, -50%) scale(1.35)' }, { transform: 'translate(-50%, -50%) scale(1)' },
    ], { duration: T_MOMENT });
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    close();
    resizeObs?.disconnect?.();
    for (const off of cleanups) off();
    cleanups.length = 0;
    markerMap.clear();
    if (typeof layer.remove === 'function') layer.remove();
    else if (Array.isArray(viewEl.children)) {
      const idx = viewEl.children.indexOf(layer);
      if (idx >= 0) viewEl.children.splice(idx, 1);
    }
  }

  render();
  return { el: layer, render, highlight, close, dispose };
}
