// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
// Translation-invariant iterative 3D AABB BVH + 2D Sutherland-Hodgman affine Z-fighting detector.

const LEAF_SIZE = 8, Z_NORMAL_DOT = 0.999, AREA_EPS = 1e-9;
export const MAX_Z_STEPS = 4_000_000;

function clipEdge(poly, x0, y0, x1, y1) {
  const n = poly.length;
  if (n < 3) return [];
  const dx = x1 - x0, dy = y1 - y0, out = [];
  let sx = poly[n - 1][0], sy = poly[n - 1][1], sd = dx * (sy - y0) - dy * (sx - x0);
  const lerp = (ex, ey, ed) => { const t = Math.min(1, Math.max(0, sd / (sd - ed))); out.push([sx + t * (ex - sx), sy + t * (ey - sy)]); };
  for (let i = 0; i < n; i++) {
    const ex = poly[i][0], ey = poly[i][1], ed = dx * (ey - y0) - dy * (ex - x0);
    if (ed >= 0) { if (sd < 0 && ed > 0) lerp(ex, ey, ed); out.push([ex, ey]); }
    else if (sd > 0) lerp(ex, ey, ed);
    sx = ex; sy = ey; sd = ed;
  }
  return out;
}

function trisZFight(a, b, distLimit) {
  const [anx, any, anz] = a.n, [bnx, bny, bnz] = b.n, ndot = anx * bnx + any * bny + anz * bnz;
  if (Math.abs(ndot) < Z_NORMAL_DOT) return false;
  // Tangent basis (u, w) anchored at a.v0 keeps 2D projection and affine height strictly translation-invariant.
  const useX = Math.abs(anx) < 0.9, ul = useX ? Math.hypot(any, anz) : Math.hypot(anx, anz);
  const ux = useX ? 0 : anz / ul, uy = useX ? -anz / ul : 0, uz = useX ? any / ul : -anx / ul;
  const wx = any * uz - anz * uy, wy = anz * ux - anx * uz, wz = anx * uy - any * ux;
  const av = a.v, bv = b.v, ox = av[0], oy = av[1], oz = av[2];
  const proj = (x, y, z) => { const dx = x - ox, dy = y - oy, dz = z - oz; return [dx * ux + dy * uy + dz * uz, dx * wx + dy * wy + dz * wz]; };
  let a1 = proj(av[3], av[4], av[5]), a2 = proj(av[6], av[7], av[8]);
  const crossA = a1[0] * a2[1] - a1[1] * a2[0];
  if (Math.abs(crossA) <= 1e-18) return false;
  if (crossA < 0) [a1, a2] = [a2, a1];
  const poly = clipEdge(clipEdge(clipEdge([proj(bv[0], bv[1], bv[2]), proj(bv[3], bv[4], bv[5]), proj(bv[6], bv[7], bv[8])], 0, 0, a1[0], a1[1]), a1[0], a1[1], a2[0], a2[1]), a2[0], a2[1], 0, 0);
  if (poly.length < 3) return false;
  let area2 = 0;
  for (let i = 0; i < poly.length; i++) { const p = poly[i], q = poly[(i + 1) % poly.length]; area2 += p[0] * q[1] - p[1] * q[0]; }
  if (Math.abs(area2) * 0.5 <= AREA_EPS) return false;
  const c0 = (bv[0] - ox) * bnx + (bv[1] - oy) * bny + (bv[2] - oz) * bnz, cu = ux * bnx + uy * bny + uz * bnz, cw = wx * bnx + wy * bny + wz * bnz, invDot = 1 / ndot;
  let minH = Infinity, maxH = -Infinity;
  for (let i = 0; i < poly.length; i++) { const h = (c0 - poly[i][0] * cu - poly[i][1] * cw) * invDot; if (h < minH) minH = h; if (h > maxH) maxH = h; }
  return (minH <= 0 && maxH >= 0 ? 0 : Math.min(Math.abs(minH), Math.abs(maxH))) < distLimit;
}

