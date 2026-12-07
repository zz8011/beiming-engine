// 合成收尾第一段：按镜头的帧序列拼成一条硬切的视频滤镜图，按 colorRef 分流做显示变换，再挂收尾层（暗角、颗粒），
// 最后换成有限范围 BT.709 的 yuv420p。只拼参数、只起 ffmpeg，不读写别的组件的目录。
//
// 颜色口径：
//   scene   线性光（场景线性，Rec.709 原色）→ 以 mid 为中灰的 log2 整形，[minEv, maxEv] 线性映到 [0, 1] 并夹住 → lut3d（四面体插值）→ 显示编码
//   display 线性编码的显示参考值（0..1）→ sRGB 分段传递函数 → 显示编码；不过场景色调映射
//   帧文件是 PNG 且 transfer 是 srgb 时，像素已经是显示编码，display 分支直通；scene 镜头不收显示编码的帧
// 收尾层：暗角在显示编码的 RGB 上做（镜头角 = vignette × π/3 rad），颗粒在最终 yuv420p 的亮度平面上做（ffmpeg noise，固定种子、逐帧变化，
//   幅度 = round(grain × 100)，单位是 8 位码值的噪声强度；只加在亮度上，色度不动；种子用 all_seed，本机 FFmpeg 8 的 c0_seed 不生效）。grain、vignette 都是 0 时一个收尾滤镜都不挂，滤镜图等于分流加格式换算。
import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { types } from 'node:util';
import { framePath, hasValidPattern } from '../../core/comp/frame-sequence.mjs';
import { applyLut1D, bakeShaperLut, bakeSrgbLut, lookupLut1D, lut1dFilter, shaperValue, srgbEncode, toCube1D, writeCube1DFile, LUT_SIZE } from '../../core/comp/lut.mjs';
import { normalizeNoiseSeed } from '../../core/comp/noise.mjs';
import { CompError, bad, escapeFilterValue, runTool, spillFilter, tools } from './tool.mjs';
import { chainFilter } from './lut/view-chain.mjs';

export { CompError, bad, escapeFilterValue, runTool, spillFilter, tools };
// 过渡期薄转发：色彩查表、噪点种子与帧序列路径已落到 core/comp（PERF-01 / INV-04），旧入口照旧导出同名函数。
export { applyLut1D, bakeShaperLut, bakeSrgbLut, framePath, lookupLut1D, lut1dFilter, normalizeNoiseSeed, shaperValue, srgbEncode, toCube1D, LUT_SIZE };

/**
 * 零陷阱校验：拒绝 Proxy、getter/setter 属性陷阱、非纯对象与循环引用。
 * 在读取属性值之前先检查描述符，确保恶意的 throwing getter 不会被触发。
 */
export function assertNoTraps(value, label = 'options', seen = new Set()) {
  if (types.isProxy(value)) throw bad(`${label} 不能是 Proxy`);
  if (value === null || typeof value !== 'object') return;
  if (seen.has(value)) throw bad(`${label} 存在循环引用`);
  seen.add(value);

  const isArr = Array.isArray(value);
  const proto = Object.getPrototypeOf(value);
  if (isArr) {
    if (proto !== Array.prototype) throw bad(`${label} 的原型链非法`);
  } else if (proto !== Object.prototype && proto !== null) {
    throw bad(`${label} 必须是纯对象`);
  }

  let cur = value;
  while (cur && cur !== Object.prototype && cur !== Array.prototype) {
    if (types.isProxy(cur)) throw bad(`${label} 原型链上不能有 Proxy`);
    const descs = Object.getOwnPropertyDescriptors(cur);
    for (const [k, d] of Object.entries(descs)) {
      if (d.get || d.set) throw bad(`${label}.${k} 不允许使用 getter/setter`);
    }
    for (const sym of Object.getOwnPropertySymbols(cur)) {
      const d = Object.getOwnPropertyDescriptor(cur, sym);
      if (d?.get || d?.set) throw bad(`${label}[${String(sym)}] 不允许使用 getter/setter`);
    }
    cur = Object.getPrototypeOf(cur);
  }

  if (isArr) {
    const ownKeys = Object.keys(Object.getOwnPropertyDescriptors(value));
    if (ownKeys.length !== value.length + 1) {
      throw bad(`${label} 包含稀疏数组空洞或多余属性`);
    }
    for (let i = 0; i < value.length; i++) {
      if (!Object.hasOwn(value, i)) throw bad(`${label}[${i}] 缺失（不允许稀疏数组）`);
      assertNoTraps(value[i], `${label}[${i}]`, seen);
    }
  } else {
    const descs = Object.getOwnPropertyDescriptors(value);
    for (const [k, d] of Object.entries(descs)) {
      assertNoTraps(d.value, `${label}.${k}`, seen);
    }
  }
  seen.delete(value);
}

