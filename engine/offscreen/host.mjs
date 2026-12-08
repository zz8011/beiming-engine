// 北冥引擎 · 离屏出片 · 出片宿主：在 Node + Dawn 里替作品模块建渲染器与渲染目标，按帧号渲一帧并读回像素。没有画布，也没有浏览器。
//   createHost({ gpu, width, height, fps = 24, device, query = '', depthBuffer = true }) → Promise<Host>
//       query：交给作品 build 的查询串（同页面的 location.search，不带 ?），作品按它切预演、调试等模式
//       gpu 来自 load.mjs 的 loadGpu()；给了 device 就共用它（一张卡上同时出多部片时共用一个 GPUDevice）
//   Host.load(file)             动态导入作品模块（绝对路径）并调用（await）build({ THREE, TSL, renderer, width, height, fps, pipeline, query })；
//                               作品契约见 docs/offscreen/README.md 2.1
//   Host.renderFrame(work, f)   推进帧时钟（时刻 = f / fps），把 work.render(f) 画进 sRGB 渲染目标，不等待地发起读回；
//                               返回读回的 Promise<Uint8Array>（RGBA8，行序自上而下）。读回的拷贝命令在返回前已提交，可以接着渲下一帧
//   Host.renderFrameYuv(work,f) 同上，但经 GPU 计算管线直接打包成有限范围 BT.709 yuv420p（width×height×1.5 字节，省 62.5% 读回与 CPU swscale）
//   Host.readFrame(work, format) 只读回渲染目标里已画好的那一帧（format 为 rgba 或 yuv420p），不推进时钟、不重渲；offscreen profile 给读回单独计时用
//   Host.pipeline(node)         后期管线工厂：RenderPipeline，关掉管线内的 sRGB 输出变换（渲染目标已经是 sRGB，再转一次会亮一截）
//   Host.dispose()              释放作品、管线、渲染目标与渲染器（自己建的设备随渲染器销毁；共用的设备不动）
// 帧时钟见 clock.mjs：three 在构造渲染器时取全局 self 当动画循环的上下文，所以每个宿主在构造前把自己的时钟装成 self。
import { pathToFileURL } from 'node:url';
import { createFrameClock } from './clock.mjs';
import { createYuvPacker } from './yuv.mjs';
import { CliError, usageError } from '../../tools/lib/cli.mjs';

// three r187 在 await renderer.init() 内部构造 Animation 时才读取全局 self；并发 createHost 必须串行化这一临界区，避免多个渲染器绑到同一个帧时钟上
let initChain = Promise.resolve();
function withInitLock(fn) {
  const run = initChain.then(fn, fn);
  initChain = run.catch(() => {});
  return run;
}

export function createRgbaReader({ device, width, height }) {
  const rowBytes = width * 4;
  const bytesPerRow = Math.ceil(rowBytes / 256) * 256;
  const bufferSize = bytesPerRow * height;
  const aligned = bytesPerRow === rowBytes;
  const free = [];
  let disposed = false;

  return {
    async readTexture(texture) {
      if (disposed) throw new Error('RgbaReader 已释放');
      const staging = free.pop() ?? device.createBuffer({
        size: bufferSize, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
      });
      let reusable = false;
      try {
        const encoder = device.createCommandEncoder();
        encoder.copyTextureToBuffer({ texture }, { buffer: staging, bytesPerRow }, { width, height, depthOrArrayLayers: 1 });
        // 在第一次 await 前提交，下一帧可以立即复用渲染目标。
        device.queue.submit([encoder.finish()]);
        await staging.mapAsync(GPUMapMode.READ);
        let pixels;
        try {
          const mapped = new Uint8Array(staging.getMappedRange());
          if (aligned) {
            pixels = mapped.slice();
          } else {
            pixels = new Uint8Array(rowBytes * height);
            for (let row = 0; row < height; row++) {
              const offset = row * bytesPerRow;
              pixels.set(mapped.subarray(offset, offset + rowBytes), row * rowBytes);
            }
          }
        } finally {
          staging.unmap();
        }
        reusable = true;
        return pixels;
      } finally {
        if (!reusable || disposed) staging.destroy();
        else free.push(staging);
      }
    },
    dispose() {
      disposed = true;
      while (free.length) free.pop().destroy();
    },
  };
}

