// A/C 渲染期逐帧记录文字、字体和投影；对比度按分块取每条文字的首次峰值，再按全片帧序归并。
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PROBE, THREE_MODULE, threeShim, fontInventory } from './page-probe.mjs';
import { bareContrasts, loadFaceBytes, measureContrast, sampleTextItems } from './text-samples.mjs';
import { analyzePlate, plateEdgeOptions } from './plate-edges.mjs';
import { decodePng } from './png.mjs';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));

// 写入独立画布（不写回作品）。对未接触文字的上下文惰性跳过镜像分配与重放；遇写字、含字源或 clip() 时 fail-closed 物化快照并同步状态栈与路径，
// 因而图文交错、save/clip、画完文字后再盖图、把画布 drawImage 到另一层都能取到真实的无字背景。
function installBackgrounds() {
  const qa = window.__BMQA, mirrors = new WeakMap(), byCanvas = new WeakMap(), privateCanvases = new WeakSet();
  const PATH_OP = /^(moveTo|lineTo|bezierCurveTo|quadraticCurveTo|arc|arcTo|ellipse|rect|roundRect|closePath)$/, TX_OP = /^(translate|rotate|scale|transform|setTransform|resetTransform)$/;
  const reset = m => { m.live = m.text = m.pathReset = false; m.stack.length = m.path.length = 0; m.tx = null; m.depth = 0; m.clipDepth = Infinity; };
  // 只在可能改 CTM 的调用之后重新取快照；getTransform() 每次返回新的 DOMMatrix，调用方复用并改写自己的实例不影响快照。
  const copyArg = v => !v || typeof v !== 'object' ? v : Array.isArray(v) ? v.map(copyArg) : { x: v.x, y: v.y };
  const state = ctx => {
    if (privateCanvases.has(ctx.canvas)) return null;
    let m = mirrors.get(ctx);
    if (!m) {
      m = { c: null, ctx: null, live: false, text: false, stack: [], path: [], tx: null, pathReset: false, depth: 0, clipDepth: Infinity };
      mirrors.set(ctx, m); byCanvas.set(ctx.canvas, m);
    }
    return m;
  };
  const snap = (ctx, props) => ({ p: props.map(k => [k, ctx[k]]), t: ctx.getTransform(), d: ctx.getLineDash() });
  const applySnap = (dst, st) => { for (const [k, v] of st.p) dst[k] = patterns.get(v) || v; dst.setTransform(st.t); dst.setLineDash(st.d); };
  const fullClear = (ctx, [x, y, w, h]) => ctx.getTransform().isIdentity && x <= 0 && y <= 0 && w >= ctx.canvas.width && h >= ctx.canvas.height && x + w >= ctx.canvas.width && y + h >= ctx.canvas.height;
  const materialize = (ctx, m, props) => {
    if (!m.c) {
      const c = document.createElement('canvas');
      privateCanvases.add(c);
      c.width = ctx.canvas.width; c.height = ctx.canvas.height;
      m.c = c; m.ctx = c.getContext('2d', ctx.getContextAttributes());
    }
    if (m.c.width !== ctx.canvas.width) m.c.width = ctx.canvas.width; if (m.c.height !== ctx.canvas.height) m.c.height = ctx.canvas.height;
    if (ctx.canvas.width > 0 && ctx.canvas.height > 0) {
      m.ctx.save(); m.ctx.setTransform(1, 0, 0, 1, 0, 0); m.ctx.globalAlpha = 1; m.ctx.globalCompositeOperation = 'copy';
      m.ctx.filter = 'none'; m.ctx.shadowBlur = 0; m.ctx.shadowColor = 'rgba(0,0,0,0)';
      m.ctx.drawImage(ctx.canvas, 0, 0); m.ctx.restore();
    }
    for (const st of m.stack) { applySnap(m.ctx, st); m.ctx.save(); }
    if (m.pathReset) m.ctx.beginPath();
    // 路径不属于 save/restore 的状态栈：每个子段按当时的 CTM 回放；参数存值拷贝，调用方事后改数组或 radii 对象不影响已记录的子段。
    for (const [pk, pa, pt] of m.path) { m.ctx.setTransform(pt); m.ctx[pk](...pa); }
    applySnap(m.ctx, snap(ctx, props));
    m.stack.length = m.path.length = 0; m.tx = null; m.pathReset = false; m.live = true;
  };
  for (const C of [window.HTMLCanvasElement, window.OffscreenCanvas].filter(Boolean)) {
    for (const k of ['width', 'height']) {
      const d = Object.getOwnPropertyDescriptor(C.prototype, k);
      Object.defineProperty(C.prototype, k, { ...d, set(v) {
        d.set.call(this, v);
        const m = byCanvas.get(this); if (m) { if (m.c) m.c[k] = this[k]; reset(m); }
      } });
    }
  }
  const patterns = new WeakMap();
  for (const C of [window.CanvasRenderingContext2D, window.OffscreenCanvasRenderingContext2D].filter(Boolean)) {
    const props = [];
    for (const k of Object.getOwnPropertyNames(C.prototype)) {
      const d = Object.getOwnPropertyDescriptor(C.prototype, k);
      if (d.set) {
        if (d.get) props.push(k);
        Object.defineProperty(C.prototype, k, { ...d, set(v) {
          const pat = patterns.get(v);
          try { const m = state(this); if (m && !m.live && pat) { materialize(this, m, props); m.text = true; } } catch { qa.backgroundError = true; }
          d.set.call(this, v);
          try { const m = state(this); if (m?.live) m.ctx[k] = pat || this[k]; } catch { qa.backgroundError = true; }
        } });
      } else if (typeof d.value === 'function' && !/^(constructor$|get|is|measure|create(?!Pattern))/.test(k)) {
        const isText = k === 'fillText' || k === 'strokeText', isSrc = k === 'drawImage' || k === 'createPattern';
        Object.defineProperty(C.prototype, k, { ...d, value: function (...args) {
          let m, src;
          try { m = state(this); src = isSrc ? byCanvas.get(args[0]) : null; if (m && !m.live && (isText || src?.text || k === 'clip')) materialize(this, m, props); } catch { qa.backgroundError = true; }
          const result = d.value.apply(this, args);
          try {
            if (!m) return result;
            if (k === 'save') { m.depth++; if (m.live) m.ctx.save(); else { m.stack.push(snap(this, props)); m.tx = null; } }
            else if (k === 'restore') { if (m.depth > 0 && --m.depth < m.clipDepth) m.clipDepth = Infinity; if (m.live) m.ctx.restore(); else { m.stack.pop(); m.tx = null; } }
            else if (k === 'reset') { reset(m); if (m.c) m.ctx.reset?.(); }
            else if (m.live) {
              if (isText) m.text = true;
              else if (k === 'clearRect' && m.depth === 0 && m.clipDepth === Infinity && fullClear(this, args)) { m.live = m.text = m.pathReset = false; m.path.length = 0; m.tx = null; }
              else {
                if (k === 'clip') m.clipDepth = Math.min(m.clipDepth, m.depth);
                if (src?.text) { args[0] = src.c; m.text = true; }
                const copy = m.ctx[k](...args);
                if (k === 'createPattern' && result && copy) patterns.set(result, copy);
              }
            } else if (k === 'beginPath') { m.path.length = 0; m.pathTx = null; m.pathReset = true; }
            else if (PATH_OP.test(k)) m.path.push([k, args.map(copyArg), m.tx ??= this.getTransform()]);
            else if (TX_OP.test(k)) m.tx = null;
          } catch { qa.backgroundError = true; }
          return result;
        } });
      }
    }
  }
  const patternTransform = CanvasPattern.prototype.setTransform;
  CanvasPattern.prototype.setTransform = function (...args) {
    const ret = patternTransform.apply(this, args);
    try { const p = patterns.get(this); if (p) patternTransform.apply(p, args); } catch { qa.backgroundError = true; }
    return ret;
  };
  // DevTools 的 inspector stylesheet 不改作品 DOM、inline style、画布内容或画布状态；清空即可还原。
  qa.backgroundCSS = bounds => {
    const cvs = [...document.querySelectorAll('canvas')];
    const gl = cvs.filter(c => c.__bmType === 'webgl');
    const selector = el => {
      let s = '';
      while (el.parentElement) {
        s = `>:nth-child(${[...el.parentElement.children].indexOf(el) + 1})` + s;
        el = el.parentElement;
      }
      return ':root' + s;
    };
    const hideDom = '*{-webkit-text-fill-color:transparent!important;text-shadow:none!important;-webkit-text-stroke:0!important}svg text,svg tspan{fill:transparent!important;stroke:transparent!important}';
    let text = hideDom, layer = hideDom;
    for (const c of cvs) {
      const m = byCanvas.get(c), cs = getComputedStyle(c), sel = selector(c);
      const overlay = c.__bmType === '2d' && gl.some(g => (+getComputedStyle(g).zIndex || 0) < (+cs.zIndex || 0));
      if (overlay) layer += `${sel}{visibility:hidden!important}`;
      if (!m?.text) continue;
      const rect = c.getBoundingClientRect();
      // 移开原画布的替换内容，作品原有的 CSS 背景仍在。
      if (cs.objectFit !== 'fill' || cs.objectPosition !== '50% 50%') { qa.backgroundError = true; continue; }
      let image = m.c, size = '100% 100%', pos = '0 0';
      // 一比一的未变换画布可精确裁切镜像；不能按屏幕轴换算的画布保留原 CSS 合成。
      let aligned = Number.isInteger(rect.left) && Number.isInteger(rect.top) && rect.width === c.width && rect.height === c.height &&
        c.clientWidth === c.width && c.clientHeight === c.height && ['paddingLeft','paddingRight','paddingTop','paddingBottom'].every(k => cs[k] === '0px');
      for (let el = c; aligned && el; el = el.parentElement) {
        const st = getComputedStyle(el);
        aligned = [st.transform, st.scale, st.rotate, st.translate, st.perspective, st.filter, st.offsetPath].every(v => v === 'none') && st.zoom === '1';
      }
      if (aligned) {
        if (!bounds.some(b => b.x < rect.right && b.y < rect.bottom && b.x + b.width > rect.left && b.y + b.height > rect.top)) continue;
        const tile = m.tile ??= document.createElement('canvas'); privateCanvases.add(tile);
        const x = Math.max(0, Math.min(...bounds.map(b => b.x)) - rect.left), y = Math.max(0, Math.min(...bounds.map(b => b.y)) - rect.top);
        tile.width = Math.min(c.width, Math.max(...bounds.map(b => b.x + b.width)) - rect.left) - x;
        tile.height = Math.min(c.height, Math.max(...bounds.map(b => b.y + b.height)) - rect.top) - y;
        tile.getContext('2d', m.ctx.getContextAttributes()).drawImage(m.c, x, y, tile.width, tile.height, 0, 0, tile.width, tile.height);
        image = tile; size = `${tile.width}px ${tile.height}px`; pos = `${x}px ${y}px`;
      }
      const css = `${sel}{object-position:-100000px -100000px!important;background-image:url(${image.toDataURL()}),${cs.backgroundImage}!important;background-size:${size},${cs.backgroundSize}!important;background-position:${pos},${cs.backgroundPosition}!important;background-repeat:no-repeat,${cs.backgroundRepeat}!important;background-origin:content-box,${cs.backgroundOrigin}!important;background-clip:content-box,${cs.backgroundClip}!important}`;
      text += css;
      if (!overlay) layer += css;
    }
    return { text, layer, error: !!qa.backgroundError, scrollX, scrollY };
  };
}

