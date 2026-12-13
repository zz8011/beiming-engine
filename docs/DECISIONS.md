# 北冥引擎 · 架构与工程决定记录

> 读者｜维护者、外部贡献者与全部 agent　状态｜生效（合并原 `D01–D21` 并纳入 2026-12-13 B 路线发布决定 `D22`）

本页汇总北冥仓库现行有效的全部架构与工程决定；与其他文档冲突时以本页为准。每条规矩保留稳定锚点（如 `#D01`、`#D21`、`#D22`），便于在文档、代码注释、测试与合规登记中直接引用。

---

## 愿景

北冥引擎（Beiming Engine）是一套**给 AI agent 与创作者使用的代码动画出片工具**：把剧本、分镜、材质与声音写进结构化代码，按统一契约确定性地渲染并封装成片。它面向需要可复现、可评审、可自动化出片的动画制作团队、开发者与 coding agent，提供四条正式渲染路线（WebGL 三渲二、北冥原生 BNE、代码动画 86 式、物理路径追踪）以及同构 CLI / SDK / MCP 入口。北冥**不做**通用非编剪辑软件、**不做**不经质量门的黑盒生成玩具，也**不把**渲染成片、构建产物或未经授权的第三方二进制塞进源码仓库。

---

## 交给模型自己定的事

在不触碰架构规矩与只读禁区的前提下，agent 可以直接决定并落地，不必先问人：

- **作品创作细节**：分镜节奏、镜头参数、材质着色、配色预设、动效曲线、代码组织与局部工程实现。
- **按需求选路线与出片迭代**：依据本机 `beiming capabilities` 结果与 [路线总指引](../routes/README.md) 选定路线，新建作品、渲染小样、按机器 QA 报告自行修片并重渲（默认自动终渲并过机器 QA，除非人指定 `--delivery-mode review`）。
- **常规工程维护**：修 bug、补单测、更新文档措辞、整理代码结构、把新发现的规律固化进 `tools/repo-check/` 检查规则或测试夹具。
- **需先问人再定的红线**：对外产品定位与许可边界、新增或废止路线、改动根 `README.md` 顶部作品站门面结构、涉及付费的贴图审批（`paint-approve`）、人工审片放行或豁免（`accept` / `waiver`）、更新回归金标准或删改已发布 Release、推送远端或改写 git 历史。

---

## 架构规矩

<a id="D01"></a>
### D01 · C 路线的定义

- **决定**：C 路线是页面型代码动画方法库加可直接出片的 C 模版，与 A 路线共用页面渲染器 `engine/render` 而非第三个 GPU 后端，复刻历史作品只是其子流程，新片按需求在四条正式路线中选取。
- **原因**：避免为同类页面动画重复维护多套浏览器渲染后端，同时把「复刻」收束为通用页面代码动画工作流里的一个子场景。
- **由哪个检查守着**：`core.terms`、`core.registry`、`route-c.manual`、`route-c.template`、`route-c.replicate`（运行 `node tools/repo-check.mjs --only core.terms,core.registry,route-c.manual,route-c.template,route-c.replicate`）。
- **何时重审**：C 路线引入独立于页面渲染器的专属渲染后端，或与 A 路线在底层宿主上分叉时。

<a id="D02"></a>
### D02 · 已公开素材的合规登记与历史不可改写

- **决定**：已获授权的公开素材（含上海美术电影制片厂相关 IP、乐奇客户材料与参考图）不下线，全部授权状态在 `docs/rights/` 实事登记（缺项写「待补」、不编造）；不改写 git 历史，需清理的内容或过期第三方签名链接查询串只在新提交里移除，新提交作者统一使用 GitHub noreply 地址（`<数字 ID>+<用户名>@users.noreply.github.com`）。
- **原因**：已有明确授权的公开内容无需破坏性下线，改写已公开历史会破坏引用与协作稳定性，显式登记册配合提交前扫描才能持续审计合规状态。
- **由哪个检查守着**：`comp.rights-register`、`cases.rights`、`comp.personal-email`、`comp.signed-urls`（运行 `node tools/repo-check.mjs --only comp.rights-register,cases.rights,comp.personal-email,comp.signed-urls`、`npm run comp:rights` 与 `npm run comp:scan -- --staged`）；强制推送与改写历史由 `.claude/hooks/guard.mjs` 拦截。
- **何时重审**：任一已登记素材授权到期或撤回，或仓库新增公开第三方授权素材时。

