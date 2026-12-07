// 北冥 · 场景包写出器（测试用）：确定地写出场景包契约 scene-pack/0.1 的包（pack.json、自己拼的 GLB、实例表、每帧状态表），
// 给 core-render 的 pack-info、render-pack 当输入。同样的输入写出逐字节相同的文件。
// 这里只造两个自己定的小包：覆盖清单全部字段的 fullPack（镜像实例、一个实体占多行、三种灯、景深相机、四种图案节点），
// 与左右对称的 symmetricPack（左边原件、右边镜像件、正中一盏灯）；坏包在测试里从它们改出来。
// 另有 requiredPaths：照契约的结构定义（schema/scene-pack.schema.json）里的 required，列出一份清单里每个必填字段的路径。
import { Buffer } from 'node:buffer';
import fs from 'node:fs';
import path from 'node:path';

// ------------------------------------------------------------------------------------------------ 矩阵（列主序）

export const IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
export const translate = (x, y, z) => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, z, 1];
/** 先按 (sx, sy, sz) 缩放、再平移到 (x, y, z) */
export const scaleThenTranslate = (sx, sy, sz, x, y, z) => [sx, 0, 0, 0, 0, sy, 0, 0, 0, 0, sz, 0, x, y, z, 1];
/** 绕 x 轴转 a 弧度，再平移 */
export const rotX = (a, x, y, z) => [1, 0, 0, 0, 0, Math.cos(a), Math.sin(a), 0, 0, -Math.sin(a), Math.cos(a), 0, x, y, z, 1];

// ------------------------------------------------------------------------------------------------ GLB

const pad4 = (buf, fill) => (buf.length % 4 ? Buffer.concat([buf, Buffer.alloc(4 - (buf.length % 4), fill)]) : buf);
const f32 = values => { const b = Buffer.alloc(values.length * 4); values.forEach((v, i) => b.writeFloatLE(v, i * 4)); return b; };
const u32 = values => { const b = Buffer.alloc(values.length * 4); values.forEach((v, i) => b.writeUInt32LE(v, i * 4)); return b; };

/** 网格 [{ name, positions, normals, indices }] 拼成 GLB：每个网格一个三角形图元，POSITION、NORMAL、32 位下标 */
export function glb(meshes) {
  const parts = [], views = [], accessors = [];
  let offset = 0;
  const view = (buf) => { views.push({ buffer: 0, byteOffset: offset, byteLength: buf.length }); parts.push(buf); offset += buf.length; return views.length - 1; };
  const gltfMeshes = meshes.map(m => {
    const n = m.positions.length / 3;
    const lo = [0, 1, 2].map(c => Math.min(...m.positions.filter((_, i) => i % 3 === c)));
    const hi = [0, 1, 2].map(c => Math.max(...m.positions.filter((_, i) => i % 3 === c)));
    accessors.push({ bufferView: view(f32(m.positions)), componentType: 5126, count: n, type: 'VEC3', min: lo, max: hi });
    accessors.push({ bufferView: view(f32(m.normals)), componentType: 5126, count: n, type: 'VEC3' });
    accessors.push({ bufferView: view(u32(m.indices)), componentType: 5125, count: m.indices.length, type: 'SCALAR' });
    const a = accessors.length - 3;
    return { name: m.name, primitives: [{ attributes: { POSITION: a, NORMAL: a + 1 }, indices: a + 2, mode: 4 }] };
  });
  const bin = pad4(Buffer.concat(parts), 0);
  const json = pad4(Buffer.from(JSON.stringify({ asset: { version: '2.0', generator: 'beiming chassis scenepack' }, buffers: [{ byteLength: bin.length }], bufferViews: views, accessors, meshes: gltfMeshes })), 0x20);
  const head = Buffer.alloc(12);
  head.write('glTF', 0, 'latin1');
  head.writeUInt32LE(2, 4);
  head.writeUInt32LE(12 + 8 + json.length + 8 + bin.length, 8);
  const chunk = (type, data) => { const h = Buffer.alloc(8); h.writeUInt32LE(data.length, 0); h.write(type, 4, 'latin1'); return Buffer.concat([h, data]); };
  return Buffer.concat([head, chunk('JSON', json), chunk('BIN\0', bin)]);
}

// ------------------------------------------------------------------------------------------------ 包

