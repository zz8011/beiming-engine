import test from 'node:test';
import assert from 'node:assert/strict';
import { hashMesh, makeMesh } from '../../engine/form/bvh.js';
import { atlasMetrics, auditUvHealth, partitionAuthoredCharts, unwrapPreservingSeams } from '../../engine/form/uv.js';

const sq = (x,y,s) => [x,y, x+s,y, x+s,y+s, x,y+s];
const quad = (z,uvs,part = 0) => ({ verts: [0,0,z, 1,0,z, 1,1,z, 0,1,z], tris: [0,1,2, 0,2,3], uvs, part });
function merge(list) {
  const verts = [], tris = [], uvs = [], triPart = [];
  for (const shape of list) {
    const base = verts.length/3;
    verts.push(...shape.verts); uvs.push(...shape.uvs);
    tris.push(...shape.tris.map(i => i+base));
    for (let t = 0; t < shape.tris.length/3; t++) triPart.push(shape.part ?? 0);
  }
  return makeMesh({ verts, tris, uvs, triPart });
}

const diag = () => makeMesh({ verts: [0,0,0, 1,0,0, 1,1,0, 0,0,2, 1,1,2, 0,1,2],
  tris: [0,1,2, 3,4,5], uvs: [0,0, 1,0, 1,1, 0,0, 1,1, 0,1] });
const sliver = () => makeMesh({ verts: [0,0,0, 1,0,0, 1,1,0, 0,1,0, 1.1,0.5,0],
  tris: [0,1,2, 0,2,3, 1,4,2], uvs: [0.1,0.1, 0.5,0.1, 0.5,0.5, 0.1,0.5, 0.9,0.3] });

function bars(w) {
  const verts = [], uvs = [], tris = [];
  for (const [i,[dx,dy]] of [[1,0],[0,1],[Math.SQRT1_2,Math.SQRT1_2]].entries()) {
    const n = verts.length/3;
    for (const [along,across] of [[-1,-1],[1,-1],[1,1],[-1,1]]) {
      const u = 0.5+along*dx*0.9/2-across*dy*w/2, v = 0.5+along*dy*0.9/2+across*dx*w/2;
      verts.push(u,v,3*i); uvs.push(u,v);
    }
    tris.push(n,n+1,n+2,n,n+2,n+3);
  }
  return makeMesh({ verts, tris, uvs });
}

function cubeFaces(center,size) {
  const verts = [], tris = [], uvs = [];
  for (const face of [
    [[1,-1,-1],[1,1,-1],[1,1,1],[1,-1,1]], [[-1,-1,1],[-1,1,1],[-1,1,-1],[-1,-1,-1]],
    [[-1,1,-1],[-1,1,1],[1,1,1],[1,1,-1]], [[-1,-1,1],[-1,-1,-1],[1,-1,-1],[1,-1,1]],
    [[-1,-1,1],[1,-1,1],[1,1,1],[-1,1,1]], [[1,-1,-1],[-1,-1,-1],[-1,1,-1],[1,1,-1]],
  ]) {
    const n = verts.length/3;
    for (const p of face) verts.push(...p.map((x,i) => center[i]+x*size/2));
    tris.push(n,n+1,n+2,n,n+2,n+3); uvs.push(...sq(0,0,1));
  }
  return { verts, tris, uvs };
}

const plate = { verts: [0,0,0, 1,0,0, 1,1,0, 0,1,0, 1,0,0, 2,0,0, 2,1,0, 1,1,0],
  tris: [0,1,2, 0,2,3, 4,5,6, 4,6,7], uvs: [...sq(0.05,0.05,0.4),...sq(0.55,0.05,0.4)], part: 0 };
const mixed = () => merge([plate,{ ...cubeFaces([0,0,3],1), part: 1 }]);
const stacked = (part = 0) => merge([quad(0,sq(0.1,0.1,0.8)),quad(1,sq(0.1,0.1,0.8),part)]);
const empty = () => makeMesh({ verts: [0,0,0], tris: [] });
const triangle = { verts: [0,0,0, 1,0,0, 0,1,0], tris: [0,1,2] };
const missing = { missing: true, degenerate: 1, outside: 0, overlap: 0, healthy: false, problems: ['没有贴图坐标'] };
const rangeError = (fn,message) => assert.throws(fn,{ name: 'RangeError', message });
const close = (x,y,eps) => assert.ok(Math.abs(x-y) < eps,`${x} 与 ${y} 相差至少 ${eps}`);

test('体检识别健康、缺失、零世界面积和常量 UV，忽略未引用的顶点', () => {
  const healthy = merge([quad(0,sq(0.05,0.05,0.4)),quad(1,sq(0.55,0.05,0.4))]);
  assert.deepStrictEqual(auditUvHealth(healthy),{ missing: false, degenerate: 0, outside: 0, overlap: 0, healthy: true, problems: [] });
  for (const m of [makeMesh(triangle),makeMesh({ ...triangle, uvs: Array(6).fill(0.3) }),empty(),
    makeMesh({ verts: Array(9).fill(0), tris: triangle.tris, uvs: [0,0,1,0,0,1] }),
    makeMesh({ verts: [...triangle.verts,1,1,0], tris: triangle.tris, uvs: [0,0,0,0,0,0,1,1] })]) {
    assert.deepStrictEqual(auditUvHealth(m),missing);
  }
});

