// M5 T3：C 路线（86 式 / Canvas 2D + WebGPU）离屏宿主适配（engine/offscreen/c2d.mjs）。
// 验证：C 路线分片毛笔字体注册、engine/paint/canvas.js 中间层复用、宣纸水墨与朱印绘制、GPU 纸纹/暗角/颗粒后期、TEXTS 导出与逐字节确定性。
import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createCanvasFilm, registerCanvasFonts } from '../../engine/offscreen/c2d.mjs';
import { canvasFor, clearLayer, blit } from '../../engine/paint/canvas.js';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));

function rangeCovers(unicodeRange, codepoint) {
  for (const part of String(unicodeRange).split(',')) {
    const m = /U\+([0-9A-Fa-f]+)(?:-([0-9A-Fa-f]+))?/.exec(part.trim());
    if (!m) continue;
    const lo = parseInt(m[1], 16), hi = m[2] ? parseInt(m[2], 16) : lo;
    if (codepoint >= lo && codepoint <= hi) return true;
  }
  return false;
}

test('registerCanvasFonts：按需加载 C 路线分片毛笔字体（routes/c-style/fonts/fonts.json），坏路径显式抛错', async t => {
  try { await (await import('../../engine/offscreen/canvas.mjs')).loadCanvas(); }
  catch (e) { if (String(e.code).startsWith('env.') || String(e.code).startsWith('ENV_')) return t.skip(`离屏 Canvas 不可用：${e.message}`); throw e; }

  const res = await registerCanvasFonts([
    { family: 'BM Brush Offscreen Test', manifest: 'routes/c-style/fonts/fonts.json' },
  ], { baseDir: ROOT, glyphs: '晨山北冥' });
  assert.ok(res.chunksLoaded >= 1 && res.chunksLoaded <= 4, `只应按需注册命中的分片，实际注册 ${res.chunksLoaded} 片`);
  assert.ok(rangeCovers('U+4E00-9FFF', '冥'.codePointAt(0)));

  await assert.rejects(
    () => registerCanvasFonts([{ family: 'BadFont', src: 'routes/c-style/fonts/not-exist.woff2' }], { baseDir: ROOT }),
    /字体/,
  );
});

test('createCanvasFilm：C 路线水墨层（canvasFor + multiply）+ 毛笔题字 + GPU 纸纹/暗角后期确定性出帧', async t => {
  let gpu, createHost;
  try {
    gpu = await (await import('../../engine/offscreen/load.mjs')).loadGpu();
    ({ createHost } = await import('../../core/backends/webgpu/host.mjs'));
    (await createHost({ gpu, width: 64, height: 64 })).dispose();
    await (await import('../../engine/offscreen/canvas.mjs')).loadCanvas();
  } catch (e) { if (String(e.code).startsWith('env.') || String(e.code).startsWith('ENV_')) return t.skip(`离屏环境不可用：${e.message}`); throw e; }

  const W = 320, H = 180;
  const buildWork = async withPost => {
    const host = await createHost({ gpu, width: W, height: H, fps: 24 });
    const cFilm = await createCanvasFilm({
      THREE: host.THREE, TSL: host.TSL, renderer: host.renderer, pipeline: host.pipeline,
      width: W, height: H, designHeight: 1080,
      baseDir: ROOT,
      fonts: [{ family: 'BM Brush C2D', manifest: 'routes/c-style/fonts/fonts.json' }],
      glyphs: '山高水长北冥',
    });
    const work = cFilm.work({
      dur: 2, fps: 24,
      draw(ctx, t) {
        // 宣纸底色
        ctx.fillStyle = '#efe8d8';
        ctx.fillRect(0, 0, W, H);
        // engine/paint/canvas.js 的离屏墨层复用 + multiply 叠墨
        const inkLayer = canvasFor('c2d-test-ink', W, H);
        const ig = inkLayer.getContext('2d');
        clearLayer(ig);
        ig.fillStyle = '#1b1916';
        ig.beginPath();
        ig.moveTo(20, H - 20);
        ig.quadraticCurveTo(110, 35 + t * 18, 210, H - 24);
        ig.lineTo(20, H - 20);
        ig.fill();
        blit(ctx, inkLayer, 'multiply');
        // 竖排毛笔题字与朱印
        ctx.fillStyle = '#1b1916';
        ctx.font = `${Math.round(96 * cFilm.K)}px "BM Brush C2D"`;
        ctx.fillText('北冥', W - 72, 54);
        ctx.fillStyle = 'rgb(176, 46, 34)';
        ctx.fillRect(W - 68, 72, 22, 22);
      },
      texts: () => [{ id: 'title', text: '北冥', box: [W - 72, 30, 40, 32], alpha: 1 }],
      post: withPost ? (t => ({ t, paper: { strength: 0.18 }, vignette: 0.25, grain: 0.12 })) : null,
    });
    return { host, work };
  };

  const rawRun = await buildWork(false);
  const postRun = await buildWork(true);
  try {
    const f0a = await rawRun.host.renderFrame(rawRun.work, 0);
    const f0b = await rawRun.host.renderFrame(rawRun.work, 0);
    const f12 = await rawRun.host.renderFrame(rawRun.work, 12);
    const f0Post = await postRun.host.renderFrame(postRun.work, 0);

    assert.deepEqual(Buffer.from(f0a), Buffer.from(f0b), '同帧重渲必须逐字节一致');
    assert.equal(Buffer.from(f0a).equals(Buffer.from(f12)), false, '帧时间推进后山峰形态应变化');
    assert.equal(Buffer.from(f0a).equals(Buffer.from(f0Post)), false, '开启 GPU 纸纹/暗角/颗粒后期后像素应有差异');

    const boxes = rawRun.work.texts(0);
    assert.equal(boxes.length, 1);
    assert.equal(boxes[0].text, '北冥');
  } finally {
    rawRun.work.dispose(); rawRun.host.dispose();
    postRun.work.dispose(); postRun.host.dispose();
  }
});

