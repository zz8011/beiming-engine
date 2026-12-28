# 命令约定与命令清单

读者｜写命令、调命令、编排命令的人与 agent　状态｜生效（附录 C1–C3 的冻结稿）　实现｜[core/foundation/cli.mjs](../core/foundation/cli.mjs)、[tools/lib/cli.py](../tools/lib/cli.py)　契约测试｜`node --test tests/cli tests/governance`

仓库里每个命令都按本页的同一套规则接参数、报错、退出、输出机器可读结果。新命令一律用命令约定库 `core/foundation/cli.mjs` 写（用法见 [tools/lib/README.md](../tools/lib/README.md)）；老命令在第 9 节的清单里逐个改造，改造前它们的 `--help` 可能有副作用，先看清单再调。

## 1. 退出码

| 码 | 含义 | 典型情形 |
|---|---|---|
| 0 | 成功 | 也包括「只有提示、没有错误」 |
| 1 | 运行失败 | 页面异常、着色器错误、上下文丢失、编码失败、读写失败、工具内部错误 |
| 2 | 用法错误 | 未知选项、缺参数、非法数值、多余的位置参数、目标已存在 |
| 3 | 环境或依赖缺失、不合格 | 缺运行时、缺 Python 包、缺 FFmpeg、要求 GPU 却落到软件渲染 |
| 4 | 契约、验收或闸门不通过 | 页面契约、帧数或规格不符、QA 硬门失败、仓库规范检查有错误、模版不合格、拒绝终渲 |
| 5 | 资源忙 | 输出锁、渲染槽位、共享 GPU 被占 |
| 124 | 超时 | |
| 130 / 143 | 收到 SIGINT / SIGTERM，已清理 | 子进程、临时目录、分段文件都已收拾 |

编排器只按退出码分支，不解析报错文字。退出码表改动前先改本页，再通知所有命令的属主。

## 2. 输出

- **stdout 只放结果**：普通模式下是给人看的结果；加 `--json` 时 stdout **只有一个 JSON 对象**（信封），成功、失败、用法错误都输出。
- **stderr 放日志**：进度、警告、错误一律走 stderr。`--quiet` 只关掉进度日志，警告与错误照常打印。
- **`-h` / `--help`**：帮助打印到 stdout，退出 0，**不做任何事**（不渲染、不写文件、不联网、不起子进程）。`--version` 同理。
- **路径**：输出里的路径一律是仓库相对路径、正斜杠；不写本机绝对路径、主机名、用户名。

`--json` 信封（`schemaVersion` 1）：

| 字段 | 类型 | 说明 |
|---|---|---|
| `schemaVersion` | 1 | 信封版本 |
| `ok` | 布尔 | `exitCode === 0` |
| `exitCode` | 整数 | 同第 1 节 |
| `command` | 字符串 | 命令名，如 `new-film`、`repo-check` |
| `error` | `{code, message, hint}` 或 `null` | 失败时的错误，字段见第 4 节 |
| `outputs` | `[{path, sha256, kind}]` | 这次写出的文件；演练与只读命令为空 |
| `runJson` | 路径或 `null` | 这次写的运行记录（run.json，附录 C8） |
| `warnings` | `[{code, message, hint}]` | 警告；与 stderr 上打印的相同 |
| `data` | 对象或 `null` | 命令自己的结果（各命令在自己的 `--help` 与本页第 10、11 节说明） |

```json
{ "schemaVersion": 1, "ok": false, "exitCode": 2, "command": "new-film",
  "error": { "code": "usage.unknown-option", "message": "不认识的选项 --titel", "hint": "是不是想写 --title？全部选项见 --help" },
  "outputs": [], "runJson": null, "warnings": [], "data": null }
```

## 3. 参数

- **位置参数**（如作品目录）可以写在选项前后任意位置；`--` 之后全部当位置参数。
- **长选项**用小写 kebab-case；`--name value` 与 `--name=value` 都行。开关不带值（`--dry-run`），也接受 `--dry-run=true|false`。只有 `-h` 有短写。
- **严格**：未知选项、选项缺值、非法数值、取值不在范围、多余或缺少的位置参数，一律退出 2，并给「是不是想写 --xxx」的建议。不接受选项缩写（`--jso` 不是 `--json`）。
- **统一词汇**（有这个意思的命令都用这些名字）：`--out <目录>`、`--size WxH`、`--fps N`、`--frame N`、`--frames a:b[:step]`（整数帧，含头不含尾）、`--workers N`、`--profile <档位>`、`--json`、`--dry-run`、`--force`、`--quiet`、`-h/--help`、`--version`。
- **环境变量只作默认值**：每个都有同名选项可以覆盖；新变量统一用 `BEIMING_` 前缀。已有的 `PYTHON`、`BEIMING_PY`、`R3D_BIN`、`FFMPEG` 保留。
- **有副作用的命令**提供 `--dry-run`：只报告将要做什么，不写盘。

## 4. 错误

错误对象 `{code, message, hint}`：

- `code`：点分的机器码，**前缀决定退出码**（以 `beiming/kernel/contracts/errors/errors.json` 为准）：`usage.*` → 2、`env.*` → 3、`contract.*` / `auth.*` → 4、`busy.*` → 5、`timeout.*` → 124、`signal.sigint` / `signal.sigterm` → 130 / 143，其他（含裸的 `timeout`、`failure.io`、`failure.internal`）→ 1；旧的裸码 `timeout` 迁移为带点分后缀的 `timeout.<具体原因>`（如 `timeout.budget`、`timeout.ffmpeg`）。
- `message`：中文，一句话说清出了什么问题、在哪个文件或参数上。
- `hint`：下一步怎么做（一条命令、一个文件或一节文档）；确实没有时为 `null`。
- 未预期的异常记为 `failure.internal`（退出 1），默认不打印堆栈；设 `BEIMING_DEBUG=1` 重跑才打印。

## 5. 信号、超时与清理

- 命令登记的清理（临时目录、子进程、分段文件）在 SIGINT / SIGTERM 与抛错时都会执行，然后以 130 / 143 退出；`--json` 时照样输出信封。按一次 Ctrl+C，中断会到命令好几次（终端发一次，入口每层再转发一次），一秒内的都算同一次；隔一秒以上再按一次才不等清理、立即退出。Windows 上入口转发中断会直接结束子进程，清理不保证做完。
- 有外部进程的命令给每个子进程设超时，超时按 124 退出并清理；不留残留进程和 `.segs-*`、`.new-*` 这类临时目录。
- 写文件先写临时位置再改名：中途失败或被中断，不留半个产物。

