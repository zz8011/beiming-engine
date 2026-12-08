import test from 'node:test';
import assert from 'node:assert/strict';
import { mulberry } from '../../engine/core/math.js';
import { hashMesh, makeMesh } from '../../engine/form/bvh.js';
import { segmentCharts, unwrapCharts, packCharts, buildAtlas, atlasMetrics } from '../../engine/form/uv.js';

export const BEIMING_TEST_SERIAL = '大地形分片有三秒耗时上限';

test('面积递增的折带只与当前参考法线比角度', () => {
  const verts = [0,0,0,1,0,0], tris = [];
  let y = 0, z = 0;
  for (let i = 0; i < 7; i++) {
    const angle = i*Math.PI/30, a = 2*i;
    y += 2**i*Math.sin(angle); z += 2**i*Math.cos(angle);
    verts.push(0,y,z,1,y,z); tris.push(a,a+1,a+2,a+1,a+3,a+2);
  }
  const { charts } = segmentCharts(makeMesh({ verts,tris }),{ minTris: 1 });
  assert.equal(charts,1,'参考法线漂移被截成 '+charts+' 片');
});

test('283×283 格微起伏地形三秒内生成一片', { timeout: 60000 }, t => {
  const n = 283, stride = n+1, verts = new Float64Array(3*stride**2), tris = new Uint32Array(6*n*n);
  for (let z = 0; z <= n; z++) for (let x = 0; x <= n; x++) {
    const a = z*stride+x;
    verts.set([x,0.002*Math.sin(x)*Math.cos(z),z],3*a);
    if (x < n && z < n) tris.set([a,a+stride,a+1, a+1,a+stride,a+stride+1],6*(z*n+x));
  }
  const m = makeMesh({ verts,tris }), start = process.hrtime.bigint();
  const { charts } = segmentCharts(m), ms = Number(process.hrtime.bigint()-start)/1e6;
  t.diagnostic(`地形 ${tris.length/3} 面，${charts} 片，${ms.toFixed(2)} ms`);
  assert.equal(charts,1); assert.ok(ms < 3000,`地形分片 ${ms.toFixed(2)} ms ≥ 3000 ms`);
});

const square = () => makeMesh({ verts: [0,0,0, 1,0,0, 1,1,0, 0,1,0], tris: [0,1,2, 0,2,3] });

function prism(outline, capTris, height) {
  const n = outline.length, verts = [0,height].flatMap(z => outline.flatMap(([x,y]) => [x,y,z]));
  const tris = [];
  for (const [a,b,c] of capTris) tris.push(a,c,b, a+n,b+n,c+n);
  for (let a = 0; a < n; a++) {
    const b = (a+1)%n;
    tris.push(a,b,b+n, a,b+n,a+n);
  }
  return makeMesh({ verts, tris });
}

const cube = () => prism([[0,0],[1,0],[1,1],[0,1]], [[0,1,2],[0,2,3]], 1);
const elbow = () => prism([[0,0],[2,0],[2,1],[1,1],[1,2],[0,2]],
  [[0,1,3],[1,2,3],[0,3,5],[3,4,5]], 1);

function sphere(level) {
  // 两个极点、两圈错开半格的五边形构成正二十面体，细分中点在公共边上只生成一次。
  const verts = [[0,1,0],[0,-1,0]], top = [], bottom = [];
  for (let i = 0; i < 5; i++) {
    const a = i*2*Math.PI/5, b = a+Math.PI/5, r = 2/Math.sqrt(5);
    top.push(verts.push([r*Math.cos(a),1/Math.sqrt(5),r*Math.sin(a)])-1);
    bottom.push(verts.push([r*Math.cos(b),-1/Math.sqrt(5),r*Math.sin(b)])-1);
  }
  let faces = [];
  for (let i = 0; i < 5; i++) {
    const j = (i+1)%5;
    faces.push([0,top[j],top[i]], [top[i],top[j],bottom[i]],
      [top[j],bottom[j],bottom[i]], [1,bottom[i],bottom[j]]);
  }
  return subdivideSphere(verts,faces,level);
}

