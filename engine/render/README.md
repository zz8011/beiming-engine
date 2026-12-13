# engine/render · 页面渲染器 v2（规格）

读者｜写作品页面、调渲染命令、编排出片的人与 agent　状态｜生效（加固计划 P04 的 R1–R4）　命令约定｜[docs/CLI.md](../../docs/CLI.md)　测试｜`node tools/run-tests.mjs --only render`

把一个满足**页面约定**的网页（`films/<名字>/index.html`，或仓库根的《北冥》样片）在无头 Chrome 里逐帧渲染：静帧、整片、逐镜头缓存，再与混音封装成成片。A 路线（WebGL 三渲二）与 C 路线（代码动画）都用它；B 路线的原生渲染在 `native.mjs`（不归本规格）。

## 1. 命令

| 命令 | 做什么 | 例子 |
|---|---|---|
| `node engine/render/still.mjs` | 静帧：按秒（样张、联系表，默认 JPEG）或按整数帧（QA、金标准，默认无损 PNG） | `node engine/render/still.mjs films/x --frame 0,72,191 --out films/x/out/stills` |
| `node engine/render/video.mjs` | 整片或区间：逐帧无损截图 → 一次色彩换算 → H.264；不写 `--out` 时出到运行目录 | `node engine/render/video.mjs films/x --profile web-1080p24` |
| `node engine/render/shots.mjs` | 按 film.json 的镜头表逐镜头渲染并缓存，只重渲变了的镜头；`--out` 拼成一部 | `node engine/render/shots.mjs films/x --out films/x/out/cut.mp4` |
| `node engine/render/lib/mux.mjs` | 音画封装：响度线性归一、画面能拷贝就拷贝、写 AIGC 隐式标识（`mux.sh` 是调用它的兼容壳） | `node engine/render/lib/mux.mjs v.mp4 mix.wav out.mp4 --film films/x` |
| `node engine/render/serve.mjs` | 本地预览服务，只听 127.0.0.1（`npm run serve`；页面加 `?preview=1` 开带声分轨调片预览条，`--no-preview` 关闭） | `node engine/render/serve.mjs [--port 8080] [--root <目录>] [--no-preview] [--json]` |
| `node tools/rtx/gpucheck.mjs` | GPU 自检：逐个 ANGLE 后端看 WebGL 落在哪块 GPU（`npm run env:gpu`） | `node tools/rtx/gpucheck.mjs --json` |

所有命令都遵守 docs/CLI.md：`--help` 只打印用法（不开浏览器、不写文件）；不认识的选项退出 2 并给「是不是想写」；`--json` 时 stdout 只有一个信封对象（`{schemaVersion, ok, exitCode, command, error, outputs, runJson, warnings, data}`），日志全在 stderr；`--quiet` 关进度。完整选项看各命令的 `--help`。

先跑这几条：

```sh
node tools/rtx/gpucheck.mjs                                   # ★ 后端要落在硬件 GPU 上，否则按提示设 BEIMING_ANGLE
node engine/render/still.mjs films/x 0 1.5 2.9 --out films/x/out/stills   # 三张关键帧
node engine/render/video.mjs films/x --plan                   # 估算整片耗时与磁盘
node engine/render/video.mjs films/x                          # 出到 films/x/out/<运行号>/master.mp4
```

## 2. 页面约定 v1（附录 C5）

页面在置 `window.READY` 之前设好下面这些。渲染器打开页面后先核对，不合约定退出 4（错误码 `contract.*`），信息里点名是哪一条、收到的值是什么。

| 字段 | 要求 |
|---|---|
| `window.DUR` | 必选。片长（秒），有限正数；帧数 = `round(DUR × fps)`，要等于 film.json 的 `output.frameCount`（不等退出 4） |
| `window.render(t)` | 必选。把画面画到时刻 `t`（秒），可同步也可返回 Promise。**必须确定**：只依赖 `t`，任意帧可单独、乱序重渲。时间超采样（`--samples` 大于 1）时，渲染器调的是 `render(样本时刻, { frame: 输出帧号 })`（按帧取、出片帧率与页面帧率一致）或 `render(样本时刻, { start: 曝光起点秒 })`（按秒取静帧，或 `--any-fps` 下帧率不一致）：页面把整次曝光锁在这一帧 / 起点时刻所属的镜头，也就是同一时刻单样本会选中的那一镜，硬切前一帧的曝光才不会混进下一镜（`engine/stage/film.js` 已处理）；不认第二个参数的页面照旧。单样本只调 `render(t)`。**帧号镜头表按时刻四舍五入到帧选镜**（`f = round(t × fps)`，`f ≥ in` 起用这一镜）：整帧时刻上与按秒切一致，不落在整帧上的时刻（手写秒数取静帧、预览播放、`--any-fps` 换帧率出片）在切点前半帧内已归下一镜 |
| `window.READY` | 必选。贴图、字体、着色器都就绪后置 `true`；上限 180 秒（`--ready-timeout`），15 秒还没好先打印已看到的报错与没回来的请求 |
| `window.FPS` | 可选。页面按什么帧率量化一拍二 / 一拍三；不写按 24。与请求的帧率不同退出 4（`--any-fps` 放行并记警告）。**帧率自适应的页面**（跟着交付档位走，例如竖屏 30 fps）写 `window.FPS = window.__RENDER?.fps ?? 24`：只读 `__RENDER.fps` 而不声明 `window.FPS` 时，渲染器仍按 24 核对 |
| `window.TEXTS(t)` | 推荐。该时刻画面上的文字：`[{ text, box: [x, y, w, h], alpha, font }]`（画布像素、0–1 不透明度、CSS 字体串）。QA 用它查安全区、停留、对比度与缺字。旧写法 `{ id, text, x0, y0, x1, y1 }` 仍认，但会提示补 `alpha`、`font`；`still.mjs --texts` 逐张读回核对 |
| `window.EV`、`window.TIMELINE` | 可选。声画事件表 / 节拍表（`events.mjs` 导出） |
| `window.BEIMING_CONTRACT` | 可选，缺省 1；本渲染器只认 1 |
| `window.__RENDER` | 渲染器在页面脚本之前注入（只读）：`{ fps, width, height, profile, frameCount, contract }`；没请求帧率时 `fps` 为 `null`。页面要按交付档位的帧率量化时读 `__RENDER.fps`，并照上一行声明 `window.FPS` |

