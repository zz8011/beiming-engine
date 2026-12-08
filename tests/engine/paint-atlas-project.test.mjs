// 纯 CPU 基准。图集坐标由下向上，射线与画面坐标由上向下。
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeMesh, hashMesh } from '../../engine/form/bvh.js';
import { consolidateAtlasViews } from '../../engine/paint/consolidate.js';
import { viewCamera, buildAtlasGuide, readScreenGeometry, projectView } from '../../engine/paint/atlas-project.js';
import { aim, stage, cpuReadback, colorErrors } from './lib/atlas-scenes.mjs';

const quad = {
  verts: [0,0,0, 1,0,0, 1,1,0, 0,1,0], tris: [0,1,2, 0,2,3],
  uvs: [0.1,0.1, 0.9,0.1, 0.9,0.9, 0.1,0.9],
};
const S = stage(), initialHash = hashMesh(S), g128 = buildAtlasGuide(S, { size: 128 }).pages[0];
const v0 = aim([0.8, 0.3, 3], [0, 0, 0.4]), v1 = aim([-0.9, -0.2, 3], [0, 0, 0.4]);
function input(view, width = 96, height = 96) {
  const { att0, att1, image } = cpuReadback(S, view, width, height);
  return { image, screen: readScreenGeometry(att0, att1, width, height) };
}
const s0 = input(v0), s1 = input(v1);
const observe = (view, { screen, image }) => projectView(g128, screen, image, view);
const o0 = observe(v0, s0), o1 = observe(v1, s1);
const at = (x, y) => y * 128 + x;
const sum = a => a.reduce((p, q) => p + q, 0);
const count = (a, predicate) => a.reduce((n, x, i) => n + Number(predicate(x, i)), 0);
const coverage = page => [1, 2].map(k => count(page.cover, v => v === k));
const xyz = (page, i) => [...page.pos.subarray(3 * i, 3 * i + 3)];
const invalid = (fn, message) => assert.throws(fn, { name: 'RangeError', message });

function close(actual, expected, tol) {
  assert.equal(actual.length, expected.length);
  actual.forEach((v, k) => assert.ok(Math.abs(v - expected[k]) < tol, `${k}: ${v} / ${expected[k]}`));
}

test('相机矩阵与手算的视图、透视变换逐项一致，极点沿固定横轴取样', () => {
  const view = { position: [1, 2, 3], dir: [-1/3, -2/3, -2/3], tanHalf: 0.3, aspect: 1.5, near: 0.05, far: 50 };
  const cam = viewCamera(view), s = Math.sqrt(5);
  const rows = [
    [2/s, 0, -1/s, 1/s],
    [-2/(3*s), 5/(3*s), -4/(3*s), 4/(3*s)],
    [1/3, 2/3, 2/3, -11/3],
    [0, 0, 0, 1],
  ];
  const projection = [
    [1/0.45, 0, 0, 0], [0, 1/0.3, 0, 0],
    [0, 0, -50.05/49.95, -5/49.95], [0, 0, -1, 0],
  ];
  const expected = [];
  for (let c = 0; c < 4; c++) {
    for (const row of projection) expected.push(row.reduce((v, n, r) => v + n * rows[r][c], 0));
  }
  assert.ok(cam.viewProj instanceof Float64Array);
  close(cam.viewProj, expected, 1e-12);
  assert.notEqual(cam.eye, view.position);
  assert.deepEqual(cam.eye, view.position);
  const down = viewCamera({ ...view, dir: new Float32Array([0, -1, 0]) });
  close(down.right, [1, 0, 0], 1e-15);
  close(down.up, [0, 0, -1], 1e-15);
});

test('相机按顺序验证向量、视场与裁剪范围', () => {
  for (const [fields, message] of [
    [{ position: [1, 2], dir: [] }, 'view.position 必须是长度为 3 的数值数组'],
    [{ dir: [NaN, 0, 0] }, 'view.dir 必须是长度为 3 的数值数组'],
    [{ dir: [0, 0, 1.01] }, 'view.dir 必须是单位向量'],
    [{ tanHalf: Infinity }, 'view.tanHalf 必须是大于零的有限数'],
    [{ aspect: 0 }, 'view.aspect 必须是大于零的有限数'],
    [{ near: 0 }, 'view.near 必须是大于零的有限数'],
    [{ far: v0.near }, 'view.far 必须是大于 near 的有限数'],
  ]) invalid(() => viewCamera({ ...v0, ...fields }), message);
});

