// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine

// 防假线性化守卫与无商密 OCIO v2.6.0 管线描述符（纯 JS、零原生依赖）。
import { ColorError } from './view-chain.mjs';

export const OCIO_PROFILE_VERSION = '2.6.0';
export const OCIO_DESCRIPTOR_SCHEMA = 'beiming.ocio.pipeline/v1';

const DISPLAY_SRGB_SPACES = new Set(['srgb', 'srgb-8bit', 'display-srgb', 'srgb-texture', 'rec709-display', 'bt709-display', 'gamma2.2']);
const LOG_SPACES = new Set(['acescct', 'acescc', 'logc3', 'logc4', 'slog3', 'log', 'agx-log']);
const SCENE_LINEAR_SPACES = new Set(['acescg', 'aces2065-1', 'linear-rec709', 'linear-srgb', 'linear-p3', 'scene-linear']);
const DISPLAY_TRANSFERS = new Set(['srgb', 'display-srgb', 'srgb-8bit', 'iec61966-2-1', 'gamma2.2', 'bt709', 'rec709-display', 'bt1886']);
const AIGC_DISPLAY_TAG_RE = /(?:^|[^a-z0-9])(aigc|srgb|png|jpeg|jpg|webp|display)(?:$|[^a-z0-9])/;
const VALID_BIT_DEPTHS = new Set([8, 10, 12, 16, 32]);
const norm = (value) => (typeof value === 'string' ? value.trim().toLowerCase() : '');

function classifySpace(token) {
  if (SCENE_LINEAR_SPACES.has(token)) return 'scene-linear';
  if (LOG_SPACES.has(token)) return 'log';
  return DISPLAY_SRGB_SPACES.has(token) ? 'display-srgb' : null;
}

function validateSamples(samples) {
  if (samples === undefined) return;
  if (samples instanceof DataView || (!ArrayBuffer.isView(samples) && !Array.isArray(samples)) || samples.length === 0) {
    throw new ColorError('color.invalid-contract', 'samples 必须是非空数组或非 DataView 的 TypedArray');
  }
  for (let i = 0; i < samples.length; i++) {
    if (typeof samples[i] !== 'number' || !Number.isFinite(samples[i])) {
      throw new ColorError('color.non-finite-sample', `samples[${i}] 不是有限数值：${String(samples[i])}`);
    }
  }
}

/** 防假线性化守卫：拦截将 8-bit AIGC sRGB 或显示编码流误标为 Log / Scene-Linear 送入线性管线。 */
export function assertLinearPipelineInput(input, { allowLog = false } = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new ColorError('color.invalid-contract', '输入色彩契约必须是非空对象');
  }
  const colorSpace = norm(input.colorSpace);
  const kind = classifySpace(colorSpace);
  if (!kind) throw new ColorError('color.unknown-space', `未知或未声明的输入色彩空间：${String(input.colorSpace)}`);

  const declaredSpace = norm(input.declaredSpace);
  const transfer = norm(input.transfer);
  const sourceTag = norm(input.sourceTag ?? input.provenance);
  const eotfApplied = input.eotfApplied === true || input.linearized === true;
  const { bitDepth } = input;
  if (bitDepth !== undefined && (!Number.isInteger(bitDepth) || !VALID_BIT_DEPTHS.has(bitDepth))) {
    throw new ColorError('color.invalid-contract', `bitDepth 必须是 8/10/12/16/32 之一，收到 ${String(bitDepth)}`);
  }
  if (kind === 'display-srgb') throw new ColorError('color.fake-linearization', `禁止将显示编码空间 ${colorSpace} 直接送入线性管线，请先执行 sRGB EOTF 线性化`);
  if (declaredSpace) {
    const declaredKind = classifySpace(declaredSpace);
    if (!declaredKind) throw new ColorError('color.invalid-contract', `未知的源声明空间：${declaredSpace}`);
    if (declaredKind === 'display-srgb' || declaredKind !== kind) throw new ColorError('color.fake-linearization', `源声明空间 ${declaredSpace} 与目标空间 ${colorSpace} 类型不匹配，不得混标`);
    if (declaredKind === 'log' && !allowLog) throw new ColorError('color.fake-linearization', `源声明空间 ${declaredSpace} 为 Log，未经解对数不得作为 ${colorSpace} 送入线性管线`);
  }
  if (DISPLAY_TRANSFERS.has(transfer) || (transfer && ((kind === 'scene-linear' && transfer !== 'linear') || (kind === 'log' && transfer !== 'log')))) {
    throw new ColorError('color.fake-linearization', `传输特性 ${transfer} 与 ${kind} 空间不兼容`);
  }
  if (sourceTag && AIGC_DISPLAY_TAG_RE.test(sourceTag) && !eotfApplied) throw new ColorError('color.fake-linearization', `来源 ${sourceTag} 属显示编码素材，未完成 EOTF 前不得标记为 ${colorSpace}`);
  if (bitDepth === 8) throw new ColorError('color.fake-linearization', `8-bit 量化数据不得直接标记为 ${colorSpace} 送入线性管线`);
  if (bitDepth === undefined && (input.samples instanceof Uint8Array || input.samples instanceof Uint8ClampedArray) && !eotfApplied) {
    throw new ColorError('color.fake-linearization', `未显式去伽马的 8-bit 字节样本不得直接标记为 ${colorSpace} 送入线性管线`);
  }
  if (kind === 'log' && !allowLog) throw new ColorError('color.non-linear-input', `Log 空间 ${colorSpace} 需先解对数或显式开启 allowLog`);
  validateSamples(input.samples);
  return Object.freeze({ colorSpace, kind, bitDepth: bitDepth ?? null, transfer: transfer || (kind === 'log' ? 'log' : 'linear'), eotfApplied });
}

