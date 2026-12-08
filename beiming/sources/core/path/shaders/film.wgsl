// 源自 ThreeRT（github.com/meshy-dev/ThreeRT）固定提交 c946cc96bdb08979224e851a7fc67a066b1b456b 的 renderer/shaders/pathtrace.wgsl（北冥按阶段分出的一段：输出），MIT 许可，版权人 Meshy LLC（2026）。这个文件北冥有没有改过、改了什么，见 ../PROVENANCE.md，许可全文见 ../LICENSE-upstream.txt。
// ------------------------------------------------------------------------------------------------
// What a live trace leaves the live passes (live.wgsl).

// Group 1, the buffers the kernel writes, used through the functions below in every layout:
//  - refl: reflection resolve inputs (live; live.wgsl `refl`), 2 per traced pixel: the camera hit's specular-lobe ray
//    (radiance it brought back, its lobe pdf; pdf 0 = the pixel sampled another lobe), (specular albedo E at the hit,
//    octahedral ray direction). Neighbours reuse each other's rays weighted by their own BRDF (Lumen / SSSR);
//  - motion_out: live motion vectors per traced pixel: where the camera hit was the previous frame, as a world-space
//    offset (w = 1: on a moving triangle);
//  - direct_out: live deterministic direct light per traced pixel (`state.legacy.dl_det` at the camera hit; w: the light it
//    reports, "Light tiles");
//  - light_lists: the light tiles' lists, 64 vec4s a tile, as the live pass `light_tiles` made them last frame;
//  - cache_keys, cache_acc, cache_val: the radiance cache (below, at `cache_on`);
//  - loop_guard_trips: the loop guard's count (first word: the invocations a loop of which was stopped).
@if(merged) {
    // The merged layout (merged.rs: a browser's eight storage buffers): one buffer (gpu.rs `KernelBufs`; heap.rs
    // `Live` places its parts). The radiance cache's atomic words and the loop guard's count are at fixed places (the
    // cache's size is the kernel's own constant); the vec4 arrays follow as the sections of `vecs`, each from the
    // vec4 `P.live_first` names and as long as `P.live_len` says, so a view of another size is the same kernel. What
    // the live passes read of it they bind as buffers of their own (a section starts at a multiple of 256 bytes).
    struct MergedLive {
        cache_keys: array<atomic<u32>, CACHE_SIZE>,
        @align(256) cache_acc: array<atomic<u32>, CACHE_SIZE * 8u>,
        @align(256) @size(512) loop_guard_trips: array<atomic<u32>, GUARD_WORDS>,
        @align(256) vecs: array<vec4<f32>>,
    };
    @group(1) @binding(1) var<storage, read_write> ML: MergedLive;
    fn refl_len() -> u32 { return P.live_len.x; }
    fn refl_store(i: u32, v: vec4<f32>) { ML.vecs[P.live_first[0].y + i] = v; }
    fn motion_len() -> u32 { return P.live_len.y; }
    fn motion_store(i: u32, v: vec4<f32>) { ML.vecs[P.live_first[0].z + i] = v; }
    fn direct_len() -> u32 { return P.live_len.z; }
    fn direct_load(i: u32) -> vec4<f32> { return ML.vecs[P.live_first[0].w + i]; }
    fn direct_store(i: u32, v: vec4<f32>) { ML.vecs[P.live_first[0].w + i] = v; }
    fn lists_len() -> u32 { return P.live_len.w; }
    fn list_load(i: u32) -> vec4<f32> { return ML.vecs[P.live_first[1].x + i]; }
    fn cache_key_load(i: u32) -> u32 { return atomicLoad(&ML.cache_keys[i]); }
    fn cache_key_claim(i: u32, k: u32) -> bool { let r = atomicCompareExchangeWeak(&ML.cache_keys[i], 0u, k); return r.exchanged || r.old_value == k; }
    fn cache_key_clear(i: u32) { atomicStore(&ML.cache_keys[i], 0u); }
    fn cache_acc_add(i: u32, v: u32) -> u32 { return atomicAdd(&ML.cache_acc[i], v); }
    fn cache_acc_load(i: u32) -> u32 { return atomicLoad(&ML.cache_acc[i]); }
    fn cache_acc_clear(i: u32) { atomicStore(&ML.cache_acc[i], 0u); }
    // (The cache's values are `vecs`' first section: from vec4 0.)
    fn cache_val_load(i: u32) -> vec4<f32> { return ML.vecs[i]; }
    fn cache_val_store(i: u32, v: vec4<f32>) { ML.vecs[i] = v; }
    @if(guard) fn loop_guard_stopped() { atomicAdd(&ML.loop_guard_trips[0], 1u); }
} @else {
    @group(1) @binding(1) var<storage, read_write> cache_keys: array<atomic<u32>>;
    @group(1) @binding(2) var<storage, read_write> cache_acc: array<atomic<u32>>;
    @group(1) @binding(3) var<storage, read_write> cache_val: array<vec4<f32>>;
    @group(1) @binding(4) var<storage, read> light_lists: array<vec4<f32>>;
    @group(1) @binding(5) var<storage, read_write> refl: array<vec4<f32>>;
    @group(1) @binding(6) var<storage, read_write> motion_out: array<vec4<f32>>;
    @group(1) @binding(7) var<storage, read_write> direct_out: array<vec4<f32>>;
    fn refl_len() -> u32 { return arrayLength(&refl); }
    fn refl_store(i: u32, v: vec4<f32>) { refl[i] = v; }
    fn motion_len() -> u32 { return arrayLength(&motion_out); }
    fn motion_store(i: u32, v: vec4<f32>) { motion_out[i] = v; }
    fn direct_len() -> u32 { return arrayLength(&direct_out); }
    fn direct_load(i: u32) -> vec4<f32> { return direct_out[i]; }
    fn direct_store(i: u32, v: vec4<f32>) { direct_out[i] = v; }
    fn lists_len() -> u32 { return arrayLength(&light_lists); }
    fn list_load(i: u32) -> vec4<f32> { return light_lists[i]; }
    fn cache_key_load(i: u32) -> u32 { return atomicLoad(&cache_keys[i]); }
    fn cache_key_claim(i: u32, k: u32) -> bool { let r = atomicCompareExchangeWeak(&cache_keys[i], 0u, k); return r.exchanged || r.old_value == k; }
    fn cache_key_clear(i: u32) { atomicStore(&cache_keys[i], 0u); }
    fn cache_acc_add(i: u32, v: u32) -> u32 { return atomicAdd(&cache_acc[i], v); }
    fn cache_acc_load(i: u32) -> u32 { return atomicLoad(&cache_acc[i]); }
    fn cache_acc_clear(i: u32) { atomicStore(&cache_acc[i], 0u); }
    fn cache_val_load(i: u32) -> vec4<f32> { return cache_val[i]; }
    fn cache_val_store(i: u32, v: vec4<f32>) { cache_val[i] = v; }
    @if(guard) {
        @group(1) @binding(8) var<storage, read_write> loop_guard_trips: array<atomic<u32>, GUARD_WORDS>;
        fn loop_guard_stopped() { atomicAdd(&loop_guard_trips[0], 1u); }
    }
    // The pixels of this sample that `finish` ends (below `cache_end`): their number, then a record each.
    struct Deferred { n: atomic<u32>, recs: array<vec4<u32>> };
    @group(1) @binding(9) var<storage, read_write> deferred: Deferred;
}

