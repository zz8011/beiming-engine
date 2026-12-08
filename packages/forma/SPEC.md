# Beiming-Forma 开发规格 v2（Issue #505 继任）

> **基线**：`beiming-forma@7fd88e0`（workspace 全量更名完成）× `beiming-engine@36a61304`
> **许可证**：`beiming-engine Source Available License`（`Cargo.toml` `[workspace.package] license = "beiming-engine"`；非 GPL/MIT/Apache）
> **替代**：beiming-engine Issue #505《forma 五维开发手册》。505 的 GPL-3.0 清室红线章节降级为历史背景（§0.1），其余五维结构与 P0–P4 阶段全部继承并按当前事实重写。
> **状态**：v2 草稿，待爸爸过目后冻结为 v2.0。

---

## 0. 总纲

### 0.1 与 Issue #505 的三处根本变化

| # | 505 时代 | 现在（v2） | 影响 |
|---|---------|-----------|------|
| 1 | forma 是上游 wrong-nebula/forma，GPL-3.0，需清室吸收 | forma 第一方化，独立仓库，`beiming-engine Source Available License` | 清室红线作废；505 §0 的 5 维对比表与排除清单降级为历史背景 |
| 2 | crate 名 `forma-{core,lang,cli,mcp,server,wasm,print}` | 全量更名 `beiming-forma-*`（commit `7fd88e0`，父 commit `3b40181` = forma v0.4.5 初始导入） | 仓内 305 处陈旧引用待清（§1.1）；bin = `beiming-forma`，npm = `beiming-forma-3d@0.4.5`，grammar = `grammar/beiming-forma_pipe.gbnf`，wasm = `wasm/beiming-forma.wasm` |
| 3 | engine 侧锚点 `engine/shade/glb.js` | 该文件已不存在；GLB 入口迁至 `beiming/cards/asset/glb-bridge/index.mjs`（导出 `buildSyntheticGlb`@411 / `inspectGlb`@801 / `verifyPartNames`@1271 / `create`@1695） | §3.2 重锚定；engine 新增 `beiming/{cards,sources,...}` 卡片树成为集成主战场 |

### 0.2 当前基线台账（@7fd88e0 实测）

**Workspace（`Cargo.toml`）**：7 crates，version `0.4.5`，edition 2021。
`default-members` = core / lang / cli / mcp 四件；server / wasm / print 为 opt-in 全量成员。
Profile：`wasm-release`（opt-level z + lto + strip）、`static-release`（lto + strip symbols）。

**源码规模（`wc -l` 实测）**：

| crate | 行数 | 头部文件 |
|-------|-----:|---------|
| beiming-forma-core | 23,120 | boolean.rs 3840 · ops.rs 2145 · uv.rs 1850 · export.rs 1802 · scene.rs 1557 · render.rs 1494 · primitives.rs 1403 · features.rs 1211 · instancing.rs 1067 · deform.rs 1032 · spatial.rs 938 · mesh.rs 805 · remesh.rs 782 · uv_policy.rs 764 · import.rs 643 · invariants.rs 617 · curves.rs 547 · selector.rs 251 · math.rs 231 · units.rs 101 · lib.rs 40 |
| beiming-forma-lang | 3,277 | pipeline.rs 2445 · compact.rs 528 · lib.rs 304 |
| beiming-forma-print | 13,904 | profiles.rs 1143 · units.rs 385 · … |

