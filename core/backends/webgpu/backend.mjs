// WebGPU RenderBackend 适配层：把离屏宿主会话收成统一 FramePacket，不经过字符串或中间文件。
import { assertFinitePixels, assertFinitePixelValue } from '../../kernel/spi.mjs';
import { agxEval, linearToSrgbChannel } from '../../media/color/agx.mjs';
import { createFramePacket, float32ToFloat16, rgba16fFromFloat32 } from '../frame-packet.mjs';

const AOV = ['depth', 'normal', 'objectId'];
const QUERIES = ['bbox3d', 'anchor', 'belowGround'];
const REQUESTED_FORMATS = ['rgba8', 'rgba16f'];
const RATIONAL_FPS_RE = /^[1-9]\d*\/[1-9]\d*$/;

function validateFormat(format) {
  if (format !== undefined && !REQUESTED_FORMATS.includes(format)) {
    throw new TypeError(`format 只能是 ${REQUESTED_FORMATS.join(' 或 ')}，给的是 ${String(format)}`);
  }
}

function clampUnitFinite(value, path = '/pixels') {
  assertFinitePixelValue(value, path);
  return value <= 0 ? 0 : value >= 1 ? 1 : value;
}

function linearToSrgb8(value) {
  return Math.round(linearToSrgbChannel(clampUnitFinite(value)) * 255);
}

function linearAlphaToU8(value, index) {
  return Math.round(clampUnitFinite(value, `/pixels/${index}`) * 255);
}

function srgb8ToLinear(byte) {
  const s = byte / 255;
  return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
}

function float16ToFloat32(bits) {
  const sign = (bits & 0x8000) ? -1 : 1;
  const exp = (bits >>> 10) & 0x1f;
  const mant = bits & 0x03ff;
  if (exp === 0) return mant === 0 ? (sign < 0 ? -0 : 0) : sign * (2 ** -14) * (mant / 1024);
  if (exp === 0x1f) return mant === 0 ? sign * Infinity : NaN;
  return sign * (2 ** (exp - 15)) * (1 + mant / 1024);
}

function encodeLinearRgb(r, g, b, displayReferred) {
  return displayReferred
    ? [linearToSrgbChannel(clampUnitFinite(r)), linearToSrgbChannel(clampUnitFinite(g)), linearToSrgbChannel(clampUnitFinite(b))]
    : agxEval([r, g, b], { look: 'mhc', encodeSrgb: true });
}

function rgba8FromLinearFloat32(colorF32, displayReferred = false) {
  if (!(colorF32 instanceof Float32Array) || colorF32.length % 4 !== 0) {
    throw new TypeError('rgba8FromLinearFloat32 需要长度为 4 的倍数的 Float32Array');
  }
  assertFinitePixels('rgba32f', colorF32, '/pixels');
  const out = new Uint8Array(colorF32.length);
  for (let i = 0; i < colorF32.length; i += 4) {
    const [sr, sg, sb] = encodeLinearRgb(colorF32[i], colorF32[i + 1], colorF32[i + 2], displayReferred);
    out[i] = Math.round(sr * 255);
    out[i + 1] = Math.round(sg * 255);
    out[i + 2] = Math.round(sb * 255);
    out[i + 3] = linearAlphaToU8(colorF32[i + 3], i + 3);
  }
  return out;
}

function rgba8FromRgba16f(pixels, displayReferred = false) {
  if (!(pixels instanceof Uint16Array) || pixels.length % 4 !== 0) {
    throw new TypeError('rgba8FromRgba16f 需要长度为 4 的倍数的 Uint16Array');
  }
  assertFinitePixels('rgba16f', pixels, '/pixels');
  const out = new Uint8Array(pixels.length);
  for (let i = 0; i < pixels.length; i += 4) {
    const [sr, sg, sb] = encodeLinearRgb(
      float16ToFloat32(pixels[i]),
      float16ToFloat32(pixels[i + 1]),
      float16ToFloat32(pixels[i + 2]),
      displayReferred,
    );
    out[i] = Math.round(sr * 255);
    out[i + 1] = Math.round(sg * 255);
    out[i + 2] = Math.round(sb * 255);
    out[i + 3] = linearAlphaToU8(float16ToFloat32(pixels[i + 3]), i + 3);
  }
  return out;
}

