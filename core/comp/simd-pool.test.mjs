// WASM SIMD128（v128）与 SharedArrayBuffer 持久线程池的逐字节 / 0 ULP 等价性与变异单测。
import assert from 'node:assert/strict';
import { syncBuiltinESMExports } from 'node:module';
import test from 'node:test';
import threads from 'node:worker_threads';
import {
  alphaOver,
  alphaOverScalar,
  alphaOverToSrgb8,
  alphaOverToSrgb8Scalar,
  encodeSrgb8,
  encodeSrgb8Scalar,
} from './alpha-over.mjs';
import {
  deinterleaveChannel,
  deinterleaveChannelScalar,
  deinterleaveSoA,
  deinterleaveSoAScalar,
} from './aux-channels.mjs';
import { CompInvariantError, PIXEL_NON_FINITE } from './errors.mjs';
import {
  applyLut1D,
  applyLut1DScalar,
  applyLut1DU8,
  applyLut1DU8Scalar,
  bakeShaperLut,
  bakeSrgbLut,
} from './lut.mjs';
import { createCompPool, POOL_OP } from './pool.mjs';
import { buildSimdWasmBytes, isSimdAvailable } from './simd-wasm.mjs';

export const BEIMING_TEST_SERIAL = '断言线程池常驻复用与异常退出快速失败的墙钟耗时上界，避免高并发测试抢核误报';

const isNonFiniteErr = (e) => e instanceof CompInvariantError && e.code === PIXEL_NON_FINITE;

test('主线程派发异常永久关闭池，临时区域不能重用', () => {
  const pool = createCompPool({ threads: 2, arenaBytes: 262144 });
  try {
    pool.waitReady();
    pool._runMainChunk = () => { throw new Error('injected main failure'); };
    const original = pool.arenaPtr;
    const run = () => pool.withTempViews(8192, () => {
      const plane = pool.allocFloat32(4096);
      return pool.dispatch(POOL_OP.LUT1D_F32, plane.length, { p0: plane.byteOffset, p2: plane.byteOffset });
    });
    assert.throws(run, /injected main failure/);
    assert.equal(pool.closed, true);
    assert.ok(pool.arenaPtr > original);
    assert.notEqual(Atomics.load(pool.ctrl, 64), 0);
    assert.throws(() => pool.allocFloat32(1));
    assert.throws(() => pool.resetArena());
    assert.throws(() => applyLut1D(Float32Array.of(0.5), bakeSrgbLut(), new Float32Array(1), { pool }));
    assert.throws(run);
  } finally { pool.close(); }
});

test('工作线程顶层异常通过 FAILED 唤醒同步派发', (t) => {
  const RealWorker = threads.Worker;
  class FaultWorker extends RealWorker {
    constructor(url, options) {
      const source = `const wait = Atomics.wait;
        Atomics.wait = (...args) => { wait(...args); throw Error('injected worker failure'); };
        await import(${JSON.stringify(url.href)});`;
      super(new URL(`data:text/javascript,${encodeURIComponent(source)}`), options);
    }
  }
  t.mock.method(threads, 'Worker', FaultWorker);
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const pool = createCompPool({ threads: 2, arenaBytes: 262144 });
  try {
    pool.waitReady();
    const plane = pool.allocFloat32(4096);
    const start = performance.now();
    assert.throws(() => pool.dispatch(POOL_OP.LUT1D_F32, plane.length, { p0: plane.byteOffset, p2: plane.byteOffset }));
    assert.ok(performance.now() - start < 2000);
    assert.equal(pool.closed, true);
    assert.notEqual(Atomics.load(pool.ctrl, 64), 0);
  } finally { pool.close(); }
});

function bitsOf(f32) {
  return new Uint32Array(f32.buffer, f32.byteOffset, f32.length);
}

/** 确定性伪随机测试数据，覆盖边界、负数、超白、次正规与非对齐长度 */
function makeSamples(n) {
  const arr = new Float32Array(n);
  const edge = [0, -0, 1e-7, 1e-4, 0.0031308, 0.18, 0.5, 0.9999, 1, 1.5, -0.25, 4.0];
  let x = 0x12345678;
  for (let i = 0; i < n; i++) {
    if (i < edge.length) {
      arr[i] = edge[i];
      continue;
    }
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
    arr[i] = (x / 4294967296) * 1.4 - 0.2;
  }
  return arr;
}

