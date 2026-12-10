// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import * as THREE from 'three-webgpu/webgpu';
import * as TSL from 'three-webgpu/tsl';
import { flatBackdropOutput } from './tsl/backdrop.mjs';
import {
  computeInkPadRadius,
  computeInkTilePad,
  createEdgeDepthSampler,
  evaluateDistanceFadeCpu,
  evaluateInkStrokeBruteForce,
  evaluateInkStrokeTilePruned,
  remapPerspectiveDepthCpu,
  resolveScaleAwareDepthConfig,
  selectInkTileSize,
} from './tsl/ink.mjs';
import { createKuwaharaNode, kuwaharaTaps, shouldKuwaharaEarlyOut } from './tsl/kuwahara.mjs';
import {
  MATERIAL_FLAGS,
  MRT_ATTACHMENTS,
  WEBGPU_MAX_COLOR_BYTES_PER_SAMPLE,
  computeMrtBytesPerSample,
  createMrtRenderTarget,
  createScenePassMrt,
  evaluateInkIdUniform,
  evaluatePassMaskWeights,
} from './tsl/mrt-pass.mjs';
import {
  DEBUG_MODES,
  LAYER_DEBUG_OVERLAY,
  LAYER_HIDDEN_PROXY,
  LAYER_SCENE,
  PostProcessingResources,
  configureCameraLayers,
  isDiagnosticDebugMode,
  resolveDebugMode,
} from './tsl/resources.mjs';

test('E4-2: 单遍 28 B/sample MRT、MATERIAL_FLAGS 与 RT1-RT3 MaterialBlending', () => {
  assert.deepEqual(MATERIAL_FLAGS, {
    SKIP_INK: 1,
    SKIP_BLOOM: 2,
    UNLIT: 4,
    PROTECT_KUWAHARA: 8,
  });
  assert.equal(MRT_ATTACHMENTS.length, 4);
  assert.equal(computeMrtBytesPerSample({ normalFormat: 'rgba16f' }), 28);
  assert.equal(computeMrtBytesPerSample({ normalFormat: 'rgba8' }), 24);
  assert.ok(computeMrtBytesPerSample() <= WEBGPU_MAX_COLOR_BYTES_PER_SAMPLE);

  const skipInkMat = { userData: { beimingFlags: MATERIAL_FLAGS.SKIP_INK | MATERIAL_FLAGS.SKIP_BLOOM } };
  const solidMat = { userData: { beimingFlags: MATERIAL_FLAGS.UNLIT | MATERIAL_FLAGS.PROTECT_KUWAHARA } };
  assert.deepEqual(evaluateInkIdUniform({}, skipInkMat, () => ({ baseId: 5, perInstance: 1, widthMul: 2, alpha: 1 })), [0, 0, 0, 0]);
  assert.deepEqual(evaluateInkIdUniform({}, solidMat, () => ({ baseId: 5, perInstance: 1, widthMul: 2, alpha: 0.8 })), [5, 1, 2, 0.8]);
  assert.deepEqual(evaluatePassMaskWeights(skipInkMat), [1, 0, 0]);
  assert.deepEqual(evaluatePassMaskWeights(solidMat), [0, 1, 1]);

  // 真实 three-webgpu@0.187 校验 BlendMode(MaterialBlending) 与 4 附件布局
  const mrtNode = createScenePassMrt({ THREE, TSL }, () => ({ baseId: 1, perInstance: 0, widthMul: 1, alpha: 1 }));
  const normalAlpha = mrtNode.get('normal').nodes.at(-1);
  assert.equal(normalAlpha.op, '*');
  assert.equal(normalAlpha.bNode, TSL.diffuseColor.a);
  const mask = normalAlpha.aNode.node;
  assert.equal(normalAlpha.aNode.components, 'w');
  mask.update({ material: skipInkMat });
  assert.equal(mask.value.w, 0);
  mask.update({ material: solidMat });
  assert.equal(mask.value.w, 1);
  assert.equal(mrtNode.get('passMask').nodes.at(-1), TSL.diffuseColor.a);
  assert.equal(mrtNode.getBlendMode('inkId')?.blending, THREE.MaterialBlending);
  assert.equal(mrtNode.getBlendMode('normal')?.blending, THREE.MaterialBlending);
  assert.equal(mrtNode.getBlendMode('passMask')?.blending, THREE.MaterialBlending);

  const rt = createMrtRenderTarget(THREE, 64, 32, { normalFormat: 'rgba8' });
  try {
    assert.equal(rt.textures.length, 4);
    assert.deepEqual(rt.textures.map((t) => t.name), ['output', 'inkId', 'normal', 'passMask']);
    assert.equal(rt.userData.bytesPerSample, 24);
    assert.equal(rt.textures[1].minFilter, THREE.NearestFilter);
    assert.equal(rt.textures[2].type, THREE.UnsignedByteType);
    assert.equal(rt.textures[3].type, THREE.UnsignedByteType);
  } finally {
    rt.depthTexture?.dispose();
    rt.dispose();
  }
});

