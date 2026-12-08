import test from 'node:test';
import assert from 'node:assert/strict';
import { mulberry } from '../../engine/core/math.js';
import { spire } from '../../engine/form/rock.js';
import { MATERIAL_DENSITIES, inferDensityFromMaterial, computeBodyInertia, computePhysicsReport, stabilizePositions } from '../../engine/form/physics.js';

const close = (a, b, tolerance = 1e-12) => assert.ok(Math.abs(a - b) <= tolerance, `${a} ≠ ${b}`);
const dot = (a, b) => a.reduce((sum, v, i) => sum + v * b[i], 0);
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];

function box(sides = [1, 1, 1], center = [0, 0, 0]) {
  const verts = [];
  for (const y of [-0.5, 0.5]) for (const [x, z] of [[-0.5, -0.5], [0.5, -0.5], [0.5, 0.5], [-0.5, 0.5]]) {
    verts.push(...[x, y, z].map((v, i) => center[i] + sides[i] * v));
  }
  const tris = [0, 1, 2, 0, 2, 3, 4, 6, 5, 4, 7, 6];
  for (let i = 0; i < 4; i++) {
    const j = (i + 1) % 4;
    tris.push(i, i + 4, j + 4, i, j + 4, j);
  }
  return { verts: Float64Array.from(verts), tris: Uint32Array.from(tris) };
}

const sides = [2, 1, 0.5], center = [3, -2, 5], mass = 1000;
const diagonal = sides.map((_, i) => mass * (sides[(i + 1) % 3] ** 2 + sides[(i + 2) % 3] ** 2) / 12);

test('偏离原点的长方体与均匀实体的解析惯量相符', () => {
  const body = computeBodyInertia(box(sides, center), { density: mass });
  close(body.volume, 1);
  close(body.mass, mass);
  assert.ok(body.inertia instanceof Float64Array);
  for (let i = 0; i < 3; i++) {
    close(body.com[i], center[i]);
    close(body.inertia[4 * i], diagonal[i], diagonal[i] * 1e-10);
    for (let j = 0; j < 3; j++) if (j !== i) close(body.inertia[3 * i + j], 0, 1e-10);
  }
});

test('任意轴旋转保持主惯量，降序的右手主轴按列重建世界惯量', () => {
  const mesh = box(sides, center);
  const axis = [1, 2, 3].map(x => x / Math.sqrt(14)), c = Math.cos(0.71), s = Math.sin(0.71);
  for (let i = 0; i < mesh.verts.length; i += 3) {
    const q = Array.from(mesh.verts.subarray(i, i + 3)), perp = cross(axis, q);
    mesh.verts.set(q.map((x, j) => c * x + s * perp[j] + (1 - c) * dot(q, axis) * axis[j]), i);
  }
  const body = computeBodyInertia(mesh);
  const { moments, axes } = body.principal;
  assert.ok(axes instanceof Float64Array);
  assert.ok(moments[0] > moments[1] && moments[1] > moments[2]);
  const rows = [0, 1, 2].map(i => axes.slice(3 * i, 3 * i + 3));
  close(dot(rows[0], cross(rows[1], rows[2])), 1);
  const sorted = diagonal.slice().sort((a, b) => b - a);
  for (let i = 0; i < 3; i++) {
    close(moments[i], sorted[i], 1e-9);
    for (let j = 0; j < 3; j++) {
      close(moments.reduce((sum, v, k) => sum + v * rows[i][k] * rows[j][k], 0), body.inertia[3 * i + j], 1e-9);
    }
  }
  assert.deepEqual(computeBodyInertia(mesh), body);
});

