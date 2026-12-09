// 北冥引擎 · core/backends 统一导出入口（Rank 2）：渲染后端稳定桶。
// 同时为外部 Worker 动态探测提供 createRenderBackend / createCoreRenderBackend / default 三个入口。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import { CoreError, plainRecord, unsafeKey } from '../kernel/errors.mjs';
import { validateRenderBackend } from '../kernel/spi.mjs';
import { createWebGpuRenderBackend } from './webgpu/backend.mjs';
import { openDefaultWebGpuHost } from './webgpu/host.mjs';

export { assertFramePacket, createFramePacket, float32ToFloat16, rgba16fFromFloat32, framePacketByteLength } from './frame-packet.mjs';
export { createWebGpuRenderBackend, isCompiledShotPlan, parseFpsNumber } from './webgpu/backend.mjs';
export {
  DEVICE_REQUEST_TIMEOUT_MS,
  compareHostFrames,
  createFrameClock,
  createHost,
  createRgbaReader,
  installEngineEmptyDrawGuard,
  installTextureNodeNullGuard,
  linearRgbaToUint8,
  openDefaultWebGpuHost,
  openOffscreenHost,
  probeOffscreenGpu,
  releaseDevice,
  requestDeviceWithTimeout,
} from './webgpu/host.mjs';
export { NO_HIT_DEPTH, createAuxPass } from './webgpu/aov.mjs';
export { createBinaryFrameChannel, MAX_MESSAGE } from './page/binary-channel.mjs';

const ID_RE = /^[a-z][a-z0-9._-]{0,63}$/;
const AOV = Object.freeze(['depth', 'normal', 'objectId']);
const SCENE_QUERY = Object.freeze(['bbox3d', 'anchor', 'belowGround']);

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

function deviceClassFor(canonicalId) {
  return canonicalId === 'beiming-page' ? 'cpu' : 'gpu';
}

function frozenCapabilities(canonicalId) {
  if (canonicalId === 'beiming-webgpu') {
    return Object.freeze({ aov: Object.freeze([...AOV]), sceneQuery: Object.freeze([...SCENE_QUERY]) });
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

/**
 * 创建标准 RenderBackend：
 * - canonicalId 为 beiming-webgpu 时，默认绑定 core/backends/webgpu/host.mjs 统一离屏宿主
 *   （支持外部注入 openHost / openOffscreenHost；缺 WebGPU 硬件或依赖时在 open() 中 Fail-Closed 抛 ENV_BACKEND_UNAVAILABLE）；
 * - 其余规范后端返回冻结描述符，open() 在缺宿主时 Fail-Closed 抛 ENV_BACKEND_UNAVAILABLE。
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

  const { openHost, openOffscreenHost, resolveModulePath, probe, loadModule } = options;
  if (canonicalId === 'beiming-webgpu') {
    const resolvedOffscreen = openOffscreenHost !== undefined
      ? openOffscreenHost
      : (openHost !== undefined
        ? undefined
        : (hostOpts) => openDefaultWebGpuHost({ ...hostOpts, ...(probe ? { probe } : {}), ...(loadModule ? { loadModule } : {}) }));
    const backend = createWebGpuRenderBackend({
      id: canonicalId,
      openHost,
      openOffscreenHost: resolvedOffscreen,
      resolveModulePath,
    });
    return validateRenderBackend(Object.freeze({
      ...backend,
      canonicalId,
      capabilities: frozenCapabilities(canonicalId),
    }));
  }
  return missingHostBackend(canonicalId);
}

export const createCoreRenderBackend = createRenderBackend;
export default createRenderBackend;