// ------------------------------------------------------------------------------------------------
// (The live radiance cache is not in this build; group 1 still declares its buffers, by these sizes.)

const CACHE_SIZE: u32 = 262144u;     // entries, a power of two (gpu.rs CACHE_SIZE)

// ------------------------------------------------------------------------------------------------
// 北冥：输出缓冲 film。上游是每个像素一个写死的结构（5 个 vec4），这里换成一块 vec4 的数组：每个像素占
// P.film.film_stride 个 vec4，前面是固定部分（下面的位置常数），后面是这次渲染请求的灯组，从
// P.film.film_lightgroup_first 开始、共 P.film.num_lightgroups 个。步长与灯组的起点一律从全局参数读，这里与
// Rust 一侧（gpu.rs）都不写死数字。步长不小于固定部分加灯组数：Rust 一侧把它向上取到 4 的倍数（64 字节），
// 末尾多出来的格子没人读写。
// 这是进缓冲的格式：固定部分的各个位置冻结，以后加固定通道只能填预留的两格。
// film 只经下面 film_ 开头的函数读写，别处不许下标 film。
@group(0) @binding(11) var<storage, read_write> film: array<vec4<f32>>;

// 固定部分各通道的位置（Rust 一侧同名：gpu.rs 的 FILM_*，库测试逐个比数值）。
const FILM_COMBINED: u32 = 0u;        // 颜色 rgb 的累加和，w：样本数。已落地
const FILM_DENOISE_ALBEDO: u32 = 1u;  // 降噪用的反照率 rgb 的累加和（相机首次命中处漫反射类闭包的反照率之和，照 Cycles；上游顶替取底色）。已落地。
                                      // w：不透明度的累加和。已落地
