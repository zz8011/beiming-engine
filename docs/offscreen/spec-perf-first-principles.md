# 离屏出片性能优化架构规格书（第一性原理版）

> 读者｜引擎工程师、离线渲染维护者与执行 agent　状态｜阶段 1（WP0.1–WP0.3）与阶段 2（WP1.2–WP1.3；WP1.1 按 2026-11-22 裁定撤回）、阶段 3（WP2.2、WP2.3、WP5 落地；WP2.1 No-Go 撤回；**WP5 性能未达 ≥ 40% 闸门**）与阶段 4（WP3 本机切片跑通；多机未测）已实测回填，其余阶段仍为草案（2026-11-22）　依据｜[决定书 D03 / D08 / D12](../decisions/2026-11-10-industrial-baseline.md)、[离屏出片设计与实测记录](README.md) §7.17–7.21

**一句话**：在严守「画质不降」与「预览 / 出片同源（D12）」两条红线的前提下，按物理瓶颈从大到小逐层消除固定启动、无效数据搬运、显存带宽浪费与采样复杂度上限，并通过无状态帧级切片把规模吞吐解耦到多卡 / 多机。

---

## 1. 问题定义与第一性原理模型

离线渲染从「场景数学描述 + 整数帧号 $f$」到「磁盘上合规的 H.264 成片」，端到端耗时由四类物理开销决定：

$$T_{\text{total}} = T_{\text{固定启动}} + \frac{N_{\text{帧}} \times \max\big(T_{\text{CPU}},\; T_{\text{GPU算力}},\; T_{\text{显存/总线带宽}},\; T_{\text{编码}}\big)}{\text{有效并行度 } P}$$

### 1.1 当前基线实测（2026-11-21）

测试平台：Linux x64，NVIDIA Lovelace 移动端 GPU（RTX 4070 Laptop），Node v26.8.2，`webgpu` 0.6.2，`three-webgpu` 0.187.0。下表是规格草稿形成时的历史测量，作品 `films/peng-glint/offscreen.mjs` 未入库，只用于定位结构，不作为本 PR 的验收基线。当时显式走 `--mode fast → h264_nvenc (cq 7)`、读回 `yuv420p`；**`main`（#38，a84819a3）的当前默认是 `--mode pro → libx264 High + rgba`，Fast 才是显式 NVENC 档**。测量期间本机另有常驻 ASR 进程占用约 2.4 GiB 显存与 11%–35% 算力，以下数字用于定位结构与相对比例，正式验收须按 §4.1 隔离基线复测。

| 维度 | 实测基线（作品：`films/peng-glint/offscreen.mjs`） | 物理瓶颈判定 |
|---|---|---|
| 1080p 144 帧端到端 | **3.82 s**（3.82–3.84 s），其中固定启动 **~2.6 s（68%）** | **启动主导**：着色器编译 ~0.80 s、`probeNvenc` 同步试编 0.25 s、PNG 解码 ~0.19 s、`createHost` ~0.15 s |
| 1080p 稳态单帧 | 端到端斜率 **6–9 ms/帧**；GPU 中位 **7.11 ms**（`scene` 3.02、`kuwahara` 1.38、`ink` 三遍 1.87）；主线程 `sha256` **1.65 ms/帧** | **GPU + 可消除的 CPU 哈希**：JS 业务逻辑本身仅 ~0.7 ms/帧 |
| 4K 稳态单帧 | 渲染+读回 **33.8 ms**（29.7 fps）：`kuwahara` **11.8 ms（35%）**、`scene` **10.6 ms（31%）**、`grade` **~4.5 ms（13%）**、`ink:stroke` **4.2 ms（12%）** | **GPU 采样吞吐与显存带宽**：Kuwahara 4K（`KR=10`，317 taps/px）已触及硬件约 225 G taps/s 取样上限 |
| 本机 WebGPU 硬件能力实测 | `adapter.limits.maxComputeWorkgroupStorageSize = 49152`（48 KB），但 `host.mjs` 未传 `requiredLimits` 实际仅申请到 **16384（16 KB）**；支持 `shader-f16`、`subgroups`、`timestamp-query`；`maxColorAttachments = 8` | 共享内存与 MRT 均有硬件余量，当前未启用 |

### 1.2 两条效率目标与两条品质红线

| 维度 | 定义 | 适用场景 |
|---|---|---|
| **目标 A：迭代时延（Latency）** | 单次短片（如 1080p 48–144 帧）或 lookdev 改参后看到结果的墙钟时间 | 创作调光、逐帧回归、CI 冒烟 |
| **目标 B：量产吞吐（Throughput）** | 单位时间内 1080p / 4K 终渲总帧数（长片 / 批量成片） | 多镜头成片、批量交付 |
| **红线 T0（零差异）** | 与改前输出逐字节相同，或因浮点/半精度舍入差 ≤ 1 级且 PSNR ≥ 75 dB、大差像素（≥ 5 级）为 0 | **无需重过 look 闸**；优先推进 |
| **红线 T1（同品质）** | 改变算法或采样策略以降低复杂度，视觉品质不降但像素允许可控变化 | **必须过 D08 look 闸**并由批准人签认后才能设为默认 |

**阶段 1 收紧**：WP0 全是调度、计数、Canvas 调用与内存生命周期优化，不涉及浮点算法；本阶段 T0 只接受**全部输出逐字节相同**，不允许拿上表给浮点优化预留的“差 1 级”条款放行。后续 WP1/WP2 若确需浮点或 Pass 合并，应单列为 T0f 验收，不与本阶段混写。

---

## 2. 架构红线与全局约束

1. **守住 D12 同源架构**：绝不为追逐 < 10% 的宿主 JS 开销而另起独立的 C++/Rust 渲染引擎。作品模块 `build(ctx) → { render(f) }` 仍须在 Chrome WebGPU 与 Node + Dawn 上零分叉运行。仅允许在**无作品侵入的底层输出通道**（见 WP4）评估极薄原生桥接。
2. **严守许可与边界（D03 / D12）**：不引入 `engine/native/`、RAEA、vork；新增依赖仅限宽松许可（MIT / BSD / Apache-2.0），放 `optionalDependencies` 并登记 `THIRD-PARTY.md`。文档、代码与 CLI 中**不把离屏出片称为「原生」**，对外命名不带 RTX。
3. **确定性不可破坏**：同一提交、同一机器、同一参数下，单跑、流水线（不同 `inflight`）、乱序单帧、常驻复用与多机切片合并的结果必须严格确定（像素级或码流级，按各工作包验收条款界定）。
4. **遵循仓库契约**：新命令使用 `tools/lib/cli.mjs` 的 `defineCommand` / `runCli`（支持 `--help`、`--json` 信封与统一退出码）；`engine/` 下新模块带中文头注释；所有新增能力先写失败测试（红）再实现（绿），含变异检查。

---

## 3. 分层工作包规格（WP0 – WP5）

### WP0：纯浪费清理（优先级 P0｜品质线 T0 零差异）

目标：不动架构、不改算法，先消掉已经实测证实的纯浪费项。

#### WP0.1 `probeNvenc` 异步化与初始化重叠
- **现状问题**：`engine/offscreen/encode.mjs` 的 `probeNvenc()` 用 `spawnSync` 同步试编一帧，阻塞主线程 233–286 ms，且排在 `host.load()` 与着色器编译之前。
- **规格**：
  - 新增 `probeNvencAsync(bin)`（基于 `child_process.spawn`，复用 `nvencProbeCache`，并发调用复用同一个 in-flight Promise，避免同一进程重复探测）。
  - `resolveEncodeAsync({ mode, encoder, pixFmt, width, height, probe })` 在 `cli.mjs` 与 `batch.mjs` 中与 `createHost()` / `host.load()` **并发启动**（`Promise.all`），在 `startEncoder()` 前 `await` 结果。
  - 保留同步 `probeNvenc` / `resolveEncoder` 供现有单元测试与同步调用方兼容。
- **验收**：
  - `offscreen render` 12 帧冷启动墙钟时间相对基线下降 ≥ 200 ms（探测时间完全隐藏在着色器编译中）。
  - 所有现有 `tests/offscreen/encode.test.mjs`、`batch.test.mjs`、`cli.test.mjs` 通过；新增并发重复调用只触发 1 次子进程的单元测试。

#### WP0.2 逐帧 `sha256` 按需化
- **现状问题**：`cli.mjs`（视频与静帧）和 `batch.mjs` 对每帧完整 YUV/RGBA 缓冲同步算 `sha256`（1080p 1.65 ms/帧，4K 约 6.5 ms/帧），但常规出片并不消费 `frameHashes`。
- **规格**：
  - 新增选项 `--frame-hashes <mode>`，可选值：`auto`（默认）、`on`、`off`。
    - 兼容策略：`--frame-hashes on` 保持当前行为；`--frame-hashes off` 跳过逐帧哈希，JSON 信封中 `frameHashes` 为 `null`（明确语义“未计算”，不输出空数组避免与 0 帧混淆）；`auto` 在 `--json` 时保持 `on`，人读模式为 `off`。`film build` 只消费实际编码器、画幅、帧数等字段，最终验收另做解码后 `framemd5`，所以显式传 `off`；直接调用 `runBatch()` 的兼容默认值仍为计算，CLI batch 按同一 `auto` 规则传值。`tools/baseline/determinism.mjs` 直接调用 `renderFrames` 并自行算哈希，不消费 CLI 的这个字段。
  - 备选增强：当 `--frame-hashes on` 且帧数 ≥ 24 时，可将缓冲拷贝或分批交由 `worker_threads` 异步算哈希，与 GPU 提交并行，退出前 `await` 汇齐（不改变任何输出值）。
- **验收**：
  - `--frame-hashes off` 下 1080p 稳态单帧 CPU 耗时下降 ≥ 1.4 ms/帧，成片 MP4 逐字节与 `--frame-hashes on` 一致。
  - `determinism.mjs` 与所有对拍测试通过。

#### WP0.3 2D 显示层（`overlay`）空帧跳过与脏帧检测
- **现状问题**：`engine/offscreen/film.mjs` 中只要作品传入 `draw`，即便某帧无字幕/图形或与上一帧静态字幕相同，每帧都会执行 `ctx.clearRect` + `ctx.getImageData(0, 0, W, H)` + 上传全幅纹理（4K 33 MB/帧）。
- **规格**：
  - 约定 `draw(ctx, t, shot, sctx)` 可选返回布尔值或状态标记（如返回 `false` 表示本帧空画布，无需上传；不返回值则按原语义执行以保持 100% 向后兼容）。
  - 在 `film.mjs` 内维护 `overlayEmpty` 布尔态：若连续空帧，直接跳过 `clearRect`、`getImageData` 与 `ovTex.needsUpdate = true`，并在同一条合成管线中置 `uOverlayOn = 0`（实现变量名 `overlayOn`，以 `ov.a * overlayOn` 保持空帧与透明叠图逐字节等价）；不另建第二套后期管线。
  - 进阶（透明加速，无需改作品代码）：借助 `canvas.mjs` 已有的 2D 探针，包装 `ctx` 的绘制方法（`fillText`、`strokeText`、`fillRect`、`drawImage`、`fill`、`stroke`、`putImageData`）计数 `drawCalls`——若 `draw()` 返回后 `drawCalls === 0`，自动判定本帧空画布，跳过 `getImageData` 与上传。
- **验收**：
  - 含 `draw` 但大段帧无字幕的作品（如 `films/chendu/offscreen.mjs`），全片渲染像素哈希与改前**逐字节相同**；空字幕帧 GPU `overlay` 段耗时趋近 0 ms。
  - 变异测试：某帧只画 1 个像素的 `fillRect`，探针必须检出 `drawCalls > 0` 并正常上传，不得漏画。

#### WP0.4 YUV 读回缓冲零多余拷贝（及 `srcBuf` 避坑契约）
- **实测约束（必读）**：已验证 `host.mjs` 创建的 `SRGBColorSpace` `RenderTarget` 底层 `GPUTexture` 格式为 **`rgba8unorm-srgb`**，且 three r187 未声明 `viewFormats: ['rgba8unorm']`。因此：
  - **禁止**直接对 `gpuTex` 创建 `rgba8unorm` 视图（触发 Dawn validation error）；
  - **禁止**在 Compute Shader 中直接对 `rgba8unorm-srgb` 做 `textureLoad` 再用近似公式重算 sRGB OETF，除非经实测证明对全部 256 个 8-bit 码值（0..255）**零误差精确还原**（`round(oetf(eotf(v/255)) * 255) === v` 对所有 $v \in [0, 255]$ 成立）。
