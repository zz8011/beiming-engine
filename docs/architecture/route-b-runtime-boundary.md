# B 路线运行时的边界

> 读者：维护者与 agent｜状态：源码分析｜依据：2026-12-14 源码核对

## 分开了什么

把 B 路线（北冥原生 · BNE）的仓内原生渲染运行时源码（`packages/raea/`，`beiming-raea`）、仓库主体 MIT 编排与场景目录，以及本地编译出的可执行文件与仓外缓存隔开。许可义务、派生说明与完整工程约定见 [docs/rights/fsl-boundary.md](../rights/fsl-boundary.md) 与 [DECISIONS.md#D21](../DECISIONS.md#D21)、[DECISIONS.md#D22](../DECISIONS.md#D22)，本页不重复展开。

## 谁可以引用谁

- **仓内运行时源码区**：仅 `packages/raea/` 存放 B 路线原生运行时源码与 Cargo 清单（许可归属见 `REUSE.toml`）；仓内 MIT 目录不得混入未经登记的 `.rs`、`.wesl`、`.wgsl` 源码或 FSL 许可标识。
- **MIT 编排与示例目录**：`engine/native/`、`routes/b-native/`、`examples/raea/` 保持纯 MIT 脚本与编排，不放 `.rs` / `.wesl` / `.wgsl`；运行时与编排层只通过仓外可执行文件路径（`RAEA_BIN` 或默认缓存目录）与子进程接口通信。
- **仓外构建产物与版本锁**：`node engine/native/runtime.mjs build`（或 `beiming b build-runtime`）把编译产物落到仓外缓存目录，不提交入库、不附带在 Release 与 npm 发行包中；`engine/native/runtime.lock.json`（`schemaVersion: 2`）用 40 位 `sourceTree` 哈希锁定 `packages/raea/` 源码树。

## 由哪个检查守着

- `route-b.no-runtime-distribution`、`route-b.runtime-lock`、`route-b.manual-boundary`：运行 `node tools/repo-check.mjs --only route-b`（`npm run check:pre-push` 包含），校验不提交编译二进制、`engine/native/` 与 `routes/b-native/` 与 `examples/raea/` 不含 `.rs`/`.wesl`/`.wgsl`、`runtime.lock.json` 与 `packages/raea/` 源码树一致、手册口径正确，违规退出 4。
- `comp.fsl-boundary`、`comp.reuse`、`core.upstream-names`：运行 `node tools/repo-check.mjs --only comp.fsl-boundary,comp.reuse,core.upstream-names`，拦截 FSL 文本或 Rust/WESL 源码误入 MIT 目录、核对 `REUSE.toml` 许可标注与对外命名规范（D04）。
- `tools/smoke-packed-packages.mjs`：校验 npm 发行包不含 `packages/raea/` 等非宽松许可路径；本机运行前校验见 `beiming b preflight` 与 `beiming doctor --route b`。

## 改之前先看

- [docs/rights/fsl-boundary.md](../rights/fsl-boundary.md)（完整边界、派生与许可说明）
- [docs/DECISIONS.md#D21](../DECISIONS.md#D21) 与 [docs/DECISIONS.md#D22](../DECISIONS.md#D22)（仓内源码构建决定与商业对外许可边界）
- [packages/raea/README.md](../../packages/raea/README.md)、[engine/native/runtime.lock.json](../../engine/native/runtime.lock.json)、[REUSE.toml](../../REUSE.toml)

## 已知的缺口

- `packages/raea/` 不在 `beiming/kernel/guard.mjs` 的 DAG 与 600 行检查范围内，也跳过 `core.links` 扫描。
- B 路线附带的两个外部实验工具（`rt` 与 `cond`）各有独立边界说明（[docs/rights/rt-boundary.md](../rights/rt-boundary.md)、[docs/rights/cond-cli-boundary.md](../rights/cond-cli-boundary.md)），其中 `cond` 的二进制与 wasm 不分发目前没有自动化检查。
- 将来若把 B 路线作为对外商业服务提供，仍须先取得上游书面许可（[DECISIONS.md#D22](../DECISIONS.md#D22)），没有机器检查，靠人工把关。
