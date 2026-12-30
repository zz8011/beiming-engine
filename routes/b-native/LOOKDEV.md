# B 路线 · 写实画面能用什么、怎么写

写实感主要靠五样：**带法线和粗糙度的贴图**、**实景环境图**、**一盏投影的太阳**、**景深**、**AgX 或 ACES 色调映射**。先加环境图和太阳投影，这两样最值：环境图给金属和阴暗面真实的颜色，影子让东西落在地上。下面的起手场景五样都带了。

- 写错属性名、挂错位置，多半**不报错，画面也不变**，`beiming film check` 查不出来。每加一样，和没加时各出一张对比。
- 长度单位是米，角度是弧度，帧号从 0 起。画面只能按帧号算，不用随机数和时钟。

## 写实起手

```sh
beiming new b my-film --title 我的片子
```

自己备六个素材放进 `films/my-film/assets/`（能商用的环境图、贴图、模型去 CC0 素材站找，例如 Poly Haven；每个素材的许可自己核对）：

| 文件 | 是什么 |
|---|---|
| `sky.exr` | 实景环境图（等距柱状全景，HDR）。挑阴天或不带太阳、不带刺眼大灯的；带的会在粗糙的表面和影子里糊出一块块亮斑，改用同一张的普通 `.jpg`（文件名跟着改）就没了，太阳本来就由 `DirectionalLight` 给 |
| `ground_diff.jpg`、`ground_nor.jpg`、`ground_rough.jpg` | 一套地面贴图：颜色、法线（OpenGL 方向）、粗糙度 |
| `subject.glb`、`back.glb` | 主体模型和一件背景道具。高 1 米左右、底部在原点最省事 |

在 `film.json` 里把 `native.images` 和 `native.models` 换成这两段，别的字段留着；再把 `aigc`、`credits` 和 `brief.md` 里的素材说明改成你实际用的：

```json
"images": [{ "to": "sky.exr", "from": "assets/sky.exr" }, { "to": "ground_diff.jpg", "from": "assets/ground_diff.jpg" },
  { "to": "ground_nor.jpg", "from": "assets/ground_nor.jpg" }, { "to": "ground_rough.jpg", "from": "assets/ground_rough.jpg" }],
"models": [{ "to": "subject.glb", "from": "assets/subject.glb" }, { "to": "back.glb", "from": "assets/back.glb" }]
```

`film.tsx` 整个换成下面这份（声音仍是模版的，片名照下面「片名」那段加回来）。import 一次引全了，后面的代码段直接贴就行：

