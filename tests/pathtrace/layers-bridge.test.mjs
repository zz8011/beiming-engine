// 北冥引擎 · D 路线 16-bit 分层通道契约与 A 路线墨线/Kuwahara 后期桥接单测（离线合成夹具与正/负向对抗）
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';

import * as pathtraceIndex from '../../engine/pathtrace/index.js';
import {
  LAYER_BRIDGE_FORMAT,
  REQUIRED_LAYER_CHANNELS,
  buildSyntheticLayerFixture,
  encodeLayerPng,
  loadPathtraceLayersForTsl,
  validateLayeredManifest,
  writeLayeredFrameBundle,
} from '../../engine/pathtrace/layers-bridge.mjs';
import { decodeLayerPng, decodeLayerPngSync } from '../../engine/offscreen/io.mjs';
import { decodePng as tslDecodePng, loadLayers as tslLoadLayers } from '../../engine/offscreen/tsl/layers.js';
import { readPngInfo } from '../../core/foundation/png.mjs';

const sha256File = filePath => crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');

async function withTempDir(prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return await fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** 构造带指定滤波类型（Sub/Up/Average/Paeth）的合法 PNG，验证外部渲染器导出兼容。 */
function encodeFilteredPng({ width, height, channels, depth, data, filterType }) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const chunk = (type, payload) => {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(payload.length, 0);
    head.write(type, 4, 'latin1');
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(zlib.crc32(Buffer.concat([head.subarray(4), payload])) >>> 0, 0);
    return Buffer.concat([head, payload, crc]);
  };
  const ct = { 1: 0, 3: 2, 4: 6 }[channels];
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = depth;
  ihdr[9] = ct;
  const bpp = (channels * depth) / 8;
  const stride = width * bpp;
  const bytes = new Uint8Array(height * stride);
  if (depth === 8) {
    bytes.set(data);
  } else {
    for (let i = 0; i < data.length; i++) {
      bytes[2 * i] = (data[i] >>> 8) & 0xff;
      bytes[2 * i + 1] = data[i] & 0xff;
    }
  }
  const paeth = (a, b, c) => {
    const p = a + b - c;
    const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
    return pa <= pb && pa <= pc ? a : (pb <= pc ? b : c);
  };
  const raw = Buffer.alloc(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    const cur = y * stride, prev = cur - stride, out = y * (stride + 1);
    raw[out] = filterType;
    for (let i = 0; i < stride; i++) {
      const x = bytes[cur + i];
      const a = i >= bpp ? bytes[cur + i - bpp] : 0;
      const b = y ? bytes[prev + i] : 0;
      const c = i >= bpp && y ? bytes[prev + i - bpp] : 0;
      const pred = filterType === 1 ? a : filterType === 2 ? b : filterType === 3 ? ((a + b) >> 1) : filterType === 4 ? paeth(a, b, c) : 0;
      raw[out + 1 + i] = (x - pred) & 0xff;
    }
  }
  return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

test('主入口 engine/pathtrace/index.js 完整重导出全部桥接常量与函数且常量已冻结', () => {
  assert.equal(LAYER_BRIDGE_FORMAT, 'pathtrace-layers/0.1');
  assert.deepEqual(REQUIRED_LAYER_CHANNELS, ['color', 'depth', 'object_index', 'view_normal']);
  assert.equal(Object.isFrozen(REQUIRED_LAYER_CHANNELS), true);

  assert.equal(pathtraceIndex.LAYER_BRIDGE_FORMAT, LAYER_BRIDGE_FORMAT);
  assert.equal(pathtraceIndex.REQUIRED_LAYER_CHANNELS, REQUIRED_LAYER_CHANNELS);
  assert.equal(pathtraceIndex.encodeLayerPng, encodeLayerPng);
  assert.equal(pathtraceIndex.writeLayeredFrameBundle, writeLayeredFrameBundle);
  assert.equal(pathtraceIndex.validateLayeredManifest, validateLayeredManifest);
  assert.equal(pathtraceIndex.loadPathtraceLayersForTsl, loadPathtraceLayersForTsl);
  assert.equal(pathtraceIndex.buildSyntheticLayerFixture, buildSyntheticLayerFixture);
});

test('encodeLayerPng 覆盖 8/16-bit 灰度/RGB/RGBA 与大端 16-bit，能被 io.mjs 与 tsl/layers.js 100% 无损解回', async () => {
  const cases = [
    { name: 'gray8', width: 5, height: 3, channels: 1, depth: 8, data: Uint8Array.from({ length: 15 }, (_, i) => (i * 19) & 0xff) },
    { name: 'rgb8', width: 4, height: 3, channels: 3, depth: 8, data: Uint8Array.from({ length: 36 }, (_, i) => (i * 13 + 7) & 0xff) },
    { name: 'rgba8-clamped', width: 3, height: 4, channels: 4, depth: 8, data: Uint8ClampedArray.from({ length: 48 }, (_, i) => (i * 23 + 3) & 0xff) },
    { name: 'gray16-be', width: 4, height: 3, channels: 1, depth: 16, data: Uint16Array.from([0, 1, 255, 256, 0x0102, 0x1234, 0x3412, 0x7fff, 0x8000, 0xabcd, 0xfffe, 0xffff]) },
    { name: 'rgb16-be', width: 3, height: 2, channels: 3, depth: 16, data: Uint16Array.from({ length: 18 }, (_, i) => ((i * 3571 + 0x0103) & 0xffff)) },
    { name: 'rgba16-be', width: 2, height: 3, channels: 4, depth: 16, data: Uint16Array.from({ length: 24 }, (_, i) => ((i * 2713 + 0x0205) & 0xffff)) },
  ];

  for (const c of cases) {
    const png = encodeLayerPng(c);
    const info = readPngInfo(png);
    assert.equal(info.width, c.width, `${c.name}: width`);
    assert.equal(info.height, c.height, `${c.name}: height`);
    assert.equal(info.bitDepth, c.depth, `${c.name}: bitDepth`);
    assert.equal(info.interlace, 0, `${c.name}: non-interlaced`);

    const syncDecoded = decodeLayerPngSync(png);
    const asyncDecoded = await decodeLayerPng(png);
    const tslDecoded = await tslDecodePng(png);

    for (const dec of [syncDecoded, asyncDecoded, tslDecoded]) {
      assert.equal(dec.width, c.width, `${c.name}: decoded width`);
      assert.equal(dec.height, c.height, `${c.name}: decoded height`);
      assert.equal(dec.channels, c.channels, `${c.name}: decoded channels`);
      assert.equal(dec.depth, c.depth, `${c.name}: decoded depth`);
      assert.deepEqual([...dec.data], [...c.data], `${c.name}: pixel-exact round-trip`);
      if (c.depth === 16) assert.ok(dec.data instanceof Uint16Array, `${c.name}: Uint16Array`);
    }
  }

  // 子视图（byteOffset > 0）亦须准确编码
  const backing = new Uint8Array(20);
  backing.set([10, 20, 30, 40, 50, 60], 4);
  const sub = backing.subarray(4, 10);
  const subDec = await tslDecodePng(encodeLayerPng({ width: 2, height: 1, channels: 3, depth: 8, data: sub }));
  assert.deepEqual([...subDec.data], [10, 20, 30, 40, 50, 60]);

  // 负向参数校验
  assert.throws(() => encodeLayerPng(null), err => err.code === 'contract.pathtrace-layers-png');
  assert.throws(() => encodeLayerPng({ width: 0, height: 2, channels: 1, depth: 8, data: new Uint8Array(0) }), err => err.code === 'contract.pathtrace-layers-dimension');
  assert.throws(() => encodeLayerPng({ width: 2, height: 2, channels: 2, depth: 8, data: new Uint8Array(8) }), err => err.code === 'contract.pathtrace-layers-png');
  assert.throws(() => encodeLayerPng({ width: 2, height: 2, channels: 1, depth: 12, data: new Uint16Array(4) }), err => err.code === 'contract.pathtrace-layers-bitdepth');
  assert.throws(() => encodeLayerPng({ width: 2, height: 2, channels: 1, depth: 16, data: new Uint8Array(8) }), err => err.code === 'contract.pathtrace-layers-channel');
  assert.throws(() => encodeLayerPng({ width: 2, height: 2, channels: 1, depth: 8, data: new Uint16Array(4) }), err => err.code === 'contract.pathtrace-layers-channel');
  assert.throws(() => encodeLayerPng({ width: 2, height: 2, channels: 3, depth: 8, data: new Uint8Array(11) }), err => err.code === 'contract.pathtrace-layers-channel');
});

test('真实互通：writeLayeredFrameBundle -> engine/offscreen/tsl/layers.js loadLayers 与 loadPathtraceLayersForTsl 逐像素一致', async () => {
  let tmpPath = '';
  await withTempDir('bm-pt-bridge-interop-', async dir => {
    tmpPath = dir;
    const bundleDir = path.join(dir, 'bundle');
    const syn = buildSyntheticLayerFixture({ width: 64, height: 48, frame: 3, depthUnitM: 0.001 });

    // 验证合成夹具包含多物体 ID、前景/背景深度跃变、1/z 深度折痕与同物体法线折痕
    const uniqueIds = new Set(syn.ids.data);
    assert.ok(uniqueIds.has(0) && uniqueIds.has(1) && uniqueIds.has(258) && uniqueIds.has(515), `应含 4 类物体 ID（含 16-bit > 255），实际 ${[...uniqueIds]}`);
    let minD = 65535, maxD = 0, normalCreases = 0, depthCreases = 0;
    for (let i = 0; i < syn.depth.data.length; i++) {
      if (syn.depth.data[i] < minD) minD = syn.depth.data[i];
      if (syn.depth.data[i] > maxD) maxD = syn.depth.data[i];
    }
    assert.ok(minD >= 1 && minD < 4000 && maxD >= 45000, `深度范围应覆盖前景到背景跃变，实际 [${minD}, ${maxD}]`);
    for (let y = 1; y < syn.height - 1; y++) {
      for (let x = 1; x < syn.width - 1; x++) {
        const p = y * syn.width + x;
        const id0 = syn.ids.data[p];
        if (id0 === 1 && syn.ids.data[p + 1] === 1) {
          const n0 = [(syn.normal.data[p * 3] / 255) * 2 - 1, (syn.normal.data[p * 3 + 1] / 255) * 2 - 1, (syn.normal.data[p * 3 + 2] / 255) * 2 - 1];
          const n1 = [(syn.normal.data[(p + 1) * 3] / 255) * 2 - 1, (syn.normal.data[(p + 1) * 3 + 1] / 255) * 2 - 1, (syn.normal.data[(p + 1) * 3 + 2] / 255) * 2 - 1];
          if (n0[0] * n1[0] + n0[1] * n1[1] + n0[2] * n1[2] < 0.5) normalCreases++;
        }
        if (id0 === 1 && syn.ids.data[p - 1] === 1 && syn.ids.data[p + 1] === 1) {
          const z0 = syn.depth.data[p] * syn.depthUnitM;
          const zp = syn.depth.data[p + 1] * syn.depthUnitM;
          const zm = syn.depth.data[p - 1] * syn.depthUnitM;
          if (((1 / zp + 1 / zm - 2 / z0) / (1 / z0)) < -0.03) depthCreases++;
        }
      }
    }
    assert.ok(normalCreases > 0, '合成夹具应包含同物体法线折痕');
    assert.ok(depthCreases > 0, '合成夹具应包含 1/z 二阶差分深度折痕');

    const manifest = writeLayeredFrameBundle(bundleDir, syn);
    assert.equal(Object.isFrozen(manifest), true);
    assert.equal(Object.isFrozen(manifest.frames), true);
    assert.equal(Object.isFrozen(manifest.frames[0]), true);
    assert.equal(Object.isFrozen(manifest.frames[0].sha256), true);
    assert.equal(manifest.format, LAYER_BRIDGE_FORMAT);
    assert.equal(manifest.width, 64);
    assert.equal(manifest.height, 48);
    assert.equal(manifest.frames.length, 1);
    assert.equal(manifest.frames[0].index, 3);
    assert.equal(manifest.frames[0].depth_unit_m, 0.001);
    for (const ch of REQUIRED_LAYER_CHANNELS) {
      assert.match(manifest.frames[0].sha256[ch], /^[0-9a-f]{64}$/);
    }

    // 确认无残留 .tmp 临时文件
    const entries = fs.readdirSync(bundleDir).sort();
    assert.deepEqual(entries, ['000003.depth.png', '000003.object_index.png', '000003.png', '000003.view_normal.png', 'meta.json']);

    // 真实调用仓库内 engine/offscreen/tsl/layers.js loadLayers 读取
    const tslLoaded = await tslLoadLayers(bundleDir, 3);
    const bridgeLoaded = loadPathtraceLayersForTsl(bundleDir, 3, { rootDir: dir });

    for (const loaded of [tslLoaded, bridgeLoaded]) {
      assert.equal(loaded.width, syn.width);
      assert.equal(loaded.height, syn.height);
      assert.equal(loaded.depthUnit, syn.depthUnitM);
      assert.equal(loaded.color.depth, 8);
      assert.equal(loaded.depth.depth, 16);
      assert.equal(loaded.ids.depth, 16);
      assert.equal(loaded.normal.depth, 8);
      assert.deepEqual(loaded.color.data, syn.color.data);
      assert.deepEqual(loaded.depth.data, syn.depth.data);
      assert.deepEqual(loaded.ids.data, syn.ids.data);
      assert.deepEqual(loaded.normal.data, syn.normal.data);
    }

    assert.equal(bridgeLoaded.format, LAYER_BRIDGE_FORMAT);
    assert.equal(bridgeLoaded.frame, 3);
    assert.equal(Object.isFrozen(bridgeLoaded.tslLookDefaults), true);
    assert.equal(bridgeLoaded.tslLookDefaults.view, 'final');
    assert.equal(bridgeLoaded.tslLookDefaults.outline.color, '#1b1a22');
    assert.equal(bridgeLoaded.tslLookDefaults.kuwahara.radius, 3);
    assert.equal(bridgeLoaded.tslLookDefaults.paper.strength, 0.1);

    // 相对 dir + rootDir 边界加载同样支持
    const relLoaded = loadPathtraceLayersForTsl('bundle', 3, { rootDir: dir, requireSha256: true });
    assert.deepEqual(relLoaded.depth.data, syn.depth.data);
  });
  assert.equal(fs.existsSync(tmpPath), false, '临时目录必须被彻底清理');
});

test('16-bit RGBA 颜色/法线、裸 TypedArray 输入、多帧合并更新、外部滤波 PNG 解码与逐字节确定性', async () => {
  await withTempDir('bm-pt-bridge-multi-', async dir => {
    const w = 12, h = 8, n = w * h;
    const color16 = Uint16Array.from({ length: n * 4 }, (_, i) => (i * 521 + 17) & 0xffff);
    const normal16 = Uint16Array.from({ length: n * 4 }, (_, i) => (i * 389 + 4096) & 0xffff);
    const depth16 = Uint16Array.from({ length: n }, (_, i) => 1200 + i * 37);
    const ids16 = Uint16Array.from({ length: n }, (_, i) => (i % 5 === 0 ? 0 : 1000 + (i % 7)));

    const multiDir = path.join(dir, 'multi');
    const m2 = writeLayeredFrameBundle(multiDir, { frame: 2, width: w, height: h, depthUnitM: 0.002, color: color16, depth: depth16, ids: ids16, normal: normal16 });
    assert.deepEqual(m2.frames.map(f => f.index), [2]);

    const f0 = buildSyntheticLayerFixture({ width: w, height: h, frame: 0, depthUnitM: 0.001 });
    const mMerged = writeLayeredFrameBundle(multiDir, f0);
    assert.deepEqual(mMerged.frames.map(f => f.index), [0, 2], '多帧合并后按帧号升序排列');

    // 同帧号覆写更新 depthUnitM
    const mUpdated = writeLayeredFrameBundle(multiDir, { ...f0, depthUnitM: 0.005 });
    assert.deepEqual(mUpdated.frames.map(f => f.index), [0, 2]);
    assert.equal(mUpdated.frames[0].depth_unit_m, 0.005);

    const loaded2 = loadPathtraceLayersForTsl(multiDir, 2);
    const tslLoaded2 = await tslLoadLayers(multiDir, 2);
    assert.equal(loaded2.color.depth, 16);
    assert.equal(loaded2.color.channels, 4);
    assert.equal(loaded2.normal.depth, 16);
    assert.deepEqual(loaded2.color.data, color16);
    assert.deepEqual(loaded2.normal.data, normal16);
    assert.deepEqual(tslLoaded2.color.data, color16);
    assert.deepEqual(tslLoaded2.depth.data, depth16);
    assert.deepEqual(tslLoaded2.ids.data, ids16);

    // 同一目录追加不同尺寸帧必须 Fail-Closed 拒绝且不破坏原 meta.json
    const badSize = buildSyntheticLayerFixture({ width: 16, height: 8, frame: 5, depthUnitM: 0.001 });
    assert.throws(() => writeLayeredFrameBundle(multiDir, badSize), err => err.code === 'contract.pathtrace-layers-dimension');
    assert.equal(loadPathtraceLayersForTsl(multiDir, 0).depthUnit, 0.005);

    // 确定性验证：两次独立生成全目录 5 文件 SHA-256 逐字节一致
    const detA = path.join(dir, 'det-a');
    const detB = path.join(dir, 'det-b');
    const synA = buildSyntheticLayerFixture({ width: 32, height: 24, frame: 7, depthUnitM: 0.001 });
    const synB = buildSyntheticLayerFixture({ width: 32, height: 24, frame: 7, depthUnitM: 0.001 });
    writeLayeredFrameBundle(detA, synA);
    writeLayeredFrameBundle(detB, synB);
    for (const name of ['000007.png', '000007.depth.png', '000007.object_index.png', '000007.view_normal.png', 'meta.json']) {
      assert.equal(sha256File(path.join(detA, name)), sha256File(path.join(detB, name)), `确定性校验失败：${name}`);
    }

    // 外部非 0 滤波（Sub/Up/Average/Paeth）PNG 兼容解码
    const extDir = path.join(dir, 'external-filters');
    fs.mkdirSync(extDir, { recursive: true });
    fs.writeFileSync(path.join(extDir, '000000.png'), encodeFilteredPng({ width: w, height: h, channels: 3, depth: 8, data: f0.color.data, filterType: 1 }));
    fs.writeFileSync(path.join(extDir, '000000.depth.png'), encodeFilteredPng({ width: w, height: h, channels: 1, depth: 16, data: f0.depth.data, filterType: 2 }));
    fs.writeFileSync(path.join(extDir, '000000.object_index.png'), encodeFilteredPng({ width: w, height: h, channels: 1, depth: 16, data: f0.ids.data, filterType: 3 }));
    fs.writeFileSync(path.join(extDir, '000000.view_normal.png'), encodeFilteredPng({ width: w, height: h, channels: 3, depth: 8, data: f0.normal.data, filterType: 4 }));
    fs.writeFileSync(path.join(extDir, 'meta.json'), JSON.stringify({ format: LAYER_BRIDGE_FORMAT, width: w, height: h, frames: [{ index: 0, depth_unit_m: 0.001 }] }));
    const extLoaded = loadPathtraceLayersForTsl(extDir, 0);
    assert.deepEqual(extLoaded.color.data, f0.color.data);
    assert.deepEqual(extLoaded.depth.data, f0.depth.data);
    assert.deepEqual(extLoaded.ids.data, f0.ids.data);
    assert.deepEqual(extLoaded.normal.data, f0.normal.data);
    assert.throws(() => loadPathtraceLayersForTsl(extDir, 0, { requireSha256: true }), err => err.code === 'contract.pathtrace-layers-manifest');
  });
});

test('Fail-Closed 负向对抗：缺失通道、尺寸不一致、8-bit 降级、非法 depth_unit_m、SHA-256 1 字节篡改与非法帧号', async () => {
  await withTempDir('bm-pt-bridge-neg-', async dir => {
    const baseFixture = buildSyntheticLayerFixture({ width: 16, height: 12, frame: 0, depthUnitM: 0.001 });
    const makeFresh = name => {
      const target = path.join(dir, name);
      writeLayeredFrameBundle(target, baseFixture);
      return target;
    };

    // 1. 缺失任一通道文件与缺失 meta.json
    for (const fname of ['000000.png', '000000.depth.png', '000000.object_index.png', '000000.view_normal.png', 'meta.json']) {
      const d = makeFresh(`miss-${fname}`);
      fs.unlinkSync(path.join(d, fname));
      assert.throws(() => loadPathtraceLayersForTsl(d, 0), err => err.code === 'contract.pathtrace-layers-channel', `缺少 ${fname} 应抛错`);
    }

    // 2. 任一通道宽高不一致（写盘前与落盘后双向拦）
    assert.throws(
      () => writeLayeredFrameBundle(path.join(dir, 'bad-dim-write'), { ...baseFixture, color: { ...baseFixture.color, width: 14 } }),
      err => err.code === 'contract.pathtrace-layers-dimension',
    );
    const dimDir = makeFresh('bad-dim-disk');
    const wrongPng = encodeLayerPng({ width: 8, height: 12, channels: 3, depth: 8, data: new Uint8Array(8 * 12 * 3) });
    fs.writeFileSync(path.join(dimDir, '000000.view_normal.png'), wrongPng);
    const dimMeta = JSON.parse(fs.readFileSync(path.join(dimDir, 'meta.json'), 'utf8'));
    dimMeta.frames[0].sha256.view_normal = crypto.createHash('sha256').update(wrongPng).digest('hex');
    fs.writeFileSync(path.join(dimDir, 'meta.json'), JSON.stringify(dimMeta));
    assert.throws(() => loadPathtraceLayersForTsl(dimDir, 0), err => err.code === 'contract.pathtrace-layers-dimension');

    // 3. depth 或 object_index 降级为 8-bit（写盘前与落盘后双向拦）
    const gray8 = new Uint8Array(16 * 12);
    assert.throws(
      () => writeLayeredFrameBundle(path.join(dir, 'bad-depth8-write'), { ...baseFixture, depth: { width: 16, height: 12, channels: 1, depth: 8, data: gray8 } }),
      err => err.code === 'contract.pathtrace-layers-bitdepth',
    );
    assert.throws(
      () => writeLayeredFrameBundle(path.join(dir, 'bad-ids8-write'), { ...baseFixture, ids: gray8 }),
      err => err.code === 'contract.pathtrace-layers-bitdepth',
    );
    for (const [ch, fname] of [['depth', '000000.depth.png'], ['object_index', '000000.object_index.png']]) {
      const d = makeFresh(`degrade-${ch}`);
      const degradedPng = encodeLayerPng({ width: 16, height: 12, channels: 1, depth: 8, data: gray8 });
      fs.writeFileSync(path.join(d, fname), degradedPng);
      const m = JSON.parse(fs.readFileSync(path.join(d, 'meta.json'), 'utf8'));
      m.frames[0].sha256[ch] = crypto.createHash('sha256').update(degradedPng).digest('hex');
      fs.writeFileSync(path.join(d, 'meta.json'), JSON.stringify(m));
      assert.throws(() => loadPathtraceLayersForTsl(d, 0), err => err.code === 'contract.pathtrace-layers-bitdepth', `${ch} 降级 8-bit 必须拒绝`);
    }
    // 3b. depth/ids 被替换为 16-bit RGB（非单通道）与 color/view_normal 被替换为单通道灰度
    const rgb16Png = encodeLayerPng({ width: 16, height: 12, channels: 3, depth: 16, data: new Uint16Array(16 * 12 * 3) });
    const badDepthChDir = makeFresh('bad-depth-rgb16');
    fs.writeFileSync(path.join(badDepthChDir, '000000.depth.png'), rgb16Png);
    const badDepthMeta = JSON.parse(fs.readFileSync(path.join(badDepthChDir, 'meta.json'), 'utf8'));
    badDepthMeta.frames[0].sha256.depth = crypto.createHash('sha256').update(rgb16Png).digest('hex');
    fs.writeFileSync(path.join(badDepthChDir, 'meta.json'), JSON.stringify(badDepthMeta));
    assert.throws(() => loadPathtraceLayersForTsl(badDepthChDir, 0), err => err.code === 'contract.pathtrace-layers-bitdepth');

    const gray8Png = encodeLayerPng({ width: 16, height: 12, channels: 1, depth: 8, data: gray8 });
    const badColorChDir = makeFresh('bad-color-gray');
    fs.writeFileSync(path.join(badColorChDir, '000000.png'), gray8Png);
    const badColorMeta = JSON.parse(fs.readFileSync(path.join(badColorChDir, 'meta.json'), 'utf8'));
    badColorMeta.frames[0].sha256.color = crypto.createHash('sha256').update(gray8Png).digest('hex');
    fs.writeFileSync(path.join(badColorChDir, 'meta.json'), JSON.stringify(badColorMeta));
    assert.throws(() => loadPathtraceLayersForTsl(badColorChDir, 0), err => err.code === 'contract.pathtrace-layers-channel');

    // 4. depth_unit_m <= 0 / NaN / Infinity
    for (const badUnit of [0, -0.001, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, '0.001']) {
      assert.throws(
        () => writeLayeredFrameBundle(path.join(dir, 'bad-unit'), { ...baseFixture, depthUnitM: badUnit }),
        err => err.code === 'contract.pathtrace-layers-manifest',
      );
      assert.throws(
        () => validateLayeredManifest({ format: LAYER_BRIDGE_FORMAT, width: 16, height: 12, frames: [{ index: 0, depth_unit_m: badUnit }] }),
        err => err.code === 'contract.pathtrace-layers-manifest',
      );
    }
    const zeroUnitDir = makeFresh('zero-unit-disk');
    const zm = JSON.parse(fs.readFileSync(path.join(zeroUnitDir, 'meta.json'), 'utf8'));
    zm.frames[0].depth_unit_m = 0;
    fs.writeFileSync(path.join(zeroUnitDir, 'meta.json'), JSON.stringify(zm));
    assert.throws(() => loadPathtraceLayersForTsl(zeroUnitDir, 0), err => err.code === 'contract.pathtrace-layers-manifest');

    // 5. SHA-256 篡改 1 字节（四通道逐一校验）
    for (const [ch, fname] of [['color', '000000.png'], ['depth', '000000.depth.png'], ['object_index', '000000.object_index.png'], ['view_normal', '000000.view_normal.png']]) {
      const d = makeFresh(`tamper-${ch}`);
      const p = path.join(d, fname);
      const raw = Buffer.from(fs.readFileSync(p));
      raw[raw.length - 1] ^= 0x01;
      fs.writeFileSync(p, raw);
      assert.throws(() => loadPathtraceLayersForTsl(d, 0), err => err.code === 'contract.pathtrace-layers-integrity', `${ch} 篡改 1 字节应被 SHA-256 拦截`);
    }

    // 6. 帧号为负、小数、NaN、字符串及未登记帧号
    const goodDir = makeFresh('good-frame');
    for (const badFrame of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '0', null]) {
      assert.throws(() => loadPathtraceLayersForTsl(goodDir, badFrame), err => err.code === 'contract.pathtrace-layers-manifest');
      assert.throws(() => writeLayeredFrameBundle(path.join(dir, 'bad-frame'), { ...baseFixture, frame: badFrame }), err => err.code === 'contract.pathtrace-layers-manifest');
      assert.throws(() => buildSyntheticLayerFixture({ width: 8, height: 8, frame: badFrame }), err => err.code === 'contract.pathtrace-layers-manifest');
    }
    assert.throws(() => loadPathtraceLayersForTsl(goodDir, 99), err => err.code === 'contract.pathtrace-layers-manifest');

    // 7. PNG CRC 损坏与截断（无 sha256 时由解码器拦截）
    const badPngDir = makeFresh('bad-crc');
    const noShaMeta = JSON.parse(fs.readFileSync(path.join(badPngDir, 'meta.json'), 'utf8'));
    delete noShaMeta.frames[0].sha256;
    fs.writeFileSync(path.join(badPngDir, 'meta.json'), JSON.stringify(noShaMeta));
    const pngPath = path.join(badPngDir, '000000.depth.png');
    const broken = Buffer.from(fs.readFileSync(pngPath));
    broken[20] ^= 0xff;
    fs.writeFileSync(pngPath, broken);
    assert.throws(() => loadPathtraceLayersForTsl(badPngDir, 0), err => err.code === 'contract.pathtrace-layers-png');
  });
});