export function assertPlainObject(value, label = 'options') {
  if (types.isProxy(value)) throw bad(`${label} 不能是 Proxy`);
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw bad(`${label} 必须是非空纯对象`);
  }
  assertNoTraps(value, label);
}

/** 帧率字符串 "num/den" → { num, den }；不合 T 契约写法的报错 */
export function parseFps(fps) {
  const m = /^([1-9][0-9]*)\/([1-9][0-9]*)$/.exec(String(fps));
  if (!m) throw bad(`帧率要写成 "分子/分母"，给的是 ${JSON.stringify(fps)}`);
  return { num: Number(m[1]), den: Number(m[2]) };
}

const num = (x) => {
  if (!Number.isFinite(x)) throw bad(`滤镜参数必须是有限数，给的是 ${x}`);
  return Number(x.toPrecision(12)).toString();
};

let ffmpegCaps = null;
/** 单次探测本机 FFmpeg 是否具备 zscale 与 lut1d：只探一次并缓存结果 */
function probeFfmpegCaps() {
  if (ffmpegCaps !== null) return ffmpegCaps;
  try {
    const { stdout } = runTool(tools().ffmpeg, ['-hide_banner', '-nostdin', '-filters'], { timeoutMs: 60000, what: '探测 zscale/lut1d' });
    const text = stdout.toString('utf8');
    ffmpegCaps = {
      zscale: /\bzscale\s+V->V/.test(text),
      lut1d: /\blut1d\s+V->V/.test(text),
    };
  } catch (err) {
    // 仅在 FFmpeg 不可用或探测失败时回退旧链，不吞未知编程错误。
    if (err instanceof CompError || err?.code === 'ENOENT') {
      ffmpegCaps = { zscale: false, lut1d: false };
    } else {
      throw err;
    }
  }
  return ffmpegCaps;
}

const SRGB_LUT_NAME = `srgb-${LUT_SIZE}.cube`;
let privateLutDir = null;

export function releasePrivateLutDir() {
  if (privateLutDir) rmSync(privateLutDir, { recursive: true, force: true });
  privateLutDir = null;
  process.off('exit', releasePrivateLutDir);
}

/** 在工作目录写入 sRGB 表。省略目录时由 releasePrivateLutDir 或进程退出回收。 */
export function srgbLut1dPath(workDir) {
  if (workDir !== undefined && (typeof workDir !== 'string' || workDir.length === 0 || workDir.includes('\0'))) {
    throw bad(`sRGB 查表要写进一个私有工作目录，给的是 ${JSON.stringify(workDir)}`);
  }
  let dir = workDir;
  if (!dir) {
    if (!privateLutDir) {
      privateLutDir = mkdtempSync(join(tmpdir(), 'beiming-comp-lut-'));
      process.once('exit', releasePrivateLutDir);
    }
    dir = privateLutDir;
  }
  const target = join(dir, SRGB_LUT_NAME);
  if (workDir === undefined && existsSync(target)) return target;
  return writeCube1DFile(dir, bakeSrgbLut(), { title: 'beiming linear to sRGB 4096', name: SRGB_LUT_NAME });
}

// sRGB 分段编码（IEC 61966-2-1），输入先夹到 [0, 1]（仅在 FFmpeg 缺失 lut1d 时回退使用）
const SRGB = (c) => `if(lte(clip(${c}(X,Y),0,1),0.0031308),12.92*clip(${c}(X,Y),0,1),1.055*pow(clip(${c}(X,Y),0,1),1/2.4)-0.055)`;

