import test from 'node:test';
import assert from 'node:assert/strict';
import { mulberry } from '../../engine/core/math.js';
import { buildBvh, hashMesh, makeMesh, mergeMeshes, raycast } from '../../engine/form/bvh.js';
import { bakeNavGraph, createWalker, simulateWalkGaze } from '../../engine/stage/nav-graph.js';

function floor(x0 = -10, x1 = 10, z0 = -10, z1 = 10, height = () => 0,
  nx = Math.ceil((x1-x0)*2), nz = Math.ceil((z1-z0)*2)) {
  const verts = [], tris = [];
  for (let iz = 0; iz <= nz; iz++) {
    for (let ix = 0; ix <= nx; ix++) {
      const x = x0+(x1-x0)*ix/nx, z = z0+(z1-z0)*iz/nz;
      verts.push(x, height(x, z), z);
      if (ix < nx && iz < nz) {
        const a = iz*(nx+1)+ix, b = a+1, c = a+nx+1;
        tris.push(a,c,b, b,c,c+1);
      }
    }
  }
  return makeMesh({ verts, tris });
}

function box(x0, y0, z0, x1, y1, z1) {
  const verts = [];
  for (const z of [z0,z1]) for (const y of [y0,y1]) for (const x of [x0,x1]) verts.push(x,y,z);
  return makeMesh({ verts, tris: [0,1,4, 1,5,4, 2,6,3, 3,6,7, 0,4,2, 4,6,2,
    1,3,5, 3,7,5, 0,2,1, 2,3,1, 4,5,6, 5,7,6] });
}

function walls(half = 10, height = 3) {
  return [box(-half,0,-half, -half+0.2,height,half), box(half-0.2,0,-half, half,height,half),
    box(-half,0,-half, half,height,-half+0.2), box(-half,0,half-0.2, half,height,half)];
}

function room() {
  return mergeMeshes([floor(), ...walls(), box(-1,0,-1, 1,2,1), box(-0.25,0.75,-0.25, 0.25,1.25,0.25)]);
}

function stairs(startX, steps, rise, width) {
  return Array.from({ length: steps }, (_, i) =>
    box(startX+0.3*i, 0, -width/2, startX+0.3*(i+1), rise*(i+1), width/2));
}

function point(nav, i) {
  return nav.feet.subarray(3*i, 3*i+3);
}

function nodeIds(nav, matches) {
  return Array.from({ length: nav.count }, (_, i) => i).filter(i => matches(...point(nav, i)));
}

function* edges(nav) {
  for (let i = 0; i < nav.count; i++) {
    for (let k = nav.adjStart[i]; k < nav.adjStart[i+1]; k++) {
      const j = nav.adjTo[k];
      if (i < j) yield [point(nav, i), point(nav, j)];
    }
  }
}

function crossings(nav) {
  return [...edges(nav)].filter(([a,b]) => a[2]*b[2] < 0);
}

function sameBlock(nav, a, b) {
  assert.ok(a.length > 0 && b.length > 0, '两个区域各有节点');
  assert.equal(new Set([...a,...b].map(i => nav.component[i])).size, 1);
}

function mezzanineHall() {
  return [floor(-30,30,-30,30), ...walls(30,8), ...stairs(4,20,0.18,2), box(10,3.4,-10, 30,3.6,10)];
}

test('有顶大厅的开放楼梯连通夹层上下', () => {
  const nav = bakeNavGraph(mergeMeshes([...mezzanineHall(), floor(-30,30,-30,30, () => 8,1,1)]));
  const steps = nodeIds(nav, (x,y,z) => x > 4 && x < 10 && Math.abs(z) < 1 && y > 0.1 && y < 3.55);
  const upper = nodeIds(nav, (x,y,z) => x > 10 && Math.abs(z) < 10 && Math.abs(y-3.6) < 1e-9);
  const lower = nodeIds(nav, (x,y,z) => x > 10 && Math.abs(z) < 10 && Math.abs(y) < 1e-9);
  const nodes = [...steps,...upper,...lower], blocks = new Set(nodes.map(i => nav.component[i]));
  assert.ok(steps.length && upper.length && lower.length && blocks.size === 1,
    `开放楼梯未连通夹层上下：楼梯 ${steps.length}、夹层上 ${upper.length}、夹层下 ${lower.length}、连通块 ${blocks.size}`);
  assert.ok(steps.some(i => nav.enclosure[i] < 4));
  assert.ok(nodes.every(i => nav.covered[i] === 1));
});

test('去顶大厅保留夹层下的点，墙外有下层楼板的孤立屋面被剔除', () => {
  const hall = mezzanineHall(), roof = floor(64,90,-24,24, () => 3.6,1,1);
  // 下层楼板与屋面之间是一米高的设备夹层，脚下有楼层，夹层内没有可站点。
  const serviceFloor = floor(64,90,-24,24, () => 2.6,1,1);
  // 固定格距，外加屋面只延长 X 正向的采样范围，厅内各格的随机序列相同。
  const options = { spacing: 1.7 }, inside = bakeNavGraph(mergeMeshes(hall), options);
  const outside = bakeNavGraph(roof, options), both = bakeNavGraph(mergeMeshes([...hall,roof,serviceFloor]), options);
  // 单独烘时屋面足以通过连通块的大小门槛，且每个节点都露天。
  assert.ok(outside.count >= Math.ceil(inside.count/4));
  assert.ok(outside.covered.every(n => n === 0));
  assert.equal(nodeIds(both, x => x >= 64).length, 0);
  assert.deepEqual(both.feet, inside.feet);
  assert.deepEqual(both.covered, inside.covered);
  const under = nodeIds(both, (x,y,z) => x > 10 && Math.abs(z) < 10 && Math.abs(y) < 1e-9);
  assert.ok(under.length > 0 && under.every(i => both.covered[i] === 1));
});

