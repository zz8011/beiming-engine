# Blender 帧源

业务契约：[帧源接口](../../kernel/contracts/source/CONTRACT.md)、[场景包](../../kernel/contracts/scene-pack/CONTRACT.md)、[输出通道](../../kernel/contracts/passes/CONTRACT.md)、[目录归属](../../kernel/contracts/ownership/CONTRACT.md)。

## 两种作者模式

`host.mjs` 的 `startSource` 起常驻后台 Blender，交回 `caps`、`open`、`stop`。`caps.mjs` 声明能力；`planOpen`、`planRender` 不碰 Blender。`worker.py` 按行收 JSON，搭场景、渲各层、量元数据。

### `build-script`：镜头搭场景

不接卡、资产、叠加层。入口的 `build(ctx)` 设好透视相机，返回 `entities`。原有镜头不用改；也可用 `ctx.runtime`（同目录 `runtime.py`），额外交两个可选钩子：

```python
rt = ctx.runtime
line = rt.Timeline(ctx.fps, ctx.frames).segment('turn', 0, ctx.frames)
pins = rt.principled_indices(bsdf)
rt.set_socket(bsdf, pins['base_color'], (0.4, 0.5, 0.7, 1), 'RGBA')

def state(f):
    u = rt.trapezoid_profile(line.progress('turn', f), 0.25)
    return {'objects': {body: {'rotation_euler': (0, 0, 6.283185307 * u)}},
            'sockets': {(bsdf, pins['roughness'], 'VALUE'): 0.2 + 0.3 * u}}

return {'entities': [{'name': 'body', 'class': 'part', 'objects': [body]}],
        'state': state, 'meta': lambda f: {'readings': {'seconds': float(line.frame_to_seconds(f))}}}
```

- **时间**：`Timeline` 保留有理帧率；`segment(name,start,duration)` 是左闭右开段，`mark(name,frame)` 是一帧的标记。`span` 取两端，`frame_of` 取起点，`after(ref,duration=0)` 从终点偏移。`progress` 首帧 0、末帧 1（单帧取 1），段外夹紧。另有 `smoothstep`、`ease_in_out`。`export_events(film_id)` 将各起点导成排序的 `events/0.1` 表（时间线以全片第 0 帧为原点时直接用）。
- **状态**：`state(f)` 不读上一帧、不改场景，每次交齐同一组通道的绝对值，须能算第 −1 帧与镜头末尾的后一帧。每镜头一个 `StateKernel(state)`；`write_state_keys(scene,f,kernel)` 只求 `f−1, f, f+1`，替换受管曲线，停到 `f`。物体用 Blender 局部 `location`、`rotation_euler`／`rotation_quaternion`、`scale` 或行优先 4×4 TRS `matrix`；可见性用 `hide_render`、`hide_viewport`。`to_blender`、`to_beiming` 给位置换轴。
- **材质**：`principled_indices(node)` 从实际节点的 RNA 标识和类型生成常用插口序号表，不依赖界面语言。`socket_in/out(node,idx,expected_type)`、`set_socket`、`link_sockets(tree,src,i,dst,j)` 遇到越界或错类型报 `ValueError`。
- **元数据**：`meta(f)` 只交 `texts: [{id?, text, bbox2d}]`（基准画幅像素）、`anchors: {'实体#锚点': [x,y,z]}`（北冥 Y-up 世界坐标）、`readings: {名称: 有限数}`，也可交 `MetaCollector`，用 `add_anchor(key,pos,blender=True)` 自动换轴。worker 按画幅缩放文字框，用实测相机投影锚点。`texts` 空时为 `null`。`origin.shot` 按帧标记 `entities.*.anchors`、`texts`、`readings`。

### `cards-data`：固定脚本装载

镜头不写代码。通过 `startSource({ cards })` 提供卡目录，才声明这个模式。node 检查输入、解参数和卡的次序，数据卡在求值核里跑；`loader.py` 与 `assets.py` 在 Blender 里完成其余步骤：

