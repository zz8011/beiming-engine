import test from 'node:test';
import assert from 'node:assert/strict';
import { makeMesh, mergeMeshes, raycast, evalSdfAo13Tap, hashMesh } from '../../engine/form/bvh.js';
import { buildBentAoScene, evalBentAo, encodeBentNormalMap, decodeBentNormalMap, coneOcclusion } from '../../engine/form/bent-ao.js';
import { jointBilateralUpsampleRgba, jointBilateralUpsampleScalar } from '../../engine/paint/jbu.js';

function box([x0, y0, z0], [x1, y1, z1]) {
  return makeMesh({
    verts: [x0,y0,z0, x1,y0,z0, x1,y1,z0, x0,y1,z0, x0,y0,z1, x1,y0,z1, x1,y1,z1, x0,y1,z1],
    tris: [0,2,1, 0,3,2, 4,5,6, 4,6,7, 0,1,5, 0,5,4, 3,7,6, 3,6,2, 0,4,7, 0,7,3, 1,2,6, 1,6,5],
  });
}

function sheet(nu, nv, f) {
  const verts = [], tris = [];
  for (let j = 0; j <= nv; j++) {
    for (let i = 0; i <= nu; i++) verts.push(...f(i / nu, j / nv));
  }
  for (let j = 0; j < nv; j++) {
    for (let i = 0; i < nu; i++) {
      const a = j * (nu + 1) + i, b = a + 1, c = a + nu + 1, d = c + 1;
      tris.push(a, b, d, a, d, c);
    }
  }
  return makeMesh({ verts, tris });
}

const floor = () => sheet(8, 8, (u, v) => [-2 + 4 * v, 0, -2 + 4 * u]);
const cross = ([x,y,z], [a,b,c]) => [y*c - z*b, z*a - x*c, x*b - y*a];
const length3 = ([x,y,z]) => Math.sqrt(x*x + y*y + z*z);
const unit = v => {
  const len = length3(v);
  return v.map(x => x / len);
};
const meanError = (a, b) => a.reduce((sum, x, i) => sum + Math.abs(x - b[i]), 0) / a.length;
const repeatNormal = (points, n) => Float32Array.from(points, (_, i) => n[i % 3]);

function reference(bvh, points, normals, radius, rays = 2048) {
  const ao = new Float64Array(points.length / 3);
  for (let i = 0; i < ao.length; i++) {
    const n = unit(Array.from(normals.subarray(3 * i, 3 * i + 3)));
    const t = unit(cross(n, Math.abs(n[0]) < 0.9 ? [1,0,0] : [0,1,0])), b = cross(n, t);
    const origin = n.map((v, k) => points[3 * i + k] + 0.0003 * v);
    let sum = 0;
    for (let r = 0; r < rays / 2; r++) {
      const u = (r + 0.5) / (rays / 2), f = r * 0.6180339887498949;
      const phi = 2 * Math.PI * (f - Math.floor(f));
      const tx = Math.sqrt(u) * Math.cos(phi), ty = Math.sqrt(u) * Math.sin(phi), nz = Math.sqrt(1 - u);
      for (const sign of [1, -1]) {
        const w = n.map((v, k) => sign * (t[k] * tx + b[k] * ty) + v * nz);
        const hit = raycast(bvh, origin, w, { tMax: radius });
        sum += hit ? hit.t / radius : 1;
      }
    }
    ao[i] = sum / rays;
  }
  return ao;
}

test('盒脚的遮蔽接近精确参考，弯曲法线朝向开口，分批与重复求值逐字节一致', t => {
  const mesh = mergeMeshes([floor(), box([-0.5,0,-0.5], [0.5,1,0.5])]);
  const hash = hashMesh(mesh), scene = buildBentAoScene(mesh);
  const coords = [];
  for (const d of [0.01, 0.02, 0.05, 0.1, 0.2, 0.4]) {
    for (const z of [-0.25, 0, 0.25]) coords.push(0.5 + d, 0, z);
  }
  const points = Float64Array.from(coords), normals = repeatNormal(points, [0,1,0]);
  const savedNormals = normals.slice(), opts = { radius: 0.5 };
  const { ao, bent } = evalBentAo(scene, points, normals, opts);
  assert.ok(ao instanceof Float32Array && bent instanceof Float32Array);
  assert.equal(ao.length, 18);
  assert.equal(bent.length, points.length);
  const exact = reference(scene.bvh, points, normals, opts.radius);
  const hybridError = meanError(ao, exact), tapError = meanError(evalSdfAo13Tap(scene.sdf, points, normals, opts), exact);
  t.diagnostic('遮蔽平均绝对误差：混合 ' + hybridError + '，13 点 ' + tapError);
  assert.ok(hybridError < 0.02 && tapError > 0.1 && hybridError < 0.2 * tapError);
  assert.ok(ao.subarray(0, 3).every(v => v >= 0.50 && v <= 0.57));
  assert.ok(ao.every(v => v >= 0 && v <= 1));
  const midX = [1, 4, 7, 10, 13, 16].map(i => bent[3 * i]);
  assert.ok(midX[0] > 0.4 && midX.at(-1) < 0.03);
  for (let i = 1; i < midX.length; i++) assert.ok(midX[i] < midX[i - 1]);
  for (let i = 0; i < ao.length; i++) assert.ok(bent[3 * i + 1] > 0.8);
  const again = evalBentAo(scene, points, normals, opts);
  assert.deepEqual(new Uint8Array(again.ao.buffer), new Uint8Array(ao.buffer));
  assert.deepEqual(new Uint8Array(again.bent.buffer), new Uint8Array(bent.buffer));
  const tail = evalBentAo(scene, points.subarray(3), normals.subarray(3), opts);
  assert.deepEqual(tail.ao, ao.subarray(1));
  assert.deepEqual(tail.bent, bent.subarray(3));
  assert.equal(hashMesh(mesh), hash);
  assert.deepEqual(Array.from(points), coords);
  assert.deepEqual(normals, savedNormals);
});

