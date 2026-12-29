# 出片编排命令 · tools/film

> 一条 Node 命令依据作品描述 `film.json` 出片：四条路线、三个平台同一套参数、同一套退出码与运行记录。新作品一律用它出片；
> 《北冥》10 秒样片的 `npm run beiming:build`（`sh build.sh` 是它的兼容壳）也只是它的一层包装。
> 入口：`beiming film <子命令>`，等价 `node tools/film/cli.mjs <子命令>`。参数、`--help`、`--json` 与退出码遵守 [docs/CLI.md](../../docs/CLI.md)（实现是 `core/foundation/cli.mjs`）。

## 1. 做一部片的顺序

`beiming new` 新建的片子（film.json 有 `"flow": 1`）走完看片流程才能终渲：每一步怎样算做完只写在 [审片总页](../../docs/creative-review/README.md)「新片的看片流程」，走到哪一步、下一步敲什么，`beiming film status` 和每条命令做完时都会说。没有这个标记的老作品照旧，`build --final` 直接出。加 `--delivery-mode review` 时不分新老，look 与 animatic 都要用户认可或带原话的豁免。机器 QA 哪一种都必须通过；**agent 不得自己批准，也不得替用户写原话**。

```sh
beiming new c my-film --title 晨渡                    # 1 新建（也可 beiming film new c my-film --title 晨渡）；再写好 brief.md 和每镜的 purpose
beiming film check films/my-film                      # 2 只读检查：作品描述、页面契约 / 原生预检、档位与镜头表
beiming film stills films/my-film                     # 3 样张：静帧 + 联系表 → 给用户看
beiming film review approve look films/my-film --quote "<用户原话>" --source "<会话 / 日期 / 第几条>" --reviewer "<审阅人>"
beiming film animatic films/my-film                   # 4 小样：动态预演（时长、切点同正片）；工作版（build 不加 --final）也行
beiming film review watch films/my-film               # 5 打包看片材料，交给另一个没参与制作的 agent
beiming film review answer films/my-film --file <答卷>   #   收答卷：第一遍只看图，收下才给第二遍的题；第二遍收下就记成审片记录
beiming film review settle films/my-film W1 --as fixed --note "<怎么改的>"   # 6 必须处置的毛病逐条写着落（改好的先重出）
beiming film build films/my-film --final              # 7 终渲 + 机器 QA；出完再换一个 agent 看一遍（同第 5 步）
beiming film review approve final films/my-film --quote "…" --source "…" --reviewer "…"      # 8 用户看完成片；之后 run.json 才是 accepted
beiming film status films/my-film                     # 任何时候：走到哪一步、最近运行、下一步
```

- A 路线模版（film.json 写了 `fonts` 与 `texts`）只用本片的字体子集：新建后、以及改了 `texts` / `fonts` 之后先跑 `node tools/fonts/subset.mjs films/my-film`（要 Python fontTools 与字体缓存，见 routes/a-webgl/template/README.md）。没生成或过期时 `check` 的 fonts 一项不过，`build` / `stills` / `animatic` / `render` 在开运行目录之前退出码 4 并给出这条命令（与 `subset.mjs --check` 同一段代码，只核对、不代跑）。
- 静帧随时可出。新片的需求文件和每镜说明没写好时，动态预演和工作版也不出；看片流程没走完时终渲不出。都是退出码 4，一帧不渲、不建运行目录，并说缺什么、下一步做什么。老作品的工作版随时可出。加 `--delivery-mode review` 的终渲没有 look、animatic 的用户认可或**带用户原话的**豁免时，同样退出码 4。
- 用户明确说不用看时记豁免（新片只豁免 look 就是只免样张；look 和 animatic 都豁免就是整部直接出，不再看片）：`beiming film review waive look,animatic films/my-film --reason "<理由>" --quote "<用户原话>" --source "<出处>"`；也可以出片时一并记（`build … --waive look,animatic --reason … --quote … --source …`）。**没有 `--quote/--source` 的豁免只记一条内部说明（comment），不放行终渲**——自检（如 G1）用它出工作版。final 闸不能豁免。
- agent 自己的话用 `review note`（记为 comment），留证据、不放行任何闸，也顶替不了看片。
- 终渲每出一版，作品目录里多一份摘要 `review/runs/<run-id>.json`（成片指纹、机器 QA 结论与没过的项、用时、出片设备，§6），和审片记录一样随作品提交；成片与运行目录不提交。
- **同一档位重出终渲之前，上一版要先有结论**：上一版机器 QA 通过、却没有任何看过它的 final 审片记录时，`build --final` 退出码 4、不建运行目录，并点名是哪一版、用哪条命令补。用户的 `review approve|reject final …` 都算；新片另认看片的答卷，老作品和用户说过「直接出」的新片另认 agent 的 `review note final <作品> --run <run-id> --note "…"`；上一版机器 QA 没过本身就是结论。这条不要求用户原话。工作版、预演、帧段、换一个档位出片都不受影响；这条规则之前的旧终渲没有摘要，不追究。
- 「已交付 / 用户已认可」只能在最近一次终渲的 run.json 是 `accepted` 时说；`status` 会如实分三件事写：已输出 / 技术检查 / 人工认可。

## 2. 子命令

