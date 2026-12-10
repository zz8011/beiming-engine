// SPDX-License-Identifier: MIT
// 做法参考 pascalorg/editor@470a4857:packages/core/src/contracts/reference-discovery.ts:19-126
// 做法参考 pascalorg/editor@470a4857:packages/core/src/registry/validate-relations.ts:196-223
import { CoreError, plainRecord, pointer, unsafeKey } from './errors.mjs';
import { allocateId, hasActiveIdAllocator, withIdAllocator } from './id-allocator.mjs';

export { allocateId, hasActiveIdAllocator, withIdAllocator };

export const VALID_ON_DELETE = Object.freeze(['drop', 'cascade', 'freeze']);
export const VALID_ON_RETIME = Object.freeze(['shift', 'anchor', 'clamp', 'preserve', 'reject']);
export const VALID_REF_KINDS = Object.freeze(['id', 'ref', 'url', 'parent']);

const EVENT_DEP_RE = /^event\(([^()]+)\)(?:\s*[+-]\s*\d+)?$/;

const rule = (id, ownerNamespace, collectionPath, field, targetNamespace, kind, onDelete, onRetime) => Object.freeze({
  id, ownerNamespace, collectionPath, field, targetNamespace, kind, onDelete, onRetime,
});

// 声明式引用清单：统一登记全片模型中的 *Id / *Ref / *Url 与父子引用命名空间及删除/改时策略。
export const REF_MANIFEST = Object.freeze([
  // 1. 父引用层级（parentId / parentEventId）—— 供环检测与去父级联使用
  rule('shot.parentId', 'shot', 'shots', 'parentId', 'shot', 'parent', 'drop', 'preserve'),
  rule('track.parentId', 'track', 'tracks', 'parentId', 'track', 'parent', 'drop', 'preserve'),
  rule('event.parentId', 'event', 'events', 'parentId', 'event', 'parent', 'drop', 'shift'),
  rule('event.parentEventId', 'event', 'events', 'parentEventId', 'event', 'parent', 'drop', 'shift'),
  rule('layer.parentId', 'layer', 'layers', 'parentId', 'layer', 'parent', 'drop', 'preserve'),
  rule('shotLayer.parentId', 'layer', 'shots[].layers', 'parentId', 'layer', 'parent', 'drop', 'preserve'),
  rule('overlay.parentId', 'overlay', 'overlays', 'parentId', 'overlay', 'parent', 'drop', 'preserve'),
  rule('cue.parentId', 'cue', 'cues', 'parentId', 'cue', 'parent', 'drop', 'shift'),
  rule('asset.parentId', 'asset', 'assets', 'parentId', 'asset', 'parent', 'drop', 'preserve'),
  rule('node.parentId', 'node', 'nodes', 'parentId', 'node', 'parent', 'drop', 'preserve'),

  // 2. 镜头 / 轨道 / 事件 / 转场 / 音频实体 ID 引用（*Id）
  rule('event.shotId', 'event', 'events', 'shotId', 'shot', 'id', 'cascade', 'shift'),
  rule('event.shot', 'event', 'events', 'shot', 'shot', 'id', 'cascade', 'shift'),
  rule('event.trackId', 'event', 'events', 'trackId', 'track', 'id', 'drop', 'shift'),
  rule('shot.trackId', 'shot', 'shots', 'trackId', 'track', 'id', 'drop', 'preserve'),
  rule('shot.cameraId', 'shot', 'shots', 'cameraId', 'camera', 'id', 'drop', 'preserve'),
  rule('shot.assetId', 'shot', 'shots', 'assetId', 'asset', 'id', 'freeze', 'preserve'),
  rule('track.shotId', 'track', 'tracks', 'shotId', 'shot', 'id', 'drop', 'shift'),
  rule('track.busId', 'track', 'tracks', 'busId', 'bus', 'id', 'drop', 'preserve'),
  rule('audioTrack.shotId', 'audioTrack', 'audio.tracks', 'shotId', 'shot', 'id', 'drop', 'shift'),
  rule('audioTrack.trackId', 'audioTrack', 'audio.tracks', 'trackId', 'track', 'id', 'drop', 'shift'),
  rule('audioTrack.busId', 'audioTrack', 'audio.tracks', 'busId', 'bus', 'id', 'drop', 'preserve'),
  rule('audioTrack.assetId', 'audioTrack', 'audio.tracks', 'assetId', 'asset', 'id', 'freeze', 'preserve'),
  rule('narration.shotId', 'narration', 'audio.narration', 'shotId', 'shot', 'id', 'drop', 'shift'),
  rule('transition.fromShotId', 'transition', 'transitions', 'fromShotId', 'shot', 'id', 'cascade', 'anchor'),
  rule('transition.toShotId', 'transition', 'transitions', 'toShotId', 'shot', 'id', 'cascade', 'anchor'),
  rule('overlay.shotId', 'overlay', 'overlays', 'shotId', 'shot', 'id', 'drop', 'clamp'),
  rule('layer.shotId', 'layer', 'layers', 'shotId', 'shot', 'id', 'cascade', 'clamp'),
  rule('cue.shotId', 'cue', 'cues', 'shotId', 'shot', 'id', 'cascade', 'shift'),
  rule('cue.trackId', 'cue', 'cues', 'trackId', 'track', 'id', 'cascade', 'shift'),

  // 3. 资产 / 积木 / 色彩 / 风格 / 着色器 / 卡片引用（*Ref）
  rule('shot.assetRef', 'shot', 'shots', 'assetRef', 'asset', 'ref', 'freeze', 'preserve'),
  rule('shot.colorRef', 'shot', 'shots', 'colorRef', 'color', 'ref', 'freeze', 'preserve'),
  rule('shot.styleRef', 'shot', 'shots', 'styleRef', 'style', 'ref', 'freeze', 'preserve'),
  rule('shot.shaderRef', 'shot', 'shots', 'shaderRef', 'shader', 'ref', 'freeze', 'preserve'),
  rule('shot.cameraRef', 'shot', 'shots', 'cameraRef', 'camera', 'ref', 'drop', 'preserve'),
  rule('shot.overlayRef', 'shot', 'shots', 'overlayRef', 'overlay', 'ref', 'drop', 'clamp'),
  rule('shot.lutRef', 'shot', 'shots', 'lutRef', 'asset', 'ref', 'freeze', 'preserve'),
  rule('shotPack.ref', 'pack', 'shots[].packs', 'ref', 'pack', 'ref', 'freeze', 'preserve'),
  rule('shotPack.packRef', 'pack', 'shots[].packs', 'packRef', 'pack', 'ref', 'freeze', 'preserve'),
  rule('shotCard.cardRef', 'card', 'shots[].cards', 'cardRef', 'card', 'ref', 'freeze', 'preserve'),
  rule('shotCard.assetRef', 'card', 'shots[].cards', 'assetRef', 'asset', 'ref', 'freeze', 'preserve'),
  rule('shotOverlay.overlayRef', 'overlay', 'shots[].overlay', 'overlayRef', 'overlay', 'ref', 'drop', 'clamp'),
  rule('shotOverlay.assetRef', 'overlay', 'shots[].overlay', 'assetRef', 'asset', 'ref', 'freeze', 'preserve'),
  rule('track.assetRef', 'track', 'tracks', 'assetRef', 'asset', 'ref', 'freeze', 'preserve'),
  rule('track.audioRef', 'track', 'tracks', 'audioRef', 'asset', 'ref', 'freeze', 'preserve'),
  rule('audioTrack.audioRef', 'audioTrack', 'audio.tracks', 'audioRef', 'asset', 'ref', 'freeze', 'preserve'),
  rule('event.assetRef', 'event', 'events', 'assetRef', 'asset', 'ref', 'freeze', 'preserve'),
  rule('event.audioRef', 'event', 'events', 'audioRef', 'asset', 'ref', 'freeze', 'preserve'),
  rule('eventAudio.audioRef', 'event', 'events[].audio', 'audioRef', 'asset', 'ref', 'freeze', 'preserve'),
  rule('layer.assetRef', 'layer', 'layers', 'assetRef', 'asset', 'ref', 'freeze', 'preserve'),
  rule('layer.maskRef', 'layer', 'layers', 'maskRef', 'asset', 'ref', 'drop', 'preserve'),
  rule('overlay.assetRef', 'overlay', 'overlays', 'assetRef', 'asset', 'ref', 'freeze', 'preserve'),
  rule('overlay.styleRef', 'overlay', 'overlays', 'styleRef', 'style', 'ref', 'freeze', 'preserve'),
  rule('film.styleRef', 'film', '', 'styleRef', 'style', 'ref', 'freeze', 'preserve'),
  rule('film.colorRef', 'film', '', 'colorRef', 'color', 'ref', 'freeze', 'preserve'),

  // 4. 外部媒体 / 音频 / 脚本 / 字体链接（*Url）
  rule('asset.mediaUrl', 'asset', 'assets', 'mediaUrl', 'externalUrl', 'url', 'freeze', 'preserve'),
  rule('asset.sourceUrl', 'asset', 'assets', 'sourceUrl', 'externalUrl', 'url', 'freeze', 'preserve'),
  rule('shot.moduleUrl', 'shot', 'shots', 'moduleUrl', 'externalUrl', 'url', 'freeze', 'preserve'),
  rule('shot.mediaUrl', 'shot', 'shots', 'mediaUrl', 'externalUrl', 'url', 'freeze', 'preserve'),
  rule('audioTrack.audioUrl', 'audioTrack', 'audio.tracks', 'audioUrl', 'externalUrl', 'url', 'freeze', 'preserve'),
  rule('narration.audioUrl', 'narration', 'audio.narration', 'audioUrl', 'externalUrl', 'url', 'freeze', 'preserve'),
  rule('overlay.fontUrl', 'overlay', 'overlays', 'fontUrl', 'externalUrl', 'url', 'freeze', 'preserve'),
  rule('overlay.mediaUrl', 'overlay', 'overlays', 'mediaUrl', 'externalUrl', 'url', 'freeze', 'preserve'),
  rule('film.scriptUrl', 'film', '', 'scriptUrl', 'externalUrl', 'url', 'freeze', 'preserve'),
  rule('film.audioUrl', 'film', '', 'audioUrl', 'externalUrl', 'url', 'freeze', 'preserve'),
]);

