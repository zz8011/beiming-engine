// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
// Zero-dependency deterministic static GLB v2 gate (Node >= 22 built-ins only).

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { resolveBudget } from './budgets.mjs';

const GLB_MAGIC = 0x46546c67, CHUNK_JSON = 0x4e4f534a, CHUNK_BIN = 0x004e4942;
const MAX_GLB_BYTES = 128 * 1024 * 1024, MAX_JSON_CHUNK_BYTES = 16 * 1024 * 1024;
const MAX_LIST = 5, MAX_ITEM_LEN = 36, MAX_JSON_CHARS = 1200;
const EPS_AREA2 = 1e-12, EPS_WELD = 1e5, Z_NORMAL_DOT = 0.999, Z_AABB_PAD = 0.0005, N_QUANT = 0.045;
const MAX_INSTANCES = 4096, MAX_Z_CHECKS = 500000;
const LIST_KEYS = ['z_fighting_pairs', 'missing_pbr_channels', 'console_webgpu_errors', 'failures'];
const TEX_SLOTS = ['baseColorTexture', 'metallicRoughnessTexture', 'normalTexture', 'occlusionTexture', 'emissiveTexture'];

const round = (v, d = 2) => (Number.isFinite(v) ? Number(v.toFixed(d)) : 0);
const clampStr = (s, n = MAX_ITEM_LEN) => { const c = String(s).replace(/[\p{Cc}\r\n\t]+/gu, ' ').trim(); return c.length > n ? `${c.slice(0, Math.max(1, n - 1))}…` : c; };
const capList = (items, limit = MAX_LIST, len = MAX_ITEM_LEN) => { const u = [...new Set((items || []).map(x => clampStr(x, len)).filter(Boolean))].sort(); return u.length <= limit ? u : [...u.slice(0, limit), `...(+${u.length - limit})`]; };

export function compactGateResult(raw) {
  const out = {
    pass: Boolean(raw.pass), profile: clampStr(raw.profile ?? 'unknown', 32),
    triangles: Math.max(0, Math.trunc(raw.triangles || 0)), draw_calls: Math.max(0, Math.trunc(raw.draw_calls || 0)),
    vram_mb: Math.max(0, round(raw.vram_mb || 0, 2)), glb_gzip_mb: Math.max(0, round(raw.glb_gzip_mb || 0, 3)),
    non_manifold_edges: Math.max(0, Math.trunc(raw.non_manifold_edges || 0)),
    flipped_normals_pct: Math.min(100, Math.max(0, round(raw.flipped_normals_pct || 0, 2))),
    z_fighting_pairs: capList(raw.z_fighting_pairs), missing_pbr_channels: capList(raw.missing_pbr_channels),
    console_webgpu_errors: capList(raw.console_webgpu_errors),
    frame_p95_ms: raw.frame_p95_ms == null ? null : Math.max(0, round(raw.frame_p95_ms, 2)),
    ground_contact_err_mm: raw.ground_contact_err_mm == null ? null : Math.max(0, round(raw.ground_contact_err_mm, 2)),
    failures: capList(raw.failures),
  };
  let len = MAX_ITEM_LEN;
  while (JSON.stringify(out).length > MAX_JSON_CHARS && len > 8) { len -= 4; for (const k of LIST_KEYS) out[k] = out[k].map(v => clampStr(v, len)); }
  while (JSON.stringify(out).length > MAX_JSON_CHARS) {
    const k = LIST_KEYS.reduce((a, b) => (out[b].length > out[a].length ? b : a));
    if (out[k].length <= 1) break;
    out[k].pop();
    const m = /^\.\.\.\(\+(\d+)\)$/.exec(out[k][out[k].length - 1]);
    out[k][out[k].length - 1] = `...(+${m ? Number(m[1]) + 1 : 2})`;
  }
  return out;
}
const failClosed = (profile, code, extra = {}) => compactGateResult({ pass: false, profile, ...extra, failures: [code, ...(extra.failures || [])] });
const isEscaping = (root, target) => { const rel = path.relative(root, target); return rel.startsWith('..') || path.isAbsolute(rel); };

function resolveSafePath(filePath, allowedRoot) {
  if (typeof filePath !== 'string' || !filePath.trim() || filePath.includes('\0')) return { error: 'INVALID_PATH' };
  const resolved = path.resolve(filePath);
  if (allowedRoot !== undefined) {
    if (typeof allowedRoot !== 'string' || !allowedRoot.trim() || allowedRoot.includes('\0')) return { error: 'INVALID_PATH' };
    const lexRoot = path.resolve(allowedRoot);
    if (isEscaping(lexRoot, resolved)) return { error: 'PATH_ESCAPE' };
    let realRoot, realTarget;
    try { realRoot = fs.realpathSync(lexRoot); } catch { return { error: 'INVALID_PATH' }; }
    try { realTarget = fs.realpathSync(resolved); } catch (e) { return { error: e?.code === 'ENOENT' ? 'FILE_NOT_FOUND' : 'READ_ERROR' }; }
    return isEscaping(realRoot, realTarget) ? { error: 'PATH_ESCAPE' } : { path: realTarget };
  }
  if (!path.isAbsolute(filePath) && isEscaping(process.cwd(), resolved)) return { error: 'PATH_ESCAPE' };
  try { return { path: fs.realpathSync(resolved) }; } catch (e) { return { error: e?.code === 'ENOENT' ? 'FILE_NOT_FOUND' : 'READ_ERROR' }; }
}

