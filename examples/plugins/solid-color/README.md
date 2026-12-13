# 示例插件：solid-color

不用显卡的最小渲染后端：每帧出一张横向渐变，颜色随帧号转一圈（48 帧一圈），同一帧每次渲染逐字节相同。写自己的插件时照着改。

- `plugin.json`：插件清单。`backendId` 是 `ext.solid-color`，镜头的 `backend` 填它。
- `backend.mjs`：入口文件，导出 `createRenderBackend`。只用 JavaScript 自带的东西，不 import 北冥的文件。

装上试：

```bash
beiming plugin add examples/plugins/solid-color
beiming capabilities        # [渲染后端] 里 ext.solid-color 标“可用”
```

改了 `backend.mjs` 之后要重算清单里的摘要锁 `executorDigest`（`shasum -a 256 backend.mjs`），再 `beiming plugin add` 一次。字段说明、入口要导出什么、这一版不支持什么，见 [docs/PLUGINS.md](../../../docs/PLUGINS.md)。
