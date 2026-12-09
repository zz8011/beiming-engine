// 北冥 · 场景包到不了的几处物理（法线贴图、实例镜像）：写成上游 ThreeRT 的场景模块，经 core-render serve 渲，
// 比画面上固定区域的亮度。场景包没有法线贴图，Cycles 那一侧搭不出同一个场景，所以这里不对 Cycles 出图，读数各有
// 一个不靠参考渲染器的标准答案（每一项的注释写明，Cycles 的做法与出处也写在那里）：
//   tangentMirror 带切线（glTF TANGENT）与法线贴图的方板和它镜像（缩放 −1）的那一块，正上方看，灯在镜像不动的那个方向：两块
//                亮度之比是 1。Cycles 在物体空间算法线贴图、整个结果再乘法线矩阵（kernel/svm/tex_coord.h 的 svm_node_normal_map），
//                镜像时自然对称
//   backface     双面的带切线方板，法线贴图沿 U（红通道）偏，一块正面朝相机、一块转半圈让相机看背面：两块一样亮。Cycles 用没翻面的
//                切线框求法线贴图，背面命中时整个取反（svm_node_normal_map 的 is_backfacing）
//   mirror       同样的摆法换成同一网格的两个实例（切线由几何与贴图坐标现算）
//   reflection   法线贴图墙与平墙并排，粗糙度 0.35 的金属地面映着它们：漫反射墙的亮度与看的方向无关，地面倒影里两面墙之比
//                等于直接看的那个比。Cycles 每次求材质都算法线贴图，不分弹射次数（kernel/svm/tex_coord.h，shade_surface.h）
// 每一项渲 SEEDS 个种子，读数给均值与标准误（种子之间的散布）。
import { Buffer } from 'node:buffer';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { UPSTREAM, ensureUpstream } from './build.mjs';
import { bundle, renderSeeds } from './harness.mjs';

export const SEEDS = [1, 2, 3, 4];
const SIZE = { width: 160, height: 90 };
const head = `import { Color, DataTexture, DirectionalLight, Euler, InstancedMesh, Matrix4, Mesh, MeshPhysicalMaterial, PerspectiveCamera, PlaneGeometry, Quaternion, Scene, SkyColor, Vector3 } from "@threert/scene";`;
const options = () => JSON.stringify({ name: 'physics', ...SIZE, preset: 'cinematic', overrides: { native: { energyCompensation: 1, maxBounces: 8 } } });
const cam = (pos, target, fov = 30) => `const c = new PerspectiveCamera(${fov}, 16 / 9, 0.01, 1000);
  c.position.set(${pos});
  c.lookAt(${target});
  c.setManualExposure(0);
  scene.add(c);`;
// 切线空间里朝 +V 偏 TILT 的常数法线贴图（线性）
const TILT = 20;
const normalMap = `(() => {
  const s = Math.sin(${TILT} * Math.PI / 180), k = Math.cos(${TILT} * Math.PI / 180);
  const px = new Uint8Array(4 * 4 * 4);
  for (let i = 0; i < 16; i++) px.set([128, Math.round((s * 0.5 + 0.5) * 255), Math.round((k * 0.5 + 0.5) * 255), 255], i * 4);
  return new DataTexture(4, 4, px, "linear");
})()`;
/** 一张 4×4 的 PNG（RGBA8，每个像素同一个颜色） */
function png(rgba) {
  const chunk = (type, data) => {
    const b = Buffer.alloc(12 + data.length);
    b.writeUInt32BE(data.length, 0);
    b.write(type, 4, 'latin1');
    data.copy(b, 8);
    b.writeUInt32BE(zlib.crc32(b.subarray(4, 8 + data.length)), 8 + data.length);
    return b;
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(4, 0); ihdr.writeUInt32BE(4, 4); ihdr.set([8, 6, 0, 0, 0], 8);
  const rows = Buffer.concat(Array.from({ length: 4 }, () => Buffer.from([0, ...Array.from({ length: 4 }, () => rgba).flat()])));
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]);
}

