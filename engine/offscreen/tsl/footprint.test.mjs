// 北冥引擎 · engine/offscreen/tsl/footprint.js 单元测试与反事实负控（纯 Node + three/tsl，无浏览器/GPU 跳过）。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as TSL from 'three/tsl';
import {
  FOOTPRINT_EPS,
  BAND_LIMIT_SIGMA,
  BEER_LAMBERT_CUTOFF,
  footprintNodes,
  projectedErrorPx,
  bandLimitAmplitude,
  footprintFade,
  windSample,
  windDeformPosition,
  windDeformNormal,
  beerLambertTransmittance,
  projectedErrorPxRef,
  bandLimitAmplitudeRef,
  footprintFadeRef,
  windSampleRef,
  windDeformPositionRef,
  windDeformNormalRef,
  beerLambertTransmittanceRef,
} from './footprint.js';

let caseCount = 0;
const countCase = () => { caseCount += 1; };

after(() => {
  assert.ok(caseCount >= 10, `expected >= 10 executed cases, got ${caseCount}`);
  console.log(`# tsl_footprint_cases=${caseCount}`);
});

function dot3(a, b) {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function len3(a) {
  return Math.hypot(a[0], a[1], a[2]);
}

function normalize3(a) {
  const l = len3(a);
  return [a[0] / l, a[1] / l, a[2] / l];
}

function tangentBasis(normal) {
  const n = normalize3(normal);
  const seed = Math.abs(n[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0];
  const d = dot3(seed, n);
  const t1 = normalize3([seed[0] - d * n[0], seed[1] - d * n[1], seed[2] - d * n[2]]);
  const t2 = normalize3([
    n[1] * t1[2] - n[2] * t1[1],
    n[2] * t1[0] - n[0] * t1[2],
    n[0] * t1[1] - n[1] * t1[0],
  ]);
  return [t1, t2];
}

test('TSL 源码合规：零 raw GLSL 字符串与零不确定时间/随机 API', () => {
  countCase();
  const here = path.dirname(fileURLToPath(import.meta.url));
  const src = fs.readFileSync(path.join(here, 'footprint.js'), 'utf8');
  assert.equal(/\b(?:gl_FragColor|gl_Position|varying|attribute|ShaderMaterial)\b/.test(src), false);
  assert.equal(/\b(?:Math\.random|Date\.now|performance\.now|new Date)\b/.test(src), false);
  assert.equal(src.startsWith('// 北冥引擎 · 离屏出片 · '), true);
});

test('TSL 工厂与顶层导出：构建有效 TSL 节点且同 TSL 引用命中缓存', () => {
  countCase();
  const nodesA = footprintNodes(TSL);
  const nodesB = footprintNodes(TSL);
  assert.equal(nodesA, nodesB);

  const p = TSL.vec3(0.4, 1.5, -0.3);
  const n = TSL.vec3(0, 1, 0);
  const dir = TSL.vec3(1, 0, 0.3);

  const built = [
    projectedErrorPx(TSL, 0.25, 10, 1080, 0.5),
    bandLimitAmplitude(TSL, 0.05, 32, BAND_LIMIT_SIGMA),
    footprintFade(TSL, 0.25, 10, 1080, 32, 0.5, BAND_LIMIT_SIGMA),
    windSample(TSL, p, 1.25, dir, 0.2, 1.8, 2.0, 0.45),
    windDeformPosition(TSL, p, 1.25, dir, 0.2, 1.8, 2.0, 0.45, 0, 1),
    windDeformNormal(TSL, p, n, 1.25, dir, 0.2, 1.8, 2.0, 0.45, 0, 1),
    beerLambertTransmittance(TSL, 1.5, BEER_LAMBERT_CUTOFF),
  ];

  for (const node of built) {
    assert.equal(Boolean(node && node.isNode), true);
  }
});

test('像素足迹带限：精确公式与距离增大单调收敛至 0', () => {
  countCase();
  const px = projectedErrorPxRef(0.5, 10, 1000, 0.5);
  assert.ok(Math.abs(px - 50) < 1e-12);

  const amp = bandLimitAmplitudeRef(0.1, 20, 0.42);
  const expectedAmp = Math.exp(-0.5 * (0.1 * 20 * 0.42) ** 2);
  assert.ok(Math.abs(amp - expectedAmp) < 1e-12);

  const distances = [1, 5, 10, 20, 40, 80, 160, 320];
  let prev = Infinity;
  for (const d of distances) {
    const fade = footprintFadeRef(0.2, d, 1080, 16, 0.5);
    assert.ok(Number.isFinite(fade) && fade >= 0 && fade <= 1);
    assert.ok(fade < prev, `expected strict decrease at dist=${d}: ${fade} vs ${prev}`);
    prev = fade;
  }
  assert.ok(prev < 1e-6, `expected convergence near 0 at far distance, got ${prev}`);
});

test('像素足迹带限：空间频度 omega 升高严格单调收敛至 0', () => {
  countCase();
  const omegas = [0, 4, 8, 16, 32, 64, 128, 256];
  let prev = Infinity;
  for (const omega of omegas) {
    const fade = footprintFadeRef(0.25, 20, 1080, omega, 0.5);
    assert.ok(Number.isFinite(fade) && fade >= 0 && fade <= 1);
    assert.ok(fade < prev, `expected strict decrease at omega=${omega}: ${fade} vs ${prev}`);
    prev = fade;
  }
  assert.equal(footprintFadeRef(0.25, 20, 1080, 0, 0.5), 1);
  assert.ok(prev < 1e-6);
});

test('像素足迹带限：零距离、负距离与零分辨率防除零与 NaN 保护', () => {
  countCase();
  const degenerateCases = [
    projectedErrorPxRef(1, 0, 1080, 0.5),
    projectedErrorPxRef(1, -10, 1080, 0.5),
    projectedErrorPxRef(1, 10, 0, 0.5),
    projectedErrorPxRef(1, 10, 1080, 0),
    footprintFadeRef(1, 0, 1080, 24, 0.5),
    footprintFadeRef(1, -5, 1080, 24, 0.5),
    footprintFadeRef(1, 10, 0, 24, 0.5),
    footprintFadeRef(0, 10, 0, 24, 0),
  ];
  for (const val of degenerateCases) {
    assert.ok(Number.isFinite(val), `expected finite output, got ${val}`);
    assert.ok(val >= 0);
  }
  assert.ok(FOOTPRINT_EPS > 0);
  assert.equal(projectedErrorPxRef(1, 10, 0, 0.5), 0);
  assert.ok(footprintFadeRef(1, 10, 0, 24, 0.5) < 1e-6);
});

test('风场基准与锚定高度：pivot 以下零位移且法线不变', () => {
  countCase();
  const pos = [1.2, -0.5, 0.7];
  const normal = [0.6, 0.8, 0];
  const deformed = windDeformPositionRef(pos, 2.5, [1, 0, 0.5], 0.4, 2.0, 1.5, 0.5, 0, 1);
  const deformedNormal = windDeformNormalRef(pos, normal, 2.5, [1, 0, 0.5], 0.4, 2.0, 1.5, 0.5, 0, 1);
  assert.deepEqual(deformed, pos);
  assert.ok(Math.abs(deformedNormal[0] - 0.6) < 1e-12);
  assert.ok(Math.abs(deformedNormal[1] - 0.8) < 1e-12);
  assert.ok(Math.abs(deformedNormal[2]) < 1e-12);

  const sample = windSampleRef(pos, 2.5, [1, 0, 0.5], 0.4, 2.0, 1.5, 0.5);
  assert.equal(sample.length, 4);
  assert.ok(sample.every(Number.isFinite));
});

test('解析雅可比法线修正：非均匀剪切下与数值有限差分切向量严格正交且归一', () => {
  countCase();
  const probes = [
    { pos: [0.3, 1.4, -0.6], normal: [0, 1, 0], dir: [0.8, 0, 0.6], t: 0.7, strength: 0.35 },
    { pos: [-1.1, 2.2, 0.9], normal: [0.577, 0.577, 0.577], dir: [-0.4, 0.1, 0.9], t: 1.9, strength: 0.45 },
    { pos: [2.0, 0.8, 1.5], normal: [0.2, 0.9, -0.35], dir: [0, 0, 1], t: 3.1, strength: 0.5 },
  ];
  const eps = 1e-6;
  let unalignedNormalMaxDot = 0;

  for (const probe of probes) {
    const { pos, normal, dir, t, strength } = probe;
    const nPrime = windDeformNormalRef(pos, normal, t, dir, strength, 1.8, 2.0, 0.45, 0, 1);
    const nLen = len3(nPrime);
    assert.ok(Math.abs(nLen - 1) < 1e-5, `expected unit normal, got len=${nLen}`);

    const [t1, t2] = tangentBasis(normal);
    for (const tang of [t1, t2]) {
      const pPlus = windDeformPositionRef(
        [pos[0] + eps * tang[0], pos[1] + eps * tang[1], pos[2] + eps * tang[2]],
        t, dir, strength, 1.8, 2.0, 0.45, 0, 1,
      );
      const pMinus = windDeformPositionRef(
        [pos[0] - eps * tang[0], pos[1] - eps * tang[1], pos[2] - eps * tang[2]],
        t, dir, strength, 1.8, 2.0, 0.45, 0, 1,
      );
      const tPrime = normalize3([
        (pPlus[0] - pMinus[0]) / (2 * eps),
        (pPlus[1] - pMinus[1]) / (2 * eps),
        (pPlus[2] - pMinus[2]) / (2 * eps),
      ]);
      const orthErr = Math.abs(dot3(nPrime, tPrime));
      assert.ok(orthErr < 1e-4, `expected |dot(n', t')| < 1e-4, got ${orthErr}`);
      unalignedNormalMaxDot = Math.max(unalignedNormalMaxDot, Math.abs(dot3(normalize3(normal), tPrime)));
    }
  }

  // 反事实验证：未修正的原法线在强剪切下明显偏离正交性
  assert.ok(unalignedNormalMaxDot > 1e-2, `expected raw normal to fail orthogonality under shear, got ${unalignedNormalMaxDot}`);
});

test('雅可比法线修正：零风向与退化法线保护不产生 NaN', () => {
  countCase();
  const nZeroDir = windDeformNormalRef([0.5, 1.2, 0.4], [0, 0.6, 0.8], 1.0, [0, 0, 0], 0.25);
  assert.ok(nZeroDir.every(Number.isFinite));
  assert.ok(Math.abs(len3(nZeroDir) - 1) < 1e-5);

  const nZeroNormal = windDeformNormalRef([0.5, 1.2, 0.4], [0, 0, 0], 1.0, [1, 0, 0], 0.25);
  assert.ok(nZeroNormal.every(Number.isFinite));
  assert.ok(Math.abs(len3(nZeroNormal) - 1) < 1e-5);
});

test('Beer-Lambert 透射率：指数衰减与 < 0.02 早停截断', () => {
  countCase();
  assert.equal(beerLambertTransmittanceRef(0), 1);
  assert.equal(beerLambertTransmittanceRef(-2), 1);

  const mid = beerLambertTransmittanceRef(1.5);
  assert.ok(Math.abs(mid - Math.exp(-1.5)) < 1e-12);
  assert.ok(mid >= BEER_LAMBERT_CUTOFF);

  // -ln(0.02) ≈ 3.912023005428146
  const aboveCutoff = beerLambertTransmittanceRef(3.91);
  assert.ok(aboveCutoff >= 0.02);

  const belowCutoff = beerLambertTransmittanceRef(3.92);
  assert.equal(belowCutoff, 0);
  assert.equal(beerLambertTransmittanceRef(10), 0);
});

test('Beer-Lambert 透射率：自定义截断阈值与整数帧时间确定性', () => {
  countCase();
  assert.ok(beerLambertTransmittanceRef(4.5, 0) > 0);
  assert.equal(beerLambertTransmittanceRef(1.0, 0.5), 0);

  const fps = 24;
  const f = 17;
  const pA = windDeformPositionRef([0.4, 1.3, 0.2], f / fps, [0.8, 0, 0.6], 0.3);
  const pB = windDeformPositionRef([0.4, 1.3, 0.2], f / fps, [0.8, 0, 0.6], 0.3);
  assert.deepEqual(pA, pB);
});
