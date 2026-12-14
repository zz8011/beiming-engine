#!/usr/bin/env node
// 北冥引擎 · 纯 Canvas 2D 作品的 CPU 直通出片入口。
import { stat } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseFrameRange, parseSize } from '../engine/offscreen/args.mjs';
import { loadCanvas } from '../engine/offscreen/canvas.mjs';
import { createDirectCanvasFilm, renderCanvasDirect, withStrictFontConstruction } from '../engine/offscreen/c2d-direct.mjs';
import { CliError, defineCommand, isMain, runCli, usageError } from '../core/foundation/cli.mjs';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const PRESETS = ['ultrafast', 'superfast', 'veryfast', 'faster', 'fast', 'medium', 'slow', 'slower', 'veryslow', 'placebo'];

function relativeOutput(file) {
  const rel = relative(ROOT, file);
  if (isAbsolute(rel) || rel === '..' || rel.startsWith(`..${sep}`)) return null;
  return rel.split(sep).join('/');
}

export const command = defineCommand({
  name: 'c2d-direct-render',
  summary: '用 CPU Canvas 2D 逐帧直通 FFmpeg',
  usage: ['node tools/c2d-direct-render.mjs <作品.mjs> --out <文件.mp4> [选项]'],
  positionals: [{ name: 'work', label: '<作品.mjs>', required: true }],
  options: {
    out: { type: 'string', arg: '<文件.mp4>', describe: '输出 MP4 路径' },
    frames: { type: 'string', arg: '<a:b>', describe: '帧区间，含 a、不含 b，默认按作品 dur 渲染整片' },
    size: { type: 'string', default: '1920x1080', describe: '画幅 WxH' },
    fps: { type: 'number', min: 0.001, default: 24, describe: '输出帧率' },
    crf: { type: 'integer', min: 0, max: 51, default: 14, describe: 'x264 恒定码率因子' },
    preset: { type: 'string', choices: PRESETS, default: 'medium', describe: 'x264 编码预设' },
    'strict-fonts': { type: 'boolean', describe: '启用 WOFF2 字形硬门禁（默认开启）' },
    'no-strict-fonts': { type: 'boolean', describe: '关闭 WOFF2 字形硬门禁' },
    timescale: { type: 'integer', min: 1, max: 2147483647, describe: 'MP4 视频轨时间基' },
    gop: { type: 'integer', min: 1, max: 2147483647, describe: '关键帧间隔' },
  },
  async run(ctx) {
    const { opts } = ctx;
    if (!opts.out || !/\.mp4$/i.test(opts.out)) throw usageError('bad-value', '请用 --out 指定 MP4 输出文件', '例如 --out out/video.mp4');
    if (opts['strict-fonts'] && opts['no-strict-fonts']) throw usageError('bad-value', '--strict-fonts 与 --no-strict-fonts 只能选一个');
    const [width, height] = parseSize(opts.size);
    const frames = opts.frames == null ? null : parseFrameRange(opts.frames);
    const file = resolve(ctx.args.work);
    const out = resolve(opts.out);
    const strictFonts = !opts['no-strict-fonts'];
    const { fps, crf, preset, timescale, gop } = opts;
    if (!(await stat(file).catch(() => null))?.isFile()) throw usageError('work-not-found', '找不到作品模块文件', '请检查 <作品.mjs> 的路径');

    const cancel = new AbortController();
    let work;
    const render = async () => {
      await withStrictFontConstruction(strictFonts, async () => {
        const { GlobalFonts } = await loadCanvas();
        // 独立 CLI 进程在加载作品前清空 Skia 自动载入的系统字体。
        if (strictFonts && isMain(import.meta.url)) GlobalFonts.removeAll();
        const mod = await import(pathToFileURL(file).href);
        const query = new URLSearchParams();
        if (typeof mod.buildDirect === 'function') {
          const createFilm = config => createDirectCanvasFilm({ width, height, base: pathToFileURL(file), ...config, strictFonts });
          work = await mod.buildDirect({ width, height, fps, query, createDirectCanvasFilm: createFilm });
        } else if (typeof mod.build === 'function') {
          work = await mod.build({ width, height, fps, query });
        } else {
          throw new CliError('contract.c2d-direct-work', '作品模块须导出 buildDirect 或 build 函数');
        }
      });
      const [from, to] = frames ?? [0, Math.round(work?.dur * fps)];
      if (!frames && !(to > 0)) throw new CliError('contract.c2d-direct-work', '整片渲染需要作品提供有效的 dur', '也可以用 --frames a:b 指定帧区间');
      return renderCanvasDirect({ work, from, to, width, height, fps, out, crf, preset, timescale, gop, signal: cancel.signal, strictFonts });
    };
    const pending = render().finally(() => work?.dispose?.());
    const unregister = ctx.onCleanup(async () => { cancel.abort(); await pending.catch(() => {}); });
    try {
      const data = await pending;
      const path = relativeOutput(out);
      ctx.out(`已编码 ${data.frames} 帧到 ${path ?? opts.out}（${data.fpsAvg.toFixed(1)} fps）`);
      return { data, outputs: path === null ? [] : [{ path, sha256: data.sha256, kind: 'video' }] };
    } catch (error) {
      if (!ctx.json) throw error;
      // 失败信封也只保留可公开的诊断。工具链和作品自己的异常可能带本机绝对路径。
      if (error.code === 'contract.font-missing' || error.code?.startsWith('contract.c2d-direct-') || error.code?.startsWith('usage.')) throw error;
      ctx.log.info(error.message);
      throw new CliError(error.code ?? 'failure.c2d-direct', 'Canvas 2D 直通渲染失败，诊断详情见 stderr');
    } finally {
      unregister();
    }
  },
});

if (isMain(import.meta.url)) await runCli(command);
