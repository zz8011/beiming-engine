#!/usr/bin/env node
// 北冥 · 网格整备压力评测：用固定种子程序化生成一批带各种毛病的网格，逐个走北冥现有的整备步骤，
// 统计每一步的通过、未达标、报错、跳过次数，失败原因分布和耗时分布。
//
//   node tools/eval/stress.mjs [--count <个数>] [--seed <种子>] [--cond-pipe <管线代码>] [--strict] [--json]
//
// 导出：
//   FAMILIES、SHAPES、ALLOWED_FAILURES  缺陷族、基本形、哪些族在哪些步骤失败是预期的（都冻结）。
//   makeStressCase(seed, index) → { index, family, shape, mesh }，同一 (seed, index) 逐位相同。
//   conditionMesh(mesh) → 纯 JS 整备链（焊接、修非流形、留最大块、定向、补洞、再定向）之后的网格。
//   meshToGlb(mesh, hulls = []) → 含主网格和碰撞凸包节点的最小合规 GLB 字节。
//   STEPS  冻结的步骤表，每项 { name, from, run, only }；run(c) 返回 true（通过）或字符串（未达标原因）。
//   runStressCase(cs) → { steps: { 步骤名: { outcome, detail } }, ms: { 步骤名: 毫秒 } }。
//   runStress({ count, seed, condPipe, cond, spawn }) → 报告（schema beiming.eval-stress/1）。
//   stressVerdict(report) → 有不该失败的失败时返回 CliError，否则 null。
//   command  供 runCli 使用的命令声明。
// 退出码：0 跑完（--strict 时还要求没有不该失败的失败）· 2 用法错误 · 3 外置整备工具不在或核对不过 · 4 --strict 下有不该失败的失败。
// 计时只进报告的 timing，不进任何判定；同样的参数跑两次，除 timing 外输出逐位相同。

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mulberry } from '../../engine/core/math.js';
import { buildBvh, countSelfIntersections, makeMesh, meshStats } from '../../engine/form/bvh.js';
import { fairPositions } from '../../engine/form/fair.js';
import { decomposeConvexHulls } from '../../engine/form/hull.js';
import { computePhysicsReport } from '../../engine/form/physics.js';
import { fillHoles, fixNormals, pruneComponents, repairNonManifold, topologyStats, weld } from '../../engine/form/repair.js';
import { localRemesh, quadRetopo } from '../../engine/form/retopo.js';
import { subdivideLoop } from '../../engine/form/subdiv.js';
import { atlasMetrics, buildAtlas } from '../../engine/form/uv.js';
import { voxelRemesh } from '../../engine/form/voxel.js';
import { processOne } from '../../engine/native/bridge/batch.mjs';
import { QUANT_EXT, packGlb, quantizeGlb } from '../../engine/native/bridge/quantize.mjs';
import { validateGLBBuffer } from '../../engine/native/bridge/validate.mjs';
import { resolveCond, runCond } from '../../engine/native/cond-cli.mjs';
import { CliError, defineCommand, isMain, runCli } from '../../core/foundation/cli.mjs';
import { redactLocalPaths } from './lib/paths.mjs';

export const FAMILIES = Object.freeze(['clean', 'holes', 'flipped', 'nonmanifold', 'degenerate', 'debris', 'soup', 'selfx', 'scan']);
export const SHAPES = Object.freeze(['box', 'sphere', 'torus', 'cylinder']);
// 整备链不修自交，结构检查要求自交为 0，量化跟着结构检查走：自交族在这五步不通过是预期的。
export const ALLOWED_FAILURES = Object.freeze({ selfx: Object.freeze(['topology', 'subdiv', 'remesh', 'glb', 'quantize']) });

const SKIPPED_KEY = '前一步没有结果';
const r2 = x => Math.round(x * 100) / 100;

// ── 四种基本形：verts、tris 都是普通数组，坐标以原点为中心 ──

