#!/usr/bin/env node
// 北冥引擎 · 原生层 · 资产桥：GLB 二进制结构检查（Node，不依赖浏览器和 three）。
// 检查文件大小、glTF 2 头部与分块、**全部**访问器（含 TEXCOORD_n、COLOR_n、蒙皮逆绑定矩阵、morph、动画）：
// bufferView 落在 buffer 内、访问器落在自己的 bufferView 内（不是整个 BIN 块）、分量类型合法、浮点值有限；
// 索引越界、蒙皮权重和、关节号越界、逆绑定矩阵数与关节数一致、内嵌纹理、PBR 材质、
// 动画名 / 时长 / 严格递增时间 / 首尾一致（循环片段）。缺必需属性时给出带名字的说明，不抛 TypeError。
// 由 examples/raea/tools/export-kun-validate.mjs 通用化而来。
//
//   validateGLB(path, expect) → 结构摘要 { bytes, megabytes, sceneTriangles, vertices, nodes, materials, embeddedTextures,
//                                           skinnedMeshes, morphMeshes, jointCount, extensionsUsed, animations, meshBreakdown, accessorsChecked,
//                                           topology, selfIntersections?, hulls? }
//   topology 统计世界坐标三角面的顶点度、小边界环、零面积面和三角形质量。顶点按索引号区分，位置重合但索引不同的
//     顶点不合并，贴图接缝和硬边拆出的顶点也算边界；同一份网格被多个节点引用时，只依赖索引的部分只算一次。
//   selfIntersections 按节点实例拆分相互穿刺的三角形对数，仅在指定上限时输出。位置先叠加默认形变权重
//     （节点 weights 优先，其次网格 weights）；数到超过上限即停；包围盒相交的候选对或扫描比较次数超过预算时报没做完、按不合格处理。
//   hulls 列出通过检查的碰撞凸包名称、顶点数、面数和体积，仅在要求检查时输出。
//   validateGLBBuffer(buf, expect)  同上，输入是字节（测试用）
//   expect = {
//     maxBytes = 20e6        文件上限（十进制字节）
//     animated = false       true 时要求恰好一段动画，并按下列字段核对
//     clip, duration         动画名与时长（秒）
//     loop = true            每条通道首尾值一致（误差 < 1e-6）；非循环动作写 false
//     nodes = []             必须有动画通道的节点名
//     skinnedMin = 0         至少多少个蒙皮网格
//     skinnedNodes = []      必须带 skin 的节点名
//     notAnimated = []       不允许有动画通道的节点名（例如不许用整体漂浮冒充形变）
//     pbr = true             材质必须是普通 PBR（非 unlit）
//     allowExtensions = []   允许的必需扩展名（字符串数组）
//     maxSelfIntersections   穿刺三角形对数上限（非负有限数）
//     checkHulls             true 或 { maxVerts }，检查 UCX_ 碰撞凸包（默认上限 256 个顶点）：同一位置的顶点须已焊接，
//                            只有一个连通外壳；UCX_<名>_NN 的 <名> 须是文件里某个可见网格节点或模型组的名字，
//                            凸包位置只和这个节点及其子节点的范围比
//   }
//   命令行：node engine/native/bridge/validate.mjs <x.glb> [--expect '{"animated":true,"clip":"Swim"}'] [--json]
//   退出码：0 通过 · 2 用法（缺参数、文件不存在、--expect 不是 JSON）· 4 结构检查不通过
import { readFile } from 'node:fs/promises';
import { EXIT, bind, exitWith, fail, log } from '../cli.mjs';
import { defineCommand, isMain, runCli } from '../../../core/foundation/cli.mjs';
import { topologyOfParts, edgeStats, countPiercingPairs, checkHull } from './topology.mjs';

class GLBError extends Error {}
const check = (ok, message) => { if (!ok) throw new GLBError(message); };

const COMPONENTS = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT2: 4, MAT3: 9, MAT4: 16 };
const WIDTHS = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 };
const READ = { 5120: 'readInt8', 5121: 'readUInt8', 5122: 'readInt16LE', 5123: 'readUInt16LE', 5125: 'readUInt32LE', 5126: 'readFloatLE' };
const NORM = { 5120: 127, 5121: 255, 5122: 32767, 5123: 65535 };

