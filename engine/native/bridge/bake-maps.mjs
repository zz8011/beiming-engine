// 北冥引擎 · 在处理器上按低模 UV 烘焙高模表面，坐标右手、Y 向上，贴图首行对应最大 v。
//   bakePbrMaps(low, high?, {resolution, creaseDeg, cage, sdfRes, aoRadius, materials, aoMode}?)
//     → {width, height, normalRgb, ormRgb, albedoRgb, mask, bakedTexels, dilatedTexels, meanAo,
//        meanNormalDeltaDeg, mesh, normals, tangents}。导出时配套使用返回的低模、法线与切线。
//     aoMode 取 'sdf13'（默认）或 'hybrid-bent'；后者的遮蔽改由 engine/form/bent-ao.js 计算，并多返回 bentRgba：
//     RGB 是高模物体空间的弯曲法线，A 是遮蔽，没烘到也没扩到的像素为 128,128,128,0（解码后无方向）。
//   dilateGutter(maps, mask, width, height, passes?) → 新填像素数；原地扩展各字节图与掩码。
//   encodePngRgb(rgb, width, height) → Buffer；将行优先的八位 RGB 编成不隔行的 PNG。
import { deflateSync } from 'node:zlib';
import { makeMesh, meshBounds, buildBvh, raycast, closestPoint, buildSdfGrid3D, evalSdfAo13Tap } from '../../form/bvh.js';
import { buildBentAoScene, evalBentAo, encodeBentNormalMap } from '../../form/bent-ao.js';

const up = [0, 1, 0];
const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
const quantize = x => Math.round(255 * clamp(x, 0, 1));
const dot = (a, b) => a[0]*b[0] + a[1]*b[1] + a[2]*b[2];
const cross = (a, b) => [a[1]*b[2] - a[2]*b[1], a[2]*b[0] - a[0]*b[2], a[0]*b[1] - a[1]*b[0]];
const times = (v, s) => [v[0]*s, v[1]*s, v[2]*s];
const plusScaled = (a, b, s) => [a[0] + s*b[0], a[1] + s*b[1], a[2] + s*b[2]];
const divide = (v, s) => [v[0]/s, v[1]/s, v[2]/s];
const unit = v => divide(v, Math.sqrt(dot(v, v)));
const perpendicular = n => unit(cross(Math.abs(n[1]) < 0.9 ? up : [1, 0, 0], n));
const triple = (data, at) => [data[at], data[at + 1], data[at + 2]];

function tangentOf(v, n) {
  const t = plusScaled(v, n, -dot(n, v));
  return dot(t, t) > 1e-14 ? unit(t) : perpendicular(n);
}

function blend(data, a, b, c, w) {
  return [
    w[0]*data[a] + w[1]*data[b] + w[2]*data[c],
    w[0]*data[a+1] + w[1]*data[b+1] + w[2]*data[c+1],
    w[0]*data[a+2] + w[1]*data[b+2] + w[2]*data[c+2],
  ];
}

// 相同位置共用同一份邻面列表。有限双精度数只有正负零需要额外区分位型。
function positionFans(verts) {
  const order = Uint32Array.from({ length: verts.length / 3 }, (_, i) => i);
  function compare(a, b) {
    for (let k = 0; k < 3; k++) {
      const x = verts[3*a+k], y = verts[3*b+k];
      if (!Object.is(x, y)) return x - y || (Object.is(x, -0) ? -1 : 1);
    }
    return 0;
  }
  order.sort((a, b) => compare(a, b) || a - b);
  const fans = new Array(order.length);
  for (let i = 0; i < order.length; i++) {
    const v = order[i], previous = order[i-1];
    fans[v] = i && compare(v, previous) === 0 ? fans[previous] : [];
  }
  return fans;
}

