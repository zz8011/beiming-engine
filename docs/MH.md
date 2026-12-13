# MotionHarness 工作台（Studio）接入与使用结论

> 读者：想用 MH 工作台做 2D 动效、或想知道 MH 与北冥边界的人｜状态：结论｜依据：2026-12-13 以 mh 0.3.0 实测（守护进程、Studio、preview 抓帧、marker 协议均跑通）

北冥引擎把 [MotionHarness](https://www.npmjs.com/package/@motionharness/cli)（下称 MH）当**外部动效工具**用：浏览器场景、绝对时间轴、Studio 网页工作台。仓内只做一层薄转发（[tools/mh.mjs](../tools/mh.mjs)），不做代码级集成。本文是 MH 分析落地后的结论：入口怎么用、六个值得拿走的点、哪些不做什么、出问题怎么排查。

## 入口

MH 是独立 npm 包（需 Node ≥ 22.15），先全局安装：

```sh
npm i -g @motionharness/cli
```

装好后统一 CLI 直接转发（仓内未 npm 安装时用 `node tools/cli.mjs mh …` 等价）：

| 命令 | 干什么 |
|---|---|
| `beiming mh` | 打开工作台首页（等价 `mh studio home`，自动拉起守护进程并开浏览器） |
| `beiming mh open films/我的片 --browser` | 打开某个 MH 工程并等浏览器连上（返回 `browser.clientId`） |
| `beiming mh preview --times '[0,1.5,3]' --contact-sheet` | 后台抓帧出自检拼图（不打开 Studio） |
| `beiming mh --help` | 本仓约定帮助；其余参数原样直通 `mh`，`mh` 的全部子命令与选项照用 |

解析顺序：`BEIMING_MH_BIN` 环境变量指向的可执行文件 → 按 `PATH` 逐目录找 `mh`（Windows 上还有 `mh.cmd` / `mh.exe`）。都找不到 → 退出码 3，stderr 给安装提示。转发层 stdio 直通、转发 SIGINT/SIGTERM、`mh` 的退出码原样带回。

## 工作台语义（实测）

- MH 由**守护进程**承载：`beiming mh` 首次运行会拉起守护进程并返回 `studio.url`，形如 `http://127.0.0.1:<端口>/home/<令牌>/`；`mh open <目录>` 返回同一形态的 URL，`--local-only` 只绑回环。
- **一轮工作 30 分钟闲置即回收**：`mh studio sessions` 返回 `{"sessions":[]}` 不是坏了，是会话到期；重新 `beiming mh` 即开新一轮。这是「网页不见了」的唯一常见原因。
- 工程模型：标准场景 = 浏览器场景，改 `mh.json`（`{width,height,fps,duration,audio:[…]}`）与 `src/scene.js`（`export default function({root,width,height,pixelRatio})` 返回 `{prepareFrame(time), dispose()}`）；`time` 是**工程绝对秒**，重复播放、倒放、任意 seek 都确定。

## 六个值得拿走的点

1. **拼图自检**：`mh preview --times '[0,1.5,3]' --contact-sheet --columns 3` 一次请求 1–32 帧，按请求顺序出图并拼图（帧上标着请求时刻），落在 `.tmp/previews`；依赖 FFmpeg（drawtext + xstack）。给北冥的 look / animatic / final 闸门补了一档「动效草稿期」的肉眼快检。
2. **Studio 标记协议**：`mh marker list / edit / complete` 管理画布位置标记；`mh cloud push / share / status / pull` 把工程推上私有云空间评审，评审意见回来就是 marker（push 成功会关掉全部未结评审意见）。对应北冥审片流程里「在画面上留话」这一环。
3. **确定性绝对时间模型**：`prepareFrame(time)` 吃绝对秒、不吃帧回调计数，seek / 倒放 / 重播逐帧一致——和北冥 `film.json` 的整数帧时间轴是同一哲学，值得在动效草稿期沿用。
4. **checkpoint / history 安全网**：`mh checkpoint create / list / restore`、`mh history undo / redo`（Studio 内用户编辑）；改炸了能捞回来，比手动备份工程目录省心。
5. **pack / unpack 便携包**：`mh pack <输出>` 打出 `scene-pack/0.1`（`pack.json` + `geometry.glb` + `instances` / `camera` / `lights` + `frames/`），不含历史；是「把 MH 工程当资产交付」的现成格式，未来若要做 MH → 北冥素材桥，从这里接。
6. **hub 模板社区**：`mh hub` 拉社区场景模板当起跑点；2D 动效不必从零写。

## 不做什么

- **不把 MH 场景放进 `films/`**：MH 工程自管目录（`mh.json` + `src/`），与北冥 `film.json` v2 工程结构是两套；混放会破坏 `tools/film` 的出片链假设。
- **不做代码级集成**：[tools/mh.mjs](../tools/mh.mjs) 是纯转发（约百行），MH 升级不牵动北冥代码；`package.json` 也不为它加 npm 脚本——`beiming mh` 就是接口。
- **scene-pack/0.1 暂只当候选**：桥接（MH 工程 → 北冥素材）等真有需求再做，现在不动。

## 排查

```sh
mh doctor
mh daemon status
mh daemon start
mh daemon stop
mh daemon logs
mh studio sessions
```

- 运行时与浏览器缓存都在 `~/Library/Caches/mh/`：`runtime/`（Node 运行时、预编译件、skills）与 `browser/`（chrome-headless-shell）。占空间可清，下次自动重下。
- 仓内回归守卫：[tests/cli/mh-wrapper.test.mjs](../tests/cli/mh-wrapper.test.mjs) 用假 `mh` 锁住「无参默认 `studio home`、参数直通、退出码原样带回、找不到 `mh` 退出码 3」四条行为。
- 退出码与 `--json` 信封总约定见 [CLI.md](CLI.md)。