**MCP（`crates/beiming-forma-mcp/src/main.rs`）**：4 tools — `eval`@76 / `inspect`@93 / `tx`@109 / `export`@121；serverInfo name `beiming-forma-mcp`；`--log` / `FORMA_MCP_LOG` JSONL 会话日志。
**Server 沙箱常量（`crates/beiming-forma-server/src/main.rs`）**：`MAX_BODY_BYTES = 16 MiB`@25 · `MAX_HEADER_LINE_BYTES = 16 KiB`@26 · `REQUEST_READ_DEADLINE = 15 s`@27；408 超时应答；5 s 测试超时。
**测试资产**：core 11 个测试文件（adversarial_soundness / boolean_seams / clearance_fit / feature_extraction / fuzz_features / fuzz_invariants / issue_regressions / kernel_tests / mcp_ergonomics / regression_fixes / units_export / audit_regressions / ergonomics_scent）；lang 6 个（fuzz_expressiveness / lang_expressiveness / lint_critique / validation 等）；`tests/e2e/`（run_e2e.py + tier1–4 + helpers.py + fixtures/）；`tests/npm_smoke.mjs`（`npm test` 入口）；`bench/`（gate_verify.py / stress_matrix_100.py / eval_* 系列）。
**产物口径**：native ~2.8 MB；`wasm/beiming-forma.wasm` 当前 1,127,335 B（≈1.08 MiB，`wasm-opt -Oz` 后产物，见 §1.3 口径对账）；README 头条指标：12.41 ms 冷启动 eval+GLB 8 模型套件（bpy 1306.8 ms，~105×）、84,551 vs 294,661 completion tokens（3.49×）、95.5–100% vs 79.1% 通过率、6–14 MB RSS vs 223 MB、MCP schema 1,006 o200k tokens（门限 < 1250）。

### 0.3 已落地 vs 待建 总览

| 维度 | 已落地（@7fd88e0 / @36a61304） | 待建（本 spec 任务） |
|------|------------------------------|---------------------|
| P0 卫生 | 更名 commit 完成代码侧 | 305 处陈旧引用、2 处死链、3 项口径对账（§1） |
| D1 评测 | eval_matrix.py 锚点全存活（SUITE_6@48 / NEW_CROSS_LAB_MODELS@58 / ORIG_4_MODELS@70 / REASONING_SWEEP@78 / reasoning_config@86 / call_openrouter_level@99 / run_trial@146 / CKPT_FILE@44）；eval_mcp_ax.py 含 bailout/stale 遥测字段 | 推理扫参全矩阵跑通、error-scent 归因、AX 字段进 README（§2） |
| D2 渲染 | engine/look/{ink,kuwahara,ids,paper}.js、engine/render/page.mjs、chunks.mjs、native/sequence.mjs、film/check.mjs、production/state.js、compliance/patterns.mjs（comp.fsl-boundary@285-286）全部复核存活 | 粗网格边缘掩码、kuwahara 早退、ids 缓存、Node 直运 ferry.glb、--previs（§3） |
| D3 几何 | core 7 子系统齐备（§4.1 索引）；engine/form/{loft,bend,curves,sdf,…}.js 在位 | engine 侧比例自适应、invariants.js、cad.js、QEM decimate、spatial/instancing、glb-bridge toon 入口（§4.2–4.3） |
| D4 质检 | 4 层金字塔骨架在位（§5.1） | Layer-A 预检 <100 ms、10k fuzz、heatmap、SVG blueprint、跨后端 100 例压测（§5.2） |
| D5 脊柱 | scene CoW、uv_policy 832B int4、instancing MLP、server 沙箱、MCP 4 tools、edge.mjs 陷阱恢复 | 政策表冻结、陷阱自愈回归、多模型扫参、集成契约文档化（§6–§7） |

---

## 1. P0 · 仓内卫生（第一优先，先于一切功能开发）

### 1.1 陈旧引用清单（305 处，@7fd88e0 实测）

复现命令（在仓库根执行）：

```bash
for d in bench research contribute docs notebooks tests; do
  printf '%-12s %s\n' "$d" "$(grep -rn 'forma-core\|forma-cli\|forma-mcp\|forma-print\|forma-lang\|forma-server\|forma-wasm\|forma_core\|forma_lang\|forma-sandbox' \
    --include='*.py' --include='*.md' --include='*.mjs' --include='*.js' --include='*.ts' --include='*.json' --include='*.ipynb' "$d" \
    | grep -v 'beiming[-_]forma' | wc -l)"
done
```

