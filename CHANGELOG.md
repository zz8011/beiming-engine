# 更新日志

本文件记录北冥引擎每个版本的变更。格式遵循 [Keep a Changelog 1.1.0](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循 [语义化版本 2.0.0](https://semver.org/lang/zh-CN/)。分类标题沿用规范的英文关键字（Added、Changed、Deprecated、Removed、Fixed、Security），方便工具解析；条目用中文。

- 每个合入 main 的改动写一条：写清改了什么，以及对作品或 agent 有什么影响。只写已经合入的改动，不写计划。**不直接改本文件**，而是在 [changelog.d/](changelog.d/README.md) 新建一个 `<名字>.<分类>.md` 片段，避免并行 PR 都改同一处而冲突；发版时 `node tests/ci/changelog.mjs collect` 把片段并进下面的 [Unreleased]。
- 会改变《北冥》画面或混音的改动，条目里写明改了哪些镜头、是否只在 4K 生效；接口不兼容的改动在条目开头标「不兼容」。
- 发布由维护者手动触发 `.github/workflows/release.yml`：它跑整套 CI，用 `node tests/ci/changelog.mjs collect` 并入片段、`cut <版本>` 把 [Unreleased] 挪到新版本标题下，再用本文件的对应段落作 Release 说明。步骤见 [docs/RELEASING.md](docs/RELEASING.md)。
- 校验：`node tests/ci/changelog.mjs check`（一并校验 changelog.d/ 的片段），它也是 `node tools/check-all.mjs`（`npm run check`）的一步。

## [Unreleased]

## [2.6.0] - 2027-01-01

### Added

- `film.json` 新增增量缓存的依赖声明：镜头的 `dependencies`（`clock`、`priorState`、`sharedAssets`、`randomStream`、`audio`、`globalParams`、`overlayIsolated`，写错类型或 `priorState` 引用不存在的镜头判错 `shot-dependencies-invalid`）、镜头的 `overlay` / `subtitles` / `prices`（叠加层内容）、镜头与片级的 `seed`、片级的 `globalParams`；`engine/production/film.schema.json` 同步登记这些字段。都不写也能出片，只是改稿时按保守口径重渲。 (#424)
- 新增 `engine/production/incremental.js`（镜头依赖解析、分层签名 `shotLayerSignatures`、整片摘要 `filmIncrementalDigest`、失效计划 `planIncrementalInvalidation`）与 `engine/core/hash.js`（页面可用的纯 JS SHA-256，与 `node:crypto` 逐位相同）。`engine/production/timeline.js` 和它静态 import 到的模块都不含 Node 内置模块，页面照常加载；顺序镜头链只带前序的定长摘要，镜头再多签名也不会翻倍膨胀。 (#424)
- 镜头时钟：镜头可写 `clockOriginFrame`（非负整数帧）声明固定的时钟原点，页面经 `pageTiming(json).at(t).clockT` 取镜头时钟秒交给场景的 `update`。配合 `dependencies.clock: "local"` 与源码审计（`proveShotLocalClock`），`update` 读了时钟形参的镜头只有声明了原点、且证明成立才算局部时钟：页面入口把 `clockT` 交给 `update`，时钟实参以外的实参不含页面时间名，页面时间名（`timing.at(…)` 的入参，必须是一个纯标识符）在页面入口里只能交给 `timing.at` 或当函数形参；前面的镜头改长度、增删镜头，本镜的画面与缓存键都不再跟着变（`retime` 的 ripple 不动原点，roll 让贴切点的原点跟切点走）。 (#430)
- `films/wonderx` 十个镜头迁到镜头时钟：`main.js` 把 `clockT` 交给场景、后处理与 HUD，`film.json` 声明 `clock: "local"`、`randomStream: "local"`（各镜是固定种子的 `createRng`）与等于入点的 `clockOriginFrame`。当前时间轴下画面逐位不变；首镜 ripple 后下游九镜的增量摘要不变。 (#430)
- E1 基准改按真实源码审计口径（`collectShotSources` 读真实源码，交给 `resolveShotDependencies` 判时钟域），`REPORT.md` 并列 PR #424 的注入声明口径、迁移前与迁移后的实测。 (#430)
- 新增 `engine/production/asymmetric-assembler.mjs`：E2 音画非对称媒体装配编译器（Closed-GOP 无重编拼接与逐包 SHA-256 校验、Float32 PCM 精确帧界对齐与 2–5 ms 升余弦交叉淡化、切点突变检测、单遍 AAC/Opus 封装与 EBU R128 后验门禁），附真实 FFmpeg 正负测 `tests/production/asymmetric-assembler.test.mjs`，对既有作品与主流程无侵入。 (#427)
- Replaced legacy Python `tools/build-showcase.py` with zero-dependency Node ESM static site builder (`tools/build-pages.mjs`) and SSOT documentation aggregator (`tools/lib/pages-docs.mjs`), wired to `pages-showcase-assets` Release metadata (`site/data/showcase-manifest.json`) with fail-closed L2 compliance and broken-link gates (`tests/site/build-pages.test.mjs`). (#416)
- Upgraded GitHub Pages Studio UI (`site/index.html`, `site/css/app.css`, `site/js/app.js`) to an Editorial Darkroom bilingual interface with inline video preview, copyable CLI commands, SSOT docs filtering/search/drawer, pre-bound language toggle with visible error state, and `:focus-visible` accessibility rings. (#418)
- Upgraded `tools/site-qa.mjs` with `1440x900` / `390x844` dual-viewport overflow checks, SSOT drawer & bilingual toggle assertions, and 6 verification screenshots; tightened `tools/build-pages.mjs` to enforce boolean `item.aigc`. (#418)
- Added GitHub Pages deployment workflow (`.github/workflows/pages.yml`) with minimal permissions, 40-char SHA-pinned Actions, non-cancelling concurrency, and deterministic contract tests in `tests/ci/workflows.test.mjs`. (#419)
- Closed PR #418 P2-1..5 in `site/`: safe DOM link resolution (`https:`/`http:` and repo-relative GitHub blob links, blocking `javascript:`/`data:`/`..` escapes), `h4-h6` & GFM pipe tables in the docs drawer, drawer `scrollTop = 0` reset on doc switch, MIT vs Route B (`packages/r3d`) license boundary disclosure, showcase `item.note` rendering & D12 wording calibration, and automated bilingual `data-site-error` banner coverage. (#419)
- `beiming film prune <作品目录> [--apply] [--runs <run-id,…>]`（`tools/film/commands/prune.mjs`）：清一个作品 `out/` 里的历史运行与多余的步骤缓存。默认只预演，不删任何文件、不写任何文件；加 `--apply` 才删，删的时候拿着作品锁。默认保留：`out/latest` 指向的运行（点名也删不了）、目录里有 `master.mp4` 的运行（`run.json` 记成什么、缺不缺都一样）、最近 2 个完整运行；`latest-<kind>` 指向的运行与缺 `run.json` 的运行目录默认也留，要删用 `--runs` 逐个点名。缓存每个步骤按修改时间留最近 2 份，`frames` 逐帧缓存留 3 份，`.partial` 不碰。只认 run-id 运行目录与 `out/cache/`，其它目录、散落文件、符号链接一概不碰，条目里有链接或读不了的东西时整个条目留着并说明。预计释放量按物理占用算：硬链接共用的数据只算一次，还有别的链接留着的算 0；读不到有效的 inode / 硬链接数时退回按文件大小相加，并标注「估算未做硬链接去重」。`beiming film build` 结束时作品的 `out/` 物理占用超过 10 GiB 会多打一行带 `prune` 命令的提示（`--json` 时不打），不自动删任何东西。 (#426)
- 扩展 `core/kernel/director-spec.schema.json` 的 `$defs.optics` 可选字段，新增 `camera_move_id`（32 项枚举）、`anti_glitch_profile`（6 项枚举）、`is_still_macro`（boolean）与 `cut_style`（8 项枚举）并保持 `focal_length_mm` 超集兼容 9 档电影定焦；补充跨仓黄金夹具 `core/kernel/fixtures/positive_wave1_dop_optics.json` 与正负向契约单测，对既有 DirectorSpec v2 夹具与作品画面无影响。 (#429)
- 新增 `core/kernel/optics-directives.mjs`，承接 DirectorSpec v2 的 `shots[].optics.is_still_macro` 与 `shots[].optics.cut_style` 两项 DOP 指令，并把结果写进 FilmIR 镜头扩展的 `directives`（OTIO 侧车的视频 clip 与 `audio_cues` 轨同步带出）。两个可选字段缺省、或 `is_still_macro: false` 且 `cut_style` 不是 `silent_boom` / `j_cut` 时不写 `directives`，既有 DirectorSpec 作品的画面与混音零变化。 (#432)
- `optics.is_still_macro: true` 的镜头产出微距防微抖调色档 `directives.grade = ['hqdn3d=1.2:1.0:3.0:2.5']`：调色管线里原有的 `unsharp` 家族锐化（含 `unsharp_opencl` / `unsharp_vaapi`）一律摘掉，链尾挂时域加空域降噪，二次调用幂等不重复追加；锐化项是多段链或带 pad 标签时摘不干净，直接拒收（`DIRECTORSPEC_SHARPEN_NOT_REMOVABLE`），不静默放行也不连带删丢邻项。 (#432)
- `optics.cut_style: 'silent_boom'` 的镜头产出 `directives.audio.bgm_duck = { ta, tb, gain: 0.1, ramp_sec: 0.12 }`（镜头时间窗上 BGM 挖 -20 dB 槽）；配套纯 DSP：`silentBoomEnvelope` / `silentBoomGainAt` / `applySilentBoom` 做采样级线性斜坡，短于 240 ms 的窗口斜坡对称夹到半窗。 (#432)
- `optics.cut_style: 'j_cut'` 的镜头，切点之后最早的对白或旁白起点（`tts_anchors` / `symbolic_tts_anchors`，与 FilmIR 事件同一套帧量化）满足 `|t0 - jt| <= 0.65s` 且 `t0 >= 0.45s` 时产出 `directives.audio.j_cut = { cut_at, dialogue_at, audio_in }`，音频入点提前 0.35 s（`leadSec` 可改）并夹到不低于 0.05 s；画面切点与 OTIO 音频片段区间不动，不满足条件的对白保持原位。 (#432)
- 负数、NaN、非有限、逆序或零长的时间窗、非法采样率、非普通对象或带 getter 的选项与包络一律 fail-closed 拒收（`DIRECTORSPEC_INVALID_CUT_TIME` / `DIRECTORSPEC_INVALID_CUT_WINDOW` / `DIRECTORSPEC_INVALID_SAMPLE_RATE` / `DIRECTORSPEC_INVALID_OPTIONS`）。 (#432)

### Changed

- CI `env-smoke` 提速：`tools/smoke-packed-packages.mjs` 新增无损分片参数 `--part c-final|c-previs|cli-abd-mcp`（不传参数仍默认跑全量，非法值立即 fail-closed 退出码 2），`.github/workflows/ci.yml` 的 `env-smoke-matrix` 在 Linux / Windows 各并行扇出 3 路（Windows 增加托管机 Defender 实时扫描排除），`env-smoke` 汇总门保持检查名不变并经 `gate-legs.mjs` 逐路核验全部 6 路结果。 (#420)
- CI P1 提速：并行拆分 `rust (core-render)` 为 `default` / `script-runtime` 两档并引入锁定 SHA-256 的 `cargo-nextest`（零重试）；基于基线实测对 `unit-shard`（8 片）与 `windows-paths`（15 路，含 `tests-offscreen-a/b` LPT 二分及 `env` 归并 `tests-bench`）无损重平衡；`render` hybrid 模式满载 5 槽 `ci-isolated-cpu` 池吃下 `tests-rest-a` 与 `tests-render-env`；补齐 `env-smoke-matrix` Windows Defender 排除静态与负向变异断言（BE-PR420-P2-3）。 (#421)
- 不兼容：镜头签名 `shotSignature(film, id, context)`（`engine/production/timeline.js`）改为依赖感知、默认保守失效。没写 `dependencies.clock: "local"` 的镜头，签名把镜头在片中的位置、全局事件帧、前序镜头的摘要都算进去：改前面镜头的长度（ripple）之后，后面的镜头一律重渲，不再静默复用位置已经变了的缓存（修前读全局时间 t 的片子会命中脏缓存）。升级后已有的画面缓存首次全部失效重算；对成片画面无影响。 (#424)
- 出片缓存键（`engine/render/build.mjs` 的 `pageTrees`）并入整片增量摘要，并与 `film.json` 的文件哈希用同一份归一化：只改镜头说明（`purpose`）、文档位置（`docs`）、流程标记（`flow`）不会让缓存失效。 (#424)
- 优化 `engine/render/lib/page-qa.mjs` 页面 QA 文字背景采样为惰性镜像：未接触文字的离屏画布不再提前分配与 1:1 双倍重放，遇写字、含字源合成或 `clip()` 时 fail-closed 物化快照并同步状态栈与路径，逐帧像素与文字对比度采样 100% 一致，C 路线 1080p 软渲耗时显著下降。 (#434)
- B 路线 `packages/r3d` 新增统一编译目录解析 `engine/native/r3d-target.mjs`、统一测试入口 `tools/r3d-test.mjs` 与必红防污染门禁 `tools/verify/r3d-target-guard.mjs`：默认在 Linux 自动探测可写的 `/mnt/data2` 单一共享 target 目录（否则跨平台回退 `<缓存>/beiming/r3d-target`），构建与 `cargo test` 共用同一目录，并在 Linux 本地默认关闭 release debuginfo / 仅 strip debuginfo（不触碰 macOS JIT entitlement）。 (#423)

### Fixed

- 清理 `tools/compliance/allowlist.json` 中已于 `2026-12-31` 过期且随 `site/index.html` 重构失效的 `comp.aigc` 豁免条目（第 11 条），解除 `comp:scan` 与 `check:pre-push` 阻断；对作品画面与混音无影响。 (#434)
- `auditShotSourceClock`：`update` 读时钟形参的判定漏掉 `1 < t`、`; t && …`、换行、typeof / await / in / of 与三元分支这些写法，现在只有属性访问、对象键与赋值目标不算读取。 (#430)
- `auditShotSourceClock`：带括号的非 async 箭头 `update: (t) => …` 的签名一直匹配不上，只靠「无法解析」兜底，现在能识别并如实报原因。 (#430)
- 叠加层隔离的镜头，文本事件上挂的音频 / 节拍 cue 改动原先被当成只重做叠加层，现在整镜重渲。 (#430)
- E1 基准的综合判定原先漏掉局部文字延迟与事件均值两道门禁，现在必过门禁全到才标 PASS。 (#430)
- 修复 `tests/production/incremental-cache.test.mjs` 在 Node 22 `node --test` 子进程 V8 序列化通道下因测试内直接 `console.log` 写 `stdout` 及 `spawnSync` 继承 `NODE_TEST_CONTEXT` / `NODE_TEST_IPC` 触发 `#processRawBuffer` 反序列化崩溃的问题：全部 11 处测试日志改走 `t.diagnostic(...)` 并为子进程显式剥离 `NODE_TEST_CONTEXT` 与 `NODE_TEST_IPC`，对作品画面无影响。 (#437)
- 修复 D 路线光追桥接 `core/backends/pathtrace-worker.mjs` 在 `stdout` 早于 `stderr` 到达（Windows IOCP 跨 tick 竞态）、分块输出或含 `\r\n` 换行时未拦截着色代码语法错而误交图的问题，并补齐确定性负测。 (#431)
- 修复 `tools/site-qa.mjs` 启动/停止 `--server python` 时未等待完整子进程树退出及 Windows `venv`/`py` 启动器派生孙进程残留导致端口 `EADDRINUSE` 的问题（新增 `stdin` EOF 优雅关闭监听 socket、等待 stdio `close` 与跨平台进程树清理），对作品画面无影响。 (#425)
- 修复 `packages/beiming-3d-gate/test/webgpu-gate.test.mjs` 中 `P1-3` 在 Linux 高并发 CI 下因 `stopTree` 对仅剩 `Z`/`X` 僵尸态的 `-pgid` 立即返回 `reaped = true`、PID 1 尚未完成异步 `waitpid` 回收导致 `kill(gcPid, 0)` 暂返回 `0` 而非 `ESRCH` 的竞态假红：在 Linux 下若未立即返回 `ESRCH`，即刻读取 `/proc/<pid>/stat` 校验状态，非 `Z`/`X` 或不可读时立即失败（不弱化真存活检测），仅确证已为 `Z`/`X` 僵尸时在 `<=500ms` 有界窗口内等待 PID 1 回收直至 `gcPid` 与 `-pgid` 均返回 `ESRCH`，对作品画面无影响。 (#439)
- 镜头时钟静态证明器升级为标准 `acorn` AST（`engine/production/shot-clock-audit.mjs`），拆除手写词法器与黑名单补丁，改为正向 `film.*` 安全白名单、全作用域污点传播（含属性/数组/集合写、逆序声明、形参默认值与 class 静态 getter）及调用图可达性判定，并将证明器彻底抽离浏览器模块图 `engine/production/timeline.js`。 (#433)
- `clockOriginFrame` 校验升级为非负安全整数（`Number.isSafeInteger(v) && v >= 0`），覆盖 `film-core.js`、`timeline.js` 与 `incremental.js`；补齐 E1 基准 `corePassAll` 独立降级回归负测。 (#433)
- 修复 `beiming/observe/compare-align.test.mjs` 中 `align.stretch` 防死循环单测使用 `spawnSync(..., { timeout: 1500 })` 将 Windows 冷启动及 ESM 导入耗时混入业务同步执行看门狗导致的偶发 `ETIMEDOUT` 假红：改用 `worker_threads.Worker` 就绪握手隔离（`READY` 信号后才启动 1500ms 单次同步调用看门狗并在超时时 `worker.terminate()` 终止隔离线程），对作品画面与运行时行为无影响。 (#441)

## [2.5.0] - 2026-12-29

### Added

- 三渲二路线多了一份能直接照抄的写法，见 `routes/a-webgl/LOOKDEV.md` 后半「常见画面怎么写」：五种画风（赛璐璐、水彩、厚涂、木刻、剪纸），材质、光、后期、造型，人和动物怎么动，雨雪烟火，镜头、片名和声音，每段代码都真出过图。手册里过时的说法（没有景深、没有局部的灯、新片名不能逐笔书写）一并改掉。 (#413)
- `beiming new` 新建的片子多了一份需求文件 `brief.md`，`film.json` 里带 `"flow": 1`，从此走看片流程：需求和每镜说明写好、用户认可样张、小样另找一个没参与制作的 agent 看过、毛病都有着落，正式版才放行；没走到的那一步会说清缺什么、下一步敲什么。老作品没有这个标记，出片规矩不变。 (#413)
- 看片用三个新动作：`beiming film review watch` 打包看图单和题目（第一遍不给片名和镜头说明），`review answer` 收答卷，`review settle` 给每条毛病一个着落（改了、不是毛病、不改）。标「改了」的要真的重出过，下一次看片还会拿修前修后的图再问一遍。 (#413)
- 走看片流程的作品，送审页 `player.html` 多一栏：这一版谁看过、还有哪些毛病没好、修前修后对比；点一条毛病跳到那一帧。用户说的「00:47 雾太浓」会自动记到那一帧、那一镜。`beiming film status` 里小样那一行写着由看片把关、有没有人看过。 (#413)
- 两条写实路线各多一页手册，讲写实画面能用什么、怎么写：原生路线见 `routes/b-native/LOOKDEV.md`，光追路线见 `routes/d-pathtrace/LOOKDEV.md`。每段代码都真出过图，能直接照抄；还列了哪些设置写了没用、该换成什么。选路线那页也补上了“要做写实画面选哪条”。 (#413)

### Changed

- 代码动画的手册和模版写明：低沉的声音（重物落地、浪底、雷）别放进拟音和环境声，那两路的低音会被切掉、听着发薄，检查也不提醒；换哪一路、怎么加都写在旁边。两部实测短片都栽在这里。 (#413)
- 做片技能的流程页多了一份“交小样前自己先过一遍”的单子：结尾、起因、最亮的一处、夜景、片名、切点、镜头快慢、声音，每条都带能对照的数。来自四部实测短片送审时反复被点名的毛病。 (#413)
- 成片质检会拦的毛病提前说，不用等整片渲完：`film animatic` 出完小样会列出「照这样出整片，会被拦的有几条」（画面异常、文字、声画，写明第几帧和怎么改，不拦、不改退出码）；`film build`、`film mix` 在混音做完时先查声画，对不上就当场停（退出码 4），不渲画面；`film check` 会打开页面抽帧查文字，原生路线把每个镜头第一帧试渲一张，光追路线查出没按 `ctx.hideTexts` 藏掉的字。标准和豁免与成片质检相同；字停留多久是隔几帧量的，会被拦的、离下限很近的再一帧一帧重查，不误拦也不漏说。`film check` 因此比以前慢：半分钟以内的片子多等几秒到十几秒，一分钟以上、画面又重的可能多等一分钟左右。 (#413)
- 只改镜头说明 `purpose`、`docs`、`flow` 或作品里的 `.md` 文件，不再让分段缓存作废、不再重渲。升级后老作品第一次出片会整片重渲一次，画面不变。 (#413)
- 播放页的「开启声音」按钮加了深色底，压在浅色画面上也看得清。 (#413)
- 出声时，整段很轻、只有一两下短促响声的片子，定响度会把最响的那一下压回去。压掉超过 6 dB 就说一声，写出压了多少、怎样才能让它更突出（接一段余响，再把别的压低）；以前只看打印的总数，会以为已经调响了。 (#413)
- 看片材料更好用：从头到尾那一排改成动得多的地方取得密、停着不动的地方不重复取，看动作的那一排改取动作最大的一刻，一闪而过的动作不再漏掉（整幅画面淡入、淡出不算动作）；三大格的最后一格取镜头的最后一帧；原尺寸局部改取靠中间、细节最多的一块（以前固定取正中央，常常只截到空的天或纸）；看片代理写的“最该先改的”，交卷后和送审页上都看得到；片子在 `events` 里登记的时刻（灯亮、水滴落下）一定取得到；只有一个镜头的片子不再问「和前后镜头比」；说明写清了第 2 题数的是哪些东西、题号为什么会跳、哪一题都装不下的毛病写在哪、这部片有没有声音；没有要复查的毛病时，答卷里不出现那一栏。 (#413)
- 改过的毛病再看时，修前修后那张图跟着事件走：镜头里的动作挪了时间，两边取的还是同一下（以前按比例取，会错过）。看片代理答「看不出区别」要写一句为什么，`film status` 和送审页上看得到；说明里已经不要的东西整个拿掉了，算改好，不再反复打开。 (#413)
- 质检「笔直竖边」（`visual.edge-line`，只提醒）不再把树干、桅杆、灯柱当成底板的截断边：两条方向相反的边挨着并排（不超过画宽的 6%）就算一根竖着的东西。实测一部满是白桦的片子从 87 条降到 9 条。一刀切断的底板照样报；两块底板之间不到 6% 画宽的窄缝、紧挨着树干灯柱的截断边现在查不到，要自己看。 (#413)

### Fixed

- 提前查的文字部分不再含糊：`film check`、`film animatic` 没查成文字时会说原因（以前当作没问题）；对比度这时量不到的，写明「还不知道，要到成片质检才知道」；自己一笔一笔画、写了 `drawn: true` 的片名，请人看第几帧；都没问题时直接说“画面上的字查过了，没有会被拦的”。 (#413)
- 字看不清被拦时，先提示看字的颜色（深色画面用浅字，浅色画面用深字），再提示加暗晕、描边或底板；`texts` 里漏写 `font` 时说清该补哪一个。 (#413)
- 画字时字体名写错了（比如多打一个字母），字会悄悄换成系统字体，检查和成片质检以前照样放行；现在照缺字拦下，说出写错的是哪个名字。 (#413)
- 画布上的颜色写错了（`fillStyle`、`strokeStyle`、`shadowColor`），浏览器不吭声、接着用上一次的颜色：`beiming film check` 现在会点名。 (#413)
- 页面出错时，报错里除了引擎内部的位置，也写出作品自己是哪一行。 (#413)
- 片子里灯一下亮起来、门一下打开，成片质检不再当成“闪帧”拦下来：跳出去又回来的才算闪，亮了就不下来的只提醒看一眼。 (#413)
- 原生路线：`<Atmosphere light />`（天空照明）可以和 `.glb` 模型放在同一个场景里了；以前出图时渲染程序直接崩溃（退出码 101）。改了渲染程序，要用新版的渲染程序；其他场景的画面不变。 (#413)
- 原生路线：`<Instances>` 成片摆放的东西不再查穿插。以前整组只按它自己的 `position` 查一份：明明摆得很远，也会报穿插、出不了图。摆得对不对看图。 (#413)
- 从源码编原生渲染程序：用 1.100 以上的 cargo 也能编出来了，以前会报找不到配套动态库。 (#413)
- 原生路线：两个模型互相插进去时，`beiming film check` 说“试渲不通过”和该往哪挪；以前只写“没有试渲”，照样放行。 (#413)
- 原生路线：显卡正有人用时，`beiming film check` 也照样试渲每镜的第一帧（只有显存不够才不试）；检查里写明画面上的字要到小样才查。 (#413)
- 原生路线：`film.tsx` 写错语法、引用了不存在的东西，报错写出是哪个文件第几行第几列；以前只有一句英文，得自己从头找。 (#413)
- 原生路线：素材名写错时说「这个名字不在清单里」，以前叫人重新准备素材，照做也没用；外部模型超过 20 MB、用了没放行的扩展时，提示里给出能直接贴进 `film.json` 的写法。 (#413)
- 事件排到片长以外、事件的 `end` 写错时，报错写出是哪个事件；检查不通过时，最后一句直接写原因。 (#413)
- 原生路线出小样、整片被渲染程序自己的检查拦下时，报错直接写出是哪几处，不用再去翻文件。 (#413)
- 要求有声的事件一声都没检出时，报错写出是哪几个事件、在第几帧。 (#413)
- 原生手册改正：渲染程序会查画面上的字，伸出画面、太贴四边、和背后的对比不到 3 比 1 都会停下来。 (#413)
- 原生路线：片尾刻意停住 3 秒以上，在 `film.json` 的 `qa.intentional` 里写明就能出小样和整片。以前写了也会被渲染程序自己的规则拦下，出不了片。 (#413)
- 光追路线：自己写的着色代码少个分号、括号没闭合时，渲染程序会悄悄去掉全片所有自写材质、照样出图，检查和成片质检以前都算通过；现在检查、抽帧、出片都会当场停，写出是哪一行。类型写错时也说清原因和出错的那一行。 (#413)
- 光追路线：有粒子、物理推动、镜头或灯跟着物理物体走、或逐帧累加的片子，抽一帧看、补渲、中途停下再接着出，画面现在和整片从头渲出来的一样。以前抽出来的样张会少粒子、物体停在原地，还可能混进成片里。这类片子抽帧前要先把前面的帧快速跑一遍：简单场景一两秒，模型多的场景大约每 100 帧 50 秒，终端会说一声；要不要这样跑由程序自己试出来，两千个物体、两分钟的片子也只多等五六秒；升级后第一次出片会整片重渲一次。别的片子不受影响。 (#413)
- 光追路线：渲染程序不认、或者换了画法的设置（半透明、动态模糊、镜头光晕、通透感、拼错的后期名字和材质参数等，写成数字、开关还是一组参数都认得出），`beiming film check` 会逐条说出来，并告诉你换成什么。以前写了没反应，检查也说通过。 (#413)
- 光追路线：着色代码写错、用了不支持的天空图，`beiming film check` 当场就报（有显卡的电脑上，每个镜头试渲一张小图）；出图失败时直接说第几帧、错在哪一行；用了渲染程序没有的类（比如圆角盒），说出是哪个、在第几行、换成什么去哪查。 (#413)
- 光追模版：片名牌不再往场景里投影。以前把棚灯换成太阳光，画面里会多出两块没来由的影子。旧作品在 `scene.ts` 里给片名的两个物体各加一行 `castShadow = false`。 (#413)
- 质检量字的对比度，只拿字近旁的底色来比。以前牌子、卡片外面的墙也算进去：浅底深字的牌子挂在暗墙上会被判看不清，白牌子上的浅灰字反而放过。 (#413)
- 光追路线：自己写的着色代码有语法错、渲染停下来时，这份场景已经渲出来的图一张也不留。以前画错的图（自写的花纹全没了）会留在缓存里，下次抽帧、出片直接拿来用，看不出是错的。 (#413)
- 给 agent 用的八个工具渲光追镜头，也会拦下写错的着色代码：以前照样交回没有花纹的图，一声不吭；现在报错，写出是哪一行、怎么改。 (#413)
- 画面上的字没写 `font`、作品加载的字体里又没有这几个字，照旧会拦，现在说清两条出路：用字体写的（三维画面里的字、SVG 的字也算），在 `TEXTS` 那一条里写上 `font`；自己一笔一笔画的、贴上来的字图，写上 `drawn: true`，就只请人看那一帧。字体里有这几个字、但认不出是不是用它写的，以前不吭声，现在请人看是哪一帧：画面上可能是系统字体，换一台电脑字形就变。照 A 路线手册写的 `main.js`，报文字的那一行也要补上 `drawn`，手册里有新写法。 (#413)
- 开页时写好、之后只贴图的字，以前每个字只看头一次用的是什么字体，后来换成系统字体也查不出来；现在整行有一次是系统字体写的就拦，不看谁先谁后，字体还没加载完就写的也算。片名里有几个字、道具或招牌上又用系统字体写过同样的字，分不清画面上是哪一次，不拦，请人看那一帧。 (#413)
- 需求里写的画风参考图，以前放在哪儿都会被拷进看片材料，作品文件夹外面的私人文件也一样；现在只收作品文件夹里的，用不上的在看片时点名提醒，把图拷进来就好。冒号、逗号后面直接跟文件名的，加粗、引号里的，文件名带空格的，以前认不出来也不说，现在都认得。需求文件、认可过的样张同样只认作品文件夹里的；`out` 整个链到别的硬盘时，样张给不出去也会点名。 (#413)
- 正式版还没有人看过时，以前把参考意见、或者早就有着落的毛病再记一句「改了」，就能跳过看片一直重出。现在有着落的不再收，并说清它现在是什么状态；只有正式版上看出来的、或者用户提的毛病改好了，旧的那一版才不用补看。用户改口说不改的，照样记得上。 (#413)
- 送审页里的修前修后图，以前清单里写了别处的文件也会被带进网页，现在只收这次出片文件夹里的图片；意见原话里有特殊字样，以前会把整页弄坏，现在照原样显示；帧率、总帧数写错时，一句话说清错在哪，不再冒出一大段看不懂的报错。 (#413)
- 记「改了」时，原来那一版的出片记录坏了，以前当成没法比、照样记下，现在停下来说清楚坏的是哪个文件。看片登记不完整时，看状态、打包不再报内部错误，重新打包就能接着走。 (#413)
- 换过帧率的片子再看改过的毛病：只有一帧的镜头、落在镜头末尾的毛病，以前取不到或者取错对照的画面，现在取得对。 (#413)
- 自己一笔一笔画的片名（不用字体）不再被质检拦下：在 `TEXTS` 那一条里不写 `font`、写上 `drawn: true`，质检改成提醒人看第几帧。以前要让页面白加载一款含这几个字的字体才能出片。用字体画的字照旧逐字查，真缺字的照样拦；开页时就用系统字体写好、之后只贴图的字也认得出来。 (#413)
- 无声的片子（`film.json` 写 `"audio": { "mode": "none" }`）能出整片了。以前出片时自动放进一条静音音轨，质检又按 −14 的响度去量它、还要求事件里写的声音都响，每次都判不合格。没声明无声、混音却是空的，会说“音轨是静音”，并告诉你怎么办。 (#413)
- 新片的 `film.json` 写错了（比如事件的声音类别不认识），`beiming film stills` 一开头就报。以前要等静帧全渲完才报，光追路线会白等几分钟。 (#413)
- 声画同步检查不再认错声音：钟声明明准点，旁边有更响的脚步、雨点或火苗噼啪时，以前会报「早了 88 毫秒」并停掉整片；现在准点处有清楚的一下就认它。真早、真晚的照样拦，报错里也写明怎么分辨这两种情况。准点处那一下比旁边最响的弱得多、分不清哪一声才是它时，会提醒带声听一遍；准点处只有很轻的一下、和背景自己的起伏差不多时，提醒可能是漏放了。这些提醒在混音做完时就逐条列出来。 (#413)
- 三渲二、原生、光追三条路线的新片模版：镜头删成一镜、改了时长，声音脚本照样能跑；声音放不下、或缺了片名，会说清是哪个事件、该怎么改。以前直接报一行看不懂的错。 (#413)
- 三渲二、光追两条路线的新片模版：声音和画面对不上时，写明早了还是晚了多少毫秒。 (#413)
- 三渲二（A 路线）和代码动画（C 路线）里写错了不再一声不吭：材质参数、后期项的名字拼错会点名提醒；颜色写错直接报错、说出能怎么写（以前悄悄变白），带透明度的 `#rrggbbaa` 和空字符串也算写错；`film check` 会列出 `film.json` 里没人认识的字段、作品里用到的随机数和时钟，页面自己出错时说出真正的原因（以前常说成「缺环境」），某一帧画不出来也当场报。 (#413)
- 材质里挪了顶点（草叶摆动、飘带、弯曲）时，墨线自动跟着走，不用再记得调 `wireOutlines`，顶点色、宏、法线钩子都带过去，作品自己的参数叫 `uWidth`、`uAlpha` 也不会撞；用顶点色、`vNormal` 挪顶点的材质开着投影也能出图（以前报着色器编译失败）。代码里用到贴图坐标、切线这些墨线那一遍没有的，线留在原地，提醒怎么写。不想让它跟就写 `outlineVertex: { head: '', body: '' }`，写在上级物体上整组都不跟；材质的 `outlineW` 也直接管线宽。两组材质忘了起不同的名字，后一组不再画成前一组的花纹。散布物体的大小可以直接写一个数（以前整批消失）。 (#413)
- 造型函数少写了参数、形状算坏时，检查和出图都会说「有一件东西的形状算坏了，画面里看不到它」。以前那件东西只是不出现，检查照样通过。 (#413)
- 第 0 帧就响的声音，声画检查现在认得出，以前总说“没有检出起音”。代码动画模版开头落笔那一声也不再被片头的渐入压没，新建的片子混音时不再带着两条警告。准点处有大小两声、都准时的，也不再说“分不清哪一声才是它”。 (#413)
- 声明过的黑场，切进切出那两下不用再另外声明一次。离片头或切点太近的一下亮起，会说清是分不清“闪了一下”还是“亮了就不回头”，不再一口咬定渲染出错。 (#413)
- 光追路线：藏字时把整块牌子也藏掉的，会直接说出来，不再说“画的不是这行字”，也不再拿牌子和墙的对比度当成字的；给现成模型换材质、名字写错了，检查会列出模型里有哪些材质；某个镜头单独写的采样比全片的还低时会说一声，以前全片加了采样、那一镜没变，看不出原因；几种英文报错（参数太多、名字重了、类型写错、一帧里算得太久等）后面加了中文的原因和改法。 (#413)
- 光追场景代码在一帧里算得太久，渲染会停在那一帧；现在 `film check` 就会说是哪一帧、要算多少毫秒、怎么改，不用等渲到那里才知道。 (#413)
- 光追手册补了快动作的拖影怎么写：渲染程序没有动态模糊，把动得快的东西叠 8 份、时间错开在半帧快门里，影子也跟着虚。 (#413)
- 没生成本片字体就出图时，报错里的命令改成 `beiming fonts subset films/<名字>`，和新建作品时说的、手册里写的一致。 (#413)
- `film.json` 声明了、`texts` 里却没有字用到的字体，不再生成空文件。以前删掉唯一一条用它的字，整个页面就打不开；三渲二起手模版的副标题现在也可以直接从 `texts` 里删。 (#413)

## [2.4.0] - 2026-12-29

### Added

- 实现 PR-E2 执行侧确定性三件套：`core/comp/noise.mjs` 支持 `grainStart` 防缓存雪崩偏移与 `extensions['beiming.cut'].grainStart` 消费；`core/comp/index.mjs` 实现 `extensions['beiming.look']` 多层线性 RGBA 合成（`normal/add/multiply/screen/overlay`）、`lift/gamma/gain` 与 `pre/look/post` 三级调色及 `raw: true` 直通；`packages/audio/timeline.mjs` 与 `core/api/mux-codec.mjs` 实现 `AAC_PREROLL_SAMPLES = 1024` 前置延迟补偿与零尾缀硬门禁（保留 `libx264 -bf 0` 与 `-movflags +faststart`）。 (#405)
- 新增 `core/api/shot-preview.mjs`：提供 2s 全轴先算后切带声硬编预演（`renderShotPreview`）与 320×180 中性灰屏单轨盲听封装（`renderBlindAudioSlate`），通过 `probeHardwareEncoder({ codecMode: 'fast' })` 选用硬编并在运行期失败时 Fail-Closed 自动降级 `libx264`（结构化 `proof` 如实记录 `encoder` 与 `fallbackReason`），强挂接 `packages/audio/sfx-provenance-gate.mjs` 拦截 `numpy`/正弦假音效与缺失溯源，并经 `ffprobe` 校验实际切片时长容差与原子落盘清理。 (#404)
- 新增 `core/foundation/atomic-fs.mjs` 的 `atomicLinkNoClobber`（L0，仅 Node 标准库）：不覆盖地建硬链，目标只要已存在（文件、目录、悬空符号链接都算）就抛 `AtomicWriteError`（`code: 'EEXIST'`），源与目标逐字节原样不动；`root` 必填，`..` 与逐级符号链接逃出围栏一律拒绝，建链后复核目标与源是同一 inode，Windows 瞬态 EPERM/EBUSY 有界重试而 `EEXIST` 永不重试。 (#409)
- 新增 `core/verify/delivery-audit.mjs`（L3.5，纯确定性、零 LLM）并从 `core/verify/index.mjs` 导出，同时作为 npm 公开子路径 `beiming-engine-server/core/verify/delivery-audit.mjs` 开放（`package.json` 的 `exports` 增至 17 项）：`auditPacketTimestamps` 用 BigInt 有理数逐包审计 PTS/DTS（倒退、重复、帧间隔越界、空流、非整数刻度），`auditAvDuration` 按各自 time_base 精确比较音视频时长，`auditMonoPhase` / `auditMonoWav` / `auditWavFile` 检测混单声道相位抵消（mono 比 max(L, R) 低过 10 dB 判 FAIL，支持 8/16/24/32 位整数与 32/64 位浮点 WAV），`probePacketTimestamps` 是 ffprobe 实测入口（缺产物、缺 ffprobe、探测半途出错一律 fail-closed），`deliveryVerdict` 汇总裁决（旧结果残留、只有参考项、空报告都不算通过）。本 PR 只提供审计原语，不接入出片链，对作品画面与混音无影响。 (#409)
- 新增 `packages/aesthetic-gates/rehearsal-gate.mjs`：3D 角色排练的 0-LLM 物理硬门禁 `runRehearsalGate`，不用大模型、结果确定。七项分检全过才 `gate_state: 'closed'`，任何一项缺证据（空帧、0 样本、NaN、缺字段、`null`）或超阈都保持 `open`，也不会抛异常：
  - 脚部贴地与滑步 `detectFootSlide`：接地期间足底相对接触起点的水平位移（整段连续接触累计，离地后重新起算）、离地、穿透地面超过阈值即红。
  - 有向双面夹持与腕角 `detectGraspAndWrist`：两个接触面的手面与物面法向必须对向且分居物体两侧，间隙为负（穿模）或悬空、腕角超出生理阈值即红。
  - 双瞳遮挡 `detectEyeOcclusion`：非眨眼帧双眼同时被遮挡即红；眨眼帧豁免，但标成眨眼的帧超过两成按没有证据处理。
  - 局部材质游泳 `detectTextureSwim`：刚体或蒙皮表面的参考点 UV 相对首帧漂移超阈即红；参考点集合在首帧冻结，之后各帧增减参考点都按坏证据处理。
  - FNV-1a 逆序帧签名 `fnv1aReverseFrameSignature` / `verifyFrameSignature`：帧号与几何摘要从末帧倒着入哈希，乱序复用、丢帧、改几何都会对不上。
  - 骨长漂移与轨迹回归直接调用 `motion-av-gate.mjs` 里已有的 `detectRigidBoneDrift`（1% 阈值）和 `compareTracks`，没有第二份实现；`beforeTrack` 与 `afterTrack` 必须逐帧覆盖 `targetTrack` 的全部帧号，首尾截断或中间缺帧都按没有证据处理，门保持 `open`。
  - 命令行 `node packages/aesthetic-gates/rehearsal-gate.mjs <json-file|->` 只有 `closed` 才退出 0。对现有作品画面与混音无影响，目前没有出片链路接入，供后续排练流程调用。 (#408)
- `packages/aesthetic-gates/motion-av-gate.mjs` 的审片模型路由改为由调用方声明、不绑定任何厂商：`resolveReviewerModelRouting` 比对「期望模型 / 等价模型族」与报告里的实况；目标审片模型缺失、被换成未声明的模型、或只拿到静帧时，`validateAvReviewGateReport`（传入 `reviewerRouting` 时）和新增的 `evaluateAvReviewGate` 强制给出 `final_verdict: 'UNVERIFIED'`、`gate_state: 'open'`，报告自称 `KEEP` 也不算数。只拿到静帧一律按降级处理，不需要调用方另外声明期望模态。新增 `gate` 子命令与 `--expected-reviewer-model` / `--allow-reviewer-model` / `--expected-reviewer-modality` 三个参数，只有 `closed` 才退出 0；不带这些参数时 `validateAvReviewGateReport` 的返回形状和以前一样。 (#408)
- 新增导演法则四本 `routes/directing/laws/{direction,motion,performance,screening}.md`（法则 ID `beiming.law.{direction,motion,performance,screening}@v1`，各 ≤120 行）：方向锁与三阶段轻拍板、动态与双时钟、角色与物体表演物理硬法则、双栏三层审片（人类签字 / 软栏只剪枝不寻优 / 零模型硬门禁，不可判定一律 `UNVERIFIED`）。门禁参数只引用 `packages/aesthetic-gates/` 与 `core/verify/delivery-audit.mjs` 的函数名与参数名，不另抄数值。 (#414)
- 新增 `routes/directing/exemplars.catalog.json`：按 `law_id` 与工艺类别索引仓内开源中立范例的元数据（只含相对路径，不含任何媒体或第三方素材）。 (#414)
- `tools/check_directing_docs.py` 扩展：第三方禁用词表加入排除对比素材名；法则超 120 行、缺本、缺 ID，范例索引 schema、`law_id`、引用路径与媒体后缀，以及商业主体与私有工具名一律报错，法则与范例索引里的这些名字在出处段内同样不豁免；`laws/` 与索引互相依赖，缺一个就红，不静默跳过。`tests/tools/test_check_directing_docs.py` 配套必红负测。只增文档与检查，不改运行时。 (#414)

### Changed

- 修复 `sqlite-runtime` 小预算（`timeoutMs=15`）回归测试依赖真实墙钟、在 Windows 调度停顿下 `calls=6` 的主干 CI 红灯：改用假时钟确定性断言，并新增停顿场景下由预算严格有界的边界用例。 (#412)
- `core/api/verbs.mjs` 的 `preview()` 扩展支持 `mode: 'clip'`（含 `blindAudio: true` 透传）与 `mode: 'blind-audio'`，不改动既有默认静帧 `stills` 行为及 `render()` 终渲母带双守卫与 `libx264` 编码；同时闭合 `BE-PR401-P2-1`/`BE-PR401-P2-2`，收紧 `core/comp/hw-codec.mjs` 视频行边界并将 `hw-codec.test.mjs` 的候选顺序断言改为独立字面量数组以击杀 M4a 变异。 (#404)
- 增强 `core/api/index/bm25.mjs`、`core/api/index/index.mjs`、`core/foundation/config.mjs` 与 `packages/aesthetic-gates/style-index-cli.mjs`：为 BM25 检索新增同文档超 2 词边际衰减 `0.52^(k-2)`、同词槽同义词去重防扇出、`IDF <= 3.3` 封顶与 1-edit `didYouMean` 仅建议不改写机制并在主索引门面透传计入 `tokenEstimate`；在 `ENV_SCHEMA` 注册 `BEIMING_STUDY_CONTROL`；`style-index-cli` 接入中英双语 CJK 分词 BM25 排序、单变量消融开关、`codeMapStyle` 契约校验及 `EXCLUDED_RE` 全入口 Clean-Room 拦截，并配套 `fs-read-spy` 读隔离单测与负测。 (#407)
- 把 Python 3.9 兼容守卫 `tests/tools/test_packed_py39_compat.py` 从「只扫 package.json files 里的 .py」改为递归全量扫描 `engine/` 与 `tools/`（并入打包清单条目；零样本、路径逃逸、读不出的文件一律判失败）；新增 3.10+ 运行期 API 黑名单（`typing.Self` 等成员、`tomllib`、`enum.StrEnum`、`zip(strict=)`、`@dataclass(slots=/kw_only=/match_args=)`、运行期 `X = int | str`），区分 `if TYPE_CHECKING:` 与 future 注解的不求值路径，每条规则配必红负测与零误报正测。 (#410)
- `.github/workflows/ci.yml` 新增独立检查 `py39-compat-smoke`：`setup-python` 装真实 3.9，跑上述守卫、纯标准库模块真导入与 `engine/`、`tools/` 全量 `py_compile`；仓根新增 `pyproject.toml` 声明 `requires-python = ">=3.9"`。对作品画面与混音无影响。 (#410)

### Fixed

- 修复 `engine/render/lib/chunks.mjs` 文字峰值 QA 回访（replay/seek）在渲完 100% 帧后另起冷浏览器的问题：回访页改开在渲染页所属的同一浏览器内（全新页保证 sequential 镜头单向状态隔离与取证页只含回访渲染），消除 Windows SwiftShader 满载 runner 上冷启动与别路关浏览器并发竞态导致的 `timeout.page`（exit 124，装包冒烟 C 路线出正式版在 `192/192 帧（100%）` 后误挂）。对作品画面无影响，QA 文字对比度取样结果不变；`openFilm` 新增 `browser` 选项支持共享已开浏览器。 (#411)

## [2.3.2] - 2026-12-28

### Added

- 新增 `core/comp/hw-codec.mjs`：按 `ffmpeg -encoders` 的清单探测硬件 H.264 编码器（NVENC / AMF / VAAPI / QSV / VideoToolbox），不写死平台与显卡型号。只有显式 `codecMode: 'fast'` 才探测，其他模式一律拒绝；ffmpeg 起不来、超时、非零退出或清单里没有硬件编码器时都回落（`encoder: null`，`reason` 写明原因）。清单只说明这个 ffmpeg 编进了该编码器，不保证机器上有对应硬件，接入方编码失败时仍要回落软件编码。本 PR 只提供探测，预览路径的接入在 PR-E4。 (#401)

### Changed

- 冻结 `core/kernel/director-spec.schema.json`（统一跨仓 `direction_gate`/`gate0.scenario`/`directionCards`、`look_bible.lightingTone`、`style_anchor.frames` 契约并预留 `extensions['beiming.cut']` 与 `extensions['beiming.look']` 结构），经 `package.json` `exports` 导出 `./core/kernel/director-spec.schema.json` 并补充 L2 契约与负向单测；对现有 `FilmIR` `irVersion: "1.0"` 与 `lockHash` 无破坏。 (#399)
- 实现 `DirectorSpec v2` 到 `FilmIR` / `OTIO v0.18.1` 的双时钟与外观扩展闭环（`extensions['beiming.cut'|'beiming.look']` 透传、OTIO `source_range`/`available_range` 往返对齐与 `lockHash` 敏感性校验），收紧 `sourceStart < sourceTotal`、`sharedClockId` 保留键防御与 `relative_module_path` 空白/空段/`style_anchor.frames[].uri` 安全校验；无扩展旧 `irVersion: "1.0"` `lockHash` 逐比特零漂移。 (#400)
- `render()` 入口加两条 Fail-Closed 守卫，排在解析计划之前：收到 `codecMode: 'fast'`（含大小写、首尾空白、数组等变体）报 `INVALID_ARGUMENT`，硬件编码不进终渲母带；进程环境里 `BEIMING_AUDIO_STEMS` 设了非空值时报 `ENV_AUDIO_STEMS_SET`（它是统一出片传给声音脚本的分轨输出目录，不该带进母带渲染），未设置与空字符串不受影响。以前 `render()` 不看这两项，导出了该变量再调用 `render()` 的脚本现在会直接报错；母带的编码参数没动，仍固定走 `libx264`。 (#401)

### Fixed

- 修复 `.github/workflows/release.yml` 在 `npm pack` 与 `npm publish --provenance` 期间未隔离根级非默认 `README.*.md`（如 `README.zh-CN.md`）导致 npm 将中文版写入 `readmeFilename` 的问题，新增 `tools/ci/release-readme-gate.mjs` 与 `trap` 失败回滚及 fail-closed 断言，对作品画面与混音无影响。 (#403)
- 修复 `engine/audio/_file_lock.py` 与 `engine/audio/sfx_judge.py` 缺少 `from __future__ import annotations` 导致 Python 3.9 运行期解析 PEP 604 联合类型注解时报 `TypeError` 的问题，并新增打包 `.py` 文件 Python 3.9 兼容性静态守卫与负向单测 `tests/tools/test_packed_py39_compat.py`。 (#406)

## [2.3.1] - 2026-12-28

### Added

- 新增开放生成式媒体插件契约 `ext.gen-video/1.0` 与 `ext.gen-image/1.0`（`core/backends/gen-media/`），支持三通道条件输入、PrevisWorld `refClass` 机械防呆（写实空镜 I2V / `hybrid_l1_ref` 禁用 `l3_hero`）、`retake_budget <= 3` 预算熔断、单镜 Shot-CAS 确定性哈希与 `ipc-jsonl` 子进程适配封装。 (#387)
- 新增 DirectorSpec 中立通用槽位 `direction_gate`（签核闸：开启 `required: true` 或调用方传 `requireDirectionGate: true` 时，缺签核、空白签核、伪造字段、空形容词判据或硬栏未逐项通过一律 fail-closed 阻断）、`style_anchor`（默认 8–12 张静帧参考与全局色彩 / 对比度 / 影调基准，可经 `styleAnchorMinFrames` 调下限）、`look_bible`（主 / 辅色板、字体、影调与负面禁区表，拒绝空形容词与自相矛盾的禁区色）与 `gate_report`（硬栏 / VLM Advisory 双栏物理分栏：两栏之外没有总分，软栏没有任何裁决字段，硬栏结论只由逐项状态推导）。镜头级 `look_bible` 整体锁定并经深冻结快照落入 FilmIR 镜头扩展，镜头 `lighting_mood.palette_hex` 越出锁定色板即拒。对既有作品无影响：槽位全部可选，未开启时不改变任何校验。 (#388)
- 新增真像素光流运动门禁 `core/verify/optical-flow-gate.mjs`（纯 JS 确定性块匹配 + 亚像素插值 + 6 参数全局仿射残差，经 `core/verify/index.mjs` 导出），fail-closed 拦截全静止帧、低活跃运动占比与单图均匀推拉缩放 Ken Burns 伪运动塌缩，并保持硬闸与软分物理隔离。 (#389)
- 新增真音效库来源与声学物理门禁 `packages/audio/sfx-provenance-gate.mjs`（经 `packages/audio/index.mjs` 导出），硬拦截合成占位噪波/正弦脚本来源与缺失真实库元数据（`assetId`/`uri`/`sha256`）的音轨，并对真实 WAV/PCM 波形执行静音、单频正弦谱峰与平坦无调制伪白噪物理防伪检核。 (#389)
- 新增自适应快门子时刻运动模糊探针与时间外观跳变守卫 `engine/render/lib/adaptive-shutter.mjs` 并集成进 `engine/render/lib/yuv.mjs`、`engine/render/lib/chunks.mjs`、`engine/render/{video,shots,still}.mjs`：在 `shutter > 0 && samples > 1` 时按屏幕像素位移对静止镜头短路至 1 时刻、缓动镜头按位移自适应缩减、快动镜头保满 `samples`，同时对材质/透明度/自发光/灯光/环境/贴图/UV/时间驱动着色器及未知动态回调实行 fail-closed 强制保满。 (#396)

### Changed

- 将根目录 `README.md` 切换为英文默认并补充指向 `README.zh-CN.md` 的 GitHub 绝对语言切换链接（同步移除旧 `README.en.md`），将图片与站内文档链接全部转为 GitHub 绝对地址以兼容 GitHub 与 npmjs.com 渲染，并移除中英文 README 底部的公司街道地址；对作品画面与混音无影响。 (#394)

### Fixed

- 修复在终端按 Ctrl+C 停下后收尾没做完：出片时运行记录（`run.json`）一直停在「进行中」、作品锁也不放。现在按一次就停下，运行记录写成「已中断」、锁放掉，退出码 130；收尾时隔一秒以上再按一次才立即退出。经 `beiming` 入口跑的出片、渲染、质检、安装等命令都改了。macOS 和 Linux 有效；Windows 上按 Ctrl+C 仍可能来不及收尾，和以前一样。 (#392)
- D 路线（北冥光追）渲到一半停下，渲好的帧不再作废：再跑同一条命令只渲剩下的，画面和一次渲完的一样。断电或被强行结束时，顶多多渲最后几秒的帧。 (#392)
- 照着提示重跑正式版，不会再掉回工作版：几处叫人重新出片的命令漏写了 `--final`，已补上；当时换过交付档位的，命令里也会带上那个档位。 (#393)
- `beiming film --help` 和声音、封装、单独渲几帧的帮助里补上了 D 路线，写明四条路线各从哪一步做起；上手说明里单独重渲的命令补上了必填的帧段，照敲就能跑。 (#393)
- 说明里不再把动态预演一律说成半分辨率：A、C、D 是半分辨率，B 和正片一样大。 (#393)
- B 路线的渲染程序用不了时，各处提示说法一致：有适合本机的现成程序就叫你重装，没有就直说没有。装着别的版本时会说清装的是哪一版，不再说成被人改动过。 (#393)
- 同一个文件夹里两部片同时出，不会再互相误报“作品目录以外多了改动”。 (#393)
- D 路线测不出文字对比度时，先提醒你看字是不是压在同样亮的东西上，不再叫你去改模版里本来就有的写法。 (#393)
- A 路线在 Linux、Windows 上没用 vulkan 而丢失画面时，先叫你设 `BEIMING_ANGLE=vulkan`，设了还不行再减少并行路数。 (#393)
- 修复 `core/backends/angelo/angelo.test.mjs` 在 Windows 冷启动慢时触发 `timeout` 与会话落盘的竞态：`core/backends/angelo/adapter.mjs` 支持注入 `timers`（默认仍为 `globalThis`），测试中通过 `MOCK_HANG_READY` 握手信号确认 `--interactive` 会话与孙进程就绪并写盘后再触发超时。 (#391)
- 修复 `tools/film/lib/proc.mjs` 的 `killTreeWin32` 增加可注入 `selfPid` 参数及 `tests/film/jobs.test.mjs` 中 Windows 进程树单测使用硬编码假 PID（如 Windows 上合法 4 倍数 `4244`）偶合撞上测试进程 `process.pid` 导致误跳过的竞态失败，对作品画面无影响。 (#390)
- 修复 `farm-pull-lease.test.mjs` 心跳测试在 Windows CI 上时钟分裂竞态，改用确定性时钟，对作品画面无影响。 (#395)

## [2.3.0] - 2026-12-27

### Added

- **安全/合约** `tools/blender-farm/` 与 `core/backends/blender-worker.mjs`（PR #380，`item:3351`）：所有 Blender 命令行入口（`.py` / `.blend`、Windows PowerShell / POSIX、`check-seams --blender` 的 `oidn_denoise.py`、内核 `ext.blender` worker）固定带 `--disable-autoexec`，阻断 `.blend` 自带的驱动 / 注册回调 / 文本块脚本自动执行；`plan` 新增 `--scene-source <本地 .py>` 做 `no_python_drivers_ok` 检查（`driver_add()` / `Driver()` / `driver.expression =` / `driver.namespace` 注入一律 `contract.python-drivers` 退出 4、不开渲，注释与字符串字面量不算）。
- **QA 门禁** `tools/blender-farm/shotcheck-cli.mjs` 与 `tools/blender-farm/shotcheck.mjs`（PR #380，`item:3351`）：纯 Node 16-bit 无 YUV RGB `16×16` 块差五维门禁（`largest_block` / `mean_block` / `mean_pixel` / `far_pixels` / `flicker`，16 位精度不丢低字节）与 ID Pass `must_see_ok`（关键主体占比 `>= 0.1%`，被遮挡 / 出画判 FAIL，支持暗场白名单按帧放行）；`core/foundation/png.mjs` 的读口统一拒收 `acTL` / `fcTL` / `fdAT`（APNG 动图）与 `eXIf` 块（`PngError.code = 'png.forbidden-chunk'`），并新增 `decodePng16`。
- **桥接显式字段** `core/backends/blender.mjs` 与 `tools/blender-farm/fields-consumption-check.mjs`（PR #380，`item:3351`）：`ext.blender` 桥的 `open` / `render` / `query` 参数与 `shutter` 改显式字段白名单，未知键与缺失必填字段 Fail-Closed 抛 `UNKNOWN_FIELD`（列出未知键与合法键清单，不再静默回落到默认值）；新增 `--fields` 静态字段消费检查，校验 FilmIR 与桥接契约字段在下游消费者均有真实引用并打印 `CONSUMED/TOTAL` 分母（0 样本或未消费字段退出 4）。不改任何现有作品的画面与混音。
- 新增 `core/api/offline-docs/`（PR #381，`item:3351`）：随包离线文档检索 `findDocs` / `catDoc` / `lookupSpec`，MCP 侧经 `core/api/mcp-offline/hub.mjs` 的 `docs` / `spec` 调用。不带关键词返回只有 id 与标题的 core 索引，带关键词按相关度给条目加摘要，按 ID 取单条正文，按符号名取单符号 spec（含 8 个契约动词与 `tools/list` 同源的入参 schema）；回包一律不超过 1,200 tokens，带与 `package.json`、契约同版本的元数据。文档 ID 与符号名只收安全标识，`../`、绝对路径、反斜杠一律 `INVALID_ARGUMENT`，不存在的给 `NOT_FOUND`，两种都附近似候选。
- 新增 `core/api/mcp-offline/`（PR #381，`item:3351`）：`applyAtomicEdits(text, edits)` 与落盘入口 `applyEditsToFile`，每条 `[old, new]` 必须恰好命中 1 次，命中 0 次给 `near it:` 近似行，多于 1 次或任一项非法整批拒绝、原文件 0 字节改动；路径先过沙箱（防 `..`、绝对路径与符号链接），写入走原子写。`foldCopies` 把连续 3 个及以上同前缀、编号递增、状态一致的节点折成 `leaf_0..93` 加计数与合并包围盒。`fitPreview` 给回传的预览图限宽（`SHOW_WIDTH = 512`、`IMAGE_BYTES = 700_000`），字节超出继续减半，减到底仍超则拒收；`show: false` 静默不读文件，磁盘原图不动。这一批只落了库模块和单测，还没接进 `beiming content` 与 `beiming mcp connect`（接线要改随包清单与契约动词，另开 PR）。
- 离线文档收了 11 条 Agent-First 编码硬规、三条防静默铁律（Three.js 全屏后处理 `frustumCulled = false`、Blender 必带 `--python-exit-code 1`、音视频各算 `N_FRAMES = round(DUR × FPS)` 与 `N_SAMPLES = round(DUR × SR)` 不让封装器截断）和 3×2 / 4×2 Contact Sheet 单轮看片 SOP（PR #381，`item:3351`）。硬规总数不超过 15 条、三条铁律检索得到、公仓落点没被改掉，都由单测自动断言。对作品画面与混音无影响。
- 随包离线文档接进公开 CLI 与 MCP（PR #382，`item:3351` E3b）：`beiming content docs [find [关键词…] | cat <文档ID>]` 与 `beiming content spec <符号名>`（`core/api/offline-cli.mjs`，支持 `--json`）读 `core/api/offline-docs/`，不依赖内容包与常驻进程；`beiming mcp connect` 的同一 stdio 会话按名分派本地离线工具 `docs` / `spec` / `edits` / `fold_copies` / `preview`（`core/api/mcp-offline/hub.mjs` 的 `callOfflineTool`，不进 `tools/list`，`tools/list` 仍是 8 个契约动词；`edits` / `preview` 沙箱根为连接进程的使用者目录，未配置即 Fail-Closed）。
- 随包清单（PR #382，`item:3351` E3b）：`package.json` 的 `files` 重生成，`core/api/offline-docs/`、`core/api/mcp-offline/` 与 `core/api/offline-cli.mjs` 共 6 个文件进入 npm 包（`node tools/pack-files.mjs --check` 通过）。对作品画面与混音无影响。
- 新增无 GPU 微型像素数值读回单测套件 `tests/ci/pixel-readback.test.mjs`（PR #379，`item:3351`），包含全仓 CPU/GPU 着色器与视觉算子盘点分母（`COVERED/TOTAL`）、CPU 纯 JS AgX 色彩链与光学/合成/EXR/JBU 数值读回、GLSL 源码结构契约检查及边界必红负测。
- 新增主干核心渲染链路 4 帧实渲真图业务活检门禁脚本 `tests/qa/live-render-biopsy.mjs`（PR #379，`item:3351`，配套 `npm run ci:biopsy`）、不依赖系统 FFmpeg 的 7 类负样本 Fail-Closed 回归 `tests/tools/live-render-biopsy.test.mjs`，以及只在装 FFmpeg 的 `render (tests-rest-b)` 硬跑的真 FFmpeg 端到端用例 `tests/qa/live-render-biopsy.live.mjs`（缺 ffmpeg/ffprobe 或 H.264 编码器直接失败，零跳过）。
- 落地 Clean-Room `nanolize` P0-4 架构防腐与死代码真减法（PR #383，`item:3536`，`tools/repo-check/rules/nanolize/`，接入 `repo-check` 既有规则链）：新增 4 条零新依赖（复用 `acorn`）门禁——① `nanolize.arch-boundary` 用 AST/ESM 导入白名单锁死 `core/` 8 层与 `packages/audio` 的单向依赖（反向依赖、同层越界互引、越出 DAG、路径逃逸、未声明第三方包、非字面量 `import()`/`require()`/别名与命名空间 `createRequire`/`module.require`/`globalThis.require` 绕过与文件级循环依赖均报错，只放行受审同层边 `core/backends->core/media` 与 3 处受审 `createRequire` 点）；② `nanolize.dead-code` 做死导出/孤儿模块静检（公开导出面与全仓引用图驱动，基线 `tests/governance/nanolize-dead-code-baseline.json`，只减不增；本次清理后存量基线为空）；③ `nanolize.token-loc-ratchet` 对 `core/` 与 `packages/audio` 181 个受保护核心源文件建立 LOC（45,745）与词法 Token（448,408）单调棘轮基线（`tests/governance/nanolize-token-ratchet-baseline.json`，超线/新增未登记核心文件/收缩未同步基线均失败）；④ `nanolize.tripwire` 双哨兵（确定性完整性哨兵 11 项固定金丝雀 + 种子可复现金丝雀反作弊哨兵 24 探针，默认 `seed=0x4e414e4f`，可用 `BEIMING_NANOLIZE_SEED` 覆盖并打印日志）。三条门禁均按 `item:2305` 七类红线全量 fail-closed（缺目录/0 样本/不可读/符号链接逃逸悬空循环/语法错误/损坏或重复键基线）。
- 死代码真减法（PR #383，零破坏 npm 公开导出面）：依据静态导出/引用图删掉 68 个全仓无消费方的死导出——其中 62 个仅本文件内部使用，去掉多余 `export` 关键字（`core/api/index/*`、`core/api/workbench/*`、`core/api/server-helpers.mjs`、`core/backends/angelo/contract.mjs`、`core/backends/webgpu/*`、`core/comp/pool.mjs`、`core/verify/perceptual.mjs`、`packages/audio/bs1770.mjs` 等 36 个文件）；6 个完全无引用的声明/重导出直接删除（`core/api/offline-docs/index.mjs` 的 `PACKAGE_ROOT` 重导出、`core/api/transport.mjs` 的 `isPlainObjectValue`、`core/api/workbench/dom.mjs` 的 `T_FAST`、`core/api/workbench/surface-events.mjs` 的 `SSE_PROTOCOL`、`core/backends/webgpu/tsl/ink.mjs` 的 `createNormalCreaseNode`、`core/comp/arg-placeholders.mjs` 的 `sanitizeScriptArgs` 及私有助手 `isAbsolutePathToken`）。受保护核心源文件净减 44 行，`dead-code` 静检 0 新增死导出/0 孤儿。
- 新增治理测试 `tests/governance/nanolize-p04.test.mjs`（PR #383，`item:3536`）覆盖 4 类 L2 必红负测（反向越界依赖、死导出/孤儿/环、棘轮超线与未登记新核心文件、Tripwire 双哨兵触发）先红后绿与 `item:2305` fail-closed 负测；对既有作品画面、混音与 npm 公开导出面（`exports`/`main`/`bin`）零影响。
- 收敛 v2.3.0 `shot_id` 正则契约与大小写保留（PR #385，`^[A-Za-z][A-Za-z0-9_-]*$`、`maxLength: 64`、拒绝数字开头/点号/路径穿越/保留键，在 `core/kernel/otio-spine.mjs`、`core/kernel/film-ir.mjs` 与 `core/kernel/director-spec.mjs` 统一口径），保留 `S001`/`S01` 原样大小写主键（仅默认模块路径层映射小写），对齐 `render_tier` 与 `ref_class` 枚举。
- 收敛 OTIO `Clip.2` + `metadata["org.wonderx.beiming"]` 命名空间与 `audio_backfill` 同构契约（PR #385，`shot_id`、`measured_audio_ms`、`in_frame`、`out_frame`、`duration_frames`、`fps`），`backfillShotFramesFromAudioMs` 返回同构 `audio_backfill_otio_patch` 并严格 Fail-Closed 拒绝未知/非法 `shot_id` 及损坏元数据。
- 将 `--audio-first` 自动帧长回填接入 `beiming film build` 与 `engine.audio.voice` 主线（PR #385，新增 `tools/film/lib/audio-first.mjs` 纯 Node RIFF/WAVE 头实测毫秒探测 + BigInt 零漂移回填 + `timeline.otio` 侧车输出）；未开 `--audio-first` 保持原有静态超时退出 4 行为，开启后遇到缺失/0 字节/损坏/截断/0 时长或路径/符号链接逃逸 WAV 一律 Fail-Closed 报错退出；新增 `tests/film/audio-first.test.mjs` L2 负向与正向闭环验收测试。

### Changed

- **不兼容** `core/backends/angelo/`（PR #377，`item:1073`）：契约从 `angelo-job/0.1` 升到 `angelo-job/0.2`，首次接通真实 Angelo 3.3.2（GPL-3.0，只经子进程 CLI + JSON 隔离，仓内不含也不依赖其任何源码）。请求从「提示词 + 种子」改成 1 到 128 步的类型化工具调用 `steps`（只收无头会话放行的工具，脚本与引擎导出工具拒收），因为 Angelo 离线无头没有按提示词生成，文本提示词必须配大模型密钥或登录。版本下限改为 Angelo 3.x 且不低于 3.3.2、Blender 5.3.x 且不低于 5.3.1。`contract.mjs` 从 GLB 结构里算出包围盒（经节点层级变换到世界坐标）与骨骼数；`adapter.mjs` 新增 `angeloBin`，从启动器的版本输出取 Blender 版本、从同目录发布清单取 Angelo 版本，用安装目录自带的解释器以隔离模式跑无头入口，会话与导出分两个进程，摘要、字节数与结构都由本方读盘核对，不留被拒的资产，保留超时整棵进程树回收、规格目录与导出目标的符号链接防护、`env` 缺省继承与显式隔离；`handoff.mjs` 字段不变。0.1 从未接通真实 Angelo、没有外部调用方，直接换掉；对现有作品画面与混音无影响。

### Fixed

- 根治 Windows `env-smoke`「C 路线出正式版」192/192 帧后 300s 静默挂死（PR #384，`timeout.stalled`，`run 51966440687` 与 R1 `run 51974306165`）：实测 FFmpeg 8.1.3 在 stdin 管道写端被并发子进程继承导致 EOF 丢失时，即使带 `-frames:v` 仍会因 `libx264` lookahead（40 帧 > 24 帧/块）及 FFmpeg 8 `sch_stop()` 等待 `in#0` demuxer 退出而永久阻塞且不写 MP4 `moov`；同时收尾路径还存在子进程 `exit` 后 `close` 被继承句柄挂住、以及 `openFilm` 探测/重放浏览器启动与页面初始化无超时/中止守卫的隐患
- `engine/render/lib/chunks.mjs` 与 `engine/render/video.mjs`（PR #384）：在 Windows（`shouldSpoolChunkInput()`）上将每块（含 `planMode` 试渲 lane）帧缓冲落到 `workDir` 临时文件并关闭流后，再以 `stdio: ['ignore', 'ignore', 'inherit']`、`windowsHide: true` 与 `-i <spoolFile>` 启动 FFmpeg（彻底消除 stdin 管道句柄继承依赖，编码 MP4 与 QA 灰度流逐字节一致，清理时可靠移除临时缓冲）；保留 `-frames:v` 强约束块帧数，为块编码器新增 `exit` 后宽限关闭守卫（`waitProcessExit`），并在 `video.mjs` 合并分块与核对码流阶段输出客观阶段日志
- `engine/render/lib/ffmpeg.mjs` 与 `engine/render/README.md`（PR #384）：`run()` 增加 `windowsHide: true`、`exit` 后 `close` 宽限销毁通道结算、即时 `abort` 结算与可选超时（`timeout.ffmpeg` / `timeout.ffprobe`），`probe()` 与 `streamSignature()` 透传 `live` / 宽限 / 超时守卫并补齐错误码文档
- `engine/render/lib/gpu.mjs` 与 `engine/render/page.mjs`（PR #384）：`launchBrowser` 支持 `timeoutMs` / `signal`（迟到实例自动关闭，超时映射 `timeout.page`）；`openFilm` 用 `readyMs` + `signal` 守卫浏览器启动、页面初始化与 `READY` 后着色器补丁核对，防止并发第 5 路探测/重放浏览器（`openProbe`）在收尾前无界阻塞
- 升级 `tests/render/ffmpeg-stdin-eof-hardening.test.mjs`（PR #384）：覆盖真 FFmpeg 管道 vs 临时缓冲逐字节与 QA 遥测一致对照、Windows spool 模式 `stdin: 'ignore'` + 文件输入与异常清理负测、`ffmpeg.mjs` `exit`-后-`close`-挂起宽限/超时/中止负测、`launchBrowser`/`openFilm` 守卫契约与 `video.mjs` 阶段日志校验
- 修复 R3 实测三项回归与评审问题（PR #384）：（1）`tests/render/ffmpeg-stdin-eof-hardening.test.mjs` 小阈值真子进程超时用例按 `tests/ci/run-tests.test.mjs` 守卫标注 `// wall-clock: expect-timeout`；（2）根治 Windows `env-smoke`「A 路线出小画幅」`net::ERR_NO_BUFFER_SPACE`（`WSAENOBUFS 10055`）：`engine/render/lib/gpu.mjs` 在 `win32` 禁用 `TcpPortRandomizationWin` 并完整保留 Playwright 默认禁用的 15 项特性（防止覆盖），`engine/render/lib/chunks.mjs` 与 `video.mjs` 在 Windows 上串行冷启额外 worker 浏览器以消除环回连接风暴，`engine/render/lib/server.mjs` 延长 `keepAliveTimeout` 并在客户端提前断开时立即销毁 `ReadStream`；（3）响应 Codex P2（`#5061864254`），在 `engine/render/lib/chunks.mjs`（`estimateSpoolPeakBytes`）与 `engine/render/video.mjs`（`estimatePlanDiskBytes` / `assertPlanDiskSpace`）将 Windows spool 模式峰值并发临时帧缓冲（含 `tail` 重叠收尾）准确计入 `planMode()` 磁盘估算与 `1.5×` 空间不足拦截，并补齐单测与负测

## [2.2.2] - 2026-12-26

### Added

- 新增 `engine/audio/real-sfx/`（原作者：迪丽，Clean-Room MIT 重构自 real-sfx 工艺思路，PR #358，`item:2987`）：读 FilmIR / OTIO 事件与节拍时间线，从真实录音声效索引（`beiming audio sfx` 的 SQLite `items` 表或 JSON 夹具）确定性选录音并混音，带 `300Hz–3.5kHz` 旁白频谱闪避与对终混 WAV 和 AAC 编码后音轨的 `-14 ± 1 LUFS` / `≤ -1.0 dBTP` 门禁；同输入两次渲染的 WAV 与 `sfx-plan.json` 字节相同，任何一步不达标都不留产物。现有作品的画面与混音不变。
- 新增 `tools/eval/real-sfx-ab/run.py`：对照旧合成音效 / 无闪避混音与 real-sfx 的声画对齐、响度、真峰值、掩蔽冲突、SHA-256 与 0-GPL 扫描；没有音效库时用 `--synthetic-fixture` 自测。
- `real-sfx` 适配全库索引配本地局部缓存：候选里没落盘的条目跳过并记进 `skipped_missing`；条目许可走 `sfx_library.validate_license` 白名单；FilmIR 事件依赖与书写顺序无关；反相立体声不再绕过掩蔽检测；`--overwrite` 换入失败会把旧产物放回；旁白掩蔽检测窗不再向左越出活跃区，闪避最深可到带内静音（真人轻声尾音实测漏过 1 窗）。
- 新增动态音画质检门禁 B 期原语与按需单风格只读索引器（PR #345，`item:2809`）：新增 `packages/aesthetic-gates/motion-av-gate.mjs`（含独立 CLI）并在 `packages/aesthetic-gates/index.mjs` 导出 `AV_REVIEW_GATE_SCHEMA_VERSION`（`1.0.0`）、`MOTION_AV_GATE_EXIT_CODES`、`detectCadenceMismatch`、`detectRigidBoneDrift`、`compareTracks`、`validateAvReviewGateReport`（子帧率步进错配/快摇跳变、刚性骨骼漂移、三轨重叠回归对比与 fail-closed 报告校验），新增 `packages/aesthetic-gates/av-review-gate-report.schema.json`（Draft 2020-12，与 JS 校验器对齐）；新增 `packages/aesthetic-gates/style-index-cli.mjs`（含独立 CLI）导出 `STYLE_INDEX_EXIT_CODES`、`findStyles`、`showStyle`、`codeMapStyle`、`extractStyle`（Top-3 按需单风格渐进披露、Clean-Room 第三方排除与外部视频包硬拦截、防路径逃逸/符号链接及原子回滚提取）。对现有作品画面与混音无影响。
- 在 `package.json` `exports` 与发行包闭包中开放 9 个核心开源子路径模块（PR #361，`item:2576`）：暴露 `./core/comp/index.mjs`、`./core/kernel/index.mjs`、`./core/media/color/amf.mjs`、`./core/media/color/prelut-optics.mjs`、`./packages/aesthetic-gates/index.mjs`、`./packages/aesthetic-gates/gltf-gate.mjs`、`./packages/aesthetic-gates/exr-exposure-gate.mjs`、`./packages/aesthetic-gates/motion-av-gate.mjs`、`./packages/aesthetic-gates/style-index-cli.mjs`（并随包补齐 `core/comp/*`、`core/kernel/{director-spec,index,interp,otio-spine,rng}`、`core/media/color/*` 与 `packages/aesthetic-gates/*` 含 BVH Python 脚本的 pack closure）；`tools/pack-files.mjs` 新增 `loadOptionalPackages` 支持读取 `tools/pack-files.extra.json` 的 `optionalPackages`（登记 `manifold-3d` 为 `try/catch` 可选探测且缺失时回退内置校验），`tools/smoke-packed-packages.mjs` 通过 `ALLOWED_RUNTIME_SPEC_FILES` 放行 `core/kernel/director-spec.{mjs,schema.json}` 运行时文件，并补齐 `tests/offscreen/work-root-and-exports.test.mjs`、`tests/tools/pack-files.test.mjs`、`tests/tools/smoke-packed-packages.test.mjs` 回归断言。对现有作品画面与混音无影响。
- 新增 `core/backends/angelo/`（PR #368，`item:1073`）：Angelo 2.4.0（GPL-3.0，钉在 Blender 5.3.1）接入北冥上游 3D/二次元资产工厂的最小闭环骨架，只经子进程 CLI + JSON（`angelo --version`、`angelo --file <spec> --out <assetRoot>`）做进程外隔离，仓内不含也不依赖其任何源码。`contract.mjs` 定义并校验 `angelo-job/0.1` 请求与响应（严格键集合、版本探针、GLB 2.0 结构检查），`adapter.mjs` 封装子进程调用并做超时终止、非零退出码与 stderr 尾巴、路径白名单（词法穿越与符号链接逃逸）、大小、SHA-256 逐项核对，`handoff.mjs` 把核对过的 `.glb` 封成 `angelo-handoff/0.1` 交接对象（`asset:angelo-<名字>@1` 引用可直接交给 Blender 帧源的 `startSource({ assets })` 与 beiming-page 镜头输入的 `assets`）。尚未接通真实 Angelo，对现有作品画面与混音无影响。
- paint 受控精化闭环（PR #375，`item:3315`）：`tools/paint/cli.mjs` 由写死 maxRetries: 0（单趟）补齐受控有限轮次自动精化编排；默认不传 `--max-retries` / `--max-rounds` 仍严格单趟 0，100% 兼容旧调用；开启时推荐上限 2、硬封顶 3，负数/非整数/NaN/超 3 一律 fail-closed 拒绝（两别名给不同值同样拒绝）。
- 防塌缩四铁律：带外 bestVerifiedArtifact 水位线（每轮按确定性硬门禁指标持久化最佳产物字节、整轮视角 PNG 与会话元数据，退步轮自动回滚，续跑恢复持久化快照）；Δ<=0 立即早停（non_positive_delta / regression_rolled_back）且到硬上限立即 max_rounds_reached 止损；VLM advisory 永不可推翻失败的硬物理门禁（强推 PASS 仍判失败并留痕 advisoryRejected）；故障归因路由区分 ir_or_param_error（溢色雕刻为主 → 参数/IR 热更）与 render_drift（渲染漂移 → 单镜头局部重渲）。
- 轮次轨迹（指标/Δ/归因/修复通道/stopReason/rolledBack）写入 projection.json 的 refinement 字段随记录交给机器 QA；回滚时公开返回值摘要与 projection.json 完全同源于最佳快照；projection.json 既有公开字段不变（version 仍为 1）。
- 新增 `tests/paint/refinement-loop.test.mjs` 7 条必红路径负测（默认单趟兼容 / 改善收敛 / 达硬上限止损 / Δ==0 与 Δ<0 早停回滚 / 非法上限 fail-closed / advisory 防推翻 / 故障归因路由），含持久化水位线续跑回滚回归；fs 用例临时目录清理统一走 `fsRetryRm`。
- 新增纯 MIT 轻量 CPU `libvmaf` 检查模块（PR #376，`item:3315`）：新增 `tools/qa/lib/vmaf.mjs` 与 `tools/qa/checks/vmaf.mjs`，并在 `tools/qa/cli.mjs` 接入独立 `vmaf` 子命令：覆盖 `VMAF-NEG`、`CAMBI` 色带断层与 `CIEDE2000` 色偏检测，支持 `n_threads` 多线程与默认 `n_subsample=2` 隔帧加速，缺 `vmaf`/`libvmaf` 环境时显式返回 `skipped` / `passed: null` 严守防假绿。

### Changed

- 调整 CI 流水线（PR #363）：`env-smoke` 固定运行 Linux 与 Windows 两路，不再在流水线排队等待 macOS 运行器；发版前由维护者在 Apple 芯片 Mac 上实测 `node tools/smoke-packed-packages.mjs --install` 并将结果填入 Release PR 的「Mac 实测」小节（保留 `build-r3d` 在 macOS 构建预编译原生运行时）。同步清理相关 macOS 分流脚本与守卫测试；不影响装包后的运行行为与作品画面。

### Fixed

- 加固 `core/jobs/win32-reaper.mjs` 的 Windows 收割器快照与终止校验（PR #359，`item:3010`；失败关闭：`Process32FirstW` 失败、空快照或缺失自身进程号返回退出码 `3`；`OpenProcess` 非 `ERROR_INVALID_PARAMETER` 失败、`GetProcessTimes` / `TerminateProcess` 失败或 `WaitForSingleObject` 未确认退出返回退出码 `4`，使上层可退回 PowerShell 后备路径而不再静默误报成功），并补充 `beiming/jobs/sandbox.test.mjs` 的失败关闭契约断言与 `A13-31c` 诊断信息。对作品画面无影响。
- 修复 `core/backends/blender-worker.mjs` 在请求 AOV 层（`depth`/`normal`/`objectId`）缺失或参数非法时静默跳过的问题（PR #355，`item:2817` E-P1-5）：`opts.aov` 非数组或包含不支持的层名时直接 fail-closed 返回 `INVALID_VALUE`，渲染完成后若缺失任一请求的 AOV 层不再跳过，而是 fail-closed 返回 `INVALID_VALUE` 并列出缺失层名；补充 `core/backends/blender-pathtrace-bridge.test.mjs` 回归单测。**行为变化**：此前依赖静默跳过未知/缺失 AOV 层的调用现在会被明确拒收；对正常合规作品的画面与混音无影响。
- 修复 `packages/aesthetic-gates/motion-av-gate.mjs` 对数组轨迹重复帧号与相邻帧混合节奏证据静默放行的问题（PR #356，PR #345 P2-1/P2-2）：新增错误码 `E_DUPLICATE_FRAME_INDEX` 与 `E_INCOMPARABLE_CADENCE_EVIDENCE`；`compareTracks` 经 `toTrackMap` 拒绝重复帧号（含 `'1'` 与 `1` 归一化冲突），杜绝 `Map` 后值覆盖前值；`detectCadenceMismatch` 要求相邻帧对具备同源可比证据（双端 `poseHash` 或当前帧合法 `deltaMagnitude`），防止混合证据误判为变化帧放行 `PASS`；补充 `packages/aesthetic-gates/motion-av-gate.test.mjs` 回归单测。**行为变化**：含重复帧号轨迹或不可比节奏证据的输入现在严格 fail-closed 拒收；对现有作品画面与混音无影响。
- 修复交付色彩标签一致性、OTIO 音轨 diff 指纹与 Windows 临时文件原子替换（PR #350，`item:2817` E-P1-3/4/6）：`engine/render/native.mjs` 补传 `color_transfer`，`engine/native/delivery.mjs` 的 `colorFilter` 将其纳入 BT.709/tv 判定并在 `webArgs` 滤镜链恒定钉住 `setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv` 四标；`core/kernel/otio-spine.mjs` 的 `diffOtioTimeline` 将 Audio/Aux 轨 `source_range`（原始有理值，不做帧取整）与 `metadata` 纳入 `auxLayout` 指纹，变更即置 `globalChanged=true`；`core/foundation/atomic-fs.mjs` 抽出 Windows 瞬态 rename 重试原语（后续在 PR #372 收敛至 `fsRetryRename` / `fsRetryRenameSync`），`engine/render/daemon.mjs`、`engine/offscreen/daemon.mjs` 与 `core/foundation/cli.mjs` 统一复用且在失败路径显式输出告警（JSON 信封附带 manifest warnings）。对正常合规作品的画面与混音无影响。
- 修复装包冒烟（`tools/smoke-packed-packages.mjs`）拉取共享图直连 `raw.githubusercontent.com` 超时（PR #365，`item:3088`）：`tools/plates/fetch.mjs` 新增受控镜像覆盖 `BEIMING_PLATES_MIRROR`（仅允许 `https` 或本机回环 `http`、禁凭据/查询串/片段、禁重定向逃逸、校验路径穿越与符号链接逃逸、严格核对登记 SHA-256 且失败不回落公网），`installSmoke` 改为启动仅绑定 `127.0.0.1` 的临时共享图镜像并在 `try/finally` 中释放句柄；默认 npm 用户拉取行为不变。
- 修复 D 路线（北冥光追）新建的作品左上角只有一块方格牌子、没有片名的问题（PR #366）：现在画面上是能读的真字，和 `film.json` 的 `title` 一致，汉字、字母、数字、「·」都在同一条基线上，太长就整行缩小。改了片名重新出片，画面跟着变。字体写在 `film.json` 的 `fonts` 里（默认 Noto Sans SC，字重 600），每个做片文件夹第一次先运行 `beiming fonts fetch --only noto-sans-sc`（约 18 MB）；没取过字体，或片名里有字体没有的字，开渲之前就会停下来说明。直接运行 `engine/pathtrace/bundle.mjs` 打包脚本时用 `--font` 给字体文件。
- D 路线的质检不再只信作品自己报的文字：`texts.glyphs` 会拿成片画面和同一款字体画的字形逐字比，报了片名、画面上却没有，或者画的是别的字，都不通过（长得很像的错字，例如「果」画成「杲」，不是每次都认得出，片名太长、字高不到 20 像素时漏得最多，要自己看成片）；机器拿不准的不拦，终端会点名是哪几个字、哪一帧。用 2.2.2 及更早的模版建的 D 作品，重新出片画面不变，但这一项会不通过，因为牌子上本来就没有字（`beiming film check` 会先提醒）；照 `routes/d-pathtrace/README.md`「给旧作品补片名」补上，或让 `textsAt` 不再报片名。超过 12 个字的片名在默认 1.5 秒的镜头里读不完，质检会照实报，把那个镜头放长即可。
- 几份说明写正式版要先有批准记录，和实际不符，已一起改正（四条路线共用的说明、A、C、D 路线手册和模版说明、审片规矩、导演方法、生产流程表）：默认直接出片、跑机器质检；要逐步请人审片，加 `--delivery-mode review`。A、D 路线取字体的说明也写清了：每个做片文件夹各取一次。
- 另外几处和实际不符的说明也改了：D 路线只改一个镜头的场景代码，全片都会重渲，不是只渲那个镜头；`beiming film stills` 不给帧号时每个镜头出一张关键帧，C、D 模版是一张和两张，不是三张；生产流程表（`docs/creative-review/SOP.md`）里过时的命令换成现在能用的，补上 D 路线，并写清正式版出完以后，只重做封装、只复查质检各用哪条命令，作品的状态会不会变。
- 修复 D 路线（北冥光追）只改一个镜头的采样数（`film.json` 的 `pathtrace.shotSpp`）也会全片重渲（PR #366）：现在只重渲改了的镜头，其他镜头直接用上次渲好的帧，画面不变。场景代码或 `film.json` 的其他内容改了，仍会全片重渲；场景代码自己读了的采样数改了，也仍会全片重渲。用旧版本出过片的作品，升级后第一次出片要全片重渲一次，画面不变，之后才开始省。几万帧的长片，每次开始渲染前会多花一两分钟。
- 修复没装英伟达驱动的电脑上 B 路线终渲记不下显卡（`engine/render/native.mjs`，PR #366）：找不到 `nvidia-smi` 时直接放弃，没再问系统，AMD、Intel 显卡的正式版因此在 `run.json` 里被记成 `blocked`、不能交付。现在会接着问系统；Windows 上只记插在主板上的显卡，不记远程控制软件装的虚拟显示器。对画面无影响。
- 修复 `check` 作业冷下载 `noto-serif-cjk-sc` 无缓存且备用源 `cdn.statically.io` 不稳定导致误红（PR #367，`item:3044`）：`.github/workflows/ci.yml` 的 `check` 作业补齐按 `fonts/fonts.lock.json` 哈希精确键控的独立 `.cache/fonts` 缓存（键 `fonts-wonderx-${{ hashFiles('fonts/fonts.lock.json') }}`，避免 `check` 仅拉取 4/9 字体污染 `render` 全量 9 字体不可变缓存，保留 `subset.mjs` 与 SHA-256 核对、零重试、不放宽超时）；`fonts/fonts.lock.json` 将 `noto-serif-cjk-sc` 备用镜像替换为实测可达且严格校验 SHA-256 的 `mirror.math.princeton.edu`（`cdn.jsdelivr.net` 因 20 MB 单文件限制返回 403），`tools/fonts/lock.mjs` 禁止再次登记 `cdn.statically.io`。
- 补齐两条确定性必红发版防漏门禁（PR #370，`item:2863`）：`tests/ci/changelog.mjs check-pr`（接入 `ci.yml` `check` 作业，改动运行时/代码却未新增合规 `changelog.d/<name>.<type>.md` 片段即退出 4，显式豁免 `release/v*` 分支与纯文档/纯测试/纯 changelog 白名单）与 `tests/ci/changelog.mjs check-release`（接入 `release.yml` `guard` 与 `prepare-pr`，按 `git log <prev-tag>..<head>` 自动核对非 `release:` 提交标题中的每个 `(#NNN)` 均出现在对应版本 `CHANGELOG.md` 段落中，缺漏即退出 4），并同步更新 `AGENTS.md` 红线说明与独立负向单测 `tests/ci/changelog-gates.test.mjs`。对作品画面与混音无影响。
- 修复 `core/backends/angelo/adapter.mjs`（PR #371，`item:1073` 合后补修）：默认 `env` 改为 `undefined`（对齐 `core/backends/ipc-jsonl.mjs`），调用方省略 `env` 时向子进程透传 `undefined` 以继承宿主完整 `process.env`（含 `PATH`/`SystemRoot`/`HOME`），显式传入对象时仍隔离覆盖；`writeSpec` 改为 `try/finally` 先关闭 `FileHandle` 再清理临时文件，防止 POSIX fd 泄漏与 Windows `EBUSY`；`verifyAsset` 显式校验 `stat.isFile()`，导出路径指向同名目录时 Fail-Closed 抛 `INVALID_ANGELO_OUTPUT` 而非裸 `EISDIR`。对现有作品画面与混音无影响。
- 收敛 Windows 瞬态文件操作退避原语至 `core/foundation/atomic-fs.mjs`（PR #372，新增 `fsRetryRename` / `fsRetryRenameSync` / `fsRetryRm` / `fsRetryRmSync`，仅 `win32` 且命中 `EPERM`/`EBUSY`/`EACCES`（递归删除含 `ENOTEMPTY`）时有界指数退避，其余错误与非 `win32` 零重试 fail-closed）；异步原语默认用 `timers/promises` 的 `sleep` 做真实非阻塞退避；同步原语不内置阻塞等待（守 INV-05 / REL-02），必须显式注入 `sleepSync`，缺省或非函数时入口即抛 `TypeError`，挡住「忘传 sleeper → 0ms 空转耗尽重试」的静默回归；退避序列的 `maxRetries` 独立默认，只传 `baseDelayMs` / `maxDelayMs` 时也按传入上限生成；`tests/ci/helpers.mjs` 的 `removeTempDir` 统一委托复用并在测试侧自带同步 sleeper；修复 7 处时序/竞态测试（含 `bake.test.mjs` 的 POSIX 零重试与 `ENOTEMPTY`/`maxRetries` 透传、mock.timers 确定性屏障），测试清理点改用非阻塞 `fsRetryRm`。对成片画面与混音无影响。
- 新增 `core.timing-fs-hygiene` 治理规则（PR #373，基于 `acorn` AST 解析与 `fs.realpathSync` fail-closed 遍历）与只减不增棘轮基线 `tests/governance/timing-fs-baseline.json`，拦截测试文件新增裸定时器/墙钟差值与源码新增裸 `rename`/`rm` 调用；覆盖 R3 全部 4 组负样本（接收者链/解构与 `finally` 重置、控制语句与块后接正则字面量、`_`/`$` 别名导入与可选链、多跳符号链接逃逸与循环/悬空/不可读目录）及缺失/损坏/重复键基线、语法错误与 0 样本 fail-closed 防护（Refs item:3117）。

### Security

- 加固 `packages/beiming-3d-gate/webgpu-gate.mjs`（PR #357，`item:2964`）：`parseUrl` 默认 fail-closed 拦截 userinfo、私网/CGNAT/链路本地/云元数据/多播/保留 IP 与 IPv4-mapped IPv6 及内网主机名（保留标准回环 `127.0.0.1`、`localhost`、`[::1]`）；Chromium `--no-sandbox` 改为仅容器环境或显式 `BEIMING_CHROMIUM_NO_SANDBOX=1` 时启用；`camera_presets` 改为导航后单次应用；补充非 Linux POSIX `ps` 错误路径单测；MCP 暴露并严格校验 `max_frame_p95_ms`；子包 `package.json` `test` 脚本补齐 `test/*.test.mjs`。闭合 BE-PR334-P2-1..4，对作品画面无影响。

## [2.2.1] - 2026-12-24

### Added

- 新增无头 Blender BVH 多对象互穿门禁（PR #342）：新增 `packages/aesthetic-gates/bvh-sandbox.py`、`bvh-interpenetration-gate.py`、`bvh-gate.mjs` 并在 `packages/aesthetic-gates/index.mjs` 导出 `runBvhInterpenetrationGate`、`validateBvhReport`、`detectBlenderBinary`、`normalizeIgnorePairs`、`BvhGateError` 等契约，实现 Python 单一真源 L1 白名单沙箱（覆盖 `.blend`/`.gltf`/`.glb`/`.obj`/`.mtl` 防路径逃逸、序列文件逃逸与脚本驱动拦截）、跨平台进程子树看门狗与共面反向绕序实体外点互检。纯离线几何质检门禁，对现有作品画面与混音无影响。
- 补齐 DirectorSpec v2 与 Scripter.art PR #50 全量线协议对齐及 Fail-Closed 导入器（PR #346）：更新 `core/kernel/director-spec.schema.json` 与 `core/kernel/director-spec.mjs`（严格连续帧段不变量、字段冲突守卫、`hybrid_l1_ref`+`l3_hero` 强制以 `DIRECTORSPEC_L3_HERO_BLOCKED` 阻断、`symbolic_tts_anchors` 规范化 `shot_id`、`compileDirectorSpecToOTIO` 别名），并在 `core/api/director-spec-ingest.mjs`（经 `core/api/index.mjs` 导出 `INGEST_RECEIPT_VERSION`、`ingestDirectorSpec`）新增带 `outDir` 跨进程排他锁、软链/大小/FIFO 防护与原子回滚的导入工具。对现有作品画面与混音无影响。

### Fixed

- 修复纯 npm 安装 `beiming-engine-server`（无源码仓库检出）时离屏渲染无法读取包外作品目录及内部子路径未导出的问题（PR #343）：`engine/offscreen/{args,batch,cli,daemon}.mjs` 新增受控外部工作根目录（优先级 `--work-root` > `BEIMING_OFFSCREEN_WORK_ROOT` > `BEIMING_FILMS_ROOT` > 包根目录 `ROOT`），执行严格 `realpath` 与跨平台路径边界校验（防 `..`、前缀碰撞与软链逃逸），空环境变量视作未设置、非法 `--work-root` 以退出码 2（`usage.bad-work-root`）拒绝，并同步登记至 `core/foundation/config.mjs`、`tools/env/spec.json` 与 `docs/ENVIRONMENT.md`；同时在 `package.json` `exports` 补齐 `./core/backends/index.mjs`、`./core/api/server.mjs` 与 `./engine/offscreen/cli.mjs` 三个子路径导出，支持纯 npm 节点直接加载统一渲染后端、HTTP 服务与离屏入口。对现有作品画面与混音无影响。
- 修复 `beiming plates fetch` 不写 `--timeout` 时一张图都取不下来（超时被当成 0 秒）：现在默认每张 600 秒。`beiming plates check` 发现共享底板缺文件时，会提示用这条命令取回。
- 修复片名不全是汉字时的几处毛病。带间隔号「·」的片名，A 路线生成字体时、C 路线渲完质检时会失败：毛笔字体没有这个字，现在新建时画面上自动写成同形的「•」，`film.json` 的 `title` 不变。A 路线的字母、数字、小数点改为同在一条基线上、按各自的宽度排；B 路线的字母不再浮在汉字上方，空格不再丢失，下划线和片名一样宽。A、B 路线的片名太长时整体缩字号，不再压到主体（C 路线原来就会）。已经建好的 A、C 作品画面不变；已经建好的 B 作品重渲时，片名全是汉字的不变，带字母或空格的会按新的排法显示，下划线还是原来的长度（写在作品自己的 `film.tsx` 里，删掉 `rule` 里的 `width` 就和片名一样宽）。
- 修复人在做片目录的子文件夹里时，命令不认相对路径：在作品文件夹里写 `beiming film status .`、在 `films/` 里写 `my-film/` 或 `./my-film` 都按敲命令的位置找；`films/<名字>` 在哪个子文件夹里写都照旧。`--out`、`--run-dir` 这类输出位置也一样，不会再写到做片目录的根下。找不到作品时的提示也改成了实际的规则。审片时出处写成文件的，记录里只存相对路径，不带你电脑上的目录。
- 修复显卡选错时的提示：A、C 路线出图时原来只说“打开页面看控制台”，现在直接写明该改成什么；提示里的 `node tools/rtx/gpucheck.mjs` 也随 npm 包发了，在做片目录里就能跑，逐个后端对比并标出该用哪个。另有几处只给维护者用的脚本，提示里写明了要在引擎仓库里跑。
- 接入助手（MCP）的说明写清了作品模块要放在哪、成片存在哪。
- 修复 Python 音频响度、真峰值与母带链路对 `NaN`/`±Inf` 样本静默归零或放行的问题（PR #347，E-P0-1）：`engine/audio/meter.py` 新增单一权威 `_require_finite` 守卫并在 `meter.py`、`stream.py`、`mixing.py` 的计量、流式分块与母带入口及滤波/聚合输出侧复用（`kweight`、`true_peak`、`Loudness.feed`、`TruePeak.feed`、`measure`、`loudness_to`、`master_chain`；`bus_glue_compress` 保持既有 IEEE-754 传播契约）。**行为变化（agent 与脚本注意）**：含非有限采样点的音频输入或母带处理此前可能因比较/峰值语义静默报 `0.0` 或写入损坏 PCM，现在严格 Fail-Closed 抛出 `ValueError("non-finite audio sample")` 拒收；对正常有效音频的混音无影响。
- 根治 V4 `render()` 容器封装三重假成功（PR #348，E-P0-2）：`core/api/{mux-codec,stream-sink,verbs,run-pipeline}.mjs` 中，默认 `bt709` 交付强制执行 Full→TV 像素范围转换与 BT.709 矩阵转换并写齐 4 项编码器级 VUI 色彩标签；彻底移除缺少 H.264 编码器时的静默降级 `mpeg4`（改为 Fail-Closed 报 `ENV_FFMPEG_MISSING`）；落盘 `rename` 前以全异步 `ffprobe -count_frames` 与 `ffmpeg ebur128` 复测精确帧数、音轨存在性及编码后 AAC 响度/真峰值（违约抛 `VERIFY_DELIVERY`，音频流缺 `duration` 时按流时长→容器时长→`plan.output.frames/fps` 三级回退防止绕过 LUFS 门）；以 `apad + atrim` 替代裸 `-shortest` 防止短音轨截断视频帧，并在混音/母带前将超长音轨截断至目标采样数防止片外尾音拉偏交付段响度。**行为变化与成片封装影响**：此前依赖静默 `mpeg4` 降级、音画截断或编码后响度超标却被误判成功的出片现在会被明确拒收；V4 默认 BT.709 成片的色彩范围转换、音画帧数与交付段响度更准确。
- 修复 V4 渲染、封装、检视与后端全链路对非有限像素静默归零及线性 HDR 硬截断问题（PR #349，E-P0-3）：`core/kernel/spi.mjs`、`core/backends/{frame-packet.mjs,blender-worker.mjs,webgpu/backend.mjs}` 与 `core/api/{media-inspect.mjs,mux-codec.mjs}` 遇 `NaN`/`±Inf` 统一 Fail-Closed 抛 `VERIFY_PIXEL_NON_FINITE` 并强校像素视图类型、对齐、最小长度与维度（杜绝全 `NaN` 帧与黑帧被判一致）；scene-referred `linear-rec709` 浮点像素导出改用 `core/media/color/agx.mjs`（`agxEval`、`look: 'mhc'`、`encodeSrgb: true`）替代线性硬截断，并区分 `colorRef: 'display'` 避免 sRGB→`rgba16f` 二次 AgX。**行为变化与画面影响**：含非有限像素或非法视图的渲染帧现在直接拒收；V4 线性 HDR 导出链路的高光滚降改由 AgX 视图变换处理，保留高光层次不再硬截断成纯白，对既有 SDR 8-bit 作品与混音无影响。
- 修复 `engine/audio/qa.py` 与 `engine/audio/sync_kernel.py` 多处静默放行问题（PR #351，E-P1-1/E-P1-2）：对白与掩蔽门在取数前逐块校验整条分轨有限性、采样率与混音一致性、可解码性及 WAV RIFF `data` 块截短（异常一律判 `fail`，掩蔽门新增 `audio.stems=fail`，不再丢弃分轨或补零放行）；`sync_kernel.evaluate_sync` 对 `NaN`/`±Inf` 抛 `ValueError`、保留立体声维度、全静音/无有效特征/低相关峰由 `warn` 改为 `fail`、并用 1 秒宽窗识别窗外真实偏移如实上报；`_probe_video_fps` 在文件缺失或 `ffprobe` 失败/帧率非法时抛 `RuntimeError`，不再静默回退 `24.0` fps。**行为变化（agent 与脚本注意）**：此前因分轨异常、静音/失步或 `ffprobe` 失败被静默放行或仅报警告的音频与同步 QA 现在严格拒收，不改变合规作品的画面与混音。
- 修复 `core/api/director-spec-ingest.mjs` 在 Windows NTFS 并发回收过期输出目录锁时因 `delete-pending` 瞬态 `EPERM`/`EBUSY`/`EACCES` 引起的误报失败（PR #353）：仅在 `win32` 对瞬态锁竞争施加有界退避重试（软链/非普通文件及非 Windows 平台仍 0 重试立即 Fail-Closed）。对作品画面与混音无影响。
- 根治 Windows env-smoke C 路线 `timeout.stalled` 与 `unsettled top-level await`（PR #352）：软件渲染（SwiftShader/llvmpipe/WARP）下音频不再与逐帧渲染并行（`isSoftwareVideoRender` 排除 `parallelWhen`）且默认先串行完成，Python 音频子进程经 `audioPyEnv` 默认限制单线程 BLAS/OpenMP（`OMP_/OPENBLAS_/MKL_/NUMEXPR_NUM_THREADS=1`），消除低核 Windows CI 上音频与逐帧渲染争用导致 `engine.audio.qa` 被 180s 无输出看门狗判 `timeout.stalled`；`engine/render/{page,lib/command,lib/chunks}.mjs` 所有收尾限时期限改为保持 ref 并在 `.finally()` 立即清理的 `raceTimeout`，截图、GPU 探测与页面约定核对经统一 `guardFilmOp`/`guardFilmCapture` 守卫，根治 IPC stop 时 `Warning: Detected unsettled top-level await`（exit 13）。对既有合规作品的画面与混音无影响。

## [2.2.0] - 2026-12-23

### Added

- 新增 `tools/blender-farm/negative-gates.mjs` 7 类 Fail-Closed 负样本校验门禁（`O_NOFOLLOW` 与软链根安全收敛、确定性 `mustPass` 白名单、OpenEXR 3.4 `HTJ2K32` 32 行/块载荷校验与精确残留边界匹配）及配套回归单测，不影响现有出片流程与画面。
- 从 npm 装好 `beiming-engine-server` 就能做完整支片，不用再检出仓库：在放片子的文件夹里运行一次 `beiming setup`，引擎文件会放进来、依赖连到安装包，作品放在里面的 `films/`；之后 `beiming new`、`beiming film build`、`beiming film review`、`beiming film stats`、`beiming qa`、`beiming fonts fetch` 等做片命令在这个文件夹和它的子文件夹里都能用，四条路线都能新建（D 路线仍要自备渲染程序）。装了新版引擎后，下一条做片命令自动换掉引擎文件，`films/` 从不改动；自己改过的引擎文件先另存到 `engine-backup/`。本机装的比文件夹里的旧时会停下，说明两个版本号和两种办法。维护引擎用的 7 条命令仍只在引擎仓库里能用，敲了会说明替代办法。
- 新增 `beiming plates fetch`：模版用到的三张共享底板是保留权利的图，不随 npm 包发；这条命令按锁定的 sha256 从公开仓库取回，`beiming new` 会自动取这部作品用到的几张（要联网，取过就跳过）。
- `scripts/license-sbom-guard.mjs` 写入 8 颗永久禁商用/GPL/闭源黑名单（`ubisoft-chord`、`nvlabs-nvdiffrast`、`ic-light`、`supermat`、`materialanything`、`blendluxcore`、`gatling`、`amd-radeonprorendersdk`）及原始源码与跨行 `require`/`import` 扫描（Apache-2.0 核心 `LuxCore`/`pyluxcore` 保持放行）。
- 归一 5 模块通用契约与扩展钩子：`core/media/color/amf.mjs` 增加输入色彩分类与防假线性化校验、`core/media/color/prelut-optics.mjs` 增加阶段顺序常量与防原型污染参数合并器、`core/kernel/index.mjs` 导出 `otio-spine.mjs`、`packages/aesthetic-gates/gltf-gate.mjs` 支持可选 `maxWarnings` 阈值、`packages/aesthetic-gates/exr-exposure-gate.mjs` 增加阈值校验及 `denominator`/`nonFiniteCount` 输出并拦零像素，保持现有 API 向下兼容。

### Fixed

- 修复 2.1.1 的更新说明里写了、装好却用不了的做片功能：终渲摘要（`films/<名字>/review/runs/`）、`beiming film stats`、`beiming film review` 的 `--issues-file` 与 `--must-change`、上一版没有审片结论就不让重出终渲，这些在 2.1.1 的 npm 包里没有带上，敲 `beiming film` 会以退出码 3 拒绝；这一版起随包发。现在安装包检查会在干净目录里真打包、真安装、真做一支片，更新说明和随包手册里写了装好用不了的命令也会在合并前报错。
- 修复 B 路线新建作品后打印的出片命令绕过统一入口：原来直接跑底层渲染脚本，不留终渲摘要，也不检查上一版有没有审片结论；现在是 `beiming film build films/<名字>`。四条路线新建后打印的步骤都写成 `beiming …`；`beiming film new` 和 `beiming new` 打印同一套，A 路线不再漏掉取字体、做字体子集两步。
- 修复 B 路线用 `beiming film stills` 出关键帧时没有记下实际用的显卡，结尾会多报一条“运行记录不全”。
- 修复 `beiming film` 不认已经装好的 B 路线渲染程序：装 npm 包时自动装上的、或用 `beiming install r3d` 装的，现在都会自动找到，不用再设 `R3D_BIN`。
- 修复没有显卡的机器按手册设 `BEIMING_GPU=software-ok` 后 `beiming film` 的 build、animatic、stills、render、check 仍要求硬件显卡：现在没写 `--gpu` 时读这个环境变量，写了不认识的值以退出码 2 报错。
- 修复在仓库检出里用 `npm install -g beiming-engine-server` 装好的预编译原生运行时，出片前的预检被拒绝、报“发版清单中该平台的 SHA-256 尚未就绪（pending-ci）”的问题：发版只把校验值写进 npm 包和发布附件、不回写仓库，所以检出里的清单一直是待校验状态。现在检出清单缺少任一必需哈希（`binarySha256`/`bundleSha256`/`sdkSha256`/`themeSha256`）或为 `pending-ci` 时，绝不使用可写缓存目录里的 `.beiming-runtime.json` 作为期望哈希锚点，而是从缓存目录之外（含 Windows `LOCALAPPDATA` / `AppData\Local` 大小写与斜杠归一化及 `realpathSync.native` 8.3 展开）的受控已安装 `beiming-engine-server` 包内（经 `PATH` / `npm_config_prefix` / `node_modules` 定位，禁止符号链接与缓存目录逃逸）读取匹配 `version` 与 `sourceTree` 且四项 64 位 SHA-256 齐全的 `ready` 发版清单；若找不到匹配的外部不可变发版清单，则严格 Fail-Closed 拒绝。`engine/native/runtime.mjs` 与 `core/backends/r3d.mjs` 两处校验同步修改。对已出片作品的画面与混音无影响。
- 修复上一版终渲的机器 QA 没给出结论（QA 工具缺失、参数不匹配或没出报告）或运行记录不全时，作品从此再也不能终渲、补记结论也解不开的问题：这两种摘要照常读取，和机器 QA 没过的一版一样，重出前不需要另记结论。对作品画面与混音无影响。

## [2.1.1] - 2026-12-22

### Added

- 新增 `tools/blender-farm/stream-profile.mjs` 与 `tools/blender-farm/stream_pipeline.py`（挂载至 `tools/blender-farm/cli.mjs --profile streaming`），提供 Blender 5.2 HTJ2K32 流式单上下文 GPU OIDN + float32 OCIO 配置护栏、OpenEXR 3.4 规范校验与无死锁 FFmpeg 流式封装，默认 `heterogeneous` 路径完全兼容。
- `beiming film build --final` 每出一版终渲，在作品目录多写一份摘要 `films/<名字>/review/runs/<运行号>.json`：成片、网页版与联系表的文件名和 sha256、交付档位、机器 QA 结论与没过的检查项、用时、出片设备，不带本机路径、用户名、主机名与命令行。它和审片记录一样随作品提交（成片与 `out/` 照旧不提交），换一份检出、换一台机器都读得到；`beiming film qa` 补跑后按新结论重写；远程出片时它在信封 `outputs` 里（kind `final-summary`），跟着取回。不改变任何作品的画面与混音。
- 新增 `beiming film stats [目录] [--meta <分类表.json>]`（片型表，只读）：把一个目录下每部作品的终渲摘要与审片记录按片型汇总——片型是路线加作品站分类（`site/data/works-meta.json` 的 `family`，分类表里没有的归「未分类」并点名），每条路线一行小计、路线下每个分类各一行，给出作品数、终渲版数、机器 QA 通过版数、用户认可部数、打回条数与集中的层，以及「机器 QA 通过却被用户打回」的版本清单；只读入库的数据，审片记录算不算数与闸门同一口径，对仓库外放作品的目录同样能跑（相对路径按敲命令时所在的目录算）。
- `beiming film review reject|note` 新增 `--issues-file <文件.json>`（问题条目数组，记到哪一帧或帧段（可再写哪一镜）、十二层里的哪一层，格式同 `docs/creative-review/issue.schema.json`）与 `--must-change "<下次必须改什么>"`，和 `film.js review` 的同名参数是同一份校验；那次终渲的运行目录不在本机时，final 闸的记录按终渲摘要里的成片指纹绑定（这时用户的认可与打回要用 `--run` 写明是哪一版）；`--run` 写明的运行找不到时不写记录。
- 新增 `tools/lookdev-spectral/`：CC0-1.0 四栏许可 Fail-Closed 审计与 PBR 索引检索，以及合焦前景 Crop 高频频谱偏差评估（微距镜头禁止关景深凑指标，必过栏与参考栏分栏输出）；纯离线工具，对作品画面和混音没有影响。

### Changed

- 行为变化（agent 与脚本注意）：同一交付档位重出终渲（`beiming film build --final`，含不给帧段的 `render --final`）之前，上一版终渲若机器 QA 通过，必须先有一条看过那版成片的 final 审片记录，否则退出码 4（`contract.previous-final-unreviewed`）、不建运行目录，提示里写明是哪一版、用哪条命令补。任一种记录都算：agent 的 `beiming film review note final <作品> --run <运行号> --note "…"`、用户的 `review approve|reject final …`；上一版机器 QA 没过视为已有结论。这不是人工闸，默认的 automatic 模式照旧不需要用户原话；工作版、预演、帧段、换档位出片不受限，这条规则之前的旧终渲（没有摘要）不追究。`node engine/production/film.js gate <作品> final`（新增 `--profile <档位>`）和库函数 `assertFinalAllowed` / `filmStatus().canFinal` 按同一份判定，`beiming film status` 多列一行入库的最近一版终渲有没有结论，工作版出完的「下一步」在上一版没有结论时改为先记结论。对作品画面与混音无影响。

### Fixed

- 修复打回之后照意见改了镜头表（镜头改名、删镜头、缩短片长），那条带镜头或帧的打回记录被当成不合格、更早的认可或豁免重新生效：审片记录里的帧与镜头现在只在写记录时核对，读回时不再拿改过的镜头表去判。对作品画面与混音无影响。
- 修复终渲只因机器 QA 没过而失败、之后 `beiming film qa` 补跑通过时，那一版仍记为 `blocked`、不能记用户认可：现在记为 `passed`，终渲摘要同步。`beiming film status` 的「下一步」：最近一版被用户打回时改为照意见重出，请用户认可时带上版号；终渲机器 QA 没过的提示里，重跑命令补上 `--final`。对作品画面与混音无影响。
- 修复 B 路线原生运行时 `beiming-r3d` 任何作品都出不了片的问题：改名后 SDK 主包目录是 `packages/r3d/sdk/r3d`，但运行时打包时判断主包的两处（`packages/r3d/runtime/bundle/src/rewrite.rs`、`packages/r3d/engine/bundle/src/edit.rs`）还在认改名前的目录名，凡是 `import … from 'beiming-r3d'` 的作品（含 `routes/b-native/template`）都在打包阶段 `REFUSED`（`Could not resolve '../r3d/prelude'`），预检与 `runtime.mjs status` 却照常通过。两处改为认 `r3d`，`engine/native/runtime.lock.json` 与 `engine/native/runtime-release.json` 的 `sourceTree` 同步更新（需重新 `node engine/native/runtime.mjs build`，已发布的预编译归档要重发才会带上修复）。`engine/native/runtime.mjs` 的 `build`（发版打包 `tools/ci/package-native-release.mjs pack` 走同一函数）在装好之后新增一步：用装好的运行时给一条只引主包与子路径的最小片子真打一次包（不启动 GPU），打不出就撤回这次安装、恢复原来的目录（exit 1，`failure.runtime-bundle`），不再留下能报版本却出不了片的运行时。对已出片作品的画面与混音无影响。
- 修复 `.github/workflows/release.yml` 两项发版流水线可靠性与凭据最小暴露问题：`build-r3d` 作业为托管 `win32-x64` 运行器在检出前补齐 Windows Defender 实时扫描排除（覆盖工作区、`$env:RUNNER_TEMP` 与 npm/Bun/Cargo 缓存，对齐 `ci.yml` 的 `windows-paths-matrix`，消除 `MsMpEng.exe` 锁定暂存目录引发的 `EPERM` 风险并减少构建 I/O）；`guard` 作业 `preflight` 步骤的 Git `basic` 认证头改为 `::add-mask::` 脱敏并通过单命令作用域传参，不再 `export GIT_CONFIG_*` 暴露给后续子进程（BE-PR306-P2-1）。对作品画面与混音无影响。

## [2.1.0] - 2026-12-20

### Added

- 接通 `probe` 试渲的 WebGPU 像素与空间画面体检闭环：替换 `core/api/server.mjs` 的 `meta/0.1` 占位回执，复用 `beiming/host/page/measure.js` 与 `beiming/observe/query.mjs` 输出线性光亮度分位（`p1`/`p50`/`p99`）、高光溢出与暗部压死占比、动态范围档数及告警；在作品提供可选 `inspect(f)` 时启用 1/4 分辨率 ObjectID+Depth 辅助通道计算屏占、四边留白、出画/贴边、遮挡可见率（`visible`）、穿地/近裁几何探针及 0 额外 GPU pass 的主背线性亮度对比度（`fgBgLumaContrast`），并按异常严重度裁入 `<= 400 tokens` / `<= 1400 chars` 硬预算。仅返回 `{ render(f) }` 的旧作品与含 `Line`/`Points`/`Sprite` 的场景自动优雅降级，普通 `render` 零额外 AOV 开销，对既有作品画面与混音无影响。
- 新增 `beiming/calib/offscreen-adapter.mjs`，将 4 个公开校准场景（`hdr-post@1`、`studio-balls@1`、`boxes-explode@1`、`mech-head-proxy@1`）适配为画风无关的通用 WebGPU/TSL 离屏模块（含 `render`/`inspect`/`dispose`），并为 `engine/offscreen/film.mjs` 的 `film.work()` 补齐 `inspect(f)` 契约。
- 新增画风无关的 P0 五题通用微基线评测与防自嗨双轨计分工具（`evals/p0/` 与 `tools/eval/p0.mjs`，支持 `bank`/`check`/`probe`/`run`/`blind-pack`/`blind-score`/`rejects`）：轨道 A 统计 10 项规范机器缺陷清零率与过程指标（仅作地板闸门），轨道 B 生成零 arm 泄露的随机并排盲评 PNG（`A`/`B`）与密封密钥并执行反古德哈特相关性检查（`goodhart_warning`）。
- `beiming-engine-server` 主包内置随包 MIT 分发的无头三维建模引擎 beiming-for3D（WASM + CLI + MCP），新增随处可用子命令 `beiming for3d`（支持 `eval`、`spec`、`mcp` 等，按调用方工作目录执行，零 Rust 工具链依赖），同时移除根目录 `beiming-for3d` 的 `file:packages/for3d` 符号链依赖；`beiming mcp setup <claude|codex|cursor|gemini>` 同步一次性登记主引擎 `beiming`（`beiming mcp connect`）与建模 `beiming-for3d`（`beiming for3d mcp`）两条 MCP 连接。
- 新增 B 路线预编译原生运行时（`beiming-r3d`）自动安装器 `beiming install r3d`（`engine/native/install.mjs`）与非阻断 `postinstall` 钩子：按 `engine/native/runtime-release.json` 从 GitHub Releases、镜像（`BEIMING_R3D_MIRROR`）或离线归档（`--from`）拉取并校验四项 SHA-256（归档 / 可执行文件 / 动态库 / SDK 与主题）后原子落盘到默认缓存，支持 `.tar.zst`（Node >= 22.15 内置解压）与 `.tar.gz`/`.zip` 回退；装包态免配 `R3D_BIN` 自动发现已验证运行时并向 `beiming capabilities` 与渲染调度注册 `beiming-r3d` 后端（保留 `beiming-webgpu` 为默认首选项）；同步在 `core/foundation/config.mjs`、`tools/env/spec.json` 与 `docs/ENVIRONMENT.md` 登记 `BEIMING_R3D_MIRROR` 与 `BEIMING_SKIP_R3D_INSTALL`。
- 更新 `.github/workflows/release.yml` 并新增 `tools/ci/package-native-release.mjs`：发版流水线自动构建并烟测 beiming-for3D WASM，按 `packages/r3d` 源码树与清单自动判定并行编译三平台（`darwin-arm64` / `linux-x64` / `win32-x64`）`--profile dist` 预编译归档，汇总回写 `engine/native/runtime-release.json` 与 `SHA256SUMS`，并先建 Draft Release 上传资产转正式后再 `npm publish --provenance`（杜绝 `postinstall` 404 竞态）。
- 新增 A 档确定性校验原语包 `packages/aesthetic-gates/`（`@beiming/aesthetic-gates`，MIT，零 GPL 依赖），提供 Manifold 流形拓扑校验、glTF 2.0/GLB 结构校验与 32 位线性 EXR 曝光校验三项原语（P0-3A，拆自 #269）。
- 配套统一入口 `packages/aesthetic-gates/index.mjs` 与单元及负向必红测试 `packages/aesthetic-gates/gates.test.mjs`，不改变现有渲染画面、混音或公开接口。
- 新增许可证 SBOM 红灯门禁（`deny.toml`、`scripts/license-sbom-guard.mjs`、`scripts/sbom/*.mjs`、`scripts/license-sbom-policy.json`、`.github/workflows/license-sbom-gate.yml`），拆分自 PR #269 并闭合符号链接遍历、软链清单绕过、未使用 `[patch.*]` 假绿与 `deny.toml` 全局 FSL/GPL 边界校验 4 项审查问题。

### Changed

- 将 `.github/workflows/release.yml` 改造为两段式 PR 发版（`mode: dry-run / prepare-pr / publish`）：彻底移除任何直推 `main` 提交，在 `guard` 阶段新增无密钥前置 Fail-Fast 门禁（分支、本地/远端标签冲突、`CHANGELOG.md` 切段与散落片段、5 项轻检查、更新说明长度与洁净工作区校验），将 `publish-release` 正式发布作业绑定至 `environment: production-release` 并在打标/建 Release/发包前校验环境密钥 `NPM_TOKEN`，同时保持 `release-dry-run` 与 `prepare-pr` 不挂审批环境；同步补强 `tests/ci/workflows.test.mjs` 正负向守卫单测与 `docs/RELEASING.md` 发版手册。对作品画面与 agent 运行时接口无影响。

### Fixed

- 修复 `tools/dstack-render.mjs` 派发前门禁超时后未等 POSIX 进程组清空即立即返回导致的后代存活竞态。`runGuardProcess` 现于超时或清理路径先置终止态（防止父进程 `close` 抢先覆盖超时结果），向进程组投递 `SIGKILL` 后复用 `core/foundation/proc.mjs` 的 `groupAlive` 有界轮询（上限 1s、间隔 10ms，并等待直接子进程 `exit`），确认组内进程及线程均已终止或仅剩 `Z`/`X` 态后再返回 `timeout.remote-guard`。对作品画面与接口无影响。
- 修复 `.github/workflows/release.yml` 中 `Swatinem/rust-cache` 对 `workspaces` 使用 `path.join` 导致传绝对路径 `${{ runner.temp }}/r3d-target` 时三平台 `target/` 缓存完全失效的根因（改为动态计算相对路径并升缓存前缀 `r3d-v2-`），并将 `beiming-r3d-bundle` 动态库预编译拆出主构建 60 分钟计时，使 `darwin-arm64` / `win32-x64` 在保留原有 90m/60m CI 超时规范下稳定通过。
- 修复 `.github/workflows/release.yml` 三平台原生运行时 `dist` 构建在 `darwin-arm64` 与 `win32-x64` 触发 60 分钟超时（exit 124）的根因：通过 step 级 `CARGO_PROFILE_{DIST,RELEASE}_DEBUG=0` 与 `STRIP=none` 关闭发布归档本就会剥离/删除的 `line-tables-only` DWARF/PDB 调试信息生成（消除 ThinLTO 调试元数据膨胀、macOS `dsymutil` ~5 分钟与 Windows MSVC `/DEBUG` PDB 链接耗时，并防止 rustc 自剥离破坏 macOS `allow-jit` 签名），同时拆出 `beiming-r3d-cli --lib` 预编译并将缓存前缀升至 `r3d-v3-` 避免命中旧 `r3d-v2-` 含调试信息缓存。
- 修复 `tools/ci/package-native-release.mjs` 打包 `beiming-r3d` 预编译运行时归档时未裁剪 `sdk/**/node_modules/.bin` 导致 macOS/Linux 归档携带 `bun install` 生成的 CLI 符号链接并被 `beiming install r3d`（`contract.archive-path`）拒收的问题：打包前递归裁剪所有 `node_modules/.bin` 目录并通过 `lstat` 校验暂存目录零符号链接（`contract.stage-symlink`），打包后直接调用 `engine/native/install.mjs` 的 `assertSafeTarFile`、`assertSafeTarZstFile`、`assertSafeTarGzFile` 与 `assertSafeZipFile` 自检所有产物归档。
- 修复 `packages/r3d/core/shape/src/kept.rs` 中 16 字节魔数常量长度回归（`b"beiming_r3d_tri1"`）与 `packages/r3d` 10 处 TypeScript 标识符命名回归，更新原生运行时源码树锁，并调整 `.github/workflows/release.yml` 让 `build-r3d (darwin-arm64)` 固定在托管 `macos-26` 上预暖 Rust 工具链与 Metal 组件完成三平台发版构建。
- 修复 Windows MSVC 下 `packages/r3d/engine/cli/build.rs` 链接参数 bin 名称回归（`beiming_r3d` → `beiming-r3d`），并为 `release.yml` 原生运行时构建启用 `cache-on-failure: true` 以在构建失败时保留 Rust 编译缓存。
- 修复 `core/foundation/sqlite-runtime.mjs` 中 `withSqliteBusyRetrySync` 与 `withSqliteTxSync` 仅凭硬编码 `< 1ms` 区分瞬时 `SQLITE_BUSY` 并在偶发调度抖动后将 `fastRetries` 归零的缺陷：改按本轮实际 `PRAGMA busy_timeout` 切片（`didConsumeBusySlice`，保留 15% 舍入容差）判定是否真消耗切片，测量起点移至设置 `PRAGMA` 之后，且不再因单次长停顿归零 `fastRetries`；`txBodyRetries` 同步改用 `didConsumeBusySlice` 判定退避，并补齐 Windows 调度抖动确定性回归单测。对画面与混音无影响。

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

[Unreleased]: https://github.com/zz8011/beiming-engine/compare/v2.6.0...HEAD
[2.6.0]: https://github.com/zz8011/beiming-engine/compare/v2.5.0...v2.6.0
[2.5.0]: https://github.com/zz8011/beiming-engine/compare/v2.4.0...v2.5.0
[2.4.0]: https://github.com/zz8011/beiming-engine/compare/v2.3.2...v2.4.0
[2.3.2]: https://github.com/zz8011/beiming-engine/compare/v2.3.1...v2.3.2
[2.3.1]: https://github.com/zz8011/beiming-engine/compare/v2.3.0...v2.3.1
[2.3.0]: https://github.com/zz8011/beiming-engine/compare/v2.2.2...v2.3.0
[2.2.2]: https://github.com/zz8011/beiming-engine/compare/v2.2.1...v2.2.2
[2.2.1]: https://github.com/zz8011/beiming-engine/compare/v2.2.0...v2.2.1
[2.2.0]: https://github.com/zz8011/beiming-engine/compare/v2.1.1...v2.2.0
[2.1.1]: https://github.com/zz8011/beiming-engine/compare/v2.1.0...v2.1.1
[2.1.0]: https://github.com/zz8011/beiming-engine/compare/v2.0.1...v2.1.0
[2.0.1]: https://github.com/zz8011/beiming-engine/compare/v2.0.0...v2.0.1
[2.0.0]: https://github.com/zz8011/beiming-engine/compare/v1.0...v2.0.0
[1.0.0]: https://github.com/cuiyucheng0104-afk/beiming-engine/releases/tag/v1.0
