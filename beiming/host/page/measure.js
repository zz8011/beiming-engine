// 宿主量元数据用的算式：投影到屏幕、实体的包围盒和平面深度、画面统计。
// 纯函数，只收数组，不碰渲染库；页面里用，node 里测。矩阵是 16 个数、列主序。

// 点按下标取，不解构：解构走迭代器
const mulPoint = (m, p) => [
  m[0] * p[0] + m[4] * p[1] + m[8] * p[2] + m[12],
  m[1] * p[0] + m[5] * p[1] + m[9] * p[2] + m[13],
  m[2] * p[0] + m[6] * p[1] + m[10] * p[2] + m[14],
  m[3] * p[0] + m[7] * p[1] + m[11] * p[2] + m[15],
];

/**
 * 世界坐标里的点投到屏幕。view 是相机到世界的矩阵的逆，proj 是投影矩阵。
 * 返回 { screen: [x, y]（像素，原点在左上角，y 向下）, depth: 平面深度（米）, w: 透视除法的除数 }。
 * 不裁剪：w 是 0（点在过相机、垂直视线的平面上）时 screen 不是有限的数；w 小于 0（点在相机后面，depth 小于 0）时照除，落点是穿过相机镜像过去的。
 */
export function toScreen(view, proj, [width, height], point) {
  const v = mulPoint(view, point);
  const c = mulPoint(proj, v);
  return { screen: [(c[0] / c[3] + 1) / 2 * width, (1 - c[1] / c[3]) / 2 * height], depth: -v[2], w: c[3] };
}

/**
 * 一个实体的屏幕包围盒、三维包围盒、屏占、平面深度范围。points 是它全部顶点的世界坐标。
 * shortcut: 屏幕包围盒逐顶点投影，不做近裁剪面的裁剪；实体跨到相机后面时读数不对，要支持时在这里加裁剪
 */
export function measureEntity(view, proj, size, points) {
  const lo = (a, b) => Math.min(a, b), hi = (a, b) => Math.max(a, b);
  const box2 = [Infinity, Infinity, -Infinity, -Infinity], box3 = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity], depth = [Infinity, -Infinity];
  for (const p of points) {
    const { screen, depth: d } = toScreen(view, proj, size, p);
    box2[0] = lo(box2[0], screen[0]); box2[1] = lo(box2[1], screen[1]); box2[2] = hi(box2[2], screen[0]); box2[3] = hi(box2[3], screen[1]);
    for (let i = 0; i < 3; i++) { box3[i] = lo(box3[i], p[i]); box3[i + 3] = hi(box3[i + 3], p[i]); }
    depth[0] = lo(depth[0], d); depth[1] = hi(depth[1], d);
  }
  // 屏占：屏幕包围盒和画面求交之后的面积，除以画面面积
  const w = Math.max(0, lo(box2[2], size[0]) - hi(box2[0], 0)), h = Math.max(0, lo(box2[3], size[1]) - hi(box2[1], 0));
  return { bbox2d: box2, bbox3d: box3, pxArea: (w * h) / (size[0] * size[1]), depth };
}

/**
 * 三个有限的数抄成普通数组，不是就交 null：数组，正好下标 0、1、2 三个自有的、可枚举的数据属性。只看属性描述符：带空位的（every 会跳过空位）、
 * 索引上是取值器的（一次都不执行）、继承来的、多出键的都不算。抄的就是判过的那三个描述符的值，不展开、不解构、不调数组的方法：
 * Array 子类可以把迭代器改成只交前两项，展开会丢 Z。每个下标只读一次描述符，判的和抄的是同一个值。
 */
function xyzOf(v) {
  try {
    if (!Array.isArray(v) || v.length !== 3 || Reflect.ownKeys(v).length !== 4) return null;
    const d = [0, 1, 2].map((i) => Object.getOwnPropertyDescriptor(v, i));
    return d.every((x) => x !== undefined && 'value' in x && x.enumerable && Number.isFinite(x.value)) ? [d[0].value, d[1].value, d[2].value] : null;
  } catch { return null; } // Proxy 的陷阱抛了（或者代理已经撤销）：当成不是
}

