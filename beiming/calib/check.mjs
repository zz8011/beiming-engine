// 校准场景检查器：查格式、查单位、从规格重算 expected 并比对。只用 Node 标准库。
// 格式说明见同目录 README.md。
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

export const FORMAT = 'calib-scene/0.1';

// 探针表的 12 行，按口径名引用。
export const PROBE_ROWS = [
  '颜色层的线性度', '显示变换', '深度口径', '编号层的边缘', '坐标与相机', '时间键',
  '快门相位', '子帧累积和后期的先后', '显示变换的整形曲线', '可见比例的成本', '确定性', '耗时',
];

// 数值字段必须以下列后缀之一结尾（最长的先匹配）。整数后缀另查整数。
export const UNIT_SUFFIXES = ['MPerFrame', 'RadPerFrame', 'Linear', 'Ratio', 'Frame', 'Index', 'Fps', 'Deg', 'Rad', 'Dir', 'Px', 'M', 'W'];
const INTEGER_SUFFIXES = new Set(['Frame', 'Index', 'Fps']);
const INTEGER_PATHS = new Set(['camera.widthPx', 'camera.heightPx']);
const SCALAR_UNIT_SUFFIXES = new Set(['Frame', 'Index', 'Fps', 'Deg', 'Rad', 'RadPerFrame', 'Ratio', 'W']);
const SCALAR_UNIT_KEYS = new Set(['widthPx', 'heightPx', 'tolerancePx', 'nearM', 'farM', 'radiusM', 'heightM', 'apertureDiameterM', 'focusDistanceM', 'planeDepthM', 'rayDistanceM']);
const isScalarUnitKey = (key, u) => SCALAR_UNIT_SUFFIXES.has(u) || SCALAR_UNIT_KEYS.has(key);

// 前面紧跟 Per 的（如 fooPerFrame）是表里没有的复合单位，不猜，返回 null。
export function unitOf(key) {
  const u = UNIT_SUFFIXES.find(s => key.endsWith(s) && key.length > s.length && /[a-z0-9]/.test(key[key.length - s.length - 1])) ?? null;
  return u && !key.slice(0, -u.length).endsWith('Per') ? u : null;
}

// 容差字段的取值范围：大于 0，不超过上限（README 第 2 节）。
export const TOLERANCE_MAX = { toleranceRatio: 0.1, tolerancePx: 2, minIouRatio: 1 };

// 走遍所有叶子：数组里的数归它所在的字段名管。带单位后缀的字段只能是有限的数，标量字段不能写成数组。
export function checkUnits(node, path = '', key = null, out = []) {
  const u = key && unitOf(key);
  if (typeof node !== 'number' && !(node && typeof node === 'object') && u) {
    out.push(`${path}：${key} 带单位后缀，值必须是数，写的是 ${JSON.stringify(node)}`);
  } else if (typeof node === 'number') {
    if (!u) out.push(`${path}：数值字段「${key}」没带单位后缀`);
    else if ((INTEGER_SUFFIXES.has(u) || INTEGER_PATHS.has(path)) && !Number.isInteger(node)) out.push(`${path}：${key} 必须是整数`);
    if (!Number.isFinite(node)) out.push(`${path}：不是有限数`);
  } else if (Array.isArray(node)) {
    if (u) {
      if (isScalarUnitKey(key, u)) {
        const sample = node.length === 1 && typeof node[0] === 'number' ? node[0] : '单个数字';
        out.push(`${path}：${key} 是标量字段，类型不符（不能写成数组 ${JSON.stringify(node)}），请改为单个数值（例如 ${sample}）`);
        return out;
      }
      if (node.length < 2) {
        out.push(`${path}：${key} 类型不符，不能写成空数组或单元素数组 ${JSON.stringify(node)}；标量请改为单个数值，向量请写成对应维度的数值数组`);
        return out;
      }
      node.forEach((v, i) => {
        if (v && typeof v === 'object') out.push(`${path}[${i}]：${key} 的元素类型不符（不能嵌套数组或对象 ${JSON.stringify(v)}），请改为单个数值`);
        else checkUnits(v, `${path}[${i}]`, key, out);
      });
      return out;
    }
    node.forEach((v, i) => checkUnits(v, `${path}[${i}]`, key, out));
  } else if (node && typeof node === 'object') {
    if (u) {
      out.push(`${path}：${key} 带单位后缀，类型不符（不能写成对象 ${JSON.stringify(node)}），请改为单个数值或数值数组`);
      return out;
    }
    for (const [k, v] of Object.entries(node)) if (k !== 'ext') checkUnits(v, path ? `${path}.${k}` : k, k, out);
  }
  return out;
}

// ---------- 格式 ----------