## 6. 跨平台

- 命令本身用 Node 或 Python 写，不依赖 bash 语法；文档里的命令写成仓库根目录执行的相对路径。
- 需要 POSIX `sh` 的老入口（如 A 模版的 `build.sh`）在 Windows 上要 Git Bash，统一入口 `beiming film` 建好后不再需要。
- 环境变量写法：POSIX `export NAME=值`；PowerShell `$env:NAME = '值'`。命令清单（第 9 节）与路线注册表里的命令都写成 argv 数组，不写成一整行 shell。
- stdout / stderr 用 UTF-8；Python 命令由 `cli.py` 统一改成 UTF-8（Windows 的 GBK 管道不会因中文出错）。

## 7. 命名

- 给使用者的命令是 `beiming <子命令>`，一组命令写成组名加动作（`beiming audio sfx`，见第 9.1 节）；只给开发和维护用的 npm 脚本按「域:动作」命名，如 `env:lock`、`plan:check`、`cases:restore`。向 agent 暴露的只有这两种和 `node <路径>`。
- 改名时旧名保留一个版本作为别名，调用时打印迁移提示（附录 C3）。
- 上游项目名（如 RAEA）不进新的脚本名、目录名、文件名（D04）。

## 8. 入口预算

`beiming/` 一级组件的入口由目录归属契约登记。每个 `README.md` 上限为 1500 token，计量按 UTF-8 字节数除以 3.5 向上取整。用 `npm run check:repo -- --only core.component-docs` 本地检查；同一规则也在 CI 中执行。

新 agent 从 `AGENTS.md` → `routes/README.md` → 一份路线手册，不超过 3 份、300 行就要读到第一条可执行命令（北极星验收 1）。`npm run check:repo` 的 `core.entry-budget` 与 `core.reach` 两条规则执行这个预算：

| 文件 | 上限 |
|---|---|
| `AGENTS.md` | 60 行，且 3600 字节（每次会话都整份读进上下文） |
| `routes/README.md` | 120 行 |
| 兼容检查中的旧跳转页 `ROUTES.md` | 仅文件存在时检查，10 行 |
| 每份路线手册 | 300 行 |
| `AGENTS.md` + `routes/README.md` + 手册里到第一条命令 | 300 行 |
| 从 `AGENTS.md` 沿链接到四份路线手册 | 不超过 3 跳 |

预算改动先在这里写明理由，再改 `tools/repo-check/rules/core/entry-budget.mjs`。

## 9. 命令清单

状态：**已接入**＝遵守本页全部约定，契约测试 `tests/cli/contract.test.mjs` 自动识别并逐个验证 `--help`、未知参数与 `--json`。识别规则：目标文件调用 `core/foundation/cli.mjs` 的 `runCli`（或 `cli.py` 的 `run`），或调用契约测试 `CLI_KITS` 里登记的各包自带外壳（`tools/env/lib/cli.mjs`、`tools/eval/lib/cli.mjs`、`tools/compliance/lib/cli.mjs`、`tools/qa/lib/cli-kit.mjs`、`tools/run-tests.mjs`；错误码与信封已与 `core/foundation/cli.mjs` 对齐，改用它之后从 `CLI_KITS` 删掉）。**待改造**＝命令已有，但 `--help` 或未知参数的行为还不合规，在契约测试的已知例外表里登记属主与原因，**不执行**。**例外（不适用）**＝设计上就不是本页意义上的命令（参数原样交给别的程序），同样登记在已知例外表里。**在建**＝附录 C3 已分配、尚未合入。`package.json` 里既没接入、也没登记为例外的脚本会让契约测试失败。

### 9.1 `beiming` 子命令

使用者只记 `beiming <子命令>`（`package.json` 的 `bin`，入口 `tools/cli.mjs`）。在仓库里用先 `npm link` 一次；不想链接就写 `node tools/cli.mjs <子命令>`。`beiming --help` 一屏列全；带「动作」的是组（如 `beiming audio sfx`），`beiming <组>` 列出这一组的动作。子命令只是转发：参数、`--help`、`--json` 与退出码都是目标入口自己的，子进程的退出码和信号原样带回。契约测试对每个子命令的入口照第 1–4 节逐个验证；这张表和 `tools/cli.mjs` 不一致时 `core.cli-registry` 检查报错。

**在哪里能用**：`tools/cli.mjs` 子命令表里每一项都标了 `where`。

- `anywhere`（在哪里都能用）：`doctor`、`capabilities`、`for3d`、`install r3d`、`content`、`mcp connect`、`mcp setup`、`plugin add|list|remove`。
- `films`（在做片目录或仓库检出里用）：新建、出片、质检、声音、字体、底板、贴图、离屏和 B 路线这些做片命令。做片目录是从 npm 装好的人在自己选的文件夹里运行一次 `beiming setup` 建的：引擎文件由安装包放进来，`films/` 归使用者。在别的文件夹里敲不起子进程，退出码 3，提示先运行 `beiming setup`；`--help` 在哪里都能看。
- `checkout`（只在引擎仓库里用）：维护引擎用的命令，表里写着「只在引擎仓库里用」的几条。它们不随包发，装好的人敲了退出码 3，有别的办法时一并说明。

从 npm 装的 `beiming` 先从当前文件夹往上找仓库检出或做片目录，找到就用那里的引擎；做片目录里的引擎比装的旧，先换成装的这版并提示一行，比装的新就拒绝（退出码 3）。发行包带前两类命令的引用闭包（`node tools/pack-files.mjs` 生成，见 [RELEASING.md](RELEASING.md)），改了标记或入口的引用重跑一次即可。

