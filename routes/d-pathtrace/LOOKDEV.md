# D 路线 · 写实画面能用什么、怎么写（LOOKDEV）
> 这条路线的渲染程序 `threert-render` 不随包提供，没有它只能用别的路线（见 [选路线](../README.md)）。装没装好：`beiming doctor --route d`。

写实感主要靠四样：**真实的光**（太阳加天空，或大面积柔光）、**有变化的材质**（贴图或自写花纹，别用纯色块）、**带圆角和曲面的形体**（现成模型、旋转体）、**景深**。最值的是先换光：一行太阳、一行天空，同样的东西立刻像照片。其次换材质，再开景深。

## 写实起手
从模版建一部片子，把 `films/<片>/scene.ts` 整个换成下面第二段：一张木台上的釉瓶、黄铜球、玻璃球，低角度日光，背景虚化，镜头缓缓推近。不用任何素材文件，画面里没有片名。
```bash
beiming new d my-film --title 我的短片
beiming fonts fetch --only noto-sans-sc                      # 每个做片文件夹一次
beiming film check films/my-film                             # 换好 scene.ts 之后
beiming film stills films/my-film --frames 12,40 --size 960x540
```
```ts
import * as T from '@threert/scene';
import { definePathtraceFilm, projectBoxToPixels } from '../../engine/pathtrace/index.js';

export default definePathtraceFilm(({ width, height, title }) => {
  const scene = new T.Scene();
  const onFrame: Array<(t: number, frame: number, hideTexts: boolean) => void> = [];   // 逐帧要改的东西放进来；t 是秒
  const texts: Array<() => { id: string; text: string; font?: string; box: [number, number, number, number]; alpha: number }> = [];   // 画面里的字，报给质检
  const post: Record<string, unknown> = { vignette: 0.3 };         // 后期设置
  // 光：低角度太阳 + 物理天空。太阳强度是勒克斯，角度是（仰角, 方位角）
  const sun = new T.DirectionalLight(0xffe8c8, 60000).setSunAngles(24, -55);
  scene.add(sun); scene.environment = new T.SkyAtmosphere({ sun });
  const put = <M extends T.Object3D>(o: M, x: number, y: number, z: number): M => { o.position.set(x, y, z); scene.add(o); return o; };
  // 台面：自写的木板花纹，单位米，板宽 14 厘米
  const WOOD = new T.MaterialFunction('wood', {
    helpers: `
      fn h(p: vec2<f32>) -> f32 { return fract(sin(dot(p, vec2<f32>(127.1, 311.7))) * 43758.5453); }
      fn vn(p: vec2<f32>) -> f32 { let c = floor(p); let f = fract(p); let u = f * f * (3.0 - 2.0 * f);
        return mix(mix(h(c), h(c + vec2<f32>(1.0, 0.0)), u.x), mix(h(c + vec2<f32>(0.0, 1.0)), h(c + vec2<f32>(1.0, 1.0)), u.x), u.y); }`,
    code: `
      let k = floor(i.wp.z / 0.14); let tone = h(vec2<f32>(k, 3.0));
      let n = vn(vec2<f32>(i.wp.x * 4.0 + tone * 30.0, i.wp.z * 30.0));
      let grain = 0.5 + 0.5 * sin(i.wp.z * 420.0 + n * 16.0);
      let f = fract(i.wp.z / 0.14); let seam = 1.0 - smoothstep(0.008, 0.022, min(f, 1.0 - f));
      o.base = mix(vec3<f32>(0.11, 0.05, 0.022), vec3<f32>(0.34, 0.18, 0.08), tone * 0.5 + n * 0.3 + grain * 0.2) * (1.0 - 0.8 * seam);
      o.roughness = 0.32 + 0.18 * grain + 0.4 * seam;`,
  });
  const wood = new T.MeshPhysicalMaterial({}); wood.shader = WOOD.with();
  const floor = put(new T.Mesh(new T.PlaneGeometry(2000, 2000), wood), 0, 0, 0); floor.rotation.x = -Math.PI / 2;
  // 釉瓶：旋转体。轮廓给几十个点才圆
  const profile = [{ x: 0, y: 0 }, ...Array.from({ length: 48 }, (_, j) => {
    const v = j / 47;
    const r = v < 0.75 ? 0.05 + 0.055 * Math.sin((v / 0.75) * Math.PI) : 0.05 - 0.024 * Math.sin((v - 0.75) / 0.25 * Math.PI * 0.8);
    return { x: r, y: v * 0.34 };
  })];
  const vase = put(new T.Mesh(new T.LatheGeometry(profile, 128), new T.MeshPhysicalMaterial({ color: 0x1d5c63, roughness: 0.3, clearcoat: 1, clearcoatRoughness: 0.05, side: 'double' })), 0, 0, 0);
  const ball = put(new T.Mesh(new T.SphereGeometry(0.075, 96, 64), new T.MeshPhysicalMaterial({ color: 0xd9a55b, metalness: 1, roughness: 0.18 })), -0.22, 0.075, 0.08);
  const glass = put(new T.Mesh(new T.SphereGeometry(0.06, 96, 64), new T.MeshPhysicalMaterial({ color: 0xffffff, roughness: 0.02, transmission: 1, ior: 1.5 })), 0.2, 0.06, 0.14);
  // 背景几根石柱：给景深和反射一点内容
  const stone = new T.MeshStandardMaterial({ color: 0x9a8f80, roughness: 0.85 });
  for (let k = 0; k < 7; k++) put(new T.Mesh(new T.CylinderGeometry(0.11, 0.11, 1.6, 32), stone), -2.1 + k * 0.7, 0.8, -2.6 - (k % 2) * 0.5);
  // 镜头：长一点的焦距 + 景深，缓缓推近
  const camera = new T.PerspectiveCamera(30, width / height, 0.05, 200);
  camera.movable = true; camera.setAutoExposure(0); scene.add(camera);
  onFrame.push((t) => {
    camera.position.set(0.06 * t, 0.42, 1.5 - 0.06 * t); camera.lookAt(0, 0.16, 0);
    camera.dof = { focusDistance: camera.position.distanceTo(new T.Vector3(0, 0.17, 0.08)), fStop: 1.4, sensorWidth: 36 };
  });
  // 夜景：关太阳、换深蓝天、固定曝光。下面带火光、灯牌的段落会调它
  const night = (ev = 4) => {
    sun.intensity = 0;
    scene.environment = new T.SkyGradient({ zenith: 0x141c34, horizon: 0x39456a, ground: 0x0c0c10, intensity: 25 });
    camera.setManualExposure(ev);
  };

  // ↓↓↓ 下面各段效果代码贴在这里 ↓↓↓
  // ↑↑↑ 贴到这里为止 ↑↑↑
  return {
    scene, camera,
    options: { overrides: { post } },
    renderFrame(frame, ctx) { for (const update of onFrame) update(ctx.t, frame, Boolean(ctx.hideTexts)); },
    textsAt: () => texts.map((item) => item()),
  };
});
```
片名有两种放法：做成场景里的实物，见「片名做成场景里的牌子」；贴在画面角上，见 [README](README.md)「给旧作品补片名」。不放片名就什么都不用加。声音仍是模版的 `mix.py`，按新画面改它和 `film.json` 的 `events`。

