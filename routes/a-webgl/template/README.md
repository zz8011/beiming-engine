# {{TITLE}}

北冥风格路线 · WebGL 三渲二的作品，由 `routes/a-webgl/template` 复制而来。路线手册：[routes/a-webgl/README.md](../../routes/a-webgl/README.md)（「参考作品」一节逐条写了这个模版示范了哪条工艺）。

出片（在做片目录或引擎仓库的根目录，按顺序；默认自动交付模式 `--final` 不拦 look / animatic 人工前置闸，需要逐步人工审阅时加 `--delivery-mode review`，每道闸停下来请用户看，原话用 `beiming film review approve <闸> films/{{NAME}} --quote … --source … --reviewer …` 记）：

1. 字体：每个做片文件夹先取一次开源字体 `beiming fonts fetch --only ma-shan-zheng,noto-sans-sc`（要联网，取过就跳过），再生成本片子集 `beiming fonts subset films/{{NAME}}`（改了 `film.json` 的 `texts` 就重跑；缺字直接失败）
2. 只读检查：`beiming film check films/{{NAME}}`
3. 风格关键帧（look 闸）：`beiming film stills films/{{NAME}}`；自查构图与剪影再加 `--query guides=1`、`--query sil=1` 各出一组
4. 动态预演（animatic 闸）：`beiming film animatic films/{{NAME}}`
5. 终渲（声音 → 逐帧 → 封装 → 网页版 → 机器 QA）：默认自动交付 `beiming film build films/{{NAME}} --final`（不拦 look / animatic 人工前置闸，机器 QA 必过）；人工审阅模式加 `--delivery-mode review`（需先过 look 与 animatic 闸）；不加 `--final` 为工作版

改哪里：`film.json`（时长、镜头表、事件、文字、字体、画风预设）→ `world.js`（色指定、材质与皴、主体、水面、太阳）→ `shots/*.js`（每镜的机位、底板、运动）→ `main.js`（片名与副标题的版式和节奏）→ `sound.py`（声音）。`out/` 不提交；`fonts/`、`review/` 随作品提交。
