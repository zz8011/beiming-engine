# 墨拍（A 路线 · WebGPU 同源离屏 WP2.3 `stateKey` 样板）

本片为北冥离屏管线 WP2.3 `stateKey(f)` 的真实一拍二 + 定格（Hitstop）样板，包含三段节拍：
- `S1`（0–71 帧）：全画幅一拍二（`on2s`，墨线 `boilHold=2`、颗粒 `holdFrames=2`、显示层同步量化），实渲 36 帧、复用 36 帧；
- `S2`（72–119 帧）：72–95 帧一拍二蓄力上扬（实渲 12 帧）+ 96–119 帧整画幅定格停顿（`hitstop`，实渲 1 帧、复用 23 帧）；
- `S3`（120–143 帧）：一拍一连续缓推对照段（`on1s`），`stateKey(f)` 严格 `Fail-Closed` 返回 `null`（24 帧全部实渲）。

## 常用命令

```sh
beiming film check films/ink-beat
node engine/offscreen/cli.mjs render films/ink-beat/offscreen.mjs --out films/ink-beat/out/cached.mp4 --frames 0:144 --pix-fmt yuv420p --encoder x264 --json
node engine/offscreen/cli.mjs render films/ink-beat/offscreen.mjs --out films/ink-beat/out/nocache.mp4 --frames 0:144 --pix-fmt yuv420p --encoder x264 --no-cache --json
```