function cornerFrames({ verts, tris }, cutoff) {
  const fans = positionFans(verts), count = tris.length / 3;
  const faceNormals = new Array(count), areas = new Float64Array(count);
  const corners = new Float64Array(3 * tris.length);
  for (let f = 0; f < count; f++) {
    const h = 3*f, a = triple(verts, 3*tris[h]);
    const ab = plusScaled(triple(verts, 3*tris[h+1]), a, -1);
    const ac = plusScaled(triple(verts, 3*tris[h+2]), a, -1);
    const normal = cross(ab, ac), length = Math.sqrt(dot(normal, normal));
    if (length <= 1e-15) {
      faceNormals[f] = up;
      continue;
    }
    areas[f] = length/2;
    faceNormals[f] = divide(normal, length);
    // 有效三角形的三个位置必然互异，每个邻面列表只追加一次。
    for (let k = 0; k < 3; k++) fans[tris[h+k]].push(f);
  }
  for (let h = 0; h < tris.length; h++) {
    const f = Math.floor(h/3), normal = faceNormals[f];
    let n = normal;
    if (areas[f]) {
      const acc = [0, 0, 0];
      for (const g of fans[tris[h]]) {
        const other = faceNormals[g];
        if (dot(other, normal) >= cutoff) {
          for (let k = 0; k < 3; k++) acc[k] += areas[g]*other[k];
        }
      }
      const length = Math.sqrt(dot(acc, acc));
      if (length > 1e-15) n = divide(acc, length);
    }
    corners.set(n, 3*h);
  }
  return { faceNormals, areas, corners };
}

function faceTangents({ verts, uvs, tris }, areas) {
  return Array.from(areas, (area, f) => {
    if (!area) return null;
    const a = tris[3*f], b = tris[3*f+1], c = tris[3*f+2];
    const du1 = uvs[2*b] - uvs[2*a], dv1 = uvs[2*b+1] - uvs[2*a+1];
    const du2 = uvs[2*c] - uvs[2*a], dv2 = uvs[2*c+1] - uvs[2*a+1];
    const det = du1*dv2 - du2*dv1;
    if (Math.abs(det) < 1e-12) return null;
    const p = triple(verts, 3*a);
    const e1 = plusScaled(triple(verts, 3*b), p, -1), e2 = plusScaled(triple(verts, 3*c), p, -1);
    const tangent = unit(divide(plusScaled(times(e1, dv2), e2, -dv1), det));
    const bitangent = unit(divide(plusScaled(times(e2, du1), e1, -du2), det));
    const weight = Math.max(area, 1e-10);
    return { sign: det < 0 ? -1 : 1, tangent: times(tangent, weight), bitangent: times(bitangent, weight) };
  });
}

function splitLow(low, corners, bases) {
  const byVertex = new Array(low.verts.length / 3), originals = [], firstCorner = [];
  const tris = new Uint32Array(low.tris.length);
  for (let h = 0; h < tris.length; h++) {
    const v = low.tris[h], variants = byVertex[v] ??= [];
    const sign = bases[Math.floor(h/3)]?.sign;
    let id = variants.find(i => {
      if (bases[Math.floor(firstCorner[i]/3)]?.sign !== sign) return false;
      const off = 3*firstCorner[i];
      return Object.is(corners[off], corners[3*h]) && Object.is(corners[off+1], corners[3*h+1]) &&
        Object.is(corners[off+2], corners[3*h+2]);
    });
    if (id === undefined) {
      id = originals.length;
      originals.push(v);
      firstCorner.push(h);
      variants.push(id);
    }
    tris[h] = id;
  }
  function copy(data, size) {
    const out = new data.constructor(size * originals.length);
    for (let i = 0; i < originals.length; i++) {
      for (let k = 0; k < size; k++) out[size*i+k] = data[size*originals[i]+k];
    }
    return out;
  }
  const mesh = { verts: copy(low.verts, 3), uvs: copy(low.uvs, 2), tris };
  if (low.colors) mesh.colors = copy(low.colors, 3);
  for (const key of ['triMat', 'triPart', 'partNames']) if (low[key]) mesh[key] = low[key].slice();
  const normals = Float32Array.from({ length: 3*originals.length }, (_, k) => corners[3*firstCorner[Math.floor(k/3)] + k%3]);
  return { mesh, normals, firstCorner };
}