test('开阔地面与矮箱的围合为零，保留旧图的 147 个节点', () => {
  const mesh = mergeMeshes([floor(), box(-6,0,-4, -4,1,-2), box(2,0,1, 4,0.8,3), box(-2,0,5, 0,1.2,7)]);
  const nav = bakeNavGraph(mesh);
  assert.equal(nav.count, 147);
  assert.ok(nav.enclosure.every(n => n === 0));
  assert.ok(nav.covered.every(n => n === 0));
});

test('眼点向上三十米内的背面也算有顶，三种顶点布局的标记一致', () => {
  const mesh = mergeMeshes([floor(), floor(-8,-2,-4,4, () => 31.625,1,1), floor(2,8,-4,4, () => 31.75,1,1)]);
  const nav = bakeNavGraph(mesh);
  assert.ok(nav.covered instanceof Uint8Array);
  assert.equal(nav.covered.length, nav.count);
  for (let i = 0; i < nav.count; i++) {
    const [x,y,z] = point(nav,i);
    assert.equal(nav.covered[i], Number(Math.abs(y) < 1e-9 && x >= -8 && x <= -2 && Math.abs(z) <= 4));
  }
  assert.ok(nav.covered.includes(1) && nav.covered.includes(0));
  assert.ok(nodeIds(nav, (x,y,z) => x > 2 && x < 8 && Math.abs(z) < 4 && Math.abs(y) < 1e-9).length > 0);
  for (const split of [true,false]) {
    const other = bakeNavGraph(reindex(mesh,split));
    identical(nav.feet,other.feet);
    identical(nav.covered,other.covered);
  }
});

test('平地、反向面、缓坡、陡坡与封闭箱体的可站区域', () => {
  const flat = floor(), nav = bakeNavGraph(flat);
  assert.ok(nav.count >= 50);
  assert.equal(nav.spacing, 1.35);
  assert.ok(nodeIds(nav, (x,y) => Math.abs(y) >= 1e-9).length === 0);
  assert.ok(nav.clearance.every(c => c === 2.5));
  assert.ok(nav.enclosure.every(c => c === 0));
  const slope = deg => floor(-10,10,-10,10, x => x*Math.tan(deg*Math.PI/180));
  const gentle = slope(30);
  gentle.tris.reverse();
  assert.ok(bakeNavGraph(gentle).count > 0);
  assert.equal(bakeNavGraph(slope(50)).count, 0);
  const withBox = bakeNavGraph(mergeMeshes([flat, box(-1,0,-1, 1,2,1)]));
  assert.ok(withBox.count >= 50);
  assert.equal(nodeIds(withBox, (x,y,z) => Math.abs(x) <= 1 && Math.abs(z) <= 1).length, 0);
});

test('有门时只经门洞连边，封门后两侧分别保留', () => {
  const opened = bakeNavGraph(mergeMeshes([floor(), box(-10,0,-0.1, -0.6,3,0.1),
    box(0.6,0,-0.1, 10,3,0.1), box(-0.6,2.4,-0.1, 0.6,3,0.1)]));
  const across = crossings(opened);
  assert.ok(across.length > 0);
  for (const [a,b] of across) assert.ok(Math.abs(a[0]-a[2]*(b[0]-a[0])/(b[2]-a[2])) <= 0.6);
  const closed = bakeNavGraph(mergeMeshes([floor(), box(-10,0,-0.1, 10,3,0.1)]));
  assert.equal(crossings(closed).length, 0);
  assert.equal(new Set(closed.component).size, 2);
  const left = nodeIds(closed, (x,y,z) => z < 0), right = nodeIds(closed, (x,y,z) => z > 0);
  assert.ok(left.length && right.length);
  assert.notEqual(closed.component[left[0]], closed.component[right[0]]);
});

test('低梁阻断步行但可看见远墙，高梁下能走通', () => {
  const beam = y => mergeMeshes([floor(), box(-10,y,-0.4, 10,y+0.4,0.4), box(-10,0,-6.2, 10,3,-6)]);
  const mesh = beam(1), bvh = buildBvh(mesh), nav = bakeNavGraph(mesh, { bvh });
  assert.ok(nodeIds(nav, (x,y,z) => z < -0.4).length && nodeIds(nav, (x,y,z) => z > 0.4).length);
  assert.equal(crossings(nav).length, 0);
  const walker = createWalker(mesh, { bvh, start: [0,0,2] });
  let blocked = false;
  for (let frame = 0; frame < 180; frame++) {
    const step = walker.step({ forward: 1 }, 1/60);
    blocked ||= step.blocked;
    assert.ok(walker.feet[2] >= 0.4);
  }
  assert.ok(blocked && walker.feet[2] < 1);
  const gaze = walker.gaze();
  assert.ok(gaze.tri.some(t => t >= 0 && mesh.triPart[t] === 2));
  assert.equal(mesh.triPart[gaze.tri[4]], 2);
  assert.ok(Math.abs(gaze.t[4]-(6+walker.feet[2])) < 1e-9);
  assert.ok(crossings(bakeNavGraph(beam(2))).length > 0);
});

test('腰高栏杆阻挡移动，眼高围合筛掉带矮女儿墙的屋面', () => {
  const rail = mergeMeshes([floor(), box(-10,0.9,-0.025, 10,1.05,0.025)]);
  assert.equal(crossings(bakeNavGraph(rail)).length, 0);
  const w = createWalker(rail, { start: [1,0,1] });
  for (let i = 0; i < 20; i++) w.step({ forward: 1, run: true }, 0.1);
  assert.ok(w.feet[2] >= 0.32 && w.feet[2] < 0.45);
  const roof = bakeNavGraph(mergeMeshes([floor(), ...walls(10,4.5), box(-10,3.3,-10, 10,3.5,10)]));
  assert.ok(roof.count >= 50);
  assert.ok(roof.enclosure.every(n => n >= 4));
  assert.equal(nodeIds(roof, (x,y) => y > 1).length, 0);
});

