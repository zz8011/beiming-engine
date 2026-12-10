// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine

import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import * as THREE from 'three-webgpu/webgpu';
import * as TSL from 'three-webgpu/tsl';
import { createRawMesh, geometryHash } from '../../media/geom/index.mjs';
import {
  flipNegativeDeterminantWinding,
  guardBatchUpload,
  sortByGeometryThenDepth,
  splitGroupedGeometry,
} from './batch-helpers.mjs';
import {
  SHOT_RENDER_RECEIPT_FORMAT,
  appendShotRenderReceipt,
  createShotRenderReceipt,
  spansFrom,
} from './receipt.mjs';
import { fromBufferGeometry, toBufferGeometry } from './three-bridge.mjs';
import { createBatchedIndirectIdNode, createScenePassMrt } from './tsl/mrt-pass.mjs';

test('E4-5 batch-helpers: 排序、WeakMap 零冗余上传、负行列式翻面与多材质拆分', () => {
  // 1. sortByGeometryThenDepth
  const draws = [
    { start: 64, z: 5 },
    { start: 0, z: 10 },
    { start: 0, z: 2 },
    { start: 64, z: 1 },
  ];
  sortByGeometryThenDepth(draws);
  assert.deepEqual(draws, [
    { start: 0, z: 2 },
    { start: 0, z: 10 },
    { start: 64, z: 1 },
    { start: 64, z: 5 },
  ]);

  // 2. guardBatchUpload: 静帧零上传，数据变化才上传
  const indirectTex = { image: { data: new Uint32Array([0, 1, 2, 3]) } };
  const otherTex = { image: { data: new Uint32Array([9]) } };
  const batched = { _indirectTexture: indirectTex };
  const uploaded = [];
  const backend = { updateTexture(tex) { uploaded.push(tex); } };
  const guard = guardBatchUpload(batched, backend);

  backend.updateTexture(indirectTex); // 首次：上传
  backend.updateTexture(indirectTex); // 静帧未变：跳过
  backend.updateTexture(otherTex);    // 其他纹理：透传
  indirectTex.image.data[2] = 7;
  backend.updateTexture(indirectTex); // 内容变化：上传

  assert.equal(uploaded.length, 3);
  assert.deepEqual(guard.stats(), { uploadedCount: 2, skippedCount: 1 });
  guard.unwrap();

  // 3. flipNegativeDeterminantWinding: 正行列式不动，负行列式翻转绕序
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]), 3));
  geo.setIndex(new THREE.BufferAttribute(new Uint16Array([0, 1, 2]), 1));
  assert.equal(flipNegativeDeterminantWinding(geo, new THREE.Matrix4().makeScale(2, 2, 2)), false);
  assert.deepEqual([...geo.index.array], [0, 1, 2]);
  assert.equal(flipNegativeDeterminantWinding(geo, new THREE.Matrix4().makeScale(-1, 1, 1)), true);
  assert.deepEqual([...geo.index.array], [2, 1, 0]);
  geo.dispose();

  // 4. splitGroupedGeometry: 多材质组拆分与 Uint16 / Uint32 自动选择
  const multi = new THREE.BufferGeometry();
  multi.setAttribute('position', new THREE.BufferAttribute(new Float32Array([
    0, 0, 0, 1, 0, 0, 0, 1, 0,
    2, 0, 0, 3, 0, 0, 2, 1, 0,
  ]), 3));
  multi.setIndex(new THREE.BufferAttribute(new Uint32Array([0, 1, 2, 3, 4, 5]), 1));
  multi.addGroup(0, 3, 0);
  multi.addGroup(3, 3, 1);
  const parts = splitGroupedGeometry(multi);
  assert.equal(parts.length, 2);
  assert.equal(parts[0].materialIndex, 0);
  assert.equal(parts[1].materialIndex, 1);
  assert.ok(parts[0].indexArray instanceof Uint16Array);
  assert.deepEqual([...parts[1].indexArray], [0, 1, 2]);
  for (const p of parts) p.geometry.dispose();
  multi.dispose();

  // 超过 65535 顶点的单组自动选用 Uint32Array
  const bigVerts = 65538;
  const bigGeo = {
    attributes: { position: { array: new Float32Array(bigVerts * 3), itemSize: 3, count: bigVerts } },
    index: null,
    groups: [{ start: 0, count: bigVerts, materialIndex: 0 }],
  };
  const bigParts = splitGroupedGeometry(bigGeo);
  assert.ok(bigParts[0].indexArray instanceof Uint32Array);
});

