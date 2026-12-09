// SPDX-License-Identifier: MIT
// 做法参考 pascalorg/editor@470a4857:packages/core/src/document/scene-document.ts:418-423
// 做法参考 pascalorg/editor@470a4857:packages/core/src/store/derived-node-guard.ts:28-87
// 做法参考 pascalorg/editor@470a4857:packages/core/src/store/history-invalidation.ts:6-63
import { CoreError, plainRecord, pointer, unsafeKey } from './errors.mjs';
import {
  COLLECTION_NAMESPACE_MAP, REF_MANIFEST, applyDeletePolicy,
  discoverReferences, extractEventDependency, validateParentCycles,
} from './ref-manifest.mjs';
import { tryComputeLocalizedDirtyScopes } from './patch-incremental.mjs';

// 模块私有 Symbol：防止外部伪造凭证篡改编译派生字段，且对 JSON.stringify / Object.keys 零泄漏。
const DERIVED_WRITE_TOKEN = Symbol('beiming.kernel.derived-write-token');
const DERIVED_SEAL_META = Symbol('beiming.kernel.derived-seal-meta');

export const COMPILER_DERIVED_FIELDS = Object.freeze(['deviceClass', 'canonicalBackend', 'lockHash', 'compileMs', 'sampleIndex', 'totalSamples', 'jobId']);
const ROOT_DERIVED = new Set(['lockHash', 'compileMs', 'jobId']);
const SHOT_DERIVED = new Set(['deviceClass', 'canonicalBackend']);
const EVENT_DERIVED = new Set(['sampleIndex']);
const AUDIO_PLAN_DERIVED = new Set(['totalSamples']);
const DERIVED_CONTAINERS = new Map([['shots', SHOT_DERIVED], ['events', EVENT_DERIVED], ['audioPlan', AUDIO_PLAN_DERIVED], ['audioPlan.tracks', EVENT_DERIVED]]);
const QA_RANGE_KEYS = Object.freeze(['intentional', 'holds', 'blackouts', 'flashes', 'waivers']);
const GLOBAL_TOP_KEYS = Object.freeze(['irVersion', 'id', 'seed', 'output', 'delivery', 'drive', 'extensions']);
const AUDIO_GLOBAL_KEYS = Object.freeze(['mode', 'loudness', 'truePeak', 'script', 'lockFile', 'drive']);
const SHARED_COLLECTIONS = Object.freeze([
  ['assets', 'asset'], ['overlays', 'overlay'], ['transitions', 'transition'], ['layers', 'layer'],
  ['cues', 'cue'], ['styles', 'style'], ['packs', 'pack'], ['cards', 'card'],
  ['audio.narration', 'narration'], ['cameras', 'camera'], ['buses', 'bus'], ['colors', 'color'],
]);
const KEYED_COLLECTIONS = Object.freeze(['shots', 'tracks', 'events', 'assets', 'overlays', 'transitions', 'layers', 'cues', 'styles', 'packs', 'cards', 'nodes']);
const PATCH_KINDS = Object.freeze(['set', 'replace', 'add', 'remove', 'move', 'rename']);
const CUT_EXPR_RE = /^cut\((\d+)\)(?:\s*([+-])\s*(\d+))?$/;

const isUint = v => Number.isSafeInteger(v) && v >= 0;
const isPosInt = v => Number.isSafeInteger(v) && v > 0;
const fail = (code, path, expected, received) => { throw new CoreError({ code, path, expected, received }); };
const owns = (v, f) => plainRecord(v) && Object.hasOwn(v, f);

function writeSealedProp(target, field, value, token) {
  if (token !== DERIVED_WRITE_TOKEN) fail('INVALID_DERIVED_FIELD_MUTATION', pointer('', field), '仅允许内核派生写入器修改派生字段');
  Object.defineProperty(target, field, { value, writable: false, enumerable: true, configurable: true });
}

export function sealDerivedFields(target, fieldNames = COMPILER_DERIVED_FIELDS, values = undefined) {
  if (!plainRecord(target)) fail('INVALID_ARGUMENT', '', '可封存的纯对象', target);
  if (!Array.isArray(fieldNames)) fail('INVALID_ARGUMENT', '/fieldNames', '字段名数组', fieldNames);
  let meta = target[DERIVED_SEAL_META];
  if (!meta) {
    meta = new Set();
    Object.defineProperty(target, DERIVED_SEAL_META, { value: meta, enumerable: false, writable: false, configurable: false });
  }
  for (const field of fieldNames) {
    if (typeof field !== 'string' || !field || unsafeKey(field)) fail('INVALID_ARGUMENT', '/fieldNames', '安全字符串字段名', field);
    if (plainRecord(values) && Object.hasOwn(values, field)) writeSealedProp(target, field, values[field], DERIVED_WRITE_TOKEN);
    else if (Object.hasOwn(target, field)) writeSealedProp(target, field, target[field], DERIVED_WRITE_TOKEN);
    meta.add(field);
  }
  return target;
}

export function updateDerivedFields(target, updates) {
  if (!plainRecord(target) || !plainRecord(updates)) fail('INVALID_ARGUMENT', '', '目标对象与派生更新映射');
  return sealDerivedFields(target, Object.keys(updates), updates);
}

export const isDerivedFieldSealed = (target, field) => Boolean(target && typeof target === 'object' && target[DERIVED_SEAL_META]?.has(field));
export const getSealedDerivedFields = target => Object.freeze(target?.[DERIVED_SEAL_META] ? Array.from(target[DERIVED_SEAL_META]).sort() : []);

