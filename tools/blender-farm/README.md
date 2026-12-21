# tools/blender-farm · 路径 D 跨机异构 Blender 5.2.3 Cycles 联渲编排器

> 读者｜要让 Linux OptiX 机器与 Windows AMD HIP-RT 机器（或 macOS）一起渲同一段 Cycles 动画、且跨端接缝不闪跳的人与 agent　状态｜生效；纯 Node 的规划、契约校验、接缝核验（读 PNG 预览）与命令生成有沙盒测试；Blender 5.2.3 统一降噪那一段已在 devbox 真机（RTX 4070）用 E4 的多层 EXR 跑到合成器，抓出并按真机确认修掉了两处 5.2 的坑（HDR / Prefilter / Quality 改成输入插口；多层 EXR 懒加载时 `ima.size` 是 `[0, 0]`，直接用会把画幅静默钳成 4×4），修后整套真机验收待重跑　依据｜工单 #405 的 E4 实测与[决定记录 D15](../../docs/DECISIONS.md#D15)；退出码与 `--json` 信封遵守 [docs/CLI.md](../../docs/CLI.md)

工作节点只出 **16-bit ZIP 多层 EXR**（不做降噪、不开自适应采样），回收到一台 NVIDIA GPU 机器上用 Blender 5.2.3 合成器的 Denoise 节点（HDR、Accurate 预过滤、GPU）统一 OIDN 降噪，再核验跨端接缝有没有闪跳。E4 实测：Linux RTX 4070（OptiX）与 Windows AMD RX 7650 GRE（HIP-RT）联渲，关自适应采样 + 固定动画种子 + 统一 GPU OIDN 后，跨端同帧 PSNR 62 dB、`<= 2` 占 99.95%、跨端接缝跳变比 0.992（零闪跳）。

这里只做三件事：**切分片**（`plan`）、**校验硬契约**（`validate-contract`）、**核验接缝**（`check-seams`，带 Blender 时顺带统一降噪）。不自己连远端：派发把 `plan` 给出的命令交给 [tools/remote](../remote/README.md)，回收后把 EXR 集结到一个目录再跑 `check-seams`。

```bash
node tools/blender-farm/cli.mjs plan --from 0 --to 240 --fleet blender-farm.json --check-guards --json
node tools/blender-farm/cli.mjs validate-contract --config films/<名字>/farm/contract.json
node tools/blender-farm/cli.mjs check-seams --frames-dir films/<名字>/out/farm --manifest films/<名字>/out/farm/manifest.json --blender /opt/blender/blender
```

## 安全红线：节点清单放仓库外

仓库里**不写**任何真实主机名、IP、账号、密码、盘符与个人路径。节点清单只有一个来源：`--fleet <json>`，不给时用 `$XDG_CONFIG_HOME/beiming/blender-farm.json`（未设 `XDG_CONFIG_HOME` 时是 `~/.config/beiming/blender-farm.json`）。清单放在仓库目录之外，不要复制进 `films/`、`out/` 或任何会提交的地方。

本命令的输出（含 `--json`）只带节点的 `id`：清单文件在仓库外时只写文件名，`--scene-script`、`--out-dir` 这些节点上的路径只在给了 `--scene-script` 时原样出现在分片的 `command` 里，这是给派发用的，不要把 `plan --json` 的输出再贴进仓库文档。

## 节点清单 `blender-farm.json`

```json
{
  "defaults": { "os": "linux", "blender": "/opt/blender/blender", "outDir": "/srv/beiming/out" },
  "nodes": [
    { "id": "node-a", "backend": "OPTIX",  "spf": 4.55, "guard": { "cmd": "<仓库外的探测脚本>", "args": ["node-a"] } },
    { "id": "node-b", "os": "windows", "backend": "HIP-RT", "spf": 8.57, "blender": "<盘>:/<目录>/blender.exe", "outDir": "<盘>:/<目录>/out" },
    { "id": "node-c", "os": "macos",  "backend": "METAL", "fps": 6, "enabled": false }
  ]
}
```