test('十级踏步接到 1.8 米平台，0.5 米路沿上下可通行', () => {
  const mesh = mergeMeshes([floor(), ...stairs(-6,10,0.18,5), box(-3,0,-2.5, 3,1.8,2.5)]);
  const nav = bakeNavGraph(mesh);
  sameBlock(nav, nodeIds(nav, (x,y) => Math.abs(y) < 1e-9), nodeIds(nav, (x,y) => Math.abs(y-1.8) < 1e-9));
  const curb = mergeMeshes([floor(), box(0,0,-10, 10,0.5,10)]), graph = bakeNavGraph(curb);
  const low = nodeIds(graph, (x,y) => x < 0 && Math.abs(y) < 1e-9);
  const high = nodeIds(graph, (x,y) => x > 0 && Math.abs(y-0.5) < 1e-9);
  assert.ok(low.length && high.length);
  assert.ok([...edges(graph)].some(([a,b]) => Math.abs(a[1]-b[1]) > 0.4));
  for (const direction of [-1,1]) {
    const x = -direction, y = x > 0 ? 0.5 : 0;
    const w = createWalker(curb, { start: [x,y,1] });
    for (let i = 0; i < 10; i++) w.step({ right: direction }, 0.1);
    assert.ok(w.feet[0]*direction > 0);
  }
});

test('相邻地面高差 0.9 米时两侧均有节点，图和行走器双向均不能跨越', t => {
  const face = makeMesh({ verts: [0,0,-10, 0,0,10, 0,0.9,10, 0,0.9,-10], tris: [0,1,2, 0,2,3] });
  const mesh = mergeMeshes([floor(-10,0,-10,10), floor(0,10,-10,10, () => 0.9), face]);
  const bvh = buildBvh(mesh), nav = bakeNavGraph(mesh, { bvh });
  const low = nodeIds(nav, (x,y) => x < 0 && Math.abs(y) < 1e-9);
  const high = nodeIds(nav, (x,y) => x > 0 && Math.abs(y-0.9) < 1e-9);
  assert.ok(low.length && high.length);
  const across = [...edges(nav)].filter(([a,b]) => (a[0] < 0) !== (b[0] < 0)).length;
  assert.equal(across, 0);
  t.diagnostic(`低侧 ${low.length} 个节点，高侧 ${high.length} 个节点，跨边 ${across} 条`);
  for (const direction of [1,-1]) {
    const x = -direction, y = x < 0 ? 0 : 0.9;
    const w = createWalker(mesh, { bvh, start: [x,y,1], yaw: -direction*Math.PI/2 });
    let blocked = false;
    for (let i = 0; i < 100; i++) {
      const step = w.step({ forward: 1 }, 0.01);
      blocked ||= step.blocked;
      assert.ok(w.feet[0]*direction < 0 && Math.abs(w.feet[1]-y) < 1e-9);
    }
    assert.ok(blocked && (w.feet[0]-x)*direction > 0);
    t.diagnostic(`从 x=${x} 正对高差走 1 秒，终点 x=${w.feet[0]}，y=${w.feet[1]}`);
  }
});

test('地面上 0.9 米露天箱顶被剔除，箱外地面节点保持一致', t => {
  const platform = box(0,0,-10, 10,0.9,10);
  const control = bakeNavGraph(mergeMeshes([floor(-10,0,-10,10),platform]));
  const nav = bakeNavGraph(mergeMeshes([floor(),platform]));
  const top = graph => nodeIds(graph, (x,y) => x > 0 && Math.abs(y-0.9) < 1e-9).length;
  const ground = graph => nodeIds(graph, (x,y) => x < 0 && Math.abs(y) < 1e-9).map(i => point(graph,i));
  const before = ground(control), after = ground(nav);
  assert.ok(top(control) > 0 && before.length > 0);
  assert.equal(top(nav), 0);
  assert.deepEqual(after, before);
  t.diagnostic(`向箱底延伸地面前后，箱顶节点 ${top(control)} → ${top(nav)}，箱外地面节点 ${before.length} → ${after.length}`);
});

test('双层楼板由踏步连通，楼下仍有可达节点', () => {
  const nav = bakeNavGraph(mergeMeshes([floor(), ...stairs(-6,20,0.175,5), box(0,3.3,-10, 10,3.5,10)]));
  const under = nodeIds(nav, (x,y) => x > 0 && Math.abs(y) < 1e-9);
  const above = nodeIds(nav, (x,y) => x > 0 && Math.abs(y-3.5) < 1e-9);
  sameBlock(nav, under, above);
});

test('采样列穿过厚楼板的上下表面，五层楼保留底层', t => {
  const slabs = Array.from({ length: 5 }, (_,i) => box(-10,3*i-0.2,-10, 10,3*i,10));
  const bottom = [4,5].map(n => nodeIds(bakeNavGraph(mergeMeshes(slabs.slice(0,n))),
    (x,y) => Math.abs(y) < 1e-9).length);
  t.diagnostic(`四层、五层的底层节点数 ${bottom}`);
  assert.ok(bottom[0] > 0 && bottom[1] >= bottom[0]/2);
});

test('屋顶下方经过八个以上背面仍能找到正面楼层', t => {
  const sheets = Array.from({ length: 9 }, (_,i) => {
    const sheet = floor(0,10,-10,10, () => 2+i*0.2,1,1);
    sheet.tris.reverse();
    return sheet;
  });
  const mesh = mergeMeshes([floor(), ...sheets, floor(0,10,-10,10, () => 4,1,1)]);
  const nav = bakeNavGraph(mesh), roof = nodeIds(nav, (x,y) => Math.abs(y-4) < 1e-9);
  t.diagnostic(`九张反向面片上方的孤立屋顶节点数 ${roof.length}`);
  assert.equal(roof.length, 0);
  assert.ok(nodeIds(nav, (x,y) => x > 0 && Math.abs(y) < 1e-9).length > 0);
});

