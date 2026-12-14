# beiming/api：八动词的渲染接线与插件登记

这里只放新路径用得到的接线，命令都经统一入口 `beiming` 调用：

- `render-cli.mjs`、`render-runtime.mjs`、`film-module.mjs`：`beiming capabilities` 与 `beiming mcp connect` 背后带渲染的八动词入口，用法见 [RENDER.md](./RENDER.md)。
- `plugin-cli.mjs`、`plugins.mjs`、`plugin-load.mjs`：`beiming plugin add|list|remove`，登记表在 `$BEIMING_HOME/plugins.json`。

八动词的协议、信封和错误码在 `core/api/`。