function box(sx, sy, sz, n) {
  const verts = [], tris = [], ids = new Map();
  const id = c => {
    const key = c.join(',');
    if (!ids.has(key)) {
      ids.set(key, ids.size);
      verts.push((c[0] / n - 0.5) * sx, (c[1] / n - 0.5) * sy, (c[2] / n - 0.5) * sz);
    }
    return ids.get(key);
  };
  for (const [axis, value, ua, va] of [[0, n, 1, 2], [0, 0, 2, 1], [1, n, 2, 0], [1, 0, 0, 2], [2, n, 0, 1], [2, 0, 1, 0]]) {
    const p = (u, v) => { const c = [0, 0, 0]; c[axis] = value; c[ua] = u; c[va] = v; return id(c); };
    for (let b = 0; b < n; b++) for (let a = 0; a < n; a++) {
      const q0 = p(a, b), q1 = p(a + 1, b), q2 = p(a + 1, b + 1), q3 = p(a, b + 1);
      tris.push(q0, q1, q2, q0, q2, q3);
    }
  }
  return { verts, tris };
}

function sphere(level, r) {
  const t = (1 + Math.sqrt(5)) / 2, verts = [];
  const add = (x, y, z) => { const l = Math.hypot(x, y, z); verts.push(x / l, y / l, z / l); return verts.length / 3 - 1; };
  for (const [x, y, z] of [[-1, t, 0], [1, t, 0], [-1, -t, 0], [1, -t, 0], [0, -1, t], [0, 1, t], [0, -1, -t], [0, 1, -t],
    [t, 0, -1], [t, 0, 1], [-t, 0, -1], [-t, 0, 1]]) add(x, y, z);
  let faces = [[0, 11, 5], [0, 5, 1], [0, 1, 7], [0, 7, 10], [0, 10, 11], [1, 5, 9], [5, 11, 4], [11, 10, 2], [10, 7, 6], [7, 1, 8],
    [3, 9, 4], [3, 4, 2], [3, 2, 6], [3, 6, 8], [3, 8, 9], [4, 9, 5], [2, 4, 11], [6, 2, 10], [8, 6, 7], [9, 8, 1]];
  for (let l = 0; l < level; l++) {
    const mids = new Map();
    const mid = (i, j) => {
      const key = Math.min(i, j) + ',' + Math.max(i, j);
      if (!mids.has(key)) {
        mids.set(key, add((verts[3 * i] + verts[3 * j]) / 2, (verts[3 * i + 1] + verts[3 * j + 1]) / 2, (verts[3 * i + 2] + verts[3 * j + 2]) / 2));
      }
      return mids.get(key);
    };
    const next = [];
    for (const [a, b, c] of faces) {
      const ab = mid(a, b), bc = mid(b, c), ca = mid(c, a);
      next.push([a, ab, ca], [b, bc, ab], [c, ca, bc], [ab, bc, ca]);
    }
    faces = next;
  }
  return { verts: verts.map(v => v * r), tris: faces.flat() };
}

function torus(R, r, m, n) {
  const verts = [], tris = [];
  for (let i = 0; i < m; i++) for (let j = 0; j < n; j++) {
    const u = 2 * Math.PI * i / m, w = 2 * Math.PI * j / n;
    verts.push((R + r * Math.cos(w)) * Math.cos(u), r * Math.sin(w), (R + r * Math.cos(w)) * Math.sin(u));
  }
  const id = (i, j) => (i % m) * n + (j % n);
  for (let i = 0; i < m; i++) for (let j = 0; j < n; j++) {
    const a = id(i, j), b = id(i + 1, j), c = id(i + 1, j + 1), d = id(i, j + 1);
    tris.push(a, c, b, a, d, c);
  }
  return { verts, tris };
}

function cylinder(r, h, n) {
  const verts = [0, -h / 2, 0, 0, h / 2, 0], tris = [];
  for (let i = 0; i < n; i++) {
    const a = 2 * Math.PI * i / n;
    verts.push(r * Math.cos(a), -h / 2, r * Math.sin(a), r * Math.cos(a), h / 2, r * Math.sin(a));
  }
  for (let i = 0; i < n; i++) {
    const b0 = 2 + 2 * i, t0 = b0 + 1, b1 = 2 + 2 * ((i + 1) % n), t1 = b1 + 1;
    tris.push(b0, t0, t1, b0, t1, b1, 0, b0, b1, 1, t1, t0);
  }
  return { verts, tris };
}

// ── 缺陷注入：直接改 { verts, tris } 的数组 ──

const P = (g, i) => [g.verts[3 * i], g.verts[3 * i + 1], g.verts[3 * i + 2]];

