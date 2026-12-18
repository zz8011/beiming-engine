// 北冥引擎 · 离屏出片 · 影片外壳：engine/stage/film.js 的对应。渲染器设置、设计尺寸缩放、按帧切镜头、最上层的 2D 显示层。
// 选镜头与局部帧号、设计画幅、文字框规范化直接用 engine/stage/film.js 的纯函数（shotTable / designFit / normalizeTexts），帧率写进
// engine/core/clock.js 的 setFilmFps——镜头代码里的 frameOf / hold / heldTime 与页面上逐位同义。
//
//   await createFilm({ THREE, TSL, renderer, pipeline, width, height, designWidth, designHeight, fit, shadows })   前五项就是宿主给 build 的同名参数 → { renderer, overlay, ctx, W, H, K, DW, DH, design, fit, work }
//     width × height 是宿主的画幅；shadows 阴影贴图类型（默认 PCFShadowMap，false = 不开）。r187 已删掉 PCFSoftShadowMap（A 路线外壳用的那种），
//     主光的滤波由 tsl/toon.js 的 useR170Shadow 换成与 r170 PCFSoft 同式，类型只决定深度纹理的过滤方式，见那里的说明
//     overlay / ctx   显示层画布（@napi-rs/canvas，Skia）与它的 2D 上下文；坐标同 A 路线（实际像素，左上原点）
//   film.work({ dur, fps, shots, look, draw, texts, stateKey }) → 作品模块的返回值 { render(f), texts(f), stateKey?(f), dispose() }
//     shots   同 film.run：[{ in, out?, shot, id? }]（film.json v2 原样）或 [{ at, shot }]；镜头 = { scene, camera, update(t, f, ctx), look(t, ctx) }
//     look    tsl/look.js 的 createLook 实例；每帧 look.render(scene, camera, 镜头的后期参数)。有 bindFps 的（createLook 的实例都有）
//             在这里绑上本片帧率：createLook 没写 fps 时，颗粒与墨线按本片帧率换种子
//     draw(ctx, t, shot, sctx)   每帧在清空的显示层上画；显示层按 sRGB 数值「盖」在后期结果上（同浏览器合成两块画布），不过后期；无绘制调用或返回 false 时走无叠图输出，连续空帧不清画布、不读回/上传全幅纹理
//     texts(t)  该时刻的文字（页面约定的 TEXTS），work.texts(f) 交出规范化之后的条目
//     stateKey(f)  可选：返回 string 时，yuv420p 下相邻帧 key 相同将跳过 render(f) 与 clock.tick 直接复用上一帧 YUV；返回 null / 非 string 不复用
// 页面约定里给渲染器的 window.DUR / READY / 预热，这里没有：帧数由宿主的 --frames 决定，着色器在第一帧编译。
import { shotTable, designFit, normalizeTexts } from '../stage/film.js';
import { setFilmFps, frameOf, REF_FPS } from '../core/clock.js';
import { mergeParams } from '../style/index.js';
import { loadCanvasIso } from './io.mjs';
import { markGpu } from './gputimer.mjs';

