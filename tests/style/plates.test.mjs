// 底板准入：node --test tests/style/plates.test.mjs
// 用合成的小 PNG 当夹具（仓库外的临时目录），验证 PNG 读写、四边 alpha 分析（硬边、直线淡出、有机外形）、
// 登记表校验、纹素密度与出血公式；最后对仓库真实的 13 张底板跑一遍准入检查。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { encodePng, decodePng, readPngInfo, PngError } from '../../core/foundation/png.mjs';
import { analyzeEdges } from '../../tools/plates/edges.mjs';
import { validateEntry, checkPlates, density, policyOf } from '../../tools/plates/lib.mjs';
import { bleed } from '../../tools/plates/bleed.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const W = 240, H = 240;
// alpha(x, y) → 0..255，颜色固定
function img(alpha) {
  const data = new Uint8Array(W * H * 4);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { const o = (y * W + x) * 4; data[o] = 200; data[o + 1] = 160; data[o + 2] = 220; data[o + 3] = alpha(x, y); }
  return { width: W, height: H, data };
}
const clamp255 = v => Math.max(0, Math.min(255, Math.round(v)));
// 有机外形：轮廓带起伏的椭圆（像一团云），软边，四边都淡到 0
const blob = (cx, a, x, y) => {
  const dx = (x - cx) / a, dy = (y - H / 2) / (H * 0.38), th = Math.atan2(dy, dx);
  return clamp255((1 - Math.hypot(dx, dy) / (1 + 0.12 * Math.sin(5 * th) + 0.07 * Math.sin(11 * th + 1))) / 0.25 * 255);
};
const organic = img((x, y) => blob(W / 2, W * 0.35, x, y));
// 一团比图还宽的云，左端被画幅截断后做了直线淡出（所有行都在 x = 30 附近淡出）——审计 CRAFT-03 的那种边
const straightLeft = img((x, y) => Math.round(blob(W * 0.3, W * 0.45, x, y) * Math.max(0, Math.min(1, (x - 20) / 20))));
// 右边贴着图边仍不透明
const hardRight = img((x, y) => (x > W * 0.3 ? 255 : 0));

test('PNG：编码后再解码逐字节一致；文件头信息；坏文件报 PngError', () => {
  const buf = encodePng(straightLeft);
  const back = decodePng(buf);
  assert.equal(back.width, W); assert.equal(back.height, H);
  assert.deepEqual(Buffer.from(back.data), Buffer.from(straightLeft.data));
  const info = readPngInfo(buf);
  assert.equal(info.colorType, 6); assert.equal(info.bitDepth, 8); assert.equal(info.interlace, 0);
  assert.throws(() => readPngInfo(Buffer.from('not a png')), PngError);
  assert.throws(() => decodePng(buf.subarray(0, 40)), PngError);
  const gray = encodePng({ width: 4, height: 2, channels: 1, data: Uint8Array.from([0, 64, 128, 255, 1, 2, 3, 4]) });
  assert.deepEqual([...decodePng(gray).data.subarray(0, 8)], [0, 0, 0, 255, 64, 64, 64, 255]);
});

test('四边分析：直线淡出、硬边、有机外形各自认得出', () => {
  const a = analyzeEdges(straightLeft).sides;
  assert.equal(a.left.straight, true, '左端直线淡出');
  assert.equal(a.left.hard, false);
  assert.ok(a.left.median >= 25 && a.left.median <= 35);
  for (const s of ['right', 'top', 'bottom']) assert.equal(a[s].straight || a[s].hard, false, `截断的只有左端，${s} 是有机外形`);
  const o = analyzeEdges(organic);
  assert.equal(o.opaque, false);
  for (const s of ['left', 'right', 'top', 'bottom']) { assert.equal(o.sides[s].hard, false, s); assert.equal(o.sides[s].straight, false, `${s} 是有机外形`); }
  const h = analyzeEdges(hardRight).sides;
  assert.equal(h.right.hard, true);
  assert.equal(analyzeEdges(img(() => 255)).opaque, true);
});