/**
 * 写出一个包。spec：{ manifest, meshes（同 glb 的输入，次序同 manifest.geometry.meshes）, rows（实例表的行，[网格, 材质, 实体, 镜像]）,
 * tables: { instances, camera, lights, shutter?: { instances, camera } }（每张表按行主序摊平的数；shutter 是快门里的子帧状态表，
 * 清单里要有 frames.shutter，见 withShutter）, deform?（网格下标 → 它的变形表按行主序摊平的数，清单里那个网格要有 deform）,
 * layout?（文件放在哪里照的清单，默认就是 manifest）}。
 * 返回包里每个文件的 { path, bytes }，按路径排序。
 */
export function writePack(dir, spec) {
  // layout：文件放在哪里照这一份清单（删了字段的清单写出去时，文件仍照原样放）
  const m = spec.layout ?? spec.manifest;
  const files = new Map([
    ['pack.json', Buffer.from(`${JSON.stringify(spec.manifest, null, 1)}\n`)],
    [m.geometry.file, glb(spec.meshes)],
    [m.instances.file, u32(spec.rows.flat())],
    [m.frames.instances.file, f32(spec.tables.instances)],
    [m.frames.camera.file, f32(spec.tables.camera)],
    [m.frames.lights.file, f32(spec.tables.lights)],
    ...Object.entries(spec.deform ?? {}).map(([i, rows]) => [m.geometry.meshes[i].deform.file, f32(rows)]),
    ...(m.frames.shutter ? ['instances', 'camera'].map((t) => [m.frames.shutter[t].file, f32(spec.tables.shutter[t])]) : []),
  ]);
  fs.rmSync(dir, { recursive: true, force: true });
  for (const [p, b] of files) {
    fs.mkdirSync(path.dirname(path.join(dir, p)), { recursive: true });
    fs.writeFileSync(path.join(dir, p), b);
  }
  return [...files].map(([p, b]) => ({ path: p, bytes: b.length })).sort((a, b) => (a.path < b.path ? -1 : 1));
}

/**
 * 给 spec 加上快门里的子帧状态表（场景包契约 3.8 `frames.shutter`）：第 k 帧第 j 个偏移那一时刻（k + offsets[j]）各实例的矩阵接成
 * 一串是 instances(k, offsets[j])，相机的 mat16 与 fovY 是 camera(k, offsets[j])。原地改 spec 并返回它
 */
export function withShutter(spec, offsets, instances, camera) {
  const { count } = spec.manifest.frames, n = spec.manifest.instances.shape[0];
  spec.manifest.frames.shutter = {
    offsets,
    instances: { file: 'frames/shutter-instances.f32', shape: [count, offsets.length, n, 16], fields: ['mat16'] },
    camera: { file: 'frames/shutter-camera.f32', shape: [count, offsets.length, 17], fields: ['mat16', 'fovY'] },
  };
  const rows = (f) => Array.from({ length: count }, (_, k) => offsets.flatMap((o) => f(k, o))).flat();
  spec.tables.shutter = { instances: rows(instances), camera: rows(camera) };
  return spec;
}

/** 一块斜板：在 xy 上 0.8 m 见方，z = -0.5 x，正面（逆时针）朝 (0.5, 0, 1) 那一侧；每角法线都是正面的单位法线 */
export function ramp(name = 'ramp') {
  const n = [0.5, 0, 1].map(c => c / Math.hypot(0.5, 1));
  return {
    name,
    positions: [-0.4, -0.4, 0.2, 0.4, -0.4, -0.2, 0.4, 0.4, -0.2, -0.4, 0.4, 0.2],
    normals: [...n, ...n, ...n, ...n],
    indices: [0, 1, 2, 0, 2, 3],
  };
}

/** y = 0 上 4 m 见方的地面，正面朝 +y */
export function floor(name = 'floor') {
  return { name, positions: [-2, 0, 2, 2, 0, 2, 2, 0, -2, -2, 0, -2], normals: [0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0], indices: [0, 1, 2, 0, 2, 3] };
}

/** 平板网格（法线 +z）照仿射矩阵 d 变形之后，变形表的一帧：每个顶点 [位置, 每角法线]。法线乘左上 3×3 的逆转置（板的法线是 +z，
 *  只用到前两列的叉积），再归一化 */
function deformRows(m, d) {
  const at = (p) => [0, 1, 2].map(c => d[c] * p[0] + d[4 + c] * p[1] + d[8 + c] * p[2] + d[12 + c]);
  const cof = [d[1] * d[6] - d[2] * d[5], d[2] * d[4] - d[0] * d[6], d[0] * d[5] - d[1] * d[4]];
  const l = Math.hypot(...cof);
  return Array.from({ length: m.positions.length / 3 }, (_, v) => [...at(m.positions.slice(v * 3, v * 3 + 3)), ...cof.map(x => x / l)]).flat();
}

