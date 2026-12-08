// 墙面和六面盒的真值颜色随世界坐标线性变化，便于识别错位、串色与翻行。
import { makeMesh, buildBvh, raycast } from '../../../engine/form/bvh.js';
import { viewCamera } from '../../../engine/paint/atlas-project.js';

export function stage() {
  const verts = [], tris = [], uvs = [], triPart = [];
  function quadInto(corners, [u0, v0, u1, v1], part) {
    const n = verts.length / 3;
    for (const corner of corners) verts.push(...corner);
    uvs.push(u0, v0, u1, v0, u1, v1, u0, v1);
    tris.push(n, n + 1, n + 2, n, n + 2, n + 3);
    triPart.push(part, part);
  }
  quadInto([[-1,-1,0], [1,-1,0], [1,1,0], [-1,1,0]], [0.02, 0.02, 0.48, 0.48], 0);
  const a = -0.3, b = 0.3, z0 = 0.2, z1 = 0.8;
  function face(corners, u, v) { quadInto(corners, [u, v, u + 0.21, v + 0.21], 1); }
  face([[a,a,z1], [b,a,z1], [b,b,z1], [a,b,z1]], 0.52, 0.02);
  face([[b,a,z1], [b,a,z0], [b,b,z0], [b,b,z1]], 0.52, 0.27);
  face([[a,a,z0], [a,a,z1], [a,b,z1], [a,b,z0]], 0.77, 0.02);
  face([[a,b,z1], [b,b,z1], [b,b,z0], [a,b,z0]], 0.77, 0.27);
  face([[a,a,z0], [b,a,z0], [b,a,z1], [a,a,z1]], 0.02, 0.52);
  face([[b,a,z0], [a,a,z0], [a,b,z0], [b,b,z0]], 0.27, 0.52);
  return makeMesh({ verts, tris, uvs, triPart });
}

export function truth(x, y, z, part) {
  return part === 0 ? [0.5 + 0.3 * x, 0.5 + 0.3 * y, 0.35] : [0.9, 0.3 + 0.5 * (y + 0.3), 0.1 + 0.2 * z];
}

function unit([x, y, z]) {
  const d = Math.sqrt(x * x + y * y + z * z);
  return [x / d, y / d, z / d];
}
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

export function aim(position, target, { tanHalf = 0.45, aspect = 1, near = 0.05, far = 50 } = {}) {
  const dir = unit(target.map((v, k) => v - position[k]));
  return { position, dir, tanHalf, aspect, near, far };
}

export function cpuReadback(mesh, view, width, height) {
  const { eye, dir, right, up, near, far, tanHalf, aspect } = viewCamera(view);
  const bvh = buildBvh(mesh), { verts, tris, triPart } = mesh;
  const att0 = new Float32Array(4 * width * height), att1 = new Float32Array(att0.length), rgba = new Float32Array(att0.length);
  const normals = [];
  for (let i = 0; i < tris.length; i += 3) {
    const a = 3 * tris[i], b = 3 * tris[i + 1], c = 3 * tris[i + 2];
    const e = [0, 1, 2].map(k => verts[b + k] - verts[a + k]);
    const f = [0, 1, 2].map(k => verts[c + k] - verts[a + k]);
    normals.push(unit([e[1] * f[2] - e[2] * f[1], e[2] * f[0] - e[0] * f[2], e[0] * f[1] - e[1] * f[0]]));
  }
  for (let py = 0; py < height; py++) {
    for (let px = 0; px < width; px++) {
      const x = (2 * (px + 0.5) / width - 1) * tanHalf * aspect;
      const y = (1 - 2 * (py + 0.5) / height) * tanHalf;
      const ray = unit(dir.map((value, k) => value + x * right[k] + y * up[k]));
      const axial = dot(ray, dir);
      const hit = raycast(bvh, eye, ray, { tMin: near / axial, tMax: far / axial });
      if (!hit) continue;
      const p = eye.map((value, k) => value + ray[k] * hit.t);
      const part = triPart?.[hit.tri] ?? 0, normal = normals[hit.tri];
      const sign = dot(normal, ray) > 0 ? -1 : 1;
      const gl = 4 * ((height - 1 - py) * width + px), img = 4 * (py * width + px);
      att0.set([...p, hit.t], gl);
      att1.set([sign * normal[0], sign * normal[1], sign * normal[2], part + 1], gl);
      rgba.set([...truth(...p, part), 1], img);
    }
  }
  return { att0, att1, image: { width, height, rgba } };
}

export function paintTruth({ width, height, pos, dist, label }) {
  const rgba = new Float32Array(4 * width * height);
  for (let i = 0; i < dist.length; i++) {
    if (dist[i] > 0) rgba.set([...truth(pos[3 * i], pos[3 * i + 1], pos[3 * i + 2], label[i] - 1), 1], 4 * i);
  }
  return { width, height, rgba };
}

// 平均值统计全部已观测的 RGB 分量，最大值与超差纹素数取最坏分量。
export function colorErrors(page, { rgba, trust, chosen }) {
  let count = 0, sum = 0, max = 0, bad = 0;
  for (let i = 0; i < page.label.length; i++) {
    if (trust ? trust[i] <= 0 : chosen[i] < 0) continue;
    const expected = truth(page.pos[3 * i], page.pos[3 * i + 1], page.pos[3 * i + 2], page.label[i] - 1);
    const delta = expected.map((v, k) => Math.abs(v - rgba[4 * i + k]));
    const error = Math.max(...delta);
    count++; sum += delta[0] + delta[1] + delta[2]; max = Math.max(max, error);
    if (error > 0.05) bad++;
  }
  return { count, mean: sum / (3 * count), max, bad };
}
