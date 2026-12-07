# 核心光栅线的闸

这份文件在光栅求法（`engine/offscreen/` 离屏 WebGPU + TSL 宿主）全面接管离线光栅主路径之前写下。三道门各有对拍对象、精确可机算量法、零肉眼硬阈值、必测负对照和通过动作；到了验收那一天只做一件事：把机算读数填进来，对照机读闸文件 `beiming/verify/raster-gate.json` 与判定器 `beiming/verify/raster-gate.mjs` 判过或判挂。不许看了读数再回头放宽阈值。

名词：

- **核心光栅路线（`core:raster`）**：主仓自持的离屏 WebGPU 光栅宿主 `engine/offscreen/`（Node + Dawn 无头 WebGPU，Three r187 `WebGPURenderer` + TSL）。现有 17 个基础 TSL 模块位于 `engine/offscreen/tsl/`（`bloom.js`、`color.js`、`compose.js`、`debug.js`、`fog.js`、`grade.js`、`idpass.js`、`ink.js`、`kuwahara.js`、`layers.js`、`look.js`、`noise.js`、`paper.js`、`pass.js`、`plates.js`、`surface.js`、`toon.js`）。通过本文件三道门后，将 `beiming/sources/three/hosts.mjs` 中的离屏宿主升格为 `core:raster` 主宿主，同时保留 `page` 宿主兼容既有已发布作品。
- **参照后端**：同机 `WebGL2 r187` 渲染输出，或按 `docs/style-baselines/POLICY.md` §3、§6 重登记并审批的完整像素金标准清单。
- **像素哈希**：`sha256("RGB8 <宽>x<高>\n" + RGB 字节)`，只比像素，不比 PNG 压缩参数。
- **顺序无关性（`orderRuns`）**：同一镜头分别按「顺序逐帧（`sequential`）」「单帧独立（`single`）」「乱序抽帧（`shuffled`）」三种方式渲染，同一帧号的像素输出逐位一致（`0 diff`），用于排除帧间累计状态与随机种子漂移。
- **零肉眼硬阈值与零误差有限表达**：所有门禁指标均由程序从线性浮点缓冲或 sRGB 像素帧直接算出；缺失字段、缺帧/缺变体/缺用例、`null`、`undefined`、`NaN`、`Infinity` 或越域数值一律按不通过处理（fail-closed）。当两帧逐像素完全一致（`MSE == 0`，理论 `PSNR = +∞`）时，读数生成端**不得**输出裸 `Infinity`，而须先核对 `RGB8 SHA-256` 逐位一致并将 `psnrDb` 规范化为有限封顶值（如沿用 `engine/shade/r187-toon-regression.mjs` 的 `99` dB 或约定 `100` dB，均处于合法有限域内）同时保留像素哈希或 `exactMatch: true` 标记供复核，确保判定器始终拒绝任何非有限输入。

## 1. 第一道门（Gate 1）：样片画风对重登记金标准