function extractGlbChunks(buf) {
  if (buf.byteLength < 12) return { fatal: 'GLB_HEADER_TRUNCATED' };
  if (buf.readUInt32LE(0) !== GLB_MAGIC) return { fatal: 'GLB_BAD_MAGIC' };
  if (buf.readUInt32LE(4) !== 2) return { fatal: 'GLB_BAD_VERSION' };
  const declared = buf.readUInt32LE(8), limit = Math.min(declared, buf.byteLength), errors = [];
  if (declared !== buf.byteLength) errors.push('GLB_LENGTH_MISMATCH');
  if (declared % 4 !== 0) errors.push('GLB_UNALIGNED_LENGTH');
  let off = 12, gltf = null, bin = null, idx = 0;
  while (off < limit) {
    if (off + 8 > limit) { errors.push('GLB_CHUNK_HEADER_TRUNCATED'); break; }
    const len = buf.readUInt32LE(off), type = buf.readUInt32LE(off + 4);
    off += 8;
    if (len % 4 !== 0) errors.push('GLB_CHUNK_UNALIGNED');
    if (off + len > limit) { errors.push('GLB_CHUNK_OVERFLOW'); break; }
    if (idx === 0 && type !== CHUNK_JSON) errors.push('GLB_FIRST_CHUNK_NOT_JSON');
    else if (type === CHUNK_JSON) {
      if (gltf !== null) errors.push('GLB_DUPLICATE_JSON_CHUNK');
      else if (len > MAX_JSON_CHUNK_BYTES) return { fatal: 'GLB_JSON_TOO_LARGE' };
      else try { gltf = JSON.parse(buf.subarray(off, off + len).toString('utf8')); } catch { return { fatal: 'GLB_INVALID_JSON' }; }
    } else if (type === CHUNK_BIN) {
      if (bin !== null) errors.push('GLB_DUPLICATE_BIN_CHUNK');
      bin = buf.subarray(off, off + len);
    }
    off += len; idx++;
  }
  if (!gltf || typeof gltf !== 'object' || Array.isArray(gltf)) return { fatal: 'GLB_MISSING_JSON_CHUNK' };
  if (gltf.asset?.version !== '2.0') errors.push('GLTF_BAD_VERSION');
  return { gltf, bin: bin || Buffer.alloc(0), errors };
}

function checkManifold(verts, indices) {
  const edgeMap = new Map();
  let signedVol6 = 0;
  for (let t = 0; t < indices.length; t += 3) {
    const a = indices[t], b = indices[t + 1], c = indices[t + 2];
    const ax = verts[a * 3], ay = verts[a * 3 + 1], az = verts[a * 3 + 2];
    const bx = verts[b * 3], by = verts[b * 3 + 1], bz = verts[b * 3 + 2];
    const cx = verts[c * 3], cy = verts[c * 3 + 1], cz = verts[c * 3 + 2];
    signedVol6 += ax * (by * cz - bz * cy) + ay * (bz * cx - bx * cz) + az * (bx * cy - by * cx);
    for (const [u, v] of [[a, b], [b, c], [c, a]]) {
      if (u === v) continue;
      const key = u < v ? `${u}_${v}` : `${v}_${u}`;
      let map = edgeMap.get(key);
      if (!map) { map = new Map(); edgeMap.set(key, map); }
      map.set(t, u < v);
    }
  }
  let boundaryEdges = 0, nonManifoldEdges = 0, windingConflicts = 0;
  for (const map of edgeMap.values()) {
    if (map.size === 1) boundaryEdges++;
    else if (map.size === 2) { const [d0, d1] = map.values(); if (d0 === d1) windingConflicts++; }
    else nonManifoldEdges++;
  }
  return { boundaryEdges, nonManifoldEdges, windingConflicts, signedVolume: signedVol6 / 6 };
}
function mat4Mul(a, b) {
  const o = new Float64Array(16);
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) o[c * 4 + r] = a[r] * b[c * 4] + a[4 + r] * b[c * 4 + 1] + a[8 + r] * b[c * 4 + 2] + a[12 + r] * b[c * 4 + 3];
  return o;
}