test('登记字段：必填、取值、waived 要写理由；大写名字只提示', () => {
  const ok = { name: 'cloud_a', file: 'cloud_a.png', size: [W, H], transparent: true, colorSpace: 'srgb', edgePolicy: 'natural' };
  assert.deepEqual(validateEntry(ok), { errors: [], warnings: [] });
  assert.match(validateEntry({ ...ok, edgePolicy: undefined }).errors.join(), /edgePolicy 必填/);
  assert.match(validateEntry({ ...ok, edgePolicy: { left: 'offscreen', right: 'natural', top: 'natural' } }).errors.join(), /edgePolicy\.bottom/);
  assert.match(validateEntry({ ...ok, edgePolicy: 'waived' }).errors.join(), /edgeNote/);
  assert.match(validateEntry({ ...ok, colorSpace: 'linear' }).errors.join(), /colorSpace/);
  assert.match(validateEntry({ ...ok, name: '云 a' }).errors.join(), /ASCII/);
  assert.equal(validateEntry({ ...ok, name: 'shotB_sky' }).errors.length, 0);
  assert.equal(validateEntry({ ...ok, name: 'shotB_sky' }).warnings.length, 1);
  assert.equal(policyOf({ edgePolicy: { left: 'covered' } }, 'left'), 'covered');
});

test('来源链与原图尺寸：AI 底板必须写「来源」八个字段（可写「待补」）；sourceSize × upscale 要对得上 size', () => {
  const ok = { name: 'sky_x', file: 'sky_x.png', size: [3548, 1774], transparent: false, colorSpace: 'srgb', edgePolicy: 'offscreen' };
  const src = { 工具: '待补', 模型: '待补', 日期: '待补', 提示词: '待补', 参考图: 'assets/ref/sky_test.png', 原图sha256: '待补', 操作: '待补', 人工修改: ['×2 放大'] };
  assert.match(validateEntry({ ...ok, aigc: true }).errors.join(), /要写「来源」/);
  assert.deepEqual(validateEntry({ ...ok, aigc: true, 来源: src, sourceSize: [1774, 887], upscale: { factor: 2, method: '待补' } }).errors, []);
  const { 模型: _drop, ...noModel } = src;
  assert.match(validateEntry({ ...ok, aigc: true, 来源: noModel }).errors.join(), /缺字段「模型」/);
  assert.match(validateEntry({ ...ok, aigc: true, 来源: { ...src, 原图sha256: 'abc' } }).errors.join(), /64 位/);
  assert.match(validateEntry({ ...ok, sourceSize: [1000, 500], upscale: { factor: 2, method: 'x' } }).errors.join(), /不等于 sourceSize/);
  assert.match(validateEntry({ ...ok, sourceSize: [1774, 887], upscale: null }).errors.join(), /写了没放大/);
  assert.match(validateEntry({ ...ok, upscale: { factor: 2, method: 'x' } }).errors.join(), /要写 sourceSize/);
  assert.equal(validateEntry({ ...ok, aigc: true, 来源: src }).warnings.length, 1, '没写 sourceSize 只提示');
  // 细节密度按原图算，只报告不判定
  const e = { ...ok, sourceSize: [1774, 887], upscale: { factor: 2, method: '待补' }, usage: [{ where: 's1', screenWidth: 2688, designHeight: 1080 }] };
  const d = density(e, { 'web-1080p24': { width: 1920, height: 1080 } })[0];
  assert.equal(d.level, 'ok'); assert.ok(Math.abs(d.detailPerPx - 0.66) < 0.01);
});

