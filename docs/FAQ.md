# 常见问题（FAQ）

> 读者｜安装、体检、出片或提交过程中遇到报错的使用者与 agent　状态｜生效　依据｜[docs/ENVIRONMENT.md](ENVIRONMENT.md)、四本路线手册与 `beiming doctor` 实测诊断项

遇到报错先运行一次 `beiming doctor`（或 `beiming doctor --route <a|b|c|d>`），按末尾「按顺序执行」的修复建议处理。若仍未解决，对照下表排查。

---

## 一、安装与环境体检

### 1. 找不到 `beiming` 命令
- **原因**：还没有从 npm 全局安装；或者在源码仓库里开发，还没有把 `beiming` 链接到全局 PATH。
- **解决**：只做片的运行 `npm install -g beiming-engine-server`。在仓库里开发的，在仓库根目录运行一次 `npm link`，之后即可直接执行 `beiming doctor` 等命令；不想修改全局链接时，把命令里的 `beiming` 替换成 `node tools/cli.mjs`（例如 `node tools/cli.mjs doctor`）。

### 2. `ModuleNotFoundError: No module named 'numpy'`（或其他 Python 包缺失）
- **原因**：调用到了系统 Python，而不是做片目录或仓库里由 `beiming setup` 建好的 `.venv`。
- **解决**：
  1. 在做片目录（或仓库根目录）里运行 `beiming setup`。
  2. 调用 Python 脚本一律经 `node tools/env/py.mjs <脚本>`，不要直接写 `python` / `python3`。
  3. 如果系统全局环境变量里设了 `PYTHON`，它会覆盖 `.venv`；取消该变量后重跑 `beiming doctor`。

### 3. `error: externally-managed-environment`
- **原因**：在 Homebrew 或新版 Linux 发行版自带的 Python 上直接执行了 `pip install -r requirements.txt`。
- **解决**：不要向系统 Python 安装依赖；在做片目录（或仓库根目录）里执行 `beiming setup`，由工具自动创建并同步隔离的 `.venv`。

### 4. Windows 上运行 `python3` 打开微软应用商店，或报 `UnicodeEncodeError: 'gbk'`
- **原因**：Windows 默认的 `python3` 只是应用商店空壳；直接重定向中文输出时默认编码是 GBK。
- **解决**：一律通过 `node tools/env/py.mjs <脚本>` 执行 Python（它会自动跳过应用商店空壳并固定 `PYTHONUTF8=1`、`PYTHONIOENCODING=utf-8`）。若必须手动调用 Python，先设环境变量：
  ```bash
  export PYTHONUTF8=1
  ```
  ```powershell
  $env:PYTHONUTF8 = '1'
  ```

### 5. Playwright 提示运行 `npx playwright install`，或报 `Executable doesn't exist at …chromium_headless_shell-1243…`
- **原因**：Playwright 横幅不知道本仓库锁定了 `playwright-core 1.63.0` 与指定版本的 `chromium-headless-shell`；或 `PLAYWRIGHT_BROWSERS_PATH` 指向了别的目录。
- **解决**：**不要**执行 `npx playwright install`（会拉取其他版本和全套浏览器）。直接运行 `beiming setup`（Linux 缺系统库时加 `-- --with-deps`）只装锁定版本。

### 6. `spawn ffmpeg ENOENT` 或 `Unknown encoder 'libx264'`
- **原因**：PATH 里没有 FFmpeg，或者装到了缺少 `libx264` 的精简版（例如 Playwright 顺带下载的那份 ffmpeg）。
- **解决**：安装完整构建的 FFmpeg 7 及以上版本（macOS 用 `brew install ffmpeg`，Windows 用 `winget install --id Gyan.FFmpeg -e` 后重开终端，Linux 用发行版 7+ 包或静态发行版），运行 `beiming doctor` 确认 `ffmpeg.version` 与 `ffmpeg.components` 均通过。

### 7. `beiming setup` 报 `.venv 已存在但不能用` 或拒绝改动 `node_modules`
- **原因**：`.venv` 不是 `setup` 创建且 Python 版本不匹配时，工具不会擅自删除；`node_modules` 若是指向别处的符号链接，工具也会拒绝覆写。
- **解决**：确认 `.venv` 中无须保留私有内容后执行 `beiming setup --recreate-venv`；若 `node_modules` 是符号链接，到目标检出目录跑 `npm ci`，或删掉链接后在本仓库跑 `npm ci`。

