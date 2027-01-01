# A 路线 · 定调流程与常见画面写法（LOOKDEV）

> **分两半**：前半（§0–§9）讲怎么定下一种画风、给人签认、登记；后半[常见画面怎么写](#常见画面怎么写)是能直接贴的代码，急着出画面就从后半开始。
> **解决什么**：「用北冥画风做一部新片」或「定一种新的三渲二画风」时，按什么顺序把画风做出来、让用户签认、登记成可复用的版本。
> **最要紧的一条**：3–5 张钥匙帧经用户签认之前，**不许把片子做长**（look 闸，决定 D08；新片没过这一关，正式版出不来）。九分钟版锁了画风、逐文件沿用原版，做完 540 秒才被否（`cases/entries/local-beiming-film-9min.md`）——风格锁和命名预设换不来认可，钥匙帧签认才是闸门。
> 字段口径以 [templates/STYLE-LOCK.md](../directing/templates/STYLE-LOCK.md) 为准；画面判据见 [VISUAL-DESIGN §1–§3](../directing/VISUAL-DESIGN.md)；参数含义见 [toon.md §3–§4](../directing/craft/toon.md)。

## 0. 先判断：用已登记的画风，还是定新画风

| 情况 | 做法 |
|---|---|
| brief 说「北冥画风」「延续原片」 | 直接用 `beiming-original@v1`：`film.json` 写 `"style": { "id": "beiming-original", "version": 1 }`，每镜 `lookPreset` 从 `wide / actor / hero / hero-sunrise` 里选；只在 `allowedOverrides` 的范围内调。跳到 §3 出钥匙帧 |
| 北冥画风 + 新的色彩段落（雾夜、灯海、月光……） | 这是**新版本**（`beiming-original@v2` 或新 id）：v1 只登记了日出段，其余四段没有任何参数（VISUAL-DESIGN §2）。从 §1 走 |
| 只给这一部用的画风（从 npm 装的大多是这种） | 不登记、不改 `engine/`：照后半的[起手](#起手)写作品自己的 `look.js`，钥匙帧照样先给用户签认 |
| 全新画风，或从 C 路线借一种画法 | 新 id，`derivedFrom` 写 null；先关掉北冥默认后期证明本体成立，再逐道加回（[craft/README §6](../directing/craft/README.md)）。从 §1 走 |

查已有的：`engine/style/registry.json`（`styles` 是登记过的版本；`candidates` 里的 `tonal-40` 是 8 组色板 × 5 套分阶的**实验候选**，用户没有选定任何一组，只能当起点）；鲲的六种造型、自测页与认可状态在同一文件的 `variants.kun`。

## 1. 参考入库与拆解

1. 参考图放 `films/<名>/refs/`，写 `refs/manifest.json`：每张一项 `{ file, source, rights, use }`。`rights` 写清是谁的、凭什么能用（VISUAL-DESIGN §7）；没有权利依据的参考只看不入库、不进画面。
2. 每张参考填一行拆解表（写进 `TREATMENT.md` §8）：

| 参考 | 明暗面积比 | 主体与背景明度差（OKLab ΔL） | 冷暖与主光方向 | 阴影色（换色相还是压暗） | 轮廓软硬与线色 | 纹理尺度（纸纹、笔触） | 二维与三维比例 |
|---|---|---|---|---|---|---|---|

拆解看的是能落到参数上的东西：每一列都对应 `engine/shade/toon.js` 或 `engine/look/` 的某几个参数（toon §3 参数地图）。

## 2. 校准场景

用模版当校准场景：`beiming new a <名>-look --title 定调`。固定机位、固定种子、固定时刻（模版的 S1 远景 1.5 秒、S2 日出前 3.6 秒、S2 片名之后 6.5 秒各一张），只改画风相关的数，不动构图和时间——这样每轮对照的差异只来自参数。

## 3. 钥匙帧（3–5 张）

用正片代码出图，不用参考图拼贴、不用别的工具画：

```sh
beiming fonts subset films/<名>
beiming film stills films/<名> --times 1.5,3.6,6.5                    # 钥匙帧 + 联系表，在 out/<运行号>/stills/
beiming film stills films/<名> --times 1.5,6.5 --query sil=1          # 剪影检查（三维主体涂黑、白底、不过后期）
```

每张钥匙帧配三样检查，结果写进 `review/`：剪影（`sil_*.jpg` 缩到 160 px 宽仍认得出主体）、灰度缩略图（`ffmpeg -i <帧> -vf "format=gray,scale=240:-2,gblur=sigma=2" <缩略图>.png`，主体是第一落点）、与基准帧的同帧对照（北冥画风对 `media/shot_*.jpg`）。再出一条色彩脚本条（每镜一张，时间顺序并排，`node tools/env/py.mjs tools/contact_sheet.py`）。

## 4. ⛔ look 闸：用户签认

把钥匙帧、色彩脚本条、剪影与灰度检查交给用户。用户的原话、出处、所看文件的 sha256 记进 `films/<名>/review/look-<日期>.json`（`beiming film review approve look films/<名> --quote "<原话>" --source "<出处>" --reviewer "<审阅人>"`）。用户没看过就不能写「认可」；用户说「不用给我看」也要原话记成豁免。签认之前：不扩展时长、不做第二个镜头、不登记画风版本。

## 5. 色板锁定

色板写成十六进制 + 职责（只给谁）+ 禁用场合；强调色写清出现几次、占多大面积（VISUAL-DESIGN §1「颜色规则的四条通则」）。主体与紧邻背景的明度差不少于约 0.15（OKLab ΔL）；不够时写明由墨线、边缘光、色相差、彩度差里的哪两项承担分离。模版 `world.js` 的 `PAL` 是一个写法范例：每色一个注释写职责。

## 6. 逐层扫参

扫参工具只在引擎仓库里，没有随 npm 包发；从 npm 装的人改一层参数就用 `beiming film stills films/<名>` 出同一帧对照。

按六步顺序，每步只动一层、留一组对照（`docs/routes/beiming-style.md:140-147`）：灰模与轮廓 → 反照率（关后期）→ 分档与投影 → 边缘光与表面纹理 → 底板、雾与空间 → 线宽、笔触、纸纹与颗粒。用扫参工具出网格，不要改一个数渲一张：

```sh
node tools/lookdev/sweep.mjs films/<名> --t 1.5,6.5 --look kuwahara.radius=1.6,3,4 --look kuwahara.farRadius=6,7.5 --query notext=1
node tools/lookdev/sweep.mjs films/<名> --t 6.5 --look "grade.lift=[0.02,0.012,0.045],[0.05,0.04,0.05]" --look grade.warmth=0.12,0.2
node tools/lookdev/sweep.mjs . --t 1.0 --q test=look --q kr=3,5,7      # 自测页 lab/look.js 的查询参数也能扫
```

产物在 `films/<名>/out/lookdev/<名字>/`：每格无损 PNG、`cells.json`（参数、时刻、sha256、源提交）、`grid.png`、离线对照页 `index.html`。同样的参数两次运行逐字节相同。扫参的覆盖不受 `allowedOverrides` 限制——它就是用来找新数值的；找到之后要么落进 `lookOverrides`（在允许范围内），要么写进新版本（§7）。成片里不能带 `?lookdev=`。

## 7. 写入画风版本

签认过、别的片子也要用的画风才登记（只在引擎仓库里做；从 npm 装的人别往 `engine/style/` 里写，升级会覆盖，画风放在作品自己的 `look.js`）：

1. 复制 `engine/style/beiming-original.v1.json` 为 `engine/style/<id>.v<N>.json`，改 `styleId`、`version`、`derivedFrom`、`sourceCommit`；填 `palette`、`colorScript`、`light`、`shading`、`line`、`brush`、`texture`、`grade`、`typography`、`layout`、`camera`、`motion`、`form`、`valueStructure`、`soundPalette`、`overlay`（字段见 STYLE-LOCK.md §2）。
2. `lookDefaults`（交给 `createLook` 的默认后期）与 `lookPresets`（每类镜头一套每帧参数，例如远 / 中 / 近、日出前 / 后）是渲染真正读的部分；`allowedOverrides[].paths` 写镜头级允许调的参数路径与范围（`[下限, 上限]` 或 `"any"`），页面按它严格检查。
3. `status.userApproval` 只能按用户原话写：签认了写 `approved` 并填 `approvalEvidence`（look 闸的记录文件）、`approvedBy`、`approvedAt`；没有就写 `none` 或 `indirect`。
4. 在 `engine/style/registry.json` 的 `styles` 加一项（`id`、`version`、`file`、`lookPresets`、`baselineFrames`）。
5. 自检：`node tools/repo-check.mjs --only route-a` 无错误（锁定文件合格、预设可解析、作品引用的 `lookPreset` 都登记过）。

**什么时候必须升版本**：换色板、换光照公式、换后期顺序或增删一道后期、把 `allowedOverrides` 外的参数改成别的值（`newVersionWhen`）。景别改变笔触半径这类在允许范围里的调整不升版本。

## 8. 之后

画风定了才写镜头表与事件表（`film.json` 的 `shots`、`events`），再走动态预演（`?animatic=1`，animatic 闸）和终渲（final 闸）——见路线手册 [README.md](README.md)「最快上手」的十步表。

## 9. 常见错误

- 跳过钥匙帧直接做整片；或者把参考图、别的工具出的图当钥匙帧。
- 在镜头模块里直接写后期数值（绕开注册表）；或者给 `lookOverrides` 写超出范围的值后把 `strict` 关掉。
- 把 `tonal-40` 的某一组当成「用户选过的画风」；把 `indirect` 写成 `approved`。
- 改了 `films/beiming-10s/src/` 原片去试画风（原片是基准，只读）。

---

# 常见画面怎么写

上面是定画风的流程，这一半是写法：每段代码都在 1080p 上真出过图。先把「起手」的三个文件换好，再把后面的代码一段一段贴进 `shots/s1.js` 的标记处；开头注释写了别的文件名的，贴到那个文件。

模版是另一套写法（[README](README.md)：画风注册表、`world.js`、太阳、题款片名）。沿用北冥画风、只换画面内容，改模版的 `shots/` 和 `world.js`；自己定画风、画面从头写，用这里的「起手」把三个文件整个换掉。两套的代码别混着贴。

- 单位是米和弧度。画面只能按帧号算：不用 `Math.random` 和时钟，随机用 `mulberry(种子)`；也别一帧一帧累加。任意一帧单独出，都要和整片里那一帧一样。
- 每加一样，先 `beiming film check`，再出一张图看。材质和后期的参数名拼错，`check` 会列出来；它查不出来的几条在最后「写了没反应」。

## 起手

```sh
beiming new a my-film --title 我的片子
```

`film.json` 里把这几项换掉，别的留着：

```json
"shots": [{ "id": "S1", "in": 0, "out": 192, "module": "shots/s1.js", "evaluation": "absolute", "purpose": "【待写】这一镜观众要看见什么" }],
"events": [
  { "id": "sun-break", "frame": 48, "shot": "S1", "audio": "bell", "note": "钟声" },
  { "id": "title-in", "frame": 60, "shot": "S1", "audio": "brush", "note": "片名落第一笔" }
],
"texts": [{ "id": "title", "text": "我的片子", "font": "BM Title" }],
"style": { "id": "my-style", "version": 1 },
"assets": [],
"aigc": { "contains": false, "note": "画面全部由代码生成" }
```

两个事件的名字别改，模版的声音认这两个名字；换成自己的声音见「声音」。`events` 里自己另加的字段引擎不看、镜头也收不到，给镜头用的数写在镜头文件里。命令行 `--query size=3` 给的参数，作品里用 `new URLSearchParams(location.search).get('size')` 读。

画风全在 `look.js` 一个文件里，换画风只改它：

```js
// look.js 新建这个文件
export const TOON = { step1: 0.62, step2: 0.4, shade1Tint: [0.6, 0.6, 0.82], shade2Tint: [0.38, 0.38, 0.62], rimAmt: 0 };   // 每件东西的材质默认值
export const LAYERS = [];                                                   // 材质上的手绘层，水彩和厚涂用
export const LOOK = { outline: { width: 3, color: '#1b1a22', darken: 9 } }; // 后期：写了哪项就开哪项
```

墨线的颜色逐通道取 `color` 和「底色 × `darken`」里暗的那个，所以线不会比 `color` 亮。亮场写 9，线就是 `color`；夜景、暗场照抄 `#1b1a22` 会勾出发黑的线，写法见「光」。

```js
// main.js 整个换成这份，以后很少再改
import { createFilm } from '../../engine/stage/film.js';
import { createLook } from '../../engine/look/index.js';
import { canvasLayer } from '../../engine/stage/plates.js';
import { loadFilmFonts } from '../../engine/style/fonts.js';
import { fontSpec } from '../../engine/overlay/text.js';
import { buildAutoBrushGlyph } from '../../engine/overlay/skeleton.js';
import { paintBrushGlyph } from '../../engine/overlay/brush.js';
import { drawKinetic } from '../../engine/overlay/kinetic.js';
import { layoutText, canvasMeasure } from '../../engine/overlay/cjk.js';
import { frameOf } from '../../engine/core/clock.js';
import { seg, ss } from '../../engine/core/math.js';
import { createTitle } from './title.js';
import * as STYLE from './look.js';

const XF = 0;   // 换镜时叠化几帧，0 是硬切
const q = new URLSearchParams(location.search), previs = q.has('previs');   // previs：出小样时关掉笔触和纸纹，快
const FILM = await (await fetch(new URL('./film.json', import.meta.url))).json();
const { height, fps, frameCount } = FILM.output;
const film = createFilm({ designHeight: height }), { W, H, K, DW, DH, renderer } = film;   // K：4K 时是 2，字号和位置都乘它
await loadFilmFonts(new URL('./fonts/', import.meta.url));

// 引擎的后期没写的项会按默认开着，这里先全关掉
const OFF = { outline: false, kuwahara: false, bloom: false, paper: false, vignette: 0, grain: 0, fog: null, stage: null, grade: { exposure: 1 } };
const look = createLook(renderer, W, H, { ss: previs ? 1 : 2, msaa: 4 });
const paint = STYLE.makePost?.({ renderer, W, H }) ?? ((scene, camera, p) => look.render(scene, camera, p));

const words = [];   // 画面上的字：{ id, text, font, box, from, to, draw(画布, 从 from 起第几帧) }；自己一笔笔画的不写 font，写 drawn: true
const shots = [];
for (const s of FILM.shots) {
  const b = await (await import(new URL(s.module, import.meta.url).href)).build({ shot: s, fps, renderer, W, H, K, DW, DH, words });
  shots.push({ in: s.in, out: s.out, id: s.id, shot: { ...b, look: t => ({ ...OFF, ...b.look, ...(previs ? { kuwahara: false, paper: false, grain: 0 } : {}), t }) } });
}

// ── 片名：从 title-in 那一帧起洇开；换写法见「片名和字」──
const title = FILM.texts[0], from = FILM.events.find(e => e.id === 'title-in').frame;
const size = 150 * K, font = fontSpec(400, size, [title.font]), X = 130 * K, Y = 210 * K;
const INK = [42, 45, 82];   // 字的颜色；夜里、深色画面换成浅的，比如 [238, 232, 214]
const T = createTitle({ text: title.text, font, size, x: X, y: Y, color: INK });
words.push({ ...title, from, box: T.box(), draw: (ctx, f) => T.draw(ctx, seg(f, -1, 30)) });
// ── 片名完 ──

const keep = XF ? canvasLayer(W, H) : null, fading = f => shots.find((s, i) => i && f >= s.in && f < s.in + XF);
const showing = f => (q.has('notext') ? [] : words.filter(w => f >= w.from && f < (w.to ?? frameCount)));   // 质检带 notext 来取没有字的背景
window.TIMELINE = { fps, frameCount, shots: FILM.shots, events: FILM.events };
await film.run({
  dur: frameCount / fps, fps, shots,
  post: { ready: look.ready, render(scene, camera, p) {
    const f = frameOf(p.t, fps), s = fading(f);
    if (s) { const a = shots[shots.indexOf(s) - 1].shot; a.update(p.t, f); paint(a.scene, a.camera, a.look(p.t)); keep.ctx.drawImage(renderer.domElement, 0, 0); }
    paint(scene, camera, p);
  } },
  draw(ctx, t) {
    const f = frameOf(t, fps), s = fading(f);
    if (s) { ctx.globalAlpha = 1 - (f - s.in + 1) / (XF + 1); ctx.drawImage(keep.canvas, 0, 0); ctx.globalAlpha = 1; }
    for (const w of showing(f)) { ctx.save(); w.draw(ctx, f - w.from); ctx.restore(); }
  },
  texts: t => showing(frameOf(t, fps)).map(({ id, text, font: family, drawn, box }) => ({ id, text, font: family, drawn, box: typeof box === 'function' ? box() : box })),
  warm: FILM.shots.map(s => (s.in + 1) / fps),
});
```

```js
// shots/s1.js 整个换成这份：地面上一个球、一个方块、一根柱子
import * as THREE from 'three';
import { Reflector } from 'three/addons/objects/Reflector.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { toonKind, makeToonShared, setToonShared } from '../../../engine/shade/toon.js';
import { hold, heldTime } from '../../../engine/core/clock.js';
import { mulberry, seg, lerp, ss, ss5, ei, eo } from '../../../engine/core/math.js';
import { canvasLayer, plate } from '../../../engine/stage/plates.js';
import { placeOnScreen, project } from '../../../engine/stage/camera.js';
import { taperTube } from '../../../engine/form/curves.js';
import { profileBody, axisStations, ringsAt, loftRings } from '../../../engine/form/loft.js';
import { spire, mesa } from '../../../engine/form/rock.js';
import { pineTree, tuft, fern, leaf } from '../../../engine/form/plants.js';
import { boatHull } from '../../../engine/form/props.js';
import { withWeights, samplersOn, placeOnSurface, instanced } from '../../../engine/form/scatter.js';
import { TOON, LAYERS, LOOK } from '../look.js';

export async function build({ shot, fps, renderer, W, H, K, DW, DH, words }) {
  const scene = new THREE.Scene(), camera = new THREE.PerspectiveCamera(30, DW / DH, 0.1, 500);
  scene.background = new THREE.Color('#9aa4b8');
  // 主光：只有方向和影子管用；它的颜色和强度不管用，要改见「光」
  const key = new THREE.DirectionalLight(); key.position.set(-6, 9, 6); key.castShadow = true;
  key.shadow.mapSize.set(2048, 2048); key.shadow.bias = -0.0004; key.shadow.normalBias = 0.03;
  Object.assign(key.shadow.camera, { left: -12, right: 12, top: 12, bottom: -12, near: 1, far: 40 }); scene.add(key);
  const shared = makeToonShared(), kind = toonKind({ name: 's1', shared, layers: LAYERS }), all = [];
  // 放一件东西：形状、颜色、位置、别的材质参数、墨线和影子
  const put = (geo, color, at = [0, 0, 0], opts = {}, bind = {}) => {
    const m = new THREE.Mesh(geo); m.userData.opts = { ...TOON, color, ...opts }; m.userData.bind = bind;
    kind.bind(m, kind.make(m.userData.opts), bind); m.position.set(...at); scene.add(m); all.push(m); return m;
  };
  // 关节：转它，挂在它上面的一起转；零件：挂在关节上的东西
  const joint = (parent, ...at) => { const g = new THREE.Group(); g.position.set(...at); parent.add(g); return g; };
  const part = (parent, geo, color, at, opts) => { const m = put(geo, color, at, opts); parent.add(m); return m; };
  // 改已经放好的东西的材质参数；不写第二个参数就是全部
  const repaint = (opts, list = all) => list.forEach(m => kind.bind(m, kind.make(Object.assign(m.userData.opts, opts)), m.userData.bind));
  const ground = put(new THREE.PlaneGeometry(80, 80).rotateX(-Math.PI / 2), '#b9b2a4', [0, 0, 0], {}, { outline: false, castShadow: false });
  const ball = put(new THREE.SphereGeometry(1.35, 64, 48), '#c8604a', [-2.9, 1.35, 0]);
  const box = put(new THREE.BoxGeometry(2, 2, 2), '#4f8a78', [0.3, 1, -0.6]); box.rotation.y = 0.6;
  const pillar = put(new THREE.CylinderGeometry(0.7, 0.95, 3.4, 48), '#d9b45a', [3.3, 1.7, 0]);
  const clear = () => { for (const m of [ball, box, pillar]) { scene.remove(m); all.splice(all.indexOf(m), 1); } };   // 拿掉这三件，放自己的
  const night = () => {   // 月夜：光从右后方来，亮面和暗面都压成蓝，边上勾一道月光
    key.position.set(7, 8, -4); scene.background.set('#101a3c');
    repaint({ litTint: [0.28, 0.38, 0.72], shade1Tint: [0.1, 0.14, 0.36], shade2Tint: [0.05, 0.07, 0.2] });
    repaint({ rimAmt: 1, rimColor: '#9fc4ff', rimPower: 0.35 }, all.filter(m => m !== ground));
  };
  const look = { ...LOOK };   // 这一镜的后期，只管这一镜
  const tick = [];            // 每帧要做的事：(从片头起的秒数, 帧号) => …
  let cam = u => { camera.position.set(0, 4.2, 13 - 1.2 * u); camera.lookAt(0, 1.3, 0); };   // 镜头：u 是这一镜走到哪了，0..1
  // ↓↓↓ 下面各段代码贴在这里 ↓↓↓
  // ↑↑↑ 贴到这里为止 ↑↑↑
  return { scene, camera, look, update(t, f) {
    cam((f - shot.in) / (shot.out - shot.in - 1), f);
    setToonShared(shared, { inkTime: hold(f, 2), keyDir: key.position.clone().sub(key.target.position).normalize().toArray() });
    for (const g of tick) g(f / fps, f);
  } };
}
```

字体取一次，之后改了片名就重新生成；再检查、出图：

```sh
beiming fonts fetch --only ma-shan-zheng,noto-sans-sc
beiming fonts subset films/my-film
beiming film check films/my-film
beiming film stills films/my-film --frames 24,120
```

再加一镜：`film.json` 的 `shots` 里接着写一条（上一条的 `out` 就是下一条的 `in`），`module` 指向新文件；把 `s1.js` 抄一份改名，`toonKind` 的 `name` 也换一个。

## 画风：换 `look.js`

### 平涂赛璐璐：两块硬边色，匀黑线

```js
// look.js 整个换成
export const TOON = { step1: 0.62, shade1Tint: [0.62, 0.6, 0.75], shade2Tint: [0.62, 0.6, 0.75], feather1: 0, rimAmt: 0 };
export const LAYERS = [];
export const LOOK = { outline: { width: 3.5, color: '#141420', darken: 9, wobble: 0, warp: 0, pressure: 0 } };
```

### 水彩：浅而透的颜色，软边，细抖线，纸纹

```js
// look.js 整个换成
import { paintLayer } from '../../engine/shade/surface.js';
export const TOON = { shade1Tint: [0.72, 0.76, 1.0], shade2Tint: [0.55, 0.6, 0.9], feather1: 0.18, feather2: 0.15, edgeNoise: 0.1, edgeNoiseScale: 1.6, rimAmt: 0, dabAmt: 0.22, dabScale: 0.9 };
export const LAYERS = [paintLayer];
export const LOOK = { outline: { width: 3, color: '#5a5068', darken: 0.6, opacity: 0.55, wobble: 3, warp: 30, pressure: 0.8, breakup: 0.3 },
  kuwahara: { radius: 14, farRadius: 14 }, paper: { strength: 0.35, scale: 2 }, grade: { lift: [0.1, 0.09, 0.08], saturation: 0.8 }, vignette: 0.12 };
```

### 厚涂：大笔触，画布纹，不描线

```js
// look.js 整个换成
import { paintLayer } from '../../engine/shade/surface.js';
export const TOON = { shade1Tint: [0.55, 0.42, 0.75], shade2Tint: [0.28, 0.2, 0.5], step1: 0.66, step2: 0.4, feather1: 0.05, rimAmt: 0,
  strokeAmt: 0.45, strokeScale: 3, strokeDir: [0.3, 1, 0], grainAmt: 0.35, grainScale: 6 };
export const LAYERS = [paintLayer];
export const LOOK = { kuwahara: { radius: 11, farRadius: 11, anisotropy: 1 }, paper: { strength: 0.4, scale: 1.5 }, grade: { saturation: 1.3, gamma: 0.92, gain: 1.05 } };
```

`dabAmt` 别超过 0.25，再大会出现成片的黑块。这是把整个画面抹成色块的滤镜；一笔一笔分得开、有厚度的颜料，现在没有现成的。

### 黑白木刻：自己写一道整屏效果

场景先画进一张图，再用一段着色器画到屏幕上。要做别的整屏风格（网点、像素、铅笔排线），改 `main` 那几行就行。

```js
// look.js 整个换成
import * as THREE from 'three';
export const TOON = { step1: 0.64, step2: 0.42, rimAmt: 0, shade1Tint: [0.4, 0.4, 0.4], shade2Tint: [0.16, 0.16, 0.16] };
export const LAYERS = [];
export const LOOK = {};
export function makePost({ renderer, W, H }) {   // 有这个函数，main.js 就用它代替引擎的后期
  const rt = new THREE.WebGLRenderTarget(W, H, { samples: 4, type: THREE.HalfFloatType, depthTexture: new THREE.DepthTexture(W, H) });
  const mat = new THREE.ShaderMaterial({ depthTest: false, uniforms: { tColor: { value: rt.texture }, tDepth: { value: rt.depthTexture }, uRes: { value: new THREE.Vector2(W, H) }, uK: { value: H / 1080 } },
    vertexShader: 'varying vec2 vUv; void main(){ vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }',
    fragmentShader: /* glsl */`uniform sampler2D tColor, tDepth; uniform vec2 uRes; uniform float uK; varying vec2 vUv;
float lum(vec2 uv){ return dot(pow(max(texture2D(tColor, uv).rgb, 0.0), vec3(1.0 / 2.2)), vec3(0.3, 0.6, 0.1)); }
void main(){ vec2 px = 1.0 / uRes, p = vUv * uRes / uK; float l = lum(vUv);
  float wob = sin(p.x * 0.045 + sin(p.y * 0.02) * 2.0) * 3.0, line = abs(fract((p.y + wob) / 11.0) - 0.5) * 2.0;   // 横向刀路，11 像素一道
  float ink = l > 0.78 ? 0.0 : step(line, 1.0 - smoothstep(0.08, 0.8, l));                                          // 越暗，黑线越粗
  float d = texture2D(tDepth, vUv).x, e = 0.0, g = 0.0;
  for (int i = 0; i < 4; i++) { vec2 o = (i == 0 ? vec2(1, 0) : i == 1 ? vec2(-1, 0) : i == 2 ? vec2(0, 1) : vec2(0, -1)) * px * 3.5 * uK;
    e = max(e, abs(texture2D(tDepth, vUv + o).x - d) / max(1.0 - d, 1e-5)); g = max(g, abs(lum(vUv + o) - l)); }
  ink = max(ink, max(step(0.06, e), step(0.13, g)));                                                                // 前后错开、明暗跳变的地方刻黑边
  gl_FragColor = vec4(mix(vec3(0.93, 0.89, 0.8), vec3(0.07, 0.06, 0.05), ink), 1.0); }` });
  const quad = new THREE.Scene(), eye = new THREE.Camera(); quad.add(new THREE.Mesh(new THREE.PlaneGeometry(2, 2), mat));
  return (scene, camera) => { renderer.setRenderTarget(rt); renderer.clear(); renderer.render(scene, camera); renderer.setRenderTarget(null); renderer.render(quad, eye); };
}
```

### 剪纸：一层层纸片前后错开，影子出厚度

```js
// look.js 整个换成
export const TOON = { step1: 0, step2: 0, rimAmt: 0, shade1Tint: [0.62, 0.55, 0.62], shadowDepth: 0, edgeNoise: 0 };
export const LAYERS = [];
export const LOOK = { paper: { strength: 0.3, scale: 1.5 } };
```

```js
clear(); ground.visible = false; scene.background.set('#f1e3c6'); key.position.set(-5, 6, 9);
cam = () => { camera.position.set(0, 3, 17); camera.lookAt(0, 3, 0); };
const sheet = (shape, color, z) => put(new THREE.ExtrudeGeometry(shape, { depth: 0.12, bevelEnabled: false, curveSegments: 48 }), color, [0, 0, z]);
const cut = pts => new THREE.Shape(pts.map(p => new THREE.Vector2(...p)));
const hills = (base, amp, seed) => { const p = [[-12, -3]]; for (let x = -12; x <= 12; x += 0.7) p.push([x, base + amp * Math.sin(x * 0.55 + seed) + amp * 0.45 * Math.sin(x * 1.7 + seed * 2)]); return cut([...p, [12, -3]]); };
const sun = new THREE.Shape(); sun.absarc(3, 5.6, 1.1, 0, Math.PI * 2); sheet(sun, '#d8432f', -2.6);
sheet(hills(3.6, 1.1, 1), '#e59a6a', -1.8); sheet(hills(2.4, 0.8, 3), '#b9543f', -1.0); sheet(hills(1.0, 0.55, 5), '#5a3550', -0.2); sheet(hills(-0.1, 0.18, 2), '#2f5872', 0.6);
const hull = sheet(cut([[-3, 0.9], [0, 0.9], [-0.5, 0.25], [-2.4, 0.25]]), '#f1e3c6', 1.2), sail = sheet(cut([[-1.6, 1.1], [-1.6, 3], [-0.3, 1.1]]), '#f7f0de', 1.2);
tick.push((s, f) => { hull.position.x = sail.position.x = -2 + heldTime(f, 2) * 0.5; });
```

## 材质

### 阴影换颜色，明暗交界软一点

```js
repaint({ shade1Tint: [0.45, 0.5, 0.95], shade2Tint: [0.2, 0.22, 0.6] }, [ball]);              // 乘在底色上：暗面偏蓝，还看得出是红球
repaint({ shade1: '#4a3f8f', shade2: '#1f1c55' }, [box]);                                      // 直接指定暗面的颜色
repaint({ feather1: 0.25, feather2: 0.2, edgeNoise: 0.12, edgeNoiseScale: 2.5 }, [pillar]);    // 交界变软，边像手涂的
```

`step1`、`step2` 是两道交界的位置（0..1），调大暗面就多。

### 边缘光和底部反光

```js
repaint({ rimAmt: 1, rimColor: '#fff2c0', rimPower: 0.5, rimInside: 0.3, rimDirK: 0 }, [ball]);   // 一圈亮边；rimInside 越小越宽
repaint({ rimLitAmt: 1, rimLitColor: '#fff2c0' }, [pillar]);                                      // 只亮受光那一侧
repaint({ fillAmt: 1, fillColor: '#ff7030' }, [ball]);                                            // 从下往上的反光，照在朝下的面上
```

要圆的东西才看得出；方块没有边可勾，地面和大平面会整片变成边缘光的颜色。

### 石头、木头、布、毛

引擎没有现成的，几行就能写出来：`vToonObj` 是物体自己的坐标（米），`toonNoise(坐标)` 是正负都有的噪声，`toonInk` 往上写就是墨线；颜色是线性的。

```js
const STONE = `{ vec3 p = vToonObj; float n = toonNoise(p * 2.2) + 0.5 * toonNoise(p * 6.0);
  diffuseColor.rgb = mix(vec3(0.22, 0.22, 0.24), vec3(0.45, 0.43, 0.4), smoothstep(-0.1, 0.1, n));
  toonInk = max(toonInk, 1.0 - smoothstep(0.015, 0.05, abs(toonNoise(p * 1.4 + 3.0)))); }`;   // 末行是裂纹
const WOOD = `{ vec3 p = vToonObj; float r = length(p.xz) * 7.0 + toonNoise(p * 1.5) * 1.2;
  diffuseColor.rgb = mix(vec3(0.42, 0.2, 0.07), vec3(0.2, 0.08, 0.03), smoothstep(0.55, 0.75, fract(r))); }`;
const FUR = `{ vec3 p = vToonObj; float s = toonNoise(vec3(p.x * 28.0, p.y * 5.0, p.z * 28.0));
  diffuseColor.rgb *= 1.0 + 0.55 * smoothstep(0.1, 0.4, s) - 0.35 * smoothstep(0.1, 0.4, -s); toonInk = max(toonInk, 0.5 * smoothstep(0.42, 0.55, -s)); }`;
const WEAVE = `{ vec3 p = vToonObj * 14.0; float a = step(0.5, fract(p.x)), b = step(0.5, fract(p.y + p.z)); diffuseColor.rgb *= 0.7 + 0.25 * a + 0.25 * b; }`;
repaint({ fragmentAlbedo: STONE }, [ball]); repaint({ fragmentAlbedo: WOOD }, [box]); repaint({ fragmentAlbedo: FUR }, [pillar]);
put(new THREE.BoxGeometry(1.6, 1.6, 0.4), '#b0563f', [-0.6, 0.8, 2.4], { fragmentAlbedo: WEAVE });
```

### 贴图

图放 `assets/`。颜色图写 `srgb`，法线图和遮蔽图不写。

```js
const tex = async (file, srgb) => { const t = await new THREE.TextureLoader().loadAsync(new URL(`../assets/${file}`, import.meta.url).href);
  t.wrapS = t.wrapT = THREE.RepeatWrapping; if (srgb) t.colorSpace = THREE.SRGBColorSpace; return t; };
repaint({ color: '#ffffff', map: await tex('floor_diff.jpg', 'srgb'), normalMap: await tex('floor_nor.jpg') }, [ball, box, pillar]);
```

遮蔽图 `aoMap` 要同时写 `aoIntensity: 1`，默认 0 等于没写。

### 半透明、自己发亮

```js
repaint({ translucent: true, opacity: 0.45 }, [ball]);
box.material.emissive.set('#ffcc55'); box.material.emissiveIntensity = 3; look.bloom = { strength: 1.2, threshold: 0.9, radius: 0.8 };
```

## 光

卡通材质只认第一盏投影的平行光，而且只认方向和影子。点光源、环境光、灯的颜色和强度都不起作用：冷暖亮暗写在材质里，局部的灯用 `look.stage.lights`。

画面变了，`main.js` 里的片名也要跟着改，不然看不清，`check` 会拦：夜里把 `INK` 换成浅色，墨线也换一种（`night()` 后面贴一行）：

```js
// 二选一：月光勾一圈亮边
look.outline = { width: 3, color: '#8fa6e0', darken: 9 };
// 线跟着底色走，比它挨着的面暗一档
look.outline = { width: 3, color: '#5a6090', darken: 0.6 };
```

逆光时天亮地黑，字跨在地平线上深浅都不行，把 `size` 改成 `110 * K`、`Y` 改成 `125 * K`，整个放进天里。

### 换方向，换冷暖

```js
key.position.set(9, 5, 2); scene.background.set('#f2b27a');
repaint({ litTint: [1.25, 0.95, 0.7], shade1Tint: [0.5, 0.42, 0.65] });   // 亮面偏暖，暗面偏紫
```

### 逆光剪影

```js
key.position.set(1, 5, -10); scene.background.set('#ffb070');
repaint({ litTint: [0.12, 0.08, 0.14], shade1Tint: [0.06, 0.04, 0.1], shade2Tint: [0.04, 0.03, 0.08] });
repaint({ rimAmt: 1, rimColor: '#ffe0a0', rimPower: 0.4 }, [ball, box, pillar]);
```

### 夜里一盏灯笼：自己发光，也照亮周围

```js
night();
const lamp = new THREE.Mesh(new THREE.SphereGeometry(0.35, 32, 24), new THREE.MeshBasicMaterial({ color: new THREE.Color('#ffb040').multiplyScalar(4) }));   // 颜色乘过 1 才有光晕
lamp.position.set(-0.9, 2.4, 1.2); scene.add(lamp);
look.bloom = { strength: 1, threshold: 0.9, radius: 0.8 };
look.stage = { lights: [{ pos: lamp.position.toArray(), color: '#ffb050', range: 7, intensity: 3, glow: 0.25, soft: 0.35, step1: 0.62, step2: 0.2 }] };
```

最多四盏。`step1`、`step2` 是这盏灯照出来的两道交界（1 是正对着灯，0.5 是侧着，0 是背着）：比 `step1` 大的面全亮，比 `step2` 大的面半亮，再小的整块不亮。灯正下方、灯后面的面像贴了块方影子时，把 `step2` 调小（如 0.12），或者把灯往镜头这边挪一点。`soft` 写小了，照亮的边会有锯齿。要让灯灭，`intensity` 和 `glow` 一起写 0（`glow` 是另加的暖光，不跟着 `intensity` 走），灯笼自己的颜色也压暗。夜里的光晕就用上面的 `look.bloom`，别用模版里的 `glowSprite`：它四边没收到零，暗背景上会露出一个方框。

### 夜里贴地的雾

```js
night();
look.stage = { haze: [{ y: 0.3, thick: 1.2, density: 0.6, color: '#506090', start: 0, end: 40, scale: 0.5, noise: 0.8 }] };
```

### 一束光

```js
night(); put(new THREE.PlaneGeometry(80, 30), '#5a6288', [0, 12, -9], { litTint: [0.28, 0.38, 0.72], shade1Tint: [0.1, 0.14, 0.36], shade2Tint: [0.05, 0.07, 0.2] }, { outline: false, castShadow: false });
const beam = new THREE.SpotLight('#ffffff', 1, 40, 0.3, 0.4); beam.position.set(-5, 9, -3); beam.castShadow = true; beam.userData.stageLight = true;
scene.add(beam, beam.target); look.stage = { shaft: { strength: 0.7, air: 0.12, steps: 64, phase: 3 } };
```

光束后面要有墙或山接着，直接打在纯色背景上是一片噪点。

## 后期

都贴在 `s1.js` 里，只管这一镜；整片都要的写进 `look.js` 的 `LOOK`。像素按 1080p 算。

| 要什么 | 怎么写 | 要知道的 |
|---|---|---|
| 手绘的线 | `look.outline = { width: 6, color: '#1b1a22', darken: 9, wobble: 4, warp: 40, pressure: 0.9, breakup: 0.6, boilFps: 12 };` | 粗细不匀、断断续续，一秒换 12 张 |
| 彩色的线 | `look.outline = { width: 5, color: '#1d4ed8', darken: 9, tint: 0 };` | `darken` 不写会把线压暗（白线变灰），写 0 是黑线 |
| 单件加粗，单件不描 | `ball.userData.outlineWidth = 3; box.userData.outline = false;` | |
| 油画笔触 | `look.kuwahara = { radius: 12, farRadius: 12, anisotropy: 1 };` | 把细碎的颜色揉成一笔笔；颜色是平的就看不出，先给材质加手绘层（见「厚涂」）。半径 4 几乎看不出 |
| 亮处发柔光 | `look.bloom = { strength: 0.8, threshold: 0.3, radius: 0.7 };` | 画面里没有比 `threshold` 更亮的，就看不出 |
| 远处起雾 | `look.fog = { color: '#e8d8d0', density: 0.12, start: 8, sky: 0 };` | `start` 是从几米外开始；`sky: 0` 天空不雾。加 `cutoff: 700` 是 700 米外的东西一点雾都不上：同一座山别一半在里一半在外，不然画面上有一道竖边 |
| 贴地的雾 | `look.fog = { color: '#ffffff', density: 0.1, start: 6, baseHeight: 0, falloff: 0.7 };` | |
| 偏暖 | `look.grade = { warmth: 0.6 };` | |
| 黑白 | `look.grade = { saturation: 0 };` | |
| 对比更强 | `look.grade = { lift: -0.08, gamma: 0.8, gain: 1.25 };` | 分别管暗部、中间、亮部 |
| 褪色老照片 | `look.grade = { lift: [0.1, 0.07, 0.12], gain: 0.9, saturation: 0.6 };` | |
| 纸纹 | `look.paper = { strength: 0.5, scale: 2 };` | 0.12 淡，0.5 明显 |
| 四角压暗 | `look.vignette = 0.5;` | |
| 胶片颗粒 | `look.grain = { amount: 0.35, size: 3 };` | 0.12 几乎看不出 |
| 景深 | `look.stage = { dof: { focus: 13, near: 3, far: 8, maxNear: 20, maxFar: 28 } };` | 对焦在 13 米；往前 3 米、往后 8 米虚到底 |

## 造型

### 山、树、草、船

植物都是一米左右高，自己放大。`mulberry(种子)` 换个数，长相就变。

```js
clear(); const R = mulberry(7), two = { side: THREE.DoubleSide };   // 叶子、船壳是薄片，两面都要画
put(spire(R, 4.6, 1.5, { steps: 5 }), '#8a86b8', [-3.6, 0, -2]);                                       // 尖峰：高、底半径
put(mesa(R, { cx: 0, cz: 0, rx: 1.7, rz: 1.1, yTop: () => 1.3, yBot: () => 0, dome: 0.1, seed: 3 }), '#b08a70', [3.8, 0, -1]);   // 平顶的石台；dome 大了就鼓成一块大石头
put(pineTree(5), '#3f6b4a', [-0.6, 0, 0], two).scale.setScalar(3.6);
put(fern(), '#4f8a3c', [1.5, 0, 1.6], two).scale.setScalar(1.6);
put(boatHull(3.4, 1.2, 0.8, 0.2), '#8a5a3a', [-2.4, 0.2, 2.6], two);                                   // 船壳：长、宽、高
```

### 鱼、瓶子、船身：给几处上下沿和半宽，中间自动接顺

```js
clear();
const body = profileBody({ xs: [-3, -2, 0, 1.8, 3], top: [0.35, 0.2, 1.1, 0.8, 0.05], bottom: [-0.35, -0.2, -0.9, -0.6, -0.05], width: [0.05, 0.15, 0.7, 0.55, 0.03], exp: [2, 2] });
put(loftRings(ringsAt(body.point, axisStations(-3, 3, 60), 48)), '#5f7fc0', [0, 1.8, 0], { side: THREE.DoubleSide });
```

### 树枝、触手、绳子：一头粗一头细的管子

```js
clear();
const path = new THREE.CatmullRomCurve3([[-4, 0, 0], [-2.5, 2.5, 0.5], [-0.5, 1.2, 0], [0.5, 3, -0.3]].map(p => new THREE.Vector3(...p)));
put(taperTube(path, 120, 16, u => 0.4 * (1 - u) + 0.04).g, '#6a4a38');   // u 从头到尾 0..1，返回那里的半径
```

### 一片草地，风一阵阵吹过去

```js
const uT = { value: 0 }, R = mulberry(6), n = 2600, o = new THREE.Object3D();
const blade = kind.make({ ...TOON, color: '#86a35a', side: THREE.DoubleSide, rimAmt: 0, uniforms: { uT }, vertexPars: 'uniform float uT;\n',
  vertexBegin: `{ vec3 at = vec3(instanceMatrix[3]); float w = sin(uT * 2.6 - at.x * 1.1 + at.z * 0.4); transformed.x += position.y * position.y * (0.25 + 0.3 * w); }` });
const grass = kind.bind(new THREE.InstancedMesh(tuft(3), blade, n), blade, { castShadow: false, outline: false });
for (let i = 0; i < n; i++) { o.position.set(R() * 14 - 7, 0, R() * 9 - 5); o.rotation.y = R() * 6.28; o.scale.setScalar(0.25 + R() * 0.3); o.updateMatrix(); grass.setMatrixAt(i, o.matrix); }
grass.frustumCulled = false; scene.add(grass); tick.push(s => { uT.value = s; });
```

### 草撒在起伏的坡上

```js
clear(); const R = mulberry(11), hill = new THREE.SphereGeometry(3.5, 64, 24, 0, Math.PI * 2, 0, Math.PI / 2).scale(1, 0.5, 0.8);
put(hill, '#9c8a60');
const spot = samplersOn(hill, { w: new Float32Array(hill.attributes.position.count).fill(1) })('w', 5), p = new THREE.Vector3(), up = new THREE.Vector3();
const items = Array.from({ length: 500 }, () => { spot.sample(p, up); return { m: placeOnSurface(p, up, { yaw: R() * 6.28, scale: new THREE.Vector3().setScalar(0.35 + R() * 0.25) }), c: R() < 0.5 ? '#5f8a3a' : '#88a84a' }; });
scene.add(instanced(tuft(3), kind.make({ ...TOON, color: '#ffffff', side: THREE.DoubleSide, rimAmt: 0 }), items, 'grass', { bind: (m, mat) => kind.bind(m, mat, { outline: false }) }));
```

### 挖洞、拼接

写成 `assets/arch.for3d`（这里 z 朝上）：

```
arch = box(3, 0.8, 3, at=(0,0,1.5))
  | cut(box(1.4, 2, 1.4, at=(0,0,0.7)))
  | cut(cyl(0.7, 2, axis=y, at=(0,0,1.4)))
  | cut(cyl(0.25, 2, axis=y, at=[(-1.05,0,2.4), (1.05,0,2.4)]))
```

```sh
beiming for3d eval --scene --out films/my-film/assets/arch.glb films/my-film/assets/arch.for3d
```

生成的 `.glb` 照「现成模型」放进来，把 `toNonIndexed` 那句打开，棱角才是利的。

## 现成模型

`.glb` 自带的材质没有墨线、没有影子，要换成卡通材质：

```js
clear();
const model = (await new GLTFLoader().loadAsync(new URL('../assets/model.glb', import.meta.url).href)).scene;
model.traverse(o => { if (!o.isMesh) return;
  // o.geometry = o.geometry.toNonIndexed(); o.geometry.computeVertexNormals();   // 机械、建筑要硬棱角时打开
  const s = o.material, m = kind.make({ ...TOON, color: s.map ? '#ffffff' : s.color, map: s.map, side: s.side, rimAmt: 0 });   // 原来的贴图当底色
  m.alphaTest = s.alphaTest; kind.bind(o, m); });
model.scale.setScalar(2.6 / new THREE.Box3().setFromObject(model).getSize(new THREE.Vector3()).y); scene.add(model);   // 高 2.6 米
```

模型里带骨骼动画的：

```js
clear();
const file = await new GLTFLoader().loadAsync(new URL('../assets/figure.glb', import.meta.url).href);
file.scene.traverse(o => { if (o.isMesh) { kind.bind(o, kind.make({ ...TOON, color: '#ffffff', map: o.material.map, rimAmt: 0 })); o.frustumCulled = false; } });
scene.add(file.scene);
const mixer = new THREE.AnimationMixer(file.scene); file.animations.forEach(a => mixer.clipAction(a).play());
tick.push(s => mixer.setTime(s));   // 用 setTime 跳到第几秒；写成一帧帧 update，单独出一张图时姿势就错了
```

## 会动的

### 手绘动画的节奏：一张画停两帧

```js
tick.push((s, f) => { ball.position.x = -2.9 + heldTime(f, 2) * 0.6; });   // 2 是一张停两帧，3 更顿，1 是每帧都动
```

### 人走路，边走边转头

零件搭的人，远景、中景够用，近景看着像木偶。

```js
clear();
const CLOTH = '#5b6b9a', SKIN = '#e8c3a4', man = joint(scene, 0, 0, 0), hips = joint(man, 0, 0.95, 0), head = joint(hips, 0, 0.78, 0);
const limb = (r, len) => new THREE.CapsuleGeometry(r, len, 6, 16).translate(0, -len / 2, 0);   // 原点在关节上
part(hips, new THREE.LatheGeometry([[0.28, -0.12], [0.2, 0.18], [0.17, 0.3], [0.22, 0.5], [0.2, 0.6], [0.11, 0.66], [0.05, 0.68]].map(p => new THREE.Vector2(...p)), 40), CLOTH, [0, 0, 0]);   // 长衫：一条轮廓转一圈
part(hips, new THREE.CylinderGeometry(0.05, 0.06, 0.16, 16), SKIN, [0, 0.72, 0]);
part(head, new THREE.SphereGeometry(0.15, 32, 24), SKIN, [0, 0.1, 0]);
part(head, new THREE.SphereGeometry(0.162, 32, 16, 0, Math.PI * 2, 0, Math.PI * 0.42).rotateX(-0.35), '#2e2b4a', [0, 0.11, 0]);
part(head, new THREE.ConeGeometry(0.022, 0.06, 12).rotateX(Math.PI / 2), '#d9ae90', [0, 0.06, 0.165]);
for (const x of [-1, 1]) part(head, new THREE.SphereGeometry(0.017, 12, 8), '#2a2d52', [x * 0.055, 0.1, 0.142]);
const legs = [-1, 1].map(x => { const hip = joint(hips, x * 0.1, -0.05, 0), knee = joint(hip, 0, -0.42, 0);
  part(hip, limb(0.075, 0.38), '#35365a', [0, 0, 0]); part(knee, limb(0.065, 0.38), '#35365a', [0, 0, 0]); part(knee, new THREE.BoxGeometry(0.13, 0.08, 0.24), '#2a2438', [0, -0.44, 0.05]); return { hip, knee, x }; });
const arms = [-1, 1].map(x => { const up = joint(hips, x * 0.23, 0.55, 0), low = joint(up, 0, -0.3, 0); up.rotation.z = x * 0.12;
  part(up, limb(0.052, 0.27), CLOTH, [0, 0, 0]); part(low, limb(0.043, 0.25), CLOTH, [0, 0, 0]); part(low, new THREE.SphereGeometry(0.05, 16, 12), SKIN, [0, -0.3, 0]); return { up, low, x }; });
cam = () => { camera.position.set(0, 1.5, 7); camera.lookAt(0, 0.95, 0); };
tick.push((s, f) => { const w = s * Math.PI * 2 * 0.9;   // 一秒走 0.9 个来回；它和下面的 0.75 米每秒要配着改，不然脚底打滑
  man.position.x = -2 + s * 0.75; man.rotation.y = Math.PI / 2; hips.position.y = 0.95 + 0.025 * Math.cos(2 * w);
  for (const { hip, knee, x } of legs) { const p = w + (x > 0 ? Math.PI : 0); hip.rotation.x = -0.45 * Math.sin(p); knee.rotation.x = 0.8 * Math.max(0, Math.cos(p)); }
  for (const { up, low, x } of arms) { const p = w + (x > 0 ? 0 : Math.PI); up.rotation.x = -0.35 * Math.sin(p); low.rotation.x = -0.3; }
  head.rotation.y = -1.1 * ss(seg(f, 30, 54)); });
```

### 猫狗一类的四足动物

```js
clear();
const FUR = '#c9955f', dog = joint(scene, 0, 0, 0), head = joint(dog, 0.62, 1.02, 0), V = (...p) => new THREE.Vector3(...p);
const trunk = profileBody({ xs: [-0.6, -0.4, 0, 0.35, 0.55], top: [0.72, 0.88, 0.84, 0.92, 0.86], bottom: [0.62, 0.5, 0.52, 0.42, 0.66], width: [0.05, 0.21, 0.18, 0.22, 0.08], exp: [2, 2] });
const skin = loftRings(ringsAt(trunk.point, axisStations(-0.6, 0.55, 40), 32), { startCap: { p: V(-0.62, 0.67, 0) }, endCap: { p: V(0.57, 0.76, 0) } }); skin.computeVertexNormals();
part(dog, skin, FUR, [0, 0, 0]); part(head, new THREE.SphereGeometry(0.19, 32, 24), FUR, [0, 0, 0]);
part(head, new THREE.CapsuleGeometry(0.085, 0.12, 8, 16).rotateZ(Math.PI / 2), '#e8c9a0', [0.19, -0.05, 0]); part(head, new THREE.SphereGeometry(0.04, 16, 12), '#2a2438', [0.33, -0.03, 0]);
for (const z of [-1, 1]) { part(head, new THREE.ConeGeometry(0.075, 0.2, 4), '#8a5c3b', [-0.03, 0.2, z * 0.11]).rotation.x = z * 0.35; part(head, new THREE.SphereGeometry(0.026, 12, 8), '#2a2438', [0.155, 0.05, z * 0.09]); }
const legs = [[0.38, 1, 0], [0.38, -1, 1], [-0.4, 1, 1], [-0.4, -1, 0]].map(([x, z, half]) => { const g = joint(dog, x, 0.62, z * 0.12);
  part(g, new THREE.CylinderGeometry(0.075, 0.048, 0.58, 16).translate(0, -0.29, 0), FUR, [0, 0, 0]); part(g, new THREE.SphereGeometry(0.065, 16, 12), '#e8c9a0', [0.02, -0.57, 0]); return { g, half }; });
const tail = joint(dog, -0.56, 0.74, 0);
part(tail, taperTube(new THREE.CatmullRomCurve3([V(0, 0, 0), V(-0.24, 0.12, 0), V(-0.3, 0.36, 0), V(-0.2, 0.5, 0)]), 24, 12, u => 0.07 * (1 - 0.6 * u)).g, FUR, [0, 0, 0]);
dog.rotation.y = -0.5; cam = () => { camera.position.set(0, 1.5, 5); camera.lookAt(0, 0.7, 0); };
tick.push(s => { for (const { g, half } of legs) g.rotation.z = 0.35 * Math.sin(s * 7 + half * Math.PI); tail.rotation.x = 0.5 * Math.sin(s * 9); head.rotation.y = 0.5 * Math.sin(s * 1.6); });
```

### 衣摆、长发被风吹

```js
clear(); const uT = { value: 0 }, man = joint(scene, 0, 0, 0), ROBE = '#8a4f6a';
const wind = (top, len, amp) => ({ side: THREE.DoubleSide, uniforms: { uT }, vertexPars: 'uniform float uT;\n',   // 从多高开始飘、飘的那段多长、飘多远
  vertexBegin: `{ float h = clamp((${top.toFixed(3)} - position.y) / ${len.toFixed(3)}, 0.0, 1.0);
    transformed.x += h * h * ${amp.toFixed(3)} * (0.6 + 0.4 * sin(uT * 4.0 - h * 4.0 + position.z * 6.0)); transformed.z += h * h * ${(amp * 0.3).toFixed(3)} * sin(uT * 5.3 - h * 5.0 + position.x * 9.0); }` });
part(man, new THREE.CylinderGeometry(0.2, 0.55, 1.3, 64, 24, true), ROBE, [0, 0.75, 0], wind(0.65, 1.3, 0.55));
part(man, new THREE.CapsuleGeometry(0.17, 0.2, 8, 24), ROBE, [0, 1.32, 0]); part(man, new THREE.SphereGeometry(0.22, 32, 24), '#e8c3a4', [0, 1.68, 0]);
for (let i = 0; i < 28; i++) { const a = Math.PI * (0.55 + 0.9 * i / 27), x = 0.23 * Math.sin(a), z = 0.23 * Math.cos(a);
  const c = new THREE.CatmullRomCurve3([[0, 1.9, 0], [x, 1.78, z], [x * 1.15, 1.45, z * 1.15], [x * 1.2, 1.05 - 0.1 * (i % 3), z * 1.2]].map(p => new THREE.Vector3(...p)));
  part(man, taperTube(c, 32, 8, u => 0.035 * (1 - 0.85 * u)).g, '#2e2b4a', [0, 0, 0], wind(1.75, 0.7, 0.45)); }
cam = () => { camera.position.set(0.6, 1.6, 5); camera.lookAt(0.2, 1.1, 0); };
tick.push(s => { uT.value = s; });
```

### 水面和倒影

```js
ground.visible = false;
const water = new Reflector(new THREE.PlaneGeometry(80, 80), { textureWidth: W, textureHeight: H, color: '#3d4a78', shader: {
  uniforms: { color: { value: null }, tDiffuse: { value: null }, textureMatrix: { value: null }, uT: { value: 0 } },
  vertexShader: `uniform mat4 textureMatrix; varying vec4 vUv; varying vec3 vW; void main(){ vUv = textureMatrix * vec4(position, 1.0); vW = (modelMatrix * vec4(position, 1.0)).xyz; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
  fragmentShader: `uniform vec3 color; uniform sampler2D tDiffuse; uniform float uT; varying vec4 vUv; varying vec3 vW;
void main(){ float w = sin(vW.z * 9.0 + uT * 2.5 + sin(vW.x * 1.7)) * sin(vW.z * 4.3 - uT * 1.7 + vW.x * 2.1);
  vec4 uv = vUv; uv.x += w * 0.012 * uv.w;                          // 水纹把倒影切碎，0.012 是切多碎
  vec3 c = mix(texture2DProj(tDiffuse, uv).rgb, color, 0.4);        // 0.4 是水自己的颜色占多少
  gl_FragColor = vec4(c + 0.1 * smoothstep(0.75, 0.95, w), 1.0); }` } });
