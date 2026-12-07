import test from 'node:test';
import assert from 'node:assert/strict';
import { buildBvh, hashMesh, makeMesh, mergeMeshes, occluded } from '../../engine/form/bvh.js';
import {
  SURFACE_CLASS_NAMES, computeOpenness, computeCurvature, computeStaticLight,
  classifyFaces, computeSurfaceWeights, weightOverlayColors,
} from '../../engine/form/surface-weights.js';

function near(actual, expected, tolerance) {
  assert.ok(Math.abs(actual - expected) <= tolerance, `实际 ${actual}，期望 ${expected} ± ${tolerance}`);
}

function grid(origin, u, v, cols = 1, rows = 1) {
  const verts = [], tris = [];
  for (let j = 0; j <= rows; j++) {
    for (let i = 0; i <= cols; i++) {
      verts.push(...origin.map((x, axis) => x + u[axis]*i/cols + v[axis]*j/rows));
      if (j === rows || i === cols) continue;
      const a = j*(cols+1) + i, b = a+1, d = a+cols+1;
      tris.push(a, b, d+1, a, d+1, d);
    }
  }
  return makeMesh({ verts, tris });
}

function floor(x, y, z, width, depth, divisions = 1) {
  return grid([x,y,z], [0,0,depth], [width,0,0], divisions, divisions);
}

function reverse(mesh) {
  const tris = mesh.tris.slice();
  for (let i = 0; i < tris.length; i += 3) [tris[i], tris[i+1]] = [tris[i+1], tris[i]];
  return makeMesh({ ...mesh, tris });
}

function box(origin = [0,0,0], size = 1, split = false) {
  const points = Array.from({ length: 8 }, (_, i) => origin.map((x, axis) => x + ((i >> axis) & 1) * size));
  const verts = split ? [] : points.flat(), tris = [];
  for (const face of [[0,4,6,2], [1,3,7,5], [0,1,5,4], [2,6,7,3], [0,2,3,1], [4,5,7,6]]) {
    const [a,b,c,d] = face.map(i => {
      if (!split) return i;
      const index = verts.length / 3;
      verts.push(...points[i]);
      return index;
    });
    tris.push(a,b,c, a,c,d);
  }
  return makeMesh({ verts, tris });
}

function cylinder(radius, sides) {
  const verts = [], tris = [];
  for (let i = 0; i < sides; i++) {
    const phi = 2*Math.PI*i/sides, x = radius*Math.cos(phi), z = radius*Math.sin(phi);
    verts.push(x,0,z, x,1,z);
    const a = 2*i, b = 2*((i+1)%sides);
    tris.push(a,a+1,b+1, a,b+1,b);
  }
  return makeMesh({ verts, tris });
}

function sphere(origin, radius, sides, bands) {
  const ring = (j, i) => 1 + (j-1)*sides + i%sides;
  const point = (x, y, z) => [origin[0]+radius*x, origin[1]+radius*y, origin[2]+radius*z];
  const verts = point(0,-1,0), tris = [], top = 1 + sides*(bands-1);
  for (let j = 1; j < bands; j++) {
    const lat = Math.PI*(j/bands - 0.5);
    for (let i = 0; i < sides; i++) {
      const lon = 2*Math.PI*i/sides;
      verts.push(...point(Math.cos(lat)*Math.cos(lon), Math.sin(lat), Math.cos(lat)*Math.sin(lon)));
      const a = ring(j,i), b = ring(j,i+1);
      if (j === 1) tris.push(0,a,b);
      if (j === bands-1) tris.push(a,top,b);
      else tris.push(a,ring(j+1,i),ring(j+1,i+1), a,ring(j+1,i+1),b);
    }
  }
  verts.push(...point(0,1,0));
  return makeMesh({ verts, tris });
}

function center(mesh, t, axis) {
  const at = h => mesh.verts[3*mesh.tris[h]+axis];
  return (at(3*t) + at(3*t+1) + at(3*t+2)) / 3;
}

