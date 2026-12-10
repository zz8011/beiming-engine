---
name: sound-design
description: 在北冥仓库（本仓库）里做短片、动画、代码动画与三维影片的声音设计、音效检索、拟音（Foley）、配乐（导引与 Cover）、四干线混音、响度门禁与声学排障时先用它：贯彻 BYO 多根目录 FTS5（npm run audio:sfx）+ resolve_sfx 实录优先（real_first 默认 / gpu_bne_first 钩子）+ audio.lock.json 渲染期 Fail-Closed 锁 + (mix→cuecheck) || video 并行混音闭环，覆盖视觉遥测打点、UCS v8.2.1 搜池、物理取证初筛（sfx_judge）、实录四层复合/物理因果合成、对白共振峰挖槽、双向乐效平衡与 SSL 总线粘合母带。触发词：声音设计、音效、配乐、混音、拟音、响度、BYO、实录优先、audio.lock.json、Foley、SFX。
metadata:
  internal: true
  packageVersion: "1.0.0"
  contractVersion: "contract/4.0"
  capabilitiesFormat: "capabilities/1.0"
---

# Sound Design & Foley Engineering Skill (`sound-design`)

把「导演叙事意图 × BYO 实录优先与 `audio.lock.json` 确定性资产锁 × Sound Designer 分层拟音与物理合成 × 取证级选材与感知混音」转化为可复现、零违和底噪、100% 通过响度与掩蔽门禁的五段工程闭环。完整 API 签名、参数区间与端到端代码模板见 [references/five-stage-recipes.md](./references/five-stage-recipes.md)。

---

## 何时启用（When to Use）

- 为短片、代码动画、三维写实/写意影片、产品拆解微距镜头或 HUD 动态界面设计整套音效与混音。
- 需要先检索本地 BYO 授权音效库（`npm run audio:sfx` / `engine/audio/sfx_library.py`），再结合 UCS v8.2.1 / Freesound CC0 三干线方案选材，并通过 `engine/audio/resolve_sfx.py` 冻结 `films/<名字>/audio.lock.json`。
- 纯实录单薄或纯合成假电子味，需要做四层实录超真实复合或物理因果建模合成（Exciter × Resonator × 运动耦合）。
- 处理连续动作「机关枪效应」、过程音长短不齐、镜头硬切爆音/串场、运动物体声像扫掠与乐效频谱打架。
- 导演/用户盲听反馈「听不见」「像电机」「一边耳朵有白噪」「不够清脆」「扎耳」「慢半拍」时做声学取证排障。

---

## 实录优先架构：BYO 多根目录 FTS5、`resolve_sfx` 统一路由、`audio.lock.json` 与并行混音管线

1. **BYO 多根目录 FTS5 检索（`engine/audio/sfx_library.py` / `npm run audio:sfx`）**：
   - 公仓不含私有音频本体与私有静态索引；先用 `npm run audio:sfx -- init-config`、`npm run audio:sfx -- scan`、`npm run audio:sfx -- search` 与 `npm run audio:sfx -- status` 建立并检索本地/共享盘自有授权音效库。
   - 配置通过 `BEIMING_SFX_CONFIG`（默认 `~/.config/beiming/sfx.json`）声明多根目录，库根可由 `BEIMING_SFX_ROOT` 覆盖，本地 SQLite FTS5 数据库落于 `BEIMING_SFX_CACHE`（默认 `~/.cache/beiming/sfx`，不入仓）。
   - **显式许可白名单（Fail-Closed）**：仅允许 `cc0`、`byo-commercial`、`owner-confirmed`、`procedural-generated`、`mit`、`apache-2.0`；未知或空许可一律拒绝（合规边界见 `docs/rights/sfx-library.md`）。无外库环境（如 CI）下 `available()` 返回 `False`、`search()` 优雅返回空列表 `[]`，零网络请求。
2. **统一路由与渲染期锁文件（`engine/audio/resolve_sfx.py` + `audio.lock.json`）**：
   - **默认策略 `real_first`**（`BEIMING_SFX_POLICY=real_first`）：按 `tier1_byo`（本地 BYO FTS5 实录）→ `tier2_freesound`（Freesound CC0 实录）→ `tier3_procedural`（物理因果合成兜底）逐级解析。
   - **可选策略 `gpu_bne_first`**（`BEIMING_SFX_POLICY=gpu_bne_first`）：优先查 `.bne` 声库钩子（`tier1_bne`），未命中再依次回落 `tier1_byo` → `tier2_freesound` → `tier3_procedural`。
   - **准备期写锁 / 渲染期严读锁**：准备期调用 `prepare_audio_lock` 或 `resolve_sfx(..., lock_path=...)` 原子写入 `beiming.audio-lock/1` 格式的 `films/<名字>/audio.lock.json`（缓存落在 `films/<名字>/audio_cache` 或指定 `cache_dir`）；渲染期由统一出片自动注入 `BEIMING_AUDIO_LOCK`，声音脚本经 `resolve_from_lock_only` 严格读锁——**零网络、零扫盘、零重合成，按 SHA-256 逐文件 Fail-Closed 校验**；CI/离线场景设 `BEIMING_SFX_OFFLINE=1` 强锁离线。