| 子命令 | 做什么 | 产物（都在运行目录里） |
|---|---|---|
| `new <a\|b\|c\|d> <名字> [--title] [--profile] [--backend] [--dry-run]` | 参数先按同一套规则检查，再转调 `tools/new-film.mjs`；信封转交它的结果，另给下一步命令 | `films/<名字>/` |
| `check <作品>` | 只读：作品描述校验（`engine/production/film.js check`；没有时用 `tools/lib/filmspec.mjs` 做结构自检）、页面契约探测或离屏 `offscreen probe` 或原生预检或 D 光追运行时锁与场景入口检查、档位、切点、闸门要求；成片质检会拦的提前查：网页画字的抽帧查文字那一组（记 `texts`）、B 每个镜头第一帧试渲一张、D 场景里的字查藏字、停留和安全区 | 无（不建运行目录） |
| `plan <作品> [--profile] [--workers N]` | 开渲前估算（A、C、D）：A、C 转调渲染器 v2 的 `video.mjs --plan` 试渲几帧、试编码；D 试渲 2 帧光追估算整片耗时与磁盘；磁盘不够 1.5 倍余量退出码 3。B 没有估算接口（用法错误，先出 `animatic`） | 无（试编码的临时文件放系统临时目录，结束即删） |
| `stills <作品> [--frames … \| --times …] [--renderer]` | 样张（风格关键帧）：缺省每个镜头取中间一帧，没写镜头表的取片长 1/6、1/2、5/6；`--renderer offscreen`（`backend=webgpu` 时默认）经 `offscreen stills` 输出无损 PNG；D 经 `threert-render serve` 输出无损 PNG 并写入单帧缓存 | `stills/` `frames.json` `contact.jpg` |
| `animatic <作品> [--renderer] [--encoder] [--mode]` | 动态预演：A、C 半分辨率，页面加 `previs=1`（`--renderer offscreen` 时同一个查询串交给离屏入口）；临时声用作品混音，没有声音就按事件与切点生成提示音；B 用原生 `--quality draft`，画幅和正片一样；D 用半分辨率 `preview` 预设（默认 `animaticSpp = 4`）；离屏预演可用 `--mode fast` 走 NVENC。出完顺手查画面异常、文字、声画，告诉你照这样出整片会被拦哪几条；只告诉，不改退出码、不记技术验收、不影响闸门（§4） | `animatic.mp4` `contact.jpg` `player.html` |
| `build <作品> [--final] [--profile] [--size] [--renderer] [--encoder] [--mode]` | 整条出片链（§4）；`--renderer offscreen`（A、C 路线，`backend=webgpu` 时默认）把逐帧渲染换成离屏出片（`engine/offscreen/cli.mjs` 渲作品目录的 `offscreen.mjs`，默认 `--mode pro`：x264 High + rgba 读回，终渲交付；`--mode fast` 为 NVENC 预览档，无 NVENC 时退回 pro，见 `docs/offscreen/README.md` 7.11、7.19）；D 路线经 `pathtrace-steps.mjs` 直出无损 PNG 序列封装成片（D13）；`--encoder x264\|nvenc` 可显式覆盖编码器（`nvenc` 同时让光追封装与网页版编码走 NVIDIA 硬件编码）；`--from` / `--to` 只跑一段；输入没变的步骤复用缓存；`--profile` 换档位（画幅或帧率与 film.json 不同时 QA 读生效描述，§4）；`--size` 出改画幅的工作版（不是交付件，不跑交付 QA）；`--final` 先查同一档位上一版终渲有没有结论（§1） | `master.mp4` `web.mp4` `player.html` `contact.jpg` `poster.jpg` `qa/`（换了档位另有 `film.effective.json`）；终渲另在作品目录留摘要 `review/runs/<run-id>.json`（随作品提交） |
| `mix <作品>` | 只做声音：A、C、D 跑到声画拍点核对（`build --to cuecheck`，A/C 含可选遥测探测、`dialogue.json` 自动配音与前置声音 QA），B 跑原生素材准备（`--to prepare`） | `audio/mix.wav` `audio/stems/` `audio/qa.json` `audio/cuecheck.txt`（有对白另有 `audio/dialogue/`，开遥测另有 `kinematics.json`） |
| `assemble <作品>` | 画面与声音复用缓存，只重做封装及之后（A、C、D `build --from mux`，B `--from web`） | 同 build |
| `render <作品> --frames a:b \| --shot S [--clip] [--renderer] [--final]` | 只渲指定帧段或镜头，逐帧缓存（同一命令第二次 0 帧重渲）；支持 `--renderer offscreen` 与 D 路线光追单帧缓存；`--final` 的规矩和 `build --final` 相同，不给帧段时等于 `build --final` | `frames/` `frames.json` `contact.jpg`（`--clip` 另有 `range.mp4`） |
| `qa <作品> [--run <id>]` | 对已出的片子补跑机器 QA 门，回写那次的 run.json；那次是终渲且留了摘要时，摘要按新结论重写；作品描述与出片时同一口径（用那次的 `film.effective.json`）；`--size` 的工作版不审（用法错误） | `qa/`（终渲另有 `review/runs/<run-id>.json`） |
| `review approve\|reject\|waive\|note\|status …` | 闸门审阅记录（§6）；`approve …` 是 `review approve …` 的简写；`reject` / `note` 用 `--issues-file <文件.json>` 把问题记到帧或镜头、十二层里的哪一层，`reject` 用 `--must-change` 写下次必须改什么 | `films/<名>/review/<闸>-<日期>.json`（随作品源码提交） |
| `review watch <作品> [--run <id>]` | 打包看片材料：每镜一张看图单，图上只有镜头号、帧段和四位码；材料里不写片名和作品目录名 | 做片目录最外层的 `.watch/<编号>/`（不提交） |
| `review answer <作品> --file <答卷>` | 收看片的 agent 填好的答卷；漏答、抄错图上的码、答「否」没写哪一帧都退回。第二遍收下后写审片记录、列出毛病、重做送审页 | `films/<名>/review/<闸>-<日期>.json` |
| `review settle <作品> <编号,…> --as fixed\|not-a-problem\|keep` | 给毛病一个着落；`fixed` 要那一镜的画面（或声音）真的变过才收，`keep` 要用户原话 | 同上 |
| `status <作品>` | 走到哪一步、闸门、最近各类运行、入库的最近一版终渲有没有结论、下一步命令 | 无 |
| `stats [目录] [--meta <分类表.json>]` | 片型表（§6）：只读，把一个目录下全部作品的终渲摘要与审片记录按路线、作品分类汇总；默认仓库的 `films/` | 无 |
| `job-status <作品> [任务号] [--events] [--cursor N] [--wait] [--timeout 秒]` | 省略任务号列出任务。指定任务号可查看状态，`--events` 从已读条数开始取一页，并返回 `nextCursor`。`--wait` 把事件逐行写入 stderr，完成退出 0，失败或失联退出 1，取消退出 130，等待超时退出 124 | 只读 `out/jobs/` |
| `job-cancel <作品> <任务号>` | 请求协作式取消并立即返回。`requested` 表示是否发出请求，可用 `job-status --wait` 等到任务结束 | 活动任务的 `out/jobs/<任务号>/cancel.json` |

后台任务的记录在 `<作品>/out/jobs/<任务号>/`（`job.json` 任务说明、`state.json` 状态、`events.ndjson` 事件、`checkpoint.json` 续跑进度），同一部作品同一时刻只跑一个。agent 用 `beiming film job-status|job-cancel` 查看和取消。任务结束（成功、失败、取消都算）时，它起的子进程会被一并结束，之后才放开作品的任务锁；有没能结束的，进程号记在 `state.json` 的 `orphans` 里，它们还在时不让续跑。任务要起进程，用 `tools/film/lib/proc.mjs` 的 `exec`，或者不带 `detached` 的 `spawn`：自己另立进程组、领头进程又先退出的子进程找不到；Windows 上只清得到经 `exec` 起的。任务目录里的文件和 `out/jobs/` 下的两个锁文件只认「只有这一个名字」的普通文件：符号链接、别处文件的另一个名字（硬链接）、管道，一律拒绝读写。工作进程开工时先进入任务目录、核对它确实在作品目录里，之后只按相对名字读写：任务跑着时把任务目录或它上面哪一级换成指向别处的链接，状态和续跑进度也写不到作品之外。所以任务函数执行期间，进程的当前目录是任务目录——任务里的相对路径、它起的子进程的默认目录都落在这里，要读写别处请用绝对路径；Windows 上任务跑着时这个目录不能改名或删除。任务失联但进程还在时，续跑前会拿进程号和启动时刻去核对它是不是当初的工作进程：对得上才结束它再接手；对不上或查不到（Windows 上查不到）就不动它、也不接管，按提示人工确认后再续跑。别的机器上跑的任务只看心跳；别的机器还握着没过期的任务锁（五分钟内动过）时，续跑直接报「正忙」，不改状态、不删取消标记。

每个子命令都有 `--help`（打印到 stdout、退出码 0、不建目录、不启动浏览器或子进程）。帧号从 0 起，`a:b` 是半开区间（含 a 不含 b），与镜头表同口径。