function rgba8FromGbrpf32le(pixels, width, height, displayReferred = false) {
  const count = width * height;
  if (!(pixels instanceof Float32Array) || pixels.length !== count * 3) {
    throw new TypeError('rgba8FromGbrpf32le 需要长度为 3*W*H 的 Float32Array');
  }
  assertFinitePixels('gbrpf32le', pixels, '/pixels');
  const out = new Uint8Array(count * 4);
  for (let i = 0; i < count; i++) {
    const j = i * 4;
    const [sr, sg, sb] = encodeLinearRgb(pixels[count * 2 + i], pixels[i], pixels[count + i], displayReferred);
    out[j] = Math.round(sr * 255);
    out[j + 1] = Math.round(sg * 255);
    out[j + 2] = Math.round(sb * 255);
    out[j + 3] = 255;
  }
  return out;
}

/** 平面 gbrpf32le（线性光 G|B|R）转交错 half-float RGBA，alpha 补不透明；不裁剪，保留 HDR。 */
function rgba16fFromGbrpf32le(pixels, width, height) {
  const count = width * height;
  if (!(pixels instanceof Float32Array) || pixels.length !== count * 3) {
    throw new TypeError('rgba16fFromGbrpf32le 需要长度为 3*W*H 的 Float32Array');
  }
  assertFinitePixels('gbrpf32le', pixels, '/pixels');
  const out = new Uint16Array(count * 4);
  for (let i = 0; i < count; i++) {
    const j = i * 4;
    out[j] = float32ToFloat16(pixels[count * 2 + i]);
    out[j + 1] = float32ToFloat16(pixels[i]);
    out[j + 2] = float32ToFloat16(pixels[count + i]);
    out[j + 3] = 0x3c00;
  }
  return assertFinitePixels('rgba16f', out, '/pixels');
}

function rgba16fFromSrgb8(pixels) {
  const out = new Uint16Array(pixels.length);
  for (let i = 0; i < pixels.length; i += 4) {
    out[i] = float32ToFloat16(srgb8ToLinear(pixels[i]));
    out[i + 1] = float32ToFloat16(srgb8ToLinear(pixels[i + 1]));
    out[i + 2] = float32ToFloat16(srgb8ToLinear(pixels[i + 2]));
    out[i + 3] = float32ToFloat16(pixels[i + 3] / 255);
  }
  return out;
}

/** 线性 8-bit RGBA（linear-rec709）转 sRGB8，alpha 原样透传。 */
function rgba8FromLinearU8(p) {
  const o = new Uint8Array(p.length);
  for (let i = 0; i < p.length; i += 4) {
    o[i] = linearToSrgb8(p[i] / 255);
    o[i + 1] = linearToSrgb8(p[i + 1] / 255);
    o[i + 2] = linearToSrgb8(p[i + 2] / 255);
    o[i + 3] = p[i + 3];
  }
  return o;
}

/** 线性 8-bit RGBA（linear-rec709）转 half-float RGBA，不施 sRGB EOTF。 */
function rgba16fFromLinearU8(p) {
  const o = new Uint16Array(p.length);
  for (let i = 0; i < p.length; i += 4) {
    o[i] = float32ToFloat16(p[i] / 255);
    o[i + 1] = float32ToFloat16(p[i + 1] / 255);
    o[i + 2] = float32ToFloat16(p[i + 2] / 255);
    o[i + 3] = float32ToFloat16(p[i + 3] / 255);
  }
  return o;
}

const PIXEL_SPEC = { rgba8: [Uint8Array, 4], rgba16f: [Uint16Array, 4], gbrpf32le: [Float32Array, 3] };

