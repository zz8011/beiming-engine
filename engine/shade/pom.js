// 北冥引擎 · 物理材质的视差遮蔽贴图、贴图片掩码与凸棱距离。
//   featherIslandAtlas(data, size) → RGBA 字节副本，保留 RGB 片号，A 编码到片边的八邻域距离。
//   buildIslandAtlas(mesh, { size = 1024 }) → { data, size, islands, triIsland, vertexIsland }，输入为带 UV 的 RawMesh。
//   markConvexEdges(mesh, { angleDeg = 38 }) → { edge, hard, found }，依次为逐角三分量距离（米）、逐面棱位掩码、凸棱数。
//   attachPom({ THREE }, material, { islands, depth = 0.025, shadow = 0.8 }) → 无返回值。深度以米计，阴影强度为 0～1。
//   setPomHeight(material, texture) → 无返回值。传入线性单通道高度图（白高黑低），传 null 关闭，无需重编。
//   createMaterialPageLod({ pages, load, upload, nextFrame, budget = 4 }) → { update, status, dispose }。
// 每页提供 material 和常驻 low；load(页号) 取高清，upload(纹理) 上传，nextFrame() 等下一帧，budget 限制高清页数。
// update(dt, { hits, pixelsPerMetre }) 返回本次载入的 Promise 或 null；status() 返回状态副本；dispose() 退回低清并释放高清。
// 预算已满时，新页载入并校验通过后才把需求最低的高清页退回低清，再逐帧上传新页。
// 调用方从镜头沿 7×6 个标准化设备坐标发射单位射线：x = −0.9 + 0.3i（i = 0…6），y = −0.8 + 0.32j（j = 0…5）。
// 用 engine/form/bvh.js 的 raycast 取 120 米内全场最近命中，将 { page: triPage[三角形号], distance: t } 加入 hits，未命中略过。
// pixelsPerMetre = 画面高度像素 / (2 × tan(竖直视场角 / 2))。每页材质和掩码均使用该页的局部贴图坐标。
// toGeometry 保留 RawMesh 顶点顺序：geometry.setAttribute('parallaxIsland', new THREE.BufferAttribute(vertexIsland, 1))。
// 掩码用 new THREE.DataTexture(data, size, size)，设置 needsUpdate = true；第零行对应 v = 0。
// 高度图与 map 同向，使用线性过滤和多级。各页共享高度量程，低清每 2×2 格平均；掩码边长应小于等于高度图边长。
// attachPom 要最后挂，程序键在替换钩子前固定，之后不要再叠 onBeforeCompile。
// 清漆、光泽、虹彩、透射、高光等附加贴图沿用原坐标。几何体、深度、投影和墨线通道保持原样。
import { inject, programKey } from './patch.js';
import { bumpGlsl } from './util.glsl.js';
import { DEG } from '../core/math.js';

function checkSize(size) {
  if (!Number.isInteger(size) || size < 1 || size > 8192) throw new RangeError('无效的掩码边长');
}

export function featherIslandAtlas(data, size) {
  checkSize(size);
  if (!(data instanceof Uint8Array) || data.length !== 4 * size * size) throw new RangeError('掩码数据长度不正确');
  const out = new Uint8Array(data);
  // 清零 A 后整字只作相等和判空比较，两种字节序都成立。
  for (let i = 3; i < out.length; i += 4) out[i] = 0;
  const ids = new Uint32Array(out.buffer);
  const dist = new Uint8Array(ids.length);
  // 图外和异片相邻的格子距离为零，故图框留零，两遍只需扫内圈。
  for (const dir of [1, -1]) {
    const start = dir === 1 ? 1 : size - 2;
    for (let y = start; y > 0 && y < size - 1; y += dir) {
      for (let x = start; x > 0 && x < size - 1; x += dir) {
        const i = y * size + x, id = ids[i], row = i - dir * size;
        if (id && ids[i - dir] === id && ids[row - 1] === id && ids[row] === id && ids[row + 1] === id) {
          const near = Math.min(dist[i - dir], dist[row - 1], dist[row], dist[row + 1]);
          dist[i] = Math.min(dir === 1 ? 15 : dist[i], near + 1);
        } else {
          dist[i] = 0;
        }
      }
    }
  }
  for (let i = 0; i < dist.length; i++) out[4 * i + 3] = 17 * dist[i];
  return out;
}