/** 网格 m 的变形表（count 帧）在清单里的写法 */
const deformTable = (m, count) => ({ file: `frames/deform-${m.name}.f32`, shape: [count, m.positions.length / 3, 6], fields: ['position', 'cornerNormal'] });

const SOURCE = { exporter: 'chassis/scenepack@0.1', blender: '5.2.3', sha256: '0'.repeat(64) };
const UNITS = { meter: 1, up: 'Y', hand: 'right' };
const mesh = (m) => ({ name: m.name, tris: m.indices.length / 3, attrs: ['position', 'cornerNormal'] });

/**
 * 覆盖清单全部字段的包，两帧：地面；斜板原件与镜像件（实体各一）；一个实体占两行；带四种图案节点的材质；矩形面光（带灯光链接
 * 与组名）、点光、平行光，灯表带 watts 列；带景深的相机；ext。第 1 帧里占两行的那个实体挪了位置。
 */
export function fullPack() {
  const meshes = [ramp(), floor()];
  const rows = [[1, 0, 1, 0], [0, 1, 2, 0], [0, 1, 3, 1], [0, 0, 4, 0], [0, 0, 4, 0]];
  const names = ['floor', 'kit.left', 'kit.right', 'kit.arm', 'kit.arm'];
  const place = (k) => [
    IDENTITY,
    translate(-1, 0.5, 0),
    scaleThenTranslate(-1, 1, 1, 1, 0.5, 0),
    translate(-0.3, 1.2 + 0.1 * k, -0.5),
    translate(0.3, 1.2 + 0.1 * k, -0.5),
  ].flat();
  const camera = k => [...rotX(-0.15, 0, 1, 4 + 0.1 * k), 0.7, 4, 2.8];
  const lights = k => [[...rotX(-Math.PI / 2, 0, 3, 0), 300 + 10 * k], [...translate(1.5, 2, 1.5), 40], [...IDENTITY, 0]].flat();
  const manifest = {
    format: 'scene-pack/0.1',
    id: 'pack:chassis-full@1',
    units: UNITS,
    geometry: { file: 'geometry.glb', meshes: meshes.map(mesh) },
    instances: { file: 'instances.u32', shape: [rows.length, 4], names, class: names.map(() => 'part') },
    materials: [
      { name: 'matte', closure: 'surface', params: { baseColor: [0.5, 0.5, 0.5], metallic: 0, roughness: 0.8 } },
      {
        name: 'lined', closure: 'surface', params: { baseColor: [0.02, 0.02, 0.02], metallic: 0, roughness: 0.6 },
        pattern: [
          { node: 'bevel', radius: 0.004, samples: 4, out: 'normal' },
          { node: 'ao', distance: 0.01, samples: 8, onlyLocal: false, out: 'ao' },
          { node: 'smoothstep', in: 'ao', edges: [0.5, 0.9], out: 'line' },
          { node: 'mix', by: 'line', set: { baseColor: [0.8, 0.8, 0.8], roughness: 0.4 } },
        ],
      },
    ],
    lights: [
      { name: 'key', type: 'area-rect', size: [1.2, 0.8], watts: 300, color: [1, 0.95, 0.9], visibleToCamera: false, link: ['kit.*', 'floor'], group: 'key-light' },
      { name: 'bulb', type: 'point', watts: 40, color: [1, 1, 1], visibleToCamera: false },
      { name: 'sun', type: 'sun', dir: [0, 0.8, 0.6], irradiance: 2, color: [1, 1, 0.95], visibleToCamera: false },
    ],
    world: { color: [0.01, 0.01, 0.012], visibleToCamera: true },
    camera: { type: 'persp', near: 0.05, far: 50, sensorHeight: 0.024 },
    frames: {
      count: 2,
      instances: { file: 'frames/instances.f32', shape: [2, rows.length, 16], fields: ['mat16'] },
      camera: { file: 'frames/camera.f32', shape: [2, 19], fields: ['mat16', 'fovY', 'focusDist', 'fstop'] },
      lights: { file: 'frames/lights.f32', shape: [2, 3, 17], fields: ['mat16', 'watts'] },
    },
    source: SOURCE,
    ext: { 'chassis.note': '测试用的小包' },
  };
  return { manifest, meshes, rows, tables: { instances: [...place(0), ...place(1)], camera: [...camera(0), ...camera(1)], lights: [...lights(0), ...lights(1)] } };
}

