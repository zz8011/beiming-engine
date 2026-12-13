# 接上建模包的 MCP

建模包的 MCP 是 stdio JSON-RPC，四个工具：`eval`、`inspect`、`tx`、`export`。入口在北冥仓库里：`packages/forma/bin/beiming-forma-mcp.mjs`（WASM 版，只要 Node 18 以上，不用编译）。建模包的 npm 包还没发布，所以现在用仓库里的这个文件，路径写**绝对路径**。

改使用者的工具配置前先把下面要执行的命令或要合并的内容给他看，他同意再做。

| 工具 | 登记 |
|---|---|
| Claude Code | `claude mcp add --scope user forma -- node /绝对路径/北冥仓库/packages/forma/bin/beiming-forma-mcp.mjs` |
| Codex | `codex mcp add forma -- node /绝对路径/北冥仓库/packages/forma/bin/beiming-forma-mcp.mjs` |
| Gemini 命令行 | `gemini mcp add --scope user forma node /绝对路径/北冥仓库/packages/forma/bin/beiming-forma-mcp.mjs` |
| Cursor | 合并进项目的 `.cursor/mcp.json`（见下） |

```json
{ "mcpServers": { "forma": { "command": "node", "args": ["/绝对路径/北冥仓库/packages/forma/bin/beiming-forma-mcp.mjs"] } } }
```

编译过原生版的（建模包目录里 `cargo build --release`），把命令换成 `target/release/beiming-forma-mcp` 的绝对路径，启动更快、能读本地文件。

## 验证接上了

不碰工具配置，直接在命令行问它一次：

```sh
printf '%s\n%s\n' '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}' '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}' \
  | node /绝对路径/北冥仓库/packages/forma/bin/beiming-forma-mcp.mjs
```

第二行返回里要有 `eval`、`inspect`、`tx`、`export` 四个工具。工具配置改完后要重开那个 agent 工具才认得新连接。

## 四个工具的参数

| 工具 | 参数 | 说明 |
|---|---|---|
| `eval` | `{ code, strict? }` | `strict` 默认真：出错或不水密整段回滚。标量变量跨调用保留（随 `tx` 回滚）；`_` 开头的网格变量只在本段有效 |
| `inspect` | `{ topic? }` | 不带 `topic` 返回场景状态、体检和标签；带 `topic` 返回那个方向的语法说明 |
| `tx` | `{ action, tag? }` | `checkpoint` / `rollback` / `undo` / `reset`，`tag` 默认 `default` |
| `export` | `{ path, part?, scene?, size? }` | 按扩展名导出；`.png` 的 `size` 默认 512；`scene: true` 导出或渲染全部命名零件 |

不用 MCP 时也可以走命令行：`node /绝对路径/北冥仓库/packages/forma/bin/beiming-forma.mjs spec` 打印语法说明，`… eval --strict --scene --out 模型.glb --render 预览.png < 脚本.forma` 一次建模、导出、出预览。
