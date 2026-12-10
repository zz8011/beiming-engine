# 帧源宿主

宿主负责设备、场景装载、逐帧驱动及产物写盘。[帧源契约](../kernel/contracts/source/CONTRACT.md) 约定输入、会话生命周期和能力声明。

- [页面宿主](page/README.md) 通过 [startSource](page/host.mjs) 启动无头浏览器，为每个会话分配独立页面并量测帧元数据。

```sh
node --test "beiming/host/**/*.test.mjs"
```
