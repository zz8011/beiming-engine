// engine/stage/film.js 在真浏览器里的页面约定 v1（附录 C5）：渲染器注入 window.__RENDER = { fps, width, height, profile,
// frameCount, contract }（engine/render/lib/inject.mjs），页面按它出帧。逐帧照渲染器的方式调 render(f / fps)，核对：
//   · 24 / 25 / 30 fps 下页面帧号 = 输出帧号（没有未声明的重复或跳帧），一拍二 / 一拍三每张画停整数帧（不出现 2、3 帧交替）；
//   · 注入的 fps 为 null（渲染器没指定）：退回页面帧率或 24，并用 window.FPS 报给渲染器；
//   · 镜头拿到的 ctx（shotId、inFrame、localFrame、localT）；第一镜加长 12 帧，第二镜同一局部帧逐像素一致；
//   · 传了 paperUrl 却加载失败：页面报错、错误里带地址、READY 不置位；渲染器（engine/render/still.mjs）非零退出。
// 运行：node --test tests/engine/film.browser.test.mjs（没装 headless shell 时整组跳过；beiming setup 装）
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { open, HEAD, TAIL, ROOT } from './lib/browser.mjs';
import { frameOf } from '../../engine/core/clock.js';
import { mulberry } from '../../engine/core/math.js';
import { exposureTimes, captureGpuFrame, shotLock } from '../../engine/render/lib/yuv.mjs';

let B = null;
test.before(async () => { B = await open(); });
test.after(async () => { if (B && !B.skip) await B.close(); });
const btest = (title, fn) => test(title, async t => { if (B.skip) return t.skip(B.skip); await fn(t); });

// 两镜头的夹具页：每帧 update 记下拿到的 (t, f, ctx) 与一拍二 / 一拍三的拍号；PAGE_OPTS 由各用例替换
const filmPage = ({ create = '{}', run = '{}', dur = 2, split = 0.5 } = {}) => HEAD + `
import * as THREE from 'three';
import { createFilm } from '/engine/stage/film.js';
import { hold, heldTime, filmFps } from '/engine/core/clock.js';
const film = createFilm(${create});
const REC = [];
const mk = name => {
  const scene = new THREE.Scene(), camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 10);
  return { scene, camera, update(t, f, ctx) { REC.push({ name, t, f, h2: hold(f, 2), h3: hold(f, 3), ht2: heldTime(f, 2), ...ctx }); }, look: () => ({}) };
};
const post = { ready: Promise.resolve(), render(scene, camera) { film.renderer.render(scene, camera); } };
// 切点按 film.js 将要用的帧率算（run 的 fps ?? createFilm 的 ?? 注入的 ?? 24；注入的 fps 可以是 null = 渲染器没指定）
const RUN = ${run}, CREATE = ${create};
const fps0 = RUN.fps ?? CREATE.fps ?? window.__RENDER?.fps ?? 24, N = Math.round(${dur} * fps0), cut = Math.round(N * ${split});
await film.run({ dur: ${dur}, shots: [{ in: 0, id: 'A', shot: mk('A') }, { in: cut, id: 'B', shot: mk('B') }], post, warm: [],
  texts: t => [{ id: 'cap', text: '北冥', x0: 10, y0: 20, x1: 110, y1: 60 }], ...RUN });
REC.length = 0;
const FPS = window.FPS, total = Math.round(window.DUR * FPS);
for (let f = 0; f < total; f++) window.render(f / FPS);     // 与渲染器相同：第 f 帧渲 t = f / FPS
window.RESULT = { rec: REC, FPS, total, cut, filmFps: filmFps(), fps: film.fps, W: film.W, H: film.H, K: film.K, DW: film.DW, DH: film.DH,
  design: film.design, fit: film.fit, output: film.output, gl: [film.renderer.domElement.width, film.renderer.domElement.height],
  overlay: [film.overlay.width, film.overlay.height], texts: window.TEXTS(0.5), ready: window.READY };
` + TAIL;

// 一串拍号的「每张停几帧」（最后一张可能被片尾截短，单独返回）
const runsOf = seq => { const r = []; let n = 0; for (let i = 0; i < seq.length; i++) { n++; if (i === seq.length - 1 || seq[i + 1] !== seq[i]) { r.push(n); n = 0; } } return { body: r.slice(0, -1), last: r.at(-1) }; };

