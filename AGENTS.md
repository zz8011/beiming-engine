# 北冥仓库：给 agent 的入口

> 本文件只保留高频硬红线与目录地图。低频长说明见 [docs/AGENT_REFERENCE.md](docs/AGENT_REFERENCE.md)；重构规范见 [docs/specs/2026-12-06-core-refactor-spec.md](docs/specs/2026-12-06-core-refactor-spec.md)。

## 指令优先级

冲突时从上往下取：**用户当前明确要求** > **根目录 AGENTS.md** > **所选路线手册** `routes/<a|b|c|d>/README.md` > **其他文档** 与仓库 skill。全局 skill/插件优先级低于本仓库路线与 skill。

## 目录地图（exp/arch-refactor）

```
core/foundation/   # 0 依赖：fs、log、config、proc、sqlite
core/kernel/       # 纯函数：schema、film-ir、time、rng、spi
core/backends/     # webgpu / blender / page / pathtrace
core/comp/         # LUT、叠加、FFmpeg 流式封装
core/jobs/         # JobStore、LocalExecutor
core/api/          # SDK / CLI / MCP 同构 5 动词
packages/audio/    # 音频管线
beiming/           # 旧入口薄 re-export，只改兼容适配器
films/<名字>/      # 作品目录（唯一可写产物区）
```

## 高频硬红线

- **只读禁区**：`cases/vendor/`、`cases/source/`、`films/beiming-10s/src/`、`LICENSES/`、`THIRD-PARTY.md`、`.claude/`、`.githooks/`。
- **写入范围**：作品只写 `films/<名字>/`，产物只在 `films/<名字>/out/`、不提交。
- **FSL 边界**：`core/backends/` 中基于 RAEA 的 B 路线仅作内部制片插件，不发版、不做 SDK/服务。
- **机器约束**：`.claude/settings.json` 与 `.claude/hooks/guard.mjs` 在工具调用前拦截；`.githooks/pre-commit` 提交前兜底。照拒绝理由改做法，不绕过。
- **暂存按文件名**：不用 `git add -A` / `git add .`；推送/发布/删 Release/改写历史先问用户。
- **提交前**：`npm run comp:scan -- --staged`；凭据、本机路径、内网地址、个人邮箱不入库。

## 5 动词

同构入口：`compile`、`preview`、`render`、`inspect`、`diff`。命令用仓库 `npm run` / `node` 入口，不在归档目录跑上游脚本。

## 必过门禁

- `npm run check:pre-push`
- `node tools/repo-check.mjs`
- 被 `guard.mjs` / `pre-commit` 拒绝时按其提示修改。

## 多代理与集成负责人

单代理会话默认兼任集成负责人。用户要求多代理时按[工作分解](docs/AGENT_REFERENCE.md#5-多代理与集成负责人)拆分写入范围。开 PR 前跑 `npm run check:fence`。

## 命名

对外只用四条路线品牌名，产品名不带 RTX；上游项目名只在技术说明、署名与许可里如实写。详见[命名表](docs/AGENT_REFERENCE.md#9-命名)。

## 作品默认流程

1. 选路线：读 [routes/README.md](routes/README.md)。
2. 建作品：`npm run new -- <a|b|c|d> <名字> --title <片名>`。
3. 出片：`npm run film -- build films/<名字>`；终渲加 `--final`。
4. 验收：机器 QA 门 exit 0 才写「代理检查通过」；交付以 `npm run film -- status films/<名字>` 显示 `accepted` 为准。
