// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
// DirectorSpec v2 面向 beiming-engine@2.6.0 的显式兼容性预检拒收与留痕降级协议（方案 B，Fail-Closed，零静默丢字段）。
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { CoreError, copyJson, plainRecord, pointer } from './errors.mjs';
import { SchemaRegistry } from './schema.mjs';

export const DIRECTOR_SPEC_TARGET_ENGINE_VERSION = '2.6.0';
export const UNSUPPORTED_V2_6_0_SHOT_FIELDS = Object.freeze(['cut_intent', 'shared_clock_group']);

const SCHEMA_VERSION = 'beiming.directorspec.v2';
const UNSUPPORTED_FIELD_SET = new Set(UNSUPPORTED_V2_6_0_SHOT_FIELDS);
const ISO_8601_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

let registeredValidator = null;
let fallbackSchemaValidator = null;

/** 由 director-spec.mjs 注册严格校验器，避免文件级循环依赖。 */
export function registerDirectorSpecValidator(validator) {
  registeredValidator = validator;
}

function getFallbackValidator() {
  if (!fallbackSchemaValidator) {
    const schemaPath = fileURLToPath(new URL('./director-spec.schema.json', import.meta.url));
    const schema = copyJson(JSON.parse(readFileSync(schemaPath, 'utf8')));
    const compiled = new SchemaRegistry().compile(schema);
    fallbackSchemaValidator = (spec) => {
      const clean = deepSortFreeze(copyJson(spec));
      if (!compiled(clean)) {
        const first = compiled.errors[0];
        throw new CoreError({
          code: 'DIRECTORSPEC_SCHEMA_INVALID',
          path: first.instancePath || '/',
          received: first.params,
          expected: `${first.keyword}: ${first.message}`,
        });
      }
      return clean;
    };
  }
  return fallbackSchemaValidator;
}

function deepFreeze(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) deepFreeze(value[i]);
    return Object.freeze(value);
  }
  for (const key of Object.keys(value)) deepFreeze(value[key]);
  return Object.freeze(value);
}

