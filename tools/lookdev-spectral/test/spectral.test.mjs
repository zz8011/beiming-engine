import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateLookdev, hfEnergyRatio, laplacianVariance, resolveCrop, suggestAdjustments } from '../spectral.mjs';
import { baseInput, blur, noise, rec } from './helpers.mjs';

test('正向：贴近参考的渲染在合焦 Crop 上全部必过栏通过，并打印真实样本分母', t => {
  const rep = evaluateLookdev(baseInput());
  t.diagnostic(`samples=${rep.diagnostics.samples} cropPx=${JSON.stringify(rep.diagnostics.cropPx)} hfDev=${rep.mustPass.hfEnergyDevPct}%`);
  assert.equal(rep.diagnostics.samples, 32 * 32);
  assert.equal(rep.mustPass.allPassed, true);
  assert.ok(Math.abs(rep.mustPass.hfEnergyDevPct) < 25);
  assert.equal(rep.mustPass.dofPreserved, true);
  assert.equal(rep.mustPass.licenseAuditPassed, true);
  assert.deepEqual(rep.referenceOnly, { criticScore: 8.1 });
});

test('分栏互斥：criticScore 不影响 allPassed，且 mustPass / referenceOnly 键不重叠', () => {
  const hi = evaluateLookdev(baseInput({ referenceOnly: { criticScore: 10 } }));
  const lo = evaluateLookdev(baseInput({ referenceOnly: { criticScore: 0 } }));
  assert.equal(hi.mustPass.allPassed, lo.mustPass.allPassed);
  assert.deepEqual(Object.keys(hi.mustPass).filter(k => k in hi.referenceOnly), []);
  const soft = evaluateLookdev(baseInput({ render: blur(noise(64, 64), 3), referenceOnly: { criticScore: 10 } }));
  assert.equal(soft.mustPass.allPassed, false, '审美分再高也救不了硬指标');
  assert.throws(() => evaluateLookdev(baseInput({ referenceOnly: { allPassed: true } })), /referenceOnly/);
});

test('负向 3：微距镜头关景深凑频谱必红（两种写法）', () => {
  assert.throws(() => evaluateLookdev(baseInput({ camera: { useDof: false, macroDofRequired: true } })), /景深/);
  assert.throws(() => evaluateLookdev(baseInput({ disableDofForSpectral: true })), /景深/);
  const nonMacro = evaluateLookdev(baseInput({ camera: { useDof: false, macroDofRequired: false } }));
  assert.equal(nonMacro.mustPass.dofPreserved, false);
  assert.equal(nonMacro.mustPass.allPassed, false);
  assert.throws(() => evaluateLookdev(baseInput({ camera: {} })), /useDof/);
  for (const camera of [null, 'x', [], 5]) assert.throws(() => evaluateLookdev(baseInput({ camera })), /useDof|camera/, String(camera));
});

test('负向 4：只有参考栏、缺必过栏输入或 0 样本必红', () => {
  assert.throws(() => evaluateLookdev({ referenceOnly: { criticScore: 9.9 } }), /必过栏/);
  assert.throws(() => evaluateLookdev(undefined), /必过栏/);
  for (const k of ['render', 'reference', 'endToEndSec', 'licenseRecords']) {
    const input = baseInput();
    delete input[k];
    assert.throws(() => evaluateLookdev(input), /必过栏/, k);
  }
  const flat = { width: 64, height: 64, luma: new Float64Array(64 * 64).fill(0.5) };
  assert.throws(() => evaluateLookdev(baseInput({ reference: flat, render: flat })), /0 有效样本/);
  assert.equal(evaluateLookdev(baseInput({ licenseRecords: [] })).mustPass.allPassed, false, '0 条许可记录不过');
});