function cloneMutable(value, path = '', ancestors = new Set(), sealedMap = null) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean' || Number.isFinite(value)) return value;
  const isArr = Array.isArray(value);
  if ((isArr ? Object.getPrototypeOf(value) !== Array.prototype : !plainRecord(value)) || ancestors.has(value)) fail('INVALID_JSON', path, '无循环、仅含有限数与安全自有字段的 JSON 值', typeof value === 'number' ? String(value) : typeof value);
  if (ancestors.size >= 32) fail('INVALID_VALUE', path, 'JSON 嵌套深度 <= 32', ancestors.size + 1);
  ancestors.add(value);
  const out = isArr ? [] : {};
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key === 'symbol' || (isArr && key === 'length')) continue;
    const at = pointer(path, key);
    if (unsafeKey(key) || (isArr && (!/^(0|[1-9]\d*)$/.test(key) || Number(key) >= value.length))) fail('INVALID_JSON', at, '合法 JSON 键名', key);
    const desc = Object.getOwnPropertyDescriptor(value, key);
    if (!desc?.enumerable || !('value' in desc)) fail('INVALID_JSON', at, '可枚举数据属性', key);
    out[key] = cloneMutable(desc.value, at, ancestors, sealedMap);
  }
  if (sealedMap && !isArr && value[DERIVED_SEAL_META]?.size) sealedMap.set(out, new Set(value[DERIVED_SEAL_META]));
  ancestors.delete(value);
  return out;
}

function deepEqual(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) return a.length === b.length && a.every((v, i) => deepEqual(v, b[i]));
  const ka = Object.keys(a);
  return ka.length === Object.keys(b).length && ka.every(k => Object.hasOwn(b, k) && deepEqual(a[k], b[k]));
}

function parsePath(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath) fail('INVALID_ARGUMENT', '/path', '非空 JSON Pointer 或斜杠路径', rawPath);
  const trimmed = rawPath.startsWith('/') ? rawPath.slice(1) : rawPath;
  if (!trimmed) return [];
  const segments = trimmed.split('/').map(s => s.replaceAll('~1', '/').replaceAll('~0', '~'));
  for (const seg of segments) if (!seg || unsafeKey(seg)) fail('INVALID_VALUE', rawPath, '安全路径段（禁止空段与原型键）', seg);
  return segments;
}

function findArraySlot(arr, seg) {
  if (/^(0|[1-9]\d*)$/.test(seg)) return Number(seg) < arr.length ? Number(seg) : -1;
  return arr.findIndex(item => plainRecord(item) && (item.id === seg || item.as === seg));
}

function isCompilerDerivedPath(segments) {
  if (segments.length === 1 && ROOT_DERIVED.has(segments[0])) return true;
  if (segments.length === 3 && segments[0] === 'shots' && SHOT_DERIVED.has(segments[2])) return true;
  if (segments.length === 3 && segments[0] === 'events' && EVENT_DERIVED.has(segments[2])) return true;
  if (segments.length === 2 && segments[0] === 'audioPlan' && AUDIO_PLAN_DERIVED.has(segments[1])) return true;
  return segments.length === 4 && segments[0] === 'audioPlan' && segments[1] === 'tracks' && EVENT_DERIVED.has(segments[3]);
}

function hasSealedDescendant(node, sealedMap, depth = 0) {
  if (!node || typeof node !== 'object' || depth > 32) return false;
  if (sealedMap.has(node)) return true;
  const values = Array.isArray(node) ? node : Object.values(node);
  return values.some(v => hasSealedDescendant(v, sealedMap, depth + 1));
}

// 派生稳定性：整数组替换按 id（无 id 按下标）配对逐元素递归；否则 next 不得注入、删除或改写 prev 上的派生键（prev 缺失即全新实体）。
function assertDerivedStable(prev, next, keys, path) {
  if (Array.isArray(prev) || Array.isArray(next)) {
    const before = Array.isArray(prev) ? prev : [], byId = new Map(before.filter(p => plainRecord(p) && typeof p.id === 'string').map(p => [p.id, p]));
    return (Array.isArray(next) ? next : []).forEach((item, i) => assertDerivedStable(plainRecord(item) && typeof item.id === 'string' ? byId.get(item.id) : before[i], item, keys, pointer(path, i)));
  }
  for (const f of keys) if (owns(prev, f) !== owns(next, f) || (owns(prev, f) && !deepEqual(prev[f], next[f]))) fail('INVALID_DERIVED_FIELD_MUTATION', pointer(path, f), '编译派生字段不可经外部补丁注入、删除或改写');
}

function assertNotSealed(segments, parent, resolvedKey, parentPath, sealedMap, currentVal, nextVal, opKind) {
  const fullPath = pointer(parentPath, resolvedKey);
  // parent 为数组时 segments 末段是数组槽位：派生叶子路径按其所属容器（如 /compileMs/-）判定
  if (isCompilerDerivedPath(segments) || (Array.isArray(parent) && isCompilerDerivedPath(segments.slice(0, -1)))) fail('INVALID_DERIVED_FIELD_MUTATION', fullPath, '禁止通过外部补丁改写编译派生字段');
  if (sealedMap.get(parent)?.has(String(resolvedKey))) fail('INVALID_DERIVED_FIELD_MUTATION', fullPath, '字段已被派生锁封存，禁止外部补丁改写或删除');
  // 反序列化文档无内存 Symbol 封存：补丁路径本身（整数组/整对象）或其父路径（单元素）命中派生容器即比对实体派生键，/audioPlan 另递归检 tracks
  const at = segments.join('.'), derived = DERIVED_CONTAINERS.get(at) ?? DERIVED_CONTAINERS.get(segments.slice(0, -1).join('.'));
  if (derived && opKind !== 'remove' && opKind !== 'move') {
    assertDerivedStable(currentVal, nextVal, derived, fullPath);
    if (at === 'audioPlan') assertDerivedStable(currentVal?.tracks, nextVal?.tracks, EVENT_DERIVED, pointer(fullPath, 'tracks'));
  }
  if (!currentVal || typeof currentVal !== 'object') return;
  if (opKind === 'remove' || opKind === 'move') {
    if (hasSealedDescendant(currentVal, sealedMap)) fail('INVALID_DERIVED_FIELD_MUTATION', fullPath, '目标子树包含已封存的派生字段，禁止整体移除或搬移');
    return;
  }
  const ownSealed = sealedMap.get(currentVal);
  // 自身封存与子树封存独立判定：父对象自带封存字段时，嵌套子节点的封存同样不可被整对象覆盖绕过
  if (Object.values(currentVal).some(v => hasSealedDescendant(v, sealedMap))) fail('INVALID_DERIVED_FIELD_MUTATION', fullPath, '目标子树包含已封存的派生字段，禁止外部覆盖');
  if (ownSealed) {
    for (const f of ownSealed) if (owns(currentVal, f) !== owns(nextVal, f) || (owns(currentVal, f) && !deepEqual(currentVal[f], nextVal[f]))) fail('INVALID_DERIVED_FIELD_MUTATION', pointer(fullPath, f), '对象内已封存的派生字段值不可被外部替换修改');
    sealedMap.set(nextVal, new Set(ownSealed));
  }
}

