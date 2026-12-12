// 北冥引擎 · Workbench Surface 2：SSE workbench/events/1.0 实时遥测、ShotRenderReceipt 计时、QA 违规直跳与 6 轨整数帧音频。
// SPDX-License-Identifier: MIT
// 做法参考 pascalorg/editor@470a4857:packages/viewer/src/lib/perf-actions.ts

export const SSE_PROTOCOL = 'workbench/events/1.0';

export const WORKBENCH_EVENT_TYPES = Object.freeze([
  'agent.tool.start',
  'agent.tool.end',
  'film.rev.bumped',
  'job.state',
  'farm.slice.progress',
  'frame.ready',
  'receipt.recorded',
  'asset.fab.ready',
  'qa.verdict',
  'audio.stems.ready',
  'approval.requested',
  'approval.resolved',
]);

export const AUDIO_STEM_TRACKS = Object.freeze(['vo', 'music', 'amb', 'fx', 'foley', 'ui']);

/**
 * Build SSE subscription URL with monotonic `since` cursor.
 */
export function buildEventsUrl({ baseUrl = '', filmId = '', since = 0 } = {}) {
  const seq = Math.max(0, Math.trunc(Number(since) || 0));
  return `${baseUrl}/v1/films/${encodeURIComponent(String(filmId))}/events?since=${seq}`;
}

/**
 * Create initial Surface 2 state.
 */
export function createEventsState({ filmId = '', rev = 1, lastEventId = 0 } = {}) {
  return {
    filmId,
    rev,
    lastEventId: Math.max(0, Math.trunc(Number(lastEventId) || 0)),
    connected: false,
    eventCount: 0,
    toolCalls: [],
    historyRevs: [],
    jobs: new Map(),
    farmSlices: new Map(),
    framesReadyCount: 0,
    receipts: [],
    assetsReady: [],
    qaVerdicts: [],
    qaJumpTargets: [],
    audioMix: null,
    approvals: new Map(),
  };
}

/**
 * Extract clickable frame jump targets from `qa.verdict` payloads (Layer-A/L1-L4 + 5-dim Critic).
 */
export function extractQaJumpTargets(verdict = {}) {
  const targets = [];
  const layer = String(verdict.layer ?? 'qa');
  const gate = String(verdict.gate ?? 'default');
  const defaultShot = verdict.shotId ?? null;

  const pushFrame = (frame, meta) => {
    const f = Math.trunc(Number(frame));
    if (!Number.isFinite(f) || f < 0) return;
    targets.push({
      frame: f,
      shotId: meta.shotId ?? defaultShot,
      layer,
      gate,
      code: meta.code ?? null,
      dimension: meta.dimension ?? null,
      severity: meta.severity ?? 'error',
      message: meta.message ?? '',
      fix: meta.fix ?? null,
    });
  };

  for (const diag of Array.isArray(verdict.diagnostics) ? verdict.diagnostics : []) {
    if (!diag || typeof diag !== 'object') continue;
    const frames = Array.isArray(diag.atFrames)
      ? diag.atFrames
      : (diag.frame != null ? [diag.frame] : []);
    for (const f of frames) {
      pushFrame(f, {
        shotId: diag.shotId ?? defaultShot,
        code: diag.code,
        dimension: diag.dimension ?? null,
        severity: diag.severity ?? 'error',
        message: diag.message ?? diag.at ?? '',
        fix: diag.fix ?? null,
      });
    }
  }

  const criticEntries = [
    ...(Array.isArray(verdict.dimensions) ? verdict.dimensions : []),
    ...(Array.isArray(verdict.violations) ? verdict.violations : []),
  ];
  for (const item of criticEntries) {
    if (!item || typeof item !== 'object') continue;
    const frames = Array.isArray(item.atFrames)
      ? item.atFrames
      : (item.frame != null ? [item.frame] : []);
    for (const f of frames) {
      pushFrame(f, {
        shotId: item.shotId ?? defaultShot,
        code: item.code ?? `critic.${item.dimension ?? 'issue'}`,
        dimension: item.dimension ?? item.name ?? null,
        severity: item.severity ?? (item.ok === false ? 'error' : 'warn'),
        message: item.message ?? item.summary ?? '',
        fix: item.fix ?? null,
      });
    }
  }
  return targets;
}

/**
 * Format a `shot-render-receipt/1.0` object into stacked per-Pass GPU timing bars.
 */
