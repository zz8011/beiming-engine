# 四条路线：是什么、先跑什么

用户点名路线就照用户的；没点名时按北冥仓库[路线总指引](https://github.com/zz8011/beiming-engine/blob/main/routes/README.md)的「选路线」表选（判据只维护那一份），开工说明写一句理由。对外只用下面四个路线名。

| 路线 | 一句话 |
|---|---|
| **A · 北冥风格路线 · WebGL 三渲二** | 程序化造型 + 三档卡通着色 + 屏幕空间墨线 + 颜料笔触 + 底板视差，无头浏览器逐帧出片 |
| **B · 北冥原生 · BNE** | 作品写成一个 TSX 编排，原生 GPU 运行时逐帧渲出；能用外部模型和骨骼动画，不要求北冥画风 |
| **C · 北冥代码动画风格 · 86 式** | 一个网页 + 一份 `film.json` + 一个声音脚本；多数是 Canvas 2D，一条时间线同时驱动画面和声音 |
| **D · 北冥光追 · 物理路径追踪** | 硬件光追逐帧出无损序列再封装，物理正确、商业可用 |

用户只说了风格（水墨、浮世绘、白板讲解……）时，先用 `index` 工具搜 `content` 命名空间（`namespaces: ["content"]`，或命令行 `beiming content find <关键词>`）查内容包里的自研风格与工艺卡，需要文件时用 `beiming content get <编号> --to <空目录>` 取出；在引擎仓库里查外部 86 式还可以用 `beiming c styles find <题材或风格词>`，向用户报编号、理由、来源许可。

## 各路线先跑什么

所有路线都先 `beiming doctor --route <a|b|c|d>`，按它的提示补环境。下面做到看见样张为止；往后写需求、出小样、看片、出正式版，四条路线都一样，见 [workflow.md](workflow.md)「看片流程」。

**A**
```sh
beiming fonts fetch --only ma-shan-zheng,noto-sans-sc   # 每个做片文件夹第一次：取回模版用的两款开源字体（约 24 MB，要联网）
beiming new a my-film --title 晨渡
beiming fonts subset films/my-film        # 按片中用到的字做字体子集；改了字幕或片名要重跑，缺字直接失败
beiming film check films/my-film
beiming film stills films/my-film         # 样张，给用户看
```
坑：浅色字压在亮天上对比度过不了质检，给字找暗的落点；镜头之间不留状态，每帧把共享参数写全；后期参数从画风预设取，不在镜头里散写数值。

**B**
```sh
beiming install r3d                       # 渲染程序：装 npm 包或 beiming setup 时已自动装过，没装上才要补跑；装好自动找到
beiming new b my-film --title 我的片子
beiming b prepare films/my-film           # 素材（底板、模型、声音）准备进作品的 media/
beiming b preflight films/my-film         # 只预检，不启动 GPU
beiming film stills films/my-film         # 样张，给用户看
```
坑：作品必须在 git 工作树里；辅助模块不能引用作品目录以外的文件；同一模型在不同镜头换材质要换实体名。

**C**
```sh
beiming new c my-film --title 墨线         # 竖屏加 --profile vertical-1080x1920-30
beiming film stills films/my-film         # 样张，给用户看
```
坑：打点必须落在整帧上（选每拍正好整数帧的速度）；片名有繁体或生僻字时质检的缺字项不过；借风格只学方法，不照搬示例片的故事和镜头，`film.json` 的 `credits` 写清来源与许可。

**D**
```sh
beiming new d my-film --title 我的短片     # 先确认 beiming doctor --route d 找到光追运行时
beiming fonts fetch --only noto-sans-sc   # 每个做片文件夹第一次：取回片名用的开源字体（约 18 MB，要联网）
beiming film check films/my-film
beiming film stills films/my-film         # 样张，给用户看
```
坑：逐帧运动的物体要标成可移动，否则画面静止；不许跨帧累加状态或用随机数，随机一律用按帧号的种子；片名所在的镜头默认 1.5 秒，片名超过 12 个字要放长；2.2.2 及更早建的作品牌子上没有字，质检会报，照手册「给旧作品补片名」补。
