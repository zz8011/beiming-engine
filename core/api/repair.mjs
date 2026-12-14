// 北冥引擎 · FilmIR 通用 Schema 驱动修复器与 RFC 6902 JSON Patch 执行器。
// SPDX-License-Identifier: MIT
import { MINIMAL_FILM_IR_EXAMPLE } from '../kernel/film-ir.mjs';
import { copyJson } from '../kernel/errors.mjs';
import { invalid } from './errors-helper.mjs';

export const FILM_SPEC_SCHEMA = Object.freeze({
  root: Object.freeze(['irVersion', 'id', 'seed', 'output', 'shots', 'events', 'audio', 'delivery', 'extensions']),
  output: Object.freeze(['size', 'fps', 'frames', 'colorSpace']),
  shot: Object.freeze(['id', 'in', 'out', 'backend', 'module', 'packs', 'colorRef', 'shutter', 'params', 'overlay', 'seed', 'extensions']),
  pack: Object.freeze(['ref', 'as', 'digest', 'params', 'extensions']),
  shutter: Object.freeze(['angleDeg', 'samples', 'position']),
  overlay: Object.freeze(['module', 'params', 'opacity']),
  event: Object.freeze(['id', 'at', 'sub', 'audio', 'data']),
  eventAudio: Object.freeze(['sfx', 'file', 'sync', 'gainDb']),
  audio: Object.freeze(['mode', 'loudness', 'truePeak', 'script', 'tracks', 'lockFile']),
  track: Object.freeze(['path', 'atFrame', 'gainDb', 'bus']),
  delivery: Object.freeze(['master', 'web', 'contact', 'aov', 'exr']),
});

// 通用视频/渲染英文术语同义词词典（不含拼写错误；错别字由通用 Damerau-Levenshtein <= 2 自动归一化）。
const SEMANTIC_SYNONYMS = Object.freeze({
  root: Object.freeze({ version: 'irVersion', schemaVersion: 'irVersion', filmId: 'id', name: 'id' }),
  output: Object.freeze({
    resolution: 'size', dimensions: 'size', dimension: 'size', widthHeight: 'size',
    framerate: 'fps', frameRate: 'fps', framesPerSecond: 'fps', rate: 'fps',
    frameCount: 'frames', totalFrames: 'frames', durationFrames: 'frames', numFrames: 'frames', length: 'frames',
    colorProfile: 'colorSpace', colorspace: 'colorSpace',
  }),
  shot: Object.freeze({
    renderer: 'backend', renderBackend: 'backend', engine: 'backend', driver: 'backend', runtime: 'backend',
    start: 'in', startFrame: 'in', from: 'in', begin: 'in',
    end: 'out', endFrame: 'out', to: 'out',
    entry: 'module', script: 'module', scene: 'module', file: 'module',
    colorSpace: 'colorRef', color: 'colorRef',
    name: 'id', shotId: 'id',
  }),
  event: Object.freeze({
    frame: 'at', time: 'at', tick: 'at',
    sound: 'audio', sfx: 'audio',
    name: 'id', eventId: 'id',
    payload: 'data', meta: 'data',
  }),
  audio: Object.freeze({
    lufs: 'loudness', targetLoudness: 'loudness',
    peak: 'truePeak', maxPeak: 'truePeak', dbtp: 'truePeak',
  }),
});

const FIELD_DEFAULTS = Object.freeze({
  irVersion: '1.0', seed: 0, size: [1920, 1080], fps: '24/1', colorSpace: 'bt709',
  backend: 'page', module: 'scene.mjs', colorRef: 'srgb', mode: 'none', loudness: -14, truePeak: -1,
  master: true, web: false, contact: false, exr: false, aov: [], sub: 0, at: 0, tracks: [],
});

const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const SHOT_EDGE_RE = /^\/shots\/(\d+)\/(in|out)$/;
const CANONICAL_INDEX_RE = /^(0|[1-9]\d*)$/;

/** 通用 Damerau-Levenshtein（OSA）编辑距离：插/删/替/相邻换位各计 1。 */
export function damerauLevenshtein(a, b) {
  const s = Array.from(String(a).toLowerCase());
  const t = Array.from(String(b).toLowerCase());
  const m = s.length, n = t.length;
  const d = Array.from({ length: m + 1 }, () => new Int32Array(n + 1));
  for (let i = 0; i <= m; i++) d[i][0] = i;
  for (let j = 0; j <= n; j++) d[0][j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cost = s[i - 1] === t[j - 1] ? 0 : 1;
      let best = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && s[i - 1] === t[j - 2] && s[i - 2] === t[j - 1]) {
        best = Math.min(best, d[i - 2][j - 2] + 1);
      }
      d[i][j] = best;
    }
  }
  return d[m][n];
}

