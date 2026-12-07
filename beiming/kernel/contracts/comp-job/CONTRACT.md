# 合成编码作业（comp-job）

版本：0.1.0

## 1. 范围

管：

- 独立合成编码工作进程的纯 JSON 作业清单 `comp-job/0.1` 的结构与语义不变量。
- 输入产物的标准逻辑引用 `ArtifactRef`（内容寻址 `cas://sha256/<64hex>` 或本地文件 `file://...`）。
- 双轨编码档位（`deliveryTier`）与编码族（`encoder.family`）的母版围栏。
- 亲和分组（`locality`）与跨亲和域上行传输字节上限的声明口径。

不管：

- 帧源渲染与画面像素生成：见帧源接口契约（F）。
- 片子描述与锁文件各自内部条文：分别见 `film/3.0` 与 `lock/1.0` 契约。
- 作业队列调度与分布式节点发现：见调度器与运行时文档。

## 2. 术语

| 词 | 含义 |
|---|---|
| 合成作业 | 交给独立合成编码工作进程（`beiming/comp/worker.mjs`）执行的一次纯 JSON 清单描述。 |
| ArtifactRef | 输入产物的标准逻辑引用，至少含 `uri` 与 `bytes`，可附 `mime`、`localityGroup`、`localPath`、`sha256`、`name`。 |
| 交付档位 | `deliveryTier`，区分母版（`master`）与非母版代理/预览/社交分发（`preview`、`proxy`、`social`）。 |
| 编码族 | `encoder.family`，标识编码器类别；母版白名单与代理编码族严格隔离。 |
| 亲和分组 | `locality.group`，标识输入产物所在的局域存储/主机亲和域，防止大体积中间产物意外跨广域网拉取。 |

## 3. 结构

合成编码作业的任何一层不得出现本节与结构定义未列出的键（顶层允许 `ext`）。

### 3.1 顶层对象 `comp-job/0.1`

| 字段 | 类型 | 必填 | 值域 | 说明 |
|---|---|---|---|---|
| `format` | 字符串 | 是 | `comp-job/0.1` | 格式标识 |
| `jobId` | 字符串 | 否 | 非空字符串 | 调用方追踪标识 |
| `deliveryTier` | 字符串 | 是 | `master`、`preview`、`proxy`、`social` | 交付档位 |
| `encoder` | 对象 | 是 | 见 3.2 | 编码配置 |
| `locality` | 对象 | 是 | 见 3.3 | 亲和分组与跨广域网传输预算 |
| `inputs` | 对象 | 是 | 见 3.4 | 片子、事件、锁、帧序列、色彩与音轨输入 |
| `output` | 对象 | 是 | 见 3.5 | 交付输出目录与可选本地 CAS 根目录 |
| `timeoutMs` | 整数 | 否 | `>= 1000` | 单作业超时上限（毫秒） |
| `ext` | 对象 | 否 | 键带点分前缀 | 私有扩展 |

### 3.2 `encoder`

| 字段 | 类型 | 必填 | 值域 | 说明 |
|---|---|---|---|---|
| `family` | 字符串 | 是 | 小写字母/数字/连字符 | 编码族；母版白名单为 `ffmpeg-cpu`、`nvenc-verified`、`amf-verified`、`videotoolbox-verified`，代理族为 `vpu-proxy` |
| `hwEncoder` | 字符串 | 否 | 非空字符串 | 可选硬件编码器名（母版 `ffmpeg-cpu` 禁用） |
| `preset` | 字符串 | 否 | 非空字符串 | 可选编码预设名 |

### 3.3 `locality`

| 字段 | 类型 | 必填 | 值域 | 说明 |
|---|---|---|---|---|
| `group` | 字符串 | 是 | 非空字符串 | 输入产物所在亲和域标识 |
| `hardAffinity` | 布尔值 | 否 | 默认 `true` | 为 `true` 时跨亲和域超预算直接拒收 |
| `maxWanBytes` | 整数 | 否 | `>= 0`，默认 `536870912`（512 MiB） | 允许跨亲和域拉取的输入总字节上限 |

### 3.4 `inputs` 与 `ArtifactRef`