// 独立积分：三角形上等面积取 8×8 个点，内侧半球投影到单位圆盘后取 16 环、每环 32 个方向。
function innerWallReference(mesh, bvh, t, nx, nz) {
  const [a,b,c] = mesh.tris.subarray(3*t, 3*t+3).map(v => 3*v);
  const directions = [], range = { tMin: Number.MIN_VALUE, tMax: 1.12 };
  for (let ring = 0; ring < 16; ring++) {
    const s = (ring + 0.5) / 16;
    for (let sector = 0; sector < 32; sector++) {
      const phi = 2*Math.PI*(sector + 0.5)/32;
      const side = Math.sqrt(s)*Math.cos(phi), front = Math.sqrt(1-s);
      directions.push([front*nx - side*nz, Math.sqrt(s)*Math.sin(phi), front*nz + side*nx]);
    }
  }
  let open = 0;
  for (let row = 0; row < 8; row++) {
    const r = Math.sqrt((row + 0.5) / 8);
    for (let col = 0; col < 8; col++) {
      const v = r*(col + 0.5)/8, u = r-v;
      const origin = [0,1,2].map(axis => (1-r)*mesh.verts[a+axis] + u*mesh.verts[b+axis] + v*mesh.verts[c+axis]);
      origin[0] += 0.002*nx;
      origin[2] += 0.002*nz;
      for (const dir of directions) if (!occluded(bvh, origin, dir, range)) open++;
    }
  }
  return open / (64*directions.length);
}

test('四条近程射线区分露天地面、两墙窄缝与内角，并与六十四条逐面对照', () => {
  const ground = floor(-20,0,-20,40,40,160);
  const open = computeOpenness(ground);
  assert.ok(open.every(x => x === 1));
  const walls = [-0.15, 0.15].map(x => grid([x,0,-22], [0,2,0], [0,0,44]));
  const mesh = mergeMeshes([ground, ...walls,
    grid([6,0,0], [0,2,0], [0,0,4]), grid([6,0,0], [4,0,0], [0,2,0])]);
  const bvh = buildBvh(mesh), low = computeOpenness(mesh, { bvh }), high = computeOpenness(mesh, { bvh, rays: 64 });
  let slit = 0, corner = 0, error = 0;
  for (let t = 0; t < low.length; t++) {
    assert.ok(low[t] >= 0 && low[t] <= 1 && high[t] >= 0 && high[t] <= 1);
    error += Math.abs(low[t] - high[t]);
    if (mesh.triPart[t] !== 0) continue;
    const x = center(mesh,t,0), z = center(mesh,t,2);
    if (Math.abs(x) < 0.15) { slit++; assert.ok(low[t] < 0.35); }
    if (x > 6 && z > 0 && Math.hypot(x-6,z) <= 0.3) { corner++; assert.ok(low[t] < 0.7); }
  }
  assert.ok(slit > 0 && corner > 0);
  assert.ok(error / low.length < 0.05);
});

test('窄缝两面内壁与内角两侧逐面符合独立射线积分', () => {
  const ground = floor(-20,0,-20,40,40);
  const walls = [-0.15,0.15].map(x => grid([x,0,-22], [0,2,0], [0,0,44]));
  // 距棱一个探测半径以内是内角；其余墙段仍参与遮挡。
  const radius = 1.12;
  const mesh = mergeMeshes([ground, walls[0], reverse(walls[1]),
    grid([6,0,0], [0,2,0], [0,0,radius]), grid([6,0,0], [radius,0,0], [0,2,0]),
    grid([6,0,radius], [0,2,0], [0,0,4-radius]), grid([6+radius,0,0], [4-radius,0,0], [0,2,0])]);
  const bvh = buildBvh(mesh), low = computeOpenness(mesh, { bvh });
  const innerNormals = [[1,0], [-1,0], [1,0], [0,1]];
  const slitWalls = [], cornerWalls = [];
  for (let t = 0; t < low.length; t++) {
    const part = mesh.triPart[t];
    if (part < 1 || part > 4) continue;
    const reference = innerWallReference(mesh, bvh, t, ...innerNormals[part-1]);
    assert.ok(Math.abs(low[t] - reference) < 0.1, `墙 ${part} 面 ${t}：实测 ${low[t]}，参考 ${reference}`);
    (part <= 2 ? slitWalls : cornerWalls).push(low[t]);
  }
  assert.equal(slitWalls.length, 4);
  assert.equal(cornerWalls.length, 4);
  assert.ok(Math.max(...slitWalls) + 0.1 < Math.min(...cornerWalls));
  const open = computeOpenness(ground);
  assert.ok(Math.max(...cornerWalls) + 0.1 < Math.min(...open));
});