function punch(g, k) {
  const T = g.tris.length / 3, drop = new Set();
  for (let j = 0; j < k; j++) drop.add(Math.floor((j + 0.5) * T / k));
  const kept = [];
  for (let t = 0; t < T; t++) if (!drop.has(t)) kept.push(g.tris[3 * t], g.tris[3 * t + 1], g.tris[3 * t + 2]);
  g.tris = kept;
}

function flip(g, rng, f) {
  for (let t = 0; t < g.tris.length; t += 3) {
    if (rng() < f) [g.tris[t + 1], g.tris[t + 2]] = [g.tris[t + 2], g.tris[t + 1]];
  }
}

// 鳍高 0.25·|e1|：再高时非流形修复可能留下鳍、删掉真面，剩下补洞步骤不补的四边洞。
function fin(g) {
  const [a, b, c] = g.tris, pa = P(g, a), pb = P(g, b), pc = P(g, c);
  const e1 = pb.map((x, i) => x - pa[i]), e2 = pc.map((x, i) => x - pa[i]);
  const N = [e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]];
  const k = 0.25 * Math.hypot(...e1) / Math.hypot(...N), apex = g.verts.length / 3;
  g.verts.push(...[0, 1, 2].map(i => (pa[i] + pb[i]) / 2 + N[i] * k));
  g.tris.push(a, c, b, a, b, apex);
}

function degen(g, rng) {
  const t = Math.floor(rng() * g.tris.length / 3), a = g.tris[3 * t], b = g.tris[3 * t + 1];
  const pa = P(g, a), pb = P(g, b), mid = g.verts.length / 3;
  g.verts.push(...[0, 1, 2].map(i => (pa[i] + pb[i]) / 2));
  g.tris.push(a, a, b, a, b, mid, b, b, b);
}

function debris(g) {
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < g.verts.length; i += 3) for (let k = 0; k < 3; k++) {
    lo[k] = Math.min(lo[k], g.verts[i + k]);
    hi[k] = Math.max(hi[k], g.verts[i + k]);
  }
  const diag = Math.hypot(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]), s = 0.02 * diag;
  for (let j = 0; j < 3; j++) {
    const x = hi[0] + (0.5 + 0.25 * j) * diag, y = hi[1], z = hi[2], b = g.verts.length / 3;
    g.verts.push(x, y + s, z, x + s, y - s, z - s, x - s, y - s, z - s, x, y - s, z + s);
    g.tris.push(b, b + 2, b + 1, b, b + 1, b + 3, b, b + 3, b + 2, b + 1, b + 2, b + 3);
  }
}

function soup(g) {
  const verts = [];
  for (const v of g.tris) verts.push(...P(g, v));
  g.verts = verts;
  g.tris = g.tris.map((_, i) => i);
}

// 把最高点拉到最低点以下：它连着的面从内部穿过整个形体，造成自交。
function spike(g) {
  let top = 0, lo = Infinity, hi = -Infinity;
  for (let i = 0; i < g.verts.length / 3; i++) {
    const y = g.verts[3 * i + 1];
    if (y > g.verts[3 * top + 1]) top = i;
    lo = Math.min(lo, y);
    hi = Math.max(hi, y);
  }
  g.verts[3 * top + 1] = lo - 0.5 * (hi - lo);
}