export async function installPageQa(page, origin) {
  await page.addInitScript({ content: `(${PROBE})(null);(${installBackgrounds})();` });
  await page.route(url => url.origin === origin && THREE_MODULE.test(url.pathname) && !url.searchParams.has('bmqa'), route =>
    route.fulfill({ contentType: 'text/javascript', body: threeShim(new URL(route.request().url()).pathname.split('/').at(-1)) }));
}

export async function beginPageQaFrame(film) {
  await film.page.evaluate(() => {
    const q = window.__BMQA;
    q.runs = []; q.plates = []; q.platesSeen.clear(); q.rec = q.platesRec = true;
  });
}

const sheets = new WeakMap();
async function inspectorSheet(page) {
  if (!sheets.has(page)) {
    const session = await page.context().newCDPSession(page);
    await session.send('DOM.enable'); await session.send('CSS.enable');
    const { frameTree } = await session.send('Page.getFrameTree');
    const { styleSheetId } = await session.send('CSS.createStyleSheet', { frameId: frameTree.frame.id });
    sheets.set(page, { setCSS: text => session.send('CSS.setStyleSheetText', { styleSheetId, text }),
      async capture(clip) {
        const { data } = await session.send('Page.captureScreenshot', { format: 'png', fromSurface: true, optimizeForSpeed: true, captureBeyondViewport: false, clip });
        return Buffer.from(data, 'base64');
      } });
  }
  return sheets.get(page);
}

