// engine/stage 的纯函数测试（Node）：film.js 的页面约定 v1（__RENDER）、设计画幅适配、镜头表与局部时间、TEXTS 规整；
// camera.js 的 screenAnchor。浏览器里的整片验证（25 / 30 fps 帧号、镜头加长后像素一致、纸纹地址失败）在 film.browser.test.mjs。
import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { renderInfo, designFit, shotTable, normalizeTexts } from '../../engine/stage/film.js';
import { aimCamera, project, screenAnchor } from '../../engine/stage/camera.js';
import { wireOutlines } from '../../engine/stage/outline.js';
import { loadPlates } from '../../engine/stage/plates.js';
import { frameOf } from '../../engine/core/clock.js';
import { mulberry } from '../../engine/core/math.js';
import { exposureTimes } from '../../engine/render/lib/yuv.mjs';

const shot = (name = 's') => ({ name, scene: {}, camera: {}, update() {}, look: () => ({}) });

test('renderInfo：没注入返回 null；格式不对直接报错（渲染器注入错了不能悄悄按 24 fps 渲）', () => {
  assert.equal(renderInfo({}), null);
  assert.equal(renderInfo(undefined), null);
  assert.deepEqual(renderInfo({ __RENDER: { fps: 30, width: 1080, height: 1920, profile: 'vertical-1080x1920-30' } }),
    { fps: 30, width: 1080, height: 1920, profile: 'vertical-1080x1920-30' });
  assert.deepEqual(renderInfo({ __RENDER: { fps: 25 } }), { fps: 25, width: null, height: null, profile: null });
  const bad = [[{ fps: 0 }, 'fps 0'], [{ fps: -24 }, 'fps 负数'], [{ fps: NaN }, 'fps NaN'], [{ fps: Infinity }, 'fps 无穷'], [{ fps: '24' }, 'fps 字符串'],
    [{ fps: 24, width: 1920.5 }, '宽不是整数'], [{ fps: 24, height: -2 }, '高为负'], [{ fps: null, width: '1920' }, '宽是字符串'], [{ fps: 24, profile: 7 }, '档位不是字符串'],
    ['x', '不是对象'], [5, '不是对象']];
  for (const [v, what] of bad) assert.throws(() => renderInfo({ __RENDER: v }), TypeError, what);
});

test('renderInfo：渲染器的完整注入（engine/render/lib/inject.mjs）里 null = 没指定——fps 为 null 不报错，交给页面帧率', () => {
  // 没给 --fps、--profile、film.json：fps / profile / frameCount 都是 null，宽高是视口
  assert.deepEqual(renderInfo({ __RENDER: { fps: null, width: 1920, height: 1040, profile: null, frameCount: null, contract: 1 } }),
    { fps: null, width: 1920, height: 1040, profile: null });
  // 按档位出片：字段齐全；frameCount、contract 由渲染器自己核对，页面不读
  assert.deepEqual(renderInfo({ __RENDER: { fps: 24, width: 3840, height: 2160, profile: 'master-2160p24', frameCount: 240, contract: 1 } }),
    { fps: 24, width: 3840, height: 2160, profile: 'master-2160p24' });
  assert.deepEqual(renderInfo({ __RENDER: { fps: null, width: null, height: null, profile: null } }), { fps: null, width: null, height: null, profile: null });
  assert.deepEqual(renderInfo({ __RENDER: {} }), { fps: null, width: null, height: null, profile: null });
  // 冻结对象（inject.mjs 用 Object.freeze）照样能读
  assert.deepEqual(renderInfo({ __RENDER: Object.freeze({ fps: null, width: 320, height: 180, profile: null, frameCount: null, contract: 1 }) }),
    { fps: null, width: 320, height: 180, profile: null });
});

test('designFit：只给设计高时与改动前的式子逐位相同（K = H / designHeight，DW = W / K）', () => {
  for (const [W, H] of [[1920, 1040], [3840, 2080], [1920, 1080], [1280, 720], [1080, 1920], [2560, 1440], [1366, 768]]) {
    for (const dh of [1040, 1080, 720]) {
      const f = designFit({ width: W, height: H, designHeight: dh });
      const K = H / dh;
      assert.ok(Object.is(f.K, K) && Object.is(f.DW, W / K) && Object.is(f.DH, H / K), `${W}×${H} / ${dh}`);
      assert.equal(f.fit, 'height');
      assert.deepEqual(f.design, { x: 0, y: 0, w: W / K, h: dh });
    }
    const f = designFit({ width: W, height: H });
    assert.ok(f.K === 1 && f.DW === W && f.DH === H, '不给设计尺寸：K = 1');
  }
});