export const COLLECTION_NAMESPACE_MAP = Object.freeze({
  shots: 'shot',
  tracks: 'track',
  'audio.tracks': 'audioTrack',
  'audio.narration': 'narration',
  events: 'event',
  assets: 'asset',
  overlays: 'overlay',
  transitions: 'transition',
  layers: 'layer',
  cues: 'cue',
  styles: 'style',
  packs: 'pack',
  cards: 'card',
  nodes: 'node',
  cameras: 'camera',
  buses: 'bus',
  colors: 'color',
  shaders: 'shader',
});

export function isReferenceFieldName(key) {
  return typeof key === 'string' && key !== 'id' && /(?:Id|Ref|Url)$/.test(key);
}

export function validateReferenceManifest(manifest = REF_MANIFEST) {
  if (!Array.isArray(manifest) || manifest.length === 0) {
    throw new CoreError({ code: 'INVALID_VALUE', path: '/refManifest', received: manifest, expected: '非空引用清单数组' });
  }
  const seenIds = new Set();
  for (let i = 0; i < manifest.length; i++) {
    const entry = manifest[i];
    const at = `/refManifest/${i}`;
    if (!plainRecord(entry)) {
      throw new CoreError({ code: 'INVALID_VALUE', path: at, received: entry, expected: '引用规则对象' });
    }
    for (const key of ['id', 'ownerNamespace', 'field', 'targetNamespace']) {
      if (typeof entry[key] !== 'string' || !entry[key].trim()) {
        throw new CoreError({ code: 'INVALID_VALUE', path: pointer(at, key), received: entry[key], expected: '非空字符串' });
      }
    }
    if (typeof entry.collectionPath !== 'string') {
      throw new CoreError({ code: 'INVALID_VALUE', path: pointer(at, 'collectionPath'), received: entry.collectionPath, expected: '字符串集合路径' });
    }
    if (seenIds.has(entry.id)) {
      throw new CoreError({ code: 'INVALID_VALUE', path: pointer(at, 'id'), received: entry.id, expected: '唯一规则标识' });
    }
    seenIds.add(entry.id);
    if (!VALID_REF_KINDS.includes(entry.kind)) {
      throw new CoreError({ code: 'INVALID_VALUE', path: pointer(at, 'kind'), received: entry.kind, expected: VALID_REF_KINDS.join(' | ') });
    }
    if (!VALID_ON_DELETE.includes(entry.onDelete)) {
      throw new CoreError({ code: 'INVALID_VALUE', path: pointer(at, 'onDelete'), received: entry.onDelete, expected: VALID_ON_DELETE.join(' | ') });
    }
    if (!VALID_ON_RETIME.includes(entry.onRetime)) {
      throw new CoreError({ code: 'INVALID_VALUE', path: pointer(at, 'onRetime'), received: entry.onRetime, expected: VALID_ON_RETIME.join(' | ') });
    }
  }
  return true;
}

