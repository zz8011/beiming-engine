import test from 'node:test';
import assert from 'node:assert/strict';
import { mulberry } from '../../engine/core/math.js';
import { makeMesh, hashMesh, meshStats, meshBounds, buildBvh, countSelfIntersections } from '../../engine/form/bvh.js';
import {
  weld, repairNonManifold, pruneComponents, fixNormals, fillHoles,
  alignPrincipal, flattenBase, simplifyPlanar, topologyStats,
} from '../../engine/form/repair.js';

export const BEIMING_TEST_SERIAL = '两千零四十八边形的两条用例对墙钟耗时有五秒上界，与别的测试抢处理器时会误报';

const near = (a,b,tol = 1e-12) => assert.ok(Math.abs(a-b) <= tol, a + ' 与 ' + b + ' 的误差超过 ' + tol);
const point = (m,i) => [...m.verts.slice(3*i,3*i+3)];
const sub = (a,b) => a.map((x,i) => x-b[i]);
const cross = (a,b) => [a[1]*b[2]-a[2]*b[1], a[2]*b[0]-a[0]*b[2], a[0]*b[1]-a[1]*b[0]];
const dot = (a,b) => a[0]*b[0] + a[1]*b[1] + a[2]*b[2];
const coords = (m,fn) => makeMesh({ ...m, verts: Array.from({length:m.verts.length/3}, (_,i) => fn(point(m,i))).flat() });
const translate = (m,d) => coords(m,p => p.map((x,k) => x+d[k]));

function cube(n = 1, hard = false, diagonalMask = 0) {
  const verts = [], tris = [], ids = new Map();
  for (let axis = 0; axis < 3; axis++) for (let side = 0; side <= 1; side++) {
    if (hard) ids.clear();
    function vertex(u,v) {
      const p = [0,0,0];
      p[axis] = side; p[(axis+1)%3] = u/n; p[(axis+2)%3] = v/n;
      const key = p.join(',');
      if (!ids.has(key)) { ids.set(key,verts.length/3); verts.push(...p); }
      return ids.get(key);
    }
    for (let u = 0; u < n; u++) for (let v = 0; v < n; v++) {
      const a = vertex(u,v), b = vertex(u+1,v), c = vertex(u,v+1), d = vertex(u+1,v+1);
      const patch = diagonalMask & (1 << (2*axis+side)) ? [[a,b,c],[b,d,c]] : [[a,b,d],[a,d,c]];
      for (const f of patch) tris.push(...(side ? f : f.reverse()));
    }
  }
  return makeMesh({ verts, tris });
}

function join(meshes, parts) {
  const verts = [], tris = [], triPart = [];
  for (let i = 0; i < meshes.length; i++) {
    const m = meshes[i], base = verts.length/3;
    for (const x of m.verts) verts.push(x);
    for (const v of m.tris) tris.push(base+v);
    if (parts) for (let t = 0; t < m.tris.length; t += 3) triPart.push(parts[i]);
  }
  return makeMesh({ verts, tris, triPart: parts ? triPart : undefined });
}

function sphere(cols = 24, bands = 16) {
  const verts = [0,1,0], tris = [];
  for (let j = 1; j < bands; j++) for (let i = 0; i < cols; i++) {
    const a = Math.PI*j/bands, b = 2*Math.PI*i/cols;
    verts.push(Math.sin(a)*Math.cos(b), Math.cos(a), Math.sin(a)*Math.sin(b));
  }
  const bottom = verts.length/3;
  verts.push(0,-1,0);
  for (let i = 0; i < cols; i++) {
    const a = 1+i, b = 1+(i+1)%cols, last = (bands-2)*cols;
    tris.push(0,b,a, a+last,b+last,bottom);
    for (let j = 0; j < bands-2; j++) {
      const c = a+j*cols, d = b+j*cols;
      tris.push(c,d,c+cols, d,d+cols,c+cols);
    }
  }
  return makeMesh({ verts, tris });
}

function torus() {
  const verts = [], tris = [], rows = 16, cols = 8;
  for (let i = 0; i < rows; i++) for (let j = 0; j < cols; j++) {
    const u = i*2*Math.PI/rows, v = j*2*Math.PI/cols, r = 2+Math.cos(v)/2;
    verts.push(r*Math.cos(u),Math.sin(v)/2,r*Math.sin(u));
    const a = i*cols+j, b = i*cols+(j+1)%cols, c = (a+cols)%(rows*cols), d = (b+cols)%(rows*cols);
    tris.push(a,b,c, b,d,c);
  }
  return makeMesh({ verts, tris });
}

function grid(n) {
  const verts = [], tris = [];
  for (let y = 0; y <= n; y++) for (let x = 0; x <= n; x++) {
    const a = verts.length/3;
    verts.push(x,y,0);
    if (x < n && y < n) tris.push(a,a+1,a+n+2, a,a+n+2,a+n+1);
  }
  return makeMesh({ verts, tris });
}