| 字段 | 必填 | 作用 |
|---|---|---|
| `id` | 是 | 节点 id，清单里唯一，只用字母、数字、连字符；**不写主机名**。输出、清单、报告里都只用它指代节点 |
| `os` | 否 | `windows` / `linux` / `macos`（别名 `win32`、`darwin`、`posix`），缺省 `linux`；决定执行命令的形态 |
| `backend` | 否 | Cycles 后端名，例如 `OPTIX`、`HIP-RT`、`METAL`、`CUDA`；只作标注，接缝核验按它区分「跨端」。缺省 `UNKNOWN` |
| `weight` / `fps` / `spf` | 否 | 相对速度：`weight`（相对倍率）优先，其次实测 `fps`（帧/秒），再次实测 `spf`（秒/帧，`secondsPerFrame` 同义）取倒数，都没写算 1（均分）。写了 `spf` 或 `fps` 才有秒数预估 |
| `blender` | 否 | 节点上 Blender 5.2.3 可执行文件（节点上的路径，Windows 给 `blender.exe` 的完整路径），缺省 `blender`（在节点的 PATH 里） |
| `outDir` | 否 | 节点上的输出目录；`plan --out-dir` 优先于它 |
| `guard` | 否 | 门禁命令（见下节），不写表示不检查、直接算空闲 |
| `enabled` | 否 | `false` 时不参与分片（临时摘除一台机器用），不写或 `true` 正常参与 |
| `nice` / `niceLevel` / `ionice` / `ioniceClass` | 否 | Linux / macOS 命令的优先级：默认 `nice -n 15`，Linux 另加 `ionice -c 3`；`nice: false` 去掉 nice，`ionice` 显式开 / 关 |
| 其他 | — | 派发工具自己的字段（例如 `tools/remote` 的机器档案名）可以放这里，本命令原样忽略 |

`defaults` 段先铺到每个节点上，节点自己写的优先。结构不对（不是对象、没有 `nodes`、`id` 缺失或重复、`os` 不认识）退出 2（`usage.bad-fleet`）。

## 门禁与退让

`plan --check-guards` 先在**控制机本地**跑每个启用节点的 `guard`（不经 shell；可写成命令数组、`{ "cmd", "args" }` 或按空白拆分的命令字符串），默认 30 秒超时（`--guard-timeout <毫秒>`）：

| guard 结果 | 判定 | 处理 |
|---|---|---|
| 退出码 0 | 空闲 | 参与分片 |
| 退出码非零 | 忙（`busy.node`） | 不派发，从节点集合里摘掉，用剩余节点重新切分 |
| 超时 | 忙（`busy.node`） | 同上 |
| 起不来（命令不存在等） | 错误（`env.guard`） | 同上，并在提示里要求修清单 |
| 启用节点全部被判忙 / 错 | — | 退出 5（`busy.fleet-empty`），`data.guards` 里列出每个节点的原因 |

guard 由你定义「忙」的判据，例如一个只做一件事的小脚本：到该节点查 GPU 利用率或显存占用，超过阈值就退出 1；脚本放在仓库外，清单里只写它的路径。没写 `guard` 的节点不检查、直接算空闲。

重排是**规划层面**的：摘掉忙节点后重新调用一次 `planWeightedShards`，分片仍覆盖 `[from, to)` 无漏帧无错序；正在跑的节点不受影响，已回收的分片不用重渲。

## 切分片：`plan`

```bash
node tools/blender-farm/cli.mjs plan --from 0 --to 240 --fleet blender-farm.json [--overlap 2] [--check-guards] [--guard-timeout 30000]
node tools/blender-farm/cli.mjs plan --from 0 --to 240 --fleet blender-farm.json --scene-script /srv/beiming/scene.py --out-dir /srv/beiming/out --extra-arg=--samples --extra-arg=256 --json
```

