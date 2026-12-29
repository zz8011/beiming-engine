// 北冥引擎 · 纯 CPU Canvas 2D 宿主，逐帧把 Skia 的 RGBA8 交给 FFmpeg。
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, mkdtemp, readFile, rename, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { CliError } from '../../core/foundation/cli.mjs';
import { inRanges, parseFont, parseUnicodeRange } from '../../core/foundation/font.mjs';
import { frameOf, REF_FPS, setFilmFps } from '../core/clock.js';
import { probe } from '../render/lib/ffmpeg.mjs';
import { designFit, normalizeTexts } from '../stage/film.js';
import { listRegisteredFonts, loadCanvas, loadFilmFonts } from './canvas.mjs';
import { startEncoder } from './encode.mjs';
import { rangeCoversAny, readJson, registerCanvasFontsIso, REPO_URL, resolveNodePath } from './io.mjs';

const workPolicies = new WeakMap();
const fontScope = new AsyncLocalStorage();
let textGuardInstalled = false;
const fontHint = '注册包含这些字形的 WOFF2 子集，并在 Canvas 文字样式里使用对应字族';
const invisible = /[\p{White_Space}\p{Cc}\p{Cf}\p{Variation_Selector}]/u;
const familyKey = family => family.trim().toLowerCase();

export function assertGlyphCoverage(texts, registeredGlyphSets = []) {
  const missing = new Set();
  for (const item of Array.isArray(texts) ? texts : [texts]) {
    const text = typeof item === 'string' ? item : item?.alpha <= 0 || item?.drawn === true ? '' : item?.text;
    for (const ch of text ?? '') {
      if (!invisible.test(ch) && !registeredGlyphSets.some(set => set.has(ch.codePointAt(0)))) missing.add(ch);
    }
  }
  if (missing.size) {
    const labels = [...missing].map(ch => `「${ch}」U+${ch.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}`);
    throw new CliError('contract.font-missing', `已注册的 WOFF2 字族缺少字形 ${labels.join('、')}`, fontHint);
  }
}

function rejectPost(post) {
  if (post != null) throw new CliError('contract.c2d-direct-no-post', 'Canvas 2D 直通宿主不支持 post 后期回调', '改走 WebGPU 离屏路径（beiming offscreen render）');
}

async function explicitFaces(fonts, { baseDir, base, glyphs }) {
  const root = baseDir != null ? resolveNodePath(baseDir, base) : base != null ? resolveNodePath('.', base) : resolveNodePath(REPO_URL);
  const cps = glyphs == null ? null : Array.from(String(glyphs), ch => ch.codePointAt(0));
  const faces = [];
  for (const spec of fonts) {
    if (spec?.manifest) {
      const manifest = resolveNodePath(spec.manifest, root);
      const { chunks = [] } = await readJson(manifest);
      for (const chunk of chunks) {
        if (rangeCoversAny(chunk.unicodeRange, cps)) {
          faces.push({ ...chunk, family: spec.family, src: resolve(dirname(manifest), chunk.file), weight: spec.weight ?? chunk.weight, style: spec.style ?? chunk.style });
        }
      }
    } else {
      faces.push({ ...spec, src: spec?.src ? resolveNodePath(spec.src, root) : undefined });
    }
  }
  await registerCanvasFontsIso(faces);
  return faces;
}

async function woff2Coverage(faces, cache = null) {
  const coverage = new Map();
  for (const face of faces) {
    const rangeKey = `${face.src}|${face.unicodeRange ?? ''}`;
    let faceCps = cache?.ranges.get(rangeKey);
    if (!faceCps) {
      let font = cache?.fonts.get(face.src);
      if (!font) {
        try { font = parseFont(await readFile(face.src)); }
        catch (cause) { throw new CliError('contract.font-missing', `无法核对字族「${face.family}」的字体文件 cmap`, { hint: fontHint, cause }); }
        cache?.fonts.set(face.src, font);
      }
      faceCps = new Set();
      if (font.format === 'woff2') {
        const ranges = parseUnicodeRange(face.unicodeRange);
        for (const cp of font.cps) if (inRanges(cp, ranges)) faceCps.add(cp);
      }
      cache?.ranges.set(rangeKey, faceCps);
    }
    if (!faceCps.size) continue;
    const key = familyKey(face.family);
    const set = coverage.get(key) ?? new Set();
    for (const cp of faceCps) set.add(cp);
    coverage.set(key, set);
  }
  return coverage;
}

function mergeCoverage(target, source) {
  for (const [key, cps] of source) {
    let set = target.get(key);
    if (!set) {
      set = new Set();
      target.set(key, set);
    }
    for (const cp of cps) set.add(cp);
  }
}

// Canvas font 简写里先取字号后的首选字族。通用字族或系统字体不能替代作品的 WOFF2。
function primaryFamily(font) {
  const list = /(?:^|\s)\d*\.?\d+(?:px|pt|em|rem|%|vh|vw)(?:\s*\/\s*\S+)?\s+(.+)$/i.exec(font)?.[1];
  const match = list && /^\s*(?:"([^"]+)"|'([^']+)'|([^,]+))/.exec(list);
  return match ? familyKey(match[1] ?? match[2] ?? match[3]) : '';
}

