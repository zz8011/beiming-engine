// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
// 做法参考 pascalorg/editor@470a4857:packages/nodes/src/shared/node-batch/{store.ts:30-32,batch-upload.ts:17-56,grouped.ts:8-101}
// 做法参考 pascalorg/editor@470a4857:packages/viewer/src/engine/compiler/merged-page.ts:27-34

// 无头 BatchedMesh 缓冲工具（零 React、零 DOM、~120 LOC）：
// 1. sortByGeometryThenDepth：按几何起始偏移合并 multi-draw，同时同几何按深度从近到远保 early-Z；
// 2. guardBatchUpload：WeakMap 逐字 diff 拦截 _indirectTexture，静帧/未变帧零上传；
// 3. flipNegativeDeterminantWinding：负行列式镜像矩阵自动翻转三角绕序；
// 4. splitGroupedGeometry：拆分多材质几何组并按顶点数 <= 65535 自动选 Uint16Array / Uint32Array。

/** 按 (start, z) 排序批次条目：合并同几何绘制调用，同几何保持前到后 early-Z 顺序。 */
export function sortByGeometryThenDepth(list) {
  if (!Array.isArray(list)) throw new TypeError('sortByGeometryThenDepth 需要数组');
  return list.sort((a, b) => (a.start - b.start) || (a.z - b.z));
}

function toU32View(data) {
  if (!ArrayBuffer.isView(data)) return null;
  if (data instanceof Uint32Array) return data;
  if (data.byteOffset % 4 === 0 && data.byteLength % 4 === 0) {
    return new Uint32Array(data.buffer, data.byteOffset, data.byteLength / 4);
  }
  return null;
}