function nodeMatrix(n) {
  if (Array.isArray(n.matrix) && n.matrix.length === 16) return Float64Array.from(n.matrix);
  const [tx = 0, ty = 0, tz = 0] = n.translation || [], [qx = 0, qy = 0, qz = 0, qw = 1] = n.rotation || [], [sx = 1, sy = 1, sz = 1] = n.scale || [];
  const xx = qx * qx, yy = qy * qy, zz = qz * qz, xy = qx * qy, xz = qx * qz, yz = qy * qz, wx = qw * qx, wy = qw * qy, wz = qw * qz;
  return Float64Array.from([(1 - 2 * (yy + zz)) * sx, 2 * (xy + wz) * sx, 2 * (xz - wy) * sx, 0, 2 * (xy - wz) * sy, (1 - 2 * (xx + zz)) * sy, 2 * (yz + wx) * sy, 0, 2 * (xz + wy) * sz, 2 * (yz - wx) * sz, (1 - 2 * (xx + yy)) * sz, 0, tx, ty, tz, 1]);
}
function normalMatrix3(m) {
  const c00 = m[5] * m[10] - m[9] * m[6], c01 = -(m[4] * m[10] - m[8] * m[6]), c02 = m[4] * m[9] - m[8] * m[5], det = m[0] * c00 + m[1] * c01 + m[2] * c02;
  if (!Number.isFinite(det) || Math.abs(det) < 1e-12) return [1, 0, 0, 0, 1, 0, 0, 0, 1];
  const s = 1 / det;
  return [c00 * s, c01 * s, c02 * s, -(m[1] * m[10] - m[9] * m[2]) * s, (m[0] * m[10] - m[8] * m[2]) * s, -(m[0] * m[9] - m[8] * m[1]) * s, (m[1] * m[6] - m[5] * m[2]) * s, -(m[0] * m[6] - m[4] * m[2]) * s, (m[0] * m[5] - m[4] * m[1]) * s];
}

