// 北冥引擎 · 像素解码（rgba8 / rgba16f / gbrpf32le）、WAV/MP4 检查、拍点计算与逐帧 Diff。
// SPDX-License-Identifier: MIT
import { createHash } from 'node:crypto';
import { measureLoudness, truePeakDb, parseRational } from '../../packages/audio/index.mjs';
import { CoreError } from '../kernel/errors.mjs';
import { assertFinitePixels, assertFinitePixelValue } from '../kernel/spi.mjs';
import { invalid } from './errors-helper.mjs';

export function hashBytes(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

/** IEEE 754 binary16 位型转 float32。 */
export function float16ToFloat32(bits) {
  const sign = (bits & 0x8000) ? -1 : 1;
  const exp = (bits >>> 10) & 0x1f;
  const frac = bits & 0x03ff;
  if (exp === 0) return sign * (frac / 1024) * 2 ** -14;
  if (exp === 0x1f) return frac === 0 ? sign * Infinity : NaN;
  return sign * (1 + frac / 1024) * 2 ** (exp - 15);
}

function arrayToPixelView(format, raw) {
  if (format === 'rgba16f' || format === 'rgba8') {
    const max = format === 'rgba16f' ? 0xffff : 255;
    const out = format === 'rgba16f' ? new Uint16Array(raw.length) : new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) {
      if (!(i in raw)) {
        throw new CoreError({ code: 'INVALID_VALUE', path: `/pixels/${i}`, received: 'empty', expected: `0..${max} 的有限整数` });
      }
      const v = raw[i];
      if (typeof v === 'number' && !Number.isFinite(v)) assertFinitePixelValue(v, `/pixels/${i}`);
      if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > max) {
        throw new CoreError({ code: 'INVALID_VALUE', path: `/pixels/${i}`, received: String(v), expected: `0..${max} 的有限整数` });
      }
      out[i] = v;
    }
    return out;
  }
  if (format === 'gbrpf32le' || format === 'rgba32f') {
    const out = new Float32Array(raw.length);
    for (let i = 0; i < raw.length; i++) {
      if (!(i in raw) || typeof raw[i] !== 'number') {
        throw new CoreError({ code: 'INVALID_VALUE', path: `/pixels/${i}`, received: i in raw ? String(raw[i]) : 'empty', expected: '有限浮点数值' });
      }
      assertFinitePixelValue(raw[i], `/pixels/${i}`);
      out[i] = raw[i];
    }
    return out;
  }
  throw invalid(`不支持的像素格式 ${format}`, '/format', format);
}

/** 把 TypedArray / JSON Array / base64 解为严格匹配格式的对应像素视图并强校视图类型、对齐、最小长度与有限性。 */
export function normalizePixels(frame) {
  if (!frame) return null;
  const format = frame.format ?? 'rgba8';
  const raw = frame.pixels;
  let view;
  if (raw !== undefined && raw !== null) {
    if (ArrayBuffer.isView(raw)) {
      view = raw;
    } else if (Array.isArray(raw)) {
      view = arrayToPixelView(format, raw);
    } else {
      throw invalid('pixels 必须是匹配格式的 TypedArray 或数组', '/pixels', typeof raw);
    }
  } else if (typeof frame.pixelsBase64 === 'string') {
    const buf = Buffer.from(frame.pixelsBase64, 'base64');
    if (format === 'rgba16f') {
      if (buf.byteLength % 2 !== 0) throw invalid('rgba16f base64 字节长度必须是 2 的整数倍', '/pixelsBase64', buf.byteLength);
      const ab = new ArrayBuffer(buf.byteLength);
      new Uint8Array(ab).set(buf);
      view = new Uint16Array(ab);
    } else if (format === 'gbrpf32le' || format === 'rgba32f') {
      if (buf.byteLength % 4 !== 0) throw invalid(`${format} base64 字节长度必须是 4 的整数倍`, '/pixelsBase64', buf.byteLength);
      const ab = new ArrayBuffer(buf.byteLength);
      new Uint8Array(ab).set(buf);
      view = new Float32Array(ab);
    } else if (format === 'rgba8') {
      const out = new Uint8Array(buf.byteLength);
      out.set(buf);
      view = out;
    } else {
      throw invalid(`不支持的像素格式 ${format}`, '/format', format);
    }
  } else {
    return null;
  }
  const hasDims = Object.hasOwn(frame, 'width') || Object.hasOwn(frame, 'height');
  return assertFinitePixels(format, view, '/pixels', hasDims ? { width: frame.width, height: frame.height } : undefined);
}