/** 按 (srcFormat, srcColorSpace) 做 Fail-Closed 校验并按目标格式完整分派转换。 */
function convertOffscreenFrame(raw, opts, width, height) {
  const count = width * height;
  const hasColorF32 = raw.colorF32 !== undefined;
  let srcFormat = 'colorF32';
  let srcColorSpace = 'linear-rec709';
  let pixels = raw.colorF32;
  if (hasColorF32) {
    if (!(pixels instanceof Float32Array) || pixels.length % 4 !== 0) {
      throw new TypeError('colorF32 必须是长度为 4 的倍数的 Float32Array');
    }
  } else {
    srcFormat = raw.format ?? 'rgba8';
    srcColorSpace = raw.colorSpace ?? (srcFormat === 'rgba8' ? 'srgb' : 'linear-rec709');
    pixels = raw.pixels;
    const spec = Object.hasOwn(PIXEL_SPEC, srcFormat) ? PIXEL_SPEC[srcFormat] : null;
    if (!spec) throw new TypeError(`不支持的像素格式：${String(srcFormat)}`);
    if (srcColorSpace !== 'srgb' && srcColorSpace !== 'linear-rec709') {
      throw new TypeError(`不支持的 colorSpace：${String(srcColorSpace)}`);
    }
    if (srcColorSpace === 'srgb' && srcFormat !== 'rgba8') {
      throw new TypeError(`${srcFormat} 帧不能标记为 srgb 色彩空间`);
    }
    if (!(pixels instanceof spec[0]) || pixels.length !== count * spec[1]) {
      throw new TypeError(`${srcFormat} 帧的 pixels 类型或长度与格式不匹配`);
    }
  }

  if (raw.colorRef !== undefined && raw.colorRef !== 'scene' && raw.colorRef !== 'display') {
    throw new TypeError(`不支持的 colorRef：${String(raw.colorRef)}`);
  }
  const srcColorRef = raw.colorRef;
  if (opts.format !== 'rgba8' && opts.format !== 'rgba16f') {
    const ref = srcColorRef ? { colorRef: srcColorRef } : {};
    return srcFormat === 'colorF32'
      ? { format: 'rgba16f', colorSpace: 'linear-rec709', ...ref, pixels: rgba16fFromFloat32(pixels) }
      : { format: srcFormat, colorSpace: srcColorSpace, ...ref, pixels };
  }
  const wantRgba8 = opts.format === 'rgba8';
  const linear = srcColorSpace === 'linear-rec709';
  const displayReferred = srcColorRef === 'display';
  const dst = wantRgba8 ? { format: 'rgba8', colorSpace: 'srgb' } : { format: 'rgba16f', colorSpace: 'linear-rec709' };
  const keepRef = !wantRgba8 && srcColorRef ? { colorRef: srcColorRef } : {};
  if (srcFormat === 'colorF32') return { ...dst, ...keepRef, pixels: wantRgba8 ? rgba8FromLinearFloat32(pixels, displayReferred) : rgba16fFromFloat32(pixels) };
  if (srcFormat === 'rgba8' && linear) return { ...dst, ...(wantRgba8 ? {} : { colorRef: srcColorRef ?? 'display' }), pixels: wantRgba8 ? rgba8FromLinearU8(pixels) : rgba16fFromLinearU8(pixels) };
  if (srcFormat === 'rgba8') return { ...dst, ...(wantRgba8 ? {} : { colorRef: 'display' }), pixels: wantRgba8 ? pixels : rgba16fFromSrgb8(pixels) };
  if (srcFormat === 'rgba16f') return { ...dst, ...keepRef, pixels: wantRgba8 ? rgba8FromRgba16f(pixels, displayReferred) : pixels };
  return { ...dst, ...keepRef, pixels: wantRgba8 ? rgba8FromGbrpf32le(pixels, width, height, displayReferred) : rgba16fFromGbrpf32le(pixels, width, height) };
}

