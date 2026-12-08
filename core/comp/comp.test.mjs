// core/comp 的单测：查找表、辅助通道解交错、线性预乘叠加、噪点种子、MP4 box 跳跃、EXR 往返与流式封装。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { alphaOver, alphaOverToSrgb8, alphaOverToSrgb8Scalar, encodeSrgb8, encodeSrgb8Scalar, premultiply, srgbCode8, unpremultiply } from './alpha-over.mjs';
import { deinterleaveAov, deinterleaveChannel, deinterleaveSoA } from './aux-channels.mjs';
import { CompInvariantError, PIXEL_NON_FINITE } from './errors.mjs';
import { isFaststart, isFaststartFile, topLevelBoxes, topLevelBoxesFile } from './faststart.mjs';
import { readExr, writeExr } from './exr.mjs';
import { LUT_SIZE, applyLut1D, applyLut1DU8, bakeLut1D, bakeShaperLut, bakeSrgbLut, escapeFilterValue, lookupLut1D, lut1dFilter, lutMaxError, shaperValue, srgbEncode, toCube1D, writeCube1DFile } from './lut.mjs';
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
  const stops = [-10, -9, -7, 6.5];
  const samples = Float32Array.from(stops, ev => shaper.mid * 2 ** ev);
  for (const interpolate of [false, true]) {
    const bulk = applyLut1D(samples, lut, new Float32Array(samples.length), { interpolate });
    for (const [index, ev] of stops.entries()) {
      const expected = (ev + 10) / 16.5;
      for (const actual of [lookupLut1D(samples[index], lut, { interpolate }), bulk[index]]) {
        assert.ok(Math.abs(actual - expected) <= 1e-3, `${ev} EV: ${actual} vs ${expected}`);
      }
    }
  }
  const rows = toCube1D(lut).trim().split('\n').slice(4);
  const center = lut.lo + (lut.hi - lut.lo) / 2;
  assert.ok(Math.abs(Number(rows[lut.size / 2].split(' ')[0]) - shaperValue(center, shaper)) < 1e-6);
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

