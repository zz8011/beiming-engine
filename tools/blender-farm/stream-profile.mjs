// Blender 5.2 同构极速流式管线配置与质量护栏（HTJ2K32 + 单上下文 GPU OIDN + float32 OCIO）。
import { CliError } from '../../core/foundation/cli.mjs';

const LOSSY = new Set(['DWAA', 'DWAB', 'PXR24', 'B44', 'B44A']);
const LOSSLESS = new Set(['NONE', 'RLE', 'ZIPS', 'ZIP', 'PIZ', 'HTJ2K32', 'HTJ2K256']);
const BAD_BACKENDS = new Set(['', 'NONE', 'NULL', 'UNKNOWN']);
const BOOLS = ['persistentData', 'singleContextGpuOidn', 'ocioFloat32', 'volumeBiased',
  'useLightTree', 'hasExternalImageTextures', 'useTextureCache', 'strictQualityGuard'];
const STRICT_EQ = [['persistentData', true], ['singleContextGpuOidn', true], ['ocioFloat32', true],
  ['ditherIntensity', 0], ['volumeBiased', false], ['useLightTree', true],
  ['denoiser', 'OIDN'], ['oidnQuality', 'HIGH'], ['oidnPrefilter', 'ACCURATE']];

export const STREAM_PROFILE_DEFAULTS = Object.freeze({
  exrFormat: 'OPEN_EXR_MULTILAYER', colorDepth: 16, exrCodec: 'HTJ2K32', persistentData: true,
  singleContextGpuOidn: true, ocioFloat32: true, ditherIntensity: 0, denoiser: 'OIDN',
  oidnQuality: 'HIGH', oidnPrefilter: 'ACCURATE', volumeBiased: false, useLightTree: true,
  hasExternalImageTextures: false, useTextureCache: false, strictQualityGuard: true, overlapFrames: 0,
});

const norm = v => (typeof v === 'string' ? v.trim().toUpperCase() : v);
const okBackend = v => typeof v === 'string' && !BAD_BACKENDS.has(v.trim().toUpperCase());

export function isHomogeneousPool(nodes) {
  if (!Array.isArray(nodes) || !nodes.length) return false;
  if (!nodes.every(n => n && typeof n === 'object' && okBackend(n.backend))) return false;
  return new Set(nodes.map(n => n.backend.trim().toUpperCase())).size === 1;
}

export function resolveStreamOverlap(nodes, req = 0) {
  if (!Number.isSafeInteger(req) || req < 0) throw new CliError('usage.bad-overlap', `非法 overlap: ${req}`);
  return isHomogeneousPool(nodes) ? 0 : req;
}

export function validateStreamingProfile(input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new CliError('contract.stream-profile', '流式配置须为对象');
  }
  const hasTex = input.hasExternalImageTextures === undefined ? false : input.hasExternalImageTextures;
  const p = {
    ...STREAM_PROFILE_DEFAULTS, ...input, hasExternalImageTextures: hasTex,
    useTextureCache: input.useTextureCache === undefined ? hasTex === true : input.useTextureCache,
    exrFormat: norm(input.exrFormat ?? 'OPEN_EXR_MULTILAYER'), exrCodec: norm(input.exrCodec ?? 'HTJ2K32'),
    denoiser: norm(input.denoiser ?? 'OIDN'), oidnQuality: norm(input.oidnQuality ?? 'HIGH'),
    oidnPrefilter: norm(input.oidnPrefilter ?? 'ACCURATE'),
  };
  const v = [];
  const chk = (ok, field, expected, received) => { if (!ok) v.push({ field, expected, received }); };
  for (const f of BOOLS) chk(typeof p[f] === 'boolean', f, 'boolean', p[f]);
  chk(typeof p.exrCodec === 'string' && !LOSSY.has(p.exrCodec) && LOSSLESS.has(p.exrCodec),
    'exrCodec', 'lossless', p.exrCodec);
  chk(p.exrFormat === 'OPEN_EXR_MULTILAYER', 'exrFormat', 'OPEN_EXR_MULTILAYER', p.exrFormat);
  chk(p.colorDepth === 16, 'colorDepth', '16', p.colorDepth);
  chk(Number.isSafeInteger(p.overlapFrames) && p.overlapFrames >= 0, 'overlapFrames', '>=0', p.overlapFrames);
  const d = p.ditherIntensity;
  chk(typeof d === 'number' && Number.isFinite(d) && d >= 0, 'ditherIntensity', '0', d);
  if (input.backend !== undefined) chk(okBackend(input.backend), 'backend', 'valid', input.backend);
  if (input.backends !== undefined) {
    chk(Array.isArray(input.backends) && input.backends.length > 0 && input.backends.every(okBackend),
      'backends', 'valid[]', input.backends);
  }
  if (input.nodes !== undefined) {
    const ok = Array.isArray(input.nodes) && input.nodes.length > 0;
    chk(ok && input.nodes.every(n => n && okBackend(n.backend)), 'nodes', 'valid nodes', input.nodes);
  }
  if (p.strictQualityGuard === true) {
    for (const [f, exp] of STRICT_EQ) chk(p[f] === exp, f, exp, p[f]);
    chk(p.hasExternalImageTextures || !p.useTextureCache, 'useTextureCache', false, p.useTextureCache);
  }
  if (v.length) {
    const msg = v.map(x => `${x.field}=${JSON.stringify(x.received)}`).join('; ');
    throw new CliError('contract.stream-profile', `流式配置拒收: ${msg}`, { data: { violations: v } });
  }
  return { ok: true, profile: p };
}

export const createStreamingProfile = (opts = {}) => validateStreamingProfile(opts).profile;
