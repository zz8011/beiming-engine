// B 路线 GLB 结构检查（engine/native/bridge/validate.mjs，审查 R09）：用手搓的小 GLB 覆盖——
// 不带法线的模型能过（不再 TypeError）；UV 访问器越出自己的 bufferView、逆绑定矩阵含 NaN、缺 POSITION、文件被截断都给出可读原因；
// 命令行：文件不存在 exit 2，结构不合格 exit 4。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { validateGLBBuffer } from '../../engine/native/bridge/validate.mjs';
import { topologyMetrics, countPiercingPairs } from '../../engine/native/bridge/topology.mjs';

const ENTRY = fileURLToPath(new URL('../../engine/native/bridge/validate.mjs', import.meta.url));

function glb(json, bin) {
  const pad = (b, c) => Buffer.concat([b, Buffer.alloc((4 - (b.length % 4)) % 4, c)]);
  const j = pad(Buffer.from(JSON.stringify(json)), 0x20), b = pad(bin, 0);
  const header = Buffer.alloc(12);
  header.writeUInt32LE(0x46546c67, 0); header.writeUInt32LE(2, 4); header.writeUInt32LE(12 + 8 + j.length + 8 + b.length, 8);
  const chunk = (buf, type) => { const h = Buffer.alloc(8); h.writeUInt32LE(buf.length, 0); h.writeUInt32LE(type, 4); return Buffer.concat([h, buf]); };
  return Buffer.concat([header, chunk(j, 0x4e4f534a), chunk(b, 0x004e4942)]);
}
const floats = a => Buffer.from(new Float32Array(a).buffer);

// 一个三角形：POSITION + TEXCOORD_0，没有 NORMAL；可选再挂一个蒙皮的逆绑定矩阵
function triangle({ uvCount = 3, ibm = null, dropPosition = false } = {}) {
  const pos = floats([0, 0, 0, 1, 0, 0, 0, 1, 0]), uv = floats([0, 0, 1, 0, 0, 1]);
  const parts = [pos, uv], views = [{ buffer: 0, byteOffset: 0, byteLength: 36 }, { buffer: 0, byteOffset: 36, byteLength: 24 }];
  const accessors = [
    { bufferView: 0, componentType: 5126, count: 3, type: 'VEC3', min: [0, 0, 0], max: [1, 1, 0] },
    { bufferView: 1, componentType: 5126, count: uvCount, type: 'VEC2' },
  ];
  const json = { asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [0] }], nodes: [{ name: 'tri', mesh: 0 }],
    meshes: [{ primitives: [{ attributes: dropPosition ? { TEXCOORD_0: 1 } : { POSITION: 0, TEXCOORD_0: 1 }, material: 0 }] }],
    materials: [{ name: 'm', pbrMetallicRoughness: { baseColorFactor: [1, 1, 1, 1] } }], accessors, bufferViews: views };
  if (ibm) {
    parts.push(floats(ibm));
    views.push({ buffer: 0, byteOffset: 60, byteLength: 64 });
    accessors.push({ bufferView: 2, componentType: 5126, count: 1, type: 'MAT4' });
    json.nodes.push({ name: 'joint' });
    json.skins = [{ joints: [1], inverseBindMatrices: 2 }];
  }
  const bin = Buffer.concat(parts);
  json.buffers = [{ byteLength: bin.length }];
  return glb(json, bin);
}
const I4 = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

