// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
// 做法参考 pascalorg/editor@470a4857:packages/core/src/geometry/hash.ts

// 确定性 64-bit FNV-1a 几何内容哈希：纯同构 JS（零 three、零 Node 内置依赖）。
// 所有多字节数值统一以 little-endian 写入，浮点统一将 -0 规整为 +0，确保跨平台与跨架构逐位一致。

import { createRawMesh, typedArrayKind } from './raw-mesh.mjs';

const FNV64_OFFSET = 0xcbf29ce484222325n;
const FNV64_PRIME = 0x100000001b3n;
const FNV64_MASK = 0xffffffffffffffffn;

const SCRATCH_BUF = new ArrayBuffer(8);
const SCRATCH_VIEW = new DataView(SCRATCH_BUF);
const SCRATCH_U8 = new Uint8Array(SCRATCH_BUF);

function hashByte(state, byte) {
  return ((state ^ BigInt(byte & 0xff)) * FNV64_PRIME) & FNV64_MASK;
}

function hashAscii(state, text) {
  let h = state;
  for (let i = 0; i < text.length; i++) {
    h = hashByte(h, text.charCodeAt(i));
  }
  return hashByte(h, 0);
}

function hashScratchBytes(state, byteCount) {
  let h = state;
  for (let i = 0; i < byteCount; i++) {
    h = hashByte(h, SCRATCH_U8[i]);
  }
  return h;
}

function hashUint32(state, value) {
  SCRATCH_VIEW.setUint32(0, value >>> 0, true);
  return hashScratchBytes(state, 4);
}

function hashFloat64Array(state, arr) {
  let h = hashUint32(state, arr.length);
  for (let i = 0; i < arr.length; i++) {
    const v = arr[i];
    SCRATCH_VIEW.setFloat64(0, v === 0 ? 0 : v, true);
    h = hashScratchBytes(h, 8);
  }
  return h;
}

function hashFloat32Array(state, arr) {
  let h = hashUint32(state, arr.length);
  for (let i = 0; i < arr.length; i++) {
    const v = arr[i];
    SCRATCH_VIEW.setFloat32(0, v === 0 ? 0 : v, true);
    h = hashScratchBytes(h, 4);
  }
  return h;
}

function hashUint32Array(state, arr) {
  let h = hashUint32(state, arr.length);
  for (let i = 0; i < arr.length; i++) {
    SCRATCH_VIEW.setUint32(0, arr[i], true);
    h = hashScratchBytes(h, 4);
  }
  return h;
}

function hashUint16Array(state, arr) {
  let h = hashUint32(state, arr.length);
  for (let i = 0; i < arr.length; i++) {
    SCRATCH_VIEW.setUint16(0, arr[i], true);
    h = hashScratchBytes(h, 2);
  }
  return h;
}

function hashSection(state, name, view) {
  if (view === undefined) {
    return hashAscii(state, `${name}:absent`);
  }
  const kind = typedArrayKind(view);
  if (kind === 'Float64Array') {
    return hashFloat64Array(hashAscii(state, `${name}:f64`), view);
  }
  if (kind === 'Float32Array') {
    return hashFloat32Array(hashAscii(state, `${name}:f32`), view);
  }
  if (kind === 'Uint32Array') {
    return hashUint32Array(hashAscii(state, `${name}:u32`), view);
  }
  if (kind === 'Uint16Array') {
    return hashUint16Array(hashAscii(state, `${name}:u16`), view);
  }
  throw new TypeError(`Unsupported TypedArray in RawMesh.${name}: ${view?.constructor?.name ?? typeof view}`);
}

/**
 * 计算 RawMesh 的确定性 64-bit FNV-1a 内容哈希（16 位小写十六进制字符串）。
 * 前置执行 validateRawMesh（Fail-Closed），并对浮点 -0/+0 做规整，保证几何缓存命中稳定。
 */
export function geometryHash(input) {
  const rawMesh = createRawMesh(input);
  let h = hashAscii(FNV64_OFFSET, 'BM_RAWMESH_V1');
  h = hashSection(h, 'verts', rawMesh.verts);
  h = hashSection(h, 'tris', rawMesh.tris);
  h = hashSection(h, 'normals', rawMesh.normals);
  h = hashSection(h, 'uvs', rawMesh.uvs);
  h = hashSection(h, 'triMat', rawMesh.triMat);
  h = hashSection(h, 'triPart', rawMesh.triPart);
  h = hashSection(h, 'instanceMatrices', rawMesh.instanceMatrices);
  return h.toString(16).padStart(16, '0');
}
