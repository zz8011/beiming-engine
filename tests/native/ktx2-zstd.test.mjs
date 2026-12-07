import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import * as zlib from 'node:zlib';
import { ZSTDDecoder } from 'three/examples/jsm/libs/zstddec.module.js';
import { zstdCompress } from '../../engine/native/bridge/zstd.mjs';

function lcg(n, seed) {
  const out = new Uint8Array(n);
  let s = seed >>> 0;
  for (let i = 0; i < n; i++) {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    out[i] = s >>> 24;
  }
  return out;
}

function shaped() {
  const out = new Uint8Array(300000);
  const pal = lcg(512, 7);
  for (let i = 0; i < out.length; i++) {
    const k = i >> 4;
    out[i] = pal[(((k * k) >> 5) % 32) * 16 + (i & 15)];
  }
  return out;
}

function words(n) {
  const out = new Uint8Array(n);
  let s = 12345;
  for (let i = 0; i < n; i += 4) {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    const w = s >>> 28;
    for (let j = 0; j < 4; j++) out[i + j] = w * 16 + j;
  }
  return out;
}

const zeros = new Uint8Array(300000);
const noise = lcg(200000, 1);
const texture = shaped();
const abc = new TextEncoder().encode('abcabcabcabcabcabc');
const vectors = [
  ['空', new Uint8Array(0), 13, 'cb8bff20248ee9af9a64e7478ff6d0d7c3fb54bb3a4996b1562535c521113893'],
  ['单字节', Uint8Array.of(42), 14, 'ef5e8ab0c0636af0f4a33c310b2a462ee1d31ea95df2b5991bea8d0a38117c7b'],
  ['zeros', zeros, 22, 'b40de473a0d910ce20e78f0dc24c424ecf4a66b17f2b406a9a55ee56b1b95783'],
  ['noise', noise, 200016, '8895954beb60d503d70fd5a512c04ed84e751046d16d4d08333253aa4d09cbc7'],
  ['shaped', texture, 46545, 'c5eddae6d23928df57321fd8ec0a78e21dfaad1077b342ee0eeb9222631ff638'],
  ['words', words(131072), 67734, 'dd5bf1f9fdc58b55bfe56acb0579f3bf6c40c977b2605df7e0b0a64e4ea080e6'],
  ['abc', abc, 22, '1665237da283053338c2112432d6f6e584e0368f40e20483b3f6c29e38363c30'],
];
const roundTrips = [
  ...vectors.map(([name, bytes]) => [name, bytes]),
  ['整块', texture.subarray(0, 131072)],
  ['整块加一字节', texture.subarray(0, 131073)],
];

test('Zstd：帧头与空输入', () => {
  assert.equal(Buffer.from(zstdCompress(new Uint8Array(0))).toString('hex'), '28b52ffd803800000000010000');
  for (const [name, bytes] of roundTrips) {
    const frame = Buffer.from(zstdCompress(bytes));
    assert.equal(frame.toString('hex', 0, 6), '28b52ffd8038', name);
    assert.equal(frame.readUInt32LE(6), bytes.length, name);
  }
});

test('Zstd：逐字节还原', async () => {
  const z = new ZSTDDecoder();
  await z.init();
  for (const [name, bytes] of roundTrips) {
    assert.deepEqual(z.decode(zstdCompress(bytes), bytes.length), bytes, name);
  }
});

test('Zstd：Node 内置解压', {
  skip: typeof zlib.zstdDecompressSync !== 'function' && '这个 Node 版本没有内置 Zstd 解压（22.15 起才有）',
}, () => {
  for (const [name, bytes] of roundTrips) {
    assert.ok(zlib.zstdDecompressSync(zstdCompress(bytes)).equals(bytes), name);
  }
});

test('Zstd：确定', () => {
  for (const [name, bytes, length, digest] of vectors) {
    const frame = zstdCompress(bytes);
    assert.deepEqual(zstdCompress(bytes), frame, name);
    assert.equal(frame.length, length, name);
    assert.equal(createHash('sha256').update(frame).digest('hex'), digest, name);
  }
  assert.equal(Buffer.from(zstdCompress(Buffer.from(abc))).toString('hex'), '28b52ffd8038120000004d0000186162630100766e08');
});

test('Zstd：块类型', () => {
  assert.deepEqual(zstdCompress(zeros).subarray(10, 14), Uint8Array.of(2, 0, 16, 0));
  const raw = zstdCompress(noise);
  assert.equal((raw[10] >> 1) & 3, 0);
  assert.equal(raw.length, 200000 + 10 + 2 * 3);
  assert.equal((zstdCompress(texture)[10] >> 1) & 3, 2);
});

test('Zstd：压缩比', () => {
  assert.ok(texture.length / zstdCompress(texture).length > 3);
});

test('Zstd：报错', () => {
  for (const value of [[1, 2, 3], 'ab', new Uint8ClampedArray(2), Object.create(Uint8Array.prototype)]) {
    assert.throws(() => zstdCompress(value), { name: 'TypeError', message: 'Zstandard 压缩需要字节数组（Uint8Array）' });
  }
});

test('Zstd：序列数跨越两处头长边界', async () => {
  const z = new ZSTDDecoder();
  await z.init();
  // 同一词的后继在正序和逆序间交替，初始四个词之后，每次恰好匹配四字节。
  const order = [0, 1, 2, 3, 0, 3, 2, 1];
  for (const [count, header] of [[127, [127]], [128, [128, 128]], [32511, [254, 255]], [32512, [255, 0, 0]]]) {
    const bytes = Uint8Array.from({ length: (count + 4) * 4 }, (_, i) => order[(i >> 2) & 7] * 4 + (i & 3));
    const frame = zstdCompress(bytes);
    const at = 10 + 3 + 1 + 16;
    assert.deepEqual(frame.subarray(at, at + header.length), Uint8Array.from(header));
    assert.deepEqual(z.decode(frame, bytes.length), bytes);
  }
});

