# {{TITLE}}

北冥光追 · 物理路径追踪（D 路线）作品，由 `routes/d-pathtrace/template` 生成。路线手册：[routes/d-pathtrace/README.md](/routes/d-pathtrace/README.md)。

出片（在做片目录或引擎仓库的根目录按顺序执行；默认自动交付模式 `--final` 不拦 look / animatic 人工前置闸，需要逐步人工审阅时加 `--delivery-mode review`，每道闸停下来请用户看，原话用 `beiming film review approve <闸> films/{{NAME}} --quote … --source … --reviewer …` 记录）：

1. 字体：每个做片文件夹取一次片名用的开源字体 `beiming fonts fetch --only noto-sans-sc`（约 18 MB，要联网，取过就跳过）
2. 只读检查：`beiming film check films/{{NAME}}`（片名里有这款字体没有的字，这一步就会列出来）
3. 风格关键帧（look 闸）：`beiming film stills films/{{NAME}}`
4. 动态预演（animatic 闸，半分辨率 4 SPP）：`beiming film animatic films/{{NAME}}`
5. 工作版整片 / 终渲：`beiming film build films/{{NAME}}`（终渲加 `--final`，机器 QA 必过）

改哪里：`film.json`（片名 `title` 和它用的字体 `fonts`，改了重新出片画面就跟着变；时长、整数帧镜头表与事件表、`pathtrace` 采样与 `shotSpp`）→ `scene.ts`（拉丝钨钢几何、WGSL 材质、面光源、机位、片名铭牌的位置与大小）→ `mix.py`（48 kHz 立体声音轨与事件起音自检）→ `TREATMENT.md`（导演阐述）。`out/` 不提交；`review/` 随作品提交。
