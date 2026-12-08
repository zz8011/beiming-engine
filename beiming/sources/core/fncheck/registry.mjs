// 函数登记表：比对外壳只认这里登记的函数。每项的 WGSL 函数名与标准答案程序（cycles/ref.cpp）的函数标识同名。
// inputs：[参数名, 'f32' | 'vec2f' | 'vec3f' | 'dir', 范围]。
//   f32、vec2f、vec3f 在 [下限, 上限] 里均匀取；范围第三项写 'log' 时按对数均匀取；向量可给一个范围（各分量共用）或逐分量各一个。
//   dir 是单位向量，范围是 z 的 [下限, 上限]：在球面上 z 落在这段里的那一圈带上按面积均匀取。[-1, 1] 是整个球面，[0, 1] 是上半球。
// out：输出分量数（函数返回 f32、向量或 array<f32, N>），或 { 字段名: 分量数 } 依次取返回结构体的字段。
// file：WGSL 函数所在的文件；比对时 SHADERS 里的文件全部拼进一个着色器，所以函数可以调用别的文件里的函数。
// call：可选，(实参 WGSL 表达式数组) => 调用表达式，给要补常量实参的函数用（例如查表函数的表偏移）。
// gen：可选，(next: () => [0,1) 均匀数) => { 输入名: 数或数组 }，逐组生成彼此相关的输入（正交基、相对灯面的位置）；有它时 inputs 不写范围。
// host：可选，为真时被测的是宿主一侧的 Rust（core-render fncheck-host 逐组算），file 是 Rust 源文件，不上显卡。
// n：可选，这一项的组数（不写就用外壳的 --n）。filterTables：可选，为真时外壳先按 FILTER_TABLES 让标准答案程序建表，
// 经存储缓冲交给着色器（gpu.mjs 的 runGpu 的 filterTables）。
// branch：可选，(一组输入) => 分支名，只用来在报告里数各分支的比例。
// skip：可选，(标准答案的一组输出, 被测的一组输出, 这一组的输入) => 真时这一组不比、只计数。只给登记处写明了理由的病态区域用。
// exempt：可选，同样的参数，返回这一组里不比的输出分量下标（一组里只有部分输出病态时用，别的分量照比）。
// skipMax：有 skip 或 exempt 的项必填，不比（含部分不比）的组占全部组的比例上限，超过就判不合格（run.mjs 的 functionOk）。
// negatives：有 skip 或 exempt 的项必填，[{ from, to, why }]：在这一项的 WGSL 文件里把 from 换成 to 的改错版本，这一项必须判不合格；
// 证明排除规则没把真错误一起排掉（fncheck.test.mjs 逐条在显卡上跑）。缺上限或负对照的登记由 fncheck.test.mjs 拦下，存量的记在那里的欠账表。
// 合格：|被测−标准| ≤ rel·|标准| + abs。rel 一律 1e-4。
// abs 只给有相减抵消的函数：两个 O(1) 的数相减得到接近 0 的结果时，两边哪怕只差 1 ULP 的舍入（WGSL 的 sqrt、
// 除法不保证正确舍入，编译器还可能合成 FMA），相对误差也会大到几十个百分点。这类函数的 abs 取「抵消发生处的
// 量级上 4 个 ULP」，再乘上相减之后的放大系数；实测的最大差值都在它的一半以内。
// abs 也可以写成每个输出分量各一个数的数组（absFor 按字段给，没提到的字段是 0）。一组输出里只有个别分量有相减抵消的几项，
// 按分量的那一份现在只登记成 diagAbs 读数，判定仍用各分量共用的一个数。
// diagAbs（可选，同 abs 的写法）：另拿它再比一次，读数写进报告的 diagnostic，不参与过与不过。
// knownFail（可选，{ vendor, reason }）：在这一家的显卡上登记为预期不过（run.mjs 的 expectedFail）。只免逐组与容差上的不合格，
// 出非有限值照样判不过；在那家显卡上合格了也要报出来，好把登记拿掉。
// 一个函数过没过照 run.mjs 的 functionOk：逐组全合格、实测差值在 abs 的一半以内、abs 不兜底处相对误差不超过 1e-4、分段平均偏差不超门槛。
// 内核的 path/shaders/hash.wgsl 只为 svm.wgsl 的噪声要的 hash_uint3 拼进来，没有登记的函数。
import { ulpOf } from './compare.mjs';
export const SHADERS = ['shaders/microfacet.wgsl', 'shaders/util.wgsl', 'shaders/ggx_tables.wgsl', 'shaders/area_light.wgsl', 'shaders/imaging.wgsl', 'shaders/svm.wgsl', 'path/shaders/hash.wgsl', 'shaders/sss.wgsl', 'shaders/adaptive.wgsl', 'shaders/caustics.wgsl'];
const BSD = SHADERS[0], APACHE = SHADERS[1], LIGHT = SHADERS[3], SSS = SHADERS[7];
const entry = (name, inputs, out, abs = 0, more = {}) => ({ name, file: BSD, wgsl: name, ref: name, inputs, out, rel: 1e-4, abs, ...more });
/** 按输出字段给 abs：out 是 { 字段名: 分量数 }，per 是 { 字段名: abs }，没提到的字段是 0。返回每个输出分量各一个数的数组 */
const absFor = (out, per) => Object.entries(out).flatMap(([k, n]) => Array(n).fill(per[k] ?? 0));

// alpha2 = 粗糙度 alpha 的平方。Cycles 在 alpha_x·alpha_y ≤ 2e-10 时才当成纯镜面、不再求值，所以下限取到它上面一点；
// 按对数均匀取，抛光金属那一头（alpha 很小）和粗糙那一头拿到一样多的样本。alpha2 = 0 时 bsdf_D 是 0/0，两边都出 NaN。
const ALPHA2 = [2.56e-10, 1, 'log'];
const ALPHA = [1.6e-5, 1, 'log'];
// cos_N = 0 时 1/sqr(cos_N) 是无穷，两边都出 inf；掠射角取到 1e-3（约 89.94°）为止
const COS = [1e-3, 1];
// 向量的 z 分量（法线方向）不能是 0：aniso_lambda 除以 sqr(V.z)
const XY = [-1, 1];
const Z = [0.05, 1];
// F82 的 B 来自 fresnel_f82tint_B：F_schlick·7/f⁶·(1−tint)，最大约 17.6，取到 18
const B = [0, 18];
const UNIT = [0, 1];
// float32 在 [1, 2) 的 ULP
const ULP1 = 2 ** -23;
// fresnel_f82_B 把 F_schlick − F82 乘上 7/f⁶（f = 6/7），约 17.6
const F82_GAIN = 7 / (6 / 7) ** 6;

/** 一个输入占几个 float32 */
export const size = type => ({ f32: 1, vec2f: 2, vec3f: 3, vec4f: 4, dir: 3 })[type];
/** 一组输入有几个 float32 */
export const width = f => f.inputs.reduce((s, [, type]) => s + size(type), 0);
/** 一组输出有几个 float32 */
export const outWidth = f => (typeof f.out === 'number' ? f.out : Object.values(f.out).reduce((a, b) => a + b, 0));

export const FUNCTIONS = [
  // 参数是 alpha2·tan²θ；取到 100（约 alpha=1、θ=84°），再大 lambda 只是 √x/2 的单调延伸
  entry('bsdf_lambda_from_sqr_alpha_tan_n_ggx', [['sqr_alpha_tan_n', 'f32', [0, 100]]], 1, 4 * ULP1),
  // lambda 的三个函数都在 sqrt(1 + x) − 1 处抵消（x 接近 0，即接近法线方向），量级 1
  entry('bsdf_lambda_ggx', [['alpha2', 'f32', ALPHA2], ['cos_N', 'f32', COS]], 1, 4 * ULP1),
  entry('bsdf_aniso_lambda_ggx', [['alpha_x', 'f32', ALPHA], ['alpha_y', 'f32', ALPHA], ['V', 'vec3f', [XY, XY, Z]]], 1, 4 * ULP1),
  entry('bsdf_G_mono_ggx', [['alpha2', 'f32', ALPHA2], ['cos_N', 'f32', COS]], 1),
  entry('bsdf_G_combined_ggx', [['alpha2', 'f32', ALPHA2], ['cos_NI', 'f32', COS], ['cos_NO', 'f32', COS]], 1),
  entry('bsdf_D_ggx', [['alpha2', 'f32', ALPHA2], ['cos_NH', 'f32', UNIT]], 1),
  entry('bsdf_aniso_D_ggx', [['alpha_x', 'f32', ALPHA], ['alpha_y', 'f32', ALPHA], ['H', 'vec3f', [XY, XY, Z]]], 1),
  // F82 这几个都是 O(1) 的 F_schlick 减去另一项，量级 1；f82_B 相减后再乘 F82_GAIN
  entry('fresnel_f82_Fss', [['F0', 'vec3f', UNIT], ['B', 'vec3f', B]], 3, 4 * ULP1),
  entry('fresnel_f82tint_B', [['F0', 'vec3f', UNIT], ['tint', 'vec3f', UNIT]], 3),
  entry('fresnel_f82_B', [['F0', 'vec3f', UNIT], ['F82', 'vec3f', UNIT]], 3, 4 * ULP1 * F82_GAIN),
  entry('fresnel_f82_B_f32', [['F0', 'f32', UNIT], ['F82', 'f32', UNIT]], 1, 4 * ULP1 * F82_GAIN),
  entry('fresnel_f82', [['cosi', 'f32', UNIT], ['F0', 'vec3f', UNIT], ['B', 'vec3f', B]], 3, 4 * ULP1),
  entry('fresnel_f82_f32', [['cosi', 'f32', UNIT], ['F0', 'f32', UNIT], ['B', 'f32', B]], 1, 4 * ULP1),
];

// 下面是闭包一层（金属反射：GGX、F82-tint、无薄膜、各向同性）与它用到的采样和工具函数。
//
// 闭包一层的输入范围收在 float32 条件良好的区域里，理由（都是 Cycles 原式在 float32 下的病态，不是移植的差别；
// 在不合格的组里拿双精度照原式算真值，Cycles 本机一侧离真值并不比显卡近，实测记录见核对报告）：
//   - N 固定为 (0, 0, 1)（dir 的 z 范围取 [1, 1]）：cos_NI、cos_NO 就是输入的 z 分量，不经 dot 相消。贴着地平线时
//     λ ∝ 1/cos，dot 的一个 ULP 会被放大成求值结果的相对误差。任意法线下的转换由 make_orthonormals、to_global 两项单独对拍。
//   - alpha 取 [0.1, 1]：bsdf_D 里 1 − cos_NH² 在半向量贴近法线时相消，采样出的半向量正好都贴近法线，
//     误差约 4·δcos/alpha²；alpha 小于 0.1 时 cos_NH 差一两个 ULP 就超过 1e-4。纯镜面一支另登记一项。
//   - b 取 [0, 4]：F82 的 F_schlick − B·cos·(1−cos)⁶ 在 B 大时相消；B ≤ 4 时反射率不低于 Schlick 项的一半。
//     B 到 18 的整个范围在 microfacet_fresnel_f82 一项（带 abs）里对拍。
//   - 随机数取 [1e-2, 1 − 1e-2]：贴近 0 或 1 时同心圆映射落在圆盘边缘，disk_to_hemisphere 的 1 − |p|² 相消，
//     显卡 cos、sin 约 2e-7 的绝对误差被放大（离边缘 1e-3 时半向量分量的相对误差到 1.4e-4，贴到边缘时到 1e-2）。
// 收窄之外的区域（alpha 在纯镜面阈值到 0.1 之间等）由 χ² 检验从统计上覆盖，不在这里逐组比。
const NDIR = [0.5, 1];
const HEMI = [0, 1];
const F0 = UNIT;
const NZ = [1, 1];
const ALPHA_CLOSURE = [0.1, 1, 'log'];
// alpha_x·alpha_y ≤ 2e-10 是纯镜面
const ALPHA_SINGULAR = [1e-6, 1.4e-5, 'log'];
const B_CLOSURE = [0, 4];
const RAND = [1e-2, 1 - 1e-2];
const EVAL_IN = alpha => [['N', 'dir', NZ], ['wi', 'dir', HEMI], ['wo', 'dir', [-0.2, 1]], ['alpha', 'f32', alpha], ['f0', 'vec3f', F0], ['b', 'vec3f', B_CLOSURE]];
const SAMPLE_IN = alpha => [['N', 'dir', NZ], ['Ng', 'dir', NDIR], ['wi', 'dir', HEMI], ['alpha', 'f32', alpha], ['f0', 'vec3f', F0], ['b', 'vec3f', B_CLOSURE]];
const EVAL_OUT = { eval: 3, pdf: 1 };
const SAMPLE_OUT = { label: 1, eval: 3, wo: 3, pdf: 1 };
// wo = 2(H·wi)·H − wi 的分量是量级 1 的数相减，H 又带着上面说的圆盘边缘附近被放大的 cos、sin 误差。
// 实测所需 abs 见测试输出，在这个 abs 的一半以内。abs 只给 wo：标签与概率密度没有这一步相减，照 rel 比；求值的 abs 取对应的
// 求值那一项登记的 abs（金属是 0，电介质高光是 4 个 ULP：见 sampleAbs）
const SAMPLE_WO_ABS = 2e-5;
const sampleAbs = (evalAbs = 0) => absFor(SAMPLE_OUT, { eval: evalAbs, wo: SAMPLE_WO_ABS });
// 采样四项判定用各分量共用的 abs（主干的判定线）；按分量的 sampleAbs 只作 diagAbs 读数
const SAMPLE_ABS = SAMPLE_WO_ABS;
// 出射方向贴着地平线（cos_NO < 1e-2，N 固定为 z 轴所以就是 wo.z）的组不逐组比：求值里 λO ∝ 1/cos_NO，
// cos_NO 的绝对误差（约 4e-7，来自上一条）变成求值结果 δcos/cos 的相对误差，用 abs 兜不住；cos_NO 贴着 0 时
// 两边还可能一边判在上半球、一边判在下半球。由 χ² 检验覆盖。
// 只看标准答案一侧：被测一侧的输出不参与判排除，否则被测把方向算错成贴地（比如 wo.z 置零）整组都会被排掉还算合格。
// 标准答案不贴地（cos_NO ≥ 1e-2）时被测离它不过几个 1e-7，不会跨过地平线；标准答案判在下半球（标签为 0）而被测采到了方向的，照比、判不合格
const grazing = o => o[0] !== 0 && o[6] < 1e-2;
const GRAZING = ref => grazing(ref);
/** 负对照：把采样函数 fn 包一层，有效样本（标签不是 LABEL_NONE）的出射方向 wo.z 置零。params 是参数表原文，args 是转调的实参 */
const woZeroed = (fn, params, args) => ({
  from: `fn ${fn}(${params}) -> MicrofacetSample {`,
  to: `fn ${fn}(${params}) -> MicrofacetSample {\n  var r = ${fn}_raw(${args});\n  r.wo.z = select(r.wo.z, 0.0, r.label != LABEL_NONE);\n  return r;\n}\nfn ${fn}_raw(${params}) -> MicrofacetSample {`,
  why: '有效样本的出射方向 wo.z 置零',
});
const F82_SAMPLE_ZERO = woZeroed('bsdf_microfacet_sample_ggx', 'N: vec3f, Ng: vec3f, wi: vec3f, alpha: f32, f0: vec3f, b: vec3f, rand: vec2f', 'N, Ng, wi, alpha, f0, b, rand');
const GS_SAMPLE_ZERO = woZeroed('bsdf_microfacet_sample_ggx_generalized_schlick', 'N: vec3f, Ng: vec3f, wi: vec3f, alpha: f32, ior: f32, f0: vec3f, f90: vec3f, exponent: f32, reflection_tint: vec3f, transmission_tint: vec3f, rand: vec2f', 'N, Ng, wi, alpha, ior, f0, f90, exponent, reflection_tint, transmission_tint, rand');
// 贴地出射不比的组的比例上限。【实测】2026-12-02 苹果 M5 Pro、100 万组：四项都在 0.172% 以内
const GRAZING_MAX = 5e-3;

FUNCTIONS.push(
  // 结果分量是 O(1) 的数相减（N.z−N.y 这类差，cross 的两项乘积之差），接近 0 时只能靠 abs
  entry('make_orthonormals', [['N', 'dir', [-1, 1]]], { a: 3, b: 3 }, 4 * ULP1, { file: APACHE }),
  // p.x·X + p.y·Y + p.z·Z 三项正负相消，量级 1
  entry('to_global', [['p', 'dir', [-1, 1]], ['X', 'vec3f', [-1, 1]], ['Y', 'vec3f', [-1, 1]], ['Z', 'vec3f', [-1, 1]]], 3, 4 * ULP1, { file: APACHE }),
  // 1 − |p|² 在 |p| 接近 1 时抵消；取在半径 0.99 以内
  entry('disk_to_hemisphere', [['p', 'vec2f', [-0.7, 0.7]]], 3, 0, { file: APACHE }),
  // 取到 [0, 1] 外面一点，覆盖 saturate 与端点处 t == 0 的那一支
  entry('lookup_table_read_ggx_Eavg', [['x', 'f32', [-0.1, 1.1]]], 1, 0, { file: APACHE, wgsl: 'lookup_table_read', call: ([x]) => `lookup_table_read(${x}, TABLE_GGX_EAVG, 32)` }),
  entry('lookup_table_read_2D_ggx_E', [['x', 'f32', [-0.1, 1.1]], ['y', 'f32', [-0.1, 1.1]]], 1, 0, { file: APACHE, wgsl: 'lookup_table_read_2D', call: ([x, y]) => `lookup_table_read_2D(${x}, ${y}, TABLE_GGX_E, 32, 32)` }),
  // r·cos(phi)、r·sin(phi) 在 phi 接近 ±π/2 时 cos 接近 0；内建 cos 的误差是绝对误差，量级 1。polar_to_cartesian 改调 sincosf 之后
  // 【实测】两台显卡所需 abs 都是 0，abs 照旧留着
  entry('sample_uniform_disk', [['rand', 'vec2f', UNIT]], 2, 4 * ULP1),
  // 半向量分量是量级 1 的数经 to_global 相加，贴近 0 时靠 abs；中间经过两次归一化、一次 to_global 和显卡的 cos、sin，
  // 每步都带几个 ULP。【实测】所需 abs：内建 cos、sin 时 Apple 显卡 4.6e-7，NVIDIA 1.3e-6（它的 cos、sin 误差更大），改调 sincosf 之后
  // 4.1e-7 与 3.2e-7；取 32 个 ULP。
  // alpha 取整个范围，随机数离开圆盘边缘（理由同上）
  entry('microfacet_ggx_sample_vndf', [['wi', 'dir', [1e-3, 1]], ['alpha_x', 'f32', ALPHA], ['alpha_y', 'f32', ALPHA], ['rand', 'vec2f', RAND]], 3, 32 * ULP1),
  // 同 fresnel_f82：F_schlick 减去 B 项
  entry('microfacet_fresnel_f82', [['cos_theta_i', 'f32', UNIT], ['f0', 'vec3f', F0], ['b', 'vec3f', B]], 3, 4 * ULP1),
  entry('microfacet_ggx_preserve_energy', [['N', 'dir', NDIR], ['wi', 'dir', HEMI], ['alpha', 'f32', ALPHA], ['Fss', 'vec3f', UNIT]], { energy_scale: 1, darkening: 3 }),
  entry('bsdf_microfacet_setup_fresnel_f82_tint', [['N', 'dir', NDIR], ['wi', 'dir', HEMI], ['alpha', 'f32', ALPHA], ['f0', 'vec3f', F0], ['f82_tint', 'vec3f', UNIT]], { b: 3, energy_scale: 1, weight: 3 }, 0, { call: a => `bsdf_microfacet_setup_fresnel_f82_tint(${a.join(', ')}, true)` }),
  // 不做能量补偿（preserve_energy 为假）：energy_scale 与权重恒为 1，b 照算
  entry('bsdf_microfacet_setup_fresnel_f82_tint_plain', [['N', 'dir', NDIR], ['wi', 'dir', HEMI], ['alpha', 'f32', ALPHA], ['f0', 'vec3f', F0], ['f82_tint', 'vec3f', UNIT]], { b: 3, energy_scale: 1, weight: 3 }, 0, { wgsl: 'bsdf_microfacet_setup_fresnel_f82_tint', call: a => `bsdf_microfacet_setup_fresnel_f82_tint(${a.join(', ')}, false)` }),
  entry('bsdf_microfacet_eval_ggx', EVAL_IN(ALPHA_CLOSURE), EVAL_OUT),
  // 纯镜面：没有求值，恒返回 0
  entry('bsdf_microfacet_eval_ggx_singular', EVAL_IN(ALPHA_SINGULAR), EVAL_OUT, 0, { wgsl: 'bsdf_microfacet_eval_ggx', ref: 'bsdf_microfacet_eval_ggx' }),
  entry('bsdf_microfacet_ggx_eval', [...EVAL_IN(ALPHA_CLOSURE), ['energy_scale', 'f32', [1, 2]]], EVAL_OUT),
  // 金属的两项采样（这一项与下面的 bsdf_microfacet_ggx_sample）：判定用各分量共用的 abs（2e-5，求值也跟着方向共用）。
  // 按分量给的更严的 abs（diagAbs：求值的 abs 是 0，同金属求值那两项）只算读数、写进报告，不参与过与不过：求值是在采出来的方向上
  // 算的，方向在 abs 以内的差被低粗糙度的高光瓣放大，100 万组里各有十来组求值的相对差超过 1e-4。要不要把它升成判据另定
  entry('bsdf_microfacet_sample_ggx', [...SAMPLE_IN(ALPHA_CLOSURE), ['rand', 'vec2f', RAND]], SAMPLE_OUT, SAMPLE_ABS, { skip: GRAZING, skipMax: GRAZING_MAX, negatives: [F82_SAMPLE_ZERO], diagAbs: sampleAbs() }),
  // 纯镜面：半向量就是法线，概率密度与求值乘 1e6
  entry('bsdf_microfacet_sample_ggx_singular', [...SAMPLE_IN(ALPHA_SINGULAR), ['rand', 'vec2f', UNIT]], SAMPLE_OUT, 4 * ULP1, { wgsl: 'bsdf_microfacet_sample_ggx', ref: 'bsdf_microfacet_sample_ggx' }),
  entry('bsdf_microfacet_ggx_sample', [...SAMPLE_IN(ALPHA_CLOSURE), ['energy_scale', 'f32', [1, 2]], ['rand', 'vec2f', RAND]], SAMPLE_OUT, SAMPLE_ABS, { skip: GRAZING, skipMax: GRAZING_MAX, negatives: [F82_SAMPLE_ZERO], diagAbs: sampleAbs() }),
);

// 下面是矩形面光（只移矩形、无聚拢那一条路）与它用到的工具函数，来源都是 Apache-2.0 的文件。
// 面光几何要正交基和相对灯面的位置，各分量不能各自独立取，所以这些项用 gen(next) 逐组生成，按 inputs 的名字依次写入：
// 灯心 co 在 [-1, 1]³，灯面朝向是均匀随机旋转（Shoemake 四元数）给出的 axis_u、axis_v，dir = axis_u × axis_v，
// invarea = 1/(len_u·len_v)（宿主侧这样填是【推断】，内核只把它乘进 eval_fac）。着色点 P 按「离灯心的距离 t、看灯心的仰角」取：
// 仰角的正弦 e = |dot(P − co, dir)|/t，方位角均匀，正反两面各半（反面在灯背后）。全部用双精度算完再存成 float32。
//
// 逐组对拍只放在 float32 条件良好的区域：仰角正弦 e ≥ 0.1（看灯心的仰角约 5.7° 以上）。理由【实测】：e < 0.1 时
// 立体角 S 是四个量级 π/2 的 asin 相加抵消出来的小数，asin 的参数又贴着 ±1（导数无界），Cycles 原式在 float32 下本身就不准：
// 在本机 100 万组里，拿双精度照原式算真值，e < 0.1 的组 Cycles 一侧离真值的相对误差最大到 6.7e-2，显卡一侧 6.1e-2，
// 不合格组里两边谁离真值更近各占一半；e ≥ 0.1 的组两边离真值都在 4e-5 以内（诊断脚本没有入库）。
// e < 0.1 的「立体角」一支由 χ² 与辐照度裁判在掠射几何上从统计上覆盖；平面近似的掠射一支（e ≤ 1e-3）概率密度是闭式，
// 改在灯的局部坐标里单独对拍（见 _grazing 一项）。
const logU = (next, [lo, hi]) => lo * (hi / lo) ** next();
const linU = (next, [lo, hi]) => lo + (hi - lo) * next();
const add = (a, b, s = 1) => a.map((x, k) => x + s * b[k]);
const mul = (a, s) => a.map(x => x * s);
export const dot3 = (a, b) => a.reduce((s, x, k) => s + x * b[k], 0);
export const crs = ([ax, ay, az], [bx, by, bz]) => [ay * bz - az * by, az * bx - ax * bz, ax * by - ay * bx];
function rotation(next) {
  const u1 = next(), a = 2 * Math.PI * next(), b = 2 * Math.PI * next();
  const [x, y, z, w] = [Math.sqrt(1 - u1) * Math.sin(a), Math.sqrt(1 - u1) * Math.cos(a), Math.sqrt(u1) * Math.sin(b), Math.sqrt(u1) * Math.cos(b)];
  return [[1 - 2 * (y * y + z * z), 2 * (x * y + z * w), 2 * (x * z - y * w)], [2 * (x * y - z * w), 1 - 2 * (x * x + z * z), 2 * (y * z + x * w)]];
}
/** len：两边长的对数范围（给了 aspect 时 len_v = len_u 乘上 [1/aspect, aspect] 里对数均匀的比）；dist：t 的对数范围（以较长边为单位）；elev：e 的范围（第三项 'log' 时对数均匀）；
 *  local：灯放在原点、轴对齐（axis_u = x 轴，axis_v = y 轴），灯面坐标的点积与叉积没有舍入；front：只取正面 */
function lightGeom(next, { len, aspect, dist, elev, local = false, front = false }) {
  const [axis_u, axis_v] = local ? [[1, 0, 0], [0, 1, 0]] : rotation(next), dir = crs(axis_u, axis_v);
  const co = local ? [0, 0, 0] : [linU(next, [-1, 1]), linU(next, [-1, 1]), linU(next, [-1, 1])];
  const len_u = logU(next, len), len_v = aspect ? len_u * logU(next, [1 / aspect, aspect]) : logU(next, len);
  const t = logU(next, dist) * Math.max(len_u, len_v), e = (elev[2] ? logU : linU)(next, elev), phi = 2 * Math.PI * next();
  const side = front || next() < 0.5 ? 1 : -1, r = Math.sqrt(1 - e * e);
  const P = add(co, add(add(mul(axis_u, r * Math.cos(phi)), mul(axis_v, r * Math.sin(phi))), mul(dir, side * e)), t);
  return { P, co, light_p: co, axis_u, len_u, axis_v, len_v, dir, invarea: 1 / (len_u * len_v), rand: [next(), next()] };
}
/** 灯面上一点（a、b 以半边长为单位）与从 P 指向它的方向、距离 */
function towards(next, g, ab) {
  const target = add(add(g.co, g.axis_u, linU(next, ab) * g.len_u / 2), g.axis_v, linU(next, ab) * g.len_v / 2);
  const d = add(target, g.P, -1), t = Math.hypot(...d);
  return { ray_P: g.P, ray_D: mul(d, 1 / t), t };
}

/** 报告用：在双精度里按 Cycles 的条件判 area_light_rect_sample 返回概率密度走哪一支（kernel/light/area.h:89）。
 *  只用来统计各分支的比例，不参与比对 */
function rectBranch(P, co, u, lu, v, lv) {
  const d = add(co, P, -1), z0 = -Math.abs(dot3(d, crs(u, v))), xc = dot3(d, u), yc = dot3(d, v);
  const nz = [-(yc - lv / 2), xc + lu / 2, yc + lv / 2, -(xc - lu / 2)].map(c => c / Math.hypot(c, z0));
  const S = -[0, 1, 2, 3].reduce((s, k) => s + Math.asin(-nz[k] * nz[(k + 1) % 4]), 0);
  // 两个条件都成立时 Cycles 走的是同一支，报告里按掠射计
  if (Math.min(...nz.map(c => c * c)) > 0.99999) return '平面近似（掠射）';
  if (S < 1e-5) return '平面近似（立体角小于 1e-5）';
  return S > 1 ? '立体角（大于 1 sr）' : '立体角';
}
const at = (inp, k, n = 3) => [...inp.subarray(k, k + n)];

const LIGHT_IN = [['co', 'vec3f'], ['axis_u', 'vec3f'], ['len_u', 'f32'], ['axis_v', 'vec3f'], ['len_v', 'f32'], ['dir', 'vec3f'], ['invarea', 'f32']];
const RECT_IN = [['P', 'vec3f'], ['light_p', 'vec3f'], ['axis_u', 'vec3f'], ['len_u', 'f32'], ['axis_v', 'vec3f'], ['len_v', 'f32'], ['rand', 'vec2f']];
const light = (name, inputs, out, abs, more) => entry(name, inputs, out, abs, { file: LIGHT, ...more });
const rectBranchOf = i => rectBranch(at(i, 0), at(i, 3), at(i, 6), i[9], at(i, 10), i[13]);
// 场景（dist 以较长边为单位）。MAIN：离灯心 0.02 到 20 倍边长，近处的大灯立体角接近 2π，远处的灯立体角到 1e-6 以下；
// WELL：离开不超过 1 倍边长、长宽比不超过 3、仰角正弦 0.3 以上，立体角都在 0.1 sr 以上；TINY：边长 1e-4 到 3e-3、离开 1000 到
// 1 万倍边长，立体角不到 1e-6，稳走平面近似；GRAZE 见 grazingGeom
const MAIN = { len: [0.05, 5], dist: [0.02, 20], elev: [0.1, 1] };
const WELL = { len: [0.1, 5], aspect: 3, dist: [0.1, 1], elev: [0.3, 1] };
const RAY = { len: [0.3, 5], aspect: 3, dist: [0.1, 3], elev: [0.1, 1] };
const TINY = { len: [1e-4, 3e-3], dist: [1e3, 1e4], elev: [0.1, 1] };
const FAR = { len: [0.05, 5], aspect: 3, dist: [2, 15], elev: [0.1, 1] };
const NEAR = { len: [0.1, 5], aspect: 3, dist: [0.02, 0.1], elev: [0.5, 1] };
/** 报告用：双精度里 Van Oosterom–Strackee 两个三角形的分母有没有不大于 0 的（那个三角形的立体角不小于 π，被测一侧退回原式） */
function vosGuarded(P, co, u, lu, v, lv) {
  const d = add(co, P, -1), z0 = -Math.abs(dot3(d, crs(u, v))), xc = dot3(d, u), yc = dot3(d, v);
  const [x0, x1, y0, y1] = [xc - lu / 2, xc + lu / 2, yc - lv / 2, yc + lv / 2];
  const a = [x0, y0, z0], b = [x1, y0, z0], c = [x1, y1, z0], e = [x0, y1, z0], r = q => Math.hypot(...q);
  const m = (p, q, w) => r(p) * r(q) * r(w) + dot3(p, q) * r(w) + dot3(p, w) * r(q) + dot3(q, w) * r(p);
  return !(m(a, b, c) > 0 && m(a, c, e) > 0);
}
/** 掠射：灯在原点、轴对齐，着色点在灯所在平面外 1e-7 到 1e-3 倍「到最近的边所在直线的距离」，横向在矩形外 0.1 到 4 倍边长。
 *  四个 nz² 都大于 1 − 1e-6，稳走掠射的平面近似（阈值 0.99999）；灯心坐标为 0，dir = light_p − P 与 z0 都没有舍入 */
