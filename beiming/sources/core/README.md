# sources/core/：核心帧源

照帧源接口契约（`beiming/kernel/contracts/source/`）出帧的路径追踪帧源。渲染器是 [path/](path/README.md) 里的内核 `core-render`；宿主是 node 这一侧的 `source.mjs`：每个帧源在第一次请求场景包时启动一个 `core-render serve`，后续镜头与帧依次复用它的显卡设备、着色器管线和几何加速结构，每帧元数据直接读场景包算。只进看板、不出成片。

| 文件 | 管什么 |
|---|---|
| `caps.mjs` | 能力声明 `caps(version)`，纯数据，默认值都在这里（草稿档 24 个样本、缩放 0.5） |
| `source.mjs` | `startSource({ bin })` → `{ caps, open, stop }`，会话的 `manifest`、`render`、`query`、`close`；`planRender` 是一次 `render` 的计划（纯函数）；`derivePack` 写只画部分实体的派生包；`serveRenderer` 起一个常驻的渲染程序，帧源之外直接发作业（考题的标准答案、宿主判分用） |
| `intersect.mjs` | 穿插查询：照 Blender 帧源 `query.py` 的 penetration 在双精度里算场景包网格之间的穿插深度 |
| `probe.mjs` | 一致性探针：把校准场景写成场景包，经帧源接口出层，七项读数交给 `beiming/kernel/conformance/suite.mjs` 的 `evaluateSourceConformance` 判 |
| `source.test.mjs` | 能力声明、成片档被拒、开着快门出帧与 motion 层、元数据与层引用过契约、从 Blender 导出的场景包、探针七项 |
| `node-caps.json`、`node-caps.test.mjs` | 材质节点能力表：每种节点支持不支持、选项与输入、编成哪个着色器函数；测试核实际工程里出现过的节点类型都登记了。见下面「材质节点图」 |
| `path/`、`shaders/`、`chassis/` | 内核源码、照 Cycles 移植的着色器、渲染底盘（构建、第 2 级、回归、冻结、场景包写出器） |

## 怎么用

```js
import { startSource } from './beiming/sources/core/source.mjs';
const src = await startSource();            // 渲染程序：bin 参数 → 环境变量 BEIMING_CORE_RENDER → chassis/build.mjs 现编（要 cargo）；maxWallMs 见「作业准入与预算」
const s = await src.open(input, { lock: null, tier: 'draft', workspace, filmDir });
s.manifest();                               // { frames, entities: [{ id, name, class }] }，编号照场景包实例表
const { meta, layers } = await s.render(0, { samples: 64, scale: 1 }, ['meta', 'color', 'depth', 'objectId', 'normal']);
await s.query(0, { kind: 'bbox3d', of: ['kit.*'] });
await s.close(); await src.stop();
```

- 出片链：`beiming/api/pipeline.mjs` 的帧源池按镜头条目的 `source: core` 起这个帧源，渲染程序只用编好的那份（`findRenderer()`：环境变量 `BEIMING_CORE_RENDER`，再没有就取 `chassis/build.mjs` 按这份内核源码编好、放在 `out/chassis/bin/` 下的那份），都没有报 `env.missing-tool`，作业里不现编。只开草稿档（看板用）；终渲档照下面「拒绝的请求」一表在 `open` 时拒，错误码不变。核对：`beiming/api/core-source.test.mjs`（一个场景包经队列里的作业出一帧，和直接调 `core-render render-pack` 出的颜色层、编号层逐字节相同；设 `BEIMING_CHASSIS_E2E=1` 又有编好的程序才跑）。
- 镜头条目：`source: core`、`host: offscreen`、`mode: build-script`，`entry` 是场景包（`scene-pack/0.1`）的目录或它的 `pack.json`，相对片子描述所在的目录。场景包第 f 帧就是镜头局部第 f 帧，包的帧数要不少于镜头的 `out − in`。片子描述里怎么写一个镜头用了场景包，帧源接口契约没定（第 6 节），这是这里的写法。
- 装载之前的判定（宿主、作者模式、锁、卡、资产、叠加层）与 three 帧源共用 `../three/plan.mjs` 的 `planOpen`；卡、资产、叠加层这个帧源都没接，带着来报 `contract.unsupported-input`。
- 层写在 `env.workspace/r<会话内序号>-f<帧号>/` 下，文件名与格式见 [path/README.md](path/README.md)「读场景包」；同目录另有一张 `preview.png`。
- 尺寸是镜头输入的 `output.size` 乘生效的缩放再四舍五入；采样数、缩放的取值次序：这次调用 → 镜头条目的 `tiers` → 能力声明。
- 高光的能量补偿：场景包一律开（多重散射 GGX，Blender 原理化 BSDF 的默认分布），内核读场景包时写进场景设置（`path/src/pack.rs` 的 `world_at`），帧源与命令行都一样；预设 `path/presets/cinematic.json` 自己的 `energyCompensation: 0` 只对场景脚本那一路。请求或命令行的 `--override` 在它之后合并，要单次散射时照旧能改回 0。开之前粗糙高光比 Cycles 暗：方块实渲对照粗糙度 1.0 的金属暗 54%、0.5 的暗 11%，平涂漫反射的颜色暗 0.7%（电介质高光那一层的反照率跟着分布变），开了之后都在万分之几以内（`../blender/core-parity.test.mjs`）。