// 同一 id 换了字是另一条轨；同帧重报同一条时取最后一条，与 QA 的逐帧表一致。
function updatePeaks(peaks, row, derived, width, height) {
  const items = new Map();
  for (const it of sampleTextItems(row, derived, width, height)) if (!it.bad) items.set(JSON.stringify([it.id, it.text]), it);
  const changed = [];
  for (const [key, it] of items) {
    const alpha = it.alpha ?? 1, prev = peaks.get(key);
    if (alpha <= (prev?.alpha ?? 0.02)) {
      if (alpha === prev?.alpha) prev.tied.push({ row, it });   // 并列帧留着：第一帧不够清楚时换一帧
      continue;
    }
    const peak = { row, it, alpha, tied: [{ row, it }] };
    peaks.set(key, peak); changed.push(peak);
  }
  return changed;
}

// 只保存 WCAG 取样实际会读的区域（含字框外的背景），不为一个小标题截全画幅。
async function snapshotPeaks(film, peaks, onPng) {
  const { width, height } = film.page.viewportSize();
  const input = onPng && decodePng(onPng);
  const regions = [];
  for (const peak of peaks) {
    const b = peak.it.box;
    const x0 = Math.max(0, Math.floor(b[0])), y0 = Math.max(0, Math.floor(b[1]));
    const x1 = Math.min(width, Math.ceil(b[2])), y1 = Math.min(height, Math.ceil(b[3]));
    if (x1 - x0 < 2 || y1 - y0 < 2) { peak.outside = true; continue; }
    const pad = Math.max(4, Math.round(0.3 * (y1 - y0)));
    const x = Math.max(0, x0 - pad), y = Math.max(0, y0 - pad);
    const w = Math.min(width, x1 + pad) - x, h = Math.min(height, y1 + pad) - y;
    const clip = { x, y, width: w, height: h, scale: 1 };
    const region = { clip, box: [b[0] - x, b[1] - y, b[2] - x, b[3] - y] };
    if (input) { // PNG 母版本来就已截取，不再多截前景，不为一条字保留整张母版。
      const data = Buffer.allocUnsafe(w * h * 4);
      for (let i = 0; i < h; i++) data.set(input.data.subarray(((y + i) * width + x) * 4, ((y + i) * width + x + w) * 4), i * w * 4);
      region.on = { width: w, height: h, data };
    }
    regions.push({ peak, region });
  }
  if (!regions.length) return;
  const css = await film.page.evaluate(bounds => window.__BMQA.backgroundCSS(bounds), regions.map(p => p.region.clip));
  if (css.error) return; // 缺证据让 QA 报缺失，不拿另一帧顶替。
  const { capture, setCSS } = await inspectorSheet(film.page);
  for (const { region: r } of regions) {
    r.clip.x += css.scrollX; r.clip.y += css.scrollY;
    r.on ??= decodePng(await capture(r.clip));
  }
  try {
    await setCSS(css.text);
    for (const { peak, region: r } of regions) {
      peak.measurement = measureContrast(r.on, decodePng(await capture(r.clip)), r.box, Infinity);
    }
    if (css.layer !== css.text) {
      // 仅对未分离的路径字取隐藏整层的背景。
      const fallback = regions.filter(({ peak }) => !peak.measurement?.separable);
      if (fallback.length) {
        await setCSS(css.layer);
        for (const { peak, region: r } of fallback) {
          const faint = peak.measurement?.faint;
          peak.measurement = measureContrast(r.on, decodePng(await capture(r.clip)), r.box);
          if (faint && !peak.measurement.separable) peak.measurement.faint = true;
          peak.via = 'layer';
        }
      }
    }
    for (const { peak, region } of regions) if (peak.measurement && !peak.measurement.separable) peak.blind = region;
  } finally { await setCSS(''); }
}

