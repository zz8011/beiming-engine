<div align="center">

# 北冥引擎 · Beiming Engine

简体中文 · [English](README.en.md)

**代码即影片。**

5 层严格 DAG 核心引擎（`FilmIR v1` / 三大通用插件 SPI / `FramePacket` 零 Base64 帧流），四条确定性出片路线，仓内无头 3D 建模与多视角贴图工具链，确定性声音栈，131 部点开即播的成片，以及面向 Agent 的同构 5 动词接口与 4 套本地 stdio MCP 服务。

造型、光影、墨线、镜头、版式与混音都写成代码，画面只由帧号决定：可重渲、可追溯、可换一种画风重来。<br>
手绘底板、提案原画、AI 生成画面或公有领域影像只作素材，归档作品的来源逐部记录在案例卡里。

<a href="https://cuiyucheng0104-afk.github.io/beiming-engine/"><img src="media/preview.gif" width="100%" alt="《北冥》样片的三个镜头：黄昏江面上的城市与渡轮，戴眼镜的女水手侧影，背上长满海草的鲲从头顶游过。点击进入作品站"></a>

<sub>《北冥》概念样片 · 10 秒 · 有声完整版：<a href="https://github.com/cuiyucheng0104-afk/beiming-engine/releases/tag/v1.0">1080p 与原生 4K</a></sub>

<br>

