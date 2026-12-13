# 案例实录：《PROVOKE: 9,000 RPM》（GT3 RS v6 · 60 秒纯原生 3D 样片）

> 读者：想通过真实 4K 实战案例理解北冥引擎完整渲染链路与导演工作流的创作者和工程师｜状态：实测记录｜依据：2026-12-03 v6 终版实测与独立抽帧核验

本文记录基于 **北冥风格路线 · WebGL 三渲二** 体系从 0 到 1 打造的 60 秒原生 4K 风格化汽车艺术短片 **《PROVOKE: 9,000 RPM》（v6 纯原生 3D 版）** 的实测规格、版本演进、视觉验收证据与成片校验清单。完整的从 0 到 1 工程操作步骤与核心渲染手册请见 [WORKFLOW.md](WORKFLOW.md)。

---

## 一、交付状态区分

按仓库文档约定，将以下三项状态分开说明：

- **已输出**：`gt3rs_60s_4k_v6_release.mp4`（4K 10-bit HEVC 发行版，816 MiB）、`gt3rs_60s_4k_v6_master.mov`（4K 12-bit ProRes 4444 无损母带，8.63 GiB，仅本地归档）、`gt3rs_60s_1080p_v6_web.mp4`（1080p H.264 网页预览版）。
- **技术检查通过**：独立验收核对 `ffprobe` 精确 `3840x2160 @ 24/1 fps`、`1,440` 帧（`60.000000s`）、全流解码 `0` 报错、`moov` 快启头完整、`ebur128` 实测 `I = -13.3 LUFS` / `True Peak = -1.0 dBFS`（零削波），并直接从 4K 发行版抽取 16 帧完成人工与美术双签视觉复核。
- **用户认可**：Checkpoint 2（30 镜全片预检画板）已获项目负责人审看通过后执行 4K 全量渲染；最终成片已交付审看。

---

## 二、4K 成片与网页预览下载（遵守 D10 存储分层）

