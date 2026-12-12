// shade.thin-line（core:raster / WebGPURenderer + TSL 双端并存实现）：
// 纯 TSL 屏幕空间最小像素宽细线扩展节点与一维覆盖率能量守恒材质（零 GLSL 字符串与 ShaderMaterial）。
// origPx = worldWidth / (depth * pxK), clampedPx = max(origPx, minPx), coverage = clamp(origPx / clampedPx, 0, 1)

import * as DEFAULT_TSL from 'three/tsl';

export const DEFAULT_THIN_LINE_PARAMS = Object.freeze({
  worldWidth: 0.03,
  minPx: 1.24,
  baseAlpha: 1.0,
  coveragePower: 1.0,
  color: '#F2E4CE',
  fovYDeg: 45,
  viewportHeight: 1080,
});

function bad(message) {
  return Object.assign(new RangeError(message), { code: 'usage.bad-argument' });
}

function assertNum(x, name, min = -Infinity, max = Infinity) {
  if (typeof x !== 'number' || !Number.isFinite(x) || x < min || x > max) {
    throw bad(`shade.thin-line 非法 ${name}: ${x}`);
  }
  return x;
}

const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);

export function pxScale(fovYDeg, viewportHeight, zoom = 1) {
  if (!Number.isFinite(fovYDeg) || fovYDeg <= 0 || fovYDeg >= 180) {
    throw bad(`shade.thin-line 非法 fovYDeg: ${fovYDeg}`);
  }
  if (!Number.isFinite(viewportHeight) || viewportHeight <= 0) {
    throw bad(`shade.thin-line 非法 viewportHeight: ${viewportHeight}`);
  }
  if (!Number.isFinite(zoom) || zoom <= 0) {
    throw bad(`shade.thin-line 非法 zoom: ${zoom}`);
  }
  return (2 * Math.tan((fovYDeg * Math.PI) / 360)) / (zoom * viewportHeight);
}

/** 从透视/正交相机（含 zoom / 投影矩阵）求当前像素世界比例：{ pxK, ortho } */
export function cameraPxScale(camera, viewportHeight, fallbackFovYDeg = DEFAULT_THIN_LINE_PARAMS.fovYDeg) {
  if (!Number.isFinite(viewportHeight) || viewportHeight <= 0) {
    throw bad(`shade.thin-line 非法 viewportHeight: ${viewportHeight}`);
  }
  const zoom = camera?.zoom ?? 1;
  if (!Number.isFinite(zoom) || zoom <= 0) {
    throw bad(`shade.thin-line 非法 zoom: ${zoom}`);
  }
  if (camera?.isOrthographicCamera) {
    const p5 = camera?.projectionMatrix?.elements?.[5];
    if (Number.isFinite(p5) && Math.abs(p5) > 0) {
      return { pxK: 2 / (Math.abs(p5) * viewportHeight), ortho: 1 };
    }
    const spanY = Math.abs((camera.top ?? 1) - (camera.bottom ?? -1));
    if (!Number.isFinite(spanY) || spanY <= 0) throw bad('shade.thin-line 非法正交相机视口高度');
    return { pxK: spanY / (zoom * viewportHeight), ortho: 1 };
  }
  const p5 = camera?.projectionMatrix?.elements?.[5];
  if (camera?.isPerspectiveCamera && Number.isFinite(p5) && p5 > 0) {
    return { pxK: 2 / (p5 * viewportHeight), ortho: 0 };
  }
  return { pxK: pxScale(camera?.fov ?? fallbackFovYDeg, viewportHeight, zoom), ortho: 0 };
}

function validateParams(p) {
  assertNum(p.worldWidth, 'worldWidth', 0, 100);
  assertNum(p.minPx, 'minPx', 0.25, 64);
  assertNum(p.baseAlpha, 'baseAlpha', 0, 1);
  assertNum(p.coveragePower, 'coveragePower', 0.1, 8);
  pxScale(p.fovYDeg, p.viewportHeight);
}