function pointKey(verts, i, scale) {
  return Math.round(verts[i] * scale) + ',' + Math.round(verts[i + 1] * scale) + ',' + Math.round(verts[i + 2] * scale);
}

function rasterTriangle(data, size, uvs, a, b, c, id) {
  const x0 = uvs[2 * a] * size, y0 = uvs[2 * a + 1] * size;
  const x1 = uvs[2 * b] * size, y1 = uvs[2 * b + 1] * size;
  const x2 = uvs[2 * c] * size, y2 = uvs[2 * c + 1] * size;
  const det = (x1 - x0) * (y2 - y0) - (x2 - x0) * (y1 - y0);
  if (Math.abs(det) < 1e-8) return;
  const s = det < 0 ? -1 : 1, tol = -1e-6 * Math.abs(det);
  const xmin = Math.max(0, Math.floor(Math.min(x0, x1, x2))), xmax = Math.min(size - 1, Math.ceil(Math.max(x0, x1, x2)));
  const ymin = Math.max(0, Math.floor(Math.min(y0, y1, y2))), ymax = Math.min(size - 1, Math.ceil(Math.max(y0, y1, y2)));
  for (let y = ymin; y <= ymax; y++) {
    const py = y + 0.5;
    for (let x = xmin; x <= xmax; x++) {
      const px = x + 0.5;
      const e0 = s * ((x1 - px) * (y2 - py) - (x2 - px) * (y1 - py));
      const e1 = s * ((x2 - px) * (y0 - py) - (x0 - px) * (y2 - py));
      const e2 = s * ((x0 - px) * (y1 - py) - (x1 - px) * (y0 - py));
      if (e0 < tol || e1 < tol || e2 < tol) continue;
      const i = 4 * (y * size + x);
      data[i] = id & 255;
      data[i + 1] = (id >>> 8) & 255;
      data[i + 2] = (id >>> 16) & 255;
      data[i + 3] = 255;
    }
  }
}

export function buildIslandAtlas({ verts, tris, uvs }, { size = 1024 } = {}) {
  if (!uvs) throw new RangeError('需要贴图坐标');
  checkSize(size);
  const count = tris.length / 3, parent = new Uint32Array(count), first = new Map();
  function root(i) {
    while (parent[i] !== i) {
      parent[i] = parent[parent[i]];
      i = parent[i];
    }
    return i;
  }
  for (let t = 0; t < count; t++) {
    parent[t] = t;
    for (let k = 0; k < 3; k++) {
      const v = tris[3 * t + k];
      const key = pointKey(verts, 3 * v, 1000) + '|' + Math.round(uvs[2 * v] * 100000) + ',' + Math.round(uvs[2 * v + 1] * 100000);
      const other = first.get(key);
      if (other === undefined) first.set(key, t);
      else parent[root(t)] = root(other);
    }
  }

  const labels = new Uint32Array(count), triIsland = new Uint32Array(count), vertexIsland = new Float32Array(verts.length / 3);
  const pixels = new Uint8Array(4 * size * size);
  let islands = 0;
  for (let t = 0; t < count; t++) {
    const r = root(t);
    if (!labels[r]) {
      if (++islands > 16777215) throw new RangeError('贴图片太多（超过 16777215 片）');
      labels[r] = islands;
    }
    const id = labels[r], a = tris[3 * t], b = tris[3 * t + 1], c = tris[3 * t + 2];
    triIsland[t] = id;
    vertexIsland[a] = id;
    vertexIsland[b] = id;
    vertexIsland[c] = id;
    rasterTriangle(pixels, size, uvs, a, b, c, id);
  }
  return { data: featherIslandAtlas(pixels, size), size, islands, triIsland, vertexIsland };
}

const length3 = (x, y, z) => Math.sqrt(x * x + y * y + z * z);

