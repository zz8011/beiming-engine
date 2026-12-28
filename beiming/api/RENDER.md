# 带渲染的八动词入口

`node beiming/api/render-cli.mjs` 的命令行用法和 `node core/api/cli.mjs` 相同，区别是装入了渲染实现（[`render-runtime.mjs`](render-runtime.mjs)）：八动词的试渲和出片在这里真出画面。agent 用 `beiming mcp connect` 连上的就是它；数据目录用 `--data-dir`，`mcp connect` 时是 `BEIMING_HOME`。

```sh
beiming mcp connect                                               # 八个工具，经本机常驻进程，试渲与出片可用，带工作台页面
node beiming/api/render-cli.mjs render --input <影片文档.json> --out <成片.mp4> --json   # 不经八动词直接出片，逐帧结果相同
```

命令行直接出片时，作品模块相对影片文档所在的目录找（把文档和模块放在同一个目录）；文档和八动词用的是同一份，带着空的 `cards` 也可以。

出一部片的步骤：

1. `compile`（`op: open`）交一份影片文档建工作区。镜头的 `backend` 写 `beiming-webgpu`，`module` 写作品模块的文件名。
2. 把作品模块放进 `<数据目录>/films/<片号>/`。模块导出 `build({ THREE, renderer, width, height, fps })`，返回带 `render(f)` 的对象。`module` 只能指向这个目录之内的文件。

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
3. `probe` 试渲一帧：返回里的 `preview.dataUrl` 是 PNG，宽不超过 `maxWidth`；`preview.flat` 为真表示整张图一个颜色。不写盘，不涨版本号。
4. `run`（`action: render`）出片：成片在 `<数据目录>/films/<片号>/artifacts/<作业号>/master.mp4`，同目录的 `frames.json` 是逐帧哈希；返回里的 `result.master` 是取成片的地址。

目前没接通的：`run` 的其余七个动作（`verify`、`deliver`、`review`、`delegate`、`fabricate`、`audio-resolve`、`harvest`）返回 `ENV_BACKEND_MISSING`，不建作业；镜头带内容的 `cards` 返回 `CAPABILITY_UNSUPPORTED`（空数组可以）；后端只有 `beiming-webgpu`；`probe` 只有 `beauty` 通道。

同一条 stdio 会话还按名分派五个本地离线工具（不进 `tools/list`，`tools/list` 仍是八个动词）：`docs`（`op: find` 不给关键词列索引、给关键词检索；`op: cat` 取单条正文）、`spec`（按符号名取单条 spec）、`edits`（一批 `[old, new]` 每条在文件里恰好命中 1 次且区间互不重叠，否则整批拒绝、文件不变）、`fold_copies`（折叠连续同前缀递增节点）、`preview`（回传图限宽 512，解不出的 PNG 结构化拒收）。`edits` 与 `preview` 的路径限制在 `beiming mcp connect` 连接进程的使用者目录内。