async function loadGuardedCanvas() {
  const canvas = await loadCanvas();
  if (!textGuardInstalled) {
    const proto = Object.getPrototypeOf(canvas.createCanvas(1, 1).getContext('2d'));
    for (const method of ['fillText', 'strokeText']) {
      const original = proto[method];
      proto[method] = function (text, ...args) {
        const scope = fontScope.getStore();
        if (scope && this.globalAlpha > 0) {
          const family = primaryFamily(this.font);
          if (scope.mode === 'capture') {
            const filmSet = scope.coverage.get(family);
            // 立即快照绘制时刻的字体覆盖，防止先画字再注册 WOFF2 的时序绕过。
            const registered = listRegisteredFonts()
              .filter(face => familyKey(face.family) === family)
              .map(face => ({ ...face, src: face.file }));
            scope.draws.push({
              text: String(text),
              family,
              coverage: filmSet ? new Set(filmSet) : null,
              registered,
            });
          } else {
            const set = scope.get(family);
            assertGlyphCoverage(String(text), set ? [set] : []);
          }
        }
        return original.call(this, text, ...args);
      };
    }
    textGuardInstalled = true;
  }
  return canvas;
}

export async function verifyConstructionDraws(draws = []) {
  if (!draws.length) return;
  const cache = { fonts: new Map(), ranges: new Map() };
  for (const draw of draws) {
    const sets = [];
    if (draw.coverage?.size) sets.push(draw.coverage);
    if (draw.registered?.length) {
      const registeredCoverage = await woff2Coverage(draw.registered, cache);
      const regSet = registeredCoverage.get(draw.family);
      if (regSet?.size) sets.push(regSet);
    }
    assertGlyphCoverage(draw.text, sets);
  }
}

export async function withStrictFontConstruction(strictFonts, fn) {
  await loadGuardedCanvas();
  if (!strictFonts) return fontScope.run(null, fn);
  const parent = fontScope.getStore();
  const coverage = new Map();
  if (parent?.mode === 'capture') mergeCoverage(coverage, parent.coverage);
  const scope = { mode: 'capture', draws: [], coverage };
  const result = await fontScope.run(scope, fn);
  await verifyConstructionDraws(scope.draws);
  return result;
}

export async function createDirectCanvasFilm({
  width: W, height: H, designWidth, designHeight, fit,
  fonts = null, fontsDir = null, glyphs = null, baseDir, base, refHeight = 1080, strictFonts = true,
} = {}) {
  const F = designFit({ width: W, height: H, designWidth, designHeight, fit });
  const { createCanvas } = await loadGuardedCanvas();
  const dir = fontsDir ? resolveNodePath(fontsDir, base ?? baseDir) : null;
  const subset = dir ? await loadFilmFonts(dir) : null;
  const faces = (subset?.list.fonts ?? []).map(face => ({ ...face, src: resolve(dir, face.file) }));
  if (fonts?.length) faces.push(...await explicitFaces(fonts, { baseDir, base, glyphs }));
  const coverage = await woff2Coverage(faces);
  const scope = fontScope.getStore();
  if (strictFonts && scope?.mode === 'capture') mergeCoverage(scope.coverage, coverage);
  const glyphSets = [...coverage.values()];

  const canvas = createCanvas(W, H), ctx = canvas.getContext('2d');
  canvas.__bmOverlay = true;
  let saveDepth = 0, frameFloor = 0;
  const { save, restore } = ctx;
  ctx.save = function () { save.call(this); saveDepth++; };
  ctx.restore = function () {
    if (saveDepth > frameFloor) { restore.call(this); saveDepth--; }
  };

  function work({ dur, fps, draw, texts = null, post = null, events = null, timeline = null }) {
    rejectPost(post);
    if (typeof draw !== 'function') throw new TypeError('createDirectCanvasFilm.work：需要 draw(ctx, t, f) 函数');
    const rate = setFilmFps(fps ?? REF_FPS);
    const time = f => Math.min(f / rate, Math.max(0, dur - 1e-6));
    const directWork = {
      dur,
      ...(events ? { events } : {}),
      ...(timeline ? { timeline } : {}),
      texts: f => normalizeTexts(typeof texts === 'function' ? texts(time(f)) : texts ?? []),
      render(f, { strictFonts: enforce = strictFonts, preflighted = false } = {}) {
        const t = time(f);
        setFilmFps(rate);
        if (enforce && !preflighted) assertGlyphCoverage(directWork.texts(f), glyphSets);
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.globalCompositeOperation = 'source-over';
        ctx.globalAlpha = 1;
        ctx.clearRect(0, 0, W, H);
        const baseDepth = saveDepth;
        ctx.save();
        frameFloor = saveDepth;
        try { fontScope.run(enforce ? coverage : null, draw, ctx, t, frameOf(t, rate)); }
        finally {
          frameFloor = 0;
          while (saveDepth > baseDepth) ctx.restore();
        }
        const { buffer, byteOffset, byteLength } = ctx.getImageData(0, 0, W, H).data;
        return new Uint8Array(buffer, byteOffset, byteLength);
      },
      dispose() {},
    };
    workPolicies.set(directWork, { strictFonts, glyphSets });
    return directWork;
  }

  return { canvas, ctx, W, H, K: F.K, DW: F.DW, DH: F.DH, design: F.design, fit: F.fit, fonts: subset, refHeight, work };
}