| 栏 | 内容 |
|---|---|
| 对拍对象 | ① `engine/shade/r187-toon-regression.scene.mjs` 与 `engine/shade/r187-toon-regression.golden.json` 登记的 **4 场景共 16 变体**：`bands-rim-fill-sky`（`tint-rim-sky/{default,rest,noid-translucent,hooks}`）、`shadow-deform`（`custom/{default,rest,noid-translucent,hooks}`）、`surface-layers`（`layers/{default,rest,noid-translucent,hooks}`）、`instanced-tints`（`plain/{default,rest,noid-translucent,hooks}`）；② 重登记的 `beiming-10s` 6 关键帧（`f0`、`f40`、`f73`、`f120`、`f200`、`f239`）。**重登记前置要求**：`tools/baseline/sets.json` 须定义同时覆盖这 4 场景共 16 变体与 6 关键帧的采集集合，且 `engine/shade/r187-toon-regression.golden.json` 现仅保存 r170 的 4 张 16×12 缩略图与 16 组着色器摘要；进入 Gate 1 对拍前，必须先在 `tools/baseline/sets.json` 增补完整覆盖集合，在同一基准提交与目标 GPU 上用 `WebGL2 r187` 生成完整像素参照，并经 `node tools/baseline/golden.mjs capture` + `update`/`approve` 按 `docs/style-baselines/POLICY.md` §6 完成审批登记（记入 `tests/golden/approvals.jsonl`，像素 PNG 仅存本地缓存或 Release 附件、不入库） |
| 精确量法 | ① **同机 2× 确定性**：同一台机器独立跑至少 2 遍（`determinism.runs ≥ 2`），逐帧计算 `RGB8 SHA-256`，统计逐位不一致帧数 `determinism.diffCount`；② **4 场景共 16 变体逐项对拍**：同 GPU 上对全部 4 个单元场景的逐条登记变体 ID（0 缺项、0 重复、0 未登记 ID，共 16 条独立读数）将 `WebGPURenderer/TSL` 输出与重登记 `WebGL2 r187` 完整像素金标算 `PSNR`（dB）、`SSIM`（`[0, 1]`）与差值 `> 5/255` 像素占比（`diffGt5Pct`，单位 `%`），由判定器直接从全部 16 条变体读数归约最差值；③ **样片 6 关键帧对拍**：同 GPU 上对全部 6 关键帧 `[0, 40, 73, 120, 200, 239]`（缺任一帧即判挂）逐帧算 `PSNR`、`SSIM`、`diff > 5/255` 像素占比，并对 ID + 墨线通道提取二值边缘掩码计算 `inkMask IoU`（`[0, 1]`），由判定器直接从逐帧读数归约最差值 |
| 零肉眼硬阈值 | 对应 `raster-gate.json` `gates.gate1`：① 同机 2× 确定性：`determinism.runs ≥ 2` 且 `determinism.diffCount == 0`（`0 diff`）；② 4 场景共 16 变体：`PSNR ≥ 45 dB`、`SSIM ≥ 0.992`、`diff > 5/255 ≤ 0.2%`；③ `beiming-10s` 6 关键帧：`PSNR ≥ 42 dB`、`SSIM ≥ 0.990`、`diff > 5/255 ≤ 0.5%`、`inkMask IoU ≥ 0.95` |
| 必测负对照 | 以下 3 项须在单次验收提交中全部齐全，且每项在保持完整覆盖（含全部 16 变体与 6 关键帧）与合法有限读数的前提下均**必须判红**：① 关闭 `engine/offscreen/tsl/ink.js`（`disable-ink`）；② 关闭 `engine/offscreen/tsl/kuwahara.js`（`disable-kuwahara`）；③ 将三渲二亮暗分界 `step1` 偏移 `0.15`（`shift-step1-0.15`）。省略、缺项、多传未登记键或任一负对照未判红均直接拦下 |
| 通过动作 | 确认三渲二基础着色、墨线与水墨滤波链路在离屏 WebGPU/TSL 路径上与重登记完整像素金标准闭合，放行进入第二道门 |

## 2. 第二道门（Gate 2）：带骨骼蒙皮角色镜头

| 栏 | 内容 |
|---|---|
| 对拍对象 | 48 帧（`0..47` 完整无缺）`1920×1080 @ 24fps` 带骨骼蒙皮角色镜头（含 `SkinnedMesh` + 多层级 `Skeleton` 驱动 + 投影 + `color` / `objectId` / `depth` / `normal` 四通道） |
| 精确量法 | ① **覆盖前置核对**：逐项校验分辨率为 `1920×1080`、帧率为 `24fps`、通道覆盖齐备 `color`/`objectId`/`depth`/`normal`、帧表完整包含 `0..47` 共 48 帧无缺无重复（`frames: []` 或仅交首帧直接判挂）；② **逐帧颜色与蒙皮一致性**：与同机 `WebGL2 r187` 参照逐帧计算颜色 `PSNR`（dB）、`SSIM` 与 `diff > 5/255` 像素占比（`%`），并针对自定义 ID/深度/阴影材质漏做骨骼矩阵变形的风险，逐帧从 CPU 求值蒙皮顶点投影包络与 `objectId` 掩码算 `bbox2d IoU`，与参照缓冲算 `depth` 相对误差（`depthRelError`）与 `normal` 角度均方根误差（`normalAngleRmsDeg`，单位度 `°`），由判定器从全部 48 帧归约最差值；③ **顺序无关性**：必须同时验证 `sequential`、`single`、`shuffled` 三种运行方式并统计 `RGB8 SHA-256` 差异帧数 `orderRuns.diffCount` |
| 零肉眼硬阈值 | 对应 `raster-gate.json` `gates.gate2`：① 颜色：`PSNR ≥ 45 dB`、`SSIM ≥ 0.992`、`diff > 5/255 ≤ 0.2%`；② 蒙皮一致性：`bbox2d IoU ≥ 0.95`、`depth` 相对误差 `≤ 1e-3`、`normal` 角度 RMS `≤ 1.0°`；③ 顺序无关性：`orderRuns.modes` 齐备三态且 `orderRuns.diffCount == 0`（`0 diff`） |
| 必测负对照 | 以下 2 项须在单次验收提交中全部齐全且均**必须判红**：① 冻结骨骼在 `bind pose`（`freeze-bind-pose`）；② 让 `objectId`、`depth` 或阴影通道材质跳过骨骼蒙皮矩阵变形（`skip-skinning-aux-or-shadow`） |
| 通过动作 | 确认骨骼蒙皮角色在主色、阴影及全部辅助通道上与 CPU 求值几何严格同步且顺序无关，放行进入第三道门 |

