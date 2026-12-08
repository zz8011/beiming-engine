import test from 'node:test';
import assert from 'node:assert/strict';
import { Session } from 'node:inspector/promises';
import { buildBvh, makeMesh, mergeMeshes, meshBounds, meshStats } from '../../engine/form/bvh.js';
import { auditGeometry, computeDihedralHygiene, computeVertexMeanCurvature, fairPositions } from '../../engine/form/fair.js';

function box8(cx, cy, cz, sx, sy, sz) {
  const verts = [];
  for (let i = 0; i < 8; i++) verts.push(cx + (i & 1 ? sx : -sx) / 2, cy + (i & 2 ? sy : -sy) / 2, cz + (i & 4 ? sz : -sz) / 2);
  const tris = [0,2,1, 1,2,3, 4,5,6, 5,7,6, 0,1,4, 1,5,4, 2,6,3, 3,6,7, 0,4,2, 2,4,6, 1,3,5, 3,7,5];
  return makeMesh({ verts, tris });
}

function frustum(rTop, rBot, h, n) {
  const verts = [], tris = [];
  function ring(r, y) {
    for (let i = 0; i < n; i++) {
      const theta = 2 * Math.PI * i / n;
      verts.push(r * Math.sin(theta), y, r * Math.cos(theta));
    }
  }
  ring(rBot, -h / 2);
  if (rTop > 0) ring(rTop, h / 2);
  else verts.push(0, h / 2, 0);
  const bottom = verts.length / 3;
  verts.push(0, -h / 2, 0);
  if (rTop > 0) verts.push(0, h / 2, 0);
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    if (rTop > 0) tris.push(i, j, n + j, i, n + j, n + i);
    else tris.push(i, j, n);
  }
  for (let i = 0; i < n; i++) tris.push(bottom, (i + 1) % n, i);
  if (rTop > 0) for (let i = 0; i < n; i++) tris.push(bottom + 1, n + i, n + (i + 1) % n);
  return makeMesh({ verts, tris });
}

function sphere(r, w, hs) {
  const verts = [0, r, 0], tris = [];
  const id = (iy, ix) => 1 + (iy - 1) * w + ix % w;
  for (let iy = 1; iy < hs; iy++) {
    for (let ix = 0; ix < w; ix++) {
      const theta = Math.PI * iy / hs, phi = 2 * Math.PI * ix / w;
      verts.push(-r * Math.cos(phi) * Math.sin(theta), r * Math.cos(theta), r * Math.sin(phi) * Math.sin(theta));
    }
  }
  const south = verts.length / 3;
  verts.push(0, -r, 0);
  for (let ix = 0; ix < w; ix++) tris.push(0, id(1, ix), id(1, ix + 1));
  for (let iy = 1; iy < hs - 1; iy++) {
    for (let ix = 0; ix < w; ix++) {
      const a = id(iy, ix), b = id(iy, ix + 1), c = id(iy + 1, ix + 1), d = id(iy + 1, ix);
      tris.push(a, c, b, a, d, c);
    }
  }
  for (let ix = 0; ix < w; ix++) tris.push(south, id(hs - 1, ix + 1), id(hs - 1, ix));
  return makeMesh({ verts, tris });
}

function place(mesh, alpha, tx, ty, tz) {
  const verts = mesh.verts.slice(), cos = Math.cos(alpha), sin = Math.sin(alpha);
  for (let i = 0; i < verts.length; i += 3) {
    const x = verts[i], y = verts[i + 1];
    verts[i] = x * cos - y * sin + tx;
    verts[i + 1] = x * sin + y * cos + ty;
    verts[i + 2] += tz;
  }
  return { verts, tris: mesh.tris };
}

