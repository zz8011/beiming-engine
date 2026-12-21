// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine

// WebGPU 底层空间体检引擎（Tier-1）：
// 复用 createAuxPass 在 1/4 分辨率计算 ObjectID / 遮挡可见率 / 贴边 / 主背线性亮度对比度，
// 结合 CPU 顶点裁剪投影产出 bbox2d / bbox3d / depth / pxArea / margins / belowGround / nearClip，
// 并按需在全分辨率产出 depth / objectId / normal 辅助层。

import { NO_HIT_DEPTH, createAuxPass } from './aov.mjs';

const CLIP_W_EPS = 1e-4;
const LOW_VISIBLE_THRESHOLD = 0.5;
const SMALL_AREA_THRESHOLD = 0.001;
const GROUND_EPS = 1e-4;
const NEAR_CLIP_EPS = 1e-3;
const MARGIN_SNAP_EPS = 1e-6;
const DEFAULT_VISIBLE_CAP = 6;

/** 精确 IEC 61966-2-1 sRGB EOTF 256 项查表（8-bit sRGB → 线性光 [0, 1]）。 */
export const SRGB_TO_LINEAR_LUT = Float64Array.from({ length: 256 }, (_, i) => {
  const s = i / 255;
  return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
});

/** 将单个 sRGB 8-bit 像素转为线性 Rec.709 亮度。 */
export function srgb8ToLinearLuma(r, g, b) {
  return 0.2126 * SRGB_TO_LINEAR_LUT[r & 0xff]
    + 0.7152 * SRGB_TO_LINEAR_LUT[g & 0xff]
    + 0.0722 * SRGB_TO_LINEAR_LUT[b & 0xff];
}

const round = (v, digits = 4) => {
  if (typeof v !== 'number' || !Number.isFinite(v)) return 0;
  const r = Number(v.toFixed(digits));
  return r === 0 ? 0 : r;
};
const clampFinite = (v, lo, hi) => (Number.isFinite(v) ? (v < lo ? lo : v > hi ? hi : v) : lo);

function mulMat4(out, a, b) {
  for (let col = 0; col < 4; col++) {
    const c = col * 4, b0 = b[c], b1 = b[c + 1], b2 = b[c + 2], b3 = b[c + 3];
    out[c] = a[0] * b0 + a[4] * b1 + a[8] * b2 + a[12] * b3;
    out[c + 1] = a[1] * b0 + a[5] * b1 + a[9] * b2 + a[13] * b3;
    out[c + 2] = a[2] * b0 + a[6] * b1 + a[10] * b2 + a[14] * b3;
    out[c + 3] = a[3] * b0 + a[7] * b1 + a[11] * b2 + a[15] * b3;
  }
  return out;
}

function readPosVertex(pos, index, out) {
  if (typeof pos.getX === 'function') {
    out[0] = pos.getX(index); out[1] = pos.getY(index); out[2] = pos.getZ(index);
    return;
  }
  const stride = pos.isInterleavedBufferAttribute ? pos.data.stride : (pos.itemSize ?? 3);
  const base = index * stride + (pos.isInterleavedBufferAttribute ? pos.offset : 0);
  const arr = pos.isInterleavedBufferAttribute ? pos.data.array : pos.array;
  out[0] = arr[base]; out[1] = arr[base + 1]; out[2] = arr[base + 2];
}

