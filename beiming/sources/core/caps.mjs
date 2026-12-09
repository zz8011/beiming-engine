// 核心帧源的能力声明。纯数据。version 是内核源码的内容摘要（chassis/build.mjs 的 sourceKey，编好的渲染程序按它命名），由宿主传进来。
// 落在帧源登记表 core 一项之内：输出类型、运动模糊的做法和登记表相同；宿主、作者模式、场景查询、输出只列这个实现真的接上了的
// （声明了就必须装得起来、答得出来）。登记表里还是「待探针」的 determinism 照本机实测填，见 README.md「确定性」。
// executorDigest 是执行器摘要（帧源接口契约 3.4）：默认只按 version 算；要连渲染程序二进制、着色器一起算的，经 opts 传进来。

import { createHash } from 'node:crypto';
import { SourceError } from '../three/hosts.mjs';

/** 输出通道契约 3.1 的八个光路通道，次序照登记表 */
export const LIGHT_PATHS = ['diffuseDirect', 'diffuseIndirect', 'glossyDirect', 'glossyIndirect', 'transmissionDirect', 'transmissionIndirect', 'emission', 'environment'];
const SPLIT = '按相机射线第一次命中处的闭包权重分类，不乘表面颜色：逐像素的累加和除以同类表面颜色的累加和（Cycles 读出时的除法）';
const LIGHT_PATH_NOTE = {
  diffuseDirect: `第一次命中处阴影射线照到的灯（含次表面出口与 Translucent 背面直接光），加材质采样第 1 次弹射打中的自发光与背景；${SPLIT}`,
  diffuseIndirect: `更深的漫反射、次表面与 Translucent 弹射；${SPLIT}`,
  glossyDirect: `同 diffuseDirect，光泽一类；${SPLIT}`,
  glossyIndirect: `同 diffuseIndirect，光泽一类；${SPLIT}`,
  transmissionDirect: `透射一类，份额是 1 减漫反射减光泽（含 Principled 透射、薄壁玻璃、Glass 与 Refraction BSDF）；${SPLIT}`,
  transmissionIndirect: `同 transmissionDirect，更深的弹射；${SPLIT}`,
  emission: '相机射线直接看到的自发光（材质 emissionColor × emissionStrength），样本均值；发光面只在射线打中时计入，不做发光网格的直接光采样',
  environment: '相机射线直接看到的背景，样本均值；背景对相机不可见时是 0',
};

/** 宿主只有一种：node 里起渲染程序 core-render 离屏出帧（登记表里的 headless-page 没接） */
export const HOST = 'offscreen';

/** 执行器摘要的写法（帧源接口契约 3.4 的 executorDigest）：sha256: 加 64 位小写十六进制 */
const EXECUTOR_DIGEST_RE = /^sha256:[a-f0-9]{64}$/;
/** 算执行器摘要时认的几样：内核源码摘要、渲染程序二进制、着色器、降噪库、显示变换查找表 */
const DIGEST_INPUTS = ['version', 'binarySha256', 'shadersDigest', 'oidnDigest', 'lutDigest'];
const CAPS_OPT_KEYS = ['executorDigest', ...DIGEST_INPUTS.slice(1)];

/** 规范化 JSON：对象的键按字节序排，没有的键不写；数组和标量照 JSON */
const canonicalJson = (value) => {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const keys = Object.keys(value).sort().filter((k) => value[k] !== undefined && value[k] !== null);
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
};

/**
 * 核心帧源的执行器摘要。传进来的已经是合法摘要时原样交回；传字符串当 version；传对象时只认 version、binarySha256、
 * shadersDigest、oidnDigest、lutDigest 五样，照规范化 JSON 算，键的次序、没写的键不影响结果。别的写法报 usage.bad-argument。
 */
export function computeCoreExecutorDigest(input) {
  if (typeof input === 'string' && EXECUTOR_DIGEST_RE.test(input)) return input;
  let parts;
  if (typeof input === 'string') parts = { version: input };
  else if (input && typeof input === 'object' && !Array.isArray(input)) {
    const unknown = Object.keys(input).filter((k) => !DIGEST_INPUTS.includes(k));
    if (unknown.length) throw new SourceError('usage.bad-argument', `执行器摘要的输入不认识键 ${unknown.join('、')}`);
    parts = Object.fromEntries(DIGEST_INPUTS.filter((k) => input[k] !== undefined && input[k] !== null).map((k) => [k, input[k]]));
  } else {
    throw new SourceError('usage.bad-argument', `执行器摘要的输入要是一个对象（${DIGEST_INPUTS.join('、')}）或版本字符串，给的是 ${input === null ? 'null' : typeof input}`);
  }
  for (const [key, value] of Object.entries(parts)) {
    if (typeof value !== 'string') throw new SourceError('usage.bad-argument', `执行器摘要的 ${key} 要是字符串，给的是 ${value === null ? 'null' : typeof value}`);
  }
  return `sha256:${createHash('sha256').update(canonicalJson(parts)).digest('hex')}`;
}

