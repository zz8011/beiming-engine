# AgX 显示变换

场景参考镜头（`colorRef: scene`）的显示变换是 AgX、外观 Medium High Contrast、显示 sRGB，取 Blender 自带的色彩配置；代码在本目录。显示参考镜头（`colorRef: display`）只做 sRGB 编码，不经这里。

## 交付链：算子链（`view-chain.mjs`）

交付链照 Blender 自带配置的 OCIO 处理器（默认优化之后，`bake_agx.py` 的 `chain`）的算子次序出片，一共 5 个算子文件：

| 次序 | 文件 | 来源 | ffmpeg 里 |
|---|---|---|---|
| 0 | `00-ops.json` | `config.ocio`：色域矩阵、log2、分配到 0 到 1（−12.47393 到 12.5260688 档） | `geq` |
| 1 | `01-luminance_compensation_bt2020.cube` | Blender 自带的 37³ 表，复制时换行规整成 LF | `lut3d`（四面体） |
| 2 | `02-ops.json` | `config.ocio`：解回线性、色域矩阵、外观的 log 式对比度（1.2，枢轴 0.4）、再分配 | `geq` |
| 3 | `03-AgX_Base_sRGB.cube` | Blender 自带的 57³ 表，复制时换行规整成 LF | `lut3d`（四面体） |
| 4 | `04-ops.json` | `config.ocio`：2.4 次方、sRGB 编码 | `geq` |

表与表之间的算子写成参数、用 `geq` 双精度直算，不用一维表（`lut1d`）：log2 作用在线性 HDR 上（样本到 2000），`lut1d` 最多 65536 个等距点，定义域要么截掉高光、要么格距大到 0.03，暗部的 log2 插值精度达不到色彩门的 1e-4。跨通道的色域矩阵本身可以用 `colorchannelmixer` 在浮点上做，不是用一维表的障碍。参数每个数取 10 位有效数字写进 JSON：同一份配置，OCIO 合并矩阵在 arm64 与 x86-64 上末一两位二进制不同，取整之后苹果机与 Linux 上的 Blender 派生出的文件逐字节相同。Windows 官方 Blender 安装包自带的 `config.ocio` 与 `.cube` 是 CRLF 换行（发行 zip 里就是这样，与仓库检出无关），其他平台是 LF；复制 `.cube` 和算配置哈希时都先把 CR LF 规整成 LF（`bake-agx.mjs` 的 `lfBytes`），规整后三个平台逐字节相同，清单只登记一份。

**算子文件不进仓库，清单进仓库。** `ensureViewChain({ blenderBin, dir })` 把算子文件先派生到同级暂存目录，逐个对 [`view-chain-lock.json`](view-chain-lock.json) 核 sha256 通过后再替换 `dir`（`out/` 下或服务的数据目录 `view/agx-mhc.chain/`）：缺文件报 `env.missing-tool`，多出、条目类型不对或哈希对不上报 `env.lib-mismatch`；核得过的目录不再要 Blender。许可登记见 `docs/rights/register.md` R19（许可待补，配置与派生物都不分发）。

**锁里怎么记。** 交付用算子链时，锁生成器写 `viewChain["agx-mhc"]`（5 项，每项 `file` 与 `sha256`），`view["agx-mhc"]` 是这条链的汇总哈希（锁文件契约 3.7、5.9、LK15）。`../deliver.mjs` 遇到带 `viewChain` 的锁，从 `view.chainDir` 照链的次序读算子文件、逐个核 sha256，经 `../stitch.mjs` 的 `branchFilter` 拼进滤镜；`run.json` 的 `view.chain` 记这条链。没有 `viewChain` 的旧锁照旧走下面的 65³ 表。

**服务端签锁。** 片子里有场景参考镜头时，服务端（`../../api/server.mjs`）才调用 `ensureViewChain` 派生算子链并对照 `view-chain-lock.json` 核对；只用显示参考镜头（纯 `display`）的片子仅跳过 `ensureViewChain`、签不带 `viewChain` 的锁，但提交签锁时仍会无条件调用 `ensureLut`（`../../api/runtime.mjs`）——本机有 Blender 且数据目录尚无 `view/agx-mhc.cube` 缓存时仍会触发 `bakeAgxLut` 读取本机色彩配置烘焙 65³ 表，无 Blender 且无正式表缓存时则生成纯 JS 兜底表 `view/agx-mhc.fallback.cube`。所以签场景参考片子的服务端，Blender 必须是清单 `blender` 一栏里的版本（现在是 5.2.0 LTS 或 5.2.3 LTS）：色彩配置一变，算子文件对不上，提交片子报 `env.lib-mismatch`，不会退回单张表。升级 Blender 之前，先在新版本上重新派生、核对算子链，更新 `view-chain-lock.json`。执行器（`../../api/work.mjs` 的 `pickView`）遇到带 `viewChain` 的锁时只在有场景参考镜头时读本机的链；遇到不带 `viewChain` 的锁时仍会调用 `ensureLut` 取 `lutPath`。