function channels(m) {
  const ids = Array.from({ length: m.verts.length/3 }, (_,i) => i);
  return makeMesh({ ...m, uvs: ids.flatMap(i => [i,-i]), colors: ids.flatMap(i => [1,i,0]),
    triMat: Array.from({length:m.tris.length/3}, (_,i) => i+1),
    triPart: new Uint16Array(m.tris.length/3).fill(2), partNames: ['','','壳'] });
}

const openCube = () => { const m = cube(); return makeMesh({ ...m, tris: m.tris.slice(0,-6) }); };
const tri = (a,b,c) => makeMesh({ verts: [...a,...b,...c], tris: [0,1,2] });
const fragment = x => tri([x,0,0],[x+.01,0,0],[x,.01,0]);
const trim = (m,testFace) => makeMesh({ verts: m.verts, tris: m.tris.filter((_,i) => testFace(Math.floor(i/3))) });

test('焊点按原顶点号保留属性，在相邻格子中选最早的近点', () => {
  const hard = channels(cube(1,true)), r = weld(hard);
  assert.equal(r.merged,16);
  assert.equal(meshStats(r.mesh).nVerts,8);
  assert.equal(meshStats(r.mesh).watertight,true);
  for (let i = 0; i < 8; i++) {
    const src = Array.from({length:24}, (_,j) => j).find(j => point(hard,j).join() === point(r.mesh,i).join());
    assert.equal(r.mesh.uvs[2*i],src);
    assert.equal(r.mesh.colors[3*i+1],src);
  }
  const nearPts = makeMesh({ verts: [-.0001,0,0, .0001,0,0, 1,0,0, 0,1,0], tris: [0,2,3, 1,3,2] });
  assert.equal(weld(nearPts).merged,0);
  assert.equal(weld(nearPts,{eps:1e-3}).merged,1);
  const tie = makeMesh({ verts: [.9,0,0, -.9,0,0, 0,0,0, 0,5,0, 0,0,5], tris:[0,3,4,1,3,4,2,3,4] });
  assert.deepEqual(weld(tie,{eps:1}).mesh.tris,Uint32Array.of(0,2,3,1,2,3,0,2,3));
  const thin = channels(tri([0,0,0],[0,1e-9,0],[1,0,0]));
  const collapsed = weld(thin,{eps:0});
  assert.deepEqual([collapsed.merged,collapsed.removedDegenerate,collapsed.mesh.verts.length],[1,1,0]);
  assert.deepEqual(collapsed.mesh.triPart,new Uint16Array());
});

test('焊点默认隔离部件，共用的输入顶点也各自保留副本', () => {
  const m = join([0,1,2].map(x => translate(cube(1,true),[x,0,0])),[0,1,2]);
  const r = weld(m);
  assert.equal(r.mesh.verts.length/3,24);
  for (const p of [0,1,2]) assert.ok(meshStats(trim(r.mesh,i => r.mesh.triPart[i] === p)).watertight);
  assert.equal(weld(m,{preserveParts:false}).mesh.verts.length/3,16);
  const shared = weld(m,{preserveParts:false}).mesh;
  assert.equal(weld(shared).mesh.verts.length/3,24);
});

test('重复面先取最早者，超额边按面积与面号裁剪；轮数为零仍去重', () => {
  const m = channels(makeMesh({ verts:[0,0,0, 1,0,0, 0,1,0, 0,2,0, 0,0,2, 0,-2,0],
    tris:[0,1,2, 1,0,3, 0,1,4, 0,1,5, 2,1,0, 0,0,4] }));
  const r = repairNonManifold(m);
  assert.deepEqual([r.removedDuplicates,r.removedDegenerate,r.removedNonManifold,r.rounds],[1,1,2,1]);
  assert.deepEqual(r.mesh.triMat,Uint16Array.of(2,3));
  assert.equal(meshStats(r.mesh).nonManifoldEdges,0);
  const limited = repairNonManifold(m,{maxRounds:0});
  assert.equal(limited.rounds,0);
  assert.equal(meshStats(limited.mesh).nonManifoldEdges,1);
  const layered = makeMesh({...m,tris:[0,1,2,0,1,2],triPart:[1,2],triMat:[0,1]});
  assert.equal(repairNonManifold(layered).removedDuplicates,0);
});