```tsx
import { AbsoluteFill, Composition, FramePass, registerRoot, staticFile, useCurrentFrame } from 'beiming-r3d';
import { Canvas3D, Model, Instances, Fire, Grass, Cuboid, Sphere, Plane3d, AmbientOcclusion, ToneMapping, BevyComponent } from 'beiming-r3d/3d';
import { Camera3d } from 'beiming-r3d/camera';
import { LinearRgba, Srgba } from 'beiming-r3d/color';
import { AmbientLight, DirectionalLight, PointLight, SpotLight, RectLight, Environment, Atmosphere, SolariLighting, Pathtracer, Shadows } from 'beiming-r3d/light';
import { Mesh3d } from 'beiming-r3d/mesh';
import { StandardMaterial, ExtendedMaterial, ShaderExtension, Fog, VolumetricFog, FogVolume } from 'beiming-r3d/pbr';
import { Grade, Bloom, MotionBlur, DepthOfField, AntiAliasing, Fisheye, LensDistortion } from 'beiming-r3d/post_process';
import { Transform } from 'beiming-r3d/transform';
import film from './film.json';

const { width: W, height: H, fps, frameCount } = film.output;
const tile = { scale: [6, 6], angle: 0, translation: [0, 0] };   // 地面贴图横竖各铺几遍
// ↓ 顶层常量放这里

function Piece() {
  const f = useCurrentFrame(), k = f / (frameCount - 1);
  const eye = [1.5 - 0.4 * k, 0.95, 2.9 - 0.4 * k], at = [0, 0.45, 0];   // 缓慢推近
  const focus = Math.hypot(eye[0] - at[0], eye[1] - at[1], eye[2] - at[2]);
  return <AbsoluteFill>
    <Canvas3D>
      <Camera3d transform={Transform.fromXyz(...eye).lookingAt(at)} projection={{ Perspective: { fov: 34 * Math.PI / 180 } }}>
        <DepthOfField focal_distance={focus} aperture_f_stops={0.3} />
        {/* ↓ 挂在镜头上的放这里 */}
      </Camera3d>
      <Environment src={staticFile('sky.exr')} background intensity={1} />
      <DirectionalLight transform={Transform.fromXyz(-4, 2.5, 2).lookingAt([0, 0, 0])} color="#ffd2a0" illuminance={9000} shadow_maps_enabled />
      <Mesh3d name="ground" transform={Transform.fromXyz(0, -0.05, 0)}>
        <Cuboid args={[16, 0.1, 16]} />
        <StandardMaterial base_color_texture={staticFile('ground_diff.jpg')} normal_map_texture={staticFile('ground_nor.jpg')}
          metallic_roughness_texture={staticFile('ground_rough.jpg')} perceptual_roughness={1} uv_transform={tile} />
      </Mesh3d>
      <Model src={staticFile('subject.glb')} position={[0, 0, 0]} scale={1} />
      <Model src={staticFile('back.glb')} position={[-1.4, 0, -2.2]} rotation={[0, 0.5, 0]} />
      <ToneMapping mode="aces" />
      <Grade vignette={{ intensity: 0.3, radius: 0.6 }} />
      {/* ↓ 往场景里加东西放这里 */}
    </Canvas3D>
  </AbsoluteFill>;
}
registerRoot(() => <Composition id="film" component={Piece} width={W} height={H} fps={fps} durationInFrames={frameCount} />);
```

```sh
beiming b prepare films/my-film                 # 换了素材或改了清单都要重跑
beiming film stills films/my-film --frames 12   # 图在 films/my-film/out/<运行号>/stills/
```

## 按想要的效果找代码

没写放哪里的，都放在“往场景里加东西”那一行下面。

### 材质：金属、清漆、玻璃、透叶

一排五个球：抛光金属、车漆、清玻璃、蓝水晶、透光的叶片质感。

```tsx
{[
  <StandardMaterial base_color="#e0b060" metallic={1} perceptual_roughness={0.2} />,
  <StandardMaterial base_color="#a01818" perceptual_roughness={0.5} clearcoat={1} clearcoat_perceptual_roughness={0.03} />,
  <StandardMaterial base_color="#ffffff" specular_transmission={1} ior={1.5} thickness={0.3} perceptual_roughness={0.02} />,
  <StandardMaterial base_color="#ffffff" specular_transmission={1} ior={1.33} thickness={0.3} perceptual_roughness={0.02} attenuation_color="#30a0d0" attenuation_distance={0.2} />,
  <StandardMaterial base_color="#50a030" diffuse_transmission={0.8} thickness={0.05} double_sided />,
].map((mat, i) => <Mesh3d key={i} name={'ball' + i} position={[-0.8 + i * 0.4, 0.15, 0.8]}><Sphere radius={0.15} ico={32} />{mat}</Mesh3d>)}
```

- 金属要配环境图才像金属。`thickness` 是米，按物体大小给。`attenuation_color` 要和 `attenuation_distance` 一起写，单写没有变化。
- 屋里靠窗采光（只对下面两节的光线追踪有用）：`<Environment>` 加 `portals`，见“灯：天空照明”。
- 半透明（不折射）写 `base_color={Srgba.hex('#80c0ff').with_alpha(0.35)} alpha_mode="Blend"`。

### 材质：贴图

```tsx
<Mesh3d name="block" position={[0.8, 0.25, 0.3]} rotation={[0, -0.5, 0]}>
  <Cuboid args={[0.5, 0.5, 0.5]} />
  <StandardMaterial base_color_texture={staticFile('ground_diff.jpg')} normal_map_texture={staticFile('ground_nor.jpg')}
    metallic_roughness_texture={staticFile('ground_rough.jpg')} perceptual_roughness={1} />
</Mesh3d>
```

