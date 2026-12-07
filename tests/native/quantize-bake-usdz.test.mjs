// 静态网格量化与 USDZ：用独立的夹具、字节读取器和固定摘要核对输出。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { browserOk } from '../ci/browser.mjs';
import { validateGLBBuffer } from '../../engine/native/bridge/validate.mjs';
import { QUANT_EXT, checkInput, packGlb, parseGlb, quantizeGlb, readAccessor, rebuild } from '../../engine/native/bridge/quantize.mjs';
import { buildUsda, crc32, exportUsdz, packUsdz } from '../../engine/native/bridge/usdz.mjs';

const allow = { allowExtensions: [QUANT_EXT] };
const size = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT4: 16 };
const types = { 5120: Int8Array, 5121: Uint8Array, 5122: Int16Array, 5123: Uint16Array, 5125: Uint32Array, 5126: Float32Array };
const float = (type, data) => ({ type, componentType: 5126, data });
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const pad = n => (4 - n % 4) % 4;

function glb(json, bin) {
  function chunk(bytes, tag, fill) {
    const header = Buffer.alloc(8);
    header.writeUInt32LE(bytes.length + pad(bytes.length));
    header.write(tag, 4);
    return Buffer.concat([header, bytes, Buffer.alloc(pad(bytes.length), fill)]);
  }
  const header = Buffer.from([103, 108, 84, 70, 2, 0, 0, 0, 0, 0, 0, 0]);
  const parts = [header, chunk(Buffer.from(JSON.stringify(json)), 'JSON', 32)];
  if (bin.length) parts.push(chunk(bin, 'BIN\0', 0));
  header.writeUInt32LE(parts.reduce((n, b) => n + b.length, 0), 8);
  return Buffer.concat(parts);
}

function unpackGlb(buf) {
  assert.equal(buf.toString('ascii', 0, 4), 'glTF');
  assert.equal(buf.readUInt32LE(4), 2);
  assert.equal(buf.readUInt32LE(8), buf.length);
  const end = 20 + buf.readUInt32LE(12);
  assert.equal(buf.toString('ascii', 16, 20), 'JSON');
  const json = JSON.parse(buf.toString('utf8', 20, end));
  if (end === buf.length) return { json, bin: Buffer.alloc(0) };
  assert.equal(buf.toString('ascii', end + 4, end + 8), 'BIN\0');
  assert.equal(end + 8 + buf.readUInt32LE(end), buf.length);
  return { json, bin: buf.subarray(end + 8) };
}

function components({ json, bin }, id) {
  const a = json.accessors[id], view = json.bufferViews[a.bufferView];
  const methods = { 5120: 'getInt8', 5121: 'getUint8', 5122: 'getInt16', 5123: 'getUint16', 5125: 'getUint32', 5126: 'getFloat32' };
  const width = types[a.componentType].BYTES_PER_ELEMENT, n = size[a.type];
  const data = new DataView(bin.buffer, bin.byteOffset + (view.byteOffset ?? 0), view.byteLength);
  const stride = view.byteStride ?? n * width;
  return Array.from({ length: a.count * n }, (_, i) =>
    data[methods[a.componentType]]((a.byteOffset ?? 0) + Math.floor(i / n) * stride + (i % n) * width, true));
}

function scene({ meshes, nodes, skins, animations, images, extensionsUsed, materials }) {
  const parts = [], bufferViews = [], accessors = [];
  let offset = 0;
  function view(data, fields) {
    const gap = pad(offset);
    parts.push(Buffer.alloc(gap), data);
    const index = bufferViews.push({ buffer: 0, byteOffset: offset + gap, byteLength: data.length, ...fields }) - 1;
    offset += gap + data.length;
    return index;
  }
  function put(spec, target) {
    const { type, componentType } = spec, values = new types[componentType](spec.data);
    const n = size[type], count = values.length / n, width = n * values.BYTES_PER_ELEMENT;
    const stride = width + (target === 34962 ? pad(width) : 0);
    const data = Buffer.alloc(stride * count);
    const write = { 5120: 'writeInt8', 5121: 'writeUInt8', 5122: 'writeInt16LE', 5123: 'writeUInt16LE', 5125: 'writeUInt32LE', 5126: 'writeFloatLE' }[componentType];
    for (let i = 0; i < values.length; i++) data[write](values[i], Math.floor(i / n) * stride + i % n * values.BYTES_PER_ELEMENT);
    const bufferView = view(data, { ...(stride !== width && { byteStride: stride }), ...(target && { target }) });
    const accessor = { bufferView, componentType, count, type, ...(spec.normalized && { normalized: true }) };
    if (spec.minmax) {
      accessor.min = Array(n).fill(count ? Infinity : 0);
      accessor.max = Array(n).fill(count ? -Infinity : 0);
      values.forEach((v, i) => {
        accessor.min[i % n] = Math.min(accessor.min[i % n], v);
        accessor.max[i % n] = Math.max(accessor.max[i % n], v);
      });
    }
    return accessors.push(accessor) - 1;
  }
  const attributes = attrs => Object.fromEntries(Object.entries(attrs).map(([k, v]) =>
    [k, typeof v === 'number' ? v : put({ ...v, minmax: k === 'POSITION' }, 34962)]));
  const children = new Set(nodes.flatMap(n => n.children ?? []));
  const json = { asset: { version: '2.0' }, ...(extensionsUsed && { extensionsUsed }), scene: 0,
    scenes: [{ nodes: nodes.map((_, i) => i).filter(i => !children.has(i)) }], nodes,
    meshes: meshes.map(({ name, primitives }) => ({ ...(name !== undefined && { name }), primitives: primitives.map(p => {
      const out = { attributes: attributes(p.attributes) };
      if (p.indices !== undefined) out.indices = typeof p.indices === 'number' ? p.indices : put({ type: 'SCALAR', ...p.indices }, 34963);
      if (p.targets) out.targets = p.targets.map(attributes);
      if (p.mode !== undefined) out.mode = p.mode;
      return { ...out, material: 0 };
    }) })),
    materials: materials ?? [{ name: 'm', pbrMetallicRoughness: { baseColorFactor: [1, 1, 1, 1] } }] };
  if (skins) json.skins = skins.map(s => ({ joints: s.joints, inverseBindMatrices: put(float('MAT4', s.ibm)) }));
  if (animations) json.animations = animations.map(a => ({ name: a.name, channels: a.channels, samplers: a.samplers.map(s => ({
    input: put({ ...float('SCALAR', s.input), minmax: true }), output: put(float(s.type, s.output)), interpolation: 'LINEAR',
  })) }));
  if (images) {
    json.images = images.map(bytes => ({ bufferView: view(bytes), mimeType: 'image/png' }));
    json.textures = images.map((_, source) => ({ source }));
  }
  const bin = Buffer.concat([...parts, Buffer.alloc(pad(offset))]);
  return glb({ ...json, accessors, bufferViews, buffers: [{ byteLength: bin.length }] }, bin);
}