## 2.1 绘制贴图的花费审批

绘制贴图（`node tools/paint/cli.mjs`）每出一张视角图都可能花钱，出片编排里走「先算账、人批准、再动手」：

| 子命令 | 做什么 | 文件 |
|---|---|---|
| `paint-plan <作品> <模型.glb> [绘制选项] [--budget-usd 美元]` | 只读：干跑两次绘制命令（不联系出图服务、不起浏览器），算出这次最多出几张图（已画的只数图还在、校验对得上的视角）、按后端报的单价估多少钱、预算还剩多少。同样的作品、模型、参数、预算、已画进度得到同一个计划号；计划号是内容的摘要，计划文件被改过就不认 | `out/paint-plans/<计划号>.json`（不入库） |
| `paint-approve <作品> <计划号> --max-spend-usd 美元 --quote "<原话>" --source "<出处>" [--source-kind] [--said-at] [--approver]` | 把人批准花钱的原话记成审批单；额度不能低于计划估算、不能超过剩余预算；agent 不能自己批 | `approvals/spend-<YYYY-MM-DD>[-n].json`（随作品提交，只增不改，规范检查 `film.spend-approvals` 把关） |
| `paint-act <作品> <计划号> [--approval 文件名]` | 重新干跑核对计划还有效（模型或参数变了、要出的图比计划多了都拒绝，重新出计划）、审批单合格、额度和预算够，先记台账再启动后台任务，立刻返回任务号；后台任务把核对时算出的张数当硬上限传给绘制命令（`--max-calls`），到了上限就停；等结果用 `job-status --wait`，取消用 `job-cancel`。估算为 0 的计划不用审批 | 台账 `approvals/used/<审批单文件名>`（每张审批单只用一次；和审批单一起随作品提交，清掉 `out/` 不会让已花清零）；成败记忆 `out/paint-memory.json` |
| `paint-status <作品>` | 只读：计划、审批、已花金额、绘制类后台任务、绘制会话、成败记忆 | 无 |

后台任务跑完（成功、失败、取消都算）按实际向出图后端发出的请求数结算台账：绘制会话在每次出图前先把累计次数记进 `paint-run.json`，失败、被取消、图没存下来的那次也算；任务结束后会话记录读不出来就按上限记。要花钱的任务开工前先认领花费预留，认领不到（已经被别的任务用过）就不开工。并把每个视角的成败记进成败记忆，下次出计划时对上次失败的视角给出提醒；成功后强检 `provenance.json`（和绘制命令报的摘要一致、内容合格）和 AI 生成声明（用 AI 出图时 `film.json` 要写 `"aigc": { "contains": true, "tools": ["ComfyUI"] }`）。计划只认命令行选项：环境变量里的 `BEIMING_PAINT_*`、`COMFY_URL` 在干跑和执行时都去掉。金额一律换成整数微美元比较。本仓库只有本机零花费的出图后端（`procedural`、`comfyui` 单价都是 0）。

退出码：`paint-plan` 0 / 2 用法（含模型不在仓库里、绘制命令自己的用法错）/ 3 缺环境 / 4 没声明 AI 生成内容、工作流不合格；`paint-approve` 0 / 2 没有这份计划、缺原话或出处 / 4 审批单不合格或超预算；`paint-act` 0 已启动 / 2 / 4 计划过期（模型或参数变了、要出的图比计划多）、要审批、审批不合格、超额度或超预算、审批单已用过 / 5 已有活动任务。

`paint-approve` 不进 MCP（`beiming mcp connect` 的八个工具里没有绘制）：批准花钱只能来自人的原话，命令行入口由原话和出处约束（和 `film review approve` 同一口径）。审批单只写在 `approvals/`，从不在 `review/` 下建文件。

## 3. 运行目录（附录 C4）

```text
films/<名>/out/
  <run-id>/                 一次运行；run-id = UTC 的 YYYYMMDD-HHMMSS-<提交前 8 位>[-dirty]（同一秒已被占用时顺延一秒，不加后缀）
    master.mp4 web.mp4 player.html contact.jpg poster.jpg run.json
    film.effective.json     本次生效的作品描述：--profile 换了画幅或帧率时才有（§4「档位与作品描述」），QA 读它
    qa/report.json report.md contact.jpg   机器 QA 门的报告（附录 C8）
    checks/output.json      编排器对主产物的核对（完整解码计帧、画幅、帧率、音轨）
    events.json timeline.json kinematics.json   页面导出的事件表与可选逐帧画面遥测（A / C）
    audio/mix.wav audio/stems/ audio/dialogue/ audio/qa.json   混音、分轨、自动合成对白与前置声音 QA 报告（A / C）
    native/ technical.json  B 的原生清单与原生入口的核对
    logs/<步骤>.log         每一步的完整输出
    work/                   中间件（work/video.mp4 是逐帧中间件）；work/tmp 是子进程的 TMPDIR，运行结束删除
  latest                    指针文件：最近一次整条链跑完且没失败的 build（含 --no-qa、--size 的工作版，run.json 分别记 blocked、
                            rendered；--to 提前停、失败、中断不更新）；不是符号链接，兼容 Windows。作品描述包的状态机按它找
                            「最近一次运行」，再看那次的 kind 与 status
  latest-<stills|animatic|render>   同口径
  cache/<步骤>/<输入哈希>/  步骤缓存（硬链接，不占双份空间；随时可删）
  .lock                     作品锁：同一作品同一时间只允许一次运行，另一次退出码 5
films/<名>/review/
  <闸>-<日期>.json          审片记录（§6），随作品提交
  runs/<run-id>.json        终渲摘要（§6）：每出一版终渲写一份，随作品提交；`out/` 里的东西都不提交
```

镜像作品（film.json 写了 `mirror.paths = "repo"`，如描述仓库根《北冥》样片的 `films/beiming-10s`）的路径相对仓库根，运行目录默认在 `mirror.outDir`（《北冥》是 `out/beiming/<run-id>/`）。产物只写进运行目录：现有脚本写死的旧位置（作品目录的 `events.json`、`out/mix.wav`、原生入口的 `out/native.mp4` 等）由编排器临时登记、运行结束（成功、失败、被中断都一样）还原，run.json 的 `legacyRestored` 记录还原了什么。运行前后各取一次 `git status`，作品目录以外多出的改动写进警告与 `repoTouched`（只报告、不还原）。

## 4. 出片链

