// 离屏实验宿主（Node + Dawn WebGPU）：仅供 three 帧源在实验对拍模式下渲染 host:'any'（或实验指定 offscreen）镜头，
// 并与页面宿主（Chromium WebGL2）做双宿主像素对拍（PSNR ≥ 50 dB 且单通道差 > 5/255 的像素占比 ≤ 0.1%）。
// 严禁进入主线验收与基准考题；不引用 engine/offscreen/ 旧目录，保持架构守卫 100% 绿灯。
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import * as TSL from 'three-webgpu/tsl';
import { renderingOf, SHOT_INPUT_EXAM } from '../../kernel/eval/input.mjs';
import { stream, streamName } from '../../kernel/eval/rng.mjs';
import { globalFrame } from '../../kernel/eval/time.mjs';
import { caps, VERSION } from '../../sources/three/caps.mjs';
import { resolveThreeHost, THREE_HOSTS } from '../../sources/three/hosts.mjs';
import { planFrame, planOpen, planQuery, planRender, SourceError } from '../../sources/three/plan.mjs';
import { monotonicMs } from '../page/clock.js';
import { answerQuery, clipStats, lumaStats, measureEntity, pickAnchors, placeAnchors } from '../page/measure.js';
import { createWebGpuRenderBackend } from '../../../core/backends/webgpu/backend.mjs';

const bad = (message) => new SourceError('usage.bad-argument', message);
const isPlainObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const hasExam = (v) => v === true || (typeof v === 'string' && v.trim().length > 0) || (isPlainObj(v) && Object.keys(v).length > 0);
const META_KEYS = ['texts', 'anchors', 'readings'];
const NO_HIT_DEPTH = 1e10;
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

function pointsOf(loaded, name, THREE) {
  const points = [];
  const v = new THREE.Vector3();
  const world = new THREE.Matrix4();
  loaded.entities[name].traverse((o) => {
    const pos = o.geometry?.attributes.position;
    if (!pos) return;
    for (let k = 0; k < (o.isInstancedMesh ? o.count : 1); k++) {
      if (o.isInstancedMesh) {
        o.getMatrixAt(k, world);
        world.premultiply(o.matrixWorld);
      } else {
        world.copy(o.matrixWorld);
      }
      for (let i = 0; i < pos.count; i++) {
        points.push(v.fromBufferAttribute(pos, i).applyMatrix4(world).toArray());
      }
    }
  });
  if (!points.length) throw new Error(`实体 ${name} 没有几何，量不出包围盒`);
  return points;
}

function createAuxPass(THREE, loaded, manifest) {
  const idOf = new Map();
  for (const e of [...manifest.entities].sort((a, b) => a.name.length - b.name.length)) {
    loaded.entities[e.name].traverse((o) => { if (o.isMesh) idOf.set(o, e.id); });
  }
  const materials = new Map();
  const materialFor = (id, instanced, source, respectVisible) => {
    const visible = respectVisible ? source.visible !== false : true;
    const key = `${id}/${instanced ? 1 : 0}/${source.side}/${visible ? 1 : 0}`;
    if (!materials.has(key)) {
      const idNode = TSL.uniform(id), passNode = TSL.uniform(0);
      const normal = TSL.normalView.normalize().mul(TSL.select(TSL.frontFacing, 1, -1));
      const material = new THREE.NodeMaterial();
      material.colorNode = TSL.select(passNode.lessThan(0.5), TSL.vec4(TSL.positionView.z.negate(), idNode, 0, 1), TSL.vec4(normal, 1));
      material.side = source.side;
      material.visible = visible;
      material.userData.passNode = passNode;
      materials.set(key, material);
    }
    return materials.get(key);
  };
  const strangers = [];
  loaded.scene.traverseVisible((o) => { if (o.isPoints || o.isLine || o.isSprite) strangers.push(o.name || o.type); });
  if (strangers.length) throw new SourceError('contract.unsupported-object', `场景里有辅助层画不了的对象（${strangers.join('、')}）`);

  return async function draw(renderer, target, size, pass) {
    const swaps = [];
    loaded.scene.traverseVisible((o) => {
      if (!o.isMesh) return;
      const original = o.material;
      const replace = (m) => (m ? materialFor(idOf.get(o) ?? 0, Boolean(o.isInstancedMesh), m, Array.isArray(original)) : m);
      swaps.push([o, original]);
      o.material = Array.isArray(original) ? original.map(replace) : replace(original);
    });
    const clearColor = renderer.getClearColor(new THREE.Color()), clearAlpha = renderer.getClearAlpha();
    for (const material of materials.values()) material.userData.passNode.value = pass;
    renderer.setClearColor(0x000000, 0);
    try {
      target.setSize(size[0], size[1]);
      renderer.setRenderTarget(target);
      renderer.render(loaded.scene, loaded.camera);
      return await renderer.readRenderTargetPixelsAsync(target, 0, 0, size[0], size[1]);
    } finally {
      for (const [o, original] of swaps) o.material = original;
      renderer.setClearColor(clearColor, clearAlpha);
      for (const material of materials.values()) material.dispose();
      materials.clear();
    }
  };
}