water.rotation.x = -Math.PI / 2; scene.add(water); tick.push(s => { water.material.uniforms.uT.value = s; });
```

### 雨、雪

```js
const R = mulberry(3), n = 1400, o = new THREE.Object3D();
const drops = new THREE.InstancedMesh(new THREE.PlaneGeometry(0.014, 0.45), new THREE.MeshBasicMaterial({ color: '#eef2ff', transparent: true, opacity: 0.55, depthWrite: false }), n);
const from = Array.from({ length: n }, () => [R() * 16 - 8, R() * 7, R() * 12 - 6]); drops.frustumCulled = false; scene.add(drops);
tick.push(s => { from.forEach(([x, y, z], i) => { const h = ((y - s * 9) % 7 + 7) % 7;   // 一秒落 9 米，落到地又从 7 米高处来
  o.position.set(x + (7 - h) * 0.12, h, z); o.rotation.z = 0.12; o.updateMatrix(); drops.setMatrixAt(i, o.matrix); }); drops.instanceMatrix.needsUpdate = true; });
```

```js
const R = mulberry(5), n = 900, o = new THREE.Object3D();
const flakes = new THREE.InstancedMesh(new THREE.CircleGeometry(1, 8), new THREE.MeshBasicMaterial({ color: '#ffffff', transparent: true, opacity: 0.9, depthWrite: false }), n);
const from = Array.from({ length: n }, () => [R() * 16 - 8, R() * 7, R() * 12 - 6, 0.012 + R() * 0.025, R() * 6.28]); flakes.frustumCulled = false; scene.add(flakes);
tick.push(s => { from.forEach(([x, y, z, r, a], i) => { o.position.set(x + 0.25 * Math.sin(s * 1.3 + a), ((y - s * (0.3 + r * 12)) % 7 + 7) % 7, z);
  o.scale.setScalar(r); o.quaternion.copy(camera.quaternion); o.updateMatrix(); flakes.setMatrixAt(i, o.matrix); }); flakes.instanceMatrix.needsUpdate = true; });
