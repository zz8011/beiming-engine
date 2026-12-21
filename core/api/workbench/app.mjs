// 北冥引擎 · 工作台入口：把「已经出的帧」「试渲」「记录」三块和顶栏接到一起（零 React/R3F/Zustand/Next/Three/node:*）。
// SPDX-License-Identifier: MIT

import { rebaseOverlay, dedupeOverlayOps } from './rebase.mjs';
import { flip, isEditableTarget } from './dom.mjs';
import { mountTopBar } from './top-bar.mjs';
import { createFramesState, ingestFrameReady, ingestAssetTurntable, ingestApprovalEvent, submitHumanApproval } from './surface-frames.mjs';
import { mountFramesSurface } from './surface-frames-view.mjs';
import { createEventsState, reduceWorkbenchEvent, connectEventsStream, createStemAudioMixer, noteLink } from './surface-events.mjs';
import { mountEventsSurface } from './surface-events-view.mjs';
import { PROBE_DEBOUNCE_MS, applyCommittedOpsToCards, createProbeController } from './surface-probe.mjs';
import { mountProbeSurface } from './surface-probe-view.mjs';
import { DEFAULT_MAX_IMAGE_CACHE_ENTRIES, createAuthImageLoader } from './image-loader.mjs';
import { filmSpan, parseFps, shotAt } from './surface-strip.mjs';
import { mountStripSurface } from './surface-strip-view.mjs';
import { createReviewState } from './review-state.mjs';
import { mountReviewSurface } from './surface-review-view.mjs';

export { rebaseOverlay, dedupeOverlayOps, PROBE_DEBOUNCE_MS, createAuthImageLoader };

const FRAMES_RENDER_EVENTS = new Set([
  'frame.ready',
  'asset.fab.ready',
  'approval.requested',
  'approval.resolved',
  'film.rev.bumped',
]);
// 连着这么多次连不上才算后台停了：后台只在本机，连不上基本就是进程没了；一两秒的空档只写「正在重连」。
const DOWN_AFTER_MISSES = 3;

/**
 * 事件流又断了一次之后，连接算什么状态：lost 连上过又断了 / failed 一次都没连上 / down 连着几次连不上，当后台停了。
 * 后台回了话（哪怕是拒绝）说明它还在：只有请求根本到不了的才往「停了」上数。
 */
export function linkAfterError({ link, misses }, err) {
  const count = /^SSE HTTP \d/.test(err?.message ?? '') ? 0 : misses + 1;
  if (count >= DOWN_AFTER_MISSES) return { link: 'down', misses: count };
  return { link: link === 'on' || link === 'lost' ? 'lost' : 'failed', misses: count };
}