function boxPrim([x0, y0, z0], [x1, y1, z1], { indexType = 5123 } = {}) {
  const faces = [
    [x1,y0,z1, x1,y0,z0, x1,y1,z0, x1,y1,z1], [x0,y0,z0, x0,y0,z1, x0,y1,z1, x0,y1,z0],
    [x0,y1,z1, x1,y1,z1, x1,y1,z0, x0,y1,z0], [x0,y0,z0, x1,y0,z0, x1,y0,z1, x0,y0,z1],
    [x0,y0,z1, x1,y0,z1, x1,y1,z1, x0,y1,z1], [x1,y0,z0, x0,y0,z0, x0,y1,z0, x1,y1,z0],
  ];
  const normals = [[1,0,0], [-1,0,0], [0,1,0], [0,-1,0], [0,0,1], [0,0,-1]];
  return { attributes: { POSITION: float('VEC3', faces.flat()),
    NORMAL: float('VEC3', normals.flatMap(v => Array(4).fill(v).flat())),
    TEXCOORD_0: float('VEC2', faces.flatMap(() => [0,0, 1,0, 1,1, 0,1])) },
    indices: { componentType: indexType, data: faces.flatMap((_, f) => [0,1,2,0,2,3].map(i => 4*f + i)) } };
}
const B = options => boxPrim([-0.5, -0.5, -0.25], [1.5, 0.5, 0.25], options);
const box = (p = B(), node = { name: 'box', translation: [1, 2, 3], mesh: 0 }) =>
  scene({ meshes: [{ name: 'box', primitives: [p] }], nodes: [node] });

const signature = [137,80,78,71,13,10,26,10];
const imageBytes = Buffer.from([...signature, 1,2,3,4,5]);
function assembly() {
  const skinned = B(), morph = B(), wide = B();
  skinned.attributes.JOINTS_0 = { componentType: 5121, type: 'VEC4', data: Array(96).fill(0) };
  skinned.attributes.WEIGHTS_0 = float('VEC4', Array.from({ length: 96 }, (_, i) => +(i % 4 === 0)));
  morph.targets = [{ POSITION: float('VEC3', Array.from({ length: 72 }, (_, i) => i % 3 === 1 ? 0.1 : 0)) }];
  wide.attributes.TEXCOORD_0.data = wide.attributes.TEXCOORD_0.data.map(x => x * 2);
  return scene({ extensionsUsed: ['KHR_materials_emissive_strength'],
    meshes: [['shared', B()], ['skinned', skinned], ['morph', morph], ['collider', B()], ['unused', B()], ['wide', wide]]
      .map(([name, p]) => ({ name, primitives: [p] })),
    nodes: [{ name: 'a', mesh: 0 }, { name: 'b', translation: [3,0,0], mesh: 0 }, { name: 'body', mesh: 1, skin: 0 },
      { name: 'joint' }, { name: 'kelp', mesh: 2 }, { name: 'UCX_a_01', mesh: 3 }, { name: 'wide', children: [7], mesh: 5 }, { name: 'child' }],
    skins: [{ joints: [3], ibm: [1,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,0,1] }],
    animations: [{ name: 'Move', channels: [{ sampler: 0, target: { node: 6, path: 'translation' } }],
      samplers: [{ input: [0,1,2], type: 'VEC3', output: [0,0,0, 0,1,0, 0,0,0] }] }],
    images: [imageBytes], materials: [{ name: 'm', pbrMetallicRoughness: { baseColorFactor: [1,1,1,1] }, emissiveFactor: [1,1,1],
      extensions: { KHR_materials_emissive_strength: { emissiveStrength: 2 } } }] });
}