test('Fail-Closed 安全边界：符号链接逃逸、../ 路径穿越、越界 rootDir、畸形 JSON 与原型污染 meta.json', async () => {
  await withTempDir('bm-pt-bridge-sec-', async dir => {
    const syn = buildSyntheticLayerFixture({ width: 16, height: 12, frame: 0, depthUnitM: 0.001 });
    const outsideDir = path.join(dir, 'outside');
    const safeRoot = path.join(dir, 'safe-root');
    const validBundle = path.join(safeRoot, 'valid');
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.mkdirSync(safeRoot, { recursive: true });
    writeLayeredFrameBundle(validBundle, syn);

    // 1. ../ 与 ..\ 与 NUL 路径穿越拦截
    for (const badPath of [
      `${validBundle}/../valid`,
      '../outside',
      `${validBundle}\\..\\outside`,
      `${validBundle}\0evil`,
      '',
      '   ',
    ]) {
      assert.throws(() => loadPathtraceLayersForTsl(badPath, 0), err => err.code === 'security.path-escape', `load 应拒绝穿越路径 ${JSON.stringify(badPath)}`);
      assert.throws(() => writeLayeredFrameBundle(badPath, syn), err => err.code === 'security.path-escape', `write 应拒绝穿越路径 ${JSON.stringify(badPath)}`);
    }

    // 2. rootDir 根目录边界越界拦截（含兄弟前缀碰撞与 rootDir: null）
    const outsideBundle = path.join(outsideDir, 'ext');
    writeLayeredFrameBundle(outsideBundle, syn);
    const siblingPrefixDir = `${safeRoot}-evil`;
    writeLayeredFrameBundle(siblingPrefixDir, syn);
    assert.throws(() => loadPathtraceLayersForTsl(outsideBundle, 0, { rootDir: safeRoot }), err => err.code === 'security.path-escape');
    assert.throws(() => loadPathtraceLayersForTsl(siblingPrefixDir, 0, { rootDir: safeRoot }), err => err.code === 'security.path-escape');
    assert.throws(() => loadPathtraceLayersForTsl(validBundle, 0, { rootDir: null }), err => err.code === 'security.path-escape');
    assert.throws(() => writeLayeredFrameBundle(path.join(outsideDir, 'escape-write'), { ...syn, rootDir: safeRoot }), err => err.code === 'security.path-escape');
    assert.throws(() => writeLayeredFrameBundle(path.join(safeRoot, 'null-root'), { ...syn, rootDir: null }), err => err.code === 'security.path-escape');

    // 3. 符号链接目录逃逸（直接目录链接 + 嵌套祖先目录链接）
    const linkDir = path.join(safeRoot, 'link-dir');
    fs.symlinkSync(outsideBundle, linkDir, 'dir');
    assert.throws(() => loadPathtraceLayersForTsl(linkDir, 0), err => err.code === 'security.path-escape');
    assert.throws(() => loadPathtraceLayersForTsl(linkDir, 0, { rootDir: safeRoot }), err => err.code === 'security.path-escape');
    assert.throws(() => writeLayeredFrameBundle(linkDir, syn), err => err.code === 'security.path-escape');
    assert.throws(() => writeLayeredFrameBundle(path.join(linkDir, 'nested'), syn), err => err.code === 'security.path-escape');

    // 4. 目录内通道文件与 meta.json 符号链接逃逸（读与写双向拦）
    const secretFile = path.join(outsideDir, 'secret.png');
    fs.copyFileSync(path.join(validBundle, '000000.depth.png'), secretFile);
    const symFileDir = path.join(safeRoot, 'sym-file');
    writeLayeredFrameBundle(symFileDir, syn);
    fs.unlinkSync(path.join(symFileDir, '000000.depth.png'));
    fs.symlinkSync(secretFile, path.join(symFileDir, '000000.depth.png'));
    assert.throws(() => loadPathtraceLayersForTsl(symFileDir, 0), err => err.code === 'security.path-escape');
    assert.throws(() => writeLayeredFrameBundle(symFileDir, syn), err => err.code === 'security.path-escape');

    const symMetaDir = path.join(safeRoot, 'sym-meta');
    writeLayeredFrameBundle(symMetaDir, syn);
    const outsideMeta = path.join(outsideDir, 'outside-meta.json');
    fs.copyFileSync(path.join(symMetaDir, 'meta.json'), outsideMeta);
    fs.unlinkSync(path.join(symMetaDir, 'meta.json'));
    fs.symlinkSync(outsideMeta, path.join(symMetaDir, 'meta.json'));
    assert.throws(() => loadPathtraceLayersForTsl(symMetaDir, 0), err => err.code === 'security.path-escape');
    assert.throws(() => writeLayeredFrameBundle(symMetaDir, syn), err => err.code === 'security.path-escape');

    // 悬空符号链接写入拦截
    const danglingDir = path.join(safeRoot, 'dangling');
    fs.mkdirSync(danglingDir, { recursive: true });
    fs.symlinkSync(path.join(outsideDir, 'never-create.json'), path.join(danglingDir, 'meta.json'));
    assert.throws(() => writeLayeredFrameBundle(danglingDir, syn), err => err.code === 'security.path-escape');
    assert.equal(fs.existsSync(path.join(outsideDir, 'never-create.json')), false, '不得经由悬空符号链接在目录外创建文件');

    // 5. 畸形 JSON 与原型污染 meta.json（顶层 __proto__、嵌套 constructor/prototype）
    const malformedDir = path.join(safeRoot, 'malformed-json');
    writeLayeredFrameBundle(malformedDir, syn);
    fs.writeFileSync(path.join(malformedDir, 'meta.json'), '{not-valid-json');
    assert.throws(() => loadPathtraceLayersForTsl(malformedDir, 0), err => err.code === 'contract.pathtrace-layers-manifest');

    const protoPayloads = [
      `{"__proto__":{"polluted":true},"format":"${LAYER_BRIDGE_FORMAT}","width":16,"height":12,"frames":[{"index":0,"depth_unit_m":0.001}]}`,
      `{"format":"${LAYER_BRIDGE_FORMAT}","width":16,"height":12,"frames":[{"index":0,"depth_unit_m":0.001,"constructor":{"prototype":{"polluted":true}}}]}`,
      `{"format":"${LAYER_BRIDGE_FORMAT}","width":16,"height":12,"frames":[{"index":0,"depth_unit_m":0.001,"sha256":{"__proto__":{"polluted":true}}}]}`,
    ];
    for (const payload of protoPayloads) {
      fs.writeFileSync(path.join(malformedDir, 'meta.json'), payload);
      assert.throws(() => loadPathtraceLayersForTsl(malformedDir, 0), err => err.code === 'contract.pathtrace-layers-manifest');
      assert.throws(() => validateLayeredManifest(JSON.parse(payload)), err => err.code === 'contract.pathtrace-layers-manifest');
      assert.equal(({}).polluted, undefined, '全局 Object.prototype 不得被污染');
    }

    // 6. 其他畸形 manifest 结构（错误 format、空 frames、重复帧号、残缺 sha256、自定义原型对象）
    assert.throws(() => validateLayeredManifest({ format: 'wrong/1.0', width: 8, height: 8, frames: [{ index: 0, depth_unit_m: 0.001 }] }), err => err.code === 'contract.pathtrace-layers-manifest');
    assert.throws(() => validateLayeredManifest({ format: LAYER_BRIDGE_FORMAT, width: 8, height: 8, frames: [] }), err => err.code === 'contract.pathtrace-layers-manifest');
    assert.throws(() => validateLayeredManifest({ format: LAYER_BRIDGE_FORMAT, width: 8, height: 8, frames: [{ index: 0, depth_unit_m: 0.001 }, { index: 0, depth_unit_m: 0.001 }] }), err => err.code === 'contract.pathtrace-layers-manifest');
    assert.throws(() => validateLayeredManifest({ format: LAYER_BRIDGE_FORMAT, width: 8, height: 8, frames: [{ index: 0, depth_unit_m: 0.001, sha256: null }] }), err => err.code === 'contract.pathtrace-layers-manifest');
    assert.throws(() => validateLayeredManifest({ format: LAYER_BRIDGE_FORMAT, width: 8, height: 8, frames: [{ index: 0, depth_unit_m: 0.001, sha256: { color: 'a'.repeat(64) } }] }), err => err.code === 'contract.pathtrace-layers-manifest');
    class CustomManifest { constructor() { this.format = LAYER_BRIDGE_FORMAT; this.width = 8; this.height = 8; this.frames = [{ index: 0, depth_unit_m: 0.001 }]; } }
    assert.throws(() => validateLayeredManifest(new CustomManifest()), err => err.code === 'contract.pathtrace-layers-manifest');
  });
});