test('WASM SIMD128 二进制（非共享 / 共享内存）合法通过 WebAssembly.validate', () => {
  assert.equal(isSimdAvailable(), true);
  assert.equal(WebAssembly.validate(buildSimdWasmBytes({ shared: false })), true);
  assert.equal(WebAssembly.validate(buildSimdWasmBytes({ shared: true })), true);
});

test('PERF-01 lut1d_f32 / lut1d_u8：WASM SIMD128（单线程 + SAB 多线程）与标量 JS 逐位 / 0 ULP 完全一致', () => {
  const pool = createCompPool({ threads: 4, arenaBytes: 8 * 1024 * 1024 });
  try {
    const srgbLut = bakeSrgbLut();
    const shaperLut = bakeShaperLut({ minEv: -10, maxEv: 6.5, mid: 0.18 });
    const srgbU8Lut = { ...srgbLut, table: Uint8Array.from(srgbLut.table, (v) => Math.round(255 * v)) };

    // 包含非 4/8/16 倍数长度（触发 SIMD 主循环 + 尾部标量）及跨多线程阈值长度
    for (const n of [1, 7, 19, 1023, 20011]) {
      const src = makeSamples(n);
      src[n - 1] = Number.NaN; // 查表路径对 NaN 与标量一致归 0 档
      for (const lut of [srgbLut, shaperLut]) {
        const ref = applyLut1DScalar(src, lut, new Float32Array(n));
        const st = applyLut1D(src, lut, new Float32Array(n));
        assert.deepEqual(bitsOf(st), bitsOf(ref), `lut1d_f32 单线程长度 ${n} 应 0 ULP 一致`);

        // 零拷贝 SAB 池缓冲
        pool.resetArena();
        const sabSrc = pool.allocFloat32(n);
        sabSrc.set(src);
        const sabOut = pool.allocFloat32(n);
        applyLut1D(sabSrc, lut, sabOut, { pool });
        assert.deepEqual(bitsOf(sabOut), bitsOf(ref), `lut1d_f32 多线程 SAB 长度 ${n} 应 0 ULP 一致`);

        // 外部普通数组传入 { pool }
        const extOut = applyLut1D(src, lut, new Float32Array(n), { pool });
        assert.deepEqual(bitsOf(extOut), bitsOf(ref), `lut1d_f32 外部缓冲+池 长度 ${n} 应 0 ULP 一致`);
      }

      // 8 位 LUT 查表
      const refU8 = applyLut1DU8Scalar(src, srgbU8Lut, new Uint8Array(n));
      const stU8 = applyLut1DU8(src, srgbU8Lut, new Uint8Array(n));
      assert.deepEqual(stU8, refU8, `lut1d_u8 单线程长度 ${n} 应逐字节一致`);

      pool.resetArena();
      const sabSrc = pool.allocFloat32(n);
      sabSrc.set(src);
      const sabU8 = pool.allocUint8(n);
      applyLut1DU8(sabSrc, srgbU8Lut, sabU8, { pool });
      assert.deepEqual(sabU8, refU8, `lut1d_u8 多线程 SAB 长度 ${n} 应逐字节一致`);
    }
  } finally {
    pool.close();
  }
});

