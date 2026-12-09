# 场景包

版本：0.1.0-draft

## 1. 范围

管：

- 场景包的目录布局、场景包清单 `scene-pack/0.1` 的全部字段。
- 几何文件、实例表、每帧状态表这三种二进制文件的形状、列和单位。
- 材质参数和图案节点的登记表，材质节点图的写法。
- 镜像实例怎么标、读入方怎么处理它的法线。
- 包哈希怎么算。
- 判定以上各条用的「场景包核对记录」。

不管：

- 哪个帧源吃场景包、怎么声明：帧源接口契约（F）的 `Caps.input`。
- 坐标系、长度单位、Blender 一侧的换轴：通用口径和帧源接口契约（F）5.1。
- 实体名的写法：镜头契约（S）5.2。实体名的通配：帧源接口契约（F）5.5。
- 实体编号在每帧元数据里怎么出现：每帧元数据契约（M）。
- 实体的角色：片子描述契约（D）。场景包里只有实体名、编号和类别。
- 时间键、帧号、快门：时间键契约（T）。
- 锁文件怎么记包哈希：锁文件契约（LK）。
- 读入场景包之后渲出来的各层的数值口径：输出通道契约（PS）。
- 错误怎么包装、错误码的全表：信封契约（EN）、错误码表契约（ER）。

## 2. 术语

帧、镜头局部帧号、子帧相位、核对记录：见时间键契约（T）第 2 节。实体、实体名：见镜头契约（S）第 2 节。帧源、宿主：见帧源接口契约（F）第 2 节。编号：见每帧元数据契约（M）第 2 节。

| 词 | 含义 |
|---|---|
| 场景包 | 一个目录，装着一个镜头的场景在每一帧的全部求值后的数据：一份场景包清单加若干二进制文件。 |
| 场景包清单 | 场景包里名叫 `pack.json` 的那个文件，结构见 3.2。 |
| 求值后的数据 | 修改器、约束、驱动、脚本都已经算完之后剩下的数：顶点、法线、矩阵、参数。 |
| 修改器 | 建模软件里挂在网格上、渲染前才算的操作，例如倒角、布尔。 |
| 网格 | 几何文件里一组有名字的三角形。 |
| 每角法线 | 按三角形的角给的法线：同一个位置在不同三角形里可以有不同的法线。 |
| 实例 | 把一个网格用一个矩阵摆进场景里的一次使用，对应实例表的一行。 |
| 镜像实例 | 矩阵左上 3×3 的行列式为负的实例。 |
| 叶子实体 | 名字加上 `.` 不是别的实体名的开头的实体。实例表只列叶子实体。 |
| 装配体 | 名字加上 `.` 是别的实体名的开头的实体。它不占实例表的行，由名字前缀推出。 |
| 实例表 | 一张 32 位无符号整数的二进制表，一行一个实例，四列。 |
| 闭包 | 材质的大类：`surface`、`toon`、`emission`、`transparent`、`glass`、`refraction`、`subsurface_scattering`、`translucent`、`volume_only`、`graph`。 |
| 图案节点 | 材质里按次序求值的一步运算，用来在参数上叠加圆角、遮蔽、描线这类效果。 |
| 值名 | 图案节点的输出起的名字，供后面的节点引用。 |
| 节点图 | 照 Blender 材质的节点连法写下的一张图：节点、节点之间的连线、接到材质参数上的输出。 |
| 灯光链接 | 一盏灯只照哪些实体的名单。 |
| 每帧状态表 | 一张 32 位浮点的二进制表，第一维是帧。 |
| 子帧状态表 | 快门里整帧之外若干时刻的实例与相机状态，写在 `frames.shutter` 的两张每帧状态表里，见 3.8、5.2。 |
| 列 | 每帧状态表最后一维里有名字的一段，宽度是 1 个或 16 个数。 |
| 动态网格 | 每一帧都重建的网格，例如粒子面片。 |
| 变形网格 | 拓扑不变、顶点逐帧变的网格，写在网格的 `deform` 表里，见 5.13。 |
| 导出器 | 写出场景包的程序。 |
| 读入方 | 读场景包来渲染的程序。 |
| 包哈希 | 由包里全部文件的路径和内容算出的一个字符串，算法见 5.7。 |
| 场景包核对记录 | 一致性测试把对一个场景包的观测写下来的数据对象，只用来判定不变量；导出器和读入方都不需要产出它。 |

## 3. 结构

### 3.1 目录布局

一个场景包是一个目录。场景包清单必须叫 `pack.json`，放在目录的根上。别的文件叫什么由场景包清单里的路径说了算，路径都从这个目录算起。

| 文件 | 个数 | 内容 |
|---|---|---|
| `pack.json` | 1 | 场景包清单，见 3.2 |
| 几何文件，`.glb` | 1 | 静态网格，见 5.3 |
| 实例表，`.u32` | 1 | 见 3.4 |
| 每帧状态表，`.f32` | 3 到 6 | 见 3.8；`frames.materials` 一张、`frames.shutter` 两张是可选的 |
| 变形表，`.f32` | 0 个或更多 | 逐帧变形的网格每个一张，见 3.3 `deform`、5.13 |
| 等距环境贴图，`.f32` | 0 或 1 | 见 3.6 `world.env` |
| 动态网格的文件 | 0 个或更多 | 见 3.9 |

### 3.2 场景包清单 `ScenePack`

顶层对象，`format` 是 `scene-pack/0.1`。本契约里没有可以是 `null` 的字段。

| 字段 | 类型 | 单位 | 必填 | 值域 | 说明 |
|---|---|---|---|---|---|
| `format` | 字符串 | 无 | 是 | `scene-pack/0.1` | 格式标识 |
| `id` | 字符串 | 无 | 是 | `pack:<名字>@<版本>`；名字是小写字母、数字、连字符，版本是正整数 | 包的标识 |
| `units` | 对象 | 无 | 是 | 三个键 `meter`、`up`、`hand`；取值由 SP2 管 | 把通用口径原样写一遍 |
| `geometry` | 对象 | 无 | 是 | 见 3.3 | 几何 |
| `instances` | 对象 | 无 | 是 | 见 3.4 | 实例 |
| `materials` | 数组 | 无 | 是 | 至少 1 项，`name` 不重复；每项见 3.5 | 材质 |
| `lights` | 数组 | 无 | 是 | `name` 不重复；每项见 3.6 | 灯；没有灯写空数组 |
| `world` | 对象 | 无 | 是 | 见 3.6 | 背景 |
| `camera` | 对象 | 无 | 是 | 见 3.7 | 相机里不随帧变的部分 |
| `frames` | 对象 | 无 | 是 | 见 3.8 | 每帧状态表 |
| `dynamic` | 数组 | 无 | 否 | 至少 1 项，`name` 不重复；每项见 3.9 | 动态网格 |
| `source` | 对象 | 无 | 是 | 见 3.10 | 这个包是谁、从什么导出的 |
| `integrator` | 对象 | 无 | 否 | 见 3.12 | 积分器的设置；不写是 Cycles 的缺省 |
| `ext` | 对象 | 无 | 否 | 键带点分前缀 | 私有数据 |

### 3.3 `geometry`

| 字段 | 类型 | 单位 | 必填 | 值域 | 说明 |
|---|---|---|---|---|---|
| `file` | 字符串 | 无 | 是 | 相对路径，以 `.glb` 结尾 | 几何文件 |
| `meshes` | 数组 | 无 | 是 | 至少 1 项，`name` 不重复 | 几何文件里的网格，每项见下表；次序就是实例表里的网格下标 |

`meshes[]`：

| 字段 | 类型 | 单位 | 必填 | 值域 | 说明 |
|---|---|---|---|---|---|
| `name` | 字符串 | 无 | 是 | 不空 | 网格名，等于几何文件里那个网格的名字 |
| `tris` | 整数 | 个 | 是 | ≥ 1 | 三角形数 |
| `attrs` | 数组 | 无 | 是 | `position`、`cornerNormal`，不重复；两个都要有由 SP11 管 | 这个网格带哪些顶点属性，见 5.3 |
| `deform` | `Table`（见 3.8） | 无 | 否 | `fields` 正好是 `["position", "cornerNormal"]`；形状由 SP8 管 | 这个网格逐帧变形：每一帧每个顶点的位置与每角法线，见 5.13。不出现表示不变形 |

### 3.4 `instances` 和实例表

| 字段 | 类型 | 单位 | 必填 | 值域 | 说明 |
|---|---|---|---|---|---|
| `file` | 字符串 | 无 | 是 | 相对路径，以 `.u32` 结尾 | 实例表 |
| `shape` | 数组 | 无 | 是 | 2 个整数；取值由 SP8 管 | `[实例数, 4]` |
| `names` | 数组 | 无 | 是 | 每项是实体名，写法见镜头契约（S）5.2；写法由 SP19 管 | 第 i 项是实例表第 i 行所属实体的名字；只能是叶子实体，见 5.9 |
| `class` | 数组 | 无 | 是 | 每项是类别，值域见 M 契约 3.3 | 第 i 项是实例表第 i 行所属实体的类别；项数由 SP8 管 |

实例表的四列，都是 32 位无符号整数，行号从 0 起：

| 列 | 是什么 | 单位 | 值域 | 说明 |
|---|---|---|---|---|
| 0 | 网格下标 | 无 | `geometry.meshes` 的下标，从 0 起 | 这个实例用哪个网格 |
| 1 | 材质下标 | 无 | `materials` 的下标，从 0 起 | 这个实例用哪个材质 |
| 2 | 实体编号 | 无 | ≥ 1 | 这个实例属于哪个实体；和每帧元数据里的 `entities[].id`、物体编号层里的像素值是同一个数 |
| 3 | 是否镜像 | 无 | 0、1 | 1 表示镜像实例，见 5.4 |

一个实体可以占多行。行的值域由 SP9 管，编号和名字的对应由 SP10 管，只列叶子实体由 SP14 管，同一个实体各行的 `class` 由 SP15 管。

### 3.5 `materials[]`

| 字段 | 类型 | 单位 | 必填 | 值域 | 说明 |
|---|---|---|---|---|---|
| `name` | 字符串 | 无 | 是 | 不空 | 材质名 |
| `closure` | 字符串 | 无 | 是 | `surface`、`toon`、`emission`、`transparent`、`glass`、`refraction`、`subsurface_scattering`、`translucent`、`volume_only`、`graph` | 闭包 |
| `params` | 对象 | 无 | 是 | 键只能是下面参数登记表里的名字；`volume_only` 与 `graph` 必须为空对象 `{}` | 材质参数 |
| `pattern` | 数组 | 无 | 否 | 至少 1 项；`out` 在同一个材质里不重复；仅用于 `surface` | 图案节点，按数组次序求值，每项见下面的节点登记表 |
| `graph` | 对象 | 无 | `closure` 为 `graph` 时必填，其余可选 | 见下面「节点图」；不得与 `pattern` 同时出现；`volume_only`、`toon` 不得出现 | 材质节点图：照 Blender 材质的节点连法写，算出参数登记表里的参数与法线，或在 `closure` 为 `graph` 时算出表面闭包树 |
| `volume` | 对象 | 无 | `closure` 为 `volume_only` 时必填，`toon` 不得出现，其余可选 | 见下面「均质体积」 | 物体内部均质体积介质（与表面闭包配对时形成「表面 + 内部均质体积」材质） |

参数登记表。名字照 Principled 着色器的输入，改成小驼峰：

