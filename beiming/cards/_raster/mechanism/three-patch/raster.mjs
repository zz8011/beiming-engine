// TSL Node Hook 注册器：面向 Three.js WebGPURenderer / NodeMaterial 的幂等、可组合、可卸载节点挂钩机制。
// 零 GLSL 字符串替换，不触碰 material.onBeforeCompile。
import * as DefaultTHREE from 'three/webgpu';

export const PINNED_THREE_VERSION = '0.187.0';

export const SUPPORTED_NODE_SLOTS = Object.freeze([
  'colorNode',
  'opacityNode',
  'positionNode',
  'normalNode',
  'emissiveNode',
  'roughnessNode',
  'metalnessNode',
  'alphaTestNode',
  'aoNode',
  'envNode',
  'lightsNode',
  'maskNode',
  'depthNode',
  'outputNode',
  'fragmentNode',
  'vertexNode',
  'backdropNode',
  'backdropAlphaNode',
  'castShadowNode',
  'castShadowPositionNode',
  'receivedShadowNode',
  'receivedShadowPositionNode',
  'geometryNode',
  'contextNode',
  'mrtNode',
  'sizeNode',
  'scaleNode',
  'rotationNode',
]);

const SUPPORTED_SLOT_SET = new Set(SUPPORTED_NODE_SLOTS);
const materialRegistry = new WeakMap();
const mutatingMaterials = new WeakSet();

function badArg(message, ErrorType = TypeError) {
  return Object.assign(new ErrorType(message), { code: 'usage.bad-argument' });
}

function assertNotMutating(material, action) {
  if (mutatingMaterials.has(material)) {
    throw badArg(`cannot ${action} while a node hook apply() callback is executing on the same material`, Error);
  }
}

function requireVersion(version, allowed = [PINNED_THREE_VERSION]) {
  if (
    typeof version !== 'string'
    || !/^\d+\.\d+\.\d+$/.test(version)
    || !Array.isArray(allowed)
    || !allowed.includes(version)
  ) {
    throw badArg(`unsupported three version: ${version}`, RangeError);
  }
}

export function isNodeMaterial(material) {
  return Boolean(material && typeof material === 'object' && material.isNodeMaterial === true);
}

export function isTslNode(value) {
  return Boolean(value && typeof value === 'object' && value.isNode === true);
}

function assertNodeMaterial(material) {
  if (!isNodeMaterial(material)) {
    throw badArg('expected a three NodeMaterial instance (material.isNodeMaterial === true)');
  }
}

function assertValidSlot(material, slot) {
  if (typeof slot !== 'string' || !SUPPORTED_SLOT_SET.has(slot)) {
    throw badArg(`unsupported node hook slot: ${String(slot)}`, RangeError);
  }
  if (!(slot in material)) {
    throw badArg(`material "${material.type || 'NodeMaterial'}" does not expose slot "${slot}"`, RangeError);
  }
}

function assertValidId(id) {
  if (typeof id !== 'string' || id.trim().length === 0) {
    throw badArg('hook id must be a non-empty string');
  }
}

function normalizeHookSpec(material, spec) {
  if (!spec || typeof spec !== 'object') {
    throw badArg('hook specification must be an object');
  }
  const { id, slot, apply, order = 0, replace = false } = spec;
  assertValidId(id);
  assertValidSlot(material, slot);
  if (typeof apply !== 'function') {
    throw badArg(`hook "${id}" on slot "${slot}" requires an apply(prevNode, ctx) function`);
  }
  if (typeof order !== 'number' || !Number.isFinite(order)) {
    throw badArg(`hook "${id}" order must be a finite number`, RangeError);
  }
  return { id, slot, apply, order, replace: Boolean(replace) };
}

function getOrCreateMaterialState(material) {
  let state = materialRegistry.get(material);
  if (!state) {
    state = { slots: new Map(), nextSeq: 1 };
    materialRegistry.set(material, state);
  }
  return state;
}

function sortEntries(entries) {
  return [...entries].sort((a, b) => (a.order - b.order) || (a.seq - b.seq));
}

function evaluateChain(material, slot, baseNode, entries) {
  const ordered = sortEntries(entries);
  mutatingMaterials.add(material);
  try {
    let current = baseNode;
    for (let index = 0; index < ordered.length; index++) {
      const entry = ordered[index];
      const next = entry.apply(current, {
        material,
        slot,
        id: entry.id,
        baseNode,
        order: entry.order,
        index,
      });
      if (!isTslNode(next)) {
        throw badArg(`hook "${entry.id}" on slot "${slot}" must return a TSL Node`);
      }
      current = next;
    }
    return { ordered, resultNode: current };
  } finally {
    mutatingMaterials.delete(material);
  }
}

