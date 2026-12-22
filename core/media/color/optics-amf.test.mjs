// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine

import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  AMF_NAMESPACE_V2, FILM_LOOK_STAGE_ORDER, FORBIDDEN_LOG_IDTS, FP16_MAX, INPUT_COLOR_SPACES,
  OCIO_PROFILE_VERSION, OUTPUT_CICP_PROFILES, OUTPUT_COLOR_SPACES,
  applyHalationFp16, applyMieBloomFp16, assertLinearPipelineInput,
  buildGaussianKernel1D, buildMieBloomKernel, computeAmfPipelineDigest,
  createOcioPipelineDescriptor, float16BitsToFloat32, float32ToFloat16Bits,
  isLogToLinearIdt, resolveOpticalParams, roundToFloat16, sanitizeSceneLinearFp16,
  validateAmfXml, validateInputColorClassification, validateOcioPipelineDescriptor,
} from './index.mjs';
import { ColorError } from './view-chain.mjs';

function makeAmfXml({
  clipName = 'SHOT_010_001',
  inputId = 'urn:ampas:aces:transformId:v2.0:IDT.Rec709.Linear.v1',
  outputId = 'urn:ampas:aces:transformId:v2.0:ODT.sRGB.D65.v1',
  includeInput = true, includeOutput = true, version = '2.0', namespace = AMF_NAMESPACE_V2, digest,
} = {}) {
  const inBlock = includeInput ? `<aces:inputTransform><aces:transformId>${inputId}</aces:transformId></aces:inputTransform>` : '';
  const outBlock = includeOutput ? `<aces:outputTransform><aces:transformId>${outputId}</aces:transformId></aces:outputTransform>` : '';
  const digestBlock = digest !== undefined ? `<aces:digest algorithm="sha256">${digest}</aces:digest>` : '';
  return `<?xml version="1.0" encoding="UTF-8"?>\n<aces:acesMetadataFile xmlns:aces="${namespace}" version="${version}">\n  <aces:clipId><aces:clipName>${clipName}</aces:clipName></aces:clipId>\n  <aces:pipeline>${inBlock}${outBlock}${digestBlock}</aces:pipeline>\n</aces:acesMetadataFile>`;
}

function makeImpulse(size, value) {
  const rgb = new Float32Array(size * size * 3), mid = (size - 1) >>> 1, idx = (mid * size + mid) * 3;
  rgb[idx] = value[0]; rgb[idx + 1] = value[1]; rgb[idx + 2] = value[2];
  return { rgb, width: size, height: size, mid };
}