| 选项 | 作用 |
|---|---|
| `--from <帧>` `--to <帧>` | 帧区间 `[from, to)`，整数，含头不含尾 |
| `--fleet <fleet.json>` | 节点清单（缺省位置见「安全红线」） |
| `--overlap <帧数>` | 每个交界多渲染的校准帧数（前一片的 `to` 向后延伸，最多伸到下一片的核心末尾）；默认 0。两端的同一帧送回后在清单 `overlap` 段登记，算同帧 PSNR |
| `--check-guards` | 先跑门禁，忙节点跳过并重排（见上节） |
| `--guard-timeout <毫秒>` | 门禁超时，超时判忙；默认 30000 |
| `--scene-script <路径>` `--out-dir <目录>` | 给了就给每片附上在该节点上执行的 Blender 命令；`--out-dir` 缺省用清单的 `defaults.outDir` / `node.outDir`，都没有退出 2（`usage.bad-out-dir`） |
| `--extra-arg <参数>` | 追加到 Blender 命令 `--` 之后的参数，可重复；**以 `-` 开头的写成 `--extra-arg=--samples`**（空格写法会被当成下一个选项） |
| `--json` | stdout 只输出一个信封对象，日志走 stderr |

分片按清单里的节点次序首尾相接，权重按最大余数法取整（份额之和恰为 `to - from`，帧数够时每台至少 1 帧；并列时权重大的先、次序靠前的先）。`--json` 的 `data`：

```json
{ "fleetFile": "blender-farm.json", "from": 0, "to": 240, "overlap": 0, "checkGuards": true,
  "nodes": { "enabled": ["node-a", "node-b"], "disabled": ["node-c"], "skipped": [{ "nodeId": "node-b", "status": "busy", "reason": "guard-exit", "exitCode": 1 }] },
  "shards":   [ { "nodeId": "node-a", "backend": "OPTIX", "from": 0, "to": 240, "frames": 240, "overlap": 0 } ],
  "estimate": { "perNode": [{ "nodeId": "node-a", "backend": "OPTIX", "frames": 240, "coreFrames": 240, "overlapFrames": 0, "seconds": 1092.0 }],
                "idle": [], "wallClockSeconds": 1092.0, "bottleneckNodeId": "node-a" },
  "guards":   [ { "nodeId": "node-a", "status": "idle", "reason": "guard-pass", "exitCode": 0, "ms": 412 } ] }
```

墙钟预估 = 最慢节点的秒数（各节点并行），不含传输与回收集结；有节点没写实测 `spf` / `fps` 时为 `null`。帧数不够分不到帧的节点列在 `estimate.idle`。给了 `--scene-script` 时每片多出 `os`、`command`（交给该节点执行的一整条命令）与 `priority`。

节点上的执行命令（`buildRemoteBlenderCommand`）：

- **Windows**：`powershell -NoProfile -EncodedCommand <Base64>`，脚本本体是 UTF-16LE 的 PowerShell（`$ErrorActionPreference = 'Stop'; [Console]::OutputEncoding = UTF8; & '<blender.exe>' --factory-startup -b --python-exit-code 1 --python '<脚本>' -- --start 10 --end 28 --out '<目录>' …; exit $LASTEXITCODE`），避开 SSH → cmd → PowerShell 三层引号与中文编码；返回值里同时给出 `script` 与 `encoded`。
- **Linux**：`nice -n 15 ionice -c 3 blender --factory-startup -b --python-exit-code 1 --python <脚本> -- --start <帧> --end <帧> --out <目录> …`
- **macOS**：`nice -n 15 blender …`（没有 `ionice`；`node.ionice: true` 可显式加）。
- `--scene-script` 以 `.blend` 结尾时用 Blender 原生 CLI 渲染参数：`-b <文件> -o <outDir>/frame_###### -s <startFrame> -e <endFrame - 1> [extraArgs] -a`（半开区间 `[startFrame, endFrame)` 转为 Blender 闭区间；`--extra-arg` 里 `--` 之前的渲染选项放在 `-a` 之前，`--` 及后续参数放在 `-a` 之后）；否则当 `--python` 脚本，帧区间、输出目录与 `--extra-arg` 都在 `--` 之后交给脚本。

## 硬契约：Cycles 异构无闪跳

```bash
node tools/blender-farm/cli.mjs validate-contract --config films/<名字>/farm/contract.json --json
```

`contract.json` 是契约对象本身，或带 `contract` 段的对象（方便和场景脚本的其他设置放一个文件）：

```json
{ "adaptiveSampling": false, "localDenoise": false, "exrFormat": "OPEN_EXR_MULTILAYER",
  "colorDepth": 16, "exrCodec": "ZIP", "denoisingPasses": true, "seed": 42, "useAnimatedSeed": true }
```