```

### 落叶

```js
const R = mulberry(11), n = 120, o = new THREE.Object3D(), mat = kind.make({ ...TOON, color: '#ffffff', side: THREE.DoubleSide, rimAmt: 0 });
const leaves = kind.bind(new THREE.InstancedMesh(leaf({ L: 1, W: 0.55, seed: 2 }), mat, n), mat);
const from = Array.from({ length: n }, (_, i) => { leaves.setColorAt(i, new THREE.Color(['#d9642e', '#e0a030', '#a83a2a'][i % 3])); return [R() * 12 - 6, R() * 5, R() * 8 - 4, 0.16 + R() * 0.14, R() * 6.28]; });
leaves.frustumCulled = false; scene.add(leaves);
tick.push(s => { from.forEach(([x, y, z, k, a], i) => { o.position.set(x + s * 0.5 + 0.5 * Math.sin(s * 2 + a), ((y - s * 0.7) % 5 + 5) % 5, z);
  o.rotation.set(s * 2.3 + a, s * 1.1 + a, 1.2 * Math.sin(s * 3 + a)); o.scale.setScalar(k); o.updateMatrix(); leaves.setMatrixAt(i, o.matrix); }); leaves.instanceMatrix.needsUpdate = true; });
```

### 烟

```js
const L = canvasLayer(128, 128), g = L.ctx.createRadialGradient(64, 64, 8, 64, 64, 62), R = mulberry(9);
g.addColorStop(0, 'rgba(255,255,255,1)'); g.addColorStop(0.6, 'rgba(255,255,255,0.75)'); g.addColorStop(1, 'rgba(255,255,255,0)'); L.ctx.fillStyle = g; L.ctx.fillRect(0, 0, 128, 128);
const puffs = Array.from({ length: 26 }, (_, i) => { const p = new THREE.Sprite(new THREE.SpriteMaterial({ map: L.tex, color: '#ece6ee', depthWrite: false })); scene.add(p); return { p, a: i / 26, j: R() - 0.5 }; });
tick.push(s => { for (const { p, a, j } of puffs) { const u = (a + s * 0.22) % 1;   // 一团烟从冒出到散掉，0..1
  p.position.set(3.3 + 1.4 * u * u + j * 0.5 * u, 3.4 + 3 * u, j * 0.4); p.scale.setScalar(0.35 + 1.3 * u); p.material.opacity = 0.8 * Math.min(1, u * 8) * (1 - u); p.material.rotation = j * 6 + s * j; } });