| 子命令 | 入口 | 属主 | 状态 |
|---|---|---|---|
| `beiming doctor` | `tools/env/doctor.mjs` | 环境 | 已接入：唯一的环境体检（`--route`、`--gpu`、`--quick`、`--out`） |
| `beiming setup` | `tools/env/setup.mjs` | 环境 | 已接入：从 npm 装好的，把当前文件夹变成做片目录并装好浏览器与 Python 环境；在仓库里装依赖、浏览器、Python 环境与 git 钩子；npm 脚本 `setup` 也留着（`.githooks/` 的提示里写的是它，只读区不改） |
| `beiming capabilities` | `beiming/api/render-cli.mjs capabilities` | 接口 | 能力清单，和 MCP `capabilities` 工具同一份（`--json` 机器读，`--view router\|full`，含内容包安装状态与各类条目数）；参数解析是自带的，契约测试登记为已知例外 |
| `beiming new` | `tools/new-film.mjs` | 治理骨架 | 已接入（支持 `--backend webgpu` 生成 A/C 同源离屏作品，D12） |
| `beiming film` | `tools/film/cli.mjs` | 出片编排 | 已接入：四条路线统一的 `beiming film build films/<名字>`（子命令 new / check / stills / animatic / build / mix / assemble / render / review / status / stats / qa / plan / job-status / job-cancel / paint-plan / paint-approve / paint-act / paint-status；终渲在作品目录留一份摘要 `review/runs/<run-id>.json`（成片指纹与机器 QA 结论，随作品提交），同一档位重出终渲前上一版要先有审片结论（用户的认可或打回都算，新片另认看片的答卷，老作品另认 agent 的 `review note final`）；`stats` 把一个目录下全部作品的终渲摘要与审片记录按路线和作品分类汇成片型表；`job-status`、`job-cancel` 查看和取消作品的后台任务，状态在 `<作品>/out/jobs/`；绘制贴图先 `paint-plan` 出带估算的计划，花钱的计划要 `paint-approve` 记下人的原话才能 `paint-act` 在后台执行，审批单和花费台账在 `<作品>/approvals/`；批准花钱的 `paint-approve` 只能来自人的原话；`beiming new` 新建的片子走完看片流程才能终渲（`review watch` 打包看片材料、`review answer` 收答卷、`review settle` 给毛病一个着落），老作品照旧直接出，`--delivery-mode review` 另要用户认可 look 与 animatic；A/C 支持 `audio.telemetry: true` 导出 `kinematics.json` / `BEIMING_KINEMATICS`、`dialogue.json` 自动合成 `BEIMING_DIALOGUE_DIR`、`BEIMING_AUDIO_STEMS` 分轨收集，以及 `mix` 阶段 `engine.audio.qa` 前置快败硬门 `audio/qa.json`） |
| `beiming qa` | `tools/qa/cli.mjs` | 机器 QA | 已接入 |
| `beiming paint` | `tools/paint/cli.mjs` | 绘制贴图 | 已接入：`beiming paint <模型.glb> --backend procedural\|comfyui` 在本机逐视角给带贴图坐标的模型出图、投到贴图上并整合接缝，写出 `atlas.png`、`provenance.json`（用 AI 出图时写明 AI 生成标识）和投射质检记录 `projection.json`（画坏的视角判为离群并降权、不重画；`beiming qa projection --projection <文件>` 读它）；中途断了用同一条命令重跑会接着画，已完成的再跑直接返回、不要求出图服务开着；出图服务和共享显卡的查询只连本机回环地址，模型里的外链贴图不请求；投射阶段估计要用的内存超过本机七成时不开画；`--max-calls <张数>` 限定这次最多向出图后端要几张图，到了上限还有视角没画就停、已画的留着。退出码 0 / 1 / 2（含内存不够）/ 3（本机出图服务没开、没有浏览器、缺工作流）/ 4（模型读不出、没有网格、没有贴图坐标，工作流不合格，或到了 `--max-calls` 的上限还有视角没画）/ 5（同目录有人在画、渲染槽位满、共享显卡忙）/ 124 / 130 / 143 |
| `beiming offscreen` | `engine/offscreen/cli.mjs` | 离屏出片 | 已接入：`render` 视频（默认 `--mode pro`：x264 High + rgba 读回，终渲交付；`--mode fast` 为 NVENC 预览档，无 NVENC 时退回 pro；`--encoder x264\|nvenc` 可显式覆盖，`--pix-fmt yuv420p` 走 GPU 打包；`--frame-hashes auto|on|off` 控制逐帧 sha256：`--json` 下 auto 仍计算，`off` 时 `frameHashes` 为 `null`）、`stills` 无损静帧、`probe` 契约与事件探测、`profile` GPU 分段计时、`batch` 单卡异构并发调度、对拍与并发基准；`beiming film animatic\|build <作品> [--renderer offscreen] [--mode pro\|fast] [--encoder x264\|nvenc]`、`beiming film stills\|render <作品> [--renderer offscreen]`（`backend=webgpu` 默认走离屏；`check` 不接受这三个选项，作品为 `backend=webgpu` 或含 `offscreen.mjs` 时自动探测离屏入口）；`npm run offscreen:farm` 为切片分发编排器（WP3：按镜头切点分片、`--transport local` 多槽位并发、`ffmpeg concat -c copy` 无损合并并核验帧数/PTS/色彩标记/逐段 sha256，`offscreen render` 新增 `--gop` / `--timescale` 统一各片编码与时间基），详见 [离屏出片](offscreen/README.md) |
| `beiming audio build` | `tools/audio/build.mjs` | 声音 | 已接入；只在引擎仓库里用：重建《北冥》自己的声音。作品的声音随 `beiming film build` 一起做 |
| `beiming audio qa` | `tools/audio/qa.mjs` | 声音 | 已接入：可选 `--kinematics` / `--video` 启用纯 CPU 运动学对冲击同步 `audio.sync`，不传时行为与退出码不变 |
| `beiming audio voice` | `tools/audio/voice.mjs` | 声音 | 已接入 |
| `beiming audio music` | `tools/audio/music.mjs` | 声音 | 已接入：程序化情绪导引乐谱与 ACE-Step 1.5 / Suno v6 Cover 配乐生成 `guide\|build\|probe`，acestep 读 `BEIMING_ACESTEP_URL` 或 `--endpoint` / `--ssh`，suno 读 `BEIMING_SUNO_MCP_URL` |
| `beiming audio sfx` | `tools/sfx_library.py` 经 `tools/env/py.mjs` | 声音 | 通用 BYO 音效库配置、扫盘建本地 FTS5 索引、检索与解析（`init-config\|scan\|status\|search\|info\|fetch\|manifest\|index`）；已用 `engine/audio/_cli` 的 `run` 与信封，经 `py.mjs` 启动的写法契约测试还认不出，帮助页缺「用法」「退出码」两段，登记为已知例外 |
| `beiming fonts fetch` | `tools/fonts/fetch.mjs` | A、D 路线 | 已接入 |
| `beiming fonts subset` | `tools/fonts/subset.mjs` | A 路线 | 已接入；A 作品出片前先 `beiming fonts subset films/<名字>` |
| `beiming plates fetch` | `tools/plates/fetch.mjs` | A、B 路线 | 已接入：取回共享底板与参考图（安装包不带图），按登记的指纹核对；`beiming new` 会自动取这次用到的几张 |
| `beiming plates check` | `tools/plates/check.mjs` | A 路线 | 已接入 |
| `beiming plates bleed` | `tools/plates/bleed.mjs` | A 路线 | 已接入 |
| `beiming plates uv-plan` | `tools/plates/uv-plan.mjs` | 贴图规划 | 已接入（实验）：给网格的贴图坐标做体检，健康的片保留、有问题的重展，把相邻的长条面拼成条带，按权重分配贴图密度，过大的片切块，排进 1、4 或 16 页；通过重叠、翻面、越界三项验收，并逐面核对切块前后面积守恒后写出 `uv-plan.json`（不过就退出 4、不写文件）。输出的 `uv-plan.json` 就是输入文件时报 `usage.out-is-input`（退出 2），加了 `--force` 也不覆盖。`--json` 的 `data` 有 `health`、`unwrap`、`strips`、`weighted`、`split`、`pages`、`grid`、`islands`、`gain`、`fill`、`fingerprint`、`metrics`；用法 `beiming plates uv-plan <网格.json> --out <目录> [--pages 1\|4\|16] [--unwrap auto\|always\|never] [--dry-run] [--force] [--json]` |
| `beiming dcc sync` | `tools/dcc/sync.mjs` | 绘制贴图 | 已接入（实验）：把绘制好的模型和贴图整理成 Blender / Unreal 导入脚本包，写在作品的 `out/<运行>/dcc/`；缺省只写文件、不起任何外部程序，`--live blender` 用 `BEIMING_DCC_BLENDER_BIN` 指定的本机 Blender 无头导入一遍并存出 `scene.blend`（[说明](../tools/dcc/README.md)） |
| `beiming b preflight` | `engine/render/native.mjs --check-only` | B 路线 | 已接入：只做预检，不出片；例片可传 `examples/r3d` 作为作品目录 |
| `beiming b render` | `engine/render/native.mjs` | B 路线 | 已接入 |
| `beiming b prepare` | `engine/native/prepare.mjs` | B 路线 | 已接入 |
| `beiming b runtime` | `engine/native/runtime.mjs` | B 路线 | 已接入 |
| `beiming b build-runtime` | `engine/native/runtime.mjs build` | B 路线 | 已接入；只在引擎仓库里用：从仓内 `packages/r3d/` 构建运行时到仓外缓存。装好的人用 `beiming install r3d` |
| `beiming c styles` | `tools/c-styles.mjs` | C 路线 | 已接入；只在引擎仓库里用：列出与查找归档的 86 式。装好的人用 `beiming content find <关键词> --kind style` |
| `beiming c setup` | `tools/c-runtime.mjs setup` | C 路线 | 已接入；只在引擎仓库里用：装重跑案例库历史作品要的工具，`beiming new c` 建的作品不用 |
| `beiming c runtime` | `tools/c-runtime.mjs` | C 路线 | 已接入；只在引擎仓库里用：查看上面那套工具 |
| `beiming check` | `tools/check-all.mjs` | 测试与 CI | 已接入；只在引擎仓库里用：全仓闸门自检（同 npm 脚本 `check`） |
| `beiming for3d` | `packages/for3d/bin/beiming-for3d.mjs` | 三维建模 | 随主包内置分发的无头三维建模 CLI 与 MCP 入口（`eval`、`spec`、`mcp` 等，参数按调用方工作目录原样转发，零 Rust 工具链依赖）；契约测试登记为已知例外 |
| `beiming install r3d` | `engine/native/install.mjs` | B 路线 | 已接入：从 GitHub Releases、镜像（`BEIMING_R3D_MIRROR` / `--mirror`）或离线归档（`--from`）拉取、核验四项 SHA-256 并原子安装 B 路线预编译原生运行时（`beiming-r3d`）到默认缓存（`<缓存>/beiming/r3d/<版本>/<平台>/`）；支持 `--dry-run`、`--force`、`--format`、`--postinstall`、`--json` |
| `beiming content` | `tools/content-index.mjs` | 内容 | 已接入：参数原样转给主仓的 npm 内容包 `beiming-engine`（`find <关键词…>`、`get <编号> --to <空目录>`）；内容包是引擎包的依赖，一起装上。另带随包离线文档 `docs [find [关键词…] \| cat <文档ID>] [--json]` 与 `spec <符号名> [--json]`（读 `core/api/offline-docs/`，不依赖内容包与常驻进程） |
| `beiming mcp connect` | `beiming/api/render-cli.mjs mcp connect` | 接口 | 八个工具，连本机常驻进程（`index` 支持 `card / recipe / asset / capability / prior / content` 六个命名空间，其中 `content` 索引 npm 内容包 `beiming-engine` 的风格、卡、手册与路线模版）；同一 stdio 会话也按名分派本地离线工具 `docs` / `spec` / `edits` / `fold_copies` / `preview`（不进 `tools/list`，`edits` 与 `preview` 的沙箱根是连接进程的使用者目录）；契约测试登记为已知例外（stdio 长连接，不套命令信封） |
| `beiming mcp setup` | `tools/mcp-setup.mjs` | 接口 | 已接入：`beiming mcp setup <claude\|codex\|cursor\|gemini>` 一次性把主引擎 `beiming`（`beiming mcp connect`）与内置建模 `beiming-for3d`（`beiming for3d mcp`）两条 MCP 连接登记到这家工具。默认只打印将执行的命令或将写的内容，`--yes` 才执行，`--print` 只打印；claude、codex、gemini 调它们自己的 `mcp add`（claude、gemini 登记到本用户），本机没装退出码 3 并给出手动写法；cursor 写当前目录（或 `--dir`）的 `.cursor/mcp.json`，已有文件就合并、别的条目保留，文件不是合法 JSON 退出码 4、不改它 |
| `beiming plugin add` | `beiming/api/plugin-cli.mjs add` | 插件 | 已接入：`beiming plugin add <目录>` 读目录里的 `plugin.json`，核对清单（`plugin-manifest/1.0`）、种类与隔离方式（这一版只装 `render-backend` + `in-process`，别的报不支持、退出码 4）、入口文件摘要与清单摘要锁（对不上退出码 4），通过后写进 `$BEIMING_HOME/plugins.json`；相对路径按 `BEIMING_CWD` 算，目录不在退出码 2；写法见 [PLUGINS.md](PLUGINS.md) |
| `beiming plugin list` | `beiming/api/plugin-cli.mjs list` | 插件 | 已接入：已登记的插件和状态（可用、摘要变了、目录不见了、种类暂不支持、清单不合规），`--json` 给机器 |
| `beiming plugin remove` | `beiming/api/plugin-cli.mjs remove` | 插件 | 已接入：`beiming plugin remove <id>` 去掉登记，不删插件目录里的文件；没登记过退出码 2 |
| `beiming smoke` | `tools/smoke-packed-packages.mjs` | 发行 | 已接入；只在引擎仓库里用：发行包干跑 + 空白目录冒烟门禁；`--install` 再把包装进临时目录，照使用者的步骤做片：`beiming setup`、四条路线新建与检查、C 路线照看片流程出正式版、再出一版（没走到的步骤要被拒绝）、汇成片型表、A 路线出小画幅，最后经 `beiming mcp connect` 出一段片。经 mcp 出片要显卡，跑不了退出码 3；没有显卡的机器加 `--without-webgpu`，这几步标成跳过 |