export function formatReceiptBreakdown(receipt = {}) {
  const passesRaw = receipt.gpuPassesMs && typeof receipt.gpuPassesMs === 'object'
    ? receipt.gpuPassesMs
    : {};
  const entries = Object.entries(passesRaw)
    .map(([name, ms]) => ({ name, ms: Math.max(0, Number(ms) || 0) }))
    .filter((p) => p.ms > 0);
  const sumPasses = entries.reduce((acc, p) => acc + p.ms, 0);
  const gpuTotalMs = Math.max(sumPasses, Number(receipt.timingMs?.gpuTotalMs) || 0);
  const denom = gpuTotalMs > 0 ? gpuTotalMs : 1;
  return {
    receiptId: receipt.receiptId ?? receipt.jobId ?? 'rcpt_unknown',
    shotId: receipt.shotId ?? 's01',
    frameRange: Array.isArray(receipt.frameRange)
      ? receipt.frameRange
      : (Number.isInteger(receipt.frame) ? [receipt.frame, receipt.frame] : [0, 0]),
    backend: receipt.backendId ?? receipt.backend ?? 'unknown',
    outcome: receipt.outcome ?? 'settled',
    gpuTotalMs,
    wallTotalMs: Number(receipt.timingMs?.wallTotalMs) || gpuTotalMs,
    vramPeakMB: Number(receipt.gpuCounters?.vramPeakMB) || 0,
    stateKeyHit: Boolean(receipt.cache?.stateKeyHit),
    passes: entries.map((p) => ({
      name: p.name,
      ms: p.ms,
      pct: Number(((p.ms / denom) * 100).toFixed(1)),
    })),
  };
}

/**
 * Pure deterministic reducer for all 10 `workbench/events/1.0` SSE event families.
 */
export function reduceWorkbenchEvent(state, rawEvent = {}) {
  const type = String(rawEvent.type ?? '');
  const payload = rawEvent.payload && typeof rawEvent.payload === 'object' ? rawEvent.payload : {};
  const seqCandidate = Number(rawEvent.seq ?? rawEvent.id);
  const seq = Number.isFinite(seqCandidate) && seqCandidate > 0 ? Math.trunc(seqCandidate) : state.lastEventId + 1;
  if (seq > state.lastEventId) state.lastEventId = seq;
  state.eventCount += 1;

  let handled = true;
  switch (type) {
    case 'agent.tool.start':
    case 'agent.tool.end':
      state.toolCalls.push({
        seq,
        phase: type === 'agent.tool.start' ? 'start' : 'end',
        verb: payload.verb ?? 'unknown',
        requestId: payload.requestId ?? null,
        ok: payload.ok ?? null,
        errorCode: payload.errorCode ?? null,
        refusalKeep: payload.refusalKeep ?? null,
        tokens: Number(payload.tokens) || 0,
        wallMs: Number(payload.wallMs) || 0,
      });
      break;
    case 'film.rev.bumped': {
      const nextRev = Number.isInteger(payload.rev) ? payload.rev : state.rev + 1;
      state.rev = Math.max(state.rev, nextRev);
      state.historyRevs.push({
        seq,
        prevRev: payload.prevRev ?? nextRev - 1,
        rev: nextRev,
        lockSha256: payload.lockSha256 ?? null,
        ops: Array.isArray(payload.ops) ? payload.ops : [],
        touchedShots: Array.isArray(payload.touchedShots) ? payload.touchedShots : [],
        actor: payload.actor ?? 'agent',
      });
      break;
    }
    case 'job.state': {
      const jobId = String(payload.jobId ?? `job_${seq}`);
      state.jobs.set(jobId, { ...state.jobs.get(jobId), ...payload, jobId, seq });
      break;
    }
    case 'farm.slice.progress': {
      const sliceKey = `${payload.jobId ?? 'job'}:${payload.sliceId ?? payload.workerNode ?? seq}`;
      state.farmSlices.set(sliceKey, { ...payload, sliceKey, seq });
      break;
    }
    case 'frame.ready':
      state.framesReadyCount += 1;
      break;
    case 'receipt.recorded':
      state.receipts.push(formatReceiptBreakdown(payload));
      break;
    case 'asset.fab.ready':
      state.assetsReady.push({
        seq,
        assetRef: payload.assetRef ?? '',
        geometryHash: payload.geometryHash ?? null,
        manifoldOk: Boolean(payload.manifoldOk),
        projQaScore: payload.projQaScore ?? null,
      });
      break;
    case 'qa.verdict': {
      const jumps = extractQaJumpTargets(payload);
      state.qaVerdicts.push({
        seq,
        layer: payload.layer ?? 'qa',
        gate: payload.gate ?? 'default',
        ok: Boolean(payload.ok),
        jumpCount: jumps.length,
        dimensions: Array.isArray(payload.dimensions) ? payload.dimensions : null,
      });
      state.qaJumpTargets.push(...jumps);
      break;
    }
    case 'audio.stems.ready':
      state.audioMix = {
        rev: payload.rev ?? state.rev,
        durationFrames: Math.max(0, Math.trunc(Number(payload.durationFrames) || 0)),
        stems: payload.stems && typeof payload.stems === 'object' ? { ...payload.stems } : {},
        peaksUrl: payload.peaksUrl ?? null,
        onsetsFrames: Array.isArray(payload.onsetsFrames) ? [...payload.onsetsFrames] : [],
        lufs: payload.lufs ?? null,
        truePeakDb: payload.truePeakDb ?? null,
      };
      break;
    case 'approval.requested':
    case 'approval.resolved': {
      const aid = String(payload.approvalId ?? `apr_${seq}`);
      state.approvals.set(aid, { ...payload, approvalId: aid, phase: type, seq });
      break;
    }
    default:
      handled = false;
  }

  return { state, type, seq, handled };
}

