# 2026-12-07 · B 路线仓内原生运行时与构建锁决定

读者｜维护者与全部 agent　状态｜生效（2026-12-07）　依据｜负责人 2026-12-07 正式决策；取代[2026-12-03 · 架构主干、路线边界与工程治理决定](2026-12-03-architecture-and-boundaries.md)（D18）中 B 路线迁出为独立外部插件壳的条款，并取代[2026-11-10 · 工业级交付基线决策](2026-11-10-industrial-baseline.md)（D03）中关于 B 路线运行时不随仓库分发与源码隔离的对应限制

本页记录正式生效的架构与工程决定 **D21**，明确 B 路线（北冥原生 · BNE）继续保留在本仓库内、不再拆分迁出，并由外部发行包下载切换为基于仓内 `packages/raea/`（`beiming-raea`）源码构建与源码树哈希锁校验。与既有文档存在口径冲突时以本页为准；[2026-11-10 · 工业级交付基线决策](2026-11-10-industrial-baseline.md) 与 [2026-12-03 · 架构主干、路线边界与工程治理决定](2026-12-03-architecture-and-boundaries.md) 的历史表格原行保留，并在各自补充约定中互链本页。D18 中关于离屏宿主（Node + Dawn / WebGPU）定位与由主仓库全权维护的条款保持不变。

| 编号 | 事项 | 决定 | 来源 |
|---|---|---|---|
| D21 | B 路线仓内归属、仓内原生运行时源码构建与源码树哈希锁（取代 D18 的 B 路线迁出条款与 D03 对应限制） | **B 路线（北冥原生 · BNE）**继续保留在本仓库内，不再迁出为独立外部插件壳，也不拆分为独立源码仓库（取代 D18 中 B 路线仓库归属调整条款；D18 的离屏宿主独立维护条款保持不变）。B 路线原生运行时源码位于仓内 `packages/raea/`（`beiming-raea`），取代此前通过外部发行包下载取得运行时的做法（取代 D03 中 B 路线运行时不随仓库分发、不搬入源码的对应限制）。构建产物经 `node engine/native/runtime.mjs build` 输出到仓库外缓存目录并由 `RAEA_BIN` 指向，永不提交进 git；`engine/native/runtime.lock.json` 锁定 `packages/raea` 的 git 树哈希（`sourceTree`），预检与出片前核对构建产物与当前提交的源码树一致，不匹配一律退出码 3 拒绝执行。 | 用户决定（2026-12-07） |

## 1. 仓库归属与取代范围（D21）

1. **B 路线保留在主仓内**：本决定正式取代 D18（[2026-12-03 架构与边界决定书](2026-12-03-architecture-and-boundaries.md)）中「B 路线仓库归属调整为后续迁出的独立外部插件壳、不再作为主干内建长期主线」的条款。B 路线（`routes/b-native/`、`engine/native/`、`engine/render/native.mjs`、`examples/raea/` 与 `packages/raea/`）继续留在主仓内维护；B 路线现行操作手册为 [routes/b-native/README.md](../../routes/b-native/README.md)。
2. **D18 其余条款不变**：D18 中关于 Node + Dawn / WebGPU 离屏宿主明确定位为核心光栅路线与页面作品通用离屏宿主、由主仓库全权维护的条款继续生效，不受本决定影响。
3. **取代 D03 对应限制**：本决定取代 D03（[2026-11-10 工业级交付基线决策](2026-11-10-industrial-baseline.md)）中 B 路线运行时不随仓库分发、不复制源码及依赖外部发行包下载的对应限制。B 路线不再从外部发行地址下载运行时，移除 `runtime.mjs fetch --accept-license` 流程以及 B 路线原生运行时的 `BNE_ALLOW_VERSION` 放行开关（`BNE_ALLOW_VERSION` 仅继续供实验性外置工具 `rt` 与 `cond` 使用）。

## 2. 仓内源码、仓外构建与产物边界

1. **源码位置**：B 路线原生运行时源码完整置于 `packages/raea/`（`beiming-raea`），不单独拆仓。Rust 与 WESL 源码仅允许放在该目录与已登记的仓内源码边界内；`engine/native/`、`routes/b-native/`、`examples/raea/` 等目录仍保持自有编排、组件库与资产桥代码，不混入 `.rs` / `.wesl` / `.wgsl` 文件。
2. **构建命令与仓外落盘**：统一通过 `node engine/native/runtime.mjs build` 从 `packages/raea/` 构建原生运行时。Cargo 编译缓存（默认 `<缓存>/beiming/raea/target`，可通过 `--target-dir` 或 `CARGO_TARGET_DIR` 覆盖）与安装产物均落到仓库外缓存目录（默认 `<缓存>/beiming/raea/<sourceTree>/<平台>/`），包括：
   - 可执行文件 `bin/beiming-raea`（Windows 为 `bin/beiming-raea.exe`）；
   - 配套动态库 `bin/libbeiming_raea_bundle.*`（按平台为 `.dylib` / `.so` / `.dll`）；
   - 复制并安装依赖后的运行时 SDK 目录 `share/beiming_raea/sdk/`（依赖安装只在仓外暂存副本中执行，不在仓内 `packages/raea/` 生成 `node_modules` 或改写锁文件）；
   - 版本标记 `share/beiming_raea/VERSION` 与构建清单 `.beiming-runtime.json`。