const TOP = { req: ['format', 'id', 'title', 'probeRows', 'colorSpace', 'frameRange', 'frameRateFps', 'camera', 'backgroundLinear', 'objects', 'expected'], opt: ['ext', 'lights'] };
const CAMERA = { req: ['positionM', 'lookAtM', 'upDir', 'yFovDeg', 'widthPx', 'heightPx', 'nearM', 'farM'], opt: ['shutterAngleDeg', 'shutterOpens', 'apertureDiameterM', 'focusDistanceM'] };
const SHAPES = { box: ['sizeM'], plane: ['sizeM'], sphere: ['radiusM'], cylinder: ['radiusM', 'heightM'] };
const OBJECT_BASE = { req: ['id', 'idIndex', 'shape', 'positionM', 'emissionLinear'], opt: ['rotation', 'motion', 'material'] };
// 受光材质（可选）：写了 material 的物体受 lights 照，不写的是不受光的自发光体
const MATERIAL = ['kind', 'baseColorLinear', 'roughnessRatio', 'metallicRatio'];
const LIGHT = ['id', 'kind', 'positionM', 'colorLinear', 'powerW'];
const MOTIONS = { linear: ['velocityMPerFrame'], spin: ['pivotM', 'axisDir', 'angularVelocityRadPerFrame'] };
const EXPECTED = {
  pixelHits: { req: ['atFrame', 'pixelPx', 'intendedHitIds', 'hits', 'toleranceRatio'] },
  projectPoint: { req: ['objectId', 'atFrame', 'subFrameRatio', 'localPointM', 'pixelPx', 'tolerancePx'], opt: ['sampleAt'] },
  patchColor: { req: ['objectId', 'pixelPx', 'valueLinear', 'toleranceRatio'] },
  projectedBox: { req: ['objectId', 'atFrame', 'boxMinPx', 'boxMaxPx', 'minIouRatio'] },
  projectedWidth: { req: ['objectId', 'atFrame', 'widthPx', 'tolerancePx'] },
};

function fields(obj, req, opt, where, out) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) { out.push(`${where}：必须是对象`); return false; }
  for (const k of req) if (!(k in obj)) out.push(`${where}：缺必填字段 ${k}`);
  for (const k of Object.keys(obj)) if (!req.includes(k) && !opt.includes(k)) out.push(`${where}：未知字段 ${k}`);
  for (const [k, v] of Object.entries(obj)) if (v === null) out.push(`${where}.${k}：不得为 null`);
  return true;
}
const isNum = v => typeof v === 'number' && Number.isFinite(v);
const isVec = (v, n) => Array.isArray(v) && v.length === n && v.every(isNum);

function checkScalar(v, where, out, { integer = false, min, max, minExclusive = false, maxExclusive = false } = {}) {
  if (typeof v !== 'number') {
    const hint = Array.isArray(v)
      ? `请改为单个数值（例如把 ${JSON.stringify(v)} 改写为 ${v.length === 1 && typeof v[0] === 'number' ? v[0] : '单个数字'}）`
      : '请改为单个数值';
    out.push(`${where}：类型不符，必须是单个数值（标量），当前写的是 ${JSON.stringify(v)}；${hint}`);
    return false;
  }
  if (!Number.isFinite(v)) {
    out.push(`${where}：必须是有限数，当前写的是 ${v}；请改为有限数值`);
    return false;
  }
  if (integer && !Number.isInteger(v)) {
    out.push(`${where}：必须是整数，当前写的是 ${v}；请改为整数`);
    return false;
  }
  if (min !== undefined && (minExclusive ? !(v > min) : !(v >= min))) {
    out.push(`${where}：必须${minExclusive ? '大于' : '不小于'} ${min}，当前写的是 ${v}`);
    return false;
  }
  if (max !== undefined && (maxExclusive ? !(v < max) : !(v <= max))) {
    out.push(`${where}：必须${maxExclusive ? '小于' : '不超过'} ${max}，当前写的是 ${v}`);
    return false;
  }
  return true;
}

function checkAxis(v, where, out) {
  if (!isVec(v, 3)) out.push(`${where}：必须是 3 个有限数组成的非零向量，当前写的是 ${JSON.stringify(v)}；请改写为三维方向数组（例如 [0, 1, 0]）`);
  else if (!(Math.hypot(...v) > 1e-9)) out.push(`${where}：旋转轴不能为零向量（长度必须大于 1e-9），当前写的是 ${JSON.stringify(v)}；请改写为非零三维方向向量（例如 [0, 1, 0]）`);
}

