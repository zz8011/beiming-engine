# 从建作品到交付

## 命令一览（都是 `beiming film <子命令> films/<名字>`）

| 子命令 | 做什么 |
|---|---|
| `check` | 只读检查：作品描述、页面契约或预检、交付档位、镜头表、闸门；不建运行目录 |
| `plan` | 开渲前估算（A、C、D）：试渲几帧、估整片耗时与磁盘；磁盘不够退出码 3 |
| `stills` | 样张：静帧 + 联系表 `contact.jpg`，给用户定画风 |
| `animatic` | 小样：动态预演（时长、切点同正片；A、C、D 是半分辨率，B 是原画幅），拿去看片；出完会列「照这样出整片会被拦的」，先改掉再出整片 |
| `build [--final]` | 整条出片链（不加 `--final` 是工作版，也能当小样）：声音 → 拍点核对 → 逐帧 → 封装 → 海报 → 机器质检；`--from` / `--to` 只跑一段，输入没变的步骤走缓存 |
| `render --frames a:b` / `--shot S2` | 只渲一段或一个镜头（返修时用） |
| `mix` / `assemble` | 只重做声音 / 只重做封装及之后 |
| `qa [--run <运行号>]` | 对已出的片补跑机器质检 |
| `status` | 走到哪一步、最近各次运行、下一步命令 |
| `review watch\|answer\|settle` | 看片：打包材料、收答卷、给毛病一个着落（见下） |
| `review approve\|reject\|waive\|note …` | 记用户的原话和你的备注（见下） |
| `stats [目录]` | 片型表：把全部作品的终渲摘要与审片记录按路线、作品分类汇总（只读） |
| `job-status` / `job-cancel` | 查看、取消后台任务 |

单独对一个成片跑质检：`beiming qa report <成片.mp4>`。

## 看片流程

`beiming new` 建的片子没走完下面几步，`build --final` 退出码 4，并说缺什么、下一步做什么。用户在两处拍板：样张和成片。

1. **写清楚**：`brief.md` 六节，`film.json` 每个镜头的 `purpose`（观众必须看见什么、什么在动、对应哪句旁白）。空着、没换掉占位话、只有「高级、大气」这类空话、两个镜头写得一样，都算没写；没写好时动态预演和工作版也不出。
2. **样张给用户看**：`beiming film stills`，沿用旧画风的每个镜头一张，新画风出两三版让用户挑。用户点头后按原话记：
   `beiming film review approve look films/<名字> --quote "<用户原话>" --source "<会话、日期、第几条>" --reviewer "<审阅人>"`
3. **出小样**：`beiming film animatic` 或工作版。不用等用户看完样张。
4. **看片**：另找一个没参与制作的 agent（子代理，或另开一个会话）。`beiming film review watch films/<名字>` 打包材料，把打印出来的那段话原样交给它；它填好答卷，`beiming film review answer films/<名字> --file <答卷>` 收。分两遍：第一遍只看图、写每镜看见了什么，收下才给第二遍；第二遍对着说明逐镜答题。别把片名、剧情和你的想法告诉它。
5. **毛病条条有着落**：必须处置的每条三选一，`beiming film review settle films/<名字> <编号> --as …`：
   - `fixed --note "<怎么改的>"`：改好并重出之后再记；那一镜的画面（或声音）没变过不收，换个档位、编码、声音重出的，只单独渲几帧的，都不算改。
   - `not-a-problem --note "<理由>"`：只能用在看片的 agent 提的毛病上，理由会原样列给用户看；说过改了、再看还没好的，正式版看过三次还没确认改好的，都不能用。
   - `keep --quote "<原话>" --source "<出处>" --reviewer "<审阅人>"`：用户说不改。
6. **正式出片**：`beiming film build films/<名字> --final`。
7. **正式版再看一遍**：再换一个 agent，同第 4 步；改过的地方会拿修前修后的图再问一次，没好就重新打开。看过三次还有没改好的，停下来列给用户定。出了几个档位的，每个档位都要看。
8. **用户看成片**：把运行目录里的 `player.html` 给用户，看完按原话记 `review approve final …`；要改的用 `review reject final … --issues "<逐条>"`，逐条都要有着落。

用户的话随时作数，按原话记豁免：`beiming film review waive look films/<名字> --reason "<理由>" --quote "<原话>" --source "<出处>"` 是只免样张；`waive look,animatic` 是「不用走流程，直接出」，之后不再看片，只有用户自己提的意见还要有着落。没有原话就不跳；final 不能豁免。

同一档位要重出正式版，上一版得先有人看过，或用户表过态（认可、打回都算）；你自己的 `review note` 不算。上一版机器质检没过的不用。

没有流程标记（`film.json` 里没有 `"flow": 1`）的老作品照旧：`--final` 直接出，重出前用 `beiming film review note final films/<名字> --run <运行号> --note "<结论>"` 记一句上一版的结论就行。用户要每一步都亲自看的，加 `--delivery-mode review`，look 和 animatic 都要用户认可或豁免才放行。

## 运行目录

每次出片在 `films/<名字>/out/<运行号>/`：`master.mp4`（母版）、`web.mp4`（网页版）、`contact.jpg`、`poster.jpg`、`player.html`、`run.json`（规格、哈希、状态）、`qa/report.json` 与 `report.md`、`logs/<步骤>.log`。`out/latest` 记最近一次完整跑完的运行号。产物不提交。

终渲另在 `films/<名字>/review/runs/<运行号>.json` 留一份摘要（成片指纹、机器质检结论、用时、出片设备），它和 `review/` 里的审片记录一样要随作品提交。

## 看质检

`qa/report.json` 逐项给结论。硬门任何一项不过，`build` 退出码 4。常见硬门：交付规格（画幅、帧率、编码、BT.709 色彩标注）、响度（−14 LUFS ±1、真峰值 ≤ −1 dBTP）、黑场与闪帧、切点、读字时长与安全区、文字对比度、缺字、声画对位、AI 生成内容标识。

## 返修

1. 从 `report.md` 找失败项和帧号，看 `contact.jpg` 和对应帧。
2. 只改作品目录里相关的那一处：
   - 对比度不够 → 给字找暗的背景落点，或换深色字；不要靠给字加光晕。
   - 缺字 → A 路线重跑 `beiming fonts subset films/<名字>`；C 路线把含这些字的开源字体放进作品的 `fonts/` 并登记，或改用简体。
   - 声画不同步 → 事件帧就是画面变化的那一帧，声音同帧起音；缓起的声音配一个起音清楚的声音。
   - 响度 → 改声音脚本的增益，不要在封装时再做一次响度归一。
3. 局部验证：`beiming film render films/<名字> --shot <镜头号>`，再 `beiming film build films/<名字> --final`（没变的步骤走缓存）。已经出过正式版的，那一版要先有人看过或用户说过话，见上面「看片流程」。
4. 质检退出码 0 才写「代理检查通过」；用户看完原话认可后，`beiming film status` 显示 accepted 才能写「已交付」。

## 做到好看

- 时间只用整数帧；切点、节拍落在公倍数帧。
- 构图别默认居中；主体与背景要有明度分离；字幕和片名不压主体，留安全区。
- 质感像材料本身（纸纹是纤维、墨线有起收笔），不堆滤镜。
- 叙事动作要有声，至少留两处真静默。
- 用了 AI 生成的素材，`film.json` 写 `"aigc": { "contains": true }`，片尾或说明写「含 AI 生成画面」。
