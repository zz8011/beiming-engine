import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mulberry } from '../../engine/core/math.js';
import { buildAdjacency, hashMesh, makeMesh, meshStats } from '../../engine/form/bvh.js';
import { subdivideLoop } from '../../engine/form/subdiv.js';

const point = (m, v) => Array.from(m.verts.subarray(3*v, 3*v+3));
const distance = (a, b) => Math.hypot(a[0]-b[0], a[1]-b[1], a[2]-b[2]);
const sphereVolume = Math.PI / 6;

function indexed(faces) {
  const verts = [], tris = [], ids = new Map();
  for (const face of faces) {
    for (const p of face) {
      const key = p.join(',');
      if (!ids.has(key)) {
        ids.set(key, verts.length / 3);
        verts.push(...p);
      }
      tris.push(ids.get(key));
    }
  }
  return makeMesh({ verts, tris });
}

function ico(level) {
  const g = (1 + Math.sqrt(5)) / 2;
  const project = p => p.map(x => x / (2*Math.hypot(...p)));
  const points = [[-1,g,0],[1,g,0],[-1,-g,0],[1,-g,0],[0,-1,g],[0,1,g],
    [0,-1,-g],[0,1,-g],[g,0,-1],[g,0,1],[-g,0,-1],[-g,0,1]];
  let faces = [[0,11,5],[0,5,1],[0,1,7],[0,7,10],[0,10,11],[1,5,9],[5,11,4],[11,10,2],
    [10,7,6],[7,1,8],[3,9,4],[3,4,2],[3,2,6],[3,6,8],[3,8,9],[4,9,5],[2,4,11],
    [6,2,10],[8,6,7],[9,8,1]].map(f => f.map(i => points[i]));
  const middle = (a, b) => a.map((x, k) => (x + b[k])/2);
  for (let i = 0; i < level; i++) {
    faces = faces.flatMap(([a,b,c]) => {
      const ab = middle(a,b), bc = middle(b,c), ca = middle(c,a);
      return [[a,ab,ca],[ab,b,bc],[ca,bc,c],[ab,bc,ca]];
    });
  }
  return indexed(faces.map(f => f.map(project)));
}

function cube(n) {
  const faces = [];
  for (let axis = 0; axis < 3; axis++) {
    for (const sign of [-1, 1]) {
      const at = (i, j) => {
        const p = [0,0,0];
        p[axis] = sign/2;
        p[(axis+1)%3] = i/n - 0.5;
        p[(axis+2)%3] = sign*(j/n - 0.5);
        return p;
      };
      for (let i = 0; i < n; i++) {
        for (let j = 0; j < n; j++) {
          const a = at(i,j), b = at(i+1,j), c = at(i+1,j+1), d = at(i,j+1);
          faces.push([a,b,c], [a,c,d]);
        }
      }
    }
  }
  return indexed(faces);
}

// 纬圈首尾都收为一个极点；圆柱用同一拓扑，极点是端盖中心。
function ringsMesh(cylinder = false) {
  const sectors = 32, intervals = cylinder ? 4 : 16;
  const verts = [0,-0.5,0], tris = [], triMat = [];
  for (let i = 1; i < intervals; i++) {
    const angle = Math.PI*(i/intervals-0.5);
    const y = cylinder ? (i-2)/2 : Math.sin(angle)/2, r = cylinder ? 0.5 : Math.cos(angle)/2;
    for (let j = 0; j < sectors; j++) {
      const phi = 2*Math.PI*j/sectors;
      verts.push(r*Math.cos(phi), y, r*Math.sin(phi));
    }
  }
  const top = verts.length/3;
  verts.push(0,0.5,0);
  const at = (i, j) => 1 + (i-1)*sectors + j%sectors;
  for (let j = 0; j < sectors; j++) {
    tris.push(0, at(1,j), at(1,j+1));
    triMat.push(1);
    for (let i = 1; i < intervals-1; i++) {
      const a = at(i,j), b = at(i,j+1), c = at(i+1,j), d = at(i+1,j+1);
      tris.push(a,c,b, b,c,d);
      triMat.push(0,0);
    }
    tris.push(at(intervals-1,j+1), at(intervals-1,j), top);
    triMat.push(2);
  }
  return makeMesh({ verts, tris, triMat: cylinder ? triMat : undefined });
}

function unpack(mesh) {
  const faces = [];
  for (let h = 0; h < mesh.tris.length; h += 3) {
    faces.push([point(mesh, mesh.tris[h]), point(mesh, mesh.tris[h+1]), point(mesh, mesh.tris[h+2])]);
  }
  return faces;
}

function range(values) {
  let min = Infinity, max = -Infinity;
  for (const x of values) { min = Math.min(min, x); max = Math.max(max, x); }
  return [min, max];
}

