# D · 北冥光追 · 物理路径追踪

正式出片（`beiming film build films/<名字> --final`）：`beiming new` 新建的片子要先走完看片流程才放行——写好需求和每镜说明，用户认可样张，小样有人看过、毛病都有着落；走到哪一步、下一步做什么，`beiming film status films/<名字>` 随时会说，规矩见 [审片总页](../../docs/creative-review/README.md)「新片的看片流程」。没有流程标记的老作品照旧直接出。用户要逐步审阅的加 `--delivery-mode review`，look、animatic 都等用户认可。机器 QA 哪一种都必过；只有用户认可了真实成片才可写 accepted。

> 路线手册。第一次进仓库、要用这条路线做片，读完这一份就能开工；四条路线怎么选见 [routes/README.md](../README.md)。
> 导演方法、画面规范与六章工艺在 [routes/directing/](../directing/README.md)，这里只写 D 路线怎么落地，不重复它们。

## 这条路线是什么

**北冥光追 · 物理路径追踪**（`d-pathtrace`）是本仓库基于硬件光追与 Compute BVH 回退的**确定性物理三维出片路线**：多次弹射全局光照（GI）、面光源软阴影、拉丝金属（自写材质）与清漆镜面、体积雾与粒子火球、三维微晶 HUD 同场解算，由热驻留进程直出无损 8-bit BT.709 PNG 序列交 `engine/render/lib/mux.mjs` 一次封装成片，不经无头浏览器二次翻拍。

- **开源与商业可用**：底层调用第三方开源运行时 `ThreeRT`（`meshy-dev/ThreeRT`，**MIT 许可**；可选启用 Intel Open Image Denoise `Apache-2.0` 降噪），不带 FSL 竞争性使用限制，可合法用于自制影片与商业交付（决定 D13）。运行时可执行文件放仓库外缓存或由 `BEIMING_PT_BIN` 指向，经 `engine/pathtrace/runtime.lock.json` 锁定版本与 `sha256`，不把二进制或 Rust / WGSL 源码提交进 git（决定 D10）。
- **纯帧号确定性**：场景入口 `scene.ts` 经 `definePathtraceFilm` 按整数帧 `frame` 纯函数求值（`evaluation: "absolute"`），单帧抽检、分段续跑、多机分片逐像素一致。
- **适合**：硬表面工业产品与精密机械、物理金属与黑曜石镜面光学、建筑空间光影、体积烟火流体、高能科幻奇观短片。延续《北冥》三渲二墨线纸纹画风选 [A · WebGL 三渲二](../a-webgl/README.md)；骨骼角色与多媒介页面舞台编排选 [B · 北冥原生 · BNE](../b-native/README.md)；平面排版与 86 种代码画法选 [C · 86 式](../c-style/README.md)。

## 最快上手

渲染程序 `threert-render` 不随引擎提供：手上有 `0.1.1-beiming.1` 这一版的才能出片，没有就先用 A、B、C 路线。

在做片目录或引擎仓库的根目录里执行（首次装环境先跑一次 `beiming setup`）：

```bash
# macOS / Linux（未设 BEIMING_PT_BIN 时自动查找 ~/.cache/beiming/pathtrace/<版本>/bin/threert-render）
export BEIMING_PT_BIN="$HOME/.cache/beiming/pathtrace/0.1.1-beiming.1/bin/threert-render"
beiming doctor --route d
```

```powershell
# Windows PowerShell
$env:BEIMING_PT_BIN = "$HOME\.cache\beiming\pathtrace\0.1.1-beiming.1\bin\threert-render.exe"
beiming doctor --route d
```

新建作品，按样张 → 小样 → 看片 → 正式版（决定 D08）推进：

```bash
beiming new d my-film --title 我的短片              # 从 routes/d-pathtrace/template 生成 films/my-film/（film.json v2）
beiming fonts fetch --only noto-sans-sc            # 每个做片文件夹第一次：取片名用的开源字体（约 18 MB，进 .cache/fonts/，不进 git），取过就跳过
beiming film check films/my-film                   # 只读检查：film.json、pathtrace 字段、镜头表、事件表、片名字体里有没有这些字、字有没有按 ctx.hideTexts 藏掉、停留和安全区、闸门
beiming film stills films/my-film                  # 样张 + 联系表 → 给用户看，认可按原话记（look 闸）
                                                   # 再往下之前，写好 brief.md 和 film.json 里每镜的 purpose
beiming film animatic films/my-film                # 小样：半分辨率 4 SPP 动态预演（带混音）
beiming film review watch films/my-film            # 另找一个没参与制作的 agent 看片；答卷、着落敲什么它会接着说
beiming film build films/my-film                   # 工作版整片，也能当小样：打包 → 探测 → 混音 → 光追逐帧 → 封装 → 机器 QA
beiming film build films/my-film --final           # 正式出片：看片走完才放行，机器 QA 必过
beiming film status films/my-film                  # 任何时候：走到哪一步、下一步做什么
```