test('Zstd：长字面量与重叠匹配', async () => {
  const z = new ZSTDDecoder();
  await z.init();
  for (const length of [31, 32, 4095, 4096, 65536]) {
    const bytes = new Uint8Array(131072);
    const prefix = lcg(length, 7);
    // 让重复字节从前缀最后一位开始，首次匹配的位置恰好等于前缀长度。
    prefix[length - 1] = prefix[length - 2] ^ 255;
    bytes.fill(prefix[length - 1]);
    bytes.set(prefix);
    const frame = zstdCompress(bytes);
    assert.equal((frame[10] >> 1) & 3, 2);
    if (length < 32) assert.equal(frame[13], length << 3);
    else assert.equal(frame[13] & 15, length < 4096 ? 4 : 12);
    assert.deepEqual(z.decode(frame, bytes.length), bytes);
  }
});

import { before, describe } from 'node:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { buildMipChain, encodeKtx2Uastc, rewriteGlbWithKtx2 } from '../../engine/native/bridge/ktx2.mjs';
import { encodePngRgb } from '../../engine/native/bridge/bake-maps.mjs';
import { validateGLBBuffer } from '../../engine/native/bridge/validate.mjs';

function pixels(w, h, pixel) {
  const bytes = new Uint8Array(4 * w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) bytes.set(pixel(x, y), 4 * (y * w + x));
  }
  return bytes;
}

function brick(w, h) {
  return pixels(w, h, (x, y) => {
    if (x < 16 && y < 16) return [180, 120, 60, 255];
    const m = y % 8 === 0 || (x + 8 * ((y >> 3) & 1)) % 16 === 0 ? -40 : 0;
    return [Math.round(110 + 90 * x / w + m), Math.round(98 + 80 * y / h + m),
      Math.round(84 + 70 * (x + y) / (w + h) + m), 255];
  });
}
const solid = (w, h, c) => pixels(w, h, () => c);
function atlas(size) {
  return pixels(size, size, (x, y) => {
    const u = x % 128, v = y % 128;
    if (u < 8 || v < 8 || u >= 104 || v >= 112) return [0, 0, 0, 255];
    const m = v % 16 === 8 || (u + 16 * ((v >> 4) & 1)) % 32 === 8 ? 30 : 0;
    return [120 + (u >> 2) + m, 90 + (v >> 2) + m, 70 + ((u + v) >> 3) + m, 255];
  });
}
function normals(w) {
  return pixels(w, w, (x, y) => {
    const nx = ((x % 8) - 3.5) / 4, ny = ((y % 8) - 3.5) / 4;
    const len = Math.sqrt(nx * nx + ny * ny + 1);
    return [Math.round((nx / len * 0.5 + 0.5) * 255), Math.round((ny / len * 0.5 + 0.5) * 255),
      Math.round((1 / len * 0.5 + 0.5) * 255), 255];
  });
}
function grad4() {
  return pixels(4, 4, (x, y) => {
    const p = y * 4 + x;
    return [16 * p, 255 - 8 * p, 40 + 30 * (p & 3), 255];
  });
}
const alphaImg = brick(16, 16);
for (let i = 3; i < alphaImg.length; i += 4) alphaImg[i] = 128 + (i >> 6) % 64;

const rgbOf = rgba => rgba.filter((_, i) => (i & 3) !== 3);
const hex = bytes => Buffer.from(bytes).toString('hex');
function psnr(a, b) {
  assert.equal(a.length, b.length);
  let sum = 0;
  for (let i = 0; i < a.length; i++) if ((i & 3) !== 3) sum += (a[i] - b[i]) ** 2;
  return sum === 0 ? Infinity : 10 * Math.log10(255 ** 2 / (sum / (a.length / 4 * 3)));
}

function readLevels(ktx) {
  const view = new DataView(ktx.buffer, ktx.byteOffset, ktx.byteLength);
  const read = offset => Number(view.getBigUint64(offset, true));
  return Array.from({ length: view.getUint32(40, true) }, (_, i) => {
    const at = 80 + 24 * i;
    return { byteOffset: read(at), byteLength: read(at + 8), uncompressedByteLength: read(at + 16) };
  });
}
function rawLevel(ktx, entry, decoder) {
  const { byteOffset, byteLength, uncompressedByteLength } = entry;
  return decoder.decode(ktx.subarray(byteOffset, byteOffset + byteLength), uncompressedByteLength);
}

const brick64 = brick(64, 64), solid32 = solid(32, 16, [12, 200, 77, 255]), atlas512 = atlas(512);
const brickKtx = encodeKtx2Uastc(brick64, 64, 64), solidKtx = encodeKtx2Uastc(solid32, 32, 16);
const atlasKtx = encodeKtx2Uastc(atlas512, 512, 512);