function standardSphere() {
  const phi = (1+Math.sqrt(5))/2, verts = [], faces = [];
  for (const a of [-1,1]) for (const b of [-phi,phi]) verts.push([0,a,b],[a,b,0],[b,0,a]);
  for (let i = 0; i < 12; i++) for (let j = i+1; j < 12; j++) for (let k = j+1; k < 12; k++) {
    const a = verts[i], b = verts[j], c = verts[k];
    if ([distance(a,b),distance(b,c),distance(c,a)].some(l => Math.abs(l-2)>1e-12)) continue;
    const [x,y,z] = diff(b,a), [u,v,w] = diff(c,a);
    const outward = (y*w-z*v)*a[0]+(z*u-x*w)*a[1]+(x*v-y*u)*a[2] > 0;
    faces.push(outward ? [i,j,k] : [i,k,j]);
  }
  assert.equal(faces.length,20);
  return subdivideSphere(verts.map(p => p.map(v => v/Math.hypot(...p))),faces,3);
}

function subdivideSphere(verts,faces,level) {
  for (let k = 0; k < level; k++) {
    const edges = new Map(), n = verts.length;
    function middle(a,b) {
      const key = Math.min(a,b)*n + Math.max(a,b);
      if (!edges.has(key)) {
        const p = verts[a].map((x,i) => x+verts[b][i]), length = Math.hypot(...p);
        edges.set(key, verts.push(p.map(x => x/length))-1);
      }
      return edges.get(key);
    }
    faces = faces.flatMap(([a,b,c]) => {
      const x = middle(a,b), y = middle(b,c), z = middle(c,a);
      return [[a,x,z],[x,b,y],[z,y,c],[x,y,z]];
    });
  }
  return makeMesh({ verts: verts.flat(), tris: faces.flat() });
}

function torus(rows = 48, cols = 24) {
  const verts = [], tris = [];
  for (let i = 0; i < rows; i++) for (let j = 0; j < cols; j++) {
    const u = 2*Math.PI*i/rows, v = 2*Math.PI*j/cols, r = 2 + 0.5*Math.cos(v);
    verts.push(r*Math.cos(u), 0.5*Math.sin(v), r*Math.sin(u));
    const a = i*cols+j, b = i*cols+(j+1)%cols;
    const c = (i+1)%rows*cols+j, d = (i+1)%rows*cols+(j+1)%cols;
    tris.push(a,b,c, b,d,c);
  }
  return makeMesh({ verts, tris });
}

function cylinder(n = 32) {
  const verts = [], tris = [];
  for (let i = 0; i < n; i++) {
    const u = 2*Math.PI*i/n, a = 2*i, b = 2*((i+1)%n);
    for (const y of [0,1]) verts.push(Math.cos(u), y, Math.sin(u));
    tris.push(a,a+1,b, b,a+1,b+1);
  }
  return makeMesh({ verts, tris });
}

function manyQuads(count) {
  const verts = [], tris = [];
  for (let i = 0; i < count; i++) {
    const w = 1+(i%7)/4, h = 1+(i%5)/4, x = 4*i;
    verts.push(x,0,0, x+w,0,0, x+w,h,0, x,h,0);
    tris.push(4*i,4*i+1,4*i+2, 4*i,4*i+2,4*i+3);
  }
  return makeMesh({ verts,tris });
}

const xyz = (m,v) => Array.from(m.verts.subarray(3*v,3*v+3));
const uv = (m,v) => Array.from(m.uvs.subarray(2*v,2*v+2));
const diff = (a,b) => a.map((x,i) => x-b[i]);
const distance = (a,b) => Math.hypot(...diff(a,b));
const close = (a,b,eps) => assert.ok(Math.abs(a-b) <= eps, `${a} 与 ${b} 相差超过 ${eps}`);

function faceNormal(mesh,t) {
  const [a,b,c] = Array.from(mesh.tris.subarray(3*t,3*t+3), v => xyz(mesh,v));
  const [x,y,z] = diff(b,a), [u,v,w] = diff(c,a);
  return [y*w-z*v,z*u-x*w,x*v-y*u];
}

function checkEdges(before,after,tolerance,relative = false) {
  assert.equal(after.tris.length,before.tris.length);
  for (let t = 0; t < before.tris.length; t += 3) for (let j = 0; j < 3; j++) {
    const a = t+j, b = t+(j+1)%3, length = distance(xyz(before,before.tris[a]),xyz(before,before.tris[b]));
    close(distance(uv(after,after.tris[a]),uv(after,after.tris[b])),length,relative ? length*tolerance : tolerance);
  }
}

test('立方体六片，材质与部件分别阻断生长和吸收，编号跟随最小面号', () => {
  const m = cube(), result = segmentCharts(m);
  assert.equal(result.charts,6);
  assert.deepEqual(segmentCharts(m),result);
  assert.deepEqual([...new Set(result.triChart)],[0,1,2,3,4,5]);
  for (const field of ['triMat','triPart']) {
    const duo = makeMesh({ ...square(), [field]: [0,1] });
    assert.deepEqual([...segmentCharts(duo).triChart],[0,1]);
    const coloredBox = makeMesh({ ...m, [field]: m.tris.filter((_,i) => i%3 === 0).map((_,t) => Number(t === 0)) });
    assert.equal(segmentCharts(coloredBox).charts,7);
  }
});

