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

    async open(shotPlan, signal) {
      if (!shotPlan?.input || !shotPlan?.env) throw new TypeError('shotPlan 必须带 input 与 env');
      signal?.throwIfAborted();
      const host = await openHost({ signal });
      let session;
      try {
        session = await host.open(shotPlan.input, { ...shotPlan.env, signal });
      } catch (error) {
        try { await host.close(); } catch (closeError) { throw new AggregateError([error, closeError], 'WebGPU 宿主打开与清理都失败', { cause: closeError }); }
        throw error;
      }
      let closed = false;
      return {
        async renderFrame(frame, opts = {}) {
          signal?.throwIfAborted();
          if (closed) throw new Error('WebGPU 会话已经关闭');
          const aov = opts.aov ?? [];
          if (!Array.isArray(aov) || aov.some((name) => !AOV.includes(name))) throw new TypeError(`aov 只能是 ${AOV.join('、')} 的子集`);
          const result = await session.render(frame, {}, ['color', 'meta', ...aov]);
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
          signal?.throwIfAborted();
          if (closed) throw new Error('WebGPU 会话已经关闭');
          return (await session.render(frame, {}, ['meta'])).meta;
        },
        async queryScene(frame, query) {
          signal?.throwIfAborted();
          if (closed) throw new Error('WebGPU 会话已经关闭');
          return session.query(frame, query);
        },
        async close() {
          if (closed) return;
          closed = true;
          let failure;
          try {
            await session.close();
          } catch (error) {
            failure = error;
          } finally {
            try { await host.close(); } catch (error) { failure = failure ? new AggregateError([failure, error], 'WebGPU 会话与宿主关闭都失败') : error; }
          }
          if (failure) throw failure;
        },
      };
    },
  };
}