禁止：渲染路径里用 `Math.random`、`Date.now`、`performance.now`（计时除外）；渲染时读回 GPU 画布（会把画布从 GPU 光栅切到 CPU 光栅，破坏分段一致）；访问外网（默认拦截并判失败，`--allow-network` 放行并记进运行记录）。

判为致命、立即停下的页面问题：未捕获的异常、`render(t)` 抛错或返回 reject、页面崩溃、着色器编译失败（控制台 `Shader Error` / `VALIDATE_STATUS false`，three.js 的写法）、WebGL 上下文丢失（每个 WebGL 画布的 `webglcontextlost` 都被监测）、任何本地文件返回 ≥ 400 或请求失败（`--lenient-assets` 只放行非脚本类的 404）、单帧超过 60 秒（`--frame-timeout`）。

## 3. 帧、时间与区间

- 帧号是整数，`t = 帧号 / fps`。区间一律**含头不含尾**：`--frames 72:120` 是第 72–119 帧，共 48 帧。`still --frame N` 与 `video` 的第 N 帧是同一时刻、同一张截图（测试核对截图哈希相同）。
- 帧率的来源（先到先得）：`--fps` / `--profile` 的档位 / film.json 的 `output.fps` / 页面的 `window.FPS` / 24。显式写法互相冲突是用法错误（退出 2）。
- `--shot S2` 等于该镜头的 `--frames in:out`；镜头 `evaluation: "sequential"`（有状态、只能从头顺序渲）的只能整镜渲。

## 4. 输出位置与运行记录（附录 C4、C8）

- 写了 `--out`：成片就是它，运行记录是 `<输出>.run.json`。
- 不写 `--out`：作品出到 `films/<名字>/out/<运行号>/master.mp4`，《北冥》样片出到 `out/beiming/<运行号>/master.mp4`；运行记录是同目录的 `run.json`；成功后把运行号写进指针文件 `…/out/latest`（不用符号链接）。运行号 `YYYYMMDD-HHMMSS-<短提交>[-dirty]`。
- 出片编排（`tools/film`）有两种接法：不写 `--out`，由渲染器建运行目录，从 `--json` 信封的 `data.runId`、`data.runDir` 取位置；或者自己定运行目录，写 `--out <运行目录>/master.mp4 --web <运行目录>/web.mp4 --run-json <运行目录>/run.json`。
- 写盘一律先写临时名再改名：失败或被中断不留半成品；分段临时目录 `<输出目录>/.segs-*` 任何结局都删。拼接与封装的结果先写成**目标文件所在目录**里的 `.<名>.partial-<pid>.mp4` 再改名，所以 `--web`、镜头缓存的 `--out` 可以落在另一个卷上（另一个盘符、tmpfs）；这些半成品与 `mux` 的临时目录都登记在收尾里，收到 SIGINT / SIGTERM 也删。

页面出片链 `film build` 将采集结果写入运行目录的 `work/`。其中 `work/telemetry.json` 记录完整的逐帧截图 SHA-256，以及从**已编码母版**取得的亮度、帧差、静帧段和边缘统计。`work/texts.json`、`work/plates.json` 记录渲这一帧时的文字与面片。直接运行 `video.mjs` 时，用 `--qa-records <目录>` 启用采集，一个目录对应一次输出。页面与作品描述分目录时，`--qa-film <作品描述>` 指定采集阈值所用的文件，`film build` 会传入本次生效的描述。`qa report master.mp4` 优先读同级 `work/`，不为文字或底板重开页面，交付与同步检查仍读最终影音。单独检查可用 `qa texts --run-dir <运行目录>`、`qa plates --plates <记录>` 或 `qa visual <成片> --telemetry <记录>`。没有记录的旧片走原路径。三份页面渲染记录都带 `videoStreamSha256`，指向母版的第一个视频流，而非整个 MP4 文件：只替换音轨且 `-c:v copy` 仍可复用；画面重编码、换片，或在容器里添加显示矩阵（旋转、镜像）后不可复用。自动发现的画面遥测与被检视频的指纹或规格不符时，QA 告警并重新解码画面；显式指定的不合法遥测报用法错误。文字或底板记录不能用于另一份视频；纯离线、没有成片的目录只能检查记录本身及作品规格。

文字框和透明度逐帧保留。`texts.contrast` 为每条文字选取首次达到全片最高透明度的帧，比较该帧字形与背景的像素。文字随后变色，或背景在同一透明度下变化，都可能改变后续帧的可读性。没有渲染记录的页面仍按旧规则在并列峰值中取中间帧，同一作品两种检查方式的结论可能因此不同。

每个分片只在每条文字首次达到分片最高透明度的帧测量对比度，裁片包含字框及背景边距。透明度达到 1 时当场取样。峰值低于 1 时，渲染器在分片结束后用独立页面重访代表帧。分片完整落在标为 `absolute` 或 `baked` 的镜头内时可直接跳帧，顺序累积页则按当前 worker 的实际渲染顺序重放到代表帧，保留多次曝光的历史。因此 QA 阶段不重渲，不代表每部片的「渲染 + QA」总耗时都会降低；长镜头的文字峰值越靠后，渲染期需要重放的帧就越多。

