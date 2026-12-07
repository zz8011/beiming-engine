#!/usr/bin/env node
// 北冥 · 不含外部资产的程序化棚拍参考包场景写出器：确定地生成两份符合场景包契约（scene-pack/0.1）的
// 纯程序化场景包，供第 5 级制作 Cycles 参考包与同帧两遍（rerender.mjs）核对使用（第 5 级的判级工具已随 P2-S4b 删除）。
//   studio-still   第 5 级棚拍静帧（1 帧）：镜面金属地面、漫反射背板、多材质球（光滑金属、粗糙金属、光滑/粗糙电介质）、
//                  倒角节点方块、遮蔽勾线双块、镜像不对称楔块、自发光灯条，以及四组矩形面光（key/fill/rim/top）。
//   studio-motion  多帧棚拍动态包（默认 25 帧）：在同套程序化几何与材质上加入物体平移/旋转与相机微移，
//                  中间帧同时覆盖非零 motion、镜像实例、图案节点、自发光、四组分灯组与八个光路通道。
//   node beiming/sources/core/chassis/refpack-studio.mjs --out <目录> [--only still|motion|all] [--frames 25]
//       [--width 640 --height 360] [--samples 1024] [--seeds 16] [--converged 16384,16] [--force]
import console from 'node:console';
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { runMain, usage } from './passes-exr.mjs';
import { packDigest } from './rerender.mjs';
import { IDENTITY, scaleThenTranslate, translate, writePack } from './scenepack.mjs';

const UNITS = { meter: 1, up: 'Y', hand: 'right' };
const SOURCE = { exporter: 'chassis/refpack-studio@0.1', blender: '5.2.3', sha256: '0'.repeat(64) };
const meshEntry = (m) => ({ name: m.name, tris: m.indices.length / 3, attrs: ['position', 'cornerNormal'] });

/** 物理参考与生产参考两套 Cycles 口径（与第 5 级门禁口径一致） */
export const STUDIO_L5_PROFILES = {
  physical: {
    clamp: { direct: 0, indirect: 0 },
    filterGlossy: 0,
    bounces: { max: 12, diffuse: 4, glossy: 4, transmission: 12 },
  },
  production: {
    clamp: { direct: 0, indirect: 10 },
    filterGlossy: 1,
    bounces: { max: 12, diffuse: 4, glossy: 4, transmission: 12 },
  },
};

// ------------------------------------------------------------------------------------------------ 向量与矩阵（列主序）

const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const norm = (v) => {
  const l = Math.hypot(v[0], v[1], v[2]);
  return [v[0] / l, v[1] / l, v[2] / l];
};

/** 绕 y 轴转 a 弧度，再平移到 (x, y, z) */
export function rotY(a, x = 0, y = 0, z = 0) {
  const c = Math.cos(a), s = Math.sin(a);
  return [c, 0, -s, 0, 0, 1, 0, 0, s, 0, c, 0, x, y, z, 1];
}

/** 右手系 -Z 朝向 target 的变换矩阵（相机与面光共用） */
export function lookAt(eye, target, up = [0, 1, 0]) {
  const fwd = norm(sub(target, eye));
  const z = [-fwd[0], -fwd[1], -fwd[2]];
  const x = norm(cross(fwd, up));
  const y = cross(z, x);
  return [x[0], x[1], x[2], 0, y[0], y[1], y[2], 0, z[0], z[1], z[2], 0, eye[0], eye[1], eye[2], 1];
}

// ------------------------------------------------------------------------------------------------ 程序化网格

/** 按给定多边形（顶点已按逆时针朝外排列）拼出硬边封闭网格，每面自带精确平面法线 */
function solidFaces(name, faces) {
  const positions = [], normals = [], indices = [];
  for (const pts of faces) {
    const n = norm(cross(sub(pts[1], pts[0]), sub(pts[2], pts[0])));
    const base = positions.length / 3;
    for (const p of pts) { positions.push(p[0], p[1], p[2]); normals.push(n[0], n[1], n[2]); }
    for (let i = 1; i + 1 < pts.length; i++) indices.push(base, base + i, base + i + 1);
  }
  return { name, positions, normals, indices };
}

