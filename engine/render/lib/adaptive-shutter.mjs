// 北冥引擎 · 自适应快门子时刻运动模糊探针与时间外观跳变守卫（Clean-Room 自研）。
// 在 shutter > 0 && samples > 1 时采样关键探针时刻（0 / 0.4 / 1.0 × shutter）：
//   1. 屏幕像素位移探针：将可见几何包围盒顶点经相机视图投影映到屏幕像素，求最大位移 maxTravelPx；
//   2. 时间外观跳变守卫（fail-closed）：材质属性、灯光、环境/背景/雾、贴图/UV、着色器时间 uniform、
//      程序纹理或未知动态回调任一项变化或不可确证静止，强制保满全量 samples；
//   3. 动态缩减：静止（<= 0.25 px）短路为 1 时刻；缓动按 ~1.75 px/子时刻缩减；快动保满 samples。

export const DEFAULT_STATIC_THRESHOLD_PX = 0.25;
export const DEFAULT_PX_PER_SAMPLE = 1.75;
export const PROBE_FRACTIONS = Object.freeze([0, 0.4, 1]);

const EPS = 1e-5;
const MAX_TRACKED_INSTANCES = 64;
const TIME_UNIFORM_RE = /(?:^|_)(?:u?time|itime|t|u?frame|uf|u?clock|u?sec|u?phase|elapsed)(?:$|_)/i;
const TEX_SLOTS = ['map', 'alphaMap', 'emissiveMap', 'roughnessMap', 'metalnessMap', 'normalMap', 'bumpMap', 'displacementMap', 'aoMap', 'lightMap', 'envMap', 'specularMap', 'gradientMap', 'matcap', 'clearcoatMap', 'sheenColorMap', 'transmissionMap', 'specularIntensityMap', 'specularColorMap'];
const MAT_NUMS = ['opacity', 'alpha', 'alphaTest', 'emissiveIntensity', 'roughness', 'metalness', 'ior', 'reflectivity', 'sheen', 'sheenRoughness', 'clearcoat', 'clearcoatRoughness', 'transmission', 'thickness', 'attenuationDistance', 'envMapIntensity', 'aoMapIntensity', 'lightMapIntensity', 'bumpScale', 'displacementScale', 'displacementBias', 'shininess', 'specularIntensity'];
const MAT_BOOLS = ['visible', 'transparent', 'vertexColors', 'wireframe', 'depthWrite', 'depthTest', 'flatShading'];
const MAT_ENUMS = ['side', 'blending', 'type'];
const MAT_COLS = ['color', 'emissive', 'sheenColor', 'attenuationColor', 'specularColor', 'specular'];