运行记录每次都写，失败也写（开渲前先写一份占位，旧记录不会被误当成这次的结果）。主要字段：

| 字段 | 内容 |
|---|---|
| `status`、`stage` | 渲染器只写 `running`（`stage: rendered` 表示已出片、待 QA）或 `failed`；`passed` / `accepted` 由 QA 门与人工评审之后的出片编排改写 |
| `projectId`、`shotId`、`route`、`backend`、`runId` | film.json 的 id 与路线；整片 `shotId` 为 `film` |
| `sourceCommit`、`dirty`、`argv` | 提交号、是否有未提交改动、完整命令行（仓库内路径写相对路径） |
| `tools` | `node`、`playwright`、`three`、`browser`（实际浏览器版本）、`ffmpeg` |
| `actualDevice`、`actualGraphicsBackend`、`softwareFallback` | 实测的 GPU（UNMASKED_RENDERER）、`ANGLE <后端>`、是否落到软件渲染 |
| `output` | `{path, sha256, width, height, fps, frames, duration, codec, pixFmt, color}`，全部来自 ffprobe 实测 |
| `frameHashes` | 逐帧截图的 sha256 前 16 位（确定性核对、续跑与金标准用） |
| `timing` | `setupSeconds`、`renderSeconds`、`encodeSeconds`、`totalSeconds` |
| `inputs` | 页面实际加载过的本地文件数与内容指纹（`digest`）：换机复现时先比它；`missing` 列出读不到的文件 |
| `technicalAcceptance`、`creativeAcceptance` | 渲染器只写 `not-run` / `not-reviewed` |
| `error` | 失败时 `{code, message, hint, exitCode}` |
| `selfCheck` | 用作品描述包的校验器（`engine/production/film.js` 落地后用它，否则 `project.js` 的 `validateRenderResult`）自检的结果，只提示 |

## 5. 交付档位（附录 C7）

`--profile <档位>` 给出画幅与帧率；不写时读 film.json 的 `output.profile`。档位表的唯一来源是 `engine/production/profiles.json`，读取与 D07 兜底统一走 `engine/production/profiles.mjs`。新作品默认 `web-1080p24`；《北冥》样片用 `beiming-1040p24`（1920×1040）。`master-*` 档位默认用 crf 10 / slow 的高码率母版。

## 6. 编码链

1. 每帧 `render(t)` 之后用 CDP 截**无损 PNG**（`optimizeForSpeed`，与 Playwright 的 PNG 逐像素相同）。`--fast` 改用 JPEG q95（快约 2 倍、多一代有损，只用于预览）。
2. FFmpeg 只做**一次**显式色彩换算：sRGB → 有限范围 BT.709 yuv420p（`scale=out_range=limited:out_color_matrix=bt709:flags=accurate_rnd+full_chroma_int`），并用 `setparams` 加 `-colorspace/-color_primaries/-color_trc bt709 -color_range tv` 写明全部标记（只加输出参数时 FFmpeg 8 的原色与传递特性仍是 unknown）。中性灰 128 → Y 126、Cb/Cr 128，色卡按标记解码误差 ≤ 2 级。
3. 主输出 libx264 crf 14 / medium（档位可改）；`--web` 同一遍再出网页版（crf 20、码率上限 14M、2 秒关键帧、宽 > 1920 时缩到 1920）——母版与网页版各自只编一代。
4. 帧区间切成固定的块（`--chunk`，默认总帧 / 8、夹在 1–10 秒，按镜头边界切），几路浏览器取块，块拼接用 concat 复制、不重编码；拼接前核对每块的编码、像素格式、画幅、帧率、时间基与色彩标记相同。**块的边界与 `--workers` 无关，成片不随路数变**；同一提交、同一浏览器构建、同一 GPU 后端下逐字节可复现——前提是页面通过了确定性检查（`render(t)` 只依赖 `t`）。
5. 封装（`lib/mux.mjs`）：
   - 画面：`grain` 为 0 且输入已是完整标记的有限范围 BT.709（`video.mjs` 的产物）时视频轨**原样拷贝**，只编码音频；需要颗粒或输入标记不全时才换算并重编码一次。
   - 帧率与帧数：传了期望帧率（第 4 个参数或 `--fps`）或 `--frames` 而与输入不符，退出 4——不用 fps 滤镜“修正”（那会静默丢帧或重复帧）。
   - 响度：用 ebur128（BS.1770）实测积分响度，整段乘同一个线性增益到目标（默认 −14 LUFS，`--profile` / `--target-lufs` 可改），不压动态；编成 AAC 后真峰值仍高于上限 − 0.2 dB 时才在 4 倍过采样上限幅，再补回响度。最后核对 |I − 目标| ≤ 0.5 LU、真峰值 ≤ −1.0 dBTP，不达标退出 4。音频按画面时长补静音或截断，不丢末帧。无声片把音频写成 `-`。
   - AIGC 隐式标识（D11，[docs/rights/aigc.md](../../docs/rights/aigc.md)）：film.json 的 `aigc.contains` 为 true（`--film` 指定），或 `--aigc visual,voice,music` 时，用 `core/foundation/aigc.mjs` 的 `ffmpegMetadataArgs` 把 `AIGC{…}` 加人读说明写进 `comment`，`ProduceID` 是 `<作品>@<运行号>`。`video.mjs` / `shots.mjs` 出的无声片同样带上。

## 7. GPU、并发与共享工作站

