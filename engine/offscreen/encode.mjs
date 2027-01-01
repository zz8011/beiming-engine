// 北冥引擎 · 离屏出片 · FFmpeg 编码器：读回的裸帧（RGBA8 或 GPU 打包的 YUV420p）经管道交给 FFmpeg，编成有限范围 BT.709 yuv420p 的 H.264。
// 色彩换算与 x264 参数沿用页面渲染器（engine/render/lib/ffmpeg.mjs 的 COLOR.png、TAGS、x264Args），两条链路出的片标记一致。
//
// 两档编码（离屏母版；页面渲染器、D 路线、网页版不走这里）：
//   Pro（默认）  libx264 High + 合入前默认像素格式 rgba（FFmpeg swscale）→ 跨机器（含 CI）确定，终渲交付
//   Fast（可选） 按平台依次试编 NVENC、AMF、VAAPI 或 VideoToolbox；没有可用硬件编码器或画幅过小时自动退回 Pro
//
//   MODES = ['pro', 'fast']     DEFAULT_MODE = 'pro'
//   MASTER_CQ = 7               Fast / 显式 nvenc 的 cq：三部作品上 PSNR-Y、最差帧、SSIM、VMAF 都不低于 x264 crf14 的最高 cq
//                               （见 docs/offscreen/README.md 7.19）；避开会出坏流的 cq 6
//   AMF_MASTER_QP = 12          Fast / 显式 amf 的 cqp 量化值（-qp_i / -qp_p）：1080p24 BT.709 TV 上对照 x264 crf14 medium 指标达标
//   NVENC_MAXRATE / NVENC_BUFSIZE = 240M / 240M
//     High@5.1 的 MaxCPB 至多 300000 kbit（表值 240000×High 1.25）；原先 480M 超了规格。240M 与 maxrate 同量级、≤ 两种口径的上限。
//   resolveEncode({ mode, encoder, pixFmt, width, height, probe, probeAmf, probes, platform })
//     → { mode: 'pro'|'fast', encoder, pixFmt, profile: 'high', reason }
//     encoder 缺省或 auto：跟随 mode；显式编码器照用（缺卡时由 FFmpeg 失败，不回退）
//   resolveEncodeAsync(options)   Fast 的异步探测与解析；并发探测共用 Promise，可与宿主初始化、作品加载重叠
//   resolveEncoder(requested = 'auto', { width, height, probe, mode }) → { encoder, reason }
//     兼容旧调用：默认 mode=pro，所以 auto 不再选 NVENC
//   selectStitchableH264Level({ width, height, fps, level }) → string
//     按 ITU-T H.264 Table A-1（含 ref=4 DPB）选择最低合规 Level（4.1 起）或校验显式指定的 level；超限或非法抛 usage.bad-value。
//   encoderArgs({ width, height, fps, out, crf, preset, encoder, cq, pixFmt, gop, timescale, stitchable, level, nvencLossless, shardFrames }) → string[]
//     gop / timescale 给切片分发统一关键帧间隔与 MP4 视频轨时间基。
//     stitchable 锁定封闭 GOP 参数，缺省时间基 12288，不能整除帧率时沿用 MP4 分段时间基。nvencLossless 选 NVENC 无损档。
//     NVENC 两档都写入限范围 BT.709 VUI。
//   startEncoder(同上) → { write(pixels) → Promise<void>, finish() → Promise<void>, abort() → Promise<void> }
//     write：写一帧（Uint8Array 或 Buffer）；管道满时等它腾出来（背压）
//     finish：关上输入、等 FFmpeg 编完；abort：杀掉 FFmpeg、删掉输出
//     找不到 FFmpeg（没装、FFMPEG 指错）时抛 CliError('env.ffmpeg')（退出码 3）；启动后中途退出抛 CliError('failure.ffmpeg')（退出码 1，消息里带 FFmpeg 最后一行报错），并删掉输出，不挂住
import fs from 'node:fs';
import { AsyncLocalStorage } from 'node:async_hooks';
import { Buffer } from 'node:buffer';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { COLOR, TAGS, x264Args, FFMPEG, FFPROBE } from '../render/lib/ffmpeg.mjs';
import { CliError, usageError } from '../../core/foundation/cli.mjs';
import { topLevelBoxes } from '../../core/foundation/media-probe.mjs';