## 3. 第三道门（Gate 3）：赤龙读深度后期链

| 栏 | 内容 |
|---|---|
| 对拍对象 | `beiming/sources/three/fire-breath/pipeline.js` 与 `beiming/sources/three/fire-breath/film.lock` 完整喷火镜头及读深度后期链对照（`hdrScene RGBA16F + depthTexture deviceZ + metric depth RGBA32F → post.ao → particle.soft → post.bloom → post.volumetric → post.grade-cl → post.lens-fx`），终图与全片语义阈值**严格锚定** `beiming/verify/raster-gate.json` |
| 精确量法 | ① **覆盖前置核对**：校验必测 6 阶段（`post.ao`、`particle.soft`、`post.bloom`、`post.volumetric`、`post.grade-cl`、`post.lens-fx`）齐全且提交的 `frames` 帧表（对应 `film.lock` 整镜帧或经登记的阶梯/关键帧表）非空、帧号为唯一非负整数；② **终图与中间缓冲逐帧对拍**：最终 sRGB 成图对照 `beiming/verify/raster-gate.json` 的 `stepping_stone_1_post_chain` 口径，逐帧算 `PSNR`（dB）、`RMSE` 与差值 `≥ 5/255` 像素占比（`diffGe5Pct`，单位 `%`）；同步逐帧量半分辨率 `post.ao` 缓冲 `RMSE`（`aoRmse`）、1/4 分辨率 `post.volumetric` 体积光束 `shaft` 缓冲 `RMSE`（`shaftRmse`）及 `hdrScene` / `hdrFx` 线性浮点缓冲相对误差（`hdrSceneRelError`、`hdrFxRelError`），由判定器归约所提交全部帧的最差值；③ **全片语义对拍**：对照 `gates-m4.json` 的 `full_shot_fire_breath` 口径，量喷焰峰值位置相对误差（`peakPositionRelError`）、焰柱长度相对误差（`plumeLengthRelError`）、辉光半径相对误差（`bloomRadiusRelError`）与火焰活力度相对误差（`fireVigorRelError`） |
| 零肉眼硬阈值 | 对应 `raster-gate.json` `gates.gate3`（严禁与 `gates-m4.json` 脱钩）：① 终图（锁死 `stepping_stone_1_post_chain`）：`PSNR ≥ 50 dB`、`RMSE ≤ 0.00316228`、`diff ≥ 5/255 ≤ 0.1%`；② 中间通道：`ao` RMSE `≤ 2e-3`、`shaft` RMSE `≤ 3e-3`、`hdrScene` 相对误差 `≤ 1%`（`0.01`）、`hdrFx` 相对误差 `≤ 1%`（`0.01`）；③ 全片语义（锁死 `full_shot_fire_breath`）：`peakPosition ≤ 3%`（`0.03`）、`plumeLength ≤ 10%`（`0.1`）、`bloomRadius ≤ 15%`（`0.15`）、`fireVigor ≤ 20%`（`0.2`） |
| 必测负对照 | 以下 7 项须在单次验收提交中全部齐全且均**必须判红**：① 逐环节消融——分别关闭 `post.ao`（`ablate-post-ao`）、`particle.soft`（`ablate-particle-soft`）、`post.bloom`（`ablate-post-bloom`）、`post.volumetric`（`ablate-post-volumetric`）、`post.grade-cl`（`ablate-post-grade-cl`）、`post.lens-fx`（`ablate-post-lens-fx`）中任意一个环节；② 零深度输入——向后期链与软粒子喂入全 `0` 的 `depthTexture`（`zero-depth-texture`） |
| 通过动作 | 三道门全部转绿且全部 12 项必测负对照均可靠判红后，允许将 `beiming/sources/three/hosts.mjs` 的离屏光栅宿主升格为 `core:raster` 主宿主（同时保留 `page` 宿主以保既有已发布作品零回归） |