用户要逐步审片时（`--delivery-mode review`），每道闸都停下来请用户看；用户原话用 `beiming film review approve <闸> films/my-film --quote "<用户原话>" --source "<出处>" --reviewer "<审阅人>"` 记录。**agent 不得自己批准闸门**；看片的答卷由 `review answer` 记，做片的 agent 自己的备注用 `review note` 记。「已交付」「用户已认可」只在 `status` 显示 `accepted` 时写。要让另一台大显卡的机器终渲：作品放在引擎仓库里的，用 `node tools/remote/cli.mjs render <机器名> films/my-film`，不写私有传输脚本；从 npm 装的，在那台机器上也运行一次 `beiming setup`，把 `films/my-film/` 拷过去再出。那台机器也要取一次片名字体。

## 一部作品的目录

`beiming new d <名字>` 从 `routes/d-pathtrace/template/` 生成：

```text
films/<名字>/
  film.json       唯一时间与规格源（v2）：title 与 fonts（片名和它用的字体）、output、整数帧 shots[] 与 events[]、pathtrace 段、audio、aigc、credits、gates
  scene.ts        三维光追场景：import ../../engine/pathtrace/index.js 与 @threert/scene，经 definePathtraceFilm 纯帧号驱动相机、灯光、材质与片名铭牌
  mix.py          程序化立体声音轨：读 film.json 的帧率、总帧数与事件帧，输出 48 kHz PCM_24 WAV（−14 LUFS、真峰值 ≤ −1.5 dBTP）并自检起音
  TREATMENT.md    导演阐述：规格头、三候选结构、弧线、视觉系统、镜头表、节拍表、Cue map、声音设计与自检记录
  README.md       本片改哪里、怎么出片
  assets/         本片自有贴图或离线生成的微晶 HUD 纹理（可选，5 MiB 以内）
  brief.md        需求六节：需求原文、给谁看、规格、路线、画风、素材授权；写好才出整片
  review/         用户的原话、看片的答卷和毛病的着落（film review 生成，随作品提交）；runs/ 是每版终渲的摘要（build --final 生成，随作品提交）
  out/<run-id>/   出片产物（master.mp4、web.mp4、poster.jpg、contact.jpg、player.html、run.json、qa/report.json），永不提交
```

运行目录 `out/<run-id>/` 内：`work/scene.bundle.js` 是 `esbuild` 打包出的单文件场景，`work/scene.render.js` 是它去掉渲染时没读过的采样数后、供 `threert-render serve` 的 QuickJS 环境热加载的那份，`work/texts.json` 是探测阶段导出的逐帧三维文字像素包围盒；帧序列按场景哈希缓存在 `out/cache/pt-frames/`：只改采样数（`spp`、`shotSpp`），采样数没变的帧直接硬链接复用；先用 `beiming film stills` 或 `beiming film render films/<名> --shot S02` 渲好的帧，出成片时照用；渲到一半停下（Ctrl+C、出错、断电），渲好的帧也留着，再跑同一条命令只渲剩下的；自写的着色代码有语法错的例外，那份场景渲出来的图是错的，一张不留。场景代码或 `film.json` 的其他内容（包括署名、音量这类不影响画面的）改了，全片重渲，只改镜头说明、需求文件不重渲；渲染时场景代码自己读了的采样数改了，也全片重渲，先单独渲好的帧也可能用不上。

## 能力清单

想做写实画面，先看 [写实画面能用什么、怎么写](LOOKDEV.md)：能照抄的代码按“想要什么效果”排，还有一张写了没用的表。