```

### 火堆

```js
clear(); night(); const uT = { value: 0 }, R = mulberry(4);
for (const a of [0.5, -0.5, 1.57]) put(new THREE.CylinderGeometry(0.09, 0.09, 1.1, 12).rotateZ(Math.PI / 2), '#5a3a2a', [0, 0.1, 0]).rotation.y = a;
[['#e0431f', 1.0, 1.8, 0], ['#ff8c2a', 0.72, 1.35, 3.1], ['#ffe08a', 0.4, 0.85, 7.7]].forEach(([c, w, h, k], i) => {   // 三层火舌：颜色、宽、高
  const m = new THREE.Mesh(new THREE.PlaneGeometry(w, h).translate(0, h / 2, 0), new THREE.ShaderMaterial({ transparent: true, depthWrite: false, uniforms: { uT, c: { value: new THREE.Color(c) }, k: { value: k } },
    vertexShader: 'varying vec2 v; void main(){ v = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
    fragmentShader: `uniform float uT, k; uniform vec3 c; varying vec2 v;
void main(){ float y = v.y, x = (v.x - 0.5) * 2.0 + y * (0.35 * sin(y * 7.0 - uT * 9.0 + k) + 0.2 * sin(y * 13.0 - uT * 14.0 + k * 2.0));
  float edge = (1.0 - y) * (0.75 + 0.25 * sin(y * 17.0 - uT * 12.0 + k + v.x * 9.0)) * smoothstep(0.0, 0.18, y + 0.05), a = smoothstep(0.0, 0.04, edge - abs(x));
  if (a < 0.01) discard; gl_FragColor = vec4(c, a);
  #include <colorspace_fragment>
}` })); m.position.set(0, 0.1, 0.01 * i); m.renderOrder = 5 + i; scene.add(m); });
const sparks = Array.from({ length: 40 }, () => { const m = new THREE.Mesh(new THREE.CircleGeometry(0.015, 6), new THREE.MeshBasicMaterial({ color: '#ffd27a' })); scene.add(m); return { m, x: R() - 0.5, a: R() }; });
const fire = { pos: [0, 0.9, 0.3], color: '#ff9040', range: 6, intensity: 3, glow: 1.5, soft: 0.35, step1: 0.62, step2: 0.2 };   // 照亮周围；glow 越大，照到的地方越暖；火灭时 intensity、glow 都写 0
look.stage = { lights: [fire] };
cam = () => { camera.position.set(0, 1.8, 8); camera.lookAt(0, 0.9, 0); };
tick.push(s => { uT.value = s; fire.intensity = 3 + 0.7 * Math.sin(s * 13) * Math.sin(s * 7.3);
  for (const { m, x, a } of sparks) { const u = (a + s * 0.6) % 1; m.position.set(x * 0.6 + 0.3 * Math.sin(u * 9 + a * 30), 0.4 + 2.6 * u, 0.05); m.scale.setScalar(1 - u); m.quaternion.copy(camera.quaternion); } });
