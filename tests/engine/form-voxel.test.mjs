import test from 'node:test';
import assert from 'node:assert/strict';
import { mulberry } from '../../engine/core/math.js';
import { buildBvh, closestPoint, hashMesh, makeMesh, mergeMeshes, meshBounds, meshStats } from '../../engine/form/bvh.js';
import { voxelRemesh } from '../../engine/form/voxel.js';

// 六张方格面共享整点号，固定每个面的外向绕序。
function cube(n = 1, side = 1, offset = [0,0,0]) {
  const verts = [], tris = [], points = new Map();
  function index(p) {
    const key = p.join(',');
    if (!points.has(key)) {
      points.set(key, verts.length/3);
      verts.push(...p.map((x,k) => x/n*side + offset[k]));
    }
    return points.get(key);
  }
  for (let axis = 0; axis < 3; axis++) for (const high of [false, true]) {
    const at = (i,j) => {
      const p = [0,0,0];
      p[axis] = high ? n : 0;
      p[(axis+1)%3] = i; p[(axis+2)%3] = j;
      return index(p);
    };
    for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
      const a = at(i,j), b = at(i+1,j), c = at(i+1,j+1), d = at(i,j+1);
      if (high) tris.push(a,b,c, a,c,d);
      else tris.push(a,c,b, a,d,c);
    }
  }
  return makeMesh({ verts, tris });
}

// 从南极起逐圈建点；半球保留整个赤道边界，整球在北极收束成一个顶点。
function sphere(segments, bands, half = false) {
  const verts = [0,-0.5,0], tris = [], rings = half ? bands : bands-1;
  const id = (row,col) => 1 + row*segments + col%segments;
  for (let row = 0; row < rings; row++) {
    const lat = -Math.PI/2 + (row+1)/bands * (half ? Math.PI/2 : Math.PI);
    for (let i = 0; i < segments; i++) {
      const angle = 2*Math.PI*i/segments;
      verts.push(0.5*Math.cos(lat)*Math.cos(angle), 0.5*Math.sin(lat), 0.5*Math.cos(lat)*Math.sin(angle));
      const a = id(row,i), b = id(row,i+1);
      if (!row) tris.push(0,a,b);
      else {
        const c = id(row-1,i), d = id(row-1,i+1);
        tris.push(c,a,b, c,b,d);
      }
    }
  }
  if (!half) {
    const pole = verts.length/3;
    verts.push(0,0.5,0);
    for (let i = 0; i < segments; i++) tris.push(id(rings-1,i),pole,id(rings-1,i+1));
  }
  return makeMesh({ verts, tris });
}

function plane(n) {
  const verts = [], tris = [];
  for (let j = 0; j <= n; j++) for (let i = 0; i <= n; i++) {
    const a = verts.length/3, b = a+1, d = a+n+1;
    verts.push(i/n, j/n, (2*i-3*j)/n);
    if (i < n && j < n) tris.push(a,b,d, b,d+1,d);
  }
  return makeMesh({ verts, tris });
}

function repeated(t, name, input, options = {}, reason = null) {
  const before = hashMesh(input), out = voxelRemesh(input, options);
  const again = voxelRemesh(input, options);
  assert.equal(hashMesh(input), before);
  assert.equal(hashMesh(again.mesh), hashMesh(out.mesh));
  assert.equal(out.rollback, again.rollback);
  assert.equal(out.earlyExit, reason);
  assert.equal(out.res, options.res ?? 64);
  assert.equal(out.h, Math.max(...meshBounds(input).size)/out.res);
  assert.equal(out.tris, out.mesh.tris.length/3);
  assert.equal(out.cells, out.grid.reduce((n,v) => n*v, 1));
  assert.deepEqual(Object.keys(out.mesh).sort(), (input.triMat ? ['verts','tris','triMat'] : ['verts','tris']).sort());
  for (const key of Object.keys(out.mesh)) assert.notEqual(out.mesh[key].buffer, input[key].buffer);
  const stats = meshStats(out.mesh);
  assert.equal(out.watertight, stats.watertight);
  if (reason) {
    assert.equal(out.rollback, 'none');
    assert.deepEqual(out.grid, [0,0,0]);
  } else {
    assert.ok(out.watertight);
    assert.notEqual(out.rollback, 'full');
  }
  assert.equal(out.selfIntersections, 0);
  t.diagnostic(`${name} rollback=${out.rollback} tris=${out.tris}`);
  return { out, stats };
}

function volumeCheck(volume, expected, area, h) {
  assert.ok(Math.abs(volume-expected) <= 0.5*h*area, `体积 ${volume}，参考 ${expected}，容差 ${0.5*h*area}`);
}

