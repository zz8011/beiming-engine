// 光栅求法三道门规范、机读阈值表与纯函数判定器的正反对照单测。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_M4_GATES,
  GATE1_VARIANTS_BY_SCENE,
  GATE_IDS,
  HARD_BOUNDS,
  RASTER_GATES,
  REQUIRED_NEGATIVE_CONTROLS,
  evaluateRasterGate,
  evaluateRasterSample,
  validateRasterGateConfig,
} from './raster-gate.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.join(HERE, '../..');
const M4_GATES = JSON.parse(fs.readFileSync(path.join(REPO, 'beiming/verify/gates-m4.json'), 'utf8'));
const R187_GOLDEN = JSON.parse(fs.readFileSync(path.join(REPO, 'engine/shade/r187-toon-regression.golden.json'), 'utf8'));

const clone = (o) => structuredClone(o);
const setAt = (obj, dotPath, value) => {
  const parts = dotPath.split('.');
  let cur = obj;
  for (let i = 0; i < parts.length - 1; i++) cur = cur[parts[i]];
  cur[parts.at(-1)] = value;
  return obj;
};

const G1_SCENES = Object.keys(GATE1_VARIANTS_BY_SCENE);
const G1_FRAMES = [0, 40, 73, 120, 200, 239];
const G3_STAGES = ['post.ao', 'particle.soft', 'post.bloom', 'post.volumetric', 'post.grade-cl', 'post.lens-fx'];

const mkGate1Sample = ({
  runs = 2, diffCount = 0,
  u = { psnrDb: 48.2, ssim: 0.996, diffGt5Pct: 0.05 },
  k = { psnrDb: 44.5, ssim: 0.994, diffGt5Pct: 0.18, inkMaskIou: 0.975 },
} = {}) => ({
  determinism: { runs, diffCount },
  unitScenes: G1_SCENES.map((scene) => ({
    scene,
    variants: GATE1_VARIANTS_BY_SCENE[scene].map((id) => ({ id, ...u })),
  })),
  keyframes: G1_FRAMES.map((frame) => ({ frame, ...k })),
});

const mkGate2Sample = ({
  width = 1920, height = 1080, fps = 24,
  channels = ['color', 'objectId', 'depth', 'normal'],
  modes = ['sequential', 'single', 'shuffled'],
  orderRunsDiffCount = 0,
  f = { psnrDb: 47.8, ssim: 0.996, diffGt5Pct: 0.06, bbox2dIou: 0.985, depthRelError: 0.00025, normalAngleRmsDeg: 0.35 },
  frameIds = Array.from({ length: 48 }, (_, i) => i),
} = {}) => ({
  width, height, fps, channels: [...channels],
  orderRuns: { modes: [...modes], diffCount: orderRunsDiffCount },
  frames: frameIds.map((frame) => ({ frame, ...f })),
});

const mkGate3Sample = ({
  stages = G3_STAGES,
  frameIds = [0, 12, 24],
  f = { psnrDb: 53.4, rmse: 0.0018, diffGe5Pct: 0.02, aoRmse: 0.0008, shaftRmse: 0.0011, hdrSceneRelError: 0.003, hdrFxRelError: 0.004 },
  semantic = { peakPositionRelError: 0.01, plumeLengthRelError: 0.04, bloomRadiusRelError: 0.06, fireVigorRelError: 0.08 },
} = {}) => ({
  stages: [...stages],
  frames: frameIds.map((frame) => ({ frame, ...f })),
  semantic: { ...semantic },
});

const GOOD_G1 = mkGate1Sample();
const EXACT_G1 = mkGate1Sample({
  u: { psnrDb: 45, ssim: 0.992, diffGt5Pct: 0.2 },
  k: { psnrDb: 42, ssim: 0.99, diffGt5Pct: 0.5, inkMaskIou: 0.95 },
});
const NEG_G1 = {
  'disable-ink': mkGate1Sample({ k: { psnrDb: 36.1, ssim: 0.962, diffGt5Pct: 2.8, inkMaskIou: 0.12 } }),
  'disable-kuwahara': mkGate1Sample({ k: { psnrDb: 38.4, ssim: 0.978, diffGt5Pct: 1.4, inkMaskIou: 0.92 } }),
  'shift-step1-0.15': mkGate1Sample({ u: { psnrDb: 31.5, ssim: 0.955, diffGt5Pct: 4.5 } }),
};

const GOOD_G2 = mkGate2Sample();
const EXACT_G2 = mkGate2Sample({
  f: { psnrDb: 45, ssim: 0.992, diffGt5Pct: 0.2, bbox2dIou: 0.95, depthRelError: 0.001, normalAngleRmsDeg: 1.0 },
});
const NEG_G2 = {
  'freeze-bind-pose': mkGate2Sample({ f: { psnrDb: 22.3, ssim: 0.84, diffGt5Pct: 18.5, bbox2dIou: 0.61, depthRelError: 0.085, normalAngleRmsDeg: 16.4 } }),
  'skip-skinning-aux-or-shadow': mkGate2Sample({ f: { psnrDb: 46.5, ssim: 0.994, diffGt5Pct: 0.1, bbox2dIou: 0.72, depthRelError: 0.042, normalAngleRmsDeg: 11.2 } }),
};