/** display 分支：线性显示参考值 → sRGB 编码（默认走 PERF-01 的 4096 点 lut1d 查表，缺失 lut1d 时回退 geq） */
export function displayEncodeFilter(lutPath) {
  if (lutPath) return lut1dFilter(lutPath);
  if (probeFfmpegCaps().lut1d) return lut1dFilter(srgbLut1dPath());
  return `geq=r='${SRGB('r')}':g='${SRGB('g')}':b='${SRGB('b')}'`;
}

function resolveShaper(shaper) {
  if (!shaper || typeof shaper !== 'object') throw bad('scene 镜头要显式给对数整形参数 shaper = { minEv, maxEv, mid }');
  const hasEv = shaper.minEv !== undefined || shaper.maxEv !== undefined || shaper.mid !== undefined;
  const { minEv, maxEv, mid } = hasEv
    ? shaper
    : { minEv: shaper.minStops, maxEv: shaper.maxStops, mid: shaper.midGray };
  if (![minEv, maxEv, mid].every(Number.isFinite) || !(maxEv > minEv) || !(mid > 0)) {
    throw bad(`对数整形参数不合法：要求 maxEv > minEv、mid > 0，给的是 ${JSON.stringify(shaper)}`);
  }
  return { minEv, maxEv, mid };
}

/** scene 分支的对数整形：y = clip((log2(max(x, ε) / mid) − minEv) / (maxEv − minEv), 0, 1)；ε = mid·2^(minEv−1) 防 log(0) */
export function shaperFilter(shaper) {
  const { minEv, maxEv, mid } = resolveShaper(shaper);
  const eps = mid * 2 ** (minEv - 1);
  const ch = (c) => `clip((log(max(${c}(X,Y),${num(eps)})/${num(mid)})/log(2)-(${num(minEv)}))/${num(maxEv - minEv)},0,1)`;
  return `geq=r='${ch('r')}':g='${ch('g')}':b='${ch('b')}'`;
}

/** 显示编码 RGB（[0, 1]）→ 有限范围 BT.709 yuv420p 的唯一一次换算 */
export const TO_YUV709 = 'scale=out_range=limited:out_color_matrix=bt709:flags=accurate_rnd+full_chroma_int,format=yuv420p';

/** 收尾层参数 → 两段滤镜；强度都是 0 时两段都是 null */
export function finishFilters(finish = {}, seed = 0) {
  const grain = finish?.grain ?? 0;
  const vignette = finish?.vignette ?? 0;
  for (const [k, v] of [['grain', grain], ['vignette', vignette]]) {
    if (!Number.isFinite(v) || v < 0 || v > 1) throw bad(`style.finish.${k} 的值域是 [0, 1]，给的是 ${v}`);
  }
  if (!Number.isInteger(seed) || seed < 0) throw bad(`颗粒种子必须是非负整数，给的是 ${seed}`);
  const strength = Math.round(grain * 100);
  return {
    rgb: vignette > 0 ? `vignette=angle=${num(vignette * Math.PI / 3)}:mode=forward:eval=init:dither=0` : null,
    // INV-04：种子一律过 normalizeNoiseSeed，0 / 2147483647 / 4294967295 三个极值映到互异的 1 / 2 / 4，
    // 不再有 all_seed=0（FFmpeg 里等于不固定种子）的撞零档位。
    yuv: strength > 0 ? `noise=all_seed=${normalizeNoiseSeed(seed)}:c0s=${strength}:c0f=t` : null,
  };
}

function sequenceKind(seq) {
  if (seq.kind) return seq.kind;
  if (/\.exr$/i.test(seq.pattern)) return 'exr';
  if (/\.png$/i.test(seq.pattern)) return 'png';
  throw bad(`认不出帧序列的格式：${seq.pattern}（只收 .exr、.png）`);
}