3. **零拖慢并行混音管线（`engine/render/build.mjs` `mix@3`）**：
   - 统一出片 `npm run film -- build` 采用 `(mix → cuecheck) || video/pathtrace` 并行调度，混音与声画拍点核对不阻塞视频/路径追踪渲染。
   - 音频缓存键 `mix@3` 精确隔离声音源码、`engine/audio`、对白实录与 `audio.lock.json`（改画面不重混音、改声音不重渲画面）；单流排障时可设 `BEIMING_PIPELINE_SERIAL=1` 切回串行执行。

---

## 九条不可妥协的铁律（Hard Guardrails）

1. **因果本体门禁（Causal Ontology）**：每个声音必须归属「物理本体层 / 编码界面层 / 意象转译层」。无源机构（`power='passive'`，如手按圆珠笔、发条棘轮、冷兵器、木石机关）严禁混入电机/伺服词条、持续窄带谐波（`80–3000 Hz` 连续驻留 `sustained_tone_ms > 120 ms`）或 `np.tile` 死循环周期拼接（包络自相关 `loop_periodicity > 0.85`）。
2. **200 ms 响度时间积分（Temporal Integration）**：人耳按约 `200 ms` 窗积分声能（$\Delta L \approx 10\log_{10}(d/200\text{ ms})$），禁止将前景微动作裁成 `< 5 ms` 针尖脉冲；微细动作有效发声体须 `>= 12–30 ms` 或严格对齐画面真实运动帧长，并用 `tanh` 软膝托起中段包络体。
3. **洁净增益切片（Clean-Gain Slicing）**：峰值归一化会把切片本底白噪原样放大 $G\text{ dB}$。实录切片一律经 `library.load_slice(..., max_gain_db=20.0, max_out_floor_dbfs=-56.0)` 加载；超限说明切到了安静缝隙或微弱擦碰，必须改切主瞬态峰或换高信噪比素材，严禁裸调 `norm()` 硬抬底噪。
4. **焦点声像收束（POA & Shot Pan Cap）**：耳机听特写时声音跟视觉注意力落点（POA）走，不跟偏轴几何底座走。按景别硬限声像（`director.SHOT_PAN_CAP`：`macro ±0.12`、`close ±0.25`、`medium ±0.35`、`wide ±0.60`、`full ±0.80`），并确保逐 `100 ms` 有声窗左右差 `|L - R| <= 6 dB`。
5. **真画面逐镜元素与景别盘点铁律（Visual Frame Spotting over Text Summary）**：严禁只看文字梗概或分镜简表漏掉画面里的背景城市建筑、天空飞鸟、画外交通预警喇叭，或把已下载的车铃/踏板素材闲置、张冠李戴。拉片第一步必须直接核对画面渲染源码与抽帧静帧，逐镜列出**「三层环境构成（远景底床 `base_hum` + 主纹理 `primary_texture` + 生机点缀 `spot_life`）+ 物件远近画高占比 $h/H$」**（配套 `sfx_vocab.decompose_scene_ambience` 与 `editorial.build_layered_ambience`）。
6. **视觉占比驱动声学远近定律（Screen-Ratio Depth Law）**：同一声源在大远景（如 `$h/H \approx 1/12$`）、近景跟拍（`$h/H \approx 1/2$`）及摇臂远去（`$h/H \approx 1/7$`）之间，严禁共用静态电平或被逐事件归一化抹平动态；必须经 `director.screen_scale_to_distance` / `depth_gain_db`（或在 `couple_motion_trajectory`、`ThreeStemWorkstation.add_sfx / add_foley / add_foley_series` 传入 `screen_ratio`）自动拉开 **`8–16 dB` 远近电平差**、距离空气高频吸收与混响干湿比，并保留连击 `forces` 力度阶梯。
7. **双向乐效平衡与融合三板斧铁律（Bidirectional Music-SFX Balance & Three-Pillar Glue）**：既严禁配乐独占 `-14 LUFS` 淹没音效（`qa` 报 `music_dominance > +9.0 dB`），也严禁双重死压把配乐压到 **`-24 LUFS` 以下**沦为背景蚊子声（`qa` 报 `music_buried`：非静音 `music` 分轨低于总母带 `> 8.5 LU`）！有配乐叙事片的终混分轨黄金配比为 **`Music ≈ -15.8 ~ -17.8 LUFS`、`FX ≈ -15.5 ~ -17.5 LUFS`、`Foley ≈ -19 ~ -22 LUFS`、`AMB ≈ -22 ~ -25 LUFS`**（装饰 `UI ≈ -21 ~ -24 LUFS`；`FourStemWorkstation` / `ThreeStemWorkstation` / `HDRMixer` 默认 `music_ceiling_offset_db=-2.6`、`continuous_duck_db=1.8`、`set_music(..., target_lufs=-18.5)`）。全片靠**融合三板斧**实现“乐效双清、长在音乐里面”：① **互补 EQ 分槽（`sculpt_stem_eq`）**——`AMB` 让出 `< 115 Hz`（`110 Hz` 高通）与 `500–1800 Hz` 旋律核心区（`800 Hz, Q=0.75` `-3.0 dB` 凹槽），`SFX/Foley` 去低中频泥沼聚焦 `2–5.5 kHz` 瞬态咬合区，配乐保 100% 低中频基音仅做 `3.2 kHz` `-1.0 dB` 微凹槽与瞬态毫秒级微频带避让；② **推子音量曲线（Fader Riding，`volume_curve` / `curve_points`）**——随乐句呼吸与高潮转折平滑推拉各干线，拒绝全局一刀死压；③ **母带总线粘合压缩（SSL Bus Glue，`mixing.bus_glue_compress` + `mixing.master_chain`，分钟级长片用 `stream.master_chain` 峰值内存 `< 1.0 GB`）**——`25 ms` 慢起音保瞬态、`110 Hz` 侧链高通防低频抽吸、`1.5–3 dB`（上限 `3.2 dB`）软膝自适应压缩粘合声部 + 微峰值驯服将成片响度提至饱满有力的 **`-13.2 ~ -13.5 LUFS`**（`TP <= -1.5 dBTP`）而不损宏观动态 `LRA`（`5.5–9.5 LU`）。
8. **零手抄坐标：自动视觉遥测直绑角色声轨（Automatic Visual Telemetry & Actor Binding）**：运动声源禁止凭肉眼盲猜固定 `pan` 或电平！页面型作品在舞台脚本挂载 `engine/stage/telemetry.js` 的 `createAudioTelemetry`（三维 `projectThreeActor`、二维 `trackCanvasActor`）并在 `film.json` 设 `"audio": { "telemetry": true }` 自动导出 `kinematics.json`（`BEIMING_KINEMATICS`）；成品 MP4 用 `spotting.spot_from_video(video_path)` 流式提取；Python 侧用 `spotting.spot_from_kinematics` 与 `FourStemWorkstation.bind_actor` 自动完成连续声像、画高占比远近衰减与多普勒耦合。
9. **四干线对白共振峰精准挖槽、通用算法作曲导引与零跑调 Cover 闭环（Four-Stem Formant Pocket, Algorithmic Guide Composition & Zero-Detune Cover）**：含人声旁白/台词时严禁用宽带乘法 `music * duck[:, None]` 硬压配乐低音！一律调 `FourStemWorkstation.set_dialogue(...)`（底层 `director.carve_dialogue_pocket` 15 ms 前视零相位仅衰减配乐 `800–4200 Hz` 共振峰带，**`< 350 Hz` 大提琴与低音底盘 100% 零衰减**，通过 `qa` 的 `audio.dialogue` `1–4 kHz` `SNR >= +2.0 dB` 门禁；`film build` 自动发现 `dialogue.json` 构建配音并在 `mix` 末尾跑前置 `<运行目录>/audio/qa.json` 快败硬门）。AI 配乐禁止纯文本盲抽，亦严禁用原位死板和弦、机械音阶跑动、高潮前 `-240 dBFS` 硬断电或时域变速重采样（PCHIP 扭曲音高）！一律经 `engine.audio.composer` + `engine.audio.music_gen`（`npm run audio:music`）：① 按 6 类风格原型（`COMPOSER_STYLES`）规划功能/调式终止式与 Viterbi 四声部最小运动连接（上声部跳进 `<= 2.5 st`、零交叉），围绕单一 `4–6` 音核心动机做呈示/紧缩/调内模进/八度扩充对位，悬停段（`suspension`）保留 `-26 ~ -32 dBFS` 属泛音呼吸（Fermata Breath）+ `0.28–0.42 s` 弱起刮奏/滚奏引子（Anacrusis Pickup），片尾提前 `1.5–2.2 s` 落定主和弦余韵，`100%` `A4 = 440.0 Hz`（`0.0 cents` 失谐，可导出 `.mid`）；② 驱动 **Suno `v6` Cover**（`--provider suno --model v6`，`<15.5s` 或 `--pad-tail` 自动延展主和弦余韵防提前淡出，纯器乐省略 `lyrics`、绝不开 `max_mode`）或 **ACE-Step 1.5 Cover**（`--provider acestep`），返回后仅允许经 `music_gen.align_cover_pitch_locked`（恒定偏移或立体声身份锁相 STFT 相位声码器 `<= ±2.5%`）做 **`0.0 cents` 零跑调**拍点对齐。

