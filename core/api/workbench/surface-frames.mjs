// 北冥引擎 · Workbench Surface 1：4 泳道渐进参考胶片条、A/B 卷帘、HDR-FLIP、多通道、6 视角转台与 D08/D11 人类审批弹窗。
// SPDX-License-Identifier: MIT

export const FRAME_LANES = Object.freeze([
  { id: 'shot', label: 'Shot Head / Mid / Tail' },
  { id: 'cut', label: 'Cut Seams (c-3..c+2 + ΔE00)' },
  { id: 'beat', label: 'Beat / Onset' },
  { id: 'energy', label: 'Energy Peaks' },
]);

export const DEBUG_CHANNELS = Object.freeze(
  Array.from({ length: 16 }, (_, idx) => `debug:${idx}`),
);

export const STANDARD_CHANNELS = Object.freeze([
  'beauty',
  'ink',
  'normal',
  'id',
  'depth',
  'luma',
  'bbox2d',
  ...DEBUG_CHANNELS,
]);

export const TURNTABLE_VIEWS = Object.freeze(['front', 'back', 'left', 'right', 'top', 'iso']);
export const APPROVAL_KINDS = Object.freeze(['spend', 'look', 'animatic', 'final']);

const AOV_CHANNEL_RE = /^aov:[a-zA-Z0-9._-]+$/;

/**
 * Validate supported channel identifiers: beauty|ink|normal|id|depth|luma|bbox2d|debug:0..15|aov:*.
 * @param {string} channel
 * @returns {boolean}
 */
export function isValidChannel(channel) {
  return STANDARD_CHANNELS.includes(channel) || AOV_CHANNEL_RE.test(String(channel ?? ''));
}

function escapeXml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function mapAnchorKindsToLanes(anchorKinds = []) {
  const lanes = new Set();
  for (const raw of Array.isArray(anchorKinds) ? anchorKinds : []) {
    const k = String(raw).toLowerCase();
    if (k.startsWith('shot') || k === 'head' || k === 'mid' || k === 'tail') lanes.add('shot');
    else if (k.startsWith('cut') || k === 'seam') lanes.add('cut');
    else if (k.startsWith('beat') || k.startsWith('onset')) lanes.add('beat');
    else if (k.startsWith('energy') || k.startsWith('peak')) lanes.add('energy');
  }
  if (lanes.size === 0) lanes.add('shot');
  return [...lanes];
}

/**
 * Create pure in-memory Surface 1 state.
 */
export function createFramesState({ filmId = '', rev = 1, compareRev = null } = {}) {
  return {
    filmId,
    rev,
    compareRev,
    wipePercent: 50,
    hdrFlipEnabled: false,
    activeChannel: 'beauty',
    availableAovs: [],
    selectedShotId: null,
    selectedFrame: 0,
    hasSelectedFrame: false,
    lanes: { shot: [], cut: [], beat: [], energy: [] },
    framesByKey: new Map(),
    framesByRev: new Map(),
    turntables: new Map(),
    pendingApprovals: new Map(),
    resolvedApprovals: [],
  };
}

/**
 * Ingest a `frame.ready` SSE payload into Surface 1 progressive 4-lane filmstrip.
 */
