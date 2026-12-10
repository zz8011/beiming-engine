// 北冥引擎 · 一致性探针 objectMask 内存护栏回归（PR #130 复核 R1 P1-3）：
// 默认探针逐帧流式观察、不保留历史帧整张 objectId 掩码；外部共享缓存保留的掩码总字节严格受预算上限约束；
// 跨次按期望掩码与目标 ID 复算 IoU 的既有用法保持成立。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import assert from 'node:assert/strict';
import v8 from 'node:v8';
import vm from 'node:vm';
import { test } from 'node:test';
import { createFramePacket } from '../backends/frame-packet.mjs';
import { CoreError } from '../kernel/errors.mjs';
import { createPackProviderRegistry, createRenderBackendRegistry, validatePackProvider, validateRenderBackend } from '../kernel/spi.mjs';
import { createExecutorDigestCache, runConformanceProbe } from './index.mjs';

const DIGEST = `sha256:${'a'.repeat(64)}`;
const BACKEND = 'ext.mask-probe';
const AOV = Object.freeze(['objectId', 'depth']);
// 外部共享缓存未显式给 maxMaskBytes 时的默认掩码字节上限
const DEFAULT_MAX_MASK_BYTES = 64 * 1024 * 1024;
const MIB = 1024 * 1024;

// 探针帧的 objectId 掩码：前半为 1、后半为 2。
function buildMask(width, height) {
  const mask = new Uint32Array(width * height);
  mask.fill(1, 0, mask.length / 2);
  mask.fill(2, mask.length / 2);
  return mask;
}

// 掩码探针夹具：帧内像素全黑，objectId 层按 buildMask 产出；withObjectId=false 时不带该层，withDepth=true 时附带 depth 层。
function createProbe({ width, height, frames, withObjectId = true, withDepth = false, beforeRender }) {
  const renders = [];
  const backend = validateRenderBackend({
    id: BACKEND,
    canonicalId: BACKEND,
    deviceClass: 'gpu',
    capabilities: Object.freeze({ aov: AOV, sceneQuery: Object.freeze([]) }),
    async open() {
      return {
        executorDigest: DIGEST,
        async renderFrame(frame) {
          renders.push(frame);
          const pixels = new Uint8Array(width * height * 4);
          const aux = new Map();
          if (withObjectId) aux.set('objectId', buildMask(width, height));
          if (withDepth) aux.set('depth', new Float32Array(width * height).fill(1));
          await beforeRender?.(frame);
          return createFramePacket({ frame, width, height, colorSpace: 'srgb', format: 'rgba8', pixels, aux });
        },
        async close() {},
      };
    },
  });
  const spec = {
    irVersion: '1.0',
    id: 'mask-budget-probe',
    seed: 1,
    output: { size: [width, height], fps: '24/1', frames },
    shots: [{ id: 's1', in: 0, out: frames, backend: BACKEND, module: 'mask-probe.mjs', colorRef: 'srgb' }],
  };
  return {
    renders,
    frames,
    probe: options => runConformanceProbe({ spec, backendRegistry: createRenderBackendRegistry({ backends: [backend] }), ...options }),
  };
}

// 逐帧读回缓存条目：仍留存 objectMask 的帧及其总字节。
function retainedMasks(cache, run) {
  const bytes = [];
  for (let frame = 0; frame < run.frames.length; frame++) {
    const entry = cache.get({ lockHash: run.lockHash, shotId: 's1', frame, executorDigest: DIGEST, aov: AOV });
    bytes.push(entry?.objectMask?.byteLength ?? 0);
  }
  return {
    total: bytes.reduce((sum, n) => sum + n, 0),
    held: bytes.flatMap((n, frame) => (n > 0 ? [frame] : [])),
  };
}