test('体检按世界面积计退化与出界，按严格内部格心计重叠', () => {
  const stackedHealth = auditUvHealth(stacked());
  assert.equal(stackedHealth.overlap,1);
  assert.deepEqual(stackedHealth.problems,['被两个以上三角形同时占用的格子占 100.0%']);
  const outside = auditUvHealth(merge([quad(0,sq(0,0,2)),quad(1,sq(0.55,0.05,0.4))]));
  assert.equal(outside.outside,0.5); assert.equal(outside.overlap,0);
  assert.deepEqual(outside.problems,['贴图坐标超出单位方格的表面占 50.0%']);
  const degenerate = auditUvHealth(merge([quad(0,[0.1,0.1, 0.9,0.1, 0.9,0.9, 0.9,0.9])]));
  assert.equal(degenerate.degenerate,0.5);
  assert.deepEqual(degenerate.problems,['贴图坐标退化的表面占 50.0%']);
  assert.equal(auditUvHealth(diag()).overlap,0);
  assert.equal(auditUvHealth(diag(),{ grid: 1 }).overlap,0);
  for (const grid of [0,1.5,4097]) rangeError(() => auditUvHealth(diag(),{ grid }),'无效的检查格数');
});

function partition(mesh,bits,opts) {
  const result = partitionAuthoredCharts(mesh,opts);
  assert.deepStrictEqual(result.pinned,Uint8Array.from(bits,Number));
  assert.ok(result.chartOf instanceof Uint32Array);
  return result;
}

test('互补三角形都留，同部件全叠时让小片、等面积让后片，跨部件各自保留', () => {
  const d = partition(diag(),'11');
  assert.deepEqual([d.charts,d.preservedCharts,d.unwrappedCharts,d.preservedSurface],[2,2,0,1]);
  const s = partition(stacked(),'1100');
  assert.deepEqual(s.chartOf,Uint32Array.of(0,0,1,1));
  assert.deepEqual([s.preservedCharts,s.unwrappedCharts,s.preservedSurface],[1,1,0.5]);
  const small = quad(0,sq(0.1,0.1,0.8));
  small.verts = small.verts.map(x => x/2);
  assert.equal(partition(merge([small,quad(1,small.uvs)]),'0011').preservedSurface,0.8);
  assert.equal(partition(stacked(1),'1111').preservedCharts,2);
});

test('各向异性先按面封顶，再按世界面积加权', () => {
  const stretched = merge([quad(0,[0.1,0.1, 0.9,0.1, 0.9,0.3, 0.1,0.3])]);
  assert.equal(partition(stretched,'00').unwrappedCharts,1);
  partition(stretched,'11',{ maxAnisotropy: 5 });
  partition(sliver(),'111');
  partition(sliver(),'000',{ maxAnisotropy: 1.42 });
  partition(sliver(),'111',{ maxAnisotropy: 1.43 });
  const thin = sliver();
  thin.verts[12] = 1.001;
  partition(thin,'111',{ maxAnisotropy: 1.03 });
  partition(thin,'000',{ maxAnisotropy: 1.02 });
});

test('分区排除出界、退化、正反混合和自叠，零世界面积的片不计重展', () => {
  const flipped = makeMesh({ ...quad(0,[0.1,0.1, 0.5,0.1, 0.5,0.5, 0.6,0.3]) });
  assert.equal(partition(flipped,'00').unwrappedCharts,1);
  const invalid = merge([quad(0,sq(0,0,2)),quad(1,sq(0,0,0))]);
  assert.equal(partition(invalid,'0000').unwrappedCharts,2);
  const zero = partition(makeMesh({ verts: Array(9).fill(0), tris: triangle.tris, uvs: [0,0,1,0,0,1] }),'0');
  assert.equal(zero.unwrappedCharts,0); assert.equal(zero.preservedSurface,0);
  const m = partition(mixed(),'1111'+'0'.repeat(12));
  assert.deepEqual([m.charts,m.preservedCharts,m.unwrappedCharts,m.preservedSurface],[3,2,1,0.25]);
});

test('三片同格时每片只计一次，让出一片后重算', () => {
  assert.equal(partition(bars(0.008),'111111',{ grid: 1024 }).preservedCharts,3);
  assert.equal(partition(bars(0.01),'111100',{ grid: 1024 }).preservedCharts,2);
});

test('共角分片按位置和 UV 取整，负半格取整到零', () => {
  function touching(x,u) {
    return makeMesh({ verts: [0,0,0, 1,0,0, 0,1,0, x,0,0, -1,0,0, 0,-1,0], tris: [0,1,2,3,4,5],
      uvs: [0.5,0.5, 1,0.5, 0.5,1, u,0.5, 0,0.5, 0.5,0] });
  }
  assert.equal(partition(touching(-0.0005,0.500004),'11').charts,1);
  assert.equal(partition(touching(-0.000501,0.500004),'11').charts,2);
  assert.equal(partition(touching(-0.0005,0.500006),'11').charts,2);
});

test('分区校验贴图、各向异性上限与检查格数', () => {
  rangeError(() => partitionAuthoredCharts(makeMesh(triangle)),'需要贴图坐标');
  for (const maxAnisotropy of [0.5,51,NaN]) {
    rangeError(() => partitionAuthoredCharts(diag(),{ maxAnisotropy }),'无效的各向异性上限');
  }
  rangeError(() => partitionAuthoredCharts(diag(),{ grid: 0 }),'无效的检查格数');
});