/** 居中硬边长方体（半长 hx、hy、hz，24 顶点、12 三角形） */
export function boxMesh(name, hx, hy, hz) {
  return solidFaces(name, [
    [[-hx, -hy, hz], [hx, -hy, hz], [hx, hy, hz], [-hx, hy, hz]],
    [[hx, -hy, -hz], [-hx, -hy, -hz], [-hx, hy, -hz], [hx, hy, -hz]],
    [[hx, -hy, hz], [hx, -hy, -hz], [hx, hy, -hz], [hx, hy, hz]],
    [[-hx, -hy, -hz], [-hx, -hy, hz], [-hx, hy, hz], [-hx, hy, -hz]],
    [[-hx, hy, hz], [hx, hy, hz], [hx, hy, -hz], [-hx, hy, -hz]],
    [[-hx, -hy, -hz], [hx, -hy, -hz], [hx, -hy, hz], [-hx, -hy, hz]],
  ]);
}

/** 非对称斜顶楔块（封闭六面体，便于镜像实例校验法线与绕序） */
export function wedgeMesh(name = 'wedge') {
  const b0 = [-0.13, -0.18, 0.13], b1 = [0.13, -0.18, 0.13], b2 = [0.13, -0.18, -0.13], b3 = [-0.13, -0.18, -0.13];
  const t0 = [-0.13, 0.10, 0.06], t1 = [0.07, 0.18, 0.02], t2 = [0.13, 0.18, -0.13], t3 = [-0.13, 0.14, -0.13];
  return solidFaces(name, [
    [b0, b1, t1, t0],
    [b2, b3, t3, t2],
    [b1, b2, t2, t1],
    [b3, b0, t0, t3],
    [t0, t1, t2, t3],
    [b3, b2, b1, b0],
  ]);
}

/** 光滑 UV 球（无极点零面积退化三角形，精确解析法线） */
export function sphereMesh(name = 'sphere', radius = 0.24, segU = 48, segV = 24) {
  const positions = [0, radius, 0], normals = [0, 1, 0], indices = [];
  for (let v = 1; v < segV; v++) {
    const phi = (Math.PI * v) / segV, sp = Math.sin(phi), cp = Math.cos(phi);
    for (let u = 0; u < segU; u++) {
      const th = (2 * Math.PI * u) / segU, nx = sp * Math.cos(th), nz = sp * Math.sin(th);
      positions.push(radius * nx, radius * cp, radius * nz);
      normals.push(nx, cp, nz);
    }
  }
  const bot = positions.length / 3;
  positions.push(0, -radius, 0);
  normals.push(0, -1, 0);
  const ring = (v, u) => 1 + (v - 1) * segU + (u % segU);
  for (let u = 0; u < segU; u++) indices.push(0, ring(1, u + 1), ring(1, u));
  for (let v = 1; v < segV - 1; v++) {
    for (let u = 0; u < segU; u++) {
      const a = ring(v, u), b = ring(v, u + 1), c = ring(v + 1, u + 1), d = ring(v + 1, u);
      indices.push(a, b, d, b, c, d);
    }
  }
  for (let u = 0; u < segU; u++) indices.push(bot, ring(segV - 1, u), ring(segV - 1, u + 1));
  return { name, positions, normals, indices };
}

/** 水平棚拍地面（y = 0，朝 +Y）与立式背板（z = -1.45，朝 +Z） */
function stageMeshes() {
  const floor = { name: 'floor', positions: [-5, 0, 5, 5, 0, 5, 5, 0, -5, -5, 0, -5], normals: [0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0], indices: [0, 1, 2, 0, 2, 3] };
  const backdrop = { name: 'backdrop', positions: [-1.35, 0, -1.45, 1.35, 0, -1.45, 1.35, 1.05, -1.45, -1.35, 1.05, -1.45], normals: [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1], indices: [0, 1, 2, 0, 2, 3] };
  return [floor, backdrop, sphereMesh('sphere', 0.24, 48, 24), boxMesh('cube', 0.15, 0.15, 0.15), wedgeMesh('wedge'), boxMesh('panel', 0.11, 0.36, 0.015)];
}