for (const [fps, w, h, profile] of [[24, 320, 180, 'web-1080p24'], [25, 320, 180, 'broadcast-1080p25'], [30, 180, 320, 'vertical-1080x1920-30']]) {
  btest(`__RENDER ${fps} fps ${w}×${h}：页面帧号 = 输出帧号，一拍二 / 一拍三每张停 2 / 3 帧，镜头 ctx 与画幅都按注入的值`, async () => {
    const pg = await B.page(`film-${fps}`, filmPage({ create: '{ designWidth: 1920, designHeight: 1080 }' }), { w, h, init: { __RENDER: { fps, width: w, height: h, profile } } });
    try {
      const r = await pg.result();
      assert.equal(r.ready, true);
      assert.equal(r.FPS, fps, 'window.FPS = 注入的帧率（渲染器据此核对）');
      assert.equal(r.fps, fps); assert.equal(r.filmFps, fps, 'clock 的影片帧率同步设好');
      assert.equal(r.total, 2 * fps);
      assert.deepEqual(r.rec.map(x => x.f), Array.from({ length: r.total }, (_, k) => k), '页面帧号逐帧等于输出帧号：没有重复、没有跳帧');
      for (const n of [2, 3]) {
        const { body, last } = runsOf(r.rec.map(x => x[`h${n}`]));
        assert.ok(body.every(v => v === n) && last <= n, `${fps} fps 一拍 ${n}：每张停 ${n} 帧，实际 ${[...new Set(body)].join('/')}（末张 ${last}）`);
      }
      assert.ok(r.rec.every(x => Math.abs(x.ht2 * fps - 2 * Math.floor(x.f / 2)) < 1e-9), 'heldTime 按影片帧率换算');
      // 镜头 ctx
      const A = r.rec.filter(x => x.name === 'A'), Bs = r.rec.filter(x => x.name === 'B');
      assert.equal(A.length, r.cut); assert.equal(Bs.length, r.total - r.cut);
      for (const [list, id, inF, outF] of [[A, 'A', 0, r.cut], [Bs, 'B', r.cut, r.total]]) {
        list.forEach((x, j) => {
          assert.ok(x.shotId === id && x.inFrame === inF && x.outFrame === outF && x.fps === fps, `${id} 第 ${j} 帧的 ctx`);
          assert.equal(x.localFrame, j, `${id} 的 localFrame 从 0 数`);
          assert.equal(x.localT, j / fps, `${id} 的 localT = localFrame / fps（逐位）`);
        });
      }
      // 画幅：实际像素取注入的宽高；设计稿 1920×1080 按 contain 整块装进画面
      assert.equal(r.W, w); assert.equal(r.H, h);
      assert.deepEqual(r.gl, [w, h]); assert.deepEqual(r.overlay, [w, h]);
      assert.deepEqual(r.output, { width: w, height: h, profile, injected: true });
      assert.equal(r.fit, 'contain'); assert.equal(r.K, Math.min(w / 1920, h / 1080));
      assert.ok(r.design.w === 1920 && r.design.h === 1080 && r.design.x >= -1e-9 && r.design.y >= -1e-9, '设计稿不出画');
      // TEXTS：页面约定 v1 的 box 与 alpha
      assert.deepEqual(r.texts, [{ id: 'cap', text: '北冥', x0: 10, y0: 20, x1: 110, y1: 60, box: [10, 20, 100, 40], alpha: 1 }]);
    } finally { await pg.close(); }
  });
}

btest('没有注入 __RENDER：按 24 fps、视口尺寸（与改动前相同）；页面自己写 fps 时以页面为准，window.FPS 报给渲染器核对', async () => {
  const a = await B.page('film-none', filmPage(), { w: 200, h: 100 });
  try {
    const r = await a.result();
    assert.equal(r.FPS, 24); assert.equal(r.W, 200); assert.equal(r.H, 100); assert.equal(r.K, 1);
    assert.deepEqual(r.output, { width: 200, height: 100, profile: null, injected: false });
  } finally { await a.close(); }
  const b = await B.page('film-page-fps', filmPage({ run: '{ fps: 24 }' }), { w: 200, h: 100, init: { __RENDER: { fps: 30, width: 200, height: 100 } } });
  try {
    const r = await b.result();
    assert.equal(r.FPS, 24, '页面写死 24：window.FPS = 24，与注入的 30 不一致，由渲染器拒绝出片（不在页面里悄悄改）');
  } finally { await b.close(); }
  const c = await B.page('film-bad-render', filmPage(), { w: 200, h: 100, init: { __RENDER: { fps: '30' } } });
  try {
    await assert.rejects(c.result(), /__RENDER\.fps 要是正数/, '注入的格式不对：页面直接报错，不按 24 fps 悄悄渲');
  } finally { await c.close(); }
});