function edge(mesh,t,k,channel,size) {
  const a = mesh.tris[3*t+k], b = mesh.tris[3*t+(k+1)%3];
  return Array.from({ length: size },(_,i) => mesh[channel][size*b+i]-mesh[channel][size*a+i]);
}

test('手工板保缝、叠成立方体的六面重展，八片统一密度', () => {
  const input = mixed(), audit = auditUvHealth(input);
  assert.equal(audit.overlap,1); assert.equal(audit.healthy,false);
  const { mesh, pinned, islands, preservedCharts, unwrappedCharts, preservedSurface, gain, coverage } = unwrapPreservingSeams(input);
  assert.deepEqual([islands,preservedCharts,unwrappedCharts,preservedSurface,gain,coverage],[8,2,1,0.25,0.328125,0.861328125]);
  assert.deepEqual(pinned,Uint8Array.from('1111'+'0'.repeat(12),Number));
  assert.equal(mesh.verts.length/3,32); assert.equal(mesh.tris.length/3,16);
  const { overlap, flipped, outOfRange, texelCv } = atlasMetrics(mesh);
  assert.deepEqual([overlap,flipped,outOfRange],[0,0,0]); assert.ok(texelCv < 1e-6);
  for (let t = 0; t < 16; t++) {
    const [x,y,z] = edge(input,t,0,'verts',3), [u,v,w] = edge(input,t,1,'verts',3);
    const nx = y*w-z*v, ny = z*u-x*w, nz = x*v-y*u;
    const world = Math.sqrt(nx*nx+ny*ny+nz*nz)/2;
    const [a,b] = edge(mesh,t,0,'uvs',2), [c,d] = edge(mesh,t,1,'uvs',2);
    close(Math.abs(a*d-b*c)/2/world/(gain*gain),1,1e-6);
    if (t < 4) for (let k = 0; k < 3; k++) {
      const [du,dv] = edge(mesh,t,k,'uvs',2), [su,sv] = edge(input,t,k,'uvs',2);
      close(Math.sqrt((du*du+dv*dv)/(su*su+sv*sv)),0.8203125,1e-6);
    }
  }
});

test('无 UV 的立方体重展六面，全健康的板和互补三角形直接重排', () => {
  const { verts, tris } = cubeFaces([0,0,3],1);
  const cube = unwrapPreservingSeams(makeMesh({ verts, tris }));
  assert.deepEqual([cube.islands,cube.preservedCharts,cube.unwrappedCharts,cube.preservedSurface],[6,0,0,0]);
  assert.deepEqual(cube.pinned,new Uint8Array(12));
  const metrics = atlasMetrics(cube.mesh);
  assert.equal(metrics.overlap,0); assert.equal(metrics.flipped,0); close(cube.coverage,0.646,0.001);
  const p = unwrapPreservingSeams(merge([plate]));
  assert.deepEqual([p.islands,p.preservedCharts,p.unwrappedCharts,p.mesh.verts.length/3,p.gain],[2,2,0,8,0.494140625]);
  close(p.coverage,0.48834991455078125,1e-9);
  const d = unwrapPreservingSeams(diag());
  assert.deepEqual([d.islands,d.preservedCharts,atlasMetrics(d.mesh).overlap],[2,2,0]);
  close(d.coverage,0.48834991455078125/2,1e-9);
});

test('不同部件共用的顶点按片拆开，保留通道和面序，丢弃未引用顶点', () => {
  const q = quad(0,sq(0,0,1));
  const m = makeMesh({ ...q, verts: [...q.verts,9,9,9], uvs: [...q.uvs,9,9], colors: Array.from({ length: 15 },(_,i) => i),
    triPart: [1,0], triMat: [7,9], partNames: ['甲','乙'] });
  const { mesh, pinned } = unwrapPreservingSeams(m);
  assert.deepEqual(pinned,Uint8Array.of(1,1));
  assert.deepEqual(mesh.tris,Uint32Array.of(0,1,2,3,4,5));
  for (const key of ['triPart','triMat','partNames']) {
    assert.deepEqual(mesh[key],m[key]); assert.notEqual(mesh[key],m[key]);
  }
  for (const key of ['colors','verts']) {
    assert.deepEqual([...mesh[key]],[...m.tris].flatMap(i => [...m[key].subarray(3*i,3*i+3)]));
  }
});

test('顺时针手工片可保留，装箱转九十度仍保持原绕向', () => {
  function rectangle(w,h,part) {
    const q = quad(part,[0,0, 0,h, w,h, w,0],part);
    q.verts = [0,0,part, h,0,part, h,w,part, 0,w,part];
    return q;
  }
  const a = rectangle(0.75,0.375,0), b = rectangle(0.375,0.75,1), m = merge([a,b]);
  assert.ok(auditUvHealth(m).overlap > 0);
  const fixed = unwrapPreservingSeams(m,{ rotate: false }), turned = unwrapPreservingSeams(m);
  assert.ok(turned.gain > fixed.gain);
  assert.equal(turned.preservedCharts,2);
  const metrics = atlasMetrics(turned.mesh);
  assert.deepEqual([metrics.overlap,metrics.outOfRange],[0,0]);
  for (let t = 0; t < 4; t++) {
    const [x,y] = edge(turned.mesh,t,0,'uvs',2), [u,v] = edge(turned.mesh,t,1,'uvs',2);
    assert.ok(x*v-y*u < 0);
  }
});

