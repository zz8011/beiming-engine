// 北冥 A 档确定性校验原语正向 + 负向必红单测套（MIT，零 GPL）。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

import {
  checkExrExposure,
  checkMeshFile,
  checkMeshManifold,
  detectGltfValidator,
  parseGltfToMesh,
  parseObjToMesh,
  repairMeshWithManifold,
  validateGltfBuffer,
  validateGltfFile,
  writeExrFloat32,
} from './index.mjs';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));;
const MANIFOLD_CLI = path.join(THIS_DIR, 'manifold-gate.mjs');
const GLTF_CLI = path.join(THIS_DIR, 'gltf-gate.mjs');
const EXR_CLI = path.join(THIS_DIR, 'exr-exposure-gate.mjs');

// 逐条 P2 的真实样本登记：每条只在对应用例体执行到断言点后才记一笔，缺一条即整文件 FAIL。
const P2_ITEMS = ['EXP-PR271-P2-1', 'EXP-PR271-P2-2', 'EXP-PR271-P2-3', 'EXP-PR271-P2-4', 'BE291-P2-1', 'BE291-P2-2', 'BE293-P2-2', 'BE293-P2-3'];
const p2Seen = new Set();
const markP2 = id => p2Seen.add(id);

test.after(() => {
  console.log(`# p2_items_verified=${p2Seen.size}/${P2_ITEMS.length} scope=aesthetic-gates${NAME_FILTERED ? ' name-filtered，未判定' : ''} (${P2_ITEMS.join(' ')})`);
  if (!NAME_FILTERED) assert.deepEqual(P2_ITEMS.filter(id => !p2Seen.has(id)), []);
});


// 名字过滤（run-tests --grep / --skip-grep）下被滤掉的用例不算欠样本：只报告、不判定分母。
const NAME_FILTERED = process.execArgv.some(a => /^--test-(name|skip)-pattern/.test(a));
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

// ───────────────────── 4. R1 P1 Regression Tests ─────────────────────

function makeExrHeaderBytes(width, height, compression) {
  const parts = [];
  const pushU32 = v => { const b = Buffer.allocUnsafe(4); b.writeUInt32LE(v >>> 0, 0); parts.push(b); };
  const pushAttr = (name, type, payload) => {
    parts.push(Buffer.from(`${name}\0`, 'ascii'));
    parts.push(Buffer.from(`${type}\0`, 'ascii'));
    pushU32(payload.byteLength);
    parts.push(payload);
  };
  pushU32(20000630);
  pushU32(2);
  const chChunks = [];
  for (const chName of ['A', 'B', 'G', 'R']) {
    const ch = Buffer.alloc(chName.length + 1 + 16);
    ch.write(`${chName}\0`, 0, 'ascii');
    const o = chName.length + 1;
    ch.writeInt32LE(2, o); // FLOAT
    ch.writeUInt8(0, o + 4);
    ch.writeInt32LE(1, o + 8);
    ch.writeInt32LE(1, o + 12);
    chChunks.push(ch);
  }
  chChunks.push(Buffer.from([0]));
  pushAttr('channels', 'chlist', Buffer.concat(chChunks));
  pushAttr('compression', 'compression', Buffer.from([compression]));
  const dw = Buffer.allocUnsafe(16);
  dw.writeInt32LE(0, 0);
  dw.writeInt32LE(0, 4);
  dw.writeInt32LE(width - 1, 8);
  dw.writeInt32LE(height - 1, 12);
  pushAttr('dataWindow', 'box2i', dw);
  pushAttr('displayWindow', 'box2i', Buffer.from(dw));
  parts.push(Buffer.from([0]));
  return Buffer.concat(parts);
}

function getExrOffsetTableStart(buf) {
  let offset = 8;
  while (offset < buf.byteLength) {
    if (buf[offset] === 0) return offset + 1;
    offset = buf.indexOf(0, offset) + 1;
    offset = buf.indexOf(0, offset) + 1;
    const size = buf.readUInt32LE(offset);
    offset += 4 + size;
  }
  throw new Error('header terminator not found');
}