const isNum = v => typeof v === 'number' && Number.isFinite(v);
const mulMat4 = (a, b) => {
  const o = new Array(16);
  for (let c = 0; c < 4; c++) {
    const j = c * 4, b0 = b[j], b1 = b[j + 1], b2 = b[j + 2], b3 = b[j + 3];
    o[j] = a[0] * b0 + a[4] * b1 + a[8] * b2 + a[12] * b3;
    o[j + 1] = a[1] * b0 + a[5] * b1 + a[9] * b2 + a[13] * b3;
    o[j + 2] = a[2] * b0 + a[6] * b1 + a[10] * b2 + a[14] * b3;
    o[j + 3] = a[3] * b0 + a[7] * b1 + a[11] * b2 + a[15] * b3;
  }
  return o;
};
const readColor = c => (c == null ? null : typeof c === 'number' ? (isNum(c) ? [(c >> 16) & 255, (c >> 8) & 255, c & 255] : [NaN, NaN, NaN]) : typeof c === 'string' ? c : Array.isArray(c) ? c.slice(0, 4).map(Number) : typeof c === 'object' && ('r' in c || 'g' in c || 'b' in c) ? [Number(c.r), Number(c.g), Number(c.b)] : String(c));
const readVec = v => (v == null ? null : Array.isArray(v) ? v.map(Number) : typeof v === 'object' ? ('w' in v ? [Number(v.x), Number(v.y), Number(v.z), Number(v.w)] : 'z' in v ? [Number(v.x), Number(v.y), Number(v.z)] : 'x' in v && 'y' in v ? [Number(v.x), Number(v.y)] : null) : null);
const isCustomFn = fn => {
  if (typeof fn !== 'function') return false;
  const src = Function.prototype.toString.call(fn).replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '').trim();
  return !/\{\s*\}$/.test(src);
};
const extractTex = tx => (!tx || typeof tx !== 'object' ? null : {
  id: tx.uuid ?? tx.id ?? tx.name ?? tx.src ?? null, image: tx.image?.src ?? tx.image?.currentSrc ?? tx.source?.uuid ?? null,
  version: tx.version ?? 0, needsUpdate: Boolean(tx.needsUpdate), dynamic: Boolean(tx.isVideoTexture || tx.isCanvasTexture || tx.dynamic || tx.procedural),
  flipY: tx.flipY ?? null, colorSpace: tx.colorSpace ?? null, offset: readVec(tx.offset), repeat: readVec(tx.repeat), center: readVec(tx.center), rotation: tx.rotation ?? 0,
  matrix: tx.matrix?.elements ? Array.from(tx.matrix.elements) : Array.isArray(tx.matrix) ? tx.matrix.slice() : null,
});
const isDynTex = tx => Boolean(tx?.isTexture && (tx.isVideoTexture || tx.isCanvasTexture || tx.dynamic || tx.procedural || tx.needsUpdate));
const hasDynTexture = (v, depth = 0) => Boolean(v) && typeof v === 'object' && !ArrayBuffer.isView(v) && depth < 4
  && (v.isTexture ? isDynTex(v) : (Array.isArray(v) ? v : Object.values(v)).slice(0, 64).some(x => hasDynTexture(x, depth + 1)));
// 原地改 attr.array 不递增 version 时靠内容指纹捕获；超大数组等距抽样以免整数组深拷贝。
const fingerprintArray = a => {
  const n = a?.length;
  if (!Number.isInteger(n)) return null;
  const step = n > 65536 ? Math.ceil(n / 4096) : 1;
  let s = 0, q = 0;
  for (let i = 0; i < n; i += step) { const v = Number(a[i]); s += v * ((i % 251) + 1); q += v * v; }
  if (n > 0) { const v = Number(a[n - 1]); s += v * 977; q += v; }
  return [n, s, q];
};
const attrSig = a => (a && typeof a === 'object' ? { v: a.version ?? 0, n: a.count ?? 0, s: a.itemSize ?? 0, nu: Boolean(a.needsUpdate), fp: fingerprintArray(a.array ?? a.data?.array) } : null);
const finiteOr = (x, d) => (Number.isFinite(x) ? x : d);
function extractGeometrySig(g) {
  if (!g || typeof g !== 'object') return null;
  const attrs = {}, morph = {};
  if (g.attributes && typeof g.attributes === 'object') for (const [k, a] of Object.entries(g.attributes)) attrs[k] = attrSig(a);
  if (g.morphAttributes && typeof g.morphAttributes === 'object') for (const [k, arr] of Object.entries(g.morphAttributes)) morph[k] = Array.isArray(arr) ? arr.map(attrSig) : null;
  return { drawRange: [finiteOr(g.drawRange?.start, 0), finiteOr(g.drawRange?.count, -1)], index: attrSig(g.index), attrs, morph };
}
const geoDirty = g => Boolean(g) && [g.index, ...Object.values(g.attrs ?? {}), ...Object.values(g.morph ?? {}).flat()].some(a => a?.nu);
const isDynEnvTex = x => Boolean(x) && typeof x === 'object' && Boolean(x.dynamic || x.needsUpdate || x.isVideoTexture || x.isCanvasTexture);
const isTexEnv = e => [e?.background, e?.environment].some(x => x && typeof x === 'object' && !Array.isArray(x) && !('r' in x));
const extractUniform = val => (val == null || typeof val === 'boolean' || typeof val === 'string' || typeof val === 'number' ? val
  : Array.isArray(val) || ArrayBuffer.isView(val) ? (val.length > 64 ? { __opaque: true } : Array.from(val, v => (typeof v === 'number' ? v : v && typeof v === 'object' ? extractUniform(v) : String(v))))
    : typeof val === 'object' ? (val.elements?.length <= 16 ? Array.from(val.elements) : 'r' in val && 'g' in val && 'b' in val ? [Number(val.r), Number(val.g), Number(val.b)] : 'x' in val && 'y' in val ? readVec(val) : val.isTexture ? extractTex(val) : { __opaque: true }) : { __opaque: true });