---

## 五步标准决策流（Five-Stage Pipeline）

拿到镜头表（`film.json` / `events.json`）后严格按以下五步推进，严禁跳过前两步直接堆叠音频切片：

```text
① 拉片定调与四干线锁池 ──▶ ② BYO FTS5 / UCS 实录优先检索 · 物理初筛 · audio.lock.json 锁盘
                                                                    │
⑤ 双向乐效融合·互补EQ·音量曲线·SSL母带·(mix→cuecheck)||video 并行闭环 ◀── ④ 时值精裁·防疲劳·声像贴合 ◀── ③ 实录四层复合 / 物理合成
```

### 阶段 ①：自动视觉遥测、逐镜盘点、情绪导引配乐与四干线锁池（Visual Telemetry, Guide Score & Stem Planning）

1. **自动舞台遥测与真画面逐镜盘点（读渲染源码 + 遥测打点，禁只看文字梗概）**：页面型作品在渲染页接入 `engine/stage/telemetry.js`（`createAudioTelemetry` / `projectThreeActor` / `trackCanvasActor`）并在 `film.json` 设 `"audio": { "telemetry": true }`；成品 MP4 调 `spotting.spot_from_video(video_path)`，再经 `spotting.spot_from_kinematics(kin)` 自动提取切点、静置段、动作峰与角色轨迹。同时逐镜核对真实绘制源码与静帧，填清 `镜头 ｜ 三层环境（底床 base_hum + 主纹理 primary_texture + 生机点缀 spot_life）｜ 前景对象与画高占比 h/H ｜ 层级与动力源（passive/pneumatic/motorized/digital）｜ 严禁混入声族`，审计素材库零闲置漏编。
2. **算法电影作曲导引与零跑调 Suno `v6` / ACE-Step 1.5 Cover 配乐（`npm run audio:music` · `engine.audio.composer` · `engine.audio.music_gen`）**：调用 `plan_sections_from_film` 与 `build_guide_score(..., style=..., midi_out=...)`（底层 `composer.compose_film_score` + `render_score_wav`）合成 6 类风格（`cinematic_orchestral / chinese_chamber / anime_nostalgic / hitech_minimal / ink_poetic / playful_folk`）、Viterbi 平滑声部连接、单一 `4–6` 音动机发展、`-26 ~ -32 dBFS` 挂留泛音呼吸（Fermata Breath）+ 弱起引子与终章八度抬升的 `100%` `440 Hz` 立体声导引轨（及可选 `.mid`），再经 `audio:music -- build <作品>`（`--provider suno --model v6 [--pad-tail 4.0] [--negative-style ...]` 或 `--provider acestep`）生成 Cover 配乐，自动经 `align_cover_pitch_locked` 做 `0.0 cents` 零跑调拍点对齐并登记 D11 `aigc`。
3. **定《全片声音词典》**：将重复出现的动作与图形收敛为 4–8 个标准声音词元（Morpheme）。同类组件全片锁死同一词元；核心高潮镜头靠**同词元叠入高五度/八度泛音副层（`emphasis_layer=True`）并微抬 `+1.5 ~ 3.0 dB`**，绝不中途换词元。
4. **锁世界观、三层环境拆解与四干线配比（`vo / music / amb / fx+foley`）**：
   - 从六类世界观（`realistic` 写实、`semi_realistic` 半写实/积木、`hitech` 高科技拆解/HUD、`scifi` 科幻、`cartoon` 卡通、`poetic` 水墨写意）选定主调（见 `director.WORLD_PROFILES` 与 `sfx_vocab.WORLD_PALETTES`）。
   - 用 `sfx_vocab.decompose_scene_ambience(scene_desc, world=...)` 自动将复合场景（9 类原型 `SCENE_AMBIENCE_LAYERS`，如海岸小镇）拆成「远景底床 + 主纹理 + 间歇生机点缀」三层检索词；用 `sfx_vocab.classify_stem(cue_desc, world=...)` 判定干线归属。
   - 调用 `sfx_vocab.plan_film_sound_pool(spec_or_events, world=...)` 或 CLI `node tools/env/py.mjs tools/fetch_sfx.py --plan films/<名字>/film.json --world <world>` 一键输出含 `layers` 拆解的 `amb_pool / fx_pool / foley_pool` 候选检索方案。