## 怎么用下面的段落
- 每段贴在标记处即可，名字沿用起手场景里的 `scene`、`camera`、`sun`、`floor`、`vase`、`ball`、`glass`、`post`、`onFrame`、`texts`、`night`。一次试一段，再合并。画面最好只由帧号算出来，单抽任一帧都快；不用 `Math.random()`。写 `x += 0.01` 这种累加也出得对，但抽帧、补渲要先从第 0 帧跑过来，而且同一帧里这段代码会跑两遍，累加的量也是两份。
- **逐帧会动的物体、灯和相机要设 `.movable = true`**，不然画面里不动。
- `assets/` 路径从作品目录算起（`films/<片>/assets/`）。文件名是假设的，换成你的。
- 找素材：搜“CC0 PBR 贴图”“CC0 glTF 模型”“CC BY 3D 模型”一类网站。能不能商用、要不要署名，逐个核对原页面，记进 `film.json` 的 `credits`。

## 材质
### 照片级贴图：颜色、法线、粗糙度三张一套
```ts
  const tex = (file: string, space: 'srgb' | 'linear') => { const t = new T.Texture(`assets/${file}`, space); t.repeat = [1000, 1000]; return t; };
  floor.material = new T.MeshStandardMaterial({ map: tex('floor_diff.jpg', 'srgb'), normalMap: tex('floor_nor.jpg', 'linear'), roughnessMap: tex('floor_rough.jpg', 'linear') });
```
颜色图用 `srgb`，法线和粗糙度用 `linear`；法线要 OpenGL 朝向的。`repeat` 按面的大小算（起手的地面 2000 米见方，1000 次就是 2 米一块）；离镜头远的墙和屋顶要调小，铺得太密会出一层细网纹。不想按 UV 铺：`new T.TriplanarMaterial({ map, textureScale: 0.6 })` 按世界坐标铺（几米重复一次）。
### 金属、清漆、彩色玻璃、磨砂
```ts
  ball.material = new T.MeshPhysicalMaterial({ color: 0xc8ccd0, metalness: 1, roughness: 0.04 });                       // 铬
  vase.material = new T.MeshPhysicalMaterial({ color: 0x8a0f14, roughness: 0.6, clearcoat: 1, clearcoatRoughness: 0.03, side: 'double' }); // 车漆
  glass.material = new T.MeshPhysicalMaterial({ color: 0x40e080, roughness: 0.02, transmission: 1, ior: 1.5 });        // 绿玻璃
  put(new T.Mesh(new T.BoxGeometry(0.1, 0.12, 0.012), new T.MeshPhysicalMaterial({ color: 0xffffff, roughness: 0.3, transmission: 1, ior: 1.5 })), 0.03, 0.06, 0.3); // 毛玻璃
```
玻璃的颜色只看 `color`。`ior` 1.1 像肥皂泡，1.5 玻璃，2.4 宝石。金属要有东西可反射，四周空就显黑。
### 杯子里的液体：玻璃圆柱里套一个小一圈的有色圆柱
```ts
  const cup = new T.MeshPhysicalMaterial({ color: 0xffffff, roughness: 0.01, transmission: 1, ior: 1.5 });
  const tea = new T.MeshPhysicalMaterial({ color: 0xffdcaa, roughness: 0, transmission: 1, ior: 1.33 });   // 茶汤的橙黄
  glass.visible = false;
  put(new T.Mesh(new T.CylinderGeometry(0.06, 0.06, 0.16, 96), cup), 0.2, 0.08, 0.14);
  put(new T.Mesh(new T.CylinderGeometry(0.054, 0.054, 0.09, 96), tea), 0.2, 0.053, 0.14);
```
里面的圆柱半径和底面都要比杯子小一点，别重面。液体出来比 `color` 深得多：`0xffa62b` 是深红，`0xffc878` 橙红，`0xffdcaa` 橙黄，`0xffeed8` 淡茶色。
### 湿地面和下雨：积水有倒影，雨丝跟着镜头
```ts
  scene.wetness = 1; scene.rain = 1;
  floor.material = new T.WetGroundMaterial({ color: 0x4a4a4c, puddles: 1, puddleScale: 1.2 });
  scene.add(new T.RainCurtain({ opacity: 0.6, width: 0.004 }));
```
`scene.wetness`、`scene.rain` 只对湿地面这类材质起作用，普通材质毫无变化。没写 `scene.rain` 就一滴雨也没有；降到 0.33 以下，雨丝变少的同时也跟着变淡，雨停前的最后几滴看不清，要看得清就停掉雨帘、自己写几滴粒子。雨不进反射。旧墙污渍、不用贴图的积水用 `SurfaceMaterial({ grime: { amount: 1, scale: 0.5 } })` 或 `({ wet: 0.2, puddles: { scale: 0.3, amount: 0.6 } })`。
### 自己写花纹（大理石、流动发光）
自己写一段 WGSL：读 `i.wp`（世界坐标，米）、`i.uv`、`i.time`，写 `o.base / roughness / metallic / emissive / opacity / normal`。物体会移动的，`i.wp` 换成 `i.wp - i.op`（`i.op` 是物体摆在哪），不然花纹在表面上滑；还会转的，把转角当参数传进去转回来。
```ts
  const MARBLE = new T.MaterialFunction('marble', { code: `
    let n = sin(i.wp.x * 31.0 + i.wp.y * 17.0) * sin(i.wp.z * 23.0 - i.wp.y * 41.0);
    let vein = pow(1.0 - abs(sin((i.wp.x + i.wp.y) * 40.0 + n * 3.0)), 8.0);
    o.base = mix(vec3<f32>(0.75, 0.73, 0.68), vec3<f32>(0.05, 0.07, 0.06), vein);
    o.roughness = 0.12;` });
  vase.material.shader = MARBLE.with();
```
流动的光带。发光的花纹白天看不出来，先调成夜景：
```ts
  night();
  const FLOW = new T.MaterialFunction('flow', { params: { Speed: 1.0 }, code: `
    let s = step(0.7, fract(i.wp.y * 40.0 - i.time * $Speed));
    o.base = vec3<f32>(0.02); o.roughness = 0.2;
    o.emissive = vec3<f32>(0.1, 0.9, 1.0) * s * 8.0;` });
  ball.material.shader = FLOW.with({ Speed: 1.5 });
```
- 参数在代码里写成 `$名字`，最多占 8 格：两到四个数的一组占一格，单个数每四个占一格。写成数组的取出来是四个数，当颜色、坐标用要写 `$名字.xyz`。变量别叫 `p`（在粒子和体积函数里会重名）。
- 公用的小函数写在 `helpers: 'fn …'` 里。整部片的材质拼在一起编译，不同材质里的小函数不能同名，各加各的前缀。
- 自己算的 `o.normal` 要朝看的人那一侧：`if (dot(n, i.ng) < 0.0) { n = -n; }`。反了不报错，玻璃这类透光的面整块全黑。