/** 是不是三个有限的数（判法见 xyzOf） */
export const isXyz = (v) => xyzOf(v) !== null;

/**
 * 锚点投到屏幕（每帧元数据契约 3.3、5.2）。pairs 是 [["实体名#锚点名", [x, y, z]], …]，世界坐标，米；names 是这个镜头的实体名。
 * 交回 { 实体名: { 锚点名: { world, screen } } }。写法不对、实体不认识、同一个锚点交了两次、坐标不是三个有限的数都报错，不猜。
 * 锚点落在相机平面上（w 是 0）、或者屏幕坐标算出来不是有限的数也报错：非数和无穷进了 JSON 会变成 null。相机后面的（w 小于 0）照 toScreen 的除法交。
 */
export function placeAnchors(view, proj, size, pairs, names) {
  const seen = new Set(), byEntity = new Map();
  for (const [key, world] of pairs) {
    const [entity, name, ...rest] = String(key).split('#');
    if (!name || rest.length || !names.includes(entity)) throw new Error(`锚点 ${key} 要写成「实体名#锚点名」，实体要是这个镜头的实体`);
    const at = xyzOf(world);
    if (!at) throw new Error(`锚点 ${key} 的世界坐标必须是三个有限的数`);
    if (seen.has(key)) throw new Error(`锚点 ${key} 交了两次`);
    seen.add(key);
    const { screen, w } = toScreen(view, proj, size, at);
    if (Math.abs(w) <= 1e-12 || !screen.every(Number.isFinite)) throw new Error(`锚点 ${key} 落在相机平面上（透视除法的除数是 ${w}），投不到有限的屏幕坐标`);
    byEntity.set(entity, [...(byEntity.get(entity) ?? []), [name, { world: at, screen }]]);
  }
  return Object.fromEntries([...byEntity].map(([entity, list]) => [entity, Object.fromEntries(list)]));
}

const RADIX_SCRATCH_U32 = new Uint32Array(1);
const RADIX_SCRATCH_F32 = new Float32Array(RADIX_SCRATCH_U32.buffer);

/** 亮度的第 1、50、99 百分位，在颜色层的线性编码数值上算。rgba 是每像素四个数的浮点数组；亮度用 Rec.709 的权重。 */
export function lumaStats(rgba) {
  const n = rgba.length / 4;
  if (n === 0) return { p1: undefined, p50: undefined, p99: undefined };
  const luma = new Float32Array(n);
  for (let i = 0; i < n; i++) luma[i] = 0.2126 * rgba[i * 4] + 0.7152 * rgba[i * 4 + 1] + 0.0722 * rgba[i * 4 + 2];
  const at = (q) => Math.max(0, Math.ceil(q * n) - 1);
  if (n <= 1024) {
    luma.sort();
    return { p1: luma[at(0.01)], p50: luma[at(0.5)], p99: luma[at(0.99)] };
  }
  // 大画幅用两趟 16 位保序基数选择，O(N) 精确求出三个分位，与 Float32Array.prototype.sort 逐位一致。
  const u32 = new Uint32Array(luma.buffer);
  const hiHist = new Uint32Array(65536);
  for (let i = 0; i < n; i++) {
    const u = u32[i];
    if ((u & 0x7fffffff) > 0x7f800000) {
      luma.sort();
      return { p1: luma[at(0.01)], p50: luma[at(0.5)], p99: luma[at(0.99)] };
    }
    const k = (u & 0x80000000) ? (~u >>> 0) : (u ^ 0x80000000) >>> 0;
    hiHist[k >>> 16]++;
  }
  const need = [at(0.01), at(0.5), at(0.99)].map((rank) => ({ rank, hi: -1, offset: 0, value: 0 }));
  let acc = 0;
  for (let b = 0; b < 65536; b++) {
    const c = hiHist[b];
    if (!c) continue;
    const next = acc + c;
    for (const t of need) {
      if (t.hi === -1 && t.rank < next) {
        t.hi = b;
        t.offset = t.rank - acc;
      }
    }
    acc = next;
  }
  const uniqueHi = [...new Set(need.map((t) => t.hi))];
  const loHist = new Uint32Array(65536);
  for (const hi of uniqueHi) {
    let minLo = 65536, maxLo = -1;
    for (let i = 0; i < n; i++) {
      const u = u32[i];
      const k = (u & 0x80000000) ? (~u >>> 0) : (u ^ 0x80000000) >>> 0;
      if ((k >>> 16) === hi) {
        const lo = k & 0xffff;
        loHist[lo]++;
        if (lo < minLo) minLo = lo;
        if (lo > maxLo) maxLo = lo;
      }
    }
    for (const t of need) {
      if (t.hi !== hi) continue;
      let rem = t.offset;
      let found = minLo;
      for (let lo = minLo; lo <= maxLo; lo++) {
        const c = loHist[lo];
        if (!c) continue;
        if (rem < c) { found = lo; break; }
        rem -= c;
      }
      const k = ((hi << 16) | found) >>> 0;
      RADIX_SCRATCH_U32[0] = (k & 0x80000000) ? ((k ^ 0x80000000) >>> 0) : (~k >>> 0);
      t.value = RADIX_SCRATCH_F32[0];
    }
    loHist.fill(0, minLo, maxLo + 1);
  }
  return { p1: need[0].value, p50: need[1].value, p99: need[2].value };
}