### 阶段 ②：BYO FTS5 实录优先检索、UCS 拆词、物理初筛与 `audio.lock.json` 锁盘（BYO First, UCS Search, Forensic Judge & Lock）

1. **先走 BYO 多根目录 FTS5 + `resolve_sfx` 统一路由并落盘 `audio.lock.json`**：
   - 先运行 `npm run audio:sfx -- status` 检查本地 BYO 音效库与 FTS5 索引状态，未建库或增删素材后跑 `npm run audio:sfx -- scan`，再用 `npm run audio:sfx -- search "<关键词>" --norm-cat <分类>` 检索自有授权实录。
   - 准备期经 `engine/audio/resolve_sfx.py` 的 `prepare_audio_lock` 或 `resolve_sfx(..., lock_path="films/<名字>/audio.lock.json", policy="real_first")` 统一路由并原子写锁（需 `.bne` 优先时切 `policy="gpu_bne_first"` 或 `BEIMING_SFX_POLICY=gpu_bne_first`；离线/CI 设 `BEIMING_SFX_OFFLINE=1`）。
   - 渲染期脚本优先检测 `os.environ.get("BEIMING_AUDIO_LOCK")`，经 `resolve_from_lock_only(lock_path, cue_id)` 严读锁文件，保证零网络、零扫盘与 SHA-256 逐文件一致。
