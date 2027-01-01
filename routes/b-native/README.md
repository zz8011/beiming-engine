# B · 北冥原生 · BNE 路线手册

正式出片（`beiming film build films/<名字> --final`）：`beiming new` 新建的片子要先走完看片流程才放行——写好需求和每镜说明，用户认可样张，小样有人看过、毛病都有着落；走到哪一步、下一步做什么，`beiming film status films/<名字>` 随时会说，规矩见 [审片总页](../../docs/creative-review/README.md)「新片的看片流程」。没有流程标记的老作品照旧直接出。用户要逐步审阅的加 `--delivery-mode review`，look、animatic 都等用户认可。机器 QA 哪一种都必过；只有用户认可了真实成片才可写 accepted。

## 这条路线是什么

**北冥原生 · BNE**（Beiming Native Edition，北冥原生版）是本仓库的通用原生渲染路线，定位 **render anything**：作品写成一个 TSX 编排文件，由原生 GPU 运行时逐帧、确定性地渲出来；程序化造型、外部模型、绘画底板、视频、A / C 路线的页面作品都能进同一个原生场景，不必套北冥画风。依据[决定记录 D21](../../docs/DECISIONS.md#D21)（取代 D18 的 B 路线迁出条款与 D03 对应限制），B 路线保留在本仓库内，原生运行时源码位于仓内 `packages/r3d/`（`beiming-r3d`），发版时编好三个平台的渲染程序，由 `beiming install r3d` 装；改运行时源码的经 `node engine/native/runtime.mjs build` 构建到仓库外缓存目录并由 `R3D_BIN` 指向，编译产物不提交进 git。构建与目录边界见下文「边界与常见坑」与 [docs/rights/fsl-boundary.md](../../docs/rights/fsl-boundary.md)。

- **执行面**：React/TypeScript 编排（TSX 统一 `import … from 'beiming-r3d'`）→ Rust 引擎（三维走 Bevy，页面层走原生排版）→ GPU 合成 → 编码。画面只由帧号决定（`useCurrentFrame()`），同一帧重渲在可复现误差内一致。
- **仓库里的部分**：`packages/r3d/`（仓内原生运行时与 SDK 源码）、`engine/native/`（TSX 组件库 + 准备阶段工具 + 资产桥 + 交付 + 构建锁脚本）、`engine/render/native.mjs`（唯一出片入口）、`routes/b-native/template/`（最小作品模版）、`routes/b-native/recipes/`（四类画面配方样张）、`examples/r3d/`（《北冥》10 秒例片；目录名保留兼容）。
- **运行时源码树锁**：`engine/native/runtime.lock.json`（`schemaVersion: 2`）锁定 `packages/r3d` 的 40 位 git 树哈希（`sourceTree`）与版本 `0.1.0-checkout`；`R3D_BIN` 指向仓外缓存中构建好的 `bin/beiming-r3d`（Windows 为 `beiming-r3d.exe`），预检会核对实时 `sourceTree`、`.beiming-runtime.json`、`share/beiming_r3d/VERSION` 与可执行文件及动态库 sha256，不匹配一律退出码 3。**作品必须在 git 工作树里**：运行时按工作树认「项目目录」，`git archive` 导出的目录会被拒绝，入口预检时即以 exit 3 说明。
- **什么时候选它**：要原生 GPU、要把多种来源的画面放进一个三维空间、要骨骼 / morph 动画模型、或作品不依赖 A 路的屏幕墨线与 Kuwahara 笔触。要逐帧延续《北冥》原画风选 A。

## 最快上手

在做片目录或引擎仓库的根目录里：

```sh
beiming setup                                         # 无头 Chromium、目录内的 .venv（声音脚本的 numpy / scipy / soundfile / numba）；在引擎仓库里还装 node 依赖
beiming install r3d                                   # 渲染程序：装 npm 包或 beiming setup 时已自动装过，没装上才要补跑；装好自动找到，不用设 R3D_BIN
beiming doctor --route b                              # 逐项核对；缺什么按它给的命令补

beiming new b my-film --title 我的片子                 # 从 routes/b-native/template 复制到 films/my-film/（名字只用小写 ASCII）
beiming b prepare films/my-film                       # 素材进 media/：底板（含软边）、道具 GLB（Idle 动作）、声音，写 prepared.json
beiming b preflight films/my-film                     # 预检：源码树与运行时哈希、git 工作树、FFmpeg、素材哈希；不启动 GPU
beiming film stills films/my-film --frames 0,30,107   # 先看几帧 → films/my-film/out/<run-id>/stills/f<帧号>.png 和联系表 contact.jpg；给用户看样张也用它（look 闸）
                                                      # 再往下之前，写好 brief.md 和 film.json 里每镜的 purpose
beiming film build films/my-film                      # 小样：出片 + 成片检查 + 机器 QA → films/my-film/out/<run-id>/
beiming film review watch films/my-film               # 另找一个没参与制作的 agent 看片；答卷、着落敲什么它会接着说
beiming film build films/my-film --final              # 正式出片：上面都走完才放行
```

改运行时源码（`packages/r3d/`）的才自己编译，在引擎仓库的根目录里（需要 Cargo 与 Bun 1.4 或更新版本；macOS 第一次构建前先运行一次 `xcodebuild -downloadComponent MetalToolchain`，Xcode 26 默认不带 Metal 工具链；macOS / Linux 用 export，Windows PowerShell 用 `$env:R3D_BIN = '…'`；不需要 Git Bash）：

```sh
node engine/native/runtime.mjs build                  # 从仓内 packages/r3d/ 构建运行时到仓外缓存并暂存 SDK，打印 R3D_BIN 应设的值
export R3D_BIN=/absolute/path/to/bin/beiming-r3d
node tools/run-tests.mjs --only native                 # 版式逐帧核对与工具单测（不启动 GPU）
```

每个命令都用仓库的命令约定（[docs/CLI.md](../../docs/CLI.md)）：`--help` 只打印用法、无副作用；`--json` 时 stdout 只输出一个信封 `{schemaVersion, ok, exitCode, command, error:{code,message,hint}, outputs, runJson, warnings, data}`，日志走 stderr；未知参数 exit 2。退出码：0 成功 · 1 渲染 / 编码失败（含运行时日志里的 ERROR）· 2 用法 · 3 运行时 / 工具 / 素材缺失或不合格（含不在 git 工作树里）· 4 契约、交付规格、成片检查或机器 QA 硬门不通过 · 5 共享 GPU 忙 · 124 超时 · 130 / 143 中断（已清理）。出错时 stderr 写「错误[码]：原因」与「提示：下一步」两行；出片入口在运行目录建好之后的失败（QA 门、成片检查、编码、中断）信封里照样有 `runJson` 和已产出的文件（`outputs` 按 `kind` 取：master、web、run-json、r3d-check、qa-report、contact-sheet、player、log）。超时一律用选项给：`native.mjs --timeout <秒>`（原生渲染与母版封装各自的上限，默认 120 + 2 × 帧数）、`prepare.mjs --timeout <秒>`（资产桥整批 / 声音脚本，默认 900 / 600）与 `--frame-timeout <秒>`（页面序列帧每帧，默认 30），非数字或小于 1 是用法错误。Python 走仓库统一的查找（`.venv` → `BEIMING_PYTHON` / `PYTHON`），FFmpeg 认 `FFMPEG` / `FFPROBE`。

## 一部作品的目录

```text
films/<名字>/
  brief.md       需求六节：需求原文、给谁看、规格、路线、画风、素材授权；写好才出整片（新建时放好空白稿）
  film.json      唯一配置源：片长、帧率、尺寸、shots（每镜的 purpose 写观众必须看见什么）、events（帧号）、aigc、credits、native 段（素材清单）
  film.tsx       编排；只能从作品目录之外 import engine/native/index.ts
  layout.js      机位、主体、片名框、面片（纯函数；tests/native 逐帧核对）
  motion.js      道具动作公式（纯函数，prop.js 与 film.tsx 共用）
  palette.json   色板（按名字取色）     prop.js   造型（浏览器端 three.js，准备阶段导出 GLB）     sound.py   声音
  media/         prepare 生成，不提交   out/<run-id>/  渲染产物，不提交；out/latest 是最近一次成功的 run-id
  review/        用户的原话、看片的答卷和毛病的着落（film review 写，提交）
```

`events` 里的 `audio` 只能写声音编号（如模版的 `title.bell`：英文字母、数字和 `. _ : -`），写成一句描述会被拦；说明写在 `note`。

`film stills` 和小样只认交付尺寸。磨画面想用小画幅：复制一份作品，`film.json` 里拿掉 `output.profile` 和 `deliveries`、把 `width`、`height` 改小，用 `beiming b render films/<名> --at 0,36,71` 出图（`--run-dir <目录>` 指定放哪）。

`out/<run-id>/`（run-id = `YYYYMMDD-HHMMSS-<短提交>[-dirty]`）：`master.mp4`（渲染程序交给 FFmpeg、用 libx264 CRF 14 压的视频轨**逐位复制** + AAC 48 kHz，母版不二次有损）、`web.mp4`（交付网页版：H.264 High、yuv420p、BT.709 有限范围且四个色彩标签写全、AAC 48 kHz 立体声、−14 LUFS ±1、真峰值 ≤ −1 dBTP；交付档位按 film.json 或尺寸帧率推断，见 `engine/native/delivery.mjs`）、`check.json`（运行时自带的成片检查：字幕裁切、安全区、对比度、冻帧、频闪；`error` 或旧版 `P0` / `P1` 即 exit 4）、`qa/report.json` 与 `qa/report.md`（仓库的机器 QA 门 `tools/qa`：规格、色彩、响度、画面、声画、底板；硬门不通过 exit 4）、`run.json`、`contact.jpg`、`player.html`、`framemd5.txt`、`render.log`。

`run.json`（附录 C8）：`tools.r3d` 是运行时版本，`runtime` 记平台、`sourceTree` 与可执行文件实测 sha256；`actualDevice`（显卡）、`actualGraphicsBackend`（运行时日志里认出的 metal / vulkan / dx12）、`softwareFallback`、`actualEncoder`（母版和网页版都是 libx264）；`inputs` 记作品每个源文件（含 film.tsx）与每个素材的 sha256、准备阶段的工具版本；`output` 是交付件的路径、哈希、尺寸、帧数、像素格式与色彩；`frameHashes`、`audio`（实测响度与增益）、`aigc`、`timing`。`status`：机器 QA 通过记 `passed`（`technicalAcceptance` 同时记 passed 并附报告路径），`--skip-qa` 或草图帧记 `rendered`，失败记 `failed`；`creativeAcceptance` 始终是 not-reviewed——技术通过不等于用户认可（D08）。末尾用 `engine/production/project.js` 的校验器自检，结论在 `selfCheck`。

## 能力清单

做写实画面（材质、灯和天空、景深、火和雨、模型、调色）能用什么、照抄哪段代码、哪些写了没用，见 [LOOKDEV.md](LOOKDEV.md)。下表只说素材怎么进场景。

| 输入（render anything） | 做法 | 状态 |
|---|---|---|
| 浏览器里能用 engine 搭的 three.js 对象 | `models` 写 `module / export / args`：资产桥在无头 Chromium 里导出 GLB（材质转 PBR，源材质有名字就沿用），`clip` 逐帧调 `pose(t)` 采样动作 | 已实测：渡船、模版浮标（Idle） |
| GPU 着色器里的程序形变 | 写配方 `recipe`：`bridge/rig.mjs` 把弯曲波换成骨骼、`geometry.mjs` 合并实例 / morph、`bake.mjs` 烘反照率 | 已实测：鲲（回归基准 `examples/r3d/expected-assets.json`） |
| 外部 GLB / glTF | `models` 写 `from`；`.glb` 复制后做结构检查 | `.glb` 已实测；`.gltf` 未实测 |
| 给模型出多级简化、压小顶点数据、另存 USDZ | 代码生成的 `models` 条目加 `lods: [0.5, 0.25]`，同目录另写 `<名>.lod1.glb`、`<名>.lod2.glb`（`--jobs` 并行）；已有的 GLB 用 `npm run native:batch -- <in.glb…> --out-dir <目录> [--lods …] [--quantize]`；`bridge/quantize.mjs` 的 `quantizeGlb` 把静态网格的顶点换成整数（蒙皮、形变和碰撞体保持原样），`bridge/usdz.mjs` 的 `exportUsdz` 把网格和贴图打成 USDZ | 已实测：渡船两级简化（硬边多，824 面减到 544 / 478 面，报告会写明没到目标）、渡船与鲲的量化（被换掉的顶点数据小一半；渡船整个文件约小两成，鲲的体积大头是贴图和带骨骼的网格，整个文件只小约百分之一）、USDZ 过系统自带检查并能渲染 |
| 把模型的贴图换成 KTX2（省显存） | 代码生成的 `models` 条目加 `ktx2: true`，或导出命令加 `--ktx2`：内嵌的不透明 PNG 贴图换成 KTX2（显存约为原来的四分之一），带透明度、宽高不是 4 的倍数的留原样，逐张结果写进报告的 `ktx2.images`；可以和 `lods` 一起用，每一级都换。默认不转 | 已实测：无头浏览器用 KTX2 加载器回读落盘的文件，和转换前的贴图逐像素比（测试图案 34 dB）。**原生运行时能不能读这种贴图没有验证过，给它用的模型先别开** |
| 图片 | `images`（`edge` 有机软边 / 圆形收边，`crop` 裁一块、`flip` 翻转）；`<Backdrop>` 二维底板、`<PlateCard>` 三维面片 | 已实测（`crop` / `flip` 只有单测） |
| A / C 路线的页面作品 | `sequences` 写 `page`：逐帧渲成图集（`<SequencePlane>`）或透明逐帧 PNG（`<FrameSequence>`） | 已实测：《北冥》页面 → 面片；毛笔片名页面 → 透明叠层 |
| 视频 / 图片序列 | `sequences` 写 `video` / `frames` | 视频、图片目录都已实测（图片目录：236 张 1920×1080 PNG 当透明叠层） |

组件库 `engine/native/index.ts`：`math.ts`（re-export `engine/core` 的确定性数学与一拍二 / 一拍三时钟）、`palette.ts`、`camera.tsx`（`ShotCamera` 分段机位）、`view.js`（投影 / 反投影、`cardInView` 按屏幕框摆卡片、`skyShift` 天空跟镜头、`headingYaw` / `behind` 载具朝向与尾迹）、`layers.tsx`（`Backdrop`、`PlateCard`、`SequencePlane`、`FrameSequence`、`PaperOverlay`、`Vignette`、`Glow`）、`toon.tsx`（`ToonModel` 分材质卡通覆盖、`ToonBox`）、`title.tsx`（`TitleReveal` 逐字落定、`Caption` 字幕）、`post.ts`（`gradePass`、`paperPass`）、`surface.ts`（`waterWesl`、`ribbonWesl`）。Node 侧：`prepare.mjs`、`sequence.mjs`、`edge.mjs`、`film.mjs`、`delivery.mjs`、`runtime.mjs`、`cli.mjs`、`bridge/*.mjs`。

**未实现**（不要报告成已有）：A 路的屏幕 ID 墨线、Kuwahara、三色双羽化卡通材质的原生移植；`gradePass` 与 A 路同参数的逐像素等价；人物表演；视频直接作动态纹理；超过 8192 像素的图集；Windows / 5090 上用新入口重跑。

## 契约

- **film.json** 由 `beiming new` 生成 v2，`beiming film check` 要求 v2。出片流程使用通过检查的作品描述。已有 v1 作品先执行 `node engine/production/film.js upgrade <作品目录> --write`，按提示补齐字段。直接运行原生渲染器时仍可读取 v1 的 `dur`、`fps` 和 `size`，帧数为 `round(dur × fps)`。v2 以 `output.{profile,width,height,fps,frameCount}` 为准（见加固计划附录 C6）。尺寸为 ≥ 16 的偶数。直接渲染时若未声明档位，按尺寸和帧率推断，对不上则提示使用自定义档。v2 留下的 `dur`、`fps`、`size` 兼容镜像必须与 `output` 一致，否则退出 4。
- **film.tsx**：`registerRoot` 一个 `Composition`，宽高帧率帧数从 film.json 读（模版直接 `import film from './film.json'`），`id` 只用字母、数字、连字符。画面只读 `useCurrentFrame()`；不用 `useState`、计时器、`Date.now`、无种子随机。
- **import**：`film.tsx` 用 `import … from '../../engine/native/index.ts'` 取通用件（作品放在仓库内两级深的目录）；作品目录里的其他模块只能 import 作品目录里的文件；组件库不 import three 或 Node 模块。
- **素材路径**：`staticFile('x')` = 作品 `media/x`；`ShaderMesh` 的纹理写 `'media/x.png'`。渲染入口按 film.json 与源码里的字面量逐个检查素材，并核对 `media/prepared.json` 的 sha256（prepare 之后被改过 → exit 4）。
- **资产桥**：`export(args)` 返回 `Object3D` 或 `{ group | scene | root | object, length?, pose?(t) }`；动作只在 `pose(t)` 改子节点；`loop` 时最后一帧用 `pose(0)`。先写 `.part`，回读与结构检查都过才换名。
- **序列帧**：图集 `{ grid, frames, fps, cell, source, sha256 }`；逐帧目录 `{ output: "frames", frames, fps, size, source }`。第 n 帧 = `floor((t − start) · fps)`。
- **声音**：`audio.script` 由 prepare 调用，环境变量 `BNE_OUT`、`BNE_DUR`、`BNE_FILM`，`PYTHONPATH` = 做片目录（或引擎仓库）的根；脚本自己母带到 −14 LUFS、真峰值限 −1.5 dBTP，渲染入口只做线性增益核对（峰值与响度之比太大 → exit 4）。没有 `audio` 时母版无声、网页版补静音立体声。

`film.json` 的 native 段（路径相对作品目录，`to` 是 `media/` 下的名字）：

```json
{
  "entry": "film.tsx",
  "images":    [{ "to": "mist.png", "from": "../../assets/plates/mist_low.png", "edge": { "left": 0.16, "right": 0.16, "jitter": 0.7, "lobes": 3 } }],
  "models":    [{ "to": "prop.glb", "module": "prop.js", "export": "createProp", "length": 1.6,
                  "clip": { "name": "Idle", "pose": "pose", "duration": 3, "fps": 24 }, "validate": { "animated": true, "clip": "Idle" } },
                { "to": "boat.glb", "from": "../../examples/r3d/media/ferry.glb" }],
  "sequences": [{ "to": "title", "page": "title", "until": 1.0, "output": "frames", "alpha": true }],
  "audio":     { "script": "sound.py", "out": "mix.wav" }
}
```

## 画面工艺

技术通过只是下限。照 [routes/directing](../directing/README.md) 的规范做，模版和例片已经把下面几条落到代码里（改它们时保持住）：

1. **构图与读字**：主体在三分线，片名 / 字幕在安全区（左右各 ≥ 5% 画宽、上下各 ≥ 120/1080 画高）、不压主体、与背后像素对比 ≥ 3:1。机位与版式写进 `layout.js`，`tests/native/layout.test.mjs` 每一帧投影核对；`beiming-r3d floor`（写出 `check.json`）再核对成片里的文字。
2. **片名有动画**：`TitleReveal` 逐字落定（模版）；要书法笔顺就用 A 路页面经 `sequences` 渲透明逐帧 PNG、`<FrameSequence>` 叠上（例片的毛笔「北冥」）。片名起笔 / 落定的帧号写在 film.json `events`，声音脚本读同一个帧号。
3. **纸纹不钉在屏幕上**：`<PaperOverlay>` 页面层整幅 multiply，一拍二换一张「纸」，按 H/1040 缩放；不要用只盖三维层、逐像素固定的颗粒冒充纸纹。
4. **雾与云片不露截断边**：卡片按镜头摆（`cardInView`：先定屏幕框和深度再换算世界坐标，与画面平行），被画幅截断的竖边每一帧都在画外；上下截断边若进画，`images[].edge` 给那条边烘有机软边（安全网，不是借口）。确实要在画内结束的远景云堤（原图两端是沿竖线的线性淡出），把端头烘成**圆形收边**：`edge` 宽 ≥ 0.15、`round` ≥ 0.5，淡出线弯成圆弧并带低频起伏（相当于 A 路 `cropPlate` 的椭圆软边），QA 门的找边检测对处理后的图报「没有直线边」；收边的半透明区不要压在后面的实物（楼、船）上，否则它们会「透」出来——例片把云堤挪到近景云后面。不开距离雾（见「边界与常见坑」），空气感靠画出来的雾层和远层冷色；三维物体的空气透视还没做（QA-B-002，未关闭）。
5. **天空像在无穷远**：页面层天空加 `skyShift(t)`，随摇 / 仰反向移动；铺法按原图等比、按镜头运动范围留出血。
6. **一个时钟**：角色的位置、姿态、动作片段同一个量化时钟（例片鲲一拍三）；摄影、船、水面按 24 帧。载具朝速度方向，尾迹与船同一个偏航。
7. **发光体**：灯的材质单独一层卡通覆盖并保留自发光，灯晕用页面层 `<Glow>`（投影锚点）——layered 画布里三维 Bloom 的光晕在天空前看不到。

**画面配方**（每类给灯光、色板、材质、后期顺序；四类的可渲实现在 [recipes/](recipes/README.md)，样张用 `node engine/render/native.mjs routes/b-native/recipes --at 12,36,60,84` 现渲，不入库）：

| 配方 | 灯光 | 色板 | 材质 | 后期顺序 | 样张 |
|---|---|---|---|---|---|
| Toon 三渲二（模版） | 一盏暖主光从天空底板太阳一侧来 + 偏冷环境光 | 暗部偏冷紫，主体明度与天空拉开 ≥ 0.15（OKLab L） | `ToonModel` steps 3、shadow_color、rim（暖）、outline 1.6 px 墨色；发光件单独覆盖 | 三维 → 灯晕 → 纸纹 → 暗角 → 片名 | 模版 `--at 0,30,107`；recipes `--at 12` |
| 绘画卡片合成（例片） | 同上，阴影级联只给近处 | 远层冷、近层暖；底板向共享色板对齐 | `PlateCard` 直通 alpha、截断边软边、`cardInView` 按屏幕框摆；水面 `waterWesl`、尾迹 `ribbonWesl` | 天空（skyShift）→ 卡片 → 三维 → 纸纹 → 暗角 → 毛笔片名 | 例片 `--at 0,111,239`；recipes `--at 60` |
| PBR 风格化 | 三点光（暖主光、冷补光、背后轮廓光）；AgX 色调映射 | 低饱和中间调 + 一个强调色 | 不覆盖颜色，按材质名给粗糙度 / 金属度 / 清漆（`StandardMaterial material=…`） | 三维 → `gradePass` → 灯晕 → 暗角 | recipes `--at 36` |
| 水墨线描 | 顶光平光，steps 2 | 纸白、淡墨、一条朱砂 | 按材质名逐个给色（全局覆盖不换色）、outline 2.8 px、灯关掉自发光 | 三维 → 纸纹（opacity 0.22）、不加暗角 | recipes `--at 84` |

## 验收

| 项 | 命令 | 判据 / 2026-11-10 macOS（Apple M5 Pro、Metal、VideoToolbox）实测 |
|---|---|---|
| 工具与版式 | `node tools/run-tests.mjs --only native` | 全过（97 项，约 5–10 秒：资产桥重导出与基准逐字节比对、R01 睑缘墨线断言、逐帧版式、云堤收边的找边回归、预检拒绝路径、GPU 守卫与成片检查两道闸、失败信封、命令约定、仓库规则） |
| 仓库规则 | `node tools/repo-check.mjs --only route-b` | 八条 0 错误 0 提示（`engine/native/runtime.lock.json` 锁定的 `packages/r3d` 源码树哈希与当前提交一致，入口 `VALIDATED` 版本一致） |
| 中断与清理 | 出片中途 Ctrl+C | exit 130，原生进程被整组终止，`.part` 删除，run.json 记 interrupted |
| 缺运行时 | `beiming b preflight films/<名字>`（没装过渲染程序，也不设 `R3D_BIN`） | exit 3，stderr 两行：`错误[env.no-runtime]：…` 与 `提示：…`（装好的包里：有适合本机的现成程序是 `beiming install r3d`，没有就叫你到引擎仓库里构建；引擎仓库里是 `node engine/native/runtime.mjs build`） |
| 预检拒绝 | `tests/native/preflight.test.mjs`（假运行时） | 不在 git 工作树 exit 3；素材被改 exit 4；素材清单改了没重新准备 exit 4（提示 `--only <类>`） |
| 两道闸 | `tests/native/gates.test.mjs`（假运行时 + FFmpeg 造片） | ComfyUI 队列忙时草图帧也 exit 5、不建运行目录；成片检查 P1 → exit 4、`checks.r3dCheck.ok = false`；失败信封带 `runJson` 与成片 |
| 模版出片 | `new-film b` → `prepare` → `native.mjs` | exit 0：1920×1080 / 24fps / 108 帧，web-1080p24，−14.1 LUFS / −1.5 dBTP，`check.json`（`beiming-r3d floor`）文字全过（含对比度 ≥ 3:1），机器 QA 通过（29 过 2 提示），run.json `status: passed`、`selfCheck.ok` |
| 例片出片 | `prepare examples/r3d` → `native.mjs examples/r3d` | 1920×1040 / 240 帧，beiming-1040p24，−14.0 LUFS / −3.2 dBTP，`check.json`（`beiming-r3d floor`）无问题；机器 QA 唯一的硬门是 `known-issues.open`（台账里 QA-B-001 仍是 open，待 QA 包核对关闭；QA-B-002 未修）→ 目前 exit 4，这是如实的结论 |
| 可复现性 | 同一提交渲两次，比对两次的 `framemd5.txt` | 模版与例片的母版解码后逐帧相同；网页版视频与音频码流逐字节相同（只有 comment 里的运行 id 不同）；（历史 5090 记录：197/240 相同、最大差 6，所以阈值仍写「最大差 ≤ 8、PSNR ≥ 70 dB」） |

看片规则：技术检查通过 ≠ 画面通过。至少看 `contact.jpg` 与整片，切点邻帧、片名、截断边、黑场与静帧；原生速度与画风质量分别评价，不把 A 路的 WebGL 数据当原生证据。

## 边界与常见坑

- **仓内源码与构建产物边界（决定 D21，全文见 [docs/DECISIONS.md#D21](../../docs/DECISIONS.md#D21) 与 [docs/rights/fsl-boundary.md](../../docs/rights/fsl-boundary.md)）**：B 路线保留在主仓内，原生运行时源码位于 `packages/r3d/`（`beiming-r3d`），由 `engine/native/runtime.lock.json` 锁定 `packages/r3d` 的 git 树哈希（`sourceTree`）。agent 遵守以下五条：
  1. 通过 `node engine/native/runtime.mjs build` 将 `packages/r3d/` 构建到仓库外缓存目录（`<缓存>/beiming/r3d/<sourceTree>/<平台>/`），并用 `R3D_BIN` 指向其中的 `bin/beiming-r3d`；绝不把编译产物、动态库、`target/` 或 `node_modules` 提交进 git。
  2. `packages/r3d/` 的 SDK 依赖仅由 `build` 在仓外暂存副本 `share/beiming_r3d/sdk/` 内按 `bun.lock` 原样安装（`bun install --frozen-lockfile`，锁对不上就失败），不在仓内 `packages/r3d/` 运行 `bun install`。
  3. `engine/native/`、`routes/b-native/`、`examples/r3d/` 保持纯 TS / JS / Python 编排与资产桥代码，不放 `.rs` / `.wesl` / `.wgsl` 文件；TSX 作品与组件库统一 `import … from 'beiming-r3d'`（及 `'beiming-r3d/*'`）。
  4. 对外命名沿用 D04，统一写「北冥原生 · BNE」，产品名不带 RTX；`packages/r3d/`、`examples/r3d/`、`docs/r3d/` 与 `R3D_BIN` 为兼容保留名。
  5. 修改 `packages/r3d/` 源码后，必须用 `node engine/native/runtime.mjs build --update-lock` 重新构建并同步更新 `engine/native/runtime.lock.json` 的 `sourceTree`，再重跑本手册「验收」。
- **作品必须在 git 工作树里**：运行时按 git 工作树认「项目目录」，在 `git archive` 导出的目录里渲染会在预检阶段以 exit 3 拒绝。作品放做片目录（`beiming setup` 会建好 git）或仓库检出的 `films/<名字>/`，CI 或临时检出用 `git clone` / `git worktree`，不用 `git archive`。
- **辅助模块不能 import 作品目录之外**：运行时把作品模块复制到临时目录打包，只有入口 `film.tsx` 的外部相对 import 被改写；`layout.js` 之类再 import `../../engine/…` 会 REFUSED。辅助模块写成纯函数，需要的引擎函数由 `film.tsx` 传进去；也不能 import three。
- **GLB 不带屏幕后期**：墨线、Kuwahara、视角相关卡通光都不在模型里，原生端用 `ToonMaterial` 重新给光；覆盖时保留 `baseColorTexture` 与 `COLOR_0`（带贴图 / 顶点色的部位不写 `base_color`）。
- **同名实体跨帧沿用**：运行时按 `name` 跨帧沿用实体；同一个模型在不同镜头换材质覆盖时，每个镜头给不同的 `name`，否则后面镜头的覆盖不生效。全局卡通覆盖只换明暗处理、不换各材质自己的颜色，换色要按材质名逐个给（`parts`）。
- **透明面片别开距离雾**：canary 的预乘雾会露出面片矩形边（图片卡的透明区被染成雾色，整张卡变成一块雾色矩形，实测盖住页面层天空）。换成 `Mesh3d` + `StandardMaterial`（`unlit`、`alpha_mode="Blend"`、`fog_enabled={false}`）的卡片不吃雾、三维物体照常吃雾，但同一张雾带比 `ImagePlane` 更实更饱和（同帧 PSNR 27.5 dB），要改卡片实现就得重调全部卡片的不透明度——这是 QA-B-002 的下一步，还没做。**Bloom 在 layered 画布里只落在三维像素上**；**页面层「径向渐变 + mix-blend-mode」不出图**（纯色块加 blend 可以）。
- **字体**：模版的片名、字幕用系统字体，换机器字形可能不同；这台机器没有字体能画的字，静帧、小样、正式版都会停下来说是哪几个。要固定字形：把带这些字的字体放进作品的 `media/fonts/`，用 `<FontFace>` 声明，再在写字的地方写上它的 `fontFamily`（做片目录、作品名是中文也读得到）；书法片名也可以用 A 路页面渲成 PNG。
- **Composition id** 只能是字母、数字、连字符（模版固定 `id="film"`）；作品目录名可以是中文。
- **图集上限** 8192 像素且整张进显存；长序列用 `output: "frames"`。
- **资产桥用软件 GL**（SwiftShader）：只做转换与烘焙，不占独显；换成硬件 GL 可能改变贴图字节。
- **原生 GPU 与编码器分开记录**（run.json 自动记）：三个平台都用 FFmpeg 的 libx264 编码，读视频素材也走 FFmpeg，不能写成 NVENC。共享工作站先查队列（入口自动查，`--require-idle-check` 查不到也拒绝）。
- **更新运行时源码与锁**：入口只放行与当前 `packages/r3d` 的 `sourceTree`、`engine/native/runtime.lock.json` 及 `.beiming-runtime.json` 哈希一致的构建（不再支持 B 路线原生运行时的 `BNE_ALLOW_VERSION` 放行）。改动 `packages/r3d/` 后运行 `node engine/native/runtime.mjs build --update-lock` 重建并刷新锁文件，再重跑本手册「验收」；查看当前源码树哈希与已安装运行时状态用 `node engine/native/runtime.mjs hash` / `status`。
- **光追外部后端 rt（实验，不在出片链路里）**：`npm run b:rt -- render <场景.json> --out <目录>` 调用另一个外部渲染器出带硬件光追光照的分层图，`engine/look/layers.js` 把分层图做成北冥画风（自测页 `?test=rt_look`）。渲染器不随仓库分发：按 `engine/native/rt.lock.json` 取得官方发行包、核对 sha256 后用 `BNE_RT_BIN` 指过去。它是第三方预览许可软件，不是开源，边界见 [docs/rights/rt-boundary.md](../../docs/rights/rt-boundary.md)；`film.json` 的 `backend` 还不能选它，统一出片命令也不认它。
- **外部模型整备 cond（实验，可选）**：外部模型条目加 `"condition": { "pipe": "| weld() | fix_normals()" }`（还可写 `strict`、`allowQuantized`、`timeout` 秒），`beiming b prepare` 在把模型放进 `media/` 之前先调用外置的网格整备工具处理一遍；单独试用 `npm run b:cond -- run <输入> --out <输出.glb> --pipe '<管线代码>'`，`npm run b:cond -- status` 看工具是否就位。输出先写进本次运行自己的临时目录、过了 GLB 结构检查才落位；输出与输入是同一个文件时拒绝（exit 2），不会把结果写回源文件；工具的断言没过时不留任何输出（exit 4），`--json` 结果的 `data.candidate` 里是没通过的那一版的指标。工具不随仓库分发：按 `engine/native/cond-cli.lock.json` 的说明自行取得后用 `BNE_COND_BIN` 指过去。它的许可不是 MIT / Apache，边界见 [docs/rights/cond-cli-boundary.md](../../docs/rights/cond-cli-boundary.md)。
- **`build --dest` 只认新目录**：给的目录已有内容、又不是上次 `build` 装的（没有 `.beiming-runtime.json` 标记）时拒绝覆盖（exit 2；不给 `--dest` 时用的默认缓存目录归工具管理，照常替换）；先在旁边的临时目录完成构建、暂存与哈希记录才替换，失败时旧安装原样不动。替换前还会用暂存的运行时给一条最小片子打包（不启动 GPU）：打不出包就拒绝安装（exit 1），不留一个能报版本却出不了片的运行时。
- **对外命名**：对外只叫「北冥原生 · BNE」；`packages/r3d/`、`examples/r3d/`、`docs/r3d/`、`R3D_BIN` 为兼容保留名，TSX 编排与组件库统一 `import … from 'beiming-r3d'`。
- **AI 生成内容标识（决定 D11）**：用了 AI 生成底板的作品，film.json 写 `aigc: { contains: true, note }`，渲染入口在 mp4 comment 与 `player.html` 写「含 AI 生成画面」。

## 参考作品

- `routes/b-native/template/`：最小作品——程序化浮标（Idle）+ 天空底板 + 前后两层云海（软边、截断端在画外）+ 灯晕 + 纸纹 + 逐字片名 + 声音，新作品从这里复制。
- `examples/r3d/`：《北冥》10 秒例片——三个镜头、骨骼鲲（配方导出）、渡船（通用导出、朝速度方向）、绘画水面与尾迹着色器、按镜头摆的云、天空跟镜头、毛笔片名、事件表驱动的声音；资产桥细节见 `examples/r3d/ASSET-BRIDGE.md`。
- 深入资料：[原生运行时模块详解（已归档）](../../docs/routes/archive/r3d-native.md)、[源码对照、实验记录与集成设计](../../docs/r3d/README.md)；仓内运行时文档与写作指引见 `packages/r3d/docs/manual/` 与 `packages/r3d/sdk/guides/`。