function normalizeOverlay({ id, in: from }, overlay, count, checkFiles) {
  if (!overlay || typeof overlay !== 'object' || Array.isArray(overlay)) throw bad(`镜头 ${id} 的 overlay 必须是对象`);
  const { pattern, start = 0, kind = 'png', opacity = 1 } = overlay;
  if (kind !== 'png' || typeof pattern !== 'string' || !/\.png$/i.test(pattern)) throw bad(`镜头 ${id} 的 overlay 只收 PNG 序列`);
  if (!hasValidPattern(pattern)) {
    throw bad(`镜头 ${id} 的 overlay 文件名需要一个有效的 %0Nd 占位符`);
  }
  // image2 用 int 保存帧编号。
  if (!Number.isInteger(start) || start < 0 || start + count - 1 > 2147483647) {
    throw bad(`镜头 ${id} 的 overlay 帧编号必须在 [0, 2147483647] 内`);
  }
  if (!Number.isFinite(opacity) || opacity <= 0 || opacity > 1) throw bad(`镜头 ${id} 的 overlay.opacity 必须在 (0, 1]`);
  if (checkFiles) {
    for (let i = 0; i < count; i++) {
      const file = framePath(pattern, start + i);
      if (!statSync(file, { throwIfNoEntry: false })?.isFile()) throw bad(`镜头 ${id} 的 overlay 缺第 ${from + i} 帧的 PNG 文件：${file}`);
    }
  }
  return { pattern, start, kind, opacity };
}

/**
 * 校验并规范化一个镜头的帧序列描述。
 * shot：{ id, in, out, colorRef, pattern, start?, kind?, transfer?, overlay? }
 *   overlay：{ pattern, start?, kind?: 'png', opacity? }，显示编码的直通透明度 PNG。
 *   pattern 带 %d 或 %0Nd；start 是第一个文件的编号（默认 0，镜头局部帧号）；kind 是 exr 或 png；
 *   transfer 是 linear 或 srgb（exr 默认 linear，png 默认 srgb）。
 */
export function normalizeShot(shot, { checkFiles = true } = {}) {
  if (!shot || typeof shot.id !== 'string') throw bad('镜头描述缺 id');
  if (!Number.isInteger(shot.in) || !Number.isInteger(shot.out) || shot.out <= shot.in || shot.in < 0) {
    throw bad(`镜头 ${shot.id} 的区间 [in, out) 不合法：[${shot.in}, ${shot.out})`);
  }
  if (shot.colorRef !== 'scene' && shot.colorRef !== 'display') throw bad(`镜头 ${shot.id} 的 colorRef 只能是 scene 或 display，给的是 ${shot.colorRef}`);
  if (!hasValidPattern(shot.pattern, { allowUnpadded: true })) throw bad(`镜头 ${shot.id} 的帧序列 pattern 文件名需要一个有效的 %d 或 %0Nd 占位符`);
  const kind = sequenceKind(shot);
  if (kind !== 'exr' && kind !== 'png') throw bad(`镜头 ${shot.id} 的帧格式只收 exr、png，给的是 ${kind}`);
  const transfer = shot.transfer ?? (kind === 'exr' ? 'linear' : 'srgb');
  if (transfer !== 'linear' && transfer !== 'srgb') throw bad(`镜头 ${shot.id} 的 transfer 只能是 linear 或 srgb`);
  if (shot.colorRef === 'scene' && transfer !== 'linear') throw bad(`场景参考镜头 ${shot.id} 的帧必须是线性光，给的是显示编码的帧`);
  const start = shot.start ?? 0;
  const count = shot.out - shot.in;
  if (!Number.isInteger(start) || start < 0 || start + count - 1 > 2147483647) {
    throw bad(`镜头 ${shot.id} 的帧编号必须在 [0, 2147483647] 内`);
  }
  if (checkFiles) {
    for (let i = 0; i < count; i++) {
      const p = framePath(shot.pattern, start + i);
      if (!statSync(p, { throwIfNoEntry: false })?.isFile()) throw bad(`镜头 ${shot.id} 缺第 ${shot.in + i} 帧（全片帧号）的文件：${p}`);
    }
  }
  const normalized = { id: shot.id, in: shot.in, out: shot.out, colorRef: shot.colorRef, pattern: shot.pattern, start, kind, transfer, count };
  if (shot.overlay !== undefined) normalized.overlay = normalizeOverlay(shot, shot.overlay, count, checkFiles);
  return normalized;
}