test('剔除浮岛，邻接有序、双向等价，地标按距离选取', () => {
  const nav = bakeNavGraph(mergeMeshes([floor(), box(-1.5,4.8,-1.5, 1.5,5,1.5)]));
  assert.ok(nav.count >= 50);
  assert.equal(nodeIds(nav, (x,y) => y > 1).length, 0);
  assert.equal(nav.adjStart.length, nav.count+1);
  assert.equal(nav.adjStart.at(-1), nav.adjTo.length);
  assert.equal(nav.adjCost.length, nav.adjTo.length);
  for (let i = 0; i < nav.count; i++) {
    for (let e = nav.adjStart[i]; e < nav.adjStart[i+1]; e++) {
      const j = nav.adjTo[e], reverse = nav.adjTo.subarray(nav.adjStart[j], nav.adjStart[j+1]).indexOf(i);
      assert.ok(reverse >= 0 && j !== i && (e === nav.adjStart[i] || j > nav.adjTo[e-1]));
      assert.equal(nav.adjCost[e], nav.adjCost[nav.adjStart[j]+reverse]);
      const a = point(nav,i), b = point(nav,j);
      assert.ok(Math.abs(nav.adjCost[e]-Math.hypot(a[0]-b[0], a[1]-b[1], a[2]-b[2])) < 1e-12);
    }
  }
  const points = Array.from({ length: nav.count }, (_, i) => point(nav,i));
  const cx = points.reduce((n,p) => n+p[0],0)/nav.count, cz = points.reduce((n,p) => n+p[2],0)/nav.count;
  const ds = points.map(p => Math.hypot(p[0]-cx, p[2]-cz));
  assert.equal(nav.landmarks.length, 10);
  for (const [k,i] of nav.landmarks.entries()) {
    assert.equal(i, ds.indexOf(Math.max(...ds)));
    for (const [j,p] of points.entries()) {
      const distance = Math.hypot(p[0]-points[i][0], p[1]-points[i][1], p[2]-points[i][2]);
      ds[j] = k ? Math.min(ds[j], distance) : distance;
    }
  }
});

test('路线逐边相连，节点访问次数与注视姿态守恒', () => {
  const mesh = room(), result = simulateWalkGaze(mesh);
  const { nav, walks, visits, poses } = result, counts = new Uint32Array(nav.count);
  assert.ok(walks.start.length > 8 && walks.nodes.length > 0);
  for (let r = 0; r+1 < walks.start.length; r++) {
    const route = walks.nodes.subarray(walks.start[r], walks.start[r+1]);
    for (const [k,i] of route.entries()) {
      counts[i]++;
      if (k) assert.ok(nav.adjTo.subarray(nav.adjStart[i], nav.adjStart[i+1]).includes(route[k-1]));
    }
  }
  assert.deepEqual(visits, counts);
  assert.equal(visits.reduce((a,b) => a+b,0), walks.nodes.length);
  assert.equal(poses, 4*walks.nodes.length);
  const fromNav = createWalker(mesh, { nav });
  assert.deepEqual(fromNav.feet, point(nav, nav.landmarks[0]));
});

test('交互行走 2000 个子步脚不离地、不越墙，可贴墙滑行与重放', () => {
  const mesh = mergeMeshes([floor(), ...walls()]), bvh = buildBvh(mesh), start = [1,0.3,1];
  const w = createWalker(mesh, { bvh, start }), repeat = createWalker(mesh, { bvh, start });
  assert.deepEqual(start, [1,0.3,1]);
  let blocked = false, slid = false;
  for (let k = 0; k < 2000; k++) {
    const turn = Math.floor(k/300)*Math.PI/2;
    for (const walker of [w,repeat]) walker.look(turn-walker.yaw, 0);
    const input = { forward: 1, right: k%300 >= 200 ? 1 : 0, run: true };
    const before = w.feet.slice(), status = w.step(input, 0.01);
    assert.deepEqual(status, repeat.step(input, 0.01));
    assert.deepEqual(w.feet, repeat.feet);
    blocked ||= status.blocked;
    if (turn === 0 && input.right && w.feet[2] === before[2] && w.feet[0] > before[0]) slid = true;
    const [x,y,z] = w.feet;
    assert.ok(Math.abs(x) <= 9.8 && Math.abs(z) <= 9.8);
    const hit = raycast(bvh, [x,y+0.01,z], [0,-1,0], { tMax: 0.02 });
    assert.ok(hit && mesh.triPart[hit.tri] === 0 && Math.abs(hit.t-0.01) < 1e-9);
  }
  assert.ok(slid && blocked);
  w.look(Math.PI/2-w.yaw, Math.PI);
  assert.equal(w.pitch, 1.45);
  w.look(0,-1.15);
  assert.deepEqual(w.eye(), [w.feet[0],w.feet[1]+1.65,w.feet[2]]);
  const gaze = w.gaze(), center = gaze.dir.subarray(12,15);
  assert.ok(Math.abs(center[0]+Math.cos(w.pitch)) < 1e-12 && Math.abs(center[1]-Math.sin(w.pitch)) < 1e-12);
  assert.ok(Math.abs(center[2]) < 1e-12);
  assert.deepEqual(gaze.weight, Float32Array.from([0.65,0.85,0.65,0.85,1,0.85,0.65,0.85,0.65]));
  for (let i = 0; i < 9; i++) {
    const dir = gaze.dir.subarray(3*i,3*i+3);
    assert.ok(Math.abs(Math.hypot(...dir)-1) < 1e-12);
    const hit = raycast(bvh, w.eye(), dir, { tMin: 0.08, tMax: 55 });
    assert.equal(gaze.tri[i], hit?.tri ?? -1);
    assert.equal(gaze.t[i], hit?.t ?? Infinity);
  }
});

