import assert from 'node:assert/strict';
import test from 'node:test';
import { alphaOver, alphaOverToSrgb8, encodeSrgb8, premultiply, unpremultiply } from './alpha-over.mjs';
import { deinterleaveChannel, deinterleaveSoA } from './aux-channels.mjs';
import { applyLut1D, applyLut1DU8, bakeLut1D, lookupLut1D, toCube1D } from './lut.mjs';
import { addFrameNoise, frameNoise } from './noise.mjs';
import { pageRgba8 } from './overlay-pixels.mjs';
import { createCompPool } from './pool.mjs';
import { lutFingerprint, syncLutBytes } from './simd-wasm.mjs';
import { openRawVideoMux } from './stream-mux.mjs';

const invalid = { code: 'usage.bad-argument' };
const nonFinite = { code: 'VERIFY_PIXEL_NON_FINITE' };
const lut = bakeLut1D(value => value, { size: 3 });

test('分配长度与 LUT 类型先验证，保留游标和已分配的像素', (t) => {
  const pool = createCompPool({ threads: 1, arenaBytes: 262144 });
  t.after(() => pool.close());
  const plane = pool.allocFloat32(16).fill(0.625);
  const before = pool.arenaPtr;
  for (const method of ['allocFloat32', 'allocUint8', 'allocUint32']) {
    for (const length of [-16, 0.5, NaN]) assert.throws(() => pool[method](length), RangeError);
    assert.equal(pool.arenaPtr, before);
  }
  const bytes = new Uint8Array(20000);
  assert.throws(() => applyLut1D(plane, { ...lut, table: bytes, size: bytes.length - 1 }, plane, { pool }), invalid);
  assert.throws(() => pool.loadLut1dF32(bytes), TypeError);
  assert.throws(() => pool.loadLut1dU8(lut.table), TypeError);
  assert.throws(() => applyLut1DU8(plane, lut, new Uint8Array(16), { pool }), invalid);
  for (const run of [
    () => applyLut1D(plane, lut, bytes.subarray(0, 16)),
    () => applyLut1D(bytes.subarray(0, 16), lut, plane),
    () => premultiply(plane, bytes.subarray(0, 16)),
    () => unpremultiply(plane, bytes.subarray(0, 16)),
    () => alphaOver(plane, plane, bytes.subarray(0, 16)),
  ]) assert.throws(run, invalid);
  pool.allocFloat32(16).fill(1);
  assert.ok(plane.every(value => value === 0.625));
  pool.arenaPtr = 2 ** 31 + 1;
  assert.throws(() => pool.allocUint8(1), invalid);
  assert.equal(pool.arenaPtr, 2 ** 31 + 1);
});

test('64 位指纹相等时还会核对静态区表字节', () => {
  const buffer = new ArrayBuffer(32);
  const stamp = syncLutBytes(lut.table, Float32Array, buffer, 4, 28, null);
  assert.equal(typeof stamp, 'bigint');
  assert.equal(stamp, lutFingerprint(lut.table));
  const dest = new Float32Array(buffer, 4, lut.table.length);
  dest.fill(-1);
  assert.equal(syncLutBytes(lut.table, Float32Array, buffer, 4, 28, stamp), stamp);
  assert.deepEqual(dest, lut.table);
});

test('半整数查表在标量与 SIMD 中一致，大表的右端点不越界', () => {
  const input = Float32Array.of(1 / 6, 0.5, 5 / 6, NaN, 1);
  for (const simd of [true, false]) {
    const result = applyLut1D(input, lut, new Float32Array(input.length), { simd });
    assert.equal(result[0], lut.table[0]);
    assert.equal(result[1], lut.table[2]);
    assert.deepEqual(result, input.map(value => lookupLut1D(value, lut, { interpolate: false })));
  }
  const size = 4194307;
  const large = { ...lut, size, scale: size, table: new Float32Array(size + 1) };
  large.table[size] = 0.75;
  assert.equal(lookupLut1D(1, large, { interpolate: false }), 0.75);
  assert.equal(applyLut1D(Float32Array.of(1), large, new Float32Array(1))[0], 0.75);
  assert.throws(() => toCube1D({ ...lut, size: 1 }), invalid);
});

test('FFmpeg 1D 表的点数上限只约束 .cube 导出', () => {
  const limit = bakeLut1D(value => value, { size: 65535 });
  assert.match(toCube1D(limit), /LUT_1D_SIZE 65536\n/);
  const oversized = bakeLut1D(value => value, { size: 65536 });
  assert.throws(() => toCube1D(oversized), { ...invalid, message: /65536/ });
  assert.equal(applyLut1D(Float32Array.of(1), oversized, new Float32Array(1))[0], 1);
});

