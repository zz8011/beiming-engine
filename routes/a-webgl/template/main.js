// {{TITLE}} · 页面入口：读 film.json（唯一的时间与规格来源）→ 本片字体子集 → 画风注册表 → 按镜头表加载镜头模块 → 交给影片外壳。
// 这里不写任何镜头时间、帧率、画幅的数字：切点、事件、字幕都从 film.json 来，改 film.json 不用改代码（镜头运镜按自己的 in/out 伸缩）。
// 页面约定（附录 C5）：window.DUR = frameCount / fps；render(t) 确定；READY；TEXTS(t) → [{ id, text, box:[x,y,w,h], alpha, font }]，自己一笔笔画的字不写 font、写 drawn: true；
// 另给 window.TIMELINE（镜头表与事件表，单位：帧）。查询参数（都只给自查用，成片不带）：
//   ?animatic=1  动态预演：关笔触与纸纹、底部画时间条（给 animatic 闸用，DIRECTING.md 步骤 7.5）；出片链的 film animatic 传的是 previs=1，两个都认
//   ?guides=1    构图参考线：三分线、图文安全区 90%、动作安全区 93%、本帧文字方框（VISUAL-DESIGN §4.1、§6.3）
//   ?sil=1       剪影检查：三维主体涂黑、底板与辉光全关、白底、不过后期（VISUAL-DESIGN §3「剪影」）
//   ?dbg=id|depth|edge|line|bloom|paper|kuwahara|scene|zebra|clay|ao|curvature 看后期中间缓冲；?notext=1 不画字（质检量对比度时取背景、出风格帧做对照时用）
//   ?lookdev=<JSON>（或 window.__LOOKDEV）定调扫参：把这组后期参数合并到每镜预设之上，不受 allowedOverrides 限制——
//                只给 tools/lookdev/sweep.mjs 与 LOOKDEV.md 的扫参用；成片里出现它就说明画风还没定，要回去走定调
import * as THREE from 'three';
import { createFilm } from '../../engine/stage/film.js';
import { createLook } from '../../engine/look/index.js';
import { fontSpec } from '../../engine/overlay/text.js';
import { frameOf, hold } from '../../engine/core/clock.js';
import { ss, eo, seg, clamp } from '../../engine/core/math.js';
import { loadStyle, parseLookPreset, styleKey, parseStyleRef, resolveLook, mixLook, mergeParams } from '../../engine/style/index.js';
import { loadFilmFonts } from '../../engine/style/fonts.js';
import { makeSun } from './world.js';
import { createTitle } from './title.js';

const q = new URLSearchParams(location.search);
if (q.has('lookdev')) window.__LOOKDEV = JSON.parse(q.get('lookdev'));
const filmUrl = new URL('./film.json', import.meta.url);
const filmRes = await fetch(filmUrl);
if (!filmRes.ok) throw new Error(`[{{NAME}}] 作品描述加载失败：${filmUrl}（HTTP ${filmRes.status}）`);
const FILM = await filmRes.json();
const OUT = FILM.output, FPS = OUT.fps, N = OUT.frameCount;
const fail = m => { throw new Error(`[{{NAME}}] ${m}`); };
if (FILM.schemaVersion !== 2) fail('film.json 要是 schemaVersion 2（附录 C6）');
if (!(Number.isInteger(FPS) && FPS > 0 && Number.isInteger(N) && N > 0)) fail('film.json 的 output.fps 与 output.frameCount 要是正整数');
const R = window.__RENDER;   // 渲染器注入的实际规格：帧率必须等于 film.json，否则一拍二会变成 2、3 帧交替
if (R && R.fps && R.fps !== FPS) fail(`渲染器的帧率 ${R.fps} 和 film.json 的 ${FPS} 不一致：改 film.json 或换交付档位`);
if (Math.abs(innerWidth / innerHeight - OUT.width / OUT.height) > 0.01)
  fail(`画面 ${innerWidth}×${innerHeight} 和 film.json 的 ${OUT.width}×${OUT.height} 画幅比不同：本模版按 16:9 构图，直接调渲染器时带 --size ${OUT.width}x${OUT.height}（或它的整数倍）`);

// ── 事件：画面、声音、字幕读同一张表（film.json events，单位：帧） ──
const EV = new Map((FILM.events || []).map(e => [e.id, e]));
const eventFrame = id => { const e = EV.get(id); if (!e) fail(`film.json 的 events 里没有 ${id}`); return e.frame; };

// ── 字体：只用本片子集（tools/fonts/subset.mjs 生成）；缺字直接报错，不静默回退系统字体 ──
const fonts = await loadFilmFonts(new URL('./fonts/', import.meta.url));
const TEXT = new Map((FILM.texts || []).map(t => [t.id, t]));
for (const t of TEXT.values()) fonts.assert(t.font, t.text, `texts.${t.id}`);

