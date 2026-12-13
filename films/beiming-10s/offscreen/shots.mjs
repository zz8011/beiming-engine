import { loadCanvasIso, readBytes, readJson, REPO_URL } from '../../../engine/offscreen/io.mjs';
import { drawBirds } from '../src/birds.js';
import { fitShadowTo } from '../src/shadow.js';
import { buildShotB } from '../src/shotB.js';
import { TIMELINE } from '../src/timeline.js';

async function buildCloseUp({ THREE, W, H, K }) {
  const { loadImage } = await loadCanvasIso();
  const dir = new globalThis.URL('assets/plates/', REPO_URL);
  const { plates } = await readJson('plates.json', dir);
  const sky = plates.find(plate => plate.name === 'shotB_sky');
  if (!sky?.file) throw new Error('底板清单缺少 shotB_sky');
  const bytes = await readBytes(sky.file, dir);
  const img = loadImage ? await loadImage(bytes) : await globalThis.createImageBitmap(new globalThis.Blob([bytes]));
  const shot = buildShotB({ W, H, K, img });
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
    update(time) {
      shot.update(time);
      for (const [source, texture] of layers) {
        const canvas = source.image;
        const pixels = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height);
        texture.image.data = new Uint8Array(pixels.data.buffer, pixels.data.byteOffset, pixels.data.byteLength);
        texture.needsUpdate = true;
      }
    },
  };
}

const defaultFactories = { B: buildCloseUp };
export const supportedShots = Object.freeze(Object.keys(defaultFactories));

function unavailable(THREE, id) {
  const fail = () => {
    throw Object.assign(new Error(`北冥镜头 ${id} 尚未迁移到离屏，请用 --renderer page`), {
      code: 'OFFSCREEN_SHOT_UNIMPLEMENTED', shotId: id,
    });
  };
  return { scene: new THREE.Scene(), camera: new THREE.Camera(), update: fail, look: fail, hudAt: fail };
}

export async function buildShots(context, factories = {}) {
  return Promise.all(['A', 'B', 'C'].map(async id => {
    const build = factories[id] ?? defaultFactories[id];
    const shot = build ? await build({ ...context, drawBirds, fitShadowTo }) : unavailable(context.THREE, id);
    return { id, at: TIMELINE[id], shot };
  }));
}