export const MODES = ['pro', 'fast'];
export const DEFAULT_MODE = 'pro';
export const ENCODERS = ['x264', 'nvenc', 'amf', 'vaapi', 'videotoolbox'];
export const ENCODER_CHOICES = ['auto', ...ENCODERS];
export const PIX_FMTS = ['rgba', 'yuv420p'];
export const PRO_PIX_FMT = 'rgba';
export const FAST_PIX_FMT = 'yuv420p';
export const H264_PROFILE = 'high';
export const MASTER_CQ = 7;
export const AMF_MASTER_QP = 12;
export const VAAPI_MASTER_QP = 12;
export const VIDEOTOOLBOX_MASTER_Q = 75;
export const NVENC_MIN_WIDTH = 145;
export const NVENC_MIN_HEIGHT = 49;
export const AMF_MIN_WIDTH = 128;
export const AMF_MIN_HEIGHT = 128;
export const VAAPI_MIN_WIDTH = 128;
export const VAAPI_MIN_HEIGHT = 128;
export const VIDEOTOOLBOX_MIN_WIDTH = 128;
export const VIDEOTOOLBOX_MIN_HEIGHT = 128;
export const NVENC_MAXRATE = '240M';
export const NVENC_BUFSIZE = '240M';
export const H264_BT709_METADATA_BSF = 'h264_metadata=colour_primaries=1:transfer_characteristics=1:matrix_coefficients=1:video_full_range_flag=0';
export const STITCHABLE_TIMESCALE = 12288;
const STITCHABLE_REF_FRAMES = 4;
const STITCHABLE_X264_PARAMS = `ref=${STITCHABLE_REF_FRAMES}:bframes=3:b-pyramid=strict:open-gop=0:sps-id=0:stitchable=1:aud=1:repeat-headers=1:sar=1/1:colorprim=bt709:transfer=bt709:colormatrix=bt709:fullrange=off`;
// ITU-T H.264 Annex A / Table A-1：从 4.1 起选，保持 1080p24/30 → 4.1、4K24/30 → 5.1，同时校验单轴宏块上限 floor(sqrt(8*MaxFS))、MaxFS / MaxMBPS 与 ref=4 对应 MaxDpbMbs。
const STITCHABLE_H264_LEVELS = [
  { level: '4.1', maxFS: 8192, maxMBPS: 245760, maxDpbMbs: 32768 },
  { level: '4.2', maxFS: 8704, maxMBPS: 522240, maxDpbMbs: 34816 },
  { level: '5.0', maxFS: 22080, maxMBPS: 589824, maxDpbMbs: 110400 },
  { level: '5.1', maxFS: 36864, maxMBPS: 983040, maxDpbMbs: 184320 },
  { level: '5.2', maxFS: 36864, maxMBPS: 2073600, maxDpbMbs: 184320 },
  { level: '6.0', maxFS: 139264, maxMBPS: 4177920, maxDpbMbs: 696320 },
  { level: '6.1', maxFS: 139264, maxMBPS: 8355840, maxDpbMbs: 696320 },
  { level: '6.2', maxFS: 139264, maxMBPS: 16711680, maxDpbMbs: 696320 },
];
const VAAPI_UPLOAD = 'format=nv12,hwupload';
export const ffmpegEncoderName = encoder => encoder === 'x264' ? 'libx264' : `h264_${encoder}`;
const VAAPI_ARGS = ['-c:v', 'h264_vaapi', '-rc_mode', 'CQP', '-qp', String(VAAPI_MASTER_QP), '-profile:v', H264_PROFILE];
const VIDEOTOOLBOX_ARGS = ['-c:v', 'h264_videotoolbox', '-allow_sw', '0', '-q:v', String(VIDEOTOOLBOX_MASTER_Q), '-profile:v', H264_PROFILE];

const VAAPI_DEVICE_RE = /^\/dev\/dri\/renderD\d+$/;
export function resolvePinnedVaapiDevice(env = process.env) {
  const raw = env?.BEIMING_VAAPI_DEVICE;
  if (raw == null || raw === '') return null;
  if (typeof raw !== 'string' || !VAAPI_DEVICE_RE.test(raw)) {
    throw usageError('bad-value', `BEIMING_VAAPI_DEVICE 必须匹配 /^\\/dev\\/dri\\/renderD\\d+$/，收到「${raw}」`, '留空自动探测，或指定如 /dev/dri/renderD128');
  }
  return raw;
}

export function vaapiDevices(env = process.env) {
  const pinned = resolvePinnedVaapiDevice(env);
  if (pinned) return [pinned];
  try {
    return fs.readdirSync('/dev/dri').filter(name => /^renderD\d+$/.test(name))
      .sort((left, right) => Number(left.slice(7)) - Number(right.slice(7)))
      .map(name => `/dev/dri/${name}`);
  } catch { return []; }
}

function probeFrame(bin, args, signal) {
  return new Promise(resolve => {
    let child;
    try { child = spawn(bin, args, { stdio: 'ignore', signal, killSignal: 'SIGKILL' }); }
    catch { resolve(false); return; }
    let failed = false;
    child.once('error', () => { failed = true; });
    child.once('close', code => resolve(!failed && code === 0));
  });
}