test('designFit：宽高都给时默认 contain（设计稿整块装进画面），cover 铺满，design 方框居中', () => {
  const c = designFit({ width: 1080, height: 1920, designWidth: 1920, designHeight: 1080 });
  assert.equal(c.fit, 'contain'); assert.equal(c.K, 1080 / 1920); assert.equal(c.DW, 1920);
  assert.ok(Math.abs(c.design.y - (c.DH - 1080) / 2) < 1e-9 && c.design.x === 0, '竖屏：设计稿在中间，上下多出来');
  const v = designFit({ width: 1080, height: 1920, designWidth: 1920, designHeight: 1080, fit: 'cover' });
  assert.equal(v.K, 1920 / 1080); assert.equal(v.DH, 1080); assert.ok(v.design.x < 0, 'cover：左右裁掉');
  const w = designFit({ width: 3840, height: 2160, designWidth: 1920 });
  assert.equal(w.fit, 'width'); assert.equal(w.K, 2);
  for (const [W, H] of [[1920, 1080], [3840, 2160], [1080, 1920], [1920, 1040]]) {
    const f = designFit({ width: W, height: H, designWidth: 1920, designHeight: 1080 });
    assert.ok(f.design.w <= f.DW + 1e-9 && f.design.h <= f.DH + 1e-9, 'contain：设计稿不出画');
    assert.ok(Math.abs(f.DW * f.K - W) < 1e-6 && Math.abs(f.DH * f.K - H) < 1e-6);
  }
  assert.throws(() => designFit({ width: 1920, height: 1080, designHeight: 1080, fit: 'cover' }), /designWidth/);
  assert.throws(() => designFit({ width: 1920, height: 1080, fit: 'zoom' }), /fit/);
  assert.throws(() => designFit({ width: 0, height: 1080 }), TypeError);
});

// 改动前 film.js 选镜头的写法
const oldPick = (shots, t) => { let s = shots[0].shot; for (const c of shots) if (t >= c.at) s = c.shot; return s; };

test('shotTable：老写法 { at } 选镜头与改动前逐位相同；inFrame 与整帧上的切换点一致', () => {
  const A = shot('A'), B = shot('B'), Cc = shot('C');
  for (const fps of [24, 25, 30]) {
    for (const ats of [[0, 3, 5], [0, 3.01, 5.33], [0.5, 2.2, 7.999]]) {
      const shots = [{ at: ats[0], shot: A }, { at: ats[1], shot: B }, { at: ats[2], shot: Cc }];
      const T = shotTable(shots, { fps, dur: 10 });
      for (let k = 0; k < 10 * fps; k++) {
        const t = k / fps, { entry, ctx } = T.at(t, k);
        assert.equal(entry.shot, oldPick(shots, t), `${fps} fps 第 ${k} 帧`);
        assert.ok(k >= ctx.inFrame && k < ctx.outFrame, '帧落在镜头的 [inFrame, outFrame)');
        assert.equal(ctx.localFrame, k - ctx.inFrame);
        assert.equal(ctx.localT, ctx.localFrame / fps, '整帧上 localT = localFrame / fps（逐位）');
      }
      // 连续时间（不在整帧上）：选镜头仍按 t ≥ at，局部量不为负；localT 与镜头第一帧的距离一致（夹到 0 以前）
      for (let i = 0; i < 2000; i++) {
        const t = i * 0.00517, { entry, ctx } = T.at(t, Math.round(t * fps));
        assert.equal(entry.shot, oldPick(shots, t));
        assert.ok(ctx.localT >= 0 && ctx.localFrame >= 0);
        assert.ok(Math.abs(ctx.localT - Math.max(0, t - ctx.inFrame / fps)) < 1e-9, `${fps} fps t=${t}：localT = t − 第一帧的时刻`);
      }
    }
  }
  // 第一镜的 at 晚于 0：改动前 t < at 时也用第一镜，所以它占第 0 帧起的全部帧
  const T = shotTable([{ at: 0.5, shot: A }, { at: 2, shot: B }], { fps: 24, dur: 4 });
  assert.deepEqual(T.list.map(e => [e.inFrame, e.outFrame]), [[0, 48], [48, 96]]);
  assert.equal(T.total, 96);
  // 镜头起点晚于片尾：前一镜的 outFrame 夹到总帧数
  assert.equal(shotTable([{ at: 0, shot: A }, { at: 9, shot: B }], { fps: 24, dur: 4 }).list[0].outFrame, 96);
});