export function detectZFighting(tris, distLimit, maxSteps = MAX_Z_STEPS) {
  const n = tris.length;
  if (n < 2) return { pairs: [], capped: false };
  const order = new Int32Array(n), cent = new Float64Array(n * 3);
  for (let i = 0; i < n; i++) { order[i] = i; const v = tris[i].v; cent[i * 3] = (v[0] + v[3] + v[6]) / 3; cent[i * 3 + 1] = (v[1] + v[4] + v[7]) / 3; cent[i * 3 + 2] = (v[2] + v[5] + v[8]) / 3; }
  const maxNodes = Math.max(1, 2 * n), box = new Float64Array(maxNodes * 6);
  const nLeft = new Int32Array(maxNodes), nRight = new Int32Array(maxNodes), nEnd = new Int32Array(maxNodes), nCount = new Int32Array(maxNodes);
  let nodeCount = 1;
  const bStack = [0, 0, n];
  while (bStack.length > 0) {
    const end = bStack.pop(), start = bStack.pop(), u = bStack.pop(), bo = u * 6;
    nEnd[u] = end;
    let mnX = Infinity, mxX = -Infinity, mnY = Infinity, mxY = -Infinity, mnZ = Infinity, mxZ = -Infinity, cMnX = Infinity, cMxX = -Infinity, cMnY = Infinity, cMxY = -Infinity, cMnZ = Infinity, cMxZ = -Infinity;
    for (let k = start; k < end; k++) {
      const ti = order[k], t = tris[ti], cx = cent[ti * 3], cy = cent[ti * 3 + 1], cz = cent[ti * 3 + 2];
      if (t.minX < mnX) mnX = t.minX; if (t.maxX > mxX) mxX = t.maxX; if (t.minY < mnY) mnY = t.minY; if (t.maxY > mxY) mxY = t.maxY; if (t.minZ < mnZ) mnZ = t.minZ; if (t.maxZ > mxZ) mxZ = t.maxZ;
      if (cx < cMnX) cMnX = cx; if (cx > cMxX) cMxX = cx; if (cy < cMnY) cMnY = cy; if (cy > cMxY) cMxY = cy; if (cz < cMnZ) cMnZ = cz; if (cz > cMxZ) cMxZ = cz;
    }
    box[bo] = mnX; box[bo + 1] = mxX; box[bo + 2] = mnY; box[bo + 3] = mxY; box[bo + 4] = mnZ; box[bo + 5] = mxZ;
    if (end - start <= LEAF_SIZE) { nLeft[u] = start; nCount[u] = end - start; continue; }
    const ex = cMxX - cMnX, ey = cMxY - cMnY, ez = cMxZ - cMnZ, ax = ex >= ey && ex >= ez ? 0 : ey >= ez ? 1 : 2, ext = ax === 0 ? ex : ax === 1 ? ey : ez;
    let mid = (start + end) >> 1;
    if (ext > 1e-12) {
      const midVal = (ax === 0 ? cMnX : ax === 1 ? cMnY : cMnZ) + ext * 0.5;
      let l = start, r = end - 1;
      while (l <= r) { if (cent[order[l] * 3 + ax] < midVal) l++; else { const tmp = order[l]; order[l] = order[r]; order[r] = tmp; r--; } }
      if (l > start && l < end) mid = l;
    }
    const left = nodeCount++, right = nodeCount++; nLeft[u] = left; nRight[u] = right;
    if (mid - start >= end - mid) bStack.push(left, start, mid, right, mid, end); else bStack.push(right, mid, end, left, start, mid);
  }
  const pad = distLimit + 1e-9, pairs = new Set(), selfHit = new Set(), qStack = new Int32Array(Math.max(64, maxNodes));
  const hitBox = (u, qx0, qx1, qy0, qy1, qz0, qz1) => { const o = u * 6; return box[o + 1] >= qx0 && box[o] <= qx1 && box[o + 3] >= qy0 && box[o + 2] <= qy1 && box[o + 5] >= qz0 && box[o + 4] <= qz1; };
  let steps = 0;
  for (let oi = 0; oi < n; oi++) {
    const a = tris[order[oi]], qx0 = a.minX - pad, qx1 = a.maxX + pad, qy0 = a.minY - pad, qy1 = a.maxY + pad, qz0 = a.minZ - pad, qz1 = a.maxZ + pad;
    let sp = 0; qStack[sp++] = 0;
    while (sp > 0) {
      // Pre-filter step budget checked before any subtree/AABB/index/normal rejection to block O(N^2) CPU DoS.
      if (++steps > maxSteps) return { pairs: [...pairs].sort(), capped: true };
      const u = qStack[--sp];
      if (nEnd[u] <= oi + 1 || !hitBox(u, qx0, qx1, qy0, qy1, qz0, qz1)) continue;
      if (nCount[u] > 0) {
        for (let k = nLeft[u], end = k + nCount[u]; k < end; k++) {
          if (++steps > maxSteps) return { pairs: [...pairs].sort(), capped: true };
          if (k <= oi) continue;
          const b = tris[order[k]];
          if (b.maxX < qx0 || b.minX > qx1 || b.maxY < qy0 || b.minY > qy1 || b.maxZ < qz0 || b.minZ > qz1) continue;
          if (a.id === b.id && selfHit.has(a.id)) continue;
          const key = pairs.size > 0 && a.id !== b.id ? (a.id < b.id ? `${a.id}<->${b.id}` : `${b.id}<->${a.id}`) : '';
          if (key && pairs.has(key)) continue;
          if (trisZFight(a, b, distLimit)) { if (a.id === b.id) selfHit.add(a.id); pairs.add(key || (a.id <= b.id ? `${a.id}<->${b.id}` : `${b.id}<->${a.id}`)); }
        }
      } else {
        const r = nRight[u], l = nLeft[u];
        if (nEnd[r] > oi + 1 && hitBox(r, qx0, qx1, qy0, qy1, qz0, qz1)) qStack[sp++] = r;
        if (nEnd[l] > oi + 1 && hitBox(l, qx0, qx1, qy0, qy1, qz0, qz1)) qStack[sp++] = l;
      }
    }
  }
  return { pairs: [...pairs].sort(), capped: false };
}