### 9.2 npm 脚本
`package.json` 的 92 个脚本按以下 10 组连续排列，只给开发和维护用；面向使用者的命令已改走 9.1 的 `beiming <子命令>`（2026-12 从 npm 脚本挪过去 27 条，各子命令对应的入口文件见 9.1 的表）。旧预览壳 `serve`、`site:serve` 已随 Stage 3 统一工作台切换退役：

| 分组 | 数量 | 常用入口 |
|---|---|---|
| 1. 能力自查、装机与环境 | 10 | `cli`、`postinstall`、`setup`、`env:preflight`、`env:gpu`、`remote`、`standalone:build` |
| 2. 出片编排与金标准渲染 | 6 | `beiming:build`、`stills`、`video`、`video:4k`、`golden`、`determinism` |
| 3. 3D 几何与 beiming-for3D | 6 | `for3d:smoke`、`for3d:test`、`for3d:build:wasm`、`policy:distill` |
| 4. WebGPU 离屏与 TSL 管线 | 5 | `offscreen:compare`、`offscreen:bench`、`offscreen:farm`、`tsl:index:check` |
| 5. A 路线（Lookdev 与资产） | 3 | `lookdev:sweep`、`assets:polyhaven`、`assets:polyhaven:verify` |
| 6. B 路线（光追后端、网格整备与桥接） | 5 | `b:rt`、`b:cond`、`native:bridge`、`native:batch`、`native:sequence` |
| 7. C 路线（风格与字体核对） | 2 | `c:styles:check`、`c:fonts:check` |
| 8. 声音（高级与内部工具） | 5 | `audio:cuecheck`、`audio:erb`、`audio:bne`、`audio:foundry`、`audio:samples` |
| 9. 质量检查、合规、CI 与测试 | 28 | `check`、`check:repo`、`check:pre-push`、`comp:scan`、`test`、`test:parity`、`lint` |
| 10. 评测、案例库与作品站 | 22 | `eval:bank`、`eval:selftest`、`cases:list`、`cases:restore`、`site:build`、`site:deps` |

