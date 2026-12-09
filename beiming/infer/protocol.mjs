// 异步推理协议：infer-job/0.1 与 infer-lock/0.1 的运行时严格校验、请求键派生与内容锁核验。
// 条文在 beiming/kernel/contracts/infer/CONTRACT.md，测试用契约正反例核对协议的值域与结构。
import { createHash } from 'node:crypto';
import { canonicalJson } from '../jobs/cache.mjs';
import { badValue, digestMismatch, InferError } from './errors.mjs';

export const INFER_JOB_FORMAT = 'infer-job/0.1';
export const INFER_LOCK_FORMAT = 'infer-lock/0.1';
export const INFER_TASKS = Object.freeze(['image-gen', 'video-gen', 'audio-tts', 'audio-sfx', 'denoise', 'upscale', 'vlm-qa', 'llm-plan']);
export const INFER_DETERMINISM = Object.freeze(['hash-same-machine', 'tolerance']);
// 与账本 poolUsage.unit 同一张表（beiming/jobs/ledger.mjs 的 POOL_USAGE_UNITS）；两边不许各自加。
export const INFER_USAGE_UNITS = Object.freeze(['gpu-sec', 'npu-sec', 'vpu-sec', 'encode-sec', 'image', 'audio-sec', 'video-sec', 'token']);

const CAS_URI = /^cas:\/\/sha256\/([a-f0-9]{64})$/;
const CAS_REF_URI = /^cas:\/\/sha256\/[a-f0-9]{64}$/;
const ARTIFACT_URI = /^(cas:\/\/sha256\/[a-f0-9]{64}|file:\/\/\S+)$/;
const EXT_KEY = /^[a-z][a-z0-9-]*\.[A-Za-z0-9_.-]+$/;
const CREATED_AT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;