test('默认未传外部 cache：多帧探针逐帧流式观察，内部不保留历史帧 objectMask', async (t) => {
  const size = 512;                        // 每帧 Uint32 objectId 掩码 1 MiB
  const frames = 48;                       // 无界保留时末帧仍攥着 46 帧（46 MiB）历史掩码
  const maskBytes = size * size * 4;

  v8.setFlagsFromString('--expose_gc');
  const gc = vm.runInNewContext('gc');
  const settle = async () => {
    for (let round = 0; round < 3; round++) {
      await new Promise(resolve => setImmediate(resolve));
      gc();
    }
  };

  // 量尺自检：强制 GC 必须真的回收无人引用的 ArrayBuffer，否则下面的读数没有意义
  const holder = { disposable: new Uint8Array(32 * MIB) };
  const withDisposable = process.memoryUsage().arrayBuffers;
  delete holder.disposable;
  await settle();
  assert.ok(process.memoryUsage().arrayBuffers <= withDisposable - 16 * MIB, '强制 GC 未回收 ArrayBuffer，内存量尺不可信');

  // 首帧合成会晚于量尺再分配合成器内部缓冲，所以基线取第 1 帧、读数取末帧渲染前
  let baseline = 0;
  let growth = null;
  const { probe, renders } = createProbe({
    width: size,
    height: size,
    frames,
    beforeRender: async (frame) => {
      if (frame !== 1 && frame !== frames - 1) return;
      await settle();
      if (frame === 1) baseline = process.memoryUsage().arrayBuffers;
      else growth = process.memoryUsage().arrayBuffers - baseline;
    },
  });
  const run = await probe({ expectedObjectMask: buildMask(size, size) });

  assert.equal(run.cacheMisses, frames);
  assert.equal(renders.length, frames);
  assert.equal(run.frames.length, frames);
  assert.ok(run.frames.every(result => result.iou === 1));
  assert.equal(typeof growth, 'number');
  t.diagnostic(`frames=${frames} maskBytes=${maskBytes} 末帧驻留增长=${growth}字节 无界保留=${(frames - 2) * maskBytes}字节`);
  assert.ok(growth < 4 * maskBytes, `内部缓存不得保留历史帧整张掩码：末帧驻留增长 ${growth} 字节`);
});

test('外部共享 cache 显式给 maxMaskBytes：留存的 objectMask 总字节严格等于预算，只留最新几帧，跨次调用不增长', async (t) => {
  const size = 64;                                           // 每帧掩码 16 KiB
  const frames = 12;
  const maskBytes = size * size * 4;
  const budget = 4 * maskBytes;                              // 只放得下 4 帧
  const { probe, renders } = createProbe({ width: size, height: size, frames });
  const cache = createExecutorDigestCache();
  const expected = buildMask(size, size);
  const run = () => probe({ cache, expectedObjectMask: expected, maxMaskBytes: budget });

  const cold = await run();
  assert.equal(cold.cacheMisses, frames);
  const afterCold = retainedMasks(cache, cold);
  assert.equal(afterCold.total, budget);
  assert.deepEqual(afterCold.held, [8, 9, 10, 11]);

  // 预算放不下全部帧：第二轮每帧都因掩码已被剥离而重渲复算，IoU 依旧如实，留存字节仍严格等于预算
  const warm = await run();
  assert.equal(warm.cacheHits, 0);
  assert.equal(warm.cacheMisses, frames);
  assert.equal(renders.length, 2 * frames);
  assert.ok(warm.frames.every(result => result.iou === 1));
  const afterWarm = retainedMasks(cache, warm);
  t.diagnostic(`frames=${frames} maskBytes=${maskBytes} budget=${budget} 留存字节 cold=${afterCold.total} warm=${afterWarm.total}`);
  assert.equal(afterWarm.total, budget);
  assert.deepEqual(afterWarm.held, [8, 9, 10, 11]);

  // 对外帧结果不携带掩码本体
  for (const result of [...cold.frames, ...warm.frames]) {
    assert.equal(Object.hasOwn(result, 'objectMask'), false);
    assert.equal(Object.hasOwn(result, 'noObjectMask'), false);
  }
});

test('外部共享 cache 未给 maxMaskBytes：默认上限兜底，掩码总量超过上限后只留最近 64 MiB', async (t) => {
  const size = 512;                        // 每帧掩码 1 MiB，80 帧共 80 MiB，超过 64 MiB 默认上限
  const frames = 80;
  const { probe } = createProbe({ width: size, height: size, frames });
  const cache = createExecutorDigestCache();
  const run = await probe({ cache, expectedObjectMask: buildMask(size, size) });

  assert.equal(run.cacheMisses, frames);
  const retained = retainedMasks(cache, run);
  t.diagnostic(`frames=${frames} maskBytes=${size * size * 4} 留存字节=${retained.total} 默认上限=${DEFAULT_MAX_MASK_BYTES}`);
  assert.equal(retained.total, DEFAULT_MAX_MASK_BYTES);
  assert.deepEqual(retained.held, Array.from({ length: 64 }, (_, i) => frames - 64 + i));
  assert.equal(cache.size(), frames);
});

