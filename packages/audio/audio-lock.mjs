// 北冥引擎 · 确定性音频资产锁（audio.lock.json，beiming.audio-lock/1）。
// 仅依赖 Node 标准库与 Rank-0 原子写（core/foundation/atomic-fs.mjs），严格遵循 Rank-2 单向 DAG，不直读 process.env。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { atomicWriteFileSync } from '../../core/foundation/atomic-fs.mjs';

export const AUDIO_LOCK_SCHEMA = 'beiming.audio-lock/1';
export const POLICY_REAL_FIRST = 'real_first';
export const POLICY_GPU_BNE_FIRST = 'gpu_bne_first';
export const VALID_POLICIES = Object.freeze([POLICY_REAL_FIRST, POLICY_GPU_BNE_FIRST]);
export const VALID_TIERS = Object.freeze([
  'tier0_lock',
  'tier1_byo',
  'tier1_bne',
  'tier2_freesound',
  'tier3_procedural',
]);
export const ALLOWED_LICENSES = Object.freeze([
  'cc0',
  'byo-commercial',
  'owner-confirmed',
  'procedural-generated',
  'mit',
  'apache-2.0',
]);
// #286 红线：严格拦截非商用音频生成权重，永不放行进生产链或锁文件。
export const BLOCKED_NON_COMMERCIAL_MODELS = Object.freeze([
  'tangoflux',
  'hunyuanvideo-foley',
  'thinksound',
  'mmaudio',
]);

const ALLOWED_META_KEYS = new Set([
  'norm_cat', 'source_root', 'bne_asset', 'seed', 'sr', 'generator',
  'tags', 'category', 'title', 'author', 'attribution', 'duration_s',
]);
const HEX64_RE = /^[0-9a-f]{64}$/;
const WIN_DRIVE_RE = /^[A-Za-z]:/;
const PRIV_IP_RE = /(?<![0-9.])(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|127\.\d{1,3}\.\d{1,3}\.\d{1,3}|169\.254\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3})(?![0-9.])/;
const SENSITIVE_RE = /(?:\/\/[^\s/@]+@|(?:\\\\|(?<!:)\/\/)[^\s/\\]+[/\\]|\b(?:f[cd][0-9a-f]{2}|fe[89ab][0-9a-f]):[0-9a-f:]+|\/(?:home|Users|tmp)\/|[A-Za-z]:[/\\]|\/mnt\/data\d+\/|api[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret|secret[_-]?key|\b(?:token|secret|password|passwd|authorization)\b)/i;
const BLOCKED_MODEL_RE = new RegExp(`(?:^|[^a-z0-9])(?:${BLOCKED_NON_COMMERCIAL_MODELS.join('|')})(?:$|[^a-z0-9])`, 'i');

export class AudioLockError extends Error {
  constructor(message, code = 'AUDIO_LOCK_INVALID') {
    super(message);
    this.name = 'AudioLockError';
    this.code = code;
  }
}

function hasSensitiveText(text) {
  if (typeof text !== 'string') return false;
  if (PRIV_IP_RE.test(text) || SENSITIVE_RE.test(text)) return true;
  const home = os.homedir();
  return Boolean(home && home.length > 3 && text.includes(home));
}

export function assertCommercialSafeProvenance(value, context = 'audio') {
  const checkStr = s => {
    if (typeof s === 'string' && BLOCKED_MODEL_RE.test(s)) {
      throw new AudioLockError(
        `${context} 命中被禁用的非商用音频模型来源（#286 红线）：${s}`,
        'AUDIO_LICENSE_REJECTED',
      );
    }
  };
  if (typeof value === 'string') {
    checkStr(value);
  } else if (Array.isArray(value)) {
    for (const item of value) assertCommercialSafeProvenance(item, context);
  } else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      checkStr(k);
      assertCommercialSafeProvenance(v, context);
    }
  }
}

