// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
// DirectorSpec v2 面向 beiming-engine@2.6.0 的显式人工确认留痕降级（方案 B 第二步，Fail-Closed，零静默丢字段）。
// 预检与报告在 director-spec-preflight.mjs；这里静态引用完整 validateDirectorSpec，
// 只导入本模块、不先导入 director-spec.mjs 时结果也完全一致（不存在仅 Schema 校验的降级路径）。
import { createHash } from 'node:crypto';
import { CoreError, copyJson, plainRecord, pointer } from './errors.mjs';
import { DIRECTOR_SPEC_VERSION, validateDirectorSpec } from './director-spec.mjs';
import {
  DIRECTOR_SPEC_TARGET_ENGINE_VERSION,
  UNSUPPORTED_V2_6_0_SHOT_FIELDS,
  attachCompatPreflight,
  preflightDirectorSpecCompat,
} from './director-spec-preflight.mjs';

export {
  DIRECTOR_SPEC_TARGET_ENGINE_VERSION,
  UNSUPPORTED_V2_6_0_SHOT_FIELDS,
  attachCompatPreflight,
  preflightDirectorSpecCompat,
};

const UNSUPPORTED_FIELD_SET = new Set(UNSUPPORTED_V2_6_0_SHOT_FIELDS);
const ISO_8601_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

function deepFreeze(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) deepFreeze(value[i]);
    return Object.freeze(value);
  }
  for (const key of Object.keys(value)) deepFreeze(value[key]);
  return Object.freeze(value);
}

const canonicalJson = value => (value === null || typeof value !== 'object' ? JSON.stringify(value)
  : Array.isArray(value) ? `[${value.map(canonicalJson).join(',')}]`
    : `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`);

function sha256Canonical(value) {
  return createHash('sha256').update(canonicalJson(copyJson(value)), 'utf8').digest('hex');
}

function ownProp(obj, key) {
  return Object.hasOwn(obj, key) ? Object.getOwnPropertyDescriptor(obj, key)?.value : undefined;
}

function assertSupportedTargetEngine(targetEngineVersion, path) {
  if (targetEngineVersion !== DIRECTOR_SPEC_TARGET_ENGINE_VERSION) {
    throw new CoreError({
      code: 'DIRECTORSPEC_UNSUPPORTED_TARGET_ENGINE',
      path,
      received: targetEngineVersion,
      expected: DIRECTOR_SPEC_TARGET_ENGINE_VERSION,
    });
  }
}

function validateConfirmation(confirmation, findings) {
  if (!plainRecord(confirmation)) {
    throw new CoreError({
      code: 'DIRECTORSPEC_DOWNGRADE_CONFIRMATION_INVALID',
      path: '/confirmation',
      received: typeof confirmation,
      expected: '非空人工确认对象',
    });
  }
  assertSupportedTargetEngine(ownProp(confirmation, 'targetEngineVersion'), '/confirmation/targetEngineVersion');

  const confirmedBy = ownProp(confirmation, 'confirmedBy');
  if (typeof confirmedBy !== 'string' || !confirmedBy.trim()) {
    throw new CoreError({ code: 'DIRECTORSPEC_DOWNGRADE_CONFIRMATION_INVALID', path: '/confirmation/confirmedBy', received: confirmedBy, expected: '非空非空白确认人标识' });
  }
  const confirmedAt = ownProp(confirmation, 'confirmedAt');
  if (typeof confirmedAt !== 'string' || !ISO_8601_RE.test(confirmedAt) || Number.isNaN(Date.parse(confirmedAt))) {
    throw new CoreError({ code: 'DIRECTORSPEC_DOWNGRADE_CONFIRMATION_INVALID', path: '/confirmation/confirmedAt', received: confirmedAt, expected: '有效 ISO-8601 时间戳（含时区）' });
  }
  const reason = ownProp(confirmation, 'reason');
  if (typeof reason !== 'string' || !reason.trim()) {
    throw new CoreError({ code: 'DIRECTORSPEC_DOWNGRADE_CONFIRMATION_INVALID', path: '/confirmation/reason', received: reason, expected: '非空非空白降级确认理由' });
  }
  const approvals = ownProp(confirmation, 'approvals');
  if (!Array.isArray(approvals)) {
    throw new CoreError({ code: 'DIRECTORSPEC_DOWNGRADE_CONFIRMATION_INVALID', path: '/confirmation/approvals', received: typeof approvals, expected: '覆盖全部受影响 (shot, field) 的批准数组' });
  }
  if (findings.length === 0) {
    throw new CoreError({
      code: 'DIRECTORSPEC_DOWNGRADE_NOT_REQUIRED',
      path: '/shots',
      received: 0,
      expected: '存在至少 1 项 2.6.0 不支持字段发现（无预检问题时拒绝空降级）',
    });
  }

  const approvalMap = new Map();
  for (let i = 0; i < approvals.length; i++) {
    const entry = ownProp(approvals, i);
    const at = `/confirmation/approvals/${i}`;
    if (!plainRecord(entry)) {
      throw new CoreError({ code: 'DIRECTORSPEC_DOWNGRADE_CONFIRMATION_INVALID', path: at, received: typeof entry, expected: '批准项对象' });
    }
    const shotIndex = ownProp(entry, 'shotIndex');
    const shotId = ownProp(entry, 'shotId');
    const field = ownProp(entry, 'field');
    const downgradeOption = ownProp(entry, 'downgradeOption');
    if (!Number.isSafeInteger(shotIndex) || shotIndex < 0) {
      throw new CoreError({ code: 'DIRECTORSPEC_DOWNGRADE_CONFIRMATION_INVALID', path: `${at}/shotIndex`, received: shotIndex, expected: '非负整数镜头下标' });
    }
    if (typeof field !== 'string' || !UNSUPPORTED_FIELD_SET.has(field)) {
      throw new CoreError({ code: 'DIRECTORSPEC_DOWNGRADE_CONFIRMATION_INVALID', path: `${at}/field`, received: field, expected: UNSUPPORTED_V2_6_0_SHOT_FIELDS.join(' | ') });
    }
    if (typeof downgradeOption !== 'string' || !downgradeOption.trim()) {
      throw new CoreError({ code: 'DIRECTORSPEC_DOWNGRADE_CONFIRMATION_INVALID', path: `${at}/downgradeOption`, received: downgradeOption, expected: '非空降级选项 id' });
    }
    const key = `${shotIndex}:${field}`;
    if (approvalMap.has(key)) {
      throw new CoreError({ code: 'DIRECTORSPEC_DOWNGRADE_CONFIRMATION_INVALID', path: at, received: key, expected: '每个 (shotIndex, field) 仅允许一条批准记录' });
    }
    approvalMap.set(key, { shotIndex, shotId, field, downgradeOption, at });
  }

  if (approvalMap.size !== findings.length) {
    throw new CoreError({
      code: 'DIRECTORSPEC_DOWNGRADE_CONFIRMATION_INVALID',
      path: '/confirmation/approvals',
      received: approvalMap.size,
      expected: `精确覆盖全部 ${findings.length} 项预检发现`,
    });
  }

  const matched = [];
  for (const finding of findings) {
    const key = `${finding.shotIndex}:${finding.field}`;
    const approval = approvalMap.get(key);
    if (!approval) {
      throw new CoreError({
        code: 'DIRECTORSPEC_DOWNGRADE_CONFIRMATION_INVALID',
        path: '/confirmation/approvals',
        received: null,
        expected: `显式批准 ${finding.instancePath} (shotId=${finding.shotId})`,
      });
    }
    if (approval.shotId !== finding.shotId) {
      throw new CoreError({
        code: 'DIRECTORSPEC_DOWNGRADE_CONFIRMATION_INVALID',
        path: `${approval.at}/shotId`,
        received: approval.shotId,
        expected: finding.shotId,
      });
    }
    const opt = finding.downgradeOptions.find(o => o.id === approval.downgradeOption);
    if (!opt) {
      throw new CoreError({
        code: 'DIRECTORSPEC_DOWNGRADE_CONFIRMATION_INVALID',
        path: `${approval.at}/downgradeOption`,
        received: approval.downgradeOption,
        expected: finding.downgradeOptions.map(o => o.id).join(' | '),
      });
    }
    matched.push({ finding, option: opt });
  }

  return {
    confirmedBy: confirmedBy.trim(),
    confirmedAt,
    reason: reason.trim(),
    matched,
  };
}