function resolveContainer(doc, segments, opPath) {
  let cur = doc, parentPath = '';
  for (let i = 0; i < segments.length - 1; i++) {
    const seg = segments[i];
    if (Array.isArray(cur)) {
      const idx = findArraySlot(cur, seg);
      if (idx < 0) fail('INVALID_VALUE', opPath, '存在的数组索引或实体 ID', seg);
      cur = cur[idx]; parentPath = pointer(parentPath, idx);
    } else if (plainRecord(cur) && Object.hasOwn(cur, seg)) {
      cur = cur[seg]; parentPath = pointer(parentPath, seg);
    } else fail('INVALID_VALUE', opPath, '存在的父路径容器', seg);
  }
  return { parent: cur, key: segments.at(-1), parentPath };
}

function collectQaRangeList(doc) {
  const list = [];
  if (!plainRecord(doc.qa)) return list;
  for (const key of QA_RANGE_KEYS) {
    const arr = doc.qa[key];
    if (!Array.isArray(arr)) continue;
    arr.forEach((e, i) => {
      if (Array.isArray(e) && e.length >= 2 && Number.isSafeInteger(e[0]) && Number.isSafeInteger(e[1])) list.push({ path: `/qa/${key}/${i}`, getA: () => e[0], getB: () => e[1], setA: v => { e[0] = v; }, setB: v => { e[1] = v; } });
      else if (plainRecord(e) && Number.isSafeInteger(e.start) && Number.isSafeInteger(e.end)) list.push({ path: `/qa/${key}/${i}`, getA: () => e.start, getB: () => e.end, setA: v => { e.start = v; }, setB: v => { e.end = v; } });
    });
  }
  return list;
}

