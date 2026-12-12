// shade.px-lod（core:raster / WebGPURenderer + TSL 双端并存实现）：
// 纯 TSL 节点实现屏幕像素覆盖分级淡出（含解析视图深度路径与屏幕空间导数 dFdx/dFdy/fwidth + smoothstep 路径），零 GLSL 字符串替换与 onBeforeCompile。

import * as DEFAULT_TSL from 'three/tsl';

export const DEFAULT_PX_LOD_PARAMS = Object.freeze({
  worldSize: 0.25,
  fadeStartPx: 1.2,
  fadeEndPx: 4.5,
  fovYDeg: 45,
  viewportHeight: 1080,
});

function bad(message) {
  return Object.assign(new RangeError(message), { code: 'usage.bad-argument' });
}

function assertNum(x, name, min = -Infinity, max = Infinity) {
  if (typeof x !== 'number' || !Number.isFinite(x) || x < min || x > max) {
    throw bad(`shade.px-lod 非法 ${name}: ${x}`);
  }
  return x;
}

const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
const smoothstepCpu = (e0, e1, x) => {
  if (e1 <= e0) return x >= e1 ? 1 : 0;
  const t = clamp01((x - e0) / (e1 - e0));
  return t * t * (3 - 2 * t);
};

/** 单位深度处每像素对应的世界米数：pxK = 2 * tan(fovY / 2) / (zoom * viewportHeight) */
export function computePxK(fovYDeg, viewportHeight, zoom = 1) {
  if (!Number.isFinite(fovYDeg) || fovYDeg <= 0 || fovYDeg >= 180) {
    throw bad(`shade.px-lod 非法 fovYDeg: ${fovYDeg}`);
  }
  if (!Number.isFinite(viewportHeight) || viewportHeight <= 0) {
    throw bad(`shade.px-lod 非法 viewportHeight: ${viewportHeight}`);
  }
  if (!Number.isFinite(zoom) || zoom <= 0) {
    throw bad(`shade.px-lod 非法 zoom: ${zoom}`);
  }
  return (2 * Math.tan((fovYDeg * Math.PI) / 360)) / (zoom * viewportHeight);
}

/** 从透视/正交相机（含 zoom / 投影矩阵）求当前像素世界比例：{ pxK, ortho } */
export function cameraPxScale(camera, viewportHeight, fallbackFovYDeg = DEFAULT_PX_LOD_PARAMS.fovYDeg) {
  if (!Number.isFinite(viewportHeight) || viewportHeight <= 0) {
    throw bad(`shade.px-lod 非法 viewportHeight: ${viewportHeight}`);
  }
  const zoom = camera?.zoom ?? 1;
  if (!Number.isFinite(zoom) || zoom <= 0) {
    throw bad(`shade.px-lod 非法 zoom: ${zoom}`);
  }
  if (camera?.isOrthographicCamera) {
    const p5 = camera?.projectionMatrix?.elements?.[5];
    if (Number.isFinite(p5) && Math.abs(p5) > 0) {
      return { pxK: 2 / (Math.abs(p5) * viewportHeight), ortho: 1 };
    }
    const spanY = Math.abs((camera.top ?? 1) - (camera.bottom ?? -1));
    if (!Number.isFinite(spanY) || spanY <= 0) throw bad('shade.px-lod 非法正交相机视口高度');
    return { pxK: spanY / (zoom * viewportHeight), ortho: 1 };
  }
  const p5 = camera?.projectionMatrix?.elements?.[5];
  if (camera?.isPerspectiveCamera && Number.isFinite(p5) && p5 > 0) {
    return { pxK: 2 / (p5 * viewportHeight), ortho: 0 };
  }
  return { pxK: computePxK(camera?.fov ?? fallbackFovYDeg, viewportHeight, zoom), ortho: 0 };
}

/** 给定世界特征尺度与视图深度，计算屏幕覆盖像素宽 */
export function screenFeaturePx(worldSize, depth, fovYDeg, viewportHeight) {
  assertNum(worldSize, 'worldSize', 0);
  assertNum(depth, 'depth', 0);
  const pxK = computePxK(fovYDeg, viewportHeight);
  return worldSize / Math.max(depth * pxK, 1e-6);
}