test('PERF-05 alphaOver / encodeSrgb8 / alphaOverToSrgb8：WASM SIMD128（单线程 + SAB 多线程）与标量 JS 0 ULP 逐字节一致', () => {
  const pool = createCompPool({ threads: 4, arenaBytes: 8 * 1024 * 1024 });
  try {
    for (const pixels of [1, 3, 5, 17, 16391]) {
      const len = pixels * 4;
      const base = makeSamples(len);
      const layer = makeSamples(len);
      // 特殊样本：像素 0 为线性 0.5 白叠纯黑 → 必须输出 188；像素 1 为极小 alpha = 1e-4
      base[0] = 0; base[1] = 0; base[2] = 0; base[3] = 1;
      layer[0] = 0.5; layer[1] = 0.5; layer[2] = 0.5; layer[3] = 0.5;
      if (pixels >= 2) {
        base[4] = 0; base[5] = 0; base[6] = 0; base[7] = 0;
        layer[4] = 1e-4; layer[5] = 1e-4; layer[6] = 1e-4; layer[7] = 1e-4;
      }

      const refF32 = alphaOverScalar(base, layer, new Float32Array(len));
      const stF32 = alphaOver(base, layer, new Float32Array(len));
      assert.deepEqual(bitsOf(stF32), bitsOf(refF32), `alphaOver 单线程 pixels=${pixels}`);

      const refEnc = encodeSrgb8Scalar(refF32, new Uint8Array(len));
      const stEnc = encodeSrgb8(refF32, new Uint8Array(len));
      assert.deepEqual(stEnc, refEnc, `encodeSrgb8 单线程 pixels=${pixels}`);

      const refOver8 = alphaOverToSrgb8Scalar(base, layer, new Uint8Array(len));
      const stOver8 = alphaOverToSrgb8(base, layer, new Uint8Array(len));
      assert.deepEqual(stOver8, refOver8, `alphaOverToSrgb8 单线程 pixels=${pixels}`);
      assert.deepEqual(Array.from(stOver8.subarray(0, 4)), [188, 188, 188, 255]);
      if (pixels >= 2) {
        assert.deepEqual(Array.from(stOver8.subarray(4, 8)), [0, 0, 0, 0]);
      }

      // 零拷贝多线程 SAB 池
      pool.resetArena();
      const sBase = pool.allocFloat32(len); sBase.set(base);
      const sLayer = pool.allocFloat32(len); sLayer.set(layer);
      const sOutF32 = pool.allocFloat32(len);
      const sOutEnc = pool.allocUint8(len);
      const sOutOver8 = pool.allocUint8(len);

      alphaOver(sBase, sLayer, sOutF32, { pool });
      assert.deepEqual(bitsOf(sOutF32), bitsOf(refF32), `alphaOver 多线程 SAB pixels=${pixels}`);

      encodeSrgb8(sOutF32, sOutEnc, { pool });
      assert.deepEqual(sOutEnc, refEnc, `encodeSrgb8 多线程 SAB pixels=${pixels}`);

      alphaOverToSrgb8(sBase, sLayer, sOutOver8, { pool });
      assert.deepEqual(sOutOver8, refOver8, `alphaOverToSrgb8 多线程 SAB pixels=${pixels}`);
    }
  } finally {
    pool.close();
  }
});

