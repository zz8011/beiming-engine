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

const backgrounds = [
  'sky_dawn', 'sky_tall', 'clouds_back', 'clouds_front_a', 'clouds_front_b',
  'skyline_pudong', 'skyline_pudong_reflect', 'skyline_bund', 'river', 'mist_low',
];

async function buildCloseUp({ W, H, K }) {
  const { loadImage } = await loadCanvasIso();
  const dir = new globalThis.URL('assets/plates/', REPO_URL);
  const { plates } = await readJson('plates.json', dir);
  const sky = plates.find(plate => plate.name === 'shotB_sky');
  if (!sky?.file) throw new Error('底板清单缺少 shotB_sky');
  const bytes = await readBytes(sky.file, dir);
  const img = loadImage ? await loadImage(bytes) : await globalThis.createImageBitmap(new globalThis.Blob([bytes]));
  return buildShotB({ W, H, K, img });
}

function canvasLayers(THREE, shot) {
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
      layers.set(source, texture);
    }
    material.map = layers.get(source);
  });
  return {
    ...shot,
    update(...args) {
      shot.update(...args);
      for (const [source, texture] of layers) {
        const canvas = source.image;
        const pixels = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height);
        texture.image.data = new Uint8Array(pixels.data.buffer, pixels.data.byteOffset, pixels.data.byteLength);
        texture.needsUpdate = true;
      }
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
    const shot = id === 'B' ? canvasLayers(context.THREE, original) : adaptScene(context, original, plates);
    return { id, at: TIMELINE[id], shot };
  }));
}
