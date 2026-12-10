// 北冥引擎 · FFmpeg 容器编码探测、音频 WAV 序列化与异构像素格式归一化转换。
// SPDX-License-Identifier: MIT
import { spawnSync } from 'node:child_process';
import { envMissing, invalid } from './errors-helper.mjs';
import { float16ToFloat32 } from './media-inspect.mjs';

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
      : /^\s*V\S+\s+libopenh264\b/m.test(text) ? 'libopenh264'
        : /^\s*V\S+\s+mpeg4\b/m.test(text) ? 'mpeg4' : null,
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

export function containerCodecArgs(ext, tempOut, encoders, audioInputPath = null, audioRate = 48000) {
  const audioInArgs = audioInputPath ? ['-f', 'wav', '-i', audioInputPath, '-map', '0:v:0', '-map', '1:a:0'] : [];
  if (ext === '.webm') {
    if (!encoders.vp) throw envMissing('ENV_FFMPEG_MISSING', 'ffmpeg 缺少 libvpx 编码器，无法封装 WebM', '/out', ext);
    let audioCodec = [];
    if (audioInputPath) {
      if (!encoders.webmAudio) throw envMissing('ENV_FFMPEG_MISSING', 'ffmpeg 缺少 libopus/libvorbis 编码器，无法封装含音轨 WebM', '/out', ext);
      const opusRate = encoders.webmAudio === 'libopus' && !OPUS_NATIVE_RATES.has(Math.round(audioRate)) ? ['-ar', '48000'] : [];
      audioCodec = ['-c:a', encoders.webmAudio, '-b:a', '192k', ...opusRate, '-shortest'];
    }
    return [...audioInArgs, '-c:v', encoders.vp, '-pix_fmt', 'yuv420p', '-b:v', '1M', ...audioCodec, '-f', 'webm', '-y', tempOut];
  }
  if (!encoders.h264) throw envMissing('ENV_FFMPEG_MISSING', 'ffmpeg 缺少可用视频编码器（libx264/mpeg4）', '/out', ext);
  let audioCodec = [];
  if (audioInputPath) {
    if (!encoders.aac) throw envMissing('ENV_FFMPEG_MISSING', 'ffmpeg 缺少 AAC 编码器，无法封装含音轨容器', '/out', ext);
    audioCodec = ['-c:a', encoders.aac, '-b:a', '192k', '-shortest'];
  }
  const format = ext === '.mkv' ? 'matroska' : ext === '.mov' ? 'mov' : 'mp4';
  const faststart = (format === 'mp4' || format === 'mov') ? ['-movflags', '+faststart'] : [];
  const tune = encoders.h264 === 'libx264' ? ['-crf', '18', '-preset', 'ultrafast'] : [];
  return [...audioInArgs, '-c:v', encoders.h264, '-pix_fmt', 'yuv420p', ...tune, ...audioCodec, ...faststart, '-f', format, '-y', tempOut];
}

function clampUnit(v) {
  return Number.isFinite(v) ? (v <= 0 ? 0 : v >= 1 ? 1 : v) : 0;
}

function toSrgbFloat(v, linear) {
  const c = clampUnit(v);
  return linear ? clampUnit(c <= 0.0031308 ? 12.92 * c : 1.055 * (c ** (1 / 2.4)) - 0.055) : c;
}

function toSrgbByte(v, linear) {
  return Math.round(toSrgbFloat(v, linear) * 255);
}

export function packetToMuxBytes(packet, targetPixFmt) {
  const count = packet.width * packet.height;
  const linear = packet.colorSpace === 'linear-rec709';
  if (targetPixFmt === 'rgba') {
    if (packet.format === 'rgba8') {
      const bytes = Buffer.from(packet.pixels.buffer, packet.pixels.byteOffset, packet.pixels.byteLength);
      if (!linear) return bytes;
      const encoded = Buffer.from(bytes);
      for (let i = 0; i < encoded.length; i += 4) {
        for (let c = 0; c < 3; c++) encoded[i + c] = toSrgbByte(bytes[i + c] / 255, true);
      }
      return encoded;
    }
    const out = Buffer.allocUnsafe(count * 4);
    if (packet.format === 'rgba16f') {
      for (let i = 0; i < count; i++) {
        const o = i * 4;
        out[o] = toSrgbByte(float16ToFloat32(packet.pixels[o]), linear);
        out[o + 1] = toSrgbByte(float16ToFloat32(packet.pixels[o + 1]), linear);
        out[o + 2] = toSrgbByte(float16ToFloat32(packet.pixels[o + 2]), linear);
        out[o + 3] = toSrgbByte(float16ToFloat32(packet.pixels[o + 3]), false);
      }
      return out;
    }
    if (packet.format === 'gbrpf32le') {
      const planeB = count, planeR = count * 2;
      for (let i = 0; i < count; i++) {
        const o = i * 4;
        out[o] = toSrgbByte(packet.pixels[planeR + i], linear);
        out[o + 1] = toSrgbByte(packet.pixels[i], linear);
        out[o + 2] = toSrgbByte(packet.pixels[planeB + i], linear);
        out[o + 3] = 255;
      }
      return out;
    }
  } else if (targetPixFmt === 'gbrpf32le') {
    const planar = new Float32Array(count * 3);
    if (packet.format === 'gbrpf32le') {
      for (let i = 0; i < count * 3; i++) planar[i] = toSrgbFloat(packet.pixels[i], linear);
      return Buffer.from(planar.buffer, planar.byteOffset, planar.byteLength);
    }
    if (packet.format === 'rgba16f') {
      for (let i = 0; i < count; i++) {
        const o = i * 4;
        planar[i] = toSrgbFloat(float16ToFloat32(packet.pixels[o + 1]), linear);
        planar[count + i] = toSrgbFloat(float16ToFloat32(packet.pixels[o + 2]), linear);
        planar[count * 2 + i] = toSrgbFloat(float16ToFloat32(packet.pixels[o]), linear);
      }
      return Buffer.from(planar.buffer, planar.byteOffset, planar.byteLength);
    }
    if (packet.format === 'rgba8') {
      for (let i = 0; i < count; i++) {
        const o = i * 4;
        planar[i] = toSrgbFloat(packet.pixels[o + 1] / 255, linear);
        planar[count + i] = toSrgbFloat(packet.pixels[o + 2] / 255, linear);
        planar[count * 2 + i] = toSrgbFloat(packet.pixels[o] / 255, linear);
      }
      return Buffer.from(planar.buffer, planar.byteOffset, planar.byteLength);
    }
  }
  throw invalid(`不支持流式封装像素格式 ${packet.format}`, '/format', packet.format);
}
