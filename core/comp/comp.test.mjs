// core/comp 的单测：查找表、辅助通道解交错、线性预乘叠加、噪点种子、MP4 box 跳跃、EXR 往返与流式封装。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { alphaOver, alphaOverToSrgb8, encodeSrgb8, premultiply, srgbCode8, unpremultiply } from './alpha-over.mjs';
import { deinterleaveAov, deinterleaveChannel, deinterleaveSoA } from './aux-channels.mjs';
import { CompInvariantError, PIXEL_NON_FINITE } from './errors.mjs';
import { isFaststart, isFaststartFile, topLevelBoxes, topLevelBoxesFile } from './faststart.mjs';
import { readExr, writeExr } from './exr.mjs';
import { LUT_SIZE, applyLut1D, bakeLut1D, bakeShaperLut, bakeSrgbLut, escapeFilterValue, lookupLut1D, lut1dFilter, lutMaxError, shaperValue, srgbEncode, toCube1D } from './lut.mjs';
import { NOISE_SEED_MODULUS, frameNoise, normalizeNoiseSeed, noiseValue } from './noise.mjs';
import { openRawVideoMux, rawVideoInputArgs } from './stream-mux.mjs';

const hasFfmpeg = spawnSync('ffmpeg', ['-version']).error?.code !== 'ENOENT';

test('sRGB 查找表：4096 点烘焙，线性 0.5 → 188，解析式误差 < 1/255', () => {
  const lut = bakeSrgbLut();
  assert.equal(lut.table.length, LUT_SIZE + 1);
  assert.equal(srgbCode8(0.5), 188);
  assert.ok(Math.abs(lookupLut1D(0.5, lut) - srgbEncode(0.5)) < 1e-6);
  assert.ok(lutMaxError(lut, srgbEncode) < 1 / 255, `最大误差 ${lutMaxError(lut, srgbEncode)}`);
  assert.equal(lookupLut1D(-3, lut), 0);
  assert.equal(lookupLut1D(7, lut), 1);
});

test('对数整形表与标量公式一致，两端外推被夹住', () => {
  const shaper = { minEv: -10, maxEv: 6.5, mid: 0.18 };
  const lut = bakeShaperLut(shaper);
  assert.ok(Math.abs(lookupLut1D(0.18, lut) - shaperValue(0.18, shaper)) < 1e-4);
  assert.equal(lookupLut1D(0, lut), 0);
  assert.equal(lookupLut1D(1e6, lut), 1);
  assert.throws(() => bakeShaperLut({ minEv: 2, maxEv: 1, mid: 0.18 }), (e) => e.code === 'usage.bad-argument');
});

test('整条平面查表：与逐点标量口径一致，插值版更准，输出长度不符报错', () => {
  const lut = bakeSrgbLut();
  const src = Float32Array.from([0, 0.18, 0.5, 1, 2, -1]);
  const out = new Float32Array(src.length);
  applyLut1D(src, lut, out);
  for (let i = 0; i < src.length; i++) {
    const clamped = Math.min(1, Math.max(0, src[i]));
    assert.ok(Math.abs(out[i] - srgbEncode(clamped)) <= 1 / 255, `第 ${i} 个 ${out[i]} vs ${srgbEncode(clamped)}`);
  }
  assert.throws(() => applyLut1D(src, lut, new Float32Array(2)), (e) => e.code === 'usage.bad-argument');
  assert.throws(() => bakeLut1D(() => 0, { size: 0 }), (e) => e.code === 'usage.bad-argument');
});

