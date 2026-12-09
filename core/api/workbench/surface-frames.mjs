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
    lanes: { shot: [], cut: [], beat: [], energy: [] },
    framesByKey: new Map(),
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
  for (const laneId of mapAnchorKindsToLanes(entry.anchorKinds)) {
    const list = state.lanes[laneId];
    const idx = list.findIndex((item) => item.key === key);
    if (idx >= 0) list[idx] = entry;
    else list.push(entry);
    list.sort((a, b) => a.frame - b.frame || a.shotId.localeCompare(b.shotId));
  }
  if (state.selectedShotId == null) {
    state.selectedShotId = shotId;
    state.selectedFrame = frame;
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

/**
 * Generate pure SVG markup for the `bbox2d` inspection overlay.
 */
export function buildBboxSvgMarkup(entities = [], width = 1280, height = 720) {
  const w = Math.max(1, Math.round(Number(width) || 1280));
  const h = Math.max(1, Math.round(Number(height) || 720));
  const rects = [];
  for (const item of Array.isArray(entities) ? entities : []) {
    if (!item || !Array.isArray(item.bbox) || item.bbox.length < 4) continue;
    const [x, y, bw, bh] = item.bbox.map((v) => Number(v) || 0);
    const label = escapeXml(item.label ?? item.id ?? 'entity');
    rects.push(
      `<g data-id="${escapeXml(item.id ?? label)}">`
      + `<rect x="${x}" y="${y}" width="${bw}" height="${bh}" fill="none" stroke="#4fd1c5" stroke-width="2" />`
      + `<text x="${x + 4}" y="${Math.max(14, y - 4)}" fill="#4fd1c5" font-size="12">${label}</text>`
      + '</g>',
    );
  }
  return `<svg viewBox="0 0 ${w} ${h}" xmlns="http://www.w3.org/2000/svg">${rects.join('')}</svg>`;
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

  function el(tag, className, text) {
    const node = doc.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = String(text);
    return node;
  }

  function render() {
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
    const stage = el('div', 'wb-stage');
    const urlA = resolveFrameUrl(activeEntry, state.activeChannel);
    const metaText = activeEntry
      ? `shot=${activeEntry.shotId} frame=${activeEntry.frame} rev=${activeEntry.rev} ch=${state.activeChannel} wipe=${state.wipePercent}%`
      : 'Waiting for frame.ready stream...';
    stage.append(el('div', 'wb-stage-meta', metaText));
    if (urlA) {
      const img = doc.createElement('img');
      img.className = 'wb-stage-img';
      img.src = state.hdrFlipEnabled && activeEntry?.hdrFlipUrl ? activeEntry.hdrFlipUrl : urlA;
      img.alt = metaText;
      stage.append(img);
    }
    if (state.activeChannel === 'bbox2d' && activeEntry?.bboxes?.length) {
      const overlay = el('div', 'wb-bbox-badge', `${activeEntry.bboxes.length} bbox2d entities`);
      overlay.dataset.svg = buildBboxSvgMarkup(activeEntry.bboxes);
      stage.append(overlay);
    }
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
        for (const view of TURNTABLE_VIEWS) {
          row.append(el('span', 'wb-tt-view', view));
        }
        ttSec.append(row);
      }
      rootEl.append(ttSec);
    }

    if (state.pendingApprovals.size > 0) {
      const modal = el('section', 'wb-approval-modal');
      modal.setAttribute('role', 'dialog');
      modal.append(el('h3', 'wb-lane-title', 'Human-Only D08 / D11 Approval Gate'));
      for (const ap of state.pendingApprovals.values()) {
        const card = el('div', 'wb-approval-card');
        card.append(el('p', '', `${ap.approvalId} · ${ap.kind} · est $${ap.estCostUsd.toFixed(2)}`));
        const signerInput = doc.createElement('input');
        signerInput.className = 'wb-input';
        signerInput.placeholder = 'Human signer name (required)';
        const approveBtn = el('button', 'wb-btn wb-btn-primary', 'Approve (Human)');
        approveBtn.type = 'button';
        approveBtn.addEventListener('click', () => {
          handlers.onSubmitApproval?.({
            filmId: state.filmId,
            approvalId: ap.approvalId,
            decision: 'approve',
            kind: ap.kind,
            signedBy: signerInput.value.trim(),
            estCostUsd: ap.estCostUsd,
          });
        });
        const rejectBtn = el('button', 'wb-btn', 'Reject');
        rejectBtn.type = 'button';
        rejectBtn.addEventListener('click', () => {
          handlers.onSubmitApproval?.({
            filmId: state.filmId,
            approvalId: ap.approvalId,
            decision: 'reject',
            kind: ap.kind,
            signedBy: signerInput.value.trim(),
            estCostUsd: ap.estCostUsd,
          });
        });
        card.append(signerInput, approveBtn, rejectBtn);
        modal.append(card);
      }
      rootEl.append(modal);
    }
  }

  render();
  return { render };
}