test('防假线性化守卫: 拦截 8-bit AIGC sRGB 伪标 Log/Scene-Linear 并放行合法输入', () => {
  assert.equal(assertLinearPipelineInput({ colorSpace: 'acescg', bitDepth: 16, transfer: 'linear' }).kind, 'scene-linear');
  assert.equal(assertLinearPipelineInput({ colorSpace: 'linear-rec709', bitDepth: 16, sourceTag: 'aigc-srgb', transfer: 'linear', eotfApplied: true }).eotfApplied, true);
  assert.equal(assertLinearPipelineInput({ colorSpace: 'acescct', bitDepth: 12, transfer: 'log' }, { allowLog: true }).kind, 'log');

  const rejects = [
    [{ colorSpace: 'srgb', bitDepth: 8, transfer: 'srgb' }, 'color.fake-linearization'],
    [{ colorSpace: 'acescct', bitDepth: 8, sourceTag: 'aigc-srgb' }, 'color.fake-linearization'],
    [{ colorSpace: 'acescg', bitDepth: 8, transfer: 'linear' }, 'color.fake-linearization'],
    [{ colorSpace: 'scene-linear', bitDepth: 16, declaredSpace: 'srgb' }, 'color.fake-linearization'],
    [{ colorSpace: 'linear-rec709', bitDepth: 16, transfer: 'srgb' }, 'color.fake-linearization'],
    [{ colorSpace: 'acescg', bitDepth: 16, sourceTag: 'aigc-png' }, 'color.fake-linearization'],
    [{ colorSpace: 'acescg', bitDepth: 16, sourceTag: 'frame.png' }, 'color.fake-linearization'],
    [{ colorSpace: 'acescg', provenance: 'outputs/shot01.jpg' }, 'color.fake-linearization'],
    [{ colorSpace: 'acescg', bitDepth: 16, provenance: 'hero.webp' }, 'color.fake-linearization'],
    [{ colorSpace: 'acescg', bitDepth: 16, provenance: 'display.srgb' }, 'color.fake-linearization'],
    [{ colorSpace: 'acescg', bitDepth: 16, sourceTag: 'srgb' }, 'color.fake-linearization'],
    [{ colorSpace: 'acescg', bitDepth: 16, transfer: 'display-srgb' }, 'color.fake-linearization'],
    [{ colorSpace: 'acescg', bitDepth: 16, transfer: 'srgb-8bit' }, 'color.fake-linearization'],
    [{ colorSpace: 'acescg', bitDepth: 16, declaredSpace: 'acescct' }, 'color.fake-linearization'],
    [{ colorSpace: 'acescg', bitDepth: 16, declaredSpace: 'unknown-raw' }, 'color.invalid-contract'],
    [{ colorSpace: 'acescg', bitDepth: 16, transfer: 'log' }, 'color.fake-linearization'],
    [{ colorSpace: 'acescg', samples: new DataView(new ArrayBuffer(12)) }, 'color.invalid-contract'],
    [{ colorSpace: 'acescg', samples: new Uint8Array([128, 128, 128]) }, 'color.fake-linearization'],
    [{ colorSpace: 'acescg', samples: new Uint8ClampedArray([255, 0, 0]) }, 'color.fake-linearization'],
    [{ colorSpace: 'acescct', bitDepth: 12, transfer: 'log' }, 'color.non-linear-input'],
    [{ colorSpace: 'mystery-space', bitDepth: 16 }, 'color.unknown-space'],
    [{ colorSpace: 'acescg', bitDepth: 16, samples: [0.1, Number.NaN, 0.2] }, 'color.non-finite-sample'],
  ];
  for (const [input, code] of rejects) {
    assert.throws(() => assertLinearPipelineInput(input), (e) => e instanceof ColorError && e.code === code);
  }
  assert.throws(() => assertLinearPipelineInput({ colorSpace: 'acescct', bitDepth: 8, sourceTag: 'aigc-srgb' }, { allowLog: true }), (e) => e instanceof ColorError && e.code === 'color.fake-linearization');
  assert.throws(() => assertLinearPipelineInput({ colorSpace: 'acescct', bitDepth: 12, declaredSpace: 'acescg' }, { allowLog: true }), (e) => e instanceof ColorError && e.code === 'color.fake-linearization');
  assert.throws(() => assertLinearPipelineInput({ colorSpace: 'acescct', bitDepth: 12, transfer: 'linear' }, { allowLog: true }), (e) => e instanceof ColorError && e.code === 'color.fake-linearization');
});

test('OCIO v2.6.0 管线描述符: 合法通过，篡改版本/域/输入策略被拒', () => {
  const desc = createOcioPipelineDescriptor();
  assert.equal(desc.ocioProfileVersion, OCIO_PROFILE_VERSION);
  assert.equal(validateOcioPipelineDescriptor(desc), desc);
  assert.throws(() => validateOcioPipelineDescriptor({ ...desc, ocioProfileVersion: '2.4.0' }), (e) => e instanceof ColorError && e.code === 'ocio.unsupported-version');
  assert.throws(() => validateOcioPipelineDescriptor({ ...desc, preLutStage: { ...desc.preLutStage, domain: 'display' } }), (e) => e instanceof ColorError && e.code === 'ocio.invalid-prelut-stage');
  assert.throws(() => validateOcioPipelineDescriptor({ ...desc, inputPolicy: { ...desc.inputPolicy, rejectFakeLinearization: false } }), (e) => e instanceof ColorError && e.code === 'ocio.weak-input-policy');
  assert.throws(() => validateOcioPipelineDescriptor({ ...desc, inputPolicy: { ...desc.inputPolicy, minLinearBitDepth: 8 } }), (e) => e instanceof ColorError && e.code === 'ocio.weak-input-policy');
  assert.throws(() => validateOcioPipelineDescriptor({ ...desc, roles: { ...desc.roles, rendering: 'srgb-8bit' } }), (e) => e instanceof ColorError && e.code === 'ocio.invalid-working-space');
});