function icosphere(level) {
  const t = (1 + Math.sqrt(5)) / 2;
  const verts = [], points = [[-1,t,0], [1,t,0], [-1,-t,0], [1,-t,0], [0,-1,t], [0,1,t],
    [0,-1,-t], [0,1,-t], [t,0,-1], [t,0,1], [-t,0,-1], [-t,0,1]];
  function unit(x, y, z) {
    const id = verts.length / 3, length = Math.sqrt(x * x + y * y + z * z);
    verts.push(x / length, y / length, z / length);
    return id;
  }
  for (const p of points) unit(...p);
  let tris = [0,11,5, 0,5,1, 0,1,7, 0,7,10, 0,10,11, 1,5,9, 5,11,4, 11,10,2, 10,7,6, 7,1,8,
    3,9,4, 3,4,2, 3,2,6, 3,6,8, 3,8,9, 4,9,5, 2,4,11, 6,2,10, 8,6,7, 9,8,1];
  for (let step = 0; step < level; step++) {
    const mids = new Map(), refined = [], n = verts.length / 3;
    function mid(a, b) {
      const key = Math.min(a, b) * n + Math.max(a, b);
      if (!mids.has(key)) mids.set(key, unit(verts[3*a] + verts[3*b], verts[3*a+1] + verts[3*b+1], verts[3*a+2] + verts[3*b+2]));
      return mids.get(key);
    }
    for (let h = 0; h < tris.length; h += 3) {
      const a = tris[h], b = tris[h + 1], c = tris[h + 2], ab = mid(a, b), bc = mid(b, c), ca = mid(c, a);
      refined.push(a, ab, ca, b, bc, ab, c, ca, bc, ab, bc, ca);
    }
    tris = refined;
  }
  return makeMesh({ verts, tris });
}

function rippledSphere(level) {
  const mesh = icosphere(level);
  for (let a = 0; a < mesh.verts.length; a += 3) {
    const p = mesh.verts, scale = 1 + 0.03 * Math.sin(10 * p[a]) * Math.sin(10 * p[a + 1]) * Math.sin(10 * p[a + 2]);
    for (let k = a; k < a + 3; k++) p[k] *= scale;
  }
  return mesh;
}

function gridBox(n) {
  const verts = [], tris = [], ids = new Map();
  function id(axis, side, i, j) {
    const xyz = [0, 0, 0];
    xyz[axis] = side;
    xyz[(axis + 1) % 3] = i;
    xyz[(axis + 2) % 3] = j;
    const key = xyz.join(',');
    if (!ids.has(key)) {
      ids.set(key, verts.length / 3);
      verts.push(...xyz.map(x => x / n - 0.5));
    }
    return ids.get(key);
  }
  for (let axis = 0; axis < 3; axis++) {
    for (const side of [0, n]) {
      for (let i = 0; i < n; i++) {
        for (let j = 0; j < n; j++) {
          const a = id(axis, side, i, j), b = id(axis, side, i + 1, j);
          const c = id(axis, side, i + 1, j + 1), d = id(axis, side, i, j + 1);
          if (side === n) tris.push(a, b, c, a, c, d);
          else tris.push(a, c, b, a, d, c);
        }
      }
    }
  }
  return makeMesh({ verts, tris });
}

function panel() {
  const verts = [], tris = [];
  for (let z = 0; z <= 4; z++) for (let x = 0; x <= 4; x++) verts.push(x / 2 - 1, 0.7, z / 2 - 1);
  for (let z = 0; z < 4; z++) {
    for (let x = 0; x < 4; x++) {
      const i = z * 5 + x;
      tris.push(i, i + 5, i + 1, i + 1, i + 5, i + 6);
    }
  }
  return makeMesh({ verts, tris });
}

function ferryman() {
  const body = place(frustum(0.22, 0.34, 1.25, 10), 0, -5.4, 1.62, 0);
  const head = place(sphere(0.17, 10, 8), 0, -5.4, 2.42, 0);
  const hat = place(frustum(0, 0.55, 0.3, 14), 0, -5.4, 2.66, 0);
  const pole = place(frustum(0.045, 0.045, 7.4, 6), -0.62, -7.3, 1.3, 0.25);
  return { body, pole, mesh: mergeMeshes([body, head, hat, pole], { partNames: ['body','head','hat','pole'] }) };
}