function extractMaterial(mat) {
  if (!mat || typeof mat !== 'object') return null;
  const out = {
    id: mat.uuid ?? mat.id ?? null,
    procedural: Boolean(mat.procedural || mat.timeDependent || mat.userData?.procedural || mat.userData?.timeDependent),
    customShader: Boolean(mat.isShaderMaterial || mat.isRawShaderMaterial || mat.customShader || mat.type === 'ShaderMaterial' || mat.type === 'RawShaderMaterial'),
    staticAppearance: mat.staticAppearance === true || mat.userData?.staticAppearance === true,
    hasCustomOnBeforeCompile: isCustomFn(mat.onBeforeCompile) || Boolean(mat.hasCustomOnBeforeCompile),
    hasCustomOnBeforeRender: isCustomFn(mat.onBeforeRender) || Boolean(mat.hasCustomOnBeforeRender),
    dynUniformTexture: false,
    scalars: {}, bools: {}, enums: {}, colors: {}, textures: {}, uniforms: null,
  };
  for (const k of MAT_NUMS) if (mat[k] !== undefined) out.scalars[k] = Number(mat[k]);
  for (const k of MAT_BOOLS) if (mat[k] !== undefined) out.bools[k] = Boolean(mat[k]);
  for (const k of MAT_ENUMS) if (mat[k] !== undefined) out.enums[k] = mat[k];
  for (const k of MAT_COLS) if (mat[k] !== undefined) out.colors[k] = readColor(mat[k]);
  if (mat.normalScale !== undefined) out.normalScale = readVec(mat.normalScale);
  for (const s of TEX_SLOTS) if (mat[s]) out.textures[s] = extractTex(mat[s]);
  if (mat.textures && typeof mat.textures === 'object') for (const [k, v] of Object.entries(mat.textures)) if (v) out.textures[k] = extractTex(v);
  if (mat.uniforms && typeof mat.uniforms === 'object') {
    out.uniforms = {};
    for (const [k, e] of Object.entries(mat.uniforms)) {
      const raw = e && typeof e === 'object' && 'value' in e ? e.value : e;
      if (hasDynTexture(raw)) out.dynUniformTexture = true;
      out.uniforms[k] = extractUniform(raw);
    }
  }
  return out;
}

const cloneMat4 = m => (m && (Array.isArray(m) || ArrayBuffer.isView(m)) ? Array.from(m, Number) : m?.elements && (Array.isArray(m.elements) || ArrayBuffer.isView(m.elements)) ? Array.from(m.elements, Number) : null);

function cloneSnapshotValue(v, seen = new WeakSet()) {
  if (v == null || typeof v === 'boolean' || typeof v === 'number' || typeof v === 'string') return v;
  if (typeof v !== 'object') return { __opaque: true };
  if (seen.has(v)) return { __opaque: true };
  if (v.isTexture) return extractTex(v);
  if (ArrayBuffer.isView(v)) return Array.from(v);
  seen.add(v);
  try {
    if (Array.isArray(v)) return v.map(x => cloneSnapshotValue(x, seen));
    const proto = Object.getPrototypeOf(v);
    if (proto !== null && proto !== Object.prototype && (v instanceof Map || v instanceof Set || v instanceof Date || v instanceof RegExp)) {
      return { __opaque: true };
    }
    const out = {};
    for (const k of Object.keys(v)) out[k] = cloneSnapshotValue(v[k], seen);
    return out;
  } finally {
    seen.delete(v);
  }
}