test('AMF v2.0 XML 校验器: 合法文档与 digest 通过，缺 inputTransform/篡改 digest/DOCTYPE 实体注入必拒', () => {
  const fields = { clipId: 'SHOT_010_001', inputTransformId: 'urn:ampas:aces:transformId:v2.0:IDT.Rec709.Linear.v1', outputTransformId: 'urn:ampas:aces:transformId:v2.0:ODT.sRGB.D65.v1' };
  const digest = computeAmfPipelineDigest(fields);
  const parsed = validateAmfXml(makeAmfXml({ digest }), { expectedDigest: `sha256:${digest}`, requireDigest: true });
  assert.equal(parsed.ok, true);
  assert.equal(parsed.embeddedDigest, digest);

  const rrtOdt = `<?xml version="1.0" encoding="UTF-8"?><aces:acesMetadataFile xmlns:aces="${AMF_NAMESPACE_V2}" version="2.0"><aces:clipId><aces:clipName>SHOT_020</aces:clipName></aces:clipId><aces:pipeline><aces:inputTransform><aces:transformId>IDT.v1</aces:transformId></aces:inputTransform><aces:outputTransform><aces:referenceRenderingTransform><aces:transformId>RRT.v1</aces:transformId></aces:referenceRenderingTransform><aces:outputDeviceTransform><aces:transformId>ODT.v1</aces:transformId></aces:outputDeviceTransform></aces:outputTransform></aces:pipeline></aces:acesMetadataFile>`;
  assert.equal(validateAmfXml(rrtOdt).pipeline.outputTransformId, 'RRT.v1+ODT.v1');

  const cases = [
    [makeAmfXml({ includeInput: false }), 'amf.missing-element'],
    [makeAmfXml({ includeOutput: false }), 'amf.missing-element'],
    [makeAmfXml({ digest: '0'.repeat(64) }), 'amf.digest-mismatch'],
    [makeAmfXml({ clipName: 'TAMPERED', digest }), 'amf.digest-mismatch'],
    [makeAmfXml({ digest: 'not-a-hex-digest' }), 'amf.invalid-digest'],
    [makeAmfXml({ version: '1.0' }), 'amf.invalid-version'],
    [makeAmfXml({ namespace: 'urn:evil:amf:v2.0' }), 'amf.invalid-namespace'],
    [`<!DOCTYPE x [<!ENTITY xxe SYSTEM "file:///etc/passwd">]>\n${makeAmfXml()}`, 'amf.xxe-rejected'],
    [makeAmfXml({ clipName: '&xxe;' }), 'amf.xxe-rejected'],
    [makeAmfXml({ clipName: '&#x99999999;' }), 'amf.malformed-xml'],
    [makeAmfXml({ inputId: 'IDT.v1</aces:transformId><aces:transformId>IDT.v2' }), 'amf.missing-element'],
    [`<?xml version="1.0" encoding="UTF-8"?><aces:acesMetadataFile xmlns:aces="${AMF_NAMESPACE_V2}" version="2.0"><aces:clipId><aces:clipName>SHOT_030</aces:clipName></aces:clipId><aces:pipeline><aces:inputTransform><aces:transformId>IDT.v1</aces:transformId></aces:inputTransform><aces:outputTransform><aces:transformId>ODT.v1</aces:transformId><aces:referenceRenderingTransform><aces:transformId>RRT.v1</aces:transformId></aces:referenceRenderingTransform><aces:outputDeviceTransform><aces:transformId>ODT.v2</aces:transformId></aces:outputDeviceTransform></aces:outputTransform></aces:pipeline></aces:acesMetadataFile>`, 'amf.conflict-element'],
    ['<aces:acesMetadataFile><unclosed>', 'amf.malformed-xml'],
  ];
  for (const [xml, code] of cases) {
    assert.throws(() => validateAmfXml(xml), (e) => e instanceof ColorError && e.code === code, `期望 ${code}`);
  }
  assert.throws(() => validateAmfXml(makeAmfXml(), { requireDigest: true }), (e) => e instanceof ColorError && e.code === 'amf.missing-digest');
  assert.throws(() => validateAmfXml(makeAmfXml(), { expectedDigest: digest, requireDigest: true }), (e) => e instanceof ColorError && e.code === 'amf.missing-digest');
});