- **ANGLE 后端**：`--angle` / `BEIMING_ANGLE` / 平台默认（macOS `metal`、Windows `vulkan`、Linux `default`）。先转小写再按平台校验：Mac 上写 `vulkan`、Windows 上写 `metal` 直接退出 2（以前会静默落到软件渲染）。`default` 表示不传 `--use-angle`。
- **GPU 策略**：`--gpu required`（默认）落到软件渲染（SwiftShader、llvmpipe、WARP）退出 3；`any` 放行并记警告；`software-ok` 明确要软件渲染（CI 冒烟、没有 GPU 的机器）。没写 `--gpu` 时读 `BEIMING_GPU`，写错同样退出 2。实测设备记进运行记录的 `actualDevice`、`softwareFallback`。
- **浏览器**：Playwright 自带、`package.json` 锁定的 chromium-headless-shell（`BEIMING_CHROME` 可换）。渲染器、`gpucheck.mjs` 与 `npm run env:doctor` 用同一个启动函数和同一组参数，所以自检看到的就是渲染时的 GPU。Windows Vulkan 下 `--settle auto` 会在截图前多等两帧（显示层残留的对策，`tests/render/fixtures/residue` 是回归页）。
- **输出锁**：`<输出>.lock`（记 pid 与心跳）。同一个输出第二次渲染退出 5；崩溃留下的锁按 pid 与心跳自动接管；读不出内容的锁（别人刚建出、还没写入）10 秒内也算有人持有。
- **渲染槽位**（可选）：设 `RENDER_SLOTS=N`（或 `--slots N`）时整台机器同时最多 N 个渲染，多出来的排队（`--no-wait` 直接退出 5，等超过 `--wait-timeout` 退出 124）。
- **共享 GPU 守卫**：有 `nvidia-smi` 的工作站开渲前采样，任一卡占用 > `BEIMING_GPU_BUSY_UTIL`（默认 10%）、空闲显存 < `BEIMING_GPU_MIN_FREE_MB`（默认 2048）或 ComfyUI 队列（`COMFY_URL`）有任务就等；从不终止别人的进程。`--no-guard` 关掉。

### 显卡秒的口径

全仓库只有这一处定义，代码在 `lib/usage.mjs`；出片管线（`beiming/api` 的帧源 render 调用）、逐帧渲染器（页面、离屏、原生、光追）与出片编排都按它计，作业系统的账本据此记 `gpuSeconds`。

- **从哪一刻到哪一刻**：每一路每一帧，从这一帧的页面质检初始化做完、开始渲（定位到这一时刻、画、时间超采样的各个子帧）起，到这一帧的像素读回主机内存那一刻止，单调时钟计。中途的页面质检采样与补丁守卫检查扣掉；读回之后的补丁检查、解码、哈希都不算。
  - **页面静帧（`still.mjs`）**：同 `video.mjs`，单路计每张从开始渲到像素读回主机内存（扣掉补丁守卫检查，不含写盘、哈希与 `--texts`）。
  - **离屏渲染器（`engine/offscreen/cli.mjs` 的 `render` / `stills` / `batch`）**：单设备队列流水线读回（`inflight` 多帧在途），同一路按「有帧在途」的活跃区间计，在途重叠不翻倍、在途归零后的编码与写盘空档不算；`yuv420p` 下 `stateKey` 复用的帧不计；`batch` 为每个任务独立计量并汇总，必须 `await` 全部异步 `dispose()` 清理完成并核验结果后才写定稿，任一清理失败标 `cleanup-failed` 并保留已完成帧的已核验小计（`partialCost` / `verified`）；一旦出现异步读回失败立即冻结计量、唤醒挂起的编码写入并停止继续提交新帧。`--usage <文件>` 在首次写盘前规范化路径（含解析悬空符号链接），且只允许新建非源码/非媒体路径或覆盖经校验确认为本引擎计量 JSON 记录的现有文件，指向源码（含间接依赖）、输出产物、事件文件、批次清单或任意非计量文件一律以退出码 2（`usage.usage-path-conflict`）拒绝且零写入。
  - **原生路线（B，`engine/render/native.mjs`）**：只认运行时自报的逐帧分段统计（`times.frames` × `times.ms_per_frame` 的 `wall - sink`，排除 `setup_s`、`finish_s`、`sound_s` 与编码 `sink`）；命中内部导出缓存报 0；即使运行时随后打印错误或非零退出，只要已报出完整逐帧统计也会独立保存已确认用量同时保留失败退出状态；`raea` 完成进入后续封装前即落盘 `final: false` 的已核验快照（`partialCost`），收到 SIGTERM 或跨平台 IPC `{ type: 'stop' }` 清理子进程后写 `final: true` 定稿。
  - **光追路线（D，`tools/film/lib/pathtrace-steps.mjs`）**：只计出片正帧（排除机器 QA 的去字对照帧 `hideTexts`），已完成的每帧取 `threert-render serve` 自报的 `trace_ms + readback_ms`（有辅助层时加 `aux_ms`），排除 `gpu_init_ms`、`script_ms`、`load_ms`、`bvh_ms`、`denoise_ms`、`post_ms`、`encode_ms` 与 FFmpeg 编码；单批某帧缺 `timings_ms` 或在途遇取消/超时绝不用墙钟虚计，仍保全同批其他已核验帧的小计（`verified`）并标缺口进待补账。
