import test from 'node:test';
import assert from 'node:assert/strict';
import { Group, PerspectiveCamera, Vector3 } from 'three';
import { mulberry } from '../../engine/core/math.js';
import { makeMesh, mergeMeshes, buildBvh, hashMesh } from '../../engine/form/bvh.js';
import { aimCamera } from '../../engine/stage/camera.js';
import { shotTable } from '../../engine/stage/film.js';
import { sampleShotViews, probeViewsCpu, orderAutoregressiveViews, computeBudgetAdvice } from '../../engine/stage/view-plan.js';
import { planObjectViews, planAdaptiveScene } from '../../engine/stage/view-plan.js';

const range = (start, n) => Array.from({ length: n }, (_, i) => start+i);
const view = (position = [0, 0, 0], dir = [0, 0, -1], extras = {}) =>
  ({ position, dir, tanHalf: 1, aspect: 1, near: 0.05, far: 2000, ...extras });
const close = (a, b, eps) => assert.ok(Math.abs(a-b) < eps, `${a} 与 ${b} 的差应小于 ${eps}`);

function grid(origin, across, up, nx = 1, ny = 1) {
  const verts = [], tris = [];
  for (let y = 0; y <= ny; y++) for (let x = 0; x <= nx; x++) {
    for (let i = 0; i < 3; i++) verts.push(origin[i] + x*across[i]/nx + y*up[i]/ny);
    if (x === nx || y === ny) continue;
    const a = y*(nx+1)+x, b = a+1, c = a+nx+1;
    tris.push(a, b, c, b, c+1, c);
  }
  return makeMesh({ verts, tris });
}

function box([x, y, z], w, h, d, nx, ny, nz) {
  return mergeMeshes([
    grid([x,y,z], [w,0,0], [0,0,d], nx,nz), grid([x,y+h,z], [w,0,0], [0,0,d], nx,nz),
    grid([x,y,z], [w,0,0], [0,h,0], nx,ny), grid([x,y,z+d], [w,0,0], [0,h,0], nx,ny),
    grid([x,y,z], [0,0,d], [0,h,0], nz,ny), grid([x+w,y,z], [0,0,d], [0,h,0], nz,ny),
  ]);
}

function triangle(x = 0) {
  return makeMesh({ verts: [x,0,0, x+1,0,0, x,1,0], tris: [0,1,2] });
}

test('三角形分成九个有效格，格中心在画面内，下一面从第十八号开始', () => {
  const v = view([0.3, 0.3, 2], [0,0,-1], { tanHalf: 0.5 });
  const mesh = triangle(), opts = { cellSize: 0.25, probeSize: 64 };
  const [list] = probeViewsCpu(mesh, [v], opts);
  const k = Math.ceil(Math.sqrt(0.5)/opts.cellSize), cellCount = 2*k*k;
  assert.equal(k, 3);
  assert.equal(cellCount, 18);
  assert.equal(list.cells.length, 9);
  assert.ok(list.empty > 0 && list.empty < 1);
  assert.equal(list.patches, 1);
  assert.ok(list.largest > 0);
  assert.equal('bucket' in list, false);
  assert.ok(list.cells instanceof Uint32Array);
  assert.ok(list.clarity instanceof Float32Array);
  assert.equal(list.clarity.length, list.cells.length);
  let prev = -1;
  for (const cell of list.cells) {
    const p = cell >> 1, i = Math.floor(p/k), j = p%k, upper = cell & 1;
    assert.ok(prev < cell && cell < cellCount && i+j+upper < k);
    prev = cell;
    const offset = upper ? 2/3 : 1/3, x = (i+offset)/k, y = (j+offset)/k;
    const depth = v.position[2];
    assert.ok(Math.abs((x-v.position[0])/(depth*v.tanHalf*v.aspect)) < 1);
    assert.ok(Math.abs((y-v.position[1])/(depth*v.tanHalf)) < 1);
  }
  const [shifted] = probeViewsCpu(mergeMeshes([mesh, triangle(2)]), [{ ...v, position: [2.3,0.3,2] }], opts);
  assert.deepEqual(shifted.cells, list.cells.map(id => id + cellCount));
});

function shot(camera, update = () => {}) {
  return { scene: {}, camera, update, look() {} };
}
function applyView(cam, v) {
  aimCamera(cam, new Vector3(...v.position), v.yaw, v.pitch);
  cam.fov = v.fov; cam.aspect = v.aspect; cam.near = v.near; cam.far = v.far;
  cam.updateProjectionMatrix();
}

test('九个偏航俯仰组合从镜头采得后能还原相机视线和透视', () => {
  for (const yaw of [0, 1.2, -2.5]) for (const pitch of [0, 0.4, -1.2]) {
    const cam = new PerspectiveCamera(53, 1.6, 0.3, 50);
    aimCamera(cam, new Vector3(2,3,4), yaw, pitch, 0.3);
    const [v] = sampleShotViews(shotTable([{ in: 0, shot: shot(cam) }], { fps: 24, dur: 1 }), { samplesPerShot: 1 });
    const out = new PerspectiveCamera();
    applyView(out, v);
    const actual = new Vector3().setFromMatrixColumn(out.matrixWorld, 2).negate();
    const expected = new Vector3(-Math.sin(yaw)*Math.cos(pitch), Math.sin(pitch), -Math.cos(yaw)*Math.cos(pitch));
    assert.ok(actual.distanceTo(new Vector3(...v.dir)) < 1e-12);
    assert.ok(actual.distanceTo(expected) < 1e-12);
    assert.ok(v.position instanceof Float64Array && v.dir instanceof Float64Array);
    assert.deepEqual([...v.position], [2,3,4]);
    close(v.fov, 2*Math.atan(v.tanHalf)*180/Math.PI, 1e-12);
    assert.deepEqual([out.aspect, out.near, out.far], [1.6, 0.3, 50]);
    if (yaw === 0 && pitch === 0) assert.ok(actual.distanceTo(new Vector3(0,0,-1)) < 1e-12);
  }
});