```

### 云

```js
scene.background.set('#7fa3d6'); const R = mulberry(8), mat = kind.make({ ...TOON, color: '#f4eef4', shade1: '#c3bfdd', shade2: '#a9a6cc', step1: 0.6, rimAmt: 0 });
const clouds = [[-5, 4.6, -9, 1], [3, 3.9, -10, 1.3], [8, 5.4, -12, 0.8]].map(([x, y, z, k]) => { const g = joint(scene, x, y, z); g.scale.setScalar(k);   // 位置、大小
  for (let i = 0; i < 11; i++) { const r = 0.45 + R() * 0.55, u = i / 10 - 0.5, m = kind.bind(new THREE.Mesh(new THREE.SphereGeometry(r, 32, 24), mat), mat, { castShadow: false, receiveShadow: false });
    m.position.set(u * 4.2, r * 0.35 - Math.abs(u) * 0.3, R() * 0.6); m.scale.y = 0.75; m.userData.outlineGroup = 'cloud' + x; g.add(m); }   // 同一组只描外轮廓
  return { g, x }; });
tick.push(s => clouds.forEach((c, i) => { c.g.position.x = c.x + s * (0.25 + 0.1 * i); }));
```

### 星空

```js
night(); const R = mulberry(12), n = 700, o = new THREE.Object3D(), c = new THREE.Color();
const stars = new THREE.InstancedMesh(new THREE.CircleGeometry(1, 8), new THREE.MeshBasicMaterial({ fog: false }), n);
const from = Array.from({ length: n }, () => [R() * 60 - 30, R() * 22 - 4, R() ** 6, R() * 6.28]); stars.frustumCulled = false; scene.add(stars);
tick.push(s => { from.forEach(([x, y, k, a], i) => { o.position.set(x, y, -30); o.scale.setScalar(0.02 + 0.09 * k); o.quaternion.copy(camera.quaternion); o.updateMatrix(); stars.setMatrixAt(i, o.matrix);
  stars.setColorAt(i, c.set('#fff2d8').multiplyScalar(0.55 + 0.45 * Math.sin(s * 3 + a * 7))); }); stars.instanceMatrix.needsUpdate = true; stars.instanceColor.needsUpdate = true; });