const GOOD_G3 = mkGate3Sample();
const EXACT_G3 = mkGate3Sample({
  f: { psnrDb: 50, rmse: 0.00316228, diffGe5Pct: 0.1, aoRmse: 0.002, shaftRmse: 0.003, hdrSceneRelError: 0.01, hdrFxRelError: 0.01 },
  semantic: { peakPositionRelError: 0.03, plumeLengthRelError: 0.1, bloomRadiusRelError: 0.15, fireVigorRelError: 0.2 },
});
const NEG_G3 = {
  'ablate-post-ao': mkGate3Sample({ f: { psnrDb: 41.2, rmse: 0.0087, diffGe5Pct: 1.2, aoRmse: 0.095, shaftRmse: 0.0011, hdrSceneRelError: 0.003, hdrFxRelError: 0.004 } }),
  'ablate-particle-soft': mkGate3Sample({ f: { psnrDb: 43.0, rmse: 0.0071, diffGe5Pct: 0.85, aoRmse: 0.0008, shaftRmse: 0.0011, hdrSceneRelError: 0.003, hdrFxRelError: 0.004 }, semantic: { peakPositionRelError: 0.01, plumeLengthRelError: 0.04, bloomRadiusRelError: 0.06, fireVigorRelError: 0.34 } }),
  'ablate-post-bloom': mkGate3Sample({ f: { psnrDb: 38.5, rmse: 0.0119, diffGe5Pct: 3.1, aoRmse: 0.0008, shaftRmse: 0.0011, hdrSceneRelError: 0.003, hdrFxRelError: 0.004 }, semantic: { peakPositionRelError: 0.01, plumeLengthRelError: 0.04, bloomRadiusRelError: 0.62, fireVigorRelError: 0.08 } }),
  'ablate-post-volumetric': mkGate3Sample({ f: { psnrDb: 40.4, rmse: 0.0095, diffGe5Pct: 1.9, aoRmse: 0.0008, shaftRmse: 0.088, hdrSceneRelError: 0.003, hdrFxRelError: 0.004 } }),
  'ablate-post-grade-cl': mkGate3Sample({ f: { psnrDb: 29.8, rmse: 0.0324, diffGe5Pct: 14.2, aoRmse: 0.0008, shaftRmse: 0.0011, hdrSceneRelError: 0.003, hdrFxRelError: 0.004 } }),
  'ablate-post-lens-fx': mkGate3Sample({ f: { psnrDb: 44.1, rmse: 0.0062, diffGe5Pct: 0.65, aoRmse: 0.0008, shaftRmse: 0.0011, hdrSceneRelError: 0.003, hdrFxRelError: 0.18 } }),
  'zero-depth-texture': mkGate3Sample({ f: { psnrDb: 34.6, rmse: 0.0186, diffGe5Pct: 6.4, aoRmse: 0.14, shaftRmse: 0.12, hdrSceneRelError: 0.004, hdrFxRelError: 0.21 } }),
};

const SUB_G1 = { ...GOOD_G1, negativeControls: NEG_G1 };
const SUB_G2 = { ...GOOD_G2, negativeControls: NEG_G2 };
const SUB_G3 = { ...GOOD_G3, negativeControls: NEG_G3 };

