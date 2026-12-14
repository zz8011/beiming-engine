// 北冥引擎 · 工作台「整片时间条」的数据部分：帧号换算、小图排队去要、连续换帧（页面部分在 surface-strip-view.mjs）。
// SPDX-License-Identifier: MIT

export const THUMB_WIDTH = 160;      // 小图按这个宽度要
export const SCRUB_MAX_WIDTH = 640;  // 拖动和播放时，画面按不超过这个宽度要：跟手比清楚要紧

/** 帧率：一个数，或影片文档里 "24/1" 这种分数。读不出来返回 null。 */
export function parseFps(value) {
  const m = /^\s*(\d+(?:\.\d+)?)\s*(?:\/\s*(\d+(?:\.\d+)?))?\s*$/.exec(String(value ?? ''));
  const fps = m ? Number(m[1]) / (m[2] ? Number(m[2]) : 1) : Number.NaN;
  return fps > 0 && Number.isFinite(fps) ? fps : null;
}

/** 整片：按起点排好的镜头，和整片的帧号范围 [lo, hi)。没有镜头范围时返回 null（时间条不出现）。 */
export function filmSpan(shotRanges) {
  const shots = [...(shotRanges instanceof Map ? shotRanges : [])]
    .filter(([, range]) => Array.isArray(range) && Number.isInteger(range[0]) && Number.isInteger(range[1]) && range[1] > range[0])
    .map(([id, [start, end]]) => ({ id: String(id), start, end }))
    .sort((a, b) => a.start - b.start);
  if (shots.length === 0) return null;
  return { shots, lo: shots[0].start, hi: Math.max(...shots.map((shot) => shot.end)) };
}

/** 这一帧属于哪个镜头；落在两个镜头之间的空档里就归前一个。 */
export function shotAt(span, frame) {
  let hit = span.shots[0];
  for (const shot of span.shots) if (shot.start <= frame) hit = shot;
  return hit;
}

/** 时间条上的横向位置（0 到 1）是哪一帧。 */
export function frameAtRatio(span, ratio) {
  const clean = Math.min(1, Math.max(0, Number(ratio) || 0));
  return Math.min(span.hi - 1, span.lo + Math.floor(clean * (span.hi - span.lo)));
}

/** 等距分成 count 格，每格取它起点那一帧（第一格就是全片第一帧）。帧数比格数少时一帧一格。 */
export function cellFrames(span, count) {
  const total = span.hi - span.lo;
  const n = Math.max(1, Math.min(total, Math.trunc(Number(count)) || 1));
  return Array.from({ length: n }, (_, i) => span.lo + Math.floor((i * total) / n));
}

/** 播放到现在该是哪一帧：按真实时间走，到头回到这一段的开头。 */
export function playFrameAt({ from, lo, hi, fps, elapsedMs }) {
  const total = hi - lo;
  const steps = Math.floor((Math.max(0, elapsedMs) * fps) / 1000);
  return lo + ((((from - lo) + steps) % total) + total) % total;
}

/**
 * 连续换帧：一次只渲一帧，渲完再取「此刻该看的那一帧」。
 * 拖动时是指针下的那一帧（中间来不及渲的直接跳过）；播放时是按真实时间算出来的那一帧（渲不过来就跳帧，不拖慢）。
 * show(frame) 给出的 Promise 结束才取下一帧；它给出 false（这一帧没出来）时播放停下，不对着坏掉的后台一帧一帧地撞。
 * 人停下来明确要看的那一帧（点一下、松手、按键、停止播放）可以插队：不等路上那一张，免得一张迟迟不回把整条时间条卡住。
 */
export function createScrubber({
  show,
  now = () => globalThis.performance.now(),
  wait = null,
  onIdle,
} = {}) {
  let wanted = null;   // 拖动：最新要看的那一帧
  let session = null;  // 播放：{ from, lo, hi, fps, t0, last }
  let running = false;
  let disposed = false;
  let skipWait = null; // 正在等的那一帧或帧间计时器：调一下就不等它了

  // 等这一帧出来；中途被插队就不等了（给出 undefined），路上那一张由下一次试渲自己顶掉。
  const shown = (frame) => new Promise((resolve) => {
    skipWait = resolve;
    Promise.resolve(show(frame)).catch(() => false).then(resolve);
  }).finally(() => { skipWait = null; });

  // 帧间等待：支持被 stop() / dispose() 立即取消并清理底层定时器，避免销毁后定时器复活回调 onIdle。
  const pause = (ms) => new Promise((resolve) => {
    let settled = false;
    let timer = null;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (timer != null) { clearTimeout(timer); timer = null; }
      if (skipWait === finish) skipWait = null;
      resolve();
    };
    skipWait = finish;
    if (typeof wait === 'function') {
      Promise.resolve(wait(ms)).catch(() => {}).then(finish);
    } else {
      timer = setTimeout(finish, ms);
      timer?.unref?.();
    }
  });

  async function drain() {
    if (running || disposed) return;
    running = true;
    try {
      while (!disposed) {
        if (wanted != null) {
          const frame = wanted;
          wanted = null;
          await shown(frame);
        } else if (session) {
          const current = session;
          const elapsedMs = now() - current.t0;
          const frame = playFrameAt({ ...current, elapsedMs });
          if (frame === current.last) {
            // 渲得比片子的帧率还快：等到下一帧的时刻再渲。
            const nextAt = ((Math.floor((elapsedMs * current.fps) / 1000) + 1) * 1000) / current.fps;
            await pause(Math.max(1, nextAt - elapsedMs));
          } else {
            current.last = frame;
            if ((await shown(frame)) === false && session === current) session = null;
          }
        } else break;
      }
    } finally {
      running = false;
      if (!disposed) onIdle?.();
    }
  }

  return {
    get playing() { return !disposed && session != null; },
    get busy() { return !disposed && running; },
    /** 去看这一帧。上一帧还没渲完时只记下最新的这一个；now 是说这一帧人明确要看，不等路上那一张。 */
    seek(frame, { now: jump = false } = {}) {
      if (disposed) return;
      session = null;
      wanted = frame;
      if (jump) skipWait?.();
      void drain();
    },
    /** 从 from 起在 [lo, hi) 里循环播放。 */
    play({ from, lo, hi, fps }) {
      if (disposed) return;
      wanted = null;
      session = { from, lo, hi, fps: fps > 0 ? fps : 24, t0: now(), last: null };
      skipWait?.();
      void drain();
    },
    stop() {
      session = null;
      wanted = null;
      skipWait?.();
    },
    dispose() {
      disposed = true;
      session = null;
      wanted = null;
      skipWait?.();
    },
  };
}