test('破面、翻面、细裂缝与内腔合成单个实心外壳', t => {
  const shell = cube(8), cavity = cube(2, 0.4, [0.3,0.3,0.3]);
  const rng = mulberry(719), holes = new Set();
  while (holes.size < 6) holes.add(Math.floor(rng()*shell.tris.length/3));
  shell.tris = shell.tris.filter((_,i) => !holes.has(Math.floor(i/3)));
  for (let i = 0; i < shell.tris.length; i += 3*17) [shell.tris[i],shell.tris[i+1]] = [shell.tris[i+1],shell.tris[i]];
  for (let i = 0; i < cavity.tris.length; i += 3) [cavity.tris[i],cavity.tris[i+1]] = [cavity.tris[i+1],cavity.tris[i]];
  const v = 3*shell.tris[0], p = shell.verts.slice(v,v+3);
  p[0] += 0.01/32;
  shell.tris[0] = shell.verts.length/3;
  shell.verts = Float64Array.from([...shell.verts,...p]);
  const input = mergeMeshes([shell, cavity]), before = hashMesh(input);
  const { out, stats } = repeated(t, '破面内腔', input, { res: 32 });
  assert.equal(stats.components, 1);
  volumeCheck(stats.volume, 1, 6, out.h);
  out.mesh.verts[0] += 1;
  assert.equal(hashMesh(input), before);
});

test('穿入一半的两个部件保留并集边界和体积', t => {
  const input = mergeMeshes([cube(), cube(1, 1, [0.5,0,0])]);
  input.uvs = new Float32Array(input.verts.length/3*2);
  input.colors = new Float32Array(input.verts.length);
  const { out, stats } = repeated(t, '盒子并集', input, { res: 30 });
  assert.equal(stats.components, 1);
  assert.deepEqual(out.grid, [37,27,27]);
  assert.equal(out.cells, 26973);
  volumeCheck(stats.volume, 1.5, 8, out.h);
});

test('两档分辨率下立方体与球的六面范围、体积和格点预算', t => {
  for (const [name,input] of [['立方体',cube(4)], ['球',sphere(48,24)]]) {
    const before = meshStats(input);
    for (const res of [32,64]) {
      const { out, stats } = repeated(t, name+res, input, res === 64 ? {} : { res });
      assert.deepEqual(out.grid, Array(3).fill(res+7));
      assert.equal(out.cells, (res+7)**3);
      for (const key of ['min','max']) for (let k = 0; k < 3; k++) {
        assert.ok(Math.abs(stats.bounds[key][k]-before.bounds[key][k]) <= out.h);
      }
      volumeCheck(stats.volume, before.volume, before.area, out.h);
    }
  }
});

test('四边洞封实，超过补洞上限的半球碗保留开口', t => {
  const box = cube();
  box.tris = box.tris.slice(6);
  const solid = repeated(t, '缺面盒', box, { res: 32 });
  volumeCheck(solid.stats.volume, 1, 6, solid.out.h);
  const bowl = sphere(1100, 12, true);
  assert.equal(meshStats(bowl).boundaryEdges, 1100);
  const { stats } = repeated(t, '开口碗', bowl, { res: 32 });
  assert.equal(stats.components, 1);
  assert.ok(stats.volume > 0 && stats.volume < (2*Math.PI/3 * 0.5**3)/2);
});

test('斜面、空网格、共线和重合的面均独立复制', t => {
  for (const [reason,input] of [
    ['planar',plane(10)], ['empty',makeMesh({ verts: [], tris: [] })],
    ['degenerate',makeMesh({ verts: [0,0,0, 3,9,0, 5,15,0], tris: [0,1,2] })],
    ['degenerate',makeMesh({ verts: [7,8,9], tris: [0,0,0], triMat: [2] })],
  ]) {
    const { out } = repeated(t, reason, input, {}, reason);
    assert.equal(hashMesh(out.mesh), hashMesh(input));
  }
});

test('毫米与千米的同一立方体逐顶点尺度一致', t => {
  const large = repeated(t, '千米', cube(4,1e3), { res: 32 }).out;
  const small = repeated(t, '毫米', cube(4,1e-3), { res: 32 }).out;
  assert.deepEqual(large.mesh.tris, small.mesh.tris);
  assert.equal(large.mesh.verts.length, small.mesh.verts.length);
  for (let i = 0; i < large.mesh.verts.length; i++) {
    assert.ok(Math.abs(large.mesh.verts[i]/1e3 - small.mesh.verts[i]/1e-3) <= 1e-9);
  }
});

