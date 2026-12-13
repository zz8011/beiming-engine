import { createFilm } from '../../engine/offscreen/film.mjs';
import { readJson, REPO_URL } from '../../engine/offscreen/io.mjs';
import { loadPaperAsync } from '../../engine/offscreen/paper.mjs';
import { createLook } from '../../engine/offscreen/tsl/look.js';
import { loadStyle } from '../../engine/style/index.js';
import { LOOK_DEFAULTS } from './src/look.js';
import { TIMELINE } from './src/timeline.js';
import { createHud } from './offscreen/hud.mjs';
import { webglSamples } from './offscreen/msaa.mjs';
import { buildShots, supportedShots } from './offscreen/shots.mjs';

export { supportedShots };

export async function build(host) {
  const { THREE, TSL, width, height, fps, query } = host;
  const { output, style } = await readJson(new globalThis.URL('./film.json', import.meta.url));
  if (fps !== output.fps) throw new Error(`北冥离屏帧率须与原片一致，请用 --fps ${output.fps}`);
  const { lookDefaults } = await loadStyle(style);
  const film = await createFilm({ ...host, designHeight: output.height });
  const shots = await buildShots({ THREE, TSL, W: film.DW, H: film.DH, K: film.K, query });
  const hud = await createHud(film, query, shots.find(entry => entry.id === 'C').shot);
  const paper = await loadPaperAsync(THREE, lookDefaults.paper.asset, REPO_URL);
  const msaa = 4;
  const samples = webglSamples(host, shots, msaa);
  const look = createLook({ THREE, TSL, renderer: samples.renderer }, {
    width, height, fps, ss: 2, msaa, defaults: LOOK_DEFAULTS, paper,
    refHeight: lookDefaults.refHeight, fogColor: lookDefaults.fogColor,
  });
  const work = film.work({ dur: TIMELINE.end, fps, shots, look, ...hud });
  function checkFrame(frame) {
    if (!Number.isInteger(frame) || frame < 0 || frame >= output.frameCount) {
      throw new RangeError(`北冥离屏帧号须为 0 到 ${output.frameCount - 1} 的整数，收到 ${frame}`);
    }
  }
  return {
    ...work,
    supportedShots,
    render(frame) {
      checkFrame(frame);
      return work.render(frame);
    },
    texts(frame) {
      checkFrame(frame);
      return work.texts(frame);
    },
    dispose() {
      work.dispose();
      samples.dispose();
      for (const { shot } of shots) shot.scene.traverse(object => {
        if (object.isInstancedMesh) object.dispose();
      });
      paper.tex.dispose();
    },
  };
}
