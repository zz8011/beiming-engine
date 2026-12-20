// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
const K256 = Uint32Array.from([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);
const rotr = (x, n) => (x >>> n) | (x << (32 - n));

/** FIPS 180-4 纯 JS SHA-256：零 Node 内置依赖，浏览器/纯 ESM 边界可用。 */
export function sha256Hex(text) {
  const bytes = new TextEncoder().encode(text);
  const padded = new Uint8Array(Math.ceil((bytes.length + 9) / 64) * 64);
  padded.set(bytes); padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(padded.length - 8, Math.floor(bytes.length / 0x20000000));
  view.setUint32(padded.length - 4, (bytes.length << 3) >>> 0);
  const h = Uint32Array.of(0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19);
  const w = new Uint32Array(64);
  for (let off = 0; off < padded.length; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(off + i * 4);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, hh] = h;
    for (let i = 0; i < 64; i++) {
      const t1 = (hh + (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) + ((e & f) ^ (~e & g)) + K256[i] + w[i]) >>> 0;
      const t2 = ((rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) >>> 0;
      hh = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    for (const [i, v] of [a, b, c, d, e, f, g, hh].entries()) h[i] = (h[i] + v) >>> 0;
  }
  return Array.from(h, x => x.toString(16).padStart(8, '0')).join('');
}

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

export const canonicalHash = value => sha256Hex(canonicalJson(value));

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const key of Object.keys(value)) deepFreeze(value[key]);
    Object.freeze(value);
  }
  return value;
}

const signReceipt = (assetId, stage, inputHash, payloadHash) => canonicalHash({ assetId, stage, inputHash, payloadHash });

function verifyChain(state) {
  if (!state || typeof state !== 'object' || typeof state.assetId !== 'string' || !state.assetId.trim()
    || !HEX64.test(state.inputHash) || !Array.isArray(state.receipts)) {
    throw new MeshComplianceError('STATE_TAMPERED', 'DAG 状态结构非法');
  }
  let prev = state.inputHash;
  for (let i = 0; i < state.receipts.length; i++) {
    const r = state.receipts[i];
    const expectedStage = COMPLIANCE_STAGES[i];
    if (!r || r.stage !== expectedStage || r.inputHash !== prev || !HEX64.test(r.payloadHash)
      || r.signature !== signReceipt(state.assetId, expectedStage, prev, r.payloadHash)) {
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
  const receipt = deepFreeze({ stage, inputHash, payloadHash, signature: signReceipt(state.assetId, stage, inputHash, payloadHash) });
  const receipts = [...state.receipts, receipt];
  const sealed = stage === 'seal_artifact'
    ? deepFreeze({ assetId: state.assetId, artifactHash: payload.artifactHash, sealHash: receipt.signature, stageCount: receipts.length })
    : null;
  return deepFreeze({ assetId: state.assetId, inputHash: state.inputHash, receipts, sealed });
}
