// 北冥引擎 · 多视角图集投射。图集按 v 递增存行，画面几何和图像从上往下存行。
//   viewCamera(view) → 视角的眼点、正交基、裁剪参数与列主序视图投影矩阵。
//   buildAtlasGuide(mesh, {pages, size}?) → 含世界位置、面法线、部件号和深度容差的引导页、分格及逐面页号。
//   readScreenGeometry(att0, att1, width, height) → 把浮点附件翻行，返回画面几何与遮挡、轮廓连续性。
//   projectView(guidePage, screen, image, view) → 将可见纹素的颜色、可信度、轮廓连续性写入 rgba、trust、interior，并返回 observed 计数。
//   readMrtAttachment(renderer, rt, idx, w, h, out) → 将指定浮点附件左下角矩形读入 out，返回 out。
//   createAtlasProjector({THREE, renderer}, mesh) → 创建可复用的 renderScreen(view, width, height) 与资源释放方法 dispose()。
import { occlusionContinuity, rimContinuity } from './consolidate.js';
import { meshBounds } from '../form/bvh.js';

const limits = Object.freeze({
  minCos: 0.08, normalLock: 0.35, ndcLimit: 0.999, frameBand: 0.08,
  alphaMin: 0.5, alphaBand: 0.375, edgeFloor: 0.05, slopeCap: 4,
  minRadius: 0.1, objectRadius: 4, objAbsGain: 0.002, objAbsMin: 0.001,
  objAbsMax: 0.015, objRel: 0.002, sceneAbs: 0.02, sceneRel: 0.01,
  uvEps: 1e-6, degenerateUv: 1e-12, degenerateWorld: 1e-12, ringReach: 1,
  unitTol: 1e-6, maxSize: 4096, maxLabel: 16777216,
});
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
const positiveInt = n => Number.isInteger(n) && n > 0;
const floatBuffer = (a, n) => a instanceof Float32Array && a.length === n;
const screenHeight = (w, aspect) => Math.max(1, Math.round(w / aspect));

export function viewCamera(view) {
  for (const key of ['position', 'dir']) {
    const v = view?.[key];
    if (!(Array.isArray(v) || ArrayBuffer.isView(v)) || v.length !== 3
      || !Number.isFinite(v[0]) || !Number.isFinite(v[1]) || !Number.isFinite(v[2])) {
      throw new RangeError('view.' + key + ' 必须是长度为 3 的数值数组');
    }
  }
  const eye = [...view.position], dir = [...view.dir];
  if (Math.abs(Math.sqrt(dot(dir, dir)) - 1) >= limits.unitTol) throw new RangeError('view.dir 必须是单位向量');
  for (const key of ['tanHalf', 'aspect', 'near']) {
    if (!Number.isFinite(view[key]) || view[key] <= 0) throw new RangeError('view.' + key + ' 必须是大于零的有限数');
  }
  const { tanHalf, aspect, near, far } = view;
  if (!Number.isFinite(far) || far <= near) throw new RangeError('view.far 必须是大于 near 的有限数');
  const [dx, dy, dz] = dir, h = Math.sqrt(dx * dx + dz * dz);
  const right = h < 1e-9 ? [1, 0, 0] : [-dz / h, 0, dx / h];
  const [rx, , rz] = right, up = [-rz * dy, rz * dx - rx * dz, rx * dy];
  const f = 1 / tanHalf, p0 = f / aspect, p2 = (far + near) / (near - far), p3 = 2 * far * near / (near - far);
  const viewProj = new Float64Array(16);
  for (let c = 0; c < 3; c++) {
    viewProj[4 * c] = p0 * right[c];
    viewProj[4 * c + 1] = f * up[c];
    viewProj[4 * c + 2] = p2 * -dir[c];
    viewProj[4 * c + 3] = dir[c];
  }
  const t2 = dot(dir, eye);
  viewProj.set([p0 * -dot(right, eye), f * -dot(up, eye), p2 * t2 + p3, -t2], 12);
  return { eye, right, up, dir, tanHalf, aspect, near, far, viewProj };
}

