# 引擎工程手册

> 读者：改引擎、加共享能力、分派工程任务的人｜状态：工程手册入口｜依据：[基线决定书](../decisions/2026-11-10-industrial-baseline.md)（D01、D06、D12、D13）、[2026-12-03 架构与边界决定书](../decisions/2026-12-03-architecture-and-boundaries.md)（D16–D20）与[2026-12-07 B 路线仓内原生运行时决定](../decisions/2026-12-07-b-route-own-runtime.md)（D21）。早期工程计划见 [work-plan.json](work-plan.json) 冻结归档。

做作品不从这里开始：新片按[四条路线总指引](../../routes/README.md)在 A、B、C、D 里选一条，用 `npm run new` 建作品，进度由作品的 `film.json` 与 `films/<名>/review/` 记录（D06）。本手册给要改 `engine/`、加共享能力或查阅各路线工程手册的人，同时明晰本目录内文档按路线与新旧架构的归属边界。

- **页面主干与离屏宿主（D16、D18）**：C（北冥代码动画风格 · 86 式）与 A（北冥风格路线 · WebGL 三渲二）共用页面渲染器 `engine/render`（过渡期沿用 WebGL + GLSL，D01、D16）；离屏宿主 `engine/offscreen`（Node + Dawn / WebGPU）定位为核心光栅路线与页面作品通用离屏宿主，由主仓库全权维护（见[离屏出片](../offscreen/README.md)，D12、D18）。
- **B 路线仓内运行时说明（D21）**：依据 D21（取代 D18 的 B 路线迁出条款），B（北冥原生 · BNE）继续保留在本仓库内，原生运行时源码置于 `packages/raea/`（`beiming-raea`），经 `node engine/native/runtime.mjs build` 构建到仓外缓存并由 `engine/native/runtime.lock.json` 锁定源码树哈希；本目录 `archive/` 仅保留早期的历史工程手册与旧模板，现行操作入口见 [B 路线手册](../../routes/b-native/README.md)。

## 文档归属与拆分导航

| 归属分类 | 文档 / 模板 | 状态与说明 |
|---|---|---|
| **A 路线（北冥风格路线 · WebGL 三渲二）** | [beiming-style.md](beiming-style.md) | 原地保留：A 路线画风、造型、三色分档、ID 墨线、Kuwahara 与后期工程手册 |
| **D 路线（北冥光追 · 物理路径追踪）** | [pathtrace.md](pathtrace.md) | 原地保留（活跃维护）：`engine/pathtrace/` 与无损直通光追管线工程手册 |
| **旧链共享契约（`engine/production`）** | [contracts.md](contracts.md) + `templates/{asset,film,project-beiming,render-result,review,run,shot}.json` | 原地保留：旧生产链 `engine/production/` 与 `film.json` v2 契约；**注意与新引擎契约 [`beiming/kernel/contracts/`](../../beiming/kernel/contracts/CONVENTIONS.md) 严格区分** |
| **共享运维与验收** | [validation-and-rtx.md](validation-and-rtx.md) | 原地保留：交付验收与 RTX 5090 共享工作站执行手册 |
| **冻结历史归档** | [work-breakdown.md](work-breakdown.md) + [work-plan.json](work-plan.json) | 冻结只读归档：早期 T / H 工程计划，由 `tools/work-plan.mjs` 只读校验，不再改动 |
| **B 路线早期归档（现行以 D21 与路线手册为准）** | [archive/raea-native.md](archive/raea-native.md)、[archive/project-raea.json](archive/project-raea.json) | 历史归档：早期原生工程手册与 ProjectSpec 模板；原路径 [raea-native.md](raea-native.md) 为指向页，[templates/project-raea.json](templates/project-raea.json) 暂留作生产层契约测试兼容镜像；现行仓内运行时操作见 [B 路线手册](../../routes/b-native/README.md) |

## 按要做的事阅读

