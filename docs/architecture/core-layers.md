# 内核分层

> 读者：维护者与 agent｜状态：源码分析｜依据：2026-12-14 源码核对

## 分开了什么

把 `core/` 拆成 8 个子目录并按层级排成单向依赖图（DAG），连同 `packages/` 下的共享包一起收口，避免基础工具、纯计算内核、渲染后端、合成作业与对外控制面互相缠绕。每一层只管自己的职责，不反向引用上层，也不回引旧目录和 `beiming/`。

## 谁可以引用谁

| 层级 | 目录 | 管什么 | 可以引用 |
|---|---|---|---|
| L0 | `core/foundation` | 日志、原子写盘、环境配置（唯一 `process.env` 读取点） | 仅 Node 标准库 |
| L1 | `core/kernel` | FilmIR v1、模式校验、时间/随机/插值与三大插件接口（SPI） | L0 及本层（禁图形/渲染器包） |
| L2 | `core/media` | 色彩与几何纯函数模块 | L0–L1（禁同层互引） |
| L2 | `core/backends` | 渲染后端登记表、能力描述、`FramePacket` 与传输层 | L0–L1，及唯一同层例外 `core/media` |
| L2 | `packages/audio`（及其他非独立 `packages/*`） | 声音合成与声学模块 | L0–L1（禁同层互引） |
| L3 | `core/comp` | 合成、LUT、流式封装与 EXR 工作线程 | L0–L2 及同层无环引用 |
| L3 | `core/jobs` | 作业存储（SQLite WAL）、本地执行器与旧桥接 | L0–L2 及同层无环引用 |
| L3.5 | `core/verify` | 像素级与感知验收校验 | L0–L3 及本层 |
| L4 | `core/api` | 八动词控制面、HTTP/MCP/CLI、索引与工作台前端 | L0–L3.5 及本层 |

- `core/` 与 `packages/` 根目录不放散落源码文件，`core/` 下不得新建未登记子目录。
- `core/*` 与非独立 `packages/*` 禁止引用 `beiming/` 或旧目录，禁止直接读 `process.env`（`core/foundation/config.mjs` 除外），禁止动态 `import(expr)` 绕过，禁止硬编码 `.tmp`，单文件上限 600 行。
- `packages/forma`（独立几何内核）与 `packages/raea`（B 路线仓内运行时源码）独立于上述 DAG 扫描。
- 四个纯模块/浏览器入口（`beiming/kernel/eval/index.mjs`、`core/kernel/film-ir.mjs`、`core/media/geom/index.mjs`、`core/api/workbench/app.mjs`）必须零 Node 内置依赖（`film-ir.mjs` 仅许 `node:crypto`）且零重型渲染库依赖。

## 由哪个检查守着

- `beiming/kernel/guard.mjs`：运行 `node beiming/kernel/guard.mjs`（`npm run check:pre-push` 包含），违规退出非 0 并按规则码报错（`dag-rank-violation`、`dag-l2-peer`、`dag-cycle`、`dag-reverse-dep`、`dag-stray-file`、`dag-unknown-layer`、`no-direct-env`、`no-dynamic-bypass`、`no-fixed-tmp`、`file-size-limit`）。
- `tools/check-editor-boundaries.mjs`：运行 `node tools/check-editor-boundaries.mjs`（CI 与 `tests/tools/check-editor-boundaries.test.mjs` 运行），发现禁用导入或目录逃逸退出非 0 并报出策略名与模块路径。
- `tools/check-file-cycles.mjs`：运行 `node tools/check-file-cycles.mjs`（`npm run check:pre-push` 包含），发现文件级循环依赖退出 4。

## 改之前先看

- [beiming/kernel/guard.mjs](../../beiming/kernel/guard.mjs)（`CORE_LAYER_DIRS`、`DAG_LAYER_RANK` 与各条检查实现）
- [tools/check-editor-boundaries.mjs](../../tools/check-editor-boundaries.mjs)（纯模块静态闭包策略）
- [core/foundation/config.mjs](../../core/foundation/config.mjs)（唯一环境变量读取入口）
- [docs/specs/2026-12-06-core-refactor-spec.md](../specs/2026-12-06-core-refactor-spec.md)（历史设计背景，现状以代码为准）

## 已知的缺口

- `docs/specs/2026-12-06-core-refactor-spec.md` 仍只列了 6 个 `core/` 子目录，未写出已入码并纳入守卫的 `core/media`（L2）和 `core/verify`（L3.5）；根目录 `AGENTS.md` 已列全。
- `tools/check-editor-boundaries.mjs` 在 CI 运行，但未接入本地 `npm run check:pre-push`；其中 `style-lib-pure` 策略指向不存在的路径，运行时会被跳过。
