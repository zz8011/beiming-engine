# 导演法则 · 动态与运镜（motion）

> **法则 ID**：`beiming.law.motion@v1`　**状态**：现行　**许可**：MIT（开源中立）
> **管什么**：镜头内的运动与运镜、跨镜节奏、帧率一致性、防止"画面静止塌缩"。
> **不管什么**：方向与签字流程见 `beiming.law.direction@v1`；角色关节与接触物理见 `beiming.law.performance@v1`；审片分工见 `beiming.law.screening@v1`。
> **上游引用**：运镜技法条目按稳定 ID `MT-01` 至 `MT-25` 引用，本文只写 ID 不复制上游正文；条目含义以上游为准，上游改版时只更新引用，不在这里改写。

## 0. 约定

- 数值门槛的默认值只在对应门禁代码里定义一次（`core/verify/optical-flow-gate.mjs`、`packages/aesthetic-gates/motion-av-gate.mjs`）；本文括注的数字仅便于阅读，与代码不一致时一律以代码为准。
- 作品需要偏离默认值时，在方向文档与镜头备注里写明，`--delivery-mode review` 下由人类导演签字；不得悄悄放宽。

## 1. 运镜法则

**M1.1 每次运动都要有动机。** 推、拉、摇、移、升降、环绕，每一次都能回答"观众此刻为什么需要看到这个变化"。
- 判据：镜头备注写明运动动机（揭示信息、建立空间、制造压力、释放压力之一）；回答不出的运动改为固定机位。
- 症状：镜头一直在飘，却没有任何信息因此被揭示。

**M1.2 镜头节奏四拍。** 一个有运动的镜头应当有四个可辨认的拍点：停留、加速、落幅、稳定。四拍齐才成立。
- 判据：镜头备注或时间线标记里能指出这四拍各自占的帧数；落幅必须落在明确的构图上，而不是在运动中被切断。
- 症状：运动从头到尾匀速，或在速度最高点被硬切。

**M1.3 速度感来自近地参照。** 想要"快"，先给近景或近地面的参照物流速，而不是单纯加快主体运动。
- 判据：快速镜头的画面里存在至少一个近距参照层，其像素位移显著高于主体。

**M1.4 技法编号引用。** 具体运镜技法按 `MT-01` 至 `MT-25` 引用；镜头备注写"MT-xx + 本片落点"，不粘贴上游正文。
- 判据：备注中出现的 `MT-` 编号落在 01 至 25 之内；超出范围的编号视为无效引用。

## 2. 防静止塌缩

**M2.1 真像素光流下限。** 一个标称"有运动"的镜头，其有效时长内的**真实像素光流**必须高于下限；光流只认真实像素帧，帧节拍检查（M3.2）与之互不替代。
- 判据：`core/verify/optical-flow-gate.mjs` 的 `evaluateOpticalFlowMotionGate`（至少 2 帧真实像素，块匹配加全局仿射残差）。默认阈值 `DEFAULT_OPTICAL_FLOW_THRESHOLDS`：`minFlowPx` 0.75、`minActiveRatio` 0.08、`minNonAffineResidual` 0.35。
- 失败码：平均光流不足 `OPTICAL_FLOW_STATIC_COLLAPSE`；活跃占比不足 `OPTICAL_FLOW_LOW_ACTIVE_RATIO`；整体仿射式推拉（Ken Burns）`OPTICAL_FLOW_KEN_BURNS_COLLAPSE`。刻意静止须 `allowStaticSlate: true` 并写 `staticSlateReason`。
- 判据（缺工具）：环境不可用判 `OPTICAL_FLOW_ENV_UNAVAILABLE`（fail-closed），报告标 `UNVERIFIED`，**不得**静默降级为通过；`advisoryScore` 只作参考，试图覆盖硬闸判 `OPTICAL_FLOW_ADVISORY_OVERRIDE_FORBIDDEN`（见 `beiming.law.screening@v1`）。
- 症状：成片看起来像 PPT；参数曲线在变，画面没变。

**M2.2 慢不等于停。** 刻意的静止镜头必须在备注里声明为"静止镜头"，并在光流硬闸里显式放行（`allowStaticSlate: true` 加 `staticSlateReason`），`--delivery-mode review` 下另由人类导演签字；未声明的静止一律按塌缩处理。
- 症状：本应缓慢推进的镜头因取整或重复帧，实际有一半时间是冻结的。

**M2.3 快摇不许单帧跳。** 快速摇移时，相邻帧的投影位移不得超过允许的单帧跃迁上限，否则观众看到的是"跳"而不是"摇"。
- 判据：`detectCadenceMismatch` 的 `maxProjectedLeapPx`（默认 80），任一帧 `screenJumpPx` 超限即判 `E_PROJECTED_LEAP`；确需超出时改为硬切，不要硬摇。