function deepSortFreeze(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return Object.freeze(value.map(deepSortFreeze));
  const out = {};
  for (const key of Object.keys(value).sort()) out[key] = deepSortFreeze(value[key]);
  return Object.freeze(out);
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

function buildDowngradeOptions(field, value) {
  if (field === 'cut_intent') {
    if (value === 'hard_cut') {
      return Object.freeze([Object.freeze({
        id: 'drop_hard_cut_default',
        label: '移除 cut_intent=hard_cut，按 v2.6.0 默认硬切执行',
        semanticLoss: false,
        summary: 'beiming-engine@2.6.0 镜头默认硬切，移除该字段后按默认硬切语义执行。',
      })]);
    }
    if (value === 'portal_occlusion') {
      return Object.freeze([Object.freeze({
        id: 'drop_portal_occlusion_fallback_hard_cut',
        label: '移除 cut_intent=portal_occlusion，降级为 v2.6.0 默认硬切（有语义损失）',
        semanticLoss: true,
        summary: '警告：beiming-engine@2.6.0 不会保留共享时钟与遮挡切镜语义，移除后将退化为普通硬切。',
      })]);
    }
    return Object.freeze([Object.freeze({
      id: 'drop_unsupported_cut_intent',
      label: '移除 v2.6.0 不支持的 cut_intent 字段（有语义损失）',
      semanticLoss: true,
      summary: '警告：beiming-engine@2.6.0 不支持 shot.cut_intent 字段，移除后不会保留该切镜语义。',
    })]);
  }
  return Object.freeze([Object.freeze({
    id: 'drop_shared_clock_group_independent_clock',
    label: '移除 shared_clock_group，降级为 v2.6.0 镜头独立时钟（有语义损失）',
    semanticLoss: true,
    summary: '警告：beiming-engine@2.6.0 不会保留共享时钟与遮挡切镜语义，移除后各镜头按独立时钟执行。',
  })]);
}

function buildFindingReason(field, value) {
  if (field === 'cut_intent') {
    return `beiming-engine@${DIRECTOR_SPEC_TARGET_ENGINE_VERSION} 未实现 shot.cut_intent（收到 ${JSON.stringify(value)}），严格 Schema 保持 additionalProperties=false 并 fail-closed 拒收。`;
  }
  return `beiming-engine@${DIRECTOR_SPEC_TARGET_ENGINE_VERSION} 未实现 shot.shared_clock_group（收到 ${JSON.stringify(value)}），严格 Schema 保持 additionalProperties=false 并 fail-closed 拒收。`;
}

/** 将结构化预检报告挂到 CoreError 实例及其 toJSON() 输出（不放宽原有错误码与 HTTP 400 语义）。 */
export function attachCompatPreflight(err, compatPreflight) {
  const details = Object.freeze({ compatPreflight });
  err.details = details;
  err.toJSON = () => ({ ...CoreError.prototype.toJSON.call(err), details });
  return err;
}

/**
 * 纯只读兼容性预检：扫描 spec.shots 自有属性中的 cut_intent / shared_clock_group。
 * 绝不修改入参；不吞掉非数组/非法 shots 类型（由严格 Schema 校验拒收）。
 */
export function preflightDirectorSpecCompat(spec, options = {}) {
  if (!plainRecord(options)) {
    throw new CoreError({ code: 'DIRECTORSPEC_INVALID_OPTIONS', path: '/options', received: typeof options, expected: '预检选项对象' });
  }
  const targetEngineVersion = Object.hasOwn(options, 'targetEngineVersion')
    ? ownProp(options, 'targetEngineVersion')
    : DIRECTOR_SPEC_TARGET_ENGINE_VERSION;
  assertSupportedTargetEngine(targetEngineVersion, '/targetEngineVersion');

  const findings = [];
  if (spec !== null && typeof spec === 'object' && !Array.isArray(spec) && Object.hasOwn(spec, 'shots')) {
    const shots = ownProp(spec, 'shots');
    if (Array.isArray(shots)) {
      for (let i = 0; i < shots.length; i++) {
        if (!Object.hasOwn(shots, i)) continue;
        const shot = ownProp(shots, i);
        if (shot === null || typeof shot !== 'object' || Array.isArray(shot)) continue;
        const rawId = ownProp(shot, 'shot_id');
        const shotId = typeof rawId === 'string' ? rawId : null;
        for (const field of UNSUPPORTED_V2_6_0_SHOT_FIELDS) {
          if (!Object.hasOwn(shot, field)) continue;
          const rawValue = ownProp(shot, field);
          const value = rawValue !== null && typeof rawValue === 'object' ? deepFreeze(structuredClone(rawValue)) : rawValue;
          findings.push(Object.freeze({
            shotIndex: i,
            shotId,
            instancePath: `/shots/${i}/${field}`,
            field,
            value,
            reason: buildFindingReason(field, value),
            downgradeOptions: buildDowngradeOptions(field, value),
          }));
        }
      }
    }
  }

  return Object.freeze({
    compatible: findings.length === 0,
    targetEngineVersion: DIRECTOR_SPEC_TARGET_ENGINE_VERSION,
    schemaVersion: SCHEMA_VERSION,
    requiresExplicitHumanConfirmation: findings.length > 0,
    findings: Object.freeze(findings),
  });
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
 * cut_intent / shared_clock_group 键，再经严格 validateDirectorSpec 校验（其他未知键仍被拒）。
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

  const validator = registeredValidator ?? getFallbackValidator();
  const downgradedSpec = validator(candidateSpec, options);
  const downgradedSha256 = sha256Canonical(downgradedSpec);

  const downgradeRecord = Object.freeze({
    targetEngineVersion: DIRECTOR_SPEC_TARGET_ENGINE_VERSION,
    schemaVersion: SCHEMA_VERSION,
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