function openGlProjection(camera, aspect, THREE) {
  const glCam = camera.clone(false);
  glCam.coordinateSystem = THREE.WebGLCoordinateSystem;
  glCam.aspect = aspect;
  glCam.updateProjectionMatrix();
  return [...glCam.projectionMatrix.elements];
}

function createFrameClock() {
  const queue = new Map();
  let seq = 0;
  const self = {
    requestAnimationFrame: (cb) => { queue.set(++seq, cb); return seq; },
    cancelAnimationFrame: (id) => { queue.delete(id); },
  };
  return {
    self,
    tick(ms) {
      const cbs = [...queue.values()];
      queue.clear();
      for (const cb of cbs) cb(ms);
    },
  };
}

let gpuCache = null;
let initChain = Promise.resolve();
function withInitLock(fn) {
  const run = initChain.then(fn, fn);
  initChain = run.catch(() => {});
  return run;
}

/**
 * 探测并装载 Node + Dawn WebGPU 与 three-webgpu。
 * 成功时返回 { available: true, THREE, adapter }；无 Dawn 依赖或无可用 GPU 适配器时返回 { available: false, reason }。
 */
export async function probeOffscreenGpu() {
  try {
    if (!gpuCache) {
      const dawn = await import('webgpu');
      const THREE = await import('three-webgpu/webgpu');
      Object.assign(globalThis, dawn.globals);
      const gpu = dawn.create([]);
      if (globalThis.navigator) Object.defineProperty(globalThis.navigator, 'gpu', { value: gpu, configurable: true });
      else Object.defineProperty(globalThis, 'navigator', { value: { gpu }, configurable: true });
      gpuCache = { THREE };
    }
    const adapter = await globalThis.navigator?.gpu?.requestAdapter({ powerPreference: 'high-performance' });
    if (!adapter) return { available: false, reason: 'Dawn 未找到可用的 WebGPU 适配器' };
    return { available: true, THREE: gpuCache.THREE, adapter };
  } catch (e) {
    return { available: false, reason: String(e?.message ?? e).split('\n')[0] };
  }
}

/**
 * 将线性光 Float32Array RGBA（[0..1]）或已量化的 Uint8Array / Uint8ClampedArray 转为 8-bit RGBA Uint8Array（0..255）。
 */
export function linearRgbaToUint8(data) {
  if (data instanceof Uint8Array) return data;
  if (data instanceof Uint8ClampedArray) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  if (!(data instanceof Float32Array)) throw bad('像素缓冲区必须是 Uint8Array、Uint8ClampedArray 或 Float32Array');
  const out = new Uint8Array(data.length);
  for (let i = 0; i < data.length; i++) {
    const v = data[i];
    const clamped = v <= 0 || Number.isNaN(v) ? 0 : v >= 1 ? 1 : v;
    out[i] = Math.round(clamped * 255);
  }
  return out;
}

const COMPARE_OPT_KEYS = ['width', 'height', 'minPsnr', 'maxDiff5Ratio'];

