// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine

import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { copyFileSync, readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ffmpegPath } from '../../foundation/config.mjs';
import {
  AGX_INSET_MATRIX,
  AGX_OUTSET_MATRIX,
  SHAPER,
  agxDefaultContrastApprox,
  agxEval,
  applyShaperAndLut,
  bakeAnalyticalAgxLut,
  displayEncode,
  ffmpegFilter,
  generateAgxCubeText,
  lfBytes,
  linearToSrgbChannel,
  lookup,
  opsFilter,
  opsJson,
  parseCube,
  shaperDecode,
  shaperEncode,
  srgbDecode,
  srgbEncode,
  srgbToLinearChannel,
} from './agx.mjs';
import { bakeAgxLut } from './bake-agx.mjs';
import { chainFilter, ColorError, ffmpegPixels, readChainLock, verifyViewChain } from './view-chain.mjs';

test('sRGB EOTF / OETF 往返精度与边界钳位', () => {
  assert.equal(linearToSrgbChannel(-0.5), 0);
  assert.equal(linearToSrgbChannel(0), 0);
  assert.equal(linearToSrgbChannel(1), 1);
  assert.equal(linearToSrgbChannel(2), 1);
  assert.equal(srgbToLinearChannel(-0.1), 0);
  assert.equal(srgbToLinearChannel(0), 0);
  assert.equal(srgbToLinearChannel(1), 1);

  const samples = [0, 0.001, 0.0031308, 0.01, 0.05, 0.18, 0.5, 0.75, 1];
  for (const x of samples) {
    const encoded = linearToSrgbChannel(x);
    const decoded = srgbToLinearChannel(encoded);
    assert.ok(Math.abs(decoded - x) < 1e-12, `sRGB 往返误差超限：x=${x}, decoded=${decoded}`);
  }
  assert.deepEqual(srgbDecode(srgbEncode([0, 0.18, 1])).map((v) => Number(v.toFixed(12))), [0, 0.18, 1]);
});

test('shaperEncode / shaperDecode 往返与边界', () => {
  assert.deepEqual(shaperEncode([0, -1, 0.18]), [0, 0, (-SHAPER.minStops) / (SHAPER.maxStops - SHAPER.minStops)]);
  const rgb = [0.001, 0.18, 4.5];
  const back = shaperDecode(shaperEncode(rgb));
  for (let i = 0; i < 3; i++) {
    assert.ok(Math.abs(back[i] - rgb[i]) / rgb[i] < 1e-12, `shaper 往返误差：${rgb[i]} vs ${back[i]}`);
  }
});

test('AgX Inset/Outset 矩阵归一化与 Sigmoid 严格单调', () => {
  for (const row of AGX_INSET_MATRIX) {
    assert.ok(Math.abs(row[0] + row[1] + row[2] - 1) < 1e-12);
  }
  for (const row of AGX_OUTSET_MATRIX) {
    assert.ok(Math.abs(row[0] + row[1] + row[2] - 1) < 1e-12);
  }
  assert.equal(agxDefaultContrastApprox(0), 0);
  assert.equal(agxDefaultContrastApprox(1), 1);
  let prev = -1;
  for (let i = 0; i <= 200; i++) {
    const cur = agxDefaultContrastApprox(i / 200);
    assert.ok(cur > prev, `Sigmoid 应在 [0, 1] 严格单调递增：i=${i}, prev=${prev}, cur=${cur}`);
    prev = cur;
  }
});

