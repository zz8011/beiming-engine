import { loadCanvasIso, registerCanvasFontsIso } from '../../../engine/offscreen/io.mjs';
import { drawHUD, drawTitle, HUD_T, setHUDTheme, setTitleLayout, textsAt } from '../src/hud.js';
import { TIMELINE } from '../src/timeline.js';

const fonts = [
  ...['300', '400', '500'].map(weight => ({ family: 'BM HUD Latin', src: `Barlow-${weight}.woff2`, weight })),
  { family: 'BM HUD SC', src: 'NotoSansSC-var.woff2', weight: '300 500' },
  { family: 'BM Title', src: 'MaShanZheng-400.woff2', weight: '400' },
];

export async function createHud({ W, H, K }, query = new globalThis.URLSearchParams(), shotC) {
  const { GlobalFonts } = await loadCanvasIso();
  await registerCanvasFontsIso(fonts, { baseDir: new globalThis.URL('../../../fonts/', import.meta.url) });
  const titleFonts = { check: spec => spec.includes('"BM Title"') && GlobalFonts.has('BM Title') };
  const hidden = !!query.get('nohud');
  const theme = query.get('theme') || 'neutral';
  const layout = { x: +(query.get('tx') || 0.088), y: +(query.get('ty') || 0.43) };
  const configure = () => {
    setHUDTheme(theme);
    setTitleLayout(layout);
    Object.assign(HUD_T, { titleA: [9, 9.27], titleB: [9.3, 9.6], subIn: 9.45, subFull: 9.72 });
  };
  const scale = point => ({ x: point.x * K, y: point.y * K });
  const pixels = state => K === 1 ? state : {
    ...state,
    eye: state.eye && { ...scale(state.eye), r: state.eye.r * K },
    nav: state.nav.map(scale),
  };
  return {
    draw(ctx, time, shot) {
      if (hidden || shot !== shotC) return false;
      configure();
      drawHUD(ctx, time, W, H, pixels(shot.hudState));
      const doc = globalThis.document;
      if (doc.fonts) return drawTitle(ctx, time, W, H);
      doc.fonts = titleFonts;
      try { drawTitle(ctx, time, W, H); }
      finally { delete doc.fonts; }
    },
    texts(time) {
      if (hidden || time < TIMELINE.C) return [];
      configure();
      const sample = Math.min(time, TIMELINE.end - 1e-6);
      return textsAt(sample, W, H, pixels(shotC.hudAt(sample)));
    },
  };
}