test('createCanvasFilm：每帧隔离 draw 的 2D 状态变更（漏 restore、裁剪与抛错不污染下一帧）', async t => {
  try { await (await import('../../engine/offscreen/canvas.mjs')).loadCanvas(); }
  catch (e) { if (String(e.code).startsWith('env.') || String(e.code).startsWith('ENV_')) return t.skip(`离屏 Canvas 不可用：${e.message}`); throw e; }

  const makeMockEnv = () => {
    const THREE = {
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
      texture: () => ({ load: () => ({ rgb: {} }) }),
      ivec2: () => ({}),
      vec4: () => ({}),
      screenCoordinate: { xy: {} },
      sRGBTransferEOTF: () => ({}),
    };
    const renderer = { toneMapping: 0 };
    const pipeline = () => ({ render() {} });
    return { THREE, TSL, renderer, pipeline };
  };

  const W = 16, H = 8;
  const pxAt = (ctx, x, y) => Array.from(ctx.getImageData(x, y, 1, 1).data);

  const env1 = makeMockEnv();
  const c1 = await createCanvasFilm({ ...env1, width: W, height: H });
  const w1 = c1.work({
    dur: 3 / 24, fps: 24,
    draw(ctx, _t, f) {
      if (f === 0) {
        ctx.fillStyle = '#ff0000';
        ctx.fillRect(0, 0, W, H);
        ctx.translate(6, 0);
        ctx.beginPath();
        ctx.rect(0, 0, 2, 2);
        ctx.clip();
        ctx.save();   // 刻意漏掉 restore()
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, 2, 2);
      } else if (f === 1) {
        ctx.fillStyle = '#00ff00';
        ctx.fillRect(2, 2, 1, 1);
      }
    },
  });
  w1.render(0);
  w1.render(1);
  assert.deepEqual(pxAt(c1.ctx, 0, 0), [0, 0, 0, 0], '上一帧遗留的裁剪与变换不得阻止清屏');
  assert.deepEqual(pxAt(c1.ctx, 6, 0), [0, 0, 0, 0], '上一帧绘制像素必须全部清净');
  assert.deepEqual(pxAt(c1.ctx, 2, 2), [0, 255, 0, 255], '下一帧应在默认变换、无裁剪状态下绘制');

  const envRef = makeMockEnv();
  const cRef = await createCanvasFilm({ ...envRef, width: W, height: H });
  const wRef = cRef.work({
    dur: 3 / 24, fps: 24,
    draw(ctx, _t, f) {
      if (f === 1) {
        ctx.fillStyle = '#00ff00';
        ctx.fillRect(2, 2, 1, 1);
      }
    },
  });
  wRef.render(1);
  assert.deepEqual(
    Array.from(c1.ctx.getImageData(0, 0, W, H).data),
    Array.from(cRef.ctx.getImageData(0, 0, W, H).data),
    '顺序渲染第 1 帧必须与直接跳帧渲染逐像素一致',
  );
  w1.dispose();
  wRef.dispose();

  const env2 = makeMockEnv();
  const c2 = await createCanvasFilm({ ...env2, width: W, height: H });
  const w2 = c2.work({
    dur: 2 / 24, fps: 24,
    draw(ctx, _t, f) {
      if (f === 0) {
        ctx.fillStyle = '#ff0000';
        ctx.fillRect(0, 0, W, H);
        ctx.beginPath();
        ctx.rect(0, 0, 2, 2);
        ctx.clip();
        ctx.save();
        throw new Error('simulated c2d draw failure');
      }
      ctx.fillStyle = '#0000ff';
      ctx.fillRect(4, 4, 1, 1);
    },
  });
  assert.throws(() => w2.render(0), /simulated c2d draw failure/);
  w2.render(1);
  assert.deepEqual(pxAt(c2.ctx, 0, 0), [0, 0, 0, 0], '抛错帧已绘制像素应在下一帧清净');
  assert.deepEqual(pxAt(c2.ctx, 4, 4), [0, 0, 255, 255], '抛错帧裁剪状态不得泄漏到下一帧');
  w2.dispose();
});