test('PERF-05 全不透明快路径 / 混合 alpha 组：单线程 + SAB 多线程与标量逐字节 0 ULP 一致', () => {
  const pool = createCompPool({ threads: 4, arenaBytes: 8 * 1024 * 1024 });
  try {
    // 4 像素一组，按 out_a = la + ba * (1 - la) 实算覆盖「整组全不透明（走 vLast 常数快路径）」、
    // 「混合量化 alpha（含真实 out_a = 0）」与「四组单车道非 255（逐车道覆盖 i32x4.all_true）」
    const groups = [
      { layerAlpha: [1, 1, 1, 1], baseAlpha: [1, 1, 1, 1] },          // out_a = [1, 1, 1, 1]（全不透明快路径）
      { layerAlpha: [1, 0.5, 1, 1], baseAlpha: [1, 1, 1, 1] },        // out_a = [1, 1, 1, 1]（layer 半透叠不透明底图，仍走快路径）
      { layerAlpha: [0, 1, 1, 1], baseAlpha: [1, 1, 1, 1] },          // out_a = [1, 1, 1, 1]（layer 全透叠不透明底图，仍走快路径）
      { layerAlpha: [0, 0.5, 0.5, 1], baseAlpha: [0, 0.5, 0, 1] },    // out_a = [0, 0.75, 0.5, 1]（混合查表路径，真实含 out_a = 0）
      { layerAlpha: [0, 1, 1, 1], baseAlpha: [0, 1, 1, 1] },          // out_a = [0, 1, 1, 1]（仅 lane 0 非 255，走查表路径）
      { layerAlpha: [1, 0.5, 1, 1], baseAlpha: [1, 0, 1, 1] },        // out_a = [1, 0.5, 1, 1]（仅 lane 1 非 255，走查表路径）
      { layerAlpha: [1, 1, 0.25, 1], baseAlpha: [1, 1, 0.5, 1] },     // out_a = [1, 1, 0.625, 1]（仅 lane 2 非 255，走查表路径）
      { layerAlpha: [1, 1, 1, 0.5], baseAlpha: [1, 1, 1, 0.5] },      // out_a = [1, 1, 1, 0.75]（仅 lane 3 非 255，走查表路径）
    ];
    const tail = 3; // 末尾留 3 像素，覆盖非 4 对齐的尾部单像素循环
    const pixels = groups.length * 4 + tail;
    const len = pixels * 4;
    const base = new Float32Array(len);
    const layer = new Float32Array(len);
    // 颜色取值覆盖：负值、超 1 值、0、次正规数、常规中间值
    const colors = [0.25, -0.5, 1.75, 0, 5e-45, 1, 0.99999994, 1e-38];
    for (let p = 0; p < pixels; p++) {
      const g = groups[Math.floor(p / 4)] ?? groups[0];
      const lane = p % 4;
      for (let c = 0; c < 3; c++) {
        base[p * 4 + c] = colors[(p * 3 + c) % colors.length];
        layer[p * 4 + c] = colors[(p * 5 + c + 1) % colors.length];
      }
      base[p * 4 + 3] = g.baseAlpha[lane];
      layer[p * 4 + 3] = g.layerAlpha[lane];
    }

    const refOver8 = alphaOverToSrgb8Scalar(base, layer, new Uint8Array(len));
    // 确认夹具按实算命中全 255 快路径、混合组真实 out_a = 0，以及 4 组单车道非 255
    const groupA8 = (gIdx) => [0, 1, 2, 3].map((lane) => refOver8[(gIdx * 4 + lane) * 4 + 3]);
    assert.deepEqual(groupA8(0), [255, 255, 255, 255]);
    assert.equal(groupA8(3)[0], 0);
    for (let lane = 0; lane < 4; lane++) {
      const a8 = groupA8(4 + lane);
      assert.ok(a8[lane] < 255, `第 ${4 + lane} 组 lane ${lane} 应非 255，实际 ${a8[lane]}`);
      for (let other = 0; other < 4; other++) {
        if (other !== lane) assert.equal(a8[other], 255, `第 ${4 + lane} 组 lane ${other} 应为 255`);
      }
    }
    assert.deepEqual(alphaOverToSrgb8(base, layer, new Uint8Array(len)), refOver8, 'alphaOverToSrgb8 单线程');
    assert.deepEqual(encodeSrgb8(base, new Uint8Array(len)), encodeSrgb8Scalar(base, new Uint8Array(len)), 'encodeSrgb8 单线程');

    pool.resetArena();
    const sBase = pool.allocFloat32(len); sBase.set(base);
    const sLayer = pool.allocFloat32(len); sLayer.set(layer);
    const sOver8 = pool.allocUint8(len);
    const sEnc = pool.allocUint8(len);
    alphaOverToSrgb8(sBase, sLayer, sOver8, { pool });
    assert.deepEqual(sOver8, refOver8, 'alphaOverToSrgb8 多线程 SAB');
    encodeSrgb8(sBase, sEnc, { pool });
    assert.deepEqual(sEnc, encodeSrgb8Scalar(base, new Uint8Array(len)), 'encodeSrgb8 多线程 SAB');

    // 每条 lane 各自注入非有限值：全不透明快路径（0..3, 5）与混合查表路径（12..15）及尾部（pixels-1）都必须精确报告首个违规下标与通道
    for (const bad of [Number.NaN, Infinity, -Infinity]) {
      for (const ch of [0, 1, 2, 3]) {
        for (const pos of [0, 1, 2, 3, 5, 12, 13, 14, 15, pixels - 1]) {
          sBase.set(base);
          sLayer.set(layer);
          // 底图与叠加层同位置同通道同时注入：alphaOverToSrgb8 与 encodeSrgb8（只读底图）都必然命中
          sBase[pos * 4 + ch] = bad;
          sLayer[pos * 4 + ch] = bad;
          const expected = { index: pos, channel: ['R', 'G', 'B', 'A'][ch] };
          assert.throws(
            () => alphaOverToSrgb8(sBase, sLayer, sOver8, { pool }),
            (e) => isNonFiniteErr(e) && e.detail.index === expected.index && e.detail.channel === expected.channel,
          );
          assert.throws(
            () => encodeSrgb8(sBase, sEnc, { pool }),
            (e) => isNonFiniteErr(e) && e.detail.index === expected.index && e.detail.channel === expected.channel,
          );
        }
      }
    }
  } finally {
    pool.close();
  }
});