test('外部共享 cache 预算充足：第二轮零重渲全命中，并按本次期望掩码与目标 ID 复算 IoU', async () => {
  const size = 64;
  const frames = 8;
  const { probe, renders } = createProbe({ width: size, height: size, frames });
  const cache = createExecutorDigestCache();
  const expected = buildMask(size, size);
  const run = targetObjectId => probe({ cache, expectedObjectMask: expected, targetObjectId, maxMaskBytes: frames * size * size * 4 });

  const cold = await run(1);
  assert.equal(cold.cacheHits, 0);
  assert.equal(cold.cacheMisses, frames);
  assert.ok(cold.frames.every(result => result.iou === 1));

  // 期望掩码整体改成只有 ID 1：目标 1 的 IoU 降到 0.5，目标 2 降到 0，全程零新增渲染
  expected.fill(1);
  for (const [targetObjectId, iou] of [[1, 0.5], [2, 0]]) {
    const warm = await run(targetObjectId);
    assert.equal(warm.cacheHits, frames);
    assert.equal(warm.cacheMisses, 0);
    assert.equal(renders.length, frames);
    assert.ok(warm.frames.every(result => result.iou === iou));
  }
  assert.equal(retainedMasks(cache, cold).total, frames * size * size * 4);
});

test('外部共享 cache 未给期望掩码也未给预算：不留存任何 objectMask，第二轮照常全命中', async () => {
  const size = 32;
  const frames = 4;
  const { probe, renders } = createProbe({ width: size, height: size, frames });
  const cache = createExecutorDigestCache();

  const cold = await probe({ cache });
  assert.equal(cold.cacheMisses, frames);
  assert.ok(cold.frames.every(result => result.iou === null));
  assert.equal(retainedMasks(cache, cold).total, 0);

  const warm = await probe({ cache });
  assert.equal(warm.cacheHits, frames);
  assert.equal(warm.cacheMisses, 0);
  assert.equal(renders.length, frames);
});

test('maxMaskBytes 为 0：一帧掩码都不留存，IoU 仍按重渲如实复算', async () => {
  const size = 32;
  const frames = 4;
  const { probe, renders } = createProbe({ width: size, height: size, frames });
  const cache = createExecutorDigestCache();
  const options = { cache, expectedObjectMask: buildMask(size, size), maxMaskBytes: 0 };

  for (const run of [await probe(options), await probe(options)]) {
    assert.equal(run.cacheHits, 0);
    assert.equal(run.cacheMisses, frames);
    assert.ok(run.frames.every(result => result.iou === 1));
    assert.equal(retainedMasks(cache, run).total, 0);
  }
  assert.equal(renders.length, 2 * frames);
});

test('只实现 get/set 的自定义缓存：掩码留存同样受 maxMaskBytes 约束', async () => {
  const size = 32;                                           // 每帧掩码 4 KiB
  const frames = 6;
  const maskBytes = size * size * 4;
  const { probe } = createProbe({ width: size, height: size, frames });
  const entries = new Map();
  const cache = {
    get: coords => entries.get(coords.frame) ?? null,
    set(coords, entry) {
      entries.set(coords.frame, entry);
      return entry;
    },
  };
  const maskBytesByFrame = () => [...entries.values()].map(entry => entry.objectMask?.byteLength ?? 0);
  // 预算只放得下 5 帧：每轮重渲的那一帧都要挤掉最旧的掩码，循环扫描下轮轮全量重渲，但留存字节始终不超预算
  const options = { cache, expectedObjectMask: buildMask(size, size), maxMaskBytes: (frames - 1) * maskBytes };
  const bounded = [0, maskBytes, maskBytes, maskBytes, maskBytes, maskBytes];

  assert.deepEqual(maskBytesByFrame(), []);
  await probe(options);
  assert.deepEqual(maskBytesByFrame(), bounded);

  const warm = await probe(options);
  assert.equal(warm.cacheHits, 0);
  assert.equal(warm.cacheMisses, frames);
  assert.ok(warm.frames.every(result => result.iou === 1));
  assert.deepEqual(maskBytesByFrame(), bounded);
});

test('渲染结果不带 objectId 层：IoU 为 null，缓存条目不留掩码且第二轮不重渲', async () => {
  const size = 32;
  const frames = 4;
  const { probe, renders } = createProbe({ width: size, height: size, frames, withObjectId: false });
  const cache = createExecutorDigestCache();
  const options = { cache, expectedObjectMask: buildMask(size, size) };

  const cold = await probe(options);
  assert.ok(cold.frames.every(result => result.iou === null));
  assert.equal(retainedMasks(cache, cold).total, 0);
  const warm = await probe(options);
  assert.equal(warm.cacheHits, frames);
  assert.equal(warm.cacheMisses, 0);
  assert.equal(renders.length, frames);
  assert.ok(warm.frames.every(result => result.iou === null));
});

