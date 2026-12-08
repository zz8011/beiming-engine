# 来源说明 · 核心帧源的路径追踪内核

读者｜维护者与全部 agent　依据｜[核心帧源的源码边界](../../../../docs/decisions/2026-11-23-core-source-boundary.md)（D14）、[THIRD-PARTY.md](../../../../THIRD-PARTY.md)

本目录的 Rust 与 WGSL 源码从开源路径追踪器 ThreeRT 的一个固定提交分叉而来，只留离线渲染一路，之后由本仓库自己维护。

## 上游

| 项 | 值 |
|---|---|
| 项目 | ThreeRT，<https://github.com/meshy-dev/ThreeRT> |
| 固定提交 | `c946cc96bdb08979224e851a7fc67a066b1b456b` |
| 许可 | MIT，版权人 Meshy LLC（2026）。许可全文原样放在 [LICENSE-upstream.txt](LICENSE-upstream.txt) |
| 本目录的许可 | 默认 MIT：上游的部分版权归 Meshy LLC，北冥改写与新增的部分版权归北冥引擎，逐路径登记在仓库根的 `REUSE.toml`。有十七个文件带着照 Blender Cycles 取的东西，版权与许可写在各自的文件头（文件头优先于 `REUSE.toml`），见下面「照 Cycles 取的部分」 |

每个源自上游的 `.rs` 与 `.wgsl` 文件第一行都写了它对应上游的哪个路径。

### 照 Cycles 取的部分

Cycles 是 Blender v5.2.3 的（提交 `e13b728c6880d3084d9d57c30031ed5df8b39dee`），下面的路径相对 `intern/cycles/`。没有整段搬代码的地方只取了名字、数值或函数的骨架，也照实标出来，和共用目录 `../shaders/` 下几个移植着色器的做法一致。

| 本目录的文件 | 许可 | 照 Cycles 取了什么 | Cycles 的文件（许可） |
|---|---|---|---|
| `shaders/hash.wgsl`、`src/cycles_hash.rs` | Apache-2.0 | 像素种子的哈希函数 `hash_iqnt2d`，逐行移植；`hash_uint3`（`lookup3` 的收尾混合）与线性同余发生器 `lcg_step_uint`、`lcg_state_init`，逐行移植（只在着色器里） | `util/hash.h`、`kernel/sample/lcg.h`（都是 Apache-2.0） |
| `shaders/integrator.wgsl` | MIT 与 Apache-2.0 | 路径标志位 `PATH_RAY_*`、可见类 `PATH_RAY_VISIBILITY_*`、`PRNG_BOUNCE_NUM`、`LABEL_VOLUME_SCATTER` 的名字与数值，光线的字段名；路径状态的字段名；`path_state_next` 的骨架 | `kernel/types.h`、`kernel/integrator/state_template.h`、`kernel/integrator/path_state.h`（都是 Apache-2.0） |
| `shaders/sample.wgsl` | MIT 与 Apache-2.0 | 随机维度的枚举 `PRNG_*` 的名字与数值；取数接口 `path_rng_1D`、`path_rng_2D`、`path_rng_3D`、`path_branched_rng_2D`；像素种子的式子（莫顿码的四进制 Owen 打乱）；蓝噪声图案的下标式子 | `kernel/types.h`、`kernel/integrator/path_state.h`、`kernel/sample/pattern.h`、`kernel/sample/util.h`、`kernel/sample/sobol_burley.h`（都是 Apache-2.0） |
| `shaders/shader.wgsl` | MIT、Apache-2.0 与 BSD-3-Clause | 着色点标志 `SD_BACKFACING` 的名字与数值，着色点与闭包的字段名；闭包种类 `CLOSURE_*` 的名字（数值是这里自己的）；菲涅耳种类 `FRESNEL_*` 的名字与次序；`shader_setup_closures` 里原理化 BSDF 建金属、电介质高光、漫反射三个闭包的次序与权重的算法，金属与电介质高光取 `valid_reflection_N`（`kernel/svm/closure.h` 的 `svm_node_closure_bsdf` 原理化分支，照原式重写）；图案节点的求值：倒角 `svm_bevel` 与它的三次 BSSRDF 采样 `svm_bevel_cubic_*`、环境光遮蔽 `svm_ao`、平滑阶梯与混合的插值，照原式重写 | `kernel/types.h`、`kernel/svm/types.h`、`kernel/svm/bevel.h`、`kernel/svm/ao.h`、`kernel/svm/map_range.h`、`kernel/svm/mix.h`、`util/math_base.h`（Apache-2.0）；菲涅耳种类来自 `kernel/closure/bsdf_microfacet.h`（BSD-3-Clause，版权人 Sony Pictures Imageworks Inc. 等与 Blender Foundation） |
| `shaders/closure.wgsl` | MIT 与 Apache-2.0 | 采样标签 `LABEL_TRANSMIT` 的名字与数值；`surface_shader_*` 这一组函数的名字与分工，多个闭包之间的选择、求值求和与按 `sample_weight` 加权的概率密度（`surface_shader_bsdf_bssrdf_pick`、`_surface_shader_bsdf_eval_mis`、`surface_shader_bsdf_sample_closure`）、滤光泽与发光，逐函数照原式移植；`bsdf_eval`、`bsdf_sample` 按闭包种类分发、两处调凹凸阴影项的位置、`bsdf_albedo`；求值的漫反射与光泽两份（`bsdf_eval_accum`）；闭包的取样权重（`closure_sample_weight`）；降噪反照率取哪些闭包 | `kernel/types.h`、`kernel/integrator/surface_shader.h`、`kernel/closure/bsdf.h`、`kernel/film/light_passes.h`、`kernel/closure/alloc.h`、`kernel/film/denoising_passes.h`（都是 Apache-2.0） |
| `shaders/pathtrace.wgsl` | MIT 与 Apache-2.0 | 物体标志 `SD_OBJECT_NEGATIVE_SCALE` 的名字与数值；积分器参数块 `KernelIntegrator` 的字段名；物体扩展表 `ObjectExt` 的四个字段名（`receiver_light_set`、`lightgroup`、两个阴影终止偏移） | `kernel/types.h`、`kernel/data_template.h`（都是 Apache-2.0） |
| `shaders/intersect.wgsl` | MIT 与 Apache-2.0 | `LOCAL_MAX_HITS` 的名字与数值、`LocalIntersection` 的字段名；`trace_local` 这个问法；收局部命中的规则（同距离不重复收、满了按蓄水池抽样替换、`max_hits` 为 0 只问有没有命中），照原式重写 | `kernel/types.h`、`kernel/bvh/bvh.h`、`kernel/device/cpu/bvh.h`（都是 Apache-2.0） |
| `shaders/film.wgsl` | MIT 与 Apache-2.0 | 光路通道那一块（编译开关 `light_passes`）：贡献按路径第一次散射时定下的分类写进直接光、间接光、发光、背景各格的分类骨架（`film_write_direct_light`、`film_write_emission_or_background_pass` 的分支结构：还没散射的进发光或背景，第一次散射在表面之后第 1 次弹射打中的是直接光、更深的是间接光，第一次散射在介质里的不进），第一次散射的漫反射、光泽份额 `pass_diffuse_weight`、`pass_glossy_weight` 的取法（透射是 1 减另两份），相机第一次命中处的三类表面颜色；分类的两个标志对应 `PATH_RAY_SURFACE_PASS`、`PATH_RAY_VOLUME_PASS`，照原式重写 | `kernel/film/light_passes.h`、`kernel/integrator/shade_surface.h`、`kernel/film/data_passes.h`、`kernel/integrator/path_state.h`（都是 Apache-2.0） |
| `shaders/light.wgsl` | MIT 与 Apache-2.0 | 直接光逐盏的灯这一次求值的漫反射、光泽份额（阴影射线的贡献在第一次命中处按它分），对应 `film_write_direct_light` 在第 0 次弹射取这一次 `bsdf_eval` 的份额；只加写入光路通道的几句，原有语句是上游的 | `kernel/film/light_passes.h`（Apache-2.0） |
| `shaders/volume.wgsl` | MIT 与 Apache-2.0 | 编译开关 `n2_vol_homo` 下的均质体积堆栈（`volume_stack_{init,enter_exit,clean,update_for_subsurface}`）、解析自发光积分、等角/距离多重重要性采样直接光与 Henyey-Greenstein 相函数多重散射 | `kernel/integrator/volume_stack.h`、`kernel/integrator/intersect_volume_stack.h`、`kernel/integrator/shade_volume.h`（都是 Apache-2.0） |
| `src/gpu.rs` | MIT 与 Apache-2.0 | 积分器参数块 `KernelIntegrator` 的字段名（着色器里那一份在 CPU 上的镜像）；光路通道读出时的除法 `light_path_divide`，是 `safe_divide_even_color` 的逐行移植（分支结构与取值相同），读出取「光的累加和除以表面颜色的累加和」的口径 | `kernel/data_template.h`、`util/color.h`、`kernel/film/read.h`（都是 Apache-2.0） |
| `src/sample.rs` | MIT 与 Apache-2.0 | `PRNG_BOUNCE_NUM` 的名字与数值；像素种子的式子 `rng_pixel` | `kernel/types.h`、`kernel/sample/pattern.h`、`kernel/sample/util.h`（都是 Apache-2.0） |
| `src/pixel_filter.rs` | Apache-2.0 | 像素滤波的三个滤波函数与建重要性采样表（`filter_func_box`、`filter_func_gaussian`、`filter_func_blackman_harris`、`filter_table`），与它用的累积分布求值、反函数（对称的一支），逐行移植 | `scene/film.cpp`、`util/math_cdf.h`、`util/math_cdf.cpp`（都是 Apache-2.0） |
| `src/packed_normal.rs` | Apache-2.0 | 法线的存储精度：`packed_normal` 的编码与解码、处理器上的 SIMD 版解码、烘进物体变换时法线码的变化，逐行移植（照搬 Cycles 内部存法线的精度，不是渲染算法） | `util/types_normal.h:26-95`、`scene/mesh.cpp:552-585`（都是 Apache-2.0） |
| `src/scene.rs` | MIT 与 Apache-2.0 | 物体扩展表 `GpuObjectExt` 的四个字段名与物体标志的位（着色器里那一份在 CPU 上的镜像） | `kernel/types.h`（Apache-2.0） |
| `src/cycles_transform.rs` | Apache-2.0 | 运动模糊里两个关键帧之间的变换：把矩阵拆成旋转（四元数）、平移、缩放与切变，旋转球面插值、其余线性插值，再合成矩阵（`transform_to_quat`、`transform_decompose` 生效的那一支、`transform_motion_decompose`、`transform_negative_scale`、`quat_interpolate` 的 CPU 那一支、`transform_compose`、`transform_motion_array_interpolate`），逐行移植；同一份代码用一个宏生成两份，32 位浮点照原文（颜色样本的快门用），双精度一份给 motion 层（`double`；只有这一份把 `quat_interpolate` 改走线性插值的门槛从 0.9995 换成 1 − 1e-12，小转角照样球面插值） | `util/transform.cpp:23-195`、`util/transform.h:438-445`、`:467-490`、`:586-660`（都是 Apache-2.0） |

许可全文在仓库根的 `LICENSES/`（`MIT.txt`、`Apache-2.0.txt`、`BSD-3-Clause.txt`）。其余文件（`shaders/` 下的 `records`、`trace_hw` 与 `src/` 下表里没列的那些）没有照 Cycles 定义什么，是 MIT。这张表按「在哪个文件里定义」算：结构的字段、常数、式子写在哪个文件，哪个文件就标；别的文件只是用到这些名字的（比如 `src/merged.rs` 与 `src/gpu.rs` 的库测试里按名字核对两侧的字段表与编号、`src/lib.rs` 填积分器参数），不另标。

### 选底盘时的探针读数

选 ThreeRT 当写实一路的底盘，依据是分叉之前在上游固定提交上量的一次探针，判法是 [GATES.md](../GATES.md) 的三条选底盘规则。读数照实验记录抄在这里（记录本身不在仓库里）。

| 项 | 值 |
|---|---|
| 机器 | RTX 5090，Linux，Vulkan |
| 构建 | 上游 `c946cc96` 的干净源码，Rust 1.100.0，`cargo build --locked --release -j 6`，77 秒编过 |
| 场景 | 03B 全机第 70 帧：140 个实例、1,458,021 个三角形，单一平材质，1280×720、每像素 256 个采样，场景种子 0、内核种子 0（`THREERT_SEED`） |
| 硬件光线查询（`hwrt` 为真，整机一个顶层实例） | 打包上传 0.1175 / 0.1182 秒，建树 0.0284 / 0.0277 秒，256 采样稳态 0.0653 / 0.0645 秒 |
| 软件求交（展开成 1,458,021 个三角形） | 0.1013 / 0.1011 秒，0.5656 / 0.5700 秒，0.7904 / 0.7901 秒 |
| 同机对照（`pt`，见 GATES.md） | 原样稳态 0.9718 / 0.9710 秒；加 AO（每点 8 条）与 Bevel（每点 4 条）2.1394 / 2.1340 秒 |
| 两遍逐位 | 硬件、软件各两个独立进程，线性 RGB f32 输出都是 0 位差异（硬件帧 sha256 `9a3807d53482b848b83b7158cb526141a085f101a088a9718fad7dae2dd4b62c`） |
| 内核种子 | 只把内核种子从 0 改成 1（160×90、1 采样的硬件冒烟帧），两帧相差 85,749 位 |

三条都过：编得过、无窗口出帧、Vulkan 上开得起硬件光线查询；硬件求交两遍里较慢的 0.0653 秒低于对照加 AO 与 Bevel 两遍里较快的 2.1340 秒；两遍 0 位差异。口径的出入照实写：ThreeRT 一侧是单一平材质、一个顶层实例、不带 AO 与 Bevel，`pt` 一侧保留实例结构并带 AO 与 Bevel，所以这个比值只说明三条规则过了，不当速度门的数（速度门的数仍待定，见 GATES.md）。程序：正式计时用上游锁定构建的程序（sha256 `74837b4d48c0b48a171b909a96cec9070c78d8c5883f7d3e1054d3767bc5bfe9`）；按同一提交重编的程序摘要不同（`13d1fe1016a76c37950ac9900f776ec9d2b38e02e94492e91a215463dd50623d`），只在 160×90 的冒烟帧上量过与锁定版线性像素相同（`893c93256df30639ee309ac80ff0a1ab39d4780a5874306b2bbfb538c3d12c71`），1280×720 上没有逐位比过。

### 钉点对账

本目录的来源注释、`../chassis/build.mjs` 的 `COMMIT`、两份回归基线的 `upstreamCommit`、上面探针的构建记录，钉的都是 `c946cc96bdb08979224e851a7fc67a066b1b456b`（上游的提交时间 2026-11-17 23:07 +0800）。更早的一次只读源码评估（2026-11-18，浅克隆后读文档与源码，没编、没跑）记的提交是 `8cfb017`：本仓库的全部历史、本机两份上游检出（都是只含 `c946cc96` 一个提交的浅克隆）与探针的记录里都找不到这个对象，它和 `c946cc96` 谁先谁后、差了什么，查不清；要查得取上游的完整历史，这里没有取。凡是实测、分叉与基线，说的都是 `c946cc96`。

## 切掉了什么，为什么能切

上游是一个游戏引擎：同一套内核既给实时预览用，也给离线出图用。核心帧源只要离线出图，所以按下面七类逐类删掉，每删一类都重新编译、重跑库测试，并核对第 2 级的 24 个渲染读数与删之前逐个相等。

| 类 | 删掉的东西 | 为什么能切 |
|---|---|---|
| 游戏运行时外围 | 联网、音频、窗口查看器、宿主通道、用户文件存取、图像对比子命令，以及它们的依赖 | 离线出图不联网、不出声、不开窗口；这些模块不在出图的调用链上 |
| 实时预览 | 实时渲染的整个模块与它的着色器、浏览器里的实时视图、游戏会话、构建期生成表格的脚本 | 实时是另一条管线；离线出图走累积采样，不经过它 |
| 物理与体素 | 物理、体素、两者的内核箱、只为物理打过补丁的第三方箱、几个示例 | 离线出图拿到的是已经摆好的场景，不在渲染进程里解算物理 |
| 单元实例 | 软件遍历下的单元实例布局与它的着色器 | 离线本来就把实例拍平成世界空间三角形，单元布局只有显式打开开关才用 |
| 粒子与网格模拟 | 粒子、带状态的粒子、网格模拟、发光体回填、半透明粒子的着色器与 Rust 一侧 | 这些只随逐帧模拟出现；场景里出现粒子物体或带程序的密度网格时改为明确报错，不会悄悄渲成没有粒子的画面。静态密度网格保留 |
| 内核里只有实时才走的段 | 内核着色器里实时的入口与分支、辐射缓存、均匀介质等，以及 Rust 一侧对应的管线常量 | 「是否实时」从管线可覆盖常量改成普通常量 `false`，其余是因此不再被引用的函数与常量 |
| 收尾 | 清单与库文档里两处已经不存在的引用 | 只改注释 |