test('分片不跨非流形边和朝向冲突边，小折角片按三倍角限制吸收', () => {
  const verts = [0,0,0, 1,0,0, 0,1,0, 0,-1,0, 0,-2,0];
  const groups = tris => segmentCharts(makeMesh({ verts,tris }),{ maxAngleDeg: 180 }).charts;
  assert.equal(groups([0,1,2, 0,1,3]),2);
  assert.equal(groups([0,1,2, 1,0,3, 1,0,4]),3);
  const fold = makeMesh({ verts: [0,0,0, 1,0,0, 0,1,0, 0,-1,0.5], tris: [0,1,2, 1,0,3] });
  assert.equal(segmentCharts(fold,{ minTris: 1 }).charts,2);
  assert.equal(segmentCharts(fold).charts,1);
});

test('细分球生长后参考法线漂移在两倍角内', () => {
  const m = sphere(3), angle = 16*Math.PI/180;
  // 关闭吸收以独立测生长角。球冠面积占比 (1-cos θ)/2 给出片数下限；
  // 离散边界与剩余小片预留四倍余量，每个面还代表半条网格边宽的法线范围。
  const { charts, triChart } = segmentCharts(m,{ minTris: 1 });
  assert.ok(charts >= 2/(1-Math.cos(angle+Math.PI/40)) && charts <= 4*2/(1-Math.cos(angle)), String(charts));
  const sums = Array.from({ length: charts }, () => [0,0,0]);
  const normals = Array.from(triChart, (c,t) => {
    const n = faceNormal(m,t);
    n.forEach((x,i) => { sums[c][i] += x; });
    return n;
  });
  for (const [i,n] of normals.entries()) {
    const s = sums[triChart[i]], cosine = n.reduce((v,x,k) => v+x*s[k],0)/(Math.hypot(...n)*Math.hypot(...s));
    assert.ok(cosine >= Math.cos(2*angle)-1e-12);
  }
});

test('展开仅拆片界，维持面序、顶点颜色、材质、部件及名称', () => {
  const box = cube(), n = box.tris.length/3;
  const mesh = makeMesh({ ...box, colors: box.verts.map((_,i) => i/32),
    triMat: Array.from({ length: n },(_,i) => i < 4 ? 1 : 2),
    triPart: Array.from({ length: n },(_,i) => Number(i < 4)), partNames: ['壁','盖'] });
  const { triChart } = segmentCharts(mesh), flat = unwrapCharts(mesh,triChart);
  assert.equal(flat.mesh.verts.length/3,24);
  assert.deepEqual(flat.chartArea3d,new Float64Array(6).fill(1));
  assert.deepEqual(flat.chartAreaUv,flat.chartArea3d);
  for (const k of ['triMat','triPart','partNames']) assert.deepEqual(flat.mesh[k],mesh[k]);
  for (const [h,v] of flat.mesh.tris.entries()) {
    const src = mesh.tris[h];
    assert.deepEqual(xyz(flat.mesh,v),xyz(mesh,src));
    assert.deepEqual(flat.mesh.colors.subarray(3*v,3*v+3),mesh.colors.subarray(3*src,3*src+3));
    assert.equal(flat.vertChart[v],triChart[Math.floor(h/3)]);
  }
});

test('斜平面保边长并摆正最小矩形，圆柱侧面所有边的相对误差低于百分之一', () => {
  // 两条边为 (3,4,0) 与 (0,0,2)，旋转后的米制矩形也可由单精度精确表示。
  const plane = makeMesh({ ...square(), verts: [1,2,3, 4,6,3, 4,6,5, 1,2,5] });
  const flat = unwrapCharts(plane,segmentCharts(plane).triChart);
  checkEdges(plane,flat.mesh,1e-9);
  assert.deepEqual([...flat.chartAreaUv],[10]);
  const us = flat.mesh.uvs.filter((_,i) => i%2 === 0), vs = flat.mesh.uvs.filter((_,i) => i%2 === 1);
  assert.deepEqual([Math.min(...us),Math.min(...vs),Math.max(...us),Math.max(...vs)],[0,0,5,2]);
  const m = cylinder(), curved = unwrapCharts(m,segmentCharts(m).triChart);
  checkEdges(m,curved.mesh,0.01,true);
  assert.equal(atlasMetrics(curved.mesh).flipped,0);
});