/**
 * 左右对称的包：同一块斜板，左边原件在 x = -0.6，右边是它对 x = 0 平面的镜像（矩阵把 x 取反，第四列标 1）；
 * 正中一盏矩形面光、相机在正中朝 -z。镜像的那一半照对了，画面左右两半的平均亮度在噪声内相等。
 */
export function symmetricPack() {
  const meshes = [ramp()];
  const rows = [[0, 0, 1, 0], [0, 0, 2, 1]];
  const manifest = {
    format: 'scene-pack/0.1',
    id: 'pack:chassis-mirror@1',
    units: UNITS,
    geometry: { file: 'geometry.glb', meshes: meshes.map(mesh) },
    instances: { file: 'instances.u32', shape: [2, 4], names: ['left', 'right'], class: ['part', 'part'] },
    materials: [{ name: 'matte', closure: 'surface', params: { baseColor: [0.8, 0.8, 0.8], metallic: 0, roughness: 1 } }],
    lights: [{ name: 'key', type: 'area-rect', size: [1, 1], watts: 30, color: [1, 1, 1], visibleToCamera: false }],
    world: { color: [0, 0, 0], visibleToCamera: true },
    camera: { type: 'persp', near: 0.05, far: 50 },
    frames: {
      count: 1,
      instances: { file: 'frames/instances.f32', shape: [1, 2, 16], fields: ['mat16'] },
      camera: { file: 'frames/camera.f32', shape: [1, 17], fields: ['mat16', 'fovY'] },
      lights: { file: 'frames/lights.f32', shape: [1, 1, 16], fields: ['mat16'] },
    },
    source: SOURCE,
  };
  return { manifest, meshes, rows, tables: { instances: [...translate(-0.6, 0, 0), ...scaleThenTranslate(-1, 1, 1, 0.6, 0, 0)], camera: [...translate(0, 0, 3), 0.6], lights: translate(0, 0, 2) } };
}

/**
 * 前后错开的两块板（输出通道的边缘测试用）。相机在 (0, 0, 3) 朝 -z，fovY 0.6。后板（实体 1）10 m 见方，绕 y 轴转 PLATES.tilt、
 * 过 (0, 0, -1)，铺满画面；前板（实体 2）在 z = 0，右边是一条斜边（从 (0.25, -3) 到 (-0.25, 3)），挡住画面左边一大半。
 * 两块板的几何与 PLATES 里的数一致，测试照它们自己求交。
 */
export const PLATES = { camera: [0, 0, 3], fovY: 0.6, tilt: 0.3, backAt: -1, front: [[-3, -3], [0.25, -3], [-0.25, 3], [-3, 3]] };
export function platesPack({ worldVisible = true } = {}) {
  const front = { name: 'front', positions: PLATES.front.flatMap(([x, y]) => [x, y, 0]), normals: Array(4).fill([0, 0, 1]).flat(), indices: [0, 1, 2, 0, 2, 3] };
  const back = { name: 'back', positions: [-5, -5, 0, 5, -5, 0, 5, 5, 0, -5, 5, 0], normals: Array(4).fill([0, 0, 1]).flat(), indices: [0, 1, 2, 0, 2, 3] };
  const [c, s] = [Math.cos(PLATES.tilt), Math.sin(PLATES.tilt)];
  const rows = [[0, 0, 1, 0], [1, 0, 2, 0]];
  const manifest = {
    format: 'scene-pack/0.1',
    id: 'pack:chassis-plates@1',
    units: UNITS,
    geometry: { file: 'geometry.glb', meshes: [back, front].map(mesh) },
    instances: { file: 'instances.u32', shape: [2, 4], names: ['back', 'front'], class: ['part', 'part'] },
    materials: [{ name: 'matte', closure: 'surface', params: { baseColor: [0.8, 0.8, 0.8], metallic: 0, roughness: 1 } }],
    lights: [{ name: 'key', type: 'area-rect', size: [1, 1], watts: 30, color: [1, 1, 1], visibleToCamera: false }],
    world: { color: [0.2, 0.2, 0.2], visibleToCamera: worldVisible },
    camera: { type: 'persp', near: 0.05, far: 50 },
    frames: {
      count: 1,
      instances: { file: 'frames/instances.f32', shape: [1, 2, 16], fields: ['mat16'] },
      camera: { file: 'frames/camera.f32', shape: [1, 17], fields: ['mat16', 'fovY'] },
      lights: { file: 'frames/lights.f32', shape: [1, 1, 16], fields: ['mat16'] },
    },
    source: SOURCE,
  };
  const tilted = [c, 0, -s, 0, 0, 1, 0, 0, s, 0, c, 0, 0, 0, PLATES.backAt, 1];
  return { manifest, meshes: [back, front], rows, tables: { instances: [...tilted, ...IDENTITY], camera: [...translate(...PLATES.camera), PLATES.fovY], lights: translate(0, 0, 2) } };
}

