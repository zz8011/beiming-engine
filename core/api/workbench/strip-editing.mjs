// 北冥引擎 · 工作台时间条编辑：缩放窗口、虚拟缩略图、切分、选区、调长短与镜头重排。
// SPDX-License-Identifier: MIT

import { elFactory, formatFrameRange, isEditableTarget, pad4, setChildren, setFlag, setText } from './dom.mjs';
import { cellFrames, shotAt } from './surface-strip.mjs';

export const MAX_ZOOM = 32;
export const MIN_VIEW_FRAMES = 8;
export const MIN_SHOT_LABEL_PX = 34;

export const formatFrameDelta = (delta) => { const n = Math.trunc(Number(delta) || 0); return n > 0 ? `+${n}f` : `${n}f`; };
const viewBounds = (s) => { const lo = Math.trunc(Number(s?.lo) || 0); return [lo, Math.max(lo + 1, Math.trunc(Number(s?.hi) || lo + 1))]; };
const isValidRange = (r) => Boolean(r && Number.isInteger(r.inFrame) && Number.isInteger(r.outFrame) && r.outFrame > r.inFrame);
const sameOrder = (a, b) => a.length === b.length && a.every((id, i) => id === b[i]);
const formatZoom = (z) => `${Number.isInteger(z) ? z : Number(z.toFixed(1))}×`;
const flush = (bag) => { while (bag.length > 0) bag.pop()(); };
const listen = (bag, t, type, fn) => { if (typeof t?.addEventListener === 'function') { t.addEventListener(type, fn); bag.push(() => t.removeEventListener?.(type, fn)); } };
const attach = (p, c) => { if (!Array.from(p?.children ?? []).includes(c)) p.append(c); };
const detach = (p, c) => { if (typeof c?.remove === 'function') c.remove(); else if (Array.isArray(p?.children)) { const i = p.children.indexOf(c); if (i >= 0) p.children.splice(i, 1); } };
const hiddenEl = (el, tag, cls) => { const n = el(tag, cls); n.hidden = true; return n; };

/** 计算缩放后的可见帧窗 [lo, hi)，严格落在整片 [span.lo, span.hi] 内且 hi > lo。 */
export function computeZoomWindow(span, { zoom = 1, centerFrame } = {}) {
  const [spanLo, spanHi] = viewBounds(span);
  const total = spanHi - spanLo;
  const maxZoom = Math.max(1, Math.min(MAX_ZOOM, total / MIN_VIEW_FRAMES));
  const z = Number.isFinite(Number(zoom)) ? Math.min(maxZoom, Math.max(1, Number(zoom))) : 1;
  if (z <= 1) return { lo: spanLo, hi: spanHi, zoom: 1, maxZoom, isZoomed: false };
  const winLen = Math.max(1, Math.min(total, Math.round(total / z)));
  const center = Number.isFinite(Number(centerFrame)) ? Math.min(spanHi - 1, Math.max(spanLo, Number(centerFrame))) : (spanLo + spanHi) / 2;
  const lo = Math.min(spanHi - winLen, Math.max(spanLo, Math.round(center - winLen / 2)));
  const hi = Math.min(spanHi, Math.max(lo + 1, lo + winLen));
  return { lo, hi, zoom: z, maxZoom, isZoomed: lo > spanLo || hi < spanHi };
}

/** 缩放窗口内横向比例 [0, 1] ↔ 整数帧号。 */
export function frameAtViewRatio(viewSpan, ratio) {
  const [lo, hi] = viewBounds(viewSpan);
  const clean = Math.min(1, Math.max(0, Number(ratio) || 0));
  return Math.min(hi - 1, lo + Math.floor(clean * (hi - lo) + 1e-12));
}
export function ratioInView(viewSpan, frame) {
  const [lo, hi] = viewBounds(viewSpan);
  const raw = (Number(frame) - lo) / (hi - lo);
  return Number.isFinite(raw) ? Math.min(1, Math.max(0, raw)) : 0;
}