| 参数 | 类型 | 单位 | 值域 | 说明 |
|---|---|---|---|---|
| `baseColor` | 数组 | 无 | `[r, g, b]`，每个在 `[0, 1]` | 底色，反射率；场景线性，Rec.709 原色 |
| `metallic` | 双精度 | 无 | `[0, 1]` | 金属度 |
| `roughness` | 双精度 | 无 | `[0, 1]` | 粗糙度 |
| `emissionColor` | 数组 | 无 | `[r, g, b]`，每个 ≥ 0 | 自发光的颜色，乘在 `emissionStrength` 上的系数；场景线性，Rec.709 原色。可选，不写时是 `[1, 1, 1]` |
| `emissionStrength` | 双精度 | 无 | ≥ 0 | 自发光的强度。可选，不写时是 0，表示不发光 |
| `specularIorLevel` | 双精度 | 无 | `[0, 1e38]` | 高光等级：电介质高光的 F0 乘 2 倍的它（0.5 时不变；上限 `1e38` 保证 `2 × level` 落在单精度有限范围内）。可选，不写时是 0.5 |
| `anisotropic` | 双精度 | 无 | `[0, 1]` | 各向异性：金属与电介质高光沿切线拉长的程度。可选，不写时是 0 |
| `anisotropicRotation` | 双精度 | 无 | `[0, 1]` | 各向异性的切线绕法线转的圈数。可选，不写时是 0 |
| `ior` | 双精度 | 无 | `(0, 1000]` | 折射率。`surface` 上可选（不写时 1.5）；`glass` 与 `refraction` 上必填 |
| `transmissionWeight` | 双精度 | 无 | `[0, 1]` | 透射权重（仅 `surface`）。可选，不写时是 0 |
| `thinWall` | 布尔 | 无 | | 薄壁模式（仅 `surface`）：启用于透射时按 OpenPBR 薄壁玻璃求值，启用于次表面散射时按 OpenPBR 薄壁漫反射 + Translucent 求值。可选，不写时是 `false` |
| `specularTint` | 数组 | 无 | `[r, g, b]`，每个 ≥ 0 | 高光边缘与透射反射染色（仅 `surface`）；场景线性，Rec.709 原色。可选，不写时是 `[1, 1, 1]` |
| `color` | 数组 | 无 | `[r, g, b]`，每个 ≥ 0 | 独立闭包的基色/发光色/透射/散射颜色（仅 `emission`、`transparent`、`glass`、`refraction`、`subsurface_scattering`、`translucent`）；场景线性，Rec.709 原色 |
| `strength` | 双精度 | 无 | ≥ 0 | 独立自发光闭包的发光强度（仅 `emission`），辐射亮度 = `color` × `strength` |
| `distribution` | 字符串 | 无 | `multi_ggx`、`ggx` | 微表面分布：`glass` 可选（不写时 `multi_ggx`），`refraction` 仅支持 `ggx`（不写时 `ggx`） |
| `subsurfaceWeight` | 双精度 | 无 | `[0, 1]` | 次表面散射权重（仅 `surface`）。可选，不写时是 0 |
| `subsurfaceRadius` | 数组 | 无 | `[r, g, b]`，每个 ≥ 0 | 三通道散射半径系数（乘 `subsurfaceScale` 得米）。`surface` 与 `subsurface_scattering` 可选，不写时是 `[1, 0.2, 0.1]` |
| `subsurfaceScale` | 双精度 | 米 | ≥ 0 | 次表面散射半径尺度因子。`surface` 与 `subsurface_scattering` 可选，不写时是 `0.005` |
| `subsurfaceIor` | 双精度 | 无 | `(0, 1000]` | 次表面折射率（内核夹到 `[1.01, 3.8]`；`surface` 的 `random_walk_skin` 与独立 `subsurface_scattering` 读取）。可选，不写时是 `1.4` |
| `subsurfaceAnisotropy` | 双精度 | 无 | `[-1, 1]` | 次表面散射相位各向异性（实体随机游走按方法夹到 `[-0.99, 0.99]` / `[-0.99, 0.9]`，薄壁模式分配前/背向比例）。可选，不写时是 `0` |
| `subsurfaceMethod` | 字符串 | 无 | `random_walk`、`burley`、`random_walk_skin` | 次表面散射方法（`surface` 与 `subsurface_scattering` 可选，不写时是 `random_walk`）；不支持 `random_walk_legacy` 等模式 |
| `shade1Color` | 数组 | 无 | `[r, g, b]`，每个在 `[0, 1]` | 卡通的一档暗面色（仅 `toon`，必填）；场景线性，Rec.709 原色。`toon` 闭包的 `baseColor` 是亮面色。求值时先照 toon.js 换算，见 5.14 |
| `shade2Color` | 数组 | 无 | `[r, g, b]`，每个在 `[0, 1]` | 卡通的二档暗面色（仅 `toon`）。可选，不写时是 `baseColor` 逐个分量乘 `[0.36, 0.38, 0.58]`；写了的求值时先照 toon.js 换算，见 5.14 |
| `step1` | 双精度 | 无 | `[0, 1]` | 卡通亮面与一档暗面的分界，作用在含投影的半兰伯特上（仅 `toon`）。可选，不写时是 0.55 |
| `feather1` | 双精度 | 无 | `[0, 1]` | `step1` 处的羽化宽度（仅 `toon`），读入方按 0.015 下限取。可选，不写时是 0.02 |
| `step2` | 双精度 | 无 | `[0, 1]` | 卡通一档与二档暗面的分界，作用在原始的半兰伯特上（仅 `toon`）。可选，不写时是 0.3 |
| `feather2` | 双精度 | 无 | `[0, 1]` | `step2` 处的羽化宽度（仅 `toon`），读入方按 0.015 下限取。可选，不写时是 0.03 |
| `shadowDepth` | 双精度 | 无 | `[0, 1]` | 主光被挡时半兰伯特压低的比例（仅 `toon`）。可选，不写时是 0.5 |
| `castShade` | 双精度 | 无 | `[0, 1]` | 主光被挡时至少压进暗面的份额（仅 `toon`）。可选，不写时是 1 |
| `rimColor` | 数组 | 无 | `[r, g, b]`，每个在 `[0, 1]` | 卡通背光侧边缘光的颜色（仅 `toon`）。可选，不写时是 `[1, 1, 1]` |
| `rimAmt` | 双精度 | 无 | `[0, 1]` | 边缘光的强度（仅 `toon`），0 是没有边缘光。可选，不写时是 1 |
| `rimPower` | 双精度 | 无 | `[0, 1]` | 边缘光随视线变斜收拢的快慢，指数是 2 的 3 × (1 − `rimPower`) 次方（仅 `toon`）。可选，不写时是 0.2 |
| `rimInside` | 双精度 | 无 | `[0, 1]` | 边缘光的起始阈值（仅 `toon`）。可选，不写时是 0.42 |
| `rimDirK` | 双精度 | 无 | `[0, 1]` | 阈值随主光的半兰伯特抬高的系数：越朝主光的一侧边缘光越窄（仅 `toon`）。可选，不写时是 0.3 |
| `indirectGain` | 双精度 | 无 | `[0, 1]` | 卡通外观脸接收在别处散射过来的光的倍数（仅 `toon`，5.14）。可选，不写时是 0：只有分档的颜色 |
| `proxyAlbedo` | 数组 | 无 | `[r, g, b]`，每个在 `[0, 1]` | 卡通代理脸的漫反射率（仅 `toon`，5.14）。可选，不写时是 `baseColor` 每个分量夹到 0.85 以内 |

`closure` 是 `surface` 时 `baseColor`、`metallic`、`roughness` 都必填。`emissionColor`、`emissionStrength` 是可选的：表面自己发出的辐亮度 = `emissionColor` × `emissionStrength`，逐个分量乘，口径同 `world.color`（3.6）。`specularIorLevel`、`anisotropic`、`anisotropicRotation`、`ior`、`transmissionWeight`、`thinWall`、`specularTint`、`subsurfaceWeight`、`subsurfaceRadius`、`subsurfaceScale`、`subsurfaceIor`、`subsurfaceAnisotropy`、`subsurfaceMethod` 是可选的，含义同 Principled 着色器的同名输入（5.12）；各向异性要切线：`anisotropic` 不是 0 或节点图接了 `anisotropic` 时，节点图必须接 `tangent`，否则读入方报 `contract.unsupported-input`。`closure` 是 `glass` 或 `refraction` 时 `color`、`roughness`、`ior` 必填，`distribution` 可选（`glass` 取 `multi_ggx` 或 `ggx`，`refraction` 仅取 `ggx`）。`closure` 是 `subsurface_scattering` 时 `color` 必填，`subsurfaceRadius`、`subsurfaceScale`、`subsurfaceIor`、`subsurfaceAnisotropy`、`subsurfaceMethod`、`roughness` 可选（`roughness` 不写时 `1.0`）。`closure` 是 `translucent` 时仅 `color` 必填。`closure` 是 `emission` 时 `color`、`strength` 必填，`params` 不得带其它键，`graph.outputs` 仅允许 `color`、`strength`，且不得带 `pattern`（双面朗伯自发光，辐射亮度为 `max(color, 0) × max(strength, 0)`，不产生 BSDF 闭包）。`closure` 是 `transparent` 时仅 `color` 必填，`graph.outputs` 仅允许 `color`，且不得带 `pattern`（光线沿原方向穿透，不消耗漫反射/光泽/透射弹射计数，阴影射线按同色 RGB 权重衰减）。`closure` 是 `graph` 时 `params` 必须为空对象 `{}`、`graph` 必填、`graph.outputs` 必须且仅含 `surface`（指向 `closure` 类型输出口），不得带 `pattern`；支持在节点图内通过 `add_closure`、`mix_closure` 任意组合 `principled_bsdf`、`glass_bsdf`、`refraction_bsdf`、`emission` 与 `transparent_bsdf`，双输入口命名为 `shader1`、`shader2` 且悬空口省略该键，`closure` 端口类型严禁与值类型（`float`/`color`/`vector`）互转，静态最坏闭包槽数超过读入方上限时显式报 `contract.unsupported-input` 拒收。`closure` 是 `volume_only` 时 `params` 必须为空对象 `{}`、`volume` 必填、且不得带 `pattern` 或 `graph`（表示无表面着色、仅作为均质体积边界的纯体积材质）。实体次表面散射（`subsurface_scattering` 闭包，或 `surface` 上 `thinWall` 为 `false` 且 `subsurfaceWeight > 0` 或节点图接了 `subsurfaceWeight`）的同物体局部追踪按 `instances[]` 的单条实例对象编号匹配；Blender 导出器在遇到使用超过 1 个材质槽且任一槽含实体次表面散射的网格物体时（即使各槽绑同一材质），因按材质槽拆成多条实例会丢失跨槽出射，必须显式报 `contract.unsupported-input` 拒收（多槽非 SSS 与 `thinWall: true` 网格不受此限）。同样，凡挂载物体均质体积（`materials[].volume`）的网格必须为单一材质槽的闭合流形（每条无向边恰好属于 2 个非退化三角形），否则导出器显式报 `contract.unsupported-input` 拒收以防体积堆栈泄漏。`closure` 是 `toon` 时 `baseColor`（亮面色）与 `shade1Color` 必填，其余卡通参数（`shade2Color` 到 `proxyAlbedo`）与 `emissionColor`、`emissionStrength` 可选，不收别的参数，不得带 `pattern`、`graph`、`volume`；卡通参数只有 `toon` 闭包收，写在别的闭包上（含图案节点 `mix` 的 `set`）读入方报 `contract.unsupported-input`。卡通参数的名字与默认值照北冥 WebGL 三渲二的卡通着色（`engine/shade/toon.js` 的 `TOON_BASE`），求值见 5.14。

均质体积 `volume`（可用于 `materials[].volume` 与 `world.volume`）：

| 字段 | 类型 | 单位 | 必填 | 值域 | 说明 |
|---|---|---|---|---|---|
| `homogeneous` | 布尔 | 无 | 是 | 必须为 `true` | 声明均质常数体积；不支持非均匀场、OpenVDB 与节点图驱动的体积输入 |
| `kind` | 字符串 | 无 | 是 | `absorption`、`scatter`、`principled` | 对应 Cycles 的 Volume Absorption、Volume Scatter（Henyey-Greenstein）与 Principled Volume 均质子集 |
| `color` | 数组 | 无 | 是 | `[r, g, b]`，每个 ≥ 0 | 体积颜色；场景线性，Rec.709 原色 |
| `density` | 双精度 | 1/米 | 是 | ≥ 0 | 体积密度系数 |
| `anisotropy` | 双精度 | 无 | 否（仅 `scatter`、`principled`） | `[-1, 1]` | Henyey-Greenstein 相位各向异性因子（不写时 0，内核夹取至 `[-0.999, 0.999]`） |
| `absorptionColor` | 数组 | 无 | 否（仅 `principled`） | `[r, g, b]`，每个 ≥ 0 | 吸收颜色（不写时 `[0, 0, 0]`）；系数按 Cycles `svm_node_principled_volume` 展开 |
| `emissionStrength` | 双精度 | 无 | 否（仅 `principled`） | ≥ 0 | 体积自发光强度（不写时 0） |
| `emissionColor` | 数组 | 无 | 否（仅 `principled`） | `[r, g, b]`，每个 ≥ 0 | 体积自发光颜色（不写时 `[1, 1, 1]`） |

非均匀体积（纹理或节点图接入体积输入）、Blender `VOLUME`/OpenVDB 物体、黑体辐射（`Blackbody Intensity > 0`）、非 Henyey-Greenstein 相位函数以及 Volume 输出端使用 `Mix/Add Shader` 均显式报 `contract.unsupported-input` 拒收。

节点登记表。每个节点是一个对象，`node` 是节点名，其余字段见表，不得有别的字段。词汇照 Cycles 的节点：

