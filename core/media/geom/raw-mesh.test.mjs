// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import {
  assertUndetachedBuffers,
  collectRawMeshTransferables,
  createRawMesh,
  geometryHash,
  isDetachedBuffer,
  validateRawMesh,
} from './index.mjs';

function makeTriangle(extra = {}) {
  return {
    verts: new Float64Array([0, 0, 0, 1, 0, 0, 0, 1, 0]),
    tris: new Uint32Array([0, 1, 2]),
    ...extra,
  };
}

function makeFullMesh() {
  return createRawMesh({
    verts: new Float64Array([0, 0, 0, 1, 0, 0, 0, 1, 0]),
    tris: new Uint32Array([0, 1, 2]),
    normals: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]),
    uvs: new Float32Array([0, 0, 1, 0, 0, 1]),
    triMat: new Uint16Array([3]),
    triPart: new Uint32Array([7]),
    instanceMatrices: new Float64Array([
      1, 0, 0, 0,
      0, 1, 0, 0,
      0, 0, 1, 0,
      0, 0, 0, 1,
    ]),
  });
}

test('createRawMesh / validateRawMesh: 合法最小网格与全字段网格均通过校验并冻结', () => {
  const minimal = createRawMesh(makeTriangle());
  assert.equal(Object.isFrozen(minimal), true);
  assert.deepEqual(validateRawMesh(minimal), { vertCount: 3, triCount: 1, instanceCount: 0 });
  assert.equal(Object.hasOwn(minimal, 'normals'), false);

  const empty = createRawMesh({ verts: new Float64Array(0), tris: new Uint32Array(0) });
  assert.deepEqual(validateRawMesh(empty), { vertCount: 0, triCount: 0, instanceCount: 0 });

  const full = makeFullMesh();
  assert.deepEqual(validateRawMesh(full), { vertCount: 3, triCount: 1, instanceCount: 1 });
  assert.equal(assertUndetachedBuffers(full), full);

  // triMat 支持 Uint32Array，triPart 支持 Uint16Array，instanceMatrices 支持 Float32Array
  const alt = createRawMesh(makeTriangle({
    triMat: new Uint32Array([42]),
    triPart: new Uint16Array([9]),
    instanceMatrices: new Float32Array(32),
  }));
  assert.deepEqual(validateRawMesh(alt), { vertCount: 3, triCount: 1, instanceCount: 2 });
});

test('Fail-Closed: 拒绝 detached ArrayBuffer（verts / tris / 可选属性缓冲）', () => {
  const verts = new Float64Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
  const mesh = createRawMesh({ verts, tris: new Uint32Array([0, 1, 2]) });
  assert.equal(isDetachedBuffer(verts.buffer), false);

  // 通过标准 structuredClone transfer 触发底层 ArrayBuffer detach
  structuredClone(verts, { transfer: [verts.buffer] });
  assert.equal(isDetachedBuffer(verts.buffer), true);

  assert.throws(() => assertUndetachedBuffers(mesh), /detached/i);
  assert.throws(() => validateRawMesh(mesh), /detached/i);
  assert.throws(() => collectRawMeshTransferables(mesh), /detached/i);
  assert.throws(() => geometryHash(mesh), /detached/i);

  // 可选属性缓冲 detached 同样拒绝
  const normals = new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]);
  const withNormals = createRawMesh(makeTriangle({ normals }));
  structuredClone(normals, { transfer: [normals.buffer] });
  assert.throws(() => assertUndetachedBuffers(withNormals), /normals.*detached/i);
  assert.throws(() => validateRawMesh(withNormals), /normals.*detached/i);
  assert.throws(() => geometryHash(withNormals), /normals.*detached/i);
});