/**
 * 双宿主像素对拍比较器：
 * 计算 page 宿主与 offscreen 宿主在同一帧上的 RGB 三通道精确 PSNR（dB）以及任意 RGB 通道差值 > 5（8-bit 0..255 级）的像素占比。
 * 默认门槛：PSNR ≥ 50 dB 且 diffOver5Ratio ≤ 0.001（0.1%）；两帧完全一致时 psnrDb 为 Infinity。
 */
export function compareHostFrames(pageRgba, offscreenRgba, opts = {}) {
  if (!isPlainObj(opts)) throw bad('compareHostFrames 的 opts 必须是普通对象');
  for (const k of Object.keys(opts)) {
    if (!COMPARE_OPT_KEYS.includes(k)) throw bad(`compareHostFrames 的 opts 不认识键 ${k}`);
  }
  const { width, height, minPsnr = 50, maxDiff5Ratio = 0.001 } = opts;
  if (!Number.isInteger(width) || width <= 0 || !Number.isInteger(height) || height <= 0) {
    throw bad(`width 与 height 必须是正整数，给的是 ${String(width)}×${String(height)}`);
  }
  if (typeof minPsnr !== 'number' || !Number.isFinite(minPsnr) || minPsnr <= 0) {
    throw bad(`minPsnr 必须是大于 0 的有限数，给的是 ${String(minPsnr)}`);
  }
  if (typeof maxDiff5Ratio !== 'number' || !Number.isFinite(maxDiff5Ratio) || maxDiff5Ratio < 0 || maxDiff5Ratio > 1) {
    throw bad(`maxDiff5Ratio 必须是 [0, 1] 内的有限数，给的是 ${String(maxDiff5Ratio)}`);
  }

  const p8 = linearRgbaToUint8(pageRgba);
  const o8 = linearRgbaToUint8(offscreenRgba);
  const pixelCount = width * height;
  const expectedLength = pixelCount * 4;
  if (p8.length !== expectedLength || o8.length !== expectedLength) {
    throw bad(`RGBA 缓冲区长度必须等于 ${expectedLength}（${width}×${height}×4），实际为 ${p8.length} 与 ${o8.length}`);
  }

  let sqErrorSum = 0;
  let diffOver5Count = 0;
  let maxChannelDiff = 0;

  for (let i = 0; i < pixelCount; i++) {
    const base = i * 4;
    const dr = Math.abs(p8[base] - o8[base]);
    const dg = Math.abs(p8[base + 1] - o8[base + 1]);
    const db = Math.abs(p8[base + 2] - o8[base + 2]);
    const m = Math.max(dr, dg, db);
    if (m > maxChannelDiff) maxChannelDiff = m;
    if (m > 5) diffOver5Count++;
    sqErrorSum += dr * dr + dg * dg + db * db;
  }

  const mse = sqErrorSum / (pixelCount * 3);
  const psnrDb = mse === 0 ? Infinity : 10 * Math.log10((255 * 255) / mse);
  const diffOver5Ratio = diffOver5Count / pixelCount;
  const ok = psnrDb >= minPsnr && diffOver5Ratio <= maxDiff5Ratio;

  return {
    ok,
    psnrDb,
    mse,
    diffOver5Count,
    diffOver5Ratio,
    maxChannelDiff,
    pixelCount,
    width,
    height,
  };
}

/**
 * 启动 Node + Dawn 离屏实验宿主。
 * 主线验收（mainline: true）或基准考题（exam: true）下调用一律报 SourceError('contract.unsupported-mode')。
 */
