# {{TITLE}}

北冥光追 · 物理路径追踪（D 路线）作品，由 `routes/d-pathtrace/template` 生成。路线手册：[routes/d-pathtrace/README.md](/routes/d-pathtrace/README.md)。

出片（在做片目录或引擎仓库的根目录按顺序执行）。新片要先走完看片流程才放行正式版：走到哪一步、下一步敲什么，随时用 `beiming film status films/{{NAME}}` 看；规矩见 [审片总页](/docs/creative-review/README.md)「新片的看片流程」。用户的原话用 `beiming film review approve <闸> films/{{NAME}} --quote … --source … --reviewer …` 记；用户要每一步都停下来看的，出片加 `--delivery-mode review`。

1. 字体：每个做片文件夹取一次片名用的开源字体 `beiming fonts fetch --only noto-sans-sc`（约 18 MB，要联网，取过就跳过）
2. 只读检查：`beiming film check films/{{NAME}}`（片名里有这款字体没有的字，这一步就会列出来）
3. 样张，给用户看（look 闸）：`beiming film stills films/{{NAME}}`
4. 写清楚要拍什么：`brief.md` 的六节，`film.json` 里每镜的 `purpose`
5. 小样：`beiming film animatic films/{{NAME}}`（半分辨率 4 SPP 动态预演）；另找一个没参与制作的 agent 看片：`beiming film review watch films/{{NAME}}`，毛病条条给着落
6. 正式出片：`beiming film build films/{{NAME}} --final`（机器 QA 必过）；不加 `--final` 是工作版，也能当小样

改哪里：`film.json`（片名 `title` 和它用的字体 `fonts`，改了重新出片画面就跟着变；时长、整数帧镜头表与事件表、`pathtrace` 采样与 `shotSpp`）→ `scene.ts`（拉丝钨钢几何、WGSL 材质、面光源、机位、片名铭牌的位置与大小）→ `mix.py`（48 kHz 立体声音轨与事件起音自检）→ `TREATMENT.md`（导演阐述）。`out/` 不提交；`review/` 随作品提交。