function stableQuantize(bytes) {
  const saved = Buffer.from(bytes), result = quantizeGlb(bytes);
  assert.deepEqual(bytes, saved);
  assert.deepEqual(quantizeGlb(bytes), result);
  assert.deepEqual(bytes, saved);
  return result;
}

function restoredPositions(file, id, node) {
  return components(file, id).map((x, i) => node.translation[i % 3] + x * node.scale[i % 3]);
}
function maxDistance(a, b) {
  assert.equal(a.length, b.length);
  let max = 0;
  for (let i = 0; i < a.length; i += 3) max = Math.max(max, Math.hypot(a[i]-b[i], a[i+1]-b[i+1], a[i+2]-b[i+2]));
  return max;
}

// 同时比对面索引和重合顶点分组，避免坐标舍入改变接缝拓扑。
function weldGroups(points) {
  const first = new Map(), groups = [];
  for (let i = 0; i < points.length; i += 3) {
    const key = points.slice(i, i + 3).join(',');
    if (!first.has(key)) first.set(key, i / 3);
    groups.push(first.get(key));
  }
  return groups;
}
function minQuality(points, indices) {
  let min = Infinity;
  for (let i = 0; i < indices.length; i += 3) {
    const [a, b, c] = indices.slice(i, i + 3).map(j => points.slice(3*j, 3*j+3));
    const u = b.map((x, k) => x-a[k]), v = c.map((x, k) => x-a[k]);
    const twiceArea = Math.hypot(u[1]*v[2]-u[2]*v[1], u[2]*v[0]-u[0]*v[2], u[0]*v[1]-u[1]*v[0]);
    const sumSq = u.reduce((s, x, k) => s + x*x + v[k]**2 + (x-v[k])**2, 0);
    min = Math.min(min, 2 * Math.sqrt(3) * twiceArea / sumSq);
  }
  return min;
}

test('盒子按统一缩放还原，量化前后面索引、法线方向与贴图坐标一致', () => {
  const input = box(), { glb: output, report } = stableQuantize(input);
  assert.deepEqual(report, { meshes: 1, locked: [], vertexBytesBefore: 768, vertexBytesAfter: 384, ratio: 2,
    maxPositionError: 0.000017060365440074817, bytesBefore: 1796, bytesAfter: 1704 });
  const source = unpackGlb(input), packed = unpackGlb(output), { json } = packed, s = 1/32767;
  assert.deepEqual(json.nodes, [{ name: 'box', translation: [1,2,3], children: [1] },
    { name: 'box', mesh: 0, translation: [0.5,0,0], scale: [s,s,s] }]);
  assert.deepEqual(json.accessors, [
    { bufferView: 0, componentType: 5123, count: 36, type: 'SCALAR' },
    { bufferView: 1, componentType: 5122, count: 24, type: 'VEC3', min: [-32767,-16383,-8192], max: [32767,16384,8192] },
    { bufferView: 2, componentType: 5120, normalized: true, count: 24, type: 'VEC3' },
    { bufferView: 3, componentType: 5123, normalized: true, count: 24, type: 'VEC2' },
  ]);
  assert.deepEqual(json.bufferViews, [
    { buffer: 0, byteOffset: 0, byteLength: 72, target: 34963 },
    { buffer: 0, byteOffset: 72, byteLength: 192, byteStride: 8, target: 34962 },
    { buffer: 0, byteOffset: 264, byteLength: 96, byteStride: 4, target: 34962 },
    { buffer: 0, byteOffset: 360, byteLength: 96, target: 34962 },
  ]);
  assert.deepEqual(json.buffers, [{ byteLength: 456 }]);
  assert.deepEqual(json.extensionsUsed, [QUANT_EXT]);
  assert.deepEqual(json.extensionsRequired, [QUANT_EXT]);
  const p = source.json.meshes[0].primitives[0], q = json.meshes[0].primitives[0];
  const before = components(source, p.attributes.POSITION), after = restoredPositions(packed, q.attributes.POSITION, json.nodes[1]);
  const error = maxDistance(before, after);
  assert.ok(error < 2e-3 && Math.abs(error-report.maxPositionError) < 1e-12);
  const normal = components(source, p.attributes.NORMAL), restored = components(packed, q.attributes.NORMAL).map(x => Math.max(x/127, -1));
  for (let i = 0; i < normal.length; i += 3) {
    const v = normal.slice(i,i+3), w = restored.slice(i,i+3);
    const cosine = v.reduce((sum,x,k) => sum+x*w[k], 0) / (Math.hypot(...v)*Math.hypot(...w));
    assert.ok(cosine > Math.cos(Math.PI/180));
  }
  const uv = components(source, p.attributes.TEXCOORD_0);
  assert.ok(components(packed, q.attributes.TEXCOORD_0).every((x,i) => Math.abs(x/65535-uv[i]) <= 1/131070));
  const indices = components(source, p.indices);
  assert.deepEqual(components(packed, q.indices), indices);
  assert.deepEqual(weldGroups(after), weldGroups(before));
  const quality = minQuality(before, indices), packedQuality = minQuality(after, indices);
  assert.ok(Math.abs(quality - 0.4075413664867946) < 1e-12);
  assert.ok(Math.abs(packedQuality - 0.4075523407383478) < 1e-12);
  assert.ok(Math.abs(quality-packedQuality) < 1e-4);
  assert.equal(validateGLBBuffer(output, allow).sceneTriangles, 12);
  assert.throws(() => validateGLBBuffer(output), /必需扩展 KHR_mesh_quantization/);
});