| 领域 | 模块与原语 | 能做什么 |
|---|---|---|
| 场景驱动与确定性 | `engine/pathtrace/index.js`（`definePathtraceFilm`、`frameSeed`） | 统一封装 QuickJS `threert-render serve` 帧状态与 Node 探测模式（纯 ESM `.js + .d.ts`，Node 22 原生直跑）；`frameSeed(seed, frame)` 提供跨帧无状态的确定性随机源 |
| 视锥摆位与像素投影 | `engine/pathtrace/camera.js`（`placeInCameraFrustum`、`projectBoxToPixels`） | 把近裁面的铭牌按屏幕像素框 `[x, y, w, h]` 精确锁定在相机视锥内；将世界包围盒投影为屏幕像素框供安全区与对比度 QA 核对 |
| 三维纳米晶圆 HUD | `engine/pathtrace/hud.js`（`createWaferHudMaterial`） | 自动注入 `o.base = vec3<f32>(0.0); o.specular = 0.0;` WGSL 材质并约束厚度 `z ≤ 0.0015`，强聚光灯扫过前景时暗底零泛白、广角零百叶窗拉伸 |
| 片名真字 | `engine/pathtrace/title.mjs`，场景里从工厂函数的 `title` 参数拿 | 打包时按 `film.json` 的 `title` 和 `fonts` 第一项画好字形，随场景包走；改了片名或字体重新出片就跟着变，质检用同一个函数核对画面上真是这行字 |
| 实心倒角与基础几何 | `@threert/scene`（`BoxGeometry`、`CylinderGeometry`、`PlaneGeometry`、`RingGeometry`、`OctahedronGeometry`、`BufferGeometry`） | 硬表面工业体块、多边形内缩斜切倒角（bevel crown + armor）、精密刻度环与承力构件 |
| 物理金属与程序化 WGSL | `MeshStandardMaterial`、`MeshPhysicalMaterial`、`MaterialFunction` | 清漆镜面黑曜石、自发光熔核、玻璃、贴图；拉丝钨钢这类拉丝感要自己用 WGSL 写（`anisotropy` 不起作用）；用 WGSL 字符串按世界坐标 `i.wp` 或 `i.uv` 实时计算六角晶格、CNC 刀纹与解析天幕 |
| 物理光源与环境天幕 | `RectAreaLight`、`SpotLight`、`DirectionalLight`、`PointLight`、`SkyAtmosphere`、`SkyGradient` | 影棚柔光箱面光源软阴影、窄束高光灯刃（Light-Wand）、双色追光灯阵、太阳加物理天空、零散射噪点的解析天幕环境光（天空环境图 `HDRIEnvironment` 不支持） |
| 体积与粒子奇观 | `FogVolume`、`HomogeneousVolume`、`SmokeColumn`、`SparkBurst`、`Fireball`、`RainCurtain`、`WaterBody`、`Debris` | 局部体积雾、光柱、烟、雨、锻造飞溅火花束、热核火球、物理折射水面与刚体碎屑（按帧号驱动，单抽一帧和整片一致） |
| 模型与物理 | `GLTFModel`、`LatheGeometry`、`InstancedMesh`、`physics`、`GpuParticles` | 现成模型和骨骼动画、旋转体、大量重复件、刚体、有状态粒子 |
| 声音合成与拍点核对 | `engine/audio/`（`dsp`、`mixing`、`meter`、`foley`、`director`、`cuecheck`） | 48 kHz 程序化金属瞬态、低频腔体共鸣、感知响度归一（−14 LUFS）与事件结果帧起音自检 |

**未实现**（不要报告成已有）：A 路线的屏幕空间 ID 墨线与 Kuwahara 纸纹后期尚未合入 `threert-render` 的 16-bit 分层通道（`--channels` 在规划中，见 [工程规格书](../../docs/routes/pathtrace.md)）；封装前叠合透明页面字幕层（`pathtrace.overlay: "page"`）尚未实现，当前仅支持 `"none"`（片名用 `title`；别的字自备字形贴图，贴在 `createWaferHudMaterial` 的平板上）；模型自带的骨骼动画能播，复杂蒙皮角色骨骼 IK 表演请选 B 路线；动态模糊、通透感（次表面）没有。

## 契约