const unitBox = () => box8(0, 0, 0, 1, 1, 1);
const tetra = () => makeMesh({ verts: [1,1,1, 1,-1,-1, -1,1,-1, -1,-1,1, 1,0,0], tris: [0,1,2, 0,3,1, 0,2,3, 1,3,2, 0,1,4] });
function near(actual, expected, tolerance) {
  assert.ok(Math.abs(actual - expected) < tolerance, `实际 ${actual}，期望 ${expected}，容差 ${tolerance}`);
}

function uprightTetra(height, extraVerts = []) {
  return makeMesh({ verts: [-1,0,-1, 1,0,-1, 0,0,1, 0,height,0, ...extraVerts],
    tris: [0,1,2, 0,3,1, 1,3,2, 2,3,0] });
}

function stepLimit(mesh) {
  const lengths = [];
  for (let f = 0; f < mesh.tris.length; f += 3) {
    for (let j = 0; j < 3; j++) {
      const a = 3 * mesh.tris[f + j], b = 3 * mesh.tris[f + (j + 1) % 3];
      lengths.push(Math.hypot(...[0, 1, 2].map(k => mesh.verts[a + k] - mesh.verts[b + k])));
    }
  }
  lengths.sort((a, b) => a - b);
  return Math.min(0.025 * meshBounds(mesh).diag, 0.35 * lengths[Math.floor(lengths.length / 2)]);
}

test('二面角按棱长加权，排除退化面和非流形边', () => {
  const box = computeDihedralHygiene(unitBox());
  assert.deepEqual([...box.creaseVerts], Array(8).fill(1));
  assert.equal(box.panelRmsDeg, 0);
  near(box.sharpEdgeFrac, 12 / (12 + 6 * Math.sqrt(2)), 1e-12);
  const extra = computeDihedralHygiene(tetra());
  assert.equal(extra.sharpEdgeFrac, 1);
  assert.equal(extra.panelRmsDeg, 0);
  assert.deepEqual([...extra.creaseVerts], [1, 1, 1, 1, 0]);
});

test('平均曲率在球面带方向、在平板和孤立点上为零', () => {
  const mesh = icosphere(4);
  assert.equal(mesh.verts.length / 3, 2562);
  assert.equal(mesh.tris.length / 3, 5120);
  mesh.verts = mesh.verts.map(x => x * 2);
  const outward = computeVertexMeanCurvature(mesh);
  assert.ok(outward.every(h => h >= 0.45 && h <= 0.6));
  near(outward.reduce((a, b) => a + b, 0) / outward.length, 0.5, 0.005);
  for (let i = 0; i < mesh.tris.length; i += 3) [mesh.tris[i+1], mesh.tris[i+2]] = [mesh.tris[i+2], mesh.tris[i+1]];
  assert.ok(computeVertexMeanCurvature(mesh).every(h => h >= -0.6 && h <= -0.45));
  assert.ok(computeVertexMeanCurvature(panel()).every(h => Math.abs(h) < 1e-12));
  const h = computeVertexMeanCurvature(tetra());
  assert.ok(h.every(Number.isFinite));
  assert.equal(h[4], 0);
  assert.equal(computeVertexMeanCurvature({ verts: [...unitBox().verts, 9, 9, 9], tris: unitBox().tris })[8], 0);
});

test('波纹球三轮降噪、保体积、钉底，重复运行逐位相同', () => {
  const mesh = rippledSphere(4), before = structuredClone(mesh), result = fairPositions(mesh);
  const repeat = fairPositions(mesh);
  assert.deepEqual(new Uint8Array(result.verts.buffer), new Uint8Array(repeat.verts.buffer));
  assert.deepEqual(result, repeat);
  assert.deepEqual(mesh, before);
  assert.notEqual(result.verts.buffer, mesh.verts.buffer);
  near(result.panelRmsBefore, 4.9268, 1e-3);
  assert.ok(result.panelRmsAfter <= 0.7 * result.panelRmsBefore);
  assert.ok(result.volumeRelDelta < 1e-4);
  assert.equal(result.iterations, 3);
  assert.equal(result.aborted, null);
  const yMin = Math.min(...mesh.verts.filter((_, k) => k % 3 === 1));
  for (let a = 0; a < mesh.verts.length; a += 3) {
    if (mesh.verts[a + 1] === yMin) assert.deepEqual(result.verts.slice(a, a + 3), mesh.verts.slice(a, a + 3));
  }
});