function buildTangents({ verts, tris }, firstCorner, corners, bases) {
  const accT = new Float64Array(verts.length), accB = new Float64Array(verts.length);
  for (let h = 0; h < tris.length; h++) {
    const basis = bases[Math.floor(h/3)];
    if (!basis) continue;
    const at = 3*tris[h];
    for (let k = 0; k < 3; k++) {
      accT[at+k] += basis.tangent[k];
      accB[at+k] += basis.bitangent[k];
    }
  }
  const tangents = new Float32Array(4*firstCorner.length);
  for (let i = 0; i < firstCorner.length; i++) {
    // 无朝向顶点的两项累加均为零，得到垂线与正手性，副切线即 n × t。
    const n = triple(corners, 3*firstCorner[i]), t = tangentOf(triple(accT, 3*i), n);
    tangents.set(t, 4*i);
    tangents[4*i+3] = dot(cross(n, t), triple(accB, 3*i)) < 0 ? -1 : 1;
  }
  return tangents;
}

function rasterize({ tris, uvs }, areas, size, mask, visit) {
  for (let f = 0; f < areas.length; f++) {
    if (!areas[f]) continue;
    const a = tris[3*f], b = tris[3*f+1], c = tris[3*f+2];
    const x0 = uvs[2*a]*size, x1 = uvs[2*b]*size, x2 = uvs[2*c]*size;
    const y0 = (1-uvs[2*a+1])*size, y1 = (1-uvs[2*b+1])*size, y2 = (1-uvs[2*c+1])*size;
    const d = (y1-y2)*(x0-x2) + (x2-x1)*(y0-y2);
    if (Math.abs(d) < 1e-10) continue;
    const left = Math.min(x0,x1,x2), right = Math.max(x0,x1,x2);
    const top = Math.min(y0,y1,y2), bottom = Math.max(y0,y1,y2);
    if (right < 0.5 || left > size-0.5 || bottom < 0.5 || top > size-0.5) continue;
    const xmin = Math.max(0, Math.floor(left)), xmax = Math.min(size-1, Math.ceil(right));
    const ymin = Math.max(0, Math.floor(top)), ymax = Math.min(size-1, Math.ceil(bottom));
    for (let y = ymin; y <= ymax; y++) {
      for (let x = xmin; x <= xmax; x++) {
        const pixel = y*size + x;
        if (mask[pixel]) continue;
        const dx = x+0.5-x2, dy = y+0.5-y2;
        const w0 = ((y1-y2)*dx + (x2-x1)*dy)/d, w1 = ((y2-y0)*dx + (x0-x2)*dy)/d, w2 = 1-w0-w1;
        if (Math.min(w0,w1,w2) < -1e-4) continue;
        mask[pixel] = 1;
        visit(pixel, f, a, b, c, [w0, w1, w2]);
      }
    }
  }
}

function surfaceNormal(v, fallback) {
  const length = Math.sqrt(dot(v, v));
  return length > 1e-9 ? divide(v, length) : fallback;
}

function project(bvh, { corners, faceNormals }, d, p, n) {
  function normalAt(tri, bary) {
    const off = 9*tri;
    return surfaceNormal(blend(corners, off, off+3, off+6, bary), faceNormals[tri]);
  }
  const origin = plusScaled(p, n, d), dir = times(n, -1), tMax = 2*d;
  let tMin = 0;
  for (let attempt = 0; attempt < 8 && tMin <= tMax; attempt++) {
    const hit = raycast(bvh, origin, dir, { tMin, tMax });
    if (!hit) break;
    const bary = [1-hit.u-hit.v, hit.u, hit.v], normal = normalAt(hit.tri, bary);
    if (dot(normal, n) > 0.05) return { point: plusScaled(origin, n, -hit.t), normal, tri: hit.tri, bary };
    tMin = hit.t + Math.max(1e-9*d, 1e-12*hit.t);
  }
  const { point, tri, bary } = closestPoint(bvh, p);
  const normal = normalAt(tri, bary);
  return { point, normal: dot(normal, n) >= 0 ? normal : times(normal, -1), tri, bary };
}

function checkMaterials(materials) {
  if (!Array.isArray(materials)) throw new RangeError('materials 必须是数组');
  for (const m of materials) {
    if (!m || typeof m !== 'object' || Array.isArray(m)) throw new RangeError('材质条目必须是对象');
    for (const key of ['roughness', 'metalness']) {
      const x = m[key];
      if (x !== undefined && !(Number.isFinite(x) && x >= 0 && x <= 1)) throw new RangeError(key + ' 超出范围');
    }
    const c = m.color;
    if (c !== undefined && !((Array.isArray(c) || ArrayBuffer.isView(c)) && c.length === 3 &&
        [c[0], c[1], c[2]].every(x => Number.isFinite(x) && x >= 0))) throw new RangeError('color 需要三个非负有限数');
  }
}