/** 仅在可见帧窗 [viewSpan.lo, viewSpan.hi) 内等距生成缩略图格子。 */
export function visibleThumbCells(viewSpan, shotList, cellCount) {
  if (!viewSpan || !(viewSpan.hi > viewSpan.lo)) return [];
  const shots = Array.isArray(shotList) ? shotList : (shotList?.shots ?? []);
  const lookup = shots.length > 0 ? { shots } : null;
  return cellFrames({ lo: viewSpan.lo, hi: viewSpan.hi }, cellCount).map((frame) => ({ shotId: lookup ? shotAt(lookup, frame).id : '', frame }));
}

/** 计算镜头在可见窗内的投影，宽度小于 34px 时收起文字只留 title 提示。 */
export function compactShotLabels(viewSpan, shots, trackWidthPx) {
  if (!viewSpan || !(viewSpan.hi > viewSpan.lo)) return [];
  const list = Array.isArray(shots) ? shots : (shots?.shots ?? []);
  const total = viewSpan.hi - viewSpan.lo, px = Number(trackWidthPx), hasWidth = Number.isFinite(px) && px > 0;
  const out = [];
  for (const s of list) {
    if (!s || !(s.end > s.start)) continue;
    const visStart = Math.max(viewSpan.lo, s.start), visEnd = Math.min(viewSpan.hi, s.end);
    if (visEnd <= visStart) continue;
    const visFrames = visEnd - visStart, widthPx = hasWidth ? (visFrames / total) * px : 0;
    out.push({
      id: s.id, start: s.start, end: s.end, visStart, visEnd, widthPx,
      leftPct: ((visStart - viewSpan.lo) / total) * 100, widthPct: (visFrames / total) * 100,
      hideText: hasWidth ? widthPx < MIN_SHOT_LABEL_PX : false,
      title: `${s.id} ${pad4(s.start)}–${pad4(s.end)} (${s.end - s.start}f)`,
    });
  }
  return out;
}

/** 当前帧是否允许切分（镜头首尾边界禁用）。 */
export function canSplitFrame(span, frame) {
  if (!span?.shots?.length || !Number.isInteger(frame)) return false;
  const shot = shotAt(span, frame);
  return Boolean(shot && frame > shot.start && frame < shot.end - 1);
}

/** 规范化半开选区 [inFrame, outFrame)：出点早于入点自动对调，同帧或裁剪后为空返回 null。 */
export function normalizeRange(inFrame, outFrame, span) {
  const a = Number(inFrame), b = Number(outFrame);
  if (!Number.isInteger(a) || !Number.isInteger(b) || a === b) return null;
  const [rawLo, rawHi] = a < b ? [a, b] : [b, a];
  const sLo = Number.isInteger(span?.lo) ? span.lo : rawLo;
  const sHi = Number.isInteger(span?.hi) ? span.hi : rawHi;
  const lo = Math.max(sLo, rawLo);
  const hi = Math.min(sHi, rawHi);
  return hi > lo && lo >= sLo && hi <= sHi ? { inFrame: lo, outFrame: hi } : null;
}

