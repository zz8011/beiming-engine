// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
// Zero-dependency deterministic static GLB v2 gate (Node >= 22 built-ins only).

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { resolveBudget } from './budgets.mjs';
import { detectZFighting } from './z-fighting.mjs';

const GLB_MAGIC = 0x46546c67, CHUNK_JSON = 0x4e4f534a, CHUNK_BIN = 0x004e4942, MAX_GLB_BYTES = 128 * 1024 * 1024, MAX_JSON_CHUNK_BYTES = 16 * 1024 * 1024;
const MAX_LIST = 5, MAX_ITEM_LEN = 36, MAX_JSON_CHARS = 1200, EPS_AREA2 = 1e-12, EPS_WELD = 1e5, MAX_INSTANCES = 4096;
const LIST_KEYS = ['z_fighting_pairs', 'missing_pbr_channels', 'console_webgpu_errors', 'failures'];
const TEX_SLOTS = ['baseColorTexture', 'metallicRoughnessTexture', 'normalTexture', 'occlusionTexture', 'emissiveTexture'];
const validByteStride = bs => Number.isInteger(bs) && bs >= 4 && bs <= 252 && bs % 4 === 0;
const optUInt = v => (v === undefined ? 0 : Number.isSafeInteger(v) && v >= 0 ? v : -1);
const round = (v, d = 2) => (Number.isFinite(v) ? Number(v.toFixed(d)) : 0);
const clampStr = (s, n = MAX_ITEM_LEN) => { const c = String(s).replace(/[\p{Cc}\r\n\t]+/gu, ' ').trim(); return c.length > n ? `${c.slice(0, Math.max(1, n - 1))}…` : c; };
const capList = (items, limit = MAX_LIST, len = MAX_ITEM_LEN) => { const u = [...new Set((items || []).map(x => clampStr(x, len)).filter(Boolean))].sort(); return u.length <= limit ? u : [...u.slice(0, limit), `...(+${u.length - limit})`]; };
export function compactGateResult(raw) {
  const out = {
    pass: Boolean(raw.pass), profile: clampStr(raw.profile ?? 'unknown', 32), triangles: Math.max(0, Math.trunc(raw.triangles || 0)), draw_calls: Math.max(0, Math.trunc(raw.draw_calls || 0)),
    vram_mb: Math.max(0, round(raw.vram_mb || 0, 2)), glb_gzip_mb: Math.max(0, round(raw.glb_gzip_mb || 0, 3)), non_manifold_edges: Math.max(0, Math.trunc(raw.non_manifold_edges || 0)),
    flipped_normals_pct: Math.min(100, Math.max(0, round(raw.flipped_normals_pct || 0, 2))), z_fighting_pairs: capList(raw.z_fighting_pairs), missing_pbr_channels: capList(raw.missing_pbr_channels),
    console_webgpu_errors: capList(raw.console_webgpu_errors), frame_p95_ms: raw.frame_p95_ms == null ? null : Math.max(0, round(raw.frame_p95_ms, 2)),
    ground_contact_err_mm: raw.ground_contact_err_mm == null ? null : Math.max(0, round(raw.ground_contact_err_mm, 2)), failures: capList(raw.failures),
  };
  let len = MAX_ITEM_LEN;
  while (JSON.stringify(out).length > MAX_JSON_CHARS && len > 8) { len -= 4; for (const k of LIST_KEYS) out[k] = out[k].map(v => clampStr(v, len)); }
  while (JSON.stringify(out).length > MAX_JSON_CHARS) {
    const k = LIST_KEYS.reduce((a, b) => (out[b].length > out[a].length ? b : a));
    if (out[k].length <= 1) break;
    out[k].pop(); const m = /^\.\.\.\(\+(\d+)\)$/.exec(out[k][out[k].length - 1]); out[k][out[k].length - 1] = `...(+${m ? Number(m[1]) + 1 : 2})`;
  }
  return out;
}
const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const failClosed = (profile, code, extra = {}) => compactGateResult({ pass: false, profile, ...extra, failures: [code, ...(extra.failures || [])] });
const isEscaping = (root, target) => { const rel = path.relative(root, target); return rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel); };
function resolveSafePath(filePath, allowedRoot) {
  if (typeof filePath !== 'string' || !filePath.trim() || filePath.includes('\0')) return { error: 'INVALID_PATH' };
  const resolved = path.resolve(filePath); let realRoot = null, realParent;
  if (allowedRoot !== undefined || !path.isAbsolute(filePath)) {
    const rawRoot = allowedRoot !== undefined ? allowedRoot : process.cwd();
    if (typeof rawRoot !== 'string' || !rawRoot.trim() || rawRoot.includes('\0')) return { error: 'INVALID_PATH' };
    const lexRoot = path.resolve(rawRoot); if (isEscaping(lexRoot, resolved)) return { error: 'PATH_ESCAPE' };
    try { realRoot = fs.realpathSync(lexRoot); } catch { return { error: 'INVALID_PATH' }; }
  }
  try { realParent = fs.realpathSync(path.dirname(resolved)); } catch (e) { return { error: e?.code === 'ENOENT' ? 'FILE_NOT_FOUND' : 'READ_ERROR' }; }
  const target = path.join(realParent, path.basename(resolved));
  return realRoot !== null && isEscaping(realRoot, target) ? { error: 'PATH_ESCAPE' } : { path: target };
}
function readSafeGlb(target) {
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0);
  if (!fs.constants.O_NOFOLLOW) { try { if (fs.lstatSync(target).isSymbolicLink()) return { error: 'PATH_ESCAPE' }; } catch (e) { return { error: e?.code === 'ENOENT' ? 'FILE_NOT_FOUND' : 'READ_ERROR' }; } }
  let fd;
  try { fd = fs.openSync(target, flags); } catch (e) {
    const c = e?.code;
    if (c === 'ENOENT' || c === 'ELOOP' || c === 'EMLINK' || c === 'EISDIR') return { error: c === 'ENOENT' ? 'FILE_NOT_FOUND' : c === 'EISDIR' ? 'NOT_A_FILE' : 'PATH_ESCAPE' };
    if (c === 'EPERM' || c === 'EACCES') { try { if (fs.lstatSync(target).isDirectory()) return { error: 'NOT_A_FILE' }; } catch { return { error: 'READ_ERROR' }; } }
    return { error: 'READ_ERROR' };
  }
  try {
    const st = fs.fstatSync(fd); if (!st.isFile()) return { error: 'NOT_A_FILE' };
    if (st.size === 0 || st.size > MAX_GLB_BYTES) return { error: st.size === 0 ? 'EMPTY_FILE' : 'GLB_TOO_LARGE' };
    const chunks = [], buf = Buffer.allocUnsafe(Math.min(65536, st.size + 1)), cap = MAX_GLB_BYTES + 1; let total = 0;
    for (let n; (n = fs.readSync(fd, buf, 0, Math.min(buf.length, cap - total), null)) > 0;) { total += n; if (total > MAX_GLB_BYTES) return { error: 'GLB_TOO_LARGE' }; chunks.push(Buffer.from(buf.subarray(0, n))); }
    return total === 0 ? { error: 'EMPTY_FILE' } : { raw: chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, total) };
  } catch { return { error: 'READ_ERROR' }; } finally { fs.closeSync(fd); }
}
function extractGlbChunks(buf) {
  if (buf.byteLength < 12) return { fatal: 'GLB_HEADER_TRUNCATED' };
  if (buf.readUInt32LE(0) !== GLB_MAGIC || buf.readUInt32LE(4) !== 2) return { fatal: buf.readUInt32LE(0) !== GLB_MAGIC ? 'GLB_BAD_MAGIC' : 'GLB_BAD_VERSION' };
  const declared = buf.readUInt32LE(8), limit = Math.min(declared, buf.byteLength), errors = [];
  if (declared !== buf.byteLength) errors.push('GLB_LENGTH_MISMATCH'); if (declared % 4 !== 0) errors.push('GLB_UNALIGNED_LENGTH');
  let off = 12, gltf = null, bin = null, idx = 0;
  while (off < limit) {
    if (off + 8 > limit) { errors.push('GLB_CHUNK_HEADER_TRUNCATED'); break; }
    const len = buf.readUInt32LE(off), type = buf.readUInt32LE(off + 4); off += 8;
    if (len % 4 !== 0) errors.push('GLB_CHUNK_UNALIGNED');
    if (off + len > limit) { errors.push('GLB_CHUNK_OVERFLOW'); break; }
    if (idx === 0 && type !== CHUNK_JSON) errors.push('GLB_FIRST_CHUNK_NOT_JSON');
    else if (type === CHUNK_JSON) {
      if (gltf !== null) errors.push('GLB_DUPLICATE_JSON_CHUNK');
      else if (len > MAX_JSON_CHUNK_BYTES) return { fatal: 'GLB_JSON_TOO_LARGE' };
      else try { gltf = JSON.parse(buf.subarray(off, off + len).toString('utf8')); } catch { return { fatal: 'GLB_INVALID_JSON' }; }
    } else if (type === CHUNK_BIN) { if (bin !== null) errors.push('GLB_DUPLICATE_BIN_CHUNK'); bin = buf.subarray(off, off + len); }
    off += len; idx++;
  }
  if (!isObj(gltf)) return { fatal: 'GLB_MISSING_JSON_CHUNK' };
  if (gltf.asset?.version !== '2.0') errors.push('GLTF_BAD_VERSION');
  return { gltf, bin: bin || Buffer.alloc(0), errors };
}
function checkManifold(verts, indices) {
  const edgeMap = new Map(); let signedVol6 = 0, boundaryEdges = 0, nonManifoldEdges = 0, windingConflicts = 0;
  for (let t = 0; t < indices.length; t += 3) {
    const a = indices[t], b = indices[t + 1], c = indices[t + 2], ax = verts[a * 3], ay = verts[a * 3 + 1], az = verts[a * 3 + 2], bx = verts[b * 3], by = verts[b * 3 + 1], bz = verts[b * 3 + 2], cx = verts[c * 3], cy = verts[c * 3 + 1], cz = verts[c * 3 + 2];
    const tv = ax * (by * cz - bz * cy) + ay * (bz * cx - bx * cz) + az * (bx * cy - by * cx);
    signedVol6 += tv;
    if (!Number.isFinite(tv) || !Number.isFinite(signedVol6)) signedVol6 = NaN;
    for (const [u, v] of [[a, b], [b, c], [c, a]]) {
      if (u === v) continue;
      const key = u < v ? `${u}_${v}` : `${v}_${u}`; let map = edgeMap.get(key);
      if (!map) edgeMap.set(key, map = new Map());
      map.set(t, u < v);
    }
  }
  for (const map of edgeMap.values()) {
    if (map.size === 1) boundaryEdges++; else if (map.size === 2) { const [d0, d1] = map.values(); if (d0 === d1) windingConflicts++; } else nonManifoldEdges++;
  }
  return { boundaryEdges, nonManifoldEdges, windingConflicts, signedVolume: signedVol6 / 6 };
}
function mat4Mul(a, b) {
  const o = new Float64Array(16); for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) o[c * 4 + r] = a[r] * b[c * 4] + a[4 + r] * b[c * 4 + 1] + a[8 + r] * b[c * 4 + 2] + a[12 + r] * b[c * 4 + 3]; return o;
}
const isVec = (v, n) => Array.isArray(v) && v.length === n && v.every(x => typeof x === 'number' && Number.isFinite(x));
function nodeMatrix(n) {
  if (n.matrix !== undefined) {
    if (!isVec(n.matrix, 16) || n.matrix[3] !== 0 || n.matrix[7] !== 0 || n.matrix[11] !== 0 || n.matrix[15] !== 1) return null;
    return Float64Array.from(n.matrix);
  }
  if ((n.translation !== undefined && !isVec(n.translation, 3)) || (n.rotation !== undefined && (!isVec(n.rotation, 4) || !Number.isFinite(Math.hypot(...n.rotation)) || Math.hypot(...n.rotation) < 1e-12)) || (n.scale !== undefined && !isVec(n.scale, 3))) return null;
  const [tx = 0, ty = 0, tz = 0] = n.translation || [], [qx = 0, qy = 0, qz = 0, qw = 1] = n.rotation || [], [sx = 1, sy = 1, sz = 1] = n.scale || [];
  const xx = qx * qx, yy = qy * qy, zz = qz * qz, xy = qx * qy, xz = qx * qz, yz = qy * qz, wx = qw * qx, wy = qw * qy, wz = qw * qz;
  const out = Float64Array.from([(1 - 2 * (yy + zz)) * sx, 2 * (xy + wz) * sx, 2 * (xz - wy) * sx, 0, 2 * (xy - wz) * sy, (1 - 2 * (xx + zz)) * sy, 2 * (yz + wx) * sy, 0, 2 * (xz + wy) * sz, 2 * (yz - wx) * sz, (1 - 2 * (xx + yy)) * sz, 0, tx, ty, tz, 1]);
  return out.every(Number.isFinite) ? out : null;
}
function normalMatrix3(m) {
  const c00 = m[5] * m[10] - m[9] * m[6], c01 = -(m[4] * m[10] - m[8] * m[6]), c02 = m[4] * m[9] - m[8] * m[5], det = m[0] * c00 + m[1] * c01 + m[2] * c02;
  if (!Number.isFinite(det)) return null;
  if (Math.abs(det) < 1e-12) return [1, 0, 0, 0, 1, 0, 0, 0, 1];
  const s = 1 / det;
  const nm = [c00 * s, c01 * s, c02 * s, -(m[1] * m[10] - m[9] * m[2]) * s, (m[0] * m[10] - m[8] * m[2]) * s, -(m[0] * m[9] - m[8] * m[1]) * s, (m[1] * m[6] - m[5] * m[2]) * s, -(m[0] * m[6] - m[4] * m[2]) * s, (m[0] * m[5] - m[4] * m[1]) * s];
  return nm.every(Number.isFinite) ? nm : null;
}
function collectInstances(gltf) {
  const isIdx = (v, n) => Number.isInteger(v) && v >= 0 && v < n, out = [], visited = new Set(), id = Float64Array.from([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]); let invalid = false, limit = false;
  if ((gltf.nodes !== undefined && !Array.isArray(gltf.nodes)) || (gltf.meshes !== undefined && !Array.isArray(gltf.meshes)) || (gltf.scenes !== undefined && !Array.isArray(gltf.scenes))) return { instances: out, invalid: true, limit };
  const nodes = gltf.nodes || [], meshes = gltf.meshes || [], scenes = gltf.scenes || [];
  const walk = (idx, pm) => {
    if (invalid || limit) return;
    if (!isIdx(idx, nodes.length) || visited.has(idx) || !isObj(nodes[idx])) { invalid = true; return; }
    visited.add(idx);
    const n = nodes[idx], lm = nodeMatrix(n);
    if (!lm) { invalid = true; return; }
    const m = mat4Mul(pm, lm);
    if (!m.every(Number.isFinite)) { invalid = true; return; }
    if (n.mesh !== undefined) { if (!isIdx(n.mesh, meshes.length)) { invalid = true; return; } if (out.length >= MAX_INSTANCES) { limit = true; return; } out.push({ meshIdx: n.mesh, matrix: m }); }
    if (n.children !== undefined) { if (!Array.isArray(n.children)) { invalid = true; return; } for (const c of n.children) walk(c, m); }
  };
  if (gltf.scene !== undefined && !isIdx(gltf.scene, scenes.length)) invalid = true;
  else if (scenes.length > 0) { const sc = scenes[gltf.scene ?? 0]; if (!isObj(sc) || (sc.nodes !== undefined && !Array.isArray(sc.nodes))) invalid = true; else for (const r of sc.nodes || []) walk(r, id); }
  else if (nodes.length > 0) for (let i = 0; i < nodes.length; i++) walk(i, id);
  else for (let i = 0; i < meshes.length; i++) { if (out.length >= MAX_INSTANCES) { limit = true; break; } out.push({ meshIdx: i, matrix: id }); }
  return { instances: out, invalid, limit };
}
const readComp = (bin, o, ct, norm) => ct === 5126 ? bin.readFloatLE(o) : ct === 5125 ? bin.readUInt32LE(o) : ct === 5123 ? (norm ? bin.readUInt16LE(o) / 65535 : bin.readUInt16LE(o)) : ct === 5122 ? (norm ? Math.max(bin.readInt16LE(o) / 32767, -1) : bin.readInt16LE(o)) : ct === 5121 ? (norm ? bin.readUInt8(o) / 255 : bin.readUInt8(o)) : (norm ? Math.max(bin.readInt8(o) / 127, -1) : bin.readInt8(o));
function readAccessor(gltf, bin, accIdx, wantType, allowedTypes, forIndices = false) {
  if (!Array.isArray(gltf.accessors) || !Array.isArray(gltf.bufferViews)) return { error: 'INVALID_GLTF_CONTAINER' };
  const acc = Number.isInteger(accIdx) ? gltf.accessors[accIdx] : null, bv = isObj(acc) && Number.isInteger(acc.bufferView) ? gltf.bufferViews[acc.bufferView] : null;
  if (!isObj(acc) || !isObj(bv) || !Number.isSafeInteger(acc.count) || acc.count < 1 || (wantType && acc.type !== wantType)) return null;
  if (acc.sparse !== undefined) return { error: 'UNSUPPORTED_SPARSE_ACCESSOR' };
  const buf0 = Array.isArray(gltf.buffers) ? gltf.buffers[0] : null;
  if (bv.buffer !== 0 || !buf0 || !Number.isSafeInteger(buf0.byteLength) || buf0.byteLength < 0) return { error: 'INVALID_BUFFER_REF' };
  if (buf0.uri !== undefined) return { error: 'EXTERNAL_URI_FORBIDDEN' };
  const bvOff = optUInt(bv.byteOffset), accOff = optUInt(acc.byteOffset);
  if (bvOff < 0 || accOff < 0 || !Number.isSafeInteger(bv.byteLength) || bv.byteLength < 0 || buf0.byteLength > bin.byteLength || bvOff + bv.byteLength > buf0.byteLength) return { error: 'BUFFER_OUT_OF_BOUNDS' };
  const ct = acc.componentType, cs = ct === 5126 || ct === 5125 ? 4 : ct === 5122 || ct === 5123 ? 2 : ct === 5120 || ct === 5121 ? 1 : 0, ar = acc.type === 'VEC3' ? 3 : acc.type === 'SCALAR' ? 1 : 0;
  if ((allowedTypes && !allowedTypes.includes(ct)) || !cs || !ar) return null;
  const elemBytes = cs * ar;
  if (bv.byteStride !== undefined && (forIndices || !validByteStride(bv.byteStride) || bv.byteStride < elemBytes)) return { error: 'INVALID_BYTE_STRIDE' };
  const base = bvOff + accOff, stride = bv.byteStride !== undefined ? bv.byteStride : elemBytes;
  if (accOff + (acc.count - 1) * stride + elemBytes > bv.byteLength) return { error: 'BUFFER_OUT_OF_BOUNDS' };
  const norm = acc.normalized === true, data = new Float64Array(acc.count * ar);
  for (let i = 0; i < acc.count; i++) for (let k = 0; k < ar; k++) data[i * ar + k] = readComp(bin, base + i * stride + k * cs, ct, norm);
  return { data, count: acc.count };
}
function expandTris(mode, rawCount, idxData) {
  const get = i => (idxData ? Math.trunc(idxData[i]) : i), tris = [];
  if (mode === 4) for (let t = 0; t + 2 < rawCount; t += 3) tris.push(get(t), get(t + 1), get(t + 2));
  else if (mode === 5) for (let t = 0; t + 2 < rawCount; t++) tris.push(...(t % 2 === 0 ? [get(t), get(t + 1), get(t + 2)] : [get(t + 1), get(t), get(t + 2)]));
  else if (mode === 6) for (let t = 1; t + 1 < rawCount; t++) tris.push(get(0), get(t), get(t + 1));
  return tris;
}
function checkPbr(gltf) {
  const missing = [], mats = gltf.materials, meshes = Array.isArray(gltf.meshes) ? gltf.meshes : [], texs = Array.isArray(gltf.textures) ? gltf.textures : [], imgs = Array.isArray(gltf.images) ? gltf.images : [];
  const validTex = i => Number.isInteger(i) && i >= 0 && i < texs.length && Number.isInteger(texs[i]?.source) && texs[i].source >= 0 && texs[i].source < imgs.length;
  if (!Array.isArray(mats) || mats.length === 0) return meshes.length ? ['materials:missing'] : missing;
  for (let i = 0; i < mats.length; i++) {
    const m = mats[i], pbr = m?.pbrMetallicRoughness;
    if (!pbr || typeof pbr !== 'object') { missing.push(`mat${i}:pbrMetallicRoughness`); continue; }
    if (pbr.baseColorFactor === undefined && pbr.baseColorTexture === undefined) missing.push(`mat${i}:baseColor`);
    if (pbr.metallicFactor === undefined && pbr.roughnessFactor === undefined && pbr.metallicRoughnessTexture === undefined) missing.push(`mat${i}:metallicRoughness`);
    for (const s of TEX_SLOTS) { const t = s === 'baseColorTexture' || s === 'metallicRoughnessTexture' ? pbr[s] : m[s]; if (t !== undefined && !validTex(t?.index)) missing.push(`mat${i}:${s}`); }
  }
  for (let m = 0; m < meshes.length; m++) if (Array.isArray(meshes[m]?.primitives)) for (let p = 0; p < meshes[m].primitives.length; p++) {
    const mi = meshes[m].primitives[p]?.material;
    if (!Number.isInteger(mi) || mi < 0 || mi >= mats.length) missing.push(`mesh${m}:prim${p}:material`);
  }
  return missing;
}
function estimateVramMb(gltf, bin, rawBytes) {
  let bytes = 0; const bvs = Array.isArray(gltf.bufferViews) ? gltf.bufferViews : [], imgs = Array.isArray(gltf.images) ? gltf.images : [];
  for (const bv of bvs) bytes += Math.max(0, bv?.byteLength || 0);
  for (const img of imgs) { const bv = Number.isInteger(img?.bufferView) ? bvs[img.bufferView] : null, off = bv ? optUInt(bv.byteOffset) : -1; if (bv) bytes += off >= 0 && off + 24 <= bin.byteLength && bin.readUInt32BE(off) === 0x89504e47 ? bin.readUInt32BE(off + 16) * bin.readUInt32BE(off + 20) * 4 * 1.33 : Math.max(0, Number.isSafeInteger(bv.byteLength) ? bv.byteLength : 0) * 4 * 1.33; }
  return Math.max(bytes, rawBytes) / (1024 * 1024);
}
function checkContainerRules(gltf, bin, failures) {
  if (gltf.extensionsRequired !== undefined && (!Array.isArray(gltf.extensionsRequired) || gltf.extensionsRequired.length > 0)) failures.push('UNSUPPORTED_REQUIRED_EXTENSION');
  for (const k of ['buffers', 'bufferViews', 'accessors', 'meshes']) if (gltf[k] !== undefined && !Array.isArray(gltf[k])) failures.push('INVALID_GLTF_CONTAINER');
  const bufs = Array.isArray(gltf.buffers) ? gltf.buffers : [], bvs = Array.isArray(gltf.bufferViews) ? gltf.bufferViews : [];
  for (const b of bufs) if (b?.uri !== undefined) failures.push('EXTERNAL_URI_FORBIDDEN');
  const buf0Len = Number.isSafeInteger(bufs[0]?.byteLength) && bufs[0].byteLength >= 0 ? bufs[0].byteLength : -1;
  if (bufs.length > 0 && (buf0Len < 0 || buf0Len > bin.byteLength)) failures.push('BUFFER_OUT_OF_BOUNDS');
  for (const bv of bvs) {
    const off = optUInt(bv?.byteOffset);
    if (bv?.buffer !== 0) failures.push('INVALID_BUFFER_REF');
    else if (off < 0 || !Number.isSafeInteger(bv.byteLength) || bv.byteLength < 0 || off + bv.byteLength > buf0Len) failures.push('BUFFER_OUT_OF_BOUNDS');
    if (bv?.byteStride !== undefined && !validByteStride(bv.byteStride)) failures.push('INVALID_BYTE_STRIDE');
  }
  for (const acc of Array.isArray(gltf.accessors) ? gltf.accessors : []) { if (acc?.sparse !== undefined) failures.push('UNSUPPORTED_SPARSE_ACCESSOR'); if (optUInt(acc?.byteOffset) < 0) failures.push('BUFFER_OUT_OF_BOUNDS'); }
  for (const img of Array.isArray(gltf.images) ? gltf.images : []) {
    if (!img || typeof img !== 'object') failures.push('INVALID_IMAGE');
    else if (img.uri !== undefined) failures.push('EXTERNAL_URI_FORBIDDEN');
    else if (!Number.isInteger(img.bufferView) || img.bufferView < 0 || img.bufferView >= bvs.length || !(bvs[img.bufferView]?.byteLength > 0)) failures.push('INVALID_IMAGE');
  }
}
function inspectPrimitive(gltf, bin, prim, inst, pIdx, state, mesh) {
  const mode = prim.mode === undefined ? 4 : prim.mode;
  if (mode !== 4 && mode !== 5 && mode !== 6) { state.failures.push('UNSUPPORTED_PRIMITIVE_MODE'); return; }
  const m = inst.matrix, nm = normalMatrix3(m);
  if (!nm) { state.failures.push('NON_FINITE_POSITION'); return; }
  const pos = readAccessor(gltf, bin, prim.attributes?.POSITION, 'VEC3', [5126]);
  if (!pos || pos.error) { state.failures.push(pos?.error || 'BAD_POSITION_ACCESSOR'); return; }
  let nrm = null, idxAcc = null;
  if (prim.attributes?.NORMAL !== undefined) {
    const nrmMeta = Number.isInteger(prim.attributes.NORMAL) ? gltf.accessors?.[prim.attributes.NORMAL] : null;
    if (isObj(nrmMeta) && [5120, 5121, 5122, 5123].includes(nrmMeta.componentType) && nrmMeta.normalized !== true) { state.failures.push('INVALID_NORMAL_ACCESSOR'); return; }
    nrm = readAccessor(gltf, bin, prim.attributes.NORMAL, 'VEC3', [5120, 5121, 5122, 5123, 5126]);
    if (!nrm || nrm.error || nrm.count !== pos.count) { state.failures.push(nrm?.error || 'INVALID_NORMAL_ACCESSOR'); return; }
    for (let i = 0; i < nrm.count; i++) {
      const nx = nrm.data[i * 3], ny = nrm.data[i * 3 + 1], nz = nrm.data[i * 3 + 2];
      if (!Number.isFinite(nx) || !Number.isFinite(ny) || !Number.isFinite(nz)) { state.failures.push('NON_FINITE_NORMAL'); return; }
      if (Math.hypot(nx, ny, nz) < 1e-12) { state.failures.push('INVALID_NORMAL_ACCESSOR'); return; }
    }
  }
  if (prim.indices !== undefined) {
    idxAcc = readAccessor(gltf, bin, prim.indices, 'SCALAR', [5121, 5123, 5125], true);
    if (!idxAcc || idxAcc.error || gltf.accessors?.[prim.indices]?.normalized === true) { state.failures.push(idxAcc?.error || 'INVALID_INDEX_ACCESSOR'); return; }
  }
  const id = `mesh${inst.meshIdx}:prim${pIdx}`, worldPos = new Float64Array(pos.count * 3), remap = new Int32Array(pos.count);
  for (let i = 0; i < pos.count; i++) {
    const x = pos.data[i * 3], y = pos.data[i * 3 + 1], z = pos.data[i * 3 + 2], wx = m[0] * x + m[4] * y + m[8] * z + m[12], wy = m[1] * x + m[5] * y + m[9] * z + m[13], wz = m[2] * x + m[6] * y + m[10] * z + m[14];
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z) || !Number.isFinite(wx) || !Number.isFinite(wy) || !Number.isFinite(wz) || !Number.isFinite(wx * EPS_WELD) || !Number.isFinite(wy * EPS_WELD) || !Number.isFinite(wz * EPS_WELD)) { state.failures.push('NON_FINITE_POSITION'); return; }
    worldPos[i * 3] = wx; worldPos[i * 3 + 1] = wy; worldPos[i * 3 + 2] = wz;
    const wk = `${Math.round(wx * EPS_WELD)},${Math.round(wy * EPS_WELD)},${Math.round(wz * EPS_WELD)}`; let wi = mesh.weldMap.get(wk);
    if (wi === undefined) { wi = mesh.verts.length / 3; mesh.weldMap.set(wk, wi); mesh.verts.push(wx, wy, wz); }
    remap[i] = wi;
  }
  const tris = expandTris(mode, idxAcc ? idxAcc.count : pos.count, idxAcc?.data), triCount = tris.length / 3;
  for (let t = 0; t < tris.length; t += 3) {
    const i0 = tris[t], i1 = tris[t + 1], i2 = tris[t + 2];
    if (i0 < 0 || i1 < 0 || i2 < 0 || i0 >= pos.count || i1 >= pos.count || i2 >= pos.count) { state.failures.push('INDEX_OUT_OF_BOUNDS'); return; }
    const w0 = remap[i0], w1 = remap[i1], w2 = remap[i2]; if (i0 === i1 || i1 === i2 || i2 === i0 || w0 === w1 || w1 === w2 || w2 === w0) continue;
    const ax = worldPos[i0 * 3], ay = worldPos[i0 * 3 + 1], az = worldPos[i0 * 3 + 2], bx = worldPos[i1 * 3], by = worldPos[i1 * 3 + 1], bz = worldPos[i1 * 3 + 2], cx = worldPos[i2 * 3], cy = worldPos[i2 * 3 + 1], cz = worldPos[i2 * 3 + 2];
    const gx = (by - ay) * (cz - az) - (bz - az) * (cy - ay), gy = (bz - az) * (cx - ax) - (bx - ax) * (cz - az), gz = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax), len = Math.hypot(gx, gy, gz);
    if (!Number.isFinite(gx) || !Number.isFinite(gy) || !Number.isFinite(gz) || !Number.isFinite(len)) { state.failures.push('NON_FINITE_POSITION'); return; }
    if (len * len <= EPS_AREA2) continue;
    const tMinY = Math.min(ay, by, cy); if (tMinY < state.minY) state.minY = tMinY;
    mesh.indices.push(w0, w1, w2); state.checkedTris++; mesh.nonDegenTris++;
    state.allTris.push({ id, n: [gx / len, gy / len, gz / len], v: [ax, ay, az, bx, by, bz, cx, cy, cz], minX: Math.min(ax, bx, cx), maxX: Math.max(ax, bx, cx), minY: tMinY, maxY: Math.max(ay, by, cy), minZ: Math.min(az, bz, cz), maxZ: Math.max(az, bz, cz) });
    if (nrm) {
      let sx = 0, sy = 0, sz = 0;
      for (const vi of [i0, i1, i2]) { const vx = nrm.data[vi * 3], vy = nrm.data[vi * 3 + 1], vz = nrm.data[vi * 3 + 2]; sx += nm[0] * vx + nm[3] * vy + nm[6] * vz; sy += nm[1] * vx + nm[4] * vy + nm[7] * vz; sz += nm[2] * vx + nm[5] * vy + nm[8] * vz; }
      const dot = gx * sx + gy * sy + gz * sz;
      if (!Number.isFinite(sx) || !Number.isFinite(sy) || !Number.isFinite(sz) || !Number.isFinite(dot)) { state.failures.push('NON_FINITE_NORMAL'); return; }
      if (dot < 0) mesh.normalFlipped++;
    }
  }
  state.triangles += triCount; state.drawCalls += 1;
}
export function gateInspectGlb(filePath, budgetProfile = 'web_hero', options = {}) {
  const safeProfile = typeof budgetProfile === 'string' ? budgetProfile : 'invalid';
  try {
    const budget = resolveBudget(budgetProfile); if (!budget) return failClosed(safeProfile, 'INVALID_PROFILE');
    const groundY = options?.groundY === undefined ? 0 : options.groundY;
    if (typeof groundY !== 'number' || !Number.isFinite(groundY)) return failClosed(budgetProfile, 'INVALID_GROUND_Y');
    const resolved = resolveSafePath(filePath, options?.allowedRoot); if (resolved.error) return failClosed(budgetProfile, resolved.error);
    const loaded = readSafeGlb(resolved.path); if (loaded.error) return failClosed(budgetProfile, loaded.error);
    const raw = loaded.raw, glbGzipMb = zlib.gzipSync(raw).length / (1024 * 1024), chunks = extractGlbChunks(raw);
    if (chunks.fatal) return failClosed(budgetProfile, chunks.fatal, { glb_gzip_mb: glbGzipMb });
    const state = { triangles: 0, drawCalls: 0, nonManifoldEdges: 0, flippedTris: 0, checkedTris: 0, minY: Infinity, allTris: [], failures: [...chunks.errors] };
    checkContainerRules(chunks.gltf, chunks.bin, state.failures);
    if (glbGzipMb > budget.max_glb_gzip_mb) state.failures.push('GLB_GZIP_OVER_BUDGET');
    const { instances, invalid, limit } = collectInstances(chunks.gltf);
    if (invalid) state.failures.push('INVALID_SCENE_GRAPH'); if (limit) state.failures.push('INSTANCE_LIMIT_EXCEEDED');
    for (const inst of instances) {
      const meshDef = chunks.gltf.meshes?.[inst.meshIdx];
      if (!isObj(meshDef) || !Array.isArray(meshDef.primitives) || meshDef.primitives.length === 0) { state.failures.push('INVALID_MESH'); continue; }
      const prims = meshDef.primitives, mesh = { weldMap: new Map(), verts: [], indices: [], nonDegenTris: 0, normalFlipped: 0 };
      for (let p = 0; p < prims.length; p++) { if (!isObj(prims[p])) state.failures.push('INVALID_MESH'); else inspectPrimitive(chunks.gltf, chunks.bin, prims[p], inst, p, state, mesh); }
      if (prims.length > 0 && mesh.nonDegenTris === 0) state.failures.push('DEGENERATE_GEOMETRY');
      if (mesh.indices.length > 0) {
        const mRes = checkManifold(mesh.verts, mesh.indices);
        if (!Number.isFinite(mRes.signedVolume)) state.failures.push('NON_FINITE_POSITION');
        state.nonManifoldEdges += (budget.allow_open ? 0 : mRes.boundaryEdges) + mRes.nonManifoldEdges;
        let wf = mRes.windingConflicts > 0 ? Math.min(mesh.nonDegenTris, Math.max(1, Math.ceil(mRes.windingConflicts / 2))) : 0;
        if (mRes.boundaryEdges === 0 && mRes.nonManifoldEdges === 0 && mesh.nonDegenTris > 0 && mRes.signedVolume < 0) wf = mesh.nonDegenTris;
        state.flippedTris += Math.max(mesh.normalFlipped, wf);
      }
    }
    const { gltf, bin } = chunks, vramMb = estimateVramMb(gltf, bin, raw.byteLength), flippedNormalsPct = state.checkedTris > 0 ? (state.flippedTris / state.checkedTris) * 100 : 0;
    const zRes = detectZFighting(state.allTris, budget.z_fighting_dist_m), zFightingPairs = zRes.pairs, missingPbrChannels = checkPbr(gltf);
    const groundContactErrMm = Number.isFinite(state.minY) ? Math.abs((state.minY - groundY) * 1000) : null;
    if (groundContactErrMm !== null && !Number.isFinite(groundContactErrMm)) state.failures.push('NON_FINITE_POSITION');
    if (zRes.capped) state.failures.push('Z_FIGHTING_LIMIT_EXCEEDED');
    if (groundContactErrMm === null || state.checkedTris === 0) state.failures.push('EMPTY_GEOMETRY');
    else if (groundContactErrMm > budget.max_ground_contact_err_mm) state.failures.push('GROUND_CONTACT_ERR');
    for (const [cond, code] of [[state.triangles > budget.max_triangles, 'TRIANGLES_OVER_BUDGET'], [state.drawCalls > budget.max_draw_calls, 'DRAW_CALLS_OVER_BUDGET'], [vramMb > budget.max_vram_mb, 'VRAM_OVER_BUDGET'], [state.nonManifoldEdges > 0, 'NON_MANIFOLD_EDGES'], [flippedNormalsPct > budget.max_flipped_normals_pct, 'FLIPPED_NORMALS'], [zFightingPairs.length > 0, 'Z_FIGHTING'], [missingPbrChannels.length > 0, 'MISSING_PBR_CHANNELS']]) if (cond) state.failures.push(code);
    return compactGateResult({ pass: state.failures.length === 0, profile: budgetProfile, triangles: state.triangles, draw_calls: state.drawCalls, vram_mb: vramMb, glb_gzip_mb: glbGzipMb, non_manifold_edges: state.nonManifoldEdges, flipped_normals_pct: flippedNormalsPct, z_fighting_pairs: zFightingPairs, missing_pbr_channels: missingPbrChannels, console_webgpu_errors: [], frame_p95_ms: null, ground_contact_err_mm: groundContactErrMm, failures: state.failures });
  } catch { return failClosed(safeProfile, 'INTERNAL_ERROR'); }
}
