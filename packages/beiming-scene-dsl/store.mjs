// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { applyJsonPatch, canonicalJson, computeSnapshotId, deepClonePlain, SceneDslError, validateSceneIr } from './ir-validator.mjs';
import { compileSceneToTsl } from './tsl-compiler.mjs';

const SNAP_ID_RE = /^snap_[0-9a-f]{64}$/, SNAP_FILE_RE = /^(snap_[0-9a-f]{64})\.json$/;
const REPLACE_ERRS = new Set(['EPERM', 'EEXIST', 'EACCES']);
const deepFreeze = (v) => (v !== null && typeof v === 'object' && !Object.isFrozen(v) ? (Object.values(v).forEach(deepFreeze), Object.freeze(v)) : v);
const assertSnapId = (id) => (typeof id === 'string' && SNAP_ID_RE.test(id)) ? id : (() => { throw new SceneDslError('SNAP_ID', `Invalid snapshot_id: ${String(id)}`); })();
const corrupt = (msg) => { throw new SceneDslError('SNAP_CORRUPT', msg); };
const unlinkQuiet = (p, fsImpl = fs) => { try { fsImpl.unlinkSync(p); } catch { /* ignore cleanup miss */ } };

function rejectSymlink(file, code = 'SNAP_ID') {
  let st;
  try { st = fs.lstatSync(file); } catch (err) { if (err?.code === 'ENOENT') return; throw new SceneDslError(code, `Unreadable path ${path.basename(file)}: ${err.message}`); }
  if (st.isSymbolicLink()) throw new SceneDslError(code, `Symlink escape blocked: ${path.basename(file)}`);
}

export function resolveSnapshotPath(persistDir, id, pathImpl = path) {
  assertSnapId(id);
  const fileName = `${id}.json`, base = pathImpl.resolve(persistDir), full = pathImpl.resolve(base, fileName), rel = pathImpl.relative(base, full);
  if (!rel || rel.startsWith('..') || pathImpl.isAbsolute(rel) || pathImpl.basename(full) !== fileName) throw new SceneDslError('SNAP_ID', 'Snapshot path escape blocked');
  return full;
}

export function atomicWriteJson(targetPath, data, fsImpl = fs) {
  const tmp = `${targetPath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`, bak = `${targetPath}.${process.pid}.${randomBytes(6).toString('hex')}.bak`;
  let movedOld = false;
  try {
    fsImpl.writeFileSync(tmp, data, { encoding: 'utf8', mode: 0o600 });
    try { fsImpl.renameSync(tmp, targetPath); }
    catch (err) {
      if (!REPLACE_ERRS.has(err?.code) || !fsImpl.existsSync(targetPath)) throw err;
      fsImpl.renameSync(targetPath, bak); movedOld = true;
      fsImpl.renameSync(tmp, targetPath); unlinkQuiet(bak, fsImpl);
    }
  } catch (err) {
    if (movedOld && !fsImpl.existsSync(targetPath) && fsImpl.existsSync(bak)) { try { fsImpl.renameSync(bak, targetPath); } catch { /* keep bak */ } }
    unlinkQuiet(tmp, fsImpl);
    throw new SceneDslError('STORE_IO', `Failed persisting snapshot: ${err.message}`);
  }
}

function parseSnapshot(id, rawText) {
  let parsed, ir, tokens;
  try { parsed = JSON.parse(rawText); } catch (err) { corrupt(`Corrupt snapshot ${id}: ${err.message}`); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || parsed.snapshot_id !== id) corrupt(`Snapshot id mismatch: ${id}`);
  if (parsed.parent_id !== null && parsed.parent_id !== undefined && (typeof parsed.parent_id !== 'string' || !SNAP_ID_RE.test(parsed.parent_id) || parsed.parent_id === id)) corrupt(`Invalid parent_id in ${id}`);
  try { ir = deepClonePlain(parsed.ir); ({ tokens } = validateSceneIr(ir)); } catch (err) { corrupt(`Invalid IR in snapshot ${id} (${err.code ?? 'ERR'}): ${err.message}`); }
  if (computeSnapshotId(ir) !== id) corrupt(`Snapshot checksum mismatch: ${id}`);
  return Object.freeze({ id, parentId: parsed.parent_id ?? null, ir: deepFreeze(ir), tsl: compileSceneToTsl(ir), tokens });
}

