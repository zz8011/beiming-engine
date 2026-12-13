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
  // 相机卡二元数组参数（如 camera.drift 的 pan）按逐元素比较，确保提交后可精确剥离。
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
  const finiteOr = (value, fallback) => {
    const n = Number(value);
    return Number.isFinite(n) ? n : fallback;
  };
  const w = Math.max(1, finiteOr(width, 960));
  const h = Math.max(1, finiteOr(height, 540));
  const ndx = finiteOr(dx, 0) / w;
  const ndy = finiteOr(dy, 0) / h;
  const clampedFov = Math.max(10, Math.min(120, finiteOr(fovDeg, 45)));
  const fovRad = (clampedFov * Math.PI) / 180;
  const spanY = 2 * Math.max(0.1, finiteOr(dist, 3.0)) * Math.tan(fovRad / 2);
  const spanX = spanY * (w / h);
  return {
    yawDeg: Number((-ndx * clampedFov).toFixed(4)),
    pitchDeg: Number((-ndy * clampedFov * (h / w)).toFixed(4)),
    panX: Number((ndx * spanX).toFixed(4)),
    panY: Number((-ndy * spanY).toFixed(4)),
  };
}

// 十字准星手势映射到相机卡已声明参数（未登记相机卡返回空列表，不写 op）。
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
  // 卡片表与当前 overlay.shotId 严格同源，随 selectShot({ cards }) / setCards 同步更新。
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
      inFlightSeq += 1; // 递增序号使在途请求失效，避免旧响应回灌状态。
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
      // res.json() 解析前后均校验 seq 与 signal.aborted，已中止请求不得发布。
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
      const result = { ok: Boolean(res.ok), status: res.status, seq, rev: payload.baseRev, shotId: payload.shotId, frame: payload.frame, data: body };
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
    // 跳过 camera.shake 等非准星修饰卡，匹配首张已登记准星参数的相机卡。
    const cameraCard = cardList.find((card) => typeof card?.as === 'string' && card.as
      && Object.hasOwn(CROSSHAIR_CAMERA_PARAMS, String(card.use ?? '').split('@')[0]));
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
    const done = { ok: true, status: res.status, rev: nextRev, rebased: rebased.rebased, shotId: submittedShotId, committedOps: submittedOps, body };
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
      const shotChanged = nextShotId != null && String(nextShotId) !== overlay.shotId;
      const cleanFrame = nextFrame != null ? Math.max(0, Math.trunc(Number(nextFrame) || 0)) : overlay.frame;
      const frameChanged = cleanFrame !== overlay.frame;
      if (nextShotId != null) overlay.shotId = String(nextShotId);
      if (nextFrame != null) overlay.frame = cleanFrame;
      if (nextCards !== undefined) cardList = normalizeCards(nextCards);
      if (shotChanged) {
        overlay.ops = [];
        stats.lastConflict = null;
        stats.lastProbe = null;
        if (nextBaseRev != null) overlay.baseRev = Math.max(0, Math.trunc(Number(nextBaseRev) || 0));
      } else {
        if (frameChanged) stats.lastProbe = null;
        // 同镜保留脏编辑时不推进 baseRev，确保提交仍校验并发 rev 冲突与变基。
        if (nextBaseRev != null && overlay.ops.length === 0) {
          overlay.baseRev = Math.max(0, Math.trunc(Number(nextBaseRev) || 0));
        }
      }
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
      stats.lastProbe = null;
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
  // 表单卡片与 controller 同源；controller 尚无卡片时以 opts.cards 初始化。
  if (opts.cards !== undefined && !(controller.cards?.length > 0) && typeof controller.setCards === 'function') {
    controller.setCards(opts.cards);
  }
  const cardsOf = () => (Array.isArray(controller.cards) ? controller.cards : (Array.isArray(opts.cards) ? opts.cards : []));
  const bindImg = typeof opts.bindImage === 'function'
    ? opts.bindImage
    : (img, url) => { img.src = url; };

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

    const pendingByPath = new Map(
      (Array.isArray(overlay.ops) ? overlay.ops : []).map((op) => [normalizePath(op?.path), op?.value]),
    );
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
        const paramPath = normalizePath(`shots/${overlay.shotId}/cards/${card.as}/params/${key}`);
        const currentVal = pendingByPath.has(paramPath) ? pendingByPath.get(paramPath) : val;
        input.value = Array.isArray(currentVal) ? JSON.stringify(currentVal) : String(currentVal);
        input.addEventListener('change', () => {
          let parsed;
          if (typeof val === 'number') parsed = Number(input.value);
          else if (Array.isArray(val)) {
            // 数组参数（如相机卡二元数组）按 JSON 解析回数组，别把 "[1,2]" 当字符串存进 overlay。
            try { const p = JSON.parse(input.value); parsed = Array.isArray(p) ? p : input.value; }
            catch { parsed = input.value; }
          } else parsed = input.value;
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
      controller.applyCrosshairDrag({ dx, dy, width: rect.width, height: rect.height })
        ?.promise?.catch(() => { /* handled via onProbeError */ });
      render();
    });
    rootEl.append(crosshair);

    const probeData = stats.lastProbe?.data;
    const probeImgUrl = probeData?.frameUrl ?? probeData?.preview?.frameUrl ?? probeData?.preview?.url ?? probeData?.preview?.dataUrl ?? null;
    const probeMatchesOverlay = Boolean(stats.lastProbe?.ok && probeImgUrl)
      && (stats.lastProbe.shotId == null || stats.lastProbe.shotId === overlay.shotId)
      && (stats.lastProbe.frame == null || stats.lastProbe.frame === overlay.frame);
    if (probeMatchesOverlay) {
      const preview = el('div', 'wb-probe-preview');
      const img = doc.createElement('img');
      img.className = 'wb-probe-img';
      img.alt = `probe ${stats.lastProbe.shotId ?? overlay.shotId} f${stats.lastProbe.frame ?? overlay.frame} rev=${stats.lastProbe.rev}`;
      bindImg(img, probeImgUrl, stats.lastProbe.rev);
      preview.append(img);
      rootEl.append(preview);
    }
    // 试渲被服务端拒绝时显示报错原文；否则页面上只是没有图，看不出是失败。
    if (stats.lastProbe?.ok === false) {
      const failure = probeData?.error;
      rootEl.append(el('div', 'wb-probe-error', `probe ${stats.lastProbe.status}${failure?.code ? ` ${failure.code}` : ''}: ${failure?.message ?? '试渲失败'}`));
    }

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
