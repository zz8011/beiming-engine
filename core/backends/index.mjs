// 北冥引擎 · core/backends 统一导出入口（Rank 2）：全 8 类规范渲染后端稳定桶。
// 同时为外部 Worker 动态探测提供 createRenderBackend / createCoreRenderBackend / default 三个入口。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import { CoreError, plainRecord, unsafeKey } from '../kernel/errors.mjs';
import { validateRenderBackend } from '../kernel/spi.mjs';
import { createBlenderBackend } from './blender.mjs';
import { getBuiltinCapsDescriptor } from './caps.mjs';
import { createIpcJsonlBackend } from './ipc-jsonl.mjs';
import { createPathtraceBackend } from './pathtrace.mjs';
import { createRaeaBackend } from './raea.mjs';
import { createWebGpuRenderBackend } from './webgpu/backend.mjs';
import { openDefaultWebGpuHost } from './webgpu/host.mjs';

export { assertFramePacket, createFramePacket, float32ToFloat16, rgba16fFromFloat32, framePacketByteLength } from './frame-packet.mjs';
export {
  BUILTIN_CAPS_DESCRIPTORS, CANONICAL_BACKEND_IDS, CAPS_FORMAT, VALID_DETERMINISM,
  VALID_PIXEL_FORMATS, VALID_RENDER_MODES, VALID_TRANSPORTS,
  createCapsDescriptor, getBuiltinCapsDescriptor, validateCapsDescriptor,
} from './caps.mjs';
export { PLUGIN_KINDS, PLUGIN_MANIFEST_FORMAT, VALID_ISOLATION, validatePluginManifest } from './plugin-manifest.mjs';
export { DEFAULT_IPC_TIMEOUT_MS, createIpcJsonlBackend, createIpcJsonlClient, decodeIpcFramePacket } from './ipc-jsonl.mjs';
export { computeDirectorySha256, createRaeaBackend, resolveRaeaBinary, verifyRaeaD21Lock } from './raea.mjs';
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

/** 确定性别名表（含规范 ID 幂等映射）。 */
export const BACKEND_ALIAS_MAP = Object.freeze({
  webgpu: 'beiming-webgpu',
  three: 'beiming-webgpu',
  'raster-tsl': 'beiming-webgpu',
  page: 'beiming-page',
  'legacy-page': 'beiming-page',
  raea: 'beiming-raea',
  'ext.raea': 'beiming-raea',
  pathtrace: 'beiming-pt',
  'ext.pt': 'beiming-pt',
  core: 'beiming-core-pt',
  'ext.vork': 'beiming-vork',
  blender: 'ext.blender',
  'beiming-webgpu': 'beiming-webgpu',
  'beiming-page': 'beiming-page',
  'beiming-raea': 'beiming-raea',
  'beiming-pt': 'beiming-pt',
  'beiming-vork': 'beiming-vork',
  'beiming-core-pt': 'beiming-core-pt',
  'ext.blender': 'ext.blender',
});

/** 把别名或规范 ID 解析成规范后端 ID；非法类型、不安全键、未知非规范 ID 一律 Fail-Closed。 */
export function resolveBackendAlias(id) {
  if (typeof id !== 'string' || !ID_RE.test(id) || unsafeKey(id)) {
    throw new CoreError({ code: 'INVALID_VALUE', path: '/id', received: id, expected: '非空、安全的后端别名或规范标识' });
  }
  const mapped = BACKEND_ALIAS_MAP[id];
  if (mapped) return mapped;
  if (id.startsWith('beiming-') || id.startsWith('ext.')) return id;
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

function missingHostBackend(canonicalId) {
  return validateRenderBackend(Object.freeze({
    id: canonicalId,
    canonicalId,
    deviceClass: deviceClassFor(canonicalId),
    capabilities: frozenCapabilities(canonicalId),
    async open() {
      throw new CoreError({
        code: 'ENV_BACKEND_UNAVAILABLE',
        path: '/backend',
        received: canonicalId,
        expected: '由运行时注入该后端的宿主实现',
      });
    },
  }));
}

function createDefaultWebGpu(canonicalId, options) {
  const { openHost, openOffscreenHost, resolveModulePath, probe, loadModule } = options;
  const resolvedOffscreen = openOffscreenHost !== undefined
    ? openOffscreenHost
    : (openHost !== undefined
      ? undefined
      : (hostOpts) => openDefaultWebGpuHost({ ...hostOpts, ...(probe ? { probe } : {}), ...(loadModule ? { loadModule } : {}) }));
  const backend = createWebGpuRenderBackend({ id: canonicalId, openHost, openOffscreenHost: resolvedOffscreen, resolveModulePath });
  return validateRenderBackend(Object.freeze({
    ...backend,
    canonicalId,
    capabilities: frozenCapabilities(canonicalId),
  }));
}

// 声明式后端适配工厂表（零 source/id === 硬编码分支，支持全部 8 类规范后端）
const ADAPTER_FACTORIES = Object.freeze({
  'beiming-webgpu': (id, opts) => createDefaultWebGpu(id, opts),
  'beiming-raea': (_id, opts) => createRaeaBackend(opts),
  'beiming-pt': (id, opts) => createPathtraceBackend({ ...opts, id }),
  'beiming-vork': (id, opts) => createPathtraceBackend({ ...opts, id }),
  'beiming-core-pt': (id, opts) => createPathtraceBackend({ ...opts, id }),
  'ext.blender': (_id, opts) => createBlenderBackend(opts),
  'beiming-page': (id) => missingHostBackend(id),
});

/**
 * 创建标准 RenderBackend（覆盖全部 8 类规范后端：7 内置 + ext.<id>）：
 * - beiming-webgpu 默认绑定统一 WebGPU/TSL 离屏宿主；
 * - beiming-raea / beiming-pt / beiming-vork / beiming-core-pt / ext.blender 经薄 ipc-jsonl 适配器接入（缺二进制或 D21 锁失配 Fail-Closed 抛 ENV_BACKEND_UNAVAILABLE）；
 * - ext.<custom> 若提供 command 则返回 ipc-jsonl 适配器，否则 Fail-Closed。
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
  return missingHostBackend(canonicalId);
}

export const createCoreRenderBackend = createRenderBackend;
export default createRenderBackend;
