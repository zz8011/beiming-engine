// 北冥引擎 · FFmpeg 容器编码探测、音频 WAV 序列化与异构像素格式归一化转换。
// SPDX-License-Identifier: MIT
import { spawnSync } from 'node:child_process';
import { CoreError } from '../kernel/errors.mjs';
import { assertFinitePixels, assertFinitePixelValue } from '../kernel/spi.mjs';
import { agxEval, linearToSrgbChannel } from '../media/color/agx.mjs';
import { AAC_PREROLL_SAMPLES, computeAacPrerollPlan, normalizeAacPrerollSamples } from '../../packages/audio/timeline.mjs';
import { envMissing, invalid } from './errors-helper.mjs';
import { float16ToFloat32 } from './media-inspect.mjs';

export { AAC_PREROLL_SAMPLES };

const OPUS_NATIVE_RATES = new Set([8000, 12000, 16000, 24000, 48000]);
const encoderProbeCache = new Map();

export function probeFfmpegEncoders(bin) {
  if (encoderProbeCache.has(bin)) return encoderProbeCache.get(bin);
  const run = spawnSync(bin, ['-hide_banner', '-encoders'], { encoding: 'utf8', timeout: 5000, windowsHide: true });
  const ok = !run.error && run.status === 0;
  const text = ok ? (run.stdout || '') : '';
  const info = {
    available: ok,
    h264: /^\s*V\S+\s+libx264\b/m.test(text) ? 'libx264'
      : /^\s*V\S+\s+libopenh264\b/m.test(text) ? 'libopenh264' : null,
    vp: /^\s*V\S+\s+libvpx\b/m.test(text) ? 'libvpx'
      : /^\s*V\S+\s+libvpx-vp9\b/m.test(text) ? 'libvpx-vp9' : null,
    aac: /^\s*A\S+\s+aac\b/m.test(text) ? 'aac'
      : /^\s*A\S+\s+libfdk_aac\b/m.test(text) ? 'libfdk_aac' : null,
    webmAudio: /^\s*A\S+\s+libopus\b/m.test(text) ? 'libopus'
      : /^\s*A\S+\s+libvorbis\b/m.test(text) ? 'libvorbis' : null,
  };
  if (ok) encoderProbeCache.set(bin, info);
  return info;
}

export function encodeStereoFloatWav(audio) {
  const sampleRate = Math.max(1, Math.round(audio.sampleRate));
  const count = Math.max(1, audio.left.length);
  const dataBytes = count * 8;
  const buf = Buffer.allocUnsafe(44 + dataBytes);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVEfmt ', 8, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(3, 20); // IEEE Float32
  buf.writeUInt16LE(2, 22); // stereo
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 8, 28);
  buf.writeUInt16LE(8, 32);
  buf.writeUInt16LE(32, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataBytes, 40);
  if (audio.left.length === 0) {
    buf.fill(0, 44);
  } else {
    for (let i = 0; i < count; i++) {
      const off = 44 + i * 8;
      buf.writeFloatLE(audio.left[i], off);
      buf.writeFloatLE(audio.right[i], off + 4);
    }
  }
  return buf;
}

/** 生成 AAC preroll 补偿与精确样本裁剪滤镜串（encodeFilter 精确封帧，containerDecodeTrimFilter 容器解码零尾缀裁切，decodeTrimFilter 裸流跳过 preroll 裁切） */
export function buildAacPrerollTrimArgs(targetSamples, { aacPrerollSamples = AAC_PREROLL_SAMPLES, sampleRate = 48000 } = {}) {
  let plan;
  try {
    plan = computeAacPrerollPlan(targetSamples, { aacPrerollSamples, sampleRate });
  } catch (err) {
    throw invalid(err.message, '/aacPrerollSamples', { targetSamples, aacPrerollSamples, sampleRate });
  }
  return Object.freeze({
    plan,
    encodeFilter: `apad,atrim=start_sample=0:end_sample=${plan.targetSamples},asetpts=PTS-STARTPTS`,
    // FFmpeg <= 8.1 的 mov 解复用器仅按 elst.media_time 跳过首部 preroll，不按 elst.segment_duration 裁除末帧补零，解码侧显式截断至 targetSamples 保证跨版本 0 尾缀。
    containerDecodeTrimFilter: `atrim=start_sample=0:end_sample=${plan.targetSamples},asetpts=PTS-STARTPTS`,
    decodeTrimFilter: `atrim=start_sample=${plan.trimStartSample}:end_sample=${plan.trimEndSample},asetpts=PTS-STARTPTS`,
  });
}

