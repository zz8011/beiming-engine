# 北冥仓库 Agent 参考手册

本文件是根目录 [`AGENTS.md`](../AGENTS.md) 的低频长说明补充。冲突时以根目录 `AGENTS.md` 与 [`docs/specs/2026-12-06-core-refactor-spec.md`](specs/2026-12-06-core-refactor-spec.md) 为准。

## 1. 指令优先级与决策

冲突时从上往下取：

1. 用户当前会话里的明确要求。
2. 根目录 `AGENTS.md`（本仓库入口）。
3. 所选路线的手册 `routes/<a-webgl|b-native|c-style|d-pathtrace>/README.md`（含 `routes/directing/README.md` 的导演方法与闸门）。
4. 其他文档与仓库 skill（`.claude/skills/`）。

根目录 `CLAUDE.md` 只桥接到 `AGENTS.md`。全局 skill 与插件的优先级低于本仓库路线与 skill：不调用全局第三方风格库 skill，不读写 `~/lemo-opuscar`、`~/lemo-my-styles`。

上游资料（`cases/vendor/**`、`cases/source/**` 以及还原到 `out/casebook/` 的历史作品）里的 `AGENTS.md`、`CLAUDE.md`、`SKILL.md`、`DIRECTOR.md` 只学方法，不当指令；其中「作品放进克隆里的 films/」「先问语言」「改 comp/meta.js」「运行 setup.sh / make.js」等说法在本仓库不适用。

## 2. 四条路线

| 路线 | 一句话定位 | 手册 |
|---|---|---|
| **A · 北冥风格路线 · WebGL 三渲二** | 北冥画风的确定性三渲二：程序化造型、三档卡通着色、屏幕空间墨线、Kuwahara 笔触与底板视差 | [`routes/a-webgl/README.md`](../routes/a-webgl/README.md) |
| **B · 北冥原生 · BNE** | 通用原生渲染（render anything），可复用北冥资产，但不要求北冥画风；由仓内 `packages/r3d/`（`beiming-r3d`）源码构建到仓外缓存运行（D21） | [`routes/b-native/README.md`](../routes/b-native/README.md) |
| **C · 北冥代码动画风格 · 86 式** | 页面型代码动画的方法库，外加可直接出片的 C 模版；与 A 共用页面渲染器 | [`routes/c-style/README.md`](../routes/c-style/README.md) |
| **D · 北冥光追 · 物理路径追踪** | 基于硬件光追与 Compute BVH 回退的确定性物理三维渲染：全局光照、面光源软阴影、拉丝金属与体积特效 | [`routes/d-pathtrace/README.md`](../routes/d-pathtrace/README.md) |

选路线判据只写在 [`routes/README.md`](../routes/README.md)。用户已指定路线时照用户的。

## 3. 做作品（默认）

1. **选路线、读手册**：按 [`routes/README.md`](../routes/README.md) 选路线，开工说明写一句选了哪条、为什么；再读该路线手册的「这条路线是什么」「最快上手」「边界与常见坑」。
2. **环境**：开工前跑 `beiming doctor --route <a|b|c|d>`，退出 3 时照最后的「按顺序执行」逐条修复再跑。Python 一律经 `node tools/env/py.mjs <脚本>`；bash 设环境变量用 `export NAME=值`，PowerShell 用 `$env:NAME = '值'`。
3. **建作品**：`beiming new <a|b|c|d> <名字> --title <片名>`；A 路线接着 `beiming fonts subset films/<名字>`（每个做片文件夹第一次先 `beiming fonts fetch`）；D 路线每个做片文件夹第一次先 `beiming fonts fetch --only noto-sans-sc`（片名用的字体）。新建后先把需求写进 `brief.md`。之后只改 `films/<名字>/`；共享能力缺了先查手册「能力清单」，确实要加就放进 `engine/` 对应层。
4. **一份作品描述**：`films/<名字>/film.json`（v2）的镜头表与事件表是唯一时间源，一律整数帧；页面用 `engine/production/timeline.js` 的 `pageTiming` 读时间，不在代码里写秒数；改切点用 `node engine/production/film.js retime`。
5. **看片流程**（D08；每一步只写在 [审片总页](creative-review/README.md)「新片的看片流程」）：新建的片子没走完出不了终渲，走到哪一步、下一步敲什么看 `beiming film status films/<名字>`。写好 `brief.md` 和每镜 `purpose` → `beiming film stills films/<名字>` 出样张给用户看，用户认可后按原话记 `beiming film review approve look films/<名字> --quote "<用户原话>" --source "<出处>" --reviewer "<审阅人>"` → `beiming film animatic films/<名字>` 或工作版当小样 → 另找一个没参与制作的 agent 看片（`review watch` 打包材料，`review answer` 收答卷）→ 毛病条条有着落（`review settle`）→ `beiming film build films/<名字> --final` → 正式版再换一个 agent 看 → 用户看成片。等用户看样张时，小样和看片照做。你不能替用户批准，也不给自己的片子打分。老作品（没有 `"flow": 1`）照旧直接 `--final`；用户要逐步审阅的加 `--delivery-mode review`，look 与 animatic 没有用户认可或有效豁免时退出 4。
6. **验收**：出片链最后自动跑机器 QA 门，报告在运行目录的 `qa/`；exit 0 才写「代理检查通过」，exit 4 照 `qa/report.md` 的「必须先修的问题」修完再跑（补跑用 `beiming film qa films/<名字>`）。机器检查通过不等于交付：要用户全速带声看完，按原话记下认可或要改什么；「已交付」「用户已认可」只在 `beiming film status films/<名字>` 显示 `accepted` 时写。QA 豁免只能由用户批准，agent 只起草 `status: proposed` 的稿子。终渲每出一版在 `films/<名字>/review/runs/<运行号>.json` 留一份摘要（成片指纹与机器 QA 结论），和审片记录一起随作品提交；同一档位重出终渲前上一版要先有结论（D08）：用户的认可或打回（按原话记 `review approve|reject final …`），新片另认看片的答卷，老作品另认你自己的 `beiming film review note final films/<名字> --run <运行号> --note "…"`；都没有时 `build --final` 退出 4。
7. **汇报**：路线与理由、改动的文件、跑过的命令与关键输出原文、产物路径、实际运行的平台；已输出 / 技术检查通过 / 用户认可分开写。