| `node` | 字段 | 类型 | 单位 | 必填 | 值域 | 说明 |
|---|---|---|---|---|---|---|
| `bevel` | `radius` | 双精度 | 米，世界空间 | 是 | > 0 | 圆角半径 |
| | `samples` | 整数 | 次 | 是 | ≥ 1 | 采样数 |
| | `out` | 字符串 | 无 | 是 | `normal` | 算出把棱边磨圆之后的法线，替换着色法线 |
| `ao` | `distance` | 双精度 | 米，世界空间 | 是 | > 0 | 遮蔽的探测距离 |
| | `samples` | 整数 | 次 | 是 | ≥ 1 | 采样数 |
| | `onlyLocal` | 布尔 | 无 | 是 | | `true` 时只算这个实例自己对自己的遮蔽 |
| | `out` | 字符串 | 无 | 是 | 值名 | 遮蔽系数，无单位，`[0, 1]`，1 是完全没被遮 |
| `smoothstep` | `in` | 字符串 | 无 | 是 | 值名 | 输入 |
| | `edges` | 数组 | 无 | 是 | `[e0, e1]`，`e0 < e1` | 两个阈值，和输入同一个量纲 |
| | `out` | 字符串 | 无 | 是 | 值名 | 输出，无单位，`[0, 1]`，算法见 5.6 |
| `mix` | `by` | 字符串 | 无 | 是 | 值名 | 混合系数 |
| | `set` | 对象 | 无 | 是 | 至少 1 个键；键限 `baseColor`、`metallic`、`roughness`、`emissionColor`、`emissionStrength`（不含高光等级与各向异性），值照那个参数的类型和值域 | 往哪组参数值上混，算法见 5.6 |

值名是小写字母开头的字母和数字。`normal` 这个名字只能当 `bevel` 的 `out`。`in` 和 `by` 指向谁由 SP13 管；出现登记表之外的节点名，导出方由 SP5 管，读入方由 SP17 管。

节点图 `graph`：

| 字段 | 类型 | 单位 | 必填 | 值域 | 说明 |
|---|---|---|---|---|---|
| `nodes` | 数组 | 无 | 是 | 每项见下表；`id` 不重复 | 节点，次序不影响结果 |
| `outputs` | 对象 | 无 | 是 | 至少 1 个键；键是参数登记表里的名字、`normal`、`tangent` 或 `surface`，值是连线 | 节点图算出的值接到哪个参数上；接了的参数不再取 `params` 里的值，没接的照旧取 `params`。`normal` 是着色法线，`tangent` 是各向异性的切线，都在世界空间；`surface` 仅用于 `closure: "graph"`，接闭包树根节点 |

`nodes[]` 每一项：

| 字段 | 类型 | 单位 | 必填 | 值域 | 说明 |
|---|---|---|---|---|---|
| `id` | 字符串 | 无 | 是 | 不空 | 节点在这张图里的名字，连线用它指节点 |
| `type` | 字符串 | 无 | 是 | 不空 | 节点类型：Cycles 的节点类名去掉 `Node`、改成小写加下划线，例如 `math`、`noise_texture`。一个 Blender 节点按设置同步成不同的 Cycles 节点时写同步成的那种，例如 Blender 的 Mix 按数据类型写 `mix_float`、`mix_vector`、`mix_color` |
| `inputs` | 对象 | 无 | 是 | 键是输入名（Blender 输入名改成小驼峰），值是常数或连线 | 节点的输入，必须写全，不靠缺省值。常数：浮点写一个数，颜色和向量写 `[x, y, z]` 三个数 |
| 其余键 | 任意 | 无 | 照节点类型 | | 节点的选项（Blender 节点上不接线的设置，名字改成小驼峰），必须写全 |

连线是 `{ "node": <节点 id>, "output": <输出名> }`，不得有别的键。连线不得成环。

哪些节点类型、选项取值和输出能用，由读入方的节点能力表定：核心帧源的是 `beiming/sources/core/node-caps.json`。读入方遇到能力表里没有的节点类型必须报错，错误码 `contract.unknown-node`；类型在表里而登记为不支持的节点、选项取值和输出，报 `contract.unsupported-input`。两种都不得丢掉节点接着读，也不得退回默认材质。同一个材质同时带 `pattern` 和 `graph` 是结构非法，读入方报 `contract.unsupported-input`。节点怎么求值见 5.12。

最小的例子，粗糙度由物体坐标上的噪声算出：

```json
"graph": {
  "nodes": [
    { "id": "co", "type": "texture_coordinate", "inputs": {} },
    { "id": "grain", "type": "noise_texture", "dimensions": "3d", "noiseType": "fbm", "normalize": true,
      "inputs": { "vector": { "node": "co", "output": "object" }, "scale": 40, "detail": 2, "roughness": 0.5, "lacunarity": 2, "distortion": 0 } },
    { "id": "r", "type": "math", "operation": "multiply_add", "clamp": false,
      "inputs": { "a": { "node": "grain", "output": "fac" }, "b": 0.2, "c": 0.3 } }
  ],
  "outputs": { "roughness": { "node": "r", "output": "value" } }
}
```

### 3.6 `lights[]` 和 `world`

`lights[]`，次序就是灯表里灯的下标：

| 字段 | 类型 | 单位 | 必填 | 值域 | 说明 |
|---|---|---|---|---|---|
| `name` | 字符串 | 无 | 是 | 不空 | 灯的名字 |
| `type` | 字符串 | 无 | 是 | `area-rect`、`point`、`sun` | 矩形面光、点光，或平行光 |
| `size` | 数组 | 米 | `type` 是 `area-rect` 时必填，别的类型不得出现 | `[宽, 高]`，都 > 0 | 发光面的尺寸，方向见 5.1 |
| `watts` | 双精度 | 瓦 | `type` 是 `sun` 时不得出现，别的类型必填 | ≥ 0 | 功率，口径见 5.5 |
| `dir` | 数组 | 无 | `type` 是 `sun` 时必填，别的类型不得出现 | `[x, y, z]`，长度和 1 的差不大于 0.000001 | 指向光来的方向的单位向量，世界坐标。`sun` 没有位置 |
| `irradiance` | 双精度 | 瓦每平方米 | `type` 是 `sun` 时必填，别的类型不得出现 | ≥ 0 | 垂直于光线的面上收到的辐照度，口径见 5.5 |
| `angle` | 双精度 | 弧度 | 否；只有 `type` 是 `sun` 时可以出现 | 0 到 π（含两端） | 平行光的张角：从被照的点看过去光源圆盘的角直径（Blender 灯的 `angle`）。0 是没有面积的平行光，影子的边是硬的；小于 1e-6 的读入方按 0 读。不出现时读入方取 0.526°（Blender 新建平行光的默认值），读法和加这个字段之前相同。口径见 5.5 |
| `color` | 数组 | 无 | 是 | `[r, g, b]`，每个 ≥ 0 | 灯色，乘在功率或辐照度上的系数；场景线性，Rec.709 原色 |
| `visibleToCamera` | 布尔 | 无 | 是 | | 相机能不能直接看见这盏灯的发光面 |
| `link` | 数组 | 无 | 否 | 至少 1 项；每项是实体名，或带通配的实体名（写法见 F 契约 5.5）；写法由 SP19 管 | 灯光链接：这盏灯只照名单里的实体。不出现表示照全部实体。不带通配的一项只和同名的叶子实体相配；装配体必须写成 `前缀.*`，装配体的本名不匹配它下面的叶子实体 |
| `group` | 字符串 | 无 | 否 | 小写字母、数字、连字符，以字母或数字开头 | 分灯组名，输出通道契约（PS）的 `lightgroup:<名>` 取它。不出现时组名就是灯名，这时 `name` 必须符合同一种写法 |
| `toonRole` | 字符串 | 无 | 否 | `key`、`none` | 对卡通材质的角色（5.14）：`key` 是卡通的主光，整个包至多一盏；`none` 不当主光。没有卡通材质的包不读它 |

`type` 是 `sun` 的灯在灯表里仍占一行，读入方不读这一行，方向只看 `dir`。这一行写什么：`待定：sun 在灯表里的那一行`。

`world`：

| 字段 | 类型 | 单位 | 必填 | 值域 | 说明 |
|---|---|---|---|---|---|
| `color` | 数组 | 辐亮度，和 Cycles 世界色乘强度之后的数同一个口径 | 是 | `[r, g, b]`，每个 ≥ 0 | 背景朝场景里发的光；场景线性，Rec.709 原色。带 `env` 时作为兜底/平均色保留，渲染辐射度取 `env` |
| `visibleToCamera` | 布尔 | 无 | 是 | | 相机能不能直接看见背景（常量 `color` 或环境贴图 `env`） |
| `volume` | 对象 | 无 | 否 | 见 3.5「均质体积」 | 世界空间的均质背景体积介质 |
| `env` | 对象 | 无 | 否 | 见下表 | 等距柱状环境贴图；存在时替代常量 `color` 作为环境辐射度并开启背景重要性采样 |
| `group` | 字符串 | 无 | 否 | 写法同 `lights[].group` | 世界的分灯组名：背景朝场景里发的光（常量 `color` 或 `env`）记进输出通道契约（PS）的 `lightgroup:<名>`，口径见本表后一段。和某盏灯的组同名时并进同一组。不出现表示世界不进任何分灯组，读法和加这个字段之前相同 |

`world.group` 记进分灯组的是光源为背景的全部贡献，照 Cycles：相机直接看到的背景，经过任意次反弹之后逃逸到背景的光，表面和体积里对背景做的直接光采样（都带多重重要性采样的权重）。世界体积自己的发光不算，太阳光和自发光表面不算。`world.visibleToCamera` 是 `false` 时相机直接看到的背景不进颜色，也不进这一组。

`world.env`：

| 字段 | 类型 | 单位 | 必填 | 值域 | 说明 |
|---|---|---|---|---|---|
| `file` | 字符串 | 无 | 是 | 包内相对路径，以 `.f32` 结尾（禁绝对路径、`..`、反斜杠、盘符与空段） | 等距柱状环境贴图二进制文件：小端 IEEE 754 32 位浮点，无文件头，行主序 `[高, 宽, 3]`（场景线性 Rec.709 RGB，全部像素有限且 ≥ 0），总字节数严格等于 `宽 × 高 × 3 × 4` |
| `size` | 数组 | 像素 | 是 | `[宽, 高]`，两个 ≥ 1 的整数 | 环境贴图的分辨率 |
| `strength` | 双精度 | 无 | 否 | 有限数，≥ 0（不写时为 `1`） | 环境辐射度全局乘系数；最终环境辐射度 = 像素 RGB × `strength` |

Blender 为核心烘焙全景贴图时，宽和高均须至少为 4 像素。核心读取已有贴图时允许每边 1 至 16384 像素，原始 RGB 文件最多 1 GiB，乘以 `strength` 后的每个颜色分量最多为 `65000.0`。渲染时尺寸还须满足设备的二维纹理上限。

等距柱状投影采用与场景包一致的 Y 向上右手坐标系：行号 `y ∈ [0, 高)` 从天顶（`+Y`）到天底（`−Y`），列号 `x ∈ [0, 宽)` 沿水平周向排布；像素中心 `(x + 0.5, y + 0.5)` 对应归一化坐标 `u = (x + 0.5) / 宽`、`v = (y + 0.5) / 高`、方位角 `φ = (u − 0.5) × 2π`、天顶角 `θ = v × π`，单位方向向量为 `d = (sin θ sin φ, cos θ, −sin θ cos φ)`（`u = 0.5, v = 0.5` 指向 `−Z`，`u = 0.75, v = 0.5` 指向 `+X`；逆映射 `u = atan2(d.x, −d.z) / (2π) + 0.5`、`v = acos(clamp(d.y, −1, 1)) / π`）。`world.env` 可与 `world.volume`、`world.visibleToCamera = false` 共存。

### 3.7 `camera`

| 字段 | 类型 | 单位 | 必填 | 值域 | 说明 |
|---|---|---|---|---|---|
| `type` | 字符串 | 无 | 是 | `persp`、`ortho` | 透视，或正交 |
| `near` | 双精度 | 米 | 是 | > 0 | 近裁剪面 |
| `far` | 双精度 | 米 | 是 | 大于 `near` | 远裁剪面 |
| `sensorHeight` | 双精度 | 米 | 相机表带 `focusDist`、`fstop` 两列时必填，由 SP16 管；不带时可以出现 | > 0 | 传感器高度，算景深用，见 5.11 |

相机随帧变的部分在 3.8 的相机表里。

### 3.8 `frames` 和每帧状态表

| 字段 | 类型 | 单位 | 必填 | 值域 | 说明 |
|---|---|---|---|---|---|
| `count` | 整数 | 帧 | 是 | ≥ 1 | 这个包有几帧 |
| `instances` | `Table` | 无 | 是 | `fields` 正好是 `["mat16"]` | 实例表每一行在每一帧的矩阵 |
| `camera` | `Table` | 无 | 是 | `fields` 必须有 `mat16`、`fovY`；`focusDist`、`fstop` 要么都有，要么都没有 | 相机每一帧的状态。没有 `focusDist`、`fstop` 表示不做景深；有这两列时 `camera.sensorHeight` 必须出现（SP16） |
| `lights` | `Table` | 无 | 是 | `fields` 必须有 `mat16`，可以有 `watts` | 每盏灯在每一帧的状态 |
| `materials` | `Table` | 无 | 否 | `fields` 的词汇：`待定：材质逐帧表的列` | 材质参数在每一帧的值 |
| `shutter` | 对象 | 无 | 否 | 见下面「子帧状态表」 | 快门里整帧之外若干时刻的实例与相机状态 |