test('准入：直线淡出的边写 natural 不行；写 organic-mask 可以；尺寸不符报错', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-plates-'));
  try {
    fs.writeFileSync(path.join(d, 'cloud_a.png'), encodePng(straightLeft));
    fs.writeFileSync(path.join(d, 'blob.png'), encodePng(organic));
    const reg = plates => { const f = path.join(d, 'plates.json'); fs.writeFileSync(f, JSON.stringify({ plates })); return f; };
    const base = { file: 'cloud_a.png', size: [W, H], transparent: true, colorSpace: 'srgb' };
    let r = checkPlates(reg([{ name: 'cloud_a', ...base, edgePolicy: 'natural' }]));
    assert.match(r.errors.join(), /左边直线淡出/);
    r = checkPlates(reg([{ name: 'cloud_a', ...base, edgePolicy: { left: 'organic-mask', right: 'natural', top: 'natural', bottom: 'natural' } }, { name: 'blob', file: 'blob.png', size: [W, H], transparent: true, colorSpace: 'srgb', edgePolicy: 'natural' }]));
    assert.deepEqual(r.errors, []);
    r = checkPlates(reg([{ name: 'cloud_a', ...base, size: [W + 2, H], edgePolicy: 'offscreen' }]));
    assert.match(r.errors.join(), /实际 240×240/);
    r = checkPlates(reg([{ name: 'gone', ...base, file: 'gone.png', edgePolicy: 'offscreen' }]));
    assert.match(r.errors.join(), /不存在/);
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

test('纹素密度：按档位算，低于 1.0 提示、低于 0.6 失败；写了 profiles 只算那些档位', () => {
  const e = { size: [3548, 1774], usage: [{ where: 's1', screenWidth: 2688, designHeight: 1080 }] };
  const P = { 'web-1080p24': { width: 1920, height: 1080 }, 'uhd-2160p24': { width: 3840, height: 2160 }, x: { width: 7680, height: 4320 } };
  const d = Object.fromEntries(density(e, P).map(v => [v.profile, v]));
  assert.equal(d['web-1080p24'].level, 'ok'); assert.ok(Math.abs(d['web-1080p24'].texelPerPx - 1.32) < 0.01);
  assert.equal(d['uhd-2160p24'].level, 'warn');
  assert.equal(d.x.level, 'fail');
  assert.equal(density({ ...e, usage: [{ ...e.usage[0], profiles: ['web-1080p24'] }] }, P).length, 1);
});

test('出血公式：复算 craft/two-five-d.md §2.1 的镜头 A 拉镜算例（river 层约 40.7 px）', () => {
  const f = 3700, fov = 2 * Math.atan(520 / f) * 180 / Math.PI;
  const r = bleed({ D: 1450, fov, tx: 4, tz: -46, W: 1920, H: 1040 });
  assert.ok(Math.abs(r.leftRight.o - 40.7) < 0.3, `左右 o = ${r.leftRight.o}`);
  const push = bleed({ D: 1450, fov, tx: 4, tz: 46.016, W: 1920, H: 1040 });
  assert.ok(push.leftRight.o < 0, '推镜时扩张抵扣大于平移，不需要出血');
  assert.equal(push.leftRight.total, 16, '只剩安全余量 16 px');
});

test('仓库的 13 张底板全部通过准入（逐像素）；命令行退出码合约', () => {
  const r = checkPlates(path.join(ROOT, 'assets/plates/plates.json'));
  assert.deepEqual(r.errors, []);
  assert.equal(r.plates.length, 13);
  const reg = JSON.parse(fs.readFileSync(path.join(ROOT, 'assets/plates/plates.json'), 'utf8'));
  for (const p of reg.plates) {
    assert.ok(p['来源'], `${p.name} 有逐张来源（D11）`);
    assert.ok(Array.isArray(p.sourceSize) && 'upscale' in p, `${p.name} 写了原图尺寸与放大方法（QA-A-004）`);
  }
  const straight = r.plates.filter(p => p.edges && Object.values(p.edges).some(s => s.straight && !s.hard)).map(p => p.name);
  for (const n of ['clouds_front_a', 'clouds_front_b', 'clouds_back']) assert.ok(straight.includes(n), `${n} 应当被标出直线淡出`);
  const cli = a => spawnSync(process.execPath, [path.join(ROOT, 'tools/plates/check.mjs'), ...a], { encoding: 'utf8' });
  assert.equal(cli(['--help']).status, 0);
  assert.equal(cli(['--bogus']).status, 2);
  const j = cli(['--quick', '--json']);
  assert.equal(j.status, 0);
  assert.equal(JSON.parse(j.stdout).ok, true);
});

// 纯 JS IEEE CRC32（不依赖 Node 22.2+ 的 zlib.crc32，保证 Node 22.0/22.1 也能构造测试 PNG 夹具）
function fixtureCrc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  return (c ^ 0xffffffff) >>> 0;
}

// 合成任意色彩类型/位深且可带 tRNS 块的测试 PNG（滤波 0）
function makeRawPng({ width, height, bitDepth, colorType, rawPixels, trns = null }) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const makeChunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const td = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(fixtureCrc32(td), 0);
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = bitDepth;
  ihdr[9] = colorType;
  const ch = { 0: 1, 2: 3, 4: 2, 6: 4 }[colorType];
  const stride = width * ch * (bitDepth / 8);
  const scan = Buffer.alloc(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    Buffer.from(rawPixels.buffer, rawPixels.byteOffset + y * stride, stride).copy(scan, y * (stride + 1) + 1);
  }
  const parts = [sig, makeChunk('IHDR', ihdr)];
  if (trns) parts.push(makeChunk('tRNS', trns));
  parts.push(makeChunk('IDAT', zlib.deflateSync(scan)), makeChunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(parts);
}

test('PNG：灰度与真彩 PNG 的 tRNS 透明块按位深解码 alpha，且与 checkPlates 一致', () => {
  // 8 位灰度（ct=0）+ tRNS：透明色 200
  const g8Trns = Buffer.alloc(2);
  g8Trns.writeUInt16BE(200, 0);
  const g8 = makeRawPng({ width: 2, height: 1, bitDepth: 8, colorType: 0, rawPixels: Uint8Array.from([200, 50]), trns: g8Trns });
  assert.deepEqual([...decodePng(g8).data], [200, 200, 200, 0, 50, 50, 50, 255]);

  // 8 位真彩（ct=2）+ tRNS：透明色 (10, 20, 30)
  const rgb8Trns = Buffer.alloc(6);
  rgb8Trns.writeUInt16BE(10, 0); rgb8Trns.writeUInt16BE(20, 2); rgb8Trns.writeUInt16BE(30, 4);
  const rgb8 = makeRawPng({
    width: 2, height: 1, bitDepth: 8, colorType: 2,
    rawPixels: Uint8Array.from([10, 20, 30, 10, 20, 31]),
    trns: rgb8Trns,
  });
  assert.deepEqual([...decodePng(rgb8).data], [10, 20, 30, 0, 10, 20, 31, 255]);

  // 16 位灰度（ct=0）+ tRNS：仅完全匹配 16 位采样 0x1234 的像素透明，同高字节不同低字节 0x1256 保持不透明
  const g16Trns = Buffer.alloc(2);
  g16Trns.writeUInt16BE(0x1234, 0);
  const g16 = makeRawPng({
    width: 2, height: 1, bitDepth: 16, colorType: 0,
    rawPixels: Uint8Array.from([0x12, 0x34, 0x12, 0x56]),
    trns: g16Trns,
  });
  assert.deepEqual([...decodePng(g16).data], [0x12, 0x12, 0x12, 0, 0x12, 0x12, 0x12, 255]);

  // 16 位真彩（ct=2）+ tRNS：仅完全匹配三通道 16 位采样才透明
  const rgb16Trns = Buffer.alloc(6);
  rgb16Trns.writeUInt16BE(0x1001, 0); rgb16Trns.writeUInt16BE(0x2002, 2); rgb16Trns.writeUInt16BE(0x3003, 4);
  const rgb16 = makeRawPng({
    width: 2, height: 1, bitDepth: 16, colorType: 2,
    rawPixels: Uint8Array.from([0x10, 0x01, 0x20, 0x02, 0x30, 0x03, 0x10, 0x01, 0x20, 0x02, 0x30, 0x04]),
    trns: rgb16Trns,
  });
  assert.deepEqual([...decodePng(rgb16).data], [0x10, 0x20, 0x30, 0, 0x10, 0x20, 0x30, 255]);

  // 长度异常的 tRNS 块报 PngError
  const badG = makeRawPng({ width: 1, height: 1, bitDepth: 8, colorType: 0, rawPixels: Uint8Array.from([0]), trns: Buffer.from([0]) });
  assert.throws(() => decodePng(badG), PngError);
  const badRgb = makeRawPng({ width: 1, height: 1, bitDepth: 8, colorType: 2, rawPixels: Uint8Array.from([0, 0, 0]), trns: Buffer.from([0, 0, 0]) });
  assert.throws(() => decodePng(badRgb), PngError);
});

test('公共 PNG 内核（core/foundation/png.mjs）：复用同一实现，校验 CRC/IEND/边界，并拒坏 PNG', async () => {
  const core = await import('../../core/foundation/png.mjs');
  assert.equal(core.PngError, PngError);
  assert.equal(core.readPngInfo, readPngInfo);
  assert.equal(core.decodePng, decodePng);
  assert.equal(core.encodePng, encodePng);

  const valid = encodePng({ width: 2, height: 1, channels: 4, data: Uint8Array.from([1, 2, 3, 255, 4, 5, 6, 128]) });
  // 去掉 IEND（12 字节）必拒
  const noIend = valid.subarray(0, valid.length - 12);
  assert.throws(() => decodePng(noIend), PngError);
  assert.throws(() => readPngInfo(noIend), PngError);

  // 破坏 IHDR 的 CRC 必拒
  const badCrc = Buffer.from(valid);
  badCrc[8 + 4 + 4 + 13] ^= 0xff;
  assert.throws(() => decodePng(badCrc), PngError);
  assert.throws(() => readPngInfo(badCrc), PngError);

  // 破坏 IDAT 压缩流（重新算合法 CRC，测 inflate 失败）必拒且报 PngError
  const makeChunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const td = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(fixtureCrc32(td), 0);
    return Buffer.concat([len, td, crc]);
  };
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr1x1 = Buffer.alloc(13); ihdr1x1.writeUInt32BE(1, 0); ihdr1x1.writeUInt32BE(1, 4); ihdr1x1[8] = 8; ihdr1x1[9] = 6;
  const badIdat = Buffer.concat([sig, makeChunk('IHDR', ihdr1x1), makeChunk('IDAT', Buffer.from([0x78, 0x9c, 0xff, 0xff])), makeChunk('IEND', Buffer.alloc(0))]);
  assert.throws(() => decodePng(badIdat), PngError);

  // 0 宽高、16 位索引色、调色板越界均拒
  const ihdrZero = Buffer.alloc(13); ihdrZero.writeUInt32BE(0, 0); ihdrZero.writeUInt32BE(1, 4); ihdrZero[8] = 8; ihdrZero[9] = 6;
  assert.throws(() => decodePng(Buffer.concat([sig, makeChunk('IHDR', ihdrZero), makeChunk('IDAT', zlib.deflateSync(Buffer.from([0]))), makeChunk('IEND', Buffer.alloc(0))])), PngError);
  const ihdrIdx16 = Buffer.alloc(13); ihdrIdx16.writeUInt32BE(1, 0); ihdrIdx16.writeUInt32BE(1, 4); ihdrIdx16[8] = 16; ihdrIdx16[9] = 3;
  assert.throws(() => decodePng(Buffer.concat([sig, makeChunk('IHDR', ihdrIdx16), makeChunk('PLTE', Buffer.from([1, 2, 3])), makeChunk('IDAT', zlib.deflateSync(Buffer.from([0, 0, 0]))), makeChunk('IEND', Buffer.alloc(0))])), PngError);
  const ihdrIdx8 = Buffer.alloc(13); ihdrIdx8.writeUInt32BE(1, 0); ihdrIdx8.writeUInt32BE(1, 4); ihdrIdx8[8] = 8; ihdrIdx8[9] = 3;
  assert.throws(() => decodePng(Buffer.concat([sig, makeChunk('IHDR', ihdrIdx8), makeChunk('PLTE', Buffer.from([1, 2, 3])), makeChunk('IDAT', zlib.deflateSync(Buffer.from([0, 5]))), makeChunk('IEND', Buffer.alloc(0))])), PngError);

  // encodePng 输入长度校验
  assert.throws(() => encodePng({ width: 2, height: 2, channels: 4, data: new Uint8Array(4) }), PngError);

  // 确认薄壳 tools/plates/png.mjs 已移除，统一走 core/foundation/png.mjs
  assert.equal(fs.existsSync(path.join(ROOT, 'tools/plates/png.mjs')), false);

  // 兼容 Node 22.0 / 22.1（缺少 zlib.crc32）：无原生 zlib.crc32 时纯 JS CRC32 回退编解码结果与原生逐字节一致，且坏 CRC 仍拒
  const fallbackScript = [
    'import assert from "node:assert/strict";',
    'import zlib from "node:zlib";',
    `const png = await import(${JSON.stringify(new URL('../../core/foundation/png.mjs', import.meta.url).href)});`,
    'const sample = { width: 3, height: 2, channels: 4, data: Uint8Array.from([1,2,3,255, 10,20,30,128, 40,50,60,0, 70,80,90,255, 100,110,120,64, 200,210,220,255]) };',
    'const nativeBuf = png.encodePng(sample);',
    'const orig = zlib.crc32;',
    'Object.defineProperty(zlib, "crc32", { value: undefined, configurable: true, writable: true });',
    'try {',
    '  const jsBuf = png.encodePng(sample);',
    '  assert.deepEqual(jsBuf, nativeBuf, "纯 JS CRC32 回退编码的 PNG 必须与原生 zlib.crc32 逐字节一致");',
    '  const dec = png.decodePng(jsBuf);',
    '  assert.deepEqual(dec.data, sample.data);',
    '  assert.equal(png.readPngInfo(jsBuf).width, 3);',
    '  const bad = Buffer.from(jsBuf); bad[8 + 4 + 4 + 13] ^= 0xff;',
    '  assert.throws(() => png.decodePng(bad), png.PngError);',
    '} finally {',
    '  Object.defineProperty(zlib, "crc32", { value: orig, configurable: true, writable: true });',
    '}',
  ].join('\n');
  const fb = spawnSync(process.execPath, ['--input-type=module', '-e', fallbackScript], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(fb.status, 0, `无 zlib.crc32 回退失败：${fb.stderr || fb.stdout}`);
});

test('tRNS 与 checkPlates 联动：ct=2 + tRNS 四周透明有机外形不再被误判为四边硬截断', () => {
  const rgb8Trns = Buffer.alloc(6);
  rgb8Trns.writeUInt16BE(10, 0); rgb8Trns.writeUInt16BE(20, 2); rgb8Trns.writeUInt16BE(30, 4);
  const px = new Uint8Array(W * H * 3);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const o = (y * W + x) * 3;
      if (blob(W / 2, W * 0.35, x, y) >= 128) { px[o] = 200; px[o + 1] = 160; px[o + 2] = 220; }
      else { px[o] = 10; px[o + 1] = 20; px[o + 2] = 30; }
    }
  }
  const plateBuf = makeRawPng({ width: W, height: H, bitDepth: 8, colorType: 2, rawPixels: px, trns: rgb8Trns });
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-plates-trns-'));
  try {
    fs.writeFileSync(path.join(d, 'trns_blob.png'), plateBuf);
    const f = path.join(d, 'plates.json');
    fs.writeFileSync(f, JSON.stringify({
      plates: [{ name: 'trns_blob', file: 'trns_blob.png', size: [W, H], transparent: true, colorSpace: 'srgb', edgePolicy: 'natural' }],
    }));
    const r = checkPlates(f);
    assert.deepEqual(r.errors, []);
    assert.deepEqual(r.warnings, []);
    for (const s of ['left', 'right', 'top', 'bottom']) assert.equal(r.plates[0].edges[s].hard, false, `${s} 不应判硬边`);
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

test('出血公式与命令行：拒绝 |pan|>=90、|tilt|>=90 与非正 --size（退出码 2）', () => {
  const runBleed = args => spawnSync(process.execPath, [path.join(ROOT, 'tools/plates/bleed.mjs'), ...args], { encoding: 'utf8' });

  for (const [flag, val, code] of [
    ['--pan', '100', 'usage.bad-pan'],
    ['--pan', '90', 'usage.bad-pan'],
    ['--pan', '-90', 'usage.bad-pan'],
    ['--tilt', '90', 'usage.bad-tilt'],
    ['--tilt', '-100', 'usage.bad-tilt'],
    ['--size', '0x0', 'usage.bad-size'],
    ['--size', '0x1080', 'usage.bad-size'],
    ['--size', '1920x0', 'usage.bad-size'],
  ]) {
    const r = runBleed(['--depth', '1800', '--fov', '16', flag, val, '--json']);
    assert.equal(r.status, 2, `${flag} ${val} 应退出 2，实际 ${r.status}：${r.stdout}`);
    const j = JSON.parse(r.stdout);
    assert.equal(j.ok, false);
    assert.equal(j.error.code, code);
  }

  // 直接调用 bleed() 同样拦截非法转角与尺寸
  assert.throws(() => bleed({ D: 1800, fov: 16, pan: 100 }), RangeError);
  assert.throws(() => bleed({ D: 1800, fov: 16, tilt: -90 }), RangeError);
  assert.throws(() => bleed({ D: 1800, fov: 16, W: 0, H: 1080 }), RangeError);
  assert.throws(() => bleed({ D: 1800, fov: 16, W: 1920, H: 0 }), RangeError);

  // 合法小角度与正尺寸照常通过
  const ok = runBleed(['--depth', '1800', '--fov', '16', '--pan', '5', '--tilt', '-3', '--size', '1920x1080', '--json']);
  assert.equal(ok.status, 0, ok.stderr || ok.stdout);
  const data = JSON.parse(ok.stdout).data;
  assert.ok(data.leftRight.turn > 0 && data.topBottom.turn > 0);
});

test('plates:check --only：传入不存在底板名退出 2（usage.unknown-plate），合法名正常通过', () => {
  const cli = args => spawnSync(process.execPath, [path.join(ROOT, 'tools/plates/check.mjs'), ...args], { encoding: 'utf8' });

  // 完全不存在的底板名：退出 2
  const r1 = cli(['--quick', '--only', 'nonexistent_plate', '--json']);
  assert.equal(r1.status, 2, `不存在底板名应退出 2，实际 ${r1.status}：${r1.stdout}`);
  const j1 = JSON.parse(r1.stdout);
  assert.equal(j1.ok, false);
  assert.equal(j1.error.code, 'usage.unknown-plate');
  assert.match(j1.error.message, /nonexistent_plate/);

  // 混入拼错名：同样退出 2，不静默忽略
  const r2 = cli(['--quick', '--only', 'sky_dawn,nonexistent_plate', '--json']);
  assert.equal(r2.status, 2, `混入不存在底板名应退出 2，实际 ${r2.status}：${r2.stdout}`);
  const j2 = JSON.parse(r2.stdout);
  assert.equal(j2.error.code, 'usage.unknown-plate');
  assert.match(j2.error.message, /nonexistent_plate/);

  // 合法名照常通过
  const ok = cli(['--quick', '--only', 'sky_dawn,river', '--json']);
  assert.equal(ok.status, 0, ok.stderr || ok.stdout);
  const jok = JSON.parse(ok.stdout);
  assert.equal(jok.ok, true);
  assert.equal(jok.data[0].plates.length, 2);

  // 多登记表联合检查：分别落在不同登记表的合法名通过，任意缺名仍退出 2
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-plates-only-'));
  try {
    fs.writeFileSync(path.join(d, 'a.png'), encodePng(organic));
    fs.writeFileSync(path.join(d, 'b.png'), encodePng(organic));
    const f1 = path.join(d, 'p1.json'), f2 = path.join(d, 'p2.json');
    fs.writeFileSync(f1, JSON.stringify({ plates: [{ name: 'plate_a', file: 'a.png', size: [W, H], transparent: true, colorSpace: 'srgb', edgePolicy: 'natural' }] }));
    fs.writeFileSync(f2, JSON.stringify({ plates: [{ name: 'plate_b', file: 'b.png', size: [W, H], transparent: true, colorSpace: 'srgb', edgePolicy: 'natural' }] }));
    const multiOk = cli([f1, f2, '--quick', '--only', 'plate_a,plate_b', '--json']);
    assert.equal(multiOk.status, 0, multiOk.stderr || multiOk.stdout);
    const multiBad = cli([f1, f2, '--quick', '--only', 'plate_a,plate_missing', '--json']);
    assert.equal(multiBad.status, 2);
    assert.equal(JSON.parse(multiBad.stdout).error.code, 'usage.unknown-plate');
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});
