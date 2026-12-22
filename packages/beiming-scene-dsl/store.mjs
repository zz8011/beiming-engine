// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { applyJsonPatch, canonicalJson, computeSnapshotId, deepClonePlain, SceneDslError, validateSceneIr } from './ir-validator.mjs';
import { compileSceneToTsl } from './tsl-compiler.mjs';

const SNAP_ID_RE = /^snap_[0-9a-f]{64}$/;
const deepFreeze = (v) => {
  if (v !== null && typeof v === 'object' && !Object.isFrozen(v)) { Object.values(v).forEach(deepFreeze); Object.freeze(v); }
  return v;
};
const assertSnapId = (id) => (typeof id === 'string' && SNAP_ID_RE.test(id)) ? id : (() => { throw new SceneDslError('SNAP_ID', `Invalid snapshot_id: ${String(id)}`); })();

function atomicWriteJson(targetPath, data) {
  const tmp = `${targetPath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, data, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, targetPath);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch { /* ignore cleanup miss */ }
    throw new SceneDslError('STORE_IO', `Failed persisting snapshot: ${err.message}`);
  }
}

export function createSceneStore(options = {}) {
  const persistDir = options.persistDir ?? null;
  if (persistDir !== null) {
    if (typeof persistDir !== 'string' || !persistDir.length) throw new SceneDslError('STORE_CONFIG', 'persistDir must be a non-empty string');
    try { fs.mkdirSync(persistDir, { recursive: true }); }
    catch (err) { throw new SceneDslError('STORE_IO', `Unreadable snapshot store: ${err.message}`); }
  }
  const snapshots = new Map();
  let currentId = null;

  const snapPath = (id) => {
    const base = path.resolve(persistDir);
    const full = path.resolve(base, `${id}.json`);
    if (!full.startsWith(`${base}${path.sep}`)) throw new SceneDslError('SNAP_ID', 'Snapshot path escape blocked');
    return full;
  };
  const writeHead = (id) => { if (persistDir) atomicWriteJson(path.resolve(persistDir, 'HEAD.json'), JSON.stringify({ current: id })); };
  const loadSnapshot = (id) => {
    assertSnapId(id);
    if (snapshots.has(id)) return snapshots.get(id);
    const file = persistDir ? snapPath(id) : null;
    if (!file || !fs.existsSync(file)) throw new SceneDslError('SNAP_NOT_FOUND', `Unknown snapshot_id: ${id}`);
    let parsed;
    try { parsed = JSON.parse(fs.readFileSync(file, 'utf8')); }
    catch (err) { throw new SceneDslError('SNAP_CORRUPT', `Corrupt snapshot ${id}: ${err.message}`); }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || parsed.snapshot_id !== id) throw new SceneDslError('SNAP_CORRUPT', `Snapshot id mismatch: ${id}`);
    if (parsed.parent_id !== null && parsed.parent_id !== undefined && (typeof parsed.parent_id !== 'string' || !SNAP_ID_RE.test(parsed.parent_id))) throw new SceneDslError('SNAP_CORRUPT', `Invalid parent_id in ${id}`);
    const ir = deepClonePlain(parsed.ir);
    const { tokens } = validateSceneIr(ir);
    if (computeSnapshotId(ir) !== id) throw new SceneDslError('SNAP_CORRUPT', `Snapshot checksum mismatch: ${id}`);
    const entry = Object.freeze({ id, parentId: parsed.parent_id ?? null, ir: deepFreeze(ir), tsl: compileSceneToTsl(ir), tokens });
    snapshots.set(id, entry);
    return entry;
  };
  const view = (e) => ({ snapshot_id: e.id, parent_id: e.parentId, ir: deepClonePlain(e.ir), tsl: e.tsl, tokens: e.tokens, hash: e.id.slice(5) });
  const commit = (ir, parentId) => {
    const clean = deepClonePlain(ir);
    const { tokens } = validateSceneIr(clean);
    const id = computeSnapshotId(clean);
    const existing = snapshots.get(id);
    const entry = existing ?? Object.freeze({ id, parentId, ir: deepFreeze(clean), tsl: compileSceneToTsl(clean), tokens });
    if (persistDir) {
      const file = snapPath(entry.id);
      if (!fs.existsSync(file)) atomicWriteJson(file, JSON.stringify({ snapshot_id: entry.id, parent_id: entry.parentId, ir: entry.ir }));
      writeHead(entry.id);
    }
    if (!existing) snapshots.set(id, entry);
    currentId = id;
    return view(entry);
  };

  return {
    sceneCreate: (ir) => commit(ir, null),
    scenePatch: (snapshotId, jsonPatch) => commit(applyJsonPatch(loadSnapshot(snapshotId).ir, jsonPatch), snapshotId),
    sceneRollback: (snapshotId) => { const e = loadSnapshot(snapshotId); writeHead(e.id); currentId = e.id; return view(e); },
    sceneGet: (snapshotId) => view(loadSnapshot(snapshotId)),
    getCurrentSnapshotId: () => currentId,
    listSnapshots: () => [...snapshots.keys()],
    digestOf: (ir) => canonicalJson(ir),
  };
}

const defaultStore = createSceneStore();
export const sceneCreate = (ir) => defaultStore.sceneCreate(ir);
export const scenePatch = (snapshotId, jsonPatch) => defaultStore.scenePatch(snapshotId, jsonPatch);
export const sceneRollback = (snapshotId) => defaultStore.sceneRollback(snapshotId);
export const sceneGet = (snapshotId) => defaultStore.sceneGet(snapshotId);