function buildQuarterLuma(pixels, width, height, qW, qH) {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0
    || !Number.isInteger(qW) || !Number.isInteger(qH) || qW <= 0 || qH <= 0) {
    throw new RangeError(`buildQuarterLuma: 尺寸必须为正整数，实际为 ${width}x${height} -> ${qW}x${qH}`);
  }
  const len = pixels?.length ?? 0;
  if (!pixels || len % 4 !== 0 || len < width * height * 4) {
    throw new RangeError(`buildQuarterLuma: RGBA8 像素缓冲区长度非法（len=${len}, width=${width}, height=${height}）`);
  }
  const qLuma = new Float32Array(qW * qH);
  for (let qy = 0; qy < qH; qy++) {
    const rowOff = Math.min(height - 1, Math.floor(((qy + 0.5) * height) / qH)) * width;
    for (let qx = 0; qx < qW; qx++) {
      const o = (rowOff + Math.min(width - 1, Math.floor(((qx + 0.5) * width) / qW))) * 4;
      qLuma[qy * qW + qx] = srgb8ToLinearLuma(pixels[o], pixels[o + 1], pixels[o + 2]);
    }
  }
  return qLuma;
}

function medianOf(values) {
  const n = values.length;
  if (n === 0) return null;
  const sorted = Float32Array.from(values);
  sorted.sort();
  return sorted[Math.max(0, Math.ceil(0.5 * n) - 1)];
}

/**
 * 0 额外 GPU pass 计算主体与外围背景环带的线性 Rec.709 亮度中位数对比度。
 * 优先取主体掩码包围盒外扩 ~15%（至少 2px）的环带非主体像素；无环带像素时回退全图非主体像素。
 */
export function computeFgBgLumaContrast({ pixels, width, height, qId, qW, qH, targetIds, qLuma = null }) {
  if (!pixels || !qId || !targetIds || targetIds.size === 0 || qW <= 0 || qH <= 0) return null;
  const luma = qLuma ?? buildQuarterLuma(pixels, width, height, qW, qH);
  const fg = [];
  let minX = qW, minY = qH, maxX = -1, maxY = -1;
  for (let y = 0; y < qH; y++) {
    const row = y * qW;
    for (let x = 0; x < qW; x++) {
      if (!targetIds.has(qId[row + x])) continue;
      fg.push(luma[row + x]);
      if (x < minX) minX = x; if (y < minY) minY = y;
      if (x > maxX) maxX = x; if (y > maxY) maxY = y;
    }
  }
  if (fg.length === 0) return null;

  const padX = Math.max(2, Math.round((maxX - minX + 1) * 0.15));
  const padY = Math.max(2, Math.round((maxY - minY + 1) * 0.15));
  const rx0 = Math.max(0, minX - padX), ry0 = Math.max(0, minY - padY);
  const rx1 = Math.min(qW - 1, maxX + padX), ry1 = Math.min(qH - 1, maxY + padY);
  const bg = [];
  for (let y = ry0; y <= ry1; y++) {
    const row = y * qW;
    for (let x = rx0; x <= rx1; x++) if (!targetIds.has(qId[row + x])) bg.push(luma[row + x]);
  }
  if (bg.length === 0) {
    for (let i = 0; i < qW * qH; i++) if (!targetIds.has(qId[i])) bg.push(luma[i]);
  }
  if (bg.length === 0) return null;

  const fgP50 = medianOf(fg), bgP50 = medianOf(bg);
  const contrastRatio = (Math.max(fgP50, bgP50) + 0.05) / (Math.min(fgP50, bgP50) + 0.05);
  const lumaDeltaStops = Math.log2((fgP50 + 1e-4) / (bgP50 + 1e-4));
  return {
    fgLumaP50: round(fgP50, 5),
    bgLumaP50: round(bgP50, 5),
    contrastRatio: round(contrastRatio, 3),
    lumaDeltaStops: round(lumaDeltaStops, 3),
    lowContrast: contrastRatio < 1.5 && Math.abs(lumaDeltaStops) < 0.6,
  };
}

const EMPTY_GEOM = Object.freeze({
  hasGeometry: false, bbox2d: [0, 0, 0, 0], bbox3d: [0, 0, 0, 0, 0, 0], depth: [0, 0],
  pxArea: 0, margins: [0, 0, 1, 1], outsideFrame: false, belowGround: 0, nearClip: false,
});