export function checkFormat(s) {
  const out = [];
  if (!fields(s, TOP.req, TOP.opt, '顶层', out)) return out;
  if (s.format !== FORMAT) out.push(`format 应为 ${FORMAT}`);
  if ('id' in s && (typeof s.id !== 'string' || !s.id)) out.push('id：类型不符，必须是非空字符串，请改为字符串');
  if ('title' in s && (typeof s.title !== 'string' || !s.title.trim())) out.push('title：类型不符，必须是非空字符串，请改为字符串');
  if (!Array.isArray(s.probeRows) || !s.probeRows.length || s.probeRows.some(r => typeof r !== 'string' || !PROBE_ROWS.includes(r))) out.push('probeRows：必须是探针表口径名的非空数组');
  if (s.colorSpace !== 'scene-linear-rec709') out.push('colorSpace 应为 scene-linear-rec709');
  if ('frameRateFps' in s) checkScalar(s.frameRateFps, 'frameRateFps', out, { integer: true, min: 1 });
  if (fields(s.frameRange, ['startFrame', 'endFrame'], [], 'frameRange', out)) {
    const startOk = 'startFrame' in s.frameRange && checkScalar(s.frameRange.startFrame, 'frameRange.startFrame', out, { integer: true });
    const endOk = 'endFrame' in s.frameRange && checkScalar(s.frameRange.endFrame, 'frameRange.endFrame', out, { integer: true });
    if (startOk && s.frameRange.startFrame !== 0) out.push('frameRange：startFrame 必须是 0（帧号从 0 起）');
    if (startOk && endOk && s.frameRange.endFrame < s.frameRange.startFrame) out.push('frameRange：endFrame 小于 startFrame');
  }
  if (fields(s.camera, CAMERA.req, CAMERA.opt, 'camera', out)) {
    const c = s.camera;
    let camVecOk = true;
    for (const k of ['positionM', 'lookAtM', 'upDir']) {
      if (k in c && !isVec(c[k], 3)) { out.push(`camera.${k}：必须是 3 个数`); camVecOk = false; }
    }
    const fovOk = 'yFovDeg' in c && checkScalar(c.yFovDeg, 'camera.yFovDeg', out, { min: 0, max: 180, minExclusive: true, maxExclusive: true });
    const wOk = 'widthPx' in c && checkScalar(c.widthPx, 'camera.widthPx', out, { integer: true, min: 1 });
    const hOk = 'heightPx' in c && checkScalar(c.heightPx, 'camera.heightPx', out, { integer: true, min: 1 });
    const nearOk = 'nearM' in c && checkScalar(c.nearM, 'camera.nearM', out, { min: 0, minExclusive: true });
    const farOk = 'farM' in c && checkScalar(c.farM, 'camera.farM', out, { min: 0, minExclusive: true });
    if (nearOk && farOk && !(c.farM > c.nearM)) out.push('camera：必须 0 < nearM < farM');
    if ('shutterOpens' in c && c.shutterOpens !== 'frameStart') out.push('camera.shutterOpens 只能是 frameStart');
    if ('shutterAngleDeg' in c) checkScalar(c.shutterAngleDeg, 'camera.shutterAngleDeg', out, { min: 0, max: 360 });
    if (('shutterOpens' in c) !== ('shutterAngleDeg' in c)) out.push('camera：shutterAngleDeg 和 shutterOpens 要么都写要么都不写');
    if ('apertureDiameterM' in c) checkScalar(c.apertureDiameterM, 'camera.apertureDiameterM', out, { min: 0 });
    if ('focusDistanceM' in c) checkScalar(c.focusDistanceM, 'camera.focusDistanceM', out, { min: 0, minExclusive: true });
    if (camVecOk && 'positionM' in c && 'lookAtM' in c && 'upDir' in c && fovOk && wOk && hOk) {
      try { cameraBasis(c); } catch (err) { out.push(`camera：${err.message}`); }
    }
  }
  if ('backgroundLinear' in s && !isVec(s.backgroundLinear, 3)) out.push('backgroundLinear：必须是 3 个数');
  const ids = new Set(), idx = new Set();
  (Array.isArray(s.objects) ? s.objects : []).forEach((o, i) => {
    const w = `objects[${i}]`;
    if (!o || typeof o !== 'object' || Array.isArray(o)) { out.push(`${w}：必须是对象`); return; }
    const shapeReq = typeof o.shape === 'string' && Object.hasOwn(SHAPES, o.shape) ? SHAPES[o.shape] : null;
    if (!shapeReq) { out.push(`${w}.shape：类型或取值不对，只能是 ${Object.keys(SHAPES).join('、')}，请写成对应字符串`); return; }
    fields(o, [...OBJECT_BASE.req, ...shapeReq], OBJECT_BASE.opt, w, out);
    if ('id' in o) {
      if (typeof o.id !== 'string' || !o.id) out.push(`${w}.id：类型不符，必须是非空字符串，请改为字符串`);
      else if (ids.has(o.id)) out.push(`${w}：id 重复 ${o.id}`);
      else ids.add(o.id);
    }
    if ('idIndex' in o && checkScalar(o.idIndex, `${w}.idIndex`, out, { integer: true, min: 1 })) {
      if (idx.has(o.idIndex)) out.push(`${w}：idIndex 必须 ≥1 且不重复（0 留给背景）`);
      else idx.add(o.idIndex);
    }
    if (('positionM' in o && !isVec(o.positionM, 3)) || ('emissionLinear' in o && !isVec(o.emissionLinear, 3))) out.push(`${w}：positionM、emissionLinear 必须是 3 个数`);
    if ('sizeM' in o) {
      const dim = o.shape === 'box' ? 3 : 2;
      if (!isVec(o.sizeM, dim) || o.sizeM.some(x => !(x > 0))) out.push(`${w}：sizeM 必须是 ${dim} 个大于 0 的数`);
    }
    if ('radiusM' in o) checkScalar(o.radiusM, `${w}.radiusM`, out, { min: 0, minExclusive: true });
    if ('heightM' in o) checkScalar(o.heightM, `${w}.heightM`, out, { min: 0, minExclusive: true });
    if ('rotation' in o && o.rotation !== null && fields(o.rotation, ['axisDir', 'angleRad'], [], `${w}.rotation`, out)) {
      if ('axisDir' in o.rotation) checkAxis(o.rotation.axisDir, `${w}.rotation.axisDir`, out);
      if ('angleRad' in o.rotation) checkScalar(o.rotation.angleRad, `${w}.rotation.angleRad`, out);
    }
    if ('material' in o && o.material !== null && fields(o.material, MATERIAL, [], `${w}.material`, out)) {
      const m = o.material;
      if (m.kind !== 'standard') out.push(`${w}.material.kind 只能是 standard`);
      if ('baseColorLinear' in m && !isVec(m.baseColorLinear, 3)) out.push(`${w}.material.baseColorLinear：必须是 3 个数`);
      for (const k of ['roughnessRatio', 'metallicRatio']) if (k in m) checkScalar(m[k], `${w}.material.${k}`, out, { min: 0, max: 1 });
    }
    if ('motion' in o && o.motion !== null) {
      if (typeof o.motion !== 'object' || Array.isArray(o.motion)) {
        out.push(`${w}.motion：必须是对象`);
      } else {
        const mReq = typeof o.motion.kind === 'string' && Object.hasOwn(MOTIONS, o.motion.kind) ? MOTIONS[o.motion.kind] : null;
        if (!mReq) out.push(`${w}.motion.kind：类型或取值不对，只能是 ${Object.keys(MOTIONS).join('、')}，请写成对应字符串`);
        else if (fields(o.motion, ['kind', ...mReq], [], `${w}.motion`, out)) {
          if (o.motion.kind === 'linear' && 'velocityMPerFrame' in o.motion && !isVec(o.motion.velocityMPerFrame, 3)) {
            out.push(`${w}.motion.velocityMPerFrame：必须是 3 个数`);
          }
          if (o.motion.kind === 'spin') {
            if ('pivotM' in o.motion && !isVec(o.motion.pivotM, 3)) out.push(`${w}.motion.pivotM：必须是 3 个数`);
            if ('axisDir' in o.motion) checkAxis(o.motion.axisDir, `${w}.motion.axisDir`, out);
            if ('angularVelocityRadPerFrame' in o.motion) checkScalar(o.motion.angularVelocityRadPerFrame, `${w}.motion.angularVelocityRadPerFrame`, out);
          }
        }
      }
    }
  });
  if (!Array.isArray(s.objects) || !s.objects.length) out.push('objects：必须是非空数组');
  if ('lights' in s && !Array.isArray(s.lights)) out.push('lights：必须是数组');
  const lightIds = new Set();
  (Array.isArray(s.lights) ? s.lights : []).forEach((l, i) => {
    const w = `lights[${i}]`;
    if (!fields(l, LIGHT, [], w, out)) return;
    if (l.kind !== 'point') out.push(`${w}.kind 只能是 point`);
    if (typeof l.id !== 'string' || !l.id || ids.has(l.id) || lightIds.has(l.id)) out.push(`${w}：id 必须是名字，不和物体、别的灯重复`);
    lightIds.add(l.id);
    if (('positionM' in l && !isVec(l.positionM, 3)) || ('colorLinear' in l && (!isVec(l.colorLinear, 3) || l.colorLinear.some(x => x < 0)))) out.push(`${w}：positionM、colorLinear 必须是 3 个数，颜色不为负`);
    if ('powerW' in l) checkScalar(l.powerW, `${w}.powerW`, out, { min: 0, minExclusive: true });
  });
  if (!Array.isArray(s.expected) || !s.expected.length) out.push('expected：必须是非空数组');
  (Array.isArray(s.expected) ? s.expected : []).forEach((e, i) => {
    const w = `expected[${i}]`;
    if (!e || typeof e !== 'object' || Array.isArray(e)) { out.push(`${w}：必须是对象`); return; }
    const spec = typeof e.kind === 'string' && Object.hasOwn(EXPECTED, e.kind) ? EXPECTED[e.kind] : null;
    if (!spec) { out.push(`${w}.kind：类型或取值不对，只能是 ${Object.keys(EXPECTED).join('、')}，请写成对应字符串`); return; }
    fields(e, ['kind', 'source', ...spec.req], spec.opt ?? [], w, out);
    if ('source' in e && (typeof e.source !== 'string' || !e.source.trim())) out.push(`${w}：source 必须写算式出处`);
    if ('objectId' in e && (typeof e.objectId !== 'string' || !ids.has(e.objectId))) out.push(`${w}：objectId ${JSON.stringify(e.objectId)} 不存在`);
    if ('atFrame' in e && checkScalar(e.atFrame, `${w}.atFrame`, out, { integer: true })) {
      if (isNum(s.frameRange?.startFrame) && isNum(s.frameRange?.endFrame) && (e.atFrame < s.frameRange.startFrame || e.atFrame > s.frameRange.endFrame)) {
        out.push(`${w}：atFrame 不在 frameRange 里`);
      }
    }
    if ('subFrameRatio' in e) checkScalar(e.subFrameRatio, `${w}.subFrameRatio`, out, { min: 0, max: 1, maxExclusive: true });
    if ('pixelPx' in e && !isVec(e.pixelPx, 2)) out.push(`${w}：pixelPx 必须恰好是 2 个数`);
    if ('localPointM' in e && !isVec(e.localPointM, 3)) out.push(`${w}.localPointM：必须是 3 个数`);
    if ('valueLinear' in e && !isVec(e.valueLinear, 3)) out.push(`${w}.valueLinear：必须是 3 个数`);
    if ('boxMinPx' in e && !isVec(e.boxMinPx, 2)) out.push(`${w}.boxMinPx：必须是 2 个数`);
    if ('boxMaxPx' in e && !isVec(e.boxMaxPx, 2)) out.push(`${w}.boxMaxPx：必须是 2 个数`);
    if ('widthPx' in e) checkScalar(e.widthPx, `${w}.widthPx`, out, { min: 0 });
    if ('sampleAt' in e && e.sampleAt !== 'shutterMid') out.push(`${w}：sampleAt 只能是 shutterMid`);
    if ('intendedHitIds' in e && (!Array.isArray(e.intendedHitIds) || e.intendedHitIds.some(id => typeof id !== 'string' || !ids.has(id)))) out.push(`${w}：intendedHitIds 必须是物体名数组`);
    if ('hits' in e) {
      if (!Array.isArray(e.hits)) out.push(`${w}.hits：必须是数组`);
      else e.hits.forEach((h, j) => {
        const hw = `${w}.hits[${j}]`;
        if (!fields(h, ['objectId', 'planeDepthM', 'rayDistanceM'], [], hw, out)) return;
        if ('objectId' in h && (typeof h.objectId !== 'string' || !ids.has(h.objectId))) out.push(`${hw}.objectId：${JSON.stringify(h.objectId)} 不存在`);
        if ('planeDepthM' in h) checkScalar(h.planeDepthM, `${hw}.planeDepthM`, out, { min: 0, minExclusive: true });
        if ('rayDistanceM' in h) checkScalar(h.rayDistanceM, `${hw}.rayDistanceM`, out, { min: 0, minExclusive: true });
      });
    }
    for (const [k, max] of Object.entries(TOLERANCE_MAX)) if (k in e) checkScalar(e[k], `${w}.${k}`, out, { min: 0, max, minExclusive: true });
  });
  return out;
}

