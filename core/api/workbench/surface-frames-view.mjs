// 北冥引擎 · 工作台「已经出的帧」一块的页面部分：审批、画面、片条、转台（状态与数据在 surface-frames.mjs）。
// SPDX-License-Identifier: MIT

import { T_MOMENT, elFactory, pad4, play, setChildren, setFlag, setText } from './dom.mjs';
import {
  FRAME_LANES, TURNTABLE_VIEWS, buildBboxSvgElement, finiteOr, isValidChannel, resolveCompareEntry, resolveFrameUrl,
} from './surface-frames.mjs';
import { mountAnnotationOverlay } from './overlay-annotate.mjs';

const APPROVAL_TEXT = Object.freeze({ spend: '要花钱', look: '定画风', animatic: '定动态分镜', final: '定成片' });
// 通道的名字说给人听；认不得的（自定义通道）照原样显示。
const CHANNEL_TEXT = Object.freeze({ beauty: '成片', ink: '线稿', normal: '法线', id: '分区', depth: '深度', luma: '亮度', bbox2d: '物体框' });
const VIEW_TEXT = Object.freeze({ front: '正', back: '背', left: '左', right: '右', top: '顶', iso: '斜' });

// 这一帧实际带了哪些通道：没带的不列出来（选了也只会看到成片画面）。
function channelsOf(entry) {
  const list = [];
  for (const [name, value] of Object.entries(entry?.passes ?? {})) {
    if (name === 'aov' && value && typeof value === 'object') list.push(...Object.keys(value).map((k) => `aov:${k}`));
    else if (value && isValidChannel(name)) list.push(name);
  }
  if (entry?.bboxes?.length && !list.includes('bbox2d')) list.push('bbox2d');
  return list;
}

/**
 * 把「已经出的帧」一块挂进容器（零框架）。骨架只建一次，之后 render 只改变了的地方：
 * 帧一张张到的时候画面不闪、卷帘拖着不断、签名框不丢焦点也不打断输入法。
 */
