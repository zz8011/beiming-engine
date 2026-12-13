import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as THREE from 'three/webgpu';
import * as TSL from 'three/tsl';
import { loadFilm, resolveRenderer } from '../../tools/film/lib/spec.mjs';
import { clearRegisteredFonts, listRegisteredFonts, loadCanvas } from '../../engine/offscreen/canvas.mjs';
import { createHost } from '../../core/backends/webgpu/host.mjs';
import { IS_NODE } from '../../engine/offscreen/io.mjs';
import { loadGpu } from '../../engine/offscreen/load.mjs';
import { designFit, shotTable } from '../../engine/stage/film.js';
import { build, supportedShots } from '../../films/beiming-10s/offscreen.mjs';
import { createHud } from '../../films/beiming-10s/offscreen/hud.mjs';
import { buildShots } from '../../films/beiming-10s/offscreen/shots.mjs';
import { buildShotB } from '../../films/beiming-10s/src/shotB.js';
import { TIMELINE } from '../../films/beiming-10s/src/timeline.js';

const dir = fileURLToPath(new URL('../../films/beiming-10s/', import.meta.url));
const film = loadFilm(dir);
const { fps, dur } = film;
const width = 480, height = 260;
const { K, DW, DH } = designFit({ width, height, designHeight: film.height });
const dimensions = { W: DW, H: DH, K };
const makeShots = factories => buildShots({ ...dimensions, THREE, TSL }, factories);
const checkNode = () => {
  assert.equal(IS_NODE, true);
  assert.equal('window' in globalThis, false);
};

async function canvasOrSkip(context) {
  try { return await loadCanvas(); }
  catch (error) {
    if (error.code !== 'env.offscreen-deps') throw error;
    context.skip(error.message);
    return null;
  }
}

test('冻结原片源码与默认页面渲染器，显式离屏拒绝错拍', async () => {
  const source = join(dir, 'src');
  const hash = createHash('sha256');
  for (const file of readdirSync(source).sort()) {
    hash.update(`${file}\0`).update(readFileSync(join(source, file), 'utf8').replaceAll('\r\n', '\n')).update('\0');
  }
  assert.equal(hash.digest('hex'), 'def758d9f915b138079a80ba65ef6c590a7e0aef7411707f50034180b81582d1');
  assert.equal(resolveRenderer(film), 'page');
  assert.equal(resolveRenderer(film, 'offscreen'), 'offscreen');
  await assert.rejects(build({ fps: 30 }), /--fps 24/);
  checkNode();
});

test('五份 WOFF2 注册实际字族与字重，HUD、片名与字幕按原片时间绘制', async context => {
  const canvas = await canvasOrSkip(context);
  if (!canvas) return;
  clearRegisteredFonts();
  const { createCanvas, GlobalFonts } = canvas;
  const view = { W: 960, H: 520, K: 0.5 };
  const state = { eye: { x: 800, y: 400, r: 90 }, nav: [{ x: 900, y: 800 }, { x: 1100, y: 300 }] };
  const shot = { hudState: state, hudAt: () => state };
  const hud = await createHud(view, new URLSearchParams(), shot);
  const ctx = createCanvas(view.W, view.H).getContext('2d');
  assert.deepEqual(listRegisteredFonts().map(({ file, family, weight }) => [basename(file), family, weight]), [
    ['Barlow-300.woff2', 'BM HUD Latin', '300'],
    ['Barlow-400.woff2', 'BM HUD Latin', '400'],
    ['Barlow-500.woff2', 'BM HUD Latin', '500'],
    ['NotoSansSC-var.woff2', 'BM HUD SC', '300 500'],
    ['MaShanZheng-400.woff2', 'BM Title', '400'],
  ]);
  for (const { family } of listRegisteredFonts()) assert.ok(GlobalFonts.has(family), family);
  const latin = GlobalFonts.families.find(font => font.family === 'BM HUD Latin');
  assert.deepEqual(latin.styles.map(style => style.weight).sort(), [300, 400, 500]);
  assert.deepEqual(hud.texts(119 / fps), []);
  assert.equal(hud.draw(ctx, 4, {}), false);
  const lines = hud.texts(5.7);
  assert.deepEqual(lines.map(line => line.id), ['hud-recog', 'hud-clock', 'hud-remind']);
  assert.equal((lines[0].x0 + lines[0].x1) / 2, 400);
  assert.ok(hud.texts(8).some(line => line.id === 'hud-nav'));
  assert.deepEqual(hud.texts(9.5).map(line => line.id), ['title', 'subtitle']);
  const before = globalThis.document.fonts;
  for (const time of [5.7, 8, 9.8]) {
    ctx.clearRect(0, 0, view.W, view.H);
    hud.draw(ctx, time, shot);
    for (const { id, x0, y0, x1, y1 } of hud.texts(time)) {
      const { data } = ctx.getImageData(x0, y0, x1 - x0, y1 - y0);
      assert.ok(data.some((value, index) => index % 4 === 3 && value > 100), id);
    }
    assert.equal(globalThis.document.fonts, before);
  }
  const hidden = await createHud(view, new URLSearchParams('nohud=1'), shot);
  assert.deepEqual(hidden.texts(9.8), []);
  assert.equal(hidden.draw(ctx, 9.8, shot), false);
  assert.equal(listRegisteredFonts().length, 5);
  checkNode();
});