function removeSlotEntry(material, slot, id, expectedToken = null) {
  assertNotMutating(material, 'detach node hook');
  const state = materialRegistry.get(material);
  if (!state) return false;
  const slotState = state.slots.get(slot);
  if (!slotState) return false;
  const idx = slotState.entries.findIndex((e) => e.id === id);
  if (idx < 0) return false;
  if (expectedToken !== null && slotState.entries[idx].token !== expectedToken) return false;

  const remaining = slotState.entries.filter((_, i) => i !== idx);
  if (remaining.length === 0) {
    material[slot] = slotState.baseNode;
    state.slots.delete(slot);
    if (state.slots.size === 0) {
      materialRegistry.delete(material);
    }
    material.needsUpdate = true;
    return true;
  }

  const { ordered, resultNode } = evaluateChain(material, slot, slotState.baseNode, remaining);
  slotState.entries = ordered;
  material[slot] = resultNode;
  material.needsUpdate = true;
  return true;
}

/**
 * 在 NodeMaterial 指定槽位挂接一个具名 TSL Node Hook。
 * 同一 (slot, id) 重复挂载默认幂等（不重复叠加、不重建节点，返回句柄的 detach() 恒为 false）；
 * 传 replace: true 可原子替换，并生成新条目身份令牌使旧句柄失效。
 */
export function attachNodeHook(material, spec) {
  assertNodeMaterial(material);
  assertNotMutating(material, 'attach node hook');
  const { id, slot, apply, order, replace } = normalizeHookSpec(material, spec);

  const existingState = materialRegistry.get(material);
  const existingSlot = existingState?.slots.get(slot);
  const existingEntry = existingSlot?.entries.find((e) => e.id === id);

  if (existingEntry && !replace) {
    return {
      id,
      slot,
      attached: false,
      detach: () => false,
    };
  }

  const baseNode = existingSlot ? existingSlot.baseNode : material[slot];
  const seq = existingEntry ? existingEntry.seq : (existingState ? existingState.nextSeq : 1);
  const token = Symbol(id);
  const nextEntry = { id, slot, apply, order, seq, token };
  const candidateEntries = existingSlot
    ? [...existingSlot.entries.filter((e) => e.id !== id), nextEntry]
    : [nextEntry];

  // 先完整求值，失败时保持 material 与内部状态原样（原子性）。
  const { ordered, resultNode } = evaluateChain(material, slot, baseNode, candidateEntries);

  const state = getOrCreateMaterialState(material);
  if (!existingEntry) state.nextSeq = seq + 1;
  state.slots.set(slot, { baseNode, entries: ordered });
  material[slot] = resultNode;
  material.needsUpdate = true;

  return {
    id,
    slot,
    attached: true,
    detach: () => removeSlotEntry(material, slot, id, token),
  };
}

/**
 * 批量原子挂接多个 TSL Node Hook；任一挂接失败时自动回滚本批次已挂接的项。
 */
export function attachNodeHooks(material, hooks) {
  assertNodeMaterial(material);
  assertNotMutating(material, 'attach node hooks');
  if (!Array.isArray(hooks) || hooks.length === 0) {
    throw badArg('expected a non-empty hooks array');
  }
  const normalized = hooks.map((spec) => normalizeHookSpec(material, spec));
  const snapshots = new Map();
  for (const { slot } of normalized) {
    if (snapshots.has(slot)) continue;
    const state = materialRegistry.get(material);
    const slotState = state?.slots.get(slot);
    snapshots.set(slot, {
      hadSlot: Boolean(slotState),
      baseNode: slotState ? slotState.baseNode : material[slot],
      entries: slotState ? slotState.entries.map((e) => ({ ...e })) : [],
      currentNode: material[slot],
    });
  }
  const prevVersion = material.version;
  const results = [];
  try {
    for (const spec of normalized) {
      results.push(attachNodeHook(material, spec));
    }
  } catch (err) {
    const state = materialRegistry.get(material);
    for (const [slot, snap] of snapshots.entries()) {
      material[slot] = snap.currentNode;
      if (state) {
        if (snap.hadSlot) {
          state.slots.set(slot, { baseNode: snap.baseNode, entries: snap.entries });
        } else {
          state.slots.delete(slot);
        }
      }
    }
    if (state && state.slots.size === 0) {
      materialRegistry.delete(material);
    }
    material.version = prevVersion;
    throw err;
  }

  return {
    hooks: results,
    detach() {
      assertNotMutating(material, 'detach node hooks');
      let removed = 0;
      for (let i = results.length - 1; i >= 0; i--) {
        if (results[i].attached && results[i].detach()) removed++;
      }
      return removed;
    },
  };
}