/**
 * 会动的板（motion 的解析对拍用），count 帧。实体 1 是板：网格自己的坐标里 z = 0 上 2·MOVING.board m 见方、正面朝 +z，
 * 第 k 帧的实例矩阵是 board(k)；实体 2 是墙：z = MOVING.wallAt 上 2·MOVING.wall m 见方，不动。相机第 k 帧的矩阵是 camera(k)，
 * fovY 是 MOVING.fovY。给了 deform 时板的网格逐帧变形（场景包契约 5.13）：第 k 帧四个顶点是 deform(k)（仿射矩阵）乘原来的顶点，
 * 每角法线跟着变（逆转置）。测试照这几个数自己求交、自己投影：变形的板就是实例矩阵 board(k) × deform(k) 的不变形的板。
 */
export const MOVING = { board: 0.6, wall: 10, wallAt: -2, fovY: 0.6 };
export function movingPack({ count, board, camera, deform }) {
  const square = (name, half, z) => ({ name, positions: [-half, -half, z, half, -half, z, half, half, z, -half, half, z], normals: Array(4).fill([0, 0, 1]).flat(), indices: [0, 1, 2, 0, 2, 3] });
  const meshes = [square('board', MOVING.board, 0), square('wall', MOVING.wall, MOVING.wallAt)];
  const rows = [[0, 0, 1, 0], [1, 0, 2, 0]];
  const frames = Array.from({ length: count }, (_, k) => k);
  const manifest = {
    format: 'scene-pack/0.1',
    id: 'pack:chassis-moving@1',
    units: UNITS,
    geometry: { file: 'geometry.glb', meshes: meshes.map((m, i) => (i === 0 && deform ? { ...mesh(m), deform: deformTable(m, count) } : mesh(m))) },
    instances: { file: 'instances.u32', shape: [2, 4], names: ['board', 'wall'], class: ['part', 'part'] },
    materials: [{ name: 'matte', closure: 'surface', params: { baseColor: [0.8, 0.8, 0.8], metallic: 0, roughness: 1 } }],
    lights: [{ name: 'key', type: 'area-rect', size: [1, 1], watts: 30, color: [1, 1, 1], visibleToCamera: false }],
    world: { color: [0.2, 0.2, 0.2], visibleToCamera: true },
    camera: { type: 'persp', near: 0.05, far: 50 },
    frames: {
      count,
      instances: { file: 'frames/instances.f32', shape: [count, 2, 16], fields: ['mat16'] },
      camera: { file: 'frames/camera.f32', shape: [count, 17], fields: ['mat16', 'fovY'] },
      lights: { file: 'frames/lights.f32', shape: [count, 1, 16], fields: ['mat16'] },
    },
    source: SOURCE,
  };
  return {
    manifest, meshes, rows,
    tables: {
      instances: frames.flatMap(k => [...board(k), ...IDENTITY]),
      camera: frames.flatMap(k => [...camera(k), MOVING.fovY]),
      lights: frames.flatMap(() => translate(0, 0, 2)),
    },
    ...(deform ? { deform: { 0: frames.flatMap(k => deformRows(meshes[0], deform(k))) } } : {}),
  };
}

/**
 * 黑底上一块自发光的矩形（景深与运动模糊的解析测试用），count 帧。网格自己的坐标里 z = 0 上的矩形 rect = [x0, y0, x1, y1]（米），
 * 第 k 帧的实例矩阵是 object(k)，相机矩阵是 camera(k)、fovY 是 GLOW.fovY；给了 dof = { focusDist, fstop, sensorHeight } 时相机表带
 * 景深两列；给了 deform 时矩形的网格逐帧变形，第 k 帧顶点是 deform(k)（仿射矩阵）乘原来的。背景全黑、灯的功率是 0：画面上只有相机
 * 直接看到的自发光（辐亮度 1），没打到的样本恰好是 0。
 */
