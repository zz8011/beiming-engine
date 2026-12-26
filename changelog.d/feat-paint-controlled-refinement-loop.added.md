# paint 受控精化闭环：有限轮次自动精化与四条防塌缩铁律
#
# tools/paint/cli.mjs 原来写死 maxRetries: 0（单趟）。现补齐受控有限轮次自动精化闭环编排：
# - 单趟默认兼容：不传 --max-retries / --max-rounds 时仍为 0（单趟，100% 兼容旧调用）。
# - 推荐上限 DEFAULT_MAX_ROUNDS=2、硬封顶 MAX_ROUNDS_HARD_CAP=3；负数/非整数/NaN/超 3 一律 fail-closed 拒绝。
# - 防塌缩四铁律：
#   1. 带外 bestVerifiedArtifact 水位线：每轮按确定性硬门禁指标更新，退步自动回滚产物与指标指针；
#   2. Δ<=0 立即早停（non_positive_delta / regression_rolled_back），到硬上限立即止损（max_rounds_reached）；
#   3. VLM advisory 永不可推翻失败的硬物理门禁（advisory 强推 PASS 仍判失败并留痕 advisoryRejected）；
#   4. 故障归因路由：ir_or_param_error（溢色雕刻为主，走参数/IR 热更）与 render_drift（渲染漂移，走局部重渲）。
# - 轮次轨迹（指标/Δ/归因/修复通道/stopReason）写进 projection.json 的 refinement 字段，随记录交给机器 QA。
# 新增 tests/paint/refinement-loop.test.mjs 覆盖全部 7 条路径（默认单趟、收敛、达上限止损、Δ==0/Δ<0 早停与回滚、
# 非法上限 fail-closed、advisory 防推翻、故障归因路由）。
added: tools/paint/cli.mjs 支持 --max-rounds 别名与受控精化闭环（bestVerifiedArtifact 回滚、Δ<=0 早停、advisory 隔离、故障归因路由），轮次轨迹写入 projection.json
added: tools/paint/lib/refinement.mjs 纯决策模块（上限校验、水位线、Δ 分类、advisory 裁决、故障归因）
added: tests/paint/refinement-loop.test.mjs 7 路径负测集