<a id="D04"></a>
### D04 · 路线品牌名与上游署名口径

- **决定**：对外只使用四条路线品牌名（北冥风格路线 · WebGL 三渲二、北冥原生 · BNE、北冥代码动画风格 · 86 式、北冥光追 · 物理路径追踪），产品名不带 `RTX`；BNE 为「Beiming Native Edition」缩写，上游项目名（RAEA、ThreeRT、两套风格库名）只在技术说明、署名与许可语境如实出现，不作我方产品名或新目录名（`packages/raea/`、`examples/raea/`、`docs/raea/` 与环境变量 `RAEA_BIN` 作内部兼容名保留）。
- **原因**：对外保持清晰一致的产品命名并避免误导自研与上游边界，同时如实履行上游署名义务且不破坏存量脚本路径。
- **由哪个检查守着**：`core.terms`、`core.upstream-names`、`core.registry`、`route-b.manual-boundary`（运行 `node tools/repo-check.mjs --only core.terms,core.upstream-names,core.registry,route-b.manual-boundary`）。
- **何时重审**：新增或合并对外路线、路线品牌改名，或彻底退役旧内部兼容目录名与环境变量时。

<a id="D05"></a>
### D05 · 回归金标准与认可参照分离

- **决定**：回归金标准一律由现行代码渲染并纳入基线清单管理，已发布的 Release 附件（如 `v1.0`）永不覆盖，人工认可参照单独存放登记；若现代码无法复现公开版，意外回归则修回，有意改动则重渲并另发新小版本。
- **原因**：把「代码逐帧回归基线」与「历史发版认可参照」解耦，既能抓出无意回归，又不篡改已公开发布的验收证据。
- **由哪个检查守着**：`baseline.manifests`、`baseline.references`、`baseline.approvals`、`baseline.media-provenance`（运行 `node tools/repo-check.mjs --only baseline`，逐像素回归跑 `npm run golden -- compare`）；远端 Release 删改由 `.claude/hooks/guard.mjs` 拦截。
- **何时重审**：金标准集合调整、发布新的认可基线版本，或更换主回归样片时。

<a id="D06"></a>
### D06 · 工程计划与作品出片编排解耦

- **决定**：`docs/routes/work-plan.json` 降级为引擎工程待办（用 `npm run plan:check` 与 `npm run plan:next` 维护），具体作品的出片编排完全交由各作品目录下的 `film.json` 与审片记录承担。
- **原因**：引擎工程排期与单部影片制作周期不同步，解耦后新建和迭代作品无需修改全局工程计划表。
- **由哪个检查守着**：`tools/work-plan.mjs` 与 `tools/work-plan.test.mjs`（运行 `npm run plan:check`、`node --test tools/work-plan.test.mjs`），作品描述编排由 `film.loadable`、`spec.films` 守着（运行 `node tools/repo-check.mjs --only film.loadable,spec.films`）。
- **何时重审**：彻底停用 `work-plan.json` 工程待办表，或作品契约 `film.json` 升级大版本时。

<a id="D07"></a>
### D07 · 新作品默认交付档位与影音规格

- **决定**：新作品默认交付档为 `web-1080p24`（1920×1080、24 fps、H.264 `yuv420p`、BT.709 限范围 `tv` 并完整标注色彩标签、AAC 48 kHz 立体声、−14 LUFS ±1 LU、真峰值 ≤ −1.0 dBTP），另设 `master-1080p24`、`uhd-2160p24`、`vertical-1080x1920-30`、`broadcast-1080p25`（−23 LUFS）与《北冥》专用档 `beiming-1040p24`。
- **原因**：把分辨率、帧率、色彩空间与响度标准固化进权威档位表，防止不同播放器发灰、爆音或规格漂移。
- **由哪个检查守着**：`spec.profiles`、`qa.builtin-profiles`、`qa.profiles-drift`、`qa.no-hardcoded-spec`（运行 `node tools/repo-check.mjs --only spec.profiles,qa.builtin-profiles,qa.profiles-drift,qa.no-hardcoded-spec`）；成片核验跑 `beiming film qa films/<名字>`（或仓库内 `npm run qa -- report <成片>`）。
- **何时重审**：目标分发平台变更响度、色彩或编码要求（如引入 HDR 交付）或需要增删官方档位时。

