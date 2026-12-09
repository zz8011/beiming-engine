// INV-04 硬门：噪点种子防撞零 & 乱序分片像素比特确定性（BM-SPEC-2026-CORE-02 §4.2）。
// 两条断言：顺序渲 [0..23] 与乱序分片 [23, 0, 12, 5] 的对应帧原始像素 SHA-256 逐字节相等；
// 种子 0 / 2147483647 / 4294967295 的噪点哈希互异且可复现。
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { addFrameNoise, frameNoise, normalizeNoiseSeed, noiseValue } from '../../core/comp/noise.mjs';
import { finishFilters } from '../../beiming/comp/stitch.mjs';

const WIDTH = 320, HEIGHT = 180;
const PIXELS = WIDTH * HEIGHT;
const FRAMES = 24;
const SEED = 20261206;

const sha256 = (buf) => createHash('sha256').update(Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength)).digest('hex');

/** 一帧的原始像素：线性底色 + 该帧的噪点（无状态，只依赖 (seed, frame)） */
function renderFrame(seed, frame) {
  const pixels = new Float32Array(PIXELS);
  for (let i = 0; i < PIXELS; i++) pixels[i] = ((i * 7 + frame * 13) % 251) / 251;
  return addFrameNoise(pixels, seed, frame, { strength: 0.04 });
}

test('INV-04a：顺序 [0..23] 与乱序分片 [23, 0, 12, 5] 逐帧 SHA-256 完全相等', () => {
  const sequential = new Map();
  for (let f = 0; f < FRAMES; f++) sequential.set(f, sha256(renderFrame(SEED, f)));

  for (const shard of [[23, 0, 12, 5], [5, 12, 0, 23], [12, 23, 5, 0]]) {
    for (const f of shard) {
      assert.equal(sha256(renderFrame(SEED, f)), sequential.get(f), `分片 ${shard.join(',')} 的第 ${f} 帧哈希不一致`);
    }
  }
  // 24 帧的哈希两两不同：噪点确实逐帧在变，不是常数。
  assert.equal(new Set(sequential.values()).size, FRAMES);
});

test('INV-04b：种子 0 / 2147483647 / 4294967295 归一化互异、噪点哈希互异且可复现', () => {
  const seeds = [0, 2147483647, 4294967295];
  const normalized = seeds.map(normalizeNoiseSeed);
  assert.deepEqual(normalized, [1, 2, 4]);
  assert.equal(new Set(normalized).size, seeds.length);
  for (const v of normalized) assert.ok(Number.isInteger(v) && v >= 1 && v <= 2147483646, `归一化种子越界：${v}`);

  const digests = seeds.map((seed) => sha256(frameNoise(seed, 0, PIXELS, { strength: 0.04 })));
  assert.equal(new Set(digests).size, seeds.length, '三组极值种子的噪点必须互异');
  // 可复现：再算一遍逐字节相同。
  seeds.forEach((seed, i) => assert.equal(sha256(frameNoise(seed, 0, PIXELS, { strength: 0.04 })), digests[i]));
  // 种子 0 不会再撞成「不固定」的 0。
  assert.notEqual(normalizeNoiseSeed(0), 0);
});

test('INV-04c：噪点是 (种子, 帧号, 像素下标) 的纯函数，值域落在 ±strength/2', () => {
  const strength = 0.04;
  const plane = frameNoise(SEED, 7, PIXELS, { strength });
  for (let i = 0; i < PIXELS; i++) {
    assert.ok(Math.abs(plane[i]) <= strength / 2, `第 ${i} 个采样越界：${plane[i]}`);
  }
  assert.notDeepEqual([...frameNoise(SEED, 8, 16, { strength })], [...frameNoise(SEED, 7, 16, { strength })]);
  // 逐像素与纯函数 noiseValue 同口径（float32 存储只允许一次 fround）
  for (let i = 0; i < 16; i++) {
    assert.equal(plane[i], Math.fround((noiseValue(SEED, 7, i) - 0.5) * strength), `第 ${i} 个采样与 noiseValue 不一致`);
  }
  assert.throws(() => frameNoise(SEED, -1, 16), (e) => e.code === 'usage.bad-argument');
  assert.throws(() => normalizeNoiseSeed(Number.NaN), (e) => e.code === 'usage.bad-argument');
});

test('INV-04d：finishFilters 三极值种子的 all_seed 互异（1 / 2 / 4），与 normalizeNoiseSeed 同口径', () => {
  const seeds = [0, 2147483647, 4294967295];
  const filters = seeds.map((s) => finishFilters({ grain: 0.02, vignette: 0 }, s).yuv);
  const got = filters.map((f) => Number(/all_seed=(\d+)/.exec(f)[1]));
  assert.deepEqual(got, [1, 2, 4]);
  assert.equal(new Set(filters).size, seeds.length, '三极值种子的收尾滤镜串必须互异');
  seeds.forEach((s, i) => assert.equal(got[i], normalizeNoiseSeed(s)));
  // 旧写法 seed % 2147483647 会把 0 与 2147483647 撞成 0，而 all_seed=0 在 FFmpeg 里等于不固定种子
  for (const v of got) assert.notEqual(v, 0);
  // 非极值种子也统一走归一化，不再保留 legacy 取模口径
  for (const s of [1, 7, 7802, 2147483646]) {
    assert.equal(Number(/all_seed=(\d+)/.exec(finishFilters({ grain: 0.5 }, s).yuv)[1]), normalizeNoiseSeed(s));
  }
});