test('墙面清晰度随焦距和距离变化，正中射线给出最大值', () => {
  const wall = grid([-2,-2,-2], [4,0,0], [0,4,0], 16,16);
  // 奇数分辨率使三个机位都有一条严格沿光轴的射线。
  const [wide, narrow, far] = probeViewsCpu(wall, [view(), view(undefined, undefined, { tanHalf: 0.5 }), view([0,0,6])],
    { probeSize: 49 });
  const peak = list => Math.max(...list.clarity);
  assert.equal(wide.empty, 0);
  assert.equal(wide.patches, 1);
  assert.equal(wide.largest, 1);
  assert.ok(peak(wide) >= 0.49 && peak(wide) <= 0.5+1e-6);
  close(peak(narrow), peak(wide)*2, 1e-6);
  assert.ok(peak(far) >= 0.12 && peak(far) <= 0.125);
});

test('房间八个机位在共享、逐面拆开、反序编号及重复探测时逐位一致', () => {
  const room = box([-3,0,-3], 6,3,6, 12,6,12);
  const vs = room.verts, n = vs.length/3;
  const split = makeMesh({ verts: Array.from(room.tris).flatMap(i => Array.from(vs.subarray(3*i, 3*i+3))),
    tris: range(0, room.tris.length), triPart: room.triPart });
  const reverse = makeMesh({ verts: vs.map((_, i) => vs[3*(n-1-Math.floor(i/3))+i%3]),
    tris: room.tris.map(i => n-1-i), triPart: room.triPart });
  const views = range(0,8).map(i => view([0.137,1.65,0.291], [Math.sin(i*Math.PI/4),0,-Math.cos(i*Math.PI/4)]));
  const opts = { buckets: true, probeSize: 35 }, ref = probeViewsCpu(room, views, opts);
  for (const list of ref) {
    assert.ok(list.cells.length > 0 && list.patches > 0 && list.largest > 0);
    assert.equal(list.empty, 0);
    assert.ok(list.bucket instanceof Uint16Array);
  }
  for (const mesh of [split, reverse, room]) assert.deepEqual(probeViewsCpu(mesh, views, opts), ref);
});

test('上半画面是天空，下半是零号地面，封顶部件的朝下面与天空仍可区分', () => {
  const floor = grid([-100,0,-100], [200,0,0], [0,0,200]);
  const opts = { buckets: true, probeSize: 32 };
  const [ground] = probeViewsCpu(floor, [view([0,1,0])], opts);
  assert.equal(ground.empty, 0.5);
  // 地平线下的前三行逐行距离比超过 1.3，其余十三行连在一起。
  assert.equal(ground.patches, 4);
  assert.equal(ground.largest, 13/32);
  assert.deepEqual(ground.bucket.slice(0,512), new Uint16Array(512).fill(0xffff));
  assert.deepEqual(ground.bucket.slice(512), new Uint16Array(512));
  const roof = makeMesh({ ...floor, triPart: [20000,20000] });
  const [below] = probeViewsCpu(roof, [view([0,-1,0], [0,1,0])], opts);
  assert.deepEqual(below.bucket, new Uint16Array(1024).fill((16383 << 2) | 2));
});

test('四邻域面块区分部件与深度突变，同面反绕序仍能合并，微小块只计命中', () => {
  const left = grid([-2,-2,-2], [2,0,0], [0,4,0]);
  const right = grid([0,-2,-2], [2,0,0], [0,4,0]);
  const far = grid([0,-4,-4], [4,0,0], [0,8,0]);
  const check = (mesh, size = 40) => probeViewsCpu(mesh, [view()], { probeSize: size })[0];
  const both = mergeMeshes([left, right]);
  assert.equal(check(both).patches, 2);
  assert.equal(check(both).largest, 0.5);
  const reverse = makeMesh({ verts: both.verts, tris: both.tris.map((v,i) =>
    i >= left.tris.length && i%3 !== 0 ? both.tris[i + (i%3 === 1 ? 1 : -1)] : v) });
  assert.equal(check(reverse).largest, 1);
  const split = mergeMeshes([left, far]);
  assert.equal(check(makeMesh({ verts: split.verts, tris: split.tris })).patches, 2);
  const tiny = check(grid([-0.01,-0.01,-2], [0.02,0,0], [0,0.02,0]), 41);
  assert.equal(tiny.empty, 1680/1681);
  assert.equal(tiny.patches, 0);
  assert.equal(tiny.largest, 0);
});

function ringPoses(n) {
  return range(0,n).map(i => {
    const a = i*2*Math.PI/n, x = Math.cos(a), z = Math.sin(a);
    return { position: [5*x,0,5*z], dir: [-x,0,-z] };
  });
}
const cellLists = rows => rows.map(row => ({ cells: Uint32Array.from(row).sort() }));

test('环形机位从首个双侧共享视角开画，并行波按顺序位置索引', () => {
  const lists = cellLists(range(0,6).map(i => range(10*i,15))), poses = ringPoses(6), chosen = range(0,6);
  for (const parallel of [1,2]) {
    const r = orderAutoregressiveViews(lists, poses, chosen, { parallel });
    assert.deepEqual(r, orderAutoregressiveViews(lists, poses, chosen, { parallel }));
    assert.deepEqual(r.chosen, Uint32Array.from(chosen));
    assert.deepEqual(r.order.slice().sort(), r.chosen);
    assert.equal(r.hero, 1);
    assert.equal(r.order[0], r.hero);
    assert.equal(r.swaps, 0);
    assert.equal(r.weak.length, 0);
    assert.equal(r.parent[0], -1);
    assert.equal(r.context[0], 0);
    assert.equal(r.affinity[0], 1);
    const seen = new Set();
    for (const [i,id] of r.order.entries()) {
      const cells = lists[id].cells;
      assert.equal(r.context[i], cells.filter(cell => seen.has(cell)).length/cells.length);
      if (i) {
        assert.ok(r.order.subarray(0,i).includes(r.parent[i]));
        assert.ok(r.affinity[i] >= 0 && r.affinity[i] <= 1);
      }
      for (const cell of cells) seen.add(cell);
    }
    assert.deepEqual(r.waves[0], [0]);
    assert.deepEqual(r.waves.flat().sort((a,b) => a-b), chosen);
    if (parallel === 1) assert.deepEqual(r.waves, chosen.map(i => [i]));
    for (const wave of r.waves) {
      assert.ok(wave.length <= parallel);
      if (wave.length < 2) continue;
      const [a,b] = wave.map(i => lists[r.order[i]].cells);
      assert.ok(b.filter(c => a.includes(c)).length/b.length <= 0.02);
    }
  }
});