```

## 镜头

`cam` 每帧调一次，`u` 是这一镜走到哪了（0..1）。`ss5(u)` 两头慢中间快，`eo(u)` 一上来快慢慢停，`ei(u)` 慢慢起越来越快，直接用 `u` 是匀速。

| 运镜 | 写法 |
|---|---|
| 推近 | `cam = u => { const e = ss5(u); camera.position.set(0, 4.2 - 1.8 * e, 13 - 6 * e); camera.lookAt(0, 1.3, 0); };` |
| 拉远 | `cam = u => { const e = ss5(u); camera.position.set(0, 2.2 + 3 * e, 7 + 9 * e); camera.lookAt(0, 1.3, 0); };` |
| 摇（原地转头） | `cam = u => { camera.position.set(0, 3, 13); camera.lookAt(-4 + 8 * ss5(u), 1.3, 0); };` |
| 俯仰 | `cam = u => { camera.position.set(0, 2, 12); camera.lookAt(0, -1 + 5 * ss5(u), 0); };` |
| 平移 | `cam = u => { const x = -4 + 8 * ss5(u); camera.position.set(x, 3, 13); camera.lookAt(x, 1.3, 0); };` |
| 跟着走 | `cam = () => { const x = ball.position.x; camera.position.set(x, 2.4, 9); camera.lookAt(x, 1.2, 0); };`（要跟的东西在 `tick` 里动，镜头会慢一帧，看不出来） |
| 绕着转 | `cam = u => { const a = -0.7 + 1.4 * ss5(u); camera.position.set(13 * Math.sin(a), 4, 13 * Math.cos(a)); camera.lookAt(0, 1.3, 0); };` |
| 升起来 | `cam = u => { camera.position.set(0, 0.8 + 7 * ss5(u), 12); camera.lookAt(0, 1.3, 0); };` |
| 先停一秒再推 | `cam = (u, f) => { const e = ss5(seg(f, shot.in + 24, shot.in + 96)); camera.position.set(0, 4.2 - 1.8 * e, 13 - 6 * e); camera.lookAt(0, 1.3, 0); };` |

换镜是硬切；要叠化，把 `main.js` 开头的 `XF` 改成帧数（12 帧是半秒）。

整片没有动态模糊。要一张带拖影的静帧，时刻写秒：

```sh
node engine/render/still.mjs films/my-film 1.5 --samples 8 --shutter 0.8 --out films/my-film/out/blur
```

### 手绘背景，分几层，镜头一动就有前后

```js
clear(); ground.visible = false; scene.background.set('#e9c9c4');
cam = u => { camera.position.set(-1.5 + 3 * u, 2, 10); camera.rotation.set(0, 0, 0); };
cam(0.5); camera.updateMatrixWorld();   // 摆背景之前，镜头先站到中间那个位置
const paint = (color, base, amp, k) => { const L = canvasLayer(2048, 512), c = L.ctx; c.fillStyle = color; c.beginPath(); c.moveTo(0, 512);   // 换成自己的画：往 c 上画
  for (let x = 0; x <= 2048; x += 16) c.lineTo(x, base + amp * Math.sin(x / 2048 * k * 6.28 + k) * Math.sin(x / 190 + k)); c.lineTo(2048, 512); c.fill(); return L.tex; };
