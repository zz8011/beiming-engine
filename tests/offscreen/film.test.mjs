// 离屏影片外壳（engine/offscreen/film.mjs）：按 film.json v2 的镜头表切镜（局部帧号从 0 起）、显示层按 sRGB 数值盖在后期结果上、文字条目规范化。
// 缺可选依赖或拿不到 GPU 适配器时跳过。
import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const FIXTURE = fileURLToPath(new URL('./fixtures/film-work.mjs', import.meta.url));

test('切镜、局部帧号、显示层合成、TEXTS 规范化', { timeout: 120000 }, async t => {
  let gpu, createHost;
  try {
    ({ createHost } = await import('../../core/backends/webgpu/host.mjs'));
    gpu = await (await import('../../engine/offscreen/load.mjs')).loadGpu();
    await (await import('../../engine/offscreen/canvas.mjs')).loadCanvas();
    (await createHost({ gpu, width: 64, height: 64 })).dispose();
  } catch (e) { if (String(e.code).startsWith('env.') || String(e.code).startsWith('ENV_')) return t.skip(`离屏出片不可用：${e.message}`); throw e; }
  const W = 64, H = 36, host = await createHost({ gpu, width: W, height: H, fps: 24 });
  try {
    const work = await host.load(FIXTURE);
    const at = (px, x, y) => Array.from(px.slice((y * W + x) * 4, (y * W + x) * 4 + 3));
    const f5 = await host.renderFrame(work, 5), f6 = await host.renderFrame(work, 6), f11 = await host.renderFrame(work, 11);
    assert.deepEqual(at(f5, 48, 30), [255, 0, 0]);   // S1 背景
    assert.deepEqual(at(f6, 48, 30), [0, 0, 255]);   // 第 6 帧切到 S2
    // 左上角：白 0.5 按 sRGB 数值盖上去（红 255 → 255，绿蓝 0 → 128 左右）
    const ov = at(f5, 4, 4);
    assert.ok(ov[0] === 255 && Math.abs(ov[1] - 128) <= 1 && Math.abs(ov[2] - 128) <= 1, `显示层合成：${ov}`);
    assert.deepEqual(globalThis.__FILM_SEEN, [['S1', 5, 5], ['S2', 6, 0], ['S2', 11, 5]]);
    assert.deepEqual(work.texts(0)[0].x1, 10);   // normalizeTexts 补了 x0..y1、alpha
    assert.equal(work.texts(0)[0].alpha, 1);
    assert.deepEqual(at(f11, 48, 30), [0, 0, 255]);
  } finally { host.dispose(); }
});

test('空显示层跳过全幅读取与上传，唯一 1 像素绘制帧不漏画，连续空帧不再清画布', { timeout: 120000 }, async t => {
  let gpu, createHost;
  try {
    ({ createHost } = await import('../../core/backends/webgpu/host.mjs'));
    gpu = await (await import('../../engine/offscreen/load.mjs')).loadGpu();
    await (await import('../../engine/offscreen/canvas.mjs')).loadCanvas();
    (await createHost({ gpu, width: 64, height: 64 })).dispose();
  } catch (e) { if (String(e.code).startsWith('env.') || String(e.code).startsWith('ENV_')) return t.skip(`离屏出片不可用：${e.message}`); throw e; }
  const W = 64, H = 36, host = await createHost({ gpu, width: W, height: H, fps: 24 });
  try {
    const fixture = fileURLToPath(new URL('./fixtures/film-overlay-empty.mjs', import.meta.url));
    const work = await host.load(fixture);
    const at0 = async f => Array.from((await host.renderFrame(work, f)).slice(0, 4));
    assert.deepEqual(await at0(0), [255, 0, 0, 255]);
    assert.deepEqual(await at0(1), [255, 255, 255, 255], '1 像素 fillRect 必须被探针计为绘制并上传');
    assert.deepEqual(await at0(2), [255, 0, 0, 255], '非空帧之后要清空并上传一次空白');
    assert.deepEqual(await at0(3), [255, 0, 0, 255]);
    assert.deepEqual(globalThis.__OVERLAY_STATS, { reads: 2, clears: 1, pipelines: 1 }, '只允许初始空白与唯一绘制帧读全幅；空帧复用同一条合成管线，不重复建后期资源');
  } finally {
    delete globalThis.__OVERLAY_STATS;
    host.dispose();
  }
});