export function ingestFrameReady(state, payload = {}) {
  const shotId = String(payload.shotId ?? 's01');
  const frame = Math.max(0, Math.trunc(Number(payload.frame) || 0));
  const rev = Number.isInteger(payload.rev) ? payload.rev : state.rev;
  const key = `${shotId}:${frame}`;
  const passes = { ...(payload.passes ?? {}) };
  for (const ch of Object.keys(passes)) {
    if (AOV_CHANNEL_RE.test(ch) && !state.availableAovs.includes(ch)) {
      state.availableAovs.push(ch);
    }
  }
  const entry = {
    key,
    jobId: payload.jobId ?? null,
    shotId,
    frame,
    rev,
    anchorKinds: Array.isArray(payload.anchorKinds) ? [...payload.anchorKinds] : ['shot-mid'],
    deltaE00: typeof payload.deltaE00 === 'number' ? payload.deltaE00 : null,
    hdrFlipUrl: payload.hdrFlipUrl ?? passes.hdrFlip ?? null,
    passes,
    bboxes: Array.isArray(payload.bboxes) ? payload.bboxes : [],
    metaUrl: payload.metaUrl ?? null,
    receiptRef: payload.receiptRef ?? null,
  };
  state.framesByKey.set(key, entry);
  if (!(state.framesByRev instanceof Map)) state.framesByRev = new Map();
  let revMap = state.framesByRev.get(key);
  if (!revMap) {
    revMap = new Map();
    state.framesByRev.set(key, revMap);
  }
  revMap.set(rev, entry);
  const nextLanes = new Set(mapAnchorKindsToLanes(entry.anchorKinds));
  for (const laneId of Object.keys(state.lanes)) {
    const list = state.lanes[laneId];
    const idx = list.findIndex((item) => item.key === key);
    if (nextLanes.has(laneId)) {
      if (idx >= 0) list[idx] = entry;
      else list.push(entry);
      list.sort((a, b) => a.frame - b.frame || a.shotId.localeCompare(b.shotId));
    } else if (idx >= 0) {
      list.splice(idx, 1);
    }
  }
  if (state.selectedShotId == null) {
    state.selectedShotId = shotId;
    state.selectedFrame = frame;
    state.hasSelectedFrame = true;
  } else if (state.selectedShotId === shotId && !state.hasSelectedFrame) {
    state.selectedFrame = frame;
    state.hasSelectedFrame = true;
  }
  return entry;
}

/**
 * Ingest an `asset.fab.ready` payload for the 6-view 3D turntable strip.
 */
export function ingestAssetTurntable(state, payload = {}) {
  const assetRef = String(payload.assetRef ?? '');
  if (!assetRef) return null;
  const views = {};
  for (const view of TURNTABLE_VIEWS) {
    views[view] = payload.views?.[view]
      ?? (payload.turntableUrl ? `${payload.turntableUrl}?view=${view}` : null);
  }
  const record = {
    assetRef,
    geometryHash: payload.geometryHash ?? null,
    turntableUrl: payload.turntableUrl ?? null,
    views,
    manifoldOk: Boolean(payload.manifoldOk),
    projQaScore: typeof payload.projQaScore === 'number' ? payload.projQaScore : null,
    pinNotes: Array.isArray(payload.pinNotes) ? [...payload.pinNotes] : [],
  };
  state.turntables.set(assetRef, record);
  return record;
}

/**
 * Ingest `approval.requested` or `approval.resolved` into Human-Only approval modal state.
 */
export function ingestApprovalEvent(state, type, payload = {}) {
  const approvalId = String(payload.approvalId ?? '');
  if (!approvalId) return null;
  const record = {
    approvalId,
    kind: APPROVAL_KINDS.includes(payload.kind) ? payload.kind : 'spend',
    estCostUsd: Number(payload.estCostUsd) || 0,
    status: payload.status ?? (type === 'approval.resolved' ? 'approved' : 'pending'),
    signedBy: payload.signedBy ?? null,
    reason: payload.reason ?? '',
  };
  if (type === 'approval.requested') {
    state.pendingApprovals.set(approvalId, record);
  } else if (type === 'approval.resolved') {
    state.pendingApprovals.delete(approvalId);
    state.resolvedApprovals.push(record);
  }
  return record;
}

/**
 * Resolve frame image URL for the requested channel.
 */
export function resolveFrameUrl(frameEntry, channel = 'beauty') {
  if (!frameEntry || !frameEntry.passes) return null;
  if (frameEntry.passes[channel]) return frameEntry.passes[channel];
  if (channel.startsWith('aov:')) {
    const aovName = channel.slice(4);
    if (frameEntry.passes.aov?.[aovName]) return frameEntry.passes.aov[aovName];
  }
  return frameEntry.passes.beauty ?? null;
}

const finiteOr = (value, fallback) => {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
};

