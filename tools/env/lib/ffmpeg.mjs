// 北冥仓库 · FFmpeg 能力探测：执行外部 ffmpeg 探测版本与五类组件清单（doctor / preflight / checks 使用）。
// 纯字符串解析（parseVersion / parseList / missingComponents）与 FFMPEG / FFPROBE 环境变量解析（ffmpegBins）
// 统一收口在 core/foundation/ffmpeg.mjs 与 core/foundation/config.mjs，本模块负责带进程管理的实测探测 probeFfmpeg。
import { ffmpegBins, missingComponents, parseList, parseVersion } from '../../../core/foundation/ffmpeg.mjs';
import { run, which } from './proc.mjs';

export { ffmpegBins, missingComponents, parseList, parseVersion };

export async function probeFfmpeg(bin = 'ffmpeg', { full = false, env = process.env, timeout = 15_000 } = {}) {
  const path = (bin.includes('/') || bin.includes('\\')) ? bin : which(bin, { env });
  if (!path) return { ok: false, error: `PATH 里没有 ${bin}` };
  const v = await run(path, ['-hide_banner', '-version'], { env, timeout });
  if (v.error || v.code !== 0) return { ok: false, path, error: v.error ? `无法启动（${v.error.code || v.error.message}）` : `-version 退出码 ${v.code}` };
  const info = parseVersion(v.stdout);
  const out = { ok: true, path, ...info, lists: {} };
  if (full) {
    const kinds = ['encoders', 'decoders', 'filters', 'muxers', 'demuxers'];
    const res = await Promise.all(kinds.map(k => run(path, ['-hide_banner', `-${k}`], { env, timeout })));
    kinds.forEach((k, i) => { out.lists[k] = parseList(res[i].stdout); });
  }
  return out;
}
