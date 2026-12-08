// 北冥引擎 · 三维表面批注：吸附模型、按视角筛选、摆放文字框与局部融合。
//   anchorNotes(notes, bvh) → 按输入序号返回含吸附点、面法线和偏移距离的批注。
//   visibleNotes(anchored, screen, view, { painted }?) → 按序号返回可见批注的像素掩码、轮廓和可用性指标。
//   placeLabel(ring, boxW, boxH, width, height) → 按像素尺寸返回文字框左上角、是否在下方与箭头落点。
//   blendNoteRegion(before, after, mask, width, height) → 带渐变边的 RGBA 字节图，投回区域外全透明。
import { closestPoint } from '../form/bvh.js';
import { viewCamera } from '../paint/atlas-project.js';

const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [
  a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0],
];

function checkPoint(p, id, field) {
  if (!(Array.isArray(p) || ArrayBuffer.isView(p)) || p.length !== 3
    || !Number.isFinite(p[0]) || !Number.isFinite(p[1]) || !Number.isFinite(p[2])) {
    throw new RangeError(`批注 ${id} 的 ${field} 必须是三个有限数的数组`);
  }
}

function faceNormal({ verts, tris }, tri, id) {
  const vertex = i => verts.subarray(3 * i, 3 * i + 3);
  const a = vertex(tris[3 * tri]), b = vertex(tris[3 * tri + 1]), c = vertex(tris[3 * tri + 2]);
  const ab = sub(b, a), ac = sub(c, a), bc = sub(c, b);
  const normal = cross(ab, ac), length = Math.hypot(...normal);
  if (length <= 1e-12 * Math.max(dot(ab, ab), dot(ac, ac), dot(bc, bc))) {
    throw new RangeError(`批注 ${id} 落在退化三角形 ${tri} 上`);
  }
  return normal.map(v => v / length);
}

export function anchorNotes(notes, bvh) {
  return notes.map((note, id) => {
    if (typeof note?.text !== 'string' || !note.text.trim()) throw new TypeError(`批注 ${id} 的文字不能为空`);
    checkPoint(note.point, id, 'point');
    const line = note.end !== undefined;
    if (line) checkPoint(note.end, id, 'end');
    const { width = line ? 0.2 : 0.5 } = note;
    if (!Number.isFinite(width) || width <= 0) throw new RangeError(`批注 ${id} 的宽度必须是有限正数`);

    const hit = closestPoint(bvh, note.point);
    if (!hit) throw new RangeError('网格里没有三角形，批注钉不上');
    const normal = faceNormal(bvh.mesh, hit.tri, id);
    const end = line ? closestPoint(bvh, note.end).point : null;
    return { id, text: note.text.trim(), point: hit.point, end, normal, width, tri: hit.tri, offset: hit.dist };
  });
}