test('钉住盒角和细分盒全部 44 个硬棱顶点，磨平起伏的顶面', () => {
  const box = box8(0, 0, 0, 2, 1, 0.5), fixed = fairPositions(box);
  assert.deepEqual(fixed.verts, box.verts);
  assert.equal(fixed.pinnedCount, 8);
  assert.equal(fixed.maxDisplacement, 0);
  assert.equal(fixed.iterations, 3);
  assert.equal(fixed.volumeBefore, 1);
  const mesh = gridBox(4), p = mesh.verts;
  assert.equal(p.length / 3, 98);
  assert.equal(mesh.tris.length / 3, 192);
  for (let i = 0; i < p.length; i += 3) {
    if (p[i + 1] !== 0.5 || Math.abs(p[i]) >= 0.5 || Math.abs(p[i + 2]) >= 0.5) continue;
    const a = (p[i] + 0.5) * 4, b = (p[i + 2] + 0.5) * 4;
    p[i + 1] += (a + b) % 2 ? -0.02 : 0.02;
  }
  const { creaseVerts } = computeDihedralHygiene(mesh, { creaseDeg: 60 }), result = fairPositions(mesh);
  assert.equal(creaseVerts.reduce((a, b) => a + b, 0), 44);
  for (let i = 0; i < creaseVerts.length; i++) {
    if (creaseVerts[i]) assert.deepEqual(result.verts.slice(3*i, 3*i+3), p.slice(3*i, 3*i+3));
  }
  assert.ok(result.panelRmsAfter <= 0.7 * result.panelRmsBefore);
  assert.ok(result.volumeRelDelta < 1e-4);
});

test('摆渡人检出撑杆悬浮、帽底穿头，双向量距', () => {
  const { body, pole, mesh } = ferryman(), before = structuredClone(mesh);
  const report = auditGeometry(mesh);
  assert.equal(report.components, 4);
  assert.equal(report.contactIslands, 2);
  assert.equal(report.macroDisconnectedCount, 1);
  assert.equal(report.microFloatingCount, 0);
  assert.equal(report.floating.length, 1);
  const [rod] = report.floating;
  assert.equal(rod.comp, 3);
  assert.deepEqual(rod.parts, [3]);
  assert.equal(rod.macro, true);
  near(rod.share, 0.0881318, 1e-6);
  near(rod.gap, 0.3826555235, 1e-9);
  assert.equal(report.floatingShare, rod.share);
  assert.equal(report.minFloatingGap, rod.gap);
  assert.equal(report.withinIntersections, 0);
  assert.equal(report.crossIntersections, 34);
  assert.equal(report.intersectionsTruncated, false);
  near(auditGeometry(mergeMeshes([body, pole])).minFloatingGap, 0.8040128136, 1e-9);
  assert.deepEqual(auditGeometry(mesh), report);
  assert.deepEqual(auditGeometry(mesh, { bvh: buildBvh(mesh) }), report);
  const { symErr, symErrX, symErrZ, ...rest } = auditGeometry(mesh, { seed: 2 });
  assert.notEqual(symErr, report.symErr);
  assert.notEqual(symErrX, report.symErrX);
  assert.notEqual(symErrZ, report.symErrZ);
  assert.deepEqual({ ...rest, symErr: report.symErr, symErrX: report.symErrX, symErrZ: report.symErrZ }, report);
  assert.deepEqual(mesh, before);
});