| 路线 | 步骤（`--from` / `--to` 用这些名字） | 调用的现有工具（编排器不重写它们） |
|---|---|---|
| A、C（页面型 / 离屏） | `probe → mix → cuecheck → video → mux → web → label → poster → contact → player → qa` | `engine/render/events.mjs`（页面契约 + 事件表 + 可选 `--telemetry`，或离屏 `offscreen probe`）、可选 `engine.audio.voice`（`dialogue.json`）、film.json 的声音脚本或 wav、`python -m engine.audio.qa`（前置硬门）、`python -m engine.audio.cuecheck`、`engine/render/video.mjs`（或 `engine/offscreen/cli.mjs`）、`engine/render/mux.sh` / `lib/mux.mjs` |
| B（原生） | `prepare → preflight → native → web → label → poster → contact → player → qa` | `engine/native/prepare.mjs`、`engine/render/native.mjs --check-only`、`native.mjs --mux copy --out …` |
| D（物理光追） | `preflight → bundle → mix → cuecheck → pathtrace → mux → web → label → poster → contact → player → qa` | `engine/pathtrace/runtime.mjs`、`engine/pathtrace/bundle.mjs`（画片名字形、打包 + `work/texts.json` 探测）、声音脚本与 `cuecheck`、`threert-render serve` 热驻留光追、`engine/render/lib/mux.mjs` |
| 预演 | A、C：`probe → mix → video → preview → label → contact → player`；B：`prepare → preflight → native(draft) → label → contact → player`；D：`preflight → bundle → mix → pathtrace(preview) → preview → label → contact → player`；三条最后都有 `forecast` | 同上 |

- 页面型（与离屏切换）步骤定义在 `engine/render/build.mjs`，B 的在 `tools/film/lib/native-steps.mjs`，D 的在 `tools/film/lib/pathtrace-steps.mjs`，四条路线共用的交付步骤（网页版、AIGC 标识、海报、联系表、播放页、QA）在 `tools/film/lib/deliver.mjs`。
- **提前查**（`tools/film/lib/early-checks.mjs`，调的是 `tools/qa/cli.mjs`，标准、容差、豁免同成片质检）：`build` 和 `mix` 在混音做完时拿混音文件查声画，有会被拦的当场停（退出码 4），正在渲的画面一起停掉；`--no-qa` 和 `--size` 的工作版不查。小样的 `forecast` 步骤按半分辨率看，边缘线和露底的位置提醒不报；有对白表或没有混音时不查声画（小样放的是替身声音）；B 路线的字由渲染程序在出小样和出整片时各查一遍（裁切、安全区、停留、对比度），成片质检不查，缺字要人看；D 路线的对比度要到成片质检才查得出；网页里的字有时现在量不出对比度，会说“还不知道”。
- **开工前预检**：建运行目录后、渲染第一帧之前调 `tools/env/preflight.mjs`（约 1 秒，不启动浏览器）：全部要 ffmpeg、python（另查 Pillow）、browser；A / C 出片有声时要 sh（`mux.sh`）；要跑声音脚本、拍点核对或 B 的素材准备时要 `python:audio`；B 要 `r3d`。缺什么一次说清，退出码 3。
- **缓存**：带输入哈希的步骤（mix、cuecheck、video、mux、web、prepare、native）输入没变就复用。video 的键包括作品目录（最外层的 `.md`，和 film.json 里的 `docs`、`flow`、每镜 `purpose` 不算，改了不重渲）、页面会 import 的 engine 层（core、form、shade、stage、look、paint、overlay、assets）、fonts、assets、src、渲染器文件、传给 video.mjs 的参数、Playwright 与浏览器版本、`BEIMING_ANGLE`、平台。`--no-cache` 全部重跑；`--from X` 从 X 起强制重跑，X 之前带哈希的步骤必须能复用（否则用法错误并说明是哪一步）。
- **页面帧率**：video.mjs 按 `window.FPS`（没声明按 24）量化一拍二 / 一拍三。与档位帧率不同时，终渲退出码 4；工作版告警并加 `--any-fps`。
- **软件渲染**：WebGL 落到 SwiftShader / llvmpipe / WARP 时，`--gpu required`（默认）退出码 3；`--gpu any` 或 `software-ok`（CI 冒烟、没有显卡的机器）放行并在 run.json 记 `softwareFallback`。没写 `--gpu` 时读环境变量 `BEIMING_GPU`，`check` 也按它判。
- **画面遥测、自动对白与前置声音 QA（A、C）**：
  - **按需逐帧遥测（`audio.telemetry = true`）**：`probe` 向 `events.mjs` 传 `--telemetry`（及可选 `audio.telemetryScale`），把全屏运动能量与 `window.AUDIO_TELEMETRY` 角色快照写出为 `<运行目录>/kinematics.json`，并通过 `BEIMING_KINEMATICS`（同时临时放一份到作品目录兼容 `cues.load(HERE).kinematics`，运行结束还原）交给声音脚本；未开启时保持常规快探速度。
  - **自动对白构建（`dialogue.json`）**：`audio.mode = "script"` 且作品目录存在 `dialogue.json`（未设 `audio.dialogue = false`）时，`mix` 将其纳入缓存键，在跑声音脚本前自动执行 `python -m engine.audio.voice build` 输出到 `<运行目录>/audio/dialogue/`（缓存于 `<outRoot>/cache/voice`，`animatic` 自动切 `--provider synthetic`），并通过 `BEIMING_DIALOGUE_DIR` 传给声音脚本。配乐可在开工阶段用 `beiming audio music build <作品>` 生成导引轨或 ACE-Step 1.5 Cover 配乐（含 AIGC 标识描述符）。
  - **分轨收集与前置声音 QA 快败门（`audio/qa.json`）**：声音脚本直写 `BEIMING_AUDIO_OUT` 与 `BEIMING_AUDIO_STEMS`（或旧约定 `<作品>/out/{mix.wav,stems/}` 回拷）；`build`（未设 `--no-qa`、`--size` 或 `audio.qa = false`）在 `mix` 末尾自动运行 `python -m engine.audio.qa --report <运行目录>/audio/qa.json --json`，遇到响度、真峰值、首尾爆音、严重掩蔽或对白清晰度（`audio.dialogue`）硬门失败时立即以退出码 4（`contract.audio-qa-failed`）拦截，避免白跑耗时的 `video` 逐帧渲染；软告警记入 `run.json` 的 `warnings`。