删完后依赖的箱从 444 个减到 237 个：只有删除，没有新增，留下的箱版本与校验和都没变。

上游仓库里渲染器以外的东西（JavaScript 的场景运行时与工具、游戏、站点、文档、测试脚本）一概没有带进来。

## 文件对照

「相对上游」一栏说的是文件正文，不算第一行的来源注释。

| 本目录 | 上游路径 | 相对上游 |
|---|---|---|
| `src/api.rs` | `renderer/src/api.rs` | 删去切掉的几类；几何的顶点与下标改成共享的之后跟着改了构造（见下一节「规模」） |
| `src/bvh.rs` | `renderer/src/bvh.rs` | 没改 |
| `src/denoise.rs` | `renderer/src/denoise.rs` | 小波降噪没改；`oidn()` 改照 Cycles 的口径（见 [README.md](README.md)「降噪的口径」）：不设 `inputScale`（库自己估），签名去掉曝光、加上设备与预过滤，法线由调用方给降噪特征的相机空间均值；过滤器改走 `oidn::sys` 的 C 接口（`cleanAux` 照 OIDN 的参数名设，`ACCURATE` 先单独降噪反照率与法线），返回带原因的错误 |
| `src/desc.rs` | `renderer/src/desc.rs` | 删去切掉的几类 |
| `src/files.rs` | `renderer/src/files.rs` | 删去切掉的几类；预设的内嵌路径改指本目录的 `presets/` |
| `src/gpu.rs` | `renderer/src/gpu.rs` | 删去切掉的几类；接进北冥的五个着色器（见下一节）；全局参数追加四块（第四块是像素滤波表，见下一节「像素滤波与夹取」）、成像的两个编译开关、材质表与物体扩展表的上传、输出缓冲的分配与读回（见下一节末）；加了守着内核结构的测试（见下一节「四样内部结构的冻结」）；显卡上限与特性的全文：`limits_json`、`features_json` 与 `Gpu::limits_report`（`info --limits` 打的那一份），加测试 `limits_json_takes_every_limit`；运动模糊的分步渲染 `render_shutter`（`render` 改成它不带快门的情形，见下一节「运动模糊」）；显存：去掉编辑余量、BLAS 直接从内核的顶点建并压缩、三角形属性的紧凑存法、`render_uploaded`（见下一节「规模」） |
| `src/heap.rs` | `renderer/src/heap.rs` | 删去切掉的几类；多一张物体扩展表（见下一节末） |
| `src/lib.rs` | `renderer/src/lib.rs` | 删去切掉的几类；文档里的程序名；填全局参数追加的四块；薄透镜口径的出处注释（算式没改）；`prepare` 拼装顶点与属性的写法（见下一节「规模」） |
| `src/ltree.rs` | `renderer/src/ltree.rs` | 删去切掉的几类 |
| `src/main.rs` | `renderer/src/main.rs` | 删去切掉的几类；库名与程序名；`render-pack` 的像素滤波、夹取、滤光泽参数与关掉上游的亮度夹取（见下一节「像素滤波与夹取」）；比对外壳用的 `fncheck-host` 子命令；`info --limits`；`camera_normals`（降噪特征的法线换到 Cycles 降噪特征的相机空间，出层的 `denoiseNormal` 与编进 OIDN 时的引导用同一份）；编进 OIDN 时 `render-pack` 照 Cycles 的行序、CPU 设备、`ACCURATE` 预过滤降噪；`denoise` 子命令（现成的三张图走同一个 `oidn()`）；`render-pack` 的快门参数（`--shutter-angle`、`--shutter-samples`、`--shutter-position`，见下一节「运动模糊」）；`render-pack` 传上显卡之后放掉处理器这边的三角形副本（见下一节「规模」） |
| `src/merged.rs` | `renderer/src/merged.rs` | 删去切掉的几类；加了锁住两侧格式与编号的测试（见下一节末与「四样内部结构的冻结」） |
| `src/pipeline_cache.rs` | `renderer/src/pipeline_cache.rs` | 没改 |
| `src/post.rs` | `renderer/src/post.rs` | 没改 |
| `src/procasset.rs` | `renderer/src/procasset.rs` | 没改 |
| `src/sample.rs` | `renderer/src/sample.rs` | 索引掩码换成具名常数，数值没变 |
| `src/scene.rs` | `renderer/src/scene.rs` | 删去切掉的几类；一个测试读夹具的根目录改成本目录；材质记录加长（见下一节末）；三角形属性的紧凑存法与没有贴图坐标的几何（见下一节「规模」） |
| `src/script.rs` | `renderer/src/script.rs` | 删去切掉的几类 |
| `src/skin.rs` | `renderer/src/skin.rs` | 没改 |
| `src/sky.rs` | `renderer/src/sky.rs` | 没改 |
| `src/texpack.rs` | `renderer/src/texpack.rs` | 删去切掉的几类 |
| `src/world.rs` | `renderer/src/world.rs` | 删去切掉的几类；`Geometry` 的顶点与下标改成共享的、贴图坐标可以为空（见下一节「规模」） |
| `shaders/pathtrace.wgsl`、`intersect.wgsl`、`shader.wgsl`、`closure.wgsl`、`light.wgsl`、`volume.wgsl`、`integrator.wgsl`、`film.wgsl` | `renderer/shaders/pathtrace.wgsl` | 删去只有实时才走的段；加了北冥的接线（见下一节）；按阶段分成八个文件（见下一节末） |
| `shaders/sample.wgsl` | `renderer/shaders/sample.wgsl` | 少两个只给辐射缓存用的采样维度常量；随机数的状态换成读路径状态；种子的第一次哈希挪到 CPU 上；加了照 Cycles 的取数接口与维度枚举；编号办法、像素种子的算法换成 Cycles 的，上游的 `rng_dim` 换成 `rng_legacy`，索引掩码改读全局参数（见下一节「随机维度」） |
| `shaders/trace_hw.wgsl` | `renderer/shaders/trace_hw.wgsl` | `trace_opaque` 的跳过自己（见下文阴影射线一条）；`trace_opaque` 的身体挪进加了起始距离参数的 `trace_opaque_from`（图案节点一节），查询语句仍只有一处；三处坏输入的守卫（「坏输入的守卫」一节）；过程几何 AABB 候选循环改为局部 `(tmax, pg, pprim, pinst)` 择近、循环外再与已提交三角形比较（绕开 naga SPIR-V 后端两处射线查询缺陷） |
| `shaders/records.wgsl` | `renderer/shaders/records.wgsl` | 去掉每个像素的输出结构 `Pixel`（换成了 `film.wgsl` 的输出缓冲，见下一节末）；加三角形属性的紧凑存法 `TriAttrCompact`（见下一节「规模」） |
| `presets/cinematic.json`、`presets/preview.json` | `presets/` 下同名文件 | 没改 |
| `tests/render/data/panel-decal.glb` | `tests/render/data/panel-decal.glb` | 没改。库测试里一个实例拍平的用例要读它，3232 字节，是上游仓库 `tests/render/data/` 下的测试素材 |
| `Cargo.toml` | `renderer/Cargo.toml` | 包名、程序名、说明；去掉切掉的几类的依赖与特性 |
| `Cargo.lock` | `renderer/Cargo.lock` | 本包改名并按字母序挪到该在的位置；去掉不再需要的箱 |
| `Cargo-oidn23.lock` | `renderer/Cargo.lock` | 同本目录的 `Cargo.lock`，只把 `oidn` 换成 2.3.3（2.3.3 不依赖 `bitflags`）；给链接 OIDN 2.3 的那一档用，见 README「链接 Blender 自带的 OIDN」 |
| `rust-toolchain.toml` | `rust-toolchain.toml` | Rust 版本不变（1.100.0）；去掉只给浏览器构建用的 wasm32 目标，注释重写 |
| `LICENSE-upstream.txt` | `LICENSE` | 原样 |

`PROVENANCE.md`、`README.md`、`STRUCTURES.md`、`FREEZE.json`、`.gitignore` 是北冥新写的。`src/pack.rs`（场景包读入器）、`src/motion.rs`（motion 层在宿主一侧的求法）与 `src/nodegraph.rs`（材质节点图编译器）也是北冥新写的（MIT，文件头写明）：三种灯的换算是辐射度量学的式子，只对过 Cycles 的口径、没有搬代码，出处写在它的注释里。`shaders/hash.wgsl` 与 `src/cycles_hash.rs` 也不是上游的文件：照 Cycles 移植的哈希函数，见下一节「随机维度」。`src/cycles_transform.rs` 同样不是上游的文件：照 Cycles 移植的变换分解后插值，见下一节「运动模糊」。`src/lock.rs`（全仓统一的取锁入口）与 `src/unwrap_guard.rs`（生产代码不许有 unwrap 调用的守卫）也是北冥新写的（MIT，文件头写明）：前者只有一句把中毒的锁当错误上报，后者只按源码文本扫描，没有搬任何上游代码。

## 北冥加了什么

把照 Cycles 逐行移植的 GGX 金属闭包与矩形面光接进内核。闭包与面光本身在 [../shaders/](../shaders/)（`microfacet.wgsl`、`util.wgsl`、`area_light.wgsl`、`ggx_tables.wgsl`，源自 Blender Cycles，许可与版权写在各自的文件头），仓库里只有那一份；内核用 `include_str!` 直接读它们，本目录不放副本。

- `src/gpu.rs`：内核的文件列表里加上面四个着色器，别的没动。
- `shaders/closure.wgsl`、`shaders/light.wgsl`、`shaders/integrator.wgsl`（分文件之前都在 `shaders/pathtrace.wgsl` 里），以「北冥」开头的注释标出，一百行上下：
  - 金属（metallic 为 1）的基础高光层改走移植的闭包：`bm_closure`、`bm_eval`，以及求值、概率密度、采样三处的分支。菲涅耳用 F82-tint，底色当 F0，边缘色取白；alpha 取粗糙度的平方；能量补偿由场景选项 `energyCompensation` 开关。
  - 不画卡片的矩形纯光改走移植的球面矩形采样，并与材质采样做多重重要性采样：`bm_rect`、`bm_rect_le`、`bm_rect_sample`、`bm_rect_hits`，以及光源一侧与主循环里的几处调用。

已知的一处简化：矩形纯光的高光倍率不是默认的 1 时，光源一侧的高光乘了倍率、材质一侧没乘，两侧权重配不上。要支持非 1 的倍率时，把材质一侧的贡献按高光与漫反射拆开再乘。

上游的 `pathtrace.wgsl` 是一个三千多行的文件。这里把它按阶段分成了八个文件，只搬位置：`pathtrace.wgsl` 留下开头（编译开关、常数、全局参数、各张表的绑定与读法）和各阶段共用的小函数，其余按求交、材质求值、闭包、灯光、体积、积分主循环、输出各一个文件，哪个函数去了哪里写在 `pathtrace.wgsl` 的开头。上游的注释原样跟着代码走。入口函数 `main` 末尾写累加缓冲的一段，因为一个函数不能跨文件，抽成了函数（`film.wgsl` 的 `accum_write_sample`，后来成了 `film_write_sample`，见本节末），语句没动。开头生成相机光线的一段留在 `main` 里：试过同样抽成函数，苹果显卡上相机三个轴都不贴坐标轴的场景，像素值的末位会变（相对差 2e-6，运算次序不同），所以没有单独的相机文件。`src/gpu.rs` 的文件列表与 `src/bvh.rs` 里一条读着色器源码的测试跟着改了文件名。Rust 源码的英文注释里仍写着「pathtrace.wgsl 的某某函数」，没有逐条改，按 `pathtrace.wgsl` 开头的对照表去找。从上游挑改动进来时，上游对 `pathtrace.wgsl` 的改动要按这张表落到对应的文件。

### 着色点与闭包

在上游的材质求值与积分主循环之间加了一层结构与函数，给以后照 Cycles 移植闭包、灯与图案节点留位置。渲染结果不变（逐位）。

- `shaders/shader.wgsl` 开头：着色点 `ShadingPoint`、闭包 `Closure`、材质输入值 `ShaderInputs`，与材质求值的三步 `shader_setup_from_hit`（几何量）、`shader_eval_inputs`（材质输入值，里面调上游的 `surface`）、`shader_setup_closures`（闭包）；另有只算透明度的一档 `shader_eval_shadow` 与灯采样点上的发光 `shader_eval_emission`，先转给上游。上游的 `surface`、`surface_proc` 只改了返回值：多带一份材质输入值。
- `shaders/closure.wgsl` 开头：积分器碰材质的一组函数（`surface_shader_prepare_closures`、`surface_shader_bsdf_eval`、`surface_shader_bsdf_bssrdf_pick`、`surface_shader_bsdf_sample_closure`、`surface_shader_emission`、`surface_shader_transparency`、`bsdf_albedo`），与把它们转给上游求值、采样的两个函数。
- 这一层刚加进来时所有材质（金属也在内）都是「上游顶替」这一种闭包：着色点的 `legacy` 里带着上游的 `Surface` 与 `Lobes`，求值与采样仍是上游的 `eval_bsdf_k`、`pdf_bsdf`、`sample_bsdf`，上一节的金属接线原样在里面。纯金属后来改走独立的闭包，见下一节。
- 上游的七个灯光函数（`direct_light`、`local_lights`、`sample_emitter_ris`、`env_light`、`sun_light`、`light_mis`、`pdf_spec`）与 `light_origin` 的参数从 `(Surface, Lobes, 视线)` 换成着色点，函数体里对应的几处读法跟着换，算法没动。
- `shaders/integrator.wgsl` 的主循环改经上面的函数碰材质。
- 还在直接读上游 `Surface`、`Lobes` 的地方列在 `shaders/closure.wgsl`「上游顶替」一节的例外清单里。

这一层有四处写法是为了逐位不变试出来的，各处的注释里写了原因：`shader_setup_from_hit` 往指针里填而不按值返回着色点；上游的 `Lobes` 在 `surface_shader_prepare_closures` 里算而不在填闭包时算；上游顶替的求值函数不一并算概率密度；上游顶替的采样在自己的函数里照上游原样的式子把权重算好（`BsdfSample.weight`），不交给主循环去除。前三处是苹果显卡上试出来的，第四处是英伟达显卡的软件求交上试出来的。两家的着色器编译器都会按上下文合并或重排浮点运算，同样的式子换一种组织法就可能换一种运算次序，像素末位随之变化（实测相对差 1e-7 到 2e-4）。

### 纯金属走独立的微表面闭包

金属度为 1、没有清漆、没有透射的材质不再经上游顶替，改成一个独立的闭包：种类 `CLOSURE_BSDF_MICROFACET_GGX`，菲涅耳 `FRESNEL_F82_TINT`。带清漆或透射的金属还在上游顶替里，上面的金属接线（`Lobes.bm`）为它们留着。

- `shaders/shader.wgsl`：`shader_setup_closures` 按材质输入值建立这个闭包（底色当 F0，边缘色读 `ShaderInputs.specular_tint`，现在恒为白；alpha 取粗糙度的平方；能量补偿的开关当时还读全局的 `energyCompensation`，后来改读材质记录的那一位，见「材质记录、全局参数、物体扩展表、输出缓冲」）。F82 的 B 项、能量补偿的倍率与权重在这里算一次、存进闭包，不再在每次求值、采样时重算。`ShaderInputs` 多了 `coat_weight`、`transmission_weight` 两项。粗糙度沿用上游的 0.02 下限。
- `shaders/closure.wgsl`：新增按闭包种类分发的 `bsdf_eval`（取出闭包的字段，调 `../shaders/microfacet.wgsl` 里移植的求值函数）；`surface_shader_bsdf_sample_closure` 对这个闭包调移植的采样函数，方向的两个随机数当时仍取上游材质采样那一组的后两维（后来改成照 Cycles 编号的 `PRNG_SURFACE_BSDF`，见「随机维度」），采到方向后再求值一遍取值与概率密度（与原来的接线一样）；上游的灯光函数用的 `surface_shader_bsdf_eval_legacy` 对它直接取闭包的求值，上游每盏灯的高光倍率只对上游顶替有效。
- 上游的 `light_mis` 没有改：纯金属的 `Lobes.bm` 仍为真，它经上游的 `pdf_bsdf` 拿到的就是同一个移植函数算的密度。所以纯金属的着色点上仍要算上游的 `Lobes`。

