# engine/production · 作品描述、时间轴、状态与创作闸门

一部作品只有一份描述：`films/<名>/film.json`（v2）。镜头表与事件表是唯一的时间源，整数帧是唯一的时间单位，秒只由 帧 / fps 推出；交付规格只引用档位；作品走到哪一步，由审片记录与运行记录现算。页面、声音脚本、QA、出片编排都从这里读，不各写一份时间。

| 文件 | 做什么 |
|---|---|
| `film.js` | film.json v2 的校验、v1 升级、改切点、QA 期望值、与 ProjectSpec 互转；命令行入口 |
| `film.schema.json` | film.json v2 的 JSON Schema（给编辑器与 agent 看结构；规则以 `film.js` 为准） |
| `profiles.json` | 交付档位（决策 D07）：规格与 QA 检测阈值，机器 QA 直接读这一份 |
| `timeline.js` | 帧 ↔ 秒、镜头局部帧、切点、改切点（ripple / roll）、三种节拍写法、签名、页面读 film.json 的 `pageTiming`；纯函数，浏览器也能用 |
| `review.js` | 审片记录 `films/<名>/review/<闸>-<日期>.json` 的生成、校验、读取与每道闸的结论 |
| `state.js` | 状态机 draft → look-approved → animatic-approved → rendered → qa-passed → accepted；闸门判定；运行记录与 QA 报告校验 |
| `project.js` | ProjectSpec 与 RenderResult 的契约校验（T01）；路线取自注册表；RenderResult 的人工评审与 QA 证据规则 |
| `routes.js` | 路线注册表（`routes/routes.json`，缺省内置 a / b / c / d） |
| `vocab.js` | 审片、评分与问题条目的取值表（叶子模块） |
| `io.js` | 原子写、独占新建、sha256、JSON 读取与稳定排版 |
| `cli.js` | `film.js` 的命令行实现（命令约定用 `core/foundation/cli.mjs`，见 `docs/CLI.md`） |

共享资产（造型、角色、底板、字体）的 id 与 sha256 在 `engine/assets/manifest.js`；闸门与审片的操作说明在 `docs/creative-review/`。

## 1. film.json v2

```json
{
  "schemaVersion": 2, "id": "chendu", "title": "晨渡", "route": "a", "backend": "three",
  "output": { "profile": "web-1080p24", "width": 1920, "height": 1080, "fps": 24, "frameCount": 192 },
  "shots": [
    { "id": "S1", "in": 0, "out": 96, "module": "shots/s1/shot.js", "evaluation": "absolute", "tracks": [{ "id": "kun", "step": 3 }], "actorClockOrigin": { "kun": 0 } },
    { "id": "S2", "in": 96, "out": 192, "module": "shots/s2/shot.js", "evaluation": "absolute" }
  ],
  "events": [ { "id": "kun.rise", "frame": 130, "shot": "S2", "audio": "kun_breath", "visual": "鲲背出水" } ],
  "audio": { "mode": "script", "script": "audio/sound.py" },
  "deliveries": ["web-1080p24"],
  "style": { "id": "beiming-original", "version": 1, "baseline": "../../media/shot_7.6.jpg" },
  "assets": ["model:kun@v1", "plate:sky_dawn", "local:assets/far_hills.png"],
  "credits": [ { "what": "字体子集 Noto Sans SC", "owner": "Adobe / Google", "license": "OFL-1.1", "source": "fonts/LICENSE.md" } ],
  "aigc": { "contains": true, "kinds": ["visual"], "note": "远山底板由图像模型生成后手工整理" },
  "gates": { "look": "required", "animatic": "required", "final": "required" },
  "qa": { "intentional": [ { "kind": "black", "from": 186, "to": 192, "reason": "片尾黑场" } ] }
}
```

