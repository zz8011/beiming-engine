// 源自 ThreeRT（github.com/meshy-dev/ThreeRT）固定提交 c946cc96bdb08979224e851a7fc67a066b1b456b 的 renderer/shaders/pathtrace.wgsl，MIT 许可，版权人 Meshy LLC（2026）。这个文件北冥有没有改过、改了什么，见 ../PROVENANCE.md，许可全文见 ../LICENSE-upstream.txt。
// SPDX-FileCopyrightText: 2026 Meshy LLC
// SPDX-FileCopyrightText: 2011-2022 Blender Foundation
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
// SPDX-License-Identifier: MIT AND Apache-2.0
// 多方许可。上游的与北冥新写的部分是 MIT。照 Cycles（Blender v5.2.3，路径相对 intern/cycles/）取的部分是 Apache-2.0
// （许可全文见仓库根的 LICENSES/Apache-2.0.txt）：
//   物体标志 SD_OBJECT_NEGATIVE_SCALE 的名字与数值：kernel/types.h
//   物体扩展表 ObjectExt 的字段名 receiver_light_set、lightgroup、shadow_terminator_shading_offset、shadow_terminator_geometry_offset：
//   kernel/types.h（KernelObject）
//   积分器参数块 KernelIntegrator 的字段名：kernel/data_template.h
// ThreeRT native path tracer. One sample per pixel per dispatch, accumulated in `film` (film.wgsl).
// Shading model mirrors UE5 DefaultLit: Lambert diffuse + GGX / Smith-joint-approx / Schlick(F90 = saturate(50 F0.g)),
// with UE's GGX multi-scattering energy conservation and diffuse energy preservation.
// Material / atmosphere extensions (docs/PARITY.md): texture pages with ray-cone LOD, alpha cutout, world mapping,
// wetness / puddles / ripples / grime, procedural facade windows, emissive animation, RIS many-light sampling, height
// fog with volumetric single scattering. Each is compiled out when the scene does not use it (FEAT).
//
// The kernel is this file and records.wgsl, sample.wgsl and trace_hw.wgsl after it (gpu.rs `KERNEL_FILES`),
// compiled for a device and a scene by WESL's conditional translation (`@if`, gpu.rs `kernel_wgsl`): a declaration
// or a statement under `@if(x)` is there only where x holds. The flags:
//   hwrt                  hardware traversal (ray queries) in the software BVH walk's place, and the translucency pass
//   strict, cutout_lite, cutout_lite2, last_direct, last_sun, light_pick
//                         a device's switches (gpu.rs `KernelSwitches`: what a GPU the kernel as written is wrong or
//                         too slow on needs)
//   (a scene's features are bits of `FEAT`, a pipeline-overridable constant)
//   merged                the merged binding layout (merged.rs: at most eight storage buffers a stage, a browser's)
//   uniform_tables        four tables in uniform buffers (merged.rs `UNIFORM_TABLES`: Android's drivers)
//   whole_tables          the seven typed tables read from the tables' buffer whole, as `merged` reads them, and
//                         no views of their sections (gpu.rs `GpuOptions::table_views`: Android's drivers)
//   guard                 the loop guard (gpu.rs `loop_guard_of`, `guard_loops`)
//   aux                   北冥：这次渲染要辅助层（gpu.rs `KernelVariant::aux`）：多一个入口 aux_sample（辅助样本），颜色样本
//                         数覆盖率。不要辅助层时编出来的颜色内核里没有这两样
//   pixel_filter          北冥：这次渲染查像素滤波表（gpu.rs `KernelVariant::pixel_filter`，成像一路）：相机射线的像素内偏移查
//                         P.filter_table。没有它时偏移就是像素滤波的两个随机数本身（盒式宽 1）
//   sample_clamp          北冥：这次渲染照 Cycles 的口径夹取（gpu.rs `KernelVariant::sample_clamp`，成像一路）：每次贡献经
//                         film_clamp_contribution。没有它时只有上游的亮度夹取
//   light_passes          北冥：光路通道那一趟（gpu.rs `KernelVariant::light_passes`；请求了光路通道时颜色那一趟之后再跑）：
//                         每次贡献另按光路分进 film 里光路通道那一块（film.wgsl），颜色、灯组等其余各格不写。没有它时内核里没有这几样
//   n2_closures           北冥：场景含 Cycles 透射/玻璃/折射/薄壁、次表面散射、或独立自发光/透明/闭包组合图（`FEAT & (F_TRANSMISSION | F_SUBSURFACE | F_CLOSURE_GRAPH) != 0`）：
//                         将 `MAX_CLOSURE` 扩至 6 并按指针传着色点，非此类场景关闭保持 `MAX_CLOSURE = 4` 与逐字不变的着色器源码
//   n2_vol_homo           北冥：场景含 Cycles 均质体积（`FEAT & F_VOL_HOMO != 0`）：启均质体积表、体积堆栈、Beer-Lambert 阴影与等角/距离 MIS，
//                         与上游 ThreeRT 的 `F_MEDIA` 物理隔离，无均质体积场景逐字不变
//   compact_attrs         北冥：场景没有贴图、材质函数、不透明粒子（`FEAT & (F_TEX | F_FUNC | F_PEMIT) == 0`，gpu.rs `compact_attrs`），
//                         也没有拼进内核的体积函数、几何函数（gpu.rs `Kernel::compact_attrs`）：三角形属性用紧凑的存法
//                         （records.wgsl `TriAttrCompact`），内核经 `tri_attr` 读
//   toon_closure          北冥：场景有卡通材质（`FEAT & F_TOON != 0`，场景包的 closure: "toon"）：卡通参数表的读法、外观脸
//                         （shader.wgsl `toon_camera_face`）与 CLOSURE_BSDF_TOON；别的场景源码逐字不变
//   caustics_reflective_off, caustics_refractive_off
//                         北冥：这次渲染照 Cycles 关反射焦散、关折射焦散（gpu.rs `KernelVariant` 的同名两项，`Params.n2.caustics_off`
//                         的两位）：射线上一次散射是漫反射时，光泽反射一类、折射一类的闭包不建（shader.wgsl `caustics_diffuse_ray`）。
//                         两样都开着（缺省）时源码逐字不变
//   adaptive_sampling     北冥：这次渲染开了自适应采样（gpu.rs `KernelVariant::adaptive_sampling`，照 Cycles）：全局参数多一块
//                         `adaptive`，film 每个像素多两格，颜色样本先看收敛标记，另有三个入口 adaptive_check、adaptive_filter_x、
//                         adaptive_filter_y（film.wgsl）；没开时内核里一样都没有
// The numbers a variant is compiled for are WESL constants (`import constants::`, gpu.rs `KernelVariant::constants`): the
// uniform tables' lengths, the loop guard's limit.
//
// 北冥：这个文件原来是内核的全部主体，现在按阶段分成了几个文件，只搬了位置。这里留下的是开头的一段：编译开关、常数、
// 全局参数、各张表的绑定与读法，外加各阶段共用的小函数。别处写着「pathtrace.wgsl 的某某函数」的，按下表去找：
//   intersect.wgsl   求交：命中记录、过程几何、软件 BVH（trace）、阴影射线与穿玻璃（shadow_tr、glass_tr、glass_at）；
//                    「只查同一个物体」的问法（trace_local）
//   shader.wgsl      材质求值：着色点与闭包的结构、求值的三步（shader_setup_from_hit、shader_eval_inputs、
//                    shader_setup_closures）；图案节点的解释器（shader_eval_pattern、svm_bevel、svm_ao）；上游的 Surface、贴图、材质函数、镂空测试（alpha_pass）、surface 与 surface_proc
//   closure.wgsl     闭包：积分器碰材质的那一组函数（surface_shader_*）；上游的 Lobes、玻璃、求值与采样（eval_bsdf_k、
//                    pdf_bsdf、sample_bsdf）
//   light.wgsl       灯光：发光体表与灯光树、环境、天空与发光体的权重、直接光（direct_light、local_lights 等）
//   volume.wgsl      体积：大气透视、高度雾、有界介质
//   integrator.wgsl  路径状态 PathState（模块级的私有变量 state，上游原来散在各处的私有全局都并在里面）、光线 Ray、
//                    积分主循环（main，相机光线也在里面）
//   film.wgsl        输出：输出缓冲 film 与读写它的一组函数（film_add_light、film_write_aux、film_write_sample）；第 1 组的缓冲；
//                    Cycles 口径的夹取的分发（film_clamp_contribution）与像素滤波表的读法（filter_table_value）
// 拼接次序见 gpu.rs 的 `KERNEL_FILES`；本文件必须排第一个（模块的 import 与 enable 要在声明之前）。
@if(uniform_tables) import constants::{UT_TEX_INFO, UT_OBJECTS, UT_INSTANCES, UT_MEDIA};
@if(merged || guard) import constants::GUARD_WORDS;
@if(guard) import constants::LOOP_GUARD_LIMIT;
@if(hwrt) enable wgpu_ray_query;