<a id="D08"></a>
### D08 · 默认自动终渲与可选人工审片闸

- **决定**：默认自动终渲并强制过机器 QA；仅在指定 `--delivery-mode review` 时启用 `look`、`animatic`、`final` 三道创作闸（终渲前须通过 `animatic` 或持有引用用户原话与出处的豁免），agent 只写 `review note` 不得自批，「已交付」「用户已认可」措辞只能由 `accepted` 状态生成。
- **原因**：日常迭代不被人工流程卡住，同时在正式交付模式下严格守住人类审签权，防止 agent 自行宣布验收通过。
- **由哪个检查守着**：`film.review-records`、`spec.reviews`、`spec.claims`、`qa.waivers`、`qa.known-issues`（运行 `node tools/repo-check.mjs --only film.review-records,spec.reviews,spec.claims,qa.waivers,qa.known-issues`），以及单测 `tests/production/gates.test.mjs`、`tests/film/lib.test.mjs`（运行 `node --test tests/production/gates.test.mjs tests/film/lib.test.mjs`）。
- **何时重审**：审片闸阶段增减、状态机语义变更，或接入外部审片审批系统时。

<a id="D09"></a>
### D09 · 运行时版本基线

- **决定**：全仓以 `tools/env/spec.json` 为唯一真值锁定核心运行时：Node ≥ 22（`.nvmrc` 为 24）、Python 3.12（锁文件覆盖 macOS arm64、Windows x64、Linux x64）、FFmpeg ≥ 7（须含 `libx264`、`aac`、`loudnorm`、`ebur128`）以及锁定版本的 `playwright-core` 与其自带 headless shell。
- **原因**：消除跨机器渲染、字体排版、浏览器内核与音频响度工具的版本漂移，让环境体检能给出确定性的修复动作。
- **由哪个检查守着**：`env.versions`、`env.python-lock`（运行 `node tools/repo-check.mjs --only env.versions,env.python-lock`），本机体检跑 `beiming doctor`（或 `npm run env:doctor`）核对 `node.version`、`npm.lock`、`playwright.core`、`browser.headless-shell`、`ffmpeg.version`、`ffmpeg.components`、`python.interpreter`、`python.packages`，单测跑 `npm run test:env`。
- **何时重审**：Node、Python、FFmpeg 或 Playwright 任一锁定版本进入 EOL，或上游渲染特性要求整体升级时。

<a id="D10"></a>
### D10 · 大文件闸门与产物存储分层

- **决定**：超过 5 MiB 的文件不进 git（历史存量记入 `LARGE-FILES.allow` 且只减不增）；底板、采样与母版存放在 Release 或对象存储，仓库只存含地址、SHA-256、大小、许可与来源的清单，一切渲染与编译产物永不入库。
- **原因**：避免大型二进制和渲染成品撑爆 git 历史拖慢克隆与检出，同时靠清单摘要保证大资产可校验复用。
- **由哪个检查守着**：`env.large-files`、`core.films-media`、`film.out-untracked`、`baseline.no-render-products`（运行 `node tools/repo-check.mjs --only env.large-files,core.films-media,film.out-untracked,baseline.no-render-products`），以及 `.githooks/pre-commit.mjs` 在提交前拦截 `films/*/out/` 与超限大文件。
- **何时重审**：调整单文件体积上限、切换外部大资产托管方案，或决定引入 git-lfs 时。

<a id="D11"></a>
### D11 · AI 生成内容的显隐式标识与来源链

- **决定**：含 AI 生成画面的作品须同时具备显式标识（片尾或作品说明写明「含 AI 生成画面」）、隐式标识（MP4 的 `comment` 元数据写入标识）以及来源链（派生底板保留 C2PA 信息或在 `plates.json` 记录完整来源链）。
- **原因**：满足内容合规披露义务，并确保每张生成底板可以回溯模型、提示词与授权边界。
- **由哪个检查守着**：`comp.aigc`、`route-b.aigc-label`、`route-c.template`、`route-a.plates`（运行 `node tools/repo-check.mjs --only comp.aigc,route-b.aigc-label,route-c.template,route-a.plates`），成片元数据核验跑 `npm run comp:aigc -- check <成片>`。
- **何时重审**：法律法规或主要分发平台更新 AIGC 显隐式标识与 C2PA 字段要求时。