test('开口圆柱的曲率随半径和绕向变化，平面无曲率，直角保持硬棱', () => {
  const tube = cylinder(0.5, 32), { value, raw, smooth } = computeCurvature(tube);
  for (let t = 0; t < raw.length; t++) {
    near(raw[t], 2, 0.04);
    near(value[t], raw[t]/(raw[t]+1.5), 1e-6);
    assert.equal(smooth[t], 1);
  }
  for (const mesh of [reverse(tube), floor(-2,0,-2,4,4,8)]) {
    for (const field of Object.values(computeCurvature(mesh))) assert.ok(field.every(x => x === 0));
  }
  const cube = computeCurvature(box()), seams = computeCurvature(box([0,0,0], 1, true));
  assert.ok(cube.value.every(x => x > 0.5));
  assert.ok(cube.smooth.every(x => x === 0));
  for (const key of Object.keys(cube)) cube[key].forEach((x,t) => near(seams[key][t], x, 1e-6));

  const split = box([50000,0,-10000], 1, true);
  for (let i = 0; i < 12; i += 3) split.verts[i] += 0.0003;
  assert.ok(computeCurvature(split).value.every(x => x > 0.5));
});

test('一条棱只认两个非退化面，背靠背的折片不产生凸转角', () => {
  const verts = [0,0,0, 1,0,0, 0,0,1, 0,1,0, 0,0,-1, 0.5,0,0, 0,0.01,1];
  const pair = [0,1,2, 1,0,3];
  const curvature = tris => computeCurvature(makeMesh({ verts, tris })).raw;
  const expected = curvature(pair);
  assert.ok(expected.every(x => x > 0));
  const withLine = curvature([...pair,0,1,5]);
  near(withLine[0], expected[0], 1e-6);
  near(withLine[1], expected[1], 1e-6);
  assert.equal(withLine[2], 0);
  assert.ok(curvature([...pair,0,1,4]).every(x => x === 0));
  assert.ok(curvature([0,1,2, 1,0,6]).every(x => x === 0));
});

test('同一面的一凸一凹等长等角折边，凹转角只计入圆滑份额的分母', () => {
  const angle = Math.PI / 6, c = Math.cos(angle), s = Math.sin(angle);
  const mesh = makeMesh({ verts: [0,0,0, 0,0,1, 1,0,0, -c,-s,0, 0,s,-c], tris: [0,1,2, 1,0,3, 0,2,4] });
  const { raw, smooth } = computeCurvature(mesh);
  near(raw[0], angle, 1e-6);
  near(smooth[0], 0.5, 1e-6);
  near(smooth[1], 1, 1e-6);
  assert.equal(raw[2], 0);
});