/** 时间条编辑工具栏：切分、入点/出点选区操作、缩放与非破坏镜头重排。 */
export function mountStripToolbar(doc, opts = {}) {
  const span = opts.span ?? null;
  if (typeof doc?.createElement !== 'function' || !span?.shots?.length) {
    return { el: null, render() {}, handleKey: () => false, dispose() {} };
  }
  const el = elFactory(doc);
  const { reviewState, getCurrent, getRange, onRangeChange, onPlayRange, onSplit, onZoomChange, onSelectFrame, onReorder, isDown } = opts;
  const baseOrder = span.shots.map((s) => s.id);
  const shotById = new Map(span.shots.map((s) => [s.id, s]));
  const maxZoom = computeZoomWindow(span, { zoom: MAX_ZOOM }).maxZoom;
  const cleanups = [], reorderCleanups = [];
  let disposed = false, zoom = 1, reorderOpen = false, localRange = null, dragFrom = -1, lastReorderSig = '';
  let localOrder = [...baseOrder], lastCurrent = { shotId: span.shots[0].id, frame: span.lo };

  const mkBtn = (cls, text, action, title, onClick, bag = cleanups, aria = '') => {
    const b = el('button', cls, text);
    b.type = 'button';
    if (action && b.dataset) b.dataset.action = action;
    if (title) b.title = title;
    if (aria) b.setAttribute('aria-label', aria);
    if (onClick) listen(bag, b, 'click', onClick);
    return b;
  };
  const currentPos = () => { const c = getCurrent?.(); return c && Number.isInteger(c.frame) ? c : lastCurrent; };
  const readRange = () => (typeof getRange !== 'function' ? localRange : (getRange() ?? (localRange && !isValidRange(localRange) ? localRange : null)));
  const readOrder = () => {
    const to = reviewState?.edits?.find?.((e) => e.type === 'reorder')?.toOrder;
    return Array.isArray(to) && to.length === baseOrder.length && to.every((id) => shotById.has(id)) ? [...to] : (reviewState ? [...baseOrder] : [...localOrder]);
  };
  const closeNote = () => { noteRow.hidden = true; noteInput.value = ''; };
  const emitRange = (next) => { localRange = next; onRangeChange?.(next); if (!isValidRange(next)) noteRow.hidden = true; render(); };
  const clearRange = () => { if (!disposed) { closeNote(); emitRange(null); } };
  const lastFrame = Number.isInteger(span?.lo) && Number.isInteger(span?.hi) && span.hi > span.lo ? span.hi - 1 : null;
  const setAnchor = (which) => {
    const { frame } = currentPos();
    if (disposed || !Number.isInteger(frame)) return;
    const cur = readRange();
    if (which === 'in') {
      emitRange(Number.isInteger(cur?.outFrame)
        ? (normalizeRange(frame, cur.outFrame, span) ?? { inFrame: frame, outFrame: null })
        : { inFrame: frame, outFrame: null });
      return;
    }
    // 播放头被钳在 [span.lo, span.hi - 1]，无法落到 span.hi；
    // 末帧上首次按 O 保持严格半开 [in, hi-1)，再次按 O（或 I=O=末帧）扩展出点为 span.hi 以包含末帧。
    const atLast = lastFrame !== null && frame === lastFrame;
    const includeLast = atLast && (cur?.outFrame === lastFrame || cur?.outFrame === span.hi || cur?.inFrame === lastFrame);
    const outFrame = includeLast ? span.hi : frame;
    emitRange(Number.isInteger(cur?.inFrame)
      ? (normalizeRange(cur.inFrame, outFrame, span) ?? { inFrame: cur.inFrame, outFrame: null })
      : { inFrame: null, outFrame });
  };
  const triggerSplit = () => {
    const { frame } = currentPos();
    if (disposed || !canSplitFrame(span, frame)) return false;
    const shot = shotAt(span, frame), payload = { shotId: shot.id, atFrame: frame, localFrame: frame - shot.start };
    reviewState?.addSplit?.(payload); onSplit?.(payload); render();
    return true;
  };
  const stepZoom = (next) => {
    if (disposed) return;
    const c = Math.min(maxZoom, Math.max(1, Number(next) || 1)), snapped = c < 1.05 ? 1 : c;
    if (snapped !== zoom) { zoom = snapped; onZoomChange?.(zoom); render(); }
  };
  const commitOrder = (nextOrder) => {
    if (disposed) return;
    localOrder = [...nextOrder];
    const payload = { fromOrder: [...baseOrder], toOrder: [...nextOrder] };
    reviewState?.setReorder?.(payload); onReorder?.(payload); render();
  };
  const saveRangeNote = () => {
    const cur = readRange(), note = String(noteInput.value ?? '').trim();
    if (disposed || !isValidRange(cur) || !note) return;
    reviewState?.addRangeNote?.({ startFrame: cur.inFrame, endFrame: cur.outFrame, category: '其他', note });
    closeNote(); render();
  };

  const root = el('div', 'wb-edit-bar'), mainRow = el('div', 'wb-edit-main');
  const splitBtn = mkBtn('wb-btn wb-btn-s', '切分', 'split', '切分当前镜头 (S)', triggerSplit);
  const inBtn = mkBtn('wb-btn wb-btn-s', '入点', 'in', '设入点（含当前帧） (I)', () => setAnchor('in'));
  const outBtn = mkBtn('wb-btn wb-btn-s', '出点', 'out', '设出点（半开右边界，不含当前帧；末帧再按一次含末帧） (O)', () => setAnchor('out'));
  const rangeReadout = hiddenEl(el, 'span', 'wb-edit-range n'), ctxGroup = hiddenEl(el, 'span', 'wb-edit-ctx');
  const playRangeBtn = mkBtn('wb-btn wb-btn-s', '播选区', 'play-range', '循环播放所选区间', () => {
    const cur = readRange();
    if (!disposed && isValidRange(cur) && isDown?.() !== true) onPlayRange?.({ inFrame: cur.inFrame, outFrame: cur.outFrame });
  });
  const cutRangeBtn = mkBtn('wb-btn wb-btn-s', '删此段', 'cut-range', '标记删除所选区间', () => {
    const cur = readRange();
    if (disposed || !isValidRange(cur)) return;
    reviewState?.addCutRange?.({ startFrame: cur.inFrame, endFrame: cur.outFrame, note: (!noteRow.hidden && String(noteInput.value ?? '').trim()) || '删除选区' });
    clearRange();
  });
  const noteRangeBtn = mkBtn('wb-btn wb-btn-s', '区间批注', 'range-note', '给所选区间写修改意见', () => {
    if (disposed || !isValidRange(readRange())) return;
    noteRow.hidden = !noteRow.hidden;
    if (!noteRow.hidden) { noteInput.value = ''; noteInput.focus?.(); }
  });
  ctxGroup.append(playRangeBtn, cutRangeBtn, noteRangeBtn, mkBtn('wb-btn wb-btn-s wb-btn-quiet', '清选区', 'clear-range', '清除选区 (Esc)', clearRange));

  const zoomGroup = el('span', 'wb-edit-zoom');
  const zoomOutBtn = mkBtn('wb-btn wb-btn-s', '−', 'zoom-out', '缩小时间条 (-)', () => stepZoom(zoom / 2), cleanups, '缩小时间条');
  const zoomResetBtn = mkBtn('wb-btn wb-btn-s n', '1×', 'zoom-reset', '重置缩放到整片 (0)', () => stepZoom(1));
  const zoomInBtn = mkBtn('wb-btn wb-btn-s', '+', 'zoom-in', '放大时间条 (+)', () => stepZoom(zoom * 2), cleanups, '放大时间条');
  zoomGroup.append(zoomOutBtn, zoomResetBtn, zoomInBtn);

  const reorderTog = mkBtn('wb-tog wb-edit-reorder-tog', '重排镜头', 'toggle-reorder', '调整镜头顺序（仅记录修改单）', () => {
    if (!disposed && baseOrder.length > 1) { reorderOpen = !reorderOpen; render(); }
  });
  reorderTog.setAttribute('aria-pressed', 'false');
  mainRow.append(splitBtn, inBtn, outBtn, rangeReadout, ctxGroup, zoomGroup, reorderTog);

  const noteRow = hiddenEl(el, 'div', 'wb-edit-note'), noteInput = el('input', 'wb-input wb-edit-note-input');
  noteInput.type = 'text'; noteInput.placeholder = '输入区间修改意见，回车保存';
  listen(cleanups, noteInput, 'keydown', (ev) => {
    if (disposed || ev.isComposing) return;
    if (ev.key === 'Enter') { ev.preventDefault?.(); ev.stopPropagation?.(); saveRangeNote(); }
    else if (ev.key === 'Escape') { ev.preventDefault?.(); ev.stopPropagation?.(); closeNote(); }
  });
  noteRow.append(noteInput, mkBtn('wb-btn wb-btn-s wb-btn-primary', '保存', 'save-note', '', saveRangeNote), mkBtn('wb-btn wb-btn-s wb-btn-quiet', '取消', 'cancel-note', '', closeNote));
  const reorderRow = hiddenEl(el, 'div', 'wb-reorder-row');
  root.append(mainRow, noteRow, reorderRow);

  const renderReorder = (order) => {
    const sig = reorderOpen ? `1:${order.join('\n')}` : '0';
    if (sig === lastReorderSig) return;
    lastReorderSig = sig;
    flush(reorderCleanups);
    reorderRow.hidden = !reorderOpen;
    if (!reorderOpen) return;
    const move = (from, to) => {
      if (from < 0 || to < 0 || from >= order.length || to >= order.length || from === to) return;
      const next = [...order], [moved] = next.splice(from, 1);
      next.splice(to, 0, moved);
      commitOrder(next);
    };
    const nodes = order.map((shotId, idx) => {
      const chip = el('div', 'wb-reorder-chip'), idEl = el('span', 'wb-reorder-id n', shotId);
      chip.draggable = true;
      if (chip.dataset) chip.dataset.shotId = shotId;
      const leftBtn = mkBtn('wb-btn wb-btn-s', '←', 'move-left', `前移 ${shotId}`, () => move(idx, idx - 1), reorderCleanups);
      const rightBtn = mkBtn('wb-btn wb-btn-s', '→', 'move-right', `后移 ${shotId}`, () => move(idx, idx + 1), reorderCleanups);
      leftBtn.disabled = idx === 0;
      rightBtn.disabled = idx === order.length - 1;
      listen(reorderCleanups, idEl, 'click', () => { const s = shotById.get(shotId); if (s) onSelectFrame?.({ shotId: s.id, frame: s.start }); });
      listen(reorderCleanups, chip, 'dragstart', (ev) => { dragFrom = idx; ev.dataTransfer?.setData?.('text/plain', shotId); });
      listen(reorderCleanups, chip, 'dragover', (ev) => { ev.preventDefault?.(); setFlag(chip, 'drop', true); });
      listen(reorderCleanups, chip, 'dragleave', () => setFlag(chip, 'drop', false));
      listen(reorderCleanups, chip, 'drop', (ev) => { ev.preventDefault?.(); setFlag(chip, 'drop', false); const f = dragFrom; dragFrom = -1; move(f, idx); });
      listen(reorderCleanups, chip, 'dragend', () => { dragFrom = -1; });
      chip.append(leftBtn, idEl, rightBtn);
      return chip;
    });
    const resetBtn = mkBtn('wb-btn wb-btn-s wb-btn-quiet', '恢复顺序', 'reset-order', '', () => commitOrder(baseOrder), reorderCleanups);
    resetBtn.hidden = sameOrder(order, baseOrder);
    setChildren(reorderRow, [...nodes, resetBtn]);
  };

  function render(state = {}) {
    if (disposed) return;
    if (state?.current && Number.isInteger(state.current.frame)) lastCurrent = state.current;
    else if (Number.isInteger(state?.frame)) lastCurrent = { shotId: state.shotId ?? shotAt(span, state.frame).id, frame: state.frame };
    if (Number.isFinite(Number(state?.zoom))) zoom = Math.min(maxZoom, Math.max(1, Number(state.zoom)));
    if (state?.range !== undefined && typeof getRange !== 'function') localRange = state.range;

    splitBtn.disabled = !canSplitFrame(span, currentPos().frame);
    const r = readRange(), valid = isValidRange(r), down = state?.down ?? (isDown?.() === true);
    const readout = valid ? `${formatFrameRange(r.inFrame, r.outFrame)} (${r.outFrame - r.inFrame}f)`
      : (Number.isInteger(r?.inFrame) ? `[${pad4(r.inFrame)}, …)` : (Number.isInteger(r?.outFrame) ? `[…, ${pad4(r.outFrame)})` : ''));
    rangeReadout.hidden = !readout;
    setText(rangeReadout, readout);
    ctxGroup.hidden = !valid;
    if (!valid) noteRow.hidden = true;
    playRangeBtn.disabled = !valid || down;

    setText(zoomResetBtn, formatZoom(zoom));
    zoomOutBtn.disabled = zoom <= 1;
    zoomResetBtn.disabled = zoom <= 1;
    zoomInBtn.disabled = zoom >= maxZoom;

    const order = readOrder();
    reorderTog.disabled = baseOrder.length <= 1;
    reorderTog.setAttribute('aria-pressed', String(reorderOpen));
    setFlag(reorderTog, 'on', reorderOpen);
    setFlag(reorderTog, 'dirty', !sameOrder(order, baseOrder));
    renderReorder(order);
  }

  function handleKey(ev) {
    if (disposed || !ev || ev.metaKey || ev.ctrlKey || ev.altKey || isEditableTarget(ev.target) || isEditableTarget(doc?.activeElement)) return false;
    const map = {
      s: triggerSplit, S: triggerSplit, i: () => setAnchor('in'), I: () => setAnchor('in'), o: () => setAnchor('out'), O: () => setAnchor('out'),
      '+': () => stepZoom(zoom * 2), '=': () => stepZoom(zoom * 2), '-': () => stepZoom(zoom / 2), _: () => stepZoom(zoom / 2), 0: () => stepZoom(1),
    };
    if (map[ev.key]) { ev.preventDefault?.(); map[ev.key](); return true; }
    if (ev.key === 'Escape' && (!noteRow.hidden || readRange() != null)) {
      ev.preventDefault?.();
      if (!noteRow.hidden) closeNote(); else clearRange();
      return true;
    }
    return false;
  }

  render();
  return { el: root, render, handleKey, dispose() { if (!disposed) { disposed = true; flush(reorderCleanups); flush(cleanups); } } };
}

