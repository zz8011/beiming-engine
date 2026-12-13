# 发行包的边界

> 读者：维护者与 agent｜状态：源码分析｜依据：2026-12-14 源码核对

## 分开了什么

把面向外部用户经 npm 安装运行的 `beiming-engine` 发行包，与必须在完整仓库检出目录里才能使用的四路线工程工具分开。发行包只带控制面、体检、MCP 与插件管理所需的最小文件闭包和宽松许可声明，不把四路线模版、案例归档、测试、只读快照和非 MIT 运行时源码打进包里。发版步骤与回滚细节见 [RELEASING.md](../RELEASING.md)。

## 谁可以引用谁

**两类命令（单源定义在 `tools/cli.mjs` 的 `COMMANDS` 表，按 `where` 字段切分）**：

- **装包可用（`where: "anywhere"`）**：`doctor`、`capabilities`、`mcp connect`、`mcp setup`、`plugin add`、`plugin list`、`plugin remove`。
- **仅限仓库检出（`where: "checkout"`）**：其余子命令（`setup`、`new`、`film`、`qa`、`paint`、`offscreen`、`audio`、`fonts`、`plates`、`dcc sync`、`b`、`c`、`check`、`smoke`）。当 `tools/cli.mjs` 检测到自身位于 `node_modules` 内（`isInstalledPackage()`）时，拒绝执行并退出 3，提示改在仓库检出目录运行。

**发行包文件清单的计算规则**：

- `node tools/pack-files.mjs` 从 `tools/cli.mjs` 及其全部 `where: "anywhere"` 入口脚本（含参数里引用的文件）出发，复用 `tools/check-editor-boundaries.mjs` 的静态导入解析器求完整引用闭包。
- 合并 `tools/pack-files.extra.json`（清单、协议、非静态引用的工作台与辅助文件，必须全部为已被 git 跟踪的非测试文件），去重排序后写入 `package.json` 的 `files` 字段（当前文件数见 `node tools/pack-files.mjs --check` 输出）。
- 闭包内引用的全部第三方包必须在 `package.json` 的 `dependencies` 或 `optionalDependencies` 中声明；仓内 `package.json` 保持 `"private": true`，仅在发版工作流中临时去掉后发布（见 [RELEASING.md](../RELEASING.md)）。

## 由哪个检查守着

- `tools/pack-files.mjs --check`：运行 `node tools/pack-files.mjs --check`（`npm run check:pre-push` 包含），若 `package.json` 的 `files` 漂移或存在未声明第三方依赖，退出 4 并列出增删差异。
- `tools/smoke-packed-packages.mjs`：运行 `node tools/smoke-packed-packages.mjs`（加 `--install` 做隔离安装冒烟），校验 `npm pack` 产物不含禁止前缀或目录（如 `packages/raea`、`cases/`、`films/`、`tests/`）、全部符合 `REUSE.toml` 宽松许可白名单（`MIT`、`OFL-1.1`、`CC0-1.0`、`CC-BY-4.0`）、无敏感泄漏、无符号链接，且装包后 8 动词 MCP 链路可跑通。
- `tools/sync-agent-versions.mjs --check`（`npm run check:pre-push` 包含）与 `node beiming/kernel/guard.mjs --release-oss`。

## 改之前先看

- [docs/RELEASING.md](../RELEASING.md)（发版清单、权限准备与出错收场）
- [tools/cli.mjs](../../tools/cli.mjs)（`COMMANDS` 表与 `anywhere` / `checkout` 分流）
- [tools/pack-files.mjs](../../tools/pack-files.mjs) 与 [tools/pack-files.extra.json](../../tools/pack-files.extra.json)
- [tools/smoke-packed-packages.mjs](../../tools/smoke-packed-packages.mjs) 与 [package.json](../../package.json)

## 已知的缺口

- 四路线完整制片命令（`new`、`film`、`qa` 等）目前只支持仓库检出目录，装包模式尚未覆盖。
- 装包状态下 `beiming doctor` 把只对仓库检出有意义的几项（锁文件、浏览器包、仓内 Python、仓内字体、案例库）标成不检查；名单写在 `tools/env/doctor.mjs` 的 `CHECKOUT_ONLY`，新增这类检查时要记得加进去。
- 发版工作流里的 `mesa-vulkan-drivers` 软件 Vulkan 冒烟尚未在真实 GitHub Actions 上空跑验证（见 [RELEASING.md#2-第一次发版前要准备的](../RELEASING.md#2-第一次发版前要准备的)）。