2. **三段式 UCS 拆词检索（补充 Freesound CC0 实录）**：不搜笼统表面词，按 `[物理发声机制/跨界借代物] + [尺度/近麦修饰词] + [hitech 放行词或 -motor/-synth 排除词]` 拆成两路：
   - **认知锚点词（Identity）**：搜物件本尊近麦干声（如 `ballpoint pen click`、`katana draw scabbard`）；
   - **跨界精密叠层词（Detail）**：搜高频机械或质感纹理（如 `pocket watch escapement`、`camera shutter dial`、`micrometer ratchet`）。
   - 调用 `sfx_vocab.search_by_world(query, world=..., top_n=8)`、`sfx_vocab.expand_for_freesound(query, max_queries=6, world=...)` 或 CLI `node tools/env/py.mjs tools/fetch_sfx.py --vocab "<词>" --world <world>` 反查 82 大类 / 753 子类 UCS v8.2.1 词表与 24 类复合配方。
3. **物理形态与本体双门禁初筛**：
   - 跑 `node tools/env/py.mjs -m engine.audio.sfx_judge <目录>`（或 `sfx_judge.extract_metrics(x, sr=48000)` / `judge_file` / `judge_wave`，亦可直接作为 `judge_fn` 传入 `resolve_sfx`）剔除伪升频（`< 11 kHz` 砖墙）、削波、50/60 Hz 电源哼声、大堂长混响（`rt20_s` 超限）、口技谐波污染，以及宽带非乐音原型的高频合成伪影（`> 6 kHz` 颗粒周期调制电嗡声 `hf_envelope_buzz <= 0.50–0.58` 与 `4–16 kHz` 窄带金属哨音尖刺 `hf_whistle_db <= 17.0–19.5 dB`；`metal_blade / sustained_tonal / tonal_ui / low_drone / mechanical` 自动豁免）；
   - 无源机构必调 `sfx_judge.judge_ontology(x, sr=48000, power='passive', name=..., tags=...)`；
   - 截取有效片段必调 `library.load_slice(src, t0, t1, max_gain_db=20.0, max_out_floor_dbfs=-56.0)`。

### 阶段 ③：实录四层复合 / 物理因果与风格化合成（Hybrid Foley & Procedural Synthesis）

- **首选实录四层超真实构建（微距特写 / 写实器物）**：
  - `Identity`（原调 `±1.5 st` 保辨识度）+ `Detail`（`1.9–2.6 kHz` 高通精密齿尖咬合）+ `Body`（冲击点哈斯延后 `1.8–2.5 ms` 的腔体重量与管腔微反射，不掩蔽主瞬态）+ `Space`（微距极短早期反射 `wet <= 0.12`）。
  - 机关卡扣调 `foley.composite_mechanism`；步进齿轮转动调 `foley.precision_gear_turn`（加速拨齿 → `hover_ms` 蓄力悬停 → 双阶落锁 `KA-TA!`）；四段通用复合调 `foley.layer_event`；大幅降调做巨物必走 `foley.shift_material(x, semitones, preserve_msi=0.6)` 保住 `> 2.8 kHz` 表面接触脆度。