const FILM_DENOISE_NORMAL: u32 = 2u;  // 降噪用的法线 xyz 的累加和（世界空间；出层时换到 Cycles 降噪特征的相机空间）。已落地。
                                      // w：覆盖率计数（首次命中的实体编号等于辅助样本编号的样本数）。已落地
const FILM_LEGACY_VARIANCE: u32 = 3u; // 上游降噪用的两个量：x 亮度的和，y 亮度平方的和。已落地，换降噪器时腾出来
const FILM_LEGACY_EMIT: u32 = 4u;     // 上游 `render --signals` 的两组：相机直接看到的光；
const FILM_LEGACY_SPEC: u32 = 5u;     // 首次命中处的高光部分。已落地（只在开了 --signals 时写），以后腾出来
const FILM_AUX_DATA: u32 = 6u;        // 辅助样本覆盖写一次：x 深度，y 实体编号（存成浮点数值，小于 2^24），zw 运动矢量。已定义
const FILM_AUX_NORMAL: u32 = 7u;      // 辅助样本覆盖写一次：xyz 法线（相机空间，长度 1）。已定义
const FILM_AUX_HIT: u32 = 8u;         // 辅助样本覆盖写一次：xyz 命中点（世界坐标），w 物体表下标加 1（存成浮点数值；没打到：0）。
                                      // 宿主拿它求 motion（main.rs `write_passes`）。已落地
const FILM_AUX_PRIM: u32 = 9u;        // 北冥：辅助样本覆盖写一次：x、y 命中的三角形（内核的全局号）的低 16 位与高 16 位（存成浮点数值），zw 0；没打到：全 0
const FILM_FIXED: u32 = 10u;          // 固定部分的长度。只用来与 Rust 一侧对数；内核读的是 P.film.film_lightgroup_first

// 「不属于任何灯组」的槽位
const LIGHTGROUP_NONE: u32 = 0xffffffffu;

// 上游 `render --signals` 要的几样（相机直接看到的光、首次命中处的高光份额怎么拆）。接上正式的通道之后删。
struct SampleLegacy {
    split: bool,                    // 相机命中处采过一次材质（下面几项才有意义）
    e0: vec3<f32>,                  // emission / sky seen directly (camera ray)
    spec0: vec3<f32>,               // specular direct light at the first hit
    rad0: vec3<f32>,                // radiance before the first BSDF sample
    k_spec: vec3<f32>,              // the specular share of the first BSDF sample
};

// 一个样本的结果：film_write_sample 收它。规矩同着色点（shader.wgsl 开头）：不许位置式构造；三维向量后面别紧跟标量。
struct SampleResult {
    alpha: f32,                     // 这个样本的不透明度：背景对相机不可见、相机射线又没打到表面时 0，否则 1。已落地
    L: vec3<f32>,                   // 颜色：这条路径上各次贡献之和。只由 film_add_light 加。已落地
    albedo: vec3<f32>,              // 降噪用的反照率与法线（反照率照 Cycles，法线世界空间，见 FILM_DENOISE_*）。已落地
    normal: vec3<f32>,
    legacy: SampleLegacy,
};

// 这次调用（一个像素的一个样本）的结果，随路径推进累加。
var<private> film_sample: SampleResult;

// 这个像素在 film 里的第一个 vec4
fn film_pixel_first() -> u32 { return state.render_pixel_index * P.film.film_stride; }

