// 北冥引擎 · O(affected) 局部增量补丁存储与脏域快速路径（零全表深拷贝、零全表枚举）。
// SPDX-License-Identifier: MIT
// 做法参考 pascalorg/editor@470a4857:packages/core/src/document/scene-document.ts:418-423
// 做法参考 pascalorg/editor@470a4857:packages/core/src/store/history-invalidation.ts:6-63

import { CoreError, plainRecord, pointer, unsafeKey } from './errors.mjs';
import { extractEventDependency } from './ref-manifest.mjs';

const ROOT_DERIVED = new Set(['lockHash', 'compileMs', 'jobId']);
const SHOT_DERIVED = new Set(['deviceClass', 'canonicalBackend']);
const EVENT_DERIVED = new Set(['sampleIndex']);
const GLOBAL_TOP_KEYS = Object.freeze(['irVersion', 'id', 'seed', 'output', 'delivery', 'drive', 'extensions', 'posterFrame', 'actorClockOrigin', 'qa']);
const UNTOUCHED_COLLECTIONS = Object.freeze(['assets', 'overlays', 'transitions', 'layers', 'cues', 'styles', 'packs', 'cards', 'cameras', 'buses', 'colors', 'tracks', 'audio']);

const isUint = (v) => Number.isSafeInteger(v) && v >= 0;
const isPosInt = (v) => Number.isSafeInteger(v) && v > 0;
const fail = (code, path, expected, received) => { throw new CoreError({ code, path, expected, received }); };

function parseSegments(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath) fail('INVALID_ARGUMENT', '/path', '非空路径', rawPath);
  const trimmed = rawPath.startsWith('/') ? rawPath.slice(1) : rawPath;
  if (!trimmed) return [];
  const segs = trimmed.split('/').map((s) => s.replaceAll('~1', '/').replaceAll('~0', '~'));
  for (const seg of segs) {
    if (!seg || unsafeKey(seg)) fail('INVALID_VALUE', rawPath, '安全路径段', seg);
  }
  return segs;
}

function cloneSmallValue(value, depth = 0) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean' || Number.isFinite(value)) {
    return value;
  }
  if (depth >= 32) fail('INVALID_VALUE', '', 'JSON 嵌套深度 <= 32', depth + 1);
  if (Array.isArray(value)) return value.map((v) => cloneSmallValue(v, depth + 1));
  if (plainRecord(value)) {
    const out = {};
    for (const k of Object.keys(value)) {
      if (unsafeKey(k)) fail('INVALID_JSON', pointer('', k), '安全键名', k);
      out[k] = cloneSmallValue(value[k], depth + 1);
    }
    return out;
  }
  fail('INVALID_JSON', '', '有限 JSON 值', typeof value);
}

/**
 * Copy-on-Write update strictly along a single node's path spine (`O(depth)`).
 * Untouched sibling subtrees share references without copying or enumerating siblings.
 */
function cowSetOnNode(node, segments, value, kind, opPath) {
  if (!segments.length) fail('INVALID_VALUE', opPath, '需要目标字段路径');
  const [head, ...tail] = segments;
  if (Array.isArray(node)) {
    const idx = /^(0|[1-9]\d*)$/.test(head) ? Number(head) : -1;
    if (idx < 0 || idx >= node.length) fail('INVALID_VALUE', opPath, '存在的数组下标', head);
    const nextArr = node.slice();
    nextArr[idx] = tail.length === 0 ? value : cowSetOnNode(node[idx], tail, value, kind, opPath);
    return nextArr;
  }
  if (!plainRecord(node)) fail('INVALID_VALUE', opPath, '对象容器', typeof node);
  if (kind === 'replace' && tail.length === 0 && !Object.hasOwn(node, head)) {
    fail('INVALID_VALUE', opPath, 'replace 目标键必须已存在', head);
  }
  const nextVal = tail.length === 0
    ? value
    : cowSetOnNode(Object.hasOwn(node, head) ? node[head] : fail('INVALID_VALUE', opPath, '存在的父容器', head), tail, value, kind, opPath);
  return { ...node, [head]: nextVal };
}

/**
 * Binary search O(log S) lookup of the shot covering `frame` in a contiguous sorted shots array.
 */