- **响度**：mux.sh 固定归一到 −14 LUFS、真峰值 ≤ −1.2 dBTP。档位要别的目标（broadcast −23）时终渲退出码 4，工作版告警（渲染器 v2 的 Node 封装合入后按档位归一）。
- **网页版**：从逐帧中间件（A、C、D）或原生母版（B）编一次 H.264 High@4.1、crf 19 + maxrate 14 Mbps、GOP 2 秒、faststart，色彩一次性转成 BT.709 有限范围并写全四个标签；长边超过 1920 时缩到 1920；声音直接复制母版的 AAC（不二次编码，响度与母版一致）。`web` 步骤会在 `steps[].meta`（同步写入 `run.json` 与步骤缓存）记下来源画面源与母版指纹：`from`、`fromSha256`、`master`、`masterSha256`（写隐式 AIGC 标识前的母版容器文件哈希；当 `aigc.contains = true` 时，后续 `label` 步骤会重写母版容器元数据，最终交付母版的文件哈希以 `run.json` 的 `outputs` 为准）与母版首个视频流指纹 `masterVideoStreamSha256`（与 `engine/render/README.md` 的 `videoStreamSha256` 同口径，跨无损写入隐式 AIGC 标识保持不变）。
- **AIGC 标识（D11）**：film.json 的 `aigc.contains = true` 时，`label` 步骤用 `core/foundation/aigc.mjs` 的 `ffmpegMetadataArgs`（制作方「北冥引擎 Beiming Engine」，ProduceID = `<作品 id>@<run-id>`，类别取 `aigc.kinds`，缺省 visual；生成工具取 `aigc.tools`）给 master.mp4、web.mp4（预演是 animatic.mp4）写 mp4 comment；只改容器元数据、码流逐位不变；写完读回核对，run.json 的 `aigc.comment` 记下写入的字符串。播放页另写显式标识。
- **联系表**：只取本次运行的帧（从本次视频按帧号解码，不会混进旧静帧）。概览约 20 格（24 fps × 240 帧时每 12 帧一格，含片尾帧），每个切点另有前 3 后 3 的逐帧条；每格标帧号、时间码、镜头号，切点帧用橙色标出。
- **播放页**：`tools/make_html.py`，标题、画幅、时长、镜头分段与切点来自 film.json 与本次运行；逐帧步进（← →）、跳切点（Shift + ← →）、时间码与帧号。40 MB 以内内嵌成单文件，更大的引用同目录视频（`--embed`）。
- **机器 QA 门**：`node tools/qa/cli.mjs report <运行目录>/master.mp4 --film <作品描述> [--page <页面目录> --size <宽x高>] [--events <运行目录>/events.json] [--profile <档位>] --out <运行目录>/qa --json`：交付规格、画面异常、文字（页面型）、底板、声画同步、已知问题台账。硬门不通过时整个出片退出码 4，结论写进 run.json 的 `technicalAcceptance`（证据 `qa/report.json`，相对运行目录；`technicalAcceptance.film` 记 QA 读的是哪份作品描述）。QA 缺环境退出码 3；参数不被接受（版本不一致）记 not-run 并告警。页面型作品把视口 `--size` 明确交给 QA；film.json 没写 `events` 而页面导出了 `window.EV`（C 路线）时，把运行目录里的 `events.json` 交给声画同步组（QA 原本到作品目录找，编排器把这份导出写进了运行目录）。
- **档位与作品描述**（复核 must 的修正）：机器 QA 有意要求作品描述的画幅、帧率与档位一致，解码帧数等于作品描述的 `frameCount`，文字组按作品描述的画幅开页面（docs/quality/QA-GATE.md §4.1）。所以 `--profile` 换成画幅或帧率与 film.json 不同的档位时（例如横屏作品出 `vertical-1080x1920-30`），编排器在运行目录写 `film.effective.json`：`output` 换成档位的 profile、宽高、帧率、帧数；帧率变了时镜头（首尾相接、最后一镜止于新帧数）、事件、停顿、海报帧、`qa` 的有意区间与豁免帧段按比例换算（与 `tools/new-film.mjs` 的 `rescaleFrames` 同口径），按秒写的不动；`id` 显式写上。QA 的 `--film` 指向它，run.json 的 `filmEffective` 记来源、哈希与改动；作品目录的 film.json 不改。换算后有镜头一帧不剩时出片前就拒绝（退出码 4）。`docs/quality/waivers/<id>.json` 里按帧号写的豁免不随帧率换算。B 路线的档位必须与 film.json 一致（原生运行时按 film.json 出片），不一致时出片前拒绝。
- **改画幅的工作版（`--size`）**：不是交付件。交付 QA 按档位查画幅必然不过，所以不跑，`qa` 步骤记 skipped；编排器照常核对帧数、画幅、帧率与音轨（不符退出码 4），符合时退出码 0，run.json 的技术验收记 `not-run`、规格核对记 `specCheck`、`status` 记 `rendered`（作品描述包合入前记 `blocked`）、`deliverable: false`。不能与 `--final` 同用。《北冥》的 `--4k` 就是这一种。
- **检查顺序**：build 先把用法与契约全部查完（作品描述、页面目录、档位、`--size` / `--final`、步骤名、终渲档位须在 film.json 的 `deliveries` 里），再判新片的看片流程和上一版有没有结论（命令里带的 `--waive` 一起算）、写 `--waive` 的审片记录、判 `--delivery-mode review` 的闸门、开运行目录；前面任何一项不过都直接退出，不做后面的。`--final --delivery-mode review` 配没有用户原话的 `--waive` 是用法错误。
- **主产物核对**：完整解码计帧，帧数、画幅、帧率、音轨任一与作品描述不符退出码 4，核对记录写 `checks/output.json`；再记逐帧解码 md5（`frameHashes`，复现时逐帧比对）。

## 5. film.json 里编排器读的字段

出片编排使用 film.json v2（附录 C6）。`beiming film check <作品目录>` 转调 `node engine/production/film.js check`。旧 v1 文件先运行 `node engine/production/film.js upgrade <作品目录> --write`，按提示补齐字段，再检查。时长与画幅以 `output` 为准。

| 字段 | film.json v2 | 说明 |
|---|---|---|
| 路线 | `route` | a / b / c / d；旧名 beiming、r3d 按别名处理并告警 |
| 片名 | `title` | 还是 `{{TITLE}}` 占位符时拒绝（那是模版目录） |
| 时间与画幅 | `output.{profile,width,height,fps,frameCount}` | 时长由 `frameCount / fps` 得出 |
| 交付档位 | `output.profile` | `--profile` 覆盖；终渲必须是明确档位（D07）；定义取 `engine/production/profiles.json`，缺时用与 D07 一致的内置表并告警 |
| 镜头表 | `shots[{id,in,out}]` | 半开区间、首尾相接覆盖整片才拿来标切点，否则告警 |
| 事件表 | `events[{id,frame,shot}]` | 预演提示音的位置；QA 声画同步按 `events[].audio` 核对 |
| 声音 | `audio.{mode: script\|wav\|none\|native, script, wav, telemetry?, telemetryScale?, dialogue?, qa?}` | `--audio` 覆盖（none、x.wav、x.py / x.sh / x.mjs）；`telemetry: true` 开画面遥测；B 由 `native.audio` 在准备阶段生成 |
| 看片流程 | `flow`、`docs.brief`、`shots[].purpose` | `beiming new` 写好 `"flow": 1` 和 `brief.md`；有这个标记的走看片流程（§1），没有的是老作品 |
| 闸门 | `gates.{look,animatic}` | 只能写 `required`；跳过要有用户原话的豁免 |
| 页面目录 | `page`（相对作品目录）或 `entry`（html，相对路径基准） | 缺省是作品目录；镜像作品是 entry 所在目录 |
| 镜像 | `mirror.{paths: "repo", outDir}` | 路径相对仓库根；运行目录在 outDir |
| 海报帧 | `posterFrame`（帧） | 缺省片长 60% 处 |
| 拍点核对 | `cuecheck.{grid,tolMs,silence,quietDb}` | 写了才跑，超差退出码 4 |
| 原生 | `native.*` | 原样交给 `engine/native/prepare.mjs` 与 `engine/render/native.mjs` |
| 物理光追 | `pathtrace.{preset,spp,animaticSpp,denoise,seed,shotSpp,overlay}` | D 路线专用：采样、降噪与按镜头 ID 升采样配置（D13） |
| AIGC | `aigc.{contains,note,kinds?,tools?}` | 成片隐式标识 + 播放页显式标识（D11） |