// 单遍确定性改时核心（吸收 engine/production/timeline.js:305 ripple / roll 语义；任意冲突抛错且不改原文档）
function runRetimeShotInPlace(working, shotId, change, mode) {
  if (mode !== 'ripple' && mode !== 'roll') fail('INVALID_ARGUMENT', '/mode', 'ripple 或 roll', mode);
  if (!Array.isArray(working.shots) || !working.shots.length) fail('INVALID_VALUE', '/shots', '非空镜头数组', working.shots);
  const idx = working.shots.findIndex(s => plainRecord(s) && s.id === shotId);
  if (idx < 0) fail('INVALID_VALUE', '/shotId', '存在的镜头 ID', shotId);
  if (!plainRecord(change)) fail('INVALID_ARGUMENT', '/change', '{ out } 或 { length }', change);
  const shot = working.shots[idx];
  if (!isUint(shot.in) || !isPosInt(shot.out) || shot.out <= shot.in) fail('INVALID_SHOT_RANGE', `/shots/${idx}`, '合法整数区间 [in, out)', { in: shot.in, out: shot.out });
  const hasOut = Object.hasOwn(change, 'out'), hasLen = Object.hasOwn(change, 'length');
  if (hasOut === hasLen) fail('INVALID_ARGUMENT', '/change', '精确提供 out 或 length 之一', change);
  const newOut = hasOut ? change.out : (isPosInt(change.length) ? shot.in + change.length : NaN);
  if (!isPosInt(newOut) || newOut <= shot.in) fail('INVALID_SHOT_RANGE', `/shots/${idx}/out`, `大于 shot.in(${shot.in}) 的正整数`, newOut);
  const oldOut = shot.out, delta = newOut - oldOut;
  if (delta === 0) return { shotId, mode, oldOut, newOut, delta: 0, shiftedShots: [] };

  const events = Array.isArray(working.events) ? working.events : [];
  const audioTracks = Array.isArray(working.audio?.tracks) ? working.audio.tracks : [];
  const qaRanges = collectQaRangeList(working);
  const conflicts = [];

  if (mode === 'roll') {
    if (idx === working.shots.length - 1) fail('INVALID_RETIME_CONFLICT', `/shots/${idx}`, 'roll 模式不可作用于最后一个镜头', shotId);
    const nextShot = working.shots[idx + 1];
    if (!isPosInt(nextShot.out) || newOut >= nextShot.out) fail('INVALID_RETIME_CONFLICT', `/shots/${idx}/out`, `严格小于下一镜头终点 ${nextShot.out}`, newOut);
    const lo = Math.min(oldOut, newOut), hi = Math.max(oldOut, newOut);
    const commits = [];
    for (let i = 0; i < events.length; i++) {
      const ev = events[i];
      if (!plainRecord(ev)) continue;
      const evShot = ev.shot ?? ev.shotId;
      if (isUint(ev.frame)) {
        if (evShot === shot.id) {
          if (ev.frame >= newOut) conflicts.push(`/events/${i}: 事件帧 ${ev.frame} >= ${newOut}`);
          else if (isUint(ev.end) && ev.end === oldOut) commits.push(() => { ev.end = newOut; });
          else if (isUint(ev.end) && ev.end > newOut) conflicts.push(`/events/${i}: 事件终点 ${ev.end} > ${newOut}`);
        } else if (ev.frame === oldOut) {
          // 贴旧切点起播的区间事件（下镜绑定或无镜头绑定）：预检推进后不得倒置成负时长
          if (isUint(ev.end) && ev.end !== oldOut && ev.end <= newOut) conflicts.push(`/events/${i}: 事件终点 ${ev.end} <= ${newOut}`);
          else commits.push(() => { ev.frame = newOut; if (isUint(ev.end) && ev.end === oldOut) ev.end = newOut; });
        } else if (evShot === nextShot.id) {
          if (ev.frame < newOut) conflicts.push(`/events/${i}: 下镜事件帧 ${ev.frame} < ${newOut}`);
        } else if (ev.frame > lo && ev.frame < hi) conflicts.push(`/events/${i}: 事件帧 ${ev.frame} 落在 [${lo}, ${hi})`);
      } else if (isUint(ev.at)) {
        if (ev.at === oldOut) commits.push(() => { ev.at = newOut; });
        else if (ev.at > lo && ev.at < hi) conflicts.push(`/events/${i}: FilmIR 事件帧 ${ev.at} 落在 [${lo}, ${hi})`);
      }
    }
    for (const r of qaRanges) {
      const a = r.getA(), b = r.getB();
      if (b <= lo || a >= hi || (a < lo && b > hi)) continue;
      if (a === oldOut && newOut < b) commits.push(() => r.setA(newOut));
      else if (b === oldOut && a < newOut) commits.push(() => r.setB(newOut));
      else conflicts.push(`${r.path}: QA 区间 [${a}, ${b}] 与滚动窗口 [${lo}, ${hi}) 冲突`);
    }
    for (let i = 0; i < audioTracks.length; i++) {
      const tr = audioTracks[i];
      if (!plainRecord(tr) || !isUint(tr.atFrame)) continue;
      if (tr.shotId === shot.id && tr.atFrame >= newOut) conflicts.push(`/audio/tracks/${i}: 音轨起点越过新切点`);
      else if (tr.shotId === nextShot.id && tr.atFrame === oldOut) commits.push(() => { tr.atFrame = newOut; });
      else if (tr.shotId === nextShot.id && tr.atFrame < newOut) conflicts.push(`/audio/tracks/${i}: 下镜音轨起点早于新切点`);
    }
    if (conflicts.length) fail('INVALID_RETIME_CONFLICT', `/shots/${idx}`, 'roll 窗口内无冲突事件/QA 区间/音轨', conflicts);
    shot.out = newOut;
    nextShot.in = newOut;
    for (const fn of commits) fn();
    for (const k of plainRecord(working.actorClockOrigin) ? Object.keys(working.actorClockOrigin) : []) if (working.actorClockOrigin[k] === oldOut) working.actorClockOrigin[k] = newOut;
    return { shotId, mode, oldOut, newOut, delta, shiftedShots: [shot.id, nextShot.id] };
  }

  if (working.drive === 'beat' || working.audio?.drive === 'beat') fail('INVALID_RETIME_CONFLICT', '/drive', '节拍锁定时间轴禁止 ripple 改时', 'beat');
  for (let i = 0; i < events.length; i++) {
    const ev = events[i];
    if (!plainRecord(ev)) continue;
    const pos = isUint(ev.frame) ? ev.frame : (isUint(ev.at) ? ev.at : null);
    if (ev.beat !== undefined && pos !== null && pos >= oldOut) conflicts.push(`/events/${i}: 下游事件含 beat 绑定`);
    if (delta < 0) {
      if (pos !== null && pos >= newOut && pos < oldOut) conflicts.push(`/events/${i}: 缩短窗口内存在事件帧 ${pos}`);
      if (isUint(ev.end) && ev.end > newOut && ev.end < oldOut) conflicts.push(`/events/${i}: 缩短窗口内存在事件终点 ${ev.end}`);
    }
  }
  if (delta < 0) {
    for (const r of qaRanges) {
      const a = r.getA(), b = r.getB();
      if (!(b <= newOut || a >= oldOut || (a < newOut && b >= oldOut))) conflicts.push(`${r.path}: 缩短窗口与 QA 区间 [${a}, ${b}] 冲突`);
    }
    if (isUint(working.posterFrame) && working.posterFrame >= newOut && working.posterFrame < oldOut) conflicts.push('/posterFrame: 封面帧落在被裁窗口内');
    for (let i = 0; i < audioTracks.length; i++) {
      const tr = audioTracks[i];
      if (plainRecord(tr) && isUint(tr.atFrame) && tr.atFrame >= newOut && tr.atFrame < oldOut) conflicts.push(`/audio/tracks/${i}: 音轨起点落在被裁窗口内`);
    }
  }
  if (conflicts.length) fail('INVALID_RETIME_CONFLICT', `/shots/${idx}`, 'ripple 改时无节拍锁或裁剪冲突', conflicts);

  shot.out = newOut;
  const shiftedShots = [shot.id];
  for (let j = idx + 1; j < working.shots.length; j++) {
    working.shots[j].in += delta;
    working.shots[j].out += delta;
    if (typeof working.shots[j].id === 'string') shiftedShots.push(working.shots[j].id);
  }
  for (const k of plainRecord(working.actorClockOrigin) ? Object.keys(working.actorClockOrigin) : []) if (Number.isSafeInteger(working.actorClockOrigin[k]) && working.actorClockOrigin[k] >= oldOut) working.actorClockOrigin[k] += delta;
  for (const ev of events) {
    if (!plainRecord(ev)) continue;
    if (isUint(ev.frame)) {
      if (ev.frame >= oldOut) { ev.frame += delta; if (isUint(ev.end)) ev.end += delta; }
      else if (isUint(ev.end) && ev.end >= oldOut) ev.end += delta;
    } else if (isUint(ev.at) && ev.at >= oldOut) ev.at += delta;
  }
  for (const tr of audioTracks) if (plainRecord(tr) && isUint(tr.atFrame) && tr.atFrame >= oldOut) tr.atFrame += delta;
  for (const r of qaRanges) { if (r.getA() >= oldOut) r.setA(r.getA() + delta); if (r.getB() >= oldOut) r.setB(r.getB() + delta); }
  if (isUint(working.posterFrame) && working.posterFrame >= oldOut) working.posterFrame += delta;
  for (const k of ['frames', 'frameCount']) if (isPosInt(working.output?.[k])) working.output[k] += delta;
  return { shotId, mode, oldOut, newOut, delta, shiftedShots };
}

