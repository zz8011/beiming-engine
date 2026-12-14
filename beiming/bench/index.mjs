#!/usr/bin/env node
// 回归场景的最小运行入口：把 beiming/calib/ 里的 10 个高信号场景逐个过一遍检查器。
//   node beiming/bench/index.mjs            全部 10 个场景，0 个有问题时退出码 0
//   node beiming/bench/index.mjs --json     同样的结果以 JSON 交出
// 场景本体在 beiming/calib/（scene.json + 镜头入口），这里不做渲染、不读外部素材，只跑格式/单位/裁剪面与 expected 重算比对。
import process from 'node:process';
import { checkFormat, checkScene, checkUnits } from '../calib/check.mjs';
// 复用共享 isMain（与 core/foundation/cli.mjs 同一份实现）：按 realpath 比较，经符号链接或含 # / % 的路径直接运行也认得出。
// 不能直接 import core/foundation/cli.mjs——beiming/* 引用 tools/ 会被 guard 判 no-legacy-import。
import { isMain } from '../kernel/cli.mjs';
import { REGRESSION_SCENARIO_COUNT, loadRegressionScenarios } from './scenarios/index.mjs';

export { REGRESSION_SCENARIO_COUNT, REGRESSION_SCENARIOS, loadRegressionScenarios } from './scenarios/index.mjs';

/** 逐个场景跑检查器，返回 [{ id, kind, dimensions, problems }]；problems 为空数组即通过。 */
export function runRegressionScenarios() {
  return loadRegressionScenarios().map(({ id, kind, dimensions, scene }) => ({
    id, kind, dimensions,
    problems: [...checkFormat(scene), ...checkUnits(scene), ...checkScene(scene, id)],
  }));
}

if (isMain(import.meta.url)) {
  const results = runRegressionScenarios();
  const bad = results.filter((r) => r.problems.length);
  if (process.argv.includes('--json')) {
    process.stdout.write(`${JSON.stringify({ scenarios: results.length, bad: bad.length, results }, null, 2)}\n`);
  } else {
    for (const r of bad) for (const p of r.problems) process.stderr.write(`${r.id}：${p}\n`);
    process.stdout.write(`${results.length} 个场景，${bad.length} 个有问题\n`);
  }
  process.exitCode = bad.length || results.length !== REGRESSION_SCENARIO_COUNT ? 1 : 0;
}