别的写错了 `film check` 当场报。
### 淡出、半透明：按位置抖点
```ts
  const FADE = new T.MaterialFunction('fade', { params: { Alpha: 1 }, code: `
    o.opacity = step(fract(sin(dot(i.wp, vec3<f32>(127.1, 311.7, 74.7))) * 43758.5453), $Alpha);` });
  const ghost = new T.MeshPhysicalMaterial({ color: 0xb03a2e, roughness: 0.3, alphaTest: 0.5, side: 'double' });
  ball.material = ghost;
  onFrame.push((t) => { ghost.shader = FADE.with({ Alpha: Math.max(0.3, 1 - t / 3) }); });
```
`transparent` + `opacity` 不起作用，用这个。
### 自发光、灯管、霓虹
```ts
  night();
  const tube = new T.LightPanelMaterial({ color: 0x55ccff, intensity: 40 });
  for (const x of [-0.5, 0.5]) put(new T.Mesh(new T.BoxGeometry(0.02, 0.6, 0.02), tube), x, 0.3, -0.4);
  ball.material = new T.MeshStandardMaterial({ color: 0x000000, emissive: 0xff7b29, emissiveIntensity: 60 });
  const N = 256, px = new Uint8Array(N * N * 4);
  for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) if (Math.abs(Math.hypot(x - 128, y - 128) - 95) < 7) px.set([255, 60, 160, 255], 4 * (y * N + x));
  put(new T.Mesh(new T.PlaneGeometry(0.6, 0.6), new T.NeonSignMaterial({ map: new T.DataTexture(N, N, px), intensity: 40, masked: true })), 0, 0.42, -0.7);
```
发光强度单位是 nit，要和曝光配：白天看不出的灯，夜景里才亮。招牌图案可以换成 `new T.Texture('assets/sign.png')`，`masked` 按透明通道镂空。