export function pixelHash(frame) {
  if (typeof frame?.sha256 === 'string' && frame.sha256.length > 0) return frame.sha256;
  const view = normalizePixels(frame);
  if (!view) return hashBytes(Buffer.alloc(0));
  return hashBytes(Buffer.from(view.buffer, view.byteOffset, view.byteLength));
}

/** 将任意支持格式像素解码为归一化 RGBA Float64 平面（r, g, b, a 各长 count）；错位视图、截断短缓冲与非有限值全部 Fail-Closed。 */
function decodeFrameRgba(frame) {
  const view = normalizePixels(frame);
  if (!view) return null;
  const format = frame.format ?? 'rgba8';
  assertFinitePixels(format, view, '/pixels', { width: frame.width, height: frame.height });
  const width = frame.width, height = frame.height, count = width * height;
  const r = new Float64Array(count), g = new Float64Array(count), b = new Float64Array(count), a = new Float64Array(count);
  if (format === 'rgba8') {
    for (let i = 0; i < count; i++) {
      const o = i * 4;
      r[i] = view[o] / 255;
      g[i] = view[o + 1] / 255;
      b[i] = view[o + 2] / 255;
      a[i] = view[o + 3] / 255;
    }
  } else if (format === 'rgba16f') {
    for (let i = 0; i < count; i++) {
      const o = i * 4;
      r[i] = float16ToFloat32(view[o]);
      g[i] = float16ToFloat32(view[o + 1]);
      b[i] = float16ToFloat32(view[o + 2]);
      a[i] = float16ToFloat32(view[o + 3]);
    }
  } else if (format === 'gbrpf32le') {
    const planeB = count, planeR = count * 2;
    for (let i = 0; i < count; i++) {
      g[i] = view[i];
      b[i] = view[planeB + i];
      r[i] = view[planeR + i];
      a[i] = 1;
    }
  } else if (format === 'rgba32f') {
    for (let i = 0; i < count; i++) {
      const o = i * 4;
      r[i] = view[o];
      g[i] = view[o + 1];
      b[i] = view[o + 2];
      a[i] = view[o + 3];
    }
  } else {
    throw invalid(`不支持的像素格式 ${format}`, '/format', format);
  }
  return { r, g, b, a, count, hasAlpha: format !== 'gbrpf32le' };
}

export function exposure(packet) {
  const decoded = decodeFrameRgba(packet);
  if (!decoded || decoded.count === 0) {
    return { meanLuma: 0, clippedHighRatio: 0, clippedLowRatio: 1, isBlack: true };
  }
  const { r, g, b, count } = decoded;
  let sum = 0, high = 0, low = 0;
  for (let i = 0; i < count; i++) {
    const luma = 0.2126 * r[i] + 0.7152 * g[i] + 0.0722 * b[i];
    sum += luma;
    if (luma >= 0.98) high++;
    if (luma <= 0.02) low++;
  }
  const meanLuma = sum / count;
  return { meanLuma, clippedHighRatio: high / count, clippedLowRatio: low / count, isBlack: meanLuma < 0.005 };
}

export function spatialMeta(packet) {
  const telemetry = packet.telemetry ?? {};
  return {
    bbox2d: telemetry.entities?.[0]?.bbox2d ?? [0, 0, packet.width, packet.height],
    textBoxes: (telemetry.texts ?? []).map((text) => text.bbox2d ?? text),
    exposure: exposure(packet),
  };
}

