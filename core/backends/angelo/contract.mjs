// 北冥引擎 · angelo-job/0.1 纯函数契约：请求/响应校验、Angelo/Blender 版本探针、GLB 结构检查。
// Angelo 2.4.0（call-me-sensei-app/angelo，GPL-3.0）只经子进程 CLI 交换 JSON，本文件不含也不引用其任何源码。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import { CoreError, plainRecord, unsafeKey } from '../../kernel/errors.mjs';

export const ANGELO_JOB_FORMAT = 'angelo-job/0.1';
export const ANGELO_HANDOFF_FORMAT = 'angelo-handoff/0.1';
export const ANGELO_BACKEND_ID = 'ext.angelo';
/** Angelo 2.4.0 是 GPL-3.0：只能以 subprocess 隔离登记，plugin-manifest/1.0 拒收 in-process。 */
export const ANGELO_ISOLATION = Object.freeze({ id: ANGELO_BACKEND_ID, license: 'GPL-3.0-only', isolation: 'subprocess' });
/** Angelo 2.4.0 钉在 Blender 5.3.1 上：主次版本不同即拒，不猜 ABI。 */
export const ANGELO_VERSION = '2.4.0';
export const ANGELO_BLENDER_VERSION = '5.3.1';
/** 单个资产上限 256 MiB：再大的产出说明跑错了任务，不读进内存。 */
export const MAX_ASSET_BYTES = 256 * 1024 * 1024;
export const MAX_PROMPT_CHARS = 2000;

const SEMVER = /^\d+\.\d+\.\d+$/;
const SHA256 = /^[0-9a-f]{64}$/;
/** 与 beiming/sources/blender/host.mjs 的 ASSET_REF 同形：交接对象直接当 Blender 帧源的资产引用用。 */
export const ASSET_REF = /^asset:[a-z0-9][a-z0-9-]*@[1-9][0-9]*$/;
const REL_GLB = /^[A-Za-z0-9][A-Za-z0-9._-]*(\/[A-Za-z0-9][A-Za-z0-9._-]*)*\.glb$/;

const isRecord = v => plainRecord(v);
const isInt = (v, min, max) => Number.isInteger(v) && v >= min && v <= max;
const nonNegInt = v => Number.isInteger(v) && v >= 0;
const finite = v => typeof v === 'number' && Number.isFinite(v);
const triple = v => Array.isArray(v) && v.length === 3 && v.every(finite);

function bad(path, received, expected, code = 'INVALID_ANGELO_CONTRACT') {
  throw new CoreError({ code, path, received, expected });
}

/** 键集合必须完全一致：多一个少一个都拒，杜绝拼写错位后静默取默认值。 */
function exactKeys(obj, keys, at) {
  for (const key of Object.keys(obj)) if (unsafeKey(key) || !keys.includes(key)) bad(`${at}/${key}`, key, `仅允许 ${keys.join('、')}`);
  for (const key of keys) if (!Object.hasOwn(obj, key)) bad(`${at}/${key}`, undefined, `必填 ${key}`);
}

export function validateAngeloJobRequest(value) {
  if (!isRecord(value)) bad('/request', value, 'angelo-job/0.1 请求对象');
  exactKeys(value, ['format', 'kind', 'prompt', 'seed', 'output', 'budget'], '/request');
  if (value.format !== ANGELO_JOB_FORMAT) bad('/request/format', value.format, ANGELO_JOB_FORMAT);
  if (value.kind !== 'anime-character-glb') bad('/request/kind', value.kind, 'anime-character-glb');
  if (typeof value.prompt !== 'string' || !value.prompt.trim() || value.prompt.length > MAX_PROMPT_CHARS) {
    bad('/request/prompt', typeof value.prompt, `1 到 ${MAX_PROMPT_CHARS} 字符的非空文本`);
  }
  if (!isInt(value.seed, 0, 2 ** 31 - 1)) bad('/request/seed', value.seed, '0 到 2^31-1 的整数');
  if (!isRecord(value.output) || typeof value.output.name !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(value.output.name)) {
    bad('/request/output/name', value.output?.name, '小写字母、数字、连字符，1 到 64 字符');
  }
  if (!isRecord(value.output.bbox) || !triple(value.output.bbox.min) || !triple(value.output.bbox.max)) {
    bad('/request/output/bbox', value.output?.bbox, 'min/max 各三个有限数的目标包围盒（米）');
  }
  exactKeys(value.output, ['name', 'bbox'], '/request/output');
  if (!isRecord(value.budget) || !isInt(value.budget.timeoutMs, 1000, 3_600_000)) bad('/request/budget/timeoutMs', value.budget?.timeoutMs, '1000 到 3600000 的整数毫秒');
  exactKeys(value.budget, ['timeoutMs'], '/request/budget');
  return value;
}