// 路径上的一次贡献（已乘通量、已夹取）：加进这个样本的颜色；`lightgroup` 不是 LIGHTGROUP_NONE 时，同一个值直接加进
// film 里的那个灯组。每一次贡献调一次。`bounce`：这次贡献出在路径的第几个顶点（以后按它分直接光与间接光的夹取上限）。
// 逐盏的灯带自己的灯组槽位，环境与背景带世界的（light.wgsl 的 world_lightgroup）；自发光的面与上游顶替的几路仍传
// LIGHTGROUP_NONE。夹取在调用处：上游的亮度夹取，编译开关 sample_clamp 的变体里再经 film_clamp_contribution（Cycles 的口径）。
// 一个像素一条线程，直接加没有竞争。非有限的值不进灯组（颜色那边在样本结束时整个样本一起查）。
fn film_add_light(L: vec3<f32>, bounce: u32, lightgroup: u32) {
    film_sample.L += L;
    if (lightgroup != LIGHTGROUP_NONE && lightgroup < P.film.num_lightgroups && !non_finite(L)) {
        let i = film_pixel_first() + P.film.film_lightgroup_first + lightgroup;
        film[i] += vec4<f32>(L, 0.0);
    }
}

// 北冥：照 Cycles 的口径夹取路径上的一次贡献（../../shaders/imaging.wgsl 的 film_clamp_light），每次 film_add_light 之前调。
// bounce 照 Cycles 各调用处的口径：直接光（阴影射线）是着色点所在的顶点号，路上找到的发光、背景、雾是那一段射线的顶点号
// 减 1（相机射线是 -1）；所以相机看到的、第一次弹射之后打到的发光都算直接光。两个上限是 Cycles 内核的口径（用户值乘 3，
// render-pack 照命令行写），是 0 的那一个不夹（Cycles 在那里写 FLT_MAX）。只在编译开关 sample_clamp 的变体里调（两个上限
// 有一个不是 0 时 src/gpu.rs 打开它）；没有它时只有调用处上游的亮度夹取 P.misc.x。
// 返回前加保值运行期舍入屏障：Gpu::render_shutter 开渲前已拒绝 sobol_index_mask == 0，掩码恒为 0u、对 0.0 与 FLT_MAX 等
// 全部有限值逐位保值，但对着色器编译器不透明，防止无 light_passes 时把 L * (limit / sum) 与随后 film_add_light 合成 FMA，
// 而开 light_passes 时因同一值再传给 film_lp_* 失去单次使用不再融合导致末位差 1 ULP。
fn film_clamp_contribution(L: vec3<f32>, bounce: i32) -> vec3<f32> {
    let direct = P.integrator.sample_clamp_direct;
    let indirect = P.integrator.sample_clamp_indirect;
    let r = film_clamp_light(L, bounce, select(direct, 3.4028235e38, direct == 0.0), select(indirect, 3.4028235e38, indirect == 0.0));
    let mask = select(0u, 1u, P.integrator.sobol_index_mask == 0u);
    return bitcast<vec3<f32>>(bitcast<vec3<u32>>(r) ^ vec3<u32>(mask));
}

// 北冥：像素滤波表的第 i 个数（../../shaders/imaging.wgsl 的 filter_table_read 调它）：表在全局参数的 filter_table 一块
fn filter_table_value(i: i32) -> f32 { return P.filter_table.table[u32(i) >> 2u][u32(i) & 3u]; }

// 辅助样本：过像素中心的单独一条射线看到的深度、实体编号、运动矢量与法线，每个像素覆盖写一次，不做平均。
struct AuxSample {
    depth: f32,                     // 相机 Z 方向的平面深度；什么都没打到：1e10
    object_id: u32,                 // 实体编号（小于 2^24），没打到或打到的不属于任何实体：0
    motion: vec2<f32>,              // 运动矢量
    normal: vec3<f32>,              // 法线（相机空间，长度 1）；没打到：0
    hit: vec4<f32>,                 // 北冥：xyz 命中点（世界坐标），w 物体表下标加 1；没打到：全 0
    prim: u32,                      // 北冥：命中的三角形（内核的全局号，`Hit.tri`），宿主拿它找变形网格的三角形；没打到：0
};

// 写辅助样本。辅助那一趟调度（入口 aux_sample，integrator.wgsl）调它。
// 实体编号存成浮点数值：整数的位直接进浮点通道，小整数是非规格化数，驱动可能把它冲成 0。
fn film_write_aux(aux: AuxSample) {
    let b = film_pixel_first();
    film[b + FILM_AUX_DATA] = vec4<f32>(aux.depth, f32(aux.object_id), aux.motion);
    film[b + FILM_AUX_NORMAL] = vec4<f32>(aux.normal, 0.0);
    film[b + FILM_AUX_HIT] = aux.hit;
    // 三角形号拆成两个 16 位的数存成浮点数值：整个 32 位的号直接当浮点数存，大于 2^24 的号就不准了
    film[b + FILM_AUX_PRIM] = vec4<f32>(f32(aux.prim & 0xffffu), f32(aux.prim >> 16u), 0.0, 0.0);
}