export function validateRelPath(raw) {
  if (typeof raw !== 'string') {
    throw new AudioLockError(`锁内缓存路径须为字符串：${String(raw)}`, 'AUDIO_LOCK_TRAVERSAL');
  }
  const normalized = raw.replaceAll('\\', '/').trim();
  const parts = normalized.split('/').filter(Boolean);
  if (
    !normalized
    || normalized.includes('\0')
    || normalized.startsWith('/')
    || WIN_DRIVE_RE.test(normalized)
    || !parts.length
    || parts.some(seg => seg === '.' || seg === '..')
  ) {
    throw new AudioLockError(`锁内缓存路径非法或含路径穿越：${raw}`, 'AUDIO_LOCK_TRAVERSAL');
  }
  return parts.join('/');
}

// 等价 Python Path.resolve()（非 strict）：逐级回溯最近存在祖先取 realpath 并拼回剩余段，悬空 symlink 也展开目标。
function resolveReal(absPath) {
  let cur = absPath;
  let rest = [];
  let hops = 0;
  for (;;) {
    let stat = null;
    try { stat = fs.lstatSync(cur); } catch { /* 尚未创建的尾段 */ }
    if (stat && !stat.isSymbolicLink()) return path.join(fs.realpathSync(cur), ...rest);
    if (stat) {
      if (++hops > 40) throw new AudioLockError(`符号链接层数过深或成环：${absPath}`, 'AUDIO_LOCK_TRAVERSAL');
      cur = path.join(path.resolve(fs.realpathSync(path.dirname(cur)), fs.readlinkSync(cur)), ...rest);
      rest = [];
    } else if (cur === path.dirname(cur)) {
      return path.join(cur, ...rest);
    } else {
      rest.unshift(path.basename(cur));
      cur = path.dirname(cur);
    }
  }
}

export function safeUnderDir(baseDir, relPath) {
  const rel = validateRelPath(relPath);
  const realBase = resolveReal(path.resolve(baseDir));
  const realCand = resolveReal(path.resolve(realBase, rel));
  const diff = path.relative(realBase, realCand);
  if (!diff || diff === '..' || diff.startsWith(`..${path.sep}`) || path.isAbsolute(diff)) {
    throw new AudioLockError(`路径越界或经符号链接逃逸目录：${relPath}`, 'AUDIO_LOCK_TRAVERSAL');
  }
  return realCand;
}

export function sha256File(filePath) {
  const hash = createHash('sha256');
  const buf = fs.readFileSync(filePath);
  hash.update(buf);
  return hash.digest('hex');
}

function sanitizeMeta(raw) {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new AudioLockError('锁条目 meta 须为对象');
  }
  assertCommercialSafeProvenance(raw, 'audio.lock meta');
  const out = {};
  for (const key of Object.keys(raw).sort()) {
    if (!ALLOWED_META_KEYS.has(key)) continue;
    const val = raw[key];
    if (typeof val === 'string') {
      if (hasSensitiveText(val)) throw new AudioLockError(`锁条目 meta.${key} 含敏感信息或本机路径`);
      out[key] = val;
    } else if (typeof val === 'number') {
      if (!Number.isFinite(val)) throw new AudioLockError(`锁条目 meta.${key} 须为有限数`);
      out[key] = val;
    } else if (typeof val === 'boolean') {
      out[key] = val;
    } else if (key === 'tags' && Array.isArray(val)) {
      out.tags = val.filter(x => typeof x === 'string' && !hasSensitiveText(x));
    } else if (Array.isArray(val) && val.every(x => typeof x === 'string' && !hasSensitiveText(x))) {
      out[key] = [...val];
    }
  }
  return out;
}

export function normalizeSourceMetadata(sourceId, meta) {
  if (typeof sourceId !== 'string' || !sourceId.trim() || hasSensitiveText(sourceId)) {
    throw new AudioLockError('锁条目 source_id 非法或含敏感信息');
  }
  return { sourceId: sourceId.trim(), meta: Object.freeze(sanitizeMeta(meta)) };
}