// ------------------------------------------------------------------------------------------------ 材质、灯光与构图

const MATERIALS = [
  { name: 'mirror_floor', closure: 'surface', params: { baseColor: [0.62, 0.64, 0.68], metallic: 1, roughness: 0.15 } },
  { name: 'studio_backdrop', closure: 'surface', params: { baseColor: [0.28, 0.29, 0.32], metallic: 0, roughness: 0.78 } },
  { name: 'gold_metal', closure: 'surface', params: { baseColor: [0.92, 0.70, 0.30], metallic: 1, roughness: 0.18 } },
  { name: 'rough_metal', closure: 'surface', params: { baseColor: [0.78, 0.81, 0.86], metallic: 1, roughness: 0.44 } },
  { name: 'glossy_red', closure: 'surface', params: { baseColor: [0.72, 0.12, 0.09], metallic: 0, roughness: 0.16 } },
  { name: 'rough_blue', closure: 'surface', params: { baseColor: [0.16, 0.44, 0.76], metallic: 0, roughness: 0.68 } },
  {
    name: 'bevel_ceramic', closure: 'surface', params: { baseColor: [0.64, 0.63, 0.61], metallic: 0, roughness: 0.24 },
    pattern: [{ node: 'bevel', radius: 0.012, samples: 4, out: 'normal' }],
  },
  {
    name: 'ao_lined', closure: 'surface', params: { baseColor: [0.03, 0.03, 0.035], metallic: 0, roughness: 0.52 },
    pattern: [
      { node: 'ao', distance: 0.038, samples: 8, onlyLocal: false, out: 'ao' },
      { node: 'smoothstep', in: 'ao', edges: [0.45, 0.90], out: 'line' },
      { node: 'mix', by: 'line', set: { baseColor: [0.68, 0.67, 0.65], roughness: 0.40 } },
    ],
  },
  { name: 'emissive_bar', closure: 'surface', params: { baseColor: [0, 0, 0], metallic: 0, roughness: 1, emissionColor: [1.0, 0.76, 0.42], emissionStrength: 5 } },
  { name: 'wedge_metal', closure: 'surface', params: { baseColor: [0.64, 0.68, 0.75], metallic: 0.85, roughness: 0.25 } },
];

const LIGHT_SPECS = [
  { name: 'key', type: 'area-rect', size: [0.85, 0.65], watts: 22, color: [1.0, 0.96, 0.90], visibleToCamera: false, group: 'key', pos: [1.55, 1.85, 1.35] },
  { name: 'fill', type: 'area-rect', size: [1.0, 0.75], watts: 14, color: [0.82, 0.90, 1.0], visibleToCamera: false, group: 'fill', pos: [-1.75, 1.15, 1.45] },
  { name: 'rim', type: 'area-rect', size: [0.85, 0.30], watts: 20, color: [1.0, 0.88, 0.74], visibleToCamera: false, group: 'rim', pos: [-1.15, 1.55, -0.98] },
  { name: 'top', type: 'area-rect', size: [0.95, 0.45], watts: 16, color: [0.94, 0.97, 1.0], visibleToCamera: false, group: 'top', pos: [0.15, 2.10, 0.05] },
];

const ROWS = [
  [0, 0, 1, 0],  // floor
  [1, 1, 2, 0],  // backdrop
  [2, 2, 3, 0],  // sphere_gold
  [2, 3, 4, 0],  // sphere_rough_metal
  [2, 4, 5, 0],  // sphere_glossy_red
  [2, 5, 6, 0],  // sphere_rough_blue
  [3, 6, 7, 0],  // bevel_block
  [3, 7, 8, 0],  // ao_block_a
  [3, 7, 9, 0],  // ao_block_b
  [4, 9, 10, 0], // wedge_left
  [4, 9, 11, 1], // wedge_right（镜像实例）
  [5, 8, 12, 0], // emissive_bar
];