// ------------------------------------------------------------------------------------------------
// 北冥：光路通道（输出通道契约 3.1、5.11），只在编译开关 light_passes 的变体里：这次渲染请求了光路通道（P.film.film_lightpath_first
// 不是 0）时，与颜色、灯组、降噪特征在同一趟渲染里一起写出（src/gpu.rs FilmSwitches）。照 Cycles 的 kernel/film/light_passes.h：每次贡献（已乘通量、已夹取，与加进颜色的是同一个值）按路径第一次散射时定下的
// 分类写进 film 里光路通道那一块的一格；相机射线第一次命中处的三类表面颜色（kernel/film/data_passes.h 的 DIFFUSE_COLOR 一类）
// 另写三格，读出时直接光、间接光除以同类表面颜色的累加和（gpu.rs 照 kernel/film/read.h 的 safe_divide_even_color）。
// 一个像素一条线程，直接加没有竞争。非有限的值不进这一块（同灯组）。雾、大气、介质（体积一类）的贡献不进任何一层。
@if(light_passes) {
    // 光路通道那一块（从 P.film.film_lightpath_first 起 FILM_LIGHT_PATHS 格）里各格的位置。Rust 一侧同名（gpu.rs 的 FILM_LP_*）。
    // 直接光与间接光挨着：间接光那一格是直接光的加 1
    const FILM_LP_DIFFUSE_DIRECT: u32 = 0u;
    const FILM_LP_DIFFUSE_INDIRECT: u32 = 1u;
    const FILM_LP_GLOSSY_DIRECT: u32 = 2u;
    const FILM_LP_GLOSSY_INDIRECT: u32 = 3u;
    const FILM_LP_TRANSMISSION_DIRECT: u32 = 4u;
    const FILM_LP_TRANSMISSION_INDIRECT: u32 = 5u;
    const FILM_LP_EMISSION: u32 = 6u;
    const FILM_LP_ENVIRONMENT: u32 = 7u;
    const FILM_LP_DIFFUSE_COLOR: u32 = 8u;
    const FILM_LP_GLOSSY_COLOR: u32 = 9u;
    const FILM_LP_TRANSMISSION_COLOR: u32 = 10u;
    const FILM_LIGHT_PATHS: u32 = 11u;

    // 路径在第一次散射时定下的分类（Cycles 的路径标志位 PATH_RAY_SURFACE_PASS、PATH_RAY_VOLUME_PASS）
    const LIGHT_PATH_CAMERA: u32 = 0u;   // 还没散射：相机射线这一段与它第一次命中的那个点
    const LIGHT_PATH_SURFACE: u32 = 1u;  // 第一次散射在表面
    const LIGHT_PATH_VOLUME: u32 = 2u;   // 第一次散射在介质里：之后的贡献不进任何一层

    // 一个样本的光路状态。规矩同 SampleResult：不许位置式构造；三维向量后面别紧跟标量
    struct LightPathState {
        kind: u32,                      // 上面三种之一
        diffuse_weight: vec3<f32>,      // 第一次散射的漫反射、光泽份额（Cycles 的 pass_diffuse_weight、pass_glossy_weight）：之后的贡献按它分
        glossy_weight: vec3<f32>,
        lamp_diffuse_weight: vec3<f32>, // 直接光逐盏的灯：这一盏这一次求值的份额（film_add_direct 读）
        lamp_glossy_weight: vec3<f32>,
        nee_glossy: vec3<f32>,          // direct_light 的返回值（逐盏的灯之外的那些）里光泽那一份，没乘通量
    };
    var<private> film_lp: LightPathState;

    // part ÷ sum，逐分量，sum 是 0 的分量取 0（Cycles 的 safe_divide；避开丢弃车道里 0 ÷ 0 出 NaN）
    fn film_lp_share(part: vec3<f32>, sum: vec3<f32>) -> vec3<f32> {
        let nz = sum != vec3<f32>(0.0);
        return select(vec3<f32>(0.0), part / select(vec3<f32>(1.0), sum, nz), nz);
    }

    // 加进光路通道那一块的第 slot 格
    fn film_lp_add(slot: u32, L: vec3<f32>) {
        if (non_finite(L)) { return; }
        let i = film_pixel_first() + P.film.film_lightpath_first + slot;
        film[i] += vec4<f32>(L, 0.0);
    }

    // 按闭包份额分进漫反射、光泽、透射三类（透射是 1 − 漫反射 − 光泽，照 Cycles 不另存）。direct：直接光还是间接光
    fn film_lp_split(L: vec3<f32>, direct: bool, dw: vec3<f32>, gw: vec3<f32>) {
        let o = select(1u, 0u, direct);
        film_lp_add(FILM_LP_GLOSSY_DIRECT + o, gw * L);
        film_lp_add(FILM_LP_TRANSMISSION_DIRECT + o, (vec3<f32>(1.0) - dw - gw) * L);
        film_lp_add(FILM_LP_DIFFUSE_DIRECT + o, dw * L);
    }

    // 阴影射线的一次贡献（Cycles 的 film_write_direct_light）：还没散射（相机射线第一次命中的那个点上）是直接光，按这一次求值的
    // 份额 dw、gw 分；第一次散射在表面之后是间接光，按第一次散射的份额分
    fn film_lp_shadow(L: vec3<f32>, dw: vec3<f32>, gw: vec3<f32>) {
        if (film_lp.kind == LIGHT_PATH_CAMERA) {
            film_lp_split(L, true, dw, gw);
        } else if (film_lp.kind == LIGHT_PATH_SURFACE) {
            film_lp_split(L, false, film_lp.diffuse_weight, film_lp.glossy_weight);
        }
    }

    // 射线路上打到的发光与背景（Cycles 的 film_write_emission_or_background_pass）：相机射线直接看到的进 emission 或
    // environment；第一次散射在表面之后，第 1 次弹射打中的是直接光，更深的是间接光，都按第一次散射的份额分
    fn film_lp_forward(L: vec3<f32>, background: bool) {
        if (film_lp.kind == LIGHT_PATH_CAMERA) {
            film_lp_add(select(FILM_LP_EMISSION, FILM_LP_ENVIRONMENT, background), L);
        } else if (film_lp.kind == LIGHT_PATH_SURFACE) {
            film_lp_split(L, state.bounce == 1u, film_lp.diffuse_weight, film_lp.glossy_weight);
        }
    }

    // 第一次散射：定分类与份额（Cycles 在 shade_surface.h 第 0 次弹射写 pass_diffuse_weight、pass_glossy_weight，path_state.h
    // 置 PATH_RAY_SURFACE_PASS；介质里散射置 PATH_RAY_VOLUME_PASS）。已经散射过的路径不再改
    fn film_lp_scatter(kind: u32, dw: vec3<f32>, gw: vec3<f32>) {
        if (film_lp.kind != LIGHT_PATH_CAMERA) { return; }
        film_lp.kind = kind;
        film_lp.diffuse_weight = dw;
        film_lp.glossy_weight = gw;
    }

    // 相机射线第一次命中处的三类表面颜色（已乘通量），读出时直接光、间接光除以它
    fn film_lp_colors(diffuse: vec3<f32>, glossy: vec3<f32>, transmission: vec3<f32>) {
        film_lp_add(FILM_LP_DIFFUSE_COLOR, diffuse);
        film_lp_add(FILM_LP_GLOSSY_COLOR, glossy);
        film_lp_add(FILM_LP_TRANSMISSION_COLOR, transmission);
    }
}