## 灯和天空
### 换时段、黄昏云天
```ts
  const sky = new T.SkyGradient({ zenith: 0x1b3a8a, horizon: 0xff9a50, ground: 0x181410, intensity: 1500 });
  sky.setClouds(0.55, 0xffffff, 1.5, 3); sky.setGlow(0xff6a1a, 2, 0.2); scene.environment = sky;
  sun.intensity = 12000; sun.color.set(0xffc890);
  sun.setSunAngles(6, 130);   // 只换时段不换天：只留这一行
```
仰角越低影子越长；方位角 0 是光从镜头背后打向 -Z，180 是逆光。要看见天空，别设 `scene.background`。`intensity` 要和太阳、曝光在一个量级。云不会动。
### 实拍全景：当背景，也当光
渲染程序不收天空环境图。把一张普通的 360 度全景照片（宽是高的两倍，`.jpg`）贴在大球里面，让它自己发光：远处是真的街景，金属和玻璃里也映得出来。
```ts
  const PANO = new T.MaterialFunction('pano', { params: { Turn: 0, Nit: 3000 }, textures: ['Map'], code: `
    let d = normalize(i.wp);
    let uv = vec2<f32>(fract(atan2(d.x, -d.z) / 6.2831853 + 0.5 + $Turn), acos(clamp(d.y, -1.0, 1.0)) / 3.14159265);
    o.base = vec3<f32>(0.0); o.specular = 0.0;
    o.emissive = pow(msample(m, i, $Map, uv, 0.0004).rgb, vec3<f32>(2.2)) * $Nit;` });
  const inside = new T.MeshStandardMaterial({ color: 0x000000, side: 'double' });
  inside.shader = PANO.with({ Turn: 0, Nit: 3000 }, { Map: new T.Texture('assets/pano.jpg', 'linear') });
  const dome = put(new T.Mesh(new T.SphereGeometry(400, 128, 64), inside), 0, 0, 0); dome.castShadow = false;
```
`Turn` 0 到 1 是转一圈，挑哪一面当背景；`Nit` 是最亮处有多亮：白天、黄昏 3000 左右，`night(5)` 里 60 左右。照片里的太阳照不出影子，太阳仍用 `sun`，方向自己对上。素材多半是 `.hdr`、`.exr`，先转成 `.jpg`：能读这种图的软件里把曝光调到天空不发白，再存。地面仍是起手场景的，接缝在远处，靠景深虚掉。
### 影棚柔光：深色背景大柔光箱，拍产品用
```ts
  sun.intensity = 0; scene.environment = new T.SkyColor(0xb8c0cc, 8); camera.setManualExposure(6);
  const key = new T.RectAreaLight(0xfff2e2, 900, 1, 1);   // 颜色、亮度 nit、宽、高（米）
  key.position.set(-1.2, 1.4, 0.8); key.lookAt(0, 0.15, 0); scene.add(key);
  const rim = new T.RectAreaLight(0x9fc0ff, 2500, 0.15, 1);
  rim.position.set(1.6, 0.6, -0.7); rim.lookAt(0, 0.2, 0); scene.add(rim);
```
灯越大影越软；总光量是亮度乘面积。灯本身是一块看得见的发光板，要摆在画面外面。写 `card = false` 能让它不入镜，但光滑的玻璃、镜面里会照出一片亮噪点，有玻璃、镜面的画面别用。曝光每加 1 暗一半。`SkyColor`、`SkyGradient` 这类 `environment` 一在，`AmbientLight`、`HemisphereLight` 就没效果。
### 聚光和灯泡
```ts
  night(5);
  const spot = new T.SpotLight(0xbfd8ff, 700, 0, 0.35, 0.4);   // 颜色、坎德拉、距离(0 不限)、半角(弧度)、柔边
  spot.position.set(0.8, 1.6, 0.4); spot.target!.position.set(0, 0.1, 0); spot.radius = 0.02; scene.add(spot);
  const bulb = new T.PointLight(0xffa050, 40); bulb.radius = 0.03; put(bulb, -0.45, 0.25, 0.25);
```
`radius`（米）越大影子越软。