3. **产物永不入库**：编译出的可执行文件、动态库、`target/` 缓存与安装目录永不提交进 git（遵守 D10）。运行 B 路线命令前，将环境变量 `RAEA_BIN` 指向 `build` 打印的可执行文件完整路径。

## 3. 源码树哈希锁与预检拒放规则

1. **锁文件结构**：`engine/native/runtime.lock.json`（`schemaVersion: 2`）不再记录外部下载地址或平台归档哈希，改为记录 `sourceDir`（`packages/raea`）、`binaryName`（`beiming-raea`）、`version`（`0.1.0-checkout`）与 40 位十六进制 `sourceTree`（`packages/raea` 目录的 git 树哈希，与提交后的 `git rev-parse HEAD:packages/raea` 一致，同时能识别未提交改动）。
2. **出片前与体检核对**：`engine/native/runtime.mjs` 的 `resolveRuntime`、`engine/render/native.mjs --check-only` 与 `npm run env:doctor -- --route b` 按以下顺序核对：
   - `RAEA_BIN` 存在且可执行；
   - 当前工作树 `packages/raea` 的实时 `sourceTree` 与 `engine/native/runtime.lock.json` 中的 `sourceTree` 一致；
   - 运行时安装根目录的 `.beiming-runtime.json` 完整且其 `sourceTree` 与当前源码树一致；
   - `share/beiming_raea/VERSION` 与锁文件 `version` 一致；
   - 可执行文件（及清单登记的 `libbeiming_raea_bundle.*`）实测 `sha256` 与 `.beiming-runtime.json` 记录一致。
3. **不匹配一律拒绝**：上述任一项缺失或不匹配时，预检与渲染入口以退出码 `3` 拒绝执行，并提示运行 `node engine/native/runtime.mjs build`（源码已更新时附 `--update-lock`）重新构建。
4. **git 工作树约束沿用**：B 路线作品仍须位于 git 工作树内，`git archive` 导出目录或仓库外目录在预检阶段即以退出码 `3` 拒绝。

## 4. 命名、目录兼容性与 SDK 引用

1. **对外路线名沿用 D04**：对外继续使用 **北冥原生 · BNE**（Beiming Native Edition），产品名不带 RTX，不用 `RAEA` 作为我方产品名或路线名。
2. **兼容性路径与变量保留**：已有环境变量 `RAEA_BIN`、例片目录 `examples/raea/` 与资料目录 `docs/raea/` 保持原名不变，避免破坏既有脚本与索引链接。
3. **TSX SDK 引用**：B 路线组件库（`engine/native/*.tsx`）、路线模版（`routes/b-native/template/film.tsx`）、画面配方（`routes/b-native/recipes/film.tsx`）与例片（`examples/raea/film.tsx`）统一从 `beiming-raea`（及 `beiming-raea/*`）导入，不再使用旧包名 `raea`。

## 5. 与既有决定书的对应与取代关系

| 既有条目 | 原决定书 | 与本页关系 | 现行生效口径 |
|---|---|---|---|
| D03 | [2026-11-10 · 工业级交付基线决策](2026-11-10-industrial-baseline.md) | 本页取代其 B 路线运行时不随仓库分发与源码隔离的对应限制 | B 路线运行时源码在仓内 `packages/raea/`，经 `node engine/native/runtime.mjs build` 构建到仓外缓存并由 `RAEA_BIN` 指向 |
| D04 | [2026-11-10 · 工业级交付基线决策](2026-11-10-industrial-baseline.md) | 命名规则继续沿用 | 对外路线名仍为「北冥原生 · BNE」；`packages/raea/`、`examples/raea/`、`docs/raea/` 与 `RAEA_BIN` 作为内部兼容路径与变量保留 |
| D10 | [2026-11-10 · 工业级交付基线决策](2026-11-10-industrial-baseline.md) | 产物存储分层继续沿用 | 编译产物与构建缓存落仓外目录，永不进 git；仓内单文件继续遵守 5 MiB 闸门 |
| D13 | [2026-11-10 · 工业级交付基线决策](2026-11-10-industrial-baseline.md) | D 路线条款不变；B 路线归属按本页执行 | D 路线与 D14 边界不变；B 路线保留在仓内并改用仓内源码构建 |
| D18 | [2026-12-03 · 架构主干、路线边界与工程治理决定](2026-12-03-architecture-and-boundaries.md) | 本页取代其 B 路线迁出为独立外部插件壳条款；离屏宿主条款不变 | B 路线留在主仓内不迁出；离屏宿主继续由主仓库全权维护 |
