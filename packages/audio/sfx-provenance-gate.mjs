// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
// 真音效库来源与声学物理门禁（禁 numpy 噪波/正弦手搓假音效；纯 JS WAV/PCM 解析 + 谱峰/平坦度/包络防伪，Fail-Closed）。

export const SFX_GATE_CODES = Object.freeze({
  INVALID_INPUT: 'SFX_INVALID_INPUT', ENV_UNAVAILABLE: 'SFX_ENV_UNAVAILABLE', STALE_REPORT: 'SFX_STALE_REPORT',
  SYNTHETIC_SOURCE_REJECTED: 'SFX_SYNTHETIC_SOURCE_REJECTED', PROVENANCE_MISSING: 'SFX_PROVENANCE_MISSING',
  CORRUPT_WAV: 'SFX_CORRUPT_WAV', ZERO_SAMPLES: 'SFX_ZERO_SAMPLES', SILENCE_DETECTED: 'SFX_SILENCE_DETECTED',
  PURE_TONE_DETECTED: 'SFX_PURE_TONE_DETECTED', FLAT_NOISE_DETECTED: 'SFX_FLAT_NOISE_DETECTED',
  ADVISORY_OVERRIDE_FORBIDDEN: 'SFX_ADVISORY_OVERRIDE_FORBIDDEN',
});

export const FORBIDDEN_SYNTH_SOURCE_KINDS = Object.freeze([
  'numpy_noise', 'numpy_sine', 'synthetic_noise', 'synthetic_tone',
  'white_noise_synth', 'sine_synth', 'procedural_placeholder', 'ai_placeholder',
]);

export const ALLOWED_REAL_SFX_SOURCE_KINDS = Object.freeze([
  'library', 'sfx_library', 'licensed_library', 'library_foley',
  'foley_recording', 'field_recording', 'studio_recording', 'cc0_library',
]);

export const DEFAULT_SFX_GATE_THRESHOLDS = Object.freeze({
  minRmsDbfs: -45, maxSingleToneDominance: 0.72, minEnvelopeModulationCv: 0.12,
  maxSpectralFlatnessForUnmodulated: 0.65, minDurationSec: 0.05,
});

const MIN_FFT_WINDOW = 64;
const FORBIDDEN_SET = new Set(FORBIDDEN_SYNTH_SOURCE_KINDS);
const ALLOWED_SOURCE_SET = new Set(ALLOWED_REAL_SFX_SOURCE_KINDS);
const SYNTH_PATTERN_RE = /(?:^|[^a-z0-9])(?:numpy|np\.random|np\.sin|scipy\.signal|synth(?:etic)?[_-]?(?:noise|tone)|white[_-]?noise[_-]?synth|sine[_-]?synth|procedural[_-]?placeholder|ai[_-]?placeholder)(?:$|[^a-z0-9])/i;
const HEX64_RE = /^[0-9a-f]{64}$/;
const splitCamel = (s) => s.replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2');
const normalizeSourceKind = (raw) => (typeof raw === 'string'
  ? splitCamel(raw.trim()).replace(/[-.\s/]+/g, '_').replace(/_+/g, '_').replace(/^_+|_+$/g, '').toLowerCase()
  : '');
const round = (v, d = 4) => (Number.isFinite(v) ? Math.round(v * 10 ** d) / 10 ** d : v);
const failResult = (errorCode, message, { metrics = null, provenance = null, advisory = null } = {}) => Object.freeze({
  status: 'FAIL',
  hardGate: Object.freeze({ verdict: 'fail', errorCode, reasons: Object.freeze([message]), metrics, provenance }),
  ...(advisory !== null ? { advisory } : {}),
});