test('重展校验装箱参数，间距过大时向上传递错误', () => {
  rangeError(() => unwrapPreservingSeams(empty()),'网格没有三角形');
  rangeError(() => unwrapPreservingSeams(empty(),{ resolution: 0 }),'无效的分辨率或间距');
  rangeError(() => unwrapPreservingSeams(empty(),{ rule: 'x' }),'未知的装箱规则');
  for (const m of [diag(),mixed()]) {
    rangeError(() => unwrapPreservingSeams(m,{ padding: 600 }),'给定间距和分辨率无法容纳所有片');
  }
});

test('三个入口均保持输入不变，重复重展的哈希和保留标记逐项相同', () => {
  const m = mixed();
  m.colors = Float32Array.from(m.verts,(_,i) => i);
  m.triMat = Uint16Array.from(m.triPart);
  m.partNames = ['板','立方体'];
  const original = hashMesh(m);
  auditUvHealth(m); assert.equal(hashMesh(m),original);
  partitionAuthoredCharts(m); assert.equal(hashMesh(m),original);
  const first = unwrapPreservingSeams(m), second = unwrapPreservingSeams(m);
  assert.equal(hashMesh(m),original);
  assert.equal(hashMesh(first.mesh),hashMesh(second.mesh)); assert.deepEqual(first.pinned,second.pinned);
  for (let h = 0; h < m.tris.length; h++) {
    const from = m.tris[h], to = first.mesh.tris[h];
    assert.deepEqual(first.mesh.colors.subarray(3*to,3*to+3),m.colors.subarray(3*from,3*from+3));
  }
});

import { joinRectStrips, repackWeightedUv, splitOversizedIslands, packMultiPageUv, layoutFingerprint } from '../../engine/form/uv.js';

function bar(len = 2, partOf = () => 0, scale = 0.1) {
  const a = 0.4, verts = [], tris = [], uvs = [], triPart = [];
  const faces = [
    [[a,0,0],[a,a,0],[a,a,len],[a,0,len]], [[0,a,0],[0,0,0],[0,0,len],[0,a,len]],
    [[a,a,0],[0,a,0],[0,a,len],[a,a,len]], [[0,0,0],[a,0,0],[a,0,len],[0,0,len]],
    [[0,0,len],[a,0,len],[a,a,len],[0,a,len]], [[0,0,0],[0,a,0],[a,a,0],[a,0,0]],
  ];
  for (const [i,f] of faces.entries()) {
    const n = 4*i, u = 0.05+0.1*i, v = 0.05;
    const length = p => Math.sqrt(p.reduce((s,x,k) => s+(x-f[0][k])*(x-f[0][k]),0));
    const w = length(f[1])*scale, h = length(f[3])*scale;
    verts.push(...f.flat()); tris.push(n,n+1,n+2,n,n+2,n+3); triPart.push(partOf(i),partOf(i));
    uvs.push(u,v,u+w,v,u+w,v+h,u,v+h);
  }
  return makeMesh({ verts, tris, uvs, triPart });
}

function rowMesh(count, spacing, rectangle, partOf) {
  const verts = [], tris = [], uvs = [], triPart = [];
  for (let i = 0; i < count; i++) {
    const x = spacing*i, n = 4*i, [u,v,w,h] = rectangle(i);
    verts.push(x,0,0, x+1,0,0, x+1,1,0, x,1,0);
    tris.push(n,n+1,n+2,n,n+2,n+3);
    uvs.push(u,v,u+w,v,u+w,v+h,u,v+h);
    if (partOf) triPart.push(partOf(i),partOf(i));
  }
  return makeMesh({ verts, tris, uvs, triPart: partOf && triPart });
}
const rowQuads = n => rowMesh(n,2,i => [0.05+0.3*i,0.05,0.2,0.2]);
const tiles = () => rowMesh(12,3,i => [0.05+0.08*(i%6),0.05+0.3*Math.floor(i/6),
  0.02*(1+i%4),0.02*(1+Math.floor(i/2)%3)],i => i < 9 ? 0 : 1);

function longStrip() {
  const verts = [], tris = [], uvs = [], normals = [];
  for (let i = 0; i <= 10; i++) {
    for (const y of [0,1]) {
      verts.push(i,y,0); uvs.push(0.05+0.09*i,0.05+0.09*y);
      normals.push(0,i%2,1-i%2);
    }
    const a = 2*i;
    if (i < 10) tris.push(a,a+2,a+3,a,a+3,a+1);
  }
  const small = quad(3,[0.05,0.5,0.14,0.5,0.14,0.59,0.05,0.59]), n = verts.length/3;
  verts.push(...small.verts); tris.push(...small.tris.map(x => x+n)); uvs.push(...small.uvs);
  for (let i = 0; i < 4; i++) normals.push(0,0,1);
  return { mesh: makeMesh({ verts, tris, uvs }), normals: Float32Array.from(normals) };
}