test('闭扇捏合点按扇复制顶点属性，仅有开扇时保留原点', () => {
  const m = channels(weld(join([cube(),translate(cube(),[1,1,1])])).mesh);
  const r = repairNonManifold(m), s = meshStats(r.mesh);
  assert.equal(r.splitVertices,1);
  assert.equal(s.nVerts,16);
  assert.equal(s.components,2);
  assert.ok(s.watertight);
  assert.ok(meshStats(trim(r.mesh,i => i < 12)).watertight && meshStats(trim(r.mesh,i => i >= 12)).watertight);
  const shared = Array.from({length:15}, (_,i) => i).find(i => point(m,i).join() === '1,1,1');
  assert.equal(r.mesh.uvs[30],m.uvs[2*shared]);
  const disks = makeMesh({verts:[0,0,0, 1,0,0, 0,1,0, -1,0,0, 0,-1,0],tris:[0,1,2,0,3,4]});
  assert.equal(repairNonManifold(disks).splitVertices,0);
});

test('按各部件自己的最大面积裁剪碎块并压紧顶点与通道', () => {
  const s = sphere(), items = [s,fragment(3),fragment(4),fragment(5)];
  const r = pruneComponents(join(items));
  assert.deepEqual([r.removedComponents,r.removedTris],[3,3]);
  assert.equal(hashMesh(r.mesh),hashMesh(s));
  const small = coords(s,p => p.map(v => v*.02)), tiny = coords(fragment(3),p => p.map(v => v*.001));
  const two = pruneComponents(join([s,fragment(3),small,tiny],[0,0,1,1]));
  assert.deepEqual([two.removedComponents,two.removedTris],[2,2]);
  assert.equal(two.mesh.triPart.filter(p => p === 1).length,small.tris.length/3);
});

function reverseSome(m,choose) {
  const tris = m.tris.slice();
  for (let i = 0; i < tris.length; i += 3) if (choose(i/3)) [tris[i+1],tris[i+2]] = [tris[i+2],tris[i+1]];
  return makeMesh({...m,tris});
}

test('绕向传播跨越硬边，按有向体积纠正整体反面', () => {
  const rand = mulberry(19);
  for (const m of [sphere(),cube(1,true)]) {
    const mixed = reverseSome(m,() => rand() < .5), fixed = fixNormals(mixed);
    assert.ok(fixed.flippedTris > 0);
    assert.deepEqual(fixed.mesh.tris,m.tris);
    const stats = meshStats(weld(fixed.mesh).mesh);
    assert.equal(stats.windingConflicts,0);
    assert.ok(stats.volume > 0);
  }
  const reversed = fixNormals(reverseSome(cube(),() => true));
  assert.deepEqual([reversed.flippedTris,reversed.flippedComponents],[12,1]);
  near(meshStats(reversed.mesh).volume,1);
  const touching = join([cube(),translate(cube(),[1,1,0])]);
  const separate = fixNormals(reverseSome(touching,i => i >= 12));
  assert.deepEqual(separate.mesh.tris,touching.tris);
  assert.equal(separate.flippedComponents,1);
});

test('四边洞补面保体积和通道，首边决定材质，边数上限可跳过', () => {
  const m = channels(openCube()), result = fillHoles(m), s = meshStats(result.mesh);
  assert.deepEqual([result.filled,result.skipped,result.addedTris],[1,0,2]);
  assert.ok(s.watertight);
  near(s.volume,1);
  assert.equal(topologyStats(result.mesh).sl1k,0);
  assert.deepEqual([...result.mesh.triPart.slice(-2)],[2,2]);
  assert.deepEqual([...result.mesh.triMat.slice(-2)],[2,2]);
  const skipped = fillHoles(m,{maxEdges:3});
  assert.deepEqual([skipped.filled,skipped.skipped],[0,1]);
  assert.equal(hashMesh(skipped.mesh),hashMesh(m));
  const layers = makeMesh({verts:[0,0,0,1,0,0,0,1,0],tris:[0,1,2,2,1,0],triPart:[2,3]});
  const separate = fillHoles(layers);
  assert.equal(separate.filled,2);
  assert.deepEqual([...separate.mesh.triPart],[2,3,2,3]);
});

test('凹边界的耳切覆盖整块投影，开口壳保留首面选定的朝向', () => {
  const rim = [[0,0],[3,0],[3,1],[1,1],[1,3],[0,3]];
  const m = makeMesh({verts:[...rim.flatMap(([x,y]) => [x,y,0]), .4,.4,-2],
    tris:rim.flatMap((_,i) => [(i+1)%rim.length,i,rim.length])});
  const r = fillHoles(m);
  assert.equal(r.addedTris,4);
  assert.ok(meshStats(r.mesh).watertight);
  near(meshStats(r.mesh).volume,5*2/3);
  for (let h = m.tris.length; h < r.mesh.tris.length; h += 3) {
    const [a,b,c] = [...r.mesh.tris.slice(h,h+3)].map(i => point(m,i));
    assert.ok(cross(sub(b,a),sub(c,a))[2] > 0);
  }
  const reversed = reverseSome(m,() => true);
  const open = fixNormals(reversed);
  assert.equal(open.flippedComponents,0);
  assert.equal(hashMesh(open.mesh),hashMesh(reversed));
  const capped = fillHoles(open.mesh).mesh;
  near(meshStats(capped).volume,-5*2/3);
  near(meshStats(fixNormals(capped).mesh).volume,5*2/3);
});