export function validateAngeloProbe(value) {
  if (!isRecord(value)) bad('/probe', value, '{ angeloVersion, blenderVersion }');
  exactKeys(value, ['angeloVersion', 'blenderVersion'], '/probe');
  const mismatched = value.angeloVersion !== ANGELO_VERSION || !SEMVER.test(value.blenderVersion) || value.blenderVersion !== ANGELO_BLENDER_VERSION;
  if (mismatched) {
    throw new CoreError({ code: 'ENV_BACKEND_UNAVAILABLE', path: value.angeloVersion === ANGELO_VERSION ? '/probe/blenderVersion' : '/probe/angeloVersion', received: value, expected: `Angelo ${ANGELO_VERSION} + Blender ${ANGELO_BLENDER_VERSION}`, message: `Angelo ${ANGELO_VERSION} 钉在 Blender ${ANGELO_BLENDER_VERSION}，本机版本不符` });
  }
  return value;
}

function validateMeta(meta) {
  if (!isRecord(meta)) bad('/result/meta', meta, '资产元数据对象');
  exactKeys(meta, ['angeloVersion', 'blenderVersion', 'unit', 'up', 'bbox', 'skeleton', 'materials'], '/result/meta');
  // 跳过探针（probeFirst: false）或畸形元数据都从这里挡：声明成别的版本不得进交接对象
  for (const key of ['angeloVersion', 'blenderVersion']) {
    if (meta[key] !== (key === 'angeloVersion' ? ANGELO_VERSION : ANGELO_BLENDER_VERSION)) bad(`/result/meta/${key}`, meta[key], key === 'angeloVersion' ? ANGELO_VERSION : ANGELO_BLENDER_VERSION);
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
  if (!isRecord(value)) bad('/response', value, 'angelo-job/0.1 响应对象');
  exactKeys(value, ['format', 'ok', 'result'], '/response');
  if (value.format !== ANGELO_JOB_FORMAT || value.ok !== true) bad('/response/ok', [value.format, value.ok], `${ANGELO_JOB_FORMAT} 且 ok=true`);
  if (!isRecord(value.result)) bad('/response/result', value.result, '{ asset, meta }');
  exactKeys(value.result, ['asset', 'meta'], '/response/result');
  const { asset } = value.result;
  if (!isRecord(asset)) bad('/response/result/asset', asset, '{ file, sha256, bytes }');
  exactKeys(asset, ['file', 'sha256', 'bytes'], '/response/result/asset');
  if (typeof asset.file !== 'string' || !REL_GLB.test(asset.file)) bad('/response/result/asset/file', asset.file, '资产根内的相对 .glb 路径（不含 ..、盘符、反斜杠）');
  if (typeof asset.sha256 !== 'string' || !SHA256.test(asset.sha256)) bad('/response/result/asset/sha256', asset.sha256, '64 位小写十六进制');
  if (!isInt(asset.bytes, 20, MAX_ASSET_BYTES)) bad('/response/result/asset/bytes', asset.bytes, `20 到 ${MAX_ASSET_BYTES} 的整数`);
  return { format: ANGELO_JOB_FORMAT, ok: true, result: { asset: { file: asset.file, sha256: asset.sha256, bytes: asset.bytes }, meta: validateMeta(value.result.meta) } };
}

/** GLB 2.0 的 12 字节文件头加 8 字节块头：mock 与校验共用同一份常量，夹具不落盘入库。 */
export const GLB_MAGIC = 0x46546c67;
const CHUNK_JSON = 0x4e4f534a;

/** 只读结构，不解码几何：魔数、版本、声明长度、首块必须是 JSON，且至少一个网格一个节点。 */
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
  const count = key => (Array.isArray(json[key]) ? json[key].length : 0);
  if (count('meshes') === 0 || count('nodes') === 0) fail('没有网格或节点');
  return { meshes: count('meshes'), nodes: count('nodes'), materials: count('materials'), skins: count('skins') };
}