test('字幕淡入后仍在移动，HUD 缓存正逆序渲染第 234、239 帧逐字节一致', async context => {
  const canvas = await canvasOrSkip(context);
  if (!canvas) return;
  const view = { W: 854, H: 480, K: 480 / film.height };
  const shot = { hudState: { nav: [] } };
  async function render(frames) {
    const { draw, overlayCache } = await createHud(view, undefined, shot);
    const ctx = canvas.createCanvas(view.W, view.H).getContext('2d');
    return frames.map(frame => {
      const time = frame / fps;
      const cached = overlayCache?.get(time);
      if (cached) return cached;
      ctx.clearRect(0, 0, view.W, view.H);
      draw(ctx, time, shot);
      const pixels = Buffer.from(ctx.getImageData(0, 0, view.W, view.H).data);
      overlayCache?.set(time, pixels);
      return pixels;
    });
  }
  const [early, late] = await render([234, 239]);
  const [lateFirst, earlySecond] = await render([239, 234]);
  assert.ok(!early.equals(late), '480p 下字幕基线在两帧间跨过像素取整边界');
  assert.ok(early.equals(earlySecond), '第 234 帧受渲染顺序影响');
  assert.ok(late.equals(lateFirst), '第 239 帧受渲染顺序影响');
});

test('镜头表逐帧匹配原片，每次切镜重置局部帧号', async context => {
  if (!await canvasOrSkip(context)) return;
  assert.deepEqual(supportedShots, ['A', 'B', 'C']);
  const table = shotTable(await makeShots(), { fps, dur: TIMELINE.end });
  assert.equal(table.total, film.frameCount);
  for (const shot of film.shots) {
    for (let frame = shot.in; frame < shot.out; frame++) {
      const { entry, ctx } = table.at(frame / fps, frame);
      assert.equal(entry.id, shot.id);
      assert.equal(ctx.localFrame, frame - shot.in);
    }
  }
  checkNode();
});

test('镜头工厂可接入原片 A 的鸽群和鲲的阴影适配', async context => {
  const canvas = await canvasOrSkip(context);
  if (!canvas) return;
  const { createCanvas } = canvas;
  const ctx = createCanvas(width, height).getContext('2d');
  const key = new THREE.DirectionalLight();
  const shots = await makeShots({
    A({ drawBirds }) {
      assert.equal(drawBirds(ctx, 0, width, height), 0);
      assert.ok(drawBirds(ctx, 40 / fps, width, height) > 0);
      return { scene: new THREE.Scene() };
    },
    C({ fitShadowTo }) {
      fitShadowTo(key, new THREE.Group(), { size: 4096 });
      return { scene: new THREE.Scene() };
    },
  });
  assert.equal(key.castShadow, true);
  assert.equal(key.shadow.mapSize.width, 4096);
  assert.equal(shots[1].shot.camera.fov, 30);
  checkNode();
});

