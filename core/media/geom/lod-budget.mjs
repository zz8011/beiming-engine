// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import { MeshComplianceError } from './compliance-dag.mjs';

const SAFE_REL_PATH = /^(?!-)(?!\/)[A-Za-z0-9._-]+(?:\/(?!-)[A-Za-z0-9._-]+)*$/;
const nonNegInt = value => Number.isSafeInteger(value) && value >= 0;
const posInt = value => Number.isSafeInteger(value) && value > 0;
const validError = value => Number.isFinite(value) && value >= 0 && value < 1;

function assertSafeAssetPath(value, label) {
  if (typeof value !== 'string' || !SAFE_REL_PATH.test(value) || value.split('/').includes('..')) {
    throw new MeshComplianceError('UNSAFE_TOOL_ARG', `${label} 必须是安全相对路径，禁止绝对路径、..、前导 - 或 shell 元字符`);
  }
}

/** 校验 meshoptimizer LOD 阶梯预算：面数递减、误差递增且 [0,1)、缓存/过绘制有界、退化面与非流形边硬拦截。 */
export function validateMeshoptLodPlan(plan, limits = {}) {
  const maxDegenerate = limits.maxDegenerateTriangles ?? 0;
  const maxNonManifold = limits.maxNonManifoldEdges ?? 0;
  if (!nonNegInt(maxDegenerate) || !nonNegInt(maxNonManifold)) {
    throw new MeshComplianceError('INVALID_LOD_LIMIT', '退化面与非流形边上限必须为非负安全整数');
  }
  const errors = [];
  const lods = plan && typeof plan === 'object' ? plan.lods : null;
  if (!Array.isArray(lods) || lods.length === 0) {
    return { valid: false, errors: ['LODS_EMPTY_OR_INVALID'] };
  }
  let prevBudget = Infinity, prevError = -Infinity;
  for (let i = 0; i < lods.length; i++) {
    const lod = lods[i];
    const tag = `lod[${i}]`;
    if (!lod || typeof lod !== 'object' || lod.level !== i) errors.push(`${tag}: 层级必须严格从 0 连续递增`);
    if (!posInt(lod?.triangleBudget)) errors.push(`${tag}: triangleBudget 必须是正安全整数`);
    else if (lod.triangleBudget >= prevBudget) errors.push(`${tag}: 三角面预算必须逐级严格递减`);
    if (!validError(lod?.maxError)) errors.push(`${tag}: maxError 必须是 [0, 1) 内有限数（拒绝 NaN/Inf/越界）`);
    else if (lod.maxError < prevError) errors.push(`${tag}: maxError 误差阈值不得随 LOD 降低`);
    if (!Number.isInteger(lod?.vertexCacheTarget) || lod.vertexCacheTarget < 16 || lod.vertexCacheTarget > 64) {
      errors.push(`${tag}: vertexCacheTarget 必须是 [16, 64] 整数`);
    }
    if (!Number.isFinite(lod?.overdrawThreshold) || lod.overdrawThreshold <= 0 || lod.overdrawThreshold > 2) {
      errors.push(`${tag}: overdrawThreshold 必须是 (0, 2] 有限数`);
    }
    if (!nonNegInt(lod?.degenerateTriangles) || lod.degenerateTriangles > maxDegenerate) {
      errors.push(`${tag}: 退化三角形超出预算（上限 ${maxDegenerate}）`);
    }
    if (!nonNegInt(lod?.nonManifoldEdges) || lod.nonManifoldEdges > maxNonManifold) {
      errors.push(`${tag}: 非流形边超出预算（上限 ${maxNonManifold}）`);
    }
    prevBudget = lod?.triangleBudget ?? prevBudget;
    prevError = typeof lod?.maxError === 'number' ? lod.maxError : prevError;
  }
  return { valid: errors.length === 0, errors };
}

/** 由源面数与各级目标预算生成确定性 LOD 阶梯并同步校验。 */
export function planDeterministicLods({ budgets, maxErrors, vertexCacheTarget = 32, overdrawThreshold = 1.5 } = {}) {
  if (!Array.isArray(budgets) || !Array.isArray(maxErrors) || budgets.length !== maxErrors.length) {
    throw new MeshComplianceError('INVALID_LOD_SPEC', 'budgets 与 maxErrors 必须是等长数组');
  }
  const lods = budgets.map((triangleBudget, i) => ({
    level: i, triangleBudget, maxError: maxErrors[i], vertexCacheTarget, overdrawThreshold,
    degenerateTriangles: 0, nonManifoldEdges: 0,
  }));
  return { lods, ...validateMeshoptLodPlan({ lods }) };
}

/** 仅构造 meshoptimizer 官方 gltfpack CLI 参数数组，绝不执行子进程；任何注入字符或越界数值直接抛错。 */
export function buildGltfpackArgs({ input, output, triangleBudget, maxError } = {}) {
  assertSafeAssetPath(input, 'input');
  assertSafeAssetPath(output, 'output');
  if (!posInt(triangleBudget)) throw new MeshComplianceError('INVALID_LOD_ARG', 'triangleBudget 必须是正安全整数');
  if (!validError(maxError)) throw new MeshComplianceError('INVALID_LOD_ARG', 'maxError 必须是 [0, 1) 内有限数');
  return Object.freeze(['-i', input, '-o', output, '-st', String(triangleBudget), '-se', String(maxError)]);
}
