// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine

// RawMesh <-> THREE.BufferGeometry 边界桥接：
// 唯一允许把纯同构 core/media/geom/raw-mesh.mjs 与 three-webgpu BufferGeometry 互转的后端层模块（严格遵守 core/backends -> core/media DAG）。

import { createRawMesh, validateRawMesh } from '../../media/geom/raw-mesh.mjs';

// normalized 整数属性按 GPU 规范解码：无符号 c/(2^b-1)，有符号 clamp(c/(2^(b-1)-1), -1, 1)
const NORMALIZED_DENOM = { Int8Array: 127, Uint8Array: 255, Uint8ClampedArray: 255, Int16Array: 32767, Uint16Array: 65535, Int32Array: 2147483647, Uint32Array: 4294967295 };

function copyAttribute(attr, vertCount, label, FloatArray) {
  const { itemSize, normalized, isInterleavedBufferAttribute } = attr;
  const array = isInterleavedBufferAttribute ? attr.data.array : attr.array;
  const stride = isInterleavedBufferAttribute ? attr.data.stride : itemSize;
  const offset = isInterleavedBufferAttribute ? attr.offset : 0;
  if (!Number.isSafeInteger(stride) || !Number.isSafeInteger(offset) || offset < 0 || offset + itemSize > stride) {
    throw new RangeError(`${label} 的 stride 或 offset 不合法`);
  }
  if (!ArrayBuffer.isView(array) || array.length !== vertCount * stride) {
    throw new RangeError(`${label} 缓冲长度不合法（预期 ${vertCount * stride}，收到 ${array?.length}）`);
  }
  const out = new FloatArray(vertCount * itemSize);
  const denom = normalized ? NORMALIZED_DENOM[array.constructor.name] : 0;
  for (let v = 0; v < vertCount; v++) {
    for (let k = 0; k < itemSize; k++) {
      const value = array[v * stride + offset + k];
      out[v * itemSize + k] = denom ? Math.max(-1, value / denom) : value;
    }
  }
  return out;
}

/**
 * 将 THREE.BufferGeometry（或兼容结构）转为冻结且经 Fail-Closed 校验的 RawMesh。
 * 保留 Float64 顶点精度，无索引几何自动生成连续三角形索引。
 */
export function fromBufferGeometry(geometry, extras = {}) {
  if (!geometry?.attributes?.position) {
    throw new TypeError('fromBufferGeometry 需要带 attributes.position 的 BufferGeometry');
  }
  const pos = geometry.attributes.position;
  if (pos.itemSize !== 3) {
    throw new RangeError(`position.itemSize 必须是 3，收到 ${pos.itemSize}`);
  }
  const vertCount = pos.count ?? (pos.isInterleavedBufferAttribute
    ? pos.data.array.length / pos.data.stride : pos.array.length / pos.itemSize);
  if (!Number.isInteger(vertCount) || vertCount < 0) {
    throw new RangeError(`无效的顶点数量：${vertCount}`);
  }
  const verts = copyAttribute(pos, vertCount, 'position', Float64Array);

  let tris;
  const idx = geometry.index ?? geometry.getIndex?.();
  if (idx?.array) {
    if (idx.array.length % 3 !== 0) {
      throw new RangeError(`index 长度必须是 3 的倍数，收到 ${idx.array.length}`);
    }
    tris = new Uint32Array(idx.array.length);
    for (let i = 0; i < idx.array.length; i++) tris[i] = idx.array[i];
  } else {
    if (vertCount % 3 !== 0) {
      throw new RangeError(`非索引几何顶点数必须是 3 的倍数，收到 ${vertCount}`);
    }
    tris = new Uint32Array(vertCount);
    for (let i = 0; i < vertCount; i++) tris[i] = i;
  }

  const input = { verts, tris };
  const norm = geometry.attributes.normal;
  if (norm?.array || norm?.isInterleavedBufferAttribute) {
    if (norm.itemSize !== 3) throw new RangeError(`normal.itemSize 必须是 3，收到 ${norm.itemSize}`);
    input.normals = copyAttribute(norm, vertCount, 'normal', Float32Array);
  }
  const uv = geometry.attributes.uv;
  if (uv?.array || uv?.isInterleavedBufferAttribute) {
    if (uv.itemSize !== 2) throw new RangeError(`uv.itemSize 必须是 2，收到 ${uv.itemSize}`);
    input.uvs = copyAttribute(uv, vertCount, 'uv', Float32Array);
  }

  const triMat = extras.triMat ?? geometry.userData?.triMat;
  const triPart = extras.triPart ?? geometry.userData?.triPart;
  const instanceMatrices = extras.instanceMatrices ?? geometry.userData?.instanceMatrices;
  if (triMat !== undefined) input.triMat = triMat;
  if (triPart !== undefined) input.triPart = triPart;
  if (instanceMatrices !== undefined) input.instanceMatrices = instanceMatrices;

  return createRawMesh(input);
}

/**
 * 将 RawMesh 转为 THREE.BufferGeometry（不修改源 RawMesh；顶点数 <= 65535 时自动用 Uint16Array 索引）。
 */
export function toBufferGeometry(rawMesh, THREE) {
  if (!THREE?.BufferGeometry || !THREE?.BufferAttribute) {
    throw new TypeError('toBufferGeometry 需要提供含 BufferGeometry 与 BufferAttribute 的 THREE 命名空间');
  }
  const { vertCount } = validateRawMesh(rawMesh);
  const geometry = new THREE.BufferGeometry();

  const positions = new Float32Array(rawMesh.verts.length);
  for (let i = 0; i < rawMesh.verts.length; i++) positions[i] = rawMesh.verts[i];
  geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));

  const IndexCtor = vertCount <= 65535 ? Uint16Array : Uint32Array;
  const indexArr = new IndexCtor(rawMesh.tris.length);
  for (let i = 0; i < rawMesh.tris.length; i++) indexArr[i] = rawMesh.tris[i];
  geometry.setIndex(new THREE.BufferAttribute(indexArr, 1));

  if (rawMesh.normals !== undefined) {
    geometry.setAttribute('normal', new THREE.BufferAttribute(new Float32Array(rawMesh.normals), 3));
  }
  if (rawMesh.uvs !== undefined) {
    geometry.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(rawMesh.uvs), 2));
  }

  const meta = {};
  if (rawMesh.triMat !== undefined) meta.triMat = rawMesh.triMat;
  if (rawMesh.triPart !== undefined) meta.triPart = rawMesh.triPart;
  if (rawMesh.instanceMatrices !== undefined) meta.instanceMatrices = rawMesh.instanceMatrices;
  if (Object.keys(meta).length > 0) {
    geometry.userData = { ...(geometry.userData ?? {}), ...meta };
  }
  return geometry;
}