test('KTX2：文件头与描述', () => {
  assert.equal(hex(brickKtx.subarray(0, 12)), 'ab4b5458203230bb0d0a1a0a');
  const view = new DataView(brickKtx.buffer);
  assert.deepEqual(Array.from({ length: 13 }, (_, i) => view.getUint32(12 + i * 4, true)),
    [0, 1, 64, 64, 0, 0, 1, 7, 2, 248, 44, 0, 0]);
  assert.equal(view.getBigUint64(64, true), 0n);
  assert.equal(view.getBigUint64(72, true), 0n);
  assert.equal(hex(brickKtx.subarray(248, 292)), '2c0000000000000002002800a601020003030000100000000000000000007f000000000000000000ffffffff');
  const data = encodeKtx2Uastc(brick64, 64, 64, { kind: 'data' });
  assert.equal(hex(data.subarray(260, 263)), 'a60001');
});

test('KTX2：级索引与逐级解压', async () => {
  const levels = readLevels(brickKtx), decoder = new ZSTDDecoder();
  await decoder.init();
  assert.deepEqual(levels.map(l => l.uncompressedByteLength), [4096, 1024, 256, 64, 16, 16, 16]);
  let end = 292;
  for (const level of levels.reverse()) {
    assert.equal(level.byteOffset, end);
    assert.equal(rawLevel(brickKtx, level, decoder).length, level.uncompressedByteLength);
    end += level.byteLength;
  }
  assert.equal(end, brickKtx.length);
});

test('KTX2：基础级块数据占 RGBA 字节数的四分之一', () => {
  assert.equal(readLevels(brickKtx)[0].uncompressedByteLength * 4, 64 * 64 * 4);
});

describe('KTX2：独立转码', () => {
  let basis;
  before(async () => {
    const dir = fileURLToPath(new URL('../../node_modules/three/examples/jsm/libs/basis/', import.meta.url));
    const path = join(dir, 'basis_transcoder.js');
    const src = readFileSync(path, 'utf8');
    const factory = new Function('require', '__filename', '__dirname', src + '\nreturn BASIS;')(createRequire(join(dir, 'x.js')), path, dir);
    basis = await factory({ wasmBinary: readFileSync(join(dir, 'basis_transcoder.wasm')) });
    basis.initializeBasis();
  });

  function withFile(bytes, check) {
    const file = new basis.KTX2File(bytes);
    try {
      assert.ok(file.isValid());
      assert.ok(file.startTranscoding());
      check(file);
    } finally {
      file.close();
      file.delete();
    }
  }
  function transcode(file, level, format = 'cTFRGBA32') {
    const fmt = basis.transcoder_texture_format[format].value;
    const dst = new Uint8Array(file.getImageTranscodedSizeInBytes(level, 0, 0, fmt));
    assert.ok(file.transcodeImage(dst, level, 0, 0, fmt, 0, -1, -1));
    return dst;
  }

  test('KTX2：纯色逐位精确', () => {
    withFile(solidKtx, file => {
      assert.equal(file.getLevels(), 6);
      for (let i = 0; i < 6; i++) {
        const decoded = transcode(file, i);
        assert.deepEqual(decoded, solid(Math.max(1, 32 >> i), Math.max(1, 16 >> i), [12, 200, 77, 255]));
      }
    });
    withFile(brickKtx, file => {
      const decoded = transcode(file, 0);
      for (let y = 0; y < 16; y++) {
        const start = y * 64 * 4;
        assert.deepEqual(decoded.subarray(start, start + 64), brick64.subarray(start, start + 64));
      }
    });
  });

  test('KTX2：画质与颜色空间', t => {
    withFile(brickKtx, file => {
      assert.equal(file.getLevels(), 7);
      assert.equal(file.getHasAlpha(), false);
      assert.equal(file.isUASTC(), true);
      assert.equal(file.getDFDTransferFunc(), 2);
      const quality = psnr(brick64, transcode(file, 0));
      assert.ok(quality > 36);
      t.diagnostic(`砖纹 ${quality.toFixed(3)} dB`);
    });
    withFile(encodeKtx2Uastc(grad4(), 4, 4, { kind: 'data' }), file => assert.equal(file.getDFDTransferFunc(), 1));
  });

  test('KTX2：块位与 ETC1 纯色提示', async () => {
    const decoder = new ZSTDDecoder();
    await decoder.init();
    const gradient = encodeKtx2Uastc(grad4(), 4, 4, { kind: 'data' });
    assert.equal(hex(rawLevel(gradient, readLevels(gradient)[0], decoder)), '0b001030ff5f685406226923dbda0700');
    for (const [rgb, block, etc1] of [
      [[200, 40, 90], '171945ebbfe3e9010000000000000000', 'e04878daffff0000'],
      [[0, 0, 0], '170000e03f0000000000000000000000', '00000002ffffffff'],
      [[255, 255, 255], 'f7ffffff3ffcff030000000000000000', 'f8f8f80200000000'],
      [[128, 128, 128], '171010f07f7cef010000000000000000', '7878782600000000'],
      [[12, 200, 77], '9701b9e97f1259010000000000000000', '10c85026ffff0000'],
    ]) {
      const ktx = encodeKtx2Uastc(solid(4, 4, [...rgb, 255]), 4, 4, { kind: 'data' });
      assert.equal(readLevels(ktx).length, 3);
      assert.equal(hex(rawLevel(ktx, readLevels(ktx)[0], decoder)), block);
      withFile(ktx, file => assert.equal(hex(transcode(file, 0, 'cTFETC1_RGB')), etc1));
    }
  });

  test('KTX2：Zstandard 压缩比与图集画质', t => {
    const levels = readLevels(atlasKtx);
    const raw = levels.reduce((n, level) => n + level.uncompressedByteLength, 0);
    const compressed = levels.reduce((n, level) => n + level.byteLength, 0);
    assert.equal(raw, 349552);
    assert.equal(compressed, 13588);
    assert.ok(raw / compressed > 3);
    withFile(atlasKtx, file => {
      const quality = psnr(atlas512, transcode(file, 0));
      assert.ok(quality > 36);
      t.diagnostic(`图集 ${quality.toFixed(3)} dB，压缩比 ${raw}/${compressed}`);
    });
  });
});

