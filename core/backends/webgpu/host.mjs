// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
// 做法参考 pascalorg/editor@470a4857:packages/viewer/src/engine/{renderer-lifecycle.ts:33-109,renderer-capability.ts:65-120}
// 做法参考 pascalorg/editor@470a4857:packages/viewer/src/lib/texture-node-guard.ts:27-44

// 统一 WebGPU/TSL 无头离屏宿主（Node + Dawn WebGPU）：
// 1. 统一帧时钟、RGBA8 对齐读回池、GPU 侧 BT.709 YUV420p 打包与 RenderTarget 生命周期管理；
// 2. 内置三重稳定性防护：installEngineEmptyDrawGuard、installTextureNodeNullGuard、15s 超时 + 强制 releaseDevice；
// 3. 承载 probeOffscreenGpu / compareHostFrames / linearRgbaToUint8，作为统一离屏宿主的唯一实现。

import { clearTimeout, setTimeout } from 'node:timers';
import { CoreError } from '../../kernel/errors.mjs';
import { createPostProcessingResources } from './tsl/resources.mjs';
import { compareHostFrames, createFrameClock, createRgbaReader, linearRgbaToUint8 } from './host-utils.mjs';
import { collectFrameTelemetry } from './telemetry.mjs';
import { createYuvPacker, rgbaToYuv420pCpu } from './yuv.mjs';

export { compareHostFrames, createFrameClock, createRgbaReader, createYuvPacker, linearRgbaToUint8, rgbaToYuv420pCpu };

export const DEVICE_REQUEST_TIMEOUT_MS = 15_000;

let gpuCache = null;
let initChain = Promise.resolve();

function withInitLock(fn) {
  const run = initChain.then(fn, fn);
  initChain = run.catch(() => { /* 串行队列继续承接后续任务 */ });
  return run;
}

function backendUnavailable(message, received = 'beiming-webgpu') {
  return new CoreError({ code: 'ENV_BACKEND_UNAVAILABLE', path: '/backend', received, expected: message });
}

function badArgument(message, path = '/', received = null) {
  return new CoreError({ code: 'INVALID_VALUE', path, received, expected: message });
}

/** 安全释放 GPUDevice（幂等、忽略二次销毁异常）。 */
export function releaseDevice(device) {
  if (!device || typeof device.destroy !== 'function') return false;
  try {
    device.destroy();
    return true;
  } catch {
    /* 设备已销毁或驱动已回收 */
    return false;
  }
}

/**
 * 带 15_000 ms 超时竞速与 AbortSignal 保护的 GPUDevice 申请。
 * 若超时、中止或晚到 resolve，立即调用 device.destroy() 防止常驻 Worker 显存泄漏。
 */
export async function requestDeviceWithTimeout(adapter, descriptor, { timeoutMs = DEVICE_REQUEST_TIMEOUT_MS, signal } = {}) {
  if (!adapter || typeof adapter.requestDevice !== 'function') {
    throw backendUnavailable('WebGPU 适配器不可用，无法申请 GPUDevice');
  }
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1) {
    throw badArgument('timeoutMs 必须是正整数', '/timeoutMs', timeoutMs);
  }
  if (signal?.aborted) {
    throw backendUnavailable(`GPUDevice 申请已被中止：${String(signal.reason ?? 'aborted')}`);
  }

  let settled = false;
  let timer = null;
  let onAbort = null;

  const reqPromise = Promise.resolve().then(() => adapter.requestDevice(descriptor));

  const guarded = reqPromise.then(
    (device) => {
      if (settled) {
        releaseDevice(device);
        return null;
      }
      return device;
    },
    (err) => {
      if (settled) return null;
      throw err;
    },
  );

  try {
    const race = [
      guarded,
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          reject(backendUnavailable(`WebGPU adapter.requestDevice 超时（${timeoutMs} ms）`));
        }, timeoutMs);
      }),
    ];
    if (signal) {
      race.push(new Promise((_, reject) => {
        onAbort = () => reject(backendUnavailable(`GPUDevice 申请在等待期间被中止：${String(signal.reason ?? 'aborted')}`));
        signal.addEventListener('abort', onAbort, { once: true });
      }));
    }
    const device = await Promise.race(race);
    settled = true;
    if (!device) throw backendUnavailable('WebGPU adapter.requestDevice 返回空设备');
    return device;
  } catch (err) {
    settled = true;
    if (err instanceof CoreError) throw err;
    throw backendUnavailable(`Dawn 创建 GPUDevice 失败：${err?.message ?? String(err)}`);
  } finally {
    if (timer !== null) clearTimeout(timer);
    if (onAbort && signal) signal.removeEventListener('abort', onAbort);
  }
}