依据 [决定记录 D10](../../DECISIONS.md#D10)，大于 5 MiB 的二进制渲染产物不直接提交进 Git，统一托管于本仓库 GitHub Release（[`gt3rs-v6-2026.12`](https://github.com/cuiyucheng0104-afk/beiming-engine/releases/tag/gt3rs-v6-2026.12)），并同步接入[北冥作品站](https://cuiyucheng0104-afk.github.io/beiming-engine/#works-webgl-3d)在线点播。仓库内维护校验清单 [media-manifest.json](media-manifest.json) 与关键实机抽帧图集：

| 文件名 | 规格与用途 | 体积 | GitHub Release 下载与 SHA-256 |
|---|---|---|---|
| `gt3rs_60s_4k_v6_release.mp4` | 4K 10-bit HEVC (`hvc1`, `yuv420p10le`, `113.76 Mbps`, AAC `48 kHz 316k`)，原画质发行版 | `815.97 MiB` (`855,609,362 B`) | [下载 4K 原片](https://github.com/cuiyucheng0104-afk/beiming-engine/releases/download/gt3rs-v6-2026.12/gt3rs_60s_4k_v6_release.mp4) · `606da76536af0ddefb547b490f7a95a1d6bb9bc2ccdb6593c2c1e2e24e3165b6` |
| `gt3rs-provoke-v6-preview.mp4` | 1080p 8-bit H.264 (`yuv420p`, `faststart`, AAC `192k`)，作品站与浏览器流式预览版 | `24.77 MiB` (`25,977,514 B`) | [在线观看 / 下载 1080p](https://github.com/cuiyucheng0104-afk/beiming-engine/releases/download/gt3rs-v6-2026.12/gt3rs-provoke-v6-preview.mp4) · `4f52d64ec62d1ae6f4ca6e514b58f965eaca5e4338c991b6754f2080b28bbd16` |

---

## 三、v6 终版核心指标与架构总览

| 指标维度 | v6 终版实测值 |
|---|---|
| 渲染路线与纯度 | 北冥风格路线 · WebGL2 三渲二，**100% 纯原生 3D（1,440/1,440 帧，0 帧 AIGC 视频片段）** |
| 分辨率与帧率 | `3840x2160 @ 24/1 fps`，总计 `30` 镜 / `1,440` 帧 / `60.000000s` |
| 核心视觉管线 | 多渲染目标（MRT）`MaterialID (0-9)` 4 层独立解耦 + Darkroom 2.0 菲涅尔清漆/碳纤斜纹/湿地积水对比 + 全局 `>= 4x` 至 `24x` 离线物理亚帧动态模糊 |
| 3D 资产与运镜 | Blender 5.2.3 LTS 三级资产（`hero 448k` / `fast 194k` / 未减面原厂 CAD `cockpit 652k`，开窗 + 物理发光红针）与 19 套实拍级烘焙机位 |
| 声学与母带 | `48 kHz / 24-bit` 实车 4.0L 平六声浪混音 + 4-tap 混凝土隧道回响，`I = -13.3 LUFS`，`True Peak = -1.0 dBFS` |
| 实测出片环境 | Linux 独立显卡工作站（NVIDIA GeForce RTX 5090 32 GB），4 路加权 Vulkan Headless Chrome 并发写入 `/tmp` 内存盘，全片 4K 渲染含 10-bit HEVC 封装约 11 分钟 |

![北冥引擎 0 到 1 多智能体协同与渲染系统架构图](images/01_system_pipeline.jpg)

---

## 四、从 v1 到 v6 的六轮工程演进

| 版本 | 时长与镜数 | 解决的核心问题与关键升级 |
|---|---|---|
| `v1` | `90s` / `24` 镜 | 跑通 WebGL2 4K 2,160 帧全链路、世界法线三阶赛璐珞与 4 路并发内存缓存 |
| `v2` | `90s` / `35` 镜 | 对标 4 部实拍跑车片重构剪辑语法；Blender 5.2.3 搭建 `176.68m R=46m` 真实移动漂移与 3D 穿行拟声词；挖掘 9 条真车干声 |
| `v3` | `90s` / `36` 镜 | 重建零减面 652k 面原厂 CAD 座舱（`MaterialID=9` 豁免涂抹）；修正静止风线、补足 4 层漂移残影与 4-tap 隧道回响 |
| `v4 / v4.1` | `80s` / `37` 镜 | 精简隧道冗余并浓缩 11 切隧道闪电战；废除 `ID=8` 绕过，将 `BEIMING-ENGINE` 钢桁架门架 100% 纳入 `ID=7` 原生 PROVOKE 管线，首创 ProRes 4444 I-Frame 局部零损接缝 |
| `v5` | `80s` / `32` 镜 | 吸收分镜审看稿 v2 导演文法：01-06 先藏后露、单镜 8 秒机械臂长镜、双 A 柱暗遮挡无缝穿窗、湿胎水花、零光轨侧追与对称出口落版 |
| **`v6`（当前）** | **`60s` / `30` 镜** | **彻底移除全部 AIGC 视频片段（100% 纯 3D）**；开场压紧至 `14.4s`、隧道压紧至 `11.2s`；重构「全速冲出隧道白爆 -> 露天雨夜重刹减速穿过 `BEIMING-ENGINE` 龙门架 -> 远去落版」终章；落地 Darkroom 2.0 质感升级与 `>= 4x` 时域超采样 |

---

## 五、关键工程拆解与 4K 实机验收图集

### 1. WebGL2 AOV 四层解耦与 Blender 实拍运镜蓝图

![北冥引擎 WebGL2 AOV MaterialID 0-9 与四层解耦管线实拍拆解](images/02_aov_4layer_breakdown.jpg)

![Blender 5.2.3 实体 176.68m 移动漂移与机位坐标对齐蓝图](images/03_blender_rigs_blueprint.jpg)

### 2. v5 基线 vs v6 Darkroom 2.0 画面质感升级对照

![v5 基线与 v6 Darkroom 2.0 画面质感左右对比](images/04_v6_vs_v5_darkroom2.jpg)

### 3. 全新终章（冲出隧道白爆 -> 雨夜减速穿过 `BEIMING-ENGINE` -> 远去落版）与 4K 成片实机 12 镜抽检

![v6 全新终章 8 帧连拍：隧道冲刺白爆、露天雨夜重刹减速穿门架与远去落版](images/06_v6_finale_breakout_8f.jpg)

![直接从 v6 4K 发行版抽取的 12 镜实机验收接触表](images/05_v6_4k_final_spotcheck_12f.jpg)

---

## 六、权利与素材来源说明

- 本目录下的文档、架构图与工作流说明归北冥引擎仓库所有，按仓库默认 MIT 许可开放学习；`images/` 下实机抽帧图按 `REUSE.toml` 标注为 `LicenseRef-AllRightsReserved`。
- 样片渲染所使用的三维跑车原始商模与参考音乐属于内部演练素材（`rights.clearance: "internal"`），不入本仓库 Git，亦不作二次分发；仓库仅收录原创渲染方法论、工程流程文档与成片校验清单。
- 详细从 0 到 1 工程操作手册见：[WORKFLOW.md](WORKFLOW.md)。