test('Fail-Closed: 拒绝 NaN / +Infinity / -Infinity、越界索引、长度不对齐与非 TypedArray', () => {
  // 非对象与普通数组
  for (const bad of [null, undefined, 42, 'mesh', []]) {
    assert.throws(() => createRawMesh(bad), TypeError);
    assert.throws(() => validateRawMesh(bad), TypeError);
  }
  assert.throws(() => createRawMesh({ verts: [0, 0, 0, 1, 0, 0, 0, 1, 0], tris: new Uint32Array([0, 1, 2]) }), TypeError);
  assert.throws(() => createRawMesh({ verts: new Float32Array(9), tris: new Uint32Array([0, 1, 2]) }), TypeError);
  assert.throws(() => createRawMesh({ verts: new Float64Array(9), tris: new Uint16Array([0, 1, 2]) }), TypeError);
  assert.throws(() => createRawMesh({ verts: new Float64Array(9), tris: new DataView(new ArrayBuffer(12)) }), TypeError);

  // NaN / ±Infinity 在所有浮点字段中均被拒收
  for (const badVal of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    assert.throws(() => createRawMesh({ verts: new Float64Array([badVal, 0, 0, 1, 0, 0, 0, 1, 0]), tris: new Uint32Array([0, 1, 2]) }), RangeError);
    assert.throws(() => createRawMesh(makeTriangle({ normals: new Float32Array([0, badVal, 1, 0, 0, 1, 0, 0, 1]) })), RangeError);
    assert.throws(() => createRawMesh(makeTriangle({ uvs: new Float32Array([0, 0, badVal, 0, 0, 1]) })), RangeError);
    const mat = new Float64Array(16);
    mat[12] = badVal;
    assert.throws(() => createRawMesh(makeTriangle({ instanceMatrices: mat })), RangeError);
  }

  // 索引越界与空顶点非空三角形
  assert.throws(() => createRawMesh({ verts: new Float64Array(9), tris: new Uint32Array([0, 1, 3]) }), /out of bounds/);
  assert.throws(() => createRawMesh({ verts: new Float64Array(0), tris: new Uint32Array([0, 0, 0]) }), /out of bounds/);

  // 长度 stride / 对齐错误
  assert.throws(() => createRawMesh({ verts: new Float64Array(8), tris: new Uint32Array(0) }), /multiple of 3/);
  assert.throws(() => createRawMesh({ verts: new Float64Array(9), tris: new Uint32Array([0, 1]) }), /multiple of 3/);
  assert.throws(() => createRawMesh(makeTriangle({ normals: new Float32Array(6) })), /normals length/);
  assert.throws(() => createRawMesh(makeTriangle({ uvs: new Float32Array(4) })), /uvs length/);
  assert.throws(() => createRawMesh(makeTriangle({ triMat: new Uint16Array(2) })), /triMat length/);
  assert.throws(() => createRawMesh(makeTriangle({ triPart: new Uint32Array(2) })), /triPart length/);
  assert.throws(() => createRawMesh(makeTriangle({ instanceMatrices: new Float64Array(15) })), /multiple of 16/);
});

test('collectRawMeshTransferables: 对共享同一底层 ArrayBuffer 的多个视图去重且跳过 SharedArrayBuffer', () => {
  const sharedBuf = new ArrayBuffer(9 * 4 + 6 * 4 + 4 + 4);
  const normals = new Float32Array(sharedBuf, 0, 9);
  const uvs = new Float32Array(sharedBuf, 9 * 4, 6);
  const triMat = new Uint16Array(sharedBuf, 15 * 4, 1);
  const triPart = new Uint16Array(sharedBuf, 15 * 4 + 2, 1);
  const mesh = createRawMesh(makeTriangle({ normals, uvs, triMat, triPart }));

  const transferables = collectRawMeshTransferables(mesh);
  assert.equal(transferables.length, 3);
  assert.equal(new Set(transferables).size, 3);
  assert.ok(transferables.includes(mesh.verts.buffer));
  assert.ok(transferables.includes(mesh.tris.buffer));
  assert.ok(transferables.includes(sharedBuf));

  // 可直接用于 structuredClone transfer（重复 buffer 会抛 DataCloneError）
  const cloned = structuredClone(mesh, { transfer: transferables });
  assert.equal(cloned.verts.length, 9);
  assert.equal(isDetachedBuffer(mesh.verts.buffer), true);

  // SharedArrayBuffer 不可 transfer，必须跳过而非放入列表
  const sab = new SharedArrayBuffer(9 * 8);
  const sabMesh = createRawMesh({ verts: new Float64Array(sab), tris: new Uint32Array([0, 1, 2]) });
  const sabTransfer = collectRawMeshTransferables(sabMesh);
  assert.deepEqual(sabTransfer, [sabMesh.tris.buffer]);
});