// ---------- 几何 ----------

const sub = (a, b) => a.map((x, i) => x - b[i]);
const add = (a, b) => a.map((x, i) => x + b[i]);
const mul = (a, k) => a.map(x => x * k);
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const norm = a => mul(a, 1 / Math.hypot(...a));
const matVec = (m, v) => m.map(r => dot(r, v));
const matT = m => [0, 1, 2].map(j => m.map(r => r[j]));
const matMul = (a, b) => a.map(r => [0, 1, 2].map(j => r[0] * b[0][j] + r[1] * b[1][j] + r[2] * b[2][j]));
const I3 = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];

// 罗德里格斯公式；右手定则，正角度绕轴逆时针（从轴尖往回看）。零向量轴报参数错误，不算成 NaN。
export function axisAngle(axis, angle) {
  if (!isVec(axis, 3)) throw new RangeError(`旋转轴必须是 3 个有限数组成的非零向量，当前为 ${JSON.stringify(axis)}；请改写为三维方向数组（例如 [0, 1, 0]）`);
  if (!(Math.hypot(...axis) > 1e-9)) throw new RangeError(`旋转轴不能为零向量（长度必须大于 1e-9），当前为 ${JSON.stringify(axis)}；请改写为非零三维方向向量（例如 [0, 1, 0]）`);
  if (!isNum(angle)) throw new RangeError(`旋转角必须是单个有限数（弧度），当前为 ${JSON.stringify(angle)}；请改为单个数值`);
  const [x, y, z] = norm(axis), c = Math.cos(angle), s = Math.sin(angle), t = 1 - c;
  return [[t * x * x + c, t * x * y - s * z, t * x * z + s * y], [t * x * y + s * z, t * y * y + c, t * y * z - s * x], [t * x * z - s * y, t * y * z + s * x, t * z * z + c]];
}