test('索引只在避开图元重启保留值时缩窄', () => {
  const p = B({ indexType: 5125 }), fixture = () => box(p, { name: 'box', mesh: 0 });
  const result = quantizeGlb(fixture());
  assert.equal(result.report.bytesBefore, 1844);
  assert.equal(result.report.bytesAfter, 1684);
  assert.deepEqual(unpackGlb(result.glb).json.accessors.at(-1), { bufferView: 3, componentType: 5123, count: 36, type: 'SCALAR' });
  p.indices.data[0] = 65535;
  const kept = quantizeGlb(fixture()), { json } = unpackGlb(kept.glb);
  assert.equal(kept.report.bytesAfter, 1756);
  assert.deepEqual(json.accessors[json.meshes[0].primitives[0].indices], { bufferView: 0, componentType: 5125, count: 36, type: 'SCALAR' });
  p.indices.data[0] = 65534;
  p.attributes.TEXCOORD_0.data[0] = -1e-7;
  const edge = unpackGlb(quantizeGlb(fixture()).glb), prim = edge.json.meshes[0].primitives[0];
  assert.equal(edge.json.accessors[prim.indices].componentType, 5123);
  assert.equal(components(edge, prim.indices)[0], 65534);
  assert.equal(edge.json.accessors[prim.attributes.TEXCOORD_0].componentType, 5126);
  assert.equal(components(edge, prim.attributes.TEXCOORD_0)[0], Math.fround(-1e-7));
});

test('组装件保留蒙皮、变形、碰撞体、未使用网格、动画与内嵌图片', () => {
  const input = assembly(), { glb: output, report } = stableQuantize(input);
  const source = unpackGlb(input), { json, bin } = unpackGlb(output);
  assert.equal(report.meshes, 2);
  assert.deepEqual(report.locked, [{ mesh: 1, name: 'skinned', reason: 'skin' }, { mesh: 2, name: 'morph', reason: 'morph' },
    { mesh: 3, name: 'collider', reason: 'collider' }, { mesh: 4, name: 'unused', reason: 'unused' }]);
  assert.deepEqual([report.vertexBytesBefore, report.vertexBytesAfter, report.bytesBefore, report.bytesAfter], [1344,672,11776,11684]);
  const { nodes } = json;
  assert.equal(nodes.length, 11);
  assert.deepEqual([nodes[0], nodes[1], nodes[6]], [{ name: 'a', children: [8] }, { name: 'b', translation: [3,0,0], children: [9] },
    { name: 'wide', children: [7,10] }]);
  for (const i of [2,3,4,5,7]) assert.deepEqual(nodes[i], source.json.nodes[i]);
  assert.deepEqual(nodes.slice(8), [['a',0], ['b',0], ['wide',5]].map(([name, mesh]) =>
    ({ name, mesh, translation: [0.5,0,0], scale: Array(3).fill(1/32767) })));
  assert.deepEqual([json.accessors.length, json.bufferViews.length], [30,31]);
  assert.deepEqual(json.meshes.map(m => m.primitives[0].attributes), [
    { POSITION:25, NORMAL:26, TEXCOORD_0:27 }, { POSITION:1, NORMAL:2, TEXCOORD_0:3, JOINTS_0:4, WEIGHTS_0:5 },
    { POSITION:7, NORMAL:8, TEXCOORD_0:9 }, { POSITION:12, NORMAL:13, TEXCOORD_0:14 },
    { POSITION:16, NORMAL:17, TEXCOORD_0:18 }, { POSITION:28, NORMAL:29, TEXCOORD_0:20 },
  ]);
  for (const { mesh } of report.locked) {
    const a = source.json.meshes[mesh].primitives[0], b = json.meshes[mesh].primitives[0];
    for (const key of Object.keys(a.attributes)) {
      assert.deepEqual(readAccessor(json, bin, b.attributes[key]), readAccessor(source.json, source.bin, a.attributes[key]));
    }
  }
  const sameValues = (a, b) => assert.deepEqual(components(source, a), components({ json, bin }, b));
  sameValues(source.json.meshes[2].primitives[0].targets[0].POSITION, json.meshes[2].primitives[0].targets[0].POSITION);
  sameValues(source.json.skins[0].inverseBindMatrices, json.skins[0].inverseBindMatrices);
  for (const key of ['input','output']) sameValues(source.json.animations[0].samplers[0][key], json.animations[0].samplers[0][key]);
  const image = json.bufferViews[json.images[0].bufferView];
  assert.deepEqual(bin.subarray(image.byteOffset, image.byteOffset + image.byteLength), imageBytes);
  assert.deepEqual(json.materials, source.json.materials);
  assert.deepEqual(json.extensionsUsed, [...source.json.extensionsUsed, QUANT_EXT]);
  const validated = validateGLBBuffer(output, { ...allow, animated: true, clip: 'Move', nodes: ['wide'], loop: true });
  assert.deepEqual([validated.sceneTriangles, validated.nodes, validated.skinnedMeshes, validated.morphMeshes], [72,11,1,1]);
});