test('.cube 1D 文本：头两行是 TITLE 与 LUT_1D_SIZE，行数 = 点数 + 1', () => {
  const text = toCube1D(bakeSrgbLut({ size: 8 }));
  const lines = text.trim().split('\n');
  assert.match(lines[0], /^TITLE "/);
  assert.equal(lines[1], 'LUT_1D_SIZE 8');
  assert.equal(lines.length, 8 + 1 + 2);
  assert.equal(lines[2].split(' ').length, 3);
  assert.equal(lut1dFilter('a b:c.cube'), `lut1d=file=${escapeFilterValue('a b:c.cube')}:interp=linear`);
  assert.equal(escapeFilterValue('a b:c.cube'), 'a\\\\\\ b\\\\:c.cube');
});

test('滤镜值转义与旧口径逐字一致', () => {
  assert.equal(escapeFilterValue('a:b'), 'a\\\\:b');
  assert.equal(escapeFilterValue("it's"), "it\\\\\\'s");
  assert.equal(escapeFilterValue('x,y[z];w'), 'x\\,y\\[z\\]\\;w');
  assert.equal(escapeFilterValue('plain/path.cube'), 'plain/path.cube');
});

test('解交错：线性步长直写 SoA，默认 aov 为空时零开销', () => {
  const interleaved = Float32Array.from([1, 2, 3, 4, 5, 6, 7, 8, 9]);
  assert.deepEqual([...deinterleaveChannel(interleaved, 3, 0)], [1, 4, 7]);
  assert.deepEqual([...deinterleaveChannel(interleaved, 3, 2)], [3, 6, 9]);
  const soa = deinterleaveSoA(interleaved, 3, ['R', 'G', 'B']);
  assert.deepEqual(Object.keys(soa), ['R', 'G', 'B']);
  assert.deepEqual([...soa.G], [2, 5, 8]);
  assert.deepEqual(deinterleaveSoA(interleaved, 3, []), {});
  assert.deepEqual(deinterleaveAov(interleaved, 3, undefined), {});
  assert.deepEqual(deinterleaveAov(interleaved, 3, ['Z']), { Z: Float32Array.from([1, 4, 7]) });
  assert.throws(() => deinterleaveChannel(interleaved, 3, 3), (e) => e.code === 'usage.bad-argument');
  assert.throws(() => deinterleaveSoA(interleaved, 3, ['a', 'b', 'c', 'd']), (e) => e.code === 'usage.bad-argument');
});

test('预乘 / 解预乘：alpha 为 0 时颜色归 0，不产生 NaN', () => {
  const straight = Float32Array.from([1, 0.5, 0.25, 0.5, 1, 1, 1, 0]);
  const premul = premultiply(Float32Array.from(straight));
  assert.deepEqual([...premul], [0.5, 0.25, 0.125, 0.5, 0, 0, 0, 0]);
  const back = unpremultiply(Float32Array.from(premul));
  for (let i = 0; i < 4; i++) assert.ok(Math.abs(back[i] - straight[i]) < 1e-6, `第 ${i} 路 ${back[i]} vs ${straight[i]}`);
  // alpha 为 0 的像素没有可解的预乘量：颜色归 0，不产生 NaN / Infinity。
  assert.deepEqual([...back.subarray(4)], [0, 0, 0, 0]);
});

test('预乘 Alpha-Over：半透明白叠纯黑，线性 0.5 → sRGB 码值 188', () => {
  const base = Float32Array.from([0, 0, 0, 1]);
  const layer = Float32Array.from([0.5, 0.5, 0.5, 1]);
  const out = new Uint8Array(4);
  alphaOverToSrgb8(base, layer, out);
  assert.deepEqual([...out], [188, 188, 188, 255]);
});

test('Alpha-Over 的算式：layer + base·(1 − layerA)，alpha 同式叠加', () => {
  const base = Float32Array.from([0.2, 0.4, 0.6, 1]);
  const layer = Float32Array.from([0.1, 0.1, 0.1, 0.25]);
  const out = alphaOver(base, layer, new Float32Array(4));
  assert.ok(Math.abs(out[0] - (0.1 + 0.2 * 0.75)) < 1e-7);
  assert.ok(Math.abs(out[3] - (0.25 + 1 * 0.75)) < 1e-7);
});

test('极小 alpha = 1e-4：解预乘不溢出，8 位输出不出白边', () => {
  const layer = Float32Array.from([1e-4, 1e-4, 1e-4, 1e-4]);
  const un = unpremultiply(Float32Array.from(layer));
  for (const v of un) assert.ok(Number.isFinite(v) && v <= 1 + 1e-6, `解预乘越界 ${v}`);
  const out = new Uint8Array(4);
  encodeSrgb8(layer, out);
  assert.deepEqual([...out], [0, 0, 0, 0], 'alpha 量化成 0 的像素颜色必须归零，否则出白边');
});

test('NaN / Infinity 必抛 VERIFY_PIXEL_NON_FINITE（不静默归零）', () => {
  const good = Float32Array.from([0.1, 0.2, 0.3, 1]);
  const isNonFinite = (e) => e instanceof CompInvariantError && e.code === PIXEL_NON_FINITE;
  for (const bad of [Number.NaN, Infinity, -Infinity]) {
    assert.throws(() => alphaOver(Float32Array.from([bad, 0, 0, 1]), good, new Float32Array(4)), isNonFinite);
    assert.throws(() => alphaOver(good, Float32Array.from([0, 0, bad, 1]), new Float32Array(4)), isNonFinite);
    assert.throws(() => encodeSrgb8(Float32Array.from([0, bad, 0, 1]), new Uint8Array(4)), isNonFinite);
    assert.throws(() => premultiply(Float32Array.from([0, 0, 0, bad])), isNonFinite);
  }
  try {
    alphaOver(good, Float32Array.from([0, 0, 0, Number.NaN]), new Float32Array(4));
    assert.fail('应当抛错');
  } catch (e) {
    assert.equal(e.code, PIXEL_NON_FINITE);
    assert.equal(e.detail.index, 0);
    assert.equal(e.detail.channel, 'A');
  }
});

test('噪点种子：0 / 2147483647 / 4294967295 归一化后互异且落在 [1, 2147483646]', () => {
  const seeds = [0, 2147483647, 4294967295];
  const normalized = seeds.map(normalizeNoiseSeed);
  assert.deepEqual(normalized, [1, 2, 4]);
  assert.equal(new Set(normalized).size, 3);
  for (const v of normalized) assert.ok(v >= 1 && v <= NOISE_SEED_MODULUS);
  assert.throws(() => normalizeNoiseSeed(Number.NaN), (e) => e.code === 'usage.bad-argument');
});

test('噪点无状态：同 (种子, 帧) 逐字节相同，换帧换种子都不同', () => {
  const a = frameNoise(0, 3, 64, { strength: 0.1 });
  const b = frameNoise(0, 3, 64, { strength: 0.1 });
  assert.deepEqual(Buffer.from(a.buffer).toString('hex'), Buffer.from(b.buffer).toString('hex'));
  assert.notDeepEqual([...frameNoise(0, 4, 64, { strength: 0.1 })], [...a]);
  assert.notDeepEqual([...frameNoise(1, 3, 64, { strength: 0.1 })], [...a]);
  for (const v of a) assert.ok(Math.abs(v) <= 0.05);
  assert.ok(noiseValue(7, 2, 5) >= 0 && noiseValue(7, 2, 5) < 1);
});

test('MP4 box 跳跃：文件版与内存版语义一致，截断盒不判 faststart', () => {
  const dir = mkdtempSync(join(tmpdir(), 'beiming-comp-box-'));
  const box = (type, len = 8) => { const b = Buffer.alloc(len); b.writeUInt32BE(len, 0); b.write(type, 4, 'latin1'); return b; };
  const write = (name, buf) => { const p = join(dir, name); writeFileSync(p, buf); return p; };
  try {
    const ok = Buffer.concat([box('ftyp', 16), box('moov'), box('mdat', 12)]);
    const bad = Buffer.concat([box('ftyp', 16), box('mdat', 12), box('moov')]);
    const truncated = Buffer.concat([box('ftyp', 16), box('mdat', 64)]);
    const large = Buffer.alloc(24);
    large.writeUInt32BE(1, 0); large.write('mdat', 4, 'latin1'); large.writeBigUInt64BE(1024n, 8);
    for (const [buf, want] of [[ok, true], [bad, false], [truncated, false], [Buffer.concat([box('ftyp', 16), large]), false]]) {
      assert.equal(isFaststart(buf), want);
      assert.equal(isFaststartFile(write(`f-${want}-${buf.length}.mp4`, buf)), want);
      assert.deepEqual(topLevelBoxesFile(write(`b-${want}-${buf.length}.mp4`, buf)), topLevelBoxes(buf));
    }
    assert.equal(topLevelBoxes(ok).join(','), 'ftyp,moov,mdat');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('EXR：RAW 与 ZIPS 双向往返逐位相同', () => {
  const width = 8, height = 3;
  const channels = {
    'color.R': Float32Array.from({ length: width * height }, (_, i) => i * 0.25 - 1),
    'color.G': Float32Array.from({ length: width * height }, (_, i) => 1e-6 * i),
    'objectId.id': Uint32Array.from({ length: width * height }, (_, i) => 0xffffffff - i),
  };
  for (const compression of [0, 2]) {
    const decoded = readExr(writeExr({ width, height, channels, compression }), { requiredChannels: Object.keys(channels) });
    assert.equal(decoded.width, width);
    assert.equal(decoded.height, height);
    assert.equal(decoded.compression, compression);
    for (const [name, original] of Object.entries(channels)) {
      assert.equal(decoded.channels[name].constructor, original.constructor);
      assert.equal(Buffer.compare(Buffer.from(decoded.channels[name].buffer), Buffer.from(original.buffer)), 0, name);
    }
  }
  assert.throws(() => writeExr({ width: 0, height: 1, channels }), /无效尺寸/);
  assert.throws(() => readExr(writeExr({ width, height, channels }), { requiredChannels: ['depth.Z'] }), /缺少通道 depth\.Z/);
});

test('rawvideo 流式封装：参数成形，长驻 FFmpeg 吃满一帧后正常收尾', { skip: !hasFfmpeg && '环境缺少 ffmpeg' }, async () => {
  assert.deepEqual(rawVideoInputArgs({ width: 4, height: 2, fps: '24/1' }).slice(-6), ['-video_size', '4x2', '-framerate', '24/1', '-i', 'pipe:0']);
  assert.throws(() => rawVideoInputArgs({ width: 0, height: 2, fps: '24/1' }), (e) => e.code === 'usage.bad-argument');
  const dir = mkdtempSync(join(tmpdir(), 'beiming-comp-mux-'));
  const out = join(dir, 'out.yuv');
  const mux = openRawVideoMux({ ffmpeg: 'ffmpeg', width: 4, height: 2, fps: '24/1', args: ['-frames:v', '2', '-f', 'rawvideo', '-y', out] });
  try {
    for (let f = 0; f < 2; f++) await mux.write(Buffer.alloc(4 * 2 * 1.5, f));
    assert.equal(await mux.finish(), 0);
    assert.equal(readFileSync(out).length, 2 * 4 * 2 * 1.5);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
