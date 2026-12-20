// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import { MeshComplianceError, canonicalHash } from './compliance-dag.mjs';

const THRESHOLD_VIOLATION = { numErrors: 'ERRORS_PRESENT', numWarnings: 'WARNINGS_EXCEEDED', numHints: 'HINTS_EXCEEDED' };
const COUNT_KEYS = ['numErrors', 'numWarnings', 'numHints', 'numInfos'];
const nonNegInt = value => Number.isSafeInteger(value) && value >= 0;
const isVec3 = (value) => {
  if (!Array.isArray(value) || value.length !== 3) return false;
  // 显式索引循环并校验自有键，防止 Array.prototype.every 跳过稀疏数组空洞或命中原型属性。
  for (let i = 0; i < 3; i++) {
    if (!Object.hasOwn(value, i) || !Number.isFinite(value[i])) return false;
  }
  return true;
};
const validBox = box => box && isVec3(box.min) && isVec3(box.max) && box.min.every((v, i) => v <= box.max[i]);

// 迭代式严格 JSON 重复键扫描：避免 JSON.parse 后键覆前键（含 Unicode 转义键碰撞），且免疫深层递归爆栈。
function hasDuplicateJsonKey(raw) {
  let i = 0;
  const n = raw.length;
  const skipWs = () => {
    while (i < n && (raw[i] === ' ' || raw[i] === '\t' || raw[i] === '\n' || raw[i] === '\r')) i++;
  };
  const readString = () => {
    const start = i;
    i++; // opening '"'
    while (i < n) {
      const ch = raw[i++];
      if (ch === '\\') i++;
      else if (ch === '"') return JSON.parse(raw.slice(start, i));
    }
    return '';
  };
  const skipPrimitive = () => {
    while (i < n) {
      const ch = raw[i];
      if (ch === ',' || ch === '}' || ch === ']' || ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') break;
      i++;
    }
  };
  const stack = [];
  const acceptValue = () => {
    skipWs();
    const ch = raw[i];
    if (ch === '{') {
      i++;
      stack.push({ type: 'obj', keys: new Set(), expectKey: true });
    } else if (ch === '[') {
      i++;
      stack.push({ type: 'arr' });
    } else if (ch === '"') {
      readString();
    } else {
      skipPrimitive();
    }
  };
  acceptValue();
  while (stack.length > 0) {
    skipWs();
    const top = stack[stack.length - 1];
    if (top.type === 'obj') {
      if (raw[i] === '}') {
        i++;
        stack.pop();
        continue;
      }
      if (top.expectKey) {
        top.expectKey = false;
      } else {
        i++; // ','
        skipWs();
      }
      const key = readString();
      if (top.keys.has(key)) return true;
      top.keys.add(key);
      skipWs();
      i++; // ':'
      acceptValue();
    } else {
      if (raw[i] === ']') {
        i++;
        stack.pop();
        continue;
      }
      if (top.hasItem) {
        i++; // ','
        skipWs();
      } else {
        top.hasItem = true;
      }
      acceptValue();
    }
  }
  return false;
}

/**
 * 零容错解析 glTF-Validator 报告：缺 issues/必填计数、JSON 非法、计数与 messages 矛盾、
 * 超 maxWarnings/maxHints 或越出 options.bounds 一律返回 FAIL 与结构化违规清单。
 */
export function evaluateGltfValidatorReport(input, options = {}) {
  const { maxWarnings = 0, maxHints = 0, bounds = null, expectedHash = null } = options;
  if (!nonNegInt(maxWarnings) || !nonNegInt(maxHints)) {
    throw new MeshComplianceError('INVALID_GATE_OPTION', 'maxWarnings 与 maxHints 必须为非负安全整数');
  }
  let report = input;
  if (typeof input === 'string') {
    try { report = JSON.parse(input); } catch { return { status: 'FAIL', violations: ['INVALID_JSON'], counts: null }; }
    if (hasDuplicateJsonKey(input)) return { status: 'FAIL', violations: ['DUPLICATE_JSON_KEY'], counts: null };
  }
  if (!report || typeof report !== 'object' || Array.isArray(report)) {
    return { status: 'FAIL', violations: ['INVALID_REPORT_SHAPE'], counts: null };
  }
  const violations = [];
  if (expectedHash !== null) {
    let actual = null;
    try { actual = canonicalHash(report); } catch { violations.push('UNHASHABLE_REPORT'); }
    if (actual !== expectedHash) violations.push('REPORT_HASH_MISMATCH');
  }
  const issues = report.issues;
  const counts = {};
  if (!issues || typeof issues !== 'object' || Array.isArray(issues)) {
    violations.push('MISSING_ISSUES');
  } else {
    for (const key of COUNT_KEYS) {
      if (!nonNegInt(issues[key])) violations.push(`MISSING_OR_INVALID_COUNT:${key}`);
      else counts[key] = issues[key];
    }
    const observed = { numErrors: 0, numWarnings: 0, numHints: 0, numInfos: 0 };
    if (!Array.isArray(issues.messages)) {
      violations.push('MISSING_OR_INVALID_MESSAGES');
    } else {
      for (const msg of issues.messages) {
        const proto = msg && typeof msg === 'object' && !Array.isArray(msg) ? Object.getPrototypeOf(msg) : undefined;
        if (proto === undefined || (proto !== Object.prototype && proto !== null) || ![0, 1, 2, 3].includes(msg.severity)) {
          violations.push('INVALID_MESSAGE_ENTRY');
          continue;
        }
        if (msg.severity === 0) observed.numErrors++;
        else if (msg.severity === 1) observed.numWarnings++;
        else if (msg.severity === 2) observed.numInfos++;
        else if (msg.severity === 3) observed.numHints++;
      }
      // 截断只会丢掉可见条目：seen 多于自报计数在任何情况下都是篡改，少于是否放行才取决于 truncated。
      for (const [key, seen] of Object.entries(observed)) {
        if (!nonNegInt(issues[key])) continue;
        if (seen > issues[key] || (issues.truncated !== true && seen < issues[key])) {
          violations.push(`REPORT_COUNT_MISMATCH:${key}`);
        }
      }
    }
    // 阈值检查无条件执行，按自报与实测的较大者判定，缺失 messages 或压低自报计数均不可绕过。
    for (const [key, limit] of [['numErrors', 0], ['numWarnings', maxWarnings], ['numHints', maxHints]]) {
      if (Math.max(counts[key] ?? 0, observed[key]) > limit) violations.push(THRESHOLD_VIOLATION[key]);
    }
    if (issues.truncated !== undefined && typeof issues.truncated !== 'boolean') violations.push('INVALID_TRUNCATED_FLAG');
  }
  if (bounds !== null) {
    if (!validBox(bounds)) throw new MeshComplianceError('INVALID_GATE_OPTION', 'bounds 必须是合法 min/max 三维盒');
    const actual = report.bounds ?? report.info?.boundingBox;
    if (!validBox(actual)) violations.push('MISSING_OR_INVALID_BOUNDS');
    else if (!actual.min.every((v, i) => v >= bounds.min[i] && actual.max[i] <= bounds.max[i])) {
      violations.push('BOUNDS_OUT_OF_RANGE');
    }
  }
  return { status: violations.length === 0 ? 'PASS' : 'FAIL', violations, counts };
}