function extractObjectGeometry(obj) {
  const g = obj.geometry;
  if (g && !g.boundingBox && typeof g.computeBoundingBox === 'function') g.computeBoundingBox();
  const box = g?.boundingBox, m = obj.matrixWorld?.elements;
  if (obj.isInstancedMesh || obj.instanceMatrix) {
    const count = obj.count ?? obj.instanceMatrix?.count;
    const imArr = obj.instanceMatrix?.array;
    if (!Number.isInteger(count) || count < 0 || count > MAX_TRACKED_INSTANCES || !imArr || imArr.length < count * 16 || !box || m?.length !== 16) {
      return { points: [], instancedOpaque: true, instanceColor: null };
    }
    const pts = [];
    for (let i = 0; i < count; i++) {
      const wm = mulMat4(m, imArr.subarray(i * 16, i * 16 + 16));
      for (const x of [box.min.x, box.max.x]) for (const y of [box.min.y, box.max.y]) for (const z of [box.min.z, box.max.z]) {
        pts.push([wm[0] * x + wm[4] * y + wm[8] * z + wm[12], wm[1] * x + wm[5] * y + wm[9] * z + wm[13], wm[2] * x + wm[6] * y + wm[10] * z + wm[14]]);
      }
    }
    let instanceColor = null;
    if (obj.instanceColor?.array) {
      if (obj.instanceColor.array.length < count * 3) return { points: [], instancedOpaque: true, instanceColor: null };
      instanceColor = Array.from(obj.instanceColor.array.subarray(0, count * 3), Number);
    }
    return { points: pts, instancedOpaque: false, instanceColor };
  }
  if (box && m?.length === 16) {
    const pts = [];
    for (const x of [box.min.x, box.max.x]) for (const y of [box.min.y, box.max.y]) for (const z of [box.min.z, box.max.z]) {
      pts.push([m[0] * x + m[4] * y + m[8] * z + m[12], m[1] * x + m[5] * y + m[9] * z + m[13], m[2] * x + m[6] * y + m[10] * z + m[14]]);
    }
    return { points: pts, instancedOpaque: false, instanceColor: null };
  }
  const points = m?.length === 16 ? [[m[12], m[13], m[14]]] : obj.position ? [readVec(obj.position)] : [];
  return { points, instancedOpaque: false, instanceColor: null };
}

const normLight = (l, i) => {
  const m = l.matrixWorld?.elements, tm = l.target?.matrixWorld?.elements;
  return {
    id: l.id ?? l.uuid ?? l.name ?? `l${i}`, type: l.type ?? 'Light', visible: l.visible !== false,
    intensity: Number(l.intensity ?? 1), color: readColor(l.color), groundColor: readColor(l.groundColor),
    width: Number(l.width ?? 0), height: Number(l.height ?? 0),
    basis: m && (l.isRectAreaLight || l.type === 'RectAreaLight') ? [m[0], m[1], m[2], m[4], m[5], m[6], m[8], m[9], m[10]] : null,
    distance: Number(l.distance ?? 0), decay: Number(l.decay ?? 0), angle: Number(l.angle ?? 0), penumbra: Number(l.penumbra ?? 0),
    castShadow: Boolean(l.castShadow), position: m ? [m[12], m[13], m[14]] : readVec(l.position), direction: readVec(l.direction), target: tm ? [tm[12], tm[13], tm[14]] : readVec(l.target),
  };
};