test('补桥替换第零位的孤立机位，首张由覆盖得分决定', () => {
  const a = range(0,15), b = range(30,20), c = range(42,20), d = range(54,20);
  const lists = cellLists([a,b,c,d,[...a,...b.slice(0,6)]]), chosen = new Uint32Array([0,1,2,3]);
  const r = orderAutoregressiveViews(lists, ringPoses(5), chosen);
  assert.equal(r.hero, 2);
  assert.equal(r.swaps, 1);
  assert.deepEqual(r.chosen, new Uint32Array([4,1,2,3]));
  assert.ok(r.context[r.order.indexOf(4)] > 0);
  assert.deepEqual([...chosen], [0,1,2,3]);
});

test('保护第二位首张，保留孤立视角独有格的候选补桥', () => {
  const s = range(0,16), h = range(20,40), e1 = [...s,...h.slice(0,8)], e2 = [...h.slice(0,30),...range(80,10)];
  const r = orderAutoregressiveViews(cellLists([s,h,e1,e2]), ringPoses(4), [0,1]);
  assert.equal(r.hero, 1);
  assert.deepEqual([...r.chosen], [2,1]);
  assert.deepEqual([...r.order], [1,2]);
  assert.equal(r.swaps, 1);
  assert.equal(r.context[1], 8/24);
});

test('已有颜色能启动并行首波，空选择、弱借色和平手机位均有确定结果', () => {
  const lists = cellLists([range(0,20),range(20,20),range(40,20)]);
  const poses = Array.from({ length: 3 }, () => view());
  const painted = new Uint8Array(60).fill(1), chosen = [0,1,2];
  const r = orderAutoregressiveViews(lists, poses, chosen, { painted, parallel: 3 });
  assert.deepEqual(r.waves, [[0,1,2]]);
  assert.deepEqual([...r.context], [0,1,1]);
  assert.deepEqual([...r.parent], [-1,-1,-1]);
  assert.deepEqual([...r.affinity], [1,1,1]);
  const sparse = new Uint8Array(22);
  sparse[20] = 1; sparse[21] = 1;
  const partial = orderAutoregressiveViews(lists, poses, chosen, { painted: sparse });
  assert.deepEqual([...partial.context], [0,0.1,0]);
  assert.deepEqual([...partial.weak], [2]);
  assert.equal(sparse.reduce((a,b) => a+b), 2);
  const empty = orderAutoregressiveViews(lists, poses, []);
  assert.equal(empty.hero, -1);
  assert.deepEqual(empty.waves, []);
  for (const name of ['chosen','order','parent','context','affinity','weak']) assert.equal(empty[name].length, 0);
  assert.throws(() => orderAutoregressiveViews(lists, [], []), RangeError);
  for (const ids of [[0,0], [-1], [3], [0.5]]) assert.throws(() => orderAutoregressiveViews(lists, poses, ids), RangeError);
});

test('机位距离和注视点相近度按原始包围盒计算，首张同位背向也受方向门限制', () => {
  const poses = [view(), view([0,0,0],[0,0,1]), view([2,0,0])];
  const lists = cellLists([range(0,20),range(0,10),range(0,10)]);
  const r = orderAutoregressiveViews(lists, poses, [0,1,2]);
  const scale = 2*1.4, s = Math.max(1,0.35*scale), look = 1.5;
  const pos = 1/(1+2/s+(2/s)*(2/s)/2), y = 2/(1.15*s), conv = 1/(1+y+y*y/2);
  const back = 2*look/(1.15*s), backConv = 1/(1+back+back*back/2);
  assert.deepEqual([...r.order], [0,2,1]);
  assert.deepEqual([...r.parent], [-1,0,0]);
  close(r.affinity[1], 0.40*pos+0.35+0.25*conv, 1e-15);
  close(r.affinity[2], 0.40*(0.2+0.8*backConv)+0.25*backConv, 1e-15);
});

test('镜头表按全片帧调用 update，居中取整，静止与变焦按真实机位取样', () => {
  const fps = 24, cam = new PerspectiveCamera(50, 1.5, 0.1, 250);
  const still = new PerspectiveCamera(30, 1, 0.05, 200);
  still.zoom = 2;
  const calls = [], track = (t,f,ctx) => { assert.equal(t, f/fps); calls.push([f, ctx.shotId]); };
  const shots = [
    { id: 'moving', in: 0, out: 48, shot: shot(cam, (t,f,ctx) => {
      track(t,f,ctx); cam.position.set(4*ctx.localFrame/47,1.6,10);
    }) },
    { id: 'still', in: 48, out: 96, shot: shot(still, track) },
  ];
  const table = shotTable(shots, { fps, dur: 4 });
  for (const entry of table.list) Object.freeze(entry);
  Object.freeze(table.list);
  const sampled = sampleShotViews(Object.freeze(table));
  assert.deepEqual(calls, [[0,'moving'],[23,'moving'],[47,'moving'],[48,'still'],[71,'still'],[95,'still']]);
  assert.deepEqual(sampled.map(v => v.shot), [
    { id: 'moving', frame: 0 }, { id: 'moving', frame: 23 }, { id: 'moving', frame: 47 }, { id: 'still', frame: 48 },
  ]);
  assert.deepEqual(sampled.map(v => v.position[0]), [0,4*23/47,4,0]);
  assert.deepEqual(sampled.map(v => v.id), [0,1,2,3]);
  for (const v of sampled) {
    assert.equal(v.kind, 'shot');
    assert.ok(new Vector3(...v.dir).distanceTo(new Vector3(0,0,-1)) < 1e-12);
  }
  close(sampled[3].tanHalf, Math.tan(15*Math.PI/180)/2, 1e-15);
  assert.throws(() => sampleShotViews(shotTable([{ in: 0, shot: shots[0].shot }], { fps })),
    { name: 'RangeError', message: /dur/ });
  calls.length = 0;
  sampleShotViews(shotTable([{ id: 'short', in: 0, shot: shot(cam, track) }], { fps, dur: 2/fps }), { samplesPerShot: 64 });
  assert.deepEqual(calls, [[0,'short'],[1,'short']]);
});