// 渲染器（engine/render/lib/inject.mjs）没拿到 --fps、--profile、film.json 时注入的完整形状：fps 为 null = 页面按自己的帧率
const unspecified = (w, h) => ({ __RENDER: { fps: null, width: w, height: h, profile: null, frameCount: null, contract: 1 } });

btest('注入的 fps 为 null（渲染器没指定）：退回页面帧率或 24，window.FPS 报给渲染器；宽高仍按注入的', async () => {
  const sequential = (r, fps) => {
    assert.equal(r.total, 2 * fps);
    assert.deepEqual(r.rec.map(x => x.f), Array.from({ length: r.total }, (_, k) => k), `${fps} fps：页面帧号逐帧等于输出帧号`);
    const { body, last } = runsOf(r.rec.map(x => x.h2));
    assert.ok(body.every(v => v === 2) && last <= 2, `${fps} fps 一拍二每张停 2 帧`);
  };
  // 页面没写帧率：按 24（与没注入时相同，《北冥》这样的老页面照常出片）
  const a = await B.page('film-null-fps', filmPage({ create: '{ designHeight: 90 }' }), { w: 160, h: 90, init: unspecified(160, 90) });
  try {
    const r = await a.result();
    assert.equal(r.ready, true);
    assert.equal(r.FPS, 24, 'window.FPS = 24：渲染器的 decideFps 按页面帧率定输出帧率');
    assert.equal(r.fps, 24); assert.equal(r.filmFps, 24);
    sequential(r, 24);
    assert.deepEqual(r.output, { width: 160, height: 90, profile: null, injected: true });
    assert.deepEqual(r.gl, [160, 90]); assert.equal(r.K, 1);
  } finally { await a.close(); }
  // 页面在 run 里写了 30：以页面为准
  const b = await B.page('film-null-fps-page30', filmPage({ run: '{ fps: 30 }' }), { w: 160, h: 90, init: unspecified(160, 90) });
  try {
    const r = await b.result();
    assert.equal(r.FPS, 30); assert.equal(r.filmFps, 30);
    sequential(r, 30);
  } finally { await b.close(); }
  // 页面把注入的值原样交给 createFilm（null）：当作没写，不报错
  const c = await B.page('film-null-fps-create', filmPage({ create: '{ fps: window.__RENDER.fps, width: window.__RENDER.width, height: window.__RENDER.height }' }),
    { w: 160, h: 90, init: unspecified(null, null) });
  try {
    const r = await c.result();
    assert.equal(r.FPS, 24);
    assert.deepEqual([r.W, r.H], [160, 90], '注入的宽高为 null：取视口');
  } finally { await c.close(); }
});