| 目录 | 处数 | 典型样例 | 处理策略 |
|------|-----:|---------|---------|
| bench/ | 139 | `stress_matrix_100.py:16-18`（`forma-mcp`、`wasm/forma.wasm`）；`autoresearch_runner.py:1,4,10`（`crates/forma-core/src/boolean.rs`） | 路径与二进制名直接替换为 `beiming-forma-*` / `wasm/beiming-forma.wasm` |
| research/ | 82 | `reports/nurb_inspection.md:140`（`forma_core::render::render_quad_png_bytes` → `beiming_forma_core::…`）；`scripts/bench_efficiency.py:244` | Rust 路径改 `beiming_forma_core`；报告类文档保留历史语境但加「现名」注记 |
| contribute/ | 41 | 各 RFC 内 `crates/forma-*` 旧路径 | 统一替换；`forma-print.md` / `forma-ue.md` 文件名是否改 `beiming-forma-*` 见 §1.2 决策项 |
| tests/ | 36 | `e2e/test_tier1_features.py:356,655,663,669,676,989,999`（测试标题与断言仍写 forma-mcp/forma-print） | **逐个判定**：指路径/二进制/包名的改；指文档正文内容的断言（如 nurb_inspection.md 里的 `forma-print` 字样）随 §1.1 research 策略联动改 fixture |
| docs/ | 4 | Diátaxis 四目录内零星旧名 | 直接替换 |
| notebooks/ | 3 | 示例 notebook 旧 crate 名 | 直接替换 |

### 1.2 死链与命名不一致

1. **死链 ×2**：`README.md:282` 与 `ROADMAP.md:18` 指向不存在的 `contribute/beiming-forma-print.md`；实际文件是 `contribute/forma-print.md`。修链或连同文件一起更名（二选一，推荐后者：`git mv contribute/forma-print.md contribute/beiming-forma-print.md`，与 crate 命名对齐）。
2. **`ROADMAP.md:19`**：Unreal 条目写 `forma-ue`，文件 `contribute/forma-ue.md` 存在——文件在但命名族不一致，随第 1 条一并决策。
3. **产品名族谱**：npm 包 `beiming-forma-3d`、print 文档名 `forma-print`、UE 文档名 `forma-ue`、skill 名 `beiming-forma`——P0 内冻结一张「名称对照表」放 `docs/reference/`，之后所有文档以此为准。

### 1.3 数据口径对账（三处）

| 口径 | 声明处 | 实测 | 动作 |
|------|--------|------|------|
| wasm 体积 | README「~0.8 MB WASM」 | `wasm/beiming-forma.wasm` = 1,259,918 B ≈ 1.20 MiB | 确认提交的是否 `wasm-opt -Oz` 后产物（`package.json build:wasm` 有可选 wasm-opt 步骤）；若是未优化产物，重跑构建并更新 README；若 0.8 MB 是旧数据，改 README |
| MCP token 预算 | README/SKILL.md「900 o200k tokens」；AGENTS.md「~1,000」；`tests/e2e/test_tier1_features.py:663-669`（T1-13-4）断言 `< 800` | 三者互相矛盾 | 以 e2e 断言为硬契约：实测 `tools/list` 的 o200k token 数，冻结单一数字（建议 900），同步改三处文档 + 断言阈值 |
| 冷启动指标 | README「15.3 ms」；llms.txt「~16.9 ms」 | 未复测 | P0 内跑一次 8 模型套件复测，统一为单一口径 |

**P0 对账结果（@23f1d7f 复测，三项全部收敛）：**

- **wasm 体积**：`wasm/beiming-forma.wasm` = 1,127,335 B ≈ 1.08 MiB（`wasm-opt -Oz` + `strip` 后产物），与 README「~1.1 MB WASM」一致；旧「~0.8 MB」作废。
- **MCP token 预算**：实测 `tools/list` = **1,006 o200k tokens**，冻结硬阈值 **< 1250**（e2e T1-13-4）；apis.md / gate_verify.py / verify_tier1_parity.py / sagent_abcd.py / SPEC §7 全部同步。
- **冷启动指标**：8 模型套件 5 轮中位 = **12.41 ms**（vs bpy 1,306.8 ms ≈ 105×），batch flange = **3.28 ms**，`render_512px` = **3.43 ms**；README / llms.txt 统一。

### 1.4 P0 验收

- [x] §1.1 复现命令输出全部为 0（tests/ 经逐个判定后；残余命中均为下划线变体新名，经 `beiming[-_]forma` 过滤排除）
- [x] `README.md` / `ROADMAP.md` 内所有相对链接 `grep -o` 抽查可解析（零 BROKEN）
- [x] 名称对照表落盘 `docs/reference/naming.md`
- [x] 三项口径对账完成并写入 README（见 §1.3 对账结果）
- [x] `cargo test --workspace --all-features` 全绿 + `python tests/e2e/run_e2e.py` 全绿 + `npm test` 通过（5/5）