// 画进画面里的字藏不掉：probe 是带 ?notext=1 的同一帧，拿它当背景；两张一样（作品不认 notext）就还是没量到
async function snapshotBare(probe, peaks) {
  const { capture } = await inspectorSheet(probe.page), shots = [];
  for (const { blind: { clip, on, box } } of peaks) shots.push({ on, off: decodePng(await capture(clip)), box });
  for (const [i, m] of bareContrasts(shots).entries()) {
    if (m?.separable || m?.plate) Object.assign(peaks[i], { measurement: m, via: 'notext' });
    else if (m?.faint) peaks[i].measurement.faint = true;
  }
}

export function samplePageQaFrame(film, frame, fps) {
  return film.page.evaluate(async ({ frame, fps }) => {
    const q = window.__BMQA;
    q.rec = q.platesRec = false;
    const sample = await q.sampleTexts(frame, frame / fps);
    return { ...sample, plates: q.plates.map(({ src, ...p }) => {
      const u = new URL(src, document.baseURI);
      if (u.origin !== location.origin) throw new Error('面片来源不在本地渲染根内');
      return { ...p, file: decodeURIComponent(u.pathname).replace(/^\/+/, '') };
    }), contrast: [] };
  }, { frame, fps });
}

export async function endPageQaFrame(film, { frame, fps, peaks, onPng = null }) {
  const row = await samplePageQaFrame(film, frame, fps);
  const { width, height } = film.page.viewportSize();
  // 首次完全显现可直接取证；亚 1 的峰值要等分块结束才能确定。
  const now = updatePeaks(peaks, row, !film.contract.texts, width, height).filter(p => p.alpha === 1);
  if (now.length) {
    await snapshotPeaks(film, now, onPng);
    for (const peak of now) peak.sampled = true;
  }
  return row;
}