test('guardBatchUpload 透传未对齐的子视图，上传失败后仍允许重试', () => {
  const texture = { image: { data: new Uint8Array(new ArrayBuffer(12), 2, 8) } };
  let attempts = 0;
  const backend = { updateTexture() {
    attempts++;
    if (attempts === 3) throw new Error('上传失败');
    return attempts;
  } };
  const guard = guardBatchUpload({ _indirectTexture: texture }, backend);
  assert.equal(backend.updateTexture(texture), 1);
  assert.equal(backend.updateTexture(texture), 2);
  texture.image.data = new Uint32Array([42]);
  assert.throws(() => backend.updateTexture(texture), /上传失败/);
  assert.equal(guard.shouldUpload(texture), true);
  assert.deepEqual(guard.stats(), { uploadedCount: 0, skippedCount: 0 });
  assert.equal(backend.updateTexture(texture), 4);
  assert.equal(backend.updateTexture(texture), undefined);
  assert.deepEqual(guard.stats(), { uploadedCount: 1, skippedCount: 1 });
});

test('无索引全交错几何按 stride、offset 拆组并桥接 position、normal、uv', () => {
  const geo = new THREE.BufferGeometry();
  const data = new THREE.InterleavedBuffer(new Int16Array([
    99, 2, 3, 4, 0, 0, 32767, 0, 0,
    99, 5, 3, 4, 0, -32768, 0, 32767, 0,
    99, 2, 6, 4, -32767, 0, 0, 0, 32767,
  ]), 9);
  geo.setAttribute('position', new THREE.InterleavedBufferAttribute(data, 3, 1));
  geo.setAttribute('normal', new THREE.InterleavedBufferAttribute(data, 3, 4, true));
  geo.setAttribute('uv', new THREE.InterleavedBufferAttribute(data, 2, 7, true));
  const raw = fromBufferGeometry(geo);
  assert.deepEqual([...raw.verts], [2, 3, 4, 5, 3, 4, 2, 6, 4]);
  assert.deepEqual([...raw.normals], [0, 0, 1, 0, -1, 0, -1, 0, 0]);
  assert.deepEqual([...raw.uvs], [0, 0, 1, 0, 0, 1]);
  const [{ geometry: part }] = splitGroupedGeometry(geo);
  assert.equal(geo.index, null);
  assert.ok(part.index.array instanceof Uint16Array);
  assert.deepEqual([...part.index.array], [0, 1, 2]);
  assert.equal(part.attributes.uv.isBufferAttribute, true);
  assert.equal(part.attributes.uv.normalized, true);
  assert.equal(geometryHash(fromBufferGeometry(part)), geometryHash(raw));
  part.dispose();
  geo.dispose();
});

test('PR #77 R1: 非索引几何体拆分后的索引保持 Uint16 / Uint32，不随 Float32BufferAttribute 变成浮点', () => {
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(new Float32Array(65539 * 3), 3));
  geo.addGroup(0, 3, 0);
  geo.addGroup(3, 65536, 1);
  const parts = splitGroupedGeometry(geo);
  geo.dispose();
  const [small, big] = parts.map((p) => p.geometry.index.array);
  assert.ok(small instanceof Uint16Array, `3 顶点子几何的索引应是 Uint16Array，实际是 ${small.constructor.name}`);
  assert.ok(big instanceof Uint32Array, `65536 顶点子几何的索引应是 Uint32Array，实际是 ${big.constructor.name}`);
  assert.deepEqual([...small], [0, 1, 2]);
  for (const p of parts) p.geometry.dispose();
});