test('maxMaskBytes 非法：Fail-Closed 拒绝且不触发任何渲染', async () => {
  const { probe, renders } = createProbe({ width: 8, height: 8, frames: 1 });
  for (const maxMaskBytes of [-1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1, '1024']) {
    await assert.rejects(probe({ maxMaskBytes }), { name: 'CoreError', code: 'INVALID_ARGUMENT', path: '/maxMaskBytes' });
  }
  assert.equal(renders.length, 0);
});

// 回归 Codex #4873949976：暖命中且省略 expectedObjectMask 时，仍按当前 maxMaskBytes 裁剪共享缓存中的既有掩码。
test('外部共享 cache 暖命中且不计算 IoU 时，同样执行 maxMaskBytes 预算裁剪', async () => {
  const size = 2; // 2x2 Uint32Array 掩码共 16 字节
  const frames = 1;
  const { probe, renders } = createProbe({ width: size, height: size, frames });
  const cache = createExecutorDigestCache();

  const cold = await probe({ cache, expectedObjectMask: buildMask(size, size), maxMaskBytes: 16 });
  assert.equal(cold.cacheMisses, 1);
  assert.equal(cold.frames[0].iou, 1);
  assert.equal(retainedMasks(cache, cold).total, 16);

  // 暖跑同一帧：不传 expectedObjectMask（不计算 IoU）且把 maxMaskBytes 收紧为 0
  const warm = await probe({ cache, maxMaskBytes: 0 });
  assert.equal(warm.cacheHits, 1);
  assert.equal(warm.cacheMisses, 0);
  assert.equal(renders.length, 1);
  assert.equal(warm.frames[0].iou, null);
  assert.equal(retainedMasks(cache, warm).total, 0, '共享缓存保留的掩码总字节必须被裁至 0');
  assert.deepEqual(retainedMasks(cache, warm).held, []);
});

// 不变量：是否保留并复算掩码仅取决于 expectedObjectMask 是否提供，不随请求 aov 省略 objectId 而冷暖分歧。
test('aov 未显式含 objectId 时：有 objectId 层冷暖均返 IoU=1，无 objectId 层冷暖均返 null 且零重渲', async () => {
  const size = 16;
  const frames = 3;
  const expectedObjectMask = buildMask(size, size);

  const withMask = createProbe({ width: size, height: size, frames, withObjectId: true, withDepth: true });
  const maskCache = createExecutorDigestCache();
  const maskOpts = { cache: maskCache, expectedObjectMask, targetObjectId: 1, aov: ['depth'] };
  const cold = await withMask.probe(maskOpts);
  const warm = await withMask.probe(maskOpts);
  assert.equal(cold.cacheMisses, frames);
  assert.ok(warm.cacheHits > 0);
  assert.equal(warm.cacheHits, frames);
  assert.equal(warm.cacheMisses, 0);
  assert.equal(withMask.renders.length, frames);
  assert.ok(cold.frames.every(result => result.iou === 1));
  assert.ok(warm.frames.every((result, i) => result.iou === cold.frames[i].iou && result.iou === 1));

  const withoutMask = createProbe({ width: size, height: size, frames, withObjectId: false, withDepth: true });
  const noMaskCache = createExecutorDigestCache();
  const noMaskOpts = { cache: noMaskCache, expectedObjectMask, targetObjectId: 1, aov: ['depth'] };
  const coldNull = await withoutMask.probe(noMaskOpts);
  const warmNull = await withoutMask.probe(noMaskOpts);
  assert.equal(coldNull.cacheMisses, frames);
  assert.equal(warmNull.cacheHits, frames);
  assert.equal(warmNull.cacheMisses, 0);
  assert.equal(withoutMask.renders.length, frames);
  assert.ok(coldNull.frames.every(result => result.iou === null));
  assert.ok(warmNull.frames.every(result => result.iou === null));
});