| 字段 | 必须 | 对应的 Blender 5.2 设置 | 为什么 |
|---|---|---|---|
| `adaptiveSampling` | `false` | `scene.cycles.use_adaptive_sampling = False` | 各机按噪声自适应停采样，同一帧采样数不同，接缝两侧噪声结构就对不上 |
| `localDenoise` | `false` | `scene.cycles.use_denoising = False`（工作节点上） | OptiX / HIP-RT 各自的降噪器结果不同，必须把原始多层 EXR 送回统一 GPU OIDN |
| `exrFormat` | `'OPEN_EXR_MULTILAYER'` | `scene.render.image_settings.media_type = 'MULTI_LAYER_IMAGE'`、`file_format = 'OPEN_EXR_MULTILAYER'` | 单层 EXR 不带降噪辅助层，统一 OIDN 没有 Albedo / Normal 可用 |
| `colorDepth` | `16` | `image_settings.color_depth = '16'` | 16 位半浮点已够统一 OIDN 使用，32 位只拖慢跨机回传 |
| `exrCodec` | `'ZIP'` | `image_settings.exr_codec = 'ZIP'` | ZIP 在三个平台解码一致、读写开销低；其他编码器各机 build 支持不一 |
| `denoisingPasses` | `true` | `scene.view_layers[0].cycles.denoising_store_passes = True` | 存 Denoising Albedo / Denoising Normal 两个辅助层，统一 OIDN 靠它们做 Accurate 预过滤 |
| `seed` | 可选 | `scene.cycles.seed = 42` | 各节点要用同一张动画种子表；写了才核对（≥ 0 的整数） |
| `useAnimatedSeed` | 可选 | `scene.cycles.use_animated_seed = True` | 逐帧换种子，跨端噪声去相关；写了才核对（必须 `true`） |

前六项缺一不可。任何一项违约抛 `contract.cycles-heterogeneous`，退出码 4，`data.violations` 列出全部违约项（`field` / `expected` / `received` / `why`）——**违约时不要开渲**。校验的是你登记的设置，不是场景文件本身：把场景脚本实际写入的值导出成这个 JSON 再校验，别手抄。

## 回收与接缝核验：`check-seams`

```bash
# 没有 Blender：读清单里的 preview PNG（8 位预览）算指标
node tools/blender-farm/cli.mjs check-seams --frames-dir films/<名字>/out/farm --manifest films/<名字>/out/farm/manifest.json --json
# 有 Blender 5.2.3：先统一 GPU OIDN 降噪（写 denoised/<帧>.exr + PNG 预览），再核验
node tools/blender-farm/cli.mjs check-seams --frames-dir films/<名字>/out/farm --manifest films/<名字>/out/farm/manifest.json --blender /opt/blender/blender
# 只评判已有报告（换阈值复核时用，不重算）
node tools/blender-farm/cli.mjs check-seams --frames-dir films/<名字>/out/farm --report films/<名字>/out/farm/seam-report.json --evaluate
```

| 选项 | 作用 |
|---|---|
| `--frames-dir <目录>` | 回收目录：报告默认写到这里（`seam-report.json`），用 Blender 时也是 `--out-dir` |
| `--manifest <清单.json>` | 帧清单（下节）；相对路径以清单所在目录为基，建议把清单放进 `--frames-dir` |
| `--report <json>` | 接缝报告写到哪；默认 `<frames-dir>/seam-report.json` |
| `--evaluate` | 不重新计算，只评判 `--report` 指向的已有报告 |
| `--blender <路径>` | Blender 5.2.3 可执行文件（或 PATH 里的名字）；不给时看 `BEIMING_BLENDER`，再没有就走纯 Node。版本锁见 [tools/env/spec.json](../env/spec.json) |
| `--view-transform <名>` `--look <名>` `--exposure <档>` | PNG 预览的视图变换、look 与曝光，默认 `AgX` / `None` / `0`（只影响预览与据此算的指标，降噪 EXR 保持线性） |
| `--max-seam-ratio <倍>` `--max-ge15-delta <百分点>` | 闪跳阈值，默认 `2.5` / `0.5`（见下） |
| `--timeout <毫秒>` | Blender 的超时，`0` 为不限；超时退出 124（`timeout.denoise`） |