<a id="D12"></a>
### D12 · 免浏览器离屏出片链路

- **决定**：提供基于 Node + Dawn / WebGPU（three.js WebGPURenderer + TSL）的免浏览器离屏出片链路（经 D18 修订后定位为核心光栅路线与页面作品通用离屏宿主），全链路只用宽松许可组件，不依赖 `engine/native/` 或 RAEA，不称作「原生」，旧作品与 86 式风格库照旧走页面渲染器。
- **原因**：摆脱无头浏览器的跨端驱动差异与截图开销，为光栅与页面作品提供高性能、许可干净且统一的离屏宿主。
- **由哪个检查守着**：`core.registry`（运行 `node tools/repo-check.mjs --only core.registry`）、`beiming/kernel/guard.mjs`（运行 `node beiming/kernel/guard.mjs`）、`beiming doctor` 的 `offscreen.deps` 与 `offscreen.gpu` 项，以及离屏单测（运行 `node tools/run-tests.mjs --only offscreen`）。
- **何时重审**：WebGPU / Dawn 跨平台支持发生重大变化，或浏览器页面渲染器退出主线时。

<a id="D13"></a>
### D13 · D 路线（北冥光追 · 物理路径追踪）的设立

- **决定**：设立第 4 条正式路线 D（`id: "d"`，`slug: "d-pathtrace"`，`backend: "pathtrace"`），用于硬表面工业产品、物理光学、建筑与体积场景；底层以版本锁 `engine/pathtrace/runtime.lock.json` 和外部锁定可执行文件（`BEIMING_PT_BIN` 或本地缓存，不入库）接入 MIT 许可的 `ThreeRT`，`engine/pathtrace/` 与 `routes/d-pathtrace/` 不放 Rust / WESL / WGSL 源码（范围经 D14 收窄至此），直出无损 PNG 序列交 `mux.mjs` 一次封装。
- **原因**：补齐物理路径追踪能力，同时让 D 路线业务目录保持纯粹轻量，不混入外部原生源码与构建产物。
- **由哪个检查守着**：`route-d.runtime-and-template`、`core.registry`、`core.upstream-names`、`comp.fsl-boundary`（运行 `node tools/repo-check.mjs --only route-d.runtime-and-template,core.registry,core.upstream-names,comp.fsl-boundary`），本机运行时核对跑 `beiming doctor --route d`（`pathtrace.runtime` 项）。
- **何时重审**：D 路线全面切换为仓内自研核心路径追踪帧源（D14 / D17）并退役外部 `ThreeRT` 运行包时。

<a id="D14"></a>
### D14 · 核心帧源（`beiming/sources/core/path/`）的源码边界

- **决定**：将 D13 禁止搬入 Rust / WESL / WGSL 源码的范围收窄至 D 路线两个目录，允许自研路径追踪核心帧源从 ThreeRT 固定提交分叉离线渲染一路并存入仓内 `beiming/sources/core/path/`（进 git）；只保留离线路径、完整保留 MIT 许可与来源说明、不用上游名命名目录或程序、编出产物不进 git、不再整仓同步上游。
- **原因**：核心每次移植都同时改动着色器函数、函数级测试与内核接线，放在主仓内才能在同一个合并请求里完成评审与原子回退。
- **由哪个检查守着**：`comp.fsl-boundary`、`comp.allowlist`、`comp.reuse`、`comp.provenance`、`route-d.runtime-and-template`（运行 `node tools/repo-check.mjs --only comp.fsl-boundary,comp.allowlist,comp.reuse,comp.provenance,route-d.runtime-and-template`），以及 `tools/release/check-core-render-split.mjs`（运行 `node tools/release/check-core-render-split.mjs`，已纳入 `npm run check:pre-push`）。
- **何时重审**：核心路径追踪内核达成 D19 前置条件准备独立拆仓，或需要从上游引入整批改动时。