/** 校验音效声学物理阈值有限性与物理边界，防 NaN/越界致硬闸静默失效。 */
function validateSfxThresholds(thresholds) {
  if (thresholds !== undefined && (thresholds === null || typeof thresholds !== 'object' || Array.isArray(thresholds))) {
    return { ok: false, errorCode: SFX_GATE_CODES.INVALID_INPUT, message: 'thresholds must be a plain object' };
  }
  const cfg = { ...DEFAULT_SFX_GATE_THRESHOLDS, ...(thresholds ?? {}) };
  const isFin = (v) => typeof v === 'number' && Number.isFinite(v);
  if (!isFin(cfg.minDurationSec) || cfg.minDurationSec <= 0) return { ok: false, errorCode: SFX_GATE_CODES.INVALID_INPUT, message: `invalid threshold minDurationSec: ${String(cfg.minDurationSec)}` };
  if (!isFin(cfg.minRmsDbfs) || cfg.minRmsDbfs > 0) return { ok: false, errorCode: SFX_GATE_CODES.INVALID_INPUT, message: `invalid threshold minRmsDbfs: ${String(cfg.minRmsDbfs)}` };
  if (!isFin(cfg.maxSingleToneDominance) || cfg.maxSingleToneDominance < 0 || cfg.maxSingleToneDominance > 1) return { ok: false, errorCode: SFX_GATE_CODES.INVALID_INPUT, message: `invalid threshold maxSingleToneDominance: ${String(cfg.maxSingleToneDominance)}` };
  if (!isFin(cfg.minEnvelopeModulationCv) || cfg.minEnvelopeModulationCv < 0) return { ok: false, errorCode: SFX_GATE_CODES.INVALID_INPUT, message: `invalid threshold minEnvelopeModulationCv: ${String(cfg.minEnvelopeModulationCv)}` };
  if (!isFin(cfg.maxSpectralFlatnessForUnmodulated) || cfg.maxSpectralFlatnessForUnmodulated < 0 || cfg.maxSpectralFlatnessForUnmodulated > 1) return { ok: false, errorCode: SFX_GATE_CODES.INVALID_INPUT, message: `invalid threshold maxSpectralFlatnessForUnmodulated: ${String(cfg.maxSpectralFlatnessForUnmodulated)}` };
  return { ok: true, cfg };
}

/** 校验音效资产来源：先驼峰/分隔符规范化再查黑名单与显式真实库白名单，禁空默认放行（Fail-Closed）。 */
export function assertRealSfxProvenance(provenance) {
  if (!provenance || typeof provenance !== 'object' || Array.isArray(provenance)) return { ok: false, errorCode: SFX_GATE_CODES.PROVENANCE_MISSING, message: 'missing real SFX provenance object' };
  const rawKind = typeof provenance.sourceKind === 'string' ? provenance.sourceKind.trim() : '';
  const kind = normalizeSourceKind(rawKind);
  if (kind && (FORBIDDEN_SET.has(kind) || SYNTH_PATTERN_RE.test(kind) || SYNTH_PATTERN_RE.test(rawKind))) {
    return { ok: false, errorCode: SFX_GATE_CODES.SYNTHETIC_SOURCE_REJECTED, message: `forbidden synthetic sourceKind: ${provenance.sourceKind}` };
  }
  for (const field of ['sourceKind', 'uri', 'assetId', 'generator', 'script', 'notes']) {
    const val = provenance[field];
    if (typeof val === 'string' && (SYNTH_PATTERN_RE.test(val) || SYNTH_PATTERN_RE.test(splitCamel(val)))) {
      return { ok: false, errorCode: SFX_GATE_CODES.SYNTHETIC_SOURCE_REJECTED, message: `provenance.${field} matches forbidden synthetic generator signature` };
    }
  }
  if (!kind) return { ok: false, errorCode: SFX_GATE_CODES.PROVENANCE_MISSING, message: 'real SFX provenance requires explicit non-empty sourceKind' };
  if (!ALLOWED_SOURCE_SET.has(kind)) return { ok: false, errorCode: SFX_GATE_CODES.PROVENANCE_MISSING, message: `sourceKind "${provenance.sourceKind}" is not in allowed real SFX library whitelist` };
  const assetId = typeof provenance.assetId === 'string' ? provenance.assetId.trim() : '';
  const uri = typeof provenance.uri === 'string' ? provenance.uri.trim() : '';
  const sha256 = typeof provenance.sha256 === 'string' ? provenance.sha256.trim().toLowerCase() : '';
  if (!assetId || !uri || !HEX64_RE.test(sha256)) return { ok: false, errorCode: SFX_GATE_CODES.PROVENANCE_MISSING, message: 'real SFX provenance requires non-empty assetId, uri, and 64-hex sha256' };
  return { ok: true, normalized: Object.freeze({ assetId, uri, sha256, sourceKind: kind }) };
}

