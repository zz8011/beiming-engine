// 北冥引擎 · angelo-job/0.2 纯函数契约：请求/响应校验、Angelo/Blender 版本探针、GLB 结构检查。
// Angelo（GPL-3.0）只经子进程 CLI 交换 JSON，本文件不含也不引用其任何源码。
// 0.2 按 Angelo 3.3.2 实测重写：离线无头没有「提示词生成」，只有类型化工具调用，所以请求是一串步骤。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import { CoreError, plainRecord, unsafeKey } from '../../kernel/errors.mjs';

export const ANGELO_JOB_FORMAT = 'angelo-job/0.2';
export const ANGELO_HANDOFF_FORMAT = 'angelo-handoff/0.1';
export const ANGELO_BACKEND_ID = 'ext.angelo';
/** Angelo 是 GPL-3.0：只能以 subprocess 隔离登记，plugin-manifest/1.0 拒收 in-process。 */
export const ANGELO_ISOLATION = Object.freeze({ id: ANGELO_BACKEND_ID, license: 'GPL-3.0-only', isolation: 'subprocess' });
/** 一次作业跑一个类型化无头会话，交出一个 .glb。 */
export const ANGELO_JOB_KIND = 'typed-session-glb';
/** 版本下限：Angelo 3.3.2 起才有 `--no-agent` 的类型化无头会话，它自带 Blender 5.3.1。同主次版本内向上兼容，不逐个小版本钉死。 */
export const ANGELO_VERSION_MIN = [3, 3, 2];
export const ANGELO_BLENDER_VERSION_MIN = [5, 3, 1];
export const ANGELO_VERSION_EXPECTED = 'Angelo 3.x（不低于 3.3.2）+ Blender 5.3.x（不低于 5.3.1）';
/**
 * 无头会话放行的工具（白名单，新工具不登记就拒）：只收不画视口、不起后台作业的类型化读写。
 * 脚本工具与引擎导出在无头会话里本就被拒，这里不放行。
 */
export const ANGELO_HEADLESS_TOOLS = Object.freeze([
  'angelo_scene_program', 'angelo_scene_settings', 'angelo_inspect_scene', 'angelo_agent_capabilities',
  'angelo_apply_batch', 'angelo_apply_recipe', 'angelo_create_cube', 'angelo_set_transform',
]);
export const MAX_STEPS = 128;
/** 整份请求序列化后的上限：规格文件与标准输入是同一份内容，超过说明跑错了任务。 */
export const MAX_SPEC_BYTES = 1024 * 1024;
/** 单个资产上限 256 MiB：再大的产出说明跑错了任务，不读进内存。 */
export const MAX_ASSET_BYTES = 256 * 1024 * 1024;

const SEMVER = /^(\d+)\.(\d+)\.(\d+)$/;
const SHA256 = /^[0-9a-f]{64}$/;
/** 与 beiming/sources/blender/host.mjs 的 ASSET_REF 同形：交接对象直接当 Blender 帧源的资产引用用。 */
export const ASSET_REF = /^asset:[a-z0-9][a-z0-9-]*@[1-9][0-9]*$/;
const NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;

const isRecord = plainRecord;
const isInt = (v, min, max) => Number.isInteger(v) && v >= min && v <= max;
const nonNegInt = v => Number.isInteger(v) && v >= 0;
const finite = v => typeof v === 'number' && Number.isFinite(v);
/** 对象数组：缺省（undefined）不在此判，调用方按「没有」处理。 */
const isRecordList = (list) => Array.isArray(list) && list.every(isRecord);
const triple = v => Array.isArray(v) && v.length === 3 && v.every(finite);

function bad(path, received, expected, code = 'INVALID_ANGELO_CONTRACT') {
  throw new CoreError({ code, path, received, expected });
}

/** 键集合必须完全一致：多一个少一个都拒，杜绝拼写错位后静默取默认值。 */
function exactKeys(obj, keys, at) {
  for (const key of Object.keys(obj)) if (unsafeKey(key) || !keys.includes(key)) bad(`${at}/${key}`, key, `仅允许 ${keys.join('、')}`);
  for (const key of keys) if (!Object.hasOwn(obj, key)) bad(`${at}/${key}`, undefined, `必填 ${key}`);
}

/** 版本文本拆成三个整数；不是 x.y.z 就是 null。 */
export const parseVersion = (text) => (typeof text === 'string' ? (text.match(SEMVER)?.slice(1).map(Number) ?? null) : null);
/** 与下限同主次版本且不低于它：5.3.2 放行，5.4.0 与 5.2.9 都拒。 */
export const versionAccepted = (min, version) => {
  const v = parseVersion(version);
  return v !== null && v[0] === min[0] && v[1] === min[1] && v[2] >= min[2];
};