test('目标质量等比缩放惯量；各件平移至共同质心后等价于整件积分', () => {
  const parts = [
    { mesh: box([1, 1, 1], [2, 3, 4]), density: 700 },
    { mesh: box([1, 1, 1], [3, 3, 4]), density: 700 },
  ];
  const total = computeBodyInertia(parts);
  const solid = computeBodyInertia(box([2, 1, 1], [2.5, 3, 4]), { density: 700 });
  close(total.mass, solid.mass);
  close(total.volume, solid.volume);
  assert.deepEqual(total.com, solid.com);
  const scaled = computeBodyInertia(parts, { targetMass: 8 });
  close(scaled.mass, 8);
  close(scaled.volume, 2);
  assert.deepEqual(scaled.com, total.com);
  for (let k = 0; k < 9; k++) {
    close(total.inertia[k], solid.inertia[k], 1e-10);
    close(scaled.inertia[k], total.inertia[k] * 8 / total.mass);
  }
  const mixed = computeBodyInertia([parts[0], { ...parts[1], density: 2100 }]);
  close(mixed.com[0], 2.75);
  close(mixed.mass, 2800);
});

test('破口即使留下非零体积也报错；扁平闭壳拒绝零体积', () => {
  const mesh = box(sides, center);
  assert.throws(() => computeBodyInertia({ ...mesh, tris: mesh.tris.slice(0, -3) }), RangeError);
  const flat = { ...mesh, verts: mesh.verts.map((x, i) => i % 3 === 1 ? 0 : x) };
  assert.throws(() => computeBodyInertia(flat), { name: 'RangeError', message: /体积/ });
});

test('八类材料匹配中英文名称并给出未知材料的密度', () => {
  for (const [a, b, expected] of [
    ['铸铁', 'STEEL plate', 7850], ['铝合金', 'Aluminium cast', 2700], ['松木', 'Wood', 700],
    ['塑料', 'Plastic', 1050], ['橡胶', 'Rubber', 1100], ['玻璃', 'Glass', 2500],
    ['石材', 'Concrete', 2400], ['泡沫塑料', 'Foam', 60],
  ]) {
    assert.equal(inferDensityFromMaterial(a), expected);
    assert.equal(inferDensityFromMaterial(b), expected);
  }
  assert.equal(Object.keys(MATERIAL_DENSITIES).length, 8);
  assert.equal(inferDensityFromMaterial('Aluminum'), 2700);
  assert.equal(inferDensityFromMaterial('混凝土'), 2400);
  assert.equal(inferDensityFromMaterial('帆布'), 1000);
  assert.equal(inferDensityFromMaterial(), 1000);
});

test('平底长方体的支撑面积、逆时针顺序、安全余量和倾覆角', () => {
  const report = computePhysicsReport(box(sides, center));
  assert.equal(report.stable, true);
  close(report.yMin, -2.5);
  close(report.height, 1);
  close(report.support.area, 1);
  assert.deepEqual(report.support.polygon, [2, 4.75, 4, 4.75, 4, 5.25, 2, 5.25]);
  close(report.margin, 0.25);
  close(report.tipAngleDeg, Math.atan2(0.25, 0.5) * 180 / Math.PI);
});

test('上部悬出的直角体和退化为线段或点的支撑均不稳', () => {
  const base = box([1, 2, 1], [0.5, 1, 0]), top = box([8, 1, 1], [4, 2.5, 0]);
  const mesh = { verts: Float64Array.of(...base.verts, ...top.verts), tris: Uint32Array.of(...base.tris, ...top.tris.map(i => i + 8)) };
  const report = computePhysicsReport(mesh);
  assert.equal(report.stable, false);
  close(report.margin, -(3.3 - 1));
  assert.ok(report.tipAngleDeg < 0);
  const tris = Uint32Array.of(0, 2, 1, 0, 1, 3, 1, 2, 3, 2, 0, 3);
  for (const y of [0, 1]) {
    const tetra = { verts: Float64Array.of(0, 0, 0, 1, y, 0, 0, 1, 1, 0, 1, 2), tris };
    const r = computePhysicsReport(tetra);
    close(r.support.area, 0);
    close(r.margin, -Math.hypot(y ? 0.25 : 0, 0.75));
    assert.equal(r.stable, false);
  }
});