export function markConvexEdges({ verts, tris }, { angleDeg = 38 } = {}) {
  if (!Number.isFinite(angleDeg) || angleDeg <= 0 || angleDeg >= 180) throw new RangeError('无效的折角');
  const cosLimit = Math.cos(angleDeg * DEG), count = tris.length / 3;
  // 叉积的分量是有向投影面积的两倍（平方米），判棱时再除以模长。
  const areaVectors = new Float64Array(tris.length), centers = new Float64Array(tris.length);
  const twiceArea = new Float64Array(count), lengths = new Float64Array(tris.length);
  const keys = new Array(verts.length / 3), edges = new Map();
  for (let v = 0; v < keys.length; v++) keys[v] = pointKey(verts, 3 * v, 2000);
  for (let t = 0; t < count; t++) {
    const i = 3 * t, a = 3 * tris[i], b = 3 * tris[i + 1], c = 3 * tris[i + 2];
    const bx = verts[b] - verts[a], by = verts[b + 1] - verts[a + 1], bz = verts[b + 2] - verts[a + 2];
    const cx = verts[c] - verts[a], cy = verts[c + 1] - verts[a + 1], cz = verts[c + 2] - verts[a + 2];
    const nx = by * cz - bz * cy, ny = bz * cx - bx * cz, nz = bx * cy - by * cx;
    const area2 = length3(nx, ny, nz);
    if (area2 / 2 < 1e-10) continue;
    twiceArea[t] = area2;
    areaVectors[i] = nx;
    areaVectors[i + 1] = ny;
    areaVectors[i + 2] = nz;
    for (let k = 0; k < 3; k++) {
      centers[i + k] = (verts[a + k] + verts[b + k] + verts[c + k]) / 3;
      const u = tris[i + (k + 1) % 3], v = tris[i + (k + 2) % 3];
      if (keys[u] === keys[v]) continue;
      const p = 3 * u, q = 3 * v;
      lengths[i + k] = length3(verts[p] - verts[q], verts[p + 1] - verts[q + 1], verts[p + 2] - verts[q + 2]);
      const key = keys[u] < keys[v] ? keys[u] + '|' + keys[v] : keys[v] + '|' + keys[u];
      const list = edges.get(key);
      if (list) list.push(i + k);
      else edges.set(key, [i + k]);
    }
  }

  const hard = new Uint8Array(count), edge = new Float32Array(9 * count).fill(10);
  let found = 0;
  for (const list of edges.values()) {
    if (list.length !== 2) continue;
    const f = list[0] - list[0] % 3, g = list[1] - list[1] % 3;
    const af = twiceArea[f / 3], ag = twiceArea[g / 3];
    const nx = areaVectors[f] / af, ny = areaVectors[f + 1] / af, nz = areaVectors[f + 2] / af;
    if (nx * (areaVectors[g] / ag) + ny * (areaVectors[g + 1] / ag) + nz * (areaVectors[g + 2] / ag) > cosLimit) continue;
    if (nx * (centers[g] - centers[f]) + ny * (centers[g + 1] - centers[f + 1]) + nz * (centers[g + 2] - centers[f + 2]) > -1e-5) continue;
    found++;
    for (const corner of list) {
      const t = Math.floor(corner / 3), k = corner % 3;
      hard[t] |= 1 << k;
      const h = twiceArea[t] / Math.max(lengths[corner], 1e-6);
      for (let c = 0; c < 3; c++) edge[9 * t + 3 * c + k] = c === k ? h : 0;
    }
  }
  return { edge, hard, found };
}