// ------------------------------------------------------------------------------------------------
// 北冥：自适应采样，照 Cycles 的 kernel/film/adaptive_sampling.h 与宿主一侧的 integrator/adaptive_sampling.cpp。只在编译开关
// adaptive_sampling 的变体里（src/gpu.rs FilmSwitches：全局参数的 adaptive.film_adaptive_first 不是 0）。每个像素在 film 里多两格，
// 从 P.adaptive.film_adaptive_first 起：
//   FILM_ADAPTIVE_AUX     xyz 是 A 类样本颜色累加和的 2 倍，w 是收敛标记（0 还要采，1 已收敛）：Cycles 的 pass_adaptive_aux_buffer；
//   FILM_ADAPTIVE_FILTER  x 是横向扩张那一趟的结果（adaptive_filter_x 写、adaptive_filter_y 读），其余不用。
// 样本数就是 FILM_COMBINED 的 w（Cycles 的 pass_sample_count）。宿主在样本号大于最少样本数、又是 16 的倍数减 1 的样本之后依次调度
// adaptive_check、adaptive_filter_x、adaptive_filter_y（src/gpu.rs `KernelAdaptive::need_filter`）。颜色样本先看收敛标记，已收敛的
// 像素不采；样本号取这个像素已经采了的样本数（Cycles 的 film_write_sample 交回的计数），被扩张拉回来的像素接着自己的序列采，不跳号。
@if(adaptive_sampling) {
    const FILM_ADAPTIVE_AUX: u32 = 0u;
    const FILM_ADAPTIVE_FILTER: u32 = 1u;

    // 这个像素自适应那两格的第一格
    fn film_adaptive_first() -> u32 { return film_pixel_first() + P.adaptive.film_adaptive_first; }

    // 第 pixel 个像素的（步长只在 film_pixel_first 里乘）
    fn film_adaptive_first_of(pixel: u32) -> u32 {
        state.render_pixel_index = pixel;
        return film_adaptive_first();
    }

    // Cycles 的 film_need_sample_pixel：收敛标记是 0 才采
    fn film_need_sample_pixel() -> bool { return film[film_adaptive_first() + FILM_ADAPTIVE_AUX].w == 0.0; }

    // Cycles 的 film_write_sample（开了样本数通道时）：这个样本的号是这个像素已经采了的样本数
    fn film_adaptive_sample() -> u32 { return u32(film[film_pixel_first() + FILM_COMBINED].w); }
}