test('开口扇面的自由顶点符合固定边界的解析解，原有塌面不阻塞迭代', () => {
  // 孤立点把地面降到 y=0，四条开口边上的点全靠边界条件固定。
  const fan = makeMesh({ verts: [-1,1,-1, 1,1,-1, 1,1,1, -1,1,1, 0,1.1,0, 0,0,0],
    tris: [4,1,0, 4,2,1, 4,3,2, 4,0,3] });
  const result = fairPositions(fan, { iters: 1, restore: 0, creaseDeg: 180 });
  const area = Math.sqrt(1 + 0.1 * 0.1), mass = 4 * area / 3;
  const time = 0.0025 * 0.25 * (8 + 1.1 * 1.1);
  near(result.verts[13], 1 + 0.1 * mass / (mass + 4 * time / area), 1e-12);
  assert.equal(result.pinnedCount, 5);
  assert.deepEqual(result.verts.slice(0, 12), fan.verts.slice(0, 12));
  assert.ok(result.volumeRelDelta > 1e-4);
  const degenerate = fairPositions(tetra());
  assert.equal(degenerate.iterations, 3);
  assert.equal(degenerate.aborted, null);
  const distant = fairPositions(box8(2**42, -(2**40), 2**41, 2, 1, 0.5));
  assert.equal(distant.volumeBefore, 1);
  assert.equal(distant.volumeAfter, 1);
});

test('接触容差、等大主岛的次序和微小悬浮件的占比', () => {
  for (const g of [0, 0.005, 0.02, 0.5]) {
    const report = auditGeometry(mergeMeshes([unitBox(), box8(1 + g, 0, 0, 1, 1, 1)]));
    if (g <= 0.005) {
      assert.equal(report.contactIslands, 1);
      assert.deepEqual(report.floating, []);
    } else {
      assert.equal(report.contactIslands, 2);
      assert.equal(report.macroDisconnectedCount, 1);
      assert.equal(report.floating[0].comp, 1);
      near(report.minFloatingGap, g, 1e-12);
    }
  }
  const tiny = auditGeometry(mergeMeshes([unitBox(), box8(3, 0, 0, 0.1, 0.1, 0.1)]));
  assert.equal(tiny.microFloatingCount, 1);
  assert.equal(tiny.macroDisconnectedCount, 0);
  near(tiny.floating[0].share, 0.001 / 1.001, 1e-12);
  near(tiny.minFloatingGap, 2.45, 1e-12);
});

test('按共顶点分件：同标签跨件、不同标签件内和截断交对', () => {
  const joined = mergeMeshes([unitBox(), box8(0, 0, 0, 2, 0.1, 0.3)]);
  joined.triPart.fill(0);
  const bar = auditGeometry(joined);
  assert.equal(bar.withinIntersections, 0);
  assert.equal(bar.crossIntersections, 20);
  assert.equal(bar.contactIslands, 1);
  const capped = auditGeometry(joined, { maxPairs: 1 });
  assert.equal(capped.crossIntersections, 1);
  assert.equal(capped.intersectingFaces, 2);
  assert.equal(capped.intersectionsTruncated, true);
  const box = box8(0.5, 0.5, 0.5, 1, 1, 1);
  const spike = auditGeometry({ verts: [...box.verts, 2,0.4,0.5, 2,0.6,0.5, 2,0.5,0.6],
    tris: [...box.tris, 0,9,8, 0,10,9, 0,8,10, 8,9,10], triPart: [...Array(12).fill(0), 1,1,1,1] });
  assert.equal(spike.components, 1);
  assert.equal(spike.withinIntersections, 3);
  assert.equal(spike.crossIntersections, 0);
});