/** 显示参考镜头的溢出和压死占比：任何一个通道的线性编码值不小于 1 算溢出，三个通道都不大于 0 算压死。 */
export function clipStats(rgba) {
  const n = rgba.length / 4;
  let high = 0, low = 0;
  for (let i = 0; i < n; i++) {
    const r = rgba[i * 4], g = rgba[i * 4 + 1], b = rgba[i * 4 + 2];
    if (r >= 1 || g >= 1 || b >= 1) high++;
    if (r <= 0 && g <= 0 && b <= 0) low++;
  }
  return { clipHigh: high / n, clipLow: low / n };
}

// 一次场景查询最多交回几项（帧源接口契约 F9）
const QUERY_MAX = 50;
// 按码点比，和 UTF-8 字节序是同一个次序。JS 的 < 按 UTF-16 码元比，会把 U+10000 起的字符（代理对，0xD800 打头）排到 U+E000 前面
const byCodePoint = (x, y) => {
  const a = [...x], b = [...y];
  for (let i = 0; i < a.length && i < b.length; i++) if (a[i] !== b[i]) return a[i].codePointAt(0) - b[i].codePointAt(0);
  return a.length - b.length;
};

/**
 * 锚点查询要答的那几个锚点。pairs 同 placeAnchors；of 是问到的实体名。只收挂在 of 里的实体上的，交回 [['实体名#锚点名', [x, y, z]]]。
 * 世界坐标原样交，不过屏幕投影：落在相机平面上的锚点照交；没问到的实体上的锚点写得对不对不管，不牵连这一次查询。
 * 问到的实体上的锚点写法不对、交了两次、坐标不是三个有限的数（xyzOf：缺一项、带空位的也算），报 contract.bad-value：是镜头或卡交错了，不是查询写错了。
 */
export function pickAnchors(pairs, of) {
  const bad = (message) => Object.assign(new Error(message), { code: 'contract.bad-value' });
  const seen = new Set(), picked = [];
  for (const [key, world] of pairs) {
    const [entity, name, ...rest] = String(key).split('#');
    if (!of.includes(entity)) continue;
    if (!name || rest.length) throw bad(`锚点 ${key} 要写成「实体名#锚点名」`);
    const at = xyzOf(world);
    if (!at) throw bad(`锚点 ${key} 的世界坐标必须是三个有限的数`);
    if (seen.has(key)) throw bad(`锚点 ${key} 交了两次`);
    seen.add(key);
    picked.push([key, at]);
  }
  return picked;
}