/** 纯 CPU 参考：与 three.js 完全同口径的屏幕像素覆盖宽与分级淡出权重 */
export function evaluatePxLod(worldSize, depth, params = {}) {
  const p = { ...DEFAULT_PX_LOD_PARAMS, ...params };
  const px = screenFeaturePx(worldSize, depth, p.fovYDeg, p.viewportHeight);
  const weight = smoothstepCpu(p.fadeStartPx, p.fadeEndPx, px);
  return {
    px,
    weight,
    bands: {
      base: weight,
      albedo: smoothstepCpu(2.6, 6.5, px),
      specular: smoothstepCpu(3.2, 7.5, px),
      fine: smoothstepCpu(7.0, 24.0, px),
    },
  };
}

/** 构建响应式 TSL uniform 集合（每帧相机变更只需改 .value，零管线重编） */
export function createPxLodUniforms(TSL = DEFAULT_TSL, params = {}) {
  const p = { ...DEFAULT_PX_LOD_PARAMS, ...params };
  assertNum(p.worldSize, 'worldSize', 1e-4, 100);
  assertNum(p.fadeStartPx, 'fadeStartPx', 0.1, 64);
  assertNum(p.fadeEndPx, 'fadeEndPx', 0.2, 128);
  if (p.fadeEndPx <= p.fadeStartPx) {
    throw bad(`shade.px-lod 要求 fadeEndPx (${p.fadeEndPx}) > fadeStartPx (${p.fadeStartPx})`);
  }
  const { uniform } = TSL;
  return {
    uPxK: uniform(computePxK(p.fovYDeg, p.viewportHeight)),
    uOrtho: uniform(0),
    uWorldSize: uniform(p.worldSize),
    uFadeStartPx: uniform(p.fadeStartPx),
    uFadeEndPx: uniform(p.fadeEndPx),
  };
}

/** TSL 解析路径：由世界尺度、视图深度与 uPxK 计算屏幕像素覆盖宽（支持透视与正交相机） */
export function tslFeaturePx(TSL, { worldSize, viewDepth, pxK, ortho = null }) {
  const { float, max, select } = TSL;
  const worldPerPx = ortho !== null
    ? select(float(ortho).greaterThan(0.5), float(pxK), float(viewDepth).mul(pxK))
    : float(viewDepth).mul(pxK);
  return float(worldSize).div(max(worldPerPx, float(1e-6)));
}

/** TSL 解析路径：像素覆盖宽 → smoothstep(fadeStartPx, fadeEndPx, px) 淡入淡出权重 */
export function tslPxLodWeight(TSL, { worldSize, viewDepth, pxK, fadeStartPx, fadeEndPx }) {
  const { smoothstep } = TSL;
  const px = tslFeaturePx(TSL, { worldSize, viewDepth, pxK });
  return smoothstep(fadeStartPx, fadeEndPx, px);
}

/**
 * TSL 屏幕空间导数路径（纯 dFdx / dFdy / fwidth + smoothstep）：
 * 对任意周期坐标或纹理坐标节点 coordNode（float / vec2 / vec3，1 单位 = 1 个特征周期）估算单周期占据的屏幕像素数，
 * 亚像素周期平滑淡出至 0，无需手动传视图深度。
 */
export function tslFwidthLodWeight(TSL, coordNode, { fadeStartPx, fadeEndPx, mode = 'fwidth', isVector = true } = {}) {
  if (!coordNode) throw bad('shade.px-lod tslFwidthLodWeight 需要 coordNode');
  if (mode !== 'fwidth' && mode !== 'jacobian') {
    throw bad(`shade.px-lod 不支持的导数模式: ${mode}`);
  }
  const { float, max, abs, length, dFdx, dFdy, fwidth, smoothstep } = TSL;
  let footprint;
  if (mode === 'jacobian') {
    const dx = dFdx(coordNode);
    const dy = dFdy(coordNode);
    footprint = isVector ? max(length(dx), length(dy)) : max(abs(dx), abs(dy));
  } else {
    const fw = fwidth(coordNode);
    footprint = isVector ? length(fw) : abs(fw);
  }
  const pxPerFeature = float(1).div(max(footprint, float(1e-6)));
  return smoothstep(fadeStartPx, fadeEndPx, pxPerFeature);
}

/** TSL 多频段淡出权重，阈值与 three.js evaluatePxLod.bands 逐项一致 */
export function tslPxLodBands(TSL, pxNode, { fadeStartPx, fadeEndPx }) {
  const { smoothstep } = TSL;
  return {
    base: smoothstep(fadeStartPx, fadeEndPx, pxNode),
    albedo: smoothstep(2.6, 6.5, pxNode),
    specular: smoothstep(3.2, 7.5, pxNode),
    fine: smoothstep(7.0, 24.0, pxNode),
  };
}