test('packRegistry 解析透传 provider 运行故障，且锁定 expectedDigest 时拒收 null 或空摘要', async () => {
  const width = 2, height = 2;
  const packRef = 'card.probe-pack@1';
  const backend = validateRenderBackend({
    id: BACKEND,
    canonicalId: BACKEND,
    deviceClass: 'gpu',
    capabilities: Object.freeze({ aov: AOV, sceneQuery: Object.freeze([]) }),
    async open(shot) {
      return {
        executorDigest: DIGEST,
        async renderFrame(frame) {
          return createFramePacket({
            frame,
            width,
            height,
            colorSpace: 'srgb',
            format: 'rgba8',
            pixels: new Uint8Array(width * height * 4).fill(255),
            aux: new Map([['objectId', buildMask(width, height)]]),
          });
        },
        async close() {},
        resolvedPacks: shot.resolvedPacks,
      };
    },
  });
  const backendRegistry = createRenderBackendRegistry({ backends: [backend] });
  const spec = {
    irVersion: '1.0',
    id: 'pack-fail-closed',
    seed: 1,
    output: { size: [width, height], fps: '24/1', frames: 1 },
    shots: [{
      id: 's1',
      in: 0,
      out: 1,
      backend: BACKEND,
      module: 'pack-probe.mjs',
      colorRef: 'srgb',
      packs: [{ ref: packRef, as: 'tint', digest: DIGEST }],
    }],
  };

  // 运行故障不得被吞掉，即使后序 provider 可以解析目标引用。
  const faultyRegistry = createPackProviderRegistry({
    builtins: false,
    providers: [
      validatePackProvider({
        id: 'ext.faulty',
        search: () => [],
        resolve: async () => { throw new Error('provider storage I/O failure'); },
        lockDigest: async () => DIGEST,
      }),
      validatePackProvider({
        id: 'ext.healthy-fallback',
        search: () => [],
        resolve: async (ref) => (ref === packRef ? { ref } : null),
        lockDigest: async () => DIGEST,
      }),
    ],
  });
  await assert.rejects(
    runConformanceProbe({ spec, backendRegistry, packRegistry: faultyRegistry }),
    /provider storage I\/O failure/,
  );

  // 未收录引用抛 INVALID_PACK_REF 时继续尝试后续 provider，摘要一致则放行。
  const fallthroughRegistry = createPackProviderRegistry({
    builtins: false,
    providers: [
      validatePackProvider({
        id: 'ext.miss',
        search: () => [],
        resolve: async (ref) => { throw new CoreError({ code: 'INVALID_PACK_REF', path: '/ref', received: ref, expected: 'registered' }); },
        lockDigest: async () => null,
      }),
      validatePackProvider({
        id: 'ext.hit',
        search: () => [],
        resolve: async (ref) => (ref === packRef ? { ref } : null),
        lockDigest: async () => DIGEST,
      }),
    ],
  });
  const okRun = await runConformanceProbe({ spec, backendRegistry, packRegistry: fallthroughRegistry });
  assert.equal(okRun.frames.length, 1);

  // 锁定 expectedDigest 时，lockDigest 返回 null、空串或不一致摘要必须显式拒收；其运行异常同样透传。
  for (const badDigest of [null, undefined, '', `sha256:${'b'.repeat(64)}`]) {
    const missingDigestRegistry = createPackProviderRegistry({
      builtins: false,
      providers: [validatePackProvider({
        id: 'ext.bad-digest',
        search: () => [],
        resolve: async (ref) => (ref === packRef ? { ref } : null),
        lockDigest: async () => badDigest,
      })],
    });
    await assert.rejects(
      runConformanceProbe({ spec, backendRegistry, packRegistry: missingDigestRegistry }),
      { name: 'CoreError', code: 'VERIFY_DIGEST_MISMATCH', path: '/packs/digest' },
    );
  }
  const digestThrowsRegistry = createPackProviderRegistry({
    builtins: false,
    providers: [validatePackProvider({
      id: 'ext.digest-throws',
      search: () => [],
      resolve: async (ref) => (ref === packRef ? { ref } : null),
      lockDigest: async () => { throw new Error('lockDigest read failure'); },
    })],
  });
  await assert.rejects(
    runConformanceProbe({ spec, backendRegistry, packRegistry: digestThrowsRegistry }),
    /lockDigest read failure/,
  );
});