/** 纯 CPU 参考：与 three.js 完全同口径的最小像素宽夹紧与一维能量守恒指标 */
export function evaluateThinLine(worldWidth, depth, params = {}) {
  const p = { ...DEFAULT_THIN_LINE_PARAMS, ...params };
  if (!Number.isFinite(worldWidth) || worldWidth < 0 || !Number.isFinite(depth) || depth <= 0) {
    throw bad(`shade.thin-line 非法输入: worldWidth=${worldWidth}, depth=${depth}`);
  }
  validateParams({ ...p, worldWidth });
  const pxK = pxScale(p.fovYDeg, p.viewportHeight);
  const origPx = worldWidth / Math.max(depth * pxK, 1e-8);
  const clampedPx = Math.max(origPx, p.minPx);
  const clampedWorldWidth = Math.max(worldWidth, p.minPx * depth * pxK);
  const coverage = clampedPx > 0 ? clamp01(origPx / clampedPx) : 0;
  const effectiveAlpha = p.baseAlpha * Math.pow(coverage, p.coveragePower);
  return {
    origPx,
    clampedPx,
    clampedWorldWidth,
    coverage,
    effectiveAlpha,
    originalFlux: origPx * p.baseAlpha,
    integratedFlux: clampedPx * effectiveAlpha,
  };
}

/** 纯 TSL 最小像素宽夹紧与覆盖率守恒节点（无 GLSL 文本，支持透视与正交相机） */
export function tslThinLineClamp(TSL, { worldWidth, viewDepth, pxK, minPx, ortho = null }) {
  const { float, max, clamp, select } = TSL;
  const safeDepth = max(float(viewDepth), float(1e-4));
  const worldPerPx = ortho !== null
    ? select(float(ortho).greaterThan(0.5), float(pxK), safeDepth.mul(pxK))
    : safeDepth.mul(pxK);
  const minWorld = float(minPx).mul(worldPerPx);
  const clampedWorldWidth = max(float(worldWidth), minWorld);
  const coverage = clamp(float(worldWidth).div(max(clampedWorldWidth, float(1e-8))), float(0), float(1));
  return { minWorld, clampedWorldWidth, coverage };
}

/** 构造基于 WebGPURenderer / TSL MeshBasicNodeMaterial 的屏幕空间细线扩展材质 */
export function createThinLineNodeMaterial({ THREE, TSL = DEFAULT_TSL }, params = {}) {
  if (!THREE || typeof THREE.MeshBasicNodeMaterial !== 'function' || typeof THREE.Color !== 'function') {
    throw Object.assign(new TypeError('shade.thin-line raster 需要 THREE.MeshBasicNodeMaterial'), { code: 'usage.bad-argument' });
  }
  const p = { ...DEFAULT_THIN_LINE_PARAMS, ...params };
  validateParams(p);

  const {
    Fn, If, Discard, uniform, attribute, varying, float, vec3, vec4,
    abs, max, length, cross, pow, smoothstep, select,
    positionGeometry, modelWorldMatrix, cameraViewMatrix, cameraProjectionMatrix, cameraPosition,
  } = TSL;

  const uniforms = {
    uWorldWidth: uniform(p.worldWidth),
    uMinPx: uniform(p.minPx),
    uPxK: uniform(pxScale(p.fovYDeg, p.viewportHeight)),
    uOrtho: uniform(0),
    uOrthoViewDir: uniform(new THREE.Vector3(0, 0, 1)),
    uColor: uniform(new THREE.Color(p.color)),
    uBaseAlpha: uniform(p.baseAlpha),
    uCoveragePower: uniform(p.coveragePower),
  };

  const aTangent = attribute('aTangent', 'vec3');
  const aSide = attribute('aSide', 'float');

  const wpCenter = modelWorldMatrix.mul(vec4(positionGeometry, 1)).xyz;
  const mvCenter = cameraViewMatrix.mul(vec4(wpCenter, 1));
  const viewDepth = max(mvCenter.z.negate(), float(1e-4));

  const { clampedWorldWidth, coverage } = tslThinLineClamp(TSL, {
    worldWidth: uniforms.uWorldWidth,
    viewDepth,
    pxK: uniforms.uPxK,
    minPx: uniforms.uMinPx,
    ortho: uniforms.uOrtho,
  });

  const vCoverage = varying(coverage, 'vThinLineCoverage');
  const vSide = varying(aSide, 'vThinLineSide');

  const vertexNode = Fn(() => {
    // 归一化前保护零切线与零视向量，避免 WGSL normalize(vec3(0)) 产生 NaN
    const worldTanRaw = modelWorldMatrix.mul(vec4(aTangent, 0)).xyz;
    const tanLen = length(worldTanRaw);
    const worldTan = select(tanLen.greaterThan(1e-5), worldTanRaw.div(max(tanLen, float(1e-5))), vec3(0, 1, 0));

    const perspViewRaw = cameraPosition.sub(wpCenter);
    const perspLen = length(perspViewRaw);
    const perspViewDir = select(perspLen.greaterThan(1e-5), perspViewRaw.div(max(perspLen, float(1e-5))), vec3(0, 0, 1));
    const orthoLen = length(uniforms.uOrthoViewDir);
    const orthoViewDir = select(orthoLen.greaterThan(1e-5), uniforms.uOrthoViewDir.div(max(orthoLen, float(1e-5))), vec3(0, 0, 1));
    const viewDir = select(uniforms.uOrtho.greaterThan(0.5), orthoViewDir, perspViewDir);

    const sideRaw = cross(worldTan, viewDir);
    const sideLen = length(sideRaw);
    const sideDir = select(sideLen.greaterThan(1e-4), sideRaw.div(max(sideLen, float(1e-4))), vec3(1, 0, 0));
    const finalWp = wpCenter.add(sideDir.mul(aSide.mul(clampedWorldWidth).mul(0.5)));
    return cameraProjectionMatrix.mul(cameraViewMatrix.mul(vec4(finalWp, 1)));
  })();

  const fragmentNode = Fn(() => {
    const edge = float(1).sub(smoothstep(0.75, 1.0, abs(vSide)));
    const alpha = uniforms.uBaseAlpha.mul(pow(max(vCoverage, float(0)), uniforms.uCoveragePower)).mul(edge);
    If(alpha.lessThan(0.004), () => { Discard(); });
    return vec4(uniforms.uColor, alpha);
  })();

  const material = new THREE.MeshBasicNodeMaterial({
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    fog: false,
    toneMapped: false,
  });
  material.vertexNode = vertexNode;
  material.fragmentNode = fragmentNode;
  material.userData.thinLineUniforms = uniforms;
  return material;
}