- **实录缺失或需参数连续耦合时走全带宽（`0–20 kHz`）物理建模与风格化合成（`engine.audio.procedural` / `director`）**：
  - **刚体共振撞击**：`procedural.modal_impact`（内置 `MATERIAL_MODES` 7 类材质，支持实录瞬态 `exciter_sample` 混合激励、`key` 调性吸附，以及 `radiation='accel'` 二阶接触力差分远场加速度辐射，`-12 dB/oct` 滤除 `< 100 Hz` 软敲浑浊位移隆隆声；`radiation='disp'` 保持逐样本兼容）；
  - **双刃剪刀行进式裁切（纸张/卡纸/丝绸/锡箔）**：`procedural.shearing_cut`（内置 `SHEAR_MATERIALS = ('xuan_paper', 'cardstock', 'craft_paper', 'silk_fabric', 'thin_foil')` 与 `SHEAR_STROKES = ('full', 'medium', 'tip_snip')`；随交点 $u(t)$ 推向刀尖，有效悬臂刃长 $L_{\text{free}}(t) = L_0(1 - 0.68u(t))$ 缩短驱动双刃金属斜面粘滑摩擦共振连续上扬 `嚓——`［零钟鸣铃音、零窄带哨音］+ 非齐次泊松纤维逐根微断裂级联［亚 `0.35 ms` 零直流脉冲核，`hf_envelope_buzz < 0.30`］+ 行程末端 `< 8 ms` 强阻尼双尖闭合与断口释能 `咔` + `3.5 kHz` `-2.5 dB` 耳道舒适凹槽；支持 1D/2D 实录剪纸切片 `exciter_sample` 60%/40% 有机混合拟音，严禁用 `t=0` 的 `modal_impact('metal_plate')` + 白噪咔嗒假冒剪刀）；
  - **三维曲折闪电与滚雷**：`procedural.thunder_strike`（内置 `THUNDER_GEOMETRIES = ('overhead', 'diagonal', 'distant_roll')`；Few 1969 三维梯级先导 + `branches` 分叉，双耳精确推迟到达、偶极双极性 N 波冲击子、4 层 ISO 9613-1 大气吸收与 `strokes` 二次回击）；
  - **杯壶时变腔体注水**：`procedural.pouring_vessel`（幂律 `0.6–4.5 mm` Minnaert 微气泡流 + `2–19.2 kHz` 飞溅湍流激励时变四分之一波长闭底圆筒空气柱 `L_eff(t) = height_cm*(1-fill(t)) + 0.61*radius_cm` 前三阶奇次共振模态，共振峰随液位单调上扬）；
  - **圆片弹跳与欧拉盘滚振**：`procedural.bouncing_disc`（内置 `DISC_MATERIALS = ('coin_brass', 'coin_silver', 'jade_token', 'stone_go')`；简并分裂双音闪烁直达 `16–19 kHz` + 几何递减弹跳 + Moffatt 欧拉盘有限时间奇点加速滚振 `22 -> 95 Hz` + 平拍压桌止音）；
  - **超音速弹道 N 波与激波爆破**：`procedural.shock_blast`（内置 `BLAST_KINDS = ('firework', 'cannon', 'cork_pop', 'whip_crack')`；`mach_crack=True` 前导弹道 N 波脆裂 + Friedlander 冲击波超压 + `2.5–6.5 ms` 地面反射凹口 + 全带宽尾迹）；
  - **随机粒子群散落**：`procedural.phisem_particles`（内置 `PHISEM_MATERIALS` 6 类粒子碰撞能量模型，支持逐样本 `density` 曲线）；
  - **流体涡街破空**：`procedural.aerodynamic_whoosh`（内置 `WHOOSH_PROFILES` 4 类廓形，Strouhal 频率耦合 `speed_curve`、增益服从 $v^3$ 功率律）；
  - **水下与水墨气泡**：`procedural.minnaert_bubbles`（Minnaert $f_0 \approx 3.26/r_0$ 基频与破裂上滑 `chirp`）；
  - **卡通夸张原语**：`procedural.stylized_cartoon`（内置 `CARTOON_KINDS`：`boing / pop / zip / blink / slide_up / slide_down / bonk`）；
  - **高科技 HUD 标注**：矢量走线用 `director.hitech_laser_trace`（内置 `3.5 kHz` `-6.5 dB` 耳道敏感区凹槽防扎耳），弹窗用 `director.hitech_micro_beep`，实体工程划线用 `director.subtle_precision_cue`。

### 阶段 ④：时值精裁、切点微过渡、三级防疲劳与动态声像贴合（Smart Editorial & Spatial Coupling）

1. **时值服从画面生命周期（`editorial.smart_edit_clip`）**：
   - 过程性音效（`mode='sustained'`：摩擦、旋拧、扫描）长于画面动作 `visual_dur` 时保留 `anchor` 前导、在 `anchor + visual_dur` 精裁并按 `release_shape`（`'cosine'` 或 `'exp'`）施加阻尼淡出（可叠 `stop_transient` 停止帧制动微咔）；短于画面时走非周期随机偏移等功率交叉淡化延展（**严禁 `np.tile`**）。
   - 冲击余韵音效（`mode='impulsive'`：钟鸣、拔剑）保留自然衰减，传入 `next_cut_in_s` 时在硬切点前平滑收尾防跨场穿帮（底层短裁亦可调 `director.fit_to_span`）。
2. **场景切换接缝纪律（`55 ms` 硬切 vs. 蒙太奇声桥）**：
   - 空间硬切（如室外切室内）环境声默认做 **`40–65 ms`（标准 `55 ms`）等功率微交叉淡化**（消除切点爆音且不串场）；仅在蒙太奇或情绪延宕时显式用长交叉淡化（`0.85 s`）或 `j_cut` / `l_cut`（`ThreeStemWorkstation.set_scenes` / `HDRMixer.add_scene_ambience`）。
3. **连续动作三级防疲劳与 IOI 自动收尾（`editorial.schedule_action_series`）**：
   - 制式界面刻度用 `policy='uniform'`；连续拳击、脚步、挥砍、拼插用 `policy='anti_fatigue'`（底层驱动 `foley.ActionVariationDeck`）：① 多 Take 洗牌不连号 → ② 随动作力度 `force` 叠 `accent_takes` 副层 → ③ 单样本保 MSI 微移调（相邻音高差 `>= 0.35 st`），并根据相邻间隔（IOI）在高密连击时自动收紧前序尾音与低频淤积、最后一击（`isFinisher=True`）完整释放余韵。