test('P1-1 (negative): external buffer path traversal, schemes, directory, non-regular file, and oversized file fail closed', () => {
  const root = makeTempDir('bm-p1-1-');
  try {
    const sub = path.join(root, 'asset');
    fs.mkdirSync(sub);
    fs.writeFileSync(path.join(root, 'outside.bin'), Buffer.alloc(64));
    const oversizedPath = path.join(sub, 'huge.bin');
    const hugeFd = fs.openSync(oversizedPath, 'w');
    fs.ftruncateSync(hugeFd, 256 * 1024 * 1024 + 1);
    fs.closeSync(hugeFd);

    const badUris = [
      '../outside.bin',
      '/etc/passwd',
      'file:///etc/passwd',
      '.',
      'huge.bin',
    ];
    // 指向目录外常规文件的符号链接：路径分量本身干净，只有解析真实路径才拦得住
    fs.symlinkSync(path.join('..', 'outside.bin'), path.join(sub, 'outside_link.bin'));
    badUris.push('outside_link.bin');
    markP2('EXP-PR271-P2-4');
    if (fs.existsSync('/dev/zero')) {
      const linkZero = path.join(sub, 'zero_link.bin');
      fs.symlinkSync('/dev/zero', linkZero);
      badUris.push('zero_link.bin');
    }
    const fifoPath = path.join(sub, 'pipe.bin');
    const mkfifo = spawnSync('mkfifo', [fifoPath], { encoding: 'utf8' });
    if (mkfifo.status === 0) {
      badUris.push('pipe.bin');
    }

    for (const uri of badUris) {
      const gltf = JSON.stringify({
        asset: { version: '2.0' },
        buffers: [{ byteLength: 36, uri }],
        bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: 36 }],
        accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: 'VEC3' }],
        meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
      });
      const gltfPath = path.join(sub, 'bad.gltf');
      fs.writeFileSync(gltfPath, gltf, 'utf8');

      const gltfRes = validateGltfFile(gltfPath, { useExternal: false });
      assert.equal(gltfRes.pass, false, `gltf-gate MUST reject uri=${uri}`);
      assert.ok(gltfRes.numErrors >= 1, `gltf-gate MUST emit error for uri=${uri}`);

      assert.throws(() => checkMeshFile(gltfPath), `manifold-gate MUST reject uri=${uri}`);
    }

    // Positive control: valid local relative .bin passes gltf-gate
    const okPositions = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
    fs.writeFileSync(path.join(sub, 'ok.bin'), Buffer.from(okPositions.buffer));
    const okGltfPath = path.join(sub, 'ok.gltf');
    fs.writeFileSync(okGltfPath, JSON.stringify({
      asset: { version: '2.0' },
      buffers: [{ byteLength: 36, uri: 'ok.bin' }],
      bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: 36 }],
      accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: 'VEC3' }],
      meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
    }), 'utf8');
    const okRes = validateGltfFile(okGltfPath, { useExternal: false });
    assert.equal(okRes.pass, true, JSON.stringify(okRes.errors));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('P1-2 (negative): EXR zip bomb, excessive dimensions, tampered yCoord, and duplicate offset table fail closed', () => {
  // 1. Excessive dimensions (> 67_108_864 pixels)
  const hugeHeader = makeExrHeaderBytes(10000, 10000, 0);
  assert.throws(() => checkExrExposure(hugeHeader), /exceed max allowed/);

  // 2. ZIPS zip bomb (decompressed > expectedSize while packedSize < expectedSize)
  const zw = 8, zh = 1;
  const expectedZips = zw * 4 * 4; // 128 bytes
  const bombZipsPayload = zlib.deflateSync(Buffer.alloc(expectedZips + 64, 0));
  assert.ok(bombZipsPayload.byteLength < expectedZips);
  const zipsHdr = makeExrHeaderBytes(zw, zh, 2);
  const zipsOff = Buffer.alloc(8);
  zipsOff.writeBigUInt64LE(BigInt(zipsHdr.byteLength + 8), 0);
  const zipsBlkHdr = Buffer.alloc(8);
  zipsBlkHdr.writeInt32LE(0, 0);
  zipsBlkHdr.writeUInt32LE(bombZipsPayload.byteLength, 4);
  const zipsBomb = Buffer.concat([zipsHdr, zipsOff, zipsBlkHdr, bombZipsPayload]);
  assert.throws(() => checkExrExposure(zipsBomb), /ERR_BUFFER_TOO_LARGE/);

  // 3. ZIP (16-line) zip bomb
  const expectedZip = 8 * 16 * 4 * 4; // 2048 bytes
  const bombZipPayload = zlib.deflateSync(Buffer.alloc(expectedZip + 256, 0));
  assert.ok(bombZipPayload.byteLength < expectedZip);
  const zipHdr = makeExrHeaderBytes(8, 16, 3);
  const zipOff = Buffer.alloc(8);
  zipOff.writeBigUInt64LE(BigInt(zipHdr.byteLength + 8), 0);
  const zipBlkHdr = Buffer.alloc(8);
  zipBlkHdr.writeInt32LE(0, 0);
  zipBlkHdr.writeUInt32LE(bombZipPayload.byteLength, 4);
  const zipBomb = Buffer.concat([zipHdr, zipOff, zipBlkHdr, bombZipPayload]);
  assert.throws(() => checkExrExposure(zipBomb), /ERR_BUFFER_TOO_LARGE/);
  markP2('EXP-PR271-P2-4');

  // 4. Overexposed EXR tampered with yCoord = 9999 and INT_MAX
  const overExr = makeSolidExr(4, 4, 4.0, 4.0, 4.0);
  assert.equal(checkExrExposure(overExr).pass, false);
  const tableStart = getExrOffsetTableStart(overExr);
  for (const badY of [9999, 2147483647]) {
    const tampered = Buffer.from(overExr);
    const firstChunkPos = Number(tampered.readBigUInt64LE(tableStart));
    tampered.writeInt32LE(badY, firstChunkPos);
    assert.throws(() => checkExrExposure(tampered), /out of dataWindow/);
  }

  // 5. Overexposed row hidden by duplicating balanced row offset in offset table
  const w = 4, h = 4;
  const rgba = new Float32Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    const v = y === 0 ? 0.18 : 4.5;
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      rgba[i] = v; rgba[i + 1] = v; rgba[i + 2] = v; rgba[i + 3] = 1.0;
    }
  }
  const mixedExr = writeExrFloat32(w, h, rgba);
  const mixedTableStart = getExrOffsetTableStart(mixedExr);
  const row0Offset = mixedTableStart;
  const row0Pos = mixedExr.readBigUInt64LE(row0Offset);
  for (let y = 1; y < h; y++) {
    mixedExr.writeBigUInt64LE(row0Pos, mixedTableStart + y * 8);
  }
  assert.throws(() => checkExrExposure(mixedExr), /duplicate EXR scanline chunk offset/);
});