`Table`：

| 字段 | 类型 | 单位 | 必填 | 值域 | 说明 |
|---|---|---|---|---|---|
| `file` | 字符串 | 无 | 是 | 相对路径，以 `.f32` 结尾 | 这张表的文件 |
| `shape` | 数组 | 无 | 是 | 2 到 4 个整数，每个 ≥ 0；4 个的只有 `frames.shutter.instances`；取值由 SP8 管 | 各维的大小，第一维是帧 |
| `fields` | 数组 | 无 | 是 | 至少 1 项，不重复 | 最后一维里依次排着哪些列 |

各张表的形状：

| 表 | `shape` | 第 k 帧里的一行说的是 |
|---|---|---|
| `instances` | `[count, 实例数, 列宽]` | 实例表的一行 |
| `camera` | `[count, 列宽]` | 相机 |
| `lights` | `[count, 灯数, 列宽]` | `lights` 里的一盏灯 |
| 网格的 `deform`（3.3） | `[count, 顶点数, 列宽]` | 几何文件里这个网格的一个顶点；顶点数是它的 `POSITION` 有几项 |
| `shutter.instances` | `[count, offsets 的项数, 实例数, 列宽]` | 第 j 个子帧时刻实例表的一行 |
| `shutter.camera` | `[count, offsets 的项数, 列宽]` | 第 j 个子帧时刻的相机 |

列的登记表：

| 列 | 宽度 | 单位 | 用在哪张表 | 值域 | 说明 |
|---|---|---|---|---|---|
| `mat16` | 16 | 平移分量是米，其余无单位 | `instances`、`camera`、`lights`、`shutter` 的两张 | 第 4、8、12 个数是 0，第 16 个数是 1 | 这个东西自己的坐标到世界坐标的矩阵，列主序 |
| `fovY` | 1 | 弧度 | `camera`、`shutter.camera` | `(0, π)` | 垂直视场角 |
| `focusDist` | 1 | 米 | `camera` | > 0 | 对焦距离 |
| `fstop` | 1 | 无 | `camera` | > 0 | 光圈值 |
| `watts` | 1 | 瓦 | `lights` | ≥ 0 | 这一帧的功率，口径见 5.5 |
| `position` | 3 | 米 | 网格的 `deform` | | 这一帧这个顶点的位置，网格自己的坐标 |
| `cornerNormal` | 3 | 无 | 网格的 `deform` | 长度是 1 | 这一帧这个顶点的每角法线，网格自己的坐标 |

子帧状态表 `shutter`：

| 字段 | 类型 | 单位 | 必填 | 值域 | 说明 |
|---|---|---|---|---|---|
| `offsets` | 数组 | 帧 | 是 | 至少 1 项；每项在 (−1, 1) 里、不是 0，严格升序（SP20） | 每一帧在整帧之外还写了哪些时刻：相对这一帧起点的偏移 |
| `instances` | `Table` | 无 | 是 | `fields` 正好是 `["mat16"]` | 实例表每一行在这些时刻的矩阵 |
| `camera` | `Table` | 无 | 是 | `fields` 正好是 `["mat16", "fovY"]` | 相机在这些时刻的矩阵与垂直视场角 |

- 第 k 帧第 j 个偏移那一行是第 k 帧起点之后 `offsets[j]` 帧那一刻的状态，时间键见 5.2；相机那一行是渲第 k 帧的那台相机的（两帧之间换了相机时也是它）。正好落在整帧上的时刻（偏移是 −1、0、1）就是整帧那一行，不另写，所以第 k 帧的窗口一端落在相邻一帧上、那一帧又换了相机时，这一段表示不了。
- 导出器照渲染时运动模糊取状态的时刻写。Blender 的 Cycles 在物体运动步数为 1 时，于快门打开、正中、关上三刻各求一次实例与相机，快门正中在哪由快门位置定：以帧为中心、快门 0.5 帧时偏移是 `[−0.25, 0.25]`，从帧起点打开时是 `[0.25, 0.5]`，在帧起点关上时是 `[−0.5, −0.25]`。
- 只有实例与相机有子帧行。灯、材质、对焦距离与光圈值只在整帧那一行：Cycles 渲一帧时这几样只取一次，不随快门里的时刻变。网格带 `deform` 的包不得有这一段（SP20），变形网格的子帧状态还没定。
- 没有这一段的包，快门里的时刻在相邻两个整帧行之间插值，读法不变。

### 3.9 `dynamic[]`

| 字段 | 类型 | 单位 | 必填 | 值域 | 说明 |
|---|---|---|---|---|---|
| `name` | 字符串 | 无 | 是 | 不空 | 动态网格的名字 |
| `files` | 字符串 | 无 | 是 | 不空；写法 `待定：动态网格的文件命名` | 每帧一个文件，这里写它们的路径 |

### 3.10 `source`

| 字段 | 类型 | 单位 | 必填 | 值域 | 说明 |
|---|---|---|---|---|---|
| `exporter` | 字符串 | 无 | 是 | `<名字>@<版本>`，两段都不空 | 导出器和它的版本，例如 `sources/blender@0.1` |
| `blender` | 字符串 | 无 | 是 | 不空 | 导出时用的 Blender 的版本号 |
| `sha256` | 字符串 | 无 | 是 | 64 位小写十六进制 | 导出时读的那个源场景文件内容的 SHA-256 |

### 3.11 场景包核对记录

顶层对象，`format` 是 `scene-pack-check/0.1`。一份记录说一个场景包。记录里出现哪一段，就判哪几条不变量；没出现的段不判。只看场景包清单就能判的不变量（SP2 的 `units`、SP5 的节点名、SP8 的形状、SP11、SP12、SP13、SP14、SP15、SP16）对单独的一份场景包清单也照判。`loads` 至少有 1 项的记录是拿来测读入方的：它的清单里出现登记表之外的节点名只归 SP17，SP5 不判这份记录。观测了、结果是空的写空数组；没观测的段不出现。

「来历」一栏的四个词见契约写法约定 3.1。格式标识、`ext` 和各段本身不是观测，来历写「—」，段里的字段各自标。整份收进来的场景包清单是被判的东西本身，标 `自报`；哪几条的查法靠的是 `自报` 的字段、哪一条对读入方只有声明，见第 6 节「靠读入方自己的说法的条文」和「SP4 对读入方的那一半」两行。

| 字段 | 类型 | 单位 | 必填 | 值域 | 来历 | 说明 |
|---|---|---|---|---|---|---|
| `format` | 字符串 | 无 | 是 | `scene-pack-check/0.1` | — | 格式标识 |
| `pack` | `ScenePack` | 无 | 是 | 见 3.2 | `自报` | 被测的包的场景包清单 |
| `files` | 数组 | 无 | 否 | `path` 不重复 | — | 包目录里实际有的全部文件，每项见下表 |
| `geometry` | 对象 | 无 | 否 | | — | 几何文件里数出来的东西，见下表 |
| `tables` | 对象 | 无 | 否 | | — | 把二进制表解出来的数，见下表 |
| `reads` | 数组 | 无 | 否 | | — | 读每帧状态表的观测，每项见下表 |
| `loads` | 数组 | 无 | 否 | | — | 读入方读这个包的观测，每项见下表；清单里有登记表之外的节点名时每一项必须是什么由 SP17 管 |
| `normalProbes` | 数组 | 无 | 否；出现时 `tables.instances` 必须出现 | | — | 读入方用的几何法线的观测，每项见下表 |
| `exportLights` | 数组 | 无 | 否 | | — | 导出前后灯的功率，只列带 `watts` 的灯，每项见下表 |
| `roundTrip` | 对象 | 无 | 否 | | — | 读入再写出前后的包哈希，见下表 |
| `ext` | 对象 | 无 | 否 | 键带点分前缀 | — | 私有数据 |

`files[]`：

| 字段 | 类型 | 单位 | 必填 | 值域 | 来历 | 说明 |
|---|---|---|---|---|---|---|
| `path` | 字符串 | 无 | 是 | 相对路径 | `量的` | 从包目录算起的路径 |
| `bytes` | 整数 | 字节 | 是 | ≥ 0 | `量的` | 文件大小 |

`geometry`：

| 字段 | 类型 | 单位 | 必填 | 值域 | 来历 | 说明 |
|---|---|---|---|---|---|---|
| `skins` | 整数 | 个 | 是 | ≥ 0 | `量的` | 几何文件里的蒙皮数 |
| `animations` | 整数 | 个 | 是 | ≥ 0 | `量的` | 几何文件里的动画数 |
| `morphTargets` | 整数 | 个 | 是 | ≥ 0 | `量的` | 几何文件里的变形目标数 |

`tables`：

| 字段 | 类型 | 单位 | 必填 | 值域 | 来历 | 说明 |
|---|---|---|---|---|---|---|
| `instances` | 数组 | 无 | 否 | 每项是 4 个整数，每个 ≥ 0 | `量的` | 实例表的全部行，次序同文件；行数必须等于实例数，由 SP8 管 |
| `frameInstances` | 数组 | 无 | 否；出现时 `instances` 必须出现 | 每项 `{ frame, row, mat16 }` | `量的` | 从 `frames.instances` 或 `frames.shutter.instances` 里抽出的若干行（子帧那一行的 `frame` 记它所属的帧）。抽哪一帧哪一行是测试工具自己挑的，`mat16` 是它从表文件里解出来的。`frame` 是帧号，整数帧，在 `[0, count)` 内；`row` 是实例表的行号，整数，必须小于实例数，由 SP18 管；`mat16` 是 16 个双精度，单位同列登记表 |

`reads[]`：测试工具自己打开包里的表文件，把某张表某一帧的那一行读一次。读的是文件，不经过读入方：读入方读到了什么，这一段看不到。

| 字段 | 类型 | 单位 | 必填 | 值域 | 来历 | 说明 |
|---|---|---|---|---|---|---|
| `table` | 字符串 | 无 | 是 | `instances`、`camera`、`lights`、`materials`、`shutter.instances`、`shutter.camera` | `请求` | 哪张表；最后两个是 `frames.shutter` 的两张 |
| `frame` | 整数 | 帧 | 是 | `[0, count)` | `请求` | 帧号 |
| `mode` | 字符串 | 无 | 是 | `single`、`shuffled`、`sequential`、`repeat` | `请求` | 读的方式，见 5.8 |
| `digest` | 字符串 | 无 | 是 | `sha256:` 加 64 位小写十六进制 | `量的` | 读到的那一帧全部字节的 SHA-256 |

`loads[]`：

| 字段 | 类型 | 单位 | 必填 | 值域 | 来历 | 说明 |
|---|---|---|---|---|---|---|
| `status` | 字符串 | 无 | 是 | `ok`、`error` | `量的` | 读进来了，还是报错 |
| `code` | 字符串 | 无 | 否 | 错误码，写法见 ER 契约 5.2 | `量的` | 报的错误码；报了错却没带错误码就不出现 |

`normalProbes[]`：在某个实例的某个三角形上看读入方用的几何法线。

| 字段 | 类型 | 单位 | 必填 | 值域 | 来历 | 说明 |
|---|---|---|---|---|---|---|
| `row` | 整数 | 无 | 是 | 实例表的行号；必须小于实例数，由 SP18 管 | `请求` | 哪个实例 |
| `frame` | 整数 | 帧 | 是 | `[0, count)` | `请求` | 帧号 |
| `raw` | 数组 | 无 | 是 | `[x, y, z]`，长度不是 0 | `量的` | 把三个顶点变到世界坐标之后直接叉乘出来的方向，算法见 5.4 |
| `used` | 数组 | 无 | 是 | `[x, y, z]`，长度不是 0 | `自报` | 读入方实际当成几何法线用的方向，世界坐标 |

`exportLights[]`：

| 字段 | 类型 | 单位 | 必填 | 值域 | 来历 | 说明 |
|---|---|---|---|---|---|---|
| `name` | 字符串 | 无 | 是 | `pack.lights` 里带 `watts` 的灯的 `name` | `量的` | 哪盏灯 |
| `sourceWatts` | 双精度 | 瓦 | 是 | ≥ 0 | `量的` | 源场景里这盏灯的功率 |
| `packWatts` | 双精度 | 瓦 | 是 | ≥ 0 | `量的` | 包里这盏灯的功率 |

`roundTrip`：

