# 创作闸门与审片

> **解决什么**：一部作品什么时候可以终渲、什么时候可以说「已交付」。答案不靠 agent 自己判断，由三样东西现算：作品描述 `films/<名>/film.json`、审片记录 `films/<名>/review/`、最近一次运行 `films/<名>/out/latest` 指向的 `run.json` 与 `qa/report.json`。
> **依据**：决策 D08（[docs/DECISIONS.md#D08](../DECISIONS.md#D08)）；导演方法的四个关口见 `routes/directing/DIRECTING.md` §1。
> **什么时候拦**：终渲默认自动交付，不等 look 与 animatic；要逐步请用户审片时加 `--delivery-mode review`，下面写的「阻断终渲」才生效。
> **实现**：`engine/production/review.js`（记录）、`engine/production/state.js`（状态机与闸门），命令入口 `node engine/production/film.js`。出片编排 `tools/film`（P06）调用同一套库。

同目录还有：[SOP.md](SOP.md)（从需求到交付的生产链总表）、[SCORING-GUIDE.md](SCORING-GUIDE.md)（分数与问题怎么写进记录、送审线、代理审片规程）、[review.template.md](review.template.md)（送审单）、[issue.schema.json](issue.schema.json)（问题条目格式）。评分标尺只有一份：[docs/quality/RUBRIC.md](../quality/RUBRIC.md)（六维锚点、一票否决、机器证据对照）。

## 1. 四个关口

| 导演方法的关口 | 记录里的 `gate` | 是否阻断 | 给用户看什么 | 认可冻结什么，什么时候失效 |
|---|---|---|---|---|
| ⛔1 结构 | `structure` | 不阻断，只记录 | 一句话、三个候选结构、对标表 | — |
| ⛔2 画风 | `look` | 阻断终渲 | 风格帧、比例对照、色彩脚本条、style-lock | 冻结 `style` 的 id 与 version；风格升版即失效 |
| ⛔3 动态预演 | `animatic` | 阻断终渲 | 由正片时间轴驱动的整片预演（占位主体、临时声；A、C、D 是半分辨率，B 是原画幅）与联系表 | 冻结镜头表（帧率、总帧数、每镜 in/out）；任何切点变了即失效，只改事件时提示 |
| ⛔4 成片 | `final` | 阻断「已交付」 | 这次运行的成片（全速、带声、从头到尾）、代理审片证据、自检表 | 冻结所看成片的 sha256；成片换了即失效 |

关口的顺序不能跳：没有 look 的认可或豁免，animatic 的认可不推进状态（status 里提示 `gate-order`）。

## 2. 状态

```mermaid
flowchart LR
  draft -- "⛔2 look 认可或豁免" --> LA[look-approved]
  LA -- "⛔3 animatic 认可或豁免" --> AA[animatic-approved]
  AA -- "终渲：最近一次运行是 kind=final，记录合格" --> R[rendered]
  draft -- "默认自动交付：直接终渲" --> R
  R -- "机器 QA：qa/report.json ok=true，查的是这次成片" --> Q[qa-passed]
  Q -- "⛔4 用户认可这次成片（sha256 对得上）" --> A[accepted]
```

| 状态 | 对外文字（`deliveryLabel`） | 进入条件 |
|---|---|---|
| `invalid` | 作品描述不合格（先修 film.json） | `film.js check` 有错误 |
| `draft` | 制作中：风格帧还没有用户认可 | 默认 |
| `look-approved` | 风格已认可，待动态预演认可 | look 有效的 approve 或 waive |
| `animatic-approved` | 动态预演已认可，可以终渲 | 再加 animatic 有效的 approve 或 waive |
| `rendered` | 已终渲，待机器 QA | 最近一次运行是终渲（`kind: final`，`status` 为 rendered / passed / accepted，记录合格、有成片 sha256）；默认自动交付不用先到前两步，加 `--delivery-mode review` 判闸门时要先到 `animatic-approved` |
| `qa-passed` | 技术检查通过，待用户审看成片 | 再加 QA 报告合格、`ok: true`、`input.sha256` 是这次的成片 |
| `accepted` | **已交付 · 用户已认可** | 再加 final 的 approve，且用户看过的文件里有这次成片的 sha256 |

规则：
- 状态只现算，不存档；只有连续满足的阶段才算数：QA 查的不是这次成片的（`qa-input-stale`）、用户认可的不是这一版成片的（final `stale`），都不往上走。look / animatic 默认不看，`beiming film build --final` 出完、机器 QA 过了就直接到 `qa-passed`；加 `--delivery-mode review` 判闸门时，这两道没认可就出的终渲（`render-bypassed-gate`）也不往上走。
- 「已交付」「用户已认可」「已验收」这类说法只能由 `accepted` 生成。写说明、汇报、README 之前用 `findUnbackedClaims(text, state)`（`engine/production/state.js`）查一遍；没到 accepted 时写「技术检查通过，未经用户审看」。
- 运行记录 `run.json` 里的 `creativeAcceptance` 不决定状态：状态只认 `review/` 的记录。run.json 写了 accepted，也必须带人工认可（见 §5）。

## 3. 怎么记录

一条结论一个文件：`review/<闸>-<YYYY-MM-DD>.json`，同一天同一道闸再记就是 `-2`、`-3`……；**只增不改**，新的结论覆盖旧的结论（同一秒内按序号）。帧与镜头在不在作品里只在写记录时核对，打回之后照意见改了镜头表，那条打回照样算数。记录的核心字段是 `gate`、`decision`、`quote`（用户原话，逐字）、`source`（出处 `{ kind, ref, at }`，`at` 是用户说话的时间）、`at`（写记录的时间，不能早于用户说话的时间），与验收题库核对原话的字段同名。用命令写，不要手写：

```sh
# 用户认可风格帧（--file 可重复；记录里自动写每个文件的 sha256）
node engine/production/film.js review films/<名> --gate look --decision approve \
  --file films/<名>/stills/look_01.png --file films/<名>/stills/look_02.png \
  --quote "可以，就按这个方向做，天空再亮一点" --source-ref "Claude Code 会话 2026-11-10 用户第 14 条消息"

# 用户否定：写清维度与下次必须改什么
node engine/production/film.js review films/<名> --gate animatic --decision reject \
  --quote "节奏太碎了，镜头 C 太短" --source-ref "飞书 2026-11-11 10:32" \
  --rejected-on camera,narrative --must-change "镜头 C 至少 4 秒，合并 S3 与 S4" --shot C=fail:太短

# 用户明确说跳过某一关（只能 look / animatic）
node engine/production/film.js review films/<名> --gate animatic --decision waive \
  --quote "不用看预演了，直接出成片" --source-ref "会话 2026-11-10 第 20 条"

# agent 的代理审片：只能 comment，写结论、分数与问题帧（不推进状态）
node engine/production/film.js review films/<名> --gate final --decision comment \
  --summary "代理检查通过：切点 ±3 帧无跳帧，读字时长全部达标" --shot B=note:第 101 帧发丝穿过镜框

# 看状态、过闸门
node engine/production/film.js status films/<名> [--json]
node engine/production/film.js gate films/<名> final     # 能否终渲：exit 0 放行，exit 4 拒绝并说明缺什么（上一版终渲还没有结论，见第 7 节；加 --delivery-mode review 时还查 look 与 animatic；--profile 指定要出的档位）
node engine/production/film.js gate films/<名> deliver   # 能否写「已交付」：只有 accepted 放行
```

`--quote` 原样照录用户说的话：含标点，不改写、不概括、不翻译；多行用 `--quote-file <UTF-8 文本>`。`--source-ref` 写能找回这句话的地方（会话与消息序号、聊天记录时间、邮件主题、会议纪要路径），不写本机绝对路径。`--source-at` 写用户说话的时间（默认现在）。`--dry-run` 只打印记录。加 `--json` 时 stdout 只有一个信封（[docs/CLI.md](../CLI.md) §2），记录内容在 `data.record`。

**`review/waivers.json`**：用户在命令行之外批准的豁免（例如集成负责人在评审会上记下的）也可以写在这里，`{ "schemaVersion": 1, "waivers": [ { "gate", "quote", "source", "reviewer", "recordedBy", "at" } ] }`；每条按 `decision: waive` 校验，规则与单独的记录文件相同（原话、出处、不能是 agent 批准、final 不能豁免），一起参与闸门结论。

## 4. agent 能做什么、不能做什么

- **不能自己批准**：approve / reject / waive 只能由用户或指定审片人做。记录里 `reviewer.kind` 必须是 `human`，`reviewer.name` 写用户或指定审片人（命令行默认「用户」）——名字一眼就是 agent 的（`claude`、`Claude Code`、`codex`、`AI 助手`、`助手`、`代理`……，名单在 `engine/production/vocab.js` 的 `isAgentName`，与 `qa.waivers[].approvedBy` 同一份）判 `review-agent-reviewer`；并带原话与出处；没有原话、原话是占位符（`用户原话`、`{{…}}`、`TODO`、`代理检查通过`……）或自评口吻的记录无效，状态计算当它不存在。`recordedBy` 写实际录入的人或 agent（默认 agent）。
- **不能替人看片**：全速带声的完整观看只能由人做；agent 不能写「已带声看过」。
- **能做代理审片**：按 [SCORING-GUIDE.md](SCORING-GUIDE.md) §3 的规程看联系表、切点帧条、事件帧条、声画数据、读字与安全区，按评分标尺打分并写问题条目（[issue.schema.json](issue.schema.json)），用 `--decision comment` 记录。代理审片的结论只能写「代理检查通过 / 未通过」。
- **不能编原话**：二手转述不是原话。例如九分钟版文档转述过「用户要求完全沿用原版十秒」，那是转述，不能补成样片的审片记录。
- **豁免**：用户明确说跳过 look 或 animatic 时，照录原话写 waive；final 不能豁免（用户不看片就要交付时，状态停在 qa-passed，对外写「技术检查通过，未经用户审看」）。

## 5. 运行记录里的创作验收

`run.json`（附录 C8）的 `creativeAcceptance` 是 `{ status, reviews[] }`，每条评审 `{ reviewerKind, reviewer, decision, quote, source, scores?, vetoes?, evidenceFrames?, record? }`。出片编排不手拼它：用 `engine/production/state.js` 的 `creativeAcceptanceOf(作品, { runShas })` 从 `review/` 里看过这次成片的 final 记录生成（`accepted` / `rejected` / `ai-reviewed` / `not-reviewed`），与状态机同一来源。`engine/production/project.js` 的 `validateRenderResult(run, { strict: true })`（`film.js validate-result` 与状态机都用它）要求：

- `accepted` 至少有一条 `reviewerKind: human`、`decision: approve`、带原话与出处的评审；只有 AI 评审时最多写 `ai-reviewed`。
- AI 评审只能是 `comment`。
- 技术验收 `passed` 必须指向一份可解析、`ok: true` 的 QA 报告：`tools/qa` 写的仓库相对路径（`films/<名>/out/<run-id>/qa/report.json`）或相对运行目录的 `qa/report.json` 都认；报告结构按机器 QA 自己的 `validateReport` 判，还要查的是这次运行的产物（`input.sha256`）。命令与日志只能作补充证据。渲染器只写 `status: rendered` 与 `technicalAcceptance.status: not-run`，由 QA 判定。

## 6. 历史作品

完成于闸门建立之前的作品没有 look / animatic / final 记录，到不了 `accepted`，不能写「已交付」。例：`films/beiming-10s`（《北冥》10 秒样片的镜像）——认可版本另见决策 D05。要补记录，只能拿用户对该作品本身的原话。

## 7. 终渲摘要、重出终渲与片型表

运行目录 `out/` 不入库，换一份检出就看不到上一版出了什么、过没过机器 QA。所以终渲另留一份随作品提交的摘要，重出终渲和片型表都只认它与 `review/` 的记录。

- **终渲摘要** `review/runs/<run-id>.json`：`beiming film build --final` 出了成片就写（机器 QA 没过的也写），`beiming film qa` 补跑后按新结论重写。内容是成片与网页版、联系表的文件名和 sha256、交付档位、机器 QA 结论与没过的检查项、用时、出片设备；不带本机路径、用户名、主机名与命令行。它不是审片记录：`review/` 下只有直接放着的 `<闸>-<日期>.json` 才参与闸门结论。字段见 [tools/film/README.md](../../tools/film/README.md) §6。
- **重出终渲之前上一版要有结论**：同一交付档位最近一份摘要的机器 QA 是通过、却没有任何看过那版成片（`reviewed[].sha256` 对得上）的 final 记录时，`build --final` 退出码 4，提示里写明是哪一版、用哪条命令补。任一种记录都算：用户的 approve、用户的 reject、agent 的 comment（`beiming film review note final <作品> --run <run-id> --note "…"`）。上一版机器 QA 没过视为已有结论。`film.js gate <作品> final` 与 `beiming film status` 按同一份判定（`engine/production/review.js` 的 `previousFinalVerdict`）：前者同样退出码 4，后者列出最近一版有没有结论。这条不是人工闸：automatic 模式不需要用户原话，agent 不得为了放行替用户写原话。工作版、预演、帧段、换档位出片不受限；没有摘要的旧终渲不追究。
- **打回记到能定位**：`beiming film review reject <闸> <作品> … --issues-file <文件.json> --must-change "<下次必须改什么>"`，问题条目格式同 [issue.schema.json](issue.schema.json)（`frame` 或 `frames`、可选 `shot`、十二层之一的 `layer`、`problem`、`priority`），与 `film.js review --issues-file` 是同一份校验。不带条目的打回照记，片型表里算「没有定位到层」。
- **片型表** `beiming film stats [目录] [--meta <分类表.json>]`：只读，把一个目录下每部作品的摘要与审片记录按片型汇总。片型不新造：路线（`film.json` 的 `route`）加作品站的分类（`site/data/works-meta.json` 的 `family`）；分类表里没有的作品归「未分类」并点名。每条路线一行小计、路线下每个分类（一种片型）各一行，给出作品数、终渲版数、机器 QA 通过版数、用户认可部数、打回条数与集中的层，以及「机器 QA 通过却被用户打回」的版本清单——机器检查漏掉、人看出来的问题。
