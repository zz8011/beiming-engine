// 北冥引擎 · core/api 统一错误构造、runId 校验与 JSON 安全辅助。
// SPDX-License-Identifier: MIT
import { randomBytes } from 'node:crypto';
import { CANONICAL_ERROR_TABLE, CoreError, formatErrorEnvelope, plainRecord } from '../kernel/errors.mjs';

export const RUN_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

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