这一步的渲染结果允许末位变化（原来的接线求值时多一次「除以余弦再乘回」，建立闭包的几项也是每次现算）。实测：第 2 级 24 个读数与改之前的相对差不超过 2e-8；每个读数用 8 个种子取均值，改前改后的差不到合成标准误的百分之一；上游自带的渲染测试里不含纯金属的 121 个场景原始输出逐字节相同，含纯金属的 5 个（`cache/mirror-metal`、`cache/mirror-sun`、`furnace/metal-energy-compensated`、`material/metal-f0`、`surface/windows-mirror`）像素相对差的中位数在 1e-7 上下，每张图有零到三个孤立像素超过 1e-5（两台机器、两种求交合起来最大的一个是 7e-3；默认种子下全图均值的相对差不超过 1e-6）。它们是对末位变化敏感的病态像素：换一个种子它们换地方、个数相仿，同一个种子下两台机器超标的是同一批；关掉俄罗斯轮盘这几个像素照旧；只把求值结果的大小改一个末位，一个像素都不超。是哪一个离散判断翻了面没有逐个追，这里不下结论。两台机器的基线在这一步之后重记过。

写法上又踩到三处，都写在各自的注释里：`bsdf_eval` 收一个闭包而不收整个着色点（收整个着色点时苹果显卡上过程几何的阴影场景会随机丢样本）；上游的 `Lobes` 对所有闭包都算（只给上游顶替算时苹果显卡上别的材质像素末位会变）；`light_mis` 不按闭包种类分支（试过三种写法，不是苹果显卡就是英伟达显卡上别的材质像素末位会变）。

### 原理化 BSDF 的非金属那一半

在纯金属的闭包之外，把 Cycles 原理化 BSDF（`kernel/svm/closure.h` 的 `svm_node_closure_bsdf`）里「无清漆、无光泽、无次表面、无透射、无薄膜、各向同性、漫反射粗糙度 0」那一条路整条移进来：一个着色点至多三个闭包（金属、电介质高光、漫反射），层与层之间的权重、多个闭包之间的选择与求和、自发光、滤光泽都照 Cycles。冻结标记升到 1.2.0。

- `../shaders/microfacet.wgsl`（BSD-3-Clause）加：电介质的菲涅耳（`fresnel_dielectric_polarized`、`fresnel_dielectric_ccl`，后者对应 Cycles 的 `fresnel_dielectric`，内核里上游另有一个同名函数，所以带后缀）、`fresnel_dielectric_Fss`、`F0_from_ior`、`ior_from_F0`、`closure_layering_weight`（`kernel/closure/bsdf_util.h`）；广义 Schlick 的菲涅耳、反照率估计、建立、求值与采样（`generalized_schlick_fresnel`、`microfacet_fresnel` 的那一支、`bsdf_microfacet_estimate_albedo` 的广义 Schlick 与 F82 两支、`bsdf_microfacet_setup_fresnel_generalized_schlick`、`bsdf_microfacet_eval`、`bsdf_microfacet_sample` 的反射那一条路、`bsdf_microfacet_blur`，`kernel/closure/bsdf_microfacet.h`）；`sample_cos_hemisphere`（`kernel/sample/mapping.h`）；`bsdf_diffuse_eval`、`bsdf_diffuse_sample`（`kernel/closure/bsdf_diffuse.h`）；`emissive_pdf`、`emissive_simple_eval`（`kernel/closure/emissive.h`）。
- `../shaders/util.wgsl`（Apache-2.0）加：`lookup_table_read_3D`（`kernel/util/lookup_table.h`）、`inverse_lerp`、`reduce_max`、`safe_divide_color`（`util/`），按高光等级调折射率的那一段（`principled_specular_f0_eta`，`kernel/svm/closure.h`）与滤光泽的模糊粗糙度（`filter_glossy_roughness`，`kernel/integrator/surface_shader.h`；全局参数的 `filter_glossy` 照 Cycles 宿主一侧存 1 / blur_glossy，0 关，内核直接把它传进来）；采样标签 `LABEL_DIFFUSE` 从 `shaders/closure.wgsl` 挪到这里。
- `../shaders/ggx_gen_schlick.tables`（新文件，Apache-2.0，数据）：`scene/shader.tables` 的 `table_ggx_gen_schlick_ior_s`、`table_ggx_gen_schlick_s` 两张表（各 4096 个数，原样照抄，与源文件逐个相同）。内核把它们放进表缓冲（`src/heap.rs` 的 `Table::GgxGenSchlickIorS`、`GgxGenSchlickS`，首地址在 `table_first_ext[0].z`、`[0].w`，`src/lib.rs` 的 `ggx_gen_schlick_tables` 读这份文件），`../shaders/util.wgsl` 的 `lookup_table_read_3D` 经 `lookup_table_read_2D_buf`、`lookup_table_read_buf`（`kernel/util/lookup_table.h` 的 `lookup_table_read_2D`、`lookup_table_read` 读 `lookup_table` 的那一份）按偏移读，取数的 `lookup_table_fetch` 在 `shaders/pathtrace.wgsl`。起先照能量补偿表的做法接在 `ggx_tables.wgsl` 的常数数组后面，英伟达显卡上内核编译不出来（naga 按运行时下标取常数数组会把整个数组拷进临时变量），改成照 Cycles 放进内核数据按偏移读；`ggx_tables.wgsl` 回到原来的 1056 个数，一个字没改。函数级比对外壳把同一份数据绑成第 2 个存储缓冲（`../fncheck/gpu.mjs`）。
- `shaders/shader.wgsl`：`shader_setup_closures` 按上面那条路建闭包；不在这条路上的材质（带清漆、透射、漫反射粗糙度、不透明度小于 1 的）整个走上游顶替。移植的闭包不再带上游的 0.02 粗糙度下限。`shader_eval_emission` 照 Cycles 的口径取发光值。three.js 的无光照材质高光等级置 0。
- `shaders/closure.wgsl`：按种类分发的求值与采样（金属、电介质高光、漫反射），多个闭包的选择、求和与合起来的概率密度，采样之后的通量权重改用采样函数自己的求值与密度再并进其余闭包（原来是采到方向后再求值一遍），`bsdf_albedo` 照 Cycles 的口径，滤光泽，发光两面，降噪反照率。上游的灯光函数用的 `surface_shader_bsdf_eval_legacy` 与 `light_mis` 对移植的闭包改调 `surface_shader_bsdf_eval`（条文里点名的例外）。
- `shaders/light.wgsl`：`sample_emitter`、`sample_emitter_ris` 取发光值改经 `shader_eval_emission`（值不变：两个函数先按上游的规矩丢掉背对的单面卡片）。`sky_mis`、`sun_disks`、`bm_rect_hits` 见到 `PATH_RAY_MIS_SKIP` 时权重取 1（`kernel/light/sample.h` 的 `light_sample_mis_weight_forward_background`、`light_sample_mis_weight_forward_lamp`）。
- `shaders/integrator.wgsl`：主循环里「穿过光滑玻璃」只认奇异的透射一瓣（`LABEL_TRANSMIT | LABEL_SINGULAR`），移植的闭包的奇异反射走普通的一支，并照 `kernel/integrator/path_state.h` 的 `path_state_next` 置 `PATH_RAY_MIS_SKIP`；相机命中处的降噪反照率读 `surface_shader_denoising_albedo`。相机光线与累加那几段没动。
- `src/scene.rs`：`build_material` 按场景描述的 `specularIntensity` 填材质记录的高光等级（它的一半）。

这一步有意改变渲染结果：非金属材质从上游顶替换成移植的闭包，读数会变，回归基线要重记。纯金属的第 2 级读数仍在门内（采样的权重改成 Cycles 的做法，末位会变）。

### 金属与电介质高光换法线、凹凸阴影项

Cycles 的原理化 BSDF 给金属与电介质高光的闭包用的是 `valid_reflection_N`（`kernel/svm/closure.h:296` 算，`:333` 金属、`:448` 电介质高光；`:378`、`:397` 的玻璃与 `:155` 的清漆、`:496` 的次表面这里走上游顶替，没有接），漫反射用原来的法线；闭包求值与采样的入口再乘凹凸阴影项。换法线只在材质带凹凸校正标志 `SD_USE_BUMP_MAP_CORRECTION` 时生效，这个标志由材质属性 `use_bump_map_correction` 决定，Blender 里默认开着（宿主一侧 `scene/shader.cpp:52` 的 `SOCKET_BOOLEAN` 默认为真、`:686` 置标志；插件 `properties.py:1184` 的默认值为真）。场景包里没有这个材质参数，所以内核里视为开。光滑的球在轮廓附近着色法线让镜面反射方向落到几何面以下，Cycles 在那里把法线往几何法线拧；不拧时金属球轮廓上的半覆盖像素系统偏暗，越光滑越明显。

- `../shaders/microfacet.wgsl`（BSD-3-Clause）加：`ensure_valid_specular_reflection`（`kernel/closure/bsdf_util.h:319-395`，逐行移植）、`maybe_ensure_valid_specular_reflection`（同文件 `:397-409`；Cycles 读着色点的标志、图元种类、几何法线与来路方向，这里标志视为开、没有曲线，几何法线与来路方向作参数传进来；`isequal(Ng, N)` 时原样返回）。
- `../shaders/util.wgsl`（Apache-2.0）加：`safe_normalize_fallback`（`util/math_float3.h:542-546`）、`bump_shadowing_term`（`kernel/closure/bsdf.h:89-150`，逐行移植；Cycles 读着色点的平滑法线、图元种类与凹凸校正标志，闭包的法线与种类，这里平滑法线、闭包法线、出射方向、`is_eval`、「是不是漫反射类」作参数传进来，标志视为开、没有曲线）。它用到 `microfacet.wgsl` 的 `bsdf_G_mono_ggx`（`bsdf_G<GGX>(alpha2, cos_N)`）。
- `shaders/shader.wgsl`：`shader_setup_closures` 照 `svm/closure.h:296` 算 `valid_reflection_N`，金属与电介质高光的闭包法线、建立菲涅耳与估反照率都用它，漫反射照旧用原来的法线。
- `shaders/closure.wgsl`：Cycles 调凹凸阴影项的只有两处，`closure/bsdf.h:564-567`、`:647`（`bsdf_eval` 的入口：为 0 时求值与密度都是 0，否则乘在求值上）与 `:322`（`bsdf_sample` 的出口：采到了、又不是透射时乘在求值上）。这里的 `bsdf_eval`、`bsdf_sample` 只收一个闭包（条文「三条线之间的分工」），所以两处都做在收着色点的一层：求值一侧是新加的 `bsdf_eval_mis_bump_one`（`_surface_shader_bsdf_eval_mis` 循环里的一个闭包，代替原来的 `bsdf_eval_mis_one`；后者签名在冻结标记里，没有调用者了，留着），采样一侧在 `surface_shader_bsdf_sample_closure` 里。同在这两处的阴影终止偏移（`shift_cos_in`）没有移。
- 函数级比对加两项：`ensure_valid_specular_reflection`、`bump_shadowing_term`（`../fncheck/registry.mjs`，标准答案程序 `../fncheck/cycles/ref.cpp` 调 Cycles 的同名函数；凹凸阴影项的着色点按三角形、标志开着填）。

着色点的平滑法线 `sd.N` 由此从「已写未读」变成已落地。这一步有意改变渲染结果：光滑金属与电介质高光在轮廓附近变亮，回归基线要重记。冻结标记升到 1.2.1（只加函数，不算破坏）。

### 灯：直接光、前向命中、灯组与灯光链接照 Cycles

场景包里的三种灯（矩形纯光、点光、平行光）的直接光与材质采样打中灯，从上游的灯光函数换成照 Cycles（Blender v5.2.3）的做法；灯组与灯光链接生效；阴影射线的起点照 Cycles 避开明暗交界线。

- `../shaders/area_light.wgsl`（Apache-2.0）加：`point_light_sample`、`point_light_eval_from_intersection`（`kernel/light/point.h:18-80`、`:154-180`，只移不是球形的那一条路：Blender 新建的点光开着 soft falloff，`is_sphere` 为假）、`sun_light_sample`、`sun_light_eval_from_intersection`（`kernel/light/sun.h:34-48`、`:76-89`）、`shadow_ray_smooth_surface_offset`、`shadow_ray_offset`（`kernel/light/sample.h:169-263`；三角形的顶点与顶点法线、物体的几何偏移作参数传进来，顶点在世界空间，相当于 `SD_OBJECT_TRANSFORM_APPLIED`），以及它们用的 `sample_uniform_cone`（`kernel/sample/mapping.h:125-171`）、`ellipse_sample`、`disk_light_sample`、`light_pdf_area_to_solid_angle`（`kernel/light/common.h`），逐行移植。`../shaders/util.wgsl` 加 `fast_atan2f`、`vector_angle`（`util/math_fast.h:309-342`）。函数级比对加六项（`../fncheck/registry.mjs`；标准答案程序 `../fncheck/cycles/ref.cpp` 调 Cycles 的同名函数，起点偏移一项照真的内核数据填一个三角形：顶点、角法线的压缩码、物体）。
- `shaders/light.wgsl` 的 `direct_light`：移植的闭包上，平行光与本地灯（不超过 `RIS_EXACT` 盏时逐盏；更多时挑一盏、权重乘挑中概率的倒数，走同一段：功率不全相同时按功率挑，挑中概率并进两侧多重重要性采样的权重，照 Cycles 把选灯概率并进光源一侧密度的口径，见 `lamp_pick_on`；功率全相同（及 `lamp_pick_cdf` 列的两种场景）时均匀挑、乘本地灯的盏数）照 `kernel/integrator/shade_surface.h:319-487` 的 `integrate_surface_direct_light` 逐盏算。与 Cycles 的一处有意的不同：Cycles 每个着色点按光源树（或灯的分布）抽一盏，这里每盏都采一次、选灯概率按 1，两侧的概率密度都不乘它（期望相同，噪声更小）。求值经 `surface_shader_bsdf_eval`（不再多查几何法线），权重 `power_heuristic`（`light_sample_mis_weight_nee`），不做多重重要性采样的灯材质一侧的密度当 0（`surface_shader_bsdf_eval` 认 `SHADER_USE_MIS`，`integrator/surface_shader.h:405-409`）。每盏单独夹取、单独写进颜色与它的灯组（`film/light_passes.h` 的 `film_write_direct_light` 按每条阴影射线夹）。环境一支对移植的闭包同样换成 `surface_shader_bsdf_eval` 与 `power_heuristic`。上游顶替的闭包仍按原来的提议分布挑灯（按功率挑时它光源一侧的权重同样乘挑中概率），发光三角、体积照旧。
- 前向：`bm_rect_hits` 照 `kernel/integrator/shade_light.h:19-76` 的 `integrate_light_forward` 逐盏写进灯组，只认做多重重要性采样的灯（`kernel/light/light.h:260`）；`sun_disks` 照 `kernel/integrator/shade_background.h:169-246` 的 `integrate_sun_lights`，求值与密度换成 Cycles 的 `eval_fac` 与 `pdf`，逐盏写进灯组。两侧的起点统一成路径状态的正式字段 `mis_origin_P`（没挪动的着色点；替掉上游的 `legacy.bm_x` 与 `legacy.mis_x`，发光三角一侧选灯与算距离也改从它取）。遮挡距离不再除以 0.999：光源一侧的阴影射线到灯上那一点为止，材质一侧拿「遮挡物离着色点本身的距离」与灯距比。
- 灯光链接：光源一侧的接收者是着色点的物体（`light_link_receiver_nee`），前向是 `state.mis_ray_object`（`light_link_receiver_forward`），对灯的成员掩码判（`light_link_object_match`，`kernel/light/light.h:34-78`）。集合号与成员掩码由 `src/pack.rs` 照 Blender 的建法（`source/blender/depsgraph/intern/depsgraph_light_linking.cc` 的 `LinkingData::link_object`、`end_build`、`EmitterSetMembership::get_mask`）算，集合号只到 31（成员掩码 32 位；Cycles 到 63）。
- 阴影射线的起点：先照 `shadow_ray_offset` 把着色点往交界线外挪（只对平滑着色的三角形：物体的几何偏移大于 0；场景包的网格都带逐角法线，照平滑算，几何偏移取 Blender 物体的默认 0.1，`scene/object.cpp:91-92`），再沿几何法线挪开（代替 Cycles 跳过自己的图元；Cycles 说要打中自己这个面时往光的反方向挪；之后改成照 Cycles 跳过自己的图元，见下面「矩形面光的立体角与阴影射线的起点」）。经实例放置的三角形只做线性部分（偏移只用到顶点之差；Cycles 在物体空间算抛物线再把插值的法线变到世界空间，物体不等比缩放时与这里差一点）。着色点为此加了 `inst`（放置三角形的实例记录）。
- 灯记录（`Light` / `GpuLight`）加第 6 个 vec4 `cy`（整数格）：`eval_fac`、平行光的 `one_minus_cosangle`（照 `scene/light.cpp` 的 `SunLight::copy_to_kernel`，不存 cos：张角 0.526° 时 f32 的 cos 只剩约 0.5% 的有效位）、灯光链接的成员掩码、灯组槽位与 `SHADER_USE_MIS`。强度口径不变（矩形是辐亮度、点光是辐射强度、平行光是辐照度，场景脚本的灯同口径），`eval_fac` 只存 color 里还没并进去的那部分。平行光张角取 Blender 新建灯的默认 0.526°（场景包契约没有这个字段）；点光半径 0，材质一侧的密度当 0（不做多重重要性采样）。矩形纯光去掉上游挡光板的 smoothstep 与衰减范围（Cycles 的矩形灯 spread 180° 时没有这两项）。
- 环境：场景包的世界只有常量颜色、没有入口光，照 `scene/light.cpp:548` 关掉背景灯（`src/main.rs` 的 `Job::background_light`，宿主把 `counts2[1]` 写 0）：不做环境的光源采样，材质采样逃逸时全权重计入。场景脚本那一路不变。
- 法线：场景包的顶点法线照搬 Cycles 内部的存储精度（16 位八面体编码，`util/types_normal.h`；同步时编码 `blender/mesh.cpp:672`、`:765`；单使用者的网格照 `scene/object.cpp:1172-1238` 的条件、`scene/mesh.cpp:552-585` 的次序把物体变换烘进法线码；着色时的 SIMD 版解码 `geom/attribute.h`）。宿主一侧在 `src/pack.rs` 的 `kernel_geometry` 里过一遍，见 `STRUCTURES.md` 第 48 条；函数级比对逐组对 Cycles（`../fncheck/registry.mjs` 的 `packed_normal_*` 三项）。
- `render-pack --passes` 请求场景包里的全部灯组，出 `lightgroup-<名>.f32`，通道声明里是 `lightgroup:<名>`（文件名里冒号换成连字符）。

