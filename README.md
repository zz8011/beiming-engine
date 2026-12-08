<div align="center">

# 北冥引擎 · Beiming Engine

简体中文 · [English](README.en.md)

**代码即影片。**

四条出片路线，131 部点开即播的成片，一套给 agent 用的制片接口（开发中）。

造型、光影、墨线、镜头、版式与混音都写成代码，画面只由帧号决定：可重渲、可追溯、可换一种画风重来。<br>
手绘底板、提案原画、AI 生成的画面或公有领域影像只作素材，归档作品的来源逐部记录在案例卡里。

<a href="https://cuiyucheng0104-afk.github.io/beiming-engine/"><img src="media/preview.gif" width="100%" alt="《北冥》样片的三个镜头：黄昏江面上的城市与渡轮，戴眼镜的女水手侧影，背上长满海草的鲲从头顶游过。点击进入作品站"></a>

<sub>《北冥》概念样片 · 10 秒 · 有声完整版：<a href="https://github.com/cuiyucheng0104-afk/beiming-engine/releases/tag/v1.0">1080p 与原生 4K</a></sub>

<br>

![three.js](https://img.shields.io/badge/three.js-r170-1d2140?style=flat-square)
![Canvas 2D](https://img.shields.io/badge/Canvas-2D-1d2140?style=flat-square)
![FFmpeg](https://img.shields.io/badge/FFmpeg-H.264-1d2140?style=flat-square)
![License](https://img.shields.io/badge/code-MIT-1d2140?style=flat-square)

看成片 → [**作品站**](https://cuiyucheng0104-afk.github.io/beiming-engine/) · 查工程与授权 → [案例库](cases/INDEX.md) · 选一条路线做片 → [四条路线](routes/README.md) · 给 agent 派活 → [AGENTS.md](AGENTS.md) · [成片与素材下载](https://github.com/cuiyucheng0104-afk/beiming-engine/releases/tag/casebook-2026.11) · [文档导航](docs/README.md)

</div>

---

## 最新纯原生 3D 样片：《挑衅 · 九千转》（PROVOKE: 9,000 RPM · 60 秒 · 原生 4K）

<a href="https://github.com/cuiyucheng0104-afk/beiming-engine/releases/tag/gt3rs-v6-2026.12"><img src="site/data/posters/gt3rs-provoke-v6.jpg" width="100%" alt="《挑衅 · 九千转》（PROVOKE: 9,000 RPM）v6 纯原生 3D 样片终章画面：雨夜高架上重刹减速穿过原生渲染的 BEIMING-ENGINE 钢桁架门架。点击打开 GitHub Release 观看与下载"></a>

- **100% 纯原生 WebGL2 3D（1,440/1,440 帧，零视频生成片段）**：基于北冥风格路线 · WebGL 三渲二构建，融合 `MaterialID (0-9)` 4 层独立解耦、Darkroom 2.0 菲涅尔清漆与湿地双层粗糙度、Blender 5.2.3 实拍级机械臂与 A 柱穿窗运镜、全局 `>= 4x` 至 `24x` 离线物理亚帧动态模糊，以及 48 kHz 实车声浪混音。
- **在线观看与下载**：[作品站在线播放](https://cuiyucheng0104-afk.github.io/beiming-engine/#works-webgl-3d) · [GitHub Release（1080p 预览与原生 4K 10-bit 发行版）](https://github.com/cuiyucheng0104-afk/beiming-engine/releases/tag/gt3rs-v6-2026.12) · [案例实录与规格](docs/cases/gt3rs-provoke-v6/README.md) · [0 到 1 全流程操作手册](docs/cases/gt3rs-provoke-v6/WORKFLOW.md)

## 仓库里有什么

- **四条出片路线**。每条路线有手册和模版：用模版生成作品目录，用同一条命令出片，出片后自动质检。
- **131 部成片与 96 条归档**。成片在[作品站](https://cuiyucheng0104-afk.github.io/beiming-engine/)上点开即播；归档带源码、素材哈希与权利状态，可以按编号还原。
- **给 agent 用的制片接口**（[`beiming/`](beiming/README.md)，开发中）。agent 不直接碰渲染器，通过同一组动词分步建片、改片、渲染、看画面、验收和交付。

## 作品与归档

| 内容 | 数量 | 说明 |
|---|---:|---|
| 作品站展示 | 131 部 | 北冥风格三渲二短片 1 部（《挑衅 · 九千转》PROVOKE: 9,000 RPM，60 秒原生 4K 样片）、北冥代码动画风格 99 部（含 33 式新升级可执行工艺风格卡与 10 秒纯代码短片，托管于 [styles-33-2026.12](https://github.com/cuiyucheng0104-afk/beiming-engine/releases/tag/styles-33-2026.12)）、PPT 故事介绍片 7 部、发布会动画 24 部（WONDER 项目案例，只发布成片），都有观看预览 |
| 仓库归档 | 96 条 | 95 个创作与实验工程，加 1 组共用资源；含画风实验与技术预演，不是 96 部正式作品。作品站上的前两类共 73 部都在归档里 |

《北冥》登记的图像素材只有 13 张底板：天空、云、城市天际线、江面、低雾与纸纹，正片实际加载其中 12 张。12 张彩色绘画底板由 AI 生成（Midjourney V8 / GPT Image 2.5）后人工整理，来源链与处理见 [assets/plates/plates.json](assets/plates/plates.json)；纸纹的来历没有记录，写「待补」。配乐用代码编排 CC0 采样乐器，见 [audio/CREDITS](audio/CREDITS)。鲲、渡船、人物、墨线、光影、显示层和全部音效都由代码生成。

《北冥》4K 成片里，三维、墨线、纸纹、显示层是原生 4K，绘画底板为放大。实测数字与出 4K 的做法见 [docs/渲染与4K.md](docs/渲染与4K.md)。

## 四条路线

| 路线 | 定位 | 手册 |
|---|---|---|
| **A · 北冥风格路线 · WebGL 三渲二** | 北冥画风的确定性三渲二：程序化造型、三档卡通着色、屏幕空间墨线、Kuwahara 笔触与底板视差 | [routes/a-webgl](routes/a-webgl/README.md) |
| **B · 北冥原生 · BNE** | 通用原生渲染（render anything），可以复用北冥资产，但不要求北冥画风；作品写成一个 TSX 编排文件，由原生 GPU 运行时逐帧渲出 | [routes/b-native](routes/b-native/README.md) |
| **C · 北冥代码动画风格 · 86 式** | 页面型代码动画的方法库，外加可直接出片的 C 模版；与 A 共用渲染器，不是另一个 GPU 后端 | [routes/c-style](routes/c-style/README.md) |
| **D · 北冥光追 · 物理路径追踪** | 确定性的物理三维渲染：全局光照、面光源软阴影、拉丝金属与体积特效 | [routes/d-pathtrace](routes/d-pathtrace/README.md) |

选路线的判据见 [routes/README.md](routes/README.md)，每条路线在哪里执行、做到哪一步、还有什么没做完见 [docs/TRACKS.md](docs/TRACKS.md)。四条路线分别验收，证据不混用。B 路线原生运行时从仓内 `packages/raea/` 源码构建到仓外缓存（`node engine/native/runtime.mjs build`），D 路线依赖不随仓库分发的外部运行时，出片前均需先备好，详见文末「权利与许可」。

## 画面怎么保证可复现

- **只认帧号**：影片代码不读墙钟，随机数都用固定种子，所以任何一帧都能单独重渲、多路并行。这是写片时遵守的约定，引擎外壳不替你全部保证（有累计状态的镜头要自己处理），多路分段出片前用 `npm run determinism -- films/my-film --seams --workers 4` 核对，路数与实际出片一致。
- **一份作品描述**：每部作品的 `film.json` 是唯一时间源，镜头与事件一律整数帧（[说明](engine/production/README.md)）。
- **自动质检**：出片链最后自动核对帧数、尺寸、音轨与解码，页面型路线另查画面文字，不通过不算技术检查通过（各路线查什么见[判据](docs/quality/QA-GATE.md)）。
- **画面基线**：改了共享画面要和登记的基准帧逐像素比对，有意改画面须由人审批（[规则](docs/style-baselines/POLICY.md)）。
- **三道闸**：启用人工审片时，风格关键帧与动态预演要用户确认或有效豁免，终渲必须由用户认可本次成片；「已交付」只在用户认可后写（[创作闸门](docs/creative-review/README.md)）。

## 引擎九层

A、C 两条路线共用的画面引擎，按职责分九层：

| 层 | 做什么 | 代码 |
|---|---|---|
| **形** | 轮廓表放样出鱼身，翼型撑起胸鳍，沿脊传播的波推着全身游动；道具按种子在表面确定性散布 | [`engine/form`](engine/form) |
| **光** | 三色分档卡通着色、量化阴影、背光与受光边缘光、下方补光，可叠斑驳与风化表面层 | [`engine/shade`](engine/shade) |
| **景** | 绘画底板作为三维空间里的面片与穹顶分层，镜头一动视差自然产生 | [`engine/stage`](engine/stage) |
| **笔** | 屏幕空间墨线、空气透视、泛光、调色、Kuwahara 颜料笔触、纸纹与颗粒 | [`engine/look`](engine/look) |
| **人** | Canvas 2D 逐笔画人物：路径语言、可变宽墨线、轮廓光与渗色、水彩斑驳 | [`engine/paint`](engine/paint) |
| **界** | 显示层与片名，最后一层合成，永远清晰；毛笔字按笔顺落笔，带枯笔飞白 | [`engine/overlay`](engine/overlay) |
| **时** | 分层时钟：人物一拍二，鲲一拍三，镜头、雾与水每帧都动 | [`engine/core`](engine/core) |
| **声** | 程序化音效、采样编配、混音与响度，全部确定性；声音质检、声画拍点核对、配音与字幕 | [`engine/audio`](engine/audio) |
| **片** | 无头浏览器逐帧截图，多路并行，FFmpeg 编码后拼接 | [`engine/render`](engine/render) |

九层之外，`engine/` 里主要还有四块：[`production`](engine/production/README.md) 管作品描述与创作闸门，[`offscreen`](docs/offscreen/README.md) 是 A、C 新作品可选的不经浏览器的出片方式，[`native`](routes/b-native/README.md) 是 B 路线的制作层，[`pathtrace`](routes/d-pathtrace/README.md) 是 D 路线的出片入口。另有 `assets` 与 `style` 两个登记表，记共享资产与画风。

## 快速开始

需要 Node.js ≥ 22（推荐 24，见 `.nvmrc`）、FFmpeg ≥ 7（带 libx264）与 Python 3.12。以下命令都在仓库根目录执行，bash、zsh 与 PowerShell 写法相同。各平台的安装、版本与全部环境变量见 [docs/ENVIRONMENT.md](docs/ENVIRONMENT.md)。

### 做一部新片

```sh
npm ci
npm run setup                                    # npm 依赖、锁定版本的无头浏览器、仓库内的 Python 3.12 虚拟环境（.venv）
npm run env:doctor -- --route a                  # 只读体检；不合格时退出 3，并按顺序列出修复命令
npm run new -- a my-film --title 晨渡            # 从路线模版生成 films/my-film/；b、c、d 同理
npm run fonts:fetch                              # 只 A 路线要：这台机器第一次先取锁定的 OFL 字体（不进 git）
npm run fonts:subset -- films/my-film            # 只 A 路线要：按 film.json 的文字生成本片字体子集，缺字直接失败
npm run film -- build films/my-film              # 出片（工作版），产物在 films/my-film/out/<run-id>/
```

加 `--final` 生成终渲成片并执行自动质检。需要人工审片时，依次审风格关键帧和动态预演，再加 `--delivery-mode review` 终渲，并记录用户对终渲的确认。操作见[出片编排手册](tools/film/README.md)。

任何页面满足下面的约定，就能交给渲染器逐帧出片（完整约定见 [engine/render/README.md](engine/render/README.md)）：

```js
window.DUR = 10;                 // 时长（秒）
window.render = t => { … };      // 把画面画到时刻 t，必须确定性
window.READY = true;             // 贴图、字体、着色器全部就绪
window.TEXTS = t => [ … ];       // 可选：该时刻画面上的文字，供检查
```

### 重建《北冥》样片

```sh
npm run beiming:build              # out/beiming.mp4（1920×1040，24 fps，10 秒），运行记录与质检报告在 out/beiming/<run-id>/
npm run beiming:build -- --4k      # 3840×2080 工作版：out/beiming_4k.mp4
```

样片源码与页面入口在 [films/beiming-10s](films/beiming-10s/README.md)。

### 在浏览器里看画面

```sh
npm run serve                      # http://127.0.0.1:8080/ 是《北冥》正片页面，?test=kun 这类参数打开 lab/ 下对应模块的自测页
npm run site:build                 # 作品站构建到 out/site/
npm run site:serve                 # http://127.0.0.1:8090/
```

两个服务都只监听 127.0.0.1。作品站的预览默认直接播放 Release 里的文件，离线预览的做法见 [site/CONTRACT.md](site/CONTRACT.md)。

### 查看与还原归档案例

```sh
npm run cases:list                                         # 96 条归档记录与状态
npm run cases:check                                        # 核对归档的源码字节、素材引用与清单
npm run cases:restore -- style-02-watercolor --source-only # 只还原源码到 out/casebook/；连素材一起还原要加 --download，先用 --dry-run 看要下载多少
```

仓库需以 LF 检出（`.gitattributes` 已固定），否则哈希校验会失败；Windows 注意事项见 [THIRD-PARTY.md 第 5 节](THIRD-PARTY.md#5-windows-注意)。

## 给 agent 用的制片接口

`beiming/` 是正在开发的新系统，与上面四条路线的出片工具分开维护，四条路线的作品和命令照常使用。它把做一部片拆成一组动词，agent 按「建片、改片子描述、渲染、看画面、验收、交付」的顺序调用，每一步拿回同一种格式的结果和可以下载的产物。

```sh
node beiming/api/cli.mjs issue-token --data-dir out/.beiming-api                # 签发账户令牌，只输出这一次
node beiming/api/cli.mjs serve --data-dir out/.beiming-api --port 8787          # 起服务，默认只监听本机；占用这个终端，下面的命令另开一个
export BEIMING_API_URL=http://127.0.0.1:8787 BEIMING_API_TOKEN=bma_xxxx         # 把 bma_xxxx 换成第一步输出的令牌；PowerShell 用 $env:NAME = '值'
node beiming/api/cli.mjs --list-verbs                                           # 列出全部动词
node beiming/api/cli.mjs mcp                                                    # 把同一组动词提供成 MCP 工具
```

先照「快速开始」装好依赖（`npm ci`、`npm run setup`）。渲染需要 FFmpeg，并按镜头所用的帧源需要 Blender 或仓库锁定的无头浏览器；看画面的审片一级要另配视觉模型，没配时这一级记为未运行。仓库只提供可以在自己机器上运行的服务端，不提供托管服务。

系统由契约、帧源与宿主、合成、感知、验收、技术卡、考题、协议与作业几个组件构成，组件之间只通过契约交接。各组件管什么见 [beiming/README.md](beiming/README.md)，接口说明见 [beiming/api](beiming/api/README.md)，合同见 [OpenAPI](beiming/api/openapi.json)。

## 仓库地图

```text
routes/     四条路线：总指引、路线注册表 routes.json、四份手册与模版、导演方法
films/      作品，一部一个目录，由 npm run new 生成；films/<名字>/out/ 不提交
engine/     画面引擎九层，加作品描述、不经浏览器的出片方式、B 路线制作层与 D 路线出片入口
beiming/    开发中的新系统：契约、帧源、合成、感知、验收、技术卡、协议与作业
packages/   仓内子包：几何内核 forma（packages/forma/）与 B 路线原生运行时（packages/raea/）
site/       作品站源码，构建到 out/site/
cases/      96 条归档：entries/ previews/ source/ vendor/ catalog.json
tools/      出片编排、新建作品、规范检查、质检、环境、案例库与作品站工具
tests/      契约、治理与渲染测试
evals/      agent 验收题库与评测结果
skills/     仓库自带的 agent 技能（另一部分在 .claude/skills/）
docs/       文档，导航见 docs/README.md
lab/        模块自测页（?test=<名字>）
src/        旧网址到《北冥》样片模块的转发，保证历史链接可用
assets/ audio/ fonts/ media/   绘画底板与纸纹、《北冥》声音、字体子集与许可、样片与剧照
examples/   B 路线的《北冥》10 秒例片（目录名沿用上游项目名）
```

## 测试、CI 与发布

- `npm test` 跑全部 Node 与 Python 测试，缺前置能力的测试域会跳过并写明原因；`npm run check` 跑全部检查；`npm run lint` 列出 lint 告警数（只报告）。
- 每个 PR 都跑 `.github/workflows/ci.yml`：单元与渲染测试，仓库规范等检查，没有显卡的软件渲染下用路线模版冒烟出片并与基准帧比对（缺专用运行时的路线只跑到素材准备或记为跳过），Linux、macOS、Windows 三平台的环境自检，PowerShell 与中文路径。
- 推 `v*` 标签会触发 `.github/workflows/release.yml`，用 CHANGELOG.md 的对应段落建草稿 Release，维护者核对后发布。
- 本机复现与发布步骤见 [tests/ci/README.md](tests/ci/README.md)。

## 权利与许可

- 仓库自有代码以 [MIT](LICENSE) 发布。第三方代码、字体与采样的来源和许可逐项列在 [THIRD-PARTY.md](THIRD-PARTY.md)。
- 北冥原生 · BNE 的原生运行时源码位于仓内 `packages/raea/`（`beiming-raea`），经 `node engine/native/runtime.mjs build` 构建到仓外缓存目录并由 `RAEA_BIN` 指向，编译产物不提交进 git；逐路径许可标识见 [REUSE.toml](REUSE.toml)，工程边界见 [D21](docs/decisions/2026-12-07-b-route-own-runtime.md) 与 [docs/rights/fsl-boundary.md](docs/rights/fsl-boundary.md)。
- 北冥光追 · 物理路径追踪调用第三方开源路径追踪运行时 ThreeRT（meshy-dev/ThreeRT，MIT），运行包不随仓库分发。新系统核心帧源的路径追踪内核派生自 ThreeRT（MIT，版权人 Meshy LLC）与 Blender Cycles（BSD-3-Clause 与 Apache-2.0，版权人见各文件头）。
- 归档案例各有技术状态、用户认可、权利三种独立状态；客户与 IP 相关素材默认不还原，也不得用进新作品或对外物料（[授权登记](docs/rights/register.md)）。

## Star History

<a href="https://www.star-history.com/?repos=cuiyucheng0104-afk%2Fbeiming-engine&type=date&legend=top-left">
 <picture>
   <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/chart?repos=cuiyucheng0104-afk/beiming-engine&type=date&theme=dark&legend=top-left" />
   <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/chart?repos=cuiyucheng0104-afk/beiming-engine&type=date&legend=top-left" />
   <img alt="Star History Chart" src="https://api.star-history.com/chart?repos=cuiyucheng0104-afk/beiming-engine&type=date&legend=top-left" />
 </picture>
</a>