function createEncoderProbe(video, { devices = () => [null], syncTimeout = 10000, syncBudget = syncTimeout, cacheKey = bin => bin } = {}) {
  const cache = new Map();
  function entryWithKey(bin) {
    const key = cacheKey(bin);
    if (!cache.has(key)) cache.set(key, { devices: devices() });
    return { key, cached: cache.get(key) };
  }
  const entry = bin => entryWithKey(bin).cached;
  const args = device => [
    '-nostdin', '-v', 'error', '-abort_on', 'empty_output', ...(device ? ['-vaapi_device', device] : []),
    '-f', 'lavfi', '-i', 'color=s=256x256', '-frames:v', '1',
    ...(device ? ['-vf', VAAPI_UPLOAD] : ['-pix_fmt', 'yuv420p']), ...video, '-f', 'null', '-',
  ];
  const sync = (bin = FFMPEG()) => {
    const cached = entry(bin);
    if (cached.available != null) return cached.available;
    if (cached.pending || cached.timedOut) return false;
    const started = process.hrtime.bigint();
    for (const device of cached.devices) {
      const elapsed = Number(process.hrtime.bigint() - started) / 1e6;
      const timeout = Math.min(syncTimeout, Math.ceil(syncBudget - elapsed));
      if (timeout <= 0) {
        cached.timedOut = true;
        break;
      }
      const result = spawnSync(bin, args(device), { stdio: 'ignore', timeout, killSignal: 'SIGKILL' });
      if (result.status === 0) {
        cached.device = device;
        cached.available = true;
        return true;
      }
      if (result.error?.code === 'ETIMEDOUT') cached.timedOut = true;
    }
    if (!cached.timedOut) cached.available = false;
    return false;
  };
  async function runProbes(bin, cached, controller) {
    const timer = setTimeout(() => controller.abort(), 10000);
    timer.unref();
    const probes = cached.devices.map(device => probeFrame(bin, args(device), controller.signal));
    try {
      for (const [index, probe] of probes.entries()) {
        if (await probe) {
          cached.device = cached.devices[index];
          break;
        }
      }
    } finally {
      clearTimeout(timer);
      controller.abort();
      await Promise.all(probes);
    }
    cached.available = cached.device !== undefined;
    return cached.available;
  }
  const asyncProbe = (bin = FFMPEG(), { signal } = {}) => {
    if (signal?.aborted) return Promise.reject(signal.reason);
    const { key, cached } = entryWithKey(bin);
    if (cached.available != null) return cached.pending ??= Promise.resolve(cached.available);
    if (!cached.pending) {
      cached.controller = new AbortController();
      cached.consumers = 0;
      cached.pending = runProbes(bin, cached, cached.controller);
    }
    cached.consumers++;
    if (!signal) return cached.pending;
    return new Promise((resolve, reject) => {
      const cancel = () => {
        if (--cached.consumers > 0) return reject(signal.reason);
        if (cache.get(key) === cached) cache.delete(key);
        cached.controller.abort();
      };
      signal.addEventListener('abort', cancel, { once: true });
      cached.pending.finally(() => signal.removeEventListener('abort', cancel)).then(available => {
        if (signal.aborted) reject(signal.reason);
        else resolve(available);
      }, reject);
    });
  };
  function deviceForEncode(bin) {
    const cached = entry(bin);
    return sync(bin) ? cached.device : cached.devices[0];
  }
  return { sync, asyncProbe, deviceForEncode };
}

const nvencProber = createEncoderProbe(['-c:v', 'h264_nvenc']);
const amfProber = createEncoderProbe(['-c:v', 'h264_amf']);
const vaapiProber = createEncoderProbe(VAAPI_ARGS, {
  devices: vaapiDevices, syncTimeout: 750, syncBudget: 2000,
  cacheKey: bin => `${bin}\0${resolvePinnedVaapiDevice() ?? ''}`,
});
const videotoolboxProber = createEncoderProbe(VIDEOTOOLBOX_ARGS);
const x264Prober = createEncoderProbe(['-c:v', 'libx264']);
const unavailableProbe = Promise.resolve(false);

/** 试编一帧探测当前机器与 FFmpeg 是否可用 h264_nvenc（按 FFMPEG 路径缓存） */
export const probeNvenc = (bin = FFMPEG()) => nvencProber.sync(bin);
/** 异步版 NVENC 探测：并发调用复用同一个 Promise；失败/超时只表示 NVENC 不可用。 */
export const probeNvencAsync = nvencProber.asyncProbe;
/** 试编一帧探测当前机器与 FFmpeg 是否可用 h264_amf（按 FFMPEG 路径缓存） */
export const probeAmf = (bin = FFMPEG()) => amfProber.sync(bin);
/** 异步版 AMF 探测：并发调用复用同一个 Promise；失败/超时只表示 AMF 不可用。 */
export const probeAmfAsync = amfProber.asyncProbe;
export const probeVaapi = (bin = FFMPEG()) => process.platform === 'linux' && vaapiProber.sync(bin);
export const probeVaapiAsync = (bin, options) => process.platform === 'linux' ? vaapiProber.asyncProbe(bin, options) : unavailableProbe;
export const probeVideotoolbox = (bin = FFMPEG()) => process.platform === 'darwin' && videotoolboxProber.sync(bin);
export const probeVideotoolboxAsync = (bin, options) => process.platform === 'darwin' ? videotoolboxProber.asyncProbe(bin, options) : unavailableProbe;
export { probeVideotoolbox as probeVideoToolbox, probeVideotoolboxAsync as probeVideoToolboxAsync };

/** 声明式硬件编码器表（Fast + auto 按序探测）。 */
export const HW_ENCODERS = [
  { name: 'nvenc', label: 'NVENC', platforms: ['linux', 'win32'], minWidth: NVENC_MIN_WIDTH, minHeight: NVENC_MIN_HEIGHT, probe: probeNvenc, probeAsync: probeNvencAsync },
  { name: 'amf', label: 'AMF', platforms: ['linux', 'win32'], minWidth: AMF_MIN_WIDTH, minHeight: AMF_MIN_HEIGHT, probe: probeAmf, probeAsync: probeAmfAsync },
  { name: 'vaapi', label: 'VAAPI', platforms: ['linux'], minWidth: VAAPI_MIN_WIDTH, minHeight: VAAPI_MIN_HEIGHT, probe: probeVaapi, probeAsync: probeVaapiAsync },
  { name: 'videotoolbox', label: 'VideoToolbox', platforms: ['darwin'], minWidth: VIDEOTOOLBOX_MIN_WIDTH, minHeight: VIDEOTOOLBOX_MIN_HEIGHT, probe: probeVideotoolbox, probeAsync: probeVideotoolboxAsync },
];
export const CHUNK_HW_ENCODERS = HW_ENCODERS;
export const CHUNK_ENCODER_CHOICES = ENCODER_CHOICES;