stdio MCP 入口不设 `npm run` 脚本（避免 npm 横幅污染逐行 JSON-RPC）：agent 只用 `beiming mcp connect`（八个工具，连本机常驻进程；`beiming mcp` 不带动作只列出 `connect`、`setup` 两个动作）与内置建模入口 `beiming for3d mcp`（四个工具，对应 `packages/for3d/bin/beiming-for3d-mcp.mjs`）。新的 MCP 入口不许加，由 `agent.mcp-entries` 检查守着。

| npm 脚本 | 指向 | 属主 | 状态 |
|---|---|---|---|
| `cli` | `tools/cli.mjs` | 治理骨架 | 已接入：统一命令行入口 `beiming`（见 9.1）；`npm run cli -- <子命令>` 等价于 `beiming <子命令>` |
| `postinstall` | `engine/native/install.mjs --postinstall` | B 路线 | 已接入：npm 生命周期钩子，静默拉取并校验当前平台预编译原生运行时（`beiming-r3d`）到默认缓存；遇 `CI` / `BEIMING_SKIP_R3D_INSTALL=1` / 离线 / 校验或下载失败均安全退出 0，不阻断主包安装 |
| `setup` | `tools/env/setup.mjs` | 环境 | 已接入；使用者写 `beiming setup`，脚本留着是因为 `requirements.in`、`THIRD-PARTY.md` 与 `cases/vendor/` 快照的说明里写的是 `npm run setup` |
| `check:repo` | `tools/repo-check.mjs` | 治理骨架 | 已接入 |
| `check:fence` | `tools/check-fence.mjs` | 治理骨架 | 已接入（改动围栏硬门禁：自 `--base` 以来已提交、未提交、未跟踪的改动都要在 `--fence` 内、`--forbidden` 外；围栏越界、碰 forbidden、围栏没填或契约写法不对、零改动、有 assume-unchanged / skip-worktree 隐藏改动退出 4，git 执行失败退出 1；不接进 `check`，PR 作者自检用） |
| `check:pre-push` | `tools/pre-push-check.mjs` | 治理骨架 | 已接入（推送前硬包：架构守卫、CI 分流单测、版本与插件清单（`tools/sync-agent-versions.mjs --check`：四家插件清单与技能的版本等于 `package.json`，清单里的 MCP 连接只有 `beiming mcp connect`；版本漂移用 `--write` 同步）、发行包清单（`tools/pack-files.mjs --check`：`package.json` 的 `files` 等于「随处可用」命令的引用闭包，漂移时跑 `node tools/pack-files.mjs` 更新）、合规扫描（暂存区与待推送提交各扫一遍）、待检 `.mjs` 的 eslint、轨道策略并行跑，任一条不过、子进程超预算被终止或总耗时超预算退出 4；硬超时默认 `--budget-ms 15000`，总耗时超过 3000ms 快轨软告警线只记 `slowWarning`、不影响退出码；有待检 `.mjs` 却找不到 eslint 时判失败；CI 分流单测的 `skipped` 必须是 0；规范见 [dev-pre-push-and-gpu-smoke.md](dev-pre-push-and-gpu-smoke.md)） |
| `plan:check`、`plan:next` | `tools/work-plan.mjs --check`、`--ready` | 治理骨架 | 已接入 |
| `standalone:build` | `tools/standalone/build.mjs` | 离线单文件演示 | 已接入 |
| `env:preflight`、`env:lock`、`env:large-files` | `tools/env/preflight.mjs`、`lock.mjs`、`large-files.mjs` | 环境 | 已接入 |
| `env:py` | `tools/env/py.mjs` | 环境 | 例外（不适用）：Python 启动器，除 `--help` 外的参数原样交给 Python |
| `remote` | `tools/remote/cli.mjs` | 环境 | 已接入 |
| `env:gpu` | `tools/rtx/gpucheck.mjs` | 渲染器 | 已接入 |
| `stills`、`video`、`video:4k` | `engine/render/still.mjs`、`video.mjs`（《北冥》样片） | 渲染器 | 已接入 |
| `offscreen:compare`、`offscreen:bench`、`offscreen:farm` | `tools/offscreen/compare.mjs`、`bench.mjs`、`farm.mjs` | 离屏出片 | 已接入：对拍、并发基准与切片分发编排（见 9.1 的 `beiming offscreen`） |
| `tsl:index`、`tsl:index:check` | `tools/tsl-skill-index.mjs`（`--check`） | 离屏出片 | 已接入：生成 / 核对 beiming-tsl skill 的 TSL 模块符号索引（`skills/beiming-tsl/references/library-index.md`，从 `engine/offscreen/tsl/*.js` 静态生成），漂移退出 4 |
| `beiming:build` | `tools/film/beiming.mjs` | 出片编排 | 已接入；《北冥》样片一键重建，`sh build.sh` 是兼容壳 |
| `lookdev:sweep` | `tools/lookdev/sweep.mjs` | A 路线 | 已接入 |
| `assets:polyhaven`、`assets:polyhaven:verify` | `tools/assets/polyhaven.mjs`、`polyhaven.mjs verify` | 资产 | 已接入（Poly Haven 外置 CC0-1.0 资产 `list\|search\|fetch\|verify\|sync-lock`：锁文件 `engine/assets/polyhaven.lock.json` 只存上游地址、字节数与 MD5，`fetch` 下载到仓外缓存（`--cache-dir` / `BEIMING_POLYHAVEN_CACHE_DIR` / `BEIMING_CC0_CACHE_DIR`，落在仓库里退出 2）并写 `.sha256.json` 溯源凭证；A/C 路线超 2k 或格式不在白名单退出 4，D 路线放行 8k EXR 与 blend/gltf/usd/mtlx；校验不符退出 4，网络不可用退出 3） |
| `golden`、`determinism` | `tools/baseline/golden.mjs`、`determinism.mjs` | 金标准 | 已接入 |
| `b:rt`、`b:cond` | `engine/native/rt.mjs`、`cond-cli.mjs` | B 路线 | 已接入（`b:rt` 是光追外部后端，`b:cond` 是外置网格整备工具，都是实验） |
| `native:bridge`、`native:batch`、`native:sequence` | `engine/native/bridge/export.mjs`、`engine/native/bridge/batch.mjs`、`engine/native/sequence.mjs` | B 路线 | 已接入（`native:batch` 对已有的 GLB 批量做多级简化、顶点量化和结构检查） |
| `c:styles:check`、`c:fonts:check` | `tools/c-styles.mjs --check`、`routes/c-style/fonts/fetch.mjs --check` | C 路线 | 已接入 |
| `audio:cuecheck`、`audio:erb`、`audio:bne`、`audio:foundry`、`audio:samples` | `tools/audio/cuecheck.mjs`、`erb.mjs`、`bne.mjs`、`foundry.mjs`、`fetch-samples.mjs` | 声音 | 已接入（`audio:bne` 回放 .bne 参数拟合音效包 → 48 kHz 立体声 PCM_24（`--in` 单层 / `--tex`+`--evt` 两层，确定性，用法见 `engine/audio/bne/README.md`）；`audio:erb` 从一段录音渲染 N 个新 take，有 nvcc 与 GPU 就整批上 GPU，否则 CPU，读 `BEIMING_NVCC`，用法见 `engine/audio/erb/README.md`；`audio:foundry` 是 L2 声源铸造厂 `gen\|serve\|probe`，按需拉起 MOSS-SoundEffect-v2.0 隔离 venv 子进程生成 48 kHz / 24 bit 干声，SHA256 缓存，过 `sfx_judge` 取证，`--strict` 只收 pass，退出码 5 为空闲显存低于 `--min-free-gib`，读 `BEIMING_AUDIO_L2_PYTHON` / `BEIMING_AUDIO_L2_MODEL_DIR` / `BEIMING_AUDIO_L2_PKG` / `BEIMING_AUDIO_L2_CACHE`，`--ssh` 在远端拉起，不装进主仓 `.venv`） |
| `test`、`check`、`lint` | `tools/run-tests.mjs`、`tools/check-all.mjs` | 测试与 CI | 已接入；旧名 `test:routes`、`test:engine`、`test:audio`、`test:cases` 是 `tools/run-tests.mjs --only <域>` 的别名 |
| `test:film`、`test:style`、`test:native` | `tools/run-tests.mjs --only film`、`style`、`native` | 各域属主 | 已接入 |
| `test:parity` | `tests/ci/package-parity.test.mjs` | 测试与 CI | 已接入：在 `os.tmpdir()` 的隔离临时目录里 `npm pack --ignore-scripts` 出真实发行包并解包，逐项比对「源码直跑 vs 发行包」的退出码、JSON 信封（顶层键、`ok`、错误 `code`/`path`）与用法文本，比对分母打印为 `parity_cases=N`（少于 8 判 FAIL）；全程零网络，临时目录 `finally` 清理 |
| `changelog:check`、`ci:smoke`、`ci:biopsy`、`ci:paths` | `tests/ci/changelog.mjs check`（发版前 `node tests/ci/changelog.mjs collect` 并入片段）、`smoke-render.mjs`、`tests/qa/live-render-biopsy.mjs`、`windows-paths.mjs` | 测试与 CI | 已接入 |
| `comp:scan`、`comp:rights`、`comp:signed-urls`、`comp:aigc` | `tools/compliance/scan.mjs`、`rights-inventory.mjs --check`、`signed-urls.mjs list`、`aigc.mjs` | 合规 | 已接入 |
| `eval:bank`、`eval:prepare`、`eval:drive`、`eval:reply`、`eval:finish`、`eval:status`、`eval:clean` | `tools/eval/run.mjs <子命令>` | 评测 | 已接入 |
| `eval:gates`、`eval:score`、`eval:summary`、`eval:selftest` | `tools/eval/gates.mjs`、`tools/eval/score.mjs run`、`summary`、`--self-test` | 评测 | 已接入 |
| `eval:bench-kernels` | `tools/eval/bench-kernels.mjs` | 评测 | 已接入（多视角投射质检三个算法在固定合成场景上的计时；`--baseline <目录>` 与另一份仓库逐元素对拍，输出不同退出 4） |
| `policy:distill` | `tools/policy/distill.mjs hull` | 几何 | 已接入：重新蒸馏碰撞凸包的候选排序权重并写回 `engine/form/policy-mlp.js` 的权重区间；同一份代码重跑结果逐字节相同，`--target` 可改写到副本 |
| `eval:stress`、`eval:ablation` | `tools/eval/stress.mjs`、`tools/eval/ablation.mjs` | 评测 | 已接入（`eval:stress` 按固定种子程序化生成一批带毛病的网格压测整备链，`--strict` 时有不该失败的失败退出 4，可加 `--cond-pipe` 拿外置整备工具作对照；`eval:ablation --regrade <记录.json>` 只对已有的对照试验记录复评，不调用模型） |
| `test:env`、`test:qa`、`test:comp`、`test:eval` | `node --test "tests/<域>/*.test.mjs"` | 各域属主 | 例外（不适用）：参数由 Node 的测试运行器解释；总入口 `npm test` 已接入 |
| `cases:list`、`cases:check`、`cases:restore`、`cases:index`、`cases:rights` | `tools/casebook.py` 经 `tools/env/py.mjs` | 案例库 | `casebook.py` 已接入 `cli.py`；经 `py.mjs` 启动的写法契约测试还认不出，登记为已知例外 |
| `site:build`、`site:deps`、`site:qa` | `tools/build-showcase.py`、`npm ci --prefix site`、`tools/site-qa.mjs` | 作品站会话 | 待改造（作品站维护）：`site:build` 会重建 `out/site`，`site:deps` 会重建 `site/node_modules` 且参数由 npm 解释，`site:qa` 的 `--json` 信封未接入 |
| `for3d:build`、`for3d:build:wasm`、`build:wasm`、`for3d:test`、`for3d:smoke` | `cargo build`（原生命令行程序）、`packages/for3d` 的 `build:wasm` 与 `test`、`tests/for3d/smoke.mjs` | for3d 几何内核 | 例外（不适用）：前四个把参数交给 cargo 或 `packages/for3d` 自己的 npm 脚本（`build:wasm` 与 `for3d:build:wasm` 相同，供照抄 `packages/for3d/CONTRIBUTING.md` 的命令），`for3d:smoke` 是 node:test 测试文件；构建需要 Rust 工具链，WASM 产物已入库，日常调用不需要构建 |