/**
 * Subscribe to `GET /v1/films/{id}/events?since=<seq>` with `Last-Event-ID` resume.
 */
export function connectEventsStream({
  baseUrl = '',
  filmId,
  since = 0,
  lastEventId = null,
  token = '',
  fetchImpl = globalThis.fetch,
  EventSourceImpl = globalThis.EventSource,
  AbortControllerImpl = globalThis.AbortController,
  setTimeoutImpl = globalThis.setTimeout,
  clearTimeoutImpl = globalThis.clearTimeout,
  reconnectMs = 1000,
  onEvent,
  onOpen,
  onError,
} = {}) {
  let cursor = Math.max(Math.trunc(Number(since) || 0), Math.trunc(Number(lastEventId) || 0));
  const url = buildEventsUrl({ baseUrl, filmId, since: cursor });
  const dispatchFrame = (rawData, rawLastEventId, fallbackType = 'message') => {
    let parsed;
    try { parsed = typeof rawData === 'string' ? JSON.parse(rawData) : (rawData ?? {}); } catch { parsed = {}; }
    const hasId = (typeof rawLastEventId === 'string' && rawLastEventId.trim() !== '') || Number.isFinite(rawLastEventId);
    const idCand = hasId ? rawLastEventId : (parsed.seq ?? parsed.id);
    const idNum = idCand === null || idCand === undefined || typeof idCand === 'boolean' || typeof idCand === 'object'
      || (typeof idCand === 'string' && idCand.trim() === '') ? Number.NaN : Number(idCand);
    if (Number.isFinite(idNum) && idNum > cursor) cursor = Math.trunc(idNum);
    onEvent?.({
      seq: Number.isFinite(idNum) ? Math.trunc(idNum) : cursor,
      type: parsed.type ?? fallbackType,
      payload: parsed.payload ?? parsed,
    });
  };

  const cleanToken = typeof token === 'string' ? token.trim() : '';
  const cursorHeaders = () => (cursor > 0 ? { 'Last-Event-ID': String(cursor) } : {});
  if (cleanToken) {
    const authHeaders = () => ({ Accept: 'text/event-stream', Authorization: `Bearer ${cleanToken}`, ...cursorHeaders() });
    if (typeof fetchImpl !== 'function') return { url, headers: authHeaders(), getLastEventId: () => cursor, close() {} };
    let closed = false, attempt = 0, retryTimer = null, activeController = null, activeReader = null;
    let retryMs = Math.max(50, Number(reconnectMs) || 1000);
    const scheduleReconnect = () => {
      if (closed || retryTimer != null) return;
      const delay = Math.min(30000, retryMs * (2 ** Math.min(attempt, 5)));
      attempt += 1;
      retryTimer = setTimeoutImpl(() => { retryTimer = null; if (!closed) void startFetchStream(); }, delay);
    };
    const startFetchStream = async () => {
      if (closed) return;
      const controller = typeof AbortControllerImpl === 'function' ? new AbortControllerImpl() : null;
      activeController = controller;
      let reader = null;
      try {
        const res = await fetchImpl(buildEventsUrl({ baseUrl, filmId, since: cursor }), {
          method: 'GET', headers: authHeaders(), ...(controller ? { signal: controller.signal } : {}),
        });
        if (closed || !res?.ok || typeof res.body?.getReader !== 'function') {
          res?.body?.cancel?.().catch(() => {});
          if (!closed) { onError?.(new Error(`SSE HTTP ${res?.status ?? 'error'}`)); scheduleReconnect(); }
          return;
        }
        attempt = 0;
        onOpen?.();
        reader = res.body.getReader();
        activeReader = reader;
        const decoder = new TextDecoder();
        let buf = '', dataLines = [], eventType = '', frameId;
        const processLine = (line) => {
          if (line === '') {
            if (dataLines.length > 0) dispatchFrame(dataLines.join('\n'), frameId, eventType || 'message');
            dataLines = []; eventType = ''; frameId = undefined;
            return;
          }
          if (line.startsWith(':')) return;
          const colon = line.indexOf(':');
          const field = colon === -1 ? line : line.slice(0, colon);
          let val = colon === -1 ? '' : line.slice(colon + 1);
          if (val.startsWith(' ')) val = val.slice(1);
          if (field === 'data') dataLines.push(val);
          else if (field === 'event') eventType = val;
          else if (field === 'id' && !val.includes('\0')) frameId = val;
          else if (field === 'retry' && /^\d+$/.test(val)) retryMs = Math.max(50, Number(val));
        };
        while (!closed) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += typeof value === 'string' ? value : decoder.decode(value, { stream: true });
          for (let nl; !closed && (nl = buf.indexOf('\n')) !== -1;) {
            const raw = buf.slice(0, nl);
            buf = buf.slice(nl + 1);
            processLine(raw.endsWith('\r') ? raw.slice(0, -1) : raw);
          }
        }
        if (!closed) { onError?.(new Error('SSE stream ended')); scheduleReconnect(); }
      } catch (err) {
        if (!closed) { onError?.(err); scheduleReconnect(); }
      } finally {
        if (activeController === controller) activeController = null;
        if (activeReader === reader) activeReader = null;
      }
    };
    void startFetchStream();
    return {
      url,
      getLastEventId: () => cursor,
      close() {
        closed = true;
        if (retryTimer != null) { clearTimeoutImpl(retryTimer); retryTimer = null; }
        activeController?.abort(); activeController = null;
        const r = activeReader; activeReader = null;
        r?.cancel?.().catch(() => {});
      },
    };
  }

  if (typeof EventSourceImpl !== 'function') return { url, headers: cursorHeaders(), getLastEventId: () => cursor, close() {} };
  const init = cursor > 0 ? { headers: cursorHeaders() } : undefined;
  const source = init ? new EventSourceImpl(url, init) : new EventSourceImpl(url);
  const dispatch = (fallbackType) => (ev) => dispatchFrame(ev?.data, ev?.lastEventId, fallbackType);

  source.addEventListener('open', () => onOpen?.());
  source.addEventListener('error', (err) => onError?.(err));
  source.addEventListener('message', dispatch('message'));
  for (const eventType of WORKBENCH_EVENT_TYPES) source.addEventListener(eventType, dispatch(eventType));
  return { url, source, getLastEventId: () => cursor, close() { source.close?.(); } };
}