/** 投影单个实体的网格世界顶点并计算 bbox2d/bbox3d/depth/pxArea/margins/outsideFrame/belowGround/nearClip。 */
export function measureEntityGeometry({ object, view, proj, width, height, cameraNear = 0.1, groundY = 0 }) {
  const meshes = [];
  const collect = (fn) => fn.call(object, (o) => { if (o?.isMesh && o.geometry?.attributes?.position?.count > 0) meshes.push(o); });
  if (typeof object?.traverseVisible === 'function') collect(object.traverseVisible);
  if (meshes.length === 0 && typeof object?.traverse === 'function') collect(object.traverse);
  if (meshes.length === 0) return { ...EMPTY_GEOM, bbox2d: [0, 0, 0, 0], bbox3d: [0, 0, 0, 0, 0, 0], depth: [0, 0], margins: [0, 0, 1, 1] };

  let b3x0 = Infinity, b3y0 = Infinity, b3z0 = Infinity, b3x1 = -Infinity, b3y1 = -Infinity, b3z1 = -Infinity;
  let dMin = Infinity, dMax = -Infinity, sMinX = Infinity, sMinY = Infinity, sMaxX = -Infinity, sMaxY = -Infinity;
  let hasScreen = false, sumVx = 0, sumVy = 0, vertTotal = 0;
  const xLo = -width * 10, xHi = width * 11, yLo = -height * 10, yHi = height * 11;
  const pushClip = (cx, cy, cw) => {
    const sx = clampFinite(((cx / cw) + 1) * 0.5 * width, xLo, xHi);
    const sy = clampFinite((1 - (cy / cw)) * 0.5 * height, yLo, yHi);
    if (sx < sMinX) sMinX = sx; if (sy < sMinY) sMinY = sy;
    if (sx > sMaxX) sMaxX = sx; if (sy > sMaxY) sMaxY = sy;
    hasScreen = true;
  };
  const p = [0, 0, 0], worldMat = new Float64Array(16);

  for (const mesh of meshes) {
    const pos = mesh.geometry.attributes.position, vCount = pos.count;
    const instCount = mesh.isInstancedMesh ? (mesh.count ?? 0) : 1;
    const instArr = mesh.isInstancedMesh ? mesh.instanceMatrix?.array : null;
    const idxArr = mesh.geometry.index?.array ?? null;
    const baseMat = mesh.matrixWorld.elements;

    for (let k = 0; k < instCount; k++) {
      let wm = baseMat;
      if (mesh.isInstancedMesh) {
        if (instArr && instArr.length >= (k + 1) * 16) wm = mulMat4(worldMat, baseMat, instArr.subarray(k * 16, k * 16 + 16));
        else if (typeof mesh.getMatrixAt === 'function') {
          const tmp = { elements: new Float64Array(16) };
          mesh.getMatrixAt(k, tmp);
          wm = mulMat4(worldMat, baseMat, tmp.elements);
        }
      }
      const clipX = new Float64Array(vCount), clipY = new Float64Array(vCount), clipW = new Float64Array(vCount);
      let anyBehind = false, anyFront = false;

      for (let i = 0; i < vCount; i++) {
        readPosVertex(pos, i, p);
        const wx = wm[0] * p[0] + wm[4] * p[1] + wm[8] * p[2] + wm[12];
        const wy = wm[1] * p[0] + wm[5] * p[1] + wm[9] * p[2] + wm[13];
        const wz = wm[2] * p[0] + wm[6] * p[1] + wm[10] * p[2] + wm[14];
        if (wx < b3x0) b3x0 = wx; if (wx > b3x1) b3x1 = wx;
        if (wy < b3y0) b3y0 = wy; if (wy > b3y1) b3y1 = wy;
        if (wz < b3z0) b3z0 = wz; if (wz > b3z1) b3z1 = wz;
        const vx = view[0] * wx + view[4] * wy + view[8] * wz + view[12];
        const vy = view[1] * wx + view[5] * wy + view[9] * wz + view[13];
        const vz = view[2] * wx + view[6] * wy + view[10] * wz + view[14];
        const d = -vz;
        if (d < dMin) dMin = d; if (d > dMax) dMax = d;
        sumVx += vx; sumVy += vy; vertTotal++;
        clipX[i] = proj[0] * vx + proj[4] * vy + proj[8] * vz + proj[12];
        clipY[i] = proj[1] * vx + proj[5] * vy + proj[9] * vz + proj[13];
        clipW[i] = proj[3] * vx + proj[7] * vy + proj[11] * vz + proj[15];
        if (clipW[i] > CLIP_W_EPS) anyFront = true; else anyBehind = true;
      }
      if (!anyFront) continue;
      if (!anyBehind) {
        for (let i = 0; i < vCount; i++) pushClip(clipX[i], clipY[i], clipW[i]);
        continue;
      }
      // 跨相机平面：沿三角形边对 cw = CLIP_W_EPS 裁剪，杜绝除零与镜像翻转
      const triLen = idxArr ? idxArr.length : vCount;
      let clippedAny = false;
      for (let t = 0; t + 2 < triLen; t += 3) {
        const verts = [idxArr ? idxArr[t] : t, idxArr ? idxArr[t + 1] : t + 1, idxArr ? idxArr[t + 2] : t + 2];
        for (let e = 0; e < 3; e++) {
          const a = verts[e], b = verts[(e + 1) % 3], wa = clipW[a], wb = clipW[b];
          const inA = wa >= CLIP_W_EPS, inB = wb >= CLIP_W_EPS;
          if (inA) { pushClip(clipX[a], clipY[a], wa); clippedAny = true; }
          if (inA !== inB) {
            const frac = (CLIP_W_EPS - wa) / (wb - wa);
            pushClip(clipX[a] + (clipX[b] - clipX[a]) * frac, clipY[a] + (clipY[b] - clipY[a]) * frac, CLIP_W_EPS);
            clippedAny = true;
          }
        }
      }
      if (!clippedAny) for (let i = 0; i < vCount; i++) if (clipW[i] > CLIP_W_EPS) pushClip(clipX[i], clipY[i], clipW[i]);
    }
  }

  const allBehind = !hasScreen;
  let bbox2d;
  if (allBehind) {
    const bx = (vertTotal > 0 ? sumVx / vertTotal : -1) < 0 ? -1 : width + 1;
    const by = (vertTotal > 0 ? sumVy / vertTotal : 1) > 0 ? -1 : height + 1;
    bbox2d = [bx, by, bx, by];
  } else {
    bbox2d = [round(sMinX, 1), round(sMinY, 1), round(sMaxX, 1), round(sMaxY, 1)];
    if (bbox2d[2] < bbox2d[0]) bbox2d[2] = bbox2d[0];
    if (bbox2d[3] < bbox2d[1]) bbox2d[3] = bbox2d[1];
  }
  const cw = allBehind ? 0 : Math.max(0, Math.min(bbox2d[2], width) - Math.max(bbox2d[0], 0));
  const ch = allBehind ? 0 : Math.max(0, Math.min(bbox2d[3], height) - Math.max(bbox2d[1], 0));
  const margins = [bbox2d[0] / width, bbox2d[1] / height, (width - bbox2d[2]) / width, (height - bbox2d[3]) / height]
    .map((m) => (Math.abs(m) < MARGIN_SNAP_EPS ? 0 : round(m, 4)));
  return {
    hasGeometry: true,
    bbox2d,
    bbox3d: [round(b3x0, 4), round(b3y0, 4), round(b3z0, 4), round(b3x1, 4), round(b3y1, 4), round(b3z1, 4)],
    depth: [round(dMin, 4), round(dMax, 4)],
    pxArea: round((cw * ch) / (width * height), 5),
    margins,
    outsideFrame: allBehind || margins.some((m) => m < 0),
    belowGround: typeof groundY === 'number' && Number.isFinite(groundY) && b3y0 < groundY - GROUND_EPS ? round(groundY - b3y0, 4) : 0,
    nearClip: Number.isFinite(cameraNear) && dMin <= cameraNear + NEAR_CLIP_EPS,
  };
}

