# 北冥同化风格工艺库（33 式）

> **解决什么**：将 33 种覆盖插画速写、传统贴金与版画、平面排版、硬核工程图解、漫画与胶片暗房、屏幕点阵与发光线条、以及三维微缩与科学仪器实证的视觉风格，按北冥引擎的外来方法论吸收纪律完成**源码级脱敏、净室重写与架构同化**，形成可直接指导 `films/<名字>/` 创作与 `STYLE-LOCK` 落盘的工艺手册与机器可读目录（[catalog.json](catalog.json)）。
> **怎么用**：先读本页 §1「跨风格制作与同化方法论」掌握六条共性铁律，再从 §2「33 式总索引」按题材与媒介直达对应分册章节；所有新片仍遵守仓库根 [AGENTS.md](../../../../AGENTS.md) 与路线总指引 [routes/README.md](../../../README.md)。
> **与 C 路线 86 式固定快照的关系**：[routes/c-style/STYLES.md](../../../c-style/STYLES.md) 记录的 86 式绑定只读第三方固定快照（不改动快照与锁文件）；本目录 33 式为**完全独立重写的北冥原生工艺规范**，不复用上游目录编号、色值常量、角色设定、源码、文档原文、提示词、字体或成片素材。

---

## 1. 跨风格制作与同化方法论

将外来风格转化为北冥仓库内可稳定复现、可过机器 QA 的生产级风格，必须先完成以下六项结构性同化：

