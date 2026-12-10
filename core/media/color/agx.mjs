// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine

// Clean-room MIT 解析 AgX-MHC 色彩变换、sRGB EOTF/OETF、.cube 烘焙与四面体查表。
// 零 three 依赖、零强制 Blender OCIO 依赖；支持直接解析求值与纯 JS 烘焙 .cube 三维查找表。
// AgX 数学基于 Troy Sobotka 公开 MIT AgX 管线：Inset 矩阵 → Log2 压缩 → 六阶 Sigmoid → Outset 矩阵 → 外观 CDL → sRGB OETF。

import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

/**
 * 对数整形的三个常数。midGray 是线性光里的中灰（无单位的场景线性值）；minStops、maxStops 是相对中灰的曝光档数，
 * 共 25 档：线性 0.18 × 2^−12.47393 ≈ 3.2e-5 到 0.18 × 2^12.5260688 ≈ 1061。
 */
export const SHAPER = Object.freeze({ midGray: 0.18, minStops: -12.47393, maxStops: 12.5260688 });

/** Troy Sobotka AgX Log2 有效曝光范围：相对 0.18 中灰 [-10.0, +6.5] 档。 */
export const AGX_LOG_MIN_EV = Math.log2(0.18) - 10;
export const AGX_LOG_MAX_EV = Math.log2(0.18) + 6.5;

/**
 * 行归一化后的 AgX Inset 矩阵（线性 Rec.709/sRGB → AgX 压缩工作空间）。
 * 每行和精确等于 1.0，保证中性灰轴 [g, g, g] 在矩阵变换前后严格不变。
 */
export const AGX_INSET_MATRIX = Object.freeze([
  Object.freeze([0.8423641575477875, 0.07842290253569661, 0.07921293991651601]),
  Object.freeze([0.04232980820183805, 0.8785011355726998, 0.07916905622546216]),
  Object.freeze([0.042377679342588744, 0.07843734705413073, 0.8791849736032805]),
]);

/** AgX Outset 矩阵（AGX_INSET_MATRIX 的精确逆矩阵，行和精确为 1.0）。 */
export const AGX_OUTSET_MATRIX = Object.freeze([
  Object.freeze([1.197042268274403, -0.09801725497441398, -0.09902501329998918]),
  Object.freeze([-0.05290406727951794, 1.1518605166201759, -0.09895644934065805]),
  Object.freeze([-0.05297886123756347, -0.09803982311648889, 1.1510186843540524]),
]);

/** 解析 AgX 外观预设（CDL 参数作用在 AgX 编码空间）。 */
export const AGX_LOOKS = Object.freeze({
  none: Object.freeze({ offset: 0, slope: 1.0, power: 1.0, sat: 1.0 }),
  base: Object.freeze({ offset: 0, slope: 1.0, power: 1.0, sat: 1.0 }),
  mhc: Object.freeze({ offset: 0, slope: 1.0, power: 1.18, sat: 1.15 }),
  'medium-high-contrast': Object.freeze({ offset: 0, slope: 1.0, power: 1.18, sat: 1.15 }),
  punchy: Object.freeze({ offset: 0, slope: 1.0, power: 1.35, sat: 1.4 }),
});

const FLT_MIN = 2 ** -126;
const clamp01 = (v) => (v <= 0 ? 0 : v >= 1 ? 1 : v);

function rawAgxPoly(x) {
  const x2 = x * x;
  const x4 = x2 * x2;
  return (
    15.5 * x4 * x2
    - 40.14 * x4 * x
    + 31.96 * x4
    - 6.868 * x2 * x
    + 0.4298 * x2
    + 0.1191 * x
    - 0.00232
  );
}

const AGX_POLY_0 = rawAgxPoly(0);
const AGX_POLY_1 = rawAgxPoly(1);
const AGX_POLY_SPAN = AGX_POLY_1 - AGX_POLY_0;

/**
 * 归一化六阶 AgX 默认对比度 Sigmoid（严格单调映射 [0, 1] → [0, 1]，端点精确过 0 与 1）。
 */
export function agxDefaultContrastApprox(x) {
  const t = clamp01(x);
  return clamp01((rawAgxPoly(t) - AGX_POLY_0) / AGX_POLY_SPAN);
}