4. **P-Center 对齐、遥测角色直绑与运动轨迹三维贴合（`FourStemWorkstation.bind_actor`、`editorial.couple_motion_trajectory` & `director.screen_scale_to_distance`）**：
   - 离散瞬态用 `library.sync_anchor` / `foley.place_anchored` 将感知冲击中心钉在画面结果帧（早于结果帧 `<= 10 ms`、晚于结果帧 `<= 1` 帧）。
   - 已挂载舞台遥测的角色直接调 `ws.bind_actor(kin, actor_id, wave, ...)` 零手写坐标完成绑定；手动轨迹或跨景别远近声源传入 `screen_ratio`（标量、`[(t, ratio), ...]` 关键帧或曲线，默认 `ref_ratio=0.45 -> ref_dist_m=1.8 m`）、`pan_keyframes`、`x_curve`、`depth_curve`、`speed_curve` 或 `cues.Track`，一次性合成受 `SHOT_PAN_CAP` 约束的连续等功率 Pan + `8–16 dB` 远近距离衰减（`depth_gain_db`）+ 距离空气高频吸收 + `POA_PRESETS` 混响干湿比 + 径向多普勒频移 + 中心掠过音量峰（Fly-by Envelope）。
   - 复合环境轨用 `editorial.build_layered_ambience(dur, base_bed=..., texture_bed=..., spot_events=...)` 将远景底噪、主环境纹理与带方位/远近的生机点缀（如海鸥）合成为单声道兼容的立体声环境床。

### 阶段 ⑤：四干线对白共振峰融合、双向乐效平衡与短/长片 SSL 母带闭环（Four-Stem Glue Mix, Streaming Mastering & QA Loop）

1. **四干线工作台、共振峰挖槽与黄金分轨配比（`editorial.FourStemWorkstation` / `director.HDRMixer` / `mixing.master_chain` / `stream.master_chain`）**：
   - **对白共振峰零相位让位（`ws.set_dialogue` / `director.carve_dialogue_pocket`）**：作品含 `dialogue.json` 时 `film build` 自动构建配音并注入 `BEIMING_DIALOGUE_DIR`；在声音脚本调 `ws.set_dialogue(voice_wav, voice_json=..., target_lufs=-16.0, formant_duck_db=4.2)`，自动完成有声窗 `-16.0 LUFS` 定标、`sculpt_stem_eq` 人声清晰度雕塑与 15 ms 前视零相位挖槽（配乐仅挖 `800–4200 Hz`，`< 350 Hz` 低频底盘零衰减；导出 `stems/vo.wav`）。
   - **双向黄金配比与推子曲线（Fader Riding）**：调用 `set_scenes(..., curve_points=...)` 与 `set_music(wave, key='D', music_focus_windows=..., music_ceiling_offset_db=-2.6, continuous_duck_db=1.8, target_lufs=-18.5, curve_points=...)`（或独立调 `director.volume_curve(n, points, dur=..., sr=48000, smooth=True)` 生成分贝域余弦平滑曲线）：让有配乐叙事片终混分轨稳定落在 **`VO ≈ -16.0 LUFS（有声窗）`、`Music ≈ -15.8 ~ -17.8 LUFS`、`FX ≈ -15.5 ~ -17.5 LUFS`、`Foley ≈ -19 ~ -22 LUFS`、`AMB ≈ -22 ~ -25 LUFS`**；随乐句起势平滑收低环境声、关键瞬态微避让后立即回弹，悬停留白保留挂留和弦呼吸（Musical Breath），尾声高潮窗平滑推向全片情绪顶点。
   - **互补 EQ 分槽（`glue_eq=True` / `director.sculpt_stem_eq`）与微动态避让**：`VO` 做 `85 Hz` 高通 + `-1.8 dB @ 240 Hz` + `+1.2 dB @ 3.0 kHz` + `-1.0 dB @ 7.2 kHz`；`AMB` 做 `110 Hz` 高通 + `800 Hz (Q=0.75)` `-3.0 dB` 暖中频凹槽把 `500–1800 Hz` 旋律和声核心区让给配乐；`Foley`（`130 Hz` 高通 + `320 Hz` `-2.0 dB`）与 `FX`（`30 Hz` 清底保 `55–140 Hz` 滚雷/灯塔胸腔感 + `280 Hz` `-2.2 dB` 去泥沼）聚焦 `2.0–5.5 kHz` 清脆触感区；配乐完整保留 `80–600 Hz` 温暖基音，仅在 `3.2 kHz` 稳态微让 `-1.0 dB` 及前景瞬态 `120–200 ms` 窗在 `2.0–5.0 kHz` 轻柔让位（`continuous_duck_db=1.8`），辅以 `screen_ratio` 远近纵深、`add_foley_series` 连击力度阶梯、`hero` 峰值前负空间（`carve_negative_space`）与 Murch 2.5 聚簇裁剪。
   - **SSL 总线粘合压缩与短/长片透明母带收口（`mixing.master_chain` / 长片 `stream.master_chain`）**：① `28 Hz` 次声清理 + `< 100 Hz` 零相位 M/S 低频收紧；② 自适应阈值 `bus_glue_compress`（`attack_ms=25.0` 慢起音完整放过前 `20 ms` 拨弦与拟音瞬态、`release_ms=160.0`、`sc_hpf_hz=110.0` 侧链高通防低频抽吸、`knee_db=6.0`、峰值衰减 `1.5–3.2 dB` 粘合干线）；③ 奇次 C² 软膝微峰值驯服（削孤立毛刺 `1.0–1.5 dB`）+ 自适应 `+0.5 dB @ 10 kHz` 空气光泽；④ `loudness_to` 一次收口至饱满响度 **`-13.2 ~ -13.5 LUFS`**（仍在交付档位 `-14 ± 1 LU` 内，真峰值 `<= -1.5 dBTP`，全片 `LRA` 保持 `5.5–9.5 LU` 不压扁宏观动态）；分钟级（如 10 分钟）长片改用 `stream.Bus` + `stream.master_chain(..., chunk_s=10.0)` 跨分块保状态原地处理（10 分钟立体声峰值内存 `< 1.0 GB`）；导出分轨写 `BEIMING_AUDIO_STEMS` 并逐一施加 4× 过采样真峰值限幅；视频封装直接编码 AAC，严禁二次跑 `loudnorm`。