场景脚本那一路的画面也变了：逐盏夹取（上游的亮度夹取 `misc.x` 现在逐盏用）、矩形灯去掉挡光板、带半径的点光照 Cycles 按圆盘采样、环境一支对移植的闭包不再查几何法线。点光的衰减范围与聚光锥（上游的附加项）照旧乘在强度上。
### 矩形面光的立体角与阴影射线的起点

两处单精度的做法，第 4 级低粗糙度高光的对拍里查出来的。

- `../shaders/util.wgsl` 的 `safe_asinf`（`util/math_base.h:552-555`）不再调内建 `asin`，换成自己写的级数（|x| ≤ 0.5 用泰勒级数，|x| > 0.5 用半角公式，π/2 拆高低两位）：Cycles 在处理器上用 C 库的 `asinf`，近乎正确舍入；显卡内建 `asin` 的误差随输入位置光滑变化，面光立体角的四个 `asin` 相加抵消时整片同号地偏。这是写法的替换，不是 Cycles 的式子；理由与三种写法的比较见 `STRUCTURES.md` 第 49 条。函数级比对加 `safe_asinf_ulp_bias`（对 C 库 `asinf` 的分段平均偏差，以末位计）守着这个选择，负对照是改回内建 `asin` 必须判不过。
- `../shaders/area_light.wgsl` 的 `area_light_rect_sample`（`kernel/light/area.h:19-102`）：**对 Cycles 原式的有意偏离**。做概率密度 1/S 的那个 S 在远场换成 Van Oosterom–Strackee 的两个三角形（北冥新加的 `rect_solid_angle_pdf_S`），带分母大于 0 的守卫（前面的点积判断成立时恒真，留着防以后改了点积判断）；采样映射与退到平面近似的判断照旧用原式。理由：原式的 S 在远场是大数相消，Cycles 在处理器上也带着单精度偏差（像素抖动平均之后仍在），显卡上偏差更大、形状不同（随位置光滑变化），见 `STRUCTURES.md` 第 50 条。函数级比对登记表（`../fncheck/registry.mjs` 的 `area_light_rect_sample_far`、`_near`）写着同样的理由；远场一项比的是标准答案程序里照原式在双精度里算的真值（`area_light_rect_solid_angle_f64`）。
- `../shaders/util.wgsl` 加 `sincosf`，`area_light_rect_sample` 的采样映射（`kernel/light/area.h:67`）里的 `cosf(au)`、`sinf(au)` 改调它，不调内建 `sin`、`cos`：Cycles 在处理器上用 C 库的 `sinf`、`cosf`，近乎正确舍入；显卡内建的误差随输入位置光滑变化，采样点整片同号地挪。这是写法的替换（Cody–Waite 两段约简加泰勒级数），不是 Cycles 的式子；理由与写法的比较见 `STRUCTURES.md` 第 53 条。函数级比对加 `sincosf`（逐组对 C 库）与 `sinf_ulp_bias`、`cosf_ulp_bias`（分段平均偏差，以末位计），负对照是改回内建必须判不过。
- `../shaders/util.wgsl`（Apache-2.0）加 `ray_triangle_intersect_self`（`util/math_intersect.h:252-276`）与 `ray_offset`（`kernel/bvh/util.h:64-88`），`../shaders/area_light.wgsl` 加 `integrate_surface_ray_offset`（`kernel/integrator/shade_surface.h:42-93`，只移三角形那一支；Cycles 从着色点取顶点、按物体的逆变换把射线变过去，这里顶点与变过去的射线作参数传进来），逐行移植。函数级比对加三项，逐位对 Cycles（标准答案程序调 Cycles 的同名函数，最后一项照真的内核数据填一个三角形）。
- `shaders/light.wgsl` 的 `shadow_ray`（替掉 `shadow_origin`）：阴影射线照 `kernel/light/sample.h:225-311` 的 `light_sample_to_surface_shadow_ray` 与 `shade_surface.h:439-441`（直接光）接着调的 `integrate_surface_ray_offset` 建，不再沿几何法线挪开（上游的 `offset_origin`）；`shaders/intersect.wgsl` 加 `trace_self`，软件求交跳过自己的图元，`shaders/trace_hw.wgsl` 的 `trace_opaque` 在同一个查询语句里步过自己（`kernel/bvh/util.h` 的 `intersection_skip_self` 的效果；做法见 `STRUCTURES.md` 第 51 条）。
- `shaders/shader.wgsl` 的 `shader_setup_from_hit`：三角形上的着色点照 `kernel/geom/triangle_intersect.h:123-143` 的 `triangle_point_from_uv`（`triangle_shader_setup` 在 172 行调它）用命中的重心坐标重建，`tri_a + u·(tri_b − tri_a) + v·(tri_c − tri_a)`，不再取上游的 `o + d·t`。`shade_surface.h:42-93` 的 `integrate_surface_ray_offset`「自交测中就不抬」以这个点落在自己的三角形上为前提。有意偏离与前提：Cycles 把只被一个物体用的静态网格的变换烘进顶点（`SD_OBJECT_TRANSFORM_APPLIED`），在世界空间里插值；北冥的软件求交同样在铺进世界空间的三角形上插值，硬件求交的模型实例在模型空间插值再乘实例矩阵（重心坐标是硬件在模型空间里给的，与它配套），舍入次序与 Cycles 不逐位相同。硬件求交那条路自交测试用宿主一侧算的逆矩阵行（`proc_point`、`proc_dir`）把射线变进模型空间，驱动求交用它自己从实例矩阵求的逆，两者不保证逐位相同（Cycles 的注释要求逐位相同）；驱动的逆在命中时可以从已确定的命中取到（`world_to_object`），没有带进着色点；实测影响见 `STRUCTURES.md` 第 52 条。过程几何照旧取 `o + d·t`。继续弹射的射线（1.2.7 起从这个点出发，见下一条）与上游顶替那一路的起点（从这个点挪开，挪法不变）跟着变。
- `shaders/integrator.wgsl` 的继续弹射（1.2.7）：材质采样之后的下一段射线照 `kernel/integrator/shade_surface.h:577-582`（`integrate_surface_bsdf_bssrdf_bounce` 不带穿透标签的那一支）建，起点是着色点本身经 `integrate_surface_ray_offset`（`shade_surface.h:42-93`，自交测中不抬、测不中抬 `ray_offset`），`tmin` 为 0，不再沿几何法线挪开（上游的 `offset_origin`）；反射与透射同一个式子。求交跳过出发处的图元照 `kernel/integrator/intersect_closest.h:382-385`（`ray.self` 取上一次命中，`light_object`、`light_prim` 为空）：`Ray` 的 `self_object`、`self_prim` 接上、加 `self_inst`，主循环的 `trace` 前记进 `trace_self`、测完清（新函数 `surface_ray_P`）。软件求交在叶子里跳过，硬件求交经已有的 `trace_opaque_from` 步过（不新增光线查询的源码位置）。介质散射点不跳过（Cycles 的散射点 `sd->prim` 是 `PRIM_NONE`，`shade_volume.h:2628-2644`）。不照搬的：Cycles 的穿透一瓣（`LABEL_TRANSPARENT` 只挪 `tmin` 到 `intersection_t_offset(sd->ray_length)`）这里没有对应的闭包，镂空在 `trace` 里步过，不动；过程几何照旧沿几何法线挪开、不跳过自己（同阴影射线）；从面上出发时恰好 `t = 0` 的相邻三角形 Cycles 收，软件求交照旧只收 `t > 0`（第 46 条）、不收，硬件求交的查询从 `tmin = 0` 起、收。上游的 `offset_origin` 别处照旧：`light.wgsl` 的 `light_origin`（玻璃背面）、`sun_light`、`direct_light`（上游顶替的闭包与发光三角的阴影射线起点）、`shadow_ray` 里过程几何一支，`intersect.wgsl` 的 `glass_tr`（阴影射线穿玻璃逐层步进）。读数见 `STRUCTURES.md` 第 61 条。

### GGX 求值的半向量、着色法线与圆盘映射

三处单精度的写法，第 4 级平行光照抛光金属的对拍里查出来的；都是写法的替换，不是 Cycles 的式子。

- `../shaders/microfacet.wgsl` 的 `bsdf_microfacet_eval_ggx` 与 `bsdf_microfacet_eval_ggx_generalized_schlick`（`kernel/closure/bsdf_microfacet.h:726`）：半向量的 1/|H| 不照原式写成 `safe_divide(1.0, len_ccl(H))`，改调 `../shaders/util.wgsl` 新加的 `inverse_len`（内建 `inverseSqrt` 再做一次牛顿迭代，|H| 为零时给 0，与原式相同）。Cycles 在处理器上 `sqrtf` 与除法都正确舍入；显卡上照原式写，1/sqrt 被编成近似指令，结果偏向一边，`bsdf_D_ggx` 的 1 − cos_NH² 在半向量贴近法线时相消，把 cos_NH 的偏差放大约 4/alpha² 倍，抛光金属上整片高光同号地偏。理由与读数见 `STRUCTURES.md` 第 54 条。函数级比对加 `bsdf_microfacet_eval_ggx_peak_bias`、`bsdf_microfacet_eval_ggx_generalized_schlick_peak_bias`（镜面峰上 cos_NH 的平均偏差，以末位计）守着这个选择，负对照是改回原式必须判不过。
- `../shaders/util.wgsl` 的 `polar_to_cartesian`（`util/projection.h:30-33`）不调内建 `cos`、`sin`，改调已有的 `sincosf`：Cycles 在处理器上用 C 库的 `cosf`、`sinf`；显卡内建的误差随输入位置光滑变化，同心圆映射（平行光的锥、点光与面光的圆盘、GGX 可见法线采样）取的点整片同向地挪。调用方只有 `sample_uniform_disk`，phi 在 [−π/4, 3π/4]，在 `sincosf` 的有效范围里。理由同 `STRUCTURES.md` 第 53 条。
- `shaders/shader.wgsl` 的着色法线（插值法线与法线贴图，`triangle_smooth_normal` 一类，`kernel/geom/triangle.h:162`）不用内建 `normalize`，改调 `../shaders/util.wgsl` 新加的 `normalize_unbiased`（乘 `inverse_len`）：Cycles 在处理器上用正确舍入的 `safe_normalize`；显卡内建的 `normalize` 同样偏向一边，|N| 的偏差原样进 cos_NH，经同一处相消放大。理由与读数见 `STRUCTURES.md` 第 55 条；函数级比对加 `normalize_unbiased_len_bias`（|N| − 1 的平均偏差，以末位计）守着，负对照是改回内建必须判不过。

### 像素滤波与夹取

照 Cycles（同一提交）把像素滤波与贡献的夹取接进内核，只在 `render-pack` 一路由命令行打开（参数见 [README.md](README.md)「读场景包」）。不加这些参数时内核与加它们之前逐字相同，渲染结果逐位不变。

- `src/pixel_filter.rs`（新文件，Apache-2.0）：宿主一侧建像素滤波的重要性采样表，照 `scene/film.cpp` 的 `filter_func_box`、`filter_func_gaussian`、`filter_func_blackman_harris`、`filter_table`（建表前高斯的宽度乘 3、Blackman-Harris 乘 2）与 `util/math_cdf.h`、`math_cdf.cpp` 的累积分布求值与反函数（对称的一支）逐行移植，全用 f32、次序照原式。`fncheck-host` 子命令把这几个函数交给函数级比对外壳逐项比 Cycles 自己建的表。
- `../shaders/imaging.wgsl`（新文件，Apache-2.0）：查表 `filter_table_read`（`kernel/util/lookup_table.h` 的 `lookup_table_read`，用法照 `kernel/camera/camera.h:460-465`）；夹取 `film_clamp_light`（`kernel/film/light_passes.h:126-148`，开了 `__CLAMP_SAMPLE__` 的那一支）与它用的 `isfinite_safe`、`ensure_finite3`（`util/math_base.h`、`util/math_float3.h`）。表放在哪里归调用方：本文件只调 `filter_table_value(i)`。
- `shaders/pathtrace.wgsl`、`src/gpu.rs`：全局参数末尾追加第四块 `filter_table`（`KernelFilterTable`，257 个 vec4：一个「查不查表」的标志、三格预留、1024 个数）；两个编译开关 `pixel_filter`、`sample_clamp`（`KernelVariant` 的两个字段，`FilmSwitches::of` 按全局参数决定，管线与着色器按它分开缓存）。起先写成运行时分支，不开的场景回归有 174 处不同（白炉读数差 1e-11 量级），所以放到编译开关后面。
- `shaders/film.wgsl`：`filter_table_value` 读全局参数的表；`film_clamp_contribution` 把两个上限里是 0 的换成浮点最大值再调 `film_clamp_light`。`shaders/integrator.wgsl` 的主循环在 `sample_clamp` 的变体里，十一处 `film_add_light` 之前各夹一次，弹射数照 Cycles 各调用处的口径（直接光用顶点号；发光、背景、雾、介质发光用顶点号减 1）。相机光线在 `pixel_filter` 的变体里拿像素滤波的两个随机数查表得到像素内的偏移，每个样本的权重是 1。
- `src/main.rs`：`render-pack` 的 `--pixel-filter`、`--filter-width`、`--clamp-direct`、`--clamp-indirect`、`--filter-glossy`（`CyclesFilm`）。两个夹取上限写进全局参数时乘 3、滤光泽写 1 / 用户值，照 `scene/integrator.cpp:269`、`:311-315`；用户给 0 时写 0（关），Cycles 在那里写浮点最大值。`render-pack` 一路把上游的亮度夹取 `misc.x`（原来是 `NativePreset::firefly_clamp` 算的 2^EV × 预设的 `clampIndirect`，场景包的曝光恒为 EV 0，所以电影预设是 64、预览 16）写成浮点最大值：物理参考是不夹的。
- 函数级比对外壳（`../fncheck/`）加成像一组：三个滤波函数、三种建表、三种查表与夹取，标准答案程序直接调 Cycles 的真函数（`scene/film.cpp` 里的 static 函数由 `cycles/build.mjs` 从源码缓存原样截出，不进仓库）。第 2 级在 `../chassis/imaging.mjs`：刀口剖面对 Cycles 表给出的分布，夹取经粗糙度 0 的金属（奇异闭包）看天空。

### 路径状态与光线

上游的路径状态散在各处：十几个模块级的私有量（当前顶点号、镜面路径标志、几样直接光的中间量、随机数的种子与样本号等），加主循环里的一组局部量（通量、上一次采样的概率密度、几个玻璃标志、射线锥）。这一步把它们收成两个结构，渲染结果不变（逐位）。