/** 将纯 TSL LOD 权重挂载到 NodeMaterial（不触碰 onBeforeCompile，返回可逆 restore） */
export function applyPxLodToMaterial(material, { TSL = DEFAULT_TSL, baseNode, detailNode, weightNode } = {}) {
  if (!material || material.isNodeMaterial !== true) {
    throw Object.assign(new TypeError('shade.px-lod raster 仅支持 NodeMaterial（零 GLSL 注入）'), { code: 'usage.bad-argument' });
  }
  if (!baseNode || !detailNode || !weightNode) {
    throw bad('shade.px-lod applyPxLodToMaterial 需要 baseNode、detailNode 与 weightNode');
  }
  const prevColorNode = material.colorNode;
  material.colorNode = TSL.mix(baseNode, detailNode, weightNode);
  material.needsUpdate = true;
  return () => {
    material.colorNode = prevColorNode;
    material.needsUpdate = true;
  };
}

export function create(ctx, params = {}) {
  const { THREE, TSL = DEFAULT_TSL, size = [1920, 1080] } = ctx ?? {};
  if (!THREE || typeof THREE.Group !== 'function') {
    throw Object.assign(new TypeError('shade.px-lod 需要 ctx.THREE'), { code: 'usage.bad-argument' });
  }
  const viewportHeight = params.viewportHeight ?? size[1] ?? DEFAULT_PX_LOD_PARAMS.viewportHeight;
  const p = { ...DEFAULT_PX_LOD_PARAMS, viewportHeight, ...params };
  const uniforms = createPxLodUniforms(TSL, p);

  const viewDepthNode = TSL.max(TSL.positionView.z.negate(), TSL.float(1e-4));
  const featurePxNode = tslFeaturePx(TSL, {
    worldSize: uniforms.uWorldSize,
    viewDepth: viewDepthNode,
    pxK: uniforms.uPxK,
    ortho: uniforms.uOrtho,
  });
  const weightNode = TSL.smoothstep(uniforms.uFadeStartPx, uniforms.uFadeEndPx, featurePxNode);
  const bandsNode = tslPxLodBands(TSL, featurePxNode, {
    fadeStartPx: uniforms.uFadeStartPx,
    fadeEndPx: uniforms.uFadeEndPx,
  });

  const anchor = new THREE.Group();
  anchor.name = 'shade.px-lod';
  const restores = [];

  function updateCamera(camera, nextHeight = p.viewportHeight) {
    camera?.updateProjectionMatrix?.();
    const { pxK: nextK, ortho } = cameraPxScale(camera, nextHeight, p.fovYDeg);
    if (camera?.fov !== undefined) p.fovYDeg = camera.fov;
    p.viewportHeight = nextHeight;
    uniforms.uPxK.value = nextK;
    uniforms.uOrtho.value = ortho;
    return nextK;
  }

  function applyMaterial(material, opts = {}) {
    const wNode = opts.coordNode
      ? tslFwidthLodWeight(TSL, opts.coordNode, {
        fadeStartPx: uniforms.uFadeStartPx,
        fadeEndPx: uniforms.uFadeEndPx,
        mode: opts.mode ?? 'fwidth',
        isVector: opts.isVector ?? true,
      })
      : (opts.weightNode ?? weightNode);
    const restore = applyPxLodToMaterial(material, {
      TSL,
      baseNode: opts.baseNode,
      detailNode: opts.detailNode,
      weightNode: wNode,
    });
    restores.push(restore);
    return restore;
  }

  return {
    object: anchor,
    uniforms,
    nodes: {
      viewDepth: viewDepthNode,
      featurePx: featurePxNode,
      weight: weightNode,
      bands: bandsNode,
      fwidthWeight: (coordNode, opts = {}) => tslFwidthLodWeight(TSL, coordNode, {
        fadeStartPx: uniforms.uFadeStartPx,
        fadeEndPx: uniforms.uFadeEndPx,
        ...opts,
      }),
    },
    updateCamera,
    applyMaterial,
    evaluate(worldSize = p.worldSize, depth = 10, overrides = {}) {
      return evaluatePxLod(worldSize, depth, { ...p, ...overrides });
    },
    meta() {
      return {
        readings: {
          pxK: uniforms.uPxK.value,
          worldSize: uniforms.uWorldSize.value,
          fadeStartPx: uniforms.uFadeStartPx.value,
          fadeEndPx: uniforms.uFadeEndPx.value,
        },
      };
    },
    dispose() {
      while (restores.length) restores.pop()();
    },
  };
}