test('KTX2：确定与哈希', () => {
  assert.equal(brickKtx.length, 3370);
  for (const [rgba, w, h, ktx, sha] of [
    [brick64, 64, 64, brickKtx, 'c85a789900c2db2ede7bc719542694ddae9ddf639ab9bc0905a146fdb0982324'],
    [solid32, 32, 16, solidKtx, 'cc6e9348e84558035da2ace61805669dc061448ce9cd77e599c99bea49f14136'],
    [atlas512, 512, 512, atlasKtx, '88c363e7152c21f135da839f60343e5f25d7afe88dbc6c9d53034a5b7ab8e6e4'],
  ]) {
    assert.deepEqual(encodeKtx2Uastc(rgba, w, h), ktx);
    assert.equal(createHash('sha256').update(ktx).digest('hex'), sha);
  }
});

test('KTX2：逐级缩小', () => {
  const image = normals(16), levels = buildMipChain(image, 16, 16, 'normal');
  assert.equal(levels.length, 5);
  assert.equal(levels[0].data, image);
  function normLengths(data) {
    return Array.from({ length: data.length / 4 }, (_, i) => Math.hypot(...[0, 1, 2].map(c => data[4 * i + c] / 255 * 2 - 1)));
  }
  for (const { data } of levels.slice(1)) assert.ok(normLengths(data).every(length => length >= 0.99 && length <= 1.01));
  assert.ok(normLengths(buildMipChain(image, 16, 16, 'data')[2].data).some(length => length < 0.97));
  for (const [a, b, kind, result] of [[0, 255, 'color', 188], [10, 20, 'color', 16], [100, 101, 'color', 100],
    [254, 255, 'color', 254], [0, 255, 'data', 128]]) {
    const rgba = pixels(2, 2, x => Array(3).fill(x ? b : a).concat(255));
    assert.equal(buildMipChain(rgba, 2, 2, kind)[1].data[0], result);
  }
  const cancel = Uint8Array.of(0, 0, 0, 0, 255, 255, 255, 255);
  assert.deepEqual(buildMipChain(cancel, 1, 2, 'normal')[1].data, Uint8Array.of(128, 128, 255, 128));
});

test('KTX2：报错', () => {
  const rgba = grad4();
  for (const [w, h] of [[6, 4], [4, 0], [16388, 4], [4.5, 4]]) {
    assert.throws(() => encodeKtx2Uastc(rgba, w, h), { name: 'RangeError', message: 'KTX2 宽高需要 4 到 16384 之间 4 的倍数' });
  }
  for (const [w, h] of [[0, 1], [1, 16385], [NaN, 4]]) {
    assert.throws(() => buildMipChain(rgba, w, h, 'data'), { name: 'RangeError', message: '宽高需要 1 到 16384 的整数' });
  }
  for (const encode of [encodeKtx2Uastc, (bytes, w, h, { kind }) => buildMipChain(bytes, w, h, kind)]) {
    assert.throws(() => encode([], 4, 4, {}), { name: 'TypeError', message: '需要 RGBA 字节数组（Uint8Array）' });
    assert.throws(() => encode(rgba.subarray(1), 4, 4, {}), { name: 'RangeError', message: 'RGBA 长度不符' });
    assert.throws(() => encode(rgba, 4, 4, { kind: 'albedo' }), { name: 'RangeError', message: '未知的贴图类别（只能是 color、normal、data）' });
  }
  rgba[rgba.length - 1] = 254;
  assert.throws(() => encodeKtx2Uastc(rgba, 4, 4), { name: 'RangeError', message: 'UASTC 只写不透明图（透明度要全是 255）' });
});

test('KTX2：1024 像素图集和法线图的完整编码有 11 级', () => {
  for (const [kind, make] of [['color', atlas], ['normal', normals]]) {
    assert.equal(readLevels(encodeKtx2Uastc(make(1024), 1024, 1024, { kind })).length, 11);
  }
});

