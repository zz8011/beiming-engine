// 北冥引擎 · 无头三面导演工作台 SPA 入口（零 React/R3F/Zustand/Next/Three/node:*）。
// SPDX-License-Identifier: MIT

import { rebaseOverlay, dedupeOverlayOps } from './rebase.mjs';
import {
  createFramesState,
  ingestFrameReady,
  ingestAssetTurntable,
  ingestApprovalEvent,
  submitHumanApproval,
  mountFramesSurface,
} from './surface-frames.mjs';
import {
  createEventsState,
  reduceWorkbenchEvent,
  connectEventsStream,
  createStemAudioMixer,
  mountEventsSurface,
} from './surface-events.mjs';
import {
  PROBE_DEBOUNCE_MS,
  createProbeController,
  mountProbeSurface,
} from './surface-probe.mjs';

export { rebaseOverlay, dedupeOverlayOps, PROBE_DEBOUNCE_MS };

/**
 * Create the headless 3-Surface Director Workbench SPA orchestrator.
 * Strictly zero framework dependencies and zero `node:*` imports.
 */
export function createWorkbenchApp({
  rootEl = null,
  filmId = '',
  baseUrl = '',
  token = '',
  fps = 24,
  initialRev = 1,
  initialShotId = 's01',
  cards = [],
  debounceMs = PROBE_DEBOUNCE_MS,
  fetchImpl = globalThis.fetch,
  EventSourceImpl = globalThis.EventSource,
  AudioContextImpl = globalThis.AudioContext || globalThis.webkitAudioContext || null,
  AbortControllerImpl = globalThis.AbortController,
  setTimeoutImpl = globalThis.setTimeout,
  clearTimeoutImpl = globalThis.clearTimeout,
} = {}) {
  const framesState = createFramesState({ filmId, rev: initialRev });
  const eventsState = createEventsState({ filmId, rev: initialRev });
  const audioMixer = createStemAudioMixer({ fps, AudioContextImpl });

  let framesView = null;
  let eventsView = null;
  let probeView = null;
  let sseHandle = null;

  function renderAll() {
    framesView?.render();
    eventsView?.render();
    probeView?.render();
  }

  const probeController = createProbeController({
    filmId,
    shotId: initialShotId,
    baseRev: initialRev,
    frame: 0,
    cards,
    baseUrl,
    token,
    debounceMs,
    fetchImpl,
    AbortControllerImpl,
    setTimeoutImpl,
    clearTimeoutImpl,
    onProbeResult: () => probeView?.render(),
    onCommitResult: (res) => {
      if (res?.ok && Number.isInteger(res.rev)) {
        framesState.rev = Math.max(framesState.rev, res.rev);
        eventsState.rev = Math.max(eventsState.rev, res.rev);
      }
      renderAll();
    },
  });

  function selectFrame({ shotId, frame }) {
    const cleanFrame = Math.max(0, Math.trunc(Number(frame) || 0));
    if (shotId != null) framesState.selectedShotId = String(shotId);
    framesState.selectedFrame = cleanFrame;
    audioMixer.seekFrame(cleanFrame);
    probeController.selectShot({
      shotId: framesState.selectedShotId ?? initialShotId,
      frame: cleanFrame,
      baseRev: Math.max(framesState.rev, eventsState.rev),
    });
    renderAll();
  }

  function jumpToQaTarget(target) {
    if (!target || typeof target !== 'object') return;
    selectFrame({
      shotId: target.shotId ?? framesState.selectedShotId ?? initialShotId,
      frame: target.frame ?? 0,
    });
  }

  function handleEvent(rawEvent) {
    const res = reduceWorkbenchEvent(eventsState, rawEvent);
    const { type } = res;
    const payload = rawEvent?.payload ?? {};
    if (type === 'frame.ready') {
      // Codex P1 #4865501487：仅当本次 ingest 真的移动了 Surface 1 的选中（首帧自动建立初始选中）
      // 才沿用手动选帧的同一条安全同步路径更新 probe 目标与 audio cursor；之后（或先于首帧前已有 dirty）的
      // frame.ready 绝不触碰 probe overlay，在编未提交 ops 不会被重置或丢失。
      const selectionBefore = framesState.selectedShotId == null
        ? null
        : `${framesState.selectedShotId}:${framesState.selectedFrame}`;
      ingestFrameReady(framesState, payload);
      const selectionAfter = framesState.selectedShotId == null
        ? null
        : `${framesState.selectedShotId}:${framesState.selectedFrame}`;
      if (selectionBefore !== selectionAfter && probeController.overlay.ops.length === 0) {
        selectFrame({ shotId: framesState.selectedShotId, frame: framesState.selectedFrame });
      }
    } else if (type === 'asset.fab.ready') {
      ingestAssetTurntable(framesState, payload);
    } else if (type === 'approval.requested' || type === 'approval.resolved') {
      ingestApprovalEvent(framesState, type, payload);
    } else if (type === 'film.rev.bumped' && Number.isInteger(payload.rev)) {
      framesState.rev = Math.max(framesState.rev, payload.rev);
    } else if (type === 'audio.stems.ready' && payload.stems) {
      audioMixer.loadStems(payload.stems);
    }
    renderAll();
    return res;
  }

  async function submitApproval(params) {
    const res = await submitHumanApproval({
      fetchImpl,
      baseUrl,
      token,
      ...params,
      filmId: params?.filmId || filmId,
    });
    if (res.ok) {
      ingestApprovalEvent(framesState, 'approval.resolved', {
        approvalId: params.approvalId,
        kind: params.kind,
        signedBy: params.signedBy,
        status: params.decision === 'approve' ? 'approved' : 'rejected',
      });
      renderAll();
    }
    return res;
  }

  function commitProbe() {
    return probeController.commit({
      latestRev: Math.max(framesState.rev, eventsState.rev),
      historyRevs: eventsState.historyRevs,
    });
  }

  if (rootEl) {
    const s1 = rootEl.querySelector?.('#surface-frames') ?? null;
    const s2 = rootEl.querySelector?.('#surface-events') ?? null;
    const s3 = rootEl.querySelector?.('#surface-probe') ?? null;
    if (s1) {
      framesView = mountFramesSurface(s1, framesState, {
        onSelectFrame: selectFrame,
        onSubmitApproval: (p) => {
          submitApproval(p).catch(() => { /* surfaced via caller or UI state */ });
        },
      });
    }
    if (s2) {
      eventsView = mountEventsSurface(s2, eventsState, audioMixer, {
        onJumpToFrame: jumpToQaTarget,
      });
    }
    if (s3) {
      probeView = mountProbeSurface(s3, probeController, {
        cards,
        onCommitClick: () => {
          commitProbe().catch(() => { /* surfaced via lastConflict/state */ });
        },
      });
    }
  }

  return {
    framesState,
    eventsState,
    audioMixer,
    probeController,
    cards: Array.isArray(cards) ? cards : [],
    handleEvent,
    selectFrame,
    jumpToQaTarget,
    submitApproval,
    commitProbe,
    connect({ since = eventsState.lastEventId } = {}) {
      sseHandle?.close();
      sseHandle = connectEventsStream({
        baseUrl,
        filmId,
        since,
        lastEventId: eventsState.lastEventId,
        token,
        fetchImpl,
        EventSourceImpl,
        AbortControllerImpl,
        setTimeoutImpl,
        clearTimeoutImpl,
        onOpen: () => {
          eventsState.connected = true;
          eventsView?.render();
        },
        onError: () => {
          eventsState.connected = false;
          eventsView?.render();
        },
        onEvent: handleEvent,
      });
      return sseHandle;
    },
    dispose() {
      sseHandle?.close();
      sseHandle = null;
      probeController.dispose();
      audioMixer.dispose();
    },
  };
}