function grazingGeom(next) {
  const g = lightGeom(next, { len: [0.1, 2], dist: [1, 1], elev: [0.5, 0.5], local: true });
  const ax = g.len_u * (0.5 + logU(next, [0.1, 4])), ay = g.len_v * (0.5 + logU(next, [0.1, 4]));
  const c = Math.min(ax - g.len_u / 2, ay - g.len_v / 2);
  g.P = [next() < 0.5 ? -ax : ax, next() < 0.5 ? -ay : ay, (next() < 0.5 ? -1 : 1) * c * logU(next, [1e-7, 1e-3])];
  return g;
}
// 采样点与方向只在 WELL 里逐组比：立体角小时 au = rand.x·S + g2 + g3 里 rand.x·S 掉到 g2 + g3 的 ULP 以下，采样点基本由舍入决定
// （小灯上仍落在矩形内，Cycles 本机一侧同样如此）；随机数贴近 0、1 时采样点贴着矩形的边，xu、yv 的式子（area.h:74、82）
// 在那里斜率无界。【实测】MAIN 里不论立体角大小，都有超过 1e-6 倍坐标尺度的点差，立体角 1e-4 sr 一档有约 30% 的组超过。
// 这一部分由 χ²、矩形内检查与辐照度裁判覆盖
const RAND_WELL = [1e-2, 1 - 1e-2];
// WELL 里采样点（世界坐标，量级到 7）与方向的分量：采样映射在矩形边附近斜率大，显卡 cos、sin 约 2e-7 的绝对误差被放大，
// 方向 D = (Q − P)/t 还要再乘 1/t（t ≥ 0.01）。【实测】所需 abs 最大 1.1e-5（方向分量），取 2.4e-5
const ABS_SAMPLE = 2.4e-5;
// 球面矩形采样在 au = rand.x·S + g2 + g3 恰为 0 时有一个间断：真值是 xu = 0（着色点在灯面上的垂足），但 Cycles 的
// safe_divide 在除数为 0 时给 0，于是 fu = 0、cu 被夹到 1、采样点被甩到灯的边上（area.h:67-73）。au 在 float32 里的
// 分辨率约 1e-7，两边只要差一个最小浮点间隔（比如一边把乘加合成了一条指令），就会一边踩中一边没踩中。【实测】NVIDIA 上
// 100 万组里踩中 1 组（au 的双精度真值 1.5e-7），Cycles 本机一侧对输入做微扰则不踩。这是公式自己的间断，照原式移植、不逐组比。
/** 在双精度里照 Cycles 的式子（area.h:39-86）算采样点在灯面坐标里的 xu（相对着色点的垂足），只用输入。au = rand.x·S + g2 + g3
 *  贴近 0 时真值连续地趋于 0（没有 safe_divide 的间断），直接按夹到 [x0, x1] 后的 0 返回 */
function rectSampleXu(P, co, u, lu, v, lv, rx) {
  const d = add(co, P, -1), z0 = -Math.abs(dot3(d, crs(u, v))), xc = dot3(d, u), yc = dot3(d, v);
  const [x0, x1, y0, y1] = [xc - lu / 2, xc + lu / 2, yc - lv / 2, yc + lv / 2];
  const nz = [-y0, x1, y1, -x0].map(c => c / Math.hypot(c, z0));
  const g = [0, 1, 2, 3].map(k => Math.asin(Math.min(Math.max(-nz[k] * nz[(k + 1) % 4], -1), 1)));
  const au = -rx * (g[0] + g[1] + g[2] + g[3]) + g[2] + g[3];
  if (Math.abs(au) < 1e-6) return Math.min(Math.max(0, x0), x1);
  const fu = (Math.cos(au) * nz[0] + nz[2]) / Math.sin(au), cu = Math.min(Math.max((fu < 0 ? -1 : 1) / Math.hypot(fu, nz[0]), -1), 1);
  return Math.min(Math.max(-(cu * z0) / Math.max(Math.sqrt(1 - cu * cu), 1e-7), x0), x1);
}
// 按输入判「采样点贴着垂足」：双精度里的 xu 离垂足不到 1e-5 个边长。单精度里踩中间断要 au 在一两个最小浮点间隔以内，对应的 xu 在
// 1e-6 个边长以下，留 10 倍余量。只看输入，被测与标准答案的输出都不参与（被测算错成贴着垂足也照比）
const nearPole = (P, co, u, lu, v, lv, rx) => Math.abs(rectSampleXu(P, co, u, lu, v, lv, rx)) < 1e-5 * lu;
// 负对照：采样点全投到垂足线上（去掉 xu·x 一项，dot(out_p − P, axis_u) 恒为 0）
const RECT_AT_FOOT = { from: 'out_p = P + xu * x + yv * y + z0 * z;', to: 'out_p = P + yv * y + z0 * z;', why: '采样点全投到垂足线上' };
// 垂足附近不比的组的比例上限。【实测】2026-12-02 苹果 M5 Pro、100 万组：两项在 0.0040% 以内
const POLE_MAX = 2e-4;
// 立体角 S = −(g0 + g1 + g2 + g3) 是四个量级到 π/2 的 asin 相加抵消（area.h:53-57）。概率密度 1/S 的比对改在 S 上做，
// abs 给在 S 上：【实测】MAIN 里超出 1e-4·S 的差最大 2.1e-6，取 48 个 π/2 处的 ULP（约 5.7e-6）
const ABS_S = 48 * 2 ** -23;
// safe_asinf 分段平均偏差的段与门槛（末位）。【实测】苹果显卡、100 万组、种子 1，小段平均的绝对值最大者：
//   写法             [1e-6, 0.5)   [0.5, 0.9)   [0.9, 1)
//   级数加半角（现用）  0.007        −0.364        0.100
//   内建 asin         1.500         0.709        0.590
//   atan2             −1.000        0.484        0.395
//   去掉低位那一步 fma   0.007         0.720         0.376
// |x| < 0.5 是面光远场立体角四个 asin 的主要输入，门槛 0.05；0.5 到 0.9 现用的写法也偏 0.36（π/2 的低位在 fma 的舍入里丢了），
// 门槛 0.5；0.9 以上门槛 0.2。内建 asin 在第一段超出门槛 30 倍，去掉低位那一步 fma 在后两段超出（fncheck.test.mjs 的两项负对照）
const ASINF_BIAS = [{ lo: 1e-6, hi: 0.5, bins: 12, max: 0.05 }, { lo: 0.5, hi: 0.9, bins: 4, max: 0.5 }, { lo: 0.9, hi: 1, bins: 2, max: 0.2 }];
// sincosf 分段平均偏差的段与门槛（末位）。【实测】苹果显卡、100 万组、种子 1，小段平均的绝对值最大者（sin / cos）：
//   写法                         [1e-6, 0.5)      [0.5, 1.5)       [1.5, π)
//   两段约简、修正量并进最后一步（现用） −0.034 / −0.001   0.030 / −0.033   −0.030 / −0.016
//   低位先并进约简结果               −0.034 / −0.002   0.099 / 0.166    0.115 / 0.248
//   内建 sin、cos                   −0.399 / 0.688    0.202 / −0.216   0.153 / 0.139
// 三段门槛都取 0.1：现用的写法有 3 倍余量，内建的三段都超出（fncheck.test.mjs 的负对照）
const SINCOS_BIAS = [{ lo: 1e-6, hi: 0.5, bins: 12, max: 0.1 }, { lo: 0.5, hi: 1.5, bins: 4, max: 0.1 }, { lo: 1.5, hi: Math.PI, bins: 4, max: 0.1 }];
FUNCTIONS.push(
  // asin 在 ±1 附近导数无界，取在 clamp 两侧各外延 0.2，覆盖截断那一支。被测一侧不是内建 asin，是 util.wgsl 里自己写的级数
  // （内建 asin 的误差随位置光滑变化，理由见那里）；【实测】苹果显卡上对 C 库 asinf 最大 3.4e-7 相对误差
  entry('safe_asinf', [['a', 'f32', [-1.2, 1.2]]], 1, 0, { file: APACHE }),
  // 同一个函数对 C 库 asinf 的分段平均偏差（以末位计；Cycles 在处理器上的 safe_asinf 就是 asinf）。逐组比查不出：内建 asin 每组都在
  // 1e-4 相对误差以内，但偏差随输入位置光滑变化、一段里同号，矩形面光立体角的四个 asin 相加抵消时整片同号地偏（util.wgsl 那里的说明）。
  // 只取正数（safe_asinf 经 copysignf 对称），[1e-6, 1) 上按对数均匀取；每段按对数等分成小段求平均，小段平均的绝对值最大者不超过门槛。
  // 门槛照实测定（苹果显卡，100 万组）：ASINF_BIAS 处的注释
  entry('safe_asinf_ulp_bias', [['a', 'f32', [1e-6, 1, 'log']]], 1, 0, { file: APACHE, wgsl: 'safe_asinf', ref: 'safe_asinf', ulpBias: ASINF_BIAS }),
  // 矩形面光采样映射的 cos(au)、sin(au)（area.h:67）：被测一侧是 util.wgsl 里自己写的 sincosf，不是内建（理由见那里）。au 在 (−π, π)，
  // 两边各外延到 3.5。【实测】苹果显卡上对 C 库 sinf、cosf 最大 1.2e-7 相对误差（一个末位）
  entry('sincosf', [['x', 'f32', [-3.5, 3.5]]], 2, 0, { file: APACHE }),
  // 同一个函数分别对 C 库 sinf、cosf 的分段平均偏差（以末位计），查法同 safe_asinf_ulp_bias。只取正数（sincosf 严格对称），
  // [1e-6, π) 上按对数均匀取，小的 au 对应采样点贴着垂足（fu 的分母 sin(au) 很小）。门槛照实测定：SINCOS_BIAS 处的注释
  entry('sinf_ulp_bias', [['x', 'f32', [1e-6, Math.PI, 'log']]], 1, 0, { file: APACHE, wgsl: 'sincosf', ref: 'sinf', call: a => `sincosf(${a[0]}).x`, ulpBias: SINCOS_BIAS }),
  entry('cosf_ulp_bias', [['x', 'f32', [1e-6, Math.PI, 'log']]], 1, 0, { file: APACHE, wgsl: 'sincosf', ref: 'cosf', call: a => `sincosf(${a[0]}).y`, ulpBias: SINCOS_BIAS }),
  // 概率密度在 WELL 里直接比，abs 只为采样点。判定用各分量共用的 abs；只给采样点的那一份（diagAbs）只作读数
  light('area_light_rect_sample', RECT_IN, { pdf: 1, P: 3 }, ABS_SAMPLE, {
    diagAbs: absFor({ pdf: 1, P: 3 }, { P: ABS_SAMPLE }),
    gen: next => ({ ...lightGeom(next, WELL), rand: [linU(next, RAND_WELL), linU(next, RAND_WELL)] }), branch: rectBranchOf,
    call: a => `area_light_rect_sample(${a.join(', ')}, true)`,
    skip: (ref, test, i) => nearPole(at(i, 0), at(i, 3), at(i, 6), i[9], at(i, 10), i[13], i[14]),
    skipMax: POLE_MAX, negatives: [RECT_AT_FOOT],
  }),
  // 立体角：MAIN 的全部几何（近、远、大、小，含两边在 1e-5 阈值两侧各走一支的组），比 1/pdf
  light('area_light_rect_sample_solid_angle', RECT_IN, 1, ABS_S, {
    wgsl: 'area_light_rect_sample', gen: next => lightGeom(next, MAIN), branch: rectBranchOf,
    call: a => `1.0 / area_light_rect_sample(${a.join(', ')}, false).pdf`,
  }),
  // 平面近似的两支（area.h:89-100）：概率密度是闭式 −t³/(z0·len_u·len_v)，直接比
  light('area_light_rect_sample_tiny', RECT_IN, 1, 0, {
    wgsl: 'area_light_rect_sample', ref: 'area_light_rect_sample_pdf', gen: next => lightGeom(next, TINY), branch: rectBranchOf,
    call: a => `area_light_rect_sample(${a.join(', ')}, false).pdf`,
  }),
  light('area_light_rect_sample_grazing', RECT_IN, 1, 0, {
    wgsl: 'area_light_rect_sample', ref: 'area_light_rect_sample_pdf', gen: grazingGeom, branch: rectBranchOf,
    call: a => `area_light_rect_sample(${a.join(', ')}, false).pdf`,
  }),
  // 做概率密度的 S 在远场（S 不小于 5e-5，四个角两两夹角小于 90°）换成了 Van Oosterom–Strackee 的两个三角形（area_light.wgsl 的 rect_solid_angle_pdf_S，
  // 对 Cycles 原式的有意偏离）。理由：原式的 S 是四个量级到 π/2 的 asin 相加抵消出来的，远场只剩几个末位；Cycles 在处理器上
  // 舍入近乎随机，像素抖动平均得掉，显卡上舍入随位置光滑变化，平均不掉（第 4 级低粗糙度高光的暗区出 ±7e-5 的弧纹【实测】）。
  // 上面立体角一项照旧对单精度的 Cycles 比（abs 兜住原式自己的抵消误差）；下面两项分别守远场与近场：
  //   _far   离灯 2 到 15 倍较长边（立体角 1.5e-4 到 0.3 sr，都在 5e-5 以上）：比双精度里照 Cycles 原式算的真值（标准答案程序的
  //          area_light_rect_solid_angle_f64），rel 1e-4、abs 0。单精度的原式做不到：S 低于 5e-5 照旧用原式的那一段，相对真值差到
  //          1e-2【实测：范围放到 30 倍边长时 100 万组里 92 组超出】
  //   _near  离灯心 0.02 到 0.1 倍较长边、仰角正弦 0.5 以上（离灯面不到 0.1 倍边长，又不贴到掠射那一支的阈值上）：两个三角形之一
  //          的立体角大于 π（分母不大于 0），或者四个角两两的夹角有大于 90° 的（近场），被测一侧退回原式的 S。守卫与远场的判断
  //          漏掉时这里的 S 会算成 1e-28 这类数，或者差到 1e-4 以上（分母相消）；比单精度的 Cycles，abs 同上
  light('area_light_rect_sample_far', RECT_IN, 1, 0, {
    wgsl: 'area_light_rect_sample', ref: 'area_light_rect_solid_angle_f64', gen: next => lightGeom(next, FAR), branch: rectBranchOf,
    call: a => `1.0 / area_light_rect_sample(${a.join(', ')}, false).pdf`,
  }),
  light('area_light_rect_sample_near', RECT_IN, 1, ABS_S, {
    wgsl: 'area_light_rect_sample', ref: 'area_light_rect_sample_solid_angle', gen: next => lightGeom(next, NEAR),
    branch: i => (vosGuarded(at(i, 0), at(i, 3), at(i, 6), i[9], at(i, 10), i[13]) ? '有一个三角形大于 π' : '两个三角形都小于 π'),
    call: a => `1.0 / area_light_rect_sample(${a.join(', ')}, false).pdf`,
  }),
  // 正反两面各半；abs 只为采样点与方向。判定用各分量共用的 abs；只给采样点与方向的那一份（diagAbs）只作读数
  light('area_light_sample', [['rand', 'vec2f'], ['P', 'vec3f'], ...LIGHT_IN], { ok: 1, P: 3, D: 3, t: 1, pdf: 1, eval_fac: 1 }, ABS_SAMPLE, {
    diagAbs: absFor({ ok: 1, P: 3, D: 3, t: 1, pdf: 1, eval_fac: 1 }, { P: ABS_SAMPLE, D: ABS_SAMPLE }),
    gen: next => ({ ...lightGeom(next, WELL), rand: [linU(next, RAND_WELL), linU(next, RAND_WELL)] }),
    branch: i => (dot3(add(at(i, 5), at(i, 2), -1), at(i, 16)) > 0 ? '灯背面' : rectBranch(at(i, 2), at(i, 5), at(i, 8), i[11], at(i, 12), i[15])),
    // 灯背面（ok 为假）的组输出全零，照常比；正面的组按输入看是不是在间断上（同上一项）
    skip: (ref, test, i) => dot3(add(at(i, 5), at(i, 2), -1), at(i, 16)) <= 0 && nearPole(at(i, 2), at(i, 5), at(i, 8), i[11], at(i, 12), i[15], i[0]),
    skipMax: POLE_MAX, negatives: [RECT_AT_FOOT],
  }),
  // 射线打中灯面的那一侧：方向指向灯面上的一点，t 是到那一点的距离
  light('area_light_eval_from_intersection', [['ray_P', 'vec3f'], ['ray_D', 'vec3f'], ['t', 'f32'], ...LIGHT_IN], { eval_fac: 1, pdf: 1 }, 0, {
    gen: next => { const g = lightGeom(next, { ...WELL, front: true }); return { ...g, ...towards(next, g, [-1, 1]) }; },
    branch: i => rectBranch(at(i, 0), at(i, 7), at(i, 10), i[13], at(i, 14), i[17]),
  }),
  // 方向指向灯面外扩 1.5 倍的范围（有中有不中），tmax 取到交点距离的 0.5 到 2 倍（有被 tmax 截掉的），正反两面都有
  light('area_light_intersect', [['ray_P', 'vec3f'], ['ray_D', 'vec3f'], ['tmin', 'f32'], ['tmax', 'f32'], ...LIGHT_IN], { hit: 1, t: 1 }, 0, {
    gen: next => { const g = lightGeom(next, RAY), r = towards(next, g, [-1.5, 1.5]); return { ...g, ...r, tmin: 0, tmax: r.t * linU(next, [0.5, 2]) }; },
  }),
  // 交点 hit = P + t·D 的分量是量级到 16 的数（离开到 3 倍边长，边长到 5）相加抵消，u、v 再由 hit − quad_P 乘上 inv_quad（到 1/0.3）；
  // abs 给 8 个 ULP(16)
  entry('ray_quad_intersect', [['ray_P', 'vec3f'], ['ray_D', 'vec3f'], ['ray_tmin', 'f32'], ['ray_tmax', 'f32'], ['quad_P', 'vec3f'], ['inv_quad_u', 'vec3f'], ['inv_quad_v', 'vec3f'], ['quad_n', 'vec3f']], { hit: 1, P: 3, t: 1, u: 1, v: 1 }, 8 * 16 * ULP1, {
    file: APACHE, call: a => `ray_quad_intersect(${a.join(', ')}, false)`,
    gen: next => {
      const g = lightGeom(next, RAY), r = towards(next, g, [-1.5, 1.5]);
      return { ...r, ray_tmin: 0, ray_tmax: r.t * linU(next, [0.5, 2]), quad_P: g.co, inv_quad_u: mul(g.axis_u, 1 / g.len_u), inv_quad_v: mul(g.axis_v, 1 / g.len_v), quad_n: g.dir };
    },
  }),
);

// 下面是成像一路：像素滤波（宿主一侧照 scene/film.cpp 建表，内核拿一个随机数查表）与贡献的夹取（kernel/film/light_passes.h）。
// 滤波函数与建表在宿主一侧：被测的是 Rust（path/src/pixel_filter.rs，经 core-render fncheck-host 逐组算），登记 host: true；
// 查表与夹取在内核里：被测的是 WGSL（shaders/imaging.wgsl），在显卡上算。
// 查表的三项用的是 Cycles 自己建的三张表（FILTER_TABLES，次序与 cycles/ref_imaging.h 的 filter_tables_fixed 相同）：
// 外壳先让标准答案程序按这三组参数建表，经存储缓冲给 imaging.wgsl 要的 filter_table_value(i)（gpu.mjs 的 LUT_PRELUDE），只比查表本身；
// 建表对不对由 filter_table 一项逐项比。
const IMAGING = 'shaders/imaging.wgsl';
const PIXEL_FILTER = 'path/src/pixel_filter.rs';
/** 查表比对用的三张表：[种类（scene/film.h 的 FilterType：0 盒式、1 高斯、2 Blackman-Harris）, 宽度] */
export const FILTER_TABLES = [[0, 2.0], [1, 1.5], [2, 1.5]];
export const FILTER_TABLE_SIZE = 1024;
const hostFn = (name, inputs, out, abs = 0, more = {}) => entry(name, inputs, out, abs, { file: PIXEL_FILTER, host: true, ...more });
// 法线的存储精度（宿主一侧：path/src/packed_normal.rs，照 util/types_normal.h）。编码收单位向量（整个球面；另有一成取在坐标轴、
// 坐标面附近，八面体的折边与顶点上）；解码收码的两半（0 到 65535 的整数），call 只写明两半怎么拼成 Rust 函数收的码
// （fncheck-host 按标识分发，见 path/src/main.rs）。rel 取 0：码与分量要逐位相同
const NORMAL_PACK = 'path/src/packed_normal.rs';
const codeIn = next => ({ dx: Math.floor(next() * 65536), dy: Math.floor(next() * 65536) });
function packDir(next) {
  const z = 2 * next() - 1, phi = 2 * Math.PI * next(), r = Math.sqrt(1 - z * z);
  const v = [r * Math.cos(phi), r * Math.sin(phi), z];
  if (next() < 0.1) { const k = Math.floor(next() * 3); v[k] = (next() < 0.5 ? -1 : 1) * 1e-7 * next(); const l = Math.hypot(...v); return { n: v.map(x => x / l) }; }
  return { n: v };
}
// 快门里变焦：fovY 先取 a（0.01 到 3 弧度，约 0.6° 到 172°），b 在 a 的 1/4 到 4 倍里对数均匀取（也落在 0.01 到 3 里）。相邻两帧之间的
// 变焦远小于 4 倍；差得更多时插值的结果远小于两端，Cycles 那一侧 float32 的插值相减抵消，读数里是它自己的舍入。
// s 取 2^-23 的整数倍：快门后半段的时刻 1/2 + s/2 在 float32 里不舍入，两支插值用的位置都正好是 s
function zoomIn(next) {
  const fov_a = linU(next, [0.01, 3]);
  return { fov_a, fov_b: logU(next, [Math.max(0.01, fov_a / 4), Math.min(3, fov_a * 4)]), s: Math.floor(next() * 2 ** 23) / 2 ** 23 };
}
// 滤波函数只在建表用到的定义域上比：自变量 v 在 [0, 宽度/2]，宽度是建表时放大过的（高斯乘 3、Blackman-Harris 乘 2），
// 界面上的宽度 0.01 到 10 像素，所以放大后取到 0.01 到 30
const WIDTH = [0.01, 30];
const filterIn = next => { const width = logU(next, WIDTH); return { v: width / 2 * next(), width }; };
// Blackman-Harris 在 v = 宽度/2 处是四个 O(1) 的系数加减抵消到 6e-5，量级 1 上 4 个 ULP
const BH_ABS = 4 * ULP1;
// 建表：种类三选一，界面上的宽度 0.01 到 10 像素对数均匀。表里的数是 0.5·(1 ± y)，y 贴近 1 时相减抵消；y 由约一千项的累加和
// 反查出来，两边滤波函数差的一个 ULP 会在累加里放大。表值的量级到 0.5 + 支撑半宽（高斯宽 10 时 15.5），abs 按这个量级给
// 【实测】所需 abs 见测试输出，在这个 abs 的一半以内
const TABLE_ABS = 64 * 16 * ULP1;
// 查表：自变量取到 [0, 1] 外面一点，覆盖 saturate 与 t == 0 的那一支；表值到 2.75（高斯宽 1.5 的支撑半宽 2.25 加 0.5），
// 插值 (1 − t)·d0 + t·d1 在过 0 处相减抵消，abs 给量级 4 上 4 个 ULP
const READ_ABS = 4 * 4 * ULP1;
const read = (name, k) => entry(`filter_table_read_${name}`, [['x', 'f32', [-0.1, 1.1]]], 1, READ_ABS, { file: IMAGING, wgsl: 'filter_table_read', filterTables: true, call: ([x]) => `filter_table_read(${x}, ${k * FILTER_TABLE_SIZE})` });
// 夹取：贡献的三个分量正负都有、对数均匀取在 1e-3 到 1e3，各有 5% 是 0、+∞、−∞、非数（照 ensure_finite 清成 0）；bounce 取 −1 到 2
// （相机射线上的发光是 −1）；两个上限对数均匀取在 1e-2 到 1e4，各有 20% 是 FLT_MAX（不夹）
const SPECIAL = [0, Infinity, -Infinity, NaN];
function clampIn(next) {
  const comp = () => { const r = next(); return r < 0.2 ? SPECIAL[Math.floor(r / 0.05)] : (next() < 0.5 ? -1 : 1) * logU(next, [1e-3, 1e3]); };
  const limit = () => (next() < 0.2 ? 3.4028234663852886e38 : logU(next, [1e-2, 1e4]));
  return { L: [comp(), comp(), comp()], bounce: Math.floor(next() * 4) - 1, sample_clamp_direct: limit(), sample_clamp_indirect: limit() };
}
FUNCTIONS.push(
  hostFn('packed_normal_encode', [['n', 'vec3f']], 2, 0, { file: NORMAL_PACK, wgsl: 'encode', gen: packDir, rel: 0 }),
  // 标量版最后一步是 normalize：Cycles 开 SSE 的构建（x86-64 上 SSE4.2 是它的最低要求，util/optimization.h）里是
  // _mm_div_ps(a, sqrt(dot))，真除；标准答案程序不开 SSE（cycles/shim/util/optimization.h），走标量的 a / len(a)，而 float3 除以标量
  // 在那一支是乘倒数（util/math_float3.h:93-101）。宿主一侧照开 SSE 的构建写真除，两边差一个末位：abs 给 2 个 [1, 2) 的 ULP。
  // 【实测】100 万组里 55% 的组差一个末位，最大 6e-8
  hostFn('packed_normal_decode', [['dx', 'f32'], ['dy', 'f32']], 3, 2 * ULP1, { file: NORMAL_PACK, wgsl: 'decode', gen: codeIn, rel: 0, call: ([dx, dy]) => `decode(${dx} | ${dy} << 16)` }),
  hostFn('packed_normal_decode_simd', [['dx', 'f32'], ['dy', 'f32']], 3, 0, { file: NORMAL_PACK, wgsl: 'decode_simd', gen: codeIn, rel: 0, call: ([dx, dy]) => `decode_simd(${dx} | ${dy} << 16)` }),
  // 相机在快门里变焦（path/src/pack.rs，颜色样本的快门与 motion 层都用它）：相邻两个关键时刻的 fovY 与之间的位置 s 进，那一刻半视角的
  // 正切出。标准答案调 Cycles 的透视运动（kernel/camera/camera.h 的 camera_sample_perspective），快门前半段、后半段两支各出一个
  // （cycles/ref_imaging.h），被测一侧两个都是同一个数。输入见 zoomIn
  hostFn('half_tan_between', [['fov_a', 'f32'], ['fov_b', 'f32'], ['s', 'f32']], 2, 0, { file: 'path/src/pack.rs', gen: zoomIn }),
  hostFn('filter_func_box', [['v', 'f32'], ['width', 'f32']], 1, 0, { gen: filterIn }),
  hostFn('filter_func_gaussian', [['v', 'f32'], ['width', 'f32']], 1, 0, { gen: filterIn }),
  hostFn('filter_func_blackman_harris', [['v', 'f32'], ['width', 'f32']], 1, BH_ABS, { gen: filterIn }),
  // 建表，三种各一项。一组是一整张表（1024 个数），各取 1000 组：100 万组要写 4 GB
  ...['box', 'gaussian', 'blackman_harris'].map((kind, type) => hostFn(`filter_table_${kind}`, [['type', 'f32'], ['width', 'f32']], FILTER_TABLE_SIZE, TABLE_ABS, {
    wgsl: 'filter_table', ref: 'filter_table', n: 1000, gen: next => ({ type, width: logU(next, [0.01, 10]) }),
  })),
  read('box', 0),
  read('gaussian', 1),
  read('blackman_harris', 2),
  entry('film_clamp_light', [['L', 'vec3f'], ['bounce', 'f32'], ['sample_clamp_direct', 'f32'], ['sample_clamp_indirect', 'f32']], 3, 0, {
    file: IMAGING, gen: clampIn, call: ([L, b, d, i]) => `film_clamp_light(${L}, i32(${b}), ${d}, ${i})`,
    branch: i => (Number.isFinite(i[0]) && Number.isFinite(i[1]) && Number.isFinite(i[2]) ? (i[3] > 0 ? '间接' : '直接') : '有非有限分量'),
  }),
);
// 自适应采样（shaders/adaptive.wgsl，内核在 path/shaders/film.wgsl 调）：样本分类、像素的误差、两趟扩张，标准答案调 Cycles 的真函数
// （kernel/sample/pattern.h、kernel/film/adaptive_sampling.h，见 cycles/ref_imaging.h）。
// 样本分类：样本号是整数，取到 2^24（float32 能精确表示的整数），rel 取 0；两边都把 A 类记 2、B 类记 1（不记 0：标准是 0 的组算不出相对误差）
// 误差：真函数只交出收不收敛，标准答案一侧对阈值二分出它算的误差（ref_imaging.h 的 adaptive_error）。I 是全部样本颜色的累加和、A 是 A 类
// 累加和的 2 倍、sample 是样本数：样本数对数均匀取在 1 到 65536；每个通道的均值对数均匀取在 1e-4 到 1e2（归一项开方与不开方两支都有），
// A 对 I 的相对差对数均匀取在 1e-6 到 1、正负各半。三个绝对值之和没有相减抵消（I − A 两边都是正确舍入的同一个数），rel 照常
// 扩张：一行（一列）16 个像素的收敛标记各取 0 或 1，每行的「还要采」的比例取 5%、20%、50%、80% 之一；被测是同一个逐像素的函数排成一行
const ADAPTIVE = 'shaders/adaptive.wgsl';
function adaptiveErrorIn(next) {
  const sample = Math.max(1, Math.round(logU(next, [1, 65536])));
  const I = [0, 1, 2].map(() => logU(next, [1e-4, 1e2]) * sample);
  const A = I.map(x => x * (1 + (next() < 0.5 ? -1 : 1) * logU(next, [1e-6, 1])));
  return { I, A, sample };
}
function adaptiveRowIn(next) {
  const p = [0.05, 0.2, 0.5, 0.8][Math.floor(next() * 4)];
  const flag = () => (next() < p ? 0 : 1);
  return { a: [flag(), flag(), flag(), flag()], b: [flag(), flag(), flag(), flag()], c: [flag(), flag(), flag(), flag()], d: [flag(), flag(), flag(), flag()] };
}
const ROW = [['a', 'vec4f'], ['b', 'vec4f'], ['c', 'vec4f'], ['d', 'vec4f']];
FUNCTIONS.push(
  entry('sample_is_class_A', [['sample', 'f32']], 1, 0, { file: ADAPTIVE, rel: 0, gen: next => ({ sample: Math.floor(next() * 2 ** 24) }), call: ([s]) => `select(1.0, 2.0, sample_is_class_A(u32(${s})))` }),
  entry('film_adaptive_sampling_error', [['I', 'vec3f'], ['A', 'vec3f'], ['sample', 'f32']], 1, 0, { file: ADAPTIVE, gen: adaptiveErrorIn }),
  entry('film_adaptive_sampling_filter_x', ROW, 16, 0, { file: ADAPTIVE, wgsl: 'film_adaptive_sampling_filter_row', rel: 0, n: 100_000, gen: adaptiveRowIn }),
  entry('film_adaptive_sampling_filter_y', ROW, 16, 0, { file: ADAPTIVE, wgsl: 'film_adaptive_sampling_filter_row', rel: 0, n: 100_000, gen: adaptiveRowIn }),
);
// 镜面峰上的平均偏差：抛光金属（alpha 0.005 到 0.1）、出射方向贴着镜面峰（半向量与法线的夹角在 0 到 2·alpha，在那一圈球冠上按面积
// 均匀取）。逐组比不了：bsdf_D_ggx 的 1 − cos_NH² 在这里相消，cos_NH 差一个末位，D 就差 4·δcos/alpha²（alpha = 0.005 时 1e-2）。
// 但这种逐组的差在相邻的输入之间像随机数，平均掉了就不影响画面；要查的是整片同号的偏差（半向量的 1/|H| 偏向一边，见 util.wgsl 的
// inverse_len）。量取 cos_NH 的末位：根源在它，它的偏差经 D 放大的倍数随 alpha 变，D 自己的末位做不了一个统一的门槛；1/|H| 单看又
// 漏掉 H = wi + wo 与 dot(N, H) 两步。cos_NH 不是求值的输出，所以从概率密度折回来：pdf = D/(4·cos_NI·(1 + λI)) 里只有 D 随 cos_NH 变，
// 两边 pdf 的相对差除以 d ln D/dcos = 4(1 − α²)c/(1 − (1 − α²)c²)（c 是双精度算的 cos_NH），再除以 1 以下的末位 2⁻²⁴。概率密度的
// 别的舍入经这一步缩小 (α² + θ²)/4 倍（【推断】按 pdf 几个末位的舍入算，到 alpha = 0.1 也不到 0.03 个末位）。比的是求值函数本身，
// 两处求值各一项；alpha 按对数等分成 4 小段，100 万组。门槛照实测定（种子 1，小段平均的绝对值最大者，F82 / 广义 Schlick）：
//   写法                               苹果显卡           英伟达 RTX 5090
//   平方根倒数加一次牛顿迭代（现用）       −0.001 / 0.005     −0.002 / 0.005
//   原式 safe_divide(1.0, len_ccl(H))      0.048 / 0.052     −0.089 / −0.089
//   结果再偏半个末位（乘 1 ± 2⁻²⁴）       ±1.51 / ±1.51      ±1.51 / ±1.51
// 内建 inverseSqrt 不加迭代、1.0 / sqrt 两种写法两台上的读数都与原式相同到小数第三位。门槛 0.03：现用的写法有 6 倍余量；英伟达上原式偏 −0.089，
// 正是第 4 级平行光照抛光金属（alpha 约 0.017）判不过的那一份偏暗；苹果显卡上原式偏 0.05，在那一级判不出，这里也拦下（负对照
// 「改回原式」两台都判得出，fncheck.test.mjs）
const ULP_BELOW_1 = 2 ** -24;
const PEAK_ALPHA = [0.005, 0.1];
function peakGeom(next) {
  const alpha = logU(next, PEAK_ALPHA), z = 1 - next() * (1 - Math.cos(2 * alpha)), phi = 2 * Math.PI * next(), rho = Math.sqrt(1 - z * z);
  const H = [rho * Math.cos(phi), rho * Math.sin(phi), z];
  for (;;) {
    const zi = linU(next, [0.1, 1]), pi = 2 * Math.PI * next(), ri = Math.sqrt(1 - zi * zi), wi = [ri * Math.cos(pi), ri * Math.sin(pi), zi];
    const wo = add(mul(H, 2 * dot3(wi, H)), wi, -1);
    if (wo[2] >= 0.1) return { N: [0, 0, 1], wi, wo, alpha };
  }
}
/** 概率密度在下标 3，alpha 在下标 9；wi、wo 在下标 3、6 */
function peakBias(r, t, i) {
  const H = [i[3] + i[6], i[4] + i[7], i[5] + i[8]], c = H[2] / Math.hypot(...H), k = 1 - i[9] * i[9];
  return [i[9], r[3] === 0 ? NaN : (t[3] - r[3]) / r[3] / (4 * k * c / (1 - k * c * c)) / ULP_BELOW_1];
}
const PEAK_BIAS = [{ lo: PEAK_ALPHA[0], hi: PEAK_ALPHA[1], bins: 4, max: 0.03 }];
const PEAK_IN = [['N', 'vec3f'], ['wi', 'vec3f'], ['wo', 'vec3f'], ['alpha', 'f32']];
const peak = (name, inputs, gen) => entry(`${name}_peak_bias`, [...PEAK_IN, ...inputs], EVAL_OUT, 0, { wgsl: name, ref: name, gen: next => ({ ...peakGeom(next), ...gen(next) }), skip: () => true, ulpBias: PEAK_BIAS, biasOf: peakBias });
const v3 = (next, lo, hi) => [0, 1, 2].map(() => linU(next, [lo, hi]));
FUNCTIONS.push(
  // 菲涅耳一项不进概率密度，取普通的值（f0、b 同闭包一层的范围；广义 Schlick 取原理化 BSDF 电介质高光那样的参数，反射率不为 0）
  peak('bsdf_microfacet_eval_ggx', [['f0', 'vec3f'], ['b', 'vec3f']], next => ({ f0: v3(next, 0, 1), b: v3(next, 0, 4) })),
  peak('bsdf_microfacet_eval_ggx_generalized_schlick', [['ior', 'f32'], ['f0', 'vec3f'], ['f90', 'vec3f'], ['exponent', 'f32'], ['reflection_tint', 'vec3f'], ['transmission_tint', 'vec3f']],
    next => { const ior = linU(next, [1.1, 2]); return { ior, f0: v3(next, 0.01, 1), f90: [1, 1, 1], exponent: -ior, reflection_tint: v3(next, 0.1, 1), transmission_tint: [0, 0, 0] }; }),
);
// 着色法线的单位化（util.wgsl 的 normalize_unbiased，path/shaders/shader.wgsl 的插值法线与法线贴图用它）：对 Cycles 的 safe_normalize
// （triangle_smooth_normal 用的那个）量 |N| − 1 的平均偏差，以 1 以下的末位 2⁻²⁴ 计（单位与上面 cos_NH 的相同：|N| 的偏差原样进
// cos_NH = dot(N, H)）。方向在整个球面上按面积均匀取，长度在 [0.25, 4) 按对数均匀取、分 4 小段（一段一个二进制量级），100 万组；
// 逐组照常比。门槛照实测定（种子 1，小段平均的绝对值最大者）：
//   写法                               苹果显卡     英伟达 RTX 5090
//   乘 inverse_len（现用）                −0.003       −0.002
//   内建 normalize                         0.048       −0.093
// 另一串输入（同样的分布）上量过 a / len_ccl(a)（normalize_ccl 的式子）：0.048、−0.095，与内建 normalize 相同到小数第二位。
// 门槛 0.03，同上面那两项：现用的写法有 6 倍余量，内建的两台都超出（fncheck.test.mjs 的负对照「改回内建 normalize」）
const NLEN = [0.25, 4];
const NLEN_BIAS = [{ lo: NLEN[0], hi: NLEN[1], bins: 4, max: 0.03 }];
FUNCTIONS.push(
  entry('normalize_unbiased_len_bias', [['a', 'vec3f']], 3, 0, {
    file: APACHE, wgsl: 'normalize_unbiased', ref: 'safe_normalize', ulpBias: NLEN_BIAS,
    gen: next => { const L = logU(next, NLEN), z = 2 * next() - 1, phi = 2 * Math.PI * next(), rho = Math.sqrt(1 - z * z); return { a: [L * rho * Math.cos(phi), L * rho * Math.sin(phi), L * z] }; },
    biasOf: (r, t, i) => [Math.hypot(i[0], i[1], i[2]), (Math.hypot(t[0], t[1], t[2]) - Math.hypot(r[0], r[1], r[2])) / ULP_BELOW_1],
  }),
);