test('安全整数帧区间等距取整，非法镜头在推进首帧前报错', () => {
  const frames = [], cam = new PerspectiveCamera();
  const total = Number.MAX_SAFE_INTEGER;
  const table = shotTable([{ in: 0, shot: shot(cam, (_t,f) => frames.push(f)) }], { fps: 1, dur: total });
  sampleShotViews(table, { samplesPerShot: 64 });
  assert.deepEqual(frames, range(0,64).map(s => Number(BigInt(s)*BigInt(total-1)/63n)));
  frames.length = 0;
  const invalid = shotTable([
    { in: 0, shot: table.list[0].shot }, { in: 1, shot: shot({ matrixWorld: { elements: [1] } }) },
  ], { fps: 24, dur: 1 });
  assert.throws(() => sampleShotViews(invalid), { name: 'RangeError', message: /matrixWorld.elements/ });
  assert.deepEqual(frames, []);
});

test('预算建议的张数、末段收益和密度瓶颈遵循各自的阈值', () => {
  const args = { marginal: [0.2,0.1,0.05,0.012,0.007,0.005], coverage: 0.85, medianRatio: 0.5 };
  assert.deepEqual(computeBudgetAdvice(args), { views: 4, moreViewsHelp: false, limit: 'views', tailViews: 3 });
  const advice = extra => computeBudgetAdvice({ ...args, ...extra });
  assert.equal(advice({ medianRatio: 1.2 }).limit, 'layout');
  assert.equal(advice({ medianRatio: 0.8 }).limit, 'balanced');
  assert.deepEqual(advice({ marginal: [] }), { views: 0, moreViewsHelp: false, limit: 'views', tailViews: 0 });
  assert.equal(advice({ marginal: [0.3,0.02], coverage: 0.5 }).moreViewsHelp, true);
  assert.equal(advice({ marginal: [0.007] }).views, 1);
  assert.deepEqual(advice({ marginal: [0.015,0.008,0.01], coverage: 0.9, medianRatio: 0.65 }),
    { views: 3, moreViewsHelp: false, limit: 'balanced', tailViews: 2 });
  for (const extra of [{ marginal: [-1] }, { marginal: [NaN] }, { medianRatio: -1 }, { coverage: 1.5 }]) {
    assert.throws(() => advice(extra), RangeError);
  }
  assert.throws(() => advice({ marginal: null }), TypeError);
});

test('空网格、裁面、分辨率、可选加速结构和入参只读', () => {
  const empty = makeMesh({ verts: [], tris: [] }), mesh = triangle();
  const views = [view([0.2,0.25,1]), view([0.2,0.25,1], [0,0,-1], { aspect: 2, far: 0.5 })];
  const original = structuredClone(views), hash = hashMesh(mesh), bvh = buildBvh(mesh);
  const got = probeViewsCpu(empty, views, { buckets: true, probeSize: 9 });
  for (const [i,list] of got.entries()) {
    assert.deepEqual(list, { cells: new Uint32Array(), clarity: new Float32Array(), empty: 1, patches: 0, largest: 0,
      bucket: new Uint16Array(i ? 45 : 81).fill(0xffff) });
  }
  const ref = probeViewsCpu(mesh, views);
  assert.deepEqual(ref, probeViewsCpu(mesh, views, { bvh }));
  assert.ok(ref[0].cells.length > 0);
  assert.equal(ref[1].empty, 1);
  assert.equal(hashMesh(mesh), hash);
  assert.deepEqual(views, original);
  assert.throws(() => probeViewsCpu(empty, views, { bvh }), RangeError);
  for (const extra of [{ dir: [0,0,-2] }, { dir: [0,0] }, { tanHalf: 0 }, { near: 2, far: 2 }, { aspect: Infinity }]) {
    assert.throws(() => probeViewsCpu(mesh, [{ ...views[0], ...extra }]), RangeError);
  }
  for (const opts of [{ probeSize: 0 }, { probeSize: 513 }, { cellSize: NaN }, { cellSize: -1 }]) {
    assert.throws(() => probeViewsCpu(mesh, views, opts), RangeError);
  }
  assert.throws(() => probeViewsCpu(mesh, {}), TypeError);
  assert.throws(() => probeViewsCpu(mesh, [view('xyz')]), TypeError);
});

// 各面朝外；底面和顶面绕序相反，屋顶分类与壳内遮挡都使用实际几何法线。
function solid([x,y,z], w,h,d, nx = 1, ny = 1, nz = 1) {
  return mergeMeshes([
    grid([x,y,z],[w,0,0],[0,0,d],nx,nz), grid([x,y+h,z],[0,0,d],[w,0,0],nz,nx),
    grid([x,y,z],[0,h,0],[w,0,0],ny,nx), grid([x,y,z+d],[w,0,0],[0,h,0],nx,ny),
    grid([x,y,z],[0,0,d],[0,h,0],nz,ny), grid([x+w,y,z],[0,h,0],[0,0,d],ny,nz),
  ]);
}

function squareTube() {
  // 每个端环按四条棱建四个矩形环壁，截面顶点绕 X 轴正向排列。
  const loops = [0.5,0.25].map(r => [[-r,-r],[r,-r],[r,r],[-r,r]]);
  const outer = [], inner = [], rim = [];
  for (let j = 0; j < 4; j++) {
    const next = (j+1)%4;
    for (const [side,loop] of loops.entries()) {
      const a = loop[j], b = loop[next], p = [-1.5,...a], edge = [0,b[0]-a[0],b[1]-a[1]];
      if (side === 0) outer.push(grid(p,edge,[3,0,0],4,12));
      else inner.push(grid(p,[3,0,0],edge,12,2));
    }
    for (const x of [-1.5,1.5]) {
      const verts = [loops[0][j],loops[0][next],loops[1][next],loops[1][j]].flatMap(yz => [x,...yz]);
      rim.push(makeMesh({ verts, tris: x > 0 ? [0,1,2,0,2,3] : [0,2,1,0,3,2] }));
    }
  }
  return mergeMeshes([mergeMeshes(outer),mergeMeshes(inner),mergeMeshes(rim)],{ partNames: ['outer','inner','rim'] });
}

