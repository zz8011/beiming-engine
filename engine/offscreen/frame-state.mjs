// 北冥引擎 · 离屏出片 · 跨后端最小帧状态采样器（frame-state/0.1）。
// 契约出处：docs/r3d/integration.md「单帧流程建议」与 docs/routes/work-breakdown.md 的 T03/T04。
// 这里只做纯函数：整数帧 → 镜头（半开区间 [startFrame, endFrame)）→ FrameContext → FrameState → 规范 JSON + SHA-256。
// 不读系统时钟、不用随机数、不引入任何 npm 依赖；动作与相机求值由调用方的 sampler 提供，
// 后端适配（Three / 离屏 WebGPU）只读 FrameState 并把尺度换算留在适配器层，不回写上游状态。
import { createHash } from 'node:crypto';

export const FRAME_STATE_FORMAT = 'frame-state/0.1';

const POLLUTION_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const CLEAN_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const DECLARED_BACKENDS = new Set(['three', 'offscreen-webgpu']);
const SLOT_KEYS = ['world', 'look', 'overlay'];

function fail(message, Ctor = TypeError) {
  throw new Ctor(`frame-state: ${message}`);
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function assertPlainObject(value, path) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) fail(`${path} 必须是对象`);
  if (!isPlainObject(value)) fail(`${path} 必须是纯对象`);
  if (Object.getOwnPropertySymbols(value).length > 0) fail(`${path} 不能带符号键`);
  return value;
}

function assertFinite(value, path) {
  if (typeof value !== 'number' || !Number.isFinite(value)) fail(`${path} 必须是有限数`);
  return value + 0; // -0 归一化为 0
}

function assertInt(value, path) {
  if (!Number.isSafeInteger(value)) fail(`${path} 必须是安全整数`, RangeError);
  return value + 0;
}

function assertString(value, path) {
  if (typeof value !== 'string' || value.length === 0) fail(`${path} 必须是非空字符串`);
  return value;
}

function assertId(value, path) {
  if (typeof value !== 'string' || !CLEAN_ID.test(value)) fail(`${path} 必须是非空 clean ID`);
  return value;
}

function assertVec(value, length, path) {
  if (!Array.isArray(value) || value.length !== length) fail(`${path} 必须是长度 ${length} 的数组`);
  const out = new Array(length);
  for (let i = 0; i < length; i += 1) {
    if (!(i in value)) fail(`${path}[${i}] 不能是稀疏数组空洞`);
    out[i] = assertFinite(value[i], `${path}[${i}]`);
  }
  return out;
}

function assertQuat(value, path) {
  const q = assertVec(value, 4, path);
  const norm = Math.hypot(q[0], q[1], q[2], q[3]);
  if (!(Math.abs(norm - 1) <= 1e-6)) fail(`${path} 必须是单位四元数（xyzw），模长 ${norm}`, RangeError);
  return q;
}

function assertScale(value, path) {
  if (typeof value !== 'number' || !Number.isFinite(value) || !(value > 0)) fail(`${path} 必须是正有限数`, RangeError);
  return value + 0;
}

