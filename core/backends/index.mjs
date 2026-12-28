// 北冥引擎 · core/backends 统一导出入口（Unified Backends Registry，Rank 2）：全 8 类规范渲染后端稳定桶。
// 同时为外部 Worker 动态探测提供 createRenderBackend / createCoreRenderBackend / default 三个入口。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { CoreError, plainRecord, unsafeKey } from '../kernel/errors.mjs';
import { validateRenderBackend } from '../kernel/spi.mjs';
import { createBlenderBackend } from './blender.mjs';
import { CANONICAL_BACKEND_IDS, getBuiltinCapsDescriptor, isCanonicalBackendId } from './caps.mjs';
import { createIpcJsonlBackend } from './ipc-jsonl.mjs';
import { createPathtraceBackend } from './pathtrace.mjs';
import { PLUGIN_MANIFEST_FORMAT, registerManifestBackend, validatePluginManifest } from './plugin-manifest.mjs';
import { createR3dBackend } from './r3d.mjs';
import { createWebGpuRenderBackend } from './webgpu/backend.mjs';
import { openDefaultWebGpuHost } from './webgpu/host.mjs';

export { assertFramePacket, createFramePacket, float32ToFloat16, rgba16fFromFloat32, framePacketByteLength } from './frame-packet.mjs';
export {
  BACKEND_ID_RE, BUILTIN_CAPS_DESCRIPTORS, CANONICAL_BACKEND_IDS, CAPS_FORMAT, VALID_DETERMINISM,
  VALID_PIXEL_FORMATS, VALID_RENDER_MODES, VALID_TRANSPORTS,
  createCapsDescriptor, getBuiltinCapsDescriptor, validateCapsDescriptor,
} from './caps.mjs';
export {
  LOADABLE_ISOLATION, LOADABLE_PLUGIN_KIND, PLUGIN_KINDS, PLUGIN_MANIFEST_FORMAT, VALID_ISOLATION,
  assertLoadablePlugin, checkManifestBackend, registerManifestBackend, validatePluginManifest,
} from './plugin-manifest.mjs';
export { DEFAULT_IPC_TIMEOUT_MS, createIpcJsonlBackend, createIpcJsonlClient, decodeIpcFramePacket } from './ipc-jsonl.mjs';
export {
  ALLOWED_HYBRID_REF_CLASSES, GEN_IMAGE_BACKEND_ID, GEN_IMAGE_CONTRACT_FORMAT, GEN_MEDIA_CONTRACTS,
  GEN_MEDIA_SCHEMA, GEN_VIDEO_BACKEND_ID, GEN_VIDEO_CONTRACT_FORMAT, RETAKE_BUDGET_MAX, RETAKE_BUDGET_MIN,
  VALID_GEN_IMAGE_MODES, VALID_GEN_VIDEO_MODES, VALID_REF_CLASSES, VALID_RENDER_TIERS, VALID_TARGET_STYLES,
  assertSafeRelativePath, assertSafeWorkspacePath, buildGenImageRequest, buildGenVideoRequest,
  computeGenShotHash, validateGenImageRequest, validateGenVideoRequest,
} from './gen-media/contract.mjs';
export { createGenMediaAdapter, validateGenMediaPluginManifest, validateGenMediaResponse } from './gen-media/adapter.mjs';
export { computeDirectorySha256, createR3dBackend, resolveR3dBinary, verifyR3dD21Lock } from './r3d.mjs';
export { PATHTRACE_BACKEND_ENV_KEYS, createPathtraceBackend, resolvePathtraceBinary } from './pathtrace.mjs';
export { BLENDER_ENV_KEYS, createBlenderBackend, resolveBlenderBinary } from './blender.mjs';
export { createWebGpuRenderBackend, isCompiledShotPlan, parseFpsNumber } from './webgpu/backend.mjs';
export {
  DEVICE_REQUEST_TIMEOUT_MS, compareHostFrames, createFrameClock, createHost, createRgbaReader,
  installEngineEmptyDrawGuard, installTextureNodeNullGuard, linearRgbaToUint8,
  openDefaultWebGpuHost, openOffscreenHost, probeOffscreenGpu, releaseDevice, requestDeviceWithTimeout,
} from './webgpu/host.mjs';
export { NO_HIT_DEPTH, createAuxPass } from './webgpu/aov.mjs';
export { createBinaryFrameChannel, MAX_MESSAGE } from './page/binary-channel.mjs';

const ID_RE = /^[a-z][a-z0-9._-]{0,63}$/;
const CPU_BACKENDS = new Set(['beiming-page']);
const MISSING_HOST = '由运行时注入该后端的宿主实现';

