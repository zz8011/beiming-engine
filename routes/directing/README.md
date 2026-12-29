# 北冥导演与画面规范

> **解决什么**：让进入仓库的 agent 拿到一个需求后，知道按什么顺序导、画风怎么定、在本仓库里怎么做到、做成什么样算过、哪些能力还没有——无论走 A 北冥风格路线 · WebGL 三渲二、B 北冥原生路线 · BNE，还是从 C 北冥代码动画风格 · 86 式 取方法。
> **状态**：定稿（入库前版本），基线 `origin/main 3b97946`。"仓库实证"都附了 `文件:行号` 或可在仓库根重跑的命令；尚未接入渲染的能力指向对应只读占位卡或标【待实现】；行业通行做法标【通用工艺】，不声称仓库已实现。文件里的仓库路径一律相对仓库根；规范内部互链用相对路径。
> **方法来源**：导演十步的骨架和多数判定条目改编自第三方风格库甲的导演手册（MIT）；本仓库作品用来补证据、补数字、提供反例。C 路线的 66 部风格样片本身就是按该方法做的。逐条出处见 [SOURCES.md](SOURCES.md)。

## 按规模选路径

| 规模 | 必读 | 阐述 | 关口（新片在 ⛔2 等用户点头才出正式版，⛔4 点头才算交付；⛔1、⛔3 用户要逐步审片时才停） |
|---|---|---|---|
| 小样（15 秒以内、单场） | [DIRECTING](DIRECTING.md) §0–§2 与步骤 1、3、5、7.5、10；[VISUAL-DESIGN](VISUAL-DESIGN.md) §1–§4 | 模板开头"小样必填"表里的 12 节；借用了风格库示例再加 §16 | ⛔1 结构、⛔2 画风、⛔3 动态预演、⛔4 成片 |
| 短片（3 分钟以内） | 全套 | 全部 23 节 | 四个关口 |
| 系列或长片 | 全套，另写多人分工契约（DIRECTING 步骤 4） | 全部 23 节，§17 衔接接口必填 | 四个关口；每集各走一遍 ⛔3、⛔4 |

小样不必为写文档挤掉看片和迭代的时间：仓库的原则是先复用现有入口完成小样，不把整套任务当成每部作品的前置清单（`AGENTS.md:16`）。

## 按这个顺序读

| 顺序 | 文件 | 什么时候用 |
|---|---|---|
| 1 | [DIRECTING.md](DIRECTING.md) | 接到需求就读：能力边界、导演十步加一道动态预演、四个用户确认关口、三条路线在哪几步不同 |
| 2 | [templates/TREATMENT.md](templates/TREATMENT.md) | 写阐述：23 节、每节一句填写说明、一部虚构 10 秒短片的示例（示例只用仓库已有能力，需新写的都标了出来） |
| 3 | [VISUAL-DESIGN.md](VISUAL-DESIGN.md) | 定画风、出风格帧和色彩脚本条、定镜头语法与镜头间连续性、做 IP 与地图自查、画面与审美 QA |
| 4 | [templates/STYLE-LOCK.md](templates/STYLE-LOCK.md) ＋ [style-lock.json](templates/style-lock.json) | 把画风写成"锁规则不锁数值"的版本记录；示例填的是《北冥》样片的真实值 |
| 5 | [craft/README.md](craft/README.md) | 动手前查工艺：三渲二着色、2.5D 底板、风格动画、出片工程、three.js、音效设计与拟音；统一标注、术语表、C 方法落到 A 路线的对照表在这里 |
| 6 | [PRODUCTION-SPEC.md](PRODUCTION-SPEC.md) | 建作品目录：一个时钟、一张镜头表、一张事件表，声音、配音、字幕、风格、资产按 id 引用；挂在现有 ProjectSpec 上 |
| 7 | [EXEMPLARS.md](EXEMPLARS.md) | 做每一步之前看谁的写法可借、谁栽过；被否作品只作反例 |
| 8 | [SOURCES.md](SOURCES.md) | 引用第三方做法或借 C 路线代码之前看出处、许可与义务 |

## 四条硬口径

1. **状态三分离**：已输出、技术检查通过、用户认可分开记录。`cases/catalog.json` 的 historical-render 只表示出过片；rejected 的三件只当反例，不作任何正面依据（`docs/TRACKS.md:57`；`AGENTS.md:58`）。
2. **看片分三层，不能互相代替**：做片的 agent 自查（帧条、切点邻帧、逐帧变化曲线、声画对齐图、读字与安全区检查），结论只能写"代理检查通过"；另找一个没参与制作的 agent 看片、答题、提毛病（`beiming film review watch`），只是建议；全速带声的完整观看由用户或指定审片人做，记下审片人、日期和原话，agent 不替人勾选（`AGENTS.md:38`"技术检查通过不能替代观看整片"；`docs/routes/validation-and-rtx.md:324` 第 8 节"全片与声音"一行）。做法见 DIRECTING 步骤 10。
3. **不把规划草案报告成已有能力**：交付前机器 QA 门与感知观测已落地于 [`tools/qa/cli.mjs`](../../tools/qa/cli.mjs)（`beiming qa report`）与 [`beiming/observe/index.mjs`](../../beiming/observe/index.mjs)；本规范中的 style-lock、`PRODUCTION-SPEC` 扩展校验、动态预演开关及卡片库中仍标为 `read` 的条目标本仍处于规划草案或待晋升状态（见对应只读占位卡），不得写成已有渲染/校验 API；阐述模板的示例也只许用已有能力，需新写的写明"需新写"。
4. **借来的要标出处**：C 路线历史作品的技法和部分代码来自风格库甲的示例；借用前查 [SOURCES.md §3](SOURCES.md)，沿用代码时保留原版权与许可声明（`THIRD-PARTY.md:36`）。

## 检查工具

`tools/check_directing_docs.py`（本规范随附，入库后放在仓库 `tools/` 下）检查禁用名、第三方库名是否只出现在出处段、是否残留本机绝对路径以及 `beiming/cards/.../card.json` 链接的过期占位状态一致性，并带自测：

```sh
python3 tools/check_directing_docs.py --self-test
python3 tools/check_directing_docs.py <规范目录>
```

## 出处与许可

正文用 `$甲`、`$乙` 指两套第三方风格库快照，展开与许可见 [SOURCES.md](SOURCES.md)。craft 六章以本目录里的文本为唯一源；研究期的组装脚本已停用，不随规范入库。