- **`film.json` v2 与 `pathtrace` 段**：`route` 固定为 `"d"`，`backend` 为 `"pathtrace"`，`entry` 默认为 `"scene.ts"`。顶层 `pathtrace` 段只允许声明渲染采样与降噪参数，**严禁写任何带 `frame / sec / in / out / dur` 词根的时间字段**（作品校验器 `isTimeLikeField` 会判为无消费者的时间字段并退 4）：
  - `preset`：`"cinematic"`（正式）或 `"preview"`（快速预览）
  - `spp`：正整数，默认全局每像素采样数（如 `24` 或 `32`）
  - `animaticSpp`：正整数，动态预演采样数（默认 `4`，半分辨率出片）
  - `denoise`：`"auto"` | `"oidn"` | `"wavelet"` | `"none"`（`"auto"` 在运行时链接了 OIDN 时自动启用 AI 降噪，否则回退内置引导小波降噪）
  - `seed`：整数随机种子（模版默认 `2026`）
  - `shotSpp`：`{ "<镜头ID>": <正整数> }`，**只按镜头 ID 映射高采样镜头**（如 `{ "S02": 48 }`）；镜头帧区间唯一取自 `shots[]`，执行 `node engine/production/film.js retime` 改切点时高采样区间自动跟随镜头移动
  - `overlay`：当前仅支持 `"none"`（默认纯三维直出）；`"page"`（封装前叠合透明页面字幕层）尚未实现，写了出不了片：`beiming film check`、`plan` 说明原因（退出码 4，本机要先有渲染程序），`stills`、`animatic`、`build`、`render` 停在「没有 index.html」（退出码 2），都在开渲之前
- **纯帧号场景契约（`definePathtraceFilm`）**：`scene.ts` 从 `../../engine/pathtrace/index.js` 导入并默认导出 `definePathtraceFilm(({ width, height, fps, film, title }) => ({ scene, camera, renderFrame(frame, ctx), textsAt?(frame, ctx) }))`。
  - `renderFrame(frame, ctx)` 接收整数帧 `frame` 与 `{ t, shot, localFrame, localT, hideTexts }`，必须把所有动态节点与光源在当前帧的变换、强度、材质参数完整写出，不依赖上一帧残留状态。
  - 凡是在 `renderFrame` 中修改位置、旋转、缩放或目标点的 `Mesh`、`Group`、`RectAreaLight`、`SpotLight`，必须在初始化时设 `.movable = true`，否则底层静态 BVH 不会逐帧更新。
- **片名与字体**：`film.json` 的 `fonts` 第一项就是片名用的字体，写成 `{ "family": "<字族名>", "source": "<fonts/fonts.lock.json 里的编号>", "weight": <字重> }`。`check`、`stills`、`animatic`、`build` 都会先核对：没取过这款字体退出码 3，片名里有它没有的字退出码 4 并列出是哪个字，都在开渲之前。换了字体，`credits` 里那条片名字体的署名也一起改。工厂函数的 `title` 是画好的当前片名 `{ text, font, width, height, em, alpha }`（`alpha` 一像素一字节的灰度，第一行在上）；没写 `fonts` 的作品拿到 `null`，也不要求装字体。
- **画面文字与质检**：画面里有字时，`textsAt(frame, ctx)` 返回 `[{ id, text, box: [x, y, w, h], alpha, font }]`。`box` 是这行字自己的外框（屏幕像素，用 `projectBoxToPixels` 算；要落在 90% 图文安全区内，连续可读时长满足档位 `minHoldSec`），`font` 是 `fonts` 里写的字族名（那里写的字重也要和画面上用的一样）。`ctx.hideTexts === true` 时 `renderFrame` 只藏字，底牌留着：出片据此给同一帧多渲一张没有字的图，质检拿两张图量对比度（硬门 `≥ 3:1`），并和同一款字体画的参考字形逐字比。报了字、画面上却没有，或者画的是别的字，`texts.glyphs` 都不通过；字压在同样亮的东西上、看不出笔画，也算没有。竖排、带透视、拉开了字距的字别报 `font`，质检会改记一条「注意」，请人看那一帧。机器拿不准的字，出完片终端会点名是哪几个、哪一帧；其余「注意」看运行目录里 `qa/report.md` 的「需要人看一眼的项」。
- **声音契约**：`mix.py` 从 `film.json` 读取 `output.fps`、`output.frameCount` 与 `events[]`，核对统一出片注入的 `BEIMING_FPS`、`BEIMING_FRAMES`，写出路径优先取 `BEIMING_AUDIO_OUT`（独立运行时写 `films/<名>/out/mix.wav`）。事件帧是画面已发生变化的结果帧，声音同帧或晚 1 帧内起音。

### 给旧作品补片名

2.2.2 及更早的模版建的作品，左上角的牌子只有方格，没有字，`beiming film check` 会先提醒。拿新引擎重渲，画面和以前一样，但质检的 `texts.glyphs` 会不通过，提示「画的不是这行字」（还没取过片名字体的，提示「没法核对」）。要补上真字，改两个文件：

