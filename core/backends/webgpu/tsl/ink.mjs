// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
// 做法参考 pascalorg/editor@470a4857:packages/viewer/src/lib/ink-edges.ts:20-107

// 镜头尺度参数化深度采样（F2 零建筑米制硬编码）、视空间法线折痕、
// 以及自适应 8×8 / 16×16 零漂移粗块剪枝（与暴力扫描 IEEE-754 逐像素 0 误差）。

/** 自适应粗块边长：4K 及以上选 16（HalfFloat 打包 minX+(maxX<<4) <= 255 无损），以下选 8。 */
export function selectInkTileSize(width, height) {
  if (!Number.isInteger(width) || width <= 0 || !Number.isInteger(height) || height <= 0) {
    throw new RangeError(`画幅宽高必须是正整数，收到 ${width}x${height}`);
  }
  return (width >= 3840 || height >= 2160) ? 16 : 8;
}

/** 严格覆盖两重 vnoise 域扭曲（±1.3|wobble|）与笔刷半径 SR 的安全膨胀像素半径 R_pad。 */
export function computeInkPadRadius(sr, wobble) {
  if (!Number.isFinite(sr) || sr < 0) throw new RangeError(`sr 必须是非负有限数，收到 ${sr}`);
  if (!Number.isFinite(wobble)) throw new RangeError(`wobble 必须是有限数，收到 ${wobble}`);
  return sr + Math.ceil(1.3 * Math.abs(wobble) + 0.5);
}

/** 块膨胀步数 tilePad = ceil(R_pad / TILE)。 */
export function computeInkTilePad(sr, wobble, width, height) {
  const tile = selectInkTileSize(width, height);
  return Math.ceil(computeInkPadRadius(sr, wobble) / tile);
}

function assertPositiveRange(lo, hi, loName, hiName) {
  if (!Number.isFinite(lo) || lo <= 0) throw new RangeError(`${loName} 必须是正有限数，收到 ${lo}`);
  if (!Number.isFinite(hi) || hi <= lo) throw new RangeError(`${hiName} (${hi}) 必须大于 ${loName} (${lo})`);
}

/**
 * 解析并校验镜头尺度参数（严禁硬编码固定米制常数）：
 * 未显式指定 refNear/refFar 时动态继承相机 near/far；未指定 fadeStart/fadeEnd 时按参考视锥比例推导。
 */
export function resolveScaleAwareDepthConfig(camera, { refNear, refFar, fadeStart, fadeEnd } = {}) {
  const camNear = camera?.near;
  const camFar = camera?.far;
  if (camera?.isPerspectiveCamera) {
    assertPositiveRange(camNear, camFar, 'camera.near', 'camera.far');
  }
  const near = refNear ?? camNear;
  const far = refFar ?? camFar;
  assertPositiveRange(near, far, 'refNear', 'refFar');
  const span = far - near;
  const fStart = fadeStart ?? (near + span * 0.25);
  const fEnd = fadeEnd ?? (near + span * 0.9);
  if (!Number.isFinite(fStart) || !Number.isFinite(fEnd) || fStart < 0 || fEnd <= fStart) {
    throw new RangeError(`fadeStart (${fStart}) / fadeEnd (${fEnd}) 必须满足 0 <= fadeStart < fadeEnd`);
  }
  return Object.freeze({ refNear: near, refFar: far, fadeStart: fStart, fadeEnd: fEnd });
}

/** CPU 参考：将 [near, far] 透视深度重映射到 [refNear, refFar] 归一化深度域（WebGPU [0, 1]）。 */
export function remapPerspectiveDepthCpu(depth01, { near, far, refNear, refFar }) {
  assertPositiveRange(near, far, 'near', 'far');
  assertPositiveRange(refNear, refFar, 'refNear', 'refFar');
  const d = depth01 <= 0 ? 0 : depth01 >= 1 ? 1 : depth01;
  // WebGPU 正向 [0,1] 透视深度：z_view = (near * far) / (far - d * (far - near))
  const viewDist = (near * far) / (far - d * (far - near));
  const remapped = (refFar * (viewDist - refNear)) / (viewDist * (refFar - refNear));
  return remapped <= 0 ? 0 : remapped >= 1 ? 1 : remapped;
}