export function binarySearchShotAtFrame(shots, frame) {
  if (!Array.isArray(shots) || !shots.length || !isUint(frame)) return null;
  let lo = 0;
  let hi = shots.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const s = shots[mid];
    if (!plainRecord(s) || !isUint(s.in) || !isPosInt(s.out)) return null;
    if (frame < s.in) hi = mid - 1;
    else if (frame >= s.out) lo = mid + 1;
    else return s;
  }
  return null;
}

function eventDepsOf(ev) {
  const deps = [];
  if (!plainRecord(ev)) return deps;
  if (typeof ev.parentId === 'string' && ev.parentId) deps.push(ev.parentId);
  if (typeof ev.parentEventId === 'string' && ev.parentEventId) deps.push(ev.parentEventId);
  const atDep = extractEventDependency(ev.at);
  if (typeof atDep === 'string' && atDep) deps.push(atDep);
  return deps;
}

function resolveNumericOrIdSlot(arr, idMap, seg) {
  if (/^(0|[1-9]\d*)$/.test(seg)) {
    const idx = Number(seg);
    return idx < arr.length ? idx : -1;
  }
  return idMap.has(seg) ? idMap.get(seg) : -1;
}

/**
 * O(affected) incremental indexed FilmIR store (zero full copies & zero full enumerations on localized patches).
 * Maintains O(1) id->slot maps, O(log S) frame->shot binary search, and an incremental reverse dependency index.
 */