const PI: f32 = 3.14159265358979;
const INF: f32 = 3.0e38;
const TRI_NO_SHADOW: u32 = 1u;
const TRACE_CLOSEST: u32 = 0u;
const TRACE_SHADOW: u32 = 1u;
const TRACE_ANY: u32 = 2u;
// Any hit on any surface, alpha-cutout triangles taken as opaque (live emitter shadow rays: `emitter_tr`).
const TRACE_ANY_OPAQUE: u32 = 3u;
const TRI_MASKED: u32 = 2u;
const TRI_DYNAMIC: u32 = 4u;
// Highest texture-page mip (texpack::MIPS - 1) and the ray-cone LOD bias (negative = sharper; accumulation antialiases).
const TEX_MAX_LEVEL: f32 = 4.0;
const LOD_BIAS: f32 = 0.5;

// Pixel footprint for texture LOD: the output resolution when tracing below it (upsampled like UE TSR's mip bias).
fn lod_height() -> f32 {
    return f32(select(P.size.y, P.counts2.z, P.counts2.z > 0u));
}
// Local lights: up to RIS_EXACT are evaluated exhaustively, more are resampled from RIS_M candidates (one shadow ray).
const RIS_EXACT: u32 = 8u;
const RIS_M: u32 = 8u;
const LIGHT_GROUP: u32 = 16u; // lib.rs LIGHT_GROUP
// Emitter candidates per camera-ray hit (sample_emitter_ris).
const EMIT_RIS_M: u32 = 6u;
// Volumetric fog runs on 1 / (VOL_RATE_MASK + 1) of the pixel tiles per sample (0 = every pixel).
const VOL_RATE_MASK: u32 = 1u;
const MAT_DOUBLE_SIDED: i32 = 1;
const MAT_EMITTER_CARD: i32 = 2;
const MAT_UNLIT: i32 = 4;
// Live (real-time) mode: not in this build (the offline core). A constant, false: what is left under it is folded away.
const LIVE: bool = false;
// The live renderer's approximations (gpu::A_*; docs/RUNTIME.md "How live differs from offline"): what a live path
// leaves out or takes a cheaper way to stay in its frame, each a bit, each with the bias and the cost it was measured
// at. A pipeline's constant, as FEAT is: a kernel without one has no code for it. Offline has none; a live view has
// them all unless it asks otherwise (THREERT_APPROX), which is how a live picture is held to the offline one.
// (This build is offline only: none, a constant.)
const APPROX: u32 = 0u;
const A_GLASS_SHADOWS: u32 = 1u;   // shadow rays to the analytic lights and the sky pass glass in full, untinted (`shadow_tr`)
const A_MEDIA_SHADOWS: u32 = 2u;   // of the media only the homogeneous ones dim shadow rays (`media_shadows`)
const A_CUTOUT_PATHS: u32 = 4u;    // cutouts are opaque to rays past a camera hit's own, off mirror paths (`cutouts_opaque`)
const A_CUTOUT_EMITTERS: u32 = 8u; // cutouts are opaque to emitters' shadow rays (`emitter_tr`)
const A_FAR_EMITTERS: u32 = 16u;   // the light tree proposes no emitter beyond LT_FAR (`lt_imp`; without a tree: the emitter cull)
fn approx(a: u32) -> bool { return (APPROX & a) != 0u; }
// Features the scene uses (gpu::F_*): the rest is compiled out, so plain scenes pay nothing for them.
override FEAT: u32 = 0xffffffffu;
const F_MASKED: u32 = 1u;
const F_TRANSMISSION: u32 = 2u; // 北冥：Cycles 透射 / 玻璃 / 折射 / 薄壁（同步开启 WESL n2_closures 变体位）
const F_SUBSURFACE: u32 = 4u;   // 北冥：Cycles 次表面散射 / 半透漫射（与 F_TRANSMISSION 共同开启 WESL n2_closures 变体位）
const F_VOL_HOMO: u32 = 8u;     // 北冥：Cycles 均质体积（同步开启 WESL n2_vol_homo 变体位，与上游 F_MEDIA 物理隔离）
const F_CLOSURE_GRAPH: u32 = 16u; // 北冥：Cycles 独立自发光 / 透明 / 闭包组合图（与 F_TRANSMISSION、F_SUBSURFACE 共同开启 WESL n2_closures 变体位）
const F_FOG: u32 = 64u;
const F_VOLUME: u32 = 128u;
const F_TEX: u32 = 256u;
const F_FUNC: u32 = 512u;
const F_GLASS: u32 = 2048u;
const F_COAT: u32 = 4096u;
const F_HUGE: u32 = 8192u;
const F_INST: u32 = 16384u;
const F_MEDIA: u32 = 32768u;
const F_PEMIT: u32 = 65536u; // opaque particles: their emitter handling (nominal areas, not light-sampled ones)
const F_HMEDIA: u32 = 131072u; // homogeneous media (water): live attenuation of paths and shadow rays (media_homogeneous)
const F_AERIAL: u32 = 16777216u; // the sky's aerial perspective (aerial_tr) on segments ending on a surface
const F_PROC: u32 = 262144u; // procedural geometry (ProceduralMesh): AABB candidates in every query, `surface_proc`
const F_TINT: u32 = 524288u; // instance colours: OBJECT_STRIDE 4, `obj_tint`
const F_UNLIT: u32 = 1048576u; // MeshBasicMaterial (MAT_UNLIT)
const F_BACKGROUND: u32 = 2097152u; // scene.background (`sky_mis`)
const F_VCOLOR: u32 = 4194304u; // vertex colours (`vcolor`)
const F_GRID: u32 = 33554432u; // density grids (`vgrid`)
const F_LISTS: u32 = 134217728u; // light tiles (`lt_list_start`): a scene whose shadow-casting local lights are resampled
const F_PATTERN: u32 = 536870912u; // 北冥：有材质带图案节点（Material.pattern_count 不为 0）：材质求值走图案节点的解释器（shader_eval_pattern）
const F_MANY_LOCAL: u32 = 67108864u; // 北冥：本地灯多于 RIS_EXACT 盏：direct_light 挑一盏本地灯（功率不全相同时按功率，见 lamp_pick_on）
const F_RECT_CAMERA: u32 = 1073741824u; // 北冥：有对相机可见的矩形纯光（灯记录不带 SHADER_EXCLUDE_CAMERA）：相机射线逐盏看本地灯（bm_rect_camera）
const F_ANISOTROPIC: u32 = 2147483648u; // 北冥：有材质可能各向异性（flags 带 MATERIAL_FLAG_ANISOTROPIC）：材质求值读各向异性与切线，闭包走各向异性的 GGX
const F_SPECULAR_TINT: u32 = 268435456u; // 北冥：有材质的边缘色（Material.specular_tint）不是白：材质求值从材质记录读它
fn has(f: u32) -> bool { return (FEAT & f) != 0u; }

