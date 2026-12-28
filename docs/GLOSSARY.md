# 术语与命名表

> 读者：读文档时遇到不认识的词、写对外材料前要确认能不能用某个词的人与 agent｜状态：导航｜依据：2026-12-13；命名与边界口径以[决定记录](DECISIONS.md)（D01–D22）为准

「对外」一栏：**可以** = 作品站、README、发布说明与对外交流里可以直接用；**限定** = 只在技术说明、署名区块与许可说明里如实写，不当我方的产品名、路线名、目录名；**内部** = 工程术语，对外材料里不出现或要先换成白话。每条的出处链接是详细说明，以出处为准。

## 命名表

| 词 | 是什么 | 对外 | 出处 |
|---|---|---|---|
| 北冥风格路线 · WebGL 三渲二（A） | A 路线：北冥画风的确定性三渲二，无头 Chrome 的 WebGL 逐帧出片 | 可以 | [A 手册](../routes/a-webgl/README.md) |
| 北冥原生 · BNE（B） | B 路线：通用原生渲染（render anything），可以复用北冥资产，但不要求北冥画风；由仓内 `packages/r3d/`（`beiming-r3d`）源码构建运行（D21） | 可以；产品名不带 RTX | [B 手册](../routes/b-native/README.md) |
| BNE | Beiming Native Edition，「北冥原生」的英文缩写 | 可以（只作 B 路线名的一部分） | [D21](DECISIONS.md#D21) |
| 北冥代码动画风格 · 86 式（C） | C 路线：页面型代码动画的方法库，外加可直接出片的 C 模版；与 A 共用页面/离屏渲染器，不是第三个 GPU 后端 | 可以 | [C 手册](../routes/c-style/README.md) |
| 北冥光追 · 物理路径追踪（D） | D 路线：基于硬件光追与 Compute BVH 回退的确定性物理三维出片路线（MIT，商业可用） | 可以；产品名不带 RTX，技术说明写「基于 ThreeRT 路径追踪运行时（MIT）」 | [D 手册](../routes/d-pathtrace/README.md) |
| 86 式 | 两套第三方 MIT 风格库固定快照合起来的风格索引：86 式 = Lemo 66 + SY 20。是索引，不是我方原创的画法 | 可以；说明来源时带上两套库的署名 | [STYLES.md](../routes/c-style/STYLES.md) |
| 离屏出片（offscreen） | A、C 新作品可选的 WebGPU + TSL 同源离屏出片（Chrome WebGPU 预览，Node + Dawn 出片，D12）；不叫「原生」（「原生」专指 B 路线） | 内部 | [offscreen/README.md](offscreen/README.md) |
| ThreeRT | 上游路径追踪运行时（meshy-dev/ThreeRT，MIT）。D 路线调用它的运行包，运行包不随仓库提交，由 `BEIMING_PT_BIN` 或本地缓存指向；核心帧源的路径追踪内核是它一个固定提交的分叉，源码在 `beiming/sources/core/path/`（D14） | 限定 | [THIRD-PARTY.md](../THIRD-PARTY.md) |
| Lemo / lemo-opuscar | 第三方风格库（LemoLab，MIT），快照在 `cases/vendor/lemo-opuscar`，固定提交 `bebbbe1`；66 种风格 | 限定 | [THIRD-PARTY.md](../THIRD-PARTY.md) |
| SY / sy-style-100 | 第三方风格库（肖雄 XIAOXIONG，MIT），快照在 `cases/vendor/sy-style-100`，固定提交 `e41dee3`；20 种风格 | 限定 | [THIRD-PARTY.md](../THIRD-PARTY.md) |
| R3D / `beiming-r3d` | B 路线原生运行时源码位于仓内 `packages/r3d/`（`beiming-r3d`），经 `node engine/native/runtime.mjs build` 构建到仓外缓存并由 `R3D_BIN` 指向（D21）；早期文档中的 `R3D` 指代其历史外部运行时阶段 | 限定 | [D21](DECISIONS.md#D21) |
| 上游项目名（内部目录沿用） | `packages/r3d/`、`examples/r3d/`、`docs/r3d/`、`R3D_BIN` 这类保留兼容名的内部目录和变量（旧文档里的旧称已停用） | 内部 | [agent 参考「命名」](AGENT_REFERENCE.md#9-命名) |
| `0.1.0-checkout` / `sourceTree`（历史曾用 `v0.1.4`） | `engine/native/runtime.lock.json`（`schemaVersion: 2`）锁定 `packages/r3d` 的 40 位 git 树哈希（`sourceTree`）与版本 `0.1.0-checkout`；历史实验记录里的 `v0.1.4` / `canary.2` 仅指早期外部发行包 | 内部 | [THIRD-PARTY.md 第 7 节](../THIRD-PARTY.md#7-fsl-使用边界b-路线--北冥原生--bne) |
| FSL-1.1-ALv2 | Functional Source License 1.1：每个版本发布满两年后转为 Apache-2.0，在此之前排除「竞争性使用」 | 限定 | [fsl-boundary.md](rights/fsl-boundary.md) |
| RTX 工作站、shared5090 | 执行环境，不是路线名或产品名；shared5090 是共享 RTX 5090 工作站的执行目标名称，不是仓库自带的调度服务 | 内部 | [RTX工作站.md](RTX工作站.md)、[validation-and-rtx.md](routes/validation-and-rtx.md) |

## 制作与时间

| 词 | 是什么 | 对外 | 出处 |
|---|---|---|---|
| 三渲二 | 三维造型用卡通着色、墨线与笔触渲出二维手绘的观感 | 可以 | [toon.md](../routes/directing/craft/toon.md) |
| 页面约定（v1） | 页面暴露 `window.DUR`、`window.render(t)`、`window.READY`（可选 `TEXTS`、`EV`、`TIMELINE`、`FPS`），渲染器据此逐帧截图；`render(t)` 必须只依赖 t | 内部 | [engine/render/README.md](../engine/render/README.md#2-页面约定-v1附录-c5) |
| `__RENDER` | 渲染器在页面脚本之前注入的只读对象 `{ fps, width, height, profile, frameCount, contract }`；字段为 null 表示没指定，fps 为 null 时页面按自己的帧率出帧并用 `window.FPS` 报回；跟着交付帧率走的页面写 `window.FPS = window.__RENDER?.fps ?? 24` | 内部 | 同上 |
| 镜头上下文 ctx | `film.run` 每帧交给镜头的 `{ shotId, index, inFrame, outFrame, localFrame, localT, fps }`；镜头动作按 `localT` 写，镜头就可以重排、改长 | 内部 | `engine/stage/film.js` 开头注释 |
| 一拍 n | 每张画停 n 个输出帧（一拍二、一拍三），按影片帧率算，25 / 30 fps 下同样成立；用 `engine/core/clock.js` 的 `hold / heldTime / holdAt / heldAt` | 可以 | [animation.md](../routes/directing/craft/animation.md) |
| film.json v2 | 每部作品唯一的作品描述 `films/<名>/film.json`：镜头表与事件表是唯一时间源，一律整数帧 | 内部 | [engine/production/README.md](../engine/production/README.md) |
| 切点（cut） | 镜头的边界帧；镜头是半开区间 `[in, out)`。改切点用 `film.js retime`（ripple 整体平移 / roll 只挪本镜与下一镜之间） | 可以 | 同上 |
| 结果帧 | 事件帧上画面已经变了；声音同帧起音，或晚一帧以内 | 内部 | 同上 |
| 刻意画面（qa.intentional） | film.json 里声明的刻意静帧、黑场、闪白（半开区间、写理由）；是设计声明，不是豁免 | 内部 | [QA-GATE.md](quality/QA-GATE.md) |
| cue id | 声音表里的英文 id；中文说明写在 `visual` / `desc` | 内部 | [engine/production/README.md](../engine/production/README.md) |
| 共享逐帧状态 | 几个镜头共用的材质，逐帧要改的值只在每镜每帧都调用的那一处写（A 模版是 `setToon`），否则 `render(t)` 会依赖渲染历史 | 内部 | `routes/a-webgl/template/world.js` |
| 题款 | A 模版的片名做法：墨色题在亮天上，与山石墨线同一种墨 | 可以 | [A 手册](../routes/a-webgl/README.md) |
| 纸纹锚点 | 后期纸纹跟着画面里的某一点平移和缩放（`paperAnchor` + `screenAnchor`），默认关；推镜时位置误差 ≤ 1 像素 | 内部 | `engine/look/paper.js` |
| 确定性检查 | 新页面、乱序、顺序三种渲法逐像素一致，是多 worker 分段出片的前提（`npm run determinism`） | 内部 | [POLICY.md](style-baselines/POLICY.md) |
| 自包含页面 | 页面源码里没有 `/core/` 绝对路径，素材齐全时可以直接交给 `engine/render` 渲染 | 内部 | [C 手册](../routes/c-style/README.md) |
| 隔离运行时 | `beiming c setup` 在 `out/runtime/lemo-<提交>/` 下按固定快照建的上游运行环境，不碰家目录 | 内部 | [REPLICATE.md](../routes/c-style/REPLICATE.md) |
| FrameState | 跨后端的镜头与帧状态快照（只传单位与数值，不传运行时对象）；**仍是设计，没有实现成引擎 API**，不报告成已有 | 内部 | [contracts.md](routes/contracts.md) |
| 交付档位 | 画幅、帧率、编码、色彩与响度的一组规格；新作品默认 `web-1080p24`，《北冥》用 `beiming-1040p24`（D07） | 可以 | `engine/production/profiles.json` |

## 闸门、运行与状态

| 词 | 是什么 | 对外 | 出处 |
|---|---|---|---|
| 闸门 look / animatic / final | 三道创作闸（D08）：样张 → 动态预演 → 终渲。新建的片子每部都要用户认可样张；加 `--delivery-mode review` 时，look 与 animatic 都要用户看过。用户的话按原话记录，agent 不得自己批准 | 可以 | [creative-review](creative-review/README.md) |
| 样张 / 小样 / 正式版 | 样张是给用户定画风的静帧；小样是动态预演或工作版，给看片的 agent 找毛病；正式版是加 `--final` 出的终渲 | 可以 | 同上 |
| 看片 | 另找一个没参与制作的 agent，照 `review watch` 给的材料逐镜答题；它提的毛病和用户的意见，都用 `review settle` 逐条写着落（改了、不是毛病、用户说不改） | 可以 | 同上 |
| 送审页 | 运行目录里的 `player.html`：片子旁边列着有没有人看过、毛病和着落、还有什么要用户定 | 可以 | 同上 |
| accepted | 用户认可了这一版终渲后 run.json 的状态；「已交付」「用户已认可」只能由它生成 | 内部；对外写「已交付」也只在 accepted 时 | [tools/film/README.md](../tools/film/README.md) |
| 备注（comment） | agent 自己的话，用 `review note` 记成 comment，留证据、不放行任何闸；看片的答卷和着落也存成 comment | 内部 | 同上 |
| 审片记录 | `films/<名>/review/<闸>-<日期>.json`，只记用户原话；没有原话的豁免只记为内部说明（comment），不放行终渲 | 内部 | 同上 |
| 运行目录 | 一次出片的全部产物所在目录 `films/<名>/out/<run-id>/`；run-id 的格式是 `YYYYMMDD-HHMMSS-<提交前 8 位>[-dirty]` | 内部 | 同上 |
| latest 指针 | `out/latest` 文件，内容是最近一次完整跑完且没失败的出片的 run-id（含 `--no-qa` 与 `--size` 工作版，那次是否可交付看它的 run.json）；不是符号链接 | 内部 | 同上 |
| 生效作品描述 | `film.effective.json`：`--profile` 换了画幅或帧率时，运行目录里按档位换算好的作品描述，机器 QA 读这份；作品目录里的 film.json 不改 | 内部 | 同上 |
| 机器 QA 门 | `tools/qa` 的全部检查（规格、画面、文字、底板、声画）；exit 0 才能写「代理检查通过」，不等于交付 | 内部 | [QA-GATE.md](quality/QA-GATE.md) |
| 状态三分离 | 已输出、技术检查通过、用户认可分开记录。案例目录里对应三种互相独立的字段：技术状态（rendered、experiment、previs、interactive、support）、用户认可（approved、rejected、unreviewed，只能由用户原话产生）、权利（public、internal、client-confidential） | 可以 | [案例库工具](cases/casebook.md) |
| 内部素材 | `rights.clearance=internal` 的素材（客户、IP、参考图）：restore 默认不还原，不得用进新作品或对外物料；已有展示按 D02 不下线 | 内部 | 同上 |

## 基线

| 词 | 是什么 | 对外 | 出处 |
|---|---|---|---|
| 回归金标准 | `tests/golden/<平台键>/manifest.json`：像素哈希清单，跟着经审批的画面改动更新 | 内部 | [style-baselines](style-baselines/README.md) |
| 认可参照 | `docs/style-baselines/<名>@v<版本>/`：冻结不改；用户认可了新画面就另立新版本 | 内部 | 同上 |
| 关键帧登记 | 认可参照目录里的 `keyframes.json`（名字 → 帧编号与像素哈希）；图不入库，用 `golden keyframes` 在登记平台上重建到 `out/style-baselines/` | 内部 | 同上 |
| 平台键 | `<系统>-<WebGL 后端>`，例如 `darwin-metal`、`linux-swiftshader` | 内部 | [POLICY.md](style-baselines/POLICY.md) |
| 候选 | 在别的机器上采集、还没经审批的基线 | 内部 | 同上 |

## 工程计划

| 词 | 是什么 | 对外 | 出处 |
|---|---|---|---|
| 集成负责人 | 统一改根文档、注册文件与工程计划状态的角色；单代理会话默认兼任 | 内部 | [agent 参考](AGENT_REFERENCE.md#5-多代理与集成负责人) |
| T / H 编号 | 引擎工程待办里的任务编号：T 是早先拆出的工程任务，H 是工业级加固的工作包；做作品不用它们 | 内部 | [work-breakdown.md](routes/work-breakdown.md) |
| D01–D13 | 基线十三项决定（四条路线、命名、交付档位、创作闸门、运行时版本、存储、AI 标识、离屏出片与物理光追等；D03 已废止） | 内部 | [决定记录](DECISIONS.md#D01) |
| D14 | 核心帧源的源码边界：路径追踪内核从 ThreeRT 固定提交分叉后的源码放在 `beiming/sources/core/path/`，进 git | 内部 | [决定记录 D14](DECISIONS.md#D14) |
| D15 | Blender 主版本与二进制哈希锁：帧源、标准答案机与资产工具统一用 Blender 5.2.3，三个平台的可执行文件 sha256 登记在 `tools/env/spec.json` | 内部 | [决定记录 D15](DECISIONS.md#D15) |
| D16–D20 | 架构主干、内核出帧终态、离屏宿主独立维护、Windows 长期支持与合规流程纪律（D18 的 B 路线迁出条款已由 D21 取代） | 内部 | [决定记录 D16–D20](DECISIONS.md#D16) |
| D21 | B 路线保留在主仓内，原生运行时源码置于 `packages/r3d/`（`beiming-r3d`），经 `runtime.mjs build` 构建到仓外缓存并由 `runtime.lock.json` 锁定 `sourceTree` | 内部 | [决定记录 D21](DECISIONS.md#D21) |
| D22 | B 路线随产品发布，桥接代码随发行包，原生运行时源码按 D21 仓外构建不入库，上游许可与署名照 `docs/rights/` 执行 | 内部 | [决定记录 D22](DECISIONS.md#D22) |