test('agxEval: 黑场精确归零、中性灰保持中性、HDR [0..16] 严格单调且高光不硬切平', () => {
  assert.deepEqual(agxEval([0, 0, 0]), [0, 0, 0]);
  assert.deepEqual(agxEval([-1, -0.5, 0]), [0, 0, 0]);

  const ramp = [0, 0.015625, 0.03125, 0.0625, 0.125, 0.18, 0.25, 0.5, 1, 2, 4, 8, 16];
  let prev = -1;
  for (const g of ramp) {
    const [r, gr, b] = agxEval([g, g, g], { look: 'mhc' });
    assert.ok(Math.abs(r - gr) < 1e-12 && Math.abs(gr - b) < 1e-12, `中性灰不得偏色：${g} -> ${[r, gr, b]}`);
    assert.ok(r >= 0 && r <= 1, `输出必须在 [0, 1]：${r}`);
    assert.ok(r > prev, `HDR 灰阶必须严格递增：g=${g}, prev=${prev}, cur=${r}`);
    prev = r;
  }

  // 1.0 线性光不能被硬切到 1.0，必须给 HDR 高光留余量
  const at1 = agxEval([1, 1, 1])[0];
  const at4 = agxEval([4, 4, 4])[0];
  const at16 = agxEval([16, 16, 16])[0];
  assert.ok(at1 < 0.9 && at1 > 0.65, `1.0 线性灰应落在合理高光余量区间，收到 ${at1}`);
  assert.ok(at4 > at1 && at16 > at4, `高光区必须继续层次展开：at1=${at1}, at4=${at4}, at16=${at16}`);

  // 高饱和 HDR 原色应随亮度提升平滑向白色去饱和（AgX 标志特征）
  const red1 = agxEval([1, 0, 0]);
  const red16 = agxEval([16, 0, 0]);
  assert.ok(red16[1] > red1[1] && red16[2] > red1[2], '极亮原色红在 AgX 下应向白色去饱和');
  assert.ok(red16[1] > 0.5 && red16[2] > 0.5, `16x 原色红副通道应明显抬升，收到 ${red16}`);

  // 多种 look 预设与自定义 look 均合法，非法 look 拒收
  const baseMid = agxEval([0.18, 0.18, 0.18], { look: 'none' })[0];
  const mhcMid = agxEval([0.18, 0.18, 0.18], { look: 'mhc' })[0];
  const punchyMid = agxEval([0.18, 0.18, 0.18], { look: 'punchy' })[0];
  assert.ok(baseMid > mhcMid && mhcMid > punchyMid, 'none / mhc / punchy 对比度梯度应递进');
  assert.throws(() => agxEval([0.5, 0.5, 0.5], { look: 'unknown-look' }), RangeError);
  // 原型链上的键名不是 look 预设，必须同样拒收，不能静默算出 NaN
  for (const look of ['constructor', '__proto__', '__defineGetter__']) {
    assert.throws(() => agxEval([0.5, 0.5, 0.5], { look }), RangeError);
  }

  // encodeSrgb: false 输出线性显示光，经 srgbEncode 后应与 encodeSrgb: true 一致
  const dispLin = agxEval([0.5, 0.25, 0.1], { look: 'mhc', encodeSrgb: false });
  const dispSrgb = agxEval([0.5, 0.25, 0.1], { look: 'mhc', encodeSrgb: true });
  for (let c = 0; c < 3; c++) {
    assert.ok(Math.abs(linearToSrgbChannel(dispLin[c]) - dispSrgb[c]) < 1e-12);
  }
});

test('纯 JS 无 Blender 烘焙 .cube：确定性 SHA-256、可解析且与 agxEval 一致', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'beiming-agx-analytic-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const out1 = join(dir, 'agx-1.cube');
  const out2 = join(dir, 'agx-2.cube');
  const hash1 = await bakeAnalyticalAgxLut({ outPath: out1, gridSize: 17 });
  const hash2 = await bakeAgxLut({ outPath: out2, gridSize: 17 });
  assert.match(hash1, /^sha256:[0-9a-f]{64}$/);
  assert.equal(hash1, hash2, '无 blenderBin 调用 bakeAgxLut 必须确定性产出与 bakeAnalyticalAgxLut 逐字节一致的 LUT');

  const bytes = await readFile(out1);
  assert.equal(`sha256:${createHash('sha256').update(bytes).digest('hex')}`, hash1);
  assert.equal(bytes.includes(0x0d), false, '烘焙的 .cube 必须严格使用 LF 换行');

  const lut = parseCube(bytes.toString('utf8'));
  assert.equal(lut.size, 17);

  // 在网格节点采样点上，applyShaperAndLut 与 agxEval 应高度一致
  for (const sample of [[0.015625, 0.015625, 0.015625], [0.18, 0.18, 0.18], [1, 1, 1], [4, 1, 0.25]]) {
    const direct = agxEval(sample);
    const viaLut = applyShaperAndLut(sample, lut);
    const viaDisplay = displayEncode(sample, 'scene', lut);
    assert.deepEqual(viaDisplay, viaLut);
    for (let c = 0; c < 3; c++) {
      assert.ok(Math.abs(viaLut[c] - direct[c]) < 0.02, `17³ LUT 与解析 agxEval 差过大：${viaLut[c]} vs ${direct[c]}`);
    }
  }

  // 显式 analytic: true 即使传 blenderBin: null 也走纯 JS 烘焙
  const out3 = join(dir, 'agx-3.cube');
  const hash3 = await bakeAgxLut({ blenderBin: null, analytic: true, outPath: out3, gridSize: 9 });
  assert.match(hash3, /^sha256:[0-9a-f]{64}$/);
  assert.equal(parseCube(generateAgxCubeText({ gridSize: 9 })).size, 9);
});

test('lookup / ffmpegFilter / lfBytes / opsJson / opsFilter 回归检查', () => {
  const lut = parseCube(generateAgxCubeText({ gridSize: 5 }));
  const mid = lookup(lut, [0.5, 0.5, 0.5]);
  assert.equal(mid.length, 3);
  assert.ok(ffmpegFilter('scene', '/tmp/agx.cube').includes('lut3d=file='));
  assert.ok(!ffmpegFilter('display').includes('lut3d'));
  assert.equal(lfBytes(Buffer.from('a\r\nb\r\n')).toString('utf8'), 'a\nb\n');
  assert.equal(opsJson([{ a: 0.5593711333100773 }]), '[{"a":0.5593711333}]');
  assert.equal(opsFilter([]), 'null');
});