1. `film.json` 加上片名用的字体，再取一次字体（`beiming fonts fetch --only noto-sans-sc`）：

   ```json
   "fonts": [{ "family": "Noto Sans SC", "source": "noto-sans-sc", "weight": 600 }],
   ```

2. `scene.ts` 从 `@threert/scene` 多引入 `DataTexture`，从 `engine/pathtrace/index.js` 多引入 `createWaferHudMaterial`，工厂函数的参数里加上 `title`。在 `scene.add(waferBadge);` 后面加：

   ```ts
   const rgba = new Uint8Array(title.alpha.length * 4);
   for (let k = 0; k < title.alpha.length; k++) rgba.set([235, 245, 255, title.alpha[k]], 4 * k);
   const titleTex = new DataTexture(title.width, title.height, rgba);
   titleTex.wrap = 'clamp';
   const titleGlyphs = new Mesh(new PlaneGeometry(1, 1), createWaferHudMaterial(titleTex, { boost: 32, scanSpeed: 0 }));
   titleGlyphs.movable = true;
   titleGlyphs.castShadow = false;   // 挂在镜头前的牌子不往场景里投影
   scene.add(titleGlyphs);
   ```

3. `renderFrame` 里：第一个镜头的 `waferBadge.visible = false;` 后面加一句 `titleGlyphs.visible = false;`；第二个镜头的 `waferBadge.visible = !hideTexts;` 换成：

   ```ts
   const [x, y, w, h] = titleTargetBox(screenW, screenH);
   const k = Math.min((0.8 * w) / title.width, h / title.height);
   placeInCameraFrustum(titleGlyphs, camera, 0.845, [x + 0.1 * w, y + (h - k * title.height) / 2, k * title.width, k * title.height], screenW, screenH);
   waferBadge.visible = true;
   titleGlyphs.visible = !hideTexts;
   ```

4. 牌子的着色器里把 `(glyph + frameRim)` 改成 `frameRim`，方格就没了；`textsAt` 里 `text` 改成 `title.text`，`font` 改成 `title.font`，`box` 改成 `projectBoxToPixels(titleGlyphs, camera, curW, curH)`。

场景是自己写的、没有这块牌子，照第 1、2 步做出 `titleGlyphs`，放到片名该出现的地方，再照第 4 步报给质检。字要贴在 `PlaneGeometry` 上：贴在有厚度的方块上会从背面透出反字。本来就不打算放片名的，让 `textsAt` 返回空数组，质检只记一条「注意」。

## 画面工艺

从实战标杆沉淀的三条光追硬工艺，改模版或做新片时务必保持：

1. **暗底三维晶圆零冲灰（`o.base = 0; o.specular = 0;`）**：标准 PBR 电介质表面默认带约 `4%` 菲涅尔镜面反射（`F0 ≈ 0.04`）。当前景掠过数千坎德拉的近距聚光灯或柔光箱时，普通暗色贴图面片会被洗成一片灰白并投下硬影。所有深色 HUD 晶片与解析背景板统一注入 `o.base = vec3<f32>(0.0); o.specular = 0.0;`，只由 `o.emissive` 输出纯净发光字形与刻度。
2. **近裁面附着件厚度锁 `z ≤ 1.5 mm`**：用 `placeInCameraFrustum` 挂在镜头前的边框、刻度条或铭牌，局部 Z 厚度必须 `≤ 0.0015` 米（`1.5 mm`）。超过 `5 mm` 的薄盒在广角视锥边缘会被透视拉出明显的侧壁百叶窗伪影，遮挡主视觉。
3. **解析天幕优先，按镜头预算 SPP**：大面积远景渐变、日冕环与星盘背景优先用 `SkyGradient` 或纯解析 `MaterialFunction`（0 散射噪点，`24–32 SPP` 即丝滑干净）；随机步进的体积（光束用 `HomogeneousVolume`，局部薄雾用 `FogVolume`）只放在需要的局部空间，并通过 `pathtrace.shotSpp` 单独给重散射或终局微距亮相镜头升采样（如 `48–96 SPP`），把整片渲染耗时压在数十秒级。

## 验收

