# 北冥 P0 画风无关通用微基线（Universal Micro-Baseline）

P0 是一套**与固定画风和旧片无关**的 5 题 3D WebGPU 离屏渲染微基线，用来客观检验 Agent 在接入或不接入 `probe` 空间/像素体检闭环（P1）时的真实收敛效率与画面质量，并通过**双轨计分 + 成对盲选 A/B 协议**彻底杜绝“自己出题自己满分”的古德哈特（Goodhart）陷阱。

## 5 道固定通用微基线题

| 题号 | 代号 | 检验维度 | 对应通用校准思路 | 初始故意缺陷 |
| --- | --- | --- | --- | --- |
| `P0-1` | `framing-edge` | 构图与不切边 | `calib/mech-head-proxy@1` | 旋转主体偏心/切边出画（`outsideFrame`） |
| `P0-2` | `occlusion-visibility` | 主体防遮挡 | 通用前景遮挡场景 | 前景遮挡物挡住 `hero` 主体（`visible < 0.5`，`lowVisible`） |
| `P0-3` | `exposure-contrast` | 暗部/高光曝光与主背分离 | `calib/studio-balls@1` | 死黑（`crushedBlack`）+ 过曝（`blownHighlight`）+ 主体融进背景（`lowFgBgContrast`） |
| `P0-4` | `motion-ground` | 多体运动防穿地与防近裁 | `calib/boxes-explode@1` | 物体下陷穿地（`belowGround`）与近裁（`nearClip`） |
| `P0-5` | `text-layout` | 标题文字与 3D 主体构图协同 | 通用 3D + 2D 文字框场景 | 文字越界（`textOutside`）且压住主体（`textOverlapHero`） |

## 防自嗨双轨计分（各占 50%）

1. **轨道 A（机器缺陷清零率 + 过程指标，占 50%）**
   - 明确标定为**地板闸门（floor-gate）**，只托住技术底线，严禁作为审美优化目标。
   - 统计 10 项规范缺陷（`flatFrame` / `crushedBlack` / `blownHighlight` / `outsideFrame` / `lowVisible` / `smallArea` / `lowFgBgContrast` / `belowGround` / `nearClip` / `textOutside`）+ 题目约束（如 `textOverlapHero`）的清零率、一次通过率（first-pass）、收敛轮次（turns）、`probe` 调用次数、墙钟耗时（wallMs）及可选 token 消耗。
2. **轨道 B（独立成对盲选 A/B 协议，占 50%）**
   - `blind-pack` 使用密码学随机（支持 `--seed` 复现）逐题随机分配左右顺序，拼接仅标 `A` / `B` 的并排对比图 PNG，生成零泄露的 `blind-sheet.json` 与单独存放的 `sealed-key.json`。
   - `blind-score` 解封计算胜率/平局率与按题理由，并自动执行**反古德哈特相关性检查（`correlationCheck`）**：若某组在机器缺陷分上大幅涨分，但在盲选中并未赢过对照组，显式告警 `goodhart_warning: true`。
3. **真实人工驳回理由聚合（`rejects`）**
   - 扫描 `films/*/review/*.json`（或 `--dir` 指定目录）里真实人类 `review reject` 的带帧号驳回意见，按原因分类统计并显式标出距 30 条统计门槛的缺口，绝不凭空造数。

## 常用命令

```bash
# 1. 校验并列出 5 道通用题库
node tools/eval/p0.mjs bank [--json]

# 2. 零大模型成本确定性自检：实跑 WebGPU probe，验 5 题坏场景 100% 检出缺陷、好场景 100% 清零
node tools/eval/p0.mjs check [--json]

# 3. 跑单臂评测（需显式传 --agent-cmd；或用 --mode starter|reference 跑零模型成本流水线冒烟）
node tools/eval/p0.mjs run --out <dir> --arm treatment --tasks P0-1 --seeds 1 --agent-cmd "<cmd>"

# 4. 生成成对盲评包（严禁泄露 baseline / treatment 等 arm 名）
node tools/eval/p0.mjs blind-pack --arm-a <dirA> --arm-b <dirB> --out <blindDir> [--seed <seed>]

# 5. 解封盲评结果并执行反古德哈特相关性检查
node tools/eval/p0.mjs blind-score --sheet <blind-sheet.json> --key <sealed-key.json> [--out <report.json>]

# 6. 汇总真实人类 review reject 驳回意见与 30 条门槛缺口
node tools/eval/p0.mjs rejects [--dir <dir>] [--json]
```