属主与原因以 `tests/cli/contract.test.mjs` 的 `KNOWN_EXCEPTIONS` 为准；表里没有、`package.json` 里新加的脚本会让契约测试失败；脚本总数与分组数量对不上 `package.json` 时 `core.cli-registry` 检查报错。

## 10. 路线注册表（`routes/routes.json`）

四条路线的唯一注册表；读取与校验在 [tools/lib/routes.mjs](../tools/lib/routes.mjs)，`npm run check:repo` 的 `core.registry` 规则执行同一份校验。new-film、规范检查、工程计划与作品描述校验器都从这里读路线。

| 字段 | 说明 |
|---|---|
| `defaultProfile` | 新作品的默认交付档位（D07：`web-1080p24`） |
| `renderers` | 渲染器表：`page`（`engine/render`，无头 Chrome）、`native`（`engine/render/native.mjs` + 原生运行时）、`offscreen`（`engine/offscreen/cli.mjs`，Node + Dawn WebGPU 离屏，D12）、`pathtrace`（`engine/pathtrace/runtime.mjs` + 路径追踪运行时，D13） |
| `routes[].id` | 路线 id：`a`、`b`、`c`、`d`。film.json、工程计划与所有命令只认这四个值（工程计划另有 `shared`） |
| `routes[].slug` | 目录名：`routes/<slug>/` |
| `routes[].brand`、`label` | 对外品牌名（D04、D13），不带 RTX、不用上游项目名 |
| `routes[].summary`、`chooseWhen` | 一句话定位与适用场景（与 `routes/README.md` 一致） |
| `routes[].aliases`、`legacyId` | 旧名与目录名（`beiming`、`r3d`、`a-webgl`、`d-pathtrace`……）：命令接受并提示改写；`legacyId` 是工程计划 v1 与 ProjectSpec 用过的旧路线名（C、D 没有，写 `null`） |
| `routes[].backend`、`backends` | film.json 的 `backend` 默认值与允许值，与 `engine/production/film.js` 同口径：A `three`（也可 `webgpu`）；B `native`；C `canvas`（也可 `svg`、`dom`、`three`、`webgl`、`webgpu`）；D `pathtrace` |
| `routes[].renderer` | 用到的渲染器 id（或渲染器数组） |
| `routes[].upstream` | 上游项目：名字、仓库、许可、固定版本、是否随仓库分发、使用边界（D03、D04、D13） |
| `routes[].manual`、`template` | 路线手册与模版目录 |
| `routes[].templateDefaults` | v2 模版缺少字段时，new-film 用它补齐 `audio`、`style`（A 路线必填）、`aigc`、`credits` |
| `routes[].next` | 新建后的下一步：`[{stage, title, run: argv[], env?, requires?, output?}]`，`stage` 取 `look`、`animatic`、`build`、`check`、`final`；`run` 里可用 `{dir} {name} {dur} {fps} {width} {height} {size} {mid} {last} {midFrame} {lastFrame}`。模版 film.json 写了 `next` 就以模版为准 |

