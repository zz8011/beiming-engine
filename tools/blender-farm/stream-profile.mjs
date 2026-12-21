// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
// 同构流式极速模式（Streaming Homogeneous OptiX Profile）配置与 A/B 实测避坑硬护栏。
import { CliError } from '../../core/foundation/cli.mjs';
import { backendOf } from './plan.mjs';

export const ALLOWED_STREAM_CODECS = Object.freeze(['HTJ2K', 'PIZ', 'ZIP']);
export const FORBIDDEN_LOSSY_CODECS = Object.freeze(['DWAA', 'DWAB']);
export const STREAM_PROFILE_DEFAULTS = Object.freeze({
  exrFormat: 'OPEN_EXR_MULTILAYER', colorDepth: 16, exrCodec: 'HTJ2K',
  persistentData: true, singleContextGpuOidn: true, ocioFloat32: true, ditherIntensity: 0.0,
  volumeBiased: false, useLightTree: true, denoiser: 'OIDN', denoiseQuality: 'HIGH', denoisePrefilter: 'ACCURATE', strictQualityGuard: true,
});
const normBackend = n => (n && typeof n === 'object' ? backendOf(n).trim().toUpperCase() : '');
export function isHomogeneousPool(nodes = []) {
  const active = (Array.isArray(nodes) ? nodes : []).filter(n => n && typeof n === 'object' && n.enabled !== false);
  const first = active.length ? normBackend(active[0]) : '';
  return Boolean(first) && first !== 'UNKNOWN' && active.every(n => normBackend(n) === first);
}
export function resolveStreamOverlap(nodes, requestedOverlap = 0) {
  if (!Number.isSafeInteger(requestedOverlap) || requestedOverlap < 0) throw new CliError('usage.bad-overlap', `overlap 要是 ≥ 0 的整数，收到 ${requestedOverlap}`);
  return isHomogeneousPool(nodes) ? 0 : requestedOverlap;
}
export function validateStreamProfile(cfg = {}) {
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) throw new CliError('contract.stream-profile', '流式配置必须是对象', { data: { violations: [{ field: 'profile', expected: 'object', received: typeof cfg }] } });
  const hasTex = cfg.hasExternalImageTextures === true, strict = cfg.strictQualityGuard !== false;
  const up = (v, d) => { const x = v === undefined ? d : v; return typeof x === 'string' ? x.trim().toUpperCase() : x; };
  const profile = {
    ...STREAM_PROFILE_DEFAULTS, ...cfg, strictQualityGuard: strict, hasExternalImageTextures: hasTex,
    useTextureCache: cfg.useTextureCache === undefined ? hasTex : cfg.useTextureCache,
    exrCodec: up(cfg.exrCodec, STREAM_PROFILE_DEFAULTS.exrCodec), denoiser: up(cfg.denoiser, STREAM_PROFILE_DEFAULTS.denoiser),
  };
  const violations = [], check = (cond, field, expected, received, why) => { if (!cond) violations.push({ field, expected, received, why }); };
  // DWAA/DWAB 有损编码无论 strict 开关如何一律硬禁，防破坏法线/深度/矢量或降噪输入
  check(!FORBIDDEN_LOSSY_CODECS.includes(profile.exrCodec), 'exrCodec', ALLOWED_STREAM_CODECS.join('|'), profile.exrCodec, '硬禁 DWAA/DWAB 有损编码');
  check(FORBIDDEN_LOSSY_CODECS.includes(profile.exrCodec) || ALLOWED_STREAM_CODECS.includes(profile.exrCodec), 'exrCodec', ALLOWED_STREAM_CODECS.join('|'), profile.exrCodec, '仅允许无损 HTJ2K/PIZ/ZIP');
  check(profile.exrFormat === 'OPEN_EXR_MULTILAYER', 'exrFormat', 'OPEN_EXR_MULTILAYER', profile.exrFormat, '降噪输入须为多层 EXR');
  check(profile.colorDepth === 16 || profile.colorDepth === 32, 'colorDepth', '16|32', profile.colorDepth, 'EXR 位深须为 16 或 32');
  check(typeof profile.ditherIntensity === 'number' && Number.isFinite(profile.ditherIntensity) && profile.ditherIntensity >= 0, 'ditherIntensity', '0', profile.ditherIntensity, 'dither 须为非负有限数');
  if (strict) {
    check(profile.singleContextGpuOidn === true, 'singleContextGpuOidn', true, profile.singleContextGpuOidn, '禁第二 CUDA 上下文防降速 1.4–2.2×');
    check(profile.ocioFloat32 === true, 'ocioFloat32', true, profile.ocioFloat32, '禁 8-bit PNG LUT 中转防色带');
    check(profile.ditherIntensity === 0, 'ditherIntensity', 0, profile.ditherIntensity, '硬禁 dither > 0 防色带闪烁');
    check(hasTex || profile.useTextureCache !== true, 'useTextureCache', false, profile.useTextureCache, '纯程序化场景开纹理缓存实测 +8.1% 负优化');
    check(profile.volumeBiased === false, 'volumeBiased', false, profile.volumeBiased, 'volumeBiased=true 跌至 36.39 dB < 38 dB');
    check(profile.useLightTree === true, 'useLightTree', true, profile.useLightTree, 'useLightTree=false 跌至 34.98 dB');
    check(profile.denoiser === 'OIDN', 'denoiser', 'OIDN', profile.denoiser, '拒用单帧 OPTIX 降噪（跌至 33.49 dB）');
    check(profile.denoiseQuality === 'HIGH' && profile.denoisePrefilter === 'ACCURATE', 'denoiseQuality/Prefilter', 'HIGH/ACCURATE', `${profile.denoiseQuality}/${profile.denoisePrefilter}`, 'OIDN 须锁定 HIGH + ACCURATE');
  }
  if (violations.length) {
    throw new CliError('contract.stream-profile', `流式极速配置被护栏拒收（${violations.length} 项）：${violations.map(v => `${v.field}=${JSON.stringify(v.received)}`).join('；')}`, {
      hint: '恢复 STREAM_PROFILE_DEFAULTS 默认开关（HTJ2K / 单上下文 GPU OIDN / float32 OCIO / dither=0）', data: { violations },
    });
  }
  return { ok: true, profile };
}
export function buildStreamBlenderConfig(cfg = {}) {
  const { profile } = validateStreamProfile(cfg);
  return {
    use_persistent_data: Boolean(profile.persistentData), file_format: profile.exrFormat, color_depth: String(profile.colorDepth),
    exr_codec: profile.exrCodec, use_texture_cache: Boolean(profile.useTextureCache), volume_biased: Boolean(profile.volumeBiased),
    use_light_tree: Boolean(profile.useLightTree), denoiser: profile.denoiser,
    denoising_input_passes: profile.denoisePrefilter === 'ACCURATE' ? 'RGB_ALBEDO_NORMAL' : 'RGB_ALBEDO',
    denoising_quality: profile.denoiseQuality, denoising_use_gpu: Boolean(profile.singleContextGpuOidn),
    dither_intensity: profile.ditherIntensity, ocio_float32: Boolean(profile.ocioFloat32),
  };
}
export function computeTailLatencySec(lastFrameDoneSec, finalMp4Sec) {
  if (!Number.isFinite(lastFrameDoneSec) || !Number.isFinite(finalMp4Sec) || lastFrameDoneSec < 0 || finalMp4Sec < lastFrameDoneSec) throw new CliError('contract.tail-latency', `非法尾延迟时间戳：last=${lastFrameDoneSec}, final=${finalMp4Sec}`);
  return +(finalMp4Sec - lastFrameDoneSec).toFixed(6);
}