### 路灯、灯笼这类模型：玻璃罩会把灯光挡死
```ts
  night(5);
  const GONE = new T.MaterialFunction('gone', { code: 'o.opacity = 0.0;' });
  put(new T.GLTFModel('assets/lamp/lamp.gltf', { functions: { glass: GONE.with() } }), 0, -2.9, -0.2);   // glass 换成你的模型里玻璃那块材质名字的开头；写错了 check 会列出模型里有哪些
  const filament = new T.MeshStandardMaterial({ color: 0x000000, emissive: 0xffa050, emissiveIntensity: 20000 });
  put(new T.Mesh(new T.SphereGeometry(0.03, 32, 24), filament), 0, 0.36, -0.2);
```
模型里的玻璃多半是半透明材质，这里按不透明算，灯放在里面照不出来。上面把玻璃整块变没，再放一颗自己发光的小球当灯丝：它既看得见，又真的照亮周围。换成 `T.PointLight` 也行，只是看不见灯丝，而且不能放在灯丝这个位置：这里是模型自己的灯泡，实心的，会把光全挡住，挪到灯泡外面才亮（试的这盏往下 7 厘米）。
### 雾：远处发灰，拉开层次
```ts
  scene.fog = new T.FogExp2(0xc8b8a8, 0.12);
```
颜色、每米浓度。雾有多亮跟着太阳走：`night()` 把太阳关了，雾就成了黑雾，要再写 `scene.fog.intensity = 5;`（薄雾），10 偏浓。贴地的雾用 `new T.ExponentialHeightFog(0.12, 0.5, 0xc8b8a8)`：每米浓度、往上衰减多快、颜色；它不跟太阳走，`intensity` 要自己给，白天 15000 左右，不给就是黑雾。

只要一团局部的薄雾：
```ts
  const mist = new T.FogVolume({ radialExtinction: 5, heightExtinction: 5, heightFalloff: 4 });
  mist.scale.set(0.7, 0.3, 0.7); put(mist, 0, 0.1, 0.1);   // scale 是直径（米）；heightExtinction 给 0 整团消失
```
两个 5 是浓淡，2 就很淡。默认采样下满是颗粒，这一镜的 `pathtrace.shotSpp` 给到 192 才干净。
### 光柱：薄雾、窄聚光、几根挡条
```ts
  night(5);
  const haze = new T.HomogeneousVolume({ extinction: 0.15, albedo: [0.9, 0.9, 0.9], anisotropy: 0.5 });
  haze.scale.set(5, 2.4, 4); put(haze, 0, 1.2, -0.5);
  const beam = new T.SpotLight(0xffe6bf, 3000, 0, 0.3, 0.2);
  beam.position.set(-1.4, 1.8, -0.9); beam.target!.position.set(0.1, 0, 0.1); beam.radius = 0.005; scene.add(beam);   // 灯越小，光柱的边越清楚
  for (let k = -4; k <= 4; k++) {                          // 挡条一根根横在光路上，正对着灯
    const slat = put(new T.Mesh(new T.BoxGeometry(0.04, 0.012, 0.6), new T.MeshStandardMaterial({ color: 0x111111 })), -0.97 + k * 0.05, 1.28 + k * 0.042, -0.61);
    slat.rotation.z = 0.7;
  }
```
24 采样满是颗粒，64 能看，在 `film.json` 给这一镜把 `pathtrace.shotSpp` 加到 192 才干净。挡条要排在灯照出去的路上、和光垂直；顺着光排，出来就是一大片光加一道黑影。体积雾用它，别用高度雾的 `setVolumetric`。

## 镜头
### 视角、环绕、移焦、淡出
```ts
  onFrame.push((t) => {
    camera.fov = 24;                                        // 竖直视角（度），小是长焦
    const a = -0.4 + t * 0.3;
    camera.position.set(Math.sin(a) * 1.9, 0.5, Math.cos(a) * 1.9);
    camera.lookAt(0, 0.16, 0);
    camera.dof = { focusDistance: 1.9 + Math.max(0, t - 1) * 1.5, fStop: 0.8, sensorWidth: 36 };   // 移焦
    camera.setManualExposure(13 + Math.max(0, t - 2) * 6);  // 2 秒后压黑
  });
```
对焦距离是米，`fStop` 越小越虚；虚化主要靠“主体近、背景远”。没有 `setFocalLength`，`camera.zoom` 不起作用，改 `fov`。起手场景是自动曝光，要做淡出得换成手动曝光（日光约 EV 13）。
### 快动作的拖影：同一件东西叠 8 份
渲染程序没有动态模糊。动得快的东西放 8 份，时间错开在快门里，每条光路只看见其中一份，影子也跟着虚：
```ts
  const N = 8, SHUTTER = 0.5 / 24;   // 快门开半帧
  const SMEAR = new T.MaterialFunction('smear', { code: `
    o.opacity = select(0.0, 1.0, (RNG_INDEX + (RNG_SEED >> 7u)) % u32(i.custom.y) == u32(i.custom.x));` });
  const red = new T.MeshPhysicalMaterial({ color: 0xb01818, roughness: 0.25, clearcoat: 1, alphaTest: 0.5 }); red.shader = SMEAR.with();
  const at = (t: number) => new T.Vector3(0.5 * Math.sin(t * 9), 0.3 + 0.12 * Math.cos(t * 18), 0.2);   // 第 t 秒在哪
  const copies = Array.from({ length: N }, () => { const m = put(new T.Mesh(new T.SphereGeometry(0.05, 64, 48), red), 0, 0, 0); m.movable = true; return m; });
  onFrame.push((t) => {
    const n = at(t - SHUTTER / 2).distanceTo(at(t + SHUTTER / 2)) > 0.01 ? N : 1;   // 快门里挪不到 1 厘米，只放一份
    copies.forEach((m, k) => {
      m.visible = k < n; m.customData = [k, n, 0, 0];
      m.position.copy(at(t + ((k + 0.5) / n - 0.5) * SHUTTER)); m.position.z += n > 1 ? 0.003 * k : 0;   // 朝镜头各错开 3 毫米
    });
  });
```
- “慢的时候只放一份”和“错开几毫米”都别省：几份贴在一起会漏光，方块的正面整个看不见。两个数按你的东西大小改。
- 最多 8 份：一条光路只穿得过 16 层面，一份占前后两层，再多会露出实心的一块。碗、罐这种里外两层壁的放 4 份。
- 现成模型：`functions` 里挂 `SMEAR.with()`，再把模型文件里那个材质的 `alphaMode` 写成 `"MASK"`。不写的话是一串实心的。

