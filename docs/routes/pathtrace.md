# 北冥光追路线工程手册（D · `d-pathtrace`）

> 读者：维护 `engine/pathtrace/`、`tools/film/lib/pathtrace-steps.mjs` 与 D 路线护栏的工程开发者｜状态：D 路线工程实施手册｜依据：[决定记录](../DECISIONS.md)（D04、D08、D09、D10、D13、D18 离屏宿主条款、D21）

做作品请直接读 **[D 路线手册](../../routes/d-pathtrace/README.md)**（新建、看片流程、目录、工艺与常见坑都在那里）。本页记录 D 路线（**北冥光追 · 物理路径追踪**）的引擎分层、外部运行时版本锁、打包与探测协议、去字对照对比度测量、帧级缓存以及远程工作站协同设计。

## 1. 路线定位与合规边界（D13）

- **对外品牌名**：固定为 **北冥光追 · 物理路径追踪**（`id: "d"`，`slug: "d-pathtrace"`，`backend: "pathtrace"`），产品与路线名不带 `RTX`，也不用上游项目名 `ThreeRT` 命名目录、文件、脚本或环境变量（遵守 D04，`UPSTREAM_NAME_RE = /r3d|vork|threert/i` 由机器检查阻断）。
- **底层开源许可**：调用第三方原生路径追踪运行时 `ThreeRT`（`meshy-dev/ThreeRT`，**MIT 许可**，2026 Meshy LLC；可选启用 Intel Open Image Denoise `Apache-2.0` 降噪库，授权登记见 [register.md](../rights/register.md) R15），成片与管线可全商业使用；按 D10 存储分层与源码边界，主仓不提交运行时二进制与 `OIDN` 动态库，D 路线的两个目录（`engine/pathtrace/`、`routes/d-pathtrace/`）内不放 `.rs` / `.wesl` / `.wgsl` / `Cargo.toml` 文件，由 `tools/repo-check/rules/route-d/runtime-and-template.mjs` 与 `comp.fsl-boundary` 把关；核心帧源的源码边界见[核心帧源的源码边界](../DECISIONS.md#D14)（D14）。
- **与 B 路线及离屏宿主的关系**：依据[决定记录 D21](../DECISIONS.md#D21)（取代 D18 的 B 路线迁出条款），B 路线（北冥原生 · BNE）继续保留在主仓内并由仓内 `packages/r3d/` 源码构建；离屏宿主（Node + Dawn / WebGPU，D12 / D18）继续定位为核心光栅路线与页面作品通用离屏宿主并由主仓库全权维护；需要硬件全局光照、面光源软阴影、拉丝金属镜面反射或体积烟火奇观的旧链作品走 D 路线。

## 2. 直通出片架构（砍掉二次翻拍）

D 路线由 `tools/film/lib/pathtrace-steps.mjs` 接入统一的 `beiming film stills | animatic | build | render`，原生无损 8-bit BT.709 PNG 序列直通 `engine/render/lib/mux.mjs`（支持默认 `libx264` CRF 14 与 `--encoder nvenc` 硬编），省去无头浏览器二次翻拍与二次有损编码：

```mermaid
flowchart LR
  FJ["film.json v2（整数帧时间源）"] --> BUNDLE["1. bundle: esbuild 打包 scene.ts + Node 探测 work/texts.json"]
  FJ --> MIX["2. mix + cuecheck: 声音合成与同步核对"]
  BUNDLE --> MIX
  BUNDLE --> PT["3. pathtrace: threert-render serve 热驻留光追"]
  PT -->|"animatic: 半分辨率 4 SPP"| PREVIEW["4. preview: animatic.mp4"]
  PT -->|"build: 全分辨率无损 PNG -> BT.709 tv"| MUX["4. mux.mjs: 一次封装 master.mp4 (-14 LUFS)"]
  MIX --> PREVIEW
  MIX --> MUX
  MUX --> DELIVER["5. deliverSteps: web.mp4 + 海报 + 联系表 + 机器 QA"]
```

## 3. 核心模块契约

### 3.1 运行时锁与解析（`engine/pathtrace/runtime.mjs`）

- **锁文件 `engine/pathtrace/runtime.lock.json`**：记录 `schemaVersion: 1`、`upstream: "ThreeRT (meshy-dev/ThreeRT)"`、40 位 `commit`、语义化版本 `version`（如 `0.1.1-beiming.1`）、`license: "MIT"`，以及 `linux-x64`、`macos-arm64`、`windows-x64` 三平台的 `binary` 相对路径、`binarySha256`（64 位十六进制）与如实标注的布尔值 `oidn`。
- **查找顺序**：优先读环境变量 `BEIMING_PT_BIN`；未设置时自动解析 `~/.cache/beiming/pathtrace/<version>/bin/threert-render`（Windows 下 `.exe`），同时定位同级 `presets/`（`cinematic.json`、`preview.json`）与 `sdk/`（供 `esbuild` 解析 `@threert/scene` 与 `@threert/gameplay`，无需额外检出外部源码仓）。
- **命令约定**：`node engine/pathtrace/runtime.mjs status | check [--json]` 遵守 [docs/CLI.md](../CLI.md) 信封与退出码（缺二进制或哈希不符退 `3`，`--help` 零副作用）。

### 3.2 `film.json` v2 `pathtrace` 段与时间源防坑

在 `engine/production/film.js` 与 `film.schema.json` 中登记顶层可选段 `pathtrace`：

| 字段 | 类型与取值 | 说明 |
|---|---|---|
| `preset` | `"cinematic"` \| `"preview"` | 渲染预设，正式出片默认 `"cinematic"`，`animatic` 自动降为 `"preview"` |
| `spp` | 正整数 | 全局默认每像素采样数（模版默认 `24`） |
| `animaticSpp` | 正整数 | 动态预演每像素采样数（默认 `4`） |
| `denoise` | `"auto"` \| `"oidn"` \| `"wavelet"` \| `"none"` | `"auto"` 在运行时 `oidn: true` 时启用 OIDN，否则走内置引导降噪 |
| `seed` | 整数 | 场景确定性随机种子 |
| `shotSpp` | `Record<ShotId, 正整数>` | 按镜头 ID 覆盖采样数（如 `{ "S02": 48 }`），键必须存在于 `shots[]` |
| `overlay` | `"none"`（`"page"` 尚未实现） | 默认纯三维直出；封装前叠合透明页面字幕层（`"page"`）尚未实现，写了出不了片：`beiming film check`、`plan` 说明原因（退出码 4，本机要先有渲染程序），`stills`、`animatic`、`build`、`render` 停在「没有 index.html」（退出码 2），都在开渲之前 |
| `note` | 字符串（可选） | 采样预算说明 |

> **为什么 `shotSpp` 只按镜头 ID 索引**：`engine/production/film.js` 的 `isTimeLikeField` 会将白名单之外带 `frame / sec / in / out / dur` 词根的键判为「无消费者的时间字段」（exit 4）。按镜头 ID 映射后，切点只在 `shots[]` 维护一份，`film.js retime` 重排切点时高采样区间自动跟随镜头移动。

### 3.3 纯 ESM 场景 SDK 与三维微晶 HUD（`engine/pathtrace/`）

为兼容 Node 22.0+（不依赖 `--experimental-strip-types`），`engine/pathtrace/` 场景底座采用纯 JavaScript 模块加配套 `.d.ts` 类型声明，`bundle.mjs` 同时兼容作品导入 `index.js` 或 `index.ts`：

- **`definePathtraceFilm(factory)`**（`index.js` + `index.d.ts`）：
  - 在 `threert-render serve` 的 QuickJS 运行时内桥接 `defineGame`，从作业载荷读取 `state.frame` 与 `state.hideTexts`，计算当前所属镜头 `shot`、`localFrame`、`localT`、`shotProgress`，调用 `renderFrame(frame, ctx)`。
  - 在 Node 探测阶段暴露 `.probeFilm({ film, width, height, fps })`，逐帧调用 `textsAt(frame, ctx)` 收集屏幕像素框并写出 `work/texts.json`。
- **片名字形（`title.mjs`，只在 Node 里跑）**：
  - 运行时里没有画布也没有字体，所以片名在打包时画好：出片链按 `film.json` 的 `fonts` 第一项在字体缓存里找到文件，经 `bundlePathtraceFilm({ titleFont: { file } })` 交给 `renderTitle` 画成一张灰度图，写进 `scene.bundle.js` 的启动数据；`index.js` 解开后作为 `title` 交给作品工厂函数。拿打好的包去别的机器渲，不用再装字体。
  - 没写 `fonts` 的作品不传 `titleFont`：启动数据和以前一样，画面不变，`title` 是 `null`。`bundle` 步骤的缓存键带片名字体的 sha256。
  - 缺字、没取过字体都在开运行目录之前报（`tools/film/lib/fonts.mjs` 的 `fontsCheck`）。
- **`placeInCameraFrustum` 与 `projectBoxToPixels`**（`camera.js` + `camera.d.ts`）：
  - 根据相机位置、朝向、垂直 `fov` 与画幅宽高比，把近裁面三维铭牌精确摆放到目标像素矩形 `[x, y, w, h]`，并强制将局部 Z 厚度钳制在 `z ≤ 0.0015` 米（`1.5 mm`），消除广角透视侧壁拉伸。
  - `projectBoxToPixels` 将世界空间网格或包围盒反投回像素坐标，保证 `work/texts.json` 里的安全区检测框与真实光追成片逐像素对齐。
- **`createWaferHudMaterial`**（`hud.js` + `hud.d.ts`）：
  - 注入 `o.base = vec3<f32>(0.0); o.specular = 0.0;`，彻底屏蔽电介质默认的 `4%` 菲涅尔反射，防止近距高强聚光灯扫过前景时把暗底 HUD 洗成灰白色块。
- **去字对照帧：对比度与字形**：对 `work/texts.json` 中每条文字的峰值帧，编排器额外向 `threert-render serve` 发送一条 `state: { frame, hideTexts: true }` 对照帧作业。`tools/qa` 用这两张图做两件事：
  - `texts.contrast`：世界内三维文字与真实光追背景的 WCAG 相对亮度对比度（`≥ 3:1` 硬门）；
  - `texts.glyphs`：两张图相减得到字的笔画，和 `renderTitle` 用同一款字体画的参考形状对齐外框，逐字算相似度（`tools/qa/lib/drawn-text.mjs`）。不再只信 `textsAt` 自己报的文字。

### 3.4 帧级缓存与远程工作站协同

- **热进程 JSONL 渲染**：`pathtrace` 步骤启动单个常驻 `threert-render serve --presets <presetsDir>` 进程，经标准输入逐行喂入帧作业 JSON，避免逐帧冷启动 Vulkan / Metal 设备与重编着色器。
- **单帧内容寻址缓存**：帧存放在 `out/cache/pt-frames/<sceneKey>/f_NNNNNN.png`，`sceneKey` 由渲染程序执行的场景包 `work/scene.render.js`（场景代码加 `film.json`，去掉镜头说明 `purpose`、文档位置 `docs`、流程标记 `flow`）、`assets/`、运行时与预设的哈希，以及分辨率、帧率、`preset`、`denoise`、`seed` 共同决定；每帧的 `spp` 另记在同目录的 `spp.json`，对得上才复用。
  - `work/scene.render.js` 是打包出来的 `work/scene.bundle.js` 去掉渲染时场景代码没读过的采样数（`spp`、`animaticSpp`、`shotSpp`），所以只改单个镜头的 `shotSpp` 时，其余镜头直接硬链接命中缓存；先用 `beiming film stills` 或 `beiming film render films/<名> --shot S02` 渲好的帧，出成片时照用；渲到一半停下（Ctrl+C、出错、断电），渲好的帧也留着，再跑同一条命令只渲剩下的；自写的着色代码有语法错的例外，那份场景渲出来的图是错的，一张不留。
  - 场景代码或 `film.json` 的其他内容（包括署名、音量这类不影响画面的）改了，全片重渲；只改镜头说明、需求文件不重渲。渲染时场景代码自己读了的采样数（整份复制 `film.pathtrace` 算全读了）改了，也全片重渲：渲染前照渲染的走法把要渲的帧跑一遍来看读没读（几万帧的长片要多花一两分钟），用了物理模拟的、跑不通的算全读了。只在一部分帧里读的，先单独渲好的帧，出成片时可能用不上。
  - 画面依赖前面帧的片子（有粒子出生、网格源或物理指令，读过物理物体的位置或碰撞，或者倒着跑到同一帧，看得见的东西和从头跑的不同；跑不通也算）：抽帧、补渲、断了再接时，先按顺序把跳过的帧用 64×36、1 采样跑一遍（不进缓存、不计用量），文字对照帧另起一个渲染进程从头跑，画面和整片连着渲一致。认法只看送给引擎的指令，整片正着、倒着各跑一遍，每一帧都比。
- **film check**：列出渲染程序没照写的画的设置（清单在 `engine/pathtrace/no-effect.mjs`，`stills` / `build` 只合成一条提醒）；有硬件显卡时每个镜头第一帧试渲一张 160×90、1 采样的小图，着色代码和渲染程序自己的错在这一步报出来，没有硬件显卡时不试渲。出图失败时报第几帧和原因那一行。
- **本机与远程 5090 分工**：日常在开发机独显上跑 `stills` 与 `animatic` 看画面和节奏；高采样全片或 4K 交付通过 [`tools/remote/cli.mjs`](../../tools/remote/README.md) 按提交哈希派发到远程工作站隔离工作树执行，校验哈希后拉回本地 `films/<名>/out/`。

## 4. 工程改动的自检清单

改动 `engine/pathtrace/`、`tools/film/lib/pathtrace-steps.mjs` 或 `routes/d-pathtrace/` 后，按顺序跑通以下命令再合入：

```sh
node tools/run-tests.mjs --only production,cli,film,env,pathtrace,governance,qa
npm run check:repo
npm run comp:scan && npm run comp:rights
beiming doctor --route d
node tests/ci/smoke-render.mjs --only d-render --golden off
```

在有硬件 GPU 的机器上补跑端到端冒烟：`beiming new d pt-smoke --title 光追冒烟` → `stills` → `animatic` → `build`，核对两次 `--no-cache` 的帧哈希逐帧一致，验证完毕后清理临时 `films/pt-smoke/` 目录。