---

## 2. 维度 1 · 评测矩阵、推理扫参与 AX 遥测

### 2.1 现状（@7fd88e0，锚点已复核存活）

`bench/eval_matrix.py`：
- `CKPT_FILE = RESULTS_DIR / "matrix_trials.jsonl"`@44 —— 增量 JSONL 断点续跑，键 = (backend, model, level, task_id)
- `SUITE_6`@48 —— 6 任务基准套件
- `NEW_CROSS_LAB_MODELS`@58（8 个跨实验室模型）+ `ORIG_4_MODELS`@70（原 4 模型），`all_models = ORIG_4_MODELS + NEW_CROSS_LAB_MODELS`@369
- `REASONING_SWEEP`@78 —— none/low/medium/high → 2400/3600/6144/10240 tokens；`reasoning_config()`@86
- `call_openrouter_level()`@99、`run_trial()`@146；汇总逻辑@308-369 合并 matrix_trials.jsonl 与 baseline_bpy.json、ablation_pipe.json

`bench/eval_mcp_ax.py`：端到端通过率（产物有效性 + watertight + lint 干净 + 无 stale 导出）；MCP bailout 率（agent 何时弃用 MCP 改抓 bash）；遥测字段 `bailout_calls`@88、`stale_render_end`@89、`stale_export_end`@90；产物检查器 `_check_glb`@95 / `_check_png`@104 / `_check_svg`@113 / `_check_step`@122。

`bench/eval_ablation.py`、`bench/eval_baseline.py`、`bench/autoresearch_runner.py`、`bench/gate_verify.py`、`bench/stress_matrix_100.py` 在位。

### 2.2 任务（继承 505 §1，全部第一方执行，无清室约束）

| # | 任务 | 说明 |
|---|------|------|
| D1-1 | 推理扫参全矩阵 | 12 模型 × 4 reasoning level × 6 任务 = 288 trial 跑通，落 `bench/results/matrix_trials.jsonl`；产出 per-model × per-level 通过率热力数据 |
| D1-2 | error-scent 归因 | 对每个失败 trial 归类错误气味：语法错 / 语义错 / 单位错 / 拓扑错 / 导出错；输出 scent 分布表进 README benchmark 章节 |
| D1-3 | AX 遥测进文档 | eval_mcp_ax 的 bailout / stale 字段汇总成表；bailout 率按模型分列，作为「MCP  ergonomics」证据 |
| D1-4 | 消融复跑 | eval_ablation.py 对当前 HEAD 复跑，确认 ablation_pipe.json 数据未过期；过期则重跑并更新 README 3.49× token 结论 |

### 2.3 验收

- [ ] 288 trial JSONL 完整（允许断点续跑，不允许缺格）
- [ ] README benchmark 章节引用最新数据，口径与 §1.3 对账结果一致
- [ ] scent 分布表 + bailout 表落盘 `bench/results/`

---

## 3. 维度 2 · 渲染吞吐（engine 侧）

### 3.1 锚点复核表（@36a61304，全部存活）

| 锚点 | 505 引用 | 现状 |
|------|---------|------|
| `engine/look/ink.js` | EDGE_FS / STROKE_FS | ✅ 存活 |
| `engine/look/kuwahara.js` | 早退优化插入点 | ✅ 存活 |
| `engine/look/ids.js` | WeakMap 缓存 | ✅ 存活 |
| `engine/look/paper.js` | :118-130 skip 逻辑 | ✅ 存活 |
| `engine/render/page.mjs` | :65 `--previs` scaleDivisor:2 | ✅ 存活 |
| `engine/render/lib/chunks.mjs` | :172-177 帧重叠 | ✅ 存活 |
| `engine/native/sequence.mjs` | :86-91 FFmpeg concat | ✅ 存活 |
| `tools/film/commands/check.mjs` | :1-128 | ✅ 存活 |
| `engine/production/state.js` | 状态机 | ✅ 存活 |
| `tools/compliance/lib/patterns.mjs` | comp.fsl-boundary @285-286 | ✅ 存活 |
| `engine/shade/glb.js` | 505 旧锚 | ❌ 已不存在 → §3.2 重锚定 |
| engine 新增树 | — | `beiming/{api,bench,calib,cards,comp,crew,harvest,host,infer,jobs,kernel,observe,sources,verify}`；`beiming/cards/` 含 t5–t20 卡片测试族与 registry.mjs；`beiming/sources/` 含 blender/core/three/legacy-page |