// 物体在时刻 t（帧 + 子帧）的世界变换：p_world = R · p_local + T。
export function objectTransform(o, t) {
  if (!isNum(t)) throw new RangeError(`时刻 t 必须是单个有限数，当前为 ${JSON.stringify(t)}；请改为单个数值`);
  const rs = o.rotation ? axisAngle(o.rotation.axisDir, o.rotation.angleRad) : I3;
  const m = o.motion;
  if (m?.kind === 'spin') {
    if (!isNum(m.angularVelocityRadPerFrame)) throw new RangeError(`angularVelocityRadPerFrame 类型不符，必须是单个有限数，当前为 ${JSON.stringify(m.angularVelocityRadPerFrame)}；请改为单个数值`);
    const rm = axisAngle(m.axisDir, m.angularVelocityRadPerFrame * t);
    return { R: matMul(rm, rs), T: add(matVec(rm, sub(o.positionM, m.pivotM)), m.pivotM) };
  }
  if (m?.kind === 'linear') return { R: rs, T: add(o.positionM, mul(m.velocityMPerFrame, t)) };
  return { R: rs, T: o.positionM };
}
const toWorld = (o, t, p) => { const { R, T } = objectTransform(o, t); return add(matVec(R, p), T); };

// 建不出基（前向长度为零、up 为零或与前向平行）或视场角不在 (0, 180) 时抛错。
export function cameraBasis(c) {
  const d = sub(c.lookAtM, c.positionM), u = c.upDir;
  if (!(Math.hypot(...d) > 1e-9)) throw new Error('lookAtM 与 positionM 重合，前向长度为零');
  if (!(Math.hypot(...u) > 1e-9)) throw new Error('upDir 长度为零');
  const fwd = norm(d), side = cross(fwd, norm(u));
  if (!(Math.hypot(...side) > 1e-9)) throw new Error('upDir 与前向平行，建不出基');
  if (!isNum(c.yFovDeg)) throw new Error(`yFovDeg 类型不符，必须是单个有限数，写的是 ${JSON.stringify(c.yFovDeg)}；请改为单个数值`);
  if (!(c.yFovDeg > 0 && c.yFovDeg < 180)) throw new Error(`yFovDeg 必须在 (0, 180) 开区间，写的是 ${c.yFovDeg}`);
  if (!isNum(c.heightPx) || !(c.heightPx > 0)) throw new Error(`heightPx 类型不符，必须是大于 0 的单个有限数，写的是 ${JSON.stringify(c.heightPx)}；请改为单个正整数`);
  const right = norm(side), up = cross(right, fwd);
  const f = (c.heightPx / 2) / Math.tan((c.yFovDeg * Math.PI / 180) / 2);
  return { fwd, right, up, f };
}