test('开口墙的背杆不遮挡正面，檐下的弯曲法线朝下', t => {
  const scene = buildBentAoScene(mergeMeshes([
    sheet(16, 8, (u, v) => [-4 + 8*u, 4*v, 0]),
    box([-2.02,0,-0.17], [-1.98,4,-0.13]), box([1.25,1.18,0], [2.75,1.22,0.4]),
  ]));
  const points = Float64Array.from([-2,2,0, 2,1.05,0]), normals = repeatNormal(points, [0,0,1]);
  const { ao, bent } = evalBentAo(scene, points, normals, { radius: 1.12 });
  const exact = reference(scene.bvh, points, normals, 1.12);
  t.diagnostic('檐下遮蔽 ' + ao[1] + '，射线参考 ' + exact[1] + '，弯曲法线 y ' + bent[4]);
  assert.ok(ao[0] > 0.97 && bent[2] > 0.95);
  assert.ok(ao[1] < 0.85 && Math.abs(ao[1] - exact[1]) < 0.05 && bent[4] < -0.15);
});

test('默认半径下，没有厚度的墙和两厘米薄板在近场以外照样遮住地面', t => {
  // 墙比距离场格距还薄：步进看不见它，要靠射线命中。离墙 0.05 在近场内，0.1 起在近场外。
  const ground = sheet(4, 4, (u, v) => [2 * v, 0, 2 * u]);
  for (const [name, wall] of [
    ['开口薄片', sheet(4, 4, (u, v) => [2, 2 * v, 2 * u])],
    ['两厘米薄板', box([2, 0, 0], [2.02, 2, 2])],
  ]) {
    const scene = buildBentAoScene(mergeMeshes([ground, wall]));
    const gaps = [0.05, 0.1, 0.15, 0.2, 0.3];
    const points = Float64Array.from(gaps.flatMap(g => [2 - g, 0, 1])), normals = repeatNormal(points, [0,1,0]);
    const radius = 0.1 * scene.sdf.diag;
    const { ao, bent } = evalBentAo(scene, points, normals);
    const exact = reference(scene.bvh, points, normals, radius);
    t.diagnostic(name + ' 半径 ' + radius.toFixed(3) + '，离墙 ' + gaps.join(' / ') + ' 的遮蔽 ' + Array.from(ao, v => v.toFixed(3)).join(' / ')
      + '，射线参考 ' + Array.from(exact, v => v.toFixed(3)).join(' / '));
    assert.ok(radius > 0.3 && radius < 0.4);
    for (let i = 0; i < gaps.length; i++) assert.ok(Math.abs(ao[i] - exact[i]) < 0.05, name + ' 离墙 ' + gaps[i]);
    for (let i = 1; i < gaps.length; i++) assert.ok(ao[i] >= ao[i - 1], name + ' 离墙越远越亮');
    assert.ok(ao[1] < 0.93 && ao[2] < 0.97, name + ' 近场以外仍有遮蔽');
    assert.ok(bent[3] < -0.05 && bent[4] > 0.9, name + ' 弯曲法线偏离墙');
  }
});