test('P1-3 (negative): multi-primitive out-of-bounds index pointing into next primitive and non-TRIANGLES mode fail closed', () => {
  // prim[0] has 3 vertices [0,1,2] and index 3 which previously aliased to prim[1]'s vertex 0
  const p0Verts = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]); // 36 bytes
  const p1Verts = new Float32Array([0, 0, 1, 1, 0, 1, 0, 1, 1]); // 36 bytes
  const p0Idx = new Uint16Array([0, 1, 3]); // 6 bytes; index 3 is out of bounds for prim[0]
  const p1Idx = new Uint16Array([0, 1, 2]); // 6 bytes
  const bin = Buffer.concat([
    Buffer.from(p0Verts.buffer),
    Buffer.from(p1Verts.buffer),
    Buffer.from(p0Idx.buffer),
    Buffer.from(p1Idx.buffer),
  ]);
  const gltf = {
    asset: { version: '2.0' },
    buffers: [{ byteLength: bin.byteLength }],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: 36 },
      { buffer: 0, byteOffset: 36, byteLength: 36 },
      { buffer: 0, byteOffset: 72, byteLength: 6 },
      { buffer: 0, byteOffset: 78, byteLength: 6 },
    ],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 3, type: 'VEC3' },
      { bufferView: 1, componentType: 5126, count: 3, type: 'VEC3' },
      { bufferView: 2, componentType: 5123, count: 3, type: 'SCALAR' },
      { bufferView: 3, componentType: 5123, count: 3, type: 'SCALAR' },
    ],
    meshes: [{
      primitives: [
        { attributes: { POSITION: 0 }, indices: 2 },
        { attributes: { POSITION: 1 }, indices: 3 },
      ],
    }],
  };
  const parsed = parseGltfToMesh(gltf, [bin]);
  const res = checkMeshManifold(parsed);
  assert.equal(res.pass, false);
  assert.ok(res.outOfBoundsIndices > 0, `expected outOfBoundsIndices > 0, got ${res.outOfBoundsIndices}`);
  assert.ok(res.violations.some(v => v.code === 'OUT_OF_BOUNDS_INDEX'));

  // Non-TRIANGLES mode (LINES=1) MUST be rejected
  const lineGltf = structuredClone(gltf);
  lineGltf.meshes[0].primitives[0].mode = 1;
  assert.throws(() => parseGltfToMesh(lineGltf, [bin]), /TRIANGLES/);

  // bufferView exceeding buffer bounds MUST be rejected
  const oobBvGltf = structuredClone(gltf);
  oobBvGltf.bufferViews[0].byteLength = 999;
  assert.throws(() => parseGltfToMesh(oobBvGltf, [bin]), /exceeds backing buffer bounds/);
});

