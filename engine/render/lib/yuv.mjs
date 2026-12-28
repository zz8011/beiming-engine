// 北冥引擎 · GPU 帧合成、时间超采样运动模糊与 BT.709 YUV420p 直出（video / shots / still 共用）。
// 借鉴开源项目 Leonxlnx/shanshui 的「GPU 着色器直转 YUV420 喂 FFmpeg + 帧内多子帧运动模糊」工程思路，纯自研干净室实现。
//
//   rgbToBt709Yuv420(rgba, w, h)         Node 端精确参考实现：RGBA8 顶行优先 → 有限范围 BT.709 yuv420p 平面字节流（1.5 × w × h 字节）
//   bt709Yuv420ToRgb(yuv, w, h)          Node 端逆变换参考实现：有限范围 BT.709 yuv420p → RGB24（单测核对色度与灰阶）
//   rawYuvInputArgs(w, h, fps)           FFmpeg 裸 yuv420p 管道输入参数（带 tv / bt709 四项色彩标记）
//   captureGpuFrame(film, t, opts)       在页面内跑 render(t)（samples > 1 时在线性光下累积子帧运动模糊），并在 WebGL2 中直接
//                                        输出 yuv420p 裸流或 png/jpeg Buffer；默认 samples=1 且非 yuv420 时外层仍走原 capture 路径。
//                                        opts.lock（shotLock 的返回值）在 samples > 1 时随每个样本交给页面：render(样本时刻, lock)，
//                                        页面按它选镜头，硬切前一帧的曝光不混进下一镜；单样本只调 render(t)
//   shotLock({ frame, start, fps, pageFps })   超采样时交给页面的选镜依据，成片采集、QA 重放、静帧、试渲共用这一条规则
import { RenderError } from './errors.mjs';
import { contextLostHint } from './gpu.mjs';
import { evaluateReturning } from './patch-check.mjs';
export { planAdaptiveExposure, createAdaptiveShutterStats } from './adaptive-shutter.mjs';

const clampByte = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);

/**
 * Node 端精确参考实现：RGBA8（顶行优先，每像素 4 字节，sRGB 0–255）→ 有限范围 BT.709 yuv420p 平面 Buffer。
 * 公式与 ITU-R BT.709-6 Studio Swing 一致：
 *   Y  = round(16  + 219 * (0.2126 R + 0.7152 G + 0.0722 B))        ∈ [16, 235]
 *   Cb = round(128 + 224 * (-0.114572106 R - 0.385427894 G + 0.5 B)) ∈ [16, 240]（2×2 邻域均值）
 *   Cr = round(128 + 224 * (0.5 R - 0.454152908 G - 0.045847092 B))  ∈ [16, 240]（2×2 邻域均值）
 */
export function rgbToBt709Yuv420(rgba, w, h) {
  if (w % 2 || h % 2) throw new RangeError(`yuv420p 要求宽高为偶数（收到 ${w}x${h}）`);
  const ySize = w * h, uvW = w >> 1, uvH = h >> 1, uvSize = uvW * uvH;
  const out = Buffer.allocUnsafe(ySize + uvSize * 2);
  const inv255 = 1 / 255;
  for (let y = 0; y < h; y++) {
    const rowOff = y * w;
    for (let x = 0; x < w; x++) {
      const k = (rowOff + x) * 4;
      const r = rgba[k] * inv255, g = rgba[k + 1] * inv255, b = rgba[k + 2] * inv255;
      const yy = Math.floor(16 + 219 * (0.2126 * r + 0.7152 * g + 0.0722 * b) + 0.5);
      out[rowOff + x] = clampByte(yy, 16, 235);
    }
  }
  const uBase = ySize, vBase = ySize + uvSize;
  const inv1020 = 1 / (255 * 4);
  for (let uy = 0; uy < uvH; uy++) {
    const y0 = uy * 2, y1 = y0 + 1;
    for (let ux = 0; ux < uvW; ux++) {
      const x0 = ux * 2, x1 = x0 + 1;
      const k00 = (y0 * w + x0) * 4, k10 = (y0 * w + x1) * 4;
      const k01 = (y1 * w + x0) * 4, k11 = (y1 * w + x1) * 4;
      const r = (rgba[k00] + rgba[k10] + rgba[k01] + rgba[k11]) * inv1020;
      const g = (rgba[k00 + 1] + rgba[k10 + 1] + rgba[k01 + 1] + rgba[k11 + 1]) * inv1020;
      const b = (rgba[k00 + 2] + rgba[k10 + 2] + rgba[k01 + 2] + rgba[k11 + 2]) * inv1020;
      const cb = Math.floor(128 + 224 * (-0.114572106 * r - 0.385427894 * g + 0.5 * b) + 0.5);
      const cr = Math.floor(128 + 224 * (0.5 * r - 0.454152908 * g - 0.045847092 * b) + 0.5);
      const idx = uy * uvW + ux;
      out[uBase + idx] = clampByte(cb, 16, 240);
      out[vBase + idx] = clampByte(cr, 16, 240);
    }
  }
  return out;
}

/** Node 端逆变换（最近邻色度上采样，供单测核对色彩矩阵与范围） */
export function bt709Yuv420ToRgb(yuv, w, h) {
  const ySize = w * h, uvW = w >> 1, uvSize = uvW * (h >> 1);
  const out = Buffer.allocUnsafe(w * h * 3);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const Y = (yuv[y * w + x] - 16) / 219;
      const cIdx = (y >> 1) * uvW + (x >> 1);
      const Cb = (yuv[ySize + cIdx] - 128) / 224;
      const Cr = (yuv[ySize + uvSize + cIdx] - 128) / 224;
      const r = Y + 1.5748 * Cr;
      const g = Y - 0.187324273 * Cb - 0.468124273 * Cr;
      const b = Y + 1.8556 * Cb;
      const k = (y * w + x) * 3;
      out[k] = clampByte(Math.round(r * 255), 0, 255);
      out[k + 1] = clampByte(Math.round(g * 255), 0, 255);
      out[k + 2] = clampByte(Math.round(b * 255), 0, 255);
    }
  }
  return out;
}

