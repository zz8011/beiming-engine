# 导演法则 · 审片（screening）

> **法则 ID**：`beiming.law.screening@v1`　**状态**：现行　**许可**：MIT（开源中立）
> **管什么**：谁来审、审什么、谁说了算——**双栏三层审片**，以及硬门禁无法判定时怎么写。
> **不管什么**：方向与三阶段拍板的内容见 `beiming.law.direction@v1`；各类物理判据的参数见 `beiming.law.motion@v1` 与 `beiming.law.performance@v1`。
> **对齐的实现**：`packages/aesthetic-gates/motion-av-gate.mjs`、`packages/aesthetic-gates/rehearsal-gate.mjs`、`core/verify/delivery-audit.mjs`、`core/api/shot-preview.mjs`、`packages/audio/sfx-provenance-gate.mjs`。

## 0. 双栏三层

| 栏 | 层 | 名称 | 谁做 | 能做什么 | 不能做什么 |
|---|---|---|---|---|---|
| 硬栏 | 上限层 | Upper Human Sign-Off（人类导演签字） | 人类导演 | 最终放行、否决、豁免 | 不能豁免下限层的物理失败而不留记录 |
| 软栏 | 中间层 | Advisory VLM Pruning（顾问式视觉模型剪枝） | VLM 或奖励模型 | 在候选里淘汰有穿帮的 Top-K | 不能寻优、不能覆盖硬门禁、不能给总分 |
| 硬栏 | 下限层 | Hard 0-LLM Physical Gates（零模型物理硬门禁） | 确定性程序 | 判定物理与规格是否达标 | 不能判定"好看" |

**Invariant S**
1. 上限层只能由人类担任；模型的意见永远是"参考"，不是"签字"。
2. 软栏只做**去穿帮的淘汰**，不做**挑最好**的优化。
3. 下限层不含任何模型调用；它的结论不被上两层改写。

## 1. 上限层：人类导演签字

**S1.1 三道拍板各有记录。** 方向锁定、风格帧与旁白门、镜头预演与剪辑精修，每道各一份带日期的签字记录（见 `beiming.law.direction@v1` 第 3 节）。
- 判据：缺任一记录，门禁总评不得为放行。

**S1.2 豁免必须留痕。** 人类导演豁免某条硬门禁时，记录豁免的条目、理由、日期与范围；豁免只对该次产物有效，不自动沿用到下一版。

## 2. 软栏：顾问式 VLM 剪枝

**S2.1 只淘汰，不寻优。** 模型只用来在一批候选中**淘汰**明显穿帮者（Top-K 去穿帮），留下的候选交人类挑选；不用模型选"最优"。
- 症状：让模型打分取最高分，结果所有候选趋同、风格塌向模型偏好。

**S2.2 绝不覆盖硬闸。** 模型说"看起来没问题"，不能让硬门禁的 FAIL 变成通过。
- 判据：总评以硬门禁结果为准；报告里 `final_verdict` 为 `KEEP` 的前提是所有动态检查没有 FAIL 或 `UNVERIFIED`（见 `evaluateAvReviewGate`）。

**S2.3 绝不拼合总分。** 不得把模型分与物理指标加权成一个总分；两类证据分栏陈列、各自给结论。
- 症状：高美感分掩盖低物理分，反之亦然，没人说得清为什么过或不过。

**S2.4 审片模型路由必须声明。** 所用审片模型与它能看到的模态（动态视频还是只有静帧）要事先声明；模型缺失、被换成未声明的模型、只拿到静帧，一律降级为 `UNVERIFIED`，门保持 open。
- 判据：`resolveReviewerModelRouting`，降级时报告自称的结论被忽略。

## 3. 下限层：零模型物理硬门禁

**S3.1 光流。** 标称有运动的镜头，真实像素光流不低于下限（见 `beiming.law.motion@v1` 第 2 节）。

