// 北冥 A 档确定性校验原语正向 + 负向必红单测套（MIT，零 GPL）。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  checkExrExposure,
  checkMeshManifold,
  detectGltfValidator,
  parseObjToMesh,
  repairMeshWithManifold,
  validateGltfBuffer,
  validateGltfFile,
  writeExrFloat32,
} from './index.mjs';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const MANIFOLD_CLI = path.join(THIS_DIR, 'manifold-gate.mjs');
const GLTF_CLI = path.join(THIS_DIR, 'gltf-gate.mjs');
const EXR_CLI = path.join(THIS_DIR, 'exr-exposure-gate.mjs');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

// Valid watertight tetrahedron with consistent outward CCW winding
function makeTetrahedron() {
  return {
    verts: [
      0, 0, 0,
      1, 0, 0,
      0, 1, 0,
      0, 0, 1,
    ],
    tris: [
      0, 2, 1,
      0, 1, 3,
      0, 3, 2,
      1, 2, 3,
    ],
  };
}

// Build a minimal valid triangle GLB v2 binary
function makeValidTriangleGlb() {
  const positions = new Float32Array([
    0, 0, 0,
    1, 0, 0,
    0, 1, 0,
  ]);
  const indices = new Uint16Array([0, 1, 2, 0]); // pad to 4-byte boundary (8 bytes)
  const posBytes = Buffer.from(positions.buffer, positions.byteOffset, positions.byteLength); // 36 bytes
  const idxBytes = Buffer.from(indices.buffer, indices.byteOffset, indices.byteLength); // 8 bytes
  const binChunkRaw = Buffer.concat([posBytes, idxBytes]); // 44 bytes (4-byte aligned)

  const gltf = {
    asset: { version: '2.0', generator: 'beiming-aesthetic-gates-test' },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0 }],
    buffers: [{ byteLength: binChunkRaw.byteLength }],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: 36, target: 34962 },
      { buffer: 0, byteOffset: 36, byteLength: 6, target: 34963 },
    ],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 3, type: 'VEC3', min: [0, 0, 0], max: [1, 1, 0] },
      { bufferView: 1, componentType: 5123, count: 3, type: 'SCALAR', min: [0], max: [2] },
    ],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }],
  };

  let jsonBuf = Buffer.from(JSON.stringify(gltf), 'utf8');
  const pad = (4 - (jsonBuf.byteLength % 4)) % 4;
  if (pad > 0) jsonBuf = Buffer.concat([jsonBuf, Buffer.alloc(pad, 0x20)]);

  const totalLen = 12 + 8 + jsonBuf.byteLength + 8 + binChunkRaw.byteLength;
  const header = Buffer.alloc(12);
  header.writeUInt32LE(0x46546c67, 0);
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(totalLen, 8);

  const jsonHdr = Buffer.alloc(8);
  jsonHdr.writeUInt32LE(jsonBuf.byteLength, 0);
  jsonHdr.writeUInt32LE(0x4e4f534a, 4);

  const binHdr = Buffer.alloc(8);
  binHdr.writeUInt32LE(binChunkRaw.byteLength, 0);
  binHdr.writeUInt32LE(0x004e4942, 4);

  return Buffer.concat([header, jsonHdr, jsonBuf, binHdr, binChunkRaw]);
}

function makeSolidExr(width, height, r, g, b, a = 1.0) {
  const rgba = new Float32Array(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    rgba[i * 4] = r;
    rgba[i * 4 + 1] = g;
    rgba[i * 4 + 2] = b;
    rgba[i * 4 + 3] = a;
  }
  return writeExrFloat32(width, height, rgba);
}

// ───────────────────────── 1. Manifold Gate ─────────────────────────

test('manifold-gate: watertight tetrahedron passes', async () => {
  const tet = makeTetrahedron();
  const res = checkMeshManifold(tet);
  assert.equal(res.pass, true);
  assert.equal(res.watertight, true);
  assert.equal(res.boundaryEdges, 0);
  assert.equal(res.nonManifoldEdges, 0);
  assert.equal(res.windingConflicts, 0);
  assert.equal(res.components, 1);

  const repairRes = await repairMeshWithManifold(tet);
  assert.equal(repairRes.after.watertight, true);
});

test('manifold-gate (negative): open mesh missing 1 face MUST FAIL with boundaryEdges > 0', () => {
  const tet = makeTetrahedron();
  const openMesh = { verts: tet.verts, tris: tet.tris.slice(0, 9) };
  const res = checkMeshManifold(openMesh);
  assert.equal(res.pass, false);
  assert.equal(res.watertight, false);
  assert.equal(res.boundaryEdges, 3);
  assert.ok(res.violations.some(v => v.code === 'BOUNDARY_EDGES'));
});