// 第二镜画一块随 ctx.localT 移动的方块（WebGL）与一行随 localFrame 变化的字（显示层）
const shiftPage = cut => HEAD + `
import * as THREE from 'three';
import { createFilm } from '/engine/stage/film.js';
const film = createFilm();
const mk = (color, move) => {
  const scene = new THREE.Scene(), camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 10); camera.position.z = 5;
  scene.background = new THREE.Color(color);
  const sq = new THREE.Mesh(new THREE.PlaneGeometry(0.4, 0.4), new THREE.MeshBasicMaterial({ color: '#f2a0a6' })); scene.add(sq);
  return { scene, camera, update(t, f, ctx) { if (move) { sq.position.x = -0.8 + 0.9 * ctx.localT; sq.rotation.z = ctx.localFrame * 0.05; } }, look: () => ({}) };
};
const post = { ready: Promise.resolve(), render(scene, camera) { film.renderer.render(scene, camera); } };
await film.run({ dur: 4, shots: [{ in: 0, shot: mk('#4f5bbf', false) }, { in: ${cut}, id: 'B', shot: mk('#9c8fd8', true) }], post, warm: [],
  draw: (g, t, S, ctx) => { g.fillStyle = '#fff'; g.font = '20px sans-serif'; g.fillText(ctx.shotId + ':' + ctx.localFrame, 10, 30); } });
const gl = film.renderer.getContext(), W = film.W, H = film.H, px = new Uint8Array(W * H * 4);
const hash = a => { let h = 2166136261; for (let i = 0; i < a.length; i++) h = Math.imul(h ^ a[i], 16777619); return (h >>> 0).toString(16); };
const out = [];
for (let j = 0; j < 24; j++) {
  window.render((${cut} + j) / window.FPS);
  gl.readPixels(0, 0, W, H, gl.RGBA, gl.UNSIGNED_BYTE, px);
  out.push(hash(px) + '/' + hash(film.ctx.getImageData(0, 0, W, H).data));
}
window.RESULT = out;
` + TAIL;

btest('第一镜加长 12 帧：第二镜同一局部帧的画面（WebGL 与显示层）逐像素一致——镜头可以重排、改长', async () => {
  const init = { __RENDER: { fps: 24, width: 160, height: 90 } };
  const a = await B.page('shift-24', shiftPage(24), { w: 160, h: 90, init }), b = await B.page('shift-36', shiftPage(36), { w: 160, h: 90, init });
  try {
    const [ra, rb] = [await a.result(), await b.result()];
    assert.equal(new Set(ra).size, 24, '方块每帧都在动（不是同一张图）');
    assert.deepEqual(rb, ra);
  } finally { await a.close(); await b.close(); }
});

const singleSamplePage = (mode, times) => HEAD + `
import * as THREE from 'three';
import { createFilm } from '/engine/stage/film.js';
const film = createFilm();
const REC = [];
const mk = name => {
  const scene = new THREE.Scene(), camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 10);
  return {
    scene, camera,
    update(t, f, ctx) { REC.push({ name, ut: t, uf: f, uctx: { ...ctx } }); },
    look(t, ctx) { const r = REC.at(-1); r.lt = t; r.lctx = { ...ctx }; return {}; },
  };
};
const post = { ready: Promise.resolve(), render(scene, camera) { film.renderer.render(scene, camera); } };
const shots = ${mode === 'at'
  ? `[{ at: 0, id: 'A', shot: mk('A') }, { at: 3.0, id: 'B', shot: mk('B') }, { at: 5.0, id: 'C', shot: mk('C') }]`
  : `[{ in: 0, out: 72, id: 'A', shot: mk('A') }, { in: 72, out: 120, id: 'B', shot: mk('B') }, { in: 120, out: 240, id: 'C', shot: mk('C') }]`};
await film.run({
  dur: 10, fps: 24, shots, post, warm: [],
  draw(_ctx, t, _S, sctx) { const r = REC.at(-1); r.dt = t; r.dctx = { ...sctx }; },
});
REC.length = 0;
for (const t of ${JSON.stringify(times)}) window.render(t);
window.RESULT = REC;
` + TAIL;