export async function createFilm({ THREE, TSL, renderer, pipeline, width: W, height: H, designWidth, designHeight, fit, shadows = THREE.PCFShadowMap } = {}) {
  const { createCanvas } = await loadCanvasIso();
  const { texture, ivec2, vec4, mix, screenCoordinate, sRGBTransferEOTF, uniform } = TSL;
  renderer.toneMapping = THREE.NoToneMapping;   // 保色板（同 A 路线外壳）；宿主的目标已是 sRGB
  renderer.shadowMap.enabled = shadows !== false;
  if (shadows !== false) renderer.shadowMap.type = shadows;
  const F = designFit({ width: W, height: H, designWidth, designHeight, fit });

  const overlay = createCanvas(W, H), ctx = overlay.getContext('2d');
  overlay.__bmOverlay = true;
  let drawCalls = 0;
  for (const name of ['fillText', 'strokeText', 'fillRect', 'strokeRect', 'drawImage', 'fill', 'stroke', 'putImageData']) {
    const orig = ctx[name];
    if (typeof orig !== 'function') continue;
    ctx[name] = function (...args) { drawCalls++; return orig.apply(this, args); };
  }
  let saveDepth = 0;
  if (typeof ctx.save === 'function' && typeof ctx.restore === 'function') {
    const origSave = ctx.save;
    const origRestore = ctx.restore;
    ctx.save = function (...args) { saveDepth++; return origSave.apply(this, args); };
    ctx.restore = function (...args) {
      if (saveDepth > 0) saveDepth--;
      return origRestore.apply(this, args);
    };
  }
  // 显示层贴图：上传时才读画布；行序自上而下，按屏幕坐标逐像素取（不翻 y、不插值）；数值就是 sRGB，不做色彩空间换算
  const ovTex = new THREE.DataTexture(null, W, H, THREE.RGBAFormat);
  let overlayPixels;
  const readOverlay = () => {
    const { data } = ctx.getImageData(0, 0, W, H);
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  };
  Object.defineProperty(ovTex.image, 'data', {
    get: () => overlayPixels ?? readOverlay(),
    configurable: true,
  });
  ovTex.colorSpace = THREE.NoColorSpace; ovTex.minFilter = ovTex.magFilter = THREE.NearestFilter; ovTex.generateMipmaps = false; ovTex.needsUpdate = true;

  function work({ dur, fps, shots, look, draw = null, overlayCache = null, texts = null, events = null, timeline = null, stateKey = null }) {
    if (stateKey != null && typeof stateKey !== 'function') throw new TypeError(`film.work 的 stateKey 必须是函数或 null，收到 ${typeof stateKey}`);
    const rate = setFilmFps(fps ?? REF_FPS);
    look.bindFps?.(rate);
    const table = shotTable(shots, { fps: rate, dur });
    const ov = texture(ovTex).load(ivec2(screenCoordinate.xy));
    const overlayOn = uniform(0);
    const pipe = draw ? vec4(sRGBTransferEOTF(mix(look.node.rgb, ov.rgb, ov.a.mul(overlayOn))), 1) : look.output;
    const post = pipeline(pipe);
    let dirty = false;   // 画布上可能有上一帧画的内容（与「这帧叠不叠图」分开跟踪）
    const workTexts = f => (texts ? normalizeTexts(texts(Math.min(f / rate, dur - 1e-6))) : []);
    return {
      dur,
      depthBuffer: false,   // 宿主只接收全屏合成；场景深度保存在 look 的内部目标。
      ...(events ? { events } : {}),
      ...(timeline ? { timeline } : {}),
      ...(stateKey ? { stateKey } : {}),
      render(f) {
        const t = Math.min(f / rate, dur - 1e-6);
        const { entry, ctx: sctx } = table.at(t, frameOf(t, rate));
        const S = entry.shot;
        S.update(t, frameOf(t, rate), sctx);
        const rawLook = S.look(t, sctx);
        look.render(S.scene, S.camera, globalThis.__LOOKDEV ? mergeParams(rawLook, globalThis.__LOOKDEV) : rawLook);
        if (draw) {
          markGpu(renderer, 'overlay');   // 显示层在 CPU 上画，这一段是 GPU 等它的时间
          ctx.setTransform(1, 0, 0, 1, 0, 0);
          ctx.globalAlpha = 1;
          ctx.globalCompositeOperation = 'source-over';
          if (dirty) { ctx.clearRect(0, 0, W, H); dirty = false; }
          drawCalls = 0;
          let result = false;
          const cache = globalThis.__BMQA_OFFSCREEN ? null : overlayCache;
          const previous = overlayPixels;
          overlayPixels = cache?.get(t);
          if (!overlayPixels && globalThis.__BMQA_OFFSCREEN?.hide !== 'layer') {
            const baseDepth = saveDepth;
            ctx.save();
            try {
              result = draw(ctx, t, S, sctx);
            } finally {
              while (saveDepth > baseDepth) ctx.restore();
              dirty = drawCalls > 0;
            }
          }
          const on = !!overlayPixels || (result !== false && drawCalls > 0);
          if (on && cache && !overlayPixels) {
            overlayPixels = readOverlay();
            cache.set(t, overlayPixels);
          }
          if (on && (!overlayPixels || overlayPixels !== previous)) ovTex.needsUpdate = true;
          overlayOn.value = on ? 1 : 0;
        }
        markGpu(renderer, 'compose');
        post.render();
      },
      texts: workTexts,
      inspect(f) {
        const t = Math.min(f / rate, dur - 1e-6);
        const { entry } = table.at(t, frameOf(t, rate));
        const S = entry.shot;
        return {
          scene: S.scene,
          camera: S.camera,
          entities: S.entities ?? null,
          texts: workTexts(f),
          groundY: S.groundY === undefined ? 0 : S.groundY,
        };
      },
      dispose() {
        look.dispose();
        overlayCache?.clear();
        overlayPixels = null;
        ovTex.dispose();
        const geos = new Set(), mats = new Set(), texs = new Set();
        const collectTex = v => {
          if (v && v.isTexture) texs.add(v);
        };
        for (const s of shots || []) {
          const sc = s?.shot?.scene;
          if (!sc || typeof sc.traverse !== 'function') continue;
          if (sc.background?.isTexture) texs.add(sc.background);
          if (sc.environment?.isTexture) texs.add(sc.environment);
          sc.traverse(obj => {
            if (obj.shadow?.dispose) obj.shadow.dispose();
            if (obj.geometry) geos.add(obj.geometry);
            const ms = Array.isArray(obj.material) ? obj.material : obj.material ? [obj.material] : [];
            for (const m of ms) {
              if (!m) continue;
              mats.add(m);
              for (const val of Object.values(m)) collectTex(val);
              if (m.userData?.crop?.map) collectTex(m.userData.crop.map);
            }
          });
        }
        for (const t of texs) t.dispose?.();
        for (const m of mats) m.dispose?.();
        for (const g of geos) g.dispose?.();
      },
    };
  }

  return { renderer, overlay, ctx, W, H, K: F.K, DW: F.DW, DH: F.DH, design: F.design, fit: F.fit, work };
}