// 针孔投影。像素坐标原点在图像左上角，u 向右、v 向下，像素 (i,j) 的中心是 (i+0.5, j+0.5)。
// 点必须位于相机前方（沿前方向深度 > 0），否则抛 RangeError。
export function project(c, p) {
  const { fwd, right, up, f } = cameraBasis(c);
  const d = sub(p, c.positionM), depth = dot(d, fwd);
  if (!(depth > 0)) throw new RangeError(`投影点位于相机平面或相机背后（深度 ${depth} 米，必须大于 0）`);
  return [c.widthPx / 2 + f * dot(d, right) / depth, c.heightPx / 2 - f * dot(d, up) / depth];
}

// 局部空间里射线 o + s·d 与形体的第一个交点参数 s（> 0），没有返回 null。
function hitLocal(o, ro, rd) {
  const EPS = 1e-12;
  const firstPositive = list => { const v = list.filter(s => s > EPS).sort((a, b) => a - b); return v.length ? v[0] : null; };
  if (o.shape === 'plane') {
    if (Math.abs(rd[2]) < EPS) return null;
    const s = -ro[2] / rd[2], x = ro[0] + s * rd[0], y = ro[1] + s * rd[1];
    return s > EPS && Math.abs(x) <= o.sizeM[0] / 2 && Math.abs(y) <= o.sizeM[1] / 2 ? s : null;
  }
  if (o.shape === 'box') {
    let lo = -Infinity, hi = Infinity;
    for (let i = 0; i < 3; i++) {
      const h = o.sizeM[i] / 2;
      if (Math.abs(rd[i]) < EPS) { if (Math.abs(ro[i]) > h) return null; continue; }
      const a = (-h - ro[i]) / rd[i], b = (h - ro[i]) / rd[i];
      lo = Math.max(lo, Math.min(a, b)); hi = Math.min(hi, Math.max(a, b));
    }
    return lo <= hi ? firstPositive([lo, hi]) : null;
  }
  if (o.shape === 'sphere') {
    const b = dot(ro, rd), a = dot(rd, rd), cc = dot(ro, ro) - o.radiusM ** 2, disc = b * b - a * cc;
    return disc < 0 ? null : firstPositive([(-b - Math.sqrt(disc)) / a, (-b + Math.sqrt(disc)) / a]);
  }
  if (o.shape === 'cylinder') { // 轴沿局部 Y，中心在原点
    const r = o.radiusM, h = o.heightM / 2, cand = [];
    const a = rd[0] ** 2 + rd[2] ** 2, b = ro[0] * rd[0] + ro[2] * rd[2], cc = ro[0] ** 2 + ro[2] ** 2 - r * r;
    if (a > EPS) {
      const disc = b * b - a * cc;
      if (disc >= 0) for (const s of [(-b - Math.sqrt(disc)) / a, (-b + Math.sqrt(disc)) / a]) if (Math.abs(ro[1] + s * rd[1]) <= h) cand.push(s);
    }
    if (Math.abs(rd[1]) > EPS) for (const y of [-h, h]) {
      const s = (y - ro[1]) / rd[1];
      if ((ro[0] + s * rd[0]) ** 2 + (ro[2] + s * rd[2]) ** 2 <= r * r) cand.push(s);
    }
    return firstPositive(cand);
  }
  throw new Error(`未知形体 ${o.shape}`);
}