test('共用一点的两个洞分别闭合；两条弦均已占用时回退到质心扇', () => {
  const open = openCube(), other = reverseSome(coords(open,([x,y,z]) => [-x,-y,2-z]),() => true);
  // 两个壳只在顶面角点相遇，用单个共享顶点号构造八字边界。
  const both = join([open,other]);
  const ids = Array.from({length:8}, (_,i) => i);
  const v = ids.find(i => point(open,i).join() === '0,0,1');
  const b = makeMesh({...both,tris:both.tris.map(id => id === 8+v ? v : id)});
  assert.equal(topologyStats(b).boundaryLoops,2);
  const r = fillHoles(b);
  assert.equal(r.filled,2);
  assert.ok(meshStats(r.mesh).watertight);
  assert.equal(meshStats(r.mesh).nonManifoldEdges,0);

  const rim = [0,0,0, 1,0,0, 1,1,0, 0,1,0];
  const shell = channels(makeMesh({ verts:[...rim, .5,.5,1, 0,0,2, 0,0,-2],
    tris:[0,1,4, 1,2,4, 2,3,4, 3,0,4, 0,2,5, 1,3,6] }));
  const capped = fillHoles(shell);
  assert.equal(capped.mesh.verts.length/3,8);
  assert.deepEqual(point(capped.mesh,7),[.5,.5,0]);
  assert.deepEqual([...capped.mesh.uvs.slice(-2)],[0,0]);
  assert.deepEqual([...capped.mesh.colors.slice(-3)],[0,0,0]);
  assert.ok(meshStats(capped.mesh).watertight);
});

function rotate(p) {
  let [x,y,z] = p;
  const c = Math.cos, s = Math.sin;
  [y,z] = [y*c(.3)-z*s(.3),y*s(.3)+z*c(.3)];
  [z,x] = [z*c(.5)-x*s(.5),z*s(.5)+x*c(.5)];
  return [x*c(.7)-y*s(.7),x*s(.7)+y*c(.7),z];
}

test('转正长方体的面回到坐标轴，旋转矩阵逐点吻合且保持手性', () => {
  const m = coords(cube(),([x,y,z]) => rotate([4*x,2*y,z]));
  for (const up of ['y','z']) {
    const { mesh, method, rotation } = alignPrincipal(m,{up});
    assert.equal(method,'planes');
    assert.ok(rotation instanceof Float64Array);
    const rows = [0,1,2].map(k => rotation.slice(3*k,3*k+3));
    near(dot(rows[0],cross(rows[1],rows[2])),1);
    for (let i = 0; i < 8; i++) assert.deepEqual(point(mesh,i),rows.map(r => dot(r,point(m,i))));
    for (let t = 0; t < 12; t++) {
      const [a,b,c] = [...mesh.tris.slice(3*t,3*t+3)].map(i => point(mesh,i));
      const n = cross(sub(b,a),sub(c,a)).map(Math.abs).sort((a,b) => a-b);
      assert.ok(n[1]/n[2] <= 1e-9);
    }
    near(meshBounds(mesh).size[up === 'y' ? 1 : 2],1);
  }
});

test('椭球回退到面积加权主轴，最短主轴朝上', () => {
  const m = coords(sphere(48,32),([x,y,z]) => rotate([1.3*x,.8*y,z]));
  const { method,rotation } = alignPrincipal(m);
  assert.equal(method,'pca');
  near(Math.abs(dot(rotation.slice(3,6),rotate([0,1,0]))),1);
});

test('转正后面积重心更靠近底部，横轴最大分量为正', () => {
  const pyramid = makeMesh({verts:[-3,-3,0, 3,-3,0, 3,3,0, -3,3,0, 0,0,2],
    tris:[0,2,1, 0,3,2, 0,1,4, 1,2,4, 2,3,4, 3,0,4]});
  const { mesh,rotation } = alignPrincipal(coords(pyramid,p => rotate([p[0],p[1],-p[2]])));
  const [x,y,z] = rotation;
  assert.ok([x,y,z].find(v => Math.abs(v) === Math.max(Math.abs(x),Math.abs(y),Math.abs(z))) > 0);
  const bounds = meshBounds(mesh);
  near(point(mesh,4)[1],bounds.max[1]);
  near(bounds.size[1],2);
});