- **多路并行**：各路分别计、直接相加。4 路同时各渲 1 秒记 4 显卡秒；它是「占用显卡的工作量」，不是墙钟。累计总帧数或显卡秒超出安全有限范围时一律标 `usage-overflow` 进待补账。
- **被中断、单帧超时、失败时**：一收到停止、任一路首次单帧超时或渲染失败，所有路的计量同步冻结在这一刻：页面与离屏路线已读回的帧照上面算，正在渲的那一帧算到冻结那一刻（`renderedFrames` 只数读回完成的帧，清理期间不再计）；原生与光追路线无法精确拆分被强停的在途帧，绝不用墙钟估算在途帧，只保留已完成帧的已核验小计并标缺口进待补账。直接调用渲染器并带 `--json` 收到 SIGINT / SIGTERM（130 / 143）时，信号信封同样带回已定稿的 `data.cost` / `data.costGap` 与 `runJson`。
- **不算**：浏览器 / 运行时启动与页面加载、续跑复用的块与缓存命中的帧（这一轮没渲）、送编码器与编码、拼接、混音与封装、探测与机器 QA（含去字对照帧）。
- **写在哪**：`video.mjs` / `still.mjs` / `native.mjs` 写在各自运行记录的 `usage: { gpuSeconds, renderedFrames, final }`，离屏 `offscreen` 写在 `--usage <文件>`，光追写在 `work/pathtrace*.usage.json`。收到停止先同步写快照（`final: false`，只供事后核对），子进程与设备收尾完成再写定稿（`final: true`，先独占临时文件 `wx` 再原子改名）；读用量的一方只认定稿。当环境提供 `BEIMING_USAGE_RECEIPT` 时，渲染器与编排器还会向该固定大小回执文件原子写出最终用量（含多批次失败或未定稿时的 `partialCost` 与 `usageRecords`），避免海量 stdout 截断或工作树清理丢证据。出片编排信封的 `data.cost` 是同一口径的汇总（见 [tools/film](../../tools/film/README.md)「7. 退出码与 --json」）。
- **停止通知**：父进程经 IPC 发 `{ type: 'stop' }` 时，渲染器按 SIGTERM 收尾（冻结计量、关浏览器 / GPU 宿主 / 子进程、写定稿）并以 143 退出。Windows 上没有能让对方收尾的信号，出片编排一律先发这个通知、等渲染器自己退出，等不到再结束进程树。
- **拿不准的一律标不完整进待补账**：以下子模式无法确认真实显卡秒，定稿写 `unmetered`、信封省略 `data.cost` 并带 `data.costGap`（经远程工具派发时即使退出码 0 也标 `incomplete`、进待补账，绝不凑数或报假零）：
  - 常驻守护进程模式：`still.mjs --daemon`（`render-daemon`）、`offscreen` 接入守护进程（`offscreen-daemon`）；
  - 原生（B）运行时缺逐帧分段统计（仅报含编码的 `APPLIED` 摘要或草图帧无分段计时：`native-no-frame-timings`），或在 `raea` 渲染中途被中断 / 超时 / 崩溃（`native-interrupted-mid-render` / `native-timeout-mid-render` / `native-failed-mid-render`）；
  - 光追（D）运行时应答缺有效 `timings_ms.trace_ms`（`pathtrace-timings-missing`），或在单帧在途时被取消 / 超时（`pathtrace-inflight-unmetered`，保留已完成帧的已核验小计）；
  - 任何路线强杀后子进程树未确认退出（`exit-unconfirmed`）、未写出 `final: true` 定稿（`usage-not-final` / `usage-record-missing`）或数值累计溢出（`usage-overflow`）。
  哪些命令报用量只登记在 `tools/film/lib/session.mjs` 的 `METERED_COMMANDS` 一处（`build`、`animatic`、`stills`、`render`）；不渲帧的命令（`mix`、`assemble`、`qa`、`check` 等）既不带 `data.cost` 也不带 `data.costGap`。

## 8. 失败、信号与退出码

任何失败都停下其余各路，杀掉 FFmpeg、关掉浏览器、删掉临时目录、释放锁与槽位，写 `status: failed` 的运行记录，然后按下表退出——渲染错误 30 秒内退出（`tests/render/failure.test.mjs` 逐个夹具核对，含进程残留检查）。收到 SIGINT / SIGTERM 同样收尾，退出 130 / 143；SIGHUP 按 SIGTERM 处理；收尾时再按一次 Ctrl-C 立即退出。

| 码 | 含义 |
|---|---|
| 0 | 成功 |
| 1 | 运行失败：页面报错、render 抛错、着色器错误、上下文丢失、缺素材、FFmpeg 出错 |
| 2 | 用法错误：不认识的选项、取值不合法、找不到影片目录、ANGLE / GPU 策略写错 |
| 3 | 环境不合格：要求 GPU 却落到软件渲染、缺 FFmpeg / 浏览器、磁盘不够 |
| 4 | 契约不通过：页面约定、帧率 / 帧数、片段参数、响度 |
| 5 | 资源忙：输出锁、渲染槽位、共享 GPU、端口 |
| 124 | 超时：等 READY、单帧、排队 |
| 130 / 143 | 收到 SIGINT / SIGTERM（或 SIGHUP），已清理 |

## 9. 错误码

`--json` 信封与运行记录里的 `error.code` 是稳定标识，前缀决定退出码（`tools/lib/cli.mjs`）。编排器按退出码分支，按错误码细分；不要解析报错文字。`npm run check:repo` 的 `render.error-codes` 核对本表与代码一致。