// 穿过像素的射线依次打到哪些物体（每个物体只记第一个交点），由近到远。
export function raycast(scene, pixel, t) {
  const c = scene.camera, { fwd, right, up, f } = cameraBasis(c);
  const d = add(add(mul(right, (pixel[0] - c.widthPx / 2) / f), mul(up, -(pixel[1] - c.heightPx / 2) / f)), fwd); // 前向分量为 1
  const len = Math.hypot(...d);
  const hits = [];
  for (const o of scene.objects) {
    const { R, T } = objectTransform(o, t), Rt = matT(R);
    const s = hitLocal(o, matVec(Rt, sub(c.positionM, T)), matVec(Rt, d));
    if (s !== null) hits.push({ objectId: o.id, planeDepthM: s, rayDistanceM: s * len });
  }
  return hits.sort((a, b) => a.planeDepthM - b.planeDepthM);
}

function corners(o) {
  const [x, y, z = 0] = o.sizeM.map(v => v / 2), out = [];
  for (const sx of [-1, 1]) for (const sy of [-1, 1]) for (const sz of (o.shape === 'box' ? [-1, 1] : [0])) out.push([sx * x, sy * y, sz * z]);
  return out;
}

// 物体在相机前方向上的深度范围（第 t 帧），用来查裁剪面。
function depthRange(s, o, t) {
  const c = s.camera, { fwd } = cameraBasis(c), { R, T } = objectTransform(o, t);
  const dc = dot(sub(T, c.positionM), fwd);
  if (o.shape === 'sphere') return [dc - o.radiusM, dc + o.radiusM];
  if (o.shape === 'cylinder') {
    const a = Math.abs(dot(matVec(R, [0, 1, 0]), fwd)), e = a * o.heightM / 2 + o.radiusM * Math.sqrt(Math.max(0, 1 - a * a));
    return [dc - e, dc + e];
  }
  const ds = corners(o).map(p => dot(sub(add(matVec(R, p), T), c.positionM), fwd));
  return [Math.min(...ds), Math.max(...ds)];
}

// 物体在 frameRange 的任一整数帧上全部或部分落在 [nearM, farM] 之外就报。
export function checkClip(s) {
  const out = [], { nearM, farM } = s.camera;
  for (const o of s.objects) for (let t = s.frameRange.startFrame; t <= s.frameRange.endFrame; t++) {
    const [lo, hi] = depthRange(s, o, t);
    if (lo < nearM || hi > farM) { out.push(`${o.id}：第 ${t} 帧深度 ${r6(lo)} 到 ${r6(hi)} 米，超出裁剪面 [${nearM}, ${farM}]`); break; }
  }
  return out;
}

// ---------- 重算 expected ----------

const r6 = x => Math.round(x * 1e6) / 1e6;
const byId = (s, id) => s.objects.find(o => o.id === id);

// 返回这一条标准答案应有的「答案字段」。输入字段（帧、像素、物体等）原样取自条目。
export function computeExpected(s, e) {
  const o = e.objectId ? byId(s, e.objectId) : null;
  try {
    switch (e.kind) {
      case 'pixelHits': {
        const hits = raycast(s, e.pixelPx, e.atFrame);
        const got = hits.map(h => h.objectId);
        if (JSON.stringify(got) !== JSON.stringify(e.intendedHitIds)) return { error: `像素 ${e.pixelPx} 重算打到 [${got.join('、') || '背景'}]，意图是 [${e.intendedHitIds.join('、') || '背景'}]` };
        return { hits: hits.map(h => ({ objectId: h.objectId, planeDepthM: r6(h.planeDepthM), rayDistanceM: r6(h.rayDistanceM) })) };
      }
      case 'projectPoint': {
        // sampleAt = shutterMid：子帧由快门算，快门从帧起点打开、开 shutterAngleDeg / 360 帧，中点在一半处。
        if (e.sampleAt === 'shutterMid' && !('shutterAngleDeg' in s.camera)) return { error: 'sampleAt 是 shutterMid，但相机没写快门' };
        const subFrame = e.sampleAt === 'shutterMid' ? s.camera.shutterAngleDeg / 360 / 2 : e.subFrameRatio;
        const px = { pixelPx: project(s.camera, toWorld(o, e.atFrame + subFrame, e.localPointM)).map(r6) };
        return e.sampleAt === 'shutterMid' ? { subFrameRatio: r6(subFrame), ...px } : px;
      }
      case 'patchColor': {
        // 中心像素由色块位置投影出来（startFrame 时刻），再确认它最先打到这块面片。
        const pixelPx = project(s.camera, toWorld(o, s.frameRange.startFrame, [0, 0, 0])).map(r6);
        const first = raycast(s, pixelPx, s.frameRange.startFrame)[0];
        if (first?.objectId !== e.objectId) return { error: `像素 ${pixelPx} 最先打到的是 ${first?.objectId ?? '背景'}，不是 ${e.objectId}` };
        if (o.material) return { error: `${e.objectId} 是受光物体，读回多少要看灯和渲染器，规格不给答案；patchColor 只能指自发光物体` };
        return { pixelPx, valueLinear: o.emissionLinear };
      }
      case 'projectedBox': {
        if (!['box', 'plane'].includes(o.shape)) return { error: 'projectedBox 只支持 box、plane' };
        const px = corners(o).map(p => project(s.camera, toWorld(o, e.atFrame, p)));
        return { boxMinPx: [0, 1].map(i => r6(Math.min(...px.map(p => p[i])))), boxMaxPx: [0, 1].map(i => r6(Math.max(...px.map(p => p[i])))) };
      }
      case 'projectedWidth': {
        if (o.shape !== 'cylinder') return { error: 'projectedWidth 只支持 cylinder' };
        const ctr = toWorld(o, e.atFrame, [0, 0, 0]), { right } = cameraBasis(s.camera);
        const a = project(s.camera, add(ctr, mul(right, o.radiusM))), b = project(s.camera, sub(ctr, mul(right, o.radiusM)));
        return { widthPx: r6(Math.abs(a[0] - b[0])) };
      }
    }
  } catch (err) {
    if (err instanceof RangeError) return { error: err.message };
    throw err;
  }
  return { error: `未知 kind ${e.kind}` };
}

