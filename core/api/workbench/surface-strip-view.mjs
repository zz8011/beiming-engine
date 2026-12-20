// 北冥引擎 · 工作台「整片时间条」的页面部分：一格一张小图、镜头起止、缩放虚拟化、剪辑叠加层、拖动和播放（数据部分在 surface-strip.mjs）。
// SPDX-License-Identifier: MIT

import { elFactory, pad4, setChildren, setFlag, setText } from './dom.mjs';
import { SCRUB_MAX_WIDTH, createScrubber, createThumbLoader, shotAt } from './surface-strip.mjs';
import {
  compactShotLabels, computeZoomWindow, frameAtViewRatio, mountStripOverlays, mountStripToolbar, ratioInView, visibleThumbCells,
} from './strip-editing.mjs';

const CELL_HEIGHT = 46;     // 小图的高，和 styles.css 里 .wb-reel-pic 是同一个数
const MIN_CELL = 56;
const MAX_CELL = 96;
const FALLBACK_CELLS = 12;  // 还量不到宽度时先按这么多格
const THUMB_IDLE_MS = 300;  // 页面闲下来这么久才去补小图
const TOUCH_SLOP = 6;       // 手指横着挪过这么多才算拖动；竖着滑是翻页，不换帧

/**
 * 建出时间条（零框架）。返回的 el 由「试渲」一块摆到画面和参数之间。
 *
 * opts：span（filmSpan 的结果，没有就不建）、fps、aspect、rev() => 现在的版本、down() => 后台是不是停了、
 *       onSelectFrame({ shotId, frame })（返回 false 是人没让换）、refit()（版面变了，让试渲画面重新量一次该按多宽渲）、
 *       reviewState（提供时挂载时间条剪辑工具栏与叠加层）、onSelectAnnotation(id)、
 *       bindImage，以及要小图用的 filmId / baseUrl / token / fetchImpl。
 */
