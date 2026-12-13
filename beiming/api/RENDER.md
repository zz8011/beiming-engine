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
3. `probe` 试渲一帧：返回里的 `preview.dataUrl` 是 PNG，宽不超过 `maxWidth`；`preview.flat` 为真表示整张图一个颜色。不写盘，不涨版本号。
4. `run`（`action: render`）出片：成片在 `<数据目录>/films/<片号>/artifacts/<作业号>/master.mp4`，同目录的 `frames.json` 是逐帧哈希；返回里的 `result.master` 是取成片的地址。

目前没接通的：`run` 的其余七个动作（`verify`、`deliver`、`review`、`delegate`、`fabricate`、`audio-resolve`、`harvest`）返回 `ENV_BACKEND_MISSING`，不建作业；镜头带内容的 `cards` 返回 `CAPABILITY_UNSUPPORTED`（空数组可以）；后端只有 `beiming-webgpu`；`probe` 只有 `beauty` 通道。