/** 零尾缀硬断言：解码或封装后样本数与目标样本数误差必须严格为 0，尾缀 > 0、截断 < 0 或非法 preroll 一律 fail-closed */
export function assertZeroAacTail({ actualSamples, targetSamples, aacPrerollSamples = AAC_PREROLL_SAMPLES } = {}) {
  let preroll;
  try {
    preroll = normalizeAacPrerollSamples(aacPrerollSamples);
  } catch (err) {
    throw invalid(err.message, '/aacPrerollSamples', aacPrerollSamples);
  }
  if (typeof targetSamples !== 'number' || !Number.isSafeInteger(targetSamples) || targetSamples <= 0) {
    throw invalid('targetSamples 必须是正安全整数', '/targetSamples', targetSamples);
  }
  if (typeof actualSamples !== 'number' || !Number.isSafeInteger(actualSamples) || actualSamples < 0) {
    throw invalid('actualSamples 必须是非负安全整数', '/actualSamples', actualSamples);
  }
  const tailErrorSamples = actualSamples - targetSamples;
  if (tailErrorSamples !== 0) {
    throw new CoreError({
      code: 'VERIFY_DELIVERY',
      path: '/audio/aacPrerollSamples',
      received: { actualSamples, targetSamples, tailErrorSamples, aacPrerollSamples: preroll },
      expected: `tailErrorSamples === 0（精确 ${targetSamples} 样本）`,
      message: `AAC 零尾缀门禁失败：实测 ${actualSamples} 样本，目标 ${targetSamples} 样本，尾缀误差 ${tailErrorSamples} 样本`,
    });
  }
  return Object.freeze({ ok: true, actualSamples, targetSamples, aacPrerollSamples: preroll, tailErrorSamples: 0 });
}

/**
 * 计算容器封装参数。
 * opts.colorSpace 默认 bt709：强制 scale 做 full→tv 范围 + bt709 矩阵转换并写齐 4 项 VUI 标签；
 * opts.targetSamples 给定后按 AAC preroll 计划做精确样本裁剪（零尾缀）；
 * opts.targetDurationSec 给定后，音轨以 apad + atrim 精确对齐目标时长，替代会静默截断视频的裸 -shortest。
 */