| 错误码 | 退出码 | 什么时候 | 下一步 |
|---|---|---|---|
| `usage.unknown-option` | 2 | 不认识的选项（命令约定库） | 看「是不是想写」的提示与 `--help` |
| `usage.bad-value` | 2 | 取值不合法：`--size` 不是偶数、`--frames` 写反、数值不大于 0、`--range` 步长为 0 | 按提示改写法 |
| `usage.missing-value`、`usage.repeated-option`、`usage.extra-argument`、`usage.missing-argument` | 2 | 选项缺值、写了两次、多余或缺少位置参数（命令约定库） | 按提示改 |
| `usage.conflict` | 2 | 两处写法冲突：`--frames` 与 `--shot`、`--size` / `--fps` 与档位、位置参数与选项 | 只留一处 |
| `usage.duplicate` | 2 | still 的两个时刻 / 帧号会写到同一个文件 | 去掉重复 |
| `usage.film-not-found` | 2 | 影片目录不在仓库里或没有 index.html | 作品放在 `films/<名字>/` |
| `usage.film`、`usage.film-json` | 2 | 旧接口的用法错误；`mux --film` 读不了作品描述 | 按提示改 |
| `usage.frames-out-of-range` | 2 | 帧区间或帧号超出片长 | 整片是 `--frames 0:<帧数>` |
| `usage.angle` | 2 | ANGLE 后端不认识或不属于这个平台 | 跑 `node tools/rtx/gpucheck.mjs` 选后端 |
| `usage.gpu-policy` | 2 | `--gpu` / `BEIMING_GPU` 不是 required、any、software-ok | 改成三者之一 |
| `usage.profile-unknown` | 2 | 不认识的交付档位 | 提示里列出可用档位 |
| `usage.no-file` | 2 | 显式指定的 QA 档位表不存在 | 检查路径，或省略自定义档位表 |
| `usage.no-shots`、`usage.shot-unknown`、`usage.sequential-partial` | 2 | 没有镜头表、镜头 id 不存在、从 sequential 镜头中间起渲 | 按提示改 |
| `usage.input-missing` | 2 | 封装时找不到画面或声音文件 | 先出无声视频；无声片写 `-` |
| `env.software-gl` | 3 | `--gpu required` 却落到软件渲染 | 换 `BEIMING_ANGLE`，或明确用 `--gpu software-ok` |
| `env.webgl-unavailable` | 3 | 建不起 WebGL2 上下文 | 查显卡驱动，跑 gpucheck |
| `env.gpu-not-hardware` | 3 | gpucheck：渲染器会用的后端不是硬件 GPU | 按推荐设 `BEIMING_ANGLE` |
| `env.browser-launch` | 3 | 无头浏览器起不来 | `npm run setup` 装锁定的 headless shell |
| `env.playwright-missing` | 3 | 加载不了 playwright-core（没装 npm 依赖） | 在仓库根 `npm ci` |
| `env.ffmpeg-missing`、`env.ffprobe-missing`、`env.ffmpeg-encoder-missing`、`env.ffmpeg-spawn` | 3 | 找不到 FFmpeg / ffprobe、缺 libx264 或 aac、起不来；预检时 15 秒没有响应（`FFMPEG` 指向卡住的程序） | 装 FFmpeg ≥ 7，或设 `FFMPEG` / `FFPROBE` 为本机能直接运行的可执行文件 |
| `env.tool-missing` | 3 | 采集 QA 底板时启动不了 ffmpeg 或 ffprobe | 确认程序已安装，或用 `FFMPEG` / `FFPROBE` 指定完整路径 |
| `env.disk-insufficient` | 3 | `--plan` 估算磁盘不够 1.5 倍余量 | 换输出目录或清理磁盘 |
| `env.lock-io`、`env.listen` | 3 | 输出目录不可写；预览服务监听失败 | 查权限 |
| `contract.dur`、`contract.render`、`contract.fps`、`contract.texts`、`contract.version` | 4 | 页面约定不符（第 2 节） | 按报错改页面 |
| `contract.fps-mismatch` | 4 | 请求的帧率与页面帧率不同 | 去掉 `--fps`；或页面写 `window.FPS = window.__RENDER?.fps ?? 24`；或 `--any-fps` |
| `contract.frame-count` | 4 | 页面帧数与 film.json 不一致；块或拼接后的帧数不对 | 页面时长从 film.json 推出 |
| `contract.film-json`、`contract.film-shots` | 4 | film.json 不是合法 JSON、镜头表帧号不对 | 修好文件（档位表读不出时按 D07 兜底，并记一条警告） |
| `contract.concat-mismatch`、`contract.concat-empty` | 4 | 待拼接的片段参数不一致；区间为空 | 去掉 `--resume` 或加 `--force` 重渲 |
| `contract.input-fps-mismatch`、`contract.input-frames-mismatch`、`contract.input-vfr`、`contract.input-fps`、`contract.input-frames`、`contract.input-color`、`contract.no-video` | 4 | 封装的画面帧率 / 帧数 / 色彩不合规 | 按正确规格重渲画面 |
| `contract.audio-silent`、`contract.loudness-measure`、`contract.loudness`、`contract.output-frames` | 4 | 混音静音或测不出、成片响度不达标、成片帧数不对 | 回混音阶段留峰值余量 |
| `contract.probe`、`contract.decode` | 4 | 读不出媒体信息、解码失败 | 重新生成文件 |
| `busy.output-locked` | 5 | 同一输出正在被另一次渲染写 | 换 `--out` 或等它结束 |
| `busy.slots-full`、`busy.gpu`、`busy.port` | 5 | 渲染槽位满、共享 GPU 正忙（`--no-wait`）、端口被占 | 排队或换时段 / 端口 |
| `timeout.ready`、`timeout.frame`、`timeout.page` | 124 | 等 READY、单帧 render、打开页面超时 | 看报错；重场景调大 `--ready-timeout` / `--frame-timeout` |
| `timeout.slot`、`timeout.gpu-busy` | 124 | 排队等槽位 / 共享 GPU 超时 | 查卡住的渲染 |
| `failure.render-throw`、`failure.page-error`、`failure.page-crash` | 1 | render 抛错、页面未捕获异常、页面崩溃 | `still.mjs <目录> --frame <帧>` 单独复现 |
| `failure.shader-error`、`failure.context-lost` | 1 | 着色器编译失败、WebGL 上下文丢失 | 修 GLSL；减路数或尺寸，查共享 GPU |
| `failure.asset-missing`、`failure.asset-failed`、`failure.network-blocked` | 1 | 缺本地文件、读文件失败、页面访问外网 | 修路径、准备素材；确需联网加 `--allow-network` |
| `failure.ffmpeg`、`failure.ffmpeg-exited` | 1 | FFmpeg 出错或中途退出 | 看 FFmpeg 自己的报错（磁盘满、参数不支持） |
| `failure.film` | 1 | 旧接口 FilmError 的运行失败 | 看报错 |
| `failure.internal` | 1 | 渲染器自身的问题（命令约定库） | `BEIMING_DEBUG=1` 重跑看堆栈并报告 |
| `signal.sigint`、`signal.sigterm` | 130 / 143 | 收到信号，已清理 | — |

