# 从建作品到交付

## 命令一览（都是 `beiming film <子命令> films/<名字>`）

| 子命令 | 做什么 |
|---|---|
| `check` | 只读检查：作品描述、页面契约或预检、交付档位、镜头表、闸门；不建运行目录 |
| `plan` | 开渲前估算（A、C、D）：试渲几帧、估整片耗时与磁盘；磁盘不够退出码 3 |
| `stills` | 风格关键帧 + 联系表 `contact.jpg`，给用户定画风 |
| `animatic` | 动态预演（时长、切点同正片；A、C、D 是半分辨率，B 是原画幅），给用户定节奏 |
| `build [--final]` | 整条出片链：声音 → 拍点核对 → 逐帧 → 封装 → 海报 → 机器质检；`--from` / `--to` 只跑一段，输入没变的步骤走缓存 |
| `render --frames a:b` / `--shot S2` | 只渲一段或一个镜头（返修时用） |
| `mix` / `assemble` | 只重做声音 / 只重做封装及之后 |
| `qa [--run <运行号>]` | 对已出的片补跑机器质检 |
| `status` | 闸门、最近各次运行、下一步命令 |
| `review approve\|reject\|waive\|note …` | 记闸门审阅（见下） |
| `stats [目录]` | 片型表：把全部作品的终渲摘要与审片记录按路线、作品分类汇总（只读） |
| `job-status` / `job-cancel` | 查看、取消后台任务 |

单独对一个成片跑质检：`beiming qa report <成片.mp4>`。

## 闸门与自动交付

- 默认 `--final` 是自动交付：不查人工前置闸，机器质检照常必过。
- 用户要逐步审片时加 `--delivery-mode review`：look（关键帧）→ animatic（预演）→ final（终渲）三道闸，每道停下来请用户看，拿到原话再走：
  `beiming film review approve look films/<名字> --quote "<用户原话>" --source "<会话、日期、第几条>" --reviewer "<审阅人>"`
- 用户说「不用看了」才按原话记豁免：`beiming film review waive look,animatic films/<名字> --reason "<理由>" --quote "<原话>" --source "<出处>"`。没有原话就不跳；final 闸不能豁免。
- 你自己的审片结论只用 `review note`，不放行任何闸。
- 同一档位重出终渲之前，上一版要先有结论，否则 `build --final` 退出码 4：
  - 你看过成片后的判断：`beiming film review note final films/<名字> --run <运行号> --note "<结论>"`，问题用 `--issues-file <文件.json>` 记到哪一帧或帧段（可再写哪一镜）、哪一层。
  - 用户说了不行：`beiming film review reject final films/<名字> --run <运行号> --quote "<原话>" --source "<出处>" --reviewer "<审阅人>" --issues-file <文件.json> --must-change "<下次必须改什么>"`。原话照录，不替用户写。
  - 上一版机器质检没过，不用补记录。工作版、预演、帧段不受这条限制。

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
3. 局部验证：`beiming film render films/<名字> --shot <镜头号>`，再 `beiming film build films/<名字> --final`（没变的步骤走缓存）。上一版机器质检通过过的，先按上面「闸门与自动交付」记下它的结论再重出。
4. 质检退出码 0 才写「代理检查通过」；用户看完原话认可后，`beiming film status` 显示 accepted 才能写「已交付」。

## 做到好看

- 时间只用整数帧；切点、节拍落在公倍数帧。
- 构图别默认居中；主体与背景要有明度分离；字幕和片名不压主体，留安全区。
- 质感像材料本身（纸纹是纤维、墨线有起收笔），不堆滤镜。
- 叙事动作要有声，至少留两处真静默。
- 用了 AI 生成的素材，`film.json` 写 `"aigc": { "contains": true }`，片尾或说明写「含 AI 生成画面」。