function getCollectionArray(doc, dotPath) {
  let cur = doc;
  for (const p of dotPath.split('.')) { if (!plainRecord(cur) || !Object.hasOwn(cur, p)) return []; cur = cur[p]; }
  return Array.isArray(cur) ? cur : [];
}

function shotIdsAtFrame(shots, frame) {
  if (!Array.isArray(shots) || !isUint(frame)) return [];
  return shots.filter(s => plainRecord(s) && typeof s.id === 'string' && isUint(s.in) && isPosInt(s.out) && frame >= s.in && frame < s.out).map(s => s.id);
}

function eventShotIdsInDoc(ev, doc) {
  const ids = new Set();
  if (!plainRecord(ev) || !plainRecord(doc)) return ids;
  if (typeof ev.shotId === 'string' && ev.shotId) ids.add(ev.shotId);
  if (typeof ev.shot === 'string' && ev.shot) ids.add(ev.shot);
  const shots = Array.isArray(doc.shots) ? doc.shots : [];
  if (isUint(ev.frame)) shotIdsAtFrame(shots, ev.frame).forEach(id => ids.add(id));
  else if (isUint(ev.at)) shotIdsAtFrame(shots, ev.at).forEach(id => ids.add(id));
  else if (typeof ev.at === 'string') {
    const m = CUT_EXPR_RE.exec(ev.at.trim());
    if (m && shots.length) {
      const cutIdx = Number(m[1]), off = Number(m[3] ?? 0) * (m[2] === '-' ? -1 : 1);
      const base = cutIdx === shots.length ? shots.at(-1)?.out : shots[cutIdx]?.in;
      if (isUint(base)) {
        shotIdsAtFrame(shots, base + off).forEach(id => ids.add(id));
        if (off === 0) {
          if (cutIdx > 0 && typeof shots[cutIdx - 1]?.id === 'string') ids.add(shots[cutIdx - 1].id);
          if (cutIdx < shots.length && typeof shots[cutIdx]?.id === 'string') ids.add(shots[cutIdx].id);
        }
      }
    }
  }
  return ids;
}

const trackKey = (t, i, prefix) => (plainRecord(t) && (typeof t.id === 'string' && t.id ? t.id : (typeof t.bus === 'string' && t.bus ? `${prefix}:${t.bus}` : (typeof t.path === 'string' && t.path ? `${prefix}:${t.path}` : null)))) ?? `${prefix}#${i}`;
const indexByKey = (arr, keyFn) => new Map(Array.isArray(arr) ? arr.map((item, index) => [keyFn(item, index), { item, index }]) : []);