test('天空、顶板阴影与太阳方位改变逐面静态受光', () => {
  const ground = floor(-1,0,-1,2,2);
  const sunny = computeStaticLight(ground);
  const covered = computeStaticLight(mergeMeshes([ground,floor(-10,1,-10,20,20)]));
  sunny.forEach((v,t) => { assert.ok(v > 0.85); assert.ok(covered[t] < v - 0.35); });
  const wall = grid([0,0,0], [0,2,0], [0,0,2]);
  const front = computeStaticLight(wall), back = computeStaticLight(reverse(wall));
  front.forEach((v,t) => assert.ok(v > back[t]));
  const sideSun = az => computeStaticLight(wall, { sunAzimuthDeg: az, sunElevationDeg: 45, skyIntensity: 0 });
  assert.ok(sideSun(0).every(x => x === 0));
  sideSun(90).forEach(x => near(x, 1, 1e-6));
  for (const field of [sunny, covered, front, back]) assert.ok(field.every(x => x >= 0 && x <= 1));
});

test('高度角非正时关闭直射并保留原来的天空参考亮度', () => {
  const up = floor(0,0,0,1,1), down = reverse(up);
  const sunOnly = (mesh, el) => computeStaticLight(mesh, { sunElevationDeg: el, sunAzimuthDeg: 90, skyIntensity: 0 });
  assert.deepEqual(sunOnly(down, -30), Float32Array.of(0, 0));
  const wall = grid([0,0,0], [0,1,0], [0,0,1]);
  assert.deepEqual(sunOnly(wall, 0), Float32Array.of(0, 0));
  assert.ok(sunOnly(up, 50).every(x => x > 0));
  const sky = computeStaticLight(down, { sunElevationDeg: -30, sunIntensity: 2, skyIntensity: 1 });
  sky.forEach(x => near(x, 0.65 / (2*0.25 + 1), 1e-6));
});

test('部分遮盖的大三角形按解析平面交点核对每条射线的序号、起点与反弹距离', () => {
  const receiver = makeMesh({ verts: [0,0,0, 0,0,4, 4,0,0], tris: [0,1,2] });
  const mesh = mergeMeshes([receiver,floor(-0.5,0.6,-1,2,4)]);
  function blocked(x, z, dx, dy, dz, lift, reach) {
    const t = (0.6-lift) / dy;
    const px = x + t*dx, pz = z + t*dz;
    return t <= reach && px >= -0.5 && px <= 1.5 && pz >= -1 && pz <= 3 ? t : 0;
  }
  function reference(k, rays, lift, light) {
    const reach = light ? 80 : 1.12;
    let sum = 0;
    for (let i = 0; i < k; i++) {
      let u = (0.5+i*0.7548776662)%1, v = (0.5+i*0.5698402910)%1;
      if (u+v > 1) { u = 1-u; v = 1-v; }
      const x = i ? 0.1*(4/3)+0.9*4*v : 4/3, z = i ? 0.1*(4/3)+0.9*4*u : 4/3;
      if (light && !blocked(x,z,0,1,0,lift,reach)) sum += 2;
      for (let j = 0; j < rays; j++) {
        const m = j*k+i, s = (m+0.5)/(k*rays), phi = m*Math.PI*(3-Math.sqrt(5));
        const dy = Math.sqrt(1-s);
        const t = blocked(x,z,Math.sqrt(s)*Math.sin(phi),dy,Math.sqrt(s)*Math.cos(phi),lift,reach);
        if (light) sum += (t ? 0.22*(0.5+0.25)*Math.min(1,t/4) : 0.65+0.35*dy) / rays;
        else if (!t) sum += 1/rays;
      }
    }
    return sum / (k * (light ? 3 : 1));
  }
  near(computeOpenness(mesh, { rays: 7 })[0], reference(16,7,0.002,false), 1e-6);
  const options = { sunElevationDeg: 90, sunIntensity: 2, skyIntensity: 1, bounce: 0.5 };
  near(computeStaticLight(mesh, options)[0], reference(8,4,0.005,true), 1e-6);
});

