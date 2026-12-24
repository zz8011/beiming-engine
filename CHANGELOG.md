# 更新日志

本文件记录北冥引擎每个版本的变更。格式遵循 [Keep a Changelog 1.1.0](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循 [语义化版本 2.0.0](https://semver.org/lang/zh-CN/)。分类标题沿用规范的英文关键字（Added、Changed、Deprecated、Removed、Fixed、Security），方便工具解析；条目用中文。

- 每个合入 main 的改动写一条：写清改了什么，以及对作品或 agent 有什么影响。只写已经合入的改动，不写计划。**不直接改本文件**，而是在 [changelog.d/](changelog.d/README.md) 新建一个 `<名字>.<分类>.md` 片段，避免并行 PR 都改同一处而冲突；发版时 `node tests/ci/changelog.mjs collect` 把片段并进下面的 [Unreleased]。
- 会改变《北冥》画面或混音的改动，条目里写明改了哪些镜头、是否只在 4K 生效；接口不兼容的改动在条目开头标「不兼容」。
- 发布由维护者手动触发 `.github/workflows/release.yml`：它跑整套 CI，用 `node tests/ci/changelog.mjs collect` 并入片段、`cut <版本>` 把 [Unreleased] 挪到新版本标题下，再用本文件的对应段落作 Release 说明。步骤见 [docs/RELEASING.md](docs/RELEASING.md)。
- 校验：`node tests/ci/changelog.mjs check`（一并校验 changelog.d/ 的片段），它也是 `node tools/check-all.mjs`（`npm run check`）的一步。

## [Unreleased]

## [2.2.2] - 2026-12-24

### Added

- 新增 `engine/audio/real-sfx/`（原作者：迪丽，Clean-Room MIT 重构自 real-sfx 工艺思路）：读 FilmIR / OTIO 事件与节拍时间线，从真实录音声效索引（`beiming audio sfx` 的 SQLite `items` 表或 JSON 夹具）确定性选录音并混音，带 `300Hz–3.5kHz` 旁白频谱闪避与对终混 WAV 和 AAC 编码后音轨的 `-14 ± 1 LUFS` / `≤ -1.0 dBTP` 门禁；同输入两次渲染的 WAV 与 `sfx-plan.json` 字节相同，任何一步不达标都不留产物。现有作品的画面与混音不变。
- 新增 `tools/eval/real-sfx-ab/run.py`：对照旧合成音效 / 无闪避混音与 real-sfx 的声画对齐、响度、真峰值、掩蔽冲突、SHA-256 与 0-GPL 扫描；没有音效库时用 `--synthetic-fixture` 自测。
- `real-sfx` 适配全库索引配本地局部缓存：候选里没落盘的条目跳过并记进 `skipped_missing`；条目许可走 `sfx_library.validate_license` 白名单；FilmIR 事件依赖与书写顺序无关；反相立体声不再绕过掩蔽检测；`--overwrite` 换入失败会把旧产物放回；旁白掩蔽检测窗不再向左越出活跃区，闪避最深可到带内静音（真人轻声尾音实测漏过 1 窗）。
- 新增动态音画质检门禁 B 期原语与按需单风格只读索引器（PR #345，`item:2809`）：新增 `packages/aesthetic-gates/motion-av-gate.mjs`（含独立 CLI）并在 `packages/aesthetic-gates/index.mjs` 导出 `AV_REVIEW_GATE_SCHEMA_VERSION`（`1.0.0`）、`MOTION_AV_GATE_EXIT_CODES`、`detectCadenceMismatch`、`detectRigidBoneDrift`、`compareTracks`、`validateAvReviewGateReport`（子帧率步进错配/快摇跳变、刚性骨骼漂移、三轨重叠回归对比与 fail-closed 报告校验），新增 `packages/aesthetic-gates/av-review-gate-report.schema.json`（Draft 2020-12，与 JS 校验器对齐）；新增 `packages/aesthetic-gates/style-index-cli.mjs`（含独立 CLI）导出 `STYLE_INDEX_EXIT_CODES`、`findStyles`、`showStyle`、`codeMapStyle`、`extractStyle`（Top-3 按需单风格渐进披露、Clean-Room 第三方排除与外部视频包硬拦截、防路径逃逸/符号链接及原子回滚提取）。对现有作品画面与混音无影响。
- 在 `package.json` `exports` 与发行包闭包中开放 9 个核心开源子路径模块（PR #361，`item:2576`）：暴露 `./core/comp/index.mjs`、`./core/kernel/index.mjs`、`./core/media/color/amf.mjs`、`./core/media/color/prelut-optics.mjs`、`./packages/aesthetic-gates/index.mjs`、`./packages/aesthetic-gates/gltf-gate.mjs`、`./packages/aesthetic-gates/exr-exposure-gate.mjs`、`./packages/aesthetic-gates/motion-av-gate.mjs`、`./packages/aesthetic-gates/style-index-cli.mjs`（并随包补齐 `core/comp/*`、`core/kernel/{director-spec,index,interp,otio-spine,rng}`、`core/media/color/*` 与 `packages/aesthetic-gates/*` 含 BVH Python 脚本的 pack closure）；`tools/pack-files.mjs` 新增 `loadOptionalPackages` 支持读取 `tools/pack-files.extra.json` 的 `optionalPackages`（登记 `manifold-3d` 为 `try/catch` 可选探测且缺失时回退内置校验），`tools/smoke-packed-packages.mjs` 通过 `ALLOWED_RUNTIME_SPEC_FILES` 放行 `core/kernel/director-spec.{mjs,schema.json}` 运行时文件，并补齐 `tests/offscreen/work-root-and-exports.test.mjs`、`tests/tools/pack-files.test.mjs`、`tests/tools/smoke-packed-packages.test.mjs` 回归断言。对现有作品画面与混音无影响。

### Fixed

- 加固 `core/jobs/win32-reaper.mjs` 的 Windows 收割器快照与终止校验（失败关闭：`Process32FirstW` 失败、空快照或缺失自身进程号返回退出码 `3`；`OpenProcess` 非 `ERROR_INVALID_PARAMETER` 失败、`GetProcessTimes` / `TerminateProcess` 失败或 `WaitForSingleObject` 未确认退出返回退出码 `4`，使上层可退回 PowerShell 后备路径而不再静默误报成功），并补充 `beiming/jobs/sandbox.test.mjs` 的失败关闭契约断言与 `A13-31c` 诊断信息。对作品画面无影响。
- 修复 `core/backends/blender-worker.mjs` 在请求 AOV 层（`depth`/`normal`/`objectId`）缺失或参数非法时静默跳过的问题（PR #355，`item:2817` E-P1-5）：`opts.aov` 非数组或包含不支持的层名时直接 fail-closed 返回 `INVALID_VALUE`，渲染完成后若缺失任一请求的 AOV 层不再跳过，而是 fail-closed 返回 `INVALID_VALUE` 并列出缺失层名；补充 `core/backends/blender-pathtrace-bridge.test.mjs` 回归单测。**行为变化**：此前依赖静默跳过未知/缺失 AOV 层的调用现在会被明确拒收；对正常合规作品的画面与混音无影响。
- 修复 `packages/aesthetic-gates/motion-av-gate.mjs` 对数组轨迹重复帧号与相邻帧混合节奏证据静默放行的问题（PR #356，PR #345 P2-1/P2-2）：新增错误码 `E_DUPLICATE_FRAME_INDEX` 与 `E_INCOMPARABLE_CADENCE_EVIDENCE`；`compareTracks` 经 `toTrackMap` 拒绝重复帧号（含 `'1'` 与 `1` 归一化冲突），杜绝 `Map` 后值覆盖前值；`detectCadenceMismatch` 要求相邻帧对具备同源可比证据（双端 `poseHash` 或当前帧合法 `deltaMagnitude`），防止混合证据误判为变化帧放行 `PASS`；补充 `packages/aesthetic-gates/motion-av-gate.test.mjs` 回归单测。**行为变化**：含重复帧号轨迹或不可比节奏证据的输入现在严格 fail-closed 拒收；对现有作品画面与混音无影响。

### Security

- 加固 `packages/beiming-3d-gate/webgpu-gate.mjs`：`parseUrl` 默认 fail-closed 拦截 userinfo、私网/CGNAT/链路本地/云元数据/多播/保留 IP 与 IPv4-mapped IPv6 及内网主机名（保留标准回环 `127.0.0.1`、`localhost`、`[::1]`）；Chromium `--no-sandbox` 改为仅容器环境或显式 `BEIMING_CHROMIUM_NO_SANDBOX=1` 时启用；`camera_presets` 改为导航后单次应用；补充非 Linux POSIX `ps` 错误路径单测；MCP 暴露并严格校验 `max_frame_p95_ms`；子包 `package.json` `test` 脚本补齐 `test/*.test.mjs`。闭合 BE-PR334-P2-1..4，对作品画面无影响。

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

[Unreleased]: https://github.com/zz8011/beiming-engine/compare/v2.2.2...HEAD
[2.2.2]: https://github.com/zz8011/beiming-engine/compare/v2.2.1...v2.2.2
[2.2.1]: https://github.com/zz8011/beiming-engine/compare/v2.2.0...v2.2.1
[2.2.0]: https://github.com/zz8011/beiming-engine/compare/v2.1.1...v2.2.0
[2.1.1]: https://github.com/zz8011/beiming-engine/compare/v2.1.0...v2.1.1
[2.1.0]: https://github.com/zz8011/beiming-engine/compare/v2.0.1...v2.1.0
[2.0.1]: https://github.com/zz8011/beiming-engine/compare/v2.0.0...v2.0.1
[2.0.0]: https://github.com/zz8011/beiming-engine/compare/v1.0...v2.0.0
[1.0.0]: https://github.com/cuiyucheng0104-afk/beiming-engine/releases/tag/v1.0