[['#a79ad6', 200, 110, 2, 200, 640], ['#6b62a0', 230, 130, 3, 60, 760], ['#2c2f58', 300, 90, 5, 16, 900]].forEach(([color, base, amp, k, far, y], i) => {
  const p = plate(paint(color, base, amp, k), i + 1); placeOnScreen(p, camera, DW, DH, DW / 2, y, DW * 1.6, far, 560); scene.add(p); });   // 屏幕上的中心、宽、离镜头几米、高；宽给 1.6 倍，移动时不露边
```

## 片名和字

字画在最上面，不受笔触、辉光影响。**改了字要改 `film.json` 的 `texts`，再重新生成字体**：`beiming fonts subset films/my-film`。字和后面颜色的对比不到 3 比 1，质检会拦；3 到 4.5 之间只提醒。说「对比度没测到」时：`film check` 里的不用管，成片质检会再量；成片质检还这么说，打开那一帧看，字和背景几乎同色就换颜色，画在三维画面里的字照「招牌」那节认 `notext`。

`main.js` 里「片名」两条线之间是洇墨。换成一笔一笔写出来：

```js
// main.js 换掉片名那一段
const title = FILM.texts[0], from = FILM.events.find(e => e.id === 'title-in').frame;
const size = 170 * K, font = fontSpec(400, size, [title.font]), X = 130 * K, Y = 210 * K, INK = [42, 45, 82];
const G = [...title.text].map((ch, i) => buildAutoBrushGlyph(ch, { font, size, span: [i * 0.6, i * 0.6 + 0.55] }));   // 每个字从第几秒写到第几秒
words.push({ ...title, from, box: [X, Y - size / 2, G.length * size * 1.05, size],
  draw: (ctx, f) => G.forEach((g, i) => { paintBrushGlyph(g, (f + 1) / fps, { rgb: INK }); ctx.drawImage(g.out, X + i * size * 1.05, Y - g.size / 2); }) });
```

笔画是从字形里猜的，先后只猜到部件（先左后右、先上后下），**写完要逐字看一遍**；走之、国字框、门字框这类包围结构猜不对。改法是给 `buildAutoBrushGlyph` 传 `order`：每项写第几条骨架，或 `[第几条, 从哪, 到哪, 要不要掉头]`（从哪、到哪是 0 到 1），没列到的骨架不走笔（它那块墨跟着最近的一笔一起出来）。第几条是哪一笔，这样看：

```js
// main.js 临时加在上面那段后面，出一张写完的静帧看序号，看完删掉；import 里加上 extractGlyphStrokes（和 buildAutoBrushGlyph 同一个文件）
{ const S = [...title.text].map(ch => extractGlyphStrokes(ch, { font, size }).strokes), w = words.at(-1), draw = w.draw;
  w.draw = (ctx, f) => { draw(ctx, f); ctx.font = `${24 * K}px sans-serif`; ctx.fillStyle = '#d00';
    S.forEach((strokes, i) => strokes.forEach((s, n) => ctx.fillText(n, X + i * size * 1.05 + G[i].size / 2 + s[0][0] * size, Y + s[0][1] * size))); }; }
```

```js
// 上面那段的 G 换成这两行：「片」先写第 2 条；第 0 条拆两半写，后一半倒着走；最后第 1、3 条
const ORDER = { 片: [2, [0, 0, 0.5], [0, 0.5, 1, true], 1, 3] };
const G = [...title.text].map((ch, i) => buildAutoBrushGlyph(ch, { font, size, span: [i * 0.6, i * 0.6 + 0.55], order: ORDER[ch] }));
```

换成逐字动效：

```js
// main.js 换掉片名那一段
const title = FILM.texts[0], from = FILM.events.find(e => e.id === 'title-in').frame;
const size = 150 * K, font = fontSpec(400, size, [title.font]), X = 130 * K, Y = 70 * K;
const L = layoutText(title.text, { size, maxWidth: W - 2 * X, measure: canvasMeasure(font) }), glyphs = L.glyphs.map(g => ({ ...g, x: g.x + X, y: g.y + Y }));
words.push({ ...title, from, box: [X, Y, L.width, L.height], draw: (ctx, f) => drawKinetic(ctx, glyphs, { effect: 'bounce', p: seg(f, -1, 30), font, size, color: '#2a2d52' }) });
```

`effect` 能写：`bounce` 弹出来、`typewriter` 打字、`tracking` 字距收拢、`flip` 翻牌、`scramble` 乱码变成字、`neon` 霓虹闪亮、`inkBleed` 墨洇、`wave` 波浪、`blurFocus` 由糊变清、`maskWipe` 擦出、`pieceAssemble` 碎片拼成、`pieceReveal` 一块块显出来。

不用字体，自己一笔一笔画（字库里没有的写法、手写签名、图形一样的字）。只有这种才把 `film.json` 的 `texts` 写成 `[]`，只在这里报上去，不写 `font`，写上 `drawn: true`：

```js
// main.js 换掉片名那一段；每一笔是一条线，坐标在 200×200 的格子里
const from = FILM.events.find(e => e.id === 'title-in').frame, X = 130 * K, Y = 90 * K, S = 1.2 * K;
const PEN = ['M20 62 L180 58', 'M100 12 L100 190', 'M98 64 C84 120 54 158 16 180', 'M102 64 C116 120 146 158 186 180'].map(d => {   // 「木」的四笔
  const el = document.createElementNS('http://www.w3.org/2000/svg', 'path'); el.setAttribute('d', d); return { line: new Path2D(d), len: el.getTotalLength() }; });
words.push({ id: 'title', text: '木', drawn: true, from, box: [X, Y, 200 * S, 200 * S], draw: (ctx, f) => {
  ctx.translate(X, Y); ctx.scale(S, S); ctx.strokeStyle = '#2a2d52'; ctx.lineWidth = 17; ctx.lineCap = 'round';
  PEN.forEach(({ line, len }, i) => { const u = ss(seg(f, i * 8, i * 8 + 7)); if (u > 0) { ctx.setLineDash([len * u, len + 40]); ctx.stroke(line); } }); } });   // 一笔 7 帧，歇 1 帧
