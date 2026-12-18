---
name: beiming-model
description: 用北冥引擎的建模包 beiming-for3D 做三维模型时用它：水密的道具、机械零件、齿轮、外壳、支架、管路、布尔切削，导出 .glb / .step / .3mf / .stl / .obj，出四视角预览图或带尺寸的线稿，再把模型放进北冥短片里贴图、出片。讲清建模包自己的 MCP 入口怎么接、eval / inspect / tx / export 四个工具各做什么、怎么和做片流程衔接。做整部片走 beiming-film；改 TSL 着色走 beiming-tsl；人物雕刻、写实扫描、Blender 手工建模、二维插画不触发。
metadata:
  internal: false
  packageVersion: "2.0.1"
  contractVersion: "contract/4.0"
  capabilitiesFormat: "capabilities/1.0"
---

# 用北冥建三维模型

建模包 beiming-for3D 是纯 Rust / WASM 的无头多面体建模内核：写一段声明式的管线代码（for3D-Pipe），几毫秒算出**严格水密**的实体（不水密就自动回滚），不需要显卡。适合硬表面道具和机械件；不适合人物、有机雕刻、写实扫描。

细节按需读：

- 接上建模包的 MCP、四个工具的参数 → [references/connect.md](references/connect.md)
- 建模写法、常用图元和操作、怎么验 → [references/modeling.md](references/modeling.md)
- 模型怎么进短片（贴图、出片、DCC） → [references/to-film.md](references/to-film.md)

## 两个 MCP，各管各的

- **建模**：`beiming for3d mcp`（服务名 `beiming-for3d`），四个工具 `eval`、`inspect`、`tx`、`export`。已随主包内置，跑一次 `beiming mcp setup <工具> --yes` 会与 `beiming` 一并登记（[connect.md](references/connect.md)）。
- **做片与找风格/卡**：`beiming mcp connect`，八个工具；需要给模型配短片风格、工艺卡或手册时，先用 `index` 工具搜 `content` 命名空间（`namespaces: ["content"]`），取到本地用 `beiming content get <编号> --to <空目录>`；做片流程见 beiming-film 技能。

## 四个工具

| 工具 | 做什么 |
|---|---|
| `eval` | 执行一段 for3D-Pipe（默认 `strict: true`：出错或不水密自动回滚），返回每个零件的体检：`WT=ok`（水密）、`NM=0`（无非流形边）、包围盒、体积、亏格 |
| `inspect` | 不改场景，读当前状态；`topic` 取 `deform`、`curves`、`uv`、`remesh`、`scene` 的进阶语法说明；`part` 看单个零件 |
| `tx` | 场景快照：`checkpoint`、`rollback`、`undo`、`reset` |
| `export` | 导出 `.glb`、`.step`、`.3mf`、`.stl`、`.obj`、`.svg`、`.png`（四视角预览）；`scene: true` 导出全部命名零件 |

## 一步上手

1. 先 `inspect` 不带参数看场景，再用一两次 `eval` 把整个零件写完：参数写成标量、重复件用 `def` 宏和列表推导，临时切削体用 `_` 开头的名字（不进导出）。
2. 一开始就定单位：3D 打印、机械件写 `units("mm")`；网页、游戏、短片用默认的米。坐标 Z 朝上。
3. 看 `eval` 返回里每个零件 `WT=ok NM=0`，尺寸和你要的一致，再 `export({ path: "preview.png", scene: true })` 看一眼。
4. 多零件装配不要为了预览把零件合并（`add`）；导出时用 `scene: true`。
5. 导出 `.glb` 给短片用（单位换算成米），`.step` / `.3mf` 给工程或打印用。

## 红线

- 不传 `strict: false`、不绕过水密检查去凑结果；`eval` 报错就停下，把原始输出给用户看。
- 改用户的 MCP 配置前先给用户看要改的内容，等他同意。
- 模型进短片后的贴图绘制可能花钱：只出计划给用户看，批准必须是用户原话，绝不自批。