function checkPacking(rects,gap) {
  // UV 与矩形端点都存为单精度，两端各舍入一次。
  const eps = 2**-24;
  for (let i = 0; i < rects.length; i += 4) {
    const [l,b,r,t] = rects.subarray(i,i+4);
    assert.ok(l >= gap-eps && b >= gap-eps && r <= 1-gap+eps && t <= 1-gap+eps);
    for (let j = 0; j < i; j += 4) {
      const [x,y,right,top] = rects.subarray(j,j+4);
      assert.ok(l-right >= gap-eps || x-r >= gap-eps || b-top >= gap-eps || y-t >= gap-eps);
    }
  }
}

function rectArea(rects) {
  let sum = 0;
  for (let i = 0; i < rects.length; i += 4) sum += (rects[i+2]-rects[i])*(rects[i+3]-rects[i+1]);
  return sum;
}

function tiledPlane(cells) {
  const verts = [], tris = [], vertices = new Map();
  function vertex(x,y) {
    const key = x+','+y;
    if (!vertices.has(key)) { vertices.set(key,verts.length/3); verts.push(x,y,0); }
    return vertices.get(key);
  }
  for (const [x,y] of cells) {
    const a = vertex(x,y), b = vertex(x+1,y), c = vertex(x+1,y+1), d = vertex(x,y+1);
    tris.push(a,b,c,a,c,d);
  }
  return makeMesh({ verts,tris,colors: verts.map((_,i) => i/verts.length) });
}

test('按重心切开低填充的 L 片，米制面积、密度与接缝两侧的顶点通道保持一致', () => {
  const m = tiledPlane([[0,0],[1,0],[2,0],[3,0],[0,1],[0,2],[0,3]]);
  const single = buildAtlas(m,{ search: false,splitFill: 0 });
  const opts = { search: false,splitFill: 0.85,splitDepth: 1 };
  const cut = buildAtlas(m,opts);
  assert.equal(single.charts,1); assert.equal(cut.charts,2);
  assert.ok(single.metrics.coverage/rectArea(single.rects) < opts.splitFill);
  assert.ok(rectArea(cut.rects)/cut.scale**2 < 0.86*rectArea(single.rects)/single.scale**2);
  assert.equal(cut.metrics.overlap,0); assert.equal(cut.metrics.flipped,0);
  const seen = new Map(), areas = [0,0], counts = [0,0];
  assert.deepEqual([...new Set(cut.triChart)],[0,1]);
  cut.triChart.forEach((id,t) => {
    counts[id]++;
    const corners = [];
    for (let h = 3*t; h < 3*t+3; h++) {
      const src = m.tris[h], dst = cut.mesh.tris[h], key = src+','+id;
      if (seen.has(key)) assert.equal(dst,seen.get(key));
      seen.set(key,dst);
      assert.equal(cut.vertChart[dst],id);
      assert.deepEqual(xyz(cut.mesh,dst),xyz(m,src));
      assert.deepEqual(cut.mesh.colors.subarray(3*dst,3*dst+3),m.colors.subarray(3*src,3*src+3));
      corners.push(uv(cut.mesh,dst));
    }
    const [a,b,c] = corners;
    areas[id] += ((b[0]-a[0])*(c[1]-a[1])-(b[1]-a[1])*(c[0]-a[0]))/2;
  });
  assert.equal(seen.size,cut.vertChart.length);
  for (const [id,area] of areas.entries()) close(area/(counts[id]/2),cut.scale**2,1e-6*cut.scale**2);
  assert.equal(buildAtlas(m,{ ...opts,splitDepth: 0 }).charts,1);
  assert.equal(buildAtlas(tiledPlane([[0,0],[1,0],[0,1],[1,1]]),opts).charts,1);
});

test('三种装箱规则保持间距，关闭搜索时与逐步构建的哈希一致', () => {
  const m = manyQuads(13);
  for (const rule of ['short-side','area','bottom-left']) {
    const opts = { search: false, rule, maxAngleDeg: 20, padding: 3, resolution: 512 };
    const { triChart } = segmentCharts(m,opts), flat = unwrapCharts(m,triChart,opts);
    const packed = packCharts(flat.mesh,flat.vertChart,opts), single = buildAtlas(m,opts);
    assert.equal(single.tried.length,1); assert.equal(single.candidate.rule,rule);
    assert.equal(hashMesh(single.mesh),hashMesh(packed.mesh));
    assert.equal(single.metrics.overlap,0); checkPacking(single.rects,3/512);
  }
  const flat = unwrapCharts(m,segmentCharts(m).triChart);
  assert.throws(() => packCharts(flat.mesh,flat.vertChart,{ rule: '未知' }),RangeError);
});