/** CPU 参考：按镜头尺度化的 [fadeStart, fadeEnd] 计算平滑远景淡出系数 [0, 1]。 */
export function evaluateDistanceFadeCpu(viewDist, { fadeStart, fadeEnd }) {
  if (!Number.isFinite(fadeStart) || !Number.isFinite(fadeEnd) || fadeEnd <= fadeStart) {
    throw new RangeError(`fadeStart (${fadeStart}) 必须小于 fadeEnd (${fadeEnd})`);
  }
  const t = Math.min(1, Math.max(0, (viewDist - fadeStart) / (fadeEnd - fadeStart)));
  return 1 - (t * t * (3 - 2 * t));
}

/**
 * 镜头尺度参数化深度采样器（TSL）：
 * 通过 refNear/refFar 与 fadeStart/fadeEnd 动态适配微距（如 0.01 m）到大景（如 10,000 m）。
 */
export function createEdgeDepthSampler(TSL, depthTex, camera, opts = {}) {
  if (!TSL || !depthTex) throw new TypeError('createEdgeDepthSampler 需要 TSL 与 depthTex');
  const { uniform, perspectiveDepthToViewZ, viewZToPerspectiveDepth, smoothstep, float } = TSL;
  if (!camera?.isPerspectiveCamera) {
    return {
      sample: (uv) => depthTex.sample(uv).r,
      distanceFade: () => float(1),
      uniforms: null,
      config: null,
    };
  }
  const config = resolveScaleAwareDepthConfig(camera, opts);
  const uNear = uniform(camera.near).onRenderUpdate(() => camera.near);
  const uFar = uniform(camera.far).onRenderUpdate(() => camera.far);
  const uRefNear = uniform(config.refNear);
  const uRefFar = uniform(config.refFar);
  const uFadeStart = uniform(config.fadeStart);
  const uFadeEnd = uniform(config.fadeEnd);

  return {
    sample: (uv) => viewZToPerspectiveDepth(
      perspectiveDepthToViewZ(depthTex.sample(uv).r, uNear, uFar),
      uRefNear,
      uRefFar,
    ),
    distanceFade: (viewDistNode) => float(1).sub(smoothstep(uFadeStart, uFadeEnd, viewDistNode)),
    uniforms: { uNear, uFar, uRefNear, uRefFar, uFadeStart, uFadeEnd },
    config,
  };
}

/** 8-bit 重归一视空间法线折痕检测节点（避免 8-bit 量化压扁内折线）。 */
export function createNormalCreaseNode(TSL, { normalTex, coord, neighborCoord, threshold }) {
  const { normalize, dot, float } = TSL;
  const nC = normalize(normalTex.load(coord).xyz.mul(2).sub(1));
  const nQ = normalize(normalTex.load(neighborCoord).xyz.mul(2).sub(1));
  return float(1).sub(dot(nC, nQ)).greaterThan(threshold);
}

// --- 共享自适应 8×8 / 16×16 零漂移粗块剪枝（确定性 CPU 数学内核 + TSL 着色器工厂）---

function hash21(ix, iy, seed) {
  let h = (Math.imul(ix | 0, 374761393) + Math.imul(iy | 0, 668265263) + Math.imul(seed | 0, 1442695041)) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177) | 0;
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

function vnoiseCpu(x, y, seed) {
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const fx = x - ix;
  const fy = y - iy;
  const ux = fx * fx * (3 - 2 * fx);
  const uy = fy * fy * (3 - 2 * fy);
  const a = hash21(ix, iy, seed);
  const b = hash21(ix + 1, iy, seed);
  const c = hash21(ix, iy + 1, seed);
  const d = hash21(ix + 1, iy + 1, seed);
  return a + (b - a) * ux + (c - a) * uy + (a - b - c + d) * ux * uy;
}

