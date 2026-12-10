// 北冥引擎 · 渲染后端能力描述协议（caps/1.0）：覆盖全部 8 类规范后端（7 内置 + ext.<id>）。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import { CoreError, plainRecord, unsafeKey } from '../kernel/errors.mjs';

export const CAPS_FORMAT = 'caps/1.0';
export const VALID_RENDER_MODES = Object.freeze(['stylized-raster', 'realtime-native', 'pathtrace', 'external']);
export const VALID_TRANSPORTS = Object.freeze(['in-process', 'binary-channel', 'ipc-jsonl']);
export const VALID_PIXEL_FORMATS = Object.freeze(['rgba8', 'rgba16f', 'gbrpf32le']);
export const VALID_DETERMINISM = Object.freeze(['hash-cross-machine', 'hash-same-machine', 'non-deterministic']);
export const CANONICAL_BACKEND_IDS = Object.freeze([
  'beiming-webgpu',
  'beiming-page',
  'beiming-raea',
  'beiming-pt',
  'beiming-vork',
  'beiming-core-pt',
  'ext.blender',
]);

/**
 * caps/1.0 BackendId Canonical Regex（EXP-PR56-R1-P2-3）：与 core/backends/index.mjs 的 resolveBackendAlias
 * 自定义后缀语法（PR #50 Custom Suffix Guard）同源，描述符与插件清单因此可往返同一后端工厂：
 * `beiming-<label>` 或 `ext.<label>[.<label>]*`，label 以小写字母/数字开头、其后仅 [a-z0-9_-]；
 * 禁止空后缀、连续点、首尾的 `.` `_` `-`，总长 1..64。
 */
export const BACKEND_ID_RE = Object.freeze(/^(?=.{1,64}$)(?:beiming-[a-z0-9][a-z0-9_-]*|ext\.[a-z0-9][a-z0-9_-]*(?:\.[a-z0-9][a-z0-9_-]*)*)$/);
const SHA256_RE = /^sha256:[0-9a-f]{64}$/;

/**
 * 规范后端标识唯一单源谓词：类型、文法、不安全键三查合一。
 * caps/1.0 描述符、plugin-manifest/1.0 清单与统一后端工厂 resolveBackendAlias 三处只许经由本函数判定，
 * 任何一处不得再手写等价条件（否则三处文法再次漂移）。
 */
export function isCanonicalBackendId(value) {
  return typeof value === 'string' && BACKEND_ID_RE.test(value) && !unsafeKey(value);
}

const fail = (path, expected, received) => {
  throw new CoreError({ code: 'INVALID_VALUE', path, expected, received });
};

