// 北冥引擎 · 工作台入口：把「已经出的帧」「试渲」「记录」三块和顶栏接到一起（零 React/R3F/Zustand/Next/Three/node:*）。
// SPDX-License-Identifier: MIT

import { rebaseOverlay, dedupeOverlayOps } from './rebase.mjs';
import { flip } from './dom.mjs';
import { mountTopBar } from './top-bar.mjs';
import { createFramesState, ingestFrameReady, ingestAssetTurntable, ingestApprovalEvent, submitHumanApproval } from './surface-frames.mjs';
import { mountFramesSurface } from './surface-frames-view.mjs';
import { createEventsState, reduceWorkbenchEvent, connectEventsStream, createStemAudioMixer, noteLink } from './surface-events.mjs';
import { mountEventsSurface } from './surface-events-view.mjs';
import { PROBE_DEBOUNCE_MS, applyCommittedOpsToCards, createProbeController } from './surface-probe.mjs';
import { mountProbeSurface } from './surface-probe-view.mjs';

export { rebaseOverlay, dedupeOverlayOps, PROBE_DEBOUNCE_MS };

const FRAMES_RENDER_EVENTS = new Set([
  'frame.ready',
  'asset.fab.ready',
  'approval.requested',
  'approval.resolved',
  'film.rev.bumped',
]);

const DEFAULT_MAX_IMAGE_CACHE_ENTRIES = 64;

/**
 * Fetch protected same-origin `/v1/*` images with Bearer auth into revocable Object URLs.
 * Foreign origins never receive the Bearer token.
 */
export function createAuthImageLoader({
  token = '', baseUrl = '', fetchImpl = globalThis.fetch,
  URLImpl = globalThis.URL, AbortControllerImpl = globalThis.AbortController,
  maxCacheEntries = DEFAULT_MAX_IMAGE_CACHE_ENTRIES,
} = {}) {
  const cleanToken = String(token ?? '').trim();
  const normalizedBaseUrl = String(baseUrl ?? '').trim().replace(/\/+$/, '');
  const cacheLimit = Number.isInteger(maxCacheEntries) && maxCacheEntries > 0
    ? maxCacheEntries
    : DEFAULT_MAX_IMAGE_CACHE_ENTRIES;
  const cache = new Map(), inFlight = new Map(), controllers = new Set(), pinned = new Set();
  let disposed = false;

  function resolveProtectedUrl(rawUrl) {
    if (!cleanToken || typeof rawUrl !== 'string') return null;
    const trimmed = rawUrl.trim();
    if (!trimmed) return null;
    const baseCandidate = normalizedBaseUrl
      || (globalThis.location?.origin && globalThis.location.origin !== 'null' ? globalThis.location.origin : '');
    // 无 baseUrl 时只放行同源 /v1/ 相对路径；有 baseUrl 但不可解析或 origin 不透明（data:/file:/协议相对等）
    // 一律 Fail-Closed，绝不回落成字符串拼接——否则形如 //evil 的 baseUrl 会把 Bearer 带到外站。
    if (!baseCandidate) return trimmed.startsWith('/v1/') ? trimmed : null;
    if (typeof URLImpl !== 'function') return null;
    let parsedBase;
    try { parsedBase = new URLImpl(baseCandidate); }
    catch { return null; }
    const apiOrigin = parsedBase.origin;
    if (!apiOrigin || apiOrigin === 'null') return null;
    try {
      const parsed = new URLImpl(trimmed, `${baseCandidate.replace(/\/+$/, '')}/`);
      return parsed.origin === apiOrigin && parsed.pathname.startsWith('/v1/') ? parsed.href : null;
    } catch {
      return null;
    }
  }

  function revokeUrl(objUrl) {
    if (objUrl && typeof URLImpl?.revokeObjectURL === 'function') URLImpl.revokeObjectURL(objUrl);
  }

  // rev 版本化缓存键：film rev 递增后同一 URL 的图要重新取，不复用旧 rev 的对象 URL。
  function cacheKeyFor(targetUrl, rev) {
    return rev === undefined || rev === null ? targetUrl : `${targetUrl}\u0000rev=${String(rev)}`;
  }

  // 绑定结算后补一轮淘汰：并发期全部 pin 时 setCacheEntry 只能跳过，结算后必须收口，否则缓存永久超限。
  const schedule = typeof queueMicrotask === 'function' ? queueMicrotask : (fn) => { Promise.resolve().then(fn); };

  function evictOverLimit() {
    while (cache.size > cacheLimit) {
      let victim = null;
      for (const [k, url] of cache) { if (!pinned.has(url)) { victim = k; break; } }
      // 全是「已 createObjectURL 但尚未绑定到 img」的 URL：等它们绑定后由补淘汰收口。
      if (victim === null) break;
      const evictedUrl = cache.get(victim);
      cache.delete(victim);
      revokeUrl(evictedUrl);
    }
  }

  function setCacheEntry(key, objUrl) {
    if (cache.has(key)) {
      const prev = cache.get(key);
      cache.delete(key);
      if (prev && prev !== objUrl) revokeUrl(prev);
    }
    cache.set(key, objUrl);
    evictOverLimit();
  }

  function bindImage(img, rawUrl, rev) {
    if (!img || !rawUrl) return Promise.resolve(null);
    const targetUrl = resolveProtectedUrl(rawUrl);
    if (!targetUrl || typeof fetchImpl !== 'function' || typeof URLImpl?.createObjectURL !== 'function') {
      img.src = rawUrl;
      return Promise.resolve(rawUrl);
    }
    const key = cacheKeyFor(targetUrl, rev);
    const cached = cache.get(key);
    if (cached) {
      cache.delete(key);
      cache.set(key, cached);
      img.src = cached;
      return Promise.resolve(cached);
    }
    let pending = inFlight.get(key);
    if (!pending) {
      const ac = typeof AbortControllerImpl === 'function' ? new AbortControllerImpl() : null;
      if (ac) controllers.add(ac);
      pending = Promise.resolve()
        .then(() => fetchImpl(targetUrl, { headers: { authorization: `Bearer ${cleanToken}` }, ...(ac ? { signal: ac.signal } : {}) }))
        .then(async (res) => {
          const blob = res?.ok && !disposed && typeof res.blob === 'function' ? await res.blob() : null;
          if (!blob || disposed) return null;
          const objUrl = URLImpl.createObjectURL(blob);
          pinned.add(objUrl);
          setCacheEntry(key, objUrl);
          return objUrl;
        })
        .catch(() => null)
        .finally(() => { inFlight.delete(key); if (ac) controllers.delete(ac); });
      inFlight.set(key, pending);
    }
    if (img.dataset) img.dataset.authSrc = targetUrl;
    return pending.then((objUrl) => {
      if (objUrl && !disposed) img.src = objUrl;
      if (objUrl) {
        pinned.delete(objUrl);
        // 绑定结算后异步补淘汰：不在绑定同 tick revoke 刚绑上的 URL（此时 img 可能尚未读 blob）。
        if (cache.size > cacheLimit) schedule(evictOverLimit);
      }
      return objUrl;
    });
  }

  function dispose() {
    disposed = true;
    for (const ac of controllers) ac.abort();
    controllers.clear();
    inFlight.clear();
    for (const objUrl of cache.values()) revokeUrl(objUrl);
    cache.clear();
    pinned.clear();
  }

  return { bindImage, dispose, cache };
}