// 北冥：全局参数末尾追加的四块（integrator、film、table_first_ext、filter_table）。全局参数是进缓冲的格式：已有的块长度冻结；
// 要加东西就在末尾追加自己命名的一整块，并登记块名与主人。Rust 一侧的镜像是 gpu::Params 与同名的结构，库测试
// 逐字段比两侧的偏移与总长度。
// 积分器的参数，字段名照 Cycles 的 KernelIntegrator。4 个 vec4。
struct KernelIntegrator {
    // 各类弹射的上限。已定义，全 0：弹射上限现在还读上游的 P.counts.z
    @align(16) max_bounce: u32,
    max_diffuse_bounce: u32,
    max_glossy_bounce: u32,
    max_transmission_bounce: u32,
    transparent_max_bounce: u32,    // 已定义，0
    transparent_min_bounce: u32,    // 已定义，0
    min_bounce: u32,                // 已定义，0：俄罗斯轮盘的起始深度现在还读上游的 P.counts.w
    sampling_pattern: u32,          // 采样图案，只有 2（蓝噪声，Cycles 的 SAMPLING_PATTERN_BLUE_NOISE_PURE）。内核不读
    sample_clamp_direct: f32,       // 夹取的两个上限：存用户值 × 3，0 关（Cycles 关着时存 FLT_MAX）。编译开关 sample_clamp 的变体里读
    sample_clamp_indirect: f32,
    filter_glossy: f32,             // 滤光泽：存 1 / blur_glossy（照 Cycles 宿主一侧的存法），0 关（Cycles 关着时存 FLT_MAX）
    light_inv_rr_threshold: f32,    // 已定义，0
    seed: u32,                      // 随机数的全局种子。放的是用户种子过一次 hash_hp 之后的值（sample.wgsl 的 rng_start 要的那个）。
                                    // 已落地
    sobol_index_mask: u32,          // Sobol-Burley 图案下打乱后的索引取哪几位。固定是 0xffff0000；蓝噪声图案不用掩码，取数不读它
                                    // （只有夹取与体积里的保值舍入屏障拿它当「不是 0 的运行期数」）；为 0 时开渲前报错。已落地
    pass_kind: u32,                 // 这一趟调度写什么：0 颜色样本，1 辅助样本。gpu.rs 照实填；内核不读（两种样本各走自己的
                                    // 入口：main、aux_sample）
    background_transparent: u32,    // 背景对相机不可见。已落地（render-pack 照场景包填）
};
const PASS_KIND_COLOR: u32 = 0u;
const PASS_KIND_AUX: u32 = 1u;
// 输出缓冲 film 的形状（film.wgsl）。1 个 vec4。
struct KernelFilm {
    @align(16) film_stride: u32,    // 每个像素占几个 vec4：固定部分加这次渲染请求的光路通道那一块与灯组数
    film_lightgroup_first: u32,     // 第 0 个灯组在像素里的位置（固定部分的长度，请求了光路通道时再加那一块的长度）
    num_lightgroups: u32,           // 这次渲染请求的灯组数（不是场景里的灯组数）
    film_lightpath_first: u32,      // 光路通道那一块在像素里的位置（film.wgsl 的 FILM_LP_*）；0：没请求光路通道
};

// 像素滤波的重要性采样表（成像一路）。表照 Cycles 的 scene/film.cpp 在宿主一侧建（src/pixel_filter.rs），内核拿像素滤波的
// 随机数查它得到像素内的偏移（../../shaders/imaging.wgsl 的 filter_table_read，表的数由 film.wgsl 的 filter_table_value 读）。
// use_filter_table 为 0：不查表，像素内均匀抖动（盒式宽 1 与默认）。257 个 vec4。
struct KernelFilterTable {
    @align(16) use_filter_table: u32,
    reserved0: u32,
    reserved1: u32,
    reserved2: u32,
    table: array<vec4<f32>, 256>,   // FILTER_TABLE_SIZE 个数，每个 vec4 装四个
};

// 北冥：扩展参数块（2 个 vec4 = 32B，后续按预留格启用不再改动 Params 长度）。
struct KernelN2Ext {
    @align(16) has_thin_shadow: u32,
    max_volume_bounce: u32,
    world_volume: u32,
    has_object_volumes: u32,
    has_transparent_shadow: u32,
    cam_near_bits: u32,
    caustics_off: u32,              // 关焦散：位 0 反射焦散关、位 1 折射焦散关，0 两样都开（Cycles 的缺省）。宿主照请求填，按它选
                                    // 编译开关 caustics_reflective_off、caustics_refractive_off；内核不读
    world_lightgroup: u32,          // 世界（环境、背景）的灯组槽位加 1；0：世界不进任何灯组（light.wgsl 的 world_lightgroup）。宿主照场景包的
                                    // world.group 填
};

// 北冥：自适应采样（1 个 vec4，src/gpu.rs `KernelAdaptive`）。只在编译开关 adaptive_sampling 的变体里有，连同 Params 里的那一格：
// 关着时全局参数的声明与加这一块之前逐字相同（Rust 一侧的缓冲照样多这 16 字节，内核不读）。
@if(adaptive_sampling) struct KernelAdaptive {
    @align(16) threshold: f32,      // 收敛的阈值：Cycles 内核的口径，界面上的噪声阈值乘 5
    min_samples: u32,               // 最少样本数（宿主排检查点用，内核不读）
    film_adaptive_first: u32,       // 自适应那两格在像素里的位置（film.wgsl 的 FILM_ADAPTIVE_*）
    reserved: u32,
};