export const caps = (version, opts = {}) => {
  if (opts === null || typeof opts !== 'object' || Array.isArray(opts)) {
    throw new SourceError('usage.bad-argument', 'caps 的 opts 必须是普通对象');
  }
  for (const k of Object.keys(opts)) {
    if (!CAPS_OPT_KEYS.includes(k)) throw new SourceError('usage.bad-argument', `caps 的 opts 不认识键 ${k}`);
  }
  const { executorDigest, ...inputs } = opts;
  if (executorDigest != null && !(typeof executorDigest === 'string' && EXECUTOR_DIGEST_RE.test(executorDigest))) {
    throw new SourceError('usage.bad-argument', `caps 的 opts.executorDigest 必须是 sha256: 加 64 位小写十六进制，给的是 ${typeof executorDigest === 'string' ? executorDigest : String(executorDigest)}`);
  }
  return {
    format: 'caps/0.1',
    id: 'core',
    version,
    executorDigest: executorDigest ?? computeCoreExecutorDigest({ version, ...inputs }),
    language: 'wgsl',
    hosts: [HOST],
    conformance: 'full',
    input: 'scene-pack/0.1',
    solvers: ['path'],
    channels: 'passes/0.1',
    outputs: {
      color: { type: 'f32', transfer: 'linear', primaries: 'rec709', note: '场景线性，不降噪的样本均值；分量 R、G、B、A，RGB 已预乘 A；背景对相机不可见时什么都没打到的样本 A 与 RGB 记 0（相机直接看到的可见矩形灯这时也不算，只算几何）；相机表带 focusDist、fstop 两列时带薄透镜景深（圆形光圈，口径照 Cycles）' },
      meta: true,
      depth: { type: 'f32', note: '平面深度，米；辅助样本（sub = 0、针孔、像素中心，一个）；什么都没打到写 1e10' },
      objectId: { type: 'u32', note: '辅助样本打到的实体编号，0 表示没打到；覆盖率另放在同目录的 objectId.coverage.f32（形状相同，f32），层引用只带 id 一个分量' },
      normal: { type: 'f32', note: '相机空间（看 −Z、Y 向上）的着色法线，背对相机的翻向相机；辅助样本；什么都没打到写 (0, 0, 0)' },
    motion: { type: 'f32', note: '像素每帧（原点左上、y 向下），取辅助样本的命中点（sub = 0、针孔、像素中心）：快门角为 0 时是它在下一帧的屏幕位置减这一帧的（场景包的最后一帧向后差分，只有一帧的包写 0），开着快门时是快门关上那一刻的减打开那一刻的、再除以快门角 ÷ 360；没打到、落到相机背后或另一时刻被隐藏写 (0, 0)。变形的网格（场景包带变形表）照命中三角形的重心坐标跟着顶点走' },
      denoiseAlbedo: { type: 'f32', note: 'Cycles 降噪特征的反照率：相机首次命中处漫反射类闭包的反照率之和，样本均值；不跟反射、不按粗糙度加权（Cycles 默认两样都开），上游顶替的闭包取底色' },
      denoiseNormal: { type: 'f32', note: 'Cycles 降噪特征的相机空间（看 +Z、Y 向上），世界法线样本均值换过去，不归一' },
      'lightgroup:*': false,
      // 输出通道契约 3.1 的八个光路通道（5.11），照 Cycles 的同名渲染层；只在要了其中一个时内核才多写这几格（render-pack --light-paths）
      ...Object.fromEntries(LIGHT_PATHS.map((n) => [n, { type: 'f32', note: LIGHT_PATH_NOTE[n] }])),
    },
    // 穿插按场景包的网格在双精度里算（intersect.mjs，口径同 Blender 帧源）；contact、anchor 没接
    sceneQuery: ['bbox3d', 'belowGround', 'intersect'],
  // 原生运动模糊：生效的快门交给内核（render-pack 的 shutterAngle、shutterSamples、shutterPosition），见 README.md「运动模糊」
    motionBlur: { mode: 'native', auxAt: 'sub0' },
    determinism: 'hash-same-machine',
    // 颜色层是不降噪的样本均值，所以两档都不写 denoise
    draft: { kind: 'path-low', samples: 24, scale: 0.5 },
    // 终稿档还没过门，open 时 env.tier 是 final 就报错；这一格是结构必填，数照登记表的例子
    final: { samples: 64, scale: 1 },
    granularity: 'frame',
    randomAccess: true,
    // 镜头条目的 entry 指向一个场景包；卡加数据没接
    modes: ['build-script'],
    cost: { unit: 'gpu-second' },
    // 灯在元数据里写 null；噪声不估
    metaNull: ['stats.noise', 'lights'],
    // 考题 needs 引用的能力名：卡通闭包与写实闭包（场景包契约 5.14）在同一次路径追踪里同框出帧，互相投影、反射、溢色
    ext: { 'core.pathtrace-hybrid': { closures: ['toon', 'surface'] } },
  };
};