<a id="D15"></a>
### D15 · Blender 主版本与三平台二进制哈希锁定

- **决定**：Blender 帧源（`beiming/sources/blender/`）、核心对拍标准答案机与资产工具统一锁定 **Blender 5.2.3 LTS**，在 `tools/env/spec.json` 登记版本号及 `darwin-arm64`、`linux-x64`、`win32-x64` 三平台主程序 SHA-256（4.5.x 历史参考统一登记为 `4.5.16`）；未安装且未设 `BEIMING_BLENDER` 时仅报 `info` 不阻断，显式路径失效或 CI `blender` 任务核对不符则失败，安装包与动态库永不入库。
- **原因**：Cycles 成像与 OIDN 降噪在不同修补版本间存在数值漂移，锁定主版本与三平台二进制摘要才能保证跨机器对拍与 CI 结论可复现。
- **由哪个检查守着**：`beiming doctor` 的 `blender.runtime` 项（运行 `beiming doctor` 或 `npm run env:doctor`）、CI `.github/workflows/ci.yml` 的 `blender` 任务（`tools/env/fetch-blender.mjs` 与 `tests/ci/blender-skips.mjs`），以及单测 `tests/env/blender-lock.test.mjs`、`tests/env/fetch-blender.test.mjs`、`tests/ci/blender-skips.test.mjs`（运行 `node --test tests/env/blender-lock.test.mjs tests/env/fetch-blender.test.mjs tests/ci/blender-skips.test.mjs`）。
- **何时重审**：Blender 5.2 LTS 发布关键数值/安全修补版，或项目升级至下一个 LTS 主版本时。

<a id="D16"></a>
### D16 · 页面主干、核心着色语言与统一合成编码栈

- **决定**：过渡期页面作品与 `three` 帧源主线宿主（`page`）沿用 **WebGL + GLSL**（以 `beiming/sources/three/caps.mjs` 与 `hosts.mjs` 声明为准），自研路径追踪核心（`beiming/sources/core/path/`）采用 **WGSL / wgpu** 并对接离屏与原生宿主，全部路线在合成与成片编码阶段统一使用 **FFmpeg**。
- **原因**：稳住既有页面作品生态与冻结契约，同时统一自研内核的跨平台着色语言与成片封装工具栈，避免各路线各自维护编码器。
- **由哪个检查守着**：`beiming/sources/three/s8.test.mjs`（运行 `node --test beiming/sources/three/s8.test.mjs`）、`beiming doctor` 的 `ffmpeg.version` 与 `ffmpeg.components` 项，以及 `spec.profiles`（运行 `node tools/repo-check.mjs --only spec.profiles`）。
- **何时重审**：页面主线宿主正式迁移至 WebGPU / TSL，或核心路径追踪更换底层着色语言/图形后端时。

<a id="D17"></a>
### D17 · 内核出帧终态与按片型过门接管规则

- **决定**：确立「内核出帧是终态、按片型过门接管」路线——接管写实片型前不承诺跨渲染体系同框互打光，接管后首批对刚体无贴图物体承诺投影、反射、溢色与遮蔽；视觉盲选须包含至少 30 组双盲对照并在看片前提交锁定判定线，仅在因负校准漏抓而作废且其余读数未触线时可由负责人签署免除记录（须记齐原话、时刻、预登记摘要与汇总读数，且速度、对拍与隐藏场景三道仍须实过）。
- **原因**：用可验证的客观门禁和事前锁定的盲测协议控制片型接管，防止质量未达标就替换稳定路线或看片后临时改通过线。
- **由哪个检查守着**：没有检查，靠评审（原接管工具 `beiming/bench/takeover.mjs` 已在 P2-S4b 拆除，已签发的硬表面接管与免除证据保留在 `beiming/bench/takeover/hard-surface/`；既有质量阈值防回退由 `beiming/verify/floorguard.mjs` 守着）。
- **何时重审**：启动下一类片型（如复杂贴图材质或写实角色）的接管评审，或重新引入自动化双盲接管工具时。

<a id="D18"></a>
### D18 · 离屏宿主由主仓库全权独立维护