## 4. 机读闸文件与防篡改校验

- **机读硬阈值表**：`beiming/verify/raster-gate.json`（格式 `beiming.verify.raster-gate/1`）完整记录上述三道门的全部数值阈值、4 场景共 16 变体 ID 清单与帧/通道/阶段覆盖要求、防篡改安全上下界（`safetyBounds`）与 12 项必测负对照清单。
- **纯函数校验与判定器**：`beiming/verify/raster-gate.mjs` 提供三个无副作用纯函数，所有外部输入在校验前均做一次性深快照（限定普通对象与普通数组，拒绝 Proxy、访问器 getter/setter、`__proto__` 键、Symbol 键、稀疏数组、循环引用与超深嵌套）：
  - `validateRasterGateConfig(cfg, m4Gates)`：校验阈值表结构完整性、4 场景共 16 变体 ID 清单、逐项防篡改安全上下界（代码内另置不可变 `HARD_BOUNDS`，严禁放宽任一阈值、删减必测负对照，或让 Gate 3 与 `beiming/verify/raster-gate.json` 脱钩）；
  - `evaluateRasterSample(gateId, sample, cfg, m4Gates)`：单样本诊断入口，校验配置与 `beiming/verify/raster-gate.json` 锚点、核对全量用例/变体/帧/通道/阶段覆盖、从逐项读数归约最差值并逐项判定；缺失字段、缺变体/缺帧、`null`/`undefined`/`NaN`/`Infinity` 或越域数值一律 fail-closed 判不通过；
  - `evaluateRasterGate(gateId, submission)`：正式接管验收入口，**恒定锁死仓内冻结的 `RASTER_GATES` 与 `DEFAULT_M4_GATES`（严禁调用方传入任何自定义阈值或自定义锚点覆盖）**，在核对主样本完整覆盖与全部指标的同时，**强制要求** `submission.negativeControls` 收齐该门全部必测负对照（缺项、省略、多余未登记键均判不通过），且每一项负对照必须以完整覆盖与合法有限读数触发真实阈值失败。
- **自测**：`node --test beiming/verify/raster-gate.test.mjs` 校验仓库现存 `raster-gate.json` 与 `engine/shade/r187-toon-regression.golden.json` 严格对齐，并覆盖三道门正例、逐项单维度超限、缺变体/空 `variants`/缺帧/缺阶段拦截、正式入口禁覆盖自定义配置与锚点、Proxy/getter/数组子类/超深对象/`__proto__`/`{ toString: 0 }` 防御、非有限/`null`/缺字段以及全部 12 项必测负对照判红与漏检拦截。

## 5. 光栅卡片移卡清单与 3 波双端并存迁移

面向光栅后期与特效链路的 20 张核心卡片（其中 6 张纯数据 0 GLSL、1 张机制退役替换、1 张场景图 JS 0 GLSL、12 张需真实移植着色器至 TSL/WGSL）及 2 张伴随卡片清点如下：