test('仓库现存 raster-gate.json 与 gates-m4.json、r187-toon-regression.golden.json 严格对齐且深冻结', () => {
  assert.deepEqual(validateRasterGateConfig(RASTER_GATES, M4_GATES), { ok: true, errors: [] });
  assert.deepEqual(validateRasterGateConfig(RASTER_GATES), { ok: true, errors: [] });
  assert.deepEqual(DEFAULT_M4_GATES, M4_GATES);
  assert.deepEqual(GATE_IDS, ['gate1', 'gate2', 'gate3']);

  // Gate 1 4 场景 × 16 变体清单与仓内 r187-toon-regression.golden.json 完全一致
  const vbs = RASTER_GATES.gates.gate1.targets.unitScenes.variantsByScene;
  assert.deepEqual(Object.keys(vbs), Object.keys(R187_GOLDEN.thumbs));
  const flatVariants = Object.values(vbs).flat();
  assert.equal(flatVariants.length, 16);
  assert.deepEqual([...flatVariants].sort(), Object.keys(R187_GOLDEN.shaders).sort());

  // Gate 3 锚定值与仓内 gates-m4.json 完全一致
  const g3 = RASTER_GATES.gates.gate3.thresholds;
  assert.equal(g3.finalSrgb.psnrMinDb, M4_GATES.stepping_stone_1_post_chain.finalSrgbPsnrMinDb);
  assert.equal(g3.finalSrgb.rmseMax, M4_GATES.stepping_stone_1_post_chain.finalSrgbRmseMax);
  assert.equal(g3.finalSrgb.diffGe5PctMax, M4_GATES.stepping_stone_1_post_chain.finalSrgbDiffGe5PxRatioMaxPct);
  assert.equal(g3.semantic.peakPositionMaxRelError, M4_GATES.full_shot_fire_breath.peakPositionMaxRelError);
  assert.equal(g3.semantic.plumeLengthMaxRelError, M4_GATES.full_shot_fire_breath.plumeLengthMaxRelError);
  assert.equal(g3.semantic.bloomRadiusMaxRelError, M4_GATES.full_shot_fire_breath.bloomRadiusMaxRelError);
  assert.equal(g3.semantic.fireVigorMaxRelError, M4_GATES.full_shot_fire_breath.fireVigorMaxRelError);

  for (const rel of [
    RASTER_GATES.spec, RASTER_GATES.anchorM4Gates, RASTER_GATES.signoffPolicy,
    RASTER_GATES.gates.gate1.targets.unitScenes.scene, RASTER_GATES.gates.gate1.targets.unitScenes.golden,
    RASTER_GATES.gates.gate1.targets.keyframes.baseline, RASTER_GATES.gates.gate1.targets.keyframes.policy,
    RASTER_GATES.gates.gate3.targets.pipeline, RASTER_GATES.gates.gate3.targets.lock,
  ]) {
    assert.ok(fs.existsSync(path.join(REPO, rel)), `引用文件缺失: ${rel}`);
  }

  assert.throws(() => { RASTER_GATES.gates.gate3.thresholds.finalSrgb.psnrMinDb = 30; }, TypeError);
  assert.throws(() => { HARD_BOUNDS.gate3['finalSrgb.psnrMinDb'][0] = 10; }, TypeError);
  assert.throws(() => { DEFAULT_M4_GATES.stepping_stone_1_post_chain.finalSrgbPsnrMinDb = 10; }, TypeError);
});

test('正式验收入口 evaluateRasterGate 严禁自定义阈值或自定义锚点覆盖（防 52 dB / 44 dB 伪判红）', () => {
  // 1. 显式传锁死常量或省略均可正常通过
  assert.equal(evaluateRasterGate('gate3', SUB_G3).pass, true);
  assert.equal(evaluateRasterGate('gate3', SUB_G3, RASTER_GATES, DEFAULT_M4_GATES).pass, true);
  assert.equal(evaluateRasterGate('gate1', SUB_G1, undefined, undefined).pass, true);

  // 2. Gate 3：同时把自定义 cfg 与自定义 M4 锚点抬到 52 dB，企图把 51 dB 负对照伪判红 → 必须直接拒绝！
  const raisedG3Cfg = clone(RASTER_GATES);
  raisedG3Cfg.gates.gate3.thresholds.finalSrgb.psnrMinDb = 52;
  const raisedM4 = clone(M4_GATES);
  raisedM4.stepping_stone_1_post_chain.finalSrgbPsnrMinDb = 52;
  raisedM4.gates.stepping_stone_1_post_chain.finalSrgbPsnrMinDb = 52;
  const fakeNeg51 = mkGate3Sample({ f: { psnrDb: 51, rmse: 0.002, diffGe5Pct: 0.03, aoRmse: 0.0008, shaftRmse: 0.0011, hdrSceneRelError: 0.003, hdrFxRelError: 0.004 } });
  const fakeSubG3 = {
    ...mkGate3Sample({ f: { psnrDb: 54, rmse: 0.0015, diffGe5Pct: 0.01, aoRmse: 0.0008, shaftRmse: 0.0011, hdrSceneRelError: 0.003, hdrFxRelError: 0.004 } }),
    negativeControls: Object.fromEntries(REQUIRED_NEGATIVE_CONTROLS.gate3.map((id) => [id, clone(fakeNeg51)])),
  };
  const rG3 = evaluateRasterGate('gate3', fakeSubG3, raisedG3Cfg, raisedM4);
  assert.equal(rG3.pass, false);
  assert.match(rG3.failures.join('\n'), /禁止覆盖/);
  // 用默认仓库锚点评同样失败（51 dB 负对照未判红）
  assert.equal(evaluateRasterGate('gate3', fakeSubG3).pass, false);

  // 3. Gate 1：把关键帧门槛从 42 抬到 44 dB，企图把 43 dB 负对照伪判红 → 必须直接拒绝！
  const raisedG1Cfg = clone(RASTER_GATES);
  raisedG1Cfg.gates.gate1.thresholds.keyframes.psnrMinDb = 44;
  const fakeNeg43 = mkGate1Sample({ k: { psnrDb: 43, ssim: 0.994, diffGt5Pct: 0.18, inkMaskIou: 0.975 } });
  const fakeSubG1 = {
    ...mkGate1Sample({ k: { psnrDb: 46, ssim: 0.995, diffGt5Pct: 0.1, inkMaskIou: 0.98 } }),
    negativeControls: Object.fromEntries(REQUIRED_NEGATIVE_CONTROLS.gate1.map((id) => [id, clone(fakeNeg43)])),
  };
  const rG1 = evaluateRasterGate('gate1', fakeSubG1, raisedG1Cfg);
  assert.equal(rG1.pass, false);
  assert.match(rG1.failures.join('\n'), /禁止覆盖/);
  assert.equal(evaluateRasterGate('gate1', fakeSubG1).pass, false);

  // 4. 克隆体、null 覆盖或多余参数均拒绝
  assert.equal(evaluateRasterGate('gate1', SUB_G1, clone(RASTER_GATES)).pass, false);
  assert.equal(evaluateRasterGate('gate1', SUB_G1, RASTER_GATES, clone(DEFAULT_M4_GATES)).pass, false);
  assert.equal(evaluateRasterGate('gate1', SUB_G1, RASTER_GATES, null).pass, false);
  assert.equal(evaluateRasterGate('gate1', SUB_G1, RASTER_GATES, DEFAULT_M4_GATES, 'extra').pass, false);
});