function house(firstSlopeName) {
  const rise = 4*Math.tan(Math.PI/6);
  const parts = [
    floor(-20,0,-20,40,40,4),
    grid([-4,0,-3], [0,4,0], [0,0,6]), grid([4,0,-3], [0,0,6], [0,4,0]),
    grid([-4,0,-3], [8,0,0], [0,4,0]), grid([-4,0,3], [0,4,0], [8,0,0]),
    reverse(floor(-4,3.9,-3,8,6)),
    grid([-4,4,-3], [0,0,6], [4,rise,0], 3, 4), grid([0,4+rise,-3], [0,0,6], [4,-rise,0], 3, 4),
    floor(9,4,9,2,2), floor(9,7,9,2,2),
    box([10,0,-4]), box([12,0,-4]), sphere([-10,0.4,5], 0.4, 16, 8), box([10,0,0], 0.5, true),
  ];
  for (const [i,part] of parts.entries()) part.triMat = new Uint16Array(part.tris.length/3).fill(i);
  return mergeMeshes(parts, { partNames: ['沙地','东立面','西立面','北立面','南立面','顶棚',
    firstSlopeName,'tile_b','平台','上盖','old tree','wooden crate','',''] });
}

test('多部件双坡屋顶、楼上地板、顶棚和小物件均按面归类', () => {
  assert.deepEqual(SURFACE_CLASS_NAMES, ['floor','wall','ceiling','roof','organic','hard']);
  assert.ok(Object.isFrozen(SURFACE_CLASS_NAMES));
  const expected = ['floor','wall','wall','wall','wall','ceiling','roof','roof','floor','roof','organic','hard','organic','hard'];
  for (const name of ['瓦片A','roof_left']) {
    const mesh = house(name), { cls, groundY, shares } = classifyFaces(mesh);
    for (let t = 0; t < cls.length; t++) assert.equal(SURFACE_CLASS_NAMES[cls[t]], expected[mesh.triPart[t]]);
    assert.equal(groundY, 0);
    assert.ok(shares instanceof Float64Array && shares.every(x => x > 0));
    near(shares.reduce((a,b) => a+b), 1, 1e-9);
    // 有机球的表面积从总量中约去，两个类别的面积比只含矩形。
    near(shares[0]/shares[1], (1600+4)/112, 1e-9);
    near(shares[3]/shares[1], (48/Math.cos(Math.PI/6)+4)/112, 1e-9);
  }
});

test('部件名按整词、分隔符和中文识别，屋顶部件的竖面仍按墙面处理', () => {
  const names = ['roof_left','waterproof','scarf','BUSHES','大雕像','WINDOWS','石拱门','ROOFS','rooftop','old_tree_crate'];
  const meshes = names.map((_,i) => i === 0 ? grid([3*i,0,0],[0,1,0],[0,0,1]) : floor(3*i,0,0,1,1));
  const mesh = mergeMeshes(meshes, { partNames: names });
  const result = classifyFaces(mesh).cls, expected = [1,0,0,4,4,5,5,3,0,4];
  result.forEach((c,t) => assert.equal(c, expected[mesh.triPart[t]]));
});

test('仅一个角点落在同一毫米格的两组面，只有同部件才合并统计', () => {
  const a = grid([0,1,0], [0,0,1], [1,0,0], 5);
  const b = grid([1.0003,1,1], [0,0,1], [1,0,0], 5);
  const mesh = mergeMeshes([floor(-20,0,-20,40,40),a,b]);
  const curvature = channels(22).curvature;
  curvature.value.fill(0.8,2,12);
  curvature.smooth.fill(1,2,12);
  const separate = classifyFaces(mesh, { curvature }).cls;
  assert.ok(separate.slice(2,12).every(c => c === 5));
  assert.ok(separate.slice(12).every(c => c === 0));
  mesh.triPart.fill(1,12);
  // 二十面中十面有曲率，块均值为 0.4，有曲率部分的圆滑份额为 1。
  assert.ok(classifyFaces(mesh, { curvature }).cls.slice(2).every(c => c === 4));
});

