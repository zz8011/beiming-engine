// tools/blender-farm/shotcheck.mjs + shotcheck-cli.mjs 与 16 位 PNG 拒收（nanolize P0-3 切片 E2）：
//   1) 16-bit 无 YUV RGB 16×16 块差五维门禁（largest_block / mean_block / mean_pixel / far_pixels / flicker）的数值与必红负测；
//   2) ID Pass must_see_ok（>= 0.1%）正测 / 必红负测 / 暗场白名单；
//   3) PNG 校验入口拒收 APNG（acTL / fcTL / fdAT）与 eXIf 块（decodePng / decodePng16 / shotcheck CLI 全路径 Fail-Closed）。
// 纯 Node，无 FFmpeg / GPU 依赖；临时目录用 fsRetryRmSync 清理（core.timing-fs-hygiene）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { encodePng, decodePng, decodePng16, PngError } from '../../core/foundation/png.mjs';
import { fsRetryRm } from '../../core/foundation/atomic-fs.mjs';
import {
  blockDiff16, flicker16, mustSeeOk, MUST_SEE_MIN_COVERAGE, BLOCK_SIZE, DEFAULT_THRESHOLDS,
} from '../../tools/blender-farm/shotcheck.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CLI = path.join(ROOT, 'tools/blender-farm/shotcheck-cli.mjs');