function scopeForParent(parentPath) {
  if (parentPath === '') return 'root';
  if (parentPath === '/output') return 'output';
  if (parentPath === '/audio') return 'audio';
  if (parentPath === '/delivery') return 'delivery';
  if (/^\/shots\/\d+$/.test(parentPath)) return 'shot';
  if (/^\/shots\/\d+\/packs\/\d+$/.test(parentPath)) return 'pack';
  if (/^\/shots\/\d+\/shutter$/.test(parentPath)) return 'shutter';
  if (/^\/shots\/\d+\/overlay$/.test(parentPath)) return 'overlay';
  if (/^\/events\/\d+$/.test(parentPath)) return 'event';
  if (/^\/events\/\d+\/audio$/.test(parentPath)) return 'eventAudio';
  if (/^\/audio\/tracks\/\d+$/.test(parentPath)) return 'track';
  return null;
}

function nearestKey(unknownKey, candidates, maxDistance) {
  let best = null, bestDist = Infinity;
  for (const candidate of candidates) {
    if (Math.abs(candidate.length - unknownKey.length) > maxDistance) continue;
    const dist = damerauLevenshtein(unknownKey, candidate);
    if (dist <= maxDistance && dist < bestDist) {
      bestDist = dist;
      best = candidate;
    }
  }
  return best;
}

export function resolveFieldAlias(unknownKey, parentPath) {
  const scope = scopeForParent(parentPath);
  if (!scope) return null;
  const schemaKeys = FILM_SPEC_SCHEMA[scope] ?? [];
  const lower = String(unknownKey).toLowerCase();
  const exactSchema = schemaKeys.find((k) => k.toLowerCase() === lower);
  if (exactSchema) return exactSchema;
  const synonyms = SEMANTIC_SYNONYMS[scope] ?? {};
  for (const [syn, target] of Object.entries(synonyms)) {
    if (syn.toLowerCase() === lower) return target;
  }
  const directNear = nearestKey(unknownKey, schemaKeys, 2);
  if (directNear) return directNear;
  const synNear = nearestKey(unknownKey, Object.keys(synonyms), 2);
  return synNear ? synonyms[synNear] : null;
}

function evenPositive(n) {
  if (!Number.isFinite(n) || n <= 0) return 2;
  return Math.max(2, 2 * Math.ceil(n / 2));
}

function coerceValueForField(targetKey, received) {
  if (targetKey === 'fps') {
    if (typeof received === 'string') {
      const trimmed = received.trim();
      if (/^[1-9]\d*\/[1-9]\d*$/.test(trimmed)) return trimmed;
      if (/^[1-9]\d*$/.test(trimmed)) return `${trimmed}/1`;
      const parsed = Number(trimmed);
      if (Number.isSafeInteger(parsed) && parsed > 0) return `${parsed}/1`;
    }
    if (Number.isSafeInteger(received) && received > 0) return `${received}/1`;
    return '24/1';
  }
  if (['frames', 'in', 'out', 'seed', 'at'].includes(targetKey)) {
    if (typeof received === 'string' && /^\s*-?\d+\s*$/.test(received)) {
      const n = Number(received.trim());
      if (Number.isSafeInteger(n) && (targetKey === 'frames' ? n > 0 : n >= 0)) return n;
    }
    if (Number.isSafeInteger(received) && (targetKey === 'frames' ? received > 0 : received >= 0)) return received;
    return targetKey === 'frames' ? 24 : 0;
  }
  if (targetKey === 'size') {
    if (Array.isArray(received) && received.length === 2) {
      const w = Number(received[0]), h = Number(received[1]);
      if (Number.isFinite(w) && Number.isFinite(h)) return [evenPositive(w), evenPositive(h)];
    }
    if (typeof received === 'string') {
      const match = /^\s*(\d+)\s*[xX×,]\s*(\d+)\s*$/.exec(received);
      if (match) return [evenPositive(Number(match[1])), evenPositive(Number(match[2]))];
    }
    if (received && typeof received === 'object' && Number.isFinite(Number(received.width)) && Number.isFinite(Number(received.height))) {
      return [evenPositive(Number(received.width)), evenPositive(Number(received.height))];
    }
    return [1920, 1080];
  }
  if (['master', 'web', 'contact', 'exr'].includes(targetKey)) {
    if (typeof received === 'boolean') return received;
    if (typeof received === 'string') {
      const low = received.trim().toLowerCase();
      if (['true', '1', 'yes', 'on'].includes(low)) return true;
      if (['false', '0', 'no', 'off'].includes(low)) return false;
    }
    return FIELD_DEFAULTS[targetKey];
  }
  if (['loudness', 'truePeak', 'opacity', 'gainDb', 'sub'].includes(targetKey)) {
    if (typeof received === 'string' && received.trim() !== '' && Number.isFinite(Number(received))) return Number(received);
    if (Number.isFinite(received)) return received;
    return FIELD_DEFAULTS[targetKey] ?? 0;
  }
  return received;
}

