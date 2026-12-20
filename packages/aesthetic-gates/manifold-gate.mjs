#!/usr/bin/env node
// A 档确定性网格流形校验原语（MIT，零 GPL）。
// 可选加速后端：检测到 elalish/manifold（Apache-2.0，npm `manifold-3d` 或 CLI `manifold`）时可调用修复；
// 任意无外部二进制环境下均执行内置精确拓扑检查（边界边、非流形边、绕序冲突、退化面、重复面、越界索引、非有限顶点），绝不假绿。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

const EXIT_OK = 0;
const EXIT_FAIL = 4;
const EXIT_USAGE = 2;
const MAX_EXTERNAL_BUFFER_BYTES = 256 * 1024 * 1024; // 256 MiB

function hasCli(cmd) {
  const r = spawnSync(cmd, ['--help'], { encoding: 'utf8', timeout: 5000, windowsHide: true });
  return !r.error || r.error.code !== 'ENOENT';
}

export async function detectManifoldBackend() {
  try {
    await import('manifold-3d');
    return { backend: 'manifold-3d', accelerated: true, license: 'Apache-2.0' };
  } catch (err) {
    if (err?.code !== 'ERR_MODULE_NOT_FOUND' && err?.code !== 'MODULE_NOT_FOUND') {
      return { backend: 'builtin-topology', accelerated: false, license: 'MIT', warning: String(err.message || err) };
    }
  }
  if (hasCli('manifold')) {
    return { backend: 'manifold-cli', accelerated: true, license: 'Apache-2.0' };
  }
  return { backend: 'builtin-topology', accelerated: false, license: 'MIT' };
}

function normalizeMesh(mesh) {
  if (!mesh || typeof mesh !== 'object') {
    throw new TypeError('mesh must be an object with verts and tris');
  }
  const rawVerts = mesh.verts ?? mesh.vertices;
  const rawTris = mesh.tris ?? mesh.indices;
  if (!rawVerts || !rawTris || typeof rawVerts.length !== 'number' || typeof rawTris.length !== 'number') {
    throw new TypeError('mesh must provide numeric verts (or vertices) and tris (or indices) arrays');
  }
  if (rawVerts.length % 3 !== 0) {
    throw new RangeError(`verts length (${rawVerts.length}) must be a multiple of 3`);
  }
  if (rawTris.length % 3 !== 0) {
    throw new RangeError(`tris length (${rawTris.length}) must be a multiple of 3`);
  }
  return { verts: rawVerts, tris: rawTris };
}

function edgeKey(a, b) {
  return a < b ? `${a}:${b}` : `${b}:${a}`;
}

function triCanonicalKey(a, b, c) {
  const s = [a, b, c].sort((x, y) => x - y);
  return `${s[0]}:${s[1]}:${s[2]}`;
}

function findRoot(parent, i) {
  let r = i;
  while (parent[r] !== r) r = parent[r];
  while (parent[i] !== r) {
    const next = parent[i];
    parent[i] = r;
    i = next;
  }
  return r;
}

