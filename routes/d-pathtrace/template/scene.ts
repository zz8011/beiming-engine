// 北冥光追 · 物理路径追踪（D 路线）起步模版场景：
//   S01（默认 24fps 下 [0, 36)）微距掠射：线性高光灯刃贴面扫过五座斜切拉丝钨钢碑，在 sweep-strike 事件帧掠过中央主棱
//   S02（默认 24fps 下 [36, 72)）定格揭示：切至镜面黑曜石底座全景（48 SPP），在 reveal-lock 事件帧点亮底座暖金能量环与左上安全区的片名铭牌
// 画面是整数帧 frame 的纯函数（evaluation: "absolute"），切点与事件帧统一从 film.json 的 shots[] / events[] 与上下文读取，无跨帧可变状态。

import {
  BoxGeometry,
  Color,
  DataTexture,
  Group,
  MaterialFunction,
  Mesh,
  MeshPhysicalMaterial,
  MeshStandardMaterial,
  PerspectiveCamera,
  PlaneGeometry,
  RectAreaLight,
  Scene,
  SkyGradient,
  SpotLight,
} from '@threert/scene';
import {
  createWaferHudMaterial,
  definePathtraceFilm,
  frameSeed,
  placeInCameraFrustum,
  projectBoxToPixels,
} from '../../engine/pathtrace/index.js';

const clamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);
const lerp = (a: number, b: number, t: number): number => a + (b - a) * t;
const smoothstep = (e0: number, e1: number, x: number): number => {
  const u = clamp((x - e0) / Math.max(1e-6, e1 - e0), 0, 1);
  return u * u * (3 - 2 * u);
};

// 各向异性 CNC 拉丝钨钢材质：按世界坐标生成斜向微米刀纹，并在掠射波前叠加冷银/暖金棱边流光
const BRUSHED_TUNGSTEN_SHADER = new MaterialFunction('beiming_brushed_tungsten', {
  params: { SweepX: -1.2, Flare: 0.0 },
  code: `
    let wp = i.wp;
    let grainCoord = wp.x * 0.86 + wp.y * 0.51;
    let brush = fract(sin(floor(grainCoord * 640.0) * 127.1 + floor(wp.z * 180.0) * 31.7) * 43758.5453);
    let groove = smoothstep(0.965, 1.0, abs(sin((wp.x - wp.y * 0.45) * 46.0)));
    let band = exp(-abs(wp.x - $SweepX) * 5.5);
    o.base = vec3<f32>(0.74, 0.82, 0.92) * (0.90 + 0.16 * brush - 0.14 * groove);
    o.roughness = clamp(0.14 + (brush - 0.5) * 0.05 + groove * 0.07 - band * 0.03, 0.08, 0.32);
    o.metallic = 0.95;
    o.emissive = vec3<f32>(0.72, 0.88, 1.0) * band * groove * $Flare * 14.0;`,
});

// 镜面抛光黑曜石底座材质：承接真实光追反射，并在第 40 帧点亮同心暖金锻造能量环
const OBSIDIAN_FLOOR_SHADER = new MaterialFunction('beiming_obsidian_floor', {
  params: { RingGlow: 0.0, LightX: 0.0 },
  code: `
    let p = i.wp.xz;
    let r = length(p);
    let gridX = smoothstep(0.988, 1.0, cos(p.x * 3.14159265 / 0.95));
    let gridZ = smoothstep(0.988, 1.0, cos(p.y * 3.14159265 / 0.95));
    let ringInner = smoothstep(0.024, 0.0, abs(r - 1.18));
    let ringOuter = smoothstep(0.016, 0.0, abs(r - 1.86));
    let seam = clamp(gridX + gridZ + ringInner + ringOuter, 0.0, 1.0);
    o.base = mix(vec3<f32>(0.045, 0.056, 0.072), vec3<f32>(0.014, 0.018, 0.024), seam);
    o.roughness = mix(0.085, 0.34, seam);
    o.metallic = 0.88;
    let sweep = 0.65 + 0.35 * exp(-abs(p.x - $LightX) * 1.4);
    o.emissive = vec3<f32>(1.0, 0.38, 0.06) * (ringInner * 1.25 + ringOuter * 0.55) * $RingGlow * sweep * 18.0;`,
});