test('超预算报实际格点、上限和最大分辨率，显式提高预算完成原分辨率', t => {
  const input = cube();
  assert.throws(() => voxelRemesh(input, { res: 160 }), { name: 'RangeError', message: /4657463.*4500000.*158/ });
  assert.throws(() => voxelRemesh(input, { res: 16, maxCells: 0 }), { name: 'RangeError', message: /12167.*0.*无/ });
  for (const res of [15,257,64.5]) assert.throws(() => voxelRemesh(input, { res }), RangeError);
  assert.throws(() => voxelRemesh(input, { maxCells: 300_000 }), { name: 'RangeError', message: /357911.*300000.*59/ });
  const { out } = repeated(t, '提高预算', input, { maxCells: 357_911 });
  assert.deepEqual(out.grid, [71,71,71]);
  assert.equal(out.cells, 357_911);
});

test('输出材质逐面取原网格重心最近面，上下两半各自保持材质', t => {
  const input = cube(8);
  function centroid({ verts, tris }, i) {
    return [0,1,2].map(k => (verts[3*tris[i]+k]+verts[3*tris[i+1]+k]+verts[3*tris[i+2]+k])/3);
  }
  input.triMat = Uint16Array.from({ length: input.tris.length/3 }, (_,i) => Number(centroid(input, 3*i)[1] > 0.5));
  // 另取一份在下半面挖去一个小方格，检查预封口后的材质仍来自原始输入。
  const open = makeMesh({ verts: input.verts, tris: input.tris.slice(6), triMat: input.triMat.slice(2) });
  for (const [name,source] of [['双色盒',input], ['双色缺面盒',open]]) {
    const { mesh } = repeated(t, name, source, { res: 24 }).out;
    const tree = buildBvh(source), count = [0,0];
    for (let i = 0; i < mesh.tris.length; i += 3) {
      const p = centroid(mesh,i), mat = mesh.triMat[i/3];
      assert.equal(mat, source.triMat[closestPoint(tree,p).tri]);
      if (p[1] > 0.6) { assert.equal(mat, 1); count[1]++; }
      if (p[1] < 0.4) { assert.equal(mat, 0); count[0]++; }
    }
    assert.ok(count[0] && count[1]);
  }
});

test('十万面细分球在默认分辨率重复重建得到相同摘要', t => {
  const input = sphere(250,201);
  assert.equal(input.tris.length/3, 100_000);
  const { stats } = repeated(t, '十万面球', input);
  assert.equal(stats.components, 1);
});

test('所有面都比格距小得多时按退化早退，交回输入的副本而不是空网格', () => {
  const specks = makeMesh({ verts: [0,0,0, 0.001,0,0, 0,0.001,0, 10,10,10, 10.001,10,10, 10,10.001,10.0005], tris: [0,1,2, 3,4,5] });
  const out = voxelRemesh(specks);
  assert.equal(out.earlyExit, 'degenerate');
  assert.equal(out.tris, 2);
  assert.equal(out.rollback, 'none');
  assert.deepEqual(out.grid, [0,0,0]);
  assert.equal(out.cells, 0);
  assert.equal(hashMesh(out.mesh), hashMesh(specks));
});

test('早退交回的副本带齐输入的全部通道，且不与输入共用数组', () => {
  const flat = plane(4), nV = flat.verts.length/3, nT = flat.tris.length/3;
  const input = makeMesh({ ...flat, uvs: Float32Array.from({ length: 2*nV }, (_,i) => i/8),
    colors: Float32Array.from({ length: 3*nV }, (_,i) => i%3/2), triMat: new Uint16Array(nT).fill(3),
    triPart: Uint16Array.from({ length: nT }, (_,t) => t%2), partNames: ['左','右'] });
  const out = voxelRemesh(input);
  assert.equal(out.earlyExit, 'planar');
  assert.equal(hashMesh(out.mesh), hashMesh(input));
  assert.deepEqual(Object.keys(out.mesh).sort(), Object.keys(input).sort());
  for (const key of Object.keys(input)) {
    if (key === 'partNames') assert.notEqual(out.mesh.partNames, input.partNames);
    else assert.notEqual(out.mesh[key].buffer, input[key].buffer);
  }
  assert.deepEqual(out.mesh.partNames, ['左','右']);
});

// 立方体旁接一片比格距窄得多的薄翼，沿中线分成两排；sides 为真时把两侧顶点排在中线前面。
// lift 不为零时两侧向同一边抬起，成 V 形：lift 取 0.003 时两侧各离中线 0.005，彼此相距 0.008。
function finned(sidesFirst, lift = 0) {
  const box = cube(), half = lift ? 0.004 : 0.005, stations = 9;
  const rows = sidesFirst ? [-half, half, 0] : [0, -half, half], verts = [], tris = [];
  for (const off of rows) for (let i = 0; i < stations; i++) verts.push(1 + i/(stations-1), 0.5 + (off ? lift : 0), 0.5 + off);
  const at = (y, i) => rows.indexOf(y)*stations + i;
  for (let i = 0; i+1 < stations; i++) for (const [lo, hi] of [[-half, 0], [0, half]]) {
    tris.push(at(lo,i), at(lo,i+1), at(hi,i+1), at(lo,i), at(hi,i+1), at(hi,i));
  }
  return mergeMeshes([box, makeMesh({ verts, tris })]);
}