声音脚本除了旧约定（写 `<作品>/out/mix.wav`），还能读环境变量 `BEIMING_AUDIO_OUT`（直接写到运行目录 `audio/mix.wav`，最好）、`BEIMING_AUDIO_STEMS`（分轨目录 `audio/stems/`）、`BEIMING_DIALOGUE_DIR`（自动构建的 `dialogue.json` 产物目录）、`BEIMING_KINEMATICS`（开启 `audio.telemetry` 时的 `kinematics.json` 路径）、`BEIMING_FILM`、`BEIMING_RUN`、`BEIMING_EVENTS`、`BEIMING_TIMELINE`、`BEIMING_DUR`、`BEIMING_FPS`、`BEIMING_FRAMES`、`BEIMING_WIDTH`、`BEIMING_HEIGHT`、`BEIMING_PROFILE`；`PYTHON` 指向选中的解释器。

## 6. 运行记录与闸门记录

**run.json**（附录 C8，写之前用 `engine/production/project.js` 的 `validateRenderResult` 按 strict 口径自检）：`schemaVersion`、`kind`（作品描述包的运行类别：`final` 终渲 · `preview` 工作版出片 · `animatic` · `still` 静帧与帧段）、`job`（编排器的子命令类别）、`final`、`status`、`outcome`、`projectId`、`shotId`、`route`、`backend`、`sourceCommit`、`dirty`、`argv`、`rerun`（从仓库根照抄就能重跑的命令）、`tools{node,playwright,browser,ffmpeg,python,r3d?}`、`preflight`、`actualDevice`、`actualGraphicsBackend`、`actualEncoder`、`softwareFallback`、`profile`、`expected`、`filmEffective{path,sha256,from,fromSha256,profile,changes}`、`deliverable`、`output{path,sha256,width,height,fps,frames,pixFmt,color,audio}`、`outputs[{path,sha256,kind}]`、`frameHashes`、`audioHash`、`timing`、`steps[]`、`technicalAcceptance{status,evidence,report,by,summary,skipped,failed}`、`specCheck`、`creativeAcceptance{status,reviews[],events[],styleComparison[]}`、`gates`、`waivers`、`aigc`、`warnings[]`、`legacyRestored[]`、`repoTouched[]`、`validation`、`error`。

| status | 含义 |
|---|---|
| `passed` | 技术验收通过：build 由机器 QA 门判定 |
| `rendered` | 非交付件（stills、render、animatic，以及 `--size` 改画幅的 build 工作版）跑完：不跑交付 QA，编排器的规格核对记在 `specCheck`（校验器还不认 `rendered` 的版本里：stills、render、animatic 记 `passed`，`--size` 工作版记 `blocked`） |
| `failed` | 运行出错，或 QA 硬门不过 |
| `blocked` | 没能完成技术验收：缺环境、作品被占用、用法错误；或画面已出但 QA 没跑（`--no-qa`、`--to` 提前停）；或记录缺实测字段 |
| `accepted` | 只由 final 闸的用户认可写入（`review approve final`，且技术验收已通过、校验器认可） |

`outcome` 另记编排本身：`complete`（整条链跑完）· `partial`（`--to` 提前停）· `failed` · `interrupted`。

**闸门记录**的格式以作品描述包为准（`engine/production/review.js`；它在仓库里时由它生成、校验、判定，否则用 `lib/gates.mjs` 的同格式实现）：`films/<名>/review/<闸>-<YYYY-MM-DD>[-n].json`，一条记录一个文件，只增不改，随作品源码提交：

```json
{ "schemaVersion": 1, "film": "my-film", "gate": "look", "decision": "approve",
  "reviewer": { "kind": "human", "name": "用户" }, "quote": "这版颜色可以",
  "source": { "kind": "session", "ref": "会话 2026-11-10 第 12 条", "at": "2026-11-10T15:32:00+08:00" },
  "recordedBy": { "kind": "ai", "name": "agent（beiming film review）" }, "recordedAt": "2026-11-10T15:33:05+08:00",
  "reviewed": [{ "path": "out/20261110-073300-1a2b3c4d/contact.jpg", "sha256": "…", "kind": "image" }] }
```

- approve / reject / waive 只能由人做（`reviewer.kind = human`），带用户原话与出处；原话是占位符或自评口吻（「代理检查通过」）的记录无效。agent 只能写 `comment`。
- approve 绑定用户看过的文件与 sha256；animatic 的认可冻结镜头表签名，之后切点改了自动失效（`stale`），要把新的预演给用户看；look 的认可冻结风格 id 与版本。
- 每道闸取最后一条有效的人工决定：`approved` / `waived` / `rejected` / `stale` / `missing`。不合格的记录不放行任何闸，`status` 会列出来，仓库规范检查 `film.review-records` 报错。
- 打回要记到能定位：`review reject <闸> <作品> --quote … --source … --reviewer … --issues-file <文件.json> --must-change "<下次必须改什么>"`。文件是问题条目数组（[docs/creative-review/issue.schema.json](../../docs/creative-review/issue.schema.json)）：每条写 `frame` 或 `frames`（可加 `shot`）、`layer`（十二层之一）、`problem`、`priority`；条目写了 `dimension` 的，记录的 `rejectedOn` 取这些维度。条目不合格退出码 4、不写记录；不带条目的打回照记，但片型表里只能算「没有定位到层」（警告 `reject-unlocated`）。`review note` 同样能带 `--issues-file`。

**终渲摘要**：`films/<名>/review/runs/<run-id>.json`，run.json 的派生物，`build --final` 出了成片就写（机器 QA 没过的也写），`film qa` 补跑后按新结论重写；随作品提交，换一份检出、换一台机器都读得到。只留文件名与指纹，不带本机路径、用户名、主机名与命令行：

```json
{ "schemaVersion": 1, "film": "my-film", "runId": "20261221-020000-1a2b3c4d", "route": "c", "profile": "web-1080p24",
  "sourceCommit": "1a2b3c4d…", "dirty": false, "startedAt": "…", "finishedAt": "…", "seconds": 200,
  "device": "<显卡型号>", "graphicsBackend": "metal", "softwareFallback": false,
  "output": { "file": "master.mp4", "sha256": "…", "width": 1920, "height": 1080, "fps": 24, "frames": 192 },
  "files": [{ "file": "master.mp4", "kind": "master", "sha256": "…" }, { "file": "web.mp4", "kind": "web", "sha256": "…" }, { "file": "contact.jpg", "kind": "contact", "sha256": "…" }],
  "qa": { "status": "passed", "failed": [] } }
```