/** 从 `GET /v1/films/:id` 的影片文档里取版面要用的两样：画面宽高比、每个镜头占的整片帧号 [起, 止)。取不到返回 null。 */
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
  return { aspect: width > 0 && height > 0 ? width / height : null, shotRanges };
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
  shotRanges = null,  // Map：镜头号 → 整片帧号 [起, 止)；不给就不限帧号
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
  const audioMixer = createStemAudioMixer({ fps, AudioContextImpl });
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

  let framesView = null;
  let eventsView = null;
  let probeView = null;
  let framesRoot = null;
  let probeRoot = null;
  let topBar = null;
  let sseHandle = null;
  let link = 'wait'; // wait 正在连 / on 连上了 / failed 一次都没连上 / lost 连上过又断了

  const renderTop = () => topBar?.render({ rev: Math.max(framesState.rev, eventsState.rev), link });

  // 帧这一块从没有到有（或反过来）时版面会变：试渲的画面从原来的位置滑到新位置，而不是跳过去。
  function renderFrames() {
    if (!framesView) return;
    const emptyNext = framesState.framesByKey.size === 0 && framesState.turntables.size === 0;
    const emptyNow = framesRoot?.dataset != null && 'empty' in framesRoot.dataset;
    if (emptyNext === emptyNow) framesView.render();
    else flip(probeRoot?.querySelectorAll?.('.wb-view')[0], () => framesView.render());
  }

  function renderAll() {
    renderTop();
    renderFrames();
    eventsView?.render();
    probeView?.render();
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
    onProbeStart: () => probeView?.render(),
    onProbeResult: () => probeView?.render(),
    onProbeError: () => probeView?.render(),
    onCommitResult: (res) => {
      if (res?.ok && Number.isInteger(res.rev)) {
        framesState.rev = Math.max(framesState.rev, res.rev);
        eventsState.rev = Math.max(eventsState.rev, res.rev);
        if (res.shotId && Array.isArray(res.committedOps) && res.committedOps.length > 0) {
          const updated = applyCommittedOpsToCards(cardsForShot(res.shotId), res.shotId, res.committedOps);
          shotCards.set(res.shotId, updated);
          if (probeController.overlay.shotId === res.shotId) probeController.setCards(updated);
        }
      }
      renderAll();
    },
  });

  // 所有换帧、换镜头都走这里。先算出这一次最后落到哪个镜头，再问要不要丢改动；人说不换就返回 false，什么都不动。
  function selectFrame({ shotId, frame }) {
    const targetShotId = shotId != null ? String(shotId) : (framesState.selectedShotId ?? resolvedInitialShotId);
    if (!mayLeaveShot(targetShotId)) return false;
    const cleanFrame = Math.max(0, Math.trunc(Number(frame) || 0));
    if (shotId != null) framesState.selectedShotId = targetShotId;
    framesState.selectedFrame = cleanFrame;
    framesState.hasSelectedFrame = true;
    audioMixer.seekFrame(cleanFrame);
    probeController.selectShot({
      shotId: targetShotId,
      frame: cleanFrame,
      baseRev: Math.max(framesState.rev, eventsState.rev),
      cards: cardsForShot(targetShotId),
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
      probeView?.render();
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
      if (selectionBefore !== selectionAfter && probeController.overlay.ops.length === 0) {
        selectFrame({ shotId: framesState.selectedShotId, frame: framesState.selectedFrame });
        selectedByEvent = true;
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
    if (!selectedByEvent) {
      eventsView?.render();
      if (FRAMES_RENDER_EVENTS.has(type)) renderFrames();
      if (type === 'film.rev.bumped') renderTop();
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
      latestRev: Math.max(framesState.rev, eventsState.rev),
      historyRevs: eventsState.historyRevs,
    });
  }

  if (rootEl) {
    topBar = mountTopBar(rootEl.ownerDocument ?? globalThis.document, filmId);
    renderTop();
    const s1 = rootEl.querySelector?.('#surface-frames') ?? null;
    const s2 = rootEl.querySelector?.('#surface-events') ?? null;
    const s3 = rootEl.querySelector?.('#surface-probe') ?? null;
    framesRoot = s1;
    probeRoot = s3;
    if (s1) {
      framesView = mountFramesSurface(s1, framesState, {
        bindImage: imageLoader.bindImage,
        onSelectFrame: probeAfter(selectFrame),
        // EXP-PR205-P2-1：把 submitApproval 的真实 Promise 结果回传视图层；
        // submitApproval 自身已把异常折叠为 { ok:false }，此处 catch 仅兜底防御。
        onSubmitApproval: (p) => submitApproval(p).catch((err) => ({ ok: false, status: 0, error: err?.message ?? String(err) })),
      });
    }
    if (s2) {
      eventsView = mountEventsSurface(s2, eventsState, {
        onJumpToFrame: probeAfter(jumpToQaTarget),
      });
    }
    if (s3) {
      probeView = mountProbeSurface(s3, probeController, {
        bindImage: imageLoader.bindImage,
        aspect,
        shots: shotList,
        rangeOf,
        onSelectFrame: selectFrame,
        // 提交的结果都落在 stats 上由页面显示：冲突在 lastConflict，别的失败（含请求没发出去）在 lastCommitError。
        onCommitClick: () => commitProbe().catch((err) => {
          probeController.stats.lastCommitError = { ok: false, status: 0, message: err?.message ?? String(err) };
        }),
      });
    }
  }

  return {
    framesState,
    eventsState,
    audioMixer,
    probeController,
    imageLoader,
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
          link = 'on';
          noteLink(eventsState, true, Date.now());
          renderTop();
          eventsView?.render();
        },
        onError: () => {
          eventsState.connected = false;
          link = link === 'on' || link === 'lost' ? 'lost' : 'failed';
          noteLink(eventsState, false, Date.now());
          renderTop();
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
      probeView?.dispose?.();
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
    app.probeController.dispatchProbe().catch(() => { /* 失败原文显示在画面里 */ });
  }
  return app;
}

bootstrapBrowserWorkbench();