/** 一块带切线（TANGENT，w = 1）与法线贴图的 1.8 m 方板（glTF，物体空间 XY 平面、法线 +Z），法线贴图同 normalMap（along 是 u 时改沿 U 偏），doubleSided 写进材质。场景里的模型路径
 *  要相对素材根目录（渲染时是上游的缓存），所以写进缓存里被忽略的 out/ 下；返回那个相对路径 */
export function tangentPanel({ along = 'v', doubleSided = false } = {}) {
  const s = Math.sin(TILT * Math.PI / 180), k = Math.cos(TILT * Math.PI / 180);
  const h = 0.9;
  const f32 = a => Buffer.from(new Float32Array(a).buffer);
  const parts = [f32([-h, -h, 0, h, -h, 0, h, h, 0, -h, h, 0]), f32(Array(4).fill([0, 0, 1]).flat()), f32([0, 1, 1, 1, 1, 0, 0, 0]), f32(Array(4).fill([1, 0, 0, 1]).flat()), Buffer.from(new Uint16Array([0, 1, 2, 0, 2, 3]).buffer), png(along === 'u' ? [Math.round((s * 0.5 + 0.5) * 255), 128, Math.round((k * 0.5 + 0.5) * 255), 255] : [128, Math.round((s * 0.5 + 0.5) * 255), Math.round((k * 0.5 + 0.5) * 255), 255])];
  const views = [], bin = [];
  let off = 0;
  for (const b of parts) {
    views.push({ buffer: 0, byteOffset: off, byteLength: b.length });
    const pad = Buffer.alloc((4 - (b.length % 4)) % 4);
    bin.push(b, pad);
    off += b.length + pad.length;
  }
  const doc = {
    asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [0] }], nodes: [{ name: 'panel', mesh: 0 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0, NORMAL: 1, TEXCOORD_0: 2, TANGENT: 3 }, indices: 4, material: 0 }] }],
    materials: [{ pbrMetallicRoughness: { baseColorFactor: [1, 1, 1, 1], metallicFactor: 0, roughnessFactor: 1 }, normalTexture: { index: 0 }, ...(doubleSided && { doubleSided: true }) }],
    textures: [{ source: 0 }], images: [{ bufferView: 5, mimeType: 'image/png' }],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 4, type: 'VEC3', min: [-h, -h, 0], max: [h, h, 0] },
      { bufferView: 1, componentType: 5126, count: 4, type: 'VEC3' },
      { bufferView: 2, componentType: 5126, count: 4, type: 'VEC2' },
      { bufferView: 3, componentType: 5126, count: 4, type: 'VEC4' },
      { bufferView: 4, componentType: 5123, count: 6, type: 'SCALAR' },
    ],
    buffers: [{ byteLength: off }], bufferViews: views,
  };
  let json = Buffer.from(JSON.stringify(doc));
  json = Buffer.concat([json, Buffer.alloc((4 - (json.length % 4)) % 4, 0x20)]);
  const body = Buffer.concat(bin);
  const head = Buffer.alloc(20);
  head.write('glTF', 0, 'latin1'); head.writeUInt32LE(2, 4); head.writeUInt32LE(28 + json.length + body.length, 8); head.writeUInt32LE(json.length, 12); head.write('JSON', 16, 'latin1');
  const tail = Buffer.alloc(8);
  tail.writeUInt32LE(body.length, 0); tail.write('BIN\0', 4, 'latin1');
  const rel = `out/beiming-physics/tangent-panel-${along}${doubleSided ? '-double' : ''}.glb`, file = path.join(UPSTREAM, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, Buffer.concat([head, json, tail, body]));
  return rel;
}

