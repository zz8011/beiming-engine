// 纯数据验收：贴图字节、导出基底、射线参考与 PNG 回读。
import test from 'node:test';
import assert from 'node:assert/strict';
import { inflateSync } from 'node:zlib';
import { makeMesh, mergeMeshes, buildBvh, occluded } from '../../engine/form/bvh.js';
import { buildAtlas } from '../../engine/form/uv.js';
import { bakePbrMaps, dilateGutter, encodePngRgb } from '../../engine/native/bridge/bake-maps.mjs';

function quad() {
  return makeMesh({ verts: [0,0,0, 1,0,0, 1,0,-1, 0,0,-1], tris: [0,1,2, 0,2,3], uvs: [0,0, 1,0, 1,1, 0,1] });
}

function quadMirror() {
  return makeMesh({ ...quad(), uvs: [1,0, 0,0, 0,1, 1,1] });
}

function quadLayer(low, height, material, reversed = false) {
  return makeMesh({ verts: low.verts.map((x,i) => i%3 === 1 ? height : x),
    tris: reversed ? [0,2,1, 0,3,2] : low.tris, triMat: [material,material] });
}

function tiltHigh(axis, deg) {
  const s = Math.sin(deg*Math.PI/180), c = Math.cos(deg*Math.PI/180);
  const e1 = axis === 'v' ? [1,0,0] : [c,-s,0], e2 = axis === 'v' ? [0,s,c] : [0,0,1];
  const verts = [[-1.5,-1.5],[1.5,-1.5],[1.5,1.5],[-1.5,1.5]].flatMap(([i,j]) =>
    [0.5,0,-0.5].map((x,k) => x + i*e1[k] + j*e2[k]));
  return makeMesh({ verts, tris: [0,2,1, 0,3,2] });
}

function box8(cx, cy, cz, sx, sy, sz) {
  const verts = Array.from({ length: 8 }, (_, i) => [
    cx + (i&1 ? sx : -sx)/2, cy + (i&2 ? sy : -sy)/2, cz + (i&4 ? sz : -sz)/2,
  ]).flat();
  return makeMesh({ verts, tris: [0,2,1, 1,2,3, 4,5,6, 5,7,6, 0,1,4, 1,5,4, 2,6,3, 3,6,7, 0,4,2, 2,4,6, 1,3,5, 3,7,5] });
}

function icosphere(level) {
  const t = (1+Math.sqrt(5))/2;
  const unit = p => { const length = Math.hypot(...p); return p.map(x => x/length); };
  const verts = [[-1,t,0],[1,t,0],[-1,-t,0],[1,-t,0],[0,-1,t],[0,1,t],
    [0,-1,-t],[0,1,-t],[t,0,-1],[t,0,1],[-t,0,-1],[-t,0,1]].map(unit);
  let faces = [[0,11,5],[0,5,1],[0,1,7],[0,7,10],[0,10,11],[1,5,9],[5,11,4],[11,10,2],[10,7,6],[7,1,8],
    [3,9,4],[3,4,2],[3,2,6],[3,6,8],[3,8,9],[4,9,5],[2,4,11],[6,2,10],[8,6,7],[9,8,1]];
  for (let step = 0; step < level; step++) {
    const edges = new Map();
    function midpoint(i,j) {
      const key = Math.min(i,j) + '/' + Math.max(i,j);
      if (!edges.has(key)) {
        edges.set(key, verts.length);
        verts.push(unit(verts[i].map((x,k) => (x+verts[j][k])/2)));
      }
      return edges.get(key);
    }
    faces = faces.flatMap(([a,b,c]) => {
      const ab = midpoint(a,b), bc = midpoint(b,c), ca = midpoint(c,a);
      return [[a,ab,ca],[b,bc,ab],[c,ca,bc],[ab,bc,ca]];
    });
  }
  return makeMesh({ verts: verts.flat(), tris: faces.flat() });
}

function floor(n) {
  const verts = [], uvs = [], tris = [];
  for (let j = 0; j <= n; j++) {
    for (let i = 0; i <= n; i++) {
      const x = -2+4*i/n, z = -2+4*j/n;
      verts.push(x,0,z);
      uvs.push((x+2)/4,(2-z)/4);
      if (j < n && i < n) {
        const a = j*(n+1)+i, b = a+1, c = a+n+1, d = c+1;
        tris.push(a,c,b, b,c,d);
      }
    }
  }
  return makeMesh({ verts, uvs, tris });
}

