# Rust core-render 独立拆分仓边界

`beiming/sources/core/path/` 是北冥渲染管线中可独立拆出为 Rust crate `beiming-core-render` 的核心路径计算模块，以下简称 **core-render**。

## 边界目标

- 默认构建产物为**纯数据/计算库**，可被任何宿主（Node.js、CLI、测试、外部原生运行时）无脚本引擎依赖地引入。
- 可开启 feature 注入可选能力（如脚本运行时、OIDN），但默认 feature 必须为空。
- 拆仓后作为独立 git 仓库或 workspace member 发布时，不依赖仓库外部相对路径，也不依赖 `rquickjs`、`base64`、`web-time` 等生产级 crate。

## 发布契约

1. **Cargo.toml 契约**
   - `[features] default = []` 必须显式声明且为空。
   - `script-runtime` feature 按需启用 `rquickjs`、`base64`。
   - 生产依赖禁止直接、非可选地引入 `rquickjs`、`base64`、`web-time`。
   - 禁止 `../..` 等仓外相对 path 依赖与绝对 path 依赖。

2. **源码契约**
   - `src/**/*.rs` 中禁止出现非测试代码的 `.unwrap()`。
   - 测试代码（`#[cfg(test)]` / `#[test]` 作用域内）允许 `.unwrap()`。
   - 门禁脚本 `tools/release/check-core-render-split.mjs` 逐字符扫描 Rust 源码，使用大括号深度栈精确判定作用域，过滤注释、字符串、字符字面量与 raw string 假阳性。

3. **集成契约**
   - B 路线原生运行时通过 `routes/b-native/plugin-shell.mjs` 以进程隔离方式调用 core-render，plugin-shell 不静态导入 `core/kernel/` 任何模块，仅履行 `validateRenderBackend` 契约。
   - core-render 的拆仓门禁在 CI 发布前通过 `npm run check:pre-push` 自动运行。