### 8. 国内网络或内网下载浏览器、Python 包超时
- **原因**：默认下载源连接缓慢或被防火墙拦截。
- **解决**：配置下载镜像后再运行 `beiming setup`（离线拷贝缓存的方法见 [docs/ENVIRONMENT.md「镜像与离线安装」](ENVIRONMENT.md#镜像与离线安装)）：
  ```bash
  export PLAYWRIGHT_DOWNLOAD_HOST=https://<你的镜像地址>
  export UV_DEFAULT_INDEX=https://<你的 PyPI 镜像>/simple
  beiming setup
  ```
  ```powershell
  $env:PLAYWRIGHT_DOWNLOAD_HOST = 'https://<你的镜像地址>'
  $env:UV_DEFAULT_INDEX = 'https://<你的 PyPI 镜像>/simple'
  beiming setup
  ```

### 9. Windows PowerShell 提示「此系统上禁止运行脚本」
- **原因**：PowerShell 执行策略阻止了 `npm.ps1`。
- **解决**：把命令中的 `npm` 换成 `npm.cmd`，或按自身安全策略决定是否执行 `Set-ExecutionPolicy -Scope CurrentUser RemoteSigned`。

### 10. `set: -: invalid option`、`$'\r': command not found`，或 `casebook.py check` 报 `Checksum mismatch`
- **原因**：文本文件或归档文件被 git 转换成了 CRLF 换行。
- **解决**：运行 `beiming doctor` 查看 `git.eol` 给出的重新检出命令（先确认 `git config core.autocrlf false` 再按 `.gitattributes` 恢复 LF），不要手动编辑 `cases/source/` 与 `cases/vendor/`。

### 11. 第一次运行声音步骤耗时半分钟以上
- **原因**：新环境首次导入 `numpy`、`scipy`、`soundfile`、`soxr` 时系统会首次加载并校验原生动态库（macOS 实测 37–75 秒）。
- **解决**：正常现象，第二次运行会降到 1–2 秒；`beiming setup` 已在安装末尾预先导入一次。

---

## 二、显卡、渲染与 Blender

### 12. 渲染极慢、日志提示 SwiftShader 软件渲染，或出片直接退出 3
- **原因**：当前机器没有可用硬件 GPU，或 ANGLE 后端未选到独显；统一出片默认要求硬件渲染（`BEIMING_GPU=required`）。
- **解决**：
  - 有 NVIDIA 独显时（Windows / Linux），显式指定 Vulkan 后端：
    ```bash
    export BEIMING_ANGLE=vulkan
    ```
    ```powershell
    $env:BEIMING_ANGLE = 'vulkan'
    ```
  - 确实没有显卡（例如纯 CPU 服务器或 CI 冒烟），显式放行软件渲染（注意仅作验证，交付渲染建议在真卡完成）：
    ```bash
    export BEIMING_ANGLE=swiftshader
    export BEIMING_GPU=software-ok
    ```
    ```powershell
    $env:BEIMING_ANGLE = 'swiftshader'
    $env:BEIMING_GPU = 'software-ok'
    ```

### 13. Windows 上 WebGL 上下文创建失败或落到核显
- **原因**：Windows 默认的 D3D11 后端常选中核显而非独显。
- **解决**：先按第 12 条把 `BEIMING_ANGLE` 设为 `vulkan`，并运行 `node tools/rtx/gpucheck.mjs` 对比各后端可用情况。

### 14. `beiming doctor` 中 `blender.runtime` 报 `warn` 或 `fail`
- **原因**：本仓库统一锁定 **Blender 5.2.3 LTS** 及三平台主程序 SHA-256（[D15](DECISIONS.md#D15)）。未安装且未设 `BEIMING_BLENDER` 时只报 `info` 不阻断；若安装了其他版本（如 5.2.0）、二进制摘要不符，或显式设置了失效的 `BEIMING_BLENDER` 路径，会告警或失败。
- **解决**：安装官方 Blender 5.2.3 LTS 并让 `BEIMING_BLENDER` 指向正确可执行文件（Linux x64 可用 `node tools/env/fetch-blender.mjs --dir <目录>` 下载并自动校对包与主程序双重 SHA-256）；不需要 Blender 帧源时取消无效的 `BEIMING_BLENDER`。

---

## 三、四条路线各自常见坑

### 15. A 路线：渲染报「找不到字体清单」
- **原因**：新建 A 路线作品或修改片名/字幕文字后未生成作品字体子集。
- **解决**：运行 `beiming fonts subset films/<名字>`；若提示缓存里缺少原始字体，先跑一次 `beiming fonts fetch`（内网环境可将锁定字体拷进 `.cache/fonts/` 校验通过即可）。

### 16. A 路线：浅色片名或字幕在 QA 阶段被对比度硬门拒收（< 3:1）
- **原因**：晨空、亮天背景亮度高于中灰，文字自身的光晕或阴影不计入背景亮度，对比度不足 3:1。
- **解决**：改用墨色题款，或把文字挪到暗水面、山影等暗落点，或在场景内为文字衬一层暗云影。

### 17. A 路线：单帧抽帧与整片画面不一致（乱序渲染不通过）
- **原因**：多个镜头共用同一套材质 uniform，仅在后一个镜头修改而未在前一个镜头每帧复位。
- **解决**：所有逐帧变化的共享 uniform 须在每帧全量写入（例如经 `setToon` 统一写全），确保任意帧单独、乱序渲染结果逐字节一致。

### 18. B 路线：预检或 `beiming doctor --route b` 退出码 3
- **原因**：常见有三类——① 渲染程序还没装，或 `R3D_BIN` 指向的文件失效；② 修改了 `packages/r3d/` 源码，但 `engine/native/runtime.lock.json` 的 `sourceTree` 或已编译运行时的 `.beiming-runtime.json` 哈希与当前工作树不一致；③ 作品不在 git 工作树里（例如 `git archive` 导出的目录；做片目录由 `beiming setup` 建好 git，没装 git 时会跳过）。
- **解决**：只做片的，装好 git 后在做片目录里重跑 `beiming setup`，渲染程序会一起补上（没补上时它会说，再运行 `beiming install r3d`），装好后自动找到，不用设变量。改运行时源码的，确认目录是 `git clone` / `git worktree` 检出，按 [D21](DECISIONS.md#D21) 重建并设置 `R3D_BIN`：
  ```bash
  node engine/native/runtime.mjs build              # 若改过 packages/r3d 源码，加 --update-lock
  export R3D_BIN=<build 输出的可执行文件完整路径>
  beiming doctor --route b
  ```
  ```powershell
  node engine/native/runtime.mjs build              # 若改过 packages/r3d 源码，加 --update-lock
  $env:R3D_BIN = '<build 输出的可执行文件完整路径>'
  beiming doctor --route b
  ```

### 19. B 路线：辅助模块报错被拒（`REFUSED`）
- **原因**：运行时仅改写入口 `film.tsx` 的外部相对 import，辅助模块（如 `layout.js`）如果 `import` 作品目录之外的文件会被拒绝。
- **解决**：把辅助模块写成纯函数，所需引擎能力由 `film.tsx` 作为参数传入；也不要在 B 路线模块里 `import three`。

### 20. C 路线：千万不要运行 `cases/vendor/` 自带的 `setup.sh`
- **原因**：第三方风格库快照自带的 `setup.sh` 会去外部克隆并拉取上游最新 `main`，破坏本仓库锁定的固定快照。
- **解决**：只使用本仓库工具（如 `node tools/c-runtime.mjs setup`）准备隔离运行时；还原历史作品测试渲染时，不要使用 `--source-only`（它不含图片与字体素材）。

### 21. C 路线：`cuecheck` 报拍点偏差超限
- **原因**：打点时刻没有落在整数帧上（默认容差 0.5 ms）。
- **解决**：选用每拍正好对应整数帧的 BPM（如 24 fps 下 90 BPM 为每拍 16 帧、120 BPM 为每拍 12 帧；30 fps 下 90 BPM 为每拍 20 帧），拍内分数优先用 `1/2`、`1/4`。

### 22. D 路线：物体在画面里静止不动，或 `shotSpp` 校验退出 4
- **原因**：静态网格首帧建完加速结构后默认固定，运动物体须显式标记 `.movable = true`；`shotSpp` 只接受 `shots[]` 中登记的镜头 ID，写帧号区间（如 `"36-72"`）会被校验器拒收。另外在 `renderFrame` 里用 `Math.random()` 或跨帧累加变量会让抽帧与续跑错位。
- **解决**：在 `setup` 阶段为所有运动物体、附着件和移动灯光设置 `.movable = true`；`shotSpp` 改用镜头 ID 键名；随机量一律改为基于 `frameSeed(film.pathtrace.seed, frame)` 的纯确定性计算。

### 23. D 路线：质检的 `texts.glyphs` 不通过，或检查、出片时说缺片名字体
- **原因**：`texts.glyphs` 会拿成片画面和作品报的文字逐字比。2.2.2 及更早的模版建的作品只画了方格、没画字，重新出片就会报「画的不是这行字」。说缺字体，是这个做片文件夹里还没取过片名用的开源字体。
- **解决**：旧作品照 [D 路线手册](../routes/d-pathtrace/README.md#给旧作品补片名)「给旧作品补片名」一节补上真字；缺字体就运行 `beiming fonts fetch --only noto-sans-sc`（约 18 MB，每个做片文件夹一次）。提示片名里有字体没有的字时，改片名，或在 `film.json` 的 `fonts` 里换一款字体。

---

## 四、验收、提交与合规

### 24. `beiming film build` 跑完但退出码 4，或不确定何时能写「已交付」
- **原因**：机器 QA 硬门未全过（如黑帧、冻结、对比度不足、响度超标或未关闭的已知问题）。注意：`films/<名字>/out/latest` 是只存运行号（`<run-id>`）的纯文本指针文件，不是目录，且 QA 失败（退出码 4）的运行**不会**更新 `out/latest`。
  另一种情况是一帧没渲就退出 4，并写着缺什么、下一步做什么：新建的片子还没走完看片流程，照提示做，或看 `beiming film status films/<名字>`（规矩见 [审片总页](creative-review/README.md)）。
- **解决**（机器 QA 没过的）：
  1. 从报错输出里取本次 `<run-id>`，或运行 `beiming film status films/<名字>` 查看「最近一次失败」对应的 `<run-id>`（完整运行目录位于 `films/<名字>/out/<run-id>/`）。
  2. 打开 `films/<名字>/out/<run-id>/qa/report.md`，按「必须先修的问题」逐条修复。
  3. 改动作品源码或素材后，重跑 `beiming film build films/<名字>`（未改动步骤会复用缓存）；若只调整了 QA 豁免或阈值、想对同一运行目录直接复检，执行 `beiming film qa films/<名字> --run <run-id>`（因 `out/latest` 未指向失败运行，须显式传 `--run`）。
  4. 按 [D08](DECISIONS.md#D08)，机器 QA 退出 0 仅代表「代理检查通过」，只有 `beiming film status films/<名字>` 显示 `accepted`（经人工审看确认）后才能标为「已交付」。

### 25. `git commit` 被提交钩子或 `npm run comp:scan -- --staged` 拦截
- **原因**：暂存区里出现了超 5 MiB 的文件、`films/*/out/` 产物、个人邮箱、本机绝对路径、内网地址、凭据，或带查询串的第三方签名链接。
- **解决**：
  - 产物与大文件取消暂存并按 [D10](DECISIONS.md#D10) 移出 git；
  - 凭据与本机路径立即清除（若已推送过凭据须先在服务控制台吊销）；
  - 过期第三方签名下载链接去掉 `?` 后的查询串即可（[D02](DECISIONS.md#D02)）；
  - 提交邮箱改为 GitHub noreply 格式（`<数字 ID>+<用户名>@users.noreply.github.com`）；
  - **不要**使用 `--no-verify` 绕过检查。

### 26. 改了 `CHANGELOG.md` 导致冲突或检查不过
- **原因**：为避免并行分支争抢根目录 `CHANGELOG.md`，仓库约定普通 PR 不直接编辑 `CHANGELOG.md`。
- **解决**：撤销对 `CHANGELOG.md` 的新增条目，改为在 `changelog.d/` 新建 `<名字>.<分类>.md` 片段（格式见 [changelog.d/README.md](../changelog.d/README.md)），并跑 `npm run check:pre-push` 验证。