function normalizeEntities(rawEntities) {
  if (!rawEntities) return [];
  const raw = [];
  const addItem = (name, role, cls, object) => {
    if (!object || typeof object.traverse !== 'function') return;
    raw.push({
      name,
      role: typeof role === 'string' && role.trim() ? role.trim() : undefined,
      class: typeof cls === 'string' && cls.trim() ? cls.trim() : undefined,
      object,
    });
  };
  if (Array.isArray(rawEntities)) {
    for (let i = 0; i < rawEntities.length; i++) {
      const e = rawEntities[i];
      if (!e || typeof e !== 'object') continue;
      const obj = e.object ?? (typeof e.traverse === 'function' ? e : null);
      const name = (typeof e.name === 'string' && e.name.trim()) || (typeof obj?.name === 'string' && obj.name.trim()) || `entity_${i + 1}`;
      addItem(name, e.role, e.class, obj);
    }
  } else if (typeof rawEntities === 'object') {
    for (const [k, v] of Object.entries(rawEntities)) {
      if (!v || typeof v !== 'object' || !String(k).trim()) continue;
      const isObj = typeof v.traverse === 'function';
      addItem(String(k).trim(), isObj ? undefined : v.role, isObj ? undefined : v.class, isObj ? v : v.object);
    }
  }
  const seen = new Set();
  const deduped = raw.map((item) => {
    let name = item.name;
    if (seen.has(name)) { let n = 2; while (seen.has(`${name}#${n}`)) n++; name = `${name}#${n}`; }
    seen.add(name);
    return { ...item, name };
  });
  const allNames = deduped.map((e) => e.name);
  return deduped.map((item, i) => ({
    id: i + 1,
    name: item.name,
    ...(item.role ? { role: item.role } : {}),
    class: item.class ?? (item.object.isPoints ? 'particles' : allNames.some((n) => n.startsWith(`${item.name}.`)) ? 'assembly' : 'part'),
    object: item.object,
  }));
}