function resolveCollectionOwners(doc, collectionPath) {
  if (!plainRecord(doc)) return [];
  if (collectionPath === '') {
    return [{ owner: doc, ownerPath: '', container: null, index: -1, scopeKey: '', ownerShotId: null, ownerTrackId: null }];
  }
  const segments = collectionPath.split('.');
  let states = [{ value: doc, path: '', scopeKey: '', ownerShotId: null, ownerTrackId: null }];
  for (let s = 0; s < segments.length; s++) {
    const raw = segments[s];
    const expandArray = raw.endsWith('[]');
    const key = expandArray ? raw.slice(0, -2) : raw;
    if (unsafeKey(key)) return [];
    const nextStates = [];
    for (const state of states) {
      if (!plainRecord(state.value) || !Object.hasOwn(state.value, key)) continue;
      const child = state.value[key];
      const childPath = pointer(state.path, key);
      if (expandArray) {
        if (!Array.isArray(child)) continue;
        for (let i = 0; i < child.length; i++) {
          const item = child[i];
          if (!plainRecord(item)) continue;
          const itemPath = pointer(childPath, i);
          const shotId = key === 'shots' && typeof item.id === 'string' ? item.id : state.ownerShotId;
          const trackId = key === 'tracks' && typeof item.id === 'string' ? item.id : state.ownerTrackId;
          nextStates.push({ value: item, path: itemPath, scopeKey: itemPath, ownerShotId: shotId, ownerTrackId: trackId });
        }
      } else {
        nextStates.push({ value: child, path: childPath, scopeKey: childPath, ownerShotId: state.ownerShotId, ownerTrackId: state.ownerTrackId });
      }
    }
    states = nextStates;
  }
  const owners = [];
  for (const state of states) {
    if (Array.isArray(state.value)) {
      for (let i = 0; i < state.value.length; i++) {
        const item = state.value[i];
        if (!plainRecord(item)) continue;
        const shotId = state.ownerShotId ?? (collectionPath === 'shots' && typeof item.id === 'string' ? item.id : (typeof item.shotId === 'string' ? item.shotId : (typeof item.shot === 'string' ? item.shot : null)));
        const trackId = state.ownerTrackId ?? ((collectionPath === 'tracks' || collectionPath === 'audio.tracks') ? (typeof item.id === 'string' ? item.id : (typeof item.bus === 'string' ? item.bus : null)) : (typeof item.trackId === 'string' ? item.trackId : null));
        owners.push({ owner: item, ownerPath: pointer(state.path, i), container: state.value, index: i, scopeKey: state.path, ownerShotId: shotId, ownerTrackId: trackId });
      }
    } else if (plainRecord(state.value)) {
      owners.push({ owner: state.value, ownerPath: state.path, container: null, index: -1, scopeKey: state.scopeKey, ownerShotId: state.ownerShotId, ownerTrackId: state.ownerTrackId });
    }
  }
  return owners;
}