function faceArea(mesh, t) {
  const [a,b,c] = mesh.tris.subarray(3*t,3*t+3).map(v => 3*v), p = mesh.verts;
  const x = p[b]-p[a], y = p[b+1]-p[a+1], z = p[b+2]-p[a+2];
  const u = p[c]-p[a], v = p[c+1]-p[a+1], w = p[c+2]-p[a+2];
  return Math.hypot(y*w-z*v, z*u-x*w, x*v-y*u)/2;
}

test('等代价岔路按小节点号出堆，单点驻足的 36 条视线与交互扇逐面核账', () => {
  const mesh = room(), bvh = buildBvh(mesh), triCount = mesh.tris.length/3;
  const diamond = { count: 4, triCount, feet: Float64Array.from([0,0,4, -1,0,3, 1,0,3, 0,0,2]),
    landmarks: Uint32Array.of(0,3), component: new Uint32Array(4), adjStart: Uint32Array.of(0,2,4,6,8),
    adjTo: Uint32Array.of(1,2, 0,3, 0,3, 1,2), adjCost: new Float64Array(8).fill(Math.SQRT2) };
  const paths = simulateWalkGaze(mesh, { bvh, nav: diamond, walkers: 0 }).walks;
  assert.deepEqual(paths.nodes, Uint32Array.of(0,1,3, 3,1,0, 0,1,3, 3,1,0));
  const nav = { count: 1, triCount, feet: Float64Array.of(0.47,0,2.17), landmarks: Uint32Array.of(0),
    component: Uint32Array.of(0), adjStart: Uint32Array.of(0,0), adjTo: new Uint32Array(), adjCost: new Float64Array() };
  const result = simulateWalkGaze(mesh, { bvh, nav, walkers: 1, steps: 0, seed: 38 });
  assert.equal(result.poses, 4);
  const rnd = mulberry(38);
  // 单一地标的两次目的地抽样仍消耗随机数；驻足再抽罗盘朝向与随意一瞥。
  rnd(); rnd();
  const heading = Math.floor(rnd()*8)*Math.PI/4, glance = [-0.7,-0.5,-0.3,-0.1,0.1,0.3,0.5,0.7][Math.floor(rnd()*8)];
  const flux = new Float64Array(triCount), hits = new Uint32Array(triCount), minDist = new Float32Array(triCount).fill(Infinity);
  const w = createWalker(mesh, { bvh, start: nav.feet });
  for (const [s,u] of [[0,-0.04],[0.45,0.03],[-0.45,0.03],[glance,-0.14]]) {
    w.look(heading-Math.atan(s)-w.yaw, Math.atan2(u,Math.hypot(1,s))-w.pitch);
    const fan = w.gaze();
    for (const [i,t] of fan.tri.entries()) {
      if (t < 0) continue;
      const [a,b,c] = mesh.tris.subarray(3*t,3*t+3).map(v => 3*v);
      const axis = [0,1,2].find(k => mesh.verts[a+k] === mesh.verts[b+k] && mesh.verts[a+k] === mesh.verts[c+k]);
      const cosine = Math.abs(fan.dir[3*i+axis]);
      if (cosine < 0.12) continue;
      const weight = [0.65,0.85,0.65,0.85,1,0.85,0.65,0.85,0.65][i];
      flux[t] += weight*cosine**1.5/(Math.max(fan.t[i],0.75)*Math.max(faceArea(mesh,t),0.04));
      hits[t]++;
      minDist[t] = Math.min(minDist[t],fan.t[i]);
    }
  }
  assert.deepEqual(result.hits, hits);
  assert.deepEqual(result.minDist, minDist);
  assert.ok(hits.some(n => n > 0));
  assert.ok(flux.every((f,t) => Math.abs(f-result.flux[t]) < 1e-12));
});

test('逐面通量、面积分位数、可见占比与图表密度，内藏物零命中', () => {
  const mesh = room(), bvh = buildBvh(mesh), hash = hashMesh(mesh), nav = bakeNavGraph(mesh, { bvh });
  const { flux, importance, hits, minDist, density, seenShare, highShare } = simulateWalkGaze(mesh, { bvh, nav });
  const areas = flux.map((_,t) => faceArea(mesh,t));
  let wallSum = 0, wallArea = 0, total = 0, seen = 0, high = 0;
  const group = t => mesh.triPart[t] === 6 ? 3 : t%3;
  const chart = Uint32Array.from(areas, (_,t) => 0xffffffff-group(t)), energy = [0,0,0,0], sums = [0,0,0,0];
  for (let t = 0; t < areas.length; t++) {
    const a = areas[t], part = mesh.triPart[t];
    total += a;
    if (importance[t] >= 0.55) high += a;
    if (part > 0 && part < 5) { wallSum += a*importance[t]; wallArea += a; }
    assert.ok(importance[t] >= 0 && importance[t] <= 1);
    assert.equal(hits[t] > 0, flux[t] > 0);
    if (part === 6) assert.equal(flux[t], 0);
    if (flux[t]) {
      seen += a;
      assert.ok(minDist[t] >= 0.08 && minDist[t] <= 55);
      assert.ok(density[t] >= 0.7 && density[t] <= 1.25);
      assert.equal(density[t], Math.fround(0.7+0.55*importance[t]));
    } else {
      assert.equal(minDist[t], Infinity);
      assert.equal(importance[t], 0);
      assert.equal(density[t], 0.5);
    }
    sums[group(t)] += a;
    energy[group(t)] += flux[t]*Math.max(a,0.04);
  }
  assert.ok(wallSum/wallArea > 0.3);
  assert.ok(Math.abs(seenShare-seen/total) < 1e-12 && Math.abs(highShare-high/total) < 1e-12);
  const sorted = Array.from(flux.keys()).filter(t => flux[t] > 0).sort((a,b) => flux[a]-flux[b] || a-b);
  let running = 0;
  const ref = flux[sorted.find(t => (running += areas[t]) >= 0.85*seen)];
  for (const t of sorted) {
    const s = flux[t]/Math.max(ref,1e-12);
    assert.equal(importance[t], Math.fround(Math.min(1,1.1*s/(s+0.1))));
  }
  const grouped = simulateWalkGaze(mesh, { bvh, nav, triChart: chart });
  assert.deepEqual(grouped.flux, flux);
  assert.deepEqual(grouped.hits, hits);
  assert.deepEqual(grouped.minDist, minDist);
  const perArea = energy.map((e,i) => e/Math.max(sums[i],0.04));
  const visibleGroups = [0,1,2,3].filter(i => energy[i] > 0).sort((a,b) => perArea[a]-perArea[b] || a-b);
  const visibleArea = visibleGroups.reduce((n,i) => n+sums[i],0);
  let accumulated = 0;
  const groupRef = perArea[visibleGroups.find(i => (accumulated += sums[i]) >= 0.85*visibleArea)];
  const expected = perArea.map(f => Math.fround(Math.min(1,1.1*f/(f+0.1*groupRef))));
  for (let t = 0; t < areas.length; t++) {
    const i = group(t);
    assert.equal(grouped.importance[t], expected[i]);
    assert.equal(grouped.density[t], energy[i] ? Math.fround(0.7+0.55*expected[i]) : 0.5);
  }
  assert.ok(Math.abs(grouped.seenShare-visibleArea/total) < 1e-12);
  const highArea = sums.reduce((n,a,i) => n+(expected[i] >= 0.55 ? a : 0),0);
  assert.ok(Math.abs(grouped.highShare-highArea/total) < 1e-12);
  assert.equal(hashMesh(mesh), hash);
});