/** 纯 JS 严格解析 RIFF/WAVE（8/16-bit PCM 或 32-bit IEEE Float）为单声道归一化 Float64Array。 */
export function parseWavPcm(input) {
  const bad = (message) => ({ ok: false, errorCode: SFX_GATE_CODES.CORRUPT_WAV, message });
  const bytes = input instanceof Uint8Array ? input : null;
  if (!bytes || bytes.length < 44) return bad('WAV buffer missing or shorter than 44 bytes');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (off) => String.fromCharCode(bytes[off], bytes[off + 1], bytes[off + 2], bytes[off + 3]);
  if (tag(0) !== 'RIFF' || tag(8) !== 'WAVE') return bad('invalid RIFF/WAVE header');
  let fmt = null, dataOff = -1, dataSize = 0;
  for (let off = 12; off + 8 <= bytes.length;) {
    const id = tag(off), size = view.getUint32(off + 4, true), body = off + 8;
    if (body + size > bytes.length) return bad(`truncated WAV chunk ${id}`);
    if (id === 'fmt ' && size >= 16) {
      fmt = { audioFormat: view.getUint16(body, true), channels: view.getUint16(body + 2, true), sampleRate: view.getUint32(body + 4, true), bitsPerSample: view.getUint16(body + 14, true) };
    } else if (id === 'data') { dataOff = body; dataSize = size; }
    off = body + size + (size & 1);
  }
  if (!fmt || dataOff < 0 || dataSize === 0) return bad('WAV missing fmt or non-empty data chunk');
  const { audioFormat, channels, sampleRate, bitsPerSample } = fmt;
  const validFmt = (audioFormat === 1 && (bitsPerSample === 8 || bitsPerSample === 16)) || (audioFormat === 3 && bitsPerSample === 32);
  if (!validFmt || channels < 1 || channels > 8 || sampleRate < 8000 || sampleRate > 192000) return bad(`unsupported WAV format=${audioFormat} ch=${channels} sr=${sampleRate} bits=${bitsPerSample}`);
  const bps = bitsPerSample >> 3, frameBytes = channels * bps;
  if (dataSize % frameBytes !== 0) return bad('WAV data chunk size not aligned to frame bytes');
  const frames = dataSize / frameBytes, samples = new Float64Array(frames);
  for (let i = 0; i < frames; i++) {
    let acc = 0;
    for (let c = 0; c < channels; c++) {
      const p = dataOff + i * frameBytes + c * bps;
      const v = audioFormat === 3 ? view.getFloat32(p, true) : bitsPerSample === 16 ? view.getInt16(p, true) / 32768 : (bytes[p] - 128) / 128;
      if (!Number.isFinite(v)) return bad(`non-finite WAV sample at frame ${i}`);
      acc += v;
    }
    samples[i] = acc / channels;
  }
  return { ok: true, sampleRate, channels, samples };
}

function fftPower(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len, wRe = Math.cos(ang), wIm = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cRe = 1, cIm = 0;
      for (let k = 0; k < len >> 1; k++) {
        const uRe = re[i + k], uIm = im[i + k], j = i + k + (len >> 1);
        const vRe = re[j] * cRe - im[j] * cIm, vIm = re[j] * cIm + im[j] * cRe;
        re[i + k] = uRe + vRe; im[i + k] = uIm + vIm; re[j] = uRe - vRe; im[j] = uIm - vIm;
        const nRe = cRe * wRe - cIm * wIm; cIm = cRe * wIm + cIm * wRe; cRe = nRe;
      }
    }
  }
}