/** 从 `GET /v1/films/:id` 的影片文档里取版面要用的三样：画面宽高比、帧率、每个镜头占的整片帧号 [起, 止)。取不到返回 null。 */
export function layoutFromFilm(body) {
  const doc = isRecord(body) && body.ok !== false && isRecord(body.doc) ? body.doc : null;
  if (!doc) return null;
  const [width, height] = Array.isArray(doc.output?.size) ? doc.output.size : [];
  const shotRanges = new Map();
  for (const shot of Array.isArray(doc.shots) ? doc.shots : []) {
    if (isRecord(shot) && typeof shot.id === 'string' && shot.id && Number.isInteger(shot.in) && Number.isInteger(shot.out) && shot.out > shot.in) {
      shotRanges.set(shot.id, [shot.in, shot.out]);
    }
  }
  return {
    aspect: width > 0 && height > 0 ? width / height : null,
    size: width > 0 && height > 0 ? [width, height] : null,
    shotRanges,
    fps: parseFps(doc.output?.fps) ?? undefined,
  };
}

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
  initialShotId = null,
  cards = [],
  cardsByShot = null,
  initialSelectedShotId = null,
  aspect = null,      // 画面宽高比（宽 / 高）；不给就等第一张画面到了再定
  size = null,        // 影片输出尺寸 [宽, 高]（修改单导出用）
  shotRanges = null,  // Map：镜头号 → 整片帧号 [起, 止)；不给就不限帧号
  storage,            // 修改单持久化存储（默认浏览器 localStorage）
  clipboardImpl,
  downloadImpl,
  debounceMs = PROBE_DEBOUNCE_MS,
  fetchImpl = globalThis.fetch,
  EventSourceImpl = globalThis.EventSource,
  AudioContextImpl = globalThis.AudioContext || globalThis.webkitAudioContext || null,
  AbortControllerImpl = globalThis.AbortController,
  URLImpl = globalThis.URL,
  maxCacheEntries = DEFAULT_MAX_IMAGE_CACHE_ENTRIES,
  setTimeoutImpl = globalThis.setTimeout,
  clearTimeoutImpl = globalThis.clearTimeout,
  confirmImpl = (message) => globalThis.confirm?.(message),
} = {}) {
  const pinnedShotId = initialSelectedShotId != null && String(initialSelectedShotId) ? String(initialSelectedShotId) : null;
  const resolvedInitialShotId = (initialShotId != null && String(initialShotId))
    ? String(initialShotId)
    : (pinnedShotId ?? 's01');
  const framesState = createFramesState({ filmId, rev: initialRev });
  const eventsState = createEventsState({ filmId, rev: initialRev });
  // 显式指定初始镜头时锁定 Surface 1 选中目标，缺省时由首帧 frame.ready 自动选镜。
  if (pinnedShotId) framesState.selectedShotId = pinnedShotId;
  const audioMixer = createStemAudioMixer({
    fps,
    AudioContextImpl,
    fetchImpl,
    headers: token ? { authorization: `Bearer ${token}` } : null,
    baseUrl,
    URLImpl,
    AbortControllerImpl,
  });
  const imageLoader = createAuthImageLoader({ token, baseUrl, fetchImpl, URLImpl, AbortControllerImpl, maxCacheEntries });

  // 按镜头索引卡片表：传入 cardsByShot 时严格隔离未知镜头；仅传共享 cards 时保留初始副本作兜底，按 shotId 缓存提交结果。
  const fallbackCards = Array.isArray(cards) ? cards : [];
  const hasExplicitShotCards = cardsByShot instanceof Map || isRecord(cardsByShot);
  const shotCards = cardsByShot instanceof Map
    ? new Map(cardsByShot)
    : (isRecord(cardsByShot) ? new Map(Object.entries(cardsByShot)) : new Map());
  const cardsForShot = (shotId) => (shotCards.has(shotId) ? shotCards.get(shotId) : (hasExplicitShotCards ? [] : fallbackCards));

  const rangeOf = (shotId) => (shotRanges instanceof Map ? shotRanges.get(shotId) ?? null : null);
  const shotList = () => [...new Set([...(shotRanges instanceof Map ? shotRanges.keys() : []), ...shotCards.keys()])];

  let framesView = null, eventsView = null, probeView = null, stripView = null, reviewView = null;
  let framesRoot = null, probeRoot = null, topBar = null, sseHandle = null, offGlobalKey = null;
  let link = 'wait'; // wait 正在连 / on 连上了 / failed 一次都没连上 / lost 连上过又断了 / down 连着几次连不上，当后台停了
  let misses = 0;

  const span = filmSpan(shotRanges);
  const currentRev = () => Math.max(framesState.rev, eventsState.rev);
  const renderTop = () => topBar?.render({ rev: currentRev(), link, dirty: dedupeOverlayOps(probeController.overlay.ops).length });
  // 后台停了时顶栏最后画：它负责把能动手的地方冻住，要排在别的块重画之后，新画出来的节点才冻得住。
  const renderProbe = () => { probeView?.render(); stripView?.render(); reviewView?.render(); if (link === 'down') renderTop(); };
  const renderReview = () => { reviewView?.render(); framesView?.render(); probeView?.render(); stripView?.render(); if (link === 'down') renderTop(); };
  const resolvedStorage = storage !== undefined ? storage : (typeof globalThis.window !== 'undefined' ? undefined : null);
  const reviewState = createReviewState({ filmId, ...(resolvedStorage !== undefined ? { storage: resolvedStorage } : {}), onChange: renderReview });

  // 帧这一块从没有到有（或反过来）时版面会变：试渲的画面从原来的位置滑到新位置，而不是跳过去。
  function renderFrames() {
    if (!framesView) return;
    const emptyNext = framesState.framesByKey.size === 0 && framesState.turntables.size === 0;
    const emptyNow = framesRoot?.dataset != null && 'empty' in framesRoot.dataset;
    if (emptyNext === emptyNow) framesView.render();
    else flip(probeRoot?.querySelectorAll?.('.wb-view')[0], () => framesView.render());
  }

  function renderAll() {
    renderFrames();
    eventsView?.render();
    renderProbe();
    renderTop();
  }

  const probeController = createProbeController({
    filmId,
    shotId: resolvedInitialShotId,
    baseRev: initialRev,
    // 帧号是整片的：从这个镜头的第一帧开始，而不是整片的第 0 帧。
    frame: rangeOf(resolvedInitialShotId)?.[0] ?? 0,
    cards: cardsForShot(resolvedInitialShotId),
    baseUrl,
    token,
    debounceMs,
    fetchImpl,
    AbortControllerImpl,
    setTimeoutImpl,
    clearTimeoutImpl,
    onProbeStart: renderProbe,
    onProbeResult: renderProbe,
    onProbeError: renderProbe,
    onCommitResult: (res) => {
      if (res?.ok && Number.isInteger(res.rev)) {
        framesState.rev = Math.max(framesState.rev, res.rev);
        eventsState.rev = Math.max(eventsState.rev, res.rev);
        if (res.shotId && Array.isArray(res.committedOps) && res.committedOps.length > 0) {
          const updated = applyCommittedOpsToCards(cardsForShot(res.shotId), res.shotId, res.committedOps);
          shotCards.set(res.shotId, updated);
          if (probeController.overlay.shotId === res.shotId) probeController.setCards(updated);
          // 提交成了：照新版本重渲这一帧。画面上标的版本跟上，时间条的小图也跟着换成新版本的。
          probeController.scheduleProbe().catch(() => { /* 失败原文显示在画面里 */ });
        }
      }
      renderAll();
    },
  });

  // 所有换帧、换镜头都走这里。先算出这一次最后落到哪个镜头，再问要不要丢改动；人说不换就返回 false，什么都不动。
  function selectFrame({ shotId, frame }, { preserveInFlight = false } = {}) {
    const rawShot = shotId != null ? String(shotId).trim() : '';
    const targetShotId = rawShot || (framesState.selectedShotId ?? resolvedInitialShotId);
    if (!mayLeaveShot(targetShotId)) return false;
    const cleanFrame = Math.max(0, Math.trunc(Number(frame) || 0));
    if (rawShot) framesState.selectedShotId = targetShotId;
    framesState.selectedFrame = cleanFrame;
    framesState.hasSelectedFrame = true;
    audioMixer.seekFrame(cleanFrame);
    probeController.selectShot({
      shotId: targetShotId,
      frame: cleanFrame,
      baseRev: currentRev(),
      cards: cardsForShot(targetShotId),
      preserveInFlight,
    });
    renderAll();
  }

  // 选中没动、只是 rev 变了：把在途 auto-probe 原地换到新 rev 的同一帧上重发，Surface 1 的选中状态不动。
  // 未选帧时 selectedFrame 只是占位 0：走 selectFrame 会把试渲锚到这个镜头范围之外的帧，还把 hasSelectedFrame
  // 置真，本镜头之后的帧再也选不上。
  function reanchorAutoProbe() {
    const shotId = framesState.selectedShotId ?? probeController.overlay.shotId;
    probeController.selectShot({
      shotId,
      frame: framesState.hasSelectedFrame ? framesState.selectedFrame : probeController.overlay.frame,
      baseRev: currentRev(),
      cards: cardsForShot(shotId),
    });
    renderAll();
  }

  function jumpToQaTarget(target) {
    if (!target || typeof target !== 'object') return false;
    return selectFrame({
      shotId: target.shotId ?? framesState.selectedShotId ?? resolvedInitialShotId,
      frame: target.frame ?? 0,
    });
  }

  // 人在页面上点了哪一帧，右边的试渲就跟到哪一帧（走防抖，连点只渲最后一次）。事件自己带来的选帧不跟，免得出片时一帧一渲。
  // 手上有没提交的改动时换镜头会丢掉它们：换之前问一句。没有确认框的环境直接放行。
  function mayLeaveShot(nextShotId) {
    const { overlay } = probeController;
    const count = dedupeOverlayOps(overlay.ops).length;
    if (count === 0 || nextShotId == null || String(nextShotId) === overlay.shotId) return true;
    return confirmImpl?.(`${overlay.shotId} 有 ${count} 处改动还没提交，换到 ${nextShotId} 会丢掉。要换吗？`) !== false;
  }

  function probeAfter(select) {
    return (target) => {
      if (select(target) === false) return false;
      probeController.scheduleProbe().catch(() => { /* 失败原文已经记在 lastProbe 上，显示在画面里 */ });
      renderProbe();
    };
  }

  function handleEvent(rawEvent) {
    const res = reduceWorkbenchEvent(eventsState, rawEvent);
    const { type } = res;
    const payload = rawEvent?.payload ?? {};
    let selectedByEvent = false;
    if (type === 'frame.ready') {
      // 仅当本次 ingest 移动了 Surface 1 选中且 probe 无脏编辑时同步三面目标，保护在编 ops。
      const selectionBefore = framesState.selectedShotId == null
        ? null
        : `${framesState.selectedShotId}:${framesState.selectedFrame}`;
      ingestFrameReady(framesState, payload);
      const selectionAfter = framesState.selectedShotId == null
        ? null
        : `${framesState.selectedShotId}:${framesState.selectedFrame}`;
      const wasAutoProbing = probeController.stats.autoProbing === true;
      const revChangedDuringAuto = wasAutoProbing && probeController.overlay.baseRev !== currentRev();
      if ((selectionBefore !== selectionAfter || revChangedDuringAuto) && probeController.overlay.ops.length === 0) {
        const sameTarget = probeController.overlay.shotId === framesState.selectedShotId
          && probeController.overlay.frame === framesState.selectedFrame
          && probeController.overlay.baseRev === currentRev();
        const ok = selectionBefore === selectionAfter
          ? reanchorAutoProbe()
          : selectFrame(
            { shotId: framesState.selectedShotId, frame: framesState.selectedFrame },
            { preserveInFlight: wasAutoProbing && sameTarget },
          );
        if (ok !== false && wasAutoProbing && !probeController.stats.autoProbing) {
          probeController.dispatchProbe({ auto: true }).catch(() => { /* 失败原文显示在画面里 */ });
          renderProbe();
        }
        selectedByEvent = true;
      }
    } else if (type === 'asset.fab.ready') {
      ingestAssetTurntable(framesState, payload);
    } else if (type === 'approval.requested' || type === 'approval.resolved') {
      ingestApprovalEvent(framesState, type, payload);
    } else if (type === 'film.rev.bumped' && Number.isInteger(payload.rev)) {
      framesState.rev = Math.max(framesState.rev, payload.rev);
    } else if (type === 'audio.stems.ready' && payload.stems) {
      audioMixer.loadStems(payload.stems).catch(() => { /* 失败已记在各轨的 status/error 上；这里只保证事件处理不留 unhandledRejection */ });
    }
    if (!selectedByEvent) {
      eventsView?.render();
      if (FRAMES_RENDER_EVENTS.has(type)) renderFrames();
      if (type === 'film.rev.bumped') { renderTop(); renderProbe(); }
    }
    return res;
  }

  async function submitApproval(params) {
    let res;
    try {
      res = await submitHumanApproval({
        fetchImpl,
        baseUrl,
        token,
        ...params,
        filmId: params?.filmId || filmId,
      });
    } catch (err) {
      // EXP-PR205-P2-1：网络异常也必须把真实结果回传视图层（ok=false），
      // 不得吞成 rejection——否则视图无从区分失败与成功，签名草稿会被误清。
      return { ok: false, status: 0, error: err instanceof Error ? err.message : String(err) };
    }
    if (res.ok) {
      ingestApprovalEvent(framesState, 'approval.resolved', {
        approvalId: params.approvalId,
        kind: params.kind,
        signedBy: params.signedBy,
        status: params.decision === 'approve' ? 'approved' : 'rejected',
      });
      renderAll();
    } else {
      // 失败也要重渲一次 Surface 1：让视图拿到结算信号并原样恢复签名草稿（不吞错）。
      renderFrames();
    }
    return res;
  }

  function commitProbe() {
    return probeController.commit({
      latestRev: currentRev(),
      historyRevs: eventsState.historyRevs,
    });
  }

  const highlightAnnotation = (id) => { if (id) { probeView?.highlightAnnotation?.(id); framesView?.highlightAnnotation?.(id); } };
  const jumpReview = (target) => {
    if (!target || link === 'down') return false;
    const shotId = target.shotId || (span && Number.isInteger(target.frame) ? shotAt(span, target.frame).id : null) || framesState.selectedShotId || resolvedInitialShotId;
    const rawFrame = target.frame ?? rangeOf(shotId)?.[0] ?? 0;
    const bounds = rangeOf(shotId) ?? (span ? [span.lo, span.hi] : null);
    const num = Number.isFinite(Number(rawFrame)) ? Math.trunc(Number(rawFrame)) : 0;
    const frame = bounds ? Math.max(bounds[0], Math.min(bounds[1] - 1, num)) : Math.max(0, num);
    if (selectFrame({ shotId, frame }) === false) return false;
    probeController.scheduleProbe().catch(() => {});
    renderProbe();
    return true;
  };
  const exportContext = () => ({
    film: { id: filmId, baseRev: currentRev(), fps, size, totalFrames: span ? span.hi - span.lo : 0 },
    shots: span ? span.shots : [],
    pendingParamOps: dedupeOverlayOps(probeController.overlay.ops),
    span,
  });

  if (rootEl) {
    const doc = rootEl.ownerDocument ?? globalThis.document;
    topBar = mountTopBar(doc, filmId);
    renderTop();
    const s1 = rootEl.querySelector?.('#surface-frames') ?? null;
    const s2 = rootEl.querySelector?.('#surface-events') ?? null;
    const s3 = rootEl.querySelector?.('#surface-probe') ?? null;
    const s4 = rootEl.querySelector?.('#surface-review') ?? null;
    framesRoot = s1;
    probeRoot = s3;
    if (s1) {
      framesView = mountFramesSurface(s1, framesState, {
        bindImage: imageLoader.bindImage, aspect, reviewState, onSelectFrame: probeAfter(selectFrame),
        // EXP-PR205-P2-1：把 submitApproval 的真实 Promise 结果回传视图层；submitApproval 自身已折叠异常，此处 catch 仅兜底。
        onSubmitApproval: (p) => submitApproval(p).catch((err) => ({ ok: false, status: 0, error: err?.message ?? String(err) })),
      });
    }
    if (s2) eventsView = mountEventsSurface(s2, eventsState, { onJumpToFrame: probeAfter(jumpToQaTarget) });
    if (s3) {
      stripView = mountStripSurface(doc, probeController, {
        span, fps, aspect, filmId, baseUrl, token, fetchImpl, AbortControllerImpl,
        bindImage: imageLoader.bindImage, reviewState, rev: currentRev, down: () => link === 'down',
        onSelectFrame: selectFrame, onSelectAnnotation: highlightAnnotation, refit: () => probeView?.refit?.(),
      });
      probeView = mountProbeSurface(s3, probeController, {
        bindImage: imageLoader.bindImage, aspect, shots: shotList, rangeOf, strip: stripView.el,
        streaming: () => stripView.streaming, rev: currentRev, down: () => link === 'down', reviewState,
        onSelectFrame: selectFrame,
        onCommitClick: () => commitProbe().catch((err) => {
          probeController.stats.lastCommitError = { ok: false, status: 0, message: err?.message ?? String(err) };
        }),
      });
    }
    if (s4) {
      reviewView = mountReviewSurface(s4, {
        reviewState, getExportContext: exportContext, onJump: jumpReview, onSelectAnnotation: highlightAnnotation,
        ...(clipboardImpl !== undefined ? { clipboardImpl } : {}),
        ...(downloadImpl !== undefined ? { downloadImpl } : {}),
        setTimeoutImpl, clearTimeoutImpl,
      });
    }
    if (probeView && typeof doc?.addEventListener === 'function') {
      const onGlobalKey = (ev) => {
        if (!ev || ev.defaultPrevented || ev.isComposing || ev.metaKey || ev.ctrlKey || ev.altKey) return;
        if (link === 'down' || (ev.key !== 'm' && ev.key !== 'M')) return;
        if (isEditableTarget(ev.target) || isEditableTarget(doc.activeElement)) return;
        ev.preventDefault?.();
        probeView.setAnnotating?.(!probeView.annotating);
      };
      doc.addEventListener('keydown', onGlobalKey);
      offGlobalKey = () => doc.removeEventListener?.('keydown', onGlobalKey);
    }
  }

  const syncLinkViews = () => { eventsView?.render(); probeView?.render(); stripView?.render(); reviewView?.render(); renderTop(); };

  return {
    framesState, eventsState, reviewState, audioMixer, probeController, imageLoader,
    get cards() { return probeController.cards; },
    get annotating() { return Boolean(probeView?.annotating); },
    setAnnotating(on) { probeView?.setAnnotating?.(on); },
    handleEvent, selectFrame, jumpToQaTarget, submitApproval, commitProbe,
    connect({ since = eventsState.lastEventId } = {}) {
      sseHandle?.close();
      sseHandle = connectEventsStream({
        baseUrl, filmId, since, lastEventId: eventsState.lastEventId, token,
        fetchImpl, EventSourceImpl, AbortControllerImpl, setTimeoutImpl, clearTimeoutImpl,
        onOpen: () => {
          eventsState.connected = true; misses = 0; link = 'on';
          noteLink(eventsState, true, Date.now());
          syncLinkViews();
        },
        onError: (err) => {
          eventsState.connected = false;
          ({ link, misses } = linkAfterError({ link, misses }, err));
          noteLink(eventsState, false, Date.now(), link === 'down');
          syncLinkViews();
        },
        onEvent: handleEvent,
      });
      return sseHandle;
    },
    dispose() {
      offGlobalKey?.(); offGlobalKey = null;
      sseHandle?.close(); sseHandle = null;
      probeController.dispose();
      stripView?.dispose();
      probeView?.dispose?.();
      framesView?.dispose?.();
      reviewView?.dispose?.();
      reviewState.dispose();
      audioMixer.dispose();
      imageLoader.dispose();
    },
  };
}