export function wavInfo(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 12) {
    throw invalid('WAV 文件长度不足，至少需要 12 字节 RIFF/WAVE 头', '/target', bytes?.length ?? 0);
  }
  if (bytes.toString('ascii', 0, 4) !== 'RIFF' || bytes.toString('ascii', 8, 12) !== 'WAVE') {
    throw invalid('不是 RIFF/WAVE 文件', '/target');
  }
  let at = 12, format = null, pcm = null;
  while (at + 8 <= bytes.length) {
    const size = bytes.readUInt32LE(at + 4);
    const type = bytes.toString('ascii', at, at + 4);
    const bodyStart = at + 8;
    const bodyEnd = bodyStart + size;
    if (type === 'fmt ') {
      if (size < 16 || bodyStart + 16 > bytes.length) {
        throw invalid('WAV fmt 块被截断，至少需要 16 字节', '/target', Math.min(size, bytes.length - bodyStart));
      }
      const codec = bytes.readUInt16LE(bodyStart);
      const channels = bytes.readUInt16LE(bodyStart + 2);
      const sampleRate = bytes.readUInt32LE(bodyStart + 4);
      const bits = bytes.readUInt16LE(bodyStart + 14);
      format = { codec, channels, sampleRate, bits };
    } else if (type === 'data') {
      if (bodyEnd > bytes.length) {
        throw invalid('WAV data 块被截断，实际字节不足声明长度', '/target', { declared: size, actual: bytes.length - bodyStart });
      }
      pcm = bytes.subarray(bodyStart, bodyEnd);
    }
    const step = 8 + size + (size & 1);
    if (step <= 0) break;
    at += step;
  }
  if (!format || !pcm) throw invalid('WAV 缺少 fmt 或 data 块', '/target');
  const validCodec = (format.codec === 1 && (format.bits === 16 || format.bits === 32))
    || (format.codec === 3 && format.bits === 32);
  if (!validCodec) {
    throw invalid('WAV 仅支持 PCM16/PCM32 (codec=1) 或 IEEE Float32 (codec=3)', '/target', { codec: format.codec, bits: format.bits });
  }
  if (format.channels !== 2 || format.sampleRate <= 0) {
    throw invalid('WAV 必须是有效正采样率的双声道立体声', '/target', { channels: format.channels, sampleRate: format.sampleRate });
  }
  const bytesPerSample = format.bits / 8;
  const frameStride = bytesPerSample * 2;
  if (pcm.length % frameStride !== 0) {
    throw invalid('WAV data 块长度不是立体声采样帧的整数倍', '/target', pcm.length);
  }
  const sampleCount = pcm.length / frameStride;
  const left = new Float32Array(sampleCount), right = new Float32Array(sampleCount);
  for (let i = 0; i < sampleCount; i++) {
    for (let c = 0; c < 2; c++) {
      const offset = (i * 2 + c) * bytesPerSample;
      const sample = format.bits === 16
        ? pcm.readInt16LE(offset) / 32768
        : format.codec === 3 ? pcm.readFloatLE(offset) : pcm.readInt32LE(offset) / 2147483648;
      (c ? right : left)[i] = sample;
    }
  }
  return { left, right, sampleRate: format.sampleRate, channels: 2 };
}

const SYNC_TOLERANCE_MS = 50;
const TIGHT_ONSET_WINDOW_SEC = 0.05;
const EXTENDED_ONSET_WINDOW_SEC = 0.5;
const BURST_REFRACTORY_SEC = 0.02;