test('仅有蒙皮网格时直接返回输入的独立副本', () => {
  const { json, bin } = unpackGlb(box());
  json.nodes[0].skin = 0;
  json.skins = [{ joints: [0] }];
  const input = glb(json, bin), result = quantizeGlb(input);
  assert.deepEqual(result.report, { meshes: 0, locked: [{ mesh: 0, name: 'box', reason: 'skin' }],
    vertexBytesBefore: 0, vertexBytesAfter: 0, ratio: 1, maxPositionError: 0, bytesBefore: 1828, bytesAfter: 1828 });
  assert.deepEqual(result.glb, input);
  result.glb[0] = 0;
  assert.equal(input[0], 103);
});

test('拒绝损坏的分块、未知扩展、外部缓冲与稀疏访问器', () => {
  const bytes = box(), { json, bin } = unpackGlb(bytes);
  assert.throws(() => quantizeGlb('nope'), TypeError);
  for (const b of [Buffer.from('nope'), Buffer.alloc(0)]) assert.throws(() => quantizeGlb(b), /不是合法的 glTF 2 二进制文件/);
  assert.throws(() => quantizeGlb(quantizeGlb(bytes).glb), /输入已带必需扩展 KHR_mesh_quantization/);
  assert.throws(() => quantizeGlb(glb({ ...json, extensionsUsed: ['EXT_meshopt_compression'] }, bin)), /不认识的扩展 EXT_meshopt_compression/);
  assert.throws(() => quantizeGlb(glb({ ...json, buffers: [...json.buffers, { uri: 'x' }] }, bin)), /只支持一个内嵌 buffer/);
  assert.throws(() => checkInput({ buffers: [{ uri: '' }] }), /只支持一个内嵌 buffer/);
  json.accessors[0].sparse = {};
  assert.throws(() => quantizeGlb(glb(json, bin)), /不支持 sparse 访问器/);
  for (const [offset, value, message] of [[4,1,/不是合法/], [8,0,/不是合法/], [12,bytes.length,/第一块不是 JSON/],
    [16,0,/第一块不是 JSON/], [20+bytes.readUInt32LE(12),0,/第二块不是 BIN/]]) {
    const bad = Buffer.from(bytes);
    bad.writeUInt32LE(value, offset);
    assert.throws(() => parseGlb(bad), message);
  }
  const partial = Buffer.concat([glb({}, Buffer.alloc(0)), Buffer.alloc(5)]);
  partial.writeUInt32LE(partial.length, 8);
  assert.throws(() => parseGlb(partial), /分块头越界/);
});

test('共享位置按网格独立量化，方向、坐标和索引按访问器复用', () => {
  const p = B({ indexType: 5125 });
  p.attributes.TANGENT = float('VEC4', Array.from({ length: 24 }, (_, i) => [-2,0.5,2,i%2 ? -1 : 0]).flat());
  p.attributes._ORIGINAL = 0;
  const shared = { attributes: { ...Object.fromEntries(Object.keys(p.attributes).slice(0,4).map((k,i) => [k,i])), _ORIGINAL: 0 }, indices: 4 };
  const shifted = boxPrim([8,0,0], [9,1,1]);
  const source = scene({ meshes: [{ primitives: [p, shared] }, { primitives: [shared, shifted] }],
    nodes: [{ mesh: 0 }, { mesh: 1 }] });
  const result = quantizeGlb(source), file = unpackGlb(result.glb), [m,n] = file.json.meshes;
  const a = m.primitives[0], b = n.primitives[0];
  assert.deepEqual(m.primitives[1], a);
  assert.notEqual(a.attributes.POSITION, b.attributes.POSITION);
  for (const key of ['TANGENT','NORMAL','TEXCOORD_0','_ORIGINAL']) assert.equal(a.attributes[key], b.attributes[key]);
  assert.equal(a.indices, b.indices);
  assert.equal(file.json.accessors[a.attributes._ORIGINAL].componentType, 5126);
  assert.deepEqual(components(file, a.attributes.TANGENT).slice(0,8), [-88,22,88,127,-88,22,88,-127]);
  assert.deepEqual(file.json.nodes.slice(2).map(node => node.translation), [[0.5,0,0],[4.25,0.25,0.375]]);
  assert.equal(result.report.vertexBytesBefore, 768*2 + 24*(16+12));
  const input = unpackGlb(source);
  for (const node of file.json.nodes.slice(2)) {
    const src = input.json.meshes[node.mesh].primitives[0], out = file.json.meshes[node.mesh].primitives[0];
    assert.ok(maxDistance(components(input, src.attributes.POSITION), restoredPositions(file, out.attributes.POSITION, node)) < 2e-3);
  }
});