/** FFmpeg 从 stdin 接收裸有限范围 BT.709 yuv420p 的输入参数 */
export function rawYuvInputArgs(w, h, fps) {
  return [
    '-f', 'rawvideo', '-pix_fmt', 'yuv420p',
    '-color_range', 'tv', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709',
    '-s', `${w}x${h}`, '-framerate', String(fps), '-i', '-',
  ];
}

// 母版和顺序 QA 探针走相同的子帧时刻，片尾的快门不能越过片长。
export function exposureTimes(t, samples, shutter, fps, dur) {
  const count = Math.max(1, samples | 0);
  if (count === 1) return [t];
  const maxT = Number.isFinite(dur) && dur > 0 ? Math.max(0, dur - 1e-6) : Infinity;
  return Array.from({ length: count }, (_, s) => Math.min(maxT, t + (s / count) * (shutter / fps)));
}

// 超采样时整次曝光该锁在哪个镜头（一帧的曝光不混进两个镜头）：出片帧率与页面帧率一致时，按帧取给 { frame: 输出帧号 }；
// 按秒取，或帧率不一致（--any-fps，输出帧号不是页面的帧号）时，给 { start: 曝光起点秒 }，页面锁在起点时刻单样本会选中的镜头。
export function shotLock({ frame = null, start = null, fps, pageFps } = {}) {
  if (frame != null && Math.abs(fps - (pageFps ?? 24)) <= 1e-9) return { frame };
  const t0 = start ?? (frame != null ? frame / fps : null);
  return Number.isFinite(t0) ? { start: t0 } : null;
}