/** 将 Three.js `{ scene, camera }` 或结构化快照规范化为统一探针快照。 */
export function extractSceneSnapshot(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (raw.opaque || raw.opaqueDynamic || raw.canInspectAppearance === false || raw.hasDynamicCallbacks) {
    return { opaqueDynamic: true, objects: [], lights: [], environment: null, camera: null };
  }
  const cam = raw.camera;
  const vp = cloneMat4(cam?.viewProj) ?? (cam?.projectionMatrix?.elements && cam?.matrixWorldInverse?.elements ? mulMat4(cam.projectionMatrix.elements, cam.matrixWorldInverse.elements) : null);
  if (raw.scene && typeof raw.scene.traverse === 'function') {
    const { scene } = raw;
    scene.updateMatrixWorld?.(true); cam?.updateMatrixWorld?.(true);
    const vpNow = cam?.projectionMatrix?.elements && cam?.matrixWorldInverse?.elements ? mulMat4(cam.projectionMatrix.elements, cam.matrixWorldInverse.elements) : vp;
    const objects = [], lights = [];
    let idx = 0;
    const walk = (n, pv) => {
      const vis = pv && n.visible !== false;
      if (!vis) return;
      if (n.isLight) lights.push(normLight(n, lights.length));
      else if (n.isMesh || n.isSprite || n.isPoints || n.isLine) {
        const mats = Array.isArray(n.material) ? n.material : n.material ? [n.material] : [];
        const geom = extractObjectGeometry(n);
        objects.push({
          id: n.uuid ?? n.name ?? `o${idx++}`, points: geom.points, materials: mats.map(extractMaterial), geo: extractGeometrySig(n.geometry),
          instanceColor: geom.instanceColor,
          instancedOpaque: geom.instancedOpaque,
          hasCustomOnBeforeRender: isCustomFn(n.onBeforeRender), deforming: Boolean(n.isSkinnedMesh || n.userData?.deforming),
          morphTargetInfluences: Array.isArray(n.morphTargetInfluences) ? n.morphTargetInfluences.slice() : null,
        });
      }
      if (Array.isArray(n.children)) for (const c of n.children) walk(c, vis);
    };
    walk(scene, true);
    const bg = scene.background;
    const environment = {
      background: bg?.isTexture ? extractTex(bg) : readColor(bg), backgroundIntensity: Number(scene.backgroundIntensity ?? 1),
      backgroundBlurriness: Number(scene.backgroundBlurriness ?? 0), environment: scene.environment ? extractTex(scene.environment) : null,
      environmentIntensity: Number(scene.environmentIntensity ?? 1),
      fog: scene.fog ? { type: scene.fog.isFogExp2 ? 'exp2' : 'linear', color: readColor(scene.fog.color), near: Number(scene.fog.near ?? 0), far: Number(scene.fog.far ?? 0), density: Number(scene.fog.density ?? 0) } : null,
    };
    return { opaqueDynamic: false, camera: { viewProj: vpNow }, objects, lights, environment };
  }
  const objects = Array.isArray(raw.objects) ? raw.objects.filter(o => o && o.visible !== false).map((o, i) => {
    const isInst = Boolean(o.isInstancedMesh || o.instanceMatrix);
    const geom = isInst && !Array.isArray(o.screenPoints) ? extractObjectGeometry(o) : null;
    return {
      id: o.id ?? o.uuid ?? o.name ?? `o${i}`,
      points: geom ? geom.points : Array.isArray(o.points) ? o.points.map(readVec) : null,
      screenPoints: Array.isArray(o.screenPoints) ? o.screenPoints.map(readVec) : null, geo: extractGeometrySig(o.geometry),
      materials: (Array.isArray(o.materials) ? o.materials : o.material ? [o.material] : []).map(extractMaterial),
      instanceColor: geom ? geom.instanceColor : null,
      instancedOpaque: Boolean(geom?.instancedOpaque),
      hasCustomOnBeforeRender: Boolean(o.hasCustomOnBeforeRender || isCustomFn(o.onBeforeRender)), deforming: Boolean(o.deforming),
      morphTargetInfluences: Array.isArray(o.morphTargetInfluences) ? o.morphTargetInfluences.slice() : null,
    };
  }) : [];
  const lights = Array.isArray(raw.lights) ? raw.lights.map(normLight) : [];
  return { opaqueDynamic: false, camera: cam ? { viewProj: vp } : null, objects, lights, environment: raw.environment === undefined ? null : cloneSnapshotValue(raw.environment) };
}

function valuesEqual(a, b) {
  if (a === b) return typeof a !== 'number' || Number.isFinite(a);
  if (typeof a === 'number' && typeof b === 'number') return Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= EPS;
  if (a == null || b == null || typeof a !== typeof b) return false;
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((v, i) => valuesEqual(v, b[i]));
  if (typeof a === 'object') {
    if (a.__opaque || b.__opaque) return false;
    const ka = Object.keys(a), kb = Object.keys(b);
    return ka.length === kb.length && ka.every(k => k in b && valuesEqual(a[k], b[k]));
  }
  return false;
}