test('shotTable：第一镜加长 12 帧，后一镜同一局部帧拿到的输入逐位相同（镜头可以重排、改长）', () => {
  const A = shot('A'), B = shot('B');
  for (const fps of [24, 30]) {
    const T0 = shotTable([{ in: 0, shot: A }, { in: 48, shot: B, id: 'B' }], { fps, dur: 6 });
    const T1 = shotTable([{ in: 0, shot: A }, { in: 60, shot: B, id: 'B' }], { fps, dur: 6.5 });
    for (let j = 0; j < 60; j++) {
      const a = T0.at((48 + j) / fps, 48 + j).ctx, b = T1.at((60 + j) / fps, 60 + j).ctx;
      assert.ok(Object.is(a.localT, b.localT) && a.localFrame === b.localFrame && a.shotId === 'B' && b.shotId === 'B', `局部第 ${j} 帧`);
    }
    const T2 = shotTable([{ at: 0, shot: A }, { at: 2, shot: B }], { fps, dur: 6 });
    const T3 = shotTable([{ at: 0, shot: A }, { at: 2.5, shot: B }], { fps, dur: 6.5 });
    for (let j = 0; j < 60; j++) assert.ok(Object.is(T2.at((2 * fps + j) / fps, 2 * fps + j).ctx.localT, T3.at((2.5 * fps + j) / fps, 2.5 * fps + j).ctx.localT));
  }
});

test('shotTable：帧号写法、id、outFrame；镜头表不合法时报清楚的错', () => {
  const T = shotTable([{ in: 0, shot: shot(), id: 'S1' }, { in: 72, shot: shot() }], { fps: 24, dur: 5 });
  assert.deepEqual(T.list.map(e => [e.id, e.inFrame, e.outFrame]), [['S1', 0, 72], ['S2', 72, 120]]);
  assert.equal(T.at(2.99, 72).entry.id, 'S2', '帧号写法按帧号选');
  assert.equal(T.at(0, 0).ctx.inFrame, 0);
  assert.ok(!Object.is(shotTable([{ at: 0, shot: shot() }], { fps: 24 }).list[0].inFrame, -0), '第一帧不是 -0');
  // film.json v2 的写法：in / out 相接、末镜 out = 总帧数
  const V = shotTable([{ in: 0, out: 48, shot: shot(), id: 'A' }, { in: 48, out: 72, shot: shot(), id: 'B' }], { fps: 24, dur: 3 });
  assert.deepEqual(V.list.map(e => [e.id, e.inFrame, e.outFrame]), [['A', 0, 48], ['B', 48, 72]]);
  assert.ok(V.list.every(e => !('out' in e)), 'list 里不留输入的 out');
  const bad = [
    [[], /非空数组/], [[{ at: 0, shot: shot() }, { in: 3, shot: shot() }], /只能用一种/], [[{ shot: shot() }], /缺 at/],
    [[{ at: 0, shot: {} }], /scene, camera/], [[{ in: 1.5, shot: shot() }], /整数帧号/], [[{ at: 2, shot: shot() }, { at: 1, shot: shot() }], /升序/],
    [[{ at: 0, shot: shot(), id: 'X' }, { at: 1, shot: shot(), id: 'X' }], /id 重复/], [[{ at: 'a', shot: shot() }], /秒数/],
    [[{ in: 12, shot: shot() }], /第 0 帧开始/], [[{ in: -1, shot: shot() }], /不小于 0/],
    [[{ in: 0, shot: shot() }, { in: 0, shot: shot() }], /一帧也不占/], [[{ in: 0, shot: shot() }, { in: 72, shot: shot() }], /不在影片里/],
    [[{ in: 0, out: 40, shot: shot() }, { in: 48, shot: shot() }], /不相接/], [[{ in: 0, out: 60, shot: shot() }], /总帧数/],
    [[{ in: 0, out: 0, shot: shot() }], /大于 in/], [[{ at: 0, out: 10, shot: shot() }], /帧号写法/], [[{ at: 0, shot: shot(), id: 3 }], /非空字符串/],
  ];
  for (const [shots, re] of bad) assert.throws(() => shotTable(shots, { fps: 24, dur: 3 }), re, JSON.stringify(shots.map(s => ({ ...s, shot: 0 }))));
  assert.throws(() => shotTable([{ at: 0, shot: shot() }], { fps: 0 }), /fps/);
});

