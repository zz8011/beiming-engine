# Rust core-render 独立拆分仓边界

> 读者：维护者与 agent｜状态：源码分析｜依据：2026-12-14 源码核对

## 分开了什么

把 `beiming/sources/core/path/`（`Cargo.toml` 的包名 `beiming-core-path`，编出的可执行程序名 `core-render`）从仓库其余目录切出，保证它能随时拆为独立 Rust 仓库或独立 crate 发布。默认构建保持为无脚本引擎依赖的纯数据与路径计算库，可选能力（脚本运行时、OIDN 等）只能通过显式 feature 启用，不影响默认构建。

## 谁可以引用谁

- **默认特性必须为空**：`Cargo.toml` 必须显式写明 `[features] default = []`；禁止默认开启任何 feature（含经别名间接启用，如 `default = ["full"]`、`full = ["script-runtime"]`）；`script-runtime` 按需启用 `rquickjs`、`base64`。
- **生产依赖禁项**：`[dependencies]`、`[dependencies.<名>]`、`[build-dependencies]` 及 `[target.<条件>.dependencies]` / `[target.<条件>.build-dependencies]` 禁止直接、非可选地引入 `rquickjs`、`base64`、`web-time`（含 `package = "..."` 重命名）；`[dev-dependencies]` 不算生产依赖。
- **禁止仓外路径与继承**：全部依赖表（含 dev 依赖）以及 `[patch.*]`、`[replace]` 的 `path` 禁止 POSIX 绝对路径、Windows 盘符或 UNC 路径、主目录路径及任何含 `..` 的父目录逃逸；禁止 `workspace = true` 继承与指向仓外的符号链接。
- **源码零非测试 `unwrap`**：`src/**/*.rs` 生产代码禁止 `.unwrap(`（含空白与换行）及 `Option::` / `Result::` 的 UFCS `unwrap` 调用（`unwrap_or` 等不拦）；仅 `#[cfg(test)]`、`#[test]`、`#![cfg(test)]` 作用域允许（标在字段、`match` 分支或 `use` 上时仅作用到对应 `,` / `;` 为止）。
- **与 B 路线的分离**：依 [DECISIONS.md#D21](../DECISIONS.md#D21)，B 路线仓内原生运行时位于 `packages/raea/` 并仓外构建，不与本目录混用。

## 由哪个检查守着

- `tools/release/check-core-render-split.mjs`：本地运行 `node tools/release/check-core-render-split.mjs`（可加 `--json`），使用零依赖严格 TOML 解析器与对齐 `src/unwrap_guard.rs` 的词法扫描逐项核对以上契约，缺 `Cargo.toml` 或 `src/` 返回结构化错误；退出 0 通过，1 契约不满足，2 用法错误。
- `npm run check:pre-push`：默认快档的「core-render 拆仓边界」一项对 Git 快照运行该脚本，并拒绝本目录下的 Git 符号链接（模式 `120000`），失败整包退出 4。

## 改之前先看

- [beiming/sources/core/path/Cargo.toml](../../beiming/sources/core/path/Cargo.toml) 与 [beiming/sources/core/path/src/unwrap_guard.rs](../../beiming/sources/core/path/src/unwrap_guard.rs)
- [tools/release/check-core-render-split.mjs](../../tools/release/check-core-render-split.mjs) 与 [tools/pre-push-check.mjs](../../tools/pre-push-check.mjs)
- [docs/DECISIONS.md#D14](../DECISIONS.md#D14) 与 [docs/DECISIONS.md#D21](../DECISIONS.md#D21)

## 已知的缺口

- 依据 `tools/compliance/lib/patterns.mjs`，MIT 目录下的 Rust 源码与 Cargo 清单默认触发 `comp.fsl-boundary`，当前 `beiming/sources/core/path/**` 靠 `tools/compliance/allowlist.json` 白名单放行，正式拆仓前需同步维护该名单。