export function createSceneStore(options = {}) {
  const persistDir = options.persistDir ?? null;
  if (persistDir !== null) {
    if (typeof persistDir !== 'string' || !persistDir.length) throw new SceneDslError('STORE_CONFIG', 'persistDir must be a non-empty string');
    try { fs.mkdirSync(persistDir, { recursive: true }); } catch (err) { throw new SceneDslError('STORE_IO', `Unreadable snapshot store: ${err.message}`); }
  }
  const snapshots = new Map();
  let currentId = null;
  const snapPath = (id) => { const full = resolveSnapshotPath(persistDir, id); rejectSymlink(full, 'SNAP_ID'); return full; };
  const headPath = () => { const full = path.resolve(persistDir, 'HEAD.json'); rejectSymlink(full, 'SNAP_CORRUPT'); return full; };
  const writeHead = (id) => { if (persistDir) atomicWriteJson(headPath(), JSON.stringify({ current: id })); };
  const loadSnapshot = (id) => {
    assertSnapId(id);
    if (snapshots.has(id)) return snapshots.get(id);
    const file = persistDir ? snapPath(id) : null;
    if (!file || !fs.existsSync(file)) throw new SceneDslError('SNAP_NOT_FOUND', `Unknown snapshot_id: ${id}`);
    let raw;
    try { raw = fs.readFileSync(file, 'utf8'); } catch (err) { corrupt(`Unreadable snapshot ${id}: ${err.message}`); }
    const entry = parseSnapshot(id, raw);
    snapshots.set(id, entry);
    return entry;
  };
  if (persistDir) {
    let entries;
    try { entries = fs.readdirSync(persistDir); } catch (err) { throw new SceneDslError('STORE_IO', `Cannot scan snapshot store: ${err.message}`); }
    for (const name of entries) { const m = SNAP_FILE_RE.exec(name); if (m) loadSnapshot(m[1]); }
    for (const e of snapshots.values()) if (e.parentId !== null && (e.parentId === e.id || !snapshots.has(e.parentId))) corrupt(`Dangling parent_id ${e.parentId} in ${e.id}`);
    const hp = headPath();
    if (fs.existsSync(hp)) {
      let head;
      try { head = JSON.parse(fs.readFileSync(hp, 'utf8')); } catch (err) { corrupt(`Corrupt HEAD.json: ${err.message}`); }
      if (!head || typeof head !== 'object' || Array.isArray(head) || typeof head.current !== 'string' || !SNAP_ID_RE.test(head.current)) corrupt('Invalid HEAD.json payload');
      try { loadSnapshot(head.current); } catch (err) { corrupt(`HEAD.json points to missing/corrupt snapshot ${head.current}: ${err.message}`); }
      currentId = head.current;
    }
  }
  const view = (e) => ({ snapshot_id: e.id, parent_id: e.parentId, ir: deepClonePlain(e.ir), tsl: e.tsl, tokens: e.tokens, hash: e.id.slice(5) });
  const commit = (ir, parentId) => {
    const clean = deepClonePlain(ir), { tokens } = validateSceneIr(clean), id = computeSnapshotId(clean), prev = snapshots.get(id);
    const nextParent = parentId === id ? (prev ? prev.parentId : null) : parentId;
    const entry = Object.freeze({ id, parentId: nextParent, ir: prev ? prev.ir : deepFreeze(clean), tsl: prev ? prev.tsl : compileSceneToTsl(clean), tokens: prev ? prev.tokens : tokens });
    if (persistDir) { atomicWriteJson(snapPath(entry.id), JSON.stringify({ snapshot_id: entry.id, parent_id: entry.parentId, ir: entry.ir })); writeHead(entry.id); }
    snapshots.set(id, entry);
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