function freezeStringList(value, path, allowed = null) {
  if (!Array.isArray(value)) fail(path, '字符串数组', value);
  const out = [];
  const seen = new Set();
  for (let i = 0; i < value.length; i++) {
    const item = value[i];
    if (typeof item !== 'string') fail(`${path}/${i}`, '非空安全字符串', item);
    const trimmed = item.trim();
    if (!trimmed || unsafeKey(trimmed)) fail(`${path}/${i}`, '非空安全字符串', item);
    if (allowed && !allowed.includes(trimmed)) fail(`${path}/${i}`, allowed.join(' | '), item);
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return Object.freeze(out);
}

/** 校验并冻结 caps/1.0 渲染后端能力描述对象（Fail-Closed）。 */
export function validateCapsDescriptor(raw) {
  if (!plainRecord(raw)) fail('/caps', 'caps/1.0 普通对象', raw);
  if (raw.format !== CAPS_FORMAT) fail('/caps/format', CAPS_FORMAT, raw.format);
  if (!isCanonicalBackendId(raw.backendId)) {
    fail('/caps/backendId', 'beiming-* 或 ext.<id> 规范后端标识', raw.backendId);
  }
  if (!VALID_RENDER_MODES.includes(raw.renderMode)) {
    fail('/caps/renderMode', VALID_RENDER_MODES.join(' | '), raw.renderMode);
  }
  if (raw.deviceClass !== 'cpu' && raw.deviceClass !== 'gpu') {
    fail('/caps/deviceClass', 'cpu | gpu', raw.deviceClass);
  }
  if (!VALID_TRANSPORTS.includes(raw.transport)) {
    fail('/caps/transport', VALID_TRANSPORTS.join(' | '), raw.transport);
  }
  const formats = freezeStringList(raw.formats ?? ['rgba8'], '/caps/formats', VALID_PIXEL_FORMATS);
  if (formats.length === 0) fail('/caps/formats', '至少一种像素格式', formats);
  const aov = freezeStringList(raw.aov ?? [], '/caps/aov');
  const sceneQuery = freezeStringList(raw.sceneQuery ?? [], '/caps/sceneQuery');
  const determinism = raw.determinism ?? 'hash-same-machine';
  if (!VALID_DETERMINISM.includes(determinism)) {
    fail('/caps/determinism', VALID_DETERMINISM.join(' | '), determinism);
  }
  const maxResolution = raw.maxResolution ?? [3840, 2160];
  if (!Array.isArray(maxResolution) || maxResolution.length !== 2 || !maxResolution.every((n) => Number.isSafeInteger(n) && n >= 2 && n % 2 === 0)) {
    fail('/caps/maxResolution', '正偶数宽高二元组 [width, height]', maxResolution);
  }
  const supportsProbe = raw.supportsProbe ?? true;
  if (typeof supportsProbe !== 'boolean') fail('/caps/supportsProbe', '布尔值', supportsProbe);
  if (raw.executorDigest !== undefined && (typeof raw.executorDigest !== 'string' || !SHA256_RE.test(raw.executorDigest))) {
    fail('/caps/executorDigest', 'sha256:<64位小写十六进制>', raw.executorDigest);
  }
  return Object.freeze({
    format: CAPS_FORMAT,
    backendId: raw.backendId,
    renderMode: raw.renderMode,
    deviceClass: raw.deviceClass,
    transport: raw.transport,
    formats,
    aov,
    sceneQuery,
    determinism,
    maxResolution: Object.freeze([maxResolution[0], maxResolution[1]]),
    supportsProbe,
    ...(raw.executorDigest ? { executorDigest: raw.executorDigest } : {}),
  });
}

const builtin = (backendId, renderMode, deviceClass, transport, extra = {}) => validateCapsDescriptor({
  format: CAPS_FORMAT,
  backendId,
  renderMode,
  deviceClass,
  transport,
  ...extra,
});

export const BUILTIN_CAPS_DESCRIPTORS = Object.freeze({
  'beiming-webgpu': builtin('beiming-webgpu', 'stylized-raster', 'gpu', 'in-process', {
    formats: ['rgba8', 'rgba16f'],
    aov: ['depth', 'normal', 'objectId'],
    sceneQuery: ['bbox3d', 'anchor', 'belowGround'],
    maxResolution: [3840, 2160],
  }),
  'beiming-page': builtin('beiming-page', 'stylized-raster', 'cpu', 'binary-channel', {
    formats: ['rgba8'],
    aov: [],
    sceneQuery: ['bbox2d'],
    maxResolution: [3840, 2160],
  }),
  'beiming-raea': builtin('beiming-raea', 'realtime-native', 'gpu', 'ipc-jsonl', {
    formats: ['rgba8', 'rgba16f'],
    aov: ['depth', 'normal', 'objectId'],
    sceneQuery: ['bbox3d', 'anchor'],
    maxResolution: [3840, 2160],
  }),
  'beiming-pt': builtin('beiming-pt', 'pathtrace', 'gpu', 'ipc-jsonl', {
    formats: ['rgba16f', 'rgba8'],
    aov: ['depth', 'normal', 'objectId', 'motion'],
    sceneQuery: ['bbox3d', 'anchor'],
    maxResolution: [4096, 2160],
  }),
  'beiming-vork': builtin('beiming-vork', 'pathtrace', 'gpu', 'ipc-jsonl', {
    formats: ['rgba16f', 'rgba8'],
    aov: ['depth', 'normal', 'objectId'],
    sceneQuery: ['bbox3d'],
    maxResolution: [4096, 2160],
  }),
  'beiming-core-pt': builtin('beiming-core-pt', 'pathtrace', 'gpu', 'ipc-jsonl', {
    formats: ['rgba16f', 'rgba8'],
    aov: ['depth', 'normal', 'objectId'],
    sceneQuery: ['bbox3d'],
    maxResolution: [4096, 2160],
  }),
  'ext.blender': builtin('ext.blender', 'external', 'gpu', 'ipc-jsonl', {
    formats: ['rgba16f', 'rgba8'],
    aov: ['depth', 'normal', 'objectId', 'motion'],
    sceneQuery: ['bbox3d', 'anchor'],
    maxResolution: [4096, 2160],
  }),
});

export function getBuiltinCapsDescriptor(canonicalId) {
  if (!isCanonicalBackendId(canonicalId)) return null;
  if (Object.hasOwn(BUILTIN_CAPS_DESCRIPTORS, canonicalId)) return BUILTIN_CAPS_DESCRIPTORS[canonicalId];
  if (canonicalId.startsWith('ext.')) {
    return builtin(canonicalId, 'external', 'gpu', 'ipc-jsonl', {
      formats: ['rgba8', 'rgba16f'],
      aov: ['depth', 'normal', 'objectId'],
      sceneQuery: ['bbox3d'],
    });
  }
  return null;
}

export function createCapsDescriptor(overrides = {}) {
  if (!plainRecord(overrides)) fail('/caps', 'caps/1.0 配置对象', overrides);
  const base = typeof overrides.backendId === 'string' ? getBuiltinCapsDescriptor(overrides.backendId) : null;
  return validateCapsDescriptor({
    format: CAPS_FORMAT,
    ...(base ?? {}),
    ...overrides,
  });
}
