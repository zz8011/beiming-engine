// 回归场景清单：10 个高信号场景（4 个带标准答案的公开校准场景 + 6 个量帧源口径的探针场景）。
// 场景本体（scene.json、镜头入口）在 beiming/calib/，这里只登记「哪些场景算回归场景、各覆盖哪一维」，
// 供最小运行入口 beiming/bench/index.mjs 与自测 beiming/bench/scenarios/scenarios.test.mjs 使用。
import { listCalibScenes } from '../../calib/index.mjs';

/**
 * 每个场景覆盖的回归维度。维度取自各场景在 beiming/calib/DETAILS.md 里量的东西：
 *   渲染构图 / 运动插值 / 色彩与 LUT / 音频同步 / AOV / 合成
 */
export const REGRESSION_SCENARIOS = Object.freeze([
  Object.freeze({ id: 'hdr-post@1', kind: 'public', dimensions: Object.freeze(['色彩与 LUT', '合成']) }),
  Object.freeze({ id: 'studio-balls@1', kind: 'public', dimensions: Object.freeze(['渲染构图', '色彩与 LUT']) }),
  Object.freeze({ id: 'boxes-explode@1', kind: 'public', dimensions: Object.freeze(['运动插值', '合成']) }),
  Object.freeze({ id: 'mech-head-proxy@1', kind: 'public', dimensions: Object.freeze(['渲染构图', '运动插值']) }),
  Object.freeze({ id: 'probe-gray-chart', kind: 'probe', dimensions: Object.freeze(['色彩与 LUT']) }),
  Object.freeze({ id: 'probe-plane-steps', kind: 'probe', dimensions: Object.freeze(['AOV']) }),
  Object.freeze({ id: 'probe-thin-geometry', kind: 'probe', dimensions: Object.freeze(['AOV']) }),
  Object.freeze({ id: 'probe-axes-turntable', kind: 'probe', dimensions: Object.freeze(['渲染构图', '运动插值']) }),
  Object.freeze({ id: 'probe-moving-cube', kind: 'probe', dimensions: Object.freeze(['运动插值', '音频同步']) }),
  Object.freeze({ id: 'probe-occlusion', kind: 'probe', dimensions: Object.freeze(['合成', 'AOV']) }),
]);

/** 场景总数：10。改这个数要同时改 README 与自测。 */
export const REGRESSION_SCENARIO_COUNT = REGRESSION_SCENARIOS.length;

/** 取回 10 个场景的 { id, kind, dimensions, scene }（深冻结）。场景文件缺失或名字对不上直接抛错。 */
export function loadRegressionScenarios() {
  const byId = new Map(listCalibScenes({ includeProbes: true }).map((s) => [s.id, s]));
  return Object.freeze(REGRESSION_SCENARIOS.map(({ id, kind, dimensions }) => {
    const found = byId.get(id);
    if (!found) throw new RangeError(`回归场景 ${id} 不在 beiming/calib/ 里`);
    return Object.freeze({ id, kind, dimensions, scene: found.scene });
  }));
}