export function validateLockEntry(entry, cueId = '') {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    throw new AudioLockError(`锁条目 ${cueId} 须为对象`);
  }
  assertCommercialSafeProvenance(entry, `锁条目 ${cueId}`);
  const rel = validateRelPath(entry.cache_path);
  const sha = typeof entry.sha256 === 'string' ? entry.sha256.toLowerCase() : '';
  if (!HEX64_RE.test(sha)) {
    throw new AudioLockError(`锁条目 ${cueId} sha256 非法：${String(entry.sha256)}`);
  }
  if (typeof entry.tier !== 'string' || !VALID_TIERS.includes(entry.tier)) {
    throw new AudioLockError(`锁条目 ${cueId} tier 非法：${String(entry.tier)}`);
  }
  const { sourceId, meta } = normalizeSourceMetadata(entry.source_id, entry.meta);
  const lic = typeof entry.license === 'string' ? entry.license.trim().toLowerCase() : '';
  if (!ALLOWED_LICENSES.includes(lic)) {
    throw new AudioLockError(`锁条目 ${cueId} 许可不在白名单：${String(entry.license)}`, 'AUDIO_LICENSE_REJECTED');
  }
  const pol = entry.policy;
  if (typeof pol !== 'string' || !VALID_POLICIES.includes(pol)) {
    throw new AudioLockError(`锁条目 ${cueId} policy 非法：${String(pol)}`);
  }
  const dur = entry.duration_s ?? 0;
  if (typeof dur !== 'number' || !Number.isFinite(dur) || dur < 0) {
    throw new AudioLockError(`锁条目 ${cueId} duration_s 非法：${String(dur)}`);
  }
  return Object.freeze({
    cache_path: rel,
    sha256: sha,
    tier: entry.tier,
    source_id: sourceId,
    license: lic,
    policy: pol,
    duration_s: Number(dur.toFixed(6)),
    meta,
  });
}

export function validateAudioLock(doc) {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    throw new AudioLockError('audio.lock.json 根节点须为对象');
  }
  if (doc.schema !== AUDIO_LOCK_SCHEMA) {
    throw new AudioLockError(`audio.lock.json schema 不匹配（期望 ${AUDIO_LOCK_SCHEMA}）`);
  }
  const policy = doc.policy ?? POLICY_REAL_FIRST;
  if (typeof policy !== 'string' || !VALID_POLICIES.includes(policy)) {
    throw new AudioLockError(`audio.lock.json policy 非法：${String(policy)}`);
  }
  if (!doc.entries || typeof doc.entries !== 'object' || Array.isArray(doc.entries)) {
    throw new AudioLockError('audio.lock.json entries 须为对象');
  }
  // null 原型累加器：杜绝 cue_id === '__proto__' 触发原型 setter 吞键/污染原型，保证 saveAudioLock 不丢条目。
  const entries = Object.create(null);
  for (const cid of Object.keys(doc.entries).sort()) {
    if (!cid.trim() || hasSensitiveText(cid)) {
      throw new AudioLockError(`audio.lock.json cue_id 非法或含敏感信息：${cid}`);
    }
    entries[cid] = validateLockEntry(doc.entries[cid], cid);
  }
  return Object.freeze({ schema: AUDIO_LOCK_SCHEMA, policy, entries: Object.freeze(entries) });
}

export function loadAudioLock(lockPath) {
  if (!fs.existsSync(lockPath)) {
    throw new AudioLockError(`找不到音频资产锁：${path.basename(String(lockPath))}`, 'AUDIO_LOCK_MISSING');
  }
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  } catch (err) {
    throw new AudioLockError(`无法解析音频资产锁：${err.message}`);
  }
  return validateAudioLock(parsed);
}

export function saveAudioLock(lockPath, doc) {
  const clean = validateAudioLock(doc);
  const sortedEntries = Object.fromEntries(
    Object.keys(clean.entries).sort().map(k => [k, clean.entries[k]]),
  );
  const payload = JSON.stringify({ schema: clean.schema, policy: clean.policy, entries: sortedEntries }, null, 2) + '\n';
  atomicWriteFileSync(lockPath, payload, { mkdir: true });
  return path.resolve(lockPath);
}