/** 时间外观跳变守卫（fail-closed）：检测快门区间内材质/光照/贴图/UV/着色器/环境/可见性跳变。 */
export function detectAppearanceJump(snapshots) {
  if (!Array.isArray(snapshots) || snapshots.length < 2) return { jumped: true, guarded: true, reasons: ['fail-closed:insufficient-probes'] };
  if (snapshots.some(s => !s || typeof s !== 'object' || s.opaqueDynamic)) return { jumped: true, guarded: true, reasons: ['fail-closed:opaque-dynamic'] };
  const reasons = [], base = snapshots[0];
  let guarded = false;
  const baseObjs = new Map(base.objects.map(o => [o.id, o]));
  const baseLights = new Map(base.lights.map(l => [l.id, l]));
  for (const s of snapshots) if (isDynEnvTex(s.environment?.background) || isDynEnvTex(s.environment?.environment)) { guarded = true; reasons.push('dynamic-texture:scene-environment'); }
  for (const obj of base.objects) {
    if (geoDirty(obj.geo)) { guarded = true; reasons.push('fail-closed:geometry-dirty'); }
    if (obj.instancedOpaque) { guarded = true; reasons.push('fail-closed:instanced-mesh'); }
    if (obj.hasCustomOnBeforeRender || obj.deforming) { guarded = true; reasons.push('fail-closed:dynamic-object-hook'); }
    for (const mat of obj.materials) {
      if (!mat) continue;
      if (mat.procedural || mat.hasCustomOnBeforeCompile || mat.hasCustomOnBeforeRender) { guarded = true; reasons.push('procedural-material'); }
      if (mat.dynUniformTexture) { guarded = true; reasons.push('dynamic-texture:shader-uniform'); }
      if (mat.customShader) {
        if (!mat.uniforms && !mat.staticAppearance) { guarded = true; reasons.push('fail-closed:custom-shader'); }
        else if (mat.uniforms) for (const [k, v] of Object.entries(mat.uniforms)) {
          if (TIME_UNIFORM_RE.test(k)) { guarded = true; reasons.push(`shader-time-uniform:${k}`); }
          else if (v?.__opaque) { guarded = true; reasons.push(`fail-closed:shader-uniform:${k}`); }
        }
      }
      for (const [slot, tex] of Object.entries(mat.textures)) if (tex?.dynamic || tex?.needsUpdate) { guarded = true; reasons.push(`dynamic-texture:${slot}`); }
    }
  }
  for (let i = 1; i < snapshots.length; i++) {
    const cur = snapshots[i];
    if (!valuesEqual(base.environment, cur.environment)) reasons.push('environment-change');
    if (isTexEnv(base.environment) && (!base.camera?.viewProj || !valuesEqual(base.camera.viewProj, cur.camera?.viewProj))) reasons.push('camera-move-over-texture-background');
    if (base.lights.length !== cur.lights.length || cur.lights.some(l => !valuesEqual(baseLights.get(l.id), l))) reasons.push('light-change');
    if (base.objects.length !== cur.objects.length) { reasons.push('visibility-change'); continue; }
    for (const obj of cur.objects) {
      const bo = baseObjs.get(obj.id);
      if (!bo) { reasons.push('visibility-change'); break; }
      if (obj.instancedOpaque) { guarded = true; reasons.push('fail-closed:instanced-mesh'); }
      if (obj.hasCustomOnBeforeRender || obj.deforming) { guarded = true; reasons.push('fail-closed:dynamic-object-hook'); }
      if (!valuesEqual(bo.morphTargetInfluences, obj.morphTargetInfluences)) reasons.push('morph-change');
      if (!valuesEqual(bo.geo, obj.geo)) reasons.push('geometry-change');
      if (!valuesEqual(bo.instanceColor, obj.instanceColor)) reasons.push('material-property-change');
      if (bo.materials.length !== obj.materials.length) { reasons.push('material-change'); continue; }
      for (let m = 0; m < bo.materials.length; m++) {
        const bm = bo.materials[m], cm = obj.materials[m];
        if (!valuesEqual(bm?.scalars, cm?.scalars) || !valuesEqual(bm?.colors, cm?.colors) || !valuesEqual(bm?.bools, cm?.bools) || !valuesEqual(bm?.enums, cm?.enums) || !valuesEqual(bm?.normalScale, cm?.normalScale)) reasons.push('material-property-change');
        if (!valuesEqual(bm?.textures, cm?.textures)) reasons.push('texture-uv-change');
        if (!valuesEqual(bm?.uniforms, cm?.uniforms)) reasons.push('shader-uniform-change');
      }
    }
  }
  const uniq = [...new Set(reasons)];
  return { jumped: uniq.length > 0, guarded: guarded || uniq.length > 0, reasons: uniq };
}