export function create(ctx, params = {}) {
  const { THREE, TSL = DEFAULT_TSL, size = [1920, 1080] } = ctx ?? {};
  if (!THREE) {
    throw Object.assign(new TypeError('shade.thin-line 需要 ctx.THREE'), { code: 'usage.bad-argument' });
  }
  const viewportHeight = params.viewportHeight ?? size[1] ?? DEFAULT_THIN_LINE_PARAMS.viewportHeight;
  const p = { ...DEFAULT_THIN_LINE_PARAMS, viewportHeight, ...params };
  const material = createThinLineNodeMaterial({ THREE, TSL }, p);
  const uniforms = material.userData.thinLineUniforms;
  const tmpDir = new THREE.Vector3();

  function updateCamera(camera, nextHeight = p.viewportHeight) {
    camera?.updateProjectionMatrix?.();
    const { pxK: nextK, ortho } = cameraPxScale(camera, nextHeight, p.fovYDeg);
    if (camera?.fov !== undefined) p.fovYDeg = camera.fov;
    p.viewportHeight = nextHeight;
    uniforms.uPxK.value = nextK;
    uniforms.uOrtho.value = ortho;
    if (ortho > 0.5 && typeof camera?.getWorldDirection === 'function') {
      camera.updateMatrixWorld?.();
      camera.getWorldDirection(tmpDir);
      // 视线方向指向相机（与 cameraPosition - wp 同向）
      uniforms.uOrthoViewDir.value.copy(tmpDir).negate();
      if (uniforms.uOrthoViewDir.value.lengthSq() < 1e-10) uniforms.uOrthoViewDir.value.set(0, 0, 1);
      else uniforms.uOrthoViewDir.value.normalize();
    }
    return nextK;
  }

  return {
    object: material,
    uniforms,
    updateCamera,
    evaluate(worldWidth = p.worldWidth, depth = 10, overrides = {}) {
      return evaluateThinLine(worldWidth, depth, { ...p, ...overrides });
    },
    meta() {
      return {
        readings: {
          pxK: uniforms.uPxK.value,
          worldWidth: uniforms.uWorldWidth.value,
          minPx: uniforms.uMinPx.value,
          baseAlpha: uniforms.uBaseAlpha.value,
          coveragePower: uniforms.uCoveragePower.value,
        },
      };
    },
    dispose() {
      material.dispose();
    },
  };
}