export function parseFpsNumber(fps) {
  if (typeof fps === 'number') {
    if (Number.isFinite(fps) && fps > 0) return fps;
    throw new TypeError(`fps 必须是有限正数，给的是 ${String(fps)}`);
  }
  if (typeof fps === 'string' && RATIONAL_FPS_RE.test(fps)) {
    const [numStr, denStr] = fps.split('/');
    const num = Number(numStr);
    const den = Number(denStr);
    if (Number.isSafeInteger(num) && Number.isSafeInteger(den) && num > 0 && den > 0) {
      const value = num / den;
      if (Number.isFinite(value) && value > 0) return value;
    }
  }
  throw new TypeError(`fps 必须是有限正数或正整数有理数 "分子/分母"，给的是 ${String(fps)}`);
}

export function isCompiledShotPlan(shotPlan) {
  if (shotPlan === null || typeof shotPlan !== 'object' || Array.isArray(shotPlan)) return false;
  const size = shotPlan.output?.size;
  if (!Array.isArray(size) || size.length !== 2) return false;
  if (!Number.isSafeInteger(size[0]) || size[0] <= 0 || !Number.isSafeInteger(size[1]) || size[1] <= 0) return false;
  return typeof shotPlan.module === 'string' && shotPlan.module.trim().length > 0;
}

function validateAov(aov) {
  if (!Array.isArray(aov) || aov.some((name) => !AOV.includes(name))) {
    throw new TypeError(`aov 只能是 ${AOV.join('、')} 的子集`);
  }
}

function releaseHost(host) {
  if (typeof host?.dispose === 'function') return host.dispose();
  if (typeof host?.close === 'function') return host.close();
  return undefined;
}

function createSessionLifecycle(host, signal, releaseInner) {
  let closed = false;
  let closing;
  function close() {
    if (closed) return closing ?? Promise.resolve();
    closed = true;
    closing = (async () => {
      let failure;
      try { await releaseInner(); } catch (error) { failure = error; }
      try { await releaseHost(host); } catch (error) {
        failure = failure ? new AggregateError([failure, error], 'WebGPU 会话与宿主关闭都失败') : error;
      }
      if (failure) throw failure;
    })().finally(() => { closing = undefined; });
    return closing;
  }
  async function run(operation) {
    let onAbort;
    try {
      signal?.throwIfAborted();
      if (closed) throw new Error('WebGPU 会话已经关闭');
      if (!signal) return await operation();
      const aborted = new Promise((_, reject) => {
        onAbort = () => reject(signal.reason);
        signal.addEventListener('abort', onAbort, { once: true });
      });
      const result = await Promise.race([aborted, Promise.resolve().then(() => {
        signal.throwIfAborted();
        return operation();
      })]);
      signal.throwIfAborted();
      return result;
    } catch (error) {
      if (!signal?.aborted) throw error;
      void close().catch(() => {});
      throw signal.reason;
    } finally {
      if (onAbort) signal.removeEventListener('abort', onAbort);
    }
  }
  return { close, run };
}

function wrapLegacySession(session, { run, close }) {
  return {
    async renderFrame(frame, opts = {}) {
      const aov = opts.aov ?? [];
      validateAov(aov);
      validateFormat(opts.format);
      const result = await run(() => session.render(frame, {}, ['color', 'meta', ...aov]));
      const aux = new Map();
      for (const name of aov) {
        const layer = result.layers?.[name];
        if (!layer) throw new Error(`WebGPU 后端没有交出 ${name} 辅助层`);
        aux.set(name, layer.data);
      }
      const wantRgba8 = opts.format === 'rgba8';
      return createFramePacket({
        frame: result.meta.frame,
        width: result.width,
        height: result.height,
        colorSpace: wantRgba8 ? 'srgb' : 'linear-rec709',
        format: wantRgba8 ? 'rgba8' : 'rgba16f',
        pixels: wantRgba8 ? rgba8FromLinearFloat32(result.colorF32) : rgba16fFromFloat32(result.colorF32),
        ...(aux.size ? { aux } : {}),
        telemetry: { entities: result.meta.entities, texts: result.meta.texts, luma: result.meta.stats?.luma ?? null },
      });
    },
    async inspectFrame(frame) {
      return (await run(() => session.render(frame, {}, ['meta']))).meta;
    },
    async queryScene(frame, query) {
      return run(() => session.query(frame, query));
    },
    close,
  };
}