export function makeStressCase(seed, index) {
  const family = FAMILIES[index % FAMILIES.length];
  const rng = mulberry((Math.imul(seed, 0x9E3779B1) + index) | 0);
  const shape = SHAPES[Math.floor(rng() * SHAPES.length)];
  let g;
  if (shape === 'box') {
    const sx = 0.5 + rng(), sy = 0.5 + rng(), sz = 0.5 + rng(), n = 2 + Math.floor(rng() * 3);
    g = box(sx, sy, sz, n);
  } else if (shape === 'sphere') {
    const level = 1 + Math.floor(rng() * 2), r = 0.4 + 0.6 * rng();
    g = sphere(level, r);
  } else if (shape === 'torus') {
    const R = 0.5 + 0.5 * rng(), r = R * (0.2 + 0.2 * rng()), m = 12 + 4 * Math.floor(rng() * 3), n = 6 + 2 * Math.floor(rng() * 3);
    g = torus(R, r, m, n);
  } else {
    const r = 0.3 + 0.5 * rng(), h = 0.8 + 1.2 * rng(), n = 8 + 4 * Math.floor(rng() * 3);
    g = cylinder(r, h, n);
  }
  if (family === 'holes') punch(g, 1 + Math.floor(rng() * 3));
  else if (family === 'flipped') flip(g, rng, 0.25);
  else if (family === 'nonmanifold') fin(g);
  else if (family === 'degenerate') degen(g, rng);
  else if (family === 'debris') debris(g);
  else if (family === 'soup') soup(g);
  else if (family === 'selfx') spike(g);
  else if (family === 'scan') {
    // 像扫描件：放大 40 倍并平移离开原点，再叠几处洞、两成翻面、一片非流形鳍和三个漂浮小块。
    for (let i = 0; i < g.verts.length; i += 3) {
      g.verts[i] = (g.verts[i] - 2.5) * 40;
      g.verts[i + 1] = (g.verts[i + 1] + 1.5) * 40;
      g.verts[i + 2] = (g.verts[i + 2] + 3) * 40;
    }
    punch(g, 2 + Math.floor(rng() * 3));
    flip(g, rng, 0.2);
    fin(g);
    debris(g);
  }
  return { index, family, shape, mesh: makeMesh(g) };
}

// 末尾再定一次向：开口网格上第一次定向只保证一致、不保证朝外，补洞闭合后再定一次才朝外。
export function conditionMesh(mesh) {
  for (const step of [weld, repairNonManifold, pruneComponents, fixNormals, fillHoles, fixNormals]) mesh = step(mesh).mesh;
  return mesh;
}

export function meshToGlb(mesh, hulls = []) {
  const all = [mesh, ...hulls], parts = [], accessors = [], bufferViews = [], meshes = [];
  let offset = 0;
  const view = (bytes, target) => {
    bufferViews.push({ buffer: 0, byteOffset: offset, byteLength: bytes.length, target });
    parts.push(bytes);
    offset += bytes.length;
    return bufferViews.length - 1;
  };
  for (const m of all) {
    const pos = Float32Array.from(m.verts), idx = Uint32Array.from(m.tris);
    const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < pos.length; i += 3) for (let k = 0; k < 3; k++) {
      min[k] = Math.min(min[k], pos[i + k]);
      max[k] = Math.max(max[k], pos[i + k]);
    }
    accessors.push({ bufferView: view(Buffer.from(pos.buffer), 34962), componentType: 5126, count: pos.length / 3, type: 'VEC3', min, max });
    accessors.push({ bufferView: view(Buffer.from(idx.buffer), 34963), componentType: 5125, count: idx.length, type: 'SCALAR' });
    meshes.push({ primitives: [{ attributes: { POSITION: accessors.length - 2 }, indices: accessors.length - 1, material: 0 }] });
  }
  const nodes = [{ name: 'mesh', mesh: 0 }, ...hulls.map((_, k) => ({
    name: 'UCX_mesh_' + String(k + 1).padStart(2, '0'), mesh: k + 1,
    extras: { collider: true, outline: false }, extensions: { KHR_node_visibility: { visible: false } },
  }))];
  const json = {
    asset: { version: '2.0' },
    ...(hulls.length && { extensionsUsed: ['KHR_node_visibility'] }),
    scene: 0, scenes: [{ nodes: nodes.map((_, i) => i) }], nodes, meshes,
    materials: [{ name: 'default', pbrMetallicRoughness: {} }],
    accessors, bufferViews, buffers: [{ byteLength: offset }],
  };
  return packGlb(json, Buffer.concat(parts));
}

const tris = m => m.tris.length / 3;
const finite = a => { for (const x of a) if (!Number.isFinite(x)) return false; return true; };