test('E4-3 F2 尺度化深度采样: 微距 0.01m 与大景 10,000m 动态参数化，零硬编码建筑米制', () => {
  const inkSrc = readFileSync(new URL('./tsl/ink.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(inkSrc, /\b(?:150|350)\b/, 'ink.mjs 不得硬编码建筑远景淡出 150-350 m');
  assert.doesNotMatch(inkSrc, /0\.1\s*,\s*1000/, 'ink.mjs 不得硬编码建筑视锥 0.1/1000');

  // 微距 0.01 m 镜头：near=0.001, far=0.2
  const macroCam = new THREE.PerspectiveCamera(45, 16 / 9, 0.001, 0.2);
  const macroCfg = resolveScaleAwareDepthConfig(macroCam, { refNear: 0.002, refFar: 0.1, fadeStart: 0.01, fadeEnd: 0.08 });
  assert.equal(macroCfg.refNear, 0.002);
  assert.equal(macroCfg.refFar, 0.1);
  assert.equal(evaluateDistanceFadeCpu(0.005, macroCfg), 1);
  assert.ok(evaluateDistanceFadeCpu(0.045, macroCfg) > 0 && evaluateDistanceFadeCpu(0.045, macroCfg) < 1);
  assert.equal(evaluateDistanceFadeCpu(0.1, macroCfg), 0);
  const macroDepthNear = remapPerspectiveDepthCpu(0.2, { near: 0.001, far: 0.2, refNear: 0.002, refFar: 0.1 });
  const macroDepthFar = remapPerspectiveDepthCpu(0.95, { near: 0.001, far: 0.2, refNear: 0.002, refFar: 0.1 });
  assert.ok(macroDepthFar > macroDepthNear && macroDepthNear >= 0 && macroDepthFar <= 1);

  // 万米大景 10,000 m 镜头：near=10, far=50_000
  const vistaCam = new THREE.PerspectiveCamera(45, 16 / 9, 10, 50_000);
  const vistaCfg = resolveScaleAwareDepthConfig(vistaCam, { refNear: 20, refFar: 20_000, fadeStart: 5_000, fadeEnd: 15_000 });
  assert.equal(evaluateDistanceFadeCpu(1_000, vistaCfg), 1);
  assert.ok(evaluateDistanceFadeCpu(10_000, vistaCfg) > 0.4 && evaluateDistanceFadeCpu(10_000, vistaCfg) < 0.6);
  assert.equal(evaluateDistanceFadeCpu(20_000, vistaCfg), 0);

  // TSL 节点构造对透视与正交相机均正常
  const dummyTex = TSL.texture(new THREE.DataTexture(new Float32Array([0.5]), 1, 1, THREE.RedFormat, THREE.FloatType));
  const samplerMacro = createEdgeDepthSampler(TSL, dummyTex, macroCam, { refNear: 0.002, refFar: 0.1 });
  assert.equal(samplerMacro.uniforms.uRefNear.value, 0.002);
  assert.equal(samplerMacro.uniforms.uRefFar.value, 0.1);
  assert.ok(samplerMacro.sample(TSL.uv()));

  const orthoCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 10);
  const samplerOrtho = createEdgeDepthSampler(TSL, dummyTex, orthoCam);
  assert.equal(samplerOrtho.uniforms, null);
});

test('E4-3 自适应 8x8 / 16x16 零漂移粗块剪枝: 与暴力扫描 IEEE-754 逐像素 0 误差且跳过 >=85% 空块', () => {
  assert.equal(selectInkTileSize(1920, 1080), 8);
  assert.equal(selectInkTileSize(2560, 1440), 8);
  assert.equal(selectInkTileSize(3840, 2160), 16);
  assert.equal(selectInkTileSize(4096, 1716), 16);
  assert.equal(computeInkPadRadius(4, 1.6), 4 + Math.ceil(1.3 * 1.6 + 0.5));
  assert.equal(computeInkTilePad(4, 1.6, 3840, 2160), Math.ceil((4 + Math.ceil(1.3 * 1.6 + 0.5)) / 16));

  // 在 256x256 稀疏边缘图上分别用 TILE=8 与 TILE=16 验证 IEEE-754 0 误差 + >=85% 空块跳过
  const width = 256;
  const height = 256;
  const edgeStrength = new Float32Array(width * height);
  const edgeHalfWidth = new Float32Array(width * height);
  // 画一个位于画幅中央的小轮廓框（~0.1% 边缘像素）
  for (let x = 118; x <= 137; x++) {
    for (const y of [118, 137]) {
      edgeStrength[y * width + x] = 0.85;
      edgeHalfWidth[y * width + x] = 2.25;
    }
  }
  for (let y = 118; y <= 137; y++) {
    for (const x of [118, 137]) {
      edgeStrength[y * width + x] = 1.0;
      edgeHalfWidth[y * width + x] = 1.75;
    }
  }

  const params = { width, height, edgeStrength, edgeHalfWidth, sr: 4, wobble: 1.8, warp: 40, pressure: 0.25, seed: 17 };
  const brute = evaluateInkStrokeBruteForce(params);

  for (const tileSize of [8, 16]) {
    const pruned = evaluateInkStrokeTilePruned({ ...params, tileSize });
    let maxErr = 0;
    let nonZeroPixels = 0;
    for (let i = 0; i < brute.coverage.length; i++) {
      const a = brute.coverage[i];
      const b = pruned.coverage[i];
      if (a > 0) nonZeroPixels++;
      const err = Math.abs(a - b);
      if (err > maxErr) maxErr = err;
      assert.equal(b, a, `TILE=${tileSize} 像素 ${i} 出现漂移：got ${b}, want ${a}`);
    }
    assert.equal(maxErr, 0, `TILE=${tileSize} 必须与暴力扫描逐像素 IEEE-754 0 误差`);
    assert.ok(nonZeroPixels > 50, '场景应包含有效非零笔画像素');
    assert.ok(
      pruned.stats.skipRatio >= 0.85,
      `TILE=${tileSize} 稀疏背景应跳过 >=85% 块，实际跳过 ${(pruned.stats.skipRatio * 100).toFixed(1)}%`,
    );
    assert.ok(pruned.stats.tapsChecked < brute.stats.tapsChecked * 0.1, '块剪枝采样次数应大幅低于暴力扫描');
  }
});

test('E4-4 / Kuwahara 早退 / flatBackdropOutput: 节点构造与早退谓词正确', () => {
  assert.equal(shouldKuwaharaEarlyOut({ alpha: 1.0, strength: 1.0, protectMask: 0 }), true);
  assert.equal(shouldKuwaharaEarlyOut({ alpha: 0.0, strength: 0.0, protectMask: 0 }), true);
  assert.equal(shouldKuwaharaEarlyOut({ alpha: 0.0, strength: 0.8, protectMask: 0.5 }), true);
  assert.equal(shouldKuwaharaEarlyOut({ alpha: 0.2, strength: 0.8, protectMask: 0.1 }), false);
  assert.ok(kuwaharaTaps(3).taps.length > 0);
  assert.throws(() => kuwaharaTaps(1), RangeError);

  const dummy = TSL.texture(new THREE.DataTexture(new Uint8Array([0, 0, 0, 255]), 1, 1));
  const kuwaNode = createKuwaharaNode(TSL, {
    input: dummy,
    KR: 2,
    radius: TSL.uniform(2),
    q: TSL.uniform(8),
    strength: TSL.uniform(1),
    texel: TSL.uniform(new THREE.Vector2(1 / 64, 1 / 64)),
    passMask: dummy,
  });
  assert.ok(kuwaNode);

  // 验证 flatBackdropOutput 对背景用 NoToneMapping、对前景用指定 toneMapping
  const calls = [];
  const mockTsl = {
    renderOutput(node, toneMapping, colorSpace) {
      calls.push({ node, toneMapping, colorSpace });
      return { rgb: { node, toneMapping } };
    },
    vec4: (v, a) => ({ v, a }),
    mix: (bg, fg, alpha) => ({ bg, fg, alpha }),
  };
  const out = flatBackdropOutput(
    { THREE, TSL: mockTsl },
    { background: 'BG', foreground: 'FG', alpha: 'A', toneMapping: THREE.ACESFilmicToneMapping, outputColorSpace: THREE.SRGBColorSpace },
  );
  assert.equal(calls.length, 2);
  assert.equal(calls[0].toneMapping, THREE.NoToneMapping);
  assert.equal(calls[1].toneMapping, THREE.ACESFilmicToneMapping);
  assert.equal(out.v.alpha, 'A');
});

test('E4-7: 3 层通道隔离、LIFO 逆序释放与 debug:0..15 懒分配诊断 MRT', () => {
  assert.deepEqual([LAYER_SCENE, LAYER_DEBUG_OVERLAY, LAYER_HIDDEN_PROXY], [0, 1, 2]);
  assert.equal(Object.keys(DEBUG_MODES).length, 16);
  assert.equal(resolveDebugMode('zebra'), 10);
  assert.equal(resolveDebugMode('seam'), 15);
  assert.equal(isDiagnosticDebugMode(9), false);
  assert.equal(isDiagnosticDebugMode(10), true);
  assert.equal(isDiagnosticDebugMode(15), true);
  assert.throws(() => resolveDebugMode(16), RangeError);

  const cam = new THREE.PerspectiveCamera();
  configureCameraLayers(cam);
  assert.equal(cam.layers.isEnabled(LAYER_SCENE), true);
  assert.equal(cam.layers.isEnabled(LAYER_DEBUG_OVERLAY), false);
  assert.equal(cam.layers.isEnabled(LAYER_HIDDEN_PROXY), false);
  configureCameraLayers(cam, { includeDebugOverlay: true });
  assert.equal(cam.layers.isEnabled(LAYER_DEBUG_OVERLAY), true);
  assert.equal(cam.layers.isEnabled(LAYER_HIDDEN_PROXY), false);

  const order = [];
  const res = new PostProcessingResources();
  res.track({ dispose: () => order.push('rt0') }, 'rt0');
  res.track({ dispose: () => order.push('mat1') }, 'mat1');
  res.track({ destroy: () => order.push('buf2') }, 'buf2');

  let diagAllocCount = 0;
  assert.equal(res.ensureDiagnosticMrt(6, () => { diagAllocCount++; return { dispose: () => {} }; }), null);
  assert.equal(diagAllocCount, 0, 'debug < 10 不得分配诊断 MRT');

  const diag = res.ensureDiagnosticMrt(12, () => {
    diagAllocCount++;
    return {
      depthTexture: { dispose: () => order.push('diag-depth') },
      dispose: () => order.push('diag-mrt'),
    };
  });
  assert.ok(diag);
  assert.equal(diagAllocCount, 1);
  // 重复调用复用同一个诊断 MRT
  assert.equal(res.ensureDiagnosticMrt(14, () => { diagAllocCount++; return {}; }), diag);
  assert.equal(diagAllocCount, 1);

  res.dispose();
  assert.deepEqual(order, ['diag-mrt', 'diag-depth', 'buf2', 'mat1', 'rt0'], '必须严格按 LIFO 逆序释放');
  assert.equal(res.disposed, true);
  // 幂等二次 dispose
  res.dispose();
  assert.equal(order.length, 5);
});