test('岛内重心与一圈外扩，边角位置停在表面', () => {
  const p = buildAtlasGuide(makeMesh(quad), { size: 10 }).pages[0];
  assert.deepEqual(coverage(p), [64, 36]);
  assert.deepEqual(xyz(p, 55), [0.5625, 0.5625, 0]);
  assert.equal(p.texelSize[55], 0.125);
  assert.equal(p.depthAbs, 0.0014142135623730952);
  assert.equal(p.depthRel, 0.002);
  assert.deepEqual(xyz(p, 0), [0, 0, 0]);
  assert.deepEqual(xyz(p, 50), [0, 0.5625, 0]);
  assert.deepEqual(xyz(p, 99), [1, 1, 0]);
  assert.ok(p.label.every(id => id === 1));
  const q = buildAtlasGuide(makeMesh({ ...quad, triPart: [0, 1] }), { size: 10 }).pages[0];
  for (const [k, counts] of [[1, [36, 28]], [2, [19, 17]]]) {
    assert.deepEqual([1, 2].map(id => count(q.label, (v, i) => v === id && q.cover[i] === k)), counts);
  }
  assert.deepEqual([q.label[44], q.label[43], q.label[34]], [1, 2, 1]);
});

test('按重心分页，跳过退化面前也检查跨页', () => {
  const mesh = makeMesh({
    verts: [...quad.verts, 0,0,1, 1,0,1, 1,1,1, 0,1,1], tris: [...quad.tris, 4,5,6, 4,6,7],
    uvs: [0.05,0.05, 0.45,0.05, 0.45,0.45, 0.05,0.45, 0.55,0.55, 0.95,0.55, 0.95,0.95, 0.55,0.95],
  });
  const { pages, triPage, grid } = buildAtlasGuide(mesh, { pages: 4, size: 8 });
  assert.deepEqual(triPage, Uint8Array.of(0, 0, 3, 3));
  assert.equal(grid, 2);
  assert.deepEqual(pages.map(coverage), [[36,28], [0,0], [0,0], [36,28]]);
  assert.deepEqual(xyz(pages[3], 36), [0.578125, 0.578125, 1]);
  assert.equal(pages[3].texelSize[36], 0.1562500149011612);
  for (const verts of [[0,0,0, 1,0,0, 0,1,0], new Float64Array(9)]) {
    const bad = makeMesh({ verts, tris: [0,1,2], uvs: [0.4,0.1, 0.6,0.1, 0.4,0.3] });
    invalid(() => buildAtlasGuide(bad, { pages: 4, size: 8 }), '三角形的贴图坐标跨页或超出单位方格');
  }
});

test('不足一纹素宽的三角形在相邻两行完整覆盖', () => {
  const sliver = makeMesh({ verts: [0,0,0, 4,0,0, 4,0.1,0], tris: [0,1,2], uvs: [0.1,0.5, 0.9,0.5, 0.9,0.52] });
  const p = buildAtlasGuide(sliver, { size: 10 }).pages[0];
  assert.deepEqual(coverage(p), [0, 20]);
  for (let i = 40; i < 60; i++) {
    assert.equal(p.cover[i], 2);
    assert.equal(p.texelSize[i], 0.5000002384185791);
  }
  assert.deepEqual(coverage(g128), [7420, 884]);
  assert.equal(g128.depthAbs, 0.002939387691339814);
  assert.equal(g128.depthRel, 0.002);
});

test('引导输入、空页、反向贴图和场景容差', () => {
  invalid(() => buildAtlasGuide({}), '需要贴图坐标');
  invalid(() => buildAtlasGuide(S, { pages: 2 }), '页数只能是 1、4 或 16');
  for (const size of [0, 4097, 1.5]) invalid(() => buildAtlasGuide(S, { size }), '贴图边长必须是 1 到 4096 的整数');
  const mesh = makeMesh({ ...quad, verts: quad.verts.map(x => 10 * x), tris: [2,1,0, 3,2,0] });
  const p = buildAtlasGuide(mesh, { size: 10 }).pages[0];
  assert.deepEqual(coverage(p), [64, 36]);
  assert.equal(p.nrm[3 * 55 + 2], -1);
  assert.equal(p.depthAbs, 0.02);
  assert.equal(p.depthRel, 0.01);
  const degenerate = makeMesh({ ...quad, uvs: Array(8).fill(0.625) });
  const empty = buildAtlasGuide(degenerate, { pages: 16, size: 1 });
  assert.deepEqual(empty.triPage, Uint8Array.of(10, 10));
  assert.ok(empty.pages.every(page => page.cover[0] === 0));
});