- **规格**：
  1. **CPU 侧零额外拷贝（阶段 1 试作后撤回）**：曾实现 `packTexture(gpuTexture, { retain: true }) → { bytes, release }`，连续平面直接给编码器 mapped 视图，并等真实写回调后才 `release()/unmap()`。隔离复测显示它使 4K V8 堆峰值与 GC 时间上升，未过本项验收，所以 PR 不采用；`yuv.mjs`、`host.mjs`、`frames.mjs` 保持 `main` 的原拷贝路径。实测见 §5.1。
  2. **GPU 侧 `srcBuf` 评估**：先用 `gputimer` 单独量出 `copyTextureToBuffer → srcBuf` 在 4K 下的耗时（理论值 ~0.13 ms）；仅当其 > 0.5 ms 且完成 256 码值精确往返验证（或上游支持 `viewFormats`）时才移除 `srcBuf`。
- **验收**：
  - `rgbaToYuv420pCpu` 与 GPU `packTexture` 对拍仍保持**逐字节一致**（`tests/offscreen/yuv.test.mjs` 全绿）。
  - 144 帧 4K 渲染过程中 V8 堆峰值与 GC 耗时下降 ≥ 30%。

---

### WP1：显存带宽消除与常驻渲染架构（优先级 P1｜品质线 T0 零差异）

#### WP1.1 后处理 Pass 合并（`engine/offscreen/tsl/grade.js`、`look.js`）
- **现状问题**：`look.js` 中 `T.grade` 仅被紧随其后的 `grade.output(T.grade.texture, T.out)` 消费一次，连调试视图（`debug.js`）也不读 `T.grade`；这平白多出一次 4K `HalfFloat`（66 MB）全屏写与读。此外，当 `bloom` 关闭时，`T.fog` 也无邻域消费者。
- **规格**：
  1. **无条件合并 `grade + output`**：在 `grade.js` 中将 `sRGBTransferOETF(c)` 直接合入 `grade` 片段着色器末尾，输出 `vec4(sRGBTransferOETF(c), prot)` 直写 `T.out`；删除 `T.grade` 渲染目标与 `grade.output()` 遍。
  2. **按需内联 `fog`（仅当 `bloom` 关闭时）**：`bloom` 开启时，`bloom` 软阈值必须读取雾后图像，故 `T.fog` 保持独立一遍；当 `!(BL && BL.strength > 0)` 时，`grade` 变体直接复用 `fogNodes` 在同遍计算雾并跳过 `T.fog` 读写。
  3. **`gputimer` 兼容**：合并后 `grade` 段涵盖调色与输出变换，不新增误导性空段。
- **验收**：
  - 4K `grade` 耗时下降 ≥ 35%，显存占用减少 1 张 4K `HalfFloat`（~66 MB）。
  - 像素一致性：对优化前副本，全链路（含 bloom 开/关、fog 开/关、protect 开/关）**最大差 ≤ 1 级，PSNR ≥ 75 dB，大差像素 = 0**；`look.test.mjs`、`layers.test.mjs` 与 Chrome WebGPU 对拍原样通过。

#### WP1.2 常驻渲染守护进程（`offscreen daemon`）
- **目标**：把单次短片 / 迭代出片的 2.6 s 冷启动压到 < 0.3 s，同时为 `lookdev:sweep`、CI 与批量短片提供共享预热池。
- **架构与协议**：
  - CLI 入口：`node engine/offscreen/cli.mjs daemon [--socket <路径>] [--idle-timeout 600] [--max-cached-works 4]`。
  - 传输：只走本机 IPC，不监听 TCP 端口。Linux/macOS 用 Unix Domain Socket，放在当前用户专属、非符号链接、权限 `0700` 的目录里（`$XDG_RUNTIME_DIR/beiming-offscreen.sock`，否则 `<临时目录>/beiming-offscreen-<uid>/daemon.sock`），先校验目录再 listen，socket 再 `chmod 0600`；客户端连接前校验 socket 与父目录属主为当前用户。Windows 用 Named Pipe（`\\.\pipe\beiming-offscreen-<仓库与用户名哈希>`）：Node 不能给命名管道设 ACL，只有系统默认访问控制，**不保证仅限同用户**，多用户共用的 Windows 机器上不要开守护进程。
  - 协议：行分隔 JSON-RPC（`render` / `stills` / `probe` / `profile` / `stats` / `shutdown`），返回与 CLI `--json` 完全一致的信封格式。
  - **资源复用与隔离**：
    - 进程级常驻：单个 `GPUDevice`、已探测编码器能力缓存、公共后期管线（`YuvPacker`、`Kuwahara` 编译变体、`Ink`、`Grade`、`Bloom`）与按路径+mtime 缓存的静态贴图/字体字节。
    - 作品模块失效：每次请求检查作品模块及依赖文件（或 `mtime` 签名）；文件变动时用带 `?v=<mtime>` 的 ESM 导入并销毁旧 `work`，避免陈旧代码。
    - 故障隔离：注册 `device.lost` 与未捕获 GPU 错误监听；一旦设备丢失，中止当前作业并返回 `failure.gpu`，守护进程自动重建设备或优雅退出由客户端拉起。
  - 客户端透明接入：`offscreen render/stills/profile` 支持 `--daemon [auto|off|<socket>]`（默认 `off`，显式启用或经环境变量 `BEIMING_OFFSCREEN_DAEMON=1` 开启，未连通时 `auto` 自动退回冷启动）。
- **验收**：
  - 热态下重复渲染 `films/peng-glint/offscreen.mjs` 1080p 144 帧端到端耗时 **≤ 1.5 s**（相对冷启动 3.82 s 提速 ≥ 2.5×）。
  - 连续跑 20 次不同画幅 / 作品后，显存增长 ≤ 5%（无 `RenderTarget` / `GPUBuffer` 泄漏）。
  - 常驻渲染输出与冷启动输出**逐字节相同**；修改作品文件后下一次请求立刻反映新代码。

#### WP1.3 着色器管线持久化缓存（调研项）
- **复核（2026-11-30）**：npm 上 `webgpu` 最新仍是 0.6.2；其导出只有 `{ create, globals, isMac }`，`create(options: string[])` 只收字符串选项（`backend`、`adapter`、`enable-dawn-features` / `disable-dawn-features` 等）。二进制里编进了 Dawn 的 `BlobCache`（只能用 `disable_blob_cache` 开关关掉），但没有让 JS 传入 `CachingInterface` 的入口，持久化着色器缓存仍只能靠驱动级环境变量（见 §5.2 第 3 项）。
- 核查当前 `webgpu@0.6.2`（Dawn）及系统 Vulkan 驱动（`__GL_SHADER_DISK_CACHE` / `MESA_SHADER_CACHE_DIR`）的持久化管线缓存生效情况。
- 若环境变量即可启用驱动级 SPIR-V/ISA 磁盘缓存，在 `host.mjs` / `docs/ENVIRONMENT.md` 中规范化缓存目录（落入 `.cache/`，不入 git）并实测冷启动二次运行 `createRenderPipeline` 降幅。

---

### WP2：4K GPU 核心算子破壁（优先级 P2｜T0 优先，T1 备选过 look 闸）

#### WP2.1 Kuwahara 4K 破采样墙（`engine/offscreen/tsl/kuwahara.js`）
- **物理分析**：4K 下 `KR=10` 每像素采 317 次，已打满硬件 225 G taps/s 取样上限。邻近像素窗口高度重叠，用片上 Shared Memory 可将 L1/L2 纹理取样量降 15×–60×。
- **前置硬件配置**：`engine/offscreen/host.mjs` 在 `adapter.requestDevice()` 时，按需申请 `requiredLimits.maxComputeWorkgroupStorageSize = Math.min(adapter.limits.maxComputeWorkgroupStorageSize, 49152)`（当适配器支持时，从 16 KB 升至 48 KB），同时保留 16 KB 设备回退路径。
- **路径 A（T0 零差异 · WGSL Compute + Shared Memory）**：
  - 仅在 `KR ≥ 8`（1440p / 4K）时启用 Compute 路径；`KR ≤ 7` 继续走现有片段着色器。
  - 工作组布局：
    - 48 KB 共享内存：`16×16` 线程块，光晕半径 $H = \lceil \max(r, r_f) \rceil + 1$（4K `maxRad=14` 时 $H=15$，块尺寸 $46\times 46 = 2116$ 纹素）；每个纹素用 `vec4<f16>`（或 2×`u32` `pack2x16float`）存 8 字节，共 **16.9 KB**。
    - 16 KB 共享内存回退：`8×8` 线程块，$38\times 38 \times 8\text{ B} = 11.5\text{ KB} < 16\text{ KB}$。
  - 组内先协作把 $(W_{\text{blk}}+2H)\times(H_{\text{blk}}+2H)$ 整数纹素加载入 `workgroup` 数组，`workgroupBarrier()` 后每个线程在共享内存上做双线性插值并跑标量方差累加。
  - **强制 Micro-benchmark 闸门（防负优化）**：共享内存里的软件双线性插值（4 次 LDS 读 + 3 次 mix）不一定比硬件 TMU 快。必须先做独立原型对拍：
    - **Go 条件**：4K `kuwahara` 实测下降 **≥ 20%**（即 11.8 ms → ≤ 9.4 ms），且与原实现对比 `maxDelta ≤ 1, PSNR ≥ 78 dB, bigPixels = 0`。
    - **No-Go 回退**：若因 LDS 带宽或寄存器溢出未达标，立即放弃路径 A，记录实测数据入 `docs/offscreen/README.md`，转评估路径 B。
- **路径 B（T1 同品质 · 过 D08 look 闸，备选）**：
  - 当开启 `far` 且 `farRadius > radius` 时，在 1/2 分辨率下以 `farRadius / 2`、`KR_far = ceil(farRadius / 2)` 计算远景大笔触（工作量降为 1/16），全分辨率仅以小 `KR` 算前景笔触并按深度混合。
  - 必须产出一组对比静帧 + 视频，经用户 look 闸签认后通过显式参数开关引入，不得静默替换旧语义。

#### WP2.2 `ss=1` 时主场景与 ID 通道 MRT 合并（T0 零差异）
- **现状问题**：`ss=1` 时 `scene` 与 `ink:ids` 同分辨率，但 `idpass.js` 将整个场景重新遍历、换材质、提交 Draw Call 并光栅化第二遍。
- **规格**：
  - 仅在 `ss === 1 && msaa === 0` 且场景中所有描边物体均使用 `toonKind` TSL 材质、无 `soft` / `own` 混合遮挡物、无独立 `outlineVertex` 时，自动启用 MRT 快速路径。
  - `T.scene` 升级为双颜色附件（`count: 2`）：Attachment 0 = 线性 HDR 颜色，Attachment 1 = `(idLo, idHi, width, alpha)`，共用同一张 `FloatType` 深度纹理。
  - 凡检测到不满足前置条件的物体（如自定义 `outlineVertex`、半透明 `soft` 挡线），自动无缝回退双遍 `idpass.render()`，不抛错、不静默画错。
- **验收**：
  - 满足 MRT 条件的场景在 `ss=1` 下 `ink:ids` 耗时降为 **0 ms**；渲染像素与双遍回退路径**逐字节相同**。
  - 变异测试：加入 `soft` 透明挡线物体与自定义 `outlineVertex` 物体，验证自动回退且输出与原路径一致。

#### WP2.3 时间维度静态帧 / 一拍二复用（T0 零差异，可选契约）
- **规格**：作品模块可选实现 `stateKey(f) → string | null`（纯函数，返回当前帧所有影响画面的状态摘要，如镜头号 + 量化后的节拍号）。
- 若 `stateKey(f) !== null && stateKey(f) === prevKey`，`frames.mjs` 跳过 `host.renderFrameYuv(work, f)`，直接复用上一帧已打包的 YUV 字节流喂给编码器。
- **验收**：对含一拍二或定格镜头的作品，重复帧 GPU 耗时为 0，成片码流与未启用 `stateKey` 时**逐字节相同**；`stateKey` 缺省时不改变任何现有行为。

---