export async function chunkEncoderStatus() {
  const codecs = [...CHUNK_HW_ENCODERS, { name: 'x264', probeAsync: x264Prober.asyncProbe }];
  return Object.fromEntries(await Promise.all(codecs.map(async hw => [ffmpegEncoderName(hw.name), await hw.probeAsync()])));
}

export async function resolveChunkEncoder({ width, height, encoder = 'auto', signal } = {}) {
  return (await resolveEncodeAsync({ mode: 'fast', width, height, encoder, signal })).encoder;
}

export function chunkTimescale(fps, timescale = fps * 1000) {
  if (!Number.isSafeInteger(fps) || fps < 1 || !Number.isSafeInteger(timescale) ||
      timescale < 1 || timescale > 0x7fffffff || timescale % fps !== 0) {
    throw usageError('bad-value', 'MP4 分段需要正整数 fps，timescale 必须为 fps 的正整数倍', null);
  }
  return timescale;
}

function asMode(mode) {
  const m = mode == null || mode === '' ? DEFAULT_MODE : String(mode);
  if (!MODES.includes(m)) {
    throw new CliError('usage.bad-value', `--mode 只能是 ${MODES.join('、')}，收到「${mode}」`, {
      hint: 'pro（默认）是 x264 High 终渲档，跨机器确定；fast 是硬件编码预览档，不可用时退回 pro',
    });
  }
  return m;
}

function asEncoderChoice(encoder) {
  const choice = encoder == null || encoder === '' ? 'auto' : String(encoder);
  if (!ENCODER_CHOICES.includes(choice)) {
    throw new CliError('usage.bad-value', `--encoder 只能是 ${ENCODER_CHOICES.join('、')}，收到「${encoder}」`, {
      hint: '不写或 auto 跟随 --mode（pro→x264，fast 优先硬件编码并在缺卡时退回 pro）；显式指定编码器时不回退',
    });
  }
  return choice;
}

function asPixFmt(pixFmt) {
  if (pixFmt == null || pixFmt === '') return null;
  const fmt = String(pixFmt);
  if (!PIX_FMTS.includes(fmt)) {
    throw new CliError('usage.bad-value', `--pix-fmt 只能是 ${PIX_FMTS.join(' 或 ')}，收到「${pixFmt}」`, {
      hint: 'rgba 走 FFmpeg swscale（Pro 默认，与合入前相同）；yuv420p 由 GPU 直接输出 BT.709 限范围平面字节（Fast 默认）',
    });
  }
  return fmt;
}

function formatFallbackReason({ width, height, tooSmall, unavailable }) {
  const parts = [];
  if (tooSmall.length) {
    parts.push(`画幅 ${width}×${height} 小于 ${tooSmall.map(hw => `${hw.label} 最小尺寸 ${hw.minWidth}×${hw.minHeight}`).join('、')}`);
  }
  if (unavailable.length) {
    parts.push(`未检测到可用的 ${unavailable.map(hw => hw.label).join(' / ')}`);
  }
  return `${parts.join('，') || '当前平台无适用硬件编码器'}，Fast 退回 Pro`;
}

function resolveEncoding({ mode = DEFAULT_MODE, encoder, pixFmt, width, height, probe, probeAmf: probeAmfFn, probes, platform, signal }, asyncMode) {
  const m = asMode(mode);
  const choice = asEncoderChoice(encoder);
  const given = asPixFmt(pixFmt);
  const pickPix = fallback => given ?? fallback;
  const pro = (reason = null) => ({
    mode: 'pro', encoder: 'x264', pixFmt: pickPix(PRO_PIX_FMT), profile: H264_PROFILE, reason,
  });
  const hwResult = (name, resolvedMode, reason = null) => ({
    mode: resolvedMode, encoder: name, pixFmt: pickPix(FAST_PIX_FMT), profile: H264_PROFILE, reason,
  });

  if (choice === 'x264') {
    return { mode: m, encoder: 'x264', pixFmt: pickPix(m === 'fast' ? FAST_PIX_FMT : PRO_PIX_FMT), profile: H264_PROFILE, reason: null };
  }
  const injected = probe || probeAmfFn || probes ? { nvenc: probe, amf: probeAmfFn, ...probes } : null;
  if (choice === 'vaapi' && asyncMode && !injected) return probeVaapiAsync(FFMPEG(), { signal }).then(() => hwResult(choice, m));
  if (choice !== 'auto') return hwResult(choice, m);

  if (m === 'pro') return pro();
  const candidates = HW_ENCODERS.filter(hw => injected && !platform
    ? typeof injected[hw.name] === 'function'
    : hw.platforms.includes(platform ?? process.platform));
  const tooSmall = candidates.filter(hw => (width != null && width < hw.minWidth) || (height != null && height < hw.minHeight));
  const eligible = candidates.filter(hw => !tooSmall.includes(hw));
  const fallback = () => pro(formatFallbackReason({ width, height, tooSmall, unavailable: eligible }));
  if (asyncMode) {
    return (async () => {
      for (const hw of eligible) {
        const available = injected ? injected[hw.name]?.() : hw.probeAsync(FFMPEG(), { signal });
        if (await available) return hwResult(hw.name, 'fast');
      }
      return fallback();
    })();
  }
  const picked = eligible.find(hw => injected ? injected[hw.name]?.() : hw.probe());
  return picked ? hwResult(picked.name, 'fast') : fallback();
}