- 有粗糙度贴图时 `perceptual_roughness` 写 1：它和贴图相乘。
- 铺多遍用 `uv_transform`（见起手场景的 `tile`），直接写对象，别从 `color` 导入 `Affine2`。
- 方块六个面的贴图方向不一样：顶面和前后面的横向是宽（x），左右两个侧面（±x）是躺着的，横向成了高。铺砖这类有方向的贴图按面给 `uv_transform`，并出一张看。
- 自己给 `uvs` 的网格（`BufferMesh`）超出 0–1 时默认不重复，边上拉成条纹；要重复，贴图写成 `{ path: staticFile('ground_diff.jpg'), sampler: { wrap: 'repeat' } }`。
- 凹凸靠法线贴图，侧光下才明显。视差 `depth_map` 效果很细微，没有颜色贴图时完全没有。

### 湿地面、倒影

把地面调光滑，像刚下过雨，泛出一层天光：起手场景的地面材质里删掉 `metallic_roughness_texture`，`perceptual_roughness` 改成 `0.12`。

要映出场景里的物体，得开屏幕空间反射（下面这套出来是镜面地面）。四样缺一不可，少一样就没效果也不报错：`DepthPrepass`、`DeferredPrepass`、关掉 MSAA、全场材质改成 `Deferred`。

- 文件顶部加两行 `import { ScreenSpaceReflections } from 'beiming-r3d/bevy-own';`、`import { BevyResource } from 'beiming-r3d/3d';`
- 地面的 `<StandardMaterial … />` 换成下面这一行：

```tsx
<StandardMaterial base_color="#555555" metallic={1} perceptual_roughness={0.02} />
```

- “往场景里加东西”处加这一行，全场的材质（现成模型也算）一起改过来。只改地面的话，倒影是一团团黑：

```tsx
<BevyResource type="bevy_pbr::material::DefaultOpaqueRendererMethod" value="Deferred" />
```

- “挂在镜头上”处加：

```tsx
<AntiAliasing mode="none" />
<BevyComponent type="bevy_core_pipeline::prepass::DepthPrepass" value={{}} />
<BevyComponent type="bevy_core_pipeline::prepass::DeferredPrepass" value={{}} />
<ScreenSpaceReflections value={{ min_perceptual_roughness: { start: 0, end: 0.01 }, max_perceptual_roughness: { start: 0.55, end: 0.7 },
  thickness: 0.25, linear_steps: 32, linear_march_exponent: 1, edge_fadeout: { start: 0, end: 0.05 }, bisection_steps: 8, use_secant: true }} />
```

倒影靠近画面四边会淡出，远处发虚拉长；边缘也会因为关了 MSAA 变硬一些。

### 灯：夜景、点光、聚光、柔光板

把起手场景的 `<Environment>` 和 `<DirectionalLight>` 两行换成：

```tsx
<AmbientLight brightness={40} color="#8090c0" />
<PointLight transform={Transform.fromXyz(0.9, 1.0, 0.8)} color="#ff8a3c" intensity={80000} shadow_maps_enabled />
<SpotLight transform={Transform.fromXyz(-1.5, 3, 0.5).lookingAt([0, 0.3, 0])} color="#bcd4ff" intensity={600000} outer_angle={0.35} inner_angle={0.2} shadow_maps_enabled />
<RectLight transform={Transform.fromXyz(2.5, 1.2, -1).lookingAt([0, 0.4, 0])} color="#7fe0ff" intensity={60000} width={2} height={1} />
```