const HYDRATE_TIMEOUT_MS = 8000;
const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * 从 `GET /v1/films/:id?view=explain` 提取首个（或指定）镜头的 cards、当前 rev 与按镜头索引的 cardsByShot（Map）。
 * 响应不合规一律返回 null，非法卡片条目直接过滤。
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
  if (!hasId) cardsByShot.set('s01', cards);
  return { rev, shotId: hasId ? shot.id : 's01', cards, cardsByShot };
}

/** 带令牌（如提供）拉取影片的一个视图并限时；失败返回 null，不阻断工作台挂载。 */
async function fetchFilmView({ fetchImpl, filmId, token, view, read, timeoutMs }) {
  if (typeof fetchImpl !== 'function') return null;
  const controller = typeof globalThis.AbortController === 'function' ? new globalThis.AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    const headers = token ? { authorization: `Bearer ${token}` } : {};
    const res = await fetchImpl(`/v1/films/${encodeURIComponent(filmId)}${view ? `?view=${view}` : ''}`, {
      headers,
      ...(controller ? { signal: controller.signal } : {}),
    });
    if (!res?.ok) return null;
    return read(await res.json());
  } catch {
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
  const hasTokenParam = params.has('token');
  const token = params.getAll('token').map((v) => v.trim()).find(Boolean) ?? '';
  const requestedShotId = params.get('shot');
  // 存在 ?token= 即从地址栏彻底清除（含重复/空值项），内存中的 token 继续用于 API 鉴权。
  if (hasTokenParam && typeof globalThis.history?.replaceState === 'function') {
    params.delete('token');
    const query = params.toString();
    const { pathname = '', hash = '' } = globalThis.location ?? {};
    globalThis.history.replaceState(null, '', `${pathname}${query ? `?${query}` : ''}${hash}`);
  }
  // 两样一起取：explain 给卡片和版本，影片文档给画幅和每个镜头的帧号范围。
  const common = { fetchImpl, filmId, token, timeoutMs: hydrateTimeoutMs };
  const [hydrated, layout] = filmId
    ? await Promise.all([
      fetchFilmView({ ...common, view: 'explain', read: (body) => hydrateFromExplain(body, { shotId: requestedShotId }) }),
      fetchFilmView({ ...common, view: '', read: layoutFromFilm }),
    ])
    : [null, null];
  const app = createWorkbenchApp({
    rootEl,
    filmId,
    token,
    fetchImpl,
    ...(layout ?? {}),
    ...(hydrated ? {
      initialRev: hydrated.rev,
      initialShotId: hydrated.shotId,
      cards: hydrated.cards,
      cardsByShot: hydrated.cardsByShot,
      // 仅当 ?shot= 命中水合镜头时锁定初始选中，否则由首帧自动选镜。
      initialSelectedShotId: requestedShotId === hydrated.shotId ? requestedShotId : null,
    } : {}),
  });
  if (filmId) {
    app.connect();
    // 打开就先渲一帧：进来看到的是当前画面，不是一块空画框。
    app.probeController.dispatchProbe({ auto: true }).catch(() => { /* 失败原文显示在画面里 */ });
  }
  return app;
}

bootstrapBrowserWorkbench();