export async function openOffscreenHost(opts = {}) {
  if (opts !== undefined && !isPlainObj(opts)) throw bad('openOffscreenHost 的 opts 必须是普通对象');
  if (opts?.mainline === true || opts?.mainlineAcceptance === true || hasExam(opts?.exam) || opts?.context === 'exam') {
    throw new SourceError('contract.unsupported-mode', 'three 离屏实验宿主（offscreen）严禁用于主线验收或基准考题');
  }

  const library = isPlainObj(opts?.cards) ? opts.cards : {};
  const baseCaps = caps({}, { experimentalHosts: true });
  const CAPS = {
    ...baseCaps,
    sceneQuery: ['bbox3d', 'anchor', 'belowGround'],
    modes: ['native-code'],
    metaNull: ['stats.noise', 'stats.tris', 'lights'],
  };
  const probed = await probeOffscreenGpu();
  if (!probed.available) {
    throw new SourceError('env.webgpu-unavailable', `Node + Dawn 离屏实验宿主不可用：${probed.reason}`);
  }
  const { THREE, adapter } = probed;
  const device = await adapter.requestDevice({ requiredFeatures: [...adapter.features] });
  const sessions = new Set();
  let hostClosed = false;

  async function open(input, env = {}) {
    if (hostClosed) throw new Error('离屏实验宿主已关闭');
    if (!isPlainObj(input) || !isPlainObj(input.shot) || !isPlainObj(input.output)) {
      throw bad('input 必须是包含 shot 与 output 的普通对象');
    }
    if (!isPlainObj(env)) throw bad('env 必须是普通对象');
    const inExam = hasExam(input?.[SHOT_INPUT_EXAM]) || hasExam(input?.exam) || hasExam(input.shot.exam) || hasExam(env.exam) || env.context === 'exam';
    if (env.mainline === true || env.mainlineAcceptance === true || inExam) {
      throw new SourceError('contract.unsupported-mode', 'three 离屏实验宿主（offscreen）严禁用于主线验收或基准考题');
    }
    if (typeof env.filmDir !== 'string' || !env.filmDir.trim()) {
      throw bad('env.filmDir 必须是非空路径字符串');
    }

    const resolvedHosts = resolveThreeHost(input.shot, {
      allowExperimental: true,
      mainline: Boolean(env.mainline || env.mainlineAcceptance),
      exam: inExam,
    });
    const allowed = Array.isArray(resolvedHosts) ? resolvedHosts : [resolvedHosts];
    if (!allowed.includes('offscreen')) {
      throw new SourceError('contract.unsupported-mode', `镜头 ${input.shot.id} 解析出的宿主为 ${allowed.join('、')}，不允许在 offscreen 实验宿主上打开`);
    }

    const tier = env.tier ?? 'final';
    const locked = planOpen(CAPS, input, { ...env, tier, lock: env.lock ?? null }, library);
    const { mode, entry } = renderingOf(input.shot);
    if (mode !== 'native-code' || typeof entry !== 'string' || !entry.trim()) {
      throw new SourceError('contract.unsupported-mode', `离屏实验宿主当前只支持 native-code 镜头入口，给的是 ${String(mode)}`);
    }

    const [baseW, baseH] = input.output.size;
    const [fpsNum, fpsDen = 1] = String(input.output.fps ?? '24/1').split('/').map(Number);
    const fps = fpsNum > 0 && fpsDen > 0 ? fpsNum / fpsDen : 24;
    const clock = createFrameClock();
    const canvas = {
      width: baseW,
      height: baseH,
      style: {},
      addEventListener() {},
      removeEventListener() {},
      getContext() { throw new Error('离屏实验宿主无 DOM 画布上下文'); },
    };

    let renderer;
    await withInitLock(async () => {
      const prevSelfDesc = Object.getOwnPropertyDescriptor(globalThis, 'self');
      globalThis.self = clock.self;
      try {
        renderer = new THREE.WebGPURenderer({ canvas, antialias: false, device });
        await renderer.init();
      } catch (e) {
        try { await renderer?.dispose?.(); } catch {}
        throw e;
      } finally {
        if (prevSelfDesc !== undefined) Object.defineProperty(globalThis, 'self', prevSelfDesc);
        else delete globalThis.self;
      }
    });

    const frames = input.shot.out - input.shot.in;
    let loaded;
    let manifest;
    let rt;
    try {
      renderer.setSize(baseW, baseH, false);

      const entryUrl = pathToFileURL(resolve(env.filmDir, entry)).href;
      const mod = await import(entryUrl);
      if (typeof mod.build !== 'function') {
        throw bad(`镜头入口 ${entry} 没有导出 build(ctx) 函数`);
      }

      const rng = (arg) => stream(streamName(locked.seed, input.shot.id, arg));
      const events = (input.events?.events ?? []).filter((e) => e.kind === 'named');
      const ctx = {
        THREE,
        renderer,
        size: [baseW, baseH],
        fps: input.output.fps,
        frames,
        params: input.shot.params ?? {},
        seed: locked.seed,
        rng,
        shot: Object.freeze({ id: input.shot.id, in: input.shot.in, frames }),
        tokens: structuredClone(input.tokens ?? {}),
        events: Object.freeze(Object.fromEntries(events.map((e) => [e.id, e.frame - input.shot.in]))),
        tracks: { apply() {} },
        cards: { use() { throw new SourceError('contract.unsupported-mode', '离屏实验宿主 native-code 探针不接卡'); } },
        assets: { load(ref) { throw new Error(`资产 ${ref} 未装载`); } },
        anchor(entity, name) { throw new Error(`没有锚点 ${entity}#${name}`); },
      };

      loaded = await mod.build(ctx);
      const names = Object.keys(loaded.entities ?? {}).sort();
      manifest = {
        frames,
        entities: names.map((name, idx) => ({
          id: idx + 1,
          name,
          class: loaded.entities[name]?.isPoints ? 'particles' : names.some((n) => n.startsWith(`${name}.`)) ? 'assembly' : 'part',
        })),
      };
      rt = new THREE.RenderTarget(baseW, baseH, {
        type: THREE.FloatType,
        minFilter: THREE.NearestFilter,
        magFilter: THREE.NearestFilter,
      });
    } catch (e) {
      try { await loaded?.dispose?.(); } catch {}
      try { rt?.dispose?.(); } catch {}
      try { await renderer.dispose(); } catch {}
      throw e;
    }

    let sessionClosed = false;
    const session = {
      manifest: () => structuredClone(manifest),

      async render(f, renderOpts = {}, want = ['color', 'meta']) {
        if (sessionClosed || hostClosed) throw new Error('离屏实验会话已关闭');
        planFrame(frames, f);
        const plan = planRender(CAPS, input.shot, [baseW, baseH], tier, renderOpts, want, locked);
        const [w, h] = plan.size;
        const wantColor = plan.layers.includes('color');
        let stateMs = 0;
        let renderMs = 0;
        let readbackMs = 0;

        const applySub = (sub) => {
          const t0 = monotonicMs();
          clock.tick(((f + sub) * 1000) / fps);
          loaded.state?.(f, sub);
          if (loaded.camera?.isPerspectiveCamera) {
            const wantAspect = w / h;
            if (loaded.camera.aspect !== wantAspect) {
              loaded.camera.aspect = wantAspect;
              loaded.camera.updateProjectionMatrix();
            }
          }
          loaded.scene.updateMatrixWorld(true);
          loaded.camera.updateMatrixWorld(true);
          stateMs += Math.max(0, monotonicMs() - t0);
        };

        const captureSub0 = () => {
          if (!loaded.camera?.isPerspectiveCamera) throw new Error('离屏实验宿主现在只量透视相机');
          const shotMeta = typeof loaded.meta === 'function' ? (loaded.meta(f) ?? {}) : {};
          if (!isPlainObj(shotMeta)) throw bad('镜头 meta(f) 必须返回普通对象');
          const badKeys = Object.keys(shotMeta).filter((k) => !META_KEYS.includes(k));
          if (badKeys.length) throw new Error(`meta(f) 交了不许交的键：${badKeys.join('、')}`);

          const view = [...loaded.camera.matrixWorldInverse.elements];
          const proj = openGlProjection(loaded.camera, w / h, THREE);
          const camera = {
            world: [...loaded.camera.matrixWorld.elements],
            proj,
            fovYDeg: loaded.camera.fov,
            near: loaded.camera.near,
            far: loaded.camera.far,
            shutterAngleDeg: plan.angleDeg,
          };
          const entityNames = manifest.entities.map((e) => e.name);
          const anchors = placeAnchors(view, proj, [w, h], Object.entries(shotMeta.anchors ?? {}), entityNames);
          const entities = manifest.entities.map((e) => {
            const m = measureEntity(view, proj, [w, h], pointsOf(loaded, e.name, THREE));
            const role = input.shot.roles?.hero === e.name
              ? 'hero'
              : input.shot.roles?.mustSee?.includes(e.name) ? 'mustSee' : null;
            return {
              id: e.id,
              name: e.name,
              class: e.class,
              ...(role ? { role } : {}),
              bbox2d: m.bbox2d,
              bbox3d: m.bbox3d,
              visible: null,
              pxArea: m.pxArea,
              depth: m.depth,
              ...(Object.hasOwn(anchors, e.name) ? { anchors: anchors[e.name] } : {}),
            };
          });
          const [rx, ry] = [w / baseW, h / baseH];
          const texts = (shotMeta.texts ?? []).map((t) => ((rx === 1 && ry === 1) || !Array.isArray(t.bbox2d)
            ? structuredClone(t)
            : { ...structuredClone(t), bbox2d: [t.bbox2d[0] * rx, t.bbox2d[1] * ry, t.bbox2d[2] * rx, t.bbox2d[3] * ry] }));
          const readings = isPlainObj(shotMeta.readings) ? structuredClone(shotMeta.readings) : {};
          return { camera, entities, texts, readings };
        };

        let sub0 = null;
        let colorF32 = null;
        let rgba = null;
        if (wantColor) {
          rt.setSize(w, h);
          renderer.setSize(w, h, false);
          const sum = new Float64Array(w * h * 4);
          for (const sub of plan.subs) {
            applySub(sub);
            if (sub === 0 && !sub0) sub0 = captureSub0();
            const tRender = monotonicMs();
            renderer.setRenderTarget(rt);
            renderer.render(loaded.scene, loaded.camera);
            renderMs += Math.max(0, monotonicMs() - tRender);
            const tRead = monotonicMs();
            const subPx = await renderer.readRenderTargetPixelsAsync(rt, 0, 0, w, h);
            readbackMs += Math.max(0, monotonicMs() - tRead);
            for (let i = 0; i < sum.length; i++) sum[i] += subPx[i];
          }
          colorF32 = Float32Array.from(sum, (v) => v / plan.subs.length);
          rgba = linearRgbaToUint8(colorF32);
        }
        const layers = {};
        const auxNames = ['depth', 'objectId', 'normal'].filter((name) => plan.layers.includes(name));
        if (auxNames.length) {
          applySub(plan.auxSub);
          const drawAux = createAuxPass(THREE, loaded, manifest);
          const pick = (px, channels) => {
            const out = new Float32Array(px.length / 4 * channels.length);
            for (let i = 0; i < out.length; i++) out[i] = px[Math.floor(i / channels.length) * 4 + channels[i % channels.length]];
            return out;
          };
          if (auxNames.includes('depth') || auxNames.includes('objectId')) {
            const tRead = monotonicMs();
            const px = await drawAux(renderer, rt, [w, h], 0);
            readbackMs += Math.max(0, monotonicMs() - tRead);
            if (auxNames.includes('depth')) {
              const depth = pick(px, [0]);
              for (let i = 0; i < depth.length; i++) if (px[i * 4 + 3] === 0) depth[i] = NO_HIT_DEPTH;
              layers.depth = { type: 'f32', components: ['Z'], data: depth };
            }
            if (auxNames.includes('objectId')) {
              const ids = new Uint32Array(px.length / 4);
              for (let i = 0; i < ids.length; i++) ids[i] = px[i * 4 + 1];
              layers.objectId = { type: 'u32', components: ['id'], data: ids };
            }
          }
          if (auxNames.includes('normal')) {
            const tRead = monotonicMs();
            const px = await drawAux(renderer, rt, [w, h], 1);
            readbackMs += Math.max(0, monotonicMs() - tRead);
            const normal = pick(px, [0, 1, 2]);
            for (let i = 0; i < normal.length; i += 3) if (px[(i / 3) * 4 + 3] === 0) normal.fill(0, i, i + 3);
            layers.normal = { type: 'f32', components: ['X', 'Y', 'Z'], data: normal };
          }
        }
        if (!sub0) {
          applySub(0);
          sub0 = captureSub0();
        }

        const frame = globalFrame(f, input.shot.in);
        const frameEvents = (input.events?.events ?? [])
          .filter((e) => e.frame === frame)
          .map((e) => ({ id: e.id, frame: e.frame }));
        const stats = wantColor
          ? {
            luma: lumaStats(colorF32),
            ...(input.shot.colorRef === 'display' ? clipStats(colorF32) : {}),
            noise: null,
            tris: null,
          }
          : null;
        const colorHash = wantColor
          ? `sha256:${sha256(Buffer.from(colorF32.buffer, colorF32.byteOffset, colorF32.byteLength))}`
          : null;

        return {
          width: w,
          height: h,
          rgba,
          colorF32,
          layers,
          meta: {
            format: 'meta/0.1',
            film: input.film,
            shot: input.shot.id,
            frame,
            shotFrame: f,
            seed: locked.seed,
            fps: input.output.fps,
            size: [w, h],
            colorRef: input.shot.colorRef,
            units: { meter: 1, up: 'Y', hand: 'right' },
            camera: sub0.camera,
            entities: sub0.entities,
            lights: null,
            events: frameEvents,
            texts: sub0.texts,
            ...(Object.keys(sub0.readings).length ? { readings: sub0.readings } : {}),
            stats,
            source: {
              id: input.shot.source,
              renderer: CAPS.id,
              host: 'offscreen',
              version: VERSION,
              tier,
              backend: THREE_HOSTS.offscreen.backend,
              samples: plan.pixelSamples,
            },
            timing: { stateMs, renderMs, readbackMs },
            origin: {
              host: ['camera', 'entities', 'lights', 'stats', 'source', 'timing'],
              shot: ['entities.*.anchors', 'texts', 'readings'],
              kernel: ['events'],
            },
            hash: { color: colorHash },
            ext: { 'three.experimental': true },
          },
        };
      },

      async query(f, q) {
        if (sessionClosed || hostClosed) throw new Error('离屏实验会话已关闭');
        planFrame(frames, f);
        const plan = planQuery(CAPS, q, manifest.entities.map((e) => e.name));
        loaded.state?.(f, 0);
        loaded.scene.updateMatrixWorld(true);
        loaded.camera.updateMatrixWorld(true);
        if (plan.kind === 'anchor') {
          const meta = typeof loaded.meta === 'function' ? (loaded.meta(f) ?? {}) : {};
          return answerQuery('anchor', pickAnchors(Object.entries(meta.anchors ?? {}), plan.of));
        }
        return answerQuery(plan.kind, plan.of.map((name) => [name, pointsOf(loaded, name, THREE)]), plan.tol);
      },

      async close() {
        if (sessionClosed) return;
        sessionClosed = true;
        sessions.delete(session);
        let firstErr;
        try {
          await loaded.dispose?.();
        } catch (e) {
          firstErr ??= e;
        }
        try {
          rt.dispose();
        } catch (e) {
          firstErr ??= e;
        }
        try {
          await renderer.dispose();
        } catch (e) {
          firstErr ??= e;
        }
        if (firstErr !== undefined) throw firstErr;
      },
    };

    sessions.add(session);
    return session;
  }

  async function close() {
    if (hostClosed) return;
    hostClosed = true;
    let firstErr;
    try {
      for (const s of [...sessions]) {
        try {
          await s.close();
        } catch (e) {
          firstErr ??= e;
        }
      }
    } finally {
      try {
        device.destroy();
      } catch (e) {
        firstErr ??= e;
      }
    }
    if (firstErr !== undefined) throw firstErr;
  }

  return {
    caps: () => structuredClone(CAPS),
    open,
    close,
    stop: close,
  };
}

export const startOffscreenSource = openOffscreenHost;

/** 标准 RenderBackend 外形：Node + Dawn 离屏宿主经 core/backends/webgpu 交回 FramePacket。 */
export function createOffscreenRenderBackend() {
  return createWebGpuRenderBackend({ openHost: openOffscreenHost });
}