export function checkMeshManifold(mesh, options = {}) {
  const {
    allowOpen = false,
    allowDegenerate = false,
    allowDuplicateFaces = false,
    areaEps = 1e-12,
  } = options;

  const { verts, tris } = normalizeMesh(mesh);
  const nVerts = verts.length / 3;
  const nTris = tris.length / 3;

  let nonFiniteVertices = 0;
  for (let i = 0; i < verts.length; i += 3) {
    if (!Number.isFinite(verts[i]) || !Number.isFinite(verts[i + 1]) || !Number.isFinite(verts[i + 2])) {
      nonFiniteVertices++;
    }
  }

  let outOfBoundsIndices = 0;
  let degenerateTris = 0;
  let duplicateFaces = 0;
  let signedVolumeSix = 0;
  let surfaceArea = 0;

  // Map undirected edge key -> array of { tri, from, to }
  const edgeMap = new Map();
  const faceSeen = new Set();
  const parent = new Int32Array(nTris);
  for (let t = 0; t < nTris; t++) parent[t] = t;

  for (let t = 0; t < nTris; t++) {
    const a = tris[t * 3];
    const b = tris[t * 3 + 1];
    const c = tris[t * 3 + 2];
    if (
      !Number.isInteger(a) || !Number.isInteger(b) || !Number.isInteger(c) ||
      a < 0 || b < 0 || c < 0 || a >= nVerts || b >= nVerts || c >= nVerts
    ) {
      outOfBoundsIndices++;
      continue;
    }

    if (a === b || b === c || c === a) {
      degenerateTris++;
    } else {
      const ax = verts[a * 3], ay = verts[a * 3 + 1], az = verts[a * 3 + 2];
      const bx = verts[b * 3], by = verts[b * 3 + 1], bz = verts[b * 3 + 2];
      const cx = verts[c * 3], cy = verts[c * 3 + 1], cz = verts[c * 3 + 2];
      if (
        Number.isFinite(ax) && Number.isFinite(ay) && Number.isFinite(az) &&
        Number.isFinite(bx) && Number.isFinite(by) && Number.isFinite(bz) &&
        Number.isFinite(cx) && Number.isFinite(cy) && Number.isFinite(cz)
      ) {
        const abx = bx - ax, aby = by - ay, abz = bz - az;
        const acx = cx - ax, acy = cy - ay, acz = cz - az;
        const nx = aby * acz - abz * acy;
        const ny = abz * acx - abx * acz;
        const nz = abx * acy - aby * acx;
        const doubleArea = Math.hypot(nx, ny, nz);
        if (doubleArea <= areaEps * 2) {
          degenerateTris++;
        } else {
          surfaceArea += doubleArea * 0.5;
        }
        // Signed volume contribution: dot(a, b x c) / 6
        const bcx = by * cz - bz * cy;
        const bcy = bz * cx - bx * cz;
        const bcz = bx * cy - by * cx;
        signedVolumeSix += ax * bcx + ay * bcy + az * bcz;
      }
    }

    const fk = triCanonicalKey(a, b, c);
    if (faceSeen.has(fk)) duplicateFaces++;
    else faceSeen.add(fk);

    const halfEdges = [[a, b], [b, c], [c, a]];
    for (const [u, v] of halfEdges) {
      if (u === v) continue;
      const key = edgeKey(u, v);
      let list = edgeMap.get(key);
      if (!list) {
        list = [];
        edgeMap.set(key, list);
      }
      list.push({ tri: t, from: u, to: v });
    }
  }

  let boundaryEdges = 0;
  let nonManifoldEdges = 0;
  let windingConflicts = 0;
  const edgeCount = edgeMap.size;

  for (const list of edgeMap.values()) {
    const distinctTris = new Set(list.map(e => e.tri));
    if (distinctTris.size > 1) {
      const first = list[0].tri;
      for (const e of list) {
        if (e.tri !== first) {
          const rf = findRoot(parent, first);
          const re = findRoot(parent, e.tri);
          if (rf !== re) parent[re] = rf;
        }
      }
    }
    if (distinctTris.size === 1) {
      boundaryEdges++;
    } else if (distinctTris.size === 2) {
      // Exactly two adjacent triangles: must traverse shared edge in opposite directions.
      const dirA = list[0].from < list[0].to;
      const other = list.find(e => e.tri !== list[0].tri);
      const dirB = other.from < other.to;
      if (dirA === dirB) windingConflicts++;
    } else if (distinctTris.size >= 3) {
      nonManifoldEdges++;
    }
  }

  const roots = new Set();
  for (let t = 0; t < nTris; t++) roots.add(findRoot(parent, t));
  const components = nTris === 0 ? 0 : roots.size;
  const signedVolume = signedVolumeSix / 6;

  const violations = [];
  if (nTris === 0) violations.push({ code: 'EMPTY_MESH', message: 'mesh contains zero triangles' });
  if (nonFiniteVertices > 0) violations.push({ code: 'NON_FINITE_VERTEX', count: nonFiniteVertices, message: `${nonFiniteVertices} vertex(es) contain NaN/Infinity` });
  if (outOfBoundsIndices > 0) violations.push({ code: 'OUT_OF_BOUNDS_INDEX', count: outOfBoundsIndices, message: `${outOfBoundsIndices} triangle(s) reference invalid/out-of-bounds vertex indices` });
  if (!allowOpen && boundaryEdges > 0) violations.push({ code: 'BOUNDARY_EDGES', count: boundaryEdges, message: `${boundaryEdges} open boundary edge(s) detected (not watertight)` });
  if (nonManifoldEdges > 0) violations.push({ code: 'NON_MANIFOLD_EDGES', count: nonManifoldEdges, message: `${nonManifoldEdges} non-manifold edge(s) shared by >= 3 faces` });
  if (windingConflicts > 0) violations.push({ code: 'WINDING_CONFLICTS', count: windingConflicts, message: `${windingConflicts} edge(s) have inconsistent/flipped triangle winding` });
  if (!allowDegenerate && degenerateTris > 0) violations.push({ code: 'DEGENERATE_TRIANGLES', count: degenerateTris, message: `${degenerateTris} degenerate (zero-area or duplicate-vertex) triangle(s)` });
  if (!allowDuplicateFaces && duplicateFaces > 0) violations.push({ code: 'DUPLICATE_FACES', count: duplicateFaces, message: `${duplicateFaces} duplicate face(s) detected` });

  const watertight =
    nTris > 0 &&
    nonFiniteVertices === 0 &&
    outOfBoundsIndices === 0 &&
    boundaryEdges === 0 &&
    nonManifoldEdges === 0 &&
    windingConflicts === 0 &&
    degenerateTris === 0 &&
    duplicateFaces === 0;

  return {
    gate: 'manifold-gate',
    backend: 'builtin-topology',
    pass: violations.length === 0,
    watertight,
    nVerts,
    nTris,
    edgeCount,
    boundaryEdges,
    nonManifoldEdges,
    windingConflicts,
    degenerateTris,
    duplicateFaces,
    outOfBoundsIndices,
    nonFiniteVertices,
    components,
    surfaceArea,
    signedVolume,
    violations,
  };
}