test('地面高度按低处朝上面积分箱，平手取低，支持指定高度与无候选面', () => {
  const scene = mergeMeshes([floor(0,1.22,0,2,1), floor(0,-0.24,0,1,1), floor(1,0.2,0,1,1), floor(0,8,0,8,8)]);
  assert.equal(classifyFaces(scene).groundY, 0);
  assert.equal(classifyFaces(scene, { groundY: 2.25 }).groundY, 2.25);
  const wall = grid([0,-0.6,0], [0,4,0], [0,0,2]);
  assert.equal(classifyFaces(wall).groundY, -0.6);
});

test('未被面引用的顶点不改变地面高度、面类别和权重', () => {
  const plain = floor(0,0,0,1,1);
  const extra = makeMesh({ verts: [...plain.verts, 0,-100,0], tris: plain.tris });
  const result = classifyFaces(extra);
  assert.equal(result.groundY, 0);
  assert.deepEqual(result.cls, Uint8Array.of(0, 0));
  assert.deepEqual(result, classifyFaces(plain));
  assert.deepEqual(computeSurfaceWeights(extra), computeSurfaceWeights(plain));
  assert.equal(classifyFaces(makeMesh({ verts: [0,-100,0], tris: [] })).groundY, 0);
});

function triangles(areas) {
  const verts = [], tris = [];
  areas.forEach((area,t) => {
    const x = t*10;
    verts.push(x,0,0, x,0,2, x+area,0,0);
    tris.push(3*t,3*t+1,3*t+2);
  });
  return makeMesh({ verts,tris });
}

function channels(n) {
  const field = x => new Float32Array(n).fill(x);
  return { openness: field(0.5), curvature: { value: field(0), raw: field(0), smooth: field(0) },
    light: field(0.1), classes: { cls: new Uint8Array(n).fill(1), groundY: 2, shares: new Float64Array(6) } };
}

test('预计算类别号必须是零至五的整数', () => {
  const mesh = triangles([1,1]), facts = channels(2);
  for (const cls of [Uint8Array.of(0,6), [0,-1], [0,1.5], [0,NaN], [0,'1']]) {
    assert.throws(() => computeSurfaceWeights(mesh, { ...facts, classes: { ...facts.classes, cls } }),
      { name: 'RangeError', message: 'classes.cls 的类别号须在 0 到 5 之间' });
  }
  // 只有下标和 length 的类数组对象也按下标读，和后面取 cls[t] 的方式一致。
  const plain = computeSurfaceWeights(mesh, { ...facts, classes: { ...facts.classes, cls: { 0: 1, 1: 1, length: 2 } } });
  assert.deepEqual(plain.importance, computeSurfaceWeights(mesh, facts).importance);
  assert.throws(() => computeSurfaceWeights(mesh, { ...facts, classes: { ...facts.classes, cls: { 0: 1, 1: 9, length: 2 } } }),
    { name: 'RangeError', message: 'classes.cls 的类别号须在 0 到 5 之间' });
});

test('合成只用提供的事实，开阔、受光、凸曲率单独上升时重要度严格增加', () => {
  const mesh = triangles([1,1,1,1,1,1,1]), facts = channels(7);
  facts.openness[1] = 0.7;
  facts.light[2] = 0.4;
  facts.curvature.value[3] = 0.5;
  facts.classes.cls.set([4,1,2],4);
  const out = computeSurfaceWeights(mesh, facts);
  for (const field of ['openness','light']) assert.equal(out[field], facts[field]);
  assert.equal(out.curvature, facts.curvature.value);
  assert.equal(out.cls, facts.classes.cls);
  assert.equal(out.groundY, 2);
  for (const t of [1,2,3]) assert.ok(out.importance[t] > out.importance[0]);
  assert.ok(out.importance[4] > out.importance[5] && out.importance[5] > out.importance[6]);
  near(out.importance[0], (0.65+0.35*(0.5-0.45)/0.35)*(0.72+0.28*(0.1-0.08)/0.37), 1e-6);
  const natural = computeSurfaceWeights(house('瓦片A'));
  for (const weights of [out,natural]) {
    assert.ok(weights.importance.every(x => x >= 0.3978 && x <= 1.485));
    assert.ok(weights.density.every(x => x >= 0.7 && x <= 1.25));
  }
});