test('阶梯形平面递归到指定深度，每片沿用输入面序编号', () => {
  const cells = [];
  for (let y = 0; y < 8; y++) for (let x = 0; x < 8-2*Math.floor(y/2); x++) cells.push([x,y]);
  const m = tiledPlane(cells);
  for (const [splitDepth,charts] of [[0,1],[1,2],[2,3]]) {
    const a = buildAtlas(m,{ search: false,splitFill: 0.86,splitDepth });
    assert.equal(a.charts,charts);
    assert.deepEqual([...new Set(a.triChart)],Array.from({ length: charts },(_,i) => i));
    assert.equal(a.metrics.overlap,0); assert.equal(a.metrics.flipped,0);
  }
});

test('五种网格逐项复算候选，按有效性、目标值和表序核对结果', t => {
  for (const [name,m] of [['立方体',cube()],['L 形体',elbow()],['细分球',sphere(3)],['圆环',torus()],['圆柱',cylinder()]]) {
    const result = buildAtlas(m);
    assert.ok(result.tried.length > 1 && result.tried.length <= 6);
    let best, bestScore = -Infinity, violations = Infinity;
    const values = [];
    for (const [i,row] of result.tried.entries()) {
      assert.equal(row.index,i); assert.ok(row.angleFactor >= 1 && row.angleFactor <= 2);
      const single = buildAtlas(m,{ search: false,maxAngleDeg: 16*row.angleFactor,splitFill: row.splitFill,rule: row.rule });
      const { coverage,texelCv,overlap,flipped,outOfRange } = single.metrics;
      assert.equal(row.coverage,coverage); assert.equal(row.texelCv,texelCv); assert.equal(row.charts,single.charts);
      const area = rectArea(single.rects), score = coverage-0.08*texelCv, faults = overlap+flipped+outOfRange;
      values.push([coverage,texelCv,single.charts,coverage/area,area].map(x => Number(x.toFixed(6))).join('/'));
      if (faults < violations || (faults === violations && score > bestScore)) {
        best = { i,mesh: single.mesh }; violations = faults; bestScore = score;
      }
    }
    assert.equal(result.candidate.index,best.i); assert.equal(hashMesh(result.mesh),hashMesh(best.mesh));
    t.diagnostic(name+'（覆盖率/密度变异/片数/矩形内填充率/矩形占比） '+values.join(' | '));
  }
});

test('重合两层的平面经四层细分仍重叠时逐面拆分', () => {
  const ring = [[1,0,0],[0,1,0],[-1,0,0],[0,-1,0]];
  const verts = [[0,0,0],...ring,...ring,ring[0]].flat();
  const tris = Array.from({ length: 8 },(_,i) => [0,i+1,i+2]).flat();
  const result = buildAtlas(makeMesh({ verts,tris }),{ maxAngleDeg: 0 });
  assert.equal(result.metrics.overlap,0); assert.equal(result.charts,8);
  assert.equal(result.candidate.index,0);
});

test('斜放的凸多边形用每条凸包边独立求最小矩形面积', () => {
  const outline = [[0,1],[1,-1],[4,0],[5,2],[3,4],[1,3]];
  const m = makeMesh({ verts: outline.flatMap(([x,y]) => [x,y,0]),
    tris: [0,1,2, 0,2,3, 0,3,4, 0,4,5] });
  const { mesh } = unwrapCharts(m,segmentCharts(m).triChart);
  const range = values => Math.max(...values)-Math.min(...values);
  const areas = outline.map(([x,y], i) => {
    const [nx,ny] = outline[(i+1)%outline.length], dx = nx-x, dy = ny-y;
    return range(outline.map(([u,v]) => u*dx+v*dy))*range(outline.map(([u,v]) => v*dx-u*dy))/(dx*dx+dy*dy);
  });
  const w = range(mesh.uvs.filter((_,i) => i%2 === 0)), h = range(mesh.uvs.filter((_,i) => i%2 === 1));
  assert.ok(w >= h);
  close(w*h,Math.min(...areas),2**-23*w*h);
});