// before ∪ after 脏区间失效计算：严格覆盖补丁前后双侧引用集合，防止缓存残留过期镜头/轨道。
export function computeDirtyScopes(prevDoc, nextDoc, ops = [], manifest = REF_MANIFEST) {
  if (prevDoc === nextDoc) return { shotIds: [], trackIds: [], global: false };
  const localized = tryComputeLocalizedDirtyScopes(prevDoc, nextDoc, ops);
  if (localized) return localized;
  const shotIds = new Set(), trackIds = new Set();
  const prev = plainRecord(prevDoc) ? prevDoc : {}, next = plainRecord(nextDoc) ? nextDoc : {};
  const global = GLOBAL_TOP_KEYS.some(k => !deepEqual(prev[k], next[k]))
    || AUDIO_GLOBAL_KEYS.some(k => !deepEqual(prev.audio?.[k], next.audio?.[k]));

  const prevShots = indexByKey(prev.shots, (s, i) => (plainRecord(s) && typeof s.id === 'string' ? s.id : `#${i}`));
  const nextShots = indexByKey(next.shots, (s, i) => (plainRecord(s) && typeof s.id === 'string' ? s.id : `#${i}`));
  for (const id of new Set([...prevShots.keys(), ...nextShots.keys()])) {
    const a = prevShots.get(id), b = nextShots.get(id);
    if (!a || !b || a.index !== b.index || !deepEqual(a.item, b.item)) {
      shotIds.add(id);
      if (typeof a?.item?.trackId === 'string' && a.item.trackId !== b?.item?.trackId) trackIds.add(a.item.trackId);
      if (typeof b?.item?.trackId === 'string' && b.item.trackId !== a?.item?.trackId) trackIds.add(b.item.trackId);
    }
  }

  for (const [dotPath, prefix] of [['tracks', 'track'], ['audio.tracks', 'audio']]) {
    const prevTr = indexByKey(getCollectionArray(prev, dotPath), (t, i) => trackKey(t, i, prefix));
    const nextTr = indexByKey(getCollectionArray(next, dotPath), (t, i) => trackKey(t, i, prefix));
    for (const tid of new Set([...prevTr.keys(), ...nextTr.keys()])) {
      const a = prevTr.get(tid)?.item, b = nextTr.get(tid)?.item;
      if (!a || !b || !deepEqual(a, b)) {
        trackIds.add(tid);
        if (typeof a?.shotId === 'string') shotIds.add(a.shotId);
        if (typeof b?.shotId === 'string') shotIds.add(b.shotId);
        if (isUint(a?.atFrame)) shotIdsAtFrame(prev.shots, a.atFrame).forEach(s => shotIds.add(s));
        if (isUint(b?.atFrame)) shotIdsAtFrame(next.shots, b.atFrame).forEach(s => shotIds.add(s));
      }
    }
  }

  const prevEvs = indexByKey(prev.events, (e, i) => (plainRecord(e) && typeof e.id === 'string' ? e.id : `ev#${i}`));
  const nextEvs = indexByKey(next.events, (e, i) => (plainRecord(e) && typeof e.id === 'string' ? e.id : `ev#${i}`));
  const dirtyEventIds = new Set();
  for (const eid of new Set([...prevEvs.keys(), ...nextEvs.keys()])) {
    if (!deepEqual(prevEvs.get(eid)?.item, nextEvs.get(eid)?.item)) dirtyEventIds.add(eid);
  }
  const evDeps = new Map();
  for (const doc of [prev, next]) {
    for (const ev of Array.isArray(doc.events) ? doc.events : []) {
      if (!plainRecord(ev) || typeof ev.id !== 'string') continue;
      for (const dep of [ev.parentId, ev.parentEventId, extractEventDependency(ev.at)]) if (typeof dep === 'string' && dep) (evDeps.get(dep) ?? evDeps.set(dep, new Set()).get(dep)).add(ev.id);
    }
  }
  const queue = Array.from(dirtyEventIds);
  while (queue.length) for (const depId of evDeps.get(queue.shift()) ?? []) if (!dirtyEventIds.has(depId)) { dirtyEventIds.add(depId); queue.push(depId); }
  for (const eid of dirtyEventIds) {
    const a = prevEvs.get(eid)?.item, b = nextEvs.get(eid)?.item;
    eventShotIdsInDoc(a, prev).forEach(s => shotIds.add(s));
    eventShotIdsInDoc(b, next).forEach(s => shotIds.add(s));
    if (typeof a?.trackId === 'string') trackIds.add(a.trackId);
    if (typeof b?.trackId === 'string') trackIds.add(b.trackId);
  }

  const changedResources = new Set();
  for (const [dotPath, ns] of SHARED_COLLECTIONS) {
    const prevMap = indexByKey(getCollectionArray(prev, dotPath), (x, i) => (plainRecord(x) && typeof x.id === 'string' ? x.id : `${ns}#${i}`));
    const nextMap = indexByKey(getCollectionArray(next, dotPath), (x, i) => (plainRecord(x) && typeof x.id === 'string' ? x.id : `${ns}#${i}`));
    for (const id of new Set([...prevMap.keys(), ...nextMap.keys()])) {
      const a = prevMap.get(id)?.item, b = nextMap.get(id)?.item;
      if (!deepEqual(a, b)) {
        changedResources.add(`${ns}::${id}`);
        for (const item of [a, b]) {
          if (!plainRecord(item)) continue;
          for (const k of ['shotId', 'fromShotId', 'toShotId']) if (typeof item[k] === 'string') shotIds.add(item[k]);
          if (typeof item.trackId === 'string') trackIds.add(item.trackId);
        }
      }
    }
  }
  for (const ref of changedResources.size ? [...discoverReferences(prev, manifest), ...discoverReferences(next, manifest)] : []) {
    if (!changedResources.has(`${ref.targetNamespace}::${ref.value}`)) continue;
    if (ref.ownerShotId) shotIds.add(ref.ownerShotId);
    if (ref.ownerTrackId) trackIds.add(ref.ownerTrackId);
  }
  // 局部帧元数据（posterFrame / actorClockOrigin / qa 区间）按重叠镜头精准失效，不误伤无关镜头或触发全片重算。
  const markFrame = (shots, frame) => shotIdsAtFrame(shots, frame).forEach(s => shotIds.add(s));
  if (prev.posterFrame !== next.posterFrame) { markFrame(prev.shots, prev.posterFrame); markFrame(next.shots, next.posterFrame); }
  if (!deepEqual(prev.actorClockOrigin, next.actorClockOrigin)) {
    const keys = new Set([...Object.keys(plainRecord(prev.actorClockOrigin) ? prev.actorClockOrigin : {}), ...Object.keys(plainRecord(next.actorClockOrigin) ? next.actorClockOrigin : {})]);
    for (const k of keys) if (prev.actorClockOrigin?.[k] !== next.actorClockOrigin?.[k]) { markFrame(prev.shots, prev.actorClockOrigin?.[k]); markFrame(next.shots, next.actorClockOrigin?.[k]); }
  }
  if (!deepEqual(prev.qa, next.qa)) {
    const addRange = (shots, a, b) => Array.isArray(shots) && isUint(a) && isUint(b) && shots.forEach(s => plainRecord(s) && typeof s.id === 'string' && isUint(s.in) && isPosInt(s.out) && s.out > a && s.in < Math.max(b, a + 1) && shotIds.add(s.id));
    const pr = collectQaRangeList(prev), nr = collectQaRangeList(next), keyOf = r => `${r.path}:${r.getA()},${r.getB()}`;
    const pSet = new Set(pr.map(keyOf)), nSet = new Set(nr.map(keyOf));
    pr.forEach(r => !nSet.has(keyOf(r)) && addRange(prev.shots, r.getA(), r.getB()));
    nr.forEach(r => !pSet.has(keyOf(r)) && addRange(next.shots, r.getA(), r.getB()));
  }
  if (Array.isArray(ops) && !deepEqual(prev, next)) for (const op of ops) if (plainRecord(op) && op.op === 'retimeShot' && typeof op.shotId === 'string' && prevShots.has(op.shotId)) shotIds.add(op.shotId);
  return { shotIds: Array.from(shotIds).sort(), trackIds: Array.from(trackIds).sort(), global };
}