## 11. 新建作品（`beiming new`）

```sh
beiming new <a|b|c|d> <名字> [--title 片名] [--profile 档位] [--backend 后端] [--dry-run] [--check-timeout 秒] [--json]
```

- **名字**：小写字母、数字、连字符，字母或数字开头，最长 64；同时是目录名、film.json 的 `id` 与输出文件名。不得是 Windows 保留名，不得含上游项目名。片名用 `--title` 另给（不能含 `` " ' ` \ < > `` 与控制字符）。
- **占位符**：模版里只允许 `{{NAME}}` 与 `{{TITLE}}`。占位符＝两层花括号包住的大写标识符，中间没有空格，所以 JSX 的 `style={{ color: P.ink }}` 不受影响；替换后还残留 `{{大写标识符}}` 就退出 4、什么都不写。
- **需求文件**：每部作品另写一份 `brief.md`（六节，等着填），并在 film.json 里写 `"flow": 1` 与 `docs.brief`：这部片终渲前要走完看片流程（[审片总页](creative-review/README.md)）。
- **复制**：模版的全部文件，模版的 `gitignore.txt` 写成作品的 `.gitignore`；跳过 `out/`、`node_modules/`、`__pycache__/` 与 `gitignore.txt` 里列出的生成物目录。
- **film.json v2**（模版和生成的作品均使用第 2 版，附录 C6）：`schemaVersion` 2、`id`＝名字、`route`＝注册表 id、`backend`、`output`（交付档位：`--profile` > 模版声明 > 注册表默认 `web-1080p24`）、`shots`（模版没写就整片一个镜头 `S1`）、`events`、`audio`、`deliveries`、`style`、`credits`、`aigc`（D11）、`gates`（look、animatic、final 三道，D08），以及路线自己的段（B 的 `native`、C 的 `cuecheck`）。旧 v1 模版可先用 `node engine/production/film.js upgrade <模版目录> --template --write` 迁移，再按提示补齐字段；迁移会把 `poster`（秒）换成 `posterFrame`（帧）。模版里有 `dur`、`fps`、`size`（v1 写法）时保留为兼容镜像，数值按 `output` 重写，供现有出片脚本读取；改时长或画幅要两处一起改。排版与 `engine/production/io.js` 的 `formatJson` 相同。
- **换帧率**：`--profile` 的帧率与模版不同时，镜头、事件、停顿、海报帧按比例换算并提示；按节拍（`beat`）写的事件不自动换算，退出 4。
- **校验后落盘**：先写进 `films/.new-*` 暂存目录；有 `engine/production/film.js` 时在暂存目录上跑 `film.js check --json`，通过才整体改名为 `films/<名字>/`；不通过退出 4、校验器自身出错退出 1，两种情况都不留目录。`--dry-run` 不写任何文件，也不调用校验器。
- **下一步**：取模版 film.json 的 `next`，没有就取注册表这条路线的 `next`；`--json` 的 `data.next` 给出 argv、环境变量与产物路径，编排器不用解析 shell。
- 退出码：0 成功；1 写盘失败或校验器自身出错；2 路线、名字、片名、档位不合法或目录已存在；4 模版、注册表或生成的 film.json 不合格；124 校验器超时（`--check-timeout <秒>`，默认 60）；130 / 143 被中断，已杀掉校验器、删掉暂存目录。