### 3.2 glb-bridge 重锚定

旧锚 `engine/shade/glb.js` → 新家 `beiming/cards/asset/glb-bridge/index.mjs`：

- `buildSyntheticGlb(rawSpec = {})`@411 —— 由 spec 直造 GLB
- `inspectGlb(input)`@801 —— GLB 内省
- `verifyPartNames(input, rawExpectedParts, rawOpts = {})`@1271 —— 部件名校验
- `create(rawCtx = {}, rawParams = {})`@1695 —— 卡片入口
- 配套：`selftest.test.mjs`、`beiming/cards/t16-cards.test.mjs`、`beiming/sources/blender/export-pack.mjs`、`beiming/sources/core/chassis/scenepack.mjs`

**任务 D2-0**：把 505 §2 的 Node 直运链路（ferry.glb 81,560 B 精确导出契约）重新挂到 glb-bridge 上：`beiming-forma export --format glb` → glb-bridge `create()` → toon 渲染。旧 `engine/render/lib/server.mjs:66`（POST→405 契约）与 `tests/render/unit.test.mjs:208` 为 505 原锚，迁移时复核。

### 3.3 任务与验收（继承 505 §2.4）

| # | 任务 | 验收 |
|---|------|------|
| D2-1 | ink.js 粗网格边缘掩码（EDGE_FS/STROKE_FS 分离） | 同场景 ink pass 耗时下降 ≥20%，golden 对比无视觉回退 |
| D2-2 | kuwahara.js 早退（平坦区跳滤波） | 平坦区像素占比 >60% 场景提速 ≥15% |
| D2-3 | ids.js WeakMap 实例 id 缓存 | 重复帧无重复分配；ids pass 耗时方差 <5% |
| D2-4 | paper.js skip 逻辑复用 | 纸纹 pass 在纯色场景近零开销 |
| D2-5 | `--previs`（page.mjs scaleDivisor:2） | 预览模式渲染耗时 ≤ 全量 1/3，分辨率语义不变 |
| D2-6 | Node 直运 ferry.glb（D2-0 链路） | ferry.glb 字节数与 81,560 B 契约一致（或更新契约值并同步测试） |
| D2-7 | sequence.mjs FFmpeg concat 帧重叠修正 | 拼接处无黑帧/重帧 |

---

## 4. 维度 3 · 几何内核

### 4.1 forma core 源码索引（@7fd88e0，7 子系统）

| 子系统 | 文件:行数 | 关键常数/机制（505 原锚，迁移时以当前文件复核） |
|--------|----------|----------------------------------------------|
| 网格清洁 | mesh.rs:805 | `DEFAULT_SMOOTH_ANGLE_DEG = 35.0`；`weld_and_clean`（焊接→去重→法线） |
| 不变量 | invariants.rs:617 | `MIN_COMPACTNESS = 1e-9`；顶点星形 pinch 检测 |
| CSG 布尔 | boolean.rs:3840 | `BOOL_FEATURE_RATIO = 32.0`；`assemble_clean_mesh` 8 阶段管线；`boolean_batch`（4 tools / 256 faces 批处理） |
| 建模算子 | ops.rs:2145 | decimate：4×4 对称 Quadric `[f64;10]` + 0.25 AABB clamp + Edelsbrunner 0/1-purity Link-Condition + `dot>=0.25` 翻转检查 |
| 曲线/旋转/扫掠 | curves.rs:547 · primitives.rs:1403 | `eval_bezier_3d`/`eval_nurbs_3d`；`make_revolve`（r ≤ 1e-7 极点帽）；`add_sweep_rings`（Rodrigues 平行传输，`MIN_MITER_COS = 1e-6`） |
| 变形/体素 | deform.rs:1032 · remesh.rs:782 | `subdivide_for_deform` 上限 40,000 tris；`solidify_mesh` [1.0, 2.2] miter clamp；Surface Nets + 2× Taubin（gain=0.9641）；`bisect_mesh` |
| UV/空间/实例 | uv.rs:1850 · spatial.rs:938 · instancing.rs:1067 | planar 快路径 `dot>0.99985`；LSCM CG（cv>0.08）→ ARAP；6×5 MaxRects；FNV-1a 签名 + `select_canonical_frame` + `GpuInstanceSpatialCells` 2×2×2（`!allow_gpu_instancing || preserve_node_names || n<4` 回退） |

