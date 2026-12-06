import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CompInvariantError } from '../../core/comp/errors.mjs';
import { measureOverlayAnchorCenter as measureCenter, pageRgba8 } from '../../core/comp/overlay-pixels.mjs';
import { openRawVideoMux } from '../../core/comp/stream-mux.mjs';
import { deliver } from './deliver.mjs';
import { CompError, bad, parseFps, tools } from './stitch.mjs';
import { createFrameOverlay } from './x7-overlay.shot.js';

export const measureOverlayAnchorCenter = (pixels, options) => measureCenter(pixels, options, bad);

const ENTRY = fileURLToPath(new URL('./x7-overlay.shot.js', import.meta.url));
const PATTERN = 'overlay.%06d.png';

/** 按镜头局部帧号排列的 meta/0.1 → 直通 RGBA PNG 序列。outDir 是父目录已存在的新目录。 */
export async function renderAnchoredOverlayFrames({ meta, params, outDir, pageSource, timeoutMs }) {
  const { size, fps, film } = meta?.[0] ?? {};
  parseFps(fps);
  const frames = meta.length;
  const callouts = createFrameOverlay({ size, frames }, meta, params);
  if (typeof outDir !== 'string' || !outDir.trim() || outDir.includes('\0')) throw bad('overlay.outDir 必须是非空路径');
  const dir = resolve(outDir);
  if (existsSync(dir)) throw bad('overlay.outDir 必须是新目录');
  const rgba = Buffer.alloc(size[0] * size[1] * 4);
  const ffmpeg = tools().ffmpeg;
  const work = mkdtempSync(join(dirname(dir), '.beiming-x7-'));
  const workspace = join(work, 'page');
  let session;
  try {
    if (pageSource) {
      session = await pageSource.open({
        film, output: { size, fps, frames }, shot: {
          id: 'x7-overlay', in: 0, out: frames, source: 'three', host: 'page', mode: 'native-code',
          entry: basename(ENTRY), seed: 0, colorRef: 'display', params: { meta, overlay: params },
        },
      }, { lock: null, tier: 'final', filmDir: dirname(ENTRY), workspace });
    }
    // PERF-05：整段序列只起一条长驻 FFmpeg，帧字节直接流进 stdin，不再每帧 spawnSync 压一张 PNG。
    const mux = openRawVideoMux({
      ffmpeg, width: size[0], height: size[1], fps: parseFps(fps) && fps, pixFmt: 'rgba', timeoutMs,
      args: ['-threads:v', '1', '-c:v', 'png', '-start_number', '0', join(work, PATTERN)],
    });
    try {
      for (let f = 0; f < frames; f++) {
        if (session) {
          const { layers } = await session.render(f, {}, ['color']);
          pageRgba8(readFileSync(join(workspace, layers.color.file)), rgba, bad);
        } else {
          rgba.fill(0);
          callouts.object.draw(f, rgba);
        }
        await mux.write(rgba);
      }
      await mux.finish();
    } catch (e) {
      await mux.abort(e);
      if (e instanceof CompInvariantError) throw Object.assign(new CompError(e.code, e.message), { cause: e, detail: e.detail });
      throw e;
    }
    await session?.close();
    session = undefined;
    rmSync(workspace, { recursive: true, force: true });
    renameSync(work, dir);
    return { pattern: join(dir, PATTERN), kind: 'png', start: 0 };
  } finally {
    try { await session?.close(); } finally { rmSync(work, { recursive: true, force: true }); }
  }
}

/** 把透明序列挂到指定镜头，再按 film 的镜头表与硬切交给 deliver。其余参数沿用 deliver。 */
export function composeMixedFilm({ overlayShot, overlay, frames, ...opts }) {
  const { film } = opts;
  if (!(film?.shots?.length >= 2) || !film.shots.some((s) => s.id === overlayShot) || !frames?.[overlayShot] || !overlay) {
    throw bad('混用交付需要至少两镜头，并指定有底图和透明序列的 overlayShot');
  }
  if (!film.delivery?.web || !film.delivery.contact) throw bad('混用交付六件套需要开启 delivery.web 和 delivery.contact');
  return deliver({ ...opts, frames: { ...frames, [overlayShot]: { ...frames[overlayShot], overlay } } });
}