export const STEPS = Object.freeze([
  { name: 'weld', from: 'raw', run: c => { c.m1 = weld(c.raw).mesh; return tris(c.m1) > 0 || '没有剩下三角形'; } },
  { name: 'nonmanifold', from: 'weld', run: c => { c.m2 = repairNonManifold(c.m1).mesh; return meshStats(c.m2).nonManifoldEdges === 0 || '仍有非流形边'; } },
  { name: 'prune', from: 'nonmanifold', run: c => { c.m3 = pruneComponents(c.m2).mesh; return meshStats(c.m3).components === 1 || '不止一个连通块'; } },
  { name: 'normals', from: 'prune', run: c => { c.m4 = fixNormals(c.m3).mesh; return meshStats(c.m4).windingConflicts === 0 || '仍有绕向冲突'; } },
  { name: 'holes', from: 'normals', run: c => { c.m5 = fillHoles(c.m4).mesh; return meshStats(c.m5).boundaryEdges === 0 || '仍有边界边'; } },
  { name: 'orient', from: 'holes', run: c => { c.m = fixNormals(c.m5).mesh; return meshStats(c.m).volume > 0 || '体积不为正'; } },
  { name: 'topology', from: 'orient', run: c => {
    const s = meshStats(c.m), t = topologyStats(c.m), x = countSelfIntersections(buildBvh(c.m));
    if (!s.watertight) return '不封闭';
    if (s.components !== 1) return '不止一个连通块';
    if (t.zfPct > 0) return '有零面积面';
    return x.total === 0 || '有自交';
  } },
  // 体素重建是整条链里最慢的一步，只给自交和扫描两族跑、分辨率 16。
  { name: 'voxel', from: 'orient', only: Object.freeze(['selfx', 'scan']), run: c => {
    const v = voxelRemesh(c.m, { res: 16 });
    if (v.earlyExit) return '提前退出';
    if (!v.watertight) return '不封闭';
    return v.selfIntersections === 0 || '有自交';
  } },
  { name: 'subdiv', from: 'orient', run: c => {
    const s = subdivideLoop(c.m, { levels: 1 });
    if (s.tris !== 4 * tris(c.m)) return '面数不是四倍';
    if (s.flipped > 0) return '有翻面';
    return meshStats(s.mesh).watertight || '不封闭';
  } },
  { name: 'quad', from: 'orient', run: c => {
    const q = quadRetopo(c.m);
    if (2 * q.nQuads + q.residualTris !== tris(c.m)) return '面数对不上';
    return meshStats(q.mesh).watertight || '不封闭';
  } },
  { name: 'remesh', from: 'orient', run: c => {
    const r = localRemesh(c.m, new Uint8Array(tris(c.m)).fill(2));
    if (r.rolledBack) return '退回';
    return meshStats(r.mesh).watertight || '不封闭';
  } },
  { name: 'hulls', from: 'orient', run: c => {
    const h = decomposeConvexHulls(c.m, { maxHulls: 8, maxVertsPerHull: 32 });
    if (h.hulls.length < 1 || h.hulls.length > 8) return '凸包个数不在 1 到 8';
    if (!h.hulls.every(m => meshStats(m).watertight)) return '凸包不封闭';
    if (!Number.isFinite(h.concavity)) return '凹度不是有限数';
    c.hulls = h.hulls;
    return true;
  } },
  { name: 'physics', from: 'orient', run: c => { const p = computePhysicsReport(c.m); return (Number.isFinite(p.mass) && p.mass > 0) || '质量不为正'; } },
  { name: 'fair', from: 'orient', run: c => {
    const f = fairPositions(c.m);
    if (!finite(f.verts)) return '位置不是有限数';
    return f.volumeRelDelta <= 0.05 || '体积变化超过 5%';
  } },
  { name: 'uv', from: 'orient', run: c => {
    const a = atlasMetrics(buildAtlas(c.m).mesh);
    if (a.overlap > 0) return '贴图重叠';
    if (a.flipped > 0) return '贴图翻面';
    return a.outOfRange === 0 || '贴图出界';
  } },
  // 只带凸包步骤通过时的凸包。
  { name: 'glb', from: 'orient', run: c => {
    c.glb = meshToGlb(c.m, c.hulls ?? []);
    validateGLBBuffer(c.glb, { maxSelfIntersections: 0, ...(c.hulls && { checkHulls: { maxVerts: 32 } }) });
    return true;
  } },
  { name: 'quantize', from: 'glb', run: c => { validateGLBBuffer(quantizeGlb(c.glb).glb, { allowExtensions: [QUANT_EXT] }); return true; } },
  // 不带凸包：带凸包时简化会连凸包一起简化。
  { name: 'lod', from: 'orient', run: c => {
    const { lod } = processOne(meshToGlb(c.m), { ratio: 0.5 });
    return lod.trianglesAfter < lod.trianglesBefore || '面数没有减少';
  } },
].map(s => Object.freeze({ only: null, ...s })));