1. `assets`：载入镜头资产；别名是装配体，零件名为 `<别名>.<零件名>`。全片资产到卡调 `ctx.assets.load` 才载，零件不进实体表。
2. `tracks`：按书写顺序求数据轨道，目前只写 `tracks.camera`。相机样条的 `look` 写实体名时，先量逐帧世界包围盒，相机朝盒中心看。
3. `create`：按 `ports.order` 建卡；叠加层实例排在镜头自己的卡之后。
4. `collect`：选相机（轨道 → 相机类卡 → 宿主备的原点相机，朝 −Z，竖直视场角 40 度），汇总实体并标角色。
5. `state`：出第 f 帧现算相邻三个整帧的轨道，`blender.state-keys` 写键，`blender.cycles` 定渲染器、降噪器与快门起点。草稿低采样加降噪，终稿取 `tiers.final.samples`。
6. `meta`：量元数据并进卡读数。装载次序、相机来历、卡实例与合并后的名字记在 `ext["blender.load"]`。

检查次序见帧源接口 5.14：模式不支持报 `contract.unsupported-mode`，缺锁报 `env.lock-required`，卡、资产或轨道不合报 `contract.unsupported-input`。

## 场景包导出：材质

`session.exportScenePack` 写 `scene-pack/0.1`（`export_pack.py`）。每个材质的表面必须直接接原理化 BSDF，它的输入按下面的次序写：

- **都是常数**：写进 `params`，和以前一样。
- **「倒角加勾线」固定链**（倒角 → 法线，AO → 平滑阶梯 → MixRGB／线性映射 → 底色、金属度、粗糙度）：照旧写成图案节点 `pattern`。已有的场景包逐字节不变。
- **别的接法**：整棵树写成节点图 `graph`（场景包契约 3.5「节点图」，`node_graph.py`），不再写 `pattern`；两样不同时出现。被节点接走的参数在 `params` 里仍写插口上留着的常数（契约的必填项）。

写 `graph` 只认核心的节点能力表 `../core/node-caps.json`：节点类型、选项取值、输出口都照表里的名字写（新版 Mix 按数据类型写成 `mix_float`、`mix_vector`、`mix_color`，对得上表里的 `blenderDataType`；插口标识的类型后缀去掉），每个输入写全（接了线写连线，没接线写插口上的常数，颜色只写 RGB）。转接点折叠掉；节点组（含嵌套）展开，节点名写成 `组节点名/节点名`；静音节点照 Blender 的直通规则接到它直通的那个输入上，没有直通的输入就报错；直通的输入或转接点悬空时，下游当自己没接线；停用的插口（例如 Mix 换了数据类型后别的那几组）上留着的连线照 Cycles 跳过，停用却是能力表要的输入照样写插口上的常数；没连到原理化 BSDF 的节点不写。

写出的图要和 Cycles 对同一棵树渲出的一样，以实渲对照为准（`cycles_parity.py`，见下面「测试」）。几何的写法不因节点图改变（网格照旧把实例缩放的立方根 s 乘进顶点，共用网格照旧共用），差别都在节点图里补（补的节点 `id` 带 `#`）：