test('ffmpegPixels 直接调用（未传 ffmpegBin）默认使用 core/foundation/config.mjs 的字符串 ffmpegPath', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'beiming-agx-ffmpeg-pixels-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const seen = [];
  const pixels = [[0.25, 0.5, 0.75], [1, 0, 2]];
  const out = ffmpegPixels(pixels, 'null', dir, {
    runTool(bin, args) {
      seen.push({ bin, args });
      const inPath = args[args.indexOf('-i') + 1];
      const outPath = args[args.length - 1];
      copyFileSync(inPath, outPath);
    },
  });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].bin, ffmpegPath);
  assert.equal(typeof seen[0].bin, 'string');
  assert.deepEqual(out, pixels);
});

test('view-chain 边界校验: readChainLock / verifyViewChain 拒收非法入参，chainFilter 阻断跨平台路径穿越', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'beiming-agx-view-chain-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  assert.throws(() => readChainLock(''), (e) => e instanceof ColorError && e.code === 'usage.bad-argument');
  assert.throws(() => verifyViewChain(dir, null), (e) => e instanceof ColorError && e.code === 'usage.bad-argument');
  for (const file of ['../evil.cube', '..\\evil.cube', '/etc/passwd', 'sub/a.json', 'a\0b.json', '.', '..']) {
    assert.throws(
      () => chainFilter({ dir, chain: [{ file, sha256: '0'.repeat(64) }] }),
      (e) => e instanceof ColorError && e.code === 'usage.bad-argument',
      `应拒收非法算子文件名：${file}`,
    );
  }
});

test('模块边界守卫: core/media/color 源码零 three、零 beiming/ 反向依赖、零直读 process.env', () => {
  for (const file of ['agx.mjs', 'bake-agx.mjs', 'view-chain.mjs']) {
    const src = readFileSync(new URL(`./${file}`, import.meta.url), 'utf8');
    assert.doesNotMatch(src, /from\s+['"](?:three|three-webgpu)/, `${file} 不得导入 three`);
    assert.doesNotMatch(src, /from\s+['"][^'"]*beiming\//, `${file} 不得反向依赖 beiming/*`);
    assert.doesNotMatch(src, /\bprocess\.env\b/, `${file} 不得直读 process.env`);
  }
});

test('自定义 shaper 在解析采样、显示编码和滤镜中使用相同的网格', () => {
  const shaper = { midGray: 0.18, minStops: -10, maxStops: 6 };
  const rgb = [0.18, 0.18, 0.18];
  const lut = parseCube(generateAgxCubeText({ gridSize: 17, shaper }));
  const expected = agxEval(rgb);
  for (const sample of [applyShaperAndLut(rgb, lut, shaper), displayEncode(rgb, 'scene', lut, shaper)]) {
    assert.ok(sample.every((v, i) => Math.abs(v - expected[i]) < 1e-6));
  }
  assert.match(ffmpegFilter('scene', 'custom.cube', shaper), /log\(2\)-\(-10\)\)\/16/);
});

test('正 CDL offset 在全黑和近黑处连续', () => {
  const options = { look: { offset: 0.2 } };
  const black = agxEval([0, 0, 0], options);
  assert.ok(black.every(v => v > 0.18));
  assert.deepEqual(black, agxEval([1e-20, 1e-20, 1e-20], options));
});

test('shaper 参数有限性与正跨度防溢出校验在所有入口保持一致', () => {
  const lut = parseCube(generateAgxCubeText({ gridSize: 5 }));
  const badShapers = [
    null,
    42,
    [],
    {},
    { midGray: 0, minStops: -10, maxStops: 6 },
    { midGray: -0.18, minStops: -10, maxStops: 6 },
    { midGray: Number.NaN, minStops: -10, maxStops: 6 },
    { midGray: 0.18, minStops: 0, maxStops: 0 },
    { midGray: 0.18, minStops: 6, maxStops: -10 },
    { midGray: 0.18, minStops: -1e308, maxStops: 1e308 },
    { midGray: 0.18, minStops: -Infinity, maxStops: 6 },
    { midGray: 0.18, minStops: -10, maxStops: Infinity },
  ];
  for (const shaper of badShapers) {
    assert.throws(() => shaperEncode([0.18, 0.18, 0.18], shaper), RangeError);
    assert.throws(() => shaperDecode([0.5, 0.5, 0.5], shaper), RangeError);
    assert.throws(() => applyShaperAndLut([0.18, 0.18, 0.18], lut, shaper), RangeError);
    assert.throws(() => generateAgxCubeText({ gridSize: 5, shaper }), RangeError);
    assert.throws(() => ffmpegFilter('scene', 'agx.cube', shaper), RangeError);
  }
});