export async function createHost({ gpu, width, height, fps = 24, device, query = '', depthBuffer = true } = {}) {
  const { THREE, TSL } = gpu;
  let ownsDevice = false;
  if (!device) {
    const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
    if (!adapter) throw new CliError('env.webgpu-unavailable', 'Dawn 拿不到 WebGPU 适配器', { hint: '检查显卡驱动与 Vulkan / Metal 支持；离屏出片不回退到 WebGL' });
    try { device = await adapter.requestDevice({ requiredFeatures: [...adapter.features] }); }
    catch (e) { throw new CliError('env.webgpu-unavailable', `Dawn 创建 GPU 设备失败：${e.message}`, { hint: '检查显卡驱动与当前 GPU 资源' }); }
    ownsDevice = true;
  }
  const limit = device.limits.maxTextureDimension2D;
  if (width > limit || height > limit) {
    if (ownsDevice) device.destroy();
    throw usageError('bad-value', `画幅 ${width}x${height} 超过设备纹理边长上限 ${limit}`, '减小 --size，或使用支持该画幅的 GPU');
  }
  const clock = createFrameClock();
  const canvas = {
    width, height, style: {}, addEventListener() {}, removeEventListener() {},
    getContext() { throw new Error('离屏宿主没有画布上下文：作品只能画进宿主给的渲染目标'); },
  };
  let renderer, fault = null;
  const recordFault = info => { fault ??= new CliError('failure.gpu', `GPU 错误：${info?.message || '设备不可用'}`, { hint: '检查显存与驱动，减少并发或画幅后重试' }); };
  const onGpuError = event => recordFault(event?.error ?? event);
  try {
    await withInitLock(async () => {
      const prevSelfDesc = Object.getOwnPropertyDescriptor(globalThis, 'self');
      globalThis.self = clock.self;
      try {
        renderer = new THREE.WebGPURenderer({ canvas, antialias: false, device });
        renderer.onError = renderer.onDeviceLost = recordFault;
        await renderer.init();
        if (!renderer.backend.isWebGPUBackend) throw new CliError('env.webgpu-unavailable', 'Dawn 未建立 WebGPU 后端', { hint: '检查显卡驱动，离屏出片不支持 WebGL 回退' });
      } finally {
        if (prevSelfDesc !== undefined) Object.defineProperty(globalThis, 'self', prevSelfDesc);
        else delete globalThis.self;
      }
    });
  } catch (e) {
    try { await renderer?.dispose?.(); } catch { /* 忽略清理异常 */ }
    if (ownsDevice) { try { device.destroy(); } catch { /* 忽略清理异常 */ } }
    throw e;
  }
  device.addEventListener('uncapturederror', onGpuError);
  const check = () => { if (fault) throw fault; };
  renderer.setSize(width, height, false);
  const target = new THREE.RenderTarget(width, height, {
    colorSpace: THREE.SRGBColorSpace, ...(depthBuffer === false ? { depthBuffer: false } : {}),
  });
  let targetNoDepth = null;
  const targetFor = work => {
    if (depthBuffer === false || work?.depthBuffer !== false) return target;
    return targetNoDepth ??= new THREE.RenderTarget(width, height, { colorSpace: THREE.SRGBColorSpace, depthBuffer: false });
  };
  const pipelines = [], works = [];
  let yuvPacker = null, rgbaReader = null;
  const defaultReadback = renderer.readRenderTargetPixelsAsync;
  const pipeline = node => {
    const p = new THREE.RenderPipeline(renderer, node);
    p.outputColorTransform = false;
    pipelines.push(p);
    return p;
  };
  // 读回一律读「画之前选定的那个目标」：作品可能在 render() 里改 depthBuffer，画完再重选会读到没画过的另一个目标
  const stepped = new WeakMap();   // 作品 → stepFrame 实际画的目标
  const readRgba = rt => {
    const gpuTex = renderer.backend?.get?.(rt.texture)?.texture;
    // 作品可以覆盖渲染器读回方法，自定义读回沿用原接口。
    if (renderer.readRenderTargetPixelsAsync === defaultReadback && gpuTex &&
        typeof device.createCommandEncoder === 'function' && globalThis.GPUBufferUsage && globalThis.GPUMapMode &&
        (!gpuTex.format || gpuTex.format === 'rgba8unorm' || gpuTex.format === 'rgba8unorm-srgb')) {
      rgbaReader ??= createRgbaReader({ device: renderer.backend.device, width, height });
      return rgbaReader.readTexture(gpuTex).then(px => { check(); return px; });
    }
    return renderer.readRenderTargetPixelsAsync(rt, 0, 0, width, height).then(px => { check(); return px; });
  };
  const readYuv = rt => {
    yuvPacker ??= createYuvPacker({ device: renderer.backend.device, width, height });
    const gpuTex = renderer.backend.get(rt.texture)?.texture;
    if (!gpuTex) throw new CliError('failure.gpu', '渲染目标未分配 GPU 纹理（作品 render(f) 没有向目标绘制任何内容）', null);
    return yuvPacker.packTexture(gpuTex).then(px => { check(); return px; });
  };
  return {
    THREE, TSL, renderer, device: renderer.backend.device, width, height, fps, pipeline,
    isFaulted: () => Boolean(fault),
    async load(file, { cacheBust } = {}) {
      const url = pathToFileURL(file);
      if (cacheBust) url.searchParams.set('v', String(cacheBust));
      const mod = await import(url.href);
      if (typeof mod.build !== 'function') throw new TypeError(`${file} 没有导出 build(ctx)：作品模块契约见 docs/offscreen/README.md 2.1`);
      const work = await mod.build({ THREE, TSL, renderer, width, height, fps, pipeline, query: new URLSearchParams(query) });   // build 可以是 async（真片要先载字体、画布）
      if (typeof work?.render !== 'function') throw new TypeError(`${file} 的 build() 要返回 { render(f) }`);
      Object.defineProperty(work, '__module', { value: mod, configurable: true });
      works.push(work);
      return work;
    },
    stepFrame(work, f) {
      check();
      clock.tick((f * 1000) / fps);
      const rt = targetFor(work);
      renderer.setRenderTarget(rt);
      work.render(f);
      check();
      stepped.set(work, rt);
    },
    renderFrame(work, f) {
      check();
      clock.tick((f * 1000) / fps);
      const rt = targetFor(work);
      renderer.setRenderTarget(rt);
      work.render(f);
      return readRgba(rt);
    },
    renderFrameYuv(work, f) {
      check();
      clock.tick((f * 1000) / fps);
      const rt = targetFor(work);
      renderer.setRenderTarget(rt);
      work.render(f);
      return readYuv(rt);
    },
    readFrame: (work, format) => {
      const rt = stepped.get(work) ?? targetFor(work);   // 该作品 stepFrame 实际画的那个目标；要紧跟在它的 stepFrame 之后读，同一目标被别的作品重画后读到的是后者
      return format === 'yuv420p' ? readYuv(rt) : readRgba(rt);
    },
    async dispose() {
      let firstErr;
      const run = fn => {
        try {
          const res = fn();
          if (res && typeof res.then === 'function') return res.catch(e => { firstErr ??= e; });
        } catch (e) {
          firstErr ??= e;
        }
        return null;
      };
      for (const w of works) { const p = run(() => w.dispose?.()); if (p) await p; }
      for (const p of pipelines) { const pr = run(() => p.dispose?.()); if (pr) await pr; }
      { const pr = run(() => yuvPacker?.dispose()); if (pr) await pr; }
      { const pr = run(() => rgbaReader?.dispose()); if (pr) await pr; }
      { const pr = run(() => device.removeEventListener('uncapturederror', onGpuError)); if (pr) await pr; }
      { const pr = run(() => target.dispose()); if (pr) await pr; }
      { const pr = run(() => targetNoDepth?.dispose()); if (pr) await pr; }
      { const pr = run(() => renderer.dispose()); if (pr) await pr; }
      if (ownsDevice) { const pr = run(() => device.destroy()); if (pr) await pr; }
      if (firstErr !== undefined) throw firstErr;
    },
  };
}
