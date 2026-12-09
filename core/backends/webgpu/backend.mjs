// WebGPU RenderBackend 适配层：把离屏宿主会话收成统一 FramePacket，不经过字符串或中间文件。
import { createFramePacket, rgba16fFromFloat32 } from '../frame-packet.mjs';

const AOV = ['depth', 'normal', 'objectId'];
const QUERIES = ['bbox3d', 'anchor', 'belowGround'];
const RATIONAL_FPS_RE = /^[1-9]\d*\/[1-9]\d*$/;

export function parseFpsNumber(fps) {
  if (typeof fps === 'number') {
    if (Number.isFinite(fps) && fps > 0) return fps;
    throw new TypeError(`fps 必须是有限正数，给的是 ${String(fps)}`);
  }
  if (typeof fps === 'string' && RATIONAL_FPS_RE.test(fps)) {
    const [numStr, denStr] = fps.split('/');
    const num = Number(numStr);
    const den = Number(denStr);
    if (Number.isSafeInteger(num) && Number.isSafeInteger(den) && num > 0 && den > 0) {
      const value = num / den;
      if (Number.isFinite(value) && value > 0) return value;
    }
  }
  throw new TypeError(`fps 必须是有限正数或正整数有理数 "分子/分母"，给的是 ${String(fps)}`);
}

export function isCompiledShotPlan(shotPlan) {
  if (shotPlan === null || typeof shotPlan !== 'object' || Array.isArray(shotPlan)) return false;
  const size = shotPlan.output?.size;
  if (!Array.isArray(size) || size.length !== 2) return false;
  if (!Number.isSafeInteger(size[0]) || size[0] <= 0 || !Number.isSafeInteger(size[1]) || size[1] <= 0) return false;
  return typeof shotPlan.module === 'string' && shotPlan.module.trim().length > 0;
}

function validateAov(aov) {
  if (!Array.isArray(aov) || aov.some((name) => !AOV.includes(name))) {
    throw new TypeError(`aov 只能是 ${AOV.join('、')} 的子集`);
  }
}

function releaseHost(host) {
  if (typeof host?.dispose === 'function') return host.dispose();
  if (typeof host?.close === 'function') return host.close();
  return undefined;
}

function createSessionLifecycle(host, signal, releaseInner) {
  let closed = false;
  let closing;
  function close() {
    if (closed) return closing ?? Promise.resolve();
    closed = true;
    closing = (async () => {
      let failure;
      try { await releaseInner(); } catch (error) { failure = error; }
      try { await releaseHost(host); } catch (error) {
        failure = failure ? new AggregateError([failure, error], 'WebGPU 会话与宿主关闭都失败') : error;
      }
      if (failure) throw failure;
    })().finally(() => { closing = undefined; });
    return closing;
  }
  async function run(operation) {
    let onAbort;
    try {
      signal?.throwIfAborted();
      if (closed) throw new Error('WebGPU 会话已经关闭');
      if (!signal) return await operation();
      const aborted = new Promise((_, reject) => {
        onAbort = () => reject(signal.reason);
        signal.addEventListener('abort', onAbort, { once: true });
      });
      const result = await Promise.race([aborted, Promise.resolve().then(() => {
        signal.throwIfAborted();
        return operation();
      })]);
      signal.throwIfAborted();
      return result;
    } catch (error) {
      if (!signal?.aborted) throw error;
      void close().catch(() => {});
      throw signal.reason;
    } finally {
      if (onAbort) signal.removeEventListener('abort', onAbort);
    }
  }
  return { close, run };
}

function wrapLegacySession(session, { run, close }) {
  return {
    async renderFrame(frame, opts = {}) {
      const aov = opts.aov ?? [];
      validateAov(aov);
      const result = await run(() => session.render(frame, {}, ['color', 'meta', ...aov]));
      const aux = new Map();
      for (const name of aov) {
        const layer = result.layers?.[name];
        if (!layer) throw new Error(`WebGPU 后端没有交出 ${name} 辅助层`);
        aux.set(name, layer.data);
      }
      return createFramePacket({
        frame: result.meta.frame,
        width: result.width,
        height: result.height,
        colorSpace: 'linear-rec709',
        format: 'rgba16f',
        pixels: rgba16fFromFloat32(result.colorF32),
        ...(aux.size ? { aux } : {}),
        telemetry: { entities: result.meta.entities, texts: result.meta.texts, luma: result.meta.stats?.luma ?? null },
      });
    },
    async inspectFrame(frame) {
      return (await run(() => session.render(frame, {}, ['meta']))).meta;
    },
    async queryScene(frame, query) {
      return run(() => session.query(frame, query));
    },
    close,
  };
}