function normalizeDocument(candidate, manifest, opts) {
  for (const col of KEYED_COLLECTIONS) {
    const arr = candidate[col];
    if (!Array.isArray(arr)) continue;
    const seen = new Set();
    for (let i = 0; i < arr.length; i++) {
      const item = arr[i];
      if (!plainRecord(item) || item.id === undefined) continue;
      if (typeof item.id !== 'string' || !item.id.trim()) fail('INVALID_VALUE', `/${col}/${i}/id`, '非空字符串实体 ID', item.id);
      if (seen.has(item.id)) fail('INVALID_VALUE', `/${col}/${i}/id`, '集合内唯一实体 ID', item.id);
      seen.add(item.id);
    }
  }
  if (Array.isArray(candidate.shots) && candidate.shots.some(s => plainRecord(s) && (s.in !== undefined || s.out !== undefined))) {
    let cursor = 0;
    for (let i = 0; i < candidate.shots.length; i++) {
      const s = candidate.shots[i];
      if (!plainRecord(s) || !isUint(s.in) || !isPosInt(s.out) || s.out <= s.in) fail('INVALID_SHOT_RANGE', `/shots/${i}`, '合法整数区间 [in, out) 且 out > in', s);
      if (s.in !== cursor) fail('INVALID_SHOT_RANGE', `/shots/${i}/in`, `连续起点 ${cursor}`, s.in);
      cursor = s.out;
    }
    for (const k of ['frames', 'frameCount']) if (candidate.output?.[k] !== undefined && candidate.output[k] !== cursor) fail('INVALID_SHOT_RANGE', `/output/${k}`, `与镜头总帧数 ${cursor} 一致`, candidate.output[k]);
  }
  validateParentCycles(candidate, manifest, opts);
  if (typeof opts.validate === 'function') opts.validate(candidate);
}

function takeAt(parent, key, segments, parentPath, opPath, sealedMap, opKind) {
  if (Array.isArray(parent)) {
    const idx = findArraySlot(parent, key);
    if (idx < 0) fail('INVALID_VALUE', opPath, '存在的数组下标或实体 ID', key);
    assertNotSealed(segments, parent, String(idx), parentPath, sealedMap, parent[idx], undefined, opKind);
    return parent.splice(idx, 1)[0];
  }
  if (!plainRecord(parent) || !Object.hasOwn(parent, key)) fail('INVALID_VALUE', opPath, '存在的源键', key);
  assertNotSealed(segments, parent, key, parentPath, sealedMap, parent[key], undefined, opKind);
  const value = parent[key];
  delete parent[key];
  return value;
}

function insertAtArray(arr, key, value, segments, parentPath, opPath, sealedMap, opKind) {
  if (key !== '-' && !(/^(0|[1-9]\d*)$/.test(key) && Number(key) <= arr.length)) fail('INVALID_VALUE', opPath, '数组追加 "-" 或合法插入下标', key);
  const idx = key === '-' ? arr.length : Number(key);
  assertNotSealed([...segments.slice(0, -1), String(idx)], arr, String(idx), parentPath, sealedMap, undefined, value, opKind);
  arr.splice(idx, 0, value);
}

// 受控集合内已登记实体 ID（仅字符串 id）。整集合删除/替换/搬移、祖先容器变更与单元素删除/改 id 同源：操作前有而现在缺失的 ID 逐一套用删除策略。
const collectEntityIds = arr => Array.isArray(arr) ? arr.filter(x => plainRecord(x) && typeof x.id === 'string').map(x => x.id) : [];

function enforceRemovedEntities(working, colKey, prevIds, manifest) {
  const kept = new Set(collectEntityIds(getCollectionArray(working, colKey))), gone = prevIds.filter(id => !kept.has(id));
  if (!gone.length) return;
  // 无任何引用指向的实体套用策略等价于空操作，直接跳过，避免整集合增删时逐实体全表扫描
  const ns = COLLECTION_NAMESPACE_MAP[colKey], hit = new Set(discoverReferences(working, manifest).map(ref => `${ref.targetNamespace}::${ref.value}`));
  for (const id of gone) if (hit.has(`${ns}::${id}`)) applyDeletePolicy(working, ns, id, manifest, { inPlace: true });
}

// 仅当 op 触及路径（move 含源与目标）是受控集合本身、其祖先或其直接元素（含元素 id 字段）时才需比对实体增减。
function relatedCollectionsOf(op) {
  const paths = plainRecord(op) && PATCH_KINDS.includes(op.op) ? [op.path, ...(op.op === 'move' ? [op.from] : [])] : [];
  const parsed = paths.map(parsePath), within = (ks, cs) => cs.every((s, i) => ks[i] === s) && ks.length <= cs.length + 2 && (ks.length !== cs.length + 2 || ks.at(-1) === 'id');
  return Object.keys(COLLECTION_NAMESPACE_MAP).filter(c => { const cs = c.split('.'); return parsed.some(ks => within(ks, cs) || (cs.length > ks.length && within(cs, ks))); });
}