| 字段 | 类型 | 单位 | 必填 | 值域 | 来历 | 说明 |
|---|---|---|---|---|---|---|
| `before` | 字符串 | 无 | 是 | `sha256:` 加 64 位小写十六进制 | `量的` | 导出器写出的包的包哈希 |
| `after` | 字符串 | 无 | 是 | 同上 | `量的` | 把这个包读入、再写出之后的包哈希 |
| `locked` | 字符串 | 无 | 否 | 同上 | `自报` | 锁文件里记的这个包的包哈希，从锁文件里直接抄出来 |

### 3.12 `integrator`

照 Cycles 的积分器设置（Blender 的 Render > Light Paths）。两项都可选，没写的按 Cycles 的缺省（开着）读；导出器只在关着时写这两项，整个包一份：Blender 里这两项打了关键帧、导出的各帧不一样时导出器报错。读这个包出图的帧源在渲染请求里没给对应的设置时取这里的值。

| 字段 | 类型 | 单位 | 必填 | 值域 | 说明 |
|---|---|---|---|---|---|
| `causticsReflective` | 布尔 | 无 | 否 | | 反射焦散（Cycles 的 `caustics_reflective`）。`false`：射线上一次散射是漫反射（漫透射也算）时，打到的面不建光泽反射一类的闭包 |
| `causticsRefractive` | 布尔 | 无 | 否 | | 折射焦散（Cycles 的 `caustics_refractive`）。`false`：射线上一次散射是漫反射（漫透射也算）时，打到的面不建折射一类的闭包 |

## 4. 不变量

| 编号 | 条文 | 怎么查 | 反例文件 |
|---|---|---|---|
| SP1 | 场景包里必须只有求值后的数据：包目录里的文件必须正好是场景包清单和场景包清单引用到的文件，几何文件不得带蒙皮、动画和变形目标。 | `files` 的 `path` 作为集合必须等于 `pack.json` 加场景包清单里登记过的 `file` 字段指到的路径：3.3 的 `geometry.file`、3.3 的每个网格的 `deform.file`（出现时）、3.4 的 `instances.file`、3.6 的 `world.env.file`（出现时）、3.8 的 `frames` 里出现的每张表的 `file`（含 `frames.shutter` 的两张）。`ext` 里的键不算引用。`geometry` 的三个计数必须都是 0 | `SP1-script-in-pack.json` |
| SP2 | `units` 必须正好是 `{ "meter": 1, "up": "Y", "hand": "right" }`，导出器不得换算功率。 | `pack.units` 的三个键逐个比；`exportLights` 每一项的 `packWatts` 必须等于 `sourceWatts`，没有容差 | `SP2-z-up.json` |
| SP3 | 矩阵左上 3×3 的行列式不等于 0 的每一帧：实例表第四列是 1 的实例行列式必须为负，第四列是 0 的实例行列式必须为正；行列式等于 0 的那一帧不判。`frames.shutter.instances` 的子帧行同样要求。 | `tables.frameInstances` 每一项：照 5.4 算行列式，小于 0 时 `tables.instances[row]` 的第四个数必须是 1，大于 0 时必须是 0，等于 0 时这一项不判。`row` 不小于实例数的项归 SP18，第四个数不是 0 或 1 的行归 SP9，这两种在这一条里不判 | `SP3-mirror-not-flagged.json`、`SP3-flag-without-mirror.json` |
| SP4 | 每帧状态必须只从表里读，同一个帧号读到的那一行必须逐位相同，与读的次序和次数无关。 | `reads` 里 `table` 和 `frame` 都相同的项，`digest` 必须逐位相同。`reads` 是测试工具自己读表文件得到的（3.11、5.8），所以这里判的是包：同一个帧号的那一行不论怎么读都是同一段字节。读入方照不照做这里不判，见第 6 节 | `SP4-row-drifts.json` |
| SP5 | 导出器写出的场景包清单里，图案节点的 `node` 必须是 3.5 节点登记表里的词。 | 只看场景包清单：每个 `pattern[].node` 必须在登记表里。`loads` 至少有 1 项的核对记录不判这一条，归 SP17 | `SP5-unknown-node-dropped.json`、`SP5-unknown-node-empty-loads.json` |
| SP6 | 包哈希必须只由包里各文件的路径和内容决定：同一个包读入再写出，包哈希必须逐位相同，锁文件里记的包哈希必须等于它。 | `roundTrip.after` 必须等于 `roundTrip.before`；`roundTrip.locked` 出现时必须等于 `roundTrip.before` | `SP6-hash-changes-on-rewrite.json` |
| SP7 | 读入方对实例表第四列是 1 的实例必须把由顶点绕序算出的几何法线取反，对第四列是 0 的实例不得取反。 | `normalProbes` 每一项：`tables.instances[row]` 的第四个数是 1 时 `used` 和 `raw` 的点积必须小于 0，是 0 时必须大于 0。`row` 不小于实例数的项归 SP18，第四个数不是 0 或 1 的行归 SP9，这两种在这一条里不判 | `SP7-mirror-normal-not-flipped.json` |
| SP8 | 每张表的 `shape` 必须和场景包清单对得上：实例表是 `[实例数, 4]` 并且 `names` 和 `class` 的项数都等于实例数，每帧状态表与网格的 `deform` 的第一维等于 `frames.count`，`instances` 表的第二维等于实例数，`lights` 表的第二维等于灯数，`deform` 的第二维等于几何文件里这个网格的顶点数，`frames.shutter` 两张表的第二维等于 `offsets` 的项数、`shutter.instances` 的第三维等于实例数，最后一维等于 `fields` 各列宽度之和；解出来的实例表的行数必须等于实例数。 | 照 3.3、3.4、3.8 逐张表比 `shape`（`deform` 的第二维要读几何文件，场景包清单里没有顶点数，判定函数不比，由读入方读几何文件时对）；`files` 出现时，每张表文件的 `bytes` 必须等于它的 `shape` 各项之积乘以 4，`world.env` 出现时其文件的 `bytes` 必须等于 `size[0] × size[1] × 3 × 4`；`tables.instances` 出现时，它的项数必须等于实例数 | `SP8-light-table-too-short.json`、`SP8-class-too-short.json`、`SP8-observed-rows-short.json`、`SP8-observed-rows-extra.json`、`SP8-shutter-wrong-count.json` |
| SP9 | 实例表每一行的网格下标必须小于网格数，材质下标必须小于材质数，实体编号必须不小于 1，第四列必须是 0 或 1。 | `tables.instances` 每一行的四个数，依次和 `geometry.meshes` 的项数、`materials` 的项数、1、`{0, 1}` 比 | `SP9-material-index-out-of-range.json`、`SP9-flag-not-0-or-1.json` |
| SP10 | 实例表里的实体编号和叶子实体的名字必须一一对应：编号相同的行实体名必须相同，编号不同的行实体名必须不同。 | 把 `tables.instances` 第 i 行的第三个数和 `instances.names[i]` 配成对，同一个编号只能配一个名字，同一个名字只能配一个编号；只配两个数组都有的下标，行数对不上归 SP8 | `SP10-two-ids-one-name.json` |
| SP11 | 每个网格的 `attrs` 必须同时有 `position` 和 `cornerNormal`。 | `geometry.meshes` 每一项的 `attrs` 里这两个词都要出现 | `SP11-mesh-without-corner-normal.json` |
| SP12 | 灯光链接的每一项必须至少匹配到 `instances.names` 里的一个实体名。 | `lights[].link` 每一项照 F 契约 5.5 的写法去配 `instances.names`，配到的个数必须不小于 1；不带 `.*` 的一项只和同名的名字相配。写法不对的项归 SP19，这一条不判 | `SP12-link-matches-nothing.json`、`SP12-assembly-bare-name.json` |
| SP13 | 图案节点的 `in` 和 `by` 必须等于同一个材质里排在它前面的某个节点的 `out`。 | 每个材质的 `pattern` 从头数：第 j 个节点的 `in`、`by` 必须出现在第 0 到 j − 1 个节点的 `out` 里 | `SP13-dangling-value-name.json` |
| SP14 | 实例表必须只列叶子实体：`instances.names` 里任何一个名字加上 `.` 不得是另一个名字的开头。 | `instances.names` 两两比：名字 b 以名字 a 加 `.` 开头的对数必须是 0 | `SP14-assembly-takes-row.json` |
| SP15 | 实体名相同的行，`class` 必须相同。 | 把 `instances.names[i]` 和 `instances.class[i]` 配成对，同一个名字只能配一个类别；只配两个数组都有的下标，项数对不上归 SP8 | `SP15-class-differs-within-entity.json` |
| SP16 | 相机表带 `focusDist`、`fstop` 两列时，`camera.sensorHeight` 必须出现。 | `frames.camera.fields` 里有这两个词时，`camera` 必须有 `sensorHeight` | `SP16-dof-without-sensor-height.json` |
| SP17 | 读入方读到 3.5 节点登记表之外的 `node` 必须报错，错误码必须是 `contract.unknown-node`，不得丢掉这个节点接着读。 | 只看核对记录：`pack` 里有登记表之外的 `pattern[].node` 时，`loads` 每一项的 `status` 必须是 `error`，`code` 必须是 `contract.unknown-node`。清单本身不在这一条里判 | `SP17-unknown-node-dropped.json`、`SP17-wrong-error-code.json` |
| SP18 | 核对记录里 `tables.frameInstances[].row` 和 `normalProbes[].row` 必须小于实例数。 | 这两个数组每一项的 `row` 和 `pack.instances.shape` 的第一个数比，必须小于它 | `SP18-frame-row-out-of-range.json`、`SP18-probe-row-out-of-range.json` |
| SP19 | `instances.names` 的每一项必须是合法的实体名，`lights[].link` 的每一项必须是合法的实体名或带通配的实体名。 | `instances.names` 每一项必须匹配 `^[A-Za-z0-9_]+(\.[A-Za-z0-9_]+)*$`（镜头契约 5.2）；`lights[].link` 每一项必须匹配 `^[A-Za-z0-9_]+(\.[A-Za-z0-9_]+)*(\.\*)?$`（F 契约 5.5） | `SP19-name-with-hyphen.json`、`SP19-link-bad-wildcard.json` |
| SP20 | `frames.shutter` 出现时，`offsets` 的每一项必须在 (−1, 1) 里、不等于 0，整个数组严格升序；网格带 `deform` 的包不得有 `frames.shutter`。 | 只看场景包清单：`frames.shutter.offsets` 逐项和 −1、1、0 与前一项比；`frames.shutter` 出现时 `geometry.meshes[].deform` 一项都不得出现 | `SP20-offset-on-whole-frame.json`、`SP20-shutter-with-deform.json` |

## 5. 口径

### 5.1 坐标和矩阵

- 长度、坐标系、相机朝向照通用口径。从 Blender 导出时的换轴照帧源接口契约（F）5.1，包里的全部坐标、法线、矩阵都是换过之后的。
- 矩阵是 16 个数，列主序：前四个数是第一列。它把这个东西自己坐标里的点变到世界坐标，第 13 到 15 个数是它在世界里的位置。这和每帧元数据契约（M）5.1 是同一种写法。
- 实例的矩阵作用在网格自己的坐标上。相机的矩阵就是每帧元数据里的 `camera.world`。
- `sun` 不看矩阵，光从 `dir` 指的方向来。别的灯朝自己的 −Z 发光。矩形面光的发光面在自己的 XY 平面上，`size` 的宽沿 X，高沿 Y。

### 5.2 二进制表

- 实例表是 32 位无符号整数，每帧状态表是 IEEE 754 的 32 位浮点，都是小端。
- 多维的表按行主序排：最后一维变得最快。文件里只有数，没有文件头，所以文件的字节数等于 `shape` 各项之积乘以 4。
- 表里不得出现 `NaN` 和无穷。
- 每帧状态表第一维的下标 k 就是镜头局部帧号 k，这一行是 `{ frame: k, sub: 0 }` 这一时刻的状态。
- 子帧状态表（`frames.shutter`）第 k 帧第 j 个偏移那一行是第 k 帧起点之后 `offsets[j]` 帧那一刻：偏移为正时时间键是 `{ frame: k, sub: offsets[j] }`，为负时是 `{ frame: k − 1, sub: 1 + offsets[j] }`。
- 渲第 k 帧要快门里某一刻的状态时，取夹住它的两个时刻插值：可取的时刻是第 k − 1、k、k + 1 帧的整帧行，加上落在这一帧前后一帧之内的子帧行；相邻帧的子帧行和第 k 帧自己的落在同一刻时，取第 k 帧自己的。没有子帧状态表的包，夹住它的就是相邻两个整帧行。

### 5.3 几何文件

- 几何文件是 GLB，也就是 glTF 2.0 的二进制写法。场景包清单里的一个网格是文件里一个同名的网格，只有一个三角形图元。
- `attrs` 的词和 glTF 属性的对应：`position` 是 `POSITION`，单位米，网格自己的坐标；`cornerNormal` 是 `NORMAL`，无单位，长度是 1。
- 每角法线写进文件时，同一个位置上法线不同的角拆成不同的顶点。
- 在网格自己的坐标里，一个三角形的三个顶点 p0、p1、p2 逆时针排着的那一面是正面，`(p1 − p0) × (p2 − p0)` 指向正面。
- 读入方只按名字读网格。文件里的节点变换、材质、相机、灯都不算数：摆放只看每帧状态表，材质只看场景包清单。