const floorMesh = (width, segments) => grid([-width/2,0,-width/2],[0,0,width],[width,0,0],segments,segments);
function columnHall() {
  return mergeMeshes([floorMesh(12,24),
    grid([-6,0,-6],[12,0,0],[0,3,0],24,6), grid([6,0,6],[-12,0,0],[0,3,0],24,6),
    grid([-6,0,6],[0,0,-12],[0,3,0],24,6), grid([6,0,-6],[0,0,12],[0,3,0],24,6),
    solid([-2.3,0,-0.3],0.6,3,0.6,2,6,2),solid([1.7,0,-0.3],0.6,3,0.6,2,6,2)]);
}

function flatRoofHouse() {
  return mergeMeshes([floorMesh(20,40),
    grid([-4,0,-4],[0,2.8,0],[8,0,0],6,16),grid([-4,0,4],[0,2.8,0],[0,0,-8],6,16),
    grid([4,0,-4],[0,2.8,0],[0,0,8],6,16),grid([-4,0,4],[3.25,0,0],[0,2.8,0],7,6),
    grid([0.75,0,4],[3.25,0,0],[0,2.8,0],7,6),grid([-0.75,2.2,4],[1.5,0,0],[0,0.6,0],3,2),
    solid([-4,2.8,-4],8,0.2,8,16,1,16)],{ partNames: ['ground','back','west','east','left','right','lintel','roof'] });
}

// 从原顶点独立量面积，把格表的并集与整件实物（含未被任何候选看到的面）比较。
function visibleArea(mesh, plan, part) {
  const seen = new Set(plan.cells.flatMap(list => [...list.cells]));
  let start = 0, total = 0, covered = 0;
  for (let t = 0; t < mesh.tris.length/3; t++) {
    const [a,b,c] = [0,1,2].map(j => new Vector3().fromArray(mesh.verts,3*mesh.tris[3*t+j]));
    const area = b.sub(a).cross(c.sub(a)).length()/2;
    const k = Math.max(1,Math.min(64,Math.ceil(Math.sqrt(area)/plan.cellSize)));
    if (part === undefined || mesh.triPart[t] === part) {
      total += area;
      let count = 0;
      for (let i = 0; i < 2*k*k; i++) if (seen.has(start+i)) count++;
      covered += area*count/(k*k);
    }
    start += 2*k*k;
  }
  assert.equal(start,plan.cellCount);
  return covered/total;
}

const smallBox = () => solid([-1,-0.5,-0.5],2,1,1,8,4,4);
function planStats(p, atlasSide = 4096) {
  const kinds = {};
  for (const v of p.views) kinds[v.kind] = (kinds[v.kind] ?? 0)+1;
  return { cellSize: p.cellSize, atlasSide, coverage: p.coverage, selected: p.views.length, candidates: p.candidates, rounds: p.rounds, kinds };
}

function checkPlan(p) {
  assert.deepEqual(p.views.map(v => v.id), range(0,p.views.length));
  assert.deepEqual(p.waves.flat().sort((a,b) => a-b), range(0,p.views.length));
  assert.equal(p.coverage,p.predicted.at(-1) ?? 0);
  assert.equal(p.predicted.length,p.views.length);
  assert.equal(p.cells.length,p.views.length);
  for (let i = 0; i < p.predicted.length; i++) assert.ok(p.predicted[i] >= (p.predicted[i-1] ?? 0) && p.predicted[i] <= 1);
  assert.ok(p.views.length <= p.candidates);
}

test('物件围拍覆盖细分盒子的外表面，所有视角从包围球外看向盒子', t => {
  const mesh = smallBox(), atlasSide = 1024, p = planObjectViews(mesh,{ atlasSide }), ratio = visibleArea(mesh,p);
  const radius = Math.sqrt(6)/2, distances = p.views.map(v => Math.hypot(...v.position));
  t.diagnostic(JSON.stringify({ ...planStats(p,atlasSide), geometric: ratio, minDistance: Math.min(...distances), radius }));
  checkPlan(p);
  assert.equal(p.mode,'object');
  assert.equal(p.points.length,0);
  assert.ok(p.views.length <= 36);
  assert.ok(p.coverage >= 0.97, '加权覆盖 '+p.coverage);
  assert.ok(ratio >= 0.99, '盒面覆盖 '+ratio);
  assert.ok(distances.every(d => d > radius));
  for (const v of p.views) assert.ok(new Vector3(...v.dir).dot(new Vector3(...v.position).negate()) > 0);
  const full = planObjectViews(mesh), fullRatio = visibleArea(mesh,full);
  t.diagnostic(JSON.stringify({ ...planStats(full), geometric: fullRatio }));
  assert.ok(fullRatio >= 0.99, '默认贴图集的盒面覆盖 '+fullRatio);
});

test('四宫格独占首波和四个名额，剩余名额用于主组', t => {
  const mesh = smallBox();
  for (const viewCap of [36,4,3]) {
    const p = planObjectViews(mesh,{ sheet: true,viewCap });
    t.diagnostic(JSON.stringify({ viewCap,...planStats(p) }));
    checkPlan(p); assert.ok(p.views.length <= viewCap);
    if (viewCap < 4) { assert.ok(p.views.every(v => v.kind !== 'sheet')); continue; }
    assert.deepEqual(p.views.slice(0,4).map(v => v.kind), Array(4).fill('sheet'));
    assert.deepEqual(p.waves[0],[0,1,2,3]);
    assert.ok(p.waves.slice(1).flat().every(i => i >= 4));
    assert.equal(p.chain.hero, p.views.length > 4 ? 4 : -1);
  }
});