test('墙片由两面细分为十万面后仍得到相近的密度', t => {
  const upright = (x1, z, nx, ny) => {
    const wall = floor(-10,x1,0,4, () => 0,nx,ny);
    for (let i = 0; i < wall.verts.length; i += 3) {
      wall.verts[i+1] = wall.verts[i+2];
      wall.verts[i+2] = z;
    }
    return wall;
  };
  // 近处的半面墙通量最高、拿到封顶密度；远墙落在未封顶区间，地面可见但重要度低。
  const values = [[1,1],[500,100]].map(([nx,ny]) => {
    const mesh = mergeMeshes([floor(-10,10,-4,2),upright(10,-4,nx,ny),upright(0,-2,1,1)]);
    const triChart = Uint32Array.from(mesh.triPart);
    const nav = { triCount: triChart.length, count: 1, feet: Float64Array.of(0,0,0), landmarks: Uint32Array.of(0),
      component: Uint32Array.of(0), adjStart: Uint32Array.of(0,0), adjTo: new Uint32Array(), adjCost: new Float64Array() };
    const result = simulateWalkGaze(mesh, { nav, triChart, walkers: 1, steps: 0, seed: 13 });
    const first = triChart.indexOf(1), last = triChart.indexOf(2), density = result.density[first];
    assert.ok(result.hits.subarray(first,last).some(n => n > 0));
    assert.ok(result.density.subarray(first,last).every(d => d === density));
    assert.equal(result.density[last], 1.25);
    assert.ok(result.importance[0] > 0 && result.importance[0] < 0.55);
    assert.equal(result.seenShare, 1);
    assert.ok(Math.abs(result.highShare-0.5) < 1e-12);
    return density;
  });
  t.diagnostic(`两面、十万面墙片密度 ${values}`);
  assert.ok(values.every(d => d > 0.75 && d < 1.2) && Math.abs(values[0]-values[1]) <= 0.05);
});

test('建图与仿真均校验完整无符号 32 位种子范围', t => {
  const empty = makeMesh({ verts: [], tris: [] }), errors = [];
  for (const fn of [bakeNavGraph,simulateWalkGaze]) {
    for (const seed of [NaN,0.9,4294967296,-1]) {
      try { fn(empty,{ seed }); }
      catch (err) { errors.push(err); }
    }
    for (const seed of [0,4294967295]) assert.doesNotThrow(() => fn(empty,{ seed }));
  }
  t.diagnostic(`两个入口拒绝的无效种子调用 ${errors.length}/8`);
  assert.equal(errors.length, 8);
  for (const err of errors) {
    assert.ok(err instanceof RangeError);
    assert.equal(err.message, 'seed 必须是 0 到 4294967295 的整数');
  }
  const mesh = floor();
  identical(simulateWalkGaze(mesh,{ seed: 4294967295 }).nav, bakeNavGraph(mesh));
});

// 同一面序，两种重新编号都保留每面三个顶点的坐标及绕序。
function reindex(mesh, split) {
  const { verts, tris } = mesh, n = verts.length/3;
  if (split) return makeMesh({
    tris: Uint32Array.from(tris, (_,i) => i),
    verts: Float64Array.from({ length: tris.length*3 }, (_,i) => verts[3*tris[Math.floor(i/3)]+i%3]),
  });
  return makeMesh({ tris: tris.map(v => n-1-v), verts: verts.map((_,i) => verts[3*(n-1-Math.floor(i/3))+i%3]) });
}

function identical(a, b) {
  if (ArrayBuffer.isView(a)) {
    assert.equal(a.constructor, b.constructor);
    assert.equal(a.length, b.length);
    for (let i = 0; i < a.length; i++) assert.ok(Object.is(a[i],b[i]), '元素不同，索引 '+i);
  } else if (typeof a === 'object') {
    assert.deepEqual(Object.keys(a).sort(), Object.keys(b).sort());
    for (const k of Object.keys(a)) identical(a[k],b[k]);
  } else assert.ok(Object.is(a,b));
}

test('共享、拆面和顶点重编号的全输出逐位一致，相同种子可重放', () => {
  const mesh = room(), expected = simulateWalkGaze(mesh);
  for (const m of [reindex(mesh,true), reindex(mesh,false), mesh]) identical(expected, simulateWalkGaze(m));
  const varied = simulateWalkGaze(mesh, { nav: expected.nav, seed: 24 });
  assert.ok(expected.visits.some((v,i) => v !== varied.visits[i]));
});

