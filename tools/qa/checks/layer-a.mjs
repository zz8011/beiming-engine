// 北冥 QA · layer-a：单个道具自身的几何质检，只看几何记录（lib/geometry.mjs），不看画面。
//   layer-a.contact-islands（硬门）  auditGeometry：宏观不连通件（悬空的大件）> 0 不通过；只有微小悬浮碎件记注意。
//     auditGeometry 只量「顶点到对方表面」的距离，面贴面、棱对棱的接触会被当成悬空，所以判悬空前按三角形间距复核（attachIslands）
//   layer-a.self-intersection（硬门）同一连通件（连成一块的网格）内的自相交对数 > 0 不通过；跨件穿插只记证据；交对数被截断记注意
//   layer-a.stability（软项）        standing 的道具按第 0 帧姿态变到世界坐标，computePhysicsReport 报不稳记注意；网格不闭合算不了也记注意
//   layer-a.surface-hygiene（软项）  面板折角均方根（度）超过 PANEL_RMS_WARN_DEG 记注意
//
//   runLayerA({ geometry }) → { checks, warnings, summary }
import { makeCheck, finding, settle } from '../lib/checks.mjs';
import { poseVerts } from '../lib/geometry.mjs';
import { auditGeometry } from '../../../engine/form/fair.js';
import { meshBounds, closestPtOnTri } from '../../../engine/form/bvh.js';
import { computePhysicsReport, inferDensityFromMaterial } from '../../../engine/form/physics.js';

// 面板起伏阈值（度）。依据：tests/engine 的光顺与审计造型在同一细分级别（正二十面体细分 4 次）实测，
// 光滑球 2.52°、带 3% 波纹的球 4.93°，盒子 0°；取 4° 把两者明显分开。这个量随网格疏密变化，
// 很粗的光滑网格（细分 3 次的球 5.03°）也会超过，所以只作软项。
export const PANEL_RMS_WARN_DEG = 4;
// 接触容差 = 比例 × 道具包围盒对角线；显式交给 auditGeometry，复核用同一个容差
const GAP_TOL_RATIO = 0.004;

const m = x => +x.toFixed(4);