- 不写 `<AmbientLight>` 时引擎自带一盏白色环境光：全黑里金属会发橙发灰，有别的灯时暗部也被抬一点。夜景、天亮前这类要冷要黑的画面，第一步就写它（`brightness={0}` 是关掉）。
- `intensity` 是流明，几万到几百万都正常；太阳的 `illuminance` 是另一套单位。
- 影子默认**关**，开法是 `shadow_maps_enabled`。柔光板不投影。
- 只想补亮一小块，给点光、聚光、柔光板写 `range`（照到几米为止）。
- 太阳的影边想虚一点写 `soft_shadow_size={5}`，2 以下看不出。只有宽的东西虚得开（墙、柱子、整扇窗框）：3 米宽的一片写 10 很虚，2 米宽的写 5 看得出一点、写 10 反而又硬了；细枝、叶子、窗棂怎么写都是硬边，要它软，就把挡光那片的边剪成一排细齿。

### 影子：利一点、只投影不入画

太阳的影子发糊、锯齿明显，场景里加这一行。`distance` 是影子最远照到几米（越短越利，再远的东西没有影子），`firstCascade` 是最近那个主体离相机几米，`mapSize` 到 8192：

```tsx
<Shadows distance={24} firstCascade={5} mapSize={8192} />
```

画面边上漏进一条阳光，多半是影子范围没盖住挡光的东西，先把 `distance`、`firstCascade` 加大。

画面外的墙、屋顶、百叶要往画里投影子，物体写 `shadow="only"`：只投影，自己看不见。下面是起手场景里挡住一部分阳光的一面墙：

```tsx
<Mesh3d name="wall" shadow="only" position={[-2.4, 1.2, 1.2]} rotation={[0, 1.1, 0]}><Cuboid args={[1.2, 0.8, 0.05]} /><StandardMaterial /></Mesh3d>
```

想让一小根枝叶的影子掠过主体，用十来个压扁的球（`scale={[1, 0.25, 0.6]}`、`shadow="only"`）拼一根；放整棵树、整株蕨容易把主体整个遮黑。

反过来，不想让某个东西投影：`<Model shadow={false}>`、`<Instances shadow={false}>`、`<Mesh3d shadow={false}>`。

### 灯：摄影棚、接缝压暗

产品照用内置摄影棚，不要素材。换掉起手场景的 `<Environment>` 那行：

```tsx
<Environment room intensity={0.6} />
```

墙角、接地处要压暗，场景里加 `<AmbientOcclusion quality="ultra" thickness={0.5} />`（环境光占比大时才看得出）。

### 灯：天空照明

晴天户外不用素材：天空按太阳高度算出来，同时给场景和模型打光。把起手场景的 `<Environment>` 和 `<DirectionalLight>` 两行换成：

```tsx
<Atmosphere light />
<DirectionalLight transform={Transform.fromXyz(-4, 1.2, 2).lookingAt([0, 0, 0])} illuminance={20000} shadow_maps_enabled />
```

用环境图时：`rotation={1.57}` 把整张图连光带背景绕竖轴转（弧度）；`backgroundIntensity` 单独调背景亮度；`.hdr`、`.exr`、`.png`、`.jpg` 的全景图都能用。屋里靠一扇窗采光、又开了光线追踪时，给 `portals` 写上窗洞的四个角（按顺序，米，最多 8 个），噪点少很多；不开光线追踪它没有作用：

```tsx
<Environment src={staticFile('sky.exr')} background portals={[[[-0.3, 3, 0.3], [0.3, 3, 0.3], [0.3, 3, 1.1], [-0.3, 3, 1.1]]]} />
```

### 颜色反到旁边（全局光照）

“挂在镜头上”处加：

```tsx
<SolariLighting restir paths={16} bounces={3} />
<AntiAliasing mode="none" />
```

- 要关 MSAA。参数照抄，默认参数满屏噪点；照抄后暗处相邻帧仍有细噪点。
- 开了以后弱发光体会变黑，发光倍数要上千。
- 单抽一帧和整片里的同一帧不完全一样（它靠前面的帧攒光），看准了以小样为准。
- 一台相机中途跳到另一个机位（切镜），在那一帧写 `reset={f === 48}`，不然新镜头头几帧带着上一镜的光。其他参数全片写一样的，中途变会拒绝出图。

### 光线追踪

