// 真音效库来源与声学物理门禁单测（覆盖 numpy 假音效拦截、纯正弦/伪白噪/静音 WAV 拦截、7 类必红负样本与真实分母）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fsRetryRm } from '../../core/foundation/atomic-fs.mjs';
import {
  SFX_GATE_CODES,
  FORBIDDEN_SYNTH_SOURCE_KINDS,
  ALLOWED_REAL_SFX_SOURCE_KINDS,
  analyzeSfxAcoustics,
  evaluateRealSfxGate,
} from './sfx-provenance-gate.mjs';

const SR = 24000;
const VALID_PROV = Object.freeze({
  assetId: 'sfx_foley_wood_step_04',
  uri: 'library://foley/steps/wood_step_04.wav',
  sha256: 'a'.repeat(64),
  sourceKind: 'library_foley',
});

/** 编码合法 16-bit 单声道 PCM WAV 缓冲。 */
function encodeWav16(samples, sampleRate = SR) {
  const dataBytes = samples.length * 2;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVEfmt ', 8, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    buf.writeInt16LE(Math.round(s * 32767), 44 + i * 2);
  }
  return buf;
}

/** 确定性 LCG 伪随机数（构造平坦伪白噪夹具）。 */
function makeFlatWhiteNoise(len, amp = 0.25) {
  const out = new Float64Array(len);
  let state = 0x12345678;
  for (let i = 0; i < len; i++) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    out[i] = ((state / 0xffffffff) * 2 - 1) * amp;
  }
  return out;
}

/** 构造具真实瞬态起音/衰减包络与多谐波宽带纹理的拟音 PCM 夹具。 */
function makeRealisticFoley(len, sampleRate = SR) {
  const out = new Float64Array(len);
  let state = 0x9e3779b9;
  for (let i = 0; i < len; i++) {
    const t = i / sampleRate;
    const hit1 = Math.exp(-Math.max(0, t - 0.05) * 18) * (t >= 0.05 ? 1 : 0);
    const hit2 = Math.exp(-Math.max(0, t - 0.42) * 14) * (t >= 0.42 ? 0.85 : 0);
    const env = hit1 + hit2;
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    const n = (state / 0xffffffff) * 2 - 1;
    const tonal = 0.35 * Math.sin(2 * Math.PI * 190 * t)
      + 0.28 * Math.sin(2 * Math.PI * 520 * t)
      + 0.22 * Math.sin(2 * Math.PI * 1340 * t)
      + 0.18 * Math.sin(2 * Math.PI * 2610 * t);
    out[i] = Math.max(-0.95, Math.min(0.95, env * (0.45 * tonal + 0.35 * n)));
  }
  return out;
}