/**
 * 场景查询的结果（帧源接口契约 3.7 的 QueryResult），坐标都是世界坐标、米，Y 向上、地面是 y = 0。subjects 按种类：
 *   bbox3d       [[实体名, 顶点]]：at 是包围盒 [minX, minY, minZ, maxX, maxY, maxZ]，value 是它的对角线长度
 *   belowGround  [[实体名, 顶点]]：只交最低顶点低于 −tol 的实体，at 是那个顶点，value 是它陷在地面以下多深
 *   anchor       [['实体名#锚点名', [x, y, z]]]：at 是锚点的位置，value 是它到世界原点的距离
 * 「最严重」（契约 5.7 还没定排法，定在这里）：value 大的在前，一样大的按 a 的 UTF-8 字节序（就是码点序）；超过 50 项只留前 50 项，truncated 写截掉几项。
 */
export function answerQuery(kind, subjects, tol = 0) {
  const items = [];
  for (const [a, data] of subjects) {
    // 锚点的三个数按下标取，不展开（展开走迭代器）
    if (kind === 'anchor') { items.push({ a, value: Math.hypot(data[0], data[1], data[2]), at: [data[0], data[1], data[2]] }); continue; }
    const b = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
    let low = data[0];
    for (const p of data) {
      for (let i = 0; i < 3; i++) { b[i] = Math.min(b[i], p[i]); b[i + 3] = Math.max(b[i + 3], p[i]); }
      if (p[1] < low[1]) low = p;
    }
    if (kind === 'bbox3d') items.push({ a, value: Math.hypot(b[3] - b[0], b[4] - b[1], b[5] - b[2]), at: b });
    else if (low[1] < -tol) items.push({ a, value: -low[1], at: low });
  }
  // 非数和无穷进了 JSON 会变成 null
  const broken = items.find((i) => ![i.value, ...i.at].every(Number.isFinite));
  if (broken) throw new Error(`${kind} 查询里 ${broken.a} 的坐标不是有限的数`);
  items.sort((x, y) => y.value - x.value || byCodePoint(x.a, y.a));
  const cut = items.length - QUERY_MAX;
  // + 0 把 −0 归成 0
  return { kind, items: items.slice(0, QUERY_MAX).map((i) => ({ a: i.a, value: i.value + 0, unit: 'm', at: i.at.map((v) => v + 0) })), ...(cut > 0 ? { truncated: cut } : {}) };
}

// ---- 场景探针（O11）测量算式：纯数组与网格计算，供页面宿主与 Blender 宿主共用 ----
const EPS = 1e-9;
const PROJECTED_AREA_EPS = 1e-14;
const compare = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
const lerp = (a, b, t) => a.map((v, i) => v + (b[i] - v) * t);
const delta = (a, b) => Math.hypot(...a.map((v, i) => v - b[i]));
const edit = (kind, details) => ({ kind, ...details });
const bounded = (rows) => ({ items: rows.slice(0, 50), ...(rows.length > 50 && { truncated: rows.length - 50 }) });

function cut(points, side) {
  if (!points.length) return points;
  const result = [];
  let prev = points.at(-1), a = side(prev);
  for (const point of points) {
    const b = side(point);
    if ((a < 0) !== (b < 0)) result.push(lerp(prev, point, a / (a - b)));
    if (b >= 0) result.push(point);
    prev = point;
    a = b;
  }
  return result;
}

function transformPoint(m, [x, y, z]) {
  return [
    m[0] * x + m[4] * y + m[8] * z + m[12],
    m[1] * x + m[5] * y + m[9] * z + m[13],
    m[2] * x + m[6] * y + m[10] * z + m[14],
  ];
}

function nonzeroProjectedArea(poly) {
  if (poly.length < 3) return false;
  const [x, y, d] = poly[0];
  for (let i = 1; i + 1 < poly.length; i++) {
    const [bx, by, bd] = poly[i], [cx, cy, cd] = poly[i + 1];
    if (Math.abs((bx / bd - x / d) * (cy / cd - y / d) - (by / bd - y / d) * (cx / cd - x / d)) > PROJECTED_AREA_EPS) return true;
  }
  return false;
}