## 10. 镜头缓存、续跑与估算（R4）

- `shots.mjs` 每个镜头存成 `films/<名>/out/cache/shots/<镜头>.<键前12位>.mp4` 与 `<镜头>.json`。键 = sha256（渲染器版本、浏览器构建与 GPU 后端（ANGLE、是否软件渲染）、画幅、帧率、档位、截图与编码参数、URL 参数、film.json 里与画面有关的作品级字段、这个镜头的条目与它的事件、页面实际加载过的本地文件的内容哈希——减去别的镜头独有的模块）。升级 headless shell 或换后端补渲时，旧缓存全部失效，不会拼出两种后端混在一起的成片。
- 只改镜头 B 的模块只重渲 B；改 B 的 `out` 帧，B 和后面接着的镜头重渲；改共享代码（`main.js`、`engine/`、`node_modules`）或底板贴图，全部重渲（保守、不漏）。约定：镜头模块之间不互相 import，共享的东西放作品级文件。
- `video.mjs --resume`：块放在 `<输出>.parts/`，失败或中断后保留；再跑只补渲没完成的块，成片与一次跑完逐帧相同。开渲前先写 `parts.json`（参数键：画幅、帧率、区间与切块、截图与编码参数、URL 参数、渲染器版本、浏览器构建与 GPU 后端），键不同就整个清空重渲；每块的旁注 `<块>.mp4.json` 另记渲它时页面加载过的每个本地文件的内容哈希，“先修页面再续跑”时，加载过改动文件的块一律重渲（日志写明是哪个文件变了）。`--keep-segments` 成功后也保留。
- `--progress ndjson`：stderr 每行一个 JSON 事件（`{event: "progress", done, total, reused, fps, elapsedSec, etaSec}`、`{event: "log", level, …}`）；命令约定库收尾时另打的「错误／提示」两行是纯文本，解析时跳过不以 `{` 开头的行，结果以 `--json` 信封为准。
- `--plan`：按正式渲染的路数起浏览器（量起步时间），每路预热一帧，再几路同时各渲 8 帧、各用一个 FFmpeg 按正式参数编码，量出“每路每帧”（已含几路争 GPU / CPU、截图与编码）与每帧字节数，推算总时长与磁盘；可用空间不够估算的 1.5 倍退出 3。不写任何输出。《北冥》在 Mac M5 Pro 上实测：1080 估 15.1 秒、两次实际 13.1 / 16.9 秒；4K 估 55.9 秒、实际 53.7 秒（误差都在 ±20% 内）；成片体积估算误差约 2%。

## 11. 预览服务

```sh
node engine/render/serve.mjs [--port 8080] [--root <目录>] [--no-preview] [--json]   # 即 npm run serve
```

- **加固静态服务**（`lib/server.mjs`，渲染器无头截帧用的是同一个服务器）：取代 `python3 -m http.server` 与 `npx http-server`（它们监听所有网卡，并且会把 `.git` 发出去）。只听 `127.0.0.1`；纯静态请求只回答 `GET / HEAD`；`Host` 必须是 `127.0.0.1` 或 `localhost` 加本端口（挡 DNS 重绑定）；路径里任何一段以 `.` 开头一律 `404`；越出服务根（含符号链接逃逸）`403`，`node_modules` 与登记过的影片目录真实路径例外；不列目录；支持 `Range`；一律 `Cache-Control: no-store`。不带 `?preview=1`（或加了 `--no-preview`）时原样流出文件原始字节，不碰渲染链路。
- **`?preview=1` WebAudio 相位锁定分轨调片工作台**（`lib/preview.mjs` + `lib/preview-client.mjs`）：在浏览器打开 `http://127.0.0.1:8080/films/<名字>/?preview=1`（根样片为 `http://127.0.0.1:8080/?preview=1`）时，仅对该 HTML 响应注入零外部依赖的原生 ES 模块与 Shadow DOM 调片栏（非北冥渲染约定页面自动静默退出）：
  - **声卡相位锁定时钟**：经 `GET /_preview/state?dir=<目录>` 发现 `film.json` 切点/事件与最新运行目录分轨（无独立分轨时回退 `mix.wav`，尚无混音时退回静默时钟），以硬件音频时钟 `AudioContext.currentTime` 逐帧驱动 `window.render(t)`，声画零漂移；
  - **帧级播控与快捷键**：时间轴标出橙色镜头切点与青色声画事件刻度，支持拖拽定位、`Space` 播放/暂停、`←` / `→` 逐帧步进（`±1` 帧）、`[` / `]` 跳上/下一镜头切点、`L` 循环开关与底栏折叠；
  - **实时分轨独奏/静音与热重混**：每条分轨（`amb / fx / foley / music / vo / ui`）挂独立 `GainNode`，支持实时无咔嗒 `M`（Mute 静音）/ `S`（Solo 独奏）切换；点击 `↻ 重混声音`（`POST /_preview/rebuild?dir=<目录>`，校验回环 `Origin` 并带单目录并发锁 `409`）在后台调用 `film mix <作品> --no-cache --json`（根样片调 `tools/audio/build.mjs --json`），完成后免刷新热替换音频缓冲并同步更新 `QA PASS` / `QA FAIL` 声音门禁徽章。