struct Params {
    cam_pos: vec4<f32>,   // w = tan(fov/2)
    cam_fwd: vec4<f32>,   // w = aspect
    cam_right: vec4<f32>, // w = lens radius
    cam_up: vec4<f32>,    // w = focus distance
    size: vec4<u32>,      // width, height, sample index, 北冥：蓝噪声图案的序列长（每个像素占公共序列的多长一段：这次渲染的采样数，
                          // sample.wgsl 的 rng_index_at 读；gpu.rs 开渲前填，到内核时不是 0）。上游在这一格放种子，种子挪到了
                          // integrator.seed 之后这一格是预留格，现在起了名
    counts: vec4<u32>,    // lights, emitters, max bounces, rr depth
    env: vec4<f32>,       // has env map, env width, env height, sun light index (-1 none)
    misc: vec4<f32>,      // clamp (absolute radiance), emitter total weight, env total weight, _
    sky_color: vec4<f32>, // constant sky radiance when no env map
    counts2: vec4<u32>,   // directional lights (first in `lights`), environment NEE on, output height for texture LOD (0 = traced height), first shadowed local light
    time: vec4<f32>,      // scene time (s), wetness, rain, -
    fog: vec4<f32>,       // density at fog height (1/m), height falloff (1/m), fog height, start distance (m)
    fog_color: vec4<f32>, // ambient inscattering radiance, max opacity
    vol: vec4<f32>,       // volumetric scattering albedo (0 = off), HG anisotropy, extinction scale in range, -
    vol2: vec4<f32>,      // volumetric albedo tint rgb, range (m, 0 = unlimited)
    raster: vec4<f32>,    // live: primary visibility from the raster pass (1 = on), this frame's sub-pixel jitter x, y (every camera ray's); ray tracing off (1)
    cache: vec4<f32>,     // live radiance cache (1 = on), history cap in samples, history cap in frames, -
    motion: vec4<f32>,    // live motion vectors: 1 = on, -, -, - (first dynamic triangle: group_first[1].x)
    group_first: array<vec4<u32>, 2>, // first global triangle of each traversal group ([1].x = the first dynamic one)
    light_lod: vec4<f32>, // live light LOD (lib.rs emitter_lod): reference position, d0 (0 = off)
    emit_power: vec4<f32>, // x: the emitter CDF's total without light LOD (= misc.y when it is off); y: emitter cull radius (0 = off); z: its reach in the view cone
    lod_view: vec4<f32>,   // emitter cull's view cone (lib.rs EmitterCull): forward direction, cos of the half-angle
    ltree: vec4<f32>,      // light tree (ltree.rs): -, its entry count (bits: the moving emitters' first), P(pick a moving one), candidates at camera hits (0 = off)
    procs: vec4<u32>,      // procedural geometry (F_PROC): -, object count, first record in `instances`, -
    aerial: vec4<f32>,     // the sky's aerial perspective (F_AERIAL): density multiple, Rayleigh scale, Mie scale, -
    background: vec4<f32>, // three.js scene.background (radiance), 1 (F_BACKGROUND)
    ltile: vec4<u32>,      // live light tiles (`lt_list_start`): 1 with last frame's lists (0: none), tiles a row, the grid's offset when they were built (x | y << 16), candidates a vertex the camera sees takes from its list
    ltile2: vec4<u32>,     // the traced size they were built at, -, -
    lt_cam: array<vec4<f32>, 4>, // the camera they were built under: position (w = tan(fov/2)), forward (w = aspect), right, up
    table_first: array<vec4<u32>, 3>, // each table's first vec4 in `tables` (heap.rs `Table`): light tree (0), materials, lights, light groups; emitters, tex_info, objects, instances; media, energy LUT, glass energy, emitter triangles
    word_first: vec4<u32>, // each stream's first word in `words` (heap.rs `Stream`): environment CDF (0), procedural data, vertex colours, -
    live_first: array<vec4<u32>, 2>, // the merged layout: each of group 1's vec4 sections' first vec4 in `ML.vecs` (heap.rs `Live`): cache values (0), refl, motion, direct; lists, -, -, -
    live_len: vec4<u32>,   // and the vec4s of refl, motion, direct, lists
    integrator: KernelIntegrator, // 北冥：积分器的参数
    film: KernelFilm,             // 北冥：输出缓冲的形状
    // 北冥：新表在 `tables` 里的首地址（heap.rs `Table` 里排在上游 12 张之后的）。上游的 table_first 已经占满，新表
    // 只许用这里的 8 格，取用前要登记。现在登记的六个去向：
    //   [0].x 物体扩展表（object_ext_at，已落地，全 0）   [0].y 图案节点表（pattern_node_at，已落地）
    //   [0].z、[0].w 广义 Schlick 的两张能量表（已落地）   [1].x 玻璃能量补偿 4 表（已落地）
    //   [1].y 均质体积表（cycles_volume_at，已落地）       [1].z 卡通参数表（toon_material_at，已落地）
    //   [1].w 空闲
    table_first_ext: array<vec4<u32>, 2>,
    filter_table: KernelFilterTable, // 北冥：像素滤波的表（成像一路）
    n2: KernelN2Ext,                 // 北冥：扩展参数块（薄壁阴影 + 均质体积弹射与世界/物体体积标记）
    @if(adaptive_sampling) adaptive: KernelAdaptive, // 北冥：自适应采样
};

// (`TriAttr`, a triangle's attributes: records.wgsl.)
struct Node { bmin: vec3<f32>, left_or_first: u32, bmax: vec3<f32>, count: u32 };
// See scene::GpuMaterial for the field layout.
// 北冥：材质记录是进缓冲的格式，26 个 vec4。总长度冻结：以后只能往预留格（reserved）里填，不许追加。前 18 个是上游
// 原样的；其中 base_color.rgb（底色）、base_color.a（不透明度）、params.x（金属度）、params.y（粗糙度）、layer.y
// （折射率）、emissive.rgb（自发光辐亮度，不含物体的功率倍数）照 Cycles 移植的闭包直接读，不另存一份；params.z（上游
// 的高光强度）只给上游顶替读，它与 specular_ior_level 只在折射率 1.5 时等价，所以高光等级单独存。
// mp、mt 只归上游的材质函数；图案节点的参数不放在材质记录里，材质记录只带 pattern_first、pattern_count 指向节点表
// （表的首地址在 P.table_first_ext，表的格式归做图案节点的人）。
// 第 19 格声明成四个标量，不用向量再做位转换。Rust 一侧的镜像是 scene::GpuMaterial，默认值在那里手写（边缘色白、
// 高光等级 0.5）；库测试逐字段比两侧的偏移与总长度。
struct Material {
    base_color: vec4<f32>, emissive: vec4<f32>, params: vec4<f32>, tex0: vec4<i32>, tex1: vec4<i32>, uv: vec4<f32>,
    uv2: vec4<f32>, layer: vec4<f32>, mp: array<vec4<f32>, 8>, mt: array<i32, 8>,
    specular_tint: vec3<f32>,       // 第 18 格。金属：F82 的边缘色；非金属：乘在 F0 上的颜色。默认白。已落地（纯金属读；
                                    // 场景里没有非白的边缘色时内核编译期取白，不读这一格：F_SPECULAR_TINT）
    specular_ior_level: f32,        // 高光等级，默认 0.5。已写未读
    diffuse_roughness: f32,         // 第 19 格。漫反射粗糙度，0 是朗伯。已写未读
    flags: u32,                     // MATERIAL_FLAG_*，见下
    pattern_first: u32,             // 这个材质的图案节点在节点表里的起点与个数（以节点计）。已落地（F_PATTERN 的内核读）
    pattern_count: u32,
    anisotropic: f32,               // 第 20 格。各向异性，0 到 1，默认 0。已落地（F_ANISOTROPIC 的内核读）
    anisotropic_rotation: f32,      // 各向异性的旋转（圈数），默认 0。已落地（同上）
    cycles_transmission: f32,       // Cycles 原理化透射权重（0 到 1，与 ThreeRT layer.x 物理隔离）。已落地（F_TRANSMISSION 的内核读）
    volume_index: u32,              // 物体均质体积表下标（0xffffffff 表示无体积）。已落地（F_VOL_HOMO 的内核读）
    subsurface_radius: vec3<f32>,   // 第 21 格。次表面散射半径（已乘 scale，米，各通道 ≥ 0）。已落地（F_SUBSURFACE 的内核读）
    subsurface_weight: f32,         // 次表面散射权重（0 到 1）。已落地（F_SUBSURFACE 的内核读）
    subsurface_ior: f32,            // 第 22 格。次表面折射率（默认 1.4，供 Random Walk Skin 与独立 SSS 使用）。已落地
    subsurface_anisotropy: f32,     // 次表面各向异性（Random Walk [-0.99, 0.99]，Skin/Burley [-0.99, 0.9]）。已落地
    reserved22: vec2<f32>,          // 第 22 格 zw 预留，全 0
    reserved: array<vec4<f32>, 3>,  // 第 23 到 25 格，预留，全 0（清漆、绒面、薄膜用到时在这里起名）
};
// 材质记录 flags 的位（Rust 一侧同名：scene::MATERIAL_FLAG_*，库测试逐个比数值）。空闲的位取用前要登记。
const MATERIAL_FLAG_MULTISCATTER: u32 = 1u << 0u;        // 微表面做多重散射的能量补偿（Cycles 的 distribution 选多重散射 GGX）。
                                                         // 上传前由一处按全局开关 energyCompensation 统一写。已落地