function warpPixelCoord(px, py, height, wobble, warp, pressure, seed) {
  const cx = px + 0.5;
  const cy = (height - 1 - py) + 0.5;
  const sd = (Math.imul(seed | 0, 7919) + 13) | 0;
  let qx = cx;
  let qy = cy;
  if (wobble !== 0) {
    const invW1 = 1 / warp;
    const invW2 = 1 / (warp * 0.31);
    qx += (vnoiseCpu(cx * invW1, cy * invW1, sd) * 2 - 1) * wobble;
    qy += (vnoiseCpu((cx + 31.7) * invW1, (cy + 31.7) * invW1, sd + 1) * 2 - 1) * wobble;
    qx += (vnoiseCpu(cx * invW2, cy * invW2, sd + 2) * 2 - 1) * wobble * 0.3;
    qy += (vnoiseCpu((cx + 13.1) * invW2, (cy + 13.1) * invW2, sd + 3) * 2 - 1) * wobble * 0.3;
  }
  let pr = 1;
  if (pressure !== 0) {
    const invWp = 1 / (warp * 0.45);
    pr = 1 + pressure * (vnoiseCpu(qx * invWp, qy * invWp, sd + 5) * 2 - 1);
  }
  return { qx, qy, pr };
}

/** 粗块归约：输出每块 (maxHw, packedX=minX+(maxX<<4), packedY=minY+(maxY<<4), hasEdge)。 */
export function buildEdgeTileReduction(edgeStrength, edgeHalfWidth, width, height, tileSize = selectInkTileSize(width, height)) {
  const tw = Math.ceil(width / tileSize);
  const th = Math.ceil(height / tileSize);
  const data = new Float32Array(tw * th * 4);
  for (let ty = 0; ty < th; ty++) {
    const by = ty * tileSize;
    for (let tx = 0; tx < tw; tx++) {
      const bx = tx * tileSize;
      let hasEdge = 0;
      let maxHw = 0;
      let minX = tileSize;
      let maxX = -1;
      let minY = tileSize;
      let maxY = -1;
      for (let ly = 0; ly < tileSize; ly++) {
        const ey = by + ly;
        if (ey >= height) break;
        for (let lx = 0; lx < tileSize; lx++) {
          const ex = bx + lx;
          if (ex >= width) break;
          const idx = ey * width + ex;
          if (edgeStrength[idx] > 0) {
            hasEdge = 1;
            if (edgeHalfWidth[idx] > maxHw) maxHw = edgeHalfWidth[idx];
            if (lx < minX) minX = lx;
            if (lx > maxX) maxX = lx;
            if (ly < minY) minY = ly;
            if (ly > maxY) maxY = ly;
          }
        }
      }
      if (hasEdge) {
        const out = (ty * tw + tx) * 4;
        data[out] = maxHw;
        data[out + 1] = minX + (maxX << 4);
        data[out + 2] = minY + (maxY << 4);
        data[out + 3] = 1;
      }
    }
  }
  return { tw, th, tileSize, data };
}