const NAMES = [
  'floor', 'backdrop', 'sphere_gold', 'sphere_rough_metal', 'sphere_glossy_red', 'sphere_rough_blue',
  'bevel_block', 'ao_block_a', 'ao_block_b', 'wedge_left', 'wedge_right', 'emissive_bar',
];

function buildStudioSpec({ id, count, motion }) {
  const meshes = stageMeshes();
  const aim = [0.0, 0.24, -0.15];
  const lights = LIGHT_SPECS.map(({ pos, ...l }) => l);
  const lightMats = LIGHT_SPECS.flatMap((l) => lookAt(l.pos, aim, l.name === 'top' ? [0, 0, -1] : [0, 1, 0]));
  const mid = Math.floor(count / 2);
  const instances = [], camera = [], frameLights = [];
  for (let k = 0; k < count; k++) {
    const dt = motion ? (k - mid) : 0;
    instances.push(
      ...IDENTITY,
      ...IDENTITY,
      ...translate(-0.78, 0.24, -0.34 + 0.014 * dt),
      ...translate(0.78, 0.24, -0.34 - 0.014 * dt),
      ...translate(-0.28, 0.24, -0.44 + 0.008 * dt),
      ...scaleThenTranslate(0.90, 0.90, 0.90, 0.26, 0.216, -0.44 - 0.008 * dt),
      ...rotY(0.48 + 0.06 * dt, 0.0, 0.15, 0.34),
      ...scaleThenTranslate(0.75, 0.95, 0.75, -0.78, 0.1425, 0.26),
      ...scaleThenTranslate(0.75, 0.68, 0.75, -0.55, 0.102, 0.26),
      ...scaleThenTranslate(0.78, 0.78, 0.78, 0.56, 0.1404 + 0.004 * dt, 0.24),
      ...scaleThenTranslate(-0.78, 0.78, 0.78, 0.82, 0.1404 + 0.004 * dt, 0.24),
      ...rotY(0.38, -1.14, 0.38, -0.68),
    );
    camera.push(...lookAt([0.025 * dt, 1.24, 2.58 - 0.012 * dt], [0.0, 0.24, -0.12]), 0.58);
    frameLights.push(...lightMats);
  }
  const manifest = {
    format: 'scene-pack/0.1',
    id,
    units: UNITS,
    geometry: { file: 'geometry.glb', meshes: meshes.map(meshEntry) },
    instances: { file: 'instances.u32', shape: [ROWS.length, 4], names: NAMES, class: NAMES.map(() => 'part') },
    materials: MATERIALS,
    lights,
    world: { color: [0.025, 0.030, 0.042], visibleToCamera: true },
    camera: { type: 'persp', near: 0.05, far: 50 },
    frames: {
      count,
      instances: { file: 'frames/instances.f32', shape: [count, ROWS.length, 16], fields: ['mat16'] },
      camera: { file: 'frames/camera.f32', shape: [count, 17], fields: ['mat16', 'fovY'] },
      lights: { file: 'frames/lights.f32', shape: [count, lights.length, 16], fields: ['mat16'] },
    },
    source: SOURCE,
  };
  return { manifest, meshes, rows: ROWS, tables: { instances, camera, lights: frameLights } };
}

/** 允许的参数范围（全部须为安全整数，防内存爆分配与非法参数） */
export const STUDIO_LIMITS = {
  frames: [2, 10000],
  width: [1, 16384],
  height: [1, 16384],
  samples: [1, 1048576],
  seeds: [1, 1024],
  convergedSamples: [1, 1048576],
  convergedParts: [1, 1024],
};

function checkIntRange(name, n, [min, max]) {
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    throw usage(`${name} 须为 ${min} 到 ${max} 的安全整数，收到 ${n}`);
  }
  return n;
}

function parseStrictInt(name, raw, range) {
  if (typeof raw !== 'string' || !/^\d+$/.test(raw)) throw usage(`${name} 须为正整数，收到 ${raw}`);
  return checkIntRange(name, Number(raw), range);
}

function existsPath(p) {
  try { fs.lstatSync(p); return true; } catch (e) { if (e.code === 'ENOENT') return false; throw e; }
}