function collectInstances(gltf) {
  const nodes = Array.isArray(gltf.nodes) ? gltf.nodes : [], meshes = Array.isArray(gltf.meshes) ? gltf.meshes : [];
  const out = [], visited = new Set(), id = Float64Array.from([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  let invalid = false, limit = false;
  const walk = (idx, pm) => {
    if (invalid || limit || !Number.isInteger(idx) || idx < 0 || idx >= nodes.length) return;
    if (visited.has(idx)) { invalid = true; return; }
    visited.add(idx);
    const n = nodes[idx] || {}, m = mat4Mul(pm, nodeMatrix(n));
    if (Number.isInteger(n.mesh) && n.mesh >= 0 && n.mesh < meshes.length) {
      if (out.length >= MAX_INSTANCES) { limit = true; return; }
      out.push({ meshIdx: n.mesh, matrix: m });
    }
    if (Array.isArray(n.children)) for (const c of n.children) walk(c, m);
  };
  if (nodes.length > 0) {
    const sIdx = Number.isInteger(gltf.scene) ? gltf.scene : 0;
    const roots = Array.isArray(gltf.scenes?.[sIdx]?.nodes) ? gltf.scenes[sIdx].nodes : nodes.map((_, i) => i);
    for (const r of roots) walk(r, id);
  } else for (let i = 0; i < meshes.length; i++) {
    if (out.length >= MAX_INSTANCES) { limit = true; break; }
    out.push({ meshIdx: i, matrix: id });
  }
  return { instances: out, invalid, limit };
}

const readComp = (bin, o, ct, norm) => {
  if (ct === 5126) return bin.readFloatLE(o);
  if (ct === 5125) return bin.readUInt32LE(o);
  if (ct === 5123) { const v = bin.readUInt16LE(o); return norm ? v / 65535 : v; }
  if (ct === 5122) { const v = bin.readInt16LE(o); return norm ? Math.max(v / 32767, -1) : v; }
  if (ct === 5121) { const v = bin.readUInt8(o); return norm ? v / 255 : v; }
  const v = bin.readInt8(o); return norm ? Math.max(v / 127, -1) : v;
};

function readAccessor(gltf, bin, accIdx, wantType, allowedTypes) {
  const acc = gltf.accessors?.[accIdx], bv = gltf.bufferViews?.[acc?.bufferView];
  if (!acc || !bv || !Number.isSafeInteger(acc.count) || acc.count < 1 || (wantType && acc.type !== wantType)) return null;
  if (acc.sparse !== undefined) return { error: 'UNSUPPORTED_SPARSE_ACCESSOR' };
  const buf0 = Array.isArray(gltf.buffers) ? gltf.buffers[0] : null;
  if (bv.buffer !== 0 || !buf0 || !Number.isSafeInteger(buf0.byteLength) || buf0.byteLength < 0) return { error: 'INVALID_BUFFER_REF' };
  if (buf0.uri !== undefined) return { error: 'EXTERNAL_URI_FORBIDDEN' };
  const bvOff = bv.byteOffset || 0, accOff = acc.byteOffset || 0;
  if (!Number.isSafeInteger(bvOff) || !Number.isSafeInteger(accOff) || bvOff < 0 || accOff < 0 || !Number.isSafeInteger(bv.byteLength) || bv.byteLength < 0) return { error: 'BUFFER_OUT_OF_BOUNDS' };
  if (buf0.byteLength > bin.byteLength || bvOff + bv.byteLength > buf0.byteLength) return { error: 'BUFFER_OUT_OF_BOUNDS' };
  const ct = acc.componentType, cs = ct === 5126 || ct === 5125 ? 4 : ct === 5122 || ct === 5123 ? 2 : ct === 5120 || ct === 5121 ? 1 : 0;
  const ar = acc.type === 'VEC3' ? 3 : acc.type === 'SCALAR' ? 1 : 0;
  if ((allowedTypes && !allowedTypes.includes(ct)) || !cs || !ar) return null;
  const base = bvOff + accOff, stride = bv.byteStride || cs * ar;
  if (stride < cs * ar || base + (acc.count - 1) * stride + cs * ar > bvOff + bv.byteLength) return { error: 'BUFFER_OUT_OF_BOUNDS' };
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
  const missing = [], mats = gltf.materials;
  const texs = Array.isArray(gltf.textures) ? gltf.textures : [], imgs = Array.isArray(gltf.images) ? gltf.images : [];
  const validTex = i => Number.isInteger(i) && i >= 0 && i < texs.length && Number.isInteger(texs[i]?.source) && texs[i].source >= 0 && texs[i].source < imgs.length;
  if (!Array.isArray(mats) || mats.length === 0) return gltf.meshes?.length ? ['materials:missing'] : missing;
  for (let i = 0; i < mats.length; i++) {
    const m = mats[i], pbr = m?.pbrMetallicRoughness;
    if (!pbr || typeof pbr !== 'object') { missing.push(`mat${i}:pbrMetallicRoughness`); continue; }
    if (pbr.baseColorFactor === undefined && pbr.baseColorTexture === undefined) missing.push(`mat${i}:baseColor`);
    if (pbr.metallicFactor === undefined && pbr.roughnessFactor === undefined && pbr.metallicRoughnessTexture === undefined) missing.push(`mat${i}:metallicRoughness`);
    for (const s of TEX_SLOTS) if ((s === 'baseColorTexture' || s === 'metallicRoughnessTexture' ? pbr[s] : m[s]) !== undefined && !validTex((s === 'baseColorTexture' || s === 'metallicRoughnessTexture' ? pbr[s] : m[s])?.index)) missing.push(`mat${i}:${s}`);
  }
  for (let m = 0; m < (gltf.meshes?.length || 0); m++) for (let p = 0; p < (gltf.meshes[m]?.primitives?.length || 0); p++) {
    const mi = gltf.meshes[m].primitives[p]?.material;
    if (!Number.isInteger(mi) || mi < 0 || mi >= mats.length) missing.push(`mesh${m}:prim${p}:material`);
  }
  return missing;
}

function estimateVramMb(gltf, bin, rawBytes) {
  let bytes = 0;
  for (const bv of gltf.bufferViews || []) bytes += Math.max(0, bv?.byteLength || 0);
  for (const img of gltf.images || []) {
    const bv = gltf.bufferViews?.[img?.bufferView], off = bv?.byteOffset || 0;
    if (!bv) continue;
    bytes += off + 24 <= bin.byteLength && bin.readUInt32BE(off) === 0x89504e47
      ? bin.readUInt32BE(off + 16) * bin.readUInt32BE(off + 20) * 4 * 1.33
      : Math.max(0, bv.byteLength || 0) * 4 * 1.33;
  }
  return Math.max(bytes, rawBytes) / (1024 * 1024);
}

const orient2 = (ax, ay, bx, by, cx, cy) => (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
const ptInTri2 = (px, py, t) => {
  const c0 = orient2(t[0], t[1], t[2], t[3], px, py), c1 = orient2(t[2], t[3], t[4], t[5], px, py), c2 = orient2(t[4], t[5], t[0], t[1], px, py);
  const eps = 1e-9 * (Math.abs(orient2(t[0], t[1], t[2], t[3], t[4], t[5])) + 1);
  return (c0 > eps && c1 > eps && c2 > eps) || (c0 < -eps && c1 < -eps && c2 < -eps);
};
const segCross2 = (a, i, b, j) => {
  const x1 = a[i], y1 = a[i + 1], x2 = a[(i + 2) % 6], y2 = a[(i + 3) % 6], x3 = b[j], y3 = b[j + 1], x4 = b[(j + 2) % 6], y4 = b[(j + 3) % 6];
  return orient2(x1, y1, x2, y2, x3, y3) * orient2(x1, y1, x2, y2, x4, y4) < -1e-18 && orient2(x3, y3, x4, y4, x1, y1) * orient2(x3, y3, x4, y4, x2, y2) < -1e-18;
};
function trisOverlap2D(a, b) {
  const ax = Math.abs(a.n[0]), ay = Math.abs(a.n[1]), az = Math.abs(a.n[2]), [u, v] = ax >= ay && ax >= az ? [1, 2] : ay >= az ? [0, 2] : [0, 1];
  const p = [a.v[u], a.v[v], a.v[3 + u], a.v[3 + v], a.v[6 + u], a.v[6 + v]], q = [b.v[u], b.v[v], b.v[3 + u], b.v[3 + v], b.v[6 + u], b.v[6 + v]];
  const pts = t => [[t[0], t[1]], [t[2], t[3]], [t[4], t[5]], [(t[0] + t[2]) / 2, (t[1] + t[3]) / 2], [(t[2] + t[4]) / 2, (t[3] + t[5]) / 2], [(t[4] + t[0]) / 2, (t[5] + t[1]) / 2], [(t[0] + t[2] + t[4]) / 3, (t[1] + t[3] + t[5]) / 3]];
  if (pts(p).some(([x, y]) => ptInTri2(x, y, q)) || pts(q).some(([x, y]) => ptInTri2(x, y, p))) return true;
  for (const i of [0, 2, 4]) for (const j of [0, 2, 4]) if (segCross2(p, i, q, j)) return true;
  return false;
}

const zNormKey = (qx, qy, qz) => (qx + 32) | ((qy + 32) << 6) | ((qz + 32) << 12); // undirected normal + plane d buckets
function detectZFighting(tris, distLimit) {
  const dQ = Math.max(distLimit, 0.001), nMap = new Map(), all = [], pairs = new Set(); let checks = 0, capped = false;
  const pair = (al, bl) => { const self = al === bl, ax = al.axis, sameAx = ax === bl.axis; for (let i = 0; i < al.list.length && !capped; i++) {
    const a = al.list[i], aMin = ax === 2 ? a.minZ : a.minX, aMax = ax === 2 ? a.maxZ : a.maxX;
    for (let j = self ? i + 1 : 0; j < bl.list.length; j++) { const b = bl.list[j];
      if (sameAx) { const bMin = ax === 2 ? b.minZ : b.minX, bMax = ax === 2 ? b.maxZ : b.maxX; if (bMin > aMax + Z_AABB_PAD) break; if (bMax < aMin - Z_AABB_PAD) continue; }
      if (b.maxX < a.minX - Z_AABB_PAD || b.minX > a.maxX + Z_AABB_PAD || b.maxY < a.minY - Z_AABB_PAD || b.minY > a.maxY + Z_AABB_PAD || b.maxZ < a.minZ - Z_AABB_PAD || b.minZ > a.maxZ + Z_AABB_PAD) continue;
      if (++checks > MAX_Z_CHECKS) { capped = true; break; }
      if (Math.abs(a.n[0] * b.n[0] + a.n[1] * b.n[1] + a.n[2] * b.n[2]) <= Z_NORMAL_DOT) continue;
      if (Math.abs(a.n[0] * b.v[0] + a.n[1] * b.v[1] + a.n[2] * b.v[2] - a.d) >= distLimit || !trisOverlap2D(a, b)) continue;
      pairs.add(a.id <= b.id ? `${a.id}<->${b.id}` : `${b.id}<->${a.id}`); } } };
  for (const t of tris) {
    const [nx, ny, nz] = t.n, ax = Math.abs(nx), ay = Math.abs(ny), az = Math.abs(nz), s = (ax >= ay && ax >= az ? nx : ay >= az ? ny : nz) < 0 ? -1 : 1;
    const qx = Math.round((nx * s) / N_QUANT) || 0, qy = Math.round((ny * s) / N_QUANT) || 0, qz = Math.round((nz * s) / N_QUANT) || 0, dq = Math.round((t.d * s) / dQ) || 0, nk = zNormKey(qx, qy, qz);
    let dm = nMap.get(nk); if (!dm) nMap.set(nk, dm = new Map()); let bk = dm.get(dq); if (!bk) { dm.set(dq, bk = { qx, qy, qz, dq, nk, axis: Math.abs(qx) > Math.abs(qy) && Math.abs(qx) > Math.abs(qz) ? 2 : 0, list: [] }); all.push(bk); } bk.list.push(t); }
  for (const bk of all) bk.list.sort(bk.axis === 2 ? (a, b) => a.minZ - b.minZ : (a, b) => a.minX - b.minX);
  for (const bk of all) { if (capped) break; pair(bk, bk); const mag = [Math.abs(bk.qx), Math.abs(bk.qy), Math.abs(bk.qz)].sort((a, b) => a - b);
    for (const hs of mag[2] - mag[1] <= 2 ? [1, -1] : [1]) for (let dx = -1; dx <= 1 && !capped; dx++) for (let dy = -1; dy <= 1 && !capped; dy++) for (let dz = -1; dz <= 1 && !capped; dz++) {
      const nk2 = zNormKey(bk.qx * hs + dx, bk.qy * hs + dy, bk.qz * hs + dz), dm2 = nMap.get(nk2); if (!dm2 || nk2 < bk.nk) continue;
      for (let dd = -1; dd <= 1 && !capped; dd++) { const dq2 = bk.dq * hs + dd, bk2 = dm2.get(dq2); if (bk2 && (nk2 > bk.nk || dq2 > bk.dq)) pair(bk, bk2); } } } return { pairs: [...pairs].sort(), capped }; }
function checkContainerRules(gltf, bin, failures) {
  if (gltf.extensionsRequired !== undefined && (!Array.isArray(gltf.extensionsRequired) || gltf.extensionsRequired.length > 0)) failures.push('UNSUPPORTED_REQUIRED_EXTENSION');
  const bufs = Array.isArray(gltf.buffers) ? gltf.buffers : [], bvs = Array.isArray(gltf.bufferViews) ? gltf.bufferViews : [];
  for (let i = 0; i < bufs.length; i++) if (bufs[i]?.uri !== undefined) failures.push('EXTERNAL_URI_FORBIDDEN');
  const buf0Len = Number.isSafeInteger(bufs[0]?.byteLength) && bufs[0].byteLength >= 0 ? bufs[0].byteLength : -1;
  if (bufs.length > 0 && (buf0Len < 0 || buf0Len > bin.byteLength)) failures.push('BUFFER_OUT_OF_BOUNDS');
  for (const bv of bvs) {
    const off = bv?.byteOffset || 0;
    if (bv?.buffer !== 0) failures.push('INVALID_BUFFER_REF');
    else if (!Number.isSafeInteger(off) || off < 0 || !Number.isSafeInteger(bv.byteLength) || bv.byteLength < 0 || off + bv.byteLength > buf0Len) failures.push('BUFFER_OUT_OF_BOUNDS');
  }
  for (const acc of Array.isArray(gltf.accessors) ? gltf.accessors : []) if (acc?.sparse !== undefined) failures.push('UNSUPPORTED_SPARSE_ACCESSOR');
  for (const img of Array.isArray(gltf.images) ? gltf.images : []) {
    if (!img || typeof img !== 'object') { failures.push('INVALID_IMAGE'); continue; }
    if (img.uri !== undefined) failures.push('EXTERNAL_URI_FORBIDDEN');
    else if (!Number.isInteger(img.bufferView) || img.bufferView < 0 || img.bufferView >= bvs.length || !(bvs[img.bufferView]?.byteLength > 0)) failures.push('INVALID_IMAGE');
  }
}

function inspectPrimitive(gltf, bin, prim, inst, pIdx, state, mesh) {
  const mode = prim.mode === undefined ? 4 : prim.mode;
  if (mode !== 4 && mode !== 5 && mode !== 6) { state.failures.push('UNSUPPORTED_PRIMITIVE_MODE'); return; }
  const m = inst.matrix, nm = normalMatrix3(m), pos = readAccessor(gltf, bin, prim.attributes?.POSITION, 'VEC3', [5126]);
  if (!pos || pos.error) { state.failures.push(pos?.error || 'BAD_POSITION_ACCESSOR'); return; }
  let nrm = null, idxAcc = null;
  if (prim.attributes?.NORMAL !== undefined) {
    nrm = readAccessor(gltf, bin, prim.attributes.NORMAL, 'VEC3', [5120, 5121, 5122, 5123, 5126]);
    if (!nrm || nrm.error || nrm.count !== pos.count) { state.failures.push(nrm?.error || 'INVALID_NORMAL_ACCESSOR'); return; }
    for (let i = 0; i < nrm.count; i++) {
      const nx = nrm.data[i * 3], ny = nrm.data[i * 3 + 1], nz = nrm.data[i * 3 + 2];
      if (!Number.isFinite(nx) || !Number.isFinite(ny) || !Number.isFinite(nz)) { state.failures.push('NON_FINITE_NORMAL'); return; }
      if (Math.hypot(nx, ny, nz) < 1e-12) { state.failures.push('INVALID_NORMAL_ACCESSOR'); return; }
    }
  }
  if (prim.indices !== undefined) {
    idxAcc = readAccessor(gltf, bin, prim.indices, 'SCALAR', [5121, 5123, 5125]);
    if (!idxAcc || idxAcc.error || gltf.accessors?.[prim.indices]?.normalized === true) { state.failures.push(idxAcc?.error || 'INVALID_INDEX_ACCESSOR'); return; }
  }
  const id = `mesh${inst.meshIdx}:prim${pIdx}`, worldPos = new Float64Array(pos.count * 3), remap = new Int32Array(pos.count);
  for (let i = 0; i < pos.count; i++) {
    const x = pos.data[i * 3], y = pos.data[i * 3 + 1], z = pos.data[i * 3 + 2];
    const wx = m[0] * x + m[4] * y + m[8] * z + m[12], wy = m[1] * x + m[5] * y + m[9] * z + m[13], wz = m[2] * x + m[6] * y + m[10] * z + m[14];
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z) || !Number.isFinite(wx) || !Number.isFinite(wy) || !Number.isFinite(wz)) { state.failures.push('NON_FINITE_POSITION'); return; }
    worldPos[i * 3] = wx; worldPos[i * 3 + 1] = wy; worldPos[i * 3 + 2] = wz;
    if (wy < state.minY) state.minY = wy;
    const wk = `${Math.round(wx * EPS_WELD)},${Math.round(wy * EPS_WELD)},${Math.round(wz * EPS_WELD)}`;
    let wi = mesh.weldMap.get(wk);
    if (wi === undefined) { wi = mesh.verts.length / 3; mesh.weldMap.set(wk, wi); mesh.verts.push(wx, wy, wz); }
    remap[i] = wi;
  }
  const tris = expandTris(mode, idxAcc ? idxAcc.count : pos.count, idxAcc?.data), triCount = tris.length / 3;
  for (let t = 0; t < tris.length; t += 3) {
    const i0 = tris[t], i1 = tris[t + 1], i2 = tris[t + 2];
    if (i0 < 0 || i1 < 0 || i2 < 0 || i0 >= pos.count || i1 >= pos.count || i2 >= pos.count) { state.failures.push('INDEX_OUT_OF_BOUNDS'); return; }
    if (mode !== 4 && (i0 === i1 || i1 === i2 || i2 === i0)) continue;
    mesh.indices.push(remap[i0], remap[i1], remap[i2]);
    const ax = worldPos[i0 * 3], ay = worldPos[i0 * 3 + 1], az = worldPos[i0 * 3 + 2], bx = worldPos[i1 * 3], by = worldPos[i1 * 3 + 1], bz = worldPos[i1 * 3 + 2], cx = worldPos[i2 * 3], cy = worldPos[i2 * 3 + 1], cz = worldPos[i2 * 3 + 2];
    const gx = (by - ay) * (cz - az) - (bz - az) * (cy - ay), gy = (bz - az) * (cx - ax) - (bx - ax) * (cz - az), gz = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
  const len = Math.hypot(gx, gy, gz);
  if (len * len <= EPS_AREA2) continue;
    const nx = gx / len, ny = gy / len, nz = gz / len;
    state.allTris.push({
      id, n: [nx, ny, nz], d: nx * ax + ny * ay + nz * az, v: [ax, ay, az, bx, by, bz, cx, cy, cz],
      minX: Math.min(ax, bx, cx), maxX: Math.max(ax, bx, cx), minY: Math.min(ay, by, cy), maxY: Math.max(ay, by, cy), minZ: Math.min(az, bz, cz), maxZ: Math.max(az, bz, cz),
    });
    state.checkedTris++; mesh.nonDegenTris++;
    if (nrm) {
      let sx = 0, sy = 0, sz = 0;
      for (const vi of [i0, i1, i2]) {
        const vx = nrm.data[vi * 3], vy = nrm.data[vi * 3 + 1], vz = nrm.data[vi * 3 + 2];
        sx += nm[0] * vx + nm[3] * vy + nm[6] * vz; sy += nm[1] * vx + nm[4] * vy + nm[7] * vz; sz += nm[2] * vx + nm[5] * vy + nm[8] * vz;
      }
      if (!Number.isFinite(sx) || !Number.isFinite(sy) || !Number.isFinite(sz)) { state.failures.push('NON_FINITE_NORMAL'); return; }
      if (gx * sx + gy * sy + gz * sz < 0) state.flippedTris++;
    }
  }
  if (!nrm && triCount > 0) mesh.noNormalTris += triCount;
  state.triangles += triCount; state.drawCalls += 1;
}

export function gateInspectGlb(filePath, budgetProfile = 'web_hero', options = {}) {
  const safeProfile = typeof budgetProfile === 'string' ? budgetProfile : 'invalid';
  try {
    const budget = resolveBudget(budgetProfile);
    if (!budget) return failClosed(safeProfile, 'INVALID_PROFILE');
    const groundY = options?.groundY === undefined ? 0 : options.groundY;
    if (typeof groundY !== 'number' || !Number.isFinite(groundY)) return failClosed(budgetProfile, 'INVALID_GROUND_Y');
    const resolved = resolveSafePath(filePath, options?.allowedRoot);
    if (resolved.error) return failClosed(budgetProfile, resolved.error);
    let stat;
    try { stat = fs.statSync(resolved.path); } catch { return failClosed(budgetProfile, 'READ_ERROR'); }
    if (!stat.isFile()) return failClosed(budgetProfile, 'NOT_A_FILE');
    if (stat.size === 0) return failClosed(budgetProfile, 'EMPTY_FILE');
    if (stat.size > MAX_GLB_BYTES) return failClosed(budgetProfile, 'FILE_TOO_LARGE');
    const raw = fs.readFileSync(resolved.path), glbGzipMb = zlib.gzipSync(raw).length / (1024 * 1024), chunks = extractGlbChunks(raw);
    if (chunks.fatal) return failClosed(budgetProfile, chunks.fatal, { glb_gzip_mb: glbGzipMb });
    const state = { triangles: 0, drawCalls: 0, nonManifoldEdges: 0, flippedTris: 0, checkedTris: 0, minY: Infinity, allTris: [], failures: [...chunks.errors] };
    checkContainerRules(chunks.gltf, chunks.bin, state.failures);
    if (glbGzipMb > budget.max_glb_gzip_mb) state.failures.push('GLB_GZIP_OVER_BUDGET');
    const { instances, invalid, limit } = collectInstances(chunks.gltf);
    if (invalid) state.failures.push('INVALID_SCENE_GRAPH');
    if (limit) state.failures.push('INSTANCE_LIMIT_EXCEEDED');
    for (const inst of instances) {
      const prims = chunks.gltf.meshes?.[inst.meshIdx]?.primitives || [];
      const mesh = { weldMap: new Map(), verts: [], indices: [], noNormalTris: 0, nonDegenTris: 0 };
      for (let p = 0; p < prims.length; p++) inspectPrimitive(chunks.gltf, chunks.bin, prims[p], inst, p, state, mesh);
      if (prims.length > 0 && mesh.nonDegenTris === 0) state.failures.push('DEGENERATE_GEOMETRY');
      if (mesh.indices.length > 0) {
        const mRes = checkManifold(mesh.verts, mesh.indices);
        state.nonManifoldEdges += (budget.allow_open ? 0 : mRes.boundaryEdges) + mRes.nonManifoldEdges;
        if (mesh.noNormalTris > 0) {
          if (mRes.windingConflicts > 0) state.flippedTris += Math.min(mesh.noNormalTris, Math.max(1, Math.ceil(mRes.windingConflicts / 2)));
          else if (mRes.boundaryEdges === 0 && mRes.nonManifoldEdges === 0 && mRes.signedVolume < 0) state.flippedTris += mesh.noNormalTris;
        }
      }
    }
    const vramMb = estimateVramMb(chunks.gltf, chunks.bin, raw.byteLength);
    const flippedNormalsPct = state.checkedTris > 0 ? (state.flippedTris / state.checkedTris) * 100 : 0;
    const zRes = detectZFighting(state.allTris, budget.z_fighting_dist_m), zFightingPairs = zRes.pairs;
    if (zRes.capped) state.failures.push('Z_FIGHTING_LIMIT_EXCEEDED');
    const missingPbrChannels = checkPbr(chunks.gltf), groundContactErrMm = Number.isFinite(state.minY) ? Math.abs((state.minY - groundY) * 1000) : null;
    if (groundContactErrMm === null || state.checkedTris === 0) state.failures.push('EMPTY_GEOMETRY');
    else if (groundContactErrMm > budget.max_ground_contact_err_mm) state.failures.push('GROUND_CONTACT_ERR');
    if (state.triangles > budget.max_triangles) state.failures.push('TRIANGLES_OVER_BUDGET');
    if (state.drawCalls > budget.max_draw_calls) state.failures.push('DRAW_CALLS_OVER_BUDGET');
    if (vramMb > budget.max_vram_mb) state.failures.push('VRAM_OVER_BUDGET');
    if (state.nonManifoldEdges > 0) state.failures.push('NON_MANIFOLD_EDGES');
    if (flippedNormalsPct >= budget.max_flipped_normals_pct) state.failures.push('FLIPPED_NORMALS');
    if (zFightingPairs.length > 0) state.failures.push('Z_FIGHTING');
    if (missingPbrChannels.length > 0) state.failures.push('MISSING_PBR_CHANNELS');
    return compactGateResult({
      pass: state.failures.length === 0, profile: budgetProfile, triangles: state.triangles, draw_calls: state.drawCalls, vram_mb: vramMb, glb_gzip_mb: glbGzipMb,
      non_manifold_edges: state.nonManifoldEdges, flipped_normals_pct: flippedNormalsPct, z_fighting_pairs: zFightingPairs, missing_pbr_channels: missingPbrChannels,
      console_webgpu_errors: [], frame_p95_ms: null, ground_contact_err_mm: groundContactErrMm, failures: state.failures,
    });
  } catch { return failClosed(safeProfile, 'INTERNAL_ERROR'); }
}
