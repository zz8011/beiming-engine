# 文档与工具索引

> 读者：第一次来、不知道先看哪篇的人｜状态：导航｜依据：2026-12-08 仓库内容

仓库首页 [README.md](../README.md) 讲是什么、怎么跑；agent 从 [AGENTS.md](../AGENTS.md) 与 [Agent 参考手册](AGENT_REFERENCE.md) 开始。这里按要做的事列出该读的文档与该用的工具。`docs/` 下每篇文档开头都有一行「读者｜状态｜依据」，先看它再决定要不要往下读，约定见文末。命名与术语见 [GLOSSARY.md](GLOSSARY.md)。

## 想看作品

| 先看 | 讲什么 |
|---|---|
| [作品站](https://cuiyucheng0104-afk.github.io/beiming-engine/) | 浏览器里实时渲染的鲲，131 部成片，点开即播 |
| [《北冥》样片](北冥样片.md) | 10 秒样片的故事、世界观、人物、镜头与色板 |
| [样片下载](https://github.com/cuiyucheng0104-afk/beiming-engine/releases/tag/v1.0) | 有声完整版，1080p 与 4K |
| [案例目录](../cases/INDEX.md) | 归档的全部 96 条记录、状态与时长，含没上站的实验和预演 |
| [PPT 怎样变成代码动画](cases/ppt-animation.md) | 7 部故事介绍片与 6 个发布会工程的做法 |
| [《PROVOKE: 9,000 RPM》v6 跑车片实战与操作手册](cases/gt3rs-provoke-v6/README.md) | 60 秒纯原生 3D 4K 跑车样片实测、校验清单与 [0 到 1 渲染操作手册](cases/gt3rs-provoke-v6/WORKFLOW.md) |
| [成片与素材包](https://github.com/cuiyucheng0104-afk/beiming-engine/releases/tag/casebook-2026.11) | 原始画质成片、观看版与素材包，105 个文件 |

## 想做一部片（四条路线）

| 文档 | 讲什么 |
|---|---|
| [四条路线总指引](../routes/README.md) | 选路线的唯一判据、一部作品怎么做、仓库地图；路线注册表 [routes.json](../routes/routes.json) |
| [A · 北冥风格路线 · WebGL 三渲二](../routes/a-webgl/README.md) | 手册：最快上手、能力清单、契约、验收、边界与常见坑 |
| [B · 北冥原生 · BNE](../routes/b-native/README.md) | 手册：仓内运行时构建、准备素材、草图帧、出片、画面工艺、源码树锁与目录边界 |
| [C · 北冥代码动画风格 · 86 式](../routes/c-style/README.md) | 手册：C 模版出片、挑风格（[STYLES.md](../routes/c-style/STYLES.md)）、复刻历史作品（[REPLICATE.md](../routes/c-style/REPLICATE.md)）；片名字体见 [fonts/README.md](../routes/c-style/fonts/README.md) |
| [D · 北冥光追 · 物理路径追踪](../routes/d-pathtrace/README.md) | 手册：光追运行时缓存、纯帧号场景、三维微晶 HUD、无损直通出片与常见坑 |
| [导演与画面规范](../routes/directing/README.md) | 导演十步、画面设计、六章工艺（[craft/](../routes/directing/craft/README.md)，含音效设计与拟音 [sound.md](../routes/directing/craft/sound.md)）、阐述与画风锁定模板 |
| [执行面技术分档](TRACKS.md) | 四条路线及离屏执行面各自在哪里运行、做到哪一步、怎么验收 |
| [出片编排 tools/film](../tools/film/README.md) | 子命令、运行目录、出片链、闸门记录、run.json 与退出码 |
| [作品描述 engine/production](../engine/production/README.md) | film.json v2、整数帧时间轴、改切点、交付档位、创作闸门与状态机 |
| [创作闸门与审片](creative-review/README.md) | 什么时候能终渲、什么时候能说「已交付」；生产链 SOP 与审片落分 |
| [渲染器 engine/render](../engine/render/README.md) | 渲染器 v2 规格：页面约定（含 `__RENDER`）、编码链、错误码、镜头缓存与续跑 |
| [离屏出片 docs/offscreen](offscreen/README.md) | A、C 新作品可选的 WebGPU + TSL 同源离屏渲染（Node + Dawn，D12） |
| [配音、字幕与口型](../engine/audio/voice/README.md) | `dialogue.json` 写法、配音服务、字幕与口型提示 |
| [音效设计理论与声学工程手册](audio/SOUND-THEORY.md) | 视听契约、物理建模合成、心理声学掩蔽十二原则与「搜索、合成、编辑、贴合、混音」五段管线定量映射 |
| [GPU 声音引擎规格书](audio/spec-gpu-audio.md) | 四层架构（L1 ERB 声源合成、L4 自动混音、L3 声画裁判、L2 声源铸造厂）的现状、验收线、Go / No-Go 与推进闸门；待拍板设计点集中在其 §7 |
| [渲染与 4K](渲染与4K.md) | 4K 实测与怎么出 4K（含底板分辨率预算） |

## 核心引擎、新制片系统、几何建模与绘制工具

| 文档或入口 | 讲什么 |
|---|---|
| [核心引擎重构规范](specs/2026-12-06-core-refactor-spec.md) | 5 层严格 DAG 架构（`core/foundation/` → `kernel` → `backends` → `comp`/`jobs` → `api`）、`FilmIR v1`、三大通用插件 SPI 与同构 5 动词接口 |
| [核心 5 动词入口 core/api](../core/api/cli.mjs) | 同构 `compile / preview / render / inspect / diff` CLI、SDK、HTTP 与 5 工具 stdio MCP（`node core/api/cli.mjs mcp`） |
| [带渲染的八动词入口](../beiming/api/RENDER.md) | 八动词 MCP 的试渲与出片真出画面：`node beiming/api/render-cli.mjs mcp v4`，出一部片的四步和目前没接通的部分 |
| [Agent 参考手册](AGENT_REFERENCE.md) | 面向 agent 的全量指令优先级、四条路线入口、创作闸门、多代理围栏与权利边界参考 |
| [core-render 拆仓边界](architecture/core-render-split-boundary.md) | Rust `beiming-core-path`（`core-render`）独立拆分仓的 `Cargo.toml`、源码零 `unwrap` 与集成门禁契约 |
| [新系统根目录 beiming/](../beiming/README.md) | 12 个一级组件总览、与 `core/` 5 层 DAG 的兼容边界、三条依赖规则与 `guard.mjs` 守门说明 |
| [制片接口 beiming/api](../beiming/api/README.md) | 给 agent 用的 HTTP 与 stdio MCP 制片服务（23 个路由动词，[OpenAPI](../beiming/api/openapi.json)） |
| [异步推理 beiming/infer](../beiming/infer/README.md) | 外部推理作业协议、内容寻址缓存、内容锁与用量入账 |
| [硬表面核心接管记录](../beiming/bench/takeover/hard-surface/README.md) | 2026-12-08 批准硬表面片型默认切至核心帧源（28 天并行对照期至 2027-01-05）与门禁实测读数 |
| [几何建模内核 packages/forma](../packages/forma/README.md) | 仓内参数化与布尔几何内核（Rust / WASM / CLI / 4 工具 MCP），经 `asset.forma` 卡对接制片系统 |
| [仓内原生运行时 packages/raea](../packages/raea/README.md) | B 路线仓内原生渲染运行时源码（`beiming-raea`，依据 [D21](decisions/2026-12-07-b-route-own-runtime.md) 本地构建到仓外缓存） |
| [逐视角贴图绘制 tools/paint](../tools/paint/cli.mjs) | 视角规划、逐视角出图、图集投射、接缝整合与投射质检记录（`npm run paint`） |
| [DCC 同步 tools/dcc](../tools/dcc/README.md) | 将 GLB 与绘制输出打包为 Blender / Unreal 导入脚本与溯源同步包（`npm run dcc:sync`） |
| [统一 MCP 命令中枢 tools/mcp/hub.mjs](../tools/mcp/hub.mjs) | 推荐的统一 stdio MCP 入口（`node tools/mcp/hub.mjs`，默认提供 10 个工具，配齐 `BEIMING_API_TOKEN` 或 `--include-api` 自动桥接 33 个工具，严格排除人工花费审批） |
| [出片与绘制 MCP 入口 tools/mcp](../tools/mcp/server.mjs) | 面向 `tools/film` 的 5 工具 stdio JSON-RPC MCP 入口（向后兼容，不含人工花费审批） |

## 环境与工作站

| 文档 | 讲什么 |
|---|---|
| [能力与边界自查 tools/capabilities.mjs](../tools/capabilities.mjs) | `npm run capabilities`：离线输出本机真实可用能力、明确边界与 MCP 入口（机器读加 `-- --json`，本机回环服务探测加 `-- --probe-loopback`） |
| [运行环境](ENVIRONMENT.md) | 三平台安装（含 PowerShell 写法）、doctor 与 setup、版本要求、环境变量总表、镜像与离线、存储分层 |
| [在 RTX 工作站上渲染](RTX工作站.md) | 装环境、让 WebGL 用上独显、渲染器与环境变量对照、从控制机远程出片（[tools/remote](../tools/remote/README.md)） |
| [验收与 RTX 5090 执行](routes/validation-and-rtx.md) | 交付契约、阶段门槛、共享工作站的占用检查与证据 |

## 质量、测试与发布

| 文档 | 讲什么 |
|---|---|
| [质量](quality/README.md) | 机器 QA 门 [QA-GATE.md](quality/QA-GATE.md)（命令、每项判据、豁免）、评分标尺 [RUBRIC.md](quality/RUBRIC.md)、已知问题台账 `quality/known-issues.json` |
| [画面基线](style-baselines/README.md) | 回归金标准与认可参照、怎么比、平台键与容差、画面有意改了怎么审批（[POLICY.md](style-baselines/POLICY.md)） |
| [《北冥》认可画面参照](style-baselines/beiming-original@v1/README.md) | 二十帧清单、六张关键帧的登记、画风的几个数 |
| [测试、检查、CI 与发布](../tests/ci/README.md) | 命令、测试放在哪里、每个 job 的本机复现、金标准首次采集、发布步骤、已知问题 |
| [推送前硬包与 GPU 冒烟规范](dev-pre-push-and-gpu-smoke.md) | `npm run check:pre-push` 双档快检、离线轨道策略与远程 GPU 冒烟规则 |
| [引擎测试](../tests/engine/README.md) | 改了 `engine/` 各层之后先跑的单测与 GPU 测试 |
| [CHANGELOG.md](../CHANGELOG.md) | 版本变更记录；会改变《北冥》画面或混音的改动写明镜头 |
| [agent 验收题库](../evals/agent/README.md) | 评测方用：8 道题、无头驱动与回复注入、会话隔离、硬门与评分；做作品的 agent 不需要读 |

## 权利与许可

| 文档 | 讲什么 |
|---|---|
| [THIRD-PARTY.md](../THIRD-PARTY.md) | 上游来源、固定版本与许可义务；B 路线运行时边界、署名区块、派生代码、CC BY 署名、作品站依赖 |
| [rights/](rights/README.md) | 素材授权登记、许可范围、B 路线运行时边界、AI 生成内容标识、合规扫描命令 |

## 想维护案例库与归档

| 文档 | 讲什么 |
|---|---|
| [cases/README.md](../cases/README.md) | 案例库怎么组织、怎么还原、怎么去重 |
| [案例库工具](cases/casebook.md) | `tools/casebook.py` 的子命令、catalog 字段、权利字段与校验 |
| [风格、工程与作品：三个仓库如何合用](cases/comparison.md) | 两套风格库与北冥的源码差异、20 类风格怎么去重 |
| [归档验收记录](cases/verification.md) | 2026-11-07 归档的检查项与结果 |

```sh
npm run cases:check      # 校验 96 条记录与两套风格库快照
npm run test:cases       # 案例库工具与相关规则的测试
```

## 引擎工程与作品站（仅在用户明确要求时）

| 文档 | 讲什么 |
|---|---|
| [引擎工程手册](routes/README.md) | 改引擎、加共享能力的阅读顺序与现状；`npm run plan:check`、`npm run plan:next` |
| [工程待办与分工](routes/work-breakdown.md) | T / H 任务的负责人、依赖、写入范围与完成条件 |
| [数据与模块契约](routes/contracts.md) | film.json、镜头、帧状态、资产与结果的字段约定（FrameState 仍是设计） |
| [取帧方式对比实验](capture-experiment.md) | 截图与「读画布、显卡里转 YUV」的用时和画面一致性实测；没有接入出片链路，脚本 `tools/rtx/capture-bench.mjs` |
| [北冥风格路线工程手册](routes/beiming-style.md)、[原生路线工程手册](routes/raea-native.md)、[北冥光追路线工程手册](routes/pathtrace.md) | A、B、D 路线的引擎层细节、直通管线与历史实验 |
| [原生运行时源码与集成](raea/README.md) | B 路线底层：运行时源码对照、10 秒原生实验、集成设计稿 |
| [命令约定](CLI.md) | 退出码、`--json` 信封、参数规则、全部 npm 脚本的清单与状态 |
| [迁移核验记录](migrations/R15-sample-relocation.md)、[CLI 参数兼容矩阵](migrations/R12-cli-argv.md) | 《北冥》样片归位逐帧核验与工具侧命令行参数解析兼容矩阵 |
| [决定书](decisions/2026-11-10-industrial-baseline.md) | D01–D13：四条路线、FSL 边界、命名、交付档位、创作闸门、运行时版本、存储、AI 标识、离屏出片与物理光追 |
| [核心帧源的源码边界](decisions/2026-11-23-core-source-boundary.md) | D14：核心帧源的路径追踪内核源码进仓库的条件；D13 里源码不进主仓的那一句只管 D 路线 |
| [Blender 主版本与二进制哈希锁定](decisions/2026-11-30-blender-version-lock.md) | D15：帧源、标准答案机与资产工具统一用 Blender 5.2.3，三个平台的可执行文件哈希登记在 `tools/env/spec.json`，由环境体检核对 |
| [架构主干、路线边界与工程治理决定](decisions/2026-12-03-architecture-and-boundaries.md) | D16–D20：页面渲染器主干、内核出帧终态、离屏宿主独立维护、Windows 长期支持与合规流程纪律（D18 的 B 路线迁出条款已由 D21 取代） |
| [B 路线仓内原生运行时与构建锁决定](decisions/2026-12-07-b-route-own-runtime.md) | D21：B 路线保留在主仓内，原生运行时源码置于 `packages/raea/`（`beiming-raea`），经 `runtime.mjs build` 构建到仓外缓存并由 `runtime.lock.json` 锁定 `sourceTree` |
| [作品站产品说明](../site/PRODUCT.md)、[设计说明](../site/DESIGN.md)、[构建契约](../site/CONTRACT.md) | 作品站给谁看、怎么设计、定稿文案与数字出处、构建器做什么 |

## 对外名称与上游项目名

对外（作品站、README、发布说明）只用左列名称，产品名不带 RTX。上游项目名在技术说明、署名区块与许可说明里如实写；部分内部目录和环境变量沿用上游项目名。完整词条见 [GLOSSARY.md](GLOSSARY.md)。

| 对外名称 | 是什么 | 工程里的目录与命令 |
|---|---|---|
| 北冥风格路线 · WebGL 三渲二 | 浏览器里的 WebGL 与 Canvas 2D（或 Node + Dawn 离屏 WebGPU）逐帧出片 | `routes/a-webgl/`、`engine/`、`src/`、`lab/`；后端字段 `three` 或 `webgpu` |
| 北冥原生 · BNE | 通用原生渲染，由仓内 `packages/raea/`（`beiming-raea`）源码构建到仓外缓存运行（D21） | `routes/b-native/`、`engine/native/`、`packages/raea/`、`npm run b:build-runtime`、`npm run b:render`；兼容保留名 `examples/raea/`、`docs/raea/`、`RAEA_BIN` |
| 北冥代码动画风格 · 86 式 | 页面型代码动画的方法库与 C 模版 | `routes/c-style/`；风格库快照在 `cases/vendor/`，来源见 [THIRD-PARTY.md](../THIRD-PARTY.md) |
| 北冥光追 · 物理路径追踪 | 确定性硬件光追与 Compute BVH 物理三维出片，调用上游开源运行时 ThreeRT（MIT） | `routes/d-pathtrace/`、`engine/pathtrace/`；环境变量 `BEIMING_PT_BIN`，后端字段 `pathtrace` |

四条路线都能直接出片，按需求在 A、B、C、D 里选（[routes/README.md](../routes/README.md)）。

## 文档约定

- 每篇文档在标题下面写一行：`> 读者：……｜状态：……｜依据：……`。
- 状态用这几种说法：**导航**、**创作设定**、**实测记录**、**操作手册**、**实施手册**（含待做步骤）、**源码分析**、**设计稿**（接口或目录还没实现）、**归档记录**。
- 依据写核对日期，以及当时的提交、运行包版本或机器；没有重跑的平台不写成新的验证。
- 已输出、技术检查通过、用户认可是三种状态，分开写。
- 数字要能在仓库里查到出处；对外名称按上表；正文不用破折号。
- 改完文档跑 `npm run check:repo`：它核对相对链接、锚点与入口口径。