**S3.2 真音效，禁假噪波。** 声音事件使用有溯源的真实音效；用随机噪声或白噪声冒充音效，判失败。
- 判据：`packages/audio/sfx-provenance-gate.mjs` 的真音效硬闸（预演里由 `evaluateRealSfxGate` 调用）。

**S3.3 响度。** 成片响度按 BS.1770 口径实测，并落在交付规格给定的范围内；实测，不估算。
- 判据：`packages/audio/bs1770.mjs` 的实测值与交付规格比对。

**S3.4 逐包时间戳。** 视频与音频的每个包的 PTS/DTS 用 BigInt 有理数逐包审计：倒退、重复、帧间隔越界、空流、非整数刻度都判失败；音视频时长按各自 time_base 精确比较。
- 判据：`auditPacketTimestamps`、`auditAvDuration`；实测入口 `probePacketTimestamps` 在缺产物、缺 ffprobe、探测半途出错时一律 fail-closed。

**S3.5 单声道相消。** 把立体声混成单声道后，音量比左右声道中较大者低过 10 dB，判失败（相位抵消）。
- 判据：`auditMonoPhase`、`auditMonoWav`、`auditWavFile`，阈值 `MONO_PHASE_MIN_DB`。

**S3.6 3D 排练。** 角色与物体表演过 `runRehearsalGate`（贴地、夹持、视线、材质、骨长、轨迹、帧签名），细则见 `beiming.law.performance@v1`。

**S3.7 交付裁决。** 汇总由 `deliveryVerdict` 给出：旧结果残留、只有参考项、空报告都不算通过；报告须与产物的戳（`artifactStamp`）对得上。

## 4. 不可判定时：UNVERIFIED，不静默降级

**S4.1 工具缺失、证据缺失、模态缺失，一律写 `UNVERIFIED`。**
- 判据：`KEEP` 在存在缺失模态或工具缺口时被禁止（`validateAvReviewGateReport`）。
- 禁止：把"没法测"改写成"N/A 通过"、把缺项悄悄从清单里删掉、用较弱的检查顶替并仍报同名结论。

**S4.2 `UNVERIFIED` 要写清缺什么。** 报告里写明缺哪个工具、哪段时间窗口、哪种模态，以及补齐它的办法。

**S4.3 `UNVERIFIED` 不阻止人类签字，但必须被看见。** 人类导演可以在知情的前提下放行，签字记录里要列出所有 `UNVERIFIED` 项。

## 5. 2 秒单镜带声预演与灰屏盲听

**S5.1 先听后看。** 阶段三每个镜头先做 **2 秒**带声预演（`DEFAULT_PREVIEW_DURATION_SEC`），再进剪辑精修；声音问题在预演里就暴露，不拖到成片。

**S5.2 320×180 灰屏盲听。** 每个镜头另出一条 **320×180** 灰屏、只有声音的单轨（`BLIND_SLATE_SIZE`），由审片人只听不看，写下"听到了什么、哪里不对"。
- 判据：盲听记录先写、再看画面；记录里的可疑窗口作为动态检查的重点区间。
- 症状：画面太好看，把声音上的穿帮盖过去了。

**S5.3 预演也走硬闸。** 预演里同样跑真音效溯源硬闸；预演产物不得当作成片交付。

**S5.4 预演编码降级要声明。** 硬件编码失败回退软编（`libx264`）时，在记录里写明，不当作无事发生。

## 6. 流程与分工一览

1. 阶段一签字 → 2. 阶段二：风格帧 + 旁白门（硬门禁先跑，软栏剪枝，人类签字）→ 3. 阶段三：每镜 2 秒预演 + 灰屏盲听 → 4. 全片硬门禁（含 `deliveryVerdict`）→ 5. 人类终签。

任一环节的硬门禁为 FAIL，流程回到最早受影响的阶段（见 `beiming.law.direction@v1` D3.3）。

范例索引见 `routes/directing/exemplars.catalog.json`（`law_id = beiming.law.screening@v1`）。
