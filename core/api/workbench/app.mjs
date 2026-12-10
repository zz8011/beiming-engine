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
  cardsByShot = null,
  initialSelectedShotId = null,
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
  // 显式初始选中镜头（如 ?shot=）：Surface 1 选中与水合目标对齐，首个无关镜头的 frame.ready 不再劫持目标；
  // 缺省（null）保留「首帧 frame.ready 自动选镜」的既有行为。
  if (initialSelectedShotId != null && String(initialSelectedShotId)) framesState.selectedShotId = String(initialSelectedShotId);
  const audioMixer = createStemAudioMixer({ fps, AudioContextImpl });

  // P1-1：按镜头索引的卡片表（Map / 普通对象）。未提供时沿用旧语义——同一份 cards 对所有镜头生效；
  // 提供后切镜即换本镜头卡片，未知镜头回落空表单，绝不拿 A 镜头卡片往 B 镜头写补丁。
  const shotCards = cardsByShot instanceof Map
    ? new Map(cardsByShot)
    : (isRecord(cardsByShot) ? new Map(Object.entries(cardsByShot)) : null);
  const cardsForShot = (shotId) => (shotCards ? (shotCards.get(shotId) ?? []) : cards);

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
    cards: cardsForShot(initialShotId),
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
    const targetShotId = framesState.selectedShotId ?? initialShotId;
    probeController.selectShot({
      shotId: targetShotId,
      frame: cleanFrame,
      baseRev: Math.max(framesState.rev, eventsState.rev),
      // 切镜同步换卡片：表单控件、准星相机卡与提交目标 shotId 严格同源。
      cards: cardsForShot(targetShotId),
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
      // 表单卡片直接读 probeController.cards（见 mountProbeSurface），与提交目标同源，不再另存一份静态数组。
      probeView = mountProbeSurface(s3, probeController, {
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
    // 当前镜头的卡片：与 probeController / Surface 3 表单严格同源，随切镜同步更换。
    get cards() {
      return probeController.cards;
    },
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
 * EXP-PR116-P2-1：从 `GET /v1/films/:id?view=explain` 的响应提取首个（或指定）镜头的 cards 与当前 rev，
 * 并带上按镜头索引的卡片表 cardsByShot（Map，镜头 ID 不经原型链查表）供切镜同步换卡片。
 * 响应不合规一律返回 null（调用方回落空 cards 冷启动）；非法卡片条目绝不进入工作台。
 */
export function hydrateFromExplain(body, { shotId = null } = {}) {
  if (!isRecord(body) || body.ok === false || !Array.isArray(body.shots)) return null;
  const validCards = (list) => (Array.isArray(list)
    ? list.filter((card) => isRecord(card) && typeof card.use === 'string' && card.use.trim() !== '')
    : []);
  const shots = body.shots.filter(isRecord);
  const shot = shots.find((entry) => entry.id === shotId) ?? shots[0] ?? null;
  if (!shot) return null;
  const cards = validCards(shot.cards);
  const rev = Number.isInteger(body.rev) && body.rev > 0 ? body.rev : 1;
  const hasId = typeof shot.id === 'string' && Boolean(shot.id);
  const cardsByShot = new Map(shots.flatMap((entry) => (typeof entry.id === 'string' && entry.id ? [[entry.id, validCards(entry.cards)]] : [])));
  // 无合法 ID 的镜头无法按镜头索引：沿用旧归并口径，把水合出的卡片记在 s01 下。
  if (!hasId) cardsByShot.set('s01', cards);
  return { rev, shotId: hasId ? shot.id : 's01', cards, cardsByShot };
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
  const requestedShotId = params.get('shot');
  // ?token= 只读一次即从地址栏清洗：不留在历史记录、截图与分享出去的链接里；内存中的 token 继续用于 API 鉴权。
  if (token && params.has('token') && typeof globalThis.history?.replaceState === 'function') {
    params.delete('token');
    const query = params.toString();
    const { pathname = '', hash = '' } = globalThis.location ?? {};
    globalThis.history.replaceState(null, '', `${pathname}${query ? `?${query}` : ''}${hash}`);
  }
  // EXP-PR116-P2-1：先水合再挂载——浏览器直开 /workbench/?film= 不再恒以 cards=[] / rev=1 冷启动。
  const hydrated = filmId
    ? await fetchFilmExplain({ fetchImpl, filmId, token, shotId: requestedShotId, timeoutMs: hydrateTimeoutMs })
    : null;
  const app = createWorkbenchApp({
    rootEl,
    filmId,
    token,
    fetchImpl,
    ...(hydrated ? {
      initialRev: hydrated.rev,
      initialShotId: hydrated.shotId,
      cards: hydrated.cards,
      cardsByShot: hydrated.cardsByShot,
      // 只有 ?shot= 确实命中水合镜头才固定初始选中，首个无关镜头的 frame.ready 不得劫持它；否则保留首帧自动选镜。
      initialSelectedShotId: requestedShotId === hydrated.shotId ? requestedShotId : null,
    } : {}),
  });
  if (filmId) app.connect();
  return app;
}

bootstrapBrowserWorkbench();