btest('默认单样本 window.render(t) 在 9.9 / 2.9999 / 3.0 / 3.0001 / 0.0417 及随机非整数帧时刻传参全与基线一致', async () => {
  const rng = mulberry(20261202);
  const fixed = [9.9, 2.9999, 3.0, 3.0001, 0.0417, 3.0 - 1e-6, 3.0 + 1e-6, 5.0 - 1e-6, 5.0, 5.0 + 1e-6];
  const rand = Array.from({ length: 40 }, () => rng() * (10 - 1e-6));
  const times = [...fixed, ...rand];
  const fps = 24, dur = 10;
  for (const mode of ['at', 'in']) {
    const pg = await B.page(`single-${mode}`, singleSamplePage(mode, times), { w: 160, h: 90, init: { __RENDER: { fps, width: 160, height: 90 } } });
    try {
      const rec = await pg.result();
      assert.equal(rec.length, times.length);
      const specs = [
        { id: 'A', at: 0, inFrame: 0, outFrame: 72, index: 0 },
        { id: 'B', at: 3.0, inFrame: 72, outFrame: 120, index: 1 },
        { id: 'C', at: 5.0, inFrame: 120, outFrame: 240, index: 2 },
      ];
      times.forEach((rawT, i) => {
        const t = Math.min(Math.max(rawT, 0), dur - 1e-6);
        const f = frameOf(t, fps);
        let e = specs[0];
        for (const c of specs) if (mode === 'in' ? f >= c.inFrame : t >= c.at) e = c;
        const expectedCtx = {
          shotId: e.id,
          index: e.index,
          inFrame: e.inFrame,
          outFrame: e.outFrame,
          localFrame: Math.max(0, f - e.inFrame),
          localT: Math.max(0, (f - e.inFrame) / fps + (t - f / fps)),
          fps,
        };
        const got = rec[i];
        assert.equal(got.uf, f, `${mode} t=${rawT}：帧号应为 frameOf(t, 24)=${f}`);
        assert.equal(got.ut, t, `${mode} t=${rawT}：update 时刻`);
        assert.equal(got.lt, t, `${mode} t=${rawT}：look 时刻`);
        assert.equal(got.dt, t, `${mode} t=${rawT}：draw 时刻`);
        assert.deepStrictEqual(got.uctx, expectedCtx, `${mode} t=${rawT}：update ctx`);
        assert.deepStrictEqual(got.lctx, expectedCtx, `${mode} t=${rawT}：look ctx`);
        assert.deepStrictEqual(got.dctx, expectedCtx, `${mode} t=${rawT}：draw ctx`);
      });
    } finally { await pg.close(); }
  }
});

const supersamplePage = (fps, total, cut) => {
  const dur = total / fps;
  const prevTimes = exposureTimes((cut - 1) / fps, 4, 1, fps, dur);
  const currTimes = exposureTimes(cut / fps, 4, 1, fps, dur);
  return HEAD + `
import * as THREE from 'three';
import { createFilm } from '/engine/stage/film.js';
const film = createFilm();
const REC = [];
const mk = name => {
  const scene = new THREE.Scene(), camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 10);
  return { scene, camera, update(t, f, ctx) { REC.push({ name, t, f, shotId: ctx.shotId, localFrame: ctx.localFrame, localT: ctx.localT }); }, look: () => ({}) };
};
const post = { ready: Promise.resolve(), render(scene, camera) { film.renderer.render(scene, camera); } };
await film.run({
  dur: ${dur}, fps: ${fps},
  shots: [{ in: 0, out: ${cut}, id: 'S1', shot: mk('S1') }, { in: ${cut}, out: ${total}, id: 'S2', shot: mk('S2') }],
  post, warm: [],
});
REC.length = 0;
const prev = [];
for (const t of ${JSON.stringify(prevTimes)}) { window.render(t, { frame: ${cut - 1} }); prev.push(REC.at(-1)); }
const curr = [];
for (const t of ${JSON.stringify(currTimes)}) { window.render(t, { outputFrame: ${cut} }); curr.push(REC.at(-1)); }
window.render(${prevTimes[3]}, ${cut - 1});
const directNum = REC.at(-1);
window.RESULT = { prev, curr, directNum };
` + TAIL;
};