export function runLayerA({ geometry }) {
  const { props } = geometry;
  const audits = props.map(p => {
    const a = auditGeometry(p.mesh, { gapTolRatio: GAP_TOL_RATIO });
    return { p, a: { ...a, ...attachIslands(p.mesh, a, Math.max(1e-6, GAP_TOL_RATIO * meshBounds(p.mesh).diag)) } };
  });

  const islands = makeCheck('layer-a.contact-islands', { expected: '每个道具都没有悬空的大件（宏观不连通件为 0）' });
  let macroTotal = 0;
  for (const { p, a } of audits) {
    macroTotal += a.macroDisconnectedCount;
    if (a.macroDisconnectedCount > 0) {
      const gap = Math.min(...a.floating.filter(f => f.macro).map(f => f.gap));
      finding(islands, { key: `macro@${p.name}`, target: p.name, detail: { macro: a.macroDisconnectedCount, minGap: m(gap) },
        message: `道具 ${p.name} 有 ${a.macroDisconnectedCount} 个大件悬空（不和主体接触），最小悬空间隙 ${m(gap)} 米`,
        hint: '把悬空的件挪到和主体接触，或拆成单独的道具' });
    } else if (a.microFloatingCount > 0) {
      finding(islands, { key: `micro@${p.name}`, target: p.name, status: 'warn', detail: { micro: a.microFloatingCount, minGap: m(a.minFloatingGap) },
        message: `道具 ${p.name} 有 ${a.microFloatingCount} 个微小碎件悬浮，最小间隙 ${m(a.minFloatingGap)} 米`,
        hint: '多半是建模残留，删掉或贴回主体' });
    }
  }
  islands.value = `${props.length} 个道具，悬空大件共 ${macroTotal} 个`;
  islands.evidence = { props: audits.map(({ p, a }) => ({ name: p.name, components: a.components, contactIslands: a.contactIslands,
    macro: a.macroDisconnectedCount, micro: a.microFloatingCount, minFloatingGap: m(a.minFloatingGap), floatingShare: m(a.floatingShare) })) };

  const selfX = makeCheck('layer-a.self-intersection', { expected: '每个道具连成一块的网格内没有自相交的三角形' });
  for (const { p, a } of audits) {
    if (a.withinIntersections > 0) {
      finding(selfX, { key: `within@${p.name}`, target: p.name, detail: { pairs: a.withinIntersections },
        message: `道具 ${p.name} 连成一块的网格内有 ${a.withinIntersections} 对三角形互相穿过`,
        hint: '修网格：去掉重叠或折回的面；本来就是分开的几块就别共用顶点' });
    }
    if (a.intersectionsTruncated) {
      finding(selfX, { key: `truncated@${p.name}`, target: p.name, status: 'warn',
        message: `道具 ${p.name} 相交的三角形对太多，只数了一部分，结果可能不全`,
        hint: '先修掉明显的穿插再重跑' });
    }
  }
  selfX.value = `件内自相交 ${audits.reduce((s, { a }) => s + a.withinIntersections, 0)} 对，跨件穿插 ${audits.reduce((s, { a }) => s + a.crossIntersections, 0)} 对（不判）`;
  selfX.evidence = { props: audits.map(({ p, a }) => ({ name: p.name, within: a.withinIntersections, cross: a.crossIntersections,
    intersectingFaces: a.intersectingFaces, truncated: a.intersectionsTruncated })) };

  const stab = makeCheck('layer-a.stability', { expected: '立在地上的道具重心落在支撑面内' });
  const rows = [];
  for (const p of props.filter(x => x.standing)) {
    const density = inferDensityFromMaterial(p.material);
    const mesh = { verts: poseVerts(p.mesh.verts, p.frames, 0), tris: p.mesh.tris };
    let r;
    try { r = computePhysicsReport(mesh, { density }); } catch (e) {
      rows.push({ name: p.name, density, error: e.message });
      finding(stab, { key: `not-closed@${p.name}`, target: p.name,
        message: `道具 ${p.name} 的稳定性算不了：${e.message}`, hint: '网格要闭合才能算体积和重心；补上开口，或不标 standing' });
      continue;
    }
    rows.push({ name: p.name, density, stable: r.stable, margin: m(r.margin), tipAngleDeg: m(r.tipAngleDeg), aboveGround: m(r.yMin - geometry.ground) });
    if (!r.stable) {
      finding(stab, { key: `unstable@${p.name}`, target: p.name, frames: p.frames ? [0, 1] : undefined, detail: { margin: m(r.margin), tipAngleDeg: m(r.tipAngleDeg) },
        message: `道具 ${p.name} 站不稳：重心在支撑面外 ${m(-r.margin)} 米，倾覆角 ${m(r.tipAngleDeg)}°`,
        hint: '加宽底座、降低重心，或让它靠在别的道具上并写进 contact' });
    }
  }
  stab.value = rows.length ? `${rows.length} 个立着的道具，${rows.filter(r => r.stable === false).length} 个不稳，${rows.filter(r => r.error).length} 个算不了` : '没有立在地上的道具';
  stab.evidence = { props: rows };

  const hyg = makeCheck('layer-a.surface-hygiene', { expected: `面板折角均方根 ≤ ${PANEL_RMS_WARN_DEG}°` });
  for (const { p, a } of audits) {
    if (a.panelRmsDeg > PANEL_RMS_WARN_DEG) {
      finding(hyg, { key: `panel@${p.name}`, target: p.name, detail: { panelRmsDeg: m(a.panelRmsDeg) },
        message: `道具 ${p.name} 表面起伏偏大：面板折角均方根 ${m(a.panelRmsDeg)}°，阈值 ${PANEL_RMS_WARN_DEG}°`,
        hint: '加密网格或做一次光顺（engine/form/fair.js 的 fairPositions）；本来就要的硬棱不计入这个量' });
    }
  }
  hyg.value = `面板折角均方根最大 ${m(Math.max(...audits.map(({ a }) => a.panelRmsDeg)))}°`;
  hyg.evidence = { thresholdDeg: PANEL_RMS_WARN_DEG, props: audits.map(({ p, a }) => ({ name: p.name, panelRmsDeg: m(a.panelRmsDeg), sharpEdgeFrac: m(a.sharpEdgeFrac) })) };

  return { checks: [settle(islands), settle(selfX), settle(stab), settle(hyg)], warnings: [], summary: { props: props.length } };
}