const vertexPatches = [
  ['#include <common>', 'attribute float parallaxIsland;\nflat varying float vParallaxIsland;', 'after'],
  ['#include <begin_vertex>', 'vParallaxIsland = parallaxIsland;', 'after'],
];
const fragmentPars = /* glsl */`
#ifdef USE_MAP
uniform highp sampler2D uParallaxIslands, uParallaxHeight;
uniform float uParallaxDepth, uParallaxShadow, uParallaxReady;
flat varying float vParallaxIsland;

float pomWeight = 0.0, pomThick = 0.0, pomHitDepth = 0.0;
vec2 pomHitUv = vec2(0.0), pomDx = vec2(0.0), pomDy = vec2(0.0), pomPixelM = vec2(1.0);
vec3 pomGradU = vec3(0.0), pomGradV = vec3(0.0), pomFaceN = vec3(0.0);

float pomId(vec3 rgb) {
  return dot(floor(rgb * 255.0 + 0.5), vec3(1.0, 256.0, 65536.0));
}
bool pomInside(vec2 uv) {
  if (any(lessThan(uv, vec2(0.0))) || any(greaterThan(uv, vec2(1.0)))) return false;
  return abs(pomId(textureLod(uParallaxIslands, uv, 0.0).rgb) - vParallaxIsland) < 0.5;
}
float pomMarginCell(ivec2 i, ivec2 size) {
  if (any(lessThan(i, ivec2(0))) || any(greaterThanEqual(i, size))) return 0.0;
  vec4 cell = texelFetch(uParallaxIslands, i, 0);
  return abs(pomId(cell.rgb) - vParallaxIsland) < 0.5 ? cell.a * 15.0 : 0.0;
}
float pomMargin(vec2 uv, ivec2 size) {
  vec2 c = uv * vec2(size) - 0.5, f = fract(c);
  ivec2 i = ivec2(floor(c));
  return mix(mix(pomMarginCell(i, size), pomMarginCell(i + ivec2(1, 0), size), f.x),
             mix(pomMarginCell(i + ivec2(0, 1), size), pomMarginCell(i + ivec2(1), size), f.x), f.y);
}
float pomHeight(vec2 uv, vec2 dx, vec2 dy) {
  vec2 size = vec2(textureSize(uParallaxHeight, 0));
  float fp = max(length(dx * size), length(dy * size));
  float plain = textureGrad(uParallaxHeight, uv, dx, dy).r;
  if (fp >= 0.8) return plain;
  vec2 p = uv * size - 0.5, i = floor(p), f = fract(p);
  vec2 f2 = f * f, f3 = f * f2;
  vec2 w0 = (1.0 - 3.0 * f + 3.0 * f2 - f3) / 6.0;
  vec2 w1 = (3.0 * f3 - 6.0 * f2 + 4.0) / 6.0;
  vec2 w3 = f3 / 6.0, w2 = 1.0 - w0 - w1 - w3;
  vec2 s0 = w0 + w1, s1 = w2 + w3;
  vec2 t0 = (i - 0.5 + w1 / s0) / size, t1 = (i + 1.5 + w3 / s1) / size;
  float row0 = textureLod(uParallaxHeight, t0, 0.0).r * s0.x
             + textureLod(uParallaxHeight, vec2(t1.x, t0.y), 0.0).r * s1.x;
  float row1 = textureLod(uParallaxHeight, vec2(t0.x, t1.y), 0.0).r * s0.x
             + textureLod(uParallaxHeight, t1, 0.0).r * s1.x;
  return mix(row0 * s0.y + row1 * s1.y, plain, smoothstep(0.35, 0.8, fp));
}
float pomDepth(vec2 uv) {
  return 1.0 - clamp(pomHeight(uv, pomDx, pomDy), 0.0, 1.0);
}
vec2 pomLeaveIsland() {
  pomWeight = 0.0;
  pomThick = 0.0;
  return vec2(0.0);
}
vec2 pomShift(vec2 uv, vec3 at) {
  vec3 px = dFdx(at), py = dFdy(at);
  vec2 dx = dFdx(uv), dy = dFdy(uv);
  vec3 cr = cross(px, py);
  float area = length(cr);
  if (area < 1e-12 || uParallaxDepth <= 0.0 || uParallaxReady < 0.5) return vec2(0.0);
  vec3 n = cr / area, view = normalize(-at);
  float facing = abs(dot(n, view));
  float fade = (1.0 - smoothstep(8.0, 22.0, length(at))) * smoothstep(0.08, 0.24, facing);
  float amount = uParallaxDepth * fade;
  if (amount < 1e-5 || !pomInside(uv)) return vec2(0.0);

  vec3 r1 = cross(py, n), r2 = cross(n, px);
  pomGradU = (dx.x * r1 + dy.x * r2) / area;
  pomGradV = (dx.y * r1 + dy.y * r2) / area;
  vec2 travel = -vec2(dot(pomGradU, view), dot(pomGradV, view)) * amount / max(facing, 0.1);
  float lim = min(1.0, (12.0 / 4096.0) / max(length(travel), 1e-8));
  travel *= lim;
  amount *= lim;
  ivec2 maskSize = textureSize(uParallaxIslands, 0);
  float seam = smoothstep(0.0, 2.0 + length(travel * vec2(maskSize)), max(0.0, pomMargin(uv, maskSize) - 1.0));
  travel *= seam;
  amount *= seam;
  if (amount < 1e-5) return vec2(0.0);

  pomWeight = fade * seam;
  pomThick = amount;
  pomDx = dx;
  pomDy = dy;
  pomFaceN = n;
  pomPixelM = max(vec2(length(px), length(py)), vec2(1e-6));
  pomHitUv = uv;
  float first = pomDepth(uv);
  float texels = length(travel * vec2(textureSize(uParallaxHeight, 0)));
  if (texels < 0.02 || first < 1e-4) {
    pomHitDepth = first;
    return vec2(0.0);
  }
  float stepSize = 1.0 / ceil(clamp(12.0 + 2.0 * texels, 12.0, 40.0));
  float lo = 0.0, hi = 0.0;
  for (int i = 0; i < 40; i++) {
    hi = min(1.0, float(i + 1) * stepSize);
    vec2 s = uv + travel * hi;
    if (!pomInside(s)) return pomLeaveIsland();
    if (hi >= pomDepth(s)) break;
    lo = hi;
  }
  for (int i = 0; i < 5; i++) {
    float mid = (lo + hi) * 0.5;
    vec2 s = uv + travel * mid;
    if (!pomInside(s)) return pomLeaveIsland();
    if (mid < pomDepth(s)) lo = mid;
    else hi = mid;
  }
  float a = pomDepth(uv + travel * lo) - lo, b = pomDepth(uv + travel * hi) - hi;
  pomHitDepth = mix(lo, hi, clamp(a / max(a - b, 1e-6), 0.0, 1.0));
  pomHitUv = uv + travel * pomHitDepth;
  return travel * pomHitDepth;
}
vec2 pomSlope() {
  if (pomThick <= 0.0) return vec2(0.0);
  vec2 texel = 1.0 / vec2(textureSize(uParallaxHeight, 0));
  vec2 u = vec2(texel.x, 0.0), v = vec2(0.0, texel.y);
  float du = pomDepth(pomHitUv + u) - pomDepth(pomHitUv - u);
  float dv = pomDepth(pomHitUv + v) - pomDepth(pomHitUv - v);
  vec2 g = -pomThick * vec2(du, dv) / (2.0 * texel);
  return clamp(vec2(dot(g, pomDx), dot(g, pomDy)) / pomPixelM, -0.65, 0.65);
}
float pomShadow(vec3 L) {
  if (pomThick <= 0.0 || pomHitDepth < 0.01 || uParallaxShadow <= 0.0) return 1.0;
  float above = dot(pomFaceN, L);
  if (above <= 0.04) return 1.0;
  vec2 travel = vec2(dot(pomGradU, L), dot(pomGradV, L)) * pomThick * pomHitDepth / above;
  float occ = 0.0;
  for (int i = 1; i <= 12; i++) {
    float t = float(i) / 12.0;
    vec2 s = pomHitUv + travel * t;
    if (!pomInside(s)) break;
    occ = max(occ, smoothstep(0.015, 0.055 + 0.08 * t, pomHitDepth * (1.0 - t) - pomDepth(s)));
  }
  return 1.0 - occ * uParallaxShadow * pomWeight * smoothstep(0.04, 0.16, above);
}
#endif
` + bumpGlsl('parallaxRelief');