test('开口件按面积占比；同一悬浮岛内逐件计数并列出各自部件号', () => {
  const square = makeMesh({ verts: [0,0,0, 1,0,0, 1,1,0, 0,1,0], tris: [0,1,2, 0,2,3] });
  const mesh = mergeMeshes([unitBox(), place(square, 0, 2, 0, 0), place(square, 0, 3, 0, 0)]);
  mesh.triPart.set([9, 2, 9, 9], 12);
  const audit = auditGeometry(mesh);
  assert.equal(audit.components, 3);
  assert.equal(audit.contactIslands, 2);
  assert.equal(audit.macroDisconnectedCount, 2);
  near(audit.floatingShare, 0.2, 1e-12);
  assert.deepEqual(audit.floating.map(f => f.parts), [[2, 9], [9]]);
  for (const f of audit.floating) near(f.share, 0.1, 1e-12);
  const unnamed = auditGeometry({ verts: mesh.verts, tris: mesh.tris });
  assert.deepEqual(unnamed.floating.map(f => f.parts), [[], []]);
});

test('面积重心镜面对称误差与固定种子的面积采样', () => {
  const box = auditGeometry(box8(3, 1, -2, 2, 1, 0.5));
  for (const err of [box.symErrX, box.symErrZ, box.symErr]) assert.ok(err < 1e-12);
  const asym = auditGeometry(mergeMeshes([unitBox(), box8(0.75, 0, 0.75, 0.5, 0.5, 0.5)]));
  near(asym.symErrX, 0.0555627, 1e-6);
  near(asym.symErrZ, 0.0543216, 1e-6);
  assert.equal(asym.symErr, asym.symErrZ);
  assert.ok(asym.symErr > 0.03);
});

test('空网格和无面的点云、小网格、错误参数与输入所有权', () => {
  for (const verts of [[], [1, 2, 3]]) {
    const mesh = { verts, tris: [] };
    assert.deepEqual(computeDihedralHygiene(mesh), { sharpEdgeFrac: 0, panelRmsDeg: 0, creaseVerts: new Uint8Array(0) });
    assert.deepEqual(computeVertexMeanCurvature(mesh), new Float64Array(0));
    assert.deepEqual(fairPositions(mesh), { verts: Float64Array.from(verts), iterations: 0, aborted: null, unconvergedSolves: 0,
      pinnedCount: 0, panelRmsBefore: 0, panelRmsAfter: 0, volumeBefore: 0, volumeAfter: 0, volumeRelDelta: 0, maxDisplacement: 0 });
    assert.deepEqual(auditGeometry(mesh), { components: 0, contactIslands: 0, floatingShare: 0, minFloatingGap: 0, floating: [],
      macroDisconnectedCount: 0, microFloatingCount: 0, withinIntersections: 0, crossIntersections: 0, intersectingFaces: 0,
      intersectionsTruncated: false, sharpEdgeFrac: 0, panelRmsDeg: 0, symErr: 0, symErrX: 0, symErrZ: 0 });
  }
  const tri = { verts: [0,0,0, 1,0,0, 0,1,0], tris: [0,1,2] };
  const small = fairPositions(tri);
  assert.deepEqual(small.verts, Float64Array.from(tri.verts));
  assert.equal(small.iterations, 0);
  for (const options of [{iters: 0}, {iters: 17}, {iters: 1.5}, {tau: 0}, {tau: 0.201}, {restore: 1}, {restore: NaN}, {creaseDeg: 0}]) {
    assert.throws(() => fairPositions(tri, options), RangeError);
  }
  for (const options of [{gapTolRatio: -1}, {gapTolRatio: Infinity}, {macroShareThresh: 1}, {symSamples: 16}, {symSamples: 2049},
    {symSamples: 32.5}, {maxPairs: 0}, {maxPairs: 2**53}, {seed: 0.5}, {creaseDeg: 181}, {bvh: buildBvh(unitBox())}]) {
    assert.throws(() => auditGeometry(tri, options), RangeError);
  }
  assert.throws(() => computeDihedralHygiene(tri, { creaseDeg: NaN }), RangeError);
  for (const fn of [computeDihedralHygiene, computeVertexMeanCurvature, fairPositions, auditGeometry]) {
    assert.throws(() => fn({ ...tri, tris: [0,1,3] }), { name: 'RangeError', message: 'tris 顶点索引越界' });
    assert.throws(() => fn({ ...tri, verts: [NaN, 0, 0] }), TypeError);
  }
});