/** 对真实 PCM 样本执行声学物理防伪检测（静音轨 / 纯单频正弦波 / 平坦无调制伪白噪）。 */
export function analyzeSfxAcoustics(samples, sampleRate, thresholds = {}) {
  const tv = validateSfxThresholds(thresholds);
  if (!tv.ok) return tv;
  const cfg = tv.cfg;
  if (!samples || typeof samples.length !== 'number' || !samples.length || !Number.isFinite(sampleRate) || sampleRate <= 0) return { ok: false, errorCode: SFX_GATE_CODES.ZERO_SAMPLES, message: 'empty PCM samples or invalid sampleRate' };
  const n = samples.length, durationSec = n / sampleRate;
  if (durationSec < cfg.minDurationSec) return { ok: false, errorCode: SFX_GATE_CODES.ZERO_SAMPLES, message: `duration ${round(durationSec)}s < minDurationSec ${cfg.minDurationSec}s` };
  let mean = 0;
  for (let i = 0; i < n; i++) {
    if (!Number.isFinite(samples[i])) return { ok: false, errorCode: SFX_GATE_CODES.CORRUPT_WAV, message: `non-finite PCM sample at ${i}` };
    mean += samples[i];
  }
  mean /= n;
  let sumSq = 0, peak = 0;
  for (let i = 0; i < n; i++) { const v = samples[i] - mean; sumSq += v * v; const a = Math.abs(v); if (a > peak) peak = a; }
  const rms = Math.sqrt(sumSq / n), rmsDbfs = rms > 0 ? 20 * Math.log10(rms) : -Infinity;
  const win = Math.max(16, Math.round(sampleRate * 0.02)), envs = [];
  for (let off = 0; off + win <= n; off += win) {
    let e = 0;
    for (let i = 0; i < win; i++) { const v = samples[off + i] - mean; e += v * v; }
    envs.push(Math.sqrt(e / win));
  }
  const envMean = envs.length ? envs.reduce((s, x) => s + x, 0) / envs.length : rms;
  const envVar = envs.length ? envs.reduce((s, x) => s + (x - envMean) ** 2, 0) / envs.length : 0;
  const envelopeModulationCv = envMean > 1e-12 ? Math.sqrt(envVar) / envMean : 0;

  let N = 512;
  while (N > Math.floor(n / 2) && N > MIN_FFT_WINDOW) N >>= 1;
  if (n < N) return { ok: false, errorCode: SFX_GATE_CODES.ZERO_SAMPLES, message: `sampleCount ${n} < minFftWindow ${N}` };
  const half = N >> 1, avgP = new Float64Array(half), re = new Float64Array(N), im = new Float64Array(N);
  let frames = 0;
  for (let off = 0; off + N <= n; off += N >> 1) {
    for (let i = 0; i < N; i++) { re[i] = (samples[off + i] - mean) * 0.5 * (1 - Math.cos((2 * Math.PI * i) / (N - 1))); im[i] = 0; }
    fftPower(re, im);
    for (let k = 1; k < half; k++) avgP[k] += re[k] * re[k] + im[k] * im[k];
    frames++;
  }
  if (frames === 0) return { ok: false, errorCode: SFX_GATE_CODES.ZERO_SAMPLES, message: `insufficient samples (${n}) for FFT window ${N}` };
  let totalP = 0, maxBin = 1, maxP = -1, logSum = 0;
  for (let k = 1; k < half; k++) {
    const p = avgP[k] / frames;
    avgP[k] = p; totalP += p; logSum += Math.log(p + 1e-18);
    if (p > maxP) { maxP = p; maxBin = k; }
  }
  let peakBand = 0;
  for (let k = Math.max(1, maxBin - 2); k <= Math.min(half - 1, maxBin + 2); k++) peakBand += avgP[k];
  const peakSpectralDominance = totalP > 1e-18 ? peakBand / totalP : 0;
  const spectralFlatness = totalP > 1e-18 ? Math.exp(logSum / (half - 1)) / (totalP / (half - 1)) : 0;

  const metrics = Object.freeze({
    sampleCount: n, sampleRate, durationSec: round(durationSec), rmsDbfs: round(rmsDbfs, 2),
    crestFactor: round(rms > 0 ? peak / rms : 0), peakSpectralDominance: round(peakSpectralDominance),
    spectralFlatness: round(spectralFlatness), envelopeModulationCv: round(envelopeModulationCv),
  });
  if (rmsDbfs < cfg.minRmsDbfs) return { ok: false, errorCode: SFX_GATE_CODES.SILENCE_DETECTED, message: `rmsDbfs ${metrics.rmsDbfs} < ${cfg.minRmsDbfs}`, metrics };
  if (peakSpectralDominance > cfg.maxSingleToneDominance) return { ok: false, errorCode: SFX_GATE_CODES.PURE_TONE_DETECTED, message: `peakSpectralDominance ${metrics.peakSpectralDominance} > ${cfg.maxSingleToneDominance}`, metrics };
  if (envelopeModulationCv < cfg.minEnvelopeModulationCv && spectralFlatness > cfg.maxSpectralFlatnessForUnmodulated) return { ok: false, errorCode: SFX_GATE_CODES.FLAT_NOISE_DETECTED, message: `flat unmodulated noise (cv=${metrics.envelopeModulationCv}, flatness=${metrics.spectralFlatness})`, metrics };
  return { ok: true, metrics };
}