export async function finishPageQaChunk(film, rows, peaks, revisit, plateOpts = {}) {
  const { signal = null, guardOp = null } = plateOpts;
  const runOp = (fn, action) => (guardOp ? guardOp(fn, action) : fn());
  // 按帧号从小到大回访；第一帧不够清楚的（多半刚淡入、还没画完）换到本块并列帧正中那一帧（只会往后，顺序累积页不用倒回去）
  const due = Map.groupBy([...peaks.values()], p => p.row.f);
  while (due.size) {
    signal?.throwIfAborted?.();
    const f = Math.min(...due.keys()), list = due.get(f), missing = list.filter(p => !p.sampled);
    due.delete(f);
    if (missing.length) await revisit(f, probe => snapshotPeaks(probe, missing, null));
    const blind = list.filter(p => p.blind);
    if (blind.length) {
      // 作品的 notext 这条路自己出错不该拖垮出片：照旧记没测到，写明为什么
      try { await revisit(f, probe => snapshotBare(probe, blind), true); } catch (e) {
        signal?.throwIfAborted?.();
        for (const p of blind) p.measurement.notextError = String(e?.message ?? e).slice(0, 300);
      }
    }
    for (const peak of list) {
      const { it: { id, text, box }, row, measurement, outside, via = 'text', tied } = peak;
      const mid = tied?.[tied.length >> 1] ?? peak;
      if (mid.row.f > f && !(measurement?.ratio >= 4.5)) {   // 4.5:1：质检建议的下限
        Object.assign(peak, mid, { sampled: false, measurement: undefined, blind: undefined, outside: undefined, via: undefined });
        due.set(mid.row.f, [...due.get(mid.row.f) ?? [], peak]);
      } else if (measurement || outside) row.contrast.push({ id, text, box, via, ...(measurement || { separable: false }) });
    }
  }
  signal?.throwIfAborted?.();
  const fonts = await runOp(() => fontInventory(film), '字体清单采集');
  for (const face of fonts.faces) {
    if (!face.bin) {
      const bytes = loadFaceBytes(face, film.origin, ROOT);
      if (Buffer.isBuffer(bytes)) face.bin = bytes.toString('base64');
    }
    face.base = face.base?.replace(film.origin, 'http://page.invalid');
    face.src = face.src?.replaceAll(film.origin, 'http://page.invalid');
  }
  const { three, platesErr } = await runOp(
    () => film.page.evaluate(() => ({ three: window.__BMQA.three, platesErr: window.__BMQA.platesErr })),
    '页面质检状态读取',
  );
  const images = [];
  for (const file of new Set(rows.flatMap(row => row.plates.map(p => p.file)))) {
    signal?.throwIfAborted?.();
    const abs = path.resolve(ROOT, file);
    if (!abs.startsWith(path.resolve(ROOT) + path.sep)) throw new Error('面片路径不在渲染根内');
    const analysis = await analyzePlate(abs, plateOpts);
    images.push({ file, analysis: { ...analysis, options: plateEdgeOptions(plateOpts) } });
  }
  return { rows, fonts, images, info: { hasTexts: film.contract.texts, dur: film.contract.dur, gpu: film.gpu }, three, platesErr, externalRequests: [...film.external] };
}