const MATERIAL_FLAG_NO_LEGACY_FUNCTION: u32 = 1u << 1u;  // 不走上游的材质函数。已定义
const MATERIAL_FLAG_ANISOTROPIC: u32 = 1u << 2u;         // 北冥：可能各向异性（参数大于 0 或节点图接了 anisotropic），节点图带切线。
                                                         // 宿主按它定 F_ANISOTROPIC，着色器不读
const MATERIAL_FLAG_CYCLES_TRANSMISSION: u32 = 1u << 3u; // 北冥：Cycles 原理化透射（读 cycles_transmission，与 ThreeRT layer.x 隔离）
const MATERIAL_FLAG_THIN_WALLED: u32 = 1u << 4u;         // 北冥：OpenPBR 薄壁电介质（Thin Wall，对 Cycles 原理化透射、薄壁次表面及独立半透生效）
const MATERIAL_FLAG_SUBSURFACE: u32 = 1u << 5u;          // 北冥：Cycles 次表面散射（读 subsurface_*，与 F_SUBSURFACE 联动）
const MATERIAL_FLAG_VOLUME_ONLY: u32 = 1u << 6u;         // 北冥：纯体积边界（无表面 BSDF，穿越时更新体积堆栈）
const MATERIAL_FLAG_HAS_VOLUME: u32 = 1u << 7u;          // 北冥：材质携带物体均质体积（与 volume_index 配套）
const MATERIAL_FLAG_CLASS_SHIFT: u32 = 8u;               // 第 8 到 11 位：闭包大类（MATERIAL_CLASS_*）。
const MATERIAL_FLAG_CLASS_MASK: u32 = 0xfu << 8u;
const MATERIAL_FLAG_SSS_METHOD_SHIFT: u32 = 12u;         // 第 12 到 13 位：次表面算法（0 = RANDOM_WALK, 1 = BURLEY, 2 = RANDOM_WALK_SKIN）
const MATERIAL_FLAG_SSS_METHOD_MASK: u32 = 0x3u << 12u;
const MATERIAL_FLAG_HAS_TRANSPARENT: u32 = 1u << 14u;    // 北冥：材质含透明闭包（独立透明或闭包组合图含透明/薄壁，供阴影射线 O(1) 快速判定）
const MATERIAL_FLAG_HAS_EMISSION: u32 = 1u << 15u;       // 北冥：材质含自发光（表面自发光参数/节点图、独立自发光或闭包组合图自发光，供宿主判定）
const MATERIAL_SSS_RANDOM_WALK: u32 = 0u;
const MATERIAL_SSS_BURLEY: u32 = 1u;
const MATERIAL_SSS_RANDOM_WALK_SKIN: u32 = 2u;
const MATERIAL_CLASS_SURFACE: u32 = 0u;
const MATERIAL_CLASS_EMISSION: u32 = 1u;
const MATERIAL_CLASS_TRANSPARENT: u32 = 2u;
const MATERIAL_CLASS_TOON: u32 = 3u;
const MATERIAL_CLASS_GLASS: u32 = 4u;                    // 北冥：独立 Glass BSDF
const MATERIAL_CLASS_REFRACTION: u32 = 5u;               // 北冥：独立 Refraction BSDF
const MATERIAL_CLASS_SUBSURFACE: u32 = 6u;               // 北冥：独立 Subsurface Scattering（薄壁位关闭）或 Translucent BSDF（薄壁位开启）
const MATERIAL_CLASS_VOLUME_ONLY: u32 = 7u;              // 北冥：纯均质体积边界（无表面着色）
const MATERIAL_CLASS_CLOSURE_GRAPH: u32 = 8u;            // 北冥：多闭包组合节点图（add_closure / mix_closure 等）
const VOLUME_NONE: u32 = 0xffffffffu;                    // 无均质体积槽位
const VOLUME_STACK_SIZE: u32 = 8u;                       // 体积堆栈深度（含末尾哨兵槽）
const VOLUME_BOUNDS_MAX: u32 = 1024u;                    // 纯体积边界穿透次数硬上限（防异常几何死循环）
// See scene::GpuLight (x = volumetric scattering scale, specular scale, rect barn-door cosine, 北冥：本地灯按功率挑的累积分布
// （lib.rs `lamp_pick_cdf`，light.wgsl `lamp_pick_on`）).
// 北冥：cy 是照 Cycles 的 KernelLight 加的一格（src/scene.rs GpuLight 的 cy）：eval_fac 与 one_minus_cosangle 的位、灯光链接的
// 成员掩码、灯组槽位与 SHADER_USE_MIS。存成整数：浮点格里放小整数的位会被驱动冲成 0
struct Light { pos: vec4<f32>, dir: vec4<f32>, color: vec4<f32>, ext: vec4<f32>, x: vec4<f32>, cy: vec4<u32> };

@group(0) @binding(0) var<uniform> P: Params;
@group(0) @binding(1) var<storage, read> tri_verts: array<vec4<f32>>;
@if(!compact_attrs) @group(0) @binding(2) var<storage, read> attrs: array<TriAttr>;
@if(compact_attrs) @group(0) @binding(2) var<storage, read> attrs: array<TriAttrCompact>;
// 北冥：三角形 i 的属性。内核读三角形属性都经这里。紧凑的存法只有三个角的法线、材质号、物体号与发光表的号：贴图坐标、切线、
// 贴图取级常数与粒子的面积只在贴图（F_TEX）、材质函数（F_FUNC）、不透明粒子（F_PEMIT）之下读，没有这三样的内核用不着，补 0
@if(!compact_attrs) fn tri_attr(i: u32) -> TriAttr { return attrs[i]; }
@if(compact_attrs) fn tri_attr(i: u32) -> TriAttr {
    let c = attrs[i];
    var a = TriAttr();
    a.n0 = vec4<f32>(c.n0.xyz, 0.0);
    a.n1 = vec4<f32>(c.n1.xyz, 0.0);
    a.n2 = vec4<f32>(c.n2.xyz, 0.0);
    a.uv.w = c.n0.w;
    a.x.y = c.n1.w;
    a.x.w = c.n2.w;
    return a;
}
// (Software traversal's trees: hardware traversal has no binding for them.)
@if(!hwrt) @group(0) @binding(3) var<storage, read> nodes: array<Node>;
@group(0) @binding(7) var textures: texture_2d_array<f32>;
@group(0) @binding(8) var samp: sampler;
@group(0) @binding(9) var env_tex: texture_2d<f32>;
// The scene's flat arrays, sections of one buffer of 32-bit words (heap.rs `Stream`), each from the word
// `P.word_first` names: the environment's CDF (floats: [0, H) the rows' marginal CDF, then H rows of W conditional
// entries; `env_cdf_at`), the procedural data (`pword`, `gdata`), the vertex colours (`vcolor_word`).
@group(0) @binding(5) var<storage, read> words: array<u32>;
// (The CDF is the buffer's first section: from word 0, no offset to read.)
fn env_cdf_at(i: u32) -> f32 { return bitcast<f32>(words[i]); }
// （北冥：绑定 11 是输出缓冲 film，声明在 film.wgsl。）
// The dynamic triangles' vertices (kernel layout, from triangle P.group_first[1].x on) as they were the previous frame.
@group(0) @binding(6) var<storage, read> prev_verts: array<vec4<f32>>;
// Model instances (scene::GpuInstance): world matrix rows, normal matrix rows, (first triangle, object, LOD offset bits, -).
struct Instance { m0: vec4<f32>, m1: vec4<f32>, m2: vec4<f32>, n0: vec4<f32>, n1: vec4<f32>, n2: vec4<f32>, info: vec4<u32>, p0: vec4<f32>, p1: vec4<f32>, p2: vec4<f32> };
// Bounded participating media (`VolumeMesh`, gpu.rs MediumGpu; F_MEDIA), P.time.w of them: world -> local affine rows,
// (volume function, shape: 0 box / 1 sphere / 2 none while its node is hidden, homogeneous, 1 = it changes with time: `VolumeFunction` `animated`, a
// simulated grid), (majorant 1/m, HG anisotropy, -, -), customData, parameters.
struct Medium { w0: vec4<f32>, w1: vec4<f32>, w2: vec4<f32>, a: vec4<u32>, b: vec4<f32>, c: vec4<f32>, p: array<vec4<f32>, 8> };