test('normalizeTexts：老格式补 box、没写 alpha 记 1；只给 box 的补 x0..y1；不是数组原样交出', () => {
  const r = normalizeTexts([{ id: 'title', text: '北冥', x0: 166, y0: 326, x1: 671, y1: 583 }, { id: 'b', text: 'x', box: [10, 20, 30, 40], alpha: 0.5 }]);
  assert.deepEqual(r[0], { id: 'title', text: '北冥', x0: 166, y0: 326, x1: 671, y1: 583, box: [166, 326, 505, 257], alpha: 1 });
  assert.deepEqual(r[1], { id: 'b', text: 'x', box: [10, 20, 30, 40], alpha: 0.5, x0: 10, y0: 20, x1: 40, y1: 60 });
  assert.equal(normalizeTexts(null), null);
  const src = [{ id: 'a', text: 'a', x0: 0, y0: 0, x1: 1, y1: 1 }]; normalizeTexts(src);
  assert.equal(src[0].box, undefined, '不改调用方的对象');
});

test('camera.screenAnchor：屏幕位置与 project 一致，尺度按距离反比；锚点在背后报错', () => {
  const cam = new THREE.PerspectiveCamera(30, 16 / 9, 0.1, 1000);
  aimCamera(cam, new THREE.Vector3(0, 2, 20), 0.1, -0.05); cam.updateProjectionMatrix();
  const p = new THREE.Vector3(1.5, 1, 0), a = screenAnchor(cam, 1920, 1080, p), q = project(cam, 1920, 1080, p);
  assert.ok(Math.abs(a.x - q.x) < 1e-9 && Math.abs(a.y - q.y) < 1e-9);
  const far = screenAnchor(cam, 1920, 1080, new THREE.Vector3(1.5, 1, -20));
  assert.ok(far.s < a.s * 0.6, `远处的同长一段在屏幕上更短：${far.s} vs ${a.s}`);
  assert.ok(Math.abs(screenAnchor(cam, 1920, 1080, p, 2).s / a.s - 2) < 1e-6, 'span 线性');
  assert.throws(() => screenAnchor(cam, 1920, 1080, new THREE.Vector3(0, 2, 40)), RangeError);
  assert.throws(() => screenAnchor(cam, 1920, 1080, p, 0), TypeError);
});

test('wireOutlines：只写线宽、透明度和归组，不碰 outlineVertex（卡通材质的形变由 ID 图自己跟）', () => {
  const root = new THREE.Group();
  const makeToonMat = () => {
    const mat = new THREE.MeshBasicMaterial();
    mat.userData.toonOpts = { vertexPars: 'uniform float uT;\n', vertexMainStart: '/* start */', vertexBegin: 'transformed.y += uT;' };
    mat.userData.toon = { uT: { value: 1 } };
    return mat;
  };
  // 已有自定义 outlineVertex（如 modeHooks 产物）
  const customOv = { head: 'uniform float uCustom;\n', body: 'transformed.x += uCustom;', uniforms: { uCustom: { value: 2 } } };
  const mCustom = new THREE.Mesh(new THREE.BoxGeometry(), makeToonMat());
  mCustom.userData = { outline: true, outlineId: 1, outlineWeight: 1.5, outlineVertex: customOv };
  // 已有离屏 TSL outlineVertex
  const tslOv = { tsl: () => null };
  const mTsl = new THREE.Mesh(new THREE.BoxGeometry(), makeToonMat());
  mTsl.userData = { outline: true, outlineId: 2, outlineVertex: tslOv };
  const mPlain = new THREE.Mesh(new THREE.BoxGeometry(), makeToonMat());
  mPlain.userData = { outline: true, outlineId: 3 };
  root.add(mCustom, mTsl, mPlain);

  wireOutlines(root, { alpha: 0.6, group: { 1: 'hero' } });

  assert.equal(mCustom.userData.outlineVertex, customOv, '保留已有的自定义 outlineVertex');
  assert.equal(mTsl.userData.outlineVertex, tslOv, '保留已有的离屏 tsl outlineVertex');
  assert.equal(mCustom.userData.outlineAlpha, 0.6);
  assert.equal(mCustom.userData.outlineWidth, 1.5);
  assert.equal(mCustom.userData.outlineGroup, 'hero');
  assert.deepEqual(mPlain.userData, { outline: true, outlineId: 3, outlineWidth: 1, outlineAlpha: 0.6 });
});