## 12. 环境变量

只作默认值，每个都有同名或对应的选项可覆盖（docs/CLI.md 第 3 节）。完整清单见 [docs/ENVIRONMENT.md](../../docs/ENVIRONMENT.md)。

| 变量 | 作用 |
|---|---|
| `BEIMING_GPU` | `--gpu` 的默认值：required / any / software-ok |
| `BEIMING_ANGLE` | `--angle` 的默认值 |
| `BEIMING_CHROME` | 换浏览器可执行文件（默认锁定的 headless shell） |
| `BEIMING_READY_TIMEOUT`、`BEIMING_FRAME_TIMEOUT` | 等 READY、单帧 `render(t)` 的上限（秒，默认 180、60） |
| `FFMPEG`、`FFPROBE` | FFmpeg / ffprobe 的完整路径（`tools/env/lib/ffmpeg.mjs` 的 `ffmpegBins`） |
| `RENDER_SLOTS`、`BEIMING_SLOT_DIR`、`BEIMING_SLOT_HELD` | 机器级渲染槽位数、槽位目录（默认系统临时目录下 `beiming-render-slots-<用户>`）；外层调度已替这次渲染占了槽位时设 `BEIMING_SLOT_HELD=1` |
| `BEIMING_GPU_BUSY_UTIL`、`BEIMING_GPU_MIN_FREE_MB`、`COMFY_URL` | 共享 GPU 守卫的阈值与 ComfyUI 地址 |
| `BEIMING_DEBUG` | 出内部错误时打印堆栈 |

## 13. 文件

| 文件 | 内容 |
|---|---|
| `page.mjs` | 打开影片页面：静态服务、无头 Chrome、注入 `__RENDER` 与故障监测、等 READY、核对页面约定、逐帧 `renderFrame`、截图。兼容导出 `chromeArgs`、`SOFTWARE_RENDERER`、`defaultAngle`、`takeSize`、`FilmError` 等（`tools/env`、`engine/native/sequence.mjs`、测试在用；`render.compat-exports` 规则守护） |
| `still.mjs`、`video.mjs`、`shots.mjs`、`serve.mjs`、`daemon.mjs` | 五个命令（静帧、整片视频、镜头缓存视频、预览服务、常驻热浏览器守护） |
| `mux.sh` | 兼容壳：`exec node lib/mux.mjs "$@"`（用 PATH 里的 node；CRLF 检出时自行去掉 CR 重跑） |
| `args.mjs` | 旧的参数小工具（`--range` 与时刻），still 仍在用 |
| `lib/command.mjs` | 渲染命令外壳：收尾（子进程、浏览器、临时目录、锁、失败记录）、信号、日志与 NDJSON 进度、参数取值、共用选项（含 `--capture`、`--samples`、`--shutter`） |
| `lib/errors.mjs` | `RenderError`（继承命令约定库的 `CliError`）、错误归类、退出码表 |
| `lib/gpu.mjs` | ANGLE 后端与 GPU 策略、浏览器启动、读实际 GPU、软件渲染判定 |
| `lib/server.mjs`、`lib/inject.mjs`、`lib/contract.mjs` | 静态服务；注入页面的 `__RENDER` 与上下文丢失监测；文字报告核对 |
| `lib/preview.mjs`、`lib/preview-client.mjs` | `serve.mjs` 专用的 `?preview=1` 中间件（`/_preview/state` 状态扫描、`/_preview/rebuild` 重混热加载）与浏览器端 WebAudio 相位锁定分轨 Mute/Solo 调片栏 |
| `lib/chunks.mjs`、`lib/ffmpeg.mjs`、`lib/yuv.mjs` | 分块逐帧渲染与拼接；FFmpeg 预检、色彩换算参数、探测；GPU 帧合成、线性光时间超采样运动模糊与 BT.709 YUV420p 直出 |
| `lib/record.mjs`、`lib/profiles.mjs`、`lib/film.mjs` | 运行记录；交付档位；读 film.json 的渲染相关字段 |
| `lib/lock.mjs`、`lib/slots.mjs`、`lib/deps.mjs` | 输出锁；渲染槽位与共享 GPU 守卫；镜头的静态 import 图 |
| `lib/mux.mjs` | 音画封装（第 6 节） |
| `build.mjs`、`events.mjs`、`native.mjs` | 不归本规格（出片编排与 B 路线） |

## 14. 来源

输出锁（`<out>.lock` 记 pid、过期接管）与渲染槽位（目录即槽位、心跳、过期接管）的做法借鉴 `cases/vendor/lemo-opuscar/core/render/video.mjs`、`core/render/slot.mjs`（固定提交 bebbbe1，MIT），这里是独立实现，没有复制代码。GPU 自检里 WebGL 全屏三角形的写法改写自同一快照的 `styles/urban-sketch/demo/engine.js`，来源头写在 `tools/rtx/gpucheck.mjs`。