btest('时间超采样（samples=4, shutter=1）：window.render 显式传输出帧时 24/25/30 fps 硬切前不串镜且保留样本时刻', async () => {
  for (const [fps, total, cut] of [[24, 192, 72], [25, 100, 50], [30, 120, 71]]) {
    const dur = total / fps;
    const prevTimes = exposureTimes((cut - 1) / fps, 4, 1, fps, dur);
    const currTimes = exposureTimes(cut / fps, 4, 1, fps, dur);
    const pg = await B.page(`ss-${fps}`, supersamplePage(fps, total, cut), { w: 160, h: 90, init: { __RENDER: { fps, width: 160, height: 90 } } });
    try {
      const r = await pg.result();
      assert.deepEqual(r.prev.map(x => x.shotId), ['S1', 'S1', 'S1', 'S1'], `${fps} fps 第 ${cut - 1} 帧 4 个子样本全取 S1`);
      r.prev.forEach((x, idx) => {
        assert.equal(x.t, prevTimes[idx], `${fps} fps S1 保留样本时刻`);
        assert.equal(x.f, frameOf(prevTimes[idx], fps), `${fps} fps S1 保留样本帧号`);
        assert.ok(Math.abs(x.localT - prevTimes[idx]) < 1e-12, `${fps} fps S1 localT 保持样本时刻`);
      });
      assert.deepEqual(r.curr.map(x => x.shotId), ['S2', 'S2', 'S2', 'S2'], `${fps} fps 第 ${cut} 帧 4 个子样本全取 S2`);
      r.curr.forEach((x, idx) => {
        assert.equal(x.t, currTimes[idx], `${fps} fps S2 保留样本时刻`);
        assert.equal(x.f, frameOf(currTimes[idx], fps), `${fps} fps S2 保留样本帧号`);
        assert.ok(Math.abs(x.localT - (currTimes[idx] - cut / fps)) < 1e-12, `${fps} fps S2 localT 保持样本时刻`);
      });
      assert.equal(r.directNum.shotId, 'S1', `${fps} fps 直接传整数输出帧同样不串镜`);
    } finally { await pg.close(); }
  }
});

// 帧号镜头表的页面（同 A 模版的写法）：记下每次 render 收到几个参数、选中了哪一镜；出帧交给渲染器的采集入口
const capturePage = (fps, total, cut) => HEAD + `
import * as THREE from 'three';
import { createFilm } from '/engine/stage/film.js';
const film = createFilm();
const REC = [];
const mk = name => {
  const scene = new THREE.Scene(), camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 10);
  return { scene, camera, update(t, f, ctx) { const r = REC.at(-1); if (r) { r.shotId = ctx.shotId; r.t = t; } }, look: () => ({}) };
};
const post = { ready: Promise.resolve(), render(scene, camera) { film.renderer.render(scene, camera); } };
await film.run({
  dur: ${total / fps}, fps: ${fps},
  shots: [{ in: 0, out: ${cut}, id: 'S1', shot: mk('S1') }, { in: ${cut}, out: ${total}, id: 'S2', shot: mk('S2') }],
  post, warm: [],
});
const render = window.render;
window.render = (...a) => { REC.push({ argc: a.length }); return render(...a); };
window.take = () => REC.splice(0);
window.RESULT = true;
` + TAIL;

btest('采集入口 captureGpuFrame 时间超采样（samples=4, shutter=1）：硬切前一帧与切点帧的每个样本都只选到所属输出帧的镜头；按秒取同一时刻结果相同；单样本仍只传时刻', async () => {
  for (const [fps, total, cut] of [[24, 192, 72], [30, 120, 71]]) {
    const dur = total / fps, w = 160, h = 90;
    const pg = await B.page(`cap-${fps}`, capturePage(fps, total, cut), { w, h, init: { __RENDER: { fps, width: w, height: h } } });
    try {
      await pg.result();
      const film = { page: pg.page, check() {} };
      const grab = async (t, samples, lock) => {
        await captureGpuFrame(film, t, { w, h, format: 'png', samples, shutter: 1, fps, dur, lock, timeoutMs: B.soft ? 180000 : 60000 });
        return pg.page.evaluate(() => window.take());
      };
      const byFrame = f => shotLock({ frame: f, fps, pageFps: fps });
      const prev = await grab((cut - 1) / fps, 4, byFrame(cut - 1));
      assert.deepEqual(prev.map(x => x.shotId), ['S1', 'S1', 'S1', 'S1'], `${fps} fps 第 ${cut - 1} 帧（硬切前一帧）4 个样本全取 S1`);
      assert.deepEqual(prev.map(x => x.t), exposureTimes((cut - 1) / fps, 4, 1, fps, dur), `${fps} fps 样本时刻不变`);
      assert.ok(prev.slice(2).every(x => frameOf(x.t, fps) === cut), `${fps} fps 后两个样本的时刻已四舍五入到下一镜的帧号（不锁镜头就会串镜）`);
      const curr = await grab(cut / fps, 4, byFrame(cut));
      assert.deepEqual(curr.map(x => x.shotId), ['S2', 'S2', 'S2', 'S2'], `${fps} fps 第 ${cut} 帧 4 个样本全取 S2`);
      // 按秒取（静帧命令写时刻）：整次曝光锁在起点所属的镜头，与按帧取同一时刻逐样本相同
      for (const f of [cut - 1, cut]) {
        const bySec = await grab(f / fps, 4, shotLock({ start: f / fps, fps, pageFps: fps }));
        assert.deepEqual(bySec.map(x => [x.shotId, x.t]), (f === cut ? curr : prev).map(x => [x.shotId, x.t]), `${fps} fps 按秒取 ${f}/${fps} 秒与按帧取第 ${f} 帧相同`);
      }
      const late = await grab((cut - 0.25) / fps, 4, shotLock({ start: (cut - 0.25) / fps, fps, pageFps: fps }));
      assert.deepEqual(late.map(x => x.shotId), ['S2', 'S2', 'S2', 'S2'], `${fps} fps 起点不在整帧上：锁在起点按默认规则选中的镜头`);
      const single = await grab((cut - 1) / fps, 1, byFrame(cut - 1));
      assert.deepEqual(single, [{ argc: 1, shotId: 'S1', t: (cut - 1) / fps }], `${fps} fps 单样本只调 render(t)，与原来的调用相同`);
    } finally { await pg.close(); }
  }
});