function applySingleOp(working, op, sealedMap, manifest, retimeResults) {
  if (!plainRecord(op) || typeof op.op !== 'string') fail('INVALID_ARGUMENT', '/ops', '合法补丁操作对象', op);
  const kind = op.op;
  if (kind === 'retimeShot') {
    const change = { ...(Object.hasOwn(op, 'out') ? { out: op.out } : {}), ...(Object.hasOwn(op, 'length') ? { length: op.length } : {}) };
    retimeResults.push(runRetimeShotInPlace(working, op.shotId, change, op.mode ?? 'ripple'));
    return;
  }
  if (!PATCH_KINDS.includes(kind)) fail('INVALID_ARGUMENT', '/ops/op', 'set | replace | add | remove | move | rename | retimeShot', kind);
  const segments = parsePath(op.path);
  if (!segments.length) fail('INVALID_VALUE', op.path, '非根路径目标');
  const { parent, key, parentPath } = resolveContainer(working, segments, op.path);

  if (kind === 'add' || kind === 'set' || kind === 'replace') {
    if (!Object.hasOwn(op, 'value')) fail('INVALID_ARGUMENT', op.path, `${kind} 操作必须提供 value`);
    const value = cloneMutable(op.value, op.path);
    if (Array.isArray(parent)) {
      if (kind === 'add') return insertAtArray(parent, key, value, segments, parentPath, op.path, sealedMap, kind);
      const idx = findArraySlot(parent, key);
      if (idx < 0) fail('INVALID_VALUE', op.path, '存在的数组下标或实体 ID', key);
      assertNotSealed(segments, parent, String(idx), parentPath, sealedMap, parent[idx], value, kind);
      parent[idx] = value;
      return;
    }
    if (!plainRecord(parent)) fail('INVALID_VALUE', op.path, '对象或数组容器');
    if (kind === 'add' && Array.isArray(parent[key]) && plainRecord(value) && (typeof value.id === 'string' || typeof value.as === 'string')) {
      assertNotSealed(segments, parent, key, parentPath, sealedMap, undefined, undefined, kind);
      return insertAtArray(parent[key], '-', value, [...segments, '-'], pointer(parentPath, key), op.path, sealedMap, kind);
    }
    if (kind === 'replace' && !Object.hasOwn(parent, key)) fail('INVALID_VALUE', op.path, 'replace 目标键必须已存在', key);
    assertNotSealed(segments, parent, key, parentPath, sealedMap, parent[key], value, kind);
    parent[key] = value;
    return;
  }

  if (kind === 'remove') return takeAt(parent, key, segments, parentPath, op.path, sealedMap, kind);

  if (kind === 'rename') {
    if (!plainRecord(parent) || !Object.hasOwn(parent, key) || typeof op.to !== 'string' || !op.to || op.to.includes('/') || unsafeKey(op.to)) fail('INVALID_ARGUMENT', op.path, '合法目标键名', op.to);
    if (Object.hasOwn(parent, op.to)) fail('INVALID_VALUE', pointer(parentPath, op.to), '目标键名不得冲突', op.to);
    assertNotSealed(segments, parent, key, parentPath, sealedMap, parent[key], undefined, 'move');
    assertNotSealed([...segments.slice(0, -1), op.to], parent, op.to, parentPath, sealedMap, undefined, parent[key], 'set');
    parent[op.to] = parent[key];
    delete parent[key];
    return;
  }

  const fromSegments = parsePath(op.from);
  if (!fromSegments.length) fail('INVALID_VALUE', op.from, '非根源路径');
  const src = resolveContainer(working, fromSegments, op.from);
  const movedValue = takeAt(src.parent, src.key, fromSegments, src.parentPath, op.from, sealedMap, 'move');
  const dest = resolveContainer(working, segments, op.path);
  if (Array.isArray(dest.parent)) insertAtArray(dest.parent, dest.key, movedValue, segments, dest.parentPath, op.path, sealedMap, 'set');
  else if (plainRecord(dest.parent)) {
    assertNotSealed(segments, dest.parent, dest.key, dest.parentPath, sealedMap, dest.parent[dest.key], movedValue, 'set');
    dest.parent[dest.key] = movedValue;
  } else fail('INVALID_VALUE', op.path, '目标对象或数组容器');
}

export function retimeShot(doc, shotId, change, { mode = 'ripple', manifest = REF_MANIFEST } = {}) {
  const op = { op: 'retimeShot', shotId, mode, ...(plainRecord(change) ? change : {}) };
  const result = applyPatchTransaction(doc, [op], { manifest });
  return { ...result, retime: result.retimeResults?.[0] };
}

export function applyPatchTransaction(doc, opsOrEnvelope, opts = {}) {
  if (!plainRecord(doc)) fail('INVALID_ARGUMENT', '', '文档对象', doc);
  const ops = Array.isArray(opsOrEnvelope) ? opsOrEnvelope : (plainRecord(opsOrEnvelope) && Array.isArray(opsOrEnvelope.ops) ? opsOrEnvelope.ops : null);
  if (!ops) fail('INVALID_ARGUMENT', '/ops', '补丁操作数组或含 ops 数组的补丁包', opsOrEnvelope);
  const manifest = opts.manifest ?? REF_MANIFEST;
  const sealedMap = new Map();
  const working = cloneMutable(doc, '', new Set(), sealedMap);
  const retimeResults = [];

  for (const op of ops) {
    // 事务内逐步执行：每条操作后立即对其触及的受控集合补齐删除策略，保证等价编辑（整集合增删）不绕过引用冻结与级联。
    const related = relatedCollectionsOf(op), prev = related.map(colKey => collectEntityIds(getCollectionArray(working, colKey)));
    applySingleOp(working, op, sealedMap, manifest, retimeResults);
    related.forEach((colKey, i) => enforceRemovedEntities(working, colKey, prev[i], manifest));
  }
  normalizeDocument(working, manifest, opts);
  for (const [obj, fields] of sealedMap.entries()) sealDerivedFields(obj, Array.from(fields));

  const dirty = computeDirtyScopes(doc, working, ops, manifest);
  return { doc: working, dirty, normalized: true, ...(retimeResults.length ? { retimeResults } : {}) };
}

export function tryPatchTransaction(doc, opsOrEnvelope, opts = {}) {
  try { return { ok: true, ...applyPatchTransaction(doc, opsOrEnvelope, opts) }; }
  catch (error) { return { ok: false, error, doc }; }
}