- **决定**：Node + Dawn / WebGPU 离屏宿主定位为核心光栅路线与页面作品通用离屏宿主，其作品模块契约、读回与编码管线及测试均由主仓库全权独立维护，外部协作方不构成架构演进前置阻塞，未来引入外部协作一律以主仓库公开契约、决定记录与自动化门禁为唯一准入依据。
- **原因**：消除多方等待造成的接口推进僵局，明确离屏宿主的技术演进与维护权责归属主仓库。
- **由哪个检查守着**：没有检查，靠评审（离屏宿主代码质量与架构边界由 `tests/offscreen/` 与 `beiming/kernel/guard.mjs` 守着，但独立维护权责与外部协作准入无自动化检查）。
- **何时重审**：与外部团队签署新的联合维护协议，或决定将离屏宿主拆为独立开源项目时。

<a id="D19"></a>
### D19 · Windows 与 AMD 长期支持、CI 分层与拆仓节奏

- **决定**：确立 Windows 与 AMD 硬件为核心跨平台主力验证平台；CI 按 `tests/ci/ci-filter.mjs` 白名单对纯文档与作品站改动跳过重型渲染域，其余改动一律 fail-closed 全量验证；新旧架构拆仓排在硬表面片型过门接管与 `beiming/kernel/guard.mjs` 跨目录白名单清零之后执行，作品站历史数据留待拆仓前统一清理。
- **原因**：保障 macOS / Linux / Windows 三端长期可用，在不放水代码门禁的前提下节省纯文档变更的 CI 耗时，并避免未收口前仓促拆仓造成双头维护。
- **由哪个检查守着**：`tests/ci/ci-filter.mjs` 及其单测 `tests/ci/ci-filter.test.mjs`、`tests/ci/ci-plan.test.mjs`、`tests/ci/windows-paths.test.mjs`（已纳入 `npm run check:pre-push`），`env.gitattributes`、`env.eol`、`env.dual-shell`、`render.no-shell`（运行 `node tools/repo-check.mjs --only env.gitattributes,env.eol,env.dual-shell,render.no-shell`），以及 `beiming/kernel/guard.mjs`（运行 `node beiming/kernel/guard.mjs`）。
- **何时重审**：跨目录白名单全部清零准备执行拆仓，或平台支持矩阵与 CI 路径白名单需调整时。

<a id="D20"></a>
### D20 · 合规误报处置、主分支保护与日常协同节拍

- **决定**：`engine/render/lib/yuv.mjs` 中的标准 WebGL2 纹理参数样板维持源码不动、不虚填归属头、不滥加白名单，后续在扫描器侧完善过滤；主分支启用必需状态检查配合本地独立只读审查，不强制另设独立外部复核账号；日常研发按需多模型总调度，取消无人值守每日定时批处理并核销早期历史合入补审遗留项。
- **原因**：坚持实事求是（不为迎合工具造假归属元数据），并把人工评审与多模型算力集中在有真实变更的节点。
- **由哪个检查守着**：没有检查，靠评审（日常合规扫描由 `npm run comp:scan -- --staged` 执行，CI 必需检查见 `.github/workflows/ci.yml`，但仓库主分支保护配置、不虚填归属头原则与协同节拍无自动化检查）。
- **何时重审**：合规扫描器补齐标准图形 API 样板过滤，或团队规模扩大需要开启多人强制 PR 审签时。

<a id="D21"></a>
### D21 · B 路线仓内原生运行时源码构建与源码树哈希锁