/** 解析离屏母版编码档：Pro 默认 x264 High + rgba；Fast 按 HW_ENCODERS 顺序选硬件编码器，缺卡或小画幅时退回 Pro。 */
export function resolveEncode(opts = {}) {
  return resolveEncoding(opts, false);
}

/** 异步解析：Fast + auto 按平台选编码器，显式 VAAPI 只预选设备，试编失败仍交给 FFmpeg 报错。 */
export async function resolveEncodeAsync(opts = {}) {
  opts.signal?.throwIfAborted();
  const picked = await resolveEncoding(opts, true);
  opts.signal?.throwIfAborted();
  return picked;
}

export function startEncodeProbe(options) {
  const controller = new AbortController();
  const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
  const pending = resolveEncodeAsync({ ...options, signal });
  const settled = pending.catch(() => {});
  return { pending, close() { controller.abort(); return settled; } };
}

/** 兼容旧调用：默认 mode=pro，所以 auto 选 x264。Fast 请走 resolveEncode({ mode: 'fast' })。 */
export function resolveEncoder(requested = 'auto', opts = {}) {
  const r = resolveEncode({ ...opts, encoder: requested });
  return { encoder: r.encoder, reason: r.reason };
}

export function nvencArgs({ cq = MASTER_CQ } = {}) {
  return ['-c:v', 'h264_nvenc', '-preset', 'p5', '-rc', 'vbr', '-cq', String(cq), '-b:v', '0',
    '-profile:v', H264_PROFILE, '-maxrate', NVENC_MAXRATE, '-bufsize', NVENC_BUFSIZE];
}

export function nvencLosslessArgs({ preset = 'p5' } = {}) {
  return ['-c:v', 'h264_nvenc', '-preset', preset, '-tune', 'lossless', '-rc', 'constqp', '-qp', '0'];
}

export function amfArgs({ qp = AMF_MASTER_QP } = {}) {
  if (!(Number.isInteger(qp) && qp >= 0 && qp <= 51)) {
    throw new CliError('usage.bad-value', `--qp 要是 0..51 的整数，收到「${qp}」`, {
      hint: `AMF cqp 量化值默认 ${AMF_MASTER_QP}（数字越小画质越高，范围 0..51）`,
    });
  }
  return ['-c:v', 'h264_amf', '-quality', 'quality', '-rc', 'cqp',
    '-qp_i', String(qp), '-qp_p', String(qp), '-profile:v', H264_PROFILE];
}

/** 按 ITU-T H.264 Table A-1（含 ref=4 DPB）为 stitchable x264 选出最低合规 Level，或校验显式指定的 level。 */
export function selectStitchableH264Level({ width, height, fps, level = null } = {}) {
  for (const [name, value] of [['width', width], ['height', height], ['fps', fps]]) {
    if (!(typeof value === 'number' && Number.isFinite(value) && value > 0)) {
      throw new CliError('usage.bad-value', `--${name} 要是有限正数，收到「${value}」`, {
        hint: '请给出正数画幅与帧率（如 1920×1080 @ 24fps）',
      });
    }
  }
  let explicit = null;
  if (level != null) {
    const requested = String(level);
    explicit = STITCHABLE_H264_LEVELS.find(entry => entry.level === requested);
    if (!explicit) {
      throw new CliError('usage.bad-value', `--level 只能是 ${STITCHABLE_H264_LEVELS.map(entry => entry.level).join('、')}，收到「${level}」`, {
        hint: '省略 --level 会按画幅与帧率自动选择合规的 H.264 Level',
      });
    }
  }
  const widthMbs = Math.ceil(width / 16);
  const heightMbs = Math.ceil(height / 16);
  const frameMbs = widthMbs * heightMbs;
  const mbps = frameMbs * fps;
  const dpbMbs = frameMbs * STITCHABLE_REF_FRAMES;
  const maxDimMbsOf = entry => Math.floor(Math.sqrt(8 * entry.maxFS));
  const fits = entry => {
    const maxDimMbs = maxDimMbsOf(entry);
    return widthMbs <= maxDimMbs && heightMbs <= maxDimMbs && frameMbs <= entry.maxFS && mbps <= entry.maxMBPS && dpbMbs <= entry.maxDpbMbs;
  };
  const required = STITCHABLE_H264_LEVELS.find(fits);
  if (!required) {
    const max = STITCHABLE_H264_LEVELS.at(-1);
    throw new CliError('usage.bad-value', `${width}×${height}@${fps}fps 超出 H.264 Level ${max.level} 上限（需 ${widthMbs}×${heightMbs} MB、单轴上限 ${maxDimMbsOf(max)} MB，${frameMbs} MB/帧、${mbps} MB/s、DPB ${dpbMbs} MB；上限 ${max.maxFS} / ${max.maxMBPS} / ${max.maxDpbMbs}）`, {
      hint: '请降低分辨率或帧率以符合 H.264 Level 6.2（含单轴与 ref=4 DPB）上限',
    });
  }
  if (explicit) {
    if (!fits(explicit)) {
      throw new CliError('usage.bad-value', `指定的 H.264 Level ${explicit.level} 不足以承载 ${width}×${height}@${fps}fps（需 ${widthMbs}×${heightMbs} MB、单轴上限 ${maxDimMbsOf(explicit)} MB，${frameMbs} MB/帧、${mbps} MB/s、DPB ${dpbMbs} MB；上限 ${explicit.maxFS} / ${explicit.maxMBPS} / ${explicit.maxDpbMbs}）`, {
        hint: `改用不低于 ${required.level} 的 --level，或省略 --level 由编码器自动选择`,
      });
    }
    return explicit.level;
  }
  return required.level;
}