### WP3：无状态帧级多卡 / 多机切片分发（优先级 P3｜品质线 T0 零差异）

目标：利用 `work.render(f)` 帧间无状态依赖的物理特性，把长片（如 3–10 分钟 4K）吞吐按可用 GPU 数量线性放大。

- **架构**：复用 `tools/remote/`（工作树同步、整机槽位锁、sha256 产物核对）与 `engine/render/lib/chunks.mjs` 的分块思想，新增编排器 `tools/offscreen/farm.mjs`（或接入 `tools/remote/cli.mjs` 子命令 `shard`）。
- **切片与无损拼接契约**：
  1. **切片规则**：按 `[from, to)` 切成 $M$ 个连续帧段（优先对齐镜头切点；若单镜过长则按固定块长如 120/240 帧切分）。
  2. **编码对齐要求（保证 `ffmpeg -c copy` 无缝）**：
     - 所有工作节点必须使用相同提交 SHA、相同分辨率、相同 fps、相同编码器参数（`nvenc cq 7` 或 `x264 crf 14`，含完整 BT.709 色彩标记）与一致的像素格式（`yuv420p`）。
     - 每个切片输出独立的封闭 GOP（首帧为 IDR 关键帧，`-g` 与时间基 `-video_track_timescale` 固定统一），避免拼接处出现 B 帧跨段引用或时间戳跳变。
  3. **拼接与核验**：
     - 本地通过 FFmpeg `concat` demuxer（`-f concat -safe 0 -i list.txt -c copy`）零重编码合并，耗时毫秒级。
     - 核验总帧数严格等于 `to - from`、无 PTS 倒退/空洞、色彩标签完整、逐段 sha256 留痕。
  4. **容错**：单块失败仅重试该块（可调度到另一台健康节点），不重跑已完成切片。
  5. **混卡注意**：不同型号 GPU / 驱动版本的 NVENC 比特流可能不逐字节相同，但均满足画质门槛；若需要跨机严格逐字节一致，切片编排支持指定 `--encoder x264`（同版 FFmpeg）或限定同构节点标签。
- **验收**：
  - 本机 `--transport local` 模拟双槽位分片端到端跑通：合并成片帧数精确、PTS 严格单调、解码后抽帧像素与单机整段渲染在拼接边界处**逐像素无接缝误差**（`diffRgba` 对无损中间/同参数对比通过）。
  - 在 2 台以上 GPU 工作站实测 4K 长片，端到端吞吐达到单机的 **≥ 1.7×**（含传输与拼接）。

---

### WP4：VRAM → NVENC 零拷贝原生输出桥接（优先级 P4｜品质线 T0 零差异｜按条件触发）

- **触发门槛（避免过早优化）**：**仅当** WP0–WP2 完成后，在 4K 单卡高吞吐场景下实测「`mapAsync` 读回 + Pipe 写入 + FFmpeg 上传」合计占比 **> 15%** 时，才立项实施 WP4。
- **触发条件量测（2026-11-30，RTX 5090 / Linux，基线 `09373262`，与其他任务共用显卡下量的；独占重测见本节末 2026-12-07 一条）**：作品《晨渡》4K（3840×2160），`node tools/offscreen/bench.mjs films/chendu/offscreen.mjs --films 1 --frames 96 --size 3840x2160 --pix-fmt yuv420p [--encode --encoder nvenc]` 交替 3 轮。
  - 渲染 + `yuv420p` 读回（不编码）：96 帧 1.29 / 1.62 / 1.38 s，中位 **14.4 ms/帧**；再接 Pipe + FFmpeg + NVENC：2.19 / 2.39 / 2.33 s，中位 **24.3 ms/帧**。接上编码多出的 **9.9 ms/帧（约 41%）** 里含 Pipe、FFmpeg 上传与 NVENC 编码本身。`rgba` 读回单轮：不编码 19.0 ms/帧，接 NVENC 34.0 ms/帧。
  - 拆分（同机单独跑 FFmpeg，`testsrc2` 4K 96 帧放内存盘，与出片同一组 NVENC 参数，3 轮）：Pipe 写入 + FFmpeg 收帧（不编码）**2.3–3.2 ms/帧**；Pipe + NVENC 编码 16–19 ms/帧，即 NVENC 编码本身约 14–16 ms/帧，这一段 WP4 去不掉。
  - `mapAsync` 读回当时现有工具单独量不出（那时的 `offscreen profile` 不含读回，且其 `compose` 段 30.31 ms 含 GPU 等 CPU 的空闲，不能当纯渲染时间用）；按 `rgba` 与 `yuv420p` 读回的差（多读 20.7 MB 慢约 5.6 ms）推算，`yuv420p` 的 12.4 MB 约 3 ms/帧（推断，已被下面的实测取代）。
  - 当时的推断：门槛所指三项合计约 5–8 ms/帧，占 24.3 ms 的约 20–35%，大概率超过 15%；NVENC 编码本身约 14–16 ms/帧，WP4 做成后 4K 单路下限仍被编码卡在约 16 ms/帧。
- **读回单独计时实测（2026-12-07，RTX 4060 Laptop GPU / Windows，D3D12 驱动 32.0.16.1771，Node v22.18.0，FFmpeg n8.1.3；量之前确认机器上没有别的渲染或编码进程）**：`offscreen profile` 现在在显卡分段之后逐帧串行量出片链四段——渲染（等显卡做完的墙钟）、读回、管道写入加 FFmpeg 收帧（`pipe`，含像素格式滤镜）、编码器本身（`encode`）；后两段按「整段 − 只送 1 帧」的墙钟差摊到每帧。命令 `node engine/offscreen/cli.mjs profile films/chendu/offscreen.mjs --frames 0:192:8 --size 3840x2160 --mode fast|pro --json`（《晨渡》4K，24 帧），fast / pro 交替 3 轮，取中位数（括号里是三轮原始值）：

| 每帧（ms） | 渲染 | 读回 | 管道写入加收帧 | 编码 | 每帧合计 | 读回 + 管道写入加收帧 | 占每帧 |
|---|---:|---:|---:|---:|---:|---:|---:|
| `--mode fast`（`h264_nvenc` cq 7，`yuv420p`） | 75.9（78.8 / 74.2 / 75.9） | 3.66（3.50 / 3.66 / 3.77） | 2.29（2.06 / 2.42 / 2.29） | 14.4（14.6 / 13.0 / 14.4） | 96.4（98.9 / 93.4 / 96.4） | 6.06（5.55 / 6.08 / 6.06） | **6.3%**（5.6 / 6.5 / 6.3） |
| `--mode pro`（x264 crf 14 medium，`rgba`，对照） | 83.4（87.3 / 83.4 / 82.1） | 7.31（6.86 / 7.31 / 8.98） | 7.35（7.55 / 6.97 / 7.35） | 89.0（87.8 / 89.0 / 90.1） | 188.5（189.5 / 186.6 / 188.5） | 14.4（14.4 / 14.3 / 16.3） | 7.7%（7.6 / 7.7 / 8.7） |

  - **结论（这台显卡上实测）**：硬件编码预览档下，读回加管道写入加收帧合计约 6.1 ms，占每帧约 6.3%，**没有超过 15% 的门槛**；三轮都在 5.6%–6.5% 之间。门槛第三项「编码器把帧传上显卡」在 FFmpeg 路径里拆不开，算在 `encode` 那 14.4 ms 里；就算把整段编码都算进去，三段合计约 20.4 ms、占约 21%，但其中编码本身 WP4 去不掉。这台显卡上每帧被渲染（约 76 ms）主导，读回链占比低；渲染快得多的卡（如上面 RTX 5090 的 14.4 ms/帧）占比会高得多，所以又在那台机器上用同一条命令独占显卡重量了一次（见下一条）。
- **独占显卡重量（2026-12-07，RTX 5090 / Linux，Vulkan 驱动 615.78.08，Node v26.12.0，FFmpeg n9.0.2，基线 `1185c3e8`；量的全程持有显卡测量锁，没有别的渲染或编码任务，桌面程序占显存约 2 GiB、显卡利用率 3%）**：同一条命令（《晨渡》4K，`--frames 0:192:8`，24 帧），fast / pro 交替 3 轮，取中位数（括号里是三轮原始值）：

| 每帧（ms） | 渲染 | 读回 | 管道写入加收帧 | 编码 | 每帧合计 | 读回 + 管道写入加收帧 | 占每帧 |
|---|---:|---:|---:|---:|---:|---:|---:|
| `--mode fast`（`h264_nvenc` cq 7，`yuv420p`） | 37.7（40.9 / 37.7 / 36.9） | 2.79（3.05 / 2.78 / 2.79） | 2.37（2.28 / 2.67 / 2.37） | 10.7（10.7 / 10.4 / 11.6） | 53.7（56.9 / 53.6 / 53.7） | 5.33（5.33 / 5.44 / 5.16） | **9.6%**（9.4 / 10.2 / 9.6） |
| `--mode pro`（x264 crf 14 medium，`rgba`，对照） | 38.7（38.7 / 37.1 / 39.0） | 3.15（3.14 / 3.15 / 3.17） | 7.17（6.89 / 7.20 / 7.17） | 44.5（44.5 / 42.2 / 53.4） | 93.2（93.2 / 89.6 / 102.7） | 10.3（10.0 / 10.3 / 10.3） | 10.8%（10.8 / 11.5 / 10.1） |

  - **连续出片口径（同一时段、同样独占）**：上面这条命令逐帧串行等显卡做完，每帧渲染记到约 38 ms，占比偏低。再用 11-30 那条 `bench.mjs` 命令（96 帧连续出片）交替 3 轮：不编码 1.13 / 1.15 / 1.13 s，中位 **11.8 ms/帧**（84.6 帧/秒）；接 NVENC 2.10 / 2.12 / 2.15 s，中位 **22.1 ms/帧**（45.2 帧/秒），接上编码多出 10.3 ms/帧。把上表量到的读回 2.79 ms 加管道写入加收帧 2.37 ms 放到 22.1 ms 里看：两段全串行时占约 23%；上表管道加编码串行合计 13.0 ms、连续出片里只多出 10.3 ms，说明有约 2.7 ms 与渲染重叠，把重叠全算在这两段头上也还有约 11%。真实占比在 11%–23% 之间，没法再拆细。
  - **结论（WP4 不立项）**：按逐帧串行口径 9.6%，没过 15%；按连续出片口径落在 11%–23%，多半过线。门槛算擦边达到，但仍决定不做，理由是收益面太窄：① 只有硬件编码预览档受益，4K 预览现在已是 45 帧/秒（约 1.9 倍实时），全部去掉这两段也只到约 51–59 帧/秒；② 成片档每帧 93 ms 里编码占 44.5 ms，这两段只占一成，成片出得快不快不由它定；③ 代价是一个要跟着显卡驱动和操作系统维护的原生插件。以后若 4K 预览要求实时的 3 倍以上，或成片改用硬件编码，再用这两条命令重量后重新评估。
- **架构约束**：
  - 严守 D12：只替换「像素读回 + Pipe → NVENC」这最后一公里，**不碰** three.js / TSL / 作品代码。
  - 实现形态：独立的宽松许可（MIT / BSD-3-Clause）可选原生 N-API 插件（C++ 或 Rust），封装为可选依赖；缺插件或非 NVIDIA/Linux/Windows 支持环境时自动无缝回退到 `yuv.mjs + FFmpeg Pipe`。
  - 数据通路：从 Dawn 导出渲染/YUV 纹理的外部显存句柄（Linux `OpaqueFD` / DMA-BUF，Windows `DXGI SharedHandle`）→ 导入 CUDA / NVENC（或 Vulkan Video Encode）直接编码输出 H.264 Annex-B 码流 → 封装进 MP4。
- **验收**：
  - 4K 渲染时 PCIe 帧数据回传带宽降为 **0**，CPU 占用率下降 ≥ 50%。
  - 编码画质（PSNR-Y / SSIM / VMAF）与 `nvenc cq 7` 基线持平，四项 BT.709 色彩标签与帧数契约完全通过 `probe` 检查。

---

### WP5：制作流中间层缓存（优先级与 WP1/WP2 并行｜品质线 T0 零差异）