export function validateAngeloJobRequest(value) {
  if (!isRecord(value)) bad('/request', value, `${ANGELO_JOB_FORMAT} 请求对象`);
  exactKeys(value, ['format', 'kind', 'steps', 'output', 'budget'], '/request');
  if (value.format !== ANGELO_JOB_FORMAT) bad('/request/format', value.format, ANGELO_JOB_FORMAT);
  if (value.kind !== ANGELO_JOB_KIND) bad('/request/kind', value.kind, ANGELO_JOB_KIND);
  if (!Array.isArray(value.steps) || value.steps.length < 1) bad('/request/steps', value.steps, `1 到 ${MAX_STEPS} 步的类型化工具调用`);
  if (value.steps.length > MAX_STEPS) bad('/request/steps', value.steps.length, `不超过 ${MAX_STEPS} 步`);
  value.steps.forEach((step, i) => {
    const at = `/request/steps/${i}`;
    if (!isRecord(step)) bad(at, step, '{ tool, arguments }');
    exactKeys(step, ['tool', 'arguments'], at);
    if (typeof step.tool !== 'string' || !ANGELO_HEADLESS_TOOLS.includes(step.tool)) bad(`${at}/tool`, step.tool, '无头会话放行的类型化工具');
    if (!isRecord(step.arguments)) bad(`${at}/arguments`, step.arguments, 'JSON 对象');
  });
  if (!isRecord(value.output) || typeof value.output.name !== 'string' || !NAME.test(value.output.name)) {
    bad('/request/output/name', value.output?.name, '小写字母、数字、连字符，1 到 64 字符');
  }
  exactKeys(value.output, ['name'], '/request/output');
  if (!isRecord(value.budget) || !isInt(value.budget.timeoutMs, 1000, 3_600_000)) bad('/request/budget/timeoutMs', value.budget?.timeoutMs, '1000 到 3600000 的整数毫秒');
  exactKeys(value.budget, ['timeoutMs'], '/request/budget');
  const bytes = Buffer.byteLength(JSON.stringify(value), 'utf8');
  if (bytes > MAX_SPEC_BYTES) bad('/request/steps', bytes, `序列化后不超过 ${MAX_SPEC_BYTES} 字节`);
  return value;
}

export function validateAngeloProbe(value) {
  if (!isRecord(value)) bad('/probe', value, '{ angeloVersion, blenderVersion }');
  exactKeys(value, ['angeloVersion', 'blenderVersion'], '/probe');
  const at = !versionAccepted(ANGELO_VERSION_MIN, value.angeloVersion) ? '/probe/angeloVersion'
    : !versionAccepted(ANGELO_BLENDER_VERSION_MIN, value.blenderVersion) ? '/probe/blenderVersion' : null;
  if (at) {
    throw new CoreError({ code: 'ENV_BACKEND_UNAVAILABLE', path: at, received: value, expected: ANGELO_VERSION_EXPECTED, message: '本机 Angelo 或其自带 Blender 的版本不在支持范围内' });
  }
  return value;
}

function validateMeta(meta) {
  if (!isRecord(meta)) bad('/result/meta', meta, '资产元数据对象');
  exactKeys(meta, ['angeloVersion', 'blenderVersion', 'unit', 'up', 'bbox', 'skeleton', 'materials'], '/result/meta');
  for (const [key, min] of [['angeloVersion', ANGELO_VERSION_MIN], ['blenderVersion', ANGELO_BLENDER_VERSION_MIN]]) {
    if (!versionAccepted(min, meta[key])) bad(`/result/meta/${key}`, meta[key], ANGELO_VERSION_EXPECTED);
  }
  if (meta.unit !== 'm' || meta.up !== 'Y') bad('/result/meta/unit', [meta.unit, meta.up], '米、Y-up');
  if (!isRecord(meta.bbox) || !triple(meta.bbox.min) || !triple(meta.bbox.max) || !meta.bbox.min.every((n, i) => n <= meta.bbox.max[i])) {
    bad('/result/meta/bbox', meta.bbox, 'min 逐轴不大于 max 的有限包围盒');
  }
  if (!isRecord(meta.skeleton) || typeof meta.skeleton.rigged !== 'boolean' || !nonNegInt(meta.skeleton.bones) || meta.skeleton.rigged !== (meta.skeleton.bones > 0)) {
    bad('/result/meta/skeleton', meta.skeleton, 'rigged 与 bones>0 一致');
  }
  if (!nonNegInt(meta.materials)) bad('/result/meta/materials', meta.materials, '非负整数');
  return { ...meta, bbox: { min: [...meta.bbox.min], max: [...meta.bbox.max] }, skeleton: { rigged: meta.skeleton.rigged, bones: meta.skeleton.bones } };
}