`ArtifactRef` 必填 `uri`（`cas://sha256/<64hex>` 或 `file://...`）与 `bytes`（非负整数），可选 `mime`、`localityGroup`、`localPath`、`sha256`、`name`。

`inputs` 包含 `film`（`film/3.0`）、`lock`（`ArtifactRef` 或 `lock/1.0`）、`frames`（按 `shotId` 索引的帧序列与 `ArtifactRef[]`），以及可选的 `events`（`events/0.1`）、`view`（`lut`、`shaper`、`chainDir`、`chainArtifacts`）、`tracks`、`bed`。

### 3.5 `output`

| 字段 | 类型 | 必填 | 值域 | 说明 |
|---|---|---|---|---|
| `outDir` | 字符串 | 是 | 非空字符串 | 交付六件套输出目录 |
| `casRoot` | 字符串 | 否 | 非空字符串 | 本地 CAS 根目录，用于零拷贝解析 `cas://sha256/<64hex>` |

## 4. 不变量

| 编号 | 条文 | 怎么查 | 反例文件 |
|---|---|---|---|
| CJ1 | `deliveryTier` 为 `master` 时，`encoder.family` 必须在母版白名单内；非母版档位只收已登记编码族（含 `vpu-proxy`）。 | 按 `deliveryTier` 核对 `encoder.family` 所属集合 | `CJ1-master-vpu-proxy.json`、`CJ1-master-unknown-family.json` |
| CJ2 | `deliveryTier` 为 `master` 且 `encoder.family` 为 `ffmpeg-cpu` 时，不得声明 `encoder.hwEncoder`。 | 检查该组合下 `encoder.hwEncoder` 未出现 | `CJ2-master-cpu-hwencoder.json` |
| CJ3 | `inputs.frames` 必须与 `inputs.film.shots` 的镜头集合一一对应（不得缺漏或含未声明额外键）；若镜头条目含 `artifacts`，其长度必须等于 `shot.out - shot.in`。 | 逐镜头比对 `inputs.frames` 键集合与帧数 | `CJ3-frame-count-mismatch.json`、`CJ3-extra-frame-shot.json` |
| CJ4 | 任意 `ArtifactRef` 当 `uri` 为 `cas://sha256/<64hex>` 且同时含 `sha256` 字段时，两者摘要必须逐字符一致。 | 遍历全部 `ArtifactRef` 核对摘要一致 | `CJ4-cas-sha256-mismatch.json` |
| CJ5 | `inputs.frames` 中每个镜头条目必须提供 `pattern` 或非空 `artifacts` 至少其一。 | 逐镜头核对存在 `pattern` 或非空 `artifacts` | `CJ5-shot-without-source.json` |

## 5. 口径

- **母版围栏**：运行时当 `deliveryTier === 'master'` 且 `encoder.family` 为 `'vpu-proxy'` 或未列入母版白名单时，必须在启动 FFmpeg 之前 fail-closed 抛出 `contract.proxy-profile-forbidden-for-master`（退出码 `4`）。既有母版终渲默认 `ffmpeg-cpu`（`libx264`）以保持逐位可复现。
- **亲和门禁**：执行器声明 `workerLocalityGroup` 与输入产物亲和域不一致时，累计全部跨亲和域输入产物的 `bytes`。当 `locality.hardAffinity !== false` 且跨亲和域字节数超过 `locality.maxWanBytes ?? 536870912` 时，必须在启动 FFmpeg 之前 fail-closed 抛出 `contract.locality-wan-budget-exceeded`（退出码 `4`）。同亲和域下零额外拷贝直接执行。
- **零拷贝解析**：本地阶段按 `localPath` → `file://` → `casRoot` 解析 `ArtifactRef`，校验文件存在、字节数与声明 `bytes` 相等，以及声明的 SHA-256（含 `cas://sha256/<64hex>`）匹配。

## 6. 待定

- 远端对象存储协议（如 `s3://`）与拉取限速策略将在后续多节点阶段补充。

## 7. 变更记录

- `0.1.0`：初版，定义 `comp-job/0.1`、双轨编码围栏与亲和预算门禁。
