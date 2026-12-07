import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mulberry } from '../../engine/core/math.js';
import {
  makeMesh, fromGeometry, toGeometry, mergeMeshes, meshBounds, buildAdjacency, meshStats, hashMesh,
  buildBvh, raycast, occluded, closestPtOnTri, closestPoint, selfIntersectingTris, countSelfIntersections,
  buildSdfGrid3D, sampleSdf3D, evalSdfAo13Tap,
} from '../../engine/form/bvh.js';

function cube(open = false) {
  const verts = [0,0,0, 1,0,0, 1,1,0, 0,1,0, 0,0,1, 1,0,1, 1,1,1, 0,1,1];
  const tris = [0,2,1, 0,3,2, 4,5,6, 4,6,7, 0,4,7, 0,7,3, 1,2,6, 1,6,5, 0,1,5, 0,5,4, 3,7,6, 3,6,2];
  return makeMesh({ verts, tris: open ? tris.slice(0, -6) : tris });
}

function translate(mesh, d) {
  return makeMesh({ ...mesh, verts: mesh.verts.map((x, i) => x + d[i % 3]) });
}

function torus(rows, cols) {
  const verts = [], tris = [];
  for (let i = 0; i < rows; i++) {
    const u = 2 * Math.PI * i / rows;
    for (let j = 0; j < cols; j++) {
      const v = 2 * Math.PI * j / cols, r = 2 + Math.cos(v) / 2;
      verts.push(r * Math.cos(u), Math.sin(v) / 2, r * Math.sin(u));
      const a = i * cols + j, b = i * cols + (j + 1) % cols;
      const c = (i + 1) % rows * cols + j, d = (i + 1) % rows * cols + (j + 1) % cols;
      tris.push(a, b, c, b, d, c);
    }
  }
  return makeMesh({ verts, tris });
}

function sphere(levels) {
  const points = [[1,0,0], [0,0,1], [-1,0,0], [0,0,-1], [0,1,0], [0,-1,0]];
  let faces = [];
  for (let i = 0; i < 4; i++) faces.push([i, (i + 1) % 4, 4], [(i + 1) % 4, i, 5]);
  for (let level = 0; level < levels; level++) {
    const n = points.length, mids = new Map();
    function middle(a, b) {
      const key = Math.min(a, b) * n + Math.max(a, b);
      if (mids.has(key)) return mids.get(key);
      const p = points[a].map((x, k) => x + points[b][k]), len = Math.hypot(...p);
      const i = points.push(p.map(x => x / len)) - 1;
      mids.set(key, i);
      return i;
    }
    faces = faces.flatMap(([a, b, c]) => {
      const x = middle(a, b), y = middle(b, c), z = middle(c, a);
      return [[a,x,z], [b,y,x], [c,z,y], [x,y,z]];
    });
  }
  return makeMesh({ verts: points.flat(), tris: faces.flat() });
}

const single = () => makeMesh({ verts: [0,0,0, 1,0,0, 0,1,0], tris: [0,1,2] });
const add = (a, b) => a.map((v, k) => v + b[k]);
const sub = (a, b) => a.map((v, k) => v - b[k]);
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

test('网格类型、长度、有限数与索引在转换前后均受校验', () => {
  const mesh = single();
  assert.ok(mesh.verts instanceof Float64Array && mesh.tris instanceof Uint32Array);
  assert.equal(makeMesh(mesh).verts, mesh.verts);
  assert.equal(makeMesh(mesh).tris, mesh.tris);
  for (const [key, bad] of [['verts', [0, 1]], ['verts', [NaN, 0, 0]], ['tris', [0,1,3]],
    ['tris', [-1,0,1]], ['tris', [0,1,1.5]], ['tris', [0,1,2 ** 32]], ['tris', [1,0]],
    ['uvs', []], ['colors', Array(9).fill(1e100)], ['triMat', [65536]], ['triPart', [Infinity]],
    ['partNames', [undefined]]]) {
    assert.throws(() => makeMesh({ ...mesh, [key]: bad }), e =>
      (e instanceof TypeError || e instanceof RangeError) && e.message.includes(key));
  }
  assert.throws(() => makeMesh({}), /verts/);
  assert.throws(() => makeMesh({ verts: [] }), /tris/);
});

test('读几何属性、材质与部件，拼接索引及共有通道', () => {
  const attrs = { position: { array: single().verts }, uv: { array: [0,0, 1,0, 0,1] },
    color: { array: [1,0,0,1, 0,1,0,1, 0,0,1,1], itemSize: 4 } };
  const m = fromGeometry({ attributes: attrs }, { part: 0, mat: 6, partName: '壳' });
  assert.deepEqual(m.colors, new Float32Array([1,0,0, 0,1,0, 0,0,1]));
  assert.deepEqual(m.uvs, Float32Array.from(attrs.uv.array));
  assert.deepEqual(m.tris, new Uint32Array([0,1,2]));
  assert.deepEqual(m.triPart, new Uint16Array([0]));
  assert.deepEqual(m.triMat, new Uint16Array([6]));
  assert.equal(fromGeometry({ attributes: attrs }, { part: 3, partName: '柄' }).partNames[3], '柄');
  const both = mergeMeshes([m, m], { partNames: ['上', '下'] });
  assert.deepEqual(both.partNames, ['上', '下']);
  assert.deepEqual(both.triPart, new Uint16Array([0, 1]));
  assert.deepEqual(both.triMat, new Uint16Array([6, 6]));
  assert.deepEqual(both.colors, Float32Array.from([...m.colors, ...m.colors]));
  assert.deepEqual(both.uvs, Float32Array.from([...m.uvs, ...m.uvs]));
  assert.deepEqual(both.tris, new Uint32Array([0,1,2, 3,4,5]));
  const mixed = mergeMeshes([m, single()]);
  assert.deepEqual(mixed.partNames, ['壳', 'part1']);
  for (const field of ['uvs', 'colors', 'triMat']) assert.ok(!(field in mixed));
});