function uvBox(mesh, faces) {
  let left = Infinity, bottom = Infinity, right = -Infinity, top = -Infinity;
  for (const t of faces) for (let k = 0; k < 3; k++) {
    const i = 2*mesh.tris[3*t+k], u = mesh.uvs[i], v = mesh.uvs[i+1];
    left = Math.min(left,u); right = Math.max(right,u); bottom = Math.min(bottom,v); top = Math.max(top,v);
  }
  return { left, bottom, right, top, w: right-left, h: top-bottom };
}
const norm = a => Math.sqrt(a.reduce((s,x) => s+x*x,0));

test('长盒四个侧面拼成一条，端盖与所有边的米制密度保持原样', () => {
  const m = bar(), { mesh, before, islands, strips, joined } = joinRectStrips(m);
  assert.deepEqual([before,islands,strips,joined],[6,3,1,4]);
  assert.equal(joinRectStrips(mesh).before,3);
  for (let t = 0; t < 12; t++) for (let k = 0; k < 3; k++) {
    close(norm(edge(mesh,t,k,'uvs',2)),0.1*norm(edge(m,t,k,'verts',3)),1e-6);
  }
  for (const [faces,w,h] of [[[0,1,2,3,4,5,6,7],0.2,0.16],[[8,9],0.04,0.04],[[10,11],0.04,0.04]]) {
    const box = uvBox(mesh,faces);
    close(box.w,w,1e-6); close(box.h,h,1e-6);
  }
  [0.25,0.05,0.25,0.09,0.05,0.09,0.05,0.05].forEach((x,i) => close(mesh.uvs[i],x,1e-6));
  const metrics = atlasMetrics(mesh);
  assert.equal(metrics.overlap,0); assert.equal(metrics.flipped,0);
});

test('条带遵守部件、长度与密度限制', () => {
  const separate = joinRectStrips(bar(2,i => i < 2 ? 0 : 1));
  assert.deepEqual([separate.islands,separate.strips],[6,0]);
  const short = joinRectStrips(bar(),{ maxSize: 0.1 });
  assert.deepEqual([short.islands,short.strips,short.joined],[4,2,4]);
  const m = bar();
  for (let i = 4; i <= 7; i++) {
    m.uvs[2*i] = 0.15+(m.uvs[2*i]-0.15)*2;
    m.uvs[2*i+1] = 0.05+(m.uvs[2*i+1]-0.05)*2;
  }
  const different = joinRectStrips(m);
  assert.deepEqual([different.islands,different.strips,different.joined],[4,1,3]);
  rangeError(() => joinRectStrips(makeMesh(triangle)),'需要贴图坐标');
  rangeError(() => joinRectStrips(m,{ maxSize: 0 }),'无效的条带长度上限');
});

test('加权重排按片放缩，先拆可见性再求平均', () => {
  const m = rowQuads(3), weight = [1,1,1.25,1.25,0.7,0.7];
  const r = repackWeightedUv(m,{ weight, rotate: false });
  assert.equal(r.islands,3); assert.deepEqual(r.islandScale,Float64Array.of(1,1.25,0.7)); assert.equal(r.gain,2.196044921875);
  for (let i = 0; i < 3; i++) {
    const b = uvBox(r.mesh,[2*i,2*i+1]), size = 0.2*r.islandScale[i]*r.gain;
    close(b.w,size,1e-6); close(b.h,size,1e-6);
  }
  assert.equal(atlasMetrics(r.mesh).overlap,0);
  const split = repackWeightedUv(m,{ weight: [1,2,1,1,1,1], seen: [1,0,1,1,0,0], rotate: false });
  assert.equal(split.islands,4); assert.deepEqual(split.triIsland,Uint32Array.of(0,1,2,2,3,3));
  assert.deepEqual(split.islandScale,Float64Array.of(1,0.3,1,0.3)); assert.equal(split.gain,2.470703125);
  assert.equal(atlasMetrics(split.mesh).overlap,0);
  const plain = repackWeightedUv(m);
  assert.deepEqual(plain.islandScale,Float64Array.of(1,1,1)); assert.equal(plain.gain,2.47021484375);
  rangeError(() => repackWeightedUv(m,{ weight: [1] }),'weight 长度不正确');
  rangeError(() => repackWeightedUv(m,{ weight: Array(6).fill(0) }),'weight 含有无效值');
  rangeError(() => repackWeightedUv(m,{ seen: Array(6).fill(2) }),'seen 含有无效值');
  rangeError(() => repackWeightedUv(m,{ seen: [0] }),'seen 长度不正确');
  rangeError(() => repackWeightedUv(m,{ unseenScale: 0 }),'无效的看不见片缩放');
  rangeError(() => repackWeightedUv(m,{ seen: Array(6).fill(0), unseenScale: 1e-320 }),'给定间距和分辨率无法容纳所有片');
  rangeError(() => repackWeightedUv(makeMesh(triangle)),'需要贴图坐标');
});