静物、近景、一束光慢慢走、要像真拍时用：影子、反光、颜色互相映照都是照实算的。放进 `Camera3d`，换掉 `SolariLighting`：

```tsx
<Pathtracer samples={256} />
<AntiAliasing mode="none" />
```

- `samples` 是每帧每像素走几轮光线，至少写 2；不写或写 1，视频里前几帧会攒在一起，动的东西拖影。1920×1080 的起手场景在 RTX 5090 上 64 约 0.15 秒一帧、颗粒明显，256 约 0.6 秒一帧。
- 全片每一帧都写着，中途挂上、摘掉会拒绝出图。
- 搭配不上的：胶片颗粒那类 `FramePass` 一加满屏噪点；`Bloom` 没有反应；`DepthOfField` 不虚；`<Instances>` 的 `at` 里各给 `color`，这些物体整个看不见（颜色写在材质上）。
- 发光面要乘到几万以上（`.mul(300000)`）才照得亮周围。
- 窗户采光配 `portals`（见“灯：天空照明”）。
- `samples` 上千、片子又长时，出片加 `--timeout <秒>`：默认只给渲染 120 + 2 × 帧数 秒，超了会中断。

### 雾和光柱

远处淡进雾色：

```tsx
<Fog color="#c89870" near={3} far={14} />
```

看得见的光束：配上面的夜景灯，加一团雾和一盏写了 `volumetric` 的聚光灯。

```tsx
<VolumetricFog />
<FogVolume position={[0, 2, 0]} scale={[10, 5, 8]} density={0.08} />
<SpotLight transform={Transform.fromXyz(-1.5, 3.5, -0.8).lookingAt([0, 0, 0.3])} color="#ffd9a0" intensity={1500000} outer_angle={0.3} inner_angle={0.2} shadow_maps_enabled volumetric />
```

`VolumetricFog` 的 `steps` 只在写了 `mode="march"` 时起作用。用太阳做体积光只得到一层灰蒙，光柱用聚光灯。

### 发光和辉光

颜色要超过白色才有光晕：乘一个倍数。只写 `emissive="#ff9a3c"` 没有光晕。加了辉光，`aces` 下实景背景会暗两成左右，在 `<ToneMapping>` 上写 `exposure={0.5}` 能补回来。

```tsx
<Bloom intensity={1} threshold={1} additive />
<Mesh3d name="lamp" position={[0.7, 0.1, 0.7]}><Sphere radius={0.08} ico={16} />
  <StandardMaterial base_color="#000000" emissive={LinearRgba.from(Srgba.hex('#ff9a3c')).mul(30)} />
</Mesh3d>
```

### 镜头：景深和运动模糊

景深在起手场景里了：`focal_distance` 是相机到清晰处的米数；`aperture_f_stops` 要 **0.1–0.5** 才看得出虚化，1.4 只有远景略虚（SDK 例子里的 1.4、2.8 按真实相机尺寸算，几米内的小东西几乎看不出）。`DepthOfField` 放在 `Camera3d` 里面。主体轮廓会有一圈淡晕。

相机 `projection` 里的 `near`、`far` 只认第一帧，逐帧改不起作用。抗锯齿默认开着，`<AntiAliasing mode="none" />`（或 `fxaa`、`smaa`、`steady`）写在场景里或 `Camera3d` 里都行。

镜头起步和停下都要缓：一格之内从不动到全速、或者从全速到不动，渲染程序会拒绝出图（`camera-lurch`）。要急停，留给切镜。

运动模糊让快动的东西拖影：

```tsx
<MotionBlur shutterAngle={1} samples={8} />
<Mesh3d name="flyer" position={[-2 + f * 0.2, 0.9, 0.3]}><Sphere radius={0.1} ico={16} /><StandardMaterial base_color="#3b7dd8" /></Mesh3d>
```

### 调色