function valueAt(root, pointer) {
  if (!pointer) return root;
  return pointer.split('/').slice(1).reduce((value, part) => value?.[part.replaceAll('~1', '/').replaceAll('~0', '~')], root);
}

export function repairError(error, spec, registry = null) {
  const at = error.path ?? '';
  const segments = at.split('/');
  const last = segments.at(-1) ?? '';
  const parent = segments.slice(0, -1).join('/');

  if (error.code === 'UNKNOWN_FIELD') {
    const resolved = resolveFieldAlias(last, parent) ?? error.didYouMean ?? null;
    if (resolved) {
      const target = `${parent}/${resolved}`;
      if (valueAt(spec, target) === undefined) {
        const coerced = coerceValueForField(resolved, error.received);
        return { didYouMean: resolved, fix: [{ op: 'remove', path: at }, { op: 'add', path: target, value: coerced }] };
      }
      return { didYouMean: resolved, fix: [{ op: 'remove', path: at }] };
    }
    return { didYouMean: error.didYouMean, fix: error.fix?.length ? error.fix : [{ op: 'remove', path: at }] };
  }

  if (error.fix?.length) return { didYouMean: error.didYouMean, fix: error.fix };

  if (last === 'backend' && registry) {
    const ids = registry.list().map((entry) => entry.id);
    // 没有相近的名字（或压根没写、写的不是字符串）时给一个这里登记了的后端：通用默认值 page 在只登记了别的后端时照改也过不了
    const nearest = typeof error.received === 'string' ? nearestKey(error.received, ids, 2) : null;
    const pick = nearest ?? ids[0] ?? null;
    if (pick) {
      return { didYouMean: nearest ?? error.didYouMean, fix: [{ op: valueAt(spec, at) === undefined ? 'add' : 'replace', path: at, value: pick }] };
    }
  }

  const shotEdge = SHOT_EDGE_RE.exec(at);
  let value;
  if (shotEdge && Array.isArray(spec?.shots)) {
    const idx = Number(shotEdge[1]);
    const edge = shotEdge[2];
    const total = Number.isSafeInteger(spec?.output?.frames) && spec.output.frames > 0 ? spec.output.frames : 24;
    if (edge === 'in') {
      const prevOut = idx > 0 ? spec.shots[idx - 1]?.out : 0;
      value = Number.isSafeInteger(prevOut) && prevOut >= 0 ? prevOut : 0;
    } else if (idx === spec.shots.length - 1) {
      value = total;
    } else {
      const nextIn = spec.shots[idx + 1]?.in;
      const curIn = Number.isSafeInteger(spec.shots[idx]?.in) ? spec.shots[idx].in : 0;
      value = Number.isSafeInteger(nextIn) && nextIn > curIn && nextIn <= total ? nextIn : Math.min(total, curIn + 1);
    }
  } else if (last === 'frames' && at === '/output/frames') {
    const lastOut = Array.isArray(spec?.shots) ? spec.shots.at(-1)?.out : undefined;
    value = Number.isSafeInteger(lastOut) && lastOut > 0 ? lastOut : coerceValueForField('frames', error.received);
  } else if (last === 'id') {
    value = at.startsWith('/events/') ? `event${segments[2]}` : at.startsWith('/shots/') ? `shot${segments[2]}` : 'film';
  } else if (last === 'output') {
    value = copyJson(MINIMAL_FILM_IR_EXAMPLE.output);
  } else if (last === 'shots') {
    value = copyJson(MINIMAL_FILM_IR_EXAMPLE.shots);
  } else if (['master', 'web', 'contact', 'exr', 'fps', 'loudness', 'truePeak', 'seed'].includes(last) && error.received !== undefined) {
    value = coerceValueForField(last, error.received);
  } else if (Object.hasOwn(FIELD_DEFAULTS, last)) {
    value = Array.isArray(FIELD_DEFAULTS[last]) ? [...FIELD_DEFAULTS[last]] : FIELD_DEFAULTS[last];
  } else {
    return { didYouMean: error.didYouMean, fix: [] };
  }

  return { didYouMean: error.didYouMean, fix: [{ op: valueAt(spec, at) === undefined ? 'add' : 'replace', path: at, value }] };
}