### 5.4 镜像实例

- 行列式：矩阵的 16 个数记作 m1 到 m16，左上 3×3 的行列式等于 `m1 × (m6 × m11 − m7 × m10) − m5 × (m2 × m11 − m3 × m10) + m9 × (m2 × m7 − m3 × m6)`。把表里的 32 位浮点原样拿来按双精度算，不加容差；行列式等于 0 的那一帧 SP3 不判，不管九个数是不是全是 0。
- 位置用矩阵直接变。每角法线用左上 3×3 的余子式矩阵去变，行列式为负时再取反，然后归一化。余子式矩阵第 i 行第 j 列的数，是左上 3×3 去掉第 i 行和第 j 列之后剩下的 2×2 的行列式，乘以 −1 的 (i + j) 次方。
- 缩放三个分量全是 0（左上 3×3 的九个数全是 0）的那一帧，读入方不画这个实例。
- `raw` 的算法：把三角形的三个顶点变到世界坐标得到 q0、q1、q2，`raw = (q1 − q0) × (q2 − q0)`。网格带变形表时，三个顶点取变形表里这一帧的位置（5.13）。
- 行列式为正时，`raw` 和变过去的每角法线在同一侧。行列式为负时，`raw` 落到另一侧，读入方必须把它取反再用，或者等价地把顺时针的那一面当正面。
- 写进条文的反例。网格里有一个三角形 p0 = (0, 0, 0)，p1 = (1, 0, 0)，p2 = (0, 1, 0)，三个角的法线都是 (0, 0, 1)。实例的矩阵把 x 取反，别的不动：左上 3×3 是对角线 (−1, 1, 1)，行列式是 −1。变过去之后 q0 = (0, 0, 0)，q1 = (−1, 0, 0)，q2 = (0, 1, 0)，`raw = (0, 0, −1)`；余子式矩阵是对角线 (1, −1, −1)，每角法线乘过去是 (0, 0, −1)，行列式为负，取反之后还是 (0, 0, 1)。两个方向相反。这时候第四列写成 0（违反 SP3），或者第四列是 1 而读入方没有取反（违反 SP7），这个面都会被当成背面：正对相机的面被剔掉，或者按背面来照明，镜像的那一半发黑。合法的做法是第四列写 1，读入方用 `used = (0, 0, 1)`。

### 5.5 功率

- 包里的功率就是源场景里那盏灯的功率，单位瓦。导出器只换轴，不乘也不除。
- 功率换成辐亮度由读入方做，照 Cycles 的口径。换算之后两边差多少：`待探针：同一盏矩形面光、同一个功率下核心帧源和 Cycles 的画面亮度比`。
- `sun` 没有功率。`irradiance` 就是源场景里那盏灯的强度，单位瓦每平方米，导出器同样不乘也不除。
- `sun` 的 `angle` 就是源场景里那盏灯的张角，弧度，导出器原样写。读入方照 Cycles：光来的方向在以 `dir` 为轴、半角是 `angle` ÷ 2 的圆锥里按立体角均匀取，概率密度是 1 ÷ (2π × (1 − cos(半角)))；`irradiance` 不随张角变（圆盘的辐亮度是 `irradiance` ÷ (π × sin²(半角))）；张角大于 0 的灯做多重重要性采样（材质采样的射线落进圆盘时照两侧的密度加权），张角 0 的不做。张角小于 1e-6 弧度的读入方按 0 读（没有面积的平行光，不做多重重要性采样）：单精度下这么窄的圆锥概率密度的平方会溢出；半角不超过 π ÷ 2。
- 灯表有 `watts` 列时，每一帧的功率取表里的值；没有这一列时，每一帧都取场景包清单里的 `watts`。

### 5.6 图案节点怎么求值

- 一个材质的图案节点照数组次序依次求值，每个着色点各算一遍。
- `smoothstep`：输入记作 x，`t = (x − e0) ÷ (e1 − e0)` 再夹到 `[0, 1]`，输出是 `t × t × (3 − 2 × t)`。
- `mix`：`set` 里列的每个参数，结果等于 `(1 − by) × params 里的值 + by × set 里的值`；`set` 里没列的参数不动。数组参数（`baseColor`、`emissionColor`）逐项照这个式子插值。`emissionColor`、`emissionStrength` 在 `params` 里没写时，`params 里的值` 取 3.5 的缺省值。
- 读入方不认识的节点名照 SP17 报错。节点名认识、字段不对的，是结构非法。

### 5.7 包哈希

1. 包目录里的每个文件（包括 `pack.json`）各算一个 SHA-256，写成 64 位小写十六进制。
2. 把文件按路径的 UTF-8 字节序从小到大排。
3. 每个文件写一行：哈希、两个空格、路径、换行符（`\n`）。
4. 对这段文本的 UTF-8 字节算 SHA-256，前面加上 `sha256:`，就是包哈希。

「逐位相同」指两个包哈希作为字符串完全相等。要让读入再写出之后哈希不变，写出方必须是确定的：同样的内容写出同样的字节。

### 5.8 读每帧状态

- `single`：新开一次读取，只读这一帧。`shuffled`：把一批帧打乱次序读。`sequential`：按帧号从小到大读。`repeat`：同一次读取里把这一帧再读一遍。
- `digest` 是读到的这一帧在这张表里的全部字节的 SHA-256，写法照通用口径。
- 这四种读法都是测试工具自己读表文件：照 5.2 的排法从 `shape` 算出这一帧在文件里的字节范围，读出来算摘要。不经过读入方，也不取读入方的说法。
- 表里只有数，没有表达式和代码。读入方不得用前一帧的结果去改后一帧读到的值；这一句对读入方现在只有声明，没有判定，见第 6 节。

### 5.9 实体

- 实例表里的实体编号和 `instances.names`，就是帧源的实体清单（F 契约 3.6）和每帧元数据（M 契约 3.3）里的编号和名字；`instances.class` 就是那里的 `class`。编号从哪来、在多大范围里有意义、没有场景包的镜头怎么编号，只在 F 契约 3.6 定：镜头由场景包描述时，那里以这张实例表为准。
- 实例表只列叶子实体。装配体不占行，由名字前缀推出：一个名字去掉最后若干个点分段得到的每个前缀，都是它所属的一个装配体，例如 `kit.arm.bolt` 属于装配体 `kit.arm` 和 `kit`。
- 物体编号层的一个像素写的是叶子实体的编号。一个装配体占哪些像素，照每帧元数据契约（M）5.3 由名字前缀算。
- 一个叶子实体可以由多个实例组成，这些行的实体编号相同、实体名相同、`class` 相同。
- 实体的角色不进场景包，由片子描述给（片子描述契约 D）。

### 5.10 一致性测试

- 导出、读入、再写出，包哈希相同（SP6）。
- 例子 `examples/part.json` 这个包能被吃场景包的帧源读入并渲出一帧。

### 5.11 景深

- 相机表不带 `focusDist`、`fstop` 两列表示不做景深，镜头孔径按 0。
- 带这两列时，镜头孔径的直径 = `sensorHeight` ÷ (2 × tan(`fovY` ÷ 2)) ÷ `fstop`，单位米；`fovY` 用弧度。式子的前半段 `sensorHeight` ÷ (2 × tan(`fovY` ÷ 2)) 是焦距。

### 5.12 节点图怎么求值

- 每个节点的数学照 Cycles（Blender 5.2.3）的同名节点；每个着色点各算一遍。连线两头类型不同时照 Cycles 连线时插的转换：浮点到颜色或向量是三个分量都取它，颜色到浮点取亮度（Rec.709 的亮度系数），向量到浮点取三个分量的平均，颜色和向量互换不动。
- 接到参数上的值照 Cycles 的 BSDF 读输入时的夹取：`metallic`、`roughness`、`anisotropic`、`transmissionWeight`、`subsurfaceWeight` 夹到 `[0, 1]`，`baseColor`、`color`、`specularTint`、`subsurfaceRadius` 不小于 0（`subsurfaceRadius × subsurfaceScale` 负值夹到 0），`specularIorLevel` 不小于 0，`ior` 与 `subsurfaceIor` 下限 `1e-5`（BSSRDF 内部夹到 `[1.01, 3.8]`），`subsurfaceAnisotropy` 夹到 `[-1, 1]`（BSSRDF 内部再按方法夹到 `[-0.99, 0.99]` 或 `[-0.99, 0.9]`），`anisotropicRotation` 不夹；`normal` 单位化，长度为 0 时取原来的着色法线；`tangent` 原样交给闭包（Cycles 不单位化它，求值时与法线叉乘取正交基）。
- `params` 与节点图里的 `specularIorLevel`、`anisotropic`、`anisotropicRotation`、`tangent` 照 Cycles（kernel/svm/closure.h 原理化分支）进金属与电介质高光：高光等级调电介质高光的 F0 与等效折射率；`anisotropic` 大于 0 时两个方向的粗糙度按 √(1 − 0.9 × anisotropic) 拉开，切线先绕法线转 `anisotropicRotation` 圈。`ior`、`transmissionWeight`、`thinWall`、`specularTint` 及独立 `glass`/`refraction` 闭包照 Cycles v5.2.3（`kernel/svm/closure.h`、`kernel/closure/bsdf_microfacet.h`）求值：实体玻璃与折射按 `SD_BACKFACING ? 1/ior : ior` 倒数，多重散射走四表能量补偿，薄壁透射走 OpenPBR 解析和与光滑透明阴影衰减。`subsurfaceWeight`、`subsurfaceRadius`、`subsurfaceScale`、`subsurfaceIor`、`subsurfaceAnisotropy`、`subsurfaceMethod`、`thinWall` 及独立 `subsurface_scattering`/`translucent` 闭包照 Cycles v5.2.3（`kernel/closure/bssrdf.h`、`kernel/integrator/subsurface*.h`、`kernel/closure/bsdf_diffuse.h`）求值：实体次表面支持 `random_walk`、`random_walk_skin`（含 Van de Hulst / Chiang 映射与 Dwivedi 双向引导）与 `burley`（Christensen-Burley 三轴 MIS 磁盘投影），薄壁次表面与独立 `translucent` 走背面余弦透射并按漫反射光路归属（`diffuseDirect`/`diffuseIndirect`）。
- 独立 `emission`、`transparent` 与 `closure: "graph"` 闭包组合树照 Cycles v5.2.3（`kernel/svm/closure.h`、`kernel/closure/bsdf_transparent.h`、`kernel/integrator/shade_background.h`）求值：`emission` 辐射亮度取 `max(color, 0) × max(strength, 0)`；`transparent_bsdf` 沿原方向透射、不消耗漫反射/光泽/透射弹射计数（独立受透明弹射上限约束）并按 RGB 权重衰减阴影射线；`add_closure` 原样线性叠加两侧权重不做归一化或截断，`mix_closure` 系数夹取至 `[0, 1]` 后按 `(1 − t, t)` 线性分配；当 `world.visibleToCamera` 为 `false` 且光线穿透透明表面后逃逸到背景时，保留前景累计辐射亮度并将透明通道记为 `clamp(1 − avg(throughput), 0, 1)`。
- 物体坐标是着色点在它所属实例的物体空间里的位置：用这一帧这个实例的矩阵的逆变换。
- 凹凸要的屏幕空间偏导照 Cycles：用每个像素在着色点处的足迹宽度沿几何法线的两个切向量取。

### 5.13 变形网格

- 网格带 `deform` 表就是逐帧变形：拓扑不变（三角形、下标、材质照几何文件，不随帧变），变的是顶点。第 k 帧第 i 行是几何文件里这个网格第 i 个顶点（`POSITION` 的第 i 项）在 `{ frame: k, sub: 0 }` 这一时刻的位置与每角法线，网格自己的坐标；读入方画第 k 帧用这一行，不用几何文件里的位置与法线（几何文件里那一份只用它的下标）。
- 摆放照旧：实例的矩阵作用在这一帧变形之后的顶点上（5.1、5.4）。几个实例共用一个变形的网格时，它们一起变形。
- 变形是导出时求好的值（SP1：几何文件里没有蒙皮、动画、变形目标）：骨骼、形状键、修改器这些由导出器在每一帧求成顶点，读入方不算。
- 和 `dynamic[]` 不是一回事：`dynamic[]` 是每一帧都重建、拓扑会变的网格（例如粒子面片），写法还待定（第 6 节）；拓扑不变的变形写在网格的 `deform` 里。

### 5.14 卡通闭包怎么求值