function rgbImage(size, r, g, b) {
  const data = new Uint8Array(3*size);
  for (let i = 0; i < data.length; i += 3) {
    data[i] = r;
    data[i+1] = g;
    data[i+2] = b;
  }
  return data;
}

function srgb(x) {
  const c = clamp(x, 0, 1);
  return quantize(c <= 0.0031308 ? 12.92*c : 1.055*Math.pow(c, 1/2.4) - 0.055);
}

export function bakePbrMaps(low, high = null, {
  resolution = 512, creaseDeg = 42, cage = 0.08, sdfRes = 48, aoRadius, materials = [], aoMode = 'sdf13',
} = {}) {
  const same = high === null || high === low;
  low = makeMesh(low);
  high = same ? low : makeMesh(high);
  if (!low.uvs || !low.tris.length || !high.tris.length) throw new RangeError('低模需要 UV，高低模均需要三角形');
  if (!Number.isInteger(resolution) || resolution < 16 || resolution > 2048) throw new RangeError('resolution 需要 16 到 2048 的整数');
  if (!(Number.isFinite(creaseDeg) && creaseDeg > 0 && creaseDeg <= 180)) throw new RangeError('creaseDeg 超出范围');
  if (!(Number.isFinite(cage) && cage > 0 && cage <= 1)) throw new RangeError('cage 超出范围');
  checkMaterials(materials);
  if (aoMode !== 'sdf13' && aoMode !== 'hybrid-bent') throw new RangeError("aoMode 只能是 'sdf13' 或 'hybrid-bent'");
  const hybrid = aoMode === 'hybrid-bent';
  const cutoff = Math.cos(creaseDeg*Math.PI/180), frames = cornerFrames(low, cutoff);
  const bases = faceTangents(low, frames.areas);
  const { mesh, normals, firstCorner } = splitLow(low, frames.corners, bases);
  const tangents = buildTangents(mesh, firstCorner, frames.corners, bases);
  const highFrames = same ? null : cornerFrames(high, cutoff), bvh = same ? null : buildBvh(high);
  const d = cage*meshBounds(low).diag;
  const sdf = hybrid ? null : buildSdfGrid3D(high, { res: sdfRes }), scene = hybrid ? buildBentAoScene(high, { res: sdfRes }) : null;
  const count = resolution*resolution, mask = new Uint8Array(count);
  const normalRgb = rgbImage(count, 128, 128, 255), ormRgb = rgbImage(count, 255, 204, 0);
  const albedoRgb = high.colors || materials.some(m => m.color !== undefined) ? rgbImage(count, 189, 199, 214) : null;
  const points = new Float64Array(3*count), directions = new Float64Array(3*count), pixels = new Uint32Array(count);
  let bakedTexels = 0, sumAngle = 0;
  rasterize(mesh, frames.areas, resolution, mask, (pixel, f, a, b, c, w) => {
    const p = blend(mesh.verts, 3*a, 3*b, 3*c, w);
    const n = surfaceNormal(blend(normals, 3*a, 3*b, 3*c, w), frames.faceNormals[f]);
    const sample = same ? { point: p, normal: n, tri: f, bary: w } : project(bvh, highFrames, d, p, n);
    // 同模的法线就是基底的第三轴，保留已写入的精确平法线，避免正交化舍入到相邻字节。
    if (!same) {
      const t = tangentOf(blend(tangents, 4*a, 4*b, 4*c, w), n);
      const h = w[0]*tangents[4*a+3] + w[1]*tangents[4*b+3] + w[2]*tangents[4*c+3];
      const bitangent = times(cross(n, t), h < 0 ? -1 : 1);
      const x = clamp(dot(sample.normal, t), -1, 1), y = clamp(dot(sample.normal, bitangent), -1, 1);
      const z = clamp(dot(sample.normal, n), -1, 1), length = Math.max(Math.sqrt(x*x+y*y+z*z), 1e-8);
      normalRgb[3*pixel] = quantize(x/length/2 + 0.5);
      normalRgb[3*pixel+1] = quantize(y/length/2 + 0.5);
      normalRgb[3*pixel+2] = quantize(z/length/2 + 0.5);
      sumAngle += Math.acos(z/length)*180/Math.PI;
    }
    const m = materials[high.triMat?.[sample.tri] ?? 0];
    ormRgb[3*pixel+1] = quantize(m?.roughness ?? 0.8);
    ormRgb[3*pixel+2] = quantize(m?.metalness ?? 0);
    if (albedoRgb) {
      const off = 3*sample.tri;
      const tint = high.colors && blend(high.colors, 3*high.tris[off], 3*high.tris[off+1], 3*high.tris[off+2], sample.bary);
      for (let k = 0; k < 3; k++) albedoRgb[3*pixel+k] = srgb((m?.color?.[k] ?? 1)*(tint?.[k] ?? 1));
    }
    points.set(sample.point, 3*bakedTexels);
    directions.set(sample.normal, 3*bakedTexels);
    pixels[bakedTexels++] = pixel;
  });
  if (!bakedTexels) throw new RangeError('低模 UV 没有覆盖任何像素中心');
  const at = points.subarray(0, 3*bakedTexels), along = directions.subarray(0, 3*bakedTexels);
  const reach = aoRadius === undefined ? undefined : { radius: aoRadius };
  const lit = hybrid ? evalBentAo(scene, at, along, reach) : null, ao = hybrid ? lit.ao : evalSdfAo13Tap(sdf, at, along, reach);
  let sumAo = 0;
  for (let i = 0; i < bakedTexels; i++) {
    const value = ao[i];
    if (!Number.isFinite(value)) throw new RangeError('像素 ' + pixels[i] + ' 的遮蔽值不是有限数');
    ormRgb[3*pixels[i]] = quantize(value);
    sumAo += value;
  }
  const maps = albedoRgb ? [normalRgb, ormRgb, albedoRgb] : [normalRgb, ormRgb];
  let bentRgb = null;
  if (hybrid) {
    const packed = encodeBentNormalMap(lit.bent, ao);
    bentRgb = rgbImage(count, 128, 128, 128);
    for (let i = 0; i < bakedTexels; i++) bentRgb.set(packed.subarray(4*i, 4*i+3), 3*pixels[i]);
    maps.push(bentRgb);
  }
  const dilatedTexels = dilateGutter(maps, mask, resolution, resolution, 8);
  const result = { width: resolution, height: resolution, normalRgb, ormRgb, albedoRgb, mask, bakedTexels,
    dilatedTexels, meanAo: sumAo/bakedTexels, meanNormalDeltaDeg: sumAngle/bakedTexels, mesh, normals, tangents };
  if (!hybrid) return result;
  // 方向随其他图一起外扩；A 取同一像素的遮蔽，外扩出来的像素也因此与 ORM 一致。
  const bentRgba = new Uint8Array(4*count);
  for (let p = 0; p < count; p++) {
    bentRgba.set(bentRgb.subarray(3*p, 3*p+3), 4*p);
    bentRgba[4*p+3] = mask[p] ? ormRgb[3*p] : 0;
  }
  return { ...result, bentRgba };
}

