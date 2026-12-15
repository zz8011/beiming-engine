# 更新日志

本文件记录北冥引擎每个版本的变更。格式遵循 [Keep a Changelog 1.1.0](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循 [语义化版本 2.0.0](https://semver.org/lang/zh-CN/)。分类标题沿用规范的英文关键字（Added、Changed、Deprecated、Removed、Fixed、Security），方便工具解析；条目用中文。

- 每个合入 main 的改动写一条：写清改了什么，以及对作品或 agent 有什么影响。只写已经合入的改动，不写计划。**不直接改本文件**，而是在 [changelog.d/](changelog.d/README.md) 新建一个 `<名字>.<分类>.md` 片段，避免并行 PR 都改同一处而冲突；发版时 `node tests/ci/changelog.mjs collect` 把片段并进下面的 [Unreleased]。
- 会改变《北冥》画面或混音的改动，条目里写明改了哪些镜头、是否只在 4K 生效；接口不兼容的改动在条目开头标「不兼容」。
- 发布由维护者手动触发 `.github/workflows/release.yml`：它跑整套 CI，用 `node tests/ci/changelog.mjs collect` 并入片段、`cut <版本>` 把 [Unreleased] 挪到新版本标题下，再用本文件的对应段落作 Release 说明。步骤见 [docs/RELEASING.md](docs/RELEASING.md)。
- 校验：`node tests/ci/changelog.mjs check`（一并校验 changelog.d/ 的片段），它也是 `node tools/check-all.mjs`（`npm run check`）的一步。

## [Unreleased]

## [2.0.1] - 2026-12-15

### Fixed

- 修复 `beiming doctor` 在全局装包状态下因缺少 `package-lock.json` 导致 `browser.launch` 恒定误跳过的问题：`checkNpm` 与 `doctor` 均前置识别装包态并跳过锁文件检查，仅在依赖与浏览器就绪时触发浏览器探测。
- 修复 `beiming doctor` 在本地依赖 hoisting / pnpm 布局下误报 `offscreen.deps` 与 `playwright.core` 未装的问题：改为沿 `createRequire` 向上解析模块版本与路径（兼容隐藏 `./package.json` 导出的 `three`），并在装包态跳过 `repo.writable` / `git.eol`、修正 `raea.runtime` 与 `audio.samples` 指向不存在仓内脚本的提示。
- 将未随 npm 发行包引用的 `uWebSockets.js`（约 90 MB）从 `optionalDependencies` 移至仓库 `devDependencies`，减少 `beiming-engine-server` 装包体积且不影响仓内页面帧宿主测试。
- 修复打包进 npm 发行包的 `README.md`（同步 `README.en.md`）与 `skills/` 参考文档中指向未入包仓库文件的相对死链，改指 GitHub 仓库对应 `blob/main` 或 `tree/main` 地址，并同步更新 `tools/tsl-skill-index.mjs` 生成器。
- 修正 `beiming mcp setup --help` 的用法与示例文案为 `beiming mcp setup ...`。

## [2.0.0] - 2026-12-15

这一版起，北冥可以用 npm 安装：`npm install -g beiming-engine-server`，装好后命令叫 `beiming`。装包后能用的是把北冥接到 AI 助手上的这几条：`beiming doctor`、`beiming capabilities`、`beiming mcp connect`、`beiming mcp setup`、`beiming content find|get`，以及 `beiming plugin add`、`beiming plugin list`、`beiming plugin remove`。自己用命令行新建作品、出片、做声音和贴图，仍要在克隆下来的仓库里用；装包状态下敲这些命令会直接提示去仓库里用，不会把作品写进包的安装目录。

北冥自研的风格、卡、手册和路线模版在单独的内容包 `beiming-engine` 里，装引擎时会作为依赖一起装上（2.0.0 起的版本）；引擎包和内容包都从 2.0.0 起步。照旧文档写 `npm install -g beiming-engine` 的，装到的只是内容包，没有 `beiming` 命令。

相对 1.0.0 有几处不兼容改动，都在句首标了「不兼容」并写了要改什么，升级前请先看。

### Added

- 给 AI 助手的连接 `beiming mcp connect`：连上后有 `capabilities`、`index`、`compile`、`probe`、`run`、`inspect`、`diff`、`job` 八个工具，可以交一份影片文档、试渲一帧、出整片、查进度。`beiming mcp setup <claude|codex|cursor|gemini>` 把这条连接登记到对应的工具，不加 `--yes` 只打印将要做的事。目前只接通了试渲和出片；验收、交付、审片等动作还没接上，调用时会明确报没接通。
- 随仓库提供 Claude Code、Codex、Cursor、Gemini 命令行四家的插件清单，带做一部片、三维建模、写着色器三个技能。
- 渲染后端插件：`beiming plugin add <目录>`、`beiming plugin list`、`beiming plugin remove <名字>`。别人写的渲染后端不用改北冥的代码就能装上，装上后在 `beiming capabilities` 里看得到，也能用它试渲和出片。写法和一个不用显卡的示例见 `docs/PLUGINS.md` 与 `examples/plugins/solid-color/`。这一版只支持渲染后端这一类插件。
- 四条出片路线和各自的起步模版、手册（总指引见 `routes/README.md`）：北冥风格路线 · WebGL 三渲二（A）、北冥原生 · BNE（B）、北冥代码动画风格 · 86 式（C）、北冥光追 · 物理路径追踪（D）。在仓库里用 `beiming new <a|b|c|d> <名字> --title <片名>` 新建作品，`beiming film build films/<名字>` 出片，加 `--final` 出终稿；也可以用 `beiming film` 的各个阶段命令分步做。
- A、C 路线可以不开浏览器直接出片：新建作品时加 `--backend webgpu`，或出片时加 `--renderer offscreen`；单独使用见 `beiming offscreen --help`。加 `--mode fast` 会按平台选用显卡硬件编码，硬件不可用时自动退回软件编码。
- 物理路径追踪（D 路线）补齐了玻璃、皮肤和蜡这类半透明材质、雾气和体积光、景深、运动模糊、分灯组，以及画面干净处提前停止采样。从 Blender 导出场景时会带出材质、灯光和环境设置。
- 页面渲染新增运动模糊（`--samples`、`--shutter`）、毛笔与水彩笔触、可选的舞台光和景深，A 路线页面新增四个形体调试视图（地址加 `?dbg=clay`、`zebra`、`ao` 或 `curvature`）。B 路线素材准备 `beiming b prepare` 新增多级模型简化、顶点和贴图压缩。
- 三维建模内核 `packages/forma/`：不用显卡就能运行建模脚本，导出 GLB、STEP、3MF、STL、OBJ；给 AI 助手用的 4 个建模工具入口是 `node packages/forma/bin/beiming-forma-mcp.mjs`。
- 本机多视角贴图绘制 `beiming paint`，以及作品里的绘制计划和审批 `beiming film paint-plan`、`paint-approve`、`paint-act`、`paint-status`（实验）。默认只用内置的程序化上色或本机的 ComfyUI；接了收费出图服务时，必须由人用 `paint-approve` 批准后才会执行，AI 助手不能替人批准。
- 贴图坐标规划 `beiming plates uv-plan`（实验）和导出给 Blender、Unreal 的导入包 `beiming dcc sync`（实验）。
- A 路线的字体命令 `beiming fonts fetch`、`beiming fonts subset`，底板命令 `beiming plates check`、`beiming plates bleed`，自动质量检查 `beiming qa`，环境一键准备 `beiming setup`。
- 声音命令：`beiming audio voice` 从 `dialogue.json` 生成配音、字幕和口型；`beiming audio music` 生成配乐导引轨或接本机的配乐服务；`beiming audio sfx` 登记自备的音效目录并建检索索引，没有音效库时退回程序化合成；`beiming audio qa` 新增前景音效是否被盖住、左右声道平衡、对白清晰度和声画同步检查。
- 可选的声音合成能力（默认关闭）：让重复动作每次听起来不一样的拟音合成 `npm run audio:erb`、音效包回放 `npm run audio:bne`、本机文生音效 `npm run audio:foundry`（要自备推理环境）。
- Blender 卡库新增 M3 T14 五张硬表面卡，提供着色倒角、AO 缝隙勾线、电镀流光、倒角与开槽原语和超椭圆放样，并附 Cycles 实渲对照。
- 用 Blender 出帧的能力：后台常驻渲染、骨骼角色、渲染前检查穿模和悬空零件；在 macOS、Linux、Windows 上锁定 Blender 5.2.3，`beiming doctor` 会核对版本。
- 案例库查询与还原（`npm run cases:list`、`cases:check`、`cases:restore`）、本地作品站构建（`npm run site:build`），以及上手指南 `docs/SETUP.md`、常见问题 `docs/FAQ.md`、决定记录 `docs/DECISIONS.md` 和英文首页 `README.en.md`。
- 找和取北冥自研内容：命令行用 `beiming content find <关键词>` 搜风格、卡、手册和路线模版，`beiming content get <编号> --to <空目录>` 取到本地；通过 `beiming mcp connect` 接进来的 AI 助手，用 `index` 工具的 `content` 分类也能搜到、看到详情，`capabilities` 会写明内容包是否装上、版本和各类数量。内容包缺失或读不出来时，这两个工具照常工作，并写明原因。
- 工作台可以在画面上点标记、框选，在时间条上切分、选区、循环播放、拖动镜头边沿改长短；下方的修改单汇总所有标记和剪辑意见，可以复制、导出和导入。
- 提交影片文档时可以带上“我改的是哪一版”，别人已经先改过时会明确报冲突，不会覆盖别人的改动。
- 外部免费资产：`npm run assets:polyhaven` 可以按需下载、校验 Poly Haven 上一批 CC0 授权的环境光、材质和模型，清单里锁定了每个文件的大小和校验值。
- 免浏览器出片新增抗闪烁和风吹形变的着色模块，以及检查画面亮度和色彩是否异常的自动检查。

### Changed

- 不兼容：面向使用者的命令统一成 `beiming <子命令>`，对应的旧 `npm run` 写法已删除。在仓库里先跑一次 `npm link` 再用 `beiming`，不链接就写成 `node tools/cli.mjs`。已有脚本里的旧写法去掉 `--`、换成对应的子命令，例如 `npm run audio:build` 改成 `beiming audio build`、`npm run film -- build` 改成 `beiming film build`；全部命令见 `beiming --help`。
- 不兼容：查本机缺什么只用 `beiming doctor`，查能做什么只用 `beiming capabilities`（支持 `--json`、`--view router`、`--data-dir`）。原来的 `npm run env:doctor`、`npm run capabilities` 和它的 `--only`、`--probe-loopback` 选项已删除。
- 不兼容：B 路线（北冥原生 · BNE）不再下载预编译的运行时，改为用仓库里 `packages/raea/` 的源码在本机构建。用 B 路线前请装好 Cargo 和 Bun 1.4 或更新版本（macOS 第一次构建前先执行 `xcodebuild -downloadComponent MetalToolchain`），运行 `beiming b build-runtime` 并按提示设置 `RAEA_BIN`，作品里的导入语句改成 `from 'beiming-raea'`。
- 不兼容：从 Blender 导出场景包时，遇到自相交的面或这一版还不支持的灯光参数会直接报错，不再悄悄忽略。按报错提示改好后重新导出；已经导出的旧场景包不受影响。
- 不兼容：`beiming audio voice build` 的 `--provider` 现在只接受 `synthetic`（预演用的临时配音）。要用真实配音，请在 `dialogue.json` 的 `speakers` 里给说话人配置 `provider` 和 `voice`，构建时不带 `--provider`。
- 运行环境基线定为 Node.js 22 及以上（推荐 24）、FFmpeg 7 及以上、Python 3.12。
- `beiming film build --final` 默认自动出终稿并跑全套自动质量检查。要启用人工审片，加 `--delivery-mode review`；审片的批准和豁免只能记人的原话，AI 助手不能自己批。
- 成片的色彩标记改为通用的高清视频标准，解决在常见播放器里偏色的问题；默认交付档位 `web-1080p24` 的响度校正为适合网页播放的标准。重新出片即可生效。
- 多处提速，画面不变：声音混音和画面渲染并行，只改画面时复用音频缓存；免浏览器出片的墨线和笔触更快；光追在大量重复零件的场景下占用的显存和内存明显下降。
- `beiming mcp connect --data-dir` 和 `beiming capabilities --data-dir` 填相对路径时，按敲命令时所在的目录算。
- 工作台重做了版面：上面并排两块画面（已经出的帧和带改动的试渲），下面是一条整片时间条和一行带时间的记录；手机宽度下单列可用，后台停掉、断线重连、画面版本落后时都有明确提示。
- 发版前多了一项检查：把源码打成真实安装包后跑同样的命令，核对结果和直接在仓库里跑一致。macOS 的自动检查可以改到自托管机器上跑（默认不开）。

### Removed

- 不兼容：给 AI 助手的连接入口只留 `beiming mcp connect` 一条，原来并存的 `node tools/mcp/hub.mjs`、`node tools/mcp/server.mjs`、`node core/api/cli.mjs mcp`、`node beiming/api/cli.mjs mcp` 都已停用。配过旧入口的请改成 `beiming mcp connect`，运行 `beiming mcp setup <工具名> --yes` 可以直接更新。
- 不兼容：`engine/core/noise.js` 的 `createNoise2D`、`createNoise3D` 不再接受不传种子的调用（否则分段并行渲染时各段画面会不一致）。作品里这样调用过的，请传入固定种子，例如 `createNoise3D(mulberry(7))`。
- 不兼容：旧的 23 个动词接口和它的独立服务（`node beiming/api/cli.mjs serve`）已删除，连同只给它用的 11 个环境变量（`BEIMING_API_URL`、`BEIMING_API_TOKEN`、`BEIMING_AGENT_*`、`BEIMING_DIRECTOR_MODEL`、`BEIMING_WORKER_MODEL`、`BEIMING_REVIEW_*`）。原来经它做的事改用 `beiming mcp connect` 的八个工具；环境里还设着这些变量的，删掉即可。
- 旧的本地预览服务 `engine/render/serve.mjs`、旧作品站生成物 `showcase/`、根目录的 `ROUTES.md`，以及 `npm run build` 等早期重复脚本。本地预览作品站请用 `npm run site:build`。

### Fixed

- 装包后：`beiming doctor` 不再把只在仓库里才有的检查项报成不合格；`beiming plugin` 启动报错已修；`beiming mcp connect` 里没接通的动作不再回报成功，而是直接报没接通。
- 出片：渲染出错、超时或被中断时不再挂住，也不再留下浏览器和 FFmpeg 进程；开运动模糊时镜头硬切前一帧不再混入下一个镜头；非 24 帧的作品里颗粒和墨线抖动的节奏已修正。
- 光追与 Blender 导出：修复 Windows 上复杂材质场景编译很慢且内存暴涨、灯超过 8 盏时部分灯光设置失效、镜像模型的凹凸方向反了、光滑金属轮廓偏暗等问题。
- 声音与封装：音频比画面短几毫秒时不再丢最后一帧；兼容 FFmpeg 9；`beiming audio qa` 的 `--strict-masking` 和 `--precise-window` 两个选项现在真正生效。
- Windows：修复中文路径下失败、Blender 色彩文件校验失败、后台任务偶尔被误判为失联等问题。

### Security

- 经 `beiming mcp connect` 出片时，影片文档里指定的音轨和作品文件只能读这部影片自己目录里的内容。
- 渲染后端插件在装载时会重新核对入口文件，被改动过的不装载；插件不能冒用北冥自带渲染后端的名字。
- 日志、复现包和报错里的密钥与登录信息会自动遮掉；`beiming doctor` 会检查令牌文件的权限，过宽时给出收紧的命令。
- 用 `beiming paint` 绘制贴图时，不会访问模型文件里写的外部链接。

## [1.0.0] - 2026-11-04

### Added

- 首次公开发布（标签 `v1.0`）：《北冥》10 秒概念样片，包括三个镜头、六种鲲造型、卡通着色、墨线后期和显示层（`src/`）。
- 引擎 `engine/`：确定性数学、单纯形噪声、手绘笔触；用无头 Chrome 加 FFmpeg 逐帧渲染，另有静帧与音画封装。
- 声音 `audio/`：程序化音效、采样配乐、混音与自检。
- 支持任意分辨率的原生渲染，RTX 工作站走 Vulkan 后端。Release 附 1920×1040 成片 `beiming.mp4` 和原生 3840×2080 成片 `beiming_4k.mp4`。

[Unreleased]: https://github.com/zz8011/beiming-engine/compare/v2.0.1...HEAD
[2.0.1]: https://github.com/zz8011/beiming-engine/compare/v2.0.0...v2.0.1
[2.0.0]: https://github.com/zz8011/beiming-engine/compare/v1.0...v2.0.0
[1.0.0]: https://github.com/cuiyucheng0104-afk/beiming-engine/releases/tag/v1.0