test('同片按面积平均后再夹密度，极值与全零面积片的结果均在范围内', () => {
  const mesh = triangles([1,3,1,1,0,0]), facts = channels(6);
  facts.openness.set([0,1,0,1,0,1]);
  facts.light.set([0,1,0,1,0,1]);
  facts.curvature.value.set([0,1,0,1,0,1]);
  facts.classes.cls.set([2,4,2,4,2,4]);
  const independent = computeSurfaceWeights(mesh, facts);
  const { importance: w, density: d } = computeSurfaceWeights(mesh, { ...facts, triChart: Uint32Array.of(4294967295,4294967295,7,13,90,90) });
  near(w[0], 0.3978, 2e-7);
  near(w[1], 1.485, 2e-7);
  assert.ok(w.every(x => x >= 0.3978 && x <= 1.485));
  assert.ok(d.every(x => x >= 0.7 && x <= 1.25));
  near(d[0], (w[0]+3*w[1])/4, 1e-7);
  assert.equal(d[0], d[1]);
  near(d[2], 0.7, 1e-7);
  assert.equal(d[3], 1.25);
  assert.equal(d[4], d[5]);
  near(d[4], (w[4]+w[5])/2, 1e-7);
  assert.deepEqual(independent.density.slice(0,2), d.slice(2,4));
});

const kinds = ['openness','curvature','light','importance','density','class'];
test('所有标量与类别可着色，六类各有固定颜色', () => {
  const mesh = triangles(Array(7).fill(1)), facts = channels(7);
  facts.classes.cls.set([0,1,2,3,4,5,0]);
  const weights = computeSurfaceWeights(mesh, facts), before = structuredClone(weights);
  for (const kind of kinds) {
    const rgb = weightOverlayColors(weights, kind);
    assert.ok(rgb instanceof Float32Array);
    assert.equal(rgb.length, 21);
    assert.ok(rgb.every(x => x >= 0 && x <= 1));
    assert.deepEqual(weightOverlayColors(weights, kind), rgb);
    if (kind === 'class') {
      assert.deepEqual(rgb.slice(0,3), rgb.slice(18,21));
      for (let i = 0; i < 6; i++) for (let j = i+1; j < 6; j++) assert.notDeepEqual(rgb.slice(3*i,3*i+3), rgb.slice(3*j,3*j+3));
    }
  }
  assert.deepEqual(weights, before);
  assert.throws(() => weightOverlayColors(weights,'unknown'), RangeError);
});

test('退化面有固定值，零面积不贡献类别占比，空网格保留各输出形状', () => {
  const line = makeMesh({ verts: [0,0,0, 1,0,0, 2,0,0], tris: [0,1,2] });
  for (const mesh of [line, triangles([0.5e-9])]) {
    assert.equal(computeOpenness(mesh)[0], 1);
    assert.equal(computeStaticLight(mesh)[0], 0.5);
    for (const field of Object.values(computeCurvature(mesh))) assert.equal(field[0], 0);
  }
  assert.deepEqual(classifyFaces(line).shares, new Float64Array(6));
  const empty = triangles([]), weights = computeSurfaceWeights(empty);
  for (const field of [computeOpenness(empty), computeStaticLight(empty), ...Object.values(computeCurvature(empty)),
    weights.openness, weights.curvature, weights.light, weights.importance, weights.density]) assert.deepEqual(field, new Float32Array(0));
  assert.deepEqual(classifyFaces(empty), { cls: new Uint8Array(0), groundY: 0, shares: new Float64Array(6) });
  assert.deepEqual(weights.cls, new Uint8Array(0));
  for (const kind of kinds) assert.deepEqual(weightOverlayColors(weights,kind), new Float32Array(0));
});