| # | 卡片 ID | 当前路径（`beiming/cards/...`） | 行数 | 类型 / 是否含 GLSL | 核心依赖与移植要点 | 风险 | 迁移波次 |
|---:|---|---|---:|---|---|---|---|
| 1 | `fx.post-state` | `time/fx-post-state/index.mjs` | 237 | 纯数据（`data`，0 GLSL） | 纯时间状态曲线，无着色器 | 极低 | 第 1 波（一致性校验） |
| 2 | `motion.sweep-body` | `motion/sweep-body/index.mjs` | 743 | 纯数据（`data`，0 GLSL） | 沿路径扫掠几何生成，纯数学 | 极低 | 第 1 波（一致性校验） |
| 3 | `motion.roll-bank` | `motion/roll-bank/index.mjs` | 651 | 纯数据（`data`，0 GLSL） | 俯仰/滚转姿态曲线，纯数学 | 极低 | 第 1 波（一致性校验） |
| 4 | `motion.swim` | `motion/swim/index.mjs` | 226 | 纯数据（`data`，0 GLSL） | 游动相位摆动，纯数学 | 极低 | 第 1 波（一致性校验） |
| 5 | `motion.impulse` | `motion/impulse/index.mjs` | 234 | 纯数据（`data`，0 GLSL） | 冲量衰减包络，纯数学 | 极低 | 第 1 波（一致性校验） |
| 6 | `time.bake` | `time/bake/index.mjs` | 289 | 纯数据（`data`，0 GLSL） | 时间曲线烘焙，纯数学 | 极低 | 第 1 波（一致性校验） |
| 7 | `three.patch` | `mechanism/three-patch/index.mjs` | 64 | 退役替换（GLSL `onBeforeCompile`） | 仅保留给 `page` 旧宿主；`core:raster` 改由 TSL Node Hook 直挂，零字符串注入 | 中 | 第 1 波（底座替换） |
| 8 | `light.emit-pool` | `lighting/emit-pool/{index.mjs,three.js}` | 137+82 | 场景图 JS（0 GLSL） | 动态池化点光，适配 `WebGPURenderer` 灯光上限与回收 | 低 | 第 1 波（分支 A） |
| 9 | `shade.px-lod` | `shading/px-lod/three.js` | 118 | 着色器移植 #1 | 屏幕像素 `fwidth` LOD 淡入淡出 → TSL `dFdx`/`dFdy` 节点 | 低 | 第 1 波（分支 A） |
| 10 | `shade.thin-line` | `shading/thin-line/three.js` | 164 | 着色器移植 #2 | 最小像素宽抗锯齿细线 → TSL 屏空间线宽扩展节点 | 低-中 | 第 1 波（分支 A） |
| 11 | `atmo.height-fog` | `atmosphere/height-fog/three.js` | 266 | 着色器移植 #3 | 原依赖 `three.patch`；改接 TSL `scene.fogNode` 解析高度雾 | 中 | 第 1 波（分支 B） |
| 12 | `particle.premult` | `particle/premult/three.js` | 181 | 着色器移植 #4 | 预乘 Alpha 混合态与粒子着色 → TSL `NodeMaterial` 与混合态锁 | 低 | 第 2 波（分支 A） |
| 13 | `particle.minpx` | `particle/minpx/three.js` | 208 | 着色器移植 #5 | 屏幕空间最小尺寸约束（点/公告牌四边形展开） | 中 | 第 2 波（分支 A） |
| 14 | `particle.soft` | `particle/soft/three.js` | 164 | 着色器移植 #6 | 读不透明 `deviceDepth` 纹理做深度软渐隐（对齐 WebGPU `[0, 1]` 深度与逆投影） | 高 | 第 2 波（分支 A） |
| 15 | `post.grade-cl` | `post/grade-cl/{three.js,comp.mjs}` | 269+449 | 着色器移植 #7 | 色差 CA + ACES 拟合 + 分离色调，对接 `engine/offscreen/tsl/grade.js` | 低-中 | 第 2 波（分支 B） |
| 16 | `post.bloom` | `post/bloom/three.js` | 193 | 着色器移植 #8 | Karis 抑噪 + 13-tap 降采样辉光，对接 `engine/offscreen/tsl/bloom.js` | 中 | 第 2 波（分支 B） |
| 17 | `post.lens-fx` | `post/lens-fx/three.js` | 316 | 着色器移植 #9 | 冲击波 UV 扭曲 + 径向模糊（核对 WebGPU UV Y 轴方向） | 中 | 第 2 波（分支 B） |
| 18 | `post.ao` | `post/ao/three.js` | 228 | 着色器移植 #10 | 半分辨率读 `depthTexture` 重建视空间法线与 HBAO/GTAO（核对 `z ∈ [0, 1]`） | 高 | 第 3 波（分支 A） |
| 19 | `post.volumetric` | `post/volumetric/three.js` | 279 | 着色器移植 #11 | 1/4 分辨率体积光束步进 + 读深度/阴影截断 + 双边上采样 | 高 | 第 3 波（分支 A） |
| 20 | `fx.breath` | `particle/fx-breath/{index.mjs,three.js}` | 972+185 | 着色器移植 #12 | 汇总 `premult`/`soft`/`minpx` 与体积吐息光柱，直连 Gate 3 赤龙总装 | 高 | 第 3 波（分支 B） |
| 伴随 1 | `post.hdr-chain` | `post/hdr-chain/three.js` | 29 | 管线胶水（0 GLSL） | 声明 RGBA16F + Depth 后期通道拓扑，扩展 `core:raster` 渲染图路由 | 低 | 第 2 波（分支 B） |
| 伴随 2 | `blur.subframe` | `mechanism/blur-subframe/index.mjs` | 427 | 多子帧累加 | 子帧时间采样累积模糊，保证与 `engine/offscreen` 累加缓冲精度一致 | 中 | 第 3 波（分支 B） |