// 每个样例同时检查面数、逐层新增顶点数、通道所有权、输入完整性与可重复性。
function checked(input, options = {}) {
  const before = hashMesh(input);
  const result = subdivideLoop(input, options);
  const again = subdivideLoop(input, options);
  const { mesh, levels, tris, residual, capped } = result;
  assert.equal(levels, options.levels ?? 1);
  assert.equal(tris, input.tris.length/3 * 4**levels);
  assert.equal(mesh.tris.length, 3*tris);
  assert.equal(hashMesh(mesh), hashMesh(again.mesh));
  assert.equal(again.residual, residual);
  assert.equal(again.capped, capped);
  assert.deepEqual([again.reverted, again.flipped], [result.reverted, result.flipped]);
  assert.equal(result.flipped, reversedChildren(input, result));
  assert.ok(residual >= 0 && Number.isFinite(residual));
  if (options.compensate === false) assert.deepEqual([capped, result.reverted], [0,0]);
  for (const [name, value] of Object.entries(input)) {
    if (name === 'partNames') assert.notEqual(mesh[name], value);
    else assert.notEqual(mesh[name].buffer, value.buffer);
  }
  assert.deepEqual(Object.keys(mesh).sort(), Object.keys(input).sort());
  if (mesh.verts.length) {
    const x = mesh.verts[0];
    mesh.verts[0] = x + 1;
    assert.equal(hashMesh(input), before);
    mesh.verts[0] = x;
  }
  assert.equal(hashMesh(input), before);
  const source = meshStats(input), stats = meshStats(mesh);
  assert.equal(stats.watertight, source.watertight);
  assert.equal(stats.components, source.components);
  // 直接数各层原始索引边，包括退化面、拆缝和自环。
  let previous = input;
  for (let layer = 1; layer <= levels; layer++) {
    const current = layer === levels ? mesh : subdivideLoop(input, { ...options, levels: layer }).mesh;
    assert.equal(current.verts.length/3, previous.verts.length/3 + buildAdjacency(previous).edgeCount);
    previous = current;
  }
  return { ...result, stats, source };
}

const volumeError = (volume, reference) => volume/reference - 1;

test('细球和密方盒的两层体积误差', t => {
  for (const [name, input, expected, loss, creaseCos] of [
    ['ico3', ico(3), 1280, -0.005, 0.5], ['cube16', cube(16), 3072, -0.0025, -1],
  ]) {
    assert.equal(input.tris.length/3, expected);
    for (const compensate of [true, false]) {
      const { stats, source, residual, capped } = checked(input, { levels: 2, compensate, creaseCos });
      assert.ok(source.watertight);
      const error = volumeError(stats.volume, source.volume);
      assert.ok(compensate ? Math.abs(error) < 0.015 : error <= loss);
      assert.equal(capped, 0);
      t.diagnostic(`${name} 补偿=${compensate} 体积误差=${100*error}% residual=${residual} capped=${capped}`);
    }
  }
});

test('ico2 极限反推的球半径、体积和旧点位置', t => {
  const input = ico(2);
  assert.equal(input.tris.length/3, 320);
  for (const compensate of [true, false]) {
    const { mesh, stats, residual, capped } = checked(input, { levels: 2, compensate });
    assert.ok(stats.watertight);
    const radii = Array.from({ length: stats.nVerts }, (_, i) => Math.hypot(...point(mesh, i)));
    const [lo, hi] = range(radii);
    const [, shift] = range(Array.from({ length: input.verts.length/3 }, (_, i) => distance(point(input,i), point(mesh,i))));
    const error = volumeError(stats.volume, sphereVolume);
    t.diagnostic(`ico2 补偿=${compensate} 半径=[${lo},${hi}] 位移=${shift} 解析体积误差=${100*error}% residual=${residual} capped=${capped}`);
    if (compensate) {
      assert.ok(lo >= 0.495 && hi <= 0.505);
      assert.ok(Math.abs(error) < 0.005 && shift < 0.003 && residual < 1e-4);
      assert.equal(capped, 0);
    } else assert.ok(hi < 0.495 && shift > 0.008);
  }
});

function edgeVertices(mesh, select) {
  const { triNbr } = buildAdjacency(mesh), vertices = new Set();
  let count = 0;
  for (let h = 0; h < triNbr.length; h++) {
    const t = Math.floor(h/3), other = triNbr[h];
    if (other >= 0 && other < t || !select(t, other)) continue;
    vertices.add(mesh.tris[h]);
    vertices.add(mesh.tris[3*t + (h%3+1)%3]);
    count++;
  }
  return { vertices, count };
}