function localMatrix(node) {
  function components(value, count) {
    check(Array.isArray(value) && value.length === count && value.every(Number.isFinite), `节点 ${node.name ?? ''} 的变换不合法`);
    return value;
  }
  if (node.matrix !== undefined) return components(node.matrix, 16);
  const [tx, ty, tz] = components(node.translation ?? [0, 0, 0], 3);
  const [x, y, z, w] = components(node.rotation ?? [0, 0, 0, 1], 4);
  const [sx, sy, sz] = components(node.scale ?? [1, 1, 1], 3);
  return [
    sx * (1 - 2 * (y*y + z*z)), sx * 2 * (x*y + z*w), sx * 2 * (x*z - y*w), 0,
    sy * 2 * (x*y - z*w), sy * (1 - 2 * (x*x + z*z)), sy * 2 * (y*z + x*w), 0,
    sz * 2 * (x*z + y*w), sz * 2 * (y*z - x*w), sz * (1 - 2 * (x*x + y*y)), 0,
    tx, ty, tz, 1,
  ];
}

function multiply(parent, local) {
  const world = new Float64Array(16);
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) {
    for (let k = 0; k < 4; k++) world[4 * c + r] += parent[4 * k + r] * local[4 * c + k];
  }
  return world;
}

function sceneInstances(gltf, checkHulls) {
  const nodes = gltf.nodes ?? [], meshes = [], hulls = [], otherVisible = [];
  const scene = gltf.scenes?.[gltf.scene];
  check(gltf.scene === undefined || scene, `默认场景 ${gltf.scene} 不存在`);
  const activeRoots = new Set(scene?.nodes);
  const wholeFile = !scene || checkHulls;
  const roots = [...activeRoots];
  if (wholeFile) {
    const children = new Set();
    for (const n of nodes) for (const child of n.children ?? []) children.add(child);
    // 默认场景始终按同一顺序求和，检查文件里的凸包时再追加其余根节点。
    for (const id of nodes.keys()) if (!children.has(id) && !activeRoots.has(id)) roots.push(id);
  }
  const seen = new Set();
  const stack = roots.reverse().map(id => ({ id, active: !scene, visible: true, names: [] }));
  while (stack.length) {
    const { id, parent, active, visible, names: above } = stack.pop(), node = nodes[id];
    check(node && !seen.has(id), `场景节点 ${id} 不存在或被重复引用`);
    seen.add(id);
    const local = localMatrix(node), world = parent ? multiply(parent, local) : local;
    const inScene = active || activeRoots.has(id);
    const shown = visible && node.extensions?.KHR_node_visibility?.visible !== false;
    // 凸包按名字找所属模型，模型组的范围包含其全部子节点，所以每个实例记下自己和所有祖先的名字。
    const names = node.name === undefined ? above : [...above, node.name];
    const instance = { node, world, mesh: gltf.meshes?.[node.mesh], visible: shown, names };
    if (node.name?.startsWith('UCX_')) {
      if (checkHulls) hulls.push(instance);
    } else if (node.mesh !== undefined) {
      if (inScene) meshes.push(instance);
      else if (shown) otherVisible.push(instance);
    }
    const children = node.children ?? [];
    for (let i = children.length - 1; i >= 0; i--) stack.push({ id: children[i], parent: world, active: inScene, visible: shown, names });
  }
  check(!wholeFile || seen.size === nodes.length, '场景树含环');
  return { meshes, hulls, otherVisible };
}