function mulMat3(mat, rgb) {
  const r = rgb[0], g = rgb[1], b = rgb[2];
  return [
    mat[0][0] * r + mat[0][1] * g + mat[0][2] * b,
    mat[1][0] * r + mat[1][1] * g + mat[1][2] * b,
    mat[2][0] * r + mat[2][1] * g + mat[2][2] * b,
  ];
}

function resolveLook(look) {
  if (typeof look === 'string') {
    // 只认自有键：constructor / __proto__ 这类原型链上的键名不是预设，照常拒收
    const key = look.toLowerCase();
    const preset = Object.hasOwn(AGX_LOOKS, key) ? AGX_LOOKS[key] : null;
    if (!preset) throw new RangeError(`未知的 AgX look：${look}（可选 ${Object.keys(AGX_LOOKS).join(', ')}）`);
    return preset;
  }
  if (look && typeof look === 'object') {
    const { offset = 0, slope = 1, power = 1, sat = 1 } = look;
    if (![offset, slope, power, sat].every(Number.isFinite) || slope <= 0 || power <= 0 || sat < 0) {
      throw new RangeError('AgX 自定义 look 参数必须是有限数，且 slope > 0, power > 0, sat >= 0');
    }
    return { offset, slope, power, sat };
  }
  throw new TypeError(`AgX look 必须是预设名或参数对象，收到 ${typeof look}`);
}

/** 单通道线性光 [0, 1] → IEC 61966-2-1 sRGB OETF。 */
export function linearToSrgbChannel(v) {
  if (v <= 0) return 0;
  if (v >= 1) return 1;
  return v <= 0.0031308 ? 12.92 * v : 1.055 * (v ** (1 / 2.4)) - 0.055;
}

/** 单通道 sRGB 编码值 [0, 1] → IEC 61966-2-1 sRGB EOTF 线性光。 */
export function srgbToLinearChannel(v) {
  if (v <= 0) return 0;
  if (v >= 1) return 1;
  return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
}

/** 显示空间的线性编码值 [r, g, b] → sRGB 编码值，先截到 [0, 1]（数组入参）。 */
export const srgbEncode = (linearRgb) => linearRgb.map(linearToSrgbChannel);

/** sRGB 编码值 [r, g, b] → 显示空间线性值 [0, 1]（数组入参）。 */
export const srgbDecode = (srgbRgb) => srgbRgb.map(srgbToLinearChannel);

function validateShaper(shaper) {
  if (shaper === null || typeof shaper !== 'object' || Array.isArray(shaper)) {
    throw new RangeError('无效的 shaper 范围：必须提供包含 midGray、minStops、maxStops 的对象');
  }
  const { midGray, minStops, maxStops } = shaper;
  if (![midGray, minStops, maxStops].every(Number.isFinite) || midGray <= 0 || maxStops <= minStops) {
    throw new RangeError('无效的 shaper 范围');
  }
  const span = maxStops - minStops;
  if (!Number.isFinite(span) || span <= 0) {
    throw new RangeError('无效的 shaper 范围：曝光档位跨度溢出');
  }
  return { midGray, minStops, maxStops, span };
}

/** 线性光 [r, g, b]（≥ 0，可以远大于 1）→ 对数域 [0, 1]。不大于 0 的值落在 0。 */
export function shaperEncode(linearRgb, shaper = SHAPER) {
  const { midGray, minStops, span } = validateShaper(shaper);
  return linearRgb.map((v) => (
    v > 0 ? clamp01((Math.log2(v / midGray) - minStops) / span) : 0
  ));
}

/** 对数域 [0, 1] → 场景线性光 [r, g, b]（shaperEncode 的逆变换）。 */
export function shaperDecode(encodedRgb, shaper = SHAPER) {
  const { midGray, minStops, span } = validateShaper(shaper);
  return encodedRgb.map((t) => {
    const c = clamp01(t);
    return midGray * (2 ** (minStops + c * span));
  });
}

/**
 * Clean-room MIT 解析 AgX-MHC 色彩变换：场景线性 Rec.709 [r, g, b] → 显示 sRGB（默认）或显示线性。
 * 负值钳位到 0；支持 HDR 线性输入（> 1.0），高光平滑滚降并向白色去饱和，不硬切平。
 */