- `shaders/integrator.wgsl` 开头：路径状态 `PathState`，一个模块级的私有变量 `state`，所有函数直接读写。字段名照 Cycles 的 `IntegratorState.path`（像素下标、样本号、弹射数、四个分类计数、`rng_pixel`、`rng_offset`、`flag`、`mis_ray_pdf`、`min_ray_pdf`、`continuation_probability`、`throughput`、`visibility`、`mis_ray_object`）；照 Cycles 没有对应的上游状态圈在 `state.legacy`（`PathLegacy`）里。路径标志位与可见类的位照 Cycles 的 `PathRayFlag`、`PathRayVisibilityFlag`，现在只接了「下一次打到灯不做多重重要性采样」那一位（上游的 `specular_bounce`）。
- 并进去的上游私有量：`cur_depth`（成了 `state.bounce`）、`RNG_INDEX`、`RNG_SEED`（成了 `state.sample`、`state.rng_pixel`），以及进 `state.legacy` 的 `mirror_path`、`rays_off`、`split_frac`、`dl_spec`、`dl_det`、`dl_det_spec`、`sampled_spec`、`sampled_trans`、`mis_x`、`mis_n`、`shadow_hole`、`nee_alone`、`lights_only`、`RNG_PATH`。各文件里读写它们的地方只换了名字。没有并的：求交里过程几何的调用上下文（`gdata_first`、`gdata_count`、`media_voxels`）、灯光瓦片的每像素状态（`lt_list`、`lt_list_n`、`lt_fb`）、循环守卫的计数，它们不是路径状态。
- 主循环里的 `thr`、`last_pdf`、`specular_bounce`、`behind_glass`、`bent`、`straight` 与金属接线加的 `bm_surf` 换成 `state` 的字段。
- 新写入、暂时没人读的四项：`min_ray_pdf`、`mis_ray_object`（每次弹射处写）、`visibility`（初值与每次弹射后的更新，在新加的 `path_state_next` 里，只有骨架）、`rng_offset`。分类计数只定义。`src/gpu.rs` 的测试 `path_state_is_written` 锁住两个结构的字段名单，并查这四项的写入语句都在。
- 光线 `Ray`（起点、方向、`tmin`、`tmax`、`time`、`self_object`、`self_prim`（1.2.7 加 `self_inst`）、射线锥的两个量），主循环的 `o`、`d`、`cone_w`、`cone_a` 换成它的字段。相机光线的算式原样留在 `main` 里，算完填进 `Ray`。上游 `trace` 的签名没动。
- `shaders/intersect.wgsl`：「只查同一个物体、返回至多 4 个命中」的问法 `trace_local` 定了签名与返回的结构，函数体是空壳。

这一步踩到一处：`Ray` 里两个三维向量必须排在最后。两个向量排在前面、后面紧跟标量时，苹果显卡上两个带水的场景像素会变（相对差到 3e-4）；排到最后就逐位不变了。推测是后端把后面紧跟标量的三维向量按紧凑格式存，运算次序跟着变。

### 漫反射、光泽、透射各自的弹射上限

上游只有一个总弹射上限（主循环的 `depth == P.counts.z`），`KernelIntegrator` 里照 Cycles 的三个分类上限定义了没人读，四个分类计数没人写。照 Cycles（Blender v5.2.3）补上前三类：

- `shaders/integrator.wgsl` 的 `path_state_next` 照 `kernel/integrator/path_state.h:176-209` 按采样标签数 `diffuse_bounce`、`glossy_bounce`、`transmission_bounce`，数到上限置 `PATH_RAY_TERMINATE_AFTER_TRANSPARENT`；主循环在带这一位的表面顶点上加完路上打到的灯就停（`surface_shader.h:1262-1266`：不求闭包、不做直接光），介质里撞上就停（`shade_volume.h:1738-1742` 只衰减）。
- `src/desc.rs` 的预设加 `maxDiffuseBounces`、`maxGlossyBounces`、`maxTransmissionBounces`，不写就是 `u32::MAX`；`src/gpu.rs` 的 `Params::set_preset` 原样写进 `KernelIntegrator`。口径与 `maxBounces` 相同，都是 Cycles 内核一侧的值，界面值换过来加一（`STRUCTURES.md`「integrator」一节）。
- 预设不写这三项的场景，内核参数只多三格最大值，计数永远到不了，渲染结果逐位不变。第 3、4 级把参考包清单的总上限与三类上限都加一传进来（总上限原来直接传界面值，少了一个顶点）。
- 测试：`src/gpu.rs` 的 `bounce_limits_by_class_come_from_the_preset`（预设到内核参数），`path_state_is_written` 加查计数、置位与两处停的语句。

### 材质记录、全局参数、物体扩展表、输出缓冲

内核里进缓冲的几样格式在这里定形，给以后照 Cycles 移植闭包、灯、图案节点与接输出通道的人留好位置。渲染结果不变（逐位）。

**材质记录**（`shaders/pathtrace.wgsl` 的 `Material`，Rust 一侧 `src/scene.rs` 的 `GpuMaterial`）从 18 个 vec4 加长到 26 个，总长度从此冻结，以后只能往预留格里填。

- 第 18 格：边缘色 `specular_tint`（金属是 F82 的边缘色，非金属是乘在 F0 上的颜色）与高光等级 `specular_ior_level`。高光等级单独存，不与上游的 `params.z` 合用（两者只在折射率 1.5 时等价）；`params.z` 只给上游顶替读。
- 第 19 格是四个标量：漫反射粗糙度 `diffuse_roughness`、`flags`、图案节点表里的起点 `pattern_first` 与个数 `pattern_count`。`flags` 第 0 位是多重散射的能量补偿，第 1 位是「不走上游材质函数」，第 8 到 11 位是闭包大类（表面、自发光、透明、卡通）；位的常数两侧同名（`MATERIAL_FLAG_*`、`MATERIAL_CLASS_*`）。
- 第 20 到 25 格预留，全 0。
- `GpuMaterial` 的默认值改成手写：边缘色白、高光等级 0.5，其余 0；每个构造处都以它收尾。能量补偿那一位不在各构造处填，上传前由 `scene::with_energy_compensation` 一处按全局开关 `energyCompensation` 写；纯金属的闭包改读这一位（`ShaderInputs.flags`），上游顶替仍读全局的 `P.misc.z`。
- 纯金属的边缘色改从材质记录来（默认白，结果不变）。新加一个场景特性位 `F_SPECULAR_TINT`：场景里有材质的边缘色不是白时，材质求值才从记录读它，别的场景里内核编译期取白。原因是量出来的：一律从记录读时，F82 的 B 项不再是编译期的 0，没有金属的计时场景稳态也慢 4%（苹果显卡）。在苹果显卡上强开这一位（`THREERT_FEATURES_ON`）跑过全部回归，结果同样逐位不变。
- 库测试 `the_material_record_is_the_kernels`（`src/merged.rs`）逐字段比两侧的名字、偏移与总长度（合并布局里按 vec4 拼的那一份也比），逐个比 `flags` 各位的数值，并锁住默认值与能量补偿位的写法。

**全局参数**（`shaders/pathtrace.wgsl` 的 `Params`，Rust 一侧 `src/gpu.rs` 的 `Params`）在末尾追加三块。已有的块长度冻结；以后要加东西，在末尾再追加自己命名的一整块。

- `integrator`（`KernelIntegrator`，4 个 vec4）：字段名照 Cycles 的 `KernelIntegrator`，四类弹射上限、透明弹射的上下限、`min_bounce`、`sampling_pattern`、两个夹取、`filter_glossy`、`light_inv_rr_threshold`、`seed`、`sobol_index_mask`，外加 `pass_kind`（0 颜色样本、1 辅助样本）与 `background_transparent`。只定义、内核还没读的字段是 0。
- `seed` 里放的是用户种子过一次哈希之后的值：原来着色器里对种子现算的那一次哈希挪到了 CPU 上（`KernelIntegrator::new`），像素种子与原来逐位相同。`sobol_index_mask` 是上游写死的 `0xffff0000`，为 0 时开渲前报错。
- 这两个数起初是「已写未读」（内核还从上游的位置 `size.w` 读种子、掩码用着色器里的具名常数），因为单改读的位置在苹果显卡上会让别处的像素末位变化。换随机数编号办法的那一步（见「随机维度」，它本来就允许结果变化）把内核改成了读这两个字段；`size.w` 停写，标预留，恒 0。
- `film`（`KernelFilm`，1 个 vec4）：输出缓冲每个像素的步长 `film_stride`、灯组的起点 `film_lightgroup_first`、这次渲染请求的灯组数 `num_lightgroups`。
- `table_first_ext`（2 个 vec4、8 格）：北冥加的表的首地址（上游的 `table_first` 12 格已经占满）。登记了四个去向：物体扩展表、图案节点表、广义 Schlick 的两张能量表；后四格空闲。
- 库测试 `the_parameters_are_the_kernels`（`src/merged.rs`）逐字段比 `Params`、`KernelIntegrator`、`KernelFilm` 两侧的名字、偏移与总长度。

**物体扩展表**（`shaders/pathtrace.wgsl` 的 `ObjectExt` 与 `object_ext_at`，Rust 一侧 `scene::GpuObjectExt`，`heap::Table::ObjectExt`）：每个物体 2 个 vec4，与上游的物体表同下标、定长，首地址在 `table_first_ext` 的第一格。第 0 个 vec4 是实体编号 `entity_id`（存成浮点数值，小于 2^24）、物体标志 `object_flag`（位照 Cycles，第 3 位镜像）、接收者集合号 `receiver_light_set`、所属灯组 `lightgroup`；第 1 个是两个阴影终止偏移与两格预留。场景包读入器写实体编号与镜像位，辅助样本与覆盖率读实体编号；别的格子全是 0；各家以后只填自己的格子。

**输出缓冲 film**（`shaders/film.wgsl`，Rust 一侧 `src/gpu.rs` 的 `FILM_*`、`film_bytes`、`Gpu::film_buffer` 与读回）换掉了上游每个像素一个写死的结构（`records.wgsl` 的 `Pixel`，5 个 vec4）。

- 一块 vec4 的数组，每个像素占 `P.film.film_stride` 个。固定部分 10 个：0 颜色与样本数，1 降噪用的反照率（w 留给不透明度），2 降噪用的法线（w 留给覆盖率计数），3 上游降噪用的两个方差量（亮度的和、亮度平方的和；原来挤在反照率与法线的 w 里），4、5 上游 `--signals` 的两组，6、7 辅助样本的两格（深度、实体编号、运动矢量；法线），8、9 预留。灯组排在固定部分之后，从 `P.film.film_lightgroup_first` 起。步长与灯组的起点两侧都从全局参数读，不写死。
- film 只经三个函数读写：`film_add_light(L, bounce, 灯组槽位)` 每一次贡献调一次，把值加进这个样本的颜色（模块级私有变量 `film_sample` 的 `L`），槽位不是「无」时同一个值直接加进那个灯组；`film_write_aux(AuxSample)` 写辅助样本的两格（入口 `aux_sample` 调它）；`film_write_sample(SampleResult)` 在样本结束时写其余通道，语句是上游 `main` 末尾那一段，次序没动。主循环里原来的 11 处 `radiance += …` 改成调 `film_add_light`，槽位全填「无」，累加的次序不变。
- 灯组数是这次渲染请求的灯组数（`KernelFilm::new(组数)`），不是场景里的。开渲前按 `步长 × 16 × 宽 × 高` 算缓冲大小，超过显卡单个缓冲绑定的上限就报错，并写明这个分辨率下这次最多能要几组。`Frame` 多了 `lightgroups`（每组一层）。请求灯组的路是通的：库测试 `requested_lightgroups_leave_the_picture_alone` 把同一个场景不请求、请求 2 组各渲一遍，颜色、反照率、法线、方差逐位相同，两个灯组全 0。
- 步长由 Rust 一侧向上取到 4 的倍数（64 字节）：不请求灯组时是 12，不是 10。这是量出来的：苹果显卡上步长 10、11 的稳态比步长 12、16 慢 5%（同样只写前四格），每个像素的记录对不齐 64 字节时写起来就慢。多出来的格子没人读写；代价是缓冲大两成，个别分辨率下能请求的灯组数少至多 3 个（4K 下不变，仍是 6 个）。
- `film_write_sample` 里四格先都读出来再写回去（读一格写一格地交替，苹果显卡上稳态慢约 1%）。
- 降噪、`--hdr`、图像输出、`--signals` 读的还是颜色、反照率、法线、两个方差量与那两组，结果不变（三个场景开、关降噪各渲一遍，图像、`--hdr` 与三份 `--signals` 输出逐字节相同）。
- 辅助样本与覆盖率（冻结标记 1.1.0）：内核的第二个入口 `aux_sample`（编译开关 `aux` 的变体里才有），过像素中心打一条针孔射线，只求交与取几何量，写深度、实体编号（读物体扩展表）、相机空间的着色法线，经 `film_write_aux` 覆盖写辅助两格。`Gpu::render` 要辅助层时用 `aux` 的变体，在清零之后、第一个颜色样本之前从这个入口调度一次（起先是 `main` 开头按 `P.integrator.pass_kind` 分支、覆盖率每次都数，英伟达显卡上不要辅助层时稳态慢 4% 到 5%，所以拆开）。路径状态加了 `first_hit_object`（相机射线首次命中的物体），`aux` 的变体里 `film_write_sample` 拿它的实体编号与辅助那一格比，相等就给 `FILM_DENOISE_NORMAL.w` 加 1；不透明度（`SampleResult.alpha`，背景对相机不可见而相机射线没打到时 0）累加在 `FILM_DENOISE_ALBEDO.w`。这三处都只写各通道的 w 与新的两格，颜色、反照率、法线、方差的写法没动：两台机器上回归基线逐位相同，库测试 `requested_lightgroups_leave_the_picture_alone` 另查要辅助层时颜色、反照率、法线逐位相同。
- motion 层（冻结标记 1.2.1，输出通道契约 0.2.0-draft 的 5.6）：`aux_sample` 另把命中点（世界坐标）与物体表下标加 1 写进预留的第 8 格 `FILM_AUX_HIT`（`AuxSample` 加 `hit`），读回进 `AuxLayers::hit`。另一帧的位置与投影不在内核里算：新文件 `src/motion.rs`（北冥新写，MIT）在宿主一侧用双精度求刚体的 M_G × M_F⁻¹ × X 与两次投影（相机的基照 `scene::camera_data` 的取法），`pack::motion_step` 把场景包的实例行对到内核的物体表下标，`main.rs` 的 `write_passes` 写 `motion.f32` 并在通道声明里列出 `motion`。只多写一格，颜色、反照率、法线、深度、编号、覆盖率的写法没动。
- 库测试 `the_film_layout_is_the_kernels`（`src/merged.rs`）逐个比两侧的位置常数，查 film 只在 `film.wgsl` 里下标、步长只在一处乘，并锁住缓冲大小的算法与报错。

### 随机维度

发生器没有换（打乱索引加 Owen 扰动的 Sobol，上游与 Cycles 的盐值逐个相同）。换的是「哪个决定用哪一维」的编号办法、每个像素的种子，以及哪几个决定照 Cycles 取数。分两步做。

第一步只引入接口，渲染结果不变（逐位）：`shaders/sample.wgsl` 新增 `path_rng_1D`、`path_rng_2D`、`path_rng_3D`（对应 Cycles 的 `path_state_rng_1D` 到 `3D`）、分支版 `path_branched_rng_2D` 与维度的枚举 `PRNG_*`；上游的 `rng_dim` 改名 `rng_legacy`，原样返回旧编号。

第二步真正换，渲染结果随之改变（每个像素拿到的是另一串随机数；期望不变，按多个种子的均值判）：