test('点名零件由近景视线照到，匹配忽略大小写与首尾空白', t => {
  const mesh = mergeMeshes([smallBox(),solid([1,-0.15,-0.15],0.3,0.3,0.3,2,2,2)],{ partNames: ['body','wheel'] });
  const p = planObjectViews(mesh,{ focus: [' Wheel '] }), center = new Vector3(1.15,0,0);
  let miss = Infinity;
  for (const v of p.views.filter(v => v.kind === 'feature')) {
    const delta = center.clone().sub(new Vector3(...v.position)), dir = new Vector3(...v.dir);
    miss = Math.min(miss,delta.addScaledVector(dir,-Math.max(0,delta.dot(dir))).length());
  }
  t.diagnostic(JSON.stringify({ ...planStats(p), miss }));
  assert.ok(miss <= 0.3, '近景视线到零件中心距离 '+miss);
  // 这一格距下每面一格，四张图的预算可区分点名与未点名的部件覆盖。
  const wheelCells = focus => {
    const plan = planObjectViews(mesh,{ focus,cellSize: 0.25,viewCap: 4 });
    return new Set(plan.cells.flatMap(list => [...list.cells]).filter(c => mesh.triPart[c/2] === 1)).size;
  };
  assert.deepEqual([wheelCells([]),wheelCells([' Wheel '])],[22,40]);
});

test('开口方管沿轴取景并按完整内壁面积验收', t => {
  const mesh = squareTube(), p = planObjectViews(mesh), ratio = visibleArea(mesh,p,1);
  const axial = Math.max(...p.views.map(v => Math.abs(v.dir[0])));
  t.diagnostic(JSON.stringify({ ...planStats(p), inner: ratio, axial }));
  assert.ok(ratio >= 0.9, '内壁面积覆盖 '+ratio);
  assert.ok(axial > 0.9);
});

test('柱厅从可站眼点粗扫与补拍，重探格表和重复规划逐位一致', t => {
  const mesh = columnHall(), hash = hashMesh(mesh), p = planAdaptiveScene(mesh);
  t.diagnostic(JSON.stringify({ ...planStats(p), stands: p.points.length/3, hero: p.chain.hero }));
  checkPlan(p);
  assert.equal(p.mode,'scene'); assert.ok(p.points.length/3 >= 4);
  assert.ok(p.views.length <= 36);
  assert.equal(p.chain.hero,p.views.findIndex(v => v.kind === 'eye' || v.kind === 'look'));
  const eyes = new Set();
  for (let i = 0; i < p.points.length; i += 3) eyes.add(p.points.slice(i,i+3).join(','));
  for (const v of p.views) {
    assert.ok(eyes.has(v.position.join(',')));
    const [x,y,z] = v.position;
    assert.ok(!(y < 3 && Math.abs(z) < 0.3 && (Math.abs(x-2) < 0.3 || Math.abs(x+2) < 0.3)));
    if (v.kind === 'eye') assert.ok(v.dir[1] > 0 && v.dir[1] < 0.11);
    else { assert.equal(v.kind,'look'); assert.ok(Math.abs(v.dir[1]) <= 0.3338068592+1e-12); }
  }
  assert.deepEqual(probeViewsCpu(mesh,p.views,{ cellSize: p.cellSize,probeSize: 48 }),p.cells);
  assert.deepEqual(planAdaptiveScene(mesh),p);
  const others = planAdaptiveScene(mesh,{ seed: 8 }).views.filter(v => v.kind === 'eye');
  assert.ok(p.views.some(v => v.kind === 'eye' && others.every(other => other.dir.some((x,i) => x !== v.dir[i]))));
  assert.equal(hashMesh(mesh),hash);
  assert.ok(p.coverage >= 0.85, '柱厅加权覆盖 '+p.coverage);
});

test('航拍以选中俯拍和平视的分辨率为起点', t => {
  const mesh = floorMesh(6,12), atlasSide = 512;
  for (const groundPass of [0,4]) {
    const p = planAdaptiveScene(mesh,{ viewCap: 1,orbitPass: 4,groundPass,atlasSide });
    t.diagnostic(JSON.stringify({ groundPass,...planStats(p,atlasSide), stands: p.points.length/3 }));
    const ground = p.views.filter(v => v.kind === 'ground'), air = p.views.filter(v => v.kind === 'orbit');
    if (!groundPass) { assert.ok(air.length >= 1); continue; }
    assert.ok(ground.length >= 1);
    assert.deepEqual(p.views.slice(0,ground.length),ground);
    assert.deepEqual(p.waves.slice(0,ground.length),ground.map((_,i) => [i]));
    assert.equal(air.length,0);
  }
});

test('平屋顶近景位于屋面之上，作为平视之后、航拍之前的独立波次', t => {
  const mesh = flatRoofHouse();
  for (const roofPass of [4,0]) {
    const p = planAdaptiveScene(mesh,{ roofPass,orbitPass: 4 }), roof = p.views.filter(v => v.kind === 'rooftop');
    t.diagnostic(JSON.stringify({ roofPass,...planStats(p), heights: roof.map(v => v.position[1]) }));
    if (!roofPass) { assert.equal(roof.length,0); continue; }
    assert.ok(roof.length > 0);
    for (const v of roof) {
      assert.ok(v.position[1] > 3); close(v.dir[1],-0.7660444431,1e-12);
      assert.ok(p.views.slice(v.id+1).every(w => ['rooftop','orbit'].includes(w.kind)));
      assert.ok(p.views.slice(0,v.id).every(w => w.kind !== 'orbit'));
      assert.deepEqual(p.waves.find(w => w.includes(v.id)),[v.id]);
    }
  }
});

test('物件规划重复运行逐位一致，无脚点回退物件，空网格返回空计划', () => {
  const mesh = smallBox(), hash = hashMesh(mesh);
  assert.deepEqual(planObjectViews(mesh),planObjectViews(mesh));
  assert.equal(hashMesh(mesh),hash);
  assert.equal(planAdaptiveScene(grid([0,0,0],[0,4,0],[2,0,0])).mode,'object');
  for (const planner of [planAdaptiveScene,planObjectViews]) {
    const p = planner(makeMesh({ verts: [],tris: [] }));
    checkPlan(p);
    assert.deepEqual(p.views,[]); assert.equal(p.coverage,0); assert.equal(p.budget.views,0);
  }
});