export function createIndexedFilmStore(initialDoc) {
  if (!plainRecord(initialDoc)) fail('INVALID_ARGUMENT', '', '文档对象', initialDoc);
  const shots = Array.isArray(initialDoc.shots) ? initialDoc.shots : [];
  const events = Array.isArray(initialDoc.events) ? initialDoc.events : [];
  const shotById = new Map();
  const eventById = new Map();
  const eventDependents = new Map();

  let shotsSorted = true;
  let prevOut = 0;
  for (let i = 0; i < shots.length; i += 1) {
    const s = shots[i];
    if (plainRecord(s)) {
      if (typeof s.id === 'string' && s.id) shotById.set(s.id, i);
      if (!isUint(s.in) || !isPosInt(s.out) || s.in < prevOut) shotsSorted = false;
      else prevOut = s.out;
    }
  }
  for (let i = 0; i < events.length; i += 1) {
    const ev = events[i];
    if (!plainRecord(ev) || typeof ev.id !== 'string' || !ev.id) continue;
    eventById.set(ev.id, i);
    for (const dep of eventDepsOf(ev)) {
      let set = eventDependents.get(dep);
      if (!set) {
        set = new Set();
        eventDependents.set(dep, set);
      }
      set.add(ev.id);
    }
  }

  let rev = 1;

  function findShotIdForEvent(ev) {
    const out = [];
    if (!plainRecord(ev)) return out;
    if (typeof ev.shotId === 'string' && ev.shotId) out.push(ev.shotId);
    if (typeof ev.shot === 'string' && ev.shot && ev.shot !== ev.shotId) out.push(ev.shot);
    const frame = isUint(ev.frame) ? ev.frame : (isUint(ev.at) ? ev.at : null);
    if (frame !== null && shotsSorted) {
      const hit = binarySearchShotAtFrame(shots, frame);
      if (hit?.id && !out.includes(hit.id)) out.push(hit.id);
    }
    return out;
  }

  function assertNoEventCycle(startId, nextNode) {
    const visited = new Set([startId]);
    let curDeps = eventDepsOf(nextNode);
    while (curDeps.length > 0) {
      const nextLayer = [];
      for (const dep of curDeps) {
        if (visited.has(dep)) fail('INVALID_REFERENCE_CYCLE', `/events/${startId}`, '无环父事件依赖链', dep);
        visited.add(dep);
        const slot = eventById.get(dep);
        if (slot !== undefined) nextLayer.push(...eventDepsOf(events[slot]));
      }
      curDeps = nextLayer;
    }
  }

  /**
   * Apply localized `set`/`replace` ops in O(|ops| * (depth + log S + |dependents|)).
   * Never copies or enumerates untouched shots or events; rolls back atomically on error.
   */
  function applyLocalizedPatch(ops = []) {
    if (!Array.isArray(ops) || ops.length === 0) {
      return { rev, dirty: { shotIds: [], trackIds: [], eventIds: [], global: false }, mutatedNodes: 0, normalized: true };
    }
    const stagedShots = new Map();
    const stagedEvents = new Map();

    for (const op of ops) {
      if (!plainRecord(op) || (op.op !== 'set' && op.op !== 'replace')) {
        fail('INVALID_ARGUMENT', '/ops', '局部增量补丁仅支持 set | replace', op?.op);
      }
      if (!Object.hasOwn(op, 'value')) fail('INVALID_ARGUMENT', op.path, '必须提供 value');
      const segs = parseSegments(op.path);
      if (segs.length < 3) fail('INVALID_VALUE', op.path, '局部实体字段路径（至少 3 段）', op.path);
      const [col, targetSeg, field, ...rest] = segs;
      if (ROOT_DERIVED.has(col)) fail('INVALID_DERIVED_FIELD_MUTATION', op.path, '禁止外部修改派生字段');

      const value = cloneSmallValue(op.value);
      if (col === 'shots') {
        if (SHOT_DERIVED.has(field)) fail('INVALID_DERIVED_FIELD_MUTATION', op.path, '禁止外部修改镜头派生字段');
        if (field === 'id' || field === 'in' || field === 'out') {
          fail('INVALID_VALUE', op.path, '局部增量通道仅接受非拓扑字段修改（改时请走 retimeShot）', field);
        }
        const slot = resolveNumericOrIdSlot(shots, shotById, targetSeg);
        if (slot < 0) fail('INVALID_VALUE', op.path, '存在的镜头下标或 ID', targetSeg);
        const prev = stagedShots.has(slot) ? stagedShots.get(slot).prev : shots[slot];
        const base = stagedShots.has(slot) ? stagedShots.get(slot).next : prev;
        const next = cowSetOnNode(base, [field, ...rest], value, op.op, op.path);
        stagedShots.set(slot, { prev, next });
      } else if (col === 'events') {
        if (EVENT_DERIVED.has(field)) fail('INVALID_DERIVED_FIELD_MUTATION', op.path, '禁止外部修改事件派生字段');
        if (field === 'id') fail('INVALID_VALUE', op.path, '局部增量通道不改事件 ID', field);
        const slot = resolveNumericOrIdSlot(events, eventById, targetSeg);
        if (slot < 0) fail('INVALID_VALUE', op.path, '存在的事件下标或 ID', targetSeg);
        const prev = stagedEvents.has(slot) ? stagedEvents.get(slot).prev : events[slot];
        const base = stagedEvents.has(slot) ? stagedEvents.get(slot).next : prev;
        const next = cowSetOnNode(base, [field, ...rest], value, op.op, op.path);
        if (field === 'parentId' || field === 'parentEventId' || field === 'at') {
          if (typeof next.id === 'string') assertNoEventCycle(next.id, next);
        }
        stagedEvents.set(slot, { prev, next });
      } else {
        fail('INVALID_VALUE', op.path, 'shots 或 events 局部路径', col);
      }
    }

    // All validations succeeded — commit O(|ops|) slots and compute exact before ∪ after dirty scopes.
    const dirtyShots = new Set();
    const dirtyTracks = new Set();
    const dirtyEvents = new Set();

    for (const [slot, { prev, next }] of stagedShots.entries()) {
      shots[slot] = next;
      if (typeof prev?.id === 'string') dirtyShots.add(prev.id);
      if (typeof next?.id === 'string') dirtyShots.add(next.id);
      if (typeof prev?.trackId === 'string' && prev.trackId !== next?.trackId) dirtyTracks.add(prev.trackId);
      if (typeof next?.trackId === 'string' && next.trackId !== prev?.trackId) dirtyTracks.add(next.trackId);
    }

    const queue = [];
    for (const [slot, { prev, next }] of stagedEvents.entries()) {
      events[slot] = next;
      const eid = typeof next?.id === 'string' ? next.id : `ev#${slot}`;
      if (typeof prev?.id === 'string') {
        for (const dep of eventDepsOf(prev)) eventDependents.get(dep)?.delete(prev.id);
      }
      if (typeof next?.id === 'string') {
        for (const dep of eventDepsOf(next)) {
          let set = eventDependents.get(dep);
          if (!set) {
            set = new Set();
            eventDependents.set(dep, set);
          }
          set.add(next.id);
        }
      }
      if (!dirtyEvents.has(eid)) {
        dirtyEvents.add(eid);
        queue.push(eid);
      }
      for (const sid of findShotIdForEvent(prev)) dirtyShots.add(sid);
      for (const sid of findShotIdForEvent(next)) dirtyShots.add(sid);
      if (typeof prev?.trackId === 'string') dirtyTracks.add(prev.trackId);
      if (typeof next?.trackId === 'string') dirtyTracks.add(next.trackId);
    }

    while (queue.length > 0) {
      const curId = queue.shift();
      for (const depId of eventDependents.get(curId) ?? []) {
        if (dirtyEvents.has(depId)) continue;
        dirtyEvents.add(depId);
        queue.push(depId);
        const slot = eventById.get(depId);
        if (slot !== undefined) {
          const ev = events[slot];
          for (const sid of findShotIdForEvent(ev)) dirtyShots.add(sid);
          if (typeof ev?.trackId === 'string') dirtyTracks.add(ev.trackId);
        }
      }
    }

    rev += 1;
    return {
      rev,
      dirty: {
        shotIds: Array.from(dirtyShots).sort(),
        trackIds: Array.from(dirtyTracks).sort(),
        eventIds: Array.from(dirtyEvents).sort(),
        global: false,
      },
      mutatedNodes: stagedShots.size + stagedEvents.size,
      normalized: true,
    };
  }

  return Object.freeze({
    get rev() { return rev; },
    shotCount: shots.length,
    eventCount: events.length,
    getShot: (idOrIndex) => {
      const slot = typeof idOrIndex === 'number' ? idOrIndex : shotById.get(idOrIndex);
      return slot !== undefined ? shots[slot] : undefined;
    },
    getEvent: (idOrIndex) => {
      const slot = typeof idOrIndex === 'number' ? idOrIndex : eventById.get(idOrIndex);
      return slot !== undefined ? events[slot] : undefined;
    },
    findShotAtFrame: (frame) => (shotsSorted ? binarySearchShotAtFrame(shots, frame) : null),
    applyLocalizedPatch,
  });
}