export function runStressCase(cs) {
  const c = { raw: cs.mesh }, steps = {}, ms = {};
  for (const step of STEPS) {
    if (step.only && !step.only.includes(cs.family)) continue;
    const source = step.from === 'raw' ? 'ok' : steps[step.from].outcome;
    if (source === 'error' || source === 'skipped') { steps[step.name] = { outcome: 'skipped', detail: null }; continue; }
    const t0 = process.hrtime.bigint();
    try {
      const r = step.run(c);
      steps[step.name] = r === true ? { outcome: 'ok', detail: null } : { outcome: 'unmet', detail: r };
    } catch (e) {
      steps[step.name] = { outcome: 'error', detail: (e.name + ': ' + String(e.message)).split('\n')[0] };
    }
    ms[step.name] = Number(process.hrtime.bigint() - t0) / 1e6;
  }
  return { steps, ms };
}

// 最近秩百分位：升序数组取 s[max(0, ceil(p·n) − 1)]。
function timingOf(list) {
  if (!list.length) return null;
  const s = Float64Array.from(list).sort(), at = p => s[Math.max(0, Math.ceil(p * s.length) - 1)];
  return { runs: s.length, totalMs: r2(list.reduce((a, b) => a + b, 0)), p50Ms: r2(at(0.5)), p95Ms: r2(at(0.95)), maxMs: r2(s[s.length - 1]) };
}

const byCountThen = key => (a, b) => b.count - a.count || (a[key] < b[key] ? -1 : a[key] > b[key] ? 1 : 0);