/**
 * Integer-frame-locked 6-track WebAudio stem mixer (`vo/music/amb/fx/foley/ui`).
 */
export function createStemAudioMixer({
  fps = 24,
  AudioContextImpl = globalThis.AudioContext || globalThis.webkitAudioContext || null,
} = {}) {
  const safeFps = Number(fps) > 0 ? Number(fps) : 24;
  let currentFrame = 0;
  let ctx = null;
  const tracks = new Map(
    AUDIO_STEM_TRACKS.map((name) => [name, { name, url: null, muted: false, solo: false, gain: 1, gainNode: null }]),
  );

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

  return {
    fps: safeFps,
    frameToSeconds(frame) {
      const f = Math.max(0, Math.trunc(Number(frame) || 0));
      return f / safeFps;
    },
    seekFrame(frame) {
      currentFrame = Math.max(0, Math.trunc(Number(frame) || 0));
      return { frame: currentFrame, seconds: currentFrame / safeFps };
    },
    loadStems(stemsMap = {}) {
      for (const name of AUDIO_STEM_TRACKS) {
        const tr = tracks.get(name);
        tr.url = stemsMap[name] ?? null;
      }
    },
    ensureAudioContext() {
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
    },
    setMuted(name, muted) {
      const tr = tracks.get(name);
      if (!tr) return;
      tr.muted = Boolean(muted);
      syncAudioNodes();
    },
    setSolo(name, solo) {
      const tr = tracks.get(name);
      if (!tr) return;
      tr.solo = Boolean(solo);
      syncAudioNodes();
    },
    setGain(name, gain) {
      const tr = tracks.get(name);
      if (!tr) return;
      tr.gain = Math.max(0, Math.min(2, Number(gain) || 0));
      syncAudioNodes();
    },
    effectiveGain,
    getSnapshot() {
      return {
        fps: safeFps,
        frame: currentFrame,
        seconds: currentFrame / safeFps,
        tracks: AUDIO_STEM_TRACKS.map((name) => {
          const tr = tracks.get(name);
          return {
            name,
            url: tr.url,
            muted: tr.muted,
            solo: tr.solo,
            gain: tr.gain,
            effectiveGain: effectiveGain(name),
          };
        }),
      };
    },
    dispose() {
      for (const tr of tracks.values()) tr.gainNode = null;
      ctx?.close?.();
      ctx = null;
    },
  };
}