export function containerCodecArgs(ext, tempOut, encoders, audioInputPath = null, audioRate = 48000, opts = {}) {
  const { colorSpace = 'bt709', targetDurationSec = null, targetSamples = null, aacPrerollSamples } = opts ?? {};
  if (aacPrerollSamples !== undefined) {
    try { normalizeAacPrerollSamples(aacPrerollSamples); }
    catch (err) { throw invalid(err.message, '/aacPrerollSamples', aacPrerollSamples); }
  }
  const sampleTrim = (targetSamples !== null && targetSamples !== undefined)
    ? buildAacPrerollTrimArgs(targetSamples, { aacPrerollSamples: aacPrerollSamples ?? AAC_PREROLL_SAMPLES, sampleRate: audioRate })
    : null;
  const audioAlign = (codecArgs) => {
    if (sampleTrim) return [...codecArgs, '-af', sampleTrim.encodeFilter];
    if (targetDurationSec === null || targetDurationSec === undefined) return [...codecArgs, '-shortest'];
    return [...codecArgs, '-af', `apad,atrim=end=${targetDurationSec}`];
  };
  const audioInArgs = audioInputPath ? ['-f', 'wav', '-i', audioInputPath, '-map', '0:v:0', '-map', '1:a:0'] : [];
  if (ext === '.webm') {
    if (!encoders.vp) throw envMissing('ENV_FFMPEG_MISSING', 'ffmpeg 缺少 libvpx 编码器，无法封装 WebM', '/out', ext);
    let audioCodec = [];
    if (audioInputPath) {
      if (!encoders.webmAudio) throw envMissing('ENV_FFMPEG_MISSING', 'ffmpeg 缺少 libopus/libvorbis 编码器，无法封装含音轨 WebM', '/out', ext);
      const opusRate = encoders.webmAudio === 'libopus' && !OPUS_NATIVE_RATES.has(Math.round(audioRate)) ? ['-ar', '48000'] : [];
      audioCodec = audioAlign(['-c:a', encoders.webmAudio, '-b:a', '192k', ...opusRate]);
    }
    return [...audioInArgs, '-c:v', encoders.vp, '-pix_fmt', 'yuv420p', '-b:v', '1M', ...audioCodec, '-f', 'webm', '-y', tempOut];
  }
  // Fail-Closed：找不到 H.264 编码器直接报错，绝不静默降级 mpeg4（VUI 与交付门全部失效）。
  if (!encoders.h264) throw envMissing('ENV_FFMPEG_MISSING', 'ffmpeg 缺少可用 H.264 编码器（libx264/libopenh264），无法封装 ' + ext + '（不降级 mpeg4）', '/out', ext);
  let audioCodec = [];
  if (audioInputPath) {
    if (!encoders.aac) throw envMissing('ENV_FFMPEG_MISSING', 'ffmpeg 缺少 AAC 编码器，无法封装含音轨容器', '/out', ext);
    audioCodec = audioAlign(['-c:a', encoders.aac, '-b:a', '192k']);
  }
  const format = ext === '.mkv' ? 'matroska' : ext === '.mov' ? 'mov' : 'mp4';
  const faststart = (format === 'mp4' || format === 'mov') ? ['-movflags', '+faststart'] : [];
  const tune = encoders.h264 === 'libx264' ? ['-crf', '18', '-preset', 'ultrafast', '-bf', '0'] : [];
  // BT.709 TV VUI Parity：像素（scale 真转换）与标签（setparams + 编码器级）一起写，缺一不可（FFmpeg 8 实测只写标签会丢 primaries/trc）。
  const bt709 = colorSpace === 'bt709' ? [
    '-vf', 'scale=in_range=full:out_range=tv:out_color_matrix=bt709,setparams=range=tv:color_primaries=bt709:color_trc=bt709:colorspace=bt709',
    '-color_range', 'tv', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709',
  ] : [];
  return [...audioInArgs, '-c:v', encoders.h264, '-pix_fmt', 'yuv420p', ...bt709, ...tune, ...audioCodec, ...faststart, '-f', format, '-y', tempOut];
}

function clampUnitFinite(v) {
  assertFinitePixelValue(v, '/pixels');
  return v <= 0 ? 0 : v >= 1 ? 1 : v;
}

function linearU8ToSrgbFloat(v, linear) {
  const c = clampUnitFinite(v);
  return linear ? linearToSrgbChannel(c) : c;
}

function mapFloatRgb(r, g, b, linear, displayReferred) {
  if (!linear) return [clampUnitFinite(r), clampUnitFinite(g), clampUnitFinite(b)];
  if (displayReferred) {
    return [
      linearToSrgbChannel(clampUnitFinite(r)),
      linearToSrgbChannel(clampUnitFinite(g)),
      linearToSrgbChannel(clampUnitFinite(b)),
    ];
  }
  return agxEval([r, g, b], { look: 'mhc', encodeSrgb: true });
}