test('INV-02 变异：单线程 SIMD128 与多线程 SAB 池对 NaN / +Inf / -Inf 零漏报且精确报告最小像素下标', () => {
  const pool = createCompPool({ threads: 4, arenaBytes: 8 * 1024 * 1024 });
  try {
    const pixels = 10003; // 跨 4 线程切片 + 非 4 对齐尾数
    const len = pixels * 4;
    const base = pool.allocFloat32(len);
    const layer = pool.allocFloat32(len);
    const outF32 = pool.allocFloat32(len);
    const outU8 = pool.allocUint8(len);
    const badValues = [Number.NaN, Infinity, -Infinity];
    const positions = [0, 3, 2501, 5000, pixels - 1];

    for (const badVal of badValues) {
      for (const pos of positions) {
        for (const ch of [0, 1, 2, 3]) {
          base.fill(0.25);
          layer.fill(0.5);
          const target = (pos + ch) % 2 === 0 ? base : layer;
          target[pos * 4 + ch] = badVal;

          // 单线程 SIMD128 路径
          assert.throws(
            () => alphaOver(base, layer, outF32),
            (e) => isNonFiniteErr(e) && e.detail.index === pos && e.detail.channel === ['R', 'G', 'B', 'A'][ch],
          );
          assert.throws(
            () => alphaOverToSrgb8(base, layer, outU8),
            (e) => isNonFiniteErr(e) && e.detail.index === pos && e.detail.channel === ['R', 'G', 'B', 'A'][ch],
          );

          // 多线程 SAB 池路径
          assert.throws(
            () => alphaOver(base, layer, outF32, { pool }),
            (e) => isNonFiniteErr(e) && e.detail.index === pos && e.detail.channel === ['R', 'G', 'B', 'A'][ch],
          );
          assert.throws(
            () => alphaOverToSrgb8(base, layer, outU8, { pool }),
            (e) => isNonFiniteErr(e) && e.detail.index === pos && e.detail.channel === ['R', 'G', 'B', 'A'][ch],
          );
        }
      }
    }

    // 同时在不同切片注入两个坏像素：多线程池必须稳定报告较小的首个下标
    base.fill(0.25);
    layer.fill(0.5);
    layer[1234 * 4 + 1] = -Infinity;
    base[8765 * 4 + 2] = Number.NaN;
    assert.throws(
      () => alphaOverToSrgb8(base, layer, outU8, { pool }),
      (e) => isNonFiniteErr(e) && e.detail.index === 1234 && e.detail.channel === 'G',
    );
  } finally {
    pool.close();
  }
});