| 你要做什么 | 先读 | 接着 |
|---|---|---|
| 延续或扩展北冥画风的引擎能力（造型、着色、墨线、笔触、底板，A） | [北冥风格路线工程手册](beiming-style.md) | 找到真实参数与层级，在固定场景里做单变量实验 |
| 核心光栅路线与页面作品的通用离屏宿主（Node + Dawn / WebGPU，D12 / D18） | [离屏出片](../offscreen/README.md) | 从 `engine/offscreen/` 与 `tests/offscreen/` 的对拍套件开始 |
| 硬件光追、WGSL 程序材质、三维晶圆 HUD 与帧级缓存（D） | [北冥光追路线工程手册](pathtrace.md) | 从 `engine/pathtrace/` 与 `tools/film/lib/pathtrace-steps.mjs` 开始 |
| 旧生产链（`engine/production`）共用的数据与接口 | [模块契约](contracts.md) | 作品描述以 `film.json` v2 为准，校验器 `engine/production/film.js` 统一核对；新引擎契约见 [beiming/kernel/contracts/CONVENTIONS.md](../../beiming/kernel/contracts/CONVENTIONS.md) |
| 在 5090 出片、比较质量与速度 | [验收与 RTX](validation-and-rtx.md) | 运行环境、画面、动作、技术输出与性能分开检查 |
| 查阅已冻结的历史工程任务与分工 | [工作分解（历史归档）](work-breakdown.md) | 当前任务拆解与写入范围以当轮任务书为准 |
| 查阅 B 路线仓内运行时与早期归档资料 | [B 路线手册](../../routes/b-native/README.md)、[历史原生工程手册（已归档）](archive/raea-native.md) | 仓内源码位于 `packages/raea/`，构建与锁规则见 [D21](../decisions/2026-12-07-b-route-own-runtime.md) |

## 三种状态分开写

| 状态 | 内容 |
|---|---|
| 已运行 | 《北冥》10 秒样片；B 路线 10 秒原生例片与 GLB 转换回读；A/C 离屏出片《晨渡》对拍；D 路线模版在 RTX 4070 双次冷渲逐字节确定性验证 |
| 已有工具 | 历史计划查询 `npm run plan:check`、`npm run plan:next`；新建作品 `npm run new`；统一出片 `npm run film`；仓库规范检查 `npm run check:repo` |
| 设计与待实现 | FrameState、跨后端适配、风格等价、完整人物表演；以当轮任务和验收证据核对实际进度 |

## 引擎工程的顺序

1. **先出小样。** 复用现有入口做出可验收的画面（一个固定场景、一个看得见的事件），再处理实际遇到的共用问题；不提前建调度服务、插件系统或通用 SDK 包装。
2. **只在需要时跨后端。** 同一镜头要在两个后端执行时才实施 FrameState 与跨后端适配；只新增一部作品不需要它们。
3. **固定可比较的输入。** 模型、底板、相机尺度、时间、画幅与参考帧先定下来，否则参数变化解释不清。
4. **逐层验证。** 反照率、灯光分档、阴影、轮廓、笔触、底板与显示层分开看。
5. **改已有模块先出基线。** 改 `engine/` 已有模块前先渲基线，改后逐帧比对；技术验收与创作验收分开记录。
6. **保存证据再更新状态。** 源码版本、输入哈希、实际后端、命令、产物与未解决问题都写进任务的 evidence。

## 历史工程计划

```sh
npm run plan:check                  # 结构、依赖、认领与过期、证据与指引路径、写入范围冲突
npm run plan:next -- --route a      # 查询归档时按该路线可领取的历史任务：a / b / c / d / shared
node tools/work-plan.mjs --verify-diff <任务>   # 改动是否都在该任务的写入范围里
```

工具是只读的 [tools/work-plan.mjs](../../tools/work-plan.mjs)。归档保留当时的 T/H 编号和状态，`plan:next` 显示的是历史任务，当前认领以当轮任务书为准。档案和生成任务卡的对应关系由 `node --test tools/work-plan.test.mjs` 核对。

## 记录模板（旧链 `engine/production`）

- **ProjectSpec v1 项目模板**（`engine/production/project.js` 记录格式，渲染器不自动读取）：[北冥风格路线项目](templates/project-beiming.json) / [原生路线项目（已归档）](archive/project-raea.json)（[templates/project-raea.json](templates/project-raea.json) 暂留作生产层测试兼容镜像）
- **旧链镜头、资产与结果记录模板**：[镜头和事件](templates/shot.json)、[资产](templates/asset.json)、[渲染结果与双重验收](templates/render-result.json)
- **`film.json` v2 及审片、运行记录样例**：[templates/film.json](templates/film.json)（由 `npm run new` 生成的现行旧链作品描述）、[templates/review.json](templates/review.json)、[templates/run.json](templates/run.json)

新架构核心契约见 [beiming/kernel/contracts/CONVENTIONS.md](../../beiming/kernel/contracts/CONVENTIONS.md)。不把模板里的目标 GPU、画幅或响度当作实测结果。

## 代理交付格式

每个子任务返回：任务 ID、基线提交、实际变更文件、运行过的命令、产物路径、验收结果、未完成项。只读了源码写「源码核对」；没在 Windows 执行，就不写「5090 验证完成」。共享入口和工作状态由集成负责人统一修改；重叠写入的任务必须串行或重新划分，不用恢复别人文件的方式解决冲突。