## 出了哪些通道，没出哪些

| 通道 | 出没出 | 说明 |
|---|---|---|
| `color` | 出 | R、G、B、A，场景线性，不降噪的样本均值，RGB 已预乘 A |
| `depth`、`objectId`、`normal` | 出 | 取辅助样本（sub = 0、针孔、像素中心，每像素一个），不做平均；`objectId` 的层引用只带 `id`，覆盖率在同目录的 `objectId.coverage.f32`（帧源接口契约 3.3「带覆盖率的 objectId 怎么装进文件」待定，层引用没有放第二个文件的格子） |
| `denoiseAlbedo`、`denoiseNormal` | 出 | 法线照 Cycles 降噪特征的相机空间；反照率照 Cycles 取相机首次命中处漫反射类闭包的反照率之和（不跟反射、不按粗糙度加权；带清漆或透射的材质还是上游口径的底色） |
| `diffuseDirect`、`diffuseIndirect`、`glossyDirect`、`glossyIndirect`、`transmissionDirect`、`transmissionIndirect`、`emission`、`environment` | 出 | 输出通道契约 3.1 的八个光路通道（R、G、B，f32），口径照 Cycles 同名渲染层；`render` 要了其中任意一个时才传 `lightPaths: true`（对应 `render-pack --light-paths`）让内核写出，细节见 [path/README.md](path/README.md)「读场景包」 |
| `motion` | 出 | 像素每帧（原点左上、y 向下），取辅助样本的命中点，宿主一侧用双精度算：快门角为 0 是下一帧的屏幕位置减这一帧的（输出通道契约 5.6；最后一帧向后差分，只有一帧的包全 0），开着快门是快门关上那一刻的减打开那一刻的、除以快门角 ÷ 360，两个时刻的矩阵照颜色样本的快门插值。网格逐帧变形的（场景包网格的变形表）跟着命中三角形的顶点走。解析对拍见 [path/README.md](path/README.md)「读场景包」。拓扑会变的动态网格（场景包的 `dynamic`，写法待定）没接 |
| `lightgroup:*` | 内核出，帧源还不交 | `core-render render-pack --passes` 按场景包灯清单首次出现次序（场景包写了 `world.group` 时世界的组排在最后，与灯同名就并进那一组）写出 `lightgroup-<名>.f32`（R、G、B，文件名冒号换连字符）并记入 `passes.json`，见 [path/README.md](path/README.md)「读场景包」。帧源一侧的 `caps.mjs` 仍声明 `'lightgroup:*': false`，`render` 要了照旧报 `contract.unsupported-output` |

## 材质节点图

内核能把一个材质的节点图编成着色代码（`path/src/nodegraph.rs`），按材质号在材质求值时调它，改出底色、金属度、粗糙度、高光等级、各向异性、各向异性旋转、法线与切线。节点的数学照 Cycles 移植在 `shaders/svm.wgsl`，每个函数进函数级比对（`fncheck/`，标准答案是 Cycles 的真函数）。