const isPlainObject = (value) => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
};
const is = (pattern) => (value) => typeof value === 'string' && pattern.test(value);
const nonEmpty = (value) => typeof value === 'string' && value !== '';
const isSafe = (value) => Number.isSafeInteger(value) && value >= 0;
const isAmount = (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const inList = (list) => (value) => list.includes(value);
const isExt = (value) => isPlainObject(value) && Object.keys(value).every((key) => EXT_KEY.test(key));

// 规格的三种节点：叶子（check 加值域说明）、嵌套对象（fields）、数组（items）；opt 包一层表示可选。
const leaf = (check, desc) => ({ check, desc });
const fields = (spec) => ({ fields: spec });
const list = (items, desc, minItems = 0) => ({ items, desc, minItems });
const opt = (rule) => ({ ...rule, optional: true });

const digest = leaf(is(/^sha256:[a-f0-9]{64}$/), '必须是 sha256: 加 64 位小写十六进制');
const modelId = leaf(is(/^[A-Za-z0-9][A-Za-z0-9._:/@-]*$/), '必须是非空的模型名（字母、数字与 ._:/@-）');
const role = leaf(is(/^[a-z][a-z0-9-]*$/), '必须是小写字母开头的字母数字连字符串');
const mime = opt(leaf(is(/^[^\s/]+\/[^\s]+$/), '必须是 type/subtype 形式的 MIME'));
const bytes = leaf(isSafe, '必须是非负安全整数');
const amount = leaf(isAmount, '必须是非负有限数');
const ext = opt(leaf(isExt, '的键必须带点分前缀（如 vendor.key）'));
// 结构定义 3.3 的 ArtifactRef 收 cas:// 与 file://；3.7 的输出引用只收 cas://
const ARTIFACT_SPEC = { uri: leaf(is(ARTIFACT_URI), '必须是 cas://sha256/<64hex> 或 file:// 引用'), bytes, mime };
const CAS_REF_SPEC = { uri: leaf(is(CAS_REF_URI), '必须是 cas://sha256/<64hex>'), bytes, mime };
const JOB_SPEC = {
  format: leaf((value) => value === INFER_JOB_FORMAT, `必须是 ${INFER_JOB_FORMAT}`),
  idempotencyKey: opt(digest),
  task: leaf(inList(INFER_TASKS), `必须是 ${INFER_TASKS.join('、')} 之一`),
  model: fields({ id: modelId, digest }),
  determinism: leaf(inList(INFER_DETERMINISM), `必须是 ${INFER_DETERMINISM.join('、')} 之一`),
  seed: opt(bytes),
  params: leaf(isPlainObject, '必须是普通对象'),
  inputs: opt(list({ role, ref: fields(ARTIFACT_SPEC) }, '每项必须是 { role, ref } 的数组')),
  budget: fields({
    maxWallMs: leaf((value) => Number.isSafeInteger(value) && value >= 1, '必须是正安全整数'),
    maxCostUnits: opt(amount),
  }),
  ext,
};
const LOCK_SPEC = {
  format: leaf((value) => value === INFER_LOCK_FORMAT, `必须是 ${INFER_LOCK_FORMAT}`),
  requestKey: digest,
  modelId,
  modelDigest: digest,
  weightsSha256: opt(digest),
  seed: opt(bytes),
  executor: fields({
    adapter: leaf(is(/^[A-Za-z0-9][A-Za-z0-9._-]*$/), '必须是字母数字与 ._- 组成的适配器标识'),
    accelClass: leaf(nonEmpty, '必须是非空字符串'),
    driverFingerprint: leaf(nonEmpty, '必须是非空字符串'),
  }),
  outputs: list({ role, ref: fields(CAS_REF_SPEC) }, '至少 1 项，每项是 { role, ref } 的数组', 1),
  usage: fields({
    wallMs: amount,
    unit: leaf(inList(INFER_USAGE_UNITS), `必须是 ${INFER_USAGE_UNITS.join('、')} 之一`),
    quantity: amount,
    cacheHit: leaf((value) => typeof value === 'boolean', '必须是布尔值'),
  }),
  createdAt: leaf(is(CREATED_AT), '必须是 UTC 的 ISO-8601 时刻（YYYY-MM-DDTHH:MM:SS[.sss]Z）'),
  ext,
};

// 一个对象对照一份规格：没定义的键报 contract.unknown-key，值不合值域或缺必填键报 contract.bad-value，消息带字段路径。
function shape(obj, spec, at) {
  if (!isPlainObject(obj)) throw badValue(`${at} 必须是普通对象。`);
  for (const key of Object.keys(obj)) {
    const rule = spec[key];
    if (!rule) throw new InferError('contract.unknown-key', `${at} 出现了契约没定义的键 ${key}。`, { hint: '只保留 CONTRACT.md 第 3 节列出的键，私有扩展放进 ext。' });
    if (rule.fields) shape(obj[key], rule.fields, `${at}.${key}`);
    else if (rule.items) {
      if (!Array.isArray(obj[key]) || obj[key].length < rule.minItems) throw badValue(`${at}.${key} ${rule.desc}。`);
      obj[key].forEach((item, index) => shape(item, rule.items, `${at}.${key}[${index}]`));
    } else if (!rule.check(obj[key])) throw badValue(`${at}.${key} ${rule.desc}。`);
  }
  for (const [key, rule] of Object.entries(spec)) {
    if (!rule.optional && !Object.hasOwn(obj, key)) throw badValue(`${at} 缺少必填键 ${key}。`);
  }
}

const need = (ok, invariant, message, hint = '') => {
  if (!ok) throw badValue(`${invariant}：${message}`, hint);
};

// 5.3 file:// 引用：主机段只认空串或 localhost；路径逐段解码后不得是 . 或 ..，也不得含反斜杠或空字节。
function fileUriProblems(uri) {
  const rest = uri.slice('file://'.length);
  const slash = rest.indexOf('/');
  const host = slash < 0 ? rest : rest.slice(0, slash);
  const problems = [];
  if (host !== '' && host.toLowerCase() !== 'localhost') problems.push(`带主机段 ${host}（UNC）`);
  const query = rest.search(/[?#]/);
  const path = slash < 0 ? '' : (query < 0 ? rest : rest.slice(0, query)).slice(slash);
  for (const raw of path.split('/')) {
    let segment;
    try {
      segment = decodeURIComponent(raw);
    } catch {
      problems.push(`路径段 ${raw} 解不开`);
      continue;
    }
    if (segment === '.' || segment === '..') problems.push(`路径含 ${segment} 段`);
    if (/[/\\\0]/.test(segment)) problems.push('路径段解码后含斜杠、反斜杠或空字节');
  }
  return problems;
}
const duplicates = (values) => values.filter((value, index) => values.indexOf(value) !== index);

/** 严格校验一个推理作业：结构（3.1 到 3.4）加 IJ1 到 IJ3。合法返回原对象，否则抛 contract.bad-value / contract.unknown-key。 */
export function validateInferJob(job) {
  shape(job, JOB_SPEC, '作业');
  computeInferKey(job); // 语义字段写不成规范化 JSON 的作业没有请求键
  (job.inputs ?? []).forEach((input, index) => {
    if (input.ref.uri.startsWith('file://')) {
      const problems = fileUriProblems(input.ref.uri);
      need(problems.length === 0, 'IJ1', `inputs[${index}].ref.uri ${problems.join('、')}。`);
    }
  });
  const repeated = duplicates((job.inputs ?? []).map((input) => input.role));
  need(repeated.length === 0, 'IJ3', `inputs 里 role 重复：${repeated.join('、')}。`);
  if (job.idempotencyKey !== undefined) need(job.idempotencyKey === computeInferKey(job), 'IJ2', 'idempotencyKey 与按 5.1 派生的请求键不一致。');
  return job;
}

/** 严格校验一把内容锁：结构（3.5 到 3.8）加 IL1 到 IL3。合法返回原对象。 */
export function validateInferLock(lock) {
  shape(lock, LOCK_SPEC, '内容锁');
  const repeated = duplicates(lock.outputs.map((output) => output.role));
  need(repeated.length === 0, 'IL1', `outputs 里 role 重复：${repeated.join('、')}。`);
  need(!lock.usage.cacheHit || (lock.usage.wallMs === 0 && lock.usage.quantity === 0), 'IL2', 'usage.cacheHit 为 true 时 wallMs 与 quantity 必须都是 0。');
  const ms = Date.parse(lock.createdAt);
  const withoutMillis = (text) => text.replace(/\.\d{1,3}Z$/, 'Z');
  need(!Number.isNaN(ms) && withoutMillis(new Date(ms).toISOString()) === withoutMillis(lock.createdAt), 'IL3', `createdAt 不是真实存在的时刻：${lock.createdAt}。`);
  return lock;
}

/** 5.1 请求键：对 { task, model, determinism, seed, params, inputs } 的规范化 JSON 算 sha256；seed 缺省 null，inputs 缺省 []。 */
export function computeInferKey(job) {
  let text;
  try {
    text = canonicalJson({ task: job?.task, model: job?.model, determinism: job?.determinism, seed: job?.seed ?? null, params: job?.params, inputs: job?.inputs ?? [] });
  } catch (error) {
    throw badValue(`作业的语义字段写不成规范化 JSON：${error.message}`);
  }
  return `sha256:${createHash('sha256').update(text, 'utf8').digest('hex')}`;
}

/** cas://sha256/<64hex> 取出 64 位十六进制；不是这种引用返回 null。 */
export const parseCasUri = (uri) => (typeof uri === 'string' ? CAS_URI.exec(uri)?.[1] ?? null : null);
export const sha256Hex = (bytes) => createHash('sha256').update(bytes).digest('hex');

/**
 * 核对一把内容锁与实际产出：按 role 配对，逐项比 cas://sha256 摘要与字节数，多出的 role 也算不符。
 * strictLock 为 true 时有不符即抛 contract.infer-digest-mismatch；否则只返回 { matched, mismatches }。
 */
export function verifyInferLock(lock, actualOutputs, { strictLock = true } = {}) {
  validateInferLock(lock);
  if (!Array.isArray(actualOutputs) || actualOutputs.length === 0) throw badValue('actualOutputs 必须是非空数组，每项 { role, ref }。');
  const actual = new Map();
  for (const output of actualOutputs) {
    const ref = output?.ref;
    if (!isPlainObject(output) || !nonEmpty(output.role) || !isPlainObject(ref) || !CAS_REF_URI.test(ref.uri) || !isSafe(ref.bytes) || actual.has(output.role)) {
      throw badValue(`actualOutputs 里的 ${output?.role ?? '?'} 不是 { role, ref: { uri: cas://sha256/…, bytes } }，或 role 重复。`);
    }
    actual.set(output.role, ref);
  }
  const mismatches = [];
  for (const { role, ref } of lock.outputs) {
    const got = actual.get(role);
    if (!got) mismatches.push({ role, field: 'missing', expected: ref, actual: null });
    else if (got.uri !== ref.uri) mismatches.push({ role, field: 'uri', expected: ref.uri, actual: got.uri });
    else if (got.bytes !== ref.bytes) mismatches.push({ role, field: 'bytes', expected: ref.bytes, actual: got.bytes });
  }
  for (const [role, ref] of actual) if (!lock.outputs.some((output) => output.role === role)) mismatches.push({ role, field: 'extra', expected: null, actual: ref });
  if (strictLock && mismatches.length) {
    throw digestMismatch(`推理产出与内容锁不符：${mismatches.map((m) => `${m.role}（${m.field}）`).join('、')}。`, '同一请求键的产出变了：模型或驱动版本可能变了，或缓存文件坏了；确认无误后删掉这把锁再跑。');
  }
  return { matched: mismatches.length === 0, mismatches };
}
