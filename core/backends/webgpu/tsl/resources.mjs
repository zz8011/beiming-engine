// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
// 做法参考 pascalorg/editor@470a4857:packages/viewer/src/lib/{layers.ts:4-68,post-processing-resources.ts:6-26}

// 3 层渲染通道隔离（剔除建筑 BIM 专属层）、严格 LIFO 逆序资源回收、以及统一 debug:0..15（debug >= 10 懒分配诊断 MRT）。

export const LAYER_SCENE = 0;
export const LAYER_DEBUG_OVERLAY = 1;
export const LAYER_HIDDEN_PROXY = 2;

export const RENDER_LAYERS = Object.freeze({
  SCENE: LAYER_SCENE,
  DEBUG_OVERLAY: LAYER_DEBUG_OVERLAY,
  HIDDEN_PROXY: LAYER_HIDDEN_PROXY,
});

export const DEBUG_MODES = Object.freeze({
  0: 'off',
  1: 'id',
  2: 'depth',
  3: 'edge',
  4: 'line',
  5: 'bloom',
  6: 'paper',
  7: 'texel',
  8: 'contact',
  9: 'cost',
  10: 'zebra',
  11: 'clay',
  12: 'ao',
  13: 'curvature',
  14: 'bleed',
  15: 'seam',
});

const DEBUG_NAME_TO_INDEX = Object.freeze(
  Object.fromEntries(Object.entries(DEBUG_MODES).map(([idx, name]) => [name, Number(idx)])),
);

/** 解析 debug 模式（支持 0..15 整数或模式名），超范围 Fail-Closed 抛出 RangeError。 */
export function resolveDebugMode(mode = 0) {
  if (mode === null || mode === undefined || mode === false) return 0;
  if (typeof mode === 'number') {
    if (!Number.isInteger(mode) || mode < 0 || mode > 15) {
      throw new RangeError(`debug 模式必须是 0..15 的整数，收到 ${mode}`);
    }
    return mode;
  }
  if (typeof mode === 'string') {
    const key = mode.trim().toLowerCase();
    if (Object.hasOwn(DEBUG_NAME_TO_INDEX, key)) return DEBUG_NAME_TO_INDEX[key];
    throw new RangeError(`未知的 debug 模式：${mode}`);
  }
  throw new TypeError(`debug 模式必须是 0..15 整数或模式名，收到 ${typeof mode}`);
}

/** 仅 debug >= 10（10..15：zebra/clay/ao/curvature/bleed/seam）才需要懒分配诊断 MRT。 */
export function isDiagnosticDebugMode(mode) {
  const idx = resolveDebugMode(mode);
  return idx >= 10 && idx <= 15;
}

/** 按出片/调试需求配置相机可见层；默认仅开启 LAYER_SCENE，自动屏蔽安全框与碰撞凸包。 */
export function configureCameraLayers(camera, { includeDebugOverlay = false, includeHiddenProxy = false } = {}) {
  if (!camera?.layers) throw new TypeError('configureCameraLayers 需要带 layers 的相机对象');
  camera.layers.disableAll();
  camera.layers.enable(LAYER_SCENE);
  if (includeDebugOverlay) camera.layers.enable(LAYER_DEBUG_OVERLAY);
  if (includeHiddenProxy) camera.layers.enable(LAYER_HIDDEN_PROXY);
  return camera.layers;
}

/**
 * 后期处理 GPU 资源 LIFO 注册表：
 * 登记 RenderTarget / DepthTexture / NodeMaterial / PassNode / RenderPipeline，
 * dispose() 按严格逆序释放，且对诊断 MRT 支持 debug >= 10 懒分配。
 */
export class PostProcessingResources {
  constructor() {
    this._entries = [];
    this._seen = new Set();
    this._diagMrt = null;
    this._disposed = false;
  }

  get size() {
    return this._entries.length;
  }

  get disposed() {
    return this._disposed;
  }

  get diagnosticMrt() {
    return this._diagMrt;
  }

  /** 登记一个可释放资源（支持 .dispose() 或 .destroy() 或清理回调），返回该资源便于链式使用。 */
  track(resource, label = '') {
    if (this._disposed) throw new Error('PostProcessingResources 已释放，不能继续登记资源');
    if (resource === null || resource === undefined) return resource;
    if (this._seen.has(resource)) return resource;
    this._seen.add(resource);
    this._entries.push({ resource, label });
    return resource;
  }

  /** 仅在 debug >= 10 时按需创建并登记诊断 MRT；debug < 10 时返回 null 且绝不触发分配。 */
  ensureDiagnosticMrt(mode, factory) {
    if (!isDiagnosticDebugMode(mode)) return null;
    if (this._disposed) throw new Error('PostProcessingResources 已释放，不能创建诊断 MRT');
    if (this._diagMrt) return this._diagMrt;
    if (typeof factory !== 'function') {
      throw new TypeError('ensureDiagnosticMrt 需要提供诊断 MRT 工厂函数');
    }
    const created = factory();
    if (created?.depthTexture) this.track(created.depthTexture, 'diagnostic-mrt-depth');
    this._diagMrt = this.track(created, 'diagnostic-mrt');
    return this._diagMrt;
  }

  /** 严格按登记逆序（LIFO）释放全部 GPU 资源；单个释放抛错不会阻断后续资源回收。 */
  dispose() {
    if (this._disposed) return;
    this._disposed = true;
    const errors = [];
    for (let i = this._entries.length - 1; i >= 0; i--) {
      const { resource } = this._entries[i];
      try {
        if (typeof resource === 'function') resource();
        else if (typeof resource.dispose === 'function') resource.dispose();
        else if (typeof resource.destroy === 'function') resource.destroy();
      } catch (err) {
        errors.push(err);
      }
    }
    this._entries.length = 0;
    this._seen.clear();
    this._diagMrt = null;
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) throw new AggregateError(errors, 'PostProcessingResources LIFO 释放过程中发生多处错误');
  }
}

export function createPostProcessingResources() {
  return new PostProcessingResources();
}
