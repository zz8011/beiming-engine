# 核心帧源 · 路径追踪内核

读者｜维护者与全部 agent　内部结构的条文｜[STRUCTURES.md](STRUCTURES.md)　来源与许可｜[PROVENANCE.md](PROVENANCE.md)、[LICENSE-upstream.txt](LICENSE-upstream.txt)

离线路径追踪渲染程序 `core-render` 的源码（Rust 加 WGSL）。从开源路径追踪器 ThreeRT 的一个固定提交分叉，只留离线渲染一路，由本仓库自己维护；照 Cycles 移植的闭包与面光在 [../shaders/](../shaders/)，内核直接读那里的文件。

## 目录

| 路径 | 内容 |
|---|---|
| `src/` | 渲染器：场景装载、加速结构、GPU 路径追踪、后期、内嵌的场景脚本引擎；`main.rs` 是命令行 |
| `shaders/` | 内核着色器，按阶段分文件：`pathtrace.wgsl`（开头：编译开关、常数、全局参数、各张表）、`intersect.wgsl`（求交）、`trace_hw.wgsl`（硬件求交）、`shader.wgsl`（材质求值）、`closure.wgsl`（闭包）、`light.wgsl`（灯光）、`volume.wgsl`（雾与介质）、`integrator.wgsl`（路径状态、光线、相机光线与积分主循环）、`film.wgsl`（输出）、`sample.wgsl`（采样序列与随机维度的编号）、`hash.wgsl`（照 Cycles 移植的哈希函数，Apache-2.0）、`records.wgsl`（共用记录）。拼接次序在 `src/gpu.rs` 的 `KERNEL_FILES` |
| `STRUCTURES.md`、`FREEZE.json` | 内核四样内部结构（材质记录、光线负载、随机维度、输出通道）的条文与冻结标记：每个字段的含义与状态、编号登记表、改动的规矩。标记钉住着色器里的结构定义、常数与函数签名，由 `../chassis/freeze.mjs` 核对 |
| `presets/` | 两档渲染预设 |
| `tests/render/data/` | 库测试读的一个小模型 |
| `Cargo.toml`、`Cargo.lock`、`rust-toolchain.toml` | 包清单、依赖锁、固定的 Rust 版本（1.100.0） |

## 编

要 Rust（rustup 会按 `rust-toolchain.toml` 自动取 1.100.0）。在本目录：

```sh
cargo build --locked --release     # 程序在 target/release/core-render
cargo test --locked                # 库测试，部分用例要能跑 wgpu 的显卡
```

`target/` 被忽略，不进 git。平时不用手动编：第 2 级的脚本会把构建目录放到仓库根被忽略的 `out/` 下。

## 测

改了本目录或 `../shaders/` 之后，在仓库根跑第 2 级（渲图对 Cycles 读数与解析值，外加负对照与确定性）：

```sh
node beiming/sources/core/chassis/level2.mjs
node beiming/sources/core/chassis/imaging.mjs    # 成像一路：像素滤波的刀口剖面、Cycles 口径的夹取、滤光泽与关焦散对 Cycles、负对照（不要上游仓库）
```

退出码 0 全部过，4 有一项不过，3 缺工具链。场景仍用上游的场景库与打包工具，脚本第一次跑会按固定提交把上游仓库取到 `out/` 下（要网络），细节见 [PROVENANCE.md](PROVENANCE.md)。

改内核的内部结构、要求渲染结果不变时，另有一份回归基线：改之前在每台机器上记一次，每改一步核对一次。

```sh
node beiming/sources/core/chassis/regress.mjs --record   # 记基线，写 chassis/regress-baseline/<显卡加后端>.json，随改动一起提交
node beiming/sources/core/chassis/regress.mjs --check    # 与基线比：0 全同，4 有不同，3 缺工具链或这块显卡还没有基线
```

它比第 2 级的 24 个读数（逐位）、上游自带的全部渲染测试场景在软件求交与硬件求交下的状态和原始浮点输出摘要、`cargo test --locked` 的通过数，并记下着色器首次编译与稳态采样的耗时（只提示，不判定）。记基线时连跑两遍找出本来就不确定的场景，登记后只比状态。有意改变渲染结果的改动过后要重新 `--record`（最近一次：吸收已合入主干的硬件跳过自身图元与矩形面光立体角精度修正，以及硬件光线查询过程几何 AABB 候选择近修复，重记苹果 M5 Pro 与 RTX 5090 两份基线；苹果 M5 Pro 9 处均来自前者，25 个 `voxel/*`/`procedural/*` 场景在独立单跑对比中与修复前逐位一致，基线中既有 5 项不稳定场景仍只比状态；RTX 5090 上 4 处来自前者，3 项 `voxel/*` 硬件求交由 `fail` 转为 `pass`，另 1 项原先已 `pass` 的 `voxel/checker` 修复砖缝后摘要与软件求交逐位一致）。