/**
 * 按 id（及可选 slot）显式卸载挂钩；当槽位上最后一个挂钩卸载后精确还原原节点。
 */
export function detachNodeHook(material, id, slot) {
  assertNodeMaterial(material);
  assertValidId(id);
  if (slot !== undefined) assertValidSlot(material, slot);
  assertNotMutating(material, 'detach node hook');
  const state = materialRegistry.get(material);
  if (!state) return false;
  if (slot !== undefined) {
    return removeSlotEntry(material, slot, id);
  }
  let removed = false;
  for (const s of [...state.slots.keys()]) {
    if (removeSlotEntry(material, s, id)) removed = true;
  }
  return removed;
}

/**
 * 卸载指定 NodeMaterial 上全部挂钩并精确还原所有槽位原节点。
 */
export function detachAllNodeHooks(material) {
  assertNodeMaterial(material);
  assertNotMutating(material, 'detach all node hooks');
  const state = materialRegistry.get(material);
  if (!state) return 0;
  let removed = 0;
  for (const [slot, slotState] of state.slots.entries()) {
    removed += slotState.entries.length;
    material[slot] = slotState.baseNode;
  }
  materialRegistry.delete(material);
  if (removed > 0) material.needsUpdate = true;
  return removed;
}

/**
 * 返回指定 NodeMaterial（或指定槽位）当前按执行顺序排列的挂钩只读快照。
 */
export function listNodeHooks(material, slot) {
  assertNodeMaterial(material);
  if (slot !== undefined) assertValidSlot(material, slot);
  const state = materialRegistry.get(material);
  if (!state) return Object.freeze([]);
  const out = [];
  const slots = slot !== undefined ? [slot] : [...state.slots.keys()];
  for (const s of slots) {
    const slotState = state.slots.get(s);
    if (!slotState) continue;
    for (const e of slotState.entries) {
      out.push(Object.freeze({ id: e.id, slot: e.slot, order: e.order }));
    }
  }
  return Object.freeze(out);
}

/**
 * 面向光栅宿主的 create 工厂：核验 Three 版本并跟踪通过本句柄挂接的节点钩子，dispose 时一键清理还原。
 */
export function create(ctx = {}, { allowedVersions = [PINNED_THREE_VERSION] } = {}) {
  const THREE = ctx?.THREE ?? DefaultTHREE;
  const version = THREE?.REVISION !== undefined ? `0.${THREE.REVISION}.0` : undefined;
  requireVersion(version, allowedVersions);

  const owned = new Set();

  function track(material, handle) {
    if (!handle.attached) return handle;
    const origDetach = handle.detach;
    const rec = { material, wrapped: null };
    const wrapped = {
      ...handle,
      detach() {
        // 先执行底层卸载；若重入锁抛错，保留跟踪记录不丢失清理能力。
        const removed = origDetach();
        owned.delete(rec);
        return removed;
      },
    };
    rec.wrapped = wrapped;
    owned.add(rec);
    return wrapped;
  }

  return {
    attachNodeHook(material, spec) {
      return track(material, attachNodeHook(material, spec));
    },
    attachNodeHooks(material, hooks) {
      const batch = attachNodeHooks(material, hooks);
      const tracked = batch.hooks.map((h) => track(material, h));
      return {
        hooks: tracked,
        detach() {
          assertNotMutating(material, 'detach node hooks');
          let removed = 0;
          for (let i = tracked.length - 1; i >= 0; i--) {
            if (tracked[i].attached && tracked[i].detach()) removed++;
          }
          return removed;
        },
      };
    },
    detachNodeHook,
    detachAllNodeHooks,
    listNodeHooks,
    dispose() {
      // 批量释放前先检查所有关联材质的重入锁，命中时立即抛错且不清空任何 owned 记录。
      for (const rec of owned) {
        assertNotMutating(rec.material, 'dispose hook factory');
      }
      const list = [...owned];
      for (let i = list.length - 1; i >= 0; i--) {
        list[i].wrapped.detach();
      }
    },
  };
}