function checkCorrection(mesh) {
  const original = mesh.verts.slice(), before = computePhysicsReport(mesh);
  const result = stabilizePositions(mesh);
  assert.equal(result.stableBefore, false);
  assert.equal(result.stableAfter, true);
  assert.ok(result.marginBefore < 0 && result.marginAfter > 0);
  assert.ok(result.iterations >= 1 && result.iterations <= 5);
  assert.ok(result.volumeRelDelta < 1e-3);
  const after = computePhysicsReport({ ...mesh, verts: result.verts });
  close(result.volumeRelDelta, Math.abs(after.volume - before.volume) / before.volume);
  assert.equal(after.stable, true);
  assert.equal(after.yMin, before.yMin);
  for (let i = 0; i < original.length; i += 3) {
    assert.equal(result.verts[i + 1], original[i + 1]);
    if (original[i + 1] === before.yMin) assert.deepEqual(result.verts.slice(i, i + 3), original.slice(i, i + 3));
  }
  assert.deepEqual(mesh.verts, original);
}

test('偏心锥台水平纠偏保住底圈与体积，稳定件返回独立副本', () => {
  const mesh = box([1, 2, 1], [0, 1, 0]);
  const still = stabilizePositions(mesh);
  assert.ok(still.stableBefore && still.stableAfter);
  assert.equal(still.iterations, 0);
  assert.equal(still.volumeRelDelta, 0);
  assert.notEqual(still.verts.buffer, mesh.verts.buffer);
  assert.deepEqual(still.verts, mesh.verts);
  for (let i = 12; i < mesh.verts.length; i += 3) {
    mesh.verts[i] = 2 * mesh.verts[i] + 3;
    mesh.verts[i + 2] *= 2;
  }
  checkCorrection(mesh);
});

test('倾斜尖峰的原始封口网格可直接积分和纠偏', () => {
  const geometry = spire(mulberry(84), 6, 0.5, { lean: [3, 1] });
  const mesh = { verts: Float64Array.from(geometry.getAttribute('position').array), tris: Uint32Array.from(geometry.getIndex().array) };
  checkCorrection(mesh);
});

test('不等高棱柱的离散剪切体积与截面面积公式一致', () => {
  const xy = [[-0.5, 0], [0.5, 0], [4, 2], [1.5, 1]];
  const verts = Float64Array.from([-0.5, 0.5].flatMap(z => xy.flatMap(([x, y]) => [x, y, z])));
  const tris = [2, 1, 0, 3, 2, 0, 4, 5, 6, 4, 6, 7];
  for (let i = 0; i < 4; i++) {
    const j = (i + 1) % 4;
    tris.push(i, j, j + 4, i, j + 4, i + 4);
  }
  const mesh = { verts, tris: Uint32Array.from(tris) };
  for (const power of [1, 1.15]) {
    const result = stabilizePositions(mesh, { power });
    assert.equal(result.stableAfter, true);
    const dx = result.verts[6] - verts[6];
    // 棱柱厚一米；截面面积的变化由两个上角对有向面积和的贡献直接给出。
    const volumeChange = dx * (0.5 - 0.5 ** power);
    close(result.volumeRelDelta, Math.abs(volumeChange) / 1.25);
  }
});

test('没被三角形用到的顶点不改变最低点、支撑面和稳不稳的判断', () => {
  // 只有原点一个点着地的四面体：站不住。
  const verts = [0, 0, 0, 1, 1, 0, 0, 1, 1, 0, 1, 2];
  const mesh = { verts: Float64Array.from(verts), tris: Uint32Array.of(0, 1, 2, 0, 2, 3, 0, 3, 1, 1, 3, 2) };
  const bare = computePhysicsReport(mesh);
  assert.equal(bare.stable, false);
  assert.equal(bare.support.area, 0);
  // 多出来的两个点一个在地面上、一个更低，都没有面用到。
  const padded = { verts: Float64Array.of(...verts, 1, 0, 0, 0, -3, 2), tris: mesh.tris };
  assert.deepEqual(computePhysicsReport(padded), bare);
  assert.equal(stabilizePositions(padded).stableBefore, false);
});