function decodePointer(pointer) {
  if (pointer === '') return [];
  if (typeof pointer !== 'string' || !pointer.startsWith('/')) throw invalid('RFC 6902 path 必须是 JSON Pointer', '/path', pointer);
  return pointer.split('/').slice(1).map((part) => {
    const key = part.replaceAll('~1', '/').replaceAll('~0', '~');
    if (UNSAFE_KEYS.has(key)) throw invalid('禁止原型污染', '/path', pointer);
    return key;
  });
}

function locate(root, keys) {
  let parent = root;
  for (const key of keys.slice(0, -1)) {
    if (parent === null || typeof parent !== 'object') throw invalid('补丁路径的父节点不存在', '/path', keys.join('/'));
    parent = parent[key];
  }
  return { parent, key: keys.at(-1) };
}

function parseArrayIndex(key, length, allowAppend) {
  if (allowAppend && key === '-') return length;
  if (!CANONICAL_INDEX_RE.test(key)) throw invalid('数组补丁下标必须为非负规范整数', '/path', key);
  const index = Number(key);
  if (!Number.isSafeInteger(index) || index < 0 || (allowAppend ? index > length : index >= length)) {
    throw invalid('数组补丁下标越界', '/path', key);
  }
  return index;
}

function addAt(root, keys, value, replace) {
  if (!keys.length) return value;
  const { parent, key } = locate(root, keys);
  if (Array.isArray(parent)) {
    const index = parseArrayIndex(key, parent.length, !replace);
    if (replace) parent[index] = value;
    else parent.splice(index, 0, value);
  } else {
    if (parent === null || typeof parent !== 'object' || (replace && !Object.hasOwn(parent, key))) {
      throw invalid('补丁目标不存在', '/path', key);
    }
    parent[key] = value;
  }
  return root;
}

function removeAt(root, keys) {
  if (!keys.length) return { root: null, value: root };
  const { parent, key } = locate(root, keys);
  if (parent === null || typeof parent !== 'object' || !Object.hasOwn(parent, key)) {
    throw invalid('补丁目标不存在', '/path', key);
  }
  if (Array.isArray(parent)) {
    const index = parseArrayIndex(key, parent.length, false);
    const [removed] = parent.splice(index, 1);
    return { root, value: removed };
  }
  const value = parent[key];
  Reflect.deleteProperty(parent, key);
  return { root, value };
}

function safeClone(value, seen = new WeakSet()) {
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) throw invalid('补丁对象不支持循环引用', '/target', '[Circular]');
  seen.add(value);
  try {
    if (ArrayBuffer.isView(value)) {
      return new value.constructor(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength));
    }
    if (Array.isArray(value)) return value.map((item) => safeClone(item, seen));
    const out = {};
    for (const key of Object.keys(value)) {
      if (UNSAFE_KEYS.has(key)) continue;
      out[key] = safeClone(value[key], seen);
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

export function applyJsonPatchFix(target, ops) {
  if (!Array.isArray(ops)) throw invalid('fix 必须是 RFC 6902 操作数组', '/fix', ops);
  let root = safeClone(target);
  for (const op of ops) {
    if (!op || typeof op !== 'object' || !['add', 'remove', 'replace', 'move'].includes(op.op)) {
      throw invalid('仅支持 add/remove/replace/move', '/fix/op', op?.op);
    }
    const keys = decodePointer(op.path);
    if (op.op === 'add' || op.op === 'replace') {
      if (!Object.hasOwn(op, 'value') || op.value === undefined) {
        throw invalid('add/replace 补丁必须提供 value', '/fix/value', op.value);
      }
      root = addAt(root, keys, safeClone(op.value), op.op === 'replace');
    } else if (op.op === 'remove') {
      root = removeAt(root, keys).root;
    } else {
      const source = removeAt(root, decodePointer(op.from));
      root = addAt(source.root, keys, source.value, false);
    }
  }
  return root;
}