const pixel = (rgb, i) => Array.from(rgb.subarray(3*i, 3*i+3));
const bytes = a => Buffer.from(a.buffer, a.byteOffset, a.byteLength);
const small = { resolution: 16 };

test('平板同模覆盖全图，返回平法线、默认 ORM 及导出基底', () => {
  const low = quad(), result = bakePbrMaps(low, null, small);
  assert.equal(result.width, 16);
  assert.equal(result.height, 16);
  assert.equal(result.bakedTexels, 256);
  assert.equal(result.dilatedTexels, 0);
  assert.equal(result.meanAo, 1);
  assert.equal(result.meanNormalDeltaDeg, 0);
  assert.equal(result.albedoRgb, null);
  assert.equal(result.mesh.verts.length, 12);
  assert.ok(result.normals instanceof Float32Array && result.tangents instanceof Float32Array);
  for (let i = 0; i < 256; i++) {
    assert.equal(result.mask[i], 1);
    assert.deepEqual(pixel(result.normalRgb,i), [128,128,255]);
    assert.deepEqual(pixel(result.ormRgb,i), [255,204,0]);
  }
  for (let i = 0; i < 4; i++) {
    assert.deepEqual(pixel(result.normals,i), [0,1,0]);
    assert.deepEqual([...result.tangents.subarray(4*i,4*i+4)], [1,0,0,1]);
  }
  assert.deepEqual(bakePbrMaps(low, low, small), result);
});

test('斜面的绿通道朝 v 增大，镜像 u 翻转红通道与切线符号', () => {
  for (const [low, axis, expected, sign] of [
    [quad(), 'v', [128,150,253], 1], [quadMirror(), 'v', [128,150,253], -1],
    [quad(), 'u', [150,128,253], 1], [quadMirror(), 'u', [105,128,253], -1],
  ]) {
    const result = bakePbrMaps(low, tiltHigh(axis,10), small);
    assert.equal(result.bakedTexels, 256);
    assert.ok(Math.abs(result.meanNormalDeltaDeg - 10) < 1e-6);
    for (let i = 0; i < 256; i++) assert.deepEqual(pixel(result.normalRgb,i), expected);
    for (let i = 3; i < result.tangents.length; i += 4) assert.equal(result.tangents[i], sign);
  }
});

test('正向与镜像图岛共用的顶点拆开，两面的每个角保留各自的手性', () => {
  const low = { verts: [0,0,0, 1,0,0, 0,0,-1, -1,0,0, 0,0,1], tris: [0,1,2, 0,3,4],
    uvs: [0.5,0.5, 1,0.5, 0.5,1, 1,0.5, 0.5,0] };
  const { mesh, tangents } = bakePbrMaps(low,null,small);
  assert.deepEqual(Array.from(mesh.tris,id => tangents[4*id+3]), [1,1,1, -1,-1,-1]);
  assert.notEqual(mesh.tris[0],mesh.tris[3]);
  assert.equal(mesh.verts.length/3,6);
});

test('无朝向面的切线由输出顶点的平滑法线决定', () => {
  const box = box8(0,0,0,1,1,1);
  const uvs = Array.from({ length: 8 }, (_,i) => [i&1, (i>>1)&1]).flat();
  const { mesh, normals, tangents } = bakePbrMaps({ ...box, uvs },null,{ ...small, creaseDeg:100 });
  // 仅前后四个三角形具有 UV 面积，其余八个三角形共用无朝向类。
  for (const id of mesh.tris.subarray(12)) {
    const [x,y,z] = pixel(normals,id);
    const v = Math.abs(y) < 0.9 ? [z,0,-x] : [0,-z,y], len = Math.hypot(...v);
    for (let k = 0; k < 3; k++) assert.ok(Math.abs(tangents[4*id+k] - v[k]/len) < 1e-7);
    assert.equal(tangents[4*id+3],1);
  }
});