test('规划器校验预算、种子、帧面数量与点名类型', () => {
  const mesh = triangle();
  for (const opts of [{ weights: { importance: [] } },{ weights: { importance: [1],density: [],cls: [0] } },
    { weights: { importance: [1],density: [1],cls: [] } },{ gaze: { importance: [] } },{ nav: { triCount: 0 } },
    { orbitPass: 3 },{ groundPass: -1 },{ roofPass: 65 },{ seed: -1 },{ seed: 4294967294 },{ standGap: Infinity }]) {
    assert.throws(() => planAdaptiveScene(mesh,opts),RangeError);
  }
  for (const planner of [planObjectViews,planAdaptiveScene]) {
    for (const opts of [{ viewCap: 0 },{ viewCap: 1.5 },{ parallel: 0 },{ imageSize: 0 },{ atlasSide: NaN },
      { pages: 1.5 },{ goal: 0 },{ goal: 1.01 },{ bvh: buildBvh(makeMesh({ verts: [],tris: [] })) }]) {
      assert.throws(() => planner(mesh,opts),RangeError);
    }
  }
  assert.throws(() => planObjectViews(mesh,{ focus: [7] }),TypeError);
  assert.doesNotThrow(() => planAdaptiveScene(mesh,{ seed: 4294967293 }));
});

test('单格四宫格的累计效用按半线分辨率计算，预算使用未封顶的密度比', () => {
  const mesh = triangle(), imageSize = 1024, atlasSide = 1024;
  const p = planObjectViews(mesh,{ cellSize: 1,sheet: true,viewCap: 4,imageSize,atlasSide });
  const density = atlasSide*Math.sqrt(0.7/0.5);
  let best = 0;
  for (const [i,list] of p.cells.entries()) {
    assert.deepEqual([...list.cells],[0]);
    best = Math.max(best,0.5*list.clarity[0]*imageSize/(2*density));
    const r = Math.min(best,1);
    close(p.predicted[i],2.5*r/(1+1.5*r),1e-12);
  }
  assert.deepEqual(p.budget,computeBudgetAdvice({ marginal: [],coverage: 0,medianRatio: best }));
});

test('缺省格距随探测像素变化，无脚点回退后使用物件半径，显式格距优先', () => {
  const wall = grid([0,0,0],[0,4,0],[2,0,0]), floor = floorMesh(6,12);
  const opts = { standGap: 3, probeSize: 24, viewCap: 1 };
  const expected = 4*(Math.sqrt(20)/2)/opts.probeSize;
  assert.equal(planObjectViews(wall,opts).cellSize,expected);
  assert.equal(planAdaptiveScene(wall,opts).cellSize,expected);
  assert.equal(planAdaptiveScene(floor,opts).cellSize,3*opts.standGap/opts.probeSize);
  for (const mesh of [wall,floor]) assert.equal(planAdaptiveScene(mesh,{ ...opts,cellSize: 0.1 }).cellSize,0.1);
});

test('斜射线按相机轴向深度裁剪近墙和远墙', () => {
  const v = view(undefined,undefined,{ near: 1,far: 2 });
  const empty = [0.9,1.8].map(d => probeViewsCpu(grid([-2,-2,-d],[4,0,0],[0,4,0]),[v],{ probeSize: 2 })[0].empty);
  assert.deepEqual(empty,[1,0]);
});

test('裁面单独变化的镜头帧均被保留', () => {
  const cam = new PerspectiveCamera(60,1,0.1,2);
  const table = shotTable([{ in: 0,shot: shot(cam,(_t,f) => {
    cam.near = f === 2 ? 0.25 : 0.1; cam.far = f === 0 ? 2 : 10;
  }) }],{ fps: 1,dur: 3 });
  assert.deepEqual(sampleShotViews(table).map(v => [v.shot.frame,v.near,v.far]),[[0,0.1,2],[1,0.1,10],[2,0.25,10]]);
});

test('父节点驱动的镜头逐帧读取最新世界坐标', () => {
  const cam = new PerspectiveCamera(), rig = new Group();
  rig.add(cam); cam.position.set(1,2,3);
  const table = shotTable([{ in: 0,shot: shot(cam,(_t,f) => { rig.position.x = 3*f; }) }],{ fps: 1,dur: 2 });
  assert.deepEqual(sampleShotViews(table).map(v => [...v.position]),[[1,2,3],[4,2,3]]);
});

test('所有借色父视角都已在更早的波次完成', () => {
  const lists = cellLists([range(0,20),range(20,20),range(40,20)]), poses = lists.map(() => view());
  for (const fill of ['部分','全部']) for (const parallel of [1,2,3]) {
    const painted = new Uint8Array(60);
    if (fill === '部分') painted.fill(1,20,22);
    else painted.fill(1);
    const r = orderAutoregressiveViews(lists,poses,[0,1,2],{ painted,parallel });
    const waveOf = new Map(r.waves.flatMap((wave,k) => wave.map(i => [r.order[i],k])));
    for (const [i,parent] of r.parent.entries()) assert.ok(parent === -1 || waveOf.get(parent) < waveOf.get(r.order[i]));
  }
});

function fixedScene(mesh, feet, cls, importance = new Float64Array(cls.length).fill(1)) {
  const n = mesh.tris.length/3;
  return { nav: { feet: Float64Array.from(feet),count: feet.length/3,triCount: n },
    gaze: { importance: new Float32Array(n) },weights: { cls,importance,density: new Float32Array(n).fill(1) } };
}