/** 时间条叠加层：选区高亮、删段阴影、批注刻度、切分刀线，以及镜头边缘调长短手柄。 */
export function mountStripOverlays(doc, opts = {}) {
  const { trackEl, shotsRowEl, span, reviewState, onJumpFrame, onTrimCommit } = opts;
  if (typeof doc?.createElement !== 'function' || !trackEl || !span?.shots?.length) return { render() {}, dispose() {} };
  const el = elFactory(doc);
  const overlayLayer = el('div', 'wb-reel-overlays'), rangeBar = hiddenEl(el, 'div', 'wb-reel-range');
  const trimLayer = shotsRowEl ? el('div', 'wb-trim-layer') : null;
  const dragBadge = trimLayer ? hiddenEl(el, 'span', 'wb-trim-badge n') : null;
  const staticCleanups = [], dynamicCleanups = [], dragCleanups = [];
  let disposed = false, activeDrag = null;
  let lastRender = { viewSpan: { lo: span.lo, hi: span.hi }, range: null, activeFrame: null };

  const getTrim = (shotId, edge) => reviewState?.edits?.find?.((e) => e.type === 'trim' && e.shotId === shotId && e.edge === edge) ?? null;
  const setSpanBox = (node, vs, s, e) => {
    if (!node.style) return;
    const l = ratioInView(vs, s), r = ratioInView(vs, e);
    node.style.left = `${l * 100}%`;
    node.style.width = `${(r - l) * 100}%`;
  };
  const calcTrimDelta = (drag, clientX) => {
    const raw = drag.initialDelta + Math.round(((Number(clientX) || 0) - drag.startX) * drag.framesPerPx);
    const { shot, edge, fromFrame } = drag;
    const to = edge === 'start'
      ? Math.min((getTrim(shot.id, 'end')?.toFrame ?? shot.end) - 1, Math.max(0, fromFrame + raw))
      : Math.max((getTrim(shot.id, 'start')?.toFrame ?? shot.start) + 1, fromFrame + raw);
    return to - fromFrame;
  };
  const commitTrim = (shotId, edge, fromFrame, toFrame) => {
    reviewState?.setTrim?.({ shotId, edge, fromFrame, toFrame });
    onTrimCommit?.({ shotId, edge, fromFrame, toFrame, deltaFrames: toFrame - fromFrame });
    render(lastRender);
  };
  const finishDrag = (commit, clientX) => {
    if (!activeDrag) return;
    const drag = activeDrag;
    activeDrag = null;
    flush(dragCleanups);
    setFlag(drag.handle, 'dragging', false);
    if (dragBadge) dragBadge.hidden = true;
    if (!commit || disposed) return;
    const delta = Number.isFinite(Number(clientX)) ? calcTrimDelta(drag, clientX) : drag.deltaFrames;
    if (delta !== drag.initialDelta) commitTrim(drag.shot.id, drag.edge, drag.fromFrame, drag.fromFrame + delta);
  };

  const handles = [];
  if (trimLayer) {
    for (const shot of span.shots) {
      for (const edge of ['start', 'end']) {
        const fromFrame = edge === 'start' ? shot.start : shot.end, handle = el('span', 'wb-trim-handle');
        handle.setAttribute('role', 'slider');
        handle.setAttribute('aria-label', `${shot.id} ${edge === 'start' ? '起点' : '终点'}调长短`);
        if (handle.dataset) { handle.dataset.shotId = shot.id; handle.dataset.edge = edge; }
        listen(staticCleanups, handle, 'pointerdown', (ev) => {
          if (disposed || (ev.button != null && ev.button > 0)) return;
          ev.stopPropagation?.(); ev.preventDefault?.();
          finishDrag(false);
          const rA = shotsRowEl.getBoundingClientRect?.(), rect = rA?.width > 0 ? rA : trackEl.getBoundingClientRect?.();
          const vs = lastRender.viewSpan, initialDelta = Math.trunc(Number(getTrim(shot.id, edge)?.deltaFrames) || 0);
          activeDrag = { shot, edge, fromFrame, handle, startX: Number(ev.clientX) || 0, framesPerPx: (vs.hi - vs.lo) / (rect?.width > 0 ? rect.width : 1), initialDelta, deltaFrames: initialDelta };
          handle.setPointerCapture?.(ev.pointerId);
          setFlag(handle, 'dragging', true);
          const syncBadge = (d) => {
            if (!dragBadge) return;
            dragBadge.hidden = false;
            setText(dragBadge, formatFrameDelta(d));
            if (dragBadge.style) dragBadge.style.left = `${ratioInView(lastRender.viewSpan, fromFrame + d) * 100}%`;
          };
          syncBadge(initialDelta);
          const onMove = (m) => { if (activeDrag && !disposed) { m.stopPropagation?.(); activeDrag.deltaFrames = calcTrimDelta(activeDrag, m.clientX); syncBadge(activeDrag.deltaFrames); } };
          const onUp = (u) => { u.stopPropagation?.(); finishDrag(true, u.clientX); };
          const onCancel = () => finishDrag(false);
          for (const tgt of [handle, doc]) { listen(dragCleanups, tgt, 'pointermove', onMove); listen(dragCleanups, tgt, 'pointerup', onUp); listen(dragCleanups, tgt, 'pointercancel', onCancel); }
        });
        listen(staticCleanups, handle, 'dblclick', (ev) => {
          if (disposed) return;
          ev.stopPropagation?.(); ev.preventDefault?.();
          finishDrag(false);
          commitTrim(shot.id, edge, fromFrame, fromFrame);
        });
        handles.push({ shot, edge, fromFrame, handle });
      }
    }
  }

  function render({ viewSpan, range = null, activeFrame = null } = {}) {
    if (disposed) return;
    const vs = viewSpan && viewSpan.hi > viewSpan.lo ? viewSpan : { lo: span.lo, hi: span.hi };
    lastRender = { viewSpan: vs, range, activeFrame };
    attach(trackEl, overlayLayer);
    flush(dynamicCleanups);
    const items = [], edits = reviewState?.edits ?? [], annotations = reviewState?.annotations ?? [];
    const addMarker = (cls, leftPct, title, aria, data, isOn, payload) => {
      const b = el('button', cls);
      b.type = 'button';
      if (b.dataset) Object.assign(b.dataset, data);
      b.title = title;
      if (aria) b.setAttribute('aria-label', aria);
      if (b.style) b.style.left = `${leftPct}%`;
      setFlag(b, 'on', isOn);
      listen(dynamicCleanups, b, 'pointerdown', (ev) => ev.stopPropagation?.());
      listen(dynamicCleanups, b, 'click', (ev) => { ev.stopPropagation?.(); onJumpFrame?.(payload); });
      items.push(b);
    };
    for (const e of edits) {
      if (e.type !== 'cut_range') continue;
      const s = Math.max(vs.lo, e.startFrame), end = Math.min(vs.hi, e.endFrame);
      if (end <= s) continue;
      const bar = el('div', 'wb-reel-cut');
      if (bar.dataset) bar.dataset.editId = e.id ?? '';
      bar.title = e.note || `删段 ${formatFrameRange(e.startFrame, e.endFrame)}`;
      setSpanBox(bar, vs, s, end);
      items.push(bar);
    }
    const rS = isValidRange(range) ? Math.max(vs.lo, range.inFrame) : 0, rE = isValidRange(range) ? Math.min(vs.hi, range.outFrame) : 0;
    rangeBar.hidden = rE <= rS;
    if (!rangeBar.hidden) setSpanBox(rangeBar, vs, rS, rE);
    items.push(rangeBar);

    for (const a of annotations) {
      if (a.frame < vs.lo || a.frame >= vs.hi) continue;
      addMarker('wb-reel-mark', (((a.frame - vs.lo) + 0.5) / (vs.hi - vs.lo)) * 100, [a.category, a.note].filter(Boolean).join(' · ') || `批注 ${pad4(a.frame)}`, `批注 第 ${a.frame} 帧`, { annId: a.id ?? '', frame: String(a.frame) }, activeFrame === a.frame, { shotId: a.shotId || shotAt(span, a.frame).id, frame: a.frame, annotationId: a.id });
    }
    for (const e of edits) {
      if (e.type === 'range_note' && e.startFrame >= vs.lo && e.startFrame < vs.hi) {
        addMarker('wb-reel-mark', ratioInView(vs, e.startFrame) * 100, `区间批注 ${formatFrameRange(e.startFrame, e.endFrame)} · ${e.note || ''}`, `区间批注 第 ${e.startFrame} 帧`, { editId: e.id ?? '', kind: 'range_note', frame: String(e.startFrame) }, false, { shotId: shotAt(span, e.startFrame).id, frame: e.startFrame, editId: e.id });
      } else if (e.type === 'split' && e.atFrame >= vs.lo && e.atFrame < vs.hi) {
        addMarker('wb-reel-split', ratioInView(vs, e.atFrame) * 100, e.note ? `切分 ${pad4(e.atFrame)} · ${e.note}` : `切分 ${pad4(e.atFrame)}`, `切分点 第 ${e.atFrame} 帧`, { editId: e.id ?? '', frame: String(e.atFrame) }, activeFrame === e.atFrame, { shotId: e.shotId || shotAt(span, e.atFrame).id, frame: e.atFrame, editId: e.id });
      }
    }
    setChildren(overlayLayer, items);
    if (!trimLayer) return;
    attach(shotsRowEl, trimLayer);
    const visible = [];
    for (const { shot, edge, fromFrame, handle } of handles) {
      if (fromFrame < vs.lo || fromFrame > vs.hi) continue;
      if (handle.style) handle.style.left = `${ratioInView(vs, fromFrame) * 100}%`;
      const delta = Math.trunc(Number(getTrim(shot.id, edge)?.deltaFrames) || 0), edgeText = edge === 'start' ? '起点' : '终点';
      setFlag(handle, 'trimmed', delta !== 0);
      if (handle.dataset) { if (delta !== 0) handle.dataset.delta = formatFrameDelta(delta); else delete handle.dataset.delta; }
      handle.title = delta !== 0 ? `${shot.id} ${edgeText} ${formatFrameDelta(delta)}（双击归零）` : `${shot.id} ${edgeText}（拖动调长短）`;
      visible.push(handle);
    }
    setChildren(trimLayer, dragBadge ? [...visible, dragBadge] : visible);
  }

  return {
    render,
    dispose() {
      if (disposed) return;
      disposed = true; finishDrag(false); flush(dynamicCleanups); flush(staticCleanups);
      detach(trackEl, overlayLayer); if (trimLayer) detach(shotsRowEl, trimLayer);
    },
  };
}