test('PERF-02 解交错（3 路 / 4 路 / 通用 5 路）：WASM SIMD128 与 SAB 多线程和标量逐位一致', () => {
  const pool = createCompPool({ threads: 4, arenaBytes: 8 * 1024 * 1024 });
  try {
    for (const pixels of [1, 5, 19, 12007]) {
      // 3 通道单遍 v128 shuffle
      const rgb = makeSamples(pixels * 3);
      const ref3 = deinterleaveSoAScalar(rgb, 3, ['R', 'G', 'B']);
      const st3 = deinterleaveSoA(rgb, 3, ['R', 'G', 'B']);
      for (const k of ['R', 'G', 'B']) assert.deepEqual(bitsOf(st3[k]), bitsOf(ref3[k]), `3ch ST ${k} pixels=${pixels}`);

      pool.resetArena();
      const sRgb = pool.allocFloat32(pixels * 3); sRgb.set(rgb);
      const sOut3 = { R: pool.allocFloat32(pixels), G: pool.allocFloat32(pixels), B: pool.allocFloat32(pixels) };
      deinterleaveSoA(sRgb, 3, ['R', 'G', 'B'], { pool, out: sOut3 });
      for (const k of ['R', 'G', 'B']) assert.deepEqual(bitsOf(sOut3[k]), bitsOf(ref3[k]), `3ch MT ${k} pixels=${pixels}`);

      // 4 通道单遍 4×4 转置
      const rgba = makeSamples(pixels * 4);
      const ref4 = deinterleaveSoAScalar(rgba, 4, ['R', 'G', 'B', 'A']);
      const st4 = deinterleaveSoA(rgba, 4, ['R', 'G', 'B', 'A']);
      for (const k of ['R', 'G', 'B', 'A']) assert.deepEqual(bitsOf(st4[k]), bitsOf(ref4[k]), `4ch ST ${k} pixels=${pixels}`);

      pool.resetArena();
      const sRgba = pool.allocFloat32(pixels * 4); sRgba.set(rgba);
      const sOut4 = { R: pool.allocFloat32(pixels), G: pool.allocFloat32(pixels), B: pool.allocFloat32(pixels), A: pool.allocFloat32(pixels) };
      deinterleaveSoA(sRgba, 4, ['R', 'G', 'B', 'A'], { pool, out: sOut4 });
      for (const k of ['R', 'G', 'B', 'A']) assert.deepEqual(bitsOf(sOut4[k]), bitsOf(ref4[k]), `4ch MT ${k} pixels=${pixels}`);

      // 通用 5 通道单路抽取
      const five = makeSamples(pixels * 5);
      const refCh = deinterleaveChannelScalar(five, 5, 3);
      const stCh = deinterleaveChannel(five, 5, 3);
      assert.deepEqual(bitsOf(stCh), bitsOf(refCh), `5ch ST pixels=${pixels}`);
      pool.resetArena();
      const sFive = pool.allocFloat32(pixels * 5); sFive.set(five);
      const sCh = pool.allocFloat32(pixels);
      deinterleaveChannel(sFive, 5, 3, sCh, { pool });
      assert.deepEqual(bitsOf(sCh), bitsOf(refCh), `5ch MT pixels=${pixels}`);
    }
  } finally {
    pool.close();
  }
});

test('CompPool 有限超时与异常关闭 Fail-Closed：关闭后派发显式报错，且不永挂', () => {
  const pool = createCompPool({ threads: 2, arenaBytes: 1024 * 1024, dispatchTimeoutMs: 200 });
  pool.waitReady(5000);
  pool.close();
  assert.throws(() => pool.dispatch(1, 16), (e) => e.code === 'usage.bad-argument');
  assert.throws(() => createCompPool({ threads: 2, dispatchTimeoutMs: 0 }), (e) => e.code === 'usage.bad-argument');
});

test('P2-1 LUT 内容指纹：原地改 lut.table 元素后，单线程 SIMD 与 SAB 多线程都不返回过期值', () => {
  const pool = createCompPool({ threads: 4, arenaBytes: 8 * 1024 * 1024 });
  try {
    const lut = bakeSrgbLut();
    const n = 20011;
    const src = makeSamples(n);
    pool.resetArena();
    const sSrc = pool.allocFloat32(n); sSrc.set(src);
    const sOut = pool.allocFloat32(n);

    const ref0 = applyLut1DScalar(src, lut, new Float32Array(n));
    assert.deepEqual(bitsOf(applyLut1D(src, lut, new Float32Array(n))), bitsOf(ref0));
    applyLut1D(sSrc, lut, sOut, { pool });
    assert.deepEqual(bitsOf(sOut), bitsOf(ref0));

    // 引用不变、只改元素：只比引用的缓存会在这里返回旧值
    lut.table[100] = Math.fround(lut.table[100] + 0.25);
    lut.table[4000] = 0;
    const ref1 = applyLut1DScalar(src, lut, new Float32Array(n));
    assert.notDeepEqual(bitsOf(ref1), bitsOf(ref0), '改表后参考值必须变化');
    assert.deepEqual(bitsOf(applyLut1D(src, lut, new Float32Array(n))), bitsOf(ref1), '单线程 SIMD 不得返回过期值');
    applyLut1D(sSrc, lut, sOut, { pool });
    assert.deepEqual(bitsOf(sOut), bitsOf(ref1), 'SAB 多线程不得返回过期值');

    // 8 位表同理
    const u8lut = { ...lut, table: Uint8Array.from(lut.table, (v) => Math.round(255 * v)) };
    const sU8 = pool.allocUint8(n);
    const refU80 = applyLut1DU8Scalar(src, u8lut, new Uint8Array(n));
    assert.deepEqual(applyLut1DU8(src, u8lut, new Uint8Array(n)), refU80);
    applyLut1DU8(sSrc, u8lut, sU8, { pool });
    assert.deepEqual(sU8, refU80);
    u8lut.table[2000] = (u8lut.table[2000] + 37) & 255;
    const refU81 = applyLut1DU8Scalar(src, u8lut, new Uint8Array(n));
    assert.notDeepEqual(refU81, refU80);
    assert.deepEqual(applyLut1DU8(src, u8lut, new Uint8Array(n)), refU81);
    applyLut1DU8(sSrc, u8lut, sU8, { pool });
    assert.deepEqual(sU8, refU81);
  } finally {
    pool.close();
  }
});