## 3. 帧率一致性

**M3.1 一部片一个主帧率。** 主帧率（例如 24 或 60）在方向文档里锁定一次，所有镜头、预演、导出都按它。
- 判据：任何镜头的源帧率与主帧率不一致时，必须显式声明重定时方式，不得依赖播放器隐式插帧或丢帧。
- 症状：同一镜头里主体 24 帧节奏、背景 60 帧节奏，画面出现子帧率步进。

**M3.2 子帧率步进即错配。** 在 60 帧母版里用 24 帧节奏驱动运动属于有意风格时，必须全片一致并写入 Look Bible；只在个别镜头出现的步进视为错配。
- 判据：`detectCadenceMismatch` 只查帧率与节拍错配：有效帧占比 `minEffectiveRatio`（默认 0.75）低于下限判 FAIL；证据取相邻帧 `poseHash` 对或当前帧 `deltaMagnitude`，两者都不可比时判 `E_INCOMPARABLE_CADENCE_EVIDENCE`。检出窗口必须为空，或被方向文档里的声明逐条覆盖。

**M3.3 取整落整帧。** 节奏用"每拍帧数"表达，渐快与渐慢也必须落在整数帧上。
- 判据：时间线上所有切点、拍点是整数帧；换算规则只用 `core/kernel/time.mjs`，不在镜头里再手写一套。

## 4. 双时钟与跨镜节奏

**M4.1 双时钟。** 每个镜头同时带两条时钟：片内的**时间线时钟**，和素材侧的**共享时钟**。二者通过 `beiming.cut` 扩展对齐：`sourceStart`、`sourceTotal`、`grainStart`、`sharedClockId`、`cutMode`。
- 判据：这些字段只经 `core/kernel/otio-spine.mjs` 的校验函数写入与读取；该校验只管字段形态与区间：`sourceStart`、`grainStart` 为非负整数，`sourceTotal` 为正整数，`sourceStart + 时长 <= sourceTotal`，`sharedClockId` 为合法的非保留标识，`cutMode` 只能是 `hard` 或 `portal-occlusion`。校验失败即拒，不容许"带伤放行"。
- 症状：硬切处素材重复一帧或丢一帧；颗粒纹理在切点跳变。

**M4.2 同一共享时钟的镜头必须连续推进。** 引用同一 `sharedClockId` 的相邻镜头，素材读指针不得倒退或重叠。
- 判据：同一时钟下，后一镜 `sourceStart` 不小于前一镜 `sourceStart + 时长`，除非镜头备注声明"回放"。`otio-spine` 不校验这一单调性，目前没有自动门禁，由审片人工核对。

**M4.3 跨镜节奏是整体的。** 镜头的平均长度、长短交替、运动镜头与静止镜头的比例，按整片来设计，不逐镜独立决定。
- 判据：方向文档给出整片节奏曲线（至少标出开场、爬升、峰值、收束四个区段的目标镜头长度范围）；成片统计与曲线的偏差需要在备注里解释。
- 症状：每个镜头单看都对，连起来节奏平铺直叙。

**M4.4 声画节奏互不遮蔽。** 运动峰值与声音重音错开或精确咬合，不能"差一点"。
- 判据：声音事件按 id 引用画面事件，咬合偏差以帧为单位给出；音频时长实测，不估算。

## 5. 不可破的底线

**Invariant M**
1. 没有被证实的运动，就当作没有运动。
2. 工具不可用就写 `UNVERIFIED`，不写通过。
3. 帧率、时钟、切点三件事只有一个权威来源；发现第二份，删掉它。

## 6. 与门禁的对应

| 条目 | 门禁或模块 | 失败代码 |
|---|---|---|
| M2.1 | `evaluateOpticalFlowMotionGate`（`core/verify/optical-flow-gate.mjs`） | `OPTICAL_FLOW_*` |
| M2.3 / M3.2 | `detectCadenceMismatch`（`packages/aesthetic-gates/motion-av-gate.mjs`） | `E_PROJECTED_LEAP`、`E_INCOMPARABLE_CADENCE_EVIDENCE` |
| M3.3 / M4.1 | `core/kernel/otio-spine.mjs` | `INVALID_OTIO_SPINE_RANGE`、`INVALID_OTIO_SPINE_METADATA` |
| M4.2 | 无自动门禁（人工审片） | - |
| 动作轨迹回归 | `compareTracks` | `E_TRACK_REGRESSION` |

范例索引见 `routes/directing/exemplars.catalog.json`（`law_id = beiming.law.motion@v1`）。