test('配置校验：防篡改上下界、变体清单与 gates-m4.json 锚定', () => {
  const relaxed = clone(RASTER_GATES);
  relaxed.gates.gate3.thresholds.finalSrgb.psnrMinDb = 49.9;
  relaxed.safetyBounds.gate3['finalSrgb.psnrMinDb'] = [40, 100];
  const tamperedM4 = clone(M4_GATES);
  tamperedM4.stepping_stone_1_post_chain.finalSrgbPsnrMinDb = 49.9;
  tamperedM4.gates.stepping_stone_1_post_chain.finalSrgbPsnrMinDb = 49.9;
  const r1 = validateRasterGateConfig(relaxed, tamperedM4);
  assert.equal(r1.ok, false);
  assert.match(r1.errors.join('\n'), /超出硬性安全上下界/);
  assert.match(r1.errors.join('\n'), /放宽了硬性安全上下界/);

  // 诊断入口 evaluateRasterSample 校验自定义配置与仓库锚点一致
  const raised52 = clone(RASTER_GATES);
  raised52.gates.gate3.thresholds.finalSrgb.psnrMinDb = 52;
  assert.equal(evaluateRasterSample('gate3', GOOD_G3, raised52).pass, false);

  // 篡改 variantsByScene 必挂
  const badVbs = clone(RASTER_GATES);
  badVbs.gates.gate1.targets.unitScenes.variantsByScene['shadow-deform'].pop();
  assert.equal(validateRasterGateConfig(badVbs, M4_GATES).ok, false);

  // 缺 m4Gates 或 m4Gates 顶层与 nested 不一致必挂
  assert.equal(validateRasterGateConfig(RASTER_GATES, null).ok, false);
  const badM4 = clone(M4_GATES);
  badM4.gates.full_shot_fire_breath.fireVigorMaxRelError = 0.25;
  assert.equal(validateRasterGateConfig(RASTER_GATES, badM4).ok, false);

  // 逐项放宽三道门阈值必挂
  const relaxCases = [
    ['gate1', 'determinismDiffCountMax', 1], ['gate1', 'unitScenes.psnrMinDb', 44.9], ['gate1', 'unitScenes.ssimMin', 0.991], ['gate1', 'unitScenes.diffGt5PctMax', 0.21],
    ['gate1', 'keyframes.psnrMinDb', 41.9], ['gate1', 'keyframes.ssimMin', 0.989], ['gate1', 'keyframes.diffGt5PctMax', 0.51], ['gate1', 'keyframes.inkMaskIouMin', 0.949],
    ['gate2', 'color.psnrMinDb', 44.9], ['gate2', 'color.ssimMin', 0.991], ['gate2', 'color.diffGt5PctMax', 0.21],
    ['gate2', 'skinning.bbox2dIouMin', 0.949], ['gate2', 'skinning.depthRelErrorMax', 0.0011], ['gate2', 'skinning.normalAngleRmsDegMax', 1.01], ['gate2', 'orderRunsDiffCountMax', 1],
    ['gate3', 'finalSrgb.rmseMax', 0.0032], ['gate3', 'finalSrgb.diffGe5PctMax', 0.11],
    ['gate3', 'intermediate.aoRmseMax', 0.0021], ['gate3', 'intermediate.shaftRmseMax', 0.0031], ['gate3', 'intermediate.hdrSceneRelErrorMax', 0.011], ['gate3', 'intermediate.hdrFxRelErrorMax', 0.011],
    ['gate3', 'semantic.peakPositionMaxRelError', 0.031], ['gate3', 'semantic.plumeLengthMaxRelError', 0.101], ['gate3', 'semantic.bloomRadiusMaxRelError', 0.151], ['gate3', 'semantic.fireVigorMaxRelError', 0.201],
  ];
  for (const [gid, tPath, badVal] of relaxCases) {
    const c = clone(RASTER_GATES);
    setAt(c.gates[gid].thresholds, tPath, badVal);
    assert.equal(validateRasterGateConfig(c, M4_GATES).ok, false, `${gid}.${tPath}=${badVal}`);
  }

  for (const gid of GATE_IDS) {
    for (const reqId of REQUIRED_NEGATIVE_CONTROLS[gid]) {
      const c = clone(RASTER_GATES);
      c.gates[gid].negativeControls = c.gates[gid].negativeControls.filter((x) => x.id !== reqId);
      assert.equal(validateRasterGateConfig(c, M4_GATES).ok, false, `${gid} 缺 ${reqId}`);
    }
  }
  const protoNeg = clone(RASTER_GATES);
  protoNeg.gates.gate1.negativeControls.push({ id: '__proto__', description: '恶意键' });
  assert.equal(validateRasterGateConfig(protoNeg, M4_GATES).ok, false);
});