**量到的读数。** 对拍阶梯第 6 级（`beiming/sources/core/chassis/level6.mjs` 的 color，已随 P2-S4b 删除，这里是历史读数留档）拿 ffmpeg 执行交付链的输出对 Blender 直出比，门是浮点最大绝对差 1e-4、8 位最大级差 1（阈值文件 `beiming/verify/floor-gate.json` 的 `math.level6`）。苹果 M5 Pro、Blender 5.2.0 LTS、ffmpeg 8.0.1 上：

| 做法 | 灰阶 0 到 16（82 个） | 饱和色（51 个） | 黄色折点一带（34 个） | 判 |
|---|---|---|---|---|
| 交付链（算子链，ffmpeg 执行） | 浮点 1.74e-5，8 位 0 级 | 浮点 1.85e-5，8 位 0 级 | 浮点 1.74e-5，8 位 0 级 | 过 |
| 负对照：两张三维表对调次序 | 浮点 6.09e-2，8 位 15 级 | 浮点 7.14e-1，8 位 182 级 | 浮点 5.81e-1，8 位 148 级 | 不过（应当不过） |
| 旧做法：65³ 表加对数整形 | 浮点 1.66e-3，8 位 1 级 | 浮点 2.90e-2，8 位 8 级 | 浮点 2.90e-2，8 位 8 级 | 不过 |

浮点的标准答案是同一份配置的 OCIO 处理器直算，它对 Blender 存的 16 位 PNG 最大差 3.0e-5（16 位一级是 1.5e-5）；8 位对 Blender 存的 8 位 PNG（关抖动）。剩下约 2e-5 的差来自 OCIO 处理器里对数与幂的快速近似。线性 1.0 以上、Blender 直出还没到顶的 24 级灰阶，交付链的输出逐级上升，高光没被切平。

**耗时。** 算子链比旧做法慢：三段 `geq` 是逐像素解释执行的表达式，`lut3d` 只是查表。`geq` 的三个通道各算各的表达式，跨通道矩阵会把前面的式子在每个通道里各抄一遍，所以 `opsFilter` 在跨通道矩阵处把一段切成几个 `geq`（滤镜串从 4573 字符降到 2399 字符）。1920×1080 的 `gbrpf32le` 一帧（线性 HDR 斜坡，连跑 24 帧取平均，含读帧约 8 毫秒），5090 工作站（Intel Core Ultra 7 270K Plus，24 线程，ffmpeg 系统包，负载低）上量两轮：

| 做法 | 每帧 |
|---|---|
| 算子链，跨通道矩阵处切开（现在） | 140 到 142 毫秒（00 段 29、02 段 80、04 段 33，两张三维表各约 10） |
| 算子链，不切 | 261 到 262 毫秒（02 段 208） |
| 旧做法：对数整形加 65³ 表 | 38 到 41 毫秒 |

场景参考镜头的预览 PNG（`../../api/pipeline.mjs` 的 `convertShot`）和交付编码各过一遍这段滤镜，所以 10 秒 24 帧的场景参考镜头比旧做法约多 2 × 240 × 0.1 秒 ≈ 50 秒；显示参考镜头不受影响。苹果 M5 Pro（18 核，ffmpeg 8.0.1）上同一量法在机器忙的时候读数抖得很大（切开前 480 到 640 毫秒、切开后 260 到 700 毫秒），没有可靠读数。

## 旧锁：65³ 表（`bake-agx.mjs`）

没有 `viewChain` 的锁照旧：`deliver` 读 `view.lutPath`，算文件全部字节的 sha256，和 `lock.view[<style.view.scene>]` 比，不同就报错。表由 `bakeAgxLut({ blenderBin, gridSize: 65, outPath })` 起一个后台 Blender（`-b -noaudio --factory-startup`）跑 `bake_agx.py` 的 `bake`，在对数整形后的网格上逐点直算，写成每个数 6 位小数的 `.cube`；同一个 Blender 版本、同一个格数烘出的文件逐字节相同。苹果 M5 Pro 上的 Blender 5.2.0 LTS 烘出的是 `sha256:6b092a8464eff504ab34f5f869d199e29687add8054b44312f47720571e64d09`。这张表在饱和色与黄色折点一带最多差 8 级（8 位，浮点 2.9e-2），是 65³ 格子本来就有的偏差；用旧锁出的片子一直如此，重新提交片子签出带 `viewChain` 的锁就换成算子链。