test('P1-4 (negative): GLB v2 with BIN chunk and buffers[1] missing uri MUST FAIL with MISSING_BUFFER_URI', () => {
  const binChunkRaw = Buffer.alloc(16, 0);
  const gltf = {
    asset: { version: '2.0' },
    buffers: [
      { byteLength: 16 },
      { byteLength: 16 }, // buffers[1] missing uri
    ],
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
  const glb = Buffer.concat([header, jsonHdr, jsonBuf, binHdr, binChunkRaw]);

  const res = validateGltfBuffer(glb, { format: 'glb' });
  assert.equal(res.pass, false);
  assert.ok(res.errors.some(e => e.code === 'MISSING_BUFFER_URI' && e.pointer === '/buffers/1/uri'));
});

test('EXP-PR271-P2-1：内置校验已判 UNSAFE_BUFFER_URI 时不调用外部 gltf_validator', () => {
  const root = makeTempDir('bm-p2-1-');
  try {
    const sub = path.join(root, 'asset');
    fs.mkdirSync(sub);
    fs.writeFileSync(path.join(sub, 'ok.bin'), Buffer.from(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]).buffer));
    const writeGltf = (name, uri) => fs.writeFileSync(path.join(sub, name), JSON.stringify({
      asset: { version: '2.0' },
      buffers: [{ byteLength: 36, uri }],
      bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: 36 }],
      accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: 'VEC3' }],
      meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
    }), 'utf8');
    const seen = [];
    const stub = (file) => { seen.push(file); return { ran: true, errors: [], warnings: [], version: 'stub' }; };

    // 正对照：合法文件确实走到外部验证器，证明桩接上了（否则下面 0 次调用是空真）
    writeGltf('ok.gltf', 'ok.bin');
    const okRes = validateGltfFile(path.join(sub, 'ok.gltf'), { runExternal: stub });
    assert.deepEqual(seen, [path.join(sub, 'ok.gltf')]);
    assert.equal(okRes.backend, 'builtin-gltf2+gltf_validator(stub)');
    seen.length = 0;

    for (const uri of ['../outside.bin', 'file:///etc/passwd', '%2e%2e/outside.bin']) {
      writeGltf('bad.gltf', uri);
      const res = validateGltfFile(path.join(sub, 'bad.gltf'), { runExternal: stub });
      assert.ok(res.errors.some(e => e.code === 'UNSAFE_BUFFER_URI' && e.source === 'builtin'), uri);
      assert.equal(res.pass, false, uri);
      assert.deepEqual(seen, [], `越界 uri=${uri} 不得调用外部验证器`);
      assert.equal(res.backend, 'builtin-gltf2', uri);
    }
    markP2('EXP-PR271-P2-1');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('EXP-PR271-P2-2：单 primitive 索引数非 3 的倍数 fail-closed，allowOpen 也不得静默截断', () => {
  const build = (indices) => {
    const verts = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0, 1, 1, 0]);
    const idx = new Uint16Array(indices);
    const bin = Buffer.concat([Buffer.from(verts.buffer), Buffer.from(idx.buffer)]);
    return {
      bin,
      gltf: {
        asset: { version: '2.0' },
        buffers: [{ byteLength: bin.byteLength }],
        bufferViews: [
          { buffer: 0, byteOffset: 0, byteLength: 48 },
          { buffer: 0, byteOffset: 48, byteLength: idx.byteLength },
        ],
        accessors: [
          { bufferView: 0, componentType: 5126, count: 4, type: 'VEC3' },
          { bufferView: 1, componentType: 5123, count: idx.length, type: 'SCALAR' },
        ],
        meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }],
      },
    };
  };
  for (const indices of [[0], [0, 1], [0, 1, 2, 0], [0, 1, 2, 0, 1]]) {
    const { bin, gltf } = build(indices);
    assert.throws(() => parseGltfToMesh(gltf, [bin]), /indices accessor count \(\d+\) is not a multiple of 3/, `count=${indices.length}`);
  }
  // 多 primitive：坏的那个必须拦，前面已解析好的 primitive 不得掩盖
  const bad = build([0, 1, 2, 0]);
  const good = build([0, 1, 2, 0, 2, 3]);
  const multi = {
    ...bad.gltf,
    accessors: [...bad.gltf.accessors, ...good.gltf.accessors],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1 }, { attributes: { POSITION: 2 }, indices: 3 }] }],
  };
  assert.throws(() => parseGltfToMesh(multi, [bad.bin]), /not a multiple of 3/);

  // 文件入口 + allowOpen:true：面片缺角不再被放行成「开放网格」
  const root = makeTempDir('bm-p2-2-');
  try {
    for (const [indices, label] of [[[0, 1, 2, 0], 'bad'], [[0, 1, 2, 0, 2, 3], 'good']]) {
      const { bin, gltf } = build(indices);
      fs.writeFileSync(path.join(root, `${label}.bin`), bin);
      fs.writeFileSync(path.join(root, `${label}.gltf`), JSON.stringify({ ...gltf, buffers: [{ byteLength: bin.byteLength, uri: `${label}.bin` }] }), 'utf8');
    }
    assert.throws(() => checkMeshFile(path.join(root, 'bad.gltf'), { allowOpen: true }), /not a multiple of 3/);
    assert.throws(() => checkMeshFile(path.join(root, 'bad.gltf'), { allowOpen: false }), /not a multiple of 3/);
    const open = checkMeshFile(path.join(root, 'good.gltf'), { allowOpen: true });
    assert.equal(open.boundaryEdges, 4, '正对照：索引数合法的开放三角面在 allowOpen 下照常解析');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
  markP2('EXP-PR271-P2-2');
});