export function agxEval(linearRgb, { look = 'mhc', encodeSrgb = true } = {}) {
  if (!linearRgb || linearRgb.length < 3) {
    throw new TypeError('agxEval 需要长度为 3 的线性 RGB 数组');
  }
  const { offset, slope, power, sat } = resolveLook(look);
  const clamped = [
    Math.max(0, Number.isFinite(linearRgb[0]) ? linearRgb[0] : 0),
    Math.max(0, Number.isFinite(linearRgb[1]) ? linearRgb[1] : 0),
    Math.max(0, Number.isFinite(linearRgb[2]) ? linearRgb[2] : 0),
  ];

  // 1. AgX Inset 矩阵
  const inset = mulMat3(AGX_INSET_MATRIX, clamped);

  // 2. AgX Log2 归一化 + 默认对比度 Sigmoid
  const span = AGX_LOG_MAX_EV - AGX_LOG_MIN_EV;
  const sig = inset.map((v) => (
    v > 0 ? agxDefaultContrastApprox((Math.log2(v) - AGX_LOG_MIN_EV) / span) : 0
  ));

  // 3. AgX Outset 矩阵回到 Rec.709 原色
  const outset = mulMat3(AGX_OUTSET_MATRIX, sig);

  // 4. 外观 CDL（在 AgX 编码空间，保持灰阶单调不硬切）
  const cdl = outset.map((v) => clamp01(v * slope + offset) ** power);
  const luma = 0.2126 * cdl[0] + 0.7152 * cdl[1] + 0.0722 * cdl[2];
  const graded = cdl.map((v) => clamp01(luma + sat * (v - luma)));

  // 5. AgX 工作伽马 2.2 → 显示线性 → 可选 sRGB OETF
  const dispLinear = graded.map((v) => v ** 2.2);
  return encodeSrgb ? dispLinear.map(linearToSrgbChannel) : dispLinear;
}

export const agxToneMap = agxEval;

/**
 * 纯 JS 生成标准 3D .cube 文本（LF 换行，6 位小数，红最快、蓝最慢），无需 Blender。
 * 网格点在 shaper 编码域 [0, 1]³ 上均匀分布，与 applyShaperAndLut / FFmpeg lut3d 完全同口径。
 */
export function generateAgxCubeText({ gridSize = 65, look = 'mhc', shaper = SHAPER, title = 'agx-mhc' } = {}) {
  if (!Number.isInteger(gridSize) || gridSize < 2) {
    throw new RangeError(`gridSize 必须是不小于 2 的整数，给的是 ${gridSize}`);
  }
  resolveLook(look);
  const { midGray, minStops, span } = validateShaper(shaper);
  const axis = new Float64Array(gridSize);
  for (let i = 0; i < gridSize; i++) {
    const t = i / (gridSize - 1);
    axis[i] = midGray * (2 ** (minStops + t * span));
  }
  const lines = [
    `TITLE "${title}"`,
    `LUT_3D_SIZE ${gridSize}`,
    'DOMAIN_MIN 0.0 0.0 0.0',
    'DOMAIN_MAX 1.0 1.0 1.0',
  ];
  for (let b = 0; b < gridSize; b++) {
    const lb = axis[b];
    for (let g = 0; g < gridSize; g++) {
      const lg = axis[g];
      for (let r = 0; r < gridSize; r++) {
        const out = agxEval([axis[r], lg, lb], { look, encodeSrgb: true });
        lines.push(`${out[0].toFixed(6)} ${out[1].toFixed(6)} ${out[2].toFixed(6)}`);
      }
    }
  }
  return `${lines.join('\n')}\n`;
}

/**
 * 纯 JS 原子烘焙解析 AgX-MHC 三维 .cube 查找表（零 Blender 依赖），返回 `sha256:<hex>`。
 */