// 下面是原理化 BSDF 非金属那一半（电介质高光：GGX 加广义 Schlick，只有反射；漫反射；发光值；滤光泽）与它们用到的
// 工具函数。闭包一层的输入范围同上面金属的理由：N 固定为 (0, 0, 1)、alpha 取 [0.1, 1]、随机数离开圆盘边缘、贴地出射不比。
// 原理化 BSDF 给电介质高光的是 f90 = 1、exponent = −eta、reflection_tint = 1、transmission_tint = 0（kernel/svm/closure.h），
// 这里 f0、f90、两个染色在 [0, 1] 里取，exponent 取 [−4, −1.01]（eta 到 4）；广义 Schlick 的一般那一支（exponent ≥ 0）
// 与 ior < 1（含全反射）单独一项。
const IOR = [1.01, 4, 'log'];
const NEG_EXP = [-4, -1.01];
/** η < 1 时贴着临界角：η² − (1 − cos²θi) 的绝对值小于 1e-2（双精度算）的组不比。输入的前两个是 cosθi、η */
const NEAR_CRITICAL = (ref, test, i) => Math.abs(i[1] * i[1] - (1 - i[0] * i[0])) < 1e-2;
const GS_IN = [['ior', 'f32', IOR], ['f0', 'vec3f', UNIT], ['f90', 'vec3f', UNIT], ['exponent', 'f32', NEG_EXP], ['reflection_tint', 'vec3f', UNIT], ['transmission_tint', 'vec3f', UNIT]];
const GS_EVAL_IN = [['N', 'dir', NZ], ['wi', 'dir', HEMI], ['wo', 'dir', [-0.2, 1]], ['alpha', 'f32', ALPHA_CLOSURE], ...GS_IN];
const GS_SAMPLE_IN = alpha => [['N', 'dir', NZ], ['Ng', 'dir', NDIR], ['wi', 'dir', HEMI], ['alpha', 'f32', alpha], ...GS_IN];
/** 球面上 z 落在 [lo, hi] 的那一圈带上按面积均匀取的单位向量（同 run.mjs 的 makeInputs 对 dir 的取法） */
const dirIn = (next, [lo, hi]) => { const z = linU(next, [lo, hi]), phi = 2 * Math.PI * next(), rho = Math.sqrt(1 - z * z); return [rho * Math.cos(phi), rho * Math.sin(phi), z]; };
/** 建立电介质高光那一项的只有反射的变体：输入范围同那一项，transmission_tint 恒为 0（范围退化成一点，所以逐组生成），exponent 取给定的一段 */
const reflectionOnly = (name, exponent) => entry(name, [['N', 'dir'], ['wi', 'dir'], ['alpha', 'f32'], ['ior', 'f32'], ['f0', 'vec3f'], ['f90', 'vec3f'], ['exponent', 'f32'], ['reflection_tint', 'vec3f'], ['transmission_tint', 'vec3f']], { f0: 3, energy_scale: 1, weight: 3 }, 4 * ULP1, {
  wgsl: 'bsdf_microfacet_setup_fresnel_generalized_schlick', ref: 'bsdf_microfacet_setup_fresnel_generalized_schlick', call: a => `bsdf_microfacet_setup_fresnel_generalized_schlick(${a.join(', ')}, true)`,
  gen: next => ({ N: dirIn(next, NDIR), wi: dirIn(next, HEMI), alpha: logU(next, ALPHA), ior: logU(next, IOR), f0: v3(next, 0, 1), f90: v3(next, 0, 1), exponent: linU(next, exponent), reflection_tint: v3(next, 0, 1), transmission_tint: [0, 0, 0] }),
});
FUNCTIONS.push(
  // 偏振反射率。条件不好的两处在 float32 下 Cycles 原式本身就不准，照上面金属闭包那一批的做法收窄或跳过（理由【实测】见核对报告）：
  //   - η 贴近 1：r_s = (cosθi − √(cos²θi + η² − 1))/(…) 的分子相消；η 取 [1.01, 4]（原理化 BSDF 的电介质高光 eta 只在
  //     这一侧：ior ≥ 1 时 eta = ior 或 ior_from_F0 的值，都不小于 1，等于 1 时不建闭包）。
  //   - η < 1 贴着临界角：η² − (1 − cos²θi) 贴近 0，开方把一个 ULP 放大成 cosθt 的大误差。η < 1 另登记一项，
  //     那个差的绝对值小于 1e-2 的组不比。
  // 反射率在 η 接近 1、正入射时很小：量级 1 的数相减之后平方，给 4 个 ULP
  entry('fresnel_dielectric_polarized', [['cos_theta_i', 'f32', [-1, 1]], ['eta', 'f32', IOR]], 2, 4 * ULP1),
  entry('fresnel_dielectric_polarized_inside', [['cos_theta_i', 'f32', [-1, 1]], ['eta', 'f32', [0.25, 0.99, 'log']]], 2, 4 * ULP1, { wgsl: 'fresnel_dielectric_polarized', ref: 'fresnel_dielectric_polarized', skip: NEAR_CRITICAL }),
  entry('fresnel_dielectric_ccl', [['cos_theta_i', 'f32', [-1, 1]], ['eta', 'f32', IOR]], 1, 4 * ULP1),
  entry('fresnel_dielectric_ccl_inside', [['cos_theta_i', 'f32', [-1, 1]], ['eta', 'f32', [0.25, 0.99, 'log']]], 1, 4 * ULP1, { wgsl: 'fresnel_dielectric_ccl', ref: 'fresnel_dielectric_ccl', skip: NEAR_CRITICAL }),
  entry('fresnel_dielectric_Fss', [['eta', 'f32', [0.25, 4, 'log']]], 1, 4 * ULP1),
  entry('ior_from_F0', [['f0', 'f32', [-0.1, 1.1]]], 1),
  // (ior − 1) 在 ior 接近 1 时相消，取 [1.01, 4] 加 [0.25, 0.99] 两段的整个 [0.25, 4]
  entry('F0_from_ior', [['ior', 'f32', [0.25, 4, 'log']]], 1, 4 * ULP1),
  // 电介质高光的 (F0, eta)：Cycles 里是 svm_node_closure_bsdf 原理化分支内联的一段（kernel/svm/closure.h:426-436），标准答案程序
  // 用 Cycles 的 F0_from_ior、ior_from_F0 照那一段的式子组装。ior 取 ior < 1 与 ior > 1 两段（各离开 1 一点，理由同 F0_from_ior），
  // 高光等级四分之一取 0、四分之一取 0.5（走不走调整那一支的分界）、其余在 [0, 1] 里均匀取（含大于 0.5）。调用方先把等级夹到不小于 0
  entry('principled_specular_f0_eta', [['ior', 'f32'], ['specular_ior_level', 'f32']], 2, 4 * ULP1, {
    file: APACHE,
    gen: next => {
      const side = next() < 0.5, u = next(), k = next();
      return { ior: side ? 0.25 * (0.99 / 0.25) ** u : 1.01 * (4 / 1.01) ** u, specular_ior_level: k < 0.25 ? 0 : k < 0.5 ? 0.5 : next() };
    },
    branch: i => `${i[0] < 1 ? 'ior<1' : 'ior>1'}/${i[1] === 0 ? '等级0' : i[1] === 0.5 ? '等级0.5' : i[1] > 0.5 ? '等级>0.5' : '等级<0.5'}`,
  }),
  entry('inverse_lerp', [['a', 'f32', [0, 0.5]], ['b', 'f32', [0.6, 1]], ['x', 'f32', [0, 1]]], 1, 4 * ULP1, { file: APACHE }),
  // 三个分量的平均：内核拿它平均权重与反照率（不为负），取 [0, 1]，没有相消
  entry('average', [['a', 'vec3f', UNIT]], 1, 0, { file: APACHE }),
  // alpha = sqr(roughness)：Cycles 里是内联在 svm_node_closure_bsdf 里的一句（kernel/svm/closure.h:307-308、582-583），标准答案程序用它的 sqr
  entry('roughness_to_alpha', [['roughness', 'f32', UNIT]], 1, 0, { file: APACHE }),
  // 滤光泽的模糊粗糙度：Cycles 里是 surface_shader_prepare_closures 内联的一段（kernel/integrator/surface_shader.h:189-202），标准答案程序
  // 照那一段的式子组装。filter_glossy 是 1 / blur_glossy，取 [0.5, 4]；min_ray_pdf 按对数取，两支（模糊、不模糊）都走到。
  // blur_pdf 贴着 1（差不到 1e-2）的组不比：1 − blur_pdf 相消，乘法的一个末位（编译器把乘减合成一条指令时也在这里）经开方放大
  entry('filter_glossy_roughness', [['filter_glossy', 'f32', [0.5, 4]], ['min_ray_pdf', 'f32', [1e-3, 10, 'log']]], 1, 0, {
    file: APACHE, branch: i => (i[0] * i[1] < 1 ? '模糊' : '不模糊'), skip: (ref, test, i) => Math.abs(i[0] * i[1] - 1) < 1e-2,
  }),
  // 除数取 0 与非 0 各半：分量是 0 的概率不够，用 gen 逐组生成
  entry('safe_divide_color', [['a', 'vec3f'], ['b', 'vec3f']], 3, 0, { file: APACHE, gen: next => ({ a: [next(), next(), next()], b: [0, 1, 2].map(() => (next() < 0.5 ? 0 : 0.01 + next())) }) }),
  // 1 − max(albedo / weight) 在比值接近 1 时相消：量级 1 上的 4 个 ULP，再乘 weight（不超过 1）
  entry('closure_layering_weight', [['layer_albedo', 'vec3f'], ['weight', 'vec3f']], 3, 4 * ULP1, { gen: next => { const w = [0, 1, 2].map(() => (next() < 0.1 ? 0 : 0.01 + next())); return { weight: w, layer_albedo: w.map(x => x * next() * 1.2) }; } }),
  entry('lookup_table_read_3D_ggx_gen_schlick_ior_s', [['x', 'f32', [-0.1, 1.1]], ['y', 'f32', [-0.1, 1.1]], ['z', 'f32', [-0.1, 1.1]]], 1, 0, { file: APACHE, wgsl: 'lookup_table_read_3D', call: ([x, y, z]) => `lookup_table_read_3D(${x}, ${y}, ${z}, table_ggx_gen_schlick_ior_s(), 16, 16, 16)` }),
  entry('lookup_table_read_3D_ggx_gen_schlick_s', [['x', 'f32', [-0.1, 1.1]], ['y', 'f32', [-0.1, 1.1]], ['z', 'f32', [-0.1, 1.1]]], 1, 0, { file: APACHE, wgsl: 'lookup_table_read_3D', call: ([x, y, z]) => `lookup_table_read_3D(${x}, ${y}, ${z}, table_ggx_gen_schlick_s(), 16, 16, 16)` }),
  // F = f0 + s·(f90 − f0) 与 1 − F：量级 1 的相减；s 来自 (F_real − F0)/(1 − F0)，正入射附近两个接近的数相减
  entry('generalized_schlick_fresnel', [['ior', 'f32', IOR], ['cos_theta_i', 'f32', UNIT], ['f0', 'vec3f', UNIT], ['f90', 'vec3f', UNIT], ['exponent', 'f32', NEG_EXP], ['reflection_tint', 'vec3f', UNIT], ['transmission_tint', 'vec3f', UNIT]], { reflectance: 3, transmittance: 3 }, 4 * ULP1),
  // 一般那一支：exponent ≥ 0，ior 取 [0.5, 2]（含 ior < 1 的全反射与用折射角的那一支）。cosθi 取到 0.999 为止：
  // pow(1 − cos, e) 在显卡上是 exp2·log2，底数贴近 0 时相对误差大。ior < 1 贴着全反射（1 − (1 − cos²θi)/ior² 的绝对值
  // 小于 1e-2）的组不比：开方把一个 ULP 放大成折射角余弦的大误差，再经 pow 放大 e 倍
  entry('generalized_schlick_fresnel_regular', [['ior', 'f32', [0.5, 2, 'log']], ['cos_theta_i', 'f32', [0, 0.999]], ['f0', 'vec3f', UNIT], ['f90', 'vec3f', UNIT], ['exponent', 'f32', [0.5, 8]], ['reflection_tint', 'vec3f', UNIT], ['transmission_tint', 'vec3f', UNIT]], { reflectance: 3, transmittance: 3 }, 16 * ULP1, {
    wgsl: 'generalized_schlick_fresnel', ref: 'generalized_schlick_fresnel', skip: (ref, test, i) => Math.abs(1 - (1 - i[1] * i[1]) / (i[0] * i[0])) < 1e-2,
  }),
  entry('microfacet_fresnel_generalized_schlick', [['cos_theta_i', 'f32', UNIT], ...GS_IN], 3, 4 * ULP1),
  entry('bsdf_microfacet_estimate_albedo_generalized_schlick', [['N', 'dir', NDIR], ['wi', 'dir', HEMI], ['alpha', 'f32', ALPHA], ...GS_IN], 3, 4 * ULP1, { call: a => `bsdf_microfacet_estimate_albedo_generalized_schlick(${a.join(', ')}, true, true)` }),
  entry('bsdf_microfacet_estimate_albedo_f82_tint', [['N', 'dir', NDIR], ['wi', 'dir', HEMI], ['alpha', 'f32', ALPHA], ['f0', 'vec3f', UNIT]], 3, 0, { call: a => `bsdf_microfacet_estimate_albedo_f82_tint(${a.join(', ')}, true)` }),
  // darkening = (1 + Fms·missing)/energy_scale：Fss = f0 + s·(f90 − f0) 的相减同上
  entry('bsdf_microfacet_setup_fresnel_generalized_schlick', [['N', 'dir', NDIR], ['wi', 'dir', HEMI], ['alpha', 'f32', ALPHA], ...GS_IN], { f0: 3, energy_scale: 1, weight: 3 }, 4 * ULP1, { call: a => `bsdf_microfacet_setup_fresnel_generalized_schlick(${a.join(', ')}, true)` }),
  // 只有反射的电介质高光：原理化 BSDF 给的就是 transmission_tint = 0（kernel/svm/closure.h），能量补偿这时走多重反射的菲涅耳那一支
  // （bsdf_microfacet.h:963-1000 的 is_zero(transmission_tint)）。上一项的 transmission_tint 在 [0, 1] 里均匀取，三个分量同时是 0
  // 的组一个也没有，那一支要靠这两项：exponent < 0（用真实菲涅耳的 Fss，原理化 BSDF 走的就是它）与 exponent ≥ 0 各一项
  reflectionOnly('bsdf_microfacet_setup_fresnel_generalized_schlick_reflection', NEG_EXP),
  reflectionOnly('bsdf_microfacet_setup_fresnel_generalized_schlick_reflection_regular', [0.5, 8]),
  // 不做能量补偿（preserve_energy 为假）：energy_scale 与权重恒为 1，只把 f0 夹到 [0, 1]（取到范围外一点）
  entry('bsdf_microfacet_setup_fresnel_generalized_schlick_plain', [['N', 'dir', NDIR], ['wi', 'dir', HEMI], ['alpha', 'f32', ALPHA], ['ior', 'f32', IOR], ['f0', 'vec3f', [-0.1, 1.1]], ['f90', 'vec3f', UNIT], ['exponent', 'f32', NEG_EXP], ['reflection_tint', 'vec3f', UNIT], ['transmission_tint', 'vec3f', UNIT]], { f0: 3, energy_scale: 1, weight: 3 }, 0, {
    wgsl: 'bsdf_microfacet_setup_fresnel_generalized_schlick', call: a => `bsdf_microfacet_setup_fresnel_generalized_schlick(${a.join(', ')}, false)`,
  }),
  entry('bsdf_microfacet_eval_ggx_generalized_schlick', GS_EVAL_IN, EVAL_OUT, 4 * ULP1),
  entry('bsdf_microfacet_eval_ggx_generalized_schlick_singular', [['N', 'dir', NZ], ['wi', 'dir', HEMI], ['wo', 'dir', [-0.2, 1]], ['alpha', 'f32', ALPHA_SINGULAR], ...GS_IN], EVAL_OUT, 0, { wgsl: 'bsdf_microfacet_eval_ggx_generalized_schlick', ref: 'bsdf_microfacet_eval_ggx_generalized_schlick' }),
  entry('bsdf_microfacet_ggx_eval_generalized_schlick', [...GS_EVAL_IN, ['energy_scale', 'f32', [1, 2]]], EVAL_OUT, 4 * ULP1),
  // 判定同金属的采样，用各分量共用的 abs。按分量的那一份（diagAbs）只作读数：求值的 abs 同上面求值那两项（反射率里
  // F = f0 + s·(f90 − f0) 的相减），方向的 abs 同金属的采样
  entry('bsdf_microfacet_sample_ggx_generalized_schlick', [...GS_SAMPLE_IN(ALPHA_CLOSURE), ['rand', 'vec2f', RAND]], SAMPLE_OUT, SAMPLE_ABS, { skip: GRAZING, skipMax: GRAZING_MAX, negatives: [GS_SAMPLE_ZERO], diagAbs: sampleAbs(4 * ULP1) }),
  // 纯镜面：求值乘了 1e6，反射率里 s = (F_real − F0)/(1 − F0) 在正入射附近的相消（量级 1 上的几个 ULP）跟着放大 1e6 倍；
  // abs 兜不住求值又不能放宽到方向上，所以 f0、f90 取 [0.01, 1]（反射率不低于 0.01 的量级），不取 0 附近
  entry('bsdf_microfacet_sample_ggx_generalized_schlick_singular', [['N', 'dir', NZ], ['Ng', 'dir', NDIR], ['wi', 'dir', HEMI], ['alpha', 'f32', ALPHA_SINGULAR], ['ior', 'f32', IOR], ['f0', 'vec3f', [0.01, 1]], ['f90', 'vec3f', [0.01, 1]], ['exponent', 'f32', NEG_EXP], ['reflection_tint', 'vec3f', [0.01, 1]], ['transmission_tint', 'vec3f', UNIT], ['rand', 'vec2f', UNIT]], SAMPLE_OUT, 4 * ULP1, { wgsl: 'bsdf_microfacet_sample_ggx_generalized_schlick', ref: 'bsdf_microfacet_sample_ggx_generalized_schlick' }),
  entry('bsdf_microfacet_ggx_sample_generalized_schlick', [...GS_SAMPLE_IN(ALPHA_CLOSURE), ['energy_scale', 'f32', [1, 2]], ['rand', 'vec2f', RAND]], SAMPLE_OUT, SAMPLE_ABS, { skip: GRAZING, skipMax: GRAZING_MAX, negatives: [GS_SAMPLE_ZERO], diagAbs: sampleAbs(4 * ULP1) }),
  // 滤光泽：Cycles 的 bsdf_blur 分发到 bsdf_microfacet_blur（kernel/closure/bsdf.h），alpha 与模糊粗糙度取大
  entry('bsdf_blur', [['alpha_x', 'f32', UNIT], ['alpha_y', 'f32', UNIT], ['roughness', 'f32', [0, 0.5]]], 2, 0, { wgsl: 'bsdf_microfacet_blur' }),
  // 余弦半球采样：随机数离开圆盘边缘（理由同 microfacet_ggx_sample_vndf），方向分量经 make_orthonormals 与 to_global 相加抵消
  entry('sample_cos_hemisphere', [['N', 'dir', [-1, 1]], ['rand', 'vec2f', RAND]], { wo: 3, pdf: 1 }, 32 * ULP1),
  entry('bsdf_diffuse_eval', [['N', 'dir', [-1, 1]], ['wo', 'dir', [-1, 1]]], EVAL_OUT, 4 * ULP1),
  entry('bsdf_diffuse_sample', [['N', 'dir', [-1, 1]], ['Ng', 'dir', [-1, 1]], ['rand', 'vec2f', RAND]], SAMPLE_OUT, 32 * ULP1, {
    // 方向贴着几何法线的地平线（|Ng·wo| < 1e-5）时两边可能一边判在上面、一边判在下面。只看标准答案的方向：被测的方向不参与
    // （被测把方向算成零向量时 Ng·wo = 0，原先整组都被排掉还算合格）；标准答案离地平线 1e-5 以上时被测差不过几个 1e-7，判不到另一边
    skip: (ref, test, i) => Math.abs(ref[4] * i[3] + ref[5] * i[4] + ref[6] * i[5]) < 1e-5,
    skipMax: 1e-4,
    negatives: [{
      from: 'return MicrofacetSample(LABEL_REFLECT | LABEL_DIFFUSE, vec3f(s.pdf), s.wo, s.pdf);\n  }\n  return MicrofacetSample(LABEL_REFLECT | LABEL_DIFFUSE, vec3f(0.0), s.wo, 0.0);',
      to: 'return MicrofacetSample(LABEL_REFLECT | LABEL_DIFFUSE, vec3f(s.pdf), vec3f(0.0), s.pdf);\n  }\n  return MicrofacetSample(LABEL_REFLECT | LABEL_DIFFUSE, vec3f(0.0), vec3f(0.0), 0.0);',
      why: '出射方向全置零',
    }],
  }),
  entry('emissive_pdf', [['Ng', 'dir', [-1, 1]], ['wi', 'dir', [-1, 1]]], 1),
  entry('emissive_simple_eval', [['Ng', 'dir', [-1, 1]], ['wi', 'dir', [-1, 1]]], 3),
);

// 下面是原理化 BSDF 给金属与电介质高光换法线的一步（kernel/closure/bsdf_util.h 的 ensure_valid_specular_reflection，BSD-3-Clause）
// 与闭包求值、采样入口乘的凹凸阴影项（kernel/closure/bsdf.h 的 bump_shadowing_term，Apache-2.0）。
// 法线与方向不能各自独立均匀取：要的是「着色法线偏离几何法线、反射方向落到几何面以下」这类相关的输入，所以用 gen 逐组生成，
// 全部用双精度算完再存成 float32。
/** 以 Z 为轴、偏开 theta 弧度、方位角 phi 的单位向量；X、Y 是与 Z 正交的两个单位向量 */
const tilted = (Z, X, Y, theta, phi) => add(add(mul(Z, Math.cos(theta)), X, Math.sin(theta) * Math.cos(phi)), Y, Math.sin(theta) * Math.sin(phi));
/** 双精度里照 Cycles 的式子（bsdf_util.h:324-394）走一遍 ensure_valid_specular_reflection：不拧法线时返回 null，拧时返回
 *  四个量里最小的那个（都在 0 到 1 之间，越小 float32 下越病态）：结果的 Nx、Nz，根号与 b 之比 √(b² − 4ac)/b，入射方向在 X-Z 平面里的
 *  长度 √a。理由：Nx = √(1 − Nz²)、Nz = √Nz² 在被开方数贴近 0 时把一个 ULP 放大成 ε/(2Nx) 量级的绝对误差（Nx 到 1e-4 时是 4e-4）；
 *  b² − 4ac = 4(a − t²)·Ix² 在 Ix 贴近 0 时是两个量级 4a² 的数相减，开方后同样被放大；√a 小时 Ix、Iz 本身是两个点积相消出来的小数。
 *  这几处 Cycles 原式在 float32 下本身就不准：【实测】本机 100 万组里不合格的组拿双精度照原式算真值，Cycles 本机一侧离真值更远的
 *  约占四成（诊断脚本没有入库） */
function specularCond(Ng, I, N) {
  const R = add(mul(N, 2 * dot3(N, I)), I, -1), Iz = dot3(I, Ng), t = Math.min(0.9 * Iz, 0.01);
  if (dot3(Ng, R) >= t) return null;
  const Xr = add(N, Ng, -dot3(N, Ng)), L = Math.hypot(...Xr), X = L ? mul(Xr, 1 / L) : N;
  const Ix = dot3(I, X), a = Ix * Ix + Iz * Iz, b = 2 * (a + Iz * t), c = (t + Iz) ** 2, d = Math.sqrt(Math.max(b * b - 4 * a * c, 0));
  const Nz2 = (Ix < 0 ? b + d : b - d) / (4 * a);
  return Math.min(Math.sqrt(Math.max(1 - Nz2, 0)), Math.sqrt(Math.max(Nz2, 0)), d / b, Math.sqrt(a));
}
// 拧法线的组只在 specularCond 不小于这个数的区域里逐组比
const SPEC_WELL = 0.1;
/** 几何法线 Ng 任意朝向；着色法线 N 偏开 Ng 0.01 到 1.4 弧度（十分之一的组 N 就是 Ng）；来路方向 I 在 Ng 这一侧，与 Ng 的夹角余弦
 *  对数均匀取在 1e-4 到 1（贴地的多）。不是 N 就是 Ng 的组里，一半只收「要拧法线、又在条件良好区域」的（N 偏开 0.3 到 1.4 弧度，
 *  按 specularCond 拒绝重取：N 偏得太少时拧过的法线贴着 Ng，Nx 小于 0.1，取不到），另一半不挑 */
