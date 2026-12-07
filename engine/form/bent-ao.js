// 北冥引擎 · 表面遮蔽与弯曲法线，方向与输入坐标同空间（网格烘焙时为物体空间）。
//   buildBentAoScene(mesh, { res = 48 }?) → { bvh, sdf }，供同一网格的各批采样点复用。
//   evalBentAo(scene, points, normals, { radius, rays }?) → { ao, bent }，每点一个开阔度和三个方向分量，均为单精度。
//   encodeBentNormalMap(bent, ao) → Uint8Array，RGB 存方向，A 存开阔度。
//   decodeBentNormalMap(rgba) → { bent, ao }，字节解成单精度；方向重新归一，无效方向为零。
//   coneOcclusion(dir, axis, visibility, coneAngle?) → 光锥落入可见锥的比例，半角用弧度。
// 射线打满半径。contactRange 以内的命中直接以命中距离除以半径给出部分可见度；以外接上距离场步进，
// 按离表面的距离软化并随射程淡出，再和命中距离给出的可见度取小：比距离场格距还薄的面（开口薄片、薄板）步进时看不见，命中距离是准的。
// 余弦加权半球上的可见锥满足 cos(半角) = sqrt(1 − ao)，供锥体遮蔽使用。
import { buildBvh, raycast, buildSdfGrid3D, sampleSdf3D } from './bvh.js';

const isFloatArray = a => a instanceof Float32Array || a instanceof Float64Array;
const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
const length3 = (x, y, z) => Math.sqrt(x * x + y * y + z * z);

export function buildBentAoScene(mesh, { res = 48 } = {}) {
  const sdf = buildSdfGrid3D(mesh, { res });
  return { bvh: buildBvh(mesh), sdf };
}

function hemisphereDirections(rays) {
  const directions = [], half = rays / 2;
  for (let r = 0; r < half; r++) {
    const u = (r + 0.5) / half, f = r * 0.6180339887498949;
    const phi = 6.283185307179586 * (f - Math.floor(f)), ru = Math.sqrt(u);
    const a = ru * Math.cos(phi), b = ru * Math.sin(phi), c = Math.sqrt(1 - u);
    directions.push([a, b, c], [-a, -b, c]);
  }
  return directions;
}

export function evalBentAo(scene, points, normals, { radius = 0.1 * scene.sdf.diag, rays = 32 } = {}) {
  if (!Number.isFinite(radius) || radius <= 0) throw new RangeError('radius 必须为有限正数');
  if (!Number.isInteger(rays) || rays % 2 || rays < 4 || rays > 256) {
    throw new RangeError('rays 必须是 4 到 256 之间的偶数');
  }
  if (!isFloatArray(points) || !isFloatArray(normals)) throw new TypeError('点和法线需要浮点数组');
  if (points.length % 3 || points.length !== normals.length) throw new RangeError('点和法线需要等长的三分量坐标');

  const { bvh, sdf } = scene, rScale = radius / 1.12;
  const contactRange = Math.min(radius, Math.max(0.24 * rScale, 0.12 * rScale + 0.6 * (sdf.h * Math.sqrt(3))));
  const interval = { tMin: 0, tMax: radius }, bias = 0.0003 * Math.max(1, rScale);
  const minStep = 0.028 * rScale, eCap = 0.025 * rScale, directions = hemisphereDirections(rays);
  const ao = new Float32Array(points.length / 3), bent = new Float32Array(points.length);
  for (let i = 0; i < ao.length; i++) {
    const k = 3 * i, px = points[k], py = points[k + 1], pz = points[k + 2];
    let nx = normals[k], ny = normals[k + 1], nz = normals[k + 2];
    if (![px, py, pz, nx, ny, nz].every(Number.isFinite)) throw new TypeError('点或法线含非有限数');
    const scale = Math.max(Math.abs(nx), Math.abs(ny), Math.abs(nz)) || 1;
    nx /= scale; ny /= scale; nz /= scale;
    const len = length3(nx, ny, nz);
    if (scale * len < 1e-12) throw new RangeError('点 ' + i + ' 的法线过短');
    nx /= len; ny /= len; nz /= len;
    const ax = Math.abs(nx) < 0.9 ? 1 : 0, ay = 1 - ax;
    let tx = -nz * ay, ty = nz * ax, tz = nx * ay - ny * ax;
    const tLen = length3(tx, ty, tz);
    tx /= tLen; ty /= tLen; tz /= tLen;
    const bx = ny * tz - nz * ty, by = nz * tx - nx * tz, bz = nx * ty - ny * tx;
    const origin = [px + bias * nx, py + bias * ny, pz + bias * nz];
    let vs = 0, sx = 0, sy = 0, sz = 0;
    for (const [a, b, c] of directions) {
      const wx = tx * a + bx * b + nx * c, wy = ty * a + by * b + ny * c, wz = tz * a + bz * b + nz * c;
      const hit = raycast(bvh, origin, [wx, wy, wz], interval);
      let v = 1;
      if (hit && hit.t <= contactRange) {
        v = hit.t / radius;
      } else {
        let s = contactRange;
        for (let step = 0; step < 24 && s <= radius; step++) {
          const d = sampleSdf3D(sdf, px + wx * s, py + wy * s, pz + wz * s);
          const e = Math.max(Math.min(eCap, 0.1 * s * c), 1e-6);
          const sv = clamp((d + e) / (4 * e), 0, 1), fade = Math.max(0, 1 - s / radius);
          v = Math.min(v, 1 + (sv - 1) * fade);
          if (v < 0.01) break;
          s += Math.max(d, minStep);
        }
        if (hit) v = Math.min(v, hit.t / radius);
      }
      vs += v; sx += wx * v; sy += wy * v; sz += wz * v;
    }
    ao[i] = vs / rays;
    const sumLen = length3(sx, sy, sz);
    bent.set(sumLen > 1e-4 ? [sx / sumLen, sy / sumLen, sz / sumLen] : [nx, ny, nz], k);
  }
  return { ao, bent };
}