function normalizeTextEntries(rawTexts, width, height) {
  if (!Array.isArray(rawTexts)) return [];
  const out = [];
  for (const item of rawTexts) {
    if (!item || typeof item !== 'object') continue;
    const b = Array.isArray(item.bbox2d) && item.bbox2d.length === 4 && item.bbox2d.every(Number.isFinite) ? item.bbox2d
      : [item.x0, item.y0, item.x1, item.y1].every(Number.isFinite) ? [item.x0, item.y0, item.x1, item.y1]
      : Array.isArray(item.box) && item.box.length === 4 && item.box.every(Number.isFinite)
        ? [item.box[0], item.box[1], item.box[0] + item.box[2], item.box[1] + item.box[3]] : null;
    if (!b) continue;
    const bbox2d = [round(b[0], 1), round(b[1], 1), round(b[2], 1), round(b[3], 1)];
    const outside = bbox2d[0] < -MARGIN_SNAP_EPS || bbox2d[1] < -MARGIN_SNAP_EPS
      || bbox2d[2] > width + MARGIN_SNAP_EPS || bbox2d[3] > height + MARGIN_SNAP_EPS;
    out.push({
      ...(item.id !== undefined && item.id !== null ? { id: String(item.id) } : {}),
      text: typeof item.text === 'string' ? item.text : '',
      bbox2d,
      outside,
    });
  }
  return out;
}