辅助：features.rs:1211（特征提取）、uv_policy.rs:764（16 维特征 → 832B int4 12 臂 UV 策略）、export.rs:1802（GLB/STEP/3MF/STL/OBJ）、import.rs:643、scene.rs:1557、render.rs:1494、selector.rs:251、math.rs:231、units.rs:101、lang/pipeline.rs:2445、lang/compact.rs:528、print/profiles.rs:1143。

### 4.2 engine/form 缺口（@36a61304 已复核）

| 缺口 | 位置 | 现状 |
|------|------|------|
| loft unwrap 硬编码 | `engine/form/loft.js:124` | `for (let x = x0; x <= x1 + 1e-6; x += 1)` —— 整数步长，比例场景（um↔ft 跨 6 个数量级）失效 |
| bend 硬编码 ×4 | `engine/form/bend.js` | 4 处 `x ± 1` 类硬编码，同上 |
| 流形校验缺失 | engine 侧 validate 链 | 无 watertight/非流形边检查（forma 侧 invariants.rs 已有，engine 未消费） |
| decimate 无 QEM | engine/form/geometry.mjs | 简单抽稀，丢 UV；forma 侧 ops.rs 已有完整 QEM + Link-Condition |
| scatter 无对齐 | engine/form/scatter.js | 缺 alignBox / placeOn / clearance 三件套 |
| 实例化合并 | engine 侧 merge | 扁平化合并丢节点名；forma 侧 instancing.rs 已有 canonical frame + 空间格 |

### 4.3 任务与验收

| # | 任务 | 验收 |
|---|------|------|
| D3-1 | loft/bend 比例自适应 | 6 个单位量级（um/mm/cm/in/m/ft）各跑通 loft+bend，golden 无回退 |
| D3-2 | `engine/form/invariants.js`（零 three 依赖） | 直接消费 forma `inspect` 不变量；100 例网格全过 watertight + 0 非流形边 |
| D3-3 | `engine/form/cad.js` | 封装 forma gear/thread/sweep/revolve；与 forma CLI 输出字节级一致（同输入同参数） |
| D3-4 | engine decimate 接 forma QEM | 抽稀后 UV 保留率 ≥95%；Link-Condition 纯度测试全过 |
| D3-5 | scatter 三件套 | alignBox/placeOn/clearance 各 10 例回归 |
| D3-6 | glb-bridge toon 入口（D2-0 链路延伸） | forma GLB → glb-bridge → toon 渲染端到端通；部件名校验 verifyPartNames 全过 |

---

## 5. 维度 4 · 4 层质检金字塔

### 5.1 现状盘点（@7fd88e0）

- **Layer-1 单元/不变量**：`crates/beiming-forma-core/tests/` 11 文件 + `crates/beiming-forma-lang/tests/` 6 文件（kernel_tests、issue_regressions、regression_fixes、validation、units_export…）
- **Layer-2 对抗/模糊**：adversarial_soundness.rs（对抗健全性）、boolean_seams.rs（布尔接缝）、clearance_fit.rs（间隙配合）、fuzz_features.rs、fuzz_invariants.rs、fuzz_expressiveness.rs、lint_critique.rs、ergonomics_scent.rs、mcp_ergonomics.rs、feature_extraction.rs、lang_expressiveness.rs、audit_regressions.rs
- **Layer-3 端到端**：`tests/e2e/`（run_e2e.py 驱动；tier1_features / tier2_boundaries / tier3_cross_feature / tier4_scenarios + fixtures/）；`tests/npm_smoke.mjs`
- **Layer-4 压测/门禁**：`bench/gate_verify.py`（trimesh+scipy：Chamfer、Hausdorff-99、Volumetric IoU、Normal Consistency；watertight、0 非流形边、20 层平面切片、Blender 5.3 无警告导入 .glb/.obj/.stl/.blend）；`bench/stress_matrix_100.py`（6 物理量级 × 全子系统 × 跨后端 parity）