// The scene's tables: sections of one buffer of vec4s (heap.rs `Table`), each from the vec4 `P.table_first` names:
//  - materials (scene::GpuMaterial), lights (scene::GpuLight), and per LIGHT_GROUP local lights a sphere (centre,
//    radius) holding all their light (lib.rs `light_groups`);
//  - emitters: (its emitter's index: bits, cumulative weight (normalized), weight, area) for i < counts.y, then the
//    guide table: EMITTER_GUIDE + 1 entry indices (bits), four per vec4 (lib.rs emitter_cdf); the emitters'
//    triangles (`EmitterTri`); the light tree's nodes;
//  - tex_info, per texture: (u0, v0, du, dv) of its rect in the page, (layer, wrap, width, height). See texpack.rs;
//  - objects, per object (scene node): pivot (world position), world bounds size (UE ObjectPositionWS /
//    ObjectBounds), then what `OBJECT_STRIDE` says;
//  - instances (Instance), media (Medium);
//  - the GGX energy LUT: (E.x, E.y) for 32 roughness x 32 NoV, two per vec4;
//  - the glass energy table (`glass_energy`): four values per vec4.
// The buffer whole is `tables` in every layout (unsigned words: integers are read as they are, floats by a bit
// cast): the light groups, the light tree and the energy LUT are read from it, and what a scene has more of is
// another section of it, not another binding.
@group(0) @binding(4) var<storage, read> tables: array<vec4<u32>>;
fn table_f(i: u32) -> vec4<f32> { return bitcast<vec4<f32>>(tables[i]); }
fn table_i(i: u32) -> vec4<i32> { return bitcast<vec4<i32>>(tables[i]); }
// (The light tree is the buffer's first section: from vec4 0, no offset to read.)
fn lt_node(i: u32) -> vec4<f32> { return table_f(i); }
fn light_group_at(i: u32) -> vec4<f32> { return table_f(P.table_first[0].w + i); }
fn energy_at(i: u32) -> vec4<f32> { return table_f(P.table_first[2].y + i); }
fn glass_energy_at(i: u32) -> vec4<f32> { return table_f(P.table_first[2].z + i); }
// 北冥：移植的查表函数（../../shaders/util.wgsl 的 lookup_table_read_buf 一族）从表缓冲里按 float 取数，对应 Cycles 的
// kernel_data_fetch(lookup_table, i)；i 是整个表缓冲里的第几个 float。广义 Schlick 的两张表（各 4096 个数，
// ../../shaders/ggx_gen_schlick.tables）首地址在 P.table_first_ext[0].z、[0].w（以 vec4 计，这里换成 float 数）。
fn lookup_table_fetch(i: i32) -> f32 { let u = u32(i); return bitcast<f32>(tables[u >> 2u][u & 3u]); }
fn table_ggx_gen_schlick_ior_s() -> i32 { return i32(P.table_first_ext[0].z * 4u); }
fn table_ggx_gen_schlick_s() -> i32 { return i32(P.table_first_ext[0].w * 4u); }
fn table_ggx_glass_E() -> i32 { return i32(P.table_first_ext[1].x * 4u); }
fn table_ggx_glass_Eavg() -> i32 { return i32(P.table_first_ext[1].x * 4u) + 4096; }
fn table_ggx_glass_inv_E() -> i32 { return i32(P.table_first_ext[1].x * 4u) + 4352; }
fn table_ggx_glass_inv_Eavg() -> i32 { return i32(P.table_first_ext[1].x * 4u) + 8448; }
// 北冥：物体扩展表。每个物体 2 个 vec4，与上游的物体表同下标（着色点的 object）、定长；首地址在
// P.table_first_ext[0].x。各家只填自己的格子，不改长度。现在全是 0，还没有读者。Rust 一侧的镜像是 scene::GpuObjectExt。
// （运动矢量要的前后两刻变换不放这里，到做运动模糊时另定。）
struct ObjectExt {
    entity_id: f32,                 // 实体编号，存成浮点数值（小于 2^24；整数的位直接进浮点通道会被驱动冲成 0），0：不属于任何实体
    object_flag: u32,               // 物体标志，位照 Cycles 的 SD_OBJECT_*（第 3 位：物体是镜像的）
    receiver_light_set: u32,        // 灯光链接：这个物体属于哪个接收者集合
    lightgroup: u32,                // 这个物体（发光时）属于哪个灯组
    shadow_terminator_shading_offset: f32,   // 阴影终止的两个偏移（平滑网格用）
    shadow_terminator_geometry_offset: f32,
    reserved0: f32,
    reserved1: f32,
};
const OBJECT_EXT_VEC4: u32 = 2u;
const SD_OBJECT_NEGATIVE_SCALE: u32 = 1u << 3u;
// 北冥：图案节点表。每个节点 PATTERN_NODE_VEC4 个 vec4，首地址在 P.table_first_ext[0].y；材质记录的 pattern_first、
// pattern_count 以节点计。格式见 Rust 一侧 pack.rs 的 PATTERN_*（第一个 vec4 按 u32：种类与整数参数；第二个按 f32）。
struct PatternNode { a: vec4<u32>, b: vec4<f32> };
const PATTERN_NODE_VEC4: u32 = 2u;
const PATTERN_BEVEL: u32 = 1u;
const PATTERN_AO: u32 = 2u;
const PATTERN_SMOOTHSTEP: u32 = 3u;
const PATTERN_MIX: u32 = 4u;
const PATTERN_VALUES: u32 = 8u;
fn pattern_node_at(i: u32) -> PatternNode {
    let b = P.table_first_ext[0].y + i * PATTERN_NODE_VEC4;
    return PatternNode(tables[b], bitcast<vec4<f32>>(tables[b + 1u]));
}
fn object_ext_at(object: u32) -> ObjectExt {
    let b = P.table_first_ext[0].x + object * OBJECT_EXT_VEC4;
    let r0 = tables[b];
    let r1 = tables[b + 1u];
    return ObjectExt(bitcast<f32>(r0.x), r0.y, r0.z, r0.w, bitcast<f32>(r1.x), bitcast<f32>(r1.y), bitcast<f32>(r1.z), bitcast<f32>(r1.w));
}
// 北冥：Cycles 均质体积表（每项 3 个 vec4 = 48 字节，首地址在 P.table_first_ext[1].y）。
// Rust 一侧镜像为 scene::GpuCyclesVolume（sigma_t_g = [sigma_t.rgb, g], sigma_s_f = [sigma_s.rgb, flags_bits], emission_p = [emission.rgb, 0]）。
@if(n2_vol_homo) {
    struct CyclesVolume {
        sigma_t_g: vec4<f32>,
        sigma_s_f: vec4<f32>,
        emission_p: vec4<f32>,
    };
    const CYCLES_VOLUME_VEC4: u32 = 3u;
    fn cycles_volume_at(i: u32) -> CyclesVolume {
        let b = P.table_first_ext[1].y + i * CYCLES_VOLUME_VEC4;
        return CyclesVolume(table_f(b), table_f(b + 1u), table_f(b + 2u));
    }
}
// 北冥：卡通参数表（每个材质记录一项，同材质号；不是卡通的材质那一项全 0），每项 TOON_MATERIAL_VEC4 个 vec4，首地址在
// P.table_first_ext[1].z。Rust 一侧镜像为 scene::GpuToonMaterial，由场景包读入器写（pack.rs 的 toon_record）。只在有卡通材质的
// 场景的内核里（编译开关 toon_closure）。各格都是 vec4，三维向量后面不紧跟标量（见 ../STRUCTURES.md 总则）
@if(toon_closure) {
    struct ToonMaterial {
        lit: vec4<f32>,       // rgb 亮面色，a step1
        shade1: vec4<f32>,    // rgb 一档暗面色，a feather1（不小于 0.015）
        shade2: vec4<f32>,    // rgb 二档暗面色，a step2
        rim: vec4<f32>,       // rgb 边缘光色，a feather2（不小于 0.015）
        shape: vec4<f32>,     // shadowDepth、castShade、rimAmt、rimPower
        more: vec4<u32>,      // rimInside、rimDirK、indirectGain 的位，主光在灯表里的下标（TOON_NO_KEY：没有主光）
    };
    const TOON_MATERIAL_VEC4: u32 = 6u;
    const TOON_NO_KEY: u32 = 0xffffffffu;
    fn toon_material_at(i: u32) -> ToonMaterial {
        let b = P.table_first_ext[1].z + i * TOON_MATERIAL_VEC4;
        return ToonMaterial(table_f(b), table_f(b + 1u), table_f(b + 2u), table_f(b + 3u), table_f(b + 4u), tables[b + 5u]);
    }
}
// An emitter's triangle (lib.rs `GpuEmitterTri`): in world space, the light list's own copy, so a light sample reads
// no placement (what moves it is copied again: emitter_fill.wgsl); `tri`: its triangle in the triangles' table
// (attributes: `emitter_attrs`), `inst`: the instance that places it (NO_INST: none), `code`: the light tree's path
// code (0: not one of the tree's), EMITTER_MOVES if it moves.
struct EmitterTri { v0: vec3<f32>, tri: u32, e1: vec3<f32>, inst: u32, e2: vec3<f32>, code: u32 };
const EMITTER_TRI_VEC4: u32 = 3u;
const EMITTER_MOVES: u32 = 0x80000000u;
fn emitter_tri_at(i: u32) -> EmitterTri {
    let b = P.table_first[2].w + i * EMITTER_TRI_VEC4;
    let r0 = tables[b];
    let r1 = tables[b + 1u];
    let r2 = tables[b + 2u];
    return EmitterTri(bitcast<vec3<f32>>(r0.xyz), r0.w, bitcast<vec3<f32>>(r1.xyz), r1.w, bitcast<vec3<f32>>(r2.xyz), r2.w);
}
// The seven tables read at every hit or light, through `material_at`, `light_at`, `emitter_at`, `tex_info_at`,
// `object_at`, `instance_at` and `medium_at` in every layout.
@if(merged || whole_tables) {
    // The merged layout (merged.rs: a browser's eight storage buffers), and a device whose driver reads the views below
    // wrong (gpu.rs `GpuOptions::table_views`: Android): from the buffer whole, a record made of its vec4s (their
    // counts: the tests hold them to the renderer's records). Slower than the views below where it was measured
    // (docs/RUNTIME.md "The scene's tables"): an offset from the parameters at every read, the records' assembly.
    const MATERIAL_VEC4: u32 = 26u;
    const LIGHT_VEC4: u32 = 6u;
    const INSTANCE_VEC4: u32 = 10u;
    const MEDIUM_VEC4: u32 = 14u;
    fn material_at(i: u32) -> Material {
        let b = P.table_first[0].y + i * MATERIAL_VEC4;
        let t0 = table_i(b + 16u);
        let t1 = table_i(b + 17u);
        let st = table_f(b + 18u);
        let fl = tables[b + 19u];
        let an = tables[b + 20u];
        let ss0 = table_f(b + 21u);
        let ss1 = table_f(b + 22u);
        return Material(table_f(b), table_f(b + 1u), table_f(b + 2u), table_i(b + 3u), table_i(b + 4u), table_f(b + 5u), table_f(b + 6u), table_f(b + 7u),
            array<vec4<f32>, 8>(table_f(b + 8u), table_f(b + 9u), table_f(b + 10u), table_f(b + 11u), table_f(b + 12u), table_f(b + 13u), table_f(b + 14u), table_f(b + 15u)),
            array<i32, 8>(t0.x, t0.y, t0.z, t0.w, t1.x, t1.y, t1.z, t1.w),
            st.xyz, st.w, bitcast<f32>(fl.x), fl.y, fl.z, fl.w,
            bitcast<f32>(an.x), bitcast<f32>(an.y), bitcast<f32>(an.z), an.w,
            ss0.xyz, ss0.w, ss1.x, ss1.y, ss1.zw,
            array<vec4<f32>, 3>(table_f(b + 23u), table_f(b + 24u), table_f(b + 25u)));
    }
    fn light_at(i: u32) -> Light {
        let b = P.table_first[0].z + i * LIGHT_VEC4;
        return Light(table_f(b), table_f(b + 1u), table_f(b + 2u), table_f(b + 3u), table_f(b + 4u), tables[b + 5u]);
    }
    fn emitter_at(i: u32) -> vec4<f32> { return table_f(P.table_first[1].x + i); }
    fn tex_info_at(i: u32) -> vec4<f32> { return table_f(P.table_first[1].y + i); }
    fn object_at(i: u32) -> vec4<f32> { return table_f(P.table_first[1].z + i); }
    fn instance_at(i: u32) -> Instance {
        let b = P.table_first[1].w + i * INSTANCE_VEC4;
        return Instance(table_f(b), table_f(b + 1u), table_f(b + 2u), table_f(b + 3u), table_f(b + 4u), table_f(b + 5u), tables[b + 6u], table_f(b + 7u), table_f(b + 8u), table_f(b + 9u));
    }
    fn medium_at(i: u32) -> Medium {
        let b = P.table_first[2].x + i * MEDIUM_VEC4;
        return Medium(table_f(b), table_f(b + 1u), table_f(b + 2u), tables[b + 3u], table_f(b + 4u), table_f(b + 5u),
            array<vec4<f32>, 8>(table_f(b + 6u), table_f(b + 7u), table_f(b + 8u), table_f(b + 9u), table_f(b + 10u), table_f(b + 11u), table_f(b + 12u), table_f(b + 13u)));
    }
} @else {
    // Where a stage has bindings to spare, each of the seven's section is bound again as an array of its own type
    // (gpu.rs `Gpu::scene_bind_group`: the same buffer, from the section's first byte): a read is one typed load.
    @group(0) @binding(12) var<storage, read> materials: array<Material>;
    @group(0) @binding(13) var<storage, read> lights: array<Light>;
    @group(0) @binding(14) var<storage, read> emitters: array<vec4<f32>>;
    fn material_at(i: u32) -> Material { return materials[i]; }
    fn light_at(i: u32) -> Light { return lights[i]; }
    fn emitter_at(i: u32) -> vec4<f32> { return emitters[i]; }
    @if(uniform_tables) {
        // The uniform tables (merged.rs `UNIFORM_TABLES`): these four from sized uniform arrays, copies of their
        // sections, every index held to the array (a scene with more entries than one holds reads the last for the
        // rest; nothing outside the buffer is read).
        @group(0) @binding(15) var<uniform> tex_info: array<vec4<f32>, UT_TEX_INFO>;
        @group(0) @binding(16) var<uniform> objects: array<vec4<f32>, UT_OBJECTS>;
        @group(0) @binding(17) var<uniform> instances: array<Instance, UT_INSTANCES>;
        @group(0) @binding(18) var<uniform> media: array<Medium, UT_MEDIA>;
        fn tex_info_at(i: u32) -> vec4<f32> { return tex_info[min(i, UT_TEX_INFO - 1u)]; }
        fn object_at(i: u32) -> vec4<f32> { return objects[min(i, UT_OBJECTS - 1u)]; }
        fn instance_at(i: u32) -> Instance { return instances[min(i, UT_INSTANCES - 1u)]; }
        fn medium_at(i: u32) -> Medium { return media[min(i, UT_MEDIA - 1u)]; }
    } @else {
        @group(0) @binding(15) var<storage, read> tex_info: array<vec4<f32>>;
        @group(0) @binding(16) var<storage, read> objects: array<vec4<f32>>;
        @group(0) @binding(17) var<storage, read> instances: array<Instance>;
        @group(0) @binding(18) var<storage, read> media: array<Medium>;
        fn tex_info_at(i: u32) -> vec4<f32> { return tex_info[i]; }
        fn object_at(i: u32) -> vec4<f32> { return objects[i]; }
        fn instance_at(i: u32) -> Instance { return instances[i]; }
        fn medium_at(i: u32) -> Medium { return media[i]; }
    }
}
// Density grids (gpu.rs F_GRID, `GridsGpu`): field A of every grid, stacked along z; one cell in scenes without.
@group(0) @binding(10) var grid_tex: texture_3d<f32>;
// Vertex colours (three.js `vertexColors`; gpu.rs F_VCOLOR): three sRGB 8-bit colours per triangle.
fn vcolor_word(k: u32) -> u32 { return words[P.word_first.z + k]; }
fn vcolor(t: u32, u: f32, v: f32) -> vec3<f32> {
    let c0 = srgb_to_linear(unpack4x8unorm(vcolor_word(t * 3u)).rgb);
    let c1 = srgb_to_linear(unpack4x8unorm(vcolor_word(t * 3u + 1u)).rgb);
    let c2 = srgb_to_linear(unpack4x8unorm(vcolor_word(t * 3u + 2u)).rgb);
    return c0 * (1.0 - u - v) + c1 * u + c2 * v;
}


