# 北冥仓库：给 agent 的入口

> 这里只有红线、目录表和去哪看；细节在 [docs/AGENT_REFERENCE.md](docs/AGENT_REFERENCE.md)。

## 指令优先级

冲突时从上往下取：**用户当前明确要求** > **本文件**（含[决定记录 D01–D23](docs/DECISIONS.md)）> **所选路线手册** `routes/<a-webgl|b-native|c-style|d-pathtrace>/README.md` > 其他文档与仓库 skill。全局 skill 和插件排在本仓库的路线与 skill 之后。

## 哪个目录管什么

| 目录 | 管什么 |
|---|---|
| `core/` | 新内核：`foundation` 基础工具、`kernel` 纯函数、`media` 色彩与几何、`backends` 渲染后端、`comp` 合成、`jobs` 作业、`verify` 验收、`api` 给 agent 的八个工具（各层谁能引用谁见 [docs/architecture/](docs/architecture/README.md)） |
| `engine/`、`tools/`、`routes/` | 四条路线的出片链、命令行工具、路线手册与模版 |
| `beiming/` | 旧中间层里还在用的部分（卡库、帧源、契约与守卫），只改兼容适配 |
| `packages/` | `audio` 声音、`for3d` 建模、`r3d` B 路线运行时源码 |
| `skills/` | 公开技能 |
| `films/<名字>/` | 作品，唯一可写的产物区 |

## 怎么跑

- 开工先跑 `beiming doctor`（本机缺什么）和 `beiming capabilities`（能做什么、不能做什么）。没有 `npm link` 时把 `beiming` 写成 `node tools/cli.mjs`。
- 做片：读 [routes/README.md](routes/README.md) 选路线，`beiming new <a|b|c|d> <名字> --title <片名>`，之后每一步敲什么看 `beiming film status films/<名字>`：写需求 → 样张给用户看 → 小样另找 agent 看片 → 毛病有着落 → 终渲（`beiming film build films/<名字> --final`）。没走完终渲会被拒（[规矩](docs/creative-review/README.md)）。机器 QA 门退出码 0 才写「代理检查通过」；交付以 `beiming film status films/<名字>` 显示 `accepted` 为准。
- 给 agent 的 MCP 入口只有 `beiming mcp connect`（八个工具，见 [beiming/api/RENDER.md](beiming/api/RENDER.md)）；建模的工具在 `packages/for3d/`。
- 全部命令见 [docs/CLI.md](docs/CLI.md)，写插件见 [docs/PLUGINS.md](docs/PLUGINS.md)。

## 红线

- **只读**：`cases/vendor/`、`cases/source/`、`films/beiming-10s/src/`、`LICENSES/`、`THIRD-PARTY.md`、`.claude/`、`.githooks/`。
- **只写** `films/<名字>/`；产物放 `films/<名字>/out/`，不提交。
- **B 路线（D21）**：运行时从 `packages/r3d/` 构建到仓外，编译产物不入库；`engine/native/`、`routes/b-native/`、`examples/r3d/` 不放 `.rs` / `.wesl` / `.wgsl`。
- **先问用户**：推送、发布、删 Release、改写历史。涉及花钱的 `beiming film paint-approve`，agent 不许自批。
- **暂存按文件名**，不用 `git add -A` / `git add .`。提交前跑 `npm run comp:scan -- --staged`；凭据、本机路径、内网地址、个人邮箱不入库。
- **被 `guard.mjs` 或 `pre-commit` 拒绝**：照拒绝理由改做法，不绕过。
- **必过**：`npm run check:pre-push`、`node tools/repo-check.mjs`；开 PR 前跑 `npm run check:fence`。
- **命名**：对外只用四条路线品牌名，产品名不带 RTX，见[命名表](docs/GLOSSARY.md#命名表)。
- **更新日志**：改动运行时/代码须新增 `changelog.d/<名字>.<分类>.md`；发版 `CHANGELOG.md` 段落须覆盖上一标签以来每个 squash 提交标题的 `(#NNN)`。
