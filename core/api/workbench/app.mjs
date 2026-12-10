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

function bootstrapBrowserWorkbench() {
  const doc = globalThis.document;
  const rootEl = doc?.getElementById?.('workbench-root');
  if (!rootEl) return null;
  const search = globalThis.location?.search ?? '';
  const params = new URLSearchParams(search);
  const filmId = params.get('film') ?? 'demo';
  const token = params.get('token') ?? '';
  const app = createWorkbenchApp({ rootEl, filmId, token });
  if (filmId) app.connect();
  return app;
}

bootstrapBrowserWorkbench();
