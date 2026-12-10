import assert from 'node:assert/strict';
import { test } from 'node:test';

import { flatBackdropOutput } from './tsl/backdrop.mjs';
import {
  buildEdgeTileReduction, computeInkPadRadius, computeInkTilePad, evaluateDistanceFadeCpu,
  evaluateInkStrokeBruteForce, evaluateInkStrokeTilePruned, remapPerspectiveDepthCpu,
  resolveScaleAwareDepthConfig, selectInkTileSize,
} from './tsl/ink.mjs';
import { kuwaharaTaps, shouldKuwaharaEarlyOut } from './tsl/kuwahara.mjs';
import {
  MATERIAL_FLAGS, MRT_ATTACHMENTS, WEBGPU_MAX_COLOR_BYTES_PER_SAMPLE, computeMrtBytesPerSample,
  evaluateInkIdUniform, evaluatePassMaskWeights,
} from './tsl/mrt-pass.mjs';
import {
  LAYER_DEBUG_OVERLAY, LAYER_HIDDEN_PROXY, LAYER_SCENE, RENDER_LAYERS, PostProcessingResources,
  configureCameraLayers, createPostProcessingResources, isDiagnosticDebugMode, resolveDebugMode,
} from './tsl/resources.mjs';

test('单遍 4 附件 MRT 每采样 28 B，不超 WebGPU 32 B 基线', () => {
  assert.equal(WEBGPU_MAX_COLOR_BYTES_PER_SAMPLE, 32);
  assert.equal(MRT_ATTACHMENTS.length, 4);
  assert.equal(MRT_ATTACHMENTS.reduce((n, a) => n + a.bytesPerSample, 0), 28);
  assert.equal(computeMrtBytesPerSample(), 28);
  assert.equal(computeMrtBytesPerSample({ normalFormat: 'rgba8' }), 24);
  assert.throws(() => computeMrtBytesPerSample({ normalFormat: 'rgb8' }), RangeError);
});

test('MATERIAL_FLAGS 位掩码与 passMask / inkId 权重求值', () => {
  assert.equal(MATERIAL_FLAGS.SKIP_INK, 1);
  assert.equal(MATERIAL_FLAGS.SKIP_BLOOM, 2);
  assert.equal(MATERIAL_FLAGS.UNLIT, 4);
  assert.equal(MATERIAL_FLAGS.PROTECT_KUWAHARA, 8);
  const mat = (flags) => ({ userData: { beimingFlags: flags } });
  assert.deepEqual(evaluatePassMaskWeights(mat(0)), [1, 1, 0]);
  const masked = MATERIAL_FLAGS.UNLIT | MATERIAL_FLAGS.SKIP_BLOOM | MATERIAL_FLAGS.PROTECT_KUWAHARA;
  assert.deepEqual(evaluatePassMaskWeights(mat(masked)), [0, 0, 1]);
  const ids = new Map();
  const obj = {};
  ids.set(obj, { baseId: 7, perInstance: 3, widthMul: 2, alpha: 0.5 });
  assert.deepEqual(evaluateInkIdUniform(obj, mat(0), (o) => ids.get(o)), [7, 3, 2, 0.5]);
  assert.deepEqual(evaluateInkIdUniform(obj, mat(MATERIAL_FLAGS.SKIP_INK), (o) => ids.get(o)), [0, 0, 0, 0]);
});