/** 安全读取离屏作品的 inspect(f) 或静态 { scene, camera } 契约；老作品只带 render(f) 时返回 null。 */
export async function normalizeInspectResult(work, frame) {
  if (!work || typeof work !== 'object') return null;
  let info = null;
  if (typeof work.inspect === 'function') info = await work.inspect(frame);
  else if (work.scene && work.camera) {
    info = { scene: work.scene, camera: work.camera, entities: work.entities ?? null, texts: typeof work.texts === 'function' ? work.texts(frame) : work.texts, groundY: work.groundY };
  }
  if (!info || typeof info !== 'object') {
    const fallbackTexts = typeof work.texts === 'function' ? work.texts(frame) : null;
    return fallbackTexts ? { scene: null, camera: null, entities: null, texts: fallbackTexts, groundY: 0 } : null;
  }
  const texts = info.texts !== undefined ? info.texts : (typeof work.texts === 'function' ? work.texts(frame) : []);
  return {
    scene: info.scene ?? null,
    camera: info.camera ?? null,
    entities: info.entities ?? null,
    texts,
    groundY: info.groundY === null ? null : (typeof info.groundY === 'number' && Number.isFinite(info.groundY) ? info.groundY : 0),
  };
}

function buildAovLayers(requestedAov, width, height, fullPx0, fullPx1) {
  const layers = {}, count = width * height;
  if (fullPx0) {
    if (requestedAov.includes('depth')) {
      const data = new Float32Array(count);
      for (let i = 0; i < count; i++) data[i] = fullPx0[i * 4 + 3] > 0.5 ? fullPx0[i * 4] : NO_HIT_DEPTH;
      layers.depth = { type: 'f32', components: ['Z'], size: [width, height], data };
    }
    if (requestedAov.includes('objectId')) {
      const data = new Uint32Array(count);
      for (let i = 0; i < count; i++) data[i] = fullPx0[i * 4 + 3] > 0.5 ? Math.max(0, Math.round(fullPx0[i * 4 + 1])) : 0;
      layers.objectId = { type: 'u32', components: ['id'], size: [width, height], data };
    }
  }
  if (fullPx1 && requestedAov.includes('normal')) {
    const data = new Float32Array(count * 3);
    for (let i = 0; i < count; i++) {
      const s = i * 4, d = i * 3;
      if (fullPx1[s + 3] > 0.5) { data[d] = fullPx1[s]; data[d + 1] = fullPx1[s + 1]; data[d + 2] = fullPx1[s + 2]; }
    }
    layers.normal = { type: 'f32', components: ['X', 'Y', 'Z'], size: [width, height], data };
  }
  return layers;
}

function analyzeQuarterMask(togetherPx, qW, qH) {
  const qId = new Uint32Array(qW * qH), counts = new Map(), edges = new Map();
  for (let y = 0; y < qH; y++) {
    const row = y * qW;
    for (let x = 0; x < qW; x++) {
      const idx = row + x, off = idx * 4;
      if (togetherPx[off + 3] <= 0.5) continue;
      const id = Math.max(0, Math.round(togetherPx[off + 1]));
      if (id <= 0) continue;
      qId[idx] = id;
      counts.set(id, (counts.get(id) ?? 0) + 1);
      let et = edges.get(id);
      if (!et) { et = { left: false, top: false, right: false, bottom: false }; edges.set(id, et); }
      if (x === 0) et.left = true; if (y === 0) et.top = true;
      if (x === qW - 1) et.right = true; if (y === qH - 1) et.bottom = true;
    }
  }
  return { qId, counts, edges };
}