### 帧清单 `manifest.json`

回收时按分片登记，`schemaVersion` 只认 `1`；路径相对清单所在目录（或绝对路径）。`frames` 里**每个帧号只登记最终采用的那一份**（重复帧号退出 2），重叠校准的双节点渲染另放 `overlap` 段：

```json
{ "schemaVersion": 1,
  "frames":  [ { "frame": 0, "nodeId": "node-a", "backend": "OPTIX",  "file": "raw/f0000.exr", "preview": "denoised/f0000.png" } ],
  "overlap": [ { "frame": 11, "renders": [ { "nodeId": "node-a", "backend": "OPTIX",  "file": "raw/node-a/f0011.exr", "preview": "denoised/overlap/node-a/f0011.png" },
                                           { "nodeId": "node-b", "backend": "HIP-RT", "file": "raw/node-b/f0011.exr", "preview": "denoised/overlap/node-b/f0011.png" } ] } ] }
```

`preview` 是 8 位非隔行 PNG：纯 Node 路径必须有（缺了退出 3，`env.preview-missing`），用 Blender 时可以不写，由 `oidn_denoise.py` 生成到 `denoised/<帧名>.exr`、`denoised/<帧名>.png`（重叠校准帧在 `denoised/overlap/<nodeId>/`）。

### 判定口径

1. **接缝**：帧号相邻、但 `nodeId` 或 `backend` 不同的位置。帧号断开的地方不算接缝，另报缺帧。
2. **指标**（对接缝两侧的 PNG 逐像素算，每像素取 RGB 三通道绝对差的平均，0–255）：`meanAbs`、`p999`（99.9 分位，次序统计量）、`ge15Pct`（差 ≥ 15 的像素占比）、`le2Pct`（差 ≤ 2 的占比）、`mse`、`psnrDb`。
3. **邻域基准**：接缝两侧各取至多 4 对「同一节点、同一后端」的相邻帧（从 f-1→f 与 f+1→f+2 起算），取它们 `meanAbs` 与 `ge15Pct` 的中位数 `neighborMedian`、`ge15Baseline`。
4. **闪跳**：`seamRatio = meanAbs / neighborMedian > max-seam-ratio` **且** `ge15Delta = ge15Pct − ge15Baseline > max-ge15-delta` 才判 `fail`；只超跳变比、ge15 没超（整幅亮度偏移一类）记 `pass` 并标 `ratioOnly: true` 提醒人看。旁边没有同节点相邻帧、或基准为 0 时记 `inconclusive`，**不算通过**（每片至少 3 帧，或规划时留 `--overlap` 校准帧）。
5. **同帧 PSNR**：`overlap` 段里同一帧的多份渲染两两算 `psnrDb`、`ge15Pct`、`le2Pct`（E4 实测那个 62 dB）。

`--json` 的 `data` 就是整份报告：`{ report, schemaVersion, ok, source: "node" | "blender" | "evaluated", thresholds, frames, seams[], overlap[], missingFrames[], summary, errors[], denoised[]? }`，`outputs` 里给出报告路径与 sha256。纯 Node 与 Blender 两条路算出的指标、接缝位置、基准与判定是同一口径（`plan.mjs` 的 `seamMetrics` / `judgeSeam` 与 `oidn_denoise.py` 的 `seam_metrics` / `judge_seam` 逐项对测）。

### 统一降噪脚本 `oidn_denoise.py`

`check-seams --blender` 实际执行的是：

```bash
blender -b --factory-startup --python-exit-code 1 --python tools/blender-farm/oidn_denoise.py -- \
  --manifest <清单.json> --out-dir <目录> --seam-report <json> [--view-transform AgX] [--look None] [--exposure 0.0] [--max-seam-ratio 2.5] [--max-ge15-delta 0.5] [--skip-denoise] [--skip-seams]
```