test('量化 POSITION 的必需扩展须逐项放行，归一化短整数仍可读取三个顶点和一个三角面', () => {
  const ext = 'KHR_mesh_quantization', allow = { allowExtensions: [ext] };
  // 每个 VEC3 后补一个短整数，使下一顶点按 glTF 要求四字节对齐。
  const bin = Buffer.from(new Int16Array([-32768, 0, 0, 0, 32767, 0, 0, 0, 0, 32767, 0, 0]).buffer);
  const json = {
    asset: { version: '2.0' }, extensionsUsed: [ext], extensionsRequired: [ext],
    scene: 0, scenes: [{ nodes: [0] }], nodes: [{ mesh: 0 }], meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
    accessors: [{ bufferView: 0, componentType: 5122, normalized: true, count: 3, type: 'VEC3', min: [-32768, 0, 0], max: [32767, 32767, 0] }],
    bufferViews: [{ buffer: 0, byteLength: bin.length, byteStride: 8 }], buffers: [{ byteLength: bin.length }],
  };
  const file = glb(json, bin);
  assert.throws(() => validateGLBBuffer(file), { message: `用了必需扩展 ${ext}（原生端不保证支持压缩 / 厂商扩展）` });
  const { sceneTriangles, vertices } = validateGLBBuffer(file, allow);
  assert.equal(sceneTriangles, 1);
  assert.equal(vertices, 3);
  json.extensionsRequired.push('EXT_other');
  json.extensionsUsed.push('EXT_other');
  assert.throws(() => validateGLBBuffer(glb(json, bin), allow), /用了必需扩展 EXT_other/);
});

test('不带 NORMAL 的模型能通过（R09：不再在 get(undefined) 上 TypeError）', () => {
  const s = validateGLBBuffer(triangle());
  assert.equal(s.sceneTriangles, 1);
  assert.equal(s.accessorsChecked, 2);
});

test('UV 访问器越出自己的 bufferView（哪怕没越出整个 BIN 块）要报出来', () => {
  assert.throws(() => validateGLBBuffer(triangle({ uvCount: 4 })), /访问器 1 越出自己的 bufferView/);
});

test('逆绑定矩阵含 NaN 要报出来（所有访问器都读，含 MAT4）', () => {
  assert.doesNotThrow(() => validateGLBBuffer(triangle({ ibm: I4 })));
  const bad = [...I4]; bad[5] = NaN;
  assert.throws(() => validateGLBBuffer(triangle({ ibm: bad })), /不是有限数/);
});

test('缺 POSITION、文件被截断、动画期望不符：给出可读原因', () => {
  assert.throws(() => validateGLBBuffer(triangle({ dropPosition: true })), /缺 POSITION/);
  const t = triangle();
  assert.throws(() => validateGLBBuffer(t.subarray(0, t.length - 8)), /文件被截断|长度/);
  assert.throws(() => validateGLBBuffer(triangle(), { animated: true }), /恰好一段动画/);
  assert.throws(() => validateGLBBuffer(triangle(), { maxBytes: 100 }), /超过上限/);
});