function detectDiscreteOnset(audio, expectedSample, windowSec = TIGHT_ONSET_WINDOW_SEC) {
  const n = audio?.left?.length ?? 0;
  if (!n || !Number.isFinite(audio.sampleRate) || audio.sampleRate <= 0) return null;
  const radius = Math.max(1, Math.round(audio.sampleRate * windowSec));
  const lo = Math.max(0, expectedSample - radius);
  const hi = Math.min(n - 1, expectedSample + radius);
  if (lo > hi) return null;
  let peak = 0, sumSq = 0;
  const len = hi - lo + 1;
  for (let i = lo; i <= hi; i++) {
    const amp = Math.max(Math.abs(audio.left[i]), Math.abs(audio.right[i]));
    if (amp > peak) peak = amp;
    sumSq += amp * amp;
  }
  const rms = Math.sqrt(sumSq / len);
  if (peak < 1e-4 || peak <= rms * 3) return null;
  const threshold = peak * 0.5;
  const refractory = Math.max(1, Math.round(audio.sampleRate * BURST_REFRACTORY_SEC));
  let bestOnset = null;
  let bestDist = Infinity;
  let lastBurstStart = -Infinity;
  for (let i = lo; i <= hi; i++) {
    const amp = Math.max(Math.abs(audio.left[i]), Math.abs(audio.right[i]));
    if (amp >= threshold) {
      if (i - lastBurstStart >= refractory) {
        const dist = Math.abs(i - expectedSample);
        if (dist < bestDist) {
          bestDist = dist;
          bestOnset = i;
        }
      }
      lastBurstStart = i;
    }
  }
  return bestOnset;
}

/** 基于真实 sampleIndex / fps 与音轨对齐（或离散瞬态检测）计算拍点误差，不盲目回读输入 errorMs；真实 PCM 漏音/失配绝不静默回退 0ms。 */
export function beatsFor(target, plan, audio = null) {
  if (Array.isArray(target?.beats?.errorsMs) && target.beats.measured === true) {
    const errors = target.beats.errorsMs.map((v) => (v === null ? null : Number(v)));
    const hasNull = errors.some((v) => v === null || !Number.isFinite(v));
    const unmatchedEvents = Array.isArray(target.beats.unmatchedEvents) ? target.beats.unmatchedEvents : [];
    const maxErrorMs = (hasNull || unmatchedEvents.length > 0) ? null : (errors.length ? Math.max(...errors.map(Math.abs)) : 0);
    const aligned = !hasNull && unmatchedEvents.length === 0 && (maxErrorMs ?? Infinity) <= SYNC_TOLERANCE_MS;
    return { maxErrorMs, errorsMs: errors, unmatchedEvents, aligned };
  }
  const events = Array.isArray(plan?.events) ? plan.events.filter((ev) => ev?.audio) : [];
  if (!events.length || !plan?.output?.fps) {
    return { maxErrorMs: 0, errorsMs: [], unmatchedEvents: [], aligned: true };
  }
  const { num, den } = parseRational(plan.output.fps);
  const planRate = plan.audioPlan?.sampleRate ?? audio?.sampleRate ?? 48000;
  const tracks = Array.isArray(plan.audioPlan?.tracks) ? plan.audioPlan.tracks : [];
  const unmatchedEvents = [];
  const errorsMs = events.map((ev) => {
    const framePos = Number(ev.frame ?? ev.at ?? 0) + Number(ev.sub ?? 0);
    const expectedSec = (framePos * den) / num;
    if (audio) {
      const expectedSample = Math.round(expectedSec * audio.sampleRate);
      const onset = detectDiscreteOnset(audio, expectedSample, TIGHT_ONSET_WINDOW_SEC)
        ?? detectDiscreteOnset(audio, expectedSample, EXTENDED_ONSET_WINDOW_SEC);
      if (onset !== null) return (onset / audio.sampleRate - expectedSec) * 1000;
      unmatchedEvents.push({ id: ev.id, frame: framePos, expectedSec });
      return null;
    }
    const matchedTrack = ev.audio?.file ? tracks.find((t) => t.path === ev.audio.file) : null;
    const rawSample = matchedTrack?.sampleIndex ?? ev.sampleIndex;
    if (rawSample !== undefined && rawSample !== null) {
      const sampleNum = typeof rawSample === 'bigint' ? Number(rawSample) : Number(rawSample);
      if (Number.isFinite(sampleNum)) return (sampleNum / planRate - expectedSec) * 1000;
    }
    return 0;
  });
  if (unmatchedEvents.length > 0) {
    return { maxErrorMs: null, errorsMs, unmatchedEvents, aligned: false };
  }
  const maxErrorMs = errorsMs.length ? Math.max(...errorsMs.map(Math.abs)) : 0;
  return { maxErrorMs, errorsMs, unmatchedEvents, aligned: maxErrorMs <= SYNC_TOLERANCE_MS };
}

