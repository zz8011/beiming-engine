---
name: beiming-film
description: 用北冥引擎（beiming 命令或 beiming mcp connect 的八个 MCP 工具）把一句话需求做成一部代码渲染的短片时用它：动画短片、样片、宣传片、片头、MV、讲解片，三渲二、水墨、水彩、浮世绘、白板讲解等风格，或物理光追的产品片。流程是选路线 → beiming new → 写需求和内容 → 样张给用户看 → 出小样、另找一个 agent 看片 → 毛病条条有着落 → 正式出片、看机器质检 → 用户看成片。只改 Three.js TSL 离屏着色模块走 beiming-tsl；只建三维模型走 beiming-model；纯剪辑现成素材、写剧本、做音乐不触发。
metadata:
  internal: false
  packageVersion: "2.3.2"
  contractVersion: "contract/4.0"
  capabilitiesFormat: "capabilities/1.0"
---

# 用北冥做一部片

北冥是「代码即影片」：画面由代码按整数帧号逐帧算出来，同一帧重渲结果一致，出片后自动跑机器质检。你只用两样东西：命令 `beiming <子命令>`（各子命令都有 `--help`、`--json`，退出码 0 成功 / 2 用法 / 3 缺环境 / 4 质检或闸门不过 / 5 忙），和 MCP 连接 `beiming mcp connect` 的八个工具。细节按需读：

- 四条路线是什么、各自先跑什么 → [references/routes.md](references/routes.md)
- 从建作品到交付的每一步、看片怎么做、质检怎么看、怎么返修 → [references/workflow.md](references/workflow.md)
- 不开命令行、只用 MCP 八个工具出片 → [references/mcp.md](references/mcp.md)

## 先摸清本机

```sh
beiming doctor            # 本机缺什么（浏览器、FFmpeg、Python、显卡），缺的按它给的命令补
beiming capabilities      # 能做什么、不能做什么；做不到的镜头现在就告诉用户，给替代方案
```

`beiming` 命令不存在时先 `npm install -g beiming-engine-server`。做片命令（`beiming new`、`beiming film` 等）在做片目录里用：进到用户放片子的文件夹，运行一次 `beiming setup`，它放进引擎文件、装好浏览器和 Python 环境，以后都在这里做片；`films/` 里的作品归用户，升级、重装都不动。已经在北冥引擎仓库的检出里时直接用，没有 `beiming` 命令就在仓库根目录跑一次 `npm link`。

## 六步

1. **接需求**：记下用途、片长（秒与帧）、画幅与帧率、语言与字幕、素材与授权、用户原话。默认交付 1920×1080、24 帧、−14 LUFS。
2. **选路线**：A 北冥三渲二、B 原生通用三维、C 86 式代码动画风格、D 物理光追。用户点名就照用户的；没点名按 [routes.md](references/routes.md) 里链到的选路线表选，开工说明写一句理由。找风格、工艺卡、手册或路线模版，先用 `index` 工具搜 `content` 命名空间（`namespaces: ["content"]`），再用 `index`（`op: "get"`）看详情，取到本地用 `beiming content get <编号> --to <空目录>`；在引擎仓库里查外部 86 式还可以用 `beiming c styles find <关键词>`。
3. **建作品**：`beiming new <a|b|c|d> <名字> --title <片名>`。名字用小写字母、数字、连字符；之后只改 `films/<名字>/` 里的文件，产物只落在它的 `out/`（不提交）；审片记录和终渲摘要在它的 `review/`，随作品提交。
4. **写需求和内容**：把第 1 步记下的写进 `films/<名字>/brief.md` 的六节；`film.json` 里每个镜头的 `purpose` 写一句观众必须看见什么、什么在动、对应哪句旁白。没写好时整片不出，静帧照常能看，所以先原样出一次静帧确认环境好，再改。时间一律用整数帧，切点和事件写进 `film.json`；镜头、造型、声音按模版的结构加。
5. **样张和小样**：`beiming film check films/<名字>` → `beiming film plan films/<名字>`（估耗时与磁盘）→ `beiming film stills films/<名字>` 出样张给用户定画风，用户点头后按原话记 `review approve look`。等的时候出小样（`beiming film animatic films/<名字>`），再另找一个没参与制作的 agent（子代理，或另开一个会话）看片：`beiming film review watch` 打包材料交给它，它填的答卷用 `review answer` 收；必须处置的毛病用 `review settle` 逐条写着落。
6. **正式出片、返修、交给用户**：`beiming film build films/<名字> --final`，前面没走完会退出码 4 并说缺什么。读运行目录 `qa/report.json` 的失败项，改作品后重出（没变的步骤走缓存）；正式版再换一个 agent 看一遍，然后把 `player.html` 给用户看，按原话记 `review approve final` 或 `review reject final`。改法见 [workflow.md](references/workflow.md)「返修」。

走到哪一步、下一步敲什么，`beiming film status films/<名字>` 随时会说。

## 红线

- **只写作品目录**。共享引擎、别的作品、第三方风格快照都不改；要的能力没有，告诉用户。
- **agent 不能替用户批准**：`beiming film review approve` 只记用户亲口说的原话和出处；自己的看法用 `review note`，不看自己做的片子顶数。花钱的贴图绘制要用户原话批准，绝不自批。
- **三种状态分开说**：已输出（有文件）、代理检查通过（机器质检退出码 0）、用户已认可（`beiming film status` 显示 accepted）。前两种不能说成「已交付」。
- 不调用仓库外的第三方风格库技能；风格只从内容包（`index` 工具的 `content` 命名空间 / `beiming content find`）查，在引擎仓库里也可以用 `beiming c styles`。

## 汇报

写清：路线与理由、改了哪些文件、跑过的命令和关键输出原文、成片路径、三种状态各到哪一步、没过的质检项与豁免。