// 注入页面的惰性单例渲染合成与色彩转换代码（完全在浏览器沙盒内运行，不触发任何网络请求）
async function browserCaptureStep(arg) {
  const { times, format, quality, settle, w, h, lock } = arg;
  const state = (window.__BEIMING_GPU_CAPTURE ??= (() => {
    const glCanvas = document.createElement('canvas');
    glCanvas.width = 16;
    glCanvas.height = 16;
    const gl = glCanvas.getContext('webgl2', {
      alpha: false, depth: false, stencil: false, antialias: false,
      premultipliedAlpha: false, preserveDrawingBuffer: false,
    });
    if (!gl) throw new Error('浏览器不支持 WebGL2，无法执行 GPU 帧合成');
    const floatExt = Boolean(gl.getExtension('EXT_color_buffer_float'));

    const compile = (type, src) => {
      const s = gl.createShader(type);
      gl.shaderSource(s, src);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
        const log = gl.getShaderInfoLog(s);
        gl.deleteShader(s);
        throw new Error(`GPU 帧合成着色器编译失败：${log}`);
      }
      return s;
    };
    const link = (vsSrc, fsSrc) => {
      const p = gl.createProgram();
      const vs = compile(gl.VERTEX_SHADER, vsSrc);
      const fs = compile(gl.FRAGMENT_SHADER, fsSrc);
      gl.attachShader(p, vs);
      gl.attachShader(p, fs);
      gl.linkProgram(p);
      gl.deleteShader(vs);
      gl.deleteShader(fs);
      if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
        const log = gl.getProgramInfoLog(p);
        gl.deleteProgram(p);
        throw new Error(`GPU 帧合成程序链接失败：${log}`);
      }
      return p;
    };

    const FULL_VS = `#version 300 es
      const vec2 POS[3] = vec2[3](vec2(-1.0, -1.0), vec2(3.0, -1.0), vec2(-1.0, 3.0));
      void main() { gl_Position = vec4(POS[gl_VertexID], 0.0, 1.0); }`;

    // 把页面里一个可见 <canvas> 按其屏幕矩形 [x0, y0, x1, y1]（左上角为 (0,0)）画进顶行在 y=0 的 FBO
    const LAYER_VS = `#version 300 es
      uniform vec4 uRect;
      uniform vec2 uView;
      out vec2 vUv;
      const vec2 UV[6] = vec2[6](
        vec2(0.0, 0.0), vec2(1.0, 0.0), vec2(0.0, 1.0),
        vec2(0.0, 1.0), vec2(1.0, 0.0), vec2(1.0, 1.0)
      );
      void main() {
        vec2 uv = UV[gl_VertexID];
        vUv = uv;
        vec2 px = mix(uRect.xy, uRect.zw, uv);
        vec2 ndc = (px / uView) * 2.0 - 1.0;
        gl_Position = vec4(ndc, 0.0, 1.0);
      }`;
    const LAYER_FS = `#version 300 es
      precision highp float;
      uniform sampler2D uTex;
      uniform float uOpacity;
      in vec2 vUv;
      out vec4 fragColor;
      void main() {
        vec4 c = texture(uTex, vUv);
        fragColor = c * uOpacity;
      }`;

    // sRGB → 线性光累积（子帧权重 uWeight）
    const ACCUM_FS = `#version 300 es
      precision highp float;
      uniform sampler2D uSub;
      uniform float uWeight;
      out vec4 fragColor;
      vec3 srgbToLinear(vec3 c) {
        bvec3 lo = lessThanEqual(c, vec3(0.04045));
        vec3 a = c / 12.92;
        vec3 b = pow((c + 0.055) / 1.055, vec3(2.4));
        return mix(b, a, lo);
      }
      void main() {
        ivec2 p = ivec2(gl_FragCoord.xy);
        vec3 c = texelFetch(uSub, p, 0).rgb;
        fragColor = vec4(srgbToLinear(c) * uWeight, uWeight);
      }`;

    // 线性光 → sRGB
    const RESOLVE_FS = `#version 300 es
      precision highp float;
      uniform sampler2D uAccum;
      out vec4 fragColor;
      vec3 linearToSrgb(vec3 c) {
        c = clamp(c, 0.0, 1.0);
        bvec3 lo = lessThanEqual(c, vec3(0.0031308));
        vec3 a = c * 12.92;
        vec3 b = 1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055;
        return mix(b, a, lo);
      }
      void main() {
        ivec2 p = ivec2(gl_FragCoord.xy);
        vec3 lin = texelFetch(uAccum, p, 0).rgb;
        fragColor = vec4(linearToSrgb(lin), 1.0);
      }`;

    // 打包 BT.709 有限范围 Y 平面：每输出 RGBA8 像素写 4 个相邻水平像素的 Y
    const Y_PACK_FS = `#version 300 es
      precision highp float;
      uniform sampler2D uSrc;
      uniform int uWidth;
      out vec4 fragColor;
      float rgbToY(vec3 c) {
        float y = 16.0 + 219.0 * dot(c, vec3(0.2126, 0.7152, 0.0722));
        return clamp(floor(y + 0.5), 16.0, 235.0) / 255.0;
      }
      vec3 pick(int x, int y) {
        return texelFetch(uSrc, ivec2(min(x, uWidth - 1), y), 0).rgb;
      }
      void main() {
        int x0 = int(gl_FragCoord.x) * 4;
        int y = int(gl_FragCoord.y);
        fragColor = vec4(
          rgbToY(pick(x0, y)),
          rgbToY(pick(x0 + 1, y)),
          rgbToY(pick(x0 + 2, y)),
          rgbToY(pick(x0 + 3, y))
        );
      }`;

    // 打包 BT.709 有限范围 Cb / Cr 平面：上半高 [0, H/2) 写 Cb，下半高 [H/2, H) 写 Cr，每像素写 4 个 2×2 块
    const UV_PACK_FS = `#version 300 es
      precision highp float;
      uniform sampler2D uSrc;
      uniform int uWidth;
      uniform int uHalfH;
      out vec4 fragColor;
      vec3 box2x2(int bx, int by) {
        int x0 = min(bx * 2, uWidth - 1);
        int x1 = min(bx * 2 + 1, uWidth - 1);
        int y0 = by * 2;
        int y1 = by * 2 + 1;
        return 0.25 * (
          texelFetch(uSrc, ivec2(x0, y0), 0).rgb +
          texelFetch(uSrc, ivec2(x1, y0), 0).rgb +
          texelFetch(uSrc, ivec2(x0, y1), 0).rgb +
          texelFetch(uSrc, ivec2(x1, y1), 0).rgb
        );
      }
      float toCb(vec3 c) {
        float v = 128.0 + 224.0 * dot(c, vec3(-0.114572106, -0.385427894, 0.5));
        return clamp(floor(v + 0.5), 16.0, 240.0) / 255.0;
      }
      float toCr(vec3 c) {
        float v = 128.0 + 224.0 * dot(c, vec3(0.5, -0.454152908, -0.045847092));
        return clamp(floor(v + 0.5), 16.0, 240.0) / 255.0;
      }
      void main() {
        int bx0 = int(gl_FragCoord.x) * 4;
        int row = int(gl_FragCoord.y);
        if (row < uHalfH) {
          fragColor = vec4(
            toCb(box2x2(bx0, row)),
            toCb(box2x2(bx0 + 1, row)),
            toCb(box2x2(bx0 + 2, row)),
            toCb(box2x2(bx0 + 3, row))
          );
        } else {
          int ry = row - uHalfH;
          fragColor = vec4(
            toCr(box2x2(bx0, ry)),
            toCr(box2x2(bx0 + 1, ry)),
            toCr(box2x2(bx0 + 2, ry)),
            toCr(box2x2(bx0 + 3, ry))
          );
        }
      }`;

    const vao = gl.createVertexArray();
    const layerProg = link(LAYER_VS, LAYER_FS);
    const accumProg = link(FULL_VS, ACCUM_FS);
    const resolveProg = link(FULL_VS, RESOLVE_FS);
    const yProg = link(FULL_VS, Y_PACK_FS);
    const uvProg = link(FULL_VS, UV_PACK_FS);

    const layerTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, layerTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

    const makeFbo = (fw, fh, internalFormat, formatEnum, typeEnum) => {
      const tex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texImage2D(gl.TEXTURE_2D, 0, internalFormat, fw, fh, 0, formatEnum, typeEnum, null);
      const fbo = gl.createFramebuffer();
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
      return { tex, fbo, w: fw, h: fh };
    };

    const killFbo = o => {
      if (!o) return;
      gl.deleteFramebuffer(o.fbo);
      gl.deleteTexture(o.tex);
    };

    return {
      gl, vao, floatExt, layerTex,
      layerProg, accumProg, resolveProg, yProg, uvProg,
      uRect: gl.getUniformLocation(layerProg, 'uRect'),
      uView: gl.getUniformLocation(layerProg, 'uView'),
      uLayerTex: gl.getUniformLocation(layerProg, 'uTex'),
      uOpacity: gl.getUniformLocation(layerProg, 'uOpacity'),
      uSub: gl.getUniformLocation(accumProg, 'uSub'),
      uWeight: gl.getUniformLocation(accumProg, 'uWeight'),
      uAccum: gl.getUniformLocation(resolveProg, 'uAccum'),
      uYSrc: gl.getUniformLocation(yProg, 'uSrc'),
      uYWidth: gl.getUniformLocation(yProg, 'uWidth'),
      uUvSrc: gl.getUniformLocation(uvProg, 'uSrc'),
      uUvWidth: gl.getUniformLocation(uvProg, 'uWidth'),
      uUvHalfH: gl.getUniformLocation(uvProg, 'uHalfH'),
      makeFbo, killFbo,
      curW: 0, curH: 0, padW: 0,
      sub: null, accum: null, resolved: null, yFbo: null, uvFbo: null,
      yuvOut: null, yScratch: null, uvScratch: null, rgbaScratch: null, encCanvas: null, encCtx: null,
    };
  })());

  const { gl } = state;
  if (state.curW !== w || state.curH !== h) {
    state.killFbo(state.sub);
    state.killFbo(state.accum);
    state.killFbo(state.resolved);
    state.killFbo(state.yFbo);
    state.killFbo(state.uvFbo);
    const padW = (w + 7) & ~7;
    state.curW = w;
    state.curH = h;
    state.padW = padW;
    state.sub = state.makeFbo(w, h, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE);
    state.accum = state.floatExt
      ? state.makeFbo(w, h, gl.RGBA16F, gl.RGBA, gl.HALF_FLOAT)
      : state.makeFbo(w, h, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE);
    state.resolved = state.makeFbo(w, h, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE);
    state.yFbo = state.makeFbo(padW >> 2, h, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE);
    state.uvFbo = state.makeFbo(padW >> 3, h, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE);
    state.yuvOut = new Uint8Array((w * h * 3) >> 1);
    state.yScratch = padW === w ? null : new Uint8Array(padW * h);
    state.uvScratch = padW === w ? null : new Uint8Array((padW >> 1) * h);
    state.rgbaScratch = new Uint8Array(w * h * 4);
  }

  const parseBg = () => {
    for (const el of [document.body, document.documentElement]) {
      if (!el) continue;
      const bg = getComputedStyle(el).backgroundColor || '';
      const m = /rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,/\s]+([\d.]+))?\s*\)/.exec(bg);
      if (m) {
        const a = m[4] === undefined ? 1 : Number(m[4]);
        if (a > 0) return [(Number(m[1]) / 255) * a, (Number(m[2]) / 255) * a, (Number(m[3]) / 255) * a];
      }
    }
    return [0, 0, 0];
  };

  const compositeDomCanvases = () => {
    const [br, bg, bb] = parseBg();
    gl.bindFramebuffer(gl.FRAMEBUFFER, state.sub.fbo);
    gl.viewport(0, 0, w, h);
    gl.disable(gl.BLEND);
    gl.clearColor(br, bg, bb, 1.0);
    gl.clear(gl.COLOR_BUFFER_BIT);

    const canvases = document.querySelectorAll('canvas');
    gl.useProgram(state.layerProg);
    gl.bindVertexArray(state.vao);
    gl.uniform2f(state.uView, w, h);
    gl.uniform1i(state.uLayerTex, 0);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, state.layerTex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);

    for (let i = 0; i < canvases.length; i++) {
      const c = canvases[i];
      if (!c.width || !c.height) continue;
      const cs = getComputedStyle(c);
      if (cs.display === 'none' || cs.visibility === 'hidden') continue;
      const op = Number(cs.opacity ?? 1);
      if (!(op > 0)) continue;
      const rect = c.getBoundingClientRect();
      if (!(rect.width > 0 && rect.height > 0)) continue;
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, c);
      gl.uniform4f(state.uRect, rect.left, rect.top, rect.right, rect.bottom);
      gl.uniform1f(state.uOpacity, op);
      gl.drawArrays(gl.TRIANGLES, 0, 6);
    }
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.disable(gl.BLEND);
  };

  let activeTimes = times;
  let shutterStats = null;
  const shutterVal = arg.shutter ?? 0.5;
  const fpsVal = arg.fps ?? 24;
  const dtVal = shutterVal / fpsVal;
  const t0Val = times[0];
  if (arg.phase !== 'remaining' || arg.adaptive === false || times.length <= 1) {
    state.adaptivePlan = null;
  }
  try {
    if (times.length > 1 && arg.adaptive !== false) {
      if (arg.phase === 'remaining') {
        const plan = state.adaptivePlan;
        state.adaptivePlan = null;
        if (plan && plan.t0 === t0Val && plan.dt === dtVal && plan.samples === times.length && plan.shutter === shutterVal) {
          ({ activeTimes, shutterStats } = plan);
        }
      } else {
        const requested = times.length;
        const probeFn = typeof window.__BEIMING_SHUTTER_PROBE__ === 'function' ? window.__BEIMING_SHUTTER_PROBE__ : null;
        if (!probeFn) {
          shutterStats = { requestedSamples: requested, actualSamples: requested, maxTravelPx: null, reason: 'fail-closed:no-probe', appearanceJump: false, guarded: true };
        } else {
          const dt = dtVal, t0 = t0Val;
          const maxT = Number.isFinite(arg.dur) && arg.dur > 0 ? Math.max(0, arg.dur - 1e-6) : Infinity;
          const pTimes = [t0, Math.min(maxT, t0 + 0.4 * dt), Math.min(maxT, t0 + dt)];
          const TIME_RE = /(?:^|_)(?:u?time|itime|t|u?frame|uf|u?clock|u?sec|u?phase|elapsed)(?:$|_)/i;
          const TEX_SLOTS = ['map', 'alphaMap', 'emissiveMap', 'roughnessMap', 'metalnessMap', 'normalMap', 'bumpMap', 'displacementMap', 'aoMap', 'lightMap', 'envMap', 'specularMap', 'gradientMap', 'matcap', 'clearcoatMap', 'sheenColorMap', 'transmissionMap', 'specularIntensityMap', 'specularColorMap'];
          const MAT_NUMS = ['opacity', 'alpha', 'alphaTest', 'emissiveIntensity', 'roughness', 'metalness', 'ior', 'reflectivity', 'sheen', 'sheenRoughness', 'clearcoat', 'clearcoatRoughness', 'transmission', 'thickness', 'attenuationDistance', 'envMapIntensity', 'aoMapIntensity', 'lightMapIntensity', 'bumpScale', 'displacementScale', 'displacementBias', 'shininess', 'specularIntensity'];
          const MAT_COLS = ['color', 'emissive', 'sheenColor', 'attenuationColor', 'specularColor', 'specular'];
          const mul4 = (a, b) => Array.from({ length: 16 }, (_, idx) => { const r = idx & 3, c = idx & 12; return a[r] * b[c] + a[r + 4] * b[c + 1] + a[r + 8] * b[c + 2] + a[r + 12] * b[c + 3]; });
          const colOf = c => (c == null ? null : typeof c === 'number' ? [(c >> 16) & 255, (c >> 8) & 255, c & 255] : Array.isArray(c) ? c.slice(0, 4).map(Number) : typeof c === 'object' && 'r' in c ? [Number(c.r), Number(c.g), Number(c.b)] : c);
          const vecOf = v => (v == null ? null : Array.isArray(v) ? v.slice() : typeof v === 'object' && 'x' in v ? ('z' in v ? [v.x, v.y, v.z] : [v.x, v.y]) : null);
          const customFn = fn => typeof fn === 'function' && !/\{\s*\}$/.test(Function.prototype.toString.call(fn).replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '').trim());
          const texOf = tx => (tx && typeof tx === 'object' ? { id: tx.uuid ?? tx.id ?? tx.src ?? null, img: tx.image?.src ?? tx.source?.uuid ?? null, ver: tx.version ?? 0, dyn: Boolean(tx.isVideoTexture || tx.isCanvasTexture || tx.needsUpdate || tx.dynamic || tx.procedural), off: vecOf(tx.offset), rep: vecOf(tx.repeat), ctr: vecOf(tx.center), rot: tx.rotation ?? 0, mat: tx.matrix?.elements ? Array.from(tx.matrix.elements) : null } : null);
          const uVal = v => (v == null || typeof v === 'number' || typeof v === 'boolean' || typeof v === 'string' ? v : typeof v === 'object' ? (v.elements?.length <= 16 ? Array.from(v.elements) : 'r' in v && 'g' in v && 'b' in v ? [v.r, v.g, v.b] : 'x' in v && 'y' in v ? vecOf(v) : v.isTexture ? texOf(v) : { __opaque: true }) : { __opaque: true });
          const eq = (a, b) => (a === b ? (typeof a !== 'number' || Number.isFinite(a)) : typeof a === 'number' && typeof b === 'number' ? Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= 1e-5 : !a || !b || typeof a !== typeof b ? false : Array.isArray(a) && Array.isArray(b) ? a.length === b.length && a.every((v, i) => eq(v, b[i])) : typeof a === 'object' && !a.__opaque && !b.__opaque && Object.keys(a).length === Object.keys(b).length && Object.keys(a).every(k => k in b && eq(a[k], b[k])));
          const dynTexIn = (v, d = 0) => Boolean(v) && typeof v === 'object' && !ArrayBuffer.isView(v) && d < 4 && (v.isTexture ? Boolean(v.isVideoTexture || v.isCanvasTexture || v.needsUpdate || v.dynamic || v.procedural) : (Array.isArray(v) ? v : Object.values(v)).slice(0, 64).some(x => dynTexIn(x, d + 1)));
          const fpOf = a => { const n = a?.length; if (!Number.isInteger(n)) return null; const st = n > 65536 ? Math.ceil(n / 4096) : 1; let s = 0, q = 0; for (let i = 0; i < n; i += st) { const v = Number(a[i]); s += v * ((i % 251) + 1); q += v * v; } if (n > 0) { const v = Number(a[n - 1]); s += v * 977; q += v; } return [n, s, q]; };
          const atOf = a => (a && typeof a === 'object' ? { v: a.version ?? 0, n: a.count ?? 0, s: a.itemSize ?? 0, nu: Boolean(a.needsUpdate), fp: fpOf(a.array ?? a.data?.array) } : null);
          const fin = (x, d) => (Number.isFinite(x) ? x : d);
          const geoOf = g => {
            if (!g || typeof g !== 'object') return null;
            const attrs = {}, morph = {};
            if (g.attributes && typeof g.attributes === 'object') for (const [k, a] of Object.entries(g.attributes)) attrs[k] = atOf(a);
            if (g.morphAttributes && typeof g.morphAttributes === 'object') for (const [k, arr] of Object.entries(g.morphAttributes)) morph[k] = Array.isArray(arr) ? arr.map(atOf) : null;
            return { dr: [fin(g.drawRange?.start, 0), fin(g.drawRange?.count, -1)], index: atOf(g.index), attrs, morph };
          };
          const dynEnvTx = x => Boolean(x) && typeof x === 'object' && Boolean(x.dyn);
          const isTexEnv = e => [e?.[0], e?.[2]].some(x => x && typeof x === 'object' && !Array.isArray(x));
          const snapOf = raw => {
            if (!raw || typeof raw !== 'object' || raw.opaque || raw.opaqueDynamic || raw.canInspectAppearance === false || raw.hasDynamicCallbacks || !raw.scene || typeof raw.scene.traverse !== 'function') return null;
            const { scene, camera } = raw;
            scene.updateMatrixWorld?.(true); camera?.updateMatrixWorld?.(true);
            const vp = camera?.projectionMatrix?.elements && camera?.matrixWorldInverse?.elements ? mul4(camera.projectionMatrix.elements, camera.matrixWorldInverse.elements) : null;
            const objs = [], lights = [];
            let idx = 0, guardReason = null;
            const walk = (n, pv) => {
              const v = pv && n.visible !== false;
              if (!v) return;
              if (n.isLight) {
                const m = n.matrixWorld?.elements, tm = n.target?.matrixWorld?.elements;
                lights.push([n.uuid ?? n.name ?? `l${lights.length}`, n.type, n.intensity ?? 1, colOf(n.color), colOf(n.groundColor), n.distance ?? 0, n.decay ?? 2, n.angle ?? 0, n.penumbra ?? 0, Boolean(n.castShadow), m ? [m[12], m[13], m[14]] : vecOf(n.position), tm ? [tm[12], tm[13], tm[14]] : null, n.width ?? 0, n.height ?? 0, m && (n.isRectAreaLight || n.type === 'RectAreaLight') ? [m[0], m[1], m[2], m[4], m[5], m[6], m[8], m[9], m[10]] : null]);
              } else if (n.isMesh || n.isSprite || n.isPoints || n.isLine) {
                if (customFn(n.onBeforeRender) || n.isSkinnedMesh || n.userData?.deforming) guardReason ??= 'fail-closed:dynamic-object-hook';
                const g = n.geometry;
                const geo = geoOf(g);
                if (geo && [geo.index, ...Object.values(geo.attrs), ...Object.values(geo.morph).flat()].some(a => a?.nu)) guardReason ??= 'fail-closed:geometry-dirty';
                if (g && !g.boundingBox && typeof g.computeBoundingBox === 'function') g.computeBoundingBox();
                const box = g?.boundingBox, m = n.matrixWorld?.elements, pts = [];
                let instColor = null;
                if (n.isInstancedMesh || n.instanceMatrix) {
                  const cnt = n.count ?? n.instanceMatrix?.count, im = n.instanceMatrix?.array;
                  if (!Number.isInteger(cnt) || cnt < 0 || cnt > 64 || !im || im.length < cnt * 16 || !box || m?.length !== 16) {
                    guardReason ??= 'fail-closed:instanced-mesh';
                  } else {
                    for (let k = 0; k < cnt; k++) {
                      const wm = mul4(m, im.subarray(k * 16, k * 16 + 16));
                      for (const x of [box.min.x, box.max.x]) for (const y of [box.min.y, box.max.y]) for (const z of [box.min.z, box.max.z]) {
                        pts.push([wm[0] * x + wm[4] * y + wm[8] * z + wm[12], wm[1] * x + wm[5] * y + wm[9] * z + wm[13], wm[2] * x + wm[6] * y + wm[10] * z + wm[14]]);
                      }
                    }
                    if (n.instanceColor?.array) {
                      if (n.instanceColor.array.length < cnt * 3) guardReason ??= 'fail-closed:instanced-mesh';
                      else instColor = Array.from(n.instanceColor.array.subarray(0, cnt * 3), Number);
                    }
                  }
                } else if (box && m) for (const x of [box.min.x, box.max.x]) for (const y of [box.min.y, box.max.y]) for (const z of [box.min.z, box.max.z]) pts.push([m[0] * x + m[4] * y + m[8] * z + m[12], m[1] * x + m[5] * y + m[9] * z + m[13], m[2] * x + m[6] * y + m[10] * z + m[14]]);
                else if (m) pts.push([m[12], m[13], m[14]]);
                const mats = (Array.isArray(n.material) ? n.material : n.material ? [n.material] : []).map(mt => {
                  if (!mt) return null;
                  if (mt.procedural || mt.timeDependent || mt.userData?.procedural || mt.userData?.timeDependent || customFn(mt.onBeforeCompile) || customFn(mt.onBeforeRender)) guardReason ??= 'procedural-material';
                  const isSh = Boolean(mt.isShaderMaterial || mt.isRawShaderMaterial || mt.type === 'ShaderMaterial' || mt.type === 'RawShaderMaterial');
                  let unis = null;
                  if (mt.uniforms && typeof mt.uniforms === 'object') {
                    unis = {};
                    for (const [uk, ue] of Object.entries(mt.uniforms)) {
                      if (isSh && TIME_RE.test(uk)) guardReason ??= `shader-time-uniform:${uk}`;
                      const uv = uVal(ue && typeof ue === 'object' && 'value' in ue ? ue.value : ue);
                      if (dynTexIn(ue && typeof ue === 'object' && 'value' in ue ? ue.value : ue)) guardReason ??= `dynamic-texture:shader-uniform:${uk}`;
                      if (uv?.__opaque) guardReason ??= `fail-closed:shader-uniform:${uk}`;
                      unis[uk] = uv;
                    }
                  } else if (isSh && !mt.staticAppearance && !mt.userData?.staticAppearance) guardReason ??= 'fail-closed:custom-shader';
                  const texs = {};
                  for (const sl of TEX_SLOTS) if (mt[sl]) { const tx = texOf(mt[sl]); if (tx?.dyn) guardReason ??= `dynamic-texture:${sl}`; texs[sl] = tx; }
                  return { nums: MAT_NUMS.map(k => (mt[k] === undefined ? null : Number(mt[k]))), cols: MAT_COLS.map(k => colOf(mt[k])), flags: [Boolean(mt.visible ?? true), Boolean(mt.transparent), mt.side ?? 0, mt.blending ?? 0, Boolean(mt.wireframe), Boolean(mt.flatShading)], ns: vecOf(mt.normalScale), texs, unis };
                });
                objs.push({ id: n.uuid ?? n.name ?? `o${idx++}`, pts, mats, instColor, geo, morph: Array.isArray(n.morphTargetInfluences) ? n.morphTargetInfluences.slice() : null });
              }
              if (Array.isArray(n.children)) for (const c of n.children) walk(c, v);
            };
            walk(scene, true);
            const env = [scene.background?.isTexture ? texOf(scene.background) : colOf(scene.background), scene.backgroundIntensity ?? 1, scene.environment ? texOf(scene.environment) : null, scene.environmentIntensity ?? 1, scene.fog ? [colOf(scene.fog.color), scene.fog.near ?? 0, scene.fog.far ?? 0, scene.fog.density ?? 0] : null];
            if (dynEnvTx(env[0]) || dynEnvTx(env[2])) guardReason ??= 'dynamic-texture:scene-environment';
            return { vp, objs, lights, env, guardReason };
          };
          try {
            const snaps = [];
            for (const pt of pTimes) snaps.push(snapOf(await probeFn(pt, lock)));
            let jumpReason = snaps.some(s => !s) ? 'fail-closed:opaque-dynamic' : snaps.find(s => s.guardReason)?.guardReason ?? null;
            if (!jumpReason) {
              const b0 = snaps[0], bMap = new Map(b0.objs.map(o => [o.id, o]));
              for (let i = 1; i < snaps.length && !jumpReason; i++) {
                const s = snaps[i];
                if (!eq(b0.env, s.env)) jumpReason = 'environment-change';
                else if (isTexEnv(b0.env) && (!b0.vp || !eq(b0.vp, s.vp))) jumpReason = 'camera-move-over-texture-background';
                else if (!eq(b0.lights, s.lights)) jumpReason = 'light-change';
                else if (b0.objs.length !== s.objs.length) jumpReason = 'visibility-change';
                else for (const o of s.objs) {
                  const bo = bMap.get(o.id);
                  if (!bo) { jumpReason = 'visibility-change'; break; }
                  if (!eq(bo.morph, o.morph) || !eq(bo.geo, o.geo) || !eq(bo.instColor, o.instColor) || !eq(bo.mats, o.mats)) { jumpReason = 'material-property-change'; break; }
                }
              }
            }
            let maxTravel = 0;
            if (!jumpReason) {
              const proj = (pt, vp) => { const cx = vp[0] * pt[0] + vp[4] * pt[1] + vp[8] * pt[2] + vp[12], cy = vp[1] * pt[0] + vp[5] * pt[1] + vp[9] * pt[2] + vp[13], cw = vp[3] * pt[0] + vp[7] * pt[1] + vp[11] * pt[2] + vp[15]; return !Number.isFinite(cx) || !Number.isFinite(cy) || !Number.isFinite(cw) || cw <= 1e-6 ? null : [((cx / cw) * 0.5 + 0.5) * w, (0.5 - (cy / cw) * 0.5) * h]; };
              const pMaps = snaps.map(s => (s.vp ? new Map(s.objs.map(o => [o.id, o.pts.map(p => proj(p, s.vp))])) : null));
              if (pMaps.some(m => !m)) maxTravel = Infinity;
              else for (const [ia, ib] of [[0, 1], [1, 2], [0, 2]]) for (const [id, pa] of pMaps[ia]) {
                const pb = pMaps[ib].get(id);
                if (!pb || pa.length !== pb.length) { maxTravel = Infinity; break; }
                for (let k = 0; k < pa.length; k++) {
                  if (!pa[k] && !pb[k]) continue;
                  if (!pa[k] || !pb[k]) { maxTravel = Infinity; break; }
                  const d = Math.hypot(pb[k][0] - pa[k][0], pb[k][1] - pa[k][1]);
                  if (!Number.isFinite(d)) { maxTravel = Infinity; break; }
                  if (d > maxTravel) maxTravel = d;
                }
              }
            }
            let actual = requested, reason = jumpReason ?? 'fast-motion-full';
            if (!jumpReason && Number.isFinite(maxTravel)) {
              if (maxTravel <= 0.25) { actual = 1; reason = 'static-shortcut'; }
              else { actual = Math.max(2, Math.min(requested, Math.ceil(maxTravel / 1.75) + 1)); reason = actual < requested ? 'adaptive-reduced' : 'fast-motion-full'; }
            } else if (!jumpReason) reason = 'fail-closed:non-finite-travel';
            activeTimes = actual === 1 ? [t0] : Array.from({ length: actual }, (_, s) => Math.min(maxT, t0 + (s / actual) * dt));
            shutterStats = { requestedSamples: requested, actualSamples: actual, maxTravelPx: jumpReason ? null : maxTravel, reason, appearanceJump: Boolean(jumpReason), guarded: Boolean(jumpReason || !Number.isFinite(maxTravel)) };
          } catch {
            shutterStats = { requestedSamples: requested, actualSamples: requested, maxTravelPx: null, reason: 'fail-closed:probe-error', appearanceJump: false, guarded: true };
          }
        }
        if (arg.phase === 'first') {
          state.adaptivePlan = { t0: t0Val, dt: dtVal, samples: requested, shutter: shutterVal, activeTimes, shutterStats };
        }
      }
    }

    const count = activeTimes.length;
    if (count > 1 && arg.phase !== 'remaining') {
      gl.bindFramebuffer(gl.FRAMEBUFFER, state.accum.fbo);
      gl.viewport(0, 0, w, h);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
    }

    const end = arg.phase === 'first' ? 1 : count;
    for (let s = arg.phase === 'remaining' ? 1 : 0; s < end; s++) {
      if (times.length > 1 && lock) await window.render(activeTimes[s], lock);   // 整次曝光锁在同一镜：页面按 lock 选镜头
      else await window.render(activeTimes[s]);
      if (settle === 'raf2') await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      compositeDomCanvases();
      if (count > 1) {
        gl.bindFramebuffer(gl.FRAMEBUFFER, state.accum.fbo);
        gl.viewport(0, 0, w, h);
        gl.useProgram(state.accumProg);
        gl.bindVertexArray(state.vao);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, state.sub.tex);
        gl.uniform1i(state.uSub, 0);
        gl.enable(gl.BLEND);
        if (state.floatExt) {
          gl.uniform1f(state.uWeight, 1 / count);
          gl.blendFunc(gl.ONE, gl.ONE);
        } else {
          gl.uniform1f(state.uWeight, 1);
          gl.blendColor(0, 0, 0, 1 / (s + 1));
          gl.blendFunc(gl.CONSTANT_ALPHA, gl.ONE_MINUS_CONSTANT_ALPHA);
        }
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        gl.disable(gl.BLEND);
      }
    }
  } catch (err) {
    state.adaptivePlan = null;
    throw err;
  }

  if (arg.phase === 'first') return;
  let srgbTex = state.sub.tex;
  let srgbFbo = state.sub.fbo;
  if (activeTimes.length > 1) {
    gl.bindFramebuffer(gl.FRAMEBUFFER, state.resolved.fbo);
    gl.viewport(0, 0, w, h);
    gl.useProgram(state.resolveProg);
    gl.bindVertexArray(state.vao);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, state.accum.tex);
    gl.uniform1i(state.uAccum, 0);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    srgbTex = state.resolved.tex;
    srgbFbo = state.resolved.fbo;
  }

  const toBase64 = bytes => {
    if (typeof bytes.toBase64 === 'function') return bytes.toBase64();
    const parts = [];
    const step = 0x8000;
    for (let i = 0; i < bytes.length; i += step) {
      parts.push(String.fromCharCode.apply(null, bytes.subarray(i, i + step)));
    }
    return btoa(parts.join(''));
  };

  const faults = window.__BEIMING_FAULTS ? window.__BEIMING_FAULTS.length : 0;
  if (format === 'yuv420') {
    const padW = state.padW;
    // 1) Y 平面
    gl.bindFramebuffer(gl.FRAMEBUFFER, state.yFbo.fbo);
    gl.viewport(0, 0, padW >> 2, h);
    gl.useProgram(state.yProg);
    gl.bindVertexArray(state.vao);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, srgbTex);
    gl.uniform1i(state.uYSrc, 0);
    gl.uniform1i(state.uYWidth, w);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.pixelStorei(gl.PACK_ALIGNMENT, 1);
    const yBytes = w * h;
    if (padW === w) {
      gl.readPixels(0, 0, padW >> 2, h, gl.RGBA, gl.UNSIGNED_BYTE, state.yuvOut.subarray(0, yBytes));
    } else {
      gl.readPixels(0, 0, padW >> 2, h, gl.RGBA, gl.UNSIGNED_BYTE, state.yScratch);
      for (let y = 0; y < h; y++) state.yuvOut.set(state.yScratch.subarray(y * padW, y * padW + w), y * w);
    }

    // 2) Cb + Cr 平面（单次 readPixels 连续读出）
    gl.bindFramebuffer(gl.FRAMEBUFFER, state.uvFbo.fbo);
    gl.viewport(0, 0, padW >> 3, h);
    gl.useProgram(state.uvProg);
    gl.bindVertexArray(state.vao);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, srgbTex);
    gl.uniform1i(state.uUvSrc, 0);
    gl.uniform1i(state.uUvWidth, w);
    gl.uniform1i(state.uUvHalfH, h >> 1);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    if (padW === w) {
      gl.readPixels(0, 0, padW >> 3, h, gl.RGBA, gl.UNSIGNED_BYTE, state.yuvOut.subarray(yBytes));
    } else {
      gl.readPixels(0, 0, padW >> 3, h, gl.RGBA, gl.UNSIGNED_BYTE, state.uvScratch);
      const srcStride = padW >> 1, dstStride = w >> 1;
      for (let r = 0; r < h; r++) state.yuvOut.set(state.uvScratch.subarray(r * srcStride, r * srcStride + dstStride), yBytes + r * dstStride);
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    return { faults, b64: toBase64(state.yuvOut), shutterStats };
  }

  // samples > 1 且输出 PNG / JPEG：从 resolvedFbo 读回顶行优先 RGBA8 并编码
  gl.bindFramebuffer(gl.FRAMEBUFFER, srgbFbo);
  gl.pixelStorei(gl.PACK_ALIGNMENT, 1);
  gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, state.rgbaScratch);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  if (!state.encCanvas || state.encCanvas.width !== w || state.encCanvas.height !== h) {
    state.encCanvas = document.createElement('canvas');
    state.encCanvas.width = w;
    state.encCanvas.height = h;
    state.encCtx = state.encCanvas.getContext('2d');
  }
  state.encCtx.putImageData(new ImageData(new Uint8ClampedArray(state.rgbaScratch.buffer), w, h), 0, 0);
  const mime = format === 'jpeg' ? 'image/jpeg' : 'image/png';
  const dataUrl = state.encCanvas.toDataURL(mime, format === 'jpeg' ? quality / 100 : undefined);
  return { faults, b64: dataUrl.slice(dataUrl.indexOf(',') + 1), shutterStats };
}