test('两百片装箱保留像素间距、统一面积比例与指定朝向', () => {
  const m = manyQuads(200), { triChart } = segmentCharts(m), flat = unwrapCharts(m,triChart);
  for (const rotate of [false,true]) {
    const packed = packCharts(flat.mesh,flat.vertChart,{ rotate });
    assert.ok(packed.coverage >= 0.5, String(packed.coverage));
    assert.ok(packed.mesh.uvs.every(x => x >= 0 && x <= 1));
    checkPacking(packed.rects,4/1024);
    const areas = new Float64Array(200);
    triChart.forEach((id,t) => {
      const [a,b,c] = Array.from(packed.mesh.tris.subarray(3*t,3*t+3), v => uv(packed.mesh,v));
      areas[id] += Math.abs((b[0]-a[0])*(c[1]-a[1])-(b[1]-a[1])*(c[0]-a[0]))/2;
    });
    for (const [c,area] of areas.entries()) close(area/flat.chartArea3d[c],packed.scale**2,1e-6*packed.scale**2);
    if (!rotate) flat.vertChart.forEach((c,i) => {
      const [u,v] = uv(flat.mesh,i), [x,y] = uv(packed.mesh,i);
      close(x-packed.rects[4*c],u*packed.scale,2**-24);
      close(y-packed.rects[4*c+1],v*packed.scale,2**-24);
    });
    close(packed.coverage,atlasMetrics(packed.mesh).coverage,1e-12);
  }
});

function reverse(mesh) {
  const tris = mesh.tris.map((v,i,t) => i%3 === 1 ? t[i+1] : i%3 === 2 ? t[i-1] : v);
  return makeMesh({ ...mesh,tris });
}

function twoMaterials() {
  const m = cube(), triMat = new Uint16Array(m.tris.length/3);
  // 上下盖各沿对角线分材质，侧壁也分属两种材质。
  triMat.fill(1,2,4); triMat.fill(1,8);
  return makeMesh({ ...m,triMat });
}

// 覆盖率下限是防退步用的，不是质量目标：取实测值留约 0.04 的余量（硬表面 ≥0.646，球 ≥0.605，圆环 ≥0.462）。
const fixtures = [
  ['立方体',cube,0.60],['L 形体',elbow,0.60],['圆柱',cylinder,0.60],['双材质盒',twoMaterials,0.60],
  ['细分球',() => sphere(3),0.56],['标准细分球',standardSphere,0.56],
  ['圆环48×24',torus,0.42],['圆环32×16',() => torus(32,16),0.42],
];

for (const [name,create,minimum] of fixtures) {
  test('分档验收 '+name,t => {
    const m = create(), results = [m,reverse(m)].map(input => buildAtlas(input));
    for (const [i,{ charts,metrics: v }] of results.entries()) {
      t.diagnostic([name,i ? '反' : '正',charts,v.coverage,v.texelCv,v.stretchMax].join(' '));
    }
    for (const { metrics: v } of results) {
      assert.equal(v.overlap+v.flipped+v.outOfRange,0);
      assert.ok(v.coverage >= minimum,name+' coverage='+v.coverage+' < '+minimum);
      assert.ok(v.texelCv <= 0.25);
    }
    assert.ok(Math.abs(results[0].metrics.coverage-results[1].metrics.coverage) <= 0.02,
      name+' 绕向差 '+Math.abs(results[0].metrics.coverage-results[1].metrics.coverage));
  });
}

test('度量识别包含、重合、仅边或点接触以及小于四分之一像素的真实重叠', () => {
  const first = [0,0, 1,0, 0,1];
  function measure(second, resolution = 1024) {
    const uvs = first.concat(second), verts = [];
    for (let i = 0; i < uvs.length; i += 2) verts.push(uvs[i],uvs[i+1],0);
    return atlasMetrics(makeMesh({ verts, uvs, tris: [0,1,2, 3,4,5] }),{ resolution });
  }
  assert.equal(measure([0.1,0.1, 0.2,0.3, 0.3,0.1]).overlap,1);
  assert.equal(measure(first).overlap,1);
  assert.equal(measure([1,0, 1,1, 0,1]).overlap,0);
  assert.equal(measure([1,0, 2,0, 1,1]).overlap,0);
  assert.equal(measure([1,0, 1,1, 0,1-1e-5],64).overlap,1);
  assert.equal(measure([0,0, 1e-6,0, 0,1e-6]).overlap,0);
});

test('度量用三维面积加权密度，拉伸取奇异值比，朝向服从多数', () => {
  const verts = [0,0,0, 1,0,0, 0,1,0, 0,0,0, 2,0,0, 0,2,0];
  const m = makeMesh({ verts, tris: [0,1,2, 3,4,5], uvs: [0,0, 2,0, 0,1, 0,0, 0,2, 2,0] });
  const metrics = atlasMetrics(m);
  assert.equal(metrics.flipped,1); assert.equal(metrics.outOfRange,3);
  close(metrics.stretchMax,2,1e-12);
  // 面积权重为 1:4，密度为 2:1，均值 1.2、标准差 0.4。
  close(metrics.texelCv,1/3,1e-12);
  assert.equal(atlasMetrics(makeMesh({ ...m,tris: [0,2,1, 3,4,5] })).flipped,0);
  assert.equal(atlasMetrics(makeMesh({ ...m,tris: [0,1,2, 3,4,5, 3,4,5] })).flipped,1);
});