色调映射决定整体影调：`aces` 对比强，`agx` 柔灰，不写是 `tony`，`none` 高光过曝。整体提亮压暗加 `exposure`，单位是档：0 不变，1 亮一倍，-1 暗一半，`exposure={-0.3}` 暗两成左右。只换 `mode` 改的是场景里的东西，实景背景不变；`exposure` 两样一起变。加了 `Bloom`，或在 `Grade` 上写了 `temperature`、`tint`、`saturation`、`exposure`、`shadows`、`midtones`、`highlights`，背景也跟着过色调映射（`aces` 下会暗一些，用 `exposure` 补）。改起手场景里那行：

```tsx
<ToneMapping mode="agx" />
```

冷暖、饱和、暗部、暗角、色差，全写在一个 `Grade` 上（一个场景只能有一个，写两个会拒绝出图；两个镜头各有自己的 `<Canvas3D>`、叠化时有几帧同时在场，也算一个场景），背景跟着一起变；只写 `vignette`、`aberration` 时影调不变。换掉起手场景里的 `Grade` 那行：

```tsx
<Grade temperature={0.12} saturation={1.2} shadows={{ lift: 0.02, gain: 0.8 }} vignette={{ intensity: 0.3, radius: 0.6 }} aberration={0.004} />
```

暗角 0.3 常用，0.7 很重。广角变形用 `<LensDistortion k1={0.25} />`，或鱼眼 `<Fisheye strength={1} fov={100} />`（开了鱼眼景深就没了）。

### 胶片颗粒

没有现成开关，自己写一段整幅处理。“顶层常量”处加：

```tsx
const grain = `
fn shade(in: FullscreenVertexOutput) -> vec4<f32> {
  let c = frame(in.uv);
  let p = vec2<u32>(in.position.xy / 2.0);   // 颗粒两像素见方
  var h = (p.x + p.y * 4096u + u32(u_seed()) * 16777259u) * 747796405u + 2891336453u;   // 整数散列：用 sin 的那种会出规则纹路
  h = ((h >> ((h >> 28u) + 4u)) ^ h) * 277803737u;
  let n = f32((h >> 22u) ^ h) / 4294967295.0 - 0.5;
  return vec4<f32>(c.rgb + n * u_amount(), c.a);
}`;
```

场景里加：

```tsx
<FramePass wgsl={grain} at="after-tonemap" uniforms={{ seed: f, amount: 0.04 }} />
```

### 火、火星、雨

火自带照明，夜景里最好看：

```tsx
<Bloom intensity={0.5} />
<Fire position={[0.7, 0, 0.5]} scale={0.6} intensity={10} light={0.15} />
```

`light` 是火照亮周围的强度，默认 1，挨得近的东西会过曝。

火星没有现成组件，按帧号算每一颗的位置。离焦的小球是六边形光斑，现在没有办法改圆：写实片里的火星、浮尘放在对焦距离附近，做不到就别放。

```tsx
<Bloom intensity={1} />
<Instances shape="sphere(0.008, 16)" shadow={false} at={Array.from({ length: 200 }, (_, i) => {
  const a = i * 2.39996, t = (f / fps * 0.7 + i * 0.7548776) % 1, r = 0.05 + (i * 0.5698403) % 1 * 0.35, up = 0.6 + (i * 0.6180339) % 1;
  return { position: [0.7 + Math.cos(a) * t * r, t * up, 0.5 + Math.sin(a) * t * r], scale: 1 - t * 0.8 };
})}><StandardMaterial base_color="#000000" emissive={LinearRgba.from(Srgba.hex('#ffb040')).mul(8)} /></Instances>
```

雨同理，细长条往下掉、到地面回到顶上。白天、亮背景前几乎看不见，要配夜景或暗的背景：

```tsx
<Instances shape="box(0.002, 0.18, 0.002)" shadow={false} at={Array.from({ length: 1500 }, (_, i) => ({
  position: [(i * 0.6180339) % 1 * 6 - 3, 3 * (1 - (f / fps * 2 + i * 0.7548776) % 1), (i * 0.5698403) % 1 * 5 - 3],
}))}><StandardMaterial base_color={Srgba.hex('#dde8ff').with_alpha(0.25)} alpha_mode="Blend" unlit /></Instances>
```

### 模型