在 Blender 5.2 里新建 `CompositorNodeTree` 挂到 `scene.compositing_node_group`，`CompositorNodeImage`（Combined → Image、Denoising Albedo → Albedo、Denoising Normal → Normal）→ `CompositorNodeDenoise` → Group Output。Denoise 节点的 HDR / Prefilter / Quality 在 5.2 里是**输入插口**而不是节点属性（菜单值首字母大写）：`den.inputs["HDR"].default_value = True`、`den.inputs["Prefilter"].default_value = "Accurate"`、`den.inputs["Quality"].default_value = "Follow Scene"`，再由 `scene.render.compositor_denoise_final_quality = "HIGH"` 定质量、`compositor_denoise_device = "GPU"` 与 `compositor_device = "GPU"` 定设备；旧版的属性写法（`den.hdr`、`den.prefilter = "ACCURATE"`）仍兼容。写单层 EXR / PNG 前先把 `image_settings.media_type` 切回 `"IMAGE"`（5.x 的输出先分 media_type）。实际走了哪条路写进报告的 `denoiseOptions`（`input` / `property`）。画幅优先取 `ima.size`，但 Blender 5.2 懒加载多层 EXR，`bpy.data.images.load` 之后它还是 `[0, 0]`，直接交给 `resolution_x / y` 会被 Blender 静默钳成 4×4（devbox 真机上 8 帧全是这样，`ge15Pct` 81.25 只是 13/16 个像素的差）；所以 `ima.size` 不是正数时改读文件头的 `dataWindow`（`read_exr_size`：纯 Python 读 OpenEXR 魔数与属性，不依赖 OpenEXR 库），还读不到就抛 `RuntimeError("无法从 EXR 读取有效画幅")` 让这一帧进 `errors`，绝不静默出 4×4。逐帧写 16-bit ZIP 单层 EXR 与带视图变换的 PNG 预览。单帧失败记进 `errors` 继续，最后整体按失败退出。不在 Blender 里直接用 `python3` 跑时退出 3 并提示改用纯 Node 的 `check-seams`。

## 退出码与错误码

| 退出码 | 什么时候 | 错误码 |
|---|---|---|
| 0 | 成功 | — |
| 1 | Blender 降噪失败（单帧报错或脚本异常） | `failure.denoise` |
| 2 | 用法错误：帧区间、节点清单、契约文件、帧清单、参数 | `usage.bad-frames` `usage.bad-overlap` `usage.bad-fleet` `usage.bad-weight` `usage.no-nodes` `usage.bad-out-dir` `usage.bad-guard` `usage.bad-contract` `usage.bad-manifest` `usage.bad-seam-report` `usage.missing-value` `usage.unknown-option` … |
| 3 | 缺环境：找不到或起不了 Blender、Blender 判定缺输入、缺 PNG 预览 | `env.blender-missing` `env.blender-input` `env.preview-missing` `env.preview-unreadable` |
| 4 | 契约不通过：硬契约违约、跨端接缝闪跳、缺帧、接缝算不出基准 | `contract.cycles-heterogeneous` `contract.seam-flicker` `contract.frames-missing` `contract.seam-inconclusive` |
| 5 | 启用节点全部在忙 | `busy.fleet-empty`（单个节点判忙是 `busy.node` 警告） |
| 124 | Blender 降噪超时 | `timeout.denoise` |
| 130 / 143 | 收到 SIGINT / SIGTERM | — |

警告（`busy.node`、`env.guard`、`failure.denoise` 的逐帧失败）在 `--json` 里也走 stderr，信封的 `warnings[]` 同步列出。

## 边界与常见坑