function wrapOffscreenSession(host, work, { width, height, run, close }) {
  return {
    async renderFrame(frame, opts = {}) {
      const aov = opts.aov ?? [];
      validateAov(aov);
      validateFormat(opts.format);
      const raw = await run(() => host.renderFrame(work, frame, opts));
      if (raw instanceof Uint8Array) {
        if (aov.length > 0) throw new Error(`WebGPU 后端没有交出 ${aov[0]} 辅助层`);
        if (opts.format === 'rgba16f') {
          return createFramePacket({
            frame,
            width,
            height,
            colorSpace: 'linear-rec709',
            colorRef: 'display',
            format: 'rgba16f',
            pixels: rgba16fFromSrgb8(raw),
          });
        }
        return createFramePacket({
          frame,
          width,
          height,
          colorSpace: 'srgb',
          format: 'rgba8',
          pixels: raw,
        });
      }
      if (!raw || typeof raw !== 'object') {
        throw new TypeError('WebGPU 离屏宿主 renderFrame 必须返回 Uint8Array 或帧对象');
      }
      const aux = new Map();
      for (const name of aov) {
        const layer = raw.layers?.[name];
        const data = ArrayBuffer.isView(layer) ? layer : layer?.data;
        if (!data) throw new Error(`WebGPU 后端没有交出 ${name} 辅助层`);
        aux.set(name, data);
      }
      const outWidth = raw.width ?? width;
      const outHeight = raw.height ?? height;
      const hasSpatial = raw.meta && typeof raw.meta === 'object'
        && (opts.inspect === true || typeof raw.meta.tier === 'string' || raw.meta.probes !== undefined || raw.meta.warnings !== undefined);
      const telemetry = raw.meta && typeof raw.meta === 'object'
        ? {
          entities: raw.meta.entities ?? [],
          texts: raw.meta.texts ?? [],
          luma: raw.meta.stats?.luma ?? raw.meta.luma ?? null,
          ...(hasSpatial ? { spatial: raw.meta } : {}),
        }
        : undefined;
      const { format, colorSpace, colorRef, pixels } = convertOffscreenFrame(raw, opts, outWidth, outHeight);

      return createFramePacket({
        frame: raw.meta?.frame ?? raw.frame ?? frame,
        width: outWidth,
        height: outHeight,
        colorSpace,
        ...(colorRef ? { colorRef } : {}),
        format,
        pixels,
        ...(aux.size ? { aux } : {}),
        ...(telemetry ? { telemetry } : {}),
      });
    },
    async inspectFrame(frame) {
      return run(() => (
        typeof host.inspectFrame === 'function'
          ? host.inspectFrame(work, frame)
          : { frame, width, height, entities: [], texts: [] }
      ));
    },
    async queryScene(frame, query) {
      return run(() => {
        if (typeof host.queryScene === 'function') return host.queryScene(work, frame, query);
        throw new Error('离屏 WebGPU 宿主不支持 queryScene');
      });
    },
    close,
  };
}

/**
 * openHost / openOffscreenHost 由宿主层注入（Node + Dawn 的装载、探测和渲染实现都在那里），这里只负责标准 RenderBackend 外形。
 * 同时兼容 Legacy shotPlan ({ input, env }) 与标准 CompiledShotPlan ({ output: { size, fps }, module, colorRef })。
 */
