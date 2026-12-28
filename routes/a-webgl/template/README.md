# {{TITLE}}

北冥风格路线 · WebGL 三渲二的作品，由 `routes/a-webgl/template` 复制而来。路线手册：[routes/a-webgl/README.md](../../routes/a-webgl/README.md)（「参考作品」一节逐条写了这个模版示范了哪条工艺）。

出片（在做片目录或引擎仓库的根目录，按顺序）。新片要先走完看片流程才放行正式版：走到哪一步、下一步敲什么，随时用 `beiming film status films/{{NAME}}` 看；规矩见 [审片总页](../../docs/creative-review/README.md)「新片的看片流程」。用户的原话用 `beiming film review approve <闸> films/{{NAME}} --quote … --source … --reviewer …` 记；用户要每一步都停下来看的，出片加 `--delivery-mode review`。

1. 字体：每个做片文件夹先取一次开源字体 `beiming fonts fetch --only ma-shan-zheng,noto-sans-sc`（要联网，取过就跳过），再生成本片子集 `beiming fonts subset films/{{NAME}}`（改了 `film.json` 的 `texts` 就重跑；缺字直接失败）
2. 只读检查：`beiming film check films/{{NAME}}`
3. 样张，给用户看（look 闸）：`beiming film stills films/{{NAME}}`；自查构图与剪影再加 `--query guides=1`、`--query sil=1` 各出一组
4. 写清楚要拍什么：`brief.md` 的六节，`film.json` 里每镜的 `purpose`
5. 小样：`beiming film animatic films/{{NAME}}`（半分辨率动态预演）；另找一个没参与制作的 agent 看片：`beiming film review watch films/{{NAME}}`，毛病条条给着落
6. 正式出片（声音 → 逐帧 → 封装 → 网页版 → 机器 QA）：`beiming film build films/{{NAME}} --final`；不加 `--final` 是工作版，也能当小样

改哪里：`film.json`（时长、镜头表、事件、文字、字体、画风预设）→ `world.js`（色指定、材质与皴、主体、水面、太阳）→ `shots/*.js`（每镜的机位、底板、运动）→ `main.js`（片名与副标题的版式和节奏）→ `sound.py`（声音）。`out/` 不提交；`fonts/`、`review/` 随作品提交。