const fatalSubs = new WeakMap();

/**
 * 对同一个 film.failed 仅挂接一次 .then，把致命错误分发给当前活跃帧，每帧在 finally 中退订。
 * 既能让 render(t) 异步抛错且不 resolve 时立刻以致命错误退出，又不在长生命周期的 film.failed 上
 * 每帧追加 Promise 反应链（避免大帧缓存对象被反应链持久引用导致内存泄漏）。
 */
function subscribeFatal(failed, onFatal) {
  if (!failed || typeof failed.then !== 'function') return () => {};
  let entry = fatalSubs.get(failed);
  if (!entry) {
    entry = { settled: false, error: null, listeners: new Set() };
    fatalSubs.set(failed, entry);
    failed.then(null, err => {
      entry.settled = true;
      entry.error = err;
      const listeners = [...entry.listeners];
      entry.listeners.clear();
      for (const fn of listeners) fn(err);
    });
  }
  if (entry.settled) {
    onFatal(entry.error);
    return () => {};
  }
  entry.listeners.add(onFatal);
  return () => { entry.listeners.delete(onFatal); };
}

/**
 * 在页面内执行 render(t)（含可选时间超采样 samples > 1）并直接在 GPU 侧转换/截出字节流。
 * 超时、render 抛错、上下文丢失与 page.mjs 的 renderFrame 保持完全相同的错误码与退出码。
 */