test('压平平移后的整个底面，删除因压平而塌陷的面', () => {
  const m = coords(cube(),([x,y,z]) => [x,y+3+(y === 0 ? x*1e-5 : 0),z]), r = flattenBase(m);
  assert.equal(r.snapped,4);
  assert.equal(r.offset,-3);
  assert.equal(meshBounds(r.mesh).min[1],0);
  assert.equal(r.mesh.verts.filter((x,k) => k%3 === 1 && x === 0).length,4);
  assert.equal(flattenBase(r.mesh).snapped,0);
  const collapsed = flattenBase(channels(tri([0,0,0],[0,1e-5,0],[1,0,0])),{tol:.01});
  assert.equal(collapsed.removedDegenerate,1);
  assert.equal(collapsed.mesh.triMat.length,0);
});

test('八乘八细分盒子只剩八个角点，细分球保留原状', () => {
  const m = cube(8), r = simplifyPlanar(m), s = meshStats(r.mesh);
  assert.equal(r.removedVerts,m.verts.length/3-8);
  assert.deepEqual([s.nVerts,s.nTris],[8,12]);
  near(s.volume,meshStats(m).volume);
  assert.ok(s.watertight);
  const ball = sphere();
  assert.equal(simplifyPlanar(ball).removedVerts,0);
  assert.equal(hashMesh(simplifyPlanar(ball).mesh),hashMesh(ball));
});

test('同材质扇可重铺，材质分界与同位置不同贴图坐标均保留', () => {
  const m = grid(2);
  assert.equal(simplifyPlanar(m).removedVerts,1);
  const marked = channels(m);
  assert.equal(simplifyPlanar(marked).removedVerts,0);
  const extra = tri([1,1,0],[1,1,1],[1,2,1]), seam = channels(join([m,extra]));
  seam.triMat.fill(0);
  const r = simplifyPlanar(seam);
  assert.equal(r.removedVerts,0);
  assert.equal(hashMesh(r.mesh),hashMesh(seam));
});

test('拓扑指标对照网格、立方体、圆环及带退化面的三角孔', () => {
  const flat = topologyStats(grid(4));
  assert.equal(flat.valIrr,0);
  assert.equal(flat.boundaryLoops,1);
  near(flat.minAngleDeg,45);
  near(flat.maxAspect,2);
  const block = topologyStats(cube(1,false,6));
  // 逐角数三条棱和面的对角线，四个点度数为四，另四个点度数为五。
  assert.equal(block.valIrr,.5);
  const t = torus(), hole = trim(t,i => i !== 0);
  assert.equal(topologyStats(t).boundaryLoops,0);
  const h = topologyStats(hole);
  assert.equal(h.boundaryLoops,1);
  near(h.sl1k,1000/(hole.tris.length/3));
  const raw = makeMesh({...hole,tris:[...hole.tris,2,2,1]});
  near(topologyStats(raw).zfPct,100/(raw.tris.length/3));
  const line = topologyStats(tri([0,0,0],[1,0,0],[2,0,0]));
  assert.deepEqual([line.boundaryLoops,line.zfPct,line.minAngleDeg,line.maxAspect],[1,100,0,0]);
});

const repairs = [weld,repairNonManifold,pruneComponents,fixNormals,fillHoles,alignPrincipal,flattenBase,simplifyPlanar];

test('全部入口可重复、保留入参，空网格可测量，退化面与逐面通道同步过滤', () => {
  const empty = makeMesh({verts:[],tris:[]}), shell = torus();
  const raw = channels(makeMesh({verts:[...shell.verts, 4,0,0, 5,0,0, 6,0,0],
    tris:[...shell.tris,0,0,1,shell.verts.length/3,shell.verts.length/3+1,shell.verts.length/3+2]}));
  for (const mesh of [empty,raw]) {
    const before = hashMesh(mesh);
    for (const fn of repairs) {
      const a = fn(mesh), b = fn(mesh);
      assert.notEqual(a.mesh,mesh);
      for (const key of ['verts','tris','uvs','colors','triMat','triPart']) if (mesh[key]) {
        assert.notEqual(a.mesh[key].buffer,mesh[key].buffer,fn.name+' '+key);
        assert.notEqual(a.mesh[key].buffer,b.mesh[key].buffer,fn.name+' '+key);
      }
      if (mesh.partNames) assert.notEqual(a.mesh.partNames,mesh.partNames,fn.name);
      assert.equal(hashMesh(mesh),before,fn.name);
      assert.equal(hashMesh(a.mesh),hashMesh(b.mesh),fn.name);
      assert.equal(a.removedDegenerate,mesh === raw ? 2 : 0,fn.name);
      if (mesh === raw) {
        assert.equal(a.mesh.triMat.length,shell.tris.length/3);
        assert.deepEqual(a.mesh.partNames,raw.partNames);
      }
    }
    assert.deepEqual(topologyStats(mesh),topologyStats(mesh));
    assert.equal(hashMesh(mesh),before);
  }
  assert.deepEqual(topologyStats(empty),{valIrr:0,sl1k:0,zfPct:0,minAngleDeg:0,maxAspect:0,boundaryLoops:0});
});

