# 从零搭建到出第一部片（Setup）

> 读者｜第一次安装并运行北冥引擎的使用者、贡献者与 agent　状态｜生效　依据｜[决定 D09、D10](DECISIONS.md#D09) 与 [docs/ENVIRONMENT.md](ENVIRONMENT.md)

按下面七步，在一台干净的 macOS、Windows 或 Linux 机器上把环境搭起来，跑通第一部短片出片，并可选择接入 AI 助手（MCP）。

只想把北冥接到 AI 助手上、不自己做片的，不用走这七步：`npm install -g beiming-engine-server` 之后按 [README 的「接到你的 agent 上」](../README.zh-CN.md#1-接到你的-agent-上)登记即可。

做片有两种装法：**只做片**，从 npm 装，不用克隆仓库；**还要改引擎**，检出仓库。只有第 2 步不一样，其余几步两种装法都照做。

---

## 第 1 步：安装系统前置软件

最低要求：Node.js（所需版本以仓库根目录 `.nvmrc` 与 `package.json` 的 `engines` 为准）、FFmpeg ≥ 7（须带 `libx264`、`aac`、`loudnorm`、`ebur128`）、`uv`（或 Python 3.12）与 Git。

**Node.js**：使用你习惯的方式（Node.js 官网安装包、`nvm`、`fnm` 或系统包管理器）安装符合 `.nvmrc` 或 `package.json` 中 `engines` 要求的版本；装好后运行 `node -v` 确认已在 `PATH` 中，第 2 步装完依赖后再用 `beiming doctor` 确认版本符合要求。

### macOS

```bash
brew install ffmpeg uv
```

### Windows（PowerShell）

```powershell
winget install --id Gyan.FFmpeg -e
winget install --id astral-sh.uv -e
winget install --id Git.Git -e
```

安装后重开终端让 `PATH` 生效；克隆仓库时建议选短的英文目录路径，并在仓库里执行：

```powershell
git config core.autocrlf false
git config core.quotepath off
```

### Linux

```bash
# 安装 uv 与中文字体：
curl -LsSf https://astral.sh/uv/install.sh | sh
# FFmpeg 7 以上（Ubuntu 25.04+ 可直接 apt-get install ffmpeg；旧版可用官方静态包）
sudo apt-get install -y fonts-noto-cjk
```

更细的离线安装、国内镜像与变量说明见 [docs/ENVIRONMENT.md](ENVIRONMENT.md)。

---

## 第 2 步：装好北冥并一键配齐依赖

**只做片**：从 npm 装，再建一个放片子的文件夹（放在哪里、叫什么都行，路径里有中文和空格也可以）：

```bash
npm install -g beiming-engine-server
mkdir my-films
cd my-films
beiming setup            # Linux 若缺浏览器系统库，改用 beiming setup --with-deps
```

这个文件夹就成了做片目录，后面几步都在里面执行。引擎文件由安装包放进来，`films/` 里的作品归你：以后装了新版，第一次在这里敲 `beiming` 会自动换上新的引擎文件，不碰 `films/`；重装、卸载也不碰。

**还要改引擎**：克隆仓库，在仓库根目录执行：

```bash
npm ci
npm link                 # 注册本地 beiming 命令（不执行 link 也可直接用 node tools/cli.mjs <子命令>）
beiming setup            # Linux 若缺浏览器系统库，改用 beiming setup --with-deps
```

`beiming setup` 会自动完成：安装锁定版本的 `chromium-headless-shell`，在目录内创建 Python 3.12 虚拟环境 `.venv` 并按哈希锁同步全部依赖；在仓库里还核对 npm 锁文件、启用 `.githooks`。重复执行不会重复下载。这一步要联网（下载浏览器、Python 3.12 和依赖），没有网络时做不了；只经 `beiming mcp connect` 用八个工具试渲和出片不需要 Python。

> 不要手动执行 `npx playwright install` 或在系统 Python 里直接 `pip install -r requirements.txt`；原因见 [docs/FAQ.md](FAQ.md)。

---

## 第 3 步：体检环境并查看本机能力

```bash
beiming doctor
beiming capabilities
```

- `beiming doctor` 为只读体检。退出码为 `0` 表示就绪；退出码为 `3` 时照终端末尾「按顺序执行」列出的修复命令处理后重跑。
- 只需检查某一条路线时，可加 `--route a|b|c|d`（如 `beiming doctor --route c`）。
- 报问题附环境信息时，用 `beiming doctor --json` 获取机器可读报告。
- `beiming capabilities` 列出当前机器上哪些渲染后端可用、哪些要另外接，以及能做和不能做的事。

---

## 第 4 步：确定路线并新建第一部作品

四条正式路线的定位与对照见 [四条路线总指引](../routes/README.md)。第一次试跑推荐从 **C 路线**（模版自带字体与合成声音，零额外下载）或 **A 路线** 开始：

```bash
beiming new c my-film --title 晨渡      # 路线可选 a / b / c / d；作品目录名用小写字母、数字和连字符
```

命令会在 `films/my-film/` 下生成模版工程与 `film.json`（默认交付档 `web-1080p24`），并打印该路线的下一步指引。

---

## 第 5 步：按所选路线完成一次性准备

- **C 路线（代码动画 86 式）**：无需额外准备，直接跳到第 6 步。
- **A 路线（WebGL 三渲二）**：先取原始字体，再给作品生成字体子集：
  ```bash
  beiming fonts fetch --only ma-shan-zheng,noto-sans-sc   # 每个做片文件夹一次：模版用的两款字体，约 24 MB
  beiming fonts subset films/my-film      # 作品改了文字时重跑
  ```
- **B 路线（北冥原生 · BNE）**：渲染程序在装 npm 包或 `beiming setup` 时会自动装好（npm 12 起默认不跑安装脚本，靠后一步）；都没装上的补跑一次 `beiming install r3d`，再用 `beiming doctor --route b` 核对。要改运行时源码的才需要自己编译：先安装 Rust 工具链与 Bun（1.4 及以上）——Rust 从 **rustup**（`https://rustup.rs`）安装，Bun 从 **Bun 官网**（`https://bun.sh`）安装（macOS 首次构建若缺 Metal 工具链需先执行 `xcodebuild -downloadComponent MetalToolchain`）；装完可运行 `cargo --version` 与 `bun --version` 确认两者均在 `PATH` 中。随后将仓内 `packages/r3d/` 编译到仓外缓存并配置 `R3D_BIN`（编译产物不入库，见 [D21](DECISIONS.md#D21)），完成后用 `beiming doctor --route b` 确认体检通过（退出码 `0`）：
  ```bash
  node engine/native/runtime.mjs build
  export R3D_BIN=<上一步输出的可执行文件完整路径>
  beiming doctor --route b
  ```
  ```powershell
  node engine/native/runtime.mjs build
  $env:R3D_BIN = '<上一步输出的可执行文件完整路径>'
  beiming doctor --route b
  ```
- **D 路线（物理路径追踪）**：这条路线的运行时目前不随仓库提供，没有它时 `beiming doctor --route d` 会报缺，其余三条路线不受影响。若本机已有锁定版本的路径追踪运行时，将其放入本地缓存或设置 `BEIMING_PT_BIN` 后运行 `beiming doctor --route d` 核对（详见 [D 路线手册](../routes/d-pathtrace/README.md)）：
  ```bash
  export BEIMING_PT_BIN=<路径追踪可执行文件完整路径>
  beiming doctor --route d
  ```
  ```powershell
  $env:BEIMING_PT_BIN = '<路径追踪可执行文件完整路径>'
  beiming doctor --route d
  ```
  再取片名用的开源字体（每个做片文件夹一次，约 18 MB）：
  ```bash
  beiming fonts fetch --only noto-sans-sc
  ```

---

## 第 6 步：自检、预估、出片与验收

```bash
beiming film check films/my-film       # 校验 film.json、镜头表与依赖
beiming film plan films/my-film        # 预估帧数、耗时与磁盘占用
beiming film stills films/my-film      # 先看几张静帧（样张）
beiming film build films/my-film       # 完整出片（渲染画面 + 合成声音 + 封装 + 机器 QA）
```

静帧新建之后马上能看。出整片之前要先写清楚拍什么：需求写进 `films/my-film/brief.md`，`film.json` 里每个镜头的 `purpose` 写一句观众必须看见什么；没写好时 `build` 不出片，并逐条说缺什么。正式版（加 `--final`）还要样张经你认可、小样有人看过，走到哪一步看 `beiming film status films/my-film`，规矩见 [审片总页](creative-review/README.md)。

常用后续命令：

- **单独重渲或复检**：`beiming film render films/my-film --frames 0:24`（或 `--shot <镜头 id>`）、`beiming film qa films/my-film`
- **查看状态与审片记录**：`beiming film status films/my-film`（走到哪一步、下一步敲什么）、`beiming film review`（记你的原话，打包看片材料，收答卷）

`films/my-film/out/latest` 是只存运行号 `<run-id>` 的纯文本指针文件，不是目录（为兼容 Windows 不使用符号链接）。运行完成后，用下面任一方式查出本次 `<run-id>`，再打开目录 `films/my-film/out/<run-id>/`：

```bash
beiming film status films/my-film       # 在「最近运行」的 build 行查看 <run-id>
cat films/my-film/out/latest            # 或直接读取指针文件里的 <run-id>
```

```powershell
beiming film status films/my-film       # 在「最近运行」的 build 行查看 <run-id>
Get-Content films/my-film/out/latest    # 或直接读取指针文件里的 <run-id>
```

> 若本次 `build` 因机器 QA 不通过以退出码 `4` 结束，`out/latest` 不会更新；此时从终端报错或 `beiming film status films/my-film` 的「最近一次失败」取 `<run-id>`。

运行目录 `films/my-film/out/<run-id>/` 中包含：

- `master.mp4`：按交付档封装的成片
- `contact.jpg`：关键帧接触印
- `qa/report.md`：机器 QA 门完整报告（退出码 `0` 表示技术检查通过；退出码 `4` 按报告中的必改项修完重跑）
- `run.json`：本次出片的设备、参数、耗时与校验摘要

> 没有独立显卡的机器（例如纯 CPU 环境或 CI）运行页面路线时，若提示软件渲染被拒，可临时将 `BEIMING_GPU` 设为 `software-ok`、`BEIMING_ANGLE` 设为 `swiftshader`（见 [docs/FAQ.md](FAQ.md)）。

---

## 第 7 步：接入 AI 助手（MCP，可选）

如果希望 Claude Code、Codex 等 AI 助手直接调用北冥引擎的能力自查、编排与出片，执行：

```bash
beiming mcp connect
```

---

## 下一步

- 遇到安装、显卡、路线或 QA 报错 → 查 [docs/FAQ.md](FAQ.md)
- 想查全量环境变量、镜像与离线安装 → 查 [docs/ENVIRONMENT.md](ENVIRONMENT.md)
- 想了解项目架构规矩与 agent 边界 → 查 [docs/DECISIONS.md](DECISIONS.md)
- 想给本仓库提 PR 或报问题 → 查 [CONTRIBUTING.md](../CONTRIBUTING.md)