btest('出片帧率与页面帧率不一致（页面 24、切点第 72 帧，出片 25/30/48/50/60，samples=4, shutter=1）：每个输出帧的 4 个样本都在同一镜，且就是该帧单样本选中的那一镜', async () => {
  const pageFps = 24, total = 192, cut = 72, dur = total / pageFps, w = 160, h = 90;
  const pg = await B.page('cap-anyfps', capturePage(pageFps, total, cut), { w, h, init: { __RENDER: { fps: pageFps, width: w, height: h } } });
  try {
    await pg.result();
    const film = { page: pg.page, check() {} };
    // 第一个单样本就已经选到下一镜的输出帧：帧号镜头表按时刻四舍五入到帧，48 / 50 / 60 下比 3 秒早一帧
    for (const [fps, firstS2] of [[25, 75], [30, 90], [48, 143], [50, 149], [60, 179]]) {
      const frames = Math.round(dur * fps);
      const jobs = Array.from({ length: frames }, (_, f) => ({ t: f / fps, times: exposureTimes(f / fps, 4, 1, fps, dur), lock: shotLock({ frame: f, fps, pageFps }) }));
      assert.deepEqual(jobs[cut].lock, { start: cut / fps }, `${fps} fps：帧率不一致时按曝光起点锁镜，不把输出帧号当页面帧号`);
      // 全片每个输出帧：照采集入口的调用方式逐样本调页面的 render，再单样本调一次
      const rows = await pg.page.evaluate(js => js.map(({ t, times, lock }) => {
        for (const x of times) window.render(x, lock);
        window.render(t);
        return window.take();
      }), jobs);
      const mixed = [], drift = [];
      rows.forEach((r, f) => {
        const single = r[4], ids = r.slice(0, 4).map(x => x.shotId);
        if (new Set(ids).size !== 1) mixed.push(`${f}:${ids.join('')}`);
        if (ids[0] !== single.shotId) drift.push(`${f}:${ids[0]}≠${single.shotId}`);
        assert.equal(single.argc, 1, `${fps} fps 第 ${f} 帧：单样本只调 render(t)`);
        assert.equal(single.shotId, frameOf(Math.min(f / fps, dur - 1e-6), pageFps) >= cut ? 'S2' : 'S1', `${fps} fps 第 ${f} 帧：单样本按时刻四舍五入到帧选镜`);
        assert.deepEqual(r.slice(0, 4).map(x => x.t), jobs[f].times.map(x => Math.min(x, dur - 1e-6)), `${fps} fps 第 ${f} 帧：样本时刻不变`);
      });
      assert.deepEqual(mixed, [], `${fps} fps：没有哪个输出帧的曝光跨两个镜头`);
      assert.deepEqual(drift, [], `${fps} fps：超采样选中的镜头与同一输出帧单样本一致`);
      assert.equal(rows.findIndex(r => r[4].shotId === 'S2'), firstS2, `${fps} fps：第 ${firstS2} 帧起是下一镜`);
      // 切点两侧经真实采集入口再核一遍
      for (const f of [firstS2 - 2, firstS2 - 1, firstS2, firstS2 + 1]) {
        await captureGpuFrame(film, f / fps, { w, h, format: 'png', samples: 4, shutter: 1, fps, dur, lock: jobs[f].lock, timeoutMs: B.soft ? 180000 : 60000 });
        const rec = await pg.page.evaluate(() => window.take());
        assert.deepEqual(rec.map(x => [x.argc, x.shotId]), Array(4).fill([2, rows[f][4].shotId]), `${fps} fps 采集入口第 ${f} 帧`);
      }
    }
    assert.deepEqual(shotLock({ frame: 72, fps: 24, pageFps: null }), { frame: 72 }, '页面没声明帧率按 24：一致，给输出帧号');
    assert.deepEqual(shotLock({ frame: 72, start: 2.4, fps: 30, pageFps: 24 }), { start: 2.4 }, '按帧取与按秒取同一时刻给同一个起点');
    assert.equal(shotLock({ fps: 30, pageFps: 24 }), null);
  } finally { await pg.close(); }
});

