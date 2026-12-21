// 北冥引擎 · 工作台 6 轨整数帧锁定 WebAudio 分轨混音器（vo/music/amb/fx/foley/ui，零外部依赖）。
// SPDX-License-Identifier: MIT

import { resolveProtectedUrl } from './image-loader.mjs';

export const AUDIO_STEM_TRACKS = Object.freeze(['vo', 'music', 'amb', 'fx', 'foley', 'ui']);

/**
 * Integer-frame-locked 6-track WebAudio stem mixer (`vo/music/amb/fx/foley/ui`).
 * `headers` only rides along on same-origin `/v1/` stems (Same-Origin /v1/ Bearer Guard shared with the image loader).
 */
export function createStemAudioMixer({
  fps = 24,
  AudioContextImpl = globalThis.AudioContext || globalThis.webkitAudioContext || null,
  fetchImpl = globalThis.fetch,
  decodeAudioDataImpl = null,
  headers = null,
  baseUrl = '',
  URLImpl = globalThis.URL,
  AbortControllerImpl = globalThis.AbortController,
} = {}) {
  const safeFps = Number(fps) > 0 ? Number(fps) : 24;
  let currentFrame = 0;
  let playing = false;
  let disposed = false;
  let playStartSeconds = 0;
  let playStartCtxTime = 0;
  let ctx = null;
  const inFlightFetches = new Map();
  const tracks = new Map(
    AUDIO_STEM_TRACKS.map((name) => [name, {
      name, url: null, buffer: null, sourceNode: null, gainNode: null,
      status: 'idle', error: null, muted: false, solo: false, gain: 1, loadSeq: 0, pendingLoad: null, fetchEntry: null,
    }]),
  );

  function acquireSharedFetch(key, targetUrl, reqHeaders) {
    const existing = inFlightFetches.get(key);
    if (existing) {
      existing.refs += 1;
      return existing;
    }
    const ac = typeof AbortControllerImpl === 'function' ? new AbortControllerImpl() : null;
    const init = (reqHeaders || ac)
      ? { ...(reqHeaders ? { headers: reqHeaders } : {}), ...(ac ? { signal: ac.signal } : {}) }
      : undefined;
    if (typeof fetchImpl !== 'function') {
      return { key, ac, refs: 1, promise: null, settled: true, hasSyncError: true, syncError: new Error('fetch unavailable') };
    }
    let maybeRes;
    try {
      maybeRes = fetchImpl(targetUrl, init);
    } catch (err) {
      return { key, ac, refs: 1, promise: null, settled: true, hasSyncError: true, syncError: err };
    }
    const entry = { key, ac, refs: 1, promise: null, settled: false, hasSyncError: false, syncError: null };
    inFlightFetches.set(key, entry);
    const rawPromise = (async () => {
      const res = await maybeRes;
      if (!res?.ok) throw new Error(`HTTP ${res?.status ?? 'error'}`);
      return res.arrayBuffer();
    })();
    entry.promise = rawPromise;
    const cleanup = () => {
      entry.settled = true;
      if (inFlightFetches.get(key) === entry) inFlightFetches.delete(key);
    };
    rawPromise.then(cleanup, cleanup);
    return entry;
  }

  function releaseSharedFetch(tr, onlyEntry = null) {
    const entry = tr.fetchEntry;
    if (!entry || (onlyEntry && entry !== onlyEntry)) return;
    tr.fetchEntry = null;
    entry.refs -= 1;
    if (entry.refs <= 0) {
      if (inFlightFetches.get(entry.key) === entry) inFlightFetches.delete(entry.key);
      if (!entry.settled) {
        try { entry.ac?.abort?.(); } catch { /* 已中止 */ }
      }
    }
  }

  function anySolo() {
    for (const tr of tracks.values()) if (tr.solo) return true;
    return false;
  }

  function effectiveGain(name) {
    const tr = tracks.get(name);
    if (!tr || tr.muted) return 0;
    if (anySolo() && !tr.solo) return 0;
    return Math.max(0, Math.min(2, tr.gain));
  }

  function syncAudioNodes() {
    for (const tr of tracks.values()) {
      if (tr.gainNode?.gain) tr.gainNode.gain.value = effectiveGain(tr.name);
    }
  }

  function stopSource(tr) {
    const src = tr.sourceNode;
    if (!src) return;
    tr.sourceNode = null;
    try { src.stop?.(); } catch { /* 已停止 */ }
    try { src.disconnect?.(); } catch { /* 已断开 */ }
  }

  function ensureAudioContext() {
    if (disposed) return null;
    if (!ctx && typeof AudioContextImpl === 'function') {
      ctx = new AudioContextImpl();
      for (const tr of tracks.values()) {
        if (typeof ctx.createGain === 'function') {
          tr.gainNode = ctx.createGain();
          tr.gainNode.connect?.(ctx.destination);
        }
      }
      syncAudioNodes();
    }
    return ctx;
  }

  function startTrackSource(tr, activeCtx, offsetSeconds) {
    stopSource(tr);
    if (!activeCtx || !tr.buffer || typeof activeCtx.createBufferSource !== 'function') return;
    const dur = Number(tr.buffer.duration);
    if (Number.isFinite(dur) && dur <= offsetSeconds) return;
    const src = activeCtx.createBufferSource();
    src.buffer = tr.buffer;
    src.connect?.(tr.gainNode ?? activeCtx.destination);
    src.onended = () => {
      if (tr.sourceNode === src) {
        tr.sourceNode = null;
        try { src.disconnect?.(); } catch { /* 已断开 */ }
      }
    };
    src.start?.(0, Math.max(0, offsetSeconds));
    tr.sourceNode = src;
  }

  function currentPlaybackSeconds(activeCtx) {
    const nowCtx = Number(activeCtx?.currentTime);
    const elapsed = Number.isFinite(nowCtx) ? Math.max(0, nowCtx - playStartCtxTime) : 0;
    return playStartSeconds + elapsed;
  }

  return {
    fps: safeFps,
    frameToSeconds(frame) {
      const f = Math.max(0, Math.trunc(Number(frame) || 0));
      return f / safeFps;
    },
    seekFrame(frame) {
      currentFrame = Math.max(0, Math.trunc(Number(frame) || 0));
      const seconds = currentFrame / safeFps;
      if (playing && !disposed) {
        const activeCtx = ensureAudioContext();
        playStartSeconds = seconds;
        playStartCtxTime = Number.isFinite(Number(activeCtx?.currentTime)) ? Number(activeCtx.currentTime) : 0;
        for (const tr of tracks.values()) startTrackSource(tr, activeCtx, seconds);
      }
      return { frame: currentFrame, seconds };
    },
    play(fromFrame) {
      if (disposed) return { playing: false, frame: currentFrame, seconds: currentFrame / safeFps };
      if (fromFrame !== undefined) currentFrame = Math.max(0, Math.trunc(Number(fromFrame) || 0));
      const activeCtx = ensureAudioContext();
      try { activeCtx?.resume?.()?.catch?.(() => {}); } catch { /* 忽略恢复失败 */ }
      playing = true;
      const seconds = currentFrame / safeFps;
      playStartSeconds = seconds;
      playStartCtxTime = Number.isFinite(Number(activeCtx?.currentTime)) ? Number(activeCtx.currentTime) : 0;
      for (const tr of tracks.values()) startTrackSource(tr, activeCtx, seconds);
      return { playing: true, frame: currentFrame, seconds };
    },
    pause() {
      playing = false;
      for (const tr of tracks.values()) stopSource(tr);
      return { playing: false, frame: currentFrame, seconds: currentFrame / safeFps };
    },
    loadStems(stemsMap = {}) {
      const tasks = AUDIO_STEM_TRACKS.map((name) => {
        const tr = tracks.get(name);
        if (disposed) return Promise.resolve({ name, ok: false, status: 'idle', url: null });
        const rawUrl = stemsMap?.[name] ?? null;
        const nextUrl = rawUrl ? String(rawUrl).trim() || null : null;
        const urlChanged = tr.url !== nextUrl;
        if (!urlChanged && nextUrl && tr.status === 'ready' && tr.buffer) {
          return Promise.resolve({ name, ok: true, status: 'ready', url: nextUrl });
        }
        if (!urlChanged && nextUrl && tr.status === 'loading' && tr.pendingLoad) {
          return tr.pendingLoad;
        }
        tr.url = nextUrl;
        const seq = ++tr.loadSeq;
        tr.pendingLoad = null;
        releaseSharedFetch(tr);
        stopSource(tr);
        if (urlChanged || !nextUrl) {
          tr.buffer = null;
          tr.error = null;
        }
        if (!nextUrl) {
          tr.status = 'idle';
          return Promise.resolve({ name, ok: true, status: 'idle', url: null });
        }
        tr.status = 'loading';
        tr.error = null;
        // 分轨地址来自 SSE，可能指向外站：只有同源 /v1/ 地址才带 headers，其余按原地址匿名取。
        const protectedUrl = resolveProtectedUrl(nextUrl, { baseUrl, URLImpl });
        const targetUrl = protectedUrl ?? nextUrl;
        const reqHeaders = protectedUrl && headers ? headers : null;
        const fetchKey = `${Boolean(reqHeaders)}\n${targetUrl}`;
        const fetchEntry = acquireSharedFetch(fetchKey, targetUrl, reqHeaders);
        tr.fetchEntry = fetchEntry;
        let settled = false;
        const loadTask = (async () => {
          try {
            if (fetchEntry.hasSyncError) throw fetchEntry.syncError;
            const rawBuf = await fetchEntry.promise;
            releaseSharedFetch(tr, fetchEntry);
            if (disposed || tr.loadSeq !== seq) return { name, ok: false, stale: true, status: tr.status, url: nextUrl };
            const buf = typeof rawBuf?.slice === 'function' ? rawBuf.slice(0) : rawBuf;
            const activeCtx = ensureAudioContext();
            const decoded = decodeAudioDataImpl
              ? await decodeAudioDataImpl(buf, activeCtx)
              : await activeCtx?.decodeAudioData?.(buf);
            if (disposed || tr.loadSeq !== seq) return { name, ok: false, stale: true, status: tr.status, url: nextUrl };
            if (!decoded) throw new Error('decodeAudioData returned empty buffer');
            tr.buffer = decoded;
            tr.status = 'ready';
            tr.error = null;
            if (playing) {
              const playCtx = activeCtx ?? ensureAudioContext();
              startTrackSource(tr, playCtx, currentPlaybackSeconds(playCtx));
            }
            return { name, ok: true, status: 'ready', url: nextUrl };
          } catch (err) {
            if (disposed || tr.loadSeq !== seq) return { name, ok: false, stale: true, status: tr.status, url: nextUrl };
            tr.buffer = null;
            tr.status = 'error';
            tr.error = String(err?.message ?? err);
            return { name, ok: false, status: 'error', url: nextUrl, error: tr.error };
          } finally {
            // 这段可能在首个 await 之前就同步跑到（fetchImpl 缺失或同步抛错）：此刻 loadTask 还没初始化，
            // 不能引用它；只按序号认领，免得清掉更晚一次加载挂上的 Promise。
            settled = true;
            releaseSharedFetch(tr, fetchEntry);
            if (tr.loadSeq === seq) tr.pendingLoad = null;
          }
        })();
        if (!settled && tr.loadSeq === seq) tr.pendingLoad = loadTask;
        return loadTask;
      });
      return Promise.all(tasks);
    },
    ensureAudioContext,
    setMuted(name, muted) { const tr = tracks.get(name); if (tr) { tr.muted = Boolean(muted); syncAudioNodes(); } },
    setSolo(name, solo) { const tr = tracks.get(name); if (tr) { tr.solo = Boolean(solo); syncAudioNodes(); } },
    setGain(name, gain) { const tr = tracks.get(name); if (tr) { tr.gain = Math.max(0, Math.min(2, Number(gain) || 0)); syncAudioNodes(); } },
    effectiveGain,
    getSnapshot() {
      return {
        fps: safeFps, frame: currentFrame, seconds: currentFrame / safeFps, playing,
        tracks: AUDIO_STEM_TRACKS.map((name) => {
          const tr = tracks.get(name);
          return {
            name, url: tr.url, status: tr.status, error: tr.error, loaded: Boolean(tr.buffer),
            muted: tr.muted, solo: tr.solo, gain: tr.gain, effectiveGain: effectiveGain(name),
          };
        }),
      };
    },
    dispose() {
      disposed = true;
      playing = false;
      for (const tr of tracks.values()) {
        tr.loadSeq += 1;
        tr.pendingLoad = null;
        releaseSharedFetch(tr);
        stopSource(tr);
        try { tr.gainNode?.disconnect?.(); } catch { /* 已断开 */ }
        tr.gainNode = null;
        tr.buffer = null;
      }
      ctx?.close?.();
      ctx = null;
    },
  };
}