test('draw 画了内容又返回 false：本帧不叠图，下一帧先清画布，不残留', { timeout: 120000 }, async t => {
  let gpu, createHost;
  try {
    ({ createHost } = await import('../../core/backends/webgpu/host.mjs'));
    gpu = await (await import('../../engine/offscreen/load.mjs')).loadGpu();
    await (await import('../../engine/offscreen/canvas.mjs')).loadCanvas();
    (await createHost({ gpu, width: 64, height: 64 })).dispose();
  } catch (e) { if (String(e.code).startsWith('env.') || String(e.code).startsWith('ENV_')) return t.skip(`离屏出片不可用：${e.message}`); throw e; }
  const W = 64, H = 36, host = await createHost({ gpu, width: W, height: H, fps: 24 });
  try {
    const work = await host.load(fileURLToPath(new URL('./fixtures/film-overlay-false.mjs', import.meta.url)));
    const px = async f => { const p = await host.renderFrame(work, f); return x => Array.from(p.slice(x * 4, x * 4 + 3)); };
    assert.deepEqual((await px(0))(0), [255, 0, 0]);
    assert.deepEqual((await px(1))(0), [255, 0, 0], '返回 false 的帧不叠图');
    const f2 = await px(2);
    assert.deepEqual(f2(0), [255, 0, 0], '上一帧画了又返回 false，画布必须先清掉，不能残留白点');
    assert.deepEqual(f2(5), [0, 255, 0]);
  } finally { host.dispose(); }
});