export function dilateGutter(maps, mask, width, height, passes = 8) {
  if (!Number.isInteger(width) || width < 1 || !Number.isInteger(height) || height < 1) throw new RangeError('宽高必须是正整数');
  if (!Number.isInteger(passes) || passes < 0 || passes > 64) throw new RangeError('passes 需要 0 到 64 的整数');
  if (!Array.isArray(maps) || !(mask instanceof Uint8Array)) throw new TypeError('需要字节图数组与字节掩码');
  const size = width*height;
  if (mask.length !== size) throw new RangeError('掩码长度不符');
  const channels = maps.map(map => {
    if (!(map instanceof Uint8Array)) throw new TypeError('贴图必须是字节数组');
    if (!map.length || map.length % size) throw new RangeError('贴图通道数必须是正整数');
    return map.length / size;
  });
  if (!passes) return 0;
  const queue = new Uint32Array(size), seen = new Uint8Array(mask);
  let end = 0;
  for (let p = 0; p < size; p++) if (mask[p]) queue[end++] = p;
  const initial = end, neighbors = new Uint32Array(9);
  function neighborhood(pixel) {
    const x = pixel % width, y = Math.floor(pixel / width);
    let count = 0;
    for (let row = Math.max(0,y-1); row <= Math.min(height-1,y+1); row++) {
      for (let col = Math.max(0,x-1); col <= Math.min(width-1,x+1); col++) neighbors[count++] = row*width+col;
    }
    return count;
  }
  let begin = 0;
  for (let pass = 0; pass < passes && begin < end && end < size; pass++) {
    const next = end;
    for (let i = begin; i < next; i++) {
      const count = neighborhood(queue[i]);
      for (let j = 0; j < count; j++) {
        const p = neighbors[j];
        if (!seen[p]) {
          seen[p] = 1;
          queue[end++] = p;
        }
      }
    }
    // 仅 mask 非零的格子可作供体，整圈就绪后才提交新颜色和掩码。
    const pending = channels.map(c => new Uint8Array((end-next)*c));
    for (let i = next; i < end; i++) {
      const count = neighborhood(queue[i]);
      let donors = 0;
      for (let j = 0; j < count; j++) if (mask[neighbors[j]]) neighbors[donors++] = neighbors[j];
      for (let m = 0; m < maps.length; m++) {
        const c = channels[m];
        for (let k = 0; k < c; k++) {
          let sum = 0;
          for (let j = 0; j < donors; j++) sum += maps[m][c*neighbors[j]+k];
          pending[m][c*(i-next)+k] = Math.floor(sum/donors);
        }
      }
    }
    for (let i = next; i < end; i++) {
      const p = queue[i];
      for (let m = 0; m < maps.length; m++) {
        const c = channels[m];
        for (let k = 0; k < c; k++) maps[m][c*p+k] = pending[m][c*(i-next)+k];
      }
      mask[p] = 2;
    }
    begin = next;
  }
  return end - initial;
}

