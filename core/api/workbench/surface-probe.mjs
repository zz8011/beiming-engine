// 北冥引擎 · Workbench Surface 3：单镜卡参数表单、2D 构图准星、FilmTransientOverlay 150ms 单飞 /probe 与原子 Commit。
// SPDX-License-Identifier: MIT
// 做法参考 pascalorg/editor@470a4857:packages/core/src/document/transient.ts

import { dedupeOverlayOps, normalizePath, rebaseOverlay } from './rebase.mjs';

export const PROBE_DEBOUNCE_MS = 150;

/**
 * Remove only the ops already committed unchanged; keep ops added in-flight
 * or re-edited to a new value while the PUT was in-flight (in-flight wins).
 * @param {Array<{ op?: string, path: string, value?: unknown }>} currentOps
 * @param {Array<{ op?: string, path: string, value?: unknown }>} submittedOps
 */
export function stripCommittedOps(currentOps, submittedOps) {
  const submitted = new Map();
  for (const op of submittedOps) {
    if (op && typeof op === 'object') submitted.set(normalizePath(op.path), op);
  }
  // EXP-PR110-P2-2：相机卡的二元参数（如 camera.drift 的 pan）按逐元素比较，提交后才能被正确剥离。
  const sameValue = (a, b) => Object.is(a, b)
    || (Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => Object.is(v, b[i])));
  return currentOps.filter((op) => {
    if (!op || typeof op !== 'object') return true;
    const submittedOp = submitted.get(normalizePath(op.path));
    if (!submittedOp) return true;
    const curOp = op.op || 'set';
    const subOp = submittedOp.op || 'set';
    return curOp !== subOp || !sameValue(op.value, submittedOp.value);
  });
}

/**
 * Create an in-memory FilmTransientOverlay (zero disk writes, rev delta === 0).
 */
export function createTransientOverlay({
  overlayId = `ovl_${Date.now().toString(36)}`,
  filmId = '',
  baseRev = 1,
  shotId = 's01',
  frame = 0,
  tier = 'proxy',
  maxWidth = 960,
} = {}) {
  return {
    overlayId: String(overlayId),
    filmId: String(filmId),
    baseRev: Math.max(0, Math.trunc(Number(baseRev) || 0)),
    shotId: String(shotId),
    frame: Math.max(0, Math.trunc(Number(frame) || 0)),
    ops: [],
    tier: String(tier),
    maxWidth: Math.max(64, Math.trunc(Number(maxWidth) || 960)),
  };
}

/**
 * Apply an in-memory parameter edit to a FilmTransientOverlay without touching rev or disk.
 */
export function applyOverlayParam(overlay, path, value) {
  const cleanPath = normalizePath(path);
  if (!cleanPath) return overlay;
  overlay.ops = dedupeOverlayOps([...overlay.ops, { op: 'set', path: cleanPath, value }]);
  return overlay;
}

/**
 * Pure deterministic 2D framing crosshair drag -> camera delta (zero R3F / zero Three).
 */
export function computeCrosshairCameraDelta({
  dx = 0,
  dy = 0,
  width = 960,
  height = 540,
  fovDeg = 45,
  dist = 3.0,
} = {}) {
  const w = Math.max(1, Number(width) || 960);
  const h = Math.max(1, Number(height) || 540);
  const ndx = (Number(dx) || 0) / w;
  const ndy = (Number(dy) || 0) / h;
  const fovRad = (Math.max(10, Math.min(120, Number(fovDeg) || 45)) * Math.PI) / 180;
  const spanY = 2 * Math.max(0.1, Number(dist) || 3.0) * Math.tan(fovRad / 2);
  const spanX = spanY * (w / h);
  return {
    yawDeg: Number((-ndx * fovDeg).toFixed(4)),
    pitchDeg: Number((-ndy * fovDeg * (h / w)).toFixed(4)),
    panX: Number((ndx * spanX).toFixed(4)),
    panY: Number((-ndy * spanY).toFixed(4)),
  };
}

// EXP-PR110-P2-2：十字准星手势 -> 相机卡「已声明」参数（同源 beiming/cards/camera 各卡的 card.json）；未登记的相机卡返回 []，准星不写任何 op。
export const CROSSHAIR_CAMERA_PARAMS = Object.freeze({
  'camera.drift': Object.freeze({ yaw: 'yawDeg', pitch: 'pitchDeg', pan: 'pan' }),
  'camera.orbit': Object.freeze({ yaw: 'startAzimuthDeg', pitch: '-elevationDeg' }),
});