// 两条路径从双精度顶点取同一条面法线；返回叉积长度供面积换算。
function faceNormal(verts, a, b, c, normal) {
  const ex = verts[b] - verts[a], ey = verts[b + 1] - verts[a + 1], ez = verts[b + 2] - verts[a + 2];
  const fx = verts[c] - verts[a], fy = verts[c + 1] - verts[a + 1], fz = verts[c + 2] - verts[a + 2];
  const x = ey * fz - ez * fy, y = ez * fx - ex * fz, z = ex * fy - ey * fx;
  const length = Math.sqrt(x * x + y * y + z * z);
  if (length <= limits.degenerateWorld) normal.fill(0);
  else { normal[0] = x / length; normal[1] = y / length; normal[2] = z / length; }
  return length;
}

function guidePage(size, radius) {
  const object = radius < limits.objectRadius, n = size * size;
  return {
    width: size, height: size, pos: new Float32Array(3 * n), nrm: new Float32Array(3 * n),
    label: new Uint32Array(n), texelSize: new Float32Array(n), cover: new Uint8Array(n),
    depthAbs: object ? clamp(limits.objAbsGain * radius, limits.objAbsMin, limits.objAbsMax) : limits.sceneAbs,
    depthRel: object ? limits.objRel : limits.sceneRel,
  };
}

function pageCoord(uv, grid, tile, size) {
  const local = uv * grid - tile;
  if (local < -limits.uvEps || local > 1 + limits.uvEps) throw new RangeError('三角形的贴图坐标跨页或超出单位方格');
  return local * size;
}

function storeTexel(page, i, cover, tri, u, v) {
  const { verts, a, b, c, normal } = tri, w = 1 - u - v;
  for (let k = 0; k < 3; k++) {
    page.pos[3 * i + k] = w * verts[a + k] + u * verts[b + k] + v * verts[c + k];
    page.nrm[3 * i + k] = normal[k];
  }
  page.label[i] = tri.label;
  page.texelSize[i] = tri.size;
  page.cover[i] = cover;
}