function pipeline(m) {
  for (const fn of [weld,repairNonManifold,pruneComponents,fixNormals,fillHoles]) m = fn(m).mesh;
  return m;
}

test('综合修复重复顶点、超额边、碎片、乱朝向与开口，结果水密、正体积、无自交', () => {
  const hard = cube(1,true), open = trim(hard,i => i < 10);
  const [a,b] = [...open.tris.slice(0,2)].map(v => point(open,v));
  // 开口壳的传播保留首面绕向；翻乱后续面，以便补洞后独立核对体积的正负。
  const dirty = reverseSome(join([open,tri(a,b,[.01,.02,.03]),fragment(5)]),i => i%3 === 1);
  const w = weld(dirty), repaired = repairNonManifold(w.mesh), pruned = pruneComponents(repaired.mesh);
  assert.ok(w.merged > 0);
  assert.equal(repaired.removedNonManifold,1);
  assert.equal(pruned.removedComponents,1);
  assert.equal(topologyStats(pruned.mesh).boundaryLoops,1);
  const m = pipeline(dirty), s = meshStats(m);
  assert.ok(s.watertight);
  near(s.volume,1);
  assert.equal(countSelfIntersections(buildBvh(m)).total,0);
});

test('十万三角形细分球经过五步综合流程', t => {
  const m = sphere(250,201);
  assert.equal(m.tris.length/3,100000);
  const start = process.hrtime.bigint(), repaired = pipeline(m);
  t.diagnostic('100000 tris / 5 steps: ' + (Number(process.hrtime.bigint()-start)/1e6).toFixed(2) + ' ms');
  assert.equal(hashMesh(repaired),hashMesh(m));
});

const area2 = (m,t) => { const [a,b,c] = [...m.tris.slice(3*t,3*t+3)].map(i => point(m,i)); return cross(sub(b,a),sub(c,a)); };
const longest2 = (m,t) => { const p = [...m.tris.slice(3*t,3*t+3)].map(i => point(m,i)); return Math.max(...p.map((a,i) => dot(sub(p[(i+1)%3],a),sub(p[(i+1)%3],a)))); };
const signedVolume = m => {
  let v = 0;
  for (let t = 0; t < m.tris.length/3; t++) { const [a,b,c] = [...m.tris.slice(3*t,3*t+3)].map(i => point(m,i)); v += dot(a,cross(b,c)); }
  return v/6;
};

test('部件隔离时只剩一个部件，焊点也不借用别的部件的顶点颜色和贴图坐标', () => {
  const m = makeMesh({ verts:[0,0,0, 0,0,1, 0,0,0, 1,0,0, 0,1,0], tris:[0,0,1, 2,3,4], triPart:[0,1],
    colors:[1,0,0, 0,0,1, 0,1,0, 0,1,0, 0,1,0], uvs:[0,10, 1,11, 2,12, 3,13, 4,14] });
  const r = weld(m,{preserveParts:true});
  assert.equal(r.mesh.tris.length,3);
  for (const i of r.mesh.tris) {
    const src = [2,3,4].find(j => point(m,j).join() === point(r.mesh,i).join());
    assert.deepEqual([...r.mesh.colors.slice(3*i,3*i+3)],[0,1,0]);
    assert.deepEqual([...r.mesh.uvs.slice(2*i,2*i+2)],[src,10+src]);
  }
});

test('质心扇会产生零面积面时不补这个洞，原网格保持原样', () => {
  const m = makeMesh({ verts:[0,0,0, 3,0,0, 1,1,0, 0,3,0, 1,.3,-1, .3,1,-1],
    tris:[1,0,4, 2,1,4, 0,2,4, 2,0,5, 3,2,5, 0,3,5] });
  const r = fillHoles(m);
  assert.deepEqual([r.filled,r.skipped,r.addedTris],[0,1,0]);
  assert.equal(r.mesh.tris.length,m.tris.length);
  assert.equal(r.mesh.verts.length,m.verts.length);
  for (let t = 0; t < r.mesh.tris.length/3; t++) assert.ok(Math.hypot(...area2(r.mesh,t)) > 1e-12*longest2(r.mesh,t));
  // 两条对角线都被占用、耳切走不通，但质心扇合法：仍然补上。
  const rim = [0,0,0, 1,0,0, 1,1,0, 0,1,0];
  const shell = makeMesh({ verts:[...rim, .5,.5,1, 0,0,2, 0,0,-2], tris:[0,1,4, 1,2,4, 2,3,4, 3,0,4, 0,2,5, 1,3,6] });
  const capped = fillHoles(shell);
  // 另两个单面各自是三边洞，各补一个反面。
  assert.deepEqual([capped.filled,capped.skipped,capped.addedTris],[3,0,6]);
  assert.equal(capped.mesh.verts.length/3,8);
  assert.ok(meshStats(capped.mesh).watertight);
});