## 烟、火、雨水
烟火类按时间算，单抽任一帧都和整片一致。
### 火球
```ts
  night(3);
  const fire = new T.Fireball({ life: 2.5, intensity: 300 });
  fire.scale.setScalar(0.8); fire.customData = [0.2, 0, 0, 0]; put(fire, -0.4, 0.28, -0.3);
```
`customData[0]` 是第几秒起爆；过了 `life` 秒就没了（默认 1.6）。
### 火星和碎块
```ts
  night(2);
  const sparks = new T.SparkBurst({ count: 500, speed: 0.9, gravity: 2, life: 1.6, width: 0.004, intensity: 500 });
  sparks.customData = [0.3, 0, 0, 0]; put(sparks, -0.1, 0.1, 0.25);
  const debris = new T.Debris({ count: 30, size: [0.01, 0.03], speed: 1.8 });
  put(debris, 0, 0, -0.35); debris.fire(0.3);
  onFrame.push((t) => debris.update(t));
```
`SparkBurst` 的起爆秒放 `customData[0]`，`period` 秒数让它重复。`Debris` 要 `fire(秒)`，还要每帧 `update(t)`，漏一个就什么都没有。
### 一柱烟
```ts
  const smoke = new T.SmokeColumn({ density: 25, scale: 5, rise: 0.4, albedo: [0.7, 0.7, 0.72] });
  smoke.scale.set(0.35, 0.9, 0.35); put(smoke, -0.34, 0.45, -0.1);
```
`scale.set` 是这团体积的宽高深（米）。
### 水池
```ts
  floor.position.y = -0.4;
  put(new T.WaterBody({ width: 6, depth: 0.4, length: 6, waves: { wavelength: 0.7, steepness: 0.03 } }), 0, 0.03, 0);
```
物体原点在水面，地面要让到水底以下。波纹只改法线，水面轮廓不起伏。
### 喷泉、逐帧喷出的粒子：受重力、能落地
```ts
  const PROG = new T.ParticleProgram('fountain', {
    emit: `let a = i.rand.x * 6.2831853; s.pos = i.pivot; s.vel = vec3<f32>(cos(a) * i.rand.y * 0.35, 1.4 + i.rand.z * 0.4, sin(a) * i.rand.y * 0.35);
           s.life = 1.5; s.size = 0.004; s.color = vec4<f32>(0.3, 0.7, 1.0, 1.0);`,
    update: `s.vel.y -= 9.81 * i.dt;`,
  });
  const drop = new T.MeshStandardMaterial({ color: 0x66aaff, emissive: 0x88ccff, emissiveIntensity: 800 });
  put(new T.GpuParticles({ capacity: 4000, rate: 1500, program: PROG.with(), material: drop, collide: { plane: 0 } }), -0.4, 0.02, 0.2);
  const TRAIL = new T.ParticleProgram('trail', { emit: `s.life = 60.0; s.size = 0.01; s.color = i.color; s.pos = i.at;` });
  const bead = new T.MeshStandardMaterial({ color: 0xffdd00, emissive: 0xffaa00, emissiveIntensity: 6000 });
  const trail = new T.GpuParticles({ capacity: 500, program: TRAIL.with(), material: bead });
  scene.add(trail);
  onFrame.push((_t, f) => { if (f <= 60) trail.spawn([-0.3 + f * 0.01, 0.42 + 0.03 * Math.sin(f * 0.3), 0, 0, 1, 1, 1, 1]); });
```
`rate` 是每秒出生数；`spawn` 一组 8 个数是位置和颜色。喷口边走边喷不会拖出尾巴，整团跟着喷口走；要拖尾，像 `trail` 那样逐帧 `spawn`。只撞平面和体素；不能用透明材质。