test('折痕按三角形面积加权拆点，UV 片界的重复位置共享角法线', () => {
  const box = box8(0,0,0,1,1,1);
  const uvs = Array.from({ length: 8 }, (_,i) => [0.1+0.8*(i&1), 0.1+0.8*((i>>1)&1)]).flat();
  const hard = bakePbrMaps({ ...box, uvs }, null, small);
  const soft = bakePbrMaps({ ...box, uvs }, null, { ...small, creaseDeg: 100 });
  assert.equal(hard.mesh.verts.length/3, 24);
  assert.deepEqual(pixel(hard.normals,0), [0,0,-1]);
  assert.equal(soft.mesh.verts.length/3, 16);
  assert.deepEqual(pixel(soft.normals,0), Array(3).fill(Math.fround(-1/Math.sqrt(3))));
  for (const [k,x] of [-2/3,1/3,-2/3].entries()) assert.ok(Math.abs(soft.normals[3+k]-x) < 1e-7);
  for (const { mesh } of [hard,soft]) assert.deepEqual([...mesh.tris.subarray(0,6)], [0,1,2,2,1,3]);
  const atlas = buildAtlas(box).mesh;
  const seams = bakePbrMaps(atlas, null, { ...small, creaseDeg: 100 });
  assert.equal(atlas.verts.length/3, 24);
  assert.equal(seams.mesh.verts.length/3, 24);
  const expected = new Map();
  for (let i = 0; i < 16; i++) {
    const key = pixel(soft.mesh.verts,i).join(','), normal = pixel(soft.normals,i);
    if (expected.has(key)) assert.deepEqual(normal, expected.get(key));
    expected.set(key,normal);
  }
  assert.equal(expected.size,8);
  for (let i = 0; i < 24; i++) assert.deepEqual(pixel(seams.normals,i), expected.get(pixel(seams.mesh.verts,i).join(',')));
});

// 从导出的顶点属性独立重建每个像素的世界法线，同时核对重叠面归属与覆盖集合。
function checkSphere(result) {
  const { mesh, normals, tangents, mask, normalRgb, width, height } = result;
  const seen = new Uint8Array(mask.length);
  let count = 0, max = 0, sum = 0;
  const dot = (a,b) => a.reduce((v,x,k) => v+x*b[k],0);
  const unit = a => { const len = Math.hypot(...a); return a.map(x => x/len); };
  for (let h = 0; h < mesh.tris.length; h += 3) {
    const ids = [...mesh.tris.subarray(h,h+3)];
    const X = ids.map(i => mesh.uvs[2*i]*width), Y = ids.map(i => (1-mesh.uvs[2*i+1])*height);
    if (Math.max(...X) < 0.5 || Math.min(...X) > width-0.5 || Math.max(...Y) < 0.5 || Math.min(...Y) > height-0.5) continue;
    const det = (Y[1]-Y[2])*(X[0]-X[2]) + (X[2]-X[1])*(Y[0]-Y[2]);
    if (Math.abs(det) < 1e-10) continue;
    const bound = (p, size) => Math.max(0,Math.min(size-1,p));
    const yEnd = bound(Math.ceil(Math.max(...Y)),height), xEnd = bound(Math.ceil(Math.max(...X)),width);
    for (let y = bound(Math.floor(Math.min(...Y)),height); y <= yEnd; y++) {
      for (let x = bound(Math.floor(Math.min(...X)),width); x <= xEnd; x++) {
        const i = y*width+x, dx = x+0.5-X[2], dy = y+0.5-Y[2];
        const a = ((Y[1]-Y[2])*dx+(X[2]-X[1])*dy)/det, b = ((Y[2]-Y[0])*dx+(X[0]-X[2])*dy)/det;
        const w = [a,b,1-a-b];
        if (seen[i] || Math.min(...w) < -1e-4) continue;
        seen[i] = 1;
        assert.equal(mask[i],1);
        function interp(data, stride, k) { return ids.reduce((s,id,j) => s+w[j]*data[stride*id+k],0); }
        const radial = unit([0,1,2].map(k => interp(mesh.verts,3,k)));
        const n = unit([0,1,2].map(k => interp(normals,3,k)));
        const t0 = [0,1,2].map(k => interp(tangents,4,k)), projection = dot(n,t0);
        const t = unit(t0.map((v,k) => v-projection*n[k]));
        const bitangent = [n[1]*t[2]-n[2]*t[1], n[2]*t[0]-n[0]*t[2], n[0]*t[1]-n[1]*t[0]];
        const [r,g,blue] = pixel(normalRgb,i).map(v => 2*v/255-1), sign = interp(tangents,4,3) < 0 ? -1 : 1;
        const decoded = unit(t.map((v,k) => r*v+g*sign*bitangent[k]+blue*n[k]));
        const angle = Math.acos(Math.min(1,Math.max(-1,dot(decoded,radial))))*180/Math.PI;
        sum += angle;
        max = Math.max(max,angle);
        count++;
      }
    }
  }
  assert.equal(count, result.bakedTexels);
  assert.deepEqual(seen, mask.map(v => Number(v === 1)));
  assert.ok(max < 1.5 && sum/count < 0.4, '球面角误差 max=' + max + ' mean=' + sum/count);
  return { max, mean: sum/count };
}