/** 两块带切线的法线贴图方板（glTF 模型），平放；右边那块镜像（缩放 x −1）。平行光同 mirrorScene */
function tangentMirrorScene() {
  const file = tangentPanel();
  return `${head.replace('import {', 'import { GLTFModel,')}
export default function () {
  const scene = new Scene();
  scene.environment = new SkyColor(0xffffff, 0);
  for (const [x, sx] of [[-1, 1], [1, -1]]) {
    const m = new GLTFModel(${JSON.stringify(file)});
    m.rotation.x = -Math.PI / 2;
    m.position.set(x, 0, 0);
    m.scale.set(sx, 1, 1);
    scene.add(m);
  }
  const sun = new DirectionalLight(0xffffff, Math.PI);
  sun.angularDiameter = 0;
  sun.position.set(0, 1, 1);
  scene.add(sun);
  ${cam('0, 4.5, 0.001', '0, 0, 0')}
  return { scene, camera: c, options: ${options()} };
}`;
}

/** 两块双面的带切线方板，法线贴图沿 U（红通道）偏：左边正面朝相机，右边绕竖轴转半圈、相机看到它的背面。平行光从右前方照。
 *  Cycles 对背面整个取反（svm_node_normal_map 的 is_backfacing）：转半圈的那块背面的法线与左边正面的完全相同，两块一样亮 */
function backfaceScene() {
  const file = tangentPanel({ along: 'u', doubleSided: true });
  return `${head.replace('import {', 'import { GLTFModel,')}
export default function () {
  const scene = new Scene();
  scene.environment = new SkyColor(0xffffff, 0);
  for (const [x, turn] of [[-1, 0], [1, Math.PI]]) {
    const m = new GLTFModel(${JSON.stringify(file)});
    m.position.set(x, 0, 0);
    m.rotation.y = turn;
    scene.add(m);
  }
  const sun = new DirectionalLight(0xffffff, Math.PI);
  sun.angularDiameter = 0;
  sun.position.set(1, 0, 1);
  scene.add(sun);
  ${cam('0, 0, 4.5', '0, 0, 0')}
  return { scene, camera: c, options: ${options()} };
}`;
}

const lambert = (map) => `new MeshPhysicalMaterial({ color: 0xffffff, roughness: 1, metalness: 0, specularIntensity: 0${map ? `, normalMap: ${normalMap}` : ''} })`;

/** 两份平放的法线贴图平面（同一个网格的两个实例），右边那份镜像；平行光从 +Z 斜照（镜像在 X 方向，不动它） */
function mirrorScene() {
  return `${head}
export default function () {
  const scene = new Scene();
  scene.environment = new SkyColor(0xffffff, 0);
  const copies = new InstancedMesh(new PlaneGeometry(1.8, 1.8), ${lambert(true)}, 2);
  const q = new Quaternion().setFromEuler(new Euler(-Math.PI / 2, 0, 0));
  copies.setMatrixAt(0, new Matrix4().compose(new Vector3(-1, 0, 0), q, new Vector3(1, 1, 1)));
  copies.setMatrixAt(1, new Matrix4().compose(new Vector3(1, 0, 0), q, new Vector3(-1, 1, 1)));
  scene.add(copies);
  const sun = new DirectionalLight(0xffffff, Math.PI);
  sun.angularDiameter = 0;
  sun.position.set(0, 1, 1);
  scene.add(sun);
  ${cam('0, 4.5, 0.001', '0, 0, 0')}
  return { scene, camera: c, options: ${options()} };
}`;
}

/** 两面竖墙（左边带法线贴图、右边平的）立在粗糙金属地面后面；平行光从正面斜上方照墙。上半幅直接看墙，下半幅看地面里的倒影 */
function reflectionScene() {
  return `${head}
export default function () {
  const scene = new Scene();
  scene.environment = new SkyColor(0xffffff, 0);
  for (const [x, map] of [[-1, true], [1, false]]) {
    const wall = new Mesh(new PlaneGeometry(1.9, 4), map ? ${lambert(true)} : ${lambert(false)});
    wall.position.set(x, 2, 0);
    scene.add(wall);
  }
  const floor = new Mesh(new PlaneGeometry(40, 40), new MeshPhysicalMaterial({ color: 0xffffff, roughness: 0.35, metalness: 1 }));
  floor.rotation.x = -Math.PI / 2;
  scene.add(floor);
  const sun = new DirectionalLight(0xffffff, Math.PI);
  sun.angularDiameter = 0;
  sun.position.set(0.3, 1, 1);
  scene.add(sun);
  ${cam('0, 0.6, 6', '0, 0.4, 0', 40)}
  return { scene, camera: c, options: ${options()} };
}`;
}