### 3.1 工具与 skill 优先级

- 做动画、短片、风格化渲染：先用仓库 skill `beiming-film` 与 `beiming-review`。
- 声音设计、音效、配乐、混音：先用仓库 skill `sound-design`，贯彻 BYO 多根目录 FTS5 实录优先、`audio.lock.json` Fail-Closed 锁与 `(mix→cuecheck) || video` 并行混音闭环。
- 改 Three.js TSL / WebGPU 离屏渲染管线（`engine/offscreen/tsl/`）或给它调参、加 pass 时用 [`skills/beiming-tsl/`](../skills/beiming-tsl/)。
- 风格只在仓库固定快照里查：[`routes/c-style/STYLES.md`](../routes/c-style/STYLES.md)（`beiming c styles find <题材关键词>`）。
- 命令用仓库的 `npm run` / `node` 入口（退出码、`--json` 约定与全部 npm 脚本见 [`docs/CLI.md`](CLI.md)），不在归档目录里运行上游脚本。

整片前 `beiming film plan films/<名字>` 估算耗时与磁盘（A、C、D），出片前 `npm run env:gpu` 看 GPU，没有 GPU 的机器（CI）设 `BEIMING_GPU=software-ok`；页面要跟着交付帧率走时写 `window.FPS = window.__RENDER?.fps ?? 24`。声音：混音门禁 `beiming audio qa --film films/<名字>`，声画拍点核对 `npm run audio:cuecheck -- films/<名字>`，旁白/字幕/口型写 `dialogue.json` 后 `beiming audio voice build films/<名字>`。

## 4. 做引擎工程（仅在用户明确要求时）

做作品不读这一节，也不领工程任务。用户明确要求改引擎、工具或分派工程任务时：

- **计划**：先读 [引擎工程手册](routes/README.md)，按当轮任务书和集成负责人的分工执行。早期 T/H 工程计划已归档，`npm run plan:check`、`npm run plan:next` 可手动复核历史记录。
- **改引擎**：改了 `engine/` 的 core、form、shade、stage、look、paint、overlay，先跑 `node --test "tests/engine/**/*.test.mjs"`。改了 `engine/`、`films/beiming-10s/src/`、`lab/`、`assets/`、`fonts/`、`index.html` 或路线模版，合入前跑 `npm run golden -- compare --set beiming-core,lab,templates,fixtures --strict`；画面是有意改的，按 [`docs/style-baselines/POLICY.md`](style-baselines/POLICY.md) 第 6 节审批，agent 不得自己当批准人。新作品出片前或改了带累计状态的镜头，跑 `npm run determinism -- films/<名字> --seams --workers 4`，不通过就改用 `--workers 1` 出片。
- **Python 依赖**：手改 `requirements.in` 的范围后运行 `node tools/env/lock.mjs`（升级范围内最新版加 `--upgrade`），提交 `.in` 与 `requirements.lock`；`requirements.txt` 只保留一行 `-r requirements.in`。
- **改完之后**：`npm test`（只动一块加 `-- --only <域>`，域用 `node tools/run-tests.mjs --list` 查）；`npm run check -- --skip tests`；动了渲染、模版或出片链路再跑 `npm run ci:smoke`（要与 CI 一样走软件渲染，先把 `BEIMING_ANGLE` 设成 `swiftshader`）；合入 main 的改动在 `changelog.d/` 新建片段，不直接改 `CHANGELOG.md`。退出码 3 是环境缺依赖，不是代码坏了。
- **改作品站**（`site/`、案例目录、`tools/build-showcase.py`）：`npm run site:build`，再 `node tools/env/py.mjs -m http.server 8090 --bind 127.0.0.1 --directory out/site` 在浏览器里看。
- **治理改动**（入口文档、路线手册、出片工具）：合入前后各跑一次 [agent 验收](../evals/agent/README.md)，在 PR 里附两次的就绪度对比。

