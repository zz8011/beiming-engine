# 北冥原生路线：运行时源码与集成

> 读者：想了解北冥原生 · BNE 底层的人｜状态：深入资料目录页｜依据：版本基线见下表

**做片先读 [B 路线手册](../../routes/b-native/README.md)**：那里是唯一的操作入口（仓内构建、新建作品、准备素材、草图帧、出片、交付规格、画面工艺与目录边界）。本目录是它的深入资料：历史源码对照、实验记录与集成设计。

北冥原生 · BNE（Beiming Native Edition）是本仓库的通用原生渲染路线（目录名 `docs/raea/` 与 `examples/raea/` 为兼容保留名）。依据[2026-12-07 B 路线仓内原生运行时与构建锁决定](../decisions/2026-12-07-b-route-own-runtime.md)（D21，取代 D18 的 B 路线迁出条款与 D03 对应限制），B 路线保留在主仓内，原生运行时源码位于仓内 `packages/raea/`（`beiming-raea`），经 `node engine/native/runtime.mjs build` 构建到仓库外缓存目录并由 `RAEA_BIN` 指向，`engine/native/runtime.lock.json` 锁定 `packages/raea` 的 `sourceTree` git 树哈希。目录与构建边界见 [docs/rights/fsl-boundary.md](../rights/fsl-boundary.md)。

**当前状态（2026-12-07）：** 仓内源码构建（`node engine/native/runtime.mjs build`）、源码树哈希锁（`engine/native/runtime.lock.json`）、TSX `beiming-raea` 导入、通用原生层 `engine/native/`、唯一出片入口 `engine/render/native.mjs`、最小作品模版、四类画面配方与《北冥》例片均已打通；角色表演系统、原版画风（ID 墨线、Kuwahara）的等价迁移、Windows / 5090 上用新入口重跑仍是待办。原有 A 路与 Three.js 主线不依赖原生运行时。

```sh
node engine/native/runtime.mjs build                    # 从仓内 packages/raea/ 构建到仓外缓存并打印 RAEA_BIN
node engine/native/runtime.mjs status                   # 源码树与可执行文件哈希是否与锁一致
node engine/native/prepare.mjs examples/raea            # 例片素材（= npm run b:prepare -- examples/raea）
node engine/render/native.mjs examples/raea             # 例片出片 → examples/raea/out/<run-id>/
```

| 阅读目标 | 入口 |
|---|---|
| 看完整调用链、具体函数和源码证据 | [源码对照](architecture.md) |
| 决定改哪些文件、接口怎样设计、怎样验收 | [技术集成指引](integration.md) |
| 做一部新作品 | [B 路线手册](../../routes/b-native/README.md) |
| 复现已跑通的 GLB → 原生 10 秒流程 | [例片源码与运行说明](../../examples/raea/README.md) |
| 理解鲲的着色器变形如何转成骨骼动画 | [资产桥接说明](../../examples/raea/ASSET-BRIDGE.md) |
| 看实际测量与画面限制 | [实测记录](experiment.md)（含 2026-11-10 重构后复现）/ [原始指标](experiment-qa.json) |
| 理解长片需要补什么制作能力 | [制作层改进](production.md) |
| 评估宽松开源协议（MIT / Apache-2.0）原生替代与演进路线 | [纯开源原生方案对照](open-native-survey.md) |
| 程序化查询源码定位 | [source-map.json](source-map.json) |

## 版本基线

| 对象 | 固定版本 / 锁定方式 | 用途 |
|---|---|---|
| 现行原生运行时（仓内源码） | `packages/raea/`（`beiming-raea`，版本 `0.1.0-checkout`，`sourceTree` 锁在 `engine/native/runtime.lock.json`） | 现行构建与运行（`node engine/native/runtime.mjs build` 到仓外缓存，`RAEA_BIN` 指向 `bin/beiming-raea`） |
| 北冥 | `a65c172246d04351e3e380f2d5925d2a6ff1950a` | 研究与原资产基线 |
| 历史对照快照（仅归档参考） | 源码 `fb3f70844e03cc40185e3a06c394060d26c5cd38` / 早期外部包 `v0.1.4` | 本目录早期 `architecture.md` / `experiment.md` 的历史研究定位，不再用于现行构建 |
| Three.js | `0.170.0` | 原材质补丁、建模与资产导出 |

现行构建严格按 `engine/native/runtime.lock.json` 的 `sourceTree` 与 `.beiming-runtime.json` 校验源码树与可执行文件一致；更新 `packages/raea/` 源码后须重建并重跑资产、颜色、动作与输出验证。

## 集成原则

1. **共享创作输入。** 镜头、动作、资产、色板与视觉要求逐步独立于执行后端。
2. **分别实现渲染。** Three 的 GLSL、原生 WESL、颜色管理和描边阶段分别校准；同名参数不直接等价。
3. **先证明一个事件。** 人物看到、反应、行动及环境反馈都要有真实画面，再扩大时长。
4. **保留原版作为基准。** 新后端的优势由同内容、同画幅、同画质要求的实测说明。

边界记录：B 路线仓内源码位置、仓外构建产物边界与逐路径许可标识见 [D21](../decisions/2026-12-07-b-route-own-runtime.md)、[fsl-boundary.md](../rights/fsl-boundary.md) 与根目录 [REUSE.toml](../../REUSE.toml)。
