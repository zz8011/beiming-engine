# 新旧目录的边界

> 读者：维护者与 agent｜状态：源码分析｜依据：2026-12-14 源码核对

## 分开了什么

仓库正从旧四路线工程目录向 `core/` 新内核迁移。这条边界把旧目录（`engine/`、`tools/`、`routes/`、`films/`、`site/`、`cases/`）、过渡兼容层（`beiming/`）与新内核（`core/`、`packages/`）隔开，防止新内核反过来依赖旧代码，也防止旧目录随意穿透新内核内部。

## 谁可以引用谁

| 发起方 | 目标 | 规则 |
|---|---|---|
| `core/`、`packages/`（不含 `forma`、`raea`） | `beiming/` 或旧目录 | 禁止 |
| `beiming/` | `core/`、`packages/` | 允许（兼容与薄包装，组件间不得成环） |
| `beiming/` | 旧目录 | 禁止 |
| 旧目录（`engine/`、`tools/`、`routes/`、`films/`、`site/`、`cases/`） | `core/`、`packages/`、`beiming/` | 默认禁止；仅放行下面两类白名单 |
| `engine/` | `tools/` | 只允许引用 `tools/lib/cli.mjs`，边数只减不增（当前读数见 `tools/check-file-cycles.mjs` 输出） |

- **D23 放行的三个 `core/` 叶子目录**（见 [DECISIONS.md#D23](../DECISIONS.md#D23)）：旧目录允许直接引用 `core/foundation`、`core/verify`、`core/backends/webgpu`，避免重复维护基础工具、验收和 WebGPU 后端。
- **唯一旧静态边界豁免**：`tools/nightly/rebuild.mjs` 允许静态引用 `beiming/` 下指定核验与归档模块（具体名单见 `guard.mjs` 的 `ALLOWED_LEGACY_STATIC_BOUNDARY`）。
- **`engine/` 动态加载只减不增**：`engine/` 内禁止新增非常量路径的 `import()`、`require()` 与 `createRequire()`，存量白名单（文件与命中数见 `node tools/check-file-cycles.mjs --json`）只减不增。
- `cases/vendor/` 与 `cases/source/` 为只读归档目录，不参与依赖扫描。

## 由哪个检查守着

- `beiming/kernel/guard.mjs`：运行 `node beiming/kernel/guard.mjs`（`npm run check:pre-push` 包含），违规退出非 0 并按规则码报错（`no-legacy-import`、`no-reverse-import`、`dag-reverse-dep`、`ownership-dirs`、`dag-cycle`、`no-dynamic-bypass`、`file-size-limit`）。
- `tools/check-file-cycles.mjs`：运行 `node tools/check-file-cycles.mjs`（`npm run check:pre-push` 包含），发现文件级循环依赖、`engine -> tools` 超出上限或引用非法目标、新增 `engine/` 动态加载时退出 4 并列出文件与行号。

## 改之前先看

- [beiming/kernel/guard.mjs](../../beiming/kernel/guard.mjs)（`legacyRoots`、`ALLOWED_LEGACY_CORE_DIRS`、`ALLOWED_LEGACY_STATIC_BOUNDARY`、`LEGACY_FILE_LINE_LIMITS`）
- [tools/check-file-cycles.mjs](../../tools/check-file-cycles.mjs)（`MAX_ENGINE_TO_TOOLS_EDGES`、`ALLOWED_ENGINE_TO_TOOLS_TARGETS`、`ENGINE_DYNAMIC_LOAD_ALLOWLIST`）
- [docs/DECISIONS.md#D23](../DECISIONS.md#D23)（三条放行目录的决定与重审条件）
- [beiming/kernel/contracts/ownership/ownership.json](../../beiming/kernel/contracts/ownership/ownership.json)（`beiming/` 一级组件登记表）

## 已知的缺口

- `beiming/kernel/guard.mjs` 仍保留历史债务名单：`LEGACY_FILE_LINE_LIMITS`（含 `guard.mjs` 自身）、`DYNAMIC_IMPORT_LEGACY_ALLOWLIST` 及 `tools/nightly/rebuild.mjs` 静态豁免；`tools/check-file-cycles.mjs` 仍保留 `engine -> tools/lib/cli.mjs` 存量边与 `engine/` 动态加载存量名单（具体数量见两脚本源码与输出）。
- `guard.mjs` 命令行解析了 `--standalone` 参数并传给 `checkArchitecture()`，但函数体内未读取该参数，实际不生效。
- `src/`、`lab/`、`examples/` 不在 `guard.mjs` 的 `legacyRoots` 列表中，其对 `core/` 或 `beiming/` 的反向引用不被 `guard.mjs` 拦截（仅由 `tools/check-file-cycles.mjs` 查循环依赖）。