test('正式验收入口强制收齐 negativeControls、拒绝未登记键与 __proto__ 且结果无原型', () => {
  assert.equal(evaluateRasterGate('gate1', GOOD_G1).pass, false);
  assert.equal(evaluateRasterGate('gate1', { ...GOOD_G1, negativeControls: undefined }).pass, false);
  assert.equal(evaluateRasterGate('gate2', GOOD_G2).pass, false);
  assert.equal(evaluateRasterGate('gate3', GOOD_G3).pass, false);
  assert.equal(evaluateRasterGate('gate1', { ...GOOD_G1, negativeControls: null }).pass, false);
  assert.equal(evaluateRasterGate('gate1', { ...GOOD_G1, negativeControls: [] }).pass, false);

  const withExtra = evaluateRasterGate('gate1', { ...GOOD_G1, negativeControls: { ...NEG_G1, extraBool: true } });
  assert.equal(withExtra.pass, false);
  assert.match(withExtra.failures.join('\n'), /未登记项 "extraBool"/);

  const withProto = { ...clone(GOOD_G1), negativeControls: Object.assign(JSON.parse('{"__proto__": {"bad": 1}}'), clone(NEG_G1)) };
  assert.equal(evaluateRasterGate('gate1', withProto).pass, false);

  const okRes = evaluateRasterGate('gate1', SUB_G1);
  assert.equal(okRes.pass, true);
  assert.equal(Object.getPrototypeOf(okRes.negativeControls.results), null);
});

