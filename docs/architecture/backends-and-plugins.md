# 渲染后端与插件

> 读者：维护者与 agent｜状态：源码分析｜依据：2026-12-14 源码核对

## 分开了什么

把渲染能力描述、后端登记表与具体后端实现拆开，并把仓内内置后端和仓外第三方插件隔离开。内核只认统一的渲染后端接口（`RenderBackend`）、能力协议（`caps/1.0`）和清单协议（`plugin-manifest/1.0`），外部实现通过本地登记装载，不写死在主干里。开发步骤、清单字段与入口导出细节见 [PLUGINS.md](../PLUGINS.md)。

## 谁可以引用谁

- **登记表与协议层**：`core/kernel/spi.mjs` 定义 `RenderBackend` 接口、`FramePacket` 校验与 `createRenderBackendRegistry`；`core/backends/caps.mjs` 单源校验规范后端标识（`beiming-*` 或 `ext.<id>`）；`core/backends/plugin-manifest.mjs` 校验 `plugin.json`（协议涵盖 `render-backend`、`card-pack`、`audio-provider`、`qa-probe` 四类与 `in-process`、`subprocess` 两种隔离级别，其中强著佐权许可如 GPL/AGPL/LGPL/EPL/OSL/EUPL/SSPL 禁止 `in-process`）；`core/backends/index.mjs` 负责注册内置后端与按清单注册后端。
- **外部插件装载**：`beiming plugin add`、`beiming plugin list`、`beiming plugin remove`（`beiming/api/plugin-cli.mjs` -> `beiming/api/plugins.mjs`）把插件登记到 `$BEIMING_HOME/plugins.json`（`beiming-plugins/1.0`）；每次启动渲染控制面时，`beiming/api/render-runtime.mjs` 经 `beiming/api/plugin-load.mjs` 一次性装载已登记插件，与内置后端同进同一登记表，但插件不得占用内置后端标识。
- **摘要锁**：登记时计算入口文件 SHA-256 并核对 `plugin.json` 的 `executorDigest`；每次启动装载前再次经 `realpath` 校验入口文件未逃逸插件目录，并同时比对 `plugins.json` 的 `entryDigest` 与 `plugin.json` 的 `executorDigest`，不匹配或文件被改即拒绝装载。
- **这一版只支持**：仅装载 `kind: "render-backend"` 且 `isolation: "in-process"` 的本地目录插件；不支持远端下载、子进程隔离（`subprocess`）、强著佐权许可插件、卡片包（`card-pack`）、音频提供方（`audio-provider`）与质检探针（`qa-probe`），其余限制见 [PLUGINS.md#这一版不支持](../PLUGINS.md#这一版不支持)。

## 由哪个检查守着

- 单元测试：`node --test "core/backends/*.test.mjs"` 与 `node --test "tests/tools/plugins.test.mjs"`，覆盖后端标识单源校验、清单与许可隔离、摘要锁防篡改与路径逃逸，以及插件接入 `probe` / `run` 链路。
- 依赖边界：`node beiming/kernel/guard.mjs`（`npm run check:pre-push` 包含），守住 `core/backends/` 不反引 `beiming/`、不直接读 `process.env`，以及动态 `import()` 装载外部插件仅限白名单文件 `beiming/api/plugin-load.mjs`。
- 发行包检查：`node tools/smoke-packed-packages.mjs` 验证未装插件时的能力清单与仅内置后端的默认状态。

## 改之前先看

- [docs/PLUGINS.md](../PLUGINS.md)（清单字段、入口导出、摘要锁与首版不支持项）
- [core/kernel/spi.mjs](../../core/kernel/spi.mjs)、[core/backends/caps.mjs](../../core/backends/caps.mjs)、[core/backends/plugin-manifest.mjs](../../core/backends/plugin-manifest.mjs)、[core/backends/index.mjs](../../core/backends/index.mjs)
- [beiming/api/plugins.mjs](../../beiming/api/plugins.mjs)、[beiming/api/plugin-load.mjs](../../beiming/api/plugin-load.mjs)、[beiming/api/render-runtime.mjs](../../beiming/api/render-runtime.mjs)

## 已知的缺口

- 摘要锁只哈希单个 `entry` 文件本身，不覆盖它经相对路径 `import` 的同目录依赖文件。
- `in-process` 插件与宿主同进程运行，无沙箱隔离。
- `beiming/api/plugin-load.mjs` 仍位于 `beiming/kernel/guard.mjs` 的 `DYNAMIC_IMPORT_LEGACY_ALLOWLIST` 中。
- `beiming/api/render-runtime.mjs` 默认仅注册 `beiming-webgpu`，能力清单里其余 6 个内置后端标识在未装插件时均处于 `adapter-required` 状态。