const crcTable = Uint32Array.from({ length: 256 }, (_, byte) => {
  let c = byte;
  for (let bit = 0; bit < 8; bit++) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
  return c;
});

function chunk(type, data) {
  const result = Buffer.alloc(12 + data.length);
  result.writeUInt32BE(data.length);
  result.write(type, 4, 4, 'ascii');
  result.set(data, 8);
  let crc = 0xffffffff;
  for (let i = 4; i < result.length-4; i++) crc = crcTable[(crc ^ result[i]) & 255] ^ (crc >>> 8);
  result.writeUInt32BE((~crc) >>> 0, result.length-4);
  return result;
}

function paeth(a, b, c) {
  const p = a+b-c, da = Math.abs(p-a), db = Math.abs(p-b), dc = Math.abs(p-c);
  if (da <= db && da <= dc) return a;
  return db <= dc ? b : c;
}

export function encodePngRgb(rgb, width, height) {
  if (!Number.isInteger(width) || width < 1 || width > 16384 ||
      !Number.isInteger(height) || height < 1 || height > 16384) throw new RangeError('PNG 宽高需要 1 到 16384 的整数');
  if (!(rgb instanceof Uint8Array)) throw new TypeError('PNG 需要字节数组');
  const stride = 3*width;
  if (rgb.length !== stride*height) throw new RangeError('RGB 长度不符');
  const rows = Buffer.alloc((stride+1)*height);
  const filters = [4, 1, 2, 0], candidate = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const row = y*(stride+1);
    let best = Infinity;
    for (const filter of filters) {
      let score = 0;
      for (let k = 0; k < stride; k++) {
        const off = y*stride+k, left = k >= 3 ? rgb[off-3] : 0;
        const above = y ? rgb[off-stride] : 0, corner = y && k >= 3 ? rgb[off-stride-3] : 0;
        let pred = 0;
        if (filter === 4) pred = paeth(left, above, corner);
        else if (filter === 1) pred = left;
        else if (filter === 2) pred = above;
        const d = (rgb[off]-pred) & 255;
        candidate[k] = d;
        score += Math.min(d, 256-d);
      }
      if (score < best) {
        best = score;
        rows[row] = filter;
        rows.set(candidate, row+1);
      }
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;
  return Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]), chunk('IHDR', header),
    chunk('IDAT', deflateSync(rows, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}