- **编号**。上游是「路径号、顶点号、槽位拼成一个数」。现在照 Cycles 是「偏移加枚举」：路径状态里的 `rng_offset` 初值 16，每弹射一次加 16（`PRNG_BOUNCE_NUM`；介质里散射一次也加），编号 = `rng_offset` 加 `PRNG_*`。相机的两个决定不加偏移，直接用 `PRNG_FILTER`（0）与 `PRNG_LENS_TIME`（1）。枚举的数值照 Cycles 的 `PathTraceDimension`；每次弹射的 16 个位置里，0 到 5 有名字，6、10、11 是 Cycles 给路径引导的（这里不做、也不另作他用），7、8、9、12 到 15 空闲，取用须登记。
- **照 Cycles 取数的决定**：相机的像素滤波（`PRNG_FILTER` 的 2 维）与镜头（`PRNG_LENS_TIME` 的 3 维里后两个；第一个是时刻，现在不用）、俄罗斯轮盘（`PRNG_TERMINATE`）、表面散射（`PRNG_SURFACE_BSDF` 的 3 维：前两个定方向，第三个选闭包并复用；现在只有纯金属的微表面闭包用它，上游顶替闭包仍从上游的随机数里取）。镜头的两个数仍按上游的办法映到圆盘上。Cycles 在样本号为 0 时把像素滤波固定在像素中心，这里不照搬。
- **三个名字空间按编号的最高两位分开**，按构造互不相撞：照 Cycles 编号的最高位是 0；`rng_legacy(槽位)`（`rng_offset` 加槽位过一次哈希）最高两位是 10；上游在一个决定里再分子流的 `rng_sub` 最高两位改成 11。上游还没有照 Cycles 移植的决定（方向光、本地灯、发光体、环境光、雾、介质，上游顶替闭包自己的选瓣与方向）全部走 `rng_legacy`，新写的代码不许用它；哪个决定移植完了，就把它的槽位删掉、改用 `PRNG_*`。上游对父编号异或 `0x40000000`、`0x80000000` 派生兄弟流的写法原样保留（只当 `rng_sub` 的输入）。介质跟踪用的白噪声（`rng_hash`）的编号都从 `rng_sub` 来，种子与样本号读路径状态。相机与俄罗斯轮盘原来的两个槽位（0 与 2）退役，不再给别的决定用。
- **像素种子**照 Cycles 的 `path_rng_pixel_init`：像素坐标的二维哈希 `hash_iqnt2d` 异或全局种子，不再是上游的三重哈希。`hash_iqnt2d` 照 Cycles 的 `util/hash.h` 移植，放在新文件 `shaders/hash.wgsl`（Apache-2.0，CPU 上的同一份在 `src/cycles_hash.rs`）。全局种子读 `P.integrator.seed`（用户种子在 CPU 上过一次哈希之后的值）。
- **索引掩码**仍是上游写死的 `0xffff0000`，改从 `P.integrator.sobol_index_mask` 读；着色器里那个同值的常数删了。分支版取数把样本号乘以分支数，所以它的有效样本数是 65536 除以分支数，超过后重复同一批点；换掩码算法的人一并处理。
- `src/sample.rs`（发生器在 CPU 上的镜像）跟着加了 `rng1`、`rng3`、`rng_pixel`、`rng_legacy`、`rng_sub`；测试 `the_shader_is_this` 在显卡上把 `rng_legacy`、`rng_sub`、像素种子、`path_rng_*` 与分支版都对了一遍。
- 新测试 `the_dimension_ids_are_distinct`（纯 CPU）：照各着色器里的用法枚举弹射 0 到 64 的编号（照 Cycles 的每次弹射 16 个位置加相机 2 个；16 个上游槽位；各槽位之下登记过的子流序号区段），断言照 Cycles 的编号都小于 2^31、三个名字空间的最高两位各是各的、全部编号互不相同。测试里的常数就是子流序号区段的登记表（方向光 8 盏、本地灯 64 盏、本地灯候选 8 个加灯光瓦片候选 16 个、发光体候选 16 个），加槽位、加子流都要同步改它。

**这条测试管不到的一块**：介质跟踪每一步的白噪声编号（`media_tr` 与 `media_track` 里按步数 `rng_sub` 出来的）。它们挂在每一条阴影射线的编号之下，照上面的区段枚举约有八十万个（6,240 条阴影射线，每条 4 个介质各 32 步），而 `rng_sub` 的编号只有 30 位，「全部互不相同」按生日界做不到。实际试过把区段缩到方向光 4 盏、本地灯 16 盏、介质 2 个、每条射线 4 步，连跟踪步一共 23,098 个编号，就已经有一处：第 3 次与第 55 次弹射的两条阴影射线各有两步互相撞号。所以测试对它们只查「同一条射线之内互不相同」（介质 4 个、每个 32 步），不同射线的跟踪步之间每一对相撞的概率是 2^-30，没有保证。这不是换编号带来的：上游的子流编号原来是 31 位，同样没有这个保证。

### 三角形求交与三角形缓冲

网格两个三角形的公共边上，相机射线会从缝里穿过去（两个三角形都判不中）。软件求交（Compute BVH 回退）的原因是上游的 Möller–Trumbore：闭区间、无容差，一个三角形算出 u + v 略大于 1、另一个算出 v 略小于 0 时两个都不中。换成照 Cycles 移植的那一个，并改三角形缓冲的存法：

- `../shaders/util.wgsl`（Apache-2.0）加 `ray_triangle_intersect` 与它用的 `ray_triangle_dot`、`ray_triangle_cross`、`ray_triangle_reciprocal`（`util/math_intersect.h:116-222`，不带 SIMD 的那一支），返回 `TriangleHit { hit, u, v, t }`。函数级比对外壳加两项：逐组对 Cycles 比（输入专门生成贴边、贴顶点、被 tmax 截掉的射线，只在单精度条件良好的区域里逐组比），与防水（共用一条边的两个三角形，射线打在公共边上、穿过曲面，必须有一个打中；上游的 Möller–Trumbore 在这一项里漏 13%）。
- `shaders/intersect.wgsl`：`intersect_tri` 调 `ray_triangle_intersect`，签名与接受的范围（`0 < t < tmax`）不变；`glass_at` 的边向量现算。
- `src/lib.rs`：三角形缓冲（`tri_verts`）每个三角形存三个原顶点（第一行的 w 照旧是标志位），不再存 v0、e1、e2；发光三角形（`GpuEmitterTri`，它自己仍存 v0、e1、e2）从顶点算边，与原来是同一次单精度减法。`src/ltree.rs` 的 `tri_vertices` 直接取三行；`src/gpu.rs` 的硬件 BLAS 直接用原顶点建，不再由 v0 + e1 还原。
- `shaders/shader.wgsl`：读边向量的三处（`shader_setup_from_hit`、`mat_in_at`、`surface`）现算 v1 − v0、v2 − v0（实例的三角形先在模型空间里减，再变换，与原来的次序相同）。

苹果显卡的硬件求交器本身在公共边上也漏，改不了，记在 [STRUCTURES.md](STRUCTURES.md)「与 Cycles、与上游不一样的地方」第 47 条。

### 图案节点：倒角、环境光遮蔽、平滑阶梯、混合

场景包的四种图案节点原来只读只校验、不生效，现在照 Cycles（Blender v5.2.3）求值。只有带图案节点的场景包会走到这段代码（场景特性位 `F_PATTERN`，别的场景编译期去掉），其余场景渲染结果不变。

- `src/pack.rs`：`pattern_table` 把每个材质的节点编成图案节点表（每个节点 2 个 vec4，格式见 `STRUCTURES.md`「材质记录」），`build` 填材质记录的 `pattern_first`、`pattern_count`；`pack-info` 的 `notApplied.pattern` 变成空表、另列 `patternMaterials`。`src/heap.rs` 加第 16 张表 `Patterns`，首地址在 `table_first_ext[0].y`；`src/gpu.rs` 加场景特性位 `F_PATTERN`（第 29 位）。
- `shaders/shader.wgsl`：`shader_eval_inputs` 在贴图与材质函数之后、闭包之前调 `shader_eval_pattern` 依次求值。倒角照 `kernel/svm/bevel.h` 的 `svm_bevel`（三轴取盘、三次 BSSRDF 采样、只查同一个物体、按三轴幂启发式与距离的概率密度比加权、模糊的间接光线上早退），输出换闭包用的法线；遮蔽照 `kernel/svm/ao.h` 的 `svm_ao`（余弦半球、`onlyLocal` 为真只查同一个物体、为假打阴影的问法），法线输入是着色法线；平滑阶梯照 `smoothstep`（经 `map_range.h` 的 SMOOTHSTEP 一支），混合的底色照 MixRGB 的 MIX、金属度与粗糙度照 MapRange 的 LINEAR（标准答案机把场景包接成的 Blender 节点图）。
- `shaders/intersect.wgsl`：`trace_local` 从空壳变成实现（软件求交一次遍历按物体号过滤；硬件求交从固定起点按距离步进，每步从上一个命中距离之后的下一个 f32 查起，`shaders/trace_hw.wgsl` 为此加了带起始距离的 `trace_opaque_from`，`trace_opaque` 改成调它、行为不变），收命中照 Cycles 处理器一侧的规则；`LocalHit` 加 `inst`，`num_hits` 改成照 Cycles 的命中总数。
- `shaders/hash.wgsl`：加 `hash_uint3` 与线性同余发生器，倒角的 `lcg_state_init` 用。
- `shaders/sample.wgsl`：`path_branched_rng_2D` 的点的打乱只用维度的种子（蓝噪声图案的取法，理由与读数见 `STRUCTURES.md`「与 Cycles、与上游不一样的地方」第 57 条）。这个函数之前没有调用者，改它不动别的场景。
- 第 4 级（`../chassis/level4.mjs`）把 l4/d（倒角、遮蔽）、l4/e（镜面地面）改成判，加形状量具（`../../../verify/gauges.mjs`，线在阈值文件 `floor-gate.json` 的 `level4` 一段）与两项负对照（倒角不起作用、遮蔽恒为 1）；倒角、遮蔽、镜面地面与 03B 零件另记降噪前后的差距与地板。硬件求交下局部多命中的不一致率用 `../chassis/localhits.mjs` 量。

### 四样内部结构的冻结

上面几节定下来的四样东西（材质记录、光线负载、随机维度、输出通道）合成了一份条文 [STRUCTURES.md](STRUCTURES.md)：每个字段的名字、类型、含义、谁写谁读与状态，两类结构各自的规矩，编号登记表，与 Cycles、与上游不一样的地方，判据，还没接的东西各等谁来接，以及改动的规矩。上面几节讲的是「相对上游改了什么、为什么这样写」，条文讲的是「现在是什么样、以后怎么改」；两处对不上时以代码为准。

这一步不改内核的行为（两台机器上回归基线逐位相同），加的是标记与检查：

- 冻结标记 [FREEZE.json](FREEZE.json)：四样结构、版本、冻结日期、条文与登记表的位置、改动的规矩，并按文件钉住着色器里的结构定义（去掉注释与空白之后的摘要）、常数（类型与数值的原文）与函数签名。[../chassis/freeze.mjs](../chassis/freeze.mjs) 从源码重算了比：标记在且一致退出 0，否则 4；名字属于登记类的常数（闭包种类号、材质标志位、路径标志位、随机维度、输出缓冲的位置等）声明了而没进标记也算不一致：这一条扫的是内核 `shaders/` 下的全部着色器加共用目录里编进内核的四个着色器（其中 `../shaders/util.wgsl` 放着四个采样标签，也钉进了标记），不只是标记已经钉住的文件；声明不写类型、前面带属性、写在一行里的第二个，都认。有意改了结构之后用 `--update` 重写钉住的值，标记的差异随改动一起提交。
- `src/merged.rs` 的四条测试：`the_closure_kinds_keep_their_numbers`（闭包种类号的快照：已有的数值不许变，新种类要先登记）、`the_bounce_stride_is_the_kernels`（每次弹射占的随机维度个数两侧同值）、`call_structs_are_not_built_by_position`（只活在一次调用里的结构没有位置式构造，按内核源码全文查；名字与括号之间有空白也认）、`closures_are_indexed_by_constants`（着色点的闭包数组只按常数下标读写，按内核源码全文查）。
- `src/gpu.rs` 的 `shading_point_is_written`：着色点、闭包、材质输入值的字段名单，与它们和光线里「现在只写不读」各项的写入语句，做法同 `path_state_is_written`；两条都按出现次数查写入语句（同一句有两处的，少一处也红）。
- [../chassis/freeze.test.mjs](../chassis/freeze.test.mjs)：仓库里的标记与代码一致；检查认得出该认的改动；条文提到了标记钉住的每个名字；照 Cycles 取值的常数（路径标志位与可见类、随机维度的枚举与每次弹射的个数、菲涅耳种类、着色点与物体的标志、采样标签）与 Cycles 头文件里的同名枚举逐个相等。最后一项要本机有函数级比对用的 Cycles 源码缓存，没有就跳过。
- 两处着色器只改了注释：`shaders/shader.wgsl` 开头指向条文；`shaders/closure.wgsl` 的例外清单补上灯光一侧直接读材质记录的几个上游函数。

### 规模：分段计时、镜像共用网格、BLAS 跨帧复用

- `src/main.rs`：`pack-info` 加 `--upload N`：同一个进程里从第 k 帧起逐帧建场景、整理三角形、传上显卡（含加速结构），不渲，stdout 多一段 `upload`，每帧一行分段秒数。
- `src/gpu.rs`：`upload` 多报展开三角形（`blas_verts_ms`）；`Gpu::time_tlas` 开着时（只有 `pack-info --upload` 开）建完加速结构之后单独把 TLAS 再建一遍、量它，报 `tlas_build_ms` 与 `accel_minus_tlas_ms`（从展开之后到建完减去这一遍，含顶点缓冲、键、BLAS 描述、提交与等待，不只是建 BLAS）。不拆成两次提交来量：拆开之后苹果显卡上 BLAS 那一次慢了约 60 毫秒。
- `src/gpu.rs`：三角形 BLAS 跨上传复用（`Gpu::tri_blases`）：键是分组号（网格另记一个号）、建法、各段三角形数与是否不透明、各段顶点字节的 SHA-256，键相同就用上一次建好的，只建新的；每次上传之后只留这一次用到的。`upload` 多报 `blas_key_ms`、`blas_built`、`blas_reused`。库测试 `blases_are_reused_across_uploads`：再传一次全部复用、画面逐位相同；挪动一块之后那一组重建，画面与新开一个 `Gpu` 渲的逐位相同。
- 大规模实例化场景的显存（读数与量法见 [README.md](README.md)「大规模实例化场景的显存」）：
  - `src/gpu.rs`：去掉上游给实时视图原地编辑留的余量（`EditRoom`、环境变量 `THREERT_EDIT_RESERVE`），离线渲染不用。三角形 BLAS 直接从内核的三角形顶点缓冲建（`BLAS_VERTEX_STRIDE`，步长 16），不另存一份顶点；`src/lib.rs` 的 `prepare` 在硬件求交下拼装顶点时就把带非有限坐标的三角形换成原点上的三个顶点（`scene::blas_tri`）。静止的 BLAS 建完就压缩（`compact_blas`），新建的分批建（`BLAS_BATCH_TRIS`），最后一批的压缩拷贝做完才建 TLAS。`pack-info --upload` 多报各缓冲与加速结构的字节数（`accel_bytes`）。
  - 三角形属性的紧凑存法：编译开关 `compact_attrs`（`src/gpu.rs` 的 `compact_attrs`，贴图、材质函数、不透明粒子三种特性进 `F_SOURCE`；场景有拼进内核的体积函数、几何函数时不开，`Kernel::compact_attrs`、`KernelVariant::full_attrs`），`shaders/records.wgsl` 加 `TriAttrCompact`，`shaders/pathtrace.wgsl` 加 `tri_attr`，内核里读三角形属性的各处（`shaders/` 下五个文件与 `src/nodegraph.rs` 拼的分发）改经它读；`src/scene.rs` 加 `GpuTriAttrCompact`。
  - 处理器一侧：`src/world.rs` 的 `Geometry` 顶点与下标改成共享的（`Arc`），贴图坐标可以为空；`src/pack.rs` 读几何文件直接解成 32 位浮点与整数、不存全 0 的贴图坐标，每帧只另算一份法线；`src/lib.rs` 的 `prepare` 两份数组按最后的长度一次分配，另加只出一次图用的 `prepare_once`（拼完放掉池里的三角形，`src/main.rs` 出图都走它；`prepare` 照旧不动场景的池，同一份场景能再准备）；`src/main.rs` 的 `render-pack` 传上显卡之后放掉处理器这边的顶点与属性（`Gpu::render_uploaded`）。
- `src/scene.rs`：`Kind::Instanced` 的镜像副本不再平铺，与原件共用网格；加 `swap_corners`。`src/lib.rs` 的 `flatten_instances`（软件求交）对带镜像位的实例换绕序。`shaders/shader.wgsl` 的 `shader_setup_from_hit` 与 `surface`：命中实例、物体扩展表带镜像位时几何法线取反。`src/pack.rs` 的核对记录照内核的做法对调镜像实例的顶点次序。条文见 [STRUCTURES.md](STRUCTURES.md)「与 Cycles、与上游不一样的地方」第 56 条。

### 光路通道与场景包的自发光

照 Cycles 的 `kernel/film/light_passes.h`（`film_write_direct_light`、`film_write_emission_or_background_pass`）、`kernel/integrator/shade_surface.h`（第 0 次弹射写 `pass_diffuse_weight`、`pass_glossy_weight`）、`kernel/film/data_passes.h`（三类表面颜色）、`kernel/film/read.h` 与 `util/color.h`（读出时除以表面颜色的 `safe_divide_even_color`），读的是 Blender v5.2.3 的源码。条文见 [STRUCTURES.md](STRUCTURES.md)「输出通道」的「光路通道」与第 62 到 64 条。