test('底面渐变带内的三个钉点逐位固定', () => {
  const mesh = uprightTetra(3, [0, -1e-6, 0]);
  const result = fairPositions(mesh, { creaseDeg: 180 });
  assert.equal(result.pinnedCount, 4);
  assert.deepEqual(result.verts.subarray(0, 9), mesh.verts.subarray(0, 9));
});

test('细高四面体沿体积梯度回正', () => {
  const result = fairPositions(uprightTetra(10), { iters: 1, tau: 0.2, restore: 0, creaseDeg: 180 });
  assert.ok(result.volumeRelDelta < 1e-4, String(result.volumeRelDelta));
});

test('单轮与收尾投影的合成位移守住两步上限', () => {
  const box = unitBox();
  box.verts[3 * 1 + 1] += 1;
  box.verts[3 * 5 + 2] += 1;
  // 抬高一个角使半边中位数主导限步，能区分单看光顺位移和限制合成位移。
  const tall = unitBox();
  tall.verts[3 * 1 + 1] += 30;
  tall.verts[1] -= 1;
  for (const mesh of [box, tall]) {
    const maxStep = stepLimit(mesh);
    const result = fairPositions(mesh, { iters: 1, tau: 0.2, restore: 0, creaseDeg: 180 });
    assert.equal(result.iterations, 1);
    assert.ok(result.maxDisplacement <= 2 * maxStep + 1e-12, `${result.maxDisplacement} > ${2 * maxStep}`);
  }
});

test('零初值自由顶点接受固定边界的右端贡献', () => {
  const fan = makeMesh({ verts: [-1,1,-1, 1,1,-1, 1,1,1, -1,1,1, 0,0,0, 0,-1,0],
    tris: [4,1,0, 4,2,1, 4,3,2, 4,0,3] });
  const result = fairPositions(fan, { iters: 1, restore: 0, creaseDeg: 180 });
  const area = Math.sqrt(2), mass = 4 * area / 3;
  const time = 0.0025 * 0.25 * (8 + 2 * 2), boundary = 4 * time / area;
  near(result.verts[13], boundary / (mass + boundary), 1e-12);
  assert.equal(result.unconvergedSolves, 0);

  // 令质量项与固定边界贡献相消；有效右端为零，非零初值仍须解到零。
  const y = -0.01, slant = Math.sqrt(1 + (1 - y) * (1 - y));
  fan.verts[13] = y;
  const tau = -(4 * slant / 3) * y / (4 / slant) / (0.25 * (8 + 2 * 2));
  const cancelled = fairPositions(fan, { iters: 1, tau, restore: 0, creaseDeg: 180 });
  near(cancelled.verts[13], 0, 1e-12);
  assert.equal(cancelled.unconvergedSolves, 0);
});

test('外部 BVH 的坐标与索引逐元素匹配', () => {
  const tri = makeMesh({ verts: [0,0,0, 1,0,0, 0,1,0], tris: [0,1,2] });
  const result = auditGeometry(tri);
  for (const mesh of [tri, structuredClone(tri)]) assert.deepEqual(auditGeometry(tri, { bvh: buildBvh(mesh) }), result);
  for (const mesh of [place(tri, 0, 100, 0, 0), { ...tri, tris: Uint32Array.of(1, 2, 0) }]) {
    assert.throws(() => auditGeometry(tri, { bvh: buildBvh(mesh) }), { name: 'RangeError', message: 'bvh 不是由这个网格建的' });
  }
});

test('翻面盒按面积占比，远处另一盒不改变结果', () => {
  const flipped = unitBox();
  [flipped.tris[1], flipped.tris[2]] = [flipped.tris[2], flipped.tris[1]];
  for (const z of [3, 5]) {
    const report = auditGeometry(mergeMeshes([flipped, box8(0, 0, z, 1, 1, 1)]));
    assert.equal(report.floating[0].comp, 0);
    near(report.floating[0].share, 1 / 3, 1e-12);
  }
});