test('逐格裁剪长条，保留面序与面积，切口属性插值后法线归一', () => {
  const { mesh: input, normals } = longStrip();
  input.colors = Float32Array.from(input.verts);
  input.triMat = Uint16Array.from({ length: 22 },(_,t) => t);
  input.triPart = Uint16Array.from(input.triMat,t => Number(t >= 20)); input.partNames = ['条','方片'];
  const r = splitOversizedIslands(input,{ limit: 0.35, normals }), { mesh } = r;
  assert.deepEqual([r.cut,r.pieces,r.limit,mesh.tris.length/3,mesh.verts.length/3],[1,3,0.35,30,88]);
  assert.deepEqual(r.triSource,Uint32Array.of(0,1,2,3,4,5,6,6,6,7,7,7,8,9,10,11,12,12,12,13,13,13,14,15,16,17,18,19,20,21));
  assert.deepEqual(r.triPiece,Uint32Array.of(0,0,0,0,0,0,0,1,1,0,0,1,1,1,1,1,1,2,2,1,1,2,2,2,2,2,2,2,3,3));
  let world = 0, uv = 0;
  for (let t = 0; t < 30; t++) {
    const [x,y,z] = edge(mesh,t,0,'verts',3), [u,v,w] = edge(mesh,t,1,'verts',3);
    world += norm([y*w-z*v,z*u-x*w,x*v-y*u])/2;
    const [a,b] = edge(mesh,t,0,'uvs',2), [c,d] = edge(mesh,t,1,'uvs',2);
    uv += Math.abs(a*d-b*c)/2;
    assert.equal(mesh.triMat[t],input.triMat[r.triSource[t]]);
    assert.equal(mesh.triPart[t],input.triPart[r.triSource[t]]);
  }
  close(world,11,1e-9); close(uv,0.0891,1e-7);
  assert.deepEqual(mesh.partNames,input.partNames); assert.notEqual(mesh.partNames,input.partNames);
  assert.deepEqual(mesh.colors,Float32Array.from(mesh.verts));
  for (const [id,[lo,hi]] of [[0.05,0.35],[0.35,0.65],[0.65,0.95],[0.05,0.14]].entries()) {
    const box = uvBox(mesh,[...r.triPiece.keys()].filter(t => r.triPiece[t] === id));
    close(box.left,lo,1e-6); close(box.right,hi,1e-6);
  }
  assert.deepEqual(r.normals.slice(0,6),Float32Array.of(0,0,1,0,1,0));
  let seam = 0;
  for (let i = 0; i < mesh.verts.length/3; i++) {
    const n = r.normals.subarray(3*i,3*i+3);
    close(norm(n),1,1e-5);
    if (Math.abs(mesh.uvs[2*i]-0.35) >= 1e-7) continue;
    seam++; close(mesh.verts[3*i],10/3,1e-6);
    [0,0.894427,0.447214].forEach((x,j) => close(n[j],x,1e-6));
  }
  assert.equal(seam,10);
  normals.fill(0,0,6);
  assert.deepEqual(splitOversizedIslands(input,{ limit: 0.35, normals }).normals.slice(0,3),Float32Array.of(0,0,1));
});

test('切块上限按页计算，未切的片复用顶点，零法线可取退化面的默认方向', () => {
  const { mesh } = longStrip();
  for (const [pages,limit,cut,pieces] of [[4,0.07462405625542097,2,30],[1,0.14924811251084194,1,7]]) {
    const r = splitOversizedIslands(mesh,{ pages });
    close(r.limit,limit,1e-12); assert.deepEqual([r.cut,r.pieces,r.normals],[cut,pieces,null]);
  }
  const r = splitOversizedIslands(mesh,{ limit: 1 });
  assert.deepEqual([r.cut,r.pieces,r.mesh.verts.length/3,r.mesh.tris.length/3],[0,0,26,22]);
  const point = makeMesh({ verts: [9,9,9,0,0,0], tris: [1,1,1], uvs: [1,1,0,0] });
  const zero = splitOversizedIslands(point,{ pages: 1, normals: new Float32Array(6) });
  assert.equal(zero.limit,Infinity); assert.deepEqual(zero.normals,Float32Array.of(0,1,0));
  assert.deepEqual(zero.mesh.tris,Uint32Array.of(0,0,0));
  rangeError(() => splitOversizedIslands(makeMesh(triangle)),'需要贴图坐标');
  for (const opts of [{},{ pages: 1, limit: 1 }]) rangeError(() => splitOversizedIslands(mesh,opts),'limit 与 pages 必须且只能给一个');
  rangeError(() => splitOversizedIslands(mesh,{ pages: 2 }),'页数只能是 1、4 或 16');
  rangeError(() => splitOversizedIslands(mesh,{ pages: 4, share: 0 }),'无效的页内占比');
  rangeError(() => splitOversizedIslands(mesh,{ limit: 0 }),'无效的岛长度上限');
  rangeError(() => splitOversizedIslands(mesh,{ limit: Number.MIN_VALUE }),'无效的岛长度上限');
  rangeError(() => splitOversizedIslands(mesh,{ limit: 1, normals: [0,0,0] }),'normals 长度不正确');
  rangeError(() => splitOversizedIslands(mesh,{ limit: 1, normals: new Float32Array(mesh.verts.length).fill(NaN) }),'normals 含有非有限数');
});

test('贴图共线的面切块时整面归到重心所在格，原样输出', () => {
  for (const z of [0.01,0]) {
    const input = makeMesh({ verts: [0,0,0, 1,0,0, 1,0.5,0, 0,0.5,0, 0.5,0,z], tris: [0,1,2, 0,2,3, 0,4,1],
      uvs: [0,0, 1,0, 1,0.5, 0,0.5, 0.5,0], triMat: [0,0,7] });
    const r = splitOversizedIslands(input,{ pages: 1 }), t = r.triSource.indexOf(2);
    assert.ok(r.cut > 0); assert.equal(r.triSource.filter(s => s === 2).length,1);
    assert.equal(r.mesh.triMat[t],7);
    const [lo,hi] = [0,1].map(k => r.mesh.uvs[2*r.mesh.tris[3*t+k]]);
    assert.deepEqual([lo,hi],[0,0.5]);
  }
});

