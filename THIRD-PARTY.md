# 第三方来源、固定版本与许可义务

本仓库整合了三类上游材料。**许可证与署名文件是仓库的一部分，不可删除、不可改写、不可在改写后冒充原创。** 本页列出固定版本、用途与义务；逐文件清单见 `cases/catalog.json` 与 `cases/vendor/lock.json`，逐路径的机器可读许可对照见 [REUSE.toml](REUSE.toml)，许可全文在 [LICENSES/](LICENSES/)，授权登记见 [docs/rights/register.md](docs/rights/register.md)。作品站构建时另外用到的依赖与字体见第 6 节；FSL 使用边界、派生代码、署名区块、CC BY 署名与路线模版、声音的第三方材料见第 7–11 节。核心帧源 OIDN 档在运行时动态链接的库见第 14 节。交付链显示变换取用的 Blender 色彩配置见第 16 节。

## 1. 上游仓库

| 来源 | 固定提交 | 许可 | 在仓库中的位置 | 用途 | 义务 |
|---|---|---|---|---|---|
| [xiaoxiong20xx-code/sy-style-100](https://github.com/xiaoxiong20xx-code/sy-style-100) | `e41dee31a5c05dffa12b2f241378e648d2a22df6` | MIT（XIAOXIONG） | `cases/vendor/sy-style-100/`（331 个跟踪文件，原样） | 20 风格 / 100 示例、lib、渲染与声音工具；画风参照 | 保留版权声明与 MIT 许可（`docs/rights/third-party-notices/XIAOXIONG-MIT.txt`） |
| [lemomo-ai/lemo-opuscar](https://github.com/lemomo-ai/lemo-opuscar) | `bebbbe1aa92a3cb4bb6f83500e61b23a17d1aa00` | 代码 MIT（LemoLab）；例片与静帧 CC BY 4.0 | `cases/vendor/lemo-opuscar/`（2478 个跟踪文件，原样） | 66 风格、demo、core、导演与技术文档；历史 66 部风格实验的方法来源 | 保留版权声明与 MIT 许可（`docs/rights/third-party-notices/LemoLab-MIT.txt`）；例片与静帧按 CC BY 4.0 署名 LemoLab；本仓库主体的派生代码见第 8 节 |
| `packages/r3d/`（`beiming-r3D` / `beiming-r3d`，B 路线仓内原生运行时） | 源码树哈希锁在 `engine/native/runtime.lock.json`（`sourceTree`）；`docs/r3d/` 历史源码对照固定提交 `fb3f70844e03cc40185e3a06c394060d26c5cd38` 仅作历史研究记录 | 逐路径许可标识见 [REUSE.toml](REUSE.toml) | 源码位于仓内 `packages/r3d/`（[D21](docs/DECISIONS.md#D21)）；编译产物经 `node engine/native/runtime.mjs build` 输出到仓库外缓存目录并由 `R3D_BIN` 指向，不提交进 git；自有的调用层在 `engine/native/` 与 `examples/r3d/` | B 路线（北冥原生 · BNE）的原生运行时 | 编译产物与 `target/` 缓存永不提交进 git；`engine/native/`、`routes/b-native/`、`examples/r3d/` 不放 `.rs` / `.wesl` / `.wgsl` 文件；源码改动须同步更新 `engine/native/runtime.lock.json`；边界见第 7 节、[D21](docs/DECISIONS.md#D21) 与 [docs/rights/fsl-boundary.md](docs/rights/fsl-boundary.md) |
| [voyager-so/vork](https://github.com/voyager-so/vork) | 运行发行版 0.5.1（2026-11-11 发布；`--version` 报的短提交 `626653ebf900`） | vork Preview License（上游自定义的预览许可，不是开源许可；版权人 Nullframe, Inc.） | **渲染器不随本仓库分发**，仓库也不含它的源码、着色器与文档原文；仓库只有自有的调用代码与锁定记录（`engine/native/rt.mjs`、`engine/native/rt.lock.json`）和自有的分层风格化（`engine/look/layers.js`） | B 路线（北冥原生 · BNE）的光追外部后端 rt，实验阶段：出写实光照的分层图，北冥做风格化 | 单独取得官方发行包并核对 sha256；只作内部制作层与学术研究，不分发、不复制其代码、不做对外渲染服务；许可只覆盖这一版，升级前重读新版本的许可；边界见 [docs/rights/rt-boundary.md](docs/rights/rt-boundary.md) |
| beiming-hullyeah（工具自报的名字；没有公开发行页） | 运行版本 0.4.0（来源提交 `edf53bb`） | beiming-hull Source Available License（工具自带的源码可见许可，不是 MIT / Apache；版权声明 Copyright (c) 2024-2026 beiming） | **工具不随本仓库分发**，仓库也不含它的源码、二进制与 `.wasm`；仓库只有自有的调用代码与锁定记录（`engine/native/cond-cli.mjs`、`engine/native/cond-cli.lock.json`） | B 路线（北冥原生 · BNE）的外置网格整备工具 cond，实验阶段：`b:prepare` 在外部模型进 `media/` 之前可选地调用它整备 | 从取得许可的源码自行构建后用 `BNE_COND_BIN` 指向；不分发、不复制其代码；升级前重读新版本的许可；边界见 [docs/rights/cond-cli-boundary.md](docs/rights/cond-cli-boundary.md)，授权登记 R20 |
| [meshy-dev/ThreeRT](https://github.com/meshy-dev/ThreeRT) | 短提交 `c946cc9`（完整 40 位提交与三平台二进制 `sha256` 锁在 `engine/pathtrace/runtime.lock.json`，运行包版本 `0.1.1-beiming.1`） | MIT（2026 Meshy LLC；若运行包开启 `--features oidn` 则动态链接 Intel Open Image Denoise，Apache-2.0） | D 路线：**可执行文件不进本仓库 git，`engine/pathtrace/` 与 `routes/d-pathtrace/` 两个目录内不放 Rust / WESL / WGSL 源码**（D10、D13），运行包存放在仓库外本地缓存 `~/.cache/beiming/pathtrace/` 或由 `BEIMING_PT_BIN` 指向，这两个目录仅含自有的 MIT 调用与场景封装层。核心帧源：路径追踪内核从同一固定提交分叉、只留离线渲染一路，源码在 `beiming/sources/core/path/`（上游许可全文 `LICENSE-upstream.txt`，来源说明 `PROVENANCE.md`），源码边界见[核心帧源的源码边界](docs/DECISIONS.md#D14)（D14）；编出的程序与构建缓存不进 git；跑测试时 `beiming/sources/core/chassis/build.mjs` 仍按同一固定提交把上游取到被忽略的 `out/chassis/`，只用它的场景打包工具与自带的测试脚本 | D 路线（北冥光追 · 物理路径追踪）的原生 wgpu 硬件光追与 Compute BVH 运行时；核心帧源路径追踪内核的分叉起点 | 保留上游 MIT 版权与许可声明（核心帧源的分叉源码随附许可全文，每个源文件注明来源与改过，见第 8 节）；分发含 OIDN 的预编译运行包时一并附 Apache-2.0 许可与 NOTICE；遵守 D04 命名规则，不用上游项目名作我方产品名、路线名或目录名（登记见 [docs/rights/register.md](docs/rights/register.md) R15） |

## 2. 仓库自有内容

| 内容 | 许可 | 说明 |
|---|---|---|
| `engine/`、`src/`、`lab/`、`tools/`、`routes/`、`site/` 等自有代码 | MIT | 见根 [LICENSE](LICENSE)；文件头标注第三方版权的派生文件按上游许可（目前都是 MIT），见第 8 节与 [docs/rights/licensing.md](docs/rights/licensing.md) |
| 《北冥》影片、底板、展示图（含作品站 `site/assets/` 的海报与静帧） | 保留所有权利 | 不因仓库开源而变更；绘画底板由 AI 生成（Midjourney V8 / GPT Image 2.5）后人工整理。含 AI 生成内容的画面、配音与配乐按所在作品的权利，标识办法见 [docs/rights/aigc.md](docs/rights/aigc.md) |
| 字体 | SIL OFL 1.1 | 仓库字体见 [fonts/LICENSE.md](fonts/LICENSE.md)；C 模版片名字体见第 11 节；原生例片内嵌字体见 [examples/r3d/README.md](examples/r3d/README.md)；作品站字体见第 6 节 |
| 历史 PPT 影片、发布会影片、配音、生成音乐、原画与素材包 | 原项目权利范围 | 仅作展示与学习参考，归档不额外授予商业复用权 |
| Three.js 等随片依赖 | MIT | 见 `docs/rights/third-party-notices/three-MIT.txt` 与各工程原有声明 |

## 3. 归档与快照的校验方式

```sh
node tools/env/py.mjs tools/casebook.py check   # 通过：96 条记录、2243 个唯一源文件、2809 个 vendor 文件（2 个快照）
node tools/env/py.mjs -m unittest discover -s tools -p test_casebook.py
```

`cases/vendor/lock.json` 为每个文件记录 `path / mode / gitBlob(SHA1) / sha256 / size`；`cases/catalog.json` 为案例源文件记录 `sha256 / originalSha256 / size`。带还原标记（templated）的条目不记 `originalSha256`：公开脱敏前的哈希能反推出标记原值（2026-11-10 删除）；归档后在新提交里改过的文件记 `redactions`，例如 `signed-url-query`。校验覆盖全部跟踪文件，任何改动都会被抓到。

## 4. 使用规则

1. 外部快照**只读**：不就地修改 `cases/vendor/`；需要改就复制到独立工程，并保留来源说明。
2. 案例还原用 `node tools/env/py.mjs tools/casebook.py restore <id>`（即 `npm run cases:restore -- <id>`）；源码里的 `@@CASE_ROOT@@ / @@WORKSPACE_ROOT@@ / @@LEMO_ROOT@@ / @@ROG_HOST@@` 是显式还原标记，**不能把归档路径当可执行项目**。还原只替换已知工作区路径，不自动修复历史构建逻辑。
3. 引用上游代码写自己的模块时，保留派生说明与许可，并在第 8 节登记；「整合、改写、调参」不改变原作者权利。
4. 对外发布时随附本页与 `cases/NOTICES.md`；不要删除 `LICENSE`、`LICENSES/` 与 vendor 目录内的许可文件。
5. 状态按实际证据写：历史成片、技术通过、用户认可分别标注；《豹变》四版与北冥九分钟的后续否定反馈优先于旧文件措辞。

## 5. Windows 注意

- 仓库按 LF 检出：根目录的 `.gitattributes` 已规定文本一律 LF、`cases/source/` 与 `cases/vendor/` 按原字节不做转换，新克隆无需额外设置。如果是在加入 `.gitattributes` 之前克隆、用 CRLF 检出的旧工作区，先提交或备份未提交的改动（下面这条命令会丢弃它们），再执行 `git rm --cached -r -q . && git reset --hard` 按新规则重新检出，否则文本文件字节变化会让 `casebook.py check` 报 `Checksum mismatch`，Git blob 校验也会失败。
- npm 脚本经 `node tools/env/py.mjs` 启动 Python，Windows 上自动找到仓库的 `.venv`（`npm run setup` 建），不依赖 python3 别名。换行由 `.gitattributes` 固定，不需要再设 core.autocrlf。
- 符号链接相关的还原测试需要「开发者模式」或管理员权限，否则 Windows 上会有 1 个环境性失败。

<!-- 第 6 节起引用了上游的版权行：REUSE 工具不把它们当成本文件自己的版权声明（本文件的许可与版权按 REUSE.toml） -->
<!-- REUSE-IgnoreStart -->

## 6. 作品站（`site/`）的依赖与字体

作品站用 `npm run site:build`（即 `tools/build-showcase.py`）构建到 `out/site/`，GitHub Pages 发布的是同一份构建产物。下列文件在构建时从 `node_modules/` 或 Google Fonts 取出放进产物，**不提交进仓库**；npm 依赖的版本由 `package.json` 与 `package-lock.json` 固定，字体取构建当时 Google Fonts 提供的版本。

| 依赖 | 固定版本 | 许可与版权 | 进入构建产物的文件 | 义务 |
|---|---|---|---|---|
| [three.js](https://github.com/mrdoob/three.js) | `0.170.0` | MIT，Copyright © 2010-2024 three.js authors | `vendor/three/three.module.min.js` 与实际用到的 `addons` | 保留文件内的版权与许可声明；全文见 [docs/rights/third-party-notices/three-MIT.txt](docs/rights/third-party-notices/three-MIT.txt) |
| [GSAP](https://gsap.com)，含 ScrollTrigger、Flip 插件 | `3.15.1` | GSAP 标准免费许可（Standard "No Charge" License，现由 Webflow 授予），条款见 <https://gsap.com/standard-license>；Copyright 2008-2026 GreenSock | `vendor/gsap/gsap.min.js`、`ScrollTrigger.min.js`、`Flip.min.js` | 用在网站与应用上免费，商业项目也可以；不得用于与 Webflow 竞争的无代码动画搭建工具。它**不是 MIT 等开源许可**，不随本仓库的 MIT 再授权；保留每个文件头的版权与许可声明 |
| [Ma Shan Zheng](https://github.com/googlefonts/mashanzheng)（马善政毛笔楷书） | 构建当时的 Google Fonts 版本 | SIL OFL 1.1，Copyright 2018 The MaShanZheng Project Authors | `css/fonts.css` 及按页面实际用字生成的子集 | 子集由 Google Fonts CSS2 API 的 `text=` 参数生成，不改字形、不改字体名；许可全文见 [fonts/LICENSE.md](fonts/LICENSE.md) |
| [Barlow](https://github.com/jpt/barlow)，300 / 400 / 500 / 600 | 构建当时的 Google Fonts 版本 | SIL OFL 1.1，Copyright 2017 The Barlow Project Authors | 同上，只取数字与西文 | 同上 |

- 字体子集下载后放进产物，由站点自己提供，访客浏览时不连 Google Fonts；[fonts/LICENSE.md](fonts/LICENSE.md) 也随产物复制，`css/fonts.css` 文件头写明字体与许可。
- 构建时连不上 Google Fonts，构建器打印警告，改用仓库 `fonts/` 里自带的子集（毛笔字只有“北冥”两个字，Barlow 只有 300、400、500）并退回系统字体，构建本身不失败。
- 站上播放的作品预览来自 [casebook-2026.11](https://github.com/cuiyucheng0104-afk/beiming-engine/releases/tag/casebook-2026.11) Release，海报来自 `cases/previews/`，样片是仓库里的 `media/beiming.mp4`（与 [v1.0](https://github.com/cuiyucheng0104-afk/beiming-engine/releases/tag/v1.0) Release 的 1080p 版逐字节相同）。它们的权利范围同第 2 节的影片与历史素材，不因进入站点而改变。
- 作品站可见文字只用对外名称（见 [AGENTS.md](AGENTS.md)「命名」）；上游来源与许可仍以本页第 1 节为准，不因对外改名而省略。

## 7. B 路线原生运行时边界（北冥原生 · BNE）

<a id="7-fsl-使用边界b-路线--北冥原生--bne"></a>

依据[B 路线仓内原生运行时源码构建与源码树哈希锁](docs/DECISIONS.md#D21)（D21），B 路线（北冥原生 · BNE）保留在主仓内，原生运行时源码置于 `packages/r3d/`（`beiming-r3D` / `beiming-r3d`），取代此前通过外部 0.1.4 发行包下载取得运行时的做法（D03 对应限制及 D18 迁出条款均已由 D21 取代）。

- 运行时通过 `node engine/native/runtime.mjs build` 从 `packages/r3d/` 构建到仓库外缓存目录（含 `bin/beiming-r3d`、`bin/libbeiming_r3d_bundle.*` 与暂存的 `share/beiming_r3d/sdk/`），由 `R3D_BIN` 指向，编译产物永不提交进 git。
- `engine/native/runtime.lock.json` 锁定 `packages/r3d` 的 git 树哈希（`sourceTree`），预检不匹配时以退出码 3 拒绝执行。
- `packages/r3d/**` 的逐路径许可标识见 [REUSE.toml](REUSE.toml)；详细工程与边界记录见 [docs/DECISIONS.md#D21](docs/DECISIONS.md#D21) 与 [docs/rights/fsl-boundary.md](docs/rights/fsl-boundary.md)。

## 8. 派生代码（LemoLab MIT）

本仓库主体中以下文件的部分代码改写自 LemoLab 的 lemo-opuscar（固定提交 `bebbbe1aa92a3cb4bb6f83500e61b23a17d1aa00`，MIT，Copyright (c) 2026 LemoLab，许可全文 [docs/rights/third-party-notices/LemoLab-MIT.txt](docs/rights/third-party-notices/LemoLab-MIT.txt)）。改写部分的版权归 LemoLab，按其 MIT 许可使用；文件头写明了具体函数与上游路径（`@provenance`）。

| 文件 | 改写自（lemo-opuscar@bebbbe1） |
|---|---|
| `engine/core/math.js` | clamp、lerp、seg、ss、ei、eo、eio、monotone 改写自 `core/lib.js`；hashi 的常数与同库 `styles/hd-2d/demo/px.js` 相同 |
| `engine/form/curves.js` | `catmull()` 改写自 `styles/rubber-hose/demo/toon.js` 的 spline |
| `engine/form/sdf.js` | `edt1d` / `edt2d` 的两趟写法改写自 `styles/woodcut/demo/engine/hatch.js`（算法本身是公开的 Felzenszwalb–Huttenlocher） |
| `engine/overlay/brush.js` | `chamfer()`，以及「字形当蒙版、沿笔画中线揭开」的做法，改写自 `styles/chalkboard/demo/js/chalk.js`；hash1 / vnoise 与 `core/lib.js` 相同 |
| `engine/paint/affine.js` | mul、translate、rotate、scale、apply 与矩阵约定改写自 `styles/papercut-red/demo/rig.js` |
| `engine/paint/curve.js` | `catmullRom()` 改写自 `styles/urban-sketch/demo/engine.js`；曲线对象与 pointAt / project 的做法取自 `styles/transit-map/demo/film.js` |
| `tools/contact_sheet.py` | 旧用法的参数解析与格子排法改写自 `core/render/sheet.py` |
| `tools/rtx/gpucheck.mjs` | WebGL 全屏三角形的编译与绑定写法改写自 `styles/urban-sketch/demo/engine.js` |

- 其他来源：`engine/shade/noise.glsl.js` 的 toonHash33、toonHash13 公式取自 David Hoskins「Hash without Sine」（2014，MIT，<https://www.shadertoy.com/view/4djSRW>），版权与许可原文写在文件头。
- 其他来源：`beiming/sources/core/shaders/microfacet.wgsl` 逐行移植自 Blender Cycles 内核（标签 `v5.2.3`，提交 `e13b728c6880d3084d9d57c30031ed5df8b39dee`）的 `intern/cycles/kernel/closure/bsdf_microfacet.h`、`bsdf_util.h`、`bsdf_diffuse.h`、`emissive.h` 与 `kernel/sample/mapping.h`（BSD-3-Clause，Copyright 2009-2010 Sony Pictures Imageworks Inc., et al.；2011-2022 Blender Foundation；改编自 Open Shading Language）。版权与许可写在文件头，许可全文 [LICENSES/BSD-3-Clause.txt](LICENSES/BSD-3-Clause.txt)。核对工具在编译时包含的 Cycles 源码不随本仓库分发。
- 其他来源：同一提交的 Cycles 还派生出八处。`beiming/sources/core/shaders/microfacet.wgsl` 里金属反射闭包与电介质高光（广义 Schlick）的建立、求值、采样、反照率估计与能量补偿移植自 `intern/cycles/kernel/closure/bsdf_microfacet.h`，电介质的菲涅耳与层间权重移植自 `bsdf_util.h`，漫反射闭包移植自 `bsdf_diffuse.h`，发光值移植自 `emissive.h`，同心圆盘与余弦半球采样移植自 `intern/cycles/kernel/sample/mapping.h`（都是 BSD-3-Clause，版权人同上）。`beiming/sources/core/shaders/util.wgsl` 的工具函数移植自 `intern/cycles/util/math_base.h`、`math_float3.h`、`math_intersect.h`、`projection.h`、`transform.h`、`color.h` 与 `intern/cycles/kernel/util/lookup_table.h`、`kernel/types.h`、`kernel/svm/closure.h`、`kernel/integrator/surface_shader.h`（Apache-2.0，Copyright 2011-2013 Intel Corporation；2011-2022 Blender Foundation）。`beiming/sources/core/shaders/ggx_tables.wgsl` 与 `ggx_gen_schlick.tables` 是 `intern/cycles/scene/shader.tables` 里 `table_ggx_E`、`table_ggx_Eavg`（前一个文件）与 `table_ggx_gen_schlick_ior_s`、`table_ggx_gen_schlick_s`（后一个文件）四张表的数值原样照抄（Apache-2.0，Copyright 2011-2022 Blender Foundation）。`beiming/sources/core/shaders/area_light.wgsl` 的矩形面光采样、求值与求交移植自 `intern/cycles/kernel/light/area.h`，返回值结构对应 `kernel/light/common.h` 的 `LightSample`、`LightEval`（Apache-2.0，Copyright 2011-2022 Blender Foundation）。`beiming/sources/core/path/shaders/hash.wgsl` 与 `beiming/sources/core/path/src/cycles_hash.rs` 里算每个像素随机数种子的哈希函数 `hash_iqnt2d` 移植自 `intern/cycles/util/hash.h`（Apache-2.0，Copyright 2011-2022 Blender Foundation）。`beiming/sources/core/shaders/imaging.wgsl` 的像素滤波查表与贡献的夹取移植自 `intern/cycles/kernel/util/lookup_table.h`、`kernel/camera/camera.h`、`kernel/film/light_passes.h`、`util/math_base.h`、`util/math_float3.h`，`beiming/sources/core/path/src/pixel_filter.rs` 的三个滤波函数与建表移植自 `intern/cycles/scene/film.cpp`、`util/math_cdf.h`、`util/math_cdf.cpp`（都是 Apache-2.0，Copyright 2011-2022 Blender Foundation）。`beiming/sources/core/shaders/svm.wgsl` 的材质节点数学（数学、范围映射、夹取、颜色混合、连线时的类型转换，纹理坐标的凹凸偏移、Mapping、分形噪声、色带、向量数学、相机数据与凹凸）移植自 `intern/cycles/kernel/svm/math_util.h`、`clamp.h`、`map_range.h`、`color_util.h`、`mix.h`、`convert.h`、`tex_coord.h`、`mapping_util.h`、`noisetex.h`、`fractal_noise.h`、`ramp_util.h`、`ramp.h`、`camera.h`、`displace.h`、`kernel/util/differential.h` 与 `util/math_base.h`、`util/transform.h`、`util/hash.h`（Apache-2.0，Copyright 2011-2022 Blender Foundation），其中柏林噪声移植自 `intern/cycles/kernel/svm/noise.h`（BSD-3-Clause，Copyright 2009-2010 Sony Pictures Imageworks Inc., et al.；2011-2022 Blender Foundation；改编自 Open Shading Language）。版权与许可写在各文件头，Apache-2.0 许可全文 [LICENSES/Apache-2.0.txt](LICENSES/Apache-2.0.txt)。
- 其他来源：`beiming/sources/core/path/` 这一批（`src/` 下 21 个 Rust 文件、`shaders/` 下 11 个 WGSL 文件（其中 7 个是从上游的 `pathtrace.wgsl` 按阶段分出来的；另有两个照 Cycles 移植的哈希文件，见上一条）、`presets/` 两个预设、`tests/render/data/` 一个测试模型，以及 `Cargo.toml`、`Cargo.lock`、`rust-toolchain.toml`）派生自 ThreeRT（<https://github.com/meshy-dev/ThreeRT>，固定提交 `c946cc96bdb08979224e851a7fc67a066b1b456b`，MIT，版权人 Meshy LLC）：只留离线渲染一路，并把上面几条的 Cycles 移植着色器接进内核。每个源文件第一行注明对应的上游路径；逐文件对照、切掉了什么、北冥加了什么见 [PROVENANCE.md](beiming/sources/core/path/PROVENANCE.md)，上游许可全文见 [LICENSE-upstream.txt](beiming/sources/core/path/LICENSE-upstream.txt)，两个版权人登记在 [REUSE.toml](REUSE.toml)。`shaders/` 下另有七个文件（`integrator.wgsl`、`sample.wgsl`、`shader.wgsl`、`closure.wgsl`、`pathtrace.wgsl`、`intersect.wgsl`、`volume.wgsl`）在上游与北冥自己的代码之外，带着照同一提交的 Cycles 取的名字、数值或函数骨架（没有整段搬代码）：路径标志位与可见类、随机维度的枚举、着色点与物体的标志、采样标签、局部求交的上限，路径状态、光线、着色点、闭包、积分器参数块与物体扩展表的字段名，`path_state_next`、`path_rng_*`、`trace_local` 的骨架与像素种子的式子，`surface_shader_*`、`bsdf_eval`、`bsdf_sample`、`bsdf_albedo`、`bsdf_eval_accum`、`closure_sample_weight` 与原理化 BSDF 建闭包的次序与权重（照原式重写），以及均质体积堆栈、等角/距离多重重要性采样与相函数散射积分，分别来自 `intern/cycles/kernel/` 下的 `types.h`、`data_template.h`、`svm/types.h`、`svm/closure.h`、`integrator/state_template.h`、`integrator/path_state.h`、`integrator/surface_shader.h`、`integrator/volume_stack.h`、`integrator/intersect_volume_stack.h`、`integrator/shade_volume.h`、`sample/pattern.h`、`closure/bsdf.h`、`closure/alloc.h`、`film/light_passes.h`、`film/denoising_passes.h`、`bvh/bvh.h`（Apache-2.0，Copyright 2011-2022 Blender Foundation）；`shader.wgsl` 里菲涅耳种类的名字与次序来自 `intern/cycles/kernel/closure/bsdf_microfacet.h`（BSD-3-Clause，Copyright 2009-2010 Sony Pictures Imageworks Inc., et al.；2011-2022 Blender Foundation）。`src/` 下另有三个 Rust 文件带着同一类内容在 CPU 上的镜像：`gpu.rs`（积分器参数块的字段名，`data_template.h`）、`sample.rs`（每次弹射的随机维度个数与像素种子的式子，`types.h`、`sample/pattern.h`）、`scene.rs`（物体扩展表的字段名与物体标志的位，`types.h`）。这十个文件的文件头写成多方许可（MIT 与 Apache-2.0，`shader.wgsl` 另加 BSD-3-Clause），逐文件对照见 PROVENANCE.md 的「照 Cycles 取的部分」。
- 只借做法、没有搬代码（不列入上表）：`engine/core/stroke.js` 只借用了 perfect-freehand（Steve Ruiz，MIT）的参数约定和三条默认公式，文件头已注明；`engine/render/lib/lock.mjs`、`engine/render/lib/slots.mjs` 的输出锁与渲染槽位借鉴 lemo-opuscar `core/render/video.mjs`、`core/render/slot.mjs` 的做法，代码是独立实现。
- 新增派生文件时在上表加一行；判定办法见 [docs/rights/licensing.md](docs/rights/licensing.md)。

## 9. 署名区块（对外物料的固定写法）

Release 说明末尾用这一句（作品站页脚已有同义文字）。仓库首页 README 的「权利与许可」一节只写其中运行时与内核的三句；画法库的来源与许可不在首页复述，以本文件第 1、8 节为准：

> 北冥原生 · BNE 使用仓内源码构建的原生运行时（`packages/r3d/`，`beiming-r3D`，逐路径许可标识见 REUSE.toml，构建产物落仓外缓存不入库）。北冥光追 · 物理路径追踪调用第三方开源路径追踪运行时 ThreeRT（meshy-dev/ThreeRT，MIT）。核心帧源的路径追踪内核派生自 ThreeRT（MIT，版权人 Meshy LLC）与 Blender Cycles（BSD-3-Clause 与 Apache-2.0，版权人见各文件头）。北冥代码动画风格的画法库部分来自 MIT 开源项目 lemo-opuscar（LemoLab）与 sy-style-100（肖雄 XIAOXIONG），版权与许可原样保留。

## 10. CC BY 署名

鼓组采样 MuldjordKit（Lars Muldjord，FreePats 版，CC BY 4.0）用于 11 个案例，钢琴采样 Salamander Grand Piano V3（Alexander Holm，CC BY 3.0）用于 3 个案例；署名原文与案例清单见 [cases/NOTICES.md](cases/NOTICES.md) 的「CC BY 署名」。用到它们的成片在分发时随附署名。lemo-opuscar 的例片与静帧（CC BY 4.0）署名 LemoLab，见第 1 节。

## 11. 路线模版与声音的第三方材料

| 材料 | 许可与版权 | 位置 | 说明 |
|---|---|---|---|
| 马善政毛笔楷书（Ma Shan Zheng）全部 7015 个字符，按码位切成 13 片 | SIL OFL 1.1，Copyright 2018 The Ma Shan Zheng Project Authors | `routes/c-style/fonts/mashanzheng-*.woff2`，许可全文 [routes/c-style/fonts/OFL.txt](routes/c-style/fonts/OFL.txt) | 来源 google/fonts@406197b，生成方法与各片 sha256 见 `routes/c-style/fonts/fonts.json`；C 模版的片名与印文用它 |
| 配乐采样库 VS Chamber Orchestra: Community Edition 与 Versilian Community Sample Library | CC0-1.0，Versilian Studios | 不随仓库分发 | 固定提交、逐文件地址与 sha256 见 `engine/audio/samples.json`，下载用 `npm run audio:samples`；《北冥》声音署名见 [audio/CREDITS](audio/CREDITS) |
| 音效分类与中英检索同义词表 Universal Category System (UCS) v8.2.1 | 公有领域（CC0-1.0），Tim Nielsen、Justin Drury、Kai Paquin 等（<https://universalcategorysystem.com>） | `engine/audio/ucs_vocab.json` | 抽自官方 `UCS v8.2.1 Full Translations.xlsx`（82 大类、753 子类、9973 个英文检索词、3020 个中文同义词），修正上游中文译表 8 处子类错位，供 `engine/audio/sfx_vocab.py` 与 `tools/fetch_sfx.py --vocab` 检索 |

## 12. 离屏出片的可选依赖（实验）

这条链路只用于新的 `engine/offscreen/`，不依赖 B 路线的运行时。通过 npm 取得并锁在 `package-lock.json`，不把二进制拷进仓库。用法与验证边界见 [离屏出片](docs/offscreen/README.md)。

| 依赖 | 锁定版本 | 实际许可 | 用途与义务 |
|---|---|---|---|
| [three.js](https://github.com/mrdoob/three.js)，根依赖 `three` | `0.187.0` | MIT，Copyright © 2010-2026 three.js authors | WebGLRenderer、WebGPURenderer 与 TSL 共用。保留包内 `LICENSE`，升级时重做预览对拍与确定性验证 |
| [Dawn Node 绑定](https://github.com/dawn-gpu/node-webgpu)，npm 包 `webgpu` | `0.6.2` | npm 元数据声明 MIT，但发行包 `LICENSE.md` 实际为 BSD-3-Clause，Copyright 2017-2025 The Dawn & Tint Authors；按包内原文履行义务 | Node 离屏 GPU 设备；保留包内版权与免责声明，分发二进制时随附这些内容，不用上游名称背书。不把 npm 元数据代替发行包许可；若以后分发该依赖，另核对二进制附带的全部第三方义务 |
| [@napi-rs/canvas](https://github.com/Brooooooklyn/canvas)，含平台包 `@napi-rs/canvas-linux-x64-gnu` | `1.1.1` | 包与平台包的 npm 元数据都声明 MIT，主包 `LICENSE` 为 MIT（Copyright (c) 2020，作者署名见包内 `LICENSE`）；平台二进制内含 Skia 等 138 个组件，随包 `sbom.cdx.json` 列出的许可有 MIT / Apache-2.0 / BSD / Zlib / ISC，另有 MPL-2.0 4 项、FTL（FreeType）1 项、未声明 9 项（待补） | 离屏出片的 Canvas 2D（程序化贴图、片名与显示层，可选依赖）；只作内部制作，不分发。若以后分发，先按 SBOM 逐项核对义务（MPL-2.0 的源码提供、FTL 的署名），未声明的 9 项先查清 |

Skia Canvas 仅在仓库外做过 C 模版对照实验（MIT），没有加入产品依赖，也没有复制其代码。

仓库内页面帧宿主可选用 `uWebSockets.js` 20.67.0 的原生 HTTP 接收器（仅列于仓库 `devDependencies`，不随 npm 发行包安装）。npm 锁定上游提交 `e0f56ebb4b349017f006e14d1cd29052f2a7121d` 与归档完整性。包采用 Apache-2.0，版权署名与许可证随上游包保留。当前平台没有对应绑定时由 Node HTTP 接收帧。

Node HTTP 回退接收器可选用 `bufferutil` 4.2.0，在写入目标缓冲时解开 WebSocket 掩码。该包使用 MIT 许可证，版权署名与许可证随 npm 包保留。

## 13. 做法参考（没有搬代码）

下面几项只借了做法或规则，代码是本仓库自己写的，所以不带上游版权行；列在这里是如实说明出处。

| 参考 | 许可 | 我方文件 | 借了什么 |
|---|---|---|---|
| W3C《中文排版需求》（[clreq](https://www.w3.org/TR/clreq/)） | 以原文页面的许可声明为准 | `engine/overlay/cjk.js` | 行首行尾禁则、符号分离禁则、标点宽度调整、汉字与西文间距的规则 |
| [852wa/JIZURA](https://github.com/852wa/JIZURA) | MIT，Copyright (c) 2026 hakoniwa | `engine/overlay/kinetic.js` | 文字入场部件的分类方式；用它在中文上渲过样张来挑动效 |
| [dososo/blcaptain-measure-cjk](https://github.com/dososo/blcaptain-measure-cjk)（分寸 · Measure） | 代码 Apache-2.0；规则文本与数据 CC BY 4.0，作者 爆裂队长NEXT（BLCaptain） | `engine/overlay/cjk.js`、QA 检查 `texts.cjk-break` | 行高取值区间的建议（默认行高 1.7 落在它建议的 1.6–1.9 内）、把排版规则做成机器检查的做法 |
| [feitangyuan/onetake@4e024be4c6c696b260f39a35aee6bd56d303b679](https://github.com/feitangyuan/onetake/tree/4e024be4c6c696b260f39a35aee6bd56d303b679) | [PolyForm Noncommercial License 1.0.0（上游 LICENSE）](https://github.com/feitangyuan/onetake/blob/4e024be4c6c696b260f39a35aee6bd56d303b679/LICENSE)，版权人 Patrick | [长镜头与媒介交接](routes/directing/craft/continuous-take.md)、[技术考察](routes/directing/craft/onetake-study.md)、[《校准环》](films/calibration-ring/README.md) | 参考节拍间视觉承接、连续运镜与量测复查。未引入上游源码、文档文字、成片、字体、音效、其他素材或运行时 |
| [lemomo-ai/lemo-opuscar@439b98af08b04400f8fd8a8dd19cd773c0c96532](https://github.com/lemomo-ai/lemo-opuscar/tree/439b98af08b04400f8fd8a8dd19cd773c0c96532) | 混合许可（文档与提示词 [CC BY-NC 4.0](https://creativecommons.org/licenses/by-nc/4.0/)，代码 MIT，示例影片与静帧 [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)；版权人 SecondFirst Pty Ltd, trading as LemoLab；其中 `crayon-world` 贡献作者 `2nd1st`） | [同化风格工艺库（33 式）](routes/directing/craft/styles/README.md) 及同目录六篇分册与 `catalog.json` | 离线考察 33 种新增风格的媒介物理规律、色彩职责与制作方法论并独立撰写为北冥原生工艺与引擎映射。未修改 `cases/vendor/` 只读快照，未引入上游任何源码、文档原文、提示词、字体、音效、成片或静帧 |
| beiming-hullyeah 0.4.0（一个命令行网格整备工具，没有公开发行页） | beiming-hull Source Available License（工具自带的源码可见许可，不是 MIT / Apache） | `engine/form/bvh.js`，以及之后建在它上面的网格整备模块 | 功能清单与算法选型（三角网格的类型化数组约定、四叉包围盒层次、分箱表面积启发、原点平移、自交按部件内外分开计数）；实现只按公开算法和教科书写，写的人没有看过它的源码，没有搬任何代码 |
| Potemkin 3D（npm 包 `beiming-potemkin3d` 0.2.0，提交 `2f64438`；它的 NOTICE 写明包含并修改了 Patch 的 [Trompe](https://github.com/Patch-gg/trompe)） | Apache-2.0（Potemkin 3D 与 Trompe 相同；全文见 [LICENSES/Apache-2.0.txt](LICENSES/Apache-2.0.txt)） | `tools/lib/schema.mjs`、`tools/film/lib/jobs.mjs`、`tools/film/lib/worker.mjs`、`tools/mcp/server.mjs` | 两个做法：一条命令的输入只声明一次，由同一份声明导出校验规则和给 agent 的工具描述；耗时的活立即返回任务号，之后可以查进度、取消、从断点续跑。未引入上游源码、文档文字、图片与模型等媒体或运行时 |

## 14. 核心帧源 OIDN 档的运行时库（不入仓、不分发）

核心帧源的渲染程序有两个可选的构建档（`beiming/sources/core/chassis/build.mjs` 的 `buildOidnRenderer`，Cargo 特性 `oidn` 对 Blender 5.2 自带的 OIDN 2.5，`oidn23` 对 Blender 4.5 自带的 OIDN 2.3），默认档不带它们。这两档在运行时动态链接本机 Blender 安装自带的那一份 Intel Open Image Denoise，由它再装载 oneTBB；库文件按 sha256 钉在 `beiming/sources/core/chassis/oidn-lock.json`，构建前与运行前核对。库不进仓库、不随仓库分发，编出的程序也不进 git。登记见 [docs/rights/register.md](docs/rights/register.md) R17。

| 依赖 | 锁定版本 | 实际许可 | 用途与义务 |
|---|---|---|---|
| [Intel Open Image Denoise](https://www.openimagedenoise.org/)（OIDN） | 2.5.0（苹果 M5 Pro 的 Blender 5.2.0 与 RTX 5090 的 Blender 5.2.3 自带的同一版本；逐文件 sha256 见 `oidn-lock.json`） | Apache-2.0，Copyright 2018-2026 Intel Corporation（据 Blender 安装里的第三方许可说明 `text/license/license.md`） | OIDN 档的降噪，与 Cycles 用同一个库。只在本机动态链接，不复制、不分发库文件。以后要对外分发带 OIDN 的程序或库，随附 Apache-2.0 许可全文（`LICENSES/Apache-2.0.txt`）与 OIDN 的 NOTICE |
| [oneTBB](https://github.com/uxlfoundation/oneTBB)（`libtbb`、`libtbbmalloc`、`libtbbmalloc_proxy`） | Blender 自带的那一份（Blender 的第三方许可说明写 v2022.3.0；逐文件 sha256 见 `oidn-lock.json`） | Apache-2.0，Copyright (c) 2005-2020 Intel Corporation（同上） | OIDN 运行时装载的线程库。义务同上：分发时随附 Apache-2.0 许可全文与 oneTBB 的 NOTICE |
| [oidn](https://github.com/Twinklebear/oidn-rs)（Rust 绑定 crate） | `2.5.1`（锁在 `beiming/sources/core/path/Cargo.lock`） | MIT，Copyright (c) 2019 Will Usher | 只在 OIDN 档编进渲染程序（Rust 一侧的调用接口）。分发编出的程序时保留它的 MIT 版权与许可声明 |
| Intel Open Image Denoise（OIDN 2.3 档 `oidn23`） | 2.3.3（RTX 5090 的 Blender 4.5.16 自带；逐文件 sha256 见 `oidn-lock.json` 的 `oidn23` 一项；苹果 M5 Pro 上没有 Blender 4.5，没有这一档） | Apache-2.0，Copyright 2009-2025 Intel Corporation（据 Blender 4.5.16 安装里的第三方许可说明 `license/license.md`） | 同上一行的 OIDN：只在本机动态链接，不复制、不分发库文件 |
| oneTBB（OIDN 2.3 档装载的那一份） | Blender 4.5.16 自带的那一份（它的第三方许可说明写 v2021.13.0；逐文件 sha256 见 `oidn-lock.json` 的 `oidn23` 一项） | Apache-2.0，Copyright (c) 2005-2020 Intel Corporation（同上） | 义务同上 |
| oidn（Rust 绑定 crate，OIDN 2.3 档） | `2.3.3`（锁在 `beiming/sources/core/path/Cargo-oidn23.lock`） | MIT，Copyright (c) 2019 Will Usher（crate 包内 `LICENSE.md`） | 只在 `oidn23` 档编进渲染程序。义务同上 |

- 对外分发带 OIDN 的程序时，要附两份 Apache-2.0 许可（OIDN、oneTBB 各一份，各带自己的 NOTICE）和 oidn crate 的 MIT 许可；现在只在本机与 5090 上做对拍，没有分发。
- 把 OIDN 档接进出片链时，起渲染程序之前要先核库的 sha256（`build.mjs` 的 `verifyOidnLibs`，对 `oidn-lock.json`），见 [beiming/sources/core/path/README.md](beiming/sources/core/path/README.md)「链接 Blender 自带的 OIDN」。
## 15. 数据集节选（提示词文本）

| 来源 | 固定版本 | 许可 | 在仓库中的位置 | 义务 |
|---|---|---|---|---|
| [ccore/ThreeJS-3D-Scenes-v2](https://huggingface.co/datasets/ccore/ThreeJS-3D-Scenes-v2) | Hugging Face 提交 `370b2cf95727666a3ac570f7fdb3f63f4552d382` | MIT，Copyright (c) 2026 CCORE | `beiming/bench/seeds/ccore-concepts/`（400 条提示词，不含图片与助手回复） | 保留 `LICENSE-upstream.txt`；只作出题参考，范围见该目录 README；登记见 `docs/rights/register.json` R18 |

## 16. 交付链显示变换的 Blender 色彩配置（不入仓、不分发）

交付链场景参考分支的显示变换 `agx-mhc`（显示 sRGB、视图 AgX、外观 AgX - Medium High Contrast）照本机 Blender 自带色彩配置的 OCIO 处理器出片：`beiming/comp/lut/view-chain.mjs` 从它派生算子链（两张 `.cube` 原样复制，表前、两表之间、表后三段算子参数从处理器取出写成 JSON），派生物放在被忽略的 `out/` 或服务的数据目录里，逐个按 sha256 钉在 `beiming/comp/lut/view-chain-lock.json`，派生后与出片前核对。配置、表与派生物都不进仓库、不随仓库分发。登记见 [docs/rights/register.md](docs/rights/register.md) R19。

| 依赖 | 锁定版本 | 实际许可 | 用途与义务 |
|---|---|---|---|
| Blender 自带的 OpenColorIO 配置（`datafiles/colormanagement/config.ocio`，其中的 AgX 视图与外观） | Blender 5.2.0 LTS 与 5.2.3 LTS 自带的那一份（两版只差别名，sha256 见 `view-chain-lock.json` 的 `blender` 一栏；核的是派生出的算子文件） | 待补（文件头写许可见 `ocio-license.txt`，Blender 5.2.0 的安装里没有这个文件；Blender 的第三方许可说明只列 OpenColorIO 库本身） | 派生算子链里三段算子的参数。许可补齐之前只在本机读取，不复制、不分发 |
| `luminance_compensation_bt2020.cube`、`AgX_Base_sRGB.cube`（同一目录的 `luts/`） | 同上（逐文件 sha256 见 `view-chain-lock.json` 的 `chain`） | 待补（文件头只写用途） | 算子链里的两张三维表，ffmpeg `lut3d` 四面体插值执行。义务同上 |

- 许可补齐之前，不对外分发这些文件或从它们派生的算子文件；成片里只有用它们算出的像素。

## 17. 内置三维建模 WASM 内核（`packages/for3d/wasm/beiming-for3d.wasm`）的静态依赖

`beiming-engine-server` 主包内置了自研无头三维建模运行时 `beiming-for3D`（`packages/for3d/{bin,lib,grammar,wasm}`，权利人与本仓库相同，以 MIT 随主包分发；`packages/for3d/crates/**` 源码不进 npm 包）。其中 `packages/for3d/wasm/beiming-for3d.wasm` 由 `beiming-for3d-wasm`（`packages/for3d/Cargo.lock`）静态编译，包含以下 8 个第三方运行时 Rust crate（全部为宽松开源许可，无 GPL/AGPL/NC 依赖）：

| 依赖 crate | 锁定版本（`packages/for3d/Cargo.lock`） | 实际许可 | 用途与义务 |
|---|---|---|---|
| `serde` | `1.0.229` | MIT OR Apache-2.0 | 序列化/反序列化框架；按 MIT 选用，随主包保留 `LICENSES/MIT.txt` |
| `serde_core` | `1.0.229` | MIT OR Apache-2.0 | `serde` 核心 trait 定义；同上 |
| `serde_json` | `1.0.154` | MIT OR Apache-2.0 | 场景观测与导出的 JSON 编解码；同上 |
| `smallvec` | `1.16.6` | MIT OR Apache-2.0 | 几何运算内联小数组容器；同上 |
| `thiserror` | `2.0.21` | MIT OR Apache-2.0 | 几何与语法错误类型定义；同上 |
| `itoa` | `1.0.19` | MIT OR Apache-2.0 | 整数格式化（`serde_json` 依赖）；同上 |
| `memchr` | `2.8.3` | Unlicense OR MIT | 字节扫描（`serde_json` 依赖）；同上 |
| `zmij` | `1.0.23` | MIT | 浮点数格式化（`serde_json` 依赖）；同上 |

- 另有 6 个仅在编译期执行的过程宏 crate（`proc-macro2` 1.0.107、`quote` 1.0.47、`syn` 3.0.10、`serde_derive` 1.0.229、`thiserror-impl` 2.0.21、`unicode-ident` 1.0.27，均为宽松开源许可），不静态链接进 `beiming-for3d.wasm`。

## 18. 生产静态证明器的第三方依赖

| 依赖 | 锁定版本 | 实际许可与版权 | 用途与义务 |
|---|---|---|---|
| [acorn](https://github.com/acornjs/acorn) | `8.19.0`（锁在 `package.json` 与 `package-lock.json`） | MIT，Copyright (C) 2012-2022 by various contributors (see AUTHORS) | 纯 Node 侧镜头时钟 L1 AST 静态证明器（`engine/production/shot-clock-audit.mjs`），以及仓库静态检查与独立打包工具（`tools/check-file-cycles.mjs`、`tools/check-editor-boundaries.mjs`、`tools/standalone/build.mjs`、`tools/repo-check/rules/nanolize/*`）；保留包内 `LICENSE` 与仓库 `LICENSES/MIT.txt` |

<!-- REUSE-IgnoreEnd -->