test('重复调用逐元素一致，保留输入网格、预计算通道及片号', () => {
  const mesh = mergeMeshes([box(),floor(-2,0,-2,4,4)]), initial = hashMesh(mesh), bvh = buildBvh(mesh);
  for (const compute of [computeOpenness,computeCurvature,computeStaticLight,classifyFaces,computeSurfaceWeights]) {
    const first = compute(mesh);
    assert.equal(hashMesh(mesh), initial);
    const second = compute === computeCurvature ? compute(mesh) : compute(mesh, { bvh });
    assert.deepEqual(second, first);
    assert.equal(hashMesh(mesh), initial);
  }
  const n = mesh.tris.length/3, options = { ...channels(n), triChart: new Uint32Array(n) };
  const before = structuredClone(options), weights = computeSurfaceWeights(mesh, options);
  assert.deepEqual(weights, computeSurfaceWeights(mesh, options));
  for (const kind of kinds) weightOverlayColors(weights,kind);
  assert.deepEqual(options, before);
  assert.equal(hashMesh(mesh), initial);
});

test('面数不符的树、预计算通道和片号均报 RangeError', () => {
  const mesh = triangles([1]), bvh = buildBvh(triangles([])), facts = channels(1);
  for (const compute of [computeOpenness,computeStaticLight,classifyFaces,computeSurfaceWeights]) {
    assert.throws(() => compute(mesh, { ...facts,bvh }), RangeError);
  }
  const empty = new Float32Array(0);
  for (const key of ['openness','light','triChart']) assert.throws(() => computeSurfaceWeights(mesh,{ ...facts,[key]: empty }), RangeError);
  for (const key of ['raw','smooth','value']) {
    const curvature = { ...facts.curvature, [key]: empty };
    assert.throws(() => classifyFaces(mesh,{ curvature }), RangeError);
    assert.throws(() => computeSurfaceWeights(mesh,{ ...facts,curvature }), RangeError);
  }
  for (const key of ['shares','cls']) {
    assert.throws(() => computeSurfaceWeights(mesh,{ ...facts, classes: { ...facts.classes,[key]: empty } }), RangeError);
  }
});

test('切得很密的圆柱曲率仍是半径的倒数，不因相邻面夹角太小而归零', () => {
  const { raw, value, smooth } = computeCurvature(cylinder(5, 1024));
  for (let t = 0; t < raw.length; t++) {
    near(raw[t], 0.2, 0.004);
    near(value[t], raw[t]/(raw[t]+1.5), 1e-6);
    assert.equal(smooth[t], 1);
  }
});

test('高过人头、上方露天的平顶算屋顶，上面还有一层的算楼板', () => {
  const mesh = mergeMeshes([floor(-20,0,-20,40,40), floor(0,2.6,0,4,4), floor(10,2.6,10,4,4), floor(10,5.2,10,4,4)]);
  const { cls, groundY } = classifyFaces(mesh);
  assert.equal(groundY, 0);
  assert.deepEqual(Array.from(cls, c => SURFACE_CLASS_NAMES[c]),
    ['floor','floor','roof','roof','floor','floor','roof','roof']);
});

test('部件名按驼峰、数字和不规则复数分词，中文只认整词，带结构词的名字按几何归类', () => {
  const names = ['草坪地面','门厅地面','布局墙','瀑布','leaves','tree01','TreeTrunk','oldTree','窗帘','carpet','灌木丛','DoorFrame2','lawn_floor_plant'];
  const mesh = mergeMeshes(names.map((_,i) => floor(3*i,0,0,1,1)), { partNames: names });
  const result = classifyFaces(mesh).cls, expected = [0,0,0,0,4,4,4,4,4,0,4,5,0];
  result.forEach((c,t) => assert.equal(c, expected[mesh.triPart[t]], names[mesh.triPart[t]]));
});