test('候选格上限只统计需要切块的面', () => {
  const { mesh } = longStrip();
  assert.equal(splitOversizedIslands(mesh,{ limit: 1, maxCells: 1 }).cut,0);
  assert.equal(splitOversizedIslands(mesh,{ limit: 0.35, maxCells: 24 }).cut,1);
  rangeError(() => splitOversizedIslands(mesh,{ limit: 0.35, maxCells: 23 }),'切块需要遍历 24 个候选格，超过上限 23');
});

test('分页按面积和部件分配，页间密度一致且保留页边距', () => {
  const m = tiles();
  for (const [pages,gain,pick,fingerprint] of [[1,5.46875,Array(12).fill(0),'c904fdcc'],
    [4,8.2353515625,[0,3,2,0,2,1,3,3,1,0,2,1],'378b34dd'],[16,12.4013671875,[8,7,2,0,5,1,4,3,6,11,10,9],'05478cb7']]) {
    const r = packMultiPageUv(m,{ pages, rotate: false }), gap = 4/1024;
    assert.deepEqual([r.islands,r.pages,r.grid,r.gain,r.fingerprint],[12,pages,Math.sqrt(pages),gain,fingerprint]);
    assert.equal(r.fingerprint,layoutFingerprint(r.mesh));
    assert.deepEqual(r.triPage,Uint8Array.from(pick.flatMap(x => [x,x])));
    if (pages === 1) close(r.fill[0],0.7178,1e-4);
    if (pages === 4) [0.3527,0.5426,0.4883,0.2442].forEach((x,i) => close(r.fill[i],x,1e-4));
    const metrics = atlasMetrics(r.mesh);
    assert.equal(metrics.overlap,0); assert.equal(metrics.outOfRange,0);
    pick.forEach((page,i) => {
      const b = uvBox(r.mesh,[2*i,2*i+1]), x = page%r.grid, y = Math.floor(page/r.grid);
      assert.ok(b.left*r.grid-x >= gap-1e-6 && b.right*r.grid-x <= 1-gap+1e-6);
      assert.ok(b.bottom*r.grid-y >= gap-1e-6 && b.top*r.grid-y <= 1-gap+1e-6);
      close(b.w*r.grid/(0.02*(1+i%4))/gain,1,2e-6);
      close(b.h*r.grid/(0.02*(1+Math.floor(i/2)%3))/gain,1,2e-6);
    });
  }
  const rotated = packMultiPageUv(m,{ pages: 4 });
  assert.equal(rotated.gain,9.8818359375); assert.equal(atlasMetrics(rotated.mesh).overlap,0);
  assert.equal(packMultiPageUv(m,{ pages: 4, cls: [...m.triPart.keys()] }).islands,24);
  rangeError(() => packMultiPageUv(makeMesh(triangle)),'需要贴图坐标');
  rangeError(() => packMultiPageUv(m,{ pages: 2 }),'页数只能是 1、4 或 16');
  rangeError(() => packMultiPageUv(m,{ cls: [-1] }),'cls 长度不正确');
  rangeError(() => packMultiPageUv(m,{ cls: Array(24).fill(-1) }),'cls 含有无效值');
  rangeError(() => packMultiPageUv(m,{ padding: 600 }),'给定间距和分辨率无法容纳所有片');
});

test('指纹按角序和量化贴图坐标计算，与顶点编号无关', () => {
  const m = makeMesh({ ...triangle, uvs: [0,0,1,0,0,1] });
  assert.equal(layoutFingerprint(m),'37924b95');
  m.uvs[2] = 1+1e-4; assert.equal(layoutFingerprint(m),'37924b95');
  m.uvs[2] = 1+1/2048; assert.equal(layoutFingerprint(m),'47a93817');
  m.uvs[2] = 1; m.tris.set([1,2,0]); assert.equal(layoutFingerprint(m),'0cb8cbd5');
  const renumbered = makeMesh({ verts: [0,1,0,0,0,0,1,0,0], tris: [1,2,0], uvs: [0,1,0,0,1,0] });
  assert.equal(layoutFingerprint(renumbered),'37924b95');
  for (const mesh of [makeMesh(triangle),null]) rangeError(() => layoutFingerprint(mesh),'需要贴图坐标');
});

test('重复规划保持网格摘要、来源、块号、页号与法线逐项相同', () => {
  const { mesh, normals } = longStrip(), originalNormals = normals.slice();
  for (const [m,run] of [[bar(),joinRectStrips],[rowQuads(3),m => repackWeightedUv(m,{ weight: [1,1,1.25,1.25,0.7,0.7] })],
    [mesh,m => splitOversizedIslands(m,{ limit: 0.35, normals })],[tiles(),m => packMultiPageUv(m,{ pages: 4 })]]) {
    const original = hashMesh(m), a = run(m);
    assert.equal(hashMesh(m),original); assert.deepEqual(normals,originalNormals);
    const b = run(m);
    assert.equal(hashMesh(m),original); assert.deepEqual(normals,originalNormals);
    assert.equal(hashMesh(a.mesh),hashMesh(b.mesh));
    for (const key of ['triSource','triPiece','triPage','normals','vertexSource','triIsland','islandScale','fingerprint']) assert.deepEqual(a[key],b[key]);
  }
  const original = hashMesh(mesh), fp = layoutFingerprint(mesh);
  assert.equal(hashMesh(mesh),original); assert.equal(layoutFingerprint(mesh),fp); assert.equal(hashMesh(mesh),original);
});