test('collectRawMeshTransferables: ArrayBuffer 按内建品牌槽判定，免疫 Symbol.toStringTag 伪造', () => {
  // (a) 合法 ArrayBuffer 子类自定义 toStringTag：按 [object ArrayBuffer] 字符串判定会静默漏收
  class CustomBuffer extends ArrayBuffer {}
  Object.defineProperty(CustomBuffer.prototype, Symbol.toStringTag, { value: 'CustomBuf', configurable: true });
  const custom = new CustomBuffer(9 * 8);
  assert.equal(Object.prototype.toString.call(custom), '[object CustomBuf]');
  const mesh = createRawMesh({ verts: new Float64Array(custom), tris: new Uint32Array([0, 1, 2]) });
  const transferables = collectRawMeshTransferables(mesh);
  assert.deepEqual(transferables, [custom, mesh.tris.buffer]);
  structuredClone(mesh, { transfer: transferables });
  assert.equal(isDetachedBuffer(custom), true);

  // (b) SharedArrayBuffer 覆写 toStringTag 冒充 ArrayBuffer：误收进 transfer list 会触发 DataCloneError
  const sab = new SharedArrayBuffer(9 * 8);
  Object.defineProperty(sab, Symbol.toStringTag, { value: 'ArrayBuffer' });
  assert.equal(Object.prototype.toString.call(sab), '[object ArrayBuffer]');
  const sabMesh = createRawMesh({ verts: new Float64Array(sab), tris: new Uint32Array([0, 1, 2]) });
  const sabTransfer = collectRawMeshTransferables(sabMesh);
  assert.deepEqual(sabTransfer, [sabMesh.tris.buffer]);
  structuredClone(sabMesh, { transfer: sabTransfer });
  assert.equal(isDetachedBuffer(sab), false);
});

test('geometryHash: 16 位小写十六进制确定性、-0/+0 规整、属性变更敏感', () => {
  const posZero = createRawMesh({
    verts: new Float64Array([0, 0, 0, 1, 0, 0, 0, 1, 0]),
    tris: new Uint32Array([0, 1, 2]),
    normals: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]),
    uvs: new Float32Array([0, 0, 1, 0, 0, 1]),
    instanceMatrices: new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
  });
  const negZero = createRawMesh({
    verts: new Float64Array([-0, -0, 0, 1, -0, 0, 0, 1, -0]),
    tris: new Uint32Array([0, 1, 2]),
    normals: new Float32Array([-0, 0, 1, 0, -0, 1, -0, -0, 1]),
    uvs: new Float32Array([-0, 0, 1, -0, -0, 1]),
    instanceMatrices: new Float64Array([1, -0, 0, -0, 0, 1, -0, 0, -0, 0, 1, -0, 0, -0, 0, 1]),
  });

  const hPos = geometryHash(posZero);
  const hNeg = geometryHash(negZero);
  assert.match(hPos, /^[0-9a-f]{16}$/);
  assert.equal(hPos, hNeg, '-0 与 +0 必须产出完全一致的几何哈希');

  // 任意字段微小变化必须改变哈希
  const base = makeFullMesh();
  const hBase = geometryHash(base);

  const mutatedVerts = new Float64Array(base.verts);
  mutatedVerts[3] = 1.0000001;
  assert.notEqual(geometryHash(createRawMesh({ ...base, verts: mutatedVerts })), hBase);

  assert.notEqual(geometryHash(createRawMesh({ ...base, tris: new Uint32Array([0, 2, 1]) })), hBase);

  const mutatedNormals = new Float32Array(base.normals);
  mutatedNormals[2] = -1;
  assert.notEqual(geometryHash(createRawMesh({ ...base, normals: mutatedNormals })), hBase);

  const mutatedUvs = new Float32Array(base.uvs);
  mutatedUvs[2] = 0.5;
  assert.notEqual(geometryHash(createRawMesh({ ...base, uvs: mutatedUvs })), hBase);

  assert.notEqual(geometryHash(createRawMesh({ ...base, triMat: new Uint16Array([4]) })), hBase);
  assert.notEqual(geometryHash(createRawMesh({ ...base, triPart: new Uint32Array([8]) })), hBase);

  const mutatedMat = new Float64Array(base.instanceMatrices);
  mutatedMat[12] = 2;
  assert.notEqual(geometryHash(createRawMesh({ ...base, instanceMatrices: mutatedMat })), hBase);

  // 可选字段缺失 vs 存在必须产出不同哈希
  assert.notEqual(geometryHash(createRawMesh(makeTriangle())), hBase);
});