export function projectWorldPointToScreen(point, vp16, w, h) {
  if (!point || !vp16 || vp16.length !== 16 || !isNum(w) || !isNum(h) || w <= 0 || h <= 0) return { x: NaN, y: NaN, behind: true };
  const x = Array.isArray(point) ? point[0] : point.x, y = Array.isArray(point) ? point[1] : point.y, z = Array.isArray(point) ? point[2] : point.z;
  if (!isNum(x) || !isNum(y) || !isNum(z)) return { x: NaN, y: NaN, behind: true };
  const cx = vp16[0] * x + vp16[4] * y + vp16[8] * z + vp16[12], cy = vp16[1] * x + vp16[5] * y + vp16[9] * z + vp16[13], cw = vp16[3] * x + vp16[7] * y + vp16[11] * z + vp16[15];
  if (!isNum(cx) || !isNum(cy) || !isNum(cw) || cw <= 1e-6) return { x: NaN, y: NaN, behind: true };
  return { x: ((cx / cw) * 0.5 + 0.5) * w, y: (0.5 - (cy / cw) * 0.5) * h, behind: false };
}

export function computeMaxPixelTravel(snapshots, w, h) {
  if (!Array.isArray(snapshots) || snapshots.length < 2 || !isNum(w) || !isNum(h) || w <= 0 || h <= 0) return Infinity;
  const projected = snapshots.map(snap => {
    if (!snap || snap.opaqueDynamic) return null;
    const map = new Map();
    for (const obj of snap.objects) {
      if (Array.isArray(obj.screenPoints)) map.set(obj.id, obj.screenPoints.map(p => (p && isNum(p[0]) && isNum(p[1]) ? { x: p[0], y: p[1], behind: false } : { x: NaN, y: NaN, behind: true })));
      else if (Array.isArray(obj.points) && obj.points.length) {
        if (!snap.camera?.viewProj) return null;
        map.set(obj.id, obj.points.map(p => projectWorldPointToScreen(p, snap.camera.viewProj, w, h)));
      } else map.set(obj.id, []);
    }
    return map;
  });
  if (projected.some(p => p === null)) return Infinity;
  let maxTravel = 0;
  for (const [ia, ib] of snapshots.length >= 3 ? [[0, 1], [1, 2], [0, 2]] : [[0, 1]]) {
    const ma = projected[ia], mb = projected[ib];
    if (ma.size !== mb.size) return Infinity;
    for (const [id, ptsA] of ma) {
      const ptsB = mb.get(id);
      if (!ptsB || ptsA.length !== ptsB.length) return Infinity;
      for (let k = 0; k < ptsA.length; k++) {
        const a = ptsA[k], b = ptsB[k];
        if (a.behind && b.behind) continue;
        if (a.behind !== b.behind || !isNum(a.x) || !isNum(a.y) || !isNum(b.x) || !isNum(b.y)) return Infinity;
        const d = Math.hypot(b.x - a.x, b.y - a.y);
        if (!isNum(d)) return Infinity;
        if (d > maxTravel) maxTravel = d;
      }
    }
  }
  return maxTravel;
}

export function probeShutterTimes(t, shutter, fps, dur) {
  if (!isNum(t) || !isNum(shutter) || !(shutter > 0) || !isNum(fps) || !(fps > 0)) return [t];
  const dt = shutter / fps, maxT = isNum(dur) && dur > 0 ? Math.max(0, dur - 1e-6) : Infinity;
  return PROBE_FRACTIONS.map(f => Math.min(maxT, t + f * dt));
}

