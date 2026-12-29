# 发行包的边界

> 读者：维护者与 agent｜状态：源码分析｜依据：2026-12-23 源码核对

## 分开了什么

把使用者从 npm 装的 `beiming-engine-server` 发行包，与只有维护引擎才用得到的东西分开。发行包带做片、体检、建模、接 agent 和插件管理要用的全部文件：四条路线的模版和手册、出片链、质检、声音、字体清单。不带案例归档、测试、只读快照、非 MIT 运行时源码、保留权利的图片（共享底板和参考图按登记的指纹联网取，见 `beiming plates fetch`）和《北冥》自己的作品源码。发版步骤与回滚细节见 [RELEASING.md](../RELEASING.md)。

**做片目录**：作品按仓库的目录结构引用引擎，不能写进安装目录（升级、重装会被删掉）。装好的人在自己选的文件夹里运行一次 `beiming setup`，引擎文件从安装包复制进来，`node_modules` 链接到安装包的依赖，`films/` 归使用者。版本与每个文件的 sha256 记在根部的 `.beiming-workspace.json`；装了新版后，下一条做片命令先按这份记录换掉引擎文件，使用者改过的另存到 `engine-backup/`，装的比做片目录旧就拒绝。读在 `core/foundation/workspace.mjs`，写在 `tools/env/lib/workspace.mjs`。

## 谁可以引用谁

**三类命令（单源定义在 `tools/cli.mjs` 的 `COMMANDS` 表，按 `where` 字段切分）**：

- **在哪里都能用（`where: "anywhere"`）**：`doctor`、`capabilities`、`content`、`for3d`、`install r3d`、`mcp connect`、`mcp setup`、`plugin add`、`plugin list`、`plugin remove`。
- **在做片目录或仓库检出里用（`where: "films"`）**：`setup`、`new`、`film`、`qa`、`paint`、`offscreen`、`audio`（除 `build`）、`fonts`、`plates`、`dcc sync`、`b`（除 `build-runtime`）。在别的文件夹里敲，退出 3 并提示先运行 `beiming setup`。
- **只在引擎仓库里用（`where: "checkout"`）**：`audio build`、`b build-runtime`、`c styles`、`c setup`、`c runtime`、`check`、`smoke`。不进安装包；装好的人敲了退出 3，表里的 `instead` 说明该用什么。

**发行包文件清单的计算规则**：

- `node tools/pack-files.mjs` 从 `tools/cli.mjs` 及前两类命令的入口脚本（含参数里引用的文件）出发，复用 `tools/check-editor-boundaries.mjs` 的静态导入解析器求完整引用闭包。
- 合并 `tools/pack-files.extra.json`（清单、协议、非静态引用的工作台与辅助文件，必须全部为已被 git 跟踪的非测试文件），去重排序后写入 `package.json` 的 `files` 字段（当前文件数见 `node tools/pack-files.mjs --check` 输出）。
- 随包文件名只用英文：英文版 Windows 自带的 tar 解不开带中文名的包。清单里出现别的字符时 `tools/pack-files.mjs` 退出 4；这类文档不随包发，在手册里写成公开仓库的网址。
- 闭包内引用的全部第三方包必须在 `package.json` 的 `dependencies` 或 `optionalDependencies` 中声明；仓内 `package.json` 保持 `"private": true`，仅在发版工作流中临时去掉后发布（见 [RELEASING.md](../RELEASING.md)）。

## 由哪个检查守着

- `tools/pack-files.mjs --check`：运行 `node tools/pack-files.mjs --check`（`npm run check:pre-push` 包含），若 `package.json` 的 `files` 漂移或存在未声明第三方依赖，退出 4 并列出增删差异。
- `tools/smoke-packed-packages.mjs`：运行 `node tools/smoke-packed-packages.mjs`（加 `--install` 做隔离安装冒烟），校验 `npm pack` 产物不含禁止前缀或目录（如 `packages/r3d`、`cases/`、`films/`、`tests/`）、全部符合 `REUSE.toml` 宽松许可白名单（`MIT`、`OFL-1.1`、`CC0-1.0`、`CC-BY-4.0`）、无敏感泄漏、无符号链接；`--install` 再照使用者的步骤真做一支片：`beiming setup`、四条路线新建与检查、照看片流程出正式版、再出一版（没走到的步骤要被拒绝）、汇成片型表，并把帮助里列为装好能用的命令逐条启动一次，最后经 `beiming mcp connect` 出一段片。改到随包文件的合并请求在 Linux、Windows 上跑（`env-smoke`），碰到装机、环境或原生程序的再加 macOS；合进主干和发版前三个平台都跑。
- `core.doc-commands`（`node tools/repo-check.mjs --only core.doc-commands`）：随包的说明、首页和还没发布的更新说明里写到的 `beiming` 命令要真有；装好用不了又没写明「只在引擎仓库里能用」就报错。
- `tools/sync-agent-versions.mjs --check`（`npm run check:pre-push` 包含）与 `node beiming/kernel/guard.mjs --release-oss`。

## 改之前先看

- [docs/RELEASING.md](../RELEASING.md)（发版清单、权限准备与出错收场）
- [tools/cli.mjs](../../tools/cli.mjs)（`COMMANDS` 表与三类命令的分流）
- [tools/pack-files.mjs](../../tools/pack-files.mjs) 与 [tools/pack-files.extra.json](../../tools/pack-files.extra.json)
- [tools/smoke-packed-packages.mjs](../../tools/smoke-packed-packages.mjs) 与 [package.json](../../package.json)

## 已知的缺口

- D 路线的路径追踪渲染程序不随包发，要自备并用 `BEIMING_PT_BIN` 指过去；B 路线的渲染程序由 `beiming install r3d` 按平台拉取，流水线的机器没有显卡，不在上面的真做片检查里出 B 路线的片。
- 在做片目录里直接敲 `node engine/render/…` 不会先核对版本，只有经 `beiming` 敲的命令会。
- 还没建做片目录时，`beiming doctor` 把要等 `beiming setup` 之后才该有的几项（依赖、浏览器、Python 环境、字体等）标成不检查；名单写在 `tools/env/doctor.mjs` 的 `AFTER_SETUP`，新增这类检查时要记得加进去。
- 发版工作流里的 `mesa-vulkan-drivers` 软件 Vulkan 冒烟尚未在真实 GitHub Actions 上空跑验证（见 [RELEASING.md#2-第一次发版前要准备的](../RELEASING.md#2-第一次发版前要准备的)）。
