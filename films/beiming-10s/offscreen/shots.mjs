import { loadCanvasIso, readBytes, readJson, REPO_URL } from '../../../engine/offscreen/io.mjs';
import { createPlates } from '../../../engine/offscreen/tsl/plates.js';
import { useR170Shadow } from '../../../engine/offscreen/tsl/toon.js';
import { drawBirds } from '../src/birds.js';
import { fitShadowTo } from '../src/shadow.js';
import { buildShotA } from '../src/shotA.js';
import { buildShotB } from '../src/shotB.js';
import { buildShotC } from '../src/shotC.js';
import { TIMELINE } from '../src/timeline.js';
import { waterMaterial } from './ferry.mjs';
import { createToonAdapter } from './kun.mjs';
import { rasterCache } from './rasters.mjs';

const backgrounds = [
  'sky_dawn', 'sky_tall', 'clouds_back', 'clouds_front_a', 'clouds_front_b',
  'skyline_pudong', 'skyline_pudong_reflect', 'skyline_bund', 'river', 'mist_low',
];

async function buildCloseUp({ W, H, K }) {
  const { loadImage, createCanvas } = await loadCanvasIso();
  const dir = new globalThis.URL('assets/plates/', REPO_URL);
  const { plates } = await readJson('plates.json', dir);
  const sky = plates.find(plate => plate.name === 'shotB_sky');
  if (!sky?.file) throw new Error('底板清单缺少 shotB_sky');
  const bytes = await readBytes(sky.file, dir);
  const img = loadImage ? await loadImage(bytes) : await globalThis.createImageBitmap(new globalThis.Blob([bytes]));
  const shot = buildShotB({ W, H, K, img });
  bakeSky(shot.scene.children[0].material.map.image.getContext('2d'), img, K, createCanvas);
  return shot;
}

function bakeSky(ctx, img, scale, createCanvas) {
  const draw = ctx.drawImage.bind(ctx);
  let skyPlate;
  ctx.drawImage = (image, ...rect) => {
    if (image !== img || rect.length !== 4 || !ctx.filter.startsWith('blur(')) return draw(image, ...rect);
    const radius = Number.parseFloat(ctx.filter.slice(5));
    if (!(radius >= 1)) return draw(image, ...rect);
    const [left, top, width, height] = rect;
    const pad = Math.ceil(4 * radius);
    if (!skyPlate) {
      skyPlate = createCanvas(Math.ceil(width * scale) + 2 * pad, Math.ceil(height * scale) + 2 * pad);
      const skyCtx = skyPlate.getContext('2d');
      skyCtx.filter = ctx.filter;
      skyCtx.drawImage(img, pad, pad, width * scale, height * scale);
    }
    ctx.filter = 'none';
    draw(skyPlate, left - pad / scale, top - pad / scale, skyPlate.width / scale, skyPlate.height / scale);
  };
}

function canvasLayers(THREE, shot, closeUp = false) {
  const cache = closeUp && rasterCache(160 * 1024 ** 2);
  const layers = new Map();
  shot.scene.traverse(({ material }) => {
    const source = material?.map;
    if (!source?.isCanvasTexture) return;
    if (!layers.has(source)) {
      const canvas = source.image;
      const texture = new THREE.DataTexture(null, canvas.width, canvas.height);
      texture.colorSpace = source.colorSpace;
      texture.flipY = source.flipY;
      texture.minFilter = texture.magFilter = THREE.LinearFilter;
      if (cache && !layers.size) texture.addEventListener('dispose', () => cache.clear());
      layers.set(source, { texture, version: -1 });
    }
    material.map = layers.get(source).texture;
  });
  let previous;
  return {
    ...shot,
    update(time, ...args) {
      if (closeUp && previous === time) return;
      const saved = cache && cache.get(time);
      if (!saved) shot.update(time, ...args);
      let index = 0;
      for (const [source, layer] of layers) {
        const { texture } = layer;
        if (saved) texture.image.data = saved[index++];
        else {
          if (layer.version === source.version) continue;
          const canvas = source.image;
          const { data } = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height);
          texture.image.data = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
          layer.version = source.version;
        }
        texture.needsUpdate = true;
      }
      if (cache && !saved) cache.set(time, Array.from(layers.values(), layer => layer.texture.image.data));
      previous = time;
    },
  };
}

function adaptScene(context, shot, plates) {
  const adaptToon = createToonAdapter(context);
  shot.scene.traverse(object => {
    if (object.isDirectionalLight) useR170Shadow(context.TSL, object);
    const source = object.material;
    if (source?.userData.toon) adaptToon(object);
    if (!source?.isShaderMaterial) return;
    const controls = source.uniforms;
    if (controls.rect) {
      object.material = plates.cropPlate(controls.map.value, controls.rect.value.toArray(), {
        opacity: controls.opacity.value, soft: controls.soft.value, flip: controls.flip.value, tint: controls.tint.value.toArray(),
      }).material;
    } else if (controls.squash) {
      object.material = plates.glowSprite(controls.color.value, {
        amt: controls.amt.value, core: controls.core.value, squash: controls.squash.value,
      }).material;
    } else {
      object.material = waterMaterial(context, source);
    }
    source.dispose();
  });
  return canvasLayers(context.THREE, shot);
}

const defaultFactories = { A: buildShotA, B: buildCloseUp, C: buildShotC };
export const supportedShots = Object.freeze(Object.keys(defaultFactories));

export async function buildShots(context, factories = {}) {
  const plates = await createPlates(context);
  const { tex } = factories.A && factories.C ? {} : await plates.loadPlatesAsync(backgrounds, { base: REPO_URL });
  return Promise.all(supportedShots.map(async id => {
    const options = { ...context, q: context.query, tex, drawBirds, fitShadowTo };
    if (factories[id]) return { id, at: TIMELINE[id], shot: await factories[id](options) };
    const original = await defaultFactories[id](options);
    const shot = id === 'B' ? canvasLayers(context.THREE, original, true) : adaptScene(context, original, plates);
    return { id, at: TIMELINE[id], shot };
  }));
}