const crcTable = Uint32Array.from({ length: 256 }, (_, i) => {
  for (let bit = 0; bit < 8; bit++) i = (i >>> 1) ^ ((i & 1) ? 0xedb88320 : 0);
  return i >>> 0;
});
function pngChunk(tag, bytes) {
  const chunk = Buffer.alloc(bytes.length + 12);
  chunk.writeUInt32BE(bytes.length);
  chunk.write(tag, 4, 'ascii');
  chunk.set(bytes, 8);
  let crc = 0xffffffff;
  for (const v of chunk.subarray(4, -4)) crc = (crc >>> 8) ^ crcTable[(crc ^ v) & 255];
  chunk.writeUInt32BE((crc ^ 0xffffffff) >>> 0, chunk.length - 4);
  return chunk;
}
const pngSignature = Buffer.from('89504e470d0a1a0a', 'hex');
function pngFromRows(w, h, type, rows) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(w);
  header.writeUInt32BE(h, 4);
  header[8] = 8;
  header[9] = type;
  return Buffer.concat([pngSignature, pngChunk('IHDR', header), pngChunk('IDAT', zlib.deflateSync(rows)), pngChunk('IEND', [])]);
}
function pngRgba(rgba, w, h) {
  const stride = 4 * w, rows = Buffer.alloc((stride + 1) * h);
  for (let y = 0; y < h; y++) rows.set(rgba.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1);
  return pngFromRows(w, h, 6, rows);
}
const ceil4 = n => Math.ceil(n / 4) * 4;
function makeGlb(gltf, bin) {
  const json = Buffer.from(JSON.stringify(gltf)), jsonEnd = 20 + ceil4(json.length);
  const bytes = Buffer.alloc(jsonEnd + (bin ? 8 + ceil4(bin.length) : 0));
  [0x46546c67, 2, bytes.length, jsonEnd - 20, 0x4e4f534a].forEach((word, i) => bytes.writeUInt32LE(word, i * 4));
  bytes.set(json, 20);
  bytes.fill(0x20, 20 + json.length, jsonEnd);
  if (bin) {
    bytes.writeUInt32LE(ceil4(bin.length), jsonEnd);
    bytes.writeUInt32LE(0x004e4942, jsonEnd + 4);
    bytes.set(bin, jsonEnd + 8);
  }
  return bytes;
}
function glbOf(pngs, edit = () => {}) {
  const positions = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]), uv = new Float32Array([0, 0, 1, 0, 0, 1]);
  const segments = [new Uint8Array(positions.buffer), new Uint8Array(uv.buffer), ...pngs];
  let byteLength = 0;
  const bufferViews = segments.map(bytes => {
    const byteOffset = byteLength;
    byteLength += ceil4(bytes.length);
    return { buffer: 0, byteOffset, byteLength: bytes.length };
  });
  const bin = Buffer.alloc(byteLength);
  segments.forEach((bytes, i) => bin.set(bytes, bufferViews[i].byteOffset));
  const gltf = {
    asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [0] }], nodes: [{ name: 'n', mesh: 0 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0, TEXCOORD_0: 1 }, material: 0 }] }],
    buffers: [{ byteLength }], bufferViews,
    accessors: [
      { bufferView: 0, componentType: 5126, count: 3, type: 'VEC3', min: [0, 0, 0], max: [1, 1, 0] },
      { bufferView: 1, componentType: 5126, count: 3, type: 'VEC2' },
    ],
    images: pngs.map((_, i) => ({ bufferView: i + 2, mimeType: 'image/png' })), samplers: [{}],
    textures: pngs.map((_, i) => ({ sampler: 0, source: i })),
    materials: [{ pbrMetallicRoughness: { baseColorTexture: { index: 0 }, metallicRoughnessTexture: { index: 2 } },
      normalTexture: { index: 1 }, occlusionTexture: { index: 2 } }],
  };
  edit(gltf);
  return makeGlb(gltf, bin);
}
function inspectGlb(glb) {
  const buf = Buffer.from(glb), jsonLength = buf.readUInt32LE(12);
  assert.equal(buf.readUInt32LE(8), buf.length);
  assert.equal(buf.readUInt32LE(16), 0x4e4f534a);
  assert.equal(jsonLength % 4, 0);
  const end = 20 + jsonLength, json = JSON.parse(buf.toString('utf8', 20, end));
  const encoded = Buffer.from(JSON.stringify(json));
  assert.ok(buf.subarray(20 + encoded.length, end).every(v => v === 0x20));
  const bin = buf.subarray(end + 8);
  assert.equal(buf.readUInt32LE(end), bin.length);
  assert.equal(buf.readUInt32LE(end + 4), 0x004e4942);
  assert.equal(bin.length % 4, 0);
  const parts = json.bufferViews.map(({ byteOffset = 0, byteLength }) => bin.subarray(byteOffset, byteOffset + byteLength));
  return { json, bin, parts };
}
const pngs = [encodePngRgb(rgbOf(brick64), 64, 64), pngRgba(normals(16), 16, 16),
  encodePngRgb(rgbOf(brick(16, 16)), 16, 16), pngRgba(alphaImg, 16, 16)];
const ext = 'KHR_texture_basisu', unused = '没被材质的标准贴图槽位引用';

test('GLB：改写', () => {
  const input = glbOf(pngs), original = Buffer.from(input);
  const r = rewriteGlbWithKtx2(input);
  assert.deepEqual(input, original);
  assert.deepEqual(r.images, [
    { image: 0, action: 'ktx2', kind: 'color', width: 64, height: 64, bytes: 3370 },
    { image: 1, action: 'ktx2', kind: 'normal', width: 16, height: 16, bytes: 455 },
    { image: 2, action: 'ktx2', kind: 'data', width: 16, height: 16, bytes: 385 },
    { image: 3, action: 'kept', reason: unused },
  ]);
  const { json, bin, parts } = inspectGlb(r.glb);
  assert.deepEqual(json.extensionsUsed, [ext]);
  assert.deepEqual(json.extensionsRequired, [ext]);
  for (let i = 0; i < 3; i++) {
    assert.ok(!Object.hasOwn(json.textures[i], 'source'));
    assert.deepEqual(json.textures[i].extensions, { [ext]: { source: i } });
    assert.deepEqual(json.images[i], { bufferView: i + 2, mimeType: 'image/ktx2' });
  }
  assert.equal(json.textures[3].source, 3);
  assert.equal(json.images[3].mimeType, 'image/png');
  let offset = 0;
  for (const v of json.bufferViews) {
    assert.equal(v.byteOffset, offset);
    assert.equal(offset % 4, 0);
    offset += ceil4(v.byteLength);
    assert.ok(bin.subarray(v.byteOffset + v.byteLength, offset).every(b => b === 0));
  }
  assert.equal(json.buffers[0].byteLength, offset);
  assert.equal(bin.length, offset);
  assert.deepEqual(parts.slice(0, 2), inspectGlb(input).parts.slice(0, 2));
  assert.deepEqual(parts[2], Buffer.from(brickKtx));
  assert.deepEqual(parts[5], pngs[3]);
  assert.doesNotThrow(() => validateGLBBuffer(Buffer.from(r.glb), { allowExtensions: [ext] }));
  assert.throws(() => validateGLBBuffer(Buffer.from(r.glb)), /KHR_texture_basisu/);
  assert.deepEqual(rewriteGlbWithKtx2(input).glb, r.glb);
  const again = rewriteGlbWithKtx2(r.glb);
  assert.deepEqual(again.images, [0, 1, 2, 3].map(image => ({ image, action: 'kept', reason: unused })));
  assert.deepEqual(again.glb, r.glb);
  assert.notEqual(again.glb.buffer, r.glb.buffer);
});