export const GLOW = { fovY: 0.6 };
export function glowPack({ count = 1, rect: [x0, y0, x1, y1], object = () => IDENTITY, camera, dof, deform }) {
  const meshes = [{ name: 'glow', positions: [x0, y0, 0, x1, y0, 0, x1, y1, 0, x0, y1, 0], normals: Array(4).fill([0, 0, 1]).flat(), indices: [0, 1, 2, 0, 2, 3] }];
  const frames = Array.from({ length: count }, (_, k) => k);
  const manifest = {
    format: 'scene-pack/0.1',
    id: 'pack:chassis-glow@1',
    units: UNITS,
    geometry: { file: 'geometry.glb', meshes: meshes.map(m => (deform ? { ...mesh(m), deform: deformTable(m, count) } : mesh(m))) },
    instances: { file: 'instances.u32', shape: [1, 4], names: ['glow'], class: ['part'] },
    materials: [{ name: 'glow', closure: 'surface', params: { baseColor: [0, 0, 0], metallic: 0, roughness: 1, emissionColor: [1, 1, 1], emissionStrength: 1 } }],
    lights: [{ name: 'off', type: 'point', watts: 0, color: [1, 1, 1], visibleToCamera: false }],
    world: { color: [0, 0, 0], visibleToCamera: true },
    camera: { type: 'persp', near: 0.05, far: 50, ...(dof ? { sensorHeight: dof.sensorHeight } : {}) },
    frames: {
      count,
      instances: { file: 'frames/instances.f32', shape: [count, 1, 16], fields: ['mat16'] },
      camera: { file: 'frames/camera.f32', shape: [count, dof ? 19 : 17], fields: ['mat16', 'fovY', ...(dof ? ['focusDist', 'fstop'] : [])] },
      lights: { file: 'frames/lights.f32', shape: [count, 1, 16], fields: ['mat16'] },
    },
    source: SOURCE,
  };
  return {
    manifest, meshes, rows: [[0, 0, 1, 0]],
    tables: {
      instances: frames.flatMap(k => object(k)),
      camera: frames.flatMap(k => [...camera(k), GLOW.fovY, ...(dof ? [dof.focusDist, dof.fstop] : [])]),
      lights: frames.flatMap(() => translate(0, 5, 0)),
    },
    ...(deform ? { deform: { 0: frames.flatMap(k => deformRows(meshes[0], deform(k))) } } : {}),
  };
}

/**
 * 卡通与写实同框的包（卡通闭包的对拍与同框测试用），一帧。相机在 TOON.camera、不转（看 -z、y 向上）、fovY 是 TOON.fovY。
 * 实体 1 是卡通球（UV 球，每角法线是精确的径向，球心 TOON.sphere.c、半径 TOON.sphere.r）；实体 2 是写实的灰地面（y = 0，
 * 20 m 见方）；实体 3 是写实的镜子（金属度 1、粗糙度 0 的白金属，TOON.mirror：中心、法线、半宽半高，竖直放、斜着把球反射给
 * 相机）；实体 4 是写实的绿挡板（水平，TOON.plate：中心与半边长，在主光与球之间，把影子投在球的受光面上）。唯一一盏灯是平行光
 * （指向光来的方向 TOON.sun），没标 toonRole：它就是卡通的主光。toon：卡通材质的参数（省了的取默认值）；surface 为真时球换成
 * 底色等于代理反照率的写实材质（对照：辅助层与卡通的一样）；plate 为 'transparent' 时挡板是半透明的（transparent 闭包，透过
 * TOON.plate.color），为 null 时没有挡板；world：世界的颜色；above 为真时球的上方另有一个只发光的体积盒（不吸收、不散射，
 * TOON.glow）与它上面一块全透明的顶棚（TOON.ceiling），实体编号排在后面。测试照这几个数自己求交。
 */