/**
 * 场景参考镜头的浮点缩放段（PERF-01 默认启用 zscale 目标尺寸直出）：
 * 本机 FFmpeg 有 zscale（zimg）时直接按目标尺寸直出，彻底删掉旧链的「xstack 翻倍画布 + 逐像素 geq 双线性采样」；
 * zscale 在浮点平面上不夹取，负值与超白原样保留。仅在缺少 zscale 的环境平滑回退旧链。
 */
function floatResizeFilter({ head, w, h, fps, index }) {
  if (probeFfmpegCaps().zscale) return `${head.join(',')},zscale=w=${w}:h=${h}:filter=bilinear`;
  // 仅限缺失 zscale 环境的兜底回退链
  const x = `clip((X+0.5)*(W-${w})/${w}-0.5,0,W-${w}-1)`;
  const y = `clip((Y+0.5)*(H-${h})/${h}-0.5,0,H-${h}-1)`;
  const sample = (c) => `if(lt(X,${w})*lt(Y,${h}),${c}(${x},${y}),0)`;
  return `${head.join(',')}[src${index}];nullsrc=s=${w}x${h}:r=${fps.num}/${fps.den},format=gbrpf32le[canvas${index}];`
    + `[src${index}][canvas${index}]xstack=layout=0_0|w0_h0:shortest=1,format=gbrpf32le,`
    + `geq=r='${sample('r')}':g='${sample('g')}':b='${sample('b')}',crop=${w}:${h}:0:0`;
}

/** 一个镜头的分流滤镜（不含输入标签）：转 32 位浮点 RGB、截帧、缩放到成片尺寸，再按 colorRef 走显示变换 */
export function branchFilter(shot, { size, fps, view, index = 0 }) {
  const [w, h] = size;
  const head = [
    'format=gbrpf32le',
    `trim=end_frame=${shot.count}`,
    'setpts=PTS-STARTPTS',
  ];
  const resize = `scale=${w}:${h}:flags=bicubic`;
  if (shot.colorRef === 'scene') {
    if (!view?.chain && !view?.lutPath) {
      throw bad(`场景参考镜头 ${shot.id} 要显式给 .cube 查找表 view.lutPath`, '查找表由显示变换的查找表目录提供，本模块不内置；把文件路径传进来');
    }
    if (!view.chain && !existsSync(view.lutPath)) throw bad(`查找表不存在：${view.lutPath}`);
    const floatResize = floatResizeFilter({ head, w, h, fps, index });
    // view.chain（{ dir, chain }，锁里带 viewChain 时）：照算子链出片，不过对数整形和单张表
    if (view.chain) return [floatResize, chainFilter(view.chain)].join(',');
    const shaper = view.shaperLutPath ? lut1dFilter(view.shaperLutPath) : shaperFilter(view.shaper);
    return [floatResize, shaper, `lut3d=file=${escapeFilterValue(view.lutPath)}:interp=tetrahedral`].join(',');
  }
  return shot.transfer === 'linear' ? [...head, resize, displayEncodeFilter(view?.displayLutPath)].join(',') : [...head, resize].join(',');
}

/**
 * 拼接图：返回 { inputs, filter, label }。
 *   inputs  每个底图镜头一组参数（输入编号 = 镜头下标），可选的 PNG 叠加序列随后按镜头顺序追加
 *   filter  -filter_complex 的串；末尾输出 [label]，像素格式 yuv420p、有限范围 BT.709 矩阵（色彩标注由编码那步挂 setparams）
 * spec：{ shots, size: [宽, 高]（像素）, fps: "num/den", view: { lutPath, shaper } 或 { chain: { dir, chain } }, finish: { grain, vignette }, transitions, seed, checkFiles, workDir }
 *   workDir 是当次交付的私有工作目录，sRGB 一维表只写在这里；不给时退到进程私有临时目录。
 * 硬切之外的转场报错；镜头必须首尾相接、从 0 帧起。
 */