const fragmentMain = /* glsl */`vec2 parallaxShift = vec2( 0.0 );
#ifdef USE_MAP
  parallaxShift = pomShift(vMapUv, -vViewPosition);
#endif`;
const relief = /* glsl */`
#ifdef USE_MAP
  vec3 n2 = parallaxRelief( - vViewPosition, normal, pomSlope() * pomPixelM * pomWeight, faceDirection );
  if (pomThick > 0.0) normal = n2;
#endif`;
const shadowDirect = /* glsl */`#ifdef USE_MAP
  directLight.color *= pomShadow( directLight.direction );
#endif`;

const mapReads = [
  ['map_fragment', 'texture2D( map, vMapUv )'],
  ['alphamap_fragment', 'texture2D( alphaMap, vAlphaMapUv )'],
  ['roughnessmap_fragment', 'texture2D( roughnessMap, vRoughnessMapUv )'],
  ['metalnessmap_fragment', 'texture2D( metalnessMap, vMetalnessMapUv )'],
  ['normal_fragment_maps', 'normal = texture2D( normalMap, vNormalMapUv )', 'vec3 mapN = texture2D( normalMap, vNormalMapUv )'],
  ['emissivemap_fragment', 'texture2D( emissiveMap, vEmissiveMapUv )'],
  ['aomap_fragment', 'texture2D( aoMap, vAoMapUv )'],
];