test('P2-8 空闲线程意外退出：后续 dispatch 走 _failFast 立即报错，不进入等待队列', async (t) => {
  const pool = createCompPool({ threads: 2, arenaBytes: 1024 * 1024, dispatchTimeoutMs: 5000 });
  try {
    pool.waitReady(5000);
    await pool.workers[0].terminate();
    assert.equal(pool.closed, true, '空闲工作线程退出回调应已立即关闭池');
    assert.notEqual(Atomics.load(pool.ctrl, 64), 0, 'FAILED 槽必须已置位');
    const epochBefore = Atomics.load(pool.ctrl, 0);
    const finishSpy = t.mock.method(pool, '_finishDispatch');
    const waitSpy = t.mock.method(Atomics, 'wait');
    const started = performance.now();
    assert.throws(
      () => pool.dispatch(POOL_OP.LUT1D_F32, 65536),
      (e) => e.code === 'usage.bad-argument' && /意外退出/.test(e.message) && !/超时/.test(e.message),
    );
    const elapsed = performance.now() - started;
    t.diagnostic(`idle-exit dispatch fail-fast = ${elapsed.toFixed(3)} ms`);
    assert.equal(finishSpy.mock.callCount(), 0, '空闲退出后 dispatch 不得进入 _finishDispatch');
    assert.equal(waitSpy.mock.callCount(), 0, '空闲退出后 dispatch 不得阻塞在 Atomics.wait');
    assert.equal(Atomics.load(pool.ctrl, 0), epochBefore, '空闲退出后 dispatch 不得递增 EPOCH');
    assert.equal(pool.closed, true);
  } finally {
    pool.close();
  }
});

test('P2-8 在飞线程异常退出：dispatch 靠独立 FAILED 槽快速失败，不挂满 30s 超时', () => {
  const pool = createCompPool({ threads: 4, arenaBytes: 1024 * 1024, dispatchTimeoutMs: 30000 });
  try {
    pool.waitReady(5000);
    // 主线程第一块故意阻塞 50ms，让工作线程把剩下的块（含越界那一块）全偷走；
    // p0=65536、channels=4、count=65536 时最后一块的源指针恰好等于 1 MiB 内存尾，WASM 必 trap。
    const block = new Int32Array(new SharedArrayBuffer(4));
    let first = true;
    pool._runMainChunk = () => {
      if (first) { first = false; Atomics.wait(block, 0, 0, 50); }
      return -1;
    };
    const started = Date.now();
    assert.throws(
      () => pool.dispatch(POOL_OP.DEINTERLEAVE_F32, 65536, { p0: 65536, p1: 65536, p2: 4, p3: 0 }),
      (e) => e.code === 'usage.bad-argument',
    );
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 2000, `在飞失败必须快速报错，实测 ${elapsed}ms`);
    assert.equal(pool.closed, true);
    assert.notEqual(Atomics.load(pool.ctrl, 64), 0, 'FAILED 槽必须被置位');
  } finally {
    pool.close();
  }
});