/** 采集单帧 WebGPU 空间体检元数据与可选全分辨率 AOV 层。 */
export async function collectFrameTelemetry({ THREE, TSL, renderer, work, frame, width, height, pixels, aov = [], getAuxTarget }) {
  const requestedAov = Array.isArray(aov) ? aov : [];
  const warnings = new Set();
  const info = await normalizeInspectResult(work, frame);
  const texts = normalizeTextEntries(info?.texts, width, height);
  if (texts.some((t) => t.outside)) warnings.add('textOutside');
  const groundY = info?.groundY === null ? null : (info?.groundY ?? 0);

  if (!info?.scene || !info?.camera) {
    return {
      layers: {},
      meta: { tier: 'pixel', frame, size: [width, height], entities: [], texts, probes: { groundY, belowGround: [], nearClip: [] }, warnings: [...warnings] },
    };
  }

  const { scene, camera } = info;
  scene.updateMatrixWorld?.(true);
  camera.updateMatrixWorld?.(true);
  camera.matrixWorldInverse?.copy?.(camera.matrixWorld)?.invert?.();
  const view = camera.matrixWorldInverse?.elements, proj = camera.projectionMatrix?.elements;
  const entities = normalizeEntities(info.entities);
  const tier = entities.length > 0 ? 'spatial' : 'pixel';

  const idOf = new Map();
  for (const e of [...entities].sort((a, b) => a.name.length - b.name.length)) {
    e.object.traverse((o) => { if (o.isMesh) idOf.set(o, e.id); });
  }
  const ownIdsByEntity = new Map(), ownMeshesByEntity = new Map();
  for (const e of entities) {
    const ids = new Set([e.id]), meshes = new Set();
    e.object.traverse((o) => { if (o.isMesh) { meshes.add(o); if (idOf.has(o)) ids.add(idOf.get(o)); } });
    for (const other of entities) {
      if (other.name.startsWith(`${e.name}.`)) { ids.add(other.id); other.object.traverse((o) => { if (o.isMesh) meshes.add(o); }); }
    }
    ownIdsByEntity.set(e.id, ids);
    ownMeshesByEntity.set(e.id, meshes);
  }

  const qW = Math.max(1, Math.round(width / 4)), qH = Math.max(1, Math.round(height / 4)), qTotal = qW * qH;
  const canRunAux = Boolean((entities.length > 0 || requestedAov.length > 0)
    && THREE?.NodeMaterial && TSL?.uniform && typeof renderer?.render === 'function'
    && typeof renderer?.readRenderTargetPixelsAsync === 'function' && typeof getAuxTarget === 'function');

  let auxUnsupported = false, togetherPx = null, fullPx0 = null, fullPx1 = null;
  const visibleMap = new Map();

  if (canRunAux) {
    const auxPass = createAuxPass(THREE, TSL, { scene, camera, entities: Object.fromEntries(entities.map((e) => [e.name, e.object])) },
      { entities: entities.map((e) => ({ id: e.id, name: e.name, class: e.class })) });
    const auxTarget = getAuxTarget();
    const runAux = async (size, pass) => {
      try { return await auxPass.draw(renderer, auxTarget, size, pass); }
      catch (err) {
        if (err?.code === 'contract.unsupported-object') { auxUnsupported = true; warnings.add('auxUnsupportedObject'); return null; }
        throw err;
      }
    };
    try {
      if (entities.length > 0) togetherPx = await runAux([qW, qH], 0);
      if (togetherPx && !auxUnsupported) {
        const countIds = (px, ids) => { let c = 0; for (let i = 0; i < px.length; i += 4) if (px[i + 3] > 0.5 && ids.has(Math.round(px[i + 1]))) c++; return c; };
        const roled = entities.filter((e) => e.role === 'hero' || e.role === 'mustSee');
        for (const e of (roled.length > 0 ? roled : entities.slice(0, DEFAULT_VISIBLE_CAP))) {
          const ownIds = ownIdsByEntity.get(e.id), ownMeshes = ownMeshesByEntity.get(e.id), hidden = [];
          scene.traverse((o) => { if (o.isMesh && o.visible && !ownMeshes.has(o)) { o.visible = false; hidden.push(o); } });
          let alonePx;
          try { alonePx = await auxPass.draw(renderer, auxTarget, [qW, qH], 0); }
          finally { for (const o of hidden) o.visible = true; }
          const aloneCount = countIds(alonePx, ownIds);
          visibleMap.set(e.id, aloneCount > 0 ? Math.min(1, countIds(togetherPx, ownIds) / aloneCount) : 0);
        }
      }
      if (requestedAov.length > 0 && !auxUnsupported) {
        if (requestedAov.includes('depth') || requestedAov.includes('objectId')) {
          fullPx0 = (togetherPx && qW === width && qH === height) ? togetherPx : await runAux([width, height], 0);
        }
        if (!auxUnsupported && requestedAov.includes('normal')) fullPx1 = await runAux([width, height], 1);
      }
    } finally {
      auxPass.dispose();
      renderer.setRenderTarget?.(null);
    }
  }

  const mask = togetherPx ? analyzeQuarterMask(togetherPx, qW, qH) : null;
  const qLuma = mask && pixels ? buildQuarterLuma(pixels, width, height, qW, qH) : null;
  const belowGroundProbes = [], nearClipProbes = [], entityRecords = [];

  for (const e of entities) {
    const geom = (view && proj)
      ? measureEntityGeometry({ object: e.object, view, proj, width, height, cameraNear: camera.near, groundY })
      : { ...EMPTY_GEOM };
    const ownIds = ownIdsByEntity.get(e.id);
    let maskArea = null, edgeTouch = null, fgBgLumaContrast = null;
    if (mask) {
      let maskPixels = 0;
      const et = { left: false, top: false, right: false, bottom: false };
      for (const oid of ownIds) {
        maskPixels += mask.counts.get(oid) ?? 0;
        const sub = mask.edges.get(oid);
        if (sub) { et.left ||= sub.left; et.top ||= sub.top; et.right ||= sub.right; et.bottom ||= sub.bottom; }
      }
      maskArea = round(maskPixels / qTotal, 5);
      edgeTouch = et;
      fgBgLumaContrast = qLuma ? computeFgBgLumaContrast({ pixels, width, height, qId: mask.qId, qW, qH, targetIds: ownIds, qLuma }) : null;
    }
    const visible = visibleMap.has(e.id) ? round(visibleMap.get(e.id), 4) : null;
    if (geom.outsideFrame) warnings.add('outsideFrame');
    if (typeof visible === 'number' && visible < LOW_VISIBLE_THRESHOLD) warnings.add('lowVisible');
    if (geom.pxArea < SMALL_AREA_THRESHOLD) warnings.add('smallArea');
    if (fgBgLumaContrast?.lowContrast) warnings.add('lowFgBgContrast');
    if (geom.belowGround > 0) { warnings.add('belowGround'); belowGroundProbes.push({ name: e.name, depth: geom.belowGround, minY: geom.bbox3d[1] }); }
    if (geom.nearClip) { warnings.add('nearClip'); nearClipProbes.push({ name: e.name, minDepth: geom.depth[0], near: round(camera.near, 4) }); }

    entityRecords.push({
      id: e.id, name: e.name, ...(e.role ? { role: e.role } : {}), class: e.class,
      bbox2d: geom.bbox2d, bbox3d: geom.bbox3d, depth: geom.depth, pxArea: geom.pxArea,
      maskArea, margins: geom.margins, outsideFrame: geom.outsideFrame, edgeTouch,
      visible, fgBgLumaContrast, belowGround: geom.belowGround, nearClip: geom.nearClip,
    });
  }

  belowGroundProbes.sort((a, b) => b.depth - a.depth || (a.name < b.name ? -1 : 1));
  nearClipProbes.sort((a, b) => a.minDepth - b.minDepth || (a.name < b.name ? -1 : 1));
  return {
    layers: buildAovLayers(requestedAov, width, height, fullPx0, fullPx1),
    meta: {
      tier, frame, size: [width, height], entities: entityRecords, texts,
      probes: { groundY, belowGround: belowGroundProbes, nearClip: nearClipProbes },
      warnings: [...warnings],
    },
  };
}