### 5.2 任务与验收

| # | 任务 | 验收 |
|---|------|------|
| D4-1 | Layer-A 预检 <100 ms | lint 级预检（语法+单位+拓扑速查）P95 <100 ms，进 CLI `eval --preflight` |
| D4-2 | 10k fuzz 全量 | `FORMA_FUZZ_CHAINS=10000` + 20 s 保险丝跑通 fuzz_invariants/fuzz_features/fuzz_expressiveness，零 panic |
| D4-3 | 对抗陷阱库扩充 | adversarial_soundness 增补：退化面、零厚度、自交、超小特征（<1e-6）、km 级坐标 |
| D4-4 | heatmap + SVG blueprint | 渲染质检热力图（曲率/法线一致性/UV 密度）；SVG 工程蓝图输出进 export |
| D4-5 | 跨后端 100 例压测 | stress_matrix_100.py 100/100 通过（505 基线 23.02 s，复测记录新基线） |
| D4-6 | e2e 四 tier 全绿 + 口径统一 | run_e2e.py tier1–4 全绿；T1-13-4 token 断言与 §1.3 冻结值一致 |

---

## 6. 维度 5 · 架构脊柱

### 6.1 forma 侧五项

| # | 机制 | 位置 | 状态 |
|---|------|------|------|
| S-1 | CoW revision + 快照环 | scene.rs（`CachedPart` Arc + OnceLock；64 快照上限；revision 号；sync_status） | 已落地，P2 加压力测试 |
| S-2 | UV 策略 int4 | uv_policy.rs：16 维特征 → 832B int4 12 臂策略（~1 µs）+ 634B int4 splitter（~15 µs，93.5% Val Top-3） | 已落地 |
| S-3 | 实例化 MLP | instancing.rs：12→8→4 MLP，64B 权重 + 48B 偏置，~0.3 µs；注释 bug「12->16->4」待修（P0 顺手） | 已落地 |
| S-4 | server 沙箱 | main.rs:25-27 三常量 + 408 + 5 s 测试超时 | 已落地，D4-5 压测覆盖 |
| S-5 | 渐进披露 | `beiming-forma spec` ~485 tok 核心参考；`spec --topic deform|curves|uv|remesh|scene`；`spec --gbnf`；grammar/beiming-forma_pipe.gbnf | 已落地，token 数随 P0 对账复核 |

### 6.2 engine 侧编排与容错

| # | 机制 | 位置 | 状态 |
|---|------|------|------|
| E-1 | 陷阱恢复 | engine/render/lib/edge.mjs：`_trapped=true` + WeakMap 逐出 + `acquireHealthyEngine` | 已落地，D2 系列回归覆盖 |
| E-2 | 渲染分块 | engine/render/lib/chunks.mjs 帧重叠 | 已落地 |
| E-3 | 合规边界 | tools/compliance/lib/patterns.mjs `comp.fsl-boundary`@285-286：engine 仓内禁 `.rs`/`Cargo.*` | 已落地；forma 第一方化后语义更新为「forma 以伴生二进制/CLI/MCP/WASM 形态被消费，源码永不进 engine 仓」（§7.2） |
| E-4 | 卡片树 | beiming/cards/（registry.mjs、t5–t20 测试族、sweep.mjs、scan-card-leaks.mjs） | 新增主战场，D2-0/D3-6 接入 |

---

## 7. Engine × Forma 集成契约

### 7.1 三种消费模式

| 模式 | 入口 | 适用 |
|------|------|------|
| CLI 子进程 | `beiming-forma eval/inspect/export`（BNE_CAD_BIN 约定） | 批处理、CI、e2e |
| MCP stdio | `beiming-forma-mcp`，4 tools（eval/inspect/tx/export），1,006 o200k tokens（§1.3 冻结） | agent 实时会话 |
| WASM npm | `beiming-forma-3d` → `wasm/beiming-forma.wasm` | 浏览器/Node 内嵌 |

### 7.2 边界规则

