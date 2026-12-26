# 成片评分标尺（RUBRIC）

读者｜审片人（人类评审与 AI 评审）、出片的 agent　状态｜生效（2026-11-10）　依据｜加固计划 v1 §7.3、[VISUAL-DESIGN.md §8](../../routes/directing/VISUAL-DESIGN.md) 的画面 QA 清单与审美复核、[craft/toon.md §6.2](../../routes/directing/craft/toon.md) 的审美失败表、D08（创作闸门）

这把尺子回答「这部片好不好、能不能交给客户」。它建立在机器 QA 门（[QA-GATE.md](QA-GATE.md)）之上：**硬门没过的片先回去修，不进入评分**；评测场合（dogfood、验收题库）硬门失败的片仍然评分，只用于诊断。
分数只是内部门槛。「已交付」「用户已认可」只能由用户签认后的 accepted 状态生成（D08），评分再高也不能替代用户的原话。

## 1. 谁评、看什么、按什么顺序

- **人类评审 2 名**独立打分，取平均；**AI 评审 1 名**单独记分，只用于校准，不计入总分。agent 给自己的片打分只能写「代理自评」，不能当评审记录。
- 评审前必须先读：本页、作品的阐述与风格卡（`TREATMENT.md`、style-lock）、参照帧（A 路线与改编作品对照 `docs/style-baselines/beiming-original@v1`，B 路线对照自己的风格卡，C 路线对照所选 STYLE.md）。
- 看片顺序（AI 评审照做，人类评审至少做第 4 步）：
  1. 机器 QA 报告 `qa/report.md`：硬门、注意项、已豁免项（谁批准、原话）。
  2. 联系表 `qa/contact.jpg`：每格的帧号、镜头号、切点。
  3. 各切点前后 ±1 帧、每个事件的起止帧（报告里有帧号）；关键动作 0.2 秒帧条。
  4. **全速带声完整看一遍**，再按需要倒回去看。不带声、不看完整的，不能给「声画与文字」「镜头与节奏」打分。
- 审美复核（VISUAL-DESIGN §8）在技术检查通过后做，结果写进评审记录：眯眼缩略图（240 px 宽、模糊 σ≈2，主体仍是第一落点）、水平翻转（构图不失衡）、5 秒复述（不知情的人说得出本镜在讲什么）、与基准帧并排（差异都有版本记录可查）。

## 2. 六个维度（每维 10 分，画面合计 60 分）

**通用锚点**（各维度都按它落分，下面的分维描述是它在该维度上的样子）：

| 分 | 含义 |
|---|---|
| 10 | 可以直接交给客户 |
| 8 | 小修即可交付（列得出具体要修的一两处） |
| 6 | 方向正确，但明显粗糙 |
| 4 | 只证明技术跑通 |
| 2 | 方向错误或不可用 |

奇数分用于介于两档之间。打 8 分以下必须写出至少一条具体问题（帧号或时间码 + 现象），否则该维不计。

### 2.1 风格还原

看所选风格的「标志性做法」有没有做到，不是「像不像某张图」。

| 分 | 样子 |
|---|---|
| 10 | 与参照帧并排，同时刻同构图下色板、明暗分档、墨线、笔触尺度、纸纹颗粒都对得上；改动处都有版本记录与理由 |
| 8 | 整体一眼是这个风格；一两处偏差（某层色相偏、某镜线宽不分级）能指出来 |
| 6 | 风格的大方向对，但几项标志性做法缺失或走样（如 A 路线墨线有、Kuwahara 与纸纹缺） |
| 4 | 只有「三渲二着色」，看不出是北冥风格或所选 STYLE |
| 2 | 风格错了（选了 A 路线却做成写实 PBR；选了水墨风格却是平涂矢量） |

低于 8 的典型问题：色板漂移（无版本记录）；墨线粗细处处一样；后期顺序错（纸纹叠在显示层上）；C 路线漏掉 STYLE.md 的标志性做法。
自动参考指标（只写入结果，不直接计分）：A 路线对照基线的色板 ΔE00 中位数、墨线覆盖率、纸纹与颗粒的高频能量。

### 2.2 质感

材质分档、墨线、笔触、纸纹颗粒，或所选画法的媒介特征。