test('四厘米实心板正面全开，背面看得见横杆', () => {
  const mesh = mergeMeshes([box([-0.5,0,-0.04], [0.5,1,0]), box([-0.5,0.47,-0.12], [0.5,0.53,-0.06])]);
  const coords = [];
  for (const x of [-0.2, 0, 0.2]) for (const y of [0.3, 0.5, 0.7]) coords.push(x, y, 0);
  const points = Float64Array.from(coords), normals = repeatNormal(points, [0,0,1]);
  for (const res of [16, 48]) {
    const scene = buildBentAoScene(mesh, { res }), opts = { radius: 0.5 };
    const { ao, bent } = evalBentAo(scene, points, normals, opts);
    assert.ok(ao.every(v => v > 0.97));
    for (let i = 0; i < ao.length; i++) assert.ok(bent[3 * i + 2] > 0.999);
    const back = evalBentAo(scene, Float64Array.from([0,0.5,-0.04]), Float32Array.from([0,0,-1]), opts);
    assert.ok(back.ao[0] < 0.4);
  }
});

function guide(w) {
  const width = 2 * w, count = width * w;
  const pos = new Float32Array(3 * count), nrm = new Float32Array(3 * count), label = new Uint32Array(count);
  for (let j = 0; j < w; j++) {
    for (let i = 0; i < width; i++) {
      const k = j * width + i, u = ((i % w) + 0.5) / w, v = (j + 0.5) / w;
      pos.set(i < w ? [u,0,v] : [u,v,0], 3 * k);
      nrm.set(i < w ? [0,1,0] : [0,0,1], 3 * k);
      label[k] = i < w ? 1 : 2;
    }
  }
  return { width, height: w, pos, nrm, label };
}

test('联合双边放大保持两面的方向分离，解码恢复单位长度', t => {
  const scene = buildBentAoScene(mergeMeshes([sheet(4, 4, (u, v) => [v,0,u]), sheet(4, 4, (u, v) => [u,v,0])]));
  const low = guide(8), full = guide(32);
  const bake = g => evalBentAo(scene, Float64Array.from(g.pos), Float64Array.from(g.nrm), { radius: 0.5 });
  const coarse = bake(low), direct = bake(full);
  const colors = Float32Array.from(encodeBentNormalMap(coarse.bent, coarse.ao), (x, i) => i % 4 === 3 ? 1 : x);
  const rgb = jointBilateralUpsampleRgba(colors, low, full);
  const scalar = jointBilateralUpsampleScalar(coarse.ao, low, full);
  assert.ok(rgb.valid.every(v => v === 1) && scalar.valid.every(v => v === 1));
  const bytes = Uint8Array.from(rgb.data, (v, i) => i % 4 === 3
    ? Math.round(Math.max(0, Math.min(1, scalar.data[(i - 3) / 4])) * 255)
    : Math.round(Math.max(0, Math.min(255, v))));
  const { bent, ao } = decodeBentNormalMap(bytes);
  let minRaw = Infinity, angleSum = 0, maxAngle = 0;
  for (let i = 0; i < ao.length; i++) {
    const raw = Array.from(bytes.subarray(4*i, 4*i + 3), x => x / 255 * 2 - 1);
    minRaw = Math.min(minRaw, length3(raw));
    const v = bent.subarray(3*i, 3*i + 3), other = direct.bent.subarray(3*i, 3*i + 3);
    const len = length3(v);
    assert.ok(Math.abs(len - 1) <= 1e-6);
    const dot = v.reduce((sum, x, k) => sum + x * other[k], 0);
    const angle = Math.acos(Math.max(-1, Math.min(1, dot / (len * length3(other))))) * 180 / Math.PI;
    angleSum += angle;
    maxAngle = Math.max(maxAngle, angle);
    assert.ok(v.reduce((sum, x, k) => sum + x * full.nrm[3*i + k], 0) > 0.95);
  }
  const avgAngle = angleSum / ao.length, error = meanError(ao, direct.ao);
  t.diagnostic('放大后夹角（度）：平均 ' + avgAngle + '，最大 ' + maxAngle + '；遮蔽平均绝对误差 ' + error);
  assert.ok(minRaw < 0.999 && avgAngle < 2 && maxAngle < 20 && error < 0.02);
});

test('方向与遮蔽逐字节编码，解码归一并保留无效方向', () => {
  const bent = Float32Array.from([0,0,1, -1,0.5,2, 0.6,0.8,0]), ao = Float32Array.from([1,0.5,-3]);
  assert.deepEqual(encodeBentNormalMap(bent, ao), Uint8Array.from([128,128,255,255, 0,191,255,128, 204,230,128,0]));
  const bytes = Uint8Array.from([128,128,255,255, 128,128,128,0, 0,255,128,64]);
  const decoded = decodeBentNormalMap(bytes);
  assert.deepEqual(decodeBentNormalMap(Uint8ClampedArray.from(bytes)), decoded);
  assert.ok(decoded.bent instanceof Float32Array && decoded.ao instanceof Float32Array);
  for (const [i, expected] of [[0, unit([1/255,1/255,1])], [2, unit([-1,1,1/255])]]) {
    expected.forEach((x, k) => assert.ok(Math.abs(decoded.bent[3*i + k] - x) <= 1e-6));
  }
  assert.deepEqual(decoded.bent.subarray(3, 6), Float32Array.of(0,0,0));
  assert.equal(decoded.ao[0], 1);
  assert.equal(decoded.ao[1], 0);
  assert.ok(Math.abs(decoded.ao[2] - 64/255) <= 1e-7);
  assert.throws(() => encodeBentNormalMap(bent.subarray(0, 6), ao.subarray(0, 1)), new RangeError('弯曲法线与遮蔽长度不符'));
  assert.throws(() => encodeBentNormalMap([], ao), new TypeError('弯曲法线和遮蔽需要浮点数组'));
  assert.throws(() => encodeBentNormalMap(bent, Float32Array.of(1, NaN, 1)), new TypeError('弯曲法线或遮蔽含非有限数'));
  assert.throws(() => decodeBentNormalMap(new Uint8Array(5)), new RangeError('rgba 长度必须是 4 的倍数'));
  assert.throws(() => decodeBentNormalMap(ao), new TypeError('rgba 需要字节数组'));
});