// ── 画风：film.json 的 style 与每个镜头的 lookPreset 都必须在注册表里（engine/style/registry.json） ──
const style = await loadStyle(FILM.style);
const film = createFilm({ designHeight: OUT.height });     // 镜头在 1920×1080 设计稿上摆；4K 时 K = 2，构图不变
const { W, H, K, DW, DH } = film;
const animatic = q.has('animatic') || q.has('previs');
const look = createLook(film.renderer, W, H, {
  ss: animatic ? 1 : 2, msaa: 4, refHeight: style.lookDefaults.refHeight, fogColor: style.lookDefaults.fogColor,
  defaults: style.lookDefaults.params, paperUrl: new URL(`../../${style.lookDefaults.paper.asset}`, import.meta.url).href,
});
const sun = makeSun(eventFrame('sun-break'), FPS);

const shots = [];
for (const s of FILM.shots) {
  const p = parseLookPreset(s.lookPreset);
  if (styleKey(p) !== styleKey(parseStyleRef(FILM.style))) fail(`镜头 ${s.id} 的 lookPreset ${s.lookPreset} 不属于本片画风 ${styleKey(parseStyleRef(FILM.style))}`);
  const preset = (name = p.preset, overrides = s.lookOverrides || {}) => {
    const r = resolveLook(style, name, overrides, { strict: true });   // 越出 allowedOverrides 直接报错（改画风要升版本）
    return r.params;
  };
  const mod = await import(new URL(s.module, import.meta.url).href);
  const shot = await mod.build({ shot: s, fps: FPS, DW, DH, K, preset, mixLook, sun, eventFrame });
  const tuned = { ...shot, look: t => (window.__LOOKDEV ? mergeParams(shot.look(t), window.__LOOKDEV) : shot.look(t)) };
  shots.push({ in: s.in, out: s.out, id: s.id, shot: animatic ? draft(tuned) : tuned });
}
// 动态预演：同一条时间轴、同样的镜头，关掉笔触、纸纹与颗粒（快、也不让人把预演当成终版画面）
function draft(shot) { return { ...shot, look: t => ({ ...shot.look(t), kuwahara: false, paper: { strength: 0.04 }, grain: 0 }) }; }
// 剪影检查：只留描边的三维物体（峰、礁、松、渡船），一律涂成纯黑不受光；底板、水、辉光、尾迹全部隐藏，白底直出不过后期。
// 缩到 160 px 宽仍认得出「峰群 + 一条船」，主体的形才算立住了（灰度缩略图看明度，这里只看形）。
const sil = q.has('sil');
if (sil) {
  const black = new THREE.MeshBasicMaterial({ color: 0x000000 });
  for (const { shot } of shots) {
    shot.scene.background = new THREE.Color(0xffffff);
    shot.scene.traverse(o => { if (o.isMesh || o.isSprite) { if (o.userData.outline === true) o.material = black; else o.visible = false; } });
  }
}
const silPost = { ready: Promise.resolve(), render(scene, camera) { film.renderer.setRenderTarget(null); film.renderer.render(scene, camera); } };