- **物体坐标**：核心取到的物体坐标是 s 倍、换成 Y 朝上的 Blender 物体坐标。纹理坐标节点后面补一个 Mapping（`<id>#blender-axes`）：缩放 1/s，绕 X 转 90 度换回 Blender 的轴。同一个材质用在 s 不同的网格上时，一个 Mapping 补不回去，报不支持。
- **类型转换**：Blender 展开节点组、删掉转接点和静音节点时把下游直接接到源头的输出上，组接口、转接点、静音节点的插口类型不参与转换（颜色经浮点接口的组接到底色上，Cycles 仍是原来的颜色），只在下游真正的输入上从源头的类型换一次，核心也是这样换。常数照它所在插口的类型在导出时换好。
- **悬空的直通**：静音节点直通的输入或转接点没接线时，下游当作自己没接线；下游是噪声的向量输入时 Blender 取生成坐标，报不支持。
- **纹理节点自带的映射**：噪声、波纹、Voronoi 的 `texture_mapping`（平移、旋转、缩放）照 Cycles 先变换坐标：不是默认值时在坐标输入前补一个 Mapping（`<id>#texture-mapping`，VECTOR 类型不平移）；TEXTURE、NORMAL 类型与轴向重映射报不支持。最小最大值的裁剪 Cycles 同步时不读，这里也不管。
- **法线与切线的坐标系**：倒角、凹凸、几何节点的 Normal 算出的法线在核心里已经是北冥的世界坐标，只许接原理化 BSDF 的 Normal 与能力表里标了 `worldNormal` 的输入（层权重的 Normal），接到别处报不支持；切线节点（`ShaderNodeTangent` 径向）算出的切线也在北冥的世界坐标里，只许接原理化 BSDF 的 Tangent，接到别处（含 Normal 与层权重）报不支持；常数或其他 Blender 轴上的向量接到 Normal 或 Tangent 时换到 Y 朝上（常数直接换好写成一个乘 1 的向量数学节点，连线补一个绕 X 转 -90 度的 Mapping）。层权重的 Normal 没接线时 Cycles 取着色法线，导出器补一个几何节点（`Shading Normal#geometry`）接上。
- **高光等级、各向异性与默认切线**：`Specular IOR Level`（≥ 0，默认 0.5 精确比较）、`Anisotropic`（[0, 1]，默认 0）、`Anisotropic Rotation`（[0, 1]，默认 0）非默认常数写进 `params`，接线写进 `graph.outputs`。各向异性起作用（`Anisotropic` 接线或常数 ≥ 单精度 `1e-5`）时整棵树写为 `graph` 并必接 `graph.outputs.tangent`（未接线时照 Cycles 5.2.3 补径向 Z 默认切线 `Default Tangent#tangent`），生成坐标由 `Generated#texco` → `Generated#blender-axes` → `Generated#texspace` 按网格 `texspace_location`/`texspace_size` 在单精度里算出（`size = 0.5 / texspace_size`，0 分量保持 0；`loc = texspace_location * size - 0.5`），用到切线即视为用了物体坐标；各向异性不起作用时三个输入的值和连线全忽略、不报错。同一材质落在纹理空间不同的网格上、物体带修改器或形状键、网格设了 `texco_mesh`，或切线节点选了 `UV_MAP`，都报 `contract.unsupported-input`。

导出时就报错、不悄悄跳过：表里没有的节点类型报 `contract.unknown-node`；登记为不支持的节点、选项取值（含切线节点的 `UV_MAP`）、输出口，表外的输入接了线（含凹凸、倒角、AO 的 Normal 输入），能力表里写了 `constantOnly` 的输入接了线（凹凸的 Filter Width），噪声、波纹、Voronoi 的向量输入没接线（Blender 这时取生成坐标），物体坐标取了别的物体，切线生成坐标遇到修改器、形状键、`texco_mesh` 或纹理空间不一致，Principled 上表外的输入或自发光接了节点，静音或无效的连线，连线成环（含只有转接点的环），浮点、颜色、向量以外类型的插口，超过能力表 `limits` 的节点数或连线链长度，自发光材质又用了物体坐标（含用到切线生成坐标），都报 `contract.unsupported-input`，信息里写材质名和节点名。编出的着色代码的大小上限（`wgslBytes`）导出时算不了，留给核心读入时报。

测试：`node-graph.test.mjs` 用假节点对象测映射与每种报错，不要 Blender；`export-graph.test.mjs` 在真 Blender 里建材质、导出、过契约校验，再用编好的核心渲染程序 `pack-info` 读一遍，并核对共用网格的物体几何与实例矩阵不受节点图影响；同一个文件里的实渲对照跑 `cycles_parity.py`：每个情形程序化建一个场景，Cycles（处理器、96×96、64 采样）出漫反射颜色、降噪法线、光泽颜色、直接光泽与物体编号，导出场景包后核心出 `diffuseColor`、`denoiseNormal`、`glossyColor`、`glossyDirect`、`objectId`，比物体内部像素的逐像素平均差（高光等级、各向异性与径向切线每类另带改错包的负对照）。没有 Blender 时整个文件跳过；没有编好的核心渲染程序（`BEIMING_CORE_RENDER` 或 `chassis/build.mjs` 编好的那份）时，`pack-info` 那一步和实渲对照跳过并写明原因。

实渲对照量出的、在核心一侧的差（导出器补不了，门留了余量）：平涂材质上核心的漫反射颜色比 Cycles 低约 0.7%；凹凸的法线与 Cycles 的相关系数 0.99、幅度大约 1.1 倍（不缩放的对照也一样，是核心用光线锥估偏导）；接了常数法线时 Cycles 会把背离视线的法线拉回来、核心不拉，法线差约 0.04。