test('GLB：透明度回退', () => {
  const g = glbOf([pngs[3], pngs[1], pngs[2]]), result = rewriteGlbWithKtx2(g);
  assert.deepEqual(result.images[0], { image: 0, action: 'kept', kind: 'color', width: 16, height: 16, reason: '透明度不全是 255' });
  assert.deepEqual(result.images.map(row => row.action), ['kept', 'ktx2', 'ktx2']);
  const { json, parts } = inspectGlb(result.glb);
  assert.deepEqual(parts[2], pngs[3]);
  assert.equal(json.images[0].mimeType, 'image/png');
  assert.equal(json.textures[0].source, 0);
  assert.throws(() => rewriteGlbWithKtx2(g, { strictAlpha: 'error' }), { name: 'RangeError', message: '第 0 张图的透明度不全是 255，UASTC 只写不透明图' });
  assert.throws(() => rewriteGlbWithKtx2(g, { strictAlpha: 'drop' }), { name: 'RangeError', message: 'strictAlpha 只能是 fallback-png 或 error' });
  const flat = glbOf([pngRgba(solid(4, 4, [10, 20, 30, 128]), 4, 4)]);
  assert.equal(rewriteGlbWithKtx2(flat).images[0].reason, '透明度不全是 255');
});

test('GLB：其他留图原因', () => {
  const rewrite = edit => rewriteGlbWithKtx2(glbOf(pngs, edit)).images;
  assert.deepEqual(rewrite(g => { g.materials[0].emissiveTexture = { index: 1 }; })[1],
    { image: 1, action: 'kept', reason: '同一张图兼作法线贴图、颜色贴图' });
  assert.equal(rewrite(g => { g.images[0].mimeType = 'image/jpeg'; })[0].reason, '不是 PNG（image/jpeg）');
  assert.equal(rewrite(g => { delete g.images[0].mimeType; })[0].reason, '不是 PNG（未写类型）');
  assert.equal(rewrite(g => { g.images[0] = { uri: 'texture.png' }; })[0].reason, '不是内嵌在 BIN 里的图');
  assert.equal(rewrite(g => { g.images[3].bufferView = 2; })[0].reason, '和别的图共用同一段数据');
  const odd = glbOf([pngRgba(brick(10, 12), 10, 12)]);
  assert.deepEqual(rewriteGlbWithKtx2(odd).images[0], { image: 0, action: 'kept', kind: 'color', width: 10, height: 12, reason: '宽高不是 4 的倍数' });
  const empty = makeGlb({ asset: { version: '2.0' } });
  const result = rewriteGlbWithKtx2(empty);
  assert.deepEqual(result.glb, new Uint8Array(empty));
  assert.notEqual(result.glb.buffer, empty.buffer);
  assert.deepEqual(result.images, []);
});

test('GLB：保留已有扩展、采样和顶点数据布局字段', () => {
  const g = glbOf(pngs, json => {
    json.extensionsUsed = ['KHR_texture_transform', ext];
    json.extensionsRequired = ['KHR_texture_transform'];
    json.textures[0].extensions = { EXT_example: {} };
    json.materials[0].pbrMetallicRoughness.baseColorTexture = { index: 0, texCoord: 0,
      extensions: { KHR_texture_transform: { offset: [0.25, 0.5] } } };
    json.bufferViews[0].byteStride = 12;
    json.bufferViews[0].target = 34962;
    json.textures.push({ source: 0 });
  });
  const input = inspectGlb(g).json, { json } = inspectGlb(rewriteGlbWithKtx2(g).glb);
  assert.deepEqual(json.extensionsUsed, ['KHR_texture_transform', ext]);
  assert.deepEqual(json.extensionsRequired, ['KHR_texture_transform', ext]);
  assert.deepEqual(json.materials, input.materials);
  assert.deepEqual(json.samplers, input.samplers);
  assert.deepEqual(json.textures[0], { sampler: 0, extensions: { EXT_example: {}, [ext]: { source: 0 } } });
  assert.deepEqual(json.textures[4], { extensions: { [ext]: { source: 0 } } });
  assert.deepEqual(json.bufferViews[0], input.bufferViews[0]);
});

