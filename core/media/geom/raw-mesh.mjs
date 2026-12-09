// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
// 做法参考 pascalorg/editor@470a4857:packages/core/src/geometry/buffers.ts

// 纯同构 RawMesh 缓冲契约：零 three 依赖、零 Node 内置依赖，可在主线程与 Web Worker 间零拷贝传递。
// 遵循 Fail-Closed 原则：拒绝 detached ArrayBuffer、NaN/±Infinity、越界三角形索引与非 TypedArray 输入。

export const RAW_MESH_BUFFER_FIELDS = Object.freeze([
  'verts',
  'tris',
  'normals',
  'uvs',
  'triMat',
  'triPart',
  'instanceMatrices',
]);

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * 判断底层 ArrayBuffer 是否已 detached（已通过 postMessage / structuredClone transfer 转移）。
 * 优先使用标准 ES2024 ArrayBuffer.prototype.detached，并在旧运行时用零长视图构造探针兜底。
 */
export function isDetachedBuffer(buffer) {
  if (!buffer || typeof buffer !== 'object') return true;
  if (buffer.detached === true) return true;
  try {
    // SharedArrayBuffer 不可 detach，零长视图探针对其同样安全返回 false
    new Uint8Array(buffer, 0, 0);
    return false;
  } catch {
    /* 底层 ArrayBuffer 已 detached 或非法 */
    return true;
  }
}

function isTypedArrayView(value) {
  return ArrayBuffer.isView(value) && !(value instanceof DataView);
}

function assertUndetachedView(field, view) {
  if (!isTypedArrayView(view)) {
    throw new TypeError(`RawMesh.${field} must be a TypedArray`);
  }
  const { buffer } = view;
  if (isDetachedBuffer(buffer) || (view.length > 0 && buffer.byteLength === 0)) {
    throw new TypeError(`RawMesh.${field} references a detached ArrayBuffer`);
  }
}

function assertFiniteFloats(field, array) {
  for (let i = 0; i < array.length; i++) {
    if (!Number.isFinite(array[i])) {
      throw new RangeError(`RawMesh.${field}[${i}] must be finite (got ${array[i]})`);
    }
  }
}

/**
 * 校验 RawMesh 上所有已出现缓冲字段均未 detached（且均为合法 TypedArray）。
 * 校验通过后原样返回 mesh，便于链式使用。
 */
export function assertUndetachedBuffers(mesh) {
  if (!isPlainObject(mesh)) {
    throw new TypeError('RawMesh must be a non-null plain object');
  }
  if (mesh.verts === undefined) {
    throw new TypeError('RawMesh.verts is required and must be a Float64Array');
  }
  if (mesh.tris === undefined) {
    throw new TypeError('RawMesh.tris is required and must be a Uint32Array');
  }
  for (const field of RAW_MESH_BUFFER_FIELDS) {
    const view = mesh[field];
    if (view !== undefined) assertUndetachedView(field, view);
  }
  return mesh;
}

/**
 * 严格校验 RawMesh 拓扑与属性缓冲的完整性（Fail-Closed）。
 * 返回冻结后的计数摘要 { vertCount, triCount, instanceCount }。
 */