test('real-SFX gate: 禁 numpy 假来源、拦截纯正弦/平坦白噪/静音 WAV、放行合规真实拟音', () => {
  const goodWav = encodeWav16(makeRealisticFoley(SR));

  // 1. 标注 numpy_noise / numpy_sine 等违禁来源必红
  for (const kind of FORBIDDEN_SYNTH_SOURCE_KINDS) {
    const r = evaluateRealSfxGate({ provenance: { ...VALID_PROV, sourceKind: kind }, wavBuffer: goodWav });
    assert.equal(r.status, 'FAIL', `sourceKind=${kind} 必须被拒`);
    assert.equal(r.hardGate.errorCode, SFX_GATE_CODES.SYNTHETIC_SOURCE_REJECTED);
  }
  const scriptPathRes = evaluateRealSfxGate({
    provenance: { ...VALID_PROV, uri: 'scripts/gen_numpy_foley.py' },
    wavBuffer: goodWav,
  });
  assert.equal(scriptPathRes.status, 'FAIL');
  assert.equal(scriptPathRes.hardGate.errorCode, SFX_GATE_CODES.SYNTHETIC_SOURCE_REJECTED);

  // 2. 缺失真实库元数据必红
  for (const bad of [{ ...VALID_PROV, assetId: '' }, { ...VALID_PROV, uri: '' }, { ...VALID_PROV, sha256: 'not-hex' }]) {
    const r = evaluateRealSfxGate({ provenance: bad, wavBuffer: goodWav });
    assert.equal(r.status, 'FAIL');
    assert.equal(r.hardGate.errorCode, SFX_GATE_CODES.PROVENANCE_MISSING);
  }

  // 3. 伪装合规来源但实际波形为纯正弦波 / 平坦白噪 / 静音 WAV 必红
  const sinePcm = Float64Array.from({ length: SR }, (_, i) => 0.3 * Math.sin((2 * Math.PI * 440 * i) / SR));
  const sineRes = evaluateRealSfxGate({ provenance: VALID_PROV, wavBuffer: encodeWav16(sinePcm), advisoryScore: 95 });
  assert.equal(sineRes.status, 'FAIL');
  assert.equal(sineRes.hardGate.errorCode, SFX_GATE_CODES.PURE_TONE_DETECTED);
  assert.ok(sineRes.hardGate.metrics.peakSpectralDominance > 0.72);
  assert.equal(sineRes.advisory.score, 95);

  const noiseRes = evaluateRealSfxGate({ provenance: VALID_PROV, wavBuffer: encodeWav16(makeFlatWhiteNoise(SR)) });
  assert.equal(noiseRes.status, 'FAIL');
  assert.equal(noiseRes.hardGate.errorCode, SFX_GATE_CODES.FLAT_NOISE_DETECTED);
  assert.ok(noiseRes.hardGate.metrics.envelopeModulationCv < 0.12);
  assert.ok(noiseRes.hardGate.metrics.spectralFlatness > 0.65);

  const silentRes = evaluateRealSfxGate({ provenance: VALID_PROV, wavBuffer: encodeWav16(new Float64Array(SR)) });
  assert.equal(silentRes.status, 'FAIL');
  assert.equal(silentRes.hardGate.errorCode, SFX_GATE_CODES.SILENCE_DETECTED);

  // 4. 带合规库元信息且具真实瞬态/多频包络的 WAV 音效通过
  const passRes = evaluateRealSfxGate({ provenance: VALID_PROV, wavBuffer: goodWav });
  assert.equal(passRes.status, 'PASS');
  assert.equal(passRes.hardGate.verdict, 'pass');
  assert.equal(passRes.hardGate.errorCode, null);
  assert.ok(passRes.hardGate.metrics.rmsDbfs >= -45);
  assert.ok(passRes.hardGate.metrics.envelopeModulationCv >= 0.12);
});