/** 可分离块膨胀（tile0 -> tileH -> tileReach），仅传 (maxHw, hasAny)。 */
export function dilateTilesSeparable(tile0, tilePad) {
  const { tw, th, data } = tile0;
  const tileH = new Float32Array(tw * th * 2);
  for (let ty = 0; ty < th; ty++) {
    for (let tx = 0; tx < tw; tx++) {
      const x0 = Math.max(0, tx - tilePad);
      const x1 = Math.min(tw - 1, tx + tilePad);
      let maxHw = 0;
      let hasAny = 0;
      for (let nx = x0; nx <= x1; nx++) {
        const src = (ty * tw + nx) * 4;
        if (data[src] > maxHw) maxHw = data[src];
        if (data[src + 3] > hasAny) hasAny = data[src + 3];
      }
      const dst = (ty * tw + tx) * 2;
      tileH[dst] = maxHw;
      tileH[dst + 1] = hasAny;
    }
  }
  const reach = new Float32Array(tw * th * 2);
  for (let ty = 0; ty < th; ty++) {
    const y0 = Math.max(0, ty - tilePad);
    const y1 = Math.min(th - 1, ty + tilePad);
    for (let tx = 0; tx < tw; tx++) {
      let maxHw = 0;
      let hasAny = 0;
      for (let ny = y0; ny <= y1; ny++) {
        const src = (ny * tw + tx) * 2;
        if (tileH[src] > maxHw) maxHw = tileH[src];
        if (tileH[src + 1] > hasAny) hasAny = tileH[src + 1];
      }
      const dst = (ty * tw + tx) * 2;
      reach[dst] = maxHw;
      reach[dst + 1] = hasAny;
    }
  }
  return { tw, th, tilePad, data: reach };
}

/** 暴力全像素笔画扩张（黄金真值基线，用于校验块剪枝 IEEE-754 0 误差）。 */
export function evaluateInkStrokeBruteForce({ width, height, edgeStrength, edgeHalfWidth, sr, wobble = 0, warp = 60, pressure = 0, seed = 0 }) {
  const coverage = new Float32Array(width * height);
  let tapsChecked = 0;
  for (let py = 0; py < height; py++) {
    for (let px = 0; px < width; px++) {
      const { qx, qy, pr } = warpPixelCoord(px, py, height, wobble, warp, pressure, seed);
      const b0x = Math.floor(qx);
      const b0y = Math.floor(qy);
      let cov = 0;
      for (let j = -sr; j <= sr; j++) {
        const glY = b0y + j;
        if (glY < 0 || glY >= height) continue;
        const ey = height - 1 - glY;
        for (let i = -sr; i <= sr; i++) {
          const ex = b0x + i;
          if (ex < 0 || ex >= width) continue;
          tapsChecked++;
          const idx = ey * width + ex;
          const es = edgeStrength[idx];
          if (es > 0) {
            const dx = qx - (ex + 0.5);
            const dy = qy - (glY + 0.5);
            const d = Math.hypot(dx, dy);
            const raw = edgeHalfWidth[idx] * pr + 0.5 - d;
            const c = (raw <= 0 ? 0 : raw >= 1 ? 1 : raw) * es;
            if (c > cov) cov = c;
          }
        }
      }
      coverage[py * width + px] = cov;
    }
  }
  return { coverage, stats: { tapsChecked } };
}