function projectedRing(a, b, normal, delta, radius, matrix, width, height) {
  const alongNormal = dot(delta, normal);
  let u = delta.map((v, k) => v - alongNormal * normal[k]);
  const disk = Math.hypot(...u) <= 1e-9;
  if (disk) u = cross(normal, Math.abs(normal[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0]);
  const length = Math.hypot(...u);
  u = u.map(v => v / length);
  const w = cross(normal, u);
  const ring = new Float64Array(64);
  const margin = 0.02 * Math.min(width, height); // 四边各留短边的 2% 给描边。
  let complete = true, inside = true;
  for (let k = 0; k < 32; k++) {
    const firstCap = !disk && k < 16;
    const center = firstCap ? b : a;
    const theta = disk ? 2 * Math.PI * k / 32
      : (firstCap ? -Math.PI / 2 : Math.PI / 2) + Math.PI * (k % 16) / 15;
    const du = radius * Math.cos(theta), dw = radius * Math.sin(theta);
    const [x, y, z] = center.map((v, j) => v + du * u[j] + dw * w[j]);
    const clip = j => matrix[j] * x + matrix[4 + j] * y + matrix[8 + j] * z + matrix[12 + j];
    const clipW = clip(3);
    if (clipW <= 0 || Math.abs(clip(2)) > clipW) complete = false;
    const px = (1 + clip(0) / clipW) * width / 2, py = (1 - clip(1) / clipW) * height / 2;
    ring[2 * k] = px;
    ring[2 * k + 1] = py;
    if (px < margin || px > width - margin || py < margin || py > height - margin) inside = false;
  }
  let twiceArea = 0;
  for (let i = 0, prev = ring.length - 2; i < ring.length; prev = i, i += 2) {
    twiceArea += ring[prev] * ring[i + 1] - ring[i] * ring[prev + 1];
  }
  return { ring, ringArea: Math.abs(twiceArea) / 2, complete, framed: complete && inside };
}

export function visibleNotes(anchored, screen, view, { painted = null } = {}) {
  const { width, height, pos, nrm, label } = screen;
  const pixels = width * height;
  if (painted !== null && (!(painted instanceof Uint8Array) || painted.length !== pixels)) {
    throw new RangeError('已绘掩码必须是与画面等大的字节数组');
  }
  const { eye, viewProj } = viewCamera(view);
  const result = [];
  for (const note of [...anchored].sort((p, q) => p.id - q.id)) {
    const { id, point: a, end, normal } = note, b = end ?? a;
    const delta = sub(b, a), lengthSq = dot(delta, delta);
    const toEye = eye.map((v, k) => v - (a[k] + b[k]) / 2);
    const facing = dot(normal, toEye) / Math.hypot(...toEye);
    if (!(facing > 0)) continue;

    const radius = note.width / 2, radiusSq = radius * radius;
    const [dx, dy, dz] = delta, [nx, ny, nz] = normal;
    const mask = new Uint8Array(pixels);
    let count = 0, unpainted = 0;
    for (let i = 0; i < pixels; i++) {
      if (!label[i]) continue;
      const j = 3 * i;
      // 只把法线相差 45° 以内的像素视作同一面。
      const normalDot = nrm[j] * nx + nrm[j + 1] * ny + nrm[j + 2] * nz;
      if (!(normalDot >= Math.SQRT1_2)) continue;
      let x = pos[j] - a[0], y = pos[j + 1] - a[1], z = pos[j + 2] - a[2];
      if (lengthSq > 0) {
        const t = Math.max(0, Math.min(1, (x * dx + y * dy + z * dz) / lengthSq));
        x -= t * dx;
        y -= t * dy;
        z -= t * dz;
      }
      if (x * x + y * y + z * z <= radiusSq) {
        mask[i] = 1;
        count++;
        if (painted && !painted[i]) unpainted++;
      }
    }
    if (!count) continue;
    const { ring, ringArea, complete, framed } = projectedRing(a, b, normal, delta, radius, viewProj, width, height);
    const visibleShare = complete && ringArea > 0 ? Math.min(1, count / ringArea) : 0;
    // 视线偏离法线最多 60°，至少一半可见，且面积达到短边 4% 的正方形才放得下框和字。
    const usable = framed && facing >= 0.5 && count >= (0.04 * Math.min(width, height)) ** 2 && visibleShare >= 0.5;
    result.push({ id, mask, count, ring, ringArea, facing, visibleShare, framed, usable, bare: painted ? unpainted / count : 1 });
  }
  return result;
}

export function placeLabel(ring, boxW, boxH, width, height) {
  const size = Math.min(width, height), gap = 0.025 * size, pad = 0.0125 * size;
  let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
  for (let i = 0; i < ring.length; i += 2) {
    x0 = Math.min(x0, ring[i]);
    x1 = Math.max(x1, ring[i]);
    y0 = Math.min(y0, ring[i + 1]);
    y1 = Math.max(y1, ring[i + 1]);
  }
  const centerX = (x0 + x1) / 2;
  const below = y1 + gap + boxH <= height - pad;
  const y = below ? y1 + gap : Math.max(pad, y0 - gap - boxH);
  const x = Math.max(pad, Math.min(width - pad - boxW, centerX - boxW / 2));
  return { x, y, below, tip: [centerX, below ? y1 : y0] };
}

function chamferPass(distance, width, height, step) {
  // x、y 从本遍起始角计数；反向时相同的邻接关系绕画面中心旋转半周。
  const row = step * width;
  let i = step > 0 ? 0 : distance.length - 1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++, i += step) {
      let cost = distance[i];
      if (!cost) continue;
      if (x > 0) cost = Math.min(cost, distance[i - step] + 3);
      if (y > 0) {
        cost = Math.min(cost, distance[i - row] + 3);
        if (x > 0) cost = Math.min(cost, distance[i - row - step] + 4);
        if (x + 1 < width) cost = Math.min(cost, distance[i - row + step] + 4);
      }
      distance[i] = cost;
    }
  }
}

export function blendNoteRegion(before, after, mask, width, height) {
  const pixels = width * height;
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0) {
    throw new RangeError('画面宽高必须是正整数');
  }
  for (const rgba of [before, after]) {
    if (!(rgba instanceof Uint8Array || rgba instanceof Uint8ClampedArray) || rgba.length !== 4 * pixels) {
      throw new RangeError('RGBA 字节数组长度必须是画面像素数的四倍');
    }
  }
  if (!(mask instanceof Uint8Array) || mask.length !== pixels) throw new RangeError('批注掩码必须是与画面等大的字节数组');
  const out = new Uint8ClampedArray(4 * pixels);
  const count = mask.reduce((sum, v) => sum + (v === 1), 0);
  if (!count) return out;
  const band = Math.max(2, Math.round(0.25 * Math.sqrt(count / Math.PI))); // 同面积圆半径的四分之一。
  const distance = new Uint32Array(pixels);
  for (let i = 0; i < pixels; i++) distance[i] = mask[i] === 1 ? 0 : 0xffffffff; // 无穷远取无符号整数上限。
  chamferPass(distance, width, height, 1);
  chamferPass(distance, width, height, -1);
  for (let i = 0; i < pixels; i++) {
    const weight = Math.max(0, 1 - distance[i] / 3 / band);
    if (!weight) continue;
    const j = 4 * i;
    for (let k = j; k < j + 3; k++) out[k] = Math.round(before[k] * (1 - weight) + after[k] * weight);
    out[j + 3] = 255;
  }
  return out;
}