// ── 显示层：片名在 S2 左上的天空留白里题写（墨色，像山水画的题款）；副标题随后落款。位置按设计稿像素 × K ──
// 字重从 film.json 的 fonts 读（子集就是按这个字重生成的），不在这里另写一份
const INK = [42, 45, 82];   // 画风的墨（world.js 的 PAL.ink）：片名、副标题与山石的墨线同一种墨
const weightOf = fam => (FILM.fonts || []).find(f => f.family === fam)?.weight ?? 400;
const tTitle = TEXT.get('title'), tSub = TEXT.get('subtitle');
const fIn = eventFrame('title-in');
const titleAt = size => createTitle({ text: tTitle.text, font: fontSpec(weightOf(tTitle.font), size, [tTitle.font]), size, x: 214 * K, y: 330 * K, ls: 0.06, color: INK });
// 片名留在主峰左边的天空里（最宽 876，五个汉字以内是原大），长了整体缩字号
const full = titleAt(158 * K), T = full.box()[2] > 876 * K ? titleAt(158 * K * 876 * K / full.box()[2]) : full;
const nG = T.glyphs.length, stagger = nG > 1 ? Math.min(8, 12 / (nG - 1)) : 0, dev = 26;   // 字越多错开越小：每个字约 1.1 秒洇满，整行约 1.4 秒
// 一拍二地洇开，先快后慢（墨落纸上洇得快、越往外越慢；二次缓出，留出看得见的洇开过程）。事件帧就是第一笔墨落纸的那一帧：画面在这一帧已经有墨，
// 声音（sound.py 的落笔声）同帧起音——结果帧对拍，声音不抢在画面前面（craft/animation.md §5.4、§5.7）
const titleP = f => { const h = hold(f - fIn, 2) * 2 + 2; return T.glyphs.map((_, i) => { const u = seg(h, i * stagger, i * stagger + dev); return 1 - (1 - u) * (1 - u); }); };
const subStart = fIn + Math.round(stagger * (nG - 1)) + 8;   // 最后一个字洇开一阵之后再落款：先读片名，再读副标题
const subF = tSub && fontSpec(weightOf(tSub.font), 32 * K, [tSub.font]), subX = 222 * K, subY = 330 * K + 158 * K * 0.55 + 62 * K, subLs = 0.18 * 32 * K;
const subA = f => tSub ? ss(seg(f, subStart, subStart + 10)) : 0;   // 完整停留 ≥ 字数 ÷ 4.5 + 1.5 秒（DIRECTING 步骤 9 的读字时长）
function drawText(ctx, f) {
  if (q.has('notext') || f < fIn) return;
  T.draw(ctx, titleP(f));
  const a = subA(f);
  if (a > 0.003) {
    ctx.save(); ctx.font = subF; ctx.textBaseline = 'alphabetic'; ctx.letterSpacing = `${subLs.toFixed(2)}px`;
    ctx.shadowColor = `rgba(255,246,236,${(0.45 * a).toFixed(3)})`; ctx.shadowBlur = 10 * K;   // 一圈很淡的纸色：小字压在云纹上也清楚（不靠它过对比度）
    ctx.fillStyle = `rgba(${INK.join(',')},${(0.95 * a).toFixed(3)})`; ctx.fillText(tSub.text, subX, subY);
    ctx.restore();
  }
}
function texts(t) {
  const f = frameOf(t, FPS), out = [];
  if (q.has('notext') || f < fIn) return out;
  const p = Math.min(...titleP(f));
  if (p > 0) out.push({ id: 'title', text: tTitle.text, box: T.box().map(v => Math.round(v)), alpha: +p.toFixed(3), font: tTitle.font });
  const a = subA(f);
  if (a > 0) {
    const c = document.createElement('canvas').getContext('2d'); c.font = subF; c.letterSpacing = `${subLs}px`;
    const m = c.measureText(tSub.text);
    out.push({ id: 'subtitle', text: tSub.text, box: [Math.round(subX), Math.round(subY - m.actualBoundingBoxAscent), Math.round(m.width), Math.round(m.actualBoundingBoxAscent + m.actualBoundingBoxDescent)], alpha: +a.toFixed(3), font: tSub.font });
  }
  return out;
}
// 构图参考线（?guides=1）：三分线（细）、图文安全区 90%（实线）、动作安全区 93%（虚线）、本帧文字的方框（暖色）
function drawGuides(ctx, t) {
  ctx.save(); ctx.lineWidth = Math.max(1, K);
  ctx.strokeStyle = 'rgba(255,255,255,0.45)';
  for (const k of [1, 2]) { ctx.beginPath(); ctx.moveTo(W * k / 3, 0); ctx.lineTo(W * k / 3, H); ctx.moveTo(0, H * k / 3); ctx.lineTo(W, H * k / 3); ctx.stroke(); }
  ctx.strokeStyle = 'rgba(120,255,200,0.8)'; ctx.strokeRect(W * 0.05, H * 0.05, W * 0.9, H * 0.9);
  ctx.setLineDash([8 * K, 6 * K]); ctx.strokeRect(W * 0.035, H * 0.035, W * 0.93, H * 0.93); ctx.setLineDash([]);
  ctx.strokeStyle = 'rgba(255,190,90,0.95)'; for (const x of texts(t)) ctx.strokeRect(...x.box);
  ctx.restore();
}
// 动态预演的时间条：镜头分段、事件刻度、播放头（不用字，免得引入子集外的字形）
function drawTimebar(ctx, f) {
  const x0 = 96 * K, x1 = W - 96 * K, y = H - 34 * K, X = fr => x0 + (x1 - x0) * fr / N;
  ctx.save(); ctx.fillStyle = 'rgba(10,10,30,0.55)'; ctx.fillRect(x0, y - 6 * K, x1 - x0, 12 * K);
  FILM.shots.forEach((s, i) => { ctx.fillStyle = i % 2 ? 'rgba(160,170,230,0.8)' : 'rgba(230,200,170,0.8)'; ctx.fillRect(X(s.in) + K, y - 4 * K, X(s.out) - X(s.in) - 2 * K, 8 * K); });
  ctx.fillStyle = '#FFC46B'; for (const e of EV.values()) ctx.fillRect(X(e.frame) - K, y - 14 * K, 2 * K, 28 * K);
  ctx.fillStyle = '#fff'; ctx.fillRect(X(f) - 1.5 * K, y - 18 * K, 3 * K, 36 * K);
  ctx.restore();
}

window.TIMELINE = { fps: FPS, frameCount: N, shots: FILM.shots.map(({ id, in: a, out: b }) => ({ id, in: a, out: b })), events: [...EV.values()] };
await film.run({
  dur: N / FPS, fps: FPS, post: sil ? silPost : look, debug: q.get('dbg'),
  shots: shots.map(({ in: inFrame, out, id, shot }) => ({ in: inFrame, out, id, shot })),
  draw: (ctx, t) => { const f = frameOf(t, FPS); if (!sil) drawText(ctx, f); if (animatic) drawTimebar(ctx, f); if (q.has('guides')) drawGuides(ctx, t); },
  texts,
  warm: [0, ...FILM.shots.map(s => (s.in + s.out) / 2 / FPS), eventFrame('sun-break') / FPS, (N - 1) / FPS],
});