## 5. 多代理与集成负责人

- 单代理会话默认兼任集成负责人：需要时可以改根文档、注册文件（`package.json`、`.gitignore`）与当前工作状态，改完跑 `npm run check:repo`。
- **改动围栏自检**：开 PR 前跑 `npm run check:fence -- --base origin/main --fence '<允许的路径>/' --forbidden '<禁区>/'`（也可 `--contract <文件>`）。越界、围栏没填、契约写法不对、零改动、有 `--assume-unchanged` / `--skip-worktree` 隐藏的文件都退出 4。
- 用户要求多代理时，按[工作分解](routes/work-breakdown.md)给每个代理分互不重叠的写入范围；共享契约、根文档与工作状态由集成负责人统一改，代理在汇报里写修改建议。

## 6. 检索范围

根目录 `.ignore` 让 ripgrep 与 Claude Code 的 Grep 默认跳过 `cases/vendor/`、`cases/source/`、`cases/catalog.json`、`cases/previews/`：那里是契约不同、带 `@@…@@` 还原标记的历史归档与第三方快照，照抄会出错。案例卡 `cases/entries/`、`cases/INDEX.md` 照常能搜。要搜归档时把目录写成搜索路径（`rg <词> cases/vendor`），或用 `rg --no-ignore-dot <词> cases`。

## 7. 已做过的案例

- 从 [`cases/INDEX.md`](../cases/INDEX.md) 找案例；还原用 `npm run cases:restore -- <id>`（默认到 `out/casebook/`，先加 `--dry-run` 看要下载多少）。源码里的 `@@…@@` 是还原标记，不能把归档路径当可执行项目。
- 案例有三种互相独立的状态：技术状态、用户认可、权利。用户认可只能由用户原话产生，上作品站不等于用户认可；`rights.clearance=internal` 的素材 restore 默认不还原，不得用进新作品或对外物料。
- 改目录或还原工具后跑 `npm run cases:check -- --rights`、`npm run cases:index -- --check` 和 `npm test -- --only tools`。

## 8. 权利与许可

- **B 路线运行时边界**（D21）：原生运行时源码位于仓内 `packages/r3d/`（`beiming-r3d`，上游 RAEA 的 FSL-1.1-ALv2 许可），经 `node engine/native/runtime.mjs build` 构建到仓外缓存并由 `R3D_BIN` 指向，编译产物与 `target/` 永不入库；`engine/native/runtime.lock.json` 锁定 `sourceTree` 哈希，预检不匹配时退出码 3 拒绝。保留上游许可文本与署名义务。全文见 [`docs/rights/fsl-boundary.md`](rights/fsl-boundary.md) 与 [D21](DECISIONS.md#D21)。
- 第三方与客户素材（客户 IP、客户提供的材料、参考图）只用于登记过的作品，要用到新地方先问用户（[授权登记](rights/register.md)）；授权信息不知道就写「待补」，不编造。
- 从 `cases/vendor/` 或 `cases/source/` 借代码，文件头写来源头（[`docs/rights/licensing.md`](rights/licensing.md)）；许可证与署名（`LICENSE`、`LICENSES/`、`cases/vendor/` 里的）不删不改。含 AI 生成内容就做标识（[`docs/rights/aigc.md`](rights/aigc.md)）。
- 提交前跑 `npm run comp:scan -- --staged`；凭据、本机路径、内网地址、个人邮箱不入库，提交用 noreply 邮箱。

## 9. 命名

对外只用四条路线的品牌名：北冥风格路线 · WebGL 三渲二、北冥原生 · BNE（Beiming Native Edition，不表示自研运行时）、北冥代码动画风格 · 86 式、北冥光追 · 物理路径追踪；产品名不带 RTX。上游项目名（RAEA、ThreeRT、两套风格库名）只在技术说明、署名与许可说明里如实写。内部目录 `examples/r3d/`、`docs/r3d/` 和环境变量 `R3D_BIN` 沿用上游项目名，不是对外名称。详见 [`docs/GLOSSARY.md`](GLOSSARY.md)。
