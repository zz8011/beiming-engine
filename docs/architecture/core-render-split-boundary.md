# Rust core-render 独立拆分仓边界

`beiming/sources/core/path/` 是北冥渲染管线中可独立拆出为 Rust crate `beiming-core-path`（`Cargo.toml` 的 `[package].name`，编出的程序名为 `core-render`）的核心路径计算模块，以下简称 **core-render**。

## 边界目标

- 默认构建产物为**纯数据/计算库**，可被任何宿主（Node.js、CLI、测试、外部原生运行时）无脚本引擎依赖地引入。
- 可开启 feature 注入可选能力（如脚本运行时、OIDN），但默认 feature 必须为空。
- 拆仓后作为独立 git 仓库或 workspace member 发布时，不依赖仓库外部相对路径，也不依赖 `rquickjs`、`base64`、`web-time` 等生产级 crate。

## 发布契约

1. **Cargo.toml 契约**
   - 门禁用零依赖的严格 TOML 解析器整份解析（多行数组、内联表、四种字符串、行尾注释、带引号的表头与键都按规范处理）；语法错误、重复键、重复表一律判失败。
   - `[features] default = []` 必须显式声明且为空数组；`default = ["oidn"]`、经别名间接启用（`default = ["full"]`、`full = ["script-runtime"]`）等任何非空默认特性都拒绝。
   - `script-runtime` feature 按需启用 `rquickjs`、`base64`。
   - 生产依赖（`[dependencies]`、`[dependencies.<名>]`、`[build-dependencies]`、`[target.<条件>.dependencies]` 与 `[target.<条件>.build-dependencies]`，条件可为带引号的 `cfg(...)` 或裸目标三元组）禁止直接、非可选地引入 `rquickjs`、`base64`、`web-time`，按 `package = "..."` 重命名的依赖按真实包名判定；`[dev-dependencies]` 不算生产依赖。
   - 全部依赖表（含 dev 依赖）以及 `[patch.*]`、`[replace]` 的 `path` 禁止 POSIX 绝对路径、Windows 盘符路径（`C:\...` / `C:/...`）、UNC 路径（`\\server\share`）、主目录路径与任何含 `..` 的父目录逃逸。

2. **源码契约**
   - `src/**/*.rs` 中禁止出现非测试代码的 unwrap 调用：方法调用 `.unwrap(`（点、名字、括号之间可有空白与换行）以及 `Option::` / `Result::` 的 UFCS 调用都算，`unwrap_or` 之类不算。
   - 测试代码（`#[cfg(test)]` / `#[test]` 标注的条目、`#![cfg(test)]` 所在作用域）允许 unwrap；标注在结构体字段、`match` 分支或 `use` 上时，到该条目的 `,` / `;` 为止，不把后续生产代码吞成测试区。
   - 门禁脚本 `tools/release/check-core-render-split.mjs` 的词法规则对齐 `src/unwrap_guard.rs`：先把注释（含嵌套块注释）、字符串、raw string（含内部双引号）、字符字面量（含 `'\''`、`'\\'`）抹成空格，再用大括号深度栈判定作用域；生命周期（`<'a, 'b>`、`&'static`）与循环标签（`'outer:`）不当成字符字面量。
   - 缺 `Cargo.toml` 或 `src/` 时返回结构化 `{ ok: false, errors }`，不抛异常。

3. **集成契约**
   - B 路线原生运行时通过 `routes/b-native/plugin-shell.mjs` 以进程隔离方式调用 core-render，plugin-shell 不静态导入 `core/kernel/` 任何模块，外形履行 `validateRenderBackend` 契约，并与 `core/jobs/local-executor.mjs` 的调用方式一致：`open(shotPlan, signal)` → `session.renderFrame(frame, { aov })` → `session.close()`。
   - 插件进程协议 `beiming.native-plugin/1`：`<binaryPath> [...args] --render-frame -`，请求 JSON 走 stdin，帧包 JSON 走 stdout；默认最小环境变量 `{}`；stdout、stderr 排干（`close`）后才解析；取消、超时、会话关闭与输出超限时整棵子进程树 `SIGTERM` → 宽限 → `SIGKILL` 回收。

## 门禁接线

- 本地：`npm run check:core-render-split`（等价 `node tools/release/check-core-render-split.mjs --json`），退出 0 为通过，1 为契约不满足，2 为用法错误。
- 推送前：`npm run check:pre-push` 默认快档的「core-render 拆仓边界」一项以子进程运行 `tools/release/check-core-render-split.mjs --root <仓库根>`，与其他检查并行、受同一硬预算约束，未通过即整包退出 4。