test('缓冲几何往返保持属性和单精度位置', async () => {
  const library = await import('three');
  const m = makeMesh({ ...translate(single(), [Math.PI, -1 / 3, 1e-10]),
    uvs: [0,0, 1,0, 0,1], colors: Array(9).fill(0.25) });
  const geo = toGeometry(m, library);
  assert.ok(geo instanceof library.BufferGeometry);
  assert.ok(geo.attributes.position.array instanceof Float32Array);
  assert.ok(geo.index.array instanceof Uint32Array);
  const back = fromGeometry(geo);
  assert.deepEqual(back.verts, m.verts.map(Math.fround));
  for (const key of ['tris', 'uvs', 'colors']) assert.deepEqual(back[key], m[key]);
});

test('交错布局的位置与贴图坐标、归一化整数的颜色按换算后的值读出', async () => {
  const { BufferGeometry, BufferAttribute, InterleavedBuffer, InterleavedBufferAttribute } = await import('three');
  // 每个顶点五个数：位置 xyz 后面跟着贴图坐标 uv。
  const packed = new InterleavedBuffer(new Float32Array([0,0,0, 0,0,  2,0,0, 1,0,  0,3,0, 0,1,  0,0,4, 0.5,0.5]), 5);
  const geo = new BufferGeometry();
  geo.setAttribute('position', new InterleavedBufferAttribute(packed, 3, 0));
  geo.setAttribute('uv', new InterleavedBufferAttribute(packed, 2, 3));
  geo.setAttribute('color', new BufferAttribute(new Uint8Array([255,0,0,255, 0,255,0,255, 0,0,255,255, 51,102,204,0]), 4, true));
  geo.setIndex([0,2,1, 0,1,3]);
  const m = fromGeometry(geo);
  assert.deepEqual(m.verts, new Float64Array([0,0,0, 2,0,0, 0,3,0, 0,0,4]));
  assert.deepEqual(m.uvs, new Float32Array([0,0, 1,0, 0,1, 0.5,0.5]));
  assert.deepEqual(m.colors, new Float32Array([1,0,0, 0,1,0, 0,0,1, 0.2,0.4,0.8]));
  assert.deepEqual(m.tris, new Uint32Array([0,2,1, 0,1,3]));
  // 归一化的短整数位置（量化过的模型）同样换算成浮点。
  const quantized = new BufferGeometry();
  quantized.setAttribute('position', new BufferAttribute(new Int16Array([0,0,0, 32767,0,0, 0,-32767,0]), 3, true));
  assert.deepEqual(fromGeometry(quantized).verts, new Float64Array([0,0,0, 1,0,0, 0,-1,0]));
});

test('盒子面积、体积、水密性以及按最小面号排列的边连通块', () => {
  const c = cube(), s = meshStats(c), adj = buildAdjacency(c);
  assert.deepEqual(s, { nVerts: 8, nTris: 12, area: 6, volume: 1, bounds: meshBounds(c),
    boundaryEdges: 0, nonManifoldEdges: 0, windingConflicts: 0, components: 1, watertight: true });
  assert.deepEqual(s.bounds, { min: [0,0,0], max: [1,1,1], center: [.5,.5,.5], size: [1,1,1], diag: Math.sqrt(3) });
  assert.equal(adj.edgeCount, 18);
  for (let h = 0; h < adj.triNbr.length; h++) {
    const t = adj.triNbr[h];
    assert.ok(t >= 0 && adj.triNbr.subarray(3 * t, 3 * t + 3).includes(Math.floor(h / 3)));
  }
  assert.equal(meshStats(cube(true)).boundaryEdges, 4);
  assert.equal(meshStats(cube(true)).watertight, false);
  const two = mergeMeshes([c, translate(c, [3,0,0])]);
  assert.equal(meshStats(two).components, 2);
  assert.deepEqual(buildAdjacency(two).triComp, new Uint32Array(24).fill(1, 12));
  [c.tris[0], c.tris[1]] = [c.tris[1], c.tris[0]];
  assert.equal(meshStats(c).windingConflicts, 3);
  assert.equal(meshStats(c).watertight, false);
});

test('三个面共享的边具有非流形标记，三个面仍然连通', () => {
  const adj = buildAdjacency(makeMesh({ verts: [0,0,0, 1,0,0, 0,1,0, 0,0,1, 0,-1,0],
    tris: [0,1,2, 1,0,3, 0,1,4] }));
  assert.equal(adj.nonManifoldEdges, 1);
  assert.equal(adj.boundaryEdges, 6);
  assert.equal(adj.windingConflicts, 0);
  assert.equal(adj.components, 1);
  assert.deepEqual(adj.triNbr, new Int32Array([-2,-1,-1, -2,-1,-1, -2,-1,-1]));
});

// 独立暴力参考：用平面方程求射线参数，用二阶内积矩阵判定投影是否在面内。
// 外部点直接比较三条线段的距离，不复用被测模块的区域划分或求交函数。
function referenceFaces(mesh) {
  return Array.from({ length: mesh.tris.length / 3 }, (_, i) => {
    const [a, b, c] = [0,1,2].map(k => {
      const start = 3 * mesh.tris[3 * i + k];
      return Array.from(mesh.verts.subarray(start, start + 3));
    });
    const e = sub(b, a), f = sub(c, a), g = sub(c, b);
    const ee = dot(e, e), ef = dot(e, f), ff = dot(f, f);
    const normal = [e[1]*f[2] - e[2]*f[1], e[2]*f[0] - e[0]*f[2], e[0]*f[1] - e[1]*f[0]];
    return { a, b, e, f, g, ee, ef, ff, gg: dot(g, g), det: ee*ff - ef*ef, normal, normSq: dot(normal, normal) };
  });
}