export function chooseAdaptiveSampleCount({ samples, maxTravelPx, appearance, staticThresholdPx = DEFAULT_STATIC_THRESHOLD_PX, pxPerSample = DEFAULT_PX_PER_SAMPLE } = {}) {
  const maxSamples = Math.max(1, samples | 0);
  if (maxSamples === 1) return { count: 1, reason: 'single-sample' };
  if (!appearance || appearance.jumped || appearance.guarded) return { count: maxSamples, reason: appearance?.reasons?.[0] ?? 'fail-closed' };
  if (!isNum(maxTravelPx) || maxTravelPx < 0) return { count: maxSamples, reason: 'fail-closed:non-finite-travel' };
  if (maxTravelPx <= staticThresholdPx) return { count: 1, reason: 'static-shortcut' };
  const step = isNum(pxPerSample) && pxPerSample > 0 ? pxPerSample : DEFAULT_PX_PER_SAMPLE;
  const count = Math.max(2, Math.min(maxSamples, Math.ceil(maxTravelPx / step) + 1));
  return { count, reason: count < maxSamples ? 'adaptive-reduced' : 'fast-motion-full' };
}

const buildTimes = (t, count, shutter, fps, dur) => (count <= 1 ? [t] : Array.from({ length: count }, (_, s) => Math.min(isNum(dur) && dur > 0 ? Math.max(0, dur - 1e-6) : Infinity, t + (s / count) * (shutter / fps))));

export async function planAdaptiveExposure({ t, samples = 1, shutter = 0.5, fps = 24, dur = Infinity, w = 0, h = 0, probe = null, lock = null, staticThresholdPx = DEFAULT_STATIC_THRESHOLD_PX, pxPerSample = DEFAULT_PX_PER_SAMPLE } = {}) {
  const maxSamples = Math.max(1, samples | 0);
  if (maxSamples === 1 || !(isNum(shutter) && shutter > 0)) {
    return { times: [t], requestedSamples: maxSamples, actualSamples: 1, maxTravelPx: 0, reason: 'single-sample', appearanceJump: false, appearanceReasons: [], guarded: false };
  }
  const fullTimes = buildTimes(t, maxSamples, shutter, fps, dur);
  if (typeof probe !== 'function') return { times: fullTimes, requestedSamples: maxSamples, actualSamples: maxSamples, maxTravelPx: null, reason: 'fail-closed:no-probe', appearanceJump: false, appearanceReasons: [], guarded: true };
  const snapshots = [];
  try {
    for (const pt of probeShutterTimes(t, shutter, fps, dur)) snapshots.push(extractSceneSnapshot(await probe(pt, lock)));
  } catch {
    return { times: fullTimes, requestedSamples: maxSamples, actualSamples: maxSamples, maxTravelPx: null, reason: 'fail-closed:probe-error', appearanceJump: false, appearanceReasons: ['fail-closed:probe-error'], guarded: true };
  }
  const appearance = detectAppearanceJump(snapshots);
  const maxTravelPx = appearance.jumped ? null : computeMaxPixelTravel(snapshots, w, h);
  const { count, reason } = chooseAdaptiveSampleCount({ samples: maxSamples, maxTravelPx, appearance, staticThresholdPx, pxPerSample });
  return { times: buildTimes(t, count, shutter, fps, dur), requestedSamples: maxSamples, actualSamples: count, maxTravelPx, reason, appearanceJump: appearance.jumped, appearanceReasons: appearance.reasons, guarded: appearance.guarded };
}

export function createAdaptiveShutterStats() {
  const s = { frames: 0, requestedSubframes: 0, actualSubframes: 0, staticShortcuts: 0, adaptiveReduced: 0, fullSamples: 0, guardedFull: 0, savedSubframes: 0 };
  return {
    record(info) {
      if (!info || !Number.isInteger(info.requestedSamples) || !Number.isInteger(info.actualSamples)) return;
      s.frames++; s.requestedSubframes += info.requestedSamples; s.actualSubframes += info.actualSamples;
      s.savedSubframes += Math.max(0, info.requestedSamples - info.actualSamples);
      if (info.actualSamples === 1 && info.requestedSamples > 1) s.staticShortcuts++;
      else if (info.actualSamples < info.requestedSamples) s.adaptiveReduced++;
      else { s.fullSamples++; if (info.guarded || info.appearanceJump) s.guardedFull++; }
    },
    summary() { return s.frames > 0 ? { ...s } : null; },
  };
}