const emptyDrawWrapped = new WeakSet();

function isEmptyDrawGeometry(geometry) {
  if (!geometry) return true;
  const posCount = geometry.attributes?.position?.count ?? 0;
  if (!(posCount > 0)) return true;
  if (geometry.drawRange && geometry.drawRange.count === 0) return true;
  return false;
}

/**
 * 防护 1：拦截 0 顶点与 drawRange.count === 0 的空绘制（包裹 backend.draw 与 setRenderObjectFunction），
 * 防止第 0 帧粒子/排字空绘制毒化整条 WebGPU CommandEncoder。
 */
export function installEngineEmptyDrawGuard(renderer) {
  if (!renderer || typeof renderer !== 'object') {
    throw new TypeError('installEngineEmptyDrawGuard 需要 renderer 对象');
  }
  if (emptyDrawWrapped.has(renderer)) {
    return renderer.__beimingEmptyDrawGuard;
  }

  let dropped = 0;
  const backend = renderer.backend;
  if (backend && typeof backend.draw === 'function') {
    const origDraw = backend.draw;
    backend.draw = function guardedDraw(renderObject, info) {
      const geo = renderObject?.geometry ?? renderObject?.object?.geometry;
      if (geo !== undefined && isEmptyDrawGeometry(geo)) {
        dropped++;
        return undefined;
      }
      return origDraw.call(this, renderObject, info);
    };
  }

  if (typeof renderer.setRenderObjectFunction === 'function') {
    const origSetRenderObject = renderer.setRenderObjectFunction;
    renderer.setRenderObjectFunction = function guardedSetRenderObjectFunction(fn) {
      if (typeof fn !== 'function') return origSetRenderObject.call(this, fn);
      return origSetRenderObject.call(this, function guardedRenderObject(object, scene, camera, geometry, material, group, lightsNode, clippingContext, passId) {
        if (isEmptyDrawGeometry(geometry ?? object?.geometry)) {
          dropped++;
          return undefined;
        }
        return fn.call(this, object, scene, camera, geometry, material, group, lightsNode, clippingContext, passId);
      });
    };
  }

  const handle = { droppedCount: () => dropped };
  emptyDrawWrapped.add(renderer);
  Object.defineProperty(renderer, '__beimingEmptyDrawGuard', { value: handle, configurable: true });
  return handle;
}

const nullTexturePatched = new WeakSet();

/**
 * 防护 2：进程级幂等补丁 THREE.TextureNode.prototype.update，
 * 当 this.value == null 时兜底 1×1 黑色 DataTexture，杜绝覆盖材质 Pass 整帧黑屏崩溃。
 */
export function installTextureNodeNullGuard(THREE) {
  const proto = THREE?.TextureNode?.prototype;
  if (!proto || typeof proto.update !== 'function') return { patched: false, fallbackTexture: null };
  if (nullTexturePatched.has(proto)) return proto.__beimingTextureNullGuard;

  let fallbackTexture = null;
  const ensureFallback = () => {
    if (!fallbackTexture) {
      fallbackTexture = new THREE.DataTexture(new Uint8Array([0, 0, 0, 255]), 1, 1);
      fallbackTexture.name = '__beiming_null_fallback_1x1__';
      fallbackTexture.needsUpdate = true;
    }
    return fallbackTexture;
  };

  let fallbackHits = 0;
  const origUpdate = proto.update;
  proto.update = function guardedTextureNodeUpdate(...args) {
    if (this.value == null) {
      fallbackHits++;
      this.value = ensureFallback();
    }
    return origUpdate.apply(this, args);
  };

  const handle = {
    patched: true,
    fallbackCount: () => fallbackHits,
    getFallbackTexture: ensureFallback,
  };
  nullTexturePatched.add(proto);
  Object.defineProperty(proto, '__beimingTextureNullGuard', { value: handle, configurable: true });
  return handle;
}

