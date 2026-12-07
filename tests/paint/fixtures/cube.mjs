// 绘制测试夹具：边长 1、中心在原点的立方体，六个面各占一个部件，贴图坐标排成 3×2 网格。
//   cubeMesh() → RawMesh；cubeGlb() → 同一个立方体的 glTF 2.0 二进制（每面一个图元，读回后部件号依次 0–5）。
import { makeMesh } from '../../../engine/form/bvh.js';

// [法线, u 方向, v 方向]
const FACES = [
  [[1, 0, 0], [0, 0, -1], [0, 1, 0]], [[-1, 0, 0], [0, 0, 1], [0, 1, 0]],
  [[0, 1, 0], [1, 0, 0], [0, 0, -1]], [[0, -1, 0], [1, 0, 0], [0, 0, 1]],
  [[0, 0, 1], [1, 0, 0], [0, 1, 0]], [[0, 0, -1], [-1, 0, 0], [0, 1, 0]],
];
const CORNERS = [[-1, -1], [1, -1], [1, 1], [-1, 1]];
const MARGIN = 0.02;

function face(f) {
  const [n, u, v] = FACES[f], c = f % 3, r = Math.floor(f / 3);
  const verts = [], uvs = [];
  for (const [su, sv] of CORNERS) {
    for (let k = 0; k < 3; k++) verts.push(0.5 * n[k] + 0.5 * su * u[k] + 0.5 * sv * v[k]);
    uvs.push(su < 0 ? c / 3 + MARGIN : (c + 1) / 3 - MARGIN, sv < 0 ? r / 2 + MARGIN : (r + 1) / 2 - MARGIN);
  }
  return { verts, uvs, tris: [0, 1, 2, 0, 2, 3] };
}

export function cubeMesh() {
  const verts = [], uvs = [], tris = [], triPart = [];
  for (let f = 0; f < 6; f++) {
    const q = face(f), b = 4 * f;
    verts.push(...q.verts);
    uvs.push(...q.uvs);
    tris.push(...q.tris.map(i => b + i));
    triPart.push(f, f);
  }
  return makeMesh({ verts, uvs, tris, triPart, partNames: ['px', 'nx', 'py', 'ny', 'pz', 'nz'] });
}

const pad4 = (buf, fill) => Buffer.concat([buf, Buffer.alloc((4 - buf.length % 4) % 4, fill)]);

export function cubeGlb() {
  const chunks = [], bufferViews = [], accessors = [], primitives = [];
  let offset = 0;
  const add = (array, target, accessor) => {
    const bytes = pad4(Buffer.from(array.buffer, array.byteOffset, array.byteLength), 0);
    bufferViews.push({ buffer: 0, byteOffset: offset, byteLength: array.byteLength, target });
    accessors.push({ bufferView: bufferViews.length - 1, ...accessor });
    chunks.push(bytes);
    offset += bytes.length;
    return accessors.length - 1;
  };
  for (let f = 0; f < 6; f++) {
    const q = face(f), pos = new Float32Array(q.verts);
    const min = [0, 1, 2].map(k => Math.min(pos[k], pos[3 + k], pos[6 + k], pos[9 + k]));
    const max = [0, 1, 2].map(k => Math.max(pos[k], pos[3 + k], pos[6 + k], pos[9 + k]));
    const POSITION = add(pos, 34962, { componentType: 5126, count: 4, type: 'VEC3', min, max });
    const TEXCOORD_0 = add(new Float32Array(q.uvs), 34962, { componentType: 5126, count: 4, type: 'VEC2' });
    const indices = add(new Uint16Array(q.tris), 34963, { componentType: 5123, count: 6, type: 'SCALAR' });
    primitives.push({ attributes: { POSITION, TEXCOORD_0 }, indices, mode: 4 });
  }
  const bin = Buffer.concat(chunks);
  const json = pad4(Buffer.from(JSON.stringify({
    asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [0] }], nodes: [{ mesh: 0 }], meshes: [{ primitives }],
    buffers: [{ byteLength: bin.length }], bufferViews, accessors,
  })), 0x20);
  const header = Buffer.alloc(12), jsonHead = Buffer.alloc(8), binHead = Buffer.alloc(8);
  header.write('glTF', 0, 'latin1');
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(12 + 8 + json.length + 8 + bin.length, 8);
  jsonHead.writeUInt32LE(json.length, 0);
  jsonHead.write('JSON', 4, 'latin1');
  binHead.writeUInt32LE(bin.length, 0);
  binHead.write('BIN\0', 4, 'latin1');
  return Buffer.concat([header, jsonHead, json, binHead, bin]);
}
