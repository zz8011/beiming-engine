# 模型怎么进短片

典型链路：建模导出水密 `.glb` → 多视角绘制贴图 → 放进作品出片（或同步给 Blender / Unreal）。做片的完整流程、做片目录怎么建见 beiming-film 技能；下面的 `beiming` 命令都在做片目录或引擎仓库里敲。

## 1. 导出

`export({ path: "/绝对路径/prop.glb", scene: true })`。`.glb` 会换算成米，带上 `mat(…)` 给的材质。要贴图的模型需要贴图坐标：用 `inspect({ topic: "uv" })` 查展 UV 的写法，导出前加上。

## 2. 贴图（可选）

```sh
beiming paint prop.glb --backend procedural            # 在本机给带贴图坐标的模型逐视角出图、投到贴图上
beiming qa projection --projection <输出目录>/projection.json   # 投射质检
```

在作品里做、可能花钱时走「先算账、人批准、再动手」。开始前备好三样：

- 模型放进作品目录（`films/<名字>/prop.glb`），做片目录之外的路径会被拒绝
- 默认用本机的 ComfyUI 出图，要给一份工作流文件（`--workflow`）；只想不花钱试一遍，把 `--workflow …` 换成 `--backend procedural`
- 用 AI 出图的作品，`film.json` 里要先写上 `"aigc": { "contains": true, "kinds": ["visual"], "tools": ["ComfyUI"], "note": "<哪些画面是 AI 生成的>" }`

```sh
beiming film paint-plan films/<名字> films/<名字>/prop.glb --workflow <工作流.json> --budget-usd <美元>    # 只读：出计划和估价，给用户看
# 用户亲口批准后才记审批单（--quote 是用户原话，agent 不能自批）：
beiming film paint-approve films/<名字> <计划号> --max-spend-usd <美元> --quote "<原话>" --source "<出处>"
# paint-approve 会打印审批单文件名；估价不是 0 时 paint-act 必须带上它
beiming film paint-act films/<名字> <计划号> --approval <审批单文件名>   # 后台执行，打印任务号
beiming film job-status films/<名字> <任务号> --wait                # 等它结束
```

## 3. 放进作品

- **B 路线（原生，最直接）**：作品 `film.json` 的 `native.models` 里加一条 `{ "to": "prop.glb", "from": "<模型路径>" }`（`to` 只能用字母、数字和 `. _ -`），再 `beiming b prepare films/<名字>` 把模型准备进作品，`film.tsx` 里按名字引用，`beiming film build films/<名字>` 出片。
- **A、C、D 路线**：目前没有现成的模型导入步骤，也没有作品示范过加载外部 `.glb`。要用外部模型时优先选 B；确实要在 A、C 里用，就在作品自己的场景代码里用 three.js 的加载器读作品目录里的 `.glb`，先 `beiming film stills` 确认画面对了再出整片，并告诉用户这是新做法。
- **给 DCC 软件**：`beiming dcc sync --help` 看怎么写出 Blender / Unreal 的导入包。

## 4. 验

出片后看机器质检（`qa/report.json`）和联系表；模型在画面里穿模、比例不对，回到建模改参数重导，不在作品里手改网格。