/** 自适应 8×8 / 16×16 粗块剪枝笔画扩张：与暴力扫描产生 IEEE-754 逐像素 0 误差。 */
export function evaluateInkStrokeTilePruned({
  width,
  height,
  edgeStrength,
  edgeHalfWidth,
  sr,
  wobble = 0,
  warp = 60,
  pressure = 0,
  seed = 0,
  tileSize = selectInkTileSize(width, height),
}) {
  const tile0 = buildEdgeTileReduction(edgeStrength, edgeHalfWidth, width, height, tileSize);
  const tilePad = Math.ceil(computeInkPadRadius(sr, wobble) / tileSize);
  const reach = dilateTilesSeparable(tile0, tilePad);
  const { tw, th } = tile0;
  const totalTiles = tw * th;
  let activeTiles = 0;
  for (let i = 0; i < totalTiles; i++) {
    if (reach.data[i * 2 + 1] > 0.5) activeTiles++;
  }
  const skippedTiles = totalTiles - activeTiles;

  const coverage = new Float32Array(width * height);
  let tapsChecked = 0;
  for (let py = 0; py < height; py++) {
    const pty = Math.floor(py / tileSize);
    for (let px = 0; px < width; px++) {
      const ptx = Math.floor(px / tileSize);
      const rIdx = (pty * tw + ptx) * 2;
      if (reach.data[rIdx + 1] <= 0.5) continue;
      const { qx, qy, pr } = warpPixelCoord(px, py, height, wobble, warp, pressure, seed);
      const b0x = Math.floor(qx);
      const b0y = Math.floor(qy);
      const b0TLY = height - 1 - b0y;
      const qTLY = height - qy;
      const prPos = pr > 0 ? pr : 0;
      const maxRadSafe = reach.data[rIdx] * prPos + 0.501;

      const winX0 = Math.max(0, b0x - sr, Math.ceil(qx - maxRadSafe - 0.5));
      const winX1 = Math.min(width - 1, b0x + sr, Math.floor(qx + maxRadSafe - 0.5));
      const winY0 = Math.max(0, b0TLY - sr, Math.ceil(qTLY - maxRadSafe - 0.5));
      const winY1 = Math.min(height - 1, b0TLY + sr, Math.floor(qTLY + maxRadSafe - 0.5));
      if (winX0 > winX1 || winY0 > winY1) continue;

      const tMinX = Math.floor(winX0 / tileSize);
      const tMaxX = Math.floor(winX1 / tileSize);
      const tMinY = Math.floor(winY0 / tileSize);
      const tMaxY = Math.floor(winY1 / tileSize);
      let cov = 0;
      for (let ty = tMinY; ty <= tMaxY; ty++) {
        const baseY = ty * tileSize;
        for (let tx = tMinX; tx <= tMaxX; tx++) {
          const tIdx = (ty * tw + tx) * 4;
          if (tile0.data[tIdx + 3] <= 0.5) continue;
          const gx = Math.trunc(tile0.data[tIdx + 1] + 0.5);
          const gy = Math.trunc(tile0.data[tIdx + 2] + 0.5);
          const baseX = tx * tileSize;
          const bx0 = Math.max(winX0, baseX + (gx & 15));
          const bx1 = Math.min(winX1, baseX + (gx >> 4));
          const by0 = Math.max(winY0, baseY + (gy & 15));
          const by1 = Math.min(winY1, baseY + (gy >> 4));
          if (bx0 > bx1 || by0 > by1) continue;

          const tRadSafe = tile0.data[tIdx] * prPos + 0.501;
          const cx = Math.min(bx1 + 0.5, Math.max(bx0 + 0.5, qx));
          const cy = Math.min(by1 + 0.5, Math.max(by0 + 0.5, qTLY));
          if (Math.hypot(qx - cx, qTLY - cy) >= tRadSafe) continue;

          const sx0 = Math.max(bx0, Math.ceil(qx - tRadSafe - 0.5));
          const sx1 = Math.min(bx1, Math.floor(qx + tRadSafe - 0.5));
          const sy0 = Math.max(by0, Math.ceil(qTLY - tRadSafe - 0.5));
          const sy1 = Math.min(by1, Math.floor(qTLY + tRadSafe - 0.5));
          for (let ey = sy0; ey <= sy1; ey++) {
            const glY = height - 1 - ey;
            for (let ex = sx0; ex <= sx1; ex++) {
              tapsChecked++;
              const idx = ey * width + ex;
              const es = edgeStrength[idx];
              if (es > 0) {
                const dx = qx - (ex + 0.5);
                const dy = qy - (glY + 0.5);
                const d = Math.hypot(dx, dy);
                const raw = edgeHalfWidth[idx] * pr + 0.5 - d;
                const c = (raw <= 0 ? 0 : raw >= 1 ? 1 : raw) * es;
                if (c > cov) cov = c;
              }
            }
          }
        }
      }
      coverage[py * width + px] = cov;
    }
  }
  return {
    coverage,
    stats: {
      tileSize,
      tilePad,
      totalTiles,
      activeTiles,
      skippedTiles,
      skipRatio: totalTiles > 0 ? skippedTiles / totalTiles : 0,
      tapsChecked,
    },
  };
}