test('loadPlates：检查 plates.json 响应状态并按 dir 与 file 拼接贴图路径', async () => {
  const origFetch = globalThis.fetch;
  const origLoadAsync = THREE.TextureLoader.prototype.loadAsync;
  try {
    // 1) HTTP 失败响应不能静默吞掉
    globalThis.fetch = async () => ({ ok: false, status: 404, json: async () => ({ plates: [] }) });
    await assert.rejects(
      () => loadPlates([], { dir: '../../assets/plates' }),
      /404|plates\.json/,
      'plates.json 响应非 ok 时报错',
    );

    // 2) 按 dir + file 加载：不忽略 dir，且省略可选 url 时正常拼接
    const fetched = [];
    const loaded = [];
    globalThis.fetch = async url => {
      fetched.push(url);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          plates: [
            { name: 'sky', file: 'sky.png', url: './assets/plates/sky.png' },
            { name: 'cloud', file: 'cloud.png' },
          ],
        }),
      };
    };
    THREE.TextureLoader.prototype.loadAsync = async function (url) {
      loaded.push(url);
      return new THREE.Texture();
    };

    const res = await loadPlates(['sky', 'cloud', 'extra'], { dir: '../../assets/plates/', linear: ['cloud'] });
    assert.deepEqual(fetched, ['../../assets/plates/plates.json']);
    assert.deepEqual(loaded, [
      '../../assets/plates/sky.png',
      '../../assets/plates/cloud.png',
      '../../assets/plates/extra.png',
    ]);
    assert.equal(res.tex.sky.colorSpace, THREE.SRGBColorSpace);
    assert.equal(res.tex.cloud.colorSpace, THREE.NoColorSpace);
    assert.equal(res.meta.sky.file, 'sky.png');
  } finally {
    globalThis.fetch = origFetch;
    THREE.TextureLoader.prototype.loadAsync = origLoadAsync;
  }
});

