// 北冥 QA · texts：画面文字。打开作品页面，逐帧 render(t) 后读 window.TEXTS(t)（附录 C5：[{ text, box:[x,y,w,h], alpha, font }]；
// 也接受现有的 { id, text, x0, y0, x1, y1 }），并用探针记下同一帧里每次画字的字体与实际不透明度：
//   inframe    方框完整在画内
//   safe-area  方框在图文安全区内（档位 safeArea.title，16:9 为 EBU R95 每边 5%）
//   duration   不透明度 ≥ opaqueAlpha 的连续停留 ≥ max(minHoldSec, 字数×perUnitSec)（硬门）；导演规范的 字数÷4.5＋1.5 秒为软项
//   contrast   选每条文字最不透明的一帧，开、关文字各截一张无损图：差别大的像素是字，其余是背景；相对亮度对比 < 3:1 硬失败，< 4.5:1 软项
//   glyphs     每个字按 CSS 字体匹配规则逐家族查 cmap：落到系统字体（含 sans-serif 等通用族）即失败；字体没加载完也算失败。
//              条目没写 font：加载的字体里也没有的字同样失败；有、但认不出是哪款写的，和写了 drawn: true 的（自己一笔笔画的、贴的字图）一样只请人看那一帧。
//              D 路线没有网页字体：拿开、关文字的两张图和同一款字体画的参考形状逐字比对，画面上没有报的那行字即失败
//   cjk-break  每条文字（\n 分出的每一行）行首不是收尾标点、行尾不是开头标点（规则表来自 engine/overlay/cjk.js；软项）
// 页面没有 TEXTS 时，用探针记下的画字调用与 DOM 文字代替（「推导模式」，停留时长只给软项）。
//
//   runTexts({ pageDir, profile, film, step, readyTimeoutMs, contrast, timeoutMs, root }) → { checks, warnings, summary }
import fs from 'node:fs';
import path from 'node:path';
import { makeCheck, finding, settle, notRun } from '../lib/checks.mjs';
import { usageError } from '../lib/cli-kit.mjs';
import { readPageRecord, checkPageRecordSpec, openPage, sampleFrames, fontInventory, screenshotSet } from '../lib/page.mjs';
import { openOffscreen, sampleFramesOffscreen, fontInventoryOffscreen, screenshotSetOffscreen } from '../lib/offscreen.mjs';
import { parseFont, parseUnicodeRange, inRanges } from '../../../core/foundation/font.mjs';
import { decodePng } from '../../../engine/render/lib/png.mjs';
import { fpsOf, REPO_ROOT } from '../lib/profiles.mjs';
import { bareContrasts, normalizeItem, loadFaceBytes, measureContrast, sampleTextItems } from '../../../engine/render/lib/text-samples.mjs';
export { loadFaceBytes, measureContrast, sampleTextItems };
import { lintLine } from '../../../engine/overlay/cjk.js';
import { OLD_PLATE, renderTitle, titleText } from '../../../engine/pathtrace/title.mjs';
import { cachedFont, loadLock } from '../../fonts/lock.mjs';
import { compareGlyphs, drawnInk } from '../lib/drawn-text.mjs';

const GENERIC = new Set(['serif', 'sans-serif', 'monospace', 'cursive', 'fantasy', 'system-ui', 'ui-serif', 'ui-sans-serif', 'ui-monospace', 'ui-rounded', 'emoji', 'math', 'fangsong']);
const CJK = /[⺀-⿟぀-ヿ㄀-ㄯ㆐-ㇿ㐀-䶿一-鿿가-힯豈-﫿\u{20000}-\u{3134F}]/u;
// 画进画面里的字藏不掉，约定由作品自己认 ?notext=1
const NOTEXT_HINT = '字是画在画面里的（三维场景、贴图、事先画好的画布）：让作品在网址带 ?notext=1 时别画字、别的照画，质检就另开一页拿这一帧当背景来量；做不到就人看这一帧';
const SKIP_CP = cp => cp <= 0x20 || (cp >= 0x7f && cp <= 0xa0) || (cp >= 0x200b && cp <= 0x200f) || (cp >= 0xfe00 && cp <= 0xfe0f) || cp === 0xfeff;

// 读字单位：一个汉字（及假名、谚文）算 1，一串连续的拉丁字母或数字算 1，标点不算
export function readingUnits(text) {
  let n = 0;
  for (const ch of String(text)) if (CJK.test(ch)) n++;
  n += (String(text).match(/[A-Za-z0-9À-ɏ]+/g) || []).length;
  return Math.max(1, n);
}