test('两片分离屋顶中落选的一片仍可由后续视角补齐', () => {
  const mesh = mergeMeshes([-20,12].map(x => grid([x,3,-4],[0,0,8],[8,0,0],8,8)));
  const scene = fixedScene(mesh,[-16,0,7,16,0,7],new Uint8Array(256).fill(3));
  scene.gaze.importance.fill(1);
  function coverage(roofPass,orbitPass,atlasSide) {
    const p = planAdaptiveScene(mesh,{ ...scene,cellSize: 1,atlasSide,roofPass,orbitPass,viewCap: 8 });
    assert.equal(p.views.filter(v => v.kind === 'rooftop').length,roofPass);
    const seen = [...new Set(p.cells.flatMap(list => [...list.cells]))];
    return [0,1].map(part => seen.filter(c => mesh.triPart[c>>1] === part).length);
  }
  // 平视用默认贴图；航拍对照使每个命中都达到目标密度，单独检验格子归属。
  for (const [orbitPass,atlasSide] of [[0,4096],[4,1]]) {
    const before = coverage(0,orbitPass,atlasSide), after = coverage(1,orbitPass,atlasSide);
    assert.ok(before.every(n => n > 0));
    assert.ok(after.every((n,i) => n >= before[i]), `两片屋顶的可见格数 ${before} → ${after}`);
  }
});

test('先按原始增益过滤，再用可画性决定顺序', () => {
  // 在三个平视机位各自的像素中心放等面积小片，只让这一机位的采样射线命中。
  const tau = mulberry(8)()*0.4142135624, cos = (1-tau*tau)/(1+tau*tau), sin = 2*tau/(1+tau*tau);
  const verts = [], tris = [], parts = [], weights = [];
  for (const [x,z,count,share] of [[0,-1,4,0.9871],[-1,0,2,0.0029],[0,1,4,0.01]]) {
    const dir = new Vector3(x*cos+z*sin,0.1051042353,z*cos-x*sin).normalize();
    const right = dir.clone().cross(new Vector3(0,1,0)).normalize(), up = right.clone().cross(dir);
    for (let i = 0; i < count; i++) {
      const p = new Vector3(0,1.65,0).addScaledVector(dir,2)
        .addScaledVector(right,i%2 ? 1 : -1).addScaledVector(up,i<2 ? 1 : -1);
      for (const [a,b] of [[-0.01,-0.01],[0.01,-0.01],[0,0.01]]) {
        tris.push(verts.length/3);
        verts.push(...p.clone().addScaledVector(right,a).addScaledVector(up,b).toArray());
      }
      // 中间两块属于不同部件，可画性为 1；四像素的单一大面块可画性为 0.09。
      parts.push(count === 2 ? i+1 : 0); weights.push(share/count);
    }
  }
  const mesh = makeMesh({ verts,tris,triPart: parts }), scene = fixedScene(mesh,[0,0,0],new Uint8Array(parts.length),weights);
  const p = planAdaptiveScene(mesh,{ ...scene,probeSize: 2,viewCap: 3,cellSize: 1,atlasSide: 1,imageSize: 65536,goal: 1 });
  assert.equal(p.views.length,2);
  close(p.predicted[0],0.9871,1e-10);
  close(p.coverage,0.9971,1e-10);
});

test('微米三角形保留正面法线和清晰度', () => {
  const mesh = makeMesh({ verts: [0,0,0,1e-6,0,0,0,1e-6,0],tris: [0,1,2] });
  const [list] = probeViewsCpu(mesh,[view([2e-7,2e-7,1])],{ probeSize: 1 });
  assert.deepEqual([...list.clarity],[1]);
});

test('极大站距先缩放再求有限格距', () => {
  const mesh = floorMesh(6,12);
  const p = planAdaptiveScene(mesh,{ standGap: Number.MAX_VALUE,probeSize: 7 });
  assert.equal(p.cellSize,(3/7)*Number.MAX_VALUE);
});

test('两个规划器拒绝无效的显式或派生格距', () => {
  const mesh = floorMesh(6,12), err = { name: 'RangeError',message: 'cellSize 须为有限正数' };
  for (const planner of [planObjectViews,planAdaptiveScene]) for (const cellSize of [0,-1,NaN,Infinity,null]) {
    assert.throws(() => planner(mesh,{ cellSize }),err);
  }
  assert.throws(() => planAdaptiveScene(mesh,{ standGap: Number.MAX_VALUE,probeSize: 1 }),err);
  const wide = makeMesh({ verts: [...triangle().verts,-Number.MAX_VALUE,0,0,Number.MAX_VALUE,0,0],tris: [0,1,2] });
  assert.throws(() => planObjectViews(wide),err);
});

test('无脚点回退与直接物件规划遵守相同目标', () => {
  const wall = grid([0,0,0],[0,4,0],[2,0,0]);
  const direct = planObjectViews(wall,{ goal: 0.01 }), fallback = planAdaptiveScene(wall,{ goal: 0.01 });
  assert.equal(direct.views.length,1);
  assert.equal(fallback.views.length,direct.views.length);
  assert.deepEqual(fallback,direct);
});

test('探测和两个规划器均拒绝同面数的异网格加速树', () => {
  const mesh = triangle(), bvh = buildBvh(triangle(10));
  const err = { name: 'RangeError',message: 'bvh 不是由这张网格建成的' };
  assert.throws(() => probeViewsCpu(mesh,[view()],{ bvh }),err);
  for (const planner of [planObjectViews,planAdaptiveScene]) assert.throws(() => planner(mesh,{ bvh }),err);
});

test('四千个站点与朴素扫描逐位相同，屋顶探测数按预算封顶', () => {
  const feet = [], expected = [], gap = 3;
  for (let i = 0; i < 4000; i++) {
    const x = i%40-20, z = Math.floor(i/40)%25-12, y = [0,1.99,2,4.01][Math.floor(i/1000)];
    feet.push(x,y,z);
    if (!expected.some(([px,py,pz]) => (px-x)*(px-x)+(pz-z)*(pz-z) < gap*gap && Math.abs(py-y)<2)) expected.push([x,y,z]);
  }
  const mesh = floorMesh(120,20), scene = fixedScene(mesh,feet,new Uint8Array(mesh.tris.length/3).fill(3));
  const opts = { ...scene,standGap: gap,probeSize: 1,viewCap: 1,cellSize: 4 };
  const p = planAdaptiveScene(mesh,{ ...opts,roofPass: 1 });
  assert.deepEqual(p.points,Float64Array.from(expected.flatMap(([x,y,z]) => [x,y+1.65,z])));
  // 此场景的缺口权重低于补拍门槛，基线只有每个站点的八个平视机位。
  assert.equal(p.candidates-8*expected.length,16);
});