test('坐标里的负零与正零是同一个位置，内翻闭壳照样翻正且负零原样输出', () => {
  const m = makeMesh({ verts:[0,0,0, 1,0,0, 0,1,0, 0,0,1, -0,0,0], tris:[4,1,2, 0,3,1, 0,2,3, 1,3,2] });
  near(signedVolume(m),-1/6);
  const r = fixNormals(m);
  assert.equal(r.flippedTris,4);
  near(signedVolume(r.mesh),1/6);
  assert.ok(Object.is(r.mesh.verts[12],-0));
});

test('共面扇中心的颜色或贴图坐标不能由三角插值得到时不移除该点', () => {
  const corners = [-1,-1,0, 1,-1,0, 1,1,0, -1,1,0];
  const fan = extra => makeMesh({ verts:[...corners, 0,0,0], tris:[4,0,1, 4,1,2, 4,2,3, 4,3,0], ...extra });
  const black = fan({ colors:[0,0,0, 0,0,0, 0,0,0, 0,0,0, 1,0,0] }), r = simplifyPlanar(black);
  assert.equal(r.removedVerts,0);
  assert.deepEqual([...r.mesh.colors.slice(12,15)],[1,0,0]);
  const linear = fan({ colors:[0,0,0, 1,0,0, 1,1,0, 0,1,0, .5,.5,0], uvs:[0,0, 1,0, 1,1, 0,1, .5,.5] });
  assert.equal(simplifyPlanar(linear).removedVerts,1);
  const shifted = fan({ uvs:[0,0, 1,0, 1,1, 0,1, .6,.5] });
  assert.equal(simplifyPlanar(shifted).removedVerts,0);
});

function fan2048(z) {
  const n = 2048, verts = [], tris = [];
  for (let i = 0; i < n; i++) verts.push(Math.cos(2*Math.PI*i/n),Math.sin(2*Math.PI*i/n),0);
  verts.push(0,0,z);
  for (let i = 0; i < n; i++) tris.push(n,i,(i+1)%n);
  return makeMesh({ verts, tris });
}

test('两千零四十八边形的共面扇在五秒内重铺', { timeout: 30000 }, t => {
  const m = fan2048(0), start = process.hrtime.bigint(), r = simplifyPlanar(m);
  const ms = Number(process.hrtime.bigint()-start)/1e6;
  t.diagnostic('simplifyPlanar 2048 fan: ' + ms.toFixed(2) + ' ms');
  assert.ok(ms < 5000);
  assert.equal(r.removedVerts,1);
  assert.equal(r.mesh.verts.length/3,2048);
  near(meshStats(r.mesh).area,meshStats(m).area,1e-9);
  for (let f = 0; f < r.mesh.tris.length/3; f++) assert.ok(area2(r.mesh,f)[2] > 0);
});

test('两千零四十八边的开口锥在五秒内补上底', { timeout: 30000 }, t => {
  const m = fan2048(1), start = process.hrtime.bigint(), r = fillHoles(m,{maxEdges:2048});
  const ms = Number(process.hrtime.bigint()-start)/1e6;
  t.diagnostic('fillHoles 2048 cone: ' + ms.toFixed(2) + ' ms');
  assert.ok(ms < 5000);
  assert.equal(r.filled,1);
  assert.equal(meshStats(r.mesh).boundaryEdges,0);
});