/**
 * 受控留痕降级：仅在人工显式确认覆盖全部受影响 (shot, field) 后，克隆并仅删除已批准的
 * cut_intent / shared_clock_group 键，再经完整 validateDirectorSpec（Schema + 语义 + options）校验，其他未知键仍被拒。
 * 无预检问题时 fail-closed 抛 DIRECTORSPEC_DOWNGRADE_NOT_REQUIRED（禁止空降级）。
 */
export function applyConfirmedDirectorSpecDowngrade(spec, confirmation, options = {}) {
  if (!plainRecord(spec)) {
    throw new CoreError({ code: 'DIRECTORSPEC_SCHEMA_INVALID', path: '/', received: typeof spec, expected: 'DirectorSpec v2 纯对象' });
  }
  if (!plainRecord(confirmation)) {
    throw new CoreError({
      code: 'DIRECTORSPEC_DOWNGRADE_CONFIRMATION_INVALID',
      path: '/confirmation',
      received: typeof confirmation,
      expected: '非空人工确认对象',
    });
  }
  const targetEngineVersion = ownProp(confirmation, 'targetEngineVersion');
  const preflight = preflightDirectorSpecCompat(spec, { targetEngineVersion });
  const verified = validateConfirmation(confirmation, preflight.findings);

  const originalSpec = structuredClone(spec);
  const candidateSpec = structuredClone(spec);
  const originalSha256 = sha256Canonical(originalSpec);
  const removedEntries = [];

  for (const { finding, option } of verified.matched) {
    const shot = candidateSpec.shots[finding.shotIndex];
    delete shot[finding.field];
    removedEntries.push(Object.freeze({
      shotIndex: finding.shotIndex,
      shotId: finding.shotId,
      instancePath: pointer(`/shots/${finding.shotIndex}`, finding.field),
      field: finding.field,
      previousValue: finding.value,
      downgradeOption: option.id,
      semanticLoss: option.semanticLoss,
    }));
  }

  const downgradedSpec = validateDirectorSpec(candidateSpec, options);
  const downgradedSha256 = sha256Canonical(downgradedSpec);

  const downgradeRecord = Object.freeze({
    targetEngineVersion: DIRECTOR_SPEC_TARGET_ENGINE_VERSION,
    schemaVersion: DIRECTOR_SPEC_VERSION,
    confirmedBy: verified.confirmedBy,
    confirmedAt: verified.confirmedAt,
    reason: verified.reason,
    originalSha256,
    downgradedSha256,
    removedEntries: Object.freeze(removedEntries),
  });

  return Object.freeze({
    targetEngineVersion: DIRECTOR_SPEC_TARGET_ENGINE_VERSION,
    originalSpec: deepFreeze(originalSpec),
    originalSha256,
    downgradedSpec,
    downgradedSha256,
    downgradeRecord,
  });
}