test('Kuwahara 8 扇区采样表与首行零漂移早退条件', () => {
  for (const KR of [2, 3, 5, 10]) {
    const { taps, W } = kuwaharaTaps(KR);
    assert.ok(taps.length > 0);
    assert.equal(W.length, 8);
    for (const t of taps) {
      assert.ok(Math.abs(t.i) <= KR && Math.abs(t.j) <= KR);
      assert.equal(t.w.length, 8);
      assert.ok(t.w.every((x) => x >= 0));
    }
    assert.ok(W.every((w) => w > 0));
  }
  assert.throws(() => kuwaharaTaps(1), RangeError);
  assert.throws(() => kuwaharaTaps(11), RangeError);
  assert.equal(shouldKuwaharaEarlyOut({ alpha: 1, strength: 1 }), true);
  assert.equal(shouldKuwaharaEarlyOut({ alpha: 0.5, strength: 0 }), true);
  assert.equal(shouldKuwaharaEarlyOut({ alpha: 0.5, strength: 1, protectMask: 0.5 }), true);
  assert.equal(shouldKuwaharaEarlyOut({ alpha: 0.5, strength: 1, protectMask: 0.25 }), false);
});

test('自适应 8×8/16×16 粗块选择与镜头尺度深度重映射', () => {
  assert.equal(selectInkTileSize(1920, 1080), 8);
  assert.equal(selectInkTileSize(3840, 2160), 16);
  assert.equal(selectInkTileSize(7680, 4320), 16);
  assert.throws(() => selectInkTileSize(0, 10), RangeError);
  assert.equal(computeInkPadRadius(2, 0), 3);
  assert.equal(computeInkPadRadius(2, 1.3), 5);
  assert.equal(computeInkTilePad(2, 1.3, 1920, 1080), Math.ceil(computeInkPadRadius(2, 1.3) / 8));
  const cfg = resolveScaleAwareDepthConfig({ isPerspectiveCamera: true, near: 0.1, far: 100 });
  assert.equal(cfg.refNear, 0.1);
  assert.equal(cfg.refFar, 100);
  assert.ok(cfg.fadeStart < cfg.fadeEnd);
  assert.throws(() => resolveScaleAwareDepthConfig({ isPerspectiveCamera: true, near: 1, far: 0.5 }), RangeError);
  const prm = { near: 0.1, far: 100, refNear: 0.1, refFar: 100 };
  assert.equal(remapPerspectiveDepthCpu(-1, prm), 0);
  assert.equal(remapPerspectiveDepthCpu(2, prm), 1);
  assert.ok(remapPerspectiveDepthCpu(0.3, prm) < remapPerspectiveDepthCpu(0.6, prm));
  const scaled = remapPerspectiveDepthCpu(0, { near: 0.1, far: 100, refNear: 0.01, refFar: 10000 });
  assert.ok(scaled > 0 && scaled < 1);
  assert.equal(evaluateDistanceFadeCpu(0, { fadeStart: 10, fadeEnd: 20 }), 1);
  assert.equal(evaluateDistanceFadeCpu(20, { fadeStart: 10, fadeEnd: 20 }), 0);
});

test('粗块剪枝笔画与暴力扫描 IEEE-754 逐像素 0 误差', () => {
  const width = 24;
  const height = 16;
  const edgeStrength = new Float32Array(width * height);
  const edgeHalfWidth = new Float32Array(width * height);
  for (let y = 0; y < height; y++) {
    edgeStrength[y * width + (y * 2) % width] = 1;
    edgeHalfWidth[y * width + (y * 2) % width] = 0.6;
    edgeStrength[y * width + (y * 2 + 1) % width] = 1;
    edgeHalfWidth[y * width + (y * 2 + 1) % width] = 0.6;
  }
  assert.equal(buildEdgeTileReduction(edgeStrength, edgeHalfWidth, width, height).tileSize, 8);
  for (const [wobble, pressure] of [[0, 0], [1.3, 0.4]]) {
    const opts = { width, height, edgeStrength, edgeHalfWidth, sr: 2, wobble, pressure, seed: 42 };
    const brute = evaluateInkStrokeBruteForce(opts);
    const pruned = evaluateInkStrokeTilePruned(opts);
    for (let i = 0; i < brute.coverage.length; i++) {
      assert.equal(pruned.coverage[i], brute.coverage[i], `像素 ${i} 覆盖不一致`);
    }
    assert.equal(pruned.stats.totalTiles, pruned.stats.activeTiles + pruned.stats.skippedTiles);
    assert.ok(pruned.stats.tapsChecked <= brute.stats.tapsChecked);
  }
});