test('independent equal-length shared buffers support planar, packed, offset and pool outputs', (t) => {
  const shared = () => new SharedArrayBuffer(48);
  const src = new Float32Array(shared(), 0, 4);
  src.set([0.25, 0.5, 0.75, 1]);
  const names = ['R', 'G', 'B', 'A'];
  const planes = Object.fromEntries(names.map(name => [name, new Float32Array(shared(), 0, 1)]));
  assert.deepEqual(deinterleaveSoA(src, 4, names, { out: planes }), deinterleaveSoA(src.slice(), 4, names));
  const bytes = new Uint8Array(shared(), 0, 4);
  const byteLut = { ...lut, table: Uint8Array.of(0, 85, 170, 255) };
  for (const operation of [
    (input, out) => encodeSrgb8(input, out),
    (input, out) => alphaOverToSrgb8(input, input, out),
    (input, out) => applyLut1DU8(input, byteLut, out),
  ]) assert.deepEqual(operation(src, bytes), operation(src.slice(), new Uint8Array(4)));
  assert.deepEqual(applyLut1D(src, lut, new Float32Array(shared(), 4, 4)), applyLut1D(src, lut, new Float32Array(4)));
  const pools = [1, 2].map(() => createCompPool({ threads: 2, arenaBytes: 262144 }));
  t.after(() => Promise.all(pools.map(pool => pool.close())));
  const input = pools[0].allocFloat32(4);
  input.set(src);
  assert.deepEqual(encodeSrgb8(input, pools[1].allocUint8(4), { pool: pools[0] }), encodeSrgb8(src, new Uint8Array(4)));
});

test('共享像素经 structuredClone 后仍在写入前检查重叠区间', () => {
  const buffer = new SharedArrayBuffer(48);
  const source = new Float32Array(buffer, 0, 4).fill(0.25);
  const clone = structuredClone(buffer);
  assert.notEqual(clone, buffer);
  const before = new Uint8Array(buffer).slice();
  assert.throws(() => applyLut1D(source, lut, new Float32Array(clone, 4, 4)), invalid);
  assert.deepEqual(new Uint8Array(buffer), before);
  const separate = new Float32Array(clone, 16, 4);
  assert.deepEqual(applyLut1D(source, lut, separate), applyLut1D(source, lut, new Float32Array(4)));
});

test('跨视图重叠在标量、SIMD、共享内存三路均显式报错', (t) => {
  const pool = createCompPool({ threads: 2, arenaBytes: 262144 });
  t.after(() => pool.close());
  for (const opts of [{ simd: false }, {}, { pool }]) {
    const plane = pool.allocFloat32(16);
    const src = plane.subarray(0, 8), dst = plane.subarray(4, 12);
    for (const run of [
      () => applyLut1D(src, lut, dst, opts),
      () => alphaOver(src, src, dst, opts),
      () => premultiply(src, dst),
      () => unpremultiply(src, dst),
      () => deinterleaveChannel(src, 2, 0, dst.subarray(0, 4), opts),
      () => deinterleaveSoA(src, 2, ['R', 'G'], { ...opts, out: { G: dst.subarray(0, 4) } }),
    ]) assert.throws(run, invalid);
  }
});

test('逐通道报告浮点结果溢出，并允许有限次正规数', (t) => {
  const pool = createCompPool({ threads: 2, arenaBytes: 1048576 });
  t.after(() => pool.close());
  const tiny = 2 ** -149;
  assert.throws(() => unpremultiply(Float32Array.of(1, 0, 0, tiny)), nonFinite);
  assert.throws(() => unpremultiply(Float32Array.of(1e30, 0, 0, 1e-20)), nonFinite);
  assert.throws(() => premultiply(Float32Array.of(1e30, 0, 0, 1e20)), nonFinite);
  assert.equal(unpremultiply(Float32Array.of(tiny, 0, 0, tiny))[0], 1);
  const count = 8193;
  const base = pool.allocFloat32(count * 4), layer = pool.allocFloat32(base.length);
  for (const pixel of [0, 1026, count - 1]) {
    base.set([3e38, 0, 0, 1], pixel * 4);
    layer.set([3e38, 0, 0, 0], pixel * 4);
    for (const opts of [{ simd: false }, {}, { pool }]) {
      const check = error => error.code === nonFinite.code && error.detail.index === pixel && error.detail.channel === 'R';
      assert.throws(() => alphaOver(base, layer, new Float32Array(base.length), opts), check);
      assert.throws(() => alphaOverToSrgb8(base, layer, new Uint8Array(base.length), opts), check);
    }
    base.fill(0);
    layer.fill(0);
  }
  for (const values of [[NaN, 0, 0, 0], [NaN, 0.5, 0.5, NaN], [0, Infinity, 0, 0], [0, 0, 0, -Infinity]]) {
    const bytes = Buffer.from(Float32Array.from(values).buffer);
    assert.throws(() => pageRgba8(bytes, new Uint8Array(4)), nonFinite);
  }
});

test('噪点不接受会溢出的强度或叠加结果', () => {
  assert.throws(() => frameNoise(1, 0, 16, { strength: 1e308 }), invalid);
  assert.throws(() => addFrameNoise(new Float32Array(32).fill(3e38), 1, 0, { strength: 3e38 }), nonFinite);
});

test('超出定时器范围的超时值立即报错', () => {
  for (const timeoutMs of [0, -1, NaN, Infinity, 2147483648]) {
    assert.throws(() => openRawVideoMux({ ffmpeg: 'ffmpeg', width: 2, height: 2, fps: '24/1', timeoutMs }), invalid);
  }
});