function sanitizeBboxItems(entities = []) {
  const out = [];
  for (const item of Array.isArray(entities) ? entities : []) {
    if (!item || !Array.isArray(item.bbox) || item.bbox.length < 4) continue;
    const coords = item.bbox.slice(0, 4).map(Number);
    if (!coords.every(Number.isFinite)) continue;
    const [x, y, rawW, rawH] = coords;
    const label = String(item.label ?? item.id ?? 'entity');
    out.push({ id: String(item.id ?? label), label, x, y, bw: Math.max(0, rawW), bh: Math.max(0, rawH) });
  }
  return out;
}

/**
 * Generate pure SVG markup for the `bbox2d` inspection overlay.
 */
export function buildBboxSvgMarkup(entities = [], width = 1280, height = 720) {
  const w = Math.max(1, Math.round(finiteOr(width, 1280)));
  const h = Math.max(1, Math.round(finiteOr(height, 720)));
  const rects = sanitizeBboxItems(entities).map((item) => (
    `<g data-id="${escapeXml(item.id)}">`
    + `<rect x="${item.x}" y="${item.y}" width="${item.bw}" height="${item.bh}" fill="none" stroke="#4fd1c5" stroke-width="2" />`
    + `<text x="${item.x + 4}" y="${Math.max(14, item.y - 4)}" fill="#4fd1c5" font-size="12">${escapeXml(item.label)}</text>`
    + '</g>'
  ));
  return `<svg viewBox="0 0 ${w} ${h}" xmlns="http://www.w3.org/2000/svg">${rects.join('')}</svg>`;
}

const SVG_NS = 'http://www.w3.org/2000/svg';

function buildBboxSvgElement(doc, entities = [], width = 1280, height = 720) {
  const w = Math.max(1, Math.round(finiteOr(width, 1280)));
  const h = Math.max(1, Math.round(finiteOr(height, 720)));
  const mk = (tag, attrs = {}) => {
    const node = typeof doc.createElementNS === 'function' ? doc.createElementNS(SVG_NS, tag) : doc.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) node.setAttribute?.(k, String(v));
    return node;
  };
  const svg = mk('svg', { viewBox: `0 0 ${w} ${h}`, class: 'wb-bbox-svg' });
  for (const item of sanitizeBboxItems(entities)) {
    const g = mk('g', { 'data-id': item.id });
    const rect = mk('rect', { x: item.x, y: item.y, width: item.bw, height: item.bh, fill: 'none', stroke: '#4fd1c5', 'stroke-width': 2 });
    const text = mk('text', { x: item.x + 4, y: Math.max(14, item.y - 4), fill: '#4fd1c5', 'font-size': 12 });
    text.textContent = item.label;
    g.append(rect, text);
    svg.append(g);
  }
  return svg;
}

function resolveCompareEntry(state, activeEntry) {
  if (!activeEntry) return null;
  const revMap = state.framesByRev?.get(activeEntry.key);
  if (!(revMap instanceof Map) || revMap.size < 2) return null;
  if (state.compareRev != null) {
    const picked = revMap.get(state.compareRev) ?? null;
    return picked && picked.rev !== activeEntry.rev ? picked : null;
  }
  let prev = null;
  for (const [rev, entry] of revMap.entries()) {
    if (rev !== activeEntry.rev && (prev == null || rev > prev.rev)) prev = entry;
  }
  return prev;
}

/**
 * Build Human-Only D08/D11 approval request targeting strictly `POST /v1/films/{id}/approvals/{aid}`.
 */
export function buildApprovalRequest({
  filmId,
  approvalId,
  decision = 'approve',
  kind = 'spend',
  signedBy,
  reviewer,
  quote,
  reason = '',
  estCostUsd = 0,
} = {}) {
  const cleanFilm = String(filmId ?? '').trim();
  const cleanAid = String(approvalId ?? '').trim();
  const cleanSigner = String(reviewer ?? signedBy ?? '').trim();
  if (!cleanFilm) throw new Error('filmId is required for human approval');
  if (!cleanAid) throw new Error('approvalId is required for human approval');
  if (decision !== 'approve' && decision !== 'reject') {
    throw new Error('decision must be "approve" or "reject"');
  }
  if (!cleanSigner) throw new Error('signedBy (human identity) is required for D08/D11 approval');
  const safeKind = APPROVAL_KINDS.includes(kind) ? kind : 'spend';
  const cleanReason = String(reason ?? '').trim();
  const cleanQuote = String(quote ?? cleanReason).trim() || `${decision} ${safeKind} by ${cleanSigner}`;
  return {
    method: 'POST',
    path: `/v1/films/${encodeURIComponent(cleanFilm)}/approvals/${encodeURIComponent(cleanAid)}`,
    headers: {
      'content-type': 'application/json',
      'x-beiming-human-approval': '1',
    },
    body: {
      approvalId: cleanAid,
      decision,
      kind: safeKind,
      signedBy: cleanSigner,
      reviewer: cleanSigner,
      quote: cleanQuote,
      reason: cleanReason,
      estCostUsd: Number(estCostUsd) || 0,
      humanConfirmed: true,
    },
  };
}