// 与 main 基线 engine/stage/film.js 逐字一致的参照实现，用于锁定默认单样本任意实数时刻的选镜与 ctx 输出
const refIsPos = v => typeof v === 'number' && Number.isFinite(v) && v > 0;
const refShow = v => (typeof v === 'string' ? JSON.stringify(v) : `${String(v)}（${typeof v}）`);
function refFirstFrame(at, fps) {
  let F = Math.ceil(at * fps - 1e-9);
  while ((F - 1) / fps >= at) F--;
  while (F / fps < at) F++;
  return F === 0 ? 0 : F;
}
function refShotTable(shots, { fps, dur } = {}) {
  if (!refIsPos(fps)) throw new TypeError(`shotTable：fps 要是正数，收到 ${refShow(fps)}`);
  if (!Array.isArray(shots) || !shots.length) throw new TypeError('film.run：shots 要是非空数组 [{ at: 开始秒, shot }] 或 [{ in: 开始帧, shot }]');
  const byFrame = shots.some(c => c && c.in !== undefined), byTime = shots.some(c => c && c.at !== undefined);
  if (byFrame && byTime) throw new TypeError('film.run：镜头表里 at（秒）和 in（帧）只能用一种');
  const total = refIsPos(dur) ? Math.round(dur * fps) : Infinity;
  const list = shots.map((c, i) => {
    const where = `film.run：shots[${i}]`;
    if (!c || typeof c !== 'object') throw new TypeError(`${where} 要是 { at | in, shot }，收到 ${refShow(c)}`);
    const S = c.shot;
    if (!S || typeof S.update !== 'function' || typeof S.look !== 'function' || !S.scene || !S.camera) {
      throw new TypeError(`${where}.shot 要是 { scene, camera, update(t, f, ctx), look(t, ctx) }`);
    }
    if (byFrame && !(Number.isInteger(c.in) && c.in >= 0)) throw new TypeError(`${where}.in 要是不小于 0 的整数帧号，收到 ${refShow(c.in)}`);
    if (byTime && (typeof c.at !== 'number' || !Number.isFinite(c.at))) throw new TypeError(`${where}.at 要是秒数，收到 ${refShow(c.at)}`);
    if (!byFrame && !byTime) throw new TypeError(`${where} 缺 at（开始秒）或 in（开始帧）`);
    if (c.out !== undefined && !byFrame) throw new TypeError(`${where}.out 只能和帧号写法 in 一起用`);
    if (c.out !== undefined && !(Number.isInteger(c.out) && c.out > c.in)) throw new TypeError(`${where}.out 要是大于 in 的整数帧号，收到 ${refShow(c.out)}`);
    if (c.id !== undefined && (typeof c.id !== 'string' || !c.id)) throw new TypeError(`${where}.id 要是非空字符串，收到 ${refShow(c.id)}`);
    const inFrame = byFrame ? c.in : i === 0 ? 0 : refFirstFrame(c.at, fps);
    return { index: i, id: c.id ?? `S${i + 1}`, shot: S, at: byTime ? c.at : c.in / fps, inFrame, outFrame: total, out: c.out };
  });
  if (byFrame && list[0].inFrame !== 0) throw new TypeError(`film.run：镜头表的第一镜要从第 0 帧开始（shots[0].in = 0），收到 ${list[0].inFrame}`);
  for (let i = 1; i < list.length; i++) {
    if (list[i].at < list[i - 1].at) throw new TypeError(`film.run：镜头表要按开始时间升序，shots[${i}] 比 shots[${i - 1}] 早`);
    if (byFrame && list[i].inFrame === list[i - 1].inFrame) throw new TypeError(`film.run：shots[${i}] 与 shots[${i - 1}] 的 in 都是 ${list[i].inFrame}，前一镜一帧也不占`);
    list[i - 1].outFrame = Math.min(list[i].inFrame, total);
  }
  if (byFrame && list.at(-1).inFrame >= total) throw new TypeError(`film.run：shots[${list.length - 1}].in = ${list.at(-1).inFrame} 不在影片里（总帧数 ${total}）`);
  for (const e of list) {
    if (e.out !== undefined && e.out !== e.outFrame) {
      const next = e.index + 1 < list.length ? `下一镜 shots[${e.index + 1}].in = ${e.outFrame}` : `总帧数 round(dur × fps) = ${e.outFrame}`;
      throw new TypeError(`film.run：shots[${e.index}].out = ${e.out}，与${next}不相接（镜头之间不许有空档或重叠）`);
    }
    delete e.out;
  }
  const ids = new Set();
  for (const e of list) { if (ids.has(e.id)) throw new TypeError(`film.run：镜头 id 重复：${e.id}`); ids.add(e.id); }
  const at = (t, f) => {
    let e = list[0];
    for (const c of list) if (byFrame ? f >= c.inFrame : t >= c.at) e = c;
    const localFrame = Math.max(0, f - e.inFrame);
    const localT = Math.max(0, (f - e.inFrame) / fps + (t - f / fps));
    return { entry: e, ctx: { shotId: e.id, index: e.index, inFrame: e.inFrame, outFrame: e.outFrame, localFrame, localT, fps } };
  };
  return { list, total, at };
}