export function mountStripSurface(doc, controller, opts = {}) {
  const span = opts.span ?? null;
  if (typeof doc?.createElement !== 'function' || !span) return { el: null, streaming: false, render() {}, dispose() {} };
  const el = elFactory(doc);
  const total = span.hi - span.lo;
  const fps = opts.fps > 0 ? opts.fps : 24;
  const bindImg = typeof opts.bindImage === 'function' ? opts.bindImage : (img, url) => { img.src = url; };
  const select = typeof opts.onSelectFrame === 'function' ? opts.onSelectFrame : (target) => controller.selectShot(target);
  const cleanups = [];
  const listen = (target, type, fn, opt) => {
    if (typeof target?.addEventListener !== 'function') return;
    target.addEventListener(type, fn, opt);
    cleanups.push(() => target.removeEventListener?.(type, fn, opt));
  };

  const root = el('div', 'wb-reel');
  const playBtn = el('button', 'wb-tog wb-reel-play', '播放');
  playBtn.type = 'button';
  const track = el('div', 'wb-reel-track');
  track.tabIndex = 0;
  track.setAttribute('role', 'slider');
  track.setAttribute('aria-label', '整片时间条');
  track.setAttribute('aria-valuemin', String(span.lo));
  track.setAttribute('aria-valuemax', String(span.hi - 1));
  const shotsRow = el('div', 'wb-reel-shots');
  const shotLabelsEl = el('div', 'wb-reel-shot-labels');
  shotsRow.append(shotLabelsEl);
  const cellsRow = el('div', 'wb-reel-cells');
  const head = el('i', 'wb-reel-head');
  const ghost = el('i', 'wb-reel-ghost');
  track.append(shotsRow, cellsRow, head, ghost);

  let cells = [];        // [{ frame, shotId, node, img, boundKey }]
  let shotItems = [];    // [{ id, node }]
  let builtFor = '';
  let shotsSig = '';
  let zoom = 1;
  let zoomCenter = null;
  let range = null;
  let playingRange = null;
  let lastAt = controller.overlay.frame;
  let dragging = false;
  let touch = null;      // 手指按下了、还没定是拖还是翻页
  let aim = null;        // 人刚要去的那一帧：竖线先到，画面随后
  let low = false;       // 正在拖或者放：这期间画面按小尺寸要
  let held = false;      // 「画面下方」那一行的高度是不是按住了
  let seenProbe = null;
  let allowed = null;    // { rev, shotId }：人在哪个版本、哪个镜头上试渲成功过——只在背后补这个镜头、这个版本的小图
  let idleTimer = null;
  let disposed = false;

  const loader = createThumbLoader({
    filmId: opts.filmId, baseUrl: opts.baseUrl, token: opts.token,
    fetchImpl: opts.fetchImpl, AbortControllerImpl: opts.AbortControllerImpl,
    onChange: () => { if (!disposed) render(); },
  });

  const viewSpanOf = () => computeZoomWindow(span, { zoom, centerFrame: zoomCenter ?? (aim ?? controller.overlay.frame) });

  function setZoom(nextZoom, pivotRatio = null) {
    if (disposed) return;
    const prev = viewSpanOf();
    const clamped = Math.min(prev.maxZoom, Math.max(1, Number(nextZoom) || 1));
    const snapped = clamped < 1.05 ? 1 : clamped;
    if (snapped === 1) {
      zoom = 1;
      zoomCenter = null;
    } else {
      const nextLen = Math.max(1, Math.min(total, Math.round(total / snapped)));
      if (pivotRatio != null) {
        const pivot = frameAtViewRatio(prev, pivotRatio);
        zoomCenter = pivot + (0.5 - pivotRatio) * nextLen;
      } else if (zoom === 1 || zoomCenter == null) {
        zoomCenter = aim ?? controller.overlay.frame;
      }
      zoom = snapped;
    }
    render();
  }

  // 手上有没提交的改动时，拖动、播放、键盘都不出当前镜头：出了镜头改动就丢了。
  const reach = () => {
    const { overlay } = controller;
    if (overlay.ops.length === 0) return { start: span.lo, end: span.hi };
    return span.shots.find((shot) => shot.id === overlay.shotId) ?? shotAt(span, overlay.frame);
  };
  const clamp = (frame) => {
    const { start, end } = reach();
    return Math.min(end - 1, Math.max(start, frame));
  };

  // 连续换帧期间把「画面下方」那一行的高度按住：各个镜头的参数有多有少，不按住的话每过一个镜头，画面和时间条就跟着挪一次。
  function holdLayout(on) {
    const wb = root.closest?.('.wb');
    if (!wb?.style || on === held) return;
    const height = on ? wb.querySelector('#surface-probe > .wb-under')?.getBoundingClientRect?.().height : null;
    if (on && !(height >= 0)) return;
    held = on;
    if (on) wb.style.setProperty('--under-h', `${Math.round(height)}px`);
    else wb.style.removeProperty('--under-h');
  }
  // 开始连着换帧（拖、放）：画面按小尺寸要，版面按住。
  function goLive() {
    low = true;
    holdLayout(true);
  }

  function show(frame) {
    if (disposed) return false;
    const { overlay } = controller;
    const target = clamp(frame);
    // 放着放着手上有了改动：收回到当前镜头里接着放。
    if (target !== frame && scrubber.playing) {
      startPlay(playingRange ? { inFrame: playingRange.lo, outFrame: playingRange.hi } : null);
      return true;
    }
    const shot = shotAt(span, target);
    if ((shot.id !== overlay.shotId || target !== overlay.frame) && select({ shotId: shot.id, frame: target }) === false) return false;
    // 小尺寸只管这一次请求：请求体是发出去那一刻定的，定完就把宽度还回去（窗口变了大小，别处照常改它）。
    const natural = overlay.maxWidth;
    if (low) overlay.maxWidth = Math.min(natural, SCRUB_MAX_WIDTH);
    const sent = controller.dispatchProbe();
    overlay.maxWidth = natural;
    return sent.then((res) => !disposed && (res?.aborted === true || res?.ok !== false), () => false);
  }

  const scrubber = createScrubber({
    show,
    onIdle: () => {
      if (disposed) return;
      aim = null;
      if (!scrubber.playing) playingRange = null;
      if (!dragging) {
        low = false;
        holdLayout(false);
      }
      render();
    },
  });

  // now：人停下来明确要看的这一帧（点一下、按键、松手），不等路上那一张。
  function seek(frame, now = true) {
    if (disposed) return;
    playingRange = null;
    aim = frame;
    scrubber.seek(frame, { now });
    render();
  }
  // 停下来了：之前按小尺寸要的，补一张和画框一样清楚的。
  function settle() {
    if (disposed) return;
    const wasLow = low;
    low = false;
    // 先把版面放开、让画框量好自己现在多宽，补的那一张才和画框一样清楚。
    holdLayout(false);
    opts.refit?.();
    if (wasLow && controller.overlay.maxWidth > SCRUB_MAX_WIDTH) scrubber.seek(aim ?? controller.overlay.frame, { now: true });
    render();
  }
  function startPlay(playRange = null) {
    if (disposed) return;
    const bound = reach();
    let lo = bound.start;
    let hi = bound.end;
    if (playRange && Number.isInteger(playRange.inFrame) && Number.isInteger(playRange.outFrame) && playRange.outFrame > playRange.inFrame) {
      const rLo = Math.max(bound.start, playRange.inFrame);
      const rHi = Math.min(bound.end, playRange.outFrame);
      if (rHi > rLo) { lo = rLo; hi = rHi; }
    }
    playingRange = playRange ? { lo, hi } : null;
    goLive();
    aim = null;
    const cur = controller.overlay.frame;
    const from = cur >= lo && cur < hi ? cur : lo;
    scrubber.play({ from, lo, hi, fps });
    render();
  }
  function stopPlay() {
    if (disposed || !scrubber.playing) return;
    playingRange = null;
    scrubber.stop();
    settle();
  }

  const toolbar = opts.reviewState ? mountStripToolbar(doc, {
    span,
    reviewState: opts.reviewState,
    getCurrent: () => {
      const f = aim ?? controller.overlay.frame;
      return { shotId: shotAt(span, f).id, frame: f };
    },
    getRange: () => range,
    onRangeChange: (next) => {
      range = next;
      if (!next && playingRange) stopPlay();
      render();
    },
    onPlayRange: (r) => {
      if (opts.down?.() === true) return;
      if (scrubber.playing && playingRange) stopPlay();
      else startPlay(r);
    },
    onZoomChange: (nextZoom) => setZoom(nextZoom),
    onSelectFrame: ({ shotId, frame }) => {
      if (opts.down?.() === true) return;
      if (select({ shotId, frame }) !== false) seek(frame);
    },
    isDown: () => opts.down?.() === true,
  }) : null;

  const overlays = opts.reviewState ? mountStripOverlays(doc, {
    trackEl: track,
    shotsRowEl: shotsRow,
    span,
    reviewState: opts.reviewState,
    onJumpFrame: ({ shotId, frame, annotationId }) => {
      if (opts.down?.() === true) return;
      if (select({ shotId, frame }) !== false) {
        seek(frame);
        if (annotationId) opts.onSelectAnnotation?.(annotationId);
      }
    },
  }) : null;

  root.append(playBtn, track, ...(toolbar?.el ? [toolbar.el] : []));
  listen(playBtn, 'click', () => { if (!disposed) (scrubber.playing ? stopPlay() : startPlay()); });

  const ratioOf = (ev) => {
    const rect = track.getBoundingClientRect?.();
    return rect?.width > 0 ? ((ev.clientX ?? 0) - rect.left) / rect.width : 0;
  };
  // 真要换帧了：鼠标按下，或者手指点了一下、横着拖开了。
  function engage(ev, { capture = true } = {}) {
    if (disposed) return;
    const frame = frameAtViewRatio(viewSpanOf(), ratioOf(ev));
    const shot = shotAt(span, frame);
    const { overlay } = controller;
    if (overlay.ops.length > 0 && shot.id !== overlay.shotId) {
      // 手上有改动、点的是别的镜头：这是明确要换镜头，照常先问，不当成拖动。
      playingRange = null;
      scrubber.stop();
      low = false;
      if (select({ shotId: shot.id, frame }) !== false) seek(frame);
      else render();
      return;
    }
    // 按下这一帧照画框的清楚程度要（只点一下的话就这一张）；真拖开了才改成小尺寸连着要。
    dragging = true;
    if (capture && ev?.type !== 'pointerup' && ev?.type !== 'pointercancel' && ev?.pointerId != null) {
      track.setPointerCapture?.(ev.pointerId);
    }
    holdLayout(true);
    seek(clamp(frame));
  }
  function release() {
    touch = null;
    if (disposed || !dragging) return;
    dragging = false;
    settle();
  }
  listen(track, 'pointerdown', (ev) => {
    if (disposed || ev.button > 0 || opts.down?.() === true) return;
    if (ev.pointerType === 'touch') touch = { x: ev.clientX ?? 0 };
    else engage(ev);
  });
  listen(track, 'pointermove', (ev) => {
    if (disposed) return;
    const vs = viewSpanOf();
    if (ev.pointerType !== 'touch') {
      // 悬着的时候一根细线跟手，线头写着会落到哪一帧。
      const ratio = Math.min(1, Math.max(0, ratioOf(ev)));
      if (ghost.style) ghost.style.left = `${ratio * 100}%`;
      if (ghost.dataset) ghost.dataset.f = pad4(frameAtViewRatio(vs, ratio));
    }
    if (touch && !dragging && Math.abs((ev.clientX ?? 0) - touch.x) > TOUCH_SLOP) engage(ev);
    else if (dragging) {
      const frame = clamp(frameAtViewRatio(vs, ratioOf(ev)));
      if (frame === (aim ?? controller.overlay.frame)) return;
      goLive();
      seek(frame, false);
    }
  });
  listen(track, 'pointerup', (ev) => {
    if (touch && !dragging) engage(ev, { capture: false });
    release();
  });
  listen(track, 'pointercancel', release);
  listen(track, 'pointerenter', (ev) => setFlag(track, 'hover', ev.pointerType !== 'touch'));
  listen(track, 'pointerleave', () => setFlag(track, 'hover', false));
  listen(track, 'wheel', (ev) => {
    if (disposed || opts.down?.() === true || (!ev.ctrlKey && !ev.altKey)) return;
    ev.preventDefault?.();
    const dy = Number(ev.deltaY) || 0;
    if (dy === 0) return;
    setZoom(dy < 0 ? zoom * 1.5 : zoom / 1.5, Math.min(1, Math.max(0, ratioOf(ev))));
  }, { passive: false });
  listen(track, 'keydown', (ev) => {
    if (disposed || opts.down?.() === true) return;
    if (toolbar?.handleKey?.(ev)) return;
    if (ev.metaKey || ev.ctrlKey || ev.altKey) return;
    const { start, end } = reach();
    const at = aim ?? controller.overlay.frame;
    const to = {
      ArrowLeft: at - (ev.shiftKey ? 10 : 1), ArrowRight: at + (ev.shiftKey ? 10 : 1), Home: start, End: end - 1,
    }[ev.key];
    if (to != null) {
      ev.preventDefault?.();
      low = false;
      holdLayout(true);
      seek(clamp(to));
    } else if (ev.key === ' ') {
      ev.preventDefault?.();
      if (scrubber.playing) stopPlay(); else startPlay();
    }
  });
  listen(root, 'keydown', (ev) => {
    if (disposed || opts.down?.() === true || ev?.defaultPrevented) return;
    toolbar?.handleKey?.(ev);
  });

  function buildCells(vs, count) {
    builtFor = `${count}:${vs.lo}:${vs.hi}`;
    cells = visibleThumbCells(vs, span.shots, count).map(({ frame, shotId }) => {
      const node = el('div', 'wb-reel-cell');
      const pic = el('i', 'wb-reel-pic');
      const img = el('img');
      img.alt = '';
      img.draggable = false;
      pic.append(img);
      node.append(pic, el('span', '', pad4(frame)));
      return { frame, shotId, node, img, boundKey: null };
    });
    setChildren(cellsRow, cells.map((cell) => cell.node));
  }
  function renderShots(vs, shotNow) {
    const width = track.clientWidth || 0;
    const sig = `${vs.lo}:${vs.hi}:${width}`;
    if (sig !== shotsSig) {
      shotsSig = sig;
      shotItems = compactShotLabels(vs, span.shots, width).map((item) => {
        const node = el('span', 'wb-reel-shot', item.hideText ? '' : item.id);
        node.title = item.title;
        setFlag(node, 'compact', item.hideText);
        if (node.style) {
          node.style.left = `${item.leftPct}%`;
          node.style.width = `${item.widthPct}%`;
        }
        return { id: item.id, node };
      });
      setChildren(shotLabelsEl, shotItems.map((item) => item.node));
    }
    for (const item of shotItems) setFlag(item.node, 'on', item.id === shotNow.id);
  }
  // 格数跟着宽度走：片子再长也只有十几张小图，窄了就少，不横向滚动。
  function cellCount() {
    const width = track.clientWidth;
    if (!(width > 0)) return FALLBACK_CELLS;
    const ar = Number(opts.aspect) > 0 ? Number(opts.aspect) : 16 / 9;
    return Math.max(1, Math.round(width / Math.min(MAX_CELL, Math.max(MIN_CELL, Math.round(CELL_HEIGHT * ar)))));
  }

  function render() {
    if (disposed) return;
    const { overlay, stats } = controller;
    const down = opts.down?.() === true;
    if (down && (scrubber.playing || dragging)) {
      dragging = false;
      playingRange = null;
      scrubber.stop();
      low = false;
      holdLayout(false);
    }
    const rev = Number(opts.rev?.() ?? overlay.baseRev);
    const at = aim ?? overlay.frame;
    let vs = viewSpanOf();
    if (at !== lastAt) {
      lastAt = at;
      if (zoom > 1 && (at < vs.lo || at >= vs.hi)) {
        zoomCenter = at;
        vs = viewSpanOf();
      }
    }
    const count = cellCount();
    const cellSig = `${count}:${vs.lo}:${vs.hi}`;
    if (cellSig !== builtFor) buildCells(vs, count);

    const okProbe = stats.lastProbe?.ok ? stats.lastProbe : null;
    if (okProbe && okProbe !== seenProbe) {
      seenProbe = okProbe;
      // 页面一打开自己渲的那一帧不算人要的，不拿它当由头在背后连着要图。
      if (!okProbe.auto) {
        allowed = { rev: Number(okProbe.data?.rev ?? okProbe.rev ?? rev), shotId: okProbe.shotId };
        loader.retry();
      }
    }
    // shortcut: 在背后只补人现在所在、又刚在上面试渲成功过的那个镜头——控制面的试渲是同一个镜头里后到的顶掉先到的，
    // 页面去要别的镜头的图会把代理正在那边跑的试渲顶掉。人一离开这个镜头就停（哪怕新镜头那一张没渲出来）。
    // 控制面给这类请求一个不参与顶替的办法之后，去掉 here 这层限制，整条一次补齐。
    const here = allowed?.shotId === overlay.shotId ? overlay.shotId : null;
    loader.set(rev, here == null ? [] : cells.map(({ shotId, frame }) => ({ shotId, frame })).filter((cell) => cell.shotId === here));

    cells.forEach((cell, i) => {
      const thumb = loader.get(cell.frame);
      if (thumb) {
        const boundKey = `${thumb.url}\n${thumb.rev}`;
        if (boundKey !== cell.boundKey) {
          cell.boundKey = boundKey;
          bindImg(cell.img, thumb.url, thumb.rev);
        }
      }
      setFlag(cell.node, 'has', Boolean(thumb));
      setFlag(cell.node, 'stale', Boolean(thumb?.stale));
      setFlag(cell.node, 'on', at >= cell.frame && at < (cells[i + 1]?.frame ?? vs.hi));
    });
    const shotNow = shotAt(span, at);
    renderShots(vs, shotNow);
    head.hidden = at < vs.lo || at >= vs.hi;
    if (!head.hidden && head.style) head.style.left = `${ratioInView(vs, at + 0.5) * 100}%`;
    track.setAttribute('aria-valuenow', String(at));
    track.setAttribute('aria-valuetext', `镜头 ${shotNow.id}，第 ${at} 帧`);
    const playing = scrubber.playing;
    setText(playBtn, playing ? '暂停' : '播放');
    playBtn.setAttribute('aria-pressed', String(playing));
    playBtn.disabled = down;

    toolbar?.render({ current: { shotId: shotNow.id, frame: at }, zoom: vs.zoom, down });
    overlays?.render({ viewSpan: vs, range, activeFrame: at });

    // 小图排在所有别的事后面：页面自己的试渲、拖动、播放一开始就让路；闲下来一会儿才接着补。
    // 只在人自己的试渲成功之后补那个版本的：别人改出新版本时不在背后连着要图。
    const quiet = !down && !dragging && !scrubber.busy && !stats.pending && !stats.probing;
    if (!quiet || here == null || allowed.rev !== rev) {
      loader.stop();
      if (idleTimer != null) { clearTimeout(idleTimer); idleTimer = null; }
    } else if (idleTimer == null && !loader.running && loader.hasWork) {
      // 到点再看一眼：改参数只重画试渲那一块，这里可能还不知道人已经换了镜头或者又有一次试渲在等着发。
      idleTimer = setTimeout(() => {
        idleTimer = null;
        if (!disposed && allowed?.shotId === controller.overlay.shotId && !stats.pending && !stats.probing) loader.resume();
      }, THUMB_IDLE_MS);
      idleTimer?.unref?.();
    }
  }

  const resizeWatch = typeof globalThis.ResizeObserver === 'function' ? new globalThis.ResizeObserver(() => { if (!disposed) render(); }) : null;
  resizeWatch?.observe(track);
  render();

  return {
    el: root,
    /** 正在拖、正在放、或者有一帧还在路上：这时试渲画面留着旧图垫底，不压暗、不提示。 */
    get streaming() { return !disposed && (dragging || scrubber.busy || scrubber.playing); },
    get viewSpan() { return viewSpanOf(); },
    render,
    dispose() {
      disposed = true;
      toolbar?.dispose();
      overlays?.dispose();
      while (cleanups.length > 0) cleanups.pop()();
      resizeWatch?.disconnect();
      if (idleTimer != null) clearTimeout(idleTimer);
      idleTimer = null;
      dragging = false;
      touch = null;
      low = false;
      playingRange = null;
      scrubber.dispose();
      loader.dispose();
      holdLayout(false);
    },
  };
}