- **物理原理**：lookdev 调光、调纸纹、调墨线或改字幕时，3D 几何与光照（`scene` + `depth` + `idTarget`）完全没变，重渲 3D 属于 100% 重复计算。
- **规格**：
  - 在 `offscreen` 侧增加可选的中间层快照能力（供 `tools/lookdev/sweep.mjs` 与交互审片台使用）：对指定帧号把 `T.scene`（HalfFloat）、`T.scene.depthTexture`（Float32）与 `ink.idTarget` 暂存在显存（常驻模式下）或临时无损缓冲中。
  - 参数扫频（`lookdev:sweep`）改变 `grade / fog / bloom / kuwahara / paper / vignette / grain` 时，跳过 `scene` 与 `ink:ids`，只重跑后期段。
- **验收**：
  - 4K `lookdev:sweep` 扫 10 组调色/雾参数，总耗时相对完整重渲下降 **≥ 40%**，输出画面与完整重渲**逐字节相同**。

---

## 4. 统一验证、质量门与基准协议

### 4.1 性能测量纪律（必守）
所有进入文档与 PR 的性能数字必须满足：
1. **环境声明**：记录 GPU 型号、驱动版本、FFmpeg 版本、Node 版本，以及 `nvidia-smi` 是否存在并发占卡进程；正式对比尽量在独占 GPU 下完成，无法独占时必须采用**交替 A/B 多轮（至少 3 轮）**并报中位数与区间。
2. **口径分离**：永远分开报告三项数字——① 固定启动耗时（秒）、② 稳态渲染+读回（ms/帧、fps，由两档帧数差斜率或预热后测量）、③ GPU 分段中位（`offscreen profile`）。不把冷启动摊进短片 fps 制造假象。
3. **测试矩阵**：至少覆盖两档分辨率（`1920x1080`、`3840x2160`）与两类作品（重后期 3D 片如《化鹏闪羽》/《晨渡》+ 轻演示片 `lab/offscreen/ink.mjs`）。

### 4.2 质量与回归验收矩阵

| 变更等级 | 必跑验证 | 通过门槛 |
|---|---|---|
| **T0（零差异）** | 1. 单元 + 变异测试（`node --test tests/offscreen/*.test.mjs`）<br>2. 实片像素对拍（1080p + 4K，旧实现 vs 新实现）<br>3. `npm run determinism -- films/chendu --renderer offscreen --seams`<br>4. Chrome WebGPU 同源对拍（`npm run offscreen:compare`）<br>5. 仓库全检（`npm run check`、`npm run comp:scan -- --staged`） | 纯逻辑/拷贝优化：**最大差 = 0（逐字节相同）**；<br>浮点/Pass 合并优化：**最大差 ≤ 1、PSNR ≥ 75 dB、大差像素 = 0**；<br>预览对出片：**PSNR ≥ 50 dB、大差像素 ≤ 0.1%** |
| **T1（同品质）** | 以上全部 + 1080p/4K 对比静帧与成片包 + **D08 look 闸签认** | 必须有用户原话认可记录，不得由 agent 自行放行或静默改默认 |

---

## 5. 推进顺序与 Go/No-Go 闸门

| 阶段 | 包含工作包 | 预计改动面 | 阶段目标与闸门 |
|---|---|---|---|
| **阶段 1（M8）** | WP0.1 – WP0.3（WP0.4 试作后已撤回，见 §5.1） | `encode.mjs`、`cli.mjs`、`batch.mjs`、`film.mjs` | 零架构变动；1080p 144 帧冷启动 ≤ 3.3 s，稳态 CPU 余量降到 < 1 ms/帧，全项 T0 逐字节等价 |
| **阶段 2（M9）** | WP1.2 – WP1.3（WP1.1 试作后按 2026-11-22 裁定撤回，见 §5.2） | 新增 `daemon.mjs`、`cli.mjs`、`host.mjs`、`load.mjs`、`film.mjs`、`canvas.mjs` | 4K `grade` 降 ≥ 35%（WP1.1 撤回，未达）；常驻热出片 1080p 144 帧 ≤ 1.5 s（轻/中片达标，重后期《晨渡》2.744 s 受稳态渲染限制）；20 轮无显存泄漏（达标） |
| **阶段 3（M10）** | WP2.1 – WP2.3 + WP5 | `host.mjs`、`tsl/kuwahara.js`、`tsl/idpass.js`、`frames.mjs` | WP2.1 必须先过 Micro-benchmark 闸门（4K Kuwahara ≥ 20% 提速），不达标即停并转评估 T1 方案；`ss=1` MRT 零像素差。**实测（§5.3）**：WP2.1 No-Go 已撤回；WP2.2、WP2.3 达标；WP5 功能与 T0 达标但**性能未达 ≥ 40%**，阶段性能闸门**不算通过** |
| **阶段 4（M11）** | WP3 | `tools/offscreen/farm.mjs`、`tools/remote/` | 多卡/多机切片 + `ffmpeg -c copy` 合并跑通，长片吞吐随卡数近线性增长。**实测（§5.4）**：本机 `--transport local` 双槽位端到端跑通、拼接零接缝（T0 达标）；单卡双槽位无吞吐收益（符合预期）；异构两卡跨机单轮探针 1.24×（对较快单卡）；**同配置两机实测 1.71×**（2026-12-07，三轮中位，达到 ≥ 1.7× 但余量很小，见 §5.4 第 3 小节） |
| **按需（M12）** | WP4 | 独立宽松许可可选 N-API 模块 | 仅当 4K 读回+Pipe 实测占比 > 15% 时立项，否则不做。**实测（2026-12-07）**：RTX 5090 独占，逐帧串行口径 9.6%、连续出片口径 11%–23%，擦边达到；因只有 4K 预览档受益，决定不立项 |

### 5.1 阶段 1 实测回填（2026-11-21，基线 `a84819a3`）

**环境**：Linux x64，RTX 4070 Laptop（驱动 620.73.04），Node v26.8.2，FFmpeg n9.1，`webgpu` 0.6.2，`three-webgpu` 0.187.0。本机并非独占 GPU：常驻 ASR 进程占约 2.4 GiB 显存、`mpv` 占约 0.4 GiB，每次出片前 `nvidia-smi` 读到的利用率在 11%–54% 之间波动。因此全部对比按 §4.1 做**交替 A/B、各 3 轮**（基线为隔离的 `git worktree` 检出，改前默认带逐帧哈希，改后显式 `--frame-hashes off`），下表取中位数。原始日志在 `out/wp0-results/`（不入库）。

**与 `main` 现状的对齐**（规格书草稿写于 #38 之前）：默认已是 `--mode pro`（x264 High + rgba），Fast 才是显式 NVENC；因此冷启动目标、WP0.1 的探测重叠只对 Fast 有意义（Pro 不探测）；T0 一律按**逐字节相同**验收，不使用草稿里给浮点优化预留的“差 1 级”条款；草稿里的《化鹏闪羽》未入库，测量作品换为库内的《晨渡》《度》。

| 作品与档位（1080p） | 改前中位 | 改后中位 | 变化 |
|---|---:|---:|---:|
| 《晨渡》Fast 12 帧 | 2.458 s | 2.132 s | −0.326 s |
| 《晨渡》Fast 144 帧 | 5.872 s | 5.106 s | −0.766 s |
| 《晨渡》Pro 144 帧 | 8.760 s | 6.924 s | −1.836 s（独立复核 4 轮交替每轮都更快，中位 8.705 → 7.048 s，−1.658 s） |
| 《度》Fast 96 帧 | 1.993 s | 1.736 s | −0.257 s |
| 《度》Pro 96 帧 | 3.522 s | 3.481 s | −0.041 s |

各项结论：

- **WP0.1 达标**：Fast 12 帧冷启动下降 0.326 s（目标 ≥ 0.2 s）；并发探测只起 1 个子进程由 `encode.test.mjs` 的真实子进程计数用例保证。
- **WP0.2 部分达标**：`--frame-hashes off` 单帧哈希主线程耗时 1.27–1.34 ms → 0.0007 ms（未达草稿的 ≥ 1.4 ms，草稿估值偏高）；MP4 与 `on` 逐字节相同。Pro 档的收益是真实的：独立复核 4 轮交替每一轮改后都更快（中位 8.705 → 7.048 s）。原因有两个：Pro 读回 rgba，1080p 一帧约 8.3 MB，`sha256` 比 Fast 的 yuv420p（约 3.1 MB）贵约 2.7 倍；《晨渡》前 96 帧显示层为空，省掉了每帧 `getImageData` 与全幅上传。《度》没有显示层，Pro 几乎没变（−0.04 s），印证了后者。Fast 单帧哈希本身约 1.3 ms/帧。
- **WP0.3 达标（功能）**：`draw` 返回 `false` 表示本帧不叠图，但画布是否脏（需要下帧先清）单独按「是否发生过绘制调用」跟踪，所以“画了又返回 false”的下一帧没有残留（`film.test.mjs` 有用例）；《晨渡》空字幕帧不再 `clearRect`/`getImageData`/上传；测试覆盖“只画 1 像素的 `fillRect` 不漏画”。`profile`（帧 0、24、48 为空显示层，3 轮）的 `compose` 段由 2.6–9.4 ms 降到 0.13 ms；帧 96、120（有片名）仍为 16–43 ms，与改前一致（此段含 GPU 等待与跑间波动，只看量级）。
- **WP0.4 No-Go（已撤回）**：试作了 `retain` 视图零拷贝（等 `enc.write` 的真实写回调后再 `unmap`）。4K 144 帧、同代码仅开关零拷贝的隔离对照：V8 堆峰值 75.7 → 100.5 MB，GC 总耗时 225 → 288 ms（GC 次数 246 → 245，几乎不变），未达“堆峰值与 GC 耗时下降 ≥ 30%”，反而变差，故不采用，`yuv.mjs`、`host.mjs`、`frames.mjs` 保持 `main` 原样。`srcBuf` 评估与 `rgba8unorm-srgb` 限制本阶段未动。
- **阶段闸门未达**：① 1080p 144 帧冷启动 ≤ 3.3 s——库内 Fast 《晨渡》144 帧为 5.106 s（改前 5.872 s），启动之外还有渲染本身（稳态 GPU 约 25–30 ms/帧量级），WP0 范围的纯浪费清理到不了 3.3 s，需要 WP1 的常驻进程与管线缓存；② 稳态 CPU 余量 < 1 ms/帧——主线程 `work.render` 同步段实测 18–25 ms/帧（见下），未验证到。
- **稳态主线程口径**：`work.render` 同步段 18–25 ms/帧（跑间波动大，on/off 差在噪声内），哈希段 1.3 ms/帧 → ≈ 0；`process.cpuUsage()` 会把 Dawn 原生线程计入，不能当主线程成本。

**T0 逐字节核对**（改前 `a84819a3` 对改后，同命令同帧段，`cmp` 与仓库 `diffRgba`）：

- MP4：《晨渡》（0:4、96:100）、《度》（0:4、72:76）× 1080p/4K × Pro/Fast 共 16 组，《晨渡》92:100 过渡段 × 1080p × Pro/Fast 共 2 组，另有交替基准中的 15 组（《晨渡》12/144 帧、《度》96 帧，Pro/Fast），共 33 组，全部逐字节相同。
- 无损 PNG：《晨渡》（帧 0、3、96、99）、《度》（帧 0、3、72、75）× 1080p/4K 共 16 张，`maxDelta = 0`、`differPixels = 0`。
- 《晨渡》第 96 帧是片名首次出现，92:100 段覆盖了显示层由空变非空的过渡。
- 仓库 `npm run determinism`、Chrome WebGPU 对拍（`offscreen:compare`）、`golden` 本阶段未单独复跑（Chrome 对拍需要无头浏览器，`golden` 在本机缺 Python 3.12 锁会退出码 3）。

### 5.2 阶段 2 实测回填（2026-11-22，基线 `4e95369a`）

**环境**：Linux x64，RTX 4070 Laptop（驱动 620.73.04），Node v26.8.2，FFmpeg n9.1，`webgpu` 0.6.2，`three-webgpu` 0.187.0。本机非独占 GPU：常驻 ASR 进程（`recordian/.venv-asr`）占用约 2464 MiB 显存，测量期间 `nvidia-smi` 利用率在 4%–37% 间波动。全部耗时对比按 §4.1 做**同条件交替 3 轮**取中位数（统一 `--frame-hashes off`，原始日志在 `out/wp1-results/`，不入库）。

#### 1) WP1.1（后处理 Pass 合并）— 按 2026-11-22 裁定撤回