### 3 波双端并存迁移与目录互斥约定

1. **第 1 波（底座 + Gate 1 与 Gate 2 过门 + 6 纯数据校验 + 4 低中风险卡）**：
   - 分支 A：`engine/offscreen/tsl/` 补齐骨骼蒙皮对 ID/深度/阴影通道的支持（过 Gate 1 与 Gate 2）+ `beiming/cards/{lighting/emit-pool,shading/px-lod,shading/thin-line}/`；
   - 分支 B：`beiming/sources/three/hosts.mjs` + `beiming/cards/mechanism/three-patch/`（TSL Node Hook 机制）+ `beiming/cards/atmosphere/height-fog/` + 6 张纯数据卡的 `core:raster` 兼容性回归单测。
2. **第 2 波（粒子底层 3 卡 ∥ 非深度后期 3 卡 + `post.hdr-chain`）**：
   - 分支 A：`beiming/cards/particle/{premult,minpx,soft}/`；
   - 分支 B：`beiming/cards/post/{hdr-chain,grade-cl,bloom,lens-fx}/`。
3. **第 3 波（高风险读深度后期 2 卡 ∥ 吐息总装 + `blur.subframe` + Gate 3 关门）**：
   - 分支 A：`beiming/cards/post/{ao,volumetric}/`；
   - 分支 B：`beiming/cards/particle/fx-breath/` + `beiming/cards/mechanism/blur-subframe/` + `beiming/sources/three/fire-breath/pipeline.js` 切接 `core:raster` 并跑通 Gate 3。
4. **双端并存纪律**：迁移期间每张卡均保留既有 `three.js`（确保已发布作品在 `page` 宿主上零回归），同目录新增 `raster.mjs`（并在 `card.json` 的 `livesIn` 追加 `source:core-raster`）；三道门全部通过并稳定运行后，再按独立决策归档旧路径。

## 6. 修改与签字规矩

1. 本文件、`beiming/verify/raster-gate.json` 与 `beiming/verify/raster-gate.mjs` 中的任何量法、阈值、覆盖要求、防篡改安全上下界或必测负对照，施工与排错期间严禁为放行某个实现而私自放宽。
2. 确需修改上述任一文件时，必须经红队复核并在 `beiming/verify/signoffs.json` 末尾追加签字记录（填齐 `path`、`from`、`to`、`change`、`readingsSeen`、`signer`、`review`），并在提交说明中照抄同一条变更摘要与已观测读数。在正式启用接管门前，应通过独立签字变更将本文件与 `beiming/verify/raster-gate.{json,mjs}` 纳入 `beiming/verify/floorguard.mjs` 的受保护清单。
3. Gate 3 的终图与全片语义阈值与 `beiming/verify/raster-gate.json` 双向锁死；单方面修改任意一侧都会导致 `validateRasterGateConfig`、`evaluateRasterSample`、`evaluateRasterGate` 与 `raster-gate.test.mjs` 失败。
4. 只改错别字或措辞、不动任何数与判据的改动，同样遵守第 2 条签字纪律，不另开口子。