test('常量位置与空访问器保持有限变换，线段和整数位置记录锁定原因', () => {
  const pos = data => ({ primitives: [{ attributes: { POSITION: float('VEC3', data) } }] });
  const line = pos([1,1,1]);
  line.primitives[0].mode = 1;
  const integer = { primitives: [{ attributes: { POSITION: { type: 'VEC3', componentType: 5122, data: [0,0,0] } } }] };
  const result = quantizeGlb(scene({ meshes: [pos([3,4,5]), pos([]), line, integer], nodes: [0,1,2,3].map(mesh => ({ mesh })) }));
  assert.deepEqual(result.report.locked, [{ mesh: 2, name: null, reason: 'mode' }, { mesh: 3, name: null, reason: 'position' }]);
  const { json } = unpackGlb(result.glb);
  assert.deepEqual(json.nodes.slice(4), [{ mesh: 0, translation: [3,4,5], scale: [1,1,1] }, { mesh: 1, translation: [0,0,0], scale: [1,1,1] }]);
  const a = json.accessors[json.meshes[1].primitives[0].attributes.POSITION];
  assert.deepEqual([a.min, a.max], [[0,0,0],[0,0,0]]);
});

test('辅助接口处理字节切片、行内偏移、无视图访问器与未引用视图', () => {
  const json = { asset: { version: '2.0' }, accessors: [{ componentType: 5120, normalized: true, count: 2, type: 'VEC2', bufferView: 0, byteOffset: 1 },
    { componentType: 5126, count: 1, type: 'MAT4' }], bufferViews: [{ buffer: 0, byteOffset: 1, byteLength: 8, byteStride: 4 }] };
  const bin = Uint8Array.from([99, 0,128,127,0, 0,255,1,0]);
  const expected = glb(json, bin), padded = Uint8Array.from([77,...expected,88]);
  const { bin: view } = parseGlb(padded.subarray(1,-1));
  assert.equal(view.buffer, padded.buffer);
  assert.deepEqual(packGlb(json, bin), expected);
  assert.deepEqual(readAccessor(json, bin, 0), Float64Array.of(-128,127,-1,1));
  assert.deepEqual(readAccessor(json, bin, 1), new Float64Array(16));
  const empty = rebuild(json, bin, []);
  assert.deepEqual(empty.json, { asset: { version: '2.0' }, accessors: [], bufferViews: [] });
  assert.equal(empty.bin.length, 0);
  assert.deepEqual(parseGlb(packGlb(json, empty.bin)), { json, bin: Buffer.alloc(0) });
});

const example = fileURLToPath(new URL('../../examples/raea/', import.meta.url));
const validateEntry = fileURLToPath(new URL('../../engine/native/bridge/validate.mjs', import.meta.url));

async function checkCli(dir, output) {
  const path = join(dir, 'quantized.glb');
  await writeFile(path, output);
  for (const [args, status] of [[[],4], [['--expect', JSON.stringify(allow)],0]]) {
    const run = spawnSync(process.execPath, [validateEntry, path, ...args], { timeout: 30000, encoding: 'utf8' });
    assert.ifError(run.error);
    assert.equal(run.status, status, run.stderr);
  }
}

test('验证命令默认拒收量化盒子，显式放行后通过', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'quantize-cli-'));
  try { await checkCli(dir, quantizeGlb(box()).glb); }
  finally { await rm(dir, { recursive: true, force: true }); }
});

