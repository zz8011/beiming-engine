// SPDX-License-Identifier: MIT
import { SECRET_KEY, redactJsonText, redactText } from '../foundation/redact-json.mjs';

const row = (code, httpStatus, exitCode, legacyCode) => Object.freeze({ code, httpStatus, exitCode, legacyCode });
export const CANONICAL_ERROR_TABLE = Object.freeze(Object.fromEntries([
  row('INVALID_ARGUMENT', 400, 2, 'contract.bad-value'),
  row('UNKNOWN_FIELD', 400, 2, 'usage.bad-argument'),
  row('INVALID_SHADOWED_PARAM', 422, 4, 'contract.shadowed-param'),
  row('INVALID_UNKNOWN_ASSET_REF', 422, 4, 'contract.unknown-asset-ref'),
  row('AUTH_MISSING', 401, 4, 'auth.policy-denied'),
  row('AUTH_INVALID_TOKEN', 401, 4, 'auth.policy-denied'),
  row('AUTH_SCOPE_DENIED', 403, 4, 'auth.policy-denied'),
  row('AUTH_SPEND_APPROVAL_REQUIRED', 403, 4, 'auth.spend-approval-required'),
  row('CAPABILITY_UNSUPPORTED', 422, 4, 'contract.capability-unsupported'),
  row('VERIFY_ASSET_DIGEST_MISMATCH', 422, 4, 'contract.asset-digest-mismatch'),
  row('VERIFY_DIGEST_MISMATCH', 422, 4, 'contract.asset-digest-mismatch'),
  row('VERIFY_LAYER_A_LINT_FAILED', 422, 4, 'contract.layer-a-lint-failed'),
  row('PREVISWORLD_L3_HERO_I2V_FORBIDDEN', 422, 4, 'contract.previsworld-l3-hero-i2v-forbidden'),
  row('RETAKE_BUDGET_EXCEEDED', 422, 4, 'contract.retake-budget-exceeded'),
  row('ENV_BACKEND_MISSING', 503, 3, 'env.backend-missing'),
  row('ENV_BACKEND_UNAVAILABLE', 503, 3, 'env.backend-unavailable'),
  row('ENV_HARDWARE_INSUFFICIENT', 503, 3, 'env.hardware-insufficient'),
  row('CONFLICT_REV', 409, 5, 'contract.asset-conflict'),
  row('CONFLICT_LEASE_STALE', 409, 5, 'busy.lease-fenced'),
  row('TIMEOUT_LEASE_EXPIRED', 504, 124, 'busy.lease-expired'),
  row('INTERNAL_BUG', 500, 1, 'internal.bug'),
  row('INVALID_*', 400, 2, 'contract.bad-value'),
  row('DIRECTORSPEC_*', 400, 2, 'contract.bad-value'),
  row('ENV_*', 503, 3, 'env.*'),
  row('VERIFY_*', 422, 4, 'verify.*'),
  row('TIMEOUT_*', 504, 124, 'busy.lease-expired'),
].map(entry => [entry.code, entry])));

export function mapCanonicalErrorCode(code) {
  if (typeof code === 'string' && !code.includes('*') && Object.hasOwn(CANONICAL_ERROR_TABLE, code)) return CANONICAL_ERROR_TABLE[code];
  const match = typeof code === 'string' && /^(INVALID|DIRECTORSPEC|ENV|VERIFY|TIMEOUT)_([A-Z0-9]+(?:_[A-Z0-9]+)*)$/.exec(code);
  if (!match) return CANONICAL_ERROR_TABLE.INTERNAL_BUG;
  const family = CANONICAL_ERROR_TABLE[`${match[1]}_*`];
  return row(code, family.httpStatus, family.exitCode, family.legacyCode.replace('*', match[2].toLowerCase().replaceAll('_', '-')));
}