const MAX_KEPT_THUMBS = 256;

/**
 * 时间条上的小图：一次只要一张，按格子的顺序补。外面说停就停——页面自己的试渲、拖动、播放都比它要紧。
 * 一张没要到就不往下要了，等外面下一次明说「接着补」：后台不带渲染时不会连着发一串注定失败的请求。
 * 要的是已提交版本的样子（不带没提交的改动）。
 */
export function createThumbLoader({
  filmId = '',
  baseUrl = '',
  token = '',
  width = THUMB_WIDTH,
  fetchImpl = globalThis.fetch,
  AbortControllerImpl = globalThis.AbortController,
  onChange,
} = {}) {
  const kept = new Map(); // 帧号 → { url, rev }：换了版本先留着旧的垫底
  let rev = 0;
  let cells = [];         // [{ shotId, frame }]
  let inFlight = null;
  let running = false;
  let halted = true;
  let stalled = false;
  let disposed = false;

  const missing = () => cells.find((cell) => kept.get(cell.frame)?.rev !== rev) ?? null;

  async function fill() {
    if (running || disposed || typeof fetchImpl !== 'function') return;
    running = true;
    try {
      for (let cell = missing(); cell && !disposed && !halted && !stalled; cell = missing()) {
        const askedRev = rev;
        const controller = typeof AbortControllerImpl === 'function' ? new AbortControllerImpl() : null;
        inFlight = controller;
        try {
          const res = await fetchImpl(`${baseUrl}/v1/films/${encodeURIComponent(filmId)}/probe`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
            body: JSON.stringify({ filmId, baseRev: askedRev, shotId: cell.shotId, frame: cell.frame, tier: 'proxy', maxWidth: width, ops: [] }),
            ...(controller ? { signal: controller.signal } : {}),
          });
          const body = res.ok ? await res.json() : null;
          const url = body?.frameUrl ?? body?.preview?.frameUrl ?? body?.preview?.url ?? body?.preview?.dataUrl ?? null;
          if (disposed || controller?.signal?.aborted) break;
          if (!url) { stalled = true; break; }
          kept.delete(cell.frame);
          kept.set(cell.frame, { url, rev: askedRev });
          for (const frame of kept.keys()) {
            if (kept.size <= MAX_KEPT_THUMBS) break;
            kept.delete(frame);
          }
          if (!disposed) onChange?.();
        } catch {
          // 被叫停的不算失败，下次接着要这一张；别的（没连上、回的不是 JSON）就此打住。
          if (!disposed && !controller?.signal?.aborted) stalled = true;
          break;
        } finally {
          if (inFlight === controller) inFlight = null;
        }
      }
    } finally {
      running = false;
      // 刚被叫停又马上被叫接着补：这一轮是被掐断的那张带出来的，重新起一轮。
      if (!disposed && !halted && !stalled && missing()) void fill();
    }
  }

  return {
    get running() { return running; },
    /** 现在是哪个版本、要补哪几格。 */
    set(nextRev, nextCells) {
      if (disposed) return;
      rev = nextRev;
      cells = nextCells;
    },
    /** 这一帧的小图：{ url, rev, stale }；stale 是说它还是旧版本的样子。没有就是 null。 */
    get(frame) {
      const hit = kept.get(frame);
      return hit ? { url: hit.url, rev: hit.rev, stale: hit.rev !== rev } : null;
    },
    /** 还有没有要补的（上回有一张没要到、还没人说再试时，算没有）。 */
    get hasWork() { return !disposed && !stalled && missing() != null; },
    /** 上回有一张没要到：现在可以再试了。 */
    retry() { if (!disposed) stalled = false; },
    /** 接着补。 */
    resume() {
      if (disposed) return;
      halted = false;
      void fill();
    },
    /** 让路：正在要的那一张也不要了。 */
    stop() {
      halted = true;
      inFlight?.abort();
    },
    /** 永久停用：销毁后不再允许任何恢复或续发请求。 */
    dispose() {
      disposed = true;
      halted = true;
      inFlight?.abort();
    },
  };
}