test('两百个随机简单多边形洞都补得上，结果固定不变', () => {
  const rand = mulberry(517), verts = [], tris = [], cuts = [-6,-2,-.7,0,.7,2,6];
  let expectedTris = 0;
  for (let k = 0; k < 200; k++) {
    const n = 6+Math.floor(rand()*15), kind = k%3;
    // 单位圆上的点用有理参数式，只有加减乘除；参数递增即角度递增。六段各取一点，
    // 相邻两点（含首尾）对原点的张角都小于半圈，乘任意正半径仍是对原点星形的简单多边形。
    let ts;
    do {
      ts = cuts.slice(1).map((hi,i) => cuts[i]+(hi-cuts[i])*rand());
      for (let i = 6; i < n; i++) ts.push(12*rand()-6);
      ts.sort((a,b) => a-b);
    } while (ts.some((t,i) => i && t-ts[i-1] < 1e-3));
    // 凸的取单位圆，凹的取随机半径；带共线点的在部分边上插中点。
    let rim = ts.map(t => { const r = kind === 1 ? .3+.7*rand() : 1, d = 1+t*t; return [r*(1-t*t)/d,r*2*t/d]; });
    if (kind === 2) rim = rim.flatMap((p,i) => { const q = rim[(i+1)%rim.length]; return rand() < .5 ? [p,[(p[0]+q[0])/2,(p[1]+q[1])/2]] : [p]; });
    const base = verts.length/3, apex = base+rim.length;
    for (const [x,y] of rim) verts.push(3*k+x,y,0);
    verts.push(3*k,0,-1);
    for (let i = 0; i < rim.length; i++) tris.push(base+(i+1)%rim.length,base+i,apex);
    expectedTris += rim.length-2;
  }
  const m = makeMesh({ verts, tris }), r = fillHoles(m);
  assert.deepEqual([r.filled,r.skipped],[200,0]);
  assert.equal(meshStats(r.mesh).boundaryEdges,0);
  for (let t = 0; t < r.mesh.tris.length/3; t++) assert.ok(Math.hypot(...area2(r.mesh,t)) > 1e-12*longest2(r.mesh,t));
  assert.ok(r.addedTris >= expectedTris);
  // 这个值防结果漂移；造法只用加减乘除，各平台输入逐位相同。
  assert.equal(hashMesh(r.mesh),'a635b0c9d7934b16');
});

test('默认焊点按输入的部件号隔离，只有退化面的部件不会吞掉另一个部件的有效面', () => {
  const m = makeMesh({ verts:[0,0,0, 0,0,1, -.000075,0,0, .000075,0,0, 0,1,0], tris:[0,0,1, 2,3,4], triPart:[0,1] });
  const r = weld(m), explicit = weld(m,{preserveParts:true});
  assert.equal(r.mesh.tris.length/3,1);
  near(Math.hypot(...area2(r.mesh,0)),Math.hypot(...area2(m,1)));
  assert.deepEqual(r,explicit);
});

test('耳切补片因投影舍入出零面积面时改走质心扇或不补，输出没有零面积面', () => {
  const m = makeMesh({ verts:[0,0,0, 1,3,2, 2,6,4, -1,3,-3, 3,-3,-2, 0,4,-3],
    tris:[0,3,4, 1,0,4, 2,1,4, 3,2,4, 1,3,5] });
  const r = fillHoles(m);
  assert.equal(r.filled+r.skipped,2);
  assert.equal(r.addedTris,(r.mesh.tris.length-m.tris.length)/3);
  for (let t = 0; t < r.mesh.tris.length/3; t++) assert.ok(Math.hypot(...area2(r.mesh,t)) > 1e-12*longest2(r.mesh,t));
});

test('共面扇重铺后扇面内部任何一处的颜色或贴图坐标会变时不移除扇心', () => {
  const fan = extra => makeMesh({ verts:[0,0,0, 2,0,0, 2,2,0, 0,2,0, .5,.5,0], tris:[4,0,1, 4,1,2, 4,2,3, 4,3,0], ...extra });
  const corner = fan({ colors:[0,0,0, 0,0,0, 1,0,0, 0,0,0, 0,0,0], uvs:[0,0, 0,0, 1,0, 0,0, 0,0] });
  assert.equal(simplifyPlanar(corner).removedVerts,0);
  const linear = fan({ colors:[0,0,0, 2,0,0, 2,0,0, 0,0,0, .5,0,0], uvs:[0,0, 2,0, 2,0, 0,0, .5,0] });
  assert.equal(simplifyPlanar(linear).removedVerts,1);
});

test('坐标极小时共面扇的插值权重算不出来，保留扇心且不抛错', () => {
  const m = makeMesh({ verts:[0,0,0, 2,0,0, 2,2,0, 0,2,0, .5,.5,0].map(x => x*1e-90),
    tris:[4,0,1, 4,1,2, 4,2,3, 4,3,0], colors:[0,0,0, 2,0,0, 2,0,0, 0,0,0, .5,0,0] });
  const r = simplifyPlanar(m);
  assert.equal(r.removedVerts,0);
  assert.equal(hashMesh(r.mesh),hashMesh(m));
});

test('坐标极大时耳切的质量分溢出，不补出伸出洞口的面', () => {
  const rim = [[2,2.5],[0,4],[0,0],[4,0],[4,4]];
  const m = makeMesh({ verts:[...rim.flatMap(([x,y]) => [x,y,0]), 2,2.1,-1].map(x => x*3e153),
    tris:rim.flatMap((_,i) => [(i+1)%rim.length,i,rim.length]) });
  const r = fillHoles(m);
  assert.deepEqual([r.filled,r.skipped],[0,1]);
  assert.equal(r.mesh.tris.length,m.tris.length);
});