function projectedInside(face, x, y, z) {
  const { e, f, ee, ef, ff, det } = face;
  const de = x*e[0] + y*e[1] + z*e[2], df = x*f[0] + y*f[1] + z*f[2];
  const u = de*ff - df*ef, v = df*ee - de*ef;
  return u >= 0 && v >= 0 && u + v <= det;
}

function bruteRay(faces, p, dir) {
  let t = Infinity;
  for (const face of faces) {
    const { a, normal } = face, den = dot(normal, dir);
    if (!den) continue;
    const x = p[0] - a[0], y = p[1] - a[1], z = p[2] - a[2];
    const s = -(x*normal[0] + y*normal[1] + z*normal[2]) / den;
    if (s >= 0 && s < t && projectedInside(face, x + s*dir[0], y + s*dir[1], z + s*dir[2])) t = s;
  }
  return t;
}

function segSq(x, y, z, e, den) {
  const s = Math.max(0, Math.min(1, (x*e[0] + y*e[1] + z*e[2]) / den));
  return (x-s*e[0])**2 + (y-s*e[1])**2 + (z-s*e[2])**2;
}

function bruteDist(faces, p) {
  let sq = Infinity;
  for (const face of faces) {
    const { a, b, e, f, g, ee, ff, gg, normal, normSq } = face;
    const x = p[0] - a[0], y = p[1] - a[1], z = p[2] - a[2];
    if (projectedInside(face, x, y, z)) {
      sq = Math.min(sq, (x*normal[0] + y*normal[1] + z*normal[2])**2 / normSq);
    } else {
      sq = Math.min(sq, segSq(x,y,z,e,ee), segSq(x,y,z,f,ff), segSq(p[0]-b[0],p[1]-b[1],p[2]-b[2],g,gg));
    }
  }
  return Math.sqrt(sq);
}

function vector(r, scale) {
  return Array.from({ length: 3 }, () => (2*r() - 1) * scale);
}

test('5120 面圆环上的 2000 条射线和 2000 个最近点逐一对照暴力参考', () => {
  const mesh = torus(64, 40), bvh = buildBvh(mesh), faces = referenceFaces(mesh), r = mulberry(1701);
  let hits = 0;
  for (let i = 0; i < 2000; i++) {
    const p = vector(r, 3), dir = i % 2 ? vector(r, 2) : sub([2,0,0], p);
    const t = bruteRay(faces, p, dir), hit = raycast(bvh, p, dir);
    assert.equal(hit !== null, Number.isFinite(t));
    if (hit) { hits++; assert.ok(Math.abs(hit.t - t) < 1e-9 * Math.abs(t)); }
    assert.equal(occluded(bvh, p, dir), Number.isFinite(t));
    const tMax = r();
    assert.equal(occluded(bvh, p, dir, { tMax }), t <= tMax);
    const query = vector(r, 3), dist = bruteDist(faces, query);
    const nearest = closestPoint(bvh, query);
    assert.ok(Math.abs(nearest.dist - dist) < 1e-9 * dist);
    assert.ok(Math.abs(Math.hypot(...sub(query, nearest.point)) - dist) < 1e-9 * dist);
  }
  assert.ok(hits > 0 && hits < 2000);
});

test('平移五万米后，两种节点坐标模式都与原始查询一致', () => {
  const mesh = torus(24, 16), d = [50000,-30000,12000], moved = translate(mesh, d);
  const base = buildBvh(mesh), trees = [true, false].map(originShift => buildBvh(moved, { originShift }));
  assert.deepEqual(trees[0].shift, meshBounds(moved).center);
  assert.deepEqual(trees[1].shift, [0,0,0]);
  const r = mulberry(902);
  for (let i = 0; i < 200; i++) {
    const p = vector(r, 3), dir = i % 2 ? vector(r, 1) : sub([2,0,0], p), q = add(p, d);
    const hit = raycast(base, p, dir), nearest = closestPoint(base, p);
    for (const tree of trees) {
      const movedHit = raycast(tree, q, dir);
      assert.equal(Boolean(hit), Boolean(movedHit));
      if (hit) assert.ok(Math.abs(hit.t - movedHit.t) < 1e-7);
      assert.ok(Math.abs(nearest.dist - closestPoint(tree, q).dist) < 1e-7);
    }
  }
});

test('干净细分球、面贴面和穿插盒子的成对统计、部件与截断', () => {
  const clean = buildBvh(sphere(3));
  assert.deepEqual(countSelfIntersections(clean), { total: 0, within: 0, cross: 0 });
  const c = cube();
  for (const offset of [[1,0,0], [1,1,0], [1,1,1]]) {
    const touching = buildBvh(mergeMeshes([c, translate(c, offset)]));
    assert.equal(selfIntersectingTris(touching).pairs.length, 0);
  }
  const mesh = mergeMeshes([c, translate(c, [.31,.43,.57])]);
  const tree = buildBvh(mesh), result = selfIntersectingTris(tree);
  assert.equal(result.within, 0);
  assert.ok(result.cross > 0);
  assert.equal(result.pairs.length, 2 * result.cross);
  assert.equal(result.truncated, false);
  const flags = new Uint8Array(24);
  let prev = -1;
  for (let k = 0; k < result.pairs.length; k += 2) {
    const i = result.pairs[k], j = result.pairs[k + 1];
    assert.ok(i < 12 && j >= 12 && j < 24 && 24*i + j > prev);
    prev = 24*i + j;
    flags[i] = flags[j] = 1;
  }
  assert.deepEqual(result.flags, flags);
  assert.deepEqual(countSelfIntersections(tree), { total: result.cross, within: 0, cross: result.cross });
  for (const maxPairs of [0, 1, result.cross]) {
    const limited = selfIntersectingTris(tree, { maxPairs });
    assert.equal(limited.truncated, maxPairs < result.cross);
    assert.deepEqual(limited.pairs, result.pairs.slice(0, 2 * maxPairs));
    assert.equal(limited.cross, maxPairs);
  }
  const onePart = buildBvh(makeMesh({ verts: mesh.verts, tris: mesh.tris }));
  assert.deepEqual(countSelfIntersections(onePart), { total: result.cross, within: result.cross, cross: 0 });
  assert.deepEqual(selfIntersectingTris(onePart).pairs, result.pairs);
});