test('同构纯度守卫: core/media/geom 源码零 three、零 node: 内置导入', () => {
  for (const file of ['index.mjs', 'raw-mesh.mjs', 'hash.mjs']) {
    const src = readFileSync(new URL(`./${file}`, import.meta.url), 'utf8');
    assert.doesNotMatch(src, /from\s+['"](?:three|three-webgpu|node:)/, `${file} 不得导入 three 或 node:*`);
    assert.doesNotMatch(src, /\bprocess\./, `${file} 不得访问 process`);
    assert.doesNotMatch(src, /\bBuffer\./, `${file} 不得依赖 Node Buffer`);
  }
});

test('网格校验与哈希每个字段读取一次', () => {
  for (const fn of [validateRawMesh, createRawMesh, geometryHash, collectRawMeshTransferables]) {
    const mesh = makeTriangle({ normals: new Float32Array(9) });
    const reads = {};
    const observed = Object.fromEntries(Object.entries(mesh));
    for (const field of Object.keys(mesh)) Object.defineProperty(observed, field, { get() {
      reads[field] = (reads[field] ?? 0) + 1;
      assert.equal(reads[field], 1, field);
      return mesh[field];
    } });
    const result = fn(observed);
    if (fn === geometryHash) assert.equal(result, geometryHash(mesh));
  }
});

test('接受其它 realm 的普通网格与缓冲区，拒绝类实例和伪造视图类型', () => {
  const mesh = runInNewContext('({ verts: new Float64Array(9), tris: Uint32Array.of(0, 1, 2) })');
  assert.equal(geometryHash(mesh), geometryHash({ verts: new Float64Array(9), tris: Uint32Array.of(0, 1, 2) }));
  assert.deepEqual(collectRawMeshTransferables(mesh), [mesh.verts.buffer, mesh.tris.buffer]);
  assert.throws(() => createRawMesh(Object.assign(new (class Mesh {})(), mesh)), TypeError);
  const fake = new Uint8Array(9);
  Object.defineProperty(fake, Symbol.toStringTag, { value: 'Float64Array' });
  assert.throws(() => validateRawMesh({ ...mesh, verts: fake }), TypeError);
});

test('transfer 前验证类型、索引及完整底层缓冲区的归属契约', () => {
  assert.throws(() => collectRawMeshTransferables(makeTriangle({ tris: new Uint8Array(3) })), TypeError);
  assert.throws(() => collectRawMeshTransferables(makeTriangle({ tris: Uint32Array.of(0, 1, 9) })), RangeError);
  const buffer = new ArrayBuffer(96);
  const mesh = makeTriangle({ verts: new Float64Array(buffer, 8, 9) });
  assert.ok(collectRawMeshTransferables(mesh).includes(buffer));
});

test('原型链上 constructor 非函数时统一抛出普通对象 TypeError', () => {
  const base = makeTriangle();
  for (const badCtor of [null, 123, {}, 'Object', true]) {
    const proto = Object.create(null);
    proto.constructor = badCtor;
    const exotic = Object.assign(Object.create(proto), base);
    for (const fn of [createRawMesh, validateRawMesh, assertUndetachedBuffers, collectRawMeshTransferables]) {
      assert.throws(() => fn(exotic), { name: 'TypeError', message: /RawMesh must be a non-null plain object/ });
    }
  }
});
