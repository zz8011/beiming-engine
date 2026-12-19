# 接上建模包的 MCP

建模包 beiming-for3D 已随 `beiming-engine-server` 主包内置（纯 WASM，只要 Node 18 以上，不用编译）。它的 MCP 是 stdio JSON-RPC，入口命令 `beiming for3d mcp`，服务名 `beiming-for3d`，提供四个工具：`eval`、`inspect`、`tx`、`export`。

改使用者的工具配置前先把下面要执行的命令或要合并的内容给他看，他同意再做。

## 一键登记（推荐）

先不带 `--yes` 看将要执行的命令或写入内容，确认后再加 `--yes`：

```sh
beiming mcp setup <claude|codex|cursor|gemini>
beiming mcp setup <claude|codex|cursor|gemini> --yes
```

这会一次登记两条连接：`beiming`（做片 8 工具，`beiming mcp connect`）和 `beiming-for3d`（建模 4 工具，`beiming for3d mcp`）。

## 手动单独登记建模入口

| 工具 | 登记 |
|---|---|
| Claude Code | `claude mcp add --scope user beiming-for3d -- beiming for3d mcp` |
| Codex | `codex mcp add beiming-for3d -- beiming for3d mcp` |
| Gemini 命令行 | `gemini mcp add --scope user beiming-for3d beiming for3d mcp` |
| Cursor | 合并进项目的 `.cursor/mcp.json`（见下） |

```json
{ "mcpServers": { "beiming-for3d": { "command": "beiming", "args": ["for3d", "mcp"] } } }
```

## 验证接上了

不碰工具配置，直接在命令行问它一次：

```sh
printf '%s\n%s\n' '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}' '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}' \
  | beiming for3d mcp
```

第二行返回里要有 `eval`、`inspect`、`tx`、`export` 四个工具。工具配置改完后要重开那个 agent 工具才认得新连接。

## 四个工具的参数

| 工具 | 参数 | 说明 |
|---|---|---|
| `eval` | `{ code, strict? }` | `strict` 默认真：出错或不水密整段回滚。标量变量跨调用保留（随 `tx` 回滚）；`_` 开头的网格变量只在本段有效 |
| `inspect` | `{ topic? }` | 不带 `topic` 返回场景状态、体检和标签；带 `topic` 返回那个方向的语法说明 |
| `tx` | `{ action, tag? }` | `checkpoint` / `rollback` / `undo` / `reset`，`tag` 默认 `default` |
| `export` | `{ path, part?, scene?, size? }` | 按扩展名导出；`.png` 的 `size` 默认 512；`scene: true` 导出或渲染全部命名零件 |

不用 MCP 时也可以直接走命令行：`beiming for3d spec` 打印语法说明，`beiming for3d eval --strict --scene --out 模型.glb --render 预览.png < 脚本.for3d` 一次建模、导出、出预览。