export function mergePageQaChunks(parts, { width, height, fps, frameCount, firstFrame = 0 }) {
  const rows = parts.flatMap(p => p.rows).sort((a, b) => a.f - b.f);
  if (!Number.isSafeInteger(frameCount) || frameCount <= 0 || rows.length !== frameCount || rows.some((s, i) => s.f !== firstFrame + i ||
      !Array.isArray(s.runs) || !Array.isArray(s.dom) || !Array.isArray(s.plates) || !Array.isArray(s.contrast))) throw new Error('页面 QA 分块缺帧、重帧或缺少探针记录');
  const info = parts[0].info;
  if (parts.some(p => p.info.hasTexts !== info.hasTexts || p.three !== parts[0].three)) throw new Error('页面 QA 分块的探针契约不一致');
  const peaks = new Map();
  for (const row of rows) updatePeaks(peaks, row, !info.hasTexts, width, height);
  // 各块只量了自己那一段：认离全片并列帧正中最近的那次，和现开页面的查法一致。
  // 不认画得最多或最清楚的：淡入到一半的字又散又淡，像素反而多，正常的片子会被拦
  for (const [key, peak] of peaks) {
    const [id, text] = JSON.parse(key), mid = peak.tied[peak.tied.length >> 1].row.f;
    const near = peak.tied.filter(t => t.row.contrast.some(x => x.id === id && x.text === text))
      .sort((a, b) => Math.abs(a.row.f - mid) - Math.abs(b.row.f - mid))[0];
    if (near) peak.row = near.row;
  }
  const uniq = list => [...new Set(list.map(x => JSON.stringify(x)))].map(x => JSON.parse(x));
  const base = { schemaVersion: 1, source: 'page-render', width, height, fps, frameCount, firstFrame };
  const fonts = Object.fromEntries(['faces', 'set', 'errors', 'inked'].map(k => [k, uniq(parts.flatMap(p => p.fonts[k] ?? []))]));
  return {
    texts: { ...base, info: { ...info, viewport: [width, height] }, fonts, externalRequests: [...new Set(parts.flatMap(p => p.externalRequests))],
      frames: rows.map(({ plates, contrast, ...s }, f) => ({ ...s, f, contrast: contrast.filter(x => peaks.get(JSON.stringify([x.id, x.text]))?.row.f === s.f) })) },
    plates: { ...base, frames: frameCount, three: parts[0].three, platesErr: parts.find(p => p.platesErr)?.platesErr || null,
      images: uniq(parts.flatMap(p => p.images || [])), placements: rows.some(s => s.plates.length) ? rows.map((s, f) => ({ f, plates: s.plates })) : [] },
  };
}