- **试作实测**：将 `grade + output` 合并（省 1 张 4K `HalfFloat` ≈ 66 MB）并在 `bloom` 关闭时内联 `fog`，4K `offscreen profile` 交替 3 轮中位：`grade` 段《晨渡》`0.72 → 0.39 ms`（−46%）、《度》`0.66 → 0.39 ms`（−41%），整帧收益约 0.33 ms（占 4K 整帧 20–24 ms 的 ~1.5%）。
- **像素与裁定**：与 `main` 对拍《晨渡》《度》1080p/4K 共 12 张 PNG，全部为 `maxDelta = 1`、大差像素 = 0，但 **PSNR ≈ 64.1–64.4 dB**（约 2.6% 通道 ±1 级），既未达 T0 逐字节相同，也低于规格书 T0f 预留的 75 dB 门槛（即便在着色器内插入防驱动对消的 `pack2x16float/unpack2x16float` 仍无法逐位复现硬件 `rgba16float` 中转舍入与重编译调度差异）。
- **结论**：按主人 2026-11-22 裁定**撤回 WP1.1 全部像素改动**（分支上不留开关、不留死代码，`tsl/grade.js` 与 `tsl/look.js` 保持 `main` 原样）；阶段 2 闸门「4K `grade` 降 ≥ 35%」如实记为**未达**。

#### 2) WP1.2（常驻渲染守护进程 `offscreen daemon`）— 达标（除重后期片受 GPU 稳态下限约束外）

默认路径完全不变（不传 `--daemon` 且不设 `BEIMING_OFFSCREEN_DAEMON` 时走原有一次性进程）；显式开启 `offscreen daemon` 后，客户端通过 `--daemon auto|on|<socket>`（或 `BEIMING_OFFSCREEN_DAEMON`）经本机 Unix Domain Socket（当前用户 `0700` 私有目录内、权限 `0600`）或 Windows Named Pipe（仅系统默认访问控制）接入，复用单个 `GPUDevice`、编码器探测缓存与 LRU 作品池（默认 4 槽，文件或本地依赖变更即通过 `?v=<sig>` 与同步 `resolve` hook 热失效；`device.lost` 自动清理并重建设备；启动时探测清理崩溃残留 socket——只删 socket，路径上是普通文件或符号链接时以用法错误拒绝启动、原样保留——已有存活实例时返退出码 5 `busy.daemon`）。共享模块（`engine/`、`tools/` 等）不参与热重载、保持单实例，改了它们要重启守护进程。

**冷启动 vs 常驻热出片（3 轮交替中位数，端到端墙钟含 CLI 启动与 IPC，括号内为 3 轮原始值）**：

| 作品与档位 | 冷启动中位（`--daemon off`） | 常驻热出片中位（`--daemon`） | 降幅 / 加速 | 热出片稳态 fps |
|---|---:|---:|---:|---:|
| `lab/offscreen/ink.mjs` 1080p 144 帧 Fast | 1.457 s（1.457, 1.469, 1.310） | **1.119 s**（1.119, 1.135, 1.010） | −0.338 s（1.30×） | 153.6 fps |
| 《度》1080p 96 帧 Fast | 1.510 s（1.613, 1.510, 1.510） | **0.794 s**（0.802, 0.794, 0.784） | −0.716 s（1.90×） | 154.1 fps |
| 《度》1080p 96 帧 Pro | 2.932 s（2.783, 2.966, 2.932） | **2.162 s**（2.162, 2.155, 2.190） | −0.770 s（1.36×） | 47.8 fps |
| 《晨渡》1080p 12 帧 Fast（短片迭代） | 1.973 s（1.973, 2.023, 1.931） | **0.442 s**（0.426, 0.515, 0.442） | −1.531 s（**4.46×**） | 39.9 fps |
| 《晨渡》1080p 144 帧 Fast | 4.542 s（4.644, 4.542, 4.307） | **2.744 s**（3.012, 2.721, 2.744） | −1.798 s（1.66×） | 56.1 fps |
| 《晨渡》1080p 144 帧 Pro | 6.187 s（5.858, 6.187, 6.267） | **4.440 s**（4.440, 4.439, 4.543） | −1.747 s（1.39×） | 33.7 fps |
| `lab/offscreen/ink.mjs` 4K 24 帧 Fast | 1.437 s（1.532, 1.437, 1.425） | **0.969 s**（0.981, 0.960, 0.969） | −0.468 s（1.48×） | 36.4 fps |
| 《晨渡》4K 24 帧 Fast | 2.776 s（2.835, 2.753, 2.776） | **1.249 s**（1.387, 1.249, 1.160） | −1.527 s（**2.22×**） | 26.3 fps |

- **口径拆解（回应阶段 1「1080p 144 帧冷启动 ≤ 3.3 s」与阶段 2「常驻热出片 1080p 144 帧 ≤ 1.5 s」）**：
  - **冷启动口径**（一次性进程，含 Node + Dawn + `host.load` + 着色器编译 + 编码探测）：《晨渡》1080p 144 帧 Fast 为 **4.542 s**（较阶段 1 的 5.106 s 进一步下降约 0.56 s，仍 > 3.3 s，因为固定启动约 1.8 s + 144 帧稳态渲染约 2.6 s）；轻/中作品 `ink` 144 帧冷启动 **1.457 s**、《度》96 帧冷启动 **1.510 s**（按稳态 154 fps 折合 144 帧约 1.82 s）均已 ≤ 3.3 s。
  - **常驻热出片口径**（`offscreen daemon` 热缓存命中，固定开销被压至 **~0.14–0.18 s**，含 CLI 启动 + IPC + 编码器启停）：
    - `ink` 1080p 144 帧 Fast = **1.119 s ≤ 1.5 s**（达标）；《度》96 帧 Fast = **0.794 s**（按 154.1 fps 折合 144 帧约 **1.11 s ≤ 1.5 s**，达标）。
    - 《晨渡》1080p 144 帧 Fast = **2.744 s**（已显著低于阶段 1 的 3.3 s 线，但未达 1.5 s 线）：原因在渲染本身而非启动——《晨渡》每帧含 4×MSAA + `ss=2` 墨线 + Kuwahara，稳态约 17.8 ms/帧（56.1 fps），144 帧纯渲染+编码物理下限就是 **~2.57 s**，与规格书草稿里单帧 7.11 ms 的未入库样片《化鹏闪羽》负载量级不同。要再降重后期片 144 帧热出片时间，属于 WP2（GPU 核心算子优化）范畴。
- **20 轮连续不同作品 / 画幅显存泄漏曲线（`--max-cached-works 4`，8 种 `(作品, 画幅)` 组合含 720p/1080p/1440p/4K 轮转 20 轮，每轮触发 LRU 淘汰与 `host.dispose()`）**：
  - 实测先暴露并根治了两处常驻场景才浮出的资源释放缺口：① `engine/offscreen/film.mjs` 的 `dispose()` 原先未释放各镜头 `scene` 挂载的 `geometry`/`material`/`texture`/`light.shadow`；② `engine/offscreen/canvas.mjs` 的 `loadFilmFonts()` 原先重复向 Skia 注册同一字体子集。修复后单作品连续建毁 6–8 次的进程专属显存：`ink` 恒定 `66 MiB`、`du` 恒定 `441 MiB`、`chendu` 恒定 `523 → 525 MiB`（0% 增长）。
  - 20 轮混跑进程专属 VRAM（`nvidia-smi` daemon PID）：第 4 轮填满 4 槽（1080p/720p）`1042 MiB` → 经第 7–8 轮首次 4K 峰值 `2896 MiB` 后，Vulkan 分配器保留约 60 MiB slab 池；进入稳态周期后同状态对比：第 11 轮 vs 第 19 轮（`chendu 1080p`）`1297 → 1299 MiB`（**+0.15%**），第 12 轮 vs 第 20 轮（`ink 720p`）`1102 → 1104 MiB`（**+0.18%**），第 8 轮 vs 第 16 轮（`ink 4K` 峰值）`2896 → 2924 MiB`（**+0.97%**）——远低于 **≤ 5%** 显存泄漏闸门，**达标**。

#### 3) WP1.3（着色器管线持久化缓存）— 调研完成并落地规范化目录

- **核查结论**：
  - `webgpu@0.6.2`（`node-webgpu`）仅导出 `{ create, globals, isMac }`，未暴露 Dawn `BlobCache` / `CachingInterface` 回调，因此 WGSL→SPIR-V 转换（`createShaderModule` 43 次约 65–73 ms）每次进程启动仍须重做。
  - NVIDIA Vulkan 驱动支持进程级环境变量 `__GL_SHADER_DISK_CACHE` / `__GL_SHADER_DISK_CACHE_PATH` / `__GL_SHADER_DISK_CACHE_SKIP_CLEANUP`（Mesa 对应 `MESA_SHADER_CACHE_DIR`），且在 Node 进程内于 `import('webgpu')` 前设置可被驱动实时生效。
- **落地**：在 `engine/offscreen/load.mjs` 新增 `configureShaderCacheEnv()`，于 `loadGpu()` 加载 `webgpu` 前自动将驱动级缓存规范到仓库 `.cache/offscreen-shader-cache/{nvidia,mesa}`（`.cache/` 已 git 忽略，支持 `BEIMING_SHADER_CACHE=0` 关闭或 `BEIMING_SHADER_CACHE_DIR` 覆写，完全尊重用户已有驱动环境变量；目录不可写时静默降级），并同步登记到 `tools/env/spec.json` 与 `docs/ENVIRONMENT.md`。
- **3 轮交替实测（《晨渡》1080p 冷启动到第 0 帧完成，隔离空缓存目录）**：

| 条件 | `createRenderPipeline`（26 次）中位 | `createComputePipeline`（1 次）中位 | 首帧耗时中位 | 总冷启动中位 |
|---|---:|---:|---:|---:|
| 禁用缓存（`__GL_SHADER_DISK_CACHE=0`） | 1187.1 ms（1187.1, 1192.3, 1179.9） | 13.4 ms | 1631.2 ms | 2485.0 ms |
| 新建空缓存目录（首次冷写） | 1177.3 ms（1190.4, 1177.3, 1169.2） | 14.2 ms | 1612.9 ms | 2457.0 ms |
| 同缓存目录二次运行（热读） | **142.2 ms**（142.2, 135.6, 192.3） | **1.8 ms** | **595.2 ms** | **1460.3 ms** |
| **二次相对冷写降幅** | **−87.9%（8.3×）** | **−87.3%** | **−63.1%** | **−40.6%（省 ~1.0 s）** |

#### 4) 阶段 2 T0 逐字节核对（`main` `4e95369a` 冷启动语义 vs 常驻热出片）

- **MP4**：《晨渡》（0:4、96:100）、《度》（0:4、72:76）× 1080p / 4K × Pro / Fast 共 **16/16 组**，sha256 **逐字节完全相同**。
- **无损 PNG**：《晨渡》（帧 0、3、96、99）、《度》（帧 0、3、72、75）× 1080p / 4K 共 **16/16 张**，sha256 **逐字节完全相同**。
- **作品模块零分叉（D12）**：未改动任何作品模块契约（`build(ctx) → { render(f) }` 在 Chrome WebGPU 与 Node + Dawn 零分叉）。

### 5.3 阶段 3 实测回填（2026-11-22）

> **结论先行**：WP2.1 路径 A No-Go、已撤回；WP2.2（MRT）与 WP2.3（`stateKey`）达标；**WP5（lookdev 中间层快照）功能与 T0 逐字节零差异达标，但性能未达规格 ≥ 40% 闸门，不作为阶段 3 性能闸门通过**（见 3)）。

#### 1) WP2.1 路径 A No-Go（基线 `51d89106`）

按主人裁定，WP2.1 的 WGSL Compute + Shared Memory 独立原型已完成强制 Micro-benchmark 后**放弃**，不做路径 B；原型代码与开关全部撤回，只保留本实测记录。原始日志在 `out/wp2-results/`（不入库），同数据见 [离屏出片设计与实测记录](README.md) §7.22。