export function extractEventDependency(atValue) {
  if (typeof atValue !== 'string') return null;
  const match = EVENT_DEP_RE.exec(atValue.trim());
  return match ? match[1] : null;
}

export function discoverReferences(doc, manifest = REF_MANIFEST) {
  if (!plainRecord(doc)) return [];
  const refs = [];
  for (const entry of manifest) {
    const owners = resolveCollectionOwners(doc, entry.collectionPath);
    for (const item of owners) {
      if (!Object.hasOwn(item.owner, entry.field)) continue;
      const value = item.owner[entry.field];
      if (typeof value !== 'string' || !value.trim()) continue;
      refs.push({
        ruleId: entry.id,
        path: pointer(item.ownerPath, entry.field),
        ownerPath: item.ownerPath,
        ownerId: typeof item.owner.id === 'string' ? item.owner.id : null,
        ownerNamespace: entry.ownerNamespace,
        collectionPath: entry.collectionPath,
        scopeKey: item.scopeKey,
        field: entry.field,
        value,
        targetNamespace: entry.targetNamespace,
        kind: entry.kind,
        onDelete: entry.onDelete,
        onRetime: entry.onRetime,
        ownerShotId: item.ownerShotId,
        ownerTrackId: item.ownerTrackId,
      });
    }
  }
  // 额外发现 FilmIR events[*].at 中的 event(id) 表达式依赖
  if (Array.isArray(doc.events)) {
    for (let i = 0; i < doc.events.length; i++) {
      const ev = doc.events[i];
      if (!plainRecord(ev)) continue;
      const depId = extractEventDependency(ev.at);
      if (!depId) continue;
      const ownerPath = pointer('/events', i);
      refs.push({
        ruleId: 'event.at.eventRef',
        path: pointer(ownerPath, 'at'),
        ownerPath,
        ownerId: typeof ev.id === 'string' ? ev.id : null,
        ownerNamespace: 'event',
        collectionPath: 'events',
        scopeKey: '/events',
        field: 'at',
        value: depId,
        targetNamespace: 'event',
        kind: 'parent',
        onDelete: 'freeze',
        onRetime: 'shift',
        ownerShotId: typeof ev.shotId === 'string' ? ev.shotId : (typeof ev.shot === 'string' ? ev.shot : null),
        ownerTrackId: typeof ev.trackId === 'string' ? ev.trackId : null,
      });
    }
  }
  return refs;
}