test('显示层每帧清屏前重置 2D 状态并隔离 draw 的状态变更：漏 restore、异常与变换/裁剪/透明度修改不污染下一帧', async t => {
  let createFilm;
  try {
    await (await import('../../engine/offscreen/canvas.mjs')).loadCanvas();
    ({ createFilm } = await import('../../engine/offscreen/film.mjs'));
  } catch (e) { if (String(e.code).startsWith('env.') || String(e.code).startsWith('ENV_')) return t.skip(`离屏 Canvas 不可用：${e.message}`); throw e; }

  const makeMockEnv = () => {
    const THREE = {
      PCFShadowMap: 1,
      NoToneMapping: 0,
      RGBAFormat: 1023,
      NoColorSpace: '',
      NearestFilter: 1003,
      DataTexture: class DataTexture {
        constructor(_data, width, height) { this.image = { width, height }; }
        dispose() {}
      },
    };
    const TSL = {
      texture: () => ({ load: () => ({ rgb: {}, a: { mul: () => ({}) } }) }),
      ivec2: () => ({}),
      vec4: () => ({}),
      mix: () => ({}),
      screenCoordinate: { xy: {} },
      sRGBTransferEOTF: () => ({}),
      uniform: v => ({ value: v }),
    };
    const renderer = { toneMapping: 0, shadowMap: { enabled: false, type: 0 } };
    const pipeline = () => ({ render() {} });
    const look = { node: { rgb: {} }, output: {}, render() {}, dispose() {} };
    const shot = { scene: {}, camera: {}, update() {}, look: () => ({}) };
    return { THREE, TSL, renderer, pipeline, look, shot };
  };

  const W = 16, H = 8;
  const pxAt = (ctx, x, y) => Array.from(ctx.getImageData(x, y, 1, 1).data);

  // 1. 第 0 帧留变换/裁剪/透明度/合成模式且漏配对 restore()，第 1 帧必须干净清屏并以默认 2D 状态绘制
  const env1 = makeMockEnv();
  const film1 = await createFilm({ THREE: env1.THREE, TSL: env1.TSL, renderer: env1.renderer, pipeline: env1.pipeline, width: W, height: H });
  const work1 = film1.work({
    dur: 3 / 24, fps: 24, look: env1.look,
    shots: [{ id: 'S1', in: 0, out: 3, shot: env1.shot }],
    draw(ctx, _t, _shot, sctx) {
      if (sctx.localFrame === 0) {
        ctx.fillStyle = '#ff0000';
        ctx.fillRect(0, 0, 1, 1);
        ctx.translate(8, 0);
        ctx.globalAlpha = 0.25;
        ctx.globalCompositeOperation = 'destination-over';
        ctx.beginPath();
        ctx.rect(0, 0, 2, 2);
        ctx.clip();
        ctx.save();   // 刻意漏掉 restore()
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, 1, 1);
      } else if (sctx.localFrame === 1) {
        ctx.fillStyle = '#00ff00';
        ctx.fillRect(2, 2, 1, 1);
      }
    },
  });
  work1.render(0);
  work1.render(1);
  assert.deepEqual(pxAt(film1.ctx, 0, 0), [0, 0, 0, 0], '上一帧遗留的变换与裁剪不得阻止清屏');
  assert.deepEqual(pxAt(film1.ctx, 8, 0), [0, 0, 0, 0], '上一帧绘制的内容必须全部清净');
  assert.deepEqual(pxAt(film1.ctx, 2, 2), [0, 255, 0, 255], '下一帧必须在默认变换、透明度 1、无裁剪下绘制');

  // 与直接随机跳到第 1 帧逐像素一致（随机抽帧确定性）
  const envRef = makeMockEnv();
  const filmRef = await createFilm({ THREE: envRef.THREE, TSL: envRef.TSL, renderer: envRef.renderer, pipeline: envRef.pipeline, width: W, height: H });
  const workRef = filmRef.work({
    dur: 3 / 24, fps: 24, look: envRef.look,
    shots: [{ id: 'S1', in: 0, out: 3, shot: envRef.shot }],
    draw(ctx, _t, _shot, sctx) {
      if (sctx.localFrame === 1) {
        ctx.fillStyle = '#00ff00';
        ctx.fillRect(2, 2, 1, 1);
      }
    },
  });
  workRef.render(1);
  assert.deepEqual(
    Array.from(film1.ctx.getImageData(0, 0, W, H).data),
    Array.from(filmRef.ctx.getImageData(0, 0, W, H).data),
    '顺序渲染第 1 帧必须与直接跳帧渲染逐像素一致',
  );

  // 2. draw 绘制并改状态后抛错，下一帧仍须清屏且恢复默认状态
  const env2 = makeMockEnv();
  const film2 = await createFilm({ THREE: env2.THREE, TSL: env2.TSL, renderer: env2.renderer, pipeline: env2.pipeline, width: W, height: H });
  const work2 = film2.work({
    dur: 2 / 24, fps: 24, look: env2.look,
    shots: [{ id: 'S1', in: 0, out: 2, shot: env2.shot }],
    draw(ctx, _t, _shot, sctx) {
      if (sctx.localFrame === 0) {
        ctx.fillStyle = '#ff0000';
        ctx.fillRect(0, 0, 1, 1);
        ctx.translate(6, 0);
        ctx.globalAlpha = 0.2;
        ctx.save();
        throw new Error('simulated draw failure');
      }
      ctx.fillStyle = '#0000ff';
      ctx.fillRect(3, 3, 1, 1);
    },
  });
  assert.throws(() => work2.render(0), /simulated draw failure/);
  work2.render(1);
  assert.deepEqual(pxAt(film2.ctx, 0, 0), [0, 0, 0, 0], '抛错帧已绘制像素在下一帧仍应被清空');
  assert.deepEqual(pxAt(film2.ctx, 3, 3), [0, 0, 255, 255], '抛错帧修改的 2D 状态不得泄漏到下一帧');

  await t.test('显示层命中缓存不重绘或读回，QA 探针独立绘制，释放时清空缓存', async () => {
    const env = makeMockEnv();
    let texture;
    const original = env.TSL.texture;
    env.TSL.texture = value => {
      texture = value;
      return original(value);
    };
    const film = await createFilm({ ...env, width: W, height: H });
    const overlayCache = new Map();
    const read = t.mock.method(film.ctx, 'getImageData');
    const draw = t.mock.fn((ctx, time) => {
      ctx.fillStyle = time ? '#00ff00' : '#ff0000';
      ctx.fillRect(0, 0, W, H);
    });
    const work = film.work({
      dur: 2 / 24, fps: 24, look: env.look, draw, overlayCache,
      shots: [{ id: 'S1', in: 0, out: 2, shot: env.shot }],
    });
    const qa = globalThis.__BMQA_OFFSCREEN;
    try {
      for (const frame of [0, 1, 0, 0]) {
        work.render(frame);
        assert.deepEqual([...texture.image.data.subarray(0, 4)], frame ? [0, 255, 0, 255] : [255, 0, 0, 255]);
      }
      assert.equal(read.mock.callCount(), 2);
      assert.equal(draw.mock.callCount(), 2);
      globalThis.__BMQA_OFFSCREEN = { rec: true, runs: [] };
      work.render(0);
      assert.equal(draw.mock.callCount(), 3);
      globalThis.__BMQA_OFFSCREEN.hide = 'layer';
      work.render(1);
      assert.equal(draw.mock.callCount(), 3);
    } finally {
      if (qa === undefined) delete globalThis.__BMQA_OFFSCREEN;
      else globalThis.__BMQA_OFFSCREEN = qa;
      work.dispose();
    }
    assert.equal(overlayCache.size, 0);
  });
});