export function mapCrosshairDeltaToCameraParams(delta, cameraCard) {
  const names = CROSSHAIR_CAMERA_PARAMS[String(cameraCard?.use ?? '').split('@')[0]];
  if (!names || typeof cameraCard.as !== 'string' || !cameraCard.as) return [];
  const pairs = [[names.yaw, delta.yawDeg], [names.pitch, delta.pitchDeg]];
  if (names.pan) pairs.push([names.pan, [delta.panX, delta.panY]]);
  // 参数名前缀 "-" 表示该卡的角度轴与 drift 的 pitch 反向（camera.orbit 的 elevation 在求值里绕本地 X 转 −e）。
  return pairs.map(([name, value]) => (name[0] === '-' ? [name.slice(1), -value] : [name, value]));
}

const normalizeCards = (list) => (Array.isArray(list) ? list : []);

/**
 * Controller for Surface 3 transient probe loop & atomic rebased commit.
 */
export function createProbeController({
  filmId = '',
  shotId = 's01',
  baseRev = 1,
  frame = 0,
  cards = [],
  tier = 'proxy',
  maxWidth = 960,
  baseUrl = '',
  token = '',
  debounceMs = PROBE_DEBOUNCE_MS,
  fetchImpl = globalThis.fetch,
  AbortControllerImpl = globalThis.AbortController,
  setTimeoutImpl = globalThis.setTimeout,
  clearTimeoutImpl = globalThis.clearTimeout,
  onProbeStart,
  onProbeResult,
  onProbeError,
  onCommitResult,
} = {}) {
  const overlay = createTransientOverlay({ filmId, baseRev, shotId, frame, tier, maxWidth });
  // P1-1：卡片表属于当前 overlay.shotId，随 selectShot({ cards }) / setCards 同步更换——
  // 表单控件、准星相机卡与提交目标严格同源，绝不拿 A 镜头卡片往 B 镜头写补丁。
  let cardList = normalizeCards(cards);
  let pendingTimer = null;
  let pendingDebounceSettlers = [];
  let inFlightAbort = null;
  let inFlightSeq = 0;

  const stats = {
    probeDispatchCount: 0,
    probeCompletedCount: 0,
    probeAbortedCount: 0,
    commitCount: 0,
    lastProbe: null,
    lastConflict: null,
  };

  function cancelPendingDebounce() {
    if (pendingTimer != null) {
      clearTimeoutImpl(pendingTimer);
      pendingTimer = null;
    }
    const settlers = pendingDebounceSettlers;
    pendingDebounceSettlers = [];
    for (const resolve of settlers) {
      resolve({ aborted: true, debounced: true });
    }
  }

  function abortInFlight() {
    if (inFlightAbort) {
      inFlightAbort.abort();
      inFlightAbort = null;
      inFlightSeq += 1; // EXP-PR110-P2-1：无替换派发的取消同样让在途 seq 失效，旧 probe 不得回灌状态。
      stats.probeAbortedCount += 1;
      return true;
    }
    return false;
  }

  async function dispatchProbe() {
    cancelPendingDebounce();
    if (typeof fetchImpl !== 'function') {
      throw new Error('fetch implementation is required for /probe');
    }
    const superseded = abortInFlight();
    const controller = typeof AbortControllerImpl === 'function' ? new AbortControllerImpl() : null;
    inFlightAbort = controller;
    const seq = superseded ? inFlightSeq : ++inFlightSeq;
    stats.probeDispatchCount += 1;
    const payload = {
      ...overlay,
      ops: dedupeOverlayOps(overlay.ops),
    };
    onProbeStart?.({ seq, overlay: payload });

    const headers = { 'content-type': 'application/json' };
    if (token) headers.authorization = `Bearer ${token}`;

    try {
      const res = await fetchImpl(
        `${baseUrl}/v1/films/${encodeURIComponent(overlay.filmId)}/probe`,
        {
          method: 'POST',
          headers,
          body: JSON.stringify(payload),
          signal: controller?.signal,
        },
      );
      // EXP-PR110-P2-1：res.json() 解析前后都校验 seq 与 signal.aborted，显式中止的旧请求不得发布。
      if (seq !== inFlightSeq || controller?.signal?.aborted) return { aborted: true, seq };
      let body;
      try {
        body = await res.json();
      } catch {
        body = { ok: res.ok, status: res.status };
      }
      if (seq !== inFlightSeq || controller?.signal?.aborted) return { aborted: true, seq };
      inFlightAbort = null;
      stats.probeCompletedCount += 1;
      const result = { ok: Boolean(res.ok), status: res.status, seq, rev: overlay.baseRev, data: body };
      stats.lastProbe = result;
      onProbeResult?.(result);
      return result;
    } catch (err) {
      if (err?.name === 'AbortError' || controller?.signal?.aborted) {
        return { aborted: true, seq };
      }
      if (seq === inFlightSeq) inFlightAbort = null;
      onProbeError?.(err);
      throw err;
    }
  }

  function scheduleProbe() {
    cancelPendingDebounce();
    return new Promise((resolve, reject) => {
      pendingDebounceSettlers.push(resolve);
      pendingTimer = setTimeoutImpl(() => {
        pendingTimer = null;
        const idx = pendingDebounceSettlers.indexOf(resolve);
        if (idx !== -1) pendingDebounceSettlers.splice(idx, 1);
        dispatchProbe().then(resolve, reject);
      }, debounceMs);
    });
  }

  function setParam(path, value, { immediate = false } = {}) {
    applyOverlayParam(overlay, path, value);
    return immediate ? dispatchProbe() : scheduleProbe();
  }

  function setCardParam(cardAs, paramName, value, opts) {
    return setParam(`shots/${overlay.shotId}/cards/${cardAs}/params/${paramName}`, value, opts);
  }

  function applyCrosshairDrag(dragArgs, opts) {
    const delta = computeCrosshairCameraDelta(dragArgs);
    // 相机卡取自 app.mjs 同一份 cards（{ as, use, params }）：alias 不再硬编码 cam。
    const cameraCard = cardList.find((card) => typeof card?.as === 'string' && card.as && String(card.use ?? '').startsWith('camera.'));
    const pairs = mapCrosshairDeltaToCameraParams(delta, cameraCard);
    for (const [name, value] of pairs) {
      applyOverlayParam(overlay, `shots/${overlay.shotId}/cards/${cameraCard.as}/params/${name}`, value);
    }
    const promise = pairs.length > 0
      ? (opts?.immediate ? dispatchProbe() : scheduleProbe())
      : Promise.resolve({ aborted: true, unsupported: true });
    return { delta, applied: pairs, promise };
  }

  async function commit({ latestRev = overlay.baseRev, historyRevs = [] } = {}) {
    cancelPendingDebounce();
    abortInFlight();
    const rebased = rebaseOverlay({
      baseRev: overlay.baseRev,
      latestRev,
      shotId: overlay.shotId,
      overlayOps: overlay.ops,
      historyRevs,
    });
    if (!rebased.ok) {
      stats.lastConflict = rebased;
      onCommitResult?.(rebased);
      return rebased;
    }
    if (rebased.ops.length === 0) {
      const noop = { ok: true, noop: true, rev: rebased.targetRev, rebased: rebased.rebased };
      onCommitResult?.(noop);
      return noop;
    }
    if (typeof fetchImpl !== 'function') {
      throw new Error('fetch implementation is required for commit');
    }
    const submittedShotId = overlay.shotId;
    const submittedOps = rebased.ops.map((op) => ({ ...op }));
    const headers = { 'content-type': 'application/json' };
    if (token) headers.authorization = `Bearer ${token}`;
    const res = await fetchImpl(
      `${baseUrl}/v1/films/${encodeURIComponent(overlay.filmId)}/film`,
      {
        method: 'PUT',
        headers,
        body: JSON.stringify({
          format: 'patch/0.1',
          rev: rebased.targetRev,
          ops: rebased.ops,
        }),
      },
    );
    let body;
    try {
      body = await res.json();
    } catch {
      body = { ok: res.ok, status: res.status };
    }
    if (res.status === 409) {
      const conflict = {
        ok: false,
        status: 409,
        code: 'CONFLICT_REV',
        legacyCode: 'busy.rev-conflict',
        changed: body?.data?.changed ?? body?.changed ?? [],
      };
      stats.lastConflict = conflict;
      onCommitResult?.(conflict);
      return conflict;
    }
    if (!res.ok) {
      const fail = { ok: false, status: res.status, body };
      onCommitResult?.(fail);
      return fail;
    }
    const nextRev = Number.isInteger(body?.rev)
      ? body.rev
      : (Number.isInteger(body?.data?.rev) ? body.data.rev : rebased.targetRev + 1);
    if (overlay.shotId === submittedShotId) {
      overlay.baseRev = nextRev;
      overlay.ops = stripCommittedOps(overlay.ops, submittedOps);
    }
    stats.commitCount += 1;
    stats.lastConflict = null;
    const done = { ok: true, status: res.status, rev: nextRev, rebased: rebased.rebased, body };
    onCommitResult?.(done);
    return done;
  }

  return {
    overlay,
    stats,
    debounceMs,
    get cards() {
      return cardList;
    },
    setCards(nextCards) {
      cardList = normalizeCards(nextCards);
    },
    selectShot({ shotId: nextShotId, frame: nextFrame, baseRev: nextBaseRev, cards: nextCards } = {}) {
      cancelPendingDebounce();
      abortInFlight();
      if (nextShotId != null) overlay.shotId = String(nextShotId);
      if (nextFrame != null) overlay.frame = Math.max(0, Math.trunc(Number(nextFrame) || 0));
      if (nextBaseRev != null) overlay.baseRev = Math.max(0, Math.trunc(Number(nextBaseRev) || 0));
      if (nextCards !== undefined) cardList = normalizeCards(nextCards);
      overlay.ops = [];
      stats.lastConflict = null;
    },
    setParam,
    setCardParam,
    applyCrosshairDrag,
    dispatchProbe,
    scheduleProbe,
    commit,
    resetOverlay() {
      cancelPendingDebounce();
      abortInFlight();
      overlay.ops = [];
      stats.lastConflict = null;
    },
    dispose() {
      cancelPendingDebounce();
      abortInFlight();
    },
  };
}

