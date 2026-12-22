// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
// Deterministic static GLB gate tests: positive fixtures, all 7 fail-closed negative classes,
// MCP schema alignment, and <= 350 token compact output invariant.

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import {
  BUDGET_PROFILES,
  SCHEMA_PATH,
  compactGateResult,
  gateInspectGlb,
} from './index.mjs';
import { detectZFighting } from './z-fighting.mjs';

const GLB_MAGIC = 0x46546c67;
const CHUNK_JSON = 0x4e4f534a;
const CHUNK_BIN = 0x004e4942;

let tmpRoot;
let outsideDir;
let posCount = 0;
let negCount = 0;
const negClasses = new Set();

test.before(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-3d-gate-'));
  outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-3d-gate-out-'));
});

test.after(() => {
  for (const d of [tmpRoot, outsideDir]) {
    if (d) fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
  console.log(`# sample_denominator positive=${posCount} negative=${negCount} negative_classes=${negClasses.size}/7`);
});

function pad4(buf, byte) {
  const rem = buf.byteLength % 4;
  return rem === 0 ? buf : Buffer.concat([buf, Buffer.alloc(4 - rem, byte)]);
}

function packGlb(gltfObj, binBuf = Buffer.alloc(0)) {
  const jsonChunk = pad4(Buffer.from(JSON.stringify(gltfObj), 'utf8'), 0x20);
  const binChunk = pad4(binBuf, 0x00);
  const hasBin = binChunk.byteLength > 0;
  const total = 12 + 8 + jsonChunk.byteLength + (hasBin ? 8 + binChunk.byteLength : 0);
  const out = Buffer.alloc(total);
  out.writeUInt32LE(GLB_MAGIC, 0);
  out.writeUInt32LE(2, 4);
  out.writeUInt32LE(total, 8);
  let off = 12;
  out.writeUInt32LE(jsonChunk.byteLength, off);
  out.writeUInt32LE(CHUNK_JSON, off + 4);
  jsonChunk.copy(out, off + 8);
  off += 8 + jsonChunk.byteLength;
  if (hasBin) {
    out.writeUInt32LE(binChunk.byteLength, off);
    out.writeUInt32LE(CHUNK_BIN, off + 4);
    binChunk.copy(out, off + 8);
  }
  return out;
}

// Closed unit cube [0..1] in Y (grounded at y=0), [-0.5..0.5] in X/Z, hard normals (24 verts, 12 tris).
function cubeGeometry({ omitFace = -1, flipFaceNormals = -1, invertWinding = false, extraFin = false } = {}) {
  const faces = [
    { n: [0, 0, 1], v: [[-0.5, 0, 0.5], [0.5, 0, 0.5], [0.5, 1, 0.5], [-0.5, 1, 0.5]] },
    { n: [0, 0, -1], v: [[0.5, 0, -0.5], [-0.5, 0, -0.5], [-0.5, 1, -0.5], [0.5, 1, -0.5]] },
    { n: [1, 0, 0], v: [[0.5, 0, 0.5], [0.5, 0, -0.5], [0.5, 1, -0.5], [0.5, 1, 0.5]] },
    { n: [-1, 0, 0], v: [[-0.5, 0, -0.5], [-0.5, 0, 0.5], [-0.5, 1, 0.5], [-0.5, 1, -0.5]] },
    { n: [0, 1, 0], v: [[-0.5, 1, 0.5], [0.5, 1, 0.5], [0.5, 1, -0.5], [-0.5, 1, -0.5]] },
    { n: [0, -1, 0], v: [[-0.5, 0, -0.5], [0.5, 0, -0.5], [0.5, 0, 0.5], [-0.5, 0, 0.5]] },
  ];
  const pos = [], nrm = [], idx = [];
  for (let f = 0; f < faces.length; f++) {
    if (f === omitFace) continue;
    const base = pos.length / 3;
    const sign = f === flipFaceNormals ? -1 : 1;
    for (const v of faces[f].v) {
      pos.push(...v);
      nrm.push(faces[f].n[0] * sign, faces[f].n[1] * sign, faces[f].n[2] * sign);
    }
    if (invertWinding) idx.push(base, base + 2, base + 1, base, base + 3, base + 2);
    else idx.push(base, base + 1, base + 2, base, base + 2, base + 3);
  }
  if (extraFin) {
    // Non-manifold fin sharing edge (-0.5,0,0.5)-(0.5,0,0.5) which already belongs to 2 faces.
    const base = pos.length / 3;
    pos.push(-0.5, 0, 0.5, 0.5, 0, 0.5, 0, 0.5, 1.5);
    nrm.push(0, 1, 0, 0, 1, 0, 0, 1, 0);
    idx.push(base, base + 1, base + 2);
  }
  return { pos, nrm, idx };
}

function buildGlbFromMesh(meshes, { nodeTransforms = [], materials, textures, images, withNormals = true, extraBlob = null } = {}) {
  const parts = [];
  const bufferViews = [];
  const accessors = [];
  let cursor = 0;
  const pushBuf = (buf, target) => {
    const pad = (4 - (cursor % 4)) % 4;
    if (pad) { parts.push(Buffer.alloc(pad)); cursor += pad; }
    const bvIdx = bufferViews.length;
    const bv = { buffer: 0, byteOffset: cursor, byteLength: buf.byteLength };
    if (target) bv.target = target;
    bufferViews.push(bv);
    parts.push(buf);
    cursor += buf.byteLength;
    return bvIdx;
  };
  const gltfMeshes = meshes.map(m => {
    const primitives = (Array.isArray(m) ? m : [m]).map(p => {
      const pBuf = Buffer.from(new Float32Array(p.pos).buffer);
      const pBv = pushBuf(pBuf, 34962);
      const posCount = p.pos.length / 3;
      const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
      for (let i = 0; i < posCount; i++) {
        for (let k = 0; k < 3; k++) {
          const v = p.pos[i * 3 + k];
          if (v < min[k]) min[k] = v;
          if (v > max[k]) max[k] = v;
        }
      }
      const pAcc = accessors.push({ bufferView: pBv, componentType: 5126, count: posCount, type: 'VEC3', min, max }) - 1;
      const attributes = { POSITION: pAcc };
      if (withNormals && p.nrm) {
        const nBuf = Buffer.from(new Float32Array(p.nrm).buffer);
        const nBv = pushBuf(nBuf, 34962);
        attributes.NORMAL = accessors.push({ bufferView: nBv, componentType: 5126, count: p.nrm.length / 3, type: 'VEC3' }) - 1;
      }
      const prim = { attributes, material: p.material ?? 0 };
      if (p.idx) {
        const use32 = posCount > 65535;
        const iBuf = Buffer.from((use32 ? new Uint32Array(p.idx) : new Uint16Array(p.idx)).buffer);
        const iBv = pushBuf(iBuf, 34963);
        prim.indices = accessors.push({ bufferView: iBv, componentType: use32 ? 5125 : 5123, count: p.idx.length, type: 'SCALAR' }) - 1;
      }
      return prim;
    });
    return { primitives };
  });
  const gltfImages = images?.map(img => {
    const bvIdx = pushBuf(img.data);
    return { bufferView: bvIdx, mimeType: img.mimeType || 'image/png' };
  });
  if (extraBlob) pushBuf(extraBlob);
  const bin = Buffer.concat(parts);
  const mats = materials !== undefined ? materials : [
    { pbrMetallicRoughness: { baseColorFactor: [0.8, 0.8, 0.8, 1], metallicFactor: 0.1, roughnessFactor: 0.6 } },
  ];
  const nodes = gltfMeshes.map((_, i) => ({ mesh: i, ...(nodeTransforms[i] || {}) }));
  const gltf = {
    asset: { version: '2.0', generator: 'beiming-3d-gate-test' },
    scene: 0,
    scenes: [{ nodes: nodes.map((_, i) => i) }],
    nodes,
    meshes: gltfMeshes,
    bufferViews,
    accessors,
    buffers: [{ byteLength: bin.byteLength }],
  };
  if (mats !== null) gltf.materials = mats;
  if (textures) gltf.textures = textures;
  if (gltfImages) gltf.images = gltfImages;
  return packGlb(gltf, bin);
}

function writeTmp(name, buf) {
  const file = path.join(tmpRoot, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, buf);
  return file;
}

function assertCompactAndSchema(res, schema) {
  const json = JSON.stringify(res);
  assert.ok(json.length <= 1200, `output exceeded 1200 chars (${json.length}): ${json}`);
  assert.ok(Math.ceil(json.length / 3.5) <= 350, `output exceeded 350 tokens: ${Math.ceil(json.length / 3.5)}`);
  const gDef = schema.$defs.gateResult;
  assert.deepEqual(Object.keys(res).sort(), [...gDef.required].sort());
  assert.equal(typeof res.pass, 'boolean');
  assert.equal(typeof res.profile, 'string');
  for (const k of ['triangles', 'draw_calls', 'non_manifold_edges']) assert.ok(Number.isInteger(res[k]) && res[k] >= 0);
  for (const k of ['vram_mb', 'glb_gzip_mb', 'flipped_normals_pct']) assert.ok(typeof res[k] === 'number' && res[k] >= 0);
  assert.ok(res.frame_p95_ms === null || typeof res.frame_p95_ms === 'number');
  assert.ok(res.ground_contact_err_mm === null || typeof res.ground_contact_err_mm === 'number');
  for (const k of ['z_fighting_pairs', 'missing_pbr_channels', 'console_webgpu_errors', 'failures']) {
    assert.ok(Array.isArray(res[k]) && res[k].length <= 6);
    for (const s of res[k]) assert.ok(typeof s === 'string' && s.length <= 48);
  }
}

function fakePngHeader(width, height) {
  const b = Buffer.alloc(32);
  b.writeUInt32BE(0x89504e47, 0);
  b.writeUInt32BE(0x0d0a1a0a, 4);
  b.writeUInt32BE(13, 8);
  b.write('IHDR', 12, 'ascii');
  b.writeUInt32BE(width, 16);
  b.writeUInt32BE(height, 20);
  return b;
}

const schema = JSON.parse(fs.readFileSync(SCHEMA_PATH, 'utf8'));

test('schema freezes gate_inspect_glb and gate_inspect_webgpu_scene with isomorphic output', () => {
  assert.equal(schema.tools.length, 2);
  const names = schema.tools.map(t => t.name);
  assert.deepEqual(names, ['gate_inspect_glb', 'gate_inspect_webgpu_scene']);
  assert.equal(schema.tools[0].outputSchema.$ref, '#/$defs/gateResult');
  assert.equal(schema.tools[1].outputSchema.$ref, '#/$defs/gateResult');
  const web = schema.tools[1].inputSchema.properties;
  for (const k of ['url', 'camera_presets', 'min_fps', 'max_draw_calls', 'budget_profile', 'timeout_ms']) {
    assert.ok(Object.hasOwn(web, k), `missing ${k} in gate_inspect_webgpu_scene inputSchema`);
  }
  assert.equal(BUDGET_PROFILES.web_hero.max_glb_gzip_mb, 6);
  assert.equal(BUDGET_PROFILES.web_scene.max_glb_gzip_mb, 22);
  assert.equal(BUDGET_PROFILES.web_hero.max_draw_calls, 80);
  assert.equal(BUDGET_PROFILES.web_hero.min_fps, 55);
  assert.equal(BUDGET_PROFILES.web_hero.max_frame_p95_ms, 17.5);
  assert.equal(BUDGET_PROFILES.web_hero.max_ground_contact_err_mm, 2);
});

test('positive: clean grounded unit cube passes web_hero deterministically', () => {
  const file = writeTmp('good-cube.glb', buildGlbFromMesh([cubeGeometry()]));
  const res = gateInspectGlb(file, 'web_hero', { allowedRoot: tmpRoot });
  const res2 = gateInspectGlb(file, 'web_hero', { allowedRoot: tmpRoot });
  posCount++;
  assertCompactAndSchema(res, schema);
  assert.deepEqual(res, res2);
  assert.equal(res.pass, true);
  assert.equal(res.profile, 'web_hero');
  assert.equal(res.triangles, 12);
  assert.equal(res.draw_calls, 1);
  assert.equal(res.non_manifold_edges, 0);
  assert.equal(res.flipped_normals_pct, 0);
  assert.deepEqual(res.z_fighting_pairs, []);
  assert.deepEqual(res.missing_pbr_channels, []);
  assert.equal(res.frame_p95_ms, null);
  assert.equal(res.ground_contact_err_mm, 0);
  assert.deepEqual(res.failures, []);
  assert.ok(pathToFileURL(file).href.startsWith('file://'));
});

test('positive: transformed cube (rotation + scale + custom groundY) passes', () => {
  const file = writeTmp('transformed-cube.glb', buildGlbFromMesh([cubeGeometry()], {
    nodeTransforms: [{ translation: [1, 1.5, -2], rotation: [0, Math.sin(Math.PI / 4), 0, Math.cos(Math.PI / 4)], scale: [2, 1.2, 0.5] }],
  }));
  const res = gateInspectGlb(file, 'web_prop', { groundY: 1.5 });
  posCount++;
  assertCompactAndSchema(res, schema);
  assert.equal(res.pass, true);
  assert.equal(res.ground_contact_err_mm, 0);
  assert.equal(res.flipped_normals_pct, 0);
  assert.equal(res.non_manifold_edges, 0);
});

test('positive: cube with embedded PNG PBR textures passes and reflects VRAM estimate', () => {
  const file = writeTmp('textured-cube.glb', buildGlbFromMesh([cubeGeometry()], {
    images: [{ data: fakePngHeader(512, 512), mimeType: 'image/png' }],
    textures: [{ source: 0 }],
    materials: [{ pbrMetallicRoughness: { baseColorTexture: { index: 0 }, metallicRoughnessTexture: { index: 0 } } }],
  }));
  const res = gateInspectGlb(file, 'web_hero');
  posCount++;
  assertCompactAndSchema(res, schema);
  assert.equal(res.pass, true);
  // 512 * 512 * 4 * 1.33 = ~1.33 MiB
  assert.ok(res.vram_mb >= 1.2, `expected VRAM >= 1.2 MB, got ${res.vram_mb}`);
});

test('positive: closed cube without NORMAL attribute passes via winding consistency', () => {
  const file = writeTmp('no-normal-cube.glb', buildGlbFromMesh([cubeGeometry()], { withNormals: false }));
  const res = gateInspectGlb(file, 'web_hero');
  posCount++;
  assertCompactAndSchema(res, schema);
  assert.equal(res.pass, true);
  assert.equal(res.flipped_normals_pct, 0);
});

test('negative 1: hole (missing face) and non-manifold fin edge fail closed', () => {
  const holeFile = writeTmp('hole.glb', buildGlbFromMesh([cubeGeometry({ omitFace: 0 })]));
  const rHole = gateInspectGlb(holeFile, 'web_hero');
  negCount++; negClasses.add('1_non_manifold');
  assertCompactAndSchema(rHole, schema);
  assert.equal(rHole.pass, false);
  assert.ok(rHole.non_manifold_edges > 0);
  assert.ok(rHole.failures.includes('NON_MANIFOLD_EDGES'));

  const finFile = writeTmp('fin.glb', buildGlbFromMesh([cubeGeometry({ extraFin: true })]));
  const rFin = gateInspectGlb(finFile, 'web_hero');
  negCount++;
  assertCompactAndSchema(rFin, schema);
  assert.equal(rFin.pass, false);
  assert.ok(rFin.non_manifold_edges > 0);
  assert.ok(rFin.failures.includes('NON_MANIFOLD_EDGES'));
});

test('negative 2: flipped normals (explicit NORMAL and inverted winding) fail closed', () => {
  const flipN = writeTmp('flip-normal.glb', buildGlbFromMesh([cubeGeometry({ flipFaceNormals: 0 })]));
  const rN = gateInspectGlb(flipN, 'web_hero');
  negCount++; negClasses.add('2_flipped_normals');
  assertCompactAndSchema(rN, schema);
  assert.equal(rN.pass, false);
  assert.ok(rN.flipped_normals_pct > 10);
  assert.ok(rN.failures.includes('FLIPPED_NORMALS'));

  const flipW = writeTmp('flip-winding.glb', buildGlbFromMesh([cubeGeometry({ invertWinding: true })], { withNormals: false }));
  const rW = gateInspectGlb(flipW, 'web_hero');
  negCount++;
  assertCompactAndSchema(rW, schema);
  assert.equal(rW.pass, false);
  assert.equal(rW.flipped_normals_pct, 100);
  assert.ok(rW.failures.includes('FLIPPED_NORMALS'));
});

test('negative 3: coplanar Z-fighting pairs (cross-mesh and same-primitive) fail closed', () => {
  const planeA = {
    pos: [-0.5, 0, -0.5, 0.5, 0, -0.5, 0.5, 0, 0.5, -0.5, 0, 0.5],
    nrm: [0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0],
    idx: [0, 2, 1, 0, 3, 2],
  };
  const zCross = writeTmp('z-cross.glb', buildGlbFromMesh([planeA, planeA], {
    nodeTransforms: [{}, { translation: [0, 0.0002, 0] }],
  }));
  const rCross = gateInspectGlb(zCross, 'web_hero');
  negCount++; negClasses.add('3_z_fighting');
  assertCompactAndSchema(rCross, schema);
  assert.equal(rCross.pass, false);
  assert.ok(rCross.z_fighting_pairs.includes('mesh0:prim0<->mesh1:prim0'));
  assert.ok(rCross.failures.includes('Z_FIGHTING'));

  const dupSame = cubeGeometry();
  dupSame.pos.push(-0.5, 1, 0.5, 0.5, 1, 0.5, 0.5, 1, -0.5);
  dupSame.nrm.push(0, 1, 0, 0, 1, 0, 0, 1, 0);
  const b = dupSame.pos.length / 3 - 3;
  dupSame.idx.push(b, b + 1, b + 2);
  const zSame = writeTmp('z-same.glb', buildGlbFromMesh([dupSame]));
  const rSame = gateInspectGlb(zSame, 'web_hero');
  negCount++;
  assertCompactAndSchema(rSame, schema);
  assert.equal(rSame.pass, false);
  assert.ok(rSame.z_fighting_pairs.includes('mesh0:prim0<->mesh0:prim0'));
  assert.ok(rSame.failures.includes('Z_FIGHTING'));
});

test('negative 4: ground contact error > 2mm (floating and sunk) fails closed', () => {
  const floatFile = writeTmp('float.glb', buildGlbFromMesh([cubeGeometry()], {
    nodeTransforms: [{ translation: [0, 0.005, 0] }],
  }));
  const rFloat = gateInspectGlb(floatFile, 'web_hero');
  negCount++; negClasses.add('4_ground_contact');
  assertCompactAndSchema(rFloat, schema);
  assert.equal(rFloat.pass, false);
  assert.equal(rFloat.ground_contact_err_mm, 5);
  assert.ok(rFloat.failures.includes('GROUND_CONTACT_ERR'));

  const sunkFile = writeTmp('sunk.glb', buildGlbFromMesh([cubeGeometry()], {
    nodeTransforms: [{ translation: [0, -0.0035, 0] }],
  }));
  const rSunk = gateInspectGlb(sunkFile, 'web_hero');
  negCount++;
  assertCompactAndSchema(rSunk, schema);
  assert.equal(rSunk.pass, false);
  assert.equal(rSunk.ground_contact_err_mm, 3.5);
  assert.ok(rSunk.failures.includes('GROUND_CONTACT_ERR'));
});

test('negative 5: GLB gzip payload over budget fails closed', () => {
  // ~4.3 MiB random bytes stays > 4.0 MiB after gzip, tripping mobile_safe (max 4 MB).
  const incompressible = crypto.randomBytes(Math.ceil(4.3 * 1024 * 1024));
  const bigFile = writeTmp('over-gzip.glb', buildGlbFromMesh([cubeGeometry()], { extraBlob: incompressible }));
  const res = gateInspectGlb(bigFile, 'mobile_safe');
  negCount++; negClasses.add('5_gzip_budget');
  assertCompactAndSchema(res, schema);
  assert.equal(res.pass, false);
  assert.ok(res.glb_gzip_mb > 4);
  assert.ok(res.failures.includes('GLB_GZIP_OVER_BUDGET'));
});

test('negative 6: missing PBR channels, dangling texture, corrupt/missing/dir GLB fail closed', () => {
  negClasses.add('6_pbr_or_corrupt');
  const noPbr = writeTmp('no-pbr.glb', buildGlbFromMesh([cubeGeometry()], { materials: [{ pbrMetallicRoughness: {} }] }));
  const rNoPbr = gateInspectGlb(noPbr, 'web_hero');
  negCount++;
  assertCompactAndSchema(rNoPbr, schema);
  assert.equal(rNoPbr.pass, false);
  assert.ok(rNoPbr.missing_pbr_channels.includes('mat0:baseColor'));
  assert.ok(rNoPbr.missing_pbr_channels.includes('mat0:metallicRoughness'));
  assert.ok(rNoPbr.failures.includes('MISSING_PBR_CHANNELS'));

  const dangle = writeTmp('dangle-tex.glb', buildGlbFromMesh([cubeGeometry()], {
    materials: [{ pbrMetallicRoughness: { baseColorTexture: { index: 99 }, metallicFactor: 0, roughnessFactor: 1 } }],
  }));
  const rDangle = gateInspectGlb(dangle, 'web_hero');
  negCount++;
  assertCompactAndSchema(rDangle, schema);
  assert.equal(rDangle.pass, false);
  assert.ok(rDangle.missing_pbr_channels.includes('mat0:baseColorTexture'));

  const badMagic = writeTmp('bad-magic.glb', Buffer.from('NOT_A_GLB_FILE_AT_ALL_0123456789'));
  const rMagic = gateInspectGlb(badMagic, 'web_hero');
  negCount++;
  assert.equal(rMagic.pass, false);
  assert.ok(rMagic.failures.includes('GLB_BAD_MAGIC'));

  const trunc = writeTmp('trunc.glb', Buffer.from([0x67, 0x6c, 0x54, 0x46, 2, 0, 0, 0]));
  const rTrunc = gateInspectGlb(trunc, 'web_hero');
  negCount++;
  assert.equal(rTrunc.pass, false);
  assert.ok(rTrunc.failures.includes('GLB_HEADER_TRUNCATED'));

  const badJson = Buffer.alloc(12 + 8 + 8);
  badJson.writeUInt32LE(GLB_MAGIC, 0);
  badJson.writeUInt32LE(2, 4);
  badJson.writeUInt32LE(badJson.byteLength, 8);
  badJson.writeUInt32LE(8, 12);
  badJson.writeUInt32LE(CHUNK_JSON, 16);
  badJson.write('{broken!', 20, 'utf8');
  const rJson = gateInspectGlb(writeTmp('bad-json.glb', badJson), 'web_hero');
  negCount++;
  assert.equal(rJson.pass, false);
  assert.ok(rJson.failures.includes('GLB_INVALID_JSON'));

  const rMissing = gateInspectGlb(path.join(tmpRoot, 'does-not-exist.glb'), 'web_hero');
  negCount++;
  assert.equal(rMissing.pass, false);
  assert.ok(rMissing.failures.includes('FILE_NOT_FOUND'));

  const rDir = gateInspectGlb(tmpRoot, 'web_hero');
  negCount++;
  assert.equal(rDir.pass, false);
  assert.ok(rDir.failures.includes('NOT_A_FILE'));

  const rEmpty = gateInspectGlb(writeTmp('empty.glb', Buffer.alloc(0)), 'web_hero');
  negCount++;
  assert.equal(rEmpty.pass, false);
  assert.ok(rEmpty.failures.includes('EMPTY_FILE'));
});

test('negative 7: path traversal, symlink escape, invalid profile, and bad inputs fail closed', () => {
  negClasses.add('7_security_and_invalid');
  const outsideFile = path.join(outsideDir, 'secret.glb');
  fs.writeFileSync(outsideFile, buildGlbFromMesh([cubeGeometry()]));

  const rTrav = gateInspectGlb(path.join(tmpRoot, '..', path.basename(outsideDir), 'secret.glb'), 'web_hero', { allowedRoot: tmpRoot });
  negCount++;
  assertCompactAndSchema(rTrav, schema);
  assert.equal(rTrav.pass, false);
  assert.ok(rTrav.failures.includes('PATH_ESCAPE'));

  let symlinkCreated;
  const linkPath = path.join(tmpRoot, 'escape-link.glb');
  try {
    fs.symlinkSync(outsideFile, linkPath);
    symlinkCreated = true;
  } catch {
    symlinkCreated = false;
  }
  if (symlinkCreated) {
    const rSym = gateInspectGlb(linkPath, 'web_hero', { allowedRoot: tmpRoot });
    negCount++;
    assert.equal(rSym.pass, false);
    assert.ok(rSym.failures.includes('PATH_ESCAPE'));
  }

  for (const badProf of ['nonexistent', '__proto__', 'constructor', 42]) {
    const rProf = gateInspectGlb(outsideFile, badProf);
    negCount++;
    assert.equal(rProf.pass, false);
    assert.ok(rProf.failures.includes('INVALID_PROFILE'));
  }

  const rNull = gateInspectGlb('bad\0path.glb', 'web_hero');
  negCount++;
  assert.equal(rNull.pass, false);
  assert.ok(rNull.failures.includes('INVALID_PATH'));

  const rGround = gateInspectGlb(outsideFile, 'web_hero', { groundY: Number.NaN });
  negCount++;
  assert.equal(rGround.pass, false);
  assert.ok(rGround.failures.includes('INVALID_GROUND_Y'));
});

test('compactGateResult enforces <= 350 tokens and <= 1200 chars under worst-case flood', () => {
  const flood = Array.from({ length: 50 }, (_, i) => `very_long_error_identifier_number_${i}_xxxxxxxxxxxxxxxxxxxxxxxx`);
  const res = compactGateResult({
    pass: false,
    profile: 'web_hero',
    triangles: 999999,
    draw_calls: 120,
    vram_mb: 512.345,
    glb_gzip_mb: 33.1234,
    non_manifold_edges: 42,
    flipped_normals_pct: 88.888,
    z_fighting_pairs: flood,
    missing_pbr_channels: flood,
    console_webgpu_errors: flood,
    frame_p95_ms: 41.234,
    ground_contact_err_mm: 123.456,
    failures: flood,
  });
  assertCompactAndSchema(res, schema);
  assert.ok(res.failures.some(s => /^\.\.\.\(\+\d+\)$/.test(s)));
});

const CUBE_FACES = [
  { n: [0, 0, 1], v: [[-0.5, 0, 0.5], [0.5, 0, 0.5], [0.5, 1, 0.5], [-0.5, 1, 0.5]] },
  { n: [0, 0, -1], v: [[0.5, 0, -0.5], [-0.5, 0, -0.5], [-0.5, 1, -0.5], [0.5, 1, -0.5]] },
  { n: [1, 0, 0], v: [[0.5, 0, 0.5], [0.5, 0, -0.5], [0.5, 1, -0.5], [0.5, 1, 0.5]] },
  { n: [-1, 0, 0], v: [[-0.5, 0, -0.5], [-0.5, 0, 0.5], [-0.5, 1, 0.5], [-0.5, 1, -0.5]] },
  { n: [0, 1, 0], v: [[-0.5, 1, 0.5], [0.5, 1, 0.5], [0.5, 1, -0.5], [-0.5, 1, -0.5]] },
  { n: [0, -1, 0], v: [[-0.5, 0, -0.5], [0.5, 0, -0.5], [0.5, 0, 0.5], [-0.5, 0, 0.5]] },
];

function buildRawGlbWithCustomPrims(buildPrims, { mats } = {}) {
  const parts = [], bufferViews = [], accessors = [];
  let cursor = 0;
  const pushBuf = (buf, target) => {
    const pad = (4 - (cursor % 4)) % 4;
    if (pad) { parts.push(Buffer.alloc(pad)); cursor += pad; }
    const bvIdx = bufferViews.length;
    const bv = { buffer: 0, byteOffset: cursor, byteLength: buf.byteLength };
    if (target) bv.target = target;
    bufferViews.push(bv); parts.push(buf); cursor += buf.byteLength;
    return bvIdx;
  };
  const addAcc = (buf, target, acc) => {
    const bvIdx = pushBuf(buf, target);
    return accessors.push({ bufferView: bvIdx, ...acc }) - 1;
  };
  const primitives = buildPrims({ addAcc });
  const bin = Buffer.concat(parts);
  const materials = mats || [{ pbrMetallicRoughness: { baseColorFactor: [0.8, 0.8, 0.8, 1], metallicFactor: 0.1, roughnessFactor: 0.6 } }];
  return packGlb({
    asset: { version: '2.0', generator: 'beiming-3d-gate-test' },
    scene: 0, scenes: [{ nodes: [0] }], nodes: [{ mesh: 0 }],
    meshes: [{ primitives }], bufferViews, accessors,
    buffers: [{ byteLength: bin.byteLength }], materials,
  }, bin);
}

test('primitive modes: TRIANGLE_STRIP and TRIANGLE_FAN cubes pass; unsupported primitive modes fail closed', () => {
  for (const [mode, order, label] of [[5, [0, 1, 3, 2], 'strip'], [6, [0, 1, 2, 3], 'fan']]) {
    const file = writeTmp(`cube-${label}.glb`, buildRawGlbWithCustomPrims(({ addAcc }) =>
      CUBE_FACES.map(f => {
        const verts = order.flatMap(i => f.v[i]);
        const norms = order.flatMap(() => f.n);
        const pos = addAcc(Buffer.from(new Float32Array(verts).buffer), 34962, { componentType: 5126, count: 4, type: 'VEC3' });
        const nrm = addAcc(Buffer.from(new Float32Array(norms).buffer), 34962, { componentType: 5126, count: 4, type: 'VEC3' });
        return { mode, attributes: { POSITION: pos, NORMAL: nrm }, material: 0 };
      }),
    ));
    const res = gateInspectGlb(file, 'web_hero');
    posCount++;
    assertCompactAndSchema(res, schema);
    assert.equal(res.pass, true, `${label} failed: ${JSON.stringify(res)}`);
    assert.equal(res.triangles, 12);
    assert.equal(res.non_manifold_edges, 0);
    assert.equal(res.flipped_normals_pct, 0);
  }
  const badModeFile = writeTmp('mode-lines.glb', buildRawGlbWithCustomPrims(({ addAcc }) => {
    const pos = addAcc(Buffer.from(new Float32Array([0, 0, 0, 1, 0, 0]).buffer), 34962, { componentType: 5126, count: 2, type: 'VEC3' });
    return [{ mode: 1, attributes: { POSITION: pos }, material: 0 }];
  }));
  const rBad = gateInspectGlb(badModeFile, 'web_hero');
  negCount++;
  assertCompactAndSchema(rBad, schema);
  assert.equal(rBad.pass, false);
  assert.ok(rBad.failures.includes('UNSUPPORTED_PRIMITIVE_MODE'));
});

test('normalized normals: BYTE/SHORT NORMAL accessors pass when valid and fail when inverted or malformed', () => {
  for (const [ct, scale, Arr, label] of [[5120, 127, Int8Array, 'byte'], [5122, 32767, Int16Array, 'short']]) {
    for (const flip of [false, true]) {
      const geo = cubeGeometry({ flipFaceNormals: flip ? 0 : -1 });
      const nrmArr = Arr.from(geo.nrm.map(v => Math.round(v * scale)));
      const file = writeTmp(`nrm-${label}-${flip}.glb`, buildRawGlbWithCustomPrims(({ addAcc }) => {
        const pos = addAcc(Buffer.from(new Float32Array(geo.pos).buffer), 34962, { componentType: 5126, count: geo.pos.length / 3, type: 'VEC3' });
        const nrm = addAcc(Buffer.from(nrmArr.buffer), 34962, { componentType: ct, normalized: true, count: geo.nrm.length / 3, type: 'VEC3' });
        const idx = addAcc(Buffer.from(new Uint16Array(geo.idx).buffer), 34963, { componentType: 5123, count: geo.idx.length, type: 'SCALAR' });
        return [{ attributes: { POSITION: pos, NORMAL: nrm }, indices: idx, material: 0 }];
      }));
      const res = gateInspectGlb(file, 'web_hero');
      assertCompactAndSchema(res, schema);
      if (!flip) {
        posCount++;
        assert.equal(res.pass, true, `${label} positive failed: ${JSON.stringify(res)}`);
        assert.equal(res.flipped_normals_pct, 0);
      } else {
        negCount++;
        assert.equal(res.pass, false);
        assert.ok(res.flipped_normals_pct > 10);
        assert.ok(res.failures.includes('FLIPPED_NORMALS'));
      }
    }
  }
  const badNrm = writeTmp('bad-nrm-acc.glb', buildRawGlbWithCustomPrims(({ addAcc }) => {
    const geo = cubeGeometry();
    const pos = addAcc(Buffer.from(new Float32Array(geo.pos).buffer), 34962, { componentType: 5126, count: geo.pos.length / 3, type: 'VEC3' });
    return [{ attributes: { POSITION: pos, NORMAL: 999 }, material: 0 }];
  }));
  const rBad = gateInspectGlb(badNrm, 'web_hero');
  negCount++;
  assert.equal(rBad.pass, false);
  assert.ok(rBad.failures.includes('INVALID_NORMAL_ACCESSOR'));

  // glTF 2.0 clamps signed BYTE -128 -> -1.0 (not -128/127), so +127 and -128 cancel exactly to 0.
  const clampGeo = cubeGeometry();
  const clampNrm = new Int8Array(clampGeo.nrm.map(v => Math.round(v * 127)));
  clampNrm[2] = -128; clampNrm[5] = 127; clampNrm[7] = 127; clampNrm[8] = 0; // face 0 (+Z) tri 0: all unit length, Z sum (-1 + 1 + 0) = 0, raw sum = -1
  const clampFile = writeTmp('nrm-byte-clamp.glb', buildRawGlbWithCustomPrims(({ addAcc }) => {
    const pos = addAcc(Buffer.from(new Float32Array(clampGeo.pos).buffer), 34962, { componentType: 5126, count: clampGeo.pos.length / 3, type: 'VEC3' });
    const nrm = addAcc(Buffer.from(clampNrm.buffer), 34962, { componentType: 5120, normalized: true, count: clampGeo.nrm.length / 3, type: 'VEC3' });
    const idx = addAcc(Buffer.from(new Uint16Array(clampGeo.idx).buffer), 34963, { componentType: 5123, count: clampGeo.idx.length, type: 'SCALAR' });
    return [{ attributes: { POSITION: pos, NORMAL: nrm }, indices: idx, material: 0 }];
  }));
  const rClamp = gateInspectGlb(clampFile, 'web_hero');
  posCount++;
  assert.equal(rClamp.pass, true, `BYTE -128 clamp failed: ${JSON.stringify(rClamp)}`);
  assert.equal(rClamp.flipped_normals_pct, 0);
});

test('corrupt indices: declared-but-corrupt indices accessor fails closed without non-indexed fallback', () => {
  const missingIdx = writeTmp('corrupt-idx-missing.glb', buildRawGlbWithCustomPrims(({ addAcc }) => {
    const geo = cubeGeometry();
    const pos = addAcc(Buffer.from(new Float32Array(geo.pos).buffer), 34962, { componentType: 5126, count: geo.pos.length / 3, type: 'VEC3' });
    return [{ attributes: { POSITION: pos }, indices: 99, material: 0 }];
  }));
  const r1 = gateInspectGlb(missingIdx, 'web_hero');
  negCount++;
  assertCompactAndSchema(r1, schema);
  assert.equal(r1.pass, false);
  assert.ok(r1.failures.includes('INVALID_INDEX_ACCESSOR'));

  const floatIdx = writeTmp('corrupt-idx-float.glb', buildRawGlbWithCustomPrims(({ addAcc }) => {
    const geo = cubeGeometry();
    const pos = addAcc(Buffer.from(new Float32Array(geo.pos).buffer), 34962, { componentType: 5126, count: geo.pos.length / 3, type: 'VEC3' });
    const idx = addAcc(Buffer.from(new Float32Array(geo.idx).buffer), 34963, { componentType: 5126, count: geo.idx.length, type: 'SCALAR' });
    return [{ attributes: { POSITION: pos }, indices: idx, material: 0 }];
  }));
  const r2 = gateInspectGlb(floatIdx, 'web_hero');
  negCount++;
  assertCompactAndSchema(r2, schema);
  assert.equal(r2.pass, false);
  assert.ok(r2.failures.includes('INVALID_INDEX_ACCESSOR'));
});

test('multi-material topology: watertight split mesh aggregates manifold edges across primitives', () => {
  const makeHalf = (faces, matIdx) => {
    const pos = [], nrm = [], idx = [];
    for (const f of faces) {
      const b = pos.length / 3;
      for (const v of f.v) { pos.push(...v); nrm.push(...f.n); }
      idx.push(b, b + 1, b + 2, b, b + 2, b + 3);
    }
    return { pos, nrm, idx, material: matIdx };
  };
  const mats = [
    { pbrMetallicRoughness: { baseColorFactor: [0.9, 0.2, 0.2, 1], metallicFactor: 0.2, roughnessFactor: 0.5 } },
    { pbrMetallicRoughness: { baseColorFactor: [0.2, 0.5, 0.9, 1], metallicFactor: 0.8, roughnessFactor: 0.3 } },
  ];
  const file = writeTmp('multi-mat-cube.glb', buildGlbFromMesh([[makeHalf(CUBE_FACES.slice(0, 3), 0), makeHalf(CUBE_FACES.slice(3), 1)]], { materials: mats }));
  const res = gateInspectGlb(file, 'web_hero');
  posCount++;
  assertCompactAndSchema(res, schema);
  assert.equal(res.pass, true, `multi-mat cube failed: ${JSON.stringify(res)}`);
  assert.equal(res.draw_calls, 2);
  assert.equal(res.triangles, 12);
  assert.equal(res.non_manifold_edges, 0);
  assert.equal(res.flipped_normals_pct, 0);
});

test('non-finite normals: NaN and Infinity NORMAL components fail closed explicitly', () => {
  for (const [badVal, label] of [[Number.NaN, 'nan'], [Number.POSITIVE_INFINITY, 'inf']]) {
    const geo = cubeGeometry();
    geo.nrm[0] = badVal;
    const file = writeTmp(`nrm-${label}.glb`, buildGlbFromMesh([geo]));
    const res = gateInspectGlb(file, 'web_hero');
    negCount++;
    assertCompactAndSchema(res, schema);
    assert.equal(res.pass, false);
    assert.ok(res.failures.includes('NON_FINITE_NORMAL'));
  }
});

test('buffer container rules: non-GLB buffer refs, external uri, and out-of-bounds byteLength fail closed', () => {
  const geo = cubeGeometry();
  const makeMutGlb = (mutate, name) => {
    const buf = buildGlbFromMesh([geo]);
    const jLen = buf.readUInt32LE(12);
    const gltf = JSON.parse(buf.subarray(20, 20 + jLen).toString('utf8'));
    const bin = buf.subarray(20 + jLen + 8);
    mutate(gltf, bin);
    return writeTmp(name, packGlb(gltf, bin));
  };
  const rBuf1 = gateInspectGlb(makeMutGlb(g => { g.bufferViews[0].buffer = 1; g.buffers.push({ byteLength: 1024 }); }, 'buf-idx1.glb'), 'web_hero');
  negCount++; assert.equal(rBuf1.pass, false); assert.ok(rBuf1.failures.includes('INVALID_BUFFER_REF'));

  const rUri = gateInspectGlb(makeMutGlb(g => { g.buffers[0].uri = 'external.bin'; }, 'buf-uri.glb'), 'web_hero');
  negCount++; assert.equal(rUri.pass, false); assert.ok(rUri.failures.includes('EXTERNAL_URI_FORBIDDEN'));

  const rOob = gateInspectGlb(makeMutGlb((g, bin) => { g.buffers[0].byteLength = bin.byteLength + 64; }, 'buf-oob.glb'), 'web_hero');
  negCount++; assert.equal(rOob.pass, false); assert.ok(rOob.failures.includes('BUFFER_OUT_OF_BOUNDS'));
});

test('degenerate geometry: collinear zero-area degenerate-only mesh fails closed', () => {
  const degen = {
    pos: [0, 0, 0, 0.5, 0, 0, 1, 0, 0],
    nrm: [0, 1, 0, 0, 1, 0, 0, 1, 0],
    idx: [0, 1, 2],
  };
  const file = writeTmp('degenerate-only.glb', buildGlbFromMesh([degen]));
  const res = gateInspectGlb(file, 'web_hero');
  negCount++;
  assertCompactAndSchema(res, schema);
  assert.equal(res.pass, false);
  assert.ok(res.failures.includes('DEGENERATE_GEOMETRY') || res.failures.includes('EMPTY_GEOMETRY'));
});

test('adjacent coplanar faces: disjoint triangles split across primitives do not falsely trigger Z_FIGHTING', () => {
  // Build a closed cube whose top face (+Y at y=1) is split diagonally across TWO primitives (mat0 and mat1).
  // Both top triangles share the exact same [−0.5..0.5] × [−0.5..0.5] AABB and coplanar normal [0,1,0],
  // but their interiors are completely disjoint.
  const topTriA = {
    pos: [-0.5, 1, 0.5, 0.5, 1, 0.5, 0.5, 1, -0.5],
    nrm: [0, 1, 0, 0, 1, 0, 0, 1, 0],
    idx: [0, 1, 2],
    material: 0,
  };
  const topTriB = {
    pos: [-0.5, 1, 0.5, 0.5, 1, -0.5, -0.5, 1, -0.5],
    nrm: [0, 1, 0, 0, 1, 0, 0, 1, 0],
    idx: [0, 1, 2],
    material: 1,
  };
  const sides = { pos: [], nrm: [], idx: [], material: 0 };
  for (const f of CUBE_FACES.filter((_, i) => i !== 4)) {
    const b = sides.pos.length / 3;
    for (const v of f.v) { sides.pos.push(...v); sides.nrm.push(...f.n); }
    sides.idx.push(b, b + 1, b + 2, b, b + 2, b + 3);
  }
  const mats = [
    { pbrMetallicRoughness: { baseColorFactor: [0.8, 0.8, 0.8, 1], metallicFactor: 0.1, roughnessFactor: 0.5 } },
    { pbrMetallicRoughness: { baseColorFactor: [0.2, 0.6, 0.9, 1], metallicFactor: 0.5, roughnessFactor: 0.4 } },
  ];
  const file = writeTmp('split-diag-top.glb', buildGlbFromMesh([[sides, topTriA, topTriB]], { materials: mats }));
  const res = gateInspectGlb(file, 'web_hero');
  posCount++;
  assertCompactAndSchema(res, schema);
  assert.equal(res.pass, true, `disjoint split diagonal should pass: ${JSON.stringify(res)}`);
  assert.deepEqual(res.z_fighting_pairs, []);
  assert.equal(res.non_manifold_edges, 0);
  // Numerical micro-sliver overlap along a shared edge (area ~5e-12 <= AREA_EPS) must not trigger false Z-fighting.
  const sliver = detectZFighting([
    { id: 'm0:p0', n: [0, 1, 0], v: [0, 0, 0, 1, 0, 0, 0, 0, 1], minX: 0, maxX: 1, minY: 0, maxY: 0, minZ: 0, maxZ: 1 },
    { id: 'm1:p0', n: [0, 1, 0], v: [0, 0, 1e-11, 1, 0, 1e-11, 0.5, 0, -1], minX: 0, maxX: 1, minY: 0, maxY: 0, minZ: -1, maxZ: 1e-11 },
  ], 0.0005);
  assert.deepEqual(sliver.pairs, []);
});

test('invalid accessors: zero-length normal, FLOAT+NaN indices, and short NORMAL accessor fail closed', () => {
  const zeroN = cubeGeometry();
  zeroN.nrm[0] = 0; zeroN.nrm[1] = 0; zeroN.nrm[2] = 0;
  const rZero = gateInspectGlb(writeTmp('zero-nrm.glb', buildGlbFromMesh([zeroN])), 'web_hero');
  negCount++; assert.equal(rZero.pass, false); assert.ok(rZero.failures.includes('INVALID_NORMAL_ACCESSOR'));

  const nanIdx = writeTmp('nan-float-idx.glb', buildRawGlbWithCustomPrims(({ addAcc }) => {
    const geo = cubeGeometry();
    const pos = addAcc(Buffer.from(new Float32Array(geo.pos).buffer), 34962, { componentType: 5126, count: geo.pos.length / 3, type: 'VEC3' });
    const idx = addAcc(Buffer.from(new Float32Array([Number.NaN, 1, 2]).buffer), 34963, { componentType: 5126, count: 3, type: 'SCALAR' });
    return [{ attributes: { POSITION: pos }, indices: idx, material: 0 }];
  }));
  const rNanIdx = gateInspectGlb(nanIdx, 'web_hero');
  negCount++; assert.equal(rNanIdx.pass, false); assert.ok(rNanIdx.failures.includes('INVALID_INDEX_ACCESSOR'));

  const shortNrm = writeTmp('short-nrm.glb', buildRawGlbWithCustomPrims(({ addAcc }) => {
    const geo = cubeGeometry();
    const pos = addAcc(Buffer.from(new Float32Array(geo.pos).buffer), 34962, { componentType: 5126, count: geo.pos.length / 3, type: 'VEC3' });
    const nrm = addAcc(Buffer.from(new Float32Array([0, 1, 0]).buffer), 34962, { componentType: 5126, count: 1, type: 'VEC3' });
    return [{ attributes: { POSITION: pos, NORMAL: nrm }, material: 0 }];
  }));
  const rShort = gateInspectGlb(shortNrm, 'web_hero');
  negCount++; assert.equal(rShort.pass, false); assert.ok(rShort.failures.includes('INVALID_NORMAL_ACCESSOR'));
});

test('scene graph limits: diamond DAG multi-parent fails closed deterministically and instance limit is enforced', () => {
  const geo = cubeGeometry();
  const base = buildGlbFromMesh([geo]);
  const jLen = base.readUInt32LE(12);
  const bin = base.subarray(20 + jLen + 8);
  const mut = (fn, name) => {
    const g = JSON.parse(base.subarray(20, 20 + jLen).toString('utf8'));
    fn(g);
    return writeTmp(name, packGlb(g, bin));
  };
  // Depth-24 diamond DAG would expand to 2^24 instances without global visited set;
  // deterministic DFS hits node 24 once (draw_calls=1, triangles=12) then aborts on revisit.
  const dagFile = mut(g => {
    g.nodes = Array.from({ length: 25 }, (_, i) => (i < 24 ? { children: [i + 1, i + 1] } : { mesh: 0 }));
    g.scenes = [{ nodes: [0] }];
  }, 'diamond-dag.glb');
  const rDag = gateInspectGlb(dagFile, 'web_hero');
  negCount++;
  assert.equal(rDag.pass, false);
  assert.ok(rDag.failures.includes('INVALID_SCENE_GRAPH'));
  assert.equal(rDag.draw_calls, 1);
  assert.equal(rDag.triangles, 12);

  // Explicit 0-instance diamond DAG (shared child before any mesh) leaves triangles === 0.
  const dagZeroFile = mut(g => {
    g.nodes = [{ children: [1, 1] }, { children: [2, 2] }, { mesh: 0 }];
    g.nodes[1] = { children: [] };
    g.scenes = [{ nodes: [0] }];
  }, 'diamond-dag-zero.glb');
  const rDagZero = gateInspectGlb(dagZeroFile, 'web_hero');
  negCount++;
  assert.equal(rDagZero.pass, false);
  assert.ok(rDagZero.failures.includes('INVALID_SCENE_GRAPH'));
  assert.equal(rDagZero.triangles, 0);
  assert.equal(rDagZero.draw_calls, 0);

  const limitFile = mut(g => {
    g.nodes = Array.from({ length: 4097 }, () => ({ mesh: 0 }));
    g.scenes = [{ nodes: g.nodes.map((_, i) => i) }];
  }, 'instance-limit.glb');
  const rLim = gateInspectGlb(limitFile, 'web_scene');
  negCount++; assert.equal(rLim.pass, false); assert.ok(rLim.failures.includes('INSTANCE_LIMIT_EXCEEDED'));
});

test('container fail-closed: external image URI, empty image, bufferView overflow, sparse accessor, and extensionsRequired', () => {
  const geo = cubeGeometry();
  const base = buildGlbFromMesh([geo]);
  const jLen = base.readUInt32LE(12);
  const bin = base.subarray(20 + jLen + 8);
  const mut = (fn, name) => {
    const g = JSON.parse(base.subarray(20, 20 + jLen).toString('utf8'));
    fn(g);
    return writeTmp(name, packGlb(g, bin));
  };
  const rExtImg = gateInspectGlb(mut(g => { g.images = [{ uri: 'tex.png' }]; }, 'ext-img.glb'), 'web_hero');
  negCount++; assert.equal(rExtImg.pass, false); assert.ok(rExtImg.failures.includes('EXTERNAL_URI_FORBIDDEN'));

  const rEmptyImg = gateInspectGlb(mut(g => { g.images = [{}]; }, 'empty-img.glb'), 'web_hero');
  negCount++; assert.equal(rEmptyImg.pass, false); assert.ok(rEmptyImg.failures.includes('INVALID_IMAGE'));

  const rBvOob = gateInspectGlb(mut(g => { g.bufferViews[0].byteLength = g.buffers[0].byteLength + 16; }, 'bv-oob.glb'), 'web_hero');
  negCount++; assert.equal(rBvOob.pass, false); assert.ok(rBvOob.failures.includes('BUFFER_OUT_OF_BOUNDS'));

  const rSparse = gateInspectGlb(mut(g => { g.accessors[0].sparse = { count: 1 }; }, 'sparse.glb'), 'web_hero');
  negCount++; assert.equal(rSparse.pass, false); assert.ok(rSparse.failures.includes('UNSUPPORTED_SPARSE_ACCESSOR'));

  const rReqExt = gateInspectGlb(mut(g => { g.extensionsRequired = ['KHR_draco_mesh_compression']; }, 'req-ext.glb'), 'web_hero');
  negCount++; assert.equal(rReqExt.pass, false); assert.ok(rReqExt.failures.includes('UNSUPPORTED_REQUIRED_EXTENSION'));
});

test('budget enforcement: TRIANGLES, DRAW_CALLS, VRAM budgets and top-level catch INTERNAL_ERROR fail closed', () => {
  const geo = cubeGeometry();
  const base = buildGlbFromMesh([geo]);
  const jLen = base.readUInt32LE(12);
  const bin = base.subarray(20 + jLen + 8);
  const mut = (fn, name) => {
    const g = JSON.parse(base.subarray(20, 20 + jLen).toString('utf8'));
    fn(g);
    return writeTmp(name, packGlb(g, bin));
  };
  // mobile_safe: max_triangles=15000, max_draw_calls=40, max_vram_mb=32.
  const rDraw = gateInspectGlb(mut(g => {
    g.meshes = Array.from({ length: 41 }, () => g.meshes[0]);
    g.nodes = g.meshes.map((_, i) => ({ mesh: i, translation: [i * 2, 0, 0] }));
    g.scenes = [{ nodes: g.nodes.map((_, i) => i) }];
  }, 'draw-over.glb'), 'mobile_safe');
  negCount++; assert.equal(rDraw.pass, false); assert.ok(rDraw.failures.includes('DRAW_CALLS_OVER_BUDGET'));

  const rTri = gateInspectGlb(mut(g => {
    g.meshes = Array.from({ length: 1251 }, () => g.meshes[0]); // 1251 * 12 = 15012 tris > 15000
    g.nodes = g.meshes.map((_, i) => ({ mesh: i, translation: [i * 2, 0, 0] }));
    g.scenes = [{ nodes: g.nodes.map((_, i) => i) }];
  }, 'tri-over.glb'), 'mobile_safe');
  negCount++; assert.equal(rTri.pass, false); assert.ok(rTri.failures.includes('TRIANGLES_OVER_BUDGET'));

  const rVram = gateInspectGlb(writeTmp('vram-over.glb', buildGlbFromMesh([geo], {
    images: [{ data: fakePngHeader(4096, 4096), mimeType: 'image/png' }], // ~85.1 MB VRAM > 32 MB
    textures: [{ source: 0 }],
    materials: [{ pbrMetallicRoughness: { baseColorTexture: { index: 0 }, metallicRoughnessTexture: { index: 0 } } }],
  })), 'mobile_safe');
  negCount++; assert.equal(rVram.pass, false); assert.ok(rVram.failures.includes('VRAM_OVER_BUDGET'));

  const throwingOpts = Object.defineProperty({}, 'groundY', { get() { throw new Error('boom'); } });
  const rCatch = gateInspectGlb(writeTmp('ok-for-catch.glb', base), 'web_hero', throwingOpts);
  negCount++; assert.equal(rCatch.pass, false); assert.ok(rCatch.failures.includes('INTERNAL_ERROR'));
});

function subdividedCubeGeometry(sub) {
  const pos = [], nrm = [], idx = [];
  for (const f of CUBE_FACES) {
    const [p0, p1, p2, p3] = f.v;
    const base = pos.length / 3;
    const bilerp = (u, v, k) => (1 - v) * ((1 - u) * p0[k] + u * p1[k]) + v * ((1 - u) * p3[k] + u * p2[k]);
    for (let j = 0; j <= sub; j++) {
      const v = j / sub;
      for (let i = 0; i <= sub; i++) {
        const u = i / sub;
        pos.push(bilerp(u, v, 0), bilerp(u, v, 1), bilerp(u, v, 2));
        nrm.push(...f.n);
      }
    }
    const row = sub + 1;
    for (let j = 0; j < sub; j++) {
      for (let i = 0; i < sub; i++) {
        const a = base + j * row + i;
        idx.push(a, a + 1, a + row + 1, a, a + row + 1, a + row);
      }
    }
  }
  return { pos, nrm, idx };
}

// Closed watertight UV sphere grounded at y=0 (center at y=radius), with shared pole vertices.
function uvSphereGeometry(stacks, slices, radius = 1) {
  const pos = [0, 2 * radius, 0], nrm = [0, 1, 0], idx = [];
  for (let s = 1; s < stacks; s++) {
    const phi = (s / stacks) * Math.PI;
    const sinP = Math.sin(phi), cosP = Math.cos(phi);
    for (let k = 0; k < slices; k++) {
      const theta = (k / slices) * 2 * Math.PI;
      const nx = sinP * Math.cos(theta), ny = cosP, nz = sinP * Math.sin(theta);
      pos.push(nx * radius, radius + ny * radius, nz * radius);
      nrm.push(nx, ny, nz);
    }
  }
  const south = pos.length / 3;
  pos.push(0, 0, 0); nrm.push(0, -1, 0);
  const ring = (s, k) => 1 + (s - 1) * slices + (k % slices);
  for (let k = 0; k < slices; k++) idx.push(0, ring(1, k + 1), ring(1, k));
  for (let s = 1; s < stacks - 1; s++) {
    for (let k = 0; k < slices; k++) {
      const a = ring(s, k), b = ring(s, k + 1), c = ring(s + 1, k + 1), d = ring(s + 1, k);
      idx.push(a, b, c, a, c, d);
    }
  }
  for (let k = 0; k < slices; k++) idx.push(south, ring(stacks - 1, k), ring(stacks - 1, k + 1));
  return { pos, nrm, idx };
}

function makeQuad(n, d, size = 0.5) {
  const len = Math.hypot(n[0], n[1], n[2]);
  const un = [n[0] / len, n[1] / len, n[2] / len];
  const ref = Math.abs(un[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0];
  const tx0 = ref[1] * un[2] - ref[2] * un[1], ty0 = ref[2] * un[0] - ref[0] * un[2], tz0 = ref[0] * un[1] - ref[1] * un[0];
  const tl = Math.hypot(tx0, ty0, tz0);
  const t = [tx0 / tl, ty0 / tl, tz0 / tl];
  const b = [un[1] * t[2] - un[2] * t[1], un[2] * t[0] - un[0] * t[2], un[0] * t[1] - un[1] * t[0]];
  const c = [un[0] * d, un[1] * d, un[2] * d];
  const pt = (su, sv) => [c[0] + t[0] * su + b[0] * sv, c[1] + t[1] * su + b[1] * sv, c[2] + t[2] * su + b[2] * sv];
  return {
    pos: [...pt(-size, -size), ...pt(size, -size), ...pt(size, size), ...pt(-size, size)],
    nrm: [...un, ...un, ...un, ...un],
    idx: [0, 1, 2, 0, 2, 3],
  };
}

test('high-poly watertight meshes: 3072-tri cube and 4900/19800-tri UV spheres pass with zero Z-fighting', () => {
  const cases = [
    ['cube-3072.glb', subdividedCubeGeometry(16), 'web_hero', 3072],
    ['sphere-4900.glb', uvSphereGeometry(50, 50, 1), 'mobile_safe', 4900],
    ['sphere-19800.glb', uvSphereGeometry(100, 100, 1), 'web_hero', 19800],
  ];
  for (const [name, geo, profile, expectedTris] of cases) {
    const res = gateInspectGlb(writeTmp(name, buildGlbFromMesh([geo])), profile);
    posCount++;
    assertCompactAndSchema(res, schema);
    assert.equal(res.pass, true, `${name} (${profile}) failed: ${JSON.stringify(res)}`);
    assert.equal(res.triangles, expectedTris);
    assert.equal(res.non_manifold_edges, 0);
    assert.equal(res.flipped_normals_pct, 0);
    assert.deepEqual(res.z_fighting_pairs, []);
    assert.equal(res.failures.includes('Z_FIGHTING_LIMIT_EXCEEDED'), false);
  }
  console.log('# highpoly_denominator cube_3072=1 sphere_4900=1 sphere_19800=1');
});

test('coplanar Z-fighting: same-direction, opposite-direction, and tilted near-parallel pairs fail closed', () => {
  const anchor = cubeGeometry();
  const shift = (g, dx, dy = 0, dz = 0) => ({
    ...g,
    pos: g.pos.map((v, i) => (i % 3 === 0 ? v + dx : i % 3 === 1 ? v + dy : v + dz)),
  });
  const zCases = [
    ['z-same-dir.glb', makeQuad([0, 1, 0], 0.5), makeQuad([0, 1, 0], 0.5002), 'same_dir'],
    ['z-opp-dir.glb', makeQuad([0, 1, 0], 0.5), makeQuad([0, -1, 0], -0.5002), 'opposite_dir'],
    ['z-d-boundary-0005.glb', makeQuad([0, 1, 0], 0.00049), makeQuad([0, 1, 0], 0.00051), 'd_boundary_00049_00051'],
    ['z-d-boundary-0015.glb', makeQuad([0, 1, 0], 0.00149), makeQuad([0, -1, 0], -0.00151), 'd_boundary_opp_00149_00151'],
    ['z-n-boundary.glb', makeQuad([0.0224, Math.sqrt(1 - 0.0224 ** 2), 0], 0, 0.5), makeQuad([0.0226, Math.sqrt(1 - 0.0226 ** 2), 0], 0.0001, 0.5), 'n_boundary_00224_00226'],
    ['z-n-sign-flip.glb', makeQuad([0.0001, Math.sqrt(1 - 0.0001 ** 2), 0], 0, 0.5), makeQuad([-0.0001, Math.sqrt(1 - 0.0001 ** 2), 0], 0.0001, 0.5), 'n_sign_flip_0001'],
    ['z-n-hemisphere-tie.glb', makeQuad([0.7075, -0.7067, 0], 0, 0.2), makeQuad([-0.7067, 0.7075, 0], 0.0001, 0.2), 'n_hemisphere_tie'],
  ];
  for (const [name, qA, qB, label] of zCases) {
    const res = gateInspectGlb(writeTmp(name, buildGlbFromMesh([shift(anchor, 5), qA, qB])), 'web_hero');
    negCount++;
    assertCompactAndSchema(res, schema);
    assert.equal(res.pass, false, `${label} unexpectedly passed`);
    assert.ok(res.failures.includes('Z_FIGHTING'), `${label} missing Z_FIGHTING: ${JSON.stringify(res.failures)}`);
    assert.ok(res.z_fighting_pairs.includes('mesh1:prim0<->mesh2:prim0'), `${label} missing pair: ${JSON.stringify(res.z_fighting_pairs)}`);
  }
  console.log(`# zfight_neg_denominator cases=${zCases.length}`);
});

test('BVH translation invariance: 0.15deg tilted overlap (0.1mm gap) detects identically across global translations', () => {
  const anchor = cubeGeometry();
  const translate = (g, [tx, ty, tz]) => ({
    ...g,
    pos: g.pos.map((v, i) => v + (i % 3 === 0 ? tx : i % 3 === 1 ? ty : tz)),
  });
  const rad = (0.15 * Math.PI) / 180;
  const sinA = Math.sin(rad), cosA = Math.cos(rad), tanA = Math.tan(rad);
  const triA = { pos: [0, 0.5, 0, 0.03, 0.5, 0, 0, 0.5, 0.03], nrm: [0, 1, 0, 0, 1, 0, 0, 1, 0], idx: [0, 1, 2] };
  // Tilted 0.15deg with 0.0001m (0.1mm) gap at x=0 and strictly < 0.5mm across overlap.
  const triB = {
    pos: [0, 0.5001, 0, 0.03, 0.5001 + 0.03 * tanA, 0, 0, 0.5001, 0.03],
    nrm: [-sinA, cosA, 0, -sinA, cosA, 0, -sinA, cosA, 0],
    idx: [0, 1, 2],
  };
  const offsets = [[0, 0, 0], [2, 0, 0], [100, -50, 25]];
  const results = offsets.map((off, idx) => {
    const file = writeTmp(`z-translate-${idx}.glb`, buildGlbFromMesh([
      translate(anchor, [off[0] + 5, off[1], off[2]]),
      translate(triA, off),
      translate(triB, off),
    ]));
    const res = gateInspectGlb(file, 'web_hero', { groundY: off[1] });
    negCount++;
    assertCompactAndSchema(res, schema);
    assert.equal(res.pass, false, `offset ${off} unexpectedly passed`);
    assert.ok(res.failures.includes('Z_FIGHTING'), `offset ${off} missing Z_FIGHTING: ${JSON.stringify(res.failures)}`);
    assert.deepEqual(res.z_fighting_pairs, ['mesh1:prim0<->mesh2:prim0']);
    return { pass: res.pass, z_fighting_pairs: res.z_fighting_pairs, failures: res.failures };
  });
  assert.deepEqual(results[1], results[0]);
  assert.deepEqual(results[2], results[0]);
  console.log(`# bvh_translation_denominator offsets=${offsets.length} detected=${results.length}/${offsets.length}`);
});

test('Sutherland-Hodgman affine distance: ctrl_x0_tilt030 distant b.v0 (>0.5mm) penetration & near-dip fail closed', () => {
  const anchor = cubeGeometry();
  const translate = (g, [tx, ty, tz]) => ({
    ...g,
    pos: g.pos.map((v, i) => v + (i % 3 === 0 ? tx : i % 3 === 1 ? ty : tz)),
  });
  const rad = (0.30 * Math.PI) / 180;
  const sinA = Math.sin(rad), cosA = Math.cos(rad), tanA = Math.tan(rad);
  // Base triangle A on y=0.5 over x in [0,1], z in [0,1].
  const triA = { pos: [0, 0.5, 0, 1, 0.5, 0, 0, 0.5, 1], nrm: [0, 1, 0, 0, 1, 0, 0, 1, 0], idx: [0, 1, 2] };
  // Case 1 (penetration): b.v0 is at y=0.502 (2.0mm > 0.5mm above A), while x=1 dips to y=0.502 - tan(0.30deg) = 0.4968 (-3.2mm).
  const triPenetrate = {
    pos: [0, 0.502, 0, 1, 0.502 - tanA, 0, 0, 0.502, 1],
    nrm: [sinA, cosA, 0, sinA, cosA, 0, sinA, cosA, 0],
    idx: [0, 1, 2],
  };
  // Case 2 (non-penetrating near-dip): b.v0 is 2.0mm above A, x=0.35 dips to +0.167mm (< 0.5mm) above A without crossing.
  const triNearDip = {
    pos: [0, 0.502, 0, 0.35, 0.502 - 0.35 * tanA, 0, 0, 0.502, 0.35],
    nrm: [sinA, cosA, 0, sinA, cosA, 0, sinA, cosA, 0],
    idx: [0, 1, 2],
  };
  let checked = 0;
  for (const [label, triB] of [['penetrate', triPenetrate], ['near_dip', triNearDip]]) {
    for (const [oLabel, off] of [['origin', [0, 0, 0]], ['translated', [100, -50, 25]]]) {
      const file = writeTmp(`z-tilt030-${label}-${oLabel}.glb`, buildGlbFromMesh([
        translate(anchor, [off[0] + 5, off[1], off[2]]),
        translate(triA, off),
        translate(triB, off),
      ]));
      const res = gateInspectGlb(file, 'web_hero', { groundY: off[1] });
      negCount++; checked++;
      assertCompactAndSchema(res, schema);
      assert.equal(res.pass, false, `${label}@${oLabel} unexpectedly passed`);
      assert.ok(res.failures.includes('Z_FIGHTING'), `${label}@${oLabel} missing Z_FIGHTING: ${JSON.stringify(res.failures)}`);
      assert.deepEqual(res.z_fighting_pairs, ['mesh1:prim0<->mesh2:prim0']);
    }
  }
  console.log(`# bvh_tilt030_denominator cases=${checked}/${checked}`);
});

// Watertight closed triangular prism extruded along Z with `slices` Z-segments.
// Bottom face (y=0) contains `2 * slices` coplanar triangles all sharing X in [0, 1] with disjoint Z intervals.
function extrudedPrismZGeometry(slices, dz = 0.01) {
  const pos = [], nrm = [], idx = [];
  const pushFace = (a, b, c, n) => {
    const base = pos.length / 3;
    pos.push(...a, ...b, ...c);
    nrm.push(...n, ...n, ...n);
    idx.push(base, base + 1, base + 2);
  };
  const invS = 1 / Math.hypot(1, 0.5);
  const nRight = [invS, 0.5 * invS, 0], nLeft = [-invS, 0.5 * invS, 0];
  for (let k = 0; k < slices; k++) {
    const z0 = k * dz, z1 = (k + 1) * dz;
    const a0 = [0, 0, z0], b0 = [1, 0, z0], c0 = [0.5, 1, z0];
    const a1 = [0, 0, z1], b1 = [1, 0, z1], c1 = [0.5, 1, z1];
    // Bottom face (y=0, outward -Y): 2 coplanar tris per slice spanning X=[0,1]
    pushFace(a0, b0, b1, [0, -1, 0]); pushFace(a0, b1, a1, [0, -1, 0]);
    // Right slant (outward +X,+Y)
    pushFace(b0, c0, c1, nRight); pushFace(b0, c1, b1, nRight);
    // Left slant (outward -X,+Y)
    pushFace(c0, a0, a1, nLeft); pushFace(c0, a1, c1, nLeft);
  }
  const zEnd = slices * dz;
  pushFace([0, 0, 0], [0.5, 1, 0], [1, 0, 0], [0, 0, -1]);
  pushFace([0, 0, zEnd], [1, 0, zEnd], [0.5, 1, zEnd], [0, 0, 1]);
  return { pos, nrm, idx };
}

test('BVH 3D separation: 15,000 coplanar triangles sharing X=[0,1] with disjoint Z pass cleanly without step cap', () => {
  // Direct unit verification on exactly 15,000 coplanar triangles sharing X=[0,1] and disjoint Z.
  const directTris = Array.from({ length: 15000 }, (_, i) => {
    const z0 = i * 0.01, z1 = z0 + 0.004;
    return { id: 'mesh0:prim0', n: [0, 1, 0], v: [0, 0, z0, 1, 0, z0, 0.5, 0, z1], minX: 0, maxX: 1, minY: 0, maxY: 0, minZ: z0, maxZ: z1 };
  });
  const zDirect = detectZFighting(directTris, 0.0005);
  assert.equal(zDirect.capped, false);
  assert.deepEqual(zDirect.pairs, []);

  // Full GLB watertight verification: 7,500 slices => 15,000 coplanar bottom tris sharing X=[0,1], disjoint Z (45,002 total tris).
  const prismGeo = extrudedPrismZGeometry(7500);
  const res = gateInspectGlb(writeTmp('disjoint-z-15000.glb', buildGlbFromMesh([prismGeo])), 'web_scene');
  posCount++;
  assertCompactAndSchema(res, schema);
  assert.equal(res.pass, true, `15k disjoint-Z prism failed: ${JSON.stringify(res)}`);
  assert.equal(res.triangles, 45002);
  assert.equal(res.non_manifold_edges, 0);
  assert.deepEqual(res.z_fighting_pairs, []);
  assert.equal(res.failures.includes('Z_FIGHTING_LIMIT_EXCEEDED'), false);
  console.log('# bvh_disjoint_z_denominator direct_coplanar_tris=15000 glb_coplanar_tris=15000 glb_total_tris=45002');
});

test('BVH pre-filter hard step cap: 15,000 stacked same-AABB triangles fail closed with Z_FIGHTING_LIMIT_EXCEEDED', () => {
  const count = 15000;
  // Variant 1: 15,000 coplanar stacked degenerate triangles in one AABB.
  const pos1 = [], nrm1 = [], idx1 = [];
  for (let i = 0; i < count; i++) {
    const eps = (i % 7) * 0.00001;
    const b = pos1.length / 3;
    pos1.push(eps, 0.5, 0, 1, 0.5, eps, 0.5, 0.5, 1 - eps);
    nrm1.push(0, 1, 0, 0, 1, 0, 0, 1, 0);
    idx1.push(b, b + 1, b + 2);
  }
  const rCoplanar = gateInspectGlb(writeTmp('z-dos-15000-coplanar.glb', buildGlbFromMesh([{ pos: pos1, nrm: nrm1, idx: idx1 }])), 'web_hero');
  negCount++;
  assertCompactAndSchema(rCoplanar, schema);
  assert.equal(rCoplanar.pass, false);
  assert.ok(rCoplanar.failures.includes('Z_FIGHTING_LIMIT_EXCEEDED'), `expected Z_FIGHTING_LIMIT_EXCEEDED, got ${JSON.stringify(rCoplanar.failures)}`);

  // Variant 2: 15,000 same-AABB triangles with divergent normals (normal dot rejects pairs; pre-filter step cap must still trip!).
  const pos2 = [], nrm2 = [], idx2 = [];
  for (let i = 0; i < count; i++) {
    const ang = ((i % 97) / 97) * Math.PI;
    const b = pos2.length / 3;
    const nx = 0, ny = Math.cos(ang), nz = -Math.sin(ang);
    pos2.push(0, 0, 0, 1, 0, 0, 0.5, Math.sin(ang), Math.cos(ang));
    nrm2.push(nx, ny, nz, nx, ny, nz, nx, ny, nz);
    idx2.push(b, b + 1, b + 2);
  }
  const rDivergent = gateInspectGlb(writeTmp('z-dos-15000-divergent.glb', buildGlbFromMesh([{ pos: pos2, nrm: nrm2, idx: idx2 }])), 'web_hero');
  negCount++;
  assertCompactAndSchema(rDivergent, schema);
  assert.equal(rDivergent.pass, false);
  assert.ok(rDivergent.failures.includes('Z_FIGHTING_LIMIT_EXCEEDED'), `divergent normals missed pre-filter cap: ${JSON.stringify(rDivergent.failures)}`);
  console.log(`# bvh_dos_denominator stacked_coplanar=${count} stacked_divergent=${count}`);
});

test('bufferView.byteStride: valid interleaved vertex stride passes; invalid strides and index stride fail closed', () => {
  // Positive: interleaved POSITION (offset 0) + NORMAL (offset 12) with byteStride = 24.
  const geo = cubeGeometry();
  const vCount = geo.pos.length / 3;
  const interleaved = Buffer.alloc(vCount * 24);
  for (let i = 0; i < vCount; i++) {
    for (let k = 0; k < 3; k++) {
      interleaved.writeFloatLE(geo.pos[i * 3 + k], i * 24 + k * 4);
      interleaved.writeFloatLE(geo.nrm[i * 3 + k], i * 24 + 12 + k * 4);
    }
  }
  const idxBuf = Buffer.from(new Uint16Array(geo.idx).buffer);
  const bin = Buffer.concat([interleaved, idxBuf]);
  const makeStrideGlb = (mutate, name) => {
    const gltf = {
      asset: { version: '2.0', generator: 'beiming-3d-gate-test' },
      scene: 0, scenes: [{ nodes: [0] }], nodes: [{ mesh: 0 }],
      meshes: [{ primitives: [{ attributes: { POSITION: 0, NORMAL: 1 }, indices: 2, material: 0 }] }],
      bufferViews: [
        { buffer: 0, byteOffset: 0, byteLength: interleaved.byteLength, byteStride: 24, target: 34962 },
        { buffer: 0, byteOffset: interleaved.byteLength, byteLength: idxBuf.byteLength, target: 34963 },
      ],
      accessors: [
        { bufferView: 0, byteOffset: 0, componentType: 5126, count: vCount, type: 'VEC3' },
        { bufferView: 0, byteOffset: 12, componentType: 5126, count: vCount, type: 'VEC3' },
        { bufferView: 1, byteOffset: 0, componentType: 5123, count: geo.idx.length, type: 'SCALAR' },
      ],
      buffers: [{ byteLength: bin.byteLength }],
      materials: [{ pbrMetallicRoughness: { baseColorFactor: [0.8, 0.8, 0.8, 1], metallicFactor: 0.1, roughnessFactor: 0.6 } }],
    };
    if (mutate) mutate(gltf);
    return writeTmp(name, packGlb(gltf, bin));
  };
  const rOk = gateInspectGlb(makeStrideGlb(null, 'stride-valid-24.glb'), 'web_hero');
  posCount++;
  assertCompactAndSchema(rOk, schema);
  assert.equal(rOk.pass, true, `valid interleaved byteStride=24 failed: ${JSON.stringify(rOk)}`);
  assert.equal(rOk.triangles, 12);
  assert.equal(rOk.non_manifold_edges, 0);
  assert.equal(rOk.flipped_normals_pct, 0);

  const badCases = [
    ['stride-zero.glb', g => { g.bufferViews[0].byteStride = 0; }, 'INVALID_BYTE_STRIDE'],
    ['stride-neg.glb', g => { g.bufferViews[0].byteStride = -4; }, 'INVALID_BYTE_STRIDE'],
    ['stride-unaligned.glb', g => { g.bufferViews[0].byteStride = 14; }, 'INVALID_BYTE_STRIDE'],
    ['stride-gt252.glb', g => { g.bufferViews[0].byteStride = 256; }, 'INVALID_BYTE_STRIDE'],
    ['stride-lt-elem.glb', g => { g.bufferViews[0].byteStride = 8; }, 'INVALID_BYTE_STRIDE'],
    ['stride-on-indices.glb', g => { g.bufferViews[1].byteStride = 4; }, 'INVALID_BYTE_STRIDE'],
    ['stride-oob.glb', g => { g.bufferViews[0].byteLength = (vCount - 1) * 24 + 8; }, 'BUFFER_OUT_OF_BOUNDS'],
  ];
  for (const [name, fn, expectedCode] of badCases) {
    const rBad = gateInspectGlb(makeStrideGlb(fn, name), 'web_hero');
    negCount++;
    assertCompactAndSchema(rBad, schema);
    assert.equal(rBad.pass, false, `${name} unexpectedly passed`);
    assert.ok(rBad.failures.includes(expectedCode), `${name} expected ${expectedCode}, got ${JSON.stringify(rBad.failures)}`);
  }
  console.log(`# bytestride_denominator positive=1 negative=${badCases.length}`);
});

test('scene graph malformed references: fail closed with INVALID_SCENE_GRAPH even alongside valid mesh', () => {
  const geo = cubeGeometry();
  const base = buildGlbFromMesh([geo]);
  const jLen = base.readUInt32LE(12);
  const bin = base.subarray(20 + jLen + 8);
  const mut = (fn, name) => {
    const g = JSON.parse(base.subarray(20, 20 + jLen).toString('utf8'));
    fn(g);
    return writeTmp(name, packGlb(g, bin));
  };
  const cases = [
    ['sg-child-oob.glb', g => { g.nodes[0].children = [99]; }],
    ['sg-child-float.glb', g => { g.nodes[0].children = [0.5]; }],
    ['sg-child-str.glb', g => { g.nodes[0].children = ['0']; }],
    ['sg-child-not-array.glb', g => { g.nodes[0].children = 0; }],
    ['sg-mesh-oob.glb', g => { g.nodes.push({ mesh: 99 }); g.scenes[0].nodes.push(1); }],
    ['sg-mesh-float.glb', g => { g.nodes.push({ mesh: 0.5 }); g.scenes[0].nodes.push(1); }],
    ['sg-mesh-null.glb', g => { g.nodes.push({ mesh: null }); g.scenes[0].nodes.push(1); }],
    ['sg-node-null.glb', g => { g.nodes.push(null); g.scenes[0].nodes.push(1); }],
    ['sg-node-array.glb', g => { g.nodes.push([]); g.scenes[0].nodes.push(1); }],
    ['sg-scene-node-oob.glb', g => { g.scenes[0].nodes = [0, 99]; }],
    ['sg-scene-node-float.glb', g => { g.scenes[0].nodes = [0, 1.5]; }],
    ['sg-scene-nodes-not-array.glb', g => { g.scenes[0].nodes = 'bad'; }],
    ['sg-scene-oob.glb', g => { g.scene = 5; }],
    ['sg-scene-float.glb', g => { g.scene = 0.5; }],
    ['sg-scene-null.glb', g => { g.scene = null; }],
    ['sg-scene-entry-null.glb', g => { g.scenes = [null]; }],
    ['sg-scenes-not-array.glb', g => { g.scenes = {}; }],
  ];
  for (const [name, fn] of cases) {
    const res = gateInspectGlb(mut(fn, name), 'web_hero');
    negCount++;
    assertCompactAndSchema(res, schema);
    assert.equal(res.pass, false, `${name} unexpectedly passed: ${JSON.stringify(res)}`);
    assert.ok(res.failures.includes('INVALID_SCENE_GRAPH'), `${name} missing INVALID_SCENE_GRAPH: ${JSON.stringify(res.failures)}`);
  }
  console.log(`# scene_graph_malformed_denominator negative=${cases.length}`);
});

function prism200Geometry(flipTris = 0) {
  // Watertight 51-gon prism grounded at y=0: 102 side + 49 top + 49 bottom = 200 triangles.
  const N = 51, r = 0.5;
  const bot = Array.from({ length: N }, (_, k) => [r * Math.cos((2 * Math.PI * k) / N), 0, r * Math.sin((2 * Math.PI * k) / N)]);
  const top = bot.map(([x, , z]) => [x, 1, z]);
  const pos = [], nrm = [], idx = [];
  let triIdx = 0;
  const pushTri = (a, b, c) => {
    const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2];
    const vx = c[0] - a[0], vy = c[1] - a[1], vz = c[2] - a[2];
    const gx = uy * vz - uz * vy, gy = uz * vx - ux * vz, gz = ux * vy - uy * vx;
    const len = Math.hypot(gx, gy, gz);
    const s = triIdx < flipTris ? -1 : 1;
    const base = pos.length / 3;
    pos.push(...a, ...b, ...c);
    for (let i = 0; i < 3; i++) nrm.push((gx / len) * s, (gy / len) * s, (gz / len) * s);
    idx.push(base, base + 1, base + 2);
    triIdx++;
  };
  for (let k = 0; k < N; k++) {
    const nk = (k + 1) % N;
    pushTri(bot[k], top[nk], bot[nk]);
    pushTri(bot[k], top[k], top[nk]);
  }
  for (let k = 1; k < N - 1; k++) {
    pushTri(top[0], top[k + 1], top[k]);
    pushTri(bot[0], bot[k], bot[k + 1]);
  }
  return { pos, nrm, idx };
}

test('flipped normals budget boundary: exact 0.5% (1/200) passes; 1.0% (2/200) fails closed', () => {
  const rEq = gateInspectGlb(writeTmp('flipped-exact-05.glb', buildGlbFromMesh([prism200Geometry(1)])), 'web_hero');
  posCount++;
  assertCompactAndSchema(rEq, schema);
  assert.equal(rEq.triangles, 200);
  assert.equal(rEq.non_manifold_edges, 0);
  assert.equal(rEq.flipped_normals_pct, 0.5);
  assert.equal(rEq.pass, true, `exact budget 0.5% should pass: ${JSON.stringify(rEq)}`);
  assert.equal(rEq.failures.includes('FLIPPED_NORMALS'), false);

  const rOver = gateInspectGlb(writeTmp('flipped-over-10.glb', buildGlbFromMesh([prism200Geometry(2)])), 'web_hero');
  negCount++;
  assertCompactAndSchema(rOver, schema);
  assert.equal(rOver.triangles, 200);
  assert.equal(rOver.non_manifold_edges, 0);
  assert.equal(rOver.flipped_normals_pct, 1);
  assert.equal(rOver.pass, false, `over budget 1.0% should fail: ${JSON.stringify(rOver)}`);
  assert.ok(rOver.failures.includes('FLIPPED_NORMALS'), `expected FLIPPED_NORMALS: ${JSON.stringify(rOver.failures)}`);
  console.log('# flipped_boundary_denominator exact_05_pass=1 over_10_fail=1');
});

test('explicit NORMAL does not bypass signed-volume or winding-conflict FLIPPED_NORMALS detection', () => {
  // 1. Inside-out closed cube: CW winding + inward explicit NORMALs matching CW faces.
  const insideOut = cubeGeometry({ invertWinding: true });
  insideOut.nrm = insideOut.nrm.map(v => -v);
  const rIn = gateInspectGlb(writeTmp('p1-1-insideout-nrm.glb', buildGlbFromMesh([insideOut])), 'web_hero');
  negCount++;
  assertCompactAndSchema(rIn, schema);
  assert.equal(rIn.pass, false);
  assert.equal(rIn.flipped_normals_pct, 100);
  assert.ok(rIn.failures.includes('FLIPPED_NORMALS'), `inside-out explicit NORMAL missed: ${JSON.stringify(rIn)}`);

  // 2. Single-face flipped winding + matching inward explicit NORMAL on face 0 (2 tris).
  const oneFace = cubeGeometry({ flipFaceNormals: 0 });
  // Swap winding of face 0's two triangles (first 6 indices) so explicit NORMAL matches face winding.
  [oneFace.idx[1], oneFace.idx[2]] = [oneFace.idx[2], oneFace.idx[1]];
  [oneFace.idx[4], oneFace.idx[5]] = [oneFace.idx[5], oneFace.idx[4]];
  const rFace = gateInspectGlb(writeTmp('p1-1-oneface-nrm.glb', buildGlbFromMesh([oneFace])), 'web_hero');
  negCount++;
  assertCompactAndSchema(rFace, schema);
  assert.equal(rFace.pass, false);
  assert.ok(rFace.flipped_normals_pct > 0);
  assert.ok(rFace.failures.includes('FLIPPED_NORMALS'), `single-face winding+NORMAL flip missed: ${JSON.stringify(rFace)}`);

  // 3. Single-triangle flipped winding + matching inward explicit NORMAL.
  const oneTri = cubeGeometry({ flipFaceNormals: 0 });
  [oneTri.idx[1], oneTri.idx[2]] = [oneTri.idx[2], oneTri.idx[1]];
  // Restore normal of the unflipped second triangle on face 0 (vertex 3 is only used by tri 1).
  for (let i = 0; i < 3; i++) oneTri.nrm[3 * 3 + i] = -oneTri.nrm[3 * 3 + i];
  const rTri = gateInspectGlb(writeTmp('p1-1-onetri-nrm.glb', buildGlbFromMesh([oneTri])), 'web_hero');
  negCount++;
  assertCompactAndSchema(rTri, schema);
  assert.equal(rTri.pass, false);
  assert.ok(rTri.failures.includes('FLIPPED_NORMALS'), `single-tri winding+NORMAL flip missed: ${JSON.stringify(rTri)}`);
  console.log('# p1_1_winding_nrm_denominator negative=3');
});

test('degenerate triangles in mode=4 cannot mask open hole boundary edges', () => {
  // Open cube missing face 0 (+Z at z=0.5), perimeter vertices: (-0.5,0,0.5), (0.5,0,0.5), (0.5,1,0.5), (-0.5,1,0.5).
  const holeDegen = cubeGeometry({ omitFace: 0 });
  const base = holeDegen.pos.length / 3;
  const ring = [[-0.5, 0, 0.5], [0.5, 0, 0.5], [0.5, 1, 0.5], [-0.5, 1, 0.5]];
  for (const v of ring) { holeDegen.pos.push(...v); holeDegen.nrm.push(0, 0, 1); }
  // Append (a, b, a) zero-area degenerate triangles along all 4 open boundary edges in mode=4 (TRIANGLES).
  for (let i = 0; i < 4; i++) {
    const a = base + i, b = base + ((i + 1) % 4);
    holeDegen.idx.push(a, b, a);
  }
  const rDegen = gateInspectGlb(writeTmp('p1-2-hole-degen-aba.glb', buildGlbFromMesh([holeDegen])), 'web_hero');
  negCount++;
  assertCompactAndSchema(rDegen, schema);
  assert.equal(rDegen.pass, false);
  assert.ok(rDegen.non_manifold_edges >= 4, `expected >= 4 boundary edges, got ${rDegen.non_manifold_edges}`);
  assert.ok(rDegen.failures.includes('NON_MANIFOLD_EDGES'), `degenerate (a,b,a) masked hole: ${JSON.stringify(rDegen)}`);

  // Variant: distinct vertex indices forming collinear zero-area triangles along all 4 hole edges.
  const holeCollinear = cubeGeometry({ omitFace: 0 });
  const vertBase = holeCollinear.pos.length / 3;
  for (let i = 0; i < 4; i++) {
    const pA = ring[i], pB = ring[(i + 1) % 4];
    const pMid = [(pA[0] + pB[0]) / 2, (pA[1] + pB[1]) / 2, (pA[2] + pB[2]) / 2];
    const b = vertBase + i * 3;
    holeCollinear.pos.push(...pA, ...pB, ...pMid);
    holeCollinear.nrm.push(0, 0, 1, 0, 0, 1, 0, 0, 1);
    holeCollinear.idx.push(b, b + 1, b + 2);
  }
  const rCol = gateInspectGlb(writeTmp('p1-2-hole-collinear.glb', buildGlbFromMesh([holeCollinear])), 'web_hero');
  negCount++;
  assertCompactAndSchema(rCol, schema);
  assert.equal(rCol.pass, false);
  assert.ok(rCol.non_manifold_edges >= 4, `expected >= 4 boundary edges, got ${rCol.non_manifold_edges}`);
  assert.ok(rCol.failures.includes('NON_MANIFOLD_EDGES'), `collinear tri masked hole: ${JSON.stringify(rCol)}`);
  console.log('# p1_2_degen_mask_denominator negative=2');
});

test('ground contact ignores unreferenced and degenerate-only vertices in POSITION', () => {
  // 1. Cube floating at y=5m + unreferenced (0, 0, 0) decoy vertex in POSITION buffer.
  const floatUnref = cubeGeometry();
  for (let i = 1; i < floatUnref.pos.length; i += 3) floatUnref.pos[i] += 5;
  floatUnref.pos.push(0, 0, 0);
  floatUnref.nrm.push(0, 1, 0);
  const rUnref = gateInspectGlb(writeTmp('p1-3-float-unref.glb', buildGlbFromMesh([floatUnref])), 'web_hero');
  negCount++;
  assertCompactAndSchema(rUnref, schema);
  assert.equal(rUnref.pass, false);
  assert.ok(rUnref.ground_contact_err_mm >= 4999, `expected >= 4999mm, got ${rUnref.ground_contact_err_mm}`);
  assert.ok(rUnref.failures.includes('GROUND_CONTACT_ERR'), `unreferenced decoy bypassed ground check: ${JSON.stringify(rUnref)}`);

  // 2. Cube floating at y=5m + (0, 0, 0) vertices referenced ONLY by a collinear zero-area degenerate triangle.
  const floatDegen = cubeGeometry();
  for (let i = 1; i < floatDegen.pos.length; i += 3) floatDegen.pos[i] += 5;
  const b = floatDegen.pos.length / 3;
  floatDegen.pos.push(0, 0, 0, 0.5, 0, 0, 1, 0, 0);
  floatDegen.nrm.push(0, 1, 0, 0, 1, 0, 0, 1, 0);
  floatDegen.idx.push(b, b + 1, b + 2, b, b, b);
  const rDegen = gateInspectGlb(writeTmp('p1-3-float-degen-vert.glb', buildGlbFromMesh([floatDegen])), 'web_hero');
  negCount++;
  assertCompactAndSchema(rDegen, schema);
  assert.equal(rDegen.pass, false);
  assert.ok(rDegen.ground_contact_err_mm >= 4999, `expected >= 4999mm, got ${rDegen.ground_contact_err_mm}`);
  assert.ok(rDegen.failures.includes('GROUND_CONTACT_ERR'), `degenerate-only decoy bypassed ground check: ${JSON.stringify(rDegen)}`);
  console.log('# p1_3_ground_ref_denominator negative=2');
});

test('allows in-root ..foo.glb while rejecting escape, symlink, directory, and oversized files via fd-bounded read', () => {
  const validBuf = buildGlbFromMesh([cubeGeometry()]);
  // Positive: in-root filename starting with ".." must pass!
  const dotdotFile = writeTmp('..foo.glb', validBuf);
  const rOk = gateInspectGlb(dotdotFile, 'web_hero', { allowedRoot: tmpRoot });
  posCount++;
  assertCompactAndSchema(rOk, schema);
  assert.equal(rOk.pass, true, `in-root ..foo.glb should pass: ${JSON.stringify(rOk)}`);
  assert.deepEqual(rOk.failures, []);

  // Negative 1: exact ".." and "../escape.glb" must fail closed with PATH_ESCAPE.
  const rParent = gateInspectGlb(path.join(tmpRoot, '..'), 'web_hero', { allowedRoot: tmpRoot });
  negCount++; assert.equal(rParent.pass, false); assert.ok(rParent.failures.includes('PATH_ESCAPE'));

  const rEscape = gateInspectGlb(path.join(tmpRoot, '..', 'escape.glb'), 'web_hero', { allowedRoot: tmpRoot });
  negCount++; assert.equal(rEscape.pass, false); assert.ok(rEscape.failures.includes('PATH_ESCAPE'));

  // Negative 2: in-root symlink (even pointing to an in-root valid file) must fail closed via O_NOFOLLOW / lstat.
  const inRootLink = path.join(tmpRoot, 'in-root-link.glb');
  let symOk;
  try { fs.symlinkSync(dotdotFile, inRootLink); symOk = true; } catch { symOk = false; }
  if (symOk) {
    const rSymIn = gateInspectGlb(inRootLink, 'web_hero', { allowedRoot: tmpRoot });
    negCount++; assert.equal(rSymIn.pass, false); assert.ok(rSymIn.failures.includes('PATH_ESCAPE'));
    const rSymNoRoot = gateInspectGlb(inRootLink, 'web_hero');
    negCount++; assert.equal(rSymNoRoot.pass, false); assert.ok(rSymNoRoot.failures.includes('PATH_ESCAPE'));
  }

  // Negative 3: directory inside allowedRoot must fail closed with NOT_A_FILE.
  const subDir = path.join(tmpRoot, 'sub-dir-target');
  fs.mkdirSync(subDir, { recursive: true });
  const rSubDir = gateInspectGlb(subDir, 'web_hero', { allowedRoot: tmpRoot });
  negCount++; assert.equal(rSubDir.pass, false); assert.ok(rSubDir.failures.includes('NOT_A_FILE'));

  // Negative 4: sparse oversized file (> 128 MiB) must fail closed with GLB_TOO_LARGE without OOM.
  const hugePath = path.join(tmpRoot, 'oversized-128m.glb');
  fs.writeFileSync(hugePath, Buffer.alloc(16));
  fs.truncateSync(hugePath, 128 * 1024 * 1024 + 1);
  const rHuge = gateInspectGlb(hugePath, 'web_hero', { allowedRoot: tmpRoot });
  negCount++;
  assertCompactAndSchema(rHuge, schema);
  assert.equal(rHuge.pass, false);
  assert.ok(rHuge.failures.includes('GLB_TOO_LARGE'), `oversized file expected GLB_TOO_LARGE: ${JSON.stringify(rHuge)}`);
  console.log(`# p1_4_path_fd_denominator positive=1 negative=${symOk ? 6 : 4}`);
});

test('referenced mesh with non-array primitives or non-object mesh fails closed alongside valid mesh', () => {
  const base = buildGlbFromMesh([cubeGeometry()]);
  const jLen = base.readUInt32LE(12);
  const bin = base.subarray(20 + jLen + 8);
  const mut = (fn, name) => {
    const g = JSON.parse(base.subarray(20, 20 + jLen).toString('utf8'));
    fn(g);
    return writeTmp(name, packGlb(g, bin));
  };
  const cases = [
    ['p1a-prims-null.glb', g => { g.meshes.push({ primitives: null }); g.nodes.push({ mesh: 1 }); g.scenes[0].nodes.push(1); }],
    ['p1a-prims-obj.glb', g => { g.meshes.push({ primitives: {} }); g.nodes.push({ mesh: 1 }); g.scenes[0].nodes.push(1); }],
    ['p1a-prims-missing.glb', g => { g.meshes.push({}); g.nodes.push({ mesh: 1 }); g.scenes[0].nodes.push(1); }],
    ['p1a-mesh-null.glb', g => { g.meshes.push(null); g.nodes.push({ mesh: 1 }); g.scenes[0].nodes.push(1); }],
    ['p1a-prim-entry-null.glb', g => { g.meshes.push({ primitives: [null] }); g.nodes.push({ mesh: 1 }); g.scenes[0].nodes.push(1); }],
  ];
  for (const [name, fn] of cases) {
    const res = gateInspectGlb(mut(fn, name), 'web_hero');
    negCount++;
    assertCompactAndSchema(res, schema);
    assert.equal(res.pass, false, `${name} unexpectedly passed: ${JSON.stringify(res)}`);
    assert.ok(res.failures.includes('INVALID_MESH'), `${name} missing INVALID_MESH: ${JSON.stringify(res.failures)}`);
  }
  console.log(`# codex_p1a_mesh_prims_denominator negative=${cases.length}`);
});

test('non-array top-level accessors, bufferViews, buffers, and meshes fail closed', () => {
  const base = buildGlbFromMesh([cubeGeometry()]);
  const jLen = base.readUInt32LE(12);
  const bin = base.subarray(20 + jLen + 8);
  const toNumObj = arr => Object.fromEntries(arr.map((v, i) => [String(i), v]));
  const mut = (fn, name) => {
    const g = JSON.parse(base.subarray(20, 20 + jLen).toString('utf8'));
    fn(g);
    return writeTmp(name, packGlb(g, bin));
  };
  const cases = [
    ['p1b-accessors-obj.glb', g => { g.accessors = toNumObj(g.accessors); }],
    ['p1b-bufferviews-obj.glb', g => { g.bufferViews = toNumObj(g.bufferViews); }],
    ['p1b-buffers-obj.glb', g => { g.buffers = toNumObj(g.buffers); }],
    ['p1b-meshes-obj.glb', g => { g.meshes = toNumObj(g.meshes); }],
  ];
  for (const [name, fn] of cases) {
    const res = gateInspectGlb(mut(fn, name), 'web_hero');
    negCount++;
    assertCompactAndSchema(res, schema);
    assert.equal(res.pass, false, `${name} unexpectedly passed: ${JSON.stringify(res)}`);
    assert.ok(res.failures.includes('INVALID_GLTF_CONTAINER'), `${name} missing INVALID_GLTF_CONTAINER: ${JSON.stringify(res.failures)}`);
  }
  console.log(`# codex_p1b_container_arrays_denominator negative=${cases.length}`);
});

test('explicit null/non-safe-integer byteOffset and numeric fields fail closed; omitted/0 pass', () => {
  const base = buildGlbFromMesh([cubeGeometry()]);
  const jLen = base.readUInt32LE(12);
  const bin = base.subarray(20 + jLen + 8);
  const mut = (fn, name) => {
    const g = JSON.parse(base.subarray(20, 20 + jLen).toString('utf8'));
    fn(g);
    return writeTmp(name, packGlb(g, bin));
  };

  // Positive: omitted byteOffset and explicit byteOffset: 0 both pass.
  const rOmitted = gateInspectGlb(mut(g => {
    for (const bv of g.bufferViews) delete bv.byteOffset;
    for (const acc of g.accessors) delete acc.byteOffset;
  }, 'p1c-offset-omitted.glb'), 'web_hero');
  // NOTE: base bufferViews[1..n] have nonzero byteOffset; only bufferView[0] starts at 0.
  const rOmitZero = gateInspectGlb(mut(g => {
    delete g.bufferViews[0].byteOffset;
    delete g.accessors[0].byteOffset;
  }, 'p1c-offset-bv0-omitted.glb'), 'web_hero');
  assert.equal(rOmitted.pass, false);
  posCount++;
  assertCompactAndSchema(rOmitZero, schema);
  assert.equal(rOmitZero.pass, true, `omitted byteOffset on offset-0 view failed: ${JSON.stringify(rOmitZero)}`);

  const rExplicitZero = gateInspectGlb(mut(g => {
    g.bufferViews[0].byteOffset = 0;
    g.accessors[0].byteOffset = 0;
  }, 'p1c-offset-zero.glb'), 'web_hero');
  posCount++;
  assertCompactAndSchema(rExplicitZero, schema);
  assert.equal(rExplicitZero.pass, true, `explicit byteOffset: 0 failed: ${JSON.stringify(rExplicitZero)}`);

  // Negative: accessor.byteOffset with falsy/non-safe-integer values.
  const badOffsets = [
    ['null', null],
    ['false', false],
    ['empty', ''],
    ['str0', '0'],
    ['neg1', -1],
    ['float', 1.5],
    ['unsafe', 9007199254740992],
  ];
  for (const [label, val] of badOffsets) {
    const rAcc = gateInspectGlb(mut(g => { g.accessors[0].byteOffset = val; }, `p1c-acc-off-${label}.glb`), 'web_hero');
    negCount++;
    assertCompactAndSchema(rAcc, schema);
    assert.equal(rAcc.pass, false, `accessor.byteOffset=${JSON.stringify(val)} unexpectedly passed`);
    assert.ok(rAcc.failures.includes('BUFFER_OUT_OF_BOUNDS'), `accessor.byteOffset=${label} got ${JSON.stringify(rAcc.failures)}`);

    const rBv = gateInspectGlb(mut(g => { g.bufferViews[0].byteOffset = val; }, `p1c-bv-off-${label}.glb`), 'web_hero');
    negCount++;
    assertCompactAndSchema(rBv, schema);
    assert.equal(rBv.pass, false, `bufferView.byteOffset=${JSON.stringify(val)} unexpectedly passed`);
    assert.ok(rBv.failures.includes('BUFFER_OUT_OF_BOUNDS'), `bufferView.byteOffset=${label} got ${JSON.stringify(rBv.failures)}`);
  }

  // Negative: unreferenced accessor with byteOffset: null must also fail closed.
  const rUnrefAcc = gateInspectGlb(mut(g => {
    g.accessors.push({ bufferView: 0, byteOffset: null, componentType: 5126, count: 1, type: 'VEC3' });
  }, 'p1c-unref-acc-null.glb'), 'web_hero');
  negCount++;
  assertCompactAndSchema(rUnrefAcc, schema);
  assert.equal(rUnrefAcc.pass, false);
  assert.ok(rUnrefAcc.failures.includes('BUFFER_OUT_OF_BOUNDS'));

  // Negative: image bufferView with byteOffset: null must fail closed without throwing INTERNAL_ERROR.
  const imgGlb = buildGlbFromMesh([cubeGeometry()], {
    images: [{ data: fakePngHeader(64, 64), mimeType: 'image/png' }],
    textures: [{ source: 0 }],
    materials: [{ pbrMetallicRoughness: { baseColorTexture: { index: 0 }, metallicFactor: 0, roughnessFactor: 1 } }],
  });
  const ijLen = imgGlb.readUInt32LE(12);
  const imgGltf = JSON.parse(imgGlb.subarray(20, 20 + ijLen).toString('utf8'));
  const imgBin = imgGlb.subarray(20 + ijLen + 8);
  imgGltf.bufferViews[imgGltf.images[0].bufferView].byteOffset = null;
  const rImgOff = gateInspectGlb(writeTmp('p1c-img-bv-null.glb', packGlb(imgGltf, imgBin)), 'web_hero');
  negCount++;
  assertCompactAndSchema(rImgOff, schema);
  assert.equal(rImgOff.pass, false);
  assert.ok(rImgOff.failures.includes('BUFFER_OUT_OF_BOUNDS'));
  assert.equal(rImgOff.failures.includes('INTERNAL_ERROR'), false);

  // Same-source numeric field null guards.
  const nullFieldCases = [
    ['mode-null', g => { g.meshes[0].primitives[0].mode = null; }, 'UNSUPPORTED_PRIMITIVE_MODE'],
    ['stride-null', g => { g.bufferViews[0].byteStride = null; }, 'INVALID_BYTE_STRIDE'],
    ['bvlen-null', g => { g.bufferViews[0].byteLength = null; }, 'BUFFER_OUT_OF_BOUNDS'],
    ['buflen-null', g => { g.buffers[0].byteLength = null; }, 'BUFFER_OUT_OF_BOUNDS'],
    ['bufref-null', g => { g.bufferViews[0].buffer = null; }, 'INVALID_BUFFER_REF'],
    ['count-null', g => { g.accessors[0].count = null; }, 'BAD_POSITION_ACCESSOR'],
    ['accbv-null', g => { g.accessors[0].bufferView = null; }, 'BAD_POSITION_ACCESSOR'],
  ];
  for (const [label, fn, code] of nullFieldCases) {
    const res = gateInspectGlb(mut(fn, `p1c-${label}.glb`), 'web_hero');
    negCount++;
    assertCompactAndSchema(res, schema);
    assert.equal(res.pass, false, `${label} unexpectedly passed`);
    assert.ok(res.failures.includes(code), `${label} expected ${code}, got ${JSON.stringify(res.failures)}`);
  }
  console.log(`# byteoffset_numeric_denominator positive=2 negative=${badOffsets.length * 2 + 2 + nullFieldCases.length}`);
});

test('extreme finite scale overflow fails closed (1e104 volume and 1e160 cross product)', () => {
  for (const s of [1e104, 1e160]) {
    const file = writeTmp(`scale-overflow-${s}.glb`, buildGlbFromMesh([cubeGeometry()], { nodeTransforms: [{ scale: [s, s, s] }] }));
    const res = gateInspectGlb(file, 'web_hero');
    negCount++;
    assertCompactAndSchema(res, schema);
    assert.equal(res.pass, false, `scale=${s} unexpectedly passed: ${JSON.stringify(res)}`);
    assert.ok(res.failures.includes('NON_FINITE_POSITION'), `scale=${s} expected NON_FINITE_POSITION, got ${JSON.stringify(res.failures)}`);
  }
  // Finite matrix det (1e306) with 10x mesh vertices so only signedVolume overflows to Infinity.
  const bigCube = cubeGeometry();
  bigCube.pos = bigCube.pos.map(v => v * 10);
  const rVol = gateInspectGlb(writeTmp('scale-overflow-vol-only.glb', buildGlbFromMesh([bigCube], { nodeTransforms: [{ scale: [1e102, 1e102, 1e102] }] })), 'web_hero');
  negCount++;
  assertCompactAndSchema(rVol, schema);
  assert.equal(rVol.pass, false, `volume-only overflow unexpectedly passed: ${JSON.stringify(rVol)}`);
  assert.ok(rVol.failures.includes('NON_FINITE_POSITION'), `volume-only overflow got ${JSON.stringify(rVol.failures)}`);
  console.log('# scale_overflow_denominator negative=3');
});

test('empty mesh primitives array fails closed with INVALID_MESH', () => {
  const base = buildGlbFromMesh([cubeGeometry()]);
  const jLen = base.readUInt32LE(12);
  const bin = base.subarray(20 + jLen + 8);
  const g = JSON.parse(base.subarray(20, 20 + jLen).toString('utf8'));
  g.meshes.push({ primitives: [] });
  g.nodes.push({ mesh: 1 });
  g.scenes[0].nodes.push(1);
  const res = gateInspectGlb(writeTmp('empty-primitives.glb', packGlb(g, bin)), 'web_hero');
  negCount++;
  assertCompactAndSchema(res, schema);
  assert.equal(res.pass, false);
  assert.ok(res.failures.includes('INVALID_MESH'), `expected INVALID_MESH, got ${JSON.stringify(res.failures)}`);
  console.log('# empty_primitives_denominator negative=1');
});

test('unnormalized integer NORMAL accessors fail closed across BYTE/UBYTE/SHORT/USHORT', () => {
  const cases = [
    [5120, Int8Array, 'byte', 127],
    [5121, Uint8Array, 'ubyte', 255],
    [5122, Int16Array, 'short', 32767],
    [5123, Uint16Array, 'ushort', 65535],
  ];
  for (const [ct, Arr, label, maxVal] of cases) {
    const geo = cubeGeometry();
    const raw = Arr.from(geo.nrm.map(v => ct === 5121 || ct === 5123 ? Math.round((v * 0.5 + 0.5) * maxVal) : Math.round(v * maxVal)));
    const file = writeTmp(`unnorm-nrm-${label}.glb`, buildRawGlbWithCustomPrims(({ addAcc }) => {
      const pos = addAcc(Buffer.from(new Float32Array(geo.pos).buffer), 34962, { componentType: 5126, count: geo.pos.length / 3, type: 'VEC3' });
      const nrm = addAcc(Buffer.from(raw.buffer), 34962, { componentType: ct, count: geo.nrm.length / 3, type: 'VEC3' });
      const idx = addAcc(Buffer.from(new Uint16Array(geo.idx).buffer), 34963, { componentType: 5123, count: geo.idx.length, type: 'SCALAR' });
      return [{ attributes: { POSITION: pos, NORMAL: nrm }, indices: idx, material: 0 }];
    }));
    const res = gateInspectGlb(file, 'web_hero');
    negCount++;
    assertCompactAndSchema(res, schema);
    assert.equal(res.pass, false, `unnormalized ${label} NORMAL passed: ${JSON.stringify(res)}`);
    assert.ok(res.failures.includes('INVALID_NORMAL_ACCESSOR'), `${label} got ${JSON.stringify(res.failures)}`);
  }
  console.log(`# unnormalized_normal_denominator negative=${cases.length}`);
});

test('TRS vector length/finite checks and affine 16-element matrix validation', () => {
  const base = buildGlbFromMesh([cubeGeometry()]);
  const jLen = base.readUInt32LE(12);
  const bin = base.subarray(20 + jLen + 8);
  const mut = (fn, name) => {
    const g = JSON.parse(base.subarray(20, 20 + jLen).toString('utf8'));
    fn(g);
    return writeTmp(name, packGlb(g, bin));
  };
  const rOk = gateInspectGlb(mut(g => {
    g.nodes[0] = { mesh: 0, matrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 2, 0, -1, 1] };
  }, 'valid-affine-matrix.glb'), 'web_hero');
  posCount++;
  assertCompactAndSchema(rOk, schema);
  assert.equal(rOk.pass, true, `valid affine matrix failed: ${JSON.stringify(rOk)}`);

  const badNodes = [
    ['trans-short', n => { n.translation = [1]; }],
    ['rot-short', n => { n.rotation = [0, 0, 1]; }],
    ['rot-zero', n => { n.rotation = [0, 0, 0, 0]; }],
    ['scale-short', n => { n.scale = [2]; }],
    ['scale-null', n => { n.scale = [1, null, 1]; }],
    ['mat-m15', n => { n.matrix = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 2]; }],
    ['mat-m3', n => { n.matrix = [1, 0, 0, 1, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]; }],
    ['mat-m7', n => { n.matrix = [1, 0, 0, 0, 0, 1, 0, 1, 0, 0, 1, 0, 0, 0, 0, 1]; }],
    ['mat-m11', n => { n.matrix = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 1, 0, 0, 0, 1]; }],
    ['mat-len15', n => { n.matrix = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0]; }],
    ['mat-null', n => { n.matrix = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, null, 0, 0, 1]; }],
  ];
  for (const [label, fn] of badNodes) {
    const res = gateInspectGlb(mut(g => fn(g.nodes[0]), `bad-node-${label}.glb`), 'web_hero');
    negCount++;
    assertCompactAndSchema(res, schema);
    assert.equal(res.pass, false, `${label} unexpectedly passed: ${JSON.stringify(res)}`);
    assert.ok(res.failures.includes('INVALID_SCENE_GRAPH'), `${label} expected INVALID_SCENE_GRAPH, got ${JSON.stringify(res.failures)}`);
  }
  console.log(`# trs_matrix_denominator positive=1 negative=${badNodes.length}`);
});