// nvenc（Fast / 显式 --encoder nvenc）：恒定质量（-rc vbr -cq N -b:v 0），preset p5。
//   cq 默认 MASTER_CQ=7（三部作品画质均不低于 x264 crf14；纯随机噪声在 cq 6 时 NVENC 出过解码报错的码流，真实画面没出现，见 7.18–7.19）。
//   必须显式给 -maxrate：不给时 NVENC 按分辨率自动选 Level（1080p24 是 4.0），再按这个 Level 的最大码率封顶（约 25 Mbps），
//   cq 低于约 18 时全被截住，--cq 18 与 --cq 10 输出相同。240M 让 Level 升到 5.1，在 master-1080p24（Level ≤ 5.1）与 uhd-2160p24（≤ 5.2）允许的范围内。
//   -bufsize 必须 ≤ High@5.1 的 MaxCPB（表值 240000 kbit，High 1.25× 为 300000 kbit）。原先 480M 超标；现与 maxrate 同为 240M。
//   Fast 母版因此是 H.264 High@5.1：web-1080p24（maxLevel 4.1）的 qa delivery.codec 给软告警（warn，不阻断）；
//   master-1080p24（maxLevel 5.1）不告警。web.mp4 另经 encodeWeb 重编为 High@4.1。Pro（默认 x264 High）不走这条。
// pixFmt：rgba（走 COLOR.png 的 swscale；Pro 默认）或 yuv420p（GPU 已转好有限范围 BT.709，只过零拷贝 setparams 打标记；Fast 默认）
// nullOut（offscreen profile 计时用，不落盘）：'receive' 只收帧并过像素格式滤镜、不编码；'encode' 照出片参数编码后丢弃；缺省写 out
export function encoderArgs({ width, height, fps, out, crf = 14, preset = 'medium', encoder = 'x264', cq = MASTER_CQ, qp = AMF_MASTER_QP, shardFrames = null, pixFmt = shardFrames == null ? PRO_PIX_FMT : FAST_PIX_FMT, gop = null, timescale = null, stitchable = false, level = null, nvencLossless = false, nullOut = null, vaapiDevice = null } = {}) {
  if (nullOut != null && nullOut !== 'receive' && nullOut !== 'encode') throw new CliError('usage.bad-value', `nullOut 只能是 receive 或 encode，收到「${nullOut}」`, { hint: '缺省写成片文件' });
  if (!CHUNK_ENCODER_CHOICES.includes(encoder) || encoder === 'auto') throw new CliError('usage.bad-value', `--encoder 只能是 ${CHUNK_ENCODER_CHOICES.slice(1).join('、')}，收到「${encoder}」`, { hint: '请先解析 auto 编码器' });
  if (!PIX_FMTS.includes(pixFmt)) throw new CliError('usage.bad-value', `--pix-fmt 只能是 ${PIX_FMTS.join(' 或 ')}，收到「${pixFmt}」`, { hint: 'rgba 走 FFmpeg swscale；yuv420p 由 GPU 直接输出 BT.709 限范围平面字节' });
  if (gop != null && !(Number.isInteger(gop) && gop >= 1)) throw new CliError('usage.bad-value', `--gop 要是 ≥ 1 的整数，收到「${gop}」`, { hint: '切片拼接时各段统一的关键帧间隔（-g），见 tools/offscreen/farm.mjs' });
  if (stitchable && !['x264', 'vaapi', 'videotoolbox'].includes(encoder)) throw new CliError('usage.bad-value', `--stitchable 不支持 ${encoder} 编码器`, { hint: '请改用 x264、vaapi 或 videotoolbox，所有切片使用相同编码器' });
  let video;
  switch (encoder) {
    case 'nvenc': video = nvencLossless ? nvencLosslessArgs() : nvencArgs({ cq }); break;
    case 'amf': video = amfArgs({ qp }); break;
    case 'vaapi': video = [...VAAPI_ARGS]; break;
    case 'videotoolbox': video = [...VIDEOTOOLBOX_ARGS]; break;
    case 'x264': video = [...x264Args({ crf, preset }), '-profile:v', H264_PROFILE]; break;
  }
  if (encoder !== 'x264') video.push('-bsf:v', H264_BT709_METADATA_BSF);
  if (shardFrames != null) {
    if (!Number.isSafeInteger(shardFrames) || shardFrames < 1 || shardFrames > 0x7fffffff || stitchable || nullOut || pixFmt !== 'yuv420p') {
      throw new CliError('usage.bad-value', 'MP4 分段需要正整数帧数、yuv420p 输入，不能与 stitchable 或 nullOut 混用');
    }
    timescale = chunkTimescale(fps, timescale ?? undefined);
    if (gop != null && gop > 0x7fffffff) {
      throw new CliError('usage.bad-value', `--gop 必须为 1..2147483647 的整数，收到「${gop}」`, { hint: '切片拼接时各段统一的关键帧间隔（-g）' });
    }
    if (gop === 1 && encoder === 'nvenc') {
      throw new CliError('usage.bad-value', 'NVENC MP4 分段不支持 gop=1', { hint: '请省略 gop 或使用 ≥ 2 的整数' });
    }
    const keyint = String(gop ?? Math.max(2, shardFrames));
    video.push('-g', keyint, '-keyint_min', keyint, '-bf', '0');
  } else if (stitchable) {
    const keyint = String(gop ?? 240);
    const lockedLevel = selectStitchableH264Level({ width, height, fps, level });
    if (encoder === 'videotoolbox' && Number(lockedLevel) > 5.2) {
      throw new CliError('usage.bad-value', `VideoToolbox H.264 不支持 Level ${lockedLevel}`, { hint: '请降低画幅与帧率，或使用 x264' });
    }
    const levelArg = encoder === 'vaapi' && lockedLevel.endsWith('.0') ? lockedLevel.replace('.', '') : lockedLevel;
    video.push('-level:v', levelArg, '-g', keyint);
    if (encoder === 'x264') {
      video.push('-keyint_min', keyint, '-sc_threshold', '0', '-bf', '3', '-x264-params', STITCHABLE_X264_PARAMS);
    } else {
      video.push('-bf', '0');
      if (encoder === 'vaapi') video.push('-idr_interval', '0');
    }
    timescale = chunkTimescale(fps, timescale ?? (STITCHABLE_TIMESCALE % fps === 0 ? STITCHABLE_TIMESCALE : undefined));
  } else {
    if (timescale != null && !(Number.isInteger(timescale) && timescale >= 1)) throw usageError('bad-value', `--timescale 要是 ≥ 1 的整数，收到「${timescale}」`, '切片拼接时各段统一的 MP4 视频轨时间基（-video_track_timescale），见 tools/offscreen/farm.mjs');
    if (gop != null) video.push('-g', String(gop));
  }
  const mux = timescale != null && !nullOut ? ['-video_track_timescale', String(timescale)] : [];
  if (shardFrames != null) mux.push('-movie_timescale', String(timescale), '-movflags', '+faststart', '-f', 'mp4');
  const upload = encoder === 'vaapi' && nullOut !== 'receive';
  const device = upload ? vaapiDevice ?? resolvePinnedVaapiDevice() ?? vaapiProber.deviceForEncode(FFMPEG()) : null;
  const isYuv = pixFmt === 'yuv420p';
  const filter = isYuv ? COLOR.yuv420 : COLOR.png;
  const input = [
    ...(device ? ['-vaapi_device', device] : []), '-f', 'rawvideo', '-pix_fmt', pixFmt, ...(isYuv ? TAGS : []),
    '-s', `${width}x${height}`, '-framerate', String(fps), '-i', '-',
    '-vf', upload ? `${filter},${VAAPI_UPLOAD}` : filter,
  ];
  if (nullOut === 'receive') return [...input, '-f', 'null', '-'];
  return [...input, ...video, ...TAGS, ...mux, ...(nullOut ? ['-f', 'null', '-'] : [out])];
}