test('开阔平面的成对方向精确还原单位法线', () => {
  const scene = buildBentAoScene(floor());
  const points = Float64Array.of(0,0,0, 0.7,0,-0.3), normals = Float32Array.of(0,1,0, 0,2,0);
  const { ao, bent } = evalBentAo(scene, points, normals, { radius: 0.5 });
  assert.deepEqual(ao, Float32Array.of(1,1));
  assert.deepEqual(bent, Float32Array.of(0,1,0, 0,1,0));
  assert.deepEqual(evalBentAo(scene, points, normals), evalBentAo(scene, points, normals, { radius: 0.1 * scene.sdf.diag }));
});

test('锥体遮蔽取决于开阔度、两轴夹角和光锥半角', () => {
  const up = [0,1,0];
  for (const [dir, axis, visibility, expected] of [
    [up, up, 1, 1], [up, up, 0, 0], [[0,-1,0], up, 1, 0], [[1,0,0], up, 1, 0.5],
    [up, up, 0.5, 1], [up, up, 0.25, 0.45741788341262896], [[0,2,0], [0,0.5,0], 0.25, 0.45741788341262896],
    [[1,1,0], up, 0.75, 0.7407407407407408],
  ]) assert.ok(Math.abs(coneOcclusion(dir, axis, visibility) - expected) <= 1e-12);
  assert.equal(coneOcclusion(Float64Array.of(0, Number.MAX_VALUE, 0), [0,Number.MIN_VALUE,0], 1, Number.MIN_VALUE), 1);
  assert.throws(() => coneOcclusion(up, [0,0,0], 1), new RangeError('方向和轴不能是零向量'));
  assert.throws(() => coneOcclusion([0,1], up, 1), new TypeError('方向和轴需要三个有限数'));
  assert.throws(() => coneOcclusion(up, up, NaN), new RangeError('visibility 必须是有限数'));
  for (const angle of [0, 1.6]) {
    assert.throws(() => coneOcclusion(up, up, 1, angle), new RangeError('coneAngle 必须在 0 到 π/2 之间'));
  }
});

test('场景沿用距离场报错，采样按顺序校验参数和逐点法线', () => {
  const mesh = floor(), scene = buildBentAoScene(mesh);
  const emptyMesh = makeMesh({ verts: [], tris: [] });
  assert.throws(() => buildBentAoScene(emptyMesh), new RangeError('距离场需要三角形及非零范围'));
  assert.throws(() => buildBentAoScene(emptyMesh, { res: 0 }), new RangeError('res 必须是 16 到 96 的整数'));
  const p = Float32Array.of(0,0,0), n = Float32Array.of(0,1,0);
  for (const radius of [0, -1, NaN]) {
    assert.throws(() => evalBentAo(scene, [], [], { radius, rays: 3 }), new RangeError('radius 必须为有限正数'));
  }
  for (const rays of [3, 5, 258, 32.5]) {
    assert.throws(() => evalBentAo(scene, [], [], { rays }), new RangeError('rays 必须是 4 到 256 之间的偶数'));
  }
  assert.throws(() => evalBentAo(scene, [], n), new TypeError('点和法线需要浮点数组'));
  const four = new Float32Array(4);
  for (const [points, normals] of [[four, four], [p, four]]) {
    assert.throws(() => evalBentAo(scene, points, normals), new RangeError('点和法线需要等长的三分量坐标'));
  }
  assert.throws(() => evalBentAo(scene, p, p), new RangeError('点 0 的法线过短'));
  assert.throws(() => evalBentAo(scene, Float32Array.of(Infinity,0,0), n), new TypeError('点或法线含非有限数'));
  const empty = new Float32Array(0);
  assert.deepEqual(evalBentAo(scene, empty, empty), { ao: empty, bent: empty });
});