/**
 * Mount Surface 3 into a DOM container with zero frameworks.
 */
export function mountProbeSurface(rootEl, controller, opts = {}) {
  const doc = rootEl?.ownerDocument ?? globalThis.document;
  if (!rootEl || !doc) return { render() {} };
  // P1-1：表单卡片与 controller 严格同源（切镜后随 selectShot 同步更换），控件与提交目标 shotId 绝不错配。
  // 兼容旧调用：controller 未带卡片时把静态 opts.cards 注入为初始卡片；不暴露 cards 的桩 controller 仍回落 opts.cards。
  if (opts.cards !== undefined && !(controller.cards?.length > 0) && typeof controller.setCards === 'function') {
    controller.setCards(opts.cards);
  }
  const cardsOf = () => (Array.isArray(controller.cards) ? controller.cards : (Array.isArray(opts.cards) ? opts.cards : []));

  function el(tag, className, text) {
    const node = doc.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = String(text);
    return node;
  }

  function render() {
    rootEl.textContent = '';
    const { overlay, stats } = controller;
    const head = el('div', 'wb-panel-head');
    head.append(
      el('h2', 'wb-title', 'Surface 3 · Scoped Shot Probe'),
      el('span', 'wb-badge', `shot=${overlay.shotId} f${overlay.frame} baseRev=${overlay.baseRev} dirty=${overlay.ops.length}`),
    );
    rootEl.append(head);

    const form = el('div', 'wb-form');
    for (const card of cardsOf()) {
      const group = el('fieldset', 'wb-card-group');
      group.append(el('legend', '', `${card.as} (${card.use})`));
      for (const [key, val] of Object.entries(card.params ?? {})) {
        const row = el('label', 'wb-param-row');
        row.append(el('span', '', key));
        const input = doc.createElement('input');
        input.className = 'wb-input';
        input.type = typeof val === 'number' ? 'number' : 'text';
        input.value = String(val);
        input.addEventListener('change', () => {
          const parsed = typeof val === 'number' ? Number(input.value) : input.value;
          controller.setCardParam(card.as, key, parsed).catch(() => { /* handled via onProbeError */ });
          render();
        });
        row.append(input);
        group.append(row);
      }
      form.append(group);
    }
    rootEl.append(form);

    const crosshair = el('div', 'wb-crosshair', '2D Framing Crosshair (Click / Drag to Probe)');
    crosshair.addEventListener('click', (ev) => {
      const rect = crosshair.getBoundingClientRect?.() ?? { left: 0, top: 0, width: 320, height: 180 };
      const dx = (ev.clientX ?? 0) - (rect.left + rect.width / 2);
      const dy = (ev.clientY ?? 0) - (rect.top + rect.height / 2);
      controller.applyCrosshairDrag({ dx, dy, width: rect.width, height: rect.height });
      render();
    });
    rootEl.append(crosshair);

    const actions = el('div', 'wb-actions');
    const commitBtn = el('button', 'wb-btn wb-btn-primary', `Commit (${overlay.ops.length} ops)`);
    commitBtn.type = 'button';
    commitBtn.addEventListener('click', () => {
      opts.onCommitClick?.();
    });
    const discardBtn = el('button', 'wb-btn', 'Discard');
    discardBtn.type = 'button';
    discardBtn.addEventListener('click', () => {
      controller.resetOverlay();
      render();
    });
    actions.append(commitBtn, discardBtn);
    rootEl.append(actions);

    if (stats.lastConflict) {
      rootEl.append(
        el('div', 'wb-conflict', `409 ${stats.lastConflict.code}: ${stats.lastConflict.changed.join(', ')}`),
      );
    }
  }

  render();
  return { render };
}
