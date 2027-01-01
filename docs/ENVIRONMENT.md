# 运行环境：安装、版本与常见问题

> 读者｜第一次在 macOS、Windows（PowerShell）或 Linux 上跑本仓库的人与 agent　状态｜生效　依据｜[决定 D09、D10](DECISIONS.md#D09)；要求的唯一来源是 [`tools/env/spec.json`](../tools/env/spec.json)，本页的版本表与环境变量表由 `repo-check` 的 env 规则对照它校验

## 装好环境

bash、zsh 与 PowerShell 写法相同。只做片的从 npm 装，进到放片子的文件夹里执行后两条：

```
npm install -g beiming-engine-server
beiming setup
beiming doctor --route a
```

要改引擎的检出仓库，在仓库根目录执行：

```
npm ci
npm link
beiming setup
beiming doctor --route a
```

- `npm link` 让 `beiming` 命令可用，只需一次；不想链接就把下面的 `beiming` 换成 `node tools/cli.mjs`。
- `beiming setup` 建好全部依赖：锁定版本的无头浏览器、所在目录内的 Python 3.12 虚拟环境 `.venv`；从 npm 装好的，还把当前文件夹变成做片目录（放进引擎文件，`films/` 归你），并补上装包时没装上的 B 路线渲染程序；在仓库里还装 npm 包。它是幂等的，第二次运行不下载任何东西。
- `beiming doctor` 只读体检。每一项给出「修复」命令，必需项不合格时退出码 3；照着修完再跑，直到退出码 0。`--route a|b|c|d` 只看某条路线需要的项。它也核对环境变量取值是否合规（`env.config`，和 core 启动时同一张登记表）、凭据目录 `~/.beiming` 与令牌文件的权限（`perm.home`、`perm.token`），并探测本机回环上的 ComfyUI（`loopback.*`，可选，`--quick` 不探测）。
- 仓库里脚本注册之前，直接运行同一个文件：`node tools/env/setup.mjs`、`node tools/env/doctor.mjs`。

新环境第一次跑 setup 大约 3 分钟：2026-11-10 在 macOS arm64 的全新克隆上实测 2 分 58 秒，其中下载浏览器 60 秒，Python 依赖下载 45 秒，加上第一次导入 70 秒（见「第一次为什么慢」）。第二次运行 0.8 秒，什么都不下载。doctor 第一次约 4 秒（含一次浏览器冷启动），之后约 2 秒。

## 版本要求

| 组件 | 要求 | 怎么锁定 | doctor 检查项 |
|---|---|---|---|
| Node.js | `>= 22.0.0`，推荐 24 | `.nvmrc`（24）；`package.json` 的 `engines` | `node.version` |
| npm 依赖 | 页面与离屏共用根依赖 `three@0.187.0`、gsap 3.15.1、playwright-core 1.63.0 | `package-lock.json`，`npm ci` 安装 | `npm.lock`、`playwright.core` |
| 无头浏览器 | chromium-headless-shell r1243（153.0.8010.12） | playwright-core 1.63.0 自带的版本表；setup 用仓库里的 playwright-core 安装 | `browser.headless-shell`、`browser.launch`、`gpu.renderer` |
| FFmpeg 与 ffprobe | 7 以上；必须有 libx264、aac 编码器，loudnorm、ebur128、apad、aresample、scale、format、fps、noise 滤镜，mp4 封装，concat 与 image2pipe 读入 | 系统安装（各平台命令见下文） | `ffmpeg.version`、`ffmpeg.components`、`ffprobe.version` |
| Python | 3.12 | `.python-version`；`requirements.in` → `requirements.lock`（macOS arm64、Windows x64、Linux x64，带哈希，只用二进制轮子） | `python.interpreter`、`python.packages` |
| 原生运行时（B 路线） | `0.1.0-checkout`（发版编好的由 `beiming install r3d` 装；改运行时源码的从仓内 `packages/r3d/` 构建，需 Cargo 与 Bun） | 发版编好的按 `engine/native/runtime-release.json` 核对 sha256，不用设变量；自己构建的由 `node engine/native/runtime.mjs build` 放到仓外缓存并用 `R3D_BIN` 指向 `bin/beiming-r3d`；`engine/native/runtime.lock.json` 锁定 `packages/r3d` 的 `sourceTree` git 树哈希，核对 `.beiming-runtime.json`、`share/beiming_r3d/VERSION` 与可执行文件及动态库 sha256 | `r3d.runtime`（`--route b`） |
| 路径追踪运行时（D 路线） | 0.1.1-beiming.1 | `BEIMING_PT_BIN` 或默认缓存 `~/.cache/beiming/pathtrace/<版本>/bin/threert-render`；可执行文件的 sha256 与 `engine/pathtrace/runtime.lock.json` 按平台锁定值核对 | `pathtrace.runtime`（`--route d`） |
| Blender（帧源 / 标准答案机 / 资产工具） | 5.2.3（LTS 主锁）；历史参考 4.5.16（5090 OIDN 2.3.3 档所用；01 重制片当时出片用 4.5.11，仅作历史记录，见 [D15](DECISIONS.md#D15)） | `BEIMING_BLENDER`、macOS `/Applications/Blender.app` 或 PATH；可执行文件的 sha256 与 `tools/env/spec.json` 的 `blender.knownBinaries` 按平台登记值核对（未采集或不一致则告警）；Linux x64 可用 `node tools/env/fetch-blender.mjs --dir <目录>` 取官方包并核对包与主程序两个 sha256（CI 的 `blender` 任务就这样装） | `blender.runtime` |

锁文件里的 Python 包：numpy 2.5.4、scipy 1.18.1、soundfile 0.14.0、soxr 1.1.0、pillow 13.0.0、fonttools 4.68.0、brotli 1.2.1（A 路线字体子集化），以及它们的依赖。完整清单与哈希见 [`requirements.lock`](../requirements.lock)。三个目标平台解析出同一组版本，且都有 Python 3.12 的二进制轮子（`node tools/env/lock.mjs --check` 核对）。在锁定环境里重建《北冥》混音，`out/mix.wav` 的 sha256 是 `aebcb955d73e…`，与 numpy 2.5.3 的旧环境逐字节相同（2026-11-10，macOS arm64）；各平台的混音金标准由声音链路维护。

QA 还会用到 blackdetect、freezedetect、signalstats、select、gblur、ssim、psnr 滤镜和 framemd5 封装；缺了只告警。Playwright 安装浏览器时会顺带下载一个精简版 ffmpeg，它没有 libx264，不能用来出片，doctor 会指出来。

## 平台

| 平台 | 状态 | GPU 后端（`BEIMING_ANGLE`） | 说明 |
|---|---|---|---|
| macOS arm64 | 2026-11-10 全新克隆实测：只装 Node 时 doctor 退出 3 并给出修复顺序；setup 之后 doctor `--gpu required` 退出 0；流水线不测 macOS，每次发版前由维护者在真机上实测 `setup`、`doctor`，并用 npm 装好的包出 A、C 路线的片、经 mcp 出片（[发版手册](RELEASING.md)步骤 1） | `metal`（默认） | 主力开发机 |
| Windows x64（NVIDIA RTX 工作站） | 锁文件已按此平台解析（都有二进制轮子）；`core.autocrlf=true` 的全新克隆在 macOS 上模拟实测（归档以外没有 CRLF）；改到环境或随包文件的合并请求，流水线都在没有显卡的 Windows Server 2025 上实测 `setup`、`doctor`，并用 npm 装好的包在带中文和空格的文件夹里出 A、C 路线的片（软件渲染，`env-smoke`）；工作站上尚待实测 | `vulkan` | 主力出片机，见 [RTX 工作站](RTX工作站.md)；常规出片封装（`engine/render/lib/mux.mjs`）与声音重建（`audio/build.py`）已默认走 Node / Python，不再要求把 `Git\bin` 加进 PATH |
| Linux x64 | 锁文件已按此平台解析；改到环境或随包文件的合并请求，流水线都实测 `setup`、`doctor`，并用 npm 装好的包出 A、C 路线的片（软件渲染，`env-smoke`） | 有 NVIDIA 用 `vulkan`；没有显卡时用 `swiftshader`，按软件渲染记录 | 需要系统库与中文字体 |

下面三节里的 `npm ci`、`npm link` 只有检出仓库时才要；从 npm 装好的，装完系统软件后进到放片子的文件夹，从 `beiming setup` 开始。

## 安装：macOS

```bash
brew install node@24 ffmpeg uv     # 已有 Node 22 以上可以不装 node@24
npm ci
npm link
beiming setup
beiming doctor --route a
```

- 不需要系统里有 Python 3.12：uv 会自动下载一份放进 `.venv`。不装 uv 时，setup 改用 `python3.12 -m venv`（`brew install python@3.12`）。
- Homebrew 的 Python 禁止直接 `pip install`（报 externally-managed-environment），所以不要照旧文档执行 `pip install -r requirements.txt`，一律用 setup。

## 安装：Windows（PowerShell）

```powershell
winget install --id OpenJS.NodeJS.LTS -e
winget install --id Gyan.FFmpeg -e
winget install --id astral-sh.uv -e
winget install --id Git.Git -e
# 重开 PowerShell 让 PATH 生效，然后在仓库根目录：
git config core.autocrlf false
git config core.quotepath off
npm ci
npm link
beiming setup
beiming doctor --route a
```

```bash
# Git Bash 里命令相同（winget 需在 PowerShell 或 cmd 里执行）：
git config core.autocrlf false && git config core.quotepath off
npm ci && npm link && beiming setup && beiming doctor --route a
```

- **克隆到短的英文路径**，例如盘符根下一两级的 `D:\<英文目录>\repo`。中文路径下部分老工具会出编码问题，过长的路径会撞上 Windows 的路径长度限制。
- **换行**：仓库的 `.gitattributes` 已经让文本一律按 LF 检出，`core.autocrlf` 设成什么都不影响；上面那条 `git config core.autocrlf false` 是给旧检出的保险。
- **Python**：Windows 上通常没有 `python3` 命令，`python` 可能只是应用商店的空壳。仓库的 npm 脚本与文档统一经 `node tools/env/py.mjs` 启动 Python，它会找到 `.venv`；自己调用时也这样写：`node tools/env/py.mjs tools/casebook.py list`。
- **中文输出**：`py.mjs` 固定 `PYTHONUTF8=1`、`PYTHONIOENCODING=utf-8`，重定向到文件或管道时不会再报 `UnicodeEncodeError: 'gbk'`（用 `PYTHONIOENCODING=gbk` 模拟中文 Windows 实测：`node tools/env/py.mjs tools/casebook.py list > x.txt` 退出 0，直接用 Python 运行退出 1）。直接调用 Python 时先设 `$env:PYTHONUTF8 = '1'`。
- **sh（仅兼容壳与 `.sh` 声音脚本用）**：常规 A/B/C/D 出片与声音重建不再依赖 `sh`——A 模版的 `build.sh` 已删，`engine/render/build.mjs` 与 `audio/check.py` 已默认走 Node 版封装 `engine/render/lib/mux.mjs`，B 的 `native.mjs` 直接调 ffmpeg，《北冥》自己的声音走 `audio/build.py`（`beiming audio build`，只在引擎仓库里用），`tools/film/lib/session.mjs` 仅在声音脚本为 `.sh` 时才把 `sh` 列入预检（清单见下文「sh 入口盘点」）。只有在直接运行保留的 `.sh` 兼容壳，或运行带 `.sh` 声音脚本的命令（例如 `npm run beiming:build` 默认传 `--audio audio/build.sh`；新作品用 `.py` 声音脚本不需要）时才需要 POSIX `sh`。装 Git for Windows 后工具会经 `findSh()` 自动找到 `Git\bin\sh.exe`，**不要求**把 `Git\bin` 加进 PATH（也不要把 `Git\usr\bin` 加进 PATH：那里的 `find`、`sort` 会盖掉 Windows 自带的同名命令，而且直接用 `usr\bin\sh.exe` 时脚本里找不到 sed、awk）。Git 装在非默认位置时设 `$env:BEIMING_SH`。
- **PowerShell 拦截 npm、beiming**：报「此系统上禁止运行脚本」时，把命令里的 `npm`、`beiming` 换成 `npm.cmd`、`beiming.cmd`，或者由你自己决定是否执行 `Set-ExecutionPolicy -Scope CurrentUser RemoteSigned`。
- 设环境变量用 `$env:名字 = '值'`（只对当前窗口有效），不要照抄 bash 的 `名字=值 命令` 写法。

## 安装：Linux

```bash
# Node 24：nvm install 24（或发行版 / NodeSource 包）；uv：
curl -LsSf https://astral.sh/uv/install.sh | sh
# FFmpeg 7 以上：Ubuntu 25.04+ 可以 sudo apt-get install ffmpeg；更早的发行版用静态版（例如 johnvansickle.com 的 release 版），解压后加进 PATH
sudo apt-get install fonts-noto-cjk
npm ci
npm link
beiming setup --with-deps           # --with-deps：同时装无头浏览器需要的系统库（要 sudo）
beiming doctor --route a
```

- 没有显卡的机器（包括 CI）上 WebGL 走 SwiftShader 软件渲染：能出片但每帧 2–4 秒，画面与硬件渲染有细微差别。doctor 默认只告警；交付渲染加 `--gpu required` 让它直接失败。
- 有 NVIDIA 显卡时设 `BEIMING_ANGLE=vulkan`，并确认装了 Vulkan 运行库（`libvulkan1`）与驱动。
- 没有中文字体时，页面字体子集缺的字会回退成方块；doctor 的 `fonts.system-cjk` 一项会提示。

## setup 做了什么

| 步骤 | 做什么 | 什么时候跳过 |
|---|---|---|
| 引擎（做片目录） | 把引擎文件从安装包放进当前文件夹，`node_modules` 链接到安装包的依赖；文件夹里已有同名的别的文件就列出来、什么都不写 | 已经是装的这一版 |
| npm（仓库） | `npm ci` | `node_modules` 与 `package-lock.json` 一致；`node_modules` 是指向别处的链接时拒绝改动并退出 3 |
| 浏览器 | `node node_modules/playwright-core/cli.js install chromium-headless-shell`，Linux 加 `--with-deps` 时带系统库 | r1243 已装全（有 `INSTALLATION_COMPLETE` 标记） |
| Python | 有 uv：`uv venv --python 3.12 .venv`，再 `uv pip sync --require-hashes --only-binary :all: --compile-bytecode requirements.lock`；没有 uv：`python3.12 -m venv .venv`，再 `pip install --require-hashes --only-binary :all: -r requirements.lock`；装完导入一次核心模块；`.venv` 里写一个 `.gitignore`，整个虚拟环境不进 git | `.venv` 是 setup 建的、Python 3.12、记录的锁文件哈希与现在一致，且核对通过 |
| git（做片目录） | `git init`，只跟踪 `films/`；B 路线的渲染程序按 git 目录认作品放在哪 | 已经在 git 仓库里，或没有装 git |
| 钩子（仓库） | `git config core.hooksPath .githooks` | 仓库里没有 `.githooks/`，或已经设好 |
| 渲染程序（做片目录） | 装包时没跟着装上的，在这里从 GitHub Releases 下载 B 路线的现成渲染程序；装不上只提醒，不算失败 | 已经装好，或设了 `BEIMING_SKIP_R3D_INSTALL` |

- `--dry-run` 只列出每一步会做什么，不下载、不写文件。`--json` 输出 C2 信封（`steps` 字段是每一步的结果）。
- `.venv` 不是 setup 建的、又不能用（例如 Python 版本不对）时，setup 不会擅自删除，会退出 3 并提示 `--recreate-venv`。
- 被 Ctrl+C 打断时会结束所有子进程；重跑会从没完成的步骤继续。
- 退出码：0 成功；2 用法错误；3 缺前置条件（Node 太旧、没有 uv 也没有 Python 3.12）；1 某一步失败；124 超时；130 / 143 被中断。

## doctor 怎么读

每一项一行：`OK`、`FAIL`、`WARN`、`INFO`、`SKIP`，后面是检查项编号、实际找到的东西；不合格的项另有「修复」一行，可以直接复制执行。必需项不合格时，最后一段「按顺序执行」把修复命令排好顺序：系统级安装（brew、winget、apt、uv）在前，`npm ci` 一类的修复合并成一步 `beiming setup`，最后重跑 doctor。`--json` 时 stdout 只有一个对象，`checks` 是全部检查项（每项含 `id`、`ok`、`required`、`found`、`expected`、`fix`），`nextSteps` 是同一份顺序。

| 选项 | 作用 |
|---|---|
| `--route a\|b\|c\|d` | 只看某条路线需要的项；可以重复或用逗号分隔。不写时检查通用项，B 路线与 D 路线的专用运行时只作提示 |
| `--gpu required` | 要求硬件 GPU：软件渲染，或者有 NVIDIA 显卡却落到核显，都判失败 |
| `--quick` | 不启动浏览器、不导入 Python 模块、不跑案例库校验，约 1 秒 |
| `--out <文件>` | 另把报告写到文件 |

出片入口在渲染第一帧之前调用 [`tools/env/preflight.mjs`](../tools/env/preflight.mjs)：只查文件、版本与可执行程序，1 秒内给出缺什么、怎么补。命令行用法：`node tools/env/preflight.mjs --need browser,ffmpeg,python:audio`。

## Python 从哪里来

所有工具按同一顺序找解释器，第一个能运行的就用（实现：[`core/foundation/python.mjs`](../core/foundation/python.mjs)）：

`BEIMING_PYTHON` → `BEIMING_PY` → `PYTHON` → 仓库的 `.venv` → `python3` → `python` → `py -3.12` → `py -3`

- 显式设置的变量或 `.venv` 坏了会直接报错（退出码 3），不会悄悄换成别的解释器。
- `PYTHON` 也是 node-gyp 读的变量。如果全局设过它，它会盖过仓库的 `.venv`，doctor 会提示取消。
- 看当前选中了哪个：`node tools/env/py.mjs --which`。

## 环境变量

doctor 的 `env.vars` 一项会列出当前生效的变量，并提示 `BEIMING_`、`BNE_`、`R3D_`、`THREERT_` 开头却不在下表里的变量（多半是拼错）。下表与 [`tools/env/spec.json`](../tools/env/spec.json) 一一对应；生产代码（含 `beiming/`、`engine/`、`tools/`、`routes/`、`.githooks/` 等目录以及 Rust `.rs` 源码）新读一个变量而没有登记，`repo-check` 会报错。

| 变量 | 归属 | 作用 | 默认 |
|---|---|---|---|
| `BEIMING_ANGLE` | 渲染（engine/render） | 无头浏览器的 ANGLE 后端：metal / vulkan / gl / d3d11 / swiftshader / default | macOS metal、Windows vulkan、Linux 不传参数；写错或平台不对时渲染器退出 2 |
| `BEIMING_CHROME` | 渲染（engine/render） | 改用指定的浏览器可执行文件 | 锁定的 headless shell 153；不设最好，换浏览器会破坏跨机器一致性 |
| `BEIMING_READY_TIMEOUT` | 渲染（engine/render） | 等页面声明 `window.READY` 的上限（秒） | 180 |
| `BEIMING_FRAME_TIMEOUT` | 渲染（engine/render） | 单帧 `render(t)` 的上限（秒），超时按失败处理 | 60 |
| `BEIMING_GPU` | 渲染（engine/render） | `--gpu` 的默认值：required（软件渲染判失败，退出 3）/ any（允许并记提示）/ software-ok（CI、没有 GPU 的机器、资产烘焙） | required |
| `BEIMING_SLOT_DIR` | 渲染（engine/render） | 机器级渲染槽位的目录（多个渲染排队用） | <系统临时目录>/beiming-render-slots-<用户> |
| `BEIMING_SLOT_HELD` | 渲染（engine/render） | 设为 1 表示外层调度已替这次渲染占了槽位，渲染器不再另占 | 不设 |
| `BEIMING_GPU_BUSY_UTIL` | 渲染（engine/render） | 共享 GPU 守卫：任一 NVIDIA 卡占用率（%）高于它就排队等（B 路线 `native.mjs` 退出 5） | 10 |
| `BEIMING_GPU_MIN_FREE_MB` | 渲染（engine/render） | 共享 GPU 守卫：任一 NVIDIA 卡空闲显存（MB）低于它就排队等 | 2048 |
| `WORKERS` | 渲染（engine/render） | `build.sh` 1080p 出片时并行的浏览器数 | 4 |
| `WORKERS_4K` | 渲染（engine/render） | `build.sh --4k` 时并行的浏览器数 | 8 |
| `BEIMING_USAGE_RECEIPT` | 渲染（engine/render） | 远端派发代理或编排器传给渲染命令的独立固定大小用量回执文件路径（原子写入最终显卡秒、`costGap` 与已核验批次小计，不受 stdout 截断或工作树清理影响；由工具设置，不要手动设） | 不设 |
| `BEIMING_OUTPUTS_MANIFEST` | 渲染（engine/render） | 远端派发代理传给仓库命令行的独立完整产物清单文件路径（原子写入信封 `outputs` 列表，防止海量静帧撑爆 stdout 尾部缓冲导致产物无法核验；由工具设置，不要手动设） | 不设 |
| `BEIMING_VITE_DIR` | 离线打包（tools/standalone） | 显式指定另目录安装的 `vite` 与 `vite-plugin-singlefile` 解析根；不设时使用仓库正常模块解析，缺包则走纯 Node 内联器 | 不设 |
| `BEIMING_PIPELINE_SERIAL` | 出片编排（tools/film） | 设为 `1` / `true` / `yes` 时关闭出片管线内 `(mix -> cuecheck)` 与 `video`/`pathtrace` 的并发支路，强制按步骤顺序串行执行（排障与回归比对用） | 不设（默认允许相邻分支并发） |
| `BEIMING_OFFSCREEN_WORK_ROOT` | 离屏出片（engine/offscreen） | 指定离屏出片允许读取作品模块的受控外部根目录（经 `realpath` 与包含校验防符号链接逃逸）；空字符串/纯空白视作未设置（绝不解析为 cwd）；CLI `--work-root` 优先 | 不设（默认回退包根目录） |
| `BEIMING_FILMS_ROOT` | 离屏出片（engine/offscreen） | `BEIMING_OFFSCREEN_WORK_ROOT` 未设时使用的受控作品根目录回退变量（优先级：`--work-root` > `BEIMING_OFFSCREEN_WORK_ROOT` > `BEIMING_FILMS_ROOT` > 包根目录）；空字符串/纯空白视作未设置（绝不解析为 cwd） | 不设（默认回退包根目录） |
| `BEIMING_OFFSCREEN_DAEMON` | 离屏出片（engine/offscreen） | 控制 `offscreen render/stills/probe/profile` 是否连本机常驻守护进程（`1`/`auto` 连不上退回冷启动，`on`/`required` 必须连上，或写 socket 路径）；CLI `--daemon` 优先 | 不设（默认 `off`，一次性进程） |
| `BEIMING_OFFSCREEN_SOCKET` | 离屏出片（engine/offscreen） | 覆写离屏守护进程默认的本机 Unix Domain Socket / Windows Named Pipe 路径；类 Unix 上父目录须为本人所有、非符号链接、权限 0700，否则守护进程拒绝监听 | `$XDG_RUNTIME_DIR/beiming-offscreen.sock`（无则 `<临时目录>/beiming-offscreen-<uid>/daemon.sock`；Windows 为带仓库与用户名哈希的命名管道，只有系统默认访问控制） |
| `BEIMING_SHADER_CACHE` | 离屏出片（engine/offscreen） | 驱动级着色器磁盘缓存开关；设为 `0`/`off`/`false` 时不自动配置到仓库 `.cache/` | 启用（不设则自动配置） |
| `BEIMING_SHADER_CACHE_DIR` | 离屏出片（engine/offscreen） | 覆写离屏出片驱动级着色器磁盘缓存根目录（下分 `nvidia/` 与 `mesa/`） | 仓库根 `.cache/offscreen-shader-cache`（已 git 忽略） |
| `BEIMING_VAAPI_DEVICE` | 离屏出片（engine/offscreen） | 显式钉选 VAAPI 硬件编码器使用的 DRI render 节点（仅允许 `/dev/dri/renderD<数字>`，非法值 Fail-Closed 报错） | 不设（自动按编号探测 `/dev/dri/renderD*`） |
| `__GL_SHADER_DISK_CACHE` | 离屏出片（NVIDIA 驱动） | NVIDIA Vulkan/GL 磁盘着色器缓存开关；未设时 `load.mjs` 自动置 `1`，显式 `0` 尊重用户设置 | `1`（由 `load.mjs` 补全） |
| `__GL_SHADER_DISK_CACHE_PATH` | 离屏出片（NVIDIA 驱动） | NVIDIA 驱动磁盘着色器缓存目录；未设时 `load.mjs` 自动落盘到 `<BEIMING_SHADER_CACHE_DIR>/nvidia` | `.cache/offscreen-shader-cache/nvidia` |
| `__GL_SHADER_DISK_CACHE_SKIP_CLEANUP` | 离屏出片（NVIDIA 驱动） | 防止 NVIDIA 驱动因默认容量阈值自动清空磁盘着色器缓存 | `1`（由 `load.mjs` 补全） |
| `MESA_SHADER_CACHE_DIR` | 离屏出片（Mesa 驱动） | Mesa Vulkan/GL 磁盘着色器缓存目录；未设且未禁用时 `load.mjs` 自动指向 `<BEIMING_SHADER_CACHE_DIR>/mesa` | `.cache/offscreen-shader-cache/mesa` |
| `MESA_SHADER_CACHE_DISABLE` | 离屏出片（Mesa 驱动） | 设为 `true`/`1` 时禁用 Mesa 磁盘着色器缓存，`load.mjs` 不再覆盖 `MESA_SHADER_CACHE_DIR` | 不设 |
| `FFMPEG` | 编码 | ffmpeg 可执行文件（完整路径）。`engine/render`（video / shots / mux）与 `tools/env` 都经 `ffmpegBins` 解析；`build.sh`、`audio/check.py` 仍从 PATH 调用 | PATH 里的 ffmpeg |
| `FFPROBE` | 编码 | ffprobe 可执行文件，识别范围同上 | PATH 里的 ffprobe |
| `BEIMING_PYTHON` | Python | 指定解释器（正式名，优先级最高） | 按上一节的顺序查找 |
| `BEIMING_PY` | Python | `BEIMING_PYTHON` 的别名（历史脚本与命令行习惯沿用） | 同上 |
| `PYTHON` | Python | 旧写法：sh 入口与 B 路线 prepare 用它指定解释器 | `python3`（Windows 上 prepare 用 `python`） |
| `PYTHONPATH` | Python | py.mjs 与 B 路线 prepare 把仓库根加到最前面，脚本里可以直接 `import engine.audio` | 由工具设置 |
| `PYTHONUTF8` | Python | py.mjs 固定设为 1 | 由工具设置 |
| `PYTHONIOENCODING` | Python | py.mjs 固定设为 utf-8，覆盖外部的 gbk 等设置 | 由工具设置 |
| `BEIMING_SAMPLES` | 声音 | CC0 采样库目录；只有重渲配乐（`sh audio/build.sh --score`）需要 | 不设，用 `audio/score_cache.npz` |
| `BEIMING_POLYHAVEN_CACHE_DIR` | 资产 | Poly Haven CC0 资产缓存目录（`npm run assets:polyhaven -- fetch` 下载到这里）；必须在仓库外，`--cache-dir` 可覆盖 | 不设时用 `BEIMING_CC0_CACHE_DIR/polyhaven`，再不设用 `~/.cache/beiming/polyhaven` |
| `BEIMING_CC0_CACHE_DIR` | 资产 | 仓外 CC0 资产根目录（兼容 `cc0-assets/` 布局），Poly Haven 取它下面的 `polyhaven/` | 不设 |
| `BEIMING_CJK_FONT` | 声音 | 声音自检图（`engine/audio/scope.py`）用的中文字体文件；找不到系统中文字体时设它 | 按 macOS、Windows（`%WINDIR%\Fonts`）、Linux 的常见位置查找 |
| `BEIMING_MIX_READY_FILE` | 声音 | 测试就绪信号：`audio/mix.py` 顶层导入与信号处理器就位后向该路径落一个就绪文件（`tests/audio/test_audio_beiming.py` 的中断测试用），不要手动设 | 不设（正常构建不受影响） |
| `BEIMING_AUDIO_OUT` | 声音 | 统一出片传给作品声音脚本的输出 wav 路径（`out/<运行号>/audio/mix.wav`），不要手动设 | 由统一出片设置；单独跑 `sound.py` / `mix.py` 时写 `films/<名>/out/mix.wav` |
| `BEIMING_AUDIO_STEMS` | 声音 | 统一出片传给作品声音脚本的分轨输出目录（`out/<运行号>/audio/stems`），不要手动设 | 由统一出片设置；单独跑声音脚本时写 `<mix.wav 所在目录>/stems` |
| `BEIMING_AUDIO_LOCK` | 声音 | 统一出片在作品目录存在 `audio.lock.json` 时传给声音脚本的锁定文件路径，不要手动设 | 由统一出片设置（作品目录无 `audio.lock.json` 时不设） |
| `BEIMING_DIALOGUE_DIR` | 声音 | 统一出片自动合成 `dialogue.json` 后传给作品声音脚本的对白产物目录（含 `voice.wav`、`voice.json`），不要手动设 | 由统一出片设置（没有对白时为空） |
| `BEIMING_KINEMATICS` | 声音 | 统一出片开启 `audio.telemetry` 时传给作品声音脚本的逐帧画面遥测路径（`out/<运行号>/kinematics.json`），不要手动设 | 由统一出片设置（未开启遥测时为空） |
| `BEIMING_ACESTEP_URL` | 声音（ACE-Step 1.5） | `beiming audio music`（`engine.audio.music_gen`）的 ACE-Step 1.5 Cover 配乐服务端地址；`--endpoint` 优先，未设时可用 `--ssh` 建临时本地端口转发 | 不设（离线导引轨 `--provider guide` 不需要） |
| `BEIMING_SUNO_MCP_URL` | 声音（Suno MCP） | `beiming audio music`（`engine.audio.music_gen`）在 `--provider suno` 时连接的本地 Suno MCP 服务端地址；`--endpoint` 优先 | `http://127.0.0.1:3425/mcp/suno` |
| `BEIMING_NVCC` | 声音 | ERB 再合成 GPU 内核的编译器 nvcc 的路径（`engine/audio/erb/gpu.py`）；未设时按 PATH 找，再试 `/opt/cuda/bin` 与 `/usr/local/cuda/bin`；都没有时 GPU 执行器不可用，自动退回 CPU | 不设（按 PATH 找 nvcc） |
| `BEIMING_ERB_CACHE` | 声音 | ERB 再合成 GPU 内核编译产物的缓存目录（文件名带源码、nvcc 版本与 GPU 型号的哈希，换了任何一项就重新编译） | 仓库根的 `.cache/erb`（已被 git 忽略） |
| `BEIMING_AUDIO_L2_PYTHON` | 声音 | L2 声源铸造厂（npm run audio:foundry）推理子进程用的隔离 venv 解释器，要装 torch 与上游 moss_soundeffect_v2；--python 优先；--ssh 时是远端路径；不要用主仓 .venv | 不设（全部命中缓存时不需要，真生成时缺它退出 3） |
| `BEIMING_AUDIO_L2_MODEL_DIR` | 声音 | L2 声源铸造厂的 MOSS-SoundEffect-v2.0 权重目录（--model-dir 优先；--ssh 时是远端路径） | 不设（全部命中缓存时不需要） |
| `BEIMING_AUDIO_L2_PKG` | 声音 | L2 声源铸造厂的上游 MOSS-TTS 克隆目录（含 moss_soundeffect_v2 包，--pkg-dir 优先；--ssh 时是远端路径） | 不设（包已装进隔离 venv 时不需要） |
| `BEIMING_AUDIO_L2_CACHE` | 声音 | L2 声源铸造厂的 SHA256 缓存目录（--cache 优先） | 仓库根的 .cache/audio-foundry（已被 git 忽略） |
| `BEIMING_AUDIO_L2_WORKER` | 声音 | 覆盖 L2 推理子进程脚本的路径，只给测试与排障用（离线单测用它换成不依赖 torch 的 mock） | 不设（用 engine/audio/foundry_worker.py） |
| `CUDA_VISIBLE_DEVICES` | 声音（CUDA） | L2 推理子进程按 --gpu 在 import torch 之前写入，限定它只看见指定序号的 GPU（子进程内设置，不读取你的值） | 由 --gpu 设置（默认 0） |
| `HF_HUB_OFFLINE` | 声音（Hugging Face） | L2 推理子进程默认写入 1（权重在本地目录，不联网）；你已设置则不覆盖 | 1（由子进程设置） |
| `TRANSFORMERS_OFFLINE` | 声音（Hugging Face Transformers） | L2 推理子进程默认写入 1（权重在本地目录，不联网）；你已设置则不覆盖 | 1（由子进程设置） |
| `BEIMING_FPS` | 声音 | 统一出片传给声音脚本的帧率；A 模版 `sound.py` 与 `film.json` 不一致时退出 4 | 由统一出片设置 |
| `BEIMING_FRAMES` | 声音 | 统一出片传给声音脚本的总帧数，核对方式同上 | 由统一出片设置 |
| `FREESOUND_TOKEN` | 声音（Freesound） | Freesound API Key；仅在用 `tools/fetch_sfx.py` 搜索或下载 CC0 真实录音音效（供 `audio/mix.py --real-sfx`）时需要 | 不设（默认合成音效不需要） |
| `MINIMAX_API_KEY` | 声音（MiniMax） | MiniMax 云端语音合成（`engine.audio.voice`，`provider=minimax`）的 API Key；也可存入系统钥匙串 `beiming-minimax` | 不设（离线 `synthetic`/`say`/`command` 不需要） |
| `BEIMING_MINIMAX_KEY` | 声音（MiniMax） | `MINIMAX_API_KEY` 的备用名；未设 `MINIMAX_API_KEY` 时由 MiniMax 配音适配层读取 | 不设 |
| `BEIMING_SFX_CONFIG` | 声音 | 通用 BYO 音效库配置文件路径（支持多目录 `roots`、许可白名单与缓存目录设置） | `~/.config/beiming/sfx.json` |
| `BEIMING_SFX_ROOT` | 声音 | BYO 音效库本地/内网共享盘根目录覆盖（优先级高于 `sfx.json`；支持多路径分隔；`engine/audio/real-sfx` 只取第一个路径） | 不设 |
| `BEIMING_SFX_INDEX` | 声音 | `engine/audio/real-sfx` 的音效索引文件（SQLite FTS5 `items` 表或 JSON 夹具） | 不设（命令行必须给 `--sfx-index`） |
| `BEIMING_SFX_CACHE` | 声音 | 音效库本地 SQLite FTS5 索引与音频缓存目录（`tools/sfx_library.py` 的 `--cache-dir` 优先） | `~/.cache/beiming/sfx` |
| `BEIMING_SFX_POLICY` | 声音 | 统一声源路由层（`resolve_sfx`）默认路由策略：`real_first`（默认）或 `gpu_bne_first`（非法值 Fail-Closed） | `real_first` |
| `BEIMING_SFX_OFFLINE` | 声音 | 设为 `1` 时强制统一声源路由层离线运行，跳过 `tier2_freesound` 等在线拉取源并平滑回退 | 不设（默认仅在显式提供在线源时触发） |
| `BEIMING_FONT_CACHE` | 字体（tools/fonts） | 原始 OFL 字体的缓存目录（`fetch` 下载、`subset` 子集化、D 路线画片名都读它）；多个检出可以共用一份 | 仓库根的 `.cache/fonts`（已被 git 忽略） |
| `BEIMING_PLATES_MIRROR` | 共享图（tools/plates） | 共享底板与画风参考图拉取镜像基址覆写（仅允许 `https` 或本机回环 `http`，仍逐字节核对登记的 SHA-256，显式设置时不回落公网） | 不设（默认从 `raw.githubusercontent.com/zz8011/beiming-engine` 按版本标签与 `main` 拉取） |
| `BEIMING_SH` | 过渡期 sh | POSIX sh 的完整路径（Windows 上 Git for Windows 装在非默认位置时用）；常规出片已默认走 Node / Python，仅直接调用 `.sh` 兼容壳或 `.sh` 声音脚本时需要 | PATH 里的 sh；Windows 上自动查找 Git for Windows 的 `bin\sh.exe` |
| `R3D_BIN` | B 路线 | 原生运行时（`beiming-r3d`）可执行文件完整路径；不设时自动发现 `beiming install r3d` 安装到默认缓存的发版运行时（安装目录含 `bin/`、`share/beiming_r3d/VERSION` 与 `.beiming-runtime.json`） | 不设（还没装时运行 `beiming install r3d`；在引擎仓库里也可以用 `beiming b build-runtime` 自己构建再设） |
| `BEIMING_R3D_MIRROR` | B 路线 | `beiming install r3d`、`beiming setup` 与 `postinstall` 拉取预编译 `beiming-r3d` 归档的镜像基址覆写（`--mirror` 优先；仍按 `engine/native/runtime-release.json` 严格校验 SHA-256） | 不设（默认 GitHub Releases `releaseBase`） |
| `BEIMING_SKIP_R3D_INSTALL` | B 路线 | 设为 `1` / `true` 时，npm `postinstall` 和 `beiming setup` 跳过自动拉取预编译 `beiming-r3d`（不影响之后手动执行 `beiming install r3d`） | 不设 |
| `BEIMING_R3D_AUDIO_MUTE` | B 路线 | 原生运行时静音开关；`native.mjs` 默认传 `1` 使渲染与测试保持静音，设 `0` 取消静音 | `1`（由 `native.mjs` 补全） |
| `BEIMING_R3D_GOAL_RENDER` | B 路线 | 原生渲染结束后的目标检查开关；`native.mjs` 渲染无声中间视频 `native.mp4` 时设为 `0`，成片检查由 `beiming-r3d floor` 单独执行 | `0`（由 `native.mjs` 设置） |
| `BEIMING_R3D_MEDIA` | B 路线 | 渲染程序的编解码后端；`native.mjs` 固定设为 `ffmpeg`（libx264 编码、FFmpeg 解码），环境里写的值不生效 | `ffmpeg`（由 `native.mjs` 固定） |
| `BEIMING_R3D_NV` | B 路线 | 渲染程序改用 NVENC 的开关；`native.mjs` 启动渲染程序前删掉它 | 不设 |
| `CARGO_TARGET_DIR` | B 路线（Cargo） | `engine/native/r3d-target.mjs` 的 Cargo 编译缓存目录（`--target-dir` 与 `BEIMING_R3D_TARGET_DIR` 优先）；默认 Linux 优先 `/mnt/data2` 共享目录，否则回退仓库外缓存 | Linux `/mnt/data2/r3d-target` 或 `<缓存>/beiming/r3d-target` |
| `BEIMING_R3D_TARGET_DIR` | B 路线（Cargo） | `packages/r3d` 构建与 `tools/r3d-test.mjs` 的共享 Cargo target 目录覆写（优先级高于 `CARGO_TARGET_DIR`，低于 `--target-dir`） | 不设 |
| `BEIMING_SHOWCASE_DIR` | B 路线（门禁） | 显式指定 showcase 目录以启用 `r3d-target-guard` 防污染门禁校验（未设时沿 cwd 自动向上探测 `beiming-showcase`） | 不设 |
| `BEIMING_R3D_KEEP_DEBUG` | B 路线（Cargo） | 设为 `1`/`true` 时在 Linux 上保留 Cargo release debuginfo（关闭默认减重策略，供线表排障按需开启） | 不设 |
| `CARGO_PROFILE_RELEASE_DEBUG` | B 路线（Cargo） | Cargo release profile 的 debuginfo 级别覆写；未设置时在 Linux 默认注入 `0` 以降低 ext4 磁盘占用 | Linux 默认 `0` |
| `CARGO_PROFILE_RELEASE_STRIP` | B 路线（Cargo） | Cargo release profile 的 strip 策略覆写；未设置时在 Linux 默认注入 `debuginfo`（绝不触碰 macOS 以保留 JIT entitlement） | Linux 默认 `debuginfo` |
| `BNE_ALLOW_VERSION` | B 路线 | 临时放行光追外部后端 rt 与外置网格整备工具 cond 的未验证版本（B 路线原生运行时已改用源码树锁，不读取此变量） | 不设 |
| `BNE_RT_BIN` | B 路线 | 光追外部后端 rt（实验）的渲染器可执行文件的完整路径；渲染器不随仓库分发，版本与哈希按 `engine/native/rt.lock.json` 核对 | 不设（只有用 `npm run b:rt` 时需要） |
| `BNE_COND_BIN` | B 路线 | 外置网格整备工具 cond（实验）的可执行文件的完整路径；工具不随仓库分发，版本按 `engine/native/cond-cli.lock.json` 核对 | 不设（只有用 `npm run b:cond`、在 `film.json` 的外部模型上写 `condition`，或 `npm run eval:stress -- --cond-pipe` 时需要） |
| `VORK_CACHE_DIR` | B 路线 | 光追外部渲染器自己的着色器缓存目录（变量名是上游渲染器定的）；`npm run b:rt -- render` 没设时替它设成本机缓存下的 ASCII 路径 | 不设 |
| `WGPU_BACKEND` | B 路线（wgpu） | 原生运行时的图形后端；与 `BEIMING_ANGLE` 是两套设置 | Windows 上 native.mjs 设为 vulkan |
| `COMFY_URL` | B 路线 | 共享 GPU 检查时查询的 ComfyUI 队列地址；绘制贴图命令没设 `BEIMING_PAINT_LOCAL_URL` 时也用它当本机出图服务地址；出片编排的 `film paint-plan`、`paint-act` 不读它，只认命令行选项 | `http://127.0.0.1:8188` |
| `BEIMING_PAINT_BACKEND` | 绘制贴图（tools/paint） | 绘制贴图命令的出图后端：`comfyui`（本机出图服务，AI 生成）或 `procedural`（程序化纹理，不用 AI）；`--backend` 优先；出片编排的 `film paint-plan`、`paint-act` 不读它，只认命令行选项 | `comfyui` |
| `BEIMING_PAINT_LOCAL_URL` | 绘制贴图（tools/paint） | 绘制贴图命令连的本机出图服务地址，只收 `127.0.0.1` 或 `[::1]` 的字面量；`--local-url` 优先，没设再退到 `COMFY_URL`；出片编排的 `film paint-plan`、`paint-act` 不读它，只认命令行选项 | `http://127.0.0.1:8188` |
| `BEIMING_PAINT_WORKFLOW` | 绘制贴图（tools/paint） | 绘制贴图命令用的 ComfyUI 工作流文件（「导出（API）」存的 JSON）；`--workflow` 优先；出片编排的 `film paint-plan`、`paint-act` 不读它，只认命令行选项 | 不设（`comfyui` 后端必需） |
| `BEIMING_PAINT_TIMEOUT_MS` | 绘制贴图（tools/paint） | 绘制贴图命令每个视角出图的总时限（毫秒，1000–3600000）；`--timeout-ms` 优先；出片编排的 `film paint-plan`、`paint-act` 不读它，只认命令行选项 | `600000` |
| `SOURCE_DATE_EPOCH` | 绘制贴图（可复现构建约定） | 十进制秒：绘制贴图命令新建会话时拿它当创建时间，同样的输入写出逐字节相同的溯源记录 | 不设（用当前时间） |
| `BEIMING_DCC_BLENDER_BIN` | 资产同步（tools/dcc） | `beiming dcc sync --live blender` 用的 Blender 程序完整路径；不从 PATH 里找 | 不设（只有用 `--live blender` 时需要） |
| `BEIMING_DCC_TIMEOUT_MS` | 资产同步（tools/dcc） | `beiming dcc sync --live blender` 整个 Blender 进程的时限（毫秒，10000–3600000）；`--timeout-ms` 优先 | `300000` |
| `BNE_OUT` | B 路线 | prepare 传给作品 `sound.py` 的输出 wav 路径，不要手动设 | 由 prepare 设置 |
| `BNE_DUR` | B 路线 | prepare 传给 `sound.py` 的片长（秒） | 由 prepare 设置 |
| `BNE_FILM` | B 路线 | prepare 传给 `sound.py` 的作品目录 | 由 prepare 设置 |
| `BEIMING_R3D_EXPORT_CACHE` | B 路线（原生运行时） | 运行时的导出缓存开关；验收时设 0 | 运行时默认 |
| `BEIMING_R3D_BAKE_WORKERS` | B 路线（原生运行时） | 运行时的烘焙并发；逐帧比对时设 1 | 运行时默认 |
| `BEIMING_PT_BIN` | D 路线（北冥光追） | 路径追踪运行时 `threert-render` 可执行文件的完整路径；版本与 sha256 按 `engine/pathtrace/runtime.lock.json` 核对 | `~/.cache/beiming/pathtrace/<版本>/bin/threert-render`（Windows 下 `.exe`） |
| `BEIMING_BLENDER` | Blender（帧源 / 标准答案机 / 资产工具） | 指定 Blender 5.2.3 可执行文件的完整路径；版本与 sha256 按 `tools/env/spec.json` 的 `blender` 段核对 | macOS 优先 `/Applications/Blender.app/Contents/MacOS/Blender`，再找 PATH 里的 `blender`；Linux / Windows 找 PATH 里的 `blender` |
| `BLENDER_BIN` | Blender（帧源 / 标准答案机 / 资产工具） | 装配烘焙工具（`core/backends/blender/bake.mjs`）兼容读取的 Blender 可执行路径别名，优先透传为 `BEIMING_BLENDER` | 不设（未设时回退到 `BEIMING_BLENDER` 与系统查找） |
| `BEIMING_WORLD_ENV_SIZE` | Blender（帧源 / 标准答案机 / 资产工具） | Blender 场景包导出器（`beiming/sources/blender/export_pack.py`）烘焙连线程序化/HDRI 世界环境贴图的默认等距分辨率（如 `1024x512`）；`job.worldEnvSize` 优先 | `1024x512` |
| `BEIMING_HOME` | 八动词入口与插件（`beiming/api`） | 北冥的数据目录：`beiming mcp connect` 常驻进程的令牌、锁、状态文件，以及插件登记表 `plugins.json`（`beiming plugin`，见 [PLUGINS.md](PLUGINS.md)）；要求 0700；`beiming doctor` 核对它和令牌文件的权限 | `~/.beiming` |
| `BEIMING_DENY_READ_DIRS` | 北冥沙箱与基准（`beiming/bench`、`beiming/jobs`） | 基准评测隔离执行时额外禁止读取的目录列表（按系统路径分隔符分隔） | 不设 |
| `BEIMING_APP` | 北冥沙箱与基准（`beiming/bench`、`beiming/jobs`） | 沙箱执行层（`beiming/jobs/sandbox.mjs`）注入给受隔离进程的只读引擎目录路径，供隔离核验读取（不要手动设） | 由沙箱层设置（容器内为 `/app`） |
| `BEIMING_CORE_RENDER` | 北冥核心光追内核（`beiming/sources/core`） | 核心路径追踪渲染程序 `core-render` 可执行文件的完整路径；未设时查找 `chassis/build.mjs` 按当前源码编好的版本 | 不设（按源码哈希查找已编译程序） |
| `BEIMING_OIDN_LIB` | 北冥核心光追内核（`beiming/sources/core`） | 构建和校验带 OIDN 降噪的 `core-render` 时指定的 OIDN 动态库目录；未设时从 Blender 安装目录查找 | 不设（从 `BEIMING_BLENDER` 或系统 Blender 查找） |
| `BEIMING_CORE_LADDER_ROOT` | 北冥核心光追内核（`beiming/sources/core`） | 核心对拍阶梯（第 3–6 级与光路通道对拍）参考包根目录；`--root` 优先 | 不设 |
| `BEIMING_CORE_TEST_PACKS` | 北冥核心光追内核（`beiming/sources/core`） | 核心同帧重渲一致性核对（`rerender.mjs`）使用的外部场景包目录列表（按系统路径分隔符分隔） | 不设 |
| `BEIMING_CHASSIS_E2E` | 北冥核心光追内核（`beiming/sources/core`） | 设 `1` 时核心底盘解析量具自动现编 `core-render` 且渲不出时直接失败；否则仅复用已编好的程序并按环境跳过 | 不设 |
| `BEIMING_CORE_BATCH` | 北冥核心光追内核（`beiming/sources/core`） | 固定核心路径追踪单次提交的采样批大小（`1..64` 的整数）；非法值直接报错 | 不设（由内核按步长自动调度） |
| `BEIMING_CORE_FILM_DUMP` | 北冥核心光追内核（`beiming/sources/core`） | 调试开关：设为文件路径时把读回的原始输出缓冲（小端 f32）写盘，并旁写同名前缀的 `.params` | 不设 |
| `CARGO_NET_OFFLINE` | 北冥核心光追内核（Cargo） | 设为 `true` 或 `1` 时，`chassis/build.mjs` 调 `cargo` 构建显式附带 `--offline`，禁止访问 crates.io | 不设 |
| `CXX` | 北冥核心光追内核（C++ 编译器） | 编译 Cycles 对拍参考程序（`beiming/sources/core/fncheck/cycles/build.mjs`）使用的 C++20 编译器 | macOS 为 `clang++`，其余平台为 `g++` |
| `THREERT_LOOP_GUARD` | 北冥核心光追内核（ThreeRT） | 着色器遍历循环保护步数上限（`0` 关闭，正整数覆写上限） | 软件遍历与浏览器默认 `65536`，桌面硬件光追默认不设 |
| `THREERT_UNIFORM_TABLES` | 北冥核心光追内核（ThreeRT） | 是否把有界表（纹理页、物体、实例、介质）改放 uniform 缓冲：`1` 开启、`0` 关闭 | Android 开启，其余平台关闭 |
| `THREERT_TABLE_VIEWS` | 北冥核心光追内核（ThreeRT） | 内核是否按独立缓冲视图绑定七张场景表：`1` 开启、`0` 走整块偏移 | 非合并布局下桌面开启、Android 关闭 |
| `THREERT_PIPELINE_CACHE` | 北冥核心光追内核（ThreeRT） | 跨次运行复用已编译管线的磁盘缓存目录 | 不设（不落盘缓存） |
| `THREERT_LAST_DIRECT` | 北冥核心光追内核（ThreeRT） | 路径末顶点的直接光采样模式：`1` 全部直接光、`0` 关闭、`sun` 仅方向光 | Android 为 `1`，其余平台为 `0` |
| `THREERT_KERNEL_STRICT` | 北冥核心光追内核（ThreeRT） | 是否开启严格射线有效性守卫（拦截非有限射线或负长度射线）：`1` 开启、`0` 关闭 | Android 为 `1`，其余平台为 `0` |
| `THREERT_CUTOUT_LITE` | 北冥核心光追内核（ThreeRT） | 硬件光追下透明镂空遍历简化档位：`0` 完整、`1` 阴影/次级射线视作不透明、`2` 主射线限最多 4 层镂空 | Android 为 `1`，其余平台为 `0` |
| `THREERT_LIGHT_PICK` | 北冥核心光追内核（ThreeRT） | 次级顶点是否改按数量加权随机挑一类光源采样（减少每顶点阴影射线数）：`1` 开启、`0` 关闭 | `0` |
| `THREERT_CHECKED` | 北冥核心光追内核（ThreeRT） | 驱动诊断开关：启用 naga 着色器运行时检查（`0` 关闭、`1` 全开，或位掩码 `2` 越界 / `4` 循环 / `8` 光追初始化） | `0` |
| `THREERT_LIGHT_TILES` | 北冥核心光追内核（ThreeRT） | 多局域光场景是否启用灯光分块表（`F_LISTS`）：`1` 开启、`0` 关闭 | 桌面开启，Android 关闭 |
| `THREERT_FEATURES` | 北冥核心光追内核（ThreeRT） | 性能分析用位掩码：按位限制编译进内核的可选特性集 | 不设（按场景实际需要启用） |
| `THREERT_FEATURES_ON` | 北冥核心光追内核（ThreeRT） | 性能分析用位掩码：强制把指定特性位编译进内核（即便场景未用到） | 不设 |
| `THREERT_MERGED` | 北冥核心光追内核（ThreeRT） | 设为 `1` 时在原生端强制使用与浏览器相同的合并存储缓冲布局（仅软件遍历，限 8 个存储缓冲） | wasm32 默认开启，原生端关闭 |
| `THREERT_HWRT` | 北冥核心光追内核（ThreeRT） | 设为 `0` 时禁用硬件光追查询，改走软件 Compute BVH 求交 | 设备支持且未启用合并布局时开启 |
| `THREERT_SEED` | 北冥核心光追内核（ThreeRT） | 路径追踪内核随机数种子（32 位无符号整数），用于多独立种子噪声地板测量 | `24301`（`0x5eed`） |
| `THREERT_LIGHT_GROUPS` | 北冥核心光追内核（ThreeRT） | 设为 `0` 时关闭局域光分组包围球剔除，改对全部局域光逐一测试（A/B 对照用） | 开启 |
| `THREERT_ENV_NEE` | 北冥核心光追内核（ThreeRT） | 烘焙环境贴图（HDRI / 大气天空）是否启用直接光源采样（NEE）：`1` 开启、`0` 关闭 | 桌面开启，Android 关闭 |
| `THREERT_LTREE` | 北冥核心光追内核（ThreeRT） | 设为 `0` 时关闭发光体灯光树重要性采样，退回全局功率 CDF（A/B 对照用） | 开启 |
| `THREERT_INSTANCING` | 北冥核心光追内核（ThreeRT） | 静态重复模型实例化开关：`0` 全部展平为独立网格，`log` 打印实例化统计 | 开启 |
| `THREERT_POSE_SHARE` | 北冥核心光追内核（ThreeRT） | 设为 `0` 时关闭同姿态蒙皮模型网格共享，改对每个实例单独蒙皮（A/B 对照用） | 开启（需开启实例化） |
| `LEMO_ANGLE` | C 路线历史复刻 | 风格库甲（`cases/vendor/lemo-opuscar`）渲染核心的 ANGLE 后端，作用同 `BEIMING_ANGLE` | 该库默认 |
| `PLAYWRIGHT_CHROME` | C 路线历史复刻 | 风格库甲渲染核心的浏览器可执行文件，作用同 `BEIMING_CHROME` | 该库默认 |
| `RENDER_SLOTS` | C 路线历史复刻 | 整机渲染并发名额：`engine/render`（`--slots` 的默认值）与风格库甲的渲染核心都认 | 不设不限（风格库甲按该库默认） |
| `HWGPU` | C 路线历史复刻 | 风格库乙（`cases/vendor/sy-style-100`）的 `render.js` 设 1 才用显卡，等同 `--hwgpu` | 不设时软件渲染 |
| `BEIMING_VENDOR_ROOT` | C 路线历史复刻 | 外部第三方风格库快照挂载根目录（包含 `lemo-opuscar/` 与 `sy-style-100/`）；显式 `--vendor-root` 优先，未设时默认回落到仓内 `cases/vendor`；挂载目录仍按 `cases/vendor/lock.json` 逐文件校验 | 仓内 `cases/vendor` |
| `PLAYWRIGHT_BROWSERS_PATH` | 安装与镜像（playwright） | 浏览器安装目录；设成仓库内 `.cache/ms-playwright` 可避免与别的项目共用全局缓存 | macOS `~/Library/Caches/ms-playwright`；Linux `~/.cache/ms-playwright`；Windows `%LOCALAPPDATA%\ms-playwright` |
| `PLAYWRIGHT_DOWNLOAD_HOST` | 安装与镜像（playwright） | 浏览器下载镜像 | cdn.playwright.dev |
| `UV_DEFAULT_INDEX` | 安装与镜像（uv） | uv 的 PyPI 镜像地址（旧名 `UV_INDEX_URL` 也认） | https://pypi.org/simple |
| `UV_PYTHON_INSTALL_MIRROR` | 安装与镜像（uv） | uv 下载 Python 3.12 的镜像 | uv 默认 |
| `PIP_INDEX_URL` | 安装与镜像（pip） | 没有 uv 时 pip 的 PyPI 镜像地址 | https://pypi.org/simple |
| `npm_config_registry` | 安装与镜像（npm） | npm 镜像地址 | https://registry.npmjs.org/ |
| `BEIMING_MACHINES` | 远程工作站（tools/remote） | 机器档案文件的路径；档案放仓库外，主机名不进仓库 | `$XDG_CONFIG_HOME/beiming/machines.json`，未设时 `~/.config/beiming/machines.json` |
| `BEIMING_JOB_INSTANCE` | 远程工作站（tools/remote） | 作业系统派发远程作业时交给命令行的作业实例标识，写进「未启动」回执供核对；手动运行不用设 | 不设（回执里的作业实例为 null） |
| `XDG_CONFIG_HOME` | 远程工作站（tools/remote） | 机器档案默认所在目录 | `~/.config` |
| `BEIMING_DEBUG` | 命令约定（tools/lib） | 设 1 时，命令遇到内部错误（`failure.internal`，退出 1）在 stderr 打印堆栈；平时只打印一句原因与下一步 | 不设 |
| `BEIMING_CWD` | 命令约定（tools/lib） | 统一入口 `beiming` 在仓库根起子命令时，把使用者敲命令时所在的目录放在这里；`beiming mcp setup cursor` 往这个目录写 `.cursor/mcp.json`，登记命令也在这里执行；`beiming plugin add` 的相对目录按它算，`beiming film stats` 的目录与 `--meta`、`beiming film review` 的 `--issues-file` 也是。由 `beiming` 设置，不要手动设 | 由 `beiming` 设置（直接跑 `node tools/mcp-setup.mjs` 或 `beiming/api/plugin-cli.mjs` 时取当前目录） |
| `BEIMING_TEST_GPU` | 测试与 CI | 设 1 表示本机有独显：`npm test` 才跑 `suite.json` 声明 `requires: gpu` 的测试域 | 不设，这类测试域整域跳过并写明原因 |
| `BEIMING_TEST_NETWORK` | 测试与 CI | 设 1 表示可以联网：`npm test` 才跑声明 `requires: network` 的测试域 | 不设，同上 |
| `BEIMING_TEST_FILES` | 测试与 CI（内部） | `npm test` 传给 Python 测试驱动子进程的待跑测试文件清单（JSON 数组），不要手动设 | 由 `run-tests` 设置 |
| `BEIMING_TEST_ROOT` | 测试与 CI（内部） | `npm test` 传给 Python 测试驱动子进程的仓库根目录，不要手动设 | 由 `run-tests` 设置 |
| `BEIMING_TEST_GREP` | 测试与 CI（内部） | `npm test` 传给 Python 测试驱动子进程的用例过滤关键字（对应 `--grep`），不要手动设 | 由 `run-tests` 设置 |
| `BEIMING_TEST_SKIP` | 测试与 CI（内部） | `npm test` 传给 Python 测试驱动子进程的跳过模式列表（JSON 数组），不要手动设 | 由 `run-tests` 设置 |
| `BEIMING_SYNTAX_ROOT` | 测试与 CI（内部） | `npm run check` 传给语法检查子进程的仓库根，不要手动设 | 由 check-all 设置 |
| `BEIMING_FLOORGATE_BASE` | 测试与 CI | `npm run check` 的「阈值与回归集」一步取 merge-base 用的基准；CI 推到 main 时设成推之前的提交，全零的提交号当没设 | `origin/main` |
| `BEIMING_EVAL_ROOT` | 评测（tools/eval） | 评测根：被测检出、会话记录与报告都在这里；必须在仓库外，且各级上级目录里没有 `CLAUDE.md`、`AGENTS.md`（见 [evals/agent/README.md](../evals/agent/README.md)「会话隔离」）；`--root` 优先 | `~/.cache/beiming/evals`；家目录里有个人指令文件时会被拒绝，正式评测设到家目录之外 |
| `BEIMING_EVAL_CLAUDE` | 评测（tools/eval） | 驱动被测会话的 claude 可执行文件（也可以是 `cli.js` 或测试桩 `.mjs`）；`--claude` 优先 | PATH 里的 `claude` |
| `BEIMING_EVAL_HOME` | 评测（tools/eval） | 评测工具当作家目录的位置；测试用，在假家目录里构造个人指令文件 | 系统家目录 |
| `CLAUDE_CONFIG_DIR` | 评测（Claude Code） | Claude Code 的配置目录；隔离会话把它指向运行目录里的空目录 `session/config/`，`finish` 从这里找会话记录 | Claude Code 默认（家目录下的 `.claude`） |
| `ANTHROPIC_API_KEY` | 评测（Claude Code） | 隔离评测会话（`eval:drive`）检查是否具备 Claude Code 认证凭据时读取的 API Key 环境变量之一 | 不设 |
| `CLAUDE_CODE_OAUTH_TOKEN` | 评测（Claude Code） | 隔离评测会话（`eval:drive`）检查是否具备 Claude Code 认证凭据时读取的 OAuth 令牌变量之一 | 不设 |
| `ANTHROPIC_AUTH_TOKEN` | 评测（Claude Code） | 隔离评测会话（`eval:drive`）检查是否具备 Claude Code 认证凭据时读取的认证令牌变量之一 | 不设 |
| `CLAUDE_CODE_USE_BEDROCK` | 评测（Claude Code） | 隔离评测会话（`eval:drive`）识别是否走 Bedrock 认证路径的开关变量 | 不设 |
| `CLAUDE_CODE_USE_VERTEX` | 评测（Claude Code） | 隔离评测会话（`eval:drive`）识别是否走 Vertex 认证路径的开关变量 | 不设 |
| `CLAUDE_CODE_USE_FOUNDRY` | 评测（Claude Code） | 隔离评测会话（`eval:drive`）识别是否走 Foundry 认证路径的开关变量 | 不设 |
| `BEIMING_PRECOMMIT_ALLOW` | 提交钩子（`.githooks`） | 提交前检查临时放行项（逗号分隔的检查 id），仅对当次提交生效，且只在非代理会话（未设 `CLAUDECODE=1`）下生效 | 不设 |
| `BEIMING_PRECOMMIT_GIT_TIMEOUT_MS` | 提交钩子（`.githooks`） | 提交前检查调用 git 子进程的超时上限（毫秒），超时退出 124 | `60000` |
| `BEIMING_NANOLIZE_SEED` | 仓库规范检查（tools/repo-check） | `nanolize.tripwire` 金丝雀反作弊哨兵的显式随机种子（0x 十六进制或十进制无符号 32 位整数）；不设时用默认 0x4e414e4f 并在日志打印实际种子，非法值 fail-closed | `0x4e414e4f` |
| `CLAUDECODE` | 提交钩子（Claude Code） | Claude Code 工具为子进程设置的会话标记；提交前钩子检测到 `1`/`true`/`yes` 时忽略 `BEIMING_PRECOMMIT_ALLOW` | 由 Claude Code 设置 |

## 渲染器 × 环境变量

同一台机器上有三套页面渲染器，各认各的变量。设了 `BEIMING_ANGLE` 去复刻 C 路线的历史作品，是不起作用的。

| 渲染器 | 用在哪里 | GPU 后端 | 浏览器 | 并发 |
|---|---|---|---|---|
| `engine/render`（本仓库） | A、C 新作品，《北冥》 | `BEIMING_ANGLE` | `BEIMING_CHROME` | `--workers`、`WORKERS` |
| 风格库甲的渲染核心 | C 路线 66 部历史作品的 `build.sh` | `LEMO_ANGLE` | `PLAYWRIGHT_CHROME` | `RENDER_SLOTS` |
| 风格库乙的 `render.js` | C 路线 20 种方法模板 | `--hwgpu` 或 `HWGPU=1`（不设就是软件渲染） | 该库默认 | — |
| 原生运行时（B） | B 路线 | `WGPU_BACKEND` | 不用浏览器 | 运行时自己管理 |
| 路径追踪运行时（D） | D 路线 | wgpu 硬件光追 / Compute BVH 回退 | 不用浏览器（`BEIMING_PT_BIN`） | 常驻 `serve` 热进程按帧缓存 |

在 NVIDIA 工作站上复刻历史作品时，三套变量要一起设：

```bash
export BEIMING_ANGLE=vulkan LEMO_ANGLE=vulkan HWGPU=1
```

```powershell
$env:BEIMING_ANGLE = 'vulkan'; $env:LEMO_ANGLE = 'vulkan'; $env:HWGPU = '1'
```

## 镜像与离线安装

| 下载什么 | 镜像怎么设 | 离线怎么办 |
|---|---|---|
| npm 包 | `npm_config_registry=<镜像地址>` | 把同平台联网机器上的 npm 缓存目录（`npm config get cache`）拷过来，设 `npm_config_offline=true` 再跑 setup |
| 无头浏览器 | `PLAYWRIGHT_DOWNLOAD_HOST=<镜像根地址>`（镜像要保留 `builds/cft/<版本>/…` 的路径结构） | 把同平台、已装好的机器上浏览器目录里的 `chromium_headless_shell-1243` 整个拷到本机同一位置（或 `PLAYWRIGHT_BROWSERS_PATH` 指定的目录）；setup 与 doctor 认它里面的 `INSTALLATION_COMPLETE` 标记 |
| Python 包 | `UV_DEFAULT_INDEX=<镜像地址>`，没有 uv 时 `PIP_INDEX_URL`；锁文件的哈希照样校验，镜像改不了内容 | 把同平台联网机器上 uv 的缓存目录（`uv cache dir`）拷过来，用 `UV_CACHE_DIR` 指向它，设 `UV_OFFLINE=1` 再跑 setup |
| Python 3.12 本身 | `UV_PYTHON_INSTALL_MIRROR=<镜像地址>` | 同时拷 `uv python dir` 指向的目录；或先装好系统的 Python 3.12，再 `beiming setup --no-uv --python <它的完整路径>` |

```bash
export PLAYWRIGHT_DOWNLOAD_HOST=https://<你的镜像>
export UV_DEFAULT_INDEX=https://<你的 PyPI 镜像>/simple
beiming setup
```

```powershell
$env:PLAYWRIGHT_DOWNLOAD_HOST = 'https://<你的镜像>'
$env:UV_DEFAULT_INDEX = 'https://<你的 PyPI 镜像>/simple'
beiming setup
```

## 第一次为什么慢

- **Python**：新环境第一次 `import numpy, scipy, soundfile, soxr` 要加载一批原生库，macOS 上实测 37–75 秒（墙钟；CPU 时间只有 1.5 秒左右，时间花在系统第一次检查这些新的原生库上）；第二次 0.5–2 秒。setup 装完会预先导入一次，把这笔时间提前付掉；远程工作站按锁文件哈希共享环境，每个锁文件只付一次。
- **浏览器**：每次出片都要启动无头浏览器，冷启动 0.3–2 秒。4K 整片里这部分占比很小；短片和单帧预览里占比明显。
- **声音**：`engine/audio/dsp.py` 与 `stream.py` 已改为纯 Python / numpy / scipy 实现，无 JIT 编译与缓存，首次加载即与缓存后同速；目录只读不再影响音频合成。

## 存储分层与大文件

按决定 D10：

| 什么 | 放哪里 |
|---|---|
| 源码、文档、5 MiB 以内的小素材 | git |
| 底板、采样库、母版、预览视频 | Release 资产或对象存储；仓库只存清单（地址、sha256、大小、许可、来源） |
| 渲染产物（帧、wav、mp4、接触印） | `films/<名>/out/`、`out/`，永不提交 |

- 已经在库里、超过 5 MiB 的 7 个文件登记在 [`LARGE-FILES.allow`](../LARGE-FILES.allow)，带 sha256。其它跟踪文件超过 5 MiB，或者登记过的文件内容变了，`node tools/env/large-files.mjs` 与 `repo-check` 都会失败。判定的是 git 索引，`git add` 之后、提交之前就能拦住。
- 有意替换登记过的文件（例如按 D05 重渲 `media/beiming.mp4`）之后，运行 `node tools/env/large-files.mjs --update` 刷新哈希。这个命令不会添加新条目。

## 换行与编码

- [`.gitattributes`](../.gitattributes) 让文本一律按 LF 检出，`*.ps1`、`*.bat`、`*.cmd` 用 CRLF，图片、音视频、字体、`*.npz`、`*.glb` 等标成二进制；`cases/source/`、`cases/vendor/` 按原字节保存，那里有些文件本来就是 CRLF，案例库按字节校验哈希。
- 旧检出里已经有 CRLF 的，doctor 的 `git.eol` 一项会给出重新检出的命令。
- Windows 上 `git config core.quotepath off`，`git status` 才会显示中文文件名，而不是 `"docs/RTX\345…"` 这样的转义。
- Python 输出编码见上文「安装：Windows」。

## sh 入口盘点

仓库里还保留 3 个 POSIX sh 兼容壳（A 模版的 `build.sh` 与 `fonts/fetch_fonts.sh` 已删，分别由 `beiming film build` 与 `node tools/fonts/fetch.mjs` 取代）。三者的跨平台 Node / Python 入口均已默认生效，常规 A/B/C/D 出片与声音重建不再要求 Windows 配置 `sh` 或修改 PATH；仅直接调用这些兼容壳，或运行带 `.sh` 声音脚本的命令（如 `npm run beiming:build` 默认传 `--audio audio/build.sh`）时才会触发 `sh` 预检。装 Git for Windows 后 `findSh()` 会自动找到 `Git\bin\sh.exe`；等这 3 个兼容壳彻底移除后，doctor 的 `shell.sh` 一项自动不再要求 `sh`（清单的机器可读版本在 `tools/env/spec.json` 的 `shEntrypoints`，doctor 与本表同源）。

| 入口 | 属主 | 谁在调用 | 替代方案 |
|---|---|---|---|
| `build.sh` | P06 | `sh build.sh`；`tests/production/render-pipeline.test.mjs` | `npm run beiming:build`（即 `node tools/film/beiming.mjs`，等价于 `node tools/film/cli.mjs build films/beiming-10s --page films/beiming-10s --out-root out/beiming --profile beiming-1040p24 --audio audio/build.sh`）；`build.sh` 现为调用它的兼容壳 |
| `audio/build.sh` | P11 | `sh audio/build.sh`；`tools/film/beiming.mjs`（默认传 `--audio audio/build.sh`） | 在引擎仓库里用 `beiming audio build`（即 `node tools/audio/build.mjs`）或 `node tools/env/py.mjs audio/build.py`；`audio/check.py` 已默认走 Node 版封装 `engine/render/lib/mux.mjs`；`audio/build.sh` 现为调用 `audio/build.py` 的兼容壳 |
| `engine/render/mux.sh` | P04 | `sh engine/render/mux.sh`；`tests/production/render-pipeline.test.mjs`（`engine/render/build.mjs` 与 `audio/check.py` 已默认走 `engine/render/lib/mux.mjs`，`engine/render/native.mjs` 直接调 ffmpeg） | `node engine/render/lib/mux.mjs`（已默认生效：参数与退出码不变；ffmpeg 经 `FFMPEG` / `FFPROBE` 解析；两遍响度用 ebur128 的结果在 Node 里按档位算）；`mux.sh` 现为调用它的兼容壳 |

给改写这些入口的人，`tools/env/` 里有现成的跨平台积木，不要再各写一套：

| 要做的事 | 用什么 |
|---|---|
| 找 Python 并运行 | `spawnPython(args)`、`resolvePython()`（[`tools/env/py.mjs`](../tools/env/py.mjs)）；命令行写 `node tools/env/py.mjs <脚本>` |
| 找 ffmpeg / ffprobe | `ffmpegBins(env)`（[`tools/env/lib/ffmpeg.mjs`](../tools/env/lib/ffmpeg.mjs)），尊重 `FFMPEG` / `FFPROBE` |
| 开工前 2 秒内确认依赖齐全 | `assertPreflight(['browser', 'ffmpeg', 'python:audio'])`（[`tools/env/preflight.mjs`](../tools/env/preflight.mjs)），不满足时抛退出码 3 的错误，提示就是修复命令 |
| 过渡期仍要调用 sh | `findSh()`（[`tools/env/lib/sh.mjs`](../tools/env/lib/sh.mjs)），Windows 上找到 Git for Windows 的 `bin\sh.exe`，不要求改 PATH |
| 带超时的子进程、整组结束 | `run()`、`killAll()`（[`tools/env/lib/proc.mjs`](../tools/env/lib/proc.mjs)） |

## 常见问题

| 现象 | 原因 | 处理 |
|---|---|---|
| `ModuleNotFoundError: No module named 'numpy'` | 用了系统 Python | `beiming setup`；命令改用 `node tools/env/py.mjs …` |
| `error: externally-managed-environment` | 在 Homebrew / 发行版的 Python 上直接 pip install | 不要这样装；`beiming setup` 建仓库内的 `.venv` |
| `python3` 在 Windows 上打开应用商店或没反应 | 应用商店的空壳 | 用 `node tools/env/py.mjs`；它会跳过空壳 |
| Playwright 横幅让你执行 `npx playwright install` | 横幅不知道本仓库用的是 playwright-core 1.63.0 | 不要照做（会拉别的版本和全部浏览器），运行 `beiming setup` |
| `Executable doesn't exist at …chromium_headless_shell-1243…` | 浏览器没装，或 `PLAYWRIGHT_BROWSERS_PATH` 指向了别处 | `beiming setup` |
| 渲染很慢，日志提示 SwiftShader / 软件渲染 | 没有可用 GPU，或 ANGLE 后端不对 | doctor 看 `gpu.renderer`；NVIDIA 机器设 `BEIMING_ANGLE=vulkan` |
| Windows 上 WebGL 建不起来 | 默认 D3D11 选中了核显 | `$env:BEIMING_ANGLE = 'vulkan'`；`node tools/rtx/gpucheck.mjs` 对比各后端 |
| `set: -: invalid option`、`$'\r': command not found` | sh 脚本被转成了 CRLF | 更新到带 `.gitattributes` 的提交并重新检出（doctor 的 `git.eol` 给出命令） |
| `casebook.py check` 报 `Checksum mismatch` | 归档文件的换行被转换了 | 同上；不要就地改 `cases/source`、`cases/vendor` |
| `UnicodeEncodeError: 'gbk' codec can't encode …` | 中文 Windows 上 Python 输出被管道捕获 | 经 `node tools/env/py.mjs` 运行，或先设 `$env:PYTHONUTF8 = '1'` |
| `spawn ffmpeg ENOENT` | PATH 里没有 ffmpeg | 按上文装 FFmpeg 7 以上，重开终端；`FFMPEG` 变量目前只有部分入口识别 |
| `Unknown encoder 'libx264'` | 用了不带 libx264 的 ffmpeg（例如 Playwright 自带的那份） | 换完整构建；doctor 的 `ffmpeg.components` 会指出 |
| 第一次运行声音步骤要半分钟以上 | 新环境首次加载原生库 | 正常，第二次 1–2 秒；setup 已预先导入一次 |
| setup 报 `.venv 已存在但不能用` | `.venv` 不是 setup 建的，而且 Python 版本不对 | 确认没有要保留的东西后加 `--recreate-venv` |
| setup 拒绝改动 `node_modules` | `node_modules` 是指向别的检出的链接 | 在它指向的检出里 `npm ci`，或删掉链接后重跑 |

## 维护：改依赖

| 改什么 | 怎么做 |
|---|---|
| Python 依赖 | 三文件协议：改 `requirements.in`（手写范围）→ `node tools/env/lock.mjs`（按锁文件记录的时间点重新解析；`--upgrade` 取最新）→ 提交 `.in` 与 `requirements.lock`。`requirements.txt` 只保留一行 `-r requirements.in`，不要写成 pin 清单（锁文件才是带哈希的安装清单）。`lock.mjs` 会对三个目标平台各解析一次，确认都有 Python 3.12 的二进制轮子、版本一致。`node tools/env/lock.mjs --check` 只核对不写文件。根目录 pip **不要**交给 Dependabot：它把 `.in`+`.txt` 当成 pip-compile，会改坏指针且不重生锁（见 [`.github/dependabot.yml`](../.github/dependabot.yml)）。lint 用的 ruff 在 `tests/ci/requirements-lint.txt`，仍由 Dependabot 更新。 |
| playwright-core | `package.json`、`package-lock.json` 与 `tools/env/spec.json` 的 `playwright` 一起改，并按新版本 `browsers.json` 里的 revision 更新 spec；跑金标准比对后再合入 |
| Node 最低版本 | `tools/env/spec.json` 的 `node`、`.nvmrc`、`package.json` 的 `engines` 一起改 |
| 新的环境变量 | 在 `tools/env/spec.json` 的 `envVars` 与本页「环境变量」表各加一行 |
| 新的大文件 | 不进 git，见「存储分层与大文件」 |

所有命令都遵守仓库的退出码约定（0 成功、2 用法错误、3 环境不合格、4 契约或检查不通过）；`--help` 不产生任何副作用，`--json` 时 stdout 只输出一个对象。

## 远程工作站

控制机（通常是 Mac）让工作站按指定提交出片、取回成片并核对哈希，见 [RTX 工作站](RTX工作站.md)与 [`tools/remote/`](../tools/remote/README.md)。