- `qa.status`：`passed`（机器 QA 通过且运行记录完整）· `failed`（`failed` 列出没过的检查项）· `not-run`（成片出了但机器 QA 没能跑起来，例如 QA 工具不完整；`--final` 不能用 `--no-qa` 跳过）· `blocked`（QA 做完但运行记录不全）。
- 重出终渲的规则（§1）按它判：取同一档位最近的一份摘要，`qa.status` 是 `passed` 才要求有结论；结论是 `review/` 里 `reviewed[].sha256` 对得上 `files[].sha256` 的 final 记录（approve / reject / comment；新片的 comment 只认看片的答卷）。放行的依据记进新一版 run.json 的 `gates.previousFinal`（`{ runId, qa, reviews[] }`：上一版是哪次运行、它的机器 QA 结论、算作结论的审片记录）。判定只有一份，在 `engine/production/review.js` 的 `previousFinalVerdict`：`node engine/production/film.js gate <作品> final` 给同样的答案，`beiming film status` 列出入库的最近一版有没有结论（运行目录不在本机时也看得到）。
- 那次的运行目录不在本机（换了检出）时，`review … final --run <run-id>` 按摘要里的指纹绑定（警告 `run-not-local`，不回写 run.json）。用户的原话只记到用户看过的那一版：`approve` / `reject` 不带 `--run` 时不会记到本机没有运行目录的那一版，最近一版只有摘要时退出码 2、要写明是哪一版；agent 的 `note` 不带 `--run` 照旧取最近一版。`--run` 写明的运行找不到时三种动作都退出码 2、不写记录。远程出片（引擎仓库里的 `node tools/remote/cli.mjs render`）时摘要在信封 `outputs` 里（kind `final-summary`），跟着取回到发起出片的那份检出；远端只看得到已提交的内容，上一版的摘要与审片记录要先提交。

**片型表**：`beiming film stats [目录]` 只读这两样入库的东西（摘要与审片记录，不读 `out/`），所以对仓库外放作品的目录也能跑。片型 = 路线（film.json 的 `route`）+ 作品分类（默认 `site/data/works-meta.json` 的 `family`，`--meta` 换别的分类表）；分类表里没有的作品归「未分类」并点名。每条路线一行小计，路线下每个分类（一种片型）各一行，都给：作品几部、终渲几版、机器 QA 通过几版、用户认可几部、打回几条、打回集中在哪几层；另列「机器 QA 通过却被用户打回」的版本。审片记录算不算数与闸门同一口径（不合格的、属于别的作品的不计入，另报条数）；读不懂的、属于别的作品的摘要也不计入，警告里点名文件。目录与 `--meta` 的相对路径按敲命令时所在的目录算。摘要从这条规则起才有，之前的旧终渲不计入版数。

**记录放哪**：本仓库是公开的，这里只提交示例作品和它们的摘要、审片记录。自制片与客户片的作品目录放在各自不公开的仓库里，摘要与审片记录跟着作品目录走、随那边提交；`beiming film stats <那边放作品的目录>` 同样出表。

## 7. 退出码与 --json（附录 C1、C2）

`0` 成功 · `1` 运行失败 · `2` 用法错误 · `3` 环境或依赖缺失（ffmpeg、Python 包、浏览器、R3D_BIN、软件渲染、QA 缺环境）· `4` 契约 / QA / 闸门不通过 · `5` 作品被占用 · `124` 超时（单步超时或连续无输出的看门狗，已结束整棵进程树）· `130` / `143` 收到 SIGINT / SIGTERM（已结束子进程、还原旧位置、写好 run.json、放锁）。

`--json` 时 stdout 只有一个对象 `{ schemaVersion: 1, ok, exitCode, command, error: {code, message, hint} | null, outputs: [{path, sha256, kind}], runJson, warnings[], data }`，过程日志全部走 stderr。`error.code` 的前缀与退出码对应（`usage.` 2、`env.` 3、`contract.` 4、`busy.` 5、`timeout.` 124、`signal.` 130 / 143、其余 1）。build 的 `outputs` 列出成片、网页版、播放页、联系表、QA 报告与 run.json（仓库相对路径、带 sha256，`tools/remote` 据此取回并核对）；`data` 有 `runId`、`runDir`、`status`、`technicalAcceptance`、`steps`；接了逐帧计量的命令另有 `cost: { gpuSeconds, renderedFrames }`，是这一轮实际花的显卡秒（口径见 [engine/render/README.md](../../engine/render/README.md)「显卡秒的口径」）。哪些命令接了计量只登记在 `lib/session.mjs` 的 `METERED_COMMANDS`：`build`、`animatic`、`stills`、`render`（覆盖页面型、离屏、原生 B、光追 D 全部路线）；它们没走到逐帧渲染或复用缓存时报 0，渲染器走常驻守护进程、缺少逐帧分段计时、未写出定稿、累计数值溢出（`usage-overflow`）或强杀后子进程树未确认退出时一律省略 `cost` 并附 `costGap`（经远程工具派发时据此标不完整、进待补账）。多批次或分段渲染里只要有部分批次已定稿、另一批次失败或未定稿，编排器仍将整轮标为不完整并省略 `cost`，同时把已核验批次小计与逐批明细保留在 `run.json` 的 `usage`、`--json` 信封的 `data.partialCost` / `data.usageRecords` 以及 `BEIMING_USAGE_RECEIPT` 中，供待补账复核。不出帧的命令（`mix`、`assemble`、`qa`、`check` 等）既不带 `cost` 也不带 `costGap`；D 路线的 `check` 会试渲几张小图，也不计。

被中断（130 / 143）时：先给逐帧渲染器发停止通知（IPC `{ type: 'stop' }`，跨平台；单步超时后紧接取消复用同一个停止请求，不重复发），等它自己收尾、写出定稿再读用量，最多等 10 秒，等不到再强杀整棵进程树并核验退出；只有确认全部子进程退出且定稿有效才附 `cost`，否则省略并保留已核验的 `partialCost` / `usageRecords`。编排器启动时把 `BEIMING_USAGE_RECEIPT` 从子进程环境中剥离，只在 `closeSession` 收尾时由父编排器自己写回最终回执（防止子渲染器覆盖汇总回执）。收尾期间挡下别处的退出（例如浏览器启动器默认的信号处理会自己以 130 退出），等信封写完再退。收尾最多 30 秒：主线程与独立线程的看门狗共用同一个单调截止点（子进程无输出看门狗同样走单调时钟），发信封前复查，过了截止不发信封直接退出；主线程卡在同步操作上时看门狗到点照样结束进程（那时同样没有信封）。不能发信号的场合（Windows），给 `film` 本身发 IPC `{ type: 'stop' }` 等同 SIGTERM，以 143 退出。出错时信息只有一行原因加一行下一步；`BEIMING_DEBUG=1` 时内部错误另打堆栈。

## 8. 环境变量

| 变量 | 作用 |
|---|---|
| `BEIMING_PYTHON` / `BEIMING_PY` / `PYTHON` | 装了 `requirements.txt` 的 Python（声音、联系表、播放页）；不设时按 `tools/env/py.mjs` 的顺序找（`.venv` → python3 → python → `py -3.12`），Windows 上没有 python3 也找得到 |
| `FFMPEG` / `FFPROBE` | 指定 FFmpeg（≥ 7，带 libx264、aac、ebur128）；与 `tools/env/lib/ffmpeg.mjs` 同口径 |
| `BEIMING_SH` | 过渡期的 POSIX sh（`mux.sh`、`.sh` 声音脚本）；Windows 上自动找 Git for Windows 的 `bin\sh.exe` |
| `BEIMING_ANGLE` / `BEIMING_CHROME` / `BEIMING_READY_TIMEOUT` / `BEIMING_FRAME_TIMEOUT` | 页面渲染器的 GPU 后端、浏览器、等就绪与单帧上限（见 `engine/render/page.mjs`） |
| `R3D_BIN` | B 路线仓内 `packages/r3d/`（`beiming-r3d`）构建到仓外缓存的原生运行时可执行文件（D21）；没设时 B 的命令退出码 3 并提示运行 `node engine/native/runtime.mjs build` |
| `BEIMING_PT_BIN` | D 路线路径追踪运行时 `threert-render` 可执行文件（默认查找 `~/.cache/beiming/pathtrace/<版本>/bin/threert-render`，D13） |
| `BEIMING_CJK_FONT` | 联系表标注用的中文字体文件（与声音自检图共用这一个设置）；不设时找系统里同时含中文与拉丁字母的字体 |
| `BEIMING_DEBUG=1` | 编排器自身的内部错误（退出码 1、`failure.internal`）另在 stderr 打印堆栈 |