test('空场景、纯竖墙、面数校验与输入不变', () => {
  const empty = makeMesh({ verts: [], tris: [] });
  const wall = makeMesh({ verts: [-5,0,0, 5,0,0, 5,3,0, -5,3,0], tris: [0,1,2, 0,2,3] });
  for (const mesh of [empty,wall]) {
    const hash = hashMesh(mesh), nav = bakeNavGraph(mesh), result = simulateWalkGaze(mesh, { nav });
    assert.equal(nav.count, 0);
    assert.deepEqual(nav.adjStart, Uint32Array.of(0));
    for (const key of ['feet','clearance','enclosure','component','adjTo','adjCost','landmarks']) assert.equal(nav[key].length, 0);
    assert.deepEqual(result.walks.start, Uint32Array.of(0));
    assert.equal(result.walks.nodes.length+result.visits.length+result.poses, 0);
    const n = mesh.tris.length/3;
    assert.deepEqual(result.hits, new Uint32Array(n));
    assert.deepEqual(result.importance, new Float32Array(n));
    assert.deepEqual(result.flux, new Float64Array(n));
    assert.deepEqual(result.minDist, new Float32Array(n).fill(Infinity));
    assert.deepEqual(result.density, new Float32Array(n).fill(0.5));
    assert.equal(result.seenShare+result.highShare, 0);
    const walker = createWalker(mesh, { nav });
    assert.deepEqual(walker.step({ forward: 1 }, 0.1), { moved: false, blocked: true });
    assert.equal(hashMesh(mesh), hash);
  }
  const bvh = buildBvh(empty), nav = bakeNavGraph(empty);
  for (const fn of [bakeNavGraph,simulateWalkGaze,createWalker]) assert.throws(() => fn(wall,{ bvh }), RangeError);
  for (const fn of [simulateWalkGaze,createWalker]) assert.throws(() => fn(wall,{ nav }), RangeError);
  const start = [31,2,-19], w = createWalker(empty, { start });
  assert.deepEqual([...w.feet], start);
  assert.deepEqual(w.gaze().tri, new Int32Array(9).fill(-1));
  const tiny = mergeMeshes([floor(-0.2,0.2,-0.2,0.2),
    makeMesh({ verts: [-0.2,9,-0.2, 0.2,9,-0.2, 0.2,10,-0.2], tris: [0,1,2] })]);
  assert.equal(bakeNavGraph(tiny).count, 0);
  assert.deepEqual(createWalker(tiny).feet, Float64Array.of(0,0,0));
  assert.deepEqual(createWalker(tiny, { start: [0,10,0] }).feet, Float64Array.of(0,10,0));
});

test('60 米双层场景实测，计时含默认建树与建图', t => {
  const slab = box(0,3.3,-30, 30,3.5,30);
  const sidesAndBottom = makeMesh({ verts: slab.verts, tris: slab.tris.filter((_,i) => i < 6 || i >= 12) });
  const mesh = mergeMeshes([floor(-30,30,-30,30, () => 0,180,180),
    floor(0,30,-30,30, () => 3.5,96,180), sidesAndBottom, ...walls(30,6.5), ...stairs(-6,20,0.175,6),
    box(-8,0,-3.2, 2,6.5,-3), box(-8,0,3, 2,6.5,3.2)]);
  const begin = process.hrtime.bigint(), nav = bakeNavGraph(mesh), baked = process.hrtime.bigint();
  const result = simulateWalkGaze(mesh), simulated = process.hrtime.bigint();
  const bvh = buildBvh(mesh), reuseStart = process.hrtime.bigint();
  const reused = simulateWalkGaze(mesh, { bvh, nav }), reuseEnd = process.hrtime.bigint();
  const ms = (a,b) => Number(b-a)/1e6;
  sameBlock(nav, nodeIds(nav, (x,y) => x > 0 && Math.abs(y) < 1e-9),
    nodeIds(nav, (x,y) => x > 0 && Math.abs(y-3.5) < 1e-9));
  identical(result,reused);
  t.diagnostic(`面 ${nav.triCount}，节点 ${nav.count}，无向边 ${nav.adjTo.length/2}，姿态 ${result.poses}`);
  t.diagnostic(`烘图 ${ms(begin,baked)} ms，默认仿真 ${ms(baked,simulated)} ms，复用图和 BVH 仿真 ${ms(reuseStart,reuseEnd)} ms`);
});

function doorway(width, height = 3) {
  const parts = [floor(), box(-10,0,-0.1, -width/2,3,0.1), box(width/2,0,-0.1, 10,3,0.1)];
  if (height < 3) parts.push(box(-width/2,height,-0.1, width/2,3,0.1));
  return mergeMeshes(parts);
}

test('门洞净高不足时没有穿墙的边，净高两米时可通行', () => {
  const counts = [1.7,1,2].map(h => crossings(bakeNavGraph(doorway(1.2,h))).length);
  assert.ok(counts[0] === 0 && counts[1] === 0 && counts[2] > 0, '三档门洞跨墙边数 '+counts);
});

test('薄障碍挡住图边：矮墙、细横杆、悬梁', () => {
  const counts = [[0,0.7,0.05],[0,0.9,0.05],[1,1.05,0.05],[1,1.4,0.15]].map(([base,top,depth]) => {
    const nav = bakeNavGraph(mergeMeshes([floor(),box(-10,base,-depth/2, 10,top,depth/2)]));
    assert.ok(nodeIds(nav,(x,y,z) => z < -1).length && nodeIds(nav,(x,y,z) => z > 1).length);
    return crossings(nav).length;
  });
  assert.ok(counts.every(n => n === 0), '四类薄障碍跨墙边数 '+counts);
});