// 每份文档独立回溯共享资源的消费者，避免把变更前后的边拼成不存在的链。
export function* affectedResourceReferences(doc, manifest, changedResources) {
  const consumers = new Map();
  for (const ref of discoverReferences(doc, manifest)) {
    const key = `${ref.targetNamespace}::${ref.value}`;
    if (!consumers.has(key)) consumers.set(key, []);
    consumers.get(key).push(ref);
  }
  const pending = new Set(changedResources);
  for (const key of pending) {
    for (const ref of consumers.get(key) ?? []) {
      yield ref;
      if (ref.ownerNamespace === 'shot' || ref.ownerNamespace === 'track') continue;
      const id = ref.ownerNamespace === 'event' ? doc.events?.[ref.ownerPath.split('/')[2]]?.id : ref.ownerId;
      if (id) pending.add(`${ref.ownerNamespace}::${id}`);
    }
  }
}

export function validateParentCycles(doc, manifest = REF_MANIFEST, opts = {}) {
  if (!plainRecord(doc)) return true;
  const strictParentExists = opts.strictParentExists === true;
  const parentRules = manifest.filter(entry => entry.kind === 'parent');
  const graphs = new Map();

  const ensureGraph = scopeKey => {
    let graph = graphs.get(scopeKey);
    if (!graph) {
      graph = new Map();
      graphs.set(scopeKey, graph);
    }
    return graph;
  };

  for (const entry of parentRules) {
    const owners = resolveCollectionOwners(doc, entry.collectionPath);
    for (const item of owners) {
      const id = typeof item.owner.id === 'string' ? item.owner.id : null;
      if (!id) continue;
      const graphKey = `${item.scopeKey}::${entry.ownerNamespace}`;
      const graph = ensureGraph(graphKey);
      let node = graph.get(id);
      if (!node) {
        node = { id, path: item.ownerPath, edges: [] };
        graph.set(id, node);
      }
      if (Object.hasOwn(item.owner, entry.field) && typeof item.owner[entry.field] === 'string' && item.owner[entry.field].trim()) {
        node.edges.push({
          target: item.owner[entry.field],
          path: pointer(item.ownerPath, entry.field),
          code: 'INVALID_PARENT_CYCLE',
        });
      }
    }
  }

  // 合并 FilmIR events[*].at 的 event(id) 依赖边，确保事件环检测与父引用环检测完全一致
  if (Array.isArray(doc.events)) {
    const graph = ensureGraph('/events::event');
    for (let i = 0; i < doc.events.length; i++) {
      const ev = doc.events[i];
      if (!plainRecord(ev) || typeof ev.id !== 'string' || !ev.id.trim()) continue;
      let node = graph.get(ev.id);
      if (!node) {
        node = { id: ev.id, path: pointer('/events', i), edges: [] };
        graph.set(ev.id, node);
      }
      const depId = extractEventDependency(ev.at);
      if (depId) {
        node.edges.push({ target: depId, path: pointer(pointer('/events', i), 'at'), code: 'INVALID_EVENT_CYCLE' });
      }
    }
  }

  for (const graph of graphs.values()) {
    const color = new Map(); // 0/undefined = unvisited, 1 = visiting, 2 = done
    for (const startNode of graph.values()) {
      if (color.get(startNode.id) === 2) continue;
      const stack = [{ node: startNode, edgeIndex: 0 }];
      const pathIds = [startNode.id];
      color.set(startNode.id, 1);

      while (stack.length > 0) {
        const frame = stack[stack.length - 1];
        if (frame.edgeIndex >= frame.node.edges.length) {
          color.set(frame.node.id, 2);
          stack.pop();
          pathIds.pop();
          continue;
        }
        const edge = frame.node.edges[frame.edgeIndex++];
        const targetNode = graph.get(edge.target);
        if (!targetNode) {
          if (strictParentExists) {
            throw new CoreError({
              code: 'INVALID_UNKNOWN_PARENT_REF',
              path: edge.path,
              received: edge.target,
              expected: '同一命名空间内已存在的父节点标识',
            });
          }
          continue;
        }
        const targetColor = color.get(targetNode.id) ?? 0;
        if (targetColor === 1) {
          const cycleStart = pathIds.indexOf(targetNode.id);
          const cycle = pathIds.slice(cycleStart).concat(targetNode.id);
          throw new CoreError({
            code: edge.code,
            path: edge.path,
            received: cycle,
            expected: `无环父引用链路（检测到环 ${cycle.join(' -> ')}）`,
          });
        }
        if (targetColor === 0) {
          color.set(targetNode.id, 1);
          stack.push({ node: targetNode, edgeIndex: 0 });
          pathIds.push(targetNode.id);
        }
      }
    }
  }
  return true;
}