// 样本结束时写其余通道（颜色、样本数、降噪用的反照率与法线、上游的几格）。每个样本调一次。
// 这一段是上游 main 末尾写累加缓冲的语句，次序没动；只是每个通道各自成了 film 里的一格。
fn film_write_sample(r: SampleResult) {
    var radiance = r.L;
    var albedo = r.albedo;
    var normal = r.normal;
    // Integer tests: Metal's fast-math folds `x != x` away, so float NaN checks are unreliable.
    if (non_finite(radiance)) { radiance = vec3<f32>(0.0); }
    if (non_finite(albedo)) { albedo = vec3<f32>(0.0); }
    if (non_finite(normal)) { normal = vec3<f32>(0.0, 1.0, 0.0); }
    let b = film_pixel_first();
    // （四格先都读出来、再写回去，像上游整个结构读、整个结构写那样。读一格写一格地交替也对，苹果显卡上稳态慢约 1%。）
    let combined = film[b + FILM_COMBINED];
    let denoise_albedo = film[b + FILM_DENOISE_ALBEDO];
    let denoise_normal = film[b + FILM_DENOISE_NORMAL];
    let variance = film[b + FILM_LEGACY_VARIANCE];
    film[b + FILM_COMBINED] = combined + vec4<f32>(radiance, 1.0);
    // 北冥：自适应采样：A 类样本的颜色乘 2 另加进 FILM_ADAPTIVE_AUX（Cycles 的 film_write_adaptive_buffer，加的是与颜色同一个值）
    @if(adaptive_sampling) if (sample_is_class_A(state.sample)) { film[film_adaptive_first() + FILM_ADAPTIVE_AUX] += vec4<f32>(radiance * 2.0, 0.0); }
    let lum = luminance(radiance);
    film[b + FILM_DENOISE_ALBEDO] = denoise_albedo + vec4<f32>(albedo, r.alpha);
    // 覆盖率计数（输出通道契约 5.4）：这个样本相机射线首次命中的实体编号（没打到表面、或打到的不属于任何实体：0）等于辅助
    // 样本的编号，就记一份。只在要辅助层的变体里数（编译开关 aux）：每个样本多读一次辅助那一格，英伟达显卡上稳态慢约 1.4%。
    @if(!aux) film[b + FILM_DENOISE_NORMAL] = denoise_normal + vec4<f32>(normal, 0.0);
    @if(aux) {
        var first_id = 0.0;
        if (state.first_hit_object != OBJECT_NONE) { first_id = object_ext_at(state.first_hit_object).entity_id; }
        film[b + FILM_DENOISE_NORMAL] = denoise_normal + vec4<f32>(normal, select(0.0, 1.0, first_id == film[b + FILM_AUX_DATA].y));
    }
    film[b + FILM_LEGACY_VARIANCE] = variance + vec4<f32>(lum, lum * lum, 0.0, 0.0);
    // `render --signals` (P.motion.y, a live-only lane otherwise): what the camera ray saw directly and the specular
    // share at the camera hit, split as the live denoiser splits them (no reflection resolve), in the slots only live
    // renders use. The diffuse signal is the rest.
    if (P.motion.y > 0.5) {
        var sp = r.legacy.spec0;
        if (r.legacy.split) { sp += (radiance - r.legacy.rad0) * r.legacy.k_spec; }
        let em = select(r.legacy.e0, vec3<f32>(0.0), non_finite(r.legacy.e0));
        sp = select(clamp(sp, vec3<f32>(0.0), max(radiance - em, vec3<f32>(0.0))), vec3<f32>(0.0), non_finite(sp));
        film[b + FILM_LEGACY_EMIT] += vec4<f32>(em, 0.0);
        film[b + FILM_LEGACY_SPEC] += vec4<f32>(sp, 0.0);
    }
}