test('EXP-PR271-P2-3：EXR 单块解码字节上限护栏（通道数×宽 放大）', () => {
  const buildExr = ({ names, width, height, compression, payloads }) => {
    const channel = (chName) => {
      const ch = Buffer.alloc(chName.length + 1 + 16);
      ch.write(`${chName}\0`, 0, 'ascii');
      ch.writeInt32LE(2, chName.length + 1);
      ch.writeUInt32LE(1, chName.length + 1 + 8);
      ch.writeUInt32LE(1, chName.length + 1 + 12);
      return ch;
    };
    // 同名属性后者生效：替换用的 channels 排在表尾、结束符之前
    const withChannels = (base, chlist) => Buffer.concat([
      base.subarray(0, base.byteLength - 1),
      Buffer.from('channels\0chlist\0'),
      (() => { const b = Buffer.alloc(4); b.writeUInt32LE(chlist.byteLength); return b; })(),
      chlist,
      base.subarray(base.byteLength - 1),
    ]);
    const header = withChannels(makeExrHeaderBytes(width, height, compression), Buffer.concat([...names.map(channel), Buffer.from([0])]));
    const tableStart = getExrOffsetTableStart(header);
    let pos = tableStart + payloads.length * 8;
    const table = Buffer.alloc(payloads.length * 8);
    const blocks = payloads.map((payload, i) => {
      table.writeBigUInt64LE(BigInt(pos), i * 8);
      const blk = Buffer.alloc(8 + payload.byteLength);
      blk.writeInt32LE(i, 0);
      blk.writeUInt32LE(payload.byteLength, 4);
      payload.copy(blk, 8);
      pos += blk.byteLength;
      return blk;
    });
    return Buffer.concat([header, table, ...blocks]);
  };
  const manyNames = Array.from({ length: 8191 }, (_, i) => `layer.c${String(i).padStart(4, '0')}`).concat('R');
  const channelNames = ['R', 'G', 'B', 'A'].concat(Array.from({ length: 124 }, (_, i) => `layer.c${String(i).padStart(3, '0')}`));
  // 块内按通道平面排布：R 平面全 0.18，其余平面为 0
  const solid = (count) => {
    const plane = Buffer.alloc(8 * 4);
    for (let x = 0; x < 8; x++) plane.writeFloatLE(0.18, x * 4);
    return Buffer.concat([plane, Buffer.alloc((count - 1) * 32)]);
  };
  // 通道再多，只要 通道数×宽 的乘积在块预算内就放行（重 AOV 交付件合法）
  for (const count of [4, 65, 128]) {
    const res = checkExrExposure(buildExr({ names: channelNames.slice(0, count), width: 8, height: 1, compression: 0, payloads: [solid(count)] }));
    assert.equal(res.pass, true, `channels=${count}`);
    assert.equal(res.channels.length, count);
  }

  // 放大来自 通道数×宽：8192 通道 × 2^14 宽 × 16 行 × float，像素数远在上限内，单块解码字节 8 GiB 超上限
  assert.throws(
    () => checkExrExposure(buildExr({ names: manyNames, width: 2 ** 14, height: 16, compression: 3, payloads: [Buffer.alloc(0)] })),
    /expected block size 8589934592 at chunk 0 exceeds max allowed \(268435456\)/,
  );
  // 宽图同理：16 行 × 2^21 宽 × 4 通道
  assert.throws(
    () => checkExrExposure(buildExr({ names: channelNames.slice(0, 4), width: 2 ** 21, height: 16, compression: 3, payloads: [Buffer.alloc(0)] })),
    /expected block size 536870912 at chunk 0 exceeds max allowed \(268435456\)/,
  );
  markP2('EXP-PR271-P2-3');
});