test('命令行：不存在的文件 exit 2；不合格 exit 4；合格 exit 0 且 --json 只出一个对象', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bne-glb-'));
  try {
    const ok = join(dir, 'ok.glb'), bad = join(dir, 'bad.glb');
    writeFileSync(ok, triangle());
    writeFileSync(bad, triangle({ uvCount: 4 }));
    assert.equal(spawnSync(process.execPath, [ENTRY, join(dir, 'none.glb')], { timeout: 30000 }).status, 2);
    assert.equal(spawnSync(process.execPath, [ENTRY, bad], { timeout: 30000 }).status, 4);
    const r = spawnSync(process.execPath, [ENTRY, ok, '--json'], { encoding: 'utf8', timeout: 30000 });
    assert.equal(r.status, 0);
    assert.equal(JSON.parse(r.stdout).ok, true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

function geometryGLB(meshes, nodes, sceneFields = { scene: 0, scenes: [{ nodes: nodes.map((_, i) => i) }] }, meshFields = []) {
  const parts = [], bufferViews = [], accessors = [];
  let byteLength = 0;
  function accessor(data, spec) {
    const bufferView = bufferViews.length;
    bufferViews.push({ buffer: 0, byteOffset: byteLength, byteLength: data.byteLength });
    byteLength += data.byteLength;
    parts.push(data);
    accessors.push({ bufferView, ...spec });
    return bufferView;
  }
  const jsonMeshes = meshes.map((primitives, mi) => ({ ...meshFields[mi], primitives: primitives.map(({ points, corners, targets }) => {
    const axes = [0,1,2].map(k => points.map(p => p[k]));
    const POSITION = accessor(floats(points.flat()), { type: 'VEC3', componentType: 5126, count: points.length,
      min: axes.map(a => Math.min(...a)), max: axes.map(a => Math.max(...a)) });
    const p = { attributes: { POSITION } };
    if (corners) p.indices = accessor(Buffer.from(new Uint32Array(corners).buffer), { type: 'SCALAR', componentType: 5125, count: corners.length });
    if (targets) p.targets = targets.map(deltas => ({ POSITION: accessor(floats(deltas.flat()), { type: 'VEC3', componentType: 5126, count: deltas.length }) }));
    return p;
  }) }));
  return glb({ asset: { version: '2.0' }, nodes, meshes: jsonMeshes, accessors, bufferViews, buffers: [{ byteLength }], ...sceneFields }, Buffer.concat(parts));
}

const cube = {
  points: [[-1,-1,-1], [1,-1,-1], [1,1,-1], [-1,1,-1], [-1,-1,1], [1,-1,1], [1,1,1], [-1,1,1]],
  corners: [0,2,1, 0,3,2, 4,5,6, 4,6,7, 0,1,5, 0,5,4, 1,2,6, 1,6,5, 2,3,7, 2,7,6, 3,0,4, 3,4,7],
};
const collider = { name: 'UCX_box_01', mesh: 1, extras: { collider: true, outline: false }, extensions: { KHR_node_visibility: { visible: false } } };
const boxNode = { name: 'box', mesh: 0 };
function hullGLB({ visibleMesh = cube, hull = cube, nodes = [boxNode, collider], extensionsUsed = ['KHR_node_visibility'], extensionsRequired } = {}) {
  return geometryGLB([[visibleMesh], [hull]], nodes, { scene: 0, scenes: [{ nodes: nodes.map((_, i) => i) }], extensionsUsed, extensionsRequired });
}

test('无索引立方体保留三十六个独立顶点，十二个边界环', () => {
  const { topology, vertices } = validateGLBBuffer(geometryGLB([[{ points: cube.corners.map(i => cube.points[i]) }]], [boxNode]));
  assert.equal(vertices, 36);
  assert.equal(topology.valIrr, 1);
  assert.equal(topology.sl1k, 1000);
});

const crossingMesh = [
  { points: [[0,0,0], [2,0,0], [0,2,0]], corners: [0,1,2] },
  { points: [[0.5,0.5,-1], [0.5,0.5,1], [-1,-1,0]], corners: [0,1,2] },
];
test('图元的局部索引相互独立，按需追加自交和凸包字段', () => {
  const file = geometryGLB([crossingMesh], [{ mesh: 0 }]);
  const summary = validateGLBBuffer(file);
  assert.deepEqual(Object.keys(summary).slice(-2), ['accessorsChecked', 'topology']);
  assert.equal(summary.topology.sl1k, 1000);
  assert.deepEqual(validateGLBBuffer(file, { maxSelfIntersections: 1 }).selfIntersections, { total: 1, within: 1, cross: 0 });
});

test('列主序矩阵、子节点 TRS 与父世界矩阵相乘，八面体两个实例在世界空间穿插', () => {
  const oct = { points: [[1,0,0], [-1,0,0], [0,1,0], [0,-1,0], [0,0,1], [0,0,-1]],
    corners: [0,2,4, 2,1,4, 1,3,4, 3,0,4, 2,0,5, 1,2,5, 3,1,5, 0,3,5] };
  const parent = { mesh: 0, children: [1], matrix: [0,3,0,0, -2,0,0,0, 0,0,1,0, 4,5,6,1] };
  const child = { mesh: 0, translation: [0.6,0.35,0.2], rotation: [0.5,0.5,0.5,0.5], scale: [1,1.25,0.75] };
  const parentPoint = ([x,y,z]) => [4 - 2*y, 5 + 3*x, 6 + z];
  const childPoint = ([x,y,z]) => parentPoint([0.6 + 0.75*z, 0.35 + x, 0.2 + 1.25*y]);
  const data = {
    positions: new Float64Array([...oct.points.map(parentPoint), ...oct.points.map(childPoint)].flat()),
    indices: new Uint32Array([...oct.corners, ...oct.corners.map(i => i + 6)]),
    triInstance: new Uint32Array(16).fill(1, 8),
  };
  const expected = topologyMetrics(data), pairs = countPiercingPairs(data);
  assert.ok(pairs.cross > 0);
  assert.equal(pairs.within, 0);
  for (const scene of [{ scene: 0, scenes: [{ nodes: [0] }] }, {}]) {
    const s = validateGLBBuffer(geometryGLB([[oct]], [parent, child], scene), { maxSelfIntersections: pairs.total });
    assert.deepEqual(s.selfIntersections, pairs);
    assert.deepEqual([s.topology.valIrr, s.topology.sl1k, s.topology.zfPct], [expected.valIrr, expected.sl1k, expected.zfPct]);
    for (const key of ['min','mean','sliverPct']) assert.ok(Math.abs(s.topology.triQuality[key] - expected.triQuality[key]) < 1e-12);
  }
});

test('指定场景只统计可达的网格，无默认场景则统计全部网格节点', () => {
  const meshes = [[cube], [crossingMesh[0]]], nodes = [boxNode, { mesh: 1 }];
  const scenes = [{ nodes: [0] }, { nodes: [1] }];
  assert.equal(validateGLBBuffer(geometryGLB(meshes, nodes, { scene: 1, scenes })).topology.sl1k, 1000);
  assert.equal(validateGLBBuffer(geometryGLB(meshes, nodes, { scenes })).topology.sl1k, 1000 / 13);
});

test('凸包三个标记齐全即可通过，每个凸包独立计量且不进入拓扑或自交', () => {
  const visibleMesh = { points: [[0,0,0], [2,0,0], [0,1,0], [0,0,1]], corners: [0,1,2, 3,3,3] };
  const plain = validateGLBBuffer(geometryGLB([[visibleMesh]], [boxNode]));
  const moved = { ...collider, name: 'UCX_box_02', translation: [1.25,0.375,0.125] };
  const file = hullGLB({ visibleMesh, nodes: [boxNode, collider, moved] });
  const s = validateGLBBuffer(file, { checkHulls: true, maxSelfIntersections: 0 });
  assert.deepEqual(s.topology, plain.topology);
  assert.deepEqual(Object.keys(s).slice(-4), ['accessorsChecked', 'topology', 'selfIntersections', 'hulls']);
  assert.deepEqual(s.selfIntersections, { total: 0, within: 0, cross: 0 });
  assert.deepEqual(s.hulls, [collider, moved].map(({ name }) => ({ name, verts: 8, faces: 12, volume: 8 })));
  const reversed = hullGLB({ nodes: [boxNode, moved, collider] });
  assert.equal(validateGLBBuffer(reversed, { checkHulls: { maxVerts: 8 } }).hulls.length, 2);
  assert.throws(() => validateGLBBuffer(file, { checkHulls: { maxVerts: 7 } }), { message: 'UCX_box_01：顶点 8 个，超出 4~7' });
});

test('凸包缺少哪项标记就报告哪一项，未要求检查时忽略标记', () => {
  for (const [overrides, missing] of [
    [{ nodes: [boxNode, { ...collider, extras: { outline: false } }] }, 'extras.collider=true'],
    [{ nodes: [boxNode, { ...collider, extras: { collider: true } }] }, 'extras.outline=false'],
    [{ nodes: [boxNode, { ...collider, extensions: {} }] }, 'extensions.KHR_node_visibility.visible=false'],
    [{ extensionsUsed: [] }, 'extensionsUsed.KHR_node_visibility'],
  ]) {
    const file = hullGLB(overrides);
    assert.ok(!('hulls' in validateGLBBuffer(file)));
    assert.throws(() => validateGLBBuffer(file, { checkHulls: true }), { message: `UCX_box_01：缺 ${missing}` });
  }
  const ext = 'KHR_node_visibility';
  assert.throws(() => validateGLBBuffer(hullGLB({ extensionsRequired: [ext] }), { checkHulls: true, allowExtensions: [ext] }),
    { message: 'UCX_box_01：KHR_node_visibility 只能列在 extensionsUsed' });
});

test('凸包序号从 01 开始，名称、缺号、重号及缺凸包分别报错', () => {
  const hulls = (...names) => validateGLBBuffer(hullGLB({ nodes: [boxNode, ...names.map(name => ({ ...collider, name }))] }), { checkHulls: true });
  assert.throws(() => hulls(), /缺 UCX_ 凸包节点/);
  for (const name of ['UCX_box_1', 'UCX_box_00', 'UCX_box_001', 'UCX__01']) {
    assert.throws(() => hulls(name), { message: `${name}：凸包名不合规，应为 UCX_<名>_01、_02……` });
  }
  assert.throws(() => hulls('UCX_box_02'), { message: 'UCX_box：序号缺 01' });
  assert.throws(() => hulls('UCX_box_01','UCX_box_03'), { message: 'UCX_box：序号缺 02' });
  assert.throws(() => hulls('UCX_box_01','UCX_box_01'), { message: 'UCX_box：序号重复 01' });
  const wholePart = hullGLB({ nodes: [{ name: 'whole_part', mesh: 0 }, { ...collider, name: 'UCX_whole_part_01' }] });
  assert.equal(validateGLBBuffer(wholePart, { checkHulls: true }).hulls.length, 1);
});

test('向内推顶点、反向绕面与错误平移分别触发凸性、朝向与位置门槛', () => {
  const validate = overrides => validateGLBBuffer(hullGLB(overrides), { checkHulls: true });
  const dented = cube.points.map((p, i) => i === 6 ? p.map(x => x - 0.1) : p);
  assert.throws(() => validate({ hull: { ...cube, points: dented } }), /UCX_box_01：不凸（顶点 \d+ 在面 \d+ 外 .* 米）/);
  assert.throws(() => validate({ hull: { ...cube, corners: [...cube.corners].reverse() } }), { message: 'UCX_box_01：法线朝内或体积为零' });
  assert.throws(() => validate({ nodes: [boxNode, { ...collider, scale: [-1,1,1] }] }), { message: 'UCX_box_01：法线朝内或体积为零' });
  assert.equal(validate({ nodes: [boxNode, { ...collider, scale: [2,3,4] }] }).hulls[0].volume, 192);
  const far = { ...collider, translation: [100,0,0] };
  assert.throws(() => validate({ nodes: [boxNode, far, { mesh: 0, name: 'other', translation: [100,0,0] }] }),
    { message: 'UCX_box_01：和 box 不挨着（单位或变换错了？）' });
  assert.equal(validate({ nodes: [boxNode, { ...collider, translation: [2.000001,0,0] }] }).hulls.length, 1);
});

test('自交上限和凸包选项类型错误给出字段说明', () => {
  for (const value of [-1, NaN, Infinity, '1', null]) {
    assert.throws(() => validateGLBBuffer(triangle(), { maxSelfIntersections: value }), { message: 'maxSelfIntersections 必须是非负数' });
  }
  for (const value of ['yes', false, null, {}, { maxVerts: 3 }, { maxVerts: 4.5 }, { maxVerts: 8, extra: true }]) {
    assert.throws(() => validateGLBBuffer(triangle(), { checkHulls: value }), { message: 'checkHulls 必须是 true 或 { maxVerts }' });
  }
});

test('命令行自交上限 0 退出 4，上限 1 退出 0，同一文件两份摘要逐字节相同', () => {
  const dir = mkdtempSync(join(tmpdir(), 'native-topology-'));
  try {
    const path = join(dir, 'pair.glb');
    writeFileSync(path, geometryGLB([crossingMesh], [{ mesh: 0 }]));
    const run = limit => spawnSync(process.execPath, [ENTRY, path, '--expect', JSON.stringify({ maxSelfIntersections: limit }), '--json'], { timeout: 30000 });
    const failed = run(0);
    assert.equal(failed.status, 4);
    assert.match(String(failed.stdout) + failed.stderr, /自交 1 对，超过上限 0/);
    const first = run(1), second = run(1);
    assert.equal(first.status, 0);
    assert.equal(second.status, 0);
    assert.equal(JSON.parse(first.stdout).data.selfIntersections.total, 1);
    assert.deepEqual(first.stdout, second.stdout);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('非默认场景的凸包按所属可见节点定位，不改变默认场景的统计顺序', () => {
  const nodes = [boxNode, { name: 'far', mesh: 0, translation: [100,0,0] },
    { ...collider, mesh: 0, name: 'UCX_far_01', translation: [100,0,0] }, { mesh: 1 }];
  const file = geometryGLB([[cube], [crossingMesh[0]]], nodes,
    { scene: 0, scenes: [{ nodes: [3,0] }, { nodes: [1,2] }], extensionsUsed: ['KHR_node_visibility'] });
  const plain = validateGLBBuffer(file), checked = validateGLBBuffer(file, { checkHulls: true });
  assert.deepEqual(checked.hulls, [{ name: 'UCX_far_01', verts: 8, faces: 12, volume: 8 }]);
  assert.deepEqual(checked.topology, plain.topology);
});

test('自交检查按默认形变权重变形后再判，节点权重优先于网格权重，拓扑仍用未变形位置', () => {
  const through = crossingMesh[1].points;
  const lifted = { points: through.map(([x,y,z]) => [x, y, z + 5]), corners: [0,1,2], targets: [through.map(() => [0,0,-5])] };
  const file = (moverFields, meshWeights) => geometryGLB([[crossingMesh[0]], [lifted]], [{ mesh: 0 }, { mesh: 1, ...moverFields }],
    undefined, [{}, meshWeights ? { weights: meshWeights } : {}]);
  const count = (...args) => validateGLBBuffer(file(...args), { maxSelfIntersections: 1 });
  assert.equal(count({}).selfIntersections.total, 0);
  assert.equal(count({ weights: [1] }).selfIntersections.total, 1);
  assert.equal(count({}, [1]).selfIntersections.total, 1);
  assert.equal(count({ weights: [0] }, [1]).selfIntersections.total, 0);
  assert.deepEqual(count({ weights: [1] }).topology, count({}).topology);
  assert.throws(() => validateGLBBuffer(file({ weights: [1] }), { maxSelfIntersections: 0 }), { message: '自交 1 对，超过上限 0' });
});

test('凸包的所属模型名必须对应文件里的节点，位置只和该节点及其子节点比', () => {
  const validate = (nodes, scene) => validateGLBBuffer(geometryGLB([[cube], [cube]], nodes,
    { scene: 0, scenes: [{ nodes: scene ?? nodes.map((_, i) => i) }], extensionsUsed: ['KHR_node_visibility'] }), { checkHulls: true });
  const other = { name: 'other', mesh: 0, translation: [100,0,0] };
  assert.throws(() => validate([boxNode, other, { ...collider, name: 'UCX_typo_01', translation: [50,0,0] }]),
    { message: 'UCX_typo_01：找不到所属模型 typo（文件里没有这个名字的可见网格节点或模型组）' });
  const group = { name: 'car', children: [1] }, body = { name: 'body', mesh: 0 };
  assert.equal(validate([group, body, { ...collider, name: 'UCX_car_01' }, other], [0, 2, 3]).hulls.length, 1);
  assert.throws(() => validate([group, body, { ...collider, name: 'UCX_car_01', translation: [100,0,0] }, other], [0, 2, 3]),
    { message: 'UCX_car_01：和 car 不挨着（单位或变换错了？）' });
});

function legacySamples() {
  const unindexed = geometryGLB([[{ points: cube.corners.map(i => cube.points[i]) }]], [boxNode]);
  const ext = 'KHR_mesh_quantization';
  const qbin = Buffer.from(new Int16Array([-32768, 0, 0, 0, 32767, 0, 0, 0, 0, 32767, 0, 0]).buffer);
  const quantized = glb({ asset: { version: '2.0' }, extensionsUsed: [ext], extensionsRequired: [ext],
    scene: 0, scenes: [{ nodes: [0] }], nodes: [{ mesh: 0 }], meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
    accessors: [{ bufferView: 0, componentType: 5122, normalized: true, count: 3, type: 'VEC3', min: [-32768, 0, 0], max: [32767, 32767, 0] }],
    bufferViews: [{ buffer: 0, byteLength: qbin.length, byteStride: 8 }], buffers: [{ byteLength: qbin.length }] }, qbin);
  const sbin = Buffer.concat([floats([0,0,0, 1,0,0, 0,1,0]), Buffer.from([0,0,0,0, 0,0,0,0, 0,0,0,0]), floats([1,0,0,0, 1,0,0,0, 1,0,0,0]), floats(I4)]);
  const skinned = glb({ asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [0, 1] }],
    nodes: [{ name: 'skin', mesh: 0, skin: 0 }, { name: 'joint' }], skins: [{ joints: [1], inverseBindMatrices: 3 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0, JOINTS_0: 1, WEIGHTS_0: 2 } }] }],
    accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: 'VEC3' }, { bufferView: 1, componentType: 5121, count: 3, type: 'VEC4' },
      { bufferView: 2, componentType: 5126, count: 3, type: 'VEC4' }, { bufferView: 3, componentType: 5126, count: 1, type: 'MAT4' }],
    bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: 36 }, { buffer: 0, byteOffset: 36, byteLength: 12 },
      { buffer: 0, byteOffset: 48, byteLength: 48 }, { buffer: 0, byteOffset: 96, byteLength: 64 }], buffers: [{ byteLength: sbin.length }] }, sbin);
  const morph = geometryGLB([[{ ...crossingMesh[0], targets: [[[0,0,1], [0,0,1], [0,0,1]]] }]], [{ name: 'morph', mesh: 0, weights: [0.5] }], undefined, [{ weights: [1] }]);
  return { unindexed, quantized, skinned, morph };
}