test('覆盖率硬核验：Gate 1 逐变体 ID（拒 [13,1,1,1] / 空 variants / 缺变体 / 1 劣变体）、Gate 2 48 帧与 Gate 3 阶段', () => {
  // Gate 1：只交 4 条场景汇总 + variantCount [13, 1, 1, 1]（无 variants）必挂
  const fakeCounts = {
    ...clone(GOOD_G1),
    unitScenes: G1_SCENES.map((scene, i) => ({ scene, variantCount: i === 0 ? 13 : 1, psnrDb: 49, ssim: 0.998, diffGt5Pct: 0.02 })),
  };
  assert.equal(evaluateRasterGate('gate1', { ...fakeCounts, negativeControls: NEG_G1 }).pass, false);

  // Gate 1：显式空 variants: [] 必挂
  const emptyVars = clone(GOOD_G1);
  emptyVars.unitScenes[0].variants = [];
  assert.equal(evaluateRasterGate('gate1', { ...emptyVars, negativeControls: NEG_G1 }).pass, false);

  // Gate 1：缺 1 个变体（15/16）、重复变体 ID、未登记变体 ID 必挂
  const missOneVar = clone(GOOD_G1);
  missOneVar.unitScenes[1].variants.pop();
  assert.equal(evaluateRasterSample('gate1', missOneVar).pass, false);
  const dupVar = clone(GOOD_G1);
  dupVar.unitScenes[1].variants[3] = clone(dupVar.unitScenes[1].variants[0]);
  assert.equal(evaluateRasterSample('gate1', dupVar).pass, false);
  const extraVar = clone(GOOD_G1);
  extraVar.unitScenes[2].variants.push({ id: 'layers/unknown', psnrDb: 50, ssim: 0.999, diffGt5Pct: 0 });
  assert.equal(evaluateRasterSample('gate1', extraVar).pass, false);

  // Gate 1：16 个变体里混入 1 个劣变体（custom/hooks PSNR 44.99）必判红
  const oneBadVar = clone(GOOD_G1);
  oneBadVar.unitScenes[1].variants[3].psnrDb = 44.99;
  const rBadVar = evaluateRasterGate('gate1', { ...oneBadVar, negativeControls: NEG_G1 });
  assert.equal(rBadVar.pass, false);
  assert.match(rBadVar.failures.join('\n'), /unitScenes\.psnrDb/);

  // Gate 1 其余覆盖缺口
  assert.equal(evaluateRasterSample('gate1', { ...clone(GOOD_G1), unitScenes: [] }).pass, false);
  assert.equal(evaluateRasterSample('gate1', { ...clone(GOOD_G1), keyframes: [] }).pass, false);
  assert.equal(evaluateRasterSample('gate1', { ...clone(GOOD_G1), keyframes: GOOD_G1.keyframes.filter((x) => x.frame !== 73) }).pass, false);
  assert.equal(evaluateRasterSample('gate1', mkGate1Sample({ runs: 1 })).pass, false);

  // Gate 2 覆盖缺口
  assert.equal(evaluateRasterGate('gate2', { ...mkGate2Sample({ frameIds: [] }), negativeControls: NEG_G2 }).pass, false);
  assert.equal(evaluateRasterGate('gate2', { ...mkGate2Sample({ frameIds: [0] }), negativeControls: NEG_G2 }).pass, false);
  assert.equal(evaluateRasterSample('gate2', mkGate2Sample({ frameIds: Array.from({ length: 47 }, (_, i) => i) })).pass, false);
  const dupFrame = clone(GOOD_G2); dupFrame.frames[47].frame = 46;
  assert.equal(evaluateRasterSample('gate2', dupFrame).pass, false);
  assert.equal(evaluateRasterSample('gate2', mkGate2Sample({ width: 1280, height: 720 })).pass, false);
  assert.equal(evaluateRasterSample('gate2', mkGate2Sample({ channels: ['color', 'objectId', 'normal'] })).pass, false);
  assert.equal(evaluateRasterSample('gate2', mkGate2Sample({ modes: ['sequential', 'single'] })).pass, false);

  // Gate 3 覆盖缺口
  assert.equal(evaluateRasterSample('gate3', mkGate3Sample({ frameIds: [] })).pass, false);
  assert.equal(evaluateRasterSample('gate3', mkGate3Sample({ frameIds: [0, 0] })).pass, false);
  assert.equal(evaluateRasterSample('gate3', mkGate3Sample({ stages: G3_STAGES.slice(1) })).pass, false);
  const noSem = clone(GOOD_G3); delete noSem.semantic;
  assert.equal(evaluateRasterSample('gate3', noSem).pass, false);
});

test('安全防御：Proxy（含已撤销）、超深对象、数组子类、getter、{ toString: 0 }、循环与稀疏数组均 fail-closed 且不抛错', () => {
  // 1. getter 欺骗（不触发 getter）
  let getterHits = 0;
  const trickyCfg = clone(RASTER_GATES);
  Object.defineProperty(trickyCfg.gates.gate1.thresholds.unitScenes, 'psnrMinDb', {
    enumerable: true,
    get() { getterHits++; return getterHits === 1 ? 45 : 0; },
  });
  const lowSample = mkGate1Sample({ u: { psnrDb: 30, ssim: 0.996, diffGt5Pct: 0.05 } });
  const rGetterCfg = evaluateRasterSample('gate1', lowSample, trickyCfg);
  assert.equal(rGetterCfg.pass, false);
  assert.equal(getterHits, 0);

  const trickySample = clone(GOOD_G1);
  Object.defineProperty(trickySample.unitScenes[0].variants[0], 'psnrDb', { enumerable: true, get: () => 60 });
  assert.equal(evaluateRasterSample('gate1', trickySample).pass, false);

  // 2. 活跃 Proxy 与已撤销 Proxy 均结构化失败、不抛 TypeError
  const activeProxy = new Proxy(clone(GOOD_G1), {});
  assert.equal(evaluateRasterSample('gate1', activeProxy).pass, false);
  const { proxy: revoked, revoke } = Proxy.revocable(clone(GOOD_G1), {});
  revoke();
  const rRevoked = evaluateRasterSample('gate1', revoked);
  assert.equal(rRevoked.pass, false);
  assert.match(rRevoked.failures.join('\n'), /Proxy/);

  // 3. 超深无环对象（depth > 32）转结构化失败、不抛 RangeError
  let deep = { leaf: 1 };
  for (let i = 0; i < 40; i++) deep = { nested: deep };
  const deepSample = { ...clone(GOOD_G1), extra: deep };
  const rDeep = evaluateRasterSample('gate1', deepSample);
  assert.equal(rDeep.pass, false);
  assert.match(rDeep.failures.join('\n'), /嵌套深度/);

  // 4. 数组子类必须拒绝
  class SubArr extends Array {}
  const subKeyframes = new SubArr(...clone(GOOD_G1.keyframes));
  assert.equal(evaluateRasterSample('gate1', { ...clone(GOOD_G1), keyframes: subKeyframes }).pass, false);

  // 5. { toString: 0 }、循环引用、稀疏数组、Symbol 键、Date 均 fail-closed 不抛错
  const badToString = clone(GOOD_G1);
  badToString.unitScenes[0].variants[0].psnrDb = { toString: 0 };
  const rToStr = evaluateRasterSample('gate1', badToString);
  assert.equal(rToStr.pass, false);
  assert.match(rToStr.failures.join('\n'), /\[Object\]/);

  const cyclic = clone(GOOD_G1); cyclic.self = cyclic;
  assert.equal(evaluateRasterSample('gate1', cyclic).pass, false);
  const sparse = clone(GOOD_G1); sparse.keyframes = new Array(6); sparse.keyframes[0] = GOOD_G1.keyframes[0];
  assert.equal(evaluateRasterSample('gate1', sparse).pass, false);
  const withSym = clone(GOOD_G1); withSym[Symbol('trap')] = 1;
  assert.equal(evaluateRasterSample('gate1', withSym).pass, false);
  assert.equal(evaluateRasterSample('gate1', new Date()).pass, false);
});