test('开口半球的赤道边界按曲线细分', t => {
  const input = indexed(unpack(ringsMesh()).filter(f => f[0][1]+f[1][1]+f[2][1] > 0));
  assert.equal(meshStats(input).boundaryEdges, 32);
  for (const compensate of [true, false]) {
    const { mesh, stats, residual, capped } = checked(input, { levels: 2, compensate });
    assert.equal(stats.boundaryEdges, 128);
    const { vertices } = edgeVertices(mesh, (_, other) => other === -1);
    const radii = Array.from(vertices, i => {
      const [x,y,z] = point(mesh,i);
      assert.ok(Math.abs(y) <= 1e-12);
      return Math.hypot(x,z);
    });
    const [lo, hi] = range(radii);
    assert.ok(compensate ? lo >= 0.499 && hi <= 0.501 : hi < 0.4985);
    assert.equal(capped, 0);
    t.diagnostic(`半球 补偿=${compensate} 边界半径=[${lo},${hi}] residual=${residual} capped=${capped}`);
  }
});

test('每面独立的 ico2 与共享索引的 ico2 逐角吻合，坐标焊接后封闭', t => {
  const input = ico(2);
  const soup = makeMesh({ verts: unpack(input).flat(2), tris: input.tris.map((_, i) => i) });
  const shared = checked(input, { levels: 2 }), split = checked(soup, { levels: 2 });
  assert.equal(split.tris, shared.tris);
  let error = 0;
  for (let h = 0; h < split.mesh.tris.length; h++) {
    error = Math.max(error, distance(point(split.mesh, split.mesh.tris[h]), point(shared.mesh, shared.mesh.tris[h])));
  }
  assert.ok(error <= 1e-12);
  assert.ok(meshStats(indexed(unpack(split.mesh))).watertight);
  t.diagnostic(`拆缝逐角误差=${error} residual=${split.residual} capped=${split.capped}`);
});

function hemispheres(mesh) {
  return Uint16Array.from({ length: mesh.tris.length/3 }, (_, t) => {
    const h = 3*t;
    return Number(mesh.verts[3*mesh.tris[h]+1]+mesh.verts[3*mesh.tris[h+1]+1]+mesh.verts[3*mesh.tris[h+2]+1] > 0);
  });
}

test('顶点通道按原始边插值，面通道继承，部件分界留在赤道', t => {
  const base = ico(2), parts = hemispheres(base);
  const input = makeMesh({ ...base, uvs: base.verts.filter((_,i) => i%3 !== 1), colors: base.verts.map(Math.abs),
    triMat: parts, triPart: parts.slice(), partNames: ['下','上'] });
  const { mesh, residual, capped } = checked(input);
  for (const [key, width] of [['uvs',2],['colors',3]]) {
    assert.deepEqual(mesh[key].subarray(0, input[key].length), input[key]);
    for (let h = 0; h < base.tris.length; h++) {
      const face = Math.floor(h/3), a = base.tris[h], b = base.tris[3*face + (h%3+1)%3];
      const mid = mesh.tris[12*face + 9 + h%3];
      for (let k = 0; k < width; k++) {
        assert.equal(mesh[key][width*mid+k], Math.fround((input[key][width*a+k]+input[key][width*b+k])/2));
      }
    }
  }
  for (const key of ['triMat','triPart']) {
    for (let i = 0; i < mesh[key].length; i++) assert.equal(mesh[key][i], input[key][Math.floor(i/4)]);
  }
  assert.deepEqual(mesh.partNames, input.partNames);
  const material = checked(makeMesh({ ...base, triMat: parts })).mesh;
  assert.deepEqual(material.verts, subdivideLoop(base).mesh.verts);
  const sphere = ringsMesh(), divided = checked(makeMesh({ ...sphere, triPart: hemispheres(sphere) }), { levels: 2 });
  const seam = edgeVertices(divided.mesh, (a,b) => b >= 0 && divided.mesh.triPart[a] !== divided.mesh.triPart[b]);
  assert.equal(seam.count, 128);
  for (const i of seam.vertices) assert.ok(Math.abs(point(divided.mesh,i)[1]) <= 1e-12);
  t.diagnostic(`ico2 通道 residual=${residual} capped=${capped}；分部球 residual=${divided.residual} capped=${divided.capped}`);
});

