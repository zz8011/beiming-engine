# 给 agent 的控制面

> 读者：维护者与 agent｜状态：源码分析｜依据：2026-12-14 源码核对

## 分开了什么

把 agent 经 MCP 操作北冥引擎的统一接口（8 个工具：`capabilities`、`index`、`compile`、`probe`、`run`、`inspect`、`diff`、`job`）与底层渲染运行时、人类付费审批和旧 HTTP 服务分开。agent 只能通过 stdio 调用这 8 个工具，请求转发到本机回环常驻进程；付费审批与事件流留在 HTTP-Only 端点，不对 agent 开放。

## 谁可以引用谁

从命令到实现单向向下，禁止跨过 `beiming/api/render-cli.mjs` 直接运行无渲染运行时的 `node core/api/cli.mjs mcp connect`（入口会直接拒绝）：

1. `tools/cli.mjs`：接住 `beiming mcp connect`（及同源 `beiming capabilities`），保留 `BEIMING_CWD` 并拉起 `beiming/api/render-cli.mjs`。
2. `beiming/api/render-cli.mjs`：解析数据目录（`--data-dir` > `BEIMING_HOME` > `~/.beiming`），经 `beiming/api/render-runtime.mjs` 装载内置后端（`beiming-webgpu`）与已登记插件、组装 `probeRenderer` 与 `runHandler`（仅放行 `render`），再转给 `core/api/cli.mjs`。
3. `core/api/cli.mjs` -> `core/api/mcp-connect.mjs`：在数据目录下持 `daemon.lock` 文件锁启停或复用唯一本机回环常驻进程（`127.0.0.1` 随机端口），以 `0o700` 目录、`0o600` 的 `token` 与 `daemon.json` 存凭据与引用计数（拒绝符号链接）；所有会话断开且计数归零时退出常驻进程。
4. `core/api/mcp.mjs` -> `core/api/server.mjs`：`mcp.mjs` 仅暴露 `core/api/contract.mjs` 定义的 8 个工具（`tools/list` 恒为 8 动词），注入 `x-beiming-actor: agent` 转发至 `server.mjs`；同一 stdio 会话另按名分派本地离线原语 `docs` / `spec` / `edits` / `fold_copies` / `preview`（`core/api/mcp-offline/hub.mjs`，不经常驻进程、不进 `tools/list`，`edits` / `preview` 沙箱根为连接进程的使用者目录）；4 个 HTTP-Only 端点（`GET /v1/films/:id/events`、`POST /v1/films/:id/approvals/:aid` 仅限人类、`GET /v1/films/:id/artifacts/:name`、`GET /workbench/*`）与 7 个审批动词名不对 agent 开放，32 条退役旧路由按表拒绝。数据目录持久化 `token`、`daemon.lock`、`daemon.json`、`plugins.json`、`films/<id>/`（含 `film.json`、`events.ndjson`、`approvals/spend-*.json`、`artifacts/<jobId>/`）与 `jobs/<jobId>.json`。

**今天接通与未接通（以 `core/api/server.mjs`、`core/api/mcp.mjs`、`beiming/api/render-runtime.mjs` 为准）**：

- **已接通**：`capabilities`（`router` / `full`）；`index`（`search` / `get` / `router`）；`compile`（`open` / `read` / `explain` / `dryRun`，仅接受空 `cards`）；`probe`（单帧真渲染、`beauty` + `rgba8`/`srgb`、零落盘、不升 `rev`）；`run`（仅 `action: "render"`，产出 `master.mp4` 与 `frames.json`）；`inspect`（`metrics` 基础计数、`ledger` 三项计数、`layer-a` PatchGuard）；`diff`（`commit` 五阶 PatchGuard + 不相交变基、`compare`）；`job`（`get` / `cancel`）。
- **未接通**：`run` 其余 7 个动作（`verify`、`deliver`、`review`、`delegate`、`fabricate`、`audio-resolve`、`harvest`）直接报 `ENV_BACKEND_MISSING`；`probe` 非 `beauty` 通道或非 `rgba8` 像素格式报 `CAPABILITY_UNSUPPORTED`；带非空 `shots[].cards` 的 `compile` 报 `CAPABILITY_UNSUPPORTED`；默认运行时只接通 `beiming-webgpu`，其余 6 个规范内置后端标识均报 `adapter-required`。

## 由哪个检查守着

- `agent.mcp-entries`：运行 `node tools/repo-check.mjs --only agent.mcp-entries`（`npm run check:pre-push` 包含），校验 `.mcp.json` 与插件清单只指向 `beiming mcp connect`（及 `packages/for3d` 建模 MCP），违规退出 4。
- `tools/sync-agent-versions.mjs --check`（`npm run check:pre-push` 包含）：校验 agent 插件清单版本与 `package.json` 一致。
- `beiming/kernel/guard.mjs` 与 `core/api` 单测（`node --test "core/api/*.test.mjs"`）：守住 `core/api` 不反引 `beiming/`，以及 8 动词契约、人类审批门禁、退役路由拒绝和单实例常驻行为。

## 改之前先看

- [tools/cli.mjs](../../tools/cli.mjs)、[beiming/api/render-cli.mjs](../../beiming/api/render-cli.mjs)、[beiming/api/render-runtime.mjs](../../beiming/api/render-runtime.mjs)
- [core/api/contract.mjs](../../core/api/contract.mjs)、[core/api/mcp-connect.mjs](../../core/api/mcp-connect.mjs)、[core/api/mcp.mjs](../../core/api/mcp.mjs)、[core/api/server.mjs](../../core/api/server.mjs)
- [beiming/api/RENDER.md](../../beiming/api/RENDER.md)（面向 agent 的工具说明与限制）

## 已知的缺口

- `inspect` 的 `kind: "query"` 与 `kind: "sheet"` 在 `core/api/server.mjs` 未接通真实空间查询和联系表，会落入默认分支只返回基础 `metrics`；`metrics` 不测响度/黑帧/静帧，`ledger` 不含耗时与 GPU 秒数。
- `job` 的长轮询参数 `wait` 与 `capabilities` 的 `probeLoopback` 已写入 `contract.mjs` 模式，但 `server.mjs` 未实现（`getJob` 立即返回）；`run` 的 `wait` 仅区分 `0`（后台返回）与非 `0`（一直等到结束），未按秒数超时返回。