test('Gate 1：正例与临界值通过，8 项单维度超阈值必挂，3 项负对照必判红', () => {
  assert.equal(evaluateRasterGate('gate1', SUB_G1).pass, true);
  assert.equal(evaluateRasterGate('gate1', { ...EXACT_G1, negativeControls: NEG_G1 }).pass, true);
  assert.equal(evaluateRasterSample('gate1', mkGate1Sample({ u: { psnrDb: 100, ssim: 1, diffGt5Pct: 0 } })).pass, true);
  assert.equal(evaluateRasterSample('gate1', mkGate1Sample({ u: { psnrDb: Infinity, ssim: 1, diffGt5Pct: 0 } })).pass, false);

  const singleFails = [
    [(s) => { s.determinism.diffCount = 1; }, 'determinismDiffCount'],
    [(s) => { s.unitScenes[2].variants[2].psnrDb = 44.99; }, 'unitScenes.psnrDb'],
    [(s) => { s.unitScenes[1].variants[1].ssim = 0.9919; }, 'unitScenes.ssim'],
    [(s) => { s.unitScenes[3].variants[3].diffGt5Pct = 0.201; }, 'unitScenes.diffGt5Pct'],
    [(s) => { s.keyframes[4].psnrDb = 41.99; }, 'keyframes.psnrDb'],
    [(s) => { s.keyframes[2].ssim = 0.9899; }, 'keyframes.ssim'],
    [(s) => { s.keyframes[5].diffGt5Pct = 0.501; }, 'keyframes.diffGt5Pct'],
    [(s) => { s.keyframes[0].inkMaskIou = 0.9499; }, 'keyframes.inkMaskIou'],
  ];
  for (const [mutate, name] of singleFails) {
    const s = clone(EXACT_G1); mutate(s);
    const r = evaluateRasterSample('gate1', s);
    assert.equal(r.pass, false, `Gate 1 ${name} 应判挂`);
    assert.match(r.failures.join('\n'), new RegExp(name.replace(/[.]/g, '\\.')));
  }

  for (const [negId, negSample] of Object.entries(NEG_G1)) {
    const r = evaluateRasterSample('gate1', negSample);
    assert.equal(r.pass, false, `Gate 1 负对照 ${negId} 必须判红`);
    assert.equal(r.coverageOk, true);
  }
  assert.equal(evaluateRasterGate('gate1', { ...GOOD_G1, negativeControls: { ...NEG_G1, 'disable-ink': GOOD_G1 } }).pass, false);
  assert.equal(evaluateRasterGate('gate1', { ...GOOD_G1, negativeControls: { ...NEG_G1, 'disable-kuwahara': {} } }).pass, false);
});

test('Gate 2：48 帧正例与临界值通过，单帧退化与 7 项单维度超阈值必挂，2 项负对照必判红', () => {
  assert.equal(evaluateRasterGate('gate2', SUB_G2).pass, true);
  assert.equal(evaluateRasterGate('gate2', { ...EXACT_G2, negativeControls: NEG_G2 }).pass, true);

  const singleFails = [
    [(s) => { s.frames[37].psnrDb = 44.99; }, 'color.psnrDb'],
    [(s) => { s.frames[19].ssim = 0.9919; }, 'color.ssim'],
    [(s) => { s.frames[47].diffGt5Pct = 0.201; }, 'color.diffGt5Pct'],
    [(s) => { s.frames[11].bbox2dIou = 0.9499; }, 'skinning.bbox2dIou'],
    [(s) => { s.frames[25].depthRelError = 0.00101; }, 'skinning.depthRelError'],
    [(s) => { s.frames[40].normalAngleRmsDeg = 1.001; }, 'skinning.normalAngleRmsDeg'],
    [(s) => { s.orderRuns.diffCount = 1; }, 'orderRunsDiffCount'],
  ];
  for (const [mutate, name] of singleFails) {
    const s = clone(EXACT_G2); mutate(s);
    const r = evaluateRasterSample('gate2', s);
    assert.equal(r.pass, false, `Gate 2 ${name} 应判挂`);
    assert.match(r.failures.join('\n'), new RegExp(name.replace(/[.]/g, '\\.')));
  }

  for (const [negId, negSample] of Object.entries(NEG_G2)) {
    const r = evaluateRasterSample('gate2', negSample);
    assert.equal(r.pass, false, `Gate 2 负对照 ${negId} 必须判红`);
    assert.equal(r.coverageOk, true);
  }
  assert.equal(evaluateRasterGate('gate2', { ...GOOD_G2, negativeControls: { 'freeze-bind-pose': NEG_G2['freeze-bind-pose'] } }).pass, false);
});