test('非矩形片的最长边也参与条带上限，小部件的片在同一页', () => {
  const m = bar(0.6), n = m.verts.length/3;
  assert.equal(joinRectStrips(m).joined,0);
  const withTriangle = makeMesh({ verts: [...m.verts,0,0,5,1,0,5,0,1,5], tris: [...m.tris,n,n+1,n+2],
    uvs: [...m.uvs,0.6,0.5,0.9,0.5,0.6,0.8], triPart: [...m.triPart,1] });
  assert.equal(joinRectStrips(withTriangle).joined,4);
  const sizes = rowMesh(4,3,i => [0,0,i < 2 ? 1 : 0.1,1],i => Number(i >= 2));
  const r = packMultiPageUv(sizes,{ pages: 4 });
  assert.deepEqual(r.triPage,Uint8Array.of(0,0,1,1,2,2,3,3));
  const small = rowMesh(4,3,i => [0,0,i < 2 ? 1 : 0.05,1],i => Number(i >= 2));
  assert.deepEqual(packMultiPageUv(small,{ pages: 4 }).triPage,Uint8Array.of(0,0,1,1,2,2,2,2));
});

function faceArea(mesh, t) {
  const [x,y,z] = edge(mesh,t,0,'verts',3), [u,v,w] = edge(mesh,t,1,'verts',3);
  return norm([y*w-z*v,z*u-x*w,x*v-y*u])/2;
}
function areaBySource(r, count) {
  const sums = new Float64Array(count);
  r.triSource.forEach((f,t) => { sums[f] += faceArea(r.mesh,t); });
  return sums;
}

test('切块按格尺度判退化，极扁的三角形切开后面积不丢', () => {
  const flat = makeMesh({ ...triangle, uvs: [0,0,1,0,0,1e-8] }), r = splitOversizedIslands(flat,{ pages: 1 });
  assert.ok(r.mesh.tris.length > 0); assert.ok(r.triSource.every(f => f === 0));
  close(areaBySource(r,1)[0],0.5,1e-9);
  assert.equal(atlasMetrics(r.mesh).flipped,0);
});

test('贴近格线又横跨格线的面只按一侧归属，各原面面积守恒', () => {
  const points = [[0,0],[0.5-4e-7,0],[0.5+4e-7,0],[1,0],[0,0.1],[0.5,0.1],[1,0.1]];
  const m = makeMesh({ verts: points.flatMap(([u,v]) => [u,v,0]), uvs: points.flat(), tris: [0,1,5, 0,5,4, 1,2,5, 2,3,5, 3,6,5] });
  const r = splitOversizedIslands(m,{ limit: 0.5 }), sums = areaBySource(r,5);
  assert.equal(r.cut,1);
  for (let t = 0; t < 5; t++) close(sums[t]/faceArea(m,t),1,1e-9);
});

test('切块的候选格总数超过上限时报错，不先遍历', () => {
  const m = makeMesh({ ...triangle, uvs: [0,0,1,0,0,1] });
  assert.throws(() => splitOversizedIslands(m,{ limit: 1/16384 }),
    { name: 'RangeError', message: '切块需要遍历 268435456 个候选格，超过上限 4194304' });
});

test('权重比例让非退化面在单精度下坍缩时拒绝', () => {
  const m = makeMesh({ verts: [0,0,0,1,0,0,0,1,0, 0,0,5,1,0,5,0,1,5], tris: [0,1,2,3,4,5],
    uvs: [0.1,0.1,0.4,0.1,0.1,0.4, 0.5,0.5,0.8,0.5,0.5,0.8] });
  rangeError(() => repackWeightedUv(m,{ weight: [1,1e-12] }),'权重比例过大，第 1 个面的贴图坐标在单精度下坍缩');
  assert.equal(repackWeightedUv(m,{ weight: [1,1e-3] }).islands,2);
});

test('矩形判定按真实边界验四边，重复的半片三角形不能借包围盒补出的边拼条', () => {
  const a = [0,0.5,0, 1,0.5,0, 1,0.75,0, 0,0.75,0], aUv = [0,0, 0.2,0, 0.2,0.05, 0,0.05];
  const real = makeMesh({ verts: [...a, 0,0.25,0, 1,0.25,0, 1,0.5,0, 0,0.5,0], tris: [0,1,2, 0,2,3, 4,5,6, 4,6,7],
    uvs: [...aUv, 0.5,0, 0.7,0, 0.7,0.05, 0.5,0.05] });
  assert.equal(joinRectStrips(real).joined,2);
  const doubled = makeMesh({ verts: [...a, 0,0.25,0, 1,0.25,0, 1,0.5,0], tris: [0,1,2, 0,2,3, 4,5,6, 4,5,6],
    uvs: [...aUv, 0.5,0, 0.7,0, 0.7,0.05] });
  assert.deepEqual([joinRectStrips(doubled).before,joinRectStrips(doubled).joined],[2,0]);
});