function patchText(src, anchor, text, mode) {
  return inject(src, anchor, text, mode, 'pom.js');
}

function fragmentPatches(chunks) {
  const patches = [
    ['#include <clipping_planes_pars_fragment>', fragmentPars, 'after'],
    ['#include <clipping_planes_fragment>', fragmentMain, 'after'],
  ];
  for (const [name, ...reads] of mapReads) {
    let chunk = chunks[name] ?? '';
    for (const read of reads) chunk = patchText(chunk, read, read.replace(' )', ' + parallaxShift )'), 'replace');
    if (name === 'normal_fragment_maps') chunk += relief;
    patches.push(['#include <' + name + '>', chunk, 'replace']);
  }
  const lights = patchText(chunks.lights_fragment_begin ?? '', 'getDirectionalLightInfo( directionalLight, directLight );', shadowDirect, 'after');
  patches.push(['#include <lights_fragment_begin>', lights, 'replace']);
  return patches;
}

function transformed(tex) {
  return tex.offset.x !== 0 || tex.offset.y !== 0 || tex.repeat.x !== 1 || tex.repeat.y !== 1 || tex.rotation !== 0 || tex.matrixAutoUpdate === false;
}

export function attachPom(ctx, material, { islands, depth = 0.025, shadow = 0.8 } = {}) {
  if (!ctx?.THREE?.ShaderLib) throw new TypeError('attachPom 需要调用方传入 { THREE }');
  if (material?.isMeshStandardMaterial !== true) throw new TypeError('视差贴图只支持 MeshStandardMaterial / MeshPhysicalMaterial（收到 ' + material?.type + '）');
  if (material.userData.pom) throw new Error('这个材质已经挂过视差贴图');
  if (!material.map) throw new RangeError('视差贴图需要材质带 map');
  for (const name of ['map', 'alphaMap', 'roughnessMap', 'metalnessMap', 'normalMap', 'emissiveMap', 'aoMap']) {
    const tex = material[name];
    if (tex && (tex.channel !== material.map.channel || transformed(tex))) {
      throw new RangeError(name + ' 的贴图坐标和视差不一致：要与 map 同一通道，且不带 offset / repeat / rotation');
    }
  }
  const { THREE } = ctx;
  if (islands?.isTexture !== true) throw new TypeError('需要贴图片掩码纹理 islands');
  if (islands.minFilter !== THREE.NearestFilter || islands.magFilter !== THREE.NearestFilter || islands.generateMipmaps || islands.flipY) {
    throw new RangeError('贴图片掩码纹理要用最近邻过滤、不生成多级、flipY 为 false');
  }
  if (!Number.isFinite(depth) || depth < 0) throw new RangeError('无效的视差深度');
  if (!Number.isFinite(shadow) || shadow < 0 || shadow > 1) throw new RangeError('无效的自阴影强度');

  const patches = fragmentPatches(THREE.ShaderChunk);
  function patchShader(shader) {
    for (const [anchor, text, mode] of vertexPatches) shader.vertexShader = patchText(shader.vertexShader, anchor, text, mode);
    for (const [anchor, text, mode] of patches) shader.fragmentShader = patchText(shader.fragmentShader, anchor, text, mode);
  }
  const template = THREE.ShaderLib[material.isMeshPhysicalMaterial ? 'physical' : 'standard'];
  patchShader({ vertexShader: template.vertexShader, fragmentShader: template.fragmentShader });
  const prevKey = material.customProgramCacheKey(), prev = material.onBeforeCompile;
  const key = programKey('pom', [...vertexPatches.flat(), ...patches.flat()]);
  material.userData.pom = {
    uParallaxIslands: { value: islands }, uParallaxHeight: { value: null }, uParallaxReady: { value: 0 },
    uParallaxDepth: { value: depth }, uParallaxShadow: { value: shadow },
  };
  material.onBeforeCompile = function (shader, renderer) {
    prev.call(this, shader, renderer);
    Object.assign(shader.uniforms, material.userData.pom);
    patchShader(shader);
  };
  material.customProgramCacheKey = () => prevKey + '|' + key;
  material.needsUpdate = true;
}