export function verifyLockEntry(entry, baseDir) {
  const clean = validateLockEntry(entry);
  const fullPath = safeUnderDir(baseDir, clean.cache_path);
  let stat;
  try {
    stat = fs.statSync(fullPath);
  } catch {
    throw new AudioLockError(`锁引用缓存文件缺失：${clean.cache_path}`, 'AUDIO_LOCK_MISSING');
  }
  if (!stat.isFile() || stat.size <= 0) {
    throw new AudioLockError(`锁引用缓存文件为空或非普通文件：${clean.cache_path}`, 'AUDIO_LOCK_MISSING');
  }
  const actual = sha256File(fullPath);
  if (actual !== clean.sha256) {
    throw new AudioLockError(
      `锁缓存 sha256 不匹配：${clean.cache_path}（期望 ${clean.sha256.slice(0, 12)}，实际 ${actual.slice(0, 12)}）`,
      'AUDIO_LOCK_DIGEST_MISMATCH',
    );
  }
  return { fullPath, entry: clean };
}

function normalizeCueTags(tags) {
  if (!Array.isArray(tags)) return [];
  const seen = new Set();
  for (const tag of tags) {
    const clean = String(tag).trim().toLowerCase();
    if (clean) seen.add(clean);
  }
  return [...seen].sort();
}

export function computeCueKey({ query = '', cueId = null, category = '', tags = [], seed = 0, durationS = 1.0, sampleRate = 48000 } = {}) {
  if (!Number.isSafeInteger(seed)) throw new RangeError(`seed 须为安全整数：${String(seed)}`);
  if (cueId !== null && cueId !== undefined) {
    if (typeof cueId !== 'string' || !cueId.trim()) throw new RangeError('cueId 须为非空字符串');
    const trimmed = cueId.trim();
    if (hasSensitiveText(trimmed)) {
      return 'cue_' + createHash('sha256').update(trimmed, 'utf8').digest('hex').slice(0, 16);
    }
    return trimmed;
  }
  const fields = [
    String(query).trim().toLowerCase(),
    String(category || '').trim().toLowerCase(),
    String(seed),
    formatDuration(durationS),
    String(sampleRate),
  ];
  const normalizedTags = normalizeCueTags(tags);
  // 序列化对齐 Python resolve_sfx.py::_cue_key：无 tags 时整数时长保留 .0、含 '|' 走 json.dumps(ensure_ascii=False) 的 ", " 分隔数组；
  // 有 tags 时沿用「含分隔符即走 JSON 数组序列化」规则，兼顾既有无 tags 锁键兼容与零拼接碰撞。
  let raw;
  if (normalizedTags.length === 0) {
    raw = fields.slice(0, 2).some(v => v.includes('|'))
      ? `[${fields.map(v => JSON.stringify(v)).join(', ')}]`
      : fields.join('|');
  } else {
    const useJson = fields.some(v => v.includes('|'))
      || fields[0].startsWith('[')
      || normalizedTags.some(t => t.includes('|') || t.includes(','));
    raw = useJson
      ? `[${fields.map(v => JSON.stringify(v)).join(', ')}, [${normalizedTags.map(v => JSON.stringify(v)).join(', ')}]]`
      : `${fields.join('|')}|tags=${normalizedTags.join(',')}`;
  }
  return 'cue_' + createHash('sha256').update(raw, 'utf8').digest('hex').slice(0, 16);
}

function formatDuration(d) {
  if (typeof d !== 'number' || !Number.isFinite(d)) throw new RangeError(`durationS 须为有限数：${String(d)}`);
  const a = Math.abs(d);
  let digits = a.toFixed(4);
  const t = a * 32;
  if (Number.isInteger(t) && t % 4 === 1) digits = digits.slice(0, -1) + String(+digits.at(-1) - 1); // 恰为半值：toFixed 进位，Python 取偶
  const n = Number(digits);
  const body = n >= 1e16 ? n.toExponential() : String(n);
  return (d < 0 || Object.is(d, -0) ? '-' : '') + (/[.e]/.test(body) ? body : body + '.0');
}