function wrapOffscreenSession(host, work, { width, height, run, close }) {
  return {
    async renderFrame(frame, opts = {}) {
      const aov = opts.aov ?? [];
      validateAov(aov);
      const raw = await run(() => host.renderFrame(work, frame, opts));
      if (raw instanceof Uint8Array) {
        if (aov.length > 0) throw new Error(`WebGPU 后端没有交出 ${aov[0]} 辅助层`);
        return createFramePacket({
          frame,
          width,
          height,
          colorSpace: 'srgb',
          format: 'rgba8',
          pixels: raw,
        });
      }
      if (!raw || typeof raw !== 'object') {
        throw new TypeError('WebGPU 离屏宿主 renderFrame 必须返回 Uint8Array 或帧对象');
      }
      const aux = new Map();
      for (const name of aov) {
        const layer = raw.layers?.[name];
        const data = ArrayBuffer.isView(layer) ? layer : layer?.data;
        if (!data) throw new Error(`WebGPU 后端没有交出 ${name} 辅助层`);
        aux.set(name, data);
      }
      const hasColorF32 = raw.colorF32 !== undefined;
      const telemetry = raw.meta && typeof raw.meta === 'object'
        ? {
          entities: raw.meta.entities ?? [],
          texts: raw.meta.texts ?? [],
          luma: raw.meta.stats?.luma ?? raw.meta.luma ?? null,
        }
        : undefined;
      return createFramePacket({
        frame: raw.meta?.frame ?? raw.frame ?? frame,
        width: raw.width ?? width,
        height: raw.height ?? height,
        colorSpace: raw.colorSpace ?? (hasColorF32 ? 'linear-rec709' : 'srgb'),
        format: hasColorF32 ? 'rgba16f' : (raw.format ?? 'rgba8'),
        pixels: hasColorF32 ? rgba16fFromFloat32(raw.colorF32) : raw.pixels,
        ...(aux.size ? { aux } : {}),
        ...(telemetry ? { telemetry } : {}),
      });
    },
    async inspectFrame(frame) {
      return run(() => (
        typeof host.inspectFrame === 'function'
          ? host.inspectFrame(work, frame)
          : { frame, width, height, entities: [], texts: [] }
      ));
    },
    async queryScene(frame, query) {
      return run(() => {
        if (typeof host.queryScene === 'function') return host.queryScene(work, frame, query);
        throw new Error('离屏 WebGPU 宿主不支持 queryScene');
      });
    },
    close,
  };
}

/**
 * openHost / openOffscreenHost 由宿主层注入（Node + Dawn 的装载、探测和渲染实现都在那里），这里只负责标准 RenderBackend 外形。
 * 同时兼容 Legacy shotPlan ({ input, env }) 与标准 CompiledShotPlan ({ output: { size, fps }, module, colorRef })。
 */
export function createWebGpuRenderBackend({ openHost, openOffscreenHost, resolveModulePath, id = 'webgpu' } = {}) {
  if (openHost !== undefined && typeof openHost !== 'function') {
    throw new TypeError('createWebGpuRenderBackend 的 openHost 必须是函数');
  }
  if (openOffscreenHost !== undefined && typeof openOffscreenHost !== 'function') {
    throw new TypeError('createWebGpuRenderBackend 的 openOffscreenHost 必须是函数');
  }
  if (typeof openHost !== 'function' && typeof openOffscreenHost !== 'function') {
    throw new TypeError('createWebGpuRenderBackend 需要 openHost 或 openOffscreenHost 函数');
  }
  if (resolveModulePath !== undefined && typeof resolveModulePath !== 'function') {
    throw new TypeError('createWebGpuRenderBackend 的 resolveModulePath 必须是函数');
  }
  return {
    id,
    deviceClass: 'gpu',
    capabilities: { aov: [...AOV], sceneQuery: [...QUERIES] },

    async open(shotPlan, signal = shotPlan?.env?.signal) {
      if (shotPlan?.input && shotPlan?.env) {
        if (typeof openHost !== 'function') {
          throw new TypeError('Legacy shotPlan（含 input 与 env）需要 openHost 函数');
        }
        signal?.throwIfAborted();
        let host;
        try { host = await openHost({ signal }); } catch (error) {
          signal?.throwIfAborted();
          throw error;
        }
        let session;
        const lifecycle = createSessionLifecycle(host, signal, () => session?.close());
        try {
          signal?.throwIfAborted();
          session = await host.open(shotPlan.input, { ...shotPlan.env, signal });
          signal?.throwIfAborted();
        } catch (error) {
          try { await lifecycle.close(); } catch (closeError) {
            throw new AggregateError([error, closeError], 'WebGPU 宿主打开与清理都失败', { cause: closeError });
          }
          signal?.throwIfAborted();
          throw error;
        }
        return wrapLegacySession(session, lifecycle);
      }

      if (isCompiledShotPlan(shotPlan)) {
        const [width, height] = shotPlan.output.size;
        const fps = parseFpsNumber(shotPlan.output.fps);
        signal?.throwIfAborted();
        const factory = openOffscreenHost ?? openHost;
        let host;
        try {
          host = await factory({ width, height, fps, shotPlan, signal });
        } catch (error) {
          signal?.throwIfAborted();
          throw error;
        }
        let work;
        let session;
        const lifecycle = createSessionLifecycle(host, signal, async () => {
          // engine/offscreen/host.mjs 会在 host.dispose() 内统一释放已装载 works，仅无 dispose 的 close()-only 宿主需在此清理 work。
          if (typeof work?.dispose === 'function' && typeof host?.dispose !== 'function') await work.dispose();
          else if (typeof session?.close === 'function') await session.close();
        });
        try {
          signal?.throwIfAborted();
          if (typeof host?.load === 'function' && typeof host?.renderFrame === 'function') {
            const modulePath = resolveModulePath ? resolveModulePath(shotPlan.module, shotPlan) : shotPlan.module;
            work = await host.load(modulePath);
            signal?.throwIfAborted();
            return wrapOffscreenSession(host, work, { width, height, ...lifecycle });
          }
          if (typeof host?.open === 'function') {
            session = await host.open(shotPlan.input ?? shotPlan, { ...(shotPlan.env ?? {}), signal });
            signal?.throwIfAborted();
            return wrapLegacySession(session, lifecycle);
          }
          throw new TypeError('WebGPU 离屏宿主必须实现 load/renderFrame 或 open');
        } catch (error) {
          try { await lifecycle.close(); } catch (closeError) {
            throw new AggregateError([error, closeError], 'WebGPU 宿主打开与清理都失败', { cause: closeError });
          }
          signal?.throwIfAborted();
          throw error;
        }
      }

      throw new TypeError('shotPlan 必须带 input 与 env，或提供含 output.size 与 module 的标准 CompiledShotPlan');
    },
  };
}
