# 架构边界索引

> 读者：维护者与 agent｜状态：导航｜依据：2026-12-14 源码核对

本目录按边界分写，一页讲清一条边界「分开了什么、谁可以引用或写哪里、由哪个检查守着、改之前先看、已知的缺口」。全部现行架构决定见 [DECISIONS.md](../DECISIONS.md)。

| 边界 | 一句话 | 由哪个检查守着 |
|---|---|---|
| [内核分层](core-layers.md) | `core/` 下 8 个子目录与 `packages/` 的单向依赖层次与纯度边界 | `beiming/kernel/guard.mjs`、`tools/check-editor-boundaries.mjs`、`tools/check-file-cycles.mjs` |
| [新旧目录的边界](legacy-core-boundary.md) | 旧目录、`beiming/` 与 `core/` 之间的引用规则、D23 放行目录与 `engine -> tools` 名单 | `beiming/kernel/guard.mjs`、`tools/check-file-cycles.mjs` |
| [给 agent 的控制面](agent-control-plane.md) | 八个工具从命令到常驻进程的调用链、数据目录及接通现状 | `agent.mcp-entries`、`tools/sync-agent-versions.mjs`、`core/api` 单测 |
| [渲染后端与插件](backends-and-plugins.md) | 后端登记表、能力与清单协议、外部插件装载、摘要锁与首版范围 | `core/backends` 与 `tests/tools/plugins.test.mjs`、`beiming/kernel/guard.mjs` |
| [发行包的边界](package-boundary.md) | 哪些命令随包发、做片目录怎么来、打包文件闭包与装好后真做一支片的检查 | `tools/pack-files.mjs --check`、`tools/smoke-packed-packages.mjs`、`core.doc-commands` |
| [B 路线运行时的边界](route-b-runtime-boundary.md) | 仓内运行时源码、MIT 编排目录与仓外构建产物的隔离（D21、D22） | `route-b.*`、`comp.fsl-boundary`、`comp.reuse`、`core.upstream-names` |
| [作品与产物](films-and-outputs.md) | 唯一可写作品区、不入库产物区与只读区的工具前、提交前拦截 | `.claude/hooks/guard.mjs`、`.githooks/pre-commit.mjs`、`core.*`、`film.out-untracked`、`tools/check-fence.mjs` |
| [Rust core-render 独立拆分仓边界](core-render-split-boundary.md) | `beiming/sources/core/path/` 拆仓后的 Cargo 清单与源码零 `unwrap` 契约 | `tools/release/check-core-render-split.mjs`（推送前快检自动运行） |

本目录的章节完备性由 `core.architecture-pages`（`node tools/repo-check.mjs --only core.architecture-pages`）守着。