test('交线长度按空间距离计，共面、共顶点号与仅落在边上的交线不计', () => {
  const verts = [0,0,0, 2,0,0, 0,2,0, .5,.25,-1, .5,.25,1, .5,1.25,0];
  const mesh = makeMesh({ verts, tris: [0,1,2, 3,4,5] });
  const bvh = buildBvh(mesh), diag = bvh.bounds.diag;
  assert.deepEqual(selfIntersectingTris(bvh, { eps: .99 / diag }).pairs, new Uint32Array([0,1]));
  assert.equal(countSelfIntersections(bvh, { eps: 1.01 / diag }).total, 0);
  for (const other of [
    [.5,.25,0, .75,.25,0, .5,.5,0],
    [.5,.25,0, .5,1.25,0, .5,.25,1],
    [.5,.25,0, .5,1.25,1, .5,.25,1],
  ]) {
    const tree = buildBvh(makeMesh({ verts: [...verts.slice(0, 9), ...other], tris: mesh.tris }));
    assert.equal(countSelfIntersections(tree, { eps: 0 }).total, 0);
  }
  const shared = buildBvh(makeMesh({ verts, tris: [0,1,2, 0,3,4] }));
  assert.equal(countSelfIntersections(shared).total, 0);
});

test('摘要使用通道视图的原始字节并区分可选通道', () => {
  const m = single(), copy = makeMesh({ verts: [...m.verts], tris: [...m.tris] }), hash = hashMesh(m);
  assert.match(hash, /^[0-9a-f]{16}$/);
  assert.equal(hash, hashMesh(copy));
  const padded = new Float64Array(m.verts.length + 2).fill(123);
  padded.set(m.verts, 1);
  assert.equal(hashMesh({ ...m, verts: padded.subarray(1, -1) }), hash);
  copy.verts[0] += .01;
  assert.notEqual(hashMesh(copy), hash);
  const different = [m, { ...m, triMat: [0] }, { ...m, triPart: [0] }, { ...m, partNames: [] },
    { ...m, partNames: ['壳'] }, { ...m, colors: Array(9).fill(0) }, { ...m, uvs: Array(6).fill(0) }];
  assert.equal(new Set(different.map(v => hashMesh(makeMesh(v)))).size, different.length);
});