- `shaders/film.wgsl`：编译开关 `light_passes` 下加光路通道那一块的位置常数 `FILM_LP_*`、一个样本的光路状态 `film_lp` 与 `film_lp_*` 一组函数。`shaders/pathtrace.wgsl`：`KernelFilm` 的预留格起名 `film_lightpath_first`，开头的开关表加一行。
- `shaders/integrator.wgsl` 的主循环、`shaders/light.wgsl` 的 `film_add_direct`、`film_add_forward`、`direct_light`：在加进颜色的那几处（相机命中处的表面颜色、介质里的第一次散射、背景、发光、直接光、第一次散射的份额）各加一句 `@if(light_passes)`，原有语句没动；关着这个开关时内核的源码逐字不变（库测试 `the_light_passes_switch_is_only_the_light_paths`）。`shaders/closure.wgsl` 在同一个开关下加 `surface_shader_diffuse`、`_glossy`、`_transmission`。
- `src/gpu.rs`：`KernelFilm::with_light_paths`、`FILM_LP_*`、`light_path_divide`、`Frame::light_paths` 与读回；`KernelVariant`、`FilmSwitches` 加 `light_passes`（与颜色、灯组、降噪特征合在同一趟出图；第 0 次弹射份额在 `integrator.wgsl` 中不读 `bs.eval`，多闭包散射按采样路径经 `lp_picked_closure_eval` / `lp_picked_singular_eval` 与 `surface_shader_bsdf_eval_mis` 独立复算，并在 `film_clamp_contribution` 出口加保值运行期舍入屏障、在 `render_shutter` 开渲与每个快门步上传前拒绝零 `sobol_index_mask` 以保持三家显卡同开关组合下颜色逐位相同，见 STRUCTURES.md「光路通道」）。`src/main.rs`：`render-pack --light-paths`，`write_passes` 出八个光路通道与三类表面颜色。
- `src/pack.rs`：场景包材质的 `emissionColor`、`emissionStrength` 进内核材质的发光量；`src/scene.rs` 加 `Scene::sample_emission`，`src/lib.rs` 的 `prepare` 在它为假时清空灯的列表（发光面不做直接光采样，Cycles 材质的 `emission_sampling = NONE`）。

### 坏输入的守卫

下面这些分支只在下标越界、除以零、区间反了、数不是有限的时候才走，合法场景的画面逐位不变（回归基线的第 2 级读数与上游场景两种求交的原始输出都没动）。渲图量不出这些分支在不在，着色器这几条由 `src/gpu.rs` 的 `the_kernel_guards_what_no_valid_scene_reaches` 照编出来的源码原文查，Rust 这几条各有单测。

- `shaders/light.wgsl` 的 `env_pdf`：前一格的下标先夹再读，两份内核都夹。上游只在 `strict` 的那一份里夹，桌面上留着第 0 行、第 0 列时那一次读到缓冲外面的访问（读回来的数不用）。
- `shaders/trace_hw.wgsl`：`trace` 的镂空步进越过射线终点时照没打到算，不把负的最大距离交给查询；`trace_opaque_from` 跳过自己的图元之后的那一段，起点至少是最小的规格化数（0 往上一位是非规格化数，硬件会冲回 0），起点越过终点就不再查；`trace_query` 把这次查询的起始距离 `t0` 传给 `proc_box`，起始距离之前的过程几何候选被拒绝、不覆写已经记下的命中。`shaders/intersect.wgsl` 硬件求交的 `trace_local` 改为在原射线区间直接候选枚举。
- `shaders/shader.wgsl` 的 `shader_setup_from_hit`、`surface`：退化三角形（两条边叉乘是 0）的几何法线退到朝着射线来的方向。`../shaders/util.wgsl` 的五个查表函数与 `../shaders/imaging.wgsl` 的 `filter_table_read`：下标两头都夹（Cycles 只夹上头；输入是非数值时转出来的下标可以是负的）；`../shaders/util.wgsl` 的 `make_orthonormals_tangent` 与 `../shaders/svm.wgsl` 的 `svm_node_tangent_radial`：先按最大绝对分量做尺度无关单位化与整数位有限性检查（极短/极大正交切线保持方向），并在 `svm_node_tangent_radial` 中用缩放伴随矩阵把法线拉回对象空间判共线（消除非等比实例缩放对 16 位法线量化偏角的放大，如 `x=0` 的 YZ 平面加 X 缩放 10 倍），零长、近共线或非有限输入回退到确定性正交基 `make_orthonormals(N)`（常规非退化输入逐位同 Cycles）。
- `shaders/integrator.wgsl`：轮盘赌的存活概率是 0 时结束路径，不拿通量除以它（表面、介质两处）。
- 还没做的一处：`shaders/film.wgsl` 的 `film_add_light` 应当在入口丢掉非有限的贡献（现在只有灯组不收，颜色等样本结束时整个样本清零，颜色与各灯组之和会对不上）。加这一句会让苹果显卡上 6 个上游场景的原始输出各有 1 到 488 个像素差一个末位（相对差不超过 2.4e-7），要和下一次重记回归基线一起做；`src/gpu.rs` 的 `a_non_finite_contribution_is_dropped_before_the_colour` 标着预期失败等它。
- `src/pack.rs`：`Pack::light_links` 的集合不再记成 64 位的位图，写了链接的灯可以多于 64 盏；实例表 0 行的包建得出来；相机与灯（平行光除外）的矩阵左上 3×3 行列式是 0 时报 `contract.unsupported-input`。
- `src/gpu.rs`：`film_bytes` 不收宽或高是 0 的画幅，连乘按饱和算；`Gpu::upload` 建缓冲之前先对设备的上限（`storage_fits`）；着色器模块与管线两个编译缓存各封顶 64 条，满了清掉重来。`src/main.rs`：`denoise` 的宽高相乘按溢出查，场景脚本一路宽或高是 0 时报 `usage.bad-argument`。
- `src/ltree.rs` 的 `encode`：节点的球心与半径夹在半精度浮点的有限范围里（±65504），坐标再大也不打包成无穷。

### 硬件光线查询的过程几何择近

`shaders/trace_hw.wgsl` 的 `trace_query` 不再在 AABB 候选循环内调用 `rayQueryGetCommittedIntersection` 与 `rayQueryGenerateIntersection`，改由局部变量 `(tmax, pg, pprim, pinst)` 直接维护最近过程命中（`any` 命中时仍执行 `rayQueryTerminate`），遍历结束后显式按 `pprim != 0xffffffffu && (it.kind != RAY_QUERY_INTERSECTION_TRIANGLE || tmax < it.t)` 与已提交三角形择近（无显卡厂商分支）。此改动有意修复 Vulkan 硬件求交受 naga 30 SPIR-V 后端两处缺陷（循环内查已提交命中恒返 `NONE`，以及 `rayQueryGenerateIntersection` 对 AABB 候选误用 `CANDIDATE` 句柄读距离）导致多砖块过程几何丢命中或错配材质的问题，不属上节「画面逐位不变」的纯守卫范畴（详见 [README.md](README.md) 与 `tests/hwrt_proc.rs`）。

### 运动模糊

上游的离线渲染没有运动模糊。北冥加的一版不动内核的求交与颜色样本，快门里的各个时刻全在宿主一侧建场景；只有 motion 层要内核的辅助样本多写一格（做法、口径与出处见 [README.md](README.md)「读场景包」的「运动模糊」一条）：

- `src/cycles_transform.rs`（新文件，Apache-2.0）：照 Cycles 逐行移植的变换分解后插值；宏生成 32 位与双精度两份，双精度那份给 motion 层，小转角也走球面插值。
- `src/pack.rs` 的 `build_at`：快门窗口里一个时刻的场景，实例与相机的矩阵取每帧状态表相邻两行的插值；变形网格（场景包的变形表）的顶点取相邻两行的线性插值，每角法线插值后归一化（同 Cycles `kernel/geom/motion_triangle.h` 的取法）。
- `src/gpu.rs` 的 `Gpu::render_shutter`、`ShutterStep`：输出缓冲跨几份场景接着累加，样本号连着编。`Gpu::render` 是它不带快门的情形，调度的次序与写进缓冲的字节和改之前相同。
- `src/main.rs`：`render-pack` 的 `--shutter-angle`、`--shutter-samples`、`--shutter-position`（常驻进程的请求里是 `shutterAngle`、`shutterSamples`、`shutterPosition`），`finish` 把一份场景的准备与全局参数收成一个闭包，每个时刻各做一遍。
- `src/gpu.rs` 的 `Gpu::update_shutter_step`：下一步只动了实例与变形网格的三角形时在传上去的那一份上原位改：重写实例记录、物体表与变形网格那一段顶点和属性，变形网格的 BLAS 每步新建、换进用它的 TLAS 实例，静止的 BLAS 不动，TLAS 重建；别的有变化整份重传。`src/scene.rs` 把变形网格排在实例化三角形池的开头。
- `shaders/film.wgsl`、`shaders/integrator.wgsl`（冻结标记 1.2.16）：`aux_sample` 把命中的三角形号写进输出缓冲第 9 格 `FILM_AUX_PRIM`（`AuxSample` 加 `prim`），读回进 `AuxLayers::prim`；`src/motion.rs` 与 `src/pack.rs` 的 `DeformTris` 在宿主一侧把它换成网格里的三角形号，在辅助样本那一刻的三角形上求重心坐标、到另一时刻的三角形上取点。颜色样本与别的辅助层的写法没动。

### 材质节点图

把材质的节点图编成 WGSL 拼进内核。只有带节点图的场景会多出这段代码；别的场景的内核文本不变。

- `src/nodegraph.rs`（北冥新写，MIT）：节点图的表示、校验、编译（`compile`）与拼进内核的两段代码（`kernel_code`）。节点怎么编写在 `../node-caps.json`。
- `../shaders/svm.wgsl`（Apache-2.0）：节点的数学，照 Cycles 的 `kernel/svm/math_util.h`（`svm_math`）、`map_range.h`、`clamp.h`、`color_util.h`（`svm_mix_blend`）、`mix.h`（`svm_node_mix_color`、`svm_node_mix_float`、`svm_node_mix_vector`）、`sepcomb_vector.h`、`wave.h`、`voronoi.h`（三维 F1 与分形那一段）、`fresnel.h`（`svm_node_layer_weight`）、`geometry.h`、`tex_coord.h`（`svm_node_tangent` 径向一支）、`closure/bsdf_util.h`（`fresnel_dielectric_cos`）、`util/hash.h`（`hash_pcg3d_i`）、`convert.h` 与 `util/math_base.h` 移植；Math 与 Map Range 勾了夹取时多过的 Clamp 节点照 `scene/shader_nodes.cpp` 的 `MathNode::expand`、`MapRangeNode::expand`。
- `../shaders/microfacet.wgsl`（BSD-3-Clause）与 `../shaders/util.wgsl`（Apache-2.0）：各向异性 GGX 金属（F82-tint）与电介质高光（广义 Schlick）的建立、反照率估计、能量补偿、求值与采样（`kernel/closure/bsdf_microfacet.h`、`kernel/sample/mapping.h` `make_orthonormals_tangent`、`util/math_float3.h` `rotate_around_axis`、`kernel/svm/closure.h` 原理化各向异性展开），与原有各向同性函数并存。
- `shaders/pathtrace.wgsl`、`shaders/shader.wgsl`、`shaders/closure.wgsl`、`src/scene.rs`、`src/gpu.rs`、`src/pack.rs`：材质记录第 20 格前两项启用为 `anisotropic`、`anisotropic_rotation`，加标志位 `MATERIAL_FLAG_ANISOTROPIC` 与场景特性位 `F_ANISOTROPIC`（第 31 位）；没有各向异性材质的场景不编入各向异性分支，画面逐位不变；高光等级（`specularIorLevel`）与各向异性（`anisotropic`、`anisotropicRotation`、`tangent`）从场景包参数与节点图贯通至原理化 BSDF 闭包。
- `shaders/shader.wgsl`：`shader_eval_inputs` 前后各加一对只有注释的拼接标记（`node-graph-functions`、`node-graph-dispatch`）；薄壁玻璃的阴影求值改调它的一份 `shader_eval_inputs_thin`，分发标记换成 `thin-shadow-graph-dispatch`，只拼同时带薄壁与 Cycles 透射标志的材质的图（`src/nodegraph.rs` 的 `graph_dispatch`）。
- `src/gpu.rs`：`Kernel` 多两段节点图代码（进内核的哈希），`kernel_source` 把它们与上游的三种函数一起拼进模板；`svm.wgsl` 不在内核的文件列表里，只随节点图拼进去。`src/scene.rs`：`Scene::graphs`。`src/pack.rs`：`Material::graph`，`build` 时编译。

### 原理化透射、玻璃、折射与薄壁玻璃（N2a，1.2.12）

照 Cycles v5.2.3（提交 `e13b728c6880d3084d9d57c30031ed5df8b39dee`）移植实体 GGX 玻璃（含多散射 4 表能量补偿与广义 Schlick 反射+折射+全内反射+奇异态）、GGX 纯折射与 OpenPBR 薄壁玻璃（双瓣解析菲涅耳与 Kulla-Conty 透射增粗、光滑态非相机射线透明穿透与彩色衰减阴影）：

- `../shaders/ggx_glass.tables`（新文件，Apache-2.0，数据）：原样提取自 Cycles `scene/shader.tables` 的 `table_ggx_glass_E[4096]`、`table_ggx_glass_Eavg[256]`、`table_ggx_glass_inv_E[4096]`、`table_ggx_glass_inv_Eavg[256]`（共 8704 个 f32），经 `src/heap.rs` `Table::GgxGlassTables` 上传至表缓冲 `table_first_ext[1].x`。
- `../shaders/util.wgsl`（Apache-2.0）与 `../shaders/microfacet.wgsl`（BSD-3-Clause）：补充 `LABEL_TRANSMIT`、`LABEL_TRANSPARENT`、`power_vec3`、`refract_angle`（`kernel/closure/bsdf_util.h`）、`fresnel_dielectric_ccl_cos_t`、`generalized_schlick_fresnel_cos_t`、`microfacet_ggx_preserve_energy_glass`、`bsdf_microfacet_setup_fresnel_generalized_schlick_glass`、`bsdf_microfacet_setup_fresnel_constant`、`bsdf_microfacet_estimate_albedo_refraction`、`bsdf_microfacet_{eval,ggx_eval,sample,ggx_sample}_ggx_glass`、`bsdf_microfacet_{eval,sample}_ggx_refraction`、`bsdf_microfacet_{eval,ggx_eval,sample,ggx_sample}_ggx_constant`、`bsdf_thin_glass_{fresnel,transmission_roughness,transmission_eval,transmission_sample}`（`kernel/closure/bsdf_microfacet.h`）。其中 `bsdf_microfacet_eval_ggx_glass` 与 `bsdf_microfacet_eval_ggx_refraction` 补齐了 Cycles v5.2.3 `bsdf_microfacet.h:722-724` 留存的两项 TODO（`|ior - 1| < 1e-4` 的透射返回 0 连续求值以匹配奇异直穿采样，且仅接受半向量落在法线上半球、入射与出射分居微表面两侧的合法折射锥方向）。
- `shaders/pathtrace.wgsl`、`shaders/shader.wgsl`、`shaders/closure.wgsl`、`shaders/light.wgsl`、`shaders/volume.wgsl`、`shaders/integrator.wgsl`、`src/{heap,scene,lib,gpu,pack,nodegraph,merged}.rs`：启用 `Material` slot 20.z `cycles_transmission` / 20.w `volume_index`、`MATERIAL_FLAG_{CYCLES_TRANSMISSION,THIN_WALLED}`、`MATERIAL_CLASS_{GLASS,REFRACTION}`、`F_TRANSMISSION`（进 `F_SOURCE` 开 WESL 变体位 `n2_closures` 扩 `MAX_CLOSURE = 6u` 且全部可达入口均按 `ptr<function, ShadingPoint>` 传递，含旧材质回退与雾光照）、`Params.n2`（`KernelN2Ext` 32B）、闭包号 `5..7`；N2a 闭包求值与 MIS 入口按 `sd.Ng` 严格核对反射与透射侧以匹配采样端；`closure_albedo_rt` 对粗糙 `CLOSURE_BSDF_MICROFACET_GGX_REFRACTION` 保留颜色作光路通道归一化因子以防背面超临界微表面透射被除零抹去；收紧 `integrator.wgsl` `through` 仅限 `CLOSURE_LEGACY` 保留光滑玻璃面光焦散；在 `n2_closures` 下把移植闭包的环境与发光面直接光改走 `film_add_direct`（不动 `film.wgsl` 即补齐 `transmissionDirect` 分账），在全部三个末跳变体（默认、`last_sun`、`last_direct`）及常规弹射透明续行中保留并恢复上一散射点 `state.legacy.mis_n`，并在 `shadow_tr_cycles`（覆盖移植闭包与 `CLOSURE_LEGACY` 接收面、及实例 `GpuInstance.n[0].w` 携带 `!cast_shadow`）中按 `mode` 保留混合场景下 ThreeRT 旧玻璃染色衰减、天空光奇偶阻挡、发光三角 `TRI_NO_SHADOW` 截断及 `castShadow=false` 跳过语义。

