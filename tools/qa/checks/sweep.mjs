// 北冥 QA · sweep：运动过程中道具之间有没有互相穿入，只看几何记录（lib/geometry.mjs）。
//   sweep.hull-clearance（软项）每个道具求一次凸包（computeConvexHull），逐帧按姿态变到世界；
//     没有互相声明 contact 的两个道具，凸包相交（hullPairIntersects）就记下，同一对连续相交的帧合成一条发现，带帧区间 [a, b)。
//     凸包比真实形状大（凹处被填平），所以是软项：按帧号逐帧看。
//   粗筛：每个道具每帧一个包围球（凸包顶点到中心的最大距离 × 缩放），两球不相交就不做精确判定；两个都静止的道具只判一次。
//   evidence 里的 coarseTests、exactTests 记粗筛与精确判定的次数。
//
//   runSweep({ geometry }) → { checks, warnings, summary }
import { makeCheck, finding, settle } from '../lib/checks.mjs';
import { poseVerts } from '../lib/geometry.mjs';
import { computeConvexHull, hullPairIntersects } from '../../../engine/form/hull.js';

const HULL_MAX_VERTS = 64;

export function runSweep({ geometry }) {
  const { props } = geometry;
  const N = geometry.frameCount ?? 1;
  const c = makeCheck('sweep.hull-clearance', { expected: '没有声明接触的道具之间，凸包在任何一帧都不相交' });

  const bodies = props.map(p => {
    const hull = computeConvexHull(p.mesh.verts, { maxVerts: HULL_MAX_VERTS });
    if (!hull) return { p, hull: null };
    const v = hull.verts, n = v.length / 3, ctr = [0, 0, 0];
    for (let i = 0; i < v.length; i++) ctr[i % 3] += v[i] / n;
    let radius = 0;
    for (let i = 0; i < v.length; i += 3) radius = Math.max(radius, Math.hypot(v[i] - ctr[0], v[i + 1] - ctr[1], v[i + 2] - ctr[2]));
    return { p, hull, ctr: Float64Array.from(ctr), radius };
  });
  for (const b of bodies.filter(x => !x.hull)) {
    finding(c, { key: `no-hull@${b.p.name}`, target: b.p.name,
      message: `道具 ${b.p.name} 是扁平或退化的形状，求不出凸包，扫掠没有查它`, hint: '给面片一点厚度，或接受它不参与扫掠' });
  }
  // 第 f 帧的包围球与世界凸包；静止道具不变换
  const sphere = (b, f) => {
    if (!b.p.frames) return [b.ctr, b.radius];
    return [poseVerts(b.ctr, b.p.frames, f), b.radius * b.p.frames[8 * f + 7]];
  };
  // 变换后的凸包只在当前帧内复用：留到整组结束，道具多、帧多时内存随 道具数 × 帧数 涨
  let posed = new Map();
  const hullAt = (b, f) => {
    if (!b.p.frames) return b.hull;
    if (!posed.has(b)) posed.set(b, { verts: poseVerts(b.hull.verts, b.p.frames, f), tris: b.hull.tris });
    return posed.get(b);
  };

  const allowed = new Set();
  for (const p of props) for (const n of p.contact) allowed.add([p.name, n].sort().join('\u0000'));
  const ok = bodies.filter(b => b.hull), todo = [];
  for (let i = 0; i < ok.length; i++) for (let j = i + 1; j < ok.length; j++) {
    const A = ok[i], B = ok[j];
    if (!allowed.has([A.p.name, B.p.name].sort().join('\u0000'))) todo.push({ A, B, still: !A.p.frames && !B.p.frames, start: -1, idx: todo.length });
  }
  const pairs = todo.length;
  let coarseTests = 0, exactTests = 0;
  const runs = [];
  for (let f = 0; f < N; f++) {
    posed = new Map();
    for (const t of todo) {
      if (t.still && f > 0) continue;
      const { A, B } = t;
      coarseTests++;
      const [ca, ra] = sphere(A, f), [cb, rb] = sphere(B, f);
      let hit = false;
      if (Math.hypot(ca[0] - cb[0], ca[1] - cb[1], ca[2] - cb[2]) <= ra + rb) {
        exactTests++;
        hit = hullPairIntersects(hullAt(A, f), hullAt(B, f));
      }
      if (hit && t.start < 0) t.start = f;
      if (!hit && t.start >= 0) { runs.push([t.idx, A.p.name, B.p.name, t.start, f]); t.start = -1; }
    }
  }
  for (const t of todo) if (t.start >= 0) runs.push([t.idx, t.A.p.name, t.B.p.name, t.start, N]);
  // 发现按道具对、再按起始帧排，与逐对扫描的顺序一致
  runs.sort((x, y) => x[0] - y[0] || x[3] - y[3]);
  for (const [, a, b, s, e] of runs) {
    finding(c, { key: `${a}|${b}@${s}`, target: `${a} × ${b}`, frames: [s, e],
      message: `道具 ${a} 和 ${b} 的凸包在第 ${s}–${e - 1} 帧相交（共 ${e - s} 帧）`,
      hint: '按帧号看这两件东西是否真的穿进去了；本来就该接触的在几何记录里给其中一个写 contact' });
  }
  c.value = `${pairs} 对道具 × ${N} 帧：${runs.length} 段凸包相交`;
  c.evidence = { frameCount: N, pairs, contactPairs: allowed.size, coarseTests, exactTests, hullMaxVerts: HULL_MAX_VERTS,
    noHull: bodies.filter(b => !b.hull).map(b => b.p.name) };
  return { checks: [settle(c)], warnings: [], summary: { props: props.length, frameCount: N } };
}
