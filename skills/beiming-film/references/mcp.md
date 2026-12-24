# 只用 MCP 出片

`beiming mcp connect` 连本机常驻进程，给八个工具。还没接上时，让用户跑一次 `beiming mcp setup <claude|codex|cursor|gemini>`（先看打印的命令，确认后加 `--yes`）。

| 工具 | 做什么 |
|---|---|
| `capabilities` | 实时能力清单（能做、不能做、拒绝的方向）、后端在线状态、硬件预算与内容包安装状态；开工先调 |
| `index` | 在卡片（`card`）、配方（`recipe`）、素材（`asset`）、能力（`capability`）、先例（`prior`）与内容包（`content`：风格、卡、手册、路线模版）里检索，或展开单条的规格、入口、文档与取用命令 |
| `compile` | 建影片工作区（`op: open` 交一份影片文档），读影片视图，或对候选改动做不落盘的干跑编译与校验 |
| `probe` | 试渲一帧或一个镜头：返回 PNG 预览（`preview.dataUrl`），`preview.flat` 为真表示整张一个颜色；不写盘、不涨版本号 |
| `run` | 调度作业：`action: render` 出片，成片地址在返回的 `result.master`；没有任何花钱或终审批准的动作 |
| `inspect` | `kind: metrics` 读影片概况和最近一次出片（帧数、逐帧哈希、成片地址、是不是当前版本）；`layer-a` 做不渲染的静态诊断；`ledger` 读试渲、提交、出片三个计数 |
| `diff` | 提交改动补丁（过校验后原子写入），或比对两次运行（`runA`、`runB`）；只给两个版本号时返回的是版本信息，没有逐帧差异 |
| `job` | 查作业状态和结果（成片地址在 `job.result.master`），或取消还在跑的作业 |

## 出一部片

1. `capabilities` 看后端与内容包状态：目前后端只有 `beiming-webgpu`；需要找风格、工艺卡、手册或路线模版时，先用 `index`（`op: "search"`、`namespaces: ["content"]`）检索，再用 `index`（`op: "get"`、`id`）看入口与说明文档，取到本地空目录用 `beiming content get <编号> --to <空目录>`。
2. `compile`（`op: open`）交影片文档建工作区；镜头的 `backend` 写 `beiming-webgpu`，`module` 写作品模块文件名。
3. 把作品模块放进数据目录 `~/.beiming/films/<片号>/`（设了 `BEIMING_HOME` 就是那个目录下的 `films/<片号>/`；不是做片目录里的 `films/`）：模块导出 `build({ THREE, renderer, width, height, fps })`，返回带 `render(f)` 的对象，`f` 是整数帧号。

   最小的作品模块（存成 `s01.mjs`，一个转动的方块；`THREE` 是 `three/webgpu`，材质用带 `Node` 的那一套，如 `MeshBasicNodeMaterial`）：

   ```js
   export async function build({ THREE, renderer, width, height }) {
     const scene = new THREE.Scene();
     scene.background = new THREE.Color(0x10233f);
     const camera = new THREE.PerspectiveCamera(40, width / height, 0.1, 50);
     camera.position.set(0, 0, 4);
     const mesh = new THREE.Mesh(new THREE.BoxGeometry(1.4, 1.4, 1.4), new THREE.MeshBasicNodeMaterial({ color: 0xff7a1a }));
     scene.add(mesh);
     return { render(f) { mesh.rotation.set(f * 0.11, f * 0.17, 0); renderer.render(scene, camera); } };
   }
   ```
4. `probe` 试渲一帧，看预览是不是你要的画面；整张一个颜色就是模块没画出东西。
5. `run`（`action: render`）出片：带 `wait: 0` 先拿到作业号，再隔几秒用 `job`（`op: get`）查一次，结果在 `job.result.master`；文件在 `~/.beiming/films/<片号>/artifacts/<作业号>/master.mp4`。不带 `wait` 时这条连接最多等 30 秒：半分钟内出得完的短片会直接返回成片（`result.master`），更长的会超时。

## 目前没接通的

`run` 除 `render` 外的动作返回 `ENV_BACKEND_MISSING`；镜头带内容的 `cards` 返回 `CAPABILITY_UNSUPPORTED`（空数组可以）；`probe` 只有 `beauty` 通道；`inspect` 的 `query`（构图查询）和 `sheet`（切点联系表）还没有内容，返回的只是影片概况；`job` 的长等待（`wait`）没接通，要等结果就自己隔一会儿再查。要闸门审阅、机器质检报告、四条路线的完整出片链，改用命令行 `beiming film …`（见 [workflow.md](workflow.md)）。