test('原片 B 的构图、底板裁切、光尘和人物与离屏上传逐字节一致，共用人物深度遮罩', async context => {
  const canvas = await canvasOrSkip(context);
  if (!canvas) return;
  const { loadImage } = canvas;
  const img = await loadImage(join(dir, '../../assets/plates/shotB_sky.png'));
  const original = buildShotB({ ...dimensions, img });
  const [{ shot }] = (await makeShots({ A: () => ({}), C: () => ({}) })).filter(entry => entry.id === 'B');
  const [background, figure] = shot.scene.children;
  const [mask, color] = figure.children;
  assert.equal(mask.material.map, color.material.map);
  assert.equal(mask.material.alphaTest, 0.5);
  assert.equal(mask.material.depthWrite, true);
  assert.equal(mask.material.colorWrite, false);
  assert.equal(figure.position.z, original.scene.children[1].position.z);
  for (const frame of [73, 96]) {
    const time = frame / fps;
    original.update(time);
    shot.update(time);
    assert.deepEqual(shot.look(time), original.look(time));
    for (const [actual, reference] of [[background, original.scene.children[0]], [color, original.scene.children[1].children[1]]]) {
      const texture = actual.material.map;
      const canvas = reference.material.map.image;
      const pixels = canvas.getContext('2d').getImageData(0, 0, width, height).data;
      assert.equal(texture.colorSpace, THREE.SRGBColorSpace);
      assert.equal(texture.flipY, true);
      assert.ok(Buffer.from(pixels).equals(texture.image.data), `frame ${frame}, order ${actual.renderOrder}`);
    }
  }
  checkNode();
});

test('B 的预模糊底板保留推镜和光尘，同帧不重传，相邻帧人物随镜头移动', async context => {
  const canvas = await canvasOrSkip(context);
  if (!canvas) return;
  const view = { ...dimensions, K: 0.5 };
  const img = await canvas.loadImage(join(dir, '../../assets/plates/shotB_sky.png'));
  const original = buildShotB({ ...view, img });
  const shots = await buildShots({ ...view, THREE, TSL }, { A: () => ({}), C: () => ({}) });
  const { shot } = shots.find(entry => entry.id === 'B');
  const [sky, figure] = shot.scene.children;
  const layers = [sky.material.map, figure.children[0].material.map];
  const render = frame => {
    shot.update(frame / fps);
    return layers.map(texture => texture.image.data);
  };
  const first = render(72);
  const versions = layers.map(texture => texture.version);
  const repeat = render(72);
  assert.deepEqual(layers.map(texture => texture.version), versions);
  for (const [index, pixels] of first.entries()) assert.equal(repeat[index], pixels);
  const next = render(73);
  for (const [index, pixels] of first.entries()) assert.ok(!Buffer.from(next[index]).equals(pixels));
  original.update(73 / fps);
  const background = original.scene.children[0].material.map.image;
  const { data } = background.getContext('2d').getImageData(0, 0, background.width, background.height);
  let different = 0;
  for (let index = 0; index < data.length; index++) {
    if (Math.abs(data[index] - next[0][index]) > 5) different++;
  }
  assert.ok(different <= background.width * background.height * 0.001, `底板超差通道 ${different}`);
  const reverse = render(72);
  for (const [index, pixels] of first.entries()) assert.ok(Buffer.from(reverse[index]).equals(pixels));
  checkNode();
});

test('Dawn 实渲镜头 B 首、中、尾及门禁帧，逆序复渲 RGBA 零差', async context => {
  if (!await canvasOrSkip(context)) return;
  let host;
  try {
    host = await createHost({ gpu: await loadGpu(), width, height, fps });
  } catch (error) {
    if (['env.offscreen-deps', 'env.webgpu-unavailable', 'ENV_BACKEND_UNAVAILABLE'].includes(error.code)) return context.skip(error.message);
    throw error;
  }
  try {
    const work = await host.load(join(dir, 'offscreen.mjs'));
    assert.equal(work.dur, dur);
    assert.deepEqual(work.supportedShots, ['A', 'B', 'C']);
    const frames = [72, 73, 96, 119];
    const first = new Map();
    for (const frame of frames) {
      assert.deepEqual(work.texts(frame), []);
      const pixels = Buffer.from(await host.renderFrame(work, frame));
      assert.equal(pixels.length, width * height * 4);
      const red = (across, down) => pixels[4 * (Math.floor(down * height) * width + Math.floor(across * width))];
      assert.ok(red(0.3, 0.4) < 120 && red(0.85, 0.7) > 180, `frame ${frame} 人物与破晓天空`);
      for (const other of first.values()) assert.ok(!pixels.equals(other), `frame ${frame} 动画不能冻结`);
      first.set(frame, pixels);
    }
    for (const frame of frames.toReversed()) {
      assert.ok(first.get(frame).equals(await host.renderFrame(work, frame)), `frame ${frame} 逐像素零差`);
    }
    checkNode();
  } finally {
    await host.dispose();
  }
});