test('浮点格式搭配 srgb 遇到 ±Infinity 或 NaN 时稳定触发 VERIFY_PIXEL_NON_FINITE 且不污染缓存', async () => {
  const width = 2, height = 2;
  const spec = {
    irVersion: '1.0',
    id: 'non-finite-srgb',
    seed: 1,
    output: { size: [width, height], fps: '24/1', frames: 1 },
    shots: [{ id: 's1', in: 0, out: 1, backend: BACKEND, module: 'nf.mjs', colorRef: 'srgb' }],
  };
  const cases = [
    ['rgba16f', Uint16Array.of(0x7c00, 0, 0, 0x3c00, ...new Uint16Array(12))],
    ['rgba16f', Uint16Array.of(0xfc00, 0, 0, 0x3c00, ...new Uint16Array(12))],
    ['rgba16f', Uint16Array.of(0x7e00, 0, 0, 0x3c00, ...new Uint16Array(12))],
    ['rgba16f', Uint16Array.of(0x3c00, 0x3c00, 0x3c00, 0x7c00, ...new Uint16Array(12))],
    ['gbrpf32le', Float32Array.of(0, 0, 0, 0, 0, 0, 0, 0, Infinity, 0, 0, 0)],
    ['gbrpf32le', Float32Array.of(-Infinity, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0)],
    ['gbrpf32le', Float32Array.of(0, 0, 0, 0, Number.NaN, 0, 0, 0, 0, 0, 0, 0)],
  ];
  for (const [format, pixels] of cases) {
    const cache = createExecutorDigestCache();
    const backend = validateRenderBackend({
      id: BACKEND,
      canonicalId: BACKEND,
      deviceClass: 'gpu',
      capabilities: Object.freeze({ aov: AOV, sceneQuery: Object.freeze([]) }),
      async open() {
        return {
          executorDigest: DIGEST,
          async renderFrame(frame) {
            return createFramePacket({ frame, width, height, colorSpace: 'srgb', format, pixels });
          },
          async close() {},
        };
      },
    });
    await assert.rejects(
      runConformanceProbe({ spec, backendRegistry: createRenderBackendRegistry({ backends: [backend] }), cache }),
      { name: 'CoreError', code: 'VERIFY_PIXEL_NON_FINITE' },
    );
    assert.equal(cache.size(), 0);
  }
});

test('expectedObjectMask 冷暖校验口径对称：统一拦截非法值且冷路径抛错后缓存保持空', async () => {
  const size = 4;
  const { probe, renders } = createProbe({ width: size, height: size, frames: 1 });
  const badMasks = [false, 0, '', new Float32Array(size * size), new Uint32Array(size * size - 1)];

  for (const expectedObjectMask of badMasks) {
    const coldCache = createExecutorDigestCache();
    await assert.rejects(
      probe({ cache: coldCache, expectedObjectMask }),
      { name: 'CoreError', code: 'INVALID_ARGUMENT', path: '/expectedObjectMask' },
    );
    assert.equal(coldCache.size(), 0, '非法 expectedObjectMask 抛错后缓存不得残留条目');
  }
  assert.equal(renders.length, 0);

  const warmCache = createExecutorDigestCache();
  const valid = await probe({ cache: warmCache, expectedObjectMask: buildMask(size, size) });
  assert.equal(warmCache.size(), 1);
  assert.equal(valid.frames[0].iou, 1);

  for (const expectedObjectMask of badMasks) {
    await assert.rejects(
      probe({ cache: warmCache, expectedObjectMask }),
      { name: 'CoreError', code: 'INVALID_ARGUMENT', path: '/expectedObjectMask' },
    );
  }
  assert.equal(warmCache.size(), 1);
  assert.equal(renders.length, 1);
});

test('cache.clear() 同步释放掩码账本引用并重置预算记账', async () => {
  const size = 64;
  const frames = 2;
  const maskBytes = size * size * 4;
  const budget = frames * maskBytes;
  const { probe } = createProbe({ width: size, height: size, frames });
  const cache = createExecutorDigestCache();
  const expected = buildMask(size, size);

  v8.setFlagsFromString('--expose_gc');
  const gc = vm.runInNewContext('gc');
  const first = await probe({ cache, expectedObjectMask: expected, maxMaskBytes: budget });
  const coords0 = { lockHash: first.lockHash, shotId: 's1', frame: 0, executorDigest: DIGEST, aov: AOV };
  const maskRef = new WeakRef(cache.get(coords0).objectMask);
  assert.ok(maskRef.deref() instanceof Uint32Array);

  cache.clear();
  assert.equal(cache.size(), 0);
  for (let round = 0; round < 3; round++) {
    await new Promise(resolve => setImmediate(resolve));
    gc();
  }
  assert.equal(maskRef.deref(), undefined, 'cache.clear() 后掩码账本不得继续强引用已清理条目');

  const second = await probe({ cache, expectedObjectMask: expected, maxMaskBytes: budget });
  const retained = retainedMasks(cache, second);
  assert.equal(retained.total, budget);
  assert.deepEqual(retained.held, [0, 1]);
});
