import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as THREE from 'three/webgpu';
import * as TSL from 'three/tsl';
import { listRegisteredFonts, loadCanvas } from '../../engine/offscreen/canvas.mjs';
import { createHost } from '../../engine/offscreen/host.mjs';
import { loadGpu } from '../../engine/offscreen/load.mjs';
import { designFit, shotTable } from '../../engine/stage/film.js';
import { buildShots } from '../../films/beiming-10s/offscreen/shots.mjs';
import { loadFilm } from '../../tools/film/lib/spec.mjs';

const dir = new URL('../../films/beiming-10s/', import.meta.url);
const film = loadFilm(fileURLToPath(dir));
const { fps, dur, frameCount } = film;
const width = 480, height = 260;
const { DW, DH, K } = designFit({ width, height, designHeight: film.height });

async function initialize(context, gpu = false) {
  try {
    await loadCanvas();
    return gpu ? await createHost({ gpu: await loadGpu(), width, height, fps }) : true;
  } catch (error) {
    if (error.code !== 'env.offscreen-deps' && !(gpu && error.code === 'env.webgpu-unavailable')) throw error;
    context.skip(error.message);
    return null;
  }
}

test('全片 240 帧按原片切镜，A/C 的鲲形变、阴影和描边共用节点', async context => {
  if (!await initialize(context)) return;
  const shots = await buildShots({ THREE, TSL, W: DW, H: DH, K });
  const table = shotTable(shots, { fps, dur });
  assert.equal(table.total, 240);
  for (let frame = 0; frame < frameCount; frame++) {
    const time = frame / fps;
    const { entry, ctx } = table.at(time, frame);
    const expected = film.shots.find(shot => shot.in <= frame && frame < shot.out);
    assert.equal(entry.id, expected.id, `frame ${frame}`);
    assert.equal(ctx.localFrame, frame - expected.in);
    const { shot } = entry;
    shot.update(time, frame, ctx);
    assert.ok(shot.camera.position.toArray().every(Number.isFinite));
    const { outline } = shot.look(time, ctx);
    if (entry.id === 'B') assert.equal(outline, false);
    else assert.ok(outline.width > 0);
  }
  for (const { id, shot } of shots) {
    if (id === 'B') continue;
    const body = shot.scene.getObjectByName('kun-body');
    const kelp = shot.scene.getObjectByName('kun-kelp');
    for (const mesh of [body, kelp]) {
      assert.ok(mesh.material.isToonTslMaterial);
      assert.ok(mesh.material.positionNode?.isNode, `${id} ${mesh.name} 脊柱`);
      assert.equal(mesh.userData.outlineVertex, undefined);
      assert.equal(mesh.customDepthMaterial, undefined);
      assert.equal(mesh.material.isShaderMaterial, undefined);
    }
    assert.ok(kelp.material.toonPosInit?.isNode);
    assert.ok(kelp.material.castShadowPositionNode?.isNode);
    assert.equal(kelp.geometry.attributes.aKunAnchor.count, kelp.count);
    const light = shot.scene.getObjectsByProperty('isDirectionalLight', true).find(item => item.castShadow);
    assert.ok(light.shadow.filterNode);
    assert.equal(light.shadow.mapSize.width, id === 'A' ? 2048 : 4096);
  }
  assert.equal('window' in globalThis, false);
});

test('Dawn 正逆序跨镜逐像素零差，越界拒绝，HUD 和渲染资源释放', async context => {
  const host = await initialize(context, true);
  if (!host) return;
  const fonts = globalThis.document.fonts;
  const targets = new Set();
  const released = new Set();
  const bind = host.renderer.setRenderTarget.bind(host.renderer);
  host.renderer.setRenderTarget = (target, ...args) => {
    if (target?.depthTexture && !targets.has(target)) {
      targets.add(target);
      target.addEventListener('dispose', () => released.add(target));
    }
    return bind(target, ...args);
  };
  try {
    const work = await host.load(fileURLToPath(new URL('offscreen.mjs', dir)));
    for (const invalid of [-1, 240, 0.5, NaN, Infinity, '73', undefined]) {
      assert.throws(() => work.render(invalid), RangeError);
      assert.throws(() => work.texts(invalid), RangeError);
    }
    assert.deepEqual(work.texts(119), []);
    assert.ok(work.texts(139).some(line => line.id === 'hud-clock'));
    assert.deepEqual(work.texts(239).map(line => line.id), ['title', 'subtitle']);
    assert.equal(listRegisteredFonts().length, 5);
    const frames = [0, 40, 71, 72, 73, 119, 120, 139, 175, 200, 239];
    const first = new Map();
    for (const frame of frames) {
      const pixels = Buffer.from(await host.renderFrame(work, frame));
      assert.equal(pixels.length, width * height * 4);
      assert.equal(globalThis.document.fonts, fonts);
      assert.equal('window' in globalThis, false);
      first.set(frame, pixels);
    }
    for (const { in: start, out: end } of film.shots) {
      assert.ok(!first.get(start).equals(first.get(end - 1)), `镜头 ${start} 不能冻结`);
    }
    for (const frame of frames.toReversed()) {
      assert.ok(first.get(frame).equals(await host.renderFrame(work, frame)), `frame ${frame}`);
    }
    assert.ok([...targets].some(target => target.samples === 4 && target.width === width));
    assert.ok([...targets].some(target => target.samples === 0 && target.width === 2 * width && target.height === 2 * height));
  } finally {
    await host.dispose();
  }
  assert.equal(released.size, targets.size);
  assert.equal(globalThis.document.fonts, fonts);
  assert.equal('window' in globalThis, false);
});
