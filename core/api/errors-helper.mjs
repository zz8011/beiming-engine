// 北冥引擎 · core/api 统一错误构造、runId 校验与 JSON 安全辅助。
// SPDX-License-Identifier: MIT
import { randomBytes } from 'node:crypto';
import { CANONICAL_ERROR_TABLE, CoreError, formatErrorEnvelope, plainRecord } from '../kernel/errors.mjs';

export const RUN_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
export const MAX_APPROVAL_FILE_BYTES = 64 * 1024;

export function newRunId() {
  return `run_${Date.now().toString(36)}_${randomBytes(6).toString('hex')}`;
}

export function attachEnvelope(error) {
  if (error instanceof CoreError && typeof error.toEnvelope !== 'function') {
    error.toEnvelope = (id) => formatErrorEnvelope(id, [error]);
  }
  return error;
}

export function invalid(expected, at = '', received) {
  return attachEnvelope(new CoreError({ code: 'INVALID_ARGUMENT', path: at, received, expected }));
}

export function permissionDenied(expected, at = '', received) {
  const err = new CoreError({ code: 'AUTH_SCOPE_DENIED', path: at, received, expected });
  err.code = 'PERMISSION_DENIED';
  err.httpStatus = 403;
  err.exitCode = 4;
  err.legacyCode = 'auth.policy-denied';
  return attachEnvelope(err);
}

export function notFound(expected, at = '', received) {
  const err = new CoreError({ code: 'INVALID_NOT_FOUND', path: at, received, expected });
  err.code = 'NOT_FOUND';
  err.httpStatus = 404;
  err.exitCode = 2;
  err.legacyCode = 'contract.not-found';
  return attachEnvelope(err);
}

export function abortedError(message = '操作已取消', at = '/signal') {
  const err = new CoreError({ code: 'INVALID_ABORTED', path: at, received: 'aborted', expected: '操作正常完成', message });
  err.code = 'ABORTED';
  err.httpStatus = 499;
  err.exitCode = 130;
  err.legacyCode = 'run.cancelled';
  return attachEnvelope(err);
}

export function envMissing(code, expected, at = '', received) {
  return attachEnvelope(new CoreError({ code, path: at, received, expected }));
}

export function isAbortError(error, signal) {
  if (!error) return Boolean(signal?.aborted);
  if (signal?.aborted && (error === signal.reason || error.cause === signal.reason)) return true;
  return error.name === 'AbortError' || error.code === 'ABORT_ERR' || error.code === 'ABORTED' || error.code === 'CANCELLED';
}

export function validateRunId(id, at = '/runId') {
  if (typeof id !== 'string' || !RUN_ID_RE.test(id)) {
    throw invalid('runId 必须匹配 /^[A-Za-z0-9_-]{1,128}$/', at, id);
  }
  return id;
}

export function assertPlainObject(value, at = '') {
  if (!plainRecord(value)) {
    throw invalid('必须是普通 JSON 对象', at, value);
  }
  return value;
}

export function wrapCoreError(error, at = '/api', expected = '操作成功完成', signal = null) {
  if (isAbortError(error, signal)) return abortedError(error?.message || '操作已取消', at);
  if (error instanceof CoreError) return attachEnvelope(error);
  const rawCode = typeof error?.code === 'string' ? error.code : '';
  if (rawCode === 'NOT_FOUND') {
    const nf = notFound(error?.message || expected, at, error?.message ?? String(error));
    nf.cause = error;
    return nf;
  }
  const isCanonical = rawCode && !rawCode.includes('*') && Object.hasOwn(CANONICAL_ERROR_TABLE, rawCode);
  const code = (isCanonical || /^(?:INVALID|ENV|VERIFY|TIMEOUT)_/.test(rawCode))
    ? rawCode
    : 'INTERNAL_BUG';
  const core = new CoreError({
    code,
    path: at,
    received: error?.message ?? String(error),
    expected,
    message: error?.message ?? String(error),
  });
  if (error?.refusalKeep !== undefined) core.refusalKeep = error.refusalKeep;
  else if (error?.data?.refusalKeep !== undefined) core.refusalKeep = error.data.refusalKeep;
  core.cause = error;
  return attachEnvelope(core);
}

export function httpStatusFor(error) {
  if (error instanceof CoreError && Number.isInteger(error.httpStatus)) return error.httpStatus;
  return 500;
}

export function exitCodeFor(error) {
  if (error instanceof CoreError && Number.isInteger(error.exitCode)) return error.exitCode;
  return 1;
}

export const REFUSAL_KEEP_MAX_TOKENS = 160;

/** 估算 token：UTF-8 字节 ÷ 3.5 向上取整（与全仓统一口径一致）。 */
export function estimateTokens(value) {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return Math.ceil(Buffer.byteLength(text ?? '', 'utf8') / 3.5);
}