![three.js](https://img.shields.io/badge/three.js-r170-1d2140?style=flat-square)
![WebGPU / TSL](https://img.shields.io/badge/WebGPU-TSL-1d2140?style=flat-square)
![Rust / WASM](https://img.shields.io/badge/Rust-WASM-1d2140?style=flat-square)
![FFmpeg](https://img.shields.io/badge/FFmpeg-H.264-1d2140?style=flat-square)
![License](https://img.shields.io/badge/code-MIT-1d2140?style=flat-square)

看成片 → [**作品站**](https://cuiyucheng0104-afk.github.io/beiming-engine/) · 查工程与授权 → [案例库](cases/INDEX.md) · 选一条路线做片 → [四条路线](routes/README.md) · 架构规范 → [5 层 DAG 规范](docs/specs/2026-12-06-core-refactor-spec.md) · 给 Agent 派活 → [AGENTS.md](AGENTS.md) / [Agent 参考手册](docs/AGENT_REFERENCE.md) · [成片与素材下载](https://github.com/cuiyucheng0104-afk/beiming-engine/releases/tag/casebook-2026.11) · [文档导航](docs/README.md)

</div>

---

## 最新纯原生 3D 样片：《挑衅 · 九千转》（PROVOKE: 9,000 RPM · 60 秒 · 原生 4K）

<a href="https://github.com/cuiyucheng0104-afk/beiming-engine/releases/tag/gt3rs-v6-2026.12"><img src="site/data/posters/gt3rs-provoke-v6.jpg" width="100%" alt="《挑衅 · 九千转》（PROVOKE: 9,000 RPM）v6 纯原生 3D 样片终章画面：雨夜高架上重刹减速穿过原生渲染的 BEIMING-ENGINE 钢桁架门架。点击打开 GitHub Release 观看与下载"></a>

- **100% 纯原生 WebGL2 3D（1,440/1,440 帧，零视频生成片段）**：基于北冥风格路线 · WebGL 三渲二构建，融合 `MaterialID (0-9)` 4 层独立解耦、Darkroom 2.0 菲涅尔清漆与湿地双层粗糙度、Blender 5.2.3 实拍级机械臂与 A 柱穿窗运镜、全局 `>= 4x` 至 `24x` 离线物理亚帧动态模糊，以及 48 kHz 实车声浪混音。
- **在线观看与下载**：[作品站在线播放](https://cuiyucheng0104-afk.github.io/beiming-engine/#works-webgl-3d) · [GitHub Release（1080p 预览与原生 4K 10-bit 发行版）](https://github.com/cuiyucheng0104-afk/beiming-engine/releases/tag/gt3rs-v6-2026.12) · [案例实录与规格](docs/cases/gt3rs-provoke-v6/README.md) · [0 到 1 全流程操作手册](docs/cases/gt3rs-provoke-v6/WORKFLOW.md)

## 仓库全景：5 大核心能力与衔接方式

| 支柱 | 仓内真实能力 | 核心位置与入口 |
|---|---|---|
| **1. 5 层严格 DAG 核心与四条出片路线** | 面向 Agent 重构的 `core/` 5 层严格 DAG 核心引擎（`FilmIR v1`、三大通用插件 SPI、`FramePacket` 零 Base64 帧流、单进程流式封装、SQLite WAL 作业库与同构 5 动词接口）+ A/B/C/D 四条独立验收路线与画面引擎九层；B 路线原生运行时源码位于仓内 `packages/raea/` 并在仓外构建锁哈希（D21）；硬表面片型路径追踪核心帧源已于 2026-12-08 通过接管门禁（28 天并行对照期至 2027-01-05） | [core/ 架构规范](docs/specs/2026-12-06-core-refactor-spec.md)、[routes/](routes/README.md)、[engine/](engine/render/README.md)、[docs/offscreen/](docs/offscreen/README.md)、[packages/raea/](packages/raea/README.md)、[硬表面接管摘要](beiming/bench/takeover/hard-surface/README.md) |
| **2. 程序化 3D 建模与网格整备** | 仓内纯 Rust/WASM 无头多面体建模内核 `beiming-forma-3d`（约 2.8 MB 原生 / 约 1.1 MB WASM，声明式 `Forma-Pipe` 管线、流形布尔、QEM 减面、零 GPU 4 视角预览、GLB/STEP/3MF/STL/SVG 导出）+ `engine/form/` 网格修复、重拓扑、BVH、SDF/AO、UV、物理审计与事务回滚 | [packages/forma/](packages/forma/README.md)、[`engine/form/`](engine/form)、`npm run forma:smoke` |
| **3. 多视角贴图绘制、PBR/KTX2 与 DCC 同步** | 本机可断点续画的逐视角投射绘制（程序化回退或本地 ComfyUI `127.0.0.1:8188` 回环直连），输出 `atlas.png`、`provenance.json` 与投影质检 `projection.json`；实验性干跑优先 DCC 同步包导出 Blender 与 Unreal 导入脚本 | [`tools/paint/cli.mjs`](tools/paint/cli.mjs)、[tools/dcc/](tools/dcc/README.md)、`npm run paint`、`npm run dcc:sync` |
| **4. 确定性声音、拟音、配音与声源路由** | 统一声源路由 `resolve_sfx.py` 与 `audio.lock.json` 哈希锁（本地 BYO、参数 `.bne`、CC0 与程序化回退）、96 带 ERB 合成、本机 GPU 声源铸造、配音字幕口型（`dialogue.json`）、`packages/audio/` 内存单遍 BS.1770-4 响度与 4x 多相 FIR 真峰值母带、响度质检与声画拍点核对 | [`engine/audio/resolve_sfx.py`](engine/audio/resolve_sfx.py)、[`packages/audio/`](packages/audio)、[配音与字幕](engine/audio/voice/README.md)、`npm run audio:qa` |
| **5. 自动质检、像素基线与 Agent 控制面** | 统一出片编排与交付 QA 门（`tools/film/`、`tools/qa/`）、回归金标准像素锁、131 部展示成片与 96 条可还原归档；`core/api/` 同构 5 动词 SDK/CLI/MCP/HTTP 与 `beiming/` 薄兼容制片子系统协同并存（12 个一级组件、72 张技术卡含 `asset.forma`、`beiming/api` 23 动词、`beiming/infer` 异步推理内容锁与作业账本） | [`core/api/`](core/api)、[beiming/](beiming/README.md)、[beiming/api/](beiming/api/README.md)、[beiming/infer/](beiming/infer/README.md)、[QA 判据](docs/quality/QA-GATE.md) |

### 核心引擎：5 层严格 DAG 架构（`core/`）

`core/` 按单向无环依赖分为 5 层（6 个模块目录），与作为旧入口薄兼容适配层的 `beiming/`（含 `beiming/api` 与 `beiming/infer`）协同并存：

| 模块 | 职责与核心能力 | 关键入口 |
|---|---|---|
| **`core/foundation/`** | 零外部依赖基础层（仅 Node 标准库）：随机后缀原子落盘、环境变量配置收拢、NDJSON 结构化日志、子进程树管理、崩溃一键复现包与 `node:sqlite` 运行时封装 | [`core/foundation/index.mjs`](core/foundation/index.mjs) |
| **`core/kernel/`** | 零外部依赖纯函数内核：`FilmIR v1` 确定性编译器（整数帧、有理数 FPS、内容哈希锁）与三大通用插件 SPI（`PackProvider`、`RenderBackend`、`JobStore & ClusterExecutor`） | [`core/kernel/film-ir.mjs`](core/kernel/film-ir.mjs)、[`core/kernel/spi.mjs`](core/kernel/spi.mjs) |
| **`core/backends/`** | 统一 `FramePacket` 零 Base64 内存帧流：Node + Dawn 离屏 WebGPU、`5.3x` 提速 WebSocket 二进制 `page` 通道，并通过 `RenderBackend` SPI 统一衔接 Blender 5.2.3 与 `pathtrace`（`core-render` 拆仓边界见 [拆仓契约](docs/architecture/core-render-split-boundary.md)） | [`core/backends/frame-packet.mjs`](core/backends/frame-packet.mjs)、[`core/backends/webgpu/`](core/backends/webgpu)、[`core/backends/page/`](core/backends/page) |
| **`core/comp/`** | 零落盘内存合成与流式封装：预烘焙 LUT、`alpha_over_srgb8` 全不透明快路径（WASM SIMD128 与多线程池）、单进程 FFmpeg `rawvideo` 流式封装与 `faststart` 检查，对接 `core/api` 的 `inspect` / `diff` | [`core/comp/alpha-over.mjs`](core/comp/alpha-over.mjs)、[`core/comp/stream-mux.mjs`](core/comp/stream-mux.mjs) |
| **`core/jobs/`** | 默认单机 `node:sqlite` WAL 单调 `epoch` 围栏 `JobStore`、`LocalExecutor`、可插拔 executor 扩展点与旧作业存储薄适配器 `legacy-adapter.mjs` | [`core/jobs/index.mjs`](core/jobs/index.mjs)、[`core/jobs/sqlite-store.mjs`](core/jobs/sqlite-store.mjs) |
| **`core/api/`** | 同构 5 动词（`compile` / `preview` / `render` / `inspect` / `diff`）SDK / CLI / 5 工具 stdio MCP / HTTP 兼容网关（`http-compat.mjs`），提供 5 要素自解释报错与 JSON Patch 修复建议 | [`core/api/cli.mjs`](core/api/cli.mjs)、[`core/api/mcp.mjs`](core/api/mcp.mjs) |

**一条典型的端到端衔接链路**：先用 `packages/forma` 生成水密 `.glb` 道具模型 → 经 `npm run film -- paint-plan` / `paint-approve` / `paint-act`（或 `npm run paint`）完成多视角贴图投射与 `npm run qa -- projection` 质检 → 按需通过 `npm run dcc:sync` 同步给 Blender/Unreal，或直接放进 `films/<名字>/` 用 `npm run film -- build` 与 `engine/audio/` 合成出片，也可以经 `core/api`（5 动词）或 `beiming/api`（23 动词兼容层）走契约化 Agent 制片闭环。

## 能力边界与前置条件

| 维度 | 现在就能做到 | 明确边界与前置条件 |
|---|---|---|
| **执行形态与托管** | 全部能力在本地工作站或自建 CI 上确定性离线运行；支持 `npm run serve` 本地回环预览 | 仓库不提供云端托管服务，也不是 60fps 桌面交互剪辑或 3D 拖拽雕塑编辑器 |
| **5 层 DAG 与旧体系并存** | `core/` 5 层严格 DAG 核心、四条既有出片路线（`routes/` + `engine/` + `tools/film/`）与 `beiming/` 薄兼容制片子系统均可独立运行 | `beiming/` 作为旧入口薄兼容适配层与 `core/` 协同并存，由 [`beiming/kernel/guard.mjs`](beiming/kernel/guard.mjs) 严格隔离新旧目录依赖；`beiming/sources/core/` 目前面向草稿与基准场景包，硬表面片型接管处于 2026-12-08 起 28 天并行对照窗口 |
| **渲染运行时与硬件** | A、C 路线默认只需 Node 22+、FFmpeg 7+ 与锁定的无头浏览器（可选 Node + Dawn 离屏 WebGPU）；`packages/forma` 内置 WASM 零 GPU 可跑 | B 路线需本机编译仓内 `packages/raea/`（Rust、Bun 与 GPU 驱动，产出在仓外并由 `RAEA_BIN` 指向，D21）；D 路线需另备 MIT 运行时 `BEIMING_PT_BIN`（ThreeRT）；Blender 帧源与 `dcc:sync --live blender` 需锁定版 Blender 5.2.3（D15） |
| **AI 绘制、声源与审片** | `tools/paint` 默认支持纯程序化或仅连本机回环 `127.0.0.1:8188` 的 ComfyUI（不外发提示词）；`beiming/infer/` 支持内容锁缓存复现 | 涉及收费云端绘制的 `film paint-approve` 必须记录人类原话审批单，Agent MCP 入口刻意不暴露该动词；`audio:foundry` 需至少 18 GiB 空闲显存；视觉审片（L5）未配视觉模型时诚实记为未运行，绝不冒充通过 |
| **创作闸门与权利红线** | 支持三态分离（已输出 / 技术检查通过 / 用户认可）与全自动机器 QA 校验 | D08 三道创作闸门（风格关键帧、动态预演、终渲）只能由用户原话放行；归档中标记内部权利的素材禁止用于新作品或对外物料；含 AI 生成内容须按 [docs/rights/aigc.md](docs/rights/aigc.md) 标识 |

## 四条出片路线

| 路线 | 定位 | 手册 |
|---|---|---|
| **A · 北冥风格路线 · WebGL 三渲二** | 北冥画风的确定性三渲二：程序化造型、三档卡通着色、屏幕空间墨线、Kuwahara 笔触与底板视差（新片可选 `--renderer offscreen` 离屏 WebGPU） | [routes/a-webgl](routes/a-webgl/README.md) |
| **B · 北冥原生 · BNE** | 通用原生渲染（render anything），可复用北冥资产而不限北冥画风；作品写成 TSX 编排文件，由仓内 `packages/raea/` 构建到仓外缓存的原生 GPU 运行时逐帧渲出（D21） | [routes/b-native](routes/b-native/README.md) |
| **C · 北冥代码动画风格 · 86 式** | 页面型代码动画的方法库与 C 模版（含 33 式可执行工艺风格卡）；与 A 共用页面或离屏渲染器，不是另一个 GPU 后端 | [routes/c-style](routes/c-style/README.md) |
| **D · 北冥光追 · 物理路径追踪** | 确定性的物理三维渲染：全局光照、面光源软阴影、拉丝金属与体积特效，调用外部 MIT 路径追踪运行时（`BEIMING_PT_BIN`） | [routes/d-pathtrace](routes/d-pathtrace/README.md) |

选路线的唯一判据见 [routes/README.md](routes/README.md)，各路线执行面与进展见 [docs/TRACKS.md](docs/TRACKS.md)。四条路线分别验收，证据不混用。

## 画面怎么保证可复现

- **只认帧号**：影片代码不读墙钟，随机数使用固定种子，任何一帧都能单独重渲或多路并行；多路分段出片前用 `npm run determinism -- films/my-film --seams --workers 4` 核对接缝。
- **一份作品描述**：既有路线作品以 `film.json` 为唯一时间源，新架构核心以 `FilmIR v1` 展开确定性计划与内容哈希锁，镜头与事件一律整数帧（[engine/production](engine/production/README.md)）。
- **自动质检**：出片链末尾自动核对帧数、尺寸、音轨、解码与页面文字（[判据](docs/quality/QA-GATE.md)）。
- **画面基线**：改动共享画面须与登记基准帧逐像素比对，有意变更须人工审批（[规则](docs/style-baselines/POLICY.md)）。
- **三道闸**：启用人工审片时，风格关键帧与动态预演须确认或有效豁免，终渲须用户认可后才可写「已交付」（[创作闸门](docs/creative-review/README.md)）。

## 引擎九层

A、C 两条路线共用的画面引擎按职责分九层：

| 层 | 做什么 | 代码 |
|---|---|---|
| **形** | 轮廓放样、翼型胸鳍、脊波游动、种子散布，以及网格修复、重拓扑、BVH、SDF/AO、UV、物理审计与事务化操作 | [`engine/form`](engine/form) |
| **光** | 三色分档卡通着色、量化阴影、边缘光与下方补光，可叠斑驳与风化表面层 | [`engine/shade`](engine/shade) |
| **景** | 绘画底板作为三维空间面片与穹顶分层，镜头运动自然产生视差，含多视角规划 | [`engine/stage`](engine/stage) |
| **笔** | 屏幕空间墨线、空气透视、泛光、调色、Kuwahara 笔触、纸纹颗粒与投影质检 | [`engine/look`](engine/look) |
| **人** | Canvas 2D 逐笔画人物（路径、可变宽墨线、渗色斑驳）与多视角图集投射整合 | [`engine/paint`](engine/paint) |
| **界** | 显示层与毛笔片名，最后一层合成，永远清晰 | [`engine/overlay`](engine/overlay) |
| **时** | 分层时钟与确定性数学、随机工具 | [`engine/core`](engine/core) |
| **声** | 确定性音效路由、ERB 与 `.bne` 合成、混音、响度与拍点质检、配音与字幕 | [`engine/audio`](engine/audio) |
| **片** | 无头浏览器逐帧截图、多路并行与 FFmpeg 编码封装 | [`engine/render`](engine/render) |

九层之外，`engine/` 还包含 [`production`](engine/production/README.md)（作品描述与创作闸门）、[`offscreen`](docs/offscreen/README.md)（WebGPU/TSL 离屏宿主）、[`native`](routes/b-native/README.md)（B 路线制作层与运行时构建锁）和 [`pathtrace`](routes/d-pathtrace/README.md)（D 路线出片入口）。

## 快速开始

需要 Node.js >= 22（推荐 24，见 `.nvmrc`）、FFmpeg >= 7（带 libx264）与 Python 3.12。以下命令都在仓库根目录执行，完整环境与变量见 [docs/ENVIRONMENT.md](docs/ENVIRONMENT.md)。

### 1. 首次安装与做一部新片

```sh
npm ci
npm run setup                                    # 安装依赖、锁定无头浏览器与仓内 Python 3.12 虚拟环境 (.venv)
npm run env:doctor -- --route a                  # 只读环境体检；缺依赖退出 3 并列出修复命令
npm run new -- a my-film --title 晨渡            # 从路线模版生成 films/my-film/；b、c、d 同理
npm run fonts:fetch                              # 仅 A 路线首次需要：取回锁定的 OFL 字体（不进 git）
npm run fonts:subset -- films/my-film            # 仅 A 路线需要：按 film.json 文字生成子集
npm run film -- build films/my-film              # 出工作版，产物在 films/my-film/out/<run-id>/
```

加 `--final` 生成终渲成片并执行自动质检，完整子命令见 [tools/film/README.md](tools/film/README.md)。B 路线首次出片前先运行 `npm run b:build-runtime` 从仓内 `packages/raea/` 构建原生运行时。任何页面满足以下 4 项最小约定即可逐帧出片（详见 [engine/render/README.md](engine/render/README.md)）：

```js
window.DUR = 10;                 // 时长（秒）
window.render = t => { … };      // 把画面画到时刻 t，必须确定性
window.READY = true;             // 贴图、字体、着色器全部就绪
window.TEXTS = t => [ … ];       // 可选：该时刻画面上的文字，供检查
```

### 2. 3D 建模、多视角贴图绘制与 DCC 同步

```sh
npm run forma:smoke                              # 验证仓内纯 Rust/WASM 3D 建模内核 packages/forma
node packages/forma/bin/beiming-forma.mjs spec   # 查看 Forma-Pipe 紧凑语法说明
npm run paint -- --help                          # 查看本机多视角投射绘制工具选项
npm run film -- paint-plan --help                # 查看作品内绘制计划、审批与后台执行命令
npm run dcc:sync -- --help                       # 查看 Blender / Unreal 同步包导出选项
```

### 3. 给 Agent 接入：仓内 4 套 MCP 服务

当前仓库按职责提供 4 套独立 stdio MCP 服务（均仅在本地运行，不提供云端托管）：

| MCP 服务 | 启动入口 | 覆盖范围与权限边界 |
|---|---|---|
| **`core-api`** | `node core/api/cli.mjs mcp` | 5 层 DAG 核心的同构 5 动词零依赖 stdio JSON-RPC 2.0 MCP（`compile`、`preview`、`render`、`inspect`、`diff`，实现见 [`core/api/mcp.mjs`](core/api/mcp.mjs)），面向 `FilmIR v1` 计划校验、抽帧预览、零落盘渲染与质检比对；独立启动可直接运行 `compile`、`inspect`、`diff`，而 `preview` 与 `render` 因默认 `DEFAULT_BACKEND_REGISTRY` 仅含抛出 `ENV_BACKEND_MISSING` 的内置占位符，须由宿主经 `createMcpServer({ backendRegistry })` 或 `runCli(argv, { backendRegistry })` 注入具体 `RenderBackend` 实现后方可执行 |
| **`beiming-api`** | `node beiming/api/cli.mjs mcp` | 由 `beiming/api/contract.mjs`（[OpenAPI](beiming/api/openapi.json)）单源生成的 23 个制片动词（建片、补丁、渲染、查询、联系表、验片、交付与委托编排），经本地 HTTP 服务与工作区令牌运行 |
| **`beiming-film`** | `node tools/mcp/server.mjs` | 暴露 5 个制片/绘制后台工具（`film_job_status`、`film_job_cancel`、`film_paint_plan`、`film_paint_act`、`film_paint_status`），刻意不暴露 `paint-approve` 以守住人工花钱审批 |
| **`forma-mcp`** | `node packages/forma/bin/beiming-forma-mcp.mjs` | 4 个纯本地 Rust/WASM 3D 建模工具（`eval`、`inspect`、`tx`、`export`，约 1,006 `o200k` token），可直接导出 `.glb` 与内联 4 视角预览 PNG |

启动 `core-api`、`beiming/api` 与其余 MCP 入口示例（详见 [beiming/api/README.md](beiming/api/README.md)）：

```sh
node core/api/cli.mjs --help                                                    # 查看 core-api 5 动词 CLI 与 mcp 子命令用法
node core/api/cli.mjs mcp                                                       # 启动 core-api 5 工具 stdio MCP（独立启动可直接 compile/inspect/diff；preview/render 须注入 backendRegistry）
node beiming/api/cli.mjs issue-token --data-dir out/.beiming-api                # 签发账户令牌，仅显示这一次
node beiming/api/cli.mjs serve --data-dir out/.beiming-api --port 8787          # 启动本地回环服务（另开终端执行后续命令）
export BEIMING_API_URL=http://127.0.0.1:8787 BEIMING_API_TOKEN=bma_xxxx         # 替换为真实令牌；PowerShell 用 $env:NAME = '值'
node beiming/api/cli.mjs --list-verbs                                           # 列出 23 个制片动词
node beiming/api/cli.mjs mcp                                                    # 启动 beiming-api stdio MCP
node tools/mcp/server.mjs --help                                                # 查看 beiming-film 5 工具 stdio MCP
node packages/forma/bin/beiming-forma-mcp.mjs                                   # 启动 forma-mcp 4 工具 stdio MCP（供 MCP 客户端按 stdin/stdout 接入）
```

### 4. 重建《北冥》样片、浏览作品站与还原归档

```sh
npm run beiming:build                                      # 生成 10 秒 1920x1040 样片 out/beiming.mp4
npm run beiming:build -- --4k                              # 生成 3840x2080 工作版 out/beiming_4k.mp4
npm run serve                                              # http://127.0.0.1:8080/ 本地预览《北冥》与 ?test= 模块页
npm run site:build                                         # 构建本地作品站到 out/site/
npm run site:serve                                         # http://127.0.0.1:8090/ 浏览作品站
npm run cases:list                                         # 列出 96 条归档记录与权利状态
npm run cases:check                                        # 核对归档源码哈希、素材引用与清单
npm run cases:restore -- style-02-watercolor --source-only # 仅还原源码到 out/casebook/；带素材加 --download
```

《北冥》样片源码见 [films/beiming-10s](films/beiming-10s/README.md)，作品站离线预览见 [site/CONTRACT.md](site/CONTRACT.md)。仓库需以 LF 检出（`.gitattributes` 已固定），Windows 注意事项见 [THIRD-PARTY.md 第 5 节](THIRD-PARTY.md#5-windows-注意)。

## 作品与归档

| 内容 | 数量 | 说明 |
|---|---:|---|
| 作品站展示 | 131 部 | 北冥风格三渲二短片 1 部（《挑衅 · 九千转》PROVOKE: 9,000 RPM，60 秒原生 4K 样片）、北冥代码动画风格 99 部（含 33 式可执行工艺风格卡与 10 秒纯代码短片，托管于 [styles-33-2026.12](https://github.com/cuiyucheng0104-afk/beiming-engine/releases/tag/styles-33-2026.12)）、PPT 故事介绍片 7 部、发布会动画 24 部（WONDER 项目案例，只发布成片），均有观看预览 |
| 仓库归档 | 96 条 | 95 个创作与实验工程，加 1 组共用资源；含画风实验与技术预演，不是 96 部正式作品。作品站前两类共 73 部均在归档中 |

《北冥》登记的图像素材只有 13 张底板（正片加载其中 12 张，AI 生成后人工整理，来源见 [assets/plates/plates.json](assets/plates/plates.json)；纸纹来历标为「待补」），配乐采用 CC0 采样乐器代码编排（见 [audio/CREDITS](audio/CREDITS)），其余 3D 造型、墨线、光影、显示层与音效全部由代码生成。4K 实测与放大策略见 [docs/渲染与4K.md](docs/渲染与4K.md)。

## 仓库地图

```text
core/       5 层严格 DAG 核心引擎：foundation / kernel (FilmIR v1 与 3 大 SPI) / backends (FramePacket) / comp / jobs / api (5 动词)
routes/     四条出片路线：总指引、注册表 routes.json、四份手册与模版、导演方法
films/      具体作品目录（由 npm run new 生成；films/<名字>/out/ 不提交）
engine/     画面引擎九层 + production / offscreen / native / pathtrace / audio
packages/   仓内子包：BS.1770-4 音频母带 packages/audio/、纯 Rust/WASM 3D 建模内核 packages/forma/ 与 B 路线运行时 packages/raea/
beiming/    契约制片子系统与旧入口薄兼容适配层（12 个一级组件）：kernel / sources (含 core) / host / comp / observe / verify / cards / bench / calib / infer / api / jobs
tools/      出片编排 film/、多视角绘制 paint/、DCC 同步 dcc/、制片 MCP mcp/、质检 qa/、规范检查 repo-check/、合规 compliance/、评测 eval/、环境与案例工具
site/       作品站源码，构建输出至 out/site/
cases/      96 条归档记录：entries/ previews/ source/ vendor/ catalog.json
tests/      契约、治理、渲染、不变量与混沌压测、工具测试
evals/      Agent 验收题库与评测记录
skills/     随仓分发的 Agent 技能（另有 .claude/skills/）
docs/       全仓文档，统一索引见 docs/README.md，完整命令清单见 docs/CLI.md
lab/        模块自测页（?test=<名字>）
src/        历史链接兼容转发，指向《北冥》样片模块
assets/ audio/ fonts/ media/   绘画底板与纸纹、《北冥》音频、字体子集与许可、宣传媒体
examples/   B 路线的《北冥》10 秒例片（目录名沿用兼容保留名）
```

## 维护者验证、CI 与发布

仓库全部 115 个 npm 脚本登记于 [docs/CLI.md](docs/CLI.md)，本机复现与发版流程见 [tests/ci/README.md](tests/ci/README.md)。日常提交常用校验：

```sh
npm test                                         # 跑全部 Node 与 Python 测试（缺前置环境自动跳过并说明）
npm run check                                    # 跑全量检查（规范、合规、案例、日志片段等）
npm run check:repo                               # 仅跑 104 条仓库规范检查
npm run check:pre-push                           # 跑推送前双档快检（架构守卫、lint、变更日志与核心规则）
npm run comp:scan                                # 扫描凭据、本机路径与许可边界
npm run changelog:check                          # 校验 changelog.d/ 片段（不直接改 CHANGELOG.md）
```

每个 PR 触发 `.github/workflows/ci.yml`（单元测试、规范检查、无显卡软件渲染模版冒烟、三平台环境自检及 PowerShell/中文路径检查）；推送 `v*` 标签触发 `.github/workflows/release.yml` 生成草稿 Release。

## 权利与许可

- 仓库自有代码以 [MIT](LICENSE) 发布。第三方代码、字体与采样的来源和许可逐项列在 [THIRD-PARTY.md](THIRD-PARTY.md)。
- 北冥原生 · BNE 的原生运行时源码位于仓内 `packages/raea/`（`beiming-raea`），经 `node engine/native/runtime.mjs build` 构建到仓外缓存目录并由 `RAEA_BIN` 指向，编译产物不提交进 git（见 [REUSE.toml](REUSE.toml)、[D21](docs/decisions/2026-12-07-b-route-own-runtime.md) 与 [docs/rights/fsl-boundary.md](docs/rights/fsl-boundary.md)）。
- 仓内 3D 建模子包 `packages/forma/` 的许可边界与构建说明见 [packages/forma/README.md](packages/forma/README.md) 与 [REUSE.toml](REUSE.toml)。
- 北冥光追 · 物理路径追踪调用第三方开源路径追踪运行时 ThreeRT（meshy-dev/ThreeRT，MIT），运行包不随仓库分发。新系统核心帧源的路径追踪内核派生自 ThreeRT（MIT，版权归 Meshy LLC）与 Blender Cycles（BSD-3-Clause 与 Apache-2.0，版权归各文件头注明的作者）。
- 归档案例的技术状态、用户认可与权利状态相互独立，客户与 IP 相关内部素材默认不还原，不得用于新作品或对外物料（[授权登记](docs/rights/register.md)）。

## Star History

<a href="https://www.star-history.com/?repos=cuiyucheng0104-afk%2Fbeiming-engine&type=date&legend=top-left">
 <picture>
   <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/chart?repos=cuiyucheng0104-afk/beiming-engine&type=date&theme=dark&legend=top-left" />
   <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/chart?repos=cuiyucheng0104-afk/beiming-engine&type=date&legend=top-left" />
   <img alt="Star History Chart" src="https://api.star-history.com/chart?repos=cuiyucheng0104-afk/beiming-engine&type=date&legend=top-left" />
 </picture>
</a>