test('real-SFX gate: 覆盖 7 类负样本并打印真实分母', async (t) => {
  const goodWav = encodeWav16(makeRealisticFoley(SR));
  const counts = {
    missing_artifact: 0, zero_samples: 0, env_missing: 0,
    stale_cache: 0, advisory_bypass: 0, corrupt_input: 0, partial_cleanup: 0,
  };
  const red = (cls, res, code) => {
    assert.equal(res.status, 'FAIL', `${cls} 必须 FAIL`);
    assert.equal(res.hardGate.verdict, 'fail');
    assert.equal(res.hardGate.errorCode, code);
    counts[cls]++;
  };

  // 1) 缺产物 / 缺 provenance
  red('missing_artifact', evaluateRealSfxGate(null), SFX_GATE_CODES.PROVENANCE_MISSING);
  red('missing_artifact', evaluateRealSfxGate({ wavBuffer: goodWav }), SFX_GATE_CODES.PROVENANCE_MISSING);

  // 2) 0 样本 / 过短音轨
  red('zero_samples', evaluateRealSfxGate({ provenance: VALID_PROV, samples: new Float64Array(0), sampleRate: SR }), SFX_GATE_CODES.ZERO_SAMPLES);
  red('zero_samples', evaluateRealSfxGate({ provenance: VALID_PROV, samples: new Float64Array(100), sampleRate: SR }), SFX_GATE_CODES.ZERO_SAMPLES);

  // 3) 缺环境显式报缺
  red('env_missing', evaluateRealSfxGate({ provenance: VALID_PROV, wavBuffer: goodWav, envUnavailableReason: 'audio library mount offline' }), SFX_GATE_CODES.ENV_UNAVAILABLE);

  // 4) 旧结果/缓存指纹残留
  red('stale_cache', evaluateRealSfxGate({ provenance: VALID_PROV, wavBuffer: goodWav, expectedRunId: 'sfx-run-2', reportRunId: 'sfx-run-1' }), SFX_GATE_CODES.STALE_REPORT);

  // 5) 仅参考分企图绕过硬闸
  red('advisory_bypass', evaluateRealSfxGate({ provenance: VALID_PROV, wavBuffer: goodWav, advisoryScore: 98, overrideWithAdvisory: true }), SFX_GATE_CODES.ADVISORY_OVERRIDE_FORBIDDEN);

  // 6) 损坏/截断 WAV 头或非有限 PCM
  red('corrupt_input', evaluateRealSfxGate({ provenance: VALID_PROV, wavBuffer: Buffer.from('NOT_A_WAV_HEADER_AT_ALL_000000000000000000000000') }), SFX_GATE_CODES.CORRUPT_WAV);
  red('corrupt_input', evaluateRealSfxGate({ provenance: VALID_PROV, wavBuffer: goodWav.subarray(0, 50) }), SFX_GATE_CODES.CORRUPT_WAV);
  const badPcm = makeRealisticFoley(SR); badPcm[10] = Number.NaN;
  red('corrupt_input', evaluateRealSfxGate({ provenance: VALID_PROV, samples: badPcm, sampleRate: SR }), SFX_GATE_CODES.CORRUPT_WAV);

  // 7) 半途异常零残留
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-sfx-neg-'));
  try {
    const before = fs.readdirSync(dir);
    red('partial_cleanup', evaluateRealSfxGate({ provenance: VALID_PROV, wavBuffer: Buffer.alloc(12) }), SFX_GATE_CODES.CORRUPT_WAV);
    assert.deepEqual(fs.readdirSync(dir), before);
  } finally {
    await fsRetryRm(dir, { recursive: true, force: true });
  }

  for (const [k, n] of Object.entries(counts)) assert.ok(n > 0, `负样本类别 ${k} 分母不得为 0`);
  const total = Object.values(counts).reduce((a, b) => a + b, 0);
  t.diagnostic(`real-sfx-gate 负样本分母 ${JSON.stringify(counts)} 合计 ${total}`);
});