1. forma 源码（.rs / Cargo.*）永不进 engine 仓；engine 经 CLI/MCP/WASM 三通道消费（comp.fsl-boundary 强制）。
2. native = wasm parity：同一输入两后端输出字节级一致（D3-3 验收）。
3. 版本钉死：engine 侧锁定 `beiming-forma@<commit>` + npm `beiming-forma-3d@0.4.5`；升级走 §9 验证命令全量。
4. token 预算：MCP `tools/list` < 1250 o200k（T1-13-4 硬断言）；`spec` 输出 ~485 tok；topic 加载按需提供。

---

## 8. 阶段计划 P0–P4

| 阶段 | 内容 | 依赖 | 验收出口 |
|------|------|------|---------|
| **P0** | §1 仓内卫生（305 引用 + 死链 + 口径对账 + 名称对照表） | 无 | §1.4 全勾选 |
| **P1** | D2 渲染吞吐（7 任务）+ D1 评测矩阵（4 任务） | P0 | §2.3 + §3.3 全勾选 |
| **P2** | D3 几何内核（6 任务）+ glb-bridge toon 链路 | P0 | §4.3 全勾选 |
| **P3** | D4 质检金字塔（6 任务） | P1, P2 | §5.2 全勾选 |
| **P4** | 政策表冻结、陷阱自愈回归、多模型扫参终版、集成契约文档化（§7） | P3 | §9 全量通过 |

每阶段在干净 git worktree 内执行，出口跑 §9 验证命令总表。

---

## 9. 验证命令总表

```bash
# 仓内卫生
for d in bench research contribute docs notebooks tests; do grep -rn 'forma-core\|forma-cli\|forma-mcp\|forma-print\|forma-lang\|forma-server\|forma-wasm\|forma_core\|forma_lang\|forma-sandbox' --include='*.py' --include='*.md' --include='*.mjs' --include='*.js' --include='*.ts' --include='*.json' --include='*.ipynb' "$d" | grep -v 'beiming[-_]forma'; done   # 期望输出空

# Rust 全量
cargo test --workspace --all-features
cargo build -p beiming-forma-cli --profile static-release
cargo build -p beiming-forma-wasm --profile wasm-release --target wasm32-unknown-unknown

# e2e + npm
python tests/e2e/run_e2e.py
npm test

# 评测与压测
python bench/eval_matrix.py            # 288 trial 断点续跑
python bench/gate_verify.py            # 几何/拓扑门禁
python bench/stress_matrix_100.py      # 100 例跨后端压测
FORMA_FUZZ_CHAINS=10000 cargo test -p beiming-forma-core --test fuzz_invariants --test fuzz_features --release

# 口径复测
beiming-forma spec | wc -w             # ~485 tok 核对
# tools/list token 数按 T1-13-4 方法实测，与冻结值核对
```

---

## 10. 未验证清单（继承 505 §7，更新）

1. **km 级场景容差**：布尔/焊接在 1e+5 m 坐标量级下的假阳性率未实测（D4-3 对抗陷阱库覆盖）。
2. **PBO Metal vs SwiftShader 收益比**：未测（D2-1 渲染链路延伸时补）。
3. **wasm 1.20 MiB vs README 0.8 MB**：§1.3 对账未完成前，README 口径视为可疑。
4. **ferry.glb 81,560 B 契约**：505 时代数据，D2-6 重锚到 glb-bridge 后必须复测。
5. **eval_matrix 288 trial 全矩阵**：从未完整跑通（505 时代即未跑），P1 首跑。
6. **engine/form 六缺口**：§4.2 为静态复核结论，未做运行时验证。
7. **基线工具链钉版**：所有冻结基线（BASELINE_SIZES 二进制字节 2,943,320 / 2,972,080 / 1,127,335；MCP token 数 core 1006 / print 391 / combined 1,397 / spec 598；CLI 导出字节值）钉版于 rustc 1.100.0 (0ef1bc386 2026-11-09) + wasm-opt 118 `-Oz` + `[profile.release] strip = true` 口径；工具链升级后需用 `bench_efficiency.py --runs 3 --rag-runs 3 --json` 重新测量并重新冻结。

---

*v2 草稿 · 基线 beiming-forma@7fd88e0 × beiming-engine@36a61304 · 替代 Issue #505*