test('重导出渡船与鲲，核对位置、蒙皮和命令行扩展放行', {
  skip: !browserOk && '没有可用的无头浏览器（npm run setup）', timeout: 300000,
}, async t => {
  const { exportModels } = await import('../../engine/native/bridge/export.mjs');
  const film = JSON.parse(await readFile(join(example, 'film.json'), 'utf8'));
  const models = film.native.models.filter(m => ['ferry.glb','kun.glb'].includes(m.to)).map(m => ({ ...m, preview: undefined }));
  const dir = await mkdtemp(join(tmpdir(), 'quantize-'));
  try {
    await exportModels(models, { baseDir: example, outDir: dir, log: () => {}, timeoutMs: 240000 });
    for (const name of ['ferry.glb','kun.glb']) {
      const bytes = await readFile(join(dir, name));
      const { glb: output, report } = quantizeGlb(bytes);
      t.diagnostic(name + ' ' + JSON.stringify(report));
      const old = unpackGlb(bytes), file = unpackGlb(output), validated = validateGLBBuffer(output, allow);
      if (name === 'ferry.glb') {
        assert.equal(report.meshes, 28);
        assert.deepEqual(report.locked, []);
        assert.deepEqual([report.vertexBytesBefore, report.vertexBytesAfter], [39072,19536]);
        assert.ok(report.ratio >= 2 && report.maxPositionError < 2e-3);
        for (const node of file.json.nodes.slice(old.json.nodes.length)) {
          const mesh = file.json.meshes[node.mesh], src = old.json.meshes[node.mesh];
          for (const [i, p] of mesh.primitives.entries()) {
            assert.ok(maxDistance(restoredPositions(file, p.attributes.POSITION, node), components(old, src.primitives[i].attributes.POSITION)) < 2e-3);
          }
        }
        assert.deepEqual([validated.sceneTriangles, validated.vertices, validated.nodes], [1000,1452,58]);
        await checkCli(dir, output);
      } else {
        const before = validateGLBBuffer(bytes);
        assert.ok(report.meshes >= 1);
        assert.equal(report.locked.length, before.skinnedMeshes);
        for (const { mesh, reason } of report.locked) {
          assert.equal(reason, 'skin');
          for (const [i, p] of old.json.meshes[mesh].primitives.entries()) {
            const q = file.json.meshes[mesh].primitives[i];
            assert.deepEqual(readAccessor(file.json, file.bin, q.attributes.POSITION), readAccessor(old.json, old.bin, p.attributes.POSITION));
          }
        }
        for (const k of ['sceneTriangles','skinnedMeshes','morphMeshes']) assert.equal(validated[k], before[k]);
      }
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

const quad = () => ({ verts: Float64Array.of(0,0,0, 1,0,0, 1,0,-1, 0,0,-1), tris: Uint32Array.of(0,1,2,0,2,3),
  uvs: Float32Array.of(0,0, 1,0, 1,1, 0,1) });
const fakePng = n => Uint8Array.from([...signature, ...Array.from({ length: n }, (_, i) => i*7 & 255)]);
function bitCrc(bytes) {
  let r = 0xffffffff;
  for (const x of bytes) {
    r ^= x;
    for (let k = 0; k < 8; k++) r = r & 1 ? (r >>> 1) ^ 0xedb88320 : r >>> 1;
  }
  return (r ^ 0xffffffff) >>> 0;
}

function unzip(buf) {
  const end = buf.length - 22, u16 = i => buf.readUInt16LE(i), u32 = i => buf.readUInt32LE(i);
  assert.deepEqual([u32(end), u32(end+4), u16(end+20)], [0x06054b50,0,0]);
  const count = u16(end+10), directory = u32(end+16);
  assert.equal(u16(end+8), count);
  assert.equal(directory + u32(end+12), end);
  const files = [];
  let d = directory, nextLocal = 0;
  for (let i = 0; i < count; i++) {
    assert.equal(u32(d), 0x02014b50);
    assert.deepEqual([4,6,8,10,12,14].map(k => u16(d+k)), [20,20,0,0,0,0x0021]);
    assert.deepEqual([30,32,34,36].map(k => u16(d+k)), [0,0,0,0]);
    assert.equal(u32(d+38), 0);
    const len = u16(d+28), name = buf.toString('ascii', d+46, d+46+len), local = u32(d+42);
    assert.equal(local, nextLocal);
    assert.equal(u32(local), 0x04034b50);
    assert.deepEqual([4,6,8,10,12].map(k => u16(local+k)), [20,0,0,0,0x0021]);
    const size = u32(d+24), crc = u32(d+16);
    assert.deepEqual([u32(d+20), u32(local+18), u32(local+22)], [size,size,size]);
    assert.equal(u32(local+14), crc);
    assert.equal(u16(local+26), len);
    const h = local+30+len, extra = u16(local+28), start = h+extra;
    assert.equal(buf.toString('ascii', local+30, h), name);
    assert.equal(start % 64, 0);
    assert.ok(extra === 0 || extra >= 4);
    if (extra) {
      assert.equal(u16(h), 0x1986);
      assert.equal(u16(h+2), extra-4);
      assert.ok(buf.subarray(h+4, start).every(byte => byte === 0));
    }
    const data = buf.subarray(start, start+size);
    assert.equal(bitCrc(data), crc);
    files.push({ name, local, start, size, extra, data });
    nextLocal = start+size;
    d += 46+len;
  }
  assert.equal(nextLocal, directory);
  assert.equal(d, end);
  return files;
}

test('CRC 标准向量、最小包摘要和 199 组可变长度文件的对齐', () => {
  assert.equal(crc32(Buffer.from('123456789')), 0xcbf43926);
  const tiny = packUsdz([{ name: 'a.usda', data: Buffer.from('#usda 1.0\n') }]);
  assert.equal(tiny.length, 148);
  assert.equal(sha(tiny), '5550dfc6b28fba0bd0da45835adbfeaa10a7b76b82aac71419940fe16a03d863');
  assert.equal(unzip(tiny)[0].extra, 28);
  for (let n = 1; n < 200; n++) {
    const files = unzip(packUsdz([{ name: 'a.usda', data: Buffer.alloc(n) },
      { name: 'b/' + 'x'.repeat(n%37+1) + '.png', data: Buffer.alloc(3) }]));
    assert.equal(files.length, 2);
  }
});

test('网格与三张贴图打包后逐项校验，输入数组保持原值', () => {
  const mesh = quad(), normals = Float32Array.from(Array(4).fill([0,1,0]).flat());
  const textures = { albedo: fakePng(5), normal: fakePng(100), orm: fakePng(37) }, input = { mesh, normals, textures };
  const saved = structuredClone(input), out = exportUsdz(input);
  assert.deepEqual(input, saved);
  assert.deepEqual(exportUsdz(input), out);
  assert.deepEqual(input, saved);
  assert.equal(out.length, 4059);
  assert.equal(sha(out), '6d18e7c5898c9d7ad3861438500e37e8e51ae5142ae8232dc3fdd91fc3fcb0be');
  const files = unzip(out);
  assert.deepEqual(files.map(f => f.name), ['asset.usda','textures/normal.png','textures/orm.png','textures/albedo.png']);
  for (const [field, values] of [['local',[0,3382,3564,3693]], ['start',[64,3456,3648,3776]], ['size',[3318,108,45,13]], ['extra',[24,25,38,34]]]) {
    assert.deepEqual(files.map(f => f[field]), values);
  }
  assert.equal(sha(files[0].data), '8cd0d916c72024ef31b72b967aaa8a6505fffb459172d2b8f424eb394a413593');
  assert.equal(files[0].data.toString(), buildUsda(mesh, { normals, textures: ['orm','albedo','normal'] }));
  ['normal','orm','albedo'].forEach((key, i) => assert.deepEqual(files[i+1].data, Buffer.from(textures[key])));
});

test('常量材质保留小数与科学记数法，范围只使用面引用的点', () => {
  const mesh = { verts: [-0,0.1,1e-7, 2,0,0, 0,3,0], tris: [0,1,2] };
  const usd = buildUsda(mesh, { name: 'Rock', material: { color: [0.5,0.25,1], roughness: 0.3, metalness: 1 } });
  assert.equal(Buffer.byteLength(usd), 1015);
  assert.equal(sha(usd), '0916804c6465971445b4d7c82d18382328d27f76e68815d2db63a026ba2b3237');
  for (const line of ['float3[] extent = [(0, 0, 0), (2, 3, 1e-7)]', 'point3f[] points = [(0, 0.1, 1e-7), (2, 0, 0), (0, 3, 0)]',
    'color3f inputs:diffuseColor = (0.5, 0.25, 1)', 'float inputs:metallic = 1', 'float inputs:roughness = 0.3']) assert.ok(usd.includes(line));
  assert.doesNotMatch(usd, /normals|primvars:st|Reader|UsdUVTexture/);
  mesh.verts.push(-10,10,10);
  const withUnused = buildUsda(mesh);
  assert.ok(withUnused.includes('float3[] extent = [(0, 0, 0), (2, 3, 1e-7)]'));
  assert.ok(withUnused.includes('(0, 3, 0), (-10, 10, 10)]'));
});

test('拒绝非法包名、网格、材质名、贴图种类和损坏的 PNG 签名', () => {
  const mesh = quad(), entry = name => ({ name, data: Buffer.alloc(0) });
  assert.throws(() => packUsdz([]), RangeError);
  assert.throws(() => packUsdz(Array(65536)), RangeError);
  // 复用同一段数据，验证四 GiB 边界时只占一份载荷的内存。
  const block = Buffer.alloc(4 * 1024 ** 2);
  const tooLarge = Array.from({ length: 1024 }, (_, i) => ({ name: i + '.usd', data: block }));
  assert.throws(() => packUsdz(tooLarge), /32 位上限/);
  for (const name of ['../x.usda', 'a//b.usda', './a.usda', 'a b.usda', 'x'.repeat(251)+'.usda', 'x.png']) {
    assert.throws(() => packUsdz([entry(name)]), RangeError);
  }
  assert.throws(() => packUsdz([entry('a.usda'), entry('a.usda')]), RangeError);
  assert.throws(() => packUsdz([{ name: 'a.usda', data: [] }]), TypeError);
  assert.throws(() => crc32([]), TypeError);
  for (const partial of [{ tris: [0,1,4] }, { tris: [0,0.5,1] }, { verts: [NaN,0,0] }, { uvs: [0,0] }]) {
    assert.throws(() => buildUsda({ ...mesh, ...partial }), RangeError);
  }
  for (const options of [{ normals: [0,1,0] }, { name: '1x' }, { textures: ['emissive'] }]) {
    assert.throws(() => buildUsda(mesh, options), RangeError);
  }
  assert.throws(() => buildUsda({ verts: mesh.verts, tris: mesh.tris }, { textures: ['normal'] }), RangeError);
  assert.throws(() => exportUsdz({ mesh, textures: { emissive: fakePng(0) } }), RangeError);
  assert.throws(() => exportUsdz({ mesh, textures: { orm: Buffer.alloc(8) } }), RangeError);
  assert.throws(() => exportUsdz({ mesh, textures: { normal: signature } }), TypeError);
});

test('网格名以 UCX_ 开头时按碰撞体锁定', () => {
  const input = scene({ meshes: [{ name: 'UCX_Box', primitives: [B()] }], nodes: [{ name: 'Body', mesh: 0 }] });
  const { glb: output, report } = quantizeGlb(input);
  assert.deepEqual(report.locked, [{ mesh: 0, name: 'UCX_Box', reason: 'collider' }]);
  assert.deepEqual(output, input);
});

test('非单位法线和切线先归一化再量化，零向量保持为零', () => {
  const p = B();
  p.attributes.NORMAL.data = Array.from({ length: 24 }, (_, i) => [[2,1,0], [0,0,0]][i] ?? [0,0,0.5]).flat();
  p.attributes.TANGENT = float('VEC4', Array(24).fill([0,3,4,-1]).flat());
  const packed = unpackGlb(quantizeGlb(box(p)).glb), q = packed.json.meshes[0].primitives[0];
  assert.deepEqual(Array.from(components(packed, q.attributes.NORMAL).slice(0, 9)), [114,57,0, 0,0,0, 0,0,127]);
  assert.deepEqual(Array.from(components(packed, q.attributes.TANGENT).slice(0, 4)), [0,76,102,-127]);
});