function specularGeom(next) {
  const [X, Y] = rotation(next), Ng = crs(X, Y), same = next() < 0.1, force = !same && next() < 0.5;
  const N = same ? Ng : tilted(Ng, X, Y, linU(next, force ? [0.3, 1.4] : [0.01, 1.4]), 2 * Math.PI * next());
  for (;;) {
    const I = tilted(Ng, X, Y, Math.acos(logU(next, [1e-4, 1])), 2 * Math.PI * next());
    if (!force || specularCond(Ng, I, N) >= SPEC_WELL) return { Ng, I, N };
  }
}
/** 凹凸阴影项的输入：平滑法线 Ns 任意朝向；闭包法线 N 五分之一的组就是 Ns（直接返回 1 的那一支），其余偏开 Ns 0.1 到 π − 0.1 弧度
 *  （含翻到背面的，上游材质函数把法线翻过来时会这样）；出射方向 I 与 Ns 的夹角余弦的绝对值取在 1e-2 到 1、正负各半。
 *  另有十分之一的组 Ns 取 (0, 0, 1)、I 的 z 分量取 ±(1e-9 到 5e-7)（对数均匀）：cos_i 小于 1e-6 那一支，这时 dot(Ns, I) 就是 I.z，
 *  没有舍入。is_eval、is_diffuse 各自五五开（1 为真）。
 *  收窄的理由（都是 Cycles 原式在 float32 下的病态，不是移植的差别）：
 *    - N 不贴着 Ns（偏开至少 0.1 弧度）：tan²_d = 1/cos_d² − 1 在 cos_d 贴近 1 时相消，cos_d 差一个 ULP，tan²_d 就差 6e-8/(1 − cos_d)
 *      的相对量，再经柔化放大到结果上；偏开 0.1 弧度时约 1.2e-5。
 *    - cos_i 不在 1e-6 到 1e-2 之间：dot(Ns, I) 两边各差一两个 ULP（约 1e-7 的绝对量），柔化的结果在掠射处随 δcos/cos 变。 */
function bumpGeom(next) {
  const tiny = next() < 0.1;
  const [X, Y] = tiny ? [[1, 0, 0], [0, 1, 0]] : rotation(next), Ns = crs(X, Y);
  const N = next() < 0.2 ? Ns : tilted(Ns, X, Y, linU(next, [0.1, Math.PI - 0.1]), 2 * Math.PI * next());
  const side = next() < 0.5 ? 1 : -1, phi = 2 * Math.PI * next();
  let I;
  if (tiny) {
    const z = side * logU(next, [1e-9, 5e-7]), r = Math.sqrt(1 - z * z);
    I = [r * Math.cos(phi), r * Math.sin(phi), z];
  } else {
    I = tilted(Ns, X, Y, Math.acos(side * logU(next, [1e-2, 1])), phi);
  }
  return { Ns, N, I, is_eval: next() < 0.5 ? 1 : 0, is_diffuse: next() < 0.5 ? 1 : 0 };
}
/** 报告用：双精度里按 Cycles 的条件判 bump_shadowing_term 走哪一支（bsdf.h:98-149） */
function bumpBranch(i) {
  const Ns = at(i, 0), N = at(i, 3), I = at(i, 6), is_eval = i[9] !== 0, is_diffuse = i[10] !== 0;
  if (Ns.every((x, k) => x === N[k])) return '闭包法线就是平滑法线';
  if (dot3(Ns, I) * dot3(Ns, N) * dot3(N, I) < 0 && (is_eval || is_diffuse)) return '方向在平滑法线那一侧不合法';
  if (!is_diffuse) return '非漫反射';
  return Math.abs(dot3(Ns, I)) < 1e-6 ? '漫反射柔化·贴地' : '漫反射柔化';
}
FUNCTIONS.push(
  // 拧过的法线 Nx·X + Nz·Ng。拧法线的组只比条件良好区域（specularCond ≥ SPEC_WELL）里的，别的不比。比的组里 Nx、Nz 不小于 0.1，
  // 开方把 Nz² 的几个 ULP 放大到至多约 5 倍；结果分量量级 1。abs 给 16 个 ULP；【实测】所需 abs 见测试输出，在它的一半以内
  entry('ensure_valid_specular_reflection', [['Ng', 'vec3f'], ['I', 'vec3f'], ['N', 'vec3f']], 3, 16 * ULP1, {
    gen: specularGeom,
    branch: i => { const c = specularCond(at(i, 0), at(i, 3), at(i, 6)); return at(i, 0).every((x, k) => x === i[6 + k]) ? 'N 就是 Ng' : c === null ? '原样' : c >= SPEC_WELL ? '拧法线' : '拧法线·病态（不比）'; },
    skip: (ref, test, i) => { const c = specularCond(at(i, 0), at(i, 3), at(i, 6)); return c !== null && c < SPEC_WELL; },
  }),
  // 带判断的那一层（法线就是几何法线时原样返回，别的交给上一项）：输入、不比的组与 abs 同上一项。标准答案一侧的着色点取三角形、
  // 凹凸校正标志开着（Blender 材质的默认，内核里视为开）
  entry('maybe_ensure_valid_specular_reflection', [['Ng', 'vec3f'], ['I', 'vec3f'], ['N', 'vec3f']], 3, 16 * ULP1, {
    gen: specularGeom,
    branch: i => (at(i, 0).every((x, k) => x === i[6 + k]) ? 'N 就是 Ng' : '交给换法线'),
    skip: (ref, test, i) => { const c = specularCond(at(i, 0), at(i, 3), at(i, 6)); return c !== null && c < SPEC_WELL; },
  }),
  // 判据 cosNsI·cosNsN·cosNI < 0 在任一个余弦贴近 0 时两边可能一边判正一边判负（各差一两个 ULP），这些组不比。
  // 贴地那一支 dot(Ns, I) 没有舍入，只看另两个
  entry('bump_shadowing_term', [['Ns', 'vec3f'], ['N', 'vec3f'], ['I', 'vec3f'], ['is_eval', 'f32'], ['is_diffuse', 'f32']], 1, 0, {
    file: APACHE, gen: bumpGeom, branch: bumpBranch,
    call: ([Ns, N, I, ev, di]) => `bump_shadowing_term(${Ns}, ${N}, ${I}, ${ev} != 0.0, ${di} != 0.0)`,
    skip: (ref, test, i) => Math.min(Math.abs(dot3(at(i, 0), at(i, 3))), Math.abs(dot3(at(i, 3), at(i, 6)))) < 1e-5,
  }),
);

// 三角形求交（util/math_intersect.h 的 ray_triangle_intersect，内核的软件求交用它）。输入不能只均匀取：要守的是公共边与
// 顶点上不漏，均匀取的射线几乎碰不到边。三角形任意朝向、边长 1e-2 到 1e3；射线方向是单位向量。分两项：
//   ray_triangle_intersect       逐组对 Cycles 比中没中与 u、v、t，只在单精度条件良好的区域（WELL_TRI）：最短的高不小于
//                                0.3 倍最长边，方向与法线夹角的余弦不小于 0.3，起点离目标 0.1 到 10 倍边长，三角形离原点不超过
//                                10 倍边长。出了这个区域，U、V、W 是大数相消再除以小数（放大约 κ/(cos·高²) 倍），一两个 ULP 的
//                                舍入次序（显卡可能合成 FMA）就决定中没中与 u、v 的末几位，比的不是移植。
//                                【实测】苹果显卡上放到高 0.05、余弦 0.05、起点 1e-2 倍边长时，t 差到相对 3.5e-4，u、v 差到 1.2e-4
//   ray_triangle_intersect_pair  防水：不收窄（高 0.05、余弦 0.05、起点到 1e3 倍边长、离原点到 100 倍边长），只看公共边上
//                                两个三角形有没有一个打中，与条件数无关（见那一项）
// 目标点按四类取：
//   uniform  重心坐标在 [-0.2, 1.2] 里（有中有不中）
//   edge     在某条边上（双精度里正好在边上），再沿平面内垂直于边的方向挪开 0 或 ±1e-9 到 1e-3 倍边长
//   vertex   在某个顶点上，再沿平面内任意方向挪开 0 或 1e-9 到 1e-3 倍边长
//   tmax     uniform 的目标，tmax 取交点距离的 0.5 到 0.99 或 1.01 到 2 倍（有被截掉的）
// 除 tmax 一类外 tmin = 0、tmax = 1e30。
const TRI_KINDS = ['uniform', 'edge', 'vertex', 'tmax'];
const WELL_TRI = { flat: 0.3, cos: 0.3, dist: [0.1, 10], far: 10 };
const WIDE_TRI = { flat: 0.05, cos: 0.05, dist: [1e-2, 1e3], far: 100 };
// 中没中可以两边不同的带宽（重心坐标，乘条件数 κ，见 triCond）。【实测】WELL_TRI 里两边不同的组 |最小重心坐标|/κ 最大
// 5.4e-7（苹果显卡与英伟达显卡相同；100 万组里约 3.2% 的组两边不同，都在边界上），取约 4 倍
const TRI_BAND = 4e-6;
function triGeom(next, { flat, far }) {
  const size = logU(next, [1e-2, 1e3]);
  const center = mul([linU(next, [-1, 1]), linU(next, [-1, 1]), linU(next, [-1, 1])], size * logU(next, [1e-2, far]));
  for (;;) {
    const tri = [0, 1, 2].map(() => add(center, [linU(next, [-1, 1]), linU(next, [-1, 1]), linU(next, [-1, 1])], size));
    const n = crs(add(tri[1], tri[0], -1), add(tri[2], tri[0], -1)), long = Math.max(...[0, 1, 2].map(k => Math.hypot(...add(tri[(k + 1) % 3], tri[k], -1))));
    // 最短的高 = 2·面积/最长边
    if (Math.hypot(...n) / long > flat * long) return { tri, n: mul(n, 1 / Math.hypot(...n)), size: long };
  }
}
/** 从离 target dist 倍 size 处、与法线 n 夹角余弦不小于 cos 的一侧打向 target 的射线 */
function rayAt(next, target, n, size, { cos, dist }) {
  const [u, v] = rotation(next), w = crs(u, v);
  let d = add(add(mul(u, linU(next, [-1, 1])), v, linU(next, [-1, 1])), w, linU(next, [-1, 1]));
  d = mul(d, 1 / Math.hypot(...d));
  // 法线分量不够就把它抬到 cos 以上
  const c = dot3(d, n), side = c < 0 ? -1 : 1;
  if (Math.abs(c) < cos) { d = add(d, n, side * (cos - Math.abs(c)) * 1.01); d = mul(d, 1 / Math.hypot(...d)); }
  if (Math.abs(dot3(d, n)) < cos) d = mul(n, side);
  const t = size * logU(next, dist);
  return { ray_P: add(target, d, t), ray_D: mul(d, -1), t };
}
/** 挪开的距离（以边长为单位）：四分之一的组正好是 0 */
const nudge = next => (next() < 0.25 ? 0 : logU(next, [1e-9, 1e-3]) * (next() < 0.5 ? -1 : 1));
function triCase(next, kind) {
  const { tri, n, size } = triGeom(next, WELL_TRI);
  let target;
  if (kind === 'edge') {
    const k = Math.floor(next() * 3), a = tri[k], b = tri[(k + 1) % 3], e = add(b, a, -1), s = linU(next, [0.02, 0.98]);
    const out = crs(e, n);
    target = add(add(a, e, s), out, nudge(next) * size / Math.hypot(...out));
  } else if (kind === 'vertex') {
    const [p] = rotation(next), m = crs(n, crs(p, n)), len = Math.hypot(...m) || 1;
    target = add(tri[Math.floor(next() * 3)], m, Math.abs(nudge(next)) * size / len);
  } else {
    const b1 = linU(next, [-0.2, 1.2]), b2 = linU(next, [-0.2, 1.2]);
    target = add(add(tri[0], add(tri[1], tri[0], -1), b1), add(tri[2], tri[0], -1), b2);
  }
  const r = rayAt(next, target, n, size, WELL_TRI);
  const tmax = kind === 'tmax' ? r.t * (next() < 0.5 ? linU(next, [0.5, 0.99]) : linU(next, [1.01, 2])) : 1e30;
  return { ray_P: r.ray_P, ray_D: r.ray_D, ray_tmin: 0, ray_tmax: tmax, tri_a: tri[0], tri_b: tri[1], tri_c: tri[2] };
}
/** 双精度里射线与三角形所在平面的交点：重心坐标里最小的那个（负数在三角形外）与条件数 κ = max(最长边, 起点到交点、原点到交点
 *  的距离) / 最长边。单精度下 U、V、W 的舍入误差约为 κ·ε 乘上 U+V+W 的量级，skip 用它判一组是不是贴在边界上 */
function triCond(i) {
  const P = at(i, 0), D = at(i, 3), A = at(i, 8), B = at(i, 11), C = at(i, 14);
  const e1 = add(B, A, -1), e2 = add(C, A, -1), n = crs(e1, e2), t = dot3(add(A, P, -1), n) / dot3(D, n), X = add(P, D, t);
  const nn = dot3(n, n), b1 = dot3(crs(add(X, A, -1), e2), n) / nn, b2 = dot3(crs(e1, add(X, A, -1)), n) / nn;
  const size = Math.max(...[e1, e2, add(C, B, -1)].map(e => Math.hypot(...e)));
  return { mb: Math.min(1 - b1 - b2, b1, b2), kappa: Math.max(size, Math.hypot(...add(X, P, -1)), Math.hypot(...X)) / size };
}
const TRI_IN = [['ray_P', 'vec3f'], ['ray_D', 'vec3f'], ['ray_tmin', 'f32'], ['ray_tmax', 'f32'], ['tri_a', 'vec3f'], ['tri_b', 'vec3f'], ['tri_c', 'vec3f']];
FUNCTIONS.push(
  // 中没中：边界上（|最小重心坐标| < TRI_BAND·κ）两边可能一边判中一边判不中：容差 FLT_EPSILON·|U+V+W| 的门槛两侧各差一两个
  // ULP（标准答案一侧 SSE 与 NEON 的倒数是近似值，dot、cross 的舍入次序也可能与显卡不同），这些组不比；两边都判中时照常比
  // u、v、t。u、v 是 U/(U+V+W)，贴边时 U 抵消到接近 0，abs 给在 u、v 上。【实测】u、v 的差最大 7.9e-6（苹果显卡；英伟达显卡 7.8e-6；
  // 都在 κ 为 8 到 16 那一档），t 的相对差最大 2.8e-6（英伟达 2.5e-6）。比对外壳按 |差| − rel·|标准| 算的所需 abs：苹果 5.1e-6、
  // 英伟达 7.8e-6；外壳要求它在 abs 的一半以内，abs 取 256 个 [1, 2) 的 ULP（3.1e-5）
  // 判定用各分量共用的 abs。只给 u、v 的那一份（diagAbs）只作读数：中没中是 0 或 1，t 没有贴边的相消
  entry('ray_triangle_intersect', TRI_IN, { hit: 1, u: 1, v: 1, t: 1 }, 256 * ULP1, {
    diagAbs: absFor({ hit: 1, u: 1, v: 1, t: 1 }, { u: 256 * ULP1, v: 256 * ULP1 }),
    file: APACHE,
    gen: next => triCase(next, TRI_KINDS[Math.floor(next() * 4)]),
    branch: i => { const { mb } = triCond(i); return i[7] < 1e29 ? 'tmax 截断' : Math.abs(mb) < 1e-5 ? '贴边或贴顶点' : mb < 0 ? '三角形外' : '三角形内'; },
    skip: (ref, test, i) => { const { mb, kappa } = triCond(i); return ref[0] !== test[0] && Math.abs(mb) < TRI_BAND * kappa; },
  }),
  // 防水：两个三角形 (a, b, c) 与 (c, b, d) 共用边 b–c，射线打向这条公共边（双精度里正好在边上，或挪开不到 1e-9 倍边长）、
  // 穿过曲面，WIDE_TRI 的范围（不收窄：公共边在两个三角形里算出来只差符号，合成 FMA 时也一样，与条件数无关）。
  // 输出两个里有没有一个打中，标准答案与被测都必须是 1；上游的 Möller–Trumbore 在这里漏
  entry('ray_triangle_intersect_pair', [...TRI_IN, ['tri_d', 'vec3f']], 1, 0, {
    file: APACHE, wgsl: 'ray_triangle_intersect',
    gen: next => {
      for (;;) {
        const { tri: [a, b, c], n, size } = triGeom(next, WIDE_TRI), e = add(c, b, -1), mid = add(b, e, 0.5);
        // d：在 b–c 另一侧，可以折起来（与 a 不共面）
        const d = add(add(mid, add(mid, a, -1), linU(next, [0.5, 2])), n, linU(next, [-0.5, 0.5]) * size);
        const out = crs(e, n), target = add(add(b, e, linU(next, [0.02, 0.98])), out, (next() < 0.5 ? 0 : linU(next, [-1e-9, 1e-9])) * size / Math.hypot(...out));
        const r = rayAt(next, target, n, size, WIDE_TRI);
        // 射线要穿过曲面：两个三角形对射线朝同一面（折得太狠时射线擦过的是轮廓边，两个都不中才对）
        const n2 = crs(add(b, c, -1), add(d, c, -1)), c2 = dot3(n2, r.ray_D) / Math.hypot(...n2);
        if (dot3(n, r.ray_D) * c2 > 0 && Math.abs(c2) >= WIDE_TRI.cos) return { ray_P: r.ray_P, ray_D: r.ray_D, ray_tmin: 0, ray_tmax: 1e30, tri_a: a, tri_b: b, tri_c: c, tri_d: d };
      }
    },
    call: a => `(ray_triangle_intersect(${a.slice(0, 7).join(', ')}).hit || ray_triangle_intersect(${a[0]}, ${a[1]}, ${a[2]}, ${a[3]}, ${a[6]}, ${a[5]}, ${a[7]}).hit)`,
  }),
);

// 阴影射线的起点（照 Cycles 的 integrate_surface_ray_offset，kernel/integrator/shade_surface.h:42-93）与它用的 ray_offset
// （kernel/bvh/util.h:70）、ray_triangle_intersect_self（util/math_intersect.h:252-276），来源都是 Apache-2.0 的文件。三项都比到
// 逐位相同（rel 0；abs 取 1e-30 只为让报告按差值大小排出最差的组）：ray_offset 是对浮点数的位做整数加法，抬的是 256 个末位，
// 相对 1e-4 的容差看不见它。
//   ray_offset                    P 的分量按对数均匀取在 1e-6 到 1e4、正负各半，三成的分量落在 |P| < 1/32 那一支；Ng 是单位向量
//   ray_triangle_intersect_self   起点在三角形所在的平面上（双精度里正好在面上，重心坐标取法同三角形求交的四类：uniform、edge、
//                                 vertex），方向与法线夹角的余弦不小于 0.05，正反两面各半。射线与平面交在起点本身，判的就是起点的
//                                 重心坐标是不是都在容差以内；起点贴着边（|最小重心坐标| < TRI_BAND·κ）而两边判得不同的组不比，
//                                 理由同三角形求交（显卡可能合成 FMA，U、V、W 的末几位不同）
//   integrate_surface_ray_offset  同上的起点与方向，加三角形的几何法线（单精度里由顶点算、正反各半）：自交测中就原样返回起点，
//                                 测不中抬 ray_offset。不比的组同上
const SELF_KINDS = ['uniform', 'edge', 'vertex'];
function selfCase(next) {
  const c = triCase(next, SELF_KINDS[Math.floor(next() * 3)]);
  // 起点放到射线打向的目标点（在面上），方向随机翻到另一面
  const P = selfTarget(c);
  const side = next() < 0.5 ? 1 : -1;
  const tri = [c.tri_a, c.tri_b, c.tri_c].map(v => v.map(Math.fround));
  const n = norm3(crs(add(tri[1], tri[0], -1), add(tri[2], tri[0], -1)));
  return { ray_P: P, ray_D: mul(c.ray_D, side), tri_a: tri[0], tri_b: tri[1], tri_c: tri[2], Ng: next() < 0.5 ? n : mul(n, -1) };
}
/** triCase 的射线打向的目标点：起点沿方向走到平面 */
function selfTarget(c) {
  const n = crs(add(c.tri_b, c.tri_a, -1), add(c.tri_c, c.tri_a, -1));
  return add(c.ray_P, c.ray_D, dot3(add(c.tri_a, c.ray_P, -1), n) / dot3(c.ray_D, n));
}
/** 起点（在面上）的重心坐标里最小的那个与条件数 κ（同 triCond）。P、A、B、C 的偏移见各项的输入次序 */
function selfCond(P, A, B, C) {
  const e1 = add(B, A, -1), e2 = add(C, A, -1), n = crs(e1, e2), nn = dot3(n, n), X = add(P, A, -1);
  const b1 = dot3(crs(X, e2), n) / nn, b2 = dot3(crs(e1, X), n) / nn;
  const size = Math.max(...[e1, e2, add(C, B, -1)].map(e => Math.hypot(...e)));
  return { mb: Math.min(1 - b1 - b2, b1, b2), kappa: Math.max(size, Math.hypot(...P)) / size };
}
const selfBranch = mb => (Math.abs(mb) < 1e-5 ? '贴边或贴顶点' : mb < 0 ? '三角形外' : '三角形内');
const EXACT = 1e-30;
const exact = (name, inputs, out, more) => ({ ...entry(name, inputs, out, EXACT, { file: APACHE, ...more }), rel: 0 });
const SELF_IN = [['ray_P', 'vec3f'], ['ray_D', 'vec3f'], ['tri_a', 'vec3f'], ['tri_b', 'vec3f'], ['tri_c', 'vec3f']];
FUNCTIONS.push(
  exact('ray_offset', [['P', 'vec3f'], ['Ng', 'vec3f']], 3, {
    gen: next => ({ P: [0, 1, 2].map(() => (next() < 0.5 ? -1 : 1) * (next() < 0.3 ? logU(next, [1e-6, 1 / 32]) : logU(next, [1 / 32, 1e4]))), Ng: unit(next) }),
    branch: i => `${[0, 1, 2].filter(k => Math.abs(i[k]) < 1 / 32).length} 个分量小于 1/32`,
  }),
  exact('ray_triangle_intersect_self', SELF_IN, 1, {
    gen: selfCase,
    branch: i => selfBranch(selfCond(at(i, 0), at(i, 6), at(i, 9), at(i, 12)).mb),
    skip: (ref, test, i) => { const { mb, kappa } = selfCond(at(i, 0), at(i, 6), at(i, 9), at(i, 12)); return ref[0] !== test[0] && Math.abs(mb) < TRI_BAND * kappa; },
  }),
  exact('integrate_surface_ray_offset', [['ray_P', 'vec3f'], ['ray_D', 'vec3f'], ['Ng', 'vec3f'], ['tri_a', 'vec3f'], ['tri_b', 'vec3f'], ['tri_c', 'vec3f']], 3, {
    file: LIGHT, gen: selfCase,
    call: a => `integrate_surface_ray_offset(${a[0]}, ${a[2]}, ${a[0]}, ${a[1]}, ${a[3]}, ${a[4]}, ${a[5]})`,
    branch: i => selfBranch(selfCond(at(i, 0), at(i, 9), at(i, 12), at(i, 15)).mb),
    skip: (ref, test, i) => { const { mb, kappa } = selfCond(at(i, 0), at(i, 9), at(i, 12), at(i, 15)); return ref.some((x, k) => x !== test[k]) && Math.abs(mb) < TRI_BAND * kappa; },
  }),
);