export async function renderCanvasDirect({
  work, from, to, width, height, fps, out, crf = 14, preset = 'medium', gop = null, timescale = null, signal, strictFonts,
} = {}) {
  rejectPost(work?.post);
  if (typeof work?.render !== 'function') throw new CliError('contract.c2d-direct-work', '作品必须返回带 render(f) 的 RGBA8 工作对象');
  if (![from, to].every(Number.isSafeInteger) || from < 0 || to <= from) throw new CliError('usage.bad-value', '帧区间必须是非负且递增的整数 [from, to)');
  if (![width, height].every(n => Number.isSafeInteger(n) && n >= 16 && n % 2 === 0) || !Number.isFinite(fps) || fps <= 0) {
    throw new CliError('usage.bad-value', '画幅宽高必须是至少 16 的偶整数，帧率必须大于 0');
  }
  const policy = workPolicies.get(work);
  const enforce = strictFonts ?? policy?.strictFonts ?? true;
  signal?.throwIfAborted();
  let customCoverage;
  if (enforce && !policy) {
    await loadGuardedCanvas();
    customCoverage = await woff2Coverage(listRegisteredFonts().map(face => ({ ...face, src: face.file })));
  }
  if (enforce) {
    const glyphSets = policy?.glyphSets ?? [...customCoverage.values()];
    if (typeof work.texts === 'function') {
      for (let f = from; f < to; f++) {
        signal?.throwIfAborted();
        assertGlyphCoverage(await work.texts(f), glyphSets);
      }
    } else {
      assertGlyphCoverage(work.texts, glyphSets);
    }
  }

  signal?.throwIfAborted();
  const dest = resolve(out);
  await mkdir(dirname(dest), { recursive: true });
  const tmp = await mkdtemp(join(dirname(dest), '.c2d-direct-'));
  const staged = join(tmp, 'video.mp4');
  let encoder, aborting, renderMs = 0;
  const abort = () => { aborting ??= encoder.abort(); };
  const now = () => performance.now(); // determinism-ok: 只统计吞吐，不参与绘制或编码
  const start = now();
  try {
    signal?.throwIfAborted();
    encoder = startEncoder({ width, height, fps, out: staged, crf, preset, gop, timescale, encoder: 'x264', pixFmt: 'rgba' });
    signal?.addEventListener('abort', abort, { once: true });
    for (let f = from; f < to; f++) {
      signal?.throwIfAborted();
      const tick = now();
      const pixels = policy
        ? await work.render(f, { strictFonts: enforce, preflighted: enforce })
        : await fontScope.run(customCoverage, () => work.render(f));
      renderMs += now() - tick;
      if (!(pixels instanceof Uint8Array) || pixels.byteLength !== width * height * 4) {
        throw new CliError('contract.c2d-direct-frame', `第 ${f} 帧必须返回 ${width * height * 4} 字节的 RGBA8 Uint8Array`);
      }
      // 自定义工作可能在下一帧复用缓冲区，此时 stdin 还可能排队持有上一帧。
      await encoder.write(policy ? pixels : new Uint8Array(pixels));
    }
    await encoder.finish();
    const elapsed = (now() - start) / 1000;
    const frames = to - from;
    const { video } = await probe(staged, { signal });
    if (video?.frames !== frames) throw new CliError('contract.c2d-direct-output', `成片应有 ${frames} 帧，探测到 ${video?.frames ?? '无视频流'}`);
    const { range, space, primaries, transfer } = video.color;
    if (range !== 'tv' || [space, primaries, transfer].some(tag => tag !== 'bt709')) {
      throw new CliError('contract.c2d-direct-output', `成片色彩标记不是 BT.709 有限范围（${range} / ${space} / ${primaries} / ${transfer}）`);
    }
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(staged, { signal })) hash.update(chunk);
    signal?.throwIfAborted();
    await rename(staged, dest);
    const renderSeconds = renderMs / 1000;
    return { frames, fps, width, height, renderSeconds, encodeSeconds: Math.max(0, elapsed - renderSeconds), fpsAvg: frames / elapsed, sha256: hash.digest('hex') };
  } catch (error) {
    if (encoder) { abort(); await aborting; }
    signal?.throwIfAborted();
    throw error;
  } finally {
    signal?.removeEventListener('abort', abort);
    await rm(tmp, { recursive: true, force: true });
  }
}