- **决定**：B 路线（北冥原生 · BNE）继续保留在主仓内不迁出，原生运行时源码置于仓内 `packages/raea/`（`beiming-raea`），经 `node engine/native/runtime.mjs build` 构建到仓外缓存并由 `RAEA_BIN` 指向（编译产物与 `target/` 永不入库）；`engine/native/runtime.lock.json`（`schemaVersion: 2`）锁定 `packages/raea` 的 40 位 git 树哈希（`sourceTree`），预检不匹配或作品不在 git 工作树内一律退出码 3 拒绝，`engine/native/`、`routes/b-native/`、`examples/raea/` 不放 `.rs` / `.wesl` / `.wgsl`，TSX 统一从 `beiming-raea` 导入。
- **原因**：消除外部发行包下载依赖与版本漂移，靠源码树哈希锁保证运行时二进制与当前源码逐位一致，同时保持 MIT 业务目录与仓内原生源码树的物理隔离。
- **由哪个检查守着**：`route-b.runtime-lock`、`route-b.no-runtime-distribution`、`route-b.manual-boundary`、`comp.fsl-boundary`、`comp.reuse`（运行 `node tools/repo-check.mjs --only route-b.runtime-lock,route-b.no-runtime-distribution,route-b.manual-boundary,comp.fsl-boundary,comp.reuse`），本机预检跑 `beiming doctor --route b`（`raea.runtime` 项）与 `npm run b:preflight`，单测跑 `node --test tests/native/repo-rules.test.mjs tests/env/raea.test.mjs`。
- **何时重审**：仓内原生运行时升级大版本、变更构建落盘机制，或未来调整 B 路线在主仓中的组织形态时。

<a id="D22"></a>
### D22 · B 路线随产品发布与许可边界

- **决定**：B 路线随产品发布。桥接代码随发行包；原生运行时源码在仓内 `packages/raea/`，按 D21 仓外构建、产物不入库。上游许可与署名义务照 `docs/rights/` 执行。
- **原因**：仓库从内部工程整理为对外发布的产品时，需要将 B 路线桥接层随发行包一起交付以提供完整四路线能力，同时通过仓外构建源码与透明署名严格履行 FSL-1.1-ALv2 上游许可边界。
- **由哪个检查守着**：`route-b.no-runtime-distribution`、`route-b.runtime-lock`、`comp.fsl-boundary`、`comp.reuse`、`comp.rights-register`（运行 `node tools/repo-check.mjs --only route-b.no-runtime-distribution,route-b.runtime-lock,comp.fsl-boundary,comp.reuse,comp.rights-register`），发版打包与泄露扫描跑 `node tools/smoke-packed-packages.mjs` 与 `node beiming/kernel/guard.mjs --release-oss`。
- **何时重审**：上游运行时许可条款变更、计划在发行包内附带预编译原生运行时，或对外提供商业托管渲染服务时。

---

## 已废止的

- <a id="D03"></a>**D03（对外定位段）**：原规定 B 路线「只作内部制作层，不作为对外的产品、SDK 或渲染服务」｜被 **负责人决定（[D22](#D22)）** 取代｜2026-12-13
- **D03（源码与分发限制段）**：原规定仓库不搬入 B 路线原生运行时源码、运行时经外部发行包下载（`runtime.mjs fetch --accept-license`）｜被 **[D21](#D21)** 取代｜2026-12-07
- **D18（B 路线仓库归属段）**：原规定 B 路线仓库归属调整为后续迁出的独立外部插件壳、不再作为主干内建长期主线｜被 **[D21](#D21)** 取代｜2026-12-07
- **D13（末句 B 路线现状段）**：原规定「B 路线（北冥原生 · BNE 及实验后端 `b:rt`）保持现状不变」｜先被 **D18** 取代（2026-12-03），后由 **[D21](#D21)** 最终定案｜2026-12-03 / 2026-12-07
- **D13（Rust / WESL / WGSL 全仓禁令口径）**：原规定不把上游 Rust / WESL / WGSL 源码搬入主仓｜范围被 **[D14](#D14)** 收窄至 D 路线 `engine/pathtrace/` 与 `routes/d-pathtrace/` 两个目录｜2026-11-23
- **D12（仅限实验备选定位）**：原规定离屏出片仅作为 A、C 新作品实验备选且不进主出片链｜被 **[D18](#D18)** 修订为核心光栅路线与页面作品通用离屏宿主并由主仓库全权维护｜2026-12-03
- **D08（R13 之前口径）**：原默认全部新作品均须走人工 `look` / `animatic` / `final` 三道创作闸｜被 **R13 修订版 [D08](#D08)** 取代（改为默认自动终渲并保机器 QA，人工闸由 `--delivery-mode review` 按需开启）｜2026-11-26
- **D01 之前的旧选路口径**：原「开工只在 A 与 B 之间选」（两条路线）说法｜先被 **[D01](#D01)** 取代（2026-11-10），后随 **[D13](#D13)** 扩展为四条正式路线｜2026-11-10