test('.cube 1D 文本：声明点数 = 实际行数（含右端点），默认域不写 DOMAIN', () => {
  const lut = bakeSrgbLut({ size: 8 });
  const text = toCube1D(lut);
  const lines = text.trim().split('\n');
  assert.match(lines[0], /^TITLE "/);
  assert.equal(lines[1], `LUT_1D_SIZE ${lut.table.length}`);
  assert.equal(lines[1], 'LUT_1D_SIZE 9');
  assert.equal(lines.length, lut.table.length + 2);
  assert.equal(lines[2].split(' ').length, 3);
  assert.doesNotMatch(text, /DOMAIN_M/);
  assert.equal(lut1dFilter('a b:c.cube'), `lut1d=file=${escapeFilterValue('a b:c.cube')}:interp=linear`);
  assert.equal(escapeFilterValue('a b:c.cube'), 'a\\\\\\ b\\\\:c.cube');
});

test('.cube 1D 非 [0,1] 定义域：显式写 DOMAIN_MIN / DOMAIN_MAX，行数仍等于声明点数', () => {
  const lut = bakeLut1D((x) => x, { size: 4, lo: -2, hi: 6 });
  const lines = toCube1D(lut).trim().split('\n');
  assert.equal(lines[1], 'LUT_1D_SIZE 5');
  assert.equal(lines[2], 'DOMAIN_MIN -2 -2 -2');
  assert.equal(lines[3], 'DOMAIN_MAX 6 6 6');
  assert.equal(lines.length, 5 + 4);
  assert.equal(lines.at(-1), '6 6 6');
});

test('.cube 原子写盘：只写私有工作目录，随机后缀 + rename 后零残留 .tmp', () => {
  const dir = mkdtempSync(join(tmpdir(), 'beiming-comp-cube-'));
  try {
    const lut = bakeSrgbLut({ size: 8 });
    const a = writeCube1DFile(dir, lut, { name: 'srgb.cube' });
    const b = writeCube1DFile(dir, lut, { name: 'other.cube' });
    assert.equal(a, join(dir, 'srgb.cube'));
    assert.notEqual(a, b);
    assert.equal(readFileSync(a, 'utf8'), toCube1D(lut));
    assert.deepEqual(readdirSync(dir).sort(), ['other.cube', 'srgb.cube']);
    assert.throws(() => writeCube1DFile(dir, lut, { name: '../escape.cube' }), (e) => e.code === 'usage.bad-argument');
    assert.throws(() => writeCube1DFile('', lut), (e) => e.code === 'usage.bad-argument');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('FFmpeg lut1d 浮点白点往返：[1,1,1] 输出精确等于 1.0，不被截断', { skip: !hasFfmpeg && '环境缺少 ffmpeg' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'beiming-comp-white-'));
  try {
    const cube = writeCube1DFile(dir, bakeLut1D((x) => x, { size: 8 }), { name: 'identity.cube' });
    const pixels = 4;
    const input = Buffer.alloc(pixels * 3 * 4);
    for (let i = 0; i < pixels * 3; i++) input.writeFloatLE(1, i * 4);
    const run = spawnSync('ffmpeg', ['-hide_banner', '-nostdin', '-v', 'error',
      '-f', 'rawvideo', '-pixel_format', 'gbrpf32le', '-video_size', '2x2', '-framerate', '24/1', '-i', '-',
      '-filter_complex', `lut1d=file=${cube}:interp=linear`, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'gbrpf32le', '-'],
    { input, maxBuffer: 1 << 20 });
    assert.equal(run.status, 0, run.stderr?.toString());
    const out = new Float32Array(run.stdout.buffer, run.stdout.byteOffset, run.stdout.length / 4);
    assert.equal(out.length, pixels * 3);
    for (const v of out) assert.equal(v, 1, '白点必须原样输出 1.0');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-8 强验：错误类型的 out 与越界的 lut.size 一律显式报错', () => {
  const interleaved = Float32Array.from({ length: 12 }, (_, i) => i);
  const badArg = (e) => e.code === 'usage.bad-argument';
  assert.throws(() => deinterleaveChannel(interleaved, 3, 0, new Uint32Array(4)), badArg);
  assert.throws(() => deinterleaveChannel(interleaved, 3, 0, new Float64Array(4)), badArg);
  assert.throws(() => deinterleaveChannel(interleaved, 3, 0, [0, 0, 0, 0]), badArg);
  assert.throws(() => deinterleaveSoA(interleaved, 3, ['R', 'G', 'B'], { out: { R: new Uint32Array(4), G: new Float32Array(4), B: new Float32Array(4) } }), badArg);
  const shared = new Float32Array(8);
  assert.throws(() => deinterleaveChannel(interleaved, 3, 0, shared.subarray(0, 3)), badArg);

  const lut = bakeSrgbLut({ size: 8 });
  const src = Float32Array.from([0, 0.5, 1]);
  for (const size of [0, -1, lut.table.length, lut.table.length + 3, 1.5, Number.NaN]) {
    const broken = { ...lut, size };
    assert.throws(() => applyLut1D(src, broken, new Float32Array(3)), badArg, `size=${size}`);
    assert.throws(() => applyLut1DU8(src, broken, new Uint8Array(3)), badArg, `size=${size}`);
    assert.throws(() => lookupLut1D(0.5, broken), badArg, `size=${size}`);
  }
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

test('全不透明快路径与混合 alpha 组：与标量参考逐字节一致（含负值、超 1 值与次正规数）', () => {
  // 4 像素一组，按 out_a = la + ba * (1 - la) 实算覆盖全 255 快路径、混合组真实 out_a = 0 与 4 组单车道非 255；均须与标量 0 差异
  const groups = [
    { la: [1, 1, 1, 1], ba: [1, 1, 1, 1] },          // out_a = [1, 1, 1, 1]（全不透明快路径）
    { la: [1, 0.5, 1, 1], ba: [1, 1, 1, 1] },        // out_a = [1, 1, 1, 1]（layer 半透叠不透明底图，仍走快路径）
    { la: [0, 1, 1, 1], ba: [1, 1, 1, 1] },          // out_a = [1, 1, 1, 1]（layer 全透叠不透明底图，仍走快路径）
    { la: [0, 0.5, 0.5, 1], ba: [0, 0.5, 0, 1] },    // out_a = [0, 0.75, 0.5, 1]（混合查表路径，真实含 out_a = 0）
    { la: [0, 1, 1, 1], ba: [0, 1, 1, 1] },          // out_a = [0, 1, 1, 1]（仅 lane 0 非 255）
    { la: [1, 0.5, 1, 1], ba: [1, 0, 1, 1] },        // out_a = [1, 0.5, 1, 1]（仅 lane 1 非 255）
    { la: [1, 1, 0.25, 1], ba: [1, 1, 0.5, 1] },     // out_a = [1, 1, 0.625, 1]（仅 lane 2 非 255）
    { la: [1, 1, 1, 0.5], ba: [1, 1, 1, 0.5] },      // out_a = [1, 1, 1, 0.75]（仅 lane 3 非 255）
  ];
  const pixels = groups.length * 4 + 3;
  const len = pixels * 4;
  const base = new Float32Array(len);
  const layer = new Float32Array(len);
  const colors = [0.25, -0.5, 1.75, 0, 5e-45, 1, 0.99999994, 1e-38];
  for (let p = 0; p < pixels; p++) {
    const g = groups[Math.floor(p / 4)] ?? groups[0];
    const lane = p % 4;
    for (let c = 0; c < 3; c++) {
      base[p * 4 + c] = colors[(p * 3 + c) % colors.length];
      layer[p * 4 + c] = colors[(p * 5 + c + 1) % colors.length];
    }
    base[p * 4 + 3] = g.ba[lane];
    layer[p * 4 + 3] = g.la[lane];
  }
  const out = new Uint8Array(len);
  alphaOverToSrgb8(base, layer, out);
  assert.deepEqual(out, alphaOverToSrgb8Scalar(base, layer, new Uint8Array(len)));
  const enc = new Uint8Array(len);
  encodeSrgb8(base, enc);
  assert.deepEqual(enc, encodeSrgb8Scalar(base, new Uint8Array(len)));
  // 整组全不透明的首组 alpha 字节全 255；第 3 组含真实 out_a = 0；第 4..7 组分别仅单车道非 255
  const groupA8 = (gIdx) => [0, 1, 2, 3].map((lane) => out[(gIdx * 4 + lane) * 4 + 3]);
  assert.deepEqual(groupA8(0), [255, 255, 255, 255]);
  assert.equal(groupA8(3)[0], 0);
  for (let lane = 0; lane < 4; lane++) {
    const a8 = groupA8(4 + lane);
    assert.ok(a8[lane] < 255, `第 ${4 + lane} 组 lane ${lane} 应非 255，实际 ${a8[lane]}`);
    for (let other = 0; other < 4; other++) {
      if (other !== lane) assert.equal(a8[other], 255, `第 ${4 + lane} 组 lane ${other} 应为 255`);
    }
  }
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

test('P2-4 frameNoise 逐像素等于 (noiseValue(seed, frame, i) - 0.5) * strength', () => {
  for (const seed of [0, 2147483647, 4294967295, 7802]) {
    for (const frame of [0, 1, 37]) {
      for (const strength of [0, 0.1, 1]) {
        const plane = frameNoise(seed, frame, 16, { strength });
        for (let i = 0; i < 16; i++) {
          assert.equal(plane[i], Math.fround((noiseValue(seed, frame, i) - 0.5) * strength), `seed=${seed} frame=${frame} i=${i}`);
        }
      }
    }
  }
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

test('P2-7 帧字节数按真实像素格式算，奇数尺寸的 yuv420p 与错字节数写入都显式报错', { skip: !hasFfmpeg && '环境缺少 ffmpeg' }, async () => {
  const badArg = (e) => e.code === 'usage.bad-argument';
  assert.throws(() => rawVideoInputArgs({ width: 3, height: 2, fps: '24/1' }), badArg);
  assert.throws(() => rawVideoInputArgs({ width: 4, height: 5, fps: '24/1' }), badArg);
  assert.throws(() => rawVideoInputArgs({ width: 4, height: 2, fps: '24/1', pixFmt: 'nv12' }), badArg);
  assert.deepEqual(rawVideoInputArgs({ width: 3, height: 5, fps: '24/1', pixFmt: 'rgba' }).slice(-6),
    ['-video_size', '3x5', '-framerate', '24/1', '-i', 'pipe:0']);

  const dir = mkdtempSync(join(tmpdir(), 'beiming-comp-fmt-'));
  try {
    for (const [pixFmt, bpp] of [['rgba', 4], ['rgb24', 3], ['gbrpf32le', 12], ['yuv420p', 1.5]]) {
      const out = join(dir, `${pixFmt}.raw`);
      const mux = openRawVideoMux({ ffmpeg: 'ffmpeg', width: 4, height: 2, fps: '24/1', pixFmt, args: ['-frames:v', '1', '-f', 'rawvideo', '-y', out] });
      assert.equal(mux.frameBytes, 4 * 2 * bpp);
      await assert.rejects(() => mux.write(Buffer.alloc(mux.frameBytes - 1)), badArg);
      await assert.rejects(() => mux.write(Buffer.alloc(mux.frameBytes + 4)), badArg);
      await mux.write(Buffer.alloc(mux.frameBytes));
      assert.equal(await mux.finish(), 0);
      assert.equal(readFileSync(out).length, mux.frameBytes);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-6 子进程提前退出：stdin 的 EPIPE 收进 failure 显式拒绝，整进程不崩', { skip: process.platform === 'win32' && '需要 /bin/false' }, async () => {
  const mux = openRawVideoMux({ ffmpeg: '/bin/false', width: 1920, height: 1080, fps: '24/1' });
  const frame = Buffer.alloc(mux.frameBytes);
  await assert.rejects(async () => {
    for (let count = 0; count < 8; count++) await mux.write(frame);
  });
  await assert.rejects(() => mux.finish());
  await mux.abort();
  await assert.rejects(() => mux.write(frame), { code: 'usage.bad-argument' });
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
    await assert.rejects(() => mux.write(Buffer.alloc(mux.frameBytes)), { code: 'usage.bad-argument' });
    assert.equal(readFileSync(out).length, 2 * 4 * 2 * 1.5);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