test('高模球面解码与径向一致，两次烘焙与 PNG 逐字节相同且输入完整', t => {
  const low = buildAtlas(icosphere(2)).mesh, high = icosphere(4);
  const snapshot = structuredClone([low, high]);
  const run = () => {
    const out = bakePbrMaps(low, high, { resolution: 256 });
    assert.deepEqual([low, high], snapshot);
    return out;
  };
  const first = run(), second = run();
  for (const field of ['normalRgb','ormRgb','mask','normals','tangents']) assert.deepEqual(bytes(first[field]), bytes(second[field]));
  assert.deepEqual(first, second);
  assert.deepEqual(encodePngRgb(first.normalRgb,256,256), encodePngRgb(first.normalRgb,256,256));
  assert.equal(first.mesh.verts.length, low.verts.length);
  assert.equal(first.mesh.verts.length/3, 386);
  assert.ok(first.meanAo > 0.999);
  assert.ok(first.meanNormalDeltaDeg > 0.2 && first.meanNormalDeltaDeg < 0.8);
  const error = checkSphere(first);
  t.diagnostic('球面解码误差 max=' + error.max.toFixed(3) + '° mean=' + error.mean.toFixed(3) + '°');
});

test('地面与盒子的遮蔽对照 64 条余弦加权射线，近壁与盒底确实变暗', t => {
  const box = makeMesh({ ...box8(0,0.5,0,1,1,1), uvs: new Float32Array(16) });
  const mesh = mergeMeshes([floor(8), box]), bvh = buildBvh(mesh);
  const { ormRgb, mask, bakedTexels } = bakePbrMaps(mesh, null, { resolution: 128, aoRadius: 0.4 });
  assert.equal(bakedTexels, 16384);
  assert.ok(Math.abs(ormRgb[3*(64*128+81)]-145) <= 3);
  assert.equal(ormRgb[3*(2*128+2)], 255);
  let min = 255;
  for (let i = 0; i < mask.length; i++) if (mask[i] === 1) min = Math.min(min,ormRgb[3*i]);
  assert.ok(min <= 10);
  const directions = Array.from({ length: 64 }, (_,m) => {
    const s = (m+0.5)/64, phi = m*Math.PI*(3-Math.sqrt(5));
    return [Math.sqrt(s)*Math.sin(phi), Math.sqrt(1-s), Math.sqrt(s)*Math.cos(phi)];
  });
  let n = 0, sumA = 0, sumB = 0, sumAA = 0, sumBB = 0, sumAB = 0, error = 0;
  for (let y = 0; y < 128; y += 4) {
    for (let x = 0; x < 128; x += 4) {
      const wx = 4*(x+0.5)/128-2, wz = 2-4*(1-(y+0.5)/128);
      if (Math.abs(wx) <= 0.5 && Math.abs(wz) <= 0.5) continue;
      const origin = [wx,1e-4*0.4,wz];
      const a = ormRgb[3*(y*128+x)]/255, b = directions.filter(d => !occluded(bvh,origin,d,{tMax:0.4})).length/64;
      error += Math.abs(a-b);
      sumA += a; sumB += b; sumAA += a*a; sumBB += b*b; sumAB += a*b; n++;
    }
  }
  const correlation = (n*sumAB-sumA*sumB)/Math.sqrt((n*sumAA-sumA*sumA)*(n*sumBB-sumB*sumB));
  assert.equal(n, 960);
  assert.ok(error/n < 0.05 && correlation >= 0.90, 'MAE=' + error/n + ' r=' + correlation);
  t.diagnostic('遮蔽 MAE=' + (error/n).toFixed(4) + ' r=' + correlation.toFixed(4));
});