/** 确定性别名表（含规范 ID 幂等映射）。 */
export const BACKEND_ALIAS_MAP = Object.freeze({
  webgpu: 'beiming-webgpu',
  three: 'beiming-webgpu',
  'raster-tsl': 'beiming-webgpu',
  page: 'beiming-page',
  'legacy-page': 'beiming-page',
  r3d: 'beiming-r3d',
  'ext.r3d': 'beiming-r3d',
  pathtrace: 'beiming-pt',
  'ext.pt': 'beiming-pt',
  core: 'beiming-core-pt',
  'ext.vork': 'beiming-vork',
  blender: 'ext.blender',
  'beiming-webgpu': 'beiming-webgpu',
  'beiming-page': 'beiming-page',
  'beiming-r3d': 'beiming-r3d',
  'beiming-pt': 'beiming-pt',
  'beiming-vork': 'beiming-vork',
  'beiming-core-pt': 'beiming-core-pt',
  'ext.blender': 'ext.blender',
});

/**
 * 把别名或规范 ID 解析成规范后端 ID；非法类型、不安全键、未知非规范 ID 一律 Fail-Closed。
 * 自定义后缀只放行语法完整的 beiming-<label> / ext.<label>[.<label>]*，不做前缀直通；
 * 语法与 caps/1.0 的 isCanonicalBackendId 同源。
 */
export function resolveBackendAlias(id) {
  if (typeof id !== 'string' || !ID_RE.test(id) || unsafeKey(id)) {
    throw new CoreError({ code: 'INVALID_VALUE', path: '/id', received: id, expected: '非空、安全的后端别名或规范标识' });
  }
  const mapped = BACKEND_ALIAS_MAP[id];
  if (mapped) return mapped;
  if (isCanonicalBackendId(id)) return id;
  throw new CoreError({ code: 'INVALID_VALUE', path: '/id', received: id, expected: '已知后端别名或 beiming-* / ext.* 规范标识' });
}

const deviceClassFor = (canonicalId) => (CPU_BACKENDS.has(canonicalId) ? 'cpu' : 'gpu');

function frozenCapabilities(canonicalId) {
  const desc = getBuiltinCapsDescriptor(canonicalId);
  if (canonicalId === 'beiming-webgpu' && desc) {
    return Object.freeze({ aov: desc.aov, sceneQuery: desc.sceneQuery });
  }
  return Object.freeze({ aov: Object.freeze([]), sceneQuery: Object.freeze([]) });
}

/**
 * 默认宿主缺少 loadModule 时的 Fail-Fast 契约桩：统一后端工厂不做动态 import，不自带按运行期路径
 * import 作品模块的加载器；标准编译镜头的字符串 shot.module 必须由调用方经 createRenderBackend({ loadModule }) 显式注入加载器。
 */
export function requireInjectedLoadModule(modulePath) {
  throw new CoreError({
    code: 'INVALID_VALUE',
    path: '/module',
    expected: '调用方经 createRenderBackend({ id, loadModule }) 显式注入作品模块加载器',
    received: modulePath,
  });
}

/** 缺宿主占位描述符：形状合法但 open() Fail-Closed（未注入实现 = ENV_BACKEND_MISSING，区别于环境不可用）。 */
function missingHostBackend(canonicalId, expected = MISSING_HOST) {
  return validateRenderBackend(Object.freeze({
    id: canonicalId,
    canonicalId,
    deviceClass: deviceClassFor(canonicalId),
    capabilities: frozenCapabilities(canonicalId),
    async open() {
      throw new CoreError({ code: 'ENV_BACKEND_MISSING', path: '/backend', received: canonicalId, expected });
    },
  }));
}

/**
 * 默认宿主的真实能力：core/backends/webgpu/host.mjs 的 createHost() 只交 color pixels（renderFrame 返回 Uint8Array）
 * 且不实现 queryScene，故默认路径的 aov / sceneQuery 均为空。
 */
const DEFAULT_HOST_CAPABILITIES = Object.freeze({ aov: Object.freeze([]), sceneQuery: Object.freeze([]) });

function createDefaultWebGpu(canonicalId, options) {
  const { openHost, openOffscreenHost, resolveModulePath, probe, loadModule } = options;
  const usesDefaultHost = openHost === undefined && openOffscreenHost === undefined;
  // 默认宿主只认调用方显式注入的加载器；缺省时字符串 module 在装载前由契约桩拒绝。
  const hostLoadModule = typeof loadModule === 'function' ? loadModule : requireInjectedLoadModule;
  const resolvedOffscreen = openOffscreenHost !== undefined
    ? openOffscreenHost
    : (openHost !== undefined
      ? undefined
      : (hostOpts) => openDefaultWebGpuHost({ ...hostOpts, ...(probe ? { probe } : {}), loadModule: hostLoadModule }));
  const backend = createWebGpuRenderBackend({ id: canonicalId, openHost, openOffscreenHost: resolvedOffscreen, resolveModulePath });
  // capabilities truth alignment：默认宿主按实收窄；注入宿主由调用方自带实现，沿用规范描述符能力。
  return validateRenderBackend(Object.freeze({
    ...backend,
    canonicalId,
    capabilities: usesDefaultHost ? DEFAULT_HOST_CAPABILITIES : frozenCapabilities(canonicalId),
  }));
}

