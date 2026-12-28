# 审片怎么落分

> **只有一把尺子**：六个维度的锚点、低于 8 分的典型问题、一票否决与机器证据对照，都写在 [docs/quality/RUBRIC.md](../quality/RUBRIC.md)（机器 QA 包维护，依据加固计划 §7.3）。本页不另立标准，只说审片记录里的维度、层、优先级各用哪个 id，分数用在哪，问题条目怎么写。
> **取值的唯一来源**：维度、否决项、层、优先级的 id 在 `engine/production/vocab.js`；它与评分标尺的标题、验收题库的评分表（`tools/eval/lib/scoring.mjs`）一致，由 `tests/production/rubric.test.mjs` 守住。
> **出处**：问题分级改编自仓库归档的豹变项目规范（`cases/source/local-baobian-film/SUBAGENT_STANDARD.md` 第 4 节，本项目自有材料）。

## 1. 记录里的 id

审片记录（`film.js review` 的 `--score`、`--veto`、`--rejected-on`）与运行记录 `creativeAcceptance.reviews[]` 的 `scores` / `vetoes` 只用下面的 id；标题与评分标尺的小节一一对应。

| id | 维度 | 锚点与典型问题 |
|---|---|---|
| `style` | 风格还原 | [RUBRIC §2.1](../quality/RUBRIC.md#21-风格还原) |
| `texture` | 质感 | [RUBRIC §2.2](../quality/RUBRIC.md#22-质感) |
| `narrative` | 叙事清楚 | [RUBRIC §2.3](../quality/RUBRIC.md#23-叙事清楚) |
| `camera` | 镜头与节奏 | [RUBRIC §2.4](../quality/RUBRIC.md#24-镜头与节奏) |
| `composition` | 构图与留白 | [RUBRIC §2.5](../quality/RUBRIC.md#25-构图与留白) |
| `avText` | 声画与文字 | [RUBRIC §2.6](../quality/RUBRIC.md#26-声画与文字) |

| id | 一票否决（画面分记 0，[RUBRIC §3](../quality/RUBRIC.md#3-一票否决画面分记-0)） |
|---|---|
| `edge-exposed` | 露边或贴片截断 |
| `frame-glitch` | 断帧或闪帧 |
| `text-broken` | 文字越界，或缺字后回退到系统字体 |
| `a-missing-ink-or-post` | A 路线缺墨线或缺后期 |
| `subject-mismatch` | 主体与 brief 不符 |

读字时长不足、对比度低、声画错位这类问题不是否决项：机器 QA 的硬门（`texts.duration`、`texts.contrast`、`sync.events`）会挡住，评分落在 `avText`。

## 2. 打分用在哪

做片时，做片的 agent 不给自己打分：成片好不好，先由另找的 agent 按九道题看，再由用户看（[README.md](README.md)「新片的看片流程」）。六个维度用在两处：

- 用户打回时，写明否定的是哪几个方面（`--rejected-on`）。
- 验收题库评出片能力时，评审人按评分标尺打分；通过线（总分、画面分）见评分标尺 §4。

打分的规矩：
- 打 8 分以下必须写出至少一条落到帧号的问题（`issues`），否则该维不计；每个分数引用证据帧号（`evidenceFrames`）。
- 有参照（风格基准帧、style-lock、对标片）时与参照并排看；没有参照时写明「无参照，按阐述的意图判断」。
- 只给看过的维度打分：没看带声的完整成片，就不给 `camera`、`avText` 打分（评分标尺 §1 第 4 步）。

分数**不能**代替用户认可：豹变四版六个维度自评都过了 8 分，用户仍不认可（`cases/entries/local-baobian-film.md`）；纸上江山 E 组技术检查全部通过，用户否定了画面方向（`routes/directing/DIRECTING.md` §1）。作品是否交付，只看用户的原话（[README.md](README.md) §2）。

## 3. 问题条目

一条问题一个对象，格式见 [issue.schema.json](issue.schema.json)：定位到帧（`frame` 或半开区间 `frames`）、镜头、画面区域（`region`，0–1 的比例坐标 `[x, y, w, h]`）、所属层；写现象（不写猜测的原因）、改法、优先级、证据路径与处理状态。`dimension` 取 §1 的维度 id。说的是整部片（配乐太吵、节奏慢）就写 `scope: "film"`，不写帧号。

| 层 `layer` | 含义 | 层 `layer` | 含义 |
|---|---|---|---|
| `model` | 造型 | `camera` | 镜头与运镜 |
| `material` | 材质与着色 | `edit` | 剪辑与节奏 |
| `lighting` | 灯光 | `overlay` | 显示层 |
| `plate` | 底板 | `text` | 文字 |
| `post` | 后期 | `sound` | 声音 |
| `performance` | 动作与表演 | `tech` | 技术与编码 |

| 优先级 | 含义 |
|---|---|
| `P0` | 报错、黑屏、穿帮，或者整段看不懂；任何一票否决项 |
| `P1` | 明显偏离画风，或者转场、动作不成立；机器 QA 硬门不通过 |
| `P2` | 能看出来的瑕疵 |
| `P3` | 锦上添花的改进 |

处理状态 `status`：`open`（待改）→ `fixed`（改了，待复核）→ `verified`（复核过，附复测证据）；不改的写 `wontfix` 并说明理由；看过以后认为不是毛病的写 `explained` 并说明理由。

新片的条目由命令编号、由命令改状态，不用手写：看片提的编 `W1`、`W2`……，用户提的编 `H1`、`H2`……，着落用 `beiming film review settle` 记。前四题答「否」且确定的记 `P1`，用户提的一律 `P1`，其余看片意见记 `P2`；看片的 agent 只写现象，`layer` 可以不填。

用户否定时，`film.js review --decision reject` 写 `--rejected-on`（取 §1 的维度 id，逗号分隔）和 `--must-change`（下次必须改什么，从原话里提炼，原话照样保留在 `--quote`）。