function validatePomHeight(material, texture) {
  if (texture?.isTexture !== true) throw new TypeError('高度图要是纹理或 null');
  if (texture.colorSpace !== '') throw new RangeError('高度图必须是线性数据（colorSpace 为 NoColorSpace）');
  if (texture.flipY !== material.map.flipY || transformed(texture)) throw new RangeError('高度图的方向或变换要和 map 一致（flipY 相同，不带 offset / repeat / rotation）');
}

export function setPomHeight(material, texture) {
  const uniforms = material?.userData?.pom;
  if (!uniforms) throw new Error('先 attachPom 再设高度图');
  if (texture !== null) validatePomHeight(material, texture);
  uniforms.uParallaxHeight.value = texture;
  uniforms.uParallaxReady.value = texture === null ? 0 : 1;
}

export function createMaterialPageLod({ pages, load, upload, nextFrame, budget = 4 } = {}) {
  if (!Array.isArray(pages) || !pages.length) throw new RangeError('需要至少一页');
  if ([load, upload, nextFrame].some(fn => typeof fn !== 'function')) throw new TypeError('需要 load、upload、nextFrame 三个函数');
  if (!Number.isInteger(budget) || budget < 0) throw new RangeError('无效的高清页预算');
  const noPom = p => '第 ' + p + ' 页给了高度图，但材质没有挂视差贴图';
  for (const [p, page] of pages.entries()) {
    if (!page?.material || !page.low?.map) throw new TypeError('第 ' + p + ' 页缺 material 或 low.map');
    if (page.low.heightMap != null && !page.material.userData?.pom) throw new TypeError(noPom(p));
  }
  // 高度应与即将装上的 low.map 同向；先检查完所有页，避免构造失败时只装了一部分。
  for (const { low } of pages) if (low.heightMap != null) validatePomHeight(low, low.heightMap);

  const count = pages.length, need = new Float64Array(count);
  const high = Array(count).fill(null), errors = Array(count).fill(null);
  let since = 0, loading = false, disposed = false;
  const textures = maps => [maps.map, maps.normalMap, maps.heightMap].filter(Boolean);
  const uses = new Map();
  // 同一纹理可兼作两张图，多个纹理也可能共用位图；最后一个高清引用撤下时才释放，低清引用常驻。
  function* resources(list) {
    for (const texture of list) {
      const image = texture.image;
      yield [texture, 'dispose'];
      if (image?.close) yield [image, 'close'];
    }
  }
  function retain(list) {
    for (const [resource] of resources(list)) uses.set(resource, (uses.get(resource) ?? 0) + 1);
  }
  function release(list) {
    let failure;
    for (const [resource, method] of resources(list)) {
      const left = uses.get(resource) - 1;
      if (left) uses.set(resource, left);
      else {
        uses.delete(resource);
        try { resource[method](); } catch (e) { failure ??= e; }
      }
    }
    return failure;
  }

  function bind({ material, low }, maps) {
    material.map = maps.map;
    if (maps.normalMap) material.normalMap = maps.normalMap;
    if (material.userData?.pom) setPomHeight(material, maps.heightMap ?? low.heightMap ?? null);
  }
  for (const page of pages) {
    retain(textures(page.low));
    bind(page, page.low);
  }
  function demote(p) {
    const old = high[p];
    bind(pages[p], pages[p].low);
    high[p] = null;
    return release(textures(old));
  }
  const matches = (a, b) => a.colorSpace === b.colorSpace && a.flipY === b.flipY && a.channel === b.channel;
  async function promote(p, evict) {
    loading = true;
    let staged = [];
    const page = pages[p], { material, low } = page;
    const stopped = () => { if (disposed) throw new Error('已释放'); };
    try {
      const { map, normalMap = null, heightMap = null } = await load(p) ?? {};
      const maps = { map, normalMap, heightMap };
      staged = textures(maps);
      retain(staged);
      const prefix = '第 ' + p + ' 页';
      if (!map) throw new Error(prefix + '的高清贴图缺 map');
      if (normalMap && !low.normalMap) throw new Error(prefix + '低清没有法线贴图，高清也不能带');
      if (!matches(map, low.map)) throw new Error(prefix + '高清 map 的色彩空间、flipY 或通道和低清不同');
      if (normalMap && !matches(normalMap, low.normalMap)) throw new Error(prefix + '高清法线贴图的色彩空间、flipY 或通道和低清不同');
      if (heightMap != null) {
        if (!material.userData?.pom) throw new Error(noPom(p));
        validatePomHeight(material, heightMap);
      }
      stopped();
      // 新页已登记引用并校验通过才淘汰旧页：共用的位图计数不会归零，新页载入失败时旧页仍是高清。
      if (evict >= 0) {
        const failure = demote(evict);
        if (failure) throw failure;
      }
      for (let i = 0; i < staged.length; i++) {
        if (i > 0) await nextFrame();
        stopped();
        await upload(staged[i]);
      }
      stopped();
      // 上传回调可能改过纹理属性。只有开始切换后才需要回滚，校验或载入失败时不写材质。
      try { bind(page, maps); } catch (e) { bind(page, low); throw e; }
      high[p] = maps;
      errors[p] = null;
    } catch (e) {
      need[p] = 0;
      errors[p] = e?.message ?? String(e);
      release(staged);
    } finally {
      loading = false;
    }
  }

  function update(dt, { hits = [], pixelsPerMetre } = {}) {
    if (!Number.isFinite(dt) || dt < 0) throw new RangeError('无效的时间步长');
    since += dt;
    if (since < 0.5) return null;
    since = 0;
    if (!Number.isFinite(pixelsPerMetre) || pixelsPerMetre <= 0) throw new RangeError('无效的每米像素数');
    if (!Array.isArray(hits)) throw new RangeError('命中的页号无效');
    for (const hit of hits) if (!Number.isInteger(hit?.page) || hit.page < 0 || hit.page >= count) throw new RangeError('命中的页号无效');
    for (const hit of hits) if (!Number.isFinite(hit.distance) || hit.distance < 0) throw new RangeError('命中的距离无效');
    for (let p = 0; p < count; p++) need[p] *= 0.8;
    for (const { page, distance } of hits) need[page] = Math.max(need[page], pixelsPerMetre / Math.max(distance, 0.5));
    if (loading || disposed || budget === 0) return null;

    let best = -1, least = -1, occupied = 0;
    for (let p = 0; p < count; p++) {
      if (high[p]) {
        occupied++;
        if (least < 0 || need[p] < need[least]) least = p;
      } else if (need[p] > 12 && (best < 0 || need[p] > need[best])) best = p;
    }
    if (best < 0 || (occupied >= budget && need[least] * 1.5 > need[best])) return null;
    return promote(best, occupied >= budget ? least : -1);
  }
  function status() {
    return { state: high.map(maps => maps ? 'high' : 'low'), need: need.slice(), loading, errors: errors.slice() };
  }
  function dispose() {
    disposed = true;
    let failure;
    for (let p = 0; p < count; p++) if (high[p]) {
      const error = demote(p);
      failure ??= error;
    }
    if (failure) throw failure;
  }
  return { update, status, dispose };
}