/** 创建无商密、可确定性序列化的 OCIO v2.6.0 管线描述符。 */
export function createOcioPipelineDescriptor({
  configName = 'beiming-cleanroom-aces-2.0', workingSpace = 'acescg', viewName = 'AgX',
  display = 'sRGB', look = 'mhc', preLutEnabled = true, preLutPrecision = 'fp16',
  preLutOperators = ['mie-bloom', 'film-halation'], minLinearBitDepth = 16,
} = {}) {
  const ws = norm(workingSpace);
  return validateOcioPipelineDescriptor(Object.freeze({
    schema: OCIO_DESCRIPTOR_SCHEMA,
    ocioProfileVersion: OCIO_PROFILE_VERSION,
    configName,
    roles: Object.freeze({ scene_linear: ws, rendering: ws, compositing_log: 'acescct', color_picking: 'srgb-8bit', data: 'raw' }),
    preLutStage: Object.freeze({ enabled: Boolean(preLutEnabled), precision: norm(preLutPrecision), domain: 'scene-linear', operators: Object.freeze([...preLutOperators].map(norm)) }),
    viewTransform: Object.freeze({ name: viewName, display, look }),
    inputPolicy: Object.freeze({ rejectFakeLinearization: true, rejectUnencodedSrgb8Bit: true, minLinearBitDepth }),
  }));
}

/** 校验 OCIO v2.6.0 管线描述符契约。 */
export function validateOcioPipelineDescriptor(desc) {
  if (!desc || typeof desc !== 'object' || Array.isArray(desc)) {
    throw new ColorError('ocio.invalid-descriptor', 'OCIO 管线描述符必须是对象');
  }
  if (desc.schema !== OCIO_DESCRIPTOR_SCHEMA) {
    throw new ColorError('ocio.invalid-schema', `OCIO 描述符 schema 必须为 ${OCIO_DESCRIPTOR_SCHEMA}`);
  }
  if (typeof desc.ocioProfileVersion !== 'string' || !/^2\.6\.\d+$/.test(desc.ocioProfileVersion)) {
    throw new ColorError('ocio.unsupported-version', `仅支持 OCIO v2.6.x，收到 ${String(desc.ocioProfileVersion)}`);
  }
  if (classifySpace(norm(desc.roles?.scene_linear)) !== 'scene-linear' || classifySpace(norm(desc.roles?.rendering)) !== 'scene-linear') {
    throw new ColorError('ocio.invalid-working-space', `scene_linear 与 rendering 角色必须是场景线性空间，收到 ${String(desc.roles?.scene_linear)} / ${String(desc.roles?.rendering)}`);
  }
  const pre = desc.preLutStage;
  if (!pre || pre.domain !== 'scene-linear' || !['fp16', 'fp32'].includes(pre.precision)) {
    throw new ColorError('ocio.invalid-prelut-stage', 'preLutStage 必须在 scene-linear 域使用 fp16 或 fp32 精度');
  }
  const p = desc.inputPolicy;
  if (p?.rejectFakeLinearization !== true || p?.rejectUnencodedSrgb8Bit !== true || !Number.isInteger(p?.minLinearBitDepth) || p.minLinearBitDepth < 16) {
    throw new ColorError('ocio.weak-input-policy', 'inputPolicy 必须启用防假线性化、拒绝未解码 8-bit sRGB 且 minLinearBitDepth >= 16');
  }
  return desc;
}
