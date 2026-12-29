<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/zz8011/beiming-engine/main/docs/brand/kun-emblem-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/zz8011/beiming-engine/main/docs/brand/kun-emblem-light.svg" />
  <img src="https://raw.githubusercontent.com/zz8011/beiming-engine/main/docs/brand/kun-emblem-dark.svg" alt="北冥鲲图腾 · Beiming Kun Emblem" width="180" />
</picture>
<br />
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/zz8011/beiming-engine/main/docs/brand/wonderx-wordmark-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/zz8011/beiming-engine/main/docs/brand/wonderx-wordmark-light.svg" />
  <img src="https://raw.githubusercontent.com/zz8011/beiming-engine/main/docs/brand/wonderx-wordmark-dark.svg" alt="WonderX" width="200" />
</picture>

# 北冥引擎 · Beiming Engine

[English](https://github.com/zz8011/beiming-engine/blob/main/README.md) · 简体中文

**代码即影片。所想，即所见。**

`Code to Video` · `Deterministic Cinema Engine`<br>
北冥化鲲为鹏，以工程的极致确定性隐于幕后，消除靠运气抽盲盒的失控感，让想象毫厘不差地落地。

5 层严格 DAG 核心引擎（`FilmIR v1` / 三大通用插件 SPI / `FramePacket` 零 Base64 帧流），四条确定性出片路线，仓内无头 3D 建模与多视角贴图工具链，确定性声音栈，131 部点开即播的成片，以及给 Agent 用的一个 MCP 入口（八个工具）和四家 agent 工具的插件。

造型、光影、墨线、镜头、版式与混音皆写成代码，画面只由帧号决定：可重渲、可追溯、可换一种画风重来。<br>
器以载道，向深处掘，不向大处喧；九十分以下，皆无尊严；表达的判断永远归人。<br>
手绘底板、提案原画、AI 生成画面或公有领域影像只作素材，归档作品的来源逐部记录在案例卡里。

<a href="https://github.com/zz8011/beiming-engine/blob/main/films/beiming-10s/README.md"><img src="https://raw.githubusercontent.com/zz8011/beiming-engine/main/media/preview.gif" width="100%" alt="《北冥》样片的三个镜头：黄昏江面上的城市与渡轮，戴眼镜的女水手侧影，背上长满海草的鲲从头顶游过。点击查看样片工程与重建说明"></a>

<sub>《北冥》概念样片 · 10 秒 · <a href="https://github.com/zz8011/beiming-engine/blob/main/films/beiming-10s/README.md">样片工程与重建</a> · <a href="https://github.com/zz8011/beiming-engine/releases">发行版</a></sub>

<br>

![three.js](https://img.shields.io/badge/three.js-r187-8C5F17?style=flat-square&labelColor=211F1C)
![WebGPU / TSL](https://img.shields.io/badge/WebGPU-TSL-B07D2B?style=flat-square&labelColor=211F1C)
![Rust / WASM](https://img.shields.io/badge/Rust-WASM-302E2A?style=flat-square&labelColor=211F1C)
![FFmpeg](https://img.shields.io/badge/FFmpeg-H.264-8C5F17?style=flat-square&labelColor=211F1C)
![License](https://img.shields.io/badge/code-MIT-ECC372?style=flat-square&labelColor=211F1C)

[**WonderX 官网**](https://wonderx.video) · 查工程与授权 → [案例库](https://github.com/zz8011/beiming-engine/blob/main/cases/INDEX.md) · 选一条路线做片 → [四条路线](https://github.com/zz8011/beiming-engine/blob/main/routes/README.md) · 架构规范 → [5 层 DAG 规范](https://github.com/zz8011/beiming-engine/blob/main/docs/specs/2026-12-06-core-refactor-spec.md) · 给 Agent 派活 → [AGENTS.md](https://github.com/zz8011/beiming-engine/blob/main/AGENTS.md) / [Agent 参考手册](https://github.com/zz8011/beiming-engine/blob/main/docs/AGENT_REFERENCE.md) · [发行版](https://github.com/zz8011/beiming-engine/releases) · [文档导航](https://github.com/zz8011/beiming-engine/blob/main/docs/README.md)

</div>

---

## 这是什么

北冥把一部影片写成代码：造型、光影、镜头、版式和混音都是程序，逐帧渲染、合成、封装成视频。画面只由帧号决定，任何一帧都能单独重渲，换一种画风只改代码。它是给 agent 用的确定性出片管线：Claude Code、Codex、Cursor、Gemini 命令行接上一条连接，就能交一份影片文档，试渲一帧，出整片，再读回结果。

| 今天能用 | 还做不到 |
|---|---|
| `npm install -g beiming-engine-server` 装好就能做片：在放片子的文件夹里运行一次 `beiming setup`，四条出片路线、声音、自动质检和审片记录都用 `beiming` 一个命令 | D 路线要另备路径追踪运行时；北冥自己的模型（鲲、鹏等）是《北冥》的源码，只在仓库里有 |
| 同一个包还能体检本机、做无头三维建模（`beiming for3d`），并把北冥接到 agent 上 | B 路线的渲染程序在装包或 `beiming setup` 时自动拉取，都没拉到要补跑一次 `beiming install r3d` |
| agent 经 `beiming mcp connect` 的八个工具建工作区、试渲一帧、出整片 | 这条连接只接通了出片；验收、交付、审片等动作还没接上（[逐项清单](https://github.com/zz8011/beiming-engine/blob/main/beiming/api/RENDER.md)） |
| 不用显卡就能跑的三维建模内核，本机多视角贴图绘制；全部在本机或自建 CI 上离线运行 | 不提供云端托管，也不是拖拽式的剪辑或建模软件 |

<a href="https://github.com/zz8011/beiming-engine/blob/main/docs/cases/gt3rs-provoke-v6/README.md"><img src="https://raw.githubusercontent.com/zz8011/beiming-engine/main/site/data/posters/gt3rs-provoke-v6.jpg" width="100%" alt="《挑衅 · 九千转》（PROVOKE: 9,000 RPM）v6 纯原生 3D 样片终章画面：雨夜高架上重刹减速穿过原生渲染的 BEIMING-ENGINE 钢桁架门架。点击查看案例规格"></a>

<sub>《挑衅 · 九千转》（PROVOKE: 9,000 RPM）· 60 秒 · 原生 4K · 1,440 帧全部由代码渲染，没有一段生成视频 · <a href="https://github.com/zz8011/beiming-engine/blob/main/docs/cases/gt3rs-provoke-v6/README.md">规格</a> · <a href="https://github.com/zz8011/beiming-engine/blob/main/docs/cases/gt3rs-provoke-v6/WORKFLOW.md">从零到成片的做法</a> · <a href="https://github.com/zz8011/beiming-engine/releases">发行版</a></sub>

**Open-Core 边界**

本仓库遵循清晰的开源核心边界，只承载确定性制片内核与本地工具链。

| 层级 | 定位 | 边界说明 |
|---|---|---|
| **Layer 1 · 母体与理念** | [**WonderX 万有戏**](https://wonderx.video) | 「万物有戏，各有知音」「所想，即所见」；由一线影视工业资深力量与新生代图形学/AI 引擎工程师共建，坚持审美判断永远归人 |
| **Layer 2 · 开源确定性内核** | `zz8011/beiming-engine`（MIT） | 本仓库：`Code to Video` 确定性、可追溯、逐层可控的数字制片引擎，离线运行于个人工作站与自建 CI |
| **Layer 3 · 商业云与合规扩展** | 由 WonderX 另行提供（闭源） | 面向企业级规模化制片、托管调度、协作工作台与合规交付的商业云扩展层；单向只读依赖开源内核，不随本仓分发 |

## 四条上手路

四条路都从同一步开始：让本机有 `beiming` 命令。需要 Node.js >= 22（推荐 24，见 `.nvmrc`）和 FFmpeg >= 7（带 libx264），各平台的装法见 [docs/SETUP.md](https://github.com/zz8011/beiming-engine/blob/main/docs/SETUP.md)。

接到 agent 上、做片、建模（第 1、2、3 条路），装 npm 包就够：

```sh
npm install -g beiming-engine-server
beiming doctor    # 只读体检：缺什么，逐条给出修复命令
```

装包时 `postinstall` 会自动尝试拉取当前平台的 B 路线预编译原生运行时。npm 12 起默认不跑安装脚本，会提醒有 3 个包的脚本被拦下：不用管，`beiming setup` 会补上。失败或离线都不挡安装，可随时补跑 `beiming install r3d`。做片还要 uv 或 Python 3.12，声音和字体用。

改引擎、重建样片（第 4 条路）要检出仓库：

```sh
git clone https://github.com/zz8011/beiming-engine && cd beiming-engine
npm ci
npm link          # 之后在任何目录都能用 beiming
beiming setup     # 装无头浏览器和仓库里的 Python 环境
beiming doctor
```

### 1. 接到你的 agent 上

装插件会带上三个技能（[做一部片](https://github.com/zz8011/beiming-engine/blob/main/skills/beiming-film/SKILL.md)、[三维建模](https://github.com/zz8011/beiming-engine/blob/main/skills/beiming-model/SKILL.md)、[写着色器](https://github.com/zz8011/beiming-engine/blob/main/skills/beiming-tsl/SKILL.md)）和一条连接；只想要连接就用右边一列。两种装法连的都是 `beiming mcp connect`，所以都要先让本机有 `beiming` 命令。

| 工具 | 装插件 | 只登记连接 |
|---|---|---|
| Claude Code | `claude plugin marketplace add zz8011/beiming-engine`<br>`claude plugin install beiming@beiming` | `beiming mcp setup claude --yes` |
| Codex | `codex plugin marketplace add zz8011/beiming-engine`<br>`codex plugin add beiming@beiming` | `beiming mcp setup codex --yes` |
| Gemini 命令行 | `gemini extensions install https://github.com/zz8011/beiming-engine` | `beiming mcp setup gemini --yes` |
| Cursor | 没有从命令行装插件的办法，清单在 `.cursor-plugin/plugin.json` | `beiming mcp setup cursor --yes`（写进当前项目的 `.cursor/mcp.json`） |

`beiming mcp setup <工具>` 不加 `--yes` 只打印将要做的事，不改任何配置。装插件目前会把整个仓库复制一份（约 440 MB）。

接上之后 agent 有八个引擎工具（`capabilities`、`index`、`compile`、`probe`、`run`、`inspect`、`diff`、`job`），且 `beiming mcp setup <工具>` 会一并登记内置三维建模 MCP（`beiming for3d mcp`，含 4 个工具）。出一部片的顺序是 `compile` 交影片文档，`probe` 试渲一帧，`run` 出整片，`job` 查进度；每一步的写法和目前没接通的部分见 [beiming/api/RENDER.md](https://github.com/zz8011/beiming-engine/blob/main/beiming/api/RENDER.md)。

别人写的渲染后端可以当插件装上，不用改北冥的代码：`beiming plugin add <目录>`，装上后在能力清单里看得到，也能用它出片。写法和一个最小示例见 [docs/PLUGINS.md](https://github.com/zz8011/beiming-engine/blob/main/docs/PLUGINS.md)；这一版只装渲染后端这一类。

### 2. 自己用命令行做一部片

```sh
mkdir my-films                               # 放片子的文件夹，放在哪里、叫什么都行
cd my-films
beiming setup                                # 只需一次：放进引擎文件，装好无头浏览器和 Python 环境
beiming new a my-film --title 晨渡           # 从路线模版生成 films/my-film/；b、c、d 同理
beiming fonts fetch --only ma-shan-zheng,noto-sans-sc   # 仅 A 路线需要，每个做片文件夹一次：取回模版用的两款字体（约 24 MB，不进 git）
beiming fonts subset films/my-film           # 仅 A 路线需要：按片中文字生成子集
beiming film stills films/my-film            # 先看几张静帧（样张）
beiming film build films/my-film             # 先写好 films/my-film/brief.md 和 film.json 里每镜的一句说明；出工作版，产物在 films/my-film/out/<run-id>/
beiming film status films/my-film            # 看片流程走到哪一步、下一步敲什么：样张你认可、小样有人看过，才出正式版
beiming film build films/my-film --final     # 正式版，并跑自动质检
```

`films/` 里的作品归你。装了新版引擎后，第一次在这个文件夹里敲 `beiming` 会自动换上新的引擎文件，不碰 `films/`；重装、卸载也不碰。检出了仓库的，直接在仓库里从 `beiming new` 开始。B 路线用的渲染程序在装包或 `beiming setup` 时已经拉好；在引擎仓库里也可以用 `beiming b build-runtime` 自己编译（要 Rust、Bun 和显卡驱动）。D 路线的渲染程序不随引擎提供，手上有的用 `BEIMING_PT_BIN` 指过去；每个做片文件夹第一次出 D 的片子前，先取片名用的字体：`beiming fonts fetch --only noto-sans-sc`（约 18 MB）。选哪条路线看 [routes/README.md](https://github.com/zz8011/beiming-engine/blob/main/routes/README.md)，全部子命令看 `beiming --help` 和 [docs/CLI.md](https://github.com/zz8011/beiming-engine/blob/main/docs/CLI.md)。

### 3. 三维建模与贴图

```sh
npm run for3d:smoke                              # 只在引擎仓库里：验证三维建模内核（Rust/WASM，不用显卡）
beiming for3d spec                               # 看内置三维建模管线的语法说明（装包即用）
beiming paint --help                             # 本机多视角贴图绘制
beiming film paint-plan --help                   # 作品里的绘制计划、审批与后台执行
beiming dcc sync --help                          # 导出给 Blender / Unreal 的同步包（实验）
```

模型导出 GLB、STEP、3MF、STL 或 SVG。贴图默认只用程序化绘制或本机的 ComfyUI，提示词不外发；要用收费的云端绘制，审批只能由人来做，agent 不能替你批。

### 4. 看成片、重建样片

作品站可在本机离线构建并预览（见 [site/CONTRACT.md](https://github.com/zz8011/beiming-engine/blob/main/site/CONTRACT.md)），工程与授权记录在[案例库](https://github.com/zz8011/beiming-engine/blob/main/cases/INDEX.md)。下面几条命令只在引擎仓库里有：

```sh
npm run beiming:build                                      # 重建 10 秒《北冥》样片 out/beiming.mp4（加 -- --4k 出 3840x2080）
npm run site:build                                         # 构建本地作品站到 out/site/
npm run cases:list                                         # 列出归档记录与权利状态
npm run cases:restore -- style-02-watercolor --source-only # 还原一条归档的源码到 out/casebook/；带素材加 --download
```

| 内容 | 数量 | 说明 |
|---|---:|---|
| 作品站展示 | 131 部 | 北冥风格三渲二短片 1 部、北冥代码动画风格 99 部、PPT 故事介绍片 7 部、发布会动画 24 部（只发布成片） |
| 仓库归档 | 96 条 | 95 个创作与实验工程加 1 组共用资源；含画风实验与技术预演，不是 96 部正式作品 |

## 四条出片路线

| 路线 | 定位 | 手册 |
|---|---|---|
| **A · 北冥风格路线 · WebGL 三渲二** | 北冥画风的确定性三渲二：程序化造型、三档卡通着色、屏幕空间墨线、Kuwahara 笔触与底板视差（新片可选 `--renderer offscreen` 离屏 WebGPU） | [routes/a-webgl](https://github.com/zz8011/beiming-engine/blob/main/routes/a-webgl/README.md) |
| **B · 北冥原生 · BNE** | 通用原生渲染（render anything），可复用北冥资产而不限北冥画风；作品写成 TSX 编排文件，由仓内 `packages/r3d/` 构建到仓外缓存的原生 GPU 运行时逐帧渲出 | [routes/b-native](https://github.com/zz8011/beiming-engine/blob/main/routes/b-native/README.md) |
| **C · 北冥代码动画风格 · 86 式** | 页面型代码动画的方法库与 C 模版（含 33 式可执行工艺风格卡）；与 A 共用页面或离屏渲染器，不是另一个 GPU 后端 | [routes/c-style](https://github.com/zz8011/beiming-engine/blob/main/routes/c-style/README.md) |
| **D · 北冥光追 · 物理路径追踪** | 确定性的物理三维渲染：全局光照、面光源软阴影、拉丝金属与体积特效，调用外部 MIT 路径追踪运行时（`BEIMING_PT_BIN`） | [routes/d-pathtrace](https://github.com/zz8011/beiming-engine/blob/main/routes/d-pathtrace/README.md) |

四条路线分别验收，证据不混用；各路线的执行面与进展见 [docs/TRACKS.md](https://github.com/zz8011/beiming-engine/blob/main/docs/TRACKS.md)。

## 画面怎么保证可复现

不靠碰运气的生成结果，只靠可校验的工程约束：

- **只认帧号**：影片代码不读墙钟，随机数使用固定种子，任何一帧都能单独重渲或多路并行；多路分段出片前，在引擎仓库里可以用 `npm run determinism -- films/my-film --seams --workers 4` 核对接缝。
- **一份作品描述**：镜头与事件一律整数帧，作品描述是唯一的时间来源（[engine/production](https://github.com/zz8011/beiming-engine/blob/main/engine/production/README.md)）。
- **自动质检**：出片链末尾自动核对帧数、尺寸、音轨、解码与页面文字（[判据](https://github.com/zz8011/beiming-engine/blob/main/docs/quality/QA-GATE.md)）。
- **画面基线**：改动共享画面须与登记的基准帧逐像素比对，有意变更须人工审批（[规则](https://github.com/zz8011/beiming-engine/blob/main/docs/style-baselines/POLICY.md)）。
- **看片流程**：新建的片子，样张要用户认可，小样要另一个没参与制作的 agent 看过、毛病条条有着落，才出得了正式版；用户认可成片后才可写「已交付」（[审片总页](https://github.com/zz8011/beiming-engine/blob/main/docs/creative-review/README.md)）。

## 画面引擎九层

A、C 两条路线共用的画面引擎按职责分九层：

| 层 | 做什么 | 代码 |
|---|---|---|
| **形** | 轮廓放样、翼型胸鳍、脊波游动、种子散布，以及网格修复、重拓扑、UV 与物理审计 | [`engine/form`](https://github.com/zz8011/beiming-engine/tree/main/engine/form) |
| **光** | 三色分档卡通着色、量化阴影、边缘光与下方补光，可叠斑驳与风化表面层 | [`engine/shade`](https://github.com/zz8011/beiming-engine/tree/main/engine/shade) |
| **景** | 绘画底板作为三维空间面片与穹顶分层，镜头运动自然产生视差 | [`engine/stage`](https://github.com/zz8011/beiming-engine/tree/main/engine/stage) |
| **笔** | 屏幕空间墨线、空气透视、泛光、调色、Kuwahara 笔触与纸纹颗粒 | [`engine/look`](https://github.com/zz8011/beiming-engine/tree/main/engine/look) |
| **人** | Canvas 2D 逐笔画人物（路径、可变宽墨线、渗色斑驳）与多视角图集投射 | [`engine/paint`](https://github.com/zz8011/beiming-engine/tree/main/engine/paint) |
| **界** | 显示层与毛笔片名，最后一层合成，永远清晰 | [`engine/overlay`](https://github.com/zz8011/beiming-engine/tree/main/engine/overlay) |
| **时** | 分层时钟与确定性数学、随机工具 | [`engine/core`](https://github.com/zz8011/beiming-engine/tree/main/engine/core) |
| **声** | 确定性音效路由、合成、混音、响度与拍点质检、配音与字幕 | [`engine/audio`](https://github.com/zz8011/beiming-engine/tree/main/engine/audio) |
| **片** | 无头浏览器逐帧截图、多路并行与 FFmpeg 编码封装 | [`engine/render`](https://github.com/zz8011/beiming-engine/tree/main/engine/render) |

## 仓库地图

```text
core/       新内核：基础层、影片文档编译、渲染后端、合成封装、作业库、媒体与核验、给 agent 的入口（八个工具）
routes/     四条出片路线：总指引、四份手册与模版、导演方法
films/      作品目录（由 beiming new 生成；films/<名字>/out/ 不提交）
engine/     画面引擎九层，加作品描述、离屏宿主、B 与 D 路线的出片入口
packages/   仓内子包：审美门禁 aesthetic-gates/、音频母带 audio/、三维建模内核 for3d/、B 路线运行时源码 r3d/
beiming/    旧中间层里还在用的部分：卡库、帧源、契约与守卫，加八个工具的渲染接线和插件登记
tools/      beiming 命令的各个子命令，以及质检、规范检查、合规、评测等维护工具
skills/     随插件分发的三个公开技能
site/       作品站源码，构建输出至 out/site/
cases/      归档记录
tests/      契约、治理、渲染、不变量与工具测试
docs/       全仓文档，索引见 docs/README.md，命令清单见 docs/CLI.md，架构决定见 docs/DECISIONS.md
assets/ audio/ fonts/ media/   绘画底板与纸纹、《北冥》音频、字体子集与许可、宣传媒体
```

内核的分层与依赖规矩见 [架构规范](https://github.com/zz8011/beiming-engine/blob/main/docs/specs/2026-12-06-core-refactor-spec.md) 与 [决定记录](https://github.com/zz8011/beiming-engine/blob/main/docs/DECISIONS.md)。

## 参与开发

怎么提改动见 [CONTRIBUTING.md](https://github.com/zz8011/beiming-engine/blob/main/CONTRIBUTING.md)，常见问题见 [docs/FAQ.md](https://github.com/zz8011/beiming-engine/blob/main/docs/FAQ.md)。使用者的命令都是 `beiming <子命令>`；只给开发和维护用的 npm 脚本登记在 [docs/CLI.md](https://github.com/zz8011/beiming-engine/blob/main/docs/CLI.md)。日常提交常用：

```sh
npm test                 # 全部 Node 与 Python 测试（缺前置环境的自动跳过并说明）
npm run check            # 全量检查（规范、合规、案例、更新日志片段等）
npm run check:pre-push   # 推送前快检（架构守卫、lint、更新日志与核心规则）
npm run comp:scan        # 扫描凭据、本机路径与许可边界
```

每个 PR 触发 `.github/workflows/ci.yml`（单元测试、规范检查、无显卡软件渲染冒烟、Linux 和 Windows 的环境自检）。本机复现 CI 的办法见 [tests/ci/README.md](https://github.com/zz8011/beiming-engine/blob/main/tests/ci/README.md)。仓库需以 LF 检出（`.gitattributes` 已固定），Windows 注意事项见 [THIRD-PARTY.md 第 5 节](https://github.com/zz8011/beiming-engine/blob/main/THIRD-PARTY.md#5-windows-注意)。发版由维护者在 Actions 里手动触发 `.github/workflows/release.yml`（默认只演练），步骤见 [docs/RELEASING.md](https://github.com/zz8011/beiming-engine/blob/main/docs/RELEASING.md)。

## 权利与许可

- 仓库自有代码以 [MIT](https://github.com/zz8011/beiming-engine/blob/main/LICENSE) 发布。第三方代码、字体与采样的来源和许可逐项列在 [THIRD-PARTY.md](https://github.com/zz8011/beiming-engine/blob/main/THIRD-PARTY.md)。
- 北冥原生 · BNE 的原生运行时源码位于仓内 `packages/r3d/`（`beiming-r3d`），在引擎仓库里经 `beiming b build-runtime` 构建到仓外缓存目录并由 `R3D_BIN` 指向，编译产物不提交进 git（见 [REUSE.toml](https://github.com/zz8011/beiming-engine/blob/main/REUSE.toml)、[D21](https://github.com/zz8011/beiming-engine/blob/main/docs/DECISIONS.md#D21) 与 [docs/rights/fsl-boundary.md](https://github.com/zz8011/beiming-engine/blob/main/docs/rights/fsl-boundary.md)）。
- 仓内 3D 建模子包 `packages/for3d/` 的许可边界与构建说明见 [packages/for3d/README.md](https://github.com/zz8011/beiming-engine/blob/main/packages/for3d/README.md) 与 [REUSE.toml](https://github.com/zz8011/beiming-engine/blob/main/REUSE.toml)。
- 北冥光追 · 物理路径追踪调用第三方开源路径追踪运行时 ThreeRT（meshy-dev/ThreeRT，MIT），运行包不随仓库分发。新系统核心帧源的路径追踪内核派生自 ThreeRT（MIT，版权归 Meshy LLC）与 Blender Cycles（BSD-3-Clause 与 Apache-2.0，版权归各文件头注明的作者）。
- 《北冥》样片登记的图像素材只有 13 张底板（AI 生成后人工整理，来源见 [assets/plates/plates.json](https://github.com/zz8011/beiming-engine/blob/main/assets/plates/plates.json)），配乐采用 CC0 采样乐器代码编排（见 [audio/CREDITS](https://github.com/zz8011/beiming-engine/blob/main/audio/CREDITS)）；含 AI 生成内容的作品按 [docs/rights/aigc.md](https://github.com/zz8011/beiming-engine/blob/main/docs/rights/aigc.md) 标识。
- 归档案例的技术状态、用户认可与权利状态相互独立，客户与 IP 相关内部素材默认不还原，不得用于新作品或对外物料（[授权登记](https://github.com/zz8011/beiming-engine/blob/main/docs/rights/register.md)）。

## Star History

<a href="https://www.star-history.com/?repos=zz8011%2Fbeiming-engine&type=date&legend=top-left">
 <picture>
   <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/chart?repos=zz8011/beiming-engine&type=date&theme=dark&legend=top-left" />
   <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/chart?repos=zz8011/beiming-engine&type=date&legend=top-left" />
   <img alt="Star History Chart" src="https://api.star-history.com/chart?repos=zz8011/beiming-engine&type=date&legend=top-left" />
 </picture>
</a>

---

<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/zz8011/beiming-engine/main/docs/brand/wonderx-w-icon-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/zz8011/beiming-engine/main/docs/brand/wonderx-w-icon-light.svg" />
  <img src="https://raw.githubusercontent.com/zz8011/beiming-engine/main/docs/brand/wonderx-w-icon-dark.svg" alt="WonderX" width="26" />
</picture>

<sub>万有戏（上海）文化科技有限公司 · WonderX<br><a href="https://wonderx.video">wonderx.video</a> · <a href="mailto:hi@wonderx.video">hi@wonderx.video</a><br>万物有戏，各有知音</sub>

</div>