fn inst_vec(r: Instance, v: vec3<f32>) -> vec3<f32> { return vec3<f32>(dot(r.m0.xyz, v), dot(r.m1.xyz, v), dot(r.m2.xyz, v)); }
fn inst_normal(r: Instance, n: vec4<f32>) -> vec4<f32> {
    return vec4<f32>(normalize(vec3<f32>(dot(r.n0.xyz, n.xyz), dot(r.n1.xyz, n.xyz), dot(r.n2.xyz, n.xyz))), n.w);
}
// A model-space triangle's `x` (texel density, object, ...) as its instance has it: the instance's texture LOD offset
// and object (the record's `info`).
fn inst_x(info: vec4<u32>, x: vec4<f32>) -> vec4<f32> {
    return vec4<f32>(x.x + bitcast<f32>(info.z), bitcast<f32>(info.y), x.z, x.w);
}
// A model-space triangle's shading attributes placed by instance r (scene::instance_attr).
fn inst_attr(r: Instance, a: TriAttr) -> TriAttr {
    var b = a;
    b.n0 = inst_normal(r, a.n0);
    b.n1 = inst_normal(r, a.n1);
    b.n2 = inst_normal(r, a.n2);
    // 北冥：镜像的实例（线性部分行列式为负）副切线的符号跟着翻，同宿主一侧的 skin::world_tangent：副切线在世界空间叉乘
    // （cross(N, T) · w），镜像下比实例矩阵乘模型空间的副切线多一个负号；Cycles 在物体空间算再乘法线矩阵（svm_node_normal_map）
    let mirrored = dot(r.m0.xyz, cross(r.m1.xyz, r.m2.xyz)) < 0.0;
    b.t = vec4<f32>(normalize(inst_vec(r, a.t.xyz)), select(a.t.w, -a.t.w, mirrored));
    b.x = inst_x(r.info, a.x);
    return b;
}