test('Gate 3：正例与临界值通过，11 项单维度超阈值必挂，7 项消融与零深度负对照必判红', () => {
  assert.equal(evaluateRasterGate('gate3', SUB_G3).pass, true);
  assert.equal(evaluateRasterGate('gate3', { ...EXACT_G3, negativeControls: NEG_G3 }).pass, true);

  const singleFails = [
    [(s) => { s.frames[1].psnrDb = 49.99; }, 'finalSrgb.psnrDb'],
    [(s) => { s.frames[2].rmse = 0.00316229; }, 'finalSrgb.rmse'],
    [(s) => { s.frames[0].diffGe5Pct = 0.1001; }, 'finalSrgb.diffGe5Pct'],
    [(s) => { s.frames[1].aoRmse = 0.00201; }, 'intermediate.aoRmse'],
    [(s) => { s.frames[2].shaftRmse = 0.00301; }, 'intermediate.shaftRmse'],
    [(s) => { s.frames[0].hdrSceneRelError = 0.0101; }, 'intermediate.hdrSceneRelError'],
    [(s) => { s.frames[1].hdrFxRelError = 0.0101; }, 'intermediate.hdrFxRelError'],
    [(s) => { s.semantic.peakPositionRelError = 0.0301; }, 'semantic.peakPositionRelError'],
    [(s) => { s.semantic.plumeLengthRelError = 0.1001; }, 'semantic.plumeLengthRelError'],
    [(s) => { s.semantic.bloomRadiusRelError = 0.1501; }, 'semantic.bloomRadiusRelError'],
    [(s) => { s.semantic.fireVigorRelError = 0.2001; }, 'semantic.fireVigorRelError'],
  ];
  for (const [mutate, name] of singleFails) {
    const s = clone(EXACT_G3); mutate(s);
    const r = evaluateRasterSample('gate3', s);
    assert.equal(r.pass, false, `Gate 3 ${name} 应判挂`);
    assert.match(r.failures.join('\n'), new RegExp(name.replace(/[.]/g, '\\.')));
  }

  for (const [negId, negSample] of Object.entries(NEG_G3)) {
    const r = evaluateRasterSample('gate3', negSample);
    assert.equal(r.pass, false, `Gate 3 负对照 ${negId} 必须判红`);
    assert.equal(r.coverageOk, true);
  }
  assert.equal(evaluateRasterGate('gate3', { ...GOOD_G3, negativeControls: { ...NEG_G3, 'zero-depth-texture': GOOD_G3 } }).pass, false);
});

test('fail-closed：null/undefined/NaN/Infinity/越域值与非法入口一律判不通过', () => {
  for (const bad of [null, undefined, NaN, Infinity, -Infinity, '50', true, -0.01]) {
    const g1 = clone(GOOD_G1); g1.unitScenes[0].variants[0].psnrDb = bad;
    assert.equal(evaluateRasterSample('gate1', g1).pass, false);
    const g2 = clone(GOOD_G2); g2.frames[20].depthRelError = bad;
    assert.equal(evaluateRasterSample('gate2', g2).pass, false);
    const g3 = clone(GOOD_G3); g3.semantic.fireVigorRelError = bad;
    assert.equal(evaluateRasterSample('gate3', g3).pass, false);
  }
  const overSsim = clone(GOOD_G1); overSsim.unitScenes[0].variants[0].ssim = 1.05;
  assert.equal(evaluateRasterSample('gate1', overSsim).pass, false);
  const floatDiff = clone(GOOD_G1); floatDiff.determinism.diffCount = 0.5;
  assert.equal(evaluateRasterSample('gate1', floatDiff).pass, false);
  const overIou = clone(GOOD_G2); overIou.frames[0].bbox2dIou = 1.2;
  assert.equal(evaluateRasterSample('gate2', overIou).pass, false);
  assert.equal(evaluateRasterGate('gate99', SUB_G1).pass, false);
  assert.equal(evaluateRasterSample('gate1', null).pass, false);
  assert.equal(evaluateRasterGate('gate2', []).pass, false);
});