// 下面是点光、平行光的采样与求交后的求值（kernel/light/point.h 不是球形的那一条路、kernel/light/sun.h），与阴影射线避开明暗交界线的
// 起点偏移（kernel/light/sample.h 的 shadow_ray_offset、shadow_ray_smooth_surface_offset），来源都是 Apache-2.0 的文件。
// 几何量彼此相关，用 gen 逐组生成，全部用双精度算完再存成 float32。
const unit = next => { const z = 2 * next() - 1, phi = 2 * Math.PI * next(), r = Math.sqrt(1 - z * z); return [r * Math.cos(phi), r * Math.sin(phi), z]; };
const norm3 = v => mul(v, 1 / Math.hypot(...v));
/** v 绕一个与它正交的随机轴转 theta 弧度（v 是单位向量） */
function turn(next, v, theta) {
  const a = norm3(crs(v, Math.abs(v[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0])), b = crs(v, a), phi = 2 * Math.PI * next();
  return add(mul(v, Math.cos(theta)), add(mul(a, Math.cos(phi)), b, Math.sin(phi)), Math.sin(theta));
}
const F32_MAX = 3.4028234663852886e38;
/** 点光：灯心 co 在 [-2, 2]³，着色点离它 0.1 到 10（对数均匀）；半径一半是 0（灯心那一支，内核里场景包的点光都是这一支），一半取
 *  0.01% 到一半距离（圆盘那一支）；eval_fac 对数均匀取在 1e-3 到 1。距离不取到 0.1 以下：方向 D = (灯上一点 − P)/t 是两个量级到 4 的
 *  坐标相减，灯上那一点（灯心加圆盘上的偏移）在 float32 里差一个 ULP(4)，方向就差 ULP(4)/t；【实测】100 万组里距离 0.014 时
 *  方向分量差 8.6e-6（相对 2e-4）。这是 Cycles 原式在 float32 下的病态，不是移植的差别 */
function pointGeom(next) {
  const co = [linU(next, [-2, 2]), linU(next, [-2, 2]), linU(next, [-2, 2])], d = logU(next, [0.1, 10]);
  const radius = next() < 0.5 ? 0 : d * logU(next, [1e-4, 0.5]);
  return { co, radius, d, P: add(co, unit(next), d), eval_fac: logU(next, [1e-3, 1]) };
}
// 平行光张角的病态带：vector_angle 的 len(a − b) 在两个单位向量很近时是 float32 分量相减抵消出来的，相对误差约 ULP(1)/角度；
// 张角 1e-4 弧度时到 1e-3。fast_atan2f 里「压掉非规格化数」的 1 − (1 − k) 把角度按 ULP(1) 一档档取整（约 1.2e-7 弧度）：
// 【实测】标准答案一侧照原式取整，显卡一侧编译器把它化简成 k，两边在边界附近差到 1e-7。离张角边界不到 2e-3 倍张角（再加 1e-6）
// 的方向不比（两边可能一边判在盘里一边判在外面）。边界用双精度里的夹角 2·atan2(|a − b|, |a + b|) 量（acos 在 1 附近病态）
const SUN_EDGE = (angle, theta) => Math.abs(theta - angle) < 2e-3 * angle + 1e-6;
const sunTheta = i => { const a = mul(at(i, 0), -1 / Math.hypot(...at(i, 0))), b = mul(at(i, 6), 1 / Math.hypot(...at(i, 6))); return 2 * Math.atan2(Math.hypot(...add(a, b, -1)), Math.hypot(...add(a, b))); };
/** Cycles 的角法线压缩码（util/types_normal.h）：编码只用来取一个码（双精度近似即可），解码照处理器上 SIMD 版
 *  （packed_normal_decode_simd）逐步舍入，标准答案程序拿码解出来的法线与这里的逐位相同 */
function encodeNormal(n) {
  const l1 = Math.abs(n[0]) + Math.abs(n[1]) + Math.abs(n[2]) + 1e-6;
  let vx = n[0] / l1, vy = n[1] / l1;
  if (n[2] < 0) [vx, vy] = [(1 - Math.abs(vy)) * Math.sign(vx || 1), (1 - Math.abs(vx)) * Math.sign(vy || 1)];
  const q = v => Math.min(Math.max(Math.trunc(v * 32767.5 + 32768), 0), 65535);
  return [q(vx), q(vy)];
}
function decodeNormal([dx, dy]) {
  const f = Math.fround, inv = f(2 / 65535);
  let nx = f(f(dx * inv) - 1), ny = f(f(dy * inv) - 1);
  const nz = f(f(1 - Math.abs(nx)) - Math.abs(ny)), t = Math.max(-nz, 0);
  nx = nx > 0 ? f(nx - t) : f(nx + t);
  ny = ny > 0 ? f(ny - t) : f(ny + t);
  const il = f(1 / f(Math.sqrt(f(f(f(nx * nx) + f(ny * ny)) + f(nz * nz)))));
  return [f(nx * il), f(ny * il), f(nz * il)];
}
/** 光滑网格上的一个三角形：三个顶点在半径 R（0.3 到 3）的球面上、彼此张开 0.01 到 0.3 弧度；角法线是球面法线（五分之一的组再随机
 *  偏开至多 0.2 弧度），压缩成码再照 Cycles 解码；着色点在三角形里均匀取；四分之一的组打在背面（Ng 与插值出来的 N 一起翻）。
 *  L 六成取在明暗交界线附近（与 N 的夹角余弦在 −0.2 到 0.3），其余在整个球面上均匀取；cutoff 七成取 Blender 的默认 0.1，
 *  一成半在 0.01 到 0.5 里对数均匀，一成半是 0（不挪）。全部用双精度算完再存成 float32（顶点先存，P、N、Ng 由存过的顶点算） */
function smoothGeom(next) {
  const f3 = v => v.map(Math.fround);
  const c = [linU(next, [-1, 1]), linU(next, [-1, 1]), linU(next, [-1, 1])], R = logU(next, [0.3, 3]), base = unit(next), s = logU(next, [0.01, 0.3]);
  const dirs = [0, 1, 2].map(k => turn(next, base, s * linU(next, [0.5, 1]) + 1e-3 * k));
  const V = dirs.map(d => f3(add(c, d, R)));
  const bend = next() < 0.2;
  const codes = dirs.map(d => encodeNormal(bend ? turn(next, d, linU(next, [0, 0.2])) : d));
  const N = codes.map(decodeNormal);
  let u = next(), v = next();
  if (u + v > 1) [u, v] = [1 - u, 1 - v];
  [u, v] = [Math.fround(u), Math.fround(v)];
  const w = 1 - u - v, P = f3(add(add(mul(V[0], w), V[1], u), V[2], v));
  let Ng = norm3(crs(add(V[1], V[0], -1), add(V[2], V[0], -1)));
  if (dot3(Ng, base) < 0) Ng = mul(Ng, -1);
  let Ns = norm3(add(add(mul(N[0], w), N[1], u), N[2], v));
  if (next() < 0.25) [Ng, Ns] = [mul(Ng, -1), mul(Ns, -1)];
  const L = next() < 0.6 ? turn(next, Ns, Math.acos(linU(next, [-0.2, 0.3]))) : unit(next);
  const r = next(), cutoff = r < 0.7 ? 0.1 : r < 0.85 ? logU(next, [0.01, 0.5]) : 0;
  return { V0: V[0], V1: V[1], V2: V[2], N0: N[0], N1: N[1], N2: N[2], codes: codes.flat(), u, v, P, N: f3(Ns), Ng: f3(Ng), L, cutoff };
}
const TRI_V = [['V0', 'vec3f'], ['V1', 'vec3f'], ['V2', 'vec3f'], ['N0', 'vec3f'], ['N1', 'vec3f'], ['N2', 'vec3f']];
const CODES = [['c0x', 'f32'], ['c0y', 'f32'], ['c1x', 'f32'], ['c1y', 'f32'], ['c2x', 'f32'], ['c2y', 'f32']];
const withCodes = g => ({ ...g, c0x: g.codes[0], c0y: g.codes[1], c1x: g.codes[2], c1y: g.codes[3], c2x: g.codes[4], c2y: g.codes[5] });
FUNCTIONS.push(
  // 采样点、方向的分量是量级到 7 的数相减（圆盘那一支还带显卡 cos、sin 约 2e-7 的绝对误差乘半径），abs 给在分量上
  light('point_light_sample', [['co', 'vec3f'], ['radius', 'f32'], ['eval_fac', 'f32'], ['rand', 'vec2f'], ['P', 'vec3f']], { P: 3, Ng: 3, t: 1, D: 3, pdf: 1, eval_fac: 1 }, 32 * ULP1, {
    gen: next => ({ ...pointGeom(next), rand: [next(), next()] }),
    branch: i => (i[3] > 0 ? '圆盘' : '灯心'),
  }),
  // 射线打向圆盘上的一点（半径 0 的组打向灯心），一成的组 t 是 FLT_MAX（Cycles 不算密度那一支）
  light('point_light_eval_from_intersection', [['ray_P', 'vec3f'], ['ray_D', 'vec3f'], ['t', 'f32'], ['co', 'vec3f'], ['radius', 'f32'], ['eval_fac', 'f32']], { eval_fac: 1, pdf: 1 }, 0, {
    gen: next => {
      const g = pointGeom(next), lightN = norm3(add(g.P, g.co, -1)), a = norm3(crs(lightN, Math.abs(lightN[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0])), b = crs(lightN, a);
      const rr = g.radius * Math.sqrt(next()), phi = 2 * Math.PI * next(), Q = add(add(g.co, a, rr * Math.cos(phi)), b, rr * Math.sin(phi));
      const d = add(Q, g.P, -1), t = Math.hypot(...d);
      return { ray_P: g.P, ray_D: mul(d, 1 / t), t: next() < 0.1 ? F32_MAX : t, co: g.co, radius: g.radius, eval_fac: g.eval_fac };
    },
    branch: i => (i[6] > 1e38 ? 't 是 FLT_MAX' : i[10] > 0 ? '圆盘' : '灯心'),
  }),
  // 1 − cos 半角：一成半是 0（张角 0：锥退化成一个方向），其余在 1e-6 到 1 里对数均匀（半角约 0.08° 到 90°）。方向分量量级 1，
  // 圆盘采样的 cos、sin 误差乘上 √(2·one_minus_cosangle)
  light('sun_light_sample', [['co', 'vec3f'], ['one_minus_cosangle', 'f32'], ['eval_fac', 'f32'], ['rand', 'vec2f']], { P: 3, Ng: 3, t: 1, D: 3, pdf: 1, eval_fac: 1 }, 32 * ULP1, {
    gen: next => ({ co: unit(next), one_minus_cosangle: next() < 0.15 ? 0 : logU(next, [1e-6, 1]), eval_fac: logU(next, [1e-3, 1]), rand: [next(), next()] }),
    branch: i => (i[3] > 0 ? '锥' : '张角 0'),
  }),
  // 半角一成是 0，其余在 1e-4 到 1.5 弧度里对数均匀；方向是 −co 转开 0 到 2 倍半角。离边界太近的不比（SUN_EDGE）
  light('sun_light_eval_from_intersection', [['co', 'vec3f'], ['angle', 'f32'], ['eval_fac', 'f32'], ['pdf', 'f32'], ['ray_D', 'vec3f']], { eval_fac: 1, pdf: 1 }, 0, {
    gen: next => {
      const co = unit(next), angle = next() < 0.1 ? 0 : logU(next, [1e-4, 1.5]), theta = angle * linU(next, [0, 2]);
      return { co, angle, eval_fac: logU(next, [1e-3, 1]), pdf: logU(next, [1e-3, 1e5]), ray_D: turn(next, mul(co, -1), theta) };
    },
    branch: i => (i[3] === 0 ? '张角 0' : sunTheta(i) > i[3] ? '盘外' : '盘里'),
    skip: (ref, test, i) => i[3] > 0 && SUN_EDGE(i[3], sunTheta(i)),
  }),
  // 偏移 n·h：h 是顶点差与角法线差的点积组合，量级到 R·s² ≈ 0.3；顶点坐标量级到 4，差的舍入约 ULP(4)，abs 给在分量上
  light('shadow_ray_smooth_surface_offset', [...TRI_V, ...CODES, ['u', 'f32'], ['v', 'f32'], ['Ng', 'vec3f']], 3, 32 * 4 * ULP1, {
    gen: next => { const g = withCodes(smoothGeom(next)); return { ...g, Ng: next() < 0.5 ? g.Ng : mul(g.Ng, -1) }; },
    call: a => `shadow_ray_smooth_surface_offset(${[...a.slice(0, 6), a[12], a[13], a[14]].join(', ')})`,
    branch: i => (dot3(add(add(mul(at(i, 9), 1 - i[24] - i[25]), at(i, 12), i[24]), at(i, 15), i[25]), at(i, 26)) > 0 ? '法线同侧' : '法线翻过'),
  }),
  // 挪过的起点 = sd.P + 偏移·挪的份额；sd.P 量级到 4。L 贴着 N 或 Ng 的面（余弦不到 1e-5）的组不比：transmit 与 skip_self 两个判断
  // 在那里两边可能一边判正一边判负
  light('shadow_ray_offset', [['sd_P', 'vec3f'], ['sd_N', 'vec3f'], ['sd_Ng', 'vec3f'], ['L', 'vec3f'], ['cutoff', 'f32'], ...TRI_V, ...CODES, ['u', 'f32'], ['v', 'f32']], { P: 3, skip_self: 1 }, 32 * 4 * ULP1, {
    gen: next => { const g = withCodes(smoothGeom(next)); return { ...g, sd_P: g.P, sd_N: g.N, sd_Ng: g.Ng }; },
    call: a => `shadow_ray_offset(${a[0]}, ${a[1]}, ${a[2]}, ${a[3]}, true, ${a[4]}, ${a.slice(5, 11).join(', ')}, ${a[17]}, ${a[18]})`,
    branch: i => { const NL = dot3(at(i, 3), at(i, 9)); return i[12] === 0 ? '不挪（cutoff 0）' : Math.abs(NL) < i[12] ? '贴着明暗交界线' : '离交界线远'; },
    skip: (ref, test, i) => Math.abs(dot3(at(i, 3), at(i, 9))) < 1e-5 || Math.abs(dot3(at(i, 6), at(i, 9))) < 1e-5,
  }),
);

// ------------------------------------------------------------------------------------------------
// 材质节点的数学（shaders/svm.wgsl，照 kernel/svm/ 移植）。节点图编译器（path/src/nodegraph.rs）编出来的代码调的就是这些函数。
// 标准答案在 cycles/ref_svm.h：svm_math、svm_mix_clamped_factor、linear_rgb_to_gray 直接调；Map Range 与 Clamp 是节点函数，
// 输入编成常数后调真的 svm_node_map_range、svm_node_clamp。
const SVM = SHADERS[5];
const svm = (name, inputs, out, abs, more) => entry(name, inputs, out, abs, { file: SVM, ...more });
const ABC = [['a', 'f32', [-4, 4]], ['b', 'f32', [-4, 4]], ['c', 'f32', [-4, 4]]];
// NodeMathType 的数值（与 svm.wgsl、node-caps.json 相同）。power：底数为负时指数是整数才有值，随机的浮点数几乎碰不到整数，
// 所以一半的组把指数取整；compare：b 取在 a 附近、c 是容差，两种结果都出现。multiply_add 的 a·b + c 在显卡上可能合成 FMA，
// 结果接近 0 时与 CPU 差到 a·b 量级（16）上的末位，给 4 个末位的绝对容差；别的运算是单步的精确运算，或没有相减抵消。
const MATH = { add: 0, subtract: 1, multiply: 2, divide: 3, power: 10, minimum: 12, maximum: 13, less_than: 15, greater_than: 16, absolute: 18, floor: 20, ceil: 21, fraction: 22, sqrt: 23, sign: 25, compare: 35, multiply_add: 36 };
const MATH_GEN = {
  power: next => { const b = linU(next, [-3, 3]); return { a: linU(next, [-4, 4]), b: next() < 0.5 ? Math.round(b) : b, c: 0 }; },
  compare: next => { const a = linU(next, [-4, 4]); return { a, b: next() < 0.1 ? a : a + linU(next, [-0.5, 0.5]), c: linU(next, [-0.1, 0.5]) }; },
};
// Map Range：from_min、from_max 相隔至少 0.25（哪个大都有），另有 1/16 的组两者相等（结果是 0）。|factor| 不超过 10、
// to 的跨度不超过 4：to_min + factor·(to_max − to_min) 可能合成 FMA，绝对容差取 64 这个量级上的 4 个末位；
// 两种平滑阶梯的 factor 在 0 到 1，取 4 这个量级上的 4 个末位；更平滑的那个多项式里 x·6 − 15 再加 10 另有两处相减，取 8 这个量级。
const rangeGen = next => {
  const lo = linU(next, [-1, 0.75]), hi = lo + linU(next, [0.25, 1 - lo]), eq = next() < 1 / 16, flip = next() < 0.5;
  return { value: linU(next, [-1.5, 1.5]), from_min: flip ? hi : lo, from_max: eq ? (flip ? hi : lo) : flip ? lo : hi, to_min: linU(next, [-2, 2]), to_max: linU(next, [-2, 2]) };
};
const RANGE = [['value', 'f32'], ['from_min', 'f32'], ['from_max', 'f32'], ['to_min', 'f32'], ['to_max', 'f32']];
const MIX = [['fac', 'f32', [-0.5, 1.5]], ['col1', 'vec3f', [0, 2]], ['col2', 'vec3f', [0, 2]]];
const MIX_F = [['fac', 'f32', [-0.5, 1.5]], ['a', 'f32', [-2, 2]], ['b', 'f32', [-2, 2]]];
const MIX_V = [['fac', 'f32', [-0.5, 1.5]], ['a', 'vec3f', [-2, 2]], ['b', 'vec3f', [-2, 2]]];
const V5_MIX = [-5, 5];
FUNCTIONS.push(
  ...Object.entries(MATH).map(([op, code]) => svm(`svm_math_${op}`, ABC, 1, op === 'multiply_add' ? 4 * 16 * ULP1 : 0, { wgsl: 'svm_math', call: a => `svm_math(${code}u, ${a.join(', ')})`, ...(MATH_GEN[op] ? { gen: MATH_GEN[op] } : {}) })),
  svm('svm_node_math_clamped', ABC, 1, 4 * 16 * ULP1, { wgsl: 'svm_node_math', call: a => `svm_node_math(${MATH.multiply_add}u, true, ${a.join(', ')})` }),
  svm('svm_clamp_minmax', [['value', 'f32', [-2, 2]], ['mn', 'f32', [-1, 1]], ['mx', 'f32', [-1, 1]]], 1, 0, { wgsl: 'svm_clamp', call: a => `svm_clamp(0u, ${a.join(', ')})` }),
  svm('svm_clamp_range', [['value', 'f32', [-2, 2]], ['mn', 'f32', [-1, 1]], ['mx', 'f32', [-1, 1]]], 1, 0, { wgsl: 'svm_clamp', call: a => `svm_clamp(1u, ${a.join(', ')})` }),
  svm('svm_map_range_linear', RANGE, 1, 4 * 64 * ULP1, { wgsl: 'svm_map_range', call: a => `svm_map_range(0u, ${a.join(', ')})`, gen: rangeGen }),
  svm('svm_map_range_smoothstep', RANGE, 1, 4 * 4 * ULP1, { wgsl: 'svm_map_range', call: a => `svm_map_range(2u, ${a.join(', ')})`, gen: rangeGen }),
  svm('svm_map_range_smootherstep', RANGE, 1, 4 * 8 * ULP1, { wgsl: 'svm_map_range', call: a => `svm_map_range(3u, ${a.join(', ')})`, gen: rangeGen }),
  svm('svm_node_map_range_clamped', RANGE, 1, 4 * 64 * ULP1, { wgsl: 'svm_node_map_range', call: a => `svm_node_map_range(0u, true, ${a.join(', ')})`, gen: rangeGen }),
  // 系数取到 0 到 1 之外：节点先把它夹回去。a + t·(b − a) 同样可能合成 FMA，量级 2
  // 旧版 MixRGB（svm_node_mix_blend，转发）与新版 Mix 的颜色调同一个函数：MixRGB 总夹系数，夹取那个开关夹结果；新版两个开关各管一样
  svm('svm_node_mix_blend', MIX, 3, 4 * 2 * ULP1, { call: a => `svm_node_mix_blend(false, ${a.join(', ')})` }),
  svm('svm_node_mix_blend_clamped', MIX, 3, 4 * 2 * ULP1, { wgsl: 'svm_node_mix_blend', call: a => `svm_node_mix_blend(true, ${a.join(', ')})` }),
  svm('svm_node_mix_color', MIX, 3, 4 * 2 * ULP1, { call: a => `svm_node_mix_color(false, false, ${a.join(', ')})` }),
  svm('svm_node_mix_color_clamped', MIX, 3, 4 * 2 * ULP1, { wgsl: 'svm_node_mix_color', call: a => `svm_node_mix_color(true, true, ${a.join(', ')})` }),
  // 新版 Mix 的浮点与向量：a·(1 − t) + b·t，系数到 1.5、两头到 2，乘积到 3，后一步的加法可能合成 FMA，量级 4
  svm('svm_node_mix_float', MIX_F, 1, 4 * 4 * ULP1, { call: a => `svm_node_mix_float(false, ${a.join(', ')})` }),
  svm('svm_node_mix_float_clamped', MIX_F, 1, 4 * 4 * ULP1, { wgsl: 'svm_node_mix_float', call: a => `svm_node_mix_float(true, ${a.join(', ')})` }),
  svm('svm_node_mix_vector', MIX_V, 3, 4 * 4 * ULP1, { call: a => `svm_node_mix_vector(false, ${a.join(', ')})` }),
  svm('svm_node_mix_vector_clamped', MIX_V, 3, 4 * 4 * ULP1, { wgsl: 'svm_node_mix_vector', call: a => `svm_node_mix_vector(true, ${a.join(', ')})` }),
  // 拆合向量只搬数，逐位相同
  ...['x', 'y', 'z'].map((c, k) => svm(`svm_node_separate_vector_${c}`, [['v', 'vec3f', V5_MIX]], 1, 0, { wgsl: 'svm_node_separate_vector', call: ([v]) => `svm_node_separate_vector(${k}u, ${v})` })),
  svm('svm_node_combine_vector', [['x', 'f32', V5_MIX], ['y', 'f32', V5_MIX], ['z', 'f32', V5_MIX]], 3, 0),
  svm('svm_convert_color_to_float', [['c', 'vec3f', [0, 4]]], 1, 0),
);

// 第二批（坐标、Mapping、噪声、色带、向量数学、相机数据、凹凸）。标准答案同在 cycles/ref_svm.h：紧凑微分、Mapping、向量数学、
// 色带的查表直接调；坐标、噪声、相机、凹凸是节点函数，填一个着色点或把输入编成常数后调真的 svm_node_*。
const V5 = [-5, 5];
const PI = Math.PI;
const dirU = (next, range) => { const z = linU(next, range), phi = 2 * Math.PI * next(), r = Math.sqrt(1 - z * z); return [r * Math.cos(phi), r * Math.sin(phi), z]; };
// 噪声：坐标 |vector·scale| 到 500，最高一个倍频再乘 lacunarity 的 15 次方，到 1e9 上下，走得到 snoise_3d 的 fmod 与
// 「超过 1e6 加 0.5」两支；detail 取到 0 到 15 之外（节点先夹）。
// 扭曲（distortion ≠ 0）单独一项，detail 只取到 2：扭曲后的坐标两边会差一个末位（扭曲量本身是一次噪声，显卡上可能合成 FMA），
// 第 k 个倍频把它放大 lacunarity^k 倍，倍频一高就落到另一组格点上、结果整个不同（Cycles 自己在处理器与显卡之间也是这样），
// 不是移植的差别。【实测】2026-12-01 detail 放开到 16：苹果显卡不合格 1738 组、RTX 5090 1703 组，最大相对差都是 9.48e-2，全在 detail 大于 2 处。
// 这一项的 abs：坐标量级 512 上的 1 个末位，乘噪声的梯度（单位长度上不超过 2）。
// 不归一的那一项是各倍频的和，最多 16 项、量级 16，有正负相消，abs 取 16 上的 4 个末位。
const noiseGen = twist => next => ({
  vector: [0, 1, 2].map(() => linU(next, [-10, 10])),
  scale: linU(next, [0.1, 50]),
  detail: twist ? linU(next, [-1, 2]) : linU(next, [-1, 16]),
  roughness: linU(next, [-0.2, 1]),
  lacunarity: linU(next, [1, 3]),
  distortion: twist ? linU(next, [-1, 1]) : 0,
});
// 高倍频坐标到 1e9，Cycles 的 snoise_3d 先 fmod 到 1e5 以内：标准答案程序走显卡内核那一支的精确 fmodf（cycles/shim/util/optimization.h）。
// Cycles 开 SSE 的处理器构建是 a − trunc(a / b)·b、乘积先舍入，坐标上亿时差出几十、落到别的格点上，与任何显卡都对不上。
const NOISE = [['vector', 'vec3f'], ['scale', 'f32'], ['detail', 'f32'], ['roughness', 'f32'], ['lacunarity', 'f32'], ['distortion', 'f32']];
// 色带：两个色标从小到大，1/8 的组两个色标重合
const rampGen = next => {
  const a = next(), b = next() < 1 / 8 ? a : next();
  return { fac: linU(next, [-0.25, 1.25]), p0: Math.min(a, b), c0: [next(), next(), next()], p1: Math.max(a, b), c1: [next(), next(), next()] };
};
const RAMP = [['fac', 'f32'], ['p0', 'f32'], ['c0', 'vec3f'], ['p1', 'f32'], ['c1', 'vec3f']];
// 多色标色带（2..16 色标）：随机选 2..16 个色标（覆盖 2/3/4/5/8/12/16 与重合色标），末端以最后一个色标补齐至 16 个 vec4f；
// ref 一侧只按 count 读真实色标，WGSL 一侧不接 count 直接展平求值，同时检验补齐等价性与重合色标次序。
const RAMP16_COUNTS = [2, 3, 4, 5, 6, 8, 12, 16];
const RAMP16 = [['fac', 'f32'], ['count', 'f32'], ...Array.from({ length: 16 }, (_, k) => [`s${k}`, 'vec4f'])];
const ramp16Gen = next => {
  const count = RAMP16_COUNTS[Math.floor(next() * RAMP16_COUNTS.length)];
  const pos = Array.from({ length: count }, () => next()).sort((a, b) => a - b);
  // 1/3 的组人为制造至少一对重合色标（覆盖首、中、尾重合，其中一半精确落在表格 k/256 上以检验严格 > 判据防 0/0），
  // 并把部分 fac 直接落在重合色标位置上
  const dup = next() < 1 / 3 && count >= 3;
  let dupIdx = Math.min(2, count - 1);
  if (dup) {
    dupIdx = Math.floor(next() * (count - 1));
    if (next() < 0.5) {
      const lo = dupIdx > 0 ? pos[dupIdx - 1] : 0;
      const hi = dupIdx + 2 < count ? pos[dupIdx + 2] : 1;
      const kLo = Math.ceil(lo * 256), kHi = Math.floor(hi * 256);
      if (kLo <= kHi) {
        const p = Math.fround((kLo + Math.floor(next() * (kHi - kLo + 1))) / 256);
        if (p >= Math.fround(lo) && p <= Math.fround(hi)) pos[dupIdx] = p;
      }
    }
    pos[dupIdx + 1] = pos[dupIdx];
  }
  const uFac = next();
  const fac = uFac < 0.1 ? linU(next, [-0.3, -1e-4])
    : uFac < 0.2 ? linU(next, [1.0001, 1.3])
    : (dup && uFac < 0.55) ? pos[dupIdx]
    : linU(next, [0, 1]);
  const stops = Array.from({ length: count }, (_, k) => [next(), next(), next(), pos[k]]);
  const out = { fac, count };
  for (let k = 0; k < 16; k++) out[`s${k}`] = stops[Math.min(k, count - 1)];
  return out;
};
const widenGen = next => {
  const prev_dD = next() < 0.1 ? 0 : logU(next, [1e-5, 0.5]);
  const ur = next();
  const avg_r2 = ur < 0.2 ? 0 : ur < 0.4 ? 1 : logU(next, [1e-6, 1]);
  const uf = next();
  const fg_inv = uf < 0.2 ? 0 : uf < 0.6 ? linU(next, [1, 10]) : linU(next, [0.2, 1]);
  return { prev_dD, avg_r2, fg_inv };
};
const roughSqGen = next => {
  const u = next();
  const mode = u < 0.25 ? 0 : u < 0.5 ? 1 : 2;
  const ax = logU(next, [1e-4, 1]);
  const ay = next() < 0.5 ? ax : logU(next, [1e-4, 1]);
  return { mode, ax, ay };
};
// 凹凸：高度在 h_c 附近、偏一点。着色法线 N 在几何法线 Ng 附近（Ng 加一个每分量不过 0.5 的扰动再单位化，夹角不到 60°）：
// N 与 Ng 垂直时 det = dot(N, dx × dy) 趋于 0、符号随舍入翻，结果病态，实际网格上的插值法线不会偏到那里。
const bumpGen = next => {
  const h = linU(next, [-1, 1]), Ng = dirU(next, [-1, 1]);
  const m = Ng.map(c => c + linU(next, [-0.5, 0.5])), l = Math.hypot(...m);
  return { N: m.map(c => c / l), Ng, dP: logU(next, [1e-4, 1e-1]), h_c: h, h_x: h + linU(next, [-0.05, 0.05]), h_y: h + linU(next, [-0.05, 0.05]), strength: linU(next, [-0.5, 1.5]), scale: linU(next, [0, 0.5]), filter_width: linU(next, [0.05, 1]) };
};
const BUMP = [['N', 'dir'], ['Ng', 'dir'], ['dP', 'f32'], ['h_c', 'f32'], ['h_x', 'f32'], ['h_y', 'f32'], ['strength', 'f32'], ['scale', 'f32'], ['filter_width', 'f32']];
const TEXCO = [['P', 'vec3f', [-10, 10]], ['dx', 'vec3f', [-0.1, 0.1]], ['dy', 'vec3f', [-0.1, 0.1]], ['bump_filter_width', 'f32', [0, 1]]];
FUNCTIONS.push(
  // 切向量由法线的两分量相减再单位化得来（make_orthonormals），分量接近 0 时相消，量级 1
  svm('differential_from_compact', [['D', 'dir', [-1, 1]], ['dD', 'f32', [0, 1]]], { dx: 3, dy: 3 }, 4 * ULP1),
  svm('differential_transfer_compact', [['ray_dP', 'f32', [0, 0.5]], ['ray_dD', 'f32', [0, 0.5]], ['ray_t', 'f32', [0, 50]]], 1, 0),
  svm('bsdf_widen_dD', [['prev_dD', 'f32'], ['avg_r2', 'f32'], ['fg_inv', 'f32']], 1, 0, {
    call: ([p, r2, fg]) => `bsdf_widen_dD(${p}, ${r2}, differential_widen_scale(${fg}))`,
    gen: widenGen,
    branch: i => (i[1] <= 0 ? '奇异保持' : i[2] <= 0 ? '滤光泽关不展宽' : i[1] >= 1 ? '漫反射展宽' : '光泽展宽'),
  }),
  svm('bsdf_specular_roughness_squared', [['mode', 'f32'], ['ax', 'f32'], ['ay', 'f32']], 1, 0, {
    call: ([m, ax, ay]) => `bsdf_specular_roughness_squared(select(select(LABEL_GLOSSY, LABEL_DIFFUSE, ${m} == 1.0), LABEL_SINGULAR, ${m} == 0.0), sqrt(vec2f(${ax}, ${ay})))`,
    gen: roughSqGen,
    branch: i => (i[0] === 0 ? '奇异归零' : i[0] === 1 ? '漫反射为1' : '微表面αx·αy'),
  }),
  // 坐标加偏移，结果接近 0 时相消，量级 16
  svm('svm_texco_bump_offset_dx', TEXCO, 3, 4 * 16 * ULP1, { wgsl: 'svm_texco_bump_offset', call: ([P, dx, dy, fw]) => `svm_texco_bump_offset(${P}, ${dx}, ${dy}, 1u, ${fw})` }),
  svm('svm_texco_bump_offset_dy', TEXCO, 3, 4 * 16 * ULP1, { wgsl: 'svm_texco_bump_offset', call: ([P, dx, dy, fw]) => `svm_texco_bump_offset(${P}, ${dx}, ${dy}, 2u, ${fw})` }),
  // 三项乘积相加再加平移，各项到 10、平移到 5，相消处量级 16
  // 【实测】2026-12-01 所需 abs：苹果 M5 Pro 1.55e-6，RTX 5090 3.98e-6（原登记 4·16 个 ULP 即 7.63e-6，5090 超过它的一半）；
  // 补做校准取 128 个 ULP（1.53e-5），是两台实测最大值的 3.8 倍
  svm('svm_mapping_point', [['vector', 'vec3f', V5], ['location', 'vec3f', V5], ['rotation', 'vec3f', [-PI, PI]], ['scale', 'vec3f', [-2, 2]]], 3, 128 * ULP1),
  svm('svm_node_tex_noise_fbm_3d', NOISE, 1, 0, { call: a => `svm_node_tex_noise_fbm_3d(${a.join(', ')}, true)`, gen: noiseGen(false) }),
  svm('svm_node_tex_noise_fbm_3d_raw', NOISE, 1, 4 * 16 * ULP1, { wgsl: 'svm_node_tex_noise_fbm_3d', call: a => `svm_node_tex_noise_fbm_3d(${a.join(', ')}, false)`, gen: noiseGen(false) }),
  svm('svm_node_tex_noise_fbm_3d_distorted', NOISE, 1, 512 * ULP1 * 2, { wgsl: 'svm_node_tex_noise_fbm_3d', call: a => `svm_node_tex_noise_fbm_3d(${a.join(', ')}, true)`, gen: noiseGen(true) }),
  svm('svm_rgb_ramp_linear2', RAMP, 3, 0, { gen: rampGen }),
  svm('svm_rgb_ramp_linear16', RAMP16, 3, 0, {
    n: 200_000,
    call: ([fac, _cnt, ...stops]) => `svm_rgb_ramp_linear16(${fac}, ${stops.join(', ')})`,
    gen: ramp16Gen,
    branch: i => (i[0] < 0 ? 'fac<0夹取' : i[0] > 1 ? 'fac>1夹取' : i[1] >= 8 ? '8..16色标' : '2..6色标'),
  }),
  svm('svm_vector_math_multiply', [['a', 'vec3f', V5], ['b', 'vec3f', V5]], 3, 0, { wgsl: 'svm_vector_math_vector', call: a => `svm_vector_math_vector(2u, ${a.join(', ')})` }),
  svm('svm_vector_math_length', [['a', 'vec3f', V5], ['b', 'vec3f', V5]], 1, 0, { wgsl: 'svm_vector_math_value', call: a => `svm_vector_math_value(9u, ${a.join(', ')})` }),
  // 相机矩阵带转动：Cycles 用 worldtocamera 变到相机空间再取长度，我方取到相机位置的距离；转动不改长度
  svm('svm_camera_view_distance', [['P', 'vec3f', [-20, 20]], ['camera_position', 'vec3f', [-20, 20]], ['camera_rotation', 'vec3f', [-PI, PI]]], 1, 0, { call: ([P, c]) => `svm_camera_view_distance(${P}, ${c})` }),
  // 结果是单位向量，分量接近 0 时相消，量级 1
  svm('svm_node_set_bump', BUMP, 3, 4 * ULP1, { call: ([N, Ng, dP, hc, hx, hy, s, d, fw]) => `svm_node_set_bump(${N}, ${Ng}, ${dP}, ${hc}, ${hx}, ${hy}, ${s}, ${d}, false, ${fw})`, gen: bumpGen }),
  svm('svm_node_set_bump_inverted', BUMP, 3, 4 * ULP1, { wgsl: 'svm_node_set_bump', call: ([N, Ng, dP, hc, hx, hy, s, d, fw]) => `svm_node_set_bump(${N}, ${Ng}, ${dP}, ${hc}, ${hx}, ${hy}, ${s}, ${d}, true, ${fw})`, gen: bumpGen }),
  svm('svm_node_set_bump_linked_normal', BUMP, 3, 4 * ULP1, { wgsl: 'svm_node_set_bump', call: ([N, Ng, dP, hc, hx, hy, s, d, fw]) => `svm_node_set_bump(${N}, ${Ng}, ${dP}, ${hc}, ${hx}, ${hy}, ${s}, ${d}, false, ${fw})`, gen: bumpGen }),
);

// 第四批（波纹、Voronoi 三维 F1、层权重、几何法线）。标准答案同在 cycles/ref_svm.h：调 wave.h、voronoi.h、fresnel.h、geometry.h 的
// 真节点函数，坐标放在栈上、其余输入编成常数。
// 波纹：坐标乘缩放到 6 以内，n 到 20·6·√3 上下；sin 的实参在 200 以内，n 的末位（约 1.5e-5）乘导数 0.5 是结果的误差量级。
// 锯齿在 n / 2π 落在整数上时跳一整格，两边舍入不同就差 1：那一小段不比（skip，按输入在双精度下离整数多近判；上限 0.03%）
const WAVE = [['co', 'vec3f', [-2, 2]], ['scale', 'f32', [0.1, 3]], ['distortion', 'f32'], ['detail', 'f32', [0, 4]], ['dscale', 'f32', [0.5, 3]], ['droughness', 'f32', [0, 1]], ['phase', 'f32', [-3, 3]]];
// 扭曲那一项的细节取到能力表的上限 31：扭曲量是一次分形噪声，第 k 层把坐标的末位放大 2^k 倍，坐标 (co·scale + 1e-6)·0.999999·dscale
// 差一个末位就落到别的格点上、两边整个不同。显卡编译器原本会把这几步合成 FMA 或重排结合次序（svm.wgsl 的 pin_rounding），挡住之后
// 照 Cycles 一步一舍入，细节到 31 也逐组对得上（【实测】2026-12-02 苹果 M5 Pro：挡住之前细节放到 31 时 20 万组里 5 万组不合格，
// 之后 0 组；之前只取到 4）。倍频数数到 31 的那一层另由 noise_fbm_3d_wave 两项单独比（坐标直接给，层层乘 2 是精确的）
const waveGen = twist => next => ({ co: [0, 1, 2].map(() => linU(next, [-2, 2])), scale: linU(next, [0.1, 3]), distortion: twist ? linU(next, [-2, 2]) : 0, detail: linU(next, twist ? [0, 31] : [0, 4]), dscale: linU(next, [0.5, 3]), droughness: linU(next, [0, 1]), phase: linU(next, [-3, 3]) });
const WAVE_CODES = { bands_x: [0, 0, 0, 0], bands_y: [0, 1, 0, 0], bands_z: [0, 2, 0, 0], bands_diagonal: [0, 3, 0, 0], rings_x: [1, 0, 0, 0], rings_y: [1, 0, 1, 0], rings_z: [1, 0, 2, 0], rings_spherical: [1, 0, 3, 0], saw: [0, 0, 0, 1], tri: [0, 0, 0, 2], distorted: [0, 2, 0, 0] };
const sawEdge = i => { const p = (i[0] * i[3] + 0.000001) * 0.999999, m = (p * 20 + i[8]) / (2 * Math.PI); return Math.abs(m - Math.round(m)) < 1e-4; };
// Voronoi：坐标乘缩放到 24 以内，最高倍频再乘 lacunarity 的 3 次方；距离、颜色、位置三个输出（颜色是格点的哈希，整组要么对、要么差到别的格）
const VORONOI = [['vector', 'vec3f', [-3, 3]], ['scale', 'f32', [0.5, 8]], ['detail', 'f32', [0, 3]], ['roughness', 'f32', [0, 1]], ['lacunarity', 'f32', [1.5, 3]], ['randomness', 'f32', [0, 1]]];
const VORONOI_OUT = { distance: 1, color: 3, position: 3 };
// 距离与颜色靠相对容差；位置是格点坐标加哈希再除以缩放，分量接近 0 时相消，量级 4 上取 4 个末位
// 【实测】2026-12-01 苹果 M5 Pro 上六项所需 abs 最大 8.6e-8（位置分量），登记的是它的 22 倍
const VORONOI_ABS = 4 * 4 * ULP1;
// 两个特征点离着色点几乎一样远时，哪个算最近取决于末位（点的位置是格点加哈希乘随机度，显卡上可能合成 FMA），两边取到不同的格。
// 判「近等距」只看标准答案一侧：照 voronoi.h 在单精度下重算每个倍频 27 个候选点到着色点的距离，最近两个的差不超过这一层坐标
// 量级上 VORONOI_TIE_ULPS 个末位（格内坐标由这一层的坐标减去取整得来，精度就是坐标的末位；高倍频坐标到几百，末位到 3e-5）时，
// 这一组的颜色与位置不比（exempt），距离照比
// （等距的两点距离相同）。只在这种组里豁免，上限 0.1%（skipMax）；颜色全黑、位置换轴、选错格、少一层、不归一这几种改错都过不了（negatives）
const VORONOI_TIE_ULPS = 8;
const f32 = Math.fround;
const pcg3 = (x, y, z) => {
  let a = (Math.imul(x, 1664525) + 1013904223) | 0, b = (Math.imul(y, 1664525) + 1013904223) | 0, c = (Math.imul(z, 1664525) + 1013904223) | 0;
  a = (a + Math.imul(b, c)) | 0; b = (b + Math.imul(c, a)) | 0; c = (c + Math.imul(a, b)) | 0;
  a ^= a >> 16; b ^= b >> 16; c ^= c >> 16;
  a = (a + Math.imul(b, c)) | 0; b = (b + Math.imul(c, a)) | 0; c = (c + Math.imul(a, b)) | 0;
  return [a & 0x7fffffff, b & 0x7fffffff, c & 0x7fffffff].map(h => f32(f32(h) * 2 ** -31));
};
const voronoiDistance = (metric, d) => (metric === 0 ? Math.hypot(d[0], d[1], d[2]) : metric === 1 ? Math.abs(d[0]) + Math.abs(d[1]) + Math.abs(d[2]) : Math.max(...d.map(Math.abs)));
/** 这一组（照 svm_voronoi_f1_3d 的倍频次序）有没有哪个算进结果的倍频最近两点近等距 */
const voronoiNearTie = metric => i => {
  const detail = Math.min(Math.max(i[4], 0), 15), roughness = Math.min(Math.max(i[5], 0), 1), randomness = Math.min(Math.max(i[7], 0), 1);
  const coord = [0, 1, 2].map(k => f32(i[k] * i[3]));
  // 算进结果的倍频：细节或粗糙度为 0 时只有第一层，否则 0 到 ceil(detail) 每层都算（最后一层不满一层时按余数混进去）
  const octaves = detail === 0 || roughness === 0 ? 1 : Math.ceil(detail) + 1;
  let fscale = 1;
  for (let o = 0; o < octaves; o++) {
    const c = coord.map(x => f32(x * fscale)), cell = c.map(Math.floor), local = c.map((x, k) => f32(x - cell[k]));
    let d1 = Infinity, d2 = Infinity;
    for (let z = -1; z <= 1; z++) for (let y = -1; y <= 1; y++) for (let x = -1; x <= 1; x++) {
      const h = pcg3(cell[0] + x, cell[1] + y, cell[2] + z), p = [x, y, z].map((q, k) => f32(q + f32(h[k] * randomness)));
      const d = voronoiDistance(metric, p.map((q, k) => q - local[k]));
      if (d < d1) { d2 = d1; d1 = d; } else if (d < d2) d2 = d;
    }
    if (d2 - d1 <= VORONOI_TIE_ULPS * ulpOf(Math.max(...c.map(Math.abs), 1))) return true;
    fscale = f32(fscale * i[6]);
  }
  return false;
};
const VORONOI_NEGATIVES = [
  { from: 'o.color = hash_int3_to_float3(cell + target_offset);', to: 'o.color = vec3f(0.0);', why: '颜色全黑' },
  { from: 'o.position = target_position + cell_f;', to: 'o.position = (target_position + cell_f).yxz;', why: '位置交换 X 与 Y' },
  { from: 'o.color = hash_int3_to_float3(cell + target_offset);', to: 'o.color = hash_int3_to_float3(cell + target_offset + vec3i(1, 0, 0));', why: '选错一格（颜色取了旁边那格）' },
  { from: 'let n = clamp(i32(ceil(detail)), 0, 15);', to: 'let n = clamp(i32(ceil(detail)) - 1, 0, 15);', why: '层级少算一层' },
];
const VORONOI_NO_NORMALIZE = { from: 'if (use_normalize) {\n    out.distance /= max_amplitude * max_distance;', to: 'if (false) {\n    out.distance /= max_amplitude * max_distance;', why: '归一关掉' };
// 层权重：法线、来路是任意单位向量；blend 取到 0 到 1 之外（节点先夹）；背面的组占一半
const LAYER = [['normal', 'dir'], ['wi', 'dir'], ['blend', 'f32'], ['backfacing', 'f32']];
// 菲涅耳一项在两处病态：来路贴着表面时 c = |wi·N| 是相消出来的小数，eta 很大时结果随 c 剧烈变；blend 贴近 0 时 eta 贴近 1，
// Cycles 原式的 eta² − 1 相消（最多差半个 [1, 2) 末位 2⁻²⁴，折成 η 是 2⁻²⁴ / (2η)；我方改用 (η − 1)(η + 1) 与 g − c = h/(g + c)
// 及 recip_rn 之后，1/η 与处理器逐位相同、不再丢末位）。在双精度下把 c 挪 2⁻²³（点积三项各一次舍入）、eta 挪 2⁻²⁴ / (2η)
// （标准答案一侧 η² − 1 自己的舍入），结果变化超过这一组判合格用的容差（1e-4·|结果| + abs）的组不比（skip）。
// 上限 0.1%（skipMax）；折射率下限夹错、η² − 1 多加 2⁻²³ 都过不了（negatives）。
// 结果在 0 到 1，量级 1 上保留 8 个末位（【实测】2026-12-02 苹果 M5 Pro、100 万组：所需 abs 7.63e-8，排除 0.0064%，
// 远低于 8 个末位的一半 4.77e-7；改算法之前曾到 4.9e-7）
const FRESNEL_ABS = 8 * ULP1;
const FRESNEL_H_OFF = { from: 'let h = (eta - 1.0) * (eta + 1.0);', to: 'let h = (eta - 1.0) * (eta + 1.0) + 1.1920929e-7;', why: 'η² − 1 多加 2⁻²³' };
const fresnelF = (cosi, eta) => { const c = Math.abs(cosi); let g = eta * eta - 1 + c * c; if (g <= 0) return 1; g = Math.sqrt(g); const A = (g - c) / (g + c), B = (c * (g + c) - 1) / (c * (g - c) + 1); return 0.5 * A * A * (1 + B * B); };
const fresnelIll = i => {
  const back = i[7] !== 0, c = i[0] * i[3] + i[1] * i[4] + i[2] * i[5], e = Math.max(1 - i[6], 1e-5), eta = back ? e : 1 / e;
  const de = 0.25 * ULP1 / eta, dc = ULP1, f = fresnelF(c, eta), tol = 1e-4 * Math.abs(f) + FRESNEL_ABS;
  return [[c + dc, eta], [c - dc, eta], [c, eta + de], [c, eta - de]].some(([a, b]) => Math.abs(fresnelF(a, b) - f) > tol);
};
const FACING_ABS = 64 * ULP1;
const facingF = (c, blend) => {
  if (blend === 0.5) return 1 - c;
  const b = Math.min(Math.max(blend, 0), 1 - 1e-5), k = b < 0.5 ? 2 * b : 0.5 / (1 - b);
  return 1 - c ** k;
};
const facingIll = i => {
  const c = Math.abs(i[0] * i[3] + i[1] * i[4] + i[2] * i[5]), f = facingF(c, i[6]);
  return [c + 2 ** -24, Math.max(c - 2 ** -24, 0)].some(x => Math.abs(facingF(Math.min(x, 1), i[6]) - f) > 1e-4 * Math.abs(f) + FACING_ABS);
};
const layerGen = next => ({ normal: dirU(next, [-1, 1]), wi: dirU(next, [-1, 1]), blend: next() < 1 / 16 ? 0.5 : linU(next, [-0.25, 1.25]), backfacing: next() < 0.5 ? 1 : 0 });
FUNCTIONS.push(
  ...Object.entries(WAVE_CODES).map(([k, [t, b, r, p]]) => svm(`svm_node_tex_wave_${k}`, WAVE, 1, 4 * 128 * ULP1, {
    wgsl: 'svm_node_tex_wave', call: a => `svm_node_tex_wave(${t}u, ${b}u, ${r}u, ${p}u, ${a.join(', ')})`, gen: waveGen(k === 'distorted'), ...(k === 'saw' ? { skip: (ref, test, i) => sawEdge(i), skipMax: 3e-4, negatives: [{ from: 'return m - floor(m);', to: 'return m - floor(m + 1e-3);', why: '锯齿在整数前 1e-3 处提前跳' }] } : {}),
  })),
  ...[['euclidean', 0], ['manhattan', 1], ['chebychev', 2]].flatMap(([m, code]) => [false, true].map(norm => svm(`svm_voronoi_f1_3d_${m}${norm ? '_normalized' : ''}`, VORONOI, VORONOI_OUT, VORONOI_ABS, {
    wgsl: 'svm_voronoi_f1_3d', call: a => `svm_voronoi_f1_3d(${code}u, ${norm}, ${a.join(', ')})`,
    exempt: (() => { const tie = voronoiNearTie(code); return (ref, test, i) => (tie(i) ? [1, 2, 3, 4, 5, 6] : null); })(), skipMax: 1e-3,
    negatives: [...VORONOI_NEGATIVES, ...(norm ? [VORONOI_NO_NORMALIZE] : [])],
  }))),
  // 波纹扭曲用的分形噪声：倍频数照 Cycles 的 float_to_int(detail) + 1 一直到能力表的上限 31（整数细节占 1/8，最后一层整层）；
  // 坐标到 5，第 31 层到 1e10（更大的坐标见下一项）。各层振幅相加，量级 1 上取 4 个末位
  svm('noise_fbm_3d_wave', [['p', 'vec3f'], ['detail', 'f32'], ['roughness', 'f32']], 1, 4 * ULP1, {
    wgsl: 'noise_fbm_3d',
    call: ([p, d, r]) => `noise_fbm_3d(${p}, ${d}, ${r}, 2.0, true, WAVE_MAX_OCTAVES)`,
    gen: next => ({ p: [0, 1, 2].map(() => linU(next, [-5, 5])), detail: next() < 1 / 8 ? Math.floor(linU(next, [0, 32])) : linU(next, [0, 31]), roughness: linU(next, [0, 1]) }),
  }),
  // 同一个分形噪声，坐标放大到 ±1 到 ±1e5（对数均匀）：第 31 层的坐标到 2e14，snoise_3d 取余时商远超 2^24（单步的 trunc(x / y)
  // 差出好几个 1，旧写法只补一次就错一整个 1e5，见 svm.wgsl 的 fmodf_ccl）。标准答案同上一项
  svm('noise_fbm_3d_wave_far', [['p', 'vec3f'], ['detail', 'f32'], ['roughness', 'f32']], 1, 4 * ULP1, {
    wgsl: 'noise_fbm_3d', ref: 'noise_fbm_3d_wave',
    call: ([p, d, r]) => `noise_fbm_3d(${p}, ${d}, ${r}, 2.0, true, WAVE_MAX_OCTAVES)`,
    gen: next => ({ p: [0, 1, 2].map(() => (next() < 0.5 ? -1 : 1) * logU(next, [1, 1e5])), detail: next() < 1 / 8 ? Math.floor(linU(next, [0, 32])) : linU(next, [0, 31]), roughness: linU(next, [0, 1]) }),
  }),
  // 旧场景包的负细节（扭曲开着、detail 不大于 −1）：Cycles 一层也不算、归一成 0/0；核心照旧版至少算一层（svm.wgsl 的 noise_fbm_3d），
  // 结果等于细节取小数部分时 Cycles 的结果，标准答案照这个换算（cycles/ref_svm.h 的 noise_fbm_3d_wave_legacy）。四分之一的组取 −1、−2、−3 整数
  svm('noise_fbm_3d_wave_legacy', [['p', 'vec3f'], ['detail', 'f32'], ['roughness', 'f32']], 1, 4 * ULP1, {
    wgsl: 'noise_fbm_3d',
    call: ([p, d, r]) => `noise_fbm_3d(${p}, ${d}, ${r}, 2.0, true, WAVE_MAX_OCTAVES)`,
    gen: next => ({ p: [0, 1, 2].map(() => linU(next, [-5, 5])), detail: next() < 1 / 4 ? -1 - Math.floor(next() * 3) : linU(next, [-3, 0]), roughness: linU(next, [0, 1]) }),
  }),
  // snoise_3d 的取余（C 的 fmodf 对 1e5，结果精确）：分量正负各半、绝对值在 1e-3 到 1e30 对数均匀，十六分之一取 1e5 的整数倍（余数为 0）。
  // 逐位相同
  svm('fmodf_ccl', [['x', 'vec3f']], 3, 0, {
    call: ([x]) => `fmodf_ccl(${x}, 100000.0)`, rel: 0,
    gen: next => ({ x: [0, 1, 2].map(() => (next() < 0.5 ? -1 : 1) * (next() < 1 / 16 ? Math.floor(logU(next, [1, 1e20])) * 1e5 : logU(next, [1e-3, 1e30]))) }),
  }),
  // 完整的波纹节点，细节到能力表的上限 31：Z 向条纹、坐标 (0.642, 0.213, 0.101)、缩放与细节缩放 50、扭曲 20、细节粗糙度 1（各层等重）。
  // 最后一层的 X 坐标约 3.4e12，取余应得 47168；单步约简的旧 fmodf_ccl 差一整个 1e5（单精度照式复算得 −52832）。坐标 p 不逐次落成
  // 单精度时，苹果显卡把 (y·0.999999)·dscale 重排、英伟达把 (x + 1e-6)·0.999999 拆成 FMA，X 差一个末位、第 31 层落到别的格点
  // （svm.wgsl 的 pin_rounding）。这两处有一处没修，Fac 就不是 Cycles 的 0.4781（【实测】两台显卡上修之前都是 0.1076）。
  // 专盯这组大缩放参数（svm_node_tex_wave_distorted 坐标范围较小，另由 noise_fbm_3d_wave_far 覆到大坐标）
  svm('svm_node_tex_wave_detail31', WAVE.map(([k, t]) => [k, t]), 1, 4 * 128 * ULP1, {
    wgsl: 'svm_node_tex_wave', ref: 'svm_node_tex_wave_distorted', n: 1, call: a => `svm_node_tex_wave(0u, 2u, 0u, 0u, ${a.join(', ')})`,
    gen: () => ({ co: [0.642, 0.213, 0.101], scale: 50, distortion: 20, detail: 31, dscale: 50, droughness: 1, phase: 0 }),
  }),
  svm('svm_layer_weight_fresnel', LAYER, 1, FRESNEL_ABS, { call: ([n, wi, blend, back]) => `svm_layer_weight_fresnel(${blend}, ${n}, ${wi}, ${back} != 0.0)`, gen: layerGen, skip: (ref, test, i) => fresnelIll(i), skipMax: 1e-3,
    negatives: [{ from: 'var eta = max(1.0 - blend, 1e-5);', to: 'var eta = max(1.0 - blend, 1e-4);', why: '折射率的下限夹错' }, FRESNEL_H_OFF] }),
  // 1 − f^k：blend 贴近 1 时指数 k = 0.5 / (1 − blend) 到几十，显卡的 pow（exp2·log2）的误差放大 k 倍，结果又在 1 附近相消，量级 1 上取 64 个末位。
  // blend 夹到 1 − 1e-5 时 k 到 5 万：f = |wi·N| 一个末位的差就让结果差到千分之几（f 是点积，显卡上可能合成 FMA），那些组不比（facingIll）。
  // 【实测】2026-12-01 RTX 5090 上不加这条有 11 组不合格，全在 blend 大于 1 处；苹果显卡上 0 组
  svm('svm_layer_weight_facing', LAYER, 1, FACING_ABS, { call: ([n, wi, blend]) => `svm_layer_weight_facing(${blend}, ${n}, ${wi})`, gen: layerGen, skip: (ref, test, i) => facingIll(i), skipMax: 2e-4,
    negatives: [{ from: 'blend = min(max(blend, 0.0), 1.0 - 1e-5);', to: 'blend = min(max(blend, 0.0), 1.0 - 1e-4);', why: 'blend 的上限夹错' }] }),
  svm('svm_geometry_normal', [['N', 'dir', [-1, 1]]], 3, 0),
);

// ------------------------------------------------------------------------------------------------
// 各向异性 GGX 闭包（F82 与广义 Schlick，无薄膜、纯反射）、切线正交基/旋转/原理化各向异性参数、切线节点（径向三轴）。
// N 在整个球面上任意取，T 非零、非单位、与 N 夹角至少 0.2 弧度（远离平行奇点）；alpha_x、alpha_y 85% 独立对数均匀取、
// 15% 相等以覆盖各向同性分支；求值里 wi 余弦 ≥ 0.05、wo 85% 在上半球（余弦 ≥ 0.02）、15% 在下半球（≤ −0.02，反射闭包拒掉）。
// 采样的贴地排除规则只看标准答案与输入法线 N（不碰被测输出），带 skipMax 与把有效样本 wo 置零的负对照。
function nonParallelTangent(next, N, X, Y) {
  return mul(tilted(N, X, Y, linU(next, [0.2, Math.PI - 0.2]), 2 * Math.PI * next()), logU(next, [0.3, 3]));
}
function anisoAlphas(next, range) {
  const ax = logU(next, range);
  return next() < 0.15 ? [ax, ax] : [ax, logU(next, range)];
}
function anisoFrame(next, range) {
  const [X, Y] = rotation(next), N = crs(X, Y);
  const T = nonParallelTangent(next, N, X, Y);
  const wi = tilted(N, X, Y, Math.acos(linU(next, [0.05, 1])), 2 * Math.PI * next());
  const [alpha_x, alpha_y] = anisoAlphas(next, range);
  return { N, T, wi, alpha_x, alpha_y, X, Y };
}
function anisoEvalBase(next, range) {
  const f = anisoFrame(next, range);
  const cosO = next() < 0.15 ? linU(next, [-0.2, -0.02]) : linU(next, [0.02, 1]);
  const wo = tilted(f.N, f.X, f.Y, Math.acos(cosO), 2 * Math.PI * next());
  return { N: f.N, T: f.T, wi: f.wi, wo, alpha_x: f.alpha_x, alpha_y: f.alpha_y };
}
function anisoSampleBase(next, range, randRange) {
  const f = anisoFrame(next, range);
  const Ng = tilted(f.N, f.X, f.Y, Math.acos(linU(next, NDIR)), 2 * Math.PI * next());
  return { N: f.N, T: f.T, Ng, wi: f.wi, alpha_x: f.alpha_x, alpha_y: f.alpha_y, rand: [linU(next, randRange), linU(next, randRange)] };
}
const gsParams = (next, fMin = 0) => ({
  ior: logU(next, IOR), f0: v3(next, fMin, 1), f90: v3(next, fMin, 1),
  exponent: linU(next, NEG_EXP), reflection_tint: v3(next, fMin, 1), transmission_tint: v3(next, 0, 1),
});
const f82Params = next => ({ f0: v3(next, 0, 1), b: v3(next, 0, 4) });
const ANISO_EVAL_F82_IN = [['N', 'dir'], ['T', 'vec3f'], ['wi', 'dir'], ['wo', 'dir'], ['alpha_x', 'f32'], ['alpha_y', 'f32'], ['f0', 'vec3f'], ['b', 'vec3f']];
const ANISO_SAMPLE_F82_IN = [['N', 'dir'], ['T', 'vec3f'], ['Ng', 'dir'], ['wi', 'dir'], ['alpha_x', 'f32'], ['alpha_y', 'f32'], ['f0', 'vec3f'], ['b', 'vec3f']];
const ANISO_GS_FIELDS = [['ior', 'f32'], ['f0', 'vec3f'], ['f90', 'vec3f'], ['exponent', 'f32'], ['reflection_tint', 'vec3f'], ['transmission_tint', 'vec3f']];
const ANISO_EVAL_GS_IN = [['N', 'dir'], ['T', 'vec3f'], ['wi', 'dir'], ['wo', 'dir'], ['alpha_x', 'f32'], ['alpha_y', 'f32'], ...ANISO_GS_FIELDS];
const ANISO_SAMPLE_GS_IN = [['N', 'dir'], ['T', 'vec3f'], ['Ng', 'dir'], ['wi', 'dir'], ['alpha_x', 'f32'], ['alpha_y', 'f32'], ...ANISO_GS_FIELDS];
const ANISO_BRANCH = i => (i[12] === i[13] ? '各向同性' : '各向异性');
// 贴地出射排除：只看标准答案与输入法线 N（i[0..2]），不看被测输出
const GRAZING_ANISO = (ref, test, i) => ref[0] !== 0 && (i[0] * ref[4] + i[1] * ref[5] + i[2] * ref[6]) < 1e-2;
// 任意 N 与 T 下采样方向经过正交基构造、to_global 与反射减法，【实测】2026-12-02 苹果 M5 Pro 100 万组所需 abs 最大 7.58e-6，取 4e-5（留逾 2.5 倍余量）
const SAMPLE_ANISO_ABS = 4e-5;
const sampleAnisoAbs = (evalAbs = 0) => absFor(SAMPLE_OUT, { eval: evalAbs, wo: SAMPLE_ANISO_ABS });
const woZeroedVec = (fn, params, args) => ({
  from: `fn ${fn}(${params}) -> MicrofacetSample {`,
  to: `fn ${fn}(${params}) -> MicrofacetSample {\n  var r = ${fn}_raw(${args});\n  r.wo = select(r.wo, vec3f(0.0), r.label != LABEL_NONE);\n  return r;\n}\nfn ${fn}_raw(${params}) -> MicrofacetSample {`,
  why: '有效样本的出射方向 wo 置零',
});
const F82_ANISO_SAMPLE_ZERO = woZeroedVec('bsdf_microfacet_sample_ggx_aniso', 'N: vec3f, T: vec3f, Ng: vec3f, wi: vec3f, alpha_x: f32, alpha_y: f32, f0: vec3f, b: vec3f, rand: vec2f', 'N, T, Ng, wi, alpha_x, alpha_y, f0, b, rand');
const GS_ANISO_SAMPLE_ZERO = woZeroedVec('bsdf_microfacet_sample_ggx_generalized_schlick_aniso', 'N: vec3f, T: vec3f, Ng: vec3f, wi: vec3f, alpha_x: f32, alpha_y: f32, ior: f32, f0: vec3f, f90: vec3f, exponent: f32, reflection_tint: vec3f, transmission_tint: vec3f, rand: vec2f', 'N, T, Ng, wi, alpha_x, alpha_y, ior, f0, f90, exponent, reflection_tint, transmission_tint, rand');
const reflectionOnlyAniso = (name, exponent) => entry(name, [['N', 'dir'], ['wi', 'dir'], ['alpha_x', 'f32'], ['alpha_y', 'f32'], ...ANISO_GS_FIELDS], { f0: 3, energy_scale: 1, weight: 3 }, 4 * ULP1, {
  wgsl: 'bsdf_microfacet_setup_fresnel_generalized_schlick_aniso', ref: 'bsdf_microfacet_setup_fresnel_generalized_schlick_aniso',
  call: a => `bsdf_microfacet_setup_fresnel_generalized_schlick_aniso(${a.join(', ')}, true)`,
  gen: next => ({ N: dirIn(next, NDIR), wi: dirIn(next, HEMI), alpha_x: logU(next, ALPHA), alpha_y: logU(next, ALPHA), ior: logU(next, IOR), f0: v3(next, 0, 1), f90: v3(next, 0, 1), exponent: linU(next, exponent), reflection_tint: v3(next, 0, 1), transmission_tint: [0, 0, 0] }),
});

/** 切线节点（径向）：生成良态可逆 3×3 逆转置矩阵（旋转 + 非均匀缩放 + 剪切 + 负缩放）、离开径向轴 ≥ 0.05 的 generated，以及与变换后切线夹角不小于 0.15 弧度的法线 N */
function tangentRadialGen(axis) {
  return next => {
    const [u1, v1] = rotation(next), R1 = [u1, v1, crs(u1, v1)];
    const [u2, v2] = rotation(next), R2 = [u2, v2, crs(u2, v2)];
    const s = [0, 1, 2].map(() => (next() < 0.25 ? -1 : 1) * logU(next, [0.25, 4]));
    const rows = [0, 1, 2].map(r => [0, 1, 2].map(c => R1[0][r] * s[0] * R2[0][c] + R1[1][r] * s[1] * R2[1][c] + R1[2][r] * s[2] * R2[2][c]));
    let generated, radial;
    for (;;) {
      generated = v3(next, -0.5, 1.5);
      radial = axis === 0 ? [0, -(generated[2] - 0.5), generated[1] - 0.5]
        : axis === 1 ? [-(generated[2] - 0.5), 0, generated[0] - 0.5]
          : [-(generated[1] - 0.5), generated[0] - 0.5, 0];
      if (Math.hypot(...radial) >= 0.05) break;
    }
    const tr = rows.map(row => dot3(row, radial)), tl = Math.hypot(...tr), tw = mul(tr, 1 / tl);
    let N;
    for (;;) {
      N = dirIn(next, [-1, 1]);
      if (Math.hypot(...crs(tw, N)) >= 0.15) break;
    }
    return { generated, n0: rows[0], n1: rows[1], n2: rows[2], N };
  };
}
const TANGENT_IN = [['generated', 'vec3f'], ['n0', 'vec3f'], ['n1', 'vec3f'], ['n2', 'vec3f'], ['N', 'dir']];

FUNCTIONS.push(
  // util.wgsl：正交切线基、绕轴旋转、原理化各向异性参数
  entry('make_orthonormals_tangent', [['N', 'dir'], ['T', 'vec3f']], { a: 3, b: 3 }, 16 * ULP1, {
    file: APACHE,
    gen: next => { const [X, Y] = rotation(next), N = crs(X, Y); return { N, T: nonParallelTangent(next, N, X, Y) }; },
  }),
  entry('rotate_around_axis', [['p', 'vec3f', [-2, 2]], ['axis', 'dir', [-1, 1]], ['angle', 'f32', [-2 * Math.PI, 2 * Math.PI]]], 3, 32 * ULP1, { file: APACHE }),
  entry('principled_anisotropy', [['roughness', 'f32'], ['anisotropic', 'f32'], ['anisotropic_rotation', 'f32'], ['T', 'vec3f'], ['N', 'dir']], { alpha_x: 1, alpha_y: 1, T: 3 }, absFor({ alpha_x: 1, alpha_y: 1, T: 3 }, { T: 32 * ULP1 }), {
    file: APACHE,
    gen: next => {
      const [X, Y] = rotation(next), N = crs(X, Y);
      const T = nonParallelTangent(next, N, X, Y);
      const roughness = linU(next, [0, 1]);
      const anisotropic = next() < 0.15 ? 0 : linU(next, [1e-4, 1]);
      const anisotropic_rotation = next() < 0.2 ? 0 : linU(next, [-1, 1]);
      return { roughness, anisotropic, anisotropic_rotation, T, N };
    },
    branch: i => (i[1] === 0 ? '各向同性' : i[2] === 0 ? '各向异性·无旋转' : '各向异性·旋转'),
  }),
  // microfacet.wgsl：各向异性 GGX 能量补偿、建立、反照率估计、求值与采样（F82 与广义 Schlick）
  entry('microfacet_ggx_preserve_energy_aniso', [['N', 'dir', NDIR], ['wi', 'dir', HEMI], ['alpha_x', 'f32', ALPHA], ['alpha_y', 'f32', ALPHA], ['Fss', 'vec3f', UNIT]], { energy_scale: 1, darkening: 3 }),
  entry('bsdf_microfacet_setup_fresnel_f82_tint_aniso', [['N', 'dir', NDIR], ['wi', 'dir', HEMI], ['alpha_x', 'f32', ALPHA], ['alpha_y', 'f32', ALPHA], ['f0', 'vec3f', F0], ['f82_tint', 'vec3f', UNIT]], { b: 3, energy_scale: 1, weight: 3 }, 0, {
    call: a => `bsdf_microfacet_setup_fresnel_f82_tint_aniso(${a.join(', ')}, true)`,
  }),
  entry('bsdf_microfacet_setup_fresnel_f82_tint_aniso_plain', [['N', 'dir', NDIR], ['wi', 'dir', HEMI], ['alpha_x', 'f32', ALPHA], ['alpha_y', 'f32', ALPHA], ['f0', 'vec3f', F0], ['f82_tint', 'vec3f', UNIT]], { b: 3, energy_scale: 1, weight: 3 }, 0, {
    wgsl: 'bsdf_microfacet_setup_fresnel_f82_tint_aniso', call: a => `bsdf_microfacet_setup_fresnel_f82_tint_aniso(${a.join(', ')}, false)`,
  }),
  entry('bsdf_microfacet_estimate_albedo_f82_tint_aniso', [['N', 'dir', NDIR], ['wi', 'dir', HEMI], ['alpha_x', 'f32', ALPHA], ['alpha_y', 'f32', ALPHA], ['f0', 'vec3f', UNIT]], 3, 0, {
    call: a => `bsdf_microfacet_estimate_albedo_f82_tint_aniso(${a.join(', ')}, true)`,
  }),
  entry('bsdf_microfacet_eval_ggx_aniso', ANISO_EVAL_F82_IN, EVAL_OUT, 0, {
    gen: next => ({ ...anisoEvalBase(next, ALPHA_CLOSURE), ...f82Params(next) }),
    branch: ANISO_BRANCH,
  }),
  entry('bsdf_microfacet_eval_ggx_aniso_singular', ANISO_EVAL_F82_IN, EVAL_OUT, 0, {
    wgsl: 'bsdf_microfacet_eval_ggx_aniso', ref: 'bsdf_microfacet_eval_ggx_aniso',
    gen: next => ({ ...anisoEvalBase(next, ALPHA_SINGULAR), ...f82Params(next) }),
  }),
  entry('bsdf_microfacet_ggx_eval_aniso', [...ANISO_EVAL_F82_IN, ['energy_scale', 'f32']], EVAL_OUT, 0, {
    gen: next => ({ ...anisoEvalBase(next, ALPHA_CLOSURE), ...f82Params(next), energy_scale: linU(next, [1, 2]) }),
    branch: ANISO_BRANCH,
  }),
  entry('bsdf_microfacet_sample_ggx_aniso', [...ANISO_SAMPLE_F82_IN, ['rand', 'vec2f']], SAMPLE_OUT, SAMPLE_ANISO_ABS, {
    gen: next => ({ ...anisoSampleBase(next, ALPHA_CLOSURE, RAND), ...f82Params(next) }),
    branch: ANISO_BRANCH, skip: GRAZING_ANISO, skipMax: GRAZING_MAX, negatives: [F82_ANISO_SAMPLE_ZERO], diagAbs: sampleAnisoAbs(),
  }),
  entry('bsdf_microfacet_sample_ggx_aniso_singular', [...ANISO_SAMPLE_F82_IN, ['rand', 'vec2f']], SAMPLE_OUT, 8 * ULP1, {
    wgsl: 'bsdf_microfacet_sample_ggx_aniso', ref: 'bsdf_microfacet_sample_ggx_aniso',
    gen: next => ({ ...anisoSampleBase(next, ALPHA_SINGULAR, UNIT), ...f82Params(next) }),
  }),
  entry('bsdf_microfacet_ggx_sample_aniso', [...ANISO_SAMPLE_F82_IN, ['energy_scale', 'f32'], ['rand', 'vec2f']], SAMPLE_OUT, SAMPLE_ANISO_ABS, {
    gen: next => ({ ...anisoSampleBase(next, ALPHA_CLOSURE, RAND), ...f82Params(next), energy_scale: linU(next, [1, 2]) }),
    branch: ANISO_BRANCH, skip: GRAZING_ANISO, skipMax: GRAZING_MAX, negatives: [F82_ANISO_SAMPLE_ZERO], diagAbs: sampleAnisoAbs(),
  }),
  entry('bsdf_microfacet_estimate_albedo_generalized_schlick_aniso', [['N', 'dir', NDIR], ['wi', 'dir', HEMI], ['alpha_x', 'f32', ALPHA], ['alpha_y', 'f32', ALPHA], ...GS_IN], 3, 4 * ULP1, {
    call: a => `bsdf_microfacet_estimate_albedo_generalized_schlick_aniso(${a.join(', ')}, true, true)`,
  }),
  entry('bsdf_microfacet_setup_fresnel_generalized_schlick_aniso', [['N', 'dir', NDIR], ['wi', 'dir', HEMI], ['alpha_x', 'f32', ALPHA], ['alpha_y', 'f32', ALPHA], ...GS_IN], { f0: 3, energy_scale: 1, weight: 3 }, 4 * ULP1, {
    call: a => `bsdf_microfacet_setup_fresnel_generalized_schlick_aniso(${a.join(', ')}, true)`,
  }),
  reflectionOnlyAniso('bsdf_microfacet_setup_fresnel_generalized_schlick_aniso_reflection', NEG_EXP),
  reflectionOnlyAniso('bsdf_microfacet_setup_fresnel_generalized_schlick_aniso_reflection_regular', [0.5, 8]),
  entry('bsdf_microfacet_setup_fresnel_generalized_schlick_aniso_plain', [['N', 'dir', NDIR], ['wi', 'dir', HEMI], ['alpha_x', 'f32', ALPHA], ['alpha_y', 'f32', ALPHA], ['ior', 'f32', IOR], ['f0', 'vec3f', [-0.1, 1.1]], ['f90', 'vec3f', UNIT], ['exponent', 'f32', NEG_EXP], ['reflection_tint', 'vec3f', UNIT], ['transmission_tint', 'vec3f', UNIT]], { f0: 3, energy_scale: 1, weight: 3 }, 0, {
    wgsl: 'bsdf_microfacet_setup_fresnel_generalized_schlick_aniso', call: a => `bsdf_microfacet_setup_fresnel_generalized_schlick_aniso(${a.join(', ')}, false)`,
  }),
  entry('bsdf_microfacet_eval_ggx_generalized_schlick_aniso', ANISO_EVAL_GS_IN, EVAL_OUT, 4 * ULP1, {
    gen: next => ({ ...anisoEvalBase(next, ALPHA_CLOSURE), ...gsParams(next) }),
    branch: ANISO_BRANCH,
  }),
  entry('bsdf_microfacet_eval_ggx_generalized_schlick_aniso_singular', ANISO_EVAL_GS_IN, EVAL_OUT, 0, {
    wgsl: 'bsdf_microfacet_eval_ggx_generalized_schlick_aniso', ref: 'bsdf_microfacet_eval_ggx_generalized_schlick_aniso',
    gen: next => ({ ...anisoEvalBase(next, ALPHA_SINGULAR), ...gsParams(next) }),
  }),
  entry('bsdf_microfacet_ggx_eval_generalized_schlick_aniso', [...ANISO_EVAL_GS_IN, ['energy_scale', 'f32']], EVAL_OUT, 4 * ULP1, {
    gen: next => ({ ...anisoEvalBase(next, ALPHA_CLOSURE), ...gsParams(next), energy_scale: linU(next, [1, 2]) }),
    branch: ANISO_BRANCH,
  }),
  entry('bsdf_microfacet_sample_ggx_generalized_schlick_aniso', [...ANISO_SAMPLE_GS_IN, ['rand', 'vec2f']], SAMPLE_OUT, SAMPLE_ANISO_ABS, {
    gen: next => ({ ...anisoSampleBase(next, ALPHA_CLOSURE, RAND), ...gsParams(next) }),
    branch: ANISO_BRANCH, skip: GRAZING_ANISO, skipMax: GRAZING_MAX, negatives: [GS_ANISO_SAMPLE_ZERO], diagAbs: sampleAnisoAbs(4 * ULP1),
  }),
  entry('bsdf_microfacet_sample_ggx_generalized_schlick_aniso_singular', [...ANISO_SAMPLE_GS_IN, ['rand', 'vec2f']], SAMPLE_OUT, 8 * ULP1, {
    wgsl: 'bsdf_microfacet_sample_ggx_generalized_schlick_aniso', ref: 'bsdf_microfacet_sample_ggx_generalized_schlick_aniso',
    gen: next => ({ ...anisoSampleBase(next, ALPHA_SINGULAR, UNIT), ...gsParams(next, 0.01) }),
  }),
  entry('bsdf_microfacet_ggx_sample_generalized_schlick_aniso', [...ANISO_SAMPLE_GS_IN, ['energy_scale', 'f32'], ['rand', 'vec2f']], SAMPLE_OUT, SAMPLE_ANISO_ABS, {
    gen: next => ({ ...anisoSampleBase(next, ALPHA_CLOSURE, RAND), ...gsParams(next), energy_scale: linU(next, [1, 2]) }),
    branch: ANISO_BRANCH, skip: GRAZING_ANISO, skipMax: GRAZING_MAX, negatives: [GS_ANISO_SAMPLE_ZERO], diagAbs: sampleAnisoAbs(4 * ULP1),
  }),
  // svm.wgsl：切线节点（径向 X / Y / Z 三轴）
  ...[['x', 0], ['y', 1], ['z', 2]].map(([axisName, axisCode]) => svm(`svm_node_tangent_radial_${axisName}`, TANGENT_IN, 3, 16 * ULP1, {
    wgsl: 'svm_node_tangent_radial', call: a => `svm_node_tangent_radial(${axisCode}u, ${a.join(', ')})`, gen: tangentRadialGen(axisCode),
  })),
);

// ------------------------------------------------------------------------------------------------
// 透射 / 玻璃 / 折射 / 薄壁玻璃（OpenPBR thin glass）闭包与 4 张玻璃能量补偿表（N2a）。
// 覆盖 ior > 1（入射）与 ior < 1（出射含全反射）、粗糙与纯镜面奇异分支、|ior − 1| < 1e-4 退化、
// 反射与透射双半球以及薄壁无限内反射解析和。
const glassIor = next => (next() < 0.5 ? logU(next, [1.05, 3]) : logU(next, [1 / 3, 1 / 1.05]));
const glassEvalWo = next => dirIn(next, next() < 0.5 ? [-1, -0.05] : [0.05, 1]);
const GLASS_GS_FIELDS = [['ior', 'f32'], ['f0', 'vec3f'], ['f90', 'vec3f'], ['exponent', 'f32'], ['reflection_tint', 'vec3f'], ['transmission_tint', 'vec3f']];
const GLASS_EVAL_IN = [['N', 'dir'], ['wi', 'dir'], ['wo', 'dir'], ['alpha', 'f32'], ...GLASS_GS_FIELDS];
const GLASS_SAMPLE_IN = [['N', 'dir'], ['Ng', 'dir'], ['wi', 'dir'], ['alpha', 'f32'], ...GLASS_GS_FIELDS];
const REFRACT_EVAL_IN = [['N', 'dir'], ['wi', 'dir'], ['wo', 'dir'], ['alpha', 'f32'], ['ior', 'f32']];
const REFRACT_SAMPLE_IN = [['N', 'dir'], ['Ng', 'dir'], ['wi', 'dir'], ['alpha', 'f32'], ['ior', 'f32']];
const CONST_EVAL_IN = [['N', 'dir'], ['wi', 'dir'], ['wo', 'dir'], ['alpha', 'f32']];
const CONST_SAMPLE_IN = [['N', 'dir'], ['Ng', 'dir'], ['wi', 'dir'], ['alpha', 'f32']];
const glassGs = (next, fMin = 0, unitF90 = false) => ({
  ior: glassIor(next), f0: v3(next, fMin, 1), f90: unitF90 ? [1, 1, 1] : v3(next, fMin, 1),
  exponent: linU(next, NEG_EXP), reflection_tint: v3(next, fMin, 1), transmission_tint: v3(next, fMin, 1),
});
// 双半球贴地排除：只看标准答案（ref[0] 有效且 |wo.z| < 1e-2，N 固定在 ±z 轴），绝不看被测输出
const GRAZING_BOTH = ref => ref[0] !== 0 && Math.abs(ref[6]) < 1e-2;
// 透射出射（ior < 1）全反射临界角检测：只看输入（求值）或输入与标准答案 ref（采样），绝不看被测输出
const tirG2FromPair = (wi, wo, ior, isT) => {
  const hx = isT ? -(ior * wo[0] + wi[0]) : wi[0] + wo[0];
  const hy = isT ? -(ior * wo[1] + wi[1]) : wi[1] + wo[1];
  const hz = isT ? -(ior * wo[2] + wi[2]) : wi[2] + wo[2];
  const hl = Math.hypot(hx, hy, hz);
  if (!(hl > 0)) return 0;
  const c = (hx * wi[0] + hy * wi[1] + hz * wi[2]) / hl;
  return ior * ior - (1 - c * c);
};
const tirFromPair = (wi, wo, ior, isT, eps) => ior < 1 && Math.abs(tirG2FromPair(wi, wo, ior, isT)) < eps;
// 物理合法折射锥判定（双精度，带边界余量避免 CPU/GPU 末位翻转与微表面掠射 cos_HI/cos_HO 抵消放大）：
// Cycles v5.2.3 的 bsdf_microfacet.h:722-724 尚有两条未实现的 TODO（|ior - 1| < 1e-4 与折射合法锥检查），
// 生产 WGSL 已补齐与采样端一致的合法锥裁剪；对拍 Cycles 参考函数时，透射支仅在合法折射锥内部采样，锥外与 |ior - 1| < 1e-4 由 fncheck.test.mjs 端到端单测覆盖。
const validRefractCone = (N, wi, wo, ior, margin = 1e-2) => {
  const hx = -(ior * wo[0] + wi[0]), hy = -(ior * wo[1] + wi[1]), hz = -(ior * wo[2] + wi[2]);
  const hl = Math.hypot(hx, hy, hz);
  if (!(hl > 1e-6)) return false;
  const inv = 1 / hl, sgn = ior > 1 ? 1 : -1;
  const cosNH = (N[0] * hx + N[1] * hy + N[2] * hz) * inv * sgn;
  const cosHI = (wi[0] * hx + wi[1] * hy + wi[2] * hz) * inv * sgn;
  const cosHO = (wo[0] * hx + wo[1] * hy + wo[2] * hz) * inv * sgn;
  return cosNH > margin && cosHI > margin && cosHO < -margin;
};
const sampleValidTransWo = (next, N, wi, ior, avoidTirBand) => {
  const cosMax = Math.min(ior, 1 / ior);
  const negWi = mul(wi, -1);
  for (;;) {
    const wo = turn(next, negWi, Math.acos(linU(next, [cosMax, 1])));
    if (wo[2] > -0.05 || !validRefractCone(N, wi, wo, ior)) continue;
    if (avoidTirBand && ior < 1) {
      const g2 = tirG2FromPair(wi, wo, ior, true);
      if (g2 > -5e-4 && g2 < 2.5e-3) continue;
    }
    return wo;
  }
};
// 玻璃求值的输入域（同 ALPHA_CLOSURE / wo.z ∈ [0.05, 1]）：当 ior < 1 时避开全反射临界角薄带（g² ∈ (-5e-4, 2.5e-3)，
// 该薄带内 ∂ln(1−F)/∂cos_HI 可达数千，Cycles 本机在 float32 下 1 ULP 舍入本身即偏离双精度真值 > 1e-4）；
// 临界角内外的全反射与折射两支均保留，叶子的临界角邻域由 fresnel_dielectric_ccl_cos_t_inside 单独覆盖
const glassEvalGen = (next, extra = {}) => {
  const N = dirIn(next, NZ);
  const wi = dirIn(next, [0.05, 1]);
  const gs = glassGs(next, 0, true);
  let wo;
  if (next() < 0.5) {
    wo = sampleValidTransWo(next, N, wi, gs.ior, true);
  } else {
    wo = dirIn(next, [0.05, 1]);
    while (gs.ior < 1) {
      const g2 = tirG2FromPair(wi, wo, gs.ior, false);
      if (!(g2 > -5e-4 && g2 < 2.5e-3)) break;
      wo = dirIn(next, [0.05, 1]);
    }
  }
  return { N, wi, wo, alpha: logU(next, ALPHA_CLOSURE), ...gs, ...extra };
};
const refractEvalGen = next => {
  const N = dirIn(next, NZ);
  const wi = dirIn(next, [0.05, 1]);
  const ior = glassIor(next);
  const wo = next() < 0.5 ? sampleValidTransWo(next, N, wi, ior, true) : dirIn(next, [0.05, 1]);
  return { N, wi, wo, alpha: logU(next, ALPHA_CLOSURE), ior };
};
// 几何法线地平线排除：只看标准答案与输入几何法线 Ng（i[3..5]），不看被测输出；dot(Ng, wo) 贴近 0 时两边 1 ULP 之差会翻过采样接收门槛
const NG_HORIZON = (ref, i) => ref[0] !== 0 && Math.abs(i[3] * ref[4] + i[4] * ref[5] + i[5] * ref[6]) < 1e-4;
// 出射全反射临界带：反射支（仅 Fresnel 根号奇点）排 |g²| < 2e-3；透射支（d(ln|cos_HO|)/d(cos_HI) ∝ 1/g²，且出射折射方向放大 1/(ior·√g²)）排 |g²| < 8e-3
const SAMPLE_TIR_GLASS = (ref, test, i) => GRAZING_BOTH(ref) || NG_HORIZON(ref, i) || (ref[0] !== 0 && tirFromPair([i[6], i[7], i[8]], [ref[4], ref[5], ref[6]], i[10], (ref[0] & 1) !== 0, (ref[0] & 1) !== 0 ? 8e-3 : 2e-3));
const GLASS_SAMPLE_ZERO = woZeroed('bsdf_microfacet_sample_ggx_glass', 'N: vec3f, Ng: vec3f, wi: vec3f, alpha: f32, ior: f32, f0: vec3f, f90: vec3f, exponent: f32, reflection_tint: vec3f, transmission_tint: vec3f, rand: vec3f', 'N, Ng, wi, alpha, ior, f0, f90, exponent, reflection_tint, transmission_tint, rand');
const REFRACT_SAMPLE_ZERO = woZeroed('bsdf_microfacet_sample_ggx_refraction', 'N: vec3f, Ng: vec3f, wi: vec3f, alpha: f32, ior: f32, rand: vec2f', 'N, Ng, wi, alpha, ior, rand');
const CONST_SAMPLE_ZERO = woZeroed('bsdf_microfacet_sample_ggx_constant', 'N: vec3f, Ng: vec3f, wi: vec3f, alpha: f32, rand: vec2f', 'N, Ng, wi, alpha, rand');
const THIN_SAMPLE_ZERO = woZeroed('bsdf_thin_glass_transmission_sample', 'N_neg: vec3f, Ng: vec3f, wi: vec3f, alpha: f32, energy_scale: f32, rand: vec2f', 'N_neg, Ng, wi, alpha, energy_scale, rand');
const TIR_EDGE = (cosI, eta) => Math.abs(eta * eta - (1 - cosI * cosI)) < 5e-4;
const TIR_NEG_FRESNEL = { from: 'if (eta_cos_theta_t_sq <= 0.0) {\n    return FresnelDielectricCosT(1.0, 0.0);', to: 'if (eta_cos_theta_t_sq <= 0.1) {\n    return FresnelDielectricCosT(1.0, 0.0);', why: '全反射门槛错成 0.1' };
const TIR_NEG_ALBEDO = { from: 'if (fresnel_dielectric_ccl(cos_NI, ior) == 1.0) {', to: 'if (fresnel_dielectric_ccl(cos_NI, ior) > 0.5) {', why: '折射反照率全反射门槛错成 0.5' };

FUNCTIONS.push(
  // inv_eta 取到 4，相减项量级可达 8（4·ULP(8) = 32·ULP1）；【实测】NVIDIA 所需 abs 5.79e-7，远低于一半（1.91e-6）
  entry('refract_angle', [['incident', 'dir', [-1, 1]], ['normal', 'dir', [-1, 1]], ['cos_theta_t', 'f32', [-1, 0]], ['inv_eta', 'f32', [0.25, 4, 'log']]], 3, 32 * ULP1),
  entry('fresnel_dielectric_ccl_cos_t', [['cos_theta_i', 'f32', [-1, 1]], ['eta', 'f32', IOR]], { F: 1, cos_theta_t: 1 }, 4 * ULP1),
  entry('fresnel_dielectric_ccl_cos_t_inside', [['cos_theta_i', 'f32', [0, 1]], ['eta', 'f32', [0.25, 0.99]]], { F: 1, cos_theta_t: 1 }, 4 * ULP1, {
    wgsl: 'fresnel_dielectric_ccl_cos_t', ref: 'fresnel_dielectric_ccl_cos_t',
    skip: (ref, test, i) => TIR_EDGE(i[0], i[1]), skipMax: 5e-3, negatives: [TIR_NEG_FRESNEL],
    branch: i => (i[1] * i[1] - (1 - i[0] * i[0]) <= 0 ? '全反射' : '折射'),
  }),
  entry('generalized_schlick_fresnel_cos_t', [['ior', 'f32', IOR], ['cos_theta_i', 'f32', UNIT], ['f0', 'vec3f', UNIT], ['f90', 'vec3f', UNIT], ['exponent', 'f32', NEG_EXP], ['reflection_tint', 'vec3f', UNIT], ['transmission_tint', 'vec3f', UNIT]], { reflectance: 3, transmittance: 3, cos_theta_t: 1 }, 4 * ULP1),
  // 4 张玻璃能量补偿查找表（存储缓冲）
  entry('lookup_table_read_ggx_glass_E', [['x', 'f32', [-0.1, 1.1]], ['y', 'f32', [-0.1, 1.1]], ['z', 'f32', [-0.1, 1.1]]], 1, 0, {
    file: APACHE, wgsl: 'lookup_table_read_3D', call: ([x, y, z]) => `lookup_table_read_3D(${x}, ${y}, ${z}, table_ggx_glass_E(), 16, 16, 16)`,
  }),
  entry('lookup_table_read_ggx_glass_Eavg', [['x', 'f32', [-0.1, 1.1]], ['y', 'f32', [-0.1, 1.1]]], 1, 0, {
    file: APACHE, wgsl: 'lookup_table_read_2D_buf', call: ([x, y]) => `lookup_table_read_2D_buf(${x}, ${y}, table_ggx_glass_Eavg(), 16, 16)`,
  }),
  entry('lookup_table_read_ggx_glass_inv_E', [['x', 'f32', [-0.1, 1.1]], ['y', 'f32', [-0.1, 1.1]], ['z', 'f32', [-0.1, 1.1]]], 1, 0, {
    file: APACHE, wgsl: 'lookup_table_read_3D', call: ([x, y, z]) => `lookup_table_read_3D(${x}, ${y}, ${z}, table_ggx_glass_inv_E(), 16, 16, 16)`,
  }),
  entry('lookup_table_read_ggx_glass_inv_Eavg', [['x', 'f32', [-0.1, 1.1]], ['y', 'f32', [-0.1, 1.1]]], 1, 0, {
    file: APACHE, wgsl: 'lookup_table_read_2D_buf', call: ([x, y]) => `lookup_table_read_2D_buf(${x}, ${y}, table_ggx_glass_inv_Eavg(), 16, 16)`,
  }),
  // 玻璃能量补偿与建立
  entry('microfacet_ggx_preserve_energy_glass', [['N', 'dir'], ['wi', 'dir'], ['alpha', 'f32'], ['ior', 'f32'], ['Fss', 'vec3f']], { energy_scale: 1, darkening: 3 }, 4 * ULP1, {
    gen: next => ({ N: dirIn(next, NDIR), wi: dirIn(next, HEMI), alpha: logU(next, ALPHA), ior: glassIor(next), Fss: next() < 0.1 ? [1, 1, 1] : v3(next, 0, 1) }),
    branch: i => (i[7] < 1 ? '出射(ior<1)' : '入射(ior>=1)'),
  }),
  entry('bsdf_microfacet_setup_fresnel_generalized_schlick_glass', [['N', 'dir'], ['wi', 'dir'], ['alpha', 'f32'], ...GLASS_GS_FIELDS], { f0: 3, energy_scale: 1, weight: 3 }, 4 * ULP1, {
    call: a => `bsdf_microfacet_setup_fresnel_generalized_schlick_glass(${a.join(', ')}, true)`,
    gen: next => ({ N: dirIn(next, NDIR), wi: dirIn(next, HEMI), alpha: logU(next, ALPHA), ...glassGs(next) }),
    branch: i => (i[7] < 1 ? '出射(ior<1)' : '入射(ior>=1)'),
  }),
  entry('bsdf_microfacet_setup_fresnel_generalized_schlick_glass_plain', [['N', 'dir'], ['wi', 'dir'], ['alpha', 'f32'], ...GLASS_GS_FIELDS], { f0: 3, energy_scale: 1, weight: 3 }, 0, {
    wgsl: 'bsdf_microfacet_setup_fresnel_generalized_schlick_glass',
    call: a => `bsdf_microfacet_setup_fresnel_generalized_schlick_glass(${a.join(', ')}, false)`,
    gen: next => ({ N: dirIn(next, NDIR), wi: dirIn(next, HEMI), alpha: logU(next, ALPHA), ...glassGs(next) }),
  }),
  entry('bsdf_microfacet_setup_fresnel_constant', [['N', 'dir'], ['wi', 'dir'], ['alpha', 'f32'], ['color', 'vec3f']], { energy_scale: 1, darkening: 3 }, 0, {
    gen: next => ({ N: dirIn(next, NDIR), wi: dirIn(next, HEMI), alpha: logU(next, ALPHA), color: next() < 0.1 ? [1, 1, 1] : v3(next, 0, 1) }),
  }),
  entry('bsdf_microfacet_estimate_albedo_refraction', [['N', 'dir'], ['wi', 'dir'], ['ior', 'f32']], 3, 0, {
    call: a => `bsdf_microfacet_estimate_albedo_refraction(${a.join(', ')}, true)`,
    gen: next => ({ N: dirIn(next, NZ), wi: dirIn(next, HEMI), ior: glassIor(next) }),
    skip: (ref, test, i) => TIR_EDGE(i[5], i[6]), skipMax: 5e-3, negatives: [TIR_NEG_ALBEDO],
    branch: i => (i[6] < 1 ? '出射(ior<1)' : '入射(ior>=1)'),
  }),
  // 玻璃求值与采样（Cycles 玻璃与原理化透射中 f90 恒为 1，保证全反射时 transmittance == 0）
  entry('bsdf_microfacet_eval_ggx_glass', GLASS_EVAL_IN, EVAL_OUT, 4 * ULP1, {
    gen: next => glassEvalGen(next),
    branch: i => `${i[8] < 0 ? '透射' : '反射'}·${i[10] < 1 ? '出射' : '入射'}`,
  }),
  entry('bsdf_microfacet_eval_ggx_glass_singular', GLASS_EVAL_IN, EVAL_OUT, 0, {
    wgsl: 'bsdf_microfacet_eval_ggx_glass', ref: 'bsdf_microfacet_eval_ggx_glass',
    gen: next => ({ N: dirIn(next, NZ), wi: dirIn(next, [0.05, 1]), wo: glassEvalWo(next), alpha: logU(next, ALPHA_SINGULAR), ...glassGs(next, 0, true) }),
  }),
  entry('bsdf_microfacet_ggx_eval_glass', [...GLASS_EVAL_IN, ['energy_scale', 'f32']], EVAL_OUT, 8 * ULP1, {
    gen: next => glassEvalGen(next, { energy_scale: linU(next, [1, 2]) }),
    branch: i => `${i[8] < 0 ? '透射' : '反射'}·${i[10] < 1 ? '出射' : '入射'}`,
  }),
  entry('bsdf_microfacet_sample_ggx_glass', [...GLASS_SAMPLE_IN, ['rand', 'vec3f']], SAMPLE_OUT, SAMPLE_ABS, {
    gen: next => ({ N: dirIn(next, NZ), Ng: dirIn(next, NDIR), wi: dirIn(next, [0.05, 1]), alpha: logU(next, ALPHA_CLOSURE), ...glassGs(next, 0.01, true), rand: [linU(next, RAND), linU(next, RAND), linU(next, RAND)] }),
    branch: i => (i[10] < 1 ? '出射(ior<1)' : '入射(ior>=1)'),
    skip: SAMPLE_TIR_GLASS, skipMax: 5e-3, negatives: [GLASS_SAMPLE_ZERO], diagAbs: sampleAbs(4 * ULP1),
  }),
  entry('bsdf_microfacet_sample_ggx_glass_singular', [...GLASS_SAMPLE_IN, ['rand', 'vec3f']], SAMPLE_OUT, 8 * ULP1, {
    wgsl: 'bsdf_microfacet_sample_ggx_glass', ref: 'bsdf_microfacet_sample_ggx_glass',
    gen: next => ({ N: dirIn(next, NZ), Ng: dirIn(next, NDIR), wi: dirIn(next, [0.05, 1]), alpha: logU(next, ALPHA_SINGULAR), ...glassGs(next, 0.01, true), rand: [linU(next, UNIT), linU(next, UNIT), linU(next, RAND)] }),
    skip: (ref, test, i) => GRAZING_BOTH(ref) || (i[10] < 1 && TIR_EDGE(i[8], i[10])), skipMax: 5e-3, negatives: [GLASS_SAMPLE_ZERO],
  }),
  entry('bsdf_microfacet_sample_ggx_glass_ior1', [...GLASS_SAMPLE_IN, ['rand', 'vec3f']], SAMPLE_OUT, SAMPLE_ABS, {
    wgsl: 'bsdf_microfacet_sample_ggx_glass', ref: 'bsdf_microfacet_sample_ggx_glass',
    gen: next => ({ N: dirIn(next, NZ), Ng: dirIn(next, NDIR), wi: dirIn(next, [0.05, 1]), alpha: logU(next, ALPHA_CLOSURE), ...glassGs(next, 0.01, true), ior: linU(next, [1 - 5e-5, 1 + 5e-5]), rand: [linU(next, RAND), linU(next, RAND), linU(next, RAND)] }),
    skip: GRAZING_BOTH, skipMax: GRAZING_MAX, negatives: [GLASS_SAMPLE_ZERO],
  }),
  entry('bsdf_microfacet_ggx_sample_glass', [...GLASS_SAMPLE_IN, ['energy_scale', 'f32'], ['rand', 'vec3f']], SAMPLE_OUT, SAMPLE_ABS, {
    gen: next => ({ N: dirIn(next, NZ), Ng: dirIn(next, NDIR), wi: dirIn(next, [0.05, 1]), alpha: logU(next, ALPHA_CLOSURE), ...glassGs(next, 0.01, true), energy_scale: linU(next, [1, 2]), rand: [linU(next, RAND), linU(next, RAND), linU(next, RAND)] }),
    branch: i => (i[10] < 1 ? '出射(ior<1)' : '入射(ior>=1)'),
    skip: SAMPLE_TIR_GLASS, skipMax: 5e-3, negatives: [GLASS_SAMPLE_ZERO], diagAbs: sampleAbs(8 * ULP1),
  }),
  // 纯折射求值与采样
  entry('bsdf_microfacet_eval_ggx_refraction', REFRACT_EVAL_IN, EVAL_OUT, 4 * ULP1, {
    gen: refractEvalGen,
    branch: i => `${i[8] < 0 ? '透射' : '反射(拒)'}·${i[10] < 1 ? '出射' : '入射'}`,
  }),
  entry('bsdf_microfacet_eval_ggx_refraction_singular', REFRACT_EVAL_IN, EVAL_OUT, 0, {
    wgsl: 'bsdf_microfacet_eval_ggx_refraction', ref: 'bsdf_microfacet_eval_ggx_refraction',
    gen: next => ({ N: dirIn(next, NZ), wi: dirIn(next, [0.05, 1]), wo: glassEvalWo(next), alpha: logU(next, ALPHA_SINGULAR), ior: glassIor(next) }),
  }),
  entry('bsdf_microfacet_sample_ggx_refraction', [...REFRACT_SAMPLE_IN, ['rand', 'vec2f']], SAMPLE_OUT, SAMPLE_ABS, {
    gen: next => ({ N: dirIn(next, NZ), Ng: dirIn(next, NDIR), wi: dirIn(next, [0.05, 1]), alpha: logU(next, ALPHA_CLOSURE), ior: glassIor(next), rand: [linU(next, RAND), linU(next, RAND)] }),
    branch: i => (i[10] < 1 ? '出射(ior<1)' : '入射(ior>=1)'),
    skip: SAMPLE_TIR_GLASS, skipMax: 5e-3, negatives: [REFRACT_SAMPLE_ZERO], diagAbs: sampleAbs(4 * ULP1),
  }),
  entry('bsdf_microfacet_sample_ggx_refraction_singular', [...REFRACT_SAMPLE_IN, ['rand', 'vec2f']], SAMPLE_OUT, 8 * ULP1, {
    wgsl: 'bsdf_microfacet_sample_ggx_refraction', ref: 'bsdf_microfacet_sample_ggx_refraction',
    gen: next => ({ N: dirIn(next, NZ), Ng: dirIn(next, NDIR), wi: dirIn(next, [0.05, 1]), alpha: logU(next, ALPHA_SINGULAR), ior: glassIor(next), rand: [linU(next, UNIT), linU(next, UNIT)] }),
    skip: (ref, test, i) => GRAZING_BOTH(ref) || (i[10] < 1 && TIR_EDGE(i[8], i[10])), skipMax: 5e-3, negatives: [REFRACT_SAMPLE_ZERO],
  }),
  entry('bsdf_microfacet_sample_ggx_refraction_ior1', [...REFRACT_SAMPLE_IN, ['rand', 'vec2f']], SAMPLE_OUT, 8 * ULP1, {
    wgsl: 'bsdf_microfacet_sample_ggx_refraction', ref: 'bsdf_microfacet_sample_ggx_refraction',
    gen: next => ({ N: dirIn(next, NZ), Ng: dirIn(next, NDIR), wi: dirIn(next, [0.05, 1]), alpha: logU(next, ALPHA_CLOSURE), ior: linU(next, [1 - 5e-5, 1 + 5e-5]), rand: [linU(next, RAND), linU(next, RAND)] }),
  }),
  // 常菲涅耳纯反射（薄壁玻璃反射叶）
  entry('bsdf_microfacet_eval_ggx_constant', CONST_EVAL_IN, EVAL_OUT, 0, {
    gen: next => ({ N: dirIn(next, NZ), wi: dirIn(next, [0.05, 1]), wo: dirIn(next, [-0.2, 1]), alpha: logU(next, ALPHA_CLOSURE) }),
  }),
  entry('bsdf_microfacet_ggx_eval_constant', [...CONST_EVAL_IN, ['energy_scale', 'f32']], EVAL_OUT, 0, {
    gen: next => ({ N: dirIn(next, NZ), wi: dirIn(next, [0.05, 1]), wo: dirIn(next, [-0.2, 1]), alpha: logU(next, ALPHA_CLOSURE), energy_scale: linU(next, [1, 2]) }),
  }),
  entry('bsdf_microfacet_sample_ggx_constant', [...CONST_SAMPLE_IN, ['rand', 'vec2f']], SAMPLE_OUT, SAMPLE_ABS, {
    gen: next => ({ N: dirIn(next, NZ), Ng: dirIn(next, NDIR), wi: dirIn(next, [0.05, 1]), alpha: logU(next, ALPHA_CLOSURE), rand: [linU(next, RAND), linU(next, RAND)] }),
    skip: GRAZING, skipMax: GRAZING_MAX, negatives: [CONST_SAMPLE_ZERO], diagAbs: sampleAbs(),
  }),
  entry('bsdf_microfacet_ggx_sample_constant', [...CONST_SAMPLE_IN, ['energy_scale', 'f32'], ['rand', 'vec2f']], SAMPLE_OUT, SAMPLE_ABS, {
    gen: next => ({ N: dirIn(next, NZ), Ng: dirIn(next, NDIR), wi: dirIn(next, [0.05, 1]), alpha: logU(next, ALPHA_CLOSURE), energy_scale: linU(next, [1, 2]), rand: [linU(next, RAND), linU(next, RAND)] }),
    skip: GRAZING, skipMax: GRAZING_MAX, negatives: [CONST_SAMPLE_ZERO], diagAbs: sampleAbs(),
  }),
  // OpenPBR 薄壁玻璃
  entry('bsdf_thin_glass_fresnel', [['reflection_tint', 'vec3f'], ['transmission_tint', 'vec3f'], ['ior', 'f32'], ['cos_theta_i', 'f32']], { reflectance: 3, transmittance: 3 }, 32 * ULP1, {
    gen: next => ({
      reflection_tint: v3(next, 0, 1),
      transmission_tint: next() < 0.05 ? [0, linU(next, UNIT), 1] : v3(next, 0, 1),
      ior: logU(next, [1.01, 4]),
      cos_theta_i: linU(next, [0.02, 1]),
    }),
  }),
  // 关焦散：reflective、refractive 两个开关（输入里大于 0.5 为开）四种组合都取到
  entry('bsdf_thin_glass_fresnel_caustics', [['reflective', 'f32'], ['refractive', 'f32'], ['reflection_tint', 'vec3f'], ['transmission_tint', 'vec3f'], ['ior', 'f32'], ['cos_theta_i', 'f32']], { reflectance: 3, transmittance: 3 }, 32 * ULP1, {
    file: 'shaders/caustics.wgsl',
    call: ([refl, refr, ...rest]) => `bsdf_thin_glass_fresnel_caustics(${refl} > 0.5, ${refr} > 0.5, ${rest.join(', ')})`,
    gen: next => ({
      reflective: next() < 0.5 ? 0 : 1,
      refractive: next() < 0.5 ? 0 : 1,
      reflection_tint: v3(next, 0, 1),
      transmission_tint: next() < 0.05 ? [0, linU(next, UNIT), 1] : v3(next, 0, 1),
      ior: logU(next, [1.01, 4]),
      cos_theta_i: linU(next, [0.02, 1]),
    }),
  }),
  entry('bsdf_thin_glass_transmission_roughness', [['alpha', 'f32', UNIT], ['eta', 'f32', [1, 4]]], 1, 4 * ULP1),
  entry('bsdf_thin_glass_transmission_eval', [['N_neg', 'dir'], ['wi', 'dir'], ['wo', 'dir'], ['alpha', 'f32'], ['energy_scale', 'f32']], EVAL_OUT, 0, {
    gen: next => ({ N_neg: dirIn(next, [-1, -1]), wi: dirIn(next, [0.05, 1]), wo: dirIn(next, [-1, 0.2]), alpha: logU(next, ALPHA_CLOSURE), energy_scale: linU(next, [1, 2]) }),
  }),
  entry('bsdf_thin_glass_transmission_sample', [['N_neg', 'dir'], ['Ng', 'dir'], ['wi', 'dir'], ['alpha', 'f32'], ['energy_scale', 'f32'], ['rand', 'vec2f']], SAMPLE_OUT, SAMPLE_ABS, {
    gen: next => ({ N_neg: dirIn(next, [-1, -1]), Ng: dirIn(next, NDIR), wi: dirIn(next, [0.05, 1]), alpha: logU(next, ALPHA_CLOSURE), energy_scale: linU(next, [1, 2]), rand: [linU(next, RAND), linU(next, RAND)] }),
    skip: GRAZING_BOTH, skipMax: GRAZING_MAX, negatives: [THIN_SAMPLE_ZERO], diagAbs: sampleAbs(),
  }),
  entry('bsdf_thin_glass_transmission_sample_singular', [['N_neg', 'dir'], ['Ng', 'dir'], ['wi', 'dir'], ['alpha', 'f32'], ['energy_scale', 'f32'], ['rand', 'vec2f']], SAMPLE_OUT, 8 * ULP1, {
    wgsl: 'bsdf_thin_glass_transmission_sample', ref: 'bsdf_thin_glass_transmission_sample',
    gen: next => ({ N_neg: dirIn(next, [-1, -1]), Ng: dirIn(next, NDIR), wi: dirIn(next, [0.05, 1]), alpha: logU(next, ALPHA_SINGULAR), energy_scale: linU(next, [1, 2]), rand: [linU(next, UNIT), linU(next, UNIT)] }),
  }),
);

// ------------------------------------------------------------------------------------------------
// N2b 次表面散射（Random Walk / Random Walk Skin / Christensen-Burley）与半透漫射（Translucent BSDF）
const sss = (name, inputs, out, abs = 0, more = {}) => entry(name, inputs, out, abs, { file: SSS, ...more });
const dipoleRdJs = (a, fourthirdA) => {
  const s = Math.sqrt(3 * (1 - a));
  return 0.5 * a * (1 + Math.exp(-fourthirdA * s)) * Math.exp(-s);
};
// 避开 12 步二分法的跳变点（|Rd(xmid) − rd| < 1e-5）：在该极窄邻域内 CPU/GPU exp 的 1 ULP 差会把二分推向相邻格
const dipoleNearTie = (rd, fourthirdA) => {
  if (rd < 1e-4 || rd >= 0.995) return false;
  let x0 = 0, x1 = 1;
  for (let k = 0; k < 12; k++) {
    const xm = 0.5 * (x0 + x1);
    const fm = dipoleRdJs(xm, fourthirdA);
    if (Math.abs(fm - rd) < 1e-5) return true;
    if (fm < rd) x0 = xm; else x1 = xm;
  }
  return false;
};
const dipoleSafeRd = (next, fourthirdA) => {
  for (;;) {
    const u = next();
    const rd = u < 0.05 ? linU(next, [0, 9e-5]) : u < 0.1 ? linU(next, [0.9955, 1]) : linU(next, [2e-4, 0.994]);
    if (!dipoleNearTie(rd, fourthirdA)) return rd;
  }
};
const sssRadiusVec = next => {
  const mask = 1 + Math.floor(next() * 7); // 1..7：至少一个正通道，覆盖 1/2/3 活跃通道
  return [0, 1, 2].map(c => ((mask >> c) & 1 ? logU(next, [1e-3, 1]) : 0));
};
const dwivediV = a => 1 / Math.sqrt(1 - a ** (2.44294 - 0.0215813 * a + 0.578637 / a));
const dwivediGen = (next, extra = {}) => {
  const alpha = linU(next, [0.2, 0.999]);
  const v = dwivediV(alpha);
  const phase_log = Math.log((v + 1) / (v - 1));
  return { v, phase_log, ...extra };
};
const TRANSLUCENT_SAMPLE_ZERO = woZeroed('bsdf_translucent_sample', 'N: vec3f, Ng: vec3f, rand: vec2f', 'N, Ng, rand');
const NG_HORIZON_TR = (ref, test, i) => Math.abs(i[3] * ref[4] + i[4] * ref[5] + i[5] * ref[6]) < 1e-4;

FUNCTIONS.push(
  sss('volume_color_transmittance', [['sigma', 'vec3f'], ['t', 'f32']], 3, 0, {
    gen: next => ({
      sigma: [0, 1, 2].map(() => (next() < 0.1 ? 0 : linU(next, [0, 6]))),
      t: linU(next, [0, 4]),
    }),
    branch: i => (i[0] === 0 || i[1] === 0 || i[2] === 0 ? '含零截面' : '全正截面'),
  }),
  sss('volume_sample_channel_pdf', [['albedo', 'vec3f'], ['throughput', 'vec3f']], 3, 0, {
    gen: next => (next() < 0.05
      ? { albedo: [0, 0, 0], throughput: v3(next, 0, 1) }
      : { albedo: v3(next, 0, 1), throughput: v3(next, 0.01, 2) }),
    branch: i => (i[0] === 0 && i[1] === 0 && i[2] === 0 ? '全零回退 1/3' : '正权重归一化'),
  }),
  sss('volume_sample_channel', [['albedo', 'vec3f'], ['throughput', 'vec3f'], ['rand_in', 'f32']], { channel: 1, rand: 1, pdf: 3 }, absFor({ channel: 1, rand: 1, pdf: 3 }, { rand: 2e-5 }), {
    gen: next => {
      const zero = next() < 0.05;
      const albedo = zero ? [0, 0, 0] : v3(next, 0.1, 1);
      const throughput = v3(next, 0.1, 1);
      const w = [0, 1, 2].map(c => Math.abs(albedo[c] * throughput[c]));
      const sw = w[0] + w[1] + w[2];
      const p0 = sw > 0 ? w[0] / sw : 1 / 3;
      const p01 = sw > 0 ? (w[0] + w[1]) / sw : 2 / 3;
      let rand_in;
      do { rand_in = linU(next, [0, 0.9999]); } while (Math.abs(rand_in - p0) < 1e-4 || Math.abs(rand_in - p01) < 1e-4);
      return { albedo, throughput, rand_in };
    },
    branch: i => (i[0] === 0 && i[1] === 0 && i[2] === 0 ? '全零回退' : '通道采样'),
  }),
  sss('phase_henyey_greenstein', [['cos_theta', 'f32'], ['g', 'f32']], 1, 0, {
    gen: next => ({
      cos_theta: linU(next, [-1, 1]),
      g: next() < 0.1 ? linU(next, [-9e-4, 9e-4]) : (next() < 0.5 ? -1 : 1) * logU(next, [2e-3, 0.95]),
    }),
    branch: i => (Math.abs(i[1]) < 1e-3 ? '各向同性' : i[1] > 0 ? '前向' : '后向'),
  }),
  // |g| 取 [0.05, 0.85] 与各向同性支 |g| < 1e-3：|g| -> 1 时 pdf 对 cos_theta 的对数导数达 3g/(1-g)^2 > 10^3，
  // |g| -> 0 时 (1+g^2-k^2)/(2g) 放大 O(1) 抵消误差；全范围 [2e-3, 0.95] 的相位求值由上一项 abs=0 覆盖，分布由 4π χ² 覆盖
  sss('phase_henyey_greenstein_sample', [['D', 'dir'], ['g', 'f32'], ['rand', 'vec2f']], { wo: 3, pdf: 1 }, absFor({ wo: 3, pdf: 1 }, { wo: 2e-5 }), {
    gen: next => ({
      D: dirIn(next, [-1, 1]),
      g: next() < 0.1 ? linU(next, [-9e-4, 9e-4]) : (next() < 0.5 ? -1 : 1) * logU(next, [0.05, 0.85]),
      rand: [linU(next, RAND), linU(next, RAND)],
    }),
    branch: i => (Math.abs(i[3]) < 1e-3 ? '各向同性' : i[3] > 0 ? '前向' : '后向'),
  }),
  sss('bssrdf_dipole_compute_Rd', [['alpha_prime', 'f32', [0, 0.999]], ['fourthirdA', 'f32', [1.33, 50]]], 1, 0),
  sss('bssrdf_dipole_compute_alpha_prime', [['rd', 'f32'], ['fourthirdA', 'f32']], 1, 0, {
    gen: next => {
      const fourthirdA = linU(next, [1.33, 50]);
      return { rd: dipoleSafeRd(next, fourthirdA), fourthirdA };
    },
    branch: i => (i[0] < 1e-4 ? '低界 0' : i[0] >= 0.995 ? '高界 0.999999' : '12步二分'),
  }),
  sss('bssrdf_setup_radius_random_walk', [['radius', 'vec3f', [1e-4, 2, 'log']], ['albedo', 'vec3f', UNIT], ['ior', 'f32', [1.01, 3.8]]], 3, 0, {
    wgsl: 'bssrdf_setup_radius', call: a => `bssrdf_setup_radius(${a.join(', ')}, 0u)`,
  }),
  sss('bssrdf_setup_radius_burley', [['radius', 'vec3f', [1e-4, 2, 'log']], ['albedo', 'vec3f', UNIT], ['ior', 'f32', [1.01, 3.8]]], 3, 0, {
    wgsl: 'bssrdf_setup_radius', call: a => `bssrdf_setup_radius(${a.join(', ')}, 1u)`,
  }),
  sss('bssrdf_setup_radius_skin', [['radius', 'vec3f'], ['albedo', 'vec3f'], ['ior', 'f32']], 3, 0, {
    wgsl: 'bssrdf_setup_radius', call: a => `bssrdf_setup_radius(${a.join(', ')}, 2u)`,
    gen: next => {
      const ior = linU(next, [1.01, 3.8]);
      const inv = 1 / ior;
      const fdr = inv * (-1.44 * inv + 0.71) + 0.668 + 0.0636 * ior;
      const fourthirdA = (4 / 3) * (1 + fdr) / (1 - fdr);
      return {
        radius: [0, 1, 2].map(() => logU(next, [1e-4, 2])),
        albedo: [0, 1, 2].map(() => dipoleSafeRd(next, fourthirdA)),
        ior,
      };
    },
  }),
  sss('bssrdf_burley_fitting', [['A', 'f32', UNIT]], 1, 0),
  sss('bssrdf_burley_eval', [['d', 'f32'], ['r', 'f32']], 1, 0, {
    gen: next => {
      const d = logU(next, [1e-4, 2]);
      const r = next() < 0.2 ? linU(next, [16.1 * d, 20 * d]) : linU(next, [0, 15.9 * d]);
      return { d, r };
    },
    branch: i => (i[1] >= 16 * i[0] ? '截断归零' : '有效扩散'),
  }),
  sss('bssrdf_burley_pdf', [['d', 'f32'], ['r', 'f32']], 1, 0, {
    gen: next => {
      const d = logU(next, [1e-4, 2]);
      const u = next();
      const r = u < 0.05 ? 0 : u < 0.25 ? linU(next, [16.1 * d, 20 * d]) : linU(next, [1e-5 * d, 15.9 * d]);
      return { d, r };
    },
    branch: i => (i[1] === 0 ? 'r==0 归零' : i[1] >= 16 * i[0] ? '截断归零' : '有效 PDF'),
  }),
  sss('bssrdf_burley_root_find', [['xi', 'f32']], 1, 1e-5, {
    gen: next => ({ xi: next() < 0.15 ? linU(next, [0.901, 0.996]) : linU(next, [1e-3, 0.899]) }),
    branch: i => (i[0] <= 0.9 ? 'xi<=0.9 拟合初值' : 'xi>0.9 尾部初值'),
  }),
  // xi 取到 0.99（r <= 13*d，h >= 9.3*d）：再贴近截断边界时 Newton 1e-6 停机门槛差一步会被 dh/dr = -r/h 放大；尾部由 root_find 与 Burley χ² 覆盖
  sss('bssrdf_burley_sample', [['d', 'f32'], ['xi', 'f32']], { r: 1, h: 1 }, 1e-5, {
    gen: next => ({ d: logU(next, [1e-4, 2]), xi: linU(next, [1e-3, 0.99]) }),
  }),
  sss('bssrdf_num_channels', [['radius', 'vec3f']], 1, 0, {
    gen: next => ({ radius: [0, 1, 2].map(() => (next() < 0.35 ? 0 : logU(next, [1e-4, 2]))) }),
  }),
  sss('bssrdf_sample', [['radius', 'vec3f'], ['xi_in', 'f32']], { r: 1, h: 1 }, 1e-5, {
    gen: next => {
      const radius = sssRadiusVec(next);
      const nc = radius.filter(x => x > 0).length;
      let xi_in, frac;
      do {
        xi_in = linU(next, [0, 1]);
        frac = (xi_in * nc) % 1;
      } while (frac < 2e-3 || frac > 0.99);
      return { radius, xi_in };
    },
    branch: i => `${[i[0], i[1], i[2]].filter(x => x > 0).length} 活跃通道`,
  }),
  sss('bssrdf_eval', [['radius', 'vec3f'], ['r', 'f32']], 3, 0, {
    gen: next => {
      const radius = sssRadiusVec(next);
      const rmax = Math.max(...radius);
      let r;
      do { r = linU(next, [1e-4 * rmax, 18 * rmax]); } while (radius.some(d => d > 0 && Math.abs(r - 16 * d) < 1e-3 * d));
      return { radius, r };
    },
  }),
  sss('bssrdf_pdf', [['radius', 'vec3f'], ['r', 'f32']], 1, 0, {
    gen: next => {
      const radius = sssRadiusVec(next);
      const rmax = Math.max(...radius);
      let r;
      do { r = linU(next, [1e-4 * rmax, 18 * rmax]); } while (radius.some(d => d > 0 && Math.abs(r - 16 * d) < 1e-3 * d));
      return { radius, r };
    },
  }),
  sss('subsurface_disk_eval', [['radius', 'vec3f'], ['disk_r', 'f32'], ['r', 'f32']], 3, 0, {
    gen: next => {
      const radius = sssRadiusVec(next);
      const rmax = Math.max(...radius);
      let disk_r, r;
      do { disk_r = linU(next, [1e-3 * rmax, 15 * rmax]); } while (radius.some(d => d > 0 && Math.abs(disk_r - 16 * d) < 1e-3 * d));
      do { r = linU(next, [disk_r, 18 * rmax]); } while (radius.some(d => d > 0 && Math.abs(r - 16 * d) < 1e-3 * d));
      return { radius, disk_r, r };
    },
  }),
  // Chiang 7 阶指数多项式系数达 7116，g > 0.8 且极低反照率处 FMA 舍入差逼近 1e-4；取 albedo ∈ [0.01, 1], g ∈ [0, 0.8]
  sss('subsurface_random_walk_remap_chiang', [['albedo', 'f32', [0.01, 1]], ['d', 'f32', [1e-4, 2, 'log']], ['g', 'f32', [0, 0.8]]], 2, 0),
  // Van de Hulst 在 color -> 0 时 1 - s^2 相消到 5e-6，再除 1 - g*s^2 放大；取 color ∈ [0.01, 1], g ∈ [-0.95, 0.95] 覆盖高低反照率与正负各向异性
  sss('subsurface_random_walk_remap_vdh', [['color', 'vec3f', [0.01, 1]], ['radius', 'vec3f', [1e-4, 2, 'log']], ['g', 'f32', [-0.95, 0.95]]], { sigma_t: 3, alpha: 3 }, 0),
  sss('subsurface_random_walk_coefficients_vdh', [['albedo', 'vec3f'], ['radius', 'vec3f'], ['anisotropy', 'f32'], ['throughput_in', 'vec3f']], { sigma_t: 3, alpha: 3, throughput: 3 }, 0, {
    wgsl: 'subsurface_random_walk_coefficients',
    call: ([a, r, g, tp]) => `subsurface_random_walk_coefficients(${a}, ${r}, ${g}, true, ${tp})`,
    gen: next => ({
      albedo: [0, 1, 2].map(() => (next() < 0.2 ? linU(next, [0.01, 0.08]) : linU(next, [0.08, 1]))),
      radius: [0, 1, 2].map(() => logU(next, [1e-4, 2])),
      anisotropy: linU(next, [-0.95, 0.95]),
      throughput_in: v3(next, 0.05, 1),
    }),
  }),
  sss('subsurface_random_walk_coefficients_chiang', [['albedo', 'vec3f'], ['radius', 'vec3f'], ['anisotropy', 'f32'], ['throughput_in', 'vec3f']], { sigma_t: 3, alpha: 3, throughput: 3 }, 0, {
    wgsl: 'subsurface_random_walk_coefficients',
    call: ([a, r, g, tp]) => `subsurface_random_walk_coefficients(${a}, ${r}, ${g}, false, ${tp})`,
    gen: next => ({
      albedo: [0, 1, 2].map(() => (next() < 0.2 ? linU(next, [0.01, 0.08]) : linU(next, [0.08, 1]))),
      radius: [0, 1, 2].map(() => logU(next, [1e-4, 2])),
      anisotropy: linU(next, [0, 0.8]),
      throughput_in: v3(next, 0.05, 1),
    }),
  }),
  sss('eval_phase_dwivedi', [['v', 'f32'], ['phase_log', 'f32'], ['cos_theta', 'f32']], 1, 0, {
    gen: next => dwivediGen(next, { cos_theta: linU(next, [-1, 1]) }),
  }),
  sss('sample_phase_dwivedi', [['v', 'f32'], ['phase_log', 'f32'], ['rand', 'f32']], 1, 128 * ULP1, {
    gen: next => dwivediGen(next, { rand: linU(next, UNIT) }),
  }),
  sss('diffusion_length_dwivedi', [['alpha', 'f32', [0.2, 0.999]]], 1, 0),
  sss('direction_from_cosine', [['D', 'dir', [-1, 1]], ['cos_theta', 'f32', [-0.999, 0.999]], ['randv', 'f32', UNIT]], 3, 8 * ULP1),
  sss('subsurface_random_walk_pdf', [['sigma_t', 'vec3f'], ['t', 'f32'], ['hit_f', 'f32']], { pdf: 3, transmittance: 3 }, 0, {
    call: ([st, t, hf]) => `subsurface_random_walk_pdf(${st}, ${t}, ${hf} > 0.5)`,
    gen: next => ({
      sigma_t: [0, 1, 2].map(() => (next() < 0.1 ? 0 : linU(next, [0.01, 6]))),
      t: linU(next, [0, 4]),
      hit_f: next() < 0.5 ? 0 : 1,
    }),
    branch: i => (i[4] > 0.5 ? '命中表面' : '体散射'),
  }),
  sss('bsdf_translucent_eval', [['N', 'dir', NZ], ['wo', 'dir', [-1, 0.2]]], EVAL_OUT, 0, {
    branch: i => (i[5] < 0 ? '背面透射' : '正面归零'),
  }),
  sss('bsdf_translucent_sample', [['N', 'dir', NZ], ['Ng', 'dir', NDIR], ['rand', 'vec2f', RAND]], SAMPLE_OUT, SAMPLE_ABS, {
    skip: NG_HORIZON_TR, skipMax: 5e-3, negatives: [TRANSLUCENT_SAMPLE_ZERO], diagAbs: sampleAbs(),
  }),
  // 均质体积：有界指数分布采样/PDF、等角采样/PDF、解析自发光积分、原理化体积系数与面光有效射线区间
  sss('sample_exponential_distribution', [['rand', 'f32'], ['lambda', 'f32'], ['t_min', 'f32'], ['t_max', 'f32']], 1, 0, {
    gen: next => {
      const lambda = logU(next, [0.05, 16]);
      const t_min = linU(next, [0, 3]);
      const span = logU(next, [0.1, 15]);
      return { rand: linU(next, [1e-3, 1 - 1e-3]), lambda, t_min, t_max: t_min + span };
    },
    branch: i => (i[1] * (i[3] - i[2]) < 0.2 ? '低光学厚度' : '中高光学厚度'),
  }),
  sss('pdf_exponential_distribution', [['x', 'f32'], ['lambda', 'vec3f'], ['t_min', 'f32'], ['t_max', 'f32']], 3, 0, {
    gen: next => {
      const t_min = linU(next, [0, 2]);
      const span = logU(next, [0.1, 8]);
      const t_max = t_min + span;
      const lambda = [0, 1, 2].map(() => (next() < 0.1 ? 0 : logU(next, [0.05, 8])));
      return { x: linU(next, [t_min, t_max]), lambda, t_min, t_max };
    },
    branch: i => (i[1] === 0 || i[2] === 0 || i[3] === 0 ? '含零消光通道' : '全正消光'),
  }),
  sss('volume_equiangular_sample', [['ray_P', 'vec3f'], ['ray_D', 'dir'], ['light_P', 'vec3f'], ['t_min', 'f32'], ['t_max', 'f32'], ['xi', 'f32']], { x: 1, y: 1 }, absFor({ x: 1, y: 1 }, { x: 4e-5 }), {
    gen: next => {
      const ray_P = v3(next, -3, 3);
      const ray_D = dirIn(next, [-1, 1]);
      const ref = Math.abs(ray_D[2]) < 0.9 ? [0, 0, 1] : [1, 0, 0];
      const u0 = crs(ray_D, ref);
      const u = mul(u0, 1 / Math.hypot(...u0));
      const v = crs(ray_D, u);
      const phi = next() * 2 * Math.PI;
      const perp = add(mul(u, Math.cos(phi)), v, Math.sin(phi));
      const D = logU(next, [0.1, 4]);
      const t_min = linU(next, [0, 2]);
      const t_max = t_min + logU(next, [0.2, 6]);
      const delta = linU(next, [t_min - 2 * D, t_max + 2 * D]);
      const light_P = add(add(ray_P, ray_D, delta), perp, D);
      return { ray_P, ray_D, light_P, t_min, t_max, xi: linU(next, RAND) };
    },
  }),
  sss('volume_equiangular_pdf', [['ray_P', 'vec3f'], ['ray_D', 'dir'], ['light_P', 'vec3f'], ['t_min', 'f32'], ['t_max', 'f32'], ['sample_t', 'f32']], 1, 0, {
    gen: next => {
      const ray_P = v3(next, -3, 3);
      const ray_D = dirIn(next, [-1, 1]);
      const ref = Math.abs(ray_D[2]) < 0.9 ? [0, 0, 1] : [1, 0, 0];
      const u0 = crs(ray_D, ref);
      const u = mul(u0, 1 / Math.hypot(...u0));
      const v = crs(ray_D, u);
      const phi = next() * 2 * Math.PI;
      const perp = add(mul(u, Math.cos(phi)), v, Math.sin(phi));
      const D = logU(next, [0.1, 4]);
      const t_min = linU(next, [0, 2]);
      const t_max = t_min + logU(next, [0.2, 6]);
      const delta = linU(next, [t_min - 2 * D, t_max + 2 * D]);
      const light_P = add(add(ray_P, ray_D, delta), perp, D);
      return { ray_P, ray_D, light_P, t_min, t_max, sample_t: linU(next, [t_min, t_max]) };
    },
  }),
  // Cycles 在 optical_depth ∈ (1e-5, 5e-3) 仍用单精度 (1 - expf(-od))/sigma_t，CPU 端 1-expf 相消误差可达 0.12%；
  // 被测侧在 od <= 1e-2 改用三阶泰勒（精度 < 1e-7），此处对拍覆盖 Cycles 无相消的零消光、od <= 1e-5 与 od >= 5e-3 三段，
  // 过渡段 (1e-5, 1e-2] 由 fncheck.test.mjs 直接对双精度解析真值核验（相对误差 < 1e-6）
  sss('volume_emission_integrate', [['emission', 'vec3f'], ['sigma_t', 'vec3f'], ['t', 'f32']], 3, 0, {
    gen: next => {
      const u = next();
      const t = logU(next, [1e-3, 10]);
      const sigma_t = u < 0.1
        ? [0, 0, 0]
        : u < 0.35
          ? [0, 1, 2].map(() => logU(next, [1e-9, 9e-6]) / t)
          : [0, 1, 2].map(() => (next() < 0.15 ? 0 : logU(next, [5e-3, 20]) / t));
      return { emission: v3(next, 0, 5), sigma_t, t };
    },
    branch: i => {
      const od = Math.max(i[3], i[4], i[5]) * i[6];
      return od === 0 ? '零消光极限' : od <= 1e-5 ? '小光学厚度泰勒展开' : '精确解析积分';
    },
  }),
  sss('principled_volume_coeffs', [['color', 'vec3f'], ['density', 'f32'], ['absorption_color', 'vec3f'], ['emission_strength', 'f32'], ['emission_color', 'vec3f']], { sigma_t: 3, sigma_s: 3, emission: 3 }, 0, {
    gen: next => ({
      color: v3(next, 0, 1),
      density: next() < 0.1 ? 0 : logU(next, [1e-3, 20]),
      absorption_color: v3(next, 0, 1),
      emission_strength: next() < 0.25 ? 0 : logU(next, [1e-2, 10]),
      emission_color: v3(next, 0, 1),
    }),
    branch: i => (i[3] === 0 ? '零密度纯自发光' : i[7] > 0 ? '散射吸收加自发光' : '散射吸收无自发光'),
  }),
  sss('ray_plane_valid_segment', [['plane_n', 'dir'], ['ray_P_rel', 'vec3f'], ['ray_D', 'dir'], ['t_min', 'f32'], ['t_max', 'f32']], { x: 1, y: 1, z: 1 }, absFor({ x: 1, y: 1, z: 1 }, { x: 2e-5, y: 2e-5 }), {
    gen: next => {
      for (;;) {
        const plane_n = dirIn(next, [-1, 1]);
        const ray_D = dirIn(next, [-1, 1]);
        const dn = dot3(ray_D, plane_n);
        if (Math.abs(dn) < 0.05) continue;
        const ray_P_rel = v3(next, -4, 4);
        const t_min = linU(next, [0, 2]);
        const t_max = t_min + linU(next, [0.2, 6]);
        const t = -dot3(ray_P_rel, plane_n) / dn;
        if (Math.abs(t - t_min) < 1e-3 || Math.abs(t - t_max) < 1e-3) continue;
        return { plane_n, ray_P_rel, ray_D, t_min, t_max };
      }
    },
    branch: i => {
      const dn = dot3(at(i, 6), at(i, 0));
      const t = -dot3(at(i, 3), at(i, 0)) / dn;
      const lo = dn > 0 ? Math.max(i[9], t) : i[9];
      const hi = dn > 0 ? i[10] : Math.min(i[10], t);
      return lo < hi ? '正半空间有效' : '全段位于背面';
    },
  }),
  // 自发光、透明、混合闭包权重与多闭包透明瓣精确采样权重（全定义域无病态，零 skip/exempt）
  entry('svm_closure_emission_weight', [['color', 'vec3f'], ['strength', 'f32'], ['mix_weight', 'f32']], 3, 0, {
    file: APACHE,
    gen: next => {
      const u = next();
      const mix_weight = u < 0.1 ? 0 : u < 0.2 ? linU(next, [-1, -1e-4]) : linU(next, [1e-4, 2]);
      const strength = next() < 0.25 ? linU(next, [-3, -1e-4]) : next() < 0.1 ? 0 : logU(next, [1e-3, 50]);
      const color = [0, 1, 2].map(() => (next() < 0.2 ? linU(next, [-1, -1e-4]) : linU(next, [0, 2])));
      return { color, strength, mix_weight };
    },
    branch: i => (i[4] <= 0 ? 'mix<=0归零' : i[3] <= 0 ? 'strength<=0截断' : '正自发光'),
  }),
  entry('svm_closure_transparent_weight', [['color', 'vec3f'], ['mix_weight', 'f32']], 3, 0, {
    file: APACHE,
    gen: next => {
      const u = next();
      if (u < 0.1) return { color: v3(next, 0, 2), mix_weight: 0 };
      if (u < 0.2) return { color: v3(next, 0, 1), mix_weight: logU(next, [1e-9, 1e-6]) };
      if (u < 0.3) return { color: [-0.5, -0.2, -0.1], mix_weight: linU(next, [0.1, 1]) };
      return { color: v3(next, 1e-2, 2.5), mix_weight: linU(next, [1e-2, 2]) };
    },
    branch: i => {
      const w = [0, 1, 2].map(k => Math.max(i[k], 0) * Math.max(i[3], 0));
      const avg = (w[0] + w[1] + w[2]) / 3;
      return i[3] <= 0 ? 'mix<=0归零' : avg < 1e-5 ? '低于cutoff归零' : avg > 1 ? '超1叠加不截断' : '常规透明';
    },
  }),
  entry('svm_mix_closure_weights', [['fac', 'f32'], ['w', 'f32']], 2, 0, {
    file: APACHE,
    gen: next => {
      const u = next();
      const fac = u < 0.1 ? 0 : u < 0.2 ? 1 : u < 0.35 ? linU(next, [-2, -1e-4]) : u < 0.5 ? linU(next, [1 + 1e-4, 3]) : linU(next, [0, 1]);
      return { fac, w: linU(next, [0, 3]) };
    },
    branch: i => (i[0] <= 0 ? 'fac<=0全左支' : i[0] >= 1 ? 'fac>=1全右支' : '中间插值'),
  }),
  entry('closure_transparent_pick_weight', [['c_weight', 'vec3f'], ['c_sw', 'f32'], ['sum_sw', 'f32']], 3, 0, {
    file: APACHE,
    gen: next => {
      const u = next();
      const c_weight = v3(next, 1e-3, 2);
      const c_sw = u < 0.08 ? 0 : logU(next, [1e-3, 4]);
      const extra = next() < 0.2 ? 0 : logU(next, [1e-3, 6]);
      return { c_weight, c_sw, sum_sw: c_sw + extra };
    },
    branch: i => (i[3] <= 0 ? '零权重' : i[4] === i[3] ? '单透明闭包' : '多闭包选透明'),
  }),
);