test('real-SFX gate P1-1/P1-2/P1-4: 短窗 8kHz FFT、驼峰来源与白名单校验、非法阈值 fail-closed', () => {
  const goodWav = encodeWav16(makeRealisticFoley(SR));

  // P1-1: 8000 Hz 440 样本（0.055s >= 0.05s 但 < 512）纯 440Hz 正弦波与平坦白噪必红；不足最小 FFT 窗必红
  const sr8k = 8000;
  const shortLen = 440;
  const shortSine = Float64Array.from({ length: shortLen }, (_, i) => 0.35 * Math.sin((2 * Math.PI * 440 * i) / sr8k));
  const shortSineRes = evaluateRealSfxGate({ provenance: VALID_PROV, wavBuffer: encodeWav16(shortSine, sr8k) });
  assert.equal(shortSineRes.status, 'FAIL');
  assert.equal(shortSineRes.hardGate.errorCode, SFX_GATE_CODES.PURE_TONE_DETECTED);

  const shortNoiseRes = evaluateRealSfxGate({ provenance: VALID_PROV, wavBuffer: encodeWav16(makeFlatWhiteNoise(shortLen), sr8k) });
  assert.equal(shortNoiseRes.status, 'FAIL');
  assert.equal(shortNoiseRes.hardGate.errorCode, SFX_GATE_CODES.FLAT_NOISE_DETECTED);

  const tinyRes = evaluateRealSfxGate({
    provenance: VALID_PROV,
    wavBuffer: encodeWav16(makeFlatWhiteNoise(48), sr8k),
    thresholds: { minDurationSec: 0.001 },
  });
  assert.equal(tinyRes.status, 'FAIL');
  assert.equal(tinyRes.hardGate.errorCode, SFX_GATE_CODES.ZERO_SAMPLES);

  // P1-2: 驼峰/分隔符绕过来源必拒，缺失/空白/未知非白名单 sourceKind 必拒，显式白名单全部放行
  for (const badSynth of ['synthetic-noise', 'syntheticNoise', 'numpyNoise', 'numpySine', 'synthetic_tone', 'ai_placeholder']) {
    const r = evaluateRealSfxGate({ provenance: { ...VALID_PROV, sourceKind: badSynth }, wavBuffer: goodWav });
    assert.equal(r.status, 'FAIL', `sourceKind=${badSynth} 必须拦截`);
    assert.equal(r.hardGate.errorCode, SFX_GATE_CODES.SYNTHETIC_SOURCE_REJECTED);
  }
  for (const badMissing of [undefined, '', '   ', 'unknown']) {
    const prov = { ...VALID_PROV };
    if (badMissing === undefined) delete prov.sourceKind;
    else prov.sourceKind = badMissing;
    const r = evaluateRealSfxGate({ provenance: prov, wavBuffer: goodWav });
    assert.equal(r.status, 'FAIL', `sourceKind=${String(badMissing)} 必须拒收`);
    assert.equal(r.hardGate.errorCode, SFX_GATE_CODES.PROVENANCE_MISSING);
  }
  for (const allowed of ALLOWED_REAL_SFX_SOURCE_KINDS) {
    const r = evaluateRealSfxGate({ provenance: { ...VALID_PROV, sourceKind: allowed }, wavBuffer: goodWav });
    assert.equal(r.status, 'PASS', `白名单 sourceKind=${allowed} 应通过`);
  }

  // P1-4: NaN / Infinity / 越界阈值激活 INVALID_INPUT，静音与纯正弦绝不能靠 NaN 放行
  const silentWav = encodeWav16(new Float64Array(SR));
  const sineWav = encodeWav16(Float64Array.from({ length: SR }, (_, i) => 0.3 * Math.sin((2 * Math.PI * 440 * i) / SR)));
  const badThresholdsList = [
    { minDurationSec: Number.NaN },
    { minDurationSec: 0 },
    { minDurationSec: Number.POSITIVE_INFINITY },
    { minRmsDbfs: Number.NaN },
    { minRmsDbfs: 1 },
    { maxSingleToneDominance: Number.NaN },
    { maxSingleToneDominance: 1.2 },
    { maxSingleToneDominance: -0.1 },
    { minEnvelopeModulationCv: Number.NaN },
    { minEnvelopeModulationCv: -0.5 },
    { maxSpectralFlatnessForUnmodulated: Number.NaN },
    { maxSpectralFlatnessForUnmodulated: 1.5 },
    'not-an-object',
  ];
  for (const th of badThresholdsList) {
    const r1 = evaluateRealSfxGate({ provenance: VALID_PROV, wavBuffer: silentWav, thresholds: th });
    assert.equal(r1.status, 'FAIL');
    assert.equal(r1.hardGate.errorCode, SFX_GATE_CODES.INVALID_INPUT);
    const r2 = evaluateRealSfxGate({ provenance: VALID_PROV, wavBuffer: sineWav, thresholds: th });
    assert.equal(r2.status, 'FAIL');
    assert.equal(r2.hardGate.errorCode, SFX_GATE_CODES.INVALID_INPUT);
  }
  const directBad = analyzeSfxAcoustics(makeRealisticFoley(SR), SR, { maxSingleToneDominance: Number.NaN });
  assert.equal(directBad.ok, false);
  assert.equal(directBad.errorCode, SFX_GATE_CODES.INVALID_INPUT);
});
