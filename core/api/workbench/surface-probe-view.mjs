// 北冥引擎 · 工作台「试渲」一块的页面部分：画框、准星、参数表、提交与放弃（控制器在 surface-probe.mjs）。
// SPDX-License-Identifier: MIT

import { normalizePath } from './rebase.mjs';
import { T_MOMENT, elFactory, pad4, play, setChildren, setFlag, setText } from './dom.mjs';
import { findCrosshairCard } from './surface-probe.mjs';
import { mountAnnotationOverlay } from './overlay-annotate.mjs';

const noop = () => {};
// 试渲比这个时长还快就不提示「试渲中」：热着的时候一帧几十毫秒，每次都压暗画面反而看不清在调什么。
const BUSY_NOTICE_MS = 250;

// 报错原文：控制面拒绝的照原样写；请求根本没到的单说。
function probeErrorText(last) {
  const failure = last?.data?.error;
  if (last?.status === 0) return `没连上后台服务：${failure?.message ?? '请求没发出去'}`;
  return `probe ${last.status}${failure?.code ? ` ${failure.code}` : ''}: ${failure?.message ?? '试渲失败'}`;
}

// 提交没成功时告诉人：发生了什么、接下来怎么办。
function commitErrorText(stats) {
  const conflict = stats.lastConflict;
  if (conflict) {
    if (conflict.shotDeleted) return '这个镜头在新版本里已经被删掉了，这些改动提交不了，只能放弃。';
    if (conflict.historyIncomplete) return `版本 ${conflict.baseRev} 到 ${conflict.latestRev} 之间的改动记录不全，没法自动合并。放弃后在新版本上重改。`;
    const changed = Array.isArray(conflict.changed) && conflict.changed.length > 0 ? `：${conflict.changed.join('、')}` : '';
    return `和新版本里的改动撞了${changed}。放弃后在新版本上重改。`;
  }
  const fail = stats.lastCommitError;
  if (!fail) return '';
  if (fail.status === 0) return `没连上后台服务，没提交上，改动还在：${fail.message ?? ''}`;
  const err = fail.body?.error;
  return `没提交上，改动还在：${fail.status}${err?.code ? ` ${err.code}` : ''}${err?.message ? `: ${err.message}` : ''}`;
}

const formatParam = (value) => (Array.isArray(value) ? JSON.stringify(value) : String(value));

/**
 * 把「试渲」一块挂进容器（零框架）。骨架只建一次，之后 render 只改变了的地方：
 * 画面不闪，输入框不丢焦点，正在走的动效不会被重来。
 *
 * opts：bindImage(img, url, rev)、onCommitClick() => Promise、onSelectFrame({ shotId, frame })、
 *       shots() => 镜头号列表、rangeOf(shotId) => [起, 止) 整片帧号 或 null、aspect（画面宽高比）、
 *       strip（整片时间条的节点，摆在画面和参数之间）、streaming() => 时间条是不是正在连续换帧、rev() => 现在的版本。
 */