// CSS font 简写 → { style, weight, families }
export function parseFontSpec(spec) {
  const s = String(spec || '').trim();
  const m = /^(.*?)(\d*\.?\d+)(px|pt|em|rem|%|vh|vw)(?:\s*\/\s*\S+)?\s+(.+)$/.exec(s);
  if (!m) return { style: 'normal', weight: 400, families: s ? s.split(',').map(f => f.trim().replace(/^["']|["']$/g, '')) : [] };
  const pre = m[1].trim().split(/\s+/).filter(Boolean);
  let style = 'normal', weight = 400;
  for (const t of pre) {
    if (/^(italic|oblique)$/i.test(t)) style = 'italic';
    else if (/^bold$/i.test(t)) weight = 700;
    else if (/^bolder$/i.test(t)) weight = 700;
    else if (/^lighter$/i.test(t)) weight = 300;
    else if (/^\d{3}$/.test(t)) weight = +t;
  }
  const families = [];
  let cur = '', q = null;
  for (const ch of m[4]) {
    if (q) { if (ch === q) q = null; else cur += ch; }
    else if (ch === '"' || ch === "'") q = ch;
    else if (ch === ',') { families.push(cur.trim()); cur = ''; }
    else cur += ch;
  }
  if (cur.trim()) families.push(cur.trim());
  return { style, weight, families };
}
const famKey = f => String(f || '').trim().replace(/^["']|["']$/g, '').toLowerCase();

function weightRange(w) {
  const parts = String(w ?? '400').trim().split(/\s+/).map(x => (x === 'normal' ? 400 : x === 'bold' ? 700 : +x)).filter(Number.isFinite);
  return parts.length ? [Math.min(...parts), Math.max(...parts)] : [400, 400];
}
// CSS Fonts 4 §5.2 的字重匹配：先找含目标字重的；否则按规定的方向找最近的
function pickFaces(faces, weight, style) {
  const st = faces.filter(f => (f.style === 'normal') === (style === 'normal'));
  const pool = st.length ? st : faces;
  const near = f => Math.min(Math.max(weight, f.range[0]), f.range[1]);
  const rank = p => {
    if (p === weight) return 0;
    if (weight >= 400 && weight <= 500) return p > weight && p <= 500 ? 1000 + p : p < weight ? 3000 - p : 5000 + p;
    if (weight < 400) return p < weight ? 1000 - p : 3000 + p;
    return p > weight ? 1000 + p : 3000 - p;
  };
  let best = Infinity;
  for (const f of pool) best = Math.min(best, rank(near(f)));
  return pool.filter(f => rank(near(f)) === best);
}

// 一条文字里违反行首行尾禁则的行：[{ line, kind, ch }]（\n 是硬换行，每行单独查）
export function cjkBreaks(text) {
  return String(text).split('\n').flatMap(line => lintLine(line).map(v => ({ line, kind: v.kind, ch: v.ch })));
}

export async function runTexts({ pageDir, profile, film = null, step = 1, readyTimeoutMs = 120000, contrast = true, timeoutMs = 600000, root = REPO_ROOT, size = null, offscreen = false, recorded = null }) {
  const T = profile.texts;
  const fps = recorded?.fps ?? (film?.fps || fpsOf(profile)).value;
  const [W, H] = size || [film?.width || profile.width, film?.height || profile.height];
  const warnings = [];
  const ids = ['texts.contract', 'texts.inframe', 'texts.safe-area', 'texts.duration', 'texts.contrast', 'texts.glyphs', 'texts.cjk-break'];
  const C = Object.fromEntries(ids.map(id => [id, makeCheck(id)]));
  const h = recorded || (offscreen
    ? await openOffscreen({ root, pageDir, width: W, height: H, fps, film })
    : await openPage({ root, pageDir, width: W, height: H, fps, profileId: profile.id, readyTimeoutMs, shimThree: true }));
  let barePage = null, bareError = null;
  try {
    const frameCount = recorded?.frameCount ?? film?.frameCount ?? Math.round(h.info.dur * fps);
    const contract = C['texts.contract'];
    contract.value = `${h.info.hasTexts ? '有' : '没有'} ${offscreen ? 'work.texts' : 'window.TEXTS'}；DUR ${h.info.dur} 秒；GPU ${h.info.gpu || '未知'}`;
    contract.evidence = { dur: h.info.dur, frames: frameCount, viewport: h.info.viewport, gpu: h.info.gpu, step };
    if (Math.round(h.info.dur * fps) !== frameCount) finding(contract, { key: 'dur', message: `round(DUR×fps) = ${Math.round(h.info.dur * fps)}，与作品描述的 frameCount ${frameCount} 不一致（附录 C5）` });
    if (!h.info.hasTexts) finding(contract, { key: 'no-texts', message: '页面没有 window.TEXTS(t)：改用画字探针与 DOM 文字推导（停留时长只作软项）', hint: '按附录 C5 实现 TEXTS(t)，返回 [{ text, box:[x,y,w,h], alpha, font }]' });
    if (/swiftshader|llvmpipe|software/i.test(h.info.gpu || '')) warnings.push(`页面用的是软件渲染（${h.info.gpu}），文字检查结果不受影响，只是慢`);

    const frames = [];
    for (let f = 0; f < frameCount; f += step) frames.push(f);
    if (frames[frames.length - 1] !== frameCount - 1) frames.push(frameCount - 1);
    const samples = recorded ? frames.map(f => recorded.frames[f]) : offscreen ? await sampleFramesOffscreen(h, frames, { fps }) : await sampleFrames(h, frames, { fps, dom: true, timeoutMs });
    if (h.externalRequests.length) finding(contract, { key: 'external', message: `页面请求了外网资源（已拦截）：${[...new Set(h.externalRequests)].slice(0, 3).join('、')}`, hint: '素材、字体、库全部放进仓库或作品目录（附录 C5 禁止访问外网）' });
    const badItems = new Set(), textsErrors = new Set();

    // ── 逐帧整理文字条目 ──
    const derived = !h.info.hasTexts;
    const tracks = new Map();   // id → { id, text, frames: Map<f, { box, alpha, font }>, fonts:Set }
    const runFonts = [];        // 所有画字调用（含离屏画布），缺字检查用
    const sampledFrames = new Set(frames), contrastPeaks = new Map();
    for (const s of recorded?.frames || samples) {
      // --step 只抽查布局和停留；已记录的对比度只能且必须按全片真实峰值核对。
      const sampled = sampledFrames.has(s.f);
      if (sampled && s.textsError) textsErrors.add(s.textsError);
      if (sampled) for (const r of [...s.runs, ...s.dom]) if (r.text && r.font) runFonts.push({ text: r.text, font: r.font, loaded: r.loaded, f: s.f });
      const items = new Map();
      for (const it of sampleTextItems(s, derived, W, H)) {
        if (it.bad) { if (sampled) badItems.add(it.text || '(空)'); continue; }
        items.set(JSON.stringify([it.id, it.text]), it);
      }
      for (const [key, it] of items) {
        const { font, alpha } = it;
        if ((alpha ?? 1) > (contrastPeaks.get(key)?.alphaValue ?? 0.02)) contrastPeaks.set(key, { ...it, key, f: s.f, alphaValue: alpha ?? 1 });
        if (!sampled) continue;
        let tr = tracks.get(key);
        if (!tr) {
          const sameId = [...tracks.values()].some(x => x.id === it.id);
          tr = { key, id: sameId ? `${it.id}:${it.text}` : it.id, text: it.text, frames: new Map(), fonts: new Set(), live: new Map(), drawn: false, alphaKnown: false, peak: 0 };
          tracks.set(key, tr);
        }
        tr.frames.set(s.f, { box: it.box, alpha, font });
        if (font) tr.fonts.add(font);
        for (const w of it.live) tr.live.set(JSON.stringify(w), w);
        if (it.drawn) tr.drawn = true;
        if (alpha !== null) { tr.alphaKnown = true; tr.peak = Math.max(tr.peak, alpha); }
      }
    }
    if (badItems.size) finding(contract, { key: 'bad-items', message: `TEXTS 有 ${badItems.size} 种条目缺方框或方框不是数字：${[...badItems].slice(0, 3).join('、')}` });
    if (textsErrors.size) finding(contract, { key: 'texts-error', message: `TEXTS(t) 抛错：${[...textsErrors][0]}` });
    const noAlpha = [...tracks.values()].filter(t => !t.alphaKnown).map(t => t.id);
    if (noAlpha.length && !derived) finding(contract, { key: 'no-alpha', message: `这些文字的 TEXTS 条目没有 alpha、探针也没量到不透明度，停留时长按「出现」计：${noAlpha.slice(0, 5).join('、')}`, hint: 'TEXTS 条目加 alpha 字段（附录 C5），停留时长才能按「完全显现」计' });
    settle(contract);

    // ── 画内与安全区 ──
    const sa = profile.safeArea.title;
    const safe = [sa.left * W, sa.top * H, W - sa.right * W, H - sa.bottom * H];
    const inf = C['texts.inframe'], saf = C['texts.safe-area'];
    inf.expected = `方框在 0–${W} × 0–${H} 内`;
    saf.expected = `图文安全区 x ${safe[0].toFixed(0)}–${safe[2].toFixed(0)}、y ${safe[1].toFixed(0)}–${safe[3].toFixed(0)}（每边 上${sa.top * 100}% 右${sa.right * 100}% 下${sa.bottom * 100}% 左${sa.left * 100}%）`;
    for (const tr of tracks.values()) {
      let outF = [], unsafeF = [], worstOut = 0, worstUnsafe = 0;
      for (const [f, d] of tr.frames) {
        if ((d.alpha ?? 1) <= 0.02) continue;
        const b = d.box;
        const o = Math.max(0 - b[0], 0 - b[1], b[2] - W, b[3] - H);
        if (o > 0.5) { outF.push(f); worstOut = Math.max(worstOut, o); }
        const u = Math.max(safe[0] - b[0], safe[1] - b[1], b[2] - safe[2], b[3] - safe[3]);
        if (u > 0.5) { unsafeF.push(f); worstUnsafe = Math.max(worstUnsafe, u); }
      }
      const span = list => [Math.min(...list), Math.max(...list) + 1];
      if (outF.length) finding(inf, { key: `out@${tr.id}`, target: tr.id, frames: span(outF), message: `「${tr.text}」出画 ${worstOut.toFixed(0)} px（${outF.length} 帧，第 ${Math.min(...outF)}–${Math.max(...outF)} 帧）`, hint: '文字要么完整在画内、要么完全在画外（VISUAL-DESIGN §6.3）' });
      if (unsafeF.length) finding(saf, { key: `unsafe@${tr.id}`, target: tr.id, frames: span(unsafeF), message: `「${tr.text}」越出图文安全区 ${worstUnsafe.toFixed(0)} px（${unsafeF.length} 帧，第 ${Math.min(...unsafeF)}–${Math.max(...unsafeF)} 帧）`, hint: '往画面内收，或缩字号；竖屏注意平台界面会压住上下与右侧' });
    }
    inf.value = `${tracks.size} 条文字，${inf.findings.length} 条出画`;
    saf.value = `${tracks.size} 条文字，${saf.findings.length} 条越出安全区`;
    settle(inf); settle(saf);

    // ── 停留时长 ──
    const du = C['texts.duration'];
    du.expected = `完全显现（不透明度 ≥ 该条峰值的 ${Math.round(T.opaqueAlpha * 100)}%）连续 ≥ max(${T.minHoldSec} 秒, 字数×${T.perUnitSec} 秒)；建议 ≥ 字数÷${T.targetUnitsPerSec}＋${T.targetBaseSec} 秒`;
    const durRows = [];
    for (const tr of tracks.values()) {
      const fs2 = [...tr.frames.keys()].sort((a, b) => a - b);
      const apps = [];
      for (const f of fs2) { const last = apps[apps.length - 1]; if (last && f - last[last.length - 1] <= step) last.push(f); else apps.push([f]); }
      const units = readingUnits(tr.text);
      const need = Math.max(T.minHoldSec, units * T.perUnitSec), target = units / T.targetUnitsPerSec + T.targetBaseSec;
      for (const app of apps) {
        let best = 0, cur = 0;
        for (let k = 0; k < app.length; k++) {
          const a = tr.frames.get(app[k]).alpha;
          // 「完全显现」按这条字自己的峰值不透明度算：显示层的字本来就是半透明的（如 0.85），不能按绝对 0.9 判它永远没显现
          const opaque = a === null ? true : a >= T.opaqueAlpha * (tr.peak || 1) - 1e-6;
          const contiguous = k > 0 && app[k] - app[k - 1] <= step;
          cur = opaque ? (contiguous && cur > 0 ? cur + 1 : 1) : 0;
          best = Math.max(best, cur);
        }
        const sec = (best * step) / fps;
        const range = [app[0], app[app.length - 1] + 1];
        const atEnd = range[1] >= frameCount - step + 1;
        durRows.push({ id: tr.id, text: tr.text, frames: range, opaqueSec: +sec.toFixed(3), needSec: +need.toFixed(3), targetSec: +target.toFixed(3), alphaKnown: tr.alphaKnown, peakAlpha: tr.alphaKnown ? +tr.peak.toFixed(3) : null });
        if (sec + 1e-9 < need) {
          finding(du, { key: `short@${tr.id}@${range[0]}`, target: tr.id, frames: range, status: derived ? 'warn' : undefined,
            message: `「${tr.text}」${tr.alphaKnown ? '完全显现' : '出现'}只有 ${sec.toFixed(2)} 秒（${Math.round(sec * fps)} 帧），下限 ${need.toFixed(2)} 秒${atEnd ? '；它停在片尾，实际停留还取决于播放器是否停在最后一帧' : ''}`,
            hint: '拉长停留或减字；刻意的快闪（例如半拍闪卡）要由用户批准后写进豁免（docs/quality/QA-GATE.md「豁免」）' });
        } else if (sec + 1e-9 < target) {
          finding(du, { key: `brief@${tr.id}@${range[0]}`, target: tr.id, frames: range, status: 'warn', message: `「${tr.text}」停留 ${sec.toFixed(2)} 秒，低于导演规范建议的 ${target.toFixed(2)} 秒（字数÷4.5＋1.5，DIRECTING 步骤 9）` });
        }
      }
    }
    du.value = durRows.length ? durRows.map(r => `${r.text.slice(0, 12)} ${r.opaqueSec}s`).join('；') : '没有文字';
    du.evidence = { rows: durRows };
    settle(du);

    // ── 行首行尾禁则（软项）──
    const cb = C['texts.cjk-break'];
    cb.expected = '每行行首不是收尾标点（，。、；：？！）》」』】〕”’…—），行尾不是开头标点（（《「『【〔“‘）';
    for (const tr of tracks.values()) {
      for (const v of cjkBreaks(tr.text)) {
        finding(cb, { key: `cjk@${tr.id}@${v.kind}`, target: tr.id, message: `「${v.line}」${v.kind === 'line-start' ? '行首是' : '行尾是'}「${v.ch}」`, hint: '用 engine/overlay/cjk.js 的 layoutText 排版（会推出、挤压），或改文案断句' });
      }
    }
    cb.value = `${tracks.size} 条文字，${cb.findings.length} 处违规`;
    settle(cb);

    // ── 缺字（cmap）──
    const gl = C['texts.glyphs'];
    gl.expected = '每个字都落在声明的网页字体里，没有回退到系统字体';
    const inv = recorded ? recorded.fonts : offscreen ? await fontInventoryOffscreen(h) : await fontInventory(h);
    for (const e of inv.errors) warnings.push(e);
    const faces = [];
    const seenFace = new Set();
    for (const f of inv.faces) {
      const k = [famKey(f.family), f.weight, f.style, f.unicodeRange, f.src, f.bin ? f.bin.length : 0].join('|');
      if (seenFace.has(k)) continue;
      seenFace.add(k);
      const st = f.status || inv.set.find(x => famKey(x.family) === famKey(f.family) && String(x.weight) === String(f.weight) && x.style === f.style)?.status || 'unloaded';
      const bytes = loadFaceBytes(f, h.origin, root);
      const face = { family: famKey(f.family), label: f.family, range: weightRange(f.weight), style: /italic|oblique/i.test(f.style) ? 'italic' : 'normal', ranges: parseUnicodeRange(f.unicodeRange), status: st, cps: null, problem: null, src: f.src ? f.src.slice(0, 120) : '(二进制)' };
      if (Buffer.isBuffer(bytes)) { try { face.cps = parseFont(bytes).cps; } catch (e) { face.problem = `字体文件解析失败：${e.message}`; } }
      else if (bytes?.local) face.problem = '用 local() 引用系统字体：换机器字形就变';
      else if (bytes?.external) face.problem = `字体来自外网 ${bytes.external}（已拦截）`;
      else if (bytes?.missing) face.problem = `字体文件不存在：${bytes.missing}`;
      else face.problem = '读不到字体来源';
      faces.push(face);
    }
    const byFam = new Map();
    for (const f of faces) { if (!byFam.has(f.family)) byFam.set(f.family, []); byFam.get(f.family).push(f); }
    const misses = new Map();   // 字 → { cp, texts:Set, fonts:Set, why:Set }
    const miss = (ch, text, font, why) => {
      let m = misses.get(ch);
      if (!m) { m = { ch, cp: ch.codePointAt(0), texts: new Set(), fonts: new Set(), why: new Set() }; misses.set(ch, m); }
      m.texts.add(text.slice(0, 40)); m.fonts.add(font); m.why.add(why);
    };
    // 按 CSS 字体回退顺序逐家族找；lacking = 前面已加载、但子集里没有这个字的网页字体（报给人看：缺的是谁的字）
    const resolveChar = (cp, spec) => {
      let lacking = null;
      const pre = () => (lacking ? `「${lacking}」的子集里没有这个字，` : '');
      for (const fam of spec.families) {
        const k = famKey(fam);
        if (GENERIC.has(k)) return `${pre()}落到通用字体族 ${fam}（系统字体）`;
        const list = byFam.get(k);
        if (!list) return `${pre()}字体族「${fam}」不是页面加载的网页字体（会用系统里的同名字体或回退）`;
        for (const f of pickFaces(list, spec.weight, spec.style)) {
          if (!inRanges(cp, f.ranges)) continue;
          if (f.problem) return `${pre()}「${f.label}」${f.problem}`;
          if (f.status !== 'loaded') return `${pre()}「${f.label}」画字时没加载完（状态 ${f.status}）`;
          if (f.cps.has(cp)) return null;
        }
        lacking = lacking || list[0].label;
      }
      return lacking ? `${pre()}回退到系统默认字体` : '声明的字体都没有这个字，回退到系统默认字体';
    };
    const unionHas = cp => faces.some(f => f.cps && f.status === 'loaded' && inRanges(cp, f.ranges) && f.cps.has(cp));
    let checked = 0;
    const seenRun = new Set();
    for (const r of runFonts) {
      const k = JSON.stringify([r.text, r.font, r.loaded === false]);
      if (seenRun.has(k)) continue;
      seenRun.add(k);
      const spec = parseFontSpec(r.font);
      for (const ch of r.text) {
        const cp = ch.codePointAt(0);
        if (SKIP_CP(cp)) continue;
        checked++;
        const why = resolveChar(cp, spec);
        if (why) miss(ch, r.text, r.font, why);
      }
      if (r.loaded === false) for (const ch of r.text) if (!SKIP_CP(ch.codePointAt(0))) miss(ch, r.text, r.font, 'document.fonts.check 为 false：画字时字体还没加载');
    }
    // 开页以来写过的字：[写了什么, 用的字体, 那时字体到没到]。写进离屏画布、之后只贴图的字，逐帧记录里没有，只能查这里；
    // 可它没有位置，和画面上哪一行对得上只能靠文字认：写的是这一行、它的一段（片名常常一个字一个字写）、包着它的一句（「· 06:00 ·」），
    // 都可能就是它，也可能是道具、招牌上碰巧一样的几个字。所以分三档：肯定是它、又是系统字体的才拦；
    // 对的、错的都写过，分不清画面上是哪一次的，请人看那一帧；这一行每帧现写着、看得见字体是对的，别处写什么都不关它的事。
    // 旧的渲染记录是逐字记的、每个字只有第一款，更旧的没有这一项，都照样读
    const bare = s => s.toLowerCase().replace(/\s/gu, ''), glyphsOf = s => [...s].filter(ch => !SKIP_CP(ch.codePointAt(0)));
    const writing = ([said, font, loaded]) => {
      const spec = parseFontSpec(font), good = new Set(), lost = new Map();
      for (const ch of glyphsOf(said)) {
        const why = resolveChar(ch.codePointAt(0), spec) ?? (loaded === false ? '写这几个字的时候字体还没加载完，画出来是系统字体' : null);
        if (why) lost.set(ch.toLowerCase(), why); else good.add(ch.toLowerCase());
      }
      return { said, text: bare(said), font, good, lost };
    };
    const once = new Map();   // 同一句、同一款字体只算一次；分几段渲的记录里，有一段是字体到了才写的就算写对
    for (const w of [...(inv.inked ?? []), ...runFonts.map(r => [r.text, r.font, r.loaded])]) {
      const k = `${w[0]}\n${w[1].replace(/[\d.]+px/, '')}`;
      if (!once.has(k) || once.get(k)[2] === false) once.set(k, w);
    }
    const all = [...once.values()].map(writing).filter(w => w.text), suspect = all.filter(w => w.lost.size);
    const lines = new Set([...tracks.values()].map(tr => bare(tr.text))), named = [...tracks.values()].filter(tr => tr.fonts.size).map(tr => bare(tr.text));
    for (const tr of tracks.values()) {
      const chars = glyphsOf(tr.text), line = bare(tr.text), f = pickFrame(tr), at = f !== null && { frames: [f, f + 1] };
      if (!chars.length) continue;
      for (const font of tr.fonts) {
        const spec = parseFontSpec(font);
        for (const ch of chars) { checked++; const why = resolveChar(ch.codePointAt(0), spec); if (why) miss(ch, tr.text, font, why); }
      }
      const has = (ws, as) => { const set = new Set(ws.flatMap(w => [...w[as].keys()])); return ch => set.has(ch.toLowerCase()); };
      const akin = w => line.includes(w.text) || w.text.includes(line);
      let wrong = suspect.filter(w => akin(w) && (w.text === line || !lines.has(w.text)));   // 和别的行一字不差的，是那一行的事
      if (wrong.length && chars.every(has([...tr.live.values()].map(writing), 'good'))) wrong = [];
      const good = wrong.length ? has(all.filter(akin), 'good') : () => true, lost = has(wrong, 'lost'), exact = wrong.filter(w => w.text === line);
      const sure = exact.length && ([...line].length > 1 || !good(line)) ? exact
        : !tr.drawn && chars.every(ch => good(ch) || lost(ch)) && chars.some(ch => !good(ch)) ? wrong : [];
      // 有一个字除了这一句再没写对过，这一句就是它的，写错的字整句都报
      for (const w of sure.filter(x => x.text === line || chars.some(ch => x.lost.has(ch.toLowerCase()) && !good(ch)))) for (const ch of chars) { const why = w.lost.get(ch.toLowerCase()); if (why) miss(ch, w.said, w.font, why); }
      const doubt = wrong.length && !sure.length ? `${wrong.slice(0, 3).map(w => `「${w.said.slice(0, 20)}」用 ${w.font}`).join('、')}${wrong.length > 3 ? ` 等 ${wrong.length} 处` : ''} 写过，${[...wrong[0].lost.values()][0]}` : '';
      if (tr.drawn) {
        if (at) finding(gl, { key: `byhand@${tr.id}`, target: tr.id, status: 'warn', ...at, message: `「${tr.text}」是自己画的，没有字体可比：请人看第 ${f} 帧是不是这行字，没错就不用管${doubt && `（另外，${doubt}）`}` });
        continue;
      }
      if (sure.length) continue;
      if (!tr.fonts.size) {
        checked += chars.length;
        // 没报字体的，要有人作证才算查过：用字体写过这一行，或者一段一段拼得出来；报了字体的行里也有的那几段算它们的，不能替这一行作证
        const said = has(all.filter(w => line.includes(w.text) && !named.some(n => n.includes(w.text))), 'good');
        const unsure = chars.filter(ch => !said(ch)), nowhere = unsure.some(ch => !unionHas(ch.codePointAt(0)));   // 加载的字体里都没有，就只能是系统字体
        if (nowhere || (inv.inked && unsure.length && at)) {
          finding(gl, { key: `unfonted@${tr.id}`, target: tr.id, ...at, ...(!nowhere && { status: 'warn' }),
            message: nowhere ? `「${tr.text}」没报字体，加载的网页字体里也没有这几个字，画面上可能是系统字体` : `「${tr.text}」没报字体，也认不出是哪款字体写的：请人看第 ${f} 帧字形对不对${doubt && `（${doubt}）`}`,
            hint: '用字体写的（WebGL 里的字、SVG 的 <text> 也算），在 window.TEXTS 返回的这一条里写上 font；自己一笔笔画的、贴的字图，写上 drawn: true，质检就只请人看这一帧' });
          continue;
        }
      }
      if (doubt && at) finding(gl, { key: `mixed@${tr.id}`, target: tr.id, status: 'warn', ...at, message: `「${tr.text}」里有几个字用系统字体写过：${doubt}。分不清写的是这一行，还是别处碰巧一样的字：请人看第 ${f} 帧字形对不对`,
        hint: '按那款字体的名字能找到是哪一句写的。写的就是这一行，换成报上来的字体；是道具、招牌上的字，不影响这一行，也换成作品自己的字体更稳：系统字体换一台电脑就变样' });
    }
    const [byHand, unsaid, mixed] = ['byhand@', 'unfonted@', 'mixed@'].map(k => gl.findings.filter(f => f.key.startsWith(k)).length);
    gl.value = [misses.size && `${misses.size} 个字缺字形：${[...misses.keys()].slice(0, 20).join('')}`, unsaid && `${unsaid} 行没报字体`, byHand && `${byHand} 行是自己画的，要人看`, mixed && `${mixed} 行有几个字另用系统字体写过，要人看`].filter(Boolean).join('；') || `查了 ${checked} 个字形，都在网页字体里`;
    gl.evidence = { faces: faces.map(f => ({ family: f.label, weight: f.range.join('–'), style: f.style, status: f.status, glyphs: f.cps ? f.cps.size : null, problem: f.problem, src: f.src })), checkedChars: checked };
    for (const m of misses.values()) {
      finding(gl, { key: `glyph@${m.ch}`, target: m.ch, message: `「${m.ch}」（U+${m.cp.toString(16).toUpperCase().padStart(4, '0')}）${[...m.why][0]}；出现在「${[...m.texts][0]}」，字体 ${[...m.fonts][0]}`, detail: { why: [...m.why][0] },
        hint: '写这几个字的地方没用作品自己的字体（名字写错、写在字体加载完之前也是）：先改那里。字体对、里面缺这几个字：加进作品自己的字体子集（作品目录下的 fonts/，从带许可的原始字体离线子集化）；不要改共享的 fonts/ 子集，也不要依赖系统字体。字是自己一笔笔画的、没用字体，就别在 TEXTS 里写 font，写 drawn: true' });
    }
    settle(gl);

    // ── 对比度 ──
    const ct = C['texts.contrast'];
    ct.expected = `≥ ${T.minContrast}:1（建议 ≥ ${T.goodContrast}:1）`;
    if (!contrast) notRun(ct, '用了 --no-contrast');
    else if (!tracks.size && !contrastPeaks.size) ct.value = '没有文字';
    else {
      // 无渲染记录的旧片沿用原规则：透明度并列（含原来的浮点容差）时检查中间帧。
      if (!recorded) for (const peak of contrastPeaks.values()) {
        const tied = [...tracks.get(peak.key).frames].filter(([, d]) => (d.alpha ?? 1) > 0.02 && (d.alpha ?? 1) >= peak.alphaValue - 1e-6);
        const [f, d] = tied[Math.floor(tied.length / 2)];
        Object.assign(peak, d, { f });
      }
      // 渲染时第一帧不够清楚会换一帧并列的：记录里量的是哪一帧就认哪一帧（不透明度不许比峰值低）
      else for (const peak of contrastPeaks.values()) {
        const same = x => x.id === peak.id && x.text === peak.text;
        const s = recorded.frames.find(s => s.contrast.some(same) && (tracks.get(peak.key)?.frames.get(s.f)?.alpha ?? peak.alphaValue) >= peak.alphaValue - 1e-6);
        if (s) Object.assign(peak, { f: s.f, box: s.contrast.find(same).box });
      }
      const byFrame = Map.groupBy([...contrastPeaks.values()], p => p.f);
      const rows = [];
      for (const [f, list] of [...byFrame.entries()].sort((a, b) => a[0] - b[0])) {
        const shots = recorded ? null : offscreen ? await screenshotSetOffscreen(h, f, fps) : await screenshotSet(h, f, fps);
        const A = shots && decodePng(shots.on), Bt = shots && decodePng(shots.text);
        let Bl = null;
        // 先只关文字（字后面的底板、图标留着当背景）；画成路径的字关不掉，再改用整层藏掉的那张
        const measured = list.map(d => {
          if (recorded) {
            const m = recorded.frames[f].contrast.find(x => x.id === d.id && x.text === d.text && x.box?.length === 4 && x.box.every((n, k) => n === d.box[k]));
            return { d, m, via: m?.via || 'text', why: m?.notextError };
          }
          const text = measureContrast(A, Bt, d.box, Infinity);
          if (text?.separable) return { d, m: text, via: 'text' };
          const m = measureContrast(A, Bl ??= decodePng(shots.layer), d.box);
          return { d, m: text?.faint && !m?.separable ? { ...m, faint: true } : m, via: 'layer' };
        });
        // 两种办法都分不出：带 ?notext=1 另开一页画同一帧当背景。只有走到这里才多开这一页，开不成就不再试
        const blind = recorded || offscreen ? [] : measured.filter(x => !x.m?.separable);
        if (blind.length) {
          try {
            if (bareError) throw bareError;
            barePage ??= await openPage({ root, pageDir, width: W, height: H, fps, profileId: profile.id, readyTimeoutMs, query: 'notext=1' });
            const off = decodePng((await screenshotSet(barePage, f, fps)).on);
            for (const [i, m] of bareContrasts(blind.map(({ d }) => ({ on: A, off, box: d.box }))).entries()) {
              if (m?.separable || m?.plate) Object.assign(blind[i], { m, via: 'notext' });
              else if (m?.faint) blind[i].m = { ...blind[i].m, faint: true };
            }
          } catch (e) { bareError = e; for (const x of blind) x.why = e.message; }
        }
        for (const { d, m, via, why } of measured) {
          const tr = tracks.get(d.key) || d;
          if (recorded && !m) {
            rows.push({ id: tr.id, text: tr.text, frame: f, alpha: d.alpha, separable: false });
            finding(ct, { key: 'missing@' + tr.id, target: tr.id, frames: [f, f + 1], message: '渲染记录缺这条文字峰值帧的可验证对比证据' });
            continue;
          }
          rows.push({ ...(m || { separable: false }), id: tr.id, text: tr.text, frame: f, alpha: d.alpha, via });
          if (m?.plate && !m.separable && via === 'notext') { finding(ct, { key: `plate@${tr.id}`, target: tr.id, frames: [f, f + 1], status: 'warn', message: `「${tr.text}」第 ${f} 帧${HID_PLATE}：对比度没法算，要人看这一帧字清不清楚`, hint: '网址带 ?notext=1 时只别画字，字后面的牌子、底板照画' }); continue; }
          if (m?.faint) { finding(ct, { key: `unmeasured@${tr.id}`, target: tr.id, frames: [f, f + 1], status: 'warn', message: `「${tr.text}」第 ${f} 帧和背景几乎一个颜色，对比度没测到：要人看这一帧字清不清楚`, hint: '看不清就换字的颜色，或在字后面垫一块底' }); continue; }
          if (!m || !m.separable) { finding(ct, { key: `unmeasured@${tr.id}`, target: tr.id, frames: [f, f + 1], status: 'warn', message: `「${tr.text}」第 ${f} 帧分不出字和背景（关掉文字后画面没变），对比度没测到${why ? `；带 ?notext=1 的那一页没开成：${why}` : ''}`, hint: offscreen ? '文字若画在三维场景里，要人工看这一帧' : NOTEXT_HINT }); continue; }
          if (m.ratio < T.minContrast) finding(ct, { key: `low@${tr.id}`, target: tr.id, frames: [f, f + 1], message: `「${tr.text}」第 ${f} 帧对比度 ${m.ratio}:1，低于 ${T.minContrast}:1`, hint: `${m.plate && via === 'notext' ? '字后面有牌子的，先让带 ?notext=1 的那一页留着牌子再量；没有牌子的，' : ''}先看字的颜色：深色画面用浅字，浅色画面用深字；还不够再加暗晕、描边或半透明底板，或换个落点；VISUAL-DESIGN §6.3` });
          else if (m.ratio < T.goodContrast) finding(ct, { key: `fair@${tr.id}`, target: tr.id, frames: [f, f + 1], status: 'warn', message: `「${tr.text}」第 ${f} 帧对比度 ${m.ratio}:1，低于建议的 ${T.goodContrast}:1` });
        }
      }
      ct.value = rows.filter(r => r.separable).map(r => `${r.text.slice(0, 10)} ${r.ratio}:1`).join('；') || '没测到';
      ct.evidence = { rows, method: '同帧照常 / 只关文字（画成路径的字改为藏掉显示层；画进画面里的改为带 ?notext=1 另开一页）各截一张无损 PNG；差值 ≥ max(24, 0.5×P99) 的像素是笔画核心，差值 < max(6, 0.1×P99) 的是背景，中间的抗锯齿边与辉光不计；字取笔画核心的 P75（亮字）/ P25（暗字），背景取对字不利一侧的四分位（亮字 P75、暗字 P25），按 WCAG 相对亮度算比值' };
      settle(ct);
    }
    return {
      checks: ids.map(id => (C[id].status === 'pass' && !C[id].findings.length ? settle(C[id]) : C[id])),
      warnings,
      summary: { frames: frameCount, sampled: samples.length, step, derived, texts: [...tracks.values()].map(t => ({ id: t.id, text: t.text, frames: t.frames.size })) },
    };
  } finally {
    await barePage?.close();
    if (!recorded) await h.close();
  }
}

/** 一条字最不透明的那一帧（并列取中间）；从没显出来过是 null。 */
function pickFrame(tr) {
  const list = [...tr.frames.entries()].filter(([, d]) => (d.alpha ?? 1) > 0.02);
  if (!list.length) return null;
  const top = Math.max(...list.map(([, d]) => d.alpha ?? 1));
  const best = list.filter(([, d]) => (d.alpha ?? 1) >= top - 1e-6).map(([f]) => f).sort((a, b) => a - b);
  return best[Math.floor(best.length / 2)];
}

/** 参考形状用哪款字体：film.json 的 fonts 写了报的这个字族，就按它的编号在字体锁定清单里找；没写就按字族名找（这时字重只能猜）。清单里没有就不带 file。 */
function referenceFont(spec, fonts, lock) {
  const { families, weight } = parseFontSpec(spec);
  const named = f => famKey(f.family) === famKey(families[0]);
  const own = fonts.find(named), src = lock.fonts.find(own ? f => f.id === own.source : named);
  return src ? { declared: Boolean(own), file: cachedFont(src, { lock }), weight: own?.weight ?? (src.variable ? weight : src.weight) } : { source: own?.source };
}

/** 藏字时连牌子一起藏掉了：字框里几乎处处都变了（真对照图里量过：只藏字的最多变了 0.51，藏掉牌子的 0.86 以上）。 */
const hidPlate = drawn => Boolean(drawn) && drawn.ink.filter(v => v >= 0.2).length > 0.75 * drawn.ink.length;
const HID_PLATE = '藏字时把字后面的牌子也一起藏掉了，量到的是牌子，不是字';
const KEEP_PLATE = 'ctx.hideTexts 为 true 时只藏字、留着底牌：换成一块没有字的同样的牌子（照 routes/d-pathtrace/LOOKDEV.md「片名做成场景里的牌子」）';
const DRAW_IT = '把这行字真的画出来（照 routes/d-pathtrace/README.md「给旧作品补片名」），别压在同样亮的东西上，ctx.hideTexts 为 true 时只藏字、留着底牌；只有字带透视、竖排或拉开了字距、机器比不了的，textsAt 里才不报 font，质检会改记一条注意，要有人看过那一帧';

/** D 路线的一条文字在第 f 帧是不是真的画出来了 → { row, finding? } */
async function checkDrawnText(tr, f, pairInfo, fonts, lock) {
  const { box, font } = tr.frames.get(f), text = titleText(tr.text), at = `「${tr.text}」第 ${f} 帧`;
  const look = (why, hint) => ({ row: { font }, finding: { status: 'warn', message: `${at}${why}，没法自动核对：请人看这一帧是不是这行字`, hint } });
  const bad = (row, message, hint) => ({ row: { font, ...row }, finding: { message: `${at}${message}`, hint } });
  if (pairInfo?.state === 'missing-off') return bad({}, '缺关文字的对照图（off PNG 不存在），无法核对是否真的画出了这行字', '确认场景响应 ctx.hideTexts 并重新出一次正式版以补齐对照帧');
  if (pairInfo?.state === 'missing-on') return bad({}, '缺开文字的对照图（on PNG 不存在），无法核对是否真的画出了这行字', '检查成片帧与对照帧是否成对存在，重新出一次正式版');
  const pair = pairInfo?.pair ?? (Array.isArray(pairInfo) ? pairInfo : null);
  if (!pair) return look('没有开、关文字的对照图', '重新出一次正式版就会有');
  const drawn = drawnInk(...pair, box), drawIt = fonts.length ? DRAW_IT : `${OLD_PLATE}。自己写的场景，${DRAW_IT}`;
  if (!drawn) return bad({ score: 0 }, '画面上没有这行字，或者场景没按 ctx.hideTexts 藏字：开、关文字的两张图几乎一样', drawIt);
  if (/\n/.test(tr.text)) return look('是分行的字', '每一行单独报一条');
  if (!font) return look('没报字体', 'textsAt 里给这条字写上 font（film.json 的 fonts 里那个 family）');
  let ref, shape;
  try {
    ref = referenceFont(font, fonts, lock);
    if (!ref.file) return look(`用的字体「${font}」${ref.source ? `（film.json 里写的 source 是「${ref.source}」）` : ''}不在锁定的字体清单里`, '用的是 fonts/fonts.lock.json 里的开源字体时，把它的 family、source、weight 写进 film.json 的 fonts');
    shape = await renderTitle({ text, ...ref, em: 128 });
  } catch (e) {
    return bad({}, `没法核对：${e.message}`, [e.hint, !fonts.length && OLD_PLATE].filter(Boolean).join('。'));
  }
  const { verdict, score, wrong } = compareGlyphs(drawn, shape), which = wrong.map(ch => `「${ch}」`).join('');
  if (verdict !== 'same' && hidPlate(drawn)) return { row: { font, score }, finding: { ...(verdict !== 'other' && { status: 'warn' }), message: `${at}${HID_PLATE}`, hint: KEEP_PLATE } };
  if (verdict === 'other') return bad({ score }, `画的不是这行字（和「${font}」的字形相似度 ${score}，画对了在 0.9 以上）`, drawIt);
  if (verdict === 'wrong' && ref.declared) {
    return bad({ score, wrong }, `有字对不上：${which}`, '核对画面上写的和 textsAt 报的是不是同一行字；字没写错，就看 film.json 的 fonts 里的字重和画面用的是不是一样、字是不是压在了同样亮的东西上');
  }
  if (verdict === 'same') return { row: { font, score } };
  return { row: { font, score }, finding: { status: 'warn', message: `${at}像这行字，但${which || '字形'}没完全对上（相似度 ${score}）：请人看一眼`,
    hint: ref.declared ? '字没写错就不用管：字小、笔画密，或横竖比例变了的字会这样' : 'film.json 的 fonts 里写上画面实际用的字体（family、source、weight），就能准确核对' } };
}

/**
 * page-render 表复用页面探针的逐帧采样。D 路线的场景表来自 scene.textsAt(frame)，
 * 只含三维文字；字形比对和对比度读取 work/contrast/{on,off}_NNNNNN.png。
 */
export async function runTextsFromJson({ textsFile, doc = readPageRecord(textsFile), contrastDir = null, profile, film = null, step = 1, contrast = true, size = null, root = REPO_ROOT, verifyVideo = null, lock = loadLock() }) {
  const T = profile.texts;
  if (doc?.source != null || doc?.videoStreamSha256 != null || ['a', 'c'].includes(film?.route) ||
      (verifyVideo && film?.route !== 'd')) {
    checkPageRecordSpec(doc, { film, size, fps: (film?.fps || fpsOf(profile)).value });
    const box = b => Array.isArray(b) && b.length === 4 && b.every(Number.isFinite);
    const draws = (list, dom) => Array.isArray(list) && list.every(r => typeof r?.text === 'string' && typeof r.font === 'string' &&
      (box(r.box) || (!dom && typeof r.error === 'string')));
    const faces = list => Array.isArray(list) && list.every(f => typeof f?.family === 'string' &&
      [f.src, f.bin, f.base].every(v => v == null || typeof v === 'string'));
    if (!Array.isArray(doc.frames) || doc.frames.length !== doc.frameCount || doc.frames.some((s, i) => s?.f !== i ||
        !draws(s.runs, false) || !draws(s.dom, true) || !(s.texts === null || Array.isArray(s.texts)) ||
        !Array.isArray(s.contrast) || s.contrast.some(x => !box(x?.box) || typeof x.separable !== 'boolean' ||
          (x.separable && (!Number.isFinite(x.ratio) || x.ratio < 1 || x.ratio > 21)))) ||
        !faces(doc.fonts?.faces) || !faces(doc.fonts?.set) || !Array.isArray(doc.fonts?.errors) || typeof doc.info?.hasTexts !== 'boolean' ||
        !Array.isArray(doc.externalRequests)) throw usageError('texts.json 的逐帧文字、字体或对比采样不完整');
    await verifyVideo?.(doc, textsFile);
    return runTexts({ profile, film, step, contrast, root, size: size || [doc.width, doc.height], recorded: { ...doc, origin: 'http://page.invalid' } });
  }
  if (doc?.schemaVersion !== 1 || !Array.isArray(doc.frames)) throw usageError('texts.json 缺少文字采样表');
  const fps = (film?.fps || fpsOf(profile)).value;
  const [W, H] = size || [doc.width || film?.width || profile.width, doc.height || film?.height || profile.height];
  // D 路线的旧表可以省略没有文字的帧，frameCount 仍是整片长度。
  const frameCount = doc.frameCount ?? film?.frameCount ?? doc.frames.length;
  if (!Number.isSafeInteger(frameCount) || frameCount < 1 || (film?.frameCount != null && film.frameCount !== frameCount)) {
    throw usageError('texts.json 的总帧数无效或与作品要求不符');
  }
  const warnings = [];
  const ids = ['texts.contract', 'texts.inframe', 'texts.safe-area', 'texts.duration', 'texts.contrast', 'texts.glyphs', 'texts.cjk-break'];
  const C = Object.fromEntries(ids.map(id => [id, makeCheck(id)]));

  const contract = C['texts.contract'];
  contract.value = `离线文字采样表（${Array.isArray(doc.frames) ? doc.frames.length : 0} 帧记录；总帧数 ${frameCount}）`;
  contract.evidence = { source: 'texts.json', frames: frameCount, viewport: [W, H], step };

  const badItems = new Set();
  const tracks = new Map();
  const fullTracks = new Map();
  const recordTrack = (map, it, f, alpha) => {
    const key = `${it.id}\u0000${it.text}`;
    let tr = map.get(key);
    if (!tr) {
      const sameId = [...map.values()].some(x => x.id === it.id);
      tr = { key, id: sameId ? `${it.id}:${it.text}` : it.id, text: it.text, frames: new Map(), fonts: new Set(), alphaKnown: true, peak: 0 };
      map.set(key, tr);
    }
    tr.frames.set(f, { box: it.box, alpha, font: it.font });
    if (it.font) tr.fonts.add(it.font);
    tr.peak = Math.max(tr.peak, alpha);
  };
  const rawFrames = doc.frames;
  const seenFrames = new Set();
  for (const fr of rawFrames) {
    const f = fr?.frame ?? fr?.f;
    if (!Number.isSafeInteger(f) || f < 0 || f >= frameCount || seenFrames.has(f)) throw usageError('texts.json 的采样帧号无效、越界或重复');
    seenFrames.add(f);
    const rawItems = fr.items ?? fr.texts;
    if (!Array.isArray(rawItems)) throw usageError('texts.json 采样帧缺少文字条目数组');
    const sampled = f % step === 0;
    for (const rawIt of rawItems) {
      const it = normalizeItem(rawIt, W, H);
      if (!it) continue;
      if (it.bad) { if (sampled) badItems.add(it.text || '(空)'); continue; }
      const alpha = it.alpha ?? 1;
      // --step 只抽查布局和停留；字形核对与对比度必须按全片真实峰值帧对齐对照图。
      recordTrack(fullTracks, it, f, alpha);
      if (sampled) recordTrack(tracks, it, f, alpha);
    }
  }
  if (badItems.size) finding(contract, { key: 'bad-items', message: `texts.json 有 ${badItems.size} 种条目缺方框或方框不是数字：${[...badItems].slice(0, 3).join('、')}` });
  settle(contract);

  const sa = profile.safeArea.title;
  const safe = [sa.left * W, sa.top * H, W - sa.right * W, H - sa.bottom * H];
  const inf = C['texts.inframe'], saf = C['texts.safe-area'];
  inf.expected = `方框在 0–${W} × 0–${H} 内`;
  saf.expected = `图文安全区 x ${safe[0].toFixed(0)}–${safe[2].toFixed(0)}、y ${safe[1].toFixed(0)}–${safe[3].toFixed(0)}（每边 上${sa.top * 100}% 右${sa.right * 100}% 下${sa.bottom * 100}% 左${sa.left * 100}%）`;
  for (const tr of tracks.values()) {
    const outF = [], unsafeF = [];
    let worstOut = 0, worstUnsafe = 0;
    for (const [f, d] of tr.frames) {
      if ((d.alpha ?? 1) <= 0.02) continue;
      const b = d.box;
      const o = Math.max(0 - b[0], 0 - b[1], b[2] - W, b[3] - H);
      if (o > 0.5) { outF.push(f); worstOut = Math.max(worstOut, o); }
      const u = Math.max(safe[0] - b[0], safe[1] - b[1], b[2] - safe[2], b[3] - safe[3]);
      if (u > 0.5) { unsafeF.push(f); worstUnsafe = Math.max(worstUnsafe, u); }
    }
    const span = list => [Math.min(...list), Math.max(...list) + 1];
    if (outF.length) finding(inf, { key: `out@${tr.id}`, target: tr.id, frames: span(outF), message: `「${tr.text}」出画 ${worstOut.toFixed(0)} px（${outF.length} 帧，第 ${Math.min(...outF)}–${Math.max(...outF)} 帧）`, hint: '三维铭牌或 HUD 投射方框必须完整落在画内（用 placeInCameraFrustum / projectBoxToPixels 对齐）' });
    if (unsafeF.length) finding(saf, { key: `unsafe@${tr.id}`, target: tr.id, frames: span(unsafeF), message: `「${tr.text}」越出图文安全区 ${worstUnsafe.toFixed(0)} px（${unsafeF.length} 帧，第 ${Math.min(...unsafeF)}–${Math.max(...unsafeF)} 帧）`, hint: '往画面内收，或缩小三维文字尺寸' });
  }
  inf.value = `${tracks.size} 条文字，${inf.findings.length} 条出画`;
  saf.value = `${tracks.size} 条文字，${saf.findings.length} 条越出安全区`;
  settle(inf); settle(saf);

  const du = C['texts.duration'];
  du.expected = `完全显现（不透明度 ≥ 该条峰值的 ${Math.round(T.opaqueAlpha * 100)}%）连续 ≥ max(${T.minHoldSec} 秒, 字数×${T.perUnitSec} 秒)；建议 ≥ 字数÷${T.targetUnitsPerSec}＋${T.targetBaseSec} 秒`;
  const durRows = [];
  for (const tr of tracks.values()) {
    const fs2 = [...tr.frames.keys()].sort((a, b) => a - b);
    const apps = [];
    for (const f of fs2) { const last = apps[apps.length - 1]; if (last && f - last[last.length - 1] <= step) last.push(f); else apps.push([f]); }
    const units = readingUnits(tr.text);
    const need = Math.max(T.minHoldSec, units * T.perUnitSec), target = units / T.targetUnitsPerSec + T.targetBaseSec;
    for (const app of apps) {
      let best = 0, cur = 0;
      for (let k = 0; k < app.length; k++) {
        const a = tr.frames.get(app[k]).alpha;
        const opaque = a === null ? true : a >= T.opaqueAlpha * (tr.peak || 1) - 1e-6;
        const contiguous = k > 0 && app[k] - app[k - 1] <= step;
        cur = opaque ? (contiguous && cur > 0 ? cur + 1 : 1) : 0;
        best = Math.max(best, cur);
      }
      const sec = (best * step) / fps;
      const range = [app[0], app[app.length - 1] + 1];
      const atEnd = range[1] >= frameCount - step + 1;
      durRows.push({ id: tr.id, text: tr.text, frames: range, opaqueSec: +sec.toFixed(3), needSec: +need.toFixed(3), targetSec: +target.toFixed(3), alphaKnown: true, peakAlpha: +tr.peak.toFixed(3) });
      if (sec + 1e-9 < need) {
        finding(du, { key: `short@${tr.id}@${range[0]}`, target: tr.id, frames: range,
          message: `「${tr.text}」完全显现只有 ${sec.toFixed(2)} 秒（${Math.round(sec * fps)} 帧），下限 ${need.toFixed(2)} 秒${atEnd ? '；它停在片尾，实际停留还取决于播放器是否停在最后一帧' : ''}`,
          hint: '减字，或把这个镜头放长（命令见 routes/d-pathtrace/README.md「长片名读不完」）；刻意的快闪要由用户批准后写进豁免（docs/quality/QA-GATE.md「豁免」）' });
      } else if (sec + 1e-9 < target) {
        finding(du, { key: `brief@${tr.id}@${range[0]}`, target: tr.id, frames: range, status: 'warn', message: `「${tr.text}」停留 ${sec.toFixed(2)} 秒，低于导演规范建议的 ${target.toFixed(2)} 秒（字数÷4.5＋1.5）` });
      }
    }
  }
  du.value = durRows.length ? durRows.map(r => `${r.text.slice(0, 12)} ${r.opaqueSec}s`).join('；') : '没有文字';
  du.evidence = { rows: durRows };
  settle(du);

  const cb = C['texts.cjk-break'];
  cb.expected = '每行行首不是收尾标点（，。、；：？！）》」』】〕”’…—），行尾不是开头标点（（《「『【〔“‘）';
  for (const tr of tracks.values()) {
    for (const v of cjkBreaks(tr.text)) {
      finding(cb, { key: `cjk@${tr.id}@${v.kind}`, target: tr.id, message: `「${v.line}」${v.kind === 'line-start' ? '行首是' : '行尾是'}「${v.ch}」`, hint: '改文案断句或离线重排贴图' });
    }
  }
  cb.value = `${tracks.size} 条文字，${cb.findings.length} 处违规`;
  settle(cb);

  /** 同一帧开、关文字的两张图：区分「完全没有」与「只缺一边」（fail-closed）。 */
  const readPair = f => {
    if (!contrastDir) return { state: 'missing' };
    const files = ['on', 'off'].map(k => path.join(contrastDir, `${k}_${String(f).padStart(6, '0')}.png`));
    const [hasOn, hasOff] = files.map(p => fs.existsSync(p));
    if (hasOn && hasOff) return { state: 'pair', pair: files.map(p => decodePng(fs.readFileSync(p))) };
    if (hasOn) return { state: 'missing-off' };
    if (hasOff) return { state: 'missing-on' };
    return { state: 'missing' };
  };
  const gl = C['texts.glyphs'];
  gl.expected = '画面上真的画出了报的字，其中有片名';
  const glyphRows = [];
  const verifiedTracks = [];
  const faintTracks = [];
  for (const tr of fullTracks.values()) {
    const f = pickFrame(tr);
    if (!titleText(tr.text)) continue;
    if (f === null) {
      if (tr.peak > 0) faintTracks.push(tr);
      continue;
    }
    verifiedTracks.push(tr);
    const r = await checkDrawnText(tr, f, readPair(f), film?.fonts || [], lock);
    glyphRows.push({ id: tr.id, text: tr.text, frame: f, ...r.row });
    if (r.finding) finding(gl, { key: `drawn@${tr.id}`, target: tr.id, frames: [f, f + 1], ...r.finding });
  }
  for (const tr of faintTracks) {
    finding(gl, { key: `faint@${tr.id}`, target: tr.id,
      message: `「${tr.text}」峰值不透明度只有 ${tr.peak.toFixed(3)}（≤ 0.02），无法核对字形，也不能算作已画出片名`,
      hint: '提高文字实际不透明度（> 0.02），或去掉不可见的占位文字条目' });
  }
  const plain = s => titleText(s).replace(/\s/gu, '');
  if (film?.title && !verifiedTracks.some(tr => plain(tr.text).includes(plain(film.title)))) {
    finding(gl, { key: 'title-missing', status: 'warn', message: `作品报的画面文字里没有片名「${film.title}」`,
      hint: '片名要上画面，就在 scene.ts 里画出来并由 textsAt 报上，做法见 routes/d-pathtrace/README.md「给旧作品补片名」；本来就不放片名，可以不管' });
  }
  gl.value = glyphRows.map(r => `${r.text.slice(0, 12)} ${r.score === undefined ? '没比对' : `相似度 ${r.score}`}`).join('；') || '没有文字';
  gl.evidence = { rows: glyphRows, method: '同一帧开、关文字各一张图，相减得到笔画，和同一款字体画的参考形状对齐外框后逐字比；相似度是各字的中位数，1 为完全一样' };
  settle(gl);

  const ct = C['texts.contrast'];
  ct.expected = `≥ ${T.minContrast}:1（建议 ≥ ${T.goodContrast}:1）`;
  if (!contrast) notRun(ct, '用了 --no-contrast');
  else if (!fullTracks.size) { ct.value = '没有文字'; settle(ct); }
  else {
    const rows = [];
    for (const tr of fullTracks.values()) {
      const f = pickFrame(tr);
      if (f === null) continue;
      const d = tr.frames.get(f), pairInfo = readPair(f);
      if (pairInfo.state === 'missing-off' || pairInfo.state === 'missing-on') {
        rows.push({ id: tr.id, text: tr.text, frame: f, alpha: d.alpha, via: 'pathtrace-hideTexts', separable: false });
        finding(ct, { key: `${pairInfo.state}@${tr.id}`, target: tr.id, frames: [f, f + 1],
          message: `「${tr.text}」第 ${f} 帧${pairInfo.state === 'missing-off' ? '缺少关文字的对照图（off PNG）' : '缺少开文字的对照图（on PNG）'}，无法实测对比度`,
          hint: '确认场景响应 ctx.hideTexts 并重新出一次正式版以补齐对照帧' });
        continue;
      }
      const plate = pairInfo.pair && hidPlate(drawnInk(...pairInfo.pair, d.box)), m = pairInfo.pair && !plate && measureContrast(...pairInfo.pair, d.box);
      rows.push({ id: tr.id, text: tr.text, frame: f, alpha: d.alpha, via: 'pathtrace-hideTexts', ...(m || { separable: false }) });
      if (plate) {
        finding(ct, { key: `plate@${tr.id}`, target: tr.id, frames: [f, f + 1], status: 'warn', message: `「${tr.text}」第 ${f} 帧${HID_PLATE}：对比度没法算，要人看这一帧字清不清楚`, hint: KEEP_PLATE });
        continue;
      }
      if (!m || !m.separable) {
        finding(ct, { key: `unmeasured@${tr.id}`, target: tr.id, frames: [f, f + 1], status: 'warn', ...(pairInfo.pair
          ? { message: `「${tr.text}」第 ${f} 帧开、关文字的两张图几乎一样，测不出对比度，要人看这一帧`, hint: '多半是字压在同样亮的东西上：把字挪开，或把字后面压暗。确认字看得清、还是测不出，再看 scene.ts 有没有按 ctx.hideTexts 藏字（模版已经这样写了）' }
          : { message: `「${tr.text}」第 ${f} 帧没有开、关文字的对照图，测不出对比度，要人看这一帧`, hint: '重新出一次正式版就会有' }) });
        continue;
      }
      if (m.ratio < T.minContrast) finding(ct, { key: `low@${tr.id}`, target: tr.id, frames: [f, f + 1], message: `「${tr.text}」第 ${f} 帧对比度 ${m.ratio}:1，低于 ${T.minContrast}:1`, hint: '把字提亮，或把字后面的底板压暗；浅底深字反过来：底板提亮，字压深' });
      else if (m.ratio < T.goodContrast) finding(ct, { key: `fair@${tr.id}`, target: tr.id, frames: [f, f + 1], status: 'warn', message: `「${tr.text}」第 ${f} 帧对比度 ${m.ratio}:1，低于建议的 ${T.goodContrast}:1` });
    }
    ct.value = rows.filter(r => r.separable).map(r => `${r.text.slice(0, 10)} ${r.ratio}:1`).join('；') || '没测到';
    ct.evidence = { rows, method: '同帧正常渲染与 state.hideTexts 关文字各渲一张无损 PNG，按 WCAG 相对亮度算比值' };
    settle(ct);
  }
  return {
    checks: ids.map(id => (C[id].status === 'pass' && !C[id].findings.length ? settle(C[id]) : C[id])),
    warnings,
    summary: { frames: frameCount, sampled: rawFrames.length, step, derived: false, mode: 'texts-json', texts: [...tracks.values()].map(t => ({ id: t.id, text: t.text, frames: t.frames.size })) },
  };
}