test('E4-5 BatchedMesh indirectId TSL 节点: 通过 _indirectTexture 与 drawIndex/instanceIndex 构造逐实例 ID', async () => {
  const boxGeo = new THREE.BoxGeometry(1.1, 1.1, 1.1);
  const mat = new THREE.MeshBasicMaterial({ color: 0xffffff });
  const batch = new THREE.BatchedMesh(4, 256, 512, mat);
  const gId = batch.addGeometry(boxGeo);
  batch.addInstance(gId);
  batch.addInstance(gId);
  batch.addInstance(gId);
  try {
    const indirectNode = createBatchedIndirectIdNode(TSL, batch);
    assert.ok(indirectNode, '应成功构造 BatchedMesh indirectId varying 节点');
    const mrtNode = createScenePassMrt(
      { THREE, TSL },
      (o) => (o === batch ? { baseId: 10, perInstance: 1, widthMul: 1.5, alpha: 1 } : null),
      { resolveInstanceId: () => indirectNode },
    );
    assert.equal(mrtNode.getBlendMode('inkId')?.blending, THREE.MaterialBlending);
    assert.throws(() => createBatchedIndirectIdNode(TSL, {}), TypeError);
  } finally {
    boxGeo.dispose();
    mat.dispose();
    batch.dispose();
  }
});

test('three-bridge: RawMesh <-> THREE.BufferGeometry 无损往返与 DAG 方向校验', () => {
  const raw = createRawMesh({
    verts: new Float64Array([0, 0, 0, 1, 0, 0, 0, 1, 0]),
    tris: new Uint32Array([0, 1, 2]),
    normals: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]),
    uvs: new Float32Array([0, 0, 1, 0, 0, 1]),
    triMat: new Uint16Array([2]),
    triPart: new Uint32Array([5]),
  });
  const bg = toBufferGeometry(raw, THREE);
  try {
    assert.ok(bg.index.array instanceof Uint16Array);
    const back = fromBufferGeometry(bg);
    assert.equal(geometryHash(back), geometryHash(raw));
    assert.deepEqual([...back.triMat], [2]);
    assert.deepEqual([...back.triPart], [5]);
  } finally {
    bg.dispose();
  }
  assert.throws(() => fromBufferGeometry({}), TypeError);
});

test('PR #77 R1: normalized 整数 UV / Normal 属性按 GPU 归一化语义解码后写入 RawMesh', () => {
  const bg = new THREE.BufferGeometry();
  bg.setAttribute('position', new THREE.Float32BufferAttribute([0, 0, 0, 1, 0, 0, 0, 1, 0], 3));
  bg.setAttribute('uv', new THREE.BufferAttribute(new Uint16Array([0, 0, 65535, 0, 0, 65535]), 2, true));
  bg.setAttribute('normal', new THREE.BufferAttribute(new Int8Array([0, 0, 127, 0, 0, -128, 0, -127, 127]), 3, true));
  const raw = fromBufferGeometry(bg);
  bg.dispose();
  assert.deepEqual([...raw.uvs], [0, 0, 1, 0, 0, 1]);
  assert.deepEqual([...raw.normals], [0, 0, 1, 0, 0, -1, 0, -1, 1]);
  // 未标 normalized 的整数 UV 原值照抄，不除以 255
  const plain = new THREE.BufferGeometry();
  plain.setAttribute('position', new THREE.Float32BufferAttribute([0, 0, 0, 1, 0, 0, 0, 1, 0], 3));
  plain.setAttribute('uv', new THREE.BufferAttribute(new Uint8Array([0, 0, 1, 0, 0, 1]), 2));
  assert.deepEqual([...fromBufferGeometry(plain).uvs], [0, 0, 1, 0, 0, 1]);
  plain.dispose();
});