/** 探测并装载 Node + Dawn WebGPU 与 three（静态字面量导入，满足架构守卫）。 */
export async function probeOffscreenGpu({ loader = null } = {}) {
  const modules = loader || gpuCache ? null : await Promise.all([import('three/webgpu'), import('three/tsl')]);
  try {
    if (loader) {
      const loaded = await loader();
      if (!loaded?.adapter) return { available: false, reason: loaded?.reason ?? '未找到可用 WebGPU 适配器' };
      return { available: true, THREE: loaded.THREE, TSL: loaded.TSL, adapter: loaded.adapter };
    }
    if (!gpuCache) {
      const dawn = await import('webgpu');
      const [THREE, TSL] = modules;
      Object.assign(globalThis, dawn.globals);
      const gpu = dawn.create([]);
      if (globalThis.navigator) Object.defineProperty(globalThis.navigator, 'gpu', { value: gpu, configurable: true });
      else Object.defineProperty(globalThis, 'navigator', { value: { gpu }, configurable: true });
      gpuCache = { THREE, TSL };
    }
    const adapter = await globalThis.navigator?.gpu?.requestAdapter({ powerPreference: 'high-performance' });
    if (!adapter) return { available: false, reason: 'Dawn 未找到可用的 WebGPU 适配器' };
    return { available: true, THREE: gpuCache.THREE, TSL: gpuCache.TSL, adapter };
  } catch (err) {
    return { available: false, reason: String(err?.message ?? err).split('\n')[0] };
  }
}

/**
 * 统一 WebGPU/TSL 无头离屏宿主：
 * 集成三重稳定性防护、PostProcessingResources LIFO 释放、GPU 侧 YUV420p 打包与 Fail-Closed ENV_BACKEND_UNAVAILABLE。
 */