test('shotTable：默认单样本对任意实数时刻（含 9.9 / 切点±1e-6 / 200 随机时刻）与基线参照深度相等', () => {
  const A = shot('A'), B = shot('B'), Cc = shot('C');
  const rng = mulberry(20261201);
  const randTimes = Array.from({ length: 200 }, () => rng() * (10 - 1e-6));
  const tables = [
    {
      name: 'at 10s 三镜',
      fps: 24,
      dur: 10,
      cuts: [3.0, 5.0],
      shots: [{ at: 0, id: 'A', shot: A }, { at: 3.0, id: 'B', shot: B }, { at: 5.0, id: 'C', shot: Cc }],
    },
    {
      name: 'in/out 10s 三镜',
      fps: 24,
      dur: 10,
      cuts: [72 / 24, 120 / 24],
      shots: [{ in: 0, out: 72, id: 'A', shot: A }, { in: 72, out: 120, id: 'B', shot: B }, { in: 120, out: 240, id: 'C', shot: Cc }],
    },
    {
      name: 'in/out 循环小数切点 71@24fps',
      fps: 24,
      dur: 8,
      cuts: [71 / 24],
      shots: [{ in: 0, out: 71, id: 'S1', shot: A }, { in: 71, out: 192, id: 'S2', shot: B }],
    },
  ];

  for (const cfg of tables) {
    const cur = shotTable(cfg.shots, { fps: cfg.fps, dur: cfg.dur });
    const ref = refShotTable(cfg.shots, { fps: cfg.fps, dur: cfg.dur });
    const fixed = [9.9, 2.9999, 3.0, 3.0001, 0.0417];
    const cutBand = cfg.cuts.flatMap(c => [c - 1e-6, c, c + 1e-6]);
    const times = [...fixed, ...cutBand, ...randTimes].map(t => Math.min(Math.max(t, 0), cfg.dur - 1e-6));
    for (const t of times) {
      const f = frameOf(t, cfg.fps);
      assert.deepStrictEqual(cur.at(t, f), ref.at(t, f), `${cfg.name} t=${t} f=${f} 应与基线参照完全一致`);
      assert.deepStrictEqual(cur.at(t, f, null), ref.at(t, f), `${cfg.name} shotFrame=null 应与基线参照完全一致`);
    }
  }
});

test('shotTable：显式传入输出帧号 shotFrame 时，24/25/30 fps 超采样子样本按输出帧选镜且保留样本自身时刻', () => {
  const cases = [
    { fps: 24, total: 192, cut: 72 },
    { fps: 25, total: 100, cut: 50 },
    { fps: 30, total: 120, cut: 71 },
  ];
  for (const { fps, total, cut } of cases) {
    const dur = total / fps;
    const T = shotTable(
      [{ in: 0, out: cut, id: 'S1', shot: shot('S1') }, { in: cut, out: total, id: 'S2', shot: shot('S2') }],
      { fps, dur },
    );
    const prevTimes = exposureTimes((cut - 1) / fps, 4, 1, fps, dur);
    assert.equal(prevTimes.length, 4);
    for (const t of prevTimes) {
      const f = frameOf(t, fps);
      const { entry, ctx } = T.at(t, f, cut - 1);
      assert.equal(entry.id, 'S1', `${fps} fps 切点前第 ${cut - 1} 帧子样本 t=${t} 应全部落在 S1`);
      assert.ok(Math.abs(ctx.localT - t) < 1e-12, `${fps} fps S1 localT 保持样本自身时刻`);
    }
    const cutTimes = exposureTimes(cut / fps, 4, 1, fps, dur);
    assert.equal(cutTimes.length, 4);
    for (const t of cutTimes) {
      const f = frameOf(t, fps);
      const { entry, ctx } = T.at(t, f, cut);
      assert.equal(entry.id, 'S2', `${fps} fps 切点第 ${cut} 帧子样本 t=${t} 应全部落在 S2`);
      assert.ok(Math.abs(ctx.localT - (t - cut / fps)) < 1e-12, `${fps} fps S2 localT 保持样本自身时刻`);
    }
  }

  // 循环小数切点传 6 位小数秒仍与显示层 frameOf 同帧切换
  for (const [fps, cut, t6] of [[24, 71, 2.958333], [30, 70, 2.333333], [30, 71, 2.366667]]) {
    const T = shotTable(
      [{ in: 0, out: cut, id: 'S1', shot: shot('S1') }, { in: cut, out: fps * 4, id: 'S2', shot: shot('S2') }],
      { fps, dur: 4 },
    );
    const f = frameOf(t6, fps);
    assert.equal(f, cut);
    const hit = T.at(t6, f);
    assert.equal(hit.entry.id, 'S2', `${fps} fps 循环小数切点 ${t6} 应切入 S2`);
    assert.equal(hit.ctx.inFrame, cut);
    assert.equal(hit.ctx.localFrame, 0);
  }

  // 非法 shotFrame 直接报错
  const T24 = shotTable([{ in: 0, out: 72, id: 'S1', shot: shot('S1') }, { in: 72, out: 192, id: 'S2', shot: shot('S2') }], { fps: 24, dur: 8 });
  for (const bad of [-1, 1.5, NaN, Infinity, '71', {}]) {
    assert.throws(() => T24.at(3, 72, bad), TypeError, `非法 shotFrame=${String(bad)}`);
  }
});