export function validateAngeloJobResponse(value) {
  if (!isRecord(value)) bad('/response', value, `${ANGELO_JOB_FORMAT} 响应对象`);
  exactKeys(value, ['format', 'ok', 'result'], '/response');
  if (value.format !== ANGELO_JOB_FORMAT || value.ok !== true) bad('/response/ok', [value.format, value.ok], `${ANGELO_JOB_FORMAT} 且 ok=true`);
  if (!isRecord(value.result)) bad('/response/result', value.result, '{ asset, meta }');
  exactKeys(value.result, ['asset', 'meta'], '/response/result');
  const { asset } = value.result;
  if (!isRecord(asset)) bad('/response/result/asset', asset, '{ file, sha256, bytes }');
  exactKeys(asset, ['file', 'sha256', 'bytes'], '/response/result/asset');
  if (typeof asset.file !== 'string' || !asset.file.endsWith('.glb') || !NAME.test(asset.file.slice(0, -4))) {
    bad('/response/result/asset/file', asset.file, '资产根内的 <name>.glb 相对路径');
  }
  if (typeof asset.sha256 !== 'string' || !SHA256.test(asset.sha256)) bad('/response/result/asset/sha256', asset.sha256, '64 位小写十六进制');
  if (!isInt(asset.bytes, 20, MAX_ASSET_BYTES)) bad('/response/result/asset/bytes', asset.bytes, `20 到 ${MAX_ASSET_BYTES} 的整数`);
  return { format: ANGELO_JOB_FORMAT, ok: true, result: { asset: { file: asset.file, sha256: asset.sha256, bytes: asset.bytes }, meta: validateMeta(value.result.meta) } };
}

/** GLB 2.0 的 12 字节文件头加 8 字节块头：mock 与校验共用同一份常量，夹具不落盘入库。 */
export const GLB_MAGIC = 0x46546c67;
const CHUNK_JSON = 0x4e4f534a;
/** 父链深到把调用栈撑爆的畸形资产也要以带路径的错交回，不能漏出裸 RangeError。 */
function bounded(fn, json) {
  try { return fn(json); }
  catch (error) { if (error instanceof CoreError) throw error; bad('/asset/glb', '节点层级不合法', '合法且非空的 GLB 2.0', 'INVALID_ANGELO_ASSET'); }
}

/** 节点的局部矩阵：给了 matrix 就用，否则由平移、旋转（四元数 x y z w）、缩放合成；都是 glTF 的列主序 4x4。 */
function localMatrix(node) {
  if (Array.isArray(node.matrix) && node.matrix.length === 16 && node.matrix.every(finite)) return node.matrix;
  const [tx = 0, ty = 0, tz = 0] = Array.isArray(node.translation) ? node.translation : [];
  const [qx = 0, qy = 0, qz = 0, qw = 1] = Array.isArray(node.rotation) ? node.rotation : [];
  const [sx = 1, sy = 1, sz = 1] = Array.isArray(node.scale) ? node.scale : [];
  if (![tx, ty, tz, qx, qy, qz, qw, sx, sy, sz].every(finite)) return null;
  return [
    (1 - 2 * (qy * qy + qz * qz)) * sx, (2 * (qx * qy + qz * qw)) * sx, (2 * (qx * qz - qy * qw)) * sx, 0,
    (2 * (qx * qy - qz * qw)) * sy, (1 - 2 * (qx * qx + qz * qz)) * sy, (2 * (qy * qz + qx * qw)) * sy, 0,
    (2 * (qx * qz + qy * qw)) * sz, (2 * (qy * qz - qx * qw)) * sz, (1 - 2 * (qx * qx + qy * qy)) * sz, 0,
    tx, ty, tz, 1,
  ];
}
const multiply = (a, b) => Array.from({ length: 16 }, (_, i) => {
  const row = i % 4, col = (i - row) / 4;
  return a[row] * b[col * 4] + a[row + 4] * b[col * 4 + 1] + a[row + 8] * b[col * 4 + 2] + a[row + 12] * b[col * 4 + 3];
});
const apply = (m, [x, y, z]) => [m[0] * x + m[4] * y + m[8] * z + m[12], m[1] * x + m[5] * y + m[9] * z + m[13], m[2] * x + m[6] * y + m[10] * z + m[14]];

/**
 * 场景包围盒：沿节点层级把每个网格图元的 POSITION 包围盒变换到世界坐标后取并集。
 * 只看访问器自己的 min/max 会错：对称部件常只建一半、另一半靠节点的负缩放镜像出来。
 * 没有场景根就取所有不是别人子节点的节点当根。
 */