## 物理
只有设了 `physics` 的物体才互相碰撞：地面 `'fixed'`，会倒的 `'dynamic'`，脚本推的 `'kinematic'`。
### 掉落、推倒、踢一脚
```ts
  floor.physics = 'fixed';
  const brick = new T.MeshStandardMaterial({ color: 0xd8b040, roughness: 0.5 });
  const cube = (x: number, y: number, z: number) => { const m = put(new T.Mesh(new T.BoxGeometry(0.07, 0.07, 0.07), brick), x, y, z); m.physics = 'dynamic'; return m; };
  for (let k = 0; k < 6; k++) cube(0, 0.035 + k * 0.07, 0.3);
  for (let k = 0; k < 6; k++) cube(-0.3 + (k % 3) * 0.05, 0.3 + k * 0.1, 0.05).rotation.set(k * 0.4, k * 0.7, 0);
  const pusher = put(new T.Mesh(new T.BoxGeometry(0.04, 0.18, 0.18), new T.MeshStandardMaterial({ color: 0x00ddff })), -0.45, 0.09, 0.3);
  pusher.physics = 'kinematic'; pusher.movable = true;
  onFrame.push((t) => { pusher.position.x = -0.45 + Math.min(t, 2) * 0.3; });
  const kicked = cube(0.35, 0.035, 0.15);
  onFrame.push((_t, f) => { if (f === 24) kicked.setLinearVelocity(new T.Vector3(-0.8, 1.5, 0)); });
```
镜头或灯要跟着会掉的东西走，每帧直接读它的位置：
```ts
  const faller = cube(0.2, 1.2, 0.2);
  onFrame.push(() => camera.lookAt(faller.position.x, faller.position.y, faller.position.z));
```
起手场景的瓶子没设 `physics`，碎块会穿过它。`physics` 只能给网格；给 `Group` 要另写 `shape`。绳子和铰链是 `T.RopeJoint(a, b, { length })`、`T.HingeJoint(a, b, { anchorA, anchorB, axis })`，两端碰撞体别重叠。

## 形体和模型
### 现成模型
```ts
  vase.visible = false;
  const model = new T.GLTFModel('assets/model.glb');
  model.scale.setScalar(1);
  put(model, 0, 0, -0.1);
```
单位是米，大小不对就改 `scale`。`.glb` 一个文件最省事；`.gltf` 要连同贴图整个文件夹复制。材质用文件自带的；要改写 `new T.GLTFModel(路径, { functions: { 材质名前缀: 函数.with() } })`，不能用 `traverse` 改。

### 片名做成场景里的牌子：会反光、会进倒影
```ts
  const face = (on: number) => {                          // on = 0 是同一块牌子，没有字
    const px = new Uint8Array(title!.alpha.length * 4);
    title!.alpha.forEach((a, k) => px.set([16 + 0.85 * a * on, 40 + 0.74 * a * on, 86 + 0.5 * a * on, 255], 4 * k));
    const map = new T.DataTexture(title!.width, title!.height, px); map.wrap = 'clamp';
    const m = put(new T.Mesh(new T.PlaneGeometry(0.5, (0.5 * title!.height) / title!.width), new T.MeshPhysicalMaterial({ map, roughness: 0.3, clearcoat: 0.8 })), 0, 0.3, 0.3);
    m.movable = true; return m;
  };
  const sign = face(1), blank = face(0);
  onFrame.push((t, frame, hideTexts) => { sign.visible = !hideTexts; blank.visible = hideTexts; });
  texts.push(() => ({ id: 'title', text: title!.text, font: title!.font, box: projectBoxToPixels(sign, camera, width, height), alpha: 1 }));
```
`title` 是引擎按 `film.json` 的 `fonts` 画好的片名字形。两块牌子轮着露面，是因为质检要拿有字、没字的两张图比。牌子斜着放、字变形了，就别写 `font`：质检不再逐字比，改成请人看一眼。
### 带骨骼动画的模型
```ts
  vase.visible = false;
  const figure = new T.GLTFModel('assets/figure.glb', { animation: { clip: 'walk', time: 0 } });
  figure.scale.setScalar(1);                               // 单位米，大小不对改这里
  put(figure, 0, 0, -0.1);
  onFrame.push((t) => { figure.animation = { clip: 'walk', time: t }; });
```
`clip` 是文件里的动画名，写错了会报错并列出有哪些。默认循环。
### 自己捏形状：改顶点，轮廓也跟着变
```ts
  const g = new T.SphereGeometry(0.075, 256, 192), v = g.attributes.position.array;
  for (let i = 0; i < v.length; i += 3) {
    const k = 1 + 0.08 * Math.sin(v[i] * 140) * Math.sin(v[i + 1] * 140) * Math.sin(v[i + 2] * 140);
    v[i] *= k; v[i + 1] *= k; v[i + 2] *= k;
  }
  g.computeVertexNormals();
  ball.geometry = g;
```
这是开头捏一次。布料、手套这类每帧都要变的别放进 `onFrame` 逐点算：场景代码每帧只有 50 毫秒，十来万个点就超了，渲染会停在那一帧（`film check` 会先提醒）。在外面算好，绑上骨头存成带骨骼动画的 GLB，照上一段播放。
成百上千个重复件用 `InstancedMesh`（`setMatrixAt` / `setColorAt`），风吹草动用 `T.windSway(物体, { strength, frequency })`。没有挤出、管道、圆角盒（`ExtrudeGeometry`、`TubeGeometry`、`RoundedBoxGeometry`）：用 `BufferGeometry` 自己拼三角形。`bumpMap`、`displacementMap` 不起作用。