export const TOON = {
  camera: [0, 0.7, 4.2], fovY: 0.6,
  sphere: { c: [0, 0.6, 0], r: 0.6 },
  mirror: { c: [1.05, 0.65, 0.9], angle: -1.29, half: [0.45, 0.55] },
  plate: { c: [0.369, 1.703, 0.06], half: 0.15, color: [0.5, 0.5, 0.5] },
  glow: { c: [0, 1.55, 0], half: [0.9, 0.2, 0.9], strength: 4 },
  ceiling: { c: [0, 2, 0], half: 4 },
  sun: [0.3, 1, -0.4].map(x => x / Math.hypot(0.3, 1, -0.4)),
};
export function toonPack({ toon = {}, surface = false, plate = 'surface', world = [0.05, 0.05, 0.06], above = false } = {}) {
  const [nLon, nLat] = [64, 32];
  const sphere = { name: 'ball', positions: [], normals: [], indices: [] };
  for (let j = 0; j <= nLat; j++) {
    for (let i = 0; i <= nLon; i++) {
      const [th, ph] = [Math.PI * j / nLat, 2 * Math.PI * i / nLon];
      const n = [Math.sin(th) * Math.cos(ph), Math.cos(th), -Math.sin(th) * Math.sin(ph)];
      sphere.positions.push(...n.map(x => x * TOON.sphere.r));
      sphere.normals.push(...n);
    }
  }
  for (let j = 0; j < nLat; j++) {
    for (let i = 0; i < nLon; i++) {
      const [a, b] = [j * (nLon + 1) + i, (j + 1) * (nLon + 1) + i];
      sphere.indices.push(a, b, b + 1, a, b + 1, a + 1);
    }
  }
  const quad = (name, hx, hy) => ({ name, positions: [-hx, -hy, 0, hx, -hy, 0, hx, hy, 0, -hx, hy, 0], normals: Array(4).fill([0, 0, 1]).flat(), indices: [0, 1, 2, 0, 2, 3] });
  // 居中的长方体（半长 hx、hy、hz），六个面各四个顶点，正面朝外
  const box = (name, [hx, hy, hz]) => {
    const faces = [
      [[0, 0, 1], [[-hx, -hy, hz], [hx, -hy, hz], [hx, hy, hz], [-hx, hy, hz]]],
      [[0, 0, -1], [[hx, -hy, -hz], [-hx, -hy, -hz], [-hx, hy, -hz], [hx, hy, -hz]]],
      [[1, 0, 0], [[hx, -hy, hz], [hx, -hy, -hz], [hx, hy, -hz], [hx, hy, hz]]],
      [[-1, 0, 0], [[-hx, -hy, -hz], [-hx, -hy, hz], [-hx, hy, hz], [-hx, hy, -hz]]],
      [[0, 1, 0], [[-hx, hy, hz], [hx, hy, hz], [hx, hy, -hz], [-hx, hy, -hz]]],
      [[0, -1, 0], [[-hx, -hy, -hz], [hx, -hy, -hz], [hx, -hy, hz], [-hx, -hy, hz]]],
    ];
    const m = { name, positions: [], normals: [], indices: [] };
    for (const [n, vs] of faces) {
      const b = m.positions.length / 3;
      for (const v of vs) { m.positions.push(...v); m.normals.push(...n); }
      m.indices.push(b, b + 1, b + 2, b, b + 2, b + 3);
    }
    return m;
  };
  // 挡板与地面：网格的 +z 转到 +y（绕 x 轴转 -90°）
  const flat = ([x, y, z]) => [1, 0, 0, 0, 0, 0, -1, 0, 0, 1, 0, 0, x, y, z, 1];
  // 球、地面、镜子之后的物体：[网格, 材质, 摆放]
  const extra = [
    ...(plate ? [[quad('plate', TOON.plate.half, TOON.plate.half), plate === 'transparent' ? { name: 'plate', closure: 'transparent', params: { color: TOON.plate.color } }
      : { name: 'plate', closure: 'surface', params: { baseColor: [0.2, 0.7, 0.25], metallic: 0, roughness: 0.6 } }, flat(TOON.plate.c)]] : []),
    ...(above ? [
      [box('glow', TOON.glow.half), { name: 'glow', closure: 'volume_only', params: {},
        volume: { kind: 'principled', homogeneous: true, color: [0, 0, 0], density: 1, absorptionColor: [1, 1, 1], emissionStrength: TOON.glow.strength, emissionColor: [1, 1, 1] } }, translate(...TOON.glow.c)],
      [quad('ceiling', TOON.ceiling.half, TOON.ceiling.half), { name: 'ceiling', closure: 'transparent', params: { color: [1, 1, 1] } }, flat(TOON.ceiling.c)],
    ] : []),
  ];
  const meshes = [sphere, quad('floor', 10, 10), quad('mirror', ...TOON.mirror.half), ...extra.map(e => e[0])];
  const rows = meshes.map((_, i) => [i, i, i + 1, 0]);
  const ball = { baseColor: [0.95, 0.55, 0.25], shade1Color: [0.6, 0.3, 0.22], shade2Color: [0.32, 0.14, 0.2], step1: 0.6, feather1: 0.03, step2: 0.35, feather2: 0.12,
    shadowDepth: 0.2, castShade: 0.5, rimColor: [0.85, 0.95, 1], rimAmt: 1, rimPower: 0.6, rimInside: 0.2, rimDirK: 0.4, ...toon };
  const proxy = ball.proxyAlbedo ?? ball.baseColor.map(x => Math.min(x, 0.85));
  const manifest = {
    format: 'scene-pack/0.1',
    id: 'pack:chassis-toon@1',
    units: UNITS,
    geometry: { file: 'geometry.glb', meshes: meshes.map(mesh) },
    instances: { file: 'instances.u32', shape: [meshes.length, 4], names: meshes.map(m => m.name), class: meshes.map(() => 'part') },
    materials: [
      surface ? { name: 'ball', closure: 'surface', params: { baseColor: proxy, metallic: 0, roughness: 1, specularIorLevel: 0 } } : { name: 'ball', closure: 'toon', params: ball },
      { name: 'floor', closure: 'surface', params: { baseColor: [0.5, 0.5, 0.5], metallic: 0, roughness: 0.8 } },
      { name: 'mirror', closure: 'surface', params: { baseColor: [1, 1, 1], metallic: 1, roughness: 0 } },
      ...extra.map(e => e[1]),
    ],
    lights: [{ name: 'sun', type: 'sun', dir: TOON.sun, irradiance: 8, color: [1, 1, 1], visibleToCamera: false }],
    world: { color: world, visibleToCamera: true },
    camera: { type: 'persp', near: 0.05, far: 50 },
    frames: {
      count: 1,
      instances: { file: 'frames/instances.f32', shape: [1, meshes.length, 16], fields: ['mat16'] },
      camera: { file: 'frames/camera.f32', shape: [1, 17], fields: ['mat16', 'fovY'] },
      lights: { file: 'frames/lights.f32', shape: [1, 1, 16], fields: ['mat16'] },
    },
    source: SOURCE,
  };
  const [c, s] = [Math.cos(TOON.mirror.angle), Math.sin(TOON.mirror.angle)];
  const mirror = [c, 0, -s, 0, 0, 1, 0, 0, s, 0, c, 0, ...TOON.mirror.c, 1];
  return {
    manifest, meshes, rows,
    tables: { instances: [...translate(...TOON.sphere.c), ...flat([0, 0, 0]), ...mirror, ...extra.flatMap(e => e[2])], camera: [...translate(...TOON.camera), TOON.fovY], lights: IDENTITY },
  };
}

