# 北冥仓库：给 agent 的入口

> 本文件只保留高频硬红线与目录地图。低频长说明见 [docs/AGENT_REFERENCE.md](docs/AGENT_REFERENCE.md)；重构规范见 [docs/specs/2026-12-06-core-refactor-spec.md](docs/specs/2026-12-06-core-refactor-spec.md)。

## 指令优先级

冲突时从上往下取：**用户当前明确要求** > **根目录 AGENTS.md**（含 [D01–D13](docs/decisions/2026-11-10-industrial-baseline.md)、[D14](docs/decisions/2026-11-23-core-source-boundary.md)、[D15](docs/decisions/2026-11-30-blender-version-lock.md)、[D16–D20](docs/decisions/2026-12-03-architecture-and-boundaries.md)、[D21](docs/decisions/2026-12-07-b-route-own-runtime.md)）> **所选路线手册** `routes/<a-webgl|b-native|c-style|d-pathtrace>/README.md` > **其他文档**与仓库 skill。全局 skill/插件优先级低于本仓库路线与 skill；根目录 `CLAUDE.md` 只是一行 `@AGENTS.md`。

## 目录地图（exp/arch-refactor）

```
core/foundation/   # 0 依赖：fs、log、config、proc、sqlite
core/kernel/       # 纯函数：schema、film-ir、time、rng、spi
core/backends/     # webgpu / blender / page / pathtrace
core/comp/         # LUT、叠加、FFmpeg 流式封装
core/jobs/         # JobStore、LocalExecutor
core/api/          # SDK / CLI / MCP 同构 5 动词
packages/audio/    # 音频管线
packages/raea/     # B 路线仓内原生运行时源码（D21，仓外构建、不入库产物）
beiming/           # 旧入口薄 re-export，只改兼容适配器
films/<名字>/      # 作品目录（唯一可写产物区）
```

## 高频硬红线

- **只读禁区**：`cases/vendor/`、`cases/source/`、`films/beiming-10s/src/`、`LICENSES/`、`THIRD-PARTY.md`（仅架构决定如 D21 同步许可署名时随决定更新）、`.claude/`、`.githooks/`。
- **写入范围**：作品只写 `films/<名字>/`，产物只在 `films/<名字>/out/`、不提交。
- **B 路线运行时与 FSL 边界（D21）**：原生运行时源码位于仓内 `packages/raea/`（`beiming-raea`），经 `node engine/native/runtime.mjs build` 构建到仓外缓存并由 `RAEA_BIN` 指向，编译产物与 `target/` 永不入库；`engine/native/runtime.lock.json` 锁定 `sourceTree` 哈希；`engine/native/`、`routes/b-native/`、`examples/raea/` 不放 `.rs` / `.wesl` / `.wgsl`；`core/backends/` 中基于 RAEA 的 B 路线仅作内部制片插件，不发版、不做 SDK/服务（见 [D21](docs/decisions/2026-12-07-b-route-own-runtime.md) 与 [docs/rights/fsl-boundary.md](docs/rights/fsl-boundary.md)）。
- **机器约束**：`.claude/settings.json` 与 `.claude/hooks/guard.mjs` 在工具调用前拦截；`.githooks/pre-commit` 提交前兜底。照拒绝理由改做法，不绕过。
- **暂存按文件名**：不用 `git add -A` / `git add .`；推送/发布/删 Release/改写历史先问用户。
- **提交前**：`npm run comp:scan -- --staged`；凭据、本机路径、内网地址、个人邮箱不入库。

## 5 动词与统一 MCP

- **核心 5 动词**：同构入口 `compile`、`preview`、`render`、`inspect`、`diff`（`node core/api/cli.mjs`）。命令用仓库 `npm run` / `node` 入口，不在归档目录跑上游脚本。
- **能力与边界自查**：开工或不确定本机可用能力边界时先跑 `npm run capabilities`（机器读加 `-- --json`，需要探测本机回环服务时才加 `-- --probe-loopback`），按真实可用状态选路与落方案。
- **统一 MCP 入口**：MCP 客户端首选统一命令中枢 `node tools/mcp/hub.mjs`（默认暴露 `10` 个工具：`beiming_capabilities`、`5` 个 `film_*` 与 `4` 个 `forma_*`，严格排除人工花钱审批 `paint-approve`；设置 `BEIMING_API_TOKEN` 或传 `--include-api` 时经子进程桥接 `23` 个 `beiming_api_*` 工具）。既有独立入口 `node core/api/cli.mjs mcp`、`node tools/mcp/server.mjs`、`node packages/forma/bin/beiming-forma-mcp.mjs` 与 `node beiming/api/cli.mjs mcp` 保持向后兼容。
- **3D 建模与多视角绘制**：水密 `.glb`/`.step` 道具用 `packages/forma/`（`npm run forma:smoke`）；贴图投射用 `npm run paint` / `npm run film -- paint-plan|paint-approve|paint-act|paint-status`（涉及花钱的 `paint-approve` 严禁 agent 自批）；DCC 同步用 `npm run dcc:sync`（[tools/dcc/README.md](tools/dcc/README.md)）。

## 必过门禁

- `npm run check:pre-push`
- `node tools/repo-check.mjs`
- 被 `guard.mjs` / `pre-commit` 拒绝时按其提示修改。

## 多代理与集成负责人

单代理会话默认兼任集成负责人。用户要求多代理时按[工作分解](docs/AGENT_REFERENCE.md#5-多代理与集成负责人)拆分写入范围。开 PR 前跑 `npm run check:fence`。

## 命名

对外只用四条路线品牌名，产品名不带 RTX；上游项目名只在技术说明、署名与许可里如实写。内部目录 `packages/raea/`、`examples/raea/`、`docs/raea/` 与环境变量 `RAEA_BIN` 为兼容保留名，不是对外名称。详见[命名表](docs/AGENT_REFERENCE.md#9-命名)与 [docs/GLOSSARY.md](docs/GLOSSARY.md#命名表)。

## 作品默认流程

1. 选路线：读 [routes/README.md](routes/README.md)。
2. 建作品：`npm run new -- <a|b|c|d> <名字> --title <片名>`。
3. 出片：`npm run film -- build films/<名字>`；终渲加 `--final`。
4. 验收：机器 QA 门 exit 0 才写「代理检查通过」；交付以 `npm run film -- status films/<名字>` 显示 `accepted` 为准。