async function runCondGroup(cases, { condPipe, cond, spawn }) {
  cond ??= await resolveCond();
  const dir = await mkdtemp(join(tmpdir(), 'beiming-stress-'));
  const fam = new Map(FAMILIES.map(f => [f, { runs: 0, ok: 0, failures: new Map() }])), times = [];
  try {
    for (const cs of cases) {
      const input = join(dir, cs.index + '.glb');
      await writeFile(input, meshToGlb(cs.mesh));
      const f = fam.get(cs.family), t0 = process.hrtime.bigint();
      f.runs++;
      try {
        await runCond({ input, out: join(dir, cs.index + '.out.glb'), pipe: condPipe, strict: true,
          validate: { maxSelfIntersections: 0 }, timeoutMs: 60000, cond, ...(spawn && { spawn }) });
        f.ok++;
      } catch (e) {
        // 只记错误码：报错原文里有临时目录的绝对路径，路径脱敏认不出系统临时目录。
        const code = String(e.code ?? e.name);
        f.failures.set(code, (f.failures.get(code) ?? 0) + 1);
      }
      times.push(Number(process.hrtime.bigint() - t0) / 1e6);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  return {
    group: {
      pipe: condPipe, version: cond.version, verified: cond.verified,
      families: FAMILIES.map(family => {
        const f = fam.get(family);
        return { family, runs: f.runs, ok: f.ok, failures: [...f.failures].map(([code, count]) => ({ code, count })).sort(byCountThen('code')) };
      }),
    },
    timing: timingOf(times),
  };
}

export async function runStress({ count = 100, seed = 1, condPipe = null, cond = null, spawn } = {}) {
  const stats = new Map(STEPS.map(s => [s.name, { runs: 0, ok: 0, unmet: 0, error: 0, skipped: 0, failures: new Map() }]));
  const fams = new Map(FAMILIES.map(f => [f, { cases: 0, clean: 0, expected: 0, unexpected: 0 }]));
  const times = new Map(STEPS.map(s => [s.name, []])), unexpected = [], cases = [];
  for (let index = 0; index < count; index++) {
    const cs = makeStressCase(seed, index), { steps, ms } = runStressCase(cs), fam = fams.get(cs.family);
    if (condPipe !== null) cases.push(cs);
    fam.cases++;
    let clean = true;
    for (const step of STEPS) {
      const r = steps[step.name];
      if (!r) continue;
      const st = stats.get(step.name);
      st.runs++;
      st[r.outcome]++;
      if (ms[step.name] !== undefined) times.get(step.name).push(ms[step.name]);
      if (r.outcome === 'ok') continue;
      clean = false;
      const key = r.outcome === 'skipped' ? SKIPPED_KEY : r.detail;
      if (!st.failures.has(key)) st.failures.set(key, { count: 0, families: new Set() });
      const fl = st.failures.get(key);
      fl.count++;
      fl.families.add(cs.family);
      if (ALLOWED_FAILURES[cs.family]?.includes(step.name)) fam.expected++;
      else {
        fam.unexpected++;
        unexpected.push({ index, family: cs.family, shape: cs.shape, step: step.name, outcome: r.outcome, detail: r.detail });
      }
    }
    if (clean) fam.clean++;
  }
  const timing = Object.fromEntries(STEPS.map(s => [s.name, timingOf(times.get(s.name))]));
  let condGroup = null;
  if (condPipe !== null) {
    const done = await runCondGroup(cases, { condPipe, cond, spawn });
    condGroup = done.group;
    timing.cond = done.timing;
  }
  return {
    schema: 'beiming.eval-stress/1', seed, count, path: condPipe === null ? 'js' : 'js+cond',
    families: FAMILIES.map(family => ({ family, ...fams.get(family) })),
    steps: STEPS.map(s => {
      const st = stats.get(s.name);
      return { step: s.name, runs: st.runs, ok: st.ok, unmet: st.unmet, error: st.error, skipped: st.skipped,
        failures: [...st.failures].map(([detail, f]) => ({ detail, count: f.count, families: FAMILIES.filter(x => f.families.has(x)) }))
          .sort(byCountThen('detail')) };
    }),
    unexpected, cond: condGroup, timing,
  };
}

export function stressVerdict(report) {
  if (!report.unexpected.length) return null;
  const u = report.unexpected[0];
  return new CliError('contract.stress-unexpected',
    `${report.unexpected.length} 处不该失败的失败，第一处：第 ${u.index} 个网格（${u.family}）的 ${u.step}：${u.detail ?? u.outcome}`,
    '用 --json 看 data.unexpected 的完整列表；同一个种子和数量重跑结果逐位相同（耗时除外）');
}

export const command = defineCommand({
  name: 'eval:stress',
  summary: '程序化生成一批网格，逐个走北冥的网格整备步骤，统计每一步的通过率、失败类型和耗时',
  usage: ['eval:stress [--count <个数>] [--seed <种子>] [--cond-pipe <管线代码>] [--strict] [--json]'],
  options: {
    count: { type: 'integer', arg: '<个数>', default: 100, describe: '生成多少个网格（1 到 10000）' },
    seed: { type: 'integer', arg: '<种子>', default: 1, describe: '随机种子（0 到 2147483647），同一种子结果逐位相同' },
    'cond-pipe': { type: 'string', arg: '<管线代码>', describe: '同时用外置整备工具（BNE_COND_BIN）按这段管线代码处理每个网格，作对照' },
    strict: { type: 'boolean', describe: '出现不该失败的失败时退出 4' },
  },
  exitCodes: { 0: '跑完（--strict 时还要求没有不该失败的失败）', 2: '用法错误', 3: '给了 --cond-pipe 但外置工具不在或核对不过', 4: '--strict 下有不该失败的失败' },
  run: async ctx => {
    const { count, seed, strict } = ctx.opts, condPipe = ctx.opts['cond-pipe'];
    if (count < 1 || count > 10000) throw new CliError('usage.bad-value', `--count 要在 1 到 10000 之间：${count}`, '例如 --count 100');
    if (seed < 0 || seed > 2147483647) throw new CliError('usage.bad-value', `--seed 要在 0 到 2147483647 之间：${seed}`, '例如 --seed 1');
    // 先核对外置工具：没装就立刻退出 3，不先跑纯 JS 部分。
    const cond = condPipe === null ? null : await resolveCond({ env: ctx.env });
    const report = redactLocalPaths(await runStress({ count, seed, condPipe, cond })).value;
    const lines = report.steps.map(s => `${s.step} 通过 ${s.ok}/${s.runs}`
      + (s.unmet ? `，未达标 ${s.unmet}` : '') + (s.error ? `，报错 ${s.error}` : '') + (s.skipped ? `，跳过 ${s.skipped}` : ''));
    lines.push(`不该失败的失败 ${report.unexpected.length} 处（${count} 个网格，种子 ${seed}，路径 ${report.path}）`);
    ctx.out(lines.join('\n'));
    const error = strict ? stressVerdict(report) : null;
    return error ? { error, data: report } : { data: report };
  },
});

if (isMain(import.meta.url)) runCli(command);