## 场景查询

`session.query(f, q)` 在局部整帧回答 `bbox3d`、`anchor`、`intersect`、`contact`、`belowGround`。`of: ['part.*']` 可检查装配，每次最多 50 项。见[量测细则](DETAILS.md)。

拼装用 `bake.mjs` 的 `bakeAssembly` 预先求解，`assembly.dsl` 在渲染时只应用矩阵。见[配方与烘焙接口](DETAILS.md#拼装烘焙)。

## 导出场景包

`export_pack.py` 把场景写成[场景包](../../kernel/contracts/scene-pack/CONTRACT.md)。写之前逐个物体查有没有自相交的面留下的翻面三角形，成块的就报错、不导出：

- **判据**：修改器算完之后，同一张面三角化出来的三角形里，法线与这张面的法线反向（点积小于 0）的算翻面的三角形。查的只是这个点积，不去验证三角形是否真的重合；平的面自相交才会有，凹面不会。
- **容差**：一个物体里翻面三角形的面积合计超过 1 mm²（`FOLDED_MAX_AREA`）才拦，面积照这个物体导出那一刻的实例矩阵量到世界尺度（非均匀缩放照实际的算；共用网格的每个实例各量一次；实例逐帧缩放的只看导出那一刻）。倒角在角上留下的碎片比它小，照常导出。
- **报错**写明物体名、几张面、多少平方毫米和修法：多半是倒角或内插把窄处的两条边挤到交叉，收小宽度；手工建的面沿交叉处切开，拆成几张不自相交的面。
- **为什么拦**：自相交的面三角化之后，翻面的三角形和同一张面里别的三角形叠在一起、朝向相反，光线打到哪一片由求交器在等距离时的取舍决定，渲染结果没有定义。实测（一个机甲头部的两块眼线板，正面各有一张这样的面，画面上约 1500 个像素）：其中 600 多个像素 Cycles 的处理器版渲成全黑，Cycles 的显卡版与核心帧源渲成被灯照亮。

快门里的子帧状态：`job.shutterStates` 为真且 Cycles 会渲运动模糊（场景的总开关与当前视图层的开关都开着）时，每一帧另在快门里几个时刻各求一次实例矩阵与相机，写进场景包契约 3.8 的 `frames.shutter`（偏移相对本帧）。时刻照 Cycles 在快门里求场景的那几个（快门打开、正中、关上），落在整帧上的不重复写；相机是渲这一帧的那一台（时间线标记切镜时子帧时刻的场景相机可能已经换了，Cycles 求快门里的视角用的仍是这一帧的）；渲染核心把整帧行与子帧行按时刻排在一起插值。卷帘快门、不平的快门曲线、物体或相机单独关了运动模糊或运动步数不是 1、快门超过一帧、快门长短在帧与帧之间有变化、导出的帧不连续（子帧时刻按源帧算，相邻两行要正好隔一帧）、快门一整帧从帧起点打开或在帧起点关上而那一端落上的相邻一帧换了相机（那一端只能取相邻整帧那一行，它是另一台相机的），报 `contract.unsupported-input`。没打开这一项或运动模糊关着（含只在视图层关着）时，导出结果与以前逐字节相同。帧源会话的 `session.exportScenePack` 不收这一项（会话按整帧摆姿态，卡与 `state(f)` 给的都是整帧，子帧时刻的状态没有来源），传了报 `contract.unsupported-option`。

## 资产与自检

支持 `kit-spec`、glTF、STL 和 `.blend` 资产。形状表和渲染前审计见[资产装载细则](DETAILS.md#资产装载)。

`node --test beiming/sources/blender/*.test.mjs` 测装载、运行库与实渲；`node --test beiming/cards/blender-cards.test.mjs` 测机制卡与 `s01`。没有 Blender 只跳过实渲；按 `BEIMING_BLENDER`、macOS 应用目录、`PATH` 找可执行文件。CI 的 `blender` 任务装锁定的 Blender 实跑这一目录的测试，没写原因、或原因不在 `tests/ci/blender-skips.mjs` 放行名单上的跳过都判失败；这里新加的跳过要写原因，与 Blender 无关、托管 Linux 上必然跳过的原因要登记进名单（见 [tests/ci/README.md](../../../tests/ci/README.md)）。
