// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import { createHash } from 'node:crypto';

export const COMPLIANCE_STAGES = Object.freeze([
  'ingest', 'topology_sanitize', 'lod_simplify_plan', 'gltf_validate', 'seal_artifact',
]);
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const HEX64 = /^[0-9a-f]{64}$/;

export class MeshComplianceError extends Error {
  constructor(code, message, stage = null) {
    super(message);
    this.name = 'MeshComplianceError';
    this.code = code;
    this.stage = stage;
  }
}

/** 键排序的确定性 JSON：拒绝 NaN/Inf、访问器、危险键、稀疏数组与循环。 */
export function canonicalJson(value, ancestors = new Set(), depth = 0) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(Object.is(value, -0) ? 0 : value);
  if (depth > 32 || typeof value !== 'object' || ancestors.has(value)) {
    throw new MeshComplianceError('INVALID_CANONICAL_VALUE', '值含非有限数、循环、超深或非 JSON 类型');
  }
  const proto = Object.getPrototypeOf(value);
  const isArray = Array.isArray(value);
  if (isArray ? proto !== Array.prototype : proto !== Object.prototype && proto !== null) {
    throw new MeshComplianceError('INVALID_CANONICAL_VALUE', '仅支持普通对象与数组');
  }
  ancestors.add(value);
  let out;
  if (isArray) {
    out = `[${Array.from({ length: value.length }, (_, i) => {
      const desc = Object.getOwnPropertyDescriptor(value, i);
      if (!desc || !('value' in desc)) throw new MeshComplianceError('INVALID_CANONICAL_VALUE', '拒绝稀疏数组或访问器');
      return canonicalJson(desc.value, ancestors, depth + 1);
    }).join(',')}]`;
  } else {
    const parts = Object.keys(value).sort().map(key => {
      if (UNSAFE_KEYS.has(key)) throw new MeshComplianceError('INVALID_CANONICAL_VALUE', `拒绝危险键 ${key}`);
      const desc = Object.getOwnPropertyDescriptor(value, key);
      if (!desc || !('value' in desc)) throw new MeshComplianceError('INVALID_CANONICAL_VALUE', '拒绝访问器属性');
      return `${JSON.stringify(key)}:${canonicalJson(desc.value, ancestors, depth + 1)}`;
    });
    out = `{${parts.join(',')}}`;
  }
  ancestors.delete(value);
  return out;
}

export const canonicalHash = value => createHash('sha256').update(canonicalJson(value)).digest('hex');

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const key of Object.keys(value)) deepFreeze(value[key]);
    Object.freeze(value);
  }
  return value;
}

const signReceipt = (stage, inputHash, payloadHash) => canonicalHash({ stage, inputHash, payloadHash });

function verifyChain(state) {
  if (!state || typeof state !== 'object' || !HEX64.test(state.inputHash) || !Array.isArray(state.receipts)) {
    throw new MeshComplianceError('STATE_TAMPERED', 'DAG 状态结构非法');
  }
  let prev = state.inputHash;
  for (let i = 0; i < state.receipts.length; i++) {
    const r = state.receipts[i];
    const expectedStage = COMPLIANCE_STAGES[i];
    if (!r || r.stage !== expectedStage || r.inputHash !== prev || !HEX64.test(r.payloadHash)
      || r.signature !== signReceipt(expectedStage, prev, r.payloadHash)) {
      throw new MeshComplianceError('STATE_TAMPERED', `阶段 ${expectedStage} 收据哈希链校验失败`);
    }
    prev = r.signature;
  }
  if (state.sealed && state.receipts.length !== COMPLIANCE_STAGES.length) {
    throw new MeshComplianceError('STATE_TAMPERED', '未走完五阶段却存在 sealed 产物');
  }
}

export function createComplianceDag({ assetId, source } = {}) {
  if (typeof assetId !== 'string' || !assetId.trim()) {
    throw new MeshComplianceError('INVALID_ASSET', 'assetId 必须为非空字符串');
  }
  return deepFreeze({ assetId, inputHash: canonicalHash({ assetId, source }), receipts: [], sealed: null });
}

/** 严格按固定拓扑推进；拒绝跳步、回退、重放与失败产物晋升，返回全新冻结状态。 */
export function advanceComplianceDag(state, stage, payload) {
  verifyChain(state);
  if (state.sealed) throw new MeshComplianceError('ALREADY_SEALED', '产物已封存，不可逆状态机拒绝继续推进');
  const expected = COMPLIANCE_STAGES[state.receipts.length];
  if (stage !== expected) {
    throw new MeshComplianceError('INVALID_STAGE_TRANSITION', `期望阶段 ${expected}，收到 ${String(stage)}`, stage);
  }
  let payloadHash;
  try {
    payloadHash = canonicalHash(payload);
  } catch (err) {
    throw new MeshComplianceError('INVALID_PAYLOAD', `阶段载荷不可规范化：${err.message}`, stage);
  }
  if (stage === 'lod_simplify_plan' && payload?.valid !== true) {
    throw new MeshComplianceError('UNVERIFIED_PROMOTION', 'LOD 预算校验未通过，禁止晋升', stage);
  }
  if (stage === 'gltf_validate' && payload?.status !== 'PASS') {
    throw new MeshComplianceError('UNVERIFIED_PROMOTION', 'glTF-Validator 门禁未 PASS，禁止晋升或封存', stage);
  }
  if (stage === 'seal_artifact' && (payload?.gateStatus !== 'PASS' || !HEX64.test(payload?.artifactHash ?? ''))) {
    throw new MeshComplianceError('UNVERIFIED_PROMOTION', '封存需提供 PASS 门禁结论与 64 位 artifactHash', stage);
  }
  const inputHash = state.receipts.at(-1)?.signature ?? state.inputHash;
  const receipt = deepFreeze({ stage, inputHash, payloadHash, signature: signReceipt(stage, inputHash, payloadHash) });
  const receipts = [...state.receipts, receipt];
  const sealed = stage === 'seal_artifact'
    ? deepFreeze({ assetId: state.assetId, artifactHash: payload.artifactHash, sealHash: receipt.signature, stageCount: receipts.length })
    : null;
  return deepFreeze({ assetId: state.assetId, inputHash: state.inputHash, receipts, sealed });
}