### 1.1 先立媒介物理规律，再写着色与绘制
- 每种风格的核心不在于「加一层滤镜」，而在于它在真实世界中的物理工序：彩铅依赖纸齿截断、金箔依赖方片倾角只反金光、波普与 1-bit 依赖锚定物体/纸面的网点与抖动阈值、安检 X 光与热成像依赖穿行厚度或发射率辐射方程、笔式绘图仪依赖真实梯形加减速。
- 若把某式落到 A 路线执行，务必遵守 [craft/README.md §6](../README.md#6-c-方法落到-a-路线的对照表)：**先关闭北冥默认后期（Kuwahara、屏幕墨线、宣纸底纹）证明风格本体成立**，再按本风格的物理要求定制独立 pass，避免把任何风格都染成默认水墨味。

### 1.2 色彩职责锁（Role over Hex）
- 除纯双色（1-bit 点阵）或单一物理温标（热成像）外，所有风格都将配色抽象为「底色 + 结构墨 + 有限系统色 + 唯一语义强调色」，在 OKLCH 感知空间按明度与彩度分档，不写死外部固定十六进制色表。
- 强调色写入画风锁定（[STYLE-LOCK.md](../../templates/STYLE-LOCK.md)）时，必须明确 `only` 与 `never`（例如：马克笔的红只给未知与答案、说明书的黄只给本步新增件、示波器的琥珀只给测量游标、热成像的绿只给超温等温线、小人模拟实验的独立强调色只给资源与奖励）。
- 凡涉及画面分离度，按 [VISUAL-DESIGN.md](../../VISUAL-DESIGN.md) 核验 OKLab 明度差，防止强调色沉入暗底或主体与背景糊成一片。

### 1.3 单一整数帧时钟与分层节拍
- 任何作品一律以 `films/<名字>/film.json`（v2）的整数帧镜头表与事件表为唯一时间源，页面通过 `engine/production/timeline.js` 的 `pageTiming` 与 `engine/core/tempo.js` 读时间，**严禁在代码里手写散落秒数**。
- **分层时钟纪律**：相机运动通常保持一拍一平滑（仅胶片直刻等特例同步步进），手绘沸腾、纸偶换姿与蜡笔重绘通过 `engine/core/clock.js` 的 `hold(f, n)` 锁定在一拍二（12 或 15 张/秒），且文字一般永不沸腾以保可读。
- **纯函数确定性**：无论多智能体模拟、弹簧骨骼还是绘图仪步进，`window.render(t)` 必须对任意时刻 `t` 可乱序独立重渲（模拟与弹簧须预先离线烘焙轨迹，或从每镜起点确定性积分），以便通过 `npm run determinism` 与多 worker 分段渲染。

### 1.4 屏上语言、字幕与读字门禁
- **语言跟着作品走**：单语作品只排该语种一行（占主行位置与字号）；双语作品主语在上、次语在下，换语种时选用同气质开源（OFL）字体子集，保留原有字号、安全区与入场语法。
- **烧录字幕与外挂文件隔离**：字幕已烧入画面时，若另行导出外挂字幕，命名应与成片视频名区分（如 `subtitles_zh.srt`），避免桌面播放器叠加载入造成双层重影。
- **读字与安全区 QA**：所有需观众读懂的文字统一通过 `window.TEXTS(t)` 上报，满足中文 ≥ 34 px（1080p 下）、停留时长公式与安全区留白；仅「文字闪切」的短瞬闪字卡与「表格动画」的微缩格值允许作为非正文肌理/复现词，其余均须过 `tools/qa` 硬门。

### 1.5 纯代码绘制、AI 图像生成与真实数据红线
- **三类绘制模式明确分流**：
  1. **纯代码绘制（28 式）**：Canvas 2D、SVG、WebGL2/Three.js 或离屏程序化渲染，零外部图片依赖。
  2. **合规实景/公开数据驱动（2 式 + 2 式可选）**：`复古版画拼贴`与`双重曝光`依赖自有或 CC0/公有领域影像；`流场风线`与`立体地图解说`依赖真实公开气象/高程/卫星数据——严禁抓取受限商业地图瓦片或伪造假数据，凡涉中国区域须严格遵守 [VISUAL-DESIGN.md §7.4](../../VISUAL-DESIGN.md) 国家标准地图规范。
  3. **需要图像生成底座（3 式）**：`文字闪切`、`搞笑历史卡通`、`黑白漫画分格`的角色或分格原画依赖用户提供的图像生成或既有美术设定（不以简陋代码占位画充当角色）。凡含 AI 生成内容，**必须按 D11 规范（[aigc.md](../../../../docs/rights/aigc.md)）在 `film.json`、`CREDITS`、片尾与成片元数据做完整显隐式标识**。
- **去品牌与去商标脱敏**：界面类风格（表格动画、安检 X 光、热成像、示波器、说明书）一律自绘通用工程外框，严禁仿冒商业软件图标、真实厂商界面、真实品牌商标或受保护第三方角色形象。

### 1.6 声画同源与北冥交付门禁
- 页面通过 `window.EV` 导出动作、落笔、扫描、撞击与数据跃变事件，交由 `engine/audio/`（`cues.py`、`director.py`、`foley.py`、`procedural.py`、`editorial.py`、`cuecheck.py`）生成拟音、配乐与旁白避让（旁白高出配乐约 9–10 dB RMS，配乐在 300 Hz–4 kHz 动态让位）。
- 成片按 D07 默认交付规格统一封装至 **−14 LUFS（±1 LU）、真峰值 ≤ −1.0 dBTP、完整 BT.709 有限范围标记**；关键高反差二值点阵（`1-bit 点阵`）务必走无损中间帧与单次高质量编码防边缘发灰。
- 代理检查通过（`beiming film qa` exit 0）不等于交付；新片要走完看片流程、成片由用户按原话认可（[审片总页](../../../../docs/creative-review/README.md)）。

---

## 2. 33 式总索引

按六大视觉工艺家族分组，全部元数据同步收录于机器可读目录 [catalog.json](catalog.json)。

### 2.1 绘画插画与速写板书（5 式）→ [sketch-and-illustration.md](sketch-and-illustration.md)

| 北冥编号 | 风格名 | 核心媒介特征 | 推荐路线与执行面 | 建议帧率 / 节拍 | 素材边界 |
|---|---|---|---|---|---|
| `bm/colored-pencil-cutaway` | [彩铅科普插画](sketch-and-illustration.md#colored-pencil-cutaway) | 3D 剖面重绘为纸齿四层彩铅 + 铅笔圆圈放大镜 | A / C · WebGL2 + 2D | 24 fps · 轮廓一拍二 | 纯代码 |
| `bm/dotgrid-sketchnote` | [视觉笔记](sketch-and-illustration.md#dotgrid-sketchnote) | 点阵纸三工具（针管笔/三阶灰/唯一黄）随笔运镜终成海报 | C · Canvas 2D / 离屏 | 24 fps · 线一拍二 | 纯代码 |
| `bm/curve-stick-figure` | [火柴人讲解](sketch-and-illustration.md#curve-stick-figure) | 暖纸等粗曲线小人 + 切线连续牵手 + 单一红橙脉冲 | C · Canvas 2D / 离屏 | 60 fps · 一拍一 | 纯代码 |
| `bm/stylus-offset-sketch` | [平板速写讲解](sketch-and-illustration.md#stylus-offset-sketch) | 奶白画布纸齿铅笔线 + 错位叠乘色块 + 双指手势运镜 | C · Canvas 2D / WebGL2 | 24 fps · 不沸腾 | 纯代码 |
| `bm/tri-ink-marker` | [马克笔白纸速写](sketch-and-illustration.md#tri-ink-marker) | 哑光白纸一页一题 + 墨密度透射 + 黑建/蓝已知/红未知 | C · Canvas 2D / 离屏 | 24 fps · 线一拍二 | 纯代码 |

### 2.2 传统工艺、印刷版画与平面排版（7 式）→ [print-craft-and-flat.md](print-craft-and-flat.md)

| 北冥编号 | 风格名 | 核心媒介特征 | 推荐路线与执行面 | 建议帧率 / 节拍 | 素材边界 |
|---|---|---|---|---|---|
| `bm/goldleaf-miniature` | [金箔彩绘](print-craft-and-flat.md#goldleaf-miniature) | 矿物平涂 + 铅白点线 + 方片真金箔独立受光闪耀 | C · Canvas 2D + WebGL2 | 30 fps · 一拍一 | 纯代码 |
| `bm/halftone-pop-wall` | [波普艺术](print-craft-and-flat.md#halftone-pop-wall) | 纸面 45° 粗网点 + 红黄蓝三版错位 + 整墙盖章翻色 | C · Canvas 2D + WebGL2 | 24 fps · 踩拍盖印 | 纯代码 |
| `bm/cutout-etching-collage` | [复古版画拼贴](print-craft-and-flat.md#cutout-etching-collage) | 撕边彩纸 + 毛白边剪片定格 + 纸厚双影 + 铜版数据刻线 | C · Canvas 2D + 离线烘焙 | 24 fps · 纸片一拍二 | CC0/公有领域图源 |
| `bm/bauhaus-area-grid` | [包豪斯几何](print-craft-and-flat.md#bauhaus-area-grid) | 浅哑光纸六职责平涂 + 真实面积几何 + 可伸缩构造网格 | C · Canvas 2D / 离屏 | 30 fps · 一拍一 | 纯代码 |
| `bm/log-scale-voyage` | [扁平尺度漫游](print-craft-and-flat.md#log-scale-voyage) | 深夜蓝硬边双阶平涂 + 镜头眼向导 + 对数跨量级尺度标尺 | C · Canvas 2D / SVG | 24 fps · 一拍一 | 纯代码 |
| `bm/mincho-flash-cut` | [文字闪切](print-craft-and-flat.md#mincho-flash-cut) | 短帧明朝巨字瞬闪卡 + 红黑白三色 + 符号建筑 + 剪影甩头 | C · Canvas 2D / 离屏 | 30 fps · 强拍快切 | 需角色原画（AI 须标 D11） |
| `bm/sunset-silhouette-beat` | [剪影律动](print-craft-and-flat.md#sunset-silhouette-beat) | 饱和日落水光纯黑侧影踩拍换姿 + 高潮定格唯天色沉降 | C / A · Canvas 2D + WebGL2 | 30 fps · 踩拍定姿 | 纯代码 |

### 2.3 线稿图解与工程示意（5 式）→ [technical-diagrams.md](technical-diagrams.md)

| 北冥编号 | 风格名 | 核心媒介特征 | 推荐路线与执行面 | 建议帧率 / 节拍 | 素材边界 |
|---|---|---|---|---|---|
| `bm/cad-cutaway-lines` | [线稿剖面图解](technical-diagrams.md#cad-cutaway-lines) | 毫米级 3D 实时转三级墨线 + 亚像素短快门抗闪 + 单色通路 | A / C · WebGL2（Three.js） | 24 fps · 一拍一 | 纯代码 |
| `bm/system-coded-mech` | [分色机械图解](technical-diagrams.md#system-coded-mech) | 真齿比 3D 机械 + 系统功能分色 + 自身深色描边 + 球波染色 | A / C · WebGL2（Three.js） | 24 fps · 主时钟变速 | 纯代码 |
| `bm/ortho-assembly-guide` | [说明书插画](technical-diagrams.md#ortho-assembly-guide) | 45° 正交真等距纯线白件 + 安全黄标新件 + 图形步骤符号 | C · Canvas 2D / 离屏 | 30 fps · 一拍一 | 纯代码 |
| `bm/flatbed-pen-plotter` | [笔式绘图仪](technical-diagrams.md#flatbed-pen-plotter) | 实体机台单线排线真笔速 + 笔架换笔 + 节拍跳剪延时 | A / C · WebGL2（Three.js） | 30 fps · 真速跳剪 | 纯代码（实测地形需注源） |
| `bm/cutaway-factory-flow` | [流水线图解](technical-diagrams.md#cutaway-factory-flow) | 正立面剖壳工厂 + 管道颜色即图例 + 工位铭牌到站开工 | C · Canvas 2D / SVG | 24 fps · 传送带恒动 | 纯代码 |

### 2.4 卡通分格与胶片暗房（4 式）→ [cartoon-and-film.md](cartoon-and-film.md)

| 北冥编号 | 风格名 | 核心媒介特征 | 推荐路线与执行面 | 建议帧率 / 节拍 | 素材边界 |
|---|---|---|---|---|---|
| `bm/paper-puppet-chronicle` | [搞笑历史卡通](cartoon-and-film.md#paper-puppet-chronicle) | 印刷古地图 + 分脚钉纸偶 + 实体剪贴补丁 + 漫画页运镜 | C · Canvas 2D + 离线抠件 | 24 fps · 纸偶一拍二 | 需纸偶原画（AI 须标 D11）+ 合规地图 |
| `bm/mono-screentone-manga` | [黑白漫画分格](cartoon-and-film.md#mono-screentone-manga) | 零灰阶 45° 网点 + 分格墨入剪辑 + 唯一专色 + 沸腾砸字 | C · Canvas 2D + 网点预处理 | 24/30 fps · 效果沸腾 | 需分格原画（AI 须标 D11） |
| `bm/direct-film-etch` | [胶片直刻](cartoon-and-film.md#direct-film-etch) | 黑乳剂钢针手刻热点 + 排线代亮面 + 透明染液透光晕 | C · Canvas 2D + WebGL2 | 30 fps · 一拍二 15 张/秒 | 纯代码 |
| `bm/darkroom-double-exp` | [双重曝光](cartoon-and-film.md#darkroom-double-exp) | 活态脊线形变剪影窗口 + 双速视差黑白照片 + 暖灯与内外套准 | A / C · WebGL2 片元合成 | 24/30 fps · 一拍一 | CC0/公有领域影像与剪影 |

### 2.5 屏幕像素与发光线条（6 式）→ [screen-and-luminous.md](screen-and-luminous.md)

| 北冥编号 | 风格名 | 核心媒介特征 | 推荐路线与执行面 | 建议帧率 / 节拍 | 素材边界 |
|---|---|---|---|---|---|
| `bm/formula-grid-sheet` | [表格动画](screen-and-luminous.md#formula-grid-sheet) | 通用手绘表格窗口 + 宽单元格像素 + 条件格式波纹与整格飞排 | C · Canvas 2D / 离屏 | 24 fps · 离散格跳 | 纯代码 |
| `bm/bilevel-dither-3d` | [1-bit 点阵](screen-and-luminous.md#bilevel-dither-3d) | 半分整数倍严格双色 3D + 物体锚定 Bayer/误差扩散/半调切换 | A / C · WebGL2（Three.js） | 30 fps · 无损单编 | 纯代码 |
| `bm/conserved-bokeh-swarm` | [萤火光点](screen-and-luminous.md#conserved-bokeh-swarm) | 守恒粒子池 + 五级散景金字塔 + 180° 光轨 + 零硬切流变 | C / A · WebGL2 / Python | 60 fps · 一拍一 | 纯代码 |
| `bm/vector-flow-chart` | [流场风线](screen-and-luminous.md#vector-flow-chart) | 暖纸航海底图 + 世界锚定 LOD 流线 + 流速彗星笔划与阈值暖阶 | C / A · WebGL2 + 2D | 30 fps · 永动连续 | 公开气象/高程数据 + 合规地图 |
| `bm/phosphor-scope-math` | [示波器数学](screen-and-luminous.md#phosphor-scope-math) | 矢量磷绿电子束 + 5 倍缩放标尺 + 实算同步读数 + 琥珀游标 | C · 矢量 + 多级辉光合成 | 24/30 fps · 子帧余晖 | 纯代码 |
| `bm/wet-street-neon` | [霓虹灯管](screen-and-luminous.md#wet-street-neon) | 圆柱玻璃截面着色 + 真实气体色 + 电路硬切单管角色 + 雨街水洼 | C / A · Canvas 2D + WebGL2 | 30 fps · 踩拍电路切 | 纯代码 |

### 2.6 立体微缩、仪器实证与数据地图（6 式）→ [spatial-and-instruments.md](spatial-and-instruments.md)

| 北冥编号 | 风格名 | 核心媒介特征 | 推荐路线与执行面 | 建议帧率 / 节拍 | 素材边界 |
|---|---|---|---|---|---|
| `bm/wax-crayon-diorama` | [蜡笔立体世界](spatial-and-instruments.md#wax-crayon-diorama) | 3D 场景隐式追踪轮廓重绘为静止纸面蜡笔 + 第一人称视线 | A / C · WebGL2 + 2D | 24 fps · 一拍二 12 张/秒 | 纯代码 |
| `bm/dual-energy-xray` | [安检 X 光](spatial-and-instruments.md#dual-energy-xray) | 双面加色路径厚度 + 四材原子序数伪彩 + 扫描幕与 3D CT | A / C · WebGL2（Three.js） | 30 fps · 一拍一 | 纯代码（法规须注源） |
| `bm/radar-sweep-doc` | [雷达扫描纪录片](spatial-and-instruments.md#radar-sweep-doc) | 纯黑未见底 + 解析扫描光面与衰减回波 + 冷边光 + 扫描擦字 | A / C · WebGL2（Three.js） | 24 fps · 脉冲推进 | 纯代码（数据须注源） |
| `bm/radiometric-thermal` | [热成像](spatial-and-instruments.md#radiometric-thermal) | 可见光/温度双通道 + 发射率天空反射 + 传感器降采噪声与铁红标 | A / C · WebGL2（Three.js） | 30 fps · 读数 6 Hz | 纯代码 |
| `bm/relief-data-atlas` | [立体地图解说](spatial-and-instruments.md#relief-data-atlas) | 真实高程 ×3 浮雕 + 烘焙低阳影 + 水深海域 + 辉光数据与地层切面 | A / C · WebGL2（Three.js） | 24 fps · 对数流畅 | 公开高程/CC BY 影像 + 合规地图 |
| `bm/flocked-agent-board` | [小人模拟实验](spatial-and-instruments.md#flocked-agent-board) | 暖纸实验板 + 实例化哑光植绒小偶 + 确定性仿真排入板面直方图 | A / C · WebGL2（Three.js） | 24 fps · 步距跳跃 | 纯代码 |

---

## 3. 北冥工程落点与共性能力盘点

- **立即可用的仓库模块**【仓库实证】：
  - 时间与节拍：`engine/core/clock.js`、`engine/core/tempo.js`、`engine/core/math.js`、`engine/core/noise.js`、`engine/production/timeline.js`
  - 绘图、距离场与字骨：`engine/paint/canvas.js`、`engine/paint/curve.js`、`engine/paint/ink.js`、`engine/paint/affine.js`、`engine/paint/light.js`、`engine/form/sdf.js`、`engine/overlay/skeleton.js`、`engine/overlay/text.js`、`engine/overlay/cjk.js`
  - 后期与离屏渲染：`engine/look/ids.js`、`engine/look/ink.js`、`engine/look/bloom.js`、`engine/look/grade.js`、`engine/offscreen/c2d.mjs`、`engine/render/lib/yuv.mjs`
  - 声音与拟音：`engine/audio/cues.py`、`engine/audio/cuecheck.py`、`engine/audio/director.py`、`engine/audio/foley.py`、`engine/audio/procedural.py`、`engine/audio/ambience.py`、`engine/audio/sampler.py`、`engine/audio/mixing.py`
- **值得优先沉淀为共享 `engine/` 层的共性【待实现】能力**（33 式各分册对应的 `craft-style-*` 技术卡已外置至独立风格卡目录（经 `--cards-dir` / `BEIMING_STYLE_CARDS_DIR` 加载）并升至 `reproduced`，含 `data` 求值、`comp` 合成/像素滤镜与自测，见 [技术卡目录](../../../../beiming/cards/README.md)；进一步向共享 WebGL2 / 二维着色器基座下沉的共性方向如下）：
  1. 物体空间/参考相机锚定着色器基座（同时服务彩铅科普、1-bit 点阵、流场风线、蜡笔立体世界）；
  2. 纸面/实体套印与密度透射合成器（同时服务视觉笔记、平板速写、马克笔、波普艺术、流水线图解）；
  3. 屏幕像素保底宽与多样本短快门亚像素抗闪烁线稿管线（同时服务线稿剖面、分色机械、雷达扫描、立体地图）。
- **自动化验证**：`node --test tests/style/assimilated-styles.test.mjs` 校验 33 式目录完整、锚点有效、引用的 `engine/` 路径真实存在，以及全目录零上游标识/品牌名/色值常量/本机路径泄露。

---

## 出处与许可

本目录（`routes/directing/craft/styles/`，含本页、六篇分册与 `catalog.json`）的 33 式风格媒介物理规律与制作方法论，来自离线考察外部开源风格体系 `$甲-v2` 后的净室独立撰写，未引入任何上游源码、文档原文、提示词、目录编号、色值常量、角色设定、字体、音效、成片或静帧素材。完整上游版本、非商用文档许可边界与登记记录见 [SOURCES.md](../../SOURCES.md) 与根目录 [THIRD-PARTY.md](../../../../THIRD-PARTY.md#13-做法参考没有搬代码)。