test('负向 5：非法 focusCrop 必红', () => {
  const bad = [undefined, null, { x: 0, y: 0, width: 0, height: 0.5 }, { x: 0.8, y: 0, width: 0.5, height: 0.5 }, { x: -0.1, y: 0, width: 0.5, height: 0.5 },
    { x: NaN, y: 0, width: 0.5, height: 0.5 }, { x: 0, y: 0, width: Infinity, height: 0.5 }, { x: 60, y: 60, width: 10, height: 10 },
    { x: 0, y: 0, width: 4, height: 40 }, { x: '0', y: 0, width: 0.5, height: 0.5 }, { x: 0, y: 0, width: -0.5, height: 0.5 }];
  for (const focusCrop of bad) assert.throws(() => evaluateLookdev(baseInput({ focusCrop })), /focusCrop/, JSON.stringify(focusCrop));
  assert.throws(() => evaluateLookdev(baseInput({ reference: noise(32, 32) })), /尺寸/);
  assert.throws(() => evaluateLookdev(baseInput({ render: { width: 64, height: 64, luma: [1, 2] } })), /图像/);
});

test('像素坐标与归一化坐标等价，超大 Crop 取中心窗口封顶', () => {
  assert.deepEqual(resolveCrop({ x: 16, y: 16, width: 32, height: 32 }, 64, 64), resolveCrop({ x: 0.25, y: 0.25, width: 0.5, height: 0.5 }, 64, 64));
  const big = resolveCrop({ x: 0, y: 0, width: 1, height: 1 }, 3000, 2000);
  assert.deepEqual(big, { x: 988, y: 488, w: 1024, h: 1024 });
});

test('负向 6：高频偏差 >= 25% 或耗时 > 120s 时 allPassed=false', () => {
  const soft = evaluateLookdev(baseInput({ render: blur(noise(64, 64), 3) }));
  assert.ok(soft.mustPass.hfEnergyDevPct <= -25, `dev=${soft.mustPass.hfEnergyDevPct}`);
  assert.equal(soft.mustPass.allPassed, false);
  assert.equal(soft.suggestion.converged, false);
  assert.ok(soft.suggestion.bump > 0, '偏软应加强 bump');
  const slow = evaluateLookdev(baseInput({ endToEndSec: 120.5 }));
  assert.equal(slow.mustPass.allPassed, false);
  assert.equal(evaluateLookdev(baseInput({ endToEndSec: 120 })).mustPass.allPassed, true);
  assert.equal(evaluateLookdev(baseInput({ endToEndSec: -1 })).mustPass.allPassed, false);
  assert.equal(evaluateLookdev(baseInput({ licenseRecords: [rec({ code_license: 'GPL-3.0' })] })).mustPass.allPassed, false);
});

test('频谱原语：白噪高频占比高于模糊后；Laplacian 方差随模糊下降', () => {
  const n = noise(32, 32), b = blur(n, 2);
  assert.ok(hfEnergyRatio(n.luma, 32, 32) > hfEnergyRatio(b.luma, 32, 32));
  assert.ok(laplacianVariance(n.luma, 32, 32) > laplacianVariance(b.luma, 32, 32));
  assert.equal(hfEnergyRatio(new Float64Array(64).fill(1), 8, 8), 0);
  assert.equal(laplacianVariance(new Float64Array(4), 2, 2), 0);
});

test('参数建议器：符号决定方向、步长有界、容差内收敛', () => {
  const soft = suggestAdjustments(-50), sharp = suggestAdjustments(50);
  assert.ok(soft.bump > 0 && soft.roughness < 0 && soft.uvScale > 0 && soft.displacement > 0);
  assert.ok(sharp.bump < 0 && sharp.roughness > 0);
  const huge = suggestAdjustments(-9999);
  for (const v of [huge.bump, huge.displacement, huge.roughness, huge.uvScale]) assert.ok(Math.abs(v) <= 0.35);
  assert.equal(suggestAdjustments(3).converged, true);
  assert.throws(() => suggestAdjustments(NaN), /有限数/);
});

test('负向：数组型 / 非对象 referenceOnly 必红', () => {
  for (const referenceOnly of [[], [{ criticScore: 9 }], 'x', 5]) assert.throws(() => evaluateLookdev(baseInput({ referenceOnly })), /referenceOnly/, JSON.stringify(referenceOnly));
});