test('默认折痕保住方盒角与棱，关闭角度判定后粗方盒按光滑曲面细分', t => {
  const coarse = cube(1);
  assert.equal(coarse.verts.length/3, 8);
  const on = checked(coarse, { levels: 2 }), off = checked(coarse, { levels: 2, compensate: false });
  assert.deepEqual(on.mesh, off.mesh);
  assert.deepEqual(on.mesh.verts.subarray(0, 24), coarse.verts);
  for (let i = 0; i < on.stats.nVerts; i++) {
    assert.ok(point(on.mesh,i).some(x => Math.abs(Math.abs(x)-0.5) <= 1e-12));
  }
  const dense = checked(cube(16), { levels: 2 });
  for (const r of [on, off, dense]) assert.ok(Math.abs(r.stats.volume-1) <= 1e-12);
  for (const compensate of [true, false]) {
    const r = checked(coarse, { levels: 2, compensate, creaseCos: -1 });
    assert.ok(compensate ? r.stats.volume > 1.5 : r.stats.volume < 0.9);
    t.diagnostic(`光滑粗方盒 补偿=${compensate} 体积=${r.stats.volume} residual=${r.residual} capped=${r.capped}`);
  }
  t.diagnostic(`硬边粗/密方盒体积=${on.stats.volume}/${dense.stats.volume} residual=${on.residual}/${dense.residual} capped=${on.capped}/${dense.capped}`);
});

test('封口圆柱端盖保持水平，侧面沿圆周平滑', t => {
  const { mesh, stats, residual, capped } = checked(ringsMesh(true), { levels: 2 });
  assert.ok(stats.watertight);
  const rims = edgeVertices(mesh, (a,b) => b >= 0 && mesh.triMat[a] !== mesh.triMat[b]);
  assert.equal(rims.count, 256);
  for (const i of rims.vertices) assert.ok(Math.abs(Math.abs(point(mesh,i)[1])-0.5) <= 1e-12);
  const radii = [];
  for (let h = 0; h < mesh.tris.length; h++) {
    if (mesh.triMat[Math.floor(h/3)] === 0) {
      const [x,,z] = point(mesh,mesh.tris[h]);
      radii.push(Math.hypot(x,z));
    }
  }
  const [lo, hi] = range(radii);
  assert.ok(lo > 0.4975923633);
  t.diagnostic(`圆柱侧面半径=[${lo},${hi}] 体积=${stats.volume} residual=${residual} capped=${capped}`);
});

test('先校验层数、面数上限与余弦门槛，报错保留完整面数', () => {
  const input = cube(1);
  for (const levels of [0, 1.5, -1, Infinity, NaN]) assert.throws(() => subdivideLoop(input, { levels }), RangeError);
  for (const maxTris of [0, -1, 1.5, Infinity, NaN]) assert.throws(() => subdivideLoop(input, { maxTris }), RangeError);
  for (const creaseCos of [2, -1.5, NaN, Infinity, '0.5']) assert.throws(() => subdivideLoop(input, { creaseCos }), RangeError);
  for (const compensate of ['false', 'true', 0, 1, null]) assert.throws(() => subdivideLoop(input, { compensate }), RangeError);
  for (const [levels, maxTris, expected] of [[10, 2_000_000, '12582912'], [1, 47, '48']]) {
    assert.throws(() => subdivideLoop(input, { levels, maxTris }),
      e => e instanceof RangeError && e.message.includes(expected) && e.message.includes(String(maxTris)));
  }
  assert.equal(checked(input, { levels: 1, maxTris: 48 }).tris, 48);
});

test('空网格独立复制；重复角、共线面、重复坐标、孤立点均输出有限坐标', t => {
  const empty = makeMesh({ verts: [], tris: [], uvs: [], colors: [], triPart: [], triMat: [], partNames: [] });
  assert.equal(checked(empty).tris, 0);
  const loose = makeMesh({ verts: [1,2,3], tris: [], partNames: ['点'] });
  assert.deepEqual(subdivideLoop(loose, { levels: 10 }).mesh, loose);
  const input = makeMesh({ verts: [0,0,0, 1,0,0, 2,0,0, -0,0,0, 0,1,0, 7,8,9],
    tris: [0,0,1, 0,1,2, 3,1,4, 0,3,4] });
  for (const compensate of [true, false]) {
    const { mesh, residual, capped } = checked(input, { levels: 2, compensate });
    assert.ok(mesh.verts.every(Number.isFinite));
    assert.deepEqual(point(mesh,0), point(mesh,3));
    assert.deepEqual(point(mesh,5), [7,8,9]);
    t.diagnostic(`退化面 补偿=${compensate} residual=${residual} capped=${capped}`);
  }
});

test('非流形边与仅共顶点的两片封闭扇均固定其奇异点', () => {
  const nonManifold = makeMesh({ verts: [0,0,0, 1,0,0, 0,1,0, 0,0,1, 1,-1,0],
    tris: [0,1,2, 1,0,3, 0,1,4] });
  const a = checked(nonManifold, { creaseCos: -1 }).mesh;
  assert.deepEqual(a.verts.subarray(0,6), nonManifold.verts.subarray(0,6));
  const tetra = [0,2,1, 0,1,3, 0,3,2, 1,2,3];
  const touching = makeMesh({ verts: [0,0,0, 1,0,0, 0,1,0, 0,0,1, -2,0,0, 0,-2,0, 0,0,-2],
    tris: [...tetra, ...tetra.map(v => v ? v+3 : 0)] });
  const b = checked(touching, { creaseCos: -1 }).mesh;
  assert.deepEqual(point(b,0), [0,0,0]);
});

