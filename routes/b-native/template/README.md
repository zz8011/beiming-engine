# {{TITLE}}（北冥原生 · BNE）

- 渲染程序：装 npm 包或 `beiming setup` 时已自动装过，没装上就补跑一次 `beiming install r3d`；装好自动找到，不用设环境变量。只有改 `packages/r3d/` 源码的才自己编译（引擎仓库里，需 Cargo 与 Bun）：`beiming b build-runtime`，再按输出设 `R3D_BIN`。
- 准备素材（在做片目录或仓库根目录里；先 `beiming setup` 建好 `.venv`，声音脚本用它；要用别的解释器设 `BEIMING_PYTHON`）：`beiming b prepare films/{{NAME}}`
- 新片要先走完看片流程才放行正式版：走到哪一步、下一步敲什么，随时用 `beiming film status films/{{NAME}}` 看；规矩见 [审片总页](../../docs/creative-review/README.md)「新片的看片流程」。
- 先看几帧，也是给用户看的样张：`beiming film stills films/{{NAME}} --frames 0,40,107`，PNG 在 `films/{{NAME}}/out/<run-id>/stills/f<帧号>.png`，拼在一起的联系表是同一目录的 `contact.jpg`。
- 写清楚要拍什么才能出整片：`brief.md` 的六节，`film.json` 里每镜的 `purpose`。
- 出片：`beiming film build films/{{NAME}}`（这是小样，出完另找一个没参与制作的 agent 看片：`beiming film review watch films/{{NAME}}`；正式版加 `--final`）→ `films/{{NAME}}/out/<run-id>/` 里的 `master.mp4`（原生母版）、`web.mp4`（交付网页版）、`run.json`、`native/check.json`（渲染程序自带的成片检查）、`qa/report.md`（仓库的机器 QA 门）、`contact.jpg`；`out/latest` 写着最近一次的 run-id。技术检查通过不等于画面通过，先看 `contact.jpg` 与整片。作品要在 git 工作树里（`git archive` 导出的目录会被运行时拒绝）。
- 改画面：`film.tsx`（编排）与 `layout.js`（机位、主体、片名框、云海面片）；改颜色 `palette.json`；改道具 `prop.js`，它的 Idle 动作公式在 `motion.js`（`film.tsx` 用同一个函数给灯贴页面层光晕）；改声音 `sound.py`；片长、尺寸、素材清单、片名落定的帧号（`events`）在 `film.json`。改了 `layout.js` 就出几帧看片名压没压主体、云海两端露没露出来
- `film.tsx` 只能 import 作品目录之外的 `engine/native/index.ts`；作品目录里的辅助模块（`layout.js`、`motion.js`）不能再 import 作品目录之外的文件（原生运行时打包的限制），也不能 import three。
- 成片含 AI 生成的底板（天空、云海）：`film.json` 的 `aigc` 已写好，渲染入口会在 mp4 的 comment 与 `player.html` 里标「含 AI 生成画面」；换成自己的素材后改这一段。
- 加一段别的作品当贴图：在 `film.json` 的 `sequences` 里写 `{ "to": "screen.png", "page": "../..", "from": 0, "until": 2, "fps": 12, "size": [960, 520], "cell": [480, 260] }`，在 `film.tsx` 里用 `<SequencePlane>`，见 `routes/b-native/README.md`。
