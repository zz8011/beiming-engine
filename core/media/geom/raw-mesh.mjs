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

const OBJECT_CTOR_SRC = Function.prototype.toString.call(Object);

function isPlainObject(value) {
  if (value === null || typeof value !== 'object') return false;
  const proto = Object.getPrototypeOf(value);
  return proto === null || (Object.getPrototypeOf(proto) === null && Object.hasOwn(proto, 'constructor')
    && typeof proto.constructor === 'function'
    && Function.prototype.toString.call(proto.constructor) === OBJECT_CTOR_SRC);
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

// 使用内建品牌读取器，既接受跨 realm 视图，也不会被实例的 Symbol.toStringTag 覆盖。
const readArrayTag = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), Symbol.toStringTag).get;
export const typedArrayKind = view => readArrayTag.call(view);

// ArrayBuffer 内建品牌槽读取器：合法子类与跨 realm 缓冲区都带该槽，SharedArrayBuffer 及伪造 toStringTag 的对象调用即抛 TypeError。
const arrayBufferByteLength = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'byteLength').get;
function isArrayBuffer(value) {
  try {
    arrayBufferByteLength.call(value);
    return true;
  } catch {
    return false;
  }
}

function assertUndetachedView(field, view) {
  if (!typedArrayKind(view)) {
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
  checkBuffers(snapshotMesh(mesh));
  return mesh;
}

function snapshotMesh(input) {
  if (!isPlainObject(input)) throw new TypeError('RawMesh must be a non-null plain object');
  const mesh = {};
  for (const field of RAW_MESH_BUFFER_FIELDS) {
    const view = input[field];
    if (view !== undefined) mesh[field] = view;
  }
  return mesh;
}

function checkBuffers(mesh) {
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
}

/**
 * 严格校验 RawMesh 拓扑与属性缓冲的完整性（Fail-Closed）。
 * 返回冻结后的计数摘要 { vertCount, triCount, instanceCount }。
 */
export function validateRawMesh(mesh) {
  return validateSnapshot(snapshotMesh(mesh));
}

function validateSnapshot(mesh) {
  checkBuffers(mesh);
  const { verts, tris, normals, uvs, triMat, triPart, instanceMatrices } = mesh;

  if (typedArrayKind(verts) !== 'Float64Array') {
    throw new TypeError(`RawMesh.verts must be Float64Array (got ${verts?.constructor?.name ?? typeof verts})`);
  }
  if (verts.length % 3 !== 0) {
    throw new RangeError(`RawMesh.verts length must be a multiple of 3 (got ${verts.length})`);
  }
  assertFiniteFloats('verts', verts);
  const vertCount = verts.length / 3;

  if (typedArrayKind(tris) !== 'Uint32Array') {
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
    if (typedArrayKind(normals) !== 'Float32Array') {
      throw new TypeError(`RawMesh.normals must be Float32Array (got ${normals?.constructor?.name ?? typeof normals})`);
    }
    if (normals.length !== vertCount * 3) {
      throw new RangeError(`RawMesh.normals length ${normals.length} must equal vertCount * 3 (${vertCount * 3})`);
    }
    assertFiniteFloats('normals', normals);
  }

  if (uvs !== undefined) {
    if (typedArrayKind(uvs) !== 'Float32Array') {
      throw new TypeError(`RawMesh.uvs must be Float32Array (got ${uvs?.constructor?.name ?? typeof uvs})`);
    }
    if (uvs.length !== vertCount * 2) {
      throw new RangeError(`RawMesh.uvs length ${uvs.length} must equal vertCount * 2 (${vertCount * 2})`);
    }
    assertFiniteFloats('uvs', uvs);
  }

  if (triMat !== undefined) {
    if (!(typedArrayKind(triMat) === 'Uint16Array' || typedArrayKind(triMat) === 'Uint32Array')) {
      throw new TypeError(`RawMesh.triMat must be Uint16Array or Uint32Array (got ${triMat?.constructor?.name ?? typeof triMat})`);
    }
    if (triMat.length !== triCount) {
      throw new RangeError(`RawMesh.triMat length ${triMat.length} must equal triCount (${triCount})`);
    }
  }

  if (triPart !== undefined) {
    if (!(typedArrayKind(triPart) === 'Uint16Array' || typedArrayKind(triPart) === 'Uint32Array')) {
      throw new TypeError(`RawMesh.triPart must be Uint16Array or Uint32Array (got ${triPart?.constructor?.name ?? typeof triPart})`);
    }
    if (triPart.length !== triCount) {
      throw new RangeError(`RawMesh.triPart length ${triPart.length} must equal triCount (${triCount})`);
    }
  }

  let instanceCount = 0;
  if (instanceMatrices !== undefined) {
    if (!(typedArrayKind(instanceMatrices) === 'Float64Array' || typedArrayKind(instanceMatrices) === 'Float32Array')) {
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
  const mesh = snapshotMesh(input);
  validateSnapshot(mesh);
  return Object.freeze(mesh);
}

/**
 * 收集 RawMesh 中所有可 transfer 的底层 ArrayBuffer 并去重（供 postMessage / structuredClone transfer 使用）。
 * 调用者须拥有每块底层缓冲区的完整所有权（含子视图之外的字节）；共享该缓冲区的其它视图也会被 detach。
 * 校验完整网格后跳过不可 transfer 的 SharedArrayBuffer。
 */
export function collectRawMeshTransferables(input) {
  const mesh = createRawMesh(input);
  const seen = new Set();
  for (const field of RAW_MESH_BUFFER_FIELDS) {
    const view = mesh[field];
    if (view === undefined) continue;
    const { buffer } = view;
    // 内建品牌槽判定而非 toString 标签：ArrayBuffer 子类自定义 Symbol.toStringTag 不得漏收，SharedArrayBuffer 伪造标签不得误收（transfer 会 DataCloneError）。
    if (isArrayBuffer(buffer)) {
      seen.add(buffer);
    }
  }
  return Array.from(seen);
}
