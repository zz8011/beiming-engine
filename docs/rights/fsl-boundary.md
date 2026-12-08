# B 路线原生运行时的源码、构建与目录边界（北冥原生 · BNE）

读者｜做 B 路线、`engine/native/`、`examples/raea/`、`packages/raea/` 的人与 agent　状态｜已由 D21 修订（2026-12-07）　依据｜[2026-12-07 · B 路线仓内原生运行时与构建锁决定](../decisions/2026-12-07-b-route-own-runtime.md)（D21，取代 D03 中 B 路线运行时不随仓库分发与不搬入源码的对应限制，并取代 D18 的 B 路线迁出条款）

**一句话**：B 路线（北冥原生 · BNE）的原生运行时源码位于仓内 `packages/raea/`（`beiming-raea`），由 `node engine/native/runtime.mjs build` 构建到仓库外缓存目录并由 `RAEA_BIN` 指向，`engine/native/runtime.lock.json` 通过 `sourceTree` git 树哈希锁定源码树与已构建二进制的一致性。

## 现行工程配置

| 项 | 值 |
|---|---|
| 运行时源码位置 | 仓内 `packages/raea/`（`beiming-raea`，不拆仓；逐路径许可标识见 [REUSE.toml](../../REUSE.toml)） |
| 构建命令 | `node engine/native/runtime.mjs build`（Cargo 编译缓存默认落 `<缓存>/beiming/raea/target`） |
| 构建产物位置 | 仓库外缓存目录 `<缓存>/beiming/raea/<sourceTree>/<平台>/`（含 `bin/beiming-raea`、`bin/libbeiming_raea_bundle.*`、`share/beiming_raea/sdk/`、`share/beiming_raea/VERSION` 与 `.beiming-runtime.json`），永不提交进 git |
| 运行时指向 | 环境变量 `RAEA_BIN` 指向上述构建目录中的可执行文件（见 [routes/b-native/README.md](../../routes/b-native/README.md)） |
| 锁文件与校验 | `engine/native/runtime.lock.json`（`schemaVersion: 2`）锁定 `packages/raea` 的 40 位 `sourceTree` git 树哈希与 `version`（`0.1.0-checkout`）；预检发现源码树变动或二进制哈希不匹配时退出码 3 拒绝执行 |
| TSX SDK 导入名 | `beiming-raea`（及 `beiming-raea/*`），取代旧包名 `raea` |
| 兼容保留名 | `RAEA_BIN`、`examples/raea/`、`docs/raea/` 保留原名不变 |
| 历史记录说明 | `docs/raea/` 中的早期源码对照提交 `fb3f70844e03cc40185e3a06c394060d26c5cd38` 与旧外部发行版 `v0.1.4` 仅作历史研究与基线对比归档，不再用于现行构建与出片 |

## 目录边界与对外命名（D04、D10、D21）

- **源码边界**：B 路线原生运行时的 Rust 与 WESL 源码仅放在 `packages/raea/`；`engine/native/`、`routes/b-native/` 与 `examples/raea/` 仅保存编排、TSX 组件库、准备脚本与资产桥代码，不混入 `.rs` / `.wesl` / `.wgsl` 文件。
- **构建产物边界**：编译后的可执行文件（`beiming-raea` / `beiming-raea.exe`）、动态库（`libbeiming_raea_bundle.*`）、`target/` 编译缓存以及 `share/beiming_raea/sdk/` 下的 `node_modules` 一律放在仓库外缓存目录，绝不提交进 git，也不在仓内 `packages/raea/` 执行 `bun install`。
- **对外命名**：路线对外品牌名固定为 **北冥原生 · BNE**（Beiming Native Edition），产品名不带 RTX；`packages/raea/`、`examples/raea/`、`docs/raea/` 与 `RAEA_BIN` 为内部兼容路径与环境变量名，不作为对外产品或路线名。

## agent 规则

1. 构建或更新 B 路线运行时统一使用 `node engine/native/runtime.mjs build`（修改 `packages/raea/` 后同步加 `--update-lock` 更新 `engine/native/runtime.lock.json`），将 `RAEA_BIN` 指向仓外缓存中的可执行文件。
2. 不得将构建出的可执行文件、动态库、`target/` 或 `node_modules` 提交进 git，不得在仓内 `packages/raea/` 就地安装 SDK 依赖。
3. `engine/native/`、`routes/b-native/`、`examples/raea/` 保持纯 TS / JS / Python 封装与作品代码，不放 `.rs` / `.wesl` / `.wgsl` 文件；TSX 作品与组件统一 `import … from 'beiming-raea'`。
4. 对外命名遵守 D04，统一使用「北冥原生 · BNE」；B 路线外置实验工具 `rt`（`BNE_RT_BIN`）与 `cond`（`BNE_COND_BIN`）仍为未随仓库分发的外部程序，分别遵守 [rt-boundary.md](rt-boundary.md) 与 [cond-cli-boundary.md](cond-cli-boundary.md)。
5. B 路线作品必须在 git 工作树中运行（`git archive` 导出目录会在预检阶段退出码 3 拒绝）。

## 机器检查

- `node tools/compliance/scan.mjs --only fsl-boundary`（及 `repo-check` 的 `comp.fsl-boundary`）：放行已登记的仓内 Rust 源码目录（`packages/forma/`、`packages/raea/`、`beiming/sources/core/path/`），在仓库其余 MIT 目录继续拦截未登记的 `.rs` / `.wesl` / `Cargo.toml` 与外部许可文本误入。
- `node tools/repo-check.mjs --only route-b`：校验 `route-b.no-runtime-distribution`（禁止编译产物入库与 `engine/native` / `routes/b-native` / `examples/raea` 出现 `.rs` / `.wesl` / `.wgsl`）、`route-b.runtime-lock`（校验 `engine/native/runtime.lock.json` 的 `sourceTree` 与当前 `packages/raea` 一致）与 `route-b.manual-boundary`。