## 9. 跨平台

- macOS（Apple Silicon，Metal）：全部命令实测（单元、契约、端到端 A / B / C、真 QA 的竖屏口径）。
- Linux：改到环境或随包文件的合并请求，流水线都实测（`env-smoke`，没有显卡、软件渲染）：从 npm 装好的包里新建四条路线，C 路线照看片流程出正式版、再出一版，A 路线出小画幅。
- Windows：同一套步骤、同样的时候在流水线上实测，文件夹名带中文和空格。编排器、页面渲染、音画封装、联系表、播放页、QA 都不经 shell；只有 `.sh` 声音脚本（如《北冥》的 `audio/build.sh`）要 POSIX sh，预检会说清，Git for Windows 装在默认位置时自动找到，不用改 PATH。有 NVIDIA 显卡的 Windows 机器上还没有用装好的包实测过。PowerShell 设环境变量：`$env:PYTHON="<盘符>:\<路径>\python.exe"; beiming film build films\my-film`。
- 子进程整棵树清理：POSIX 上按进程组与父子关系结束（含 Playwright 自建进程组的浏览器），Windows 上 `taskkill /T /F`。子进程的 TMPDIR 指到运行目录（`work/tmp`，结束整体删除），浏览器配置目录也在其中。
- B 路线的作品目录必须**真实位于**仓库的 `films/` 下：原生运行时按真实路径打包 `film.tsx`，指向仓库外的链接会找不到 `../../engine/native`，编排器提前以用法错误拒绝。

## 10. 与其它工作包的接口

| 包 | 用法 |
|---|---|
| 命令约定库 `core/foundation/cli.mjs`、`cli.py` | 全部子命令的参数、帮助、信封、退出码；`lib/exit.mjs` 的 FilmError 继承 CliError；`contact_sheet.py`、`make_html.py` 用 `cli.py` 的严格解析器 |
| 环境 `tools/env/` | `preflight.mjs` 开工前预检；`core/foundation/python.mjs` 找 Python；`core/foundation/config.mjs` 的 `ffmpegBins`；`lib/sh.mjs` 找 sh |
| 机器 QA `tools/qa/cli.mjs` | `report` 子命令（§4）；`film qa` 补跑 |
| 合规 `core/foundation/aigc.mjs` | `ffmpegMetadataArgs` 写隐式标识 |
| 作品描述包 `engine/production/` | `film.js check`（film check）；`review.js` 的 buildReview / validateReview / writeReview / readReviews / gateVerdict（闸门记录）；`project.js` 的 validateRenderResult（run.json 自检）；`profiles.json`（档位） |
| 渲染器 `engine/render/` | 读 `video.mjs --help` 探测能力（认 `--gpu`、`--profile` 时传；`--size` 的工作版不传档位，档位换了帧率时加 `--any-fps`）；实际 GPU 读 `<输出>.run.json` 的 `gpu.renderer`（日志文字不作接口）；`lib/mux.mjs` 在就用 Node 封装；`plan` 转调 `video.mjs --plan`；编排层兜底超时、看门狗、进程树清理、`.segs-*` 清扫；按镜头局部重渲（`shots.mjs`）还没接（见 §13） |
| 路线模版 | 模版的 film.json 能被 `parseFilm` 读懂（规范检查 `film.templates` 把关）；模版画面能否过真 QA 由各路线包负责 |

## 11. 《北冥》样片

`npm run beiming:build -- [--4k] [--no-audio] [--workers N] [--json]`（= `node tools/film/beiming.mjs`；`sh build.sh` 是参数相同的 POSIX 兼容壳）= `film build films/beiming-10s --page films/beiming-10s --out-root out/beiming --profile beiming-1040p24 --audio audio/build.sh`，再按旧文件名放到 `out/`：`video[_4k].mp4`、`beiming[_4k].mp4`、`beiming_web.mp4`、`beiming.html`、`contact_sheet.jpg`、`mix.wav`。实测新旧两条路出的 `out/video.mp4`、`out/mix.wav` 字节完全相同，`out/beiming.mp4` 的画面与声音逐帧相同、只多了 D11 的 AIGC comment。机器 QA 门对冻结的样片报出已知问题（文字停留、对比度、两个配乐起音，见 `docs/quality/known-issues.json`）时退出码 4，旧文件名照样放好；这些问题的豁免要用户批准（`docs/quality/waivers/beiming-10s.json`）。

## 12. 测试

```sh
node --test tests/film/lib.test.mjs tests/film/cli.test.mjs tests/film/rules.test.mjs   # 秒级：参数、运行目录、缓存、档位、闸门记录、命令契约、规范检查
node tests/film/e2e-run.mjs                                                            # 真渲染：A / C（设了 R3D_BIN 再加 B）按 G1 命令出片、复用、帧段缓存、终渲与认可、中断清理
node tools/repo-check.mjs --only film                                                  # 出片相关的仓库规范检查
```

`npm test -- --only film` 走测试总入口（`tests/film/suite.json` 声明时限）。端到端测试的临时作品放在 `FILM_TEST_ROOT`（默认系统临时目录），`films/` 里只留链接（B 例外：真实目录，测完删除）；`FILM_TEST_KEEP=1` 保留产物；`FILM_E2E_REAL_QA=1` 用真 QA 门（默认用测试替身，只验编排器的接线）。替身由测试进程用预加载钩子接上（`node --import tests/film/fixtures/qa-stub-hook.mjs`，只换掉对 `tools/qa/cli.mjs` 的那一次调用）：编排器本身没有换 QA 实现的环境变量或选项——那等于绕过硬门的后门。A 路线的测试作品由 `makeWork` 代跑 `tools/fonts/subset.mjs`，所以端到端测试另需 Python fontTools、brotli 与字体缓存（`node tools/fonts/fetch.mjs`，或 `BEIMING_FONT_CACHE` 指向已有缓存）。

## 13. 已知限制

- `render` 现在是逐帧静帧（still.mjs / native.mjs --at）加帧缓存；整片按镜头局部重渲（渲染器 v2 的 `shots.mjs` 镜头缓存）还没接进 `build` 的 video 步骤：现在整片的逐帧视频按输入哈希整体复用，改了一个镜头就整片重渲。
- 原生静帧（`native.mjs --at`）不保存运行时日志，记不到实际设备：这类运行的 status 是 blocked（look 闸照样能审，因为审的是画面）。
- 软件渲染判定只看 WebGL 渲染器字符串；GPU 占用、共享工作站槽位、显存预算属于渲染器 v2。
