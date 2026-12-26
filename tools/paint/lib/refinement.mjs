// 受控精化闭环的纯决策部分（不含 I/O，便于单测）：
//   上限校验（fail-closed）、bestVerifiedArtifact 水位线、Δ<=0 早停、advisory 隔离、故障归因路由。
// 铁律：水位线只升不降；确定性硬门禁增量 Δ<=0 立即早停；advisory 永不推翻失败的硬门禁。
import { CliError } from '../../../core/foundation/cli.mjs';

// 推荐上限与硬封顶：超过硬封顶一律拒绝，防「无限精化」烧钱。
export const DEFAULT_MAX_ROUNDS = 2;
export const MAX_ROUNDS_HARD_CAP = 3;

// fail-closed：负数、非整数、NaN、超硬封顶都拒绝，不静默夹取。
export function validateMaxRounds(value) {
  if (!Number.isInteger(value) || value < 0 || value > MAX_ROUNDS_HARD_CAP) {
    throw new CliError('usage.paint-range', `maxRounds 要是 0–${MAX_ROUNDS_HARD_CAP} 的整数（收到 ${String(value)}）`, { hint: null });
  }
  return value;
}

// 故障归因：把放行判定里「要修的视角」分成两类，路由到差异化修复通道。
//   ir_or_param_error —— 轮廓溢色被雕刻（投影/UV 参数缺陷），改参数或 IR 就能热更，不用重渲；
//   render_drift     —— 单镜头渲染漂移（部件级共识遮蔽、跨视角离群，换种子重画能好），走单镜头局部重渲。
// 判定依据只用 gate 逐视角报告里的确定性字段：部件遮蔽/共识离群（masked 占多数）是内容漂移，
// 只有溢色雕刻显著且内容本体被共识认可（masked 占比低）才是几何/参数问题。
export const FAULT = Object.freeze({ PARAM: 'ir_or_param_error', DRIFT: 'render_drift' });
export const REPAIR_ROUTE = Object.freeze({ [FAULT.PARAM]: 'hot-update-params-ir', [FAULT.DRIFT]: 'local-re-render' });

export function routeFault(report) {
  const maskedShare = report.observed > 0 ? report.masked / report.observed : 0;
  return report.carved > 0 && maskedShare < 0.5 ? FAULT.PARAM : FAULT.DRIFT;
}

// bestVerifiedArtifact 水位线：快照只升不降，退化轮次改不了它（带外于输出指针）。
export class Waterline {
  #best = null;

  // 返回 true 表示接受了新快照（score 严格更高，或第一条）。
  update(round, snapshot) {
    if (this.#best === null || snapshot.score > this.#best.score) {
      this.#best = { round, ...snapshot };
      return true;
    }
    return false;
  }

  get best() { return this.#best; }
}

// Δ 决策：相对当前最佳水位线的确定性增量。Δ>0 才准继续投资后续轮次。
export function classifyDelta(score, waterline) {
  const delta = score - waterline.best.score;
  if (delta > 0) return { action: 'advance', delta };
  return { action: delta < 0 ? 'rollback' : 'early-stop', delta };
}

// advisory 隔离：硬物理门禁失败时，VLM/钩子的 advisory 强推 PASS 也必须保持失败（converged:false / escalate）。
// 本函数只裁决「采纳与否」，采纳路径不存在——advisory 永远没有推翻硬门禁的权限。
export function resolveAdvisory({ advisory, hardPass }) {
  const promote = advisory?.pass === true || advisory?.recommend === 'pass';
  return { promote, rejected: promote && !hardPass };
}