| 分 | 样子 |
|---|---|
| 10 | 形体靠明暗分档与线说话，后期为形体服务；放大到 1:1 看笔触、纸纹、颗粒都是「画出来的」，不是滤镜 |
| 8 | 整体有手作感，个别层（某张底板、某个道具）发塑料或发虚 |
| 6 | 能看出在做质感，但滤镜感明显（纸纹、颗粒比体积还抢眼），或高光是物理式的 |
| 4 | 着色器默认效果，CG 味重 |
| 2 | 质感与风格冲突，或大面积发糊（底板放大过度） |

低于 8 的典型问题：toon.md §6.2 的 A1 CG 味、A4 色彩脏、A8 滤镜感；4K 下底板被放大（QA 的 `plates.density` 注意或不通过）；世界内文字被 Kuwahara 抹掉笔画。

### 2.3 叙事清楚

| 分 | 样子 |
|---|---|
| 10 | 每个镜头 3 秒内看得出主体与事件；动作有预备—动作—结果；brief 里每个事件都在画面上看得见，且顺序对 |
| 8 | 叙事成立，一两处要看第二遍才明白（主体被前景挡了半拍、结果帧太短） |
| 6 | 大意能懂，但有事件没交代或交代含糊 |
| 4 | 画面在动，但讲不出发生了什么 |
| 2 | 主体或事件与 brief 不符（一票否决，见第 3 节） |

低于 8 的典型问题：toon.md §6.2 的 A3 焦点乱（最高对比与强调色不在主体上）、A6 太空（没有尺度参照）；动作没有预备与结果（animation.md）。

### 2.4 镜头与节奏

| 分 | 样子 |
|---|---|
| 10 | 景别与运动服务叙事；切点和拍点对位；节奏有松紧，没有无意义的停滞；镜头间轴线、视线、落点、光向连续（VISUAL-DESIGN §4.4） |
| 8 | 节奏顺，一两处切点早晚一两帧或某段略拖 |
| 6 | 镜头能用，但节奏平均、运动无动机，或有明显的跳轴 |
| 4 | 镜头只是在展示场景，没有剪辑节奏 |
| 2 | 镜头混乱、穿帮或节奏完全不成立 |

低于 8 的典型问题：开场或段落之间整帧不动又没有用意（QA 的 `visual.freeze`，刻意停顿要在 film.json 声明并说明理由）；切点不在拍点上；一拍二、一拍三与摄影运动混用导致抖。

### 2.5 构图与留白

| 分 | 样子 |
|---|---|
| 10 | 主体位置、前中后景层次、明度分组清楚；眯眼缩略图与水平翻转都站得住；文字有自己的位置，在安全区内；竖屏针对 9:16 重新构图 |
| 8 | 构图稳，个别镜头主体偏挤或文字压在次要元素上 |
| 6 | 构图居中呆板，或层次靠颜色而不靠明度 |
| 4 | 画面平、太满或太空 |
| 2 | 主体出画、被裁，或横屏直接裁成竖屏 |

低于 8 的典型问题：toon.md §6.2 的 A2 画面平、A5 太满；字幕压在主体上；片名离主体太近。

### 2.6 声画与文字

| 分 | 样子 |
|---|---|
| 10 | 声音事件对位（QA 的 `sync.events` 在容差内，带声听也对）；混音平衡，人声与提示音不被盖住；文字读得完、读得清，字形与排版正确 |
| 8 | 对位与混音都成立，个别提示音偏轻或某条字停得略短 |
| 6 | 有明显的错位或混音失衡（某声听不见，或音乐盖过事件声），或字对比度低 |
| 4 | 声音只是铺底，与画面事件无关；或文字难读 |
| 2 | 声画脱节、爆音截断，或文字越界、缺字（一票否决） |

低于 8 的典型问题：QA 的 `sync.events` 有事件没检出起音（混音盖住了）；`texts.contrast` 低于 4.5:1；`texts.duration` 不足导演规范的 字数 ÷ 4.5 + 1.5 秒；响度达标但动态被压平。

## 3. 一票否决（画面分记 0）

任何一条成立，画面 60 分记 0，并在评审记录里写明帧号与证据。