/** 真音效库来源 + 声学物理联合硬闸（双栏物理隔离、Fail-Closed）。 */
export function evaluateRealSfxGate(input, options = {}) {
  const advisory = input?.advisoryScore !== undefined ? Object.freeze({ score: input.advisoryScore, note: 'advisory-only; never overrides hardGate' }) : null;
  if (input?.overrideWithAdvisory === true || options.overrideWithAdvisory === true) return failResult(SFX_GATE_CODES.ADVISORY_OVERRIDE_FORBIDDEN, 'advisory score cannot override real-SFX hard gate', { advisory });
  if (typeof input?.envUnavailableReason === 'string' && input.envUnavailableReason.trim()) return failResult(SFX_GATE_CODES.ENV_UNAVAILABLE, `environment unavailable: ${input.envUnavailableReason.trim()}`, { advisory });
  const expId = options.expectedRunId ?? input?.expectedRunId;
  if (expId !== undefined && (typeof expId !== 'string' || !expId.trim() || input?.reportRunId !== expId)) return failResult(SFX_GATE_CODES.STALE_REPORT, `runId mismatch: expected ${String(expId)}, saw ${String(input?.reportRunId)}`, { advisory });
  const tv = validateSfxThresholds(options.thresholds ?? input?.thresholds);
  if (!tv.ok) return failResult(tv.errorCode, tv.message, { advisory });
  const prov = assertRealSfxProvenance(input?.provenance);
  if (!prov.ok) return failResult(prov.errorCode, prov.message, { advisory });
  let samples = input?.samples, sampleRate = input?.sampleRate;
  if (input?.wavBuffer !== undefined) {
    const parsed = parseWavPcm(input.wavBuffer);
    if (!parsed.ok) return failResult(parsed.errorCode, parsed.message, { provenance: prov.normalized, advisory });
    samples = parsed.samples; sampleRate = parsed.sampleRate;
  }
  const ac = analyzeSfxAcoustics(samples, sampleRate, tv.cfg);
  if (!ac.ok) return failResult(ac.errorCode, ac.message, { metrics: ac.metrics ?? null, provenance: prov.normalized, advisory });
  return Object.freeze({ status: 'PASS', hardGate: Object.freeze({ verdict: 'pass', errorCode: null, reasons: Object.freeze([]), metrics: ac.metrics, provenance: prov.normalized }), ...(advisory !== null ? { advisory } : {}) });
}