test('重复构建得到相同哈希，旧 UV 及输入的其余通道保持原值', () => {
  const src = elbow(), mesh = makeMesh({ ...src, uvs: new Float32Array(src.verts.length/3*2).fill(-1) });
  const old = hashMesh(mesh), a = buildAtlas(mesh), b = buildAtlas(mesh);
  assert.equal(hashMesh(a.mesh),hashMesh(b.mesh)); assert.equal(hashMesh(mesh),old);
  assert.deepEqual(a.rects,b.rects); assert.deepEqual(a.metrics,b.metrics);
  assert.deepEqual(a.candidate,b.candidate); assert.deepEqual(a.tried,b.tried);
});

test('没被任何面引用的顶点不进输出，输入原样保留', () => {
  const colors = [1,0,0, 0,1,0, 0,0,1, 1,1,1];
  const m = makeMesh({ ...square(), tris: [0,1,2], colors }), before = hashMesh(m);
  for (const build of [() => unwrapCharts(m,segmentCharts(m).triChart).mesh, () => buildAtlas(m).mesh]) {
    const out = build();
    assert.equal(out.verts.length,9); assert.equal(out.uvs.length,6);
    assert.deepEqual(Array.from(out.colors),colors.slice(0,9));
    assert.equal(hashMesh(m),before);
  }
});

test('长宽互换的两片转四分之一圈后装得更满，转过的片不镜像、面积比例不变', () => {
  // 不转时两片并排，总宽 1.1 限住缩放；转一片后叠放，只受总高 0.8 限制。
  const quad = (x,w,h) => [x,0,0, x+w,0,0, x+w,h,0, x,h,0];
  const m = makeMesh({ verts: [...quad(0,0.7,0.4), ...quad(2,0.4,0.7)], tris: [0,1,2, 0,2,3, 4,5,6, 4,6,7],
    uvs: [0,0, 0.7,0, 0.7,0.4, 0,0.4, 0,0, 0.4,0, 0.4,0.7, 0,0.7] });
  const vertChart = Uint32Array.from([0,0,0,0,1,1,1,1]);
  const fixed = packCharts(m,vertChart,{ rotate: false }), turned = packCharts(m,vertChart,{ rotate: true });
  assert.ok(turned.scale > 1.1*fixed.scale, `${turned.scale} 对 ${fixed.scale}`);
  checkPacking(turned.rects,4/1024);
  const wide = [];
  for (let c = 0; c < 2; c++) {
    const points = [0,1,2,3].map(i => uv(turned.mesh,4*c+i));
    const box = [Math.min(...points.map(p => p[0])), Math.min(...points.map(p => p[1])),
      Math.max(...points.map(p => p[0])), Math.max(...points.map(p => p[1]))];
    box.forEach((x,k) => close(x,turned.rects[4*c+k],2**-24));
    wide.push(box[2]-box[0] > box[3]-box[1]);
    for (const [i,j,k] of [[0,1,2],[0,2,3]]) {
      const [a,b,d] = [points[i],points[j],points[k]];
      close(((b[0]-a[0])*(d[1]-a[1])-(b[1]-a[1])*(d[0]-a[0]))/2, 0.14*turned.scale**2, 1e-6);
    }
  }
  assert.equal(wide[0],wide[1]);
});

test('空网格、单面、全退化面均能构建', () => {
  const empty = buildAtlas(makeMesh({ verts: [],tris: [] }));
  assert.equal(empty.charts,0); assert.equal(empty.metrics.coverage,0);
  const one = buildAtlas(makeMesh({ ...square(),tris: [0,1,2] }));
  assert.equal(one.charts,1); assert.ok(one.metrics.coverage > 0);
  const m = makeMesh({ verts: [0,0,0, 1,0,0, 2,0,0], tris: [0,1,2, 1,1,1] });
  const flat = buildAtlas(m);
  assert.equal(flat.charts,2); assert.equal(flat.metrics.coverage,0);
  assert.equal(flat.metrics.overlap,0); assert.ok(flat.mesh.uvs.every(Number.isFinite));
});