function canonicalValue(value, path, seen = new WeakSet()) {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return value;
  if (typeof value === 'number') return assertFinite(value, path);
  if (typeof value !== 'object') fail(`${path} 是不支持的类型 ${typeof value}`);
  if (seen.has(value)) fail(`${path} 存在循环引用`);
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      const out = new Array(value.length);
      for (let i = 0; i < value.length; i += 1) {
        if (!(i in value)) fail(`${path}[${i}] 不能是稀疏数组空洞`);
        out[i] = canonicalValue(value[i], `${path}[${i}]`, seen);
      }
      return out;
    }
    const source = assertPlainObject(value, path);
    const out = {};
    for (const key of Object.keys(source).sort()) {
      if (POLLUTION_KEYS.has(key)) fail(`${path}.${key} 是原型污染键`);
      out[key] = canonicalValue(source[key], `${path}.${key}`, seen);
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

function deepFreeze(value) {
  if (value && typeof value === 'object') {
    Object.freeze(value);
    for (const key of Object.keys(value)) deepFreeze(value[key]);
  }
  return value;
}

// ───────────────────────── 时间轴与 FrameContext ─────────────────────────

export function createTimeline(shots, options = {}) {
  if (!Array.isArray(shots) || shots.length === 0) fail('镜头列表必须是非空数组');
  const { fps, step = 1, allowGaps = false, totalFrames } = options;
  const fpsValue = assertScale(fps, 'fps');
  if (!Number.isSafeInteger(step) || step < 1) fail('step 必须是正整数', RangeError);
  const ids = new Set();
  let prevEnd = null;
  const list = new Array(shots.length);
  for (let i = 0; i < shots.length; i += 1) {
    const path = `shots[${i}]`;
    if (!(i in shots)) fail(`${path} 不能是稀疏数组空洞`);
    const shot = assertPlainObject(shots[i], path);
    const id = assertId(shot.id, `${path}.id`);
    if (ids.has(id)) fail(`${path}.id 重复：${id}`);
    ids.add(id);
    const startFrame = assertInt(shot.startFrame, `${path}.startFrame`);
    const endFrame = assertInt(shot.endFrame, `${path}.endFrame`);
    if (!(startFrame >= 0 && startFrame < endFrame)) {
      fail(`${path} 的半开区间 [${startFrame}, ${endFrame}) 非法`, RangeError);
    }
    if (prevEnd !== null) {
      if (startFrame < prevEnd) fail(`${path} 与前一镜头重叠或乱序`, RangeError);
      if (!allowGaps && startFrame !== prevEnd) fail(`${path} 与前一镜头之间有空洞`, RangeError);
    }
    prevEnd = endFrame;
    list[i] = Object.freeze({ id, startFrame, endFrame });
  }
  if (!allowGaps && list[0].startFrame !== 0) fail('首个镜头必须从第 0 帧开始', RangeError);
  let total = prevEnd;
  if (totalFrames !== undefined) {
    total = assertInt(totalFrames, 'totalFrames');
    if (total < 1) fail('totalFrames 必须是正安全整数', RangeError);
    if (allowGaps && total < prevEnd) fail('totalFrames 不能小于最后一个镜头的 endFrame', RangeError);
    if (!allowGaps && total !== prevEnd) fail(`totalFrames (${total}) 必须等于末镜头 endFrame (${prevEnd})`, RangeError);
  }
  return Object.freeze({
    format: FRAME_STATE_FORMAT,
    fps: fpsValue,
    step: step + 0,
    allowGaps: Boolean(allowGaps),
    totalFrames: total,
    shots: Object.freeze(list),
  });
}

export function selectShotAtFrame(timeline, globalFrame) {
  if (!timeline || !Array.isArray(timeline.shots)) fail('timeline 非法');
  const frame = assertInt(globalFrame, 'globalFrame');
  if (frame < 0 || frame >= timeline.totalFrames) {
    fail(`globalFrame ${frame} 越界 [0, ${timeline.totalFrames})`, RangeError);
  }
  const index = timeline.shots.findIndex(s => s.startFrame <= frame && frame < s.endFrame);
  if (index < 0) fail(`globalFrame ${frame} 落在镜头空洞里`, RangeError);
  return { shot: timeline.shots[index], index };
}

export function resolveFrameContext(timeline, globalFrame) {
  const frame = assertInt(globalFrame, 'globalFrame');
  const { shot, index } = selectShotAtFrame(timeline, frame);
  const step = timeline.step ?? 1;
  const localFrame = frame - shot.startFrame;
  return Object.freeze({
    globalFrame: frame,
    shotId: shot.id,
    shotIndex: index,
    localFrame,
    shotFrames: shot.endFrame - shot.startFrame,
    fps: timeline.fps,
    globalTimeSec: frame / timeline.fps,
    localTimeSec: localFrame / timeline.fps,
    steppedFrame: Math.floor(localFrame / step) * step,
  });
}

// ───────────────────────── FrameState 采样与规范化 ─────────────────────────

function sortById(list, path) {
  if (!Array.isArray(list)) fail(`${path} 必须是数组`);
  const ids = new Set();
  const dense = new Array(list.length);
  for (let i = 0; i < list.length; i += 1) {
    if (!(i in list)) fail(`${path}[${i}] 不能是稀疏数组空洞`);
    const item = assertPlainObject(list[i], `${path}[${i}]`);
    const id = assertId(item.id, `${path}[${i}].id`);
    if (ids.has(id)) fail(`${path} 里 id 重复：${id}`);
    ids.add(id);
    dense[i] = item;
  }
  return dense.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

function normalizeCamera(camera) {
  const source = assertPlainObject(camera, 'camera');
  const fovDeg = assertFinite(source.fovDeg, 'camera.fovDeg');
  if (!(fovDeg > 0 && fovDeg < 180)) fail('camera.fovDeg 必须满足 0 < fovDeg < 180', RangeError);
  const near = assertFinite(source.near, 'camera.near');
  const far = assertFinite(source.far, 'camera.far');
  if (!(near > 0 && near < far)) fail('camera 必须满足 0 < near < far', RangeError);
  return {
    position: assertVec(source.position, 3, 'camera.position'),
    rotationQuat: assertQuat(source.rotationQuat, 'camera.rotationQuat'),
    fovDeg,
    near,
    far,
  };
}

function normalizeActor(actor, strictScale = false) {
  const source = assertPlainObject(actor, 'actor');
  const scale = !strictScale && typeof source.scale === 'number'
    ? Array(3).fill(assertFinite(source.scale, 'actor.scale'))
    : assertVec(source.scale, 3, 'actor.scale');
  return {
    id: assertId(source.id, 'actor.id'),
    position: assertVec(source.position, 3, 'actor.position'),
    rotationQuat: assertQuat(source.rotationQuat, 'actor.rotationQuat'),
    scale,
    posePhase: assertFinite(source.posePhase, 'actor.posePhase'),
  };
}

function normalizeLight(light) {
  const source = assertPlainObject(light, 'light');
  const out = {
    id: assertId(source.id, 'light.id'),
    intensity: assertFinite(source.intensity, 'light.intensity'),
  };
  if (source.type !== undefined) out.type = assertString(source.type, 'light.type');
  if (source.position !== undefined) out.position = assertVec(source.position, 3, 'light.position');
  if (source.rotationQuat !== undefined) out.rotationQuat = assertQuat(source.rotationQuat, 'light.rotationQuat');
  if (source.color !== undefined) out.color = assertVec(source.color, 3, 'light.color');
  return out;
}

export function sampleFrameState({ timeline, frame, sampler }) {
  if (typeof sampler !== 'function') fail('sampler 必须是函数');
  const clock = resolveFrameContext(timeline, frame);
  const source = assertPlainObject(sampler(clock), 'sampler 返回值');
  const slot = key => canonicalValue(assertPlainObject(source[key] === undefined ? {} : source[key], key), key);
  const state = {
    format: FRAME_STATE_FORMAT,
    frame: clock.globalFrame,
    shotId: clock.shotId,
    clock: { ...clock },
    camera: normalizeCamera(source.camera),
    actors: sortById(source.actors === undefined ? [] : source.actors, 'actors').map(a => normalizeActor(a)),
    lights: sortById(source.lights === undefined ? [] : source.lights, 'lights').map(normalizeLight),
    world: slot('world'),
    look: slot('look'),
    overlay: slot('overlay'),
  };
  return deepFreeze(canonicalValue(state, 'state'));
}

function assertFrameState(state) {
  const source = assertPlainObject(state, 'state');
  if (source.format !== FRAME_STATE_FORMAT) fail(`state.format 必须是 ${FRAME_STATE_FORMAT}`);
  const frame = assertInt(source.frame, 'state.frame');
  if (frame < 0) fail('state.frame 不能为负', RangeError);
  const shotId = assertId(source.shotId, 'state.shotId');
  const clock = assertPlainObject(source.clock, 'state.clock');
  if (clock.shotId !== shotId) fail('state.shotId 与 clock.shotId 不一致');
  if (assertInt(clock.globalFrame, 'state.clock.globalFrame') !== frame) fail('state.frame 与 clock.globalFrame 不一致');
  normalizeCamera(source.camera);
  for (const actor of sortById(source.actors, 'actors')) normalizeActor(actor, true);
  for (const light of sortById(source.lights, 'lights')) normalizeLight(light);
  for (const key of SLOT_KEYS) if (source[key] !== undefined) assertPlainObject(source[key], `state.${key}`);
  return source;
}

export function canonicalizeFrameState(state) {
  return JSON.stringify(canonicalValue(assertFrameState(state), 'state'));
}

export function hashFrameState(state) {
  return createHash('sha256').update(canonicalizeFrameState(state), 'utf8').digest('hex');
}

// ───────────────────────── 后端适配（零侵入） ─────────────────────────

function writeVec(record, key, values, scale) {
  const slot = record[key];
  if (slot === undefined || slot === null) return;
  const scaled = new Array(values.length);
  for (let i = 0; i < values.length; i += 1) {
    const v = values[i] * scale;
    if (!Number.isFinite(v)) fail(`target.${key}[${i}] 缩放后必须是有限数`, RangeError);
    scaled[i] = v + 0;
  }
  if (typeof slot.set === 'function') { slot.set(...scaled); return; }
  if (Array.isArray(slot) || ArrayBuffer.isView(slot)) { for (let i = 0; i < scaled.length; i += 1) slot[i] = scaled[i]; return; }
  if (typeof slot === 'object') { const axes = ['x', 'y', 'z', 'w']; for (let i = 0; i < scaled.length; i += 1) slot[axes[i]] = scaled[i]; return; }
  fail(`target.${key} 无法写入`);
}

function indexRecords(slot, path) {
  if (slot instanceof Map) return slot;
  if (Array.isArray(slot)) {
    const index = new Map();
    for (const record of slot) {
      if (record && typeof record === 'object' && typeof record.id === 'string') index.set(record.id, record);
    }
    return index;
  }
  if (slot && typeof slot === 'object') return new Map(Object.entries(slot));
  fail(`${path} 必须是 Map、数组或对象`);
}

function applyCollection(slot, list, scale, path) {
  const index = indexRecords(slot, path);
  for (const item of list) {
    const record = index.get(item.id);
    if (!record || typeof record !== 'object') fail(`${path} 缺少 ${item.id}`);
    if (item.position) writeVec(record, 'position', item.position, scale);
    if (item.rotationQuat) writeVec(record, 'quaternion', item.rotationQuat, 1);
    if (item.scale) writeVec(record, 'scale', item.scale, 1);
    if (item.color) writeVec(record, 'color', item.color, 1);
    if (item.intensity !== undefined && typeof record.intensity === 'number') record.intensity = item.intensity;
    if (item.posePhase !== undefined && typeof record.posePhase === 'number') record.posePhase = item.posePhase;
  }
}

function applyCamera(camera, source, scale) {
  if (camera === null || typeof camera !== 'object' || Array.isArray(camera)) fail('target.camera 必须是非空对象');
  const scaledNear = source.near * scale;
  const scaledFar = source.far * scale;
  if (!Number.isFinite(scaledNear) || !Number.isFinite(scaledFar) || !(scaledNear > 0 && scaledNear < scaledFar)) {
    fail('缩放后的 camera.near/far 必须满足 0 < near < far 且为有限数', RangeError);
  }
  writeVec(camera, 'position', source.position, scale);
  writeVec(camera, 'quaternion', source.rotationQuat, 1);
  if (typeof camera.fov === 'number') camera.fov = source.fovDeg;
  if (typeof camera.near === 'number') camera.near = scaledNear;
  if (typeof camera.far === 'number') camera.far = scaledFar;
  if (typeof camera.updateProjectionMatrix === 'function') camera.updateProjectionMatrix();
}

export function applyFrameState(target, frameState, options = {}) {
  const sceneScale = assertScale(options.sceneScale ?? 1, 'sceneScale');
  // 先规范化出独立副本：尺度换算只写进后端目标，上游 FrameState 保持不可变。
  const state = canonicalValue(assertFrameState(frameState), 'frameState');
  if (target === null || typeof target !== 'object' || Array.isArray(target)) fail('target 必须是非空对象');
  let applied = 0;
  if (target.camera !== undefined) { applyCamera(target.camera, state.camera, sceneScale); applied += 1; }
  if (target.actors !== undefined) { applyCollection(target.actors, state.actors, sceneScale, 'target.actors'); applied += 1; }
  if (target.lights !== undefined) { applyCollection(target.lights, state.lights, sceneScale, 'target.lights'); applied += 1; }
  for (const key of SLOT_KEYS) {
    const slot = target[key];
    if (slot === undefined) continue;
    const value = state[key] ?? {};
    if (typeof slot === 'function') slot(value);
    else if (isPlainObject(slot)) {
      for (const oldKey of Object.keys(slot)) if (!Object.hasOwn(value, oldKey)) delete slot[oldKey];
      Object.assign(slot, value);
    } else fail(`target.${key} 无法应用`);
    applied += 1;
  }
  if (applied === 0) fail('target 没有任何可应用的槽位（camera/actors/lights/world/look/overlay）');
  return target;
}

export function createBackendAdapter(backend, options = {}) {
  if (!DECLARED_BACKENDS.has(backend)) fail(`未声明的后端：${String(backend)}`);
  const sceneScale = assertScale(options.sceneScale ?? 1, 'sceneScale');
  return Object.freeze({
    backend,
    sceneScale,
    apply(target, frameState) { return applyFrameState(target, frameState, { sceneScale }); },
  });
}

export function createLegacyFilmAdapter(film, options = {}) {
  if (!film || typeof film !== 'object' || typeof film.update !== 'function') fail('film.update 必须是函数');
  const rawObjects = options.objects ?? [];
  if (!Array.isArray(rawObjects)) fail('objects 必须是数组');
  const objects = new Array(rawObjects.length);
  for (let i = 0; i < rawObjects.length; i += 1) {
    if (!(i in rawObjects)) fail(`objects[${i}] 不能是稀疏数组空洞`);
    const object = rawObjects[i];
    if (!object || typeof object !== 'object' || !object.rotation || typeof object.rotation.order !== 'string') {
      fail(`objects[${i}] 缺少 rotation.order`);
    }
    objects[i] = object;
  }
  // 旧镜头在 look 前后切换 Euler 顺序；优先用 reorder() 保持四元数朝向不变，纯数据桩回退直接赋值。
  const guard = fn => {
    const saved = objects.map(object => object.rotation.order);
    try { return fn(); } finally {
      for (let i = 0; i < objects.length; i += 1) {
        const rot = objects[i].rotation;
        if (rot.order === saved[i]) continue;
        if (typeof rot.reorder === 'function') rot.reorder(saved[i]);
        else rot.order = saved[i];
      }
    }
  };
  const call = (name, fn, arg) => (typeof film[name] === 'function' ? guard(() => fn.call(film, arg)) : undefined);
  return Object.freeze({
    guardRotationOrder(fn) { if (typeof fn !== 'function') fail('fn 必须是函数'); return guard(fn); },
    update(t, f, ...rest) { return guard(() => film.update.call(film, t, f, ...rest)); },
    look(t) { return call('look', film.look, t); },
    render(ctx) { return call('render', film.render, ctx); },
    runFrame(ctx) {
      const clock = assertPlainObject(ctx, 'ctx');
      const globalFrame = assertInt(clock.globalFrame, 'ctx.globalFrame');
      assertInt(clock.localFrame, 'ctx.localFrame');
      const globalTimeSec = assertFinite(clock.globalTimeSec, 'ctx.globalTimeSec');
      guard(() => film.update.call(film, globalTimeSec, globalFrame, clock));
      call('look', film.look, globalTimeSec);
      call('render', film.render, clock);
    },
  });
}