export function videoInfo(frames, plan) {
  const list = Array.isArray(frames) ? frames : [];
  const hashes = list.map((frame) => pixelHash(frame));
  const blackFrames = list.filter((frame) => {
    const view = normalizePixels(frame);
    if (view) {
      assertFinitePixels(frame?.format ?? 'rgba8', view, '/pixels', { width: frame?.width, height: frame?.height });
    }
    const exp = frame?.meta?.exposure ?? (view ? exposure(frame) : null);
    return Boolean(exp?.isBlack);
  }).map((frame) => frame.frame);
  const freezeFrames = list.filter((frame, i) => i > 0 && hashes[i] === hashes[i - 1]).map((frame) => frame.frame);
  return {
    blackFrames,
    freezeFrames,
    cuts: plan?.shots?.slice(1).map((shot) => shot.in) ?? [],
    frameHashes: hashes,
    contentHash: hashBytes(hashes.join(':')),
  };
}

export function audioInfo(audio) {
  if (!audio) return { lufs: null, truePeakDbtp: null, sampleRate: null, channels: 0 };
  const measured = measureLoudness(audio.left, audio.right, { sampleRate: audio.sampleRate });
  const peak = Number.isFinite(measured.truePeak) ? measured.truePeak : truePeakDb(audio.left, audio.right);
  return { lufs: measured.integrated, truePeakDbtp: peak, sampleRate: audio.sampleRate, channels: 2 };
}

export function paramChanges(a, b, at = '', out = []) {
  if (Object.is(a, b)) return out;
  if (a && b && typeof a === 'object' && typeof b === 'object' && !ArrayBuffer.isView(a) && !ArrayBuffer.isView(b)) {
    for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) paramChanges(a[key], b[key], `${at}/${key}`, out);
  } else {
    out.push({ path: at, before: a ?? null, after: b ?? null });
  }
  return out;
}

function windowSsim(a, b, width, height, range = 1) {
  const c1 = (0.01 * range) ** 2, c2 = (0.03 * range) ** 2;
  let sum = 0, windows = 0;
  for (let top = 0; top < height; top += 8) {
    for (let left = 0; left < width; left += 8) {
      const right = Math.min(width, left + 8), bottom = Math.min(height, top + 8), n = (right - left) * (bottom - top);
      let ma = 0, mb = 0, va = 0, vb = 0, cov = 0;
      for (let y = top; y < bottom; y++) for (let x = left; x < right; x++) { ma += a[y * width + x]; mb += b[y * width + x]; }
      ma /= n; mb /= n;
      for (let y = top; y < bottom; y++) for (let x = left; x < right; x++) {
        const da = a[y * width + x] - ma, db = b[y * width + x] - mb;
        va += da * da; vb += db * db; cov += da * db;
      }
      const den = Math.max(1, n - 1);
      va /= den; vb /= den; cov /= den;
      const denom = (ma * ma + mb * mb + c1) * (va + vb + c2);
      const val = denom > 0 ? ((2 * ma * mb + c1) * (2 * cov + c2)) / denom : 1;
      sum += Number.isFinite(val) ? Math.max(0, Math.min(1, val)) : 0;
      windows++;
    }
  }
  return windows ? Math.max(0, Math.min(1, sum / windows)) : 0;
}