```

质检认不出这样画的字写得对不对，会请人看一眼。漏了 `drawn: true`、作品的字体里又没有这几个字，会被拦：它分不清是你画的，还是用了字体却没报。贴上来的字图（书法、标志）也写 `drawn: true`。以前照这份手册写的 `main.js`，`texts:` 那一行要照上面补上 `drawn`。

### 旁白、字幕：自动断行

先在 `film.json` 的 `texts` 里加一条 `{ "id": "line-1", "text": "…", "font": "BM Text" }`，再贴到 `main.js` 片名那段的后面：

```js
// main.js 加在片名那一段后面
{ const line = FILM.texts.find(x => x.id === 'line-1'), size = 52 * K, font = fontSpec(500, size, [line.font]), X = 130 * K, Y = 820 * K;
  const L = layoutText(line.text, { size, maxWidth: 900 * K, measure: canvasMeasure(font) });   // 最宽 900 像素，超了换行
  words.push({ ...line, from: 24, to: 120, box: [X, Y, L.width, L.height],                      // 第 24 帧出来，第 120 帧收掉；停几秒＝字数 ÷ 4.5 ＋ 1.5
    draw: ctx => { ctx.font = font; ctx.fillStyle = '#2a2d52'; for (const g of L.glyphs) ctx.fillText(g.ch, X + g.x, Y + g.y); } }); }
```

### 写在场景里的字：招牌、匾额

```js
clear(); const text = '茶馆', L = canvasLayer(1024, 512), c = L.ctx;
c.fillStyle = '#efe3c8'; c.fillRect(0, 0, 1024, 512); c.fillStyle = '#2a2d52'; c.font = '400 330px "BM Title"'; c.textAlign = 'center'; c.textBaseline = 'middle';
if (!new URLSearchParams(location.search).has('notext')) c.fillText(text, 512, 270);   // 质检带 notext 来取没有字的背景
const sign = new THREE.Mesh(new THREE.PlaneGeometry(4.8, 2.4), new THREE.MeshBasicMaterial({ map: L.tex })); sign.position.set(0, 2, 0); sign.rotation.y = 0.35; sign.userData.outline = true; scene.add(sign);
words.push({ id: 'sign', text, font: 'BM Title', from: shot.in, to: shot.out, draw() {}, box: () => {   // 算出它在画面上的位置，质检才知道这里有字
  camera.updateMatrixWorld(); sign.updateMatrixWorld();
  const p = [[-2.4, -1.2], [2.4, -1.2], [2.4, 1.2], [-2.4, 1.2]].map(([x, y]) => project(camera, W, H, sign.localToWorld(new THREE.Vector3(x, y, 0)))), xs = p.map(v => v.x), ys = p.map(v => v.y);
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys)]; } });
```

招牌上的字也要写进 `film.json` 的 `texts`，字体里才有它。凡是自己把字画进三维画面的（贴图、挤出的字形、笔画模型），网址带 `notext=1` 时只把字去掉、底板照画，不然质检量不出对比度。

## 声音

模版的声音是一口钟、一声落笔，挂在 `sun-break`、`title-in` 两个事件上：只改这两个事件的帧号，声音就跟着走。要自己配，把 `sound.py` 整个换掉：

```python
# sound.py 整个换成这份：每个声音挂在 film.json 的一个事件上
import json, os, sys
HERE = os.path.dirname(os.path.abspath(__file__)); sys.path.insert(0, os.path.join(HERE, '..', '..'))
import numpy as np, soundfile as sf
from engine.audio.dsp import SR, N, T, rng, pink, white, bp, lp, place, stereo, smoothstep, make_ir, reverb
from engine.audio import ambience, procedural as P, synth
from engine.audio.mixing import master_chain
film = json.load(open(os.path.join(HERE, 'film.json'), encoding='utf-8'))
FPS = film['output']['fps']; D = film['output']['frameCount'] / FPS; n, t = N(D), T(D)
at = {e['id']: e['frame'] / FPS for e in film['events']}   # 事件在第几秒：声音要和画面同一帧，就写 at['事件名']
mix = np.zeros((n, 2))
def put(sound, when, gain=1.0, pan=0.0):                   # 第几秒、多响、偏左 -1 偏右 1
    x = sound[0] if isinstance(sound, tuple) else sound
    place(mix, x / max(1e-9, np.abs(x).max()), when, gain, pan)
# ↓↓↓ 下面各种声音贴在这里 ↓↓↓
put(ambience.wind(D, 7, 'far'), 0, 0.12)
put(P.modal_impact('bronze_bell', dur=D - at['sun-break'], size_scale=3.0, damp_scale=0.28, key='F', seed=31), at['sun-break'], 0.5, 0.2)
put(P.modal_impact('wood_hollow', dur=0.3, hardness=0.7, seed=42), at['title-in'], 0.5, -0.3)
# ↑↑↑ 贴到这里为止 ↑↑↑
mix = reverb(mix, make_ir(rt=1.6, seed=5, length=min(2.0, D)), wet=0.18)
mix *= (smoothstep(0, 0.08, t) * (1 - smoothstep(D - 0.3, D, t)))[:, None]
out = os.environ.get('BEIMING_AUDIO_OUT') or os.path.join(HERE, 'out', 'mix.wav'); os.makedirs(os.path.dirname(out), exist_ok=True)
sf.write(out, master_chain(mix, target_lufs=-14.0, max_tp=-2.0)[0], SR, subtype='PCM_24')   # 峰值留到 −2：压成片时还会冒高一点，风声、拍翅能冒半分贝多
```

| 声音 | 写法 |
|---|---|
| 风：远、近、开阔 | `put(ambience.wind(D, 7, 'far'), 0, 0.12)`，`'far'` 换 `'close'`、`'open'` |
| 水：远处的、拍船的 | `put(ambience.water(D, 11, 'far'), 0, 0.15)`，`'far'` 换 `'hull'` |
| 钟、低沉的木鼓 | `put(P.modal_impact('bronze_bell', dur=3.6, size_scale=3.0, damp_scale=0.28, key='F', seed=31), 1.0, 0.5)`；`put(P.modal_impact('wood_hollow', dur=0.8, hardness=0.35, size_scale=4.0, damp_scale=0.8, seed=2), 1.0, 0.5)` |
| 八音盒，代替钢琴 | `for i, f in enumerate([523, 659, 784, 880]): put(synth.glass_tone(f, d=1.6, decay=0.45), 0.5 + i * 0.5, 0.3)` |
| 转场的呼声 | `put(P.aerodynamic_whoosh(dur=0.6, profile='whip', seed=3), 2.0, 0.4)` |
| 雷 | `put(P.thunder_strike(dur=4.0, distance_m=450, seed=1), 1.0, 0.6)` |
| 脚步 | `for i, w in enumerate(np.arange(0.2, D - 0.3, 0.55)): put(P.phisem_particles(dur=0.18, count=40, material='gravel', seed=i + 1), w, 0.3)` |
| 踩落叶 | 同上，`dur=0.7, count=60, material='dry_leaves'` |

`put` 两种返回值都认。要自己混（`mix += …`、接滤波）时注意：风、钟和木鼓、呼声、雷、脚步给回来的是一对，第一个才是声音（`x, gust = ambience.wind(D, 7)`）；水和八音盒直接就是声音。

引擎里没有现成的雨、鸟叫、火、弦乐，几行拼出来：

```python
# sound.py 贴在标记处：雨
r = rng(5); rain = np.stack([bp(white(n, r), 1500, 9000), bp(white(n, r), 1500, 9000)], 1) * 0.12
for w in r.uniform(0, D - 0.1, int(125 * D)):              # 每秒 125 颗水珠
    d = int(SR * 0.012); place(rain, bp(white(d, r), 2500, 8000) * np.exp(-np.arange(d) / (SR * 0.002)), w, r.uniform(0.2, 0.9), r.uniform(-1, 1))
put(rain, 0, 0.3)
# 鸟叫：三声一组
for w in (0.3, 0.46, 0.62):
    d = 0.11; tt = T(d); f = 3200 + 1400 * np.sin(np.pi * tt / d * 1.6); put(np.sin(2 * np.pi * np.cumsum(f) / SR) * np.sin(np.pi * tt / d) ** 2, w, 0.15, 0.4)
# 火：低低的呼呼声，加噼啪
put(lp(bp(pink(n, rng(8)), 100, 900), 700), 0, 0.15)
for i, w in enumerate(rng(9).uniform(0, D - 0.2, int(15 * D))): put(P.phisem_particles(dur=0.08, count=3, material='embers', seed=i + 1), w, 0.12)
# 弦乐：四个音叠着，一秒多才起来
s = sum(2 * ((t * f * k) % 1) - 1 for f in (130.81, 196.0, 261.63, 329.63) for k in (0.997, 1.0, 1.004)); put(stereo(lp(s, 1800) * smoothstep(0, 1.2, t)), 0, 0.2)
```

质检会量每个事件的声音对不对得上：比画面早 10 毫秒以上、晚一帧以上都过不了。两种情况要自己处理：

- 弦乐这类缓缓起来的，没有清楚的起点，在 `film.json` 的那个事件上写 `"sync": "soft"`，对不上只提醒；一直铺着的风声、低音写 `"none"`，不查。要对得准，就在那一帧再加一声短的当起点。
- 翅膀、衣料这类又轻又短的，被旁边的声音盖住就会量错，时间没动也可能一会儿说早、一会儿说晚。先把它调响、起头做快，或者让旁边的声音避开那一下。

最响的那一声前面留半秒安静，比把它调大更管用。整段很轻、只有一两下很响的片子，最后统一响度时会把那一下压回去，出声时会提醒压了多少分贝。这时再调大它没有用：给它接一段余响，再把别的声音调低一半：

```python
# sound.py 贴在标记处：给 title-in 那一声接一段低沉的余响
d = 1.4; put(lp(pink(N(d), rng(3)), 600) * np.exp(-T(d) / 0.35), at['title-in'], 0.4)
```

钢琴、真的弦乐要录音素材，引擎里没有。

## 写了没反应

- **东西没出现**：不是用 `put`、`part` 放的，要自己 `scene.add`；`check` 说「形状算坏了」，是造型函数少写了参数，或者参数名写错了。
- **整块地面、整面墙发白**：给了边缘光，改成 `rimAmt: 0`。
- **改灯的颜色、加点光源、加环境光，画面不变**：卡通材质不认，见「光」。
- **线的颜色不对**：写颜色时一起写 `darken: 9`。
- **遮蔽图没效果**：要同时写 `aoIntensity: 1`。
- **光束是一片噪点**：光束后面要有墙接着。
- **单独出一张图和整片里那一帧不一样**：有东西在一帧帧累加（`x += …`、`mixer.update`），改成按 `s` 或 `f` 直接算。
- **单色背景变样了**：背景也过后期。只想要平的底色，关掉 `kuwahara`、`paper`、`grain`、`vignette`。