export async function repairMeshWithManifold(mesh) {
  const { verts, tris } = normalizeMesh(mesh);
  const before = checkMeshManifold({ verts, tris });
  const env = await detectManifoldBackend();
  if (env.backend !== 'manifold-3d') {
    return {
      repaired: false,
      backend: env.backend,
      accelerated: false,
      reason: 'optional Apache-2.0 manifold-3d runtime not installed; built-in topology check executed without destructive auto-repair',
      before,
      after: before,
    };
  }
  const Module = (await import('manifold-3d')).default;
  const wasm = await Module();
  wasm.setup();
  const m = new wasm.Manifold(new wasm.Mesh({
    numProp: 3,
    vertProperties: Float32Array.from(verts),
    triVerts: Uint32Array.from(tris),
  }));
  const out = m.getMesh();
  const repairedMesh = {
    verts: Float64Array.from(out.vertProperties),
    tris: Uint32Array.from(out.triVerts),
  };
  const after = checkMeshManifold(repairedMesh);
  m.delete();
  return {
    repaired: true,
    backend: 'manifold-3d',
    accelerated: true,
    mesh: repairedMesh,
    before,
    after,
  };
}

export function parseObjToMesh(text) {
  const verts = [];
  const tris = [];
  const lines = String(text).split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const parts = line.split(/\s+/);
    if (parts[0] === 'v' && parts.length >= 4) {
      verts.push(Number(parts[1]), Number(parts[2]), Number(parts[3]));
    } else if (parts[0] === 'f' && parts.length >= 4) {
      const nVerts = verts.length / 3;
      const faceIdx = parts.slice(1).map(tok => {
        const rawIdx = Number(tok.split('/')[0]);
        return rawIdx < 0 ? nVerts + rawIdx : rawIdx - 1;
      });
      for (let i = 1; i + 1 < faceIdx.length; i++) {
        tris.push(faceIdx[0], faceIdx[i], faceIdx[i + 1]);
      }
    }
  }
  return { verts, tris };
}

function readDataUriBuffer(uri) {
  const m = /^data:[^;,]*;base64,(.+)$/i.exec(uri);
  if (!m) throw new Error(`unsupported buffer URI in glTF mesh extraction: ${uri.slice(0, 48)}`);
  return Buffer.from(m[1], 'base64');
}