```tsx
<Model src={staticFile('subject.glb')} position={[1.2, 0, -0.8]} rotation={[0, 1.2, 0]} scale={0.7} />
<Instances name="row" src={staticFile('subject.glb')} position={[0, 0, -3.5]} at={Array.from({ length: 8 }, (_, i) => ({ position: [-4 + i * 1.1, 0, 0], rotation: [0, i, 0], scale: 0.6 + (i % 3) * 0.2 }))} />
```

- 各模型的原点和大小不一，先出一张看位置，再调 `position`、`scale`。用到的 `.glb` 都要列进 `film.json` 的 `native.models`。
- 两个东西穿插在一起会**拒绝出图**，报错里写着往哪挪几米；确实要穿插的 `<Model>` 加 `allowOverlap`。
- 一个文件里常有好几株、好几件，只要其中一件就把别的按节点名藏起来：`<Model src={staticFile('fern.glb')} hide={['fern_02_b', 'fern_02_c', 'fern_02_d']} />`。看里面有哪些名字：`node -e "const b=require('fs').readFileSync(process.argv[1]); console.log(JSON.parse(b.subarray(20, 20 + b.readUInt32LE(12))).nodes.map(n => n.name))" 文件.glb`。留下的那件还在文件里原来的位置，可能在画面外，用 `position` 挪回来。
- `<Instances>` 的某一份要藏起来写 `scale: 0`（不能是负数）。
- `<Instances>` 成片摆的不查穿插（撒石头、种草本来就要往地里埋一点），有没有摆进别的东西要自己看图。
- 带骨骼动画的模型写 `animation="动作名" time={f / fps} loop`。
- 一个 `.glb` 超过 20 MB，或者用了没放行的扩展，`b prepare` 会拒绝，提示里给出放开的写法，就是在 `film.json` 那一条模型里加 `"validate": { "maxBytes": 100000000, "allowExtensions": ["KHR_texture_transform"] }`。80 MB 的树照这样用过。

### 中途挂上、摘掉

组件可以按帧号出现、消失、改参数（`{f > 48 && <Fire … />}`），整片和单抽一帧看到的一样。换模型文件、换形状、换动作名、成片摆放的份数变了，会在那一帧重摆一遍：放在切镜的地方，别逐帧换。

下面几样会在出图前被拒绝，照右边改写：

| 不行 | 改成 |
|---|---|
| `SolariLighting`、`Pathtracer` 中途出现、消失或改参数 | 全片一直挂着、参数不变；切镜那一帧可以写 `reset` |
| `BevyResource` 中途消失 | 一直挂着 |
| 超过 32 段不同的着色器源码或草的配置 | 一段源码，用 `uniforms` 做变化 |

`FramePass`、草、环境、镜头上的组件中途增减会让渲染程序先收齐所有帧，更占内存；能把参数调到 0 就别摘掉。

两个镜头各写一个 `<Canvas3D>` 时要硬切，别重叠：重叠的那几帧两边的东西和灯会挤进同一个场景，用后一个镜头的机位拍，出完片会提醒是第几帧。要过渡，在上面盖一层颜色淡入淡出。

### 草

```tsx
<Grass area={{ min: [-4, -5], max: [4, -1] }} height={() => 0} density={4} />
```

`density={1}` 很稀。

### 水面

没有现成水面组件：平面上写一段着色器扰动法线，映天空和环境，不映场景里的物体。“顶层常量”处加：

```tsx
const water = `
fn surface(in: VertexOutput, pbr: ptr<function, PbrInput>) {
  let p = in.world_position.xz; let t = u_time();
  let dx = 0.08 * cos(p.x * 5.0 + t * 2.0 + p.y * 2.0) + 0.05 * cos(p.x * 11.0 - p.y * 7.0 + t * 3.0);
  let dz = 0.08 * cos(p.y * 6.0 - t * 1.7 + p.x) + 0.05 * cos(p.y * 13.0 + p.x * 5.0 - t * 2.6);
  (*pbr).N = normalize(vec3<f32>(-dx, 1.0, -dz));
}`;
```