// 多个鉴权码共用的旧码只携带策略拒绝信息，反向采用 403 的代表项。
const legacyCodes = new Map(Object.values(CANONICAL_ERROR_TABLE).filter(entry => !entry.code.endsWith('*')).map(entry => [entry.legacyCode, entry.code]));
export function mapLegacyErrorCode(legacyCode) {
  const code = legacyCodes.get(legacyCode);
  if (code) return CANONICAL_ERROR_TABLE[code];
  const match = typeof legacyCode === 'string' && /^(env|verify)\.([a-z0-9]+(?:-[a-z0-9]+)*)$/.exec(legacyCode);
  if (!match) return CANONICAL_ERROR_TABLE.INTERNAL_BUG;
  return mapCanonicalErrorCode(`${match[1]}_${match[2].replaceAll('-', '_')}`.toUpperCase());
}

export function levenshtein(a, b) {
  const left = Array.from(a), right = Array.from(b);
  const costs = Array.from({ length: right.length + 1 }, (_, i) => i);
  for (let i = 1; i <= left.length; i++) {
    let diagonal = costs[0];
    costs[0] = i;
    for (let j = 1; j <= right.length; j++) {
      const above = costs[j];
      costs[j] = Math.min(above + 1, costs[j - 1] + 1, diagonal + Number(left[i - 1] !== right[j - 1]));
      diagonal = above;
    }
  }
  return costs[right.length];
}

export function suggestField(unknownKey, allowedKeys) {
  const keys = Array.from(allowedKeys);
  if (unknownKey.toLowerCase() === 'framerate' && keys.includes('fps')) return 'fps';
  let best = null, distance = Infinity;
  for (const key of keys) {
    if (Math.abs(key.length - unknownKey.length) > 3) continue;
    const cost = levenshtein(unknownKey.toLowerCase(), key.toLowerCase());
    if (cost < distance && cost <= Math.max(2, Math.ceil(key.length / 3))) {
      distance = cost;
      best = key;
    }
  }
  return best;
}

export const unsafeKey = key => key === '__proto__' || key === 'constructor' || key === 'prototype';
export const pointer = (path, key) => `${path}/${String(key).replaceAll('~', '~0').replaceAll('/', '~1')}`;
export const plainRecord = value => value !== null && typeof value === 'object' && [null, Object.prototype].includes(Object.getPrototypeOf(value));
const masked = '[已脱敏]';
const authHeader = /auth[-_]?header/i;
const sensitiveKey = key => SECRET_KEY.test(key) || authHeader.test(key);
function isSensitivePath(pointerPath) {
  return pointerPath.split('/').some(segment => sensitiveKey(segment.replaceAll('~1', '/').replaceAll('~0', '~')));
}