// 声明式后端适配工厂表（零 source/id === 硬编码分支，覆盖 7 个内置规范后端）。
const ADAPTER_FACTORIES = Object.freeze({
  'beiming-webgpu': (id, opts) => createDefaultWebGpu(id, opts),
  'beiming-r3d': (_id, opts) => createR3dBackend(opts),
  'beiming-pt': (id, opts) => createPathtraceBackend({ ...opts, id }),
  'beiming-vork': (id, opts) => createPathtraceBackend({ ...opts, id }),
  'beiming-core-pt': (id, opts) => createPathtraceBackend({ ...opts, id }),
  'ext.blender': (_id, opts) => createBlenderBackend(opts),
  'beiming-page': (id) => missingHostBackend(id),
});

/**
 * 创建标准 RenderBackend（覆盖全部 8 类规范后端：7 内置 + ext.<id>）：
 * - beiming-webgpu 默认绑定统一 WebGPU/TSL 离屏宿主，缺 WebGPU 时 Fail-Closed 抛 ENV_BACKEND_UNAVAILABLE；
 *   默认宿主 capabilities 按其真实实现收窄（仅 color pixels，无 aov / sceneQuery）；字符串 module 必须由调用方
 *   显式注入 loadModule，缺省即 Fail-Fast（requireInjectedLoadModule）；
 * - beiming-r3d / beiming-pt / beiming-vork / beiming-core-pt / ext.blender 经薄 ipc-jsonl 适配器接入，缺二进制或 D21 锁失配 Fail-Closed；
 * - 自定义后缀后端（beiming-* / ext.*）提供 command 时返回 ipc-jsonl 适配器；
 * - 其余（beiming-page、未提供 command 的自定义后缀）返回缺宿主占位描述符，open() 抛 ENV_BACKEND_MISSING。
 */
export function createRenderBackend(options = {}) {
  if (!plainRecord(options)) {
    throw new CoreError({ code: 'INVALID_VALUE', path: '/', received: options === null ? null : typeof options, expected: '非空普通对象' });
  }
  const canonicalId = resolveBackendAlias(options.id);
  const deviceClass = options.deviceClass;
  if (deviceClass !== undefined) {
    const trueClass = deviceClassFor(canonicalId);
    if (deviceClass !== 'gpu' && deviceClass !== 'cpu') {
      throw new CoreError({ code: 'INVALID_VALUE', path: '/deviceClass', received: deviceClass, expected: 'gpu 或 cpu' });
    }
    if (deviceClass !== trueClass) {
      throw new CoreError({ code: 'INVALID_VALUE', path: '/deviceClass', received: deviceClass, expected: trueClass });
    }
  }

  const factory = Object.hasOwn(ADAPTER_FACTORIES, canonicalId) ? ADAPTER_FACTORIES[canonicalId] : null;
  if (factory) return factory(canonicalId, options);
  if (typeof options.command === 'string' && options.command.trim()) {
    return createIpcJsonlBackend({ ...options, id: canonicalId });
  }
  return missingHostBackend(canonicalId, `${MISSING_HOST}，或提供 command 接入 ipc-jsonl 适配器`);
}

// 内置后端的入口文件（相对 core/backends/）。内置后端和外部插件同用 plugin-manifest/1.0 清单、同走 registerManifestBackend 进登记表。
const BUILTIN_ENTRIES = Object.freeze({
  'beiming-webgpu': 'webgpu/backend.mjs',
  'beiming-page': 'index.mjs',
  'beiming-r3d': 'r3d.mjs',
  'beiming-pt': 'pathtrace.mjs',
  'beiming-vork': 'pathtrace.mjs',
  'beiming-core-pt': 'pathtrace.mjs',
  'ext.blender': 'blender.mjs',
});

let builtinManifests = null;
/**
 * 每个内置后端一份合规的插件清单（按 CANONICAL_BACKEND_IDS 的顺序）。摘要锁是入口文件当前内容的 sha256：
 * 内置后端随引擎一起发，不另做登记时比对，这里只为和外部插件用同一份格式；第一次调用时才读文件。
 */
export function builtinBackendManifests() {
  builtinManifests ??= Object.freeze(CANONICAL_BACKEND_IDS.map((backendId) => {
    const entry = BUILTIN_ENTRIES[backendId];
    const digest = createHash('sha256').update(readFileSync(new URL(entry, import.meta.url))).digest('hex');
    return validatePluginManifest({
      format: PLUGIN_MANIFEST_FORMAT, id: backendId, version: '1.0.0', kind: 'render-backend', license: 'MIT',
      isolation: 'in-process', entry, executorDigest: `sha256:${digest}`, backendId, caps: getBuiltinCapsDescriptor(backendId),
    });
  }));
  return builtinManifests;
}

/** 按清单把内置后端登记进 registry（only 限定登记哪几个，其余选项转给 createRenderBackend）；返回登记了的清单。 */
export function registerBuiltinBackends(registry, { only = CANONICAL_BACKEND_IDS, ...options } = {}) {
  return builtinBackendManifests().filter((m) => only.includes(m.backendId))
    .map((m) => registerManifestBackend(registry, m, createRenderBackend({ ...options, id: m.backendId })));
}

export const createCoreRenderBackend = createRenderBackend;
export default createRenderBackend;
