# 作品与产物

> 读者：维护者与 agent｜状态：源码分析｜依据：2026-12-14 源码核对

## 分开了什么

把制作一部片时唯一允许写入的作品目录（`films/<名字>/`）、渲染与运行生成但不入库的产物目录（`films/<名字>/out/` 与仓库根 `out/`），以及严禁改写的只读保护区隔开。源码、配置与小体积片源素材进版本控制，成片音视频、序列帧与临时产物不入库（[DECISIONS.md#D10](../DECISIONS.md#D10)）。

## 谁可以写哪里

| 区域 | 读写规则 |
|---|---|
| `films/<名字>/`（不含 `out/`，不含冻结样片源码） | 做片时唯一可写区；只提交 `film.json`、需求文件 `brief.md`、源码、文稿、小体积源素材，以及 `review/` 里的审片记录与每版终渲的摘要（`review/runs/<运行号>.json`，只有指纹与机器 QA 结论，见 [tools/film/README.md](../../tools/film/README.md) 第 6 节）；不得提交音视频、帧序列或超过 5 MiB 的文件（白名单见 `LARGE-FILES.allow`） |
| `films/<名字>/out/` 与仓库根 `out/` | 渲染、运行与 QA 产物的落盘区，可写但不得提交入库（`.gitignore` 忽略，钩子与规则拦截） |
| 只读保护区：`cases/vendor/`、`cases/source/`、`films/beiming-10s/src/`、`LICENSES/`、`THIRD-PARTY.md`、`.claude/`、`.githooks/` | 禁止改写；`.claude/hooks/lib/policy.mjs` 还把 `LICENSE`、`docs/rights/third-party-notices/`、`cases/catalog.json`、`.mcp.json` 与嵌套指令文件纳入护栏 |
| 仓库其余代码、路线、工具与文档目录 | 做片时不改写；维护引擎时按分工范围修改，暂存必须按文件名，禁止 `git add -A` / `git add .` |

## 由哪个检查守着

- **工具调用前（Claude Code）**：`.claude/settings.json`（`permissions.deny`）与 `.claude/hooks/guard.mjs`（`PreToolUse` 钩子，策略见 `.claude/hooks/lib/policy.mjs`）在写文件与跑命令前拦截对只读区的修改及危险 git 命令；可用 `node .claude/hooks/guard.mjs --explain <工具> '<JSON>'` 自检，配置本身由 `agent.guard-config`（`node tools/repo-check.mjs --only agent.guard-config`）守着。
- **提交前（所有工具与人工）**：`.githooks/pre-commit.mjs`（启用 `git config core.hooksPath .githooks`）检查暂存区是否触碰 `cases/vendor/`、`cases/source/`、`films/*/out/`、音视频、大文件（`tools/env/large-files.mjs`）、非法指令文件与合规项（`npm run comp:scan -- --staged`），并执行 `repo-check`；钩子脚本完好性由 `agent.githooks` 守着。
- **仓库与多代理检查**：`core.vendor-immutable`、`core.films-media`、`film.out-untracked`、`env.large-files`、`baseline.no-render-products`、`agent.instruction-files`（`node tools/repo-check.mjs`）；并发多代理越界修改由 `npm run check:fence`（`tools/check-fence.mjs`）守着。

## 改之前先看

- [docs/DECISIONS.md#D10](../DECISIONS.md#D10)（大文件与产物不入库）与 [docs/AGENT_REFERENCE.md](../AGENT_REFERENCE.md)（只读区与写入范围）
- [.claude/hooks/README.md](../../.claude/hooks/README.md) 与 [.claude/hooks/lib/policy.mjs](../../.claude/hooks/lib/policy.mjs)（只读）
- [.githooks/README.md](../../.githooks/README.md) 与 [.githooks/pre-commit.mjs](../../.githooks/pre-commit.mjs)（只读）
- [tools/check-fence.mjs](../../tools/check-fence.mjs)、[tools/env/spec.json](../../tools/env/spec.json)（5 MiB 上限）与 [LARGE-FILES.allow](../../LARGE-FILES.allow)

## 已知的缺口

- `.claude/hooks/lib/policy.mjs` 的 `src` 保护区仍写 `prefixes: ['src/']`，未涵盖已迁入的 `films/beiming-10s/src/`；`license` 区标题写着 `THIRD-PARTY.md`，但 `files` 列表只含 `LICENSE`，未直接拦住对 `THIRD-PARTY.md` 的编辑（两者均在只读区，需人工更新）。
- `.githooks/pre-commit.mjs` 直接拦截 `cases/vendor/`、`cases/source/` 与 `films/*/out/`，但不直接阻断对 `films/beiming-10s/src/`、`LICENSES/`、`THIRD-PARTY.md`、`.claude/`、`.githooks/` 的改动（仅部分由 `agent.*` 与 `comp.license-file` 间接校验）。
- 非 Claude Code 客户端不触发 `.claude/hooks/guard.mjs`，依赖本地 `core.hooksPath .githooks`、推送前检查与 CI 兜底。
- 只读区内的 `.claude/hooks/README.md`、`.claude/skills/beiming-film/SKILL.md` 与 `THIRD-PARTY.md` 仍保留历史链接或退役命令写法，目前在 `tools/repo-check/core/waivers.json` 中靠限期豁免通过。