const HYDRATE_TIMEOUT_MS = 8000;
const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * EXP-PR116-P2-1：从 `GET /v1/films/:id?view=explain` 的响应提取首个（或指定）镜头的 cards 与当前 rev。
 * 响应不合规一律返回 null（调用方回落空 cards 冷启动）；非法卡片条目绝不进入工作台。
 */
export function hydrateFromExplain(body, { shotId = null } = {}) {
  if (!isRecord(body) || body.ok === false || !Array.isArray(body.shots)) return null;
  const shot = body.shots.find((s) => isRecord(s) && s.id === shotId) ?? body.shots.find(isRecord) ?? null;
  if (!shot) return null;
  const cards = Array.isArray(shot.cards)
    ? shot.cards.filter((card) => isRecord(card) && typeof card.use === 'string' && card.use.trim() !== '')
    : [];
  const rev = Number.isInteger(body.rev) && body.rev > 0 ? body.rev : 1;
  return { rev, shotId: typeof shot.id === 'string' && shot.id ? shot.id : 's01', cards };
}

/** 带令牌（如提供）拉取 explain 并限时：水合失败一律返回 null，绝不阻断工作台挂载。 */
async function fetchFilmExplain({ fetchImpl, filmId, token, shotId, timeoutMs }) {
  if (typeof fetchImpl !== 'function') return null;
  const controller = typeof globalThis.AbortController === 'function' ? new globalThis.AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    const headers = token ? { authorization: `Bearer ${token}` } : {};
    const res = await fetchImpl(`/v1/films/${encodeURIComponent(filmId)}?view=explain`, {
      headers,
      ...(controller ? { signal: controller.signal } : {}),
    });
    if (!res?.ok) return null;
    return hydrateFromExplain(await res.json(), { shotId });
  } catch {
    // 网络 / 超时 / 解析失败：Fail-Open 回落到空 cards 冷启动，错误由后续 SSE 与提交路径自行上报。
    return null;
  } finally {
    if (timer != null) clearTimeout(timer);
  }
}

export async function bootstrapBrowserWorkbench({ fetchImpl = globalThis.fetch, hydrateTimeoutMs = HYDRATE_TIMEOUT_MS } = {}) {
  const doc = globalThis.document;
  const rootEl = doc?.getElementById?.('workbench-root');
  if (!rootEl) return null;
  const search = globalThis.location?.search ?? '';
  const params = new URLSearchParams(search);
  const filmId = params.get('film') ?? 'demo';
  const token = params.get('token') ?? '';
  // ?token= 只读一次即从地址栏清洗：不留在历史记录、截图与分享出去的链接里；内存中的 token 继续用于 API 鉴权。
  if (token && params.has('token') && typeof globalThis.history?.replaceState === 'function') {
    params.delete('token');
    const query = params.toString();
    const { pathname = '', hash = '' } = globalThis.location ?? {};
    globalThis.history.replaceState(null, '', `${pathname}${query ? `?${query}` : ''}${hash}`);
  }
  // EXP-PR116-P2-1：先水合再挂载——浏览器直开 /workbench/?film= 不再恒以 cards=[] / rev=1 冷启动。
  const hydrated = filmId
    ? await fetchFilmExplain({ fetchImpl, filmId, token, shotId: params.get('shot'), timeoutMs: hydrateTimeoutMs })
    : null;
  const app = createWorkbenchApp({
    rootEl,
    filmId,
    token,
    fetchImpl,
    ...(hydrated ? { initialRev: hydrated.rev, initialShotId: hydrated.shotId, cards: hydrated.cards } : {}),
  });
  if (filmId) app.connect();
  return app;
}

bootstrapBrowserWorkbench();