| 字段 | 规则 |
|---|---|
| `route` / `backend` | 注册表 id：`a`（`three` / `webgpu`）、`b`（`native`）、`c`（`canvas` / `svg` / `dom` / `three` / `webgl` / `webgpu`）、`d`（`pathtrace`）。别名 beiming、r3d、a-webgl、d-pathtrace、pathtrace… 能读，但提示改成规范值 |
| `output` | `profile` 必填，宽、高、帧率必须等于档位；`frameCount` 是时长的唯一来源。新作品默认 `web-1080p24`；`beiming-1040p24` 只给《北冥》样片 |
| `shots` | 半开区间 `[in, out)`，首尾相接，正好覆盖 `[0, frameCount)`；切点要落在本镜各轨道一拍 n 的公倍数帧（`tracks[].step`、`actorClockOrigin`），否则提示 `cut-off-step`。作品必填；模版可以不写（`new-film` 生成作品时补整片一个镜头 `S1`，`check --template` 按同一口径读） |
| `dependencies` / `seed` / `globalParams` | 增量缓存的输入（[第 2 节](#2-时间)）：镜头的 `dependencies` 七项（`clock`、`priorState`、`sharedAssets`、`randomStream`、`audio`、`globalParams`、`overlayIsolated`），写错类型、`priorState` 引用不存在的镜头判错（`shot-dependencies-invalid`）；镜头的 `overlay` / `subtitles` / `prices` 是叠加层内容（声明 `overlayIsolated: true` 后只改它们只重做叠加层）；镜头与片级的 `seed` 必须是整数；片级 `globalParams` 是对象。不写这些字段也能出片，只是改稿时按保守口径重渲 |
| `events` | `frame` 是结果帧（看见或听见的那一帧），必须落在 `shot` 里；`end` 不含；写了 `beat` 就必须与 `frame` 同源（第 b 拍所在帧取 floor）；声音写 `audio`（声音表的 cue id：英文字母、数字和 `. _ : -`，如 `bell.glass`；中文说明写进 `visual` / `desc`）。`sync` 与机器 QA 同口径：不写 = 起音对结果帧的硬门，`lip` 口型类可晚 2 帧，`soft` 缓起类超出只记注意，`none` 不查（铺底、渐入） |
| `qa` | 机器 QA 段（`tools/qa` 读它，[QA-GATE.md](../../docs/quality/QA-GATE.md)）：`intentional` 是刻意的静帧、黑场、闪白（`{ kind, from, to, reason }`，半开区间、写理由；是设计声明，不是豁免）；`safeArea` / `texts` / `visual` / `sync` / `plates` / `projection` 按键覆盖档位阈值（键名必须是档位里有的）；`clearColor`；`waivers` 是用户批准的 QA 豁免（`approvedBy`、`quote`、`source` 必填，不能是 agent）。改切点时 `intentional` 与豁免帧段跟着镜头走；`intentional[].shot` 写了就必须落在那一镜里（`qa-intentional-outside-shot`），跨切点的不写 `shot` |
| `timeline` | 节拍三种写法只能用一种：`sections`（按 BPM 分段，`start` 为整数帧）、`beats`（逐拍帧表）、`bars`（小节数组，每小节逐拍帧数）。`drive: "beat"` 时必填（C 路线写 `tempo`） |
| `tempo` / `cues` | C 路线页面的节拍写法（`routes/c-style/template`）：`tempo` 是 `engine/core/tempo.js` 的段落表 `[{ id, t0, bpm, meter }]`（`t0` 秒，必须落在整帧），`cues` 是画面打点 `{ 名字: [段落, 小节, 拍, 拍内分数] }`。与 `timeline` 只能写一种。校验用页面的同一公式（`createTempo().at`）：每个打点要落在整帧（容差 1e-4 帧，与页面自检相同）、在片长之内，段落存在、拍号不超出小节 |
| `audio` | `mode`：`script`（声音脚本）、`wav`（现成混音）、`none`、`native`（B 路线）。`targetLUFS` 省略时取档位值。`erb: { "enabled": true }` 打开拟音的 ERB 来源（`engine/audio/erb_foley.py`，缺省关闭）。`telemetry`（布尔，缺省 false）与 `telemetryScale`（1–32，缺省 8）按需开启画面遥测；`dialogue`（布尔，缺省 true）控制 `dialogue.json` 自动构建；`qa`（布尔，缺省 true；或 `{ strictMasking?, preciseWindow? }`）控制前置声音 QA 门禁与细项 |
| `deliveries` | 档位 id；帧率与画幅比必须与渲染档相同（换帧率、换画幅要另一份描述） |
| `style` | A 路线必填（含视觉基准）；look 认可冻结 id 与 version |
| `assets` | 资产 id，按 `engine/assets/manifest.js` 的注册表核对存在与哈希；作品自带的文件写 `local:<相对路径>` |
| `credits` / `aigc` | 必填：署名与许可（没有写 `[]`）；`aigc.contains` 必填布尔，为 true 时 `note` 必填，`kinds` 写含哪类（`visual` 含 AI 生成画面、`voice` 配音为 AI 合成、`music` 配乐含 AI 生成，缺省 `visual`），`tools` 可选写生成工具名数组（写进隐式标识的人读说明），出片编排据此写片尾显式标识与 mp4 comment 隐式标识（决策 D11，`core/foundation/aigc.mjs`） |
| `gates` | 只能全开；跳过某一关要在 `review/` 记录用户原话的豁免 |
| `native` / `pathtrace` / `cuecheck` | B 路线的原生段；D 路线的物理路径追踪段（`preset`、`spp`、`animaticSpp`、`denoise`、`seed`、`shotSpp`、`overlay`）；A / C / D 路线的拍点核对段 |
| `mirror` | 只给描述冻结样片的镜像作品（`films/beiming-10s`）：路径相对仓库根，`frozen: true` 时不许写回切点 |
| `next` | 模版专用：新建后的下一步命令（格式同 `routes/routes.json` 的 `next`），`new-film` 生成作品时去掉；作品里写了只提示 |

不允许出现没有消费者的时间字段（`orphan-time-field`，判错）：时间只写在 `shots[].in / out`、`events[].frame / end`、`qa.intentional[].from / to`、`qa.waivers[].frames`、`timeline`（C 路线是 `tempo` + `cues`）与 `posterFrame`。白名单之外的字段，只要名字像时间就判错，不管写在顶层、镜头、事件、`output` 还是 `qa` 段：常见时间名本身（`poster`、`dur`、`duration`、`t`、`t0`、`start`、`at`、`delay`、`fps`、`tempo`…）；最后一段是时间单位（`startSec`、`durationMs`、`holdSec`、`fadeFrames`、`startTime`、`beatSec`）；`t` 加大写或数字开头（`tStart`、`t_end`）；时间动词加时刻或长度（`fadeIn`、`cutAt`、`inPoint`、`frameCount`）。字段名按 camelCase / 下划线切段再判，`items`、`endCard`、`fadeColor`、`startScale` 这类不会误判；值是布尔的不算。规则实现与测试：`film.js` 的 `isTimeLikeField`、`tests/production/film.test.mjs`。其他未知字段只提示。完整字段见 `film.schema.json`。

**v1 迁移**：`check` 要求 v2。没有 `schemaVersion` 的 v1 记录 `{ route, title, dur, fps, size, native?, poster?, cuecheck? }` 用 `node engine/production/film.js upgrade <作品> --write` 显式迁移（`frameCount = round(dur × fps)`，默认整片一个镜头）。按迁移命令的提示补齐字段后再运行 `check`。v2 里可以暂留 `dur` / `fps` / `size` 作兼容镜像（给还没改读 film.js 的旧工具），但必须与 `output` 一致。早期 v2 草稿的旧写法（顶层 `holds`、`sync: true / false`、事件里的 `cue`）判错并给出搬法，`upgrade --write` 自动换成现行写法（库：`migrateV2`）。

## 2. 时间

- 帧 ↔ 秒：`frameToSeconds(f, fps)`；`secondsToFrame(t, fps, mode)` 的 `mode` 写明取整：`floor`（t 所在的那一帧：声音落点、画面先到）、`ceil`（t ≥ T 的第一帧：阈值事件「从 T 起出现」）、`round`、`exact`（不落整帧就抛错）。
- 镜头：`shotAt(film, f)`、`localFrame(film, f)` → `{ shot, local }`、`globalFrame(film, id, local)`、`cutList(film)`；给 `engine/stage/film.js` 的 `run({ shots })` 用 `stageShots(film, byId)`。
- 页面：`pageTiming(json)` 是页面读 film.json 的统一入口（v1 / v2）：`DUR`（`window.DUR = timing.DUR` 满足页面约定 v1 的 `round(DUR × fps) = frameCount`）、`shots[]`（起止秒）、`at(t)` → `{ shot, local, frame, localFrame }`、`event(id).t`。页面不在代码里另写切点与事件的秒数：改一个镜头的 `out`，页面跟着变。
- 改切点：`node engine/production/film.js retime <作品> --shot <id> --out <帧> [--mode ripple|roll] [--write]`。
  - `ripple`：本镜之后的镜头、事件、刻意画面与豁免帧段（`qa`）、海报帧与角色时钟起点整体平移，总帧数随之变；节拍主导的片子拒绝 ripple。
  - `roll`：只挪本镜与下一镜之间的切点，总帧数不变。
  - 贴着切点的事件跟着切点走：本镜里 `end` 等于旧出点的（整镜铺底）改到新出点；roll 时下一镜落在旧切点上的事件与从切点起算的角色时钟改到新切点。会让事件落到镜头外的改动一律拒绝（exit 4），不替你删改。
  - 刻意画面与豁免帧段（`qa`）同一规则：roll 时新旧切点之间那几帧换了镜头，贴着切点的区间那一端跟着切点走；整段让给另一镜的、不贴切点却碰到这几帧的一律拒绝（不让「S2 的刻意黑场」静默落进 S1）；跨过新旧两个切点的不动。
- 签名：`timingSignature`（切点）、`eventsSignature`（事件）给闸门判断「认可之后改没改」；`shotSignature(film, id, context)` 是镜头的依赖感知签名，给镜头级缓存键，默认保守（Fail-Closed）：镜头在片中的位置、全局事件帧、前序镜头的摘要都算进去，只有 `dependencies.clock: "local"` 的镜头才与位置无关（只平移不改内容的镜头不重渲）。
- 镜头时钟：镜头写 `clockOriginFrame`（非负整数帧）声明固定的时钟原点，页面经 `pageTiming(json).at(t).clockT` 取镜头时钟秒 =（镜头内帧 + 原点）/ fps，只交给场景的 `update`。配合 `dependencies.clock: "local"` 与源码审计（`proveShotLocalClock`）：`update` 读了时钟形参的镜头，只有声明了原点、且整份源码证明页面传的是 `clockT` 才算局部时钟。`retime` 的 ripple 不动原点，所以前面的镜头改长度、增删镜头，本镜的画面与缓存键都不变。
- 增量缓存（`engine/production/incremental.js`）：`resolveShotDependencies`（镜头的有效依赖）、`shotLayerSignatures`（画面层 / 叠加层 / 合并三个 SHA-256）、`filmIncrementalDigest`（整片摘要，`engine/render/build.mjs` 的 `pageTrees` 把它并进缓存键）、`planIncrementalInvalidation(before, after)`（改稿前后的失效计划：整镜重渲 / 只重做叠加层 / 复用）。没声明依赖的镜头一律按「依赖全局」算：宁可重算，不静默复用脏缓存。顺序镜头链只带前序的定长摘要，镜头再多签名也不会翻倍膨胀。
- 节拍：`beatGrid(timeline, { fps, frameCount })` 把三种写法统一成拍点帧表；`frameOfBeat`、`beatAt`、`beatOf`、`offGrid`（不落整帧的拍点）。与 `engine/core/tempo.js` 同一公式：页面读 film.json 的 `timeline.sections` 时用 `createTempoFromFrames`，事件帧用 `tempo.frame(段, 小节, 拍, 拍内分数)`。

## 3. 交付档位与 QA 期望值

`profiles.json`（`schemaVersion` 2）是交付档位的唯一权威表，机器 QA（`tools/qa/lib/profiles.mjs`）直接读它、不需要兜底（仓库检查 `spec.profiles` 守住）。每个档位完整展开、不做继承：

| 段 | 内容 |
|---|---|
| `video` | `width`、`height`、`fps`、`cfr`、`codec`、`profiles`（H.264 档次）、`maxLevel`、`pixFmt`、`sar`、`fieldOrder`、`color { range, matrix, primaries, transfer }`（BT.709 限范围） |
| `audio` | `codec`、`aacProfile`、`sampleRate`、`channels`、`channelLayout`、`loudness { integrated, tolerance, truePeak, measure }`（D07：−14 ±1 LU；广播档 −23 ±0.5；真峰值一律 ≤ −1.0 dBTP） |
| `container` | `formats`、`faststart` |
| `safeArea` | `title` / `action` 每边比例：16:9 按 EBU R95（5% / 3.5%），竖屏按平台界面的保守交集 |
| `texts` / `visual` / `plates` / `projection` / `sync` / `aigc` | 机器 QA 的判定阈值，键名与含义见 [QA-GATE.md](../../docs/quality/QA-GATE.md)；作品可在 film.json 的 `qa` 段按键覆盖 |

`node engine/production/film.js expect <作品> [--json]`（库：`qaExpectations(film)`；档位叠加作品 `qa` 段用 `effectiveProfile(film)`，与 QA 的 `resolveProfile` 同一规则）给出这部片 QA 要比的全部数：ffprobe 应有的字段值、帧数与时长、切点、事件帧与秒（`needsSound` 与 QA 判断一致）、刻意画面、豁免、响度窗口、安全区、换成本片帧数的阈值（例如文字最短停留 0.8 秒 = 20 帧、静帧 0.5 秒 = 12 帧 @24 fps）、AIGC 标识。改一个镜头的 `out`，这里的帧数、切点、事件、刻意画面随之变化。

## 4. 创作闸门与状态

三道闸 look → animatic → final（另有只记录的 structure），对应 `routes/directing/DIRECTING.md` 的 ⛔2、⛔3、⛔4（⛔1）。film.json 写了 `"flow": 1` 的新片走看片流程，走到哪一步、放不放行、下一步是什么只由 `flow.js` 的 `flowStatus` 判，状态机、出片编排和送审页都用它。规则、命令与 agent 的边界见 `docs/creative-review/README.md`。给编排工具的库接口：

| 函数 | 用途 |
|---|---|
| `filmStatus(target)` | 现算状态 `{ state, label, gates, run, qa, previousFinal, canFinal, diagnostics, next, nextRequired }`：`previousFinal` 是同一交付档位（`{ profile }`，默认 `output.profile`）最近一版终渲有没有结论；`next` 按制作顺序列出全部下一步（只记录不阻断的 ⛔1 结构确认以「（建议）」开头）；`nextRequired` 是卡住状态往上走的那一步（accepted 时为 `null`） |
| `flowStatus(target)` / `flowData(flow)` / `flowLines(flow)` | 新片走到哪一步：缺什么、毛病台账、`blocks`（出整片、终渲各自放不放行）与 `next`；后两个是给信封和给人看的写法。没有流程标记的作品返回 `null` |
| `assertFinalAllowed(target)` | 新片走完看片流程才放行，老作品默认放行；传 `{ deliveryMode: "review" }` 时不分新老，look 与 animatic 认可或豁免才放行；不放行抛 `GateError`（`exitCode` 4）。都要求同一档位的上一版终渲已有结论（见 `previousFinalVerdict`），否则同样拒绝 |
| `assertDelivered(target)` | 写「已交付」之前调用：只有 accepted 放行；拒绝时 `hint` 是 `nextRequired`（终渲、机器 QA 或 ⛔4） |
| `deliveryLabel(state)` / `findUnbackedClaims(text, state)` | 状态的对外文字；查出没有 accepted 撑腰的「已交付」「用户已认可」 |
| `recordReview(target, input)` | 记一条审片结论（命令行 `film.js review` 与出片编排共用）：拼记录、算所看文件 sha256、校验，合格才原子地写 |
| `creativeAcceptanceOf(target, { runShas })` | 给 run.json 的 `creativeAcceptance`：由看过这次成片的 final 记录生成（`accepted` / `rejected` / `ai-reviewed` / `not-reviewed`） |
| `buildReview` / `validateReview` / `writeReview` / `readReviews` / `gateVerdict` / `finalReviewsFor` | 审片记录（字段 `gate`、`decision`、`quote`、`source`、`at` 与验收题库 H6 同名；另认 `review/waivers.json`）；`finalReviewsFor(records, shas)` 取看过某版成片的有效 final 记录（第三个参数写 `animatic`，取的是看过那一版小样的） |
| `readFinalSummaries(filmDir)` / `previousFinalVerdict(filmDir, profile, records)` / `previousFinalProblem(verdict)` | 入库的终渲摘要（`review/runs/<run-id>.json`，出片编排在终渲出了成片时写）与「重出终渲前上一版要有结论」的判定：同一档位最近一版机器 QA 通过、却没有看过它的 final 记录时 `blocked`。`film.js gate final`、`filmStatus` 与 `beiming film build --final` 用同一份 |
| `validateRunRecord(run, { film, runDir, repoRoot })` / `validateQaReport(report, { film, runShas })` | 运行记录（附录 C8 严格口径）与 QA 报告（结构用 `tools/qa/lib/report.mjs` 的 `validateReport`，再核对作品、产物 sha256、档位） |

机器 QA 的报告校验器按需加载（`state.js` 的 `QA_VALIDATOR.available`）：只装了引擎的检出（没有 `tools/qa`）里，`check`、`expect`、`retime`、`status`、`gate`、`review` 照常可用，只是判不了 QA 报告——凡要认 QA 报告的地方一律不放行（诊断 `qa-validator-missing`，状态停在 `rendered`；`validate-result` 退出 3），不会误判通过。`check` 等不涉及闸门的子命令连 `state.js` 都不加载。

运行目录：`films/<名>/out/<run-id>/`（run-id 为 `YYYYMMDD-HHMMSS-<短提交>[-dirty]`），`out/latest` 是写着 run-id 的指针文件（不用符号链接）。渲染器写 `run.json` 的 `kind`（final / animatic / preview / still）与 `status: rendered`、`technicalAcceptance.status: not-run`；QA 写 `qa/report.json`。

## 5. 与 ProjectSpec 的关系

ProjectSpec（`project.js`，契约见 `docs/routes/contracts.md`）是执行侧的投影：`toProjectSpec(film, { runtime, execution, filmDir })` 把作品描述换成 ProjectSpec（路线写注册表 id，路径换成仓库相对），`fromProjectSpec(spec)` 反过来生成 film.json 骨架。ProjectSpec 的 `route` 接受 a / b / c / d 与旧值 beiming / r3d；a 的风格搬到原生执行（a + native）要声明风格迁移状态。

## 6. 命令行

```
node engine/production/film.js <子命令> [参数] [--json]
  check <作品|film.json> [--template] [--strict] [--no-files]   校验 film.json v2
  status <作品>                                              现算状态与下一步
  gate <作品> final|deliver [--profile <档位>]                 能否终渲（含同一档位的上一版终渲有没有结论）/ 能否写「已交付」
  review <作品> --gate … --decision … [--quote …] …          记录一条审片结论（只增不改）
  retime <作品> --shot <id> (--out <帧>|--length <帧数>) [--mode ripple|roll] [--write]
  expect <作品>                                              QA 期望值
  export <作品> [--out <目录>]                               给旧消费者的 timeline.json / events.json
  upgrade <作品> [--template] [--keep-v1-fields] [--write]    v1 → v2 草稿；早期 v2 草稿换成现行写法
  validate-result <run.json> [--film <作品>]                  校验运行记录（严格口径）与它的 QA 报告；不给 --film 时按运行目录找作品
  profiles                                                   列出交付档位
```

命令约定用 `core/foundation/cli.mjs`（[docs/CLI.md](../../docs/CLI.md)）。退出码（附录 C1）：0 成功；1 运行失败；2 用法错误或找不到文件；3 环境缺失（`validate-result` 有 QA 报告要判、检出里却没有 `tools/qa`）；4 契约 / 闸门不通过；130 / 143 收到中断信号（已删掉未写完的临时文件）。`--json` 时 stdout 只有一个信封 `{ schemaVersion, ok, exitCode, command, error: { code, message, hint } | null, outputs, runJson, warnings: [{ code, message, hint }], data }`，命令的结果在 `data`（`check` 的诊断在 `data.diagnostics`）；错误码带退出码前缀（`usage.*`、`env.*`、`contract.*`、`failure.*`）。未知选项与未知子命令给「是不是想写」的建议；`--help` 输出到 stdout、exit 0、不读写作品文件。写文件一律原子写（同目录临时文件 + rename）。

测试：`node --test "tests/production/**/*.test.mjs" "tests/assets/**/*.test.mjs"`（Node 22 起支持 glob；直接给目录名不会展开）。