export async function bakeAnalyticalAgxLut({ outPath, gridSize = 65, look = 'mhc', shaper = SHAPER, title = 'agx-mhc' }) {
  if (!Number.isInteger(gridSize) || gridSize < 2) {
    throw new RangeError(`gridSize 必须是不小于 2 的整数，给的是 ${gridSize}`);
  }
  if (typeof outPath !== 'string' || !outPath) {
    throw new TypeError('outPath 必须是非空字符串');
  }
  const text = generateAgxCubeText({ gridSize, look, shaper, title });
  const bytes = Buffer.from(text, 'utf8');
  const hash = createHash('sha256').update(bytes).digest('hex');
  const dir = await mkdtemp(join(dirname(outPath), '.agx-'));
  const staged = join(dir, 'agx.cube');
  try {
    await writeFile(staged, bytes);
    await rename(staged, outPath);
    return `sha256:${hash}`;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** 读 .cube 的文本。只认三维表、定义域 0 到 1；返回 { size, data }，data 按红最快、蓝最慢排，每点三个数。 */
export function parseCube(text) {
  let size = 0;
  const values = [];
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || line.startsWith('TITLE')) continue;
    const parts = line.split(/\s+/);
    if (parts[0] === 'LUT_3D_SIZE') size = Number(parts[1]);
    else if (parts[0] === 'DOMAIN_MIN' || parts[0] === 'DOMAIN_MAX') {
      const want = parts[0] === 'DOMAIN_MIN' ? 0 : 1;
      if (parts.slice(1).some((p) => Number(p) !== want)) throw new Error(`.cube 的定义域必须是 0 到 1，读到 ${line}`);
    } else if (/^[A-Z][A-Z_0-9]*$/.test(parts[0])) throw new Error(`.cube 里有不认识的关键字：${parts[0]}`);
    else values.push(Number(parts[0]), Number(parts[1]), Number(parts[2]));
  }
  if (!Number.isInteger(size) || size < 2) throw new Error('.cube 缺 LUT_3D_SIZE');
  if (values.length !== size ** 3 * 3 || values.some((v) => !Number.isFinite(v))) {
    throw new Error(`.cube 应该有 ${size ** 3} 行数据，读到 ${values.length / 3} 行`);
  }
  return { size, data: Float64Array.from(values) };
}

/** 在 [0, 1]³ 上查三维表，四面体插值（与 FFmpeg lut3d interp=tetrahedral / OCIO INTERP_TETRAHEDRAL 一致）。 */
export function lookup(lut, rgb) {
  const n = lut.size;
  const base = [0, 0, 0];
  const frac = [0, 0, 0];
  for (let i = 0; i < 3; i++) {
    const s = clamp01(rgb[i]) * (n - 1);
    base[i] = Math.min(Math.floor(s), n - 2);
    frac[i] = s - base[i];
  }
  const at = (p) => (p[0] + n * (p[1] + n * p[2])) * 3;
  const order = [0, 1, 2].sort((a, b) => frac[b] - frac[a]);
  const corner = [...base];
  const out = [0, 0, 0];
  let prev = at(corner);
  for (let c = 0; c < 3; c++) out[c] = lut.data[prev + c];
  for (const axis of order) {
    corner[axis] += 1;
    const next = at(corner);
    for (let c = 0; c < 3; c++) out[c] += (lut.data[next + c] - lut.data[prev + c]) * frac[axis];
    prev = next;
  }
  return out;
}

/** 场景线性光 [r, g, b] → 显示空间的 sRGB 编码值 [0, 1]：先过对数整形，再查 lut（parseCube 的返回值）。 */
export const applyShaperAndLut = (linearRgb, lut, shaper = SHAPER) => lookup(lut, shaperEncode(linearRgb, shaper));

/** 按镜头的 colorRef 分流：scene 走整形加查表（必须给 lut），display 只做 sRGB 编码。 */
export function displayEncode(linearRgb, colorRef, lut, shaper = SHAPER) {
  if (colorRef === 'display') return srgbEncode(linearRgb);
  if (colorRef === 'scene') return applyShaperAndLut(linearRgb, lut, shaper);
  throw new Error(`colorRef 只能是 scene、display，给的是 ${colorRef}`);
}