function deepClonePlain(value, depth = 0) {
  if (depth > 32) throw new CoreError({ code: 'INVALID_VALUE', path: '', expected: '嵌套深度 <= 32', received: depth });
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(item => deepClonePlain(item, depth + 1));
  const out = {};
  for (const key of Object.keys(value)) {
    if (unsafeKey(key)) continue;
    out[key] = deepClonePlain(value[key], depth + 1);
  }
  return out;
}

export function applyDeletePolicy(doc, targetNamespace, deletedId, manifest = REF_MANIFEST, opts = {}) {
  if (!plainRecord(doc)) {
    throw new CoreError({ code: 'INVALID_ARGUMENT', path: '', received: doc, expected: '文档对象' });
  }
  const working = opts.inPlace ? doc : deepClonePlain(doc);
  const refs = discoverReferences(working, manifest);
  const rootScopes = new Map(Object.entries(COLLECTION_NAMESPACE_MAP).map(([path, ns]) => [ns, `/${path.replaceAll('.', '/')}`]));
  const entityKey = (scope, ns, id) => JSON.stringify([scope, ns, id]);
  const targetKey = ref => entityKey(ref.kind === 'parent' && ref.ownerNamespace === ref.targetNamespace
    ? ref.scopeKey : rootScopes.get(ref.targetNamespace), ref.targetNamespace, ref.value);
  const first = entityKey(opts.scopeKey ?? rootScopes.get(targetNamespace), targetNamespace, deletedId);
  const deletedKeys = new Set([first]);
  const queue = [first];
  const cascadedPaths = new Set();

  for (const current of queue) {
    for (const ref of refs) {
      if (targetKey(ref) !== current) continue;
      if (cascadedPaths.has(ref.ownerPath)) continue;
      if (ref.onDelete === 'cascade' && ref.ownerPath) {
        cascadedPaths.add(ref.ownerPath);
        if (ref.ownerId) {
          const nextKey = entityKey(ref.scopeKey, ref.ownerNamespace, ref.ownerId);
          if (!deletedKeys.has(nextKey)) {
            deletedKeys.add(nextKey);
            queue.push(nextKey);
          }
        }
      }
    }
  }

  for (const ref of refs) {
    if (cascadedPaths.has(ref.ownerPath)) continue;
    if (ref.onDelete === 'freeze' && deletedKeys.has(targetKey(ref))) {
      throw new CoreError({
        code: 'INVALID_REFERENCE_FROZEN',
        path: ref.path,
        received: ref.value,
        expected: `目标 ${ref.targetNamespace}:${ref.value} 仍被冻结引用，解除引用后才可删除`,
      });
    }
  }

  const dropped = [];
  const cascaded = [];
  const drops = refs.filter(ref => ref.onDelete === 'drop' && !cascadedPaths.has(ref.ownerPath) && deletedKeys.has(targetKey(ref)));
  for (const path of cascadedPaths) opts.beforeRemove?.(path);
  for (const ref of drops) opts.beforeRemove?.(ref.path);
  const dropPaths = new Set(drops.map(ref => ref.path));
  for (const entry of manifest) {
    if (entry.onDelete !== 'drop') continue;
    for (const item of resolveCollectionOwners(working, entry.collectionPath)) {
      const path = pointer(item.ownerPath, entry.field);
      if (!dropPaths.delete(path)) continue;
      dropped.push({ path, targetNamespace: entry.targetNamespace, value: item.owner[entry.field] });
      delete item.owner[entry.field];
    }
  }

  const removalsByContainer = new Map();
  for (const entry of manifest) {
    if (entry.onDelete !== 'cascade') continue;
    const owners = resolveCollectionOwners(working, entry.collectionPath);
    for (const item of owners) {
      if (!item.container || !cascadedPaths.has(item.ownerPath)) continue;
      let indices = removalsByContainer.get(item.container);
      if (!indices) {
        indices = new Map();
        removalsByContainer.set(item.container, indices);
      }
      if (!indices.has(item.index)) {
        indices.set(item.index, { ownerPath: item.ownerPath, ownerNamespace: entry.ownerNamespace, ownerId: typeof item.owner.id === 'string' ? item.owner.id : null });
      }
    }
  }
  for (const [container, indexMap] of removalsByContainer.entries()) {
    const sorted = Array.from(indexMap.keys()).sort((a, b) => b - a);
    for (const idx of sorted) {
      container.splice(idx, 1);
      cascaded.push(indexMap.get(idx));
    }
  }

  return { doc: working, cascaded, dropped };
}