export async function captureGpuFrame(film, t, {
  w, h, format = 'yuv420', quality = 95, samples = 1, shutter = 0.5, fps = 24, dur = Infinity,
  timeoutMs = 60000, settle = 'none', where = `t=${t}`, signal, afterFirstSample, lock = null, onReadback = null,
  adaptiveShutter = true, onShutterStats = null,
} = {}) {
  film.check();
  if (signal?.aborted) throw signal.reason;
  const limit = timeoutMs * Math.max(1, samples);
  let timer, onAbort, unsubFatal, fatalErr;
  let hasFatal = false;
  const guard = new Promise((_, reject) => {
    timer = setTimeout(() => {
      try { film.check(); } catch (fatal) { reject(fatal); return; }
      reject(new RenderError('timeout.frame', `${where}：render(t) 超过 ${limit / 1000} 秒没有返回`, {
        hint: '页面卡死（死循环、等永远不来的 Promise）：单独渲这一帧排查；重帧确实慢就调大 --frame-timeout（或 BEIMING_FRAME_TIMEOUT）',
      }));
    }, limit);
    if (signal) {
      onAbort = () => reject(signal.reason);
      signal.addEventListener('abort', onAbort, { once: true });
    }
    unsubFatal = subscribeFatal(film.failed, err => {
      hasFatal = true;
      fatalErr = err;
      reject(err);
    });
  });
  guard.catch(() => {});
  let res;
  try {
    // 注意：绝不把长生命周期永不决议的 film.failed 直接放进每帧 Promise.race，
    // 否则 V8 会在 film.failed 的内部反应链上永久挂载每帧 4.15MB 的 PromiseResult 造成 20GB 内存泄漏；
    // 改由 subscribeFatal 仅对同一个 film.failed 挂接一次分发器，并在每帧 finally 立即退订。
    const args = {
      times: exposureTimes(t, samples, shutter, fps, dur), format, quality, settle, w, h, lock,
      ...(samples > 1 ? { adaptive: adaptiveShutter !== false, shutter, fps, dur } : {}),
    };
    // 第一子帧对应时间轴的整数帧；在继续曝光前采文字和投影，保留 GPU 已累积的颜色。
    if (samples > 1 && afterFirstSample) {
      await Promise.race([film.page.evaluate(browserCaptureStep, { ...args, phase: 'first' }), guard]);
      await Promise.race([afterFirstSample(), guard]);
      args.phase = 'remaining';
    }
    // 像素从页面交回主机内存那一刻记读回完成（onReadback）：早于补丁守卫读记录，之后的检查与解码不算显卡秒，检查时取消也不漏记这一帧
    res = await Promise.race([evaluateReturning(film.page, onReadback, browserCaptureStep, args), guard]);
  } catch (e) {
    if (signal?.aborted) throw signal.reason;
    film.check();
    if (e instanceof RenderError || (hasFatal && e === fatalErr)) throw e;
    const msg = String(e?.message ?? e).replace(/^page\.evaluate:\s*/, '').split('\n')[0];
    throw new RenderError('failure.render-throw', `${where}render 出错：${msg}`, {
      hint: '页面的 render(t) 抛了异常：用 node engine/render/still.mjs <目录> --frame <帧号> 单独复现',
    });
  } finally {
    clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener('abort', onAbort);
    unsubFatal?.();
  }
  const b64 = res.b64;
  res.b64 = null;
  if (res.shutterStats) onShutterStats?.(res.shutterStats);
  if (res.faults > 0) {
    throw new RenderError('failure.context-lost', `${where}：WebGL 上下文丢失`, {
      hint: contextLostHint(film.info?.angle),
    });
  }
  film.check();
  return Buffer.from(b64, 'base64');
}