苹果 M5 Pro（Metal）上带过程几何的场景（上游的 voxel/*、procedural/*）有已知的不确定：偶尔一个 8×4 的像素块（一个 SIMD 组）里几个像素各少了约一个样本的亮度，只暗不亮。单跑 voxel/granularity-object 的硬件求交 60 遍有 2 遍、显卡另有负载时 120 遍有 10 遍不同，软件求交 60 遍、只含三角形的场景 60 遍都相同；打开 naga 的循环兜底（`THREERT_CHECKED=4`）后两种求交每遍都不同（即使 `BEIMING_CORE_BATCH=1` 仍出现 8×4 像素块掉样本），只含三角形的场景仍逐位相同；打开苹果的着色器校验（`MTL_SHADER_VALIDATION=1`）后每遍相同。求交循环里读已提交的命中、阴影射线的首个命中即停、样本之间不等待、求交循环体本身、越界读、非有限的样本都试着去掉过，现象不变，所以判断在 Metal 的编译或执行一层，内核一侧消不掉。`--check` 报这类场景「原始输出不同」，先看差的像素是不是这个样子。对 `voxel/cube-mesh` 补测：苹果 M5 Pro 上当前内核（修复前 405/405 遍含空闲、并发负载与冷启进程，修复后空闲 60 遍 + 并发负载 60 遍硬件求交、60 遍软件求交与 20 遍 `MTL_SHADER_VALIDATION=1`）均 0 差异且通过（`1.0001`），无需新增不稳定登记（保留既有 5 项）。

Vulkan 硬件求交（RTX 5090、AMD RX 9060 XT）此前在多砖块过程几何场景中均 20/20 遍确定但画面错误：3 项此前失败（`voxel/cube-mesh` RTX 5090 `0.8666` 含 436 个纯黑像素 / AMD `0.8973`、`voxel/granularity-object` `1.016` / `0.9762`、`voxel/granularity-region` `0.984` / `0.9607`），另有原先已通过的 `voxel/checker` 在砖缝处偏暗（`0.9991` / `0.9992`）。根因在 `shaders/trace_hw.wgsl` 的 `trace_query` 于 AABB 候选循环内调用了 `rayQueryGetCommittedIntersection` 与 `rayQueryGenerateIntersection`，触发 naga 30.0.1 SPIR-V 后端两处缺陷（循环内查已提交命中无条件校验 `FINISHED_TRAVERSAL` 恒返 `NONE`，导致 `tmax` 不收缩、远处砖块覆写 `pg`/`pprim`；生成命中时对 AABB 候选错传 `CANDIDATE` 句柄给 `OpRayQueryGetIntersectionTKHR`，在已有提交命中时静默丢弃更近过程命中）。改由局部变量 `(tmax, pg, pprim, pinst)` 在候选循环内直接维护最近过程命中（`any` 命中时仍 `rayQueryTerminate`）、循环结束后再显式按 `pprim != 0xffffffffu && (it.kind != RAY_QUERY_INTERSECTION_TRIANGLE || tmax < it.t)` 择近（无显卡厂商分支）后，RTX 5090 与 AMD RX 9060 XT 上 3 项原失败体素场景硬件求交全部转为通过（`1.000`），`voxel/checker` 砖缝恢复准确且 RTX 5090 硬件求交摘要与软件求交逐位一致（`voxel/cube-mesh` 两卡硬件与软件求交各 20/20 遍逐位确定，AMD 17/17 项 `procedural/*` 全过）；苹果 M5 Pro 20 项稳定及 5 项单跑对照的 `voxel/*`/`procedural/*` 场景与修复前基线逐位一致（回归基线中该 5 项不稳定场景仍按既有规则只比状态）。

内核的四样内部结构已经冻结。改了着色器里的结构、常数或函数的参数表之后，核对冻结标记（纯文本检查，不要显卡）：

```sh
node beiming/sources/core/chassis/freeze.mjs             # 0 标记在且与代码一致，4 没有标记或不一致
node beiming/sources/core/chassis/freeze.mjs --update    # 有意改了之后，按现在的代码重写标记里钉住的值
```

### 显卡上限全文

`core-render info --limits` 在 stdout 打一行 JSON（`format` 是 `core-limits/0.1`），不渲帧：适配器信息 `adapter`（名字、厂商号、设备号、类型、驱动、后端、子组大小）、实际开没开硬件求交 `hwrt`、是不是合并的绑定布局 `merged`，适配器报的上限 `adapterLimits` 与特性 `adapterFeatures`，以及这台设备实际申请到的 `deviceLimits` 与 `deviceFeatures`。上限的键是 wgpu 的字段名，值都是整数。设备怎么申请照 `src/gpu.rs` 的 `new_async_with`：单个存储缓冲绑定、单个缓冲、二维纹理、纹理层数与加速结构的几项抬到适配器的上限，每阶段的存储缓冲数与缓冲加加速结构数不超过 31，其余取 wgpu 默认值与适配器两者中较差的；特性只请求硬件求交、时间戳查询、管线缓存三样（适配器有、开得起来时）。不加 `--limits` 时 `info` 照旧打一行摘要。

每台机器记一份，随提交入库：

```sh
node beiming/sources/core/chassis/limits.mjs [--bin core-render]   # 写 chassis/limits/<显卡加后端>.json（命名同回归基线）；--print 只打印
```

两份记录（上限与下面的两遍）都记 `kernel` 与 `binSha256`：`kernel` 是跑记录的这个程序自己的源码摘要（现编的照 `build.mjs` 的摘要；`--bin` 或环境变量 `BEIMING_CORE_RENDER` 给的程序，从文件名 `core-render-<摘要>` 里取，取不到记 `null`，不拿当前源码的摘要顶替），`binSha256` 是程序文件本身的 sha256。

### 场景包同帧两遍

```sh
BEIMING_CORE_TEST_PACKS=<包目录>[:<包目录>…] node beiming/sources/core/chassis/rerender.mjs [--bin core-render] [--frame k] [--spp 256] [--width 1280 --height 720] [--seed 0]
```

同一个场景包、同一帧、同一个内核种子（`THREERT_SEED`），两个独立的 `render-pack` 进程各渲一遍，比每个产物的 sha256：`--passes` 的每个通道文件（`color.f32` 是未降噪的颜色；带 `--light-paths`，八个光路通道与三层表面颜色一起出）、`--hdr` 的线性颜色（降噪之后）、PNG；两遍的文件名取并集，只有一遍写了的文件也算不同。软件求交（`THREERT_HWRT=0`）与硬件求交（开得起来时）各两遍；每种求交第一遍的出层各转一次多层 EXR（`passes-exr.mjs`）读回逐位比。结果写 `chassis/rerender/<显卡加后端>.json`，随提交入库（记录格式 `core-rerender/0.2`：EXR 往返记在每种求交名下；RTX 5090（Vulkan）与苹果 M5 Pro（Metal）两份记录均已按内核源码摘要 `79f9130638d69ee9` 与 `0.2` 格式重登，场景包由 `../chassis/refpack-studio.mjs` 程序化生成且不含任何外部私有素材：`pack:studio-still@1` 第 0 帧 `contentSha256` `f78c428a…` 与 `pack:studio-motion@1` 第 12 帧 `contentSha256` `e4db85f4…`，1280×720、256 采样、种子 0，两台机器上两个包、两种求交各两遍均逐位相同，单趟包含 8 个光路通道与 4 个分灯组，双模式 54 通道 EXR 往返均逐位相同；RTX 5090 独占 `trace_ms` 为软件求交 1648.6 / 1607.8 ms、1782.7 / 1715.4 ms 与硬件求交 1008.1 / 1018.7 ms、830.8 / 871.4 ms，苹果 M5 Pro 为软件求交 7298.6 / 7314.5 ms、7373.8 / 8418.9 ms 与硬件求交 8527.9 / 8543.8 ms、10416.1 / 11964.7 ms）。`--hdr` 的降噪器跟着程序走，默认的构建档是小波；要量带 OIDN 的那一档，用 `--bin` 指向带 OIDN 的程序。场景包不进仓库，记录里只有包的 id 与内容摘要（包里全部文件按相对路径排序，路径加内容一起算 sha256），不写目录；`--frame` 不给时取包帧数的一半向下取整。两遍有不同或 EXR 往返不同退出 4（记录照写），没给场景包或拿不到显卡退出 3。

## 采样批次与读回

颜色样本按样本号依次累加。宿主每批一次写入所有样本的参数，依次复制一份参数、运行一个计算通道，整批提交后等显卡完成。第一批最多 4 个样本，随后按上一批的实际耗时估算半秒能完成多少个，批大小在 1 到 64 之间，以降低 Windows 驱动超时的风险。设 `BEIMING_CORE_BATCH=1` 到 `64` 可固定批大小，超出范围或填错会在开渲前报错。末批只处理剩余样本。辅助层仍在第一个颜色样本前单独运行。开了自适应采样时，检查点的样本（见「自适应采样」）之后在同一批里接着运行判收敛与两趟扩张三个计算通道，不另提交、不另等待。

每帧的 `timings_ms.submits` 和 `timings_ms.syncs` 分别数清零、辅助层、颜色采样和 film 读回的提交次数与等待次数。清零只提交，其余各遍（颜色按批）各提交、等待一次。场景上传和循环保护的检查单独执行，不计入这两项。`trace_ms` 仍从清零计到最后一批完成，`aux_ms` 单量辅助层，`readback_ms` 含读回、拆出各层和解除映射。

## 读场景包

内核除了跑场景脚本，还能直接读场景包契约（`beiming/kernel/contracts/scene-pack/`）的包：`src/pack.rs` 读清单、GLB、实例表与每帧状态表（还有可选的快门子帧状态表），逐字段校验，选一帧建成内核的场景。

```sh
core-render pack-info <包目录> [--frame k | --frames a,b,c] [--record 核对记录.json]       # 不渲，包只读一次，stdout 按请求顺序每帧一行统计（三角形数是从几何文件实际读到的每个网格的三角形数，乘以这一帧画出来的实例）；--record 写场景包核对记录
core-render render-pack <包目录> -o out.png [--frame k] [--spp N] [--width W --height H] [--hdr out.raw] [--no-denoise] [--stats s.json] [--passes 目录 [--light-paths]]
                       [--denoise-device cpu|cuda|metal|default]
                       [--pixel-filter box|gaussian|blackman-harris] [--filter-width 像素] [--clamp-direct 上限] [--clamp-indirect 上限] [--filter-glossy 模糊]
                       [--shutter-angle 度 [--shutter-samples N]] [--no-caustics-reflective] [--no-caustics-refractive]
```

`core-render serve --presets <预设目录>` 启动后先输出一行 `ready`，之后每读一行 JSON 就按原样的 `id` 回一行。场景包请求示例（帧号从 0 起）：

```jsonl
{"id":1,"op":"pack-info","pack":"scene","frames":[2,0,1]}
{"id":2,"op":"render-pack","pack":"scene","frame":0,"width":640,"height":360,"spp":8,"out":"preview.png","passes":"layers","denoise":false,"seed":7}
```

`pack-info` 可给 `width`、`height`，成功时 `info` 按请求顺序列出每帧的命令行统计。`render-pack` 成功时 `stats` 与命令行的对象相同，可选的 `hdr`、`signals`、`preset`、`override`、`lightPaths`、`pixelFilter`、`filterWidth`、`clampDirect`、`clampIndirect`、`filterGlossy`、`causticsReflective`、`causticsRefractive`、`shutterAngle`、`shutterSamples`、`shutterPosition`（`start`、`center`、`end`）与命令行共用默认值和范围。`seed` 只对这次渲染生效，省略时读 `THREERT_SEED`。内核使用 32 位种子，超过 32 位的无符号整数与冷启环境变量给同一个数一样使用默认种子。第一帧计入 `timings_ms.gpu_init_ms`，后续帧这一项为 0。

成功应答带 `ok: true`。失败应答带 `ok: false`，场景包错误的 `error` 包含 `code`、`at`、`message`，其他错误是文本。进程继续读下一行。每个请求都重新读盘校验场景包，能看到在同一目录重新导出的数据。显卡设备与其缓存保留。没有 `op` 的行沿用游戏作业协议。

- 像素滤波、夹取、滤光泽照 Cycles 的口径（`src/main.rs` 的 `CyclesFilm`），取值范围照 Blender 界面的属性：
  - `--pixel-filter`、`--filter-width`（0.01 到 10 像素）：像素滤波，默认盒式宽 1。不是盒式宽 1 时宿主一侧照 Cycles `scene/film.cpp` 建一张重要性采样表（`src/pixel_filter.rs`），相机射线的像素内偏移拿一个随机数查它（编译开关 `pixel_filter`），每个样本的权重是 1。盒式宽 1 不查表，与不加参数逐位相同。Blender 同步到 Cycles 时盒式强制宽 1（界面上的默认宽度 1.5 只对高斯、Blackman-Harris 起作用），所以参考包的 `pixelFilter: "box"` 就是这里的默认。
  - `--clamp-direct`、`--clamp-indirect`（0 到 1e8）：Cycles 的直接光、间接光夹取上限。写进全局参数时乘 3（Cycles 比的是一次贡献三个分量绝对值之和），0 是不夹（默认）。有一个不是 0 时内核用编译开关 `sample_clamp` 的变体。背景与路上找到的发光按「弹射数减 1」选上限：相机直接看到的、经一次反射看到的天空走直接光的上限，两次反射以上才走间接光的。
  - `--filter-glossy`（0 到 10）：滤光泽，写进全局参数的是 1 / 用户值，0 是不滤（默认）。
  - `--no-caustics-reflective`、`--no-caustics-refractive`（请求里是 `causticsReflective`、`causticsRefractive` 给 `false`）：关掉 Cycles 的「反射焦散」「折射焦散」（Render > Light Paths > Caustics）。不给时照场景包的 `integrator`（场景包契约 3.12，从 Blender 导出时照场景的设置写），都没有是开着，与不加参数逐位相同。语义照 Cycles `kernel/svm/closure.h` 的 `__CAUSTICS_TRICKS__`：射线上一次散射是漫反射（漫透射也算）时，关掉的那一类光泽、折射闭包不建；照到哪几样、没照到的那一路见 [STRUCTURES.md](STRUCTURES.md) 差异第 71 条与编译开关登记表。
  - 要对 Blender 的 Cycles：场景包默认开能量补偿（照原理化 BSDF 默认的多重散射 GGX，`src/pack.rs` 的 `world_at` 写进场景设置），弹射上限照预设（cinematic）是 8；对拍时加 `--override '{"native":{"maxBounces":128}}'`。`--override` 在场景设置之后合并，`{"native":{"energyCompensation":0}}` 改回单次散射。
  - `render-pack` 一路不用上游的亮度夹取（场景预设的 `clampIndirect` 换算出的 `misc.x`，电影预设是 64）：物理参考是不夹的。从场景脚本进来的渲染照旧用它。
  - 第 2 级判据与负对照在 `../chassis/imaging.mjs`（刀口剖面、经奇异镜子看天空的夹取、焦散场景的滤光泽对 Cycles 的读数 `../chassis/cycles-filter-glossy.json`、同一场景换板与灯的关焦散对 Cycles 的读数 `../chassis/cycles-caustics.json`），测试 `../chassis/imaging.test.mjs`。

- 清单里同一个对象出现两个同名的键（转义解码以后比）整份拒，报在 `pack.json` 上（契约通则「重复的键」）。
- 场景包本身的毛病（清单、文件、帧号）读不对时，stderr 最后一行是 `{"error":{"code","at","message"}}`：`at` 是出错字段的路径（如 `lights[2].watts`），码取错误码表里已有的（结构不对 `contract.bad-value`、没定义的键 `contract.unknown-key`、未知的图案节点 `contract.unknown-node`、契约允许但这里装不了的 `contract.unsupported-input`、帧号出界 `usage.bad-argument`），退出码照码的前缀。命令行参数本身的错（如 `--override` 不是合法的 JSON）不走这一行。
- 文件整个读进内存，所以读之前先查大小：单个文件不超过 1 GiB，三张每帧状态表、两张快门子帧状态表与网格的变形表照 shape 合计不超过 2 GiB，超了报 `contract.bad-value`（`at` 是那张表的 shape，或几何文件的 `geometry.file`）。
- 网格的变形表（场景包契约 3.3 `deform`、5.13）：第 k 帧第 i 行是几何文件里这个网格第 i 个顶点在第 k 帧的位置与每角法线，第二维对几何文件里的顶点数（对不上报 `contract.bad-value`，`at` 是那张表的 `shape`）；每角法线长度要是 1（与 1 差超过 1e-4 的，零向量也算，报 `contract.bad-value`，`at` 是那张表的 `file`，说是第几帧第几个顶点）。画第 k 帧时这个网格的位置与法线取这一行，下标照几何文件；法线照旧过 Cycles 的存储精度（`kernel_geometry`）。它在内核里标成变形（`InstMesh::deforms`）：池里排在最前，BLAS 快建（`PREFER_FAST_BUILD`）。拓扑会变的动态网格（清单的 `dynamic`）照旧不收。
- 实例矩阵原样进实例表；镜像实例（第四列是 1）与原件共用一个网格与一个 BLAS（矩阵原样进 TLAS），实体编号与镜像位写进物体扩展表，内核命中镜像实例时按镜像位把几何法线取反（软件求交平铺时按它换绕序）。灯的功率照 Cycles 的口径换算，式子与出处写在 `src/pack.rs` 的 `kernel_light`。灯光链接与分灯组生效（照 Blender 的建法算接收者集合号与成员掩码，见 `src/pack.rs` 的 `Pack::light_links`）；图案节点（倒角、遮蔽、平滑阶梯、混合）照 Cycles 求值（`src/pack.rs` 的 `pattern_table` 编表，`shaders/shader.wgsl` 的 `shader_eval_pattern` 求值）。平行光张角读场景包的 `lights[].angle`（弧度；锥内均匀采样、概率密度与多重重要性采样照 Cycles），没写时取 Blender 新建灯的默认 0.526°，小于 1e-6 弧度的按 0（没有面积的平行光），物体的阴影终止几何偏移取 0.1。
- 卡通材质（场景包契约 3.5、3.6、5.14 的 `closure: "toon"`）与写实材质在同一帧里：相机与镜面（路上没有漫反射、不超过 3 次弹射）看到的是外观脸，颜色照 `engine/shade/toon.js` 的三档分档与背光侧边缘光逐样本算，主光（灯的 `toonRole`，没标时取第一盏平行光，再没有取功率最大的本地灯）只给方向与阴影，阴影是真投的阴影射线；别的射线看到代理脸（`proxyAlbedo` 的朗伯漫反射），照常投影、溢色、遮蔽。`indirectGain` 大于 0 时外观脸另收在别的表面上或介质里散射过来的光（穿过透明面不算散射）。卡通的代码只编进有卡通材质的场景的内核（编译开关 `toon_closure`），别的场景内核源码逐字不变。参数表与求值的细节见 [STRUCTURES.md](STRUCTURES.md)「材质记录」与「与 Cycles、与上游不一样的地方」第 69 条；对拍在 `../chassis/toon.test.mjs`（`scenepack.mjs` 的 `toonPack`：卡通球、写实的地面、镜子与挡板，照 `../chassis/toon.mjs` 逐像素对，镜子里看到的是外观脸，描边要的三层与写实材质逐位相同，同种子两遍逐位相同；半透明的挡板挡主光时可见性是透过的份额；接间接光的射线穿过透明的顶棚、发光的体积时不收直接看到的光），`toon.mjs` 与 `toon.js` 的默认值与算式由仓库根的 `tests/engine/toon-core-parity.test.mjs` 核对。
- 景深：相机表带 `focusDist`、`fstop` 两列时颜色样本走薄透镜（圆形光圈），镜头半径 = `sensorHeight` ÷ (2 tan(`fovY` ÷ 2)) ÷ `fstop` ÷ 2（场景包契约 5.11 的孔径直径的一半），对焦面垂直于视线、离相机 `focusDist` 米；口径照 Cycles，出处在 `src/lib.rs` 的 `prepare_with_seed` 的注释里。辅助样本恒是针孔。解析对拍在 `../chassis/dof.test.mjs`：黑底上的小亮点（`scenepack.mjs` 的 `glowPack`）带景深与不带各渲一遍，亮度分布的方差之差就是弥散圆的方差（直径 c 的均匀圆盘每个方向 c² / 16），换回直径对薄透镜公式；量具在 `../chassis/glow.mjs`。
- 运动模糊：`--shutter-angle`（度，0 到 360；0 或不给就是不开，画面与加这个参数之前逐字节相同）。
  - 快门窗口开着 w = 快门角 ÷ 360 帧，`--shutter-position` 定它放在哪（时间键契约 5.5）：`start`（缺省）从帧起点打开 `[F, F + w)`，`center` 以帧起点为中心 `[F − w ÷ 2, F + w ÷ 2)`，`end` 在帧起点关上 `[F − w, F)`；对应 Cycles 的 `MOTION_POSITION_START`、`CENTER`、`END`（`blender/object.cpp` 第 601 到 616 行，Blender 默认 `CENTER`），对拍时两边设成同一个。曝光曲线是平的，时刻在窗口里均匀分布，与 Cycles 默认的快门曲线相同（`scene/camera.cpp` 第 170 到 172 行）。
  - 窗口里的状态取每帧状态表相邻两行的插值（第 k 行是第 k 帧起点的状态）：F 之后的时刻取第 F、F + 1 行，F 之前的取第 F − 1、F 行（`pack::build_at`）。场景包带快门子帧状态表（场景包契约 3.8 `frames.shutter`：每帧快门里几个时刻的实例矩阵与相机，偏移相对本帧；从 Blender 导出时开 `shutterStates`）时，整帧行与子帧行按时刻排成关键时刻，窗口里的时刻取前后相邻两个关键时刻插值（`pack::moment_rows`），下面说的「相邻两行」都换成相邻两个关键时刻；没有子帧行的包读法与以前逐位相同。变形网格的顶点位置在两行之间线性插值，每角法线线性插值后归一化（同 Cycles 变形运动模糊在两个关键时刻之间的取法，`kernel/geom/motion_triangle.h`）。实例与相机的矩阵照 Cycles 变换分解后插值（`src/cycles_transform.rs`：旋转走四元数球面插值，平移、缩放、切变线性；不是矩阵逐项线性插值），两行逐位相同的不插值、F 那一刻原样取第 F 行。相邻两行的 `fovY` 不同（快门里在变焦）时，相机半视角的正切在两行之间线性插值（Cycles 的透视运动，`pack::half_tan_between`，和 motion 层同一个值），光圈与对焦距离仍是第 F 行的（Cycles 的光圈由这一帧的焦距与 f 值算一次，透视运动只换投影）；两行的 `fovY` 都和第 F 行的相同时不碰，和不变焦逐位相同（子帧行里变焦后停住的一段，两个关键时刻相同、却和第 F 行不同，照样换）。景深两列、灯、材质取第 F 行的；实例在夹住那一刻的两行里有一行被隐藏（九个数全 0）时，那一刻取第 F 行的（显隐不插值）。窗口要的行包里没有（第 0 帧之前、最后一帧之后）时渲之前报 `usage.bad-argument`（`at` 是 `frame`）：从帧起点打开、以帧起点为中心的快门渲不了最后一帧，以帧起点为中心、在帧起点关上的渲不了第 0 帧；带子帧行时窗口落在第 0 帧最早、最后一帧最晚的关键时刻之内就渲得了；端点在外面不到 1e-6 帧、那个关键时刻又是子帧行的，当作落在它上面（`pack::KEY_SLACK`：导出时 Blender 的快门时长是 32 位浮点，0.7 帧存成 0.699999988，渲染时的快门角换成帧数是双精度，两边差在 1e-8 帧的量级；整帧行在整数时刻上没有这个舍入，没有子帧行的包伸出去多少都照旧报错）。
  - 窗口里动的实例（窗口要插值的相邻两个关键时刻有不同的，`pack::rows_in_motion`）照 Cycles 不把法线烘进世界空间：Cycles 开着运动模糊时 `apply_static_transforms` 跳过 `use_motion` 的物体，只被一行用的网格也是（不开快门时照旧烘，见上面「法线照 Cycles 的存储精度」）。这样快门里各个时刻的场景只差实例在哪；相机的位置、朝向与变焦在每个时刻各自的全局参数里。
  - 和 Cycles 不一样的三处。一，Cycles 的关键帧是快门打开、正中、关闭三个时刻各求一次场景（物体的运动步数默认 1，相机的视角也是这三个时刻各求一次），在它们之间用同一个插值；场景包带子帧行时（导出器照 Cycles 在快门里求场景的那几个时刻导出），渲染的快门与导出时场景的相同，两边的关键帧就相同；只有整帧行时关键帧是相邻的整帧，匀速的平移与绕定轴的转动两边相同，一帧之内有加速度的运动、变焦速度在变的推拉两边不同。二，Cycles 每条相机射线各取一个时刻；这里把窗口等分成几段，每段整幅画面用同一个时刻（`Gpu::render_shutter`）：输出缓冲跨各段接着累加，每段重建一次场景，内核的着色器与两种加速结构不动。段数不给时等于每像素采样数（每个颜色样本一个时刻），收敛后的画面与逐射线取时刻相同；`--shutter-samples N` 把段数定成 N（超过采样数时取采样数），段数少了会看见 N 个错开的重影。三，快门里变焦时内核的光线锥张角跟着那一刻的正切，Cycles 的光线微分取正中那一刻的像素步长（`kernel/camera/camera.h` 第 116 行）；快门两端两边差快门时长一半里的变焦比例（一帧变焦 1%、快门 180 度时 0.25%），只影响贴图与凹凸取的锥宽。
  - 各段的时刻等距：第 i 段取 `(i + 相位) ÷ 段数`，相位由内核种子定，同一个种子两遍取到同样的时刻、画面逐字节相同。统计多一段 `shutter: { angleDeg, steps }`，快门位置不是 `start` 时多一项 `position`。
  - 辅助层（`depth`、`objectId`、`normal`、`motion`）不受快门影响：取第 F 帧起点那一刻、针孔（时间键契约 5.7）。`motion` 的值开着快门时照输出通道契约 5.6 取快门打开、关上两个时刻（见下面 `--passes` 一条）。
  - 每段只动了实例时原位改（`Gpu::update_shutter_step`）：已经传上显卡的那一份留一个处理器上的副本（`ShutterCopy`：三角形顶点、属性与软件求交的树原样，别的只留摘要），这一段的场景和它逐字节比，只差实例在哪时只重写实例记录与物体表两张表、换上这一刻的 TLAS 变换在显卡上重建 TLAS，三角形、属性、BLAS 与别的表都不重传；差了别的（软件求交把实例摊平成世界空间的三角形、内核变体不同……）就整份重传，之后的段和重传的那一份比。原位改与整份重传渲出的颜色逐位相同（库测试 `pack::shutter_steps_updated_in_place_render_as_full_uploads`）。代价：开着快门时处理器这边多留一份三角形与属性（373 行实例、去重 668 万个三角形的包约 1 GB）。统计多两项：各段上传（含比对）的总毫秒数 `timings_ms.shutter_upload_ms`，原位改的段数 `timings_ms.shutter_in_place`。
  - 代价：每段一次场景准备（处理器上照那一刻建场景）与上传（`timings_ms.submits` 每段多一次，是同步这一段的表；`trace_ms` 把各段的准备与上传也算在里面）。大场景每段上传的实测见本节末。
  - 只有变形网格在变的那一段（静止的三角形与别的都相同）同样原位改：变形网格排在池的开头，这一段三角形的顶点与属性原样重写，它们的 BLAS 每一段新建（快建）、换进用它们的 TLAS 实例（`TlasInstance::set_blas`），静止网格的 BLAS 照旧；软件求交摊平的三角形变了，每段整份重传。原位改与整份重传渲出的颜色逐位相同（库测试 `pack::deforming_steps_updated_in_place_render_as_full_uploads`，硬件求交时四段都原位改）。
  - 还不支持：拓扑会变的动态网格（场景包的 `dynamic`）；卷帘快门与自定义曝光曲线；灯在快门里的移动；子帧行与变形网格在同一个包里（场景包契约 SP20 拒收）。
  - 解析对拍在 `../chassis/shutter.test.mjs`（`glowPack` 的细条，量具同景深）：匀速平移的细条模糊带长等于速度乘快门时长、重心顺运动方向挪半段，快门 180 度与 360 度、软件求交与默认求交各一遍；匀速旋转的辐条覆盖角等于角速度乘快门时长、到中心的平均距离不变（矩阵逐项线性插值走弦的负对照必须对不上）；移动的相机让不动的细条往反方向抹开；快门以帧为中心的负对照必须对不上；同种子两遍逐字节相同；不动的场景开着快门与不开逐字节相同。和景深同时开时两样的方差相加。苹果 M5 Pro（Metal）上的读数（均值 ± 标准误）：平移快门 180 度，模糊带长期望 12.123、量得 12.124 ± 0.014 像素，重心位移期望 6.061、量得 6.063 ± 0.004；360 度，24.246 对 24.241 ± 0.008，12.123 对 12.125 ± 0.010（软件求交与默认求交读数相同）；相机移动，重心位移期望 −6.061、量得 −6.060 ± 0.004；旋转，覆盖角期望 0.6667、量得 0.6662 ± 0.0003 弧度，到中心的平均距离之比 1.0005 ± 0.0003（走弦是 0.787）。快门位置：以帧起点为中心，模糊带长 12.122 ± 0.012、重心位移期望 0、量得 −0.002 ± 0.005；在帧起点关上，重心位移期望 −6.061、量得 −6.061 ± 0.006（三帧的包渲第 1 帧，窗口前半段取第 0、1 行；当成从帧起点打开的负对照对不上）。网格逐帧变形的细条（实例矩阵不动，变形表里四个顶点每帧平移，快门 180 度）：模糊带长期望 12.123、量得 12.124 ± 0.014 像素，重心位移期望 6.061、量得 6.063 ± 0.004（软件求交与默认求交读数相同）。快门里的子帧行（细条在快门前一半走完一段、后一半停住，快门 180 度）：方差之差折成段长期望 13.554、量得 13.550 ± 0.014 像素，重心位移期望 9.092、量得 9.092 ± 0.006（只照整帧行插值的负对照是 3.031）。库测试：`cycles_transform` 的四条、`pack` 的 `a_moment_in_the_shutter_is_between_two_rows`、`a_moment_before_the_frame_takes_the_rows_before_it`、快门子帧行的 `shutter_states_are_read_and_checked`、`without_sub_frame_rows_the_moments_are_the_whole_rows`、`a_moment_in_the_shutter_takes_the_sub_frame_rows`、`sub_frame_rows_cover_the_shutter_window`、`zoom_that_stops_inside_the_shutter_reaches_the_color_samples`、`a_window_end_rounded_past_a_sub_frame_row_lands_on_it`、`an_old_pack_window_past_its_first_or_last_row_is_refused_however_close`、`a_shutter_ending_on_a_hidden_sub_frame_row_gives_no_motion`、`rows_moving_in_the_shutter_keep_their_normals_unbaked`、`shutter_steps_updated_in_place_render_as_full_uploads`；开着快门的 motion：`motion_with_the_shutter_open_spans_the_window`、`shutter_motion_over_a_whole_frame_is_the_frame_difference`、`a_shutter_ending_on_a_frame_that_hides_the_row_gives_no_motion`、`zoom_inside_the_shutter_interpolates_the_half_angle_tangent`；快门里变焦进颜色样本：`zoom_inside_the_shutter_reaches_the_color_samples`，插值对 Cycles 的透视运动做函数级比对（`../fncheck` 的 `half_tan_between`，快门前半段、后半段两支各比一次，按视角线性插值的负对照必须报不过）；变形网格：`deform_tables_are_read_and_checked`、`a_deforming_mesh_takes_its_frames_vertices`、`motion_follows_the_deforming_triangle`、`deform_tris_find_the_mesh_triangles`（硬件求交、软件求交、镜像件、玻璃材质）、`normal_probes_follow_the_deformed_vertices`（核对记录的 `raw` 照这一帧变形之后的顶点算）、`deforming_steps_updated_in_place_render_as_full_uploads`。
  - 大场景每段上传的实测：程序生成的多零件场景（`../chassis/manyparts.mjs`，373 行实例、去重 668 万个三角形）改成两帧（第 1 帧每个实例沿 x 挪 0.05、绕自己的 y 轴转 0.1 弧度），渲第 0 帧 640×360、每像素 16 个样本、快门 180 度分 16 段，读 `timings_ms.shutter_upload_ms` ÷ 段数；同一份源码另编一个把原位改关掉（每段整份重传）的程序，两个交替各渲 3 遍。苹果 M5 Pro（Metal）：每段 172 到 192 毫秒 → 11.0 到 11.5 毫秒，16 段全部原位改，整帧 10.5 到 12.2 秒 → 7.8 到 8.1 秒。RTX 5090（Vulkan，独占显卡计时）：每段 362 到 428 毫秒 → 23.9 到 27.1 毫秒，16 段全部原位改，整帧 23.5 到 25.1 秒 → 9.2 到 9.9 秒。同一个场景原位改与整份重传渲出的颜色逐字节相同（苹果 M5 Pro 上 motion 也比过，相同）。
- 一行实例这一帧画不画：左上 3×3 的九个数全为 0 的不建（契约 5.4）；九个数不全为 0 但行列式为 0 的（压扁成一个面、一条线），内核建场景时也不画（按 32 位浮点算，行列式的绝对值不超过 1e-30 就算 0），即行列式为 0 的那一帧这个实例不画。`pack-info` 的 `drawn` 与 `triangles` 都不算它。相机与灯（平行光那一行不读，除外）的矩阵不一样：左上 3×3 行列式为 0 时拆不出朝向，报 `contract.unsupported-input`（`at` 是 `frames.camera.file`、`frames.lights.file`）。开着快门时相邻两行各自合法、插值出的相机矩阵却压扁的（比如前后两帧镜像相反），同样报 `contract.unsupported-input`（`at` 是 `frames.camera`）。实例表可以是 0 行，建出来什么都不画。
- 镜像要取反，画面上量得出来：镜像件共用没换绕序的网格，变换后叉乘出的几何法线朝里，不取反就被当成背面（03B 全机第 0 帧平均亮度低约 8%）。守它的有两道：左右对称的小包在显卡上左右两半对得上、去掉内核的取反后分得开；核对记录的 SP7 与它的负对照（读入器不照内核对调顶点时 SP7 必须不过）。做法与 Cycles 的对应见 [STRUCTURES.md](STRUCTURES.md)「与 Cycles、与上游不一样的地方」第 56 条。
- `--passes 目录`：照输出通道契约（`beiming/kernel/contracts/passes/`）出层，每个通道一个文件，没有文件头、行主序（行从上到下，像素从左到右，一个像素里各分量挨着）、每个数 4 字节小端，文件名「通道名.类型」：`color.f32`（R、G、B、A；RGB 是样本均值、已经预乘 A）、`depth.f32`（Z，平面深度，米；什么都没打到 1e10）、`objectId.u32`（id，实体编号；0 是没打到任何实体）、`objectId.coverage.f32`（coverage：objectId 的两个分量类型不同，另放一个形状相同的文件）、`normal.f32`（X、Y、Z，相机空间：看 -Z、Y 向上）、`motion.f32`（X、Y，像素每帧，见下）、`denoiseAlbedo.f32`（R、G、B）、`denoiseNormal.f32`（X、Y、Z，Cycles 降噪特征的相机空间：看 +Z、Y 向上）；分灯组每组一个 `lightgroup-<名>.f32`（R、G、B；组名按场景包灯清单里第一次出现的次序，没写 `group` 的灯组名就是灯名；文件名里的冒号换成连字符）；外加通道声明 `passes.json`（`passes/0.1`，列这七个固定通道与 `lightgroup:<名>`）。stdout 统计多一段 `passes`：每个通道的文件、形状 `[高, 宽, 分量数]`、分量名与类型。depth、objectId、normal 取辅助样本（每个像素一条，过像素中心、针孔，不取随机数），不做平均；coverage 是首次命中的实体编号等于它的颜色样本所占的比例。背景对相机不可见（`world.visibleToCamera` 是 false）时，相机射线什么都没打到的样本 A 与 RGB 记 0；相机直接看到的可见矩形灯这时不进任何输出（只算几何，与 Cycles 不同，见 [STRUCTURES.md](STRUCTURES.md)「与 Cycles、与上游不一样的地方」第 67 条）。motion 照输出通道契约 5.6：快门角为 0 时是辅助样本的命中点在第 F + 1 帧的屏幕位置减它在第 F 帧的（原点左上、y 向下），最后一帧向后差分（第 F 帧减第 F − 1 帧；有没有第 F + 1 帧按场景包的帧数判，不看镜头的 out），只有一帧的包全 0，没打到、某一帧落到相机平面上或背后、命中的实例在另一帧里被隐藏（左上 3×3 九个数全 0）的像素 0；另一帧的位置按两帧的实例矩阵求（M_G × M_F⁻¹ × X），两帧各用自己那一行相机投影。开着快门时两个时刻是快门打开与关上的那一刻（照 `--shutter-position`），值是关上那一刻的屏幕位置减打开那一刻的、再除以快门角 ÷ 360；两个时刻的实例与相机矩阵照颜色样本的快门插值（夹住那一刻的两行有一行被隐藏的实例，那一刻取第 F 行；端点正好落在它被隐藏的那一帧或子帧时刻时和整帧差分一样写 0），但用同一种插值的双精度版（`cycles_transform::double`：32 位的球面插值绕轴慢转时差到 1e-7 弧度的量级，投到画面上是 1e-4 像素的量级；双精度版在两帧之间转不到 0.063 弧度时也不像 Cycles 那样改走四元数线性插值，否则离转轴千像素的点差到 1e-3 像素的量级）。fovY 在相邻两行（带子帧行时是相邻两个关键时刻）之间按半视角的正切线性插值（Cycles 的透视运动插值的就是这个正切），端点落在整帧上时矩阵与 fovY 都直接取那一行，所以 360 度从帧起点打开的读数等于整帧差分（输出通道契约 5.6），相邻两帧变焦也是；颜色样本的快门取同一个正切（见上面「运动模糊」一条）。内核只写命中点与物体号（输出缓冲第 8 格）与命中的三角形（第 9 格），另一帧的位置与投影在宿主一侧用双精度算（`src/motion.rs`），见 [STRUCTURES.md](STRUCTURES.md)「输出通道」。逐帧变形的网格（变形表）跟着命中三角形的顶点走：辅助样本另把命中的三角形（内核的全局号）写进输出缓冲第 9 格（`FILM_AUX_PRIM`，冻结标记 1.2.16），宿主照准备好的场景找回它是几何文件里这个网格的第几个三角形（`pack::DeformTris`），命中点按辅助样本那一刻的实例矩阵的逆变回网格自己的坐标、在这个三角形上求重心坐标，另一时刻取同一个三角形的三个顶点（变形表那一行，快门里的时刻照颜色样本线性插值，双精度）上同一个重心坐标的点，再用那一刻的实例矩阵变过去（`motion::Deform`）。拓扑会变的动态网格（`dynamic`）没接。要辅助层不改颜色：同一个包加不加 `--passes`，颜色逐位相同。要辅助层时用内核的另一个变体（编译开关 `aux`：多一个入口 `aux_sample` 跑辅助样本，颜色样本数覆盖率）；不加 `--passes` 时编出来的颜色内核里没有这两样，不为辅助层多花时间。计时在 stdout 统计的 `timings_ms.aux_ms`。
- `--light-paths`（要同时给 `--passes`）：另出输出通道契约 3.1 的八个光路通道（5.11），每个一个 `<通道名>.f32`（R、G、B）：`diffuseDirect`、`diffuseIndirect`、`glossyDirect`、`glossyIndirect`、`transmissionDirect`、`transmissionIndirect`、`emission`、`environment`，通道声明里跟着列出。口径照 Cycles 的同名渲染层：直接光是相机第一次命中处阴影射线照到的灯加材质采样第 1 次弹射打中的发光与背景，间接光是更深的，按第一次命中处的闭包份额分三类，导出值是光的累加和除以同类表面颜色的累加和（Cycles 读出时的除法，不乘表面颜色）；相机直接看到的发光、背景各进 `emission`、`environment`。三类表面颜色（样本均值）另写 `diffuseColor.f32`、`glossyColor.f32`、`transmissionColor.f32`，不是登记的通道，文件名记在 `passes.json` 的 `ext."core.surfaceColors"` 里，照 Cycles 合成颜色时用：color ≈ Σ 三类（直接 + 间接）× 表面颜色 + emission + environment。只在给了这个参数时内核才启用编译开关 `light_passes` 并扩展输出缓冲：颜色、分灯组、降噪特征与光路通道在同一趟 `main` 调度里合流写出，不再另跑第二趟；同批大小下 GPU 提交与同步次数与不给 `--light-paths` 完全一致，且带与不带 `--light-paths` 的颜色与全部辅助层逐位相同（原因与实现见 [STRUCTURES.md](STRUCTURES.md)「输出通道」的「光路通道」；RTX 5090 独占实测 `pack:studio-still@1` 640×360、1024 采样：默认自动批 `trace_ms` 820.3 → 1104.3 ms 即 1.35 倍且 `submits` 20 / `syncs` 19 相同，固定批 `BEIMING_CORE_BATCH=16` 为 863.3 → 1043.5 ms 即 1.21 倍且 `submits` 67 / `syncs` 66 相同，`color.f32` 逐位相同）。场景包材质的自发光（`emissionColor` × `emissionStrength`）只在射线打中时计入、不做直接光采样（Cycles 材质的 `emission_sampling = NONE`）。做法与和 Cycles 不一样的地方见 [STRUCTURES.md](STRUCTURES.md)「输出通道」的「光路通道」与第 62 到 64 条。和标准答案机对拍用 `node beiming/sources/core/chassis/lightpaths.mjs --root <参考包根目录>`（测试 `../chassis/lightpaths.test.mjs`）。
- 测试在 `../chassis/scenepack.test.mjs`（写出器是同目录的 `scenepack.mjs`，自己拼 GLB）：`BEIMING_CHASSIS_E2E=1` 时现编渲染程序。从 Blender 导出的场景包不进仓库，用环境变量 `BEIMING_CORE_TEST_PACKS` 列出它们的目录（按系统的路径分隔符隔开，每个目录旁边放「目录名.blender-stats.json」），不设就跳过。出层的测试在 `../chassis/passes.test.mjs`：两块前后错开的板（`scenepack.mjs` 的 `platesPack`），测试照内核的取数在 JS 里重算每个颜色样本落在像素里的哪一点、照场景规格自己求交，逐像素对编号、深度、法线与覆盖率，写通道核对记录交给 `passes/check.mjs` 判，并以「辅助层换成颜色样本的平均」做负对照；同一个文件还查透明度、加辅助层不改颜色、只有一帧的包 motion 全 0、两份从 Blender 导出的包每个通道的文件。motion 的解析对拍在 `../chassis/motion.test.mjs`：`scenepack.mjs` 的 `movingPack` 写三帧的包（板平移、板旋转、相机移动并转动），测试照场景规格自己求交、照两帧的矩阵在双精度里投影，第 0、1 帧往后差分、最后一帧往前差分，物体内部（离板边 2 厘米以上）的像素每个分量差不超过 1e-4 像素，软件求交与默认求交各一遍，方向取反的负对照必须对不上。开着快门的三种情形（板匀速平移、板绕定轴匀速转、相机平移加绕定轴转；Cycles 的插值在这几种运动下就是解析的运动）渲三帧的包的第 1 帧，快门 180 度从帧起点打开、以帧起点为中心，360 度在帧起点关上，解析值取 spec 在快门打开、关上两个时刻（帧号带小数）的矩阵；苹果 M5 Pro 上最大差：板平移 1.4e-6、板转 7.0e-6、相机 2.8e-5 像素，窗口放错位置的负对照差出 0.14 到 2.7 像素。板的网格逐帧变形（变形表：顶点照随帧线性变的斜切、拉伸、翘起，板也平移）整帧差分与快门三种窗口都比，解析值把变形当成实例矩阵乘上去的不变形的板，苹果 M5 Pro 上最大差 4.1e-6 到 6.0e-6 像素，只跟着矩阵走的负对照对不上。这些情形每帧挪几到几十像素；层文件是 32 位浮点，每帧挪上千像素时舍入本身就到 1e-4 像素的量级（2048 到 4096 像素之间相邻两个数差 2.4e-4）。
- 和 Cycles 的 Vector 通道交叉核对（一次，不当门）：Cycles 的 `primitive_motion_vector`（`kernel/geom/primitive.h`，读的是 Blender v5.2.3 的源码）返回 `(上一帧 − 本帧, 本帧 − 下一帧)` 的光栅位置差；光栅坐标 y 向上、关掉运动模糊时上一帧与下一帧取整帧的 F − 1 与 F + 1，这两样是从下面的读数推出来的（宿主一侧同步相机与物体运动的源码本机没有，没核）。所以换成输出通道契约 5.6 的口径是 `(−Z, +W)`：后两个分量取负得到「下一帧减本帧」，再把 y 翻成向下（−W 取负）。核法：苹果 M5 Pro 上的 Blender 5.2.0（Cycles，CPU），把 03B 零件 L-1 的场景包第 11、12、13 帧的实例矩阵与相机打成关键帧、关运动模糊、开 Vector 与物体编号，渲第 12 帧 320×180、每像素 1 个样本、高斯像素滤波宽 0.01（样本贴着像素中心）；核心同一帧同尺寸出 motion。比编号层 3×3 邻域都是同一个实体、两边编号也相同的 51281 个像素（核心 motion 的长度中位 0.571、最大 1.410 像素）：`(−Z, +W)` 和核心的差，中位 1.59e-4、99% 分位 2.08e-4、最大 2.51e-4 像素；`(−Z, −W)`（不翻 y）最大差 2.08 像素；`(−X, +Y)`（向后差分）中位 0.0116、最大 0.507 像素；`(Z, W)` 中位 1.0。差的那 1e-4 像素多半来自关键帧按位置、旋转、缩放拆回矩阵的舍入与像素滤波的抖动，没有往下查。核对用的 Blender 脚本与比对脚本没进仓库（读的场景包不在仓库里）。
- 读回一致性：调试开关 `BEIMING_CORE_FILM_DUMP=<文件>` 让 `core-render` 把读回的输出缓冲原样写进这个文件（小端 f32，每个像素 `film_stride` 个 vec4），全局参数原样写进「文件.params」。`../chassis/readback.test.mjs` 照读回的写法（`src/gpu.rs` 的 `Gpu::render`、`src/main.rs` 的 `write_passes`）在 JS 里从原值重算每个通道，和落盘的通道文件逐位比（七个文件全部逐位相同）；motion 不是着色器写的，拿缓冲第 8 格的命中点在双精度里重算，差不超过 1e-6 像素。负对照：每个文件改一位都被查出，换另一帧的缓冲去对，颜色、深度、覆盖率都对不上。
- 逐帧推进：`../chassis/advance.test.mjs` 拿 10 帧的包（`movingPack`，板与相机每帧都挪）按帧号 0 到 9 连续渲、再打乱次序渲一遍，场景包每帧状态表第 k 行就是镜头局部帧号 k、`sub = 0` 的状态（场景包契约 5.2、第 6 节）。测试自己从产物量、自己断言三件事：编号层逐像素对每一行状态的解析编号图，恰好第 k 行对得上；板内部覆盖率全是 1（颜色样本在板内部打到的都是辅助样本那块板）；同一帧两种出帧次序的状态摘要（颜色与辅助四层的字节）相同。时间核对记录只写 `evaluations`（帧号、`sub`、次序是请求的，摘要是量的），交给时间键契约的 T1；`frames[]` 的帧号、采样与辅助样本时刻来历是「旁观」，要镜头代码里的观测点，核心帧源没有，所以不写，T4、T5、T8、T9 这里不判。负对照：摘要改掉 T1 要拒，相邻两行状态的编号图分得开。三份测试共用的几何在 `../chassis/moving.mjs`。
- 出层转多层 EXR：`node beiming/sources/core/chassis/passes-exr.mjs <出层目录> --width W --height H [-o frame.exr] [--zip]`。读 `passes.json` 与逐通道文件（层文件没有文件头，尺寸照出层时给），每个分量一个 32 位通道，通道名是「通道名.分量名」（`color.R`、`depth.Z`、`objectId.id`、`objectId.coverage`、`normal.X`、`denoiseAlbedo.R`、`denoiseNormal.Z`…，照输出通道契约 3.1 的登记表；`objectId.id` 是 u32，其余 f32），用 `beiming/verify/exr/exr.mjs` 的 `writeExr` 写单部件扫描线 EXR（默认不压缩，`--zip` 按扫描线 ZIPS），再用 `readExr` 读回逐通道逐字节比，通道名逐个过 `isPassChannel`。往返不逐位相同或名字不在登记表里退出 4。出层目录里有几个通道就转几个，现在是七个固定通道的十八个分量，外加每个分灯组 R、G、B 三个分量。

## 降噪的口径

`render-pack` 与 `render` 的 `--hdr`、PNG 是降噪之后的（`--no-denoise` 或预设里 `native.denoise` 为假时不降噪；`--passes` 的 `color` 永远不降噪）。省略设备参数时，带 OIDN 的构建先用 CPU 降噪，失败就在 stderr 记一行 `oidn: …`，退回自带的小波降噪。默认构建没有编进 OIDN，直接用小波降噪。

`render-pack --denoise-device cpu|cuda|metal|default` 指定 OIDN 设备，`default` 交给 OIDN 选。启用降噪并显式指定设备时，缺 OIDN、设备不可用或降噪失败都会报错退出。stdout 统计的 `denoise` 记降噪方式，用了 OIDN 时另有 `denoise_device`，值为设备选项（省略时为 `cpu`）。

降噪后的颜色不进出层：输出通道契约（`beiming/kernel/contracts/passes/`）第 1 节写明降噪之后的颜色不在那一套通道里，也没给它起名字，所以降噪后的线性颜色只从 `--hdr <文件>` 出（RGB f32 小端、行主序、没有文件头，与出层的层文件同一种写法；编进 OIDN 时就是 OIDN 的结果），`--passes` 里的 `color` 仍是未降噪的样本均值。同一次渲染里，`--hdr` 与把出层的 `color`（取 RGB）、`denoiseAlbedo`、`denoiseNormal` 喂给下面的 `denoise` 子命令（按 Cycles 的行序翻过去再翻回来）得到的结果逐位相同（Mac 上 `part_03B` 第 12 帧实测）。

`oidn()` 照 Cycles（Blender 5.2）最终渲染的 OIDN 降噪接法。Cycles 宿主一侧的源码（`integrator/denoiser_oidn*.cpp`）本机仍没有；下表「Cycles」一栏里写「对拍」的，是由下面「和 Blender 对拍」的读数定下来的：照这一栏设，两边差在 1e-3 以内（Metal 逐位相同）；对 Cycles 的 `ACCURATE` 结果，这边不翻行序、或用 `FAST`、`NONE` 的设法，最大绝对差都在 2.6 以上。

| 参数 | Cycles | 改之前（上游原样） | 现在 |
|---|---|---|---|
| 过滤器 | `RT` | `RT` | `RT`，经 C 接口建（见下） |
| 输入的层 | 颜色、反照率、法线：界面属性 `denoising_input_passes` 默认 `RGB_ALBEDO_NORMAL` | 同 | 同 |
| 法线 | 相机空间（`denoising_passes.h` 用 `worldtocamera` 变过去），样本累积的均值，不归一 | 世界空间，逐像素归一 | 相机空间的均值，不归一：与出层的 `denoiseNormal` 是同一份 |
| 反照率 | 首次命中处漫反射类闭包的反照率（`denoising_passes.h`）；默认还跟反射、按粗糙度加权，背景与自发光也写进去 | 内核的反照率均值 | 不变（就是出层的 `denoiseAlbedo`：首次命中处漫反射类闭包的反照率之和，与 Cycles 的差见 [STRUCTURES.md](STRUCTURES.md)「降噪特征的规则」） |
| `hdr` / `srgb` | 开 / 关（对拍） | 开 / 关 | 开 / 关 |
| `inputScale`（旧名 `hdrScale`） | 不设，库从图上估（对拍） | 设成曝光系数 | 不设（OIDN 2.5 的默认是 NaN，即自己估） |
| 输入乘不乘曝光 | 场景线性的样本均值，曝光在显示变换里 | 颜色不乘，但曝光经 `hdrScale` 进了降噪 | 不乘，也不进降噪 |
| 预过滤、`cleanAux` | 界面属性 `denoising_prefilter` 默认 `ACCURATE`：先各用一个 `RT` 过滤器原地降噪反照率与法线（同一质量），颜色那一遍开 `cleanAux`；`FAST` 不预过滤、`cleanAux` 关；`NONE` 不预过滤、`cleanAux` 开（对拍：三档在 Blender 与这边各设成同一档，CPU 上最大相对差都不到 7e-6） | 不预过滤，`cleanAux` 取默认（关） | `ACCURATE`（`render-pack`）；`denoise` 子命令三档都能选 |
| 质量 | 界面属性 `denoising_quality` 默认 `HIGH` | `High` | `HIGH`，预过滤的两个过滤器也是 |
| 设备 | 界面属性 `denoising_use_gpu` 默认关：最终渲染在 CPU 上降噪 | 库的默认设备（OIDN 挑最快的一个） | `render-pack` 用 `--denoise-device` 选，`denoise` 用 `--device` 选，两者都默认 CPU |
| 行序 | 渲染缓冲第一行是画面最下面一行（对拍：不翻时最大绝对差 2.66） | 画面第一行是最上面一行 | 喂进去之前上下翻成 Cycles 的行序，出来再翻回 |

`oidn` crate 2.5.1（源码在 cargo 缓存里，已读）的 `RayTracing` 不够用：它的 `clean_aux()` 设的参数名是 `clean_aux`，OIDN 2.5 只认 `cleanAux`（Blender 自带库里只有这个字串），设了等于没设；它也没有单独降噪辅助层的接口。所以 `oidn()` 只用 crate 的设备与缓冲（`Device::cpu()` 等、`create_buffer`、`read`），过滤器全走它带的 C 绑定 `oidn::sys`（`oidnNewFilter`、`oidnSetFilterImage`、`oidnSetFilterBool`、`oidnSetFilterInt`、`oidnCommitFilter`、`oidnExecuteFilter`），参数名照 OIDN：`hdr`、`srgb`、`cleanAux`、`quality`。

OIDN 2.3 那一档（特性 `oidn23`，`oidn` crate 2.3.3，源码在 cargo 缓存里，已读）用同一段：C 绑定里这几个函数的参数一样，`OIDN_FORMAT_FLOAT3` 与 `OIDN_QUALITY_HIGH`（6）的值一样，过滤器名 `RT`，设备枚举 CPU、SYCL、CUDA、HIP、METAL 的编号一样（2.5.1 的绑定把枚举类型从无符号改成了有符号，值没变）；Blender 4.5.16 自带的 OIDN 2.3.3 库里同样只有 `cleanAux`、`quality`、`srgb`、`inputScale` 这些字串，而 crate 2.3.3 的 `RayTracing` 同样把它写成 `clean_aux`。差别只在 crate 的安全接口：2.3.3 的 `Device::cpu()`、`new()` 直接返回设备（不查空句柄，所以建完先查一次错），`cuda()`、`metal()` 返回 `Option`，`create_buffer` 返回 `Option`，`read` 直接返回数据，`get_error` 的错是（错误码，库的说明）；2.5.1 这些都返回 `Result`。`denoise.rs` 把这几处收进按特性二选一的 `api` 模块；两个特性同开是编译错误。

现成的三张图也能直接降噪，给对拍用（编进了 OIDN 才有，否则报错退出）：

```sh
core-render denoise --width W --height H --color c.f32 --albedo a.f32 --normal n.f32 -o out.f32 [--device cpu] [--prefilter accurate]
```

三张输入与输出都是 RGB f32 小端、行主序、没有文件头，原样喂给 `oidn()`（不翻行序）；stdout 一行统计（设备、预过滤、质量、耗时）。

### 和 Blender 对拍

```sh
node beiming/sources/core/chassis/oidn-parity.mjs [--device cpu|cuda|metal] [--prefilter accurate|fast|none] [--spp 16] [--width 320 --height 240] [--build oidn|oidn23]
```

本机的 Blender 现搭一个小场景（脚本在 `../chassis/oidn-parity.mjs` 的 `SCENE`：地面、漫反射方块、金属球、面光、弱环境光，16 采样、不自适应、种子 0），Cycles 用 OIDN、质量 `HIGH`、给定的预过滤与设备（`cpu` 关「在 GPU 上降噪」；`cuda`、`metal` 用那块显卡渲并在上面降噪），存多层 EXR（32 位、不压缩；Blender 5 是多部件，4.5 是单部件），取 `Noisy Image`、`Denoising Albedo`、`Denoising Normal` 与降噪后的 `Combined`。前三层按 Cycles 的行序翻过来喂给带 OIDN 的 `core-render denoise`（同设备、同预过滤、`HIGH`），结果翻回来和 `Combined` 逐分量比。判据：每个分量 |差| ≤ 1e-3 × max(1, |Combined|)。EXR 与场景都在临时目录里，不进仓库；记录写 `../chassis/oidn-parity/<平台>-<设备>-<预过滤>.json`（`--build oidn23` 写 `<平台>-oidn23-<设备>-<预过滤>.json`；Blender 与 OIDN 的版本、库的 sha256、程序摘要、EXR 的 sha256、读数）。脚本先过 `verifyOidnLibs`：Blender 降噪用的库就是这边链接的那一份。`--build oidn23` 对 Blender 4.5 与 OIDN 2.3：`BEIMING_BLENDER` 指向 Blender 4.5 的可执行文件（参考由它渲、库从它的 `lib/` 找），渲参考的 Blender 报的版本与锁文件这一项不同就不比，退出码 3。用 `--exr` 给现成的 EXR 时不渲参考，记录里的 Blender 版本记 `null`：这份 EXR 是哪个 Blender 渲的没有核对过。

| 机器 | Blender | 设备 | 预过滤 | 最大绝对差 | 最大相对差 | 判据 |
|---|---|---|---|---|---|---|
| 苹果 M5 Pro | 5.2.3 | CPU | `ACCURATE` | 1.49e-4 | 5.37e-6 | 过 |
| 苹果 M5 Pro | 5.2.3 | CPU | `FAST` | 2.33e-4 | 6.80e-6 | 过 |
| 苹果 M5 Pro | 5.2.3 | CPU | `NONE` | 2.48e-4 | 6.07e-6 | 过 |
| 苹果 M5 Pro | 5.2.3 | Metal | `ACCURATE` | 0（逐位相同） | 0 | 过 |
| RTX 5090（Linux） | 5.2.3 | CPU | `ACCURATE` | 1.49e-4 | 6.29e-6 | 过 |
| RTX 5090（Linux） | 5.2.3 | CPU | `FAST` | 1.91e-4 | 6.09e-6 | 过 |
| RTX 5090（Linux） | 5.2.3 | CPU | `NONE` | 1.49e-4 | 5.85e-6 | 过 |
| RTX 5090（Linux） | 5.2.3 | CUDA | `ACCURATE` | 0（逐位相同） | 0 | 过 |
| RTX 5090（Linux），2.3 档 | 4.5.16 | CPU | `ACCURATE` | 1.68e-4 | 5.06e-6 | 过 |
| RTX 5090（Linux），2.3 档 | 4.5.16 | CPU | `FAST` | 1.72e-4 | 4.99e-6 | 过 |
| RTX 5090（Linux），2.3 档 | 4.5.16 | CPU | `NONE` | 1.87e-4 | 5.67e-6 | 过 |
| RTX 5090（Linux），2.3 档 | 4.5.16 | CUDA | `ACCURATE` | 0（逐位相同） | 0 | 过 |

前八行是 OIDN 2.5 档；后四行是 OIDN 2.3 档（`--build oidn23`，链接 Blender 4.5.16 自带的 OIDN 2.3.3，参考也由它渲），记录是 `linux-x64-oidn23-*.json`。Blender 4.5 存的多层 EXR 是单部件，读法同样支持。Mac 上没有 Blender 4.5，2.3 档只在 Linux 上编过、对拍过。

同一份带噪输入，降噪前后最大绝对差约 8.7（`ACCURATE`），所以这一帧的降噪确实动了画面。5090 上 `render-pack` 同包同帧（`part_03B` 第 12 帧）默认档与 OIDN 档的出层逐位相同，stats 的 `denoise` 分别是 `atrous` 与 `oidn`。CPU 上留下的那点差（两台机器都约是判据的 0.5%）没再追：Metal 与 CUDA 都逐位相同，说明参数与输入的取法一致；CPU 一侧的差可能来自 Cycles 读渲染缓冲时乘 1/采样数与 EXR 里存的均值在末位上的不同，没有验证。

### 对拍阶梯第 3、4 级重登（`79f9130638d69ee9`）

在合并面光立体角与近距求交修正、单趟光路合流及硬件求交过程几何择近修复后的本次实测内核快照（源码摘要 `79f9130638d69ee9`）上，于 RTX 5090（Linux，Vulkan）重跑第 3 级（`level3.mjs`）与第 4 级（`level4.mjs`）【实测】：

- **第 3 级（`level3.mjs`）**：6 组程序化材质球参考包全部通过，退出 0（含首次负对照另编，总墙钟 359.9 秒），全部 HDR-FLIP 低于 1.25× 地板且 Welch 显著比例为 0、p 值直方图平：`l3-furnace-rough-m0` 2.801e-4 / 3.481e-4、`l3-furnace-rough-m1` 4.089e-4 / 5.128e-4、`l3-furnace-base` 7.406e-4 / 8.991e-4、`l3-area-rough-m0` 7.552e-3 / 9.338e-3、`l3-area-rough-m1` 1.758e-2 / 2.160e-2、`l3-area-base` 1.114e-2 / 1.320e-2；两条负对照（关闭多重散射 GGX 能量补偿、常量世界强行开回环境光源采样）均判出。
- **第 4 级（`level4.mjs`）**：
  - `l4/b`：`l4-point`（`color` 8.573e-3 / 1.062e-2，Welch 5.1e-4 平，能量比 0.9999）、`l4-sun`（`color` 3.544e-3 / 4.008e-3，Welch 0 平，能量比 1.0000）全过。
  - `l4/c`：构造灯光链接自检通过（`keyMax = 0`、`colorMax = 0`）；参考包链接比值 3.964e-3 对 Cycles 收敛图 3.960e-3。
  - `l4/d`：`l4-bevel`（`color` 5.373e-4 / 6.388e-4，高光 IoU 0.9974、圆角剖面 RMS 0.0985 度、高光带宽相对差 0.0055；降噪前 5.373e-4 / 5.099e-4、降噪后 6.164e-3 / 9.058e-4）与 `l4-ao`（`color` 2.308e-3 / 3.017e-3，勾线 IoU 0.9675；降噪前 2.308e-3 / 2.411e-3、降噪后 4.030e-3 / 2.071e-3）全过。
  - `l4/e`：`l4-mirror`（`color` 1.082e-2 / 1.357e-2，高光 IoU 0.9971；降噪前 1.082e-2 / 1.085e-2、降噪后 1.336e-2 / 9.641e-3）全过。
  - `l4/a`：27 个高光取值点中 `r013` 与 `r022` 共 18/18 全过；`r006` 9/9 的 HDR-FLIP、能量比（0.9999–1.0000）与零自检均过，保留既有已知 6 帧（`k1#0/#1`、`k4#1`、`k10#0/#1/#2`）参考包单精度 `asin` 相消导致的 Welch `flat = false`（见 [STRUCTURES.md](STRUCTURES.md) 第 50 条与 `beiming/verify/signoffs.json`）。
  - 5 条负对照（关灯光链接、矩形灯去 MIS、去阴影终止偏移、倒角退回着色法线、遮蔽恒 1）全部判出。

### 对拍阶梯第 5 级

```sh
node beiming/sources/core/chassis/level5.mjs --root <参考包根目录> [--only <场景包名>] [--no-negative] [--out 报告.json]
```

第 5 级是棚拍静帧逐通道：同一个（场景包, 帧）的物理参考与生产参考两套都比，两套都过才算这一帧过（[../GATES.md](../GATES.md) 第 4 节）。参考包根目录读出参考包的结果表 `refs-results.jsonl`（每行 `pack`、`frame`、`profile`、`address`），一组缺物理或生产参考、参考包清单不在，记进报告的 `missing`，有漏的不算过。核心照参考包清单出 16 个种子（`render-pack --passes --light-paths`）：反弹照第 3 级的 `MATCH`，夹取、滤光泽照清单的 `clamp`、`filterGlossy`，像素滤镜盒式宽 1。门都从阈值文件读（`k` 与 `level5` 一段）：

- 清单 `channels` 里的 `color`、八个光路通道、各分灯组逐层判：能量比（核心 16 个种子整帧和的均值对参考包收敛图）在 `level5.energy`（[0.95, 1.05]）以内，收敛图这一层为 0 时核心 16 个种子也要逐位全 0；核心种子 0 对参考包 seed00 的整帧 HDR-FLIP 平均值不超过 k 乘地板（`color` 的地板读清单的 `floor.seedVsSeedFlipMean`，别的层拿参考包 seed00 对 seed01 现算）。Welch 只记不判（`level5.recordOnly`）。
- 子层（八个光路通道、各分灯组）的 HDR-FLIP 用 `color` 层（参考包 seed00）的曝光区间，核心对参考、参考对参考两边都是；`color` 照旧用它自己的。每个子层自己的曝光区间下的两个读数照算，记在报告里这一层的 `floor.ownExposure`（`color` 没有这一项），只记不判。为什么这样判见下面「子层的曝光区间」。
- `color` 另判 Rec.709 亮度第 1、50、99 分位：核心 16 个种子的均值图对参考包收敛图，相对差不超过 `level5.percentileRel`（3%）。参考的那一分位是 0 时（世界对相机不可见，背景全黑，第 1 分位落在背景上）相对差没有定义：核心也是 0 算一致，不是 0 判不过。
- 每一套记核心 16 次渲染的墙钟秒数（含起进程、读场景包、建树），给对拍闸的轮次表。
- 负对照两条，各出 4 个种子：生产参考那一套改用物理参考的设置（不夹取、不滤光泽），至少一个通道判不过；场景包抄一份、每盏灯的功率乘 1.10，每一个有灯的分灯组层都必须从过变成不过（只有世界的那一组不算，灯功率乘多少它都不变）：同一批种子（正式那一轮生产参考的前 4 个）没乘之前要过，乘了之后判不过；没乘之前就不过的层不算判出。参考和核心这一层没乘、乘了都全黑的（这盏灯照不到这一帧，功率乘多少都还是全黑）不计入；计入的层一层都没有，不算判出。功率逐帧给的场景包（灯表带 `watts` 列）这条负对照改不了，直接报错。

参考包清单里像素滤镜只记 `box`、不记宽度。Blender 把盒式的宽一律当 1 交给 Cycles【实测：Blender 5.2.0 盒式宽 0.01、1、1.5 渲同一场景，三张逐位相同】，所以出题脚本里留下的宽 0.01 不起作用，核心按宽 1 出（与不给像素滤波参数逐位相同）。第一轮照宽 0.01 出，核心的边缘是锯齿、参考是抗锯齿的，`color` 的 HDR-FLIP 是地板的 3 倍多，差的四分之三在轮廓上；下面的读数都是宽 1 的。

**子层的曝光区间**：这一条是看到读数之后改的，原先每一层各用自己的曝光区间；门限（`k`、能量比、分位）一个都没有动。HDR-FLIP 的曝光终点取「参考图的中位亮度映射到 0.85」那一档。子层大半像素是 0（背景、照不到的面），中位亮度是 0、被抬到单精度机器精度，终点退到 +24.08 档（这一帧的 `color` 是 −1.77 到 +5.07 档）。增益 2^24 之下 1e-7 的值就饱和，比的是暗部像素是不是恰好为 0。核心每个着色点每盏灯各采一次，Cycles 按灯光树每点挑一盏（[STRUCTURES.md](STRUCTURES.md) 第 11 条）：两边期望相同，暗部一边是密集的微小值、一边是稀疏的亮点【实测：`lightgroup:rim` 收敛值在 1e-7 到 1e-5 之间的像素里，非零像素的占比参考 6.7%、核心 31%】，这个差在画面看得见的任何曝光下都看不出来。期望相同的依据【实测，旧场景包，生产参考】：核心 16 个种子的均值图减参考 16 个种子的均值图，在亮度梯度最大的 5% 像素上（剔掉下面说的眼线区域）的均方，除以两边种子方差给出的纯噪声期望，`color`、两个直接光通道与五个分灯组层都在 1.01 到 1.07。

**读数**【实测】：03 头部（基准头部）第 0 帧，1920 × 1080，参考包每种子 1024 采样、16 个种子、收敛图 16384 采样；场景包由 `../../blender/export_pack.py` 导出，带眼睛与传感器的材质自发光。内核源码摘要 `39cade1a583973ba`，RTX 5090（Linux，Vulkan）；苹果上这一轮没有重跑。倍数是 HDR-FLIP 对地板之比，门是 1.25 倍；「旧判法」是每一层自己的曝光区间（只记），「新判法」是子层用 `color` 的曝光区间（判）。

修好眼线之后重导的场景包（包摘要 `sha256:2da7bf8c…`）、重出的两套参考（物理 `sha256:67303acb…`，生产 `sha256:1643548f…`）：

| 通道 | 物理：能量比 | 物理：旧判法倍数 | 物理：新判法倍数 | 生产：能量比 | 生产：旧判法倍数 | 生产：新判法倍数 | 判（新判法） |
|---|---|---|---|---|---|---|---|
| `color` | 1.0000 | 0.88 | 0.88 | 1.0000 | 0.85 | 0.85 | 过 |
| `diffuseDirect` | 1.0000 | 0.83 | 0.84 | 1.0000 | 0.83 | 0.84 | 过 |
| `diffuseIndirect` | 1.0006 | 0.99 | 0.93 | 1.0004 | 0.99 | 0.91 | 过 |
| `glossyDirect` | 1.0002 | 0.91 | 0.91 | 1.0002 | 0.91 | 0.91 | 过 |
| `glossyIndirect` | 1.0001 | 0.99 | 0.93 | 1.0006 | 0.99 | 0.92 | 过 |
| `emission` | 1.0000 | 0.81 | 0.99 | 1.0000 | 0.81 | 0.99 | 过 |
| `environment` | 1.0000 | 1.02 | 1.01 | 1.0000 | 1.02 | 1.01 | 过 |
| `lightgroup:fill` | 1.0000 | 1.23 | 0.84 | 1.0000 | 1.25 | 0.82 | 过 |
| `lightgroup:front` | 1.0000 | 0.87 | 0.83 | 1.0000 | 0.85 | 0.81 | 过 |
| `lightgroup:key` | 1.0000 | 1.15 | 0.88 | 1.0000 | 1.16 | 0.84 | 过 |
| `lightgroup:rim` | 1.0001 | 1.43 | 0.90 | 1.0002 | 1.45 | 0.90 | 过 |
| `lightgroup:top` | 1.0001 | 1.46 | 0.85 | 1.0001 | 1.47 | 0.84 | 过 |

透射两层两套都是两边逐位全黑，判过。亮度分位（核心对参考的相对差）：物理参考第 1、50、99 分位 −0.03%、0、−0.01%，生产参考 0、0、−0.01%。16 次渲染墙钟（独占计时）：物理 40.6 秒、生产 40.5 秒。整轮跑了两遍，上表的读数两遍逐位相同。退出 0，两套都过。照旧判法，`lightgroup:rim`、`lightgroup:top` 两套都不过（1.43 到 1.47 倍），`lightgroup:fill` 生产一套 1.247 倍、贴着门过。

负对照都判得出：

- 生产参考不夹取、不滤光泽：间接漫反射能量比 1.106、间接光泽 1.083 出门；HDR-FLIP 六个通道不过（`color` 1.99 倍，`diffuseIndirect` 1.63，`glossyIndirect` 1.55，`lightgroup:front` 1.53，`fill` 1.38，`key` 1.37）。
- 每盏灯的功率乘 1.05，五个分灯组层都从过变成不过（「乘之前」是正式那一轮同样 4 个种子的读数）：

| 分灯组 | 乘之前：能量比 | 乘之前：新判法倍数 | 乘之后：能量比 | 乘之后：新判法倍数 | 乘之后：旧判法倍数（括号里是乘之前的） |
|---|---|---|---|---|---|
| `fill` | 1.00002 | 0.82 | 1.05002 | 2.84 | 1.99（1.25） |
| `front` | 1.00003 | 0.81 | 1.05003 | 4.14 | 3.53（0.85） |
| `key` | 1.00002 | 0.84 | 1.05001 | 2.93 | 2.34（1.16） |
| `rim` | 1.00021 | 0.90 | 1.05021 | 1.23 | 1.53（1.45） |
| `top` | 1.00008 | 0.84 | 1.05009 | 1.67 | 1.80（1.47） |

  新判法下四层的 HDR-FLIP 自己就出门；`rim` 的 HDR-FLIP 是 1.23 倍、在门内，它是被能量比那道门判出的。乘 1.05 让每层的能量比正好乘 1.05，落在能量比的门上：五层都只超出 0.00001 到 0.00021，靠的是乘之前比 1 略高的那一点。所以 `rim` 这一层整体亮 5% 以内的偏差，HDR-FLIP 判不出、要靠能量比；哪天 `rim` 乘之前的能量比落到 1 以下，这条负对照会报判不出（报错的方向，不会放过）。旧判法下 `rim` 从 1.45 到 1.53、`top` 从 1.47 到 1.80，乘之前就不过，分不出灯有没有变。

旧场景包与旧参考（物理 `sha256:1b03ccff…`，生产 `sha256:f68f7d6d…`）留着没动，同一套判法下的读数：

| 通道 | 物理：能量比 | 物理：旧判法倍数 | 物理：新判法倍数 | 生产：能量比 | 生产：旧判法倍数 | 生产：新判法倍数 | 判（新判法） |
|---|---|---|---|---|---|---|---|
| `color` | 1.0005 | 1.30 | 1.30 | 1.0005 | 1.34 | 1.34 | 不过 |
| `diffuseDirect` | 1.0023 | 1.33 | 1.44 | 1.0023 | 1.33 | 1.44 | 不过 |
| `diffuseIndirect` | 1.0033 | 1.03 | 0.99 | 1.0030 | 1.02 | 0.98 | 过 |
| `glossyDirect` | 1.0007 | 1.24 | 1.37 | 1.0007 | 1.24 | 1.37 | 不过 |
| `glossyIndirect` | 1.0016 | 1.03 | 1.00 | 1.0022 | 1.03 | 1.00 | 过 |
| `emission` | 1.0000 | 0.81 | 0.99 | 1.0000 | 0.81 | 0.99 | 过 |
| `environment` | 1.0000 | 1.02 | 1.01 | 1.0000 | 1.02 | 1.01 | 过 |
| `lightgroup:fill` | 1.0001 | 1.28 | 0.88 | 1.0000 | 1.29 | 0.85 | 过 |
| `lightgroup:front` | 1.0006 | 1.13 | 1.07 | 1.0006 | 1.12 | 1.06 | 过 |
| `lightgroup:key` | 1.0009 | 1.28 | 1.07 | 1.0009 | 1.30 | 1.05 | 过 |
| `lightgroup:rim` | 1.0001 | 1.43 | 0.90 | 1.0002 | 1.44 | 0.90 | 过 |
| `lightgroup:top` | 1.0001 | 1.48 | 0.85 | 1.0001 | 1.50 | 0.84 | 过 |

旧包退出 4：`color` 与两个直接光通道不过，旧判法下再加四个分灯组层。旧判法一栏与改判法之前那一轮的读数到列出的位数相同（那一轮苹果 M5 Pro 上也跑过，倍数与 5090 最多差 0.02）。

**旧包为什么不过**【实测】：不是轮廓或折边的着色。旧场景包里眼线两块饰板的正面是自相交的面：轮廓的窄处只有 1.7 毫米宽，0.5 毫米的倒角把两侧的边挤到交叉，三角化之后有重合、朝向相反的三角形（每块 385.6 mm²）。光线打到重合的哪一片由求交器在等距离时的取舍决定，没有定义：打到朝外的一片正常着色，打到朝里的一片被 Cycles 当成背面、连每角法线一起翻面，全黑。Cycles 自己两种设备在这里就对不上，核心与显卡版一致：同一个像素处理器版参考 0.0001、显卡版（OptiX，16 个种子）0.2857、核心 0.2851。`color` 上核心与参考显著不同的像素 1634 个，按几何算出的「重合反向三角形可见」的 1533 个像素盖住其中 1505 个。只剔这块区域（外扩 12 像素），旧包生产参考种子 0 的 `color` 从 1.34 倍降到 0.85、`diffuseDirect` 从 1.33 降到 0.83；这块区域亮度梯度大，所以早先按「边」统计时显得是边上的偏差。修法在模型一侧：倒角收到不再自相交为止，新场景包里反向三角形只剩 0.01 mm²，别的网格、相机、灯与旧包逐字节相同。导出器从此拒绝这样的面（[../../blender/README.md](../../blender/README.md)「导出场景包」）。

**公开程序化棚拍参考包重登（`79f9130638d69ee9`）**【实测】：为不依赖任何外部私有素材即可复现第 5 级全通道与负对照，新增程序化场景包生成器 `../chassis/refpack-studio.mjs`（独立单测 `../chassis/refpack-studio.test.mjs`），确定性产出 `pack:studio-still@1`（`contentSha256` `f78c428a…`，8,908 个三角形、12 个实体：镜面金属地面、哑光棚拍背景、4 颗金属与电介质多粗糙度材质球、倒角陶瓷块、`ao` + `smoothstep` + `mix` 缝隙双块、不对称楔块与其镜像实例、自发光灯条，以及分属 `key`、`fill`、`rim`、`top` 四个分灯组的矩形柔光灯）。参考包按 640 × 360、每种子 1024 采样、16 个种子、收敛图 16384 采样由 Blender 5.2.3 Cycles（CPU，`gpuPeakMiB = 0`，重跑逐位相同）产出两套参考（物理 `sha256:264e7c56…`，生产 `sha256:02eff75f…`；二进制参考包留存在测试机，不入仓库）。内核源码摘要 `79f9130638d69ee9`，RTX 5090（Linux，Vulkan），单趟 `--light-paths`：

| 通道 | 物理：能量比 | 物理：旧判法倍数 | 物理：新判法倍数 | 生产：能量比 | 生产：旧判法倍数 | 生产：新判法倍数 | 判（新判法） |
|---|---|---|---|---|---|---|---|
| `color` | 1.0000 | 0.99 | 0.99 | 1.0002 | 0.94 | 0.94 | 过 |
| `diffuseDirect` | 1.0000 | 0.98 | 0.98 | 1.0000 | 0.98 | 0.98 | 过 |
| `diffuseIndirect` | 1.0005 | 1.02 | 1.02 | 1.0000 | 0.91 | 0.91 | 过 |
| `glossyDirect` | 1.0000 | 1.03 | 1.02 | 1.0000 | 1.03 | 1.02 | 过 |
| `glossyIndirect` | 0.9999 | 0.99 | 0.99 | 1.0011 | 0.91 | 0.91 | 过 |
| `emission` | 1.0000 | 1.06 | 1.03 | 1.0000 | 1.06 | 1.03 | 过 |
| `environment` | 1.0000 | 0.94 | 0.96 | 1.0000 | 0.94 | 0.96 | 过 |
| `lightgroup:fill` | 1.0000 | 0.96 | 0.97 | 1.0000 | 0.83 | 0.81 | 过 |
| `lightgroup:key` | 0.9999 | 0.97 | 0.98 | 0.9999 | 0.85 | 0.84 | 过 |
| `lightgroup:rim` | 1.0000 | 0.97 | 0.97 | 1.0008 | 0.86 | 0.84 | 过 |
| `lightgroup:top` | 0.9999 | 0.96 | 0.98 | 1.0000 | 0.85 | 0.83 | 过 |

透射两层两套均两边逐位全黑，判过。亮度分位（核心对参考的相对差）：物理参考第 1、50、99 分位 +0.01%、−0.01%、0.00%，生产参考 0.00%、+0.01%、0.00%。16 次渲染独占计时墙钟（含逐进程冷启编译与读包）：物理 187.7 秒、生产 188.6 秒。退出 0，两套全部通过且新旧判法均在 1.25× 门内。两条负对照均判出：

- 生产参考不夹取、不滤光泽：7 个通道 HDR-FLIP 判不过（`color` 3.88 倍、`diffuseIndirect` 4.72 倍且能量比 1.228、`glossyIndirect` 4.26 倍且能量比 1.105、`lightgroup:fill` 3.38 倍且能量比 1.078、`lightgroup:key` 4.45 倍、`lightgroup:rim` 3.17 倍、`lightgroup:top` 7.35 倍）。
- 每盏灯功率乘 1.05：全部 4 个分灯组在新判法（`fill` 0.81 → 2.09 倍、`key` 0.84 → 2.38 倍、`rim` 0.84 → 1.96 倍、`top` 0.83 → 2.41 倍）与旧判法（0.83–0.86 → 1.53–2.02 倍）下均单靠 HDR-FLIP 即从过翻为不过，其中 `fill`（1.05004）与 `rim`（1.05079）能量比亦出门。

### 对拍阶梯第 6 级

```sh
node beiming/sources/core/chassis/level6.mjs [--only denoise,features,color,isolation] [--devices cpu,metal] [--root <参考包根目录>] [--feature-spp 64]
```

第 6 级是成品图的降噪接法与色彩链，两半各自判，门在阈值文件 `beiming/verify/floor-gate.json` 的 `math.level6`（`denoise` 1e-3、`colorFloat` 1e-4、`color8bit` 1；上面的 `oidn-parity.mjs` 也读 `denoise` 这一格）。

- 降噪一半（`denoise`，判）：就是上一节的对拍，预过滤 `ACCURATE`，设备默认 CPU 加本机显卡（macOS Metal，Linux CUDA），两台机器各跑一遍；读数不写进 `oidn-parity/`，写进第 6 级的报告 `out/chassis/level6/report.json`。`out/` 不提交，所以两台的报告原文（含提交号、Blender、OIDN 与内核版本）抄进合入这一级的 PR 正文，留档以那里为准。
- 特征层（`features`，只记不判）：核心自己渲参考包的每个（场景包, 帧），出层的 `denoiseAlbedo`、`denoiseNormal` 对参考包收敛图里 Cycles 的 `Denoising Albedo`、`Denoising Normal`，记平均、99 分位、最大绝对差与差超过 0.01 的像素占比。差在哪里、为什么，见 [STRUCTURES.md](STRUCTURES.md)「降噪特征的规则」。它说明「核心自己出的引导图和 Cycles 的不一样」，所以降噪一半只证明接法，不证明核心降噪后的画面和 Cycles 降噪后的一样。
- 色彩一半（`color`，判）：见 [`beiming/comp/lut/README.md`](../../../comp/lut/README.md)，Blender 只在本机后台跑。判的是交付链的实际输出：锁里带 `viewChain` 时交付链照 Blender 自带 AgX 的算子链出片，`level6.mjs` 让 ffmpeg 执行这条链，和 Blender 直出比（门：浮点 1e-4、8 位 1 级），另记灰阶逐级读数、线性 1.0 以上的高光不被切平，两张三维表对调次序必须判不过。
- 负对照（`isolation`，判，色彩一半）：帧源出片链（`../source.mjs`）调 `render-pack --passes --no-denoise`，层直接从内核读回的输出缓冲写，不经降噪、不经 `src/post.rs` 的调色（曝光、泛光、局部曝光、色调映射、sRGB 编码只给 `-o` 的 PNG）。负对照在 `out/` 下的源码副本里把 `post::finish` 的曝光乘 0.25 另编，同一个场景包经帧源出一帧：color 层必须逐字节不变，预览 PNG 必须变。`level6.test.mjs` 另有一条不要显卡的检查：帧源的调用带 `--no-denoise` 与 `--passes`、不带 `--hdr`，层文件都是 `.f32`、`.u32`。
- 帧源出片链里降噪后的颜色不进出层（输出通道契约第 1 节），要降噪后的线性颜色从 `--hdr` 出，见上面「降噪的口径」。
- 采样图案照 Cycles 的蓝噪声图案（Blender 出图的默认图案），表式 Sobol 没有做，见 [STRUCTURES.md](STRUCTURES.md)「随机维度」。
- **重登读数（`79f9130638d69ee9`，Blender 5.2.3 LTS / OIDN 2.5.0 / OCIO 2.5.0）**【实测】：两台机器均整套退出 0。
  - 降噪一半（`denoise`，预过滤 `ACCURATE`，门 1e-3）：RTX 5090（Linux，OIDN 构建档 `62372efecc1ae9f6`）CPU 最大绝对差 1.488e-4、最大相对差 6.286e-6（比值 0.0046，过），CUDA 0 / 0 逐位相同（过）；苹果 M5 Pro（macOS，OIDN 构建档 `1a897f91f8e13589`）CPU 最大绝对差 1.488e-4、最大相对差 5.367e-6（比值 0.0052，过），Metal 0 / 0 逐位相同（过）；带噪输入对 `Combined` 最大绝对差 8.65–8.76。
  - 特征层（`features`，RTX 5090，64 采样，只记不判）：程序化取值点代表读数与 [STRUCTURES.md](STRUCTURES.md)「降噪特征的规则」一致（例如 `l3-area-rough-m0` 反照率均值差 7.191e-3 / 法线 1.464e-4，`l4-bevel` 2.888e-2 / 1.597e-4，`l4-ao` 5.887e-2 / 6.058e-5，`l4-mirror` 2.555e-1 / 4.342e-1）。
  - 色彩一半（`color`，AgX Medium High Contrast，sRGB，门 1e-4 / 1 级）：交付链 `gray` 1.746e-5、`saturated` 1.824e-5（Linux）/ 1.848e-5（macOS）、`knee` 1.740e-5，8 位最大级差均为 0；线性 1.0 以上 24 级高光逐级上升（最小步长 4.981e-3）；两张三维表对调次序负对照均判出（`gray` 6.087e-2 / 15 级、`saturated` 7.136e-1 / 182 级、`knee` 5.809e-1 / 148 级）；OCIO 直算对 16 位 PNG 差 3.034e-5。
  - 负对照（`isolation`，`post::finish` 曝光乘 0.25）：两机均 `color.f32` 逐字节不变、预览 PNG 变化，过。

### 对拍阶梯第 7 级

```sh
node beiming/sources/core/chassis/level7.mjs --root <参考根目录> --packs <场景包目录> [--segments A,B,D] [--determinism D,A:8] [--shutter-samples 64] [--launcher gpu-slot] [--keep] [--out 报告.json]
```

第 7 级是运动镜头序列，`level7.mjs` 目前是诊断工具，**还不是登记的门槛**：[GATES.md](../GATES.md) 里没有这一级，它的判断不进合并门。阈值照对拍阶梯第 7 级的初始门（闪烁中位数比 ≤ 1.20、95 分位比 ≤ 1.50，单帧 HDR-FLIP ≤ k × 地板），量法在 `chassis/level7.mjs` 的文件头。三段各 48 帧（缓推镜头加高速转的风扇、多部件爆炸拆分、冻结一帧每帧换种子的静止段），参考是标准答案机每帧一张 1024 spp 的带噪图加一张 16384 spp 的收敛图，核心照同一份设置出 1024 spp，两边都经同一个 `core-render denoise`（OIDN 2.5，处理器，`accurate`）降噪。

- 闪烁：窗口逐像素时间标准差。运动段 5 帧一窗：每一帧当一次锚，锚帧的像素沿核心的真值位移一帧一帧推到后 4 帧（第二步起在上一步的落点上双线性取位移），各帧在落点上双线性取降噪后的 Rec.709 亮度；位移取相邻两整帧之间的，开快门的帧另出一张不开快门、每像素一个样本的辅助层取它的 motion（开快门那一份是快门两端的平均位移，只拿来比确定性）。静止段整段 48 帧一窗（阶梯对静止镜头的算法）。两边共用核心的掩码（任一步四个邻点出画、编号对不上、相对深度变化超过 5%、透明度低于 0.99 的窗口剔掉），样本标准差除以窗口帧数减 1，一段的中位数与 95 分位核心对参考取比值：中位数 ≤ 1.20、95 分位 ≤ 1.50。参考收敛图降噪后照样算一遍，记作对齐的地板（只记）：双线性取样和逐帧变化的运动模糊在两边都有，读数贴近地板时比值主要由它定。
- 单帧：每段第 0、24、47 帧，核心降噪前对参考 seed00 的 HDR-FLIP 平均 ≤ k × 地板（参考 seed00 对 seed01），同第 3、5 级的门。
- 负对照：同一份窗口上照常算要过门、换成负对照要越过阈值（还要有有效的窗口、比值是有限数），由过变不过才算判出。运动段错位：核心一侧沿真值位移推出去的轨迹每帧再挪 (√½, √½) 像素（沿对角线、长 1 像素，窗口第 j 帧挪 j 倍，5 帧累计 4 像素），参考一侧照常；挪过去的点不看掩码，四个邻点要都在画面里，有一帧出画的窗口不算。窗口就是正式读数的那些，去掉错位后出画的；同一份窗口里核心一侧照常沿位移取一份（要过门）、错位取一份（要越过阈值）。静止段：照常的那一份就是正式读数，扰动是核心降噪后第 24 帧的亮度乘 1.05。错位取 1 像素：像素滤镜是 1 像素宽的盒子，每帧错开 1 像素就是错开一整个滤镜宽，门要查得出这么大的对齐错误；缓推段前 6 帧上中位数比随错位一路涨，每帧 0.25、0.5、1、2 像素时是 2.02、2.80、3.83、4.97，1 像素离门有三倍余量；参考收敛图同样错开 1 像素，中位数涨到 4.52 倍，涨的是画面内容错开，不是噪声换了取法。沿对角线是为了横的、竖的边都错开（只沿 x 挪 1 像素是 3.38）。不再只挑有纹理或边缘的窗口：只挑那些时 1 像素只到 1.31/1.16，贴着门。原来的做法是位移置零（核心一侧在锚点像素上原地取），错开的量就是物体自己的位移：缓推镜头大部分像素一帧挪不到 1 像素，每帧同一个种子、噪声钉在屏幕上，原地取的噪声每帧是同一个值，反倒比沿位移取更稳。整帧都算、只看动态窗口时，5090 整段上是 0.33/0.79、1.04/0.97；只看有纹理或边缘的窗口，缓推段前 6 帧上是 1.08/0.94，都判不出。单元测试照慢镜头造了序列（每帧挪不到 1 像素、带纹理、噪声钉在屏幕上）：位移置零判不出，固定错位判得出；端到端测试的板做成明暗交替的竖条，核心一侧错开时条与条之间的边对不上。
- 确定性：点名的帧另起一个 `serve` 进程再渲一遍，逐帧比 `color.f32` 与 `motion.f32` 的 SHA-256。
- 段首窗口：场景包前后各多导一帧（照段首、段尾所在镜次把时间夹住，和参考渲这两帧时快门两端取到的状态相同）。开快门的段另渲两帧：没有子帧行的场景包第一行开快门必须被拒（带子帧行的包第一行有自己的子帧行盖着窗口，不查这一项）；段首那一帧从快门打开到帧起点之前插值要用的关键时刻（没有子帧行时是前一行，带子帧行时是这一帧偏移为负的子帧行等，`level7.mjs` 的 `leadKeys`）里的实例与相机冻成段首那一行的之后，段首那一帧必须变（这些关键时刻本来就一样时只记下）。核心直接对场景包出帧，出片链在镜头第一帧截窗口的那条规矩碰不到这里。
- 渲染之前的核对：先读齐各段的参考帧，哪一帧的第一个种子不是 32 位无符号整数就报错，不拿缺省种子顶；再核对各段是不是登记的那一段（`FORMAL.segments`：缓推段源帧从 720 起逐帧加 1、爆炸段从 192 起，两段快门 180 度；静止段每帧都是源帧 720、不开快门），对不上的这一轮只当诊断。
- 齐：三段各 48 帧且都对得上登记、帧号从 0 起连续、抽检帧都在，静止段各帧种子都不同，确定性比够静止段 48 帧与缓推段前 8 帧，才出正式结论；不齐的一轮报告里 `formal` 是 false，只当诊断。中间层写在 `out/chassis/level7/` 下这一轮自己建的目录里，跑完只删它。
- 参考序列与场景包不进仓库，只在 5090 上；仓库里的端到端测试（`level7.test.mjs`，`BEIMING_CHASSIS_E2E=1`）用程序生成的会动的板与不动的板，参考由核心自己出。
- **读数（RTX 5090，Vulkan，2026-12-06，快门里取 64 个时刻；核心还没有关焦散的开关，运动段负对照还是动态窗口全算）**【实测】：三段闪烁都过；缓推段单帧过，位移置零的负对照没判出；爆炸段单帧不过，负对照判出；静止段全过。照上面的阈值判，整体没过，差两项：爆炸段的单帧、缓推段的负对照。表里闪烁是中位数与 95 分位两个统计量，各自对门；负对照写「照常 → 换上之后」的中位数比与 95 分位比。

| 段 | 窗口 | 有效窗口 | 闪烁中位数（核心 / 参考 = 比值） | 95 分位 | 对齐地板（只记） | 单帧 HDR-FLIP ÷ 地板（第 0、24、47 帧） | 负对照 |
|---|---|---|---|---|---|---|---|
| 缓推加风扇 | 5 帧 | 2993 万 | 2.19e-3 / 2.28e-3 = 0.962 | 5.76e-2 / 5.76e-2 = 1.000 | 2.03e-3 / 5.75e-2 | 1.06、1.06、1.05（门 1.25），过 | 位移置零（动态窗口 2341 万）：0.998/1.000 → 1.040/0.968，**没判出** |
| 爆炸拆分 | 5 帧 | 1977 万 | 1.12e-3 / 1.18e-3 = 0.951 | 1.86e-2 / 1.90e-2 = 0.979 | 1.15e-3 / 1.86e-2 | 1.44、2.41、1.68，**不过** | 位移置零（动态窗口 1970 万）：0.951/0.979 → 5.66/9.17，判出 |
| 静止 | 48 帧 | 76 万 | 8.60e-5 / 1.14e-4 = 0.753 | 1.61e-3 / 2.16e-3 = 0.747 | 4.90e-5 / 8.58e-4 | 1.20、1.21、1.20，过 | 第 24 帧亮度乘 1.05：0.753/0.747 → 3.40/1.18，判出 |

  闪烁与单帧的读数和 2026-12-04 那一轮（负对照改之前）逐位相同。这一轮跑的版本还没有渲染之前的两项核对，读数不受影响（三段都对得上登记、种子都有效）。缓推段的负对照：镜头推进让 78% 的窗口 4 帧内挪过 2 像素，算成动态，可画面多是平滑的面，挪几像素亮度几乎不变，原地取和沿位移取差不多（整帧都算时置零是 0.33/0.79，只看动态窗口是 1.04/0.97），这一段证明不了闪烁量得出对齐错误；爆炸段零件挪得多、边多，置零后 5.66/9.17。
  确定性：静止段 48/48、缓推段前 8 帧 8/8，`color` 与 `motion` 两遍逐位相同。段首窗口：两段开快门的场景包第一行都被拒；缓推段第一行换掉后段首那一帧变了；爆炸段的镜次从段首那一帧开始，前一行本来就和段首同一状态（参考在这里把时间夹住）。
  运动段两边的闪烁读数贴着对齐地板（缓推段中位数 2.19e-3 对地板 2.03e-3），比值主要由双线性取样与逐帧变化的运动模糊定，对降噪后噪声的区分力有限；静止段读数在地板之上，比值说的是降噪后的噪声。
  爆炸段单帧不过的原因：参考关了反射与折射焦散（Cycles 的 Filter Caustics），核心没有这一项。同一帧（第 24 帧）逐通道能量核心对参考：`diffuseIndirect` 2.49、`glossyIndirect` 1.18、`color` 1.016；Cycles 同一帧把焦散打开再渲一张对关着的参考：2.52、1.18、1.015，核心就是开着焦散的 Cycles。爆炸段零件之间互相反射多，这一项占得大；另两段 `diffuseIndirect` 也高约 1.7 倍，但占整帧不到 4%，`color` 只差 0.1%–0.2%。要过这一项，核心得加上照 Cycles 关焦散的开关：已经加上（见上面的 `--no-caustics-reflective`、`--no-caustics-refractive`），第 7 级照参考 `ref.json` 记的设置关。

- **负对照改成错位之后的读数（苹果 M5 Pro，Metal，2026-12-07，缩减集：只渲缓推段第 0–5 帧，快门里取 64 个时刻，不比确定性）**【实测】：错位的负对照判出，照常 0.949/0.999 → 错位 3.83/1.16（有效窗口 1340416 个，和正式读数一样多，没有窗口因错位出画被去掉）；同一份中间层上原来的取法（只挑有纹理或边缘的窗口位移置零，714808 个窗口）是 0.997/1.001 → 1.08/0.94，没判出。正式读数没变：同一份中间层上新旧两版脚本算出的闪烁读数逐位相同（新版算旧版那一轮留下的层、旧版算新版这一轮留下的层，两头都比过），中位数比 0.949、95 分位比 0.999；第 0 帧单帧 HDR-FLIP 9.38e-3，门 1.33e-2（÷ 地板 0.88）。几轮之间参考与地板的读数逐位相同，核心一侧从第 5 位有效数字起有出入：这台机器上两轮核心降噪后的亮度不逐位相同（每帧相对差超过千分之一的像素 30 到 200 个，其余只差末几位），旧版脚本自己跑的两轮之间也是这样。缩减集只有 6 帧，只当诊断。

登记成门槛之前要补的：
- 爆炸段：要在核心里照 Cycles 加关焦散的开关，或者换一套开着焦散的参考——开关已加，还要在 5090 上整段重跑，看单帧过不过；
- 推镜段：负对照要换一种对平滑表面也敏感的做法——已改成核心一侧每帧错开 1 像素，缓推段前 6 帧上判得出（3.83/1.16），还要在 5090 上整段重跑确认；
- 修完后走一次签字审查。

### 光路通道对拍

```sh
node beiming/sources/core/chassis/lightpaths.mjs --root <参考包根目录> [--only <场景包名>] [--no-negative] [--out 报告.json]
```

参考包根目录有 `coverage.json` 就照它取值点；没有时（标准答案机只出了参考包、没写覆盖表）从出参考包的任务表 `jobs.json` 与结果表 `refs-results.jsonl` 拼出同样的字段。任务表里有、结果表里没有结果的（场景包, 帧），以及参考包清单不在的取值点，记进报告的 `missing`、逐条打印，有漏的不算全部过（退出 4）。每个光路通道过两道门（阈值照旧从阈值文件读，地板拿参考包 seed00 对 seed01 现算；参考包这一层全黑时核心 16 个种子也要逐位全黑），能量比（核心 16 个种子整帧和的均值对参考包收敛图）只记。

**读数**【实测】：标准答案机（Blender 5.2.3 Cycles，CPU 渲）出的光路小套五个场景包，480 × 270、每种子 1024 采样、16 个种子，收敛图 16384 采样。内核是变基到 main 之后的（冻结标记 1.2.8，含图案节点 1.2.6 与继续弹射 1.2.7；源码摘要 `66f43b7aec8d1467`），两台都按同一个提交带负对照跑，苹果 M5 Pro（Metal）与 RTX 5090（Linux，Vulkan）。表里斜线前是苹果、后是 5090；没列的层两台、两边都逐位全黑，判过（`l4-point`、`l4-sun` 除两层光泽外六层，`l4-bevel`、`l4-mirror` 的透射两层与 `emission`，`l4-emission` 的透射两层）。HDR-FLIP 的阈值是 1.25 × 现算地板，两台相同。两台的报告 `missing` 都是空的，五包都判到了。

| 场景包 | 通道 | HDR-FLIP | 阈值 | Welch 显著比例 | 能量比 | 判 |
|---|---|---|---|---|---|---|
| l4-point | `glossyDirect` | 2.08e-4 / 2.08e-4 | 3.21e-4 | 0，小 p 堆高 ✗ / 8.1e-3，小 p 堆高 ✗ | 1.0000 / 1.0000 | 不过 |
| l4-point | `glossyIndirect` | 1.54e-1 / 1.54e-1 | 1.91e-1 | 0 / 0 | 0.9960 / 0.9959 | 过 |
| l4-sun | `glossyDirect` | 3.17e-4 / 3.17e-4 | 4.41e-4 | 2.6e-3，小 p 堆高 ✗ / 4.1e-3，小 p 堆高 ✗ | 1.0000 / 1.0000 | 不过 |
| l4-sun | `glossyIndirect` | 1.65e-1 / 1.65e-1 | 2.01e-1 | 0 / 0 | 0.9967 / 0.9967 | 过 |
| l4-bevel | `diffuseDirect` | 1.18e-3 / 1.18e-3 | 1.49e-3 | 0 / 0 | 0.9999 / 0.9999 | 过 |
| l4-bevel | `diffuseIndirect` | 1.63e-3 / 1.42e-3 | 4.34e-3 | 0 / 0 | 0.0476 / 0.0297 | 门过但不作数：能量比不到 5%，两道门对低能量层判不出缺失 |
| l4-bevel | `glossyDirect` | 2.67e-3 / 2.67e-3 | 3.07e-3 | 0 / 0 | 1.0000 / 1.0000 | 过 |
| l4-bevel | `glossyIndirect` | 2.74e-3 / 2.52e-3 | 5.80e-3 | 0 / 0 | 0.0198 / 0.0205 | 门过但不作数：能量比约 2%，两道门对低能量层判不出缺失 |
| l4-bevel | `environment` | 8.56e-5 / 8.57e-5 | 1.02e-4 | 0 / 0 | 1.0000 / 1.0000 | 过 |
| l4-mirror | `diffuseDirect` | 8.44e-4 / 8.44e-4 | 1.03e-3 | 0 / 0 | 1.0003 / 1.0003 | 过 |
| l4-mirror | `diffuseIndirect` | 1.17e-2 / 1.17e-2 | 1.43e-2 | 0 / 0 | 0.9928 / 0.9928 | 过 |
| l4-mirror | `glossyDirect` | 2.88e-3 / 2.88e-3 | 3.48e-3 | 0 / 0 | 1.0000 / 1.0000 | 过 |
| l4-mirror | `glossyIndirect` | 2.96e-1 / 2.96e-1 | 3.60e-1 | 0 / 0 | 1.0020 / 1.0020 | 过 |
| l4-mirror | `environment` | 5.56e-5 / 5.56e-5 | 7.13e-5 | 0 / 0 | 1.0000 / 1.0000 | 过 |
| l4-emission | `diffuseDirect` | 1.77e-2 / 1.77e-2 | 1.99e-2 | 0 / 0 | 1.0000 / 1.0000 | 过 |
| l4-emission | `diffuseIndirect` | 2.46e-1 / 2.46e-1 | 3.04e-1 | 0 / 0 | 1.0000 / 1.0000 | 过 |
| l4-emission | `glossyDirect` | 1.75e-2 / 1.75e-2 | 1.94e-2 | 0 / 0 | 1.0000 / 1.0000 | 过 |
| l4-emission | `glossyIndirect` | 2.51e-1 / 2.51e-1 | 3.12e-1 | 0 / 0 | 1.0000 / 1.0000 | 过 |
| l4-emission | `emission` | 1.23e-4 ✗ / 1.23e-4 ✗ | 1.05e-4 | 3.0e-1，小 p 堆高 ✗ / 3.0e-1，小 p 堆高 ✗ | 1.0000 / 1.0000 | 不过 |
| l4-emission | `environment` | 5.56e-5 / 5.56e-5 | 7.13e-5 | 0 / 0 | 1.0000 / 1.0000 | 过 |

结论：两台都退出 4。按两道门，`l4-bevel`、`l4-mirror` 两包全过，判不过的是 `l4-point`、`l4-sun` 的 `glossyDirect` 与 `l4-emission` 的 `emission` 三处；但 `l4-bevel` 的两层间接光门过不作数（见下面「没覆盖到的」），真正对上 Cycles 的只有 `l4-mirror` 一包。和变基前比：`l4-bevel` 的两层直接光从不过变成过（main 起倒角图案节点求值，HDR-FLIP 1.06e-2、1.10e-2 降到 1.18e-3、2.67e-3，能量比 1.0068、0.9868 变成 0.9999、1.0000），两层间接光的能量比从 0.0076 / 0.0063、0.0002 / 0.0001 升到上表的数；其余各层的读数只在末位上动（变得最多的是 `l4-point` 的 `glossyIndirect` 能量比，0.9968 → 0.9960）。

- 负对照两条两台都判得出：「直接光与间接光对调」「光泽并进漫反射」在五包上都判不过；在两道门全过的 `l4-mirror` 上，两条都让漫反射、光泽的直接与间接四层不过，`l4-bevel` 上前一条四层都不过、后一条两层直接光不过，所以判得出不靠原本就不过的那几层。
- 口径差（只记）：核心一侧 Σ 三类（直接 + 间接）× 表面颜色 + `emission` + `environment` 对 color 的整帧相对差在 2.5e-10 到 7.4e-6 之间（`l4-mirror` 最大）；参考包的收敛图没有 `diffuseColor`、`glossyColor`、`transmissionColor` 三层，记 null。
- **单趟合流后重登（`79f9130638d69ee9`，RTX 5090 Vulkan）**【实测】：同一套光路小套五个场景包（含两条负对照，独占计时整轮 1674.9 秒，`missing` 为空）经单趟 `--light-paths` 重跑后，上表全部非零通道的 HDR-FLIP、Welch 显著比例、能量比与全黑层判定均与旧两趟版（`66f43b7aec8d1467`）到所列位数完全一致（口径差 3.84e-9 到 7.40e-6；两条负对照均判出），单趟合流无画质退化。

**没覆盖到的**：

- `l4-bevel` 的 `diffuseIndirect`、`glossyIndirect` 门过但不作数。核心只有参考包能量的 3% 到 5%、约 2%，两道门却都过（HDR-FLIP 远低于阈值，Welch 显著比例 0、只测到 104 到 107 个单元、p 值直方图平）。这两层能量低、方差高，参考包种子对种子的地板本来就大，核心接近 0 反而离 seed00 更近；这是从第 3、4 级借来的两道门在这类层上的盲区，判法与阈值都没动。缺的这部分能量为什么在，这次没再查（变基前的推断是「倒角把着色法线拧圆，Cycles 的反射射线有一部分打回方块自己」，现在核心也求倒角了，能量比只从约 0.6% 升到 3% 到 5%，这条推断不够解释）。要不要把能量比升格为门，交给阈值文件的签字流程定。
- 透射两层五包两边都是 0，这一类还没被参考包验证；上游顶替的闭包（第 63 条）这一套里没有。

**判不过的两处与原因**（下面的量都是变基前苹果上另跑的诊断，读同一套参考包，核心另出 16 个种子；不改内核。变基后这两处的 HDR-FLIP、Welch 显著比例与能量比到列出的位数都没变，诊断没重跑）：

1. `l4-point`、`l4-sun` 的 `glossyDirect`（Welch 不过，HDR-FLIP 过门、能量比 0.99998 到 0.99999）与 2. `l4-emission` 的 `emission`（两道门都不过，能量比 1.0000）：判出来的偏差主要是参考包自己的 16 个种子均值离它的收敛图远，不是核心离 Cycles 远。证据：按 8 × 8 块，核心均值减参考包种子均值，与参考包收敛图减参考包种子均值，二者的相关系数 `emission` 0.92、`l4-point` 0.83、`l4-sun` 0.67；同一个量在两边都只是独立噪声时应在 0.5 左右，对照包 `l4-mirror` 的 `glossyDirect` 是 0.45。块的平方和：`emission` 核心对收敛图 2.0e-3、参考包种子均值对收敛图 1.1e-2，`l4-point` 分别是 0.075、0.21，核心离收敛图更近；`l4-sun` 两者相当（53、55）。面片四条边上的有号差：核心对参考包种子均值上边 −8.6e-4、下边 +3.8e-4、左右 −1.8e-4，参考包种子均值对它的收敛图上边 +7.9e-4、下边 −4.5e-4、右边 +1.8e-4，几乎正好相反。推断：参考包出题用蓝噪声图案（清单 `pattern: blue-noise`），16 个种子在像素内抖动这几维上不完全独立，种子之间的离差小于它们共同偏离收敛值的量；这几层（金属地面上点光、平行光的高光，相机直接看到的发光面）几乎没有别的噪声，第 3、4 级的 color 里这份共同偏差被间接光的噪声盖住。没坐实的：参考包的 `glossyColor`（由 color ÷（直接 + 间接）反推）与核心的 `glossyColor` 逐块比也不过（`l4-point` 显著比例 0.76，均值 0.905471 对 0.905481），是同一个原因还是两边的金属反照率真有 1e-5 量级的差，没分开。

### 链接 Blender 自带的 OIDN：带 OIDN 的构建档

不起单独的降噪服务，降噪在 core-render 进程里做；链接的是 Blender 安装里自带的那一份 OIDN 动态库，按 sha256 钉住，与 Blender 降噪时用的逐字节是同一个库。这是另一个构建档，默认档不变。

```sh
node -e "import('./beiming/sources/core/chassis/build.mjs').then(m => console.log(m.buildOidnRenderer().bin))"
# OIDN 2.3 那一档（只在有 Blender 4.5 的 linux-x64 上）：
BEIMING_BLENDER=<Blender 4.5 的可执行文件> node -e "import('./beiming/sources/core/chassis/build.mjs').then(m => console.log(m.buildOidnRenderer(process.env, 'oidn23').bin))"
```

- 找库：环境变量 `BEIMING_OIDN_LIB`（Blender 的 lib 目录）；没设时找 Blender（`BEIMING_BLENDER`、macOS 的 `/Applications/Blender.app`、PATH 里的 `blender`），取它真实路径旁的库目录：macOS 是 `Contents/Resources/lib/`，Linux 官方包是可执行文件同级的 `lib/`（PATH 里的 `blender` 是链接时先解开）。
- 核对：[../chassis/oidn-lock.json](../chassis/oidn-lock.json) 按平台（`darwin-arm64`、`linux-x64`；OIDN 2.3 档在它的 `oidn23` 一项里，只有 `linux-x64`）列出库目录里全部 `libOpenImageDenoise*` 与 `libtbb*`（链接照它指向的内容）的 sha256，`build.mjs` 的 `verifyOidnLibs` 逐个比：多一个、少一个、对不上都拒绝，抛 env 类的错（退出码 3）：sha256 对不上或多出锁文件里没有的库报 `env.lib-mismatch`（帧源接口契约 5.15），缺库、缺平台报 `env.missing-tool`。构建前核一次；跑带 OIDN 的程序之前（对拍脚本）再核一次。
- 链接：`oidn` crate 2.5.1 的构建脚本（`build.rs`，已读）没开 `bundled` 时，设了 `OIDN_DIR` 就把 `$OIDN_DIR/lib` 加进链接路径、链接 `OpenImageDenoise`，不走 pkg-config；C 接口的绑定是 crate 里写好的，不要头文件。所以 `OIDN_DIR` 设成库目录的上一级（库目录必须叫 `lib`），`cargo rustc --locked --release --features oidn --bin core-render -- -C link-arg=-Wl,-rpath,<库目录>`；不开 `bundled`（它会在构建时下载）。构建目录另用 `out/chassis/target-oidn`；程序名的摘要把构建档、锁文件这个平台的一项与库目录算进去，与默认档分开存。
- OIDN 2.3 那一档（`buildOidnRenderer(env, 'oidn23')`）：`oidn` crate 2.3.3 与 2.5.1 在 Cargo 看来是兼容的两个版本（同一个大版本 2），又都声明 `links = "OpenImageDenoise"`，所以不能在本目录的 `Cargo.toml` 里写成两个可选依赖（试过：解析报 `failed to select a version for oidn`）。`build.mjs` 把进构建的文件拷到 `out/chassis/oidn23/`，在拷过去的清单里把 `oidn` 依赖改成 `=2.3.3`、特性 `oidn` 改名 `oidn23`，用本目录的 `Cargo-oidn23.lock` 换掉 `Cargo.lock`，`cargo rustc --locked --release --features oidn23`，构建目录 `out/chassis/target-oidn23`；工作树不动。crate 2.3.3 的构建脚本（已读）同样认 `OIDN_DIR`（有它就不走 pkg-config），链接与 rpath 同上。`Cargo-oidn23.lock` 与 `Cargo.lock` 只差 `oidn` 这一个包（2.3.3 不依赖 `bitflags`），`oidn-parity.test.mjs` 核这一点：改了 `Cargo.lock` 之后照它重新生成（拷到 `out/` 下改清单、`cargo update -p oidn --precise 2.3.3 --offline`）。
- 运行时找库：只靠编进程序的 rpath（`LC_RPATH` / `RUNPATH`，指向上面的库目录），不用 `DYLD_LIBRARY_PATH` / `LD_LIBRARY_PATH`。OIDN 的主库再按它自己的 rpath（macOS `@loader_path`、Linux `$ORIGIN`）从同一目录装核心库与设备库（macOS 有 CPU 与 Metal，Linux 有 CPU、CUDA、HIP、SYCL）。所以 Blender 升级或挪走之后原来那份程序就装不上库了：库目录算在程序名的摘要里，挪了地方（内容不变）下次构建会照新目录另编一份；锁文件对不上时先改锁文件（换了 Blender 就是换了库，要重新对拍）。

| 平台 | 库目录 | Blender | OIDN |
|---|---|---|---|
| `darwin-arm64`（苹果 M5 Pro） | `Blender.app/Contents/Resources/lib/` | 5.2.0 | 2.5.0 |
| `linux-x64`（RTX 5090） | 官方 Linux 包的 `lib/` | 5.2.3 | 2.5.0 |
| `linux-x64`（RTX 5090），`oidn23` 档 | Blender 4.5.16 官方 Linux 包的 `lib/` | 4.5.16 | 2.3.3（oneTBB 2021.13） |

各文件的 sha256 只写在锁文件里。几处 Blender 都只有动态库：没有头文件、没有 pkg-config 的 `.pc`、没有 CMake 的配置文件（用不着）。苹果 M5 Pro 上没有 Blender 4.5，所以没有 `oidn23` 档的库，那里只编默认档与 OIDN 2.5 档。

许可：只从本机已装的 Blender 动态链接，库不进仓库、不随仓库分发。OIDN 2.5.0 与 2.3.3（Apache-2.0）、它们装载的 oneTBB（Apache-2.0）与 `oidn` crate 2.5.1、2.3.3（MIT）登记在 `docs/rights/register.md` 的 R17 与 [THIRD-PARTY.md](../../../../THIRD-PARTY.md) 第 14 节；以后要对外分发带 OIDN 的程序，随附两份 Apache-2.0 许可（OIDN、oneTBB 各一份）与各自的 NOTICE，并保留 `oidn` crate 的 MIT 声明。

把 OIDN 档接进出片链时（宿主或作业起带 OIDN 的 `core-render` 之前），先照 `oidn-lock.json` 核一遍库的 sha256（`verifyOidnLibs`），对不上就不起程序：编好之后库目录里的文件被换掉、程序照样装得上，运行时自己不核。

`oidn` 2.5.1 与它的依赖（`num_enum`、`num_enum_derive` 0.7.6，`proc-macro-crate` 3.5.0，`toml_edit` 0.25.17+spec-1.1.0）已按 `Cargo.lock` 的校验和取进两台机器的 cargo 缓存；`oidn` 2.3.3 按 `Cargo-oidn23.lock` 的校验和取进两台机器的缓存（只有它一个包，20388 字节：它的依赖 `num_enum` 0.7.6 与构建依赖 `pkg-config` 已在缓存里）。之后的构建一律不联网。

## 大规模实例化场景的显存

规模：373 行实例（其中 146 行镜像，与原件共用网格与 BLAS）、181 个网格，按实例计 15,951,312 个三角形、去重后 6,676,310 个；两级结构（每个网格一个 BLAS、一个 TLAS 放实例）。量的是 `../chassis/manyparts.mjs` 按这个规模写出的场景包（几何是程序生成的环面，`node beiming/sources/core/chassis/manyparts.mjs <目录>` 现写，不进仓库）；同规模的一个真实场景包在 RTX 5090 上另量了一遍，各项与它只差两者去重三角形数之差（真实包 6,676,291 个）。

量法：`core-render pack-info <包> --upload 1` 每帧报这几项（与分段秒数在同一个表里）：

| 键 | 是什么 |
|---|---|
| `verts_bytes`、`attrs_bytes`、`instances_bytes` | 三角形顶点、三角形属性两块缓冲与实例表那一段实际分配的字节数 |
| `blas_bytes`、`tlas_bytes` | 驱动照这次建的写法给的预建尺寸（压缩之前；与 `core-render as-size` 问的是同一个接口；只有 Metal、Vulkan 问得到，别的后端不报） |
| `blas_scratch_bytes` | 建 BLAS 的临时缓冲：一次提交里各 BLAS 的临时缓冲排成一块，分批建时取各批里最大的那一批。按驱动给的各 BLAS 的尺寸相加；wgpu 还把每个补齐到设备要求的对齐（Vulkan 的 `minAccelerationStructureScratchOffsetAlignment`，每个最多多 255 字节；Metal 不补），这几个字节不在里面。问不到尺寸的后端不报 |
| `blas_compacted` | 建完压缩了的 BLAS 个数 |
| `blas_alloc_bytes`、`tlas_alloc_bytes` | 加速结构实际分配的字节数（压缩之后），读显存分配器的报告；只有有这个报告的后端有（Vulkan） |

苹果显卡没有分配器的报告：压缩之后的 BLAS 用 macOS 的 `footprint` 读渲染进程的显存（`Owned physical footprint (unmapped) (graphics)` 的 Dirty 列，按字节），拿压缩前后两版程序同一个场景、同一尺寸渲染途中的读数之差换算（显存按 16 KB 的页分配，181 个 BLAS 的误差在 3 MB 以内）。

| 项 | RTX 5090（Vulkan）改前 | RTX 5090 改后 | Apple M5 Pro（Metal）改前 | Apple M5 Pro 改后 |
|---|---:|---:|---:|---:|
| 三角形顶点（每个三角形 3 个 vec4，48 字节） | 320,462,880 | 320,462,880 | 320,462,880 | 320,462,880 |
| 三角形属性 | 640,925,760（96 字节） | 320,462,880（紧凑的存法，48 字节） | 640,925,760 | 320,462,880 |
| BLAS 另存的一份顶点（36 字节） | 240,347,160 | 0 | 240,347,160 | 0 |
| BLAS | 413,700,352 | 138,282,496（压缩后实际分配） | 631,033,664 | 约 303,238,976（压缩后，`footprint` 换算） |
| TLAS | 116,608 | 117,248（实际分配） | 82,944 | 82,944 |
| 实例记录（373 条 × 160 字节） | 59,904 | 59,904 | 59,904 | 59,904 |
| 合计 | 1,615,612,664（1.62 GB） | 779,385,408（0.78 GB） | 1,832,912,312（1.83 GB） | 约 944,307,584（0.94 GB） |
| 建 BLAS 的临时缓冲（峰值） | 96,200,832 | 15,065,984 | 265,320,640 | 42,459,008 |

同规模的真实场景包在 RTX 5090 上：改前合计 1,615,588,636，改后 766,234,400（BLAS 压缩后 125,133,056），临时缓冲峰值 96,193,280 → 15,118,464。处理器一侧（同一个包、`render-pack` 1920×1080、64 采样、不出层，进程的最大常驻内存）3,759,488 KiB → 1,865,248 KiB；出全部层（1024 采样）5,379,208 KiB → 3,468,804 KiB。改前改后同种子渲出的全部层逐位相同。

省在这几处：

- 离线渲染不在原地改几何，不留编辑余量（上游给实时视图留的 `EditRoom`）。场景包这一路本来就不留（实例都不是 `own_blas` 网格）；带 `own_blas` 网格或过程几何的场景少分配四分之一。
- BLAS 直接从内核的三角形顶点建（步长 16，驱动只读每行前 12 字节），不另存一份顶点；带非有限坐标的三角形在拼装顶点时就换成原点上的三个顶点。驱动给的 BLAS 尺寸与步长无关。
- 没有贴图、材质函数、不透明粒子，也没有拼进内核的体积函数、几何函数的场景（场景包都是），三角形属性用紧凑的存法（`src/scene.rs` 的 `GpuTriAttrCompact`，编译开关 `compact_attrs`）：只存三个角的法线与材质号、物体号、发光表的号，法线照原样存 32 位浮点，不编码。内核读三角形属性都经 `tri_attr`，读到的各格与完整存法逐位相同。
- 静止的 BLAS 建完就压缩（`ALLOW_COMPACTION`，wgpu 的 `compact_blas`；压缩不成的后端留着原件，不看厂商），新建的分批建（`BLAS_BATCH_TRIS`，每批不超过 2^20 个三角形，一个网格超过就单独一批），一批的压缩拷贝做完再建下一批（拷贝执行完原件才放得掉），没压缩的原件与临时缓冲只多出最大的那一批的量；最后一批做完才建 TLAS。
- 处理器一侧：几何文件直接解成 32 位浮点与整数，不经双精度；没有贴图坐标的几何不存一份全 0；几何的顶点与下标在包与每一帧的场景之间共享（`world::Geometry` 的 `Arc`），每帧只另算一份法线；`core-render` 出图用的 `prepare_once` 拼完就放掉池里的三角形（`prepare` 照旧不动它，同一份场景能再准备），`render-pack` 传上显卡之后放掉处理器这边的顶点与属性。

另：

- 上传的毫秒数（`upload_ms`，上面那个程序生成的包、640×360；各量 5 次取中位数，RTX 5090 上独占显卡计时）：RTX 5090 372.0 → 212.7；Apple M5 Pro 411.5 → 339.0。
- 输出缓冲 film（1920×1080）每个像素 `film_stride` 个 vec4：没有灯组 12、4 个灯组 16、8 个灯组 20，即 398,131,200、530,841,600、663,552,000 字节；请求了光路通道（`--light-paths`）时多 11 个、再补齐到 4 的倍数，是 24、28、32 个，即 796,262,400、928,972,800、1,061,683,200 字节；读回用的缓冲每个 `Gpu` 保留一块（`MAP_READ | COPY_DST`），首次按 film 大小分配，容量不够才增大，独立显卡上在主机内存一侧。都不在上面的合计里。
- 软件求交（`THREERT_HWRT=0`，上面那个程序生成的包，RTX 5090 实测）：实例全部平铺，15,951,312 个三角形：顶点 765,662,976、属性 765,662,976（紧凑的存法；改前与带贴图的场景 1,531,325,952），BVH 10,061,559 个节点、每个 32 字节共 321,969,888；合计 1,853,295,840（改前 2,618,958,816），再加 film。改前改后同种子渲出的全部层逐位相同。
- 对上限（`chassis/limits/`）：单个缓冲上限两台都是 4 GiB（`max_buffer_size` 4,294,967,295）；单个存储缓冲绑定上限 Metal 4 GiB、RTX 5090 2 GiB（`max_storage_buffer_binding_size` 2,147,483,644），最大的单个缓冲（软件求交的属性 0.77 GB、带贴图时 1.53 GB；8 个灯组、带光路通道的 film 1.06 GB）都在 2 GiB 以内；一个 BLAS 的三角形上限 Metal 268,435,456、Vulkan 536,870,911，TLAS 实例上限约 1,677 万，都远在上面。显存总量不在上限记录里（wgpu 不报）：RTX 5090 是 32,607 MiB（`nvidia-smi`），苹果 M5 Pro 是统一内存。

## 03B 全机：打包秒数

包：03B 全机由实验室的场景包导出器（整机重建，不删零件）在 Blender 5.2.0 后台导出，拼装段第 70–74 帧共 5 帧：130 个网格、153 行实例（141 个物体，一个物体的每个材质槽一行）、23 行镜像，按实例计 1,458,023 个三角形（含地面 2 个），去重后 1,149,343 个。包不进仓库。

量法：`core-render pack-info <包> --upload 5 --width 1280 --height 720`。同一个进程里逐帧建场景、整理三角形、传上显卡（含加速结构），不渲；每帧一行分段秒数：

| 段 | 键 | 是什么 |
|---|---|---|
| 建场景 | `build_ms` | 场景包这一帧建成内核的场景（`pack::build`：读入、平铺、实例表） |
| 整理 | `bvh_ms` | 三角形按遍历分组排好、拼成上传的顶点与属性（`prepare_as`；软件求交时还建 BVH） |
| 键 | `blas_key_ms` | 每个 BLAS 的键（见下面「BLAS 跨帧复用」） |
| 加速结构减 TLAS | `accel_minus_tlas_ms` | 从开始建加速结构到建完，减去下面单独重建一遍 TLAS 的时间：含键、BLAS 描述、分批的提交、压缩与等待，不只是建 BLAS（一个 BLAS 也不建时也有十几毫秒）。老版本叫 `blas_build_ms`；再早一版从「展开三角形」（`blas_verts_ms`，另存一份 BLAS 的顶点）之后量，那一段现在没有了（BLAS 直接从内核的三角形顶点建） |
| 建 TLAS | `tlas_build_ms` | 建完之后单独把 TLAS 再建一遍量的（只在 `--upload` 下多建这一遍） |
| 上传 | `upload_ms` | 整个上传（缓冲、表、贴图、加速结构） |
| 每帧打包 | `frame_pack_ms` | 建场景 + 整理 + 上传 |

读数（毫秒，各 3 轮的中位数；第 0 帧是进程里第一次上传，第 1–4 帧是后面四帧合在一起；RTX 5090 是 Linux、Vulkan，四版各自单独的构建目录编）：

| 显卡 | 版本 | 帧 | 建场景 | 整理 | 展开 | 键 | 加速结构减 TLAS | 建 TLAS | 上传 | 每帧打包 | 建了 / 复用的 BLAS |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Apple M5 Pro | 镜像件平铺（分段计时） | 第 0 帧 | 58.0 | 26.1 | 9.8 | — | 56.1 | 1.4 | 134.1 | 230.7 | — |
| Apple M5 Pro | 镜像件平铺（分段计时） | 第 1–4 帧 | 56.3 | 22.6 | 7.5 | — | 46.5 | 1.5 | 84.4 | 179.3 | — |
| Apple M5 Pro | 镜像件共用网格 | 第 0 帧 | 46.6 | 19.3 | 7.8 | — | 49.5 | 1.8 | 118.6 | 196.9 | — |
| Apple M5 Pro | 镜像件共用网格 | 第 1–4 帧 | 46.7 | 19.3 | 5.9 | — | 36.8 | 1.6 | 69.5 | 147.3 | — |
| Apple M5 Pro | 再加 BLAS 跨帧复用 | 第 0 帧 | 46.5 | 19.3 | 7.7 | 7.3 | 55.8 | 1.3 | 125.7 | 202.4 | 130 / 0 |
| Apple M5 Pro | 再加 BLAS 跨帧复用 | 第 1–4 帧 | 46.4 | 19.2 | 5.9 | 7.1 | 20.8 | 2.1 | 55.6 | 132.3 | 0 / 130 |
| RTX 5090 | 镜像件平铺（分段计时） | 第 0 帧 | 102.0 | 37.0 | 17.5 | — | 14.2 | 0.3 | 126.0 | 289.9 | — |
| RTX 5090 | 镜像件平铺（分段计时） | 第 1–4 帧 | 91.7 | 55.6 | 18.2 | — | 8.2 | 0.3 | 55.6 | 228.2 | — |
| RTX 5090 | 镜像件共用网格 | 第 0 帧 | 90.9 | 23.5 | 8.7 | — | 15.3 | 0.4 | 109.4 | 257.5 | — |
| RTX 5090 | 镜像件共用网格 | 第 1–4 帧 | 80.4 | 23.6 | 9.8 | — | 9.4 | 0.3 | 45.4 | 171.4 | — |
| RTX 5090 | 再加 BLAS 跨帧复用 | 第 0 帧 | 90.8 | 24.2 | 11.5 | 1.4 | 16.9 | 0.3 | 111.6 | 248.0 | 130 / 0 |
| RTX 5090 | 再加 BLAS 跨帧复用 | 第 1–4 帧 | 75.5 | 24.2 | 14.6 | 1.3 | 6.8 | 0.3 | 43.4 | 166.7 | 0 / 130 |
| RTX 5090 | 本次提交 | 第 0 帧 | 91.5 | 24.9 | 10.5 | 1.5 | 17.1 | 0.3 | 111.5 | 247.8 | 130 / 0 |
| RTX 5090 | 本次提交 | 第 1–4 帧 | 77.5 | 23.6 | 11.6 | 1.7 | 7.3 | 0.3 | 41.5 | 160.6 | 0 / 130 |

四版的程序在同一台机器上交替跑、各 3 轮（「再加 BLAS 跨帧复用」之后只改了计时的名字与场景脚本那一路，场景包这一路同一程序再量一遍，各段与上表差不到 2 毫秒）。版本之间只拿与改动相关的几段比：上传、加速结构减 TLAS、建了 / 复用的 BLAS 个数。建场景（`build_ms`，`pack::build`）这一段在不同的跑次与不同的编译之间会差约 30 毫秒、与代码改动无关：「镜像件共用网格」那一份程序早先一次跑出每帧建场景约 85 毫秒、这一次约 47 毫秒；同一个提交另外重编的一份交替跑约 78 毫秒，而它与下一版之间只差 `src/gpu.rs`、建场景的代码相同。后来复查了两处（2026-11-30）。RTX 5090 上用整机包、同一份程序连起 15 个进程，每个从第 0 帧起建 5 帧：每个进程的第 1 帧 91–99 毫秒，第 2 到 5 帧 77–85 毫秒，进程与进程之间差不到 5 毫秒，当初 47 与 85 之间的那 30 毫秒没有复现（量的时候显卡上另有任务在跑，建场景只用处理器）。苹果 M5 Pro 上只有一个 2.3 万三角形的 03B 局部包：连跑 25 个进程、每个从第 0 帧起建 5 帧，建场景平时 0.6–2 毫秒，进程里的第一帧不比后面的慢；偶尔有一帧（哪一帧都可能）到 5–18 毫秒，同一进程里帧与帧最多差 17 毫秒，量的时候机器上别的任务让负载在 20–40 之间。所以同一份程序自己是稳的（每个进程的第一帧多十几毫秒），抖动跟着处理器争用走，不是建场景的代码在某一帧多做了事（逐帧重复的读文件只有 3 KB 的预设，`scene::preset_of` 每帧读一次再解析，微秒级）；「每帧打包」（含建场景）的前后差仍要扣掉这一截再看，比较时最好在空闲的机器上交替多跑几轮。「镜像件平铺」那一版建场景高约 10 毫秒是真的：它在建场景时还要把 23 个镜像件的三角形平铺进世界坐标。

- 改动前（主线，`render-pack` 单帧，镜像件平铺）同一个包同一尺寸：苹果 M5 Pro `pack_ms` 61.5–67.2、`bvh_ms` 23.6–27.9、`upload_ms` 143.8–161.4（其中加速结构 77.0–89.1）。对照选底盘时的探针（[PROVENANCE.md](PROVENANCE.md)「选底盘时的探针读数」，RTX 5090、整机一个顶层实例、单一平材质）：打包上传 0.1175 秒、建树 0.0284 秒。都远在每帧打包 5 秒的信号阈值（[../GATES.md](../GATES.md) 第 1 节）以内。
- 镜像共用网格：镜像件不再平铺，BLAS 与三角形缓冲各小一截（`tri_blas_mb` 181.1 → 142.5，`tri_data_mb` 200.2 → 157.8，苹果 M5 Pro）。与平铺版同帧同采样（第 0、4 帧，1280×720、16 采样）逐像素比：编号层与「打没打中」每个像素都相同；深度不逐位相同的像素第 0 帧 16132 个、第 4 帧 15338 个（全画面 921600 个），全部落在 23 个镜像件上，非镜像件上一个都没有：镜像件改走实例以后交点在模型空间求（与 Cycles 不烘变换的物体一样），t 的舍入与世界坐标里求的不同。相对差的分布（苹果 M5 Pro，第 0 帧 / 第 4 帧）：中位数 9.6e-8 / 1.75e-7，99% 分位 7.2e-7 / 7.4e-7，超过 1e-6 的 72 / 61 个，最大 6.98e-6 / 4.17e-5。同一个包换成不取反的内核，深度与取反的逐位相同（取反不改交点）。颜色平均每通道差 3e-7 到 5e-7。RTX 5090 上同样比：编号层与命中逐像素相同；深度不逐位相同的 14965 / 14275 个，全在镜像件上，相对差中位数 9.4e-8 / 9.4e-8、99% 分位 7.0e-7 / 5.4e-7、最大 6.9e-6 / 2.5e-5。判法：「逐像素命中一致」只看编号层与打没打中，两台都相同；深度是舍入级的差，照实记，不进判断。
- BLAS 跨帧复用：键是分组号（网格另记一个号）、建法（快建还是快追）、各段三角形数与是否不透明、各段顶点字节的 SHA-256；键相同就用上一次上传建好的，只建新的，每次上传之后只留这一次用到的。场景包的网格都在模型空间，动的只是实例矩阵，所以第 1 帧起 130 个 BLAS 全部复用、一个不建。出片链通过常驻的 `core-render serve` 连续渲帧，后续帧的几何键相同时复用 BLAS。`pack-info --upload` 也走同一套跨帧复用。库测试 `blases_are_reused_across_uploads`（要显卡）守着：再传一次全部复用、画面逐位相同；挪动一块之后那一组重建，画面与新开一个 `Gpu` 渲的逐位相同。
- 拆缓冲：这个包不需要。最大的单个缓冲是软件求交平铺后的三角形属性，按实例计 145.8 万个三角形 × 48 字节（紧凑的存法）约 70 MB；硬件求交时按去重后的 114.9 万个算约 55 MB（离线渲染不留编辑余量），都远在单个存储缓冲绑定上限（RTX 5090 2 GiB）以内。大规模实例化的场景见上一节，最大的单个缓冲也在上限以内。

## 图案节点的闸：轮次表

[../GATES.md](../GATES.md) 第 3 节（D21 的闸）要求每一轮记一行：轮次、差距、噪声地板、三项各自过没过。这里的差距与地板是 03B 零件（`part_03B`，1.2 万个三角形）第 0 帧 color 的 HDR-FLIP 平均值：差距是核心种子 0 对参考包 seed00，地板是参考包 seed00 对 seed01，先不降噪比一次，再各自拿自己的降噪特征经同一个降噪器（`core-render denoise`，OIDN，处理器）降噪后比一次（`../chassis/level4.mjs` 的 `denoiseComparison`）。三项是第 4 级的 `l4-bevel`（倒角）、`l4-ao`（遮蔽勾线）、`l4-mirror`（镜面地面），过 = 两道门与形状量具都过。

| 轮次 | 机器 | 内核源码摘要 | 降噪前 差距 / 地板（倍数） | 降噪后 差距 / 地板（倍数） | `l4-bevel` | `l4-ao` | `l4-mirror` |
|---|---|---|---|---|---|---|---|
| 1 | 苹果 M5 Pro，Metal 硬件求交 | 25e5d63441f57be7 | 6.555e-3 / 6.835e-3（0.96） | 9.580e-3 / 5.361e-3（1.79）；改行序后没重量 | 过 | 过 | 过 |
| 1 | RTX 5090，Vulkan 硬件求交 | 25e5d63441f57be7 | 6.556e-3 / 6.835e-3（0.96） | 1.075e-2 / 5.429e-3（1.98）（2026-12-01 重量；原记 9.577e-3 / 5.361e-3（1.79）） | 过 | 过 | 过 |

降噪后一列在 2026-12-01 改过口径：交给降噪器的图原来上下颠倒，现在照 Cycles 渲染缓冲的行序（第一行是画面最下面一行）交进去、出来再翻回，与出片时一致。RTX 5090 那一行照新口径重量（降噪前的读数新旧相同）；三项取值点降噪后的差距 / 地板同时重量：`l4-bevel` 5.842e-3 / 8.267e-4（7.07）→ 6.154e-3 / 9.058e-4（6.79），`l4-ao` 4.016e-3 / 2.260e-3（1.78）→ 4.030e-3 / 2.071e-3（1.95），`l4-mirror` 1.331e-2 / 9.632e-3（1.38）→ 1.336e-2 / 9.641e-3（1.39）。苹果 M5 Pro 那一行还是旧口径的读数，这台机器上没有参考包，没重量。

这是照这张表的格式记的第一轮；之前改图案节点与继续弹射的各次读数在 [STRUCTURES.md](STRUCTURES.md) 第 57、61 条，没有按轮记。两行都没有出现信号（差距不到地板的 3 倍；三项都过，没有修坏）。三项的取值点自己的读数：`l4-bevel` color 苹果 M5 Pro 5.38e-4、RTX 5090 5.37e-4（门 6.39e-4），高光 IoU 0.9974、圆角剖面 RMS 0.516 度、高光带宽相对差 0.0055；`l4-ao` color 2.31e-3（门 3.02e-3）、勾线 IoU 0.9675；`l4-mirror` color 1.08e-2（门 1.36e-2）、高光 IoU 0.9971，两台相同到列出的位数。

## 自适应采样（issue #287）

1.2.18 起照 Cycles 原样做了：`render-pack --adaptive-threshold X`（界面上的噪声阈值，0 到 1，0 是自动）开，`--adaptive-min-samples N` 给最少样本数（0 或不给是自动）。算法、缓冲里的两格、三个入口与调度见 [STRUCTURES.md](STRUCTURES.md)「输出通道」的「自适应采样」一条，与 Cycles 的差见那里第 70 条；判据、样本分类与两趟扩张逐个对 Cycles 的真函数做了函数级比对（`../fncheck/registry.mjs`）。没开时内核与之前逐字相同。第 5 级的 `--compare-adaptive`（`../chassis/level5.mjs`）同一帧开、关各判一遍：开了的那一轮只判每一层的能量比、color 的 HDR-FLIP 和亮度分位，光路通道与分灯组这些子层的 HDR-FLIP 照算、写进报告，只记不判；开与不开的判定只在这几项上比、要完全一致，不开的那一轮照旧全判、自己要过，过松阈值（0.5）的负对照要在这几项上判得出：同一批种子（正式那一轮的前 4 个）逐项比，至少一项从过变成不过。子层只记不判，是因为 Cycles 的停采判据只读合成的 color 一层和它的半份缓冲（这里照搬），子层的噪声不受阈值约束，而子层的地板是照满采样的参考定的，Cycles 自己开了自适应也过不了；塑料件上开自适应（平均 784 个样本）与不开、固定采 784 个的四项读数最大相差约 0.0011 倍地板，差在样本预算，不在实现。注意第 5 级的门（种子 0 对参考的 HDR-FLIP 不超过参考两个种子之间的 1.25 倍）是照满采样的参考定的：阈值 0.01、最少样本数自动时大半像素采八十来个就停，color 是地板的 2 倍上下，判不过；对照里最少样本数取参考采样数的四分之三（读数见 `ADAPTIVE` 的注释）。还不能与运动模糊的快门分几步一起开。

下面是当初决定先不做时的离线评估，留作记录。

量了什么：照 Cycles（blender/cycles 的 `kernel/film/adaptive_sampling.h`、`integrator/adaptive_sampling.cpp`、`scene/integrator.cpp`，提交 6ea3d9bc）的判据离线模拟。误差 = 三通道 |全部均值 − 半数均值| 之和 ÷（0.0001 + 归一项），归一项在三通道之和小于 1 时取平方根、否则取它本身；界面阈值内部乘 5；最少样本数自动取 max(4, ⌈16 / 阈值^0.3⌉)（0.01、0.02、0.05 各是 64、52、40）；每 16 个样本查一次；没收敛的像素把上下左右（两遍盒式）的邻居拉回来。半数用「前一半样本」代替 Cycles 的 class-A 样本（内核渲 N 个样本就是前 N 个，两者都是分层较好的一半，不完全等价）。每帧在 8 到 128（步长 8）、144 到 256（步长 16）、512、1024 采样各渲一遍（`render-pack --no-denoise`，`BEIMING_CORE_FILM_DUMP` 取原始累加和），参考是 1024 采样；分析脚本不进仓库。1280×720，苹果 M5 Pro。

| 场景 | 阈值 | 平均采样数 | 样本省 | 按 SIMD 组省 | 首查后仍活跃 | 相对均方误差：自适应 / 同预算均匀 / 均匀 256 | HDR-FLIP：自适应 / 同预算均匀 / 均匀 256 |
|---|---|---|---|---|---|---|---|
| 03B 第 12 帧 | 0.01 | 81 | 68% | 67% | 1.8% | 2.0e-5 / 5.6e-5 / 1.2e-5 | 0.0115 / 0.0119（80）/ 0.0067 |
| 03B 第 12 帧 | 0.05 | 48 | 81% | 81% | 0.11% | 5.6e-5 / 1.1e-4 | 0.0146 / 0.0146（48） |
| l4-mirror | 0.01 | 92 | 64% | 62% | 8.8% | 2.2e-3 / 8.0e-3 / 2.2e-3 | 0.0146 / 0.0202（88）/ 0.0126 |
| l4-sun | 0.01 | 81 | 69% | 68% | 0.4% | 1.1e-3 / 4.4e-3 / 1.3e-3 | 0.0030 / 0.0034（80）/ 0.0025 |
| l4-emission | 0.01 | 187 | 27% | 12% | 67% | 1.5e-3 / 2.5e-3 / 1.4e-3 | 0.0374 / 0.0382（192）/ 0.0316 |
| l4-emission | 0.05 | 57 | 78% | 74% | 26% | 8.6e-3 / 1.2e-2 | 0.0669 / 0.0710（56） |

- 样本：03B 与 sun 98% 以上的像素、mirror 91% 的像素在第一次检查（最少样本数刚过）就停，emission 只停三分之一到四分之三；省的几乎全是「最少样本数到 256」那一段。阈值 0.02 时 03B 省 75%、mirror 71%、sun 75%、emission 50%。
- 画质：相对均方误差被少数难像素（镜面、亮点）主导，自适应把预算花在它们身上，同预算下低 1.3 到 8 倍，mirror、sun 与均匀 256 持平；HDR-FLIP 看整幅画面，同预算下只好 0% 到 28%（03B、emission 只差 0% 到 6%，mirror 28%、sun 12%），比均匀 256 差。也就是说，省下的大头相当于把采样数降到最少样本数，今天改 `--spp` 就能得到；自适应自己的贡献是把剩下的样本挪给难像素。
- 时间：内核一次派发算整幅画面，没有波前调度，收敛像素提前退出空出来的线程帮不了别的像素；一个 SIMD 组（8×4 像素）里只要还有一个活跃像素，整组照样跑完最慢的那条路径。按 SIMD 组算，可省时间是上表「按 SIMD 组省」（简单场景与样本省差 1 到 2 个点，emission 从 27% 降到 12%）。没打中物体的像素在这些帧里只占 1.3% 到 8.8%，占省下样本的 1.3% 到 8.9%，「背景本来就便宜」的折扣在这里很小。单次实测 `trace_ms`：80 采样比 256 采样少 64%（03B）、66%（sun），与样本省同量级。
- 当时的结论：先不实现。省下的大头靠调低采样数就能拿到，自适应自己多给的只是把样本挪给少数难像素；等出现「难像素很稀、其余早就干净」而整帧又必须打高采样的镜头时再做，照 Cycles 原样做、最少样本数开放成可配置（1.2.18 照这个做了，见本节开头）。只做空间复用的 ReSTIR 同理，等多光源室内或强间接光成了瓶颈再评。
- 没验证的：每个像素的实际代价（同一组里各像素路径长短不同，要改内核计数才量得到）、空线程每次派发的固定开销、class-A 半数与前一半的差别、5090 上的折扣；`trace_ms` 每个采样数只跑一次，512、1024 两档偏高。

## 评估过、没采用：MaterialX + OpenPBR 生成材质（issue #291）

量了什么：用 MaterialX 1.39.5 的 Python 包，把一个最小的 OpenPBR 材质（清漆 `coat_weight` 1 + 粗糙度贴图）交给它自带的 WGSL 生成器与 Slang 生成器出码，再用评估当时使用的 naga 30.0.1（`naga-cli`）校验。材质与出码脚本在没有合入 main 的分支 `exp/materialx-slang-eval` 的 `experiments/materialx-eval/`，复现命令写在 `gen.py` 开头。

- 【实测】「WGSL 生成器」（`WgslShaderGenerator`）出的不是 WGSL，是带 `#version 450` 与 `#define` 的 Vulkan GLSL，要再经 GLSL 到 WGSL 的转译才能用。naga 的 WGSL 前端在第 1 行报 `expected global item … found "#"`；改走 naga 的 GLSL 前端，顶点阶段通过并能转出 WGSL，片元阶段（2220 行）在第 71 行 `#define geometry_thin_walled bool(geometry_thin_walled)` 解析失败。
- 【实测】生成的是光栅用的表面着色器：每个闭包函数收一个 `ClosureData`（灯方向 `L`、视线 `V`、模式：反射 / 透射 / 间接 / 发光），写回 `BSDF { response; throughput; }`，即「给定一盏灯的方向算出一份颜色」，间接光读预滤波的环境贴图；分层（`mx_layer_bsdf`）用方向反照率把下层按 `throughput` 压暗。没有「按随机数采一个方向」的函数，也不返回概率密度。Slang 生成器出的形状相同（同一个 `BSDF` 结构、同样读环境贴图）。
- 【实测】内核要的是另一种形状：`shaders/closure.wgsl` 的 `bsdf_eval`（求值加概率密度）、`bsdf_sample`（采方向），闭包逐个照 Cycles 移植，D9（[../GATES.md](../GATES.md)）按 Cycles 的口径对拍。生成器的输出接不进这里，所以替代不了内核材质。
- 【实测】A 路线一侧也没有手写的物理材质可替：离屏的 TSL 材质是三档卡通与表面层（`engine/offscreen/tsl/toon.js` 231 行、`surface.js` 96 行，近一个月 3 次提交），OpenPBR 表达不了卡通分档。内核这边的材质（`closure.wgsl` 548 行、`shader.wgsl` 705 行、`../shaders/microfacet.wgsl` 474 行、`ggx_tables.wgsl` 37 行，不计空行与注释行）近一个月 31 次提交，生成方案一行也省不掉。
- 结论：不做。MaterialX 只可能在将来 A 路线要上写实 PBR 时，当作光栅一侧的材质描述来源；那时再评，且要另配 GLSL 到 WGSL 的转译（naga 的 GLSL 前端在这份生成码上过不去）。
- 没验证：Slang 经 slangc 转 WGSL 这一条【未测量】：Homebrew 没有 slangc，pip 的 slangpy 0.43.1 只带编译库、不带 slangc 命令；MaterialX 生成码与 three.js 内置物理材质的画面差异【未测量】。

## 改之前

- 每个文件第一行的来源注释保留。
- 要动材质记录、全局参数、路径状态、着色点与闭包、随机数的编号、输出缓冲，先读 [STRUCTURES.md](STRUCTURES.md)：哪些能直接加、哪些要先拿号、哪些是破坏性的改动，都写在「改动的规矩」里。要新号（闭包种类号、材质标志位、随机维度、全局参数的追加块、新表首地址的格子、输出缓冲的格子）向核心帧源的负责人要，登记进那里的登记表。
- 要求渲染结果不变的改动，改一小步就跑一次上面的 `regress.mjs --check`。显卡的着色器编译器会按上下文合并或重排浮点运算：把一段语句抽成函数、把两个量合到一个函数里算、按值返回一个大结构、把一个除法挪到调用方去做，都可能让像素末位变化，而且两块显卡各有各的敏感处，两台都要跑。已经踩到的几处写在 [PROVENANCE.md](PROVENANCE.md)「北冥加了什么」里。
- 环境变量与场景运行时接口暂时沿用上游的名字，原因见 [PROVENANCE.md](PROVENANCE.md)。
- 从上游挑新改动进来时，在 [PROVENANCE.md](PROVENANCE.md) 末节登记。
