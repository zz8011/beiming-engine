import { mulberry } from '../../engine/core/math.js';

const tau = 2 * Math.PI;

function boxes(rand, R, verts, tris) {
  const kind = Math.floor(4 * rand());
  const t = R(0.15, 0.4), w = R(0.8, 1.6), h = R(0.8, 1.6), d = R(0.3, 1);
  const e = Math.min(t, d / 3);
  const bottom = [0, 0, 0, w, t, d], left = [0, t, 0, t, h, d], right = [w - t, t, 0, w, h, d];
  const parts = [
    [bottom, left], [bottom, left, right], [bottom, [t, h - t, 0, w - t, h, d], left, right],
    [[0, h - t, 0, w, h, d], [0, 0, 0, e, h - t, e], [w - e, 0, 0, w, h - t, e],
      [0, 0, d - e, e, h - t, d], [w - e, 0, d - e, w, h - t, d]],
  ][kind];
  for (const [x0, y0, z0, x1, y1, z1] of parts) {
    const base = verts.length / 3;
    for (const z of [z0, z1]) for (const y of [y0, y1]) for (const x of [x0, x1]) verts.push(x, y, z);
    for (const [a, b, c, d] of [[0, 2, 3, 1], [4, 5, 7, 6], [0, 1, 5, 4], [2, 6, 7, 3], [0, 4, 6, 2], [1, 3, 7, 5]]) {
      tris.push(base + a, base + b, base + c, base + a, base + c, base + d);
    }
  }
}

function ring(r, nu, nv, sweep, verts, tris) {
  const closed = sweep === 1;
  const id = (i, j) => (closed ? i % nu : i) * nv + j % nv;
  for (let i = 0; i < (closed ? nu : nu + 1); i++) for (let j = 0; j < nv; j++) {
    const u = tau * sweep * i / nu, w = tau * j / nv, radius = 1 + r * Math.cos(w);
    verts.push(radius * Math.cos(u), r * Math.sin(w), radius * Math.sin(u));
  }
  for (let i = 0; i < nu; i++) for (let j = 0; j < nv; j++) {
    const a = id(i, j), b = id(i + 1, j), c = id(i + 1, j + 1), d = id(i, j + 1);
    tris.push(a, c, b, a, d, c);
  }
  if (!closed) for (const i of [0, nu]) {
    const center = verts.length / 3, u = tau * sweep * i / nu;
    verts.push(Math.cos(u), 0, Math.sin(u));
    for (let j = 0; j < nv; j++) {
      if (i === 0) tris.push(center, id(i, j + 1), id(i, j));
      else tris.push(center, id(i, j), id(i, j + 1));
    }
  }
}

function revolved(rand, R, verts, tris) {
  const ri = R(0.3, 0.8), ro = ri + R(0.08, 0.3), hh = R(0.3, 1.5), lip = R(0, 0.25);
  const profile = lip > 0.05 ? [[ri, 0], [ro, 0], [ro, hh], [ro + lip, hh], [ro + lip, hh + 0.08], [ri, hh + 0.08]]
    : [[ri, 0], [ro, 0], [ro, hh], [ri, hh]];
  const nu = 10 + 2 * Math.floor(6 * rand()), m = profile.length;
  for (let i = 0; i < nu; i++) for (let j = 0; j < m; j++) {
    const u = tau * i / nu, [radius, y] = profile[j];
    verts.push(radius * Math.cos(u), y, radius * Math.sin(u));
    const next = (i + 1) % nu, k = (j + 1) % m;
    tris.push(i * m + j, next * m + j, next * m + k, i * m + j, next * m + k, i * m + k);
  }
}

export function hullTrainingShape(seed) {
  const rand = mulberry(seed), R = (a, b) => a + (b - a) * rand();
  const verts = [], tris = [], family = seed % 4;
  if (family === 0) boxes(rand, R, verts, tris);
  else if (family === 3) revolved(rand, R, verts, tris);
  else {
    const full = family === 1, r = R(0.12, full ? 0.45 : 0.4);
    const nu = (full ? 8 : 6) + 2 * Math.floor((full ? 7 : 5) * rand()), nv = 6 + 2 * Math.floor(3 * rand());
    ring(r, nu, nv, full ? 1 : R(0.35, 0.8), verts, tris);
  }
  const scale = R(0.3, 3), a = tau * rand(), b = tau * rand(), c = tau * rand();
  const ca = Math.cos(a), sa = Math.sin(a), cb = Math.cos(b), sb = Math.sin(b), cc = Math.cos(c), sc = Math.sin(c);
  for (let i = 0; i < verts.length; i += 3) {
    let x = verts[i], y = verts[i + 1], z = verts[i + 2];
    [x, y] = [x * ca - y * sa, x * sa + y * ca];
    [y, z] = [y * cb - z * sb, y * sb + z * cb];
    [x, z] = [x * cc + z * sc, -x * sc + z * cc];
    verts[i] = scale * x; verts[i + 1] = scale * y; verts[i + 2] = scale * z;
  }
  return { verts: Float64Array.from(verts), tris: Uint32Array.from(tris) };
}
