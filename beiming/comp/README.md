# 合成收尾

接收[帧源](../kernel/contracts/source/CONTRACT.md)与[输出通道](../kernel/contracts/passes/CONTRACT.md)，按[片子描述](../kernel/contracts/film/CONTRACT.md)交付成片。公共入口在 `index.mjs`；跨组件交接遵循[目录归属契约](../kernel/contracts/ownership/CONTRACT.md)。

## 混用镜头

`frames[shotId].overlay` 接收 `{ pattern, start?, kind?: 'png', opacity? }`（`%0Nd` 直通 RGBA PNG 逐帧配对，`start` 默认 0，`opacity` 默认 1，范围 `(0, 1]`），在 AgX/sRGB 显示变换后、收尾与 BT.709 转换前叠加。

```js
const overlay = await renderAnchoredOverlayFrames({ meta, params, outDir: overlayDir })
await composeMixedFilm({ ...deliverOpts, overlayShot: 's01', overlay })
```

`meta` 按局部帧号排且与底图同尺寸；`params.callouts` 指定实体、可选锚点、文字及偏移；换机位只换新帧与 `meta`。传 `pageSource` 用 three 宿主渲染 `x7-overlay.shot.js`，省略则由 `overlay.anchored` 离屏绘制。`overlayDir` 为新目录（父目录需存在）；交付启用 `web`/`contact`，切点取自镜头表，`run.json` 记录叠加输入路径。

## 显示变换：AgX 查找表

AgX 算子链、65³ 查找表、签锁与第 6 级读数见 [lut/README.md](lut/README.md)。

## 流式输出

`encode(opts)`、`deliver(opts)` 默认同步；传 `sinkFactory` 后返回 Promise（参数错即拒绝），如 `await deliver({ ...opts, sinkFactory: openEncoderSink })`。

每路输出调一次 `sinkFactory({ path, preset, args, timeoutMs, expectedFrames })`，返回 `{ write, finish, abort }`（或其 Promise）。各端收到相同 yuv420p 字节，全部 `write` 完成才读下一块；`args` 从 `pipe:0` 读入且不含输出文件名。

- `openFileSink({ path })`（别名 `openSink`）：原样保存裸 YUV。
- `openEncoderSink(spec)`（别名 `startEncoderSink`）：送入 FFmpeg；`timeoutMs` 含等待 drain。`finish()` 确认非空、退出码 0、收到 `-progress pipe:1` 完成回报且帧数匹配后，由同目录临时文件原子发布。
- `await sink.abort()` 可重入，清理未发布文件且不覆写已有成品。多路 `encode` 不回滚已发布端；整包原子发布用 `deliver`。宿主被强杀时确认进程退出再清 `.beiming-*`。

`mixEvents(events, { seed })` 输出 48 kHz 立体声，按 `frame + sub` 对齐 `onset` 或 `pcenter`；`deliver` 用锁定全片种子逐位重放。非静音母带按 320k/192k 试编 AAC，峰值超标或响度偏离 >0.9 LU 时从原混音重限幅补偿，发布前复量成片。