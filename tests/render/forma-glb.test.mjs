// asset.forma 的端到端集成测试：不是「能导出 GLB」就算完，而是
// 几何真的进了 beiming 的真实渲染管线并出得来帧。
//
// 链路（全真实，没有替身）：
//   Forma-Pipe 源码
//     -> asset.forma（WASM 通道）出 GLB 字节
//     -> 落进一个临时的 film 目录（页面能按相对 URL 取到）
//     -> engine/render/page.mjs（真 Chromium + 真 WebGL2）加载并渲染
//     -> 截图为 PNG，比对像素证明几何确实画出来了
//
// 这条测试要盖住的是「接得上」这件事，不是几何精度（那由 forma 自己的 271 个 Rust 测试管）。
//
// 没有 Playwright 浏览器的机器上整条跳过；有浏览器时起不来就是失败，不当成跳过。
// 放在 tests/render 而不是卡目录：它要同时用渲染器（engine/）与卡（beiming/），架构守卫不许 beiming/ 引用目录外的模块。
//
//   node --test tests/render/forma-glb.test.mjs
//
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';

import { exportBytes, evaluate } from '../../beiming/cards/asset/forma/index.mjs';
import { openFilm, closeServer } from '../../engine/render/page.mjs';
import { browserOk } from '../ci/browser.mjs';

/** 一段会明显改变屏幕上像素的几何：大尺寸、居中，保证渲染出来有可见轮廓。 */
const PART = `
slab = box(2, 2, 0.3)
  | mat("steel", color=(0.85, 0.72, 0.35), metallic=0.2, roughness=0.5)
  | cut(cyl(0.45, 1.0))
`;

/** 临时片子的最小页面：只做「把 GLB 装进场景并画出来」，不碰 film.json 的契约。 */
const PAGE_HTML = `<!doctype html>
<meta charset="utf-8">
<style>html,body{margin:0;background:#101014}canvas{display:block}</style>
<canvas id="c"></canvas>
<script type="importmap">{"imports":{"three":"/node_modules/three/build/three.module.js"}}</script>
<script type="module">
import * as THREE from 'three';
import { GLTFLoader } from '/node_modules/three/examples/jsm/loaders/GLTFLoader.js';

const W = 320, H = 240;
const canvas = document.getElementById('c');
canvas.width = W; canvas.height = H;
const renderer = new THREE.WebGLRenderer({ canvas, antialias: false, preserveDrawingBuffer: true });
renderer.setPixelRatio(1);
renderer.setSize(W, H, false);
renderer.setClearColor(0x101014, 1);

const scene = new THREE.Scene();
scene.add(new THREE.AmbientLight(0xffffff, 1.2));
const key = new THREE.DirectionalLight(0xffffff, 2.0);
key.position.set(2, 2, 3);
scene.add(key);

const camera = new THREE.PerspectiveCamera(45, W / H, 0.01, 100);
// 从斜上方看：能同时看到顶面与侧面，几何不成立时画面会是一片纯色
camera.position.set(2.4, 2.0, 2.6);
camera.lookAt(0, 0, 0);

let loaded = false, partCount = 0;
const loader = new GLTFLoader();
loader.load('part.glb', (gltf) => {
  const root = gltf.scene;
  let meshes = 0;
  root.traverse((o) => { if (o.isMesh) meshes++; });
  partCount = meshes;
  scene.add(root);
  loaded = true;
  window.__LOADED = true;
}, undefined, (err) => { window.__LOAD_ERR = String(err?.message ?? err); });

window.render = () => { renderer.render(scene, camera); };
window.__stats = () => ({ loaded, meshes: partCount, err: window.__LOAD_ERR ?? null });

// 给 page.mjs 的契约补最小面：DUR / FPS / TEXTS / READY
// （__RENDER 由 page.mjs 用 addInitScript 注入，页面不要自己写，它是只读的）
window.DUR = 1; window.FPS = 24;
window.TEXTS = () => [];
window.READY = true;
</script>
`;

let work;

before(() => {
  if (!browserOk) return;
  // openFilm 要求影片目录在仓库内（页面要靠仓库根的 node_modules 与引擎路径），
  // 所以临时片子建在 films/ 下，用完 after() 删掉。
  const filmsRoot = join(dirname(fileURLToPath(import.meta.url)), '../../films');
  work = mkdtempSync(join(filmsRoot, 'forma-e2e-'));
});

after(async () => {
  if (work) rmSync(work, { recursive: true, force: true });
  // 静态服务器是 page.mjs 的模块级单例，不在 film.close() 里；不关的话进程退不出去
  await closeServer().catch(() => {});
});

test('forma 出的 GLB 能进真实渲染管线并画出可见帧', { skip: browserOk ? false : '没有 Playwright 浏览器（npm run setup）' }, async () => {

  // 一、几何先出得来（这条不过就没必要开浏览器）
  const obs = await evaluate(PART);
  assert.match(obs.text, /WT=ok/, '几何应水密');
  const glb = await exportBytes(PART, 'glb');
  assert.ok(glb.length > 1000, `GLB 应有实质内容（实得 ${glb.length}）`);

  // 二、摆出一个最小片子：页面 + GLB + 一份能装的 film.json
  mkdirSync(join(work, 'out'), { recursive: true });
  writeFileSync(join(work, 'part.glb'), glb);
  writeFileSync(join(work, 'index.html'), PAGE_HTML);
  writeFileSync(join(work, 'film.json'), JSON.stringify({
    format: 'film/2', id: 'forma-e2e', title: 'forma 集成', version: 1,
    output: { fps: 24, frames: 24, size: [320, 240] },
    style: { view: { scene: 'agx-mhc' } },
    shots: [{ id: 's01', in: 0, out: 23, colorRef: 'scene' }],
    events: [],
  }, null, 2));

  // 三、开真浏览器：起 Chromium 与 WebGL2（有浏览器却起不来算失败）
  const film = await openFilm(work, { w: 320, h: 240, query: '' });

  try {
    // 四、等几何装进场景（最多 10 秒），拿不到就当失败而不是跳过
    let stats = null;
    for (let i = 0; i < 100; i++) {
      stats = await film.page.evaluate(() => window.__stats?.() ?? null);
      if (stats?.loaded || stats?.err) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(stats, '页面应能交出 __stats');
    assert.equal(stats.err, null, `GLB 装载不该报错：${stats.err}`);
    assert.equal(stats.loaded, true, 'GLB 应装载成功');
    assert.ok(stats.meshes >= 1, `场景里应至少有 1 个网格，实得 ${stats.meshes}`);

    // 五、渲染一帧并截图：像素必须不是纯背景色，证明几何真的画出来了
    await film.page.evaluate(() => window.render());
    const shot = await film.page.screenshot({ type: 'png' });
    assert.ok(shot.length > 1000, `截图应有实质内容（实得 ${shot.length} 字节）`);

    const variety = await film.page.evaluate(() => {
      const gl = document.getElementById('c').getContext('webgl2');
      const px = new Uint8Array(320 * 240 * 4);
      gl.readPixels(0, 0, 320, 240, gl.RGBA, gl.UNSIGNED_BYTE, px);
      const seen = new Set();
      for (let i = 0; i < px.length; i += 4) seen.add(`${px[i]},${px[i + 1]},${px[i + 2]}`);
      return seen.size;
    });
    // 纯背景只有 1 种颜色；几何有明暗与轮廓，颜色种类必然多得多
    assert.ok(variety > 20, `画面应有明暗层次，实得 ${variety} 种颜色（纯背景是 1 种）`);
  } finally {
    await film.close();
  }
});