/** 校验整次写出参数（首次触盘前一次性完成，避免半截写盘破坏目录） */
export function validateStudioOptions({ only = 'all', frames = 25, size = [640, 360], samples = 1024, seeds = 16, converged = [16384, 16], force = false } = {}) {
  if (!['all', 'still', 'motion'].includes(only)) throw usage(`--only 只认 all、still、motion，收到 ${only}`);
  if (typeof force !== 'boolean') throw usage('force 须为布尔值');
  if (only !== 'still') checkIntRange('--frames', frames, STUDIO_LIMITS.frames);
  else checkIntRange('--frames', frames, [1, STUDIO_LIMITS.frames[1]]);
  if (!Array.isArray(size) || size.length !== 2) throw usage('size 须为 [width, height]');
  checkIntRange('--width', size[0], STUDIO_LIMITS.width);
  checkIntRange('--height', size[1], STUDIO_LIMITS.height);
  checkIntRange('--samples', samples, STUDIO_LIMITS.samples);
  checkIntRange('--seeds', seeds, STUDIO_LIMITS.seeds);
  if (!Array.isArray(converged) || converged.length !== 2) throw usage('--converged 写法为 <总采样>,<份数>');
  checkIntRange('--converged 总采样', converged[0], STUDIO_LIMITS.convergedSamples);
  checkIntRange('--converged 份数', converged[1], STUDIO_LIMITS.convergedParts);
  if (converged[0] < converged[1]) {
    throw usage(`--converged 总采样（${converged[0]}）不能小于份数（${converged[1]}）`);
  }
  return { only, frames, size: [size[0], size[1]], samples, seeds, converged: [converged[0], converged[1]], force };
}

/** 第 5 级程序化棚拍静帧包（1 帧，零外部资产） */
export function studioStillPack() {
  return buildStudioSpec({ id: 'pack:studio-still@1', count: 1, motion: false });
}

/** 多帧程序化棚拍动态包（默认 25 帧，覆盖非零 motion 与全部通道） */
export function studioMotionPack(count = 25) {
  checkIntRange('动态包帧数', count, STUDIO_LIMITS.frames);
  return buildStudioSpec({ id: 'pack:studio-motion@1', count, motion: true });
}

/** 第 5 级参考包作业表（供标准答案机按物理参考与生产参考两套配置出参考包） */
export function studioL5Jobs({ size = [640, 360], samples = 1024, seeds = 16, converged = [16384, 16] } = {}) {
  const v = validateStudioOptions({ only: 'still', size, samples, seeds, converged });
  return {
    size: v.size,
    samples: v.samples,
    seeds: v.seeds,
    converged: v.converged,
    jobs: ['physical', 'production'].map((profile) => ({
      id: `studio-still-${profile}`,
      pack: 'studio-still',
      frame: 0,
      profile,
      settings: STUDIO_L5_PROFILES[profile],
    })),
  };
}