test('GLB：分块与内嵌边界', () => {
  assert.throws(() => rewriteGlbWithKtx2([]), { name: 'TypeError', message: '需要 GLB 字节数组（Uint8Array）' });
  const fails = (input, message) => assert.throws(() => rewriteGlbWithKtx2(input), { name: 'RangeError', message });
  fails(new Uint8Array(20), '不是 GLB（魔数或版本不对）');
  for (const [at, value, message] of [[4, 3, '不是 GLB（魔数或版本不对）'], [8, 0, 'GLB 头记录的长度与字节数不符'],
    [16, 0, 'GLB 第一个分块不是 JSON'], [12, 0xffffffff, 'GLB 分块越界']]) {
    const g = glbOf(pngs);
    g.writeUInt32LE(value, at);
    fails(g, message);
  }
  const g = glbOf(pngs);
  g[20] = 0;
  fails(g, 'GLB 里的 JSON 解析失败');
  const embedded = '只支持全部数据内嵌在 BIN 块里的 GLB';
  fails(makeGlb({ images: [{}] }), embedded);
  fails(glbOf(pngs, json => { json.bufferViews[1].buffer = 1; }), embedded);
  fails(glbOf(pngs, json => { json.bufferViews[2].byteLength += 100000; }), 'GLB 的 bufferView 越界');
});

test('GLB：灰度和灰度透明 PNG 的五种行滤波', () => {
  // 各行分别经无、左、上、平均、邻值预测编码，灰度值会跨过字节边界。
  const samples = [
    [7, 60, 249, 88], [225, 96, 3, 246], [64, 21, 160, 95], [240, 22, 211, 140],
    [63, 202, 134, 12], [70, 90, 130, 100], [10, 251, 98, 113], [71, 16, 127, 164],
  ];
  const filtered = [
    [0, 7, 60, 249, 88], [1, 225, 127, 163, 243], [2, 95, 181, 157, 105], [3, 208, 148, 120, 243],
    [4, 79, 180, 179, 134], [0, 70, 90, 130, 100], [0, 10, 251, 98, 113], [0, 71, 16, 127, 164],
  ];
  const gray = pixels(4, 8, (x, y) => [samples[y][x], samples[y][x], samples[y][x], 255]);
  const expected = Buffer.from(encodeKtx2Uastc(gray, 4, 8));
  const rows = Uint8Array.from(filtered.flat());
  const png = pngFromRows(4, 8, 0, rows);
  const split = zlib.deflateSync(rows);
  const multiple = Buffer.concat([png.subarray(0, 33), pngChunk('IDAT', split.subarray(0, 2)),
    pngChunk('IDAT', split.subarray(2)), pngChunk('IEND', [])]);
  assert.deepEqual(inspectGlb(rewriteGlbWithKtx2(glbOf([multiple])).glb).parts[2], expected);
  const grayAlpha = samples.flatMap(row => [0, ...row.flatMap(v => [v, 255])]);
  assert.deepEqual(inspectGlb(rewriteGlbWithKtx2(glbOf([pngFromRows(4, 8, 4, Uint8Array.from(grayAlpha))])).glb).parts[2], expected);
});

test('GLB：PNG 分块、像素长度与不支持的格式', () => {
  const fails = (png, message) => assert.throws(() => rewriteGlbWithKtx2(glbOf([png])), { name: 'RangeError', message });
  fails(new Uint8Array(7), '图片数据不是 PNG');
  fails(pngs[0].subarray(0, 19), 'PNG 分块越界');
  fails(Buffer.concat([pngSignature, pngChunk('IEND', [])]), 'PNG 缺 IHDR');
  fails(pngFromRows(4, 4, 6, Uint8Array.of(0)), 'PNG 数据长度不够');
  const badFilter = new Uint8Array(17 * 4);
  badFilter[17] = 5;
  fails(pngFromRows(4, 4, 6, badFilter), 'PNG 行滤波类型不对');
  const palette = glbOf([pngFromRows(4, 4, 3, Uint8Array.of(0))]);
  const result = rewriteGlbWithKtx2(palette);
  assert.deepEqual(result.images, [{ image: 0, action: 'kept', kind: 'color', reason: 'PNG 格式不支持（位深 8、颜色类型 3、隔行 0）' }]);
  assert.deepEqual(result.glb, new Uint8Array(palette));
});

test('GLB：12×12（4 的倍数但不是 2 的幂）照常转，缩小链是 12、6、3、1', () => {
  const rgba = brick(12, 12);
  const [image] = rewriteGlbWithKtx2(glbOf([pngRgba(rgba, 12, 12)])).images;
  assert.deepEqual({ ...image, bytes: 0 }, { image: 0, action: 'ktx2', kind: 'color', width: 12, height: 12, bytes: 0 });
  const ktx = encodeKtx2Uastc(rgba, 12, 12);
  assert.equal(image.bytes, ktx.length);
  // 每级按 4×4 块向上取整：3×3、2×2、1×1、1×1 块，每块 16 字节。
  assert.deepEqual(readLevels(ktx).map(l => l.uncompressedByteLength), [144, 64, 16, 16]);
});

test('GLB：带 tRNS 的真彩和灰度 PNG 按透明图留原样', () => {
  // tRNS 紧跟在 IHDR 后面（签名 8 字节加 IHDR 分块 25 字节）。
  const withTrns = (png, bytes) => Buffer.concat([png.subarray(0, 33), pngChunk('tRNS', bytes), png.subarray(33)]);
  const rgb = withTrns(pngFromRows(4, 4, 2, new Uint8Array(13 * 4)), [0, 0, 0, 0, 0, 0]);
  const gray = withTrns(pngFromRows(4, 4, 0, new Uint8Array(5 * 4)), [0, 0]);
  for (const png of [rgb, gray]) {
    const input = glbOf([png]), result = rewriteGlbWithKtx2(input);
    assert.deepEqual(result.images[0], { image: 0, action: 'kept', kind: 'color', width: 4, height: 4, reason: '透明度不全是 255' });
    assert.deepEqual(result.glb, new Uint8Array(input));
    assert.throws(() => rewriteGlbWithKtx2(input, { strictAlpha: 'error' }),
      { name: 'RangeError', message: '第 0 张图的透明度不全是 255，UASTC 只写不透明图' });
  }
});