test('遮蔽改用弯曲法线方式时多出四通道弯曲法线图，默认方式逐字节不变', () => {
  const box = makeMesh({ ...box8(0,0.5,0,1,1,1), uvs: new Float32Array(16) });
  const mesh = mergeMeshes([floor(8), box]), options = { resolution: 128, aoRadius: 0.4 };
  const base = bakePbrMaps(mesh, null, options), named = bakePbrMaps(mesh, null, { ...options, aoMode: 'sdf13' });
  assert.equal('bentRgba' in base, false);
  assert.deepStrictEqual(Object.keys(named), Object.keys(base));
  for (const key of ['normalRgb', 'ormRgb', 'mask']) assert.deepStrictEqual(bytes(named[key]), bytes(base[key]));
  const bent = bakePbrMaps(mesh, null, { ...options, aoMode: 'hybrid-bent' });
  const again = bakePbrMaps(mesh, null, { ...options, aoMode: 'hybrid-bent' });
  assert.deepStrictEqual(bytes(again.bentRgba), bytes(bent.bentRgba));
  assert.deepStrictEqual(bytes(again.ormRgb), bytes(bent.ormRgb));
  assert.deepStrictEqual(bytes(bent.normalRgb), bytes(base.normalRgb));
  assert.equal(bent.bentRgba.length, 4*128*128);
  for (let i = 0; i < bent.mask.length; i++) assert.equal(bent.bentRgba[4*i+3], bent.ormRgb[3*i]);
  // 空旷的角上方向就是朝上的法线、全开；贴着盒子 +x 壁的地面方向偏向 +x、变暗。
  const at = i => Array.from(bent.bentRgba.subarray(4*i, 4*i+4));
  assert.deepStrictEqual(at(2*128+2), [128, 255, 128, 255]);
  const [x, y, , open] = at(64*128+81);
  assert.ok(x >= 150 && y >= 200 && open <= 200, 'x=' + x + ' y=' + y + ' a=' + open);
  assert.throws(() => bakePbrMaps(mesh, null, { ...options, aoMode: 'bent' }), RangeError);
});

test('弯曲法线图随图岛外扩，够不着的像素解码后无方向', () => {
  const mesh = { verts: [0,0,0, 1,0,0, 0,0,-1], tris: [0,1,2], uvs: [0.25,0.25, 0.5,0.25, 0.25,0.5] };
  const { mask, bentRgba, ormRgb } = bakePbrMaps(mesh, null, { resolution: 32, aoMode: 'hybrid-bent' });
  assert.equal(mask.filter(x => x === 0).length, 476);
  for (let i = 0; i < mask.length; i++) {
    const texel = Array.from(bentRgba.subarray(4*i, 4*i+4));
    assert.deepStrictEqual(texel, mask[i] ? [128, 255, 128, ormRgb[3*i]] : [128, 128, 128, 0]);
  }
});

test('外扩仅用轮初供体，整数平均，多图与四通道共用掩码', () => {
  const mask = new Uint8Array(35), maps = Array.from({ length: 3 }, () => new Uint8Array(35));
  mask[17] = mask[18] = 1;
  maps.forEach((map,k) => { map[17] = [10,20,30][k]; map[18] = [11,21,255][k]; });
  const color = (x,y) => maps.map(map => map[y*7+x]);
  assert.equal(dilateGutter(maps,mask,7,5,1),10);
  assert.deepEqual(Array.from({ length: 5 }, (_,y) => mask.subarray(y*7,y*7+7).join('')),
    ['0000000','0022220','0021120','0022220','0000000']);
  assert.deepEqual(color(3,1),[10,20,142]);
  assert.deepEqual(color(4,1),[10,20,142]);
  assert.deepEqual(color(2,2),[10,20,30]);
  assert.deepEqual(color(5,3),[11,21,255]);
  assert.equal(dilateGutter(maps,mask,7,5,1),18);
  assert.deepEqual(color(1,0),[10,20,30]);
  assert.deepEqual(color(6,4),[11,21,255]);
  assert.deepEqual(color(0,0),[0,0,0]);
  assert.equal(mask[0],0);
  assert.equal(dilateGutter(maps,mask,7,5,8),5);
  const rgba = new Uint8Array(16);
  rgba.set([1,2,3,4]);
  assert.equal(dilateGutter([rgba],Uint8Array.of(1,0,0,0),2,2),3);
  assert.deepEqual([...rgba], [1,2,3,4, 1,2,3,4, 1,2,3,4, 1,2,3,4]);
});