- **现在接到哪**：场景包材质上的可选字段 `graph`（场景包契约 3.5「节点图」），读入时解析，建场景时编译。Blender 导出器（`../blender/export_pack.py`）照这张能力表把材质节点树写成 `graph`，「倒角加勾线」那条固定链照旧写图案节点（[说明](../blender/README.md#场景包导出材质)）。没有节点图的场景包编出的内核里没有这段代码，渲染结果与加这项功能之前逐字节相同。图案节点（契约里已有的四种）照旧走原来的路；一个材质两样都带时读入就报 `contract.unsupported-input`。
- **能力表** `node-caps.json`：编译器只认这张表。`supported` 的节点照表里的 `emit` 编；`unsupported` 的节点、选项里列为不支持的取值、还不能接节点的输出，编译时报 `contract.unsupported-input`，说明里写材质名与节点的 `id`；表里没有的节点类型报 `contract.unknown-node`。不会退回默认材质接着渲。
- **已支持**：`math`（17 种运算）、`map_range`（浮点；线性、平滑阶梯、更平滑阶梯）、`mix`（MixRGB 的 MIX）、`mix_float`、`mix_vector`、`mix_color`（新版 Mix 的浮点、向量（系数一个数）、颜色（MIX），能力表按 `blenderDataType` 分三项登记；颜色那种与 MixRGB 调同一个函数，MixRGB 总夹系数）、`separate_xyz`、`combine_xyz`、`layer_weight`（Fresnel 与 Facing，Blend 与 Normal 输入都接）、`geometry`（只有 Normal 输出：着色法线）、`tangent`（径向 X、Y、Z 三轴，生成坐标由导出器按网格纹理空间从物体坐标补 Mapping 接入；UV 贴图登记为不支持）、`wave_texture`（条纹与圆环的全部方向、正弦锯齿三角三种波形、扭曲，Fac 与 Color 输出；扭曲的细节照 Cycles 不封顶，这里只收不超过 31 的常数）、`voronoi_texture`（3D、F1，欧氏、曼哈顿、切比雪夫三种距离，带分形细节与归一，距离、颜色、位置三个输出；闵可夫斯基、F2、平滑 F1、到边距离、球半径与 1D、2D、4D 登记为不支持）、`ambient_occlusion`、`bevel`；`texture_coordinate`（只有 Object 输出）、`mapping`（POINT）、`noise_texture`（3D、fBM，Fac 输出）、`rgb_ramp`（线性、RGB、两个色标）、`vector_math`（乘、长度）、`camera`（View Distance）、`bump`（Normal 输入不接，滤波宽度只收常数）。
- **只收常数的输入**：能力表里输入的定义写成 `{ "type": …, "constantOnly": 原因 }` 时，这个输入接线就报 `contract.unsupported-input`（凹凸的滤波宽度）；再带 `max` 时常数大于它同样报，带 `min` 时常数小于它报 `contract.bad-value`（标了 `legacyBelowMin` 的输入如波纹扭曲的细节，导出器照下限拒、核心读旧场景包不拒且着色器照旧版至少算一层）。编译器与 Blender 导出器都只从这里读这条规则。
- **世界坐标的法线输入**：写成 `{ "type": "vector", "worldNormal": 说明 }` 的输入（层权重的 Normal）收北冥世界坐标里的法线，导出器照这一条换坐标系、没接线时接几何节点的着色法线。
- **凹凸与坐标**：凹凸照 Cycles 建图的做法把高度在着色点与偏一点的两处各求一遍，偏多少是坐标对屏幕的偏导乘滤波宽度。偏导用光线锥在命中处的宽度当 Cycles 的紧凑微分，沿几何法线展开；相机光线的张角照 Cycles 逐像素取（这个方向往右、往上各挪一个像素格的方向差，`integrator.wgsl` 的 `main`）。凹凸让法线偏转的幅度实测仍比 Cycles 大约 8%（画面中心也是，不来自张角），原因还没查到。物体坐标用放置三角形的实例记录的逆变换。摊平成世界空间三角形的实例没有实例记录：发光材质在建场景时摊平，软件求交在渲染前把全部实例摊平。这两种情形下，用了物体坐标的图落在矩阵不是单位阵的实例上时报 `contract.unsupported-input`（前一种建场景时报，后一种渲染前报），不悄悄算成世界坐标。开快门时每个时刻的场景照那一刻插值后的实例矩阵建，这两条检查对每个时刻各做一遍；硬件求交下每个时刻用那一刻的实例记录，物体坐标跟着快门里移动的实例走。
- **登记为不支持**（实际工程里出现过、还没做的，与没出现过、场景包也没有对应数据的）：见能力表里各项的 `reason`。
- **确定性**：同一张图编出的文本逐字节相同，与节点在数组里的次序、`id` 的名字无关；函数体相同的材质共用一个函数。
- **上限**：编译不靠调用栈的深度（显式的栈），一个材质的节点图最多 256 个节点、最长连线链 64 个节点、编出的代码 64 KiB（能力表的 `limits`），超过报 `contract.unsupported-input` 并写明材质。

## 景深

- 场景包的相机表带 `focusDist`、`fstop` 两列时（场景包契约 5.11），颜色层与跟着它累加的通道带薄透镜景深；不带这两列就是针孔。辅助层（`depth`、`objectId`、`normal`）照时间键契约恒取针孔。
- 口径照 Cycles（Blender v5.2.3）：镜头半径 = 焦距 ÷ (2 × f 值)，焦距 = `sensorHeight` ÷ (2 tan(`fovY` ÷ 2))；对焦距离沿视线量，对焦面垂直于视线；镜头上的点均匀取在圆盘上。出处写在 `path/src/lib.rs` 的 `prepare_with_seed` 与 `path/shaders/integrator.wgsl` 的 `main` 的注释里。`sensorHeight` 指画面这个宽高比实际用到的传感器高度（Blender 相机横向适配时是传感器宽度 ÷ 宽高比），由导出器换好。
- 和 Cycles 不一样的一处：镜头上的两个随机数映到圆盘用的是上游的极坐标式，Cycles 用同心圆映射。分布相同，收敛后的画面一样，逐个样本的噪点不同。
- 还不支持：非圆的光圈（Cycles 的光圈叶片数与叶片转角）、变形镜头的椭圆光斑（Cycles 的光圈比）、焦距或光圈在一帧之内变化。场景包契约也没有这几样的字段。
- 核对：`chassis/dof.test.mjs`（要编好的渲染程序与显卡）拿黑底上的小亮点量弥散圆直径，对薄透镜公式；对焦平面上的亮点方差不增加（保持锐利）；把传感器高度错当成宽度的负对照必须对不上。苹果 M5 Pro（Metal）上的读数：公式值 24.186 像素，亮点在对焦平面后面量得 24.178 ± 0.013（x）、24.193 ± 0.013（y），在前面量得 24.194 ± 0.012、24.186 ± 0.011。

## 运动模糊

生效的快门照帧源接口契约 5.9 的次序取（这次调用 → 锁文件 → 镜头条目），快门角大于 0 时交给内核（`core-render` 的 `shutterAngle`、`shutterSamples`）。快门位置（时间键契约 5.5）照同一条取：这次调用的 `shutter.position`，镜头条目的 `shutter.position`，都没写是从帧起点打开（`start`）；不是 `start` 时交给内核（`shutterPosition`）。

- 内核支持：刚体（实例矩阵）的平移、旋转、缩放与相机的运动（含快门里变焦，照 Cycles 的透视运动），网格逐帧变形（场景包网格的变形表，场景包契约 5.13），可以和景深同时开；窗口里的状态取场景包每帧状态表相邻两行，矩阵照 Cycles 变换分解后插值（旋转沿圆弧，不是矩阵逐项线性插值），变形网格的顶点线性插值。不开快门时画面与加这个功能之前逐字节相同。做法、口径、出处与和 Cycles 不一样的地方见 [path/README.md](path/README.md)「读场景包」的「运动模糊」一条。
- 子帧采样数（快门窗口里取几个时刻）：这次调用、锁文件、镜头条目都没写时，内核每个颜色样本取一个时刻（原生运动模糊，同 Cycles 逐样本取时刻；帧源接口契约第 6 节「原生运动模糊的帧源默认的子帧采样数」待定，这是这个帧源的取法），写了就照写的取，不能比每像素采样数多（内核每个时刻至少要一个颜色样本，多了报错，见下表）。经服务端签锁出片时，开了快门的镜头要写 `shutter.samples`：锁生成器要从镜头条目或能力声明取到这个数，能力声明里没有（和别的帧源一样，签锁的资料里不带 `motionBlur.samples`）。
- 窗口要读场景包之外的状态时报 `usage.bad-argument`：快门从帧起点打开、以帧起点为中心时场景包的最后一帧没有下一行可插值，以帧起点为中心、在帧起点关上时第 0 帧没有上一行（也伸到了镜头之前，时间键契约 5.5；出片链渲镜头第一帧时自己把窗口截到镜头之内再请求，碰不到这一条）。要出镜头的最后一帧，场景包多导出一帧。
- 还不支持：拓扑会变的动态网格（场景包的 `dynamic`）；卷帘快门与自定义曝光曲线；灯在快门里的移动。
- 核对：`chassis/shutter.test.mjs`（颜色）、`chassis/motion.test.mjs`（motion 层），要编好的渲染程序与显卡；`source.test.mjs` 查帧源交给内核的快门与直接调渲染程序出的逐字节相同。量法与读数在 `path/README.md` 的同一条里。

## 拒绝的请求

| 请求 | 错误码 |
|---|---|
| `open` 时 `env.tier` 是 `final` | `contract.unsupported-mode`，信息「核心帧源还没过门：只进看板、不出成片」 |
| 开着快门渲场景包的最后一帧（快门从帧起点打开、以帧起点为中心），或第 0 帧（以帧起点为中心、在帧起点关上） | `usage.bad-argument`：没有下一行、上一行可插值（第 0 帧的窗口也伸到了镜头之前），见「运动模糊」 |
| 快门位置不是 `start`、`center`、`end` 之一 | `usage.bad-argument` |
| 开着快门、子帧采样数比每像素采样数多 | `contract.unsupported-option`：内核每个时刻至少要一个颜色样本，交不出这么多时刻，不换一个数出帧 |
| 快门角 0 配多个子帧 | `contract.shutter-conflict` |
| 要了 `lightgroup:<名>` | `contract.unsupported-output` |
| 场景查询 `anchor`、`contact` | `contract.unsupported-query`：场景包里没有锚点，网格之间的接触没算 |
| 场景包读不对 | 内核报的码（`contract.bad-value` 等），见 path/README.md |

成片档的拒绝与帧源契约的 F25 冲突：F25 不看档位，宿主与作者模式都声明过时 `open` 就该成功；错误码表里 `contract.unsupported-mode` 也只指宿主或作者模式。所以帧源核对记录里只记 draft 档的 `open`，这一条待契约改（给只进看板的帧源留出 `final` 的例外，或者登记专用码）。

## 作业准入与预算

经服务端提交的渲染作业，要渲的镜头里有 `source: core` 的（草稿档；终渲档照上表在 `open` 时拒），请求体要带 `budget: { maxTriangles, spp, maxWallMs }`，入队之前由 `admitBudget` 判，不过就不进队列：

| 不过的情形 | 错误码 |
|---|---|
| 没带 `budget`、少一项或多一项、值不是正整数（`maxWallMs` 不超过 2³¹−1） | `usage.budget-required` |
| 声明的 `spp` 超过这一档的上限 `SPP_MAX`（草稿档是终稿档的默认采样数 64） | `contract.over-budget` |
| 声明的 `maxWallMs` 超过这一档的上限 `WALL_MAX`（草稿档 10 分钟：核心作业不被终渲抢占，这个数就是终渲最多被一个核心作业挡住的时间；渲不完的拆成几个作业排队） | `contract.over-budget` |
| 镜头生效的每像素采样数（取值次序同 `planRender`）超过声明的 `spp` | `contract.over-budget` |
| 场景包在要渲的某一帧上画出来的三角形数（同一个包一次 `core-render pack-info --frames a,b,c`，取对应帧的 `triangles`）超过 `maxTriangles` | `contract.over-budget` |
| 一次准入里全部 `pack-info` 加起来超过 `ADMIT_MS`（5 秒：准入在 HTTP 处理里同步跑，这就是一次提交最多挡住服务端多久；`pack-info` 只读清单与网格计数、不碰显卡，小包几毫秒） | `contract.over-budget` |

草稿档的核验作业（`verify`）片子里有核心镜头时也进 `core` 道，但不要求声明预算、不过上表的准入：墙钟取这一档的上限 `WALL_MAX`，由服务端填进作业记录。终渲档的核验作业片子里有核心镜头时，在入队之前就拒（`contract.unsupported-mode`），不进 `core` 道：这一档没有墙钟上限，进了不被抢占的 `core` 道就可能没有时限地挡住同卡的终渲（[调度器的道](../../jobs/DETAILS.md#调度器的道)）。

作业跑起来以后，帧源把 `pack-info` 与 `render-pack` 请求串行发给同一个 `serve`。进程由 `beiming/jobs` 的看门狗登记为受管进程树。坏包只让本次请求失败；进程意外退出后，下次请求在作业剩余预算内重启。出片链起帧源时带上作业声明的 `maxWallMs`（`startSource({ bin, maxWallMs })`，从起帧源算起），到点先 SIGTERM、过 150 ms 宽限 SIGKILL 整棵进程树，报 `timeout.budget`；只杀这个作业名下的进程，同一块卡上别的作业不受影响。显卡租约由作业拿：走调度器的 `core` 道（[调度器的道](../../jobs/DETAILS.md#调度器的道)），同一块卡上同时只跑一个核心作业，第二个排队，前一个被杀、还了租约才开跑。`source.test.mjs` 用挂起的常驻进程核对超时后根进程与孙进程均退出，再从新作业出帧。

`usage.budget-required`、`contract.over-budget`、`timeout.budget` 已登记进错误码表（`errors.json`），由帧源接口契约 5.15 点名（两份契约因此升到 `0.2.0-draft`）：服务端的失败信封、诊断和作业结论里报的就是码本身。同一节还登记了 `env.lib-mismatch`（本机动态库的 sha256 和钉住的不同）：核心渲染程序链接 OIDN 的构建档在库对不上时报它（`chassis/build.mjs` 的 `verifyOidnLibs`）。

## 元数据

- `source.renderer` 是 `core`，`host` 是 `offscreen`，`version` 是内核源码的内容摘要（`chassis/build.mjs` 的 `sourceKey`，编好的程序按它命名）。服务端签的锁（`api/runtime.mjs` 的 `lockContext`）里 `sources.core.version` 记的就是这个摘要，`scenePacks` 记每个核心镜头的场景包哈希（场景包契约 5.7；镜头写了 `renderer` 时取它的 `entry`，包里有符号链接就不签，报 `env.lock-required`），带这份锁 `open` 照常。帧源契约 3.4 的表里 core 的 `version` 写的是锁文件锁定的提交号，和这个摘要不是一种东西，待契约定用哪一个。
- 相机：`world` 是场景包相机表的 `mat16`，`proj` 照每帧元数据契约 5.1 从 `fovY`、清单的 `near`、`far` 和输出尺寸算；相机表带景深两列时带 `focusDist`、`fstop`、`sensorHeightM`。
- 实体：这一帧画出来的实体（实例矩阵左上 3×3 行列式不为 0）逐顶点投影（带变形表的网格取变形表这一帧的顶点，和内核画的同一份；场景查询也是），算 `bbox2d`、`bbox3d`、`pxArea`、`depth`（算式与页面宿主共用 `../../host/page/measure.js`，同样不做近裁剪面的裁剪：跨到相机后面的实体 `bbox2d` 不对）。
- 角色与可见比例：镜头条目 `roles` 点名的实体（`hero`、`mustSee`）带 `role`。出了像素的帧上给它们算 `visible`（每帧元数据契约 5.3）：合渲的编号层里它（和名字以它加 `.` 开头的实体）占的像素数，除以只画它的派生包（`derivePack`：别的实例行左上 3×3 写 0，见场景包契约 5.4）渲出来占的，两遍都是四分之一分辨率、每像素 1 个样本；每个有角色的实体多渲一遍。只要元数据的帧、没有角色的实体写 `null`。
- 穿插查询 `intersect`：照这一帧的实例矩阵（与变形表）把网格摆到世界坐标，局部坐标逐位相同的顶点焊成一个，判闭不闭合；一方表面上的采样点（顶点、三角形重心、交线上的点）落在另一方闭合网格的严格内部时，到对方表面的最远距离就是穿插深度，超过 `tol` 的每对实体报一项（`{ a, b, value, unit: 'm', at }`），口径同 Blender 帧源。`against` 写了只和它比。
- `lights`、`stats.noise` 写 `null`，在能力声明的 `metaNull` 里；`texts` 是空数组。
- 镜头种子照实写进 `seed`，也就是内核采样用的种子（每次随 `render-pack` 请求传 `seed`，外层环境里的 `THREERT_SEED`、`THREERT_HWRT` 不传下去）。

## 确定性与一致性探针

```sh
node beiming/sources/core/probe.mjs [--out 报告.json] [--machine 名字]   # 退出码 0 七项都过，4 有一项不过
```

- 七项用的场景、读数名与门限和 three、blender 两个帧源的探针相同，量法写在 `probe.mjs` 文件头。差别：相机约定少了转台摆臂的变换先后（只比 8 个锚点）；转台快门角是 0；用 draft 档；灰阶的色块写成自发光的平板（底色黑、金属度 1）。
- 确定性：能力声明写 `hash-same-machine`。依据：苹果 M5 Pro（Metal）与 RTX 5090（Vulkan）两台机器上，转台第 0、12、24、36、48 帧顺序渲、同一会话再渲一遍、另起帧源乱序渲，颜色层与法线层逐字节相同；两份从 Blender 导出的场景包同一帧渲两遍，颜色、深度、编号、覆盖率、法线层逐字节相同（苹果显卡上量的）。跨机器不比。
- 场景包同帧两遍（`chassis/rerender.mjs`，记录在 `chassis/rerender/`，格式 `core-rerender/0.2`，用法见 path/README.md「场景包同帧两遍」）：两份由 `chassis/refpack-studio.mjs` 程序化生成、不含外部私有素材的公开棚拍包（`pack:studio-still@1` 第 0 帧与 `pack:studio-motion@1` 第 12 帧，两台机器上包的内容摘要相同），1280×720、每像素 256 个采样、内核种子 0，软件与硬件求交各两个独立进程，苹果 M5 Pro（Metal）与 RTX 5090（Linux，Vulkan）上八组都逐位相同（含单趟 `--light-paths` 输出的全部通道文件、降噪之后的线性颜色、PNG），两种求交出层转 54 通道多层 EXR 的往返也均逐位相同。跨机器物体编号（`objectId.u32`）逐位相同，颜色与深度不同。回归基线里苹果显卡的硬件求交有 3 个上游的程序化阴影场景两遍不同，这两份场景包上没有出现。
- 与 Cycles 逐样本对不上的一处已知偏离：直接光每盏灯各采一次，Cycles 按灯光树每个着色点挑一盏。期望相同、噪声更小，但分灯组层的暗部噪声形态不同（这里是密集的微小值，Cycles 是稀疏的亮点），条文见 `path/STRUCTURES.md`「与 Cycles、与上游不一样的地方」第 11 条。
- 结论：**同一台机器、同一个内核种子用哈希档（逐字节相同），跨机器用容差档**；内核种子在键里，只改种子画面就变。两台机器的显卡上限与特性全文在 `chassis/limits/`（`core-render info --limits`）。