test('细分球构建耗时与图集度量实测', t => {
  for (const level of [5,6]) {
    const m = sphere(level), start = process.hrtime.bigint();
    const { charts,metrics } = buildAtlas(m);
    const ms = Number(process.hrtime.bigint()-start)/1e6;
    t.diagnostic([m.tris.length/3+' 面',ms.toFixed(2)+' ms',charts+' 片',JSON.stringify(metrics)].join('，'));
  }
});

test('225 个非零尺寸单面片只有零缩放可行时也应报无法容纳', () => {
  const verts = [], uvs = [], tris = [];
  for (let t = 0; t < 225; t++) {
    verts.push(t,0,0, t+1,0,0, t,1,0); uvs.push(0,0,1,0,0,1); tris.push(3*t,3*t+1,3*t+2);
  }
  const m = makeMesh({ verts,uvs,tris }), ids = Uint32Array.from(tris,i => Math.floor(i/3));
  for (const padding of [16,17]) assert.throws(() => packCharts(m,ids,{ padding,resolution: 256 }),
    err => err instanceof RangeError && /无法容纳/.test(err.message),'padding='+padding+' 应报无法容纳');
  const zero = makeMesh({ verts: verts.map(() => 0), uvs: uvs.map(() => 0), tris });
  assert.equal(packCharts(zero,ids,{ padding: 16,resolution: 256 }).coverage,0);
});

test('四个导出的结果与输入不共享底层缓冲区', () => {
  const s = square(), m = makeMesh({ ...s, uvs: [0,0,1,0,1,1,0,1], colors: new Float32Array(12),
    triMat: [1,1], triPart: [0,0], partNames: ['片'] });
  function references(value,found = new Set()) {
    if (value && typeof value === 'object') {
      found.add(ArrayBuffer.isView(value) ? value.buffer : value);
      if (!ArrayBuffer.isView(value)) for (const child of Object.values(value)) references(child,found);
    }
    return found;
  }
  const ids = segmentCharts(m).triChart, flat = unwrapCharts(m,ids);
  for (const [label,result,input] of [
    ['unwrapCharts',flat,[m,ids]],['packCharts',packCharts(flat.mesh,flat.vertChart),flat],
    ['buildAtlas',buildAtlas(m),m],['atlasMetrics',atlasMetrics(m),m],
  ]) {
    const refs = references(input);
    assert.ok([...references(result)].every(ref => !refs.has(ref)),label+' 共享输入缓冲区');
  }
});

function ramp() {
  const verts = [], tris = [];
  for (let i = 0; i <= 64; i++) {
    const angle = i*Math.PI/16;
    for (const radius of [1,2]) verts.push(radius*Math.cos(angle),angle/10,radius*Math.sin(angle));
    const a = 2*i;
    if (i < 64) tris.push(a,a+1,a+2, a+1,a+3,a+2);
  }
  return makeMesh({ verts,tris });
}

test('双圈螺旋坡道在单次和搜索模式下都消除重叠', t => {
  const m = ramp();
  for (const search of [false,true]) {
    const a = buildAtlas(m,{ search });
    t.diagnostic(['坡道',search,a.charts,a.metrics.coverage,a.metrics.texelCv,a.metrics.stretchMax].join(' '));
    assert.equal(a.metrics.overlap+a.metrics.flipped+a.metrics.outOfRange,0,'螺旋坡道 '+JSON.stringify(a.metrics));
    assert.ok(a.metrics.texelCv <= 0.25);
  }
});

test('三十个固定种子扰动球均无重叠、翻转、越界', t => {
  const base = sphere(3);
  let total = 0, depth = 0;
  for (const amplitude of [0.3,0.1]) for (let seed = 1; seed <= 15; seed++) {
    const random = mulberry(seed), verts = base.verts.slice();
    for (let v = 0; v < verts.length; v += 3) {
      const r = 1+amplitude*(2*random()-1);
      for (let k = 0; k < 3; k++) verts[v+k] *= r;
    }
    const a = buildAtlas(makeMesh({ ...base,verts })), m = atlasMetrics(a.mesh);
    assert.equal(m.overlap+m.flipped+m.outOfRange,0,'扰动 '+amplitude+' 种子 '+seed+' '+JSON.stringify(m));
    assert.ok(m.texelCv <= 0.25,'扰动密度 '+m.texelCv);
    total += a.refinement.splitCharts;
    depth = Math.max(depth,a.refinement.maxDepth);
  }
  t.diagnostic('扰动球入选候选细分父片 '+total+'，最大减半深度 '+depth);
  assert.ok(total > 0 && depth > 0 && depth <= 4);
});