/** 写出场景包与第 5 级作业表到 root，返回各包目录与内容摘要；先校验全部参数、加目录发布锁并暂存完整后再替换 */
export function writeStudioPacks(root, options = {}) {
  if (typeof root !== 'string' || !root.trim()) throw usage('缺有效输出目录');
  const { only, frames, size, samples, seeds, converged, force } = validateStudioOptions(options);
  const wantStill = only === 'all' || only === 'still';
  const wantMotion = only === 'all' || only === 'motion';

  // 先在内存中构好全部请求产物，写盘前排除规格错误
  const stillSpec = wantStill ? studioStillPack() : null;
  const jobsText = wantStill ? `${JSON.stringify(studioL5Jobs({ size, samples, seeds, converged }), null, 2)}\n` : null;
  const motionSpec = wantMotion ? studioMotionPack(frames) : null;

  const packsRoot = path.join(root, 'scene-packs');
  const rootExisted = existsPath(root);
  if (rootExisted && !fs.statSync(root).isDirectory()) throw new Error(`输出路径不是目录：${root}`);
  if (existsPath(packsRoot) && !fs.statSync(packsRoot).isDirectory()) throw new Error(`场景包父路径不是目录：${packsRoot}`);

  const stillDir = path.join(packsRoot, 'studio-still');
  const motionDir = path.join(packsRoot, 'studio-motion');
  const jobsFile = path.join(root, 'l5-jobs.json');
  const targets = [
    ...(wantStill ? [stillDir, jobsFile] : []),
    ...(wantMotion ? [motionDir] : []),
  ];
  const preExisting = targets.filter(existsPath);
  if (!force && preExisting.length) {
    throw Object.assign(new Error(`目标已存在，拒绝覆盖（如需覆盖请传 --force）：${preExisting.join('、')}`), { code: 'EEXIST' });
  }

  if (!rootExisted) fs.mkdirSync(root, { recursive: true });
  const lockPath = path.join(root, '.refpack-studio.lock');
  let lockFd = null;
  let stageDir = null;
  let backupDir = null;
  let preserveBackup = false;
  let packsExisted = false;
  let committed = false;
  try {
    try {
      lockFd = fs.openSync(lockPath, 'wx');
    } catch (e) {
      if (e.code === 'EEXIST') {
        throw Object.assign(new Error(`输出目录正在被其他进程写入或存在未释放锁文件：${lockPath}`), { code: 'EEXIST', lockPath });
      }
      throw e;
    }

    // 持锁后再次核对父路径与目标占用，串行化检查与提交
    packsExisted = existsPath(packsRoot);
    if (packsExisted && !fs.statSync(packsRoot).isDirectory()) throw new Error(`场景包父路径不是目录：${packsRoot}`);
    const existing = targets.filter(existsPath);
    if (!force && existing.length) {
      throw Object.assign(new Error(`目标已存在，拒绝覆盖（如需覆盖请传 --force）：${existing.join('、')}`), { code: 'EEXIST' });
    }

    stageDir = fs.mkdtempSync(path.join(root, '.refpack-studio-stage-'));
    const out = {};
    const plan = [];
    if (wantStill) {
      const stagedStill = path.join(stageDir, 'studio-still');
      writePack(stagedStill, stillSpec);
      const stagedJobs = path.join(stageDir, 'l5-jobs.json');
      fs.writeFileSync(stagedJobs, jobsText);
      out.still = { dir: stillDir, id: 'pack:studio-still@1', contentSha256: packDigest(stagedStill) };
      out.jobsFile = jobsFile;
      plan.push({ staged: stagedStill, target: stillDir, backupName: 'studio-still', kind: 'dir' });
      plan.push({ staged: stagedJobs, target: jobsFile, backupName: 'l5-jobs.json', kind: 'file', text: jobsText });
    }
    if (wantMotion) {
      const stagedMotion = path.join(stageDir, 'studio-motion');
      writePack(stagedMotion, motionSpec);
      out.motion = { dir: motionDir, id: 'pack:studio-motion@1', contentSha256: packDigest(stagedMotion) };
      plan.push({ staged: stagedMotion, target: motionDir, backupName: 'studio-motion', kind: 'dir' });
    }

    if (!packsExisted) fs.mkdirSync(packsRoot, { recursive: true });
    const moved = [];
    try {
      for (const item of plan) {
        if (!force) {
          if (existsPath(item.target)) {
            throw Object.assign(new Error(`目标已存在，拒绝覆盖（如需覆盖请传 --force）：${item.target}`), { code: 'EEXIST' });
          }
          const entry = { target: item.target, backup: null, placed: false };
          moved.push(entry);
          if (item.kind === 'file') fs.writeFileSync(item.target, item.text, { flag: 'wx' });
          else fs.renameSync(item.staged, item.target);
          entry.placed = true;
          continue;
        }
        let backup = null;
        if (existsPath(item.target)) {
          if (!backupDir) backupDir = fs.mkdtempSync(path.join(root, '.refpack-studio-backup-'));
          backup = path.join(backupDir, item.backupName);
          fs.renameSync(item.target, backup);
        }
        const entry = { target: item.target, backup, placed: false };
        moved.push(entry);
        fs.renameSync(item.staged, item.target);
        entry.placed = true;
      }
      committed = true;
      return out;
    } catch (err) {
      const rollbackFailures = [];
      for (const entry of moved.reverse()) {
        if (entry.placed) {
          try {
            fs.rmSync(entry.target, { recursive: true, force: true });
          } catch (rbErr) {
            rollbackFailures.push(`清理新目标 ${entry.target} 失败：${rbErr.message}`);
            if (entry.backup && existsPath(entry.backup)) preserveBackup = true;
            continue;
          }
        }
        if (entry.backup && existsPath(entry.backup)) {
          try {
            fs.renameSync(entry.backup, entry.target);
          } catch (rbErr) {
            preserveBackup = true;
            rollbackFailures.push(`恢复旧目标 ${entry.target} 失败（备份保留于 ${entry.backup}）：${rbErr.message}`);
          }
        }
      }
      if (rollbackFailures.length) {
        const wrapped = new Error(`替换目标失败（${err.message}），回滚未完成，旧目标备份已保留于 ${backupDir}：${rollbackFailures.join('；')}`);
        wrapped.cause = err;
        wrapped.backupDir = backupDir;
        throw wrapped;
      }
      throw err;
    }
  } finally {
    if (stageDir) { try { fs.rmSync(stageDir, { recursive: true, force: true }); } catch { /* 忽略暂存清理错误 */ } }
    if (backupDir && !preserveBackup) { try { fs.rmSync(backupDir, { recursive: true, force: true }); } catch { /* 忽略备份清理错误 */ } }
    if (lockFd !== null) {
      try { fs.closeSync(lockFd); } catch { /* 忽略关闭错误 */ }
      try { fs.rmSync(lockPath, { force: true }); } catch { /* 忽略删锁错误 */ }
    }
    if (!committed) {
      try { if (!packsExisted && existsPath(packsRoot) && !fs.readdirSync(packsRoot).length) fs.rmdirSync(packsRoot); } catch { /* 忽略清理错误 */ }
      try { if (!rootExisted && existsPath(root) && !fs.readdirSync(root).length) fs.rmdirSync(root); } catch { /* 忽略清理错误 */ }
    }
  }
}