const runProbe = promisify(execFile);

export async function verifyMp4Chunk(file, { width, height, fps, timescale = chunkTimescale(fps), shardFrames, signal }) {
  const boxes = topLevelBoxes(file).map(box => box.type);
  if (boxes.indexOf('moov') < 0 || boxes.indexOf('mdat') <= boxes.indexOf('moov')) {
    throw new Error('MP4 分段缺少前置 moov 或 mdat');
  }
  const { stdout, stderr } = await runProbe(FFPROBE(), [
    '-v', 'error', '-count_frames', '-show_entries',
    'stream=codec_name,pix_fmt,width,height,avg_frame_rate,time_base,has_b_frames,start_time,nb_read_frames:packet=pts,dts,flags',
    '-of', 'json=compact=1', file,
  ], { signal, maxBuffer: 16 * 1024 * 1024 });
  if (stderr.trim()) throw new Error(`ffprobe 解码失败：${stderr.trim().slice(-500)}`);
  const { streams, packets } = JSON.parse(stdout);
  const video = streams?.[0];
  if (streams?.length !== 1 || video.codec_name !== 'h264' || video.pix_fmt !== 'yuv420p' || video.has_b_frames !== 0 ||
      video.width !== width || video.height !== height || video.avg_frame_rate !== `${fps}/1` || video.time_base !== `1/${timescale}` ||
      !(Math.abs(Number(video.start_time)) <= 0.001) || Number(video.nb_read_frames) !== shardFrames) {
    throw new Error(`MP4 分段参数或帧数不符合请求：${JSON.stringify(video)}`);
  }
  if (packets?.length !== shardFrames || !packets[0].flags?.includes('K') ||
      packets.some((packet, index) => packet.pts !== packet.dts || packet.pts !== index * (timescale / fps))) {
    throw new Error('MP4 分段首帧不是关键帧，或 PTS/DTS 不连续、不同步');
  }
}