test('E4-8 ShotRenderReceipt: spansFrom 钳位倒退时间戳、摘要计算与 NDJSON 落盘', async (t) => {
  // 模拟一次倒退时间戳（2000n -> 1500n），必须钳位为 0 并记录 clamped=1
  const gpuTiming = spansFrom(
    ['scene', 'ink:edge', 'ink:stroke', 'bloom', 'grade', null],
    [1_000_000n, 3_500_000n, 3_000_000n, 4_200_000n, 5_200_000n, 6_200_000n],
  );
  assert.equal(gpuTiming.clamped, 1);

  const pixels = new Uint8Array([10, 20, 30, 255]);
  const receipt = createShotRenderReceipt({
    jobId: 'job_001',
    shotId: 's01',
    frame: 4,
    gpuTiming,
    timingMs: { queueWaitMs: 0.5, assetPrepMs: 1.2, shaderCompileMs: 0, readbackEncodeMs: 0.8, wallTotalMs: 7.7 },
    gpuCounters: { pipelinesCompiled: 1, bytesUploaded: 4096, vramPeakMB: 128 },
    cache: { stateKeyHit: false, shaderBlobCacheHit: true, assetCacheHit: true },
    pixels,
  });

  assert.equal(receipt.format, SHOT_RENDER_RECEIPT_FORMAT);
  assert.equal(receipt.gpuPassesMs.geometry, 2.5);
  assert.equal(receipt.gpuPassesMs.inkOutline, 1.2);
  assert.equal(receipt.gpuPassesMs.postGrade, 2.0);
  assert.equal(receipt.gpuCounters.clampedTimestamps, 1);
  assert.equal(receipt.gpuCounters.timestampSource, 'webgpu-timestamp-query');
  assert.match(receipt.determinism.frameSha256, /^sha256:[0-9a-f]{64}$/);
  assert.equal(receipt.cache.shaderBlobCacheHit, true);

  const dir = await mkdtemp(join(tmpdir(), 'beiming-receipt-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const jsonlPath = join(dir, 'jobs', 'job_001', 'receipts.jsonl');
  await appendShotRenderReceipt(jsonlPath, receipt);
  await appendShotRenderReceipt(jsonlPath, { jobId: 'job_001', shotId: 's01', frame: 5 });
  const lines = (await readFile(jsonlPath, 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(lines.length, 2);
  assert.equal(lines[0].frame, 4);
  assert.equal(lines[1].frame, 5);
  assert.equal(lines[1].format, 'shot-render-receipt/1.0');
});

test('PR #77 R2 P1-1: 标准与交错非索引几何翻面只调换各属性自己的顶点，不绞乱共享缓冲', () => {
  const std = new THREE.BufferGeometry();
  std.setAttribute('position', new THREE.BufferAttribute(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]), 3));
  assert.equal(flipNegativeDeterminantWinding(std, new THREE.Matrix4().makeScale(-1, 1, 1)), true);
  assert.deepEqual([...std.attributes.position.array], [0, 1, 0, 1, 0, 0, 0, 0, 0]);
  std.dispose();

  const ib = new THREE.InterleavedBuffer(new Float32Array([
    0, 0, 0, 0, 0,
    1, 0, 0, 1, 0,
    0, 1, 0, 0, 1,
  ]), 5);
  const ig = new THREE.BufferGeometry();
  ig.setAttribute('position', new THREE.InterleavedBufferAttribute(ib, 3, 0));
  ig.setAttribute('uv', new THREE.InterleavedBufferAttribute(ib, 2, 3));
  assert.equal(flipNegativeDeterminantWinding(ig, new THREE.Matrix4().makeScale(-1, 1, 1)), true);
  assert.deepEqual([...ib.array], [0, 1, 0, 0, 1, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0]);
  assert.equal(ig.attributes.position.getY(0), 1);
  assert.equal(ig.attributes.uv.getY(0), 1);
  ig.dispose();
});

test('PR #77 R2 P1-2: splitGroupedGeometry 对含 InterleavedBufferAttribute 的真实几何反交错拆分', () => {
  const ib = new THREE.InterleavedBuffer(new Float32Array([
    0, 0, 0, 0, 0,
    1, 0, 0, 1, 0,
    0, 1, 0, 0, 1,
    2, 0, 0, 0.5, 0.5,
    3, 0, 0, 0.75, 0.25,
    2, 1, 0, 1, 1,
  ]), 5);
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.InterleavedBufferAttribute(ib, 3, 0));
  geo.setAttribute('uv', new THREE.InterleavedBufferAttribute(ib, 2, 3));
  geo.setIndex(new THREE.BufferAttribute(new Uint32Array([0, 1, 2, 3, 4, 5]), 1));
  geo.addGroup(0, 3, 0);
  geo.addGroup(3, 3, 1);
  const parts = splitGroupedGeometry(geo);
  geo.dispose();
  assert.equal(parts.length, 2);
  const p0 = parts[0].geometry;
  assert.equal(p0.attributes.position.isBufferAttribute, true);
  assert.deepEqual([...p0.attributes.position.array], [0, 0, 0, 1, 0, 0, 0, 1, 0]);
  assert.deepEqual([...p0.attributes.uv.array], [0, 0, 1, 0, 0, 1]);
  assert.deepEqual([...p0.index.array], [0, 1, 2]);
  const p1 = parts[1].geometry;
  assert.deepEqual([...p1.attributes.position.array], [2, 0, 0, 3, 0, 0, 2, 1, 0]);
  assert.deepEqual([...p1.attributes.uv.array], [0.5, 0.5, 0.75, 0.25, 1, 1]);
  for (const p of parts) p.geometry.dispose();
});

test('PR #77 R2 P1-3: fromBufferGeometry 归一化整数 position 按 GPU 语义解码（含 Uint8ClampedArray）', () => {
  for (const [Ctor, max] of [[Uint16Array, 65535], [Uint8ClampedArray, 255]]) {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(new Ctor([0, 0, 0, max, 0, 0, 0, max, 0]), 3, true));
    assert.deepEqual([...fromBufferGeometry(g).verts], [0, 0, 0, 1, 0, 0, 0, 1, 0]);
    g.dispose();
  }
});