export function validateRawMesh(mesh) {
  assertUndetachedBuffers(mesh);

  const { verts, tris, normals, uvs, triMat, triPart, instanceMatrices } = mesh;

  if (!(verts instanceof Float64Array)) {
    throw new TypeError(`RawMesh.verts must be Float64Array (got ${verts?.constructor?.name ?? typeof verts})`);
  }
  if (verts.length % 3 !== 0) {
    throw new RangeError(`RawMesh.verts length must be a multiple of 3 (got ${verts.length})`);
  }
  assertFiniteFloats('verts', verts);
  const vertCount = verts.length / 3;

  if (!(tris instanceof Uint32Array)) {
    throw new TypeError(`RawMesh.tris must be Uint32Array (got ${tris?.constructor?.name ?? typeof tris})`);
  }
  if (tris.length % 3 !== 0) {
    throw new RangeError(`RawMesh.tris length must be a multiple of 3 (got ${tris.length})`);
  }
  for (let i = 0; i < tris.length; i++) {
    if (tris[i] >= vertCount) {
      throw new RangeError(`RawMesh.tris[${i}] index ${tris[i]} out of bounds for vertCount ${vertCount}`);
    }
  }
  const triCount = tris.length / 3;

  if (normals !== undefined) {
    if (!(normals instanceof Float32Array)) {
      throw new TypeError(`RawMesh.normals must be Float32Array (got ${normals?.constructor?.name ?? typeof normals})`);
    }
    if (normals.length !== vertCount * 3) {
      throw new RangeError(`RawMesh.normals length ${normals.length} must equal vertCount * 3 (${vertCount * 3})`);
    }
    assertFiniteFloats('normals', normals);
  }

  if (uvs !== undefined) {
    if (!(uvs instanceof Float32Array)) {
      throw new TypeError(`RawMesh.uvs must be Float32Array (got ${uvs?.constructor?.name ?? typeof uvs})`);
    }
    if (uvs.length !== vertCount * 2) {
      throw new RangeError(`RawMesh.uvs length ${uvs.length} must equal vertCount * 2 (${vertCount * 2})`);
    }
    assertFiniteFloats('uvs', uvs);
  }

  if (triMat !== undefined) {
    if (!(triMat instanceof Uint16Array || triMat instanceof Uint32Array)) {
      throw new TypeError(`RawMesh.triMat must be Uint16Array or Uint32Array (got ${triMat?.constructor?.name ?? typeof triMat})`);
    }
    if (triMat.length !== triCount) {
      throw new RangeError(`RawMesh.triMat length ${triMat.length} must equal triCount (${triCount})`);
    }
  }

  if (triPart !== undefined) {
    if (!(triPart instanceof Uint16Array || triPart instanceof Uint32Array)) {
      throw new TypeError(`RawMesh.triPart must be Uint16Array or Uint32Array (got ${triPart?.constructor?.name ?? typeof triPart})`);
    }
    if (triPart.length !== triCount) {
      throw new RangeError(`RawMesh.triPart length ${triPart.length} must equal triCount (${triCount})`);
    }
  }

  let instanceCount = 0;
  if (instanceMatrices !== undefined) {
    if (!(instanceMatrices instanceof Float64Array || instanceMatrices instanceof Float32Array)) {
      throw new TypeError(
        `RawMesh.instanceMatrices must be Float64Array or Float32Array (got ${instanceMatrices?.constructor?.name ?? typeof instanceMatrices})`,
      );
    }
    if (instanceMatrices.length % 16 !== 0) {
      throw new RangeError(`RawMesh.instanceMatrices length must be a multiple of 16 (got ${instanceMatrices.length})`);
    }
    assertFiniteFloats('instanceMatrices', instanceMatrices);
    instanceCount = instanceMatrices.length / 16;
  }

  return Object.freeze({ vertCount, triCount, instanceCount });
}

/**
 * 构造并冻结标准 RawMesh 对象（不隐式转换普通数组，严格校验所有缓冲字段）。
 */
export function createRawMesh(input) {
  if (!isPlainObject(input)) {
    throw new TypeError('createRawMesh input must be a non-null plain object');
  }
  const mesh = {
    verts: input.verts,
    tris: input.tris,
  };
  if (input.normals !== undefined) mesh.normals = input.normals;
  if (input.uvs !== undefined) mesh.uvs = input.uvs;
  if (input.triMat !== undefined) mesh.triMat = input.triMat;
  if (input.triPart !== undefined) mesh.triPart = input.triPart;
  if (input.instanceMatrices !== undefined) mesh.instanceMatrices = input.instanceMatrices;
  validateRawMesh(mesh);
  return Object.freeze(mesh);
}

/**
 * 收集 RawMesh 中所有可 transfer 的底层 ArrayBuffer 并去重（供 postMessage / structuredClone transfer 使用）。
 * 自动跳过不可 transfer 的 SharedArrayBuffer，并前置拒绝 detached ArrayBuffer。
 */
export function collectRawMeshTransferables(mesh) {
  assertUndetachedBuffers(mesh);
  const seen = new Set();
  for (const field of RAW_MESH_BUFFER_FIELDS) {
    const view = mesh[field];
    if (view === undefined) continue;
    const { buffer } = view;
    if (buffer instanceof ArrayBuffer) {
      seen.add(buffer);
    }
  }
  return Array.from(seen);
}