- 卡通（`toon`）材质有两张脸。外观脸：相机射线，以及从相机出发、路上没有漫反射（光泽反射、透射、介质里的散射都不算漫反射）、不超过 3 次弹射的射线打到它时看到的样子，颜色按下面的式子由参数直接给，不随灯的亮度变。代理脸：别的射线（漫反射与经过漫反射之后的射线、阴影射线）打到它时，它是漫反射率为 `proxyAlbedo` 的朗伯表面，照常给别的物体投影、溢色、遮蔽，也照常被灯照亮。两张脸都挡阴影射线。
- 主光：标了 `toonRole: "key"` 的那盏灯；没有就是第一盏没标 `none` 的平行光；再没有就是这一帧功率（`watts`）最大的没标 `none` 的本地灯，一样大取在 `lights[]` 里靠前的。主光只给方向与可见性：L 是着色点指向灯的单位向量（平行光取 `dir`，点光与矩形面光取灯的中心），可见性 `att` 是着色点到灯（平行光沿 `dir` 不设上限，别的到灯的中心为止）的阴影射线透过的份额（三个分量的平均，`transparent` 面按它的 `color` 透过一部分），在 0 到 1 之间；矩形面光照不到它背面的点，灯光链接（`link`）不含这个实体时也算照不到（`att` 为 0）。包里没有能当主光的灯时，L 取世界坐标里 `(0.3, 0.8, 0.5)` 的单位向量、`att` 取 1。
- 外观脸的颜色（N 是着色法线，V 指向来路，clamp、mix、smoothstep 照着色语言的定义，羽化取 `max(feather, 0.015)`）：
  - `hl = 0.5 × (N · L) + 0.5`，`hlS = hl × mix(1 − shadowDepth, 1, att)`
  - `m1 = max(clamp((step1 − hlS) ÷ feather1 + 0.5, 0, 1), castShade × (1 − att))`，`m2 = clamp((step2 − hl) ÷ feather2 + 0.5, 0, 1)`
  - `c = mix(baseColor, mix(S1, S2, m2), m1)`；`S1`、`S2` 是照 toon.js 换算过的两档暗面色：直接写了的 `shade1Color`、`shade2Color` 逐个分量乘 `baseColor ÷ max(baseColor, 1e-4)`（`baseColor` 这个分量不小于 1e-4 时就是写的值，是 0 时是 0），没写的 `shade2Color` 是 3.5 的默认值
  - 背光侧边缘光：`rp = (1 − clamp(N · V, 0, 1))` 的 `2^(3 × (1 − rimPower))` 次方，`t = rimInside + rimDirK × clamp(hl, 0, 1)`，`ap = smoothstep(t − 0.012, t + 0.012, rp) × rimAmt`，`c = mix(c, rimColor × mix(1, lr, 0.35), clamp(ap, 0, 1))`，其中 `lr = clamp(lum(baseColor) ÷ max(lum(baseColor), 1e-4), 0, 1.4)`，lum 取 Rec.709 的亮度系数
  - 外观脸朝来路发出的辐亮度是 `c` 加上 `emissionColor × emissionStrength`。
- 这组式子就是 `engine/shade/toon.js` 着色器里的三档分档与背光侧边缘光，少了它按屏幕导数（`fwidth`）加宽羽化的两项与边缘噪声：读入方每个样本各算一遍，像素里平均就是抗锯齿。toon.js 的受光侧边缘光、下方补光、天空冷光在这里没有（它们在 toon.js 里默认是 0）。
- `indirectGain` 大于 0 时，外观脸另外收在别处散射过来的光：辐亮度加上 `proxyAlbedo × indirectGain` 乘余弦加权平均的入射辐亮度，入射辐亮度里不算直接从灯、天空、自发光表面与发光介质来的那一部分（那一部分由分档的颜色代替；穿过 `transparent` 面、进出只有体积的边界不算散射，之后直接看到的也不算），只算在别的表面上或介质里至少散射过一次的。0 时外观脸只有分档的颜色。
- 写实与卡通在同一帧里的互动由此成立：写实的物体挡住主光时卡通的那一处落进暗面；卡通的代理脸给写实的物体投影、溢色、遮蔽；光滑的写实表面（镜面、清漆、玻璃）里映出的是卡通的外观脸。描边要的三层（`objectId`、`depth`、`normal`，输出通道契约）只看几何，卡通与写实材质写法相同。

## 6. 待定

| 项 | 现在怎么写 | 等什么 |
|---|---|---|
| 每帧状态表的行和时间键的对应，`frames.count`，`reads[].frame`、`tables.frameInstances[].frame`、`normalProbes[].frame` | 第 k 行是 `{ frame: k, sub: 0 }` 的状态；`sub` 不是 0 的时刻另加行，写在子帧状态表 `frames.shutter` 里（3.8、5.2），没写的时刻在夹住它的两行之间插值 | 已定：另加行 |
| 功率换算之后两个帧源的亮度差 | 留空 | `待探针：同一盏矩形面光、同一个功率下核心帧源和 Cycles 的画面亮度比` |
| `frames.materials` 的列 | 字段留着，列的词汇空着，形状也不定 | `待定：材质逐帧表的列` |
| `dynamic[].files` 的写法，动态网格用哪个材质、属于哪个实体，带 `dynamic` 的包 SP1 的文件集合怎么数 | 字段留着，写法空着 | `待定：动态网格的文件命名` |
| 场景包清单的文件名 | 【起草者补】`pack.json` | 集成负责人确认 |
| `id` 的写法 | 【起草者补】`pack:<名字>@<版本>`。锁文件不用它：锁文件按镜头的 `id` 记包哈希（LK 契约 3.3） | 集成负责人确认 |
| 二进制表的排法、有没有文件头 | 【起草者补】行主序，没有文件头。字节序和位宽照通用口径 | 集成负责人确认 |
| 每角法线怎么写进 GLB，一个网格几个图元，正面是哪一面 | 【起草者补】法线不同的角拆顶点；一个网格一个三角形图元；逆时针是正面。都是照 glTF 的习惯取的 | 导出器的工作条目确认 |
| `attrs` 的词汇 | 只收 `position`、`cornerNormal` | 新属性登记时加 |
| 一个实体能不能占实例表的多行 | 【起草者补】能；编号和名字一一对应（SP10） | 集成负责人确认 |
| `class` 怎么放 | 【起草者补】实例表是二进制的四列整数，放不下词，所以写成场景包清单里和 `names` 平行的数组 `instances.class`；同一个实体各行必须相同（SP15） | 集成负责人确认 |
| 叶子实体、装配体这两个词 | 【起草者补】本契约照实例表给了定义。每帧元数据契约里也定义了这两个词时，以那边为准 | 集成负责人确认 |
| SP3 和 SP7 的分工 | 【起草者补】SP3 管导出器标得对不对，SP7 管读入方照不照标记取反；SP7 只看标记，不看行列式，这样两条各有一个互不牵连的反例 | 集成负责人确认 |
| `surface` 闭包三个参数都必填，`params` 不得有登记表之外的键 | 【起草者补】 | 集成负责人确认 |
| 图案节点的字段和求值 | 【起草者补】登记表只收四个节点；`smoothstep` 和 `mix` 的算式是起草时定的。算式和例子对不上时以算式为准；例子里描棱线的材质已经照算式改成 `params` 放被遮处的暗色、`set` 放没被遮处的本色 | 已定：算式为准 |
| `bevel` 的 `out` 只能是 `normal`，值名的写法 | 【起草者补】 | 集成负责人确认 |
| 点光的 `size` | 【起草者补】点光不得带 `size`；有半径的点光现在写不出 | 集成负责人确认 |
| `sun` 在灯表里的那一行 | 【起草者补】`sun` 仍占一行，使灯表的第二维等于灯数；这一行的 `mat16` 和 `watts` 列写什么不定，读入方不读。`dir` 写在场景包清单里，所以 `sun` 的方向现在不能随帧变 | `待定：sun 在灯表里的那一行` |
| 没写 `group` 的灯名 | 【起草者补】这时组名就是灯名，所以灯名必须符合分灯组名的写法 | 集成负责人确认 |
| 灯的朝向、矩形面光的宽高方向 | 【起草者补】朝 −Z 发光，宽沿 X，高沿 Y | 导出器的工作条目确认 |
| 灯和相机的矩阵带缩放时尺寸怎么算 | 不定 | 导出器的工作条目 |
| 灯表有 `watts` 列时场景包清单里的 `watts` 写什么 | 不定；现在只规定渲染时取表里的值 | 集成负责人确认 |
| `world.color` 的单位，`world.visibleToCamera` 是 `false` 时相机直接看到的背景是什么 | 【起草者补】单位照 Cycles 的辐亮度口径。后一样已定，见 PS 契约 5.2：只算几何，什么都没打到的样本透明度和颜色都记 0 | 单位：集成负责人确认。后一样已定 |
| 正交相机的画面宽度 | `ortho` 收在值域里，但列登记表里没有放画面宽度的列，现在写不出完整的正交相机 | 集成负责人确认 |
| `sensorHeight` 放哪 | 【起草者补】放在 `camera` 里，不随帧变；什么时候必填立成了 SP16 | 集成负责人确认 |
| `fovY` 的单位 | 照通用口径是弧度。每帧元数据里的 `fovYDeg` 是度，读入方交元数据时要换算 | 集成负责人确认 |
| `source` 的三个字段 | 照从 Blender 导出的情形写，三个都必填；`sha256` 有两种读法（源场景文件的哈希，或包自己的哈希），取前一种，因为场景包清单没法装下包含它自己的哈希。引擎自己生成的包这三个字段怎么写不定 | 集成负责人确认 |
| 包哈希的算法，`pack.json` 的规范写法（键的次序、数的写法、缩进） | 【起草者补】算法见 5.7；规范写法不定，只要求写出方是确定的 | `pack.json` 规范写法：导出器的工作条目 |
| 引擎自己生成的包和导出的包「逐帧一致」比什么、容差多少 | 不定，本契约没有为它立条文 | 集成负责人确认 |
| SP1 的查法 | 【起草者补】用「文件集合正好等于场景包清单引用到的」和「几何文件里没有蒙皮、动画、变形目标」来判；引用只数 3.3、3.4、3.8 登记过的 `file` 字段 | 集成负责人确认 |
| SP5 和 SP17 的分工 | 【起草者补】`loads` 至少有 1 项的核对记录里，登记表之外的节点名只归 SP17，SP5 不判；`loads` 没出现或是空数组时照旧归 SP5；这样读入方照规矩报错的记录能当正例，两条各有互不牵连的反例。选错了要改 SP5、SP17 的「怎么查」和 3.11 开头那一段 | 集成负责人确认 |
| SP18 里的实例数 | 【起草者补】取场景包清单 `instances.shape` 的第一个数，不取 `tables.instances` 的项数；两者对不上归 SP8 | 集成负责人确认 |
| 例子里的 `source.sha256`、`digest`、包哈希，以及 `geometry.glb` 和 `pack.json` 的字节数 | 为了让例子成形填的示意值，不是从真文件算出来的 | 导出器导出第一个包之后换成真值 |
| SP17、SP6 报错和比对用到的别的契约 | 错误码 `contract.unknown-node` 已经在错误码表里（ER 契约）；包哈希在锁文件里记在 `sources.core.scenePacks`，键是镜头的 `id`（LK 契约 3.3），`roundTrip.locked` 抄的是那里的值 | 锁文件里的这个字段按倾向定，合作者不同意时再改（LK 契约第 6 节） |
| 节点图的节点词汇 | 【起草者补】契约不列节点表：节点类型、选项和输入的名字照 Cycles 与 Blender 改写（3.5「节点图」），哪些能用以读入方的能力表为准，用不了的照错误码报错。节点图和图案节点并存：没有 `graph` 的包照旧走图案节点，两者不得同时出现 | 集成负责人确认 |
| SP4 对读入方的那一半 | `reads[]` 是测试工具自己读表文件，SP4 判的是包这一半。「读入方只从表里读每帧状态、不拿前一帧的结果去改后一帧读到的值」现在只有声明，没有判定：读入方读到的那一行没有口子交出来，交出来的也只是它自己的说法。读入方跨帧带了状态，画面会跟着读的次序变；哈希档的帧源同一帧单独渲、乱序渲、顺序渲、重复渲逐位相同由 F 契约的 F4 判，能在那里红，别的档没有这一层 | `待定：从读入方之外量它读到的每帧状态` |
| 靠读入方自己的说法的条文 | SP7 比的 `normalProbes[].used` 是读入方自己报的「我用的几何法线」：读入方把取反改坏、报的方向却没变，这条不会红。`raw` 和实例表第四列是测试工具量的，所以这条不算只有声明，但关键的一半还没有独立的量法。SP6 的后一半拿 `roundTrip.locked`（从锁文件里抄的）对测试工具量的 `before`，查的是锁里记得对不对，也不算只有声明。只读场景包清单自己的各条（SP2 的 `units`、SP5、SP8 的形状、SP11 到 SP16）判的是交上来的清单本身 | `待定：从渲出的画面上量读入方用的几何法线朝向`；定了以后 `used` 改成 `量的` |