// ------------------------------------------------------------------------------------------------
// 北冥：各阶段共用的小函数与循环守卫（原来散在文件各处，内容没动）

fn pcg(v: u32) -> u32 {
    let s = v * 747796405u + 2891336453u;
    let w = ((s >> ((s >> 28u) + 4u)) ^ s) * 277803737u;
    return (w >> 22u) ^ w;
}

fn power_heuristic(a: f32, b: f32) -> f32 {
    let a2 = a * a;
    return a2 / max(a2 + b * b, 1e-20);
}

fn non_finite(v: vec3<f32>) -> bool {
    let b = bitcast<vec3<u32>>(v) & vec3<u32>(0x7fffffffu);
    return any(b >= vec3<u32>(0x7f800000u));
}

fn luminance(c: vec3<f32>) -> f32 {
    return dot(c, vec3<f32>(0.2126, 0.7152, 0.0722));
}

fn offset_origin(p: vec3<f32>, n: vec3<f32>) -> vec3<f32> {
    return p + n * (1e-4 * max(1.0, max(abs(p.x), max(abs(p.y), abs(p.z)))));
}

// The loop guard (gpu.rs `loop_guard_of`; docs/RUNTIME.md "The engine in a browser"): every loop of the kernel, the
// scene's functions' too, begins with `if (loop_guard()) { break; }` (gpu.rs `guard_loops`, a pass over the variant's
// syntax tree). The kernel's traversals follow indices they read from buffers and end only on sound data; with the
// guard a dispatch always ends: an invocation's iterations are counted over all its loops together, past
// LOOP_GUARD_LIMIT it leaves them, and the invocations stopped are counted for the renderer to read back.
@if(guard) var<private> LOOP_GUARD_N: u32 = 0u;
@if(guard) fn loop_guard() -> bool {
    LOOP_GUARD_N += 1u;
    if (LOOP_GUARD_N == LOOP_GUARD_LIMIT + 1u) { loop_guard_stopped(); }
    return LOOP_GUARD_N > LOOP_GUARD_LIMIT;
}