function cameraProbe(plan, { camera, meshes, insideTriangles = 0 }) {
  const count = plan.kind === 'probe.tri-budget';
  const { view, left, right, bottom, top } = camera;
  const low = count ? camera.near : EPS;
  const high = count ? camera.far : plan.distance ?? 1;
  const planes = [
    (p) => p[2] - low, (p) => high - p[2],
    (p) => p[0] - left * p[2], (p) => right * p[2] - p[0],
    (p) => p[1] - bottom * p[2], (p) => top * p[2] - p[1],
  ];
  let triangles = insideTriangles;
  const nearest = new Map();
  for (const { names, vertices, indices, visible } of meshes) {
    if (!visible) continue;
    const viewPoints = vertices.map((p) => { const [x, y, z] = transformPoint(view, p); return [x, y, -z]; });
    for (let i = 0; i < indices.length; i += 3) {
      const poly = planes.reduce(cut, [viewPoints[indices[i]], viewPoints[indices[i + 1]], viewPoints[indices[i + 2]]]);
      if (!nonzeroProjectedArea(poly)) continue;
      triangles++;
      if (!count) {
        const depth = Math.min(...poly.map((p) => p[2]));
        if (depth < high - 1e-7 * high) for (const name of names) nearest.set(name, Math.min(nearest.get(name) ?? Infinity, depth));
      }
    }
  }
  if (count) return edit(plan.kind, { triangles, ...(plan.limit !== undefined && { limit: plan.limit, over: triangles > plan.limit }) });
  const rows = [...nearest].map(([a, depth]) => ({ a, depth })).sort((a, b) => a.depth - b.depth || (a.a < b.a ? -1 : 1));
  return edit(plan.kind, { unit: 'm', distance: high, ...bounded(rows) });
}

function section(plan, { meshes }) {
  const axis = plan.axis ?? 'y', dim = 'xyz'.indexOf(axis), offset = plan.offset ?? 0;
  const rows = new Map();
  for (const { names, vertices, indices } of meshes) {
    for (let i = 0; i < indices.length; i += 3) {
      const points = indices.slice(i, i + 3).map((j) => vertices[j]);
      const ds = points.map((p) => p[dim] - offset);
      if (ds.every((v) => Math.abs(v) <= EPS)) continue;
      const unique = [];
      function append(p) {
        const fixed = p.map((v, j) => j === dim ? offset : v);
        if (!unique.some((q) => delta(q, fixed) <= EPS)) unique.push(fixed);
      }
      for (let j = 0; j < 3; j++) {
        const k = (j + 1) % 3;
        if (Math.abs(ds[j]) <= EPS) append(points[j]);
        if (ds[j] * ds[k] < -EPS * EPS) append(lerp(points[j], points[k], ds[j] / (ds[j] - ds[k])));
      }
      if (unique.length !== 2) continue;
      const ends = unique.sort(compare);
      for (const a of names) rows.set(JSON.stringify([a, ends]), { a, ends });
    }
  }
  const items = [...rows.values()].sort((a, b) => (a.a === b.a ? compare(a.ends[0], b.ends[0]) || compare(a.ends[1], b.ends[1]) : a.a < b.a ? -1 : 1));
  return edit(plan.kind, { unit: 'm', axis, offset, ...bounded(items) });
}

export function probeFrames(plan, f) {
  if (plan.kind === 'probe.deform') return [...new Set([plan.rest ?? 0, f])];
  if (plan.kind === 'probe.footslide') return f ? [f - 1, f] : [f];
  if (plan.kind === 'probe.joint-vel') {
    const start = Math.max(0, f - (plan.window ?? 24));
    return Array.from({ length: f - start + 1 }, (_, i) => start + i);
  }
  return [f];
}

export const poseKey = (entity, bone) => bone ? `${entity}#${bone}` : entity;

export function probeTargets(plan) {
  const targets = plan.of.map((name) => ({ name, bone: plan.bone }));
  if (plan.against) targets.push(...plan.against.map((name) => ({ name, bone: plan.againstBone })));
  return targets;
}

const lowest = (points) => points.reduce((y, p) => Math.min(y, p[1]), Infinity);
const byEntity = (meshes, name) => meshes.filter((mesh) => mesh.names.includes(name));
const angle = (a, b) => {
  const sign = a.reduce((d, v, i) => d + v * b[i], 0) < 0 ? -1 : 1;
  return 4 * Math.atan2(Math.hypot(...a.map((v, i) => v - sign * b[i])), Math.hypot(...a.map((v, i) => v + sign * b[i])));
};