test('读回整理翻行，检查尺寸、附件类型及可精确表示的部件号', () => {
  const a = Float32Array.from({ length: 16 }, (_, k) => k), b = new Float32Array(16);
  for (let i = 0; i < 4; i++) b.set([1, 0, 0, i < 2 ? 1 : 2], 4 * i);
  const screen = readScreenGeometry(a, b, 2, 2);
  assert.deepEqual(screen.label, Uint32Array.of(2, 2, 1, 1));
  assert.deepEqual(screen.dist, Float32Array.of(11, 15, 3, 7));
  assert.deepEqual(xyz(screen, 0), [8, 9, 10]);
  for (const id of [1.5, -1, 16777216]) {
    b[3] = id;
    invalid(() => readScreenGeometry(a, b, 2, 2), '读回的部件号不是 0 到 2^24 之间的整数');
  }
  invalid(() => readScreenGeometry(a, b, 0, 2), '宽高必须是正整数');
  invalid(() => readScreenGeometry(a, b, 2, 3), '读回数组的类型或长度与宽高不符');
  invalid(() => readScreenGeometry(new Float64Array(16), b, 2, 2), '读回数组的类型或长度与宽高不符');
});

test('两个视角的观测、遮挡、可信度与真值颜色', () => {
  assert.equal(o0.observed, 4290);
  assert.equal(count(o0.trust, (v, i) => v > 0 && o0.interior[i] < 0.85), 758);
  assert.equal(count(o0.interior, v => v === 1), 3532);
  assert.equal(o0.trust[at(10, 50)], 0.5932268500328064);
  assert.equal(o0.interior[at(10, 50)], 1);
  close(o0.rgba.subarray(4 * at(10, 50), 4 * at(10, 50) + 4), [0.28090, 0.68852, 0.35, 1], 1e-5);
  assert.equal(o0.trust[at(80, 20)], 0.7066667675971985);
  assert.equal(o0.trust[at(31, 31)], 0);
  assert.equal(sum(o0.trust), 2108.5541084017605);
  assert.equal(o1.observed, 4233);
  assert.equal(sum(o1.trust), 2038.331801651977);
  assert.equal(o1.trust[at(10, 50)], 0.7777532339096069);
  for (const o of [o0, o1]) {
    const error = colorErrors(g128, o);
    assert.equal(error.count, o.observed);
    assert.ok(error.mean < 5e-4 && error.max < 0.02, JSON.stringify(error));
  }
});

test('透明边降权，透明区、异部件、反向法线与裁剪区剔除', () => {
  const { image, screen } = s0;
  for (const alpha of [0.6, 0.4]) {
    const rgba = image.rgba.map((v, k) => k % 4 === 3 && v > 0 ? alpha : v);
    const o = projectView(g128, screen, { ...image, rgba }, v0);
    assert.equal(o.observed, alpha === 0.6 ? 4290 : 0);
    assert.equal(o.trust[at(10, 50)], alpha === 0.6 ? 0.15819385647773743 : 0);
    if (!o.observed) assert.ok(o.rgba.every(v => v === 0));
  }
  const label = screen.label.map(id => id ? 7 : 0), nrm = screen.nrm.map(v => -v);
  assert.equal(projectView(g128, { ...screen, label }, image, v0).observed, 0);
  assert.equal(projectView(g128, { ...screen, nrm }, image, v0).observed, 0);
  assert.equal(observe({ ...v0, far: 2.9 }, s0).observed, 1960);
  assert.equal(observe({ ...v0, near: 2.9 }, s0).observed, 2330);
});

test('双线性四点独立检查部件、深度和法线，按不透明度归一颜色', () => {
  const view = aim([0,0,1], [0,0,0], { tanHalf: 1 });
  const g = {
    pos: Float32Array.of(0,0,0), nrm: Float32Array.of(0,0,1), label: Uint32Array.of(1),
    depthAbs: 0.001, depthRel: 0.002, texelSize: Float32Array.of(1),
  };
  const screen = {
    width: 2, height: 2, dist: Float32Array.of(1,1,1,1), label: Uint32Array.of(1,1,1,1),
    nrm: Float32Array.of(0,0,1, 0,0,1, 0,0,1, 0,0,1), occlusion: Float32Array.of(1,1,1,1), rim: Float32Array.of(1,1,1,1),
  };
  const image = { width: 2, height: 2, rgba: Float32Array.of(1,0,0,0, 0,1,0,0.5, 0,1,0,0.5, 0,0,1,1) };
  const full = projectView(g, screen, image, view);
  assert.deepEqual(full.rgba, Float32Array.of(0, 0.5, 0.5, 1));
  assert.equal(full.trust[0], Float32Array.of(0.05)[0]);
  screen.label[0] = 2; screen.dist[1] = 2; screen.nrm[8] = -1;
  image.rgba[3] = 1;
  const filtered = projectView(g, screen, image, view);
  assert.deepEqual(filtered.rgba, Float32Array.of(0, 0, 1, 1));
  assert.equal(filtered.trust[0], 1);
});