function readSafeExternalBuffer(baseDir, uri, declaredByteLength) {
  if (typeof uri !== 'string' || !uri.length) {
    throw new Error('glTF buffer uri must be a non-empty string');
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(uri)) {
    throw new Error(`disallowed URI scheme in external buffer uri: ${uri.slice(0, 64)}`);
  }
  let decoded;
  try {
    decoded = decodeURIComponent(uri);
  } catch {
    throw new Error('glTF buffer uri contains invalid percent-encoding');
  }
  if (decoded.includes('\0')) {
    throw new Error('glTF buffer uri contains null byte');
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(decoded)) {
    throw new Error(`disallowed URI scheme in decoded buffer uri: ${decoded.slice(0, 64)}`);
  }
  if (
    path.isAbsolute(uri) ||
    path.isAbsolute(decoded) ||
    decoded.startsWith('/') ||
    decoded.startsWith('\\') ||
    /^[a-zA-Z]:[\\/]/.test(decoded)
  ) {
    throw new Error(`absolute path is not allowed in external buffer uri: ${uri.slice(0, 64)}`);
  }
  if (decoded.split(/[\\/]+/).includes('..')) {
    throw new Error(`path traversal ("..") is not allowed in external buffer uri: ${uri.slice(0, 64)}`);
  }
  if (declaredByteLength !== undefined && (!Number.isSafeInteger(declaredByteLength) || declaredByteLength < 0 || declaredByteLength > MAX_EXTERNAL_BUFFER_BYTES)) {
    throw new Error(`invalid or excessive buffer byteLength: ${JSON.stringify(declaredByteLength)}`);
  }
  const realBase = fs.realpathSync(baseDir);
  const resolved = path.resolve(baseDir, decoded);
  const realResolved = fs.realpathSync(resolved);
  const basePrefix = realBase.endsWith(path.sep) ? realBase : realBase + path.sep;
  if (realResolved === realBase || !realResolved.startsWith(basePrefix)) {
    throw new Error(`external buffer path escapes base directory: ${uri.slice(0, 64)}`);
  }
  const st = fs.statSync(realResolved);
  if (!st.isFile()) {
    throw new Error(`external buffer path is not a regular file: ${uri.slice(0, 64)}`);
  }
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0);
  const fd = fs.openSync(realResolved, flags);
  try {
    const fst = fs.fstatSync(fd);
    if (!fst.isFile()) {
      throw new Error(`external buffer path is not a regular file: ${uri.slice(0, 64)}`);
    }
    if (fst.size > MAX_EXTERNAL_BUFFER_BYTES) {
      throw new Error(`external buffer file size (${fst.size}) exceeds max allowed (${MAX_EXTERNAL_BUFFER_BYTES})`);
    }
    if (declaredByteLength !== undefined && fst.size < declaredByteLength) {
      throw new Error(`external buffer file size (${fst.size}) is smaller than declared byteLength (${declaredByteLength})`);
    }
    const readLen = declaredByteLength !== undefined ? declaredByteLength : fst.size;
    const out = Buffer.allocUnsafe(readLen);
    let total = 0;
    while (total < readLen) {
      const n = fs.readSync(fd, out, total, readLen - total, total);
      if (n <= 0) throw new Error(`external buffer truncated while reading (${total} < ${readLen})`);
      total += n;
    }
    return out;
  } finally {
    fs.closeSync(fd);
  }
}

function componentReader(buf, byteOffset, componentType) {
  switch (componentType) {
    case 5120: return buf.readInt8(byteOffset);
    case 5121: return buf.readUInt8(byteOffset);
    case 5122: return buf.readInt16LE(byteOffset);
    case 5123: return buf.readUInt16LE(byteOffset);
    case 5125: return buf.readUInt32LE(byteOffset);
    case 5126: return buf.readFloatLE(byteOffset);
    default: throw new Error(`unsupported accessor componentType: ${componentType}`);
  }
}

function componentSize(componentType) {
  switch (componentType) {
    case 5120:
    case 5121: return 1;
    case 5122:
    case 5123: return 2;
    case 5125:
    case 5126: return 4;
    default: throw new Error(`unsupported accessor componentType: ${componentType}`);
  }
}