export function glbBounds(json) {
  const fail = (why) => bad('/asset/glb', why, '合法且非空的 GLB 2.0', 'INVALID_ANGELO_ASSET');
  const nodes = Array.isArray(json.nodes) ? json.nodes : [];
  const parent = new Map();
  nodes.forEach((node, i) => (Array.isArray(node.children) ? node.children : []).forEach((child) => {
    if (!Number.isInteger(child) || child < 0 || child >= nodes.length || parent.has(child)) fail('节点层级不合法');
    parent.set(child, i);
  }));
  // 算过的节点记住结果；正在算的父链上再次遇到同一个节点才是成环
  const done = new Map();
  const visiting = new Set();
  const world = (i) => {
    if (done.has(i)) return done.get(i);
    if (visiting.has(i)) fail('节点层级成环');
    visiting.add(i);
    const local = localMatrix(nodes[i]);
    if (!local) fail('节点变换不是有限数');
    const matrix = parent.has(i) ? multiply(world(parent.get(i)), local) : local;
    visiting.delete(i);
    done.set(i, matrix);
    return matrix;
  };
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  // 每个节点都走一遍：不带网格的节点也要过层级与变换的检查
  nodes.forEach((node, i) => {
    const matrix = world(i);
    if (!Number.isInteger(node.mesh) || !Array.isArray(json.meshes[node.mesh]?.primitives)) return;
    for (const primitive of json.meshes[node.mesh].primitives) {
      const box = json.accessors[primitive.attributes.POSITION];
      for (const x of [box.min[0], box.max[0]]) for (const y of [box.min[1], box.max[1]]) for (const z of [box.min[2], box.max[2]]) {
        apply(matrix, [x, y, z]).forEach((n, axis) => { min[axis] = Math.min(min[axis], n); max[axis] = Math.max(max[axis], n); });
      }
    }
  });
  if (!min.every(finite) || !max.every(finite)) fail('没有挂在节点上的带顶点网格');
  return { min, max };
}

/**
 * 只读结构，不解码几何：魔数、版本、声明长度、首块必须是 JSON，且至少一个带顶点的网格图元和一个节点。
 * 包围盒见 glbBounds（glTF 的 Y-up 米制世界坐标）；骨骼数取全部 skin 的关节数之和。两项都来自资产自己的声明，交回时按「资产声称」对待。
 */
export function inspectGlb(bytes) {
  const fail = (why) => bad('/asset/glb', why, '合法且非空的 GLB 2.0', 'INVALID_ANGELO_ASSET');
  if (!(bytes instanceof Uint8Array) || bytes.length < 20) fail('文件不足 20 字节');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(0, true) !== GLB_MAGIC) fail('魔数不是 glTF');
  if (view.getUint32(4, true) !== 2) fail('版本不是 2.0');
  if (view.getUint32(8, true) !== bytes.length) fail('声明长度与文件不符');
  const jsonLength = view.getUint32(12, true);
  if (view.getUint32(16, true) !== CHUNK_JSON || jsonLength % 4 || 20 + jsonLength > bytes.length) fail('首块不是对齐的 JSON 块');
  let json;
  try { json = JSON.parse(new TextDecoder().decode(bytes.subarray(20, 20 + jsonLength))); } catch { fail('JSON 块解析失败'); }
  if (!isRecord(json) || json.asset?.version !== '2.0') fail('asset.version 不是 2.0');
  if (!isRecordList(json.nodes)) fail('nodes 不是对象数组');
  const count = key => (Array.isArray(json[key]) ? json[key].length : 0);
  // 资产是子进程交来的不可信输入：数组与元素逐层验明，畸形结构一律走 fail，不让 null/非对象泄成裸 TypeError
  if (json.meshes !== undefined && !isRecordList(json.meshes)) fail('meshes 不是对象数组');
  if (json.skins !== undefined && !isRecordList(json.skins)) fail('skins 不是对象数组');
  for (const mesh of json.meshes ?? []) if (mesh.primitives !== undefined && !isRecordList(mesh.primitives)) fail('meshes[].primitives 不是对象数组');
  for (const skin of json.skins ?? []) if (skin.joints !== undefined && !Array.isArray(skin.joints)) fail('skins[].joints 不是数组');
  const primitives = (json.meshes ?? []).flatMap((mesh) => mesh.primitives ?? []);
  if (primitives.length === 0 || count('nodes') === 0) fail('没有网格或节点');
  for (const primitive of primitives) {
    const box = Array.isArray(json.accessors) ? json.accessors[primitive.attributes?.POSITION] : null;
    if (!triple(box?.min) || !triple(box?.max) || !box.min.every((n, i) => n <= box.max[i])) fail('网格图元的 POSITION 访问器缺 min/max 包围盒');
  }
  const bones = (json.skins ?? []).reduce((sum, skin) => sum + (skin.joints?.length ?? 0), 0);
  return { meshes: count('meshes'), nodes: count('nodes'), materials: count('materials'), skins: count('skins'), bones, bbox: bounded(glbBounds, json) };
}