export async function createHost({
  gpu = null,
  width,
  height,
  fps = 24,
  device = null,
  query = '',
  depthBuffer = true,
  timeoutMs = DEVICE_REQUEST_TIMEOUT_MS,
  signal = null,
  probe = probeOffscreenGpu,
  loadModule = null,
} = {}) {
  if (!Number.isInteger(width) || width <= 0 || !Number.isInteger(height) || height <= 0) {
    throw badArgument(`画幅宽高必须是正整数，收到 ${width}x${height}`, '/size', [width, height]);
  }
  let resolvedGpu = gpu;
  let adapter = gpu?.adapter ?? null;
  if (!resolvedGpu) {
    const probed = await probe();
    if (!probed?.available) {
      throw backendUnavailable(`WebGPU 离屏宿主不可用：${probed?.reason ?? '缺少 WebGPU 硬件或依赖'}`);
    }
    resolvedGpu = probed;
    adapter = probed.adapter;
  }
  const { THREE, TSL } = resolvedGpu;
  installTextureNodeNullGuard(THREE);

  let ownsDevice = false;
  if (!device) {
    const targetAdapter = adapter ?? (await globalThis.navigator?.gpu?.requestAdapter({ powerPreference: 'high-performance' }));
    if (!targetAdapter) throw backendUnavailable('Dawn 拿不到可用的 WebGPU 适配器');
    const features = targetAdapter.features ? [...targetAdapter.features] : [];
    device = await requestDeviceWithTimeout(targetAdapter, { requiredFeatures: features }, { timeoutMs, signal });
    ownsDevice = true;
  }

  const limit = device.limits?.maxTextureDimension2D ?? Infinity;
  if (width > limit || height > limit) {
    if (ownsDevice) releaseDevice(device);
    throw badArgument(`画幅 ${width}x${height} 超过设备纹理边长上限 ${limit}`, '/size', [width, height]);
  }

  const clock = createFrameClock();
  const canvas = {
    width,
    height,
    style: {},
    addEventListener() {},
    removeEventListener() {},
    getContext() { throw new Error('离屏宿主没有画布上下文：作品只能画进宿主给的渲染目标'); },
  };
  let renderer = null;
  let fault = null;
  const recordFault = (info) => {
    fault ??= new CoreError({
      code: 'INTERNAL_BUG',
      path: '/gpu',
      received: info?.message ?? 'device-lost',
      expected: 'GPU 设备保持可用',
    });
  };
  const onGpuError = (event) => recordFault(event?.error ?? event);

  try {
    await withInitLock(async () => {
      const prevSelfDesc = Object.getOwnPropertyDescriptor(globalThis, 'self');
      globalThis.self = clock.self;
      try {
        renderer = new THREE.WebGPURenderer({ canvas, antialias: false, device });
        renderer.onError = renderer.onDeviceLost = recordFault;
        await renderer.init();
        if (!renderer.backend?.isWebGPUBackend) {
          throw backendUnavailable('Dawn 未建立 WebGPU 后端（离屏出片禁止回退到 WebGL）');
        }
        installEngineEmptyDrawGuard(renderer);
      } finally {
        if (prevSelfDesc !== undefined) Object.defineProperty(globalThis, 'self', prevSelfDesc);
        else delete globalThis.self;
      }
    });
  } catch (err) {
    try { await renderer?.dispose?.(); } catch { /* 忽略初始化失败后的清理异常 */ }
    if (ownsDevice) releaseDevice(device);
    throw err;
  }

  device.addEventListener?.('uncapturederror', onGpuError);
  const check = () => { if (fault) throw fault; };
  renderer.setSize(width, height, false);

  const resources = createPostProcessingResources();
  const target = resources.track(new THREE.RenderTarget(width, height, {
    colorSpace: THREE.SRGBColorSpace,
    ...(depthBuffer === false ? { depthBuffer: false } : {}),
  }), 'primary-rt');
  let targetNoDepth = null;
  const targetFor = (work) => {
    if (depthBuffer === false || work?.depthBuffer !== false) return target;
    targetNoDepth ??= resources.track(new THREE.RenderTarget(width, height, {
      colorSpace: THREE.SRGBColorSpace,
      depthBuffer: false,
    }), 'nodepth-rt');
    return targetNoDepth;
  };

  const works = [];
  let rgbaReader = null;
  let yuvPacker = null;
  let auxTarget = null;
  const ensureAuxTarget = () => {
    auxTarget ??= resources.track(new THREE.RenderTarget(
      Math.max(1, Math.round(width / 4)),
      Math.max(1, Math.round(height / 4)),
      { type: THREE.FloatType, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter },
    ), 'aux-rt');
    return auxTarget;
  };
  const defaultReadback = renderer.readRenderTargetPixelsAsync;
  const pipeline = (node) => {
    const p = new THREE.RenderPipeline(renderer, node);
    p.outputColorTransform = false;
    return resources.track(p, 'pipeline');
  };
  const stepped = new WeakMap();

  const readRgba = (rt) => {
    const gpuTex = renderer.backend?.get?.(rt.texture)?.texture;
    if (
      renderer.readRenderTargetPixelsAsync === defaultReadback
      && gpuTex
      && typeof device.createCommandEncoder === 'function'
      && globalThis.GPUBufferUsage
      && globalThis.GPUMapMode
      && (!gpuTex.format || gpuTex.format === 'rgba8unorm' || gpuTex.format === 'rgba8unorm-srgb')
    ) {
      rgbaReader ??= resources.track(createRgbaReader({ device: renderer.backend.device ?? device, width, height }), 'rgba-reader');
      return rgbaReader.readTexture(gpuTex).then((px) => { check(); return px; });
    }
    return renderer.readRenderTargetPixelsAsync(rt, 0, 0, width, height).then((px) => { check(); return px; });
  };

  const readYuv = (rt) => {
    yuvPacker ??= resources.track(createYuvPacker({ device: renderer.backend.device ?? device, width, height }), 'yuv-packer');
    const gpuTex = renderer.backend?.get?.(rt.texture)?.texture;
    if (!gpuTex) {
      throw new CoreError({
        code: 'INTERNAL_BUG',
        path: '/gpu',
        received: 'no-texture',
        expected: '渲染目标未分配 GPU 纹理（作品 render(f) 没有向目标绘制任何内容）',
      });
    }
    return yuvPacker.packTexture(gpuTex).then((px) => { check(); return px; });
  };

  return {
    THREE,
    TSL,
    renderer,
    device: renderer.backend.device ?? device,
    width,
    height,
    fps,
    pipeline,
    resources,
    isFaulted: () => Boolean(fault),
    async load(entry, opts = {}) {
      let mod = entry;
      if (typeof entry === 'string') {
        const loader = loadModule ?? resolvedGpu?.loadModule;
        if (typeof loader !== 'function') {
          throw badArgument('字符串模块路径需要通过 loadModule 或 gpu.loadModule 注入加载器，或直接传入 { build } 模块对象', '/module', entry);
        }
        mod = await loader(entry, opts);
      } else if (typeof entry === 'function') {
        mod = { build: entry };
      }
      if (typeof mod?.build !== 'function') {
        throw new TypeError(`${typeof entry === 'string' ? entry : '离屏作品模块'} 没有导出 build(ctx) 函数`);
      }
      const work = await mod.build({
        THREE, TSL, renderer, width, height, fps, pipeline, query: new URLSearchParams(query),
      });
      if (typeof work?.render !== 'function') throw new TypeError('build() 必须返回包含 render(f) 的作品对象');
      Object.defineProperty(work, '__module', { value: mod, configurable: true });
      works.push(work);
      return work;
    },
    stepFrame(work, f) {
      check();
      clock.tick((f * 1000) / fps);
      const rt = targetFor(work);
      renderer.setRenderTarget(rt);
      work.render(f);
      check();
      stepped.set(work, rt);
    },
    renderFrame(work, f, opts = null) {
      check();
      clock.tick((f * 1000) / fps);
      const rt = targetFor(work);
      renderer.setRenderTarget(rt);
      work.render(f);
      const wantInspect = opts?.inspect === true;
      const wantAov = Array.isArray(opts?.aov) && opts.aov.length > 0;
      if (!wantInspect && !wantAov) return readRgba(rt);
      return readRgba(rt).then(async (pixels) => {
        const result = await collectFrameTelemetry({
          THREE,
          TSL,
          renderer,
          work,
          frame: f,
          width,
          height,
          pixels,
          aov: wantAov ? opts.aov : [],
          getAuxTarget: ensureAuxTarget,
        });
        check();
        return {
          pixels,
          width,
          height,
          colorSpace: 'srgb',
          format: 'rgba8',
          layers: result.layers,
          meta: result.meta,
        };
      });
    },
    renderFrameYuv(work, f) {
      check();
      clock.tick((f * 1000) / fps);
      const rt = targetFor(work);
      renderer.setRenderTarget(rt);
      work.render(f);
      return readYuv(rt);
    },
    readFrame(work, format = 'rgba') {
      const resolvedFormat = format ?? 'rgba';
      if (resolvedFormat !== 'rgba' && resolvedFormat !== 'yuv420p') {
        throw badArgument(`readFrame 只支持 rgba 或 yuv420p，收到 ${String(format)}`, '/format', format);
      }
      const rt = stepped.get(work) ?? targetFor(work);
      return resolvedFormat === 'yuv420p' ? readYuv(rt) : readRgba(rt);
    },
    async dispose() {
      let firstErr;
      const run = async (fn) => {
        try { await fn(); } catch (err) { firstErr ??= err; }
      };
      for (let i = works.length - 1; i >= 0; i--) {
        await run(() => works[i]?.dispose?.());
      }
      await run(() => resources.dispose());
      await run(() => device.removeEventListener?.('uncapturederror', onGpuError));
      await run(() => renderer.dispose?.());
      if (ownsDevice) await run(() => releaseDevice(device));
      if (firstErr !== undefined) throw firstErr;
    },
  };
}

/**
 * core/backends/index.mjs 默认 beiming-webgpu 离屏宿主工厂：
 * 缺 WebGPU 硬件或依赖时 Fail-Closed 抛 CoreError(ENV_BACKEND_UNAVAILABLE, exitCode=3, httpStatus=503)。
 */
export async function openDefaultWebGpuHost({ width, height, fps = 24, signal = null, probe = probeOffscreenGpu, loadModule = null, timeoutMs = DEVICE_REQUEST_TIMEOUT_MS } = {}) {
  return createHost({ width, height, fps, signal, probe, loadModule, timeoutMs });
}

export const openOffscreenHost = openDefaultWebGpuHost;