test('回执外部摘要只接受完整的 SHA-256，带前缀和裸摘要均可重放', () => {
  const hex = 'aB'.repeat(32);
  const make = (frameSha256) => createShotRenderReceipt({
    jobId: 'job', shotId: 'shot', frame: 0, determinism: { frameSha256 },
  });
  for (const valid of [hex, `sha256:${hex}`]) {
    assert.equal(make(valid).determinism.frameSha256, `sha256:${hex.toLowerCase()}`);
  }
  for (const value of ['', 42, hex.slice(1), `${hex}0`, `${hex}\n`, 'g'.repeat(64), `sha256:${hex} `]) {
    assert.throws(() => make(value), /frameSha256/);
  }
});

test('回执单次追加失败可恢复，并发大行按调用顺序完整落盘', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'beiming-receipts-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'receipts.jsonl');
  const inputs = Array.from({ length: 12 }, (_, frame) => ({ jobId: 'job', shotId: `${frame}-${'光'.repeat(4096)}`, frame }));
  const failure = assert.rejects(appendShotRenderReceipt(dir, inputs[0]));
  const writes = inputs.map((input) => appendShotRenderReceipt(path, input));
  const receipts = await Promise.all(writes);
  await failure;
  assert.equal(await readFile(path, 'utf8'), receipts.map((r) => `${JSON.stringify(r)}\n`).join(''));
});

test('PR #77 R2 P1-5: appendShotRenderReceipt 拒绝仅凭 format 字段冒充的畸形回执', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'beiming-receipt-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'receipts.jsonl');
  await assert.rejects(
    () => appendShotRenderReceipt(path, { format: SHOT_RENDER_RECEIPT_FORMAT, frame: 1 }),
    TypeError,
  );
});
