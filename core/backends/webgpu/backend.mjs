// WebGPU RenderBackend 适配层：把离屏宿主会话收成统一 FramePacket，不经过字符串或中间文件。
import { createFramePacket, rgba16fFromFloat32 } from '../frame-packet.mjs';

const AOV = ['depth', 'normal', 'objectId'];
const QUERIES = ['bbox3d', 'anchor', 'belowGround'];

/**
 * openHost 由宿主层注入（Node + Dawn 的装载、探测和渲染实现都在那里），这里只负责标准 RenderBackend 外形。
 * shotPlan 形如 { input, env }；env 可带 signal，open 与每次渲染都尊重它。
 */
export function createWebGpuRenderBackend({ openHost, id = 'webgpu' } = {}) {
  if (typeof openHost !== 'function') throw new TypeError('createWebGpuRenderBackend 需要 openHost 函数');
  return {
    id,
    deviceClass: 'gpu',
    capabilities: { aov: [...AOV], sceneQuery: [...QUERIES] },

    async open(shotPlan, signal = shotPlan?.env?.signal) {
      if (!shotPlan?.input || !shotPlan?.env) throw new TypeError('shotPlan 必须带 input 与 env');
      signal?.throwIfAborted();
      let host;
      try { host = await openHost({ signal }); } catch (error) {
        signal?.throwIfAborted();
        throw error;
      }
      let session;
      let closed = false;
      let closing;
      function close() {
        if (closed) return closing ?? Promise.resolve();
        closed = true;
        closing = (async () => {
          let failure;
          try { await session?.close(); } catch (error) { failure = error; }
          try { await host.close(); } catch (error) { failure = failure ? new AggregateError([failure, error], 'WebGPU 会话与宿主关闭都失败') : error; }
          if (failure) throw failure;
        })().finally(() => { closing = undefined; });
        return closing;
      }
      try {
        signal?.throwIfAborted();
        session = await host.open(shotPlan.input, { ...shotPlan.env, signal });
        signal?.throwIfAborted();
      } catch (error) {
        try { await close(); } catch (closeError) { throw new AggregateError([error, closeError], 'WebGPU 宿主打开与清理都失败', { cause: closeError }); }
        signal?.throwIfAborted();
        throw error;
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
      return {
        async renderFrame(frame, opts = {}) {
          const aov = opts.aov ?? [];
          if (!Array.isArray(aov) || aov.some((name) => !AOV.includes(name))) throw new TypeError(`aov 只能是 ${AOV.join('、')} 的子集`);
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
    },
  };
}