// ── 悬空复核 ──
// 连通件按顶点相连划分、按面序首次出现编号，与 auditGeometry 的 floating[].comp 是同一套编号。
// 主体所在岛（不在 floating 里的件）先并成一岛；每个悬浮件和其余任一件有一对三角形间距 ≤ tol 就并进去，
// 并进主体岛的不再算悬空。返回覆盖 auditGeometry 的岛数、悬空件与计数。
function attachIslands({ verts, tris }, a, tol) {
  if (!a.floating.length) return {};
  const vr = Int32Array.from({ length: verts.length / 3 }, (_, i) => i);
  const find = (r, i) => { while (r[i] !== i) i = r[i] = r[r[i]]; return i; };
  for (let h = 0; h < tris.length; h += 3) { vr[find(vr, tris[h + 1])] = find(vr, tris[h]); vr[find(vr, tris[h + 2])] = find(vr, tris[h]); }
  const byRoot = new Map(), pieces = [];
  for (let h = 0; h < tris.length; h += 3) {
    const r = find(vr, tris[h]);
    if (!byRoot.has(r)) { byRoot.set(r, pieces.length); pieces.push({ tris: [], box: emptyBox() }); }
    const piece = pieces[byRoot.get(r)], t = [0, 1, 2].map(k => Array.from(verts.subarray(3 * tris[h + k], 3 * tris[h + k] + 3)));
    const box = emptyBox();
    for (const v of t) grow(box, v);
    piece.tris.push({ t, box });
    grow(piece.box, box.min); grow(piece.box, box.max);
  }
  const floatingComps = new Set(a.floating.map(f => f.comp));
  const ir = Int32Array.from(pieces, (_, i) => i);
  const main = pieces.findIndex((_, i) => !floatingComps.has(i));
  for (let i = 0; i < pieces.length; i++) if (!floatingComps.has(i)) ir[find(ir, i)] = find(ir, main);
  for (const f of floatingComps) for (let q = 0; q < pieces.length; q++) {
    if (q === f || find(ir, q) === find(ir, f) || !boxesNear(pieces[f].box, pieces[q].box, tol)) continue;
    if (piecesTouch(pieces[f], pieces[q], tol)) ir[find(ir, f)] = find(ir, q);
  }
  const floating = a.floating.filter(f => find(ir, f.comp) !== find(ir, main));
  const macro = floating.filter(f => f.macro).length;
  return {
    contactIslands: new Set(pieces.map((_, i) => find(ir, i))).size, floating,
    macroDisconnectedCount: macro, microFloatingCount: floating.length - macro,
    minFloatingGap: floating.length ? Math.min(...floating.map(f => f.gap)) : 0,
    floatingShare: Math.min(1, floating.reduce((s, f) => s + f.share, 0)),
  };
}

const emptyBox = () => ({ min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] });
function grow(box, v) { for (let k = 0; k < 3; k++) { box.min[k] = Math.min(box.min[k], v[k]); box.max[k] = Math.max(box.max[k], v[k]); } }
const boxesNear = (a, b, tol) => [0, 1, 2].every(k => a.min[k] - tol <= b.max[k] && b.min[k] - tol <= a.max[k]);

function piecesTouch(P, Q, tol) {
  const ps = P.tris.filter(x => boxesNear(x.box, Q.box, tol)), qs = Q.tris.filter(x => boxesNear(x.box, P.box, tol));
  for (const x of ps) for (const y of qs) if (boxesNear(x.box, y.box, tol) && trisWithin(x.t, y.t, tol)) return true;
  return false;
}

const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
const clamp01 = x => Math.min(1, Math.max(0, x));

// 两个三角形的间距 ≤ tol：顶点到对方三角形、棱到棱、棱穿过对方三角形，三类覆盖面贴面、棱对棱与互相穿插
function trisWithin(A, B, tol) {
  for (const [S, T] of [[A, B], [B, A]]) {
    for (const p of S) if (dist(p, closestPtOnTri(p, T[0], T[1], T[2])) <= tol) return true;
    for (let i = 0; i < 3; i++) if (segCrossesTri(S[i], S[(i + 1) % 3], T, tol)) return true;
  }
  for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) if (segDist(A[i], A[(i + 1) % 3], B[j], B[(j + 1) % 3]) <= tol) return true;
  return false;
}

// 线段到线段的最近距离（夹在两段端点之间）
function segDist(p1, q1, p2, q2) {
  const d1 = sub(q1, p1), d2 = sub(q2, p2), r = sub(p1, p2);
  const a = dot(d1, d1), e = dot(d2, d2), f = dot(d2, r);
  let s = 0, t = 0;
  if (a > 0 && e > 0) {
    const b = dot(d1, d2), c = dot(d1, r), den = a * e - b * b;
    s = den > 0 ? clamp01((b * f - c * e) / den) : 0;
    t = (b * s + f) / e;
    if (t < 0) { t = 0; s = clamp01(-c / a); } else if (t > 1) { t = 1; s = clamp01((b - c) / a); }
  } else if (a > 0) s = clamp01(-dot(d1, r) / a);
  else if (e > 0) t = clamp01(f / e);
  return dist([p1[0] + d1[0] * s, p1[1] + d1[1] * s, p1[2] + d1[2] * s], [p2[0] + d2[0] * t, p2[1] + d2[1] * t, p2[2] + d2[2] * t]);
}

// 线段穿过三角形所在平面、且穿过点落在三角形上（共面的情形由顶点与棱的距离覆盖）
function segCrossesTri(p, q, [a, b, c], tol) {
  const n = cross(sub(b, a), sub(c, a)), dp = dot(n, sub(p, a)), dq = dot(n, sub(q, a));
  if ((dp > 0 && dq > 0) || (dp < 0 && dq < 0) || dp === dq) return false;
  const t = dp / (dp - dq), x = [p[0] + (q[0] - p[0]) * t, p[1] + (q[1] - p[1]) * t, p[2] + (q[2] - p[2]) * t];
  return dist(x, closestPtOnTri(x, a, b, c)) <= tol;
}