## 调色和后期
```ts
  post.colorGrading = { whiteTemp: 5200, saturation: 1.1, contrast: 1.08, shadowsGain: [0.9, 1.0, 1.15] };
  post.bloom = { intensity: 1 }; post.filmGrain = 0.2; post.vignette = 0.45; post.chromaticAberration = 0.5;
  post.tonemapper = { slope: 0.95, toe: 0.6, shoulder: 0.25 };
```
`whiteTemp` 默认 6500，调低偏蓝；`saturation: 0` 是黑白；`vignette` 默认 0.4，`bloom.intensity` 默认 0.675。只有一套胶片曲线，能调它的形状，不能换 `aces` 之类。中途要变，每帧都给同一个键赋值。

## 声音

模版的 `mix.py` 只认 `sweep-strike`、`reveal-lock` 两个事件，换了内容就整个换掉：用[三渲二手册「声音」](../a-webgl/LOOKDEV.md#声音)里的那份（那边叫 `sound.py`，这里仍存成 `mix.py`），每个声音挂在 `film.json` 的一个事件上，`at['…']` 里换成自己的事件名；风、水、钟、雷、脚步、雨、鸟叫、火、弦乐的写法也在那里。先单独出声音听：`beiming film mix films/<名>`，声音在 `films/<名>/out/<运行号>/audio/`。

## 画质
写在 `film.json` 的 `pathtrace` 里：`preset` 用 `cinematic`（`preview` 弹射少，镜面之间会死黑，只看构图）；`spp` 24 是常用值，有光柱、玻璃占画面大的镜头用 `shotSpp` 提到 128–256。只改一镜的采样，别的镜头不用重渲；有粒子、物理或累加的片子例外，整部重来。降噪别关。

## 写了没用：换成这个
下面这些别写。结果是“没变化”的，多数 `film check` 也会点出来，说换成什么：
| 写法 | 结果 | 换成 |
|---|---|---|
| `transparent` + `opacity` | 仍是实心 | 「淡出、半透明」那段 |
| `thickness` / `attenuationColor`、`subsurface` | 没变化（做不出蜡、玉、皮肤的通透） | 玻璃用 `color` |
| `sheen`、`anisotropy`、`iridescence`、`specularColor`、`reflectivity`、`envMapIntensity` | 没变化 | 拉丝自己写 `MaterialFunction`（模版 `brushed tungsten`） |
| `bumpMap`、`displacementMap`、`wireframe`、`MeshToonMaterial` | 没变化 | `normalMap`、改顶点；卡通画风换路线 |
| 白天的 `MeshBasicMaterial`（不受光的平涂色块）直接写颜色 | 几乎全黑 | 颜色乘 10000 左右：`new T.Color(0xffd080).multiplyScalar(10000)`；`night()` 里乘 8 左右 |
| `motionBlur`（写成数字或 `true` 直接渲不出来）、`lensFlare`、`sharpen`、`tonemapper.type`、`toneMapping`、`colorGrading.gain/gamma/offset`、拼错的后期键名 | 没变化 | 见「调色和后期」；动态模糊见「快动作的拖影」 |
| `camera.zoom` | 没变化 | `camera.fov` |
| 有 `environment` 时的 `AmbientLight` / `HemisphereLight` | 没效果，没设过曝光时整幅可能惨白 | 调天空强度，或补一盏面光 |
| 太阳关了以后（`night()`、影棚）暗色的 `scene.background` | 几乎纯黑 | 颜色乘 100：`new T.Color(0x202830).multiplyScalar(100)`；有太阳时直接写颜色，乘了会一片死白 |
| `ExponentialHeightFog.setVolumetric` | 满屏竖条纹 | 「光柱」那段 |
| `SimulatedSmoke` 逐帧 `puff()` | 攒不起来 | `SmokeColumn` |
| 材质参数拼错名字 | 悄悄用默认值 | `film check` 会点名 |
| 特效参数拼错名字 | 悄悄用默认值 | 对着本页抄 |
| `RainCurtain` 没写 `scene.rain`；`Debris` 漏 `fire` / `update` | 什么都没有 | 「湿地面和下雨」「火星和碎块」 |

出图会直接报错的（`film check` 就能看到）：
| 写法 | 换成 |
|---|---|
| `HDRIEnvironment`（天空环境图） | 「实拍全景」那段；或 `SkyAtmosphere`、`SkyGradient`、`SkyColor` |
| `ExtrudeGeometry`、`TubeGeometry`、`RoundedBoxGeometry`、`setFocalLength` | 自己拼顶点；改 `fov` |
| 着色代码写错；粒子、体积函数里变量叫 `p` | 改代码 |
| `Group` 设 `physics` 不给 `shape` | 给每个网格单独设 |
| `GpuParticles` 配透明材质 | 不透明材质 |
| `animation.clip` 写错名 | 用报错里列出的名字 |

## 没写的
没试：`FixedJoint`、`SliderJoint`、关节马达、物理查询和碰撞事件、`StreamTexture`。本页没收：浮尘光点（`Particles` + `ParticleFunction`）、街景材质（`FacadeMaterial` 等）、自写模拟和体积（`GridProgram`、`VolumeFunction`）、公式形状（`GeometryFunction`）。