test('不补偿时一条折痕的端头按光滑点更新，角度变缓后两段子边仍保留折痕', () => {
  const input = makeMesh({ verts: [0,0,0, 2,0,0, 0,1,0, 0.2,0.2,0.3],
    tris: [0,2,1, 0,1,3, 0,3,2, 1,2,3] });
  const options = { compensate: false, creaseCos: -0.8 };
  const first = checked(input, options).mesh;
  const second = checked(input, { ...options, levels: 2 }).mesh;
  const fresh = subdivideLoop(first, options).mesh;
  // 第一面的边 (2,1) 是唯一的折痕；它及其两段的中点均可从各自的中心子面读出。
  const mid = first.tris[10];
  for (const [end, h] of [[2, 12+10], [1, 24+10]]) {
    const expected = point(input,end).map((x,k) => 7/16*x +
      3/16*[0,1,2,3].filter(i => i !== end).reduce((s,i) => s+input.verts[3*i+k], 0));
    assert.deepEqual(point(first,end), expected);
    const quarter = point(first,end).map((x,k) => (x+first.verts[3*mid+k])/2);
    assert.deepEqual(point(second,second.tris[h]), quarter);
    assert.ok(distance(point(fresh,fresh.tris[h]), quarter) > 1e-6);
  }
});

test('拆开的 UV 缝两侧各自插值，相同坐标仍逐位一致', () => {
  const input = makeMesh({ verts: [0,0,0, 1,0,0, 1,1,0, -0,0,0, 1,1,0, 0,1,0],
    tris: [0,1,2, 3,4,5], uvs: [0,0, 1,0, 1,1, 2,0, 3,1, 2,1] });
  const { mesh } = checked(input);
  const a = mesh.tris[11], b = mesh.tris[21];
  assert.notEqual(a, b);
  assert.deepEqual(point(mesh,a), point(mesh,b));
  assert.deepEqual(Array.from(mesh.uvs.subarray(2*a,2*a+2)), [0.5,0.5]);
  assert.deepEqual(Array.from(mesh.uvs.subarray(2*b,2*b+2)), [2.5,0.5]);
});

test('细长四面体触发局部限位，缩放后按长度同比缩放', t => {
  const tetra = makeMesh({ verts: [0,0,0, 0.01,0,0, 0,0.01,0, 0,0,1],
    tris: [0,2,1, 0,1,3, 0,3,2, 1,2,3] });
  for (const scale of [1, 1e-9]) {
    const input = makeMesh({ ...tetra, verts: tetra.verts.map(v => v*scale) });
    const { mesh, residual, capped } = checked(input, { creaseCos: -1 });
    // 四面体四个旧点 Q_i = P_i/4 + 3ΣP/16，且 ΣQ = ΣP，可独立还原补偿结束时的 P。
    const ids = [0,1,2,3], sums = [0,1,2].map(k => ids.reduce((s,i) => s+mesh.verts[3*i+k], 0));
    let error = 0;
    for (const i of ids) {
      const p = point(mesh,i).map((x,k) => 4*x - 3/4*sums[k]);
      const v = point(input,i), lengths = ids.filter(j => i !== j).map(j => distance(v,point(input,j)));
      const limit = 2.5/3 * lengths.reduce((a,b) => a+b);
      assert.ok(Math.abs(distance(p,v)-limit) < 1e-14*scale);
      error = Math.max(error, distance(p.map((x,k) => (x+sums[k])/5), v));
    }
    assert.equal(capped, 4);
    assert.ok(Math.abs(error-residual) < 1e-14*scale);
    t.diagnostic(`四面体比例=${scale} residual=${residual} capped=${capped}`);
  }
});