/** FFmpeg 滤镜选项值两级转义（先按滤镜选项值转义，再按滤镜图语法转义）。 */
export const escapeFilterValue = (value) => String(value)
  .replace(/[\\':= \t\r\n]/g, (c) => `\\${c}`)
  .replace(/[\\'[\],; \t\r\n]/g, (c) => `\\${c}`);

/** 同一条分流写成 FFmpeg 滤镜链，输入为线性光浮点平面（gbrpf32le）。 */
export function ffmpegFilter(colorRef, cubePath, shaper = SHAPER) {
  const planes = (expr) => ['r', 'g', 'b'].map((p) => `${p}='${expr.replaceAll('V', `${p}(X,Y)`)}'`).join(':');
  if (colorRef === 'display') return `geq=${planes('if(lte(clip(V,0,1),0.0031308),12.92*clip(V,0,1),1.055*pow(clip(V,0,1),1/2.4)-0.055)')}`;
  if (colorRef !== 'scene') throw new Error(`colorRef 只能是 scene、display，给的是 ${colorRef}`);
  if (typeof cubePath !== 'string' || !cubePath || cubePath.includes('\0')) throw new Error('查找表的路径必须是非空字符串且不含空字符');
  const { midGray, minStops, span } = validateShaper(shaper);
  const expression = `if(gt(V,0),clip((log(V/${midGray})/log(2)-(${minStops}))/${span},0,1),0)`;
  return `geq=${planes(expression)},lut3d=file=${escapeFilterValue(cubePath)}:interp=tetrahedral`;
}

/** 换行规整成 LF：每个 CR LF 换成 LF，单独 CR、LF 和其他字节不动；无 CR LF 时原样返回同一对象。 */
export function lfBytes(bytes) {
  let n = 0;
  for (let i = 0; i + 1 < bytes.length; i++) if (bytes[i] === 0x0d && bytes[i + 1] === 0x0a) n++;
  if (!n) return bytes;
  const out = Buffer.allocUnsafe(bytes.length - n);
  let j = 0;
  for (let i = 0; i < bytes.length; i++) if (!(bytes[i] === 0x0d && bytes[i + 1] === 0x0a)) out[j++] = bytes[i];
  return out;
}

function moncurveSlope(g, o) {
  const eb = o / (g - 1);
  return ((eb + o) / (1 + o)) ** g / eb;
}

const badChain = (why) => new Error(`AgX 算子链：${why}`);

/** 场景线性光 [r, g, b] 走算子链，得显示空间的 sRGB 编码值。 */
export function applyAgxChain(rgb, chain) {
  let v = [...rgb];
  for (const op of chain.ops) {
    switch (op.op) {
      case 'matrix': {
        if (!op.forward) throw badChain('矩阵只认正向');
        const m = op.m;
        v = [0, 1, 2].map((i) => m[4 * i] * v[0] + m[4 * i + 1] * v[1] + m[4 * i + 2] * v[2] + op.offset[i]);
        break;
      }
      case 'log':
        v = v.map((x) => (op.forward ? Math.log(Math.max(x, FLT_MIN)) / Math.log(op.base) : op.base ** x));
        break;
      case 'lut3d':
        v = lookup(op.lut, v);
        break;
      case 'grading-primary': {
        const id = (a, x) => a.every((y) => y === x);
        if (op.style !== 'GRADING_LOG' || !op.forward || !id(op.brightness, 0) || !id(op.gamma, 1) || !id(op.offset, 0) || !id(op.exposure, 0)
          || !id(op.lift, 0) || !id(op.gain, 1) || op.saturation !== 1) throw badChain('分级只认 log 式、正向、只调对比度的一档');
        const pivot = 0.5 + 0.5 * op.pivot;
        v = v.map((x, i) => Math.min(op.clampWhite, Math.max(op.clampBlack, (x - pivot) * op.contrast[i] * op.contrast[3] + pivot)));
        break;
      }
      case 'exponent':
        if (!op.forward || op.negative !== 'NEGATIVE_CLAMP') throw badChain('指数只认正向、负数夹到 0');
        v = v.map((x, i) => Math.max(x, 0) ** op.value[i]);
        break;
      case 'moncurve':
        if (op.forward || op.negative !== 'NEGATIVE_LINEAR') throw badChain('sRGB 编码只认反向（线性到编码）、负数走直线段');
        v = v.map((x, i) => {
          const g = op.gamma[i], o = op.offset[i], k = moncurveSlope(g, o);
          return x > k * (o / (g - 1)) ? (1 + o) * (x ** (1 / g)) - o : x / k;
        });
        break;
      default:
        throw badChain(`不认识的算子 ${op.op}`);
    }
  }
  return v;
}

const round10 = (v) => {
  const r = Number(v.toPrecision(10));
  return Number.isFinite(r) ? r : v;
};

/** 算子参数写成 JSON，每个有限数取 10 位有效数字（溢出的极值原样写）。 */
export const opsJson = (ops) => JSON.stringify(ops, (_, v) => (typeof v === 'number' && Number.isFinite(v) ? round10(v) : v));

const RAW_CHANNELS = ['r(X,Y)', 'g(X,Y)', 'b(X,Y)'];
const isCrossChannel = (op) => op.op === 'matrix' && [0, 1, 2].some((i) => [0, 1, 2].some((j) => i !== j && op.m[4 * i + j] !== 0));
const defaultBadArg = (message) => Object.assign(new Error(message), { code: 'usage.bad-argument' });

/** 一段 JSON 算子 → 一个或几个 FFmpeg geq 表达式。 */
export function opsFilter(ops, createBad = defaultBadArg) {
  const num = (x) => {
    if (!Number.isFinite(x)) throw createBad(`算子参数必须是有限数，给的是 ${x}`);
    return String(x);
  };
  const no = (why) => createBad(`算子链：${why}`);
  const step = {
    matrix(op, e) {
      if (!op.forward || [3, 7, 11].some((k) => op.m[k] !== 0)) throw no('矩阵只认正向、不带透明度列');
      return [0, 1, 2].map((i) => {
        const terms = [0, 1, 2].filter((j) => op.m[4 * i + j] !== 0).map((j) => `${num(op.m[4 * i + j])}*(${e[j]})`);
        if (op.offset[i] !== 0) terms.push(num(op.offset[i]));
        return terms.length ? terms.join('+') : '0';
      });
    },
    log: (op, e) => e.map((x) => (op.forward ? `log(max(${x},${num(FLT_MIN)}))/log(${num(op.base)})` : `pow(${num(op.base)},${x})`)),
    'grading-primary'(op, e) {
      const id = (a, x) => a.every((y) => y === x);
      if (op.style !== 'GRADING_LOG' || !op.forward || !id(op.brightness, 0) || !id(op.gamma, 1) || !id(op.offset, 0) || !id(op.exposure, 0)
        || !id(op.lift, 0) || !id(op.gain, 1) || op.saturation !== 1) throw no('分级只认 log 式、正向、只调对比度的一档');
      const pivot = 0.5 + 0.5 * op.pivot;
      return e.map((x, i) => `min(${num(op.clampWhite)},max(${num(op.clampBlack)},((${x})-${num(pivot)})*${num(op.contrast[i] * op.contrast[3])}+${num(pivot)}))`);
    },
    exponent(op, e) {
      if (!op.forward || op.negative !== 'NEGATIVE_CLAMP') throw no('指数只认正向、负数夹到 0');
      return e.map((x, i) => `pow(max(${x},0),${num(op.value[i])})`);
    },
    moncurve(op, e) {
      if (op.forward || op.negative !== 'NEGATIVE_LINEAR') throw no('sRGB 编码只认反向（线性到编码）、负数走直线段');
      return e.map((x, i) => {
        const g = op.gamma[i], o = op.offset[i], eb = o / (g - 1), k = ((eb + o) / (1 + o)) ** g / eb;
        return `if(gt(${x},${num(k * eb)}),${num(1 + o)}*pow(${x},${num(1 / g)})-${num(o)},(${x})/${num(k)})`;
      });
    },
  };

  const out = [];
  let e = RAW_CHANNELS;
  const flush = () => {
    if (e !== RAW_CHANNELS) out.push(`geq=r='${e[0]}':g='${e[1]}':b='${e[2]}'`);
    e = RAW_CHANNELS;
  };
  for (const op of ops) {
    if (!Object.hasOwn(step, op.op)) throw no(`不认识的算子 ${op.op}`);
    if (isCrossChannel(op)) flush();
    e = step[op.op](op, e);
  }
  flush();
  return out.length ? out.join(',') : 'null';
}
