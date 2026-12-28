# 北冥引擎 · 架构与工程决定记录

> 读者｜维护者、外部贡献者与全部 agent　状态｜生效（合并原 `D01–D21`，纳入 `D22` 与 `D23`）

本页汇总北冥仓库现行有效的全部架构与工程决定；与其他文档冲突时以本页为准。每条规矩保留稳定锚点（如 `#D01`、`#D21`、`#D22`），便于在文档、代码注释、测试与合规登记中直接引用。

---

## 愿景

北冥引擎（Beiming Engine）是一套**给 AI agent 与创作者使用的代码动画出片工具**：把剧本、分镜、材质与声音写进结构化代码，按统一契约确定性地渲染并封装成片。它面向需要可复现、可评审、可自动化出片的动画制作团队、开发者与 coding agent，提供四条正式渲染路线（WebGL 三渲二、北冥原生 BNE、代码动画 86 式、物理路径追踪），以及一个命令行入口 `beiming` 和一个 MCP 入口（八个工具）。北冥**不把**渲染成片、构建产物或未经授权的第三方二进制塞进源码仓库。

---

## 交给模型自己定的事

在不触碰架构规矩与只读禁区的前提下，agent 可以直接决定并落地，不必先问人：

- **作品创作细节**：分镜节奏、镜头参数、材质着色、配色预设、动效曲线、代码组织与局部工程实现。
- **按需求选路线与出片迭代**：依据本机 `beiming capabilities` 结果与 [路线总指引](../routes/README.md) 选定路线，新建作品、渲染小样、按机器 QA 报告自行修片并重渲。新建的片子要先走完看片流程才出正式版（[D08](#D08)），人只在样张和成片两处拍板，中间不必逐步问。
- **常规工程维护**：修 bug、补单测、更新文档措辞、整理代码结构、把新发现的规律固化进 `tools/repo-check/` 检查规则或测试夹具。
- **需先问人再定的红线**：改动标明「用户决定」或「负责人决定」的架构规矩、对外产品定位与许可边界、新增或废止路线、改动根 `README.md` 顶部用户指定的作品站门面结构（2026-11-10 用户决定要求保留居中标题、10 秒样片动图链接到作品站、动图下方的样片说明与徽章以及紧接一行可直接点开的导航链接）、涉及付费的贴图审批（`paint-approve`）、人工审片放行或豁免（`accept` / `waiver`）、更新回归金标准或删改已发布 Release、推送远端或改写 git 历史。

---

## 架构规矩

> 改动权限：标「用户决定」或「负责人决定」的条目改动前必须先问用户/负责人；标「集成者决定」的条目可在有新证据时由集成负责人修订并记录。
>
> 每条的「决定」「原因」取自原决定记录；「何时重审」是收成一页时补写的提示，原记录里没有，不构成约束，约束以「决定」一栏为准。

<a id="D01"></a>
### D01 · C 路线的定义

- **决定**：C 路线是页面型代码动画方法库加可直接出片的 C 模版，与 A 路线共用页面渲染器 `engine/render` 而非第三个 GPU 后端；复刻历史作品只是其子流程，新片按需求在四条正式路线中选取。
- **原因**：避免为同类页面动画重复维护多套浏览器渲染后端，同时把「复刻」收束为通用页面代码动画工作流里的一个子场景。
- **由哪个检查守着**：`core.terms`、`core.registry`、`route-c.manual`、`route-c.template`、`route-c.replicate`（运行 `node tools/repo-check.mjs --only core.terms,core.registry,route-c.manual,route-c.template,route-c.replicate`）。
- **何时重审**：C 路线引入独立于页面渲染器的专属渲染后端，或与 A 路线在底层宿主上分叉时（集成者决定，2026-11-10）。

<a id="D02"></a>
### D02 · 已公开素材的合规登记与历史不可改写

- **决定**：已获授权的公开素材（含上海美术电影制片厂相关 IP、乐奇相关客户材料与参考图）不下线，全部授权状态在 `docs/rights/` 如实登记（授权方、范围、期限、证据位置；缺项写「待补」、不编造）；不改写已公开的 git 历史，需删除的内容或过期第三方签名下载链接（历史 TTS 原始响应里的查询串）只在新提交里移除（过期查询串去掉即可，无需轮换任何密钥）；新提交作者统一使用带账号数字 ID 的 GitHub noreply 地址（`<数字 ID>+<用户名>@users.noreply.github.com`，不带数字 ID 不会关联到账号），未推送的本地提交在推送前统一改成该地址。
- **原因**：已有明确授权的公开内容无需破坏性下线，改写已公开历史会破坏引用与协作稳定性，显式登记册配合提交前扫描才能持续审计合规状态。
- **由哪个检查守着**：`comp.rights-register`、`cases.rights`、`comp.personal-email`、`comp.signed-urls`（运行 `node tools/repo-check.mjs --only comp.rights-register,cases.rights,comp.personal-email,comp.signed-urls`、`npm run comp:rights` 与 `npm run comp:scan -- --staged`）；强制推送与改写历史由 `.claude/hooks/guard.mjs` 拦截。
- **何时重审**：任一已登记素材授权到期或撤回，或仓库新增公开第三方授权素材时（用户决定，2026-11-10；改动前须先问用户）。

<a id="D04"></a>
### D04 · 路线品牌名与上游署名口径

- **决定**：对外只使用四条路线品牌名（北冥风格路线 · WebGL 三渲二、北冥原生 · BNE、北冥代码动画风格 · 86 式、北冥光追 · 物理路径追踪），产品名不带 `RTX`；BNE 为「北冥原生」的英文缩写（Beiming Native Edition），不暗示自研运行时；上游项目名（RAEA、ThreeRT、两套风格库名）只在技术说明、署名区块与许可说明里如实出现，不得作为我方产品名或新目录名，「历史代号」一词改称「上游项目名（内部目录沿用）」（仓内现行目录与变量统一为 `packages/r3d/`、`examples/r3d/`、`docs/r3d/` 与 `R3D_BIN`）。
- **原因**：对外保持清晰一致的产品命名并避免误导自研与上游边界，同时如实履行上游署名义务且不破坏存量脚本路径。
- **由哪个检查守着**：`core.terms`、`core.upstream-names`、`core.registry`、`route-b.manual-boundary`（运行 `node tools/repo-check.mjs --only core.terms,core.upstream-names,core.registry,route-b.manual-boundary`）。
- **何时重审**：新增或合并对外路线、路线品牌改名，或彻底退役旧内部兼容目录名与环境变量时（集成者决定，2026-11-10）。

<a id="D05"></a>
### D05 · 回归金标准与认可参照分离

- **决定**：回归金标准一律由现行代码渲染并纳入基线清单管理，认可参照单独存放登记；已发布的 `v1.0` Release 附件永不覆盖。针对《北冥》公开成片（`v1.0` 发布与 `media/` 中带红珊瑚的版本）若现行代码无法复现，先查清原因：若是仓库改动造成的意外回归则修回到公开版，若是有意改动则以现代码版为准重渲 `media/` 并另发 `v1.0.1`。
- **原因**：把「代码逐帧回归基线」与「历史发版认可参照」解耦，既能抓出无意回归，又不篡改已公开发布的验收证据。
- **由哪个检查守着**：`baseline.manifests`、`baseline.references`、`baseline.approvals`、`baseline.media-provenance`（运行 `node tools/repo-check.mjs --only baseline`，逐像素回归跑 `npm run golden -- compare`）；远端 Release 删改由 `.claude/hooks/guard.mjs` 拦截。
- **何时重审**：金标准集合调整、发布新的认可基线版本，或更换主回归样片时（集成者决定，2026-11-10）。

<a id="D06"></a>
### D06 · 工程计划与作品出片编排解耦

- **决定**：`docs/routes/work-plan.json` 降级为「引擎工程待办」（维护命令为 `npm run plan:check` 与 `npm run plan:next`；原定 `routes:*` 别名保留一个版本，现已按期移除），具体作品的出片编排完全交由各作品目录下的 `film.json` 与审片记录承担。
- **原因**：引擎工程排期与单部影片制作周期不同步，解耦后新建和迭代作品无需修改全局工程计划表。
- **由哪个检查守着**：`tools/work-plan.mjs` 与 `tools/work-plan.test.mjs`（运行 `npm run plan:check`、`node --test tools/work-plan.test.mjs`），作品描述编排由 `film.loadable`、`spec.films` 守着（运行 `node tools/repo-check.mjs --only film.loadable,spec.films`）。
- **何时重审**：彻底停用 `work-plan.json` 工程待办表，或作品契约 `film.json` 升级大版本时（集成者决定，2026-11-10）。

<a id="D07"></a>
### D07 · 新作品默认交付档位与影音规格

- **决定**：新作品默认交付档为 `web-1080p24`（1920×1080、24 fps、H.264 `yuv420p`、BT.709 限范围 `tv` 并完整标注色彩标签、AAC 48 kHz 立体声、−14 LUFS ±1 LU、真峰值 ≤ −1.0 dBTP），另设 `master-1080p24`、`uhd-2160p24`、`vertical-1080x1920-30`、`broadcast-1080p25`（−23 LUFS）与《北冥》专用档 `beiming-1040p24`（权威档位定义见 `engine/production/profiles.json`）。
- **原因**：把分辨率、帧率、色彩空间与响度标准固化进权威档位表，防止不同播放器发灰、爆音或规格漂移。
- **由哪个检查守着**：`spec.profiles`、`qa.builtin-profiles`、`qa.profiles-drift`、`qa.no-hardcoded-spec`（运行 `node tools/repo-check.mjs --only spec.profiles,qa.builtin-profiles,qa.profiles-drift,qa.no-hardcoded-spec`）；成片核验跑 `beiming film qa films/<名字>`（或仓库内 `beiming qa report <成片>`）。
- **何时重审**：目标分发平台变更响度、色彩或编码要求（如引入 HDR 交付）或需要增删官方档位时（集成者决定，2026-11-10）。

<a id="D08"></a>
### D08 · 新片走完看片流程才终渲，用户在样张和成片两处拍板

- **决定**：`beiming new` 新建的片子（`film.json` 里有 `"flow": 1`）走完看片流程才能终渲：需求与每镜说明写好，用户按原话认可样张（`look`），小样另有一个没参与制作的 agent 看过，必须处置的毛病和用户的每条意见都有着落。没走完时 `build --final` 退出码 4、一帧不渲，并说缺什么、下一步做什么。用户怎么定都算数：按原话只免样张、按原话认可或豁免小样、按原话整部直接出；agent 不能替用户批准，看片的 agent 也只提意见。没有这个标记的老作品照旧，终渲不等人批准。`--delivery-mode review` 不分新老都更严：`look`、`animatic` 各要用户认可，或带原话与出处的豁免。机器 QA 哪一种都必过；「已交付」「用户已认可」措辞只能由 `accepted` 状态生成。终渲每出一版在作品目录留一份随作品提交的摘要（`review/runs/<run-id>.json`：成片指纹与机器 QA 结论）；同一交付档位重出终渲之前，上一版若机器 QA 通过，须先有看过那版成片的 final 审片记录——用户的 approve / reject 都算，新片另认看片的答卷，老作品和用户说过「直接出」的新片另认 agent 的 `review note`；上一版机器 QA 没过视为已有结论。工作版、预演、帧段、换档位出片不受这一条限制，没有摘要的旧终渲不追究。流程的每一步只写在 [审片总页](creative-review/README.md)「新片的看片流程」。
- **原因**：流程只靠 agent 自觉时会漏：镜头没写要拍什么，小样没人看就出了正式版，审片记录里几乎只剩「通过」。改由程序守着「没走完出不了正式版」；人只看最该由人定的两处（样张定画风，成片定交付）；找毛病交给没参与制作的 agent，不让做片的给自己判合格。出片记录原先只在不入库的运行目录里，换一份检出就没了；把每一版成片与对它的结论连成能入库的链，才能数出各类片子出了几版、被打回在哪里。
- **由哪个检查守着**：`film.review-records`、`spec.reviews`、`spec.claims`、`qa.waivers`、`qa.known-issues`、`agent.handbook-claims`（运行 `node tools/repo-check.mjs --only film.review-records,spec.reviews,spec.claims,qa.waivers,qa.known-issues,agent.handbook-claims`），以及单测 `tests/film/flow.test.mjs`、`tests/film/watch.test.mjs`、`tests/production/gates.test.mjs`、`tests/film/lib.test.mjs`、`tests/film/finals.test.mjs`（运行 `node --test tests/film/flow.test.mjs tests/film/watch.test.mjs tests/production/gates.test.mjs tests/film/lib.test.mjs tests/film/finals.test.mjs`）。
- **何时重审**：看片流程的步骤增减、状态机语义变更，或接入外部审片审批系统时（用户决定，2026-12-29，原话「每部先看样张」；改动前须先问用户。终渲摘要与「重出前上一版须有结论」由负责人 2026-12-21 决定）。

<a id="D09"></a>
### D09 · 运行时版本基线

- **决定**：全仓以 `tools/env/spec.json` 为核心运行时要求的唯一真值，具体版本号不在此重复抄录：Node.js 最低与推荐版本见 `tools/env/spec.json`（`node` 段）、`package.json`（`engines.node`）与 `.nvmrc`；Python 版本见 `tools/env/spec.json`（`python` 段）与 `.python-version`（锁文件 `requirements.lock` 覆盖 macOS arm64、Windows x64、Linux x64）；FFmpeg 最低主版本与必需组件（`libx264`、`aac`、`loudnorm`、`ebur128`）见 `tools/env/spec.json`（`ffmpeg` 段）；`playwright-core` 及其自带 `chromium-headless-shell` 的锁定版本见 `package.json` 与 `tools/env/spec.json`（`playwright` 段）。
- **原因**：消除跨机器渲染、字体排版、浏览器内核与音频响度工具的版本漂移，让环境体检能给出确定性的修复动作。
- **由哪个检查守着**：`env.versions`、`env.python-lock`（运行 `node tools/repo-check.mjs --only env.versions,env.python-lock`），本机体检跑 `beiming doctor`核对 `node.version`、`npm.lock`、`playwright.core`、`browser.headless-shell`、`ffmpeg.version`、`ffmpeg.components`、`python.interpreter`、`python.packages`，单测跑 `npm run test:env`。
- **何时重审**：Node、Python、FFmpeg 或 Playwright 任一锁定版本进入 EOL，或上游渲染特性要求整体升级时（集成者决定，2026-11-10）。

<a id="D10"></a>
### D10 · 大文件闸门与产物存储分层

- **决定**：超过 5 MiB 的文件不进 git（阈值登记在 `tools/env/spec.json` 的 `storage` 段，历史存量记入 `LARGE-FILES.allow` 且只减不增）；底板、采样与母版存放在 Release 或对象存储，仓库只存含地址、SHA-256、大小、许可与来源的清单，一切渲染与编译产物永不入库。
- **原因**：避免大型二进制和渲染成品撑爆 git 历史拖慢克隆与检出，同时靠清单摘要保证大资产可校验复用。
- **由哪个检查守着**：`env.large-files`、`core.films-media`、`film.out-untracked`、`baseline.no-render-products`（运行 `node tools/repo-check.mjs --only env.large-files,core.films-media,film.out-untracked,baseline.no-render-products`），以及 `.githooks/pre-commit.mjs` 在提交前拦截 `films/*/out/` 与超限大文件。
- **何时重审**：调整单文件体积上限、切换外部大资产托管方案，或决定引入 git-lfs 时（集成者决定，2026-11-10）。

<a id="D11"></a>
### D11 · AI 生成内容的显隐式标识与来源链

- **决定**：含 AI 生成画面的作品须同时具备显式标识（片尾或作品说明写明「含 AI 生成画面」）、隐式标识（MP4 的 `comment` 元数据写入标识）以及来源链（派生底板保留 C2PA 信息或在 `plates.json` 记录完整来源链）。
- **原因**：满足内容合规披露义务，并确保每张生成底板可以回溯模型、提示词与授权边界。
- **由哪个检查守着**：`comp.aigc`、`route-b.aigc-label`、`route-c.template`、`route-a.plates`（运行 `node tools/repo-check.mjs --only comp.aigc,route-b.aigc-label,route-c.template,route-a.plates`），成片元数据核验跑 `npm run comp:aigc -- check <成片>`。
- **何时重审**：法律法规或主要分发平台更新 AIGC 显隐式标识与 C2PA 字段要求时（集成者决定，2026-11-10）。

<a id="D12"></a>
### D12 · 免浏览器离屏出片链路

- **决定**：提供基于 Node + Dawn / `webgpu` 与 `three.js`（`WebGPURenderer` + TSL；`three` 与 `webgpu` 锁定版本见 `package.json`）的免浏览器离屏出片链路：作品写成作品模块，在 Chrome 的 WebGPU 里预览、在 Node + Dawn 里离屏出片（经 D18 修订后定位为核心光栅路线与页面作品通用离屏宿主），旧作品与 86 式风格库照旧走页面渲染器（D01 对它们不变）；离屏出片不叫「原生」（「原生」专指 B 路线与 beiming-r3D）；全链路只用宽松许可组件，不依赖 `engine/native/`、beiming-r3D 与 vork；实验阶段不进 `beiming film` 出片链，须通过质量门再登记（在 `routes/routes.json` 中为 A、C 的 `backend` 增列 `webgpu`、`renderers` 增列第三项 `offscreen`，设计与门槛见 [docs/offscreen/README.md](offscreen/README.md)）。
- **原因**：摆脱无头浏览器的跨端驱动差异与截图开销，为光栅与页面作品提供高性能、许可干净且统一的离屏宿主。
- **由哪个检查守着**：`core.registry`（运行 `node tools/repo-check.mjs --only core.registry`）、`beiming/kernel/guard.mjs`（运行 `node beiming/kernel/guard.mjs`）、`beiming doctor` 的 `offscreen.deps` 与 `offscreen.gpu` 项，以及离屏单测（运行 `node tools/run-tests.mjs --only offscreen`）。
- **何时重审**：WebGPU / Dawn 跨平台支持发生重大变化，或浏览器页面渲染器退出主线时（用户决定，2026-11-17；改动前须先问用户）。

<a id="D13"></a>
### D13 · D 路线（北冥光追 · 物理路径追踪）的设立

- **决定**：设立第 4 条正式路线 D（`id: "d"`，`slug: "d-pathtrace"`，`backend: "pathtrace"`），用于硬表面工业产品、物理金属与镜面光学、建筑空间、体积烟火流体与科幻大片；底层调用 MIT 许可的第三方开源运行时 `ThreeRT`（`meshy-dev/ThreeRT`），以版本锁 `engine/pathtrace/runtime.lock.json`（锁定版本号、上游固定提交与各平台哈希，亦见 `tools/env/spec.json` 的 `pathtrace` 段）和外部锁定可执行文件（`BEIMING_PT_BIN` 或本地缓存，不入库，按 D10 分层）接入，`engine/pathtrace/` 与 `routes/d-pathtrace/` 不放 Rust / WESL / WGSL 源码（范围经 D14 收窄至此），直出无损 PNG 序列交 `mux.mjs` 一次封装；对外品牌名遵守 D04（不带 `RTX`、不用上游项目名当路线名、目录名或变量名）。
- **原因**：补齐物理路径追踪能力，同时让 D 路线业务目录保持纯粹轻量，不混入外部原生源码与构建产物。
- **由哪个检查守着**：`route-d.runtime-and-template`、`core.registry`、`core.upstream-names`、`comp.fsl-boundary`（运行 `node tools/repo-check.mjs --only route-d.runtime-and-template,core.registry,core.upstream-names,comp.fsl-boundary`），本机运行时核对跑 `beiming doctor --route d`（`pathtrace.runtime` 项）。
- **何时重审**：D 路线全面切换为仓内自研核心路径追踪帧源（D14 / D17）并退役外部 `ThreeRT` 运行包时（用户决定，2026-11-18；改动前须先问用户）。

<a id="D14"></a>
### D14 · 核心帧源（`beiming/sources/core/path/`）的源码边界

- **决定**：将 D13 禁止搬入 Rust / WESL / WGSL 源码的范围收窄至 D 路线 `engine/pathtrace/` 与 `routes/d-pathtrace/` 两个目录，允许核心帧源的路径追踪内核从 ThreeRT 的一个固定提交分叉并存入仓内 `beiming/sources/core/path/`（进 git），之后由本仓库自行维护、逐函数照 Cycles 改写，且须遵守五条边界：① 只放切过的离线渲染一路，上游的实时预览、游戏运行时、物理、体素及其第三方补丁不进仓库；② 保留上游 MIT 许可全文与版权人声明，每个源自上游的文件注明来源与「改过」，目录内保留来源说明写清上游地址、固定提交与切掉了什么；③ 目录、文件、程序不用上游项目名命名（D04），上游项目名只在技术说明、署名与许可说明里出现；④ 编出的程序与构建缓存不进 git（D10）；⑤ 不再跟上游同步，以后要用上游的新改动，逐个挑、逐个登记。
- **原因**：核心的每一次移植都是「着色器函数、函数级测试、接进内核」三样一起改，放在主仓内才能在同一个合并请求里审完并一起回退。
- **由哪个检查守着**：`comp.fsl-boundary`、`comp.allowlist`、`comp.reuse`、`comp.provenance`、`route-d.runtime-and-template`（运行 `node tools/repo-check.mjs --only comp.fsl-boundary,comp.allowlist,comp.reuse,comp.provenance,route-d.runtime-and-template`），以及 `tools/release/check-core-render-split.mjs`（运行 `node tools/release/check-core-render-split.mjs`，已纳入 `npm run check:pre-push`）。
- **何时重审**：核心路径追踪内核达成 D19 前置条件准备独立拆仓，或需要从上游引入整批改动时（用户决定，2026-11-23；改动前须先问用户）。

<a id="D15"></a>
### D15 · Blender 主版本与三平台二进制哈希锁定

- **决定**：三种角色（Blender 帧源 `beiming/sources/blender/`、核心对拍标准答案机、资产与场景包工具）统一锁定同一 Blender LTS 主版本与 `darwin-arm64`、`linux-x64`、`win32-x64` 三平台主可执行文件 SHA-256，锁定主版本号、4.5.x 历史参考版本与三平台摘要及修复提示均登记在 `tools/env/spec.json` 的 `blender` 段（版本号与哈希以该文件为唯一出处）。解析时显式设 `BEIMING_BLENDER` 只核对它（不回退默认路径或 `PATH`）；未设时 macOS 优先查 `/Applications/Blender.app/Contents/MacOS/Blender` 再查 `PATH`，Linux / Windows 直接查 `PATH`。未安装且未设 `BEIMING_BLENDER` 时可选模式仅报 `info`（退出码 0，不阻断 `doctor` 与 CI `env-smoke`）、强制模式 `fail`；显式路径失效或无法执行/解析一律 `fail`；版本不符、摘要不符或该平台摘要待采（`pending-capture`）绝不静默标绿（可选模式 `warn`、强制模式 `fail`，待采固定 `warn`）。CI `.github/workflows/ci.yml` 的独立 `blender` 任务用 `tools/env/fetch-blender.mjs` 核对压缩包与主程序双重 SHA-256，要求 `blender.runtime` 为 `pass`，且 `beiming/sources/blender/` 测试中未写明原因或原因不在 `tests/ci/blender-skips.mjs` 放行名单上的跳过一律判失败（`release.yml` 复用 CI 时不跑该任务）；安装包、可执行文件与动态库永不入库（D10）。
- **原因**：2026-11-30 实机盘点发现主力开发机（macOS arm64，原 5.2.0）与 Linux RTX 5090 标准答案机（5.2.3）存在双机版本漂移，且 4.5.x 历史参考在 5090 实机装着并可核对的 4.5.16 与已无机器安装的 4.5.11 之间口径不统一；升级对齐并按官方发行包实采三平台主程序 SHA-256（5.2.0 到 5.2.3 自带 OIDN 仍是 2.5.0、仅末尾代码签名不同，四组降噪对拍已在 5.2.3 上重跑）。
- **由哪个检查守着**：`beiming doctor` 的 `blender.runtime` 项（运行 `beiming doctor`）、CI `.github/workflows/ci.yml` 的 `blender` 任务（`tools/env/fetch-blender.mjs` 与 `tests/ci/blender-skips.mjs`），以及单测 `tests/env/blender-lock.test.mjs`、`tests/env/fetch-blender.test.mjs`、`tests/ci/blender-skips.test.mjs`（运行 `node --test tests/env/blender-lock.test.mjs tests/env/fetch-blender.test.mjs tests/ci/blender-skips.test.mjs`）。
- **何时重审**：当前锁定 LTS 分支发布关键修补版，或项目升级至下一个 LTS 主版本时（用户授权、由集成负责人定，2026-12-01）。

<a id="D16"></a>
### D16 · 页面主干、核心着色语言与统一合成编码栈

- **决定**：过渡期页面作品与 `three` 帧源主线宿主（`page`）沿用 **WebGL + GLSL**，不因离屏实验通路而回改页面渲染器主干，正式口径以 `beiming/sources/three/caps.mjs` 与 `hosts.mjs`（`hosts: ['page']`）为准，已冻结的 `beiming/kernel/contracts/` v0.1 契约文档正文保持冻结原样（清除原未决占位口径）；自研路径追踪核心（`beiming/sources/core/path/`）采用 **WGSL / wgpu** 并对接离屏与原生宿主，不把上游运行时二进制要求混入核心源码边界（沿用 D14）；全部路线在合成、混音封装与成片编码阶段统一使用 **FFmpeg**（沿用 D07、D09）。
- **原因**：稳住既有页面作品生态与冻结契约，同时统一自研内核的跨平台着色语言与成片封装工具栈，避免各路线各自维护编码器。
- **由哪个检查守着**：`beiming/sources/three/s8.test.mjs`（运行 `node --test beiming/sources/three/s8.test.mjs`）、`beiming doctor` 的 `ffmpeg.version` 与 `ffmpeg.components` 项，以及 `spec.profiles`（运行 `node tools/repo-check.mjs --only spec.profiles`）。
- **何时重审**：页面主线宿主正式迁移至 WebGPU / TSL，或核心路径追踪更换底层着色语言/图形后端时（用户决定，2026-12-03；改动前须先问用户）。

<a id="D17"></a>
### D17 · 内核出帧终态与按片型过门接管规则

- **决定**：确立「内核出帧是终态、按片型过门接管」路线（未过门片型继续由既有稳定路线承接；按物理对拍精度、确定性、速度门与视觉盲测四项客观门槛逐类接管）。接管写实片型前不承诺跨渲染体系同框物理互打光；接管写实片型后首批对刚体无贴图物体承诺真实物理投影、反射、表面间色彩溢色与环境遮蔽，再按材质节点与纹理对拍进度分批扩展。视觉盲选须包含至少 30 组双盲对照样本并采用统计显著性判定，样本配对规则、显著性水平与判定线须在看片评审前提交版本库并固定，不得在查看盲测结果后调整判定线。按预登记规则仅因负校准漏抓而作废、且其余读数都没触线的那一次盲选，可由负责人决定免除；辨认数到了拒绝线、样本或负校准组数不够、动态片段不足 3 段或没过、预登记不早于首次看片的盲选，以及已经通过的盲选，都不能免除。时间顺序须满足「预登记 ≤ 首次看片 ≤ 免除决定 ≤ 接管判定」；免除记录须写齐决定人（负责人）、决定时刻、原话、作废那次的预登记引用与摘要、首次看片时刻、汇总读数与作废原因（缺一项不签发；只记汇总读数，不写逐组的左右对应），接管记录、命令行摘要与看板里这一道写「免除（负责人决定）」而不写「通过」，且速度、场景包对拍、隐藏场景第 5 级三道照旧必须实过。
- **原因**：用可验证的客观门禁和事前锁定的盲测协议控制片型接管，防止质量未达标就替换稳定路线或看片后临时改通过线。
- **由哪个检查守着**：没有检查，靠评审（原接管工具 `beiming/bench/takeover.mjs` 已在 P2-S4b 拆除，已签发的硬表面接管与免除证据保留在 `beiming/bench/takeover/hard-surface/`；既有质量阈值防回退由 `beiming/verify/floorguard.mjs` 守着）。
- **何时重审**：启动下一类片型（如复杂贴图材质或写实角色）的接管评审，或重新引入自动化双盲接管工具时（用户决定，2026-12-03；免除规则为负责人 2026-12-08 决定；改动前须先问用户/负责人）。

<a id="D18"></a>
### D18 · 离屏宿主由主仓库全权独立维护

- **决定**：Node + Dawn / WebGPU 离屏宿主定位为核心光栅路线与页面作品通用离屏宿主（统一承接免浏览器离屏出片与核心帧源光栅路径宿主职责），其作品模块契约、读回与编码管线及测试均由主仓库全权独立维护，外部协作方不构成架构演进与接口调整的前置阻塞；既有涉及离屏宿主边界与跨端定位的历史协作确认事项正式结案，未来引入外部协作一律以主仓库公开契约、决定记录与自动化门禁为唯一准入依据。
- **原因**：消除多方等待造成的接口推进僵局，明确离屏宿主的技术演进与维护权责归属主仓库。
- **由哪个检查守着**：没有检查，靠评审（离屏宿主代码质量与架构边界由 `tests/offscreen/` 与 `beiming/kernel/guard.mjs` 守着，但独立维护权责与外部协作准入无自动化检查）。
- **何时重审**：与外部团队签署新的联合维护协议，或决定将离屏宿主拆为独立开源项目时（用户决定，2026-12-03；改动前须先问用户）。

<a id="D19"></a>
### D19 · Windows 与 AMD 长期支持、CI 分层与拆仓节奏

- **决定**：撤销原定 Windows 专项冻结预案，确立 Windows 与 AMD 硬件（与 macOS Apple Silicon / Metal、Linux CUDA / Vulkan 并列）为核心跨平台主力验证平台；CI 按 `tests/ci/ci-filter.mjs` 白名单仅在全部变更路径落入纯文档或作品站静态资源白名单时跳过重型渲染域，其余任何源码、契约、JSON 配置、路由文档、检查规则、测试或工作流改动一律 fail-closed 全量验证；新旧架构（`beiming/` 与 `engine/`、`tools/`、`routes/` 等）拆仓排在硬表面片型过门接管与 `beiming/kernel/guard.mjs` 跨目录临时白名单全部清零收口之后执行，作品站与案例归档的历史数据暂维持现状、不穿插零散修改，留待拆仓前统一清理。
- **原因**：保障 macOS / Linux / Windows 三端长期可用，在不放水代码门禁的前提下节省纯文档变更的 CI 耗时，并避免未收口前仓促拆仓造成双头维护。
- **由哪个检查守着**：`tests/ci/ci-filter.mjs` 及其单测 `tests/ci/ci-filter.test.mjs`、`tests/ci/ci-plan.test.mjs`、`tests/ci/windows-paths.test.mjs`（已纳入 `npm run check:pre-push`），`env.gitattributes`、`env.eol`、`env.dual-shell`、`render.no-shell`（运行 `node tools/repo-check.mjs --only env.gitattributes,env.eol,env.dual-shell,render.no-shell`），以及 `beiming/kernel/guard.mjs`（运行 `node beiming/kernel/guard.mjs`）。
- **何时重审**：跨目录白名单全部清零准备执行拆仓，或平台支持矩阵与 CI 路径白名单需调整时（用户决定，2026-12-03；改动前须先问用户）。

<a id="D20"></a>
### D20 · 合规误报处置、主分支保护与日常协同节拍

- **决定**：`engine/render/lib/yuv.mjs`（第 301–307 行）中的标准 WebGL2 纹理参数样板维持源码不动、不虚填不实第三方归属头、不滥加文件级豁免白名单，后续在合规扫描器侧完善过滤；主分支（`main`）启用必需状态检查配合本地独立只读审查，不强制另设独立外部复核账号；日常研发采用按需多模型总调度，取消无人值守每日定时批处理并核销早期历史合入 PR 的补审遗留项，后续所有新合入一律严格执行当前自动化门禁、更新日志片段与独立只读审查流程。
- **原因**：坚持实事求是（不为迎合工具造假归属元数据），并把人工评审与多模型算力集中在有真实变更的节点。
- **由哪个检查守着**：没有检查，靠评审（日常合规扫描由 `npm run comp:scan -- --staged` 执行，CI 必需检查见 `.github/workflows/ci.yml`，但仓库主分支保护配置、不虚填归属头原则与协同节拍无自动化检查）。
- **何时重审**：合规扫描器补齐标准图形 API 样板过滤，或团队规模扩大需要开启多人强制 PR 审签时（用户决定，2026-12-03；改动前须先问用户）。

<a id="D21"></a>
### D21 · B 路线仓内原生运行时源码构建与源码树哈希锁

- **决定**：B 路线（北冥原生 · BNE）继续保留在主仓内，不迁出为独立外部插件壳、不拆分为独立源码仓库；原生运行时源码置于仓内 `packages/r3d/`（`beiming-r3d`），移除 `runtime.mjs fetch --accept-license` 外部下载流程以及 B 路线原生运行时的 `BNE_ALLOW_VERSION` 放行开关（`BNE_ALLOW_VERSION` 仅继续供实验性外置工具 `rt` 与 `cond` 使用）；经 `node engine/native/runtime.mjs build` 构建到仓外缓存并由 `R3D_BIN` 指向（编译产物、动态库、`target/` 缓存与安装目录永不入库，SDK 依赖安装只在仓外暂存副本中执行，不在仓内 `packages/r3d/` 生成 `node_modules` 或改写锁文件）；`engine/native/runtime.lock.json`（`schemaVersion: 2`）锁定 `sourceDir`、`binaryName`、版本号（具体版本号见该文件）与 `packages/r3d` 的 40 位 git 树哈希（`sourceTree`），预检逐项核对 `R3D_BIN`、实时 `sourceTree`、`.beiming-runtime.json`、`VERSION` 与可执行文件及动态库 SHA-256，任一项缺失/不匹配或作品不在 git 工作树内（如 `git archive` 导出目录）一律退出码 3 拒绝；`engine/native/`、`routes/b-native/`、`examples/r3d/` 不放 `.rs` / `.wesl` / `.wgsl`，TSX 统一从 `beiming-r3d` 导入。
- **原因**：消除外部发行包下载依赖与版本漂移，靠源码树哈希锁保证运行时二进制与当前源码逐位一致，同时保持 MIT 业务目录与仓内原生源码树的物理隔离。
- **由哪个检查守着**：`route-b.runtime-lock`、`route-b.no-runtime-distribution`、`route-b.manual-boundary`、`comp.fsl-boundary`、`comp.reuse`（运行 `node tools/repo-check.mjs --only route-b.runtime-lock,route-b.no-runtime-distribution,route-b.manual-boundary,comp.fsl-boundary,comp.reuse`），本机预检跑 `beiming doctor --route b`（`r3d.runtime` 项）与 `beiming b preflight`，单测跑 `node --test tests/native/repo-rules.test.mjs tests/env/r3d.test.mjs`。
- **何时重审**：仓内原生运行时升级大版本、变更构建落盘机制，或未来调整 B 路线在主仓中的组织形态时（用户决定，2026-12-07；改动前须先问用户）。

<a id="D22"></a>
### D22 · B 路线随产品发布与许可边界

- **决定**：B 路线可以随产品对外发布。原 D03 里没被取代的两句继续有效：入口文档写清许可边界与上游署名；若将来要商业化对外提供，先取得上游书面许可。原生运行时的源码位置与构建方式按 [D21](#D21)。
- **原因**：负责人 2026-12-13 确认 B 路线可以对外发布；原 D03「只作内部制作层」的写法是误记。
- **由哪个检查守着**：`route-b.no-runtime-distribution`、`route-b.runtime-lock`、`comp.fsl-boundary`、`comp.reuse`、`comp.rights-register`（运行 `node tools/repo-check.mjs --only route-b.no-runtime-distribution,route-b.runtime-lock,comp.fsl-boundary,comp.reuse,comp.rights-register`），发版打包与泄露扫描跑 `node tools/smoke-packed-packages.mjs` 与 `node beiming/kernel/guard.mjs --release-oss`。
- **何时重审**：B 路线对外发布的范围或方式要变时（负责人决定，2026-12-13；改动前须先问负责人）。

<a id="D23"></a>
### D23 · 允许旧目录静态引用内核三个叶子目录

- **决定**：在 `beiming/kernel/guard.mjs` 的 `no-reverse-import` 规则下，仅放行旧目录（`engine/`、`tools/`、`routes/`、`films/` 等）静态引用 `core/foundation/`（基础工具）、`core/verify/`（像素与感知量测）、`core/backends/webgpu/`（统一离屏宿主）三个内核叶子目录；旧目录仍禁止引用 `beiming/**` 及 `core/` 其余子目录（`core/api`、`core/kernel`、`core/jobs` 与除 `webgpu` 外的 `core/backends`），三个被放行目录也仍严禁反向依赖旧目录或 `core/` 上层。
- **原因**：这三个目录是不依赖上层的纯底层叶子模块，过去因静态单向禁令不得不在新旧目录各留一份重复实现，导致修改漏同步与双宿主漂移；定向放行后可把共享底座与离屏宿主收成唯一权威，同时继续守住 `core/` 内部严格 DAG 与旧目录不侵入上层。
- **由哪个检查守着**：`beiming/kernel/guard.mjs` 的 `ALLOWED_LEGACY_CORE_DIRS` 与 `no-reverse-import` / `no-legacy-import` / `dag-layer` 规则（运行 `node beiming/kernel/guard.mjs` 与 `node beiming/kernel/guard.mjs --release-oss`），单测由 `beiming/kernel/guard-boundaries.test.mjs` 守着；跨出片链路波及的 CI 分流由 `tests/ci/ci-plan.test.mjs` 守着。
- **何时重审**：旧目录整体退役、执行 [D19](#D19) 拆仓，或需要增删被放行的内核叶子目录清单时（集成者决定，2026-12-14）。

---

## 已废止的

- <a id="D03"></a>**D03（对外定位段）**：原规定 B 路线「只作内部制作层，不作为对外的产品、SDK 或渲染服务」｜被 **负责人决定（[D22](#D22)）** 取代；同条里「入口文档写清许可边界与上游署名」「若将来要商业化对外提供，先取得上游书面许可」两句未被取代，保留在 [D22](#D22)｜2026-12-13
- **D03（源码与分发限制段）**：原规定仓库不搬入 B 路线原生运行时源码、运行时经外部发行包下载（`runtime.mjs fetch --accept-license`）｜被 **[D21](#D21)** 取代｜2026-12-07
- **D18（B 路线仓库归属段）**：原规定 B 路线仓库归属调整为后续迁出的独立外部插件壳、不再作为主干内建长期主线｜被 **[D21](#D21)** 取代｜2026-12-07
- **D13（末句 B 路线现状段）**：原规定「B 路线（北冥原生 · BNE 及实验后端 `b:rt`）保持现状不变」｜先被 **D18** 取代（2026-12-03），后由 **[D21](#D21)** 最终定案｜2026-12-03 / 2026-12-07
- **D13（Rust / WESL / WGSL 全仓禁令口径）**：原规定不把上游 Rust / WESL / WGSL 源码搬入主仓｜范围被 **[D14](#D14)** 收窄至 D 路线 `engine/pathtrace/` 与 `routes/d-pathtrace/` 两个目录｜2026-11-23
- **D12（仅作 A、C 新作品实验备选的定位）**：原定位离屏宿主仅作为 A、C 新作品实验备选｜被 **[D18](#D18)** 第 3 节第 2 条取代（原文：「Node + Dawn / WebGPU 离屏宿主不再仅作为 A、C 新作品的实验备选，而是明确定位为核心光栅路线与页面作品通用离屏宿主，统一承接免浏览器离屏出片与核心帧源光栅路径宿主职责」）；D12「实验阶段不进 `npm run film` 出片链，过了质量门再登记」条款未被取代，保留在 [D12](#D12)｜2026-12-03
- **D08（R13 口径）**：原规定所有作品默认自动终渲，三道创作闸只在 `--delivery-mode review` 时开启，agent 的 `review note` 就能当重出前的结论｜被 **用户决定（现行 [D08](#D08)）** 取代，只对没有看片流程标记的老作品照旧｜2026-12-29
- **D08（R13 之前口径）**：原默认全部新作品均须走人工 `look` / `animatic` / `final` 三道创作闸｜先被 **D08 的 R13 口径** 取代，后者见上一条｜2026-11-26（提交 `a15e635d`）
- **D01 之前的旧选路口径**：原「开工只在 A 与 B 之间选」（两条路线）说法｜先被 **[D01](#D01)** 取代（2026-11-10），后随 **[D13](#D13)** 扩展为四条正式路线｜2026-11-10（D13 扩至四路线于 2026-11-18）