test('三角形图岛扩八圈，远处像素保留背景', () => {
  const mesh = { verts: [0,0,0, 1,0,0, 0,0,-1], tris: [0,1,2], uvs: [0.25,0.25, 0.5,0.25, 0.25,0.5] };
  const { mask, bakedTexels, dilatedTexels, normalRgb, ormRgb, albedoRgb } = bakePbrMaps(mesh, null,
    { resolution: 32, materials: [{ color: [1,0,0] }] });
  assert.equal(bakedTexels,36);
  assert.equal(dilatedTexels,512);
  assert.equal(mask.filter(x => x === 0).length,476);
  assert.deepEqual(pixel(normalRgb,0),[128,128,255]);
  assert.deepEqual(pixel(ormRgb,0),[255,204,0]);
  assert.deepEqual(pixel(albedoRgb,0),[189,199,214]);
  for (let i = 0; i < mask.length; i++) if (mask[i]) assert.deepEqual(pixel(albedoRgb,i),[255,0,0]);
});

test('整面落在像素中心范围外时，四条图边都不会误收像素', () => {
  const low = { verts: [0,0,0, 1,0,0, 0,0,-1], tris: [0,1,2] };
  const left = [[-10,1],[-0.00001,1],[-0.00001,0]];
  for (const side of [left, left.map(([u,v]) => [1-u,v]), left.map(([u,v]) => [v,u]), left.map(([u,v]) => [v,1-u])]) {
    assert.throws(() => bakePbrMaps({ ...low, uvs: side.flat() },null,{ resolution:512 }),RangeError);
  }
  assert.throws(() => bakePbrMaps({ ...low, uvs: [-6250,1, -0.125,1, -0.125,0] },null,small),RangeError);
});

test('部分在图内的大三角形仍按重心容差检查边缘像素', () => {
  const low = { verts: [0,0,0, 1,0,0, 0,0,-1], tris: [0,1,2], uvs: [-128,1, 0.03125,1, 0.031,0] };
  const result = bakePbrMaps(low,null,small);
  assert.equal(result.bakedTexels,16);
  for (let y = 0; y < 16; y++) assert.equal(result.mask[y*16],1);
});

function decodePng(png, width, height) {
  assert.ok(Buffer.isBuffer(png));
  assert.equal(png.subarray(0,8).toString('hex'),'89504e470d0a1a0a');
  assert.equal(png.subarray(-12).toString('hex'),'0000000049454e44ae426082');
  let raw;
  const chunks = [];
  for (let at = 8; at < png.length;) {
    const length = png.readUInt32BE(at), type = png.toString('ascii',at+4,at+8);
    chunks.push(type);
    const data = png.subarray(at+8,at+8+length);
    let crc = -1;
    for (const b of png.subarray(at+4,at+8+length)) {
      crc ^= b;
      for (let bit = 0; bit < 8; bit++) crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
    }
    assert.equal(png.readUInt32BE(at+8+length), (~crc) >>> 0);
    if (type === 'IHDR') {
      assert.equal(data.readUInt32BE(0),width);
      assert.equal(data.readUInt32BE(4),height);
      assert.deepEqual([...data.subarray(8)],[8,2,0,0,0]);
    }
    if (type === 'IDAT') raw = inflateSync(data);
    at += 12 + length;
  }
  assert.deepEqual(chunks,['IHDR','IDAT','IEND']);
  const stride = 3*width, rgb = new Uint8Array(height*stride), filters = [];
  assert.equal(raw.length,height*(stride+1));
  for (let y = 0; y < height; y++) {
    const start = y*(stride+1), filter = raw[start];
    filters.push(filter);
    assert.ok([0,1,2,4].includes(filter));
    for (let k = 0; k < stride; k++) {
      const off = y*stride+k, a = k >= 3 ? rgb[off-3] : 0;
      const b = y ? rgb[off-stride] : 0, c = y && k >= 3 ? rgb[off-stride-3] : 0;
      const predictors = [a,b,c], distances = predictors.map(v => Math.abs(a+b-c-v));
      const paeth = predictors[distances.indexOf(Math.min(...distances))];
      rgb[off] = raw[start+1+k] + [0,a,b,0,paeth][filter];
    }
  }
  return { rgb, filters };
}