test('GLB：bufferView 带扩展、多个 buffer、第 0 个 buffer 带 uri 时整份不改写', () => {
  const meshopt = glbOf([pngs[0], Uint8Array.of(0xa0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11)], json => {
    // 压缩段只由扩展引用，不在任何普通视图里。
    const packed = json.bufferViews.pop();
    json.images.pop();
    json.textures.pop();
    json.bufferViews[1].extensions = { EXT_meshopt_compression: { buffer: 0, byteOffset: packed.byteOffset,
      byteLength: packed.byteLength, byteStride: 8, count: 3, mode: 'ATTRIBUTES' } };
    json.extensionsUsed = ['EXT_meshopt_compression'];
  });
  const cases = [
    [meshopt, 'bufferView 带扩展（如网格压缩），整份文件不改写'],
    [glbOf([pngs[0]], json => { json.buffers.push({ byteLength: 4, uri: 'extra.bin' }); }), 'GLB 有不止一个 buffer，整份文件不改写'],
    [glbOf([pngs[0]], json => { json.buffers[0].uri = ''; }), '第 0 个 buffer 带 uri，整份文件不改写'],
  ];
  for (const [input, reason] of cases) {
    const result = rewriteGlbWithKtx2(input);
    assert.deepEqual(result.glb, new Uint8Array(input));
    assert.deepEqual(result.images, [{ image: 0, action: 'kept', reason }]);
  }
});

test('GLB：buffer 带扩展、BIN 里有不被任何视图覆盖的数据时整份不改写', () => {
  // 第二段字节不在任何视图里，只可能被扩展按偏移直接引用。
  const orphan = edit => glbOf([pngs[0], Uint8Array.of(0xae, 0xc3, 0x44, 0x1d, 0x93, 0x0b, 0xb8, 0x65)], json => {
    const view = json.bufferViews.pop();
    json.images.pop();
    json.textures.pop();
    edit(json, view);
  });
  const zeros = glbOf([pngs[0], new Uint8Array(8)], json => {
    json.bufferViews.pop();
    json.images.pop();
    json.textures.pop();
  });
  const cases = [
    [orphan((json, view) => {
      json.buffers[0].extensions = { VENDOR_private: { byteOffset: view.byteOffset, byteLength: view.byteLength } };
    }), 'buffer 带扩展，整份文件不改写'],
    [glbOf([pngs[0]], json => { json.buffers[0].extensions = { VENDOR_private: {} }; }), 'buffer 带扩展，整份文件不改写'],
    [orphan(() => {}), 'BIN 里有不被任何 bufferView 覆盖的数据，整份文件不改写'],
    [zeros, 'BIN 里有不被任何 bufferView 覆盖的数据，整份文件不改写'],
  ];
  for (const [input, reason] of cases) {
    const result = rewriteGlbWithKtx2(input);
    assert.deepEqual(result.glb, new Uint8Array(input));
    assert.deepEqual(result.images, [{ image: 0, action: 'kept', reason }]);
  }
});

test('GLB：BIN 后面的其他分块原样保留', () => {
  const base = glbOf([pngs[0]]);
  const extra = Buffer.alloc(12);
  extra.writeUInt32LE(4, 0);
  extra.writeUInt32LE(0x54584521, 4);
  extra.set([1, 2, 3, 4], 8);
  const input = Buffer.concat([base, extra]);
  input.writeUInt32LE(input.length, 8);
  const result = rewriteGlbWithKtx2(input), out = Buffer.from(result.glb);
  assert.equal(result.images[0].action, 'ktx2');
  assert.equal(out.readUInt32LE(8), out.length);
  const binAt = 20 + out.readUInt32LE(12), binEnd = binAt + 8 + out.readUInt32LE(binAt);
  assert.equal(out.readUInt32LE(binAt + 4), 0x004e4942);
  assert.equal(binEnd + extra.length, out.length);
  assert.deepEqual(out.subarray(binEnd), extra);
  const json = JSON.parse(out.toString('utf8', 20, binAt));
  assert.equal(json.images[0].mimeType, 'image/ktx2');
  const { byteOffset, byteLength } = json.bufferViews[2];
  assert.deepEqual(out.subarray(binAt + 8 + byteOffset, binAt + 8 + byteOffset + byteLength), Buffer.from(brickKtx));
});

test('GLB：已有 KHR_texture_basisu 的贴图与它的回退图不动', () => {
  const input = glbOf([pngs[0], brickKtx], json => {
    json.images[1].mimeType = 'image/ktx2';
    json.textures[0].extensions = { [ext]: { source: 1 } };
    json.textures.push({ source: 0 });
    json.materials[0].emissiveTexture = { index: 2 };
    json.extensionsUsed = [ext];
  });
  const result = rewriteGlbWithKtx2(input);
  assert.deepEqual(result.images[0], { image: 0, action: 'kept', reason: '已被带 KHR_texture_basisu 的贴图当回退图' });
  assert.equal(result.images[1].action, 'kept');
  assert.deepEqual(result.glb, new Uint8Array(input));
  const { json, parts } = inspectGlb(result.glb);
  assert.deepEqual(json.textures[0], { sampler: 0, source: 0, extensions: { [ext]: { source: 1 } } });
  assert.deepEqual(json.textures[2], { source: 0 });
  assert.equal(json.images[0].mimeType, 'image/png');
  assert.deepEqual(parts[3], Buffer.from(brickKtx));
});