2. **机器 QA（含 `film build` 前置快败门与并行管线）+ `?preview=1` 分轨实时调片 + 盲听十问 + 四步取证迭代**：
   - 先跑机器门禁：`python -m engine.audio.qa --fail-on-warn` / `npm run audio:qa`（`engine/render/build.mjs` 在 `mix@3` 步骤自动注入 `BEIMING_AUDIO_LOCK` 并跑前置硬门写 `<运行目录>/audio/qa.json`，与视频渲染按 `(mix → cuecheck) || video/pathtrace` 并行推进，排障可设 `BEIMING_PIPELINE_SERIAL=1`；硬门核验响度、真峰值、单声道兼容、逐 100 ms 窗 `audio.balance`、切点 `audio.cuts`、频段 `audio.bands`、对白清晰度 `audio.dialogue`［`1–4 kHz` `SNR >= +2.0 dB`］、分轨窥视信噪比 `audio.masking`［普通事件 `>= -5.0 dB`、`hero >= -1.0 dB`］，以及**双向乐效平衡守卫**：零 `music_dominance`［`<= +9.0 dB`］且零 `music_buried`［`music` 低于母带 `<= 8.5 LU`］）与 `python -m engine.audio.cuecheck` / `npm run audio:cuecheck`。
   - 本地实时带声分轨调片：`npm run serve`（`node engine/render/serve.mjs [--port 8080] [--root <目录>] [--no-preview] [--json]`），浏览器打开 `http://127.0.0.1:8080/films/<名字>/?preview=1` 开启 WebAudio 声卡相位锁定预览条（`Space` 播放/暂停、`←/→` 逐帧步进、`[/]` 跳镜头切点、`L` 循环、`amb/fx/foley/music/vo/ui` 分轨实时无咔嗒 Mute/Solo 与 `↻ 重混声音` 热重载）。
   - 过「盲听十问」：**① 因**（零异源动力，真画面三层环境与动作零漏项）· **② 闻**（关键音效特征频带对同期饱满配乐具清晰正信噪比，微动作高于声床 `>= 12 dB`）· **③ 像**（分层物理质感）· **④ 净**（安静段与起落边缘零底噪嘶声）· **⑤ 位**（特写稳在焦点，远景↔近景拉开 `>= 8 dB` 纵深）· **⑥ 准**（P-Center 咬死结果帧）· **⑦ 一**（同组件同词元、重点叠层）· **⑧ 融**（配乐饱满在线 `-15.8 ~ -17.8 LUFS` 不被死压，靠互补 EQ、音量曲线与 SSL 总线粘合与音效融为一体，悬停呼吸自然、片尾上扬且 `LRA 5.5–9.5 LU` 动态舒展）· **⑨ 耳**（`2.8–4.6 kHz` 不扎耳、无低频抽吸、手机外放温润响亮）· **⑩ 交**（QA `--fail-on-warn` 0 告警 + 历次问题时间码 100% 回归通过）。
   - 收到主观听感问题时执行**四步取证**：查翻译表转物理指标 → 按时间码拆轨查 `raw_pk / gain_db / pan / L-R RMS` → 痛点时间码写进脚本自动回归断言 → 二次踩坑沉入公共库护栏。

---

## 参考资料导航（Progressive Disclosure）

- **五段管线精确函数签名、BYO / `resolve_sfx` / `audio.lock.json` 冷启动模板与听感排障速查**：必读 [references/five-stage-recipes.md](./references/five-stage-recipes.md)。
- **仓库工艺与合规文档**：声音工艺规范 `routes/directing/craft/sound.md`、UCS 全量词表速查 `routes/directing/craft/sfx-vocab.md`、声学理论手册 `docs/audio/SOUND-THEORY.md` 与 BYO 音效库许可边界 `docs/rights/sfx-library.md`。