test('BE291-P2-1：images[].uri 越界（../、file://、http://、目录外 symlink、悬空 symlink、畸形编码）短路外部 gltf_validator', () => {
  const root = makeTempDir('bm-be291-p2-1-');
  try {
    const sub = path.join(root, 'asset');
    fs.mkdirSync(sub);
    fs.writeFileSync(path.join(root, 'outside.png'), Buffer.from([137, 80, 78, 71]));
    fs.writeFileSync(path.join(sub, 'ok.png'), Buffer.from([137, 80, 78, 71]));
    fs.mkdirSync(path.join(sub, 'textures'));
    fs.symlinkSync(path.join('..', 'outside.png'), path.join(sub, 'outside_link.png'));
    fs.symlinkSync(path.join('..', 'missing_outside.png'), path.join(sub, 'dangling_link.png'));

    const writeGltf = (name, imgUri) => fs.writeFileSync(path.join(sub, name), JSON.stringify({
      asset: { version: '2.0' },
      images: [{ uri: imgUri }],
    }), 'utf8');
    const seen = [];
    const stub = (file) => { seen.push(file); return { ran: true, errors: [], warnings: [], version: 'stub' }; };

    // 正对照：本地合法图片与内联 data URI 仍正常进入外部验证器
    for (const [name, uri] of [['ok.gltf', 'ok.png'], ['data.gltf', 'data:image/png;base64,iVBORw0KGgo=']]) {
      seen.length = 0;
      writeGltf(name, uri);
      const okRes = validateGltfFile(path.join(sub, name), { runExternal: stub });
      assert.equal(okRes.pass, true, `${name}: ${JSON.stringify(okRes.errors)}`);
      assert.deepEqual(seen, [path.join(sub, name)], name);
      assert.equal(okRes.backend, 'builtin-gltf2+gltf_validator(stub)', name);
    }

    const badCases = [
      ['../outside.png', 'UNSAFE_IMAGE_URI'],
      ['%2e%2e/outside.png', 'UNSAFE_IMAGE_URI'],
      ['file:///etc/passwd', 'UNSAFE_IMAGE_URI'],
      ['http://example.com/tex.png', 'UNSAFE_IMAGE_URI'],
      ['/etc/passwd', 'UNSAFE_IMAGE_URI'],
      ['outside_link.png', 'UNSAFE_IMAGE_URI'],
      ['dangling_link.png', 'UNSAFE_IMAGE_URI'],
      ['textures', 'INVALID_EXTERNAL_IMAGE'],
      ['bad%ZZ.png', 'INVALID_IMAGE_URI'],
    ];
    for (const [uri, expectedCode] of badCases) {
      seen.length = 0;
      writeGltf('bad.gltf', uri);
      const res = validateGltfFile(path.join(sub, 'bad.gltf'), { runExternal: stub });
      assert.equal(res.pass, false, `images[].uri=${uri} must fail`);
      assert.ok(res.errors.some(e => e.code === expectedCode && e.source === 'builtin'), `images[].uri=${uri} expected ${expectedCode}, got ${JSON.stringify(res.errors)}`);
      assert.deepEqual(seen, [], `越界 images[].uri=${uri} 不得调用外部验证器`);
      assert.equal(res.backend, 'builtin-gltf2', uri);
    }
    writeGltf('bad-data.gltf', 'data:not-valid');
    const badDataRes = validateGltfFile(path.join(sub, 'bad-data.gltf'), { useExternal: false });
    assert.equal(badDataRes.pass, false, 'malformed image data URI must fail');
    assert.ok(badDataRes.errors.some(e => e.code === 'INVALID_DATA_URI' && e.source === 'builtin'), JSON.stringify(badDataRes.errors));
    markP2('BE291-P2-1');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('BE291-P2-2：非索引 primitive 按单 primitive 校验顶点数为 3 的倍数，allowOpen 下双 primitive 4+5 必红', () => {
  const buildNonIndexed = (counts) => {
    const bufs = [];
    const bufferViews = [];
    const accessors = [];
    const primitives = [];
    let offset = 0;
    for (let p = 0; p < counts.length; p++) {
      const c = counts[p];
      const verts = new Float32Array(c * 3);
      for (let i = 0; i < c; i++) {
        verts[i * 3] = i + p * 10;
        verts[i * 3 + 1] = i % 2;
        verts[i * 3 + 2] = p;
      }
      const chunk = Buffer.from(verts.buffer);
      bufs.push(chunk);
      bufferViews.push({ buffer: 0, byteOffset: offset, byteLength: chunk.byteLength });
      accessors.push({ bufferView: p, componentType: 5126, count: c, type: 'VEC3' });
      primitives.push({ attributes: { POSITION: p } });
      offset += chunk.byteLength;
    }
    const bin = Buffer.concat(bufs);
    return {
      bin,
      gltf: {
        asset: { version: '2.0' },
        buffers: [{ byteLength: bin.byteLength }],
        bufferViews,
        accessors,
        meshes: [{ primitives }],
      },
    };
  };

  for (const count of [1, 2, 4, 5]) {
    const { bin, gltf } = buildNonIndexed([count]);
    assert.throws(() => parseGltfToMesh(gltf, [bin]), /non-indexed POSITION accessor count \(\d+\) is not a multiple of 3/, `count=${count}`);
  }

  // 核心负向用例：双 primitive 4+5=9 顶点拼接在 allowOpen:true 下严禁拼出虚构三角形并放行
  const root = makeTempDir('bm-be291-p2-2-');
  try {
    for (const [counts, label] of [[[4, 5], 'bad-4-5'], [[3, 3], 'good-3-3']]) {
      const { bin, gltf } = buildNonIndexed(counts);
      fs.writeFileSync(path.join(root, `${label}.bin`), bin);
      fs.writeFileSync(path.join(root, `${label}.gltf`), JSON.stringify({ ...gltf, buffers: [{ byteLength: bin.byteLength, uri: `${label}.bin` }] }), 'utf8');
    }
    const bad45 = buildNonIndexed([4, 5]);
    assert.throws(() => parseGltfToMesh(bad45.gltf, [bad45.bin]), /non-indexed POSITION accessor count \(4\) is not a multiple of 3/);
    assert.throws(() => checkMeshFile(path.join(root, 'bad-4-5.gltf'), { allowOpen: true }), /not a multiple of 3/);
    assert.throws(() => checkMeshFile(path.join(root, 'bad-4-5.gltf'), { allowOpen: false }), /not a multiple of 3/);

    const okOpen = checkMeshFile(path.join(root, 'good-3-3.gltf'), { allowOpen: true });
    assert.equal(okOpen.pass, true, '正对照：双非索引 3+3 三角面在 allowOpen 下照常放行');
    assert.equal(okOpen.boundaryEdges, 6);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
  markP2('BE291-P2-2');
});

test('BE293-P2-2：INVALID_EXTERNAL_BUFFER / MISSING_EXTERNAL_* / INVALID_DATA_URI 均短路外部 gltf_validator', () => {
  const root = makeTempDir('bm-be293-p2-2-');
  try {
    const sub = path.join(root, 'asset');
    fs.mkdirSync(sub);
    fs.mkdirSync(path.join(sub, 'bufdir'));
    fs.writeFileSync(path.join(sub, 'ok.bin'), Buffer.alloc(4));
    fs.writeFileSync(path.join(sub, 'ok.png'), Buffer.from([137, 80, 78, 71]));
    const seen = [];
    const stub = (file) => { seen.push(file); return { ran: true, errors: [], warnings: [], version: 'stub' }; };
    const runDoc = (name, doc) => {
      const p = path.join(sub, name);
      fs.writeFileSync(p, JSON.stringify({ asset: { version: '2.0' }, ...doc }), 'utf8');
      seen.length = 0;
      return { res: validateGltfFile(p, { runExternal: stub }), called: seen.length, p };
    };

    const ok = runDoc('ok.gltf', { buffers: [{ byteLength: 4, uri: 'ok.bin' }], images: [{ uri: 'ok.png' }] });
    assert.equal(ok.res.pass, true, JSON.stringify(ok.res.errors));
    assert.equal(ok.called, 1);

    const cases = [
      ['invalid-ext-buf.gltf', { buffers: [{ byteLength: 4, uri: 'bufdir' }] }, 'INVALID_EXTERNAL_BUFFER'],
      ['missing-ext-buf.gltf', { buffers: [{ byteLength: 4, uri: 'absent.bin' }] }, 'MISSING_EXTERNAL_BUFFER'],
      ['missing-ext-img.gltf', { images: [{ uri: 'absent.png' }] }, 'MISSING_EXTERNAL_IMAGE'],
      ['invalid-buf-data.gltf', { buffers: [{ byteLength: 4, uri: 'data:application/octet-stream;base64,ABC' }] }, 'INVALID_DATA_URI'],
      ['invalid-img-data.gltf', { images: [{ uri: 'data:not-valid' }] }, 'INVALID_DATA_URI'],
    ];
    for (const [name, doc, expectedCode] of cases) {
      const out = runDoc(name, doc);
      assert.equal(out.res.pass, false, `${name} must fail`);
      assert.ok(out.res.errors.some(e => e.code === expectedCode && e.source === 'builtin'), `${name} expected ${expectedCode}, got ${JSON.stringify(out.res.errors)}`);
      assert.equal(out.called, 0, `${name} (${expectedCode}) 不得调用外部验证器`);
      assert.equal(out.res.backend, 'builtin-gltf2', name);
    }
    markP2('BE293-P2-2');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('BE293-P2-3：useExternal:false 纯内置模式校验 base64 负载合法长度与填充格式', () => {
  const root = makeTempDir('bm-be293-p2-3-');
  try {
    const checkImgData = (uri) => {
      const p = path.join(root, 'img.gltf');
      fs.writeFileSync(p, JSON.stringify({ asset: { version: '2.0' }, images: [{ uri }] }), 'utf8');
      return validateGltfFile(p, { useExternal: false });
    };
    for (const valid of [
      'data:image/png;base64,AA==',
      'data:image/png;base64,AAA=',
      'data:image/png;base64,AAAA',
      'data:image/png;base64,iVBORw0KGgo=',
    ]) {
      const ok = checkImgData(valid);
      assert.equal(ok.pass, true, `valid data URI must pass: ${valid}, got ${JSON.stringify(ok.errors)}`);
    }
    for (const malformed of [
      'data:image/png;base64,',
      'data:image/png;base64,A',
      'data:image/png;base64,AB',
      'data:image/png;base64,ABC',
      'data:image/png;base64,ABCDE',
      'data:image/png;base64,iVBORw0KGgo',
      'data:image/png;base64,A===',
      'data:image/png;base64,====',
      'data:image/png;base64,AB=C',
      'data:image/png;base64,AB==ABCD',
    ]) {
      const bad = checkImgData(malformed);
      assert.equal(bad.pass, false, `malformed data URI must fail: ${malformed}`);
      assert.ok(bad.errors.some(e => e.code === 'INVALID_DATA_URI' && e.source === 'builtin'), `${malformed}: ${JSON.stringify(bad.errors)}`);
    }
    markP2('BE293-P2-3');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('V3-S3A：gltf-gate maxWarnings 阈值与 exr-exposure-gate 参数校验及 denominator/nonFiniteCount', () => {
  const root = makeTempDir('bm-v3-s3a-');
  try {
    const gltfPath = path.join(root, 'min.gltf');
    fs.writeFileSync(gltfPath, JSON.stringify({ asset: { version: '2.0' } }), 'utf8');
    const warnStub = () => ({ ran: true, errors: [], warnings: [{ code: 'W1', pointer: '/', message: 'w1', source: 'gltf_validator' }], version: 'stub' });
    assert.equal(validateGltfFile(gltfPath, { runExternal: warnStub }).pass, true);
    assert.equal(validateGltfFile(gltfPath, { runExternal: warnStub, maxWarnings: 1 }).pass, true);
    const failWarn = validateGltfFile(gltfPath, { runExternal: warnStub, maxWarnings: 0 });
    assert.equal(failWarn.pass, false);
    assert.ok(failWarn.errors.some(e => e.code === 'WARNINGS_EXCEEDED'));
    assert.throws(() => validateGltfFile(gltfPath, { useExternal: false, maxWarnings: -1 }), RangeError);

    const buf = writeExrFloat32(2, 2, new Float32Array([
      0.2, 0.2, 0.2, 1, 0.2, 0.2, 0.2, 1,
      0.2, 0.2, 0.2, 1, 0.2, 0.2, 0.2, 1,
    ]));
    const okExr = checkExrExposure(buf);
    assert.equal(okExr.pass, true);
    assert.equal(okExr.denominator, 4);
    assert.equal(okExr.nonFiniteCount, 0);
    assert.throws(() => checkExrExposure(buf, { highlightThreshold: 0.1, blackThreshold: 0.5 }), RangeError);
    assert.throws(() => checkExrExposure(buf, { maxHighlightClip: 1.5 }), RangeError);
    assert.throws(() => checkExrExposure(buf, { maxCrushedBlack: Number.NaN }), RangeError);

    const nanBuf = writeExrFloat32(2, 2, new Float32Array([
      Number.NaN, 0.2, 0.2, 1, 0.2, 0.2, 0.2, 1,
      0.2, 0.2, 0.2, 1, 0.2, 0.2, 0.2, 1,
    ]));
    const nanExr = checkExrExposure(nanBuf);
    assert.equal(nanExr.pass, false);
    assert.equal(nanExr.nonFiniteCount, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