/**
 * O(|ops|) fast path for `computeDirtyScopes(prevDoc, nextDoc, ops)` when ops are strictly
 * localized leaf `set`/`replace` edits and untouched collections share references (`prev === next`).
 * Returns `null` to fall back to the general full-document diff whenever structural edits occur.
 */
export function tryComputeLocalizedDirtyScopes(prevDoc, nextDoc, ops) {
  if (!plainRecord(prevDoc) || !plainRecord(nextDoc) || !Array.isArray(ops) || ops.length === 0) return null;
  for (const k of GLOBAL_TOP_KEYS) if (prevDoc[k] !== nextDoc[k]) return null;
  for (const k of UNTOUCHED_COLLECTIONS) if (prevDoc[k] !== nextDoc[k]) return null;

  const shotIds = new Set();
  const trackIds = new Set();
  const prevShots = Array.isArray(prevDoc.shots) ? prevDoc.shots : [];
  const nextShots = Array.isArray(nextDoc.shots) ? nextDoc.shots : [];
  if (prevShots.length !== nextShots.length) return null;

  for (const op of ops) {
    if (!plainRecord(op) || (op.op !== 'set' && op.op !== 'replace') || typeof op.path !== 'string') return null;
    const trimmed = op.path.startsWith('/') ? op.path.slice(1) : op.path;
    const segs = trimmed.split('/');
    if (segs.length < 3) return null;
    const [col, slotSeg, field] = segs;
    if (col === 'shots' && prevDoc.events === nextDoc.events && /^(0|[1-9]\d*)$/.test(slotSeg)) {
      if (field === 'id' || field === 'in' || field === 'out') return null;
      const idx = Number(slotSeg);
      if (idx >= prevShots.length) return null;
      const a = prevShots[idx];
      const b = nextShots[idx];
      if (plainRecord(a) && typeof a.id === 'string') shotIds.add(a.id);
      if (plainRecord(b) && typeof b.id === 'string') shotIds.add(b.id);
      if (typeof a?.trackId === 'string' && a.trackId !== b?.trackId) trackIds.add(a.trackId);
      if (typeof b?.trackId === 'string' && b.trackId !== a?.trackId) trackIds.add(b.trackId);
    } else {
      return null;
    }
  }
  return { shotIds: Array.from(shotIds).sort(), trackIds: Array.from(trackIds).sort(), global: false };
}