const emptyBox = () => [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
function includeVertices(box, positions, indices) {
  for (const v of indices) for (let k = 0; k < 3; k++) {
    box[k] = Math.min(box[k], positions[3 * v + k]);
    box[k + 3] = Math.max(box[k + 3], positions[3 * v + k]);
  }
  return box;
}

// 默认形变：位置加上各形变目标的 POSITION 乘以默认权重（节点 weights 优先，其次网格 weights）。
function morphed(node, mesh, p, values) {
  const src = values(p.attributes.POSITION), weights = node.weights ?? mesh.weights ?? [];
  check(Array.isArray(weights) && weights.every(Number.isFinite), `节点 ${node.name ?? ''} 的形变权重不合法`);
  const active = (p.targets ?? []).flatMap((t, i) => (weights[i] && t.POSITION !== undefined ? [[weights[i], t.POSITION]] : []));
  if (!active.length) return src;
  const out = Float64Array.from(src);
  for (const [w, ai] of active) {
    const d = values(ai);
    check(d.length === out.length, `节点 ${node.name ?? ''} 的形变目标 POSITION 不是 VEC3`);
    for (let i = 0; i < out.length; i++) out[i] += w * d[i];
  }
  return out;
}

function flatten(instances, values, { trackInstances = false, visibleBoxes, morph = false } = {}) {
  let coords = 0, corners = 0;
  for (const { mesh } of instances) for (const p of mesh.primitives) {
    const size = values(p.attributes.POSITION).length;
    coords += size;
    corners += p.indices === undefined ? size / 3 : values(p.indices).length;
  }
  const positions = new Float64Array(coords), indices = new Uint32Array(corners);
  const triInstance = trackInstances ? new Uint32Array(corners / 3) : undefined;
  let offset = 0, corner = 0;
  for (const [instance, { node, mesh, world: m, visible, names }] of instances.entries()) {
    const start = corner;
    for (const p of mesh.primitives) {
      const src = morph ? morphed(node, mesh, p, values) : values(p.attributes.POSITION), base = offset / 3;
      for (let i = 0; i < src.length; i += 3) {
        const x = src[i], y = src[i + 1], z = src[i + 2];
        for (let k = 0; k < 3; k++) positions[offset++] = m[k] * x + m[4 + k] * y + m[8 + k] * z + m[12 + k];
      }
      if (p.indices === undefined) {
        for (let v = 0; v < src.length / 3; v++) indices[corner++] = base + v;
      } else {
        for (const v of values(p.indices)) indices[corner++] = base + v;
      }
    }
    triInstance?.fill(instance, start / 3, corner / 3);
    if (visibleBoxes && visible && start < corner) for (const name of names) {
      const box = visibleBoxes.get(name) ?? emptyBox();
      visibleBoxes.set(name, includeVertices(box, positions, indices.subarray(start, corner)));
    }
  }
  return { positions, indices, triInstance };
}

// 逐图元统计拓扑：世界坐标按图元临时变换，只依赖索引的边统计按索引访问器缓存，共享网格的多个实例复用。
function sceneTopology(instances, values) {
  const shared = new Map();
  let scratch = new Float64Array(0);
  function* parts() {
    for (const { mesh, world: m } of instances) for (const p of mesh.primitives) {
      const src = values(p.attributes.POSITION);
      if (scratch.length < src.length) scratch = new Float64Array(src.length);
      for (let i = 0; i < src.length; i += 3) {
        const x = src[i], y = src[i + 1], z = src[i + 2];
        for (let k = 0; k < 3; k++) scratch[i + k] = m[k] * x + m[4 + k] * y + m[8 + k] * z + m[12 + k];
      }
      const key = p.indices ?? `unindexed ${src.length}`;
      if (!shared.has(key)) {
        const indices = p.indices === undefined ? new Uint32Array(src.length / 3).map((_, v) => v) : values(p.indices);
        shared.set(key, { indices, edges: edgeStats(indices) });
      }
      yield { positions: scratch, ...shared.get(key) };
    }
  }
  return topologyOfParts(parts());
}

function validateHulls(instances, values, maxVerts, visibleBoxes, gltf) {
  check(instances.length, '缺 UCX_ 凸包节点');
  const groups = new Map();
  const owners = instances.map(({ node: { name } }) => {
    const match = /^UCX_(.+)_(0[1-9]|[1-9]\d+)$/.exec(name);
    check(match, `${name}：凸包名不合规，应为 UCX_<名>_01、_02……`);
    const [, owner, serial] = match;
    if (!groups.has(owner)) groups.set(owner, new Set());
    const group = groups.get(owner);
    check(!group.has(serial), `UCX_${owner}：序号重复 ${serial}`);
    group.add(serial);
    return owner;
  });
  for (const [owner, group] of groups) for (let i = 1; i <= group.size; i++) {
    const serial = String(i).padStart(2, '0');
    check(group.has(serial), `UCX_${owner}：序号缺 ${serial}`);
  }
  return instances.map((instance, i) => {
    const { node, mesh } = instance, { name } = node, owner = owners[i];
    check(mesh?.primitives.length === 1, `${name}：凸包必须是单个三角图元`);
    check(node.extras?.collider === true, `${name}：缺 extras.collider=true`);
    check(node.extras?.outline === false, `${name}：缺 extras.outline=false`);
    check(node.extensions?.KHR_node_visibility?.visible === false, `${name}：缺 extensions.KHR_node_visibility.visible=false`);
    check(Array.isArray(gltf.extensionsUsed) && gltf.extensionsUsed.includes('KHR_node_visibility'), `${name}：缺 extensionsUsed.KHR_node_visibility`);
    check(!gltf.extensionsRequired?.includes('KHR_node_visibility'), `${name}：KHR_node_visibility 只能列在 extensionsUsed`);
    const { positions, indices } = flatten([instance], values);
    let shape;
    try { shape = checkHull({ name, positions, indices, maxVerts }); }
    catch (e) { throw new GLBError(`${name}：${e.message}`); }
    const target = visibleBoxes.get(owner);
    check(target, `${name}：找不到所属模型 ${owner}（文件里没有这个名字的可见网格节点或模型组）`);
    const box = includeVertices(emptyBox(), positions, indices);
    const tol = Math.max(1e-6 * Math.hypot(box[3] - box[0], box[4] - box[1], box[5] - box[2]), 1e-9);
    for (let k = 0; k < 3; k++) check(box[k] - tol <= target[k + 3] && box[k + 3] + tol >= target[k], `${name}：和 ${owner} 不挨着（单位或变换错了？）`);
    return { name, ...shape };
  });
}

export async function validateGLB(path, expect = {}) {
  let file;
  try { file = await readFile(path); } catch (e) { throw new GLBError(`读不了 ${path}：${e.code || e.message}`); }
  return validateGLBBuffer(file, expect);
}

export function validateGLBBuffer(file, { maxBytes = 20_000_000, animated = false, clip, duration, loop = true, nodes = [], skinnedMin = 0, skinnedNodes = [], notAnimated = [], pbr = true, allowExtensions = [], maxSelfIntersections, checkHulls } = {}) {
  check(maxSelfIntersections === undefined || (Number.isFinite(maxSelfIntersections) && maxSelfIntersections >= 0), 'maxSelfIntersections 必须是非负数');
  check(checkHulls === undefined || checkHulls === true || (checkHulls !== null && typeof checkHulls === 'object' && !Array.isArray(checkHulls)
    && Object.hasOwn(checkHulls, 'maxVerts') && Object.keys(checkHulls).length === 1
    && Number.isInteger(checkHulls.maxVerts) && checkHulls.maxVerts >= 4), 'checkHulls 必须是 true 或 { maxVerts }');
  check(file.length < maxBytes, `文件 ${file.length} 字节，超过上限 ${maxBytes}`);
  check(file.length >= 20, '文件太短，不是 GLB');
  check(file.readUInt32LE(0) === 0x46546c67, '不是二进制 glTF（GLB 魔数不对）');
  check(file.readUInt32LE(4) === 2, `glTF 版本是 ${file.readUInt32LE(4)}，要求 2`);
  check(file.readUInt32LE(8) === file.length, '头部记录的长度与文件长度不符（文件被截断？）');
  let gltf, binary;
  for (let offset = 12; offset < file.length;) {
    check(offset + 8 <= file.length, '分块头越界');
    const length = file.readUInt32LE(offset), type = file.readUInt32LE(offset + 4);
    check(offset + 8 + length <= file.length, '分块长度越界');
    const chunk = file.subarray(offset + 8, offset + 8 + length);
    if (type === 0x4e4f534a) { try { gltf = JSON.parse(chunk.toString()); } catch (e) { throw new GLBError(`JSON 分块不是合法 JSON：${e.message}`); } }
    if (type === 0x004e4942) binary = chunk;
    offset += length + 8;
  }
  check(gltf, '缺 JSON 分块');
  check(Array.isArray(allowExtensions) && allowExtensions.every(ext => typeof ext === 'string'), 'allowExtensions 必须是扩展名的字符串数组');
  const required = gltf.extensionsRequired;
  const unsupported = allowExtensions.length ? required?.filter(ext => !allowExtensions.includes(ext)) : required;
  check(!unsupported?.length, `用了必需扩展 ${unsupported?.join('、')}（原生端不保证支持压缩 / 厂商扩展）`);
  const accessors = gltf.accessors || [], views = gltf.bufferViews || [];
  check(!(gltf.buffers || []).some(b => b.uri), '有外部 buffer（GLB 应自包含）');
  const bufLen = binary?.length ?? 0;
  views.forEach((v, i) => {
    check(v.buffer === 0, `bufferView ${i} 不在内嵌 BIN 里`);
    check((v.byteOffset || 0) + v.byteLength <= bufLen, `bufferView ${i} 越出 BIN 块（${(v.byteOffset || 0) + v.byteLength} > ${bufLen}）`);
  });

  // 逐个访问器：落在自己的 bufferView 内、分量类型合法、浮点值有限
  const cache = new Map();
  const values = i => {
    if (cache.has(i)) return cache.get(i);
    const a = accessors[i];
    check(a, `访问器 ${i} 不存在`);
    const n = COMPONENTS[a.type], width = WIDTHS[a.componentType];
    check(n && width, `访问器 ${i} 的类型 ${a.type} / 分量 ${a.componentType} 不合法`);
    check(!a.sparse, `访问器 ${i} 是 sparse（不支持）`);
    check(Number.isInteger(a.count) && a.count >= 0, `访问器 ${i} 的 count 不合法`);
    const out = new Float64Array(a.count * n);
    if (a.bufferView === undefined) { cache.set(i, out); return out; }   // 规范允许：全 0
    const view = views[a.bufferView];
    check(view, `访问器 ${i} 指向不存在的 bufferView ${a.bufferView}`);
    const elem = n * width, stride = view.byteStride || elem;
    check(stride >= elem, `访问器 ${i} 的 byteStride ${stride} 小于元素大小 ${elem}`);
    const off = a.byteOffset || 0;
    check(a.count === 0 || off + (a.count - 1) * stride + elem <= view.byteLength, `访问器 ${i} 越出自己的 bufferView ${a.bufferView}（需要 ${off + (a.count - 1) * stride + elem} 字节，view 只有 ${view.byteLength}）`);
    const start = (view.byteOffset || 0) + off;
    for (let row = 0; row < a.count; row++) for (let k = 0; k < n; k++) {
      const value = binary[READ[a.componentType]](start + row * stride + k * width);
      check(Number.isFinite(value), `访问器 ${i}（${a.name || a.type}）第 ${row} 项不是有限数`);
      out[row * n + k] = a.normalized ? Math.max(value / NORM[a.componentType], -1) : value;
    }
    cache.set(i, out);
    return out;
  };
  for (let i = 0; i < accessors.length; i++) values(i);

  const meshName = (node, mi) => node?.name || gltf.meshes[mi]?.name || `mesh ${mi}`;
  let sceneTriangles = 0, vertices = 0, skinnedMeshes = 0, morphMeshes = 0;
  const meshBreakdown = [];
  for (const node of gltf.nodes || []) if (node.mesh !== undefined) {
    let triangles = 0;
    const mesh = gltf.meshes[node.mesh];
    check(mesh, `节点 ${node.name} 指向不存在的网格 ${node.mesh}`);
    for (const p of mesh.primitives) {
      const label = meshName(node, node.mesh);
      check((p.mode ?? 4) === 4, `${label}：只支持三角形图元（mode 4）`);
      check(p.attributes?.POSITION !== undefined, `${label}：缺 POSITION 属性`);
      check(accessors[p.attributes.POSITION]?.type === 'VEC3', `${label}：POSITION 必须是 VEC3`);
      const count = accessors[p.attributes.POSITION].count;
      for (const [attr, ai] of Object.entries(p.attributes)) check(accessors[ai]?.count === count, `${label}：属性 ${attr} 的顶点数 ${accessors[ai]?.count} 与 POSITION 的 ${count} 不符`);
      vertices += count;
      let corners = count;
      if (p.indices !== undefined) {
        const a = accessors[p.indices];
        check(a?.type === 'SCALAR' && [5121, 5123, 5125].includes(a.componentType) && !a.normalized, `${label}：索引必须是无符号整数标量`);
        const indices = values(p.indices);
        for (const ix of indices) check(ix < count, `${label}：索引 ${ix} 越界（只有 ${count} 个顶点）`);
        corners = indices.length;
      }
      check(corners % 3 === 0, `${label}：三角图元的顶点引用数必须是 3 的倍数`);
      triangles += corners / 3;
      if (node.skin !== undefined) {
        const skin = gltf.skins?.[node.skin];
        check(skin, `${label}：指向不存在的 skin ${node.skin}`);
        check(p.attributes.WEIGHTS_0 !== undefined && p.attributes.JOINTS_0 !== undefined, `${label}：蒙皮网格缺 WEIGHTS_0 / JOINTS_0`);
        const w = values(p.attributes.WEIGHTS_0), j = values(p.attributes.JOINTS_0);
        for (let v = 0; v < count; v++) {
          check(Math.abs(w[v * 4] + w[v * 4 + 1] + w[v * 4 + 2] + w[v * 4 + 3] - 1) < 2e-3, `${label}：第 ${v} 个顶点的蒙皮权重和不是 1`);
          for (let k = 0; k < 4; k++) check(j[v * 4 + k] < skin.joints.length, `${label}：第 ${v} 个顶点引用了不存在的关节 ${j[v * 4 + k]}`);
        }
      }
      for (const t of p.targets || []) for (const [attr, ai] of Object.entries(t)) check(accessors[ai]?.count === count, `${label}：morph 属性 ${attr} 顶点数不符`);
    }
    sceneTriangles += triangles;
    if (node.skin !== undefined) skinnedMeshes++;
    if (mesh.primitives.some(p => p.targets?.length)) morphMeshes++;
    meshBreakdown.push({ name: node.name, triangles });
  }
  for (const [si, skin] of (gltf.skins || []).entries()) {
    for (const j of skin.joints) check(gltf.nodes?.[j], `skin ${si} 引用了不存在的节点 ${j}`);
    if (skin.inverseBindMatrices !== undefined) {
      const a = accessors[skin.inverseBindMatrices];
      check(a?.type === 'MAT4', `skin ${si} 的逆绑定矩阵不是 MAT4`);
      check(a.count === skin.joints.length, `skin ${si}：逆绑定矩阵 ${a.count} 个，关节 ${skin.joints.length} 个`);
    }
  }
  const animations = (gltf.animations || []).map((a, ai) => {
    let dur = 0, maxLoopError = 0;
    const paths = {}, targets = [];
    for (const c of a.channels) {
      const s = a.samplers[c.sampler];
      check(s, `动画 ${a.name || ai} 的通道引用了不存在的 sampler`);
      check(gltf.nodes?.[c.target.node], `动画 ${a.name || ai} 的通道指向不存在的节点 ${c.target.node}`);
      const times = values(s.input), data = values(s.output);
      check(times.length > 0 && times[0] === 0, `动画 ${a.name || ai}：时间要从 0 开始`);
      for (let i = 1; i < times.length; i++) check(times[i] > times[i - 1], `动画 ${a.name || ai}：时间不是严格递增`);
      dur = Math.max(dur, times[times.length - 1]);
      const width = data.length / times.length;
      for (let k = 0; k < width; k++) maxLoopError = Math.max(maxLoopError, Math.abs(data[k] - data[data.length - width + k]));
      paths[c.target.path] = (paths[c.target.path] || 0) + 1;
      targets.push({ name: gltf.nodes[c.target.node].name, path: c.target.path, keys: times.length, interpolation: s.interpolation || 'LINEAR' });
    }
    if (loop) check(maxLoopError < 1e-6, `动画 ${a.name || ai} 首尾值不一致（${maxLoopError}）：循环动作的最后一帧要回到第一帧`);
    return { name: a.name, duration: dur, channels: a.channels.length, paths, maxLoopError, targets };
  });
  if (pbr) for (const material of gltf.materials || []) {
    check(material.pbrMetallicRoughness, `材质 ${material.name} 不是普通 PBR`);
    check(!material.extensions?.KHR_materials_unlit, `材质 ${material.name} 是 unlit`);
  }
  for (const image of gltf.images || []) check(image.bufferView !== undefined && !image.uri, `贴图 ${image.name || ''} 没有内嵌（GLB 要自包含）`);
  if (animated) {
    check(animations.length === 1, `要求恰好一段动画，实际 ${animations.length} 段`);
    if (clip !== undefined) check(animations[0].name === clip, `动画名是 ${animations[0].name}，要求 ${clip}`);
    if (duration !== undefined) check(animations[0].duration === duration, `动画时长 ${animations[0].duration}，要求 ${duration}`);
    check(skinnedMeshes >= skinnedMin, `蒙皮网格 ${skinnedMeshes} 个，要求至少 ${skinnedMin}`);
    const names = animations[0].targets.map(t => t.name);
    for (const n of nodes) check(names.includes(n), `缺节点 ${n} 的动画通道`);
    for (const n of skinnedNodes) check((gltf.nodes || []).some(x => x.name === n && x.skin !== undefined), `节点 ${n} 没有蒙皮`);
    for (const n of notAnimated) check(!names.includes(n), `节点 ${n} 不允许有动画通道`);
  }
  const { meshes, hulls, otherVisible } = sceneInstances(gltf, checkHulls);
  const visibleBoxes = checkHulls ? new Map() : undefined;
  // 凸包定位只需要可见范围，自交才需要整份世界坐标，两者都没要求时不展开整个场景。
  if (visibleBoxes) flatten(meshes, values, { visibleBoxes });
  const summary = { bytes: file.length, megabytes: file.length / 1e6, sceneTriangles, vertices, nodes: gltf.nodes?.length || 0, materials: gltf.materials?.length || 0, embeddedTextures: gltf.images?.length || 0, skinnedMeshes, morphMeshes, jointCount: gltf.skins?.[0]?.joints.length || 0, extensionsUsed: gltf.extensionsUsed || [], animations, meshBreakdown, accessorsChecked: accessors.length, topology: sceneTopology(meshes, values) };
  if (maxSelfIntersections !== undefined) {
    const geometry = flatten(meshes, values, { trackInstances: true, morph: true });
    try { summary.selfIntersections = countPiercingPairs({ ...geometry, limit: maxSelfIntersections }); }
    catch (e) { throw /^自交检查没做完/.test(e.message) ? new GLBError(e.message) : e; }
    check(summary.selfIntersections.total <= maxSelfIntersections, `自交 ${summary.selfIntersections.total} 对，超过上限 ${maxSelfIntersections}`);
  }
  if (checkHulls) {
    for (const instance of otherVisible) flatten([instance], values, { visibleBoxes });
    summary.hulls = validateHulls(hulls, values, checkHulls.maxVerts, visibleBoxes, gltf);
  }
  return summary;
}

export const command = defineCommand({
  name: 'native:validate',
  summary: 'GLB 二进制结构检查（不依赖浏览器和 three）',
  usage: ["node engine/native/bridge/validate.mjs <x.glb> [--expect '<JSON>'] [--json]"],
  description: '--expect 支持 animated、clip、duration、loop、nodes、skinnedMin、skinnedNodes、notAnimated、pbr、maxBytes、allowExtensions、maxSelfIntersections、checkHulls。摘要含 topology 四项拓扑指标（按索引统计，位置重合但索引不同的顶点不合并）。指定自交上限时按默认形变后的位置输出 selfIntersections 对数，超过上限即停并报不合格，候选对超出扫描预算时报自交检查没做完、同样不合格。要求检查凸包时输出 hulls 形状摘要：凸包须已焊接同位置顶点、只有一个外壳，UCX_<名>_NN 的 <名> 须对应文件里的可见网格节点或模型组。',
  positionals: [{ name: 'glb', label: '<x.glb>', describe: '要检查的 GLB 文件' }],
  options: { expect: { type: 'string', arg: '<JSON>', describe: '结构期望（JSON），例 \'{"animated":true,"clip":"Swim"}\'' } },
  exitCodes: { 0: '通过', 2: '用法错误（缺参数、文件不存在、--expect 不是 JSON）', 4: '结构检查不通过' },
  async run(ctx) {
    bind(ctx);
    const file = ctx.args.glb;
    let expect = {};
    if (ctx.opts.expect) { try { expect = JSON.parse(ctx.opts.expect); } catch (e) { throw fail(EXIT.USAGE, 'bad-value', `--expect 不是合法 JSON：${e.message}`, '例：--expect \'{"animated":true,"clip":"Idle"}\''); } }
    let summary;
    try { summary = await validateGLB(file, expect); }
    catch (e) {
      if (/读不了/.test(e.message)) throw fail(EXIT.USAGE, 'no-file', e.message, '确认文件路径（相对当前目录）');
      throw fail(EXIT.CONTRACT, 'glb', `${file} 结构检查不通过：${e.message}`, '修好导出脚本或模型后重导');
    }
    log(JSON.stringify(summary, null, 2));
    log(`通过：${summary.sceneTriangles} 三角面，${summary.accessorsChecked} 个访问器，${summary.animations.length} 段动画`);
    return { data: summary };
  },
});

if (isMain(import.meta.url)) await exitWith(runCli(command));