test('两万面四叉层次的数组确定、叶容量受限且每个盒子包住子树', () => {
  const source = readFileSync(new URL('../../engine/form/bvh.js', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /from\s*['"]three['"]/);
  const mesh = translate(torus(100, 100), [50000,-30000,12000]), b = buildBvh(mesh), repeat = buildBvh(mesh);
  assert.equal(b.mesh, mesh);
  assert.ok(b.nodeCount < 20000 * .65);
  assert.ok(b._childCount.includes(4));
  for (const key of ['triOrder', ...Object.keys(b).filter(k => k.startsWith('_'))]) {
    assert.ok(ArrayBuffer.isView(b[key]));
    assert.deepEqual(Buffer.from(b[key].buffer, b[key].byteOffset, b[key].byteLength),
      Buffer.from(repeat[key].buffer, repeat[key].byteOffset, repeat[key].byteLength));
  }
  assert.deepEqual(b.triOrder.slice().sort(), Uint32Array.from({ length: 20000 }, (_, i) => i));
  function check(node) {
    const f = b._first[node], children = b._childCount[node], n = b._leafSize[node];
    if (children) {
      assert.ok(children >= 2 && children <= 4);
      for (let j = f; j < f + children; j++) {
        for (let k = 0; k < 3; k++) {
          assert.ok(b._boxes[6*j + k] >= b._boxes[6*node + k]);
          assert.ok(b._boxes[6*j + k + 3] <= b._boxes[6*node + k + 3]);
        }
        check(j);
      }
    } else {
      assert.ok(n >= 1 && n <= 4);
      for (let j = f; j < f + n; j++) {
        for (let corner = 0; corner < 3; corner++) {
          const start = 3 * mesh.tris[3*b.triOrder[j] + corner];
          for (let k = 0; k < 3; k++) {
            const x = mesh.verts[start + k];
            assert.ok(b._boxes[6*node + k] + b.shift[k] <= x && x <= b._boxes[6*node + k + 3] + b.shift[k]);
          }
        }
      }
    }
  }
  check(0);
});

test('空网格和无面的顶点集都可建树，范围外返回空结果', () => {
  for (const verts of [[], [5,6,7]]) {
    const mesh = makeMesh({ verts, tris: [] }), b = buildBvh(mesh);
    assert.equal(b.nodeCount, 0);
    assert.equal(meshStats(mesh).watertight, false);
    assert.equal(meshStats(mesh).components, 0);
    assert.deepEqual(meshBounds(mesh).center, verts.length ? verts : [0,0,0]);
    assert.equal(meshBounds(mesh).diag, 0);
    assert.equal(raycast(b, [0,0,0], [1,0,0]), null);
    assert.equal(occluded(b, [0,0,0], [1,0,0]), false);
    assert.equal(closestPoint(b, [0,0,0]), null);
    assert.deepEqual(selfIntersectingTris(b), { pairs: new Uint32Array(), within: 0, cross: 0,
      flags: new Uint8Array(), truncated: false });
  }
});

test('单面正反向、非单位方向、闭区间和等距时的面号', () => {
  const mesh = single(), b = buildBvh(mesh);
  assert.equal(b.nodeCount, 1);
  const p = [.25,.25,1], forward = [0,0,-2], reverse = [0,0,2];
  assert.deepEqual(raycast(b, p, forward, { tMin: .5, tMax: .5, backfaces: false }),
    { tri: 0, t: .5, u: .25, v: .25, backface: false });
  assert.equal(raycast(b, [.25,.25,-1], reverse).backface, true);
  assert.equal(raycast(b, [.25,.25,-1], reverse, { backfaces: false }), null);
  assert.equal(raycast(b, p, forward, { tMin: .51 }), null);
  assert.equal(raycast(b, p, [0,0,0]), null);
  assert.equal(occluded(b, p, forward, { tMax: .49 }), false);
  assert.equal(occluded(b, p, forward, { tMin: .5, tMax: .5 }), true);
  assert.deepEqual(closestPoint(b, p, { maxDist: 1 }), { dist: 1, point: [.25,.25,0], tri: 0, bary: [.5,.25,.25] });
  assert.equal(closestPoint(b, p, { maxDist: .9 }), null);
  const duplicates = buildBvh(makeMesh({ verts: mesh.verts, tris: Array.from({ length: 60 }, (_, i) => i % 3) }),
    { bins: 2, maxLeaf: 1 });
  assert.equal(raycast(duplicates, p, forward).tri, 0);
  assert.equal(closestPoint(duplicates, p).tri, 0);
  assert.ok(duplicates._leafSize.every(n => n <= 1));
});

test('最近点覆盖三个顶点、三条边、面内以及退化的线段和点', () => {
  const a = [0,0,0], b = [1,0,0], c = [0,1,0], out = new Float64Array(3);
  for (const [query, point] of [
    [[-1,-1,1], a], [[2,-1,1], b], [[-1,2,1], c], [[.5,-1,1], [.5,0,0]],
    [[-1,.5,1], [0,.5,0]], [[1,1,1], [.5,.5,0]], [[.25,.25,1], [.25,.25,0]],
  ]) {
    assert.equal(closestPtOnTri(query, a, b, c, out), out);
    assert.deepEqual([...out], point);
  }
  assert.deepEqual(closestPtOnTri([.5,1,0], a, b, [2,0,0]), [.5,0,0]);
  assert.deepEqual(closestPtOnTri([1,2,3], b, b, b), b);
});

test('闭球半径可复用返回距离，零半径可命中三角形表面', () => {
  const b = buildBvh(single()), p = [2,3,4], nearest = closestPoint(b, p);
  assert.deepEqual(closestPoint(b, p, { maxDist: nearest.dist }), nearest);
  for (const q of [[.3,.2,0], [.17,0,0], [0,.31,0], [0,1,0]]) {
    const hit = closestPoint(b, q, { maxDist: 0 });
    assert.deepEqual(hit.point, q);
    assert.equal(hit.dist, 0);
  }
  const distant = raycast(b, [1e16,1e16,1e16], [-1,-1,-1]);
  assert.equal(distant.t, 1e16);
  assert.equal(Math.abs(distant.u) + Math.abs(distant.v), 0);
});

function horizontalGrid(x0, x1, z0, z1, y, cells) {
  const verts = [], tris = [], row = cells + 1;
  for (let j = 0; j <= cells; j++) {
    for (let i = 0; i <= cells; i++) {
      verts.push(x0 + (x1 - x0) * i / cells, y, z0 + (z1 - z0) * j / cells);
      if (i < cells && j < cells) {
        const a = j * row + i;
        tris.push(a, a + row, a + 1, a + 1, a + row, a + row + 1);
      }
    }
  }
  return makeMesh({ verts, tris });
}

function scaledBox(min, max) {
  const mesh = cube();
  return translate({ ...mesh, verts: mesh.verts.map((x, i) => x * (max[i % 3] - min[i % 3])) }, min);
}

function surfaceSamples(mesh, count, boxes) {
  const faces = referenceFaces(mesh), cumulative = [];
  let area = 0;
  for (const face of faces) cumulative.push(area += Math.sqrt(face.normSq) / 2);
  const points = [], normals = [];
  let t = 0;
  for (let i = 0; i < count; i++) {
    while (cumulative[t] < (i + 0.5) * area / count) t++;
    const { a, e, f, normal, normSq } = faces[t];
    let u = (0.5 + i * 0.7548776662) % 1, v = (0.5 + i * 0.5698402910) % 1;
    if (u + v > 1) { u = 1 - u; v = 1 - v; }
    const p = a.map((x, k) => x + u * e[k] + v * f[k]), n = normal.map(x => x / Math.sqrt(normSq));
    if (p[1] < 1e-9 && (n[1] < -0.5 || boxes.some(([lo, hi]) =>
      p[0] >= lo[0] && p[0] <= hi[0] && p[2] >= lo[2] && p[2] <= hi[2]))) continue;
    points.push(...p);
    normals.push(...n);
  }
  return { points: new Float64Array(points), normals: new Float32Array(normals) };
}

const goldenAngle = Math.PI * (3 - Math.sqrt(5));
const hemisphere64 = Array.from({ length: 64 }, (_, i) => {
  const s = (i + 0.5) / 64, angle = i * goldenAngle;
  return [Math.sqrt(s) * Math.cos(angle), Math.sqrt(s) * Math.sin(angle), Math.sqrt(1 - s)];
});

function rayOpenness(bvh, points, normals, radius) {
  const result = new Float64Array(points.length / 3), dir = [0, 0, 0], options = { tMax: radius };
  for (let i = 0; i < result.length; i++) {
    const normal = normals.subarray(3 * i, 3 * i + 3), length = Math.hypot(...normal);
    const n = Array.from(normal, x => x / length);
    const p = n.map((x, k) => points[3 * i + k] + 1e-4 * radius * x);
    const axis = Math.abs(n[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0];
    const cross = (a, b) => [a[1]*b[2] - a[2]*b[1], a[2]*b[0] - a[0]*b[2], a[0]*b[1] - a[1]*b[0]];
    const tangent = cross(axis, n), len = Math.hypot(...tangent);
    const t = tangent.map(x => x / len), b = cross(n, t);
    let open = 0;
    for (const [dt, db, dn] of hemisphere64) {
      for (let k = 0; k < 3; k++) dir[k] = dt * t[k] + db * b[k] + dn * n[k];
      if (!occluded(bvh, p, dir, options)) open++;
    }
    result[i] = open / 64;
  }
  return result;
}

function eachGridPoint({ dims: [nx, ny, nz], origin, h, data }, visit) {
  for (let k = 0; k < nz; k++) {
    for (let j = 0; j < ny; j++) {
      for (let i = 0; i < nx; i++) {
        visit([origin[0] + i * h, origin[1] + j * h, origin[2] + k * h], data[(k * ny + j) * nx + i]);
      }
    }
  }
}

test('三盒、地面和双面悬板上的开阔度对照 64 条射线，重复烘焙逐字节一致', t => {
  const floor = horizontalGrid(-2, 2, -2, 2, 0, 8), plate = horizontalGrid(0.6, 1.8, -1.6, -0.4, 0.5, 2);
  const boxes = [[[-1, 0, -1], [-0.4, 1, -0.4]], [[0.2, 0, -0.8], [0.6, 0.6, 0.9]], [[-0.9, 0, 0.4], [0.1, 0.35, 0.7]]];
  const mesh = mergeMeshes([floor, ...boxes.map(([lo, hi]) => scaledBox(lo, hi)), plate,
    { ...plate, tris: plate.tris.slice().reverse() }]);
  const before = hashMesh(mesh), bvh = buildBvh(mesh), radius = 0.4;
  const { points, normals } = surfaceSamples(mesh, 400, boxes);
  const savedPoints = points.slice(), savedNormals = normals.slice();
  const sdf = buildSdfGrid3D(mesh, { res: 48 });
  const ao = evalSdfAo13Tap(sdf, points, normals, { radius });
  const rays = rayOpenness(bvh, points, normals, radius);
  const mean = values => values.reduce((sum, x) => sum + x, 0) / values.length;
  const avg = mean(ao), ref = mean(rays);
  let absError = 0, covariance = 0, variance = 0, refVariance = 0;
  for (let i = 0; i < ao.length; i++) {
    assert.ok(ao[i] >= 0 && ao[i] <= 1);
    absError += Math.abs(ao[i] - rays[i]);
    covariance += (ao[i] - avg) * (rays[i] - ref);
    variance += (ao[i] - avg) ** 2;
    refVariance += (rays[i] - ref) ** 2;
  }
  const mae = absError / rays.length, correlation = covariance / Math.sqrt(variance * refVariance);
  t.diagnostic(`样本 ${rays.length}，MAE ${mae.toFixed(6)}，相关系数 ${correlation.toFixed(6)}`);
  assert.ok(mae < 0.05 && correlation >= 0.90);
  assert.equal(sdf.signed, true);
  eachGridPoint(sdf, (p, d) => { if (p[1] < 0) assert.ok(d > 0); });
  assert.deepEqual(new Uint8Array(buildSdfGrid3D(mesh).data.buffer), new Uint8Array(sdf.data.buffer));
  assert.deepEqual(evalSdfAo13Tap(sdf, points, normals, { radius }), ao);
  assert.equal(hashMesh(mesh), before);
  assert.deepEqual(points, savedPoints);
  assert.deepEqual(normals, savedNormals);
});

test('半米球的连续距离、每个格点的误差界、精确种子和格外延拓', t => {
  const mesh = sphere(5);
  mesh.verts = mesh.verts.map(x => x / 2);
  const sdf = buildSdfGrid3D(mesh), tree = buildBvh(mesh), { h } = sdf;
  assert.equal(sdf.signed, true);
  assert.deepEqual(sdf.dims, [48, 48, 48]);
  assert.deepEqual(sdf.origin, [-0.62, -0.62, -0.62]);
  assert.equal(h, 1.24 / 47);
  assert.equal(sdf.diag, meshBounds(mesh).diag);
  assert.ok(sdf.data instanceof Float32Array);
  let sampleMax = 0, gridMax = 0, seedMax = 0;
  for (let i = 0; i < 2000; i++) {
    const y = 1 - 2 * (i + 0.5) / 2000, ring = Math.sqrt(1 - y * y), angle = i * goldenAngle;
    const r = 0.05 + 0.55 * ((i * 0.7548776662) % 1);
    const d = sampleSdf3D(sdf, r * ring * Math.cos(angle), r * y, r * ring * Math.sin(angle));
    sampleMax = Math.max(sampleMax, Math.abs(d - (r - 0.5)));
  }
  assert.ok(sampleMax <= 0.5 * h);
  eachGridPoint(sdf, (p, d) => {
    const exact = closestPoint(tree, p).dist, error = Math.abs(d) - exact;
    assert.ok(error >= -1e-6 && error <= 0.5 * h);
    gridMax = Math.max(gridMax, Math.abs(error));
    if (exact <= h) seedMax = Math.max(seedMax, Math.abs(error));
  });
  assert.ok(seedMax <= 1e-6);
  const outside = sampleSdf3D(sdf, 3, 0, 0);
  assert.ok(Math.abs(outside - 2.5) <= 0.5 * h && outside >= 2.5 - 1e-6);
  assert.ok(Math.abs(sampleSdf3D(sdf, 4, 0, 0) - outside - 1) <= 1e-9);
  t.diagnostic(`最大误差 / h：球面公式 ${(sampleMax / h).toFixed(6)}，逐格最近点 ${(gridMax / h).toFixed(6)}，` +
    `种子 ${(seedMax / h).toExponential(3)}`);
});

test('开口盒无号，封闭盒只在内部为负，退化三角形仍贡献种子', () => {
  const sdf = buildSdfGrid3D(cube()), open = buildSdfGrid3D(cube(true));
  assert.equal(sdf.signed, true);
  eachGridPoint(sdf, (p, d) => {
    if (p.every(x => x > 0.05 && x < 0.95)) assert.ok(d < 0);
    if (p.some(x => x < -0.05 || x > 1.05)) assert.ok(d > 0);
  });
  assert.equal(open.signed, false);
  assert.ok(open.data.every(x => x >= 0));
  const line = makeMesh({ verts: [2,0,0, 2,0.5,0, 2,1,0], tris: [0,1,2] });
  const mixed = buildSdfGrid3D(mergeMeshes([cube(), line]), { res: 16 });
  assert.equal(mixed.signed, true);
  assert.ok(mixed.data.every(Number.isFinite));
  assert.ok(sampleSdf3D(mixed, 2, 0.5, 0) < mixed.h);
  for (const mesh of [makeMesh({ verts: [], tris: [] }), makeMesh({ verts: Array(9).fill(1), tris: [0,1,2] })]) {
    assert.throws(() => buildSdfGrid3D(mesh), RangeError);
  }
  for (const res of [15, 97, 48.5]) assert.throws(() => buildSdfGrid3D(cube(), { res }), RangeError);
});

test('开阔地面、自定义最远探针和深槽底部的开阔度', t => {
  const floor = horizontalGrid(-2, 2, -2, 2, 0, 8), radius = 0.4, flat = buildSdfGrid3D(floor);
  const points = new Float32Array([-1,0,-1, 0,0,0, 1,0,1]), normals = new Float64Array([0,1,0, 0,2,0, 0,3,0]);
  const weights = new Float32Array(13);
  weights[3] = 1;
  for (const opts of [{ radius }, { radius, weights }]) {
    assert.ok(evalSdfAo13Tap(flat, points, normals, opts).every(x => x >= 1 - 1e-6));
  }
  const mesh = mergeMeshes([floor, scaledBox([-1, 0, -1], [-0.15, 1, 1]), scaledBox([0.15, 0, -1], [1, 1, 1])]);
  const p = points.subarray(3, 6), n = normals.subarray(3, 6);
  const [ao] = evalSdfAo13Tap(buildSdfGrid3D(mesh), p, n, { radius });
  const [ref] = rayOpenness(buildBvh(mesh), p, n, radius);
  t.diagnostic(`槽底开阔度 ${ao.toFixed(6)}，射线 ${ref.toFixed(6)}`);
  assert.ok(ao < 0.6 && Math.abs(ao - ref) <= 0.1);
});

test('遮蔽的点、法线、半径、权重与格子结构检查覆盖空输入', () => {
  const sdf = buildSdfGrid3D(single(), { res: 16 }), p = new Float32Array(3), n = new Float64Array([0,0,1]);
  const empty = new Float32Array();
  assert.deepEqual(evalSdfAo13Tap(sdf, empty, empty), empty);
  for (const weights of [Array(12).fill(1), [...Array(12).fill(1), NaN]]) {
    assert.throws(() => evalSdfAo13Tap(sdf, p, n, { weights }), RangeError);
  }
  for (const radius of [0, -1, NaN, Infinity]) assert.throws(() => evalSdfAo13Tap(sdf, p, n, { radius }), RangeError);
  for (const bad of [new Float32Array(2), new Float32Array(6)]) {
    assert.throws(() => evalSdfAo13Tap(sdf, bad, n), RangeError);
  }
  for (const bad of [new Float64Array([Infinity,0,0]), new Float32Array([0,NaN,0])]) {
    assert.throws(() => evalSdfAo13Tap(sdf, p, bad), TypeError);
    assert.throws(() => evalSdfAo13Tap(sdf, bad, n), TypeError);
  }
  assert.throws(() => evalSdfAo13Tap(sdf, p, p), RangeError);
  assert.throws(() => evalSdfAo13Tap(sdf, new Float64Array(6), new Float64Array([1,0,0, 0,1e-13,0])),
    err => err instanceof RangeError && err.message.includes('1'));
  for (const fields of [{ dims: [2,2] }, { dims: [2,2,1] }, { dims: [2,2,2.5] }, { h: 0 }, { h: NaN }, { data: [] }]) {
    assert.throws(() => evalSdfAo13Tap({ ...sdf, ...fields }, empty, empty), TypeError);
  }
});

test('逐个选择 13 个权重，对照带斜率的解析场和各环的升序位置', () => {
  // 二进制分数在格点上可精确存储。两条水平斜率区分环内方位，常数项区分轴向探针的远近。
  const field = (x, y, z) => y / 2 + x / 8 + z / 16 + 1 / 64;
  const sdf = { dims: [5, 5, 5], h: 1, origin: [-2, -2, -2], diag: 10, data: new Float32Array(125) };
  let index = 0;
  eachGridPoint(sdf, p => { sdf.data[index++] = field(...p); });
  const expected = [0.15, 0.35, 0.60, 0.95].map(y => field(0, y, 0) / y);
  for (const [t, tilt, start] of [[0.5, 40, 0], [0.7, 65, 45]]) {
    const angle = tilt * Math.PI / 180, y = t * Math.cos(angle), ring = [];
    for (let i = 0; i < 4; i++) {
      const azimuth = (start + 90 * i) * Math.PI / 180, span = t * Math.sin(angle);
      ring.push(field(span * Math.sin(azimuth), y, span * Math.cos(azimuth)) / y);
    }
    expected.push(...ring.sort((a, b) => a - b));
  }
  expected.push(field(0, 1.5, 0) / 1.5);
  const p = new Float64Array(3), n = new Float32Array([0, 1, 0]);
  for (let i = 0; i < 13; i++) {
    const weights = Array(13).fill(0);
    weights[i] = 1;
    assert.equal(evalSdfAo13Tap(sdf, p, n, { weights })[0], Math.fround(expected[i]));
  }
  // 零距离处即使采样位移小到舍入为零，开阔度也应为零。
  sdf.data.fill(0);
  assert.equal(evalSdfAo13Tap(sdf, p, n, { radius: Number.MIN_VALUE })[0], 0);
});

test('菱形棱柱的轮廓棱和顶点按解析内外定号', () => {
  const base = [[0,.5], [.5,0], [1,.5], [.5,1]];
  const verts = [0, 1].flatMap(z => base.flatMap(([x, y]) => [x, y, z]));
  const sdf = buildSdfGrid3D(makeMesh({ verts, tris: cube().tris }), { res: 32 });
  const outside = sampleSdf3D(sdf, 1, 1, .48);
  assert.ok(outside > 0, String(outside));
  eachGridPoint(sdf, ([x, y, z], d) => {
    const side = Math.max(Math.abs(x - .5) + Math.abs(y - .5) - .5, -z, z - 1);
    if (Math.abs(side) > 1e-9) assert.equal(Math.sign(d), Math.sign(side));
  });
});

test('排在封闭盒之前的共面开口片不改变外部符号', () => {
  const a = translate(cube(), [-2,0,0]), b = translate(cube(), [0,-2,0]);
  const mesh = mergeMeshes([{ ...a, tris: a.tris.slice(12, 18) }, { ...b, tris: b.tris.slice(24, 30) }, a, b]);
  const d = sampleSdf3D(buildSdfGrid3D(mesh), .5, .5, .5);
  assert.ok(d > 0, String(d));
});

test('重叠盒、同向内壳和反向空腔按有向穿越累加', t => {
  const outer = cube(), inner = scaledBox([.3,.3,.3], [.7,.7,.7]);
  const pair = other => buildSdfGrid3D(mergeMeshes([outer, other]));
  const overlap = pair(translate(cube(), [.4,.4,.4])), solid = pair(inner);
  const hollow = pair({ ...inner, tris: inner.tris.slice().reverse() });
  const values = [sampleSdf3D(overlap, .7, .7, .7), sampleSdf3D(solid, .5, .5, .5),
    sampleSdf3D(hollow, .5, .5, .5), sampleSdf3D(hollow, .15, .5, .5)];
  t.diagnostic('重叠、嵌套、空腔、壳间 ' + values.map(d => d.toFixed(6)).join(' / '));
  assert.deepEqual(values.map(Math.sign), [-1, -1, 1, -1]);
});

test('局部绕序矛盾只排除所在的连通件', () => {
  const twisted = cube();
  [twisted.tris[0], twisted.tris[1]] = [twisted.tris[1], twisted.tris[0]];
  const alone = buildSdfGrid3D(twisted);
  assert.equal(alone.signed, false);
  assert.ok(alone.data.every(d => d >= 0));
  const mixed = buildSdfGrid3D(mergeMeshes([twisted, translate(cube(), [2,0,0])]));
  assert.equal(mixed.signed, true);
  assert.ok(sampleSdf3D(mixed, .5, .5, .5) > 0 && sampleSdf3D(mixed, 2.5, .5, .5) < 0);
});

test('斜三角形的种子面重算与 200 个格点的精确距离', () => {
  const mesh = makeMesh({ verts: [0,0,0, 1,0,0, 0,1,1], tris: [0,1,2] });
  const sdf = buildSdfGrid3D(mesh, { res: 16 }), bvh = buildBvh(mesh), random = mulberry(1701);
  const [nx, ny] = sdf.dims, d = sdf.data[(12 * ny + 14) * nx + 2];
  assert.ok(Math.abs(d - 0.116908) <= 1e-6, String(d));
  for (let i = 0; i < 200; i++) {
    const at = Math.floor(random() * sdf.data.length);
    const p = [at % nx, Math.floor(at / nx) % ny, Math.floor(at / (nx * ny))].map((v, a) => sdf.origin[a] + v * sdf.h);
    const exact = closestPoint(bvh, p).dist;
    assert.ok(sdf.data[at] >= exact - 1e-9 && sdf.data[at] <= exact + sdf.h);
  }
});

test('格距、对角线平方或单精度距离越界时报错', () => {
  for (const edge of [1e160, 1e40, Number.MIN_VALUE]) {
    const mesh = makeMesh({ verts: [0,0,0, edge,0,0, 0,edge,0], tris: [0,1,2] });
    assert.throws(() => buildSdfGrid3D(mesh), RangeError, String(edge));
  }
});

test('格外距离在米制坐标计算，极远点仍有限', () => {
  const sdf = buildSdfGrid3D(single());
  for (const x of [1e150, 1e308]) {
    const boxDistance = x - (sdf.origin[0] + sdf.h * (sdf.dims[0] - 1));
    const d = sampleSdf3D(sdf, x, 0, 0);
    assert.ok(Number.isFinite(d) && Math.abs(d / boxDistance - 1) <= 1e-9, String(d));
  }
  assert.throws(() => sampleSdf3D(sdf, Infinity, 0, 0), TypeError);
});

test('恒定场的默认权重逐位稳定，相对权重归一化', () => {
  const sdf = { dims: [5,5,5], origin: [-2,-2,-2], h: 1, diag: 10, data: new Float32Array(125).fill(.05) };
  const p = new Float64Array(3), n = new Float32Array([0,1,0]);
  const sample = weights => evalSdfAo13Tap(sdf, p, n, { weights })[0];
  assert.equal(sample(), 0.1328514963388443);
  const unit = sample(Array(13).fill(1 / 13));
  assert.ok(unit < 1 && unit > 0);
  for (const scale of [1, Number.MAX_VALUE, Number.MIN_VALUE]) assert.equal(sample(Array(13).fill(scale)), unit);
  const relative = Uint16Array.from({ length: 13 }, (_, i) => i), saved = relative.slice();
  assert.equal(sample(relative), sample(Array.from(relative, w => w / 78)));
  assert.deepEqual(relative, saved);
});

test('负权重、全零和长度错误均抛出范围错误', () => {
  const sdf = buildSdfGrid3D(single()), p = new Float32Array(3), n = new Float32Array([0,1,0]);
  for (const weights of [[-1, ...Array(12).fill(1)], Array(13).fill(0), Array(12).fill(1)]) {
    assert.throws(() => evalSdfAo13Tap(sdf, p, n, { weights }), RangeError);
  }
});