test('引擎细分权重仅用有理数', () => {
  const source = readFileSync(new URL('../../engine/form/subdiv.js', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /Math\.(?:cos|sin|tan|pow|exp)\b/);
});

function reversedChildren(input, result) {
  const normal = ([a,b,c]) => {
    const u = b.map((x,k) => x-a[k]), v = c.map((x,k) => x-a[k]);
    return [u[1]*v[2]-u[2]*v[1], u[2]*v[0]-u[0]*v[2], u[0]*v[1]-u[1]*v[0]];
  };
  const parents = unpack(input).map(normal), children = unpack(result.mesh);
  let count = 0;
  for (let i = 0; i < children.length; i++) {
    const n = parents[Math.floor(i / 4**result.levels)];
    if (n.some(x => x !== 0) && normal(children[i]).reduce((s,x,k) => s+x*n[k], 0) <= 0) count++;
  }
  return count;
}

test('尖刺的子面与输入父面同向，翻面时回退拓扑点', t => {
  const base = ico(1);
  for (const scale of [8,20]) {
    const verts = base.verts.map((x,k) => Math.abs(base.verts[k-k%3+1]) === 0.5 ? x*scale : x);
    const input = makeMesh({ ...base, verts });
    for (const creaseCos of [0.5,-1]) {
      const options = { levels: 2, creaseCos };
      const result = subdivideLoop(input, options);
      const flips = reversedChildren(input, result);
      t.diagnostic(`尖刺 ×${scale} creaseCos=${creaseCos} 翻面=${flips} reverted=${result.reverted}`);
      assert.equal(flips, 0, `尖刺 ×${scale} creaseCos=${creaseCos} 有 ${flips} 个反向子面`);
      assert.equal(result.flipped, 0);
      assert.ok(result.reverted > 0, `尖刺 ×${scale} creaseCos=${creaseCos} reverted=${result.reverted}`);
      const plain = subdivideLoop(input, { ...options, compensate: false });
      assert.equal(plain.reverted, 0);
      assert.equal(reversedChildren(input, plain), 0);
      assert.equal(plain.flipped, 0);
    }
  }
});

test('无尖刺球的补偿结果固定，不触发翻面回退', () => {
  const result = subdivideLoop(ico(1), { levels: 2 });
  assert.equal(hashMesh(result.mesh), '8c6e1146bf31811b');
  assert.equal(result.reverted, 0);
});

test('平面边界的急转角固定，十二边形缓弯继续细分', () => {
  const faces = [], at = (i,j) => [i/4, 0, j/3*0.7];
  for (let i = 0; i < 4; i++) for (let j = 0; j < 3; j++) {
    const a = at(i,j), b = at(i,j+1), c = at(i+1,j+1), d = at(i+1,j);
    faces.push([a,b,c], [a,c,d]);
  }
  const rectangle = indexed(faces), triangle = indexed([[at(0,0), at(0,3), at(4,0)]]);
  for (const input of [rectangle, triangle]) for (const compensate of [true,false]) {
    const result = subdivideLoop(input, { levels: 2, compensate }), { mesh } = result;
    for (let i = 0; i < input.verts.length/3; i++) {
      const [x,,z] = point(input,i);
      if ((x === 0 || x === 1) && (z === 0 || z === 0.7)) {
        assert.deepEqual(point(mesh,i), point(input,i), `边界角 ${i} 位移 ${distance(point(mesh,i), point(input,i))}`);
      }
    }
    for (let i = 0; i < mesh.verts.length/3; i++) {
      const [x,y,z] = point(mesh,i);
      assert.ok(x >= -1e-12 && x <= 1+1e-12 && z >= -1e-12 && z <= 0.7+1e-12);
      assert.equal(y, 0);
    }
    assert.ok(Math.abs(meshStats(mesh).area - meshStats(input).area) <= 1e-12);
  }
  const ring = Array.from({ length: 12 }, (_,i) => [Math.cos(i*Math.PI/6),0,Math.sin(i*Math.PI/6)]);
  const disk = indexed(ring.map((p,i) => [[0,0,0], ring[(i+1)%12], p]));
  const smooth = subdivideLoop(disk, { levels: 2, compensate: false }).mesh;
  for (let i = 1; i <= 12; i++) assert.ok(Math.hypot(...point(smooth,i)) < Math.hypot(...point(disk,i)));
  assert.equal(hashMesh(subdivideLoop(cube(1), { levels: 2 }).mesh), '3a48e8f17c1a4d60');
});

function torus() {
  const at = (i,j) => {
    const u = i%16 * Math.PI/8, v = j%8 * Math.PI/4, r = 1 + 0.25*Math.cos(v);
    return [r*Math.cos(u), 0.25*Math.sin(v), r*Math.sin(u)];
  };
  const faces = [];
  for (let i = 0; i < 16; i++) for (let j = 0; j < 8; j++) {
    const a = at(i,j), b = at(i,j+1), c = at(i+1,j), d = at(i+1,j+1);
    faces.push([a,b,c], [b,d,c]);
  }
  return indexed(faces);
}

function uvSphere() {
  const base = ringsMesh(), verts = Array.from(base.verts), tris = base.tris.slice(), uvs = [], seam = new Map();
  for (let i = 0; i < verts.length/3; i++) {
    const pole = i === 0 || i === verts.length/3-1;
    uvs.push(pole ? 0.5 : (i-1)%32/32, verts[3*i+1]+0.5);
  }
  for (let h = 0; h < tris.length; h += 3) {
    if (!tris.subarray(h,h+3).some(v => uvs[2*v] === 31/32)) continue;
    for (let k = h; k < h+3; k++) {
      const v = tris[k];
      if (uvs[2*v] !== 0) continue;
      if (!seam.has(v)) {
        seam.set(v, verts.length/3);
        verts.push(...point(base,v));
        uvs.push(1, uvs[2*v+1]);
      }
      tris[k] = seam.get(v);
    }
  }
  return makeMesh({ verts, tris, uvs });
}

function renumber(mesh, soup) {
  const count = mesh.verts.length/3;
  const order = soup ? mesh.tris : Uint32Array.from({ length: count }, (_,i) => i);
  const ids = new Uint32Array(count);
  if (!soup) {
    const random = mulberry(7341);
    for (let i = count-1; i > 0; i--) {
      const j = Math.floor(random()*(i+1));
      [order[i], order[j]] = [order[j], order[i]];
    }
    order.forEach((old,i) => { ids[old] = i; });
  }
  const verts = [], uvs = [];
  for (const v of order) {
    verts.push(...point(mesh,v));
    if (mesh.uvs) uvs.push(mesh.uvs[2*v], mesh.uvs[2*v+1]);
  }
  return makeMesh({ verts, uvs: mesh.uvs && uvs, tris: mesh.tris.map((v,i) => soup ? i : ids[v]) });
}

test('重编号与三角汤按面角对齐后补偿坐标吻合', t => {
  for (const [name,input] of [['ico2',ico(2)], ['圆环',torus()], ['贴图缝经纬球',uvSphere()]]) {
    const result = subdivideLoop(input, { levels: 2 });
    for (const soup of [false,true]) {
      const other = subdivideLoop(renumber(input,soup), { levels: 2 });
      assert.equal(result.tris, other.tris);
      let error = 0;
      for (let h = 0; h < other.mesh.tris.length; h++) {
        error = Math.max(error, distance(point(result.mesh,result.mesh.tris[h]), point(other.mesh,other.mesh.tris[h])));
      }
      assert.ok(error <= 1e-12, `${name} ${soup ? '三角汤' : '重编号'}最大逐角误差 ${error} 米`);
    }
    t.diagnostic(`${name} residual=${result.residual} 体积误差=${100*volumeError(meshStats(result.mesh).volume,meshStats(input).volume)}%`);
  }
});

test('层数超界在面数预算前拒绝且信息不超过 200 字符', () => {
  const empty = makeMesh({ verts: [], tris: [] });
  for (const input of [cube(1), empty]) for (const levels of [1e7, 0, 11, 1.5, -1, 2**40, NaN, '2']) {
    let error;
    try { subdivideLoop(input, { levels }); } catch (e) { error = e; }
    assert.ok(error instanceof RangeError, `levels=${levels} 应抛 RangeError`);
    assert.ok(error.message.length <= 200, `levels=${levels} 的报错长 ${error.message.length} 字符`);
  }
});

test('开着补偿时折痕尽头的点固定不动，residual 不漏报', () => {
  // 四个顶点各只碰到一条折痕边或是急转角；细分多少层旧点都应留在原处。
  const pinned = makeMesh({ verts: [0,0,0, 2,0,0, 0,2,0, 0.5,1.2,0.2], tris: [0,2,1, 0,1,3, 0,3,2, 1,2,3] });
  for (const levels of [1, 4]) {
    const r = subdivideLoop(pinned, { levels });
    for (let i = 0; i < 4; i++) assert.deepEqual(point(r.mesh,i), point(pinned,i), `levels=${levels} 顶点 ${i}`);
    assert.equal(r.residual, 0);
  }
  // 只有边 (2,1) 是折痕：它的两头固定，另外两个光滑点照常补偿。
  const input = makeMesh({ verts: [0,0,0, 2,0,0, 0,1,0, 0.2,0.2,0.3], tris: [0,2,1, 0,1,3, 0,3,2, 1,2,3] });
  const r = checked(input, { levels: 3, creaseCos: -0.8 });
  for (const end of [1, 2]) assert.deepEqual(point(r.mesh,end), point(input,end));
  for (const smooth of [0, 3]) assert.ok(distance(point(r.mesh,smooth), point(input,smooth)) < 1e-3);
  assert.ok(r.residual < 1e-3);
});

test('不补偿时 residual 是曲面离开原顶点的距离', t => {
  const corner = makeMesh({ verts: [0,0,0, 1,0,0, 0,1,0], tris: [0,1,2] });
  const flat = checked(corner, { compensate: false, creaseCos: -1 });
  assert.ok(Math.abs(flat.residual - Math.hypot(1/3, 1/6)) < 1e-15);
  // 独立核对：逐层细分下去，旧点的位置收敛到极限位置。
  const input = ico(2), r = subdivideLoop(input, { levels: 4, compensate: false });
  let shift = 0;
  for (let i = 0; i < input.verts.length/3; i++) shift = Math.max(shift, distance(point(r.mesh,i), point(input,i)));
  t.diagnostic(`ico2 不补偿 residual=${r.residual} 四层后旧点最大位移=${shift}`);
  assert.ok(r.residual > 1e-3 && Math.abs(shift - r.residual) < 0.01*r.residual);
});

test('折痕的临界判定不随两个面谁先谁后变', () => {
  const verts = [0,0,0, 1,0,0, 0,1,1, 0,-1,7], options = { creaseCos: -0.5999999999999999, compensate: false };
  const points = tris => {
    const { mesh } = subdivideLoop(makeMesh({ verts, tris }), options), out = [];
    for (let i = 0; i < mesh.verts.length/3; i++) out.push(point(mesh,i).join(','));
    return out.sort();
  };
  assert.deepEqual(points([1,0,3, 0,1,2]), points([0,1,2, 1,0,3]));
});

test('翻面检查看到最后一层；撤了补偿也救不了的如实报 flipped', t => {
  // 围着顶点 0 的四面扇：第一层不翻，第二层才翻，要撤掉补偿。
  const fan = makeMesh({ verts: [0,0,0, .08,0,0, 0,.09,0, -.5,0,0, 0,-.09,0], tris: [0,1,2, 0,2,3, 0,3,4, 0,4,1] });
  assert.deepEqual([subdivideLoop(fan).reverted, subdivideLoop(fan).flipped], [0,0]);
  const deep = checked(fan, { levels: 2 });
  assert.equal(deep.flipped, 0);
  assert.ok(deep.reverted > 0);
  // 两片凹着拼起来的三角形：四个角都固定，公共边的新点被两个对角拉到外面，细分本身就翻。
  const kite = makeMesh({ verts: [0,0,0, 1,0,0, -2,1,0, -2,-5,0], tris: [0,1,2, 1,0,3] });
  for (const compensate of [true, false]) {
    const r = checked(kite, { compensate });
    assert.deepEqual([r.flipped, r.reverted], [1,0]);
  }
  // 又细又尖的四面体：细分到很深时不补偿的反向面更多，撤销没有好处，补偿原样保留。
  const sliver = makeMesh({ verts: [0,0,0, 2,0,0, 0,1,0, 0.2,0.2,0.3], tris: [0,2,1, 0,1,3, 0,3,2, 1,2,3] });
  const kept = checked(sliver, { levels: 5, creaseCos: -0.8 });
  const plain = checked(sliver, { levels: 5, creaseCos: -0.8, compensate: false });
  t.diagnostic(`细尖四面体五层 补偿 flipped=${kept.flipped} reverted=${kept.reverted} residual=${kept.residual}；不补偿 flipped=${plain.flipped}`);
  assert.ok(kept.flipped > 0 && kept.flipped < plain.flipped);
  assert.equal(kept.reverted, 0);
  assert.ok(kept.residual < 1e-3);
});

test('局部撤不动时试一次全撤；撤了没变少就保留补偿', () => {
  // 反向的那个面三个角都已经没有补偿可撤，问题出在别处的补偿：全撤之后不再翻面。
  const flat = [[0,0],[0,-0.5],[0,1],[1.5,1.5],[1,0],[0,2.2],[0.5,1.8],[2.5,2.6]];
  const sheet = makeMesh({ verts: flat.flatMap(([x,y]) => [x,y,0]), tris: [0,1,3, 0,3,2, 1,4,3, 2,3,6, 2,6,5, 3,4,7, 3,7,6] });
  const all = checked(sheet, { levels: 3 });
  assert.deepEqual([all.flipped, all.reverted], [0,4]);
  // 细分本身就翻面的两片三角形旁边放一个球：全撤救不了那个面，球的补偿要原样留着。
  const kite = makeMesh({ verts: [0,0,0, 1,0,0, -2,1,0, -2,-5,0], tris: [0,1,2, 1,0,3] });
  const ball = ico(1), alone = subdivideLoop(ball, { levels: 2 });
  const both = makeMesh({ verts: [...kite.verts, ...ball.verts.map((x,k) => k%3 ? x : x+10)],
    tris: [...kite.tris, ...ball.tris.map(v => v+4)] });
  const kept = checked(both, { levels: 2 });
  assert.deepEqual([kept.flipped, kept.reverted], [subdivideLoop(kite, { levels: 2 }).flipped, 0]);
  assert.ok(kept.flipped > 0);
  assert.equal(kept.residual, alone.residual);
  assert.ok(alone.residual < 1e-4);
});
