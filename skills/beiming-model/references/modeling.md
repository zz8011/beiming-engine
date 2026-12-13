# 建模写法

进阶语法以 `inspect` 各 `topic`（`deform`、`curves`、`uv`、`remesh`、`scene`）返回的说明为准；`inspect` 不带参数返回的是当前场景的状态。这里只列最常用的。

## 管线

- 一行一个零件：`名字 = 表达式 | 操作 | 操作`，`|` 可以换行接着写。
- 参数：`m = 2.0` 这样的标量跨 `eval` 调用保留。
- 宏：`def 名字(p1, p2=默认) = 表达式`；列表推导：`[表达式 for i in range(n)]`。
- 临时件：`_切削 = …` 只在本段有效，不进场景、不导出。删零件：`del("名字")`。
- 数学：`+ - * / sqrt sin cos tan asin acos atan atan2 abs pi`。

## 常用图元与操作

| 写法 | 说明 |
|---|---|
| `box(sx, sy, sz)` | 长方体，默认中心在原点 |
| `cyl(r, h, segs=32, axis=z)` | 圆柱；`segs=6` 是正六棱柱 |
| `cone(r0, r1, h)` | 圆台 / 圆锥 |
| `sphere(r)` | 球 |
| `at=(x,y,z)`、`at=[(…), (…)]`、`z0=Z`、`rot=(rx,ry,rz)` | 摆放；`at` 给列表就一次摆多个 |
| `\| cut(体)`、`\| add(体)` | 布尔减、并（只在同一个零件内用） |
| `\| mat("钢", color=(r,g,b), metallic=0.9, roughness=0.25)` | 材质，导出 `.glb` 时带上 |
| `section(零件, z)`、`clearance(a, b)`、`features(零件)` | 截面、两零件间隙、识别出的平面与圆柱 |

例：带四个安装孔的法兰板

```text
flange = box(4, 2, 0.4)
  | mat("steel", color=(0.55, 0.68, 0.85), metallic=0.9, roughness=0.25)
  | cut(cyl(0.5, 1))
  | cut(cyl(0.25, 1), at=[(-1.4,-0.5,0), (-1.4,0.5,0), (1.4,-0.5,0), (1.4,0.5,0)])
```

## 怎么验

- `eval` 返回里每个零件 `WT=ok`、`NM=0`、`B=0`（无边界边）；`g` 是亏格（打几个通孔就是几）。
- `bbox` / `size` 对照你要的尺寸；单位不对时先查 `units(…)`。
- 预览：`export({ path: "preview.png", scene: true })`，四视角一张图。
- 冒险的改动前 `tx({ action: "checkpoint", tag: "改前" })`，不满意 `rollback`。普通改动不用打快照，`strict` 已经会回滚失败的结果。