## 12. 仓库规范检查（`npm run check:repo`）

```sh
npm run check:repo                              # 全部规则；--json、--only <域或规则>、--list、--strict、--staged、--root <目录>
```

- 规则按域放在 `tools/repo-check/rules/<域>/`：`core` 由治理骨架维护；`comp`（合规）、`agent`（agent 执行层）、`render`、`spec`、`film`、`qa`、`baseline`、`env`、`route-a`、`route-b`、`route-c`、`route-d`、`cases` 由各自的工作包维护。写规则见 [tools/repo-check/core/README.md](../tools/repo-check/core/README.md)。
- core 规则：路线注册表、路线 id、四份手册的 8 节、三个模版、全部非 vendor Markdown 的链接与锚点、入口口径（四条路线、上游项目名、产品名不带 RTX、选路线的判据只在 `routes/README.md`）、入口预算与可达性、根目录 CLAUDE.md 桥接、作品的 film.json 与占位符、`films/` 不提交媒体、`routes/` `films/` `tools/` `engine/` 的路径只用 ASCII、`engine/` 模块的中文注释、脚本与文档命令能照抄执行、`cases/vendor/` 快照只读。每条规则在 `tests/governance/fixtures/violations.json` 里至少有一个违规夹具，`node --test tests/governance` 断言报出对应规则 id 并退出 4。
- 退出码：0 没有错误（可以有提示）；4 有规范错误；2 用法错误；1 有规则自身出错（结果不完整）。
- **限期豁免**：属主还没轮到改的存量问题记在 `tools/repo-check/core/waivers.json`（规则、文件、匹配文字、属主、原因）；命中的错误降为提示并标出属主，`--strict` 时不降。问题修好后条目不再命中，检查会提示删掉它：豁免只减不增。

## 13. 历史工程计划（`npm run plan:check`、`npm run plan:next`）

`docs/routes/work-plan.json` 归档了引擎与工具的早期工作计划（D06）。T 编号对应工程任务，H 编号对应工业级加固工作包。默认 `npm run check` 跳过工程计划查询。手动命令仍可查看历史记录，当前认领按本轮任务书执行。字段和历史状态见 [docs/routes/work-breakdown.md](routes/work-breakdown.md)。

```sh
npm run plan:check                              # = node tools/work-plan.mjs --check；--strict、--json、--now <ISO 日期>、--file <计划>
npm run plan:next -- --route c                  # = node tools/work-plan.mjs --ready；路线 a / b / c / d / shared，旧名也认
node tools/work-plan.mjs --verify-diff <任务>   # 基线（默认取认领记录）以来的改动是否都在写入范围里
node tools/work-plan.mjs --cards                # 按 JSON 生成 work-breakdown.md 的依赖总览与任务卡
```

- 默认查询以 2026-11-27 UTC 为归档时间。`--now` 可以指定时间，`--file` 查询自定义计划时默认使用当前时间。
- 退出码：0 合格（可以有提示）；4 计划不合格（结构错误、两个在办任务写入范围重叠、认领过期、证据或指引文件不存在；`--strict` 时可领取任务的重叠与输入里写错的路径也算）或 `--verify-diff` 有越界改动；2 未知路线（列出注册表合法取值）、未知任务、参数冲突；3 `--verify-diff` 时没有 git。