// ------------------------------------------------------------------------------------------------ 必填字段

const isObject = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const deref = (root, ref) => ref.replace(/^#\//, '').split('/').reduce((s, k) => s[k], root);
const join = (at, k) => (at ? `${at}.${k}` : k);

/** 结构定义里 if 用到的那几样关键字（const、required、properties、not、contains）：v 满不满足 s */
function matches(s, v, root) {
  if (s.$ref && !matches(deref(root, s.$ref), v, root)) return false;
  if ('const' in s && !same(s.const, v)) return false;
  if (s.required && !(isObject(v) && s.required.every(k => k in v))) return false;
  if (s.properties && isObject(v) && !Object.entries(s.properties).every(([k, p]) => !(k in v) || matches(p, v[k], root))) return false;
  if (s.not && matches(s.not, v, root)) return false;
  if (s.contains && !(Array.isArray(v) && v.some(x => matches(s.contains, x, root)))) return false;
  return true;
}

/** 照结构定义走一遍 value：凡是某一层的 required（含 if / then / else、allOf、$ref 里的）列到、value 里又有的字段，记下它的路径 */
export function requiredPaths(schema, value) {
  const out = new Set();
  const walk = (s, v, at) => {
    if (s.$ref) walk(deref(schema, s.$ref), v, at);
    if (s.required && isObject(v)) for (const k of s.required) if (k in v) out.add(join(at, k));
    if (s.properties && isObject(v)) for (const [k, p] of Object.entries(s.properties)) if (k in v) walk(p, v[k], join(at, k));
    if (s.items && Array.isArray(v)) v.forEach((x, i) => walk(s.items, x, `${at}[${i}]`));
    for (const a of s.allOf ?? []) walk(a, v, at);
    if (s.if) {
      const branch = matches(s.if, v, schema) ? s.then : s.else;
      if (branch) walk(branch, v, at);
    }
  };
  walk(schema, value, '');
  return [...out];
}

/** 按 requiredPaths 的路径（如 lights[2].watts）删掉清单里的那个字段，返回删过的副本 */
export function withoutField(manifest, at) {
  const copy = JSON.parse(JSON.stringify(manifest));
  const keys = at.match(/[^.[\]]+/g).map(k => (/^\d+$/.test(k) ? Number(k) : k));
  const parent = keys.slice(0, -1).reduce((o, k) => o[k], copy);
  delete parent[keys.at(-1)];
  return copy;
}