export function mountProbeSurface(rootEl, controller, opts = {}) {
  const doc = rootEl?.ownerDocument ?? globalThis.document;
  if (!rootEl || !doc) {
    return { render() {}, refit() {}, setAnnotating() {}, highlightAnnotation() {}, get annotating() { return false; }, dispose() {} };
  }
  // 表单卡片与 controller 同源；controller 尚无卡片时以 opts.cards 初始化。
  if (opts.cards !== undefined && !(controller.cards?.length > 0) && typeof controller.setCards === 'function') {
    controller.setCards(opts.cards);
  }
  const cardsOf = () => (Array.isArray(controller.cards) ? controller.cards : (Array.isArray(opts.cards) ? opts.cards : []));
  const bindImg = typeof opts.bindImage === 'function'
    ? opts.bindImage
    : (img, url) => { img.src = url; };
  const rangeOf = (shotId) => {
    const range = typeof opts.rangeOf === 'function' ? opts.rangeOf(shotId) : null;
    return Array.isArray(range) && Number.isInteger(range[0]) && Number.isInteger(range[1]) && range[1] > range[0] ? range : null;
  };
  const el = elFactory(doc);
  const button = (className, text) => {
    const node = el('button', className, text);
    node.type = 'button';
    return node;
  };

  // —— 画面 ——
  const stage = el('div', 'wb-stage');
  const view = el('div', 'wb-view');
  const img = el('img', 'wb-probe-img');
  const veil = el('i', 'wb-veil');
  const errorBox = el('pre', 'wb-probe-error');
  const crosshair = el('div', 'wb-crosshair');
  const aim = el('i', 'wb-aim');
  const ring = el('i', 'wb-aim-ring');
  const ping = el('i', 'wb-ping');
  crosshair.append(aim, ring, ping);
  const scan = el('i', 'wb-scan');
  // 左上：哪个镜头哪一帧。读数就是控件。
  const atShot = el('div', 'wb-at wb-at-tl');
  const shotSel = el('select', 'wb-ch');
  shotSel.setAttribute('aria-label', '镜头');
  const shotText = el('b');
  const sep = el('span', 'wb-at-sep', '·');
  const frameNo = el('input', 'wb-frame-no');
  frameNo.type = 'text';
  frameNo.inputMode = 'numeric';
  frameNo.autocomplete = 'off';
  frameNo.setAttribute('aria-label', '帧号');
  const frameEnd = el('span', 'wb-frame-end');
  const hasReview = Boolean(opts.reviewState);
  let annotating = hasReview && opts.initialAnnotating !== false;
  let lastFailed = false;
  const annBtn = hasReview ? button('wb-tog wb-ann-tog', '标记') : null;
  if (annBtn) {
    annBtn.setAttribute('aria-pressed', String(annotating));
    annBtn.title = '标记模式：点击标点或拖框；按 M 切回构图准星';
  }
  // 右上：在哪个版本上改了几处。左下：重渲这一帧。右下：现在怎样。
  const atRev = el('div', 'wb-at wb-at-tr');
  const atAct = el('div', 'wb-at wb-at-bl');
  const probeBtn = button('wb-btn wb-btn-s', '试渲');
  atAct.append(probeBtn);
  const atState = el('div', 'wb-at wb-at-br');
  const stateDot = el('i', 'wb-dot');
  const stateText = el('span');
  stage.append(view);

  // —— 画面正下方：参数，和处置这些改动的两个动作 ——
  const under = el('div', 'wb-under');
  const form = el('div', 'wb-form');
  const actions = el('div', 'wb-actions');
  const commitBtn = button('wb-btn wb-btn-primary', '提交');
  const discardBtn = button('wb-btn wb-btn-quiet', '放弃');
  actions.append(commitBtn, discardBtn);
  const conflictBox = el('pre', 'wb-conflict');

  rootEl.textContent = '';
  rootEl.append(stage, ...(opts.strip ? [opts.strip] : []), under);

  let boundProbe = null;      // 画面上现在这张图来自哪一次试渲
  let hasShown = false;       // 画面上有没有一张图（换帧重渲时旧图先留着垫底）
  let awaitingPaint = false;  // 结果到了、图还没解码完
  let formSig = null;
  let rows = [];
  let shotsSig = null;
  let undo = null;            // 刚放弃的那批改动，可以撤回一次
  let committing = false;
  let dragging = false;

  const annOverlay = hasReview ? mountAnnotationOverlay(view, img, {
    reviewState: opts.reviewState,
    getContext: () => {
      const { overlay } = controller;
      const range = rangeOf(overlay.shotId);
      return {
        shotId: overlay.shotId ?? '',
        frame: overlay.frame ?? 0,
        localFrame: range ? Math.max(0, overlay.frame - range[0]) : undefined,
        rev: Number(opts.rev?.() ?? overlay.baseRev),
        pendingOps: overlay.ops.length > 0 ? overlay.ops : undefined,
      };
    },
    isEnabled: () => !lastFailed && (annotating || opts.down?.() === true),
    onCreated: opts.onAnnotationCreated,
    onSelected: opts.onAnnotationSelected,
  }) : null;

  function setAnnotating(on) {
    if (!annOverlay) return;
    const next = Boolean(on);
    if (next === annotating) return;
    annotating = next;
    if (annotating) {
      dragging = false;
      setFlag(crosshair, 'aiming', false);
    }
    opts.onAnnotatingChange?.(annotating);
    render();
  }
  annBtn?.addEventListener('click', () => setAnnotating(!annotating));

  function setAspect(ratio) {
    if (Number.isFinite(ratio) && ratio > 0) view.style?.setProperty?.('--ar', String(Number(ratio.toFixed(4))));
  }
  setAspect(Number(opts.aspect));

  // 画框实际有多少像素宽，就按多宽去渲（控制面会再按成片宽度封顶），高分屏上不发虚。凑整到 160，窗口微调不换档。
  const fitWidth = () => {
    const cssWidth = view.clientWidth;
    if (cssWidth > 0) controller.overlay.maxWidth = Math.min(4096, Math.ceil((cssWidth * (globalThis.devicePixelRatio || 1)) / 160) * 160);
  };
  fitWidth();
  const resizeWatch = typeof globalThis.ResizeObserver === 'function' ? new globalThis.ResizeObserver(fitWidth) : null;
  resizeWatch?.observe(view);

  const isBusy = () => Boolean(controller.stats.pending || controller.stats.probing || awaitingPaint);
  let slow = false;
  let slowTimer = null;
  // 正在渲（不算排队防抖的那一小会儿）超过 BUSY_NOTICE_MS 才算「慢」，才值得提示。
  function trackWorking(working) {
    if (!working) {
      if (slowTimer != null) clearTimeout(slowTimer);
      slowTimer = null;
      slow = false;
    } else if (!slow && slowTimer == null) {
      slowTimer = setTimeout(() => { slowTimer = null; slow = true; render(); }, BUSY_NOTICE_MS);
      slowTimer?.unref?.();
    }
  }
  function paintDone() {
    awaitingPaint = false;
    render();
  }
  img.addEventListener('load', () => {
    if (img.naturalWidth > 0 && img.naturalHeight > 0) setAspect(img.naturalWidth / img.naturalHeight);
    paintDone();
  });
  img.addEventListener('error', paintDone);

  function probeSoon() {
    controller.scheduleProbe().catch(noop);
    render();
  }

  function reselect(shotId, frame) {
    // 外面可以拦下这一次（手上有没提交的改动、人不想换镜头）：拦下就什么都不动，下拉框回到原来的镜头。
    if (typeof opts.onSelectFrame === 'function') {
      if (opts.onSelectFrame({ shotId, frame }) === false) { render(); return; }
    } else controller.selectShot({ shotId, frame });
    probeSoon();
  }

  function clampFrame(shotId, frame) {
    const clean = Math.max(0, Math.trunc(Number(frame) || 0));
    const range = rangeOf(shotId);
    return range ? Math.min(range[1] - 1, Math.max(range[0], clean)) : clean;
  }

  shotSel.addEventListener('change', () => {
    const shotId = shotSel.value;
    // 帧号是整片的：换镜头就落到那个镜头的第一帧；不知道范围时帧号不动。
    reselect(shotId, rangeOf(shotId)?.[0] ?? controller.overlay.frame);
  });
  function applyFrame(frame) {
    const next = clampFrame(controller.overlay.shotId, frame);
    frameNo.value = pad4(next);
    if (next !== controller.overlay.frame) reselect(controller.overlay.shotId, next);
  }
  frameNo.addEventListener('change', () => applyFrame(/^\d+$/.test(frameNo.value.trim()) ? Number(frameNo.value) : controller.overlay.frame));
  frameNo.addEventListener('keydown', (ev) => {
    if (ev.key === 'ArrowUp' || ev.key === 'ArrowDown') {
      ev.preventDefault?.();
      applyFrame(controller.overlay.frame + (ev.key === 'ArrowUp' ? 1 : -1) * (ev.shiftKey ? 10 : 1));
    } else if (ev.key === 'Escape') {
      frameNo.value = pad4(controller.overlay.frame);
    }
  });
  frameNo.addEventListener('focus', () => frameNo.select?.());

  // —— 构图准星 ——
  const rectOf = () => crosshair.getBoundingClientRect?.() ?? { left: 0, top: 0, width: 320, height: 180 };
  const offsetOf = (ev) => {
    const rect = rectOf();
    return { rect, dx: (ev.clientX ?? 0) - (rect.left + rect.width / 2), dy: (ev.clientY ?? 0) - (rect.top + rect.height / 2) };
  };
  function aimAt(ev) {
    const { rect, dx, dy } = offsetOf(ev);
    undo = null;
    controller.applyCrosshairDrag({ dx, dy, width: rect.width, height: rect.height })
      ?.promise?.catch(noop);
    render();
  }
  crosshair.addEventListener('pointerenter', () => { if (!annotating) setFlag(crosshair, 'aiming', true); });
  crosshair.addEventListener('pointerleave', () => setFlag(crosshair, 'aiming', false));
  crosshair.addEventListener('pointermove', (ev) => {
    if (annotating) return;
    // 瞄准线直接跟手：只改 transform，不走过渡。
    const { dx, dy } = offsetOf(ev);
    if (aim.style) aim.style.transform = `rotate(${Math.atan2(dy, dx)}rad) scaleX(${Math.hypot(dx, dy)})`;
    if (ring.style) ring.style.transform = `translate(${dx}px, ${dy}px)`;
    if (dragging) aimAt(ev);
  });
  crosshair.addEventListener('pointerdown', (ev) => {
    if (annotating) return;
    dragging = true;
    crosshair.setPointerCapture?.(ev.pointerId);
  });
  const stopDrag = () => { dragging = false; };
  crosshair.addEventListener('pointerup', stopDrag);
  crosshair.addEventListener('pointercancel', stopDrag);
  crosshair.addEventListener('click', (ev) => {
    if (annotating) return;
    aimAt(ev);
    // 落点一圈扩散：这一下点在了哪。
    const { dx, dy } = offsetOf(ev);
    const at = `translate(${dx}px, ${dy}px)`;
    play(ping, [{ transform: `${at} scale(0.3)`, opacity: 0.9 }, { transform: `${at} scale(1)`, opacity: 0 }], { duration: T_MOMENT });
  });

  // —— 三个动作 ——
  probeBtn.addEventListener('click', () => {
    controller.dispatchProbe().catch(noop);
    render();
  });
  commitBtn.addEventListener('click', () => {
    if (committing) return;
    undo = null;
    const settled = opts.onCommitClick?.();
    if (typeof settled?.then !== 'function') return;
    committing = true;
    render();
    const done = () => { committing = false; render(); };
    settled.then(done, done);
  });
  discardBtn.addEventListener('click', () => {
    // 提交还在路上时不让放弃：这批改动马上就是已提交的了，放弃再恢复会把它们当成新改动再提交一遍。
    if (committing) return;
    const { overlay } = controller;
    if (overlay.ops.length > 0) {
      // 连改动的基准版本一起记下：恢复之后提交，仍然按当时的版本去对有没有撞上别的改动。
      undo = { shotId: overlay.shotId, baseRev: overlay.baseRev, ops: overlay.ops.map((op) => ({ ...op })) };
      controller.resetOverlay();
      // 放弃之后回到最新版本上：重新选一次同一帧，让改动的基准跟上，再把画面渲回没改的样子。
      reselect(overlay.shotId, overlay.frame);
    } else if (undo && undo.shotId === overlay.shotId) {
      overlay.ops = undo.ops;
      overlay.baseRev = undo.baseRev;
      undo = null;
      probeSoon();
    }
  });

  function buildForm(cards, shotId) {
    rows = [];
    const groups = cards.map((card, ci) => {
      const group = el('fieldset', 'wb-card-group');
      const legend = el('legend');
      legend.append(el('span', '', card.as), el('span', 'wb-card-use', card.use));
      group.append(legend);
      for (const [key, val] of Object.entries(card.params ?? {})) {
        const row = el('label', 'wb-param-row');
        const input = el('input', 'wb-input');
        const kind = typeof val === 'number' ? 'number' : (Array.isArray(val) ? 'array' : 'text');
        input.type = kind === 'number' ? 'number' : 'text';
        if (kind === 'number') input.step = 'any';
        const rec = { ci, key, input, row, path: normalizePath(`shots/${shotId}/cards/${card.as}/params/${key}`) };
        input.addEventListener('change', () => {
          // 换了镜头、表单重建之后，浏览器在旧输入框被拿掉时还会补发一次 change：那一行已经不在了，不能记到新镜头头上。
          if (controller.overlay.shotId !== shotId || !rows.includes(rec)) return;
          let parsed = input.value;
          if (kind === 'number') {
            parsed = Number(input.value);
            // 清空或填了不是数的东西：不当成 0 提交，退回原来的值。
            if (String(input.value).trim() === '' || !Number.isFinite(parsed)) { syncRow(rec, true); return; }
          } else if (kind === 'array') {
            // 数组参数（如相机卡二元数组）按 JSON 解析回数组，别把 "[1,2]" 当字符串存进 overlay。
            try { const p = JSON.parse(input.value); parsed = Array.isArray(p) ? p : input.value; }
            catch { parsed = input.value; }
          }
          undo = null;
          controller.setCardParam(card.as, key, parsed).catch(noop);
          render();
        });
        input.addEventListener('keydown', (ev) => { if (ev.key === 'Escape') syncRow(rec, true); });
        row.append(el('span', '', key), input);
        group.append(row);
        rows.push(rec);
      }
      return group;
    });
    setChildren(form, groups);
  }

  function syncRow(rec, force = false) {
    const pending = controller.overlay.ops.find((op) => normalizePath(op?.path) === rec.path);
    const base = cardsOf()[rec.ci]?.params?.[rec.key];
    const want = formatParam(pending ? pending.value : base);
    // 正在这个框里打字时不覆盖（否则字会被吃掉）；失焦或回车后以数据为准。
    if (rec.input.value !== want && (force || doc.activeElement !== rec.input)) rec.input.value = want;
    setFlag(rec.row, 'dirty', Boolean(pending));
  }

  function render() {
    const { overlay, stats } = controller;
    const cards = cardsOf();
    const last = stats.lastProbe;
    const data = last?.data;
    const url = data?.frameUrl ?? data?.preview?.frameUrl ?? data?.preview?.url ?? data?.preview?.dataUrl ?? null;
    // 只有镜头和帧都对得上的试渲结果才算这一帧的画面。
    const hasPic = Boolean(last?.ok && url)
      && (last.shotId == null || last.shotId === overlay.shotId)
      && (last.frame == null || last.frame === overlay.frame);
    const failed = last?.ok === false;
    const dirty = overlay.ops.length;

    if (hasPic && boundProbe !== last) {
      boundProbe = last;
      hasShown = true;
      img.alt = `probe ${last.shotId ?? overlay.shotId} f${last.frame ?? overlay.frame} rev=${last.rev}`;
      setAspect(Number(data?.preview?.width) / Number(data?.preview?.height));
      awaitingPaint = 'naturalWidth' in img;
      const giveUp = () => { if (boundProbe === last && awaitingPaint) paintDone(); };
      Promise.resolve(bindImg(img, url, last.rev)).then((bound) => { if (bound === null) giveUp(); }, giveUp);
    }
    const busy = isBusy();
    // 时间条正在拖或者放：一帧接一帧地换，旧画面一直垫到新的到，不压暗、不提示。
    const streaming = opts.streaming?.() === true;
    // 换了帧、新画面还在路上：旧画面先垫着，不闪黑；不在路上就不留过期的画面。
    const showImg = hasPic || (hasShown && (busy || streaming) && !failed);
    if (!showImg) { hasShown = false; boundProbe = null; awaitingPaint = false; }
    else if (!hasPic) boundProbe = null;
    if (failed) setText(errorBox, probeErrorText(last));
    trackWorking(Boolean(stats.probing || awaitingPaint));
    // 提示「试渲中」：渲得慢了才提示；画框里什么都没有时立刻提示（免得像没反应）。画框里摆着上一次的报错时不算空，重试得快就不闪这一下。
    const notice = busy && !streaming && (slow || (!showImg && !failed));

    lastFailed = failed;
    setFlag(view, 'busy', notice);
    setFlag(view, 'error', failed);
    setFlag(view, 'aimable', !annotating && Boolean(findCrosshairCard(cards)));
    if (annBtn) {
      annBtn.setAttribute('aria-pressed', String(annotating));
      annBtn.title = annotating ? '标记模式：点击标点或拖框；按 M 切回构图准星' : '准星构图模式：点击或拖拽调镜头；按 M 切回标记';
    }

    // 左上：镜头 · 帧号
    const shots = typeof opts.shots === 'function' ? opts.shots() : [];
    const nextShotsSig = shots.join('\n');
    if (nextShotsSig !== shotsSig) {
      shotsSig = nextShotsSig;
      shotSel.textContent = '';
      for (const id of shots) {
        const opt = el('option', '', id);
        opt.value = id;
        shotSel.append(opt);
      }
    }
    const pickable = shots.length > 1 && shots.includes(overlay.shotId);
    if (pickable && shotSel.value !== overlay.shotId) shotSel.value = overlay.shotId;
    setText(shotText, overlay.shotId);
    if (doc.activeElement !== frameNo) frameNo.value = pad4(overlay.frame);
    const range = rangeOf(overlay.shotId);
    if (range) setText(frameEnd, `/ ${pad4(range[1] - 1)}`);
    setChildren(atShot, [pickable ? shotSel : shotText, sep, frameNo, ...(range ? [frameEnd] : []), ...(annBtn ? [annBtn] : [])]);

    // 右上：有没提交的改动时，说清是在哪个版本上改了几处（没改动时就是顶栏那个版本，不重复写）。
    // 别人改出了新版本、这张画面还是旧版本渲的：说出来，免得把旧画面当成现在的。
    const picRev = hasPic ? Number(data?.rev ?? last.rev) : Number.NaN;
    const behind = dirty === 0 && picRev < Number(opts.rev?.());
    setText(atRev, dirty > 0 ? `在版本 ${overlay.baseRev} 上改了 ${dirty} 处` : (behind ? `画面还是版本 ${picRev} 的，点“试渲”更新` : ''));

    // 右下：现在怎样
    let dot = '';
    let stateLine = '';
    if (notice) { dot = 'busy'; stateLine = '试渲中'; }
    else if (failed) { dot = 'bad'; stateLine = '试渲失败'; }
    else if (hasPic) {
      const preview = data?.preview;
      const wallMs = Number(data?.receipt?.timingMs?.wallTotalMs);
      if (preview?.flat) { dot = 'warn'; stateLine = '整张一个颜色'; }
      else {
        stateLine = [
          preview?.width > 0 && preview?.height > 0 ? `${preview.width}×${preview.height}` : '',
          wallMs > 0 ? `${(wallMs / 1000).toFixed(2)} 秒` : '',
        ].filter(Boolean).join(' · ');
      }
    }
    if (dot) stateDot.dataset.s = dot;
    setText(stateText, stateLine);
    setChildren(atState, stateLine ? (dot ? [stateDot, stateText] : [stateText]) : []);

    setChildren(view, [
      ...(showImg ? [img] : []), veil, ...(failed ? [errorBox] : []), crosshair,
      ...(annOverlay ? [annOverlay.el] : []), scan, atShot, atRev, atAct, atState,
    ]);
    annOverlay?.render();

    // 参数：镜头或卡片换了才重建，否则只更新值和「改过」的短线
    const sig = `${overlay.shotId}\n${cards.map((card) => `${card.as}\t${card.use}\t${Object.entries(card.params ?? {}).map(([k, v]) => `${k}:${Array.isArray(v) ? 'array' : typeof v}`).join(',')}`).join('\n')}`;
    if (sig !== formSig) {
      formSig = sig;
      buildForm(cards, overlay.shotId);
    }
    for (const rec of rows) syncRow(rec);

    // 提交和放弃：有参数可改、或者有改动在手上时才出现
    if (undo && undo.shotId !== overlay.shotId) undo = null;
    const canUndo = dirty === 0 && undo != null;
    const editable = cards.length > 0 || dirty > 0 || canUndo;
    setText(commitBtn, committing ? '提交中' : (dirty > 0 ? `提交 ${dirty} 处` : '提交'));
    commitBtn.disabled = dirty === 0 || committing;
    setText(discardBtn, canUndo ? '恢复改动' : '放弃');
    discardBtn.disabled = committing || (dirty === 0 && !canUndo);

    const trouble = commitErrorText(stats);
    if (trouble) setText(conflictBox, trouble);
    setChildren(under, [...(cards.length > 0 ? [form] : []), ...(editable ? [actions] : []), ...(trouble ? [conflictBox] : [])]);
  }

  render();
  return {
    render,
    refit: fitWidth,
    get annotating() { return annotating; },
    setAnnotating,
    highlightAnnotation(id) { annOverlay?.highlight(id); },
    dispose() { resizeWatch?.disconnect(); trackWorking(false); annOverlay?.dispose(); },
  };
}