### 次表面散射与薄壁透光（N2b，1.2.13）

照 Cycles v5.2.3（提交 `e13b728c6880d3084d9d57c30031ed5df8b39dee`）移植 Random Walk、Random Walk Skin、Christensen-Burley 次表面散射与 OpenPBR 薄壁次表面 / 独立 `subsurface_scattering` / `translucent` 闭包：

- `../shaders/sss.wgsl`（新文件，Apache-2.0 与 BSD-3-Clause）：公共光谱透过率 `volume_color_transmittance`、通道重要性采样 `volume_sample_channel[_pdf]`、Henyey-Greenstein 相位函数与采样（`kernel/closure/volume_henyey_greenstein.h`、`kernel/integrator/volume_stack.h`）、Christensen-Burley 拟合/求根/磁盘采样与求值（`kernel/closure/bssrdf.h`、`kernel/integrator/subsurface_disk.h`）、Random Walk Van de Hulst 与 Chiang 半径/反照率映射及 Dwivedi 双向引导相位/扩散长度/9 估计器 MIS 概率密度（`kernel/integrator/subsurface_random_walk.h`）、`bsdf_translucent_{eval,sample}`（`kernel/closure/bsdf_diffuse.h`）；挂入 `src/gpu.rs` `KERNEL_FILES` 与 `../chassis/build.mjs` `SHADERS`。
- `shaders/intersect.wgsl`、`shaders/trace_hw.wgsl`：在 `@if(n2_closures)` 新增 `trace_local_closest`（软件 BVH 近远序裁剪 + 局部过程几何；硬件光追不透明快路径 + 唯一 `trace_query` 语句内 `TRACE_QUERY_LOCAL_CLOSEST` 候选过滤回退，保留 I4 局部过程几何择近，无 64 步截断、无厂商分支；原 `trace_local` 保持冻结）。
- `shaders/pathtrace.wgsl`、`shaders/sample.wgsl`、`shaders/shader.wgsl`、`shaders/closure.wgsl`、`shaders/light.wgsl`、`shaders/integrator.wgsl`、`src/{scene,gpu,merged,sample,pack,nodegraph}.rs`：启用 `Material` slot 21（`subsurface_radius`, `subsurface_weight`）与 slot 22（`subsurface_ior`, `subsurface_anisotropy`, `reserved22`）、`MATERIAL_FLAG_SUBSURFACE`、`MATERIAL_FLAG_SSS_METHOD_*`、`MATERIAL_SSS_*`、`MATERIAL_CLASS_SUBSURFACE`、`F_SUBSURFACE`（与 `F_TRANSMISSION` 同入 `F_SOURCE` 开启 `n2_closures`）、闭包号 `8..11`、`PRNG_SUBSURFACE_*` 与 `rng_scramble_offset`（掩码 `& 0x7ffffffcu` 留在 `0x` 名字空间并纳入 `sample.rs` 维度碰撞单测）；全部 SSS 游走与磁盘投影在 `integrator.wgsl` 局部变量 `subsurface_bounce_and_scatter` 内完成（256 步封顶、`SIMILARITY_LEVEL = 9`、`throughput < 1e-6` 早退、不膨胀 `PathState`），光路严格归入 `diffuseDirect`/`diffuseIndirect`（不触碰 `film.wgsl` 与 `FilmSwitches`，且 `--light-paths` 开关 0-bit 一致）。

### 均质体积、体积堆栈与 Beer-Lambert 阴影（1.2.14）

照 Cycles v5.2.3（提交 `e13b728c6880d3084d9d57c30031ed5df8b39dee`）移植均质体积（吸收、Henyey-Greenstein 散射、原理化均质体积子集与世界体积）、闭合体堆栈管理、分段 RGB Beer-Lambert 阴影透射以及 50/50 距离+等角幂启发式多重重要性采样：

- `../shaders/sss.wgsl`（Apache-2.0 与 BSD-3-Clause）：补充 `VOLUME_SAMPLE_PDF_CUTOFF`、`sample_exponential_distribution`、`pdf_exponential_distribution`（`kernel/sample/mapping.h`）、`volume_equiangular_sample`、`volume_equiangular_pdf`、`volume_emission_integrate`（小光学厚度 `<= 1e-2` 采用三阶泰勒展开消除单精度 `1 - exp(-od)` 相消，`kernel/integrator/shade_volume.h`）、`principled_volume_coeffs`（`kernel/svm/closure.h`）与 `ray_plane_valid_segment`（`util/math_intersect.h`）。
- `shaders/pathtrace.wgsl`、`shaders/sample.wgsl`、`shaders/intersect.wgsl`、`shaders/shader.wgsl`、`shaders/volume.wgsl`、`shaders/light.wgsl`、`shaders/integrator.wgsl`、`src/{heap,scene,desc,lib,gpu,pack,merged,sample}.rs`：启用 `Material` slot 20.w `volume_index`（默认 `0xffffffffu`）、`MATERIAL_FLAG_VOLUME_ONLY`（bit 6）、`MATERIAL_FLAG_HAS_VOLUME`（bit 7）、`MATERIAL_CLASS_VOLUME_ONLY`（7）、独立场景特性位 `F_VOL_HOMO`（bit 3，进 `F_SOURCE` 开启独立 WESL 变体开关 `n2_vol_homo`，与上游 `F_MEDIA` 物理隔离，非均质体积场景着色器源码逐字不变）、`Table::CyclesVolumes`（每项 3×`vec4`，首地址在 `table_first_ext[1].y`）、`Params.n2` 的 `max_volume_bounce` / `world_volume` / `has_object_volumes`、`PRNG_VOLUME_*`（3..9）与 `PathState` 在 `@if(n2_vol_homo)` 下的 `volume_bounce`、`volume_bounds_bounce`、`volume_stack`（容量 `VOLUME_STACK_SIZE = 8u`，全部下标访问经常量 `switch` 并由 `merged.rs::volume_stack_is_indexed_by_constants` 静态守卫）；主循环与阴影射线实现闭合流形边界穿透/出栈/清栈/SSS 出射同步与薄壁不入栈保护（`VOLUME_BOUNDS_MAX = 1024u`），单趟 `--light-paths` 开关 0-bit 一致。

### 独立自发光、透明闭包与多闭包组合图（1.2.15）

照 Cycles v5.2.3（提交 `e13b728c6880d3084d9d57c30031ed5df8b39dee`）移植独立 `emission`、`transparent` 闭包、`surface` 节点图驱动自发光（`emissionColor` / `emissionStrength`）与任意多闭包组合树（`closure: "graph"`：`add_closure`、`mix_closure`、`emission`、`transparent_bsdf`、`principled_bsdf`、`glass_bsdf`、`refraction_bsdf`）：

- `../shaders/util.wgsl`（Apache-2.0）：补充 `svm_closure_emission_weight`、`svm_closure_transparent_weight`、`svm_mix_closure_weights`、`closure_transparent_pick_weight`（`kernel/svm/closure.h`、`kernel/closure/bsdf_transparent.h`、`kernel/integrator/surface_shader.h`），纳入 `../fncheck/` 函数级对拍与白炉能量守恒测试。
- `shaders/pathtrace.wgsl`、`shaders/shader.wgsl`、`shaders/closure.wgsl`、`shaders/light.wgsl`、`shaders/integrator.wgsl`、`src/{world,scene,desc,lib,gpu,pack,nodegraph,merged}.rs`：启用 `F_CLOSURE_GRAPH`（bit 4，进 `F_SOURCE` 复用 `n2_closures` 6 槽与按指针传递）、`MATERIAL_FLAG_HAS_TRANSPARENT`（bit 14）、`MATERIAL_FLAG_HAS_EMISSION`（bit 15）、`MATERIAL_CLASS_CLOSURE_GRAPH`（8）、`KernelN2Ext.has_transparent_shadow`（启用原 `reserved0`，`Material` 与 `Params` 字节长度不变）；`nodegraph.rs` 实现严格 `closure` 端口类型隔离、静态最坏闭包槽数预算（> 6 显式报 `contract.unsupported-input` 拒收）、确定性 CSE 多闭包代码生成、按需拼入闭包追加辅助函数与零二次光线精简透明阴影求值；`world.rs` / `scene.rs` / `pack.rs` 推广 `emission_sampling = NONE` 并新增 `World::keep_emissive_instanced` 保持发光网格实例矩阵不摊平；积分器与阴影射线严格对齐 Cycles `transparent_max_bounce`（`PATH_RAY_TERMINATE_ON_NEXT_SURFACE` 仅保全末次自发光、阴影剩余透明预算 `max(transparent_max_bounce - state.transparent_bounce, 0)`、透明穿透不消耗弹射深度且不污染光路通道分类、透明底穿透逃逸背景保留前景累加自发光并按平均透过率计单样本不透明度）。

### 卡通闭包（1.2.17）

Cycles 没有卡通闭包；这一块是北冥自己的，外观脸的式子照北冥 WebGL 三渲二那一路的 `engine/shade/toon.js`（三档分档与背光侧边缘光，MIT）改写，没有照搬上游或 Cycles 的代码：

- `shaders/pathtrace.wgsl`、`shaders/shader.wgsl`、`shaders/closure.wgsl`、`shaders/integrator.wgsl`、`shaders/light.wgsl`、`src/{heap,scene,gpu,pack,merged,lib}.rs`：卡通参数表 `Table::ToonMaterials`（`table_first_ext[1].z`，`ToonMaterial` / `scene::GpuToonMaterial`，常数 `TOON_MATERIAL_VEC4`、`TOON_NO_KEY`）、闭包种类 `CLOSURE_BSDF_TOON`（12）、场景特性位 `F_TOON`（第 5 位，进 `F_SOURCE`）与编译开关 `toon_closure`；外观脸 `toon_camera_face`，接间接光的 `toon_gather`（积分主循环与 `film_add_forward`）；渲染准备重排灯表时卡通参数表登记的主光下标跟着换（`src/lib.rs`）。全部在编译开关之下，没有卡通材质的场景内核源码逐字不变。场景包读入器（`src/pack.rs`）登记 `toon` 闭包的参数与灯的 `toonRole`，材质记录建成代理脸，参数进卡通参数表。

### 自适应采样（1.2.18）

照 Cycles v5.2.3（提交 `e13b728c6880d3084d9d57c30031ed5df8b39dee`）移植自适应采样（最终渲染的口径）：

- `../shaders/adaptive.wgsl`（新文件，Apache-2.0）：样本分类 `sample_is_class_A`（`kernel/sample/pattern.h:163-187`）、像素的误差 `film_adaptive_sampling_error`（`kernel/film/adaptive_sampling.h` 的 `film_adaptive_sampling_convergence_check` 里算误差的那一段，胶片曝光取缺省的 1；三个分量之和是负数时返回浮点最大值，判法同原式的非数）、扩张落在一个像素上的结果 `film_adaptive_sampling_dilate`（同文件的 `film_adaptive_sampling_filter_x`、`_y`，原文一行一条线程原地改，这里一个像素一条线程）与函数级比对用的 `film_adaptive_sampling_filter_row`。只拼进编译开关 `adaptive_sampling` 的内核。
- `shaders/film.wgsl`、`shaders/integrator.wgsl`、`shaders/pathtrace.wgsl`：A 类样本的颜色乘 2 另加一份（`kernel/film/light_passes.h` 的 `film_write_adaptive_buffer`）；颜色样本先看收敛标记（`film_need_sample_pixel`），样本号取像素自己的样本数（`kernel/integrator/init_from_camera.h:83-89` 与 `film_write_sample` 交回的计数）；三个入口 `adaptive_check`、`adaptive_filter_x`、`adaptive_filter_y`（`kernel/device/gpu/kernel.h:715-793`）。全局参数追加 `KernelAdaptive` 一块，`film` 灯组后面接两格；都在编译开关之下，没开的内核逐字不变。
- `src/gpu.rs`、`src/main.rs`、`src/lib.rs`：阈值与最少样本数照宿主一侧的 `Integrator::get_adaptive_sampling`（`scene/integrator.cpp:468-523`），检查点照 `AdaptiveSampling::need_filter`（`integrator/adaptive_sampling.cpp:44-55`），检查点的样本之后依次调度三个入口（`PathTraceWorkGPU::adaptive_sampling_converge_filter_count_active` 的次序）；不数剩下的像素、全收敛之后不提前停（出的图相同）。`render-pack --adaptive-threshold`、`--adaptive-min-samples`。

### 采样图案换成蓝噪声

前面「随机维度」「图案节点」两节里说的像素种子（`hash_iqnt2d` 异或全局种子）、取数时给下标加索引掩码与「分支版取数的点只用维度的种子」都被这一节取代。理由与读数见 `STRUCTURES.md`「随机维度」与「与 Cycles、与上游不一样的地方」第 57 条。

- `shaders/sample.wgsl`：Sobol 取数照 Cycles 的蓝噪声图案（`kernel/sample/pattern.h` 的 `blue_noise_indexing`、`path_rng_pixel_init`，`kernel/sample/util.h` 的 `nested_uniform_scramble_base4`、`reversed_bit_owen_base4`、`morton2d`、`expand_bits`）：所有像素共用一条序列，种子只是维度的哈希；下标是「样本号 + 像素种子 × 序列长」，不加掩码；像素种子是莫顿码的四进制 Owen 打乱。`sobol_d1` 到 `sobol_d3` 展开到 32 位。分支版取数与 `rng2` 同式。白噪声的种子不变（按像素、按维度）。
- `src/gpu.rs`、`shaders/pathtrace.wgsl`：序列长放在全局参数的 `size.w`（上游放种子的位置，种子挪走后的预留格），是这次渲染的采样数：调用方留 0 时 `Gpu::render_uploaded` 按 `spp` 填，快门各步的参数同样填。`KernelIntegrator::sampling_pattern` 填 2。`sobol_index_mask`（`0xffff0000`）是 Sobol-Burley 图案用的，名字、位置、数值与「为 0 时开渲前报错」都不动，取数不再读它。
- `src/sample.rs`：CPU 上的镜像跟着改（`rng1` 到 `rng4` 的参数是公共序列里的下标，`section` 给像素那一段的起点，`branched2` 删了）；`the_shader_is_this` 用不是 2 的幂的序列长在显卡上对了一遍。
- 所有渲染结果逐位变了（期望不变）。同一张图的采样数不同，取到的不再是同一批点的前几个：要取前几个点时调用方自己填序列长（自适应采样的测试这样做）。

## 沿用上游名字的地方

- **环境变量**。内核读的开关仍叫上游的名字（`THREERT_` 开头），例如 `THREERT_SEED`（随机数种子）、`THREERT_HWRT`、`THREERT_MERGED`、`THREERT_LOOP_GUARD`、`THREERT_PIPELINE_CACHE`、`THREERT_INSTANCING` 等。这次不改：上游自带的 JavaScript 工具还在给它们赋值，改名要和场景入口一起换。
- **场景运行时的接口**。场景包里的全局对象 `__threert` 与运行时模块名 `threert-runtime.js` 是上游 JavaScript 运行时与内核之间的约定，照旧。
- 注释与报错文字里提到上游项目、上游文档（如 `docs/RUNTIME.md`）与上游工具（如 `tools/bundle-game.ts`）的地方照旧，那些文件不在本仓库里。

## 场景入口暂时还是上游的

内核吃的是上游格式的场景包：用上游的 JavaScript 场景库写场景，再用上游的打包工具打成单个脚本，由内核里内嵌的脚本引擎运行。这一段还没有换成北冥自己的入口。所以跑第 2 级测试时，[../chassis/build.mjs](../chassis/build.mjs) 仍按上面的固定提交把上游仓库取到被忽略的 `out/` 下，核对提交号，只用其中的场景打包工具、场景库、自带的测试脚本与素材根目录；**渲染程序不再从那份取来的源码编，而是从本目录编**。

## 以后不再跟上游同步

这是一次性的分叉，不是定期合并的镜像。以后要用上游的某个新改动时，逐个挑、逐个改写进来，并在本页登记：上游的提交号、改了本目录哪些文件、为什么要。