export function trimRefusalKeep(value, maxTokens = REFUSAL_KEEP_MAX_TOKENS) {
  const safe = safeJsonValue(value);
  if (estimateTokens(safe) <= maxTokens) return safe;
  if (typeof safe === 'string') {
    const chars = Array.from(safe);
    let lo = 0;
    let hi = chars.length;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      const candidate = `${chars.slice(0, mid).join('')}…`;
      if (estimateTokens(candidate) <= maxTokens) lo = mid;
      else hi = mid - 1;
    }
    return lo > 0 ? `${chars.slice(0, lo).join('')}…` : '';
  }
  if (Array.isArray(safe)) {
    const kept = [];
    for (const item of safe) {
      const next = [...kept, item];
      if (estimateTokens(next) <= maxTokens) kept.push(item);
      else break;
    }
    return kept;
  }
  if (safe !== null && typeof safe === 'object') {
    const kept = {};
    for (const [k, v] of Object.entries(safe)) {
      const candidate = { ...kept, [k]: v };
      if (estimateTokens(candidate) <= maxTokens) {
        kept[k] = v;
      } else if (typeof v === 'string') {
        const budget = maxTokens - estimateTokens(kept) - estimateTokens(k) - 4;
        if (budget > 2) {
          const shortened = trimRefusalKeep(v, budget);
          if (shortened && estimateTokens({ ...kept, [k]: shortened }) <= maxTokens) kept[k] = shortened;
        }
      }
    }
    return kept;
  }
  return null;
}

/**
 * 把 envelope/0.1（或 core 错误信封）压进调用方传入的 token 上限（示例预算值 400 tok，非硬编码常量）。
 * data.refusalKeep 为显式白名单字段：只要其自身估算 ≤ REFUSAL_KEEP_MAX_TOKENS（160 tok）就原样保留，
 * 超出时先经 trimRefusalKeep 截到该上限；之后即便整体仍超限，也优先保全 refusalKeep，不随其余 data 一起裁减。
 */
export function fitEnvelope(env, limit, spill) {
  const hasRefusalKeep = Boolean(
    env?.data && typeof env.data === 'object' && !Array.isArray(env.data)
    && Object.hasOwn(env.data, 'refusalKeep') && env.data.refusalKeep !== undefined,
  );
  if (!Number.isFinite(limit) || estimateTokens(env) <= limit) {
    if (!hasRefusalKeep || estimateTokens(env.data.refusalKeep) <= REFUSAL_KEEP_MAX_TOKENS) return env;
    const bounded = structuredClone(env);
    bounded.data.refusalKeep = trimRefusalKeep(bounded.data.refusalKeep, REFUSAL_KEEP_MAX_TOKENS);
    return bounded;
  }
  const full = structuredClone(env);
  const out = structuredClone(env);
  if (!out.data || typeof out.data !== 'object' || Array.isArray(out.data)) out.data = {};
  const keptRefusal = hasRefusalKeep ? trimRefusalKeep(out.data.refusalKeep, REFUSAL_KEEP_MAX_TOKENS) : undefined;
  if (hasRefusalKeep) out.data.refusalKeep = keptRefusal;
  const extra = typeof spill === 'function' ? spill(full) : null;
  if (extra && Array.isArray(out.outputs)) out.outputs = [...out.outputs, extra];
  out.data.truncated = true;

  if (Array.isArray(out.diagnostics) && out.diagnostics.length > 1) {
    const total = out.diagnostics.length;
    const order = out.diagnostics
      .map((d, i) => [d, i])
      .sort((a, b) => (a[0]?.severity === b[0]?.severity ? b[1] - a[1] : a[0]?.severity === 'warning' ? -1 : 1));
    const removed = new Set();
    const originalDiagnostics = out.diagnostics;
    while (estimateTokens(out) > limit && removed.size < total - 1) {
      const [, index] = order.shift();
      removed.add(index);
      out.diagnostics = originalDiagnostics.filter((_, i) => !removed.has(i));
      out.data.diagnosticsTotal = total;
    }
  }

  for (let guard = 0; estimateTokens(out) > limit && guard < 200; guard++) {
    const arrays = Object.entries(out.data)
      .filter(([k, v]) => k !== 'refusalKeep' && Array.isArray(v) && v.length > 0)
      .sort((a, b) => JSON.stringify(b[1]).length - JSON.stringify(a[1]).length);
    if (!arrays.length) break;
    const [key, arr] = arrays[0];
    out.data[`${key}Total`] ??= arr.length;
    out.data[key] = arr.slice(0, Math.max(0, Math.floor(arr.length / 2)));
    const n = out.data[key].length;
    if (key === 'events' && out.data.eventCounts) out.data.eventCounts.actualCount = n;
    const collection = ['items', 'entities', 'texts', 'frames', 'verbs', 'fields', 'events'].find((k) => Array.isArray(out.data[k]));
    if (key === collection && 'actualCount' in out.data) out.data.actualCount = n;
    const returned = { entities: 'returnedEntities', texts: 'returnedTexts', frames: 'returnedFrames' }[key];
    if (returned && returned in out.data) out.data[returned] = n;
  }

  if (estimateTokens(out) > limit) {
    out.data = Object.fromEntries(
      Object.entries(out.data)
        .filter(([k, v]) => k !== 'refusalKeep' && (v === null || typeof v !== 'object'))
        .map(([k, v]) => [k, typeof v === 'string' && v.length > 200 ? `${v.slice(0, 200)}…` : v]),
    );
    if ('actualCount' in out.data) out.data.actualCount = 0;
    for (const key of ['returnedEntities', 'returnedTexts', 'returnedFrames']) {
      if (key in out.data) out.data[key] = 0;
    }
    out.data.truncated = true;
    if (hasRefusalKeep) out.data.refusalKeep = keptRefusal;
  }
  if (hasRefusalKeep && estimateTokens(out) > limit) {
    for (const key of Object.keys(out.data)) {
      if (key === 'refusalKeep' || key === 'truncated') continue;
      delete out.data[key];
      if (estimateTokens(out) <= limit) break;
    }
  }
  if (estimateTokens(out) > limit) {
    if (Array.isArray(out.diagnostics)) {
      out.diagnostics = out.diagnostics.slice(0, 1).map((d) => ({
        code: d.code, layer: d.layer, severity: d.severity, message: String(d.message ?? '').slice(0, 120),
      }));
    }
    if (Array.isArray(out.next)) out.next = out.next.slice(0, 1);
  }
  if (estimateTokens(out) > limit) {
    if (Array.isArray(out.diagnostics)) out.diagnostics = [];
    if (Array.isArray(out.next)) out.next = [];
    if (out.error && typeof out.error === 'object') delete out.error.hint;
    if (Array.isArray(out.errors) && out.errors.length > 0) {
      out.errors = out.errors.slice(0, 1).map((entry) => {
        if (!entry || typeof entry !== 'object') return entry;
        const compact = { code: entry.code, legacyCode: entry.legacyCode, message: String(entry.message ?? '').slice(0, 120) };
        if (entry.path) compact.path = entry.path;
        return compact;
      });
    }
  }
  if (out.error && typeof out.error.message === 'string' && estimateTokens(out) > limit) {
    const chars = Array.from(out.error.message.replace(/…$/, ''));
    out.error.message = '';
    if (estimateTokens(out) <= limit) {
      let lo = 0;
      let hi = chars.length;
      while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        out.error.message = `${chars.slice(0, mid).join('')}…`;
        if (estimateTokens(out) <= limit) lo = mid;
        else hi = mid - 1;
      }
      out.error.message = lo > 0 ? `${chars.slice(0, lo).join('')}…` : '';
    }
  }
  return out;
}