**环境**：RTX 4070 Laptop（驱动 620.73.04 / CUDA UMD 13.5），Node v26.8.2，FFmpeg n9.1，`webgpu` 0.6.2，`three-webgpu` 0.187.0。非独占 GPU：常驻 ASR 进程占 2464 MiB，各测量前 `nvidia-smi` 显存 2538 MiB、利用率 59%–81%；因此按 §4.1 做交替 A/B 各 3 轮（第二轮交换顺序），4K 帧 `0,24,48` 同帧预热后各测 9 帧。原型实测设备共享内存上限已从 16 KB 提至 49152 B；4K 用 16×16 线程块、`46×46` 共享纹素（16.9 KB），16 KB 回退只有布局单测，未做真机验证。

| 作品 | 路径 | `kuwahara` 中位 | 轮中位区间 / 全帧区间（ms） | 整帧 GPU 中位 | 渲+读回中位 |
|---|---|---:|---|---:|---:|
| 《晨渡》 | 原片段 | 8.782 ms | 8.716–10.682 / 8.192–11.665 | 20.972 ms | 25.408 ms |
| 《晨渡》 | Compute+SMEM | **25.821 ms** | 24.969–25.952 / 23.003–27.197 | 39.387 ms | 43.619 ms |
| 《度》 | 原片段 | 8.913 ms | 8.716–8.978 / 8.323–10.027 | 18.678 ms | 22.764 ms |
| 《度》 | Compute+SMEM | **25.887 ms** | 25.297–26.673 / 23.200–28.377 | 36.635 ms | 40.976 ms |

- **性能 No-Go**：不是下降 ≥ 20%，而是变慢 194.0% / 190.4%（约 2.9×），整帧渲+读回变慢 71.7% / 80.0%。
- **画质 No-Go**：两部片各帧 0/48/96 共 6 张 4K RGBA 对拍，`bigPixels = 0`，但 `maxDelta = 1–2`、PSNR `69.94–70.97 dB`，未达 `maxDelta ≤ 1、PSNR ≥ 78 dB`。
- **根因与决定**：共享纹素把全局纹理加载降到每输出 8.27 次，但 317 个采样格各需 4 次共享内存读 + 3 次 mix，每帧约 105 亿次 8 B LDS 读，另有 `workgroupBarrier` 与 pack/unpack；软件双线性的 LDS 读吞吐与算术成为新瓶颈，慢于原路径硬件 TMU。未做 ISA 反汇编，寄存器溢出未单独取证。主人据此决定放弃 WP2.1（不做路径 B），阶段 3 只继续 WP2.2、WP2.3 与 WP5。
- **未验证**：16 KB 真机、1440p、MP4 码流与 Chrome WebGPU 对拍；No-Go 后没有为这些项继续消耗测量预算。

#### 2) WP2.2 MRT 与 WP2.3 `stateKey`（基线 `main` `50665516`）

**环境**：同上 GPU / 驱动 / Node / FFmpeg / 依赖版本。非独占 GPU：常驻 ASR 进程（pid 1301）占 2464 MiB，测量期间 `nvidia-smi` 显存 2706 MiB、利用率 8%–78%；所有对比按 §4.1 交替 A/B 3 轮（第二轮交换顺序），`main` 用 `git archive` 隔离副本。原始日志在 `out/wp3-results/`（不入库）。

- **WP2.2 实现**：`tsl/idpass.js` 新增 `collect` 与 `renderMrt`（经 `tsl/ink.js` 的 `renderMrt` 供 `tsl/look.js` 调用）；`tsl/look.js` 将单附件 `T.scene` 与双附件 `T.sceneMrt` 分离按需分配——只有 `ss === 1 && msaa === 0`、本帧开启墨线且资格检查通过时才分配双附件目标并挂全局 `sceneMrt`（内含 `objectGroup` 级别 `vec4` uniform，通过 `onObjectUpdate` 按当帧 `WeakMap` 查表写入 ID：**绝不改写主材质 `mrtNode` 与物体 `onBeforeRender`/`onAfterRender`**，在 `updateBefore` 嵌套阴影遍之后执行免疫阴影遍污染，并在 `BundleGroup` 缓存重放帧照常刷新），回退与无墨线帧走单附件且不设全局 MRT（不常驻 66 MB 第二附件，回退复用 `plan` 避免二次 `collect`，单/双附件在 three `RenderContexts` 天然分桶，彻底消除切态着色器缓存失配与自定义 `fragmentNode` 的 GPU fault）。前置条件逐物体核对与双遍等价性：全部是不透明、非线框（`!wireframe`）、`depthWrite`/`depthTest`/`LessEqualDepth`/`NormalBlending`、`isToonTslMaterial` 的网格，无本地 `clippingPlanes` / `polygonOffset` / `stencilWrite` / `map` / `alphaTest` / `fragmentNode` / `mrtNode`，无 `soft` / `own` / 自定义 `outlineVertex` / `noId`，且场景无 `overrideMaterial` / 纹理背景；任一不满足即回退双遍。
- **WP2.2 实测**（`ss=1/msaa=0` 夹具 `tests/offscreen/fixtures/mrt-look-work.mjs`，4K 帧 0/24/48 × 3 轮）：`ink:ids` 中位 `0.197 → 0 ms`（三轮全部 0，达标）；整帧 GPU `14.483 → 14.680 ms`、渲+读回 `18.036 → 19.130 ms`，在噪声内——该夹具 ID 遍本来只有约 0.2 ms，整帧收益不可见。**《晨渡》《度》是 `ss=2 / msaa=4`，不满足 MRT 前置条件，WP2.2 对这两部片性能零影响**（不改变代码路径，也不分配双附件）。
- **WP2.2 T0**：单测直接比较 MRT 与双遍的主颜色、ID 附件、边缘、笔画四个缓冲与 `InstancedMesh` 全部逐字节相同；覆盖开启 `shadowMap` + `DirectionalLight.castShadow` 多帧动画（嵌套阴影遍不污染 ID）、`BundleGroup` 连续两帧、先回退 / 先 `lineOn=false` 后切 MRT（帧序列 0→1→0→1）、自定义 `fragmentNode` 不触发 GPU fault、`wireframe=true`、`depthTest=false` 重叠、非默认 `depthFunc` / `clippingPlanes` / `polygonOffset` / 非 `NormalBlending`、`soft`、`own`、自定义 `outlineVertex`、非 toon 材质回退。
- **WP2.3 实现**：`frames.mjs` 中作品可选 `stateKey(f) → string | null`（并接入 `film.mjs` 的 `film.work({ ..., stateKey })` 透传，完整契约与只读 `pixels` 约束见 `docs/offscreen/README.md` §2.1）；只在 `yuv420p` 下、相邻帧返回相同 `string`（**含空字符串 `""`**）时跳过 `renderFrameYuv`（同时跳过 `work.render(f)` 与 `clock.tick`），复用上一帧已发起的 YUV 读回 Promise（重复帧 GPU 提交为 0）；缺省、`null` / 非 `string` 与 RGBA 路径完全不变。仓库内现有作品都未实现 `stateKey`，因此默认行为零变化。
- **WP2.3 T0**：一拍二夹具与 `film.work({ stateKey })` 6 帧均只渲 3 次；真实 Dawn + x264 下复用与逐帧重渲的 6 帧 YUV 与 MP4 码流逐字节相同。
- **WP2.3 接入真实作品（2026-11-30 核对，结论：不适用）**：仓库里走离屏链的作品只有《度》（`films/du/offscreen.mjs`）、《晨渡》（`films/chendu/offscreen.mjs`）与演示作品 `lab/offscreen/ink.mjs`（《北冥》基准只读，不计）。三部按 480×270 逐帧渲 `yuv420p` 并比对每帧字节，相邻完全相同的帧都是 **0**（96 / 96 / 192 帧）。原因：三部都有每帧都在动的成分——《度》镜头全片 smoothstep 缓推（一拍一），《晨渡》水与雾随时间每帧流动，`ink.mjs` 主体每帧旋转；一拍二只作用于其中一部分（舟、桨、墨线沸腾），整帧从不重复，`stateKey` 没有可跳过的帧，故不接入。等出现整帧定格或全片一拍二的作品时再实现。

#### 3) WP5 lookdev 中间层快照 —— 功能与 T0 达标，**性能未达 ≥ 40% 闸门**

- **实现**：`tsl/look.js` 维护一份快照（帧令牌 + 场景 + 相机 + 当前场景目标引用），按白名单 fail-closed 启用：`tools/lookdev/sweep.mjs` 与 `tsl/look.js` 共享纯后期安全白名单 `LOOKDEV_CACHE_KEYS`（`grade`、`fog`、`bloom`、`kuwahara`、`paper`、`vignette`、`grain`、`outline`）；只有本次 sweep 存在 `--look` 轴且全部 `--look` 顶层键落入白名单内时才设置 `globalThis.__OFFSCREEN_LOOKDEV_CACHE = 帧号`，出现任何白名单外键（如作品自定义 `bg`）一律禁用快照退回全量渲染（`look.js` 同步复检 `__LOOKDEV` 做纵深防线）。`--q` 按查询字符串分组重建独立宿主隔离快照；组内改为「外层时刻 `t`、内层参数格 `i`」遍历，使多时刻 sweep 也能命中同帧快照（保持文件名、`cells.json`、`grid.png`、`index.html` 与 `outputs` 顺序契约不变）。普通出片令牌为 `null`，永远完整渲染。快照即现有 GPU 目标，不新增拷贝或读回。`gputimer.mjs` 新增 `markGpuZero`（`timers.get(renderer)?.zero?.(label)`，兼容只实现 `mark` 的自定义计时器），结构上跳过的段显式记 0，避免空时间戳的量化间隔（实测 0.066 ms）被误报。
- **T0**：4K《晨渡》十组（`grade.exposure` 5 档 × `fog.density` 2 档），三轮共 33/33 张 PNG（含 `grid.png`）与 `main` 逐字节相同；后 9 组 `scene` / `ink:ids` 三轮均为 0。
- **性能（最终代码，4K《晨渡》帧 0，3 轮交替）**：

| 口径 | `main` 中位（区间） | 本分支中位（区间） | 变化 |
|---|---:|---:|---:|
| 十组纯渲染 + RGBA 读回 | 392.248 ms（365.162–423.280） | 326.049 ms（314.377–350.940） | **−16.9%** |
| 十组 GPU 总计 | 301.924 ms（274.792–365.756） | 262.865 ms（243.073–288.883） | **−12.9%** |
| 其中 `scene` / `ink:ids` | 40.960 / 23.724 ms | 6.947 / 1.966 ms（只剩首组） | — |
| 端到端 `lookdev:sweep`（含启动、PNG 编码、拼网格） | 11.881 s（11.754–12.180） | 12.229 s（11.415–12.588） | 噪声内，无可测收益 |

  收口前的第一版代码（`T.scene` 无条件双附件）同口径测得纯渲染+读回 `356.138 → 283.392 ms`（−20.4%）、GPU `276.759 → 213.058 ms`（−23.0%）、端到端 `11.376 → 11.079 s`（−2.6%）；两次都远低于 40%，跑间差异来自非独占 GPU 负载。
- **根因**：规格只允许跳过 `scene` 与 `ink:ids`，这两段在《晨渡》4K 十组里合计约 65 ms，只占十组总 GPU 约 21%；剩下的 `ink:edge`、`ink:stroke`、雾、bloom、调色、Kuwahara（单帧约 9–12 ms）、纸纹、合成都依赖被扫的后期参数，必须每组重跑。因此在规格允许的范围内，**理论上限约 −21%，达不到 −40%**；端到端口径里 4K PNG 编码与进程启动又占大头。按主人 2026-11-22 裁定，WP5 保留交付，但**本项性能闸门记为未达，不作为阶段 3 性能闸门通过**。
- **未验证**：Windows / 5090 真机、Chrome WebGPU 下的 MRT 路径（离屏单测里的 Chrome 同源对拍用的是 `ss=2` 的《晨渡》，不走 MRT）、16 KB 共享内存设备（与本阶段落地代码无关）、仓库内没有实现 `stateKey` 的真实作品，WP2.3 只在夹具上验证。

#### 4) 阶段 3 T0 逐字节核对（对 `main` `50665516`，三轮退修后最终代码）