test('薄翼不因顶点编号的先后而整片消失，两种编号重建出同一张网格', () => {
  const a = voxelRemesh(finned(false), { res: 16 }), b = voxelRemesh(finned(true), { res: 16 });
  assert.equal(hashMesh(a.mesh), hashMesh(b.mesh));
  for (const r of [a, b]) {
    assert.ok(meshBounds(r.mesh).max[0] > 1.9, `薄翼应伸到 x≈2，实际 ${meshBounds(r.mesh).max[0]}`);
    assert.equal(r.watertight, true);
  }
});

test('面的排列顺序和每个面从哪个顶点写起不影响结果', () => {
  const source = finned(false), n = source.tris.length/3, tris = new Uint32Array(source.tris.length);
  for (let t = 0; t < n; t++) {
    const from = 3*((t*7 + 3) % n), turn = t % 3;
    for (let k = 0; k < 3; k++) tris[3*t + k] = source.tris[from + (k + turn) % 3];
  }
  const shuffled = makeMesh({ verts: source.verts.slice(), tris });
  assert.equal(hashMesh(voxelRemesh(shuffled, { res: 16 }).mesh), hashMesh(voxelRemesh(source, { res: 16 }).mesh));
});

test('格点没采到任何表面时按 unresolved 早退，交回输入的副本而不是空网格', () => {
  // 两端各一个小三角片把格距定成 1，中间放一个比一格还小的封闭四面体。
  const chip = x => [x,0,0, x+0.01,0,0, x,0.01,0];
  const verts = [...chip(0), ...chip(15.99), 7.35,7.5,7.5, 7.65,7.5,7.5, 7.5,7.6,7.5, 7.5,7.5,7.6];
  const source = makeMesh({ verts, tris: [0,1,2, 3,4,5, 6,8,7, 6,7,9, 7,8,9, 8,6,9] });
  const result = voxelRemesh(source, { res: 16 });
  assert.equal(result.earlyExit, 'unresolved');
  assert.deepEqual(result.grid, [23, 15, 15]);
  assert.equal(result.cells, 5175);
  assert.equal(result.tris, 6);
  assert.equal(hashMesh(result.mesh), hashMesh(source));
  assert.notEqual(result.mesh.verts, source.verts);
});

test('没被任何面引用的孤点不把共面的模型判成立体', () => {
  const flat = plane(4);
  const out = voxelRemesh(makeMesh({ verts: [...flat.verts, 0.5, 0.5, 9], tris: flat.tris.slice() }));
  assert.equal(out.earlyExit, 'planar');
});

test('折成 V 形的薄翼两侧相距超过焊点直径，不被中线吞掉，两种编号结果相同', () => {
  const a = voxelRemesh(finned(false, 0.003), { res: 16 }), b = voxelRemesh(finned(true, 0.003), { res: 16 });
  assert.equal(hashMesh(a.mesh), hashMesh(b.mesh));
  for (const r of [a, b]) {
    assert.ok(meshBounds(r.mesh).max[0] > 1.9, `薄翼应伸到 x≈2，实际 ${meshBounds(r.mesh).max[0]}`);
    assert.equal(r.watertight, true);
  }
});

test('每个面各存各的顶点时，把顶点整体倒序不改变结果', () => {
  // 少两个面的破立方体，补洞要走到；重合的点焊成一个后，面的先后不能再带着焊接前的编号。
  const open = cube(2), keep = open.tris.subarray(0, open.tris.length - 6), n = keep.length;
  const verts = new Float64Array(3*n), reversed = new Float64Array(3*n);
  for (let k = 0; k < n; k++) for (let d = 0; d < 3; d++) {
    verts[3*k+d] = open.verts[3*keep[k]+d];
    reversed[3*(n-1-k)+d] = verts[3*k+d];
  }
  const forward = makeMesh({ verts, tris: Uint32Array.from({ length: n }, (_, k) => k) });
  const backward = makeMesh({ verts: reversed, tris: Uint32Array.from({ length: n }, (_, k) => n-1-k) });
  const a = voxelRemesh(forward, { res: 16 }), b = voxelRemesh(backward, { res: 16 });
  assert.equal(a.watertight, true);
  assert.equal(hashMesh(a.mesh), hashMesh(b.mesh));
});