/** 构造结构化 envelope/0.1 工具错误信封（兼容既有 errors[] 读取方）。 */
export function formatToolErrorEnvelope(runId, error) {
  const core = error instanceof CoreError ? error : wrapCoreError(error);
  const refusalKeep = core.refusalKeep !== undefined
    ? trimRefusalKeep(core.refusalKeep, REFUSAL_KEEP_MAX_TOKENS)
    : undefined;
  const at = typeof core.path === 'string' ? core.path.replace(/^\/+/, '').replace(/\/+$/, '') : '';
  return {
    format: 'envelope/0.1',
    ok: false,
    runId,
    exitCode: exitCodeFor(core),
    error: {
      code: core.code,
      legacyCode: core.legacyCode,
      message: core.message,
      ...(core.path ? { path: core.path } : {}),
      ...(core.didYouMean ? { didYouMean: core.didYouMean } : {}),
      ...(core.fix?.length ? { fix: core.fix } : {}),
    },
    errors: [core.toJSON()],
    outputs: [],
    data: refusalKeep === undefined ? {} : { refusalKeep },
    diagnostics: [{
      code: core.legacyCode,
      layer: 'L1',
      severity: 'error',
      ...(at ? { at } : {}),
      message: core.message,
    }],
    next: [],
  };
}

export function safeJsonValue(value, seen = new WeakSet(), depth = 0) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'bigint') return String(value);
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'object' || seen.has(value)) return undefined;
  if (depth > 24) return '[已截断]';
  seen.add(value);
  try {
    if (ArrayBuffer.isView(value)) {
      return { __typedArray: value.constructor?.name ?? 'TypedArray', byteLength: value.byteLength };
    }
    if (Array.isArray(value)) {
      return value.map((item) => {
        const next = safeJsonValue(item, seen, depth + 1);
        return next === undefined ? null : next;
      });
    }
    const out = {};
    for (const key of Object.keys(value)) {
      if (['__proto__', 'constructor', 'prototype'].includes(key)) continue;
      const next = safeJsonValue(value[key], seen, depth + 1);
      if (next !== undefined) out[key] = next;
    }
    return out;
  } finally {
    seen.delete(value);
  }
}