const keySuffixChar = code => (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 45 || code === 95;
const blankChar = code => code === 32 || code === 9;

/**
 * 纯文本 `authHeader…: 值` 脱敏：确定性 O(n) 线性扫描，键后缀与空白长度不设上限。
 * 正则只定位定长关键字，游标单调前进；不匹配时停在失配位置继续搜索，每个字符至多访问两次，无回溯。
 */
function redactAuthHeaderLines(text) {
  const finder = /auth[-_]?header/gi;
  let out = '', copied = 0, match;
  while ((match = finder.exec(text)) !== null) {
    const start = match.index;
    let i = start + match[0].length;
    while (i < text.length && keySuffixChar(text.charCodeAt(i))) i++;
    while (i < text.length && blankChar(text.charCodeAt(i))) i++;
    if (text[i] !== '=' && text[i] !== ':') {
      finder.lastIndex = i === start ? i + 1 : i;
      continue;
    }
    i++;
    while (i < text.length && blankChar(text.charCodeAt(i))) i++;
    let end = i;
    while (end < text.length && text[end] !== '\r' && text[end] !== '\n') end++;
    out += text.slice(copied, i) + masked;
    copied = end;
    finder.lastIndex = end;
  }
  return out + text.slice(copied);
}

function printableText(value) {
  const templates = value.replace(/\{\{([^{}]*)\}\}/g, (match, key) => sensitiveKey(key.trim()) ? masked : match);
  const json = redactJsonText(templates, authHeader);
  return redactAuthHeaderLines(redactText(json));
}

/**
 * 递归脱敏成可打印副本，与 CoreError 各字段同源：敏感键子树整体掩码，字符串走文本规则；
 * 不触发访问器（记为 [访问器]），循环与超深记为 [省略]。绕过 CoreError 构造器的错误附加信息必须先过这一道。
 */
export function printable(value, path = '', ancestors = new Set()) {
  if (isSensitivePath(path)) return masked;
  if (typeof value === 'string') return printableText(value);
  if (typeof value === 'bigint') return String(value);
  if (value === null || typeof value !== 'object') return ['number', 'boolean'].includes(typeof value) ? value : null;
  if (ancestors.has(value) || ancestors.size >= 32 || ArrayBuffer.isView(value)) return '[省略]';
  ancestors.add(value);
  const result = Array.isArray(value) ? [] : {};
  for (const key of Object.keys(value)) {
    if (unsafeKey(key)) continue;
    const field = Object.getOwnPropertyDescriptor(value, key);
    result[key] = field && 'value' in field ? printable(field.value, pointer(path, key), ancestors) : '[访问器]';
  }
  ancestors.delete(value);
  return result;
}

export class CoreError extends Error {
  constructor(fields = {}) {
    const own = key => fields && Object.getOwnPropertyDescriptor(fields, key)?.value;
    const mapping = mapCanonicalErrorCode(own('code'));
    const path = typeof own('path') === 'string' ? own('path') : '';
    const expected = printable(own('expected') ?? '有效输入');
    super(printable(own('message') ?? `${path || '/'} 需要${typeof expected === 'string' ? expected : JSON.stringify(expected)}`));
    this.name = 'CoreError';
    Object.assign(this, mapping, {
      path: printableText(path), received: printable(own('received'), path), expected,
      didYouMean: printable(own('didYouMean')), fix: Array.isArray(own('fix')) ? printable(own('fix')) : [],
      minimalExample: printable(own('minimalExample') ?? {}),
    });
    for (let i = 0; i < this.fix.length; i++) {
      const patch = this.fix[i];
      if (!plainRecord(patch) || !Object.hasOwn(patch, 'value')) continue;
      const rawPatch = Object.getOwnPropertyDescriptor(own('fix'), i).value;
      const target = Object.getOwnPropertyDescriptor(rawPatch, 'path')?.value;
      if (typeof target === 'string' && isSensitivePath(target)) patch.value = masked;
    }
  }

  toJSON() {
    const { code, legacyCode, message, path, received, expected, didYouMean, fix, minimalExample } = this;
    return { code, legacyCode, message, path, received, expected, didYouMean, fix, minimalExample };
  }
}

export const createCoreError = fields => new CoreError(fields);
export function formatErrorEnvelope(runId, errors) {
  return { ok: false, runId, errors: Array.from(errors, error => (error instanceof CoreError ? error : new CoreError(error)).toJSON()) };
}

/** 在契约边界复制 JSON 值。访问器、稀疏数组、危险键及循环均不能进入计划或哈希。 */
export function copyJson(value, path = '', ancestors = new Set()) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean' || Number.isFinite(value)) return value;
  const array = Array.isArray(value);
  const invalid = at => { throw new CoreError({ code: 'INVALID_JSON', path: at, expected: '无循环、仅含安全自有数据字段的 JSON 值', received: typeof value === 'number' ? String(value) : typeof value }); };
  if ((array ? Object.getPrototypeOf(value) !== Array.prototype : !plainRecord(value)) || ancestors.has(value)) invalid(path);
  if (ancestors.size >= 32) throw new CoreError({ code: 'INVALID_VALUE', path, expected: 'JSON 对象与数组最多嵌套 32 层', received: ancestors.size + 1 });
  ancestors.add(value);
  const result = array ? [] : {};
  const keys = Reflect.ownKeys(value);
  if (array && keys.length !== value.length + 1) invalid(path);
  for (const key of keys) {
    if (array && key === 'length') continue;
    const at = pointer(path, key);
    if (typeof key !== 'string' || unsafeKey(key) || (array && (!/^(0|[1-9]\d*)$/.test(key) || Number(key) >= value.length))) invalid(at);
    const field = Object.getOwnPropertyDescriptor(value, key);
    if (!field.enumerable || !('value' in field)) invalid(at);
    result[key] = copyJson(field.value, at, ancestors);
  }
  ancestors.delete(value);
  return Object.freeze(result);
}