test('PNG 文件头、逐块 CRC、逐行过滤器及反过滤的像素一致', () => {
  const rgb = Uint8Array.from({ length: 45 }, (_,i) => (i*37 + (i>>3)*11) & 255);
  const png = encodePngRgb(rgb,5,3);
  assert.equal(png.subarray(0,33).toString('hex'),'89504e470d0a1a0a0000000d4948445200000005000000030802000000d45452af');
  assert.deepEqual(decodePng(png,5,3), { rgb, filters: [2,0,2] });
  const flat = new Uint8Array(64*64*3).fill(128);
  const decoded = decodePng(encodePngRgb(flat,64,64),64,64);
  assert.deepEqual(decoded.rgb,flat);
  assert.ok(decoded.filters.every(f => f === 4));
});

test('按命中面的材质打包 ORM，线性顶点色乘材质颜色后编码 sRGB', () => {
  const colors = new Float32Array(12).fill(0.5);
  const low = makeMesh({ ...quad(), colors, triMat: [0,1] });
  const materials = [{ roughness: 0.25, metalness: 1, color: [1,0.2,0] }, { roughness: 0.5 }];
  const { ormRgb, albedoRgb } = bakePbrMaps(low,null,{ ...small, materials });
  assert.deepEqual(pixel(ormRgb,255),[255,64,255]);
  assert.deepEqual(pixel(albedoRgb,255),[188,89,0]);
  assert.deepEqual(pixel(ormRgb,0),[255,128,0]);
  assert.deepEqual(pixel(albedoRgb,0),[188,188,188]);
  assert.deepEqual(pixel(bakePbrMaps(low,null,small).albedoRgb,0),[188,188,188]);
  assert.equal(bakePbrMaps(quad(),null,small).albedoRgb,null);
});

test('高模投射与最近点回退均取高模面的材质、重心及同侧法线', () => {
  const low = quad();
  const colors = [0,0,0, 1,0,0, 1,0,0, 0,0,0], materials = [{}, { metalness: 1 }];
  for (const [height, reverse] of [[0.01,false],[0.5,false],[0.01,true]]) {
    const high = makeMesh({ verts: [-1,height,1, 2,height,1, 2,height,-2, -1,height,-2],
      tris: reverse ? [0,2,1, 0,3,2] : low.tris, colors, triMat: [1,1] });
    const result = bakePbrMaps(low,high,{ ...small, materials });
    for (let i = 0; i < 256; i++) {
      const linear = (1 + (i%16+0.5)/16)/3;
      const red = Math.round(255*(1.055*Math.pow(linear,1/2.4)-0.055));
      assert.deepEqual(pixel(result.albedoRgb,i),[red,0,0]);
      assert.equal(result.ormRgb[3*i+2],255);
      assert.deepEqual(pixel(result.normalRgb,i),[128,128,255]);
    }
  }
});

test('微小方板的笼距随低模对角线缩放，命中原平面', () => {
  const low = quad();
  low.verts = low.verts.map(x => x*1e-5);
  const high = mergeMeshes([quadLayer(low,0,0),quadLayer(low,5e-6,1)]);
  const { ormRgb } = bakePbrMaps(low,high,{ ...small, materials:[{roughness:0.25},{roughness:0.75}] });
  for (let i = 0; i < 256; i++) assert.equal(ormRgb[3*i+1],64);
});

test('射线穿过反向面后接受正向面，第八次仍被拒才回退最近点', () => {
  const low = quad(), materials = [{ roughness:0.25 },{ roughness:0.75 }];
  for (const rejected of [1,7,8]) {
    const layers = Array.from({ length: rejected }, (_,i) => quadLayer(low,0.005*(i+1),1,true));
    layers.push(quadLayer(low,-0.03,0));
    const { normalRgb, ormRgb } = bakePbrMaps(low,mergeMeshes(layers),{ ...small, materials });
    for (let i = 0; i < 256; i++) {
      assert.equal(ormRgb[3*i+1], rejected === 8 ? 191 : 64);
      assert.deepEqual(pixel(normalRgb,i),[128,128,255]);
    }
  }
});