test('Pre-LUT FP16 IEEE-754 精度域编码与核心核归一化', () => {
  assert.equal(float32ToFloat16Bits(0), 0x0000);
  assert.equal(float32ToFloat16Bits(1), 0x3c00);
  assert.equal(float32ToFloat16Bits(FP16_MAX), 0x7bff);
  assert.equal(float16BitsToFloat32(0x3c00), 1);
  assert.equal(float16BitsToFloat32(0x7bff), FP16_MAX);
  assert.equal(sanitizeSceneLinearFp16(Number.NaN), 0);
  assert.equal(sanitizeSceneLinearFp16(Infinity), 0);
  assert.equal(sanitizeSceneLinearFp16(-5), 0);
  assert.equal(sanitizeSceneLinearFp16(1e9), FP16_MAX);
  if (typeof Math.f16round === 'function') {
    for (const v of [0, 1e-6, 0.0031308, 0.18, 1, 2.5, 16.25, 1024.5, FP16_MAX]) assert.equal(roundToFloat16(v), Math.f16round(v));
  }
  for (const k of [buildMieBloomKernel(), buildGaussianKernel1D()]) assert.ok(Math.abs(k.reduce((a, b) => a + b, 0) - 1) < 1e-5);
  assert.throws(() => buildMieBloomKernel({ radius: 257 }), (e) => e instanceof ColorError && e.code === 'usage.bad-argument');
  assert.throws(() => buildGaussianKernel1D({ radius: 257 }), (e) => e instanceof ColorError && e.code === 'usage.bad-argument');
});

test('Pre-LUT FP16 Mie Bloom 与 Halation: HDR 脉冲单调衰减光晕、能量可控、纯黑全 0、无 NaN/Inf（samples_checked >= 6）', (t) => {
  const black = new Float32Array(13 * 13 * 3);
  const blackMie = applyMieBloomFp16({ rgb: black, width: 13, height: 13 });
  const blackHal = applyHalationFp16({ rgb: black, width: 13, height: 13 });
  assert.equal(blackMie.outputEnergy, 0);
  assert.equal(blackHal.outputEnergy, 0);
  assert.ok(blackMie.rgb.every((v) => v === 0 && !Object.is(v, -0)));
  assert.ok(blackHal.rgb.every((v) => v === 0 && !Object.is(v, -0)));

  let samplesChecked = 0;
  for (const peak of [2.0, 4.0, 8.0, 16.0, 32.0, 64.0]) {
    const { rgb, width, height, mid } = makeImpulse(15, [peak, peak, peak]);
    const mie = applyMieBloomFp16({ rgb, width, height, threshold: 1.0, strength: 0.25, radius: 6, sigma: 1.8 });
    const hal = applyHalationFp16({ rgb, width, height, threshold: 1.0, strength: 0.2, radius: 5, sigma: 1.5 });
    for (const [label, res, strength] of [['mie', mie, 0.25], ['hal', hal, 0.2]]) {
      assert.ok(res.rgb.every((v) => Number.isFinite(v) && v >= 0 && v <= FP16_MAX && v === roundToFloat16(v)));
      assert.ok(res.outputEnergy <= (1 + strength) * res.inputEnergy + 1e-2);
      assert.ok(res.glowEnergy > 0);
      let prev = Infinity;
      for (let d = 1; d <= (label === 'hal' ? 5 : 6); d++) {
        const idx = (mid * width + (mid + d)) * 3, r = res.rgb[idx];
        assert.ok(r <= prev && r >= 0, `${label} 光晕未单调衰减: peak=${peak}, d=${d}`);
        if (d <= 3) assert.ok(r > 0);
        if (label === 'hal' && d <= 3) assert.ok(res.rgb[idx] >= res.rgb[idx + 1] && res.rgb[idx + 1] >= res.rgb[idx + 2]);
        prev = r;
      }
    }
    samplesChecked += 1;
  }
  const poison = new Float32Array([Number.NaN, Infinity, -Infinity, -9, 1e9, 0.5, 0, 0, 0]);
  assert.ok(applyMieBloomFp16({ rgb: poison, width: 3, height: 1, radius: 1 }).rgb.every((v) => Number.isFinite(v) && v >= 0 && v <= FP16_MAX));
  assert.ok(applyHalationFp16({ rgb: poison, width: 3, height: 1, radius: 1 }).rgb.every((v) => Number.isFinite(v) && v >= 0 && v <= FP16_MAX));
  const uniform = new Float32Array(9 * 9 * 3).fill(4.0);
  const uMie = applyMieBloomFp16({ rgb: uniform, width: 9, height: 9, threshold: 1.0, strength: 0.25, radius: 6 });
  const uHal = applyHalationFp16({ rgb: uniform, width: 9, height: 9, threshold: 1.0, strength: 0.2, radius: 5 });
  assert.equal(uMie.rgb[0], uMie.rgb[(4 * 9 + 4) * 3]);
  assert.equal(uHal.rgb[0], uHal.rgb[(4 * 9 + 4) * 3]);
  assert.ok(samplesChecked >= 6);
  t.diagnostic(`samples_checked=${samplesChecked}`);
});

