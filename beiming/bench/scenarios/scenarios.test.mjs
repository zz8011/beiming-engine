// 10 个回归场景的自测：数量、维度覆盖、场景文件与检查器全部对齐。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { REGRESSION_SCENARIOS, REGRESSION_SCENARIO_COUNT, loadRegressionScenarios, runRegressionScenarios } from '../index.mjs';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const ENTRY = join(HERE, '../index.mjs');

test('恰好 10 个回归场景，名字不重复', () => {
  assert.equal(REGRESSION_SCENARIO_COUNT, 10);
  assert.equal(REGRESSION_SCENARIOS.length, 10);
  assert.equal(new Set(REGRESSION_SCENARIOS.map((s) => s.id)).size, 10);
});

test('10 个场景覆盖渲染构图、运动插值、色彩与 LUT、音频同步、AOV、合成六个维度', () => {
  const covered = new Set(REGRESSION_SCENARIOS.flatMap((s) => s.dimensions));
  for (const dim of ['渲染构图', '运动插值', '色彩与 LUT', '音频同步', 'AOV', '合成']) {
    assert.ok(covered.has(dim), `没有场景覆盖维度 ${dim}`);
  }
  assert.equal(covered.size, 6);
});

test('4 个公开场景加 6 个探针场景，都能从 beiming/calib/ 取到并带标准答案', () => {
  const scenarios = loadRegressionScenarios();
  assert.equal(scenarios.length, 10);
  assert.equal(scenarios.filter((s) => s.kind === 'public').length, 4);
  assert.equal(scenarios.filter((s) => s.kind === 'probe').length, 6);
  for (const { id, scene } of scenarios) {
    assert.equal(scene.format, 'calib-scene/0.1', id);
    assert.ok(Array.isArray(scene.expected) && scene.expected.length > 0, `${id} 至少包含 1 条标准答案`);
  }
});

test('10 个场景逐一通过检查器（无误伤）', () => {
  const results = runRegressionScenarios();
  assert.equal(results.length, 10);
  for (const { id, problems } of results) assert.deepEqual(problems, [], `${id} 检查器报问题`);
});

test('直接运行入口：10 个场景，0 个有问题，退出码 0', () => {
  const run = spawnSync(process.execPath, [ENTRY], { encoding: 'utf8', windowsHide: true });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout.trim().split('\n').at(-1), '10 个场景，0 个有问题');
});