export function encodeBentNormalMap(bent, ao) {
  if (!isFloatArray(bent) || !isFloatArray(ao)) throw new TypeError('弯曲法线和遮蔽需要浮点数组');
  if (bent.length !== 3 * ao.length) throw new RangeError('弯曲法线与遮蔽长度不符');
  const rgba = new Uint8Array(4 * ao.length);
  for (let i = 0; i < ao.length; i++) {
    for (let j = 0; j < 3; j++) {
      const v = bent[3 * i + j];
      if (!Number.isFinite(v)) throw new TypeError('弯曲法线或遮蔽含非有限数');
      rgba[4 * i + j] = Math.round((clamp(v, -1, 1) * 0.5 + 0.5) * 255);
    }
    if (!Number.isFinite(ao[i])) throw new TypeError('弯曲法线或遮蔽含非有限数');
    rgba[4 * i + 3] = Math.round(clamp(ao[i], 0, 1) * 255);
  }
  return rgba;
}

export function decodeBentNormalMap(rgba) {
  if (!(rgba instanceof Uint8Array || rgba instanceof Uint8ClampedArray)) throw new TypeError('rgba 需要字节数组');
  if (rgba.length % 4) throw new RangeError('rgba 长度必须是 4 的倍数');
  const ao = new Float32Array(rgba.length / 4), bent = new Float32Array(3 * ao.length);
  for (let i = 0; i < ao.length; i++) {
    const k = 4 * i, x = rgba[k] / 255 * 2 - 1, y = rgba[k + 1] / 255 * 2 - 1, z = rgba[k + 2] / 255 * 2 - 1;
    const len = length3(x, y, z);
    if (len > 0.25) bent.set([x / len, y / len, z / len], 3 * i);
    ao[i] = rgba[k + 3] / 255;
  }
  return { bent, ao };
}

export function coneOcclusion(dir, axis, visibility, coneAngle = Math.PI / 4) {
  for (const v of [dir, axis]) {
    if (!(Array.isArray(v) || ArrayBuffer.isView(v)) || v.length !== 3 ||
        !Number.isFinite(v[0]) || !Number.isFinite(v[1]) || !Number.isFinite(v[2])) {
      throw new TypeError('方向和轴需要三个有限数');
    }
  }
  const dirScale = Math.max(Math.abs(dir[0]), Math.abs(dir[1]), Math.abs(dir[2]));
  const axisScale = Math.max(Math.abs(axis[0]), Math.abs(axis[1]), Math.abs(axis[2]));
  if (!dirScale || !axisScale) throw new RangeError('方向和轴不能是零向量');
  if (!Number.isFinite(visibility)) throw new RangeError('visibility 必须是有限数');
  if (!Number.isFinite(coneAngle) || coneAngle <= 0 || coneAngle > Math.PI / 2) {
    throw new RangeError('coneAngle 必须在 0 到 π/2 之间');
  }
  // 点积与模长之比不受缩放影响，先缩放可防止有限方向的平方上溢或下溢。
  const dx = dir[0] / dirScale, dy = dir[1] / dirScale, dz = dir[2] / dirScale;
  const ax = axis[0] / axisScale, ay = axis[1] / axisScale, az = axis[2] / axisScale;
  const cDir = clamp((dx * ax + dy * ay + dz * az) / (length3(dx, dy, dz) * length3(ax, ay, az)), -1, 1);
  const cv = Math.acos(Math.sqrt(clamp(1 - visibility, 0, 1)));
  const beta = Math.acos(cDir), dd = Math.abs(cv - coneAngle);
  const x = 1 - clamp((beta - dd) / Math.max(cv + coneAngle - dd, 1e-4), 0, 1);
  const overlap = x * x * (3 - 2 * x), cap = 1 - Math.cos(coneAngle);
  // 极窄光锥的面积会舍入为零，此时任何可表示的非零可见半角都覆盖其半角。
  if (cap === 0) return cv > 0 ? overlap : 0;
  return overlap * (1 - Math.cos(Math.min(cv, coneAngle))) / cap;
}