- **清单进仓库就是事故**：主机名、账号、盘符、密码只放仓库外；`plan --json` 的 `command` 里带节点上的路径，别把输出贴进文档。
- **开了自适应采样或本地降噪**：跨端接缝必然对不上，`validate-contract` 退出 4 时不要开渲；`seed` / `useAnimatedSeed` 建议写全，写了才核对。
- **`--extra-arg --samples 256` 会报 `usage.missing-value`**：以 `-` 开头的值要写成 `--extra-arg=--samples`。
- **`inconclusive` 不是通过**：每片至少 3 帧（接缝两侧各有同节点相邻帧才算得出基准），或规划时留 `--overlap`。
- **Windows 用 `-EncodedCommand`**：命令里没有 `-NonInteractive`，脚本是 UTF-16LE；要改脚本内容时改 `buildRemoteBlenderCommand` 的 `script` 再重新编码，不要手拼 Base64。
- **门禁在控制机本地跑**：它不自己 ssh 到节点，要查远端 GPU 就把 ssh 调用封进仓库外的脚本里，清单只写脚本路径；`nvidia-smi` 自己在 GPU 忙时也退出 0，阈值判断要在脚本里做。
- **降噪只认多层 EXR 的三个通道**：Combined、Denoising Albedo、Denoising Normal 缺一个就报错并点名缺哪个插口；回收时不要在工作节点上转格式。
- Blender 5.2 把合成器节点的选项改成输入插口是 silent 的坑：`den.hdr`、`den.prefilter` 这类旧写法直接 `AttributeError`；本仓库的 `set_denoise_options` 两种都认，并把走的路写进报告的 `denoiseOptions`。同一个 5.2 还懒加载多层 EXR：`ima.size` 是 `[0, 0]`，不报错、只是把画幅静默钳成 4×4，所以画幅要先看 `ima.size`、不是正数就读 EXR 头的 `dataWindow`，读不到就让这一帧失败。整套真机验收（真实 E4 EXR 降噪 + 接缝核验）在修掉这两处后待重跑；本仓库的沙盒测试用假的 `bpy` 覆盖了插口路径、旧版属性路径、`media_type` 切换与手写 EXR 头的画幅读取（含坏头必抛错），第一次上别的 Blender 版本时先看报告里的 `denoiseOptions`、每帧的 `width` / `height` 与 `blender` 版本号。
- 与路线 D 的关系：这里是 [routes/d-pathtrace/README.md](../../routes/d-pathtrace/README.md) 的跨机生产编排，不改路线 D 的渲染与画面口径。

## 同构流式极速模式（Streaming Homogeneous OptiX Profile）与 7 类负样本门禁

在保持既有 Path-D 异构联渲（`--profile heterogeneous`，默认）100% 向后兼容的基础上，新增三个轻量化模块：

- **`stream-profile.mjs`**：固化 Blender 5.2 同构极速默认值（`exrCodec: 'HTJ2K'` 16-bit 无损、`persistentData: true`、`singleContextGpuOidn: true`、`ocioFloat32: true`、`ditherIntensity: 0.0`、`volumeBiased: false`、`useLightTree: true`、`denoiser: 'OIDN'` `HIGH/ACCURATE`）；同构后端池自动将 `overlap` 归零；`validateStreamProfile` 默认 fail-closed 拦截 `DWAA`/`DWAB`、第二 CUDA 上下文、8-bit LUT 中转、`dither > 0`、无贴图纯程序化场景开启 `useTextureCache`、`volumeBiased: true`、`useLightTree: false` 与单帧 `OPTIX` 降噪。CLI 支持 `--profile streaming`：
  ```bash
  node tools/blender-farm/cli.mjs plan --from 0 --to 192 --fleet blender-farm.json --profile streaming --json
  node tools/blender-farm/cli.mjs validate-contract --config stream-contract.json --profile streaming --json
  ```
- **`stream_pipeline.py`**：纯 Python 标准库解析 OpenEXR 文件头（校验 magic、`dataWindow`、无损压缩与 `chlist`，硬禁 `DWAA`/`DWAB`），经 `PyOpenColorIO` float32（`dither_intensity=0.0`，无 8-bit 回退）按帧号有序流式推入 `ffmpeg`（`h264_nvenc` / `libx264` 回退），原子写盘并记录精确 `tail_latency_sec = t_final_mp4 - t_last_render_frame_done`；子进程中途非 0 退出立即清理临时产物并抛 `PipelineError`。
- **`negative-gates.mjs`**：提供 7 类 Fail-Closed 校验门禁（`missing_artifact_or_frame`、`all_tests_skipped_or_zero_samples`、`missing_runtime_or_gpu`、`stale_residue`、`reference_only_missing_must_pass`、`corrupt_or_illegal_exr`、`mid_run_nonzero_exit`），兼容 Windows 句柄释放与 `realpath` symlink 防逃逸校验。

运行新增单测与 7 类负样本测试：

```bash
node --test tools/blender-farm/test/*.test.mjs
```