function sameU32(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * 拦截 BatchedMesh 的 _indirectTexture 上传：以纹理对象为 WeakMap 键缓存上一次已上传快照，
 * 内容未变化时跳过 backend.updateTexture，彻底消除静帧与未变更帧的冗余拷贝。
 */
export function guardBatchUpload(batched, backend = null) {
  if (!batched || typeof batched !== 'object') {
    throw new TypeError('guardBatchUpload 需要 BatchedMesh 对象');
  }
  const uploadedByTexture = new WeakMap();
  let uploadedCount = 0;
  let skippedCount = 0;

  function indirectView(texture) {
    return texture && texture === batched._indirectTexture ? toU32View(texture.image?.data) : null;
  }

  function shouldUpload(texture, view = indirectView(texture)) {
    return !sameU32(uploadedByTexture.get(texture), view);
  }

  function wrapBackend(targetBackend) {
    if (!targetBackend || typeof targetBackend.updateTexture !== 'function') {
      throw new TypeError('wrapBackend 需要提供带 updateTexture 方法的渲染后端对象');
    }
    const origUpdateTexture = targetBackend.updateTexture;
    targetBackend.updateTexture = function guardedUpdateTexture(texture, ...rest) {
      const view = indirectView(texture);
      if (!shouldUpload(texture, view)) {
        skippedCount++;
        return undefined;
      }
      const snapshot = view && new Uint32Array(view);
      uploadedByTexture.delete(texture);
      const result = origUpdateTexture.call(this, texture, ...rest);
      if (snapshot) {
        uploadedByTexture.set(texture, snapshot);
        uploadedCount++;
      }
      return result;
    };
    return () => {
      targetBackend.updateTexture = origUpdateTexture;
    };
  }

  const unwrap = backend ? wrapBackend(backend) : null;
  return {
    shouldUpload,
    wrapBackend,
    unwrap,
    stats: () => ({ uploadedCount, skippedCount }),
  };
}

function matrixDeterminant(matrix) {
  if (matrix && typeof matrix.determinant === 'function') return matrix.determinant();
  const e = matrix?.elements ?? matrix;
  if (!e || e.length < 16) {
    throw new TypeError('flipNegativeDeterminantWinding 需要 Matrix4 或长度为 16 的列主序矩阵数组');
  }
  const n11 = e[0], n12 = e[4], n13 = e[8], n14 = e[12];
  const n21 = e[1], n22 = e[5], n23 = e[9], n24 = e[13];
  const n31 = e[2], n32 = e[6], n33 = e[10], n34 = e[14];
  const n41 = e[3], n42 = e[7], n43 = e[11], n44 = e[15];
  return (
    n41 * (+n14 * n23 * n32 - n13 * n24 * n32 - n14 * n22 * n33 + n12 * n24 * n33 + n13 * n22 * n34 - n12 * n23 * n34)
    + n42 * (+n11 * n23 * n34 - n11 * n24 * n33 + n14 * n21 * n33 - n13 * n21 * n34 + n13 * n24 * n31 - n14 * n23 * n31)
    + n43 * (+n11 * n24 * n32 - n11 * n22 * n34 - n14 * n21 * n32 + n12 * n21 * n34 + n14 * n22 * n31 - n12 * n24 * n31)
    + n44 * (-n13 * n22 * n31 - n11 * n23 * n32 + n11 * n22 * n33 + n13 * n21 * n32 - n12 * n21 * n33 + n12 * n23 * n31)
  );
}

/** 负行列式变换矩阵时对调每个三角形的索引 i <-> i+2（无索引时对调顶点属性），保持外向 CCW 绕序。 */
export function flipNegativeDeterminantWinding(geometry, matrix) {
  if (!geometry || typeof geometry !== 'object') throw new TypeError('flipNegativeDeterminantWinding 需要 geometry');
  if (!(matrixDeterminant(matrix) < 0)) return false;

  const index = geometry.index ?? geometry.getIndex?.();
  if (index?.array) {
    const arr = index.array;
    for (let i = 0; i + 2 < arr.length; i += 3) {
      const tmp = arr[i];
      arr[i] = arr[i + 2];
      arr[i + 2] = tmp;
    }
    index.needsUpdate = true;
    return true;
  }

  const pos = geometry.attributes?.position;
  if (!pos?.array) throw new TypeError('非索引几何体必须提供 attributes.position');
  for (const attr of Object.values(geometry.attributes)) {
    const itemSize = attr?.itemSize;
    if (!itemSize) continue;
    if (attr.isInterleavedBufferAttribute === true) {
      // 交错属性只在自己 offset 的切片内按整顶点 stride 对调第 1、3 顶点（i <-> i+2），不绞乱共享缓冲
      const arr = attr.data?.array;
      const stride = attr.data?.stride;
      const count = attr.count ?? 0;
      if (!arr || !stride || count < 3) continue;
      const offset = attr.offset ?? 0;
      for (let t = 0; t + 2 < count; t += 3) {
        const a = t * stride + offset;
        const c = (t + 2) * stride + offset;
        for (let k = 0; k < itemSize; k++) {
          const tmp = arr[a + k];
          arr[a + k] = arr[c + k];
          arr[c + k] = tmp;
        }
      }
      attr.needsUpdate = true;
      continue;
    }
    const arr = attr?.array;
    if (!arr) continue;
    const stride = itemSize * 3;
    for (let base = 0; base + stride <= arr.length; base += stride) {
      for (let k = 0; k < itemSize; k++) {
        const a = base + k;
        const c = base + itemSize * 2 + k;
        const tmp = arr[a];
        arr[a] = arr[c];
        arr[c] = tmp;
      }
    }
    attr.needsUpdate = true;
  }
  return true;
}

/** 在源几何里找能保持目标 TypedArray 类型的标准 BufferAttribute 构造器（交错属性不得作为候选）。 */
function findStandardBufferAttributeCtor(source, targetArray) {
  const seeds = [source.index?.constructor, ...Object.values(source.attributes ?? {}).map((a) => (a?.isInterleavedBufferAttribute === true ? null : a?.constructor))].filter(Boolean);
  for (const seed of new Set(seeds)) {
    let Ctor = seed;
    while (typeof Ctor === 'function' && Ctor !== Function.prototype) {
      try {
        const inst = new Ctor(targetArray, 1);
        if (inst?.isBufferAttribute === true && inst.array?.constructor === targetArray.constructor) return Ctor;
      } catch { /* 这个候选不能当属性构造器用，换下一个 */ }
      Ctor = Object.getPrototypeOf(Ctor);
    }
  }
  return null;
}

/** 能保持索引数组类型的属性构造器：Float32BufferAttribute 之类会把 Uint16 / Uint32 索引转成浮点数组。 */
function indexAttributeCtor(source, indexArray) {
  const Ctor = findStandardBufferAttributeCtor(source, indexArray);
  if (Ctor) return Ctor;
  throw new TypeError('splitGroupedGeometry 找不到能保持无符号整数索引类型的 BufferAttribute 构造器');
}

function makeSubGeometry(source, attributes, indexArray, materialIndex) {
  if (typeof source.constructor === 'function' && source.isBufferGeometry) {
    const sub = new source.constructor();
    let ctorSource = source;
    if (!source.index && Object.values(source.attributes).every((attr) => attr.isInterleavedBufferAttribute)) {
      // Three 在子几何上创建临时索引，它的构造器链包含标准 BufferAttribute。
      sub.setIndex([]);
      ctorSource = sub;
    }
    for (const [name, { array, itemSize, normalized }] of Object.entries(attributes)) {
      const srcAttr = source.attributes[name];
      const AttrCtor = srcAttr?.isInterleavedBufferAttribute === true
        ? findStandardBufferAttributeCtor(ctorSource, array)
        : srcAttr?.constructor;
      if (!AttrCtor) {
        throw new TypeError('splitGroupedGeometry 找不到能构造标准 BufferAttribute 的构造器');
      }
      sub.setAttribute(name, new AttrCtor(array, itemSize, normalized));
    }
    if (indexArray) {
      const IdxCtor = indexAttributeCtor(ctorSource, indexArray);
      sub.setIndex(new IdxCtor(indexArray, 1));
    }
    sub.userData = { ...(sub.userData ?? {}), materialIndex };
    return sub;
  }
  return {
    attributes,
    index: indexArray ? { array: indexArray, itemSize: 1 } : null,
    materialIndex,
  };
}

/**
 * 将多材质组几何体拆分为独立紧致子几何体，并根据子几何顶点数 <= 65535 自动选用 Uint16Array 或 Uint32Array。
 */
export function splitGroupedGeometry(source) {
  if (!source?.attributes?.position) {
    throw new TypeError('splitGroupedGeometry 需要包含 attributes.position 的几何体');
  }
  const srcIndex = source.index?.array ?? null;
  const totalCount = srcIndex ? srcIndex.length : source.attributes.position.count;
  const groups = Array.isArray(source.groups) && source.groups.length > 0
    ? source.groups
    : [{ start: 0, count: totalCount, materialIndex: 0 }];

  const attrEntries = Object.entries(source.attributes);
  const parts = [];

  for (const group of groups) {
    const start = group.start ?? 0;
    const rawCount = Number.isFinite(group.count) ? group.count : (totalCount - start);
    const end = Math.min(totalCount, start + rawCount);
    if (end <= start) continue;

    const remap = new Map();
    const oldVerts = [];
    const newIndices = [];
    for (let i = start; i < end; i++) {
      const oldIdx = srcIndex ? srcIndex[i] : i;
      let mapped = remap.get(oldIdx);
      if (mapped === undefined) {
        mapped = oldVerts.length;
        remap.set(oldIdx, mapped);
        oldVerts.push(oldIdx);
      }
      newIndices.push(mapped);
    }

    const vertCount = oldVerts.length;
    const outAttrs = {};
    for (const [name, attr] of attrEntries) {
      const itemSize = attr.itemSize;
      const TypedCtor = attr.array.constructor;
      const out = new TypedCtor(vertCount * itemSize);
      const interleaved = attr.isInterleavedBufferAttribute === true;
      const stride = interleaved ? attr.data.stride : itemSize;
      const offset = interleaved ? attr.offset : 0;
      for (let nv = 0; nv < vertCount; nv++) {
        const ov = oldVerts[nv];
        const srcOff = ov * stride + offset;
        const dstOff = nv * itemSize;
        for (let k = 0; k < itemSize; k++) out[dstOff + k] = attr.array[srcOff + k];
      }
      outAttrs[name] = { array: out, itemSize, count: vertCount, normalized: Boolean(attr.normalized) };
    }

    const IndexCtor = vertCount <= 65535 ? Uint16Array : Uint32Array;
    const indexArray = IndexCtor.from(newIndices);
    parts.push({
      materialIndex: group.materialIndex ?? 0,
      geometry: makeSubGeometry(source, outAttrs, indexArray, group.materialIndex ?? 0),
      vertCount,
      indexArray,
    });
  }
  return parts;
}
