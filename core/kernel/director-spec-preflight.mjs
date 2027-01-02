// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
// DirectorSpec v2 面向 beiming-engine@2.6.0 的纯只读兼容性预检与结构化报告（方案 B 第一步，Fail-Closed 拒收）。
// director-spec.mjs 的 Schema 拒收路径要挂这份报告，所以这片叶子不能反向引用 director-spec.mjs（文件级零环）。
import { CoreError, plainRecord, printable } from './errors.mjs';

export const DIRECTOR_SPEC_TARGET_ENGINE_VERSION = '2.6.0';
export const UNSUPPORTED_V2_6_0_SHOT_FIELDS = Object.freeze(['cut_intent', 'shared_clock_group']);

// 与 director-spec.mjs 的 DIRECTOR_SPEC_VERSION 同值；上面说的零环约束决定了这里只能镜像，不能 import。
const SCHEMA_VERSION = 'beiming.directorspec.v2';

function deepFreeze(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) deepFreeze(value[i]);
    return Object.freeze(value);
  }
  for (const key of Object.keys(value)) deepFreeze(value[key]);
  return Object.freeze(value);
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
  return `beiming-engine@${DIRECTOR_SPEC_TARGET_ENGINE_VERSION} 未实现 shot.${field}（收到 ${JSON.stringify(value)}），严格 Schema 保持 additionalProperties=false 并 fail-closed 拒收。`;
}

/** 将结构化预检报告挂到 CoreError 实例及其 toJSON() 输出（不放宽原有错误码与 HTTP 400 语义）。 */
export function attachCompatPreflight(err, compatPreflight) {
  // 错误序列化边界不信任传入方：挂载时再过一遍 CoreError 同源递归脱敏，toJSON()、details 与 CLI 顶层字段拿到的都是脱敏版。
  const details = Object.freeze({ compatPreflight: deepFreeze(printable(compatPreflight)) });
  err.details = details;
  err.toJSON = () => ({ ...CoreError.prototype.toJSON.call(err), details });
  return err;
}

/**
 * 纯只读兼容性预检：扫描 spec.shots 自有属性中的 cut_intent / shared_clock_group。
 * 绝不修改入参；不吞掉非数组/非法 shots 类型（由严格 Schema 校验拒收）。
 * 报告会进错误序列化、CLI stderr 与降级留痕：字段的原始值不出本函数，findings[].value / reason 只含脱敏后的内容。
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
        const shotId = typeof rawId === 'string' ? printable(rawId) : null;
        for (const field of UNSUPPORTED_V2_6_0_SHOT_FIELDS) {
          if (!Object.hasOwn(shot, field)) continue;
          const rawValue = ownProp(shot, field);
          const instancePath = `/shots/${i}/${field}`;
          const value = deepFreeze(printable(rawValue, instancePath));
          findings.push(Object.freeze({
            shotIndex: i,
            shotId,
            instancePath,
            field,
            value,
            reason: buildFindingReason(field, value),
            downgradeOptions: buildDowngradeOptions(field, rawValue),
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