export function parseGltfToMesh(json, buffers) {
  const verts = [];
  const tris = [];
  for (const mesh of json.meshes || []) {
    for (const prim of mesh.primitives || []) {
      if (prim.mode !== undefined && prim.mode !== 4) {
        throw new Error(`unsupported glTF primitive mode ${prim.mode} (only TRIANGLES=4 is allowed)`);
      }
      const posIdx = prim.attributes?.POSITION;
      if (!Number.isInteger(posIdx)) continue;
      const acc = json.accessors?.[posIdx];
      const bv = json.bufferViews?.[acc?.bufferView];
      const bin = buffers[bv?.buffer];
      if (!acc || !bv || !bin) throw new Error('glTF POSITION accessor references missing bufferView/buffer');
      if (!Number.isSafeInteger(acc.count) || acc.count < 0) {
        throw new Error(`invalid glTF POSITION accessor count: ${JSON.stringify(acc.count)}`);
      }
      const bvOffset = bv.byteOffset ?? 0;
      const bvLen = bv.byteLength;
      const accOffset = acc.byteOffset ?? 0;
      if (!Number.isSafeInteger(bvOffset) || bvOffset < 0 || !Number.isSafeInteger(bvLen) || bvLen < 0 || bvOffset + bvLen > bin.byteLength) {
        throw new Error('glTF POSITION bufferView exceeds backing buffer bounds');
      }
      if (!Number.isSafeInteger(accOffset) || accOffset < 0) {
        throw new Error('glTF POSITION accessor byteOffset is invalid');
      }
      const stride = bv.byteStride || 12;
      if (stride < 12) throw new Error(`glTF POSITION bufferView byteStride (${stride}) is smaller than 12 bytes`);
      if (acc.count > 0 && accOffset + (acc.count - 1) * stride + 12 > bvLen) {
        throw new Error('glTF POSITION accessor exceeds bufferView bounds');
      }
      const base = bvOffset + accOffset;
      const vOffset = verts.length / 3;
      for (let i = 0; i < acc.count; i++) {
        const off = base + i * stride;
        verts.push(bin.readFloatLE(off), bin.readFloatLE(off + 4), bin.readFloatLE(off + 8));
      }
      if (Number.isInteger(prim.indices)) {
        const idxAcc = json.accessors?.[prim.indices];
        const idxBv = json.bufferViews?.[idxAcc?.bufferView];
        const idxBin = buffers[idxBv?.buffer];
        if (!idxAcc || !idxBv || !idxBin) throw new Error('glTF indices accessor references missing bufferView/buffer');
        if (!Number.isSafeInteger(idxAcc.count) || idxAcc.count < 0) {
          throw new Error(`invalid glTF indices accessor count: ${JSON.stringify(idxAcc.count)}`);
        }
        const idxBvOffset = idxBv.byteOffset ?? 0;
        const idxBvLen = idxBv.byteLength;
        const idxAccOffset = idxAcc.byteOffset ?? 0;
        if (!Number.isSafeInteger(idxBvOffset) || idxBvOffset < 0 || !Number.isSafeInteger(idxBvLen) || idxBvLen < 0 || idxBvOffset + idxBvLen > idxBin.byteLength) {
          throw new Error('glTF indices bufferView exceeds backing buffer bounds');
        }
        if (!Number.isSafeInteger(idxAccOffset) || idxAccOffset < 0) {
          throw new Error('glTF indices accessor byteOffset is invalid');
        }
        const cSize = componentSize(idxAcc.componentType);
        const iStride = idxBv.byteStride || cSize;
        if (iStride < cSize) throw new Error(`glTF indices bufferView byteStride (${iStride}) is smaller than component size (${cSize})`);
        if (idxAcc.count > 0 && idxAccOffset + (idxAcc.count - 1) * iStride + cSize > idxBvLen) {
          throw new Error('glTF indices accessor exceeds bufferView bounds');
        }
        // 畸形索引数不得靠尾部截断凑整：缺角三角形会被当成完整面参与流形判定。
        if (idxAcc.count % 3 !== 0) {
          throw new Error(`glTF indices accessor count (${idxAcc.count}) is not a multiple of 3`);
        }
        const iBase = idxBvOffset + idxAccOffset;
        for (let i = 0; i < idxAcc.count; i++) {
          const rawIdx = componentReader(idxBin, iBase + i * iStride, idxAcc.componentType);
          if (!Number.isInteger(rawIdx) || rawIdx < 0 || rawIdx >= acc.count) {
            tris.push(-1);
          } else {
            tris.push(vOffset + rawIdx);
          }
        }
      } else {
        // 非索引 TRIANGLES primitive 也必须按单 primitive 校验顶点数为 3 的倍数，防双 primitive（如 4+5）拼接出虚构三角形。
        if (acc.count % 3 !== 0) {
          throw new Error(`glTF non-indexed POSITION accessor count (${acc.count}) is not a multiple of 3`);
        }
        for (let i = 0; i < acc.count; i++) tris.push(vOffset + i);
      }
    }
  }
  return { verts, tris };
}