test('超大方板产生非有限遮蔽时抛出 RangeError', () => {
  const low = quad();
  assert.throws(() => bakePbrMaps({ ...low, verts:low.verts.map(x => x*1e40) },null,small),RangeError);
});

test('UV 重叠归先到的面，低模属性按重新编号复制，未引用的顶点被剔除', () => {
  const mesh = makeMesh({ verts: [0,0,0, 1,0,0, 0,0,-1, 2,0,-1], tris: [0,1,2, 0,1,2],
    uvs: [0,0,1,0,0,1,1,1], colors: [1,0,0, 0,1,0, 0,0,1, 1,1,1], triMat: [3,0], triPart: [1,0], partNames: ['a','b'] });
  const result = bakePbrMaps(mesh,null,{ ...small, materials: [{ metalness: 1 }] });
  for (let i = 0; i < result.mask.length; i++) if (result.mask[i] === 1) assert.equal(result.ormRgb[3*i+2],0);
  for (const [key, size] of [['verts',3],['uvs',2],['colors',3]]) {
    assert.deepEqual(result.mesh[key],mesh[key].slice(0,3*size));
    assert.notEqual(result.mesh[key].buffer,mesh[key].buffer);
  }
  for (const key of ['tris','triMat','triPart','partNames']) {
    assert.deepEqual(result.mesh[key],mesh[key]);
    assert.notEqual(result.mesh[key],mesh[key]);
  }
});

test('非法输入抛错，距离场与半径错误原样传出', () => {
  const low = quad(), noFaces = { ...low, tris: [] };
  const noUv = { verts: low.verts, tris: low.tris };
  assert.throws(() => bakePbrMaps(noUv,null,small),RangeError);
  assert.throws(() => bakePbrMaps(noFaces,null,small),RangeError);
  assert.throws(() => bakePbrMaps(low,noFaces,small),RangeError);
  assert.throws(() => bakePbrMaps({ ...low, uvs: new Float32Array(8) },null,small),RangeError);
  assert.throws(() => bakePbrMaps({ ...low, tris: [0,1,5] },null,small),/tris 顶点索引越界/);
  for (const [key, values] of [
    ['resolution',[8,4096,1.5]], ['creaseDeg',[0,181,NaN]], ['cage',[0,Infinity]], ['aoRadius',[0]], ['sdfRes',[15]],
    ['materials',[{},null,[{ roughness: 1.5 }],[{ metalness: NaN }],[{ color: [1,2] }],[{ color: [-1,0,0] }]]],
  ]) for (const value of values) assert.throws(() => bakePbrMaps(low,null,{ ...small, [key]: value }),RangeError);
  const data = new Uint8Array(4);
  assert.throws(() => dilateGutter([data],data,2,2,65),RangeError);
  assert.throws(() => dilateGutter([data],data,3,2),RangeError);
  assert.throws(() => dilateGutter([data.subarray(1)],data,2,2),RangeError);
  assert.throws(() => dilateGutter([new Float32Array(4)],data,2,2),TypeError);
  assert.throws(() => dilateGutter([data],[],2,2),TypeError);
  assert.throws(() => encodePngRgb(data,1,1),RangeError);
  assert.throws(() => encodePngRgb([],1,1),TypeError);
  assert.throws(() => encodePngRgb(data,16385,1),RangeError);
});

test('退化面的三个角都用朝上的法线，相邻有效面的切线逐位不变', () => {
  const q = quad();
  const degenerate = { verts: [...q.verts,0.5,0,0], tris: [...q.tris,0,1,4], uvs: [...q.uvs,0.5,0] };
  const result = bakePbrMaps(degenerate,null,small);
  assert.equal(result.bakedTexels,256);
  for (const id of result.mesh.tris.subarray(-3)) assert.deepEqual(pixel(result.normals,id),[0,1,0]);
  const clean = bakePbrMaps(q,null,small);
  for (let h = 0; h < q.tris.length; h++) {
    const i = 4*result.mesh.tris[h], j = 4*clean.mesh.tris[h];
    assert.deepEqual(bytes(result.tangents.subarray(i,i+4)),bytes(clean.tangents.subarray(j,j+4)));
  }
});