export function packetToMuxBytes(packet, targetPixFmt) {
  if (!packet || typeof packet !== 'object') {
    throw invalid('packet 必须是帧对象', '/packet', packet);
  }
  if (packet.colorRef !== undefined && packet.colorRef !== 'scene' && packet.colorRef !== 'display') {
    throw invalid('colorRef 必须是 scene 或 display', '/colorRef', packet.colorRef);
  }
  if (packet.format !== 'rgba8' && packet.format !== 'rgba16f' && packet.format !== 'gbrpf32le') {
    throw invalid(`不支持流式封装像素格式 ${packet.format}`, '/format', packet.format);
  }
  assertFinitePixels(packet.format, packet.pixels, '/pixels', { width: packet.width, height: packet.height });
  const count = packet.width * packet.height;
  const linear = packet.colorSpace === 'linear-rec709';
  const displayReferred = packet.colorRef === 'display';
  if (targetPixFmt === 'rgba') {
    if (packet.format === 'rgba8') {
      const bytes = Buffer.from(packet.pixels.buffer, packet.pixels.byteOffset, count * 4);
      if (!linear) return bytes;
      const encoded = Buffer.from(bytes);
      for (let i = 0; i < encoded.length; i += 4) {
        for (let c = 0; c < 3; c++) encoded[i + c] = Math.round(linearU8ToSrgbFloat(bytes[i + c] / 255, true) * 255);
      }
      return encoded;
    }
    const out = Buffer.allocUnsafe(count * 4);
    if (packet.format === 'rgba16f') {
      for (let i = 0; i < count; i++) {
        const o = i * 4;
        const [sr, sg, sb] = mapFloatRgb(
          float16ToFloat32(packet.pixels[o]),
          float16ToFloat32(packet.pixels[o + 1]),
          float16ToFloat32(packet.pixels[o + 2]),
          linear,
          displayReferred,
        );
        out[o] = Math.round(sr * 255);
        out[o + 1] = Math.round(sg * 255);
        out[o + 2] = Math.round(sb * 255);
        out[o + 3] = Math.round(clampUnitFinite(float16ToFloat32(packet.pixels[o + 3])) * 255);
      }
      return out;
    }
    if (packet.format === 'gbrpf32le') {
      const planeB = count, planeR = count * 2;
      for (let i = 0; i < count; i++) {
        const o = i * 4;
        const [sr, sg, sb] = mapFloatRgb(packet.pixels[planeR + i], packet.pixels[i], packet.pixels[planeB + i], linear, displayReferred);
        out[o] = Math.round(sr * 255);
        out[o + 1] = Math.round(sg * 255);
        out[o + 2] = Math.round(sb * 255);
        out[o + 3] = 255;
      }
      return out;
    }
  } else if (targetPixFmt === 'gbrpf32le') {
    const planar = new Float32Array(count * 3);
    if (packet.format === 'gbrpf32le') {
      const planeB = count, planeR = count * 2;
      for (let i = 0; i < count; i++) {
        const [sr, sg, sb] = mapFloatRgb(packet.pixels[planeR + i], packet.pixels[i], packet.pixels[planeB + i], linear, displayReferred);
        planar[i] = sg;
        planar[planeB + i] = sb;
        planar[planeR + i] = sr;
      }
      return Buffer.from(planar.buffer, planar.byteOffset, planar.byteLength);
    }
    if (packet.format === 'rgba16f') {
      for (let i = 0; i < count; i++) {
        const o = i * 4;
        const [sr, sg, sb] = mapFloatRgb(
          float16ToFloat32(packet.pixels[o]),
          float16ToFloat32(packet.pixels[o + 1]),
          float16ToFloat32(packet.pixels[o + 2]),
          linear,
          displayReferred,
        );
        planar[i] = sg;
        planar[count + i] = sb;
        planar[count * 2 + i] = sr;
      }
      return Buffer.from(planar.buffer, planar.byteOffset, planar.byteLength);
    }
    if (packet.format === 'rgba8') {
      for (let i = 0; i < count; i++) {
        const o = i * 4;
        planar[i] = linearU8ToSrgbFloat(packet.pixels[o + 1] / 255, linear);
        planar[count + i] = linearU8ToSrgbFloat(packet.pixels[o + 2] / 255, linear);
        planar[count * 2 + i] = linearU8ToSrgbFloat(packet.pixels[o] / 255, linear);
      }
      return Buffer.from(planar.buffer, planar.byteOffset, planar.byteLength);
    }
  }
  throw invalid(`不支持流式封装像素格式 ${packet.format}`, '/format', packet.format);
}