export function mountFramesSurface(rootEl, state, handlers = {}) {
  const doc = rootEl?.ownerDocument ?? globalThis.document;
  if (!rootEl || !doc) return { render() {}, highlightAnnotation() {}, dispose() {} };
  const bindImg = typeof handlers.bindImage === 'function'
    ? handlers.bindImage
    : (img, url) => { img.src = url; };
  const signerDrafts = new Map();
  const el = elFactory(doc);
  const button = (className, text) => {
    const node = el('button', className, text);
    node.type = 'button';
    return node;
  };

  // —— 待批的事：横在最上面 ——
  const approvalsBox = el('div', 'wb-approvals');
  const approvalRows = new Map(); // approvalId → 这一行的节点们
  const leavingRows = new Set();  // 已经处理完、收起动效还没走完的行
  const approvalFails = new Map();
  const approvalBusy = new Map();  // 审批号 → 还在路上的请求数

  // —— 画面 ——
  const stage = el('div', 'wb-stage');
  const view = el('div', 'wb-view');
  const imgMain = el('img', 'wb-stage-img');
  const compareBox = el('div', 'wb-stage-compare');
  const imgBase = el('img', 'wb-stage-img wb-stage-img-base');
  const imgWipe = el('img', 'wb-stage-img wb-stage-img-wipe');
  const wipeLine = el('i', 'wb-wipe-line');
  compareBox.append(imgBase, imgWipe, wipeLine);
  const bboxBox = el('div', 'wb-bbox');
  const veil = el('i', 'wb-veil');
  const atFrame = el('div', 'wb-at wb-at-tl');
  const frameText = el('b');
  atFrame.append(frameText);
  const atRev = el('div', 'wb-at wb-at-tr');
  // 左下：怎么看这张画面。没有可比的旧版本就没有卷帘，没有差异图就没有那个开关。
  const atLook = el('div', 'wb-at wb-at-bl');
  const chSelect = el('select', 'wb-ch');
  chSelect.setAttribute('aria-label', '通道');
  const wipe = el('input', 'wb-wipe');
  wipe.type = 'range';
  wipe.min = '0';
  wipe.max = '100';
  wipe.setAttribute('aria-label', '新旧版本卷帘');
  const flipBtn = button('wb-tog', '差异图');
  const atNote = el('div', 'wb-at wb-at-br');
  stage.append(view);

  // —— 画面正下方：片条和道具转台 ——
  const under = el('div', 'wb-under');
  const lanesBox = el('div', 'wb-lanes');
  const laneNodes = new Map();
  const ttBox = el('div', 'wb-tt');
  const ttRows = new Map();

  rootEl.textContent = '';
  rootEl.append(approvalsBox, stage, under);

  let wasEmpty = true;
  let isComparing = false;
  let currentEntry = null;
  const setAspect = (ratio) => {
    if (Number.isFinite(ratio) && ratio > 0) view.style?.setProperty?.('--ar', String(Number(ratio.toFixed(4))));
  };
  setAspect(Number(handlers.aspect));
  const annOverlay = handlers.reviewState ? mountAnnotationOverlay(view, () => (isComparing ? imgWipe : imgMain), {
    reviewState: handlers.reviewState,
    getContext: () => ({
      shotId: currentEntry?.shotId ?? state.selectedShotId ?? '',
      frame: currentEntry?.frame ?? state.selectedFrame ?? 0,
      rev: currentEntry?.rev ?? state.rev,
    }),
    isEnabled: () => true,
    onCreated: handlers.onAnnotationCreated,
    onSelected: handlers.onAnnotationSelected,
  }) : null;
  const boundKeys = new Map();
  function bind(img, src, rev, alt) {
    if (img.alt !== alt) img.alt = alt;
    const key = `${src}\n${rev ?? ''}`;
    if (boundKeys.get(img) === key) return;
    boundKeys.set(img, key);
    bindImg(img, src, rev);
  }
  // 新画面解码完：从压暗回到正常亮度，并同步批注叠层内容框。
  const settle = (ev) => {
    const pic = ev?.target;
    if (pic?.naturalWidth > 0 && pic?.naturalHeight > 0) setAspect(pic.naturalWidth / pic.naturalHeight);
    play(veil, [{ opacity: 0.4 }, { opacity: 0 }]);
    annOverlay?.render();
  };
  imgMain.addEventListener('load', settle);
  imgWipe.addEventListener('load', settle);

  chSelect.addEventListener('change', () => {
    if (!isValidChannel(chSelect.value)) return;
    state.activeChannel = chSelect.value;
    handlers.onChannelChange?.(chSelect.value);
    render();
  });
  wipe.addEventListener('input', () => {
    state.wipePercent = Number(wipe.value);
    render();
  });
  flipBtn.addEventListener('click', () => {
    state.hdrFlipEnabled = !state.hdrFlipEnabled;
    render();
  });

  function selectFrame(shotId, frame) {
    // 外面可以拦下这一次（手上有没提交的改动、人不想换镜头）：拦下就什么都不动，选中的帧和高亮留在原处。
    if (handlers.onSelectFrame?.({ shotId, frame }) === false) return;
    state.selectedShotId = shotId;
    state.selectedFrame = frame;
    state.hasSelectedFrame = true;
    render();
  }

  function keyed(map, used, key, make) {
    let node = map.get(key);
    if (!node) {
      node = make();
      map.set(key, node);
    }
    used.add(key);
    return node;
  }

  function renderLanes() {
    const used = new Set();
    const cells = [];
    for (const lane of FRAME_LANES) {
      const items = state.lanes[lane.id];
      if (!items || items.length === 0) continue; // 空的一行不留行头
      const head = keyed(laneNodes, used, `${lane.id}\thead`, () => el('span', 'wb-lane-head', lane.label));
      const strip = keyed(laneNodes, used, `${lane.id}\tstrip`, () => el('div', 'wb-strip'));
      const row = [];
      let lastShot = null;
      for (const item of items) {
        if (item.shotId !== lastShot) {
          lastShot = item.shotId;
          row.push(keyed(laneNodes, used, `${lane.id}\ttag\t${item.shotId}`, () => el('span', 'wb-shot-tag', item.shotId)));
        }
        const { shotId, frame } = item;
        const btn = keyed(laneNodes, used, `${lane.id}\t${item.key}`, () => {
          const node = button('wb-thumb');
          node.addEventListener('click', () => selectFrame(shotId, frame));
          return node;
        });
        const label = item.deltaE00 != null ? `${pad4(frame)}\t色差 ${item.deltaE00.toFixed(1)}` : pad4(frame);
        if (btn.dataset.label !== label) {
          btn.dataset.label = label;
          btn.textContent = pad4(frame);
          if (item.deltaE00 != null) btn.append(el('small', '', `色差 ${item.deltaE00.toFixed(1)}`));
        }
        const active = shotId === state.selectedShotId && frame === state.selectedFrame;
        const wasActive = btn.className === 'wb-thumb wb-thumb-active';
        if (active !== wasActive) {
          btn.className = active ? 'wb-thumb wb-thumb-active' : 'wb-thumb';
          // 选中的那根短线从中间向两边长出。
          if (active) play(btn, [{ transform: 'scaleX(0)' }, { transform: 'scaleX(1)' }], { pseudoElement: '::after' });
        }
        row.push(btn);
      }
      setChildren(strip, row);
      cells.push(head, strip);
    }
    for (const key of [...laneNodes.keys()]) if (!used.has(key)) laneNodes.delete(key);
    setChildren(lanesBox, cells);
    return cells.length > 0;
  }

  function renderTurntables() {
    const rowsOut = [];
    for (const asset of state.turntables.values()) {
      let rec = ttRows.get(asset.assetRef);
      if (!rec) {
        const row = el('div', 'wb-tt-row');
        const label = el('div', 'wb-tt-label');
        const note = el('span', 'wb-tt-note');
        const dot = el('i', 'wb-dot');
        dot.dataset.s = 'warn';
        const views = el('div', 'wb-tt-views');
        const buttons = TURNTABLE_VIEWS.map((viewName) => {
          const btn = button('wb-thumb wb-tt-view', VIEW_TEXT[viewName]);
          btn.dataset.view = viewName;
          btn.addEventListener('click', () => { rec.asset.activeView = viewName; render(); });
          views.append(btn);
          return btn;
        });
        rec = { row, label, name: el('span', '', asset.assetRef), note, dot, views, buttons, img: el('img', 'wb-tt-img'), asset };
        ttRows.set(asset.assetRef, rec);
      }
      rec.asset = asset;
      const activeView = TURNTABLE_VIEWS.includes(asset.activeView) ? asset.activeView : TURNTABLE_VIEWS[0];
      setText(rec.note, [asset.manifoldOk ? '' : '有破面', typeof asset.projQaScore === 'number' ? `贴图评分 ${asset.projQaScore.toFixed(2)}` : ''].filter(Boolean).join(' · '));
      setChildren(rec.label, [...(asset.manifoldOk ? [] : [rec.dot]), rec.name, rec.note]);
      for (const btn of rec.buttons) {
        const on = btn.dataset.view === activeView;
        btn.className = on ? 'wb-thumb wb-tt-view wb-thumb-active' : 'wb-thumb wb-tt-view';
      }
      const viewUrl = asset.views?.[activeView] ?? null;
      if (viewUrl) bind(rec.img, viewUrl, undefined, `${asset.assetRef}，${VIEW_TEXT[activeView]}视角`);
      setChildren(rec.row, [rec.label, rec.views, ...(viewUrl ? [rec.img] : [])]);
      rowsOut.push(rec.row);
    }
    for (const key of [...ttRows.keys()]) if (!state.turntables.has(key)) ttRows.delete(key);
    setChildren(ttBox, rowsOut);
    return rowsOut.length > 0;
  }

  function approvalRec(ap) {
    const row = el('div', 'wb-approval');
    const what = el('div', 'wb-approval-what');
    const title = el('b');
    const note = el('span');
    const fail = el('span', 'wb-approval-fail');
    const signerInput = el('input', 'wb-input');
    signerInput.placeholder = '签名后才能批准或驳回';
    signerInput.autocomplete = 'off';
    signerInput.setAttribute('aria-label', '签名');
    if (signerInput.dataset) signerInput.dataset.approvalId = ap.approvalId;
    const approveBtn = button('wb-btn wb-btn-primary', '批准');
    approveBtn.dataset.decision = 'approve';
    const rejectBtn = button('wb-btn wb-btn-quiet', '驳回');
    rejectBtn.dataset.decision = 'reject';
    const rec = { ap, row, what, title, note, fail, signerInput, approveBtn, rejectBtn };
    // 签了名按钮才亮：这是要花钱、要定稿的事，不能空着名字点过去。
    const syncButtons = () => {
      const unsigned = signerInput.value.trim() === '';
      approveBtn.disabled = unsigned;
      rejectBtn.disabled = unsigned;
    };
    rec.syncButtons = syncButtons;
    // EXP-PR205-P2-1：每次 input 事件登记一个新的不可变草稿对象（渲染本身绝不写 map，
    // 否则在途草稿会被重渲覆盖成新对象身份）；提交时捕获的快照与结算时 map 里的当前
    // 对象做身份比较，请求发出后的新编辑（哪怕逐字相同的新对象）绝不被旧请求的成功结算误清。
    signerInput.addEventListener('input', () => {
      signerDrafts.set(ap.approvalId, { text: signerInput.value });
      syncButtons();
    });
    const submit = (decision) => () => {
      const current = rec.ap;
      const signedBy = signerInput.value.trim();
      const submittedDraft = signerDrafts.get(current.approvalId) ?? { text: signerInput.value };
      approvalFails.delete(current.approvalId);
      // 发出去到有结果之间说一声，免得像没点上（再点一次仍然会再发一次，这是有意留的重试口）。
      approvalBusy.set(current.approvalId, (approvalBusy.get(current.approvalId) ?? 0) + 1);
      const settle = () => {
        const left = (approvalBusy.get(current.approvalId) ?? 1) - 1;
        if (left > 0) approvalBusy.set(current.approvalId, left); else approvalBusy.delete(current.approvalId);
        render();
      };
      render();
      const submitted = handlers.onSubmitApproval?.({ filmId: state.filmId, approvalId: current.approvalId, decision, kind: current.kind, signedBy, estCostUsd: current.estCostUsd });
      // EXP-PR205-P2-1：按真实结算结果决定草稿去留——只有 ok===true 且草稿仍是本次提交
      // 的那一份（对象身份一致）才清；失败 / 在途 / handler 未回传结果（undefined）
      // 一律保留签名人，重渲后可直接重试。
      Promise.resolve(submitted).then((res) => {
        if (res?.ok === true && signedBy && signerDrafts.get(current.approvalId) === submittedDraft) signerDrafts.delete(current.approvalId);
        if (res?.ok === false) {
          // 没批成要说出来，原文照给；名字留着，改完直接再点。
          const reason = res.data?.error?.message ?? res.error ?? '';
          approvalFails.set(current.approvalId, `${decision === 'approve' ? '批准' : '驳回'}没成功：${res.status || '没连上后台服务'}${reason ? ` ${reason}` : ''}`);
        }
      }, () => { /* 结算异常时保留草稿供重试 */ }).then(settle);
    };
    approveBtn.addEventListener('click', submit('approve'));
    rejectBtn.addEventListener('click', submit('reject'));
    what.append(title, note);
    row.append(what, fail, signerInput, approveBtn, rejectBtn);
    return rec;
  }

  function renderApprovals() {
    const fresh = [];
    for (const ap of state.pendingApprovals.values()) {
      let rec = approvalRows.get(ap.approvalId);
      if (!rec) {
        rec = approvalRec(ap);
        approvalRows.set(ap.approvalId, rec);
        fresh.push(rec);
      }
      rec.ap = ap;
      const cost = ap.estCostUsd > 0 ? `$${ap.estCostUsd.toFixed(2)}` : '';
      setText(rec.title, ap.kind === 'spend' ? (cost ? `预计要花 ${cost}` : '要花钱') : [APPROVAL_TEXT[ap.kind], cost].filter(Boolean).join(' · '));
      setText(rec.note, [ap.reason, ap.approvalId].filter(Boolean).join(' · '));
      const busy = approvalBusy.has(ap.approvalId);
      setFlag(rec.fail, 'busy', busy);
      setText(rec.fail, busy ? '提交中' : (approvalFails.get(ap.approvalId) ?? ''));
      const draft = signerDrafts.get(ap.approvalId);
      const want = typeof draft === 'string' ? draft : draft?.text ?? '';
      if (rec.signerInput.value !== want) rec.signerInput.value = want;
      rec.syncButtons();
    }
    // 处理完的行：收起来再拿走（测试桩和「减少动态效果」下直接拿走）。
    for (const [id, rec] of [...approvalRows]) {
      if (state.pendingApprovals.has(id)) continue;
      approvalRows.delete(id);
      approvalFails.delete(id);
      const height = rec.row.offsetHeight;
      const anim = height > 0 ? play(rec.row, [{ height: `${height}px`, opacity: 1 }, { height: '0px', opacity: 0 }]) : null;
      if (!anim) continue;
      rec.row.inert = true;
      leavingRows.add(rec.row);
      const gone = () => { leavingRows.delete(rec.row); render(); };
      anim.finished.then(gone, gone);
    }
    setChildren(approvalsBox, [...leavingRows, ...[...approvalRows.values()].map((rec) => rec.row)]);
    for (const rec of fresh) {
      const height = rec.row.offsetHeight;
      if (height > 0) play(rec.row, [{ height: '0px', opacity: 0 }, { height: `${height}px`, opacity: 1 }]);
    }
  }

  function render() {
    renderApprovals();

    const activeEntry = state.framesByKey.get(`${state.selectedShotId}:${state.selectedFrame}`) ?? null;
    const compareEntry = resolveCompareEntry(state, activeEntry);
    const urlA = resolveFrameUrl(activeEntry, state.activeChannel);
    const urlB = resolveFrameUrl(compareEntry, state.activeChannel);
    const wipePct = Math.max(0, Math.min(100, Math.round(finiteOr(state.wipePercent, 50))));
    const comparing = Boolean(urlA && compareEntry && urlB);
    isComparing = comparing;
    currentEntry = activeEntry;
    const hasFlip = Boolean(activeEntry?.hdrFlipUrl || compareEntry?.hdrFlipUrl);
    const where = activeEntry ? `${activeEntry.shotId} 第 ${activeEntry.frame} 帧` : '';

    // bbox2d 叠放在画面之上：图片与叠层共用一个定位框。
    const showBbox = state.activeChannel === 'bbox2d' && activeEntry?.bboxes?.length > 0;
    if (showBbox) {
      const bboxKey = `${activeEntry.key}\n${activeEntry.rev}`;
      if (bboxBox.dataset.key !== bboxKey) {
        bboxBox.dataset.key = bboxKey;
        bboxBox.textContent = '';
        bboxBox.append(buildBboxSvgElement(doc, activeEntry.bboxes));
      }
    }

    if (urlA) {
      const srcA = state.hdrFlipEnabled && activeEntry?.hdrFlipUrl ? activeEntry.hdrFlipUrl : urlA;
      if (comparing) {
        const srcB = state.hdrFlipEnabled && compareEntry?.hdrFlipUrl ? compareEntry.hdrFlipUrl : urlB;
        bind(imgBase, srcB, compareEntry.rev, `${where}，版本 ${compareEntry.rev}`);
        bind(imgWipe, srcA, activeEntry?.rev, `${where}，版本 ${activeEntry.rev}`);
        // 卷帘直接跟手：只改裁切和分界线的位置，不走过渡。
        if (imgWipe.style) imgWipe.style.clipPath = `inset(0 ${100 - wipePct}% 0 0)`;
        imgWipe.setAttribute?.('data-wipe-percent', String(wipePct));
        if (wipeLine.style) wipeLine.style.left = `${wipePct}%`;
      } else {
        bind(imgMain, srcA, activeEntry?.rev, `${where}，版本 ${activeEntry.rev}`);
      }
    }

    // 四角
    setText(frameText, activeEntry
      ? `${activeEntry.shotId} · ${pad4(activeEntry.frame)}`
      : (state.selectedShotId != null ? `${state.selectedShotId} · ${pad4(state.selectedFrame)}` : ''));
    setText(atRev, activeEntry ? (compareEntry ? `左 版本 ${activeEntry.rev} · 右 版本 ${compareEntry.rev}` : `版本 ${activeEntry.rev}`) : '');
    const channels = channelsOf(activeEntry);
    if (!channels.includes(state.activeChannel)) channels.push(state.activeChannel);
    const chSig = channels.join('\n');
    if (chSelect.dataset.sig !== chSig) {
      chSelect.dataset.sig = chSig;
      chSelect.textContent = '';
      for (const ch of channels) {
        const opt = el('option', '', CHANNEL_TEXT[ch] ?? ch.replace(/^aov:/, ''));
        opt.value = ch;
        chSelect.append(opt);
      }
    }
    if (chSelect.value !== state.activeChannel) chSelect.value = state.activeChannel;
    if (doc.activeElement !== wipe && wipe.value !== String(wipePct)) wipe.value = String(wipePct);
    flipBtn.setAttribute('aria-pressed', String(Boolean(state.hdrFlipEnabled)));
    setChildren(atLook, [...(channels.length > 1 ? [chSelect] : []), ...(comparing ? [wipe] : []), ...(hasFlip ? [flipBtn] : [])]);
    setText(atNote, activeEntry
      ? [activeEntry.deltaE00 != null ? `色差 ${activeEntry.deltaE00.toFixed(1)}` : '', showBbox ? `${activeEntry.bboxes.length} 个框` : ''].filter(Boolean).join(' · ')
      : (state.framesByKey.size > 0 ? '这一帧还没出' : ''));

    setChildren(view, [
      ...(urlA ? [comparing ? compareBox : imgMain] : []), ...(showBbox ? [bboxBox] : []), veil,
      ...(annOverlay ? [annOverlay.el] : []), atFrame, atRev, atLook, atNote,
    ]);
    annOverlay?.render();

    const hasLanes = renderLanes();
    const hasTurntables = renderTurntables();
    setChildren(under, [...(hasLanes ? [lanesBox] : []), ...(hasTurntables ? [ttBox] : [])]);
    // 一帧都没有、也没有道具：这一块不占地方（待批的事照常横在最上）。
    const empty = state.framesByKey.size === 0 && state.turntables.size === 0;
    setFlag(rootEl, 'empty', empty);
    // 第一帧到了，这一块才出现：淡进来（旁边试渲画面让位的滑动由 app 那边做）。
    if (wasEmpty && !empty) for (const node of [stage, under]) play(node, [{ opacity: 0 }, { opacity: 1 }], { duration: T_MOMENT });
    wasEmpty = empty;
  }

  render();
  return {
    render,
    highlightAnnotation(id) { annOverlay?.highlight(id); },
    dispose() { annOverlay?.dispose(); },
  };
}