export function stitchGraph(spec) {
  const { shots, size, view, finish, transitions = [], seed = 0, checkFiles = true, finishOff = false, workDir } = spec;
  if (!Array.isArray(shots) || shots.length === 0) throw bad('至少要一个镜头');
  if (!Array.isArray(size) || size.length !== 2 || !size.every((v) => Number.isInteger(v) && v > 0 && v % 2 === 0)) {
    throw bad(`成片尺寸要两个正偶数（像素，yuv420p 要求），给的是 ${JSON.stringify(size)}`);
  }
  const fps = parseFps(spec.fps);
  const list = shots.map((s) => normalizeShot(s, { checkFiles }));
  let at = 0;
  for (const s of list) {
    if (s.in !== at) throw bad(`镜头 ${s.id} 的 in 是 ${s.in}，应接在上一镜头的 out ${at} 上`);
    at = s.out;
  }
  const cuts = new Set(list.slice(1).map((s) => s.in));
  for (const t of transitions) {
    if (t.type !== 'cut') throw bad(`转场 ${t.id} 的类型是 ${t.type}：本模块只做硬切`);
    if (!cuts.has(t.at)) throw bad(`转场 ${t.id} 的帧 ${t.at} 不是镜头交界`);
  }
  const sequenceInput = ({ start, pattern }) => [
    '-f', 'image2', '-framerate', `${fps.num}/${fps.den}`, '-start_number', String(start), '-i', pattern,
  ];
  const inputs = list.map(sequenceInput);
  // 只有真需要查表的 display 线性镜头才落一张 sRGB 表，且写进当次交付的私有 work 目录
  let srgbLutPath = view?.displayLutPath ?? null;
  if (!srgbLutPath && list.some((s) => s.colorRef === 'display' && s.transfer === 'linear') && probeFfmpegCaps().lut1d) {
    srgbLutPath = srgbLut1dPath(workDir);
  }
  const branchView = { ...view, displayLutPath: srgbLutPath ?? undefined };
  const filters = list.map((s) => finishOff ? { rgb: null, yuv: null } : finishFilters(finish, spec.shotSeeds?.[s.id] ?? seed));
  const parts = list.map((s, i) => {
    let display = `[${i}:v]${branchFilter(s, { size, fps, view: branchView, index: i })}`;
    if (s.overlay) {
      const layer = inputs.length;
      inputs.push(sequenceInput(s.overlay));
      const alpha = s.overlay.opacity < 1 ? `,colorchannelmixer=aa=${num(s.overlay.opacity)}` : '';
      display += `,format=rgba[base${i}];[${layer}:v]trim=end_frame=${s.count},setpts=PTS-STARTPTS,`
        + `scale=${size.join(':')}:flags=bicubic,format=rgba,setsar=1${alpha}[layer${i}];`
        + `[base${i}][layer${i}]overlay=0:0:format=auto:shortest=1`;
    }
    const chain = [display, 'setsar=1', filters[i].rgb, TO_YUV709, filters[i].yuv].filter(Boolean);
    return `${chain.join(',')}[b${i}]`;
  });
  const joined = list.length > 1 ? `${list.map((_, i) => `[b${i}]`).join('')}concat=n=${list.length}:v=1:a=0` : '[b0]null';
  parts.push(`${joined}[vout]`);
  return { inputs, filter: parts.join(';'), label: 'vout', frames: at, fps, size, shots: list, finish: filters[0], shotFilters: filters, srgbLutPath };
}

export function rawCommand(graph) {
  return ['-hide_banner', '-nostdin', '-v', 'error', ...graph.inputs.flat(), '-filter_complex', graph.filter,
    '-map', `[${graph.label}]`, '-f', 'rawvideo', '-pix_fmt', 'yuv420p', '-'];
}

/** 跑一张拼接图，输出原始 yuv420p 字节（测试与核对用；不编码） */
export function renderRaw(graph, { timeoutMs } = {}) {
  return runTool(tools().ffmpeg, rawCommand(graph), { timeoutMs, what: '拼接出原始帧' }).stdout;
}