/**
 * Mount Surface 2 telemetry, receipts, QA jump list, and 6-track stem mixer into a DOM element.
 */
export function mountEventsSurface(rootEl, state, audioMixer, handlers = {}) {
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
    const head = el('div', 'wb-panel-head');
    head.append(
      el('h2', 'wb-title', 'Surface 2 · Live Telemetry & Audio Console'),
      el('span', 'wb-badge', `SSE #${state.lastEventId} · rev ${state.rev}`),
    );
    rootEl.append(head);

    const jobsSec = el('section', 'wb-subsec');
    jobsSec.append(el('h3', 'wb-lane-title', `JobStore / Farm (${state.jobs.size} jobs · ${state.farmSlices.size} slices)`));
    for (const job of state.jobs.values()) {
      jobsSec.append(el('div', 'wb-row', `${job.jobId} [${job.status ?? 'running'}] ${job.stage ?? ''} vram=${job.vramMB ?? 0}MB hits=${job.stateKeyHits ?? 0}`));
    }
    rootEl.append(jobsSec);

    const rcptSec = el('section', 'wb-subsec');
    rcptSec.append(el('h3', 'wb-lane-title', `ShotRenderReceipt GPU Timings (${state.receipts.length})`));
    for (const rcpt of state.receipts.slice(-6)) {
      const row = el('div', 'wb-receipt');
      row.append(el('div', 'wb-row', `${rcpt.shotId} ${rcpt.backend} gpu=${rcpt.gpuTotalMs.toFixed(1)}ms wall=${rcpt.wallTotalMs.toFixed(1)}ms`));
      const bar = el('div', 'wb-pass-bar');
      for (const p of rcpt.passes) {
        const seg = el('span', 'wb-pass-seg', `${p.name} ${p.ms.toFixed(1)}ms`);
        seg.style.flexGrow = String(Math.max(1, Math.round(p.pct)));
        bar.append(seg);
      }
      row.append(bar);
      rcptSec.append(row);
    }
    rootEl.append(rcptSec);

    const qaSec = el('section', 'wb-subsec');
    qaSec.append(el('h3', 'wb-lane-title', `QA Verdicts & Jump Targets (${state.qaJumpTargets.length})`));
    for (const target of state.qaJumpTargets.slice(-12)) {
      const label = `[${target.layer}/${target.gate}] f${target.frame} ${target.dimension ?? target.code ?? ''} ${target.message}`.trim();
      const btn = el('button', 'wb-qa-jump', label);
      btn.type = 'button';
      btn.addEventListener('click', () => handlers.onJumpToFrame?.(target));
      qaSec.append(btn);
    }
    rootEl.append(qaSec);

    if (audioMixer) {
      const snap = audioMixer.getSnapshot();
      const mixSec = el('section', 'wb-subsec');
      mixSec.append(el('h3', 'wb-lane-title', `6-Track WebAudio Mixer · f${snap.frame} (${snap.seconds.toFixed(3)}s @ ${snap.fps}fps)`));
      for (const tr of snap.tracks) {
        const row = el('div', 'wb-stem-row');
        row.append(el('span', 'wb-stem-name', tr.name));
        const mBtn = el('button', tr.muted ? 'wb-btn wb-btn-active' : 'wb-btn', 'M');
        mBtn.type = 'button';
        mBtn.addEventListener('click', () => { audioMixer.setMuted(tr.name, !tr.muted); render(); });
        const sBtn = el('button', tr.solo ? 'wb-btn wb-btn-active' : 'wb-btn', 'S');
        sBtn.type = 'button';
        sBtn.addEventListener('click', () => { audioMixer.setSolo(tr.name, !tr.solo); render(); });
        row.append(mBtn, sBtn, el('span', 'wb-stem-gain', `gain=${tr.effectiveGain.toFixed(2)}`));
        mixSec.append(row);
      }
      rootEl.append(mixSec);
    }
  }

  render();
  return { render };
}