// 北冥：自适应采样的三个入口，照 Cycles 的 kernel/device/gpu/kernel.h:715-793 的三个核函数，一个像素一条线程（不是一行、一列一条）。
// adaptive_check：还没收敛的像素算误差（shaders/adaptive.wgsl 的 film_adaptive_sampling_error），小于阈值就标收敛；已收敛的不再判
// （Cycles 的 film_adaptive_sampling_convergence_check 在最终渲染里 reset 恒为假）。不数还剩几个像素：全收敛之后，之后每次颜色
// 样本的调度每个像素只读一格就退出，出的图与停采相同
@if(adaptive_sampling) @compute @workgroup_size(8, 8, 1)
fn adaptive_check(@builtin(global_invocation_id) gid: vec3<u32>) {
    if (gid.x >= P.size.x || gid.y >= P.size.y) { return; }
    let aux = film_adaptive_first_of(gid.y * P.size.x + gid.x) + FILM_ADAPTIVE_AUX;
    let A = film[aux];
    if (A.w != 0.0) { return; }
    let I = film[film_pixel_first() + FILM_COMBINED];
    film[aux].w = select(0.0, 1.0, film_adaptive_sampling_error(I.xyz, A.xyz, I.w) < P.adaptive.threshold);
}

// adaptive_filter_x：横向扩张（film_adaptive_sampling_filter_x）。结果写 FILM_ADAPTIVE_FILTER，不原地改：左右的线程还要读这一格的原值
@if(adaptive_sampling) @compute @workgroup_size(8, 8, 1)
fn adaptive_filter_x(@builtin(global_invocation_id) gid: vec3<u32>) {
    let w = P.size.x;
    if (gid.x >= w || gid.y >= P.size.y) { return; }
    let p = gid.y * w + gid.x;
    var prev = 1.0;
    var next = 1.0;
    if (gid.x > 0u) { prev = film[film_adaptive_first_of(p - 1u) + FILM_ADAPTIVE_AUX].w; }
    if (gid.x + 1u < w) { next = film[film_adaptive_first_of(p + 1u) + FILM_ADAPTIVE_AUX].w; }
    let at = film_adaptive_first_of(p);
    film[at + FILM_ADAPTIVE_FILTER].x = film_adaptive_sampling_dilate(prev, film[at + FILM_ADAPTIVE_AUX].w, next);
}

// adaptive_filter_y：纵向扩张（film_adaptive_sampling_filter_y），读横向那一趟的结果，写回收敛标记
@if(adaptive_sampling) @compute @workgroup_size(8, 8, 1)
fn adaptive_filter_y(@builtin(global_invocation_id) gid: vec3<u32>) {
    let w = P.size.x;
    let h = P.size.y;
    if (gid.x >= w || gid.y >= h) { return; }
    let p = gid.y * w + gid.x;
    var prev = 1.0;
    var next = 1.0;
    if (gid.y > 0u) { prev = film[film_adaptive_first_of(p - w) + FILM_ADAPTIVE_FILTER].x; }
    if (gid.y + 1u < h) { next = film[film_adaptive_first_of(p + w) + FILM_ADAPTIVE_FILTER].x; }
    let at = film_adaptive_first_of(p);
    film[at + FILM_ADAPTIVE_AUX].w = film_adaptive_sampling_dilate(prev, film[at + FILM_ADAPTIVE_FILTER].x, next);
}