- **RGBA 读回**：《晨渡》《度》帧 0/48/96 与 MRT 夹具帧 0/1/2，各 1080p / 4K，共 **18/18 帧**逐字节相同（`maxDelta = 0`、`bigPixels = 0`）。
- **边界切态与安全退回对拍**：`ss=1/msaa=0` 下普通帧序列 `outline.opacity` 0→1→0→1（**4/4 帧**）、自定义 `fragmentNode` 材质（**2/2 帧**、零 GPU fault）、`depthTest=false` 重叠 toon 方块（**1/1 帧**）、白名单外 `--look bg=0,1`（**3/3 PNG**）、4K 白名单内 `--t 0,0.04 --look outline.opacity=0,1`（**5/5 PNG**）、4K《晨渡》10 组 lookdev（**11/11 PNG**），连同上述 18 帧合计 **44/44 项**与 `main` 隔离副本逐字节相同。
- **MP4**：《晨渡》（0:4、96:100）、《度》（0:4、72:76）× 1080p / 4K × Pro / Fast 共 **16/16 组**逐字节相同（首轮实测；二轮不改 `encode.mjs` / `yuv.mjs` / 非 MRT 主路径）。
- **确定性**：`npm run determinism -- films/chendu --renderer offscreen --size 320x180 --seams`（12 帧）二轮复测四路（新宿主、乱序、顺序流水线、同卡并发）逐像素一致。
- **作品契约（D12）**：作品模块 `build(ctx) → { render(f) }` 不变；`stateKey` 是可选新增字段（含 `film.work({ stateKey })`），缺省时零行为变化。


### 5.4 阶段 4 实测回填（2026-11-22，基线 `129a0a0e`）

**环境**：Linux x64，RTX 4070 Laptop 8 GiB（驱动 620.73.04），Node v26.8.2，FFmpeg n9.1，`webgpu` 0.6.2，`three-webgpu` 0.187.0；32 核 / 62 GiB。非独占 GPU：常驻 ASR 进程占 2486 MiB，测量期间另有主仓库两个 Python 进程占卡（各 172 MiB），各轮前利用率 5%–65% 波动，因此按 §4.1 做交替 A/B（1080p 各 3 轮、4K 各 2 轮；偶数轮 ref→farm、奇数轮 farm→ref）。原始日志与成片在 `out/wp3-results/stage4/`（不入库）。

**实现**：`npm run offscreen:farm -- render <作品.mjs> --out <成片> --frames a:b [--slots N]`（`tools/offscreen/farm.mjs`，走 `tools/lib/cli.mjs` 契约）。切片规划 `planShards` 只由区间 / 目标段数 / 切点 / 块长决定（与槽位数无关，同区间切法永远相同）：优先对齐 `film.json` 镜头切点（`--seams` 可覆盖），单镜超过 `--block`（默认 240，同时是 `-g`）按块长均分，段数不足目标平分最长段、过多就近合并（守住块长上限）。`--transport local` 每片一个独立 Node + Dawn 进程（模拟节点），统一 `--gop <block>`、`--timescale fps×512`（`offscreen render` 新增 `--gop` / `--timescale`，缺省不传、与合入前码流逐字节相同）；合并复用页面渲染器的 `concatChunks`（先核对各段编码/像素格式/画幅/帧率/时间基/色彩标记一致，`ffmpeg -f concat -safe 0 -c copy`），另核验 PTS 严格单调无空洞（按时间基整数步长）、合并前后 framemd5 逐帧连续、逐段 sha256 留痕。单块失败只重试该块（`--retries`，默认 1），已完成的切片不重跑；某片实际编码与首片不一致在拼接前拦下（`contract.shard-encode-mismatch`，退出 4）。变异检查：切点边界差一、PTS 步长放宽、重试边界多试一次，三项都被测试拦下。

**复核退修（2026-11-22，PR #123 独立复核 1 P0 + 1 P1 + 2 P2）**：① `--work-dir` 原先会被整目录递归删除（用户目录里原有的文件、放在其中的成片都会丢）——改为只当父目录，每次运行在其下（缺省在系统临时目录下）用 `mkdtemp` 建独占子目录 `.offscreen-farm-*` 并写所有权标记，成功后只删带本次标记的那个子目录，用户给的目录本身与原有内容一律不动；成片不可能落进这个随机名的子目录，因此不会被删。② 两个任务共用 `--work-dir` 时切片同名覆盖、双方退出 0 却交付对方的画幅——独占子目录消除了共享；另外 `mergeAndVerify` 拼接前逐片对照本次请求的画幅、帧率（`fps` 参数此前未参与核对）、编码 `h264`、像素格式 `yuv420p` 与时间基 `1/(fps×512)`，不符报 `contract.shard-mismatch`（退出 4）。③ 失败的块全是环境错误（如缺 FFmpeg，子进程退出 3）时外层保留 `env.shards`、退出 3，不再统一报 1。④ 补容器级负例：用真实 MP4 把第二片最后一帧 PTS 5632 改成 6144，`mergeAndVerify` 报 `contract.pts`；上述三项各有回归用例，改前实现上 5 条新用例全红、改后全绿；对新逻辑的变异检查（不核帧率、环境错误降级、不建独占子目录）都被拦下，「合并后成片再核一次签名」被证明与逐片核对重复，已删掉。改后本机 GPU 短跑《晨渡》960×540 `60:84`（跨切点 72，双槽位）：切片 60:72 / 72:84，合并 24 帧、PTS 步长 512、色彩与 framemd5 核验全过，逐帧无损读回哈希与单机整段 24/24 相同，`--work-dir` 里预置的文件原样保留。上表耗时是改前实测；本次改动只动工作目录与核验，不改渲染与编码参数，未重跑整套耗时矩阵。

#### 1) 本机双槽位端到端（验收 A，通过）

交替 A/B：ref = `offscreen render --frames 0:192 --frame-hashes on`（单机整段），farm = `offscreen:farm --slots 2`（chendu 按镜头切点切 0:72 / 72:192，ink 无镜头表按 0:96 / 96:192 均分）。每轮核验合并成片：帧数精确 192、PTS 严格单调（步长 512 刻度）、四项 BT.709 标记完整、framemd5 与逐段连续、每片 sha256 留痕——**10/10 轮全部通过**。

| 作品与档位（192 帧） | ref 单机整段中位（区间） | farm 双槽位中位（区间） | 逐帧哈希一致（无接缝） |
|---|---:|---:|---|
| 《晨渡》1080p | 25.0 s（22.1 / 25.3 / 25.0） | 27.1 s（28.2 / 26.7 / 27.1） | 3/3 轮 192/192 帧 |
| `ink.mjs` 1080p | 8.2 s（8.9 / 8.2 / 8.0） | 12.2 s（12.2 / 12.3 / 11.6） | 3/3 轮 |
| 《晨渡》4K | 104.8 / 72.9 s（两轮） | 95.7 / 90.7 s（两轮） | 2/2 轮 |
| `ink.mjs` 4K | 25.8 / 31.6 s（两轮） | 35.5 / 40.2 s（两轮） | 2/2 轮 |

- **无接缝判据（规格书 WP3 验收的「无损中间对比」）**：各片 `--frame-hashes on` 的无损读回哈希拼起来与单机整段渲染**逐帧逐字节相同**（全帧量核验，强于抽帧 `diffRgba` 的 maxDelta=0）；`determinism --seams`（12 帧四路）另证接缝两侧帧本身与分段方式无关。
- **解码域信息性对拍**（《晨渡》1080p 边界帧 71–74，`diffRgba`）：帧 0（两版同为 IDR 起点）maxDelta=0、逐字节相同；边界帧 PSNR 39.95–42.01 dB、差值全帧分布——这是「分片边界 IDR / 整段 P 帧」两种 GOP 结构各自有效编码的固有差异（同混卡注意条款），不是接缝伪影；无接缝以无损中间对比为准。
- **本机吞吐（信息性）**：单卡双槽位对吞吐无稳定收益（1080p 慢 8%–48%，4K 两轮一快一慢在波动内）——两张表都印证 §7.17 的判断：单卡 GPU 已满载，分片的收益在多卡 / 多机，本机模式的价值是把切片与拼接机制完整跑通并核验。

#### 2) 确定性（验收 D，通过）

同一提交、同一参数：《晨渡》1080p farm 3 轮与 ref 3 轮的合并成片 sha256 **各自全部相同**（其余三组 2 轮亦同）；`npm run determinism -- films/chendu --renderer offscreen --seams` 四路（新宿主、乱序、顺序流水线、同卡并发）通过。分片合流与单机整段的**码流不逐字节相同**（IDR 边界 vs P 帧，属预期）；**像素层（无损读回）逐字节相同**。

#### 3) `pull-lease` 分布式切片接入与多机验收（2026-12-04，基线 `cfd34d78`）

- **协议落地**：`tools/offscreen/farm.mjs` 新增 opt-in `--transport pull-lease` 与 `worker` 子命令（适配模块 `tools/offscreen/pull-lease-farm.mjs`，纯 Node 内置模块实现 `pull-lease/0.1` 线协议以严守 `no-reverse-import` 架构边界，默认 `--transport local` 零行为变化；与 `beiming/jobs/pull-lease.mjs` 的双向 HTTP 互操作由单测锁死）：协调器按既有 `planShards` 入队切片、提供 Bearer 鉴权的流式 CAS 产物上传与状态端点，支持心跳续租、超时自动回收重派、迟到提交 `busy.lease-expired`（409）拒收、以及坏节点连续失败/篡改摘要后的 Fail-Closed 隔离（`auth.policy-denied` / 403）；工作节点按可插拔执行器抽象接入（`--transport pull-lease` 显式拒绝 `--daemon`/`--socket`，防止租约失效时无法取消守护进程内渲染），不硬编码特定机器名。
- **本机硬件 GPU `pull-lease` 端到端**（Linux x64，AMD Radeon 8060S / RADV Mesa 25.2.8，Node v24.22.1，FFmpeg 8.1.3）：`lab/offscreen/ink.mjs` 320×180 16 帧（`--transport pull-lease --slots 2 --shards 4 --seams 4 --stitchable --pix-fmt yuv420p`）端到端 **0.89 s**，合并核验帧数 16、PTS 单调、BT.709 完整、`framemd5` 连续，且 **16/16 帧无损读回哈希与单机整段逐字节一致**。
- **真实双卡跨机 4K 端到端实测（单轮探针，两台不同显卡；没有补测 3 轮，同配置两机的读数见下面「两台同配置机器」）**：
  - **环境**：Node A = Linux x64，NVIDIA GeForce RTX 4070 Laptop GPU（驱动 620.73.04，含常驻 ASR 占卡），Node v26.13.0，FFmpeg n9.1；Node B = Linux x64，AMD Radeon 8060S Graphics（RADV Mesa 25.2.8），Node v24.22.1，FFmpeg n8.1.3；两台物理工作站经加密局域网隧道直连协调器。
  - **负载与参数**：《晨渡》4K（3840×2160）192 帧 8 片，`--stitchable --pix-fmt yuv420p --preset medium --transport pull-lease`（实时拉单渲染 + 流式 CAS 上传 + `mergeAndVerify` 192/192 帧全通过）。

| 实测场景（4K《晨渡》192 帧 / 8 片，真实物理 GPU） | 墙钟耗时 | 端到端吞吐 | 动态分片分布 | 合并核验 | 相对 Node A / Node B 加速 |
|---|---:|---:|---|---|---|
| Node A 单卡（RTX 4070 Laptop） | 71.792 s | 2.67 fps | 8 | 192/192 通过 | 1.00× / — |
| Node B 单卡（AMD Radeon 8060S） | 42.680 s | 4.50 fps | 8 | 192/192 通过 | — / 1.00× |
| **双卡异构跨机 `pull-lease`（Node A + Node B）** | **34.306 s** | **5.60 fps** | **3 片（4070）+ 5 片（8060S）** | **192/192 通过** | **`2.09×`（对 A）/ `1.24×`（对较快单卡 B；异构理论上限 `1.59×`）** |

- **跨厂云端 GPU 4K 无缝拼接补充核验**：本地 AMD Radeon 8060S（FFmpeg 8.1.3）与云端 NVIDIA Tesla T4（驱动 580.82.07，FFmpeg 6.1.1，经用户态 `VK_DRIVER_FILES` 指向 `libEGL_nvidia.so.0` 启用硬件 Dawn Vulkan）各自渲染《晨渡》4K `--stitchable` x264 切片后，`mergeAndVerify` 全部通过（流签名一致、`1/12288` 步长 512、BT.709 齐全、`framemd5` 连续；跨厂商视觉相似度 PSNR 44.55 dB / SSIM 0.9806）。
- **受控模拟多节点同构/异构吞吐基准**（真实 `pull-lease` HTTP + Bearer 鉴权 + CAS 流式上传 + FFmpeg x264 BT.709 + `mergeAndVerify`，192 帧 8 片、3 轮中位数，含传输与拼接核验；此表用于独立验证同构多卡线性扩展与调度开销，与上表真实双卡物理实测分口径记录）：