## 7. 变更记录

| 日期 | 改了哪条 | 为什么 |
|---|---|---|
| 2026-11-18 | 全部 | 首稿 |
| 2026-11-18 | 第 1、2 节，3.4 到 3.8、3.11，SP8、SP10，新增 SP14、SP15、SP16，5.1、5.4、5.5、5.8、5.9，新增 5.11，第 6 节 | 照红队和跨契约一致性复核的处理结果改 |
| 2026-11-19 | 3.5、3.6、3.11，SP1、SP3、SP5、SP7、SP8、SP12、SP15，新增 SP17、SP18，5.4、5.6，第 6 节；例子 `part.json`、`check-part.json`、`head.json`、`check-head.json` 里描棱线的材质对调了 `params` 和 `set` 里的底色和粗糙度 | 给每条不变量写判定函数时暴露的毛病：一条只管一件事，判不了的情形写明归哪一条，例子照 5.6 的算式改 |
| 2026-11-19 | 3.11 加「来历」一栏；第 6 节加一行。不变量和判定函数没动 | 核对记录的字段没写来历，看不出哪条靠的是被测方自己的说法 |
| 2026-11-19 | 5.9 第一条加一句；3.11 `roundTrip.locked` 的来历；第 6 节两行。不变量和判定函数没动 | 实体编号从哪来只在帧源接口契约一处定，这里引用；从锁文件里直接抄的值算自报；背景对相机不可见时画面是什么、未知节点的错误码都已经定了，待定行过期 |
| 2026-11-19 | 第 6 节「SP17、SP6 报错和比对用到的别的契约」一行。不变量和判定函数没动 | 这一行还写着锁文件里记包哈希的字段名不定，锁文件契约已经有这个字段，改成引用它 |
| 2026-11-19 | 3.11 开头一句、`reads[]` 的说明、`loads[].code` 的值域；SP4 的「怎么查」；5.8 加一条、改一条；第 6 节加一行；场景包核对记录的结构定义里 `code` 改成引用错误码表契约的结构定义。SP4 的条文和判定函数没动 | `reads[]` 没写是谁读的：是测试工具自己读文件，所以 SP4 对读入方的那一半其实没判，登记成只有声明；错误码的写法只在错误码表契约定一处，这里原来另写了一条正则，数字开头的段放不过、连字符结尾的段放得过 |
| 2026-11-19 | 3.4 `names` 和 3.6 `link` 的值域，SP12 的「怎么查」，新加 SP19，第 6 节「`id` 的写法」「包哈希的算法」两行 | 实体名是跨帧源对编号的钥匙，原来写法不对的名字在场景包这一层放得过去，要到帧源的实体清单才被拒；写法不对的链接项归新条，SP12 只判写对了的项。两行待定等的锁文件契约早已写完，它按镜头的 `id` 记包哈希，不用包的 `id` |
| 2026-11-19 | 3.11 `loads[].code` | 报了错却没带错误码时 `code` 不出现，不再强制必填，免得测试工具编一个码 |
| 2026-11-19 | SP10 的「怎么查」和判定函数，SP8 加反例 `SP8-observed-rows-extra.json`；16 个反例里描棱线的材质对调了 `params` 和 `set` 里的底色和粗糙度。SP10 的条文没动 | 解出来的实例表比 `names` 多一行时，多出来的行配不到名字，SP10 跟着 SP8 一起报；SP8「行数多了」那一支原来没有反例；反例里的材质原来还是 5.6 算式反过来的旧写法，和例子不一致 |
| 2026-11-27 | 3.5 参数登记表加可选的 `emissionColor`、`emissionStrength` 和表后一段；5.6 的 `mix` 写明数组参数逐项插值、没写的取缺省值；第 6 节「三种闭包用哪些参数」一行；结构定义 `params` 加这两个键；例子 `head.json` 的 `lens` 材质写上自发光。不变量、判定函数、格式标识没动，版本不升 | 表面要能自己发光（输出通道契约 5.11 的 `emission` 取它）；照契约写法约定第 6 节，加可选字段不算破坏，当天生效。负的强度、负的颜色分量是结构非法，由结构定义拒，没有对应的不变量 |
| 2026-12-01 | 3.5 加可选字段 `graph` 与「节点图」一段，新加 5.12，第 6 节加「节点图的节点词汇」一行；结构定义加 `graph`，`graph` 与 `pattern` 同时出现由结构定义拒；加例子 `graph.json`。不变量、判定函数、格式标识没动，版本不升 | 实际工程的材质靠节点连出来，四个图案节点写不下；加可选字段不算破坏，没有 `graph` 的包读法不变 |
| 2026-12-01 | 3.5「节点图」`type` 一行补一句：一个 Blender 节点按设置同步成不同的 Cycles 节点时写同步成的那种（Blender 的 Mix 按数据类型写三种）。只是写法的说明，结构定义、不变量、格式标识没动 | 新版 Mix 节点一个 Blender 节点对应三种 Cycles 节点，名字照哪个要写明 |
| 2026-12-02 | 3.5 参数登记表加可选的 `specularIorLevel`、`anisotropic`、`anisotropicRotation` 与表后一句（各向异性要节点图接 `tangent`）；「节点图」的 `outputs` 加 `tangent`；5.12 写明这几项的夹取与进闭包的方式；第 6 节「三种闭包用哪些参数」一行跟着改；结构定义 `params` 加这三个键、`graph.outputs` 加这三个键与 `tangent`。不变量、判定函数、格式标识没动，版本不升 | 实际工程的材质改了高光等级、开了各向异性；照契约写法约定第 6 节，加可选字段不算破坏，当天生效。不写这几项的包读法不变 |
| 2026-12-02 | 3.5 `closure` 枚举加 `glass`、`refraction`；参数登记表加 `ior`、`transmissionWeight`、`thinWall`、`specularTint`、`color`、`distribution`；`graph.outputs` 加 `ior`、`transmissionWeight`、`specularTint`、`color`；5.12 写明透射、薄壁与独立玻璃/折射闭包的夹取与求值口径；结构定义同步扩展。不变量、判定函数、格式标识没动，版本不升 | 补齐 Cycles Principled 透射/薄壁/IOR 与独立 Glass/Refraction BSDF；照契约写法约定第 6 节，加可选字段与新枚举值不算破坏，旧场景包读法不变 |
| 2026-12-02 | 3.5 `closure` 枚举加 `subsurface_scattering`、`translucent`；参数登记表加 `subsurfaceWeight`、`subsurfaceRadius`、`subsurfaceScale`、`subsurfaceIor`、`subsurfaceAnisotropy`、`subsurfaceMethod`；`graph.outputs` 加对应 5 项次表面输出；5.12 写明次表面散射、薄壁透光与独立闭包的夹取与求值口径；结构定义同步扩展。不变量、判定函数、格式标识没动，版本不升 | 补齐 Cycles Principled 次表面散射（Random Walk / Random Walk Skin / Christensen-Burley / Thin-Wall）与独立 Subsurface Scattering / Translucent 闭包；加可选字段与新枚举值不算破坏，旧场景包读法不变 |
| 2026-12-03 | 3.5 补齐 `emission` 与 `transparent` 参数登记，新增 `closure: "graph"` 闭包组合树；参数登记表加 `strength`；`graph.outputs` 加 `strength`、`surface` 并放开 `surface` 的 `emissionColor`、`emissionStrength`；5.12 补齐自发光、透明穿透、加法/混合闭包与透明底穿透背景的求值口径；结构定义与例子（`emission.json`、`transparent.json`、`closure-graph.json`）同步扩展。不变量、判定函数、格式标识没动，版本不升 | 补齐独立自发光与透明 BSDF、表面节点图自发光输出及 `add_closure`/`mix_closure` 任意闭包组合树；照契约写法约定第 6 节，新增可选字段与枚举值不算破坏，旧场景包读法不变 |
| 2026-12-03 | 3.1、3.6 新增可选 `world.env` 等距柱状环境贴图（`file`、`size`、`strength` 及 Y 向上右手系投影口径）；SP1 `fileRefs` 与 SP8 字节数校验纳入 `world.env.file`；结构定义与例子（`world-env.json`、`check-world-env.json`）同步扩展。不变量数目与格式标识不变，版本不升 | 支持连线/程序化或 HDRI 世界光离线烘焙为等距柱状线性 `.f32` 环境贴图并复用背景重要性采样；照契约写法约定第 6 节，新增可选字段不算破坏，旧场景包与现有正反例完全兼容 |
| 2026-12-04 | 2、3.1、3.3 新增网格的可选字段 `deform`（逐帧变形：每一帧每个顶点的位置与每角法线），3.8 列登记表加 `position`、`cornerNormal` 与「各张表的形状」一行，新增 5.13；SP1 的「怎么查」把 `deform.file` 算进引用，SP8 的条文与「怎么查」把 `deform` 的形状算进去，5.4 `raw` 的算法补一句变形的网格取这一帧的顶点；结构定义与例子（`deform.json`、`check-deform.json`）、反例 `SP8-deform-wrong-count.json` 同步。不变量数目与格式标识不变，版本不升 | 网格逐帧变形（骨骼、形状键）要进场景包，运动模糊与 motion 层要跟着三角形的顶点走；拓扑不变的变形与 `dynamic[]`（拓扑会变、写法待定）分开写。照契约写法约定第 6 节，加可选字段不算破坏，不带 `deform` 的包读法不变 |
| 2026-12-04 | 3.5 参数登记表加 `toon` 闭包的 15 个参数（`shade1Color`、`shade2Color`、`step1`、`feather1`、`step2`、`feather2`、`shadowDepth`、`castShade`、`rimColor`、`rimAmt`、`rimPower`、`rimInside`、`rimDirK`、`indirectGain`、`proxyAlbedo`）与表后的写法，`graph`、`volume` 两行写明 `toon` 不得带；3.6 灯表加可选字段 `toonRole`；新加 5.14；第 6 节删掉「`toon` 闭包用哪些参数」一行；结构定义 `params` 加这 15 个键（`surface` 不收它们），`toon` 的条件分支，灯加 `toonRole`（至多一盏 `key`）；加例子 `toon.json`。不变量、判定函数、格式标识没动，版本不升 | 卡通材质与写实材质要在同一帧里互相投影、反射、溢色；`toon` 枚举早就收着，只差参数登记。照契约写法约定第 6 节，加可选字段不算破坏，不写这几项的包读法不变 |
| 2026-12-06 | 3.2 加可选字段 `integrator`，新加 3.12：两项关焦散 `causticsReflective`、`causticsRefractive` | 帧源要能照 Cycles 关反射焦散、关折射焦散（第 7 级运动镜头的参考是关着焦散渲的）；加可选字段不算破坏，不写 `integrator` 的包读法不变 |
| 2026-12-07 | 第 2 节加「子帧状态表」；3.1、3.8 加可选字段 `frames.shutter`（`offsets` 与 `instances`、`camera` 两张表）、`Table.shape` 放到 4 维、列登记表与「各张表的形状」跟着加；3.11 `tables.frameInstances` 可以抽子帧行、`reads[].table` 加两个值；SP1 的「怎么查」、SP3 与 SP8 的条文把子帧状态表算进去，SP8 加反例 `SP8-shutter-wrong-count.json`；新加 SP20 与两个反例；5.2 加两条；第 6 节第一行定成另加行。结构定义、判定函数与例子（`shutter.json`、`check-shutter.json`）同步。格式标识不变，版本不升 | 快门里带加速度的运动和变焦，只在整帧之间插值对不上 Cycles 在快门里求的那几刻；加可选字段不算破坏，不带 `frames.shutter` 的包读法不变 |
| 2026-12-07 | 3.6 `world` 加可选字段 `group` 与表后一段（哪些贡献算世界的分灯组）；结构定义 `world` 加 `group`；例子 `world-env.json`、`check-world-env.json` 写上 `group`。不变量、判定函数、格式标识没动，版本不升 | 帧源要能直接交出世界这一组的分灯组层（场景里有自发光物体时拿颜色减各灯组派生不出来）；加可选字段不算破坏，不写 `group` 的包读法不变 |
| 2026-12-08 | 3.6 灯表加可选字段 `angle`（平行光的张角，弧度），5.5 加一条口径；结构定义的灯加 `angle`（别的类型的灯带它由结构定义拒）；例子 `head.json`、`check-head.json` 的平行光写上 `angle`；5.5 同时写明小于 1e-6 弧度的张角按 0 读。不变量、判定函数、格式标识没动，版本不升 | 包里没有张角时读入方只能取默认值，源场景改过张角的平行光影子软硬对不上 Cycles（总能量一致，直射两层逐像素的分布不一致）；加可选字段不算破坏，不写 `angle` 的包读法不变 |