// 片名铭牌的底牌材质：半透明黑底、铂银细边框和一道暖金竖条，按像素画（W、H 是底牌宽高，U 是 1080p 下的 1 像素）；字在另一块平板上。
// 强制 o.base=0 且 o.specular=0，杜绝 4% 介电菲涅尔漫射泛白
const TITLE_PLATE_SHADER = new MaterialFunction('beiming_title_plate', {
  params: { Boost: 32.0, Lock: 1.0, W: 400.0, H: 80.0, U: 1.0 },
  code: `
    let p = i.uv * vec2<f32>($W, $H);
    let edge = min(min(p.x, $W - p.x), min(p.y, $H - p.y));
    let border = step(edge, 1.6 * $U) * 0.45;
    let accentBar = step(16.0 * $U, p.x) * step(p.x, 22.0 * $U) * step($H * 0.24, p.y) * step(p.y, $H * 0.76);
    o.base = vec3<f32>(0.0);
    o.specular = 0.0;
    o.roughness = 1.0;
    o.metallic = 0.0;
    o.emissive = (vec3<f32>(0.92, 0.96, 1.0) * border + vec3<f32>(1.0, 0.44, 0.08) * accentBar) * $Boost * $Lock;
    o.opacity = 0.96;`,
});

export default definePathtraceFilm(({ width, height, fps, frameCount, seed, film, title }) => {
  if (!title) throw Object.assign(new Error('没有片名的字形'), { hint: 'film.json 的 fonts 第一项要写片名用的字体；直接运行打包脚本时另加 --font <字体文件>' });
  const scene = new Scene();
  scene.background = new Color(0x090d14);

  // 解析式冷钢天幕：无随机体积散射噪点，保证暗部与金属高光干净通透
  const sky = new SkyGradient({
    zenith: 0x121b2a,
    horizon: 0x2c3e56,
    ground: 0x090d14,
    intensity: 3.1,
  });
  sky.setGlow(0xff6a1a, 1.25, 0.22);
  scene.environment = sky;
  scene.fog = null;

  // 1. 镜面黑曜石底座
  const floorMat = new MeshPhysicalMaterial({
    name: 'obsidian-mirror-floor',
    color: new Color(0x18202b),
    metalness: 0.88,
    roughness: 0.09,
    clearcoat: 0.5,
    clearcoatRoughness: 0.07,
  });
  floorMat.shader = OBSIDIAN_FLOOR_SHADER.with({ RingGlow: 0.0, LightX: 0.0 });
  const floor = new Mesh(new PlaneGeometry(36, 36), floorMat);
  floor.rotation.x = -Math.PI * 0.5;
  floor.position.set(0, -0.62, 0);
  scene.add(floor);

  // 2. 五座斜切拉丝钨钢主碑与内嵌暖金导光核
  const tungstenMat = new MeshPhysicalMaterial({
    name: 'brushed-tungsten',
    color: new Color(0xdce8f6),
    metalness: 0.95,
    roughness: 0.14,
    clearcoat: 0.25,
    clearcoatRoughness: 0.12,
  });
  tungstenMat.shader = BRUSHED_TUNGSTEN_SHADER.with({ SweepX: -1.2, Flare: 0.0 });

  const plinthMat = new MeshStandardMaterial({
    name: 'gunmetal-plinth',
    color: new Color(0x232c3a),
    metalness: 0.9,
    roughness: 0.24,
  });

  const emberMat = new MeshStandardMaterial({
    name: 'amber-core-seam',
    color: new Color(0x240900),
    metalness: 0.15,
    roughness: 0.25,
    emissive: new Color(0xff6212),
    emissiveIntensity: 18,
  });

  const monolithGroup = new Group();
  monolithGroup.movable = true;
  scene.add(monolithGroup);

  const plinth = new Mesh(new BoxGeometry(2.15, 0.1, 0.92), plinthMat);
  plinth.position.set(0, -0.57, 0);
  monolithGroup.add(plinth);

  const specs: Array<{ x: number; h: number; w: number; d: number; z: number; yaw: number }> = [
    { x: -0.72, h: 0.78, w: 0.22, d: 0.26, z: -0.14, yaw: 0.28 },
    { x: -0.36, h: 1.02, w: 0.25, d: 0.28, z: -0.05, yaw: 0.15 },
    { x: 0.0, h: 1.28, w: 0.3, d: 0.32, z: 0.04, yaw: -0.08 },
    { x: 0.38, h: 1.06, w: 0.25, d: 0.28, z: -0.04, yaw: -0.18 },
    { x: 0.74, h: 0.82, w: 0.22, d: 0.26, z: -0.13, yaw: -0.3 },
  ];

  const monoliths: Mesh[] = [];
  for (const s of specs) {
    const body = new Mesh(new BoxGeometry(s.w, s.h, s.d), tungstenMat);
    body.movable = true;
    body.position.set(s.x, -0.52 + s.h * 0.5, s.z);
    body.rotation.y = s.yaw;
    monolithGroup.add(body);
    monoliths.push(body);

    const coreStrip = new Mesh(new BoxGeometry(0.022, s.h * 0.82, s.d + 0.012), emberMat);
    coreStrip.position.set(s.x, -0.52 + s.h * 0.5, s.z);
    coreStrip.rotation.y = s.yaw;
    monolithGroup.add(coreStrip);
  }

  // 3. 物理面光源阵列与穿梭聚光灯
  const keySoftbox = new RectAreaLight(new Color(0xe2effc), 78, 6.4, 3.6);
  keySoftbox.card = false;
  keySoftbox.movable = true;
  keySoftbox.position.set(-1.8, 2.2, 4.6);
  keySoftbox.lookAt(0, 0.05, 0);
  scene.add(keySoftbox);

  const topSoftbox = new RectAreaLight(new Color(0xd6e6f8), 58, 6.0, 3.8);
  topSoftbox.card = false;
  topSoftbox.movable = true;
  topSoftbox.position.set(1.2, 3.8, 2.4);
  topSoftbox.lookAt(0, 0.0, 0);
  scene.add(topSoftbox);

  const wandLight = new RectAreaLight(new Color(0xf5faff), 210, 0.42, 3.4);
  wandLight.card = false;
  wandLight.movable = true;
  wandLight.position.set(-1.4, 0.25, 2.1);
  wandLight.lookAt(0, 0.08, 0);
  scene.add(wandLight);

  const rimSpot = new SpotLight(new Color(0xff7b29), 3400, 0, 0.62, 0.5);
  rimSpot.movable = true;
  rimSpot.position.set(2.2, 1.1, -2.4);
  rimSpot.target!.position.set(0, 0.05, 0);
  scene.add(rimSpot);

  // 4. 左上安全区近裁面的片名铭牌：底牌和字各是一块正对镜头的平板，字是打包时按 film.json 的 title 与 fonts 画好的字形贴图。
  //    别换成有厚度的方块：底牌的侧面会在边框外露出一条花纹，字会从背面透出反字
  const plateMat = new MeshStandardMaterial({
    name: 'title-plate',
    alphaTest: 0.1,
    side: 'double',
  });
  const titlePlate = new Mesh(new PlaneGeometry(1, 1), plateMat);
  titlePlate.movable = true;
  titlePlate.castShadow = false;   // 牌子挂在镜头前，不该往场景里投影；棚灯下看不出，换成太阳光就有两块没来由的影子
  titlePlate.visible = false;
  scene.add(titlePlate);

  const rgba = new Uint8Array(title.alpha.length * 4);
  for (let k = 0; k < title.alpha.length; k++) rgba.set([235, 245, 255, title.alpha[k]], 4 * k);
  const titleTex = new DataTexture(title.width, title.height, rgba);
  titleTex.wrap = 'clamp';
  const glyphMat = createWaferHudMaterial(titleTex, { name: 'title-glyphs', boost: 32, scanSpeed: 0 });
  const titleGlyphs = new Mesh(new PlaneGeometry(1, 1), glyphMat);
  titleGlyphs.movable = true;
  titleGlyphs.castShadow = false;
  titleGlyphs.visible = false;
  scene.add(titleGlyphs);

  // 铭牌版式（像素框）：字高取画面短边的 5.2%，片名太长就整行缩小到放得下；底牌左边多留一道暖金竖条的位置
  function titleLayout(W: number, H: number) {
    const u = Math.min(W, H) / 1080;
    const k = Math.min((56 * u) / title.em, ((W > H ? 0.34 : 0.7) * W) / title.width);
    const w = title.width * k;
    const h = title.height * k;
    const padY = 0.16 * title.em * k;
    const x = W * 0.075;
    const y = H * 0.09;
    return { u, plate: [x, y, w + 62 * u, h + 2 * padY], text: [x + 38 * u, y + padY, w, h] };
  }

  const camera = new PerspectiveCamera(36, width / height, 0.04, 100);
  camera.position.set(-0.58, 0.08, 1.68);
  camera.lookAt(0.04, 0.04, 0);
  camera.setManualExposure(3.8);
  scene.add(camera);

  const baseSeed = Number.isInteger(seed) ? seed : Number(film?.pathtrace?.seed ?? 2026);
  const rawEvents = Array.isArray(film?.events) ? film.events : [];

  function findEventFrame(id: string, fallback: number): number {
    for (const item of rawEvents) {
      if (
        item &&
        typeof item === 'object' &&
        (item as { id?: unknown }).id === id &&
        typeof (item as { frame?: unknown }).frame === 'number' &&
        Number.isFinite((item as { frame?: unknown }).frame)
      ) {
        return Math.round((item as { frame: number }).frame);
      }
    }
    return fallback;
  }

  function resolveTiming(
    frame: number,
    ctx: {
      fps?: number;
      frameCount?: number;
      shot?: string;
      shotInfo?: { id: string; in: number; out: number; index: number; length: number };
      localFrame?: number;
    },
  ) {
    const totalFrames = Math.max(1, Math.trunc(ctx.frameCount || frameCount || 1));
    const f = clamp(Math.round(frame), 0, totalFrames - 1);
    const curFps = Math.max(1, Number(ctx.fps || fps || 24));
    const fpsScale = curFps / 24;
    const shotInfo = ctx.shotInfo ?? { id: ctx.shot || 'S01', in: 0, out: totalFrames, index: 0, length: totalFrames };
    const shotLen = Math.max(1, shotInfo.length || shotInfo.out - shotInfo.in);
    const localFrame = clamp(
      typeof ctx.localFrame === 'number' && Number.isFinite(ctx.localFrame)
        ? Math.round(ctx.localFrame)
        : f - shotInfo.in,
      0,
      shotLen - 1,
    );
    const isShot1 = ctx.shot === 'S01' || (shotInfo.index === 0 && ctx.shot !== 'S02');
    return { f, curFps, fpsScale, shotInfo, shotLen, localFrame, isShot1 };
  }

  function applyState(
    frame: number,
    ctx: {
      width?: number;
      height?: number;
      fps?: number;
      frameCount?: number;
      shot?: string;
      shotInfo?: { id: string; in: number; out: number; index: number; length: number };
      localFrame?: number;
    },
    hideTexts: boolean,
  ): void {
    const timing = resolveTiming(frame, ctx);
    const { f, fpsScale, shotInfo, shotLen, localFrame, isShot1 } = timing;
    const screenW = ctx.width || width;
    const screenH = ctx.height || height;
    const rnd01 = (frameSeed(baseSeed, f) & 0xffff) / 65535;
    camera.aspect = screenW / screenH;

    if (isShot1) {
      // S01：近景微距掠射，高光灯刃在 sweep-strike 事件帧正对中央主钨钢棱面
      const u = shotLen > 1 ? localFrame / (shotLen - 1) : 0;
      const ease = smoothstep(0, 1, u);
      camera.fov = 36;
      camera.position.set(lerp(-0.56, 0.36, ease), lerp(0.06, 0.14, ease), lerp(1.66, 1.52, ease));
      camera.lookAt(lerp(-0.08, 0.08, ease), 0.05, 0.02);

      const sweepX = lerp(-0.96, 1.04, u);
      const strikeFrame = findEventFrame('sweep-strike', shotInfo.in + Math.round(shotLen / 3));
      const strikeWidth = Math.max(1e-6, 3.2 * fpsScale);
      const strikePulse = Math.exp(-Math.pow((f - strikeFrame) / strikeWidth, 2));
      wandLight.intensity = 185 + 145 * strikePulse + rnd01 * 4;
      wandLight.position.set(sweepX * 1.45, 0.22, 1.95);
      wandLight.lookAt(sweepX * 0.45, 0.06, 0);

      keySoftbox.position.set(lerp(-2.0, -0.8, ease), 2.1, 4.2);
      keySoftbox.lookAt(0, 0.06, 0);
      rimSpot.intensity = 2800 + 1100 * strikePulse;

      tungstenMat.shader = BRUSHED_TUNGSTEN_SHADER.with({ SweepX: sweepX, Flare: 0.45 + 0.95 * strikePulse });
      floorMat.shader = OBSIDIAN_FLOOR_SHADER.with({ RingGlow: 0.18, LightX: sweepX });
      emberMat.emissiveIntensity = 14 + 16 * strikePulse;
      titlePlate.visible = false;
      titleGlyphs.visible = false;
    } else {
      // S02：全景黑曜石镜面揭示，在 reveal-lock 事件帧点亮底座暖金能量环与左上片名铭牌
      const u = shotLen > 1 ? localFrame / (shotLen - 1) : 0;
      const ease = smoothstep(0, 1, u);
      const lockFrame = findEventFrame('reveal-lock', shotInfo.in + Math.max(1, Math.round(4 * fpsScale)));
      const lockProgress = lockFrame <= shotInfo.in ? 1 : smoothstep(shotInfo.in, lockFrame, f);
      const lockDecay = Math.max(1e-6, 5.5 * fpsScale);
      const lockFlash = f >= lockFrame ? Math.exp(-(f - lockFrame) / lockDecay) : 0;

      camera.fov = 40;
      camera.position.set(lerp(-0.14, 0.14, ease), lerp(0.36, 0.28, ease), lerp(3.78, 3.46, ease));
      camera.lookAt(0, -0.05, 0);

      const lightSweepX = lerp(-1.35, 1.35, u);
      keySoftbox.position.set(lightSweepX, 2.35, 4.8);
      keySoftbox.lookAt(0, 0.0, 0);

      wandLight.intensity = 150 + 90 * lockFlash;
      wandLight.position.set(lerp(1.2, -1.1, ease), 0.75, 2.85);
      wandLight.lookAt(0, 0.04, 0);
      rimSpot.intensity = 3400 + 1400 * lockFlash;

      tungstenMat.shader = BRUSHED_TUNGSTEN_SHADER.with({ SweepX: lightSweepX * 0.65, Flare: 0.35 + 0.65 * lockFlash });
      floorMat.shader = OBSIDIAN_FLOOR_SHADER.with({
        RingGlow: 0.25 + 0.85 * lockProgress + 0.45 * lockFlash,
        LightX: lightSweepX,
      });
      emberMat.emissiveIntensity = 18 + 14 * lockProgress + 10 * lockFlash;

      const titleLock = 0.82 + 0.18 * lockProgress;
      const { u: px, plate, text } = titleLayout(screenW, screenH);
      plateMat.shader = TITLE_PLATE_SHADER.with({ Lock: titleLock, W: plate[2], H: plate[3], U: px });
      placeInCameraFrustum(titlePlate, camera, 0.85, plate, screenW, screenH);
      placeInCameraFrustum(titleGlyphs, camera, 0.845, text, screenW, screenH);
      glyphMat.setBoost(32 * titleLock);
      titlePlate.visible = true;
      titleGlyphs.visible = !hideTexts;   // 质检用「有字」「没字」两张图核对片名：只关字，底牌留着
    }
  }

  return {
    scene,
    camera,
    options: { name: String(film?.id || 'pathtrace-film') },
    renderFrame(frame, ctx) {
      applyState(frame, ctx, Boolean(ctx.hideTexts));
    },
    textsAt(frame, ctx) {
      const timing = resolveTiming(frame, ctx);
      if (timing.isShot1) return [];
      applyState(timing.f, ctx, false);
      const lockFrame = findEventFrame('reveal-lock', timing.shotInfo.in + Math.max(1, Math.round(4 * timing.fpsScale)));
      return [
        {
          id: 'title',
          text: title.text,
          box: projectBoxToPixels(titleGlyphs, camera, ctx.width || width, ctx.height || height),
          alpha: timing.f >= lockFrame ? 1 : 0.94,
          font: title.font,
        },
      ];
    },
  };
});
