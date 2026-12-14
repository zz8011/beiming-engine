// 北冥引擎 · 工作台「已经出的帧」一块：帧画面（新旧版本卷帘、差异图、多通道）、四行片条、六视角道具转台，以及只能由人签名的审批（D08/D11）。
// SPDX-License-Identifier: MIT


export const FRAME_LANES = Object.freeze([
  { id: 'shot', label: '镜头' },   // 每个镜头的头、中、尾
  { id: 'cut', label: '剪点' },    // 剪点前后几帧，带色差
  { id: 'beat', label: '节拍' },   // 拍点和起音
  { id: 'energy', label: '能量' }, // 能量峰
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

export const finiteOr = (value, fallback) => {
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
    + `<rect x="${item.x}" y="${item.y}" width="${item.bw}" height="${item.bh}" fill="none" stroke="currentColor" stroke-width="2" />`
    + `<text x="${item.x + 4}" y="${Math.max(14, item.y - 4)}" fill="currentColor" font-size="12">${escapeXml(item.label)}</text>`
    + '</g>'
  ));
  return `<svg viewBox="0 0 ${w} ${h}" xmlns="http://www.w3.org/2000/svg">${rects.join('')}</svg>`;
}

const SVG_NS = 'http://www.w3.org/2000/svg';

export function buildBboxSvgElement(doc, entities = [], width = 1280, height = 720) {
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
    const rect = mk('rect', { x: item.x, y: item.y, width: item.bw, height: item.bh, fill: 'none', stroke: 'currentColor', 'stroke-width': 2 });
    const text = mk('text', { x: item.x + 4, y: Math.max(14, item.y - 4), fill: 'currentColor', 'font-size': 12 });
    text.textContent = item.label;
    g.append(rect, text);
    svg.append(g);
  }
  return svg;
}

export function resolveCompareEntry(state, activeEntry) {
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