// 内部已全部着色，外部最近点只会落在边或顶点。沿三条闭线段正交投影，保留最短者。
function edgeWeights(x, y, ax, ay, bx, by, edge, best) {
  const dx = bx - ax, dy = by - ay;
  const t = clamp(((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy), 0, 1);
  const ex = x - (ax + t * dx), ey = y - (ay + t * dy), d2 = ex * ex + ey * ey;
  if (d2 < best.d2) {
    best.d2 = d2;
    best.u = edge === 0 ? t : edge === 1 ? 1 - t : 0;
    best.v = edge === 0 ? 0 : edge === 1 ? t : 1 - t;
  }
}

function rasterTriangle(page, tri, x0, y0, x1, y1, x2, y2, det, nearest) {
  const ring = nearest ? 1 : 0, last = page.width - 1;
  const left = Math.max(0, Math.floor(Math.min(x0, x1, x2)) - ring);
  const right = Math.min(last, Math.ceil(Math.max(x0, x1, x2)) + ring);
  const bottom = Math.max(0, Math.floor(Math.min(y0, y1, y2)) - ring);
  const top = Math.min(last, Math.ceil(Math.max(y0, y1, y2)) + ring);
  const sign = det < 0 ? -1 : 1, area = Math.abs(det), best = { d2: 0, u: 0, v: 0 };
  for (let j = bottom; j <= top; j++) {
    for (let i = left; i <= right; i++) {
      const p = j * page.width + i, x = i + 0.5, y = j + 0.5;
      if (page.cover[p] === 1) continue;
      if (nearest) {
        best.d2 = Math.min(limits.ringReach, nearest[p]);
        const cutoff = best.d2;
        edgeWeights(x, y, x0, y0, x1, y1, 0, best);
        edgeWeights(x, y, x1, y1, x2, y2, 1, best);
        edgeWeights(x, y, x2, y2, x0, y0, 2, best);
        if (best.d2 < cutoff) {
          storeTexel(page, p, 2, tri, best.u, best.v);
          nearest[p] = best.d2;
        }
      } else {
        const a = sign * ((x - x0) * (y2 - y0) - (x2 - x0) * (y - y0));
        const b = sign * ((x1 - x0) * (y - y0) - (x - x0) * (y1 - y0));
        if (a >= 0 && b >= 0 && a + b <= area) storeTexel(page, p, 1, tri, a / area, b / area);
      }
    }
  }
}

export function buildAtlasGuide(mesh, { pages = 1, size = 1024 } = {}) {
  if (!mesh?.uvs) throw new RangeError('需要贴图坐标');
  if (pages !== 1 && pages !== 4 && pages !== 16) throw new RangeError('页数只能是 1、4 或 16');
  if (!positiveInt(size) || size > limits.maxSize) throw new RangeError('贴图边长必须是 1 到 4096 的整数');
  const { verts, tris, uvs, triPart } = mesh, grid = Math.round(Math.sqrt(pages));
  const radius = Math.max(limits.minRadius, meshBounds(mesh).diag / 2);
  const layers = Array.from({ length: pages }, () => guidePage(size, radius));
  const triPage = new Uint8Array(tris.length / 3);
  const tri = { verts, normal: [0, 0, 0], a: 0, b: 0, c: 0, size: 0, label: 0 };
  for (let pass = 0; pass < 2; pass++) {
    const nearest = pass ? layers.map(() => new Float64Array(size * size).fill(Infinity)) : null;
    for (let t = 0; t < triPage.length; t++) {
      const a = tris[3 * t], b = tris[3 * t + 1], c = tris[3 * t + 2];
      const ua = uvs[2 * a], ub = uvs[2 * b], uc = uvs[2 * c];
      const va = uvs[2 * a + 1], vb = uvs[2 * b + 1], vc = uvs[2 * c + 1];
      const col = clamp(Math.floor((ua + ub + uc) / 3 * grid), 0, grid - 1);
      const row = clamp(Math.floor((va + vb + vc) / 3 * grid), 0, grid - 1);
      const page = row * grid + col;
      triPage[t] = page;
      const x0 = pageCoord(ua, grid, col, size), y0 = pageCoord(va, grid, row, size);
      const x1 = pageCoord(ub, grid, col, size), y1 = pageCoord(vb, grid, row, size);
      const x2 = pageCoord(uc, grid, col, size), y2 = pageCoord(vc, grid, row, size);
      const det = (x1 - x0) * (y2 - y0) - (x2 - x0) * (y1 - y0);
      tri.a = 3 * a; tri.b = 3 * b; tri.c = 3 * c;
      const length = faceNormal(verts, tri.a, tri.b, tri.c, tri.normal);
      if (length <= limits.degenerateWorld || Math.abs(det) < limits.degenerateUv) continue;
      tri.size = Math.sqrt(length / Math.abs(det));
      tri.label = (triPart?.[t] ?? 0) + 1;
      rasterTriangle(layers[page], tri, x0, y0, x1, y1, x2, y2, det, nearest?.[page]);
    }
  }
  return { pages: layers, grid, size, triPage };
}

export function readScreenGeometry(att0, att1, width, height) {
  if (!positiveInt(width) || !positiveInt(height)) throw new RangeError('宽高必须是正整数');
  const n = width * height;
  if (!floatBuffer(att0, 4 * n) || !floatBuffer(att1, 4 * n)) throw new RangeError('读回数组的类型或长度与宽高不符');
  const pos = new Float32Array(3 * n), dist = new Float32Array(n);
  const nrm = new Float32Array(3 * n), label = new Uint32Array(n);
  for (let gy = 0; gy < height; gy++) {
    for (let x = 0; x < width; x++) {
      const src = 4 * (gy * width + x), dst = (height - 1 - gy) * width + x;
      const id = att1[src + 3];
      if (!Number.isInteger(id) || id < 0 || id >= limits.maxLabel) throw new RangeError('读回的部件号不是 0 到 2^24 之间的整数');
      for (let k = 0; k < 3; k++) {
        pos[3 * dst + k] = att0[src + k];
        nrm[3 * dst + k] = att1[src + k];
      }
      dist[dst] = att0[src + 3];
      label[dst] = id;
    }
  }
  const geometry = { width, height, pos, dist, nrm, label };
  return { ...geometry, occlusion: occlusionContinuity(geometry), rim: rimContinuity(geometry) };
}

function normalDot(normals, pixel, x, y, z) {
  return x * normals[3 * pixel] + y * normals[3 * pixel + 1] + z * normals[3 * pixel + 2];
}

export function projectView(guidePage, screen, image, view) {
  const { eye, dir, right, up, near, far, tanHalf, aspect } = viewCamera(view);
  const { width, height, dist, label, nrm, occlusion, rim } = screen;
  if (image?.width !== width || image.height !== height) throw new RangeError('画面与几何读回的宽高不一致');
  if (height !== screenHeight(width, aspect)) throw new RangeError('画面高度必须等于 max(1, round(宽 / aspect))');
  if (!floatBuffer(image.rgba, 4 * width * height)) throw new RangeError('画面的 rgba 必须是长度为 4·宽·高 的 Float32Array');
  const { pos, texelSize, depthAbs, depthRel } = guidePage, n = guidePage.label.length;
  const rgba = new Float32Array(4 * n), trust = new Float32Array(n), interior = new Float32Array(n);
  const pixels = image.rgba;
  let observed = 0;
  for (let p = 0; p < n; p++) {
    const id = guidePage.label[p];
    if (!id) continue;
    const cx = pos[3 * p] - eye[0], cy = pos[3 * p + 1] - eye[1], cz = pos[3 * p + 2] - eye[2];
    const zc = cx * dir[0] + cy * dir[1] + cz * dir[2];
    if (zc <= near || zc >= far) continue;
    const ndcX = (cx * right[0] + cy * right[1] + cz * right[2]) / (zc * tanHalf * aspect);
    const ndcY = (cx * up[0] + cy * up[1] + cz * up[2]) / (zc * tanHalf);
    const m = Math.max(Math.abs(ndcX), Math.abs(ndcY));
    if (m >= limits.ndcLimit) continue;
    const d = Math.sqrt(cx * cx + cy * cy + cz * cz);
    const nx = guidePage.nrm[3 * p], ny = guidePage.nrm[3 * p + 1], nz = guidePage.nrm[3 * p + 2];
    const cos = -(cx * nx + cy * ny + cz * nz) / d;
    if (!(cos >= limits.minCos)) continue;
    const px = (0.5 * ndcX + 0.5) * width, py = (0.5 - 0.5 * ndcY) * height;
    const i = Math.min(height - 1, Math.floor(py)) * width + Math.min(width - 1, Math.floor(px));
    if (!(dist[i] > 0) || label[i] !== id || !(normalDot(nrm, i, nx, ny, nz) >= limits.normalLock)) continue;
    const pw = 2 * tanHalf * zc / height, slope = Math.sqrt(Math.max(0, 1 - cos * cos)) / cos;
    const tol = depthAbs + depthRel * d + pw * Math.min(slope, limits.slopeCap);
    if (d > dist[i] + tol) continue;
    const fx = clamp(px - 0.5, 0, width - 1), fy = clamp(py - 0.5, 0, height - 1);
    const x0 = Math.floor(fx), y0 = Math.floor(fy), tx = fx - x0, ty = fy - y0;
    const x1 = Math.min(width - 1, x0 + 1), y1 = Math.min(height - 1, y0 + 1);
    let wSum = 0, alpha = 0, red = 0, green = 0, blue = 0;
    for (let y = 0; y < 2; y++) {
      const row = (y ? y1 : y0) * width;
      for (let x = 0; x < 2; x++) {
        const j = row + (x ? x1 : x0);
        if (label[j] !== id || !(Math.abs(dist[j] - d) <= tol) || !(normalDot(nrm, j, nx, ny, nz) >= limits.normalLock)) continue;
        const w = (x ? tx : 1 - tx) * (y ? ty : 1 - ty), wa = w * pixels[4 * j + 3];
        wSum += w; alpha += wa;
        red += wa * pixels[4 * j]; green += wa * pixels[4 * j + 1]; blue += wa * pixels[4 * j + 2];
      }
    }
    if (wSum <= 0) continue;
    const opacity = alpha / wSum;
    if (!(opacity >= limits.alphaMin)) continue;
    const edge = Math.max(limits.edgeFloor, Math.min((opacity - limits.alphaMin) / limits.alphaBand,
      (limits.ndcLimit - m) / limits.frameBand, 1));
    trust[p] = cos * Math.min(1, texelSize[p] / pw) * occlusion[i] * edge;
    if (trust[p] === 0) continue;
    interior[p] = rim[i];
    rgba[4 * p] = red / alpha; rgba[4 * p + 1] = green / alpha;
    rgba[4 * p + 2] = blue / alpha; rgba[4 * p + 3] = 1;
    observed++;
  }
  return { rgba, trust, interior, observed };
}

export function readMrtAttachment(renderer, rt, idx, w, h, out) {
  if (!rt?.isWebGLRenderTarget || rt.isWebGLCubeRenderTarget || rt.isWebGLArrayRenderTarget || rt.isWebGL3DRenderTarget) {
    throw new RangeError('只能读回普通的二维渲染目标');
  }
  if (rt.samples !== 0) throw new RangeError('多重采样的渲染目标不能直接读回');
  if (!Number.isInteger(idx) || idx < 0 || idx >= rt.textures.length) throw new RangeError('附件编号超出渲染目标的附件数');
  if (!positiveInt(w) || !positiveInt(h) || w > rt.width || h > rt.height) throw new RangeError('读回范围必须在渲染目标之内');
  if (!floatBuffer(out, 4 * w * h)) throw new RangeError('out 必须是长度为 4·w·h 的 Float32Array');
  const fb = renderer.properties.get(rt).__webglFramebuffer;
  if (!fb) throw new RangeError('渲染目标还没有建好：先往里渲染一次再读回');
  const gl = renderer.getContext(), at = gl.COLOR_ATTACHMENT0 + idx;
  const prevFb = gl.getParameter(gl.READ_FRAMEBUFFER_BINDING);
  gl.bindFramebuffer(gl.READ_FRAMEBUFFER, fb);
  const prevBuf = gl.getParameter(gl.READ_BUFFER);
  try {
    if (gl.checkFramebufferStatus(gl.READ_FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) throw new Error('渲染目标的帧缓冲不完整');
    if (gl.getFramebufferAttachmentParameter(gl.READ_FRAMEBUFFER, at, gl.FRAMEBUFFER_ATTACHMENT_COMPONENT_TYPE) !== gl.FLOAT) {
      throw new Error('只读浮点附件（FloatType 或 HalfFloatType）');
    }
    gl.readBuffer(at);
    gl.readPixels(0, 0, w, h, gl.RGBA, gl.FLOAT, out);
    return out;
  } finally {
    gl.readBuffer(prevBuf);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, prevFb);
  }
}

function screenGeometry(THREE, { verts, tris, triPart }) {
  const position = new Float32Array(3 * tris.length), normal = new Float32Array(position.length);
  const label = new Float32Array(tris.length), face = [0, 0, 0];
  for (let i = 0; i < tris.length; i += 3) {
    faceNormal(verts, 3 * tris[i], 3 * tris[i + 1], 3 * tris[i + 2], face);
    const id = (triPart?.[i / 3] ?? 0) + 1;
    for (let j = i; j < i + 3; j++) {
      for (let k = 0; k < 3; k++) position[3 * j + k] = verts[3 * tris[j] + k];
      normal.set(face, 3 * j);
      label[j] = id;
    }
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(position, 3));
  geometry.setAttribute('normal', new THREE.BufferAttribute(normal, 3));
  geometry.setAttribute('label', new THREE.BufferAttribute(label, 1));
  return geometry;
}

export function createAtlasProjector({ THREE, renderer } = {}, mesh) {
  if (!THREE || !renderer) throw new TypeError('需要调用方传入 THREE 和 renderer');
  if (!renderer.extensions.has('EXT_color_buffer_float')) throw new Error('显卡不支持浮点渲染目标（缺 EXT_color_buffer_float）');
  const geometry = screenGeometry(THREE, mesh);
  const uniforms = { uViewProj: { value: new THREE.Matrix4() }, uEye: { value: new THREE.Vector3() } };
  const material = new THREE.RawShaderMaterial({
    glslVersion: THREE.GLSL3, side: THREE.DoubleSide, depthTest: true, depthWrite: true, uniforms,
    vertexShader: `precision highp float;
in vec3 position; in vec3 normal; in float label;
uniform mat4 uViewProj;
out vec3 vWorld; flat out vec3 vNormal; flat out float vLabel;
void main() { vWorld = position; vNormal = normal; vLabel = label; gl_Position = uViewProj * vec4(position, 1.0); }`,
    fragmentShader: `precision highp float;
uniform vec3 uEye;
in vec3 vWorld; flat in vec3 vNormal; flat in float vLabel;
layout(location = 0) out vec4 outPos;
layout(location = 1) out vec4 outNrm;
void main() { outPos = vec4(vWorld, length(uEye - vWorld)); outNrm = vec4(gl_FrontFacing ? vNormal : -vNormal, vLabel); }`,
  });
  const scene = new THREE.Scene(), camera = new THREE.Camera(), surface = new THREE.Mesh(geometry, material);
  surface.frustumCulled = false;
  scene.add(surface);
  let target = null;
  function renderScreen(view, width, height) {
    const cam = viewCamera(view), maxSize = renderer.capabilities.maxTextureSize;
    if (!positiveInt(width) || width > maxSize || height !== screenHeight(width, cam.aspect) || height > maxSize) {
      throw new RangeError('画面宽必须是正整数，高必须等于 max(1, round(宽 / aspect))');
    }
    if (!target || target.width !== width || target.height !== height) {
      target?.dispose();
      target = new THREE.WebGLRenderTarget(width, height, {
        count: 2, type: THREE.FloatType, format: THREE.RGBAFormat,
        minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter,
        depthBuffer: true, stencilBuffer: false, generateMipmaps: false, samples: 0,
      });
    }
    uniforms.uViewProj.value.fromArray(cam.viewProj);
    uniforms.uEye.value.set(...cam.eye);
    const prev = renderer.getRenderTarget(), cube = renderer.getActiveCubeFace(), mip = renderer.getActiveMipmapLevel();
    const color = renderer.getClearColor(new THREE.Color()), alpha = renderer.getClearAlpha(), auto = renderer.autoClear;
    const att0 = new Float32Array(4 * width * height), att1 = new Float32Array(att0.length);
    try {
      renderer.setRenderTarget(target);
      renderer.setClearColor(0x000000, 0);
      renderer.autoClear = false;
      renderer.clear(true, true, false);
      renderer.render(scene, camera);
      readMrtAttachment(renderer, target, 0, width, height, att0);
      readMrtAttachment(renderer, target, 1, width, height, att1);
    } finally {
      renderer.setRenderTarget(prev, cube, mip);
      renderer.setClearColor(color, alpha);
      renderer.autoClear = auto;
    }
    return readScreenGeometry(att0, att1, width, height);
  }
  function dispose() {
    target?.dispose(); geometry.dispose(); material.dispose();
  }
  return { renderScreen, dispose };
}