// ── 最小 16 位 PNG 构造器（测试用）：只做滤波 0，带 CRC32 ──
const CRC_TABLE = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1); t[n] = c >>> 0; } return t; })();
const crc32 = buf => { let c = 0xffffffff; for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
function chunk(type, data) {
  const head = Buffer.alloc(8); head.writeUInt32BE(data.length, 0); head.write(type, 4, 'latin1');
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, crc]);
}
const SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
function png16({ width, height, data, colorType = 2, bitDepth = 16 }) {
  const ch = { 0: 1, 2: 3, 6: 4 }[colorType];
  const step = bitDepth / 8, stride = width * ch * step;
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = bitDepth; ihdr[9] = colorType;
  const raw = Buffer.alloc(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0;
    for (let x = 0; x < width * ch; x++) {
      const v = data[y * width * ch + x] ?? 0, off = y * (stride + 1) + 1 + x * step;
      if (bitDepth === 16) raw.writeUInt16BE(v & 0xffff, off); else raw[off] = v & 0xff;
    }
  }
  return Buffer.concat([SIG, chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
/** 在 IHDR 之后插入一个块（APNG / eXIf 攻击面）。 */
function insertChunkAfterIhdr(png, type, payload = Buffer.from('x')) {
  const ihdrLen = 12 + png.readUInt32BE(8);
  return Buffer.concat([png.subarray(0, 8 + ihdrLen), chunk(type, payload), png.subarray(8 + ihdrLen)]);
}
function gray16Png(width, height, values) { return png16({ width, height, data: values, colorType: 0 }); }
const rgb16 = (width, height, fill) => { const d = new Uint16Array(width * height * 3); for (let i = 0; i < d.length; i++) d[i] = typeof fill === 'function' ? fill(i) : fill; return { width, height, data: d }; };
const tmpDir = t => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-shotcheck-')); t.after(async () => { await fsRetryRm(d, { recursive: true, force: true }); }); return d; };
const runCli = args => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8' });

test('16-bit 块差：相同帧五维全 0 通过；16 位最低字节差异（8 位解码看不见）仍被检出', () => {
  const ref = rgb16(64, 64, 0x1000);
  const same = blockDiff16(ref, ref);
  assert.equal(same.ok, true);
  assert.deepEqual(same.metrics, { largest_block: 0, mean_block: 0, mean_pixel: 0, far_pixels: 0, flicker: null });
  // 16 位 LSB 只差 1：8 位取高字节会判成完全一致，16 位无 YUV 路径必须看见
  const lsb = rgb16(64, 64, 0x1001);
  const subtle = blockDiff16(ref, lsb);
  assert.equal(subtle.width, 64);
  assert.ok(subtle.metrics.largest_block > 0, `16 位 LSB 差异应为正，收到 ${subtle.metrics.largest_block}`);
  assert.equal(subtle.ok, true, '1/65535 的差远低于阈值，应通过');
  assert.equal(subtle.metrics.far_pixels, 0);
  // 16 位 PNG 解码路径同样保留低字节
  const decoded = decodePng16(png16({ width: 2, height: 1, data: new Uint16Array([0x1000, 0x2000, 0x3000, 0x1001, 0x2001, 0x3001]) }));
  assert.equal(decoded.bitDepth, 16);
  assert.equal(decoded.data[0], 0x1000);
  assert.equal(decoded.data[3], 0x1001);
});

test('16-bit 块差：局部 16×16 块扰动必红负测（largest_block / mean_block / mean_pixel / far_pixels 同时超阈）', () => {
  const W = 64, H = 64;
  const ref = rgb16(W, H, 1000);
  const cand = rgb16(W, H, 1000);
  for (let y = 0; y < BLOCK_SIZE; y++) for (let x = 0; x < BLOCK_SIZE; x++) for (let c = 0; c < 3; c++) cand.data[(y * W + x) * 3 + c] = 40000;
  const r = blockDiff16(ref, cand);
  assert.equal(r.ok, false);
  assert.equal(r.code, 'shotcheck.block-diff-failed');
  const byMetric = Object.fromEntries(r.violations.map(v => [v.metric, v]));
  for (const k of ['largest_block', 'mean_block', 'mean_pixel', 'far_pixels']) assert.ok(byMetric[k], `应报 ${k} 超阈：${JSON.stringify(r.violations)}`);
  assert.equal(r.samples.pixels, W * H);
  assert.equal(r.samples.blocks, (W / BLOCK_SIZE) * (H / BLOCK_SIZE));
  // 阈值可显式放宽后放行（证明判定读阈值而不是写死结论）
  const relaxed = blockDiff16(ref, cand, { thresholds: { largest_block: 100, mean_block: 100, mean_pixel: 100, far_pixels: 100 } });
  assert.equal(relaxed.ok, true);
});

test('16-bit 块差 + flicker：三帧中间帧跳变超阈必红；flicker 可并入 blockDiff16 五维报告', () => {
  const prev = rgb16(32, 32, 2000), mid = rgb16(32, 32, 5000), next = rgb16(32, 32, 2000);
  assert.equal(flicker16(prev, prev, prev).flicker, 0);
  const fl = flicker16(prev, mid, next);
  assert.equal(fl.ok, false);
  assert.equal(fl.code, 'shotcheck.flicker-failed');
  assert.ok(fl.flicker > DEFAULT_THRESHOLDS.flicker, `flicker ${fl.flicker} 应超阈 ${DEFAULT_THRESHOLDS.flicker}`);
  const merged = blockDiff16(prev, prev, { flicker: fl.flicker });
  assert.equal(merged.ok, false);
  assert.deepEqual(merged.violations.map(v => v.metric), ['flicker']);
  assert.equal(merged.metrics.flicker, fl.flicker);
  // 两帧静态差但无闪烁的对照：flicker 维为 null 不参与判定
  assert.equal(blockDiff16(prev, prev).metrics.flicker, null);
});

test('16-bit 块差：画幅不同 / 坏阈值 / 坏帧输入 Fail-Closed', () => {
  assert.throws(() => blockDiff16(rgb16(16, 16, 0), rgb16(16, 8, 0)), e => e.code === 'shotcheck.size-mismatch');
  assert.throws(() => blockDiff16(rgb16(16, 16, 0), rgb16(16, 16, 0), { thresholds: { mean_pixel: -1 } }), e => e.code === 'shotcheck.bad-threshold');
  assert.throws(() => blockDiff16({ width: 16, height: 16, data: new Uint16Array(3) }, rgb16(16, 16, 0)), e => e.code === 'shotcheck.bad-frame');
  assert.throws(() => blockDiff16(null, rgb16(16, 16, 0)), e => e.code === 'shotcheck.bad-frame');
});

test('PNG 入口拒收 APNG 块（acTL / fcTL / fdAT）与 eXIf：decodePng / decodePng16 抛 png.forbidden-chunk', () => {
  const base = encodePng({ width: 2, height: 2, data: new Uint8Array(16).fill(128), channels: 4 });
  assert.equal(decodePng(base).width, 2, '正常静态 PNG 照常解码');
  const base16 = gray16Png(2, 2, new Uint16Array([1, 2, 3, 4]));
  assert.equal(decodePng16(base16).width, 2);
  for (const type of ['acTL', 'fcTL', 'fdAT', 'eXIf']) {
    const bad8 = insertChunkAfterIhdr(base, type), bad16 = insertChunkAfterIhdr(base16, type);
    for (const [fn, buf, label] of [[decodePng, bad8, 'decodePng'], [decodePng16, bad16, 'decodePng16']]) {
      assert.throws(() => fn(buf), e => e instanceof PngError && e.code === 'png.forbidden-chunk' && e.message.includes(type), `${label} 应拒收 ${type}`);
    }
  }
});

test('must_see_ok：主体占比 >= 0.1% 通过；被遮挡 / 出画 < 0.1% 必判 FAIL 并给出精确占比', () => {
  const W = 100, H = 100;                         // 10000 像素，0.1% = 10 像素
  const idPass = (pixelsByTarget) => { const d = new Uint16Array(W * H); let p = 0; for (const [id, n] of Object.entries(pixelsByTarget)) for (let k = 0; k < n; k++) d[p++] = Number(id); return { width: W, height: H, data: d }; };
  const visible = mustSeeOk({ idPass: idPass({ 7: 20 }), targets: [7] });
  assert.equal(visible.ok, true); assert.equal(visible.code, 'ok');
  assert.equal(visible.visiblePixels, 20); assert.equal(visible.totalPixels, W * H);
  assert.equal(visible.coverage, 0.002); assert.equal(visible.coveragePct, 0.2);
  assert.equal(visible.minCoverage, MUST_SEE_MIN_COVERAGE);
  // 恰好等于下限 0.1%（10 像素）通过
  assert.equal(mustSeeOk({ idPass: idPass({ 7: 10 }), targets: [7] }).ok, true);
  // 9 像素 = 0.09% 低于 0.1% → 必红
  const occluded = mustSeeOk({ idPass: idPass({ 7: 9, 9: 5000 }), targets: [{ id: 7, name: 'hero' }] });
  assert.equal(occluded.ok, false); assert.equal(occluded.code, 'must_see_below_threshold');
  assert.equal(occluded.coveragePct, 0.09);
  assert.match(occluded.reason, /hero#7/); assert.match(occluded.reason, /0\.090%/); assert.match(occluded.reason, /0\.100%/);
  // 完全出画（0 像素，画面全是背景 0 与别的主体 9）→ 必红
  const outOfFrame = mustSeeOk({ idPass: idPass({ 9: 10000 }), targets: [7] });
  assert.equal(outOfFrame.ok, false); assert.equal(outOfFrame.visiblePixels, 0);
  // 多目标任一可见即计入；ID Pass 从 16 位灰度 PNG 解码也走同一判定
  const png = gray16Png(10, 10, (() => { const v = new Uint16Array(100); for (let i = 0; i < 100; i++) v[i] = i < 3 ? 7 : (i < 5 ? 11 : 0); return v; })());  // 5/100 = 5%
  const fromPng = mustSeeOk({ idPass: png, targets: [7, 11] });
  assert.equal(fromPng.ok, true); assert.equal(fromPng.visiblePixels, 5);
});

test('must_see_ok：暗场白名单只按声明帧放行并标明原因；其余帧照旧 FAIL；非法目标 Fail-Closed', () => {
  const idPass = { width: 50, height: 50, data: new Uint8Array(2500) };   // 全 0：主体完全不可见
  const wl = { frames: [12], reason: '夜景黑场（导演白名单）' };
  const dark = mustSeeOk({ idPass, targets: [3], darkWhitelist: wl, frame: 12 });
  assert.equal(dark.ok, true); assert.equal(dark.code, 'dark-whitelisted'); assert.equal(dark.darkWhitelisted, true);
  assert.match(dark.reason, /夜景黑场/);
  const otherFrame = mustSeeOk({ idPass, targets: [3], darkWhitelist: wl, frame: 13 });
  assert.equal(otherFrame.ok, false); assert.equal(otherFrame.darkWhitelisted, false);
  assert.equal(mustSeeOk({ idPass, targets: [3], darkWhitelist: true }).code, 'dark-whitelisted');
  assert.throws(() => mustSeeOk({ idPass, targets: [0] }), e => e.code === 'shotcheck.bad-targets');
  assert.throws(() => mustSeeOk({ idPass, targets: [] }), e => e.code === 'shotcheck.bad-targets');
  assert.throws(() => mustSeeOk({ idPass, targets: [3], minCoverage: 2 }), e => e.code === 'shotcheck.bad-min-coverage');
  assert.throws(() => mustSeeOk({ idPass: { width: 4, height: 4, data: new Uint8Array(3) }, targets: [3] }), e => e.code === 'shotcheck.bad-id-pass');
});

test('shotcheck CLI：must-see / block-diff / flicker 正测与必红负测（退出码 0 / 4）与 APNG 拒收退出 4', t => {
  const dir = tmpDir(t);
  const idGood = path.join(dir, 'id-good.png'), idBad = path.join(dir, 'id-bad.png');
  const vals = new Uint16Array(100); for (let i = 0; i < 5; i++) vals[i] = 7;      // 5/100 = 5%
  fs.writeFileSync(idGood, gray16Png(10, 10, vals));
  fs.writeFileSync(idBad, gray16Png(10, 10, new Uint16Array(100)));                  // 主体 0 像素

  let r = runCli(['must-see', '--id-pass', idGood, '--target', '7', '--json']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).coveragePct, 5);
  r = runCli(['must-see', '--id-pass', idBad, '--target', '7']);
  assert.equal(r.status, 4); assert.match(r.stderr, /must_see_below_threshold/);
  r = runCli(['must-see', '--id-pass', idBad, '--target', '7', '--dark-whitelist', '--dark-frames', '0', '--frame', '0', '--json']);
  assert.equal(r.status, 0); assert.equal(JSON.parse(r.stdout).code, 'dark-whitelisted');
  r = runCli(['must-see', '--id-pass', idBad, '--target', '7', '--min-coverage', '0.5', '--json']);
  assert.equal(r.status, 4);

  // block-diff：16 位 PNG 参考 / 候选（候选 64×64 中心块 16×16 被改）
  const ref = rgb16(64, 64, 1000), cand = rgb16(64, 64, 1000);
  for (let y = 16; y < 32; y++) for (let x = 16; x < 32; x++) for (let c = 0; c < 3; c++) cand.data[(y * 64 + x) * 3 + c] = 50000;
  const refPng = path.join(dir, 'ref.png'), candPng = path.join(dir, 'cand.png');
  fs.writeFileSync(refPng, png16({ width: 64, height: 64, data: ref.data }));
  fs.writeFileSync(candPng, png16({ width: 64, height: 64, data: cand.data }));
  r = runCli(['block-diff', '--ref', refPng, '--cand', refPng, '--json']);
  assert.equal(r.status, 0, r.stderr); assert.equal(JSON.parse(r.stdout).ok, true);
  r = runCli(['block-diff', '--ref', refPng, '--cand', candPng, '--json']);
  assert.equal(r.status, 4); assert.equal(JSON.parse(r.stdout).ok, false);

  // flicker 三帧：中帧加 30000 → 必红
  const midPng = path.join(dir, 'mid.png');
  fs.writeFileSync(midPng, png16({ width: 64, height: 64, data: rgb16(64, 64, 31000).data }));
  r = runCli(['flicker', '--prev', refPng, '--mid', midPng, '--next', refPng, '--json']);
  assert.equal(r.status, 4); assert.equal(JSON.parse(r.stdout).code, 'shotcheck.flicker-failed');

  // APNG 欺骗：给未受影响的 PNG 插 acTL → CLI 拒收，退出 4，错误码 png.forbidden-chunk
  const apng = path.join(dir, 'anim.png');
  fs.writeFileSync(apng, insertChunkAfterIhdr(fs.readFileSync(refPng), 'acTL', Buffer.from([0, 0, 0, 1, 0, 0, 0, 0])));
  r = runCli(['block-diff', '--ref', apng, '--cand', refPng, '--json']);
  assert.equal(r.status, 4); const out = JSON.parse(r.stdout);
  assert.equal(out.code, 'png.forbidden-chunk'); assert.match(out.error, /acTL/);
  r = runCli(['must-see', '--id-pass', apng, '--target', '7', '--json']);
  assert.equal(r.status, 4);
  r = runCli(['block-diff', '--ref', refPng]);   // 缺 --cand
  assert.equal(r.status, 2);
  r = runCli(['bogus']);
  assert.equal(r.status, 2);
});