test('模块边界守卫: core/media/color 全部源码零 three、零 beiming/、零直读 process.env', () => {
  for (const file of readdirSync(new URL('.', import.meta.url)).filter((f) => f.endsWith('.mjs') && !f.endsWith('.test.mjs'))) {
    const src = readFileSync(new URL(`./${file}`, import.meta.url), 'utf8');
    assert.doesNotMatch(src, /from\s+['"](?:three|three-webgpu)/, `${file} 不得导入 three`);
    assert.doesNotMatch(src, /from\s+['"][^'"]*beiming\//, `${file} 不得反向依赖 beiming/*`);
    assert.doesNotMatch(src, /\bprocess\.env\b/, `${file} 不得直读 process.env`);
  }
});

test('V3-S3A 5 模块零商业依赖冒烟 + 防假线性化 + resolveOpticalParams 原型污染防护', async () => {
  const kernel = await import('../../kernel/index.mjs');
  const geom = await import('../geom/index.mjs');
  const gates = await import('../../../packages/aesthetic-gates/index.mjs');
  for (const fn of ['filmIrToOtio', 'otioToFilmIr', 'diffOtioTimeline', 'promoteOtioPatch']) {
    assert.equal(typeof kernel[fn], 'function', `kernel/index.mjs must export ${fn}`);
  }
  assert.equal(typeof geom.evaluateGltfValidatorReport, 'function');
  assert.equal(typeof gates.validateGltfFile, 'function');
  assert.equal(typeof gates.checkExrExposure, 'function');

  assert.ok(INPUT_COLOR_SPACES.includes('display-srgb-8bit'));
  assert.ok(OUTPUT_COLOR_SPACES.includes('bt709'));
  assert.equal(OUTPUT_CICP_PROFILES['display-p3'].colorPrimaries, 'smpte432');
  assert.ok(FORBIDDEN_LOG_IDTS.includes('slog3'));
  assert.equal(isLogToLinearIdt('slog3'), true);
  assert.equal(isLogToLinearIdt('iec61966-2-1'), false);

  assert.equal(validateInputColorClassification({ inputColorSpace: 'display-srgb-8bit', idt: 'iec61966-2-1', bitDepth: 8 }).ok, true);
  assert.equal(validateInputColorClassification({ inputColorSpace: 'scene-linear-exr', idt: 'linear-passthrough', bitDepth: 16 }).ok, true);
  assert.equal(validateInputColorClassification({ inputColorSpace: 'camera-log', idt: 'slog3', bitDepth: 10 }).ok, true);
  assert.throws(() => validateInputColorClassification({ inputColorSpace: 'display-srgb-8bit', idt: 'slog3', bitDepth: 8 }), (e) => e instanceof ColorError && e.code === 'amf.false-linearization');
  assert.throws(() => validateInputColorClassification({ inputColorSpace: 'display-srgb-8bit', idt: 'acescct', bitDepth: 8 }), (e) => e instanceof ColorError && e.code === 'amf.false-linearization');
  assert.throws(() => validateInputColorClassification({ inputColorSpace: 'camera-log', idt: 'slog3', bitDepth: 8 }), (e) => e instanceof ColorError && e.code === 'amf.false-linearization');
  assert.throws(() => validateInputColorClassification({ inputColorSpace: 'scene-linear-exr', idt: 'linear-passthrough', bitDepth: 8 }), (e) => e instanceof ColorError && e.code === 'amf.false-linearization');

  assert.deepEqual(FILM_LOOK_STAGE_ORDER.slice(0, 4), ['sanitize-input', 'pre-lut-vignette', 'pre-lut-mie-bloom', 'pre-lut-halation']);
  const merged = resolveOpticalParams({ strength: 0.25, radius: 6, enabled: true }, { strength: 0.4 });
  assert.equal(merged.strength, 0.4);
  assert.equal(merged.radius, 6);
  assert.throws(() => resolveOpticalParams({ strength: 0.25 }, JSON.parse('{"__proto__":{"x":1}}')), ColorError);
  assert.throws(() => resolveOpticalParams({ strength: 0.25 }, { unknown: 1 }), ColorError);
  assert.throws(() => resolveOpticalParams({ strength: 0.25 }, { strength: Number.NaN }), ColorError);
  assert.throws(() => resolveOpticalParams({ enabled: true }, { enabled: 'yes' }), ColorError);
});