/**
 * Post Human-Only D08/D11 approval decision strictly to `POST /v1/films/{id}/approvals/{aid}`.
 */
export async function submitHumanApproval({
  fetchImpl = globalThis.fetch,
  baseUrl = '',
  token = '',
  ...params
} = {}) {
  if (typeof fetchImpl !== 'function') throw new Error('fetch implementation is required');
  const req = buildApprovalRequest(params);
  const headers = { ...req.headers };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetchImpl(`${baseUrl}${req.path}`, {
    method: req.method,
    headers,
    body: JSON.stringify(req.body),
  });
  let data;
  try {
    data = await res.json();
  } catch {
    data = { ok: res.ok, status: res.status };
  }
  return { ok: Boolean(res.ok), status: res.status, request: req, data };
}

/**
 * Mount Surface 1 into a DOM container using zero-framework native DOM APIs.
 */
export function mountFramesSurface(rootEl, state, handlers = {}) {
  const doc = rootEl?.ownerDocument ?? globalThis.document;
  if (!rootEl || !doc) return { render() {} };
  const bindImg = typeof handlers.bindImage === 'function'
    ? handlers.bindImage
    : (img, url) => { img.src = url; };
  const signerDrafts = new Map();

  function el(tag, className, text) {
    const node = doc.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = String(text);
    return node;
  }

  function render() {
    const activeApprovalId = doc.activeElement?.dataset?.approvalId ?? null;
    rootEl.textContent = '';
    const header = el('div', 'wb-panel-head');
    header.append(el('h2', 'wb-title', 'Surface 1 · Progressive Reference Filmstrip'));
    const controls = el('div', 'wb-controls');

    const chSelect = doc.createElement('select');
    chSelect.className = 'wb-select';
    chSelect.setAttribute('aria-label', 'Channel switcher');
    for (const ch of [...STANDARD_CHANNELS, ...state.availableAovs]) {
      const opt = el('option', '', ch);
      opt.value = ch;
      if (ch === state.activeChannel) opt.selected = true;
      chSelect.append(opt);
    }
    chSelect.addEventListener('change', () => {
      if (isValidChannel(chSelect.value)) {
        state.activeChannel = chSelect.value;
        handlers.onChannelChange?.(chSelect.value);
        render();
      }
    });

    const wipe = doc.createElement('input');
    wipe.type = 'range';
    wipe.min = '0';
    wipe.max = '100';
    wipe.value = String(state.wipePercent);
    wipe.setAttribute('aria-label', 'A/B rev wipe');
    wipe.addEventListener('input', () => {
      state.wipePercent = Number(wipe.value);
      render();
    });

    const flipBtn = el('button', state.hdrFlipEnabled ? 'wb-btn wb-btn-active' : 'wb-btn', 'HDR-FLIP');
    flipBtn.type = 'button';
    flipBtn.addEventListener('click', () => {
      state.hdrFlipEnabled = !state.hdrFlipEnabled;
      render();
    });

    controls.append(chSelect, wipe, flipBtn);
    header.append(controls);
    rootEl.append(header);

    const activeEntry = state.framesByKey.get(`${state.selectedShotId}:${state.selectedFrame}`) ?? null;
    const compareEntry = resolveCompareEntry(state, activeEntry);
    const stage = el('div', 'wb-stage');
    const urlA = resolveFrameUrl(activeEntry, state.activeChannel);
    const urlB = resolveFrameUrl(compareEntry, state.activeChannel);
    const wipePct = Math.max(0, Math.min(100, Math.round(finiteOr(state.wipePercent, 50))));
    const compareTag = compareEntry ? ` vs rev=${compareEntry.rev}` : '';
    const metaText = activeEntry
      ? `shot=${activeEntry.shotId} frame=${activeEntry.frame} rev=${activeEntry.rev}${compareTag} ch=${state.activeChannel} wipe=${wipePct}%`
      : 'Waiting for frame.ready stream...';
    stage.append(el('div', 'wb-stage-meta', metaText));
    // bbox2d 叠放在画面之上：图片与叠层共用一个定位框，SVG 绝对定位贴住画面，不再作为图片下方的独立块。
    const frame = el('div', 'wb-stage-frame');
    if (urlA) {
      const srcA = state.hdrFlipEnabled && activeEntry?.hdrFlipUrl ? activeEntry.hdrFlipUrl : urlA;
      if (compareEntry && urlB) {
        const srcB = state.hdrFlipEnabled && compareEntry?.hdrFlipUrl ? compareEntry.hdrFlipUrl : urlB;
        const wrap = el('div', 'wb-stage-compare');
        const imgBase = doc.createElement('img');
        imgBase.className = 'wb-stage-img wb-stage-img-base';
        imgBase.alt = `${metaText} (rev ${compareEntry.rev})`;
        bindImg(imgBase, srcB, compareEntry.rev);
        const imgWipe = doc.createElement('img');
        imgWipe.className = 'wb-stage-img wb-stage-img-wipe';
        imgWipe.alt = metaText;
        if (imgWipe.style) imgWipe.style.clipPath = `inset(0 ${100 - wipePct}% 0 0)`;
        imgWipe.setAttribute?.('data-wipe-percent', String(wipePct));
        bindImg(imgWipe, srcA, activeEntry?.rev);
        wrap.append(imgBase, imgWipe);
        frame.append(wrap);
      } else {
        const img = doc.createElement('img');
        img.className = 'wb-stage-img';
        img.alt = metaText;
        bindImg(img, srcA, activeEntry?.rev);
        frame.append(img);
      }
    }
    if (state.activeChannel === 'bbox2d' && activeEntry?.bboxes?.length) {
      const overlay = el('div', 'wb-bbox-badge', `${activeEntry.bboxes.length} bbox2d entities`);
      if (overlay.dataset) overlay.dataset.svg = buildBboxSvgMarkup(activeEntry.bboxes);
      overlay.append(buildBboxSvgElement(doc, activeEntry.bboxes));
      frame.append(overlay);
    }
    stage.append(frame);
    rootEl.append(stage);

    for (const lane of FRAME_LANES) {
      const sec = el('section', 'wb-lane');
      sec.append(el('h3', 'wb-lane-title', `${lane.label} (${state.lanes[lane.id].length})`));
      const strip = el('div', 'wb-strip');
      for (const item of state.lanes[lane.id]) {
        const isSel = item.shotId === state.selectedShotId && item.frame === state.selectedFrame;
        const badge = item.deltaE00 != null ? ` ΔE00=${item.deltaE00.toFixed(1)}` : '';
        const btn = el('button', isSel ? 'wb-thumb wb-thumb-active' : 'wb-thumb', `${item.shotId} f${item.frame}${badge}`);
        btn.type = 'button';
        btn.addEventListener('click', () => {
          state.selectedShotId = item.shotId;
          state.selectedFrame = item.frame;
          state.hasSelectedFrame = true;
          handlers.onSelectFrame?.({ shotId: item.shotId, frame: item.frame });
          render();
        });
        strip.append(btn);
      }
      sec.append(strip);
      rootEl.append(sec);
    }

    if (state.turntables.size > 0) {
      const ttSec = el('section', 'wb-turntable');
      ttSec.append(el('h3', 'wb-lane-title', '6-View 3D Asset Turntable'));
      for (const asset of state.turntables.values()) {
        const row = el('div', 'wb-tt-row');
        row.append(el('span', 'wb-tt-label', `${asset.assetRef} manifold=${asset.manifoldOk} qa=${asset.projQaScore ?? '-'}`));
        const activeView = TURNTABLE_VIEWS.includes(asset.activeView) ? asset.activeView : TURNTABLE_VIEWS[0];
        const viewsWrap = el('div', 'wb-tt-views');
        for (const view of TURNTABLE_VIEWS) {
          const btn = el('button', view === activeView ? 'wb-tt-view wb-thumb-active' : 'wb-tt-view', view);
          btn.type = 'button';
          btn.addEventListener('click', () => { asset.activeView = view; render(); });
          viewsWrap.append(btn);
        }
        row.append(viewsWrap);
        const viewUrl = asset.views?.[activeView] ?? null;
        if (viewUrl) {
          const img = doc.createElement('img');
          img.className = 'wb-tt-img';
          img.alt = `${asset.assetRef} ${activeView}`;
          bindImg(img, viewUrl);
          row.append(img);
        }
        ttSec.append(row);
      }
      rootEl.append(ttSec);
    }

    if (state.pendingApprovals.size > 0) {
      const modal = el('section', 'wb-approval-modal');
      modal.setAttribute('role', 'dialog');
      modal.append(el('h3', 'wb-lane-title', 'Human-Only D08 / D11 Approval Gate'));
      let focusTarget = null;
      for (const ap of state.pendingApprovals.values()) {
        const card = el('div', 'wb-approval-card');
        card.append(el('p', '', `${ap.approvalId} · ${ap.kind} · est $${ap.estCostUsd.toFixed(2)}`));
        const signerInput = doc.createElement('input');
        signerInput.className = 'wb-input';
        signerInput.placeholder = 'Human signer name (required)';
        if (signerInput.dataset) signerInput.dataset.approvalId = ap.approvalId;
        const draftEntry = signerDrafts.get(ap.approvalId);
        signerInput.value = typeof draftEntry === 'string' ? draftEntry : draftEntry?.text ?? '';
        // EXP-PR205-P2-1：每次 input 事件登记一个新的不可变草稿对象（渲染本身绝不写 map，
        // 否则在途草稿会被重渲覆盖成新对象身份）；提交时捕获的快照与结算时 map 里的当前
        // 对象做身份比较，请求发出后的新编辑（哪怕逐字相同的新对象）绝不被旧请求的成功结算误清。
        signerInput.addEventListener('input', () => { signerDrafts.set(ap.approvalId, { text: signerInput.value }); });
        if (activeApprovalId === ap.approvalId) focusTarget = signerInput;
        const submit = (decision) => () => {
          const signedBy = signerInput.value.trim();
          const submittedDraft = signerDrafts.get(ap.approvalId) ?? { text: signerInput.value };
          const submitted = handlers.onSubmitApproval?.({ filmId: state.filmId, approvalId: ap.approvalId, decision, kind: ap.kind, signedBy, estCostUsd: ap.estCostUsd });
          // EXP-PR205-P2-1：按真实结算结果决定草稿去留——只有 ok===true 且草稿仍是本次提交
          // 的那一份（对象身份一致）才清；失败 / 在途 / handler 未回传结果（undefined）
          // 一律保留签名人，重渲后可直接重试。
          Promise.resolve(submitted).then((res) => {
            if (res?.ok === true && signedBy && signerDrafts.get(ap.approvalId) === submittedDraft) signerDrafts.delete(ap.approvalId);
          }, () => { /* 结算异常时保留草稿供重试 */ });
        };
        const approveBtn = el('button', 'wb-btn wb-btn-primary', 'Approve (Human)');
        approveBtn.type = 'button';
        approveBtn.addEventListener('click', submit('approve'));
        const rejectBtn = el('button', 'wb-btn', 'Reject');
        rejectBtn.type = 'button';
        rejectBtn.addEventListener('click', submit('reject'));
        card.append(signerInput, approveBtn, rejectBtn);
        modal.append(card);
      }
      rootEl.append(modal);
      focusTarget?.focus?.();
    }
  }

  render();
  return { render };
}