export function measureProbe(plan, samples, f) {
  const sample = samples.get(f), { kind, of } = plan;
  if (kind === 'probe.ground') {
    const groups = of.map((name) => [name, byEntity(sample.meshes, name).flatMap((m) => m.vertices)]).filter(([, points]) => points.length);
    return { ...answerQuery('belowGround', groups, plan.tol), kind };
  }
  if (kind === 'probe.section') return section(plan, sample);
  if (kind === 'probe.near-clip' || kind === 'probe.tri-budget') return cameraProbe(plan, sample);

  const tol = plan.tol ?? 1e-6;
  const history = kind === 'probe.joint-vel' ? probeFrames(plan, f).map((frame) => samples.get(frame)) : null;
  const items = of.map((a) => {
    const pose = sample?.poses && Object.hasOwn(sample.poses, a) ? sample.poses[a] : undefined;
    if (kind === 'probe.deform') {
      const reference = samples.get(plan.rest ?? 0);
      const currentRoot = pose?.rootInverse, referenceRoot = Object.hasOwn(reference.poses, a) ? reference.poses[a].rootInverse : undefined;
      if (!currentRoot || !referenceRoot) return { a, unavailable: 'pose' };
      const now = byEntity(sample.meshes, a), rest = byEntity(reference.meshes, a);
      const byId = new Map(rest.map((mesh) => [mesh.id, mesh]));
      let value = 0;
      if (!now.length || now.length !== rest.length) return { a, unavailable: 'topology' };
      for (const mesh of now) {
        const ref = byId.get(mesh.id);
        if (!ref || ref.vertices.length !== mesh.vertices.length || ref.indices.length !== mesh.indices.length
          || ref.indices.some((index, i) => mesh.indices[i] !== index)) return { a, unavailable: 'topology' };
        mesh.vertices.forEach((point, i) => {
          value = Math.max(value, delta(transformPoint(currentRoot, point), transformPoint(referenceRoot, ref.vertices[i])));
        });
      }
      return { a, value };
    }
    if (kind === 'probe.footslide') {
      if (!pose) return { a, unavailable: 'pose' };
      const prev = samples.get(f - 1);
      const onGround = (s) => Math.abs(lowest(byEntity(s.meshes, a).flatMap((m) => m.vertices))) <= (plan.tol ?? 0.005);
      const grounded = onGround(sample);
      return { a, grounded, value: prev && Object.hasOwn(prev.poses, a) && grounded && onGround(prev)
        ? Math.hypot(pose.position[0] - prev.poses[a].position[0], pose.position[2] - prev.poses[a].position[2]) : null };
    }
    function speed(name) {
      if (!history.length || history.some((s) => !s?.poses || !Object.hasOwn(s.poses, name) || !s.poses[name]?.rotation)) return null;
      return history.slice(1).map((s, i) => angle(history[i].poses[name].rotation, s.poses[name].rotation));
    }
    const own = speed(poseKey(a, plan.bone)), driver = plan.against ? speed(poseKey(plan.against[0], plan.againstBone)) : null;
    if (!own) return { a, unavailable: 'pose' };
    let plateaus = 0;
    own.forEach((v, i) => { if (v <= tol && (i === 0 || own[i - 1] > tol)) plateaus++; });
    const peak = (v) => v?.length && Math.max(...v) > tol ? v.indexOf(Math.max(...v)) : null;
    const lead = peak(driver), follow = peak(own);
    return { a, value: own.at(-1) ?? null, plateaus, lagFrames: lead === null || follow === null ? null : follow - lead };
  });
  return edit(kind, { unit: kind === 'probe.joint-vel' ? 'rad/frame' : kind === 'probe.footslide' ? 'm/frame' : 'm', ...bounded(items) });
}

export function withProbeMeta(meta, probes) {
  if (!probes.length) return meta;
  return { ...meta, ext: { ...meta.ext, 'scene.probes': probes } };
}