/** 区域 [u0, v0, u1, v1]（0 到 1，v 向下）里的平均亮度 */
const region = ([u0, v0, u1, v1]) => ({ px, w, h }) => {
  let s = 0, n = 0;
  for (let y = Math.floor(v0 * h); y < Math.ceil(v1 * h); y++) {
    for (let x = Math.floor(u0 * w); x < Math.ceil(u1 * w); x++) { s += 0.2126 * px[3 * (y * w + x)] + 0.7152 * px[3 * (y * w + x) + 1] + 0.0722 * px[3 * (y * w + x) + 2]; n++; }
  }
  return s / n;
};

export const CHECKS = {
  tangentMirror: { scene: tangentMirrorScene, spp: 64, read: { a: region([0.25, 0.4, 0.4, 0.6]), b: region([0.6, 0.4, 0.75, 0.6]) }, ratio: ({ a, b }) => b / a, want: () => 1, note: '带切线的模型：镜像那块 ÷ 原件' },
  backface: { scene: backfaceScene, spp: 64, read: { a: region([0.25, 0.4, 0.4, 0.6]), b: region([0.6, 0.4, 0.75, 0.6]) }, ratio: ({ a, b }) => b / a, want: () => 1, note: '双面板子背面 ÷ 正面（法线贴图沿切线偏）' },
  mirror: { scene: mirrorScene, spp: 64, read: { a: region([0.25, 0.4, 0.4, 0.6]), b: region([0.6, 0.4, 0.75, 0.6]) }, ratio: ({ a, b }) => b / a, want: () => 1, note: '镜像那份 ÷ 原件' },
  reflection: { scene: reflectionScene, spp: 1024, read: { da: region([0.3, 0.12, 0.42, 0.3]), db: region([0.58, 0.12, 0.7, 0.3]), ra: region([0.3, 0.75, 0.42, 0.88]), rb: region([0.58, 0.75, 0.7, 0.88]) }, ratio: ({ ra, rb }) => ra / rb, want: ({ da, db }) => da / db, note: '倒影里贴图墙 ÷ 平墙（标准答案：直接看的那个比）' },
};

const meanSe = xs => {
  const m = xs.reduce((s, x) => s + x, 0) / xs.length;
  return { mean: m, se: Math.sqrt(xs.reduce((s, x) => s + (x - m) ** 2, 0) / (xs.length - 1) / xs.length) };
};

/** 渲 names 里的几项，每项返回 { got: 均值±标准误, want: 标准答案（均值±标准误）, z, note, adapter } */
export async function measure(bin, names = Object.keys(CHECKS), { seeds = SEEDS, env = {} } = {}) {
  ensureUpstream({ allowFetch: false });
  // 一个场景渲一遍，读几个区域
  const jobs = [];
  for (const name of names) {
    const c = CHECKS[name];
    jobs.push({ tag: `physics-${name}`, game: await bundle(`physics-${name}`, c.scene()), spp: c.spp, read: img => Object.fromEntries(Object.entries(c.read).map(([k, f]) => [k, f(img)])) });
  }
  const { readings, adapter } = await renderSeeds(bin, seeds, jobs, env);
  return Object.fromEntries(names.map((name, k) => {
    const c = CHECKS[name];
    const got = meanSe(readings[k].map(c.ratio)), want = meanSe(readings[k].map(c.want));
    const se = Math.hypot(got.se, want.se);
    return [name, { got, want, z: se > 0 ? (got.mean - want.mean) / se : (got.mean === want.mean ? 0 : Infinity), note: c.note, adapter }];
  }));
}