// 两个答案逐项比：字符串要相等，数要在 1e-5（大于 1 时按相对）以内；任一边不是有限数就报。
function diff(want, got, path, out) {
  if (typeof want === 'number') {
    if (!Number.isFinite(want) || !Number.isFinite(got)) out.push(`${path}：写的是 ${got}，重算是 ${want}，不是有限数`);
    else if (Math.abs(want - got) > 1e-5 * Math.max(1, Math.abs(want))) out.push(`${path}：写的是 ${got}，重算是 ${want}`);
  } else if (Array.isArray(want)) {
    if (!Array.isArray(got) || got.length !== want.length) out.push(`${path}：写了 ${Array.isArray(got) ? got.length : 0} 项，重算是 ${want.length} 项 ${JSON.stringify(want)}`);
    else want.forEach((w, i) => diff(w, got[i], `${path}[${i}]`, out));
  } else if (want && typeof want === 'object') {
    for (const k of Object.keys(want)) diff(want[k], got?.[k], `${path}.${k}`, out);
  } else if (want !== got) out.push(`${path}：写的是 ${JSON.stringify(got)}，重算是 ${JSON.stringify(want)}`);
}

export function checkExpected(s) {
  const out = [];
  s.expected.forEach((e, i) => {
    const want = computeExpected(s, e);
    if (want.error) out.push(`expected[${i}]：${want.error}`);
    else diff(want, e, `expected[${i}]`, out);
  });
  return out;
}

// 一个场景的全部问题；格式不过就不往下重算。
export function checkScene(s, dirName) {
  const out = checkFormat(s);
  if (s?.id !== dirName) out.push(`id「${s?.id}」和目录名「${dirName}」不一致`);
  out.push(...checkUnits(s));
  if (!out.length) out.push(...checkClip(s), ...checkExpected(s));
  return out;
}

export const CALIB_DIR = dirname(fileURLToPath(import.meta.url));

// 默认只列六个 probe-* 探针场景；all 时列目录下带 scene.json 的全部场景（再加四个带版本的公开场景），都按名字排。
export function loadScenes(dir = CALIB_DIR, { all = false } = {}) {
  return readdirSync(dir).filter(n => (all ? existsSync(join(dir, n, 'scene.json')) : n.startsWith('probe-') && statSync(join(dir, n)).isDirectory())).sort()
    .map(name => ({ name, scene: JSON.parse(readFileSync(join(dir, name, 'scene.json'), 'utf8')) }));
}

// argv[1] 可能带符号链接（macOS 的 /tmp、/var），import.meta.url 是解开之后的：不解开就比，直接运行会什么都不查、退出 0
const entry = process.argv[1];
if (entry && existsSync(entry) && fileURLToPath(import.meta.url) === realpathSync(entry)) {
  const scenes = loadScenes(CALIB_DIR, { all: true });
  let bad = 0;
  for (const { name, scene } of scenes) {
    const problems = checkScene(scene, name);
    if (problems.length) { bad++; console.log(`${name}：有问题 ${problems.length} 处`); for (const p of problems) console.log(`  - ${p}`); }
    else console.log(`${name}：通过，核对标准答案 ${scene.expected.length} 个`);
  }
  console.log(`${scenes.length} 个场景，${bad} 个有问题`);
  process.exitCode = bad || scenes.length !== 10 ? 1 : 0; // 6 个探针场景加 4 个公开场景，少一个也不算过
}
