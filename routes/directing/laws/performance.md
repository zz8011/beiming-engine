# 导演法则 · 表演（performance）

> **法则 ID**：`beiming.law.performance@v1`　**状态**：现行　**许可**：MIT（开源中立）
> **管什么**：角色与物体表演的**物理硬法则**——脚不滑、手不穿、眼不被挡、材质不游、骨头不变长。
> **不管什么**：情绪与戏剧设计属于方向（`beiming.law.direction@v1`）；运镜属于 `beiming.law.motion@v1`；谁来签字属于 `beiming.law.screening@v1`。
> **对齐的实现**：`packages/aesthetic-gates/rehearsal-gate.mjs`（排练门禁）与 `packages/aesthetic-gates/motion-av-gate.mjs`（骨长漂移与轨迹回归，排练门禁直接复用，不另写一份）。

## 0. 约定

- 本文每条都是**可由程序判定**的法则；程序判不了的，写进方向文档由人类导演把关，不放在这里。
- 阈值的默认值只在门禁代码里定义一次，本文引用参数名；作品要放宽，必须在镜头备注里写明并获签字。
- 输入有缺口（缺帧、缺骨长、帧号乱序）一律判 `E_INVALID_INPUT`，**不补默认值、不猜**。

## 1. 贴地防滑步

**P1.1 接地的脚不许滑。** 脚在"接地接触"期间，相对该次接触起点的总位移不得超过上限；量的是整段接触的累计位移，不是逐帧差。
- 判据：`detectFootSlide`，参数 `maxContactSlideM`（默认 0.02 米）。
- 症状：角色走路像在冰上，脚底与地面各走各的。

**P1.2 不悬空、不穿地。** 接地帧里脚离地高度与穿入深度各有上限。
- 判据：`maxLiftM`（默认 0.01）、`maxPenetrationM`（默认 0.005），地面高度由 `groundY` 给出。
- 症状：脚尖陷进地面，或整个角色在地上方漂浮。

**P1.3 帧号必须严格递增。** 乱序或重复帧会把接触起点清掉、把漂移帧当参考，从而逃过检测。
- 判据：物理分检在判定前先拒绝非严格递增的帧号，返回 `E_INVALID_INPUT`。

## 2. 有向双面夹持与腕角

**P2.1 夹持是"对着夹"。** 抓握物体的两个接触面法线必须大致相对，偏离角度不超过上限；单面接触或同向接触不算夹持。
- 判据：`detectGraspAndWrist`，参数 `maxNormalMisalignDeg`（默认 15，且不得大于 90）。

**P2.2 手与物之间既不穿也不悬。** 夹持期间接触间隙与穿入深度都要受限。
- 判据：`maxGapM`（默认 0.01）、`maxPenetrationM`（默认 0.005）；对应标记 `floating` 与 `penetration`。

**P2.3 腕角不超人体范围。** 腕关节弯折角不超过上限，避免"手腕拧成麻花"。
- 判据：`maxWristAngleDeg`（默认 60）；超出判 `E_WRIST_ANGLE`。

**P2.4 一次夹持恰好两个接触面。** 夹持样本缺面、多面或带重复 id 都是坏证据，不得靠凑数通过法线检查。
- 判据：每个夹持恰有 2 个接触面；同一帧内夹持 id 必须唯一（如左手、右手各一个），违反判 `E_INVALID_INPUT`。

## 3. 双瞳视线防遮挡

**P3.1 两只眼睛都要看得见。** 角色的双瞳不得被头发、帽檐、道具或自身几何遮挡超过允许占比；眨眼单独计量，不计入遮挡。
- 判据：`detectEyeOcclusion`，参数 `maxOccludedRatio`（默认 0.35）与 `maxBlinkRatio`（默认 0.2）。
- 症状：关键表情镜头里角色"没有眼睛"，观众读不到视线。

**P3.2 视线服务于叙事。** 看谁、看哪、何时转移视线，写进镜头备注；视线与所指对象的方向关系由方向文档裁定，门禁只负责"看得见"。

## 4. 局部材质防游泳

**P4.1 材质贴在物体上，不贴在屏幕上。** 物体运动时，贴图相对物体表面的 UV 漂移不得超过上限；超出即"材质游泳"。
- 判据：`detectTextureSwim`，参数 `maxUvDrift`（默认 0.01），至少两帧；UV 的整周期回绕视为同一位置，不算漂移。
- 症状：衣服花纹像水面一样流动。

**P4.2 只给局部材质做例外。** 确需动态材质（水、火、屏幕）时，在备注里列出具体材质名；不得对整件物体豁免。

## 5. 骨长防漂移与轨迹回归

**P5.1 刚性骨长漂移不超 1%。** 骨架里的刚性骨头长度与静止姿态相比，任何一帧的漂移不得超过 1%。
- 判据：`detectRigidBoneDrift`，参数 `maxDriftPct`（默认 1.0）；比较与尺度无关（100 对 101 与 1 对 1.01 判定一致）。
- 例外：夸张拉伸的骨头必须逐根列入 `allowedSquashStretchBones`，并在备注里说明；不允许整体豁免。
- 症状：角色手臂在动作中悄悄变长。

**P5.2 修改后轨迹不得回归。** 修动作时，已通过检查的轨迹不得变差。
- 判据：`compareTracks`，失败返回 `E_TRACK_REGRESSION`。

## 6. 帧签名

**P6.1 排练结果带逆序帧签名。** 每份排练产物用 FNV-1a 逆序帧签名固定其帧序列；乱序复用、丢帧、改几何都会改变签名。
- 判据：`fnv1aReverseFrameSignature` 与 `verifyFrameSignature`，不一致判 `E_FNV_MISMATCH`。
- 注意：摘要内不得含分隔符，防止跨帧哈希坍缩；含分隔符的输入按坏证据拒绝。

## 7. 不可破的底线

**Invariant P**
1. 物理判据由代码给出，不由模型"看起来还行"代替。
2. 缺证据不补默认、不降级；以 `E_INVALID_INPUT` 或 `UNVERIFIED` 明示。
3. 骨长与轨迹检查只有一份实现（`motion-av-gate.mjs`），排练门禁复用它。

## 8. 门禁一览

| 条目 | 函数 | 失败代码 |
|---|---|---|
| P1 | `detectFootSlide` | `E_FOOT_SLIDE` |
| P2 | `detectGraspAndWrist` | `E_GRASP_MISALIGN`、`E_WRIST_ANGLE` |
| P3 | `detectEyeOcclusion` | `E_EYE_OCCLUSION` |
| P4 | `detectTextureSwim` | `E_TEXTURE_SWIM` |
| P5 | `detectRigidBoneDrift`、`compareTracks` | `E_TRACK_REGRESSION` |
| P6 | `verifyFrameSignature` | `E_FNV_MISMATCH` |
| 总入口 | `runRehearsalGate` | 以上全部 |

范例索引见 `routes/directing/exemplars.catalog.json`（`law_id = beiming.law.performance@v1`）。