const paperPage = HEAD + `
import { createFilm } from '/engine/stage/film.js';
import { createLook } from '/engine/look/index.js';
import * as THREE from 'three';
const film = createFilm();
const look = createLook(film.renderer, film.W, film.H, { paperUrl: './missing-paper.png' });
const scene = new THREE.Scene(), camera = new THREE.PerspectiveCamera();
await film.run({ dur: 1, shots: [{ in: 0, shot: { scene, camera, update() {}, look: () => ({}) } }], post: look, warm: [] });
window.RESULT = 'READY 不该到这里';
` + TAIL;

btest('传了 paperUrl 却加载失败：look.ready 拒绝，页面报错里带地址，READY 不置位（不再悄悄换成程序化纸纹）', async () => {
  const pg = await B.page('paper-missing', paperPage, { w: 160, h: 90, init: { __RENDER: { fps: 24, width: 160, height: 90 } } });
  try {
    await assert.rejects(pg.result(), e => /纸纹图加载失败/.test(e.message) && /missing-paper\.png/.test(e.message) && /\/__p13__\/missing-paper\.png/.test(e.message));
    assert.notEqual(await pg.page.evaluate(() => window.READY), true);
  } finally { await pg.close(); }
});

btest('渲染器对纸纹缺失的页面非零退出，报错带地址（node engine/render/still.mjs <夹具> 0）', async () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'p13-still-'));
  try {
    const r = await new Promise((resolve, reject) => {
      const p = spawn(process.execPath, [path.join(ROOT, 'engine/render/still.mjs'), 'tests/engine/fixtures/paper-missing', '0', '--size', '160x90', '--out', out],
        { cwd: ROOT, env: { ...process.env, BEIMING_READY_TIMEOUT: '60' }, stdio: ['ignore', 'pipe', 'pipe'] });
      let err = '';
      p.stderr.on('data', d => { err += d; });
      p.stdout.resume();
      const kill = setTimeout(() => { p.kill('SIGKILL'); reject(new Error(`渲染器 120 秒没退出：\n${err}`)); }, B.soft ? 360000 : 120000);
      p.on('error', reject);
      p.on('close', code => { clearTimeout(kill); resolve({ code, err }); });
    });
    assert.notEqual(r.code, 0, `应当非零退出，实际 ${r.code}`);
    // 两种报法都算对，谁先到不一定（本机软件渲染下三次里出过一次后者，CI 的 smoke-render 也出过）：
    // 页面自己抛的「纸纹图加载失败」，或渲染器先看到这张图 404 报的 failure.asset-missing。两种都非零退出、都带地址
    assert.match(r.err, /纸纹图加载失败|错误\[failure\.asset-missing\]/);
    assert.match(r.err, /paper-missing\.png/, '报错里带纸纹地址');
    // 只查图片与半成品：渲染器按附录 C4 / C8 在输出目录写运行记录（失败也写，如 s_still.run.json），那归渲染器自己的测试管
    const leftovers = fs.readdirSync(out).filter(f => /\.(jpe?g|png|webp)$|\.partial$|\.tmp(-\d+)?$/i.test(f));
    assert.deepEqual(leftovers, [], '失败时不留下静帧或半成品');
  } finally { fs.rmSync(out, { recursive: true, force: true }); }
});