| 模拟场景（192 帧 / 8 片，受控模拟算力） | 中位耗时（3 轮原始值） | 吞吐 | 分片分布 | 合并核验 | 相对单节点加速 |
|---|---:|---:|---|---|---:|
| 单节点基线（25 ms/帧） | 5.970 s（5.913 / 5.970 / 5.995） | 32.2 fps | 8 | 全通过 | 1.00× |
| 双节点同构（25 + 25 ms/帧） | 3.443 s（3.434 / 3.443 / 3.449） | 55.8 fps | 4 + 4 | 全通过 | **1.73×** |
| 双节点异构（25 + 18 ms/帧） | 3.317 s（3.316 / 3.317 / 3.345） | 57.9 fps | 4 + 4 | 全通过 | **1.80×** |
| 三节点同构（25 × 3 ms/帧） | 3.049 s（2.956 / 3.049 / 3.065） | 63.0 fps | 3 + 2 + 3 | 全通过 | **1.96×** |

- **两台同配置机器（2026-12-07，主干 `afedacd5`；没测成两机，只有单机读数）**：
  - **计划**：两台同配置的工作站（i5-13400F、16 GB 内存、RX 7650 GRE，Windows）各当一个工作节点，协调器放在第三台 Linux 机器上只做调度、收片与拼接（Node v26.12.0，FFmpeg n9.0.2），工作节点经 SSH 反向端口转发连协调器；单机与两机用同一个协调器、同一条传输路径。工作节点用同一份便携 Node v24.22.3、FFmpeg n8.1.3 与同一版仓库，显卡走真硬件（Dawn 报 `amd` / `rdna-3` / D3D12 驱动 32.0.32029.2010，不是软件渲染）。参数同上表：`--stitchable --pix-fmt yuv420p --preset medium --transport pull-lease`，`--local-workers 0`。计划 192 帧 8 片与 960 帧 40 片两种长度，单机与两机交替各 3 轮。
  - **没测成的原因**：第二台网络唤醒后在节点列表里显示在线，但远程登录一直卡在握手阶段（连续约 15 分钟、多次重试都超时），没法部署与起工作节点；按事先定的时限放弃两机部分。**≥ 1.7× 没量，不能下结论**；第二台单机吞吐、两机分片分布与并行效率也都没量。
  - **第一台的单机读数**（端到端墙钟，从协调器启动到拼接核验结束，含收片与拼接；每次 `mergeAndVerify` 全帧通过：帧数、PTS 单调、BT.709 标记、`framemd5` 连续）：

| 单机（i5-13400F + RX 7650 GRE），《晨渡》4K | 原始值 | 中位数 | 端到端吞吐 | 分片 |
|---|---|---:|---:|---|
| 192 帧 8 片，3 轮 | 214.7 / 219.8 / 212.0 s | 214.7 s | 0.89 fps | 8 片全由本机 |
| 960 帧 40 片，1 轮（未补到 3 轮） | 970.4 s | — | 0.99 fps | 40 片全由本机（各片渲染时间合计 930.1 s，其余约 40 s 是排队、收片与拼接） |

  - 960 帧这一组要注意：《晨渡》只有 192 帧，之后的帧停在末帧画面，显卡照样每帧整帧渲染，但 x264 编静止画面比编运动画面便宜，所以它的吞吐比真实长片偏乐观，只能看「启动开销摊薄后单机能到多少」（192 帧 0.89 fps → 960 帧 0.99 fps），不能当长片基线。

- **两台同配置机器，第二次（2026-12-07，主干 `0b4db6ea`；量成了）**：
  - **机器**：换了另一对，两台的处理器、内存、显卡、驱动完全一致（i5-13400F、16 GB 内存、RX 7650 GRE，驱动 32.0.31041.1004，Windows）。协调器、传输路径、便携 Node v24.22.3 与 FFmpeg n8.1.3、出片参数都与上面第一次相同；《晨渡》4K、192 帧 8 片。每轮先单机（只用 A）再两机（A + B），共 3 轮，另补一轮只用 B 的单机。量的时候两台都有人在用（内存占用 63%–75%，处理器 0–42%），没有别的渲染或编码进程。
  - **读数**（端到端墙钟，含收片与拼接；7 次协调器都正常退出，拼接核验全过，7 个成片的 sha256 完全相同，也与第一次那台单机的成片相同）：

| 轮次 | 单机 A | 两机 A + B | 本轮倍数 |
|---|---:|---:|---:|
| 1 | 207.8 s | 120.9 s | 1.72× |
| 2 | 205.1 s | 119.9 s | 1.71× |
| 3 | 207.0 s | 125.5 s | 1.65× |
| 中位数 | 207.0 s | 120.9 s | **1.71×** |

  - **结论**：按三轮中位数是 1.71×，达到 WP3 的 ≥ 1.7×，但余量很小——第三轮只有 1.65×，三轮平均是 1.69×。每次两机都是两台各分到 4 片。
  - 只用 B 的单机是 221.0 s，比 A 慢约 6.8%（原因没查）；按两台各自的速度相加，两机的理论上限约 1.94×，实测 1.71× 约为它的 88%，差的部分是收片、拼接与 8 片粒度下两台不同时收工的空等。
  - **顺带修了一个问题**：第 2、3 轮里，先干完的那台在空等时，协调器一出完片就关了服务，它下一次领活连不上，按内部错误非 0 退出（成片与计时不受影响）。现在调度在最后一片完成后多留两个轮询周期再返回，空等的独立节点能看到完成标记正常收工；节点自己把轮询间隔调得比协调器的两倍还长时仍可能遇到。

#### 4) T0 矩阵（验收 B）

`node --test tests/offscreen/*.test.mjs` 189 项（187 过 / 0 挂 / 2 项既有环境跳过：本机缺 Python 3.12 锁；复核退修后，其中 `farm.test.mjs` 23 项全过）；`tools/offscreen/farm.mjs` 的契约测试（`--help` / 未知参数 / `--json`）由 `tests/cli/contract.test.mjs` 自动识别并通过；`npm run determinism -- films/chendu --renderer offscreen --seams` 通过；`npm run offscreen:compare`（《晨渡》4 帧，PSNR 62.77–66.33 dB、大差像素 ≤ 0.034%）通过；`npm run check` 与 `npm run comp:scan -- --staged` 的结果见 PR 描述；`npm run golden`（本机缺 Python 3.12 锁）按既有环境限制记录，未在本机复跑。

### 5.5 已实测否决：vello 承接显示层与字幕（issue #290，2026-11-30，基线 `09373262`）

> **结论**：**不做**【实测】。现状显示层一步在 4K 有字幕帧上约 17–20 ms，换 vello 后因为两套 GPU 接口（Rust wgpu 与 Node Dawn）拿不到同一张显存贴图，读回再上传省不掉，每帧只能省约 5 ms；而 vello 默认抗锯齿连同一进程连渲两次都不逐字节相同，违反 T0 与 `determinism` 门。

**量了什么**：独立的验证工程，放在没有合入 main 的分支 `exp/vello-overlay-poc` 的 `experiments/vello-overlay/`（否决的方向不把代码留在主线）。依赖对齐：vello 0.11 / 0.12 依赖 `wgpu ^30`，与 `beiming/sources/core/path` 的 `wgpu = "30"` 同一大版本（0.10 及以前是 24–29）；选 vello 0.12.0 + parley 0.13.0（排版），`cargo tree` 里 wgpu 30.0.2、skrifa 0.49 各只有一份。许可：两个上游仓库都是 `LICENSE-APACHE` + `LICENSE-MIT`（双许可，读的上游 LICENSE 原文）。测试帧 3840×2160：一行带 10 px 黑描边的马善政楷体标题（`tools/fonts` 取的 `ma-shan-zheng`，只注册这一个字体、不读系统字体）、6 条贝塞尔描边线、一块半透明底板；预热 5 帧后连渲 30 帧取中位数，每帧重新排版。对照组 `skia-baseline.mjs` 用仓库同版本 `@napi-rs/canvas` 1.1.1 + `webgpu` 0.6.2 画同样内容，走 `film.mjs` 的同一条路（`clearRect` → 画 → `getImageData` 整幅 → `writeTexture` 上传）。

| 机器 | vello 场景编码 | vello GPU（含其 CPU 端整理） | vello 读回 | vello 合计 | 现状 Skia 画 + `getImageData` | 现状上传 | 现状合计 |
|---|---:|---:|---:|---:|---:|---:|---:|
| 苹果 M5 Pro（Metal） | 0.05 ms | 1.2–1.9 ms | 1.0–1.5 ms | 2.2–3.3 ms | 7.2–8.6 ms | 7.5–10.4 ms | 17.2–18.1 ms |
| RTX 5090（Linux / Vulkan，共用显卡下量的） | 0.05 ms | 0.75–0.89 ms | 2.6–2.8 ms | 3.5–3.8 ms | 7.9–8.1 ms | 10.6–10.8 ms | 19.1–19.9 ms |

（Skia 的画是延迟光栅化，真正的绘制落在 `getImageData` 里，所以两段合起来看。）

- **收益上限**：vello 画在 wgpu 设备上，离屏链路的合成在 Dawn 设备上，两者不能共享贴图，vello 结果仍要读回 CPU 再上传，上传那 10 ms 原样保留；实际可省 ≈ Skia 画+读出（约 8 ms）− vello 合计（约 3.5 ms）≈ **每个有字幕的 4K 帧 4–5 ms**【实测推算】。对照整帧：本文 §5.4《晨渡》4K 端到端 380–545 ms/帧（4070），本机这次 4K 端到端 1.0–2.3 s/帧（48 帧，四轮，开关显示层 A/B 被机器负载波动淹没，分不出差）；即显示层整步约占 4K 整帧的 5% 以内，vello 能拿到的只有约 1%【推断】。空字幕帧 WP0.3 已经跳过整步，那部分本来就是 0。
- **确定性（否决主因）**：vello 默认的面积抗锯齿（`AaConfig::Area`）在同一进程里连渲 35 帧、同一场景，**没有一帧与第一帧逐字节相同**：M5 Pro 上最多 493 个像素不同、最大差 21 级，5090 上最多 77 像素、最大差 10 级；两个进程各渲一次也不同（M5 Pro 27 像素 / 最大差 10，5090 34 像素 / 最大差 5）。换成 `AaConfig::Msaa16` 后同机进程内 35/35 帧、跨进程都逐字节相同（`AA=msaa16` 开关），但跨机器（M5 Pro 对 5090）有 3.14% 像素不同、最大差 201 级（面积抗锯齿是 3.24%、最大差 77）。现状 Skia 走 CPU，**同一帧两次运行、两台机器之间都逐字节相同**（0 像素差）——换 vello 会把显示层从「跨机器一致」变成「跨机器不一致」，对 WP3 多机切片是退步。
- **画面**：读回的 PNG 肉眼看过，18 个汉字与 3 个全角标点无缺字、黑描边包住白字、曲线与半透明底板正确。
- **比 vello 更便宜的方向**【推断，未测】：字幕通常只占一条横带（本测试底板 3360×320，约整幅的 13%），按脏区只读出和上传这一块（`getImageData` 与 `writeTexture` 都支持子矩形），或与上一帧字幕相同就跳过上传（WP0.3 规格里写了但只做了空帧那一半），都能在不引入 Rust 与第二套 GPU 接口的前提下拿到同量级甚至更大的节省。
- **未验证**：vello 经 Dawn 跑（它的着色器是 WGSL，但引擎只接 wgpu，没有现成路子）；大段多行字幕、表情与混排字体；Windows / DX12；`AaConfig::Msaa8`。
- **复现**：检出分支 `exp/vello-overlay-poc`，`cd experiments/vello-overlay && cargo build --release`，`./target/release/vello-overlay-poc <字体> out.png 30 5`（`AA=msaa16` 切抗锯齿，`--cmp a.png b.png` 逐像素对比）；对照 `node skia-baseline.mjs <字体> 30 5 [out.png]`（要用仓库根的 `node_modules`）。字体与生成的图不入库。