export function createWebGpuRenderBackend({ openHost, openOffscreenHost, resolveModulePath, id = 'webgpu' } = {}) {
  if (openHost !== undefined && typeof openHost !== 'function') {
    throw new TypeError('createWebGpuRenderBackend 的 openHost 必须是函数');
  }
  if (openOffscreenHost !== undefined && typeof openOffscreenHost !== 'function') {
    throw new TypeError('createWebGpuRenderBackend 的 openOffscreenHost 必须是函数');
  }
  if (typeof openHost !== 'function' && typeof openOffscreenHost !== 'function') {
    throw new TypeError('createWebGpuRenderBackend 需要 openHost 或 openOffscreenHost 函数');
  }
  if (resolveModulePath !== undefined && typeof resolveModulePath !== 'function') {
    throw new TypeError('createWebGpuRenderBackend 的 resolveModulePath 必须是函数');
  }
  return {
    id,
    deviceClass: 'gpu',
    capabilities: { aov: [...AOV], sceneQuery: [...QUERIES] },

    async open(shotPlan, signal = shotPlan?.env?.signal) {
      if (shotPlan?.input && shotPlan?.env) {
        if (typeof openHost !== 'function') {
          throw new TypeError('Legacy shotPlan（含 input 与 env）需要 openHost 函数');
        }
        signal?.throwIfAborted();
        let host;
        try { host = await openHost({ signal }); } catch (error) {
          signal?.throwIfAborted();
          throw error;
        }
        let session;
        const lifecycle = createSessionLifecycle(host, signal, () => session?.close());
        try {
          signal?.throwIfAborted();
          session = await host.open(shotPlan.input, { ...shotPlan.env, signal });
          signal?.throwIfAborted();
        } catch (error) {
          try { await lifecycle.close(); } catch (closeError) {
            throw new AggregateError([error, closeError], 'WebGPU 宿主打开与清理都失败', { cause: closeError });
          }
          signal?.throwIfAborted();
          throw error;
        }
        return wrapLegacySession(session, lifecycle);
      }

      if (isCompiledShotPlan(shotPlan)) {
        const [width, height] = shotPlan.output.size;
        const fps = parseFpsNumber(shotPlan.output.fps);
        signal?.throwIfAborted();
        const factory = openOffscreenHost ?? openHost;
        let host;
        try {
          host = await factory({ width, height, fps, shotPlan, signal });
        } catch (error) {
          signal?.throwIfAborted();
          throw error;
        }
        let work;
        let session;
        const lifecycle = createSessionLifecycle(host, signal, async () => {
          // core/backends/webgpu/host.mjs 会在 host.dispose() 内统一释放已装载 works，仅无 dispose 的 close()-only 宿主需在此清理 work。
          if (typeof work?.dispose === 'function' && typeof host?.dispose !== 'function') await work.dispose();
          else if (typeof session?.close === 'function') await session.close();
        });
        try {
          signal?.throwIfAborted();
          if (typeof host?.load === 'function' && typeof host?.renderFrame === 'function') {
            const modulePath = resolveModulePath ? resolveModulePath(shotPlan.module, shotPlan) : shotPlan.module;
            work = await host.load(modulePath);
            signal?.throwIfAborted();
            return wrapOffscreenSession(host, work, { width, height, ...lifecycle });
          }
          if (typeof host?.open === 'function') {
            session = await host.open(shotPlan.input ?? shotPlan, { ...(shotPlan.env ?? {}), signal });
            signal?.throwIfAborted();
            return wrapLegacySession(session, lifecycle);
          }
          throw new TypeError('WebGPU 离屏宿主必须实现 load/renderFrame 或 open');
        } catch (error) {
          try { await lifecycle.close(); } catch (closeError) {
            throw new AggregateError([error, closeError], 'WebGPU 宿主打开与清理都失败', { cause: closeError });
          }
          signal?.throwIfAborted();
          throw error;
        }
      }

      throw new TypeError('shotPlan 必须带 input 与 env，或提供含 output.size 与 module 的标准 CompiledShotPlan');
    },
  };
}