const describe = r => (r.error ? `没能启动（${r.error.code ?? r.error.message}）` : r.signal ? `被信号 ${r.signal} 结束` : `退出码 ${r.code}`);
// 机器上没装 FFmpeg（或 FFMPEG 指错了）是环境问题，退出码 3；CI 的 windows-paths 任务就没有 FFmpeg
const noFfmpeg = (bin, error) => new CliError('env.ffmpeg', `FFmpeg 没能启动（${error.code ?? error.message}）：${bin}`, {
  hint: '装带 libx264 的 FFmpeg（beiming setup，或见 docs/ENVIRONMENT.md）；FFMPEG 环境变量可指定可执行文件',
  cause: error,
});
// FFmpeg 的 stderr 末行常是「Nothing was written into output file」这类结果，根因（如 CUDA_ERROR_OUT_OF_MEMORY）在前面：根因行在前、末行在后。
const CAUSE_LINE = /\bCUDA_ERROR_\w+|\b(?:error|failed|cannot|invalid|unsupported|not found|no such)\b/i;
const cutLine = (line, max = 300) => (line.length > max ? line.slice(0, max - 1) + '…' : line);
export function ffmpegFailureLines(stderr) {
  const lines = String(stderr ?? '').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  const last = lines.at(-1);
  const cause = lines.find(line => line !== last && CAUSE_LINE.test(line));
  return [...new Set([cause, last].filter(Boolean))].map(line => cutLine(line));
}

const shardEncoding = new AsyncLocalStorage();

/** 给本进程的切片任务启用锁定协议，复用既有离屏 CLI 和任务字段。 */
export function withStitchableEncoding(render) {
  return shardEncoding.run(true, render);
}

export function startEncoder(opts) {
  const { out, signal } = opts;
  const abortError = () => signal?.reason?.name === 'AbortError' ? signal.reason : new DOMException('FFmpeg 编码已中止', 'AbortError');
  if (signal?.aborted) throw abortError();
  const bin = FFMPEG();
  const stitchable = opts.stitchable ?? shardEncoding.getStore();
  const args = ['-y', '-loglevel', 'error', ...encoderArgs({ ...opts, stitchable })];
  let ff;
  try {
    ff = spawn(bin, args, { stdio: ['pipe', 'ignore', 'pipe'] });
  } catch (e) { throw noFfmpeg(bin, e); }
  let tail = '';
  ff.stderr.setEncoding('utf8');
  ff.stderr.on('data', d => { tail = (tail + d).slice(-2000); });
  let childError;
  ff.on('error', error => { childError = error; });
  const closed = new Promise(resolve => {
    ff.once('close', (code, signal) => resolve({ code, signal, error: childError }));
  });
  ff.stdin.on('error', () => {});
  const removeOut = () => { if (!out) return; try { fs.rmSync(out, { force: true }); } catch { /* 删不掉也不掩盖原来的错误 */ } };
  let aborting;
  const abort = () => {
    if (!aborting) {
      ff.stdin.destroy();
      if (ff.pid) ff.kill('SIGKILL');   // 没启动起来时没有进程号，叫停会停掉自己这一整组进程
      aborting = closed.then(removeOut);
    }
    return aborting;
  };
  signal?.addEventListener('abort', abort, { once: true });
  closed.then(() => signal?.removeEventListener('abort', abort));
  const failure = async () => {
    const r = await closed;
    removeOut();
    if (aborting || signal?.aborted || r.error?.code === 'ABORT_ERR' || r.error?.name === 'AbortError') return abortError();
    if (r.error && !ff.pid) return noFfmpeg(bin, r.error);
    const detail = ffmpegFailureLines(tail).join('；');
    const codec = ffmpegEncoderName(opts.encoder ?? 'x264');
    return new CliError('failure.ffmpeg', `FFmpeg ${codec} 编码 ${out ?? '（不落盘计时）'} 时${describe(r)}${detail ? `：${detail}` : ''}`, {
      hint: `检查 FFmpeg 是否支持 ${codec}、硬件驱动与设备权限、磁盘空间及输出目录权限`,
    });
  };
  const gone = () => ff.exitCode !== null || ff.signalCode !== null || ff.stdin.destroyed || !ff.stdin.writable;
  return {
    async write(px) {
      const buf = Buffer.isBuffer(px) ? px : Buffer.from(px.buffer, px.byteOffset, px.byteLength);
      if (gone()) throw await failure();
      if (ff.stdin.write(buf)) return;
      let onDrain;
      const why = await Promise.race([new Promise(r => { onDrain = () => r('drain'); ff.stdin.once('drain', onDrain); }), closed.then(() => 'exit')]);
      ff.stdin.off('drain', onDrain);
      if (why === 'exit') throw await failure();
    },
    async finish() {
      if (!aborting) ff.stdin.end();
      const result = await closed;
      if (aborting || signal?.aborted || result.error || result.code !== 0) throw await failure();
    },
    abort,
  };
}

/** offscreen profile 用：把 frames 依次写进 FFmpeg 直到它退出的墙钟毫秒（含进程启动与收尾）。opts 同 startEncoder，必须给 nullOut，不落盘 */
export async function timeEncoderPipe(frames, opts) {
  if (!opts?.nullOut) throw new CliError('usage.bad-value', 'timeEncoderPipe 要给 nullOut（receive 或 encode），计时不写成片', null);
  const t = process.hrtime.bigint();
  const enc = startEncoder({ ...opts, out: null });
  try {
    for (const px of frames) await enc.write(px);
    await enc.finish();
  } catch (e) {
    await enc.abort();
    throw e;
  }
  return Number(process.hrtime.bigint() - t) / 1e6;
}