export function main(argv) {
  const { values: o } = parseArgs({
    args: argv,
    options: {
      ...Object.fromEntries(['out', 'only', 'frames', 'width', 'height', 'samples', 'seeds', 'converged'].map((k) => [k, { type: 'string' }])),
      force: { type: 'boolean' },
    },
  });
  if (!o.out) throw usage('缺 --out <目录>');
  const only = o.only ?? 'all';
  if (!['all', 'still', 'motion'].includes(only)) throw usage(`--only 只认 all、still、motion，收到 ${only}`);
  const framesRange = only === 'still' ? [1, STUDIO_LIMITS.frames[1]] : STUDIO_LIMITS.frames;
  const frames = o.frames === undefined ? 25 : parseStrictInt('--frames', o.frames, framesRange);
  const width = o.width === undefined ? 640 : parseStrictInt('--width', o.width, STUDIO_LIMITS.width);
  const height = o.height === undefined ? 360 : parseStrictInt('--height', o.height, STUDIO_LIMITS.height);
  const samples = o.samples === undefined ? 1024 : parseStrictInt('--samples', o.samples, STUDIO_LIMITS.samples);
  const seeds = o.seeds === undefined ? 16 : parseStrictInt('--seeds', o.seeds, STUDIO_LIMITS.seeds);
  const convParts = (o.converged ?? '16384,16').split(',');
  if (convParts.length !== 2) throw usage('--converged 写法为 <总采样>,<份数>');
  const converged = [
    parseStrictInt('--converged 总采样', convParts[0], STUDIO_LIMITS.convergedSamples),
    parseStrictInt('--converged 份数', convParts[1], STUDIO_LIMITS.convergedParts),
  ];
  const res = writeStudioPacks(path.resolve(o.out), {
    only,
    frames,
    size: [width, height],
    samples,
    seeds,
    converged,
    force: Boolean(o.force),
  });
  console.log(JSON.stringify(res, null, 2));
  return 0;
}

runMain(import.meta.url, main);