/** 带符号 IEC 61966-2-1 sRGB EOTF：将 sRGB 归一化通道转到线性光空间。 */
export function srgbToLinear(c) {
  const sign = c < 0 ? -1 : 1;
  const v = Math.abs(c);
  return sign * (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
}

/** 帧的有效色彩空间：未显式标注时按 rgba16f -> linear-rec709、其余 -> srgb 推断。 */
export function effectiveColorSpace(frame) {
  return frame?.colorSpace ?? (frame?.format === 'rgba16f' ? 'linear-rec709' : 'srgb');
}

export function compareFrameMetrics(a, b) {
  const da = decodeFrameRgba(a), db = decodeFrameRgba(b);
  if (a.width !== b.width || a.height !== b.height) return { psnr: 0, ssim: 0, identical: false };
  const csA = effectiveColorSpace(a);
  const csB = effectiveColorSpace(b);
  if (!da || !db) {
    const sameHash = Boolean(csA === csB && a.sha256 && b.sha256 && a.sha256 === b.sha256);
    return sameHash ? { psnr: Infinity, ssim: 1, identical: true } : { psnr: 0, ssim: 0, identical: false };
  }
  if (csA !== csB) {
    if (csA === 'srgb') {
      for (let i = 0; i < da.count; i++) {
        da.r[i] = srgbToLinear(da.r[i]);
        da.g[i] = srgbToLinear(da.g[i]);
        da.b[i] = srgbToLinear(da.b[i]);
      }
    }
    if (csB === 'srgb') {
      for (let i = 0; i < db.count; i++) {
        db.r[i] = srgbToLinear(db.r[i]);
        db.g[i] = srgbToLinear(db.g[i]);
        db.b[i] = srgbToLinear(db.b[i]);
      }
    }
  }
  const n = da.count, channels = (da.hasAlpha || db.hasAlpha) ? 4 : 3;
  let mse = 0, maxPeak = 1, alphaDiff = false;
  const la = new Float64Array(n), lb = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const dr = da.r[i] - db.r[i], dg = da.g[i] - db.g[i], dbb = da.b[i] - db.b[i], dal = da.a[i] - db.a[i];
    mse += dr * dr + dg * dg + dbb * dbb + (channels === 4 ? dal * dal : 0);
    if (dal !== 0) alphaDiff = true;
    const localMax = Math.max(Math.abs(da.r[i]), Math.abs(da.g[i]), Math.abs(da.b[i]), Math.abs(db.r[i]), Math.abs(db.g[i]), Math.abs(db.b[i]));
    if (localMax > maxPeak) maxPeak = localMax;
    la[i] = 0.2126 * da.r[i] + 0.7152 * da.g[i] + 0.0722 * da.b[i];
    lb[i] = 0.2126 * db.r[i] + 0.7152 * db.g[i] + 0.0722 * db.b[i];
  }
  mse /= n * channels;
  if (mse === 0) return { psnr: Infinity, ssim: 1, identical: true };
  const lumaSsim = windowSsim(la, lb, a.width, a.height, maxPeak);
  const ssim = alphaDiff ? 0.75 * lumaSsim + 0.25 * windowSsim(da.a, db.a, a.width, a.height, 1) : lumaSsim;
  return { psnr: 10 * Math.log10((maxPeak * maxPeak) / mse), ssim, identical: false };
}

function sampleAt(buf, rate, t) {
  const pos = t * rate;
  const idx = Math.floor(pos);
  if (idx < 0 || idx >= buf.length) return 0;
  const s0 = buf[idx];
  const s1 = idx + 1 < buf.length ? buf[idx + 1] : 0;
  return s0 + (s1 - s0) * (pos - idx);
}

export function audioDelta(a, b) {
  if (!a || !b) return a || b ? Infinity : 0;
  const rateA = a.sampleRate ?? 48000, rateB = b.sampleRate ?? 48000;
  if (!Number.isFinite(rateA) || rateA <= 0 || !Number.isFinite(rateB) || rateB <= 0) return Infinity;
  let max = 0;
  for (const ch of ['left', 'right']) {
    const la = a[ch] ?? [], lb = b[ch] ?? [];
    if (rateA === rateB) {
      for (let i = 0; i < Math.max(la.length, lb.length); i++) {
        max = Math.max(max, Math.abs((la[i] ?? 0) - (lb[i] ?? 0)));
      }
      continue;
    }
    const refRate = Math.max(rateA, rateB);
    const steps = Math.ceil(Math.max(la.length / rateA, lb.length / rateB) * refRate);
    for (let i = 0; i < steps; i++) {
      const t = i / refRate;
      max = Math.max(max, Math.abs(sampleAt(la, rateA, t) - sampleAt(lb, rateB, t)));
    }
  }
  return max;
}