用它换掉起手场景的 `ground` 整块：

```tsx
<Mesh3d name="water" transform={Transform.fromXyz(0, 0.02, 0)}>
  <Plane3d half_size={[40, 40]} />
  <ExtendedMaterial base={<StandardMaterial base_color="#06222c" perceptual_roughness={0.05} />}
    extension={<ShaderExtension wgsl={water} uniforms={{ time: f / fps }} />} />
</Mesh3d>
```

自写花纹也用这个结构，改 `(*pbr).material.base_color`；直接写在 `StandardMaterial` 的 `shader=` 上没有任何效果。

### 片名

import 里加一行 `import { TitleReveal } from '../../engine/native/index.ts';`，这一段放在 `</Canvas3D>` 后面：

```tsx
<TitleReveal text="雨后" t={f / fps} at={1.5} style={{ left: 0.08 * W, top: 0.17 * H, fontSize: 0.09 * H, letterSpacing: 0.012 * H, color: '#fff3dc', fontWeight: 500 }} />
```

没有竖排：每个字各放一个 `TitleReveal`，`top` 依次往下、`at` 依次错开。逐字落定，约一秒写完；`at` 是第一个字起动的秒数，再过 0.35 秒落定；声音对着落定那一刻，`film.json` 的事件就写 `at` 加 0.35 秒的那一帧。加 `until={4}` 到点淡出，加 `rule={{}}` 在字下面写出一道细线。渲染程序会查字：伸出画面、太贴四边、和背后的对比不到 3 比 1，出小样和整片时都会停下来，说是哪几个字；停得太短只提醒，写完再留一秒半以上。单出静帧时不查，先自己看图。

### 声音

模版的声音挂在 `title` 这个事件上。要自己配，把 `sound.py` 整个换成[三渲二手册「声音」](../a-webgl/LOOKDEV.md#声音)里的那份，每个声音挂在 `film.json` 的一个事件上；风、水、钟、雷、脚步、雨、鸟叫、火、弦乐的写法也在那里。改两处：`BEIMING_AUDIO_OUT` 换成 `BNE_OUT`，`at['…']` 里换成自己的事件名。先单独出声音听：`beiming film mix films/<名>`，声音在 `films/<名>/media/`。

## 写了没用

| 写法 | 换成 |
|---|---|
| `shadows_enabled` | `shadow_maps_enabled` |
| `emissive="#rrggbb"` 想要光晕 | `LinearRgba.from(Srgba.hex(…)).mul(30)` 加 `<Bloom>` |
| `<ContactShadows>` | 太阳投影，或 `<AmbientOcclusion>` |
| `anisotropy_strength`（拉丝金属） | 不要用：球和方块会变成死白加黑边 |
| 只写 `attenuation_color` | 加上 `attenuation_distance` |
| `soft_shadow_size` 写 2 以下 | 5 到 10 |
| `<VolumetricFog steps={…}>`（默认画法） | 不用写 |
| 只挂 `<ScreenSpaceReflections>` | 照“湿地面、倒影”四样一起开 |
| `<StandardMaterial shader={…}>` | `<ExtendedMaterial extension={<ShaderExtension …/>}>` |
| `aperture_f_stops={1.4}`（几乎看不出） | 0.1–0.5 |
| `<DepthOfField aperture>` 放在场景里 | 放进 `Camera3d`，用 `focal_distance` 和 `aperture_f_stops`；否则整幅发虚 |
| 没有颜色贴图只给 `depth_map` | 用法线贴图 |
| 8 位色号做半透明（出图报错） | `Srgba.hex(…).with_alpha(…)` |
| 从 `post_process` 导入 `AmbientOcclusion`（出图报错） | 从 `beiming-r3d/3d` 导入 |
| 从 `color` 导入 `Affine2`（出图报错） | 直接写 `{ scale, angle, translation }` |

**没试过**：烟、反射探针、`Skybox` 与 `EnvironmentMapLight`、室内日光、粒子插件、物理、高斯泼溅、实拍匹配、贴花、细节层级。