test('身体半径约束图上窄缝和交互行走', () => {
  const nav = bakeNavGraph(doorway(0.3));
  assert.ok(nodeIds(nav, (x,y,z) => z < -0.1).length > 0);
  assert.ok(nodeIds(nav, (x,y,z) => z > 0.1).length > 0);
  assert.equal(crossings(nav).length, 0);
  for (const width of [0.5,0.8]) {
    const walker = createWalker(doorway(width), { start: [0,0,2] });
    for (let i = 0; i < 240; i++) walker.step({ forward: 1 },1/60);
    if (width === 0.5) assert.ok(walker.feet[2] > 0.1);
    else assert.ok(walker.feet[2] < -0.1);
  }
});

test('两米高的普通门保留靠近门框的斜向图边', () => {
  const mesh = doorway(1.2,2), bvh = buildBvh(mesh);
  const clearances = [];
  for (const seed of [1,2,3,4,5]) {
    for (const [a,b] of crossings(bakeNavGraph(mesh,{ bvh, seed }))) {
      const x = a[0]-a[2]*(b[0]-a[0])/(b[2]-a[2]);
      clearances.push(0.6-Math.abs(x));
    }
  }
  assert.ok(clearances.some(d => d >= 0.16 && d < 0.32), '普通门缺少窄柱可通过的斜向边');
});

test('身体半径约束斜向贴墙十秒的每个子步', () => {
  const sin = Math.sin(Math.PI/6), cos = Math.cos(Math.PI/6), wall = box(-20,0,-0.1, 20,3,0.1);
  for (let i = 0; i < wall.verts.length; i += 3) {
    const x = wall.verts[i], z = wall.verts[i+2];
    wall.verts[i] = x*cos+z*sin;
    wall.verts[i+2] = -x*sin+z*cos;
  }
  const mesh = mergeMeshes([floor(),wall]), bvh = buildBvh(mesh);
  const distances = [0.2,0.5,1].map(yaw => {
    const w = createWalker(mesh, { bvh, start: [0,0,2], yaw });
    let nearest = Infinity;
    for (let i = 0; i < 1000; i++) {
      w.step({ forward: 1 },0.01);
      nearest = Math.min(nearest,w.feet[0]*sin+w.feet[2]*cos-0.1);
    }
    return nearest;
  });
  assert.ok(distances.every(d => d >= 0.32-1e-6 && d < 0.37), '斜墙三角度最小净距 '+distances);
});

test('楼外露天地面随楼房占地增大仍然可达，孤立屋顶剔除', () => {
  const samples = [24,30,36].map(side => {
    const h = side/2;
    const nav = bakeNavGraph(mergeMeshes([floor(-25,25,-25,25), ...walls(h,3.6).slice(0,3),
      box(-h,0,h-0.2, -1,3.6,h), box(1,0,h-0.2, h,3.6,h), box(-1,2.4,h-0.2, 1,3.6,h),
      floor(-h,h,-h,h, () => 3.6,1,1)]));
    const exterior = nodeIds(nav,(x,y,z) => Math.abs(y) < 1e-9 && (Math.abs(x) > h || Math.abs(z) > h));
    const interior = nodeIds(nav,(x,y,z) => Math.abs(y) < 1e-9 && Math.abs(x) < h-1 && Math.abs(z) < h-1);
    return { exterior: exterior.length, interior: interior.length, roofs: nodeIds(nav,(x,y) => y > 3).length };
  });
  assert.ok(samples.every(s => s.exterior && s.interior && !s.roofs), '三档楼宽的室外/室内/屋顶节点 '+samples.map(s => [s.exterior,s.interior,s.roofs].join('/')));
});

test('露天屋顶可沿室内楼梯到达，架空平台与无建筑地形保留', () => {
  const nav = bakeNavGraph(mergeMeshes([floor(), ...walls(10,3.6), ...stairs(-6,20,0.18,4),
    box(0,3.4,-10, 10,3.6,10), box(-10,3.4,-10, 0,3.6,-2), box(-10,3.4,2, 0,3.6,10)]));
  sameBlock(nav,nodeIds(nav,(x,y) => Math.abs(y) < 1e-9),nodeIds(nav,(x,y) => x > 0 && Math.abs(y-3.6) < 1e-9));
  // 两板之间容不下身体，唯一能站的面恰好是下方另有楼层的上板。
  const deck = bakeNavGraph(mergeMeshes([floor(),floor(-10,10,-10,10, () => 1,1,1)]));
  assert.ok(deck.count > 0 && nodeIds(deck,(x,y) => Math.abs(y-1) < 1e-9).length === deck.count);
  assert.equal(bakeNavGraph(floor(-10,10,-10,10,(x,z) => 0.03*x+0.04*z)).count,157);
});

test('六档间距五个种子均保留楼梯与相连的两层', () => {
  const mesh = mergeMeshes([floor(), ...stairs(-6,20,0.18,4), box(0,3.4,-10, 10,3.6,10)]), bvh = buildBvh(mesh);
  const broken = [];
  for (const spacing of [1.35,2,2.5,3,3.5,4]) {
    for (let seed = 1; seed <= 5; seed++) {
      const nav = bakeNavGraph(mesh,{ bvh, spacing, seed });
      const ground = nodeIds(nav,(x,y) => Math.abs(y) < 1e-9), upper = nodeIds(nav,(x,y) => Math.abs(y-3.6) < 1e-9);
      if (!ground.length || !upper.length || new Set(nav.component).size !== 1) broken.push([spacing,seed].join('/'));
    }
  }
  assert.equal(broken.length,0,'断开的间距/种子 '+broken.join(' '));
});

test('最小间距为半米，小于半米时报告范围错误', () => {
  const mesh = floor();
  const rejected = [0.05,0.49].map(spacing => {
    try { bakeNavGraph(mesh,{ spacing }); return false; }
    catch (err) { if (!(err instanceof RangeError)) throw err; return true; }
  });
  assert.ok(rejected.every(Boolean),'0.05、0.49 米是否抛出 RangeError：'+rejected);
  assert.ok(bakeNavGraph(mesh,{ spacing: 0.5 }).count > 0);
});