test('3 层渲染通道隔离与 debug 0..15 Fail-Closed 解析', () => {
  assert.equal(RENDER_LAYERS.SCENE, LAYER_SCENE);
  assert.equal(RENDER_LAYERS.DEBUG_OVERLAY, LAYER_DEBUG_OVERLAY);
  assert.equal(RENDER_LAYERS.HIDDEN_PROXY, LAYER_HIDDEN_PROXY);
  const enabled = new Set();
  const cam = { layers: { disableAll: () => enabled.clear(), enable: (i) => enabled.add(i) } };
  configureCameraLayers(cam);
  assert.deepEqual([...enabled], [LAYER_SCENE]);
  configureCameraLayers(cam, { includeDebugOverlay: true, includeHiddenProxy: true });
  assert.deepEqual([...enabled].sort(), [LAYER_SCENE, LAYER_DEBUG_OVERLAY, LAYER_HIDDEN_PROXY]);
  assert.equal(resolveDebugMode(), 0);
  assert.equal(resolveDebugMode('zebra'), 10);
  assert.equal(resolveDebugMode('seam'), 15);
  assert.equal(resolveDebugMode(null), 0);
  assert.throws(() => resolveDebugMode(16), RangeError);
  assert.throws(() => resolveDebugMode('bogus'), RangeError);
  assert.equal(isDiagnosticDebugMode(9), false);
  assert.equal(isDiagnosticDebugMode(10), true);
  assert.equal(isDiagnosticDebugMode('clay'), true);
});

test('LIFO 资源回收：逆序释放、去重且单个抛错不阻断后续', () => {
  const order = [];
  const p = new PostProcessingResources();
  const a = { dispose: () => order.push('a') };
  const b = { dispose: () => order.push('b') };
  const c = { destroy: () => order.push('c') };
  p.track(a);
  p.track(b);
  p.track(c);
  assert.equal(p.track(a), a);
  assert.equal(p.size, 3);
  p.dispose();
  assert.deepEqual(order, ['c', 'b', 'a']);
  assert.equal(p.disposed, true);
  assert.throws(() => p.track({ dispose: () => {} }), /已释放/);
  const err = new PostProcessingResources();
  err.track({ dispose: () => order.push('ok') });
  err.track({ dispose: () => { order.push('boom'); throw new Error('boom'); } });
  assert.throws(() => err.dispose(), /boom/);
  assert.deepEqual(order, ['c', 'b', 'a', 'boom', 'ok']);
});

test('诊断 MRT 懒分配：debug < 10 不分配，debug >= 10 仅一次并缓存', () => {
  const p = createPostProcessingResources();
  let factoryCalled = 0;
  assert.equal(p.ensureDiagnosticMrt(9, () => { factoryCalled++; return {}; }), null);
  assert.equal(factoryCalled, 0);
  const mrt = { dispose: () => {} };
  assert.equal(p.ensureDiagnosticMrt(10, () => { factoryCalled++; return mrt; }), mrt);
  assert.equal(factoryCalled, 1);
  assert.equal(p.ensureDiagnosticMrt(12, () => { factoryCalled++; return {}; }), mrt);
  assert.equal(factoryCalled, 1);
  assert.equal(p.diagnosticMrt, mrt);
  assert.equal(p.size, 1);
  p.dispose();
  let callsAfterDispose = 0;
  assert.throws(() => p.ensureDiagnosticMrt(10, () => { callsAfterDispose++; return {}; }), /已释放/);
  assert.equal(callsAfterDispose, 0);
});

test('flatBackdropOutput 无 THREE/TSL 或缺节点时 Fail-Closed', () => {
  assert.throws(() => flatBackdropOutput({}, {}), TypeError);
  assert.throws(() => flatBackdropOutput({ THREE: {}, TSL: {} }, {}), /background/);
});