// 镜头正视且没有滚转，直接从世界坐标解出深度与屏幕坐标，独立计算含边框的完整参考权重。
function frameTrust(p, view, { screen, image }) {
  const { width, height, dist, label, nrm } = screen, id = g128.label[p];
  const [x, y, z] = xyz(g128, p), depth = view.position[2] - z;
  const u = x / (depth * view.tanHalf * view.aspect), v = y / (depth * view.tanHalf);
  const m = Math.max(Math.abs(u), Math.abs(v));
  if (!id || depth <= view.near || depth >= view.far || m >= 0.999) return [0, m];
  const d = Math.sqrt(x*x + y*y + depth*depth);
  const [nx, ny, nz] = g128.nrm.subarray(3 * p, 3 * p + 3);
  const cos = (nz * depth - nx * x - ny * y) / d;
  const px = (1 + u) * width / 2, py = (1 - v) * height / 2;
  const i = Math.floor(py) * width + Math.floor(px);
  const aligned = j => nx*nrm[3*j] + ny*nrm[3*j + 1] + nz*nrm[3*j + 2] >= 0.35;
  if (cos < 0.08 || dist[i] <= 0 || label[i] !== id || !aligned(i)) return [0, m];
  const pw = 2 * depth * view.tanHalf / height;
  const tol = g128.depthAbs + d * g128.depthRel + pw * Math.min(4, Math.sqrt(Math.max(0, 1 - cos*cos)) / cos);
  if (d > dist[i] + tol) return [0, m];
  const sx = Math.max(0, Math.min(width - 1, px - 0.5)), sy = Math.max(0, Math.min(height - 1, py - 0.5));
  const x0 = Math.floor(sx), y0 = Math.floor(sy);
  let weight = 0, alpha = 0;
  for (const yy of [y0, y0 + 1]) {
    for (const xx of [x0, x0 + 1]) {
      const j = Math.min(height - 1, yy) * width + Math.min(width - 1, xx);
      if (label[j] !== id || Math.abs(dist[j] - d) > tol || !aligned(j)) continue;
      const w = (1 - Math.abs(xx - sx)) * (1 - Math.abs(yy - sy));
      weight += w; alpha += w * image.rgba[4*j + 3];
    }
  }
  if (!weight || alpha / weight < 0.5) return [0, m];
  const edge = Math.max(0.05, Math.min(1, (alpha / weight - 0.5) / 0.375, (0.999 - m) / 0.08));
  return [cos * Math.min(1, g128.texelSize[p] / pw) * screen.occlusion[i] * edge, m];
}

test('宽画面边框逐纹素重算，覆盖全部衰减带', () => {
  const view = { position: [0,0,1.6], dir: [0,0,-1], tanHalf: 0.45, aspect: 1.5, near: 0.05, far: 50 };
  const s = input(view, 120, 80), o = observe(view, s);
  let band = 0;
  for (let i = 0; i < o.trust.length; i++) {
    const [ref, m] = frameTrust(i, view, s);
    if (!ref) assert.equal(o.trust[i], 0);
    else {
      assert.ok(Math.abs(o.trust[i] / ref - 1) < 1e-6, String(i));
      if (m > 0.919) band++;
    }
  }
  assert.equal(o.observed, 2040);
  assert.equal(band, 316);
});

test('两视角整合后逐纹素等于观测并集，接缝颜色符合真值', () => {
  const merged = consolidateAtlasViews([o0, o1], g128);
  for (let i = 0; i < merged.chosen.length; i++) assert.equal(merged.chosen[i] >= 0, o0.trust[i] > 0 || o1.trust[i] > 0);
  const e = colorErrors(g128, merged);
  assert.equal(e.count, 5497);
  assert.ok(e.mean < 5e-4 && e.max < 0.02, JSON.stringify(e));
  assert.equal(e.bad, 0);
});

test('同一输入重复计算逐分量相同，网格、引导、画面几何和图像保持原值', () => {
  const before = structuredClone(s0), guideBefore = structuredClone(g128);
  const repeat = observe(v0, s0);
  for (const key of ['rgba', 'trust', 'interior']) assert.ok(o0[key].every((v, i) => Object.is(v, repeat[key][i])));
  assert.deepEqual(s0, before);
  assert.deepEqual(g128, guideBefore);
  assert.equal(hashMesh(S), initialHash);
  assert.deepEqual(buildAtlasGuide(S, { size: 128 }).pages[0], g128);
  assert.deepEqual(input(v0), s0);
});

test('投射先验证视角，再验证尺寸和图像通道', () => {
  const { screen, image } = s0;
  invalid(() => projectView(g128, screen, {}, { ...v0, near: 0 }), 'view.near 必须是大于零的有限数');
  invalid(() => projectView(g128, screen, { ...image, height: 1 }, v0), '画面与几何读回的宽高不一致');
  invalid(() => projectView(g128, screen, image, { ...v0, aspect: 2 }), '画面高度必须等于 max(1, round(宽 / aspect))');
  invalid(() => projectView(g128, screen, { ...image, rgba: new Float32Array(1) }, v0), '画面的 rgba 必须是长度为 4·宽·高 的 Float32Array');
});