test('不传新选项时，无索引、量化、蒙皮、形变样例的原有摘要字段整份不变', () => {
  const legacy = ['bytes', 'megabytes', 'sceneTriangles', 'vertices', 'nodes', 'materials', 'embeddedTextures', 'skinnedMeshes',
    'morphMeshes', 'jointCount', 'extensionsUsed', 'animations', 'meshBreakdown', 'accessorsChecked'];
  const samples = legacySamples();
  const actual = Object.fromEntries(Object.entries(samples).map(([name, file]) => {
    const summary = validateGLBBuffer(file, name === 'quantized' ? { allowExtensions: ['KHR_mesh_quantization'] } : {});
    assert.deepEqual(Object.keys(summary), [...legacy, 'topology']);
    return [name, Object.fromEntries(legacy.map(key => [key, summary[key]]))];
  }));
  const plain = { nodes: 1, materials: 0, embeddedTextures: 0, skinnedMeshes: 0, morphMeshes: 0, jointCount: 0, extensionsUsed: [], animations: [] };
  assert.deepEqual(actual, {
    unindexed: { ...plain, bytes: 816, megabytes: 0.000816, sceneTriangles: 12, vertices: 36, meshBreakdown: [{ name: 'box', triangles: 12 }], accessorsChecked: 1 },
    quantized: { ...plain, bytes: 508, megabytes: 0.000508, sceneTriangles: 1, vertices: 3, extensionsUsed: ['KHR_mesh_quantization'],
      meshBreakdown: [{ name: undefined, triangles: 1 }], accessorsChecked: 1 },
    skinned: { ...plain, bytes: 936, megabytes: 0.000936, sceneTriangles: 1, vertices: 3, nodes: 2, skinnedMeshes: 1, jointCount: 1,
      meshBreakdown: [{ name: 'skin', triangles: 1 }], accessorsChecked: 4 },
    morph: { ...plain, bytes: 748, megabytes: 0.000748, sceneTriangles: 1, vertices: 3, morphMeshes: 1, meshBreakdown: [{ name: 'morph', triangles: 1 }], accessorsChecked: 3 },
  });
});
