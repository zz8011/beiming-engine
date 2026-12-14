// 北冥引擎 · 工作台「记录」一块：SSE workbench/events/1.0 实时事件按发生顺序一条一行（作业、版本、渲染回执、质检直跳），以及 6 轨整数帧音频游标。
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
    log: [],          // 给人看的记录：按发生顺序，一件事一行（上限 LOG_LIMIT 行）
    logSeq: 0,
    linkLogged: null, // 上一次记下的连接状态，没变就不重复记
  };
}

const LOG_LIMIT = 200;

function pushLog(state, entry) {
  state.logSeq += 1;
  const rec = { id: state.logSeq, v: 0, ...entry };
  state.log.push(rec);
  if (state.log.length > LOG_LIMIT) state.log.splice(0, state.log.length - LOG_LIMIT);
  return rec;
}

/**
 * 连接状态变了就记一行；没变不记（重连重试时不刷屏）。
 * 头一回连上不记：顶栏的点已经说了，而且紧跟着回放的历史事件时刻都更早，记了反而乱序。
 */
export function noteLink(state, connected, ts = null, down = false) {
  const on = Boolean(connected);
  const now = !on && down ? 'down' : on; // 断了之后又认定后台停了：另记一行
  if (state.linkLogged === now) return false;
  const first = state.linkLogged === null;
  if (!(first && on)) pushLog(state, { kind: 'link', connected: on, down: now === 'down', wasConnected: state.linkLogged === true, ts });
  state.linkLogged = now;
  return true;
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
  const ts = rawEvent.timestamp ?? null;

  let handled = true;
  switch (type) {
    case 'agent.tool.start':
    case 'agent.tool.end': {
      const done = type === 'agent.tool.end';
      const open = done && payload.requestId != null
        ? state.log.findLast((e) => e.kind === 'tool' && e.requestId === payload.requestId && !e.done)
        : null;
      const call = { verb: payload.verb ?? 'unknown', done, ok: payload.ok ?? null, errorCode: payload.errorCode ?? null, wallMs: Number(payload.wallMs) || 0 };
      if (open) { Object.assign(open, call); open.v += 1; }
      else pushLog(state, { kind: 'tool', requestId: payload.requestId ?? null, ts, ...call });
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
    }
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
      pushLog(state, {
        kind: 'rev', ts, rev: nextRev, prevRev: payload.prevRev ?? nextRev - 1,
        opCount: Array.isArray(payload.ops) ? payload.ops.length : 0,
        touchedShots: Array.isArray(payload.touchedShots) ? payload.touchedShots : [],
        rebased: Boolean(payload.rebased),
      });
      break;
    }
    case 'job.state': {
      const jobId = String(payload.jobId ?? `job_${seq}`);
      state.jobs.set(jobId, { ...state.jobs.get(jobId), ...payload, jobId, seq });
      const status = String(payload.status ?? 'running');
      const prev = state.log.findLast((e) => e.kind === 'job' && e.jobId === jobId);
      if (prev && prev.status === status) {
        // 同一个状态的补充（换阶段之类）：改在原来那一行上。
        Object.assign(prev, { stage: payload.stage ?? prev.stage, error: payload.error ?? prev.error });
        prev.v += 1;
      } else {
        // 状态变了另起一行：开始是一行，结束是一行，各有各的时刻。
        if (prev) { prev.live = false; prev.v += 1; }
        pushLog(state, {
          kind: 'job', ts, jobId, status, live: status === 'running',
          action: payload.action ?? prev?.action ?? null, stage: payload.stage ?? null, error: payload.error ?? null,
          startedTs: prev?.ts ?? null, progress: null,
        });
      }
      break;
    }
    case 'farm.slice.progress': {
      const sliceKey = `${payload.jobId ?? 'job'}:${payload.sliceId ?? payload.workerNode ?? seq}`;
      state.farmSlices.set(sliceKey, { ...payload, sliceKey, seq });
      // 这个作业各个分片的平均进度，画在它那一行的细轨上。
      const job = state.log.findLast((e) => e.kind === 'job' && e.jobId === String(payload.jobId) && e.live);
      if (job) {
        const parts = [...state.farmSlices.values()].filter((sl) => String(sl.jobId) === job.jobId).map((sl) => Number(sl.progress)).filter(Number.isFinite);
        if (parts.length > 0) { job.progress = Math.max(0, Math.min(1, parts.reduce((a, b) => a + b, 0) / parts.length)); job.v += 1; }
      }
      break;
    }
    case 'frame.ready': {
      state.framesReadyCount += 1;
      // 帧是一串一串到的：连着到的合成一行，只数个数、记最后一帧。
      const tail = state.log.at(-1);
      const at = { shotId: payload.shotId ?? null, frame: Math.max(0, Math.trunc(Number(payload.frame) || 0)) };
      if (tail?.kind === 'frames') { tail.count += 1; tail.last = at; tail.v += 1; }
      else pushLog(state, { kind: 'frames', ts, count: 1, last: at });
      break;
    }
    case 'receipt.recorded': {
      const receipt = formatReceiptBreakdown(payload);
      state.receipts.push(receipt);
      pushLog(state, { kind: 'receipt', ts, receipt });
      break;
    }
    case 'asset.fab.ready':
      pushLog(state, { kind: 'asset', ts, assetRef: payload.assetRef ?? '', manifoldOk: Boolean(payload.manifoldOk) });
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
      pushLog(state, { kind: 'qa', ts, ok: Boolean(payload.ok), layer: payload.layer ?? null, gate: payload.gate ?? null, jumps });
      break;
    }
    case 'audio.stems.ready':
      pushLog(state, { kind: 'audio', ts, count: Object.keys(payload.stems && typeof payload.stems === 'object' ? payload.stems : {}).length });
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
      const resolved = type === 'approval.resolved';
      // 批完了：当初「等你批」那一行不再亮着。
      const asked = resolved ? state.log.findLast((e) => e.kind === 'approval' && e.approvalId === aid && e.live) : null;
      if (asked) { asked.live = false; asked.v += 1; }
      pushLog(state, {
        kind: 'approval', ts, approvalId: aid, resolved, live: !resolved,
        what: payload.kind ?? asked?.what ?? null, estCostUsd: Number(payload.estCostUsd) || 0,
        approved: resolved ? (payload.decision ?? payload.status) !== 'reject' && payload.status !== 'rejected' : null,
        signedBy: payload.signedBy ?? null,
      });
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
      // 事件发生的时刻（控制面给的 ISO 时间）：记录里每一行前面那个钟点。
      ...(parsed.timestamp != null ? { timestamp: parsed.timestamp } : {}),
    });
  };

  const cleanToken = typeof token === 'string' ? token.trim() : '';
  const cursorHeaders = () => (cursor > 0 ? { 'Last-Event-ID': String(cursor) } : {});
  if (cleanToken) {
    const authHeaders = (from = cursor) => ({ Accept: 'text/event-stream', Authorization: `Bearer ${cleanToken}`, ...(from > 0 ? { 'Last-Event-ID': String(from) } : {}) });
    if (typeof fetchImpl !== 'function') return { url, headers: authHeaders(), getLastEventId: () => cursor, close() {} };
    let closed = false, attempt = 0, retryTimer = null, activeController = null, activeReader = null;
    let retryMs = Math.max(50, Number(reconnectMs) || 1000);
    const scheduleReconnect = () => {
      if (closed || retryTimer != null) return;
      const delay = Math.min(30000, retryMs * (2 ** Math.min(attempt, 5)));
      attempt += 1;
      retryTimer = setTimeoutImpl(() => { retryTimer = null; if (!closed) void startFetchStream(true); }, delay);
    };
    const startFetchStream = async (resume = false) => {
      if (closed) return;
      // shortcut: 控制面的事件流在没有新事件时连响应头都不先回，重连会一直悬着、页面不知道其实已经连上。
      // 重连时多要回最后一条，让它立刻有东西可发；收到的按序号丢掉。控制面改成先回响应头之后，删掉这里和下面那个按序号丢的判断。
      const from = resume ? Math.max(0, cursor - 1) : cursor;
      const controller = typeof AbortControllerImpl === 'function' ? new AbortControllerImpl() : null;
      activeController = controller;
      let reader = null;
      try {
        const res = await fetchImpl(buildEventsUrl({ baseUrl, filmId, since: from }), {
          method: 'GET', headers: authHeaders(from), ...(controller ? { signal: controller.signal } : {}),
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
            if (dataLines.length > 0 && !(Number(frameId || Number.NaN) <= cursor)) dispatchFrame(dataLines.join('\n'), frameId, eventType || 'message');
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