1. **环境与运行时核验**：`beiming doctor --route d` 与 `node engine/pathtrace/runtime.mjs status` 退出码 `0`，锁文件哈希一致。
2. **统一出片与机器 QA 硬门**：`beiming film build films/<名>` 退出码 `0`，运行目录生成 `master.mp4`、`web.mp4`、`poster.jpg`、`contact.jpg`、`run.json` 与 `qa/report.json`（交付规格、BT.709 `tv` 四项色彩标签、−14 LUFS 响度与真峰值、黑场/静帧/闪帧/切点、文字安全区与对比度、片名真的画在画面上、声画同步全部通过）。
3. **确定性与接缝一致性**：同一提交连续两次 `build --no-cache` 解码帧哈希（`framemd5`）逐帧一致；`beiming film render films/<名> --shot S02` 局部重渲与全量渲染在切点前后逐像素一致。
4. **仓库护栏与合规扫描**（作品放在引擎仓库里才要）：`npm run check:repo -- --only route-d` 与 `npm run comp:scan` 退出码 `0`。
5. **看片与人工审片（D08）**：机器 QA 通过只代表「代理检查通过」；另找一个没参与制作的 agent 看过正式版，再由用户全速带声看完整片，记下原话批准 `final` 闸，才可写「已交付 / 用户已认可」。

## 边界与常见坑

- **不把二进制或着色器源码文件入库**：`threert-render` 可执行文件、`OIDN` 动态库以及 `.rs` / `.wesl` / `.wgsl` / `Cargo.toml` 一律不进 git（`route-d.runtime-and-template` 与 `comp.fsl-boundary` 双重拦截）；作品自定义材质只以 WGSL 字符串写在自有 `.ts` / `.js` 文件内。
- **忘记设 `.movable = true` 导致画面静止**：静态网格在首帧建好加速结构后默认固定；逐帧运动的物体、相机附着件与穿梭灯光必须在 `setup` 阶段显式标 `.movable = true`。
- **长片名读不完**：片名太长会整行缩小，不会出画；但片名所在的镜头默认只有 1.5 秒，超过 12 个字质检的 `texts.duration` 就不通过（每个字至少 0.12 秒）。把这个镜头放长就行，例如 30 个字要 3.6 秒，也就是 87 帧，在做片文件夹的根目录运行 `node engine/production/film.js retime films/my-film --shot S02 --length 87 --write`。字多就小（1080p 横屏 26 个字时约 26 像素高）：字重别超过 600，「鬣」「矗」这样笔画特别密的字会糊在一起。质检只管写的是不是这个字，不管清不清楚；长得很像的错字（「果」画成「杲」、「雪」画成「雷」）也不是每次都认得出，大约十个里漏一个，字高不到 20 像素（720p 横屏 22 个字以上、1080p 横屏 33 个字以上）时漏得最多，又粗又窄的 Barlow Condensed Black 里「e」和「o」这类字母也常认错，都要自己看成片。
- **`shotSpp` 写了帧号报错**：`shotSpp` 的键只能写 `shots[]` 里存在的镜头 ID（如 `"S02": 48`），写 `"36-72"` 或加 `startFrame` 会被校验器按非法时间字段直接拒绝（exit 4）。
- **不用 `Math.random()`，累加能不写就不写**：随机抖动与粒子相位用 `frameSeed(film.pathtrace.seed, frame)` 或纯解析函数。`angle += 0.02` 这种累加出得对（`film check` 认得出，抽帧、续跑时先从第 0 帧跑过来），但抽帧变慢，而且同一帧里 `renderFrame` 会跑两遍，累加的量也是两份。
- **降噪器如实记录**：`runtime.lock.json` 的 `oidn` 布尔值必须如实反映二进制是否真实链接了 Open Image Denoise；`denoise: "auto"` 在无 OIDN 环境下自动退回内置引导降噪，不伪造运行记录。
- **命名与 AI 标识（D04、D11、D13）**：对外只写「北冥光追 · 物理路径追踪」，产品与路线名不带 `RTX`，不用 `ThreeRT` 命名目录、文件、脚本或环境变量；含 AI 生成贴图时在 `film.json` 如实填 `aigc.contains: true`。

## 参考作品

- **3 秒起步模版** [`routes/d-pathtrace/template/`](template/)：两镜头（`S01 [0,36)` 拉丝钨钢微距掠射扫光 → `S02 [36,72)` 镜面黑曜石底座定格揭示 + 左上安全区片名铭牌），配确定性合成金属声轨与起音自检，新建后可直接跑通 `stills → animatic → build`。
- **工程深入手册**：[D 路线光追引擎工程手册](../../docs/routes/pathtrace.md)（架构、打包与探测协议、帧缓存与远程 5090 协同）。
- **导演与声音工艺**：[导演方法](../directing/README.md)、[音效设计与拟音工艺](../directing/craft/sound.md)、[机器 QA 门](../../docs/quality/QA-GATE.md)。