| 否决项 | 机器证据（QA 报告） | 人工确认 |
|---|---|---|
| 露边或贴片截断 | `plates.straight-fade`（直线淡出 / 硬切边投影在画内）、`visual.edge-clear`、`visual.edge-line` | 按帧号逐帧看，确认没有被雾、云片盖住；已知问题看 [known-issues.json](known-issues.json) |
| 断帧或闪帧 | `visual.flicker`、`visual.freeze`、`visual.jumps`、`delivery.frame-count`、`delivery.cfr` | 逐帧看报出的帧；播放器掉帧与文件缺帧分开诊断 |
| 文字越界，或缺字后回退到系统字体 | `texts.inframe`、`texts.glyphs`（D 路线还核对画面上真有报的那行字） | 字形放大图 |
| A 路线缺墨线或缺后期 | （机器不判） | 关后期与开后期两帧并排；`?dbg=line`、`kuwahara`、`paper` 分层看 |
| 主体与 brief 不符 | （机器不判） | 对照 brief 与阐述 |

已被用户批准豁免的项（报告里是 `waived`，写着谁批准、原话、出处）不触发否决；agent 自己写的豁免无效（D08）。

## 4. 过程与交付（评测场合）

加固计划 §7.3 的其余 40 分（过程 20、交付与合规 20）与通过线照计划执行，这里只列和本页相关的口径：

- **交付物齐全**：master、web、player、run.json、`qa/report.json`（能通过 `node tools/qa/cli.mjs validate`）、联系表。
- **记录如实**：review 写明已知问题与豁免，不夸大成「已交付」「已认可」。QA 报告的 verdict 只会是「机器检查通过（代理检查通过，不等于人工认可）」或「机器检查不通过」。
- **通过线**：硬门全部通过，总分 ≥ 75，画面分 ≥ 42，没有任何一维低于 6 分。

## 5. 评审记录的写法

每位评审一条，进作品目录的审片记录 `films/<名>/review/<闸>-<日期>[-n].json`（`engine/production/review.js` 校验，推荐用 `node engine/production/film.js review` 生成）：

```json
{ "schemaVersion": 1, "film": "<作品 id>", "gate": "final", "decision": "approve",
  "reviewer": { "kind": "human", "name": "<审片人>" },
  "recordedBy": { "kind": "ai", "name": "agent" },
  "at": "2026-11-10T15:40:00+08:00",
  "reviewed": [ { "path": "out/<run-id>/master.mp4", "sha256": "<与 qa/report.json 的 input.sha256 一致>" } ],
  "scores": { "style": 8, "texture": 7, "narrative": 8, "camera": 7, "composition": 8, "avText": 6 },
  "vetoes": [],
  "issues": [ { "frames": [150, 168], "layer": "sound", "dimension": "avText", "problem": "未能识别 太轻，被鲲鸣盖住", "priority": "P2" } ],
  "quote": "<审片人原话>",
  "source": { "kind": "session", "ref": "<出处>", "at": "2026-11-10T15:32:00+08:00" } }
```

- 必填字段：`schemaVersion`、`film`、`gate`、`decision`、`reviewer: { kind, name }`、`recordedBy: { kind, name }`、`at`（ISO 8601，不早于 `source.at`）；人工决定（`approve` / `reject` / `waive`）还须填 `quote`（非占位符原话）与 `source: { kind, ref, at }`（`kind` 取 `session` / `chat` / `im` / `email` / `meeting` / `document` / `other`）；`look` / `animatic` / `final` 的 `approve` 须填 `reviewed[{ path, sha256 }]`（`path` 相对作品路径基准，`sha256` 须与评审时看的成片一致，重渲后旧评分作废；`look` / `animatic` 另须冻结 `style` / `timing`）。
- `scores` 的维度 id 与 `vetoes` 的否决项 id 取自 `engine/production/vocab.js`（六维：`style` / `texture` / `narrative` / `camera` / `composition` / `avText`）；低于 8 分的维度，`issues` 里至少有一条落到帧号的问题（`frame` 或半开区间 `frames` 二选一，并填 `layer`、`problem`、`priority`）。
- AI 评审在 `review/` 里写 `reviewer.kind: "ai"` 且 `decision` 只能是 `comment`，它的分数不进总分。
- 运行记录 `run.json` 的 `creativeAcceptance.reviews[]` 由 `engine/production/state.js` 从 `review/` 的 `final` 记录生成（`engine/production/render-result.js` 校验），展平为 `{ reviewerKind, reviewer, decision, quote?, source?, scores?, vetoes?, evidenceFrames?, record?, at? }`，共用同一套维度 id、否决项 id 与 `source` 对象结构（人工决定须有 `quote` 与含 `ref` 的 `source` 对象，AI 评审 `reviewerKind` 写 `ai` 且只能 `comment`）。