test('穿插已并岛时无需建立子 BVH', async () => {
  const mesh = mergeMeshes([unitBox(), box8(0, 0, 0, 2, 0.1, 0.3)]);
  const bvh = buildBvh(mesh), session = new Session();
  session.connect();
  try {
    await session.post('Profiler.enable');
    await session.post('Profiler.startPreciseCoverage', { callCount: true, detailed: false });
    assert.equal(auditGeometry(mesh, { bvh }).contactIslands, 1);
    const { result } = await session.post('Profiler.takePreciseCoverage');
    const url = new URL('../../engine/form/bvh.js', import.meta.url).href;
    const calls = result.find(script => script.url === url).functions;
    // 覆盖率只列执行过的函数；已提供整网格 BVH，本例应完全省去子树构建。
    assert.equal(calls.find(fn => fn.functionName === 'buildBvh')?.ranges[0].count ?? 0, 0);
  } finally {
    session.disconnect();
  }
});

test('两万独立三角形格阵逐件成岛', () => {
  const verts = [], tris = [];
  for (let z = 0; z < 100; z++) {
    for (let x = 199; x >= 0; x--) {
      const i = verts.length / 3;
      verts.push(x,0,z, x+0.0625,0,z, x,0,z+0.0625);
      tris.push(i, i + 1, i + 2);
    }
  }
  const mesh = makeMesh({ verts, tris });
  const report = auditGeometry(mesh, { gapTolRatio: 0.0001 });
  assert.equal(report.components, 20000);
  assert.equal(report.contactIslands, 20000);
  assert.equal(report.floating.length, 19999);
  assert.equal(report.minFloatingGap, 1 - 0.0625);
});

test('退化面自己的一对反向半边不算封闭：该件按面积占比', () => {
  const hanging = uprightTetra(3, [2, 0, -1]);
  const withSliver = makeMesh({ verts: hanging.verts, tris: [...hanging.tris, 1, 4, 1] });
  const report = auditGeometry(mergeMeshes([withSliver, place(uprightTetra(3), 0, 10, 0, 0)]));
  assert.equal(meshStats(withSliver).watertight, false);
  assert.equal(report.components, 2);
  // 两件面积相同：开口件按面积得 1/2，封闭件按体积得 1，归一后是 1/3 与 2/3。
  near(report.floating[0].share, 1 / 3, 1e-12);
  assert.equal(report.floating[0].comp, 0);
});

test('主岛由多件靠接触串成时，悬浮件的间隙取到最近的那一件', () => {
  const row = [0, 1.0005, 2.001].map(x => box8(x, 0, 0, 1, 1, 1));
  const report = auditGeometry(mergeMeshes([...row, box8(2.901, 0, 0, 0.2, 0.2, 0.2)]));
  assert.equal(report.components, 4);
  assert.equal(report.contactIslands, 2);
  assert.equal(report.floating.length, 1);
  assert.equal(report.floating[0].comp, 3);
  near(report.floating[0].gap, 0.3, 1e-12);
  near(report.minFloatingGap, 0.3, 1e-12);
});

test('整步回正会压塌面时减半再试，细长盒的体积差比整步丢弃时小', () => {
  const sliver = makeMesh({ verts: [-20,0,-0.2, 16.4,-0.0035,0, -10,0,-0.16, 18,0,0, -10,0,0.2, 17,-0.00324,0.2,
    -10,0.0035,0.1, 18,0,0.2], tris: unitBox().tris });
  const result = fairPositions(sliver, { iters: 4, tau: 0.2, restore: 0, creaseDeg: 180 });
  // 整步丢弃时体积差 28.99%；减半重试后 7.16%，并如实报在 volumeRelDelta 里。
  near(result.volumeRelDelta, 0.071649, 1e-5);
  const after = meshStats({ verts: result.verts, tris: sliver.tris }).volume, before = meshStats(sliver).volume;
  near(Math.abs(after - before) / Math.abs(before), result.volumeRelDelta, 1e-9);
});