test('manifold-gate (negative): non-manifold shared edge (3 faces on 1 edge) MUST FAIL', () => {
  const mesh = {
    verts: [
      0, 0, 0,
      1, 0, 0,
      0, 1, 0,
      0, -1, 0,
      0, 0, 1,
    ],
    tris: [
      0, 1, 2,
      1, 0, 3,
      0, 1, 4,
    ],
  };
  const res = checkMeshManifold(mesh);
  assert.equal(res.pass, false);
  assert.equal(res.nonManifoldEdges, 1);
  assert.ok(res.violations.some(v => v.code === 'NON_MANIFOLD_EDGES'));
});

test('manifold-gate (negative): flipped face winding MUST FAIL with windingConflicts > 0', () => {
  const tet = makeTetrahedron();
  // Flip triangle 3 winding: [1, 2, 3] -> [1, 3, 2]
  const flipped = { verts: tet.verts, tris: [...tet.tris.slice(0, 9), 1, 3, 2] };
  const res = checkMeshManifold(flipped);
  assert.equal(res.pass, false);
  assert.equal(res.windingConflicts, 3);
  assert.ok(res.violations.some(v => v.code === 'WINDING_CONFLICTS'));
});

test('manifold-gate CLI (negative): OBJ open mesh exits non-zero (4)', () => {
  const dir = makeTempDir('bm-manifold-');
  try {
    const objPath = path.join(dir, 'open.obj');
    fs.writeFileSync(objPath, 'v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n', 'utf8');
    const parsed = parseObjToMesh(fs.readFileSync(objPath, 'utf8'));
    assert.equal(parsed.tris.length, 3);
    const run = spawnSync(process.execPath, [MANIFOLD_CLI, objPath, '--json'], { encoding: 'utf8' });
    assert.notEqual(run.status, 0);
    assert.equal(run.status, 4);
    const report = JSON.parse(run.stdout);
    assert.equal(report.pass, false);
    assert.equal(report.boundaryEdges, 3);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ───────────────────────── 2. glTF Gate ─────────────────────────

test('gltf-gate: valid minimal GLB v2 passes built-in and external gltf_validator when present', () => {
  const dir = makeTempDir('bm-gltf-ok-');
  try {
    const glbPath = path.join(dir, 'triangle.glb');
    fs.writeFileSync(glbPath, makeValidTriangleGlb());
    const builtin = validateGltfBuffer(fs.readFileSync(glbPath), { format: 'glb' });
    assert.equal(builtin.pass, true, JSON.stringify(builtin.errors));
    assert.equal(builtin.numErrors, 0);

    const extInfo = detectGltfValidator();
    const full = validateGltfFile(glbPath, { useExternal: true });
    assert.equal(full.pass, true, JSON.stringify(full.errors));
    if (extInfo.available) {
      assert.match(full.backend, /gltf_validator/);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('gltf-gate (negative): missing asset.version MUST FAIL', () => {
  const bad = JSON.stringify({ meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }] });
  const res = validateGltfBuffer(bad, { format: 'gltf' });
  assert.equal(res.pass, false);
  assert.ok(res.errors.some(e => e.code === 'MISSING_ASSET' || e.code === 'MISSING_ASSET_VERSION'));
});

test('gltf-gate (negative): corrupted bufferView out-of-bounds MUST FAIL', () => {
  const bad = JSON.stringify({
    asset: { version: '2.0' },
    buffers: [{ byteLength: 16, uri: 'data:application/octet-stream;base64,' + Buffer.alloc(16).toString('base64') }],
    bufferViews: [{ buffer: 0, byteOffset: 8, byteLength: 32 }],
  });
  const res = validateGltfBuffer(bad, { format: 'gltf' });
  assert.equal(res.pass, false);
  assert.ok(res.errors.some(e => e.code === 'BUFFER_VIEW_OUT_OF_BOUNDS'));
});

test('gltf-gate (negative): invalid accessor referencing missing bufferView and bad componentType MUST FAIL', () => {
  const bad = JSON.stringify({
    asset: { version: '2.0' },
    accessors: [{ bufferView: 9, componentType: 9999, count: 3, type: 'VEC3' }],
  });
  const res = validateGltfBuffer(bad, { format: 'gltf' });
  assert.equal(res.pass, false);
  assert.ok(res.errors.some(e => e.code === 'ACCESSOR_BAD_COMPONENT_TYPE'));
  assert.ok(res.errors.some(e => e.code === 'ACCESSOR_BAD_BUFFER_VIEW'));
});

test('gltf-gate (negative): corrupted GLB binary header / truncated chunk MUST FAIL', () => {
  const badMagic = Buffer.alloc(20, 0x41);
  const resMagic = validateGltfBuffer(badMagic, { format: 'glb' });
  assert.equal(resMagic.pass, false);
  assert.ok(resMagic.errors.some(e => e.code === 'GLB_BAD_MAGIC'));

  const valid = makeValidTriangleGlb();
  const truncated = valid.subarray(0, valid.byteLength - 16);
  const resTrunc = validateGltfBuffer(truncated, { format: 'glb' });
  assert.equal(resTrunc.pass, false);
  assert.ok(resTrunc.errors.some(e => e.code === 'GLB_LENGTH_MISMATCH' || e.code === 'GLB_CHUNK_OVERFLOW'));
});

test('gltf-gate CLI (negative): broken glTF file exits non-zero (4)', () => {
  const dir = makeTempDir('bm-gltf-bad-');
  try {
    const badPath = path.join(dir, 'broken.gltf');
    fs.writeFileSync(badPath, JSON.stringify({ asset: { version: '1.0' }, buffers: [{ byteLength: 8 }] }), 'utf8');
    const run = spawnSync(process.execPath, [GLTF_CLI, badPath, '--json'], { encoding: 'utf8' });
    assert.equal(run.status, 4);
    const report = JSON.parse(run.stdout);
    assert.equal(report.pass, false);
    assert.ok(report.numErrors >= 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ───────────────────────── 3. EXR Exposure Gate ─────────────────────────

test('exr-exposure-gate: balanced 32-bit float linear EXR passes', () => {
  const exr = makeSolidExr(16, 16, 0.18, 0.18, 0.18);
  const res = checkExrExposure(exr);
  assert.equal(res.pass, true);
  assert.equal(res.width, 16);
  assert.equal(res.height, 16);
  assert.equal(res.highlight_clip_ratio, 0);
  assert.equal(res.crushed_black_ratio, 0);
  assert.equal(res.nan_or_inf_ratio, 0);
  assert.ok(Math.abs(res.stats.meanLuminance - 0.18) < 1e-4);
});

test('exr-exposure-gate (negative): overexposed whiteout EXR (>2% clip) MUST FAIL and report highlight_clip_ratio', () => {
  const w = 10, h = 10; // 100 pixels
  const rgba = new Float32Array(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    // 10% of pixels blown out to 4.5 linear
    const v = i < 10 ? 4.5 : 0.18;
    rgba[i * 4] = v;
    rgba[i * 4 + 1] = v;
    rgba[i * 4 + 2] = v;
    rgba[i * 4 + 3] = 1.0;
  }
  const exr = writeExrFloat32(w, h, rgba);
  const res = checkExrExposure(exr);
  assert.equal(res.pass, false);
  assert.ok(Math.abs(res.highlight_clip_ratio - 0.1) < 1e-6);
  assert.ok(res.violations.some(v => v.code === 'HIGHLIGHT_CLIP_EXCEEDED'));
});

test('exr-exposure-gate (negative): crushed black EXR (>5% crushed) MUST FAIL', () => {
  const exr = makeSolidExr(8, 8, 0.0001, 0.0001, 0.0001);
  const res = checkExrExposure(exr);
  assert.equal(res.pass, false);
  assert.equal(res.crushed_black_ratio, 1);
  assert.ok(res.violations.some(v => v.code === 'CRUSHED_BLACK_EXCEEDED'));
});

test('exr-exposure-gate (negative): NaN poison pixel EXR MUST FAIL', () => {
  const w = 8, h = 8;
  const rgba = new Float32Array(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    rgba[i * 4] = 0.2;
    rgba[i * 4 + 1] = 0.2;
    rgba[i * 4 + 2] = 0.2;
    rgba[i * 4 + 3] = 1.0;
  }
  rgba[0] = Number.NaN;
  const exr = writeExrFloat32(w, h, rgba);
  const res = checkExrExposure(exr);
  assert.equal(res.pass, false);
  assert.ok(res.nan_or_inf_ratio > 0);
  assert.ok(res.violations.some(v => v.code === 'NON_FINITE_PIXELS'));
});

test('exr-exposure-gate CLI (negative): overexposed EXR file exits non-zero (4) and corrupted magic fails', () => {
  const dir = makeTempDir('bm-exr-');
  try {
    const overPath = path.join(dir, 'overexposed.exr');
    fs.writeFileSync(overPath, makeSolidExr(8, 8, 2.5, 2.5, 2.5));
    const run = spawnSync(process.execPath, [EXR_CLI, overPath, '--json'], { encoding: 'utf8' });
    assert.equal(run.status, 4);
    const report = JSON.parse(run.stdout);
    assert.equal(report.pass, false);
    assert.equal(report.highlight_clip_ratio, 1);

    const badPath = path.join(dir, 'corrupt.exr');
    fs.writeFileSync(badPath, Buffer.from('NOT_AN_EXR_FILE'));
    const badRun = spawnSync(process.execPath, [EXR_CLI, badPath, '--json'], { encoding: 'utf8' });
    assert.equal(badRun.status, 4);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