function loadGlbComponents(buf) {
  if (buf.byteLength < 20 || buf.readUInt32LE(0) !== 0x46546c67) {
    throw new Error('invalid GLB header');
  }
  let offset = 12;
  let json = null;
  let bin = null;
  while (offset + 8 <= buf.byteLength) {
    const chunkLen = buf.readUInt32LE(offset);
    const chunkType = buf.readUInt32LE(offset + 4);
    offset += 8;
    const chunkData = buf.subarray(offset, offset + chunkLen);
    if (chunkType === 0x4e4f534a) json = JSON.parse(chunkData.toString('utf8'));
    else if (chunkType === 0x004e4942) bin = chunkData;
    offset += chunkLen;
  }
  if (!json) throw new Error('GLB missing JSON chunk');
  const buffers = (json.buffers || []).map((b, i) => {
    if (b.uri) return readDataUriBuffer(b.uri);
    if (i === 0 && bin) return bin;
    throw new Error(`GLB buffer[${i}] has no backing BIN chunk or data URI`);
  });
  return { json, buffers };
}

export function checkMeshFile(filePath, options = {}) {
  const abs = path.resolve(filePath);
  const ext = path.extname(abs).toLowerCase();
  let mesh;
  if (ext === '.json') {
    mesh = JSON.parse(fs.readFileSync(abs, 'utf8'));
  } else if (ext === '.obj') {
    mesh = parseObjToMesh(fs.readFileSync(abs, 'utf8'));
  } else if (ext === '.glb') {
    const { json, buffers } = loadGlbComponents(fs.readFileSync(abs));
    mesh = parseGltfToMesh(json, buffers);
  } else if (ext === '.gltf') {
    const json = JSON.parse(fs.readFileSync(abs, 'utf8'));
    const dir = path.dirname(abs);
    const buffers = (json.buffers || []).map(b => {
      if (!b || !b.uri) throw new Error('glTF buffer missing uri');
      if (/^data:/i.test(b.uri)) return readDataUriBuffer(b.uri);
      return readSafeExternalBuffer(dir, b.uri, b.byteLength);
    });
    mesh = parseGltfToMesh(json, buffers);
  } else {
    throw new Error(`unsupported mesh file extension: ${ext}`);
  }
  const result = checkMeshManifold(mesh, options);
  return { file: abs, ...result };
}

function main(argv) {
  const args = argv.slice(2);
  if (args.includes('--help') || args.includes('-h') || args.length === 0) {
    process.stdout.write('Usage: node packages/aesthetic-gates/manifold-gate.mjs <mesh.json|obj|gltf|glb> [--json] [--allow-open]\n');
    return args.length === 0 ? EXIT_USAGE : EXIT_OK;
  }
  const jsonOut = args.includes('--json');
  const allowOpen = args.includes('--allow-open');
  const file = args.find(a => !a.startsWith('-'));
  if (!file) {
    process.stderr.write('Missing mesh file path\n');
    return EXIT_USAGE;
  }
  let res;
  try {
    res = checkMeshFile(file, { allowOpen });
  } catch (err) {
    res = { gate: 'manifold-gate', file: path.resolve(file), pass: false, watertight: false, violations: [{ code: 'LOAD_ERROR', message: String(err.message || err) }] };
  }
  if (jsonOut) {
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
  } else {
    process.stdout.write(`[manifold-gate] ${res.pass ? 'PASS' : 'FAIL'} ${res.file} (boundary=${res.boundaryEdges ?? '?'}, nonManifold=${res.nonManifoldEdges ?? '?'}, winding=${res.windingConflicts ?? '?'})\n`);
    for (const v of res.violations || []) process.stdout.write(`  - [${v.code}] ${v.message}\n`);
  }
  return res.pass ? EXIT_OK : EXIT_FAIL;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  process.exitCode = main(process.argv);
}
