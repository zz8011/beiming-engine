# {{TITLE}}（北冥原生 · BNE）

- 构建原生运行时（首次或 `packages/raea/` 源码更新后，需 Cargo 与 Bun）：`node engine/native/runtime.mjs build`，按输出设置 `RAEA_BIN` 指向仓外缓存中的 `bin/beiming-raea`（Windows 为 `beiming-raea.exe`）。
- 准备素材（仓库根目录；先 `npm run setup` 建好 `.venv`，声音脚本用它；要用别的解释器设 `BEIMING_PYTHON`）：`node engine/native/prepare.mjs films/{{NAME}}`
- 先看几帧（`RAEA_BIN` 是仓内构建的原生运行时可执行文件）：`RAEA_BIN=<beiming-raea> node engine/render/native.mjs films/{{NAME}} --at 0,40,107`，PNG 在 `films/{{NAME}}/out/<run-id>/stills/f<帧号>.png`。
- 出片：`RAEA_BIN=<beiming-raea> node engine/render/native.mjs films/{{NAME}}` → `films/{{NAME}}/out/<run-id>/` 里的 `master.mp4`（原生母版）、`web.mp4`（交付网页版）、`run.json`、`check.json`（运行时自带的成片检查）、`qa/report.md`（仓库的机器 QA 门）、`contact.jpg`；`out/latest` 写着最近一次的 run-id。技术检查通过不等于画面通过，先看 `contact.jpg` 与整片。作品要在 git 工作树里（`git archive` 导出的目录会被运行时拒绝）。
- 改画面：`film.tsx`（编排）与 `layout.js`（机位、主体、片名框、云海面片）；改颜色 `palette.json`；改道具 `prop.js`，它的 Idle 动作公式在 `motion.js`（`film.tsx` 用同一个函数给灯贴页面层光晕）；改声音 `sound.py`；片长、尺寸、素材清单、片名落定的帧号（`events`）在 `film.json`。改了 `layout.js` 就跑一遍投影核对（片名不压主体、云海两端在画外）：`node --test tests/native/layout.test.mjs`
- `film.tsx` 只能 import 作品目录之外的 `engine/native/index.ts`；作品目录里的辅助模块（`layout.js`、`motion.js`）不能再 import 作品目录之外的文件（原生运行时打包的限制），也不能 import three。
- 成片含 AI 生成的底板（天空、云海）：`film.json` 的 `aigc` 已写好，渲染入口会在 mp4 的 comment 与 `player.html` 里标「含 AI 生成画面」；换成自己的素材后改这一段。
- 加一段别的作品当贴图：在 `film.json` 的 `sequences` 里写 `{ "to": "screen.png", "page": "../..", "from": 0, "until": 2, "fps": 12, "size": [960, 520], "cell": [480, 260] }`，在 `film.tsx` 里用 `<SequencePlane>`，见 `routes/b-native/README.md`。
