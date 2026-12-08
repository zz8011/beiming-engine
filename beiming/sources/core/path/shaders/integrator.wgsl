// 源自 ThreeRT（github.com/meshy-dev/ThreeRT）固定提交 c946cc96bdb08979224e851a7fc67a066b1b456b 的 renderer/shaders/pathtrace.wgsl（北冥按阶段分出的一段：积分主循环），MIT 许可，版权人 Meshy LLC（2026）。这个文件北冥有没有改过、改了什么，见 ../PROVENANCE.md，许可全文见 ../LICENSE-upstream.txt。
// SPDX-FileCopyrightText: 2026 Meshy LLC
// SPDX-FileCopyrightText: 2011-2022 Blender Foundation
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
// SPDX-License-Identifier: MIT AND Apache-2.0
// 多方许可。上游的与北冥新写的部分是 MIT。照 Cycles（Blender v5.2.3，路径相对 intern/cycles/）取的部分是 Apache-2.0
// （许可全文见仓库根的 LICENSES/Apache-2.0.txt）：
//   路径标志位 PATH_RAY_*、可见类 PATH_RAY_VISIBILITY_*、PRNG_BOUNCE_NUM、LABEL_VOLUME_SCATTER 的名字与数值，光线的字段名：kernel/types.h
//   路径状态的字段名：kernel/integrator/state_template.h
//   path_state_next 的骨架（按采样标签定下一段光线的可见类、推进随机维度的偏移）：kernel/integrator/path_state.h
// ------------------------------------------------------------------------------------------------
// 北冥：路径状态与光线。照 Cycles 的 IntegratorState.path 与 Ray 取子集，字段名不改。
//
// 路径状态是一个模块级的私有变量（每个像素的这次调用各有一份），所有函数直接读写 `state`，不当参数传。
// 上游散在各处的私有全局与主循环里的散变量都并在这里：照 Cycles 有对应的进正式字段，没有对应的进 `legacy`。
// 规矩同着色点（shader.wgsl 开头）：不许位置式构造；函数实参不许是指向它的成员的指针（`&state.throughput`：两块显卡
// 的着色器后端都编不过）。
// 字段的状态：「已落地」有写有读；「已写未读」现在就写、还没人读（src/gpu.rs 的测试 `path_state_is_written` 守着这几处
// 写入不被删掉）；「已定义」含义定了、等后面的移植来写。

// 每次弹射占的随机维度个数，照 Cycles 的 PRNG_BOUNCE_NUM
const PRNG_BOUNCE_NUM: u32 = 16u;

// 路径标志位（PathState.flag），位照 Cycles 的 PathRayFlag。现在接了 PATH_RAY_MIS_SKIP 与 PATH_RAY_TERMINATE_AFTER_TRANSPARENT，其余已定义。
const PATH_RAY_REFLECT: u32 = 1u << 0u;
const PATH_RAY_SINGULAR: u32 = 1u << 1u;
const PATH_RAY_TRANSPARENT: u32 = 1u << 2u;
const PATH_RAY_DIFFUSE_ANCESTOR: u32 = 1u << 4u;
const PATH_RAY_EMISSION: u32 = 1u << 5u;
const PATH_RAY_MIS_HAD_TRANSMISSION: u32 = 1u << 6u;
const PATH_RAY_MIS_SKIP: u32 = 1u << 7u;                 // 下一次打到灯不做多重重要性采样（相机射线、镜面弹射之后）。已落地
const PATH_RAY_SINGLE_PASS_DONE: u32 = 1u << 8u;
const PATH_RAY_TRANSPARENT_BACKGROUND: u32 = 1u << 9u;
const PATH_RAY_TERMINATE_ON_NEXT_SURFACE: u32 = 1u << 10u;
const PATH_RAY_TERMINATE_AFTER_TRANSPARENT: u32 = 1u << 12u;  // 某一类散射数到了上限，下一个顶点只收射线路上打到的灯。已落地
const PATH_RAY_DENOISING_FEATURES: u32 = 1u << 17u;
const PATH_RAY_SURFACE_PASS: u32 = 1u << 18u;
const PATH_RAY_SHADOW_FOR_AO: u32 = 1u << 20u;
const PATH_RAY_SHADOW_FOR_LIGHT_LINKING: u32 = 1u << 25u;

// 光线可见类（PathState.visibility），位照 Cycles 的 PathRayVisibilityFlag
const PATH_RAY_VISIBILITY_NONE: u32 = 0u;
const PATH_RAY_VISIBILITY_CAMERA: u32 = 1u << 0u;
const PATH_RAY_VISIBILITY_TRANSMIT: u32 = 1u << 1u;
const PATH_RAY_VISIBILITY_DIFFUSE: u32 = 1u << 2u;
const PATH_RAY_VISIBILITY_GLOSSY: u32 = 1u << 3u;
const PATH_RAY_VISIBILITY_VOLUME_SCATTER: u32 = 1u << 4u;
const PATH_RAY_VISIBILITY_SHADOW_OPAQUE: u32 = 1u << 5u;
const PATH_RAY_VISIBILITY_SHADOW_TRANSPARENT: u32 = 1u << 6u;

// 采样标签里介质散射的一位，数值照 Cycles（别的几位在 ../../shaders/util.wgsl 与 closure.wgsl）
const LABEL_VOLUME_SCATTER: i32 = 64;

// 「没有物体」
const OBJECT_NONE: u32 = 0xffffffffu;

// 上游的路径状态，照 Cycles 没有对应。对应的功能照 Cycles 移植之后删。
struct PathLegacy {
    // Glass passed since the last scattering vertex: any (behind_glass), and whether an odd number of surfaces (bent).
    // The vertex's shadow rays toward emitters stopped at the glass and those toward the sky at bending glass, so
    // what the path finds there counts in full; behind glass that does not bend (a pane) the sky and the directional
    // lights' disks are weighed against the vertex's samples, which passed it (counted in full, they were counted
    // twice: a white furnace through water read 1.53).
    behind_glass: bool,
    bent: bool,
    // Only glass passed so far (straight through): what lies behind is seen directly, not clamped as indirect.
    straight: bool,
    // The path so far is camera ray + mirror-like bounces (puddles, glass): surface detail is still visible.
    mirror_path: bool,
    // 这一段射线是表面顶点按材质采样出来的（bm_rect_hits 要的就是这种）
    bm_surf: bool,
    // Live "ray tracing off" (P.raster.w, LiveCore::rays): set once the camera's own ray has found its surface. From
    // then on `trace` reports a miss, so nothing is shadowed, a bounce sees the sky and a mirror reflects the sky: what
    // a rasterizer without shadow maps draws, on any GPU, from the same scene and the same shading. The switch is a
    // uniform: no kernel is rebuilt to flip it.
    rays_off: bool,
    // Specular share of the last BSDF evaluation (per channel), the specular part of the direct light being summed,
    // and whether the last BSDF sample took the specular lobe: the live denoiser filters diffuse and specular apart.
    split_frac: vec3<f32>,
    dl_spec: vec3<f32>,
    sampled_spec: bool,
    // The last BSDF sample went through the surface (glass: refraction, a delta lobe).
    sampled_trans: bool,
    // Where the last vertex sampled emitters: its normal (0 = none: fog), with which a BSDF ray's emitter hit weighs its
    // MIS by the light tree's pmf there (emit_mis). （点是正式字段 state.mis_origin_P）
    mis_n: vec3<f32>,
    // Whether a cutout let the last shadow ray through (the shadow rays' functions clear it, `trace` sets it).
    shadow_hole: bool,
    // `direct_light` without the sky: a surface seen in a reflection lights itself from the lights, the sky's light
    // there is the radiance cache's.
    lights_only: bool,
    // 上游随机数编号里的「这次调用的第几条路径」，离线恒为 0。编号换成按 rng_offset 之后只剩实时那一支的 rng_white 读它
    rng_path: u32,
};

struct PathState {
    render_pixel_index: u32,        // 写缓冲用的像素下标。已落地
    sample: u32,                    // 第几个样本（上游的 RNG_INDEX）。已落地
    bounce: u32,                    // 总弹射数，也就是当前着色点是路径上第几个顶点（上游的 cur_depth）。已落地
    diffuse_bounce: u32,            // 分类计数，照采样标签累加并接各自的上限（path_state_next）。前三个已落地，透明的已定义
    glossy_bounce: u32,
    transmission_bounce: u32,
    transparent_bounce: u32,
    @if(n2_vol_homo) volume_bounce: u32,
    @if(n2_vol_homo) volume_bounds_bounce: u32,
    @if(n2_vol_homo) volume_stack: VolumeStack,
    rng_pixel: u32,                 // 随机数的像素种子（上游的 RNG_SEED）。已落地
    rng_offset: u32,                // 当前弹射的随机维度偏移：初值 PRNG_BOUNCE_NUM，每弹射一次加一个（sample.wgsl 的
                                    // path_rng_* 与 rng_legacy 都按它编号）。已落地
    flag: u32,                      // 路径标志位（PATH_RAY_*）
    mis_ray_pdf: f32,               // 上一个散射点采样的概率密度：下一次打到灯时算多重重要性采样的权重。已落地
    min_ray_pdf: f32,               // 这条路径上最小的采样概率密度，初值为浮点最大值（滤光泽与倒角的早退用）。已写未读
    continuation_probability: f32,  // 这一次弹射俄罗斯轮盘的存活概率，不掷时为 1。已落地
    throughput: vec3<f32>,          // 路径的通量权重。已落地
    visibility: u32,                // 这一段光线的可见类（PATH_RAY_VISIBILITY_*）。已写未读（做灯的人读；按采样标签
                                    // 细分的规矩归移植闭包的人）
    mis_ray_object: u32,            // 上一个散射点所在的物体（物体表的下标；灯光链接用）。已写未读
    first_hit_object: u32,          // 相机射线首次命中的物体（物体表的下标），没打到表面：OBJECT_NONE。覆盖率用（film.wgsl 的
                                    // film_write_sample 拿它的实体编号与辅助样本的比）。已落地（只在编译开关 aux 的变体里写）
    mis_origin_P: vec3<f32>,        // 上一个散射点本身（没有沿法线挪开；介质散射处就是散射点）：材质采样的射线打到矩形纯光时从它算
                                    // 命中与密度，打到发光三角时从它算灯光树的选灯概率，与光源采样一侧用同一个点。Cycles 没有这个
                                    // 字段（它不挪射线起点，ray.P 就是这个点），名字照 mis_origin_n 取。已落地
    legacy: PathLegacy,             // 上游的状态，见上
};

var<private> state: PathState;

// 北冥：路径正走在卡通外观脸接间接光的那一段上（shader.wgsl 的 toon_camera_face 采出方向之后、还没在别处真的散射）：只收经别处
// 散射过来的光，路上直接看到的灯、天空、太阳盘与自发光（表面的、介质的）都不收，外观脸的直接光已经由分档给了。穿过透明面、
// 跨过纯体积的边界不算散射；在别的表面上采样弹射或在介质里散射之后清掉。积分主循环每条路径开头置 false
@if(toon_closure) var<private> toon_gather: bool;

// 光线。照 Cycles 的 Ray，加上游的射线锥（它跟着光线走，不随闭包的移植删除）。
// 上游的求交函数签名没动：`trace(起点, 方向, 最远距离, 模式)`，调用处从这里取字段。
// 两个三维向量排在最后，是有意的：它们排在前面、后面紧跟标量时，苹果显卡上两个带水的场景像素会变（实测）。推测是
// 后端把后面紧跟标量的三维向量按紧凑格式存，运算次序跟着变。往这个结构里加字段请加在两个向量之前。
struct Ray {
    tmin: f32,                      // 起始距离。已定义（上游靠把起点沿法线挪开来避开自己，见 offset_origin）
    tmax: f32,                      // 最远距离。已落地
    time: f32,                      // 时刻（运动模糊用）。已定义，恒 0
    self_object: u32,               // 光线出发处的物体与图元（Cycles 的 ray.self.object、ray.self.prim），求交时跳过自己用：
    self_prim: u32,                 // 继续弹射的射线设、主循环的 trace 读（经 trace_self）；相机射线、介质散射、过程几何是 OBJECT_NONE。已落地
    self_inst: u32,                 // 放置 self_prim 的实例记录（硬件求交里模型实例的三角形按它认，别处 NO_INST）。已落地
    cone_w: f32,                    // Ray cone (Akenine-Moller et al. 2019) for texture LOD: footprint width at the origin
    cone_a: f32,                    // + spread angle. 已落地
    P: vec3<f32>,                   // 起点。已落地
    D: vec3<f32>,                   // 方向（单位向量）。已落地
};

// 继续弹射的射线的起点，照 Cycles 的 integrate_surface_bsdf_bssrdf_bounce（kernel/integrator/shade_surface.h:577-582）：
// 从着色点出发，经 integrate_surface_ray_offset（shade_surface.h:42-93，../../shaders/area_light.wgsl）对自己的三角形沿 D 做
// 自交测试，测中不抬、测不中抬 ray_offset；反射与透射同一个式子，ray_offset 都朝 Ng（翻向来路）。求交时跳过自己的图元
// （Ray.self_*，主循环设 trace_self）。经实例放置的三角形在模型空间测（同阴影射线，light.wgsl 的 shadow_ray）。过程几何
// 不是三角形：照旧沿几何法线挪开、不跳过自己（同阴影射线；Cycles 对别的图元不挪，但它的图元不是一整个形体）
fn surface_ray_P(P: vec3<f32>, Ng: vec3<f32>, D: vec3<f32>, prim: u32, inst: u32) -> vec3<f32> {
    if (has(F_PROC) && (prim & PROC_BIT) != 0u) { return offset_origin(P, select(Ng, -Ng, dot(D, Ng) < 0.0)); }
    var lp = P;
    var ld = D;
    if (has(F_INST) && inst != NO_INST) {
        let ir = instance_at(inst);
        lp = proc_point(ir, lp);
        ld = proc_dir(ir, ld);
    }
    return integrate_surface_ray_offset(P, Ng, lp, ld, tri_verts[prim * 3u].xyz, tri_verts[prim * 3u + 1u].xyz, tri_verts[prim * 3u + 2u].xyz);
}

// 北冥：二次弹射紧凑光线微分展宽，照 Cycles v5.2.3 kernel/integrator/shade_surface.h:589 + kernel/closure/bsdf.h:77-87
// + scene/integrator.cpp:270（与 ../../shaders/svm.wgsl 的 differential_widen_scale / bsdf_widen_dD 同式）。
// avg_r2 由 closure.wgsl 在多瓣 MIS 累加中按 Σ(pdf·sample_weight·r²) / Σ(pdf·sample_weight) 求得；
// widen_scale = min(1, filter_glossy)（P.integrator.filter_glossy 存 1 / filter_glossy，0 表示关闭，此时不展宽）。
fn ray_bounce_widen_dD(prev_dD: f32, avg_r2: f32, filter_glossy_inv: f32) -> f32 {
    if (!(avg_r2 > 0.0) || !(filter_glossy_inv > 0.0)) {
        return prev_dD;
    }
    let scale = min(1.0, 1.0 / filter_glossy_inv);
    return max(prev_dD, scale * sqrt(avg_r2));
}

// 北冥：N2a 透明穿透（光滑薄壁玻璃）后的光线推进，仅更新起点、方向、图元跳过与光线锥宽，不动 MIS 与弹射历史
@if(n2_closures) fn ray_advance_transparent(r: ptr<function, Ray>, sd: ptr<function, ShadingPoint>, l: vec3<f32>, width: f32) {
    (*r).cone_w = width;
    (*r).P = surface_ray_P((*sd).P, (*sd).Ng, l, (*sd).prim, (*sd).inst);
    (*r).D = l;
    let on_tri = !(has(F_PROC) && ((*sd).prim & PROC_BIT) != 0u);
    (*r).self_object = select(OBJECT_NONE, (*sd).object, on_tri);
    (*r).self_prim = select(OBJECT_NONE, (*sd).prim, on_tri);
    (*r).self_inst = select(NO_INST, (*sd).inst, on_tri);
}

// 北冥：纯均质体积边界（volume_only）穿透后的光线推进，保留 MIS 状态与射线方向
@if(n2_vol_homo) fn ray_advance_vol_bound(r: ptr<function, Ray>, p: vec3<f32>, ng: vec3<f32>, object: u32, prim: u32, inst: u32, width: f32) {
    (*r).cone_w = width;
    (*r).P = surface_ray_P(p, ng, (*r).D, prim, inst);
    let on_tri = !(has(F_PROC) && (prim & PROC_BIT) != 0u);
    (*r).self_object = select(OBJECT_NONE, object, on_tri);
    (*r).self_prim = select(OBJECT_NONE, prim, on_tri);
    (*r).self_inst = select(NO_INST, inst, on_tri);
}

// 北冥：透明续行（在弹射上限与分类上限终止处由三套末跳变体共用，不消耗弹射深度且保留 MIS 状态含光树法线）
@if(n2_closures) fn try_continue_transparent(r: ptr<function, Ray>, sd: ptr<function, ShadingPoint>, width: f32, prev_mis_n: vec3<f32>) -> bool {
    let tr = surface_shader_transparency_p(sd);
    if (any(tr > vec3<f32>(0.0))) {
        state.transparent_bounce += 1u;
        if (state.transparent_bounce >= P.integrator.transparent_max_bounce) {
            state.flag |= PATH_RAY_TERMINATE_ON_NEXT_SURFACE;
        }
        state.legacy.mis_n = prev_mis_n;
        state.throughput *= tr;
        state.flag |= PATH_RAY_TRANSPARENT;
        state.rng_offset += PRNG_BOUNCE_NUM;
        @if(n2_vol_homo) if (has(F_VOL_HOMO)) {
            state.volume_stack = volume_stack_update_on_surface(state.volume_stack, (*sd).object, (*sd).prim, (*sd).inst, (*sd).flag);
        }
        ray_advance_transparent(r, sd, (*r).D, width);
        return true;
    }
    return false;
}

// 弹射之后更新路径状态。照 Cycles 的 path_state_next：下一段光线的可见类、随机维度的偏移，表面散射的分类计数与各类上限。
// 总弹射上限照旧是主循环的 `depth == P.counts.z`；其余路径标志位归移植闭包的人照 Cycles 补；PATH_RAY_MIS_SKIP 还按上游的
// 规矩在主循环里设（上游的「镜面弹射」与 Cycles 的「奇异的一瓣」不是同一个判法）。`label`：这次采样的标签（LABEL_*）。
fn path_state_next(label: i32) {
    var visibility = PATH_RAY_VISIBILITY_NONE;
    if ((label & LABEL_VOLUME_SCATTER) != 0) {
        visibility |= PATH_RAY_VISIBILITY_VOLUME_SCATTER;
        @if(n2_vol_homo) if (has(F_VOL_HOMO)) {
            state.volume_bounce += 1u;
            if (state.volume_bounce >= P.n2.max_volume_bounce) { state.flag |= PATH_RAY_TERMINATE_AFTER_TRANSPARENT; }
        }
    } else {
        if ((label & LABEL_TRANSMIT) != 0) { visibility |= PATH_RAY_VISIBILITY_TRANSMIT; }
        if ((label & LABEL_DIFFUSE) != 0) {
            visibility |= PATH_RAY_VISIBILITY_DIFFUSE;
            @if(n2_closures) { state.flag |= PATH_RAY_DIFFUSE_ANCESTOR; }
        } else {
            visibility |= PATH_RAY_VISIBILITY_GLOSSY;
        }
        // 分类计数照 Cycles（kernel/integrator/path_state.h:176-209）：反射里漫反射的记漫反射，别的反射（含奇异的一瓣）记光泽，
        // 透射记透射。数到这一类的上限置 PATH_RAY_TERMINATE_AFTER_TRANSPARENT：下一个顶点只收射线路上打到的灯（主循环）
        if ((label & LABEL_REFLECT) != 0) {
            if ((label & LABEL_DIFFUSE) != 0) {
                state.diffuse_bounce += 1u;
                if (state.diffuse_bounce >= P.integrator.max_diffuse_bounce) { state.flag |= PATH_RAY_TERMINATE_AFTER_TRANSPARENT; }
            } else {
                state.glossy_bounce += 1u;
                if (state.glossy_bounce >= P.integrator.max_glossy_bounce) { state.flag |= PATH_RAY_TERMINATE_AFTER_TRANSPARENT; }
            }
        } else {
            state.transmission_bounce += 1u;
            if (state.transmission_bounce >= P.integrator.max_transmission_bounce) { state.flag |= PATH_RAY_TERMINATE_AFTER_TRANSPARENT; }
        }
    }
    state.visibility = visibility;
    state.rng_offset += PRNG_BOUNCE_NUM;
}

// Shading points the camera sees, directly or in a mirror-like reflection (wet streets, glass): they get the exact
// light loop and resampled emitters, so reflections are as clean as what they reflect.
fn seen_directly() -> bool {
    return state.bounce == 0u || (state.bounce == 1u && state.legacy.mirror_path);
}

// 北冥：辅助样本（输出通道契约 5.1），内核的第二个入口，只在要辅助层的变体里（编译开关 aux）。每个像素一条：过像素中心、针孔（不开景深）、时刻 0，不取任何随机数、不调图案节点，
// 只求交、取几何量，覆盖写 film 的辅助三格。深度是沿相机前方的平面深度；法线是着色法线（顶点法线插值，背对来路的面翻向
// 相机：shader_setup_from_hit 已经翻过），变到相机空间（相机看 -Z、Y 向上）；实体编号读物体扩展表。什么都没打到：编号 0、
// 深度 1e10、法线 0。相机射线的算式照 main 里的那一段，只是像素内的位置取中心、不加镜头的偏移。
// 单独成一个入口、不在 main 里按 pass_kind 分支：颜色样本那个入口里多一个分支，英伟达显卡上稳态慢约 3%。
@if(aux) @compute @workgroup_size(8, 8, 1)
fn aux_sample(@builtin(global_invocation_id) gid: vec3<u32>) {
    let w = P.size.x;
    let h = P.size.y;
    if (gid.x >= w || gid.y >= h) { return; }
    state.render_pixel_index = gid.y * w + gid.x;
    state.bounce = 0u;
    let ndc = vec2<f32>((f32(gid.x) + 0.5) / f32(w) * 2.0 - 1.0, 1.0 - (f32(gid.y) + 0.5) / f32(h) * 2.0);
    let d = normalize(P.cam_fwd.xyz + P.cam_right.xyz * (ndc.x * P.cam_pos.w * P.cam_fwd.w) + P.cam_up.xyz * (ndc.y * P.cam_pos.w));
    @if(!n2_vol_homo) let hit = trace(P.cam_pos.xyz, d, INF, TRACE_CLOSEST);
    @if(n2_vol_homo) var ray_o = P.cam_pos.xyz;
    @if(n2_vol_homo) var near_t = 0.0;
    @if(n2_vol_homo) if (has(F_VOL_HOMO)) {
        // 与 main 保持一致：均质体积变体从透视相机近裁面出发，防止辅助层记录颜色层已裁掉的近裁面前几何
        let cam_near = bitcast<f32>(P.n2.cam_near_bits);
        if (cam_near > 0.0) {
            let z_cos = dot(d, P.cam_fwd.xyz);
            if (z_cos > 1e-6) {
                near_t = cam_near / z_cos;
                ray_o += near_t * d;
            }
        }
    }
    @if(n2_vol_homo) let hit = trace(ray_o, d, INF, TRACE_CLOSEST);
    var aux = AuxSample();
    aux.depth = 1e10;
    if (hit.tri != 0xffffffffu) {
        var sd = ShadingPoint();
        @if(!n2_vol_homo) shader_setup_from_hit(&sd, P.cam_pos.xyz, d, hit);
        @if(n2_vol_homo) shader_setup_from_hit(&sd, ray_o, d, hit);
        @if(!n2_vol_homo) aux.depth = hit.t * dot(d, P.cam_fwd.xyz);
        @if(n2_vol_homo) aux.depth = (hit.t + near_t) * dot(d, P.cam_fwd.xyz);
        aux.object_id = u32(object_ext_at(sd.object).entity_id);
        aux.normal = vec3<f32>(dot(sd.N, P.cam_right.xyz), dot(sd.N, P.cam_up.xyz), -dot(sd.N, P.cam_fwd.xyz));
        // 北冥：命中点与物体号交给宿主求 motion（输出通道契约 5.6：相邻一帧的位置在宿主一侧按场景包的状态表求）
        aux.hit = vec4<f32>(sd.P, f32(sd.object) + 1.0);
        // 北冥：变形网格的 motion 还要知道命中的是哪个三角形（宿主按它在另一时刻的顶点取点）
        aux.prim = hit.tri;
    }
    film_write_aux(aux);
}

// ------------------------------------------------------------------------------------------------

// 北冥：光路通道首弹复算被选中闭包的贡献（只传单个闭包，避免按值再套一层大结构 ShadingPoint）：
// 照 closure.wgsl surface_shader_bsdf_sample_closure 的规则，以 is_eval = false 乘凹凸阴影项（仅非透射时），
// 避免通用 surface_shader_bsdf_eval（is_eval = true）在带倒角/法线贴图的粗糙电介质上误拒有效高光瓣、把高光错归漫反射。
@if(light_passes)
fn lp_picked_closure_eval(c: Closure, Ns: vec3<f32>, wi: vec3<f32>, wo: vec3<f32>, label: i32) -> vec3<f32> {
    let ce = bsdf_eval(c, wi, wo);
    if (ce.pdf == 0.0) { return vec3<f32>(0.0); }
    var v = ce.eval;
    if (label != LABEL_NONE && (label & LABEL_TRANSMIT) == 0) {
        @if(!n2_closures) { v *= bump_shadowing_term(Ns, c.N, wo, false, c.kind == CLOSURE_BSDF_DIFFUSE); }
        @if(n2_closures) { v *= bump_shadowing_term(Ns, c.N, wo, false, closure_is_diffuse_like(c.kind)); }
    }
    return v * c.weight;
}

// 北冥：光路通道首弹复算被选中的奇异闭包贡献（只传单个闭包，与 lp_picked_closure_eval 同理）：
// 奇异瓣（如粗糙度为 0 的镜面反射）的 bsdf_eval 恒返回 0，用同一组 pick.rand 照 closure.wgsl
// surface_shader_bsdf_sample_closure 独立重采选中瓣并以 is_eval = false 乘凹凸阴影项，再经 MIS 合并其余瓣，
// 避免光滑电介质首弹采中镜面瓣时丢失漫反射份额，同时保持不读 bs.eval。
@if(light_passes)
fn lp_picked_singular_eval(c: Closure, Ns: vec3<f32>, Ng: vec3<f32>, wi: vec3<f32>, rand: vec3<f32>) -> vec3<f32> {
    var m = bsdf_sample(c, Ng, wi, rand);
    if (m.label != LABEL_NONE && (m.label & LABEL_TRANSMIT) == 0) {
        @if(!n2_closures) { m.eval *= bump_shadowing_term(Ns, c.N, m.wo, false, c.kind == CLOSURE_BSDF_DIFFUSE); }
        @if(n2_closures) { m.eval *= bump_shadowing_term(Ns, c.N, m.wo, false, closure_is_diffuse_like(c.kind)); }
    }
    if (m.pdf == 0.0) { return vec3<f32>(0.0); }
    return m.eval * c.weight;
}

// ------------------------------------------------------------------------------------------------
// 北冥：N2b 次表面散射（Random Walk / Random Walk Skin / Christensen-Burley），全部游走状态留在局部变量，
// 不膨胀 PathState、不按值传 ShadingPoint、仅在 n2_subsurface（含 F_SUBSURFACE）变体编入。
@if(n2_subsurface) {
    fn subsurface_local_hit_ng(h: LocalHit, object: u32, is_backfacing: bool) -> vec3<f32> {
        let fh = Hit(h.t, h.tri, h.u, h.v, h.inst);
        var ng: vec3<f32>;
        if (is_proc(fh)) {
            ng = proc_normal(fh);
        } else {
            let i = h.tri;
            let v0 = tri_verts[i * 3u].xyz;
            var e1 = tri_verts[i * 3u + 1u].xyz - v0;
            var e2 = tri_verts[i * 3u + 2u].xyz - v0;
            if (has(F_INST) && h.inst != NO_INST) {
                let r = instance_at(h.inst);
                e1 = inst_vec(r, e1);
                e2 = inst_vec(r, e2);
            }
            ng = normalize(cross(e1, e2));
            if (non_finite(ng) || dot(ng, ng) < 0.5) { ng = vec3<f32>(0.0, 1.0, 0.0); }
            if (has(F_INST) && h.inst != NO_INST && (object_ext_at(object).object_flag & SD_OBJECT_NEGATIVE_SCALE) != 0u) {
                ng = -ng;
            }
        }
        if (is_backfacing) { ng = -ng; }
        return ng;
    }

    // Cycles kernel/integrator/subsurface_random_walk.h:202-498
    fn subsurface_random_walk_trace(
        sd: ptr<function, ShadingPoint>,
        c: Closure,
        out_hit: ptr<function, Hit>,
        out_exit_P: ptr<function, vec3<f32>>,
        out_exit_D: ptr<function, vec3<f32>>,
    ) -> bool {
        let is_skin = c.kind == CLOSURE_BSSRDF_RANDOM_WALK_SKIN;
        let rand_entry = path_rng_2D(PRNG_SUBSURFACE_BSDF);
        let entry = subsurface_entry_bounce_dir(c.N, (*sd).wi, c.alpha_x, c.ior, is_skin, rand_entry);
        if (entry.w < 0.5 || dot((*sd).Ng, entry.xyz) >= 0.0) { return false; }

        let entry_P = (*sd).P;
        let N = (*sd).N;
        let object = (*sd).object;
        let albedo = c.f90_or_b;
        let radius = c.f0;
        let aniso_in = c.exponent;
        let van_de_hulst = (c.kind == CLOSURE_BSSRDF_RANDOM_WALK) || (aniso_in < 0.0);

        let coeffs = subsurface_random_walk_coefficients(albedo, radius, aniso_in, van_de_hulst, state.throughput);
        let sigma_t_org = coeffs.sigma_t;
        let alpha = coeffs.alpha;
        let sigma_s_org = sigma_t_org * alpha;
        var throughput = coeffs.throughput;

        let diffusion_length = diffusion_length_dwivedi(reduce_max(alpha));
        if (!(diffusion_length > 1.0) || non_finite(vec3<f32>(diffusion_length))) { return false; }
        let phase_log = log((diffusion_length + 1.0) / (diffusion_length - 1.0));

        var rw_offset = rng_scramble_offset(state.rng_offset, 0xdeadbeefu);
        let abs_g = abs(aniso_in);
        let guided_fraction_org = 1.0 - max(0.5, select(0.0, pow(abs_g, 0.125), abs_g > 0.0));

        let sigma_s_star = sigma_s_org * (1.0 - aniso_in);
        let sigma_t_star = sigma_t_org - sigma_s_org + sigma_s_star;

        var rw_P = entry_P;
        var rw_D = entry.xyz;
        var hit = false;
        var last_hit = Hit(INF, 0xffffffffu, 0.0, 0.0, NO_INST);
        var have_opposite_interface = false;
        var opposite_distance = 0.0;

        // 用运行时恒等于 BSSRDF_MAX_BOUNCES 的上界，防止 Metal LLVM 对含 rayQuery 的 256 步循环做静态展开导致编译爆炸
        let max_bounces = min(BSSRDF_MAX_BOUNCES, P.size.x | BSSRDF_MAX_BOUNCES);
        for (var bounce = 0u; bounce < max_bounces; bounce++) {
            rw_offset = (rw_offset + PRNG_BOUNCE_NUM) & 0x7ffffffcu;
            var anisotropy = aniso_in;
            var guided_fraction = guided_fraction_org;
            var sigma_t = sigma_t_org;
            var sigma_s = sigma_s_org;
            if (bounce > SUBSURFACE_RANDOM_WALK_SIMILARITY_LEVEL) {
                anisotropy = 0.0;
                guided_fraction = 0.75;
                sigma_t = sigma_t_star;
                sigma_s = sigma_s_star;
            }

            let rch = rng1((rw_offset + PRNG_SUBSURFACE_COLOR_CHANNEL) & 0x7fffffffu);
            let ch = volume_sample_channel(alpha, throughput, rch);
            var sample_sigma_t = volume_channel_get(sigma_t, ch.channel);
            let randt = rng1((rw_offset + PRNG_SUBSURFACE_SCATTER_DISTANCE) & 0x7fffffffu);

            var backward_fraction = 0.0;
            var forward_pdf_factor = 0.0;
            var forward_stretching = 1.0;
            var backward_pdf_factor = 0.0;
            var backward_stretching = 1.0;

            if (bounce > 0u) {
                let guided = rng1((rw_offset + PRNG_SUBSURFACE_GUIDE_STRATEGY) & 0x7fffffffu) < guided_fraction;
                var guide_backward = false;
                if (have_opposite_interface) {
                    let od = max(opposite_distance, 0.0);
                    let x = clamp(dot(rw_P - entry_P, -N), 0.0, od);
                    backward_fraction = 1.0 / (1.0 + exp((opposite_distance - 2.0 * x) / diffusion_length));
                    guide_backward = rng1((rw_offset + PRNG_SUBSURFACE_GUIDE_DIRECTION) & 0x7fffffffu) < backward_fraction;
                }
                let rand_scatter = rng2((rw_offset + PRNG_SUBSURFACE_BSDF) & 0x7fffffffu);
                var cos_theta = 0.0;
                var hg_pdf = 1.0;
                if (guided) {
                    cos_theta = sample_phase_dwivedi(diffusion_length, phase_log, rand_scatter.x);
                    if (guide_backward) { cos_theta = -cos_theta; }
                    let newD = direction_from_cosine(N, cos_theta, rand_scatter.y);
                    hg_pdf = phase_henyey_greenstein(dot(rw_D, newD), anisotropy);
                    rw_D = newD;
                } else {
                    let ps = phase_henyey_greenstein_sample(rw_D, anisotropy, rand_scatter);
                    hg_pdf = ps.pdf;
                    cos_theta = dot(ps.wo, N);
                    rw_D = ps.wo;
                }
                forward_pdf_factor = M_1_2PI_F * eval_phase_dwivedi(diffusion_length, phase_log, cos_theta) / hg_pdf;
                backward_pdf_factor = M_1_2PI_F * eval_phase_dwivedi(diffusion_length, phase_log, -cos_theta) / hg_pdf;
                forward_stretching = 1.0 - cos_theta / diffusion_length;
                backward_stretching = 1.0 + cos_theta / diffusion_length;
                if (guided) {
                    sample_sigma_t *= select(forward_stretching, backward_stretching, guide_backward);
                }
            }

            var t = -log(max(1.0 - randt, 1e-30)) / sample_sigma_t;
            var qray = Ray();
            qray.P = rw_P;
            qray.D = rw_D;
            qray.tmin = 0.0;
            if (bounce == 0u) {
                qray.tmax = max(t, 10.0 / max(reduce_min(sigma_t), 1e-16));
                let on_tri = !(has(F_PROC) && ((*sd).prim & PROC_BIT) != 0u);
                trace_self = select(TRACE_SELF_NONE, vec2<u32>((*sd).prim, (*sd).inst), on_tri);
            } else {
                qray.tmax = t;
                trace_self = TRACE_SELF_NONE;
            }
            last_hit = trace_local_closest(qray, object);
            trace_self = TRACE_SELF_NONE;
            hit = last_hit.tri != 0xffffffffu;
            if (bounce == 0u) {
                if (hit) {
                    have_opposite_interface = true;
                    opposite_distance = dot(rw_P + last_hit.t * rw_D - entry_P, -N);
                }
                hit = hit && (last_hit.t < t);
            }
            if (hit) { t = last_hit.t; }
            rw_P += t * rw_D;

            let rw_pdf = subsurface_random_walk_pdf(sigma_t, t, hit);
            let transmittance = rw_pdf.transmittance;
            var pdf = rw_pdf.pdf;
            if (bounce > 0u) {
                var guided_pdf = subsurface_random_walk_pdf(forward_stretching * sigma_t, t, hit).pdf;
                if (have_opposite_interface) {
                    let back_pdf = subsurface_random_walk_pdf(backward_stretching * sigma_t, t, hit).pdf;
                    guided_pdf = mix(guided_pdf * forward_pdf_factor, back_pdf * backward_pdf_factor, backward_fraction);
                } else {
                    guided_pdf *= forward_pdf_factor;
                }
                pdf = mix(pdf, guided_pdf, guided_fraction);
            }
            let pdf_denom = dot(ch.pdf, pdf);
            if (!(pdf_denom > 0.0) || non_finite(vec3<f32>(pdf_denom))) { return false; }
            throughput *= select(sigma_s * transmittance, transmittance, hit) / pdf_denom;
            if (hit) { break; }
            if (reduce_max(throughput) < VOLUME_THROUGHPUT_EPSILON) { break; }
        }

        if (!hit || non_finite(throughput)) { return false; }
        state.throughput = throughput;
        (*out_hit) = last_hit;
        (*out_exit_P) = rw_P;
        (*out_exit_D) = rw_D;
        return true;
    }

    // Cycles kernel/integrator/subsurface_disk.h:37-216
    fn subsurface_disk_trace(
        sd: ptr<function, ShadingPoint>,
        c: Closure,
        out_hit: ptr<function, Hit>,
        out_exit_P: ptr<function, vec3<f32>>,
        out_exit_D: ptr<function, vec3<f32>>,
    ) -> bool {
        var rand_disk = path_rng_2D(PRNG_SUBSURFACE_DISK);
        let P = (*sd).P;
        let Ng = (*sd).Ng;
        let object = (*sd).object;
        let is_backfacing = ((*sd).flag & SD_BACKFACING) != 0u;
        let radius = c.f0;

        var disk_N = Ng;
        let onb = make_orthonormals(disk_N);
        var disk_T = onb.a;
        var disk_B = onb.b;
        var pick_pdf_N = 0.5;
        var pick_pdf_T = 0.25;
        var pick_pdf_B = 0.25;
        if (rand_disk.y < 0.5) {
            rand_disk.y *= 2.0;
        } else if (rand_disk.y < 0.75) {
            let tmp = disk_N;
            disk_N = disk_T;
            disk_T = tmp;
            pick_pdf_N = 0.25;
            pick_pdf_T = 0.5;
            pick_pdf_B = 0.25;
            rand_disk.y = (rand_disk.y - 0.5) * 4.0;
        } else {
            let tmp = disk_N;
            disk_N = disk_B;
            disk_B = tmp;
            pick_pdf_N = 0.25;
            pick_pdf_T = 0.25;
            pick_pdf_B = 0.5;
            rand_disk.y = (rand_disk.y - 0.75) * 4.0;
        }

        let phi = M_2PI_F * rand_disk.y;
        let srh = bssrdf_sample(radius, rand_disk.x);
        let disk_r = srh.r;
        let disk_height = srh.h;
        if (!(disk_height > 0.0)) { return false; }
        let pc = polar_to_cartesian(disk_r, phi);
        let disk_P = pc.x * disk_T + pc.y * disk_B;

        var qray = Ray();
        qray.P = P + disk_N * disk_height + disk_P;
        qray.D = -disk_N;
        qray.tmin = 0.0;
        qray.tmax = 2.0 * disk_height;

        let lcg_state = lcg_state_init(state.rng_pixel, state.rng_offset, state.sample, 0x68bc21ebu);
        trace_self = TRACE_SELF_NONE;
        var isect = trace_local(qray, object, lcg_state, BSSRDF_MAX_HITS);
        let num_eval_hits = min(isect.num_hits, BSSRDF_MAX_HITS);
        if (num_eval_hits == 0u) { return false; }

        for (var i = 1u; i < num_eval_hits; i++) {
            let key = isect.hits[i];
            var j = i;
            while (j > 0u && isect.hits[j - 1u].t > key.t) {
                isect.hits[j] = isect.hits[j - 1u];
                j -= 1u;
            }
            isect.hits[j] = key;
        }

        var weights: array<vec3<f32>, 4>;
        var hit_ngs: array<vec3<f32>, 4>;
        var sum_weights = 0.0;
        for (var h = 0u; h < num_eval_hits; h++) {
            let lh = isect.hits[h];
            let hit_Ng = subsurface_local_hit_ng(lh, object, is_backfacing);
            let hit_P = qray.P + qray.D * lh.t;
            let pdf_N = pick_pdf_N * abs(dot(disk_N, hit_Ng));
            let pdf_T = pick_pdf_T * abs(dot(disk_T, hit_Ng));
            let pdf_B = pick_pdf_B * abs(dot(disk_B, hit_Ng));
            let denom = sqr(pdf_N) + sqr(pdf_T) + sqr(pdf_B);
            var w = select(0.0, pdf_N / denom, denom > 0.0);
            if (isect.num_hits > BSSRDF_MAX_HITS) { w *= f32(isect.num_hits) / f32(BSSRDF_MAX_HITS); }
            let r_dist = len_ccl(hit_P - P);
            let weight = subsurface_disk_eval(radius, disk_r, r_dist) * w;
            hit_ngs[h] = hit_Ng;
            weights[h] = weight;
            sum_weights += abs(average(weight));
        }
        if (!(sum_weights > 0.0)) { return false; }

        let rand_resample = path_rng_1D(PRNG_SUBSURFACE_DISK_RESAMPLE);
        let w_target = rand_resample * sum_weights;
        var partial_sum = 0.0;
        for (var h = 0u; h < num_eval_hits; h++) {
            let weight = weights[h];
            let sample_weight = abs(average(weight));
            let next_sum = partial_sum + sample_weight;
            if (w_target < next_sum && sample_weight > 0.0) {
                state.throughput *= weight * (sum_weights / sample_weight);
                let lh = isect.hits[h];
                (*out_hit) = Hit(lh.t, lh.tri, lh.u, lh.v, lh.inst);
                (*out_exit_P) = qray.P + qray.D * lh.t;
                (*out_exit_D) = hit_ngs[h];
                return true;
            }
            partial_sum = next_sum;
        }
        return false;
    }

    // Cycles subsurface_bounce + subsurface_scatter 合并段：只做次表面追踪并返回出射命中，
    // 出射着色与直接光回到 main 主循环复用唯一一份 shader_setup_from_hit / shader_eval_inputs / direct_light_p。
    fn subsurface_trace_exit(
        sd: ptr<function, ShadingPoint>,
        pick_k: u32,
        out_hit: ptr<function, Hit>,
        out_exit_P: ptr<function, vec3<f32>>,
        out_exit_D: ptr<function, vec3<f32>>,
    ) -> bool {
        var c: Closure;
        switch (pick_k) {
            case 0u: { c = (*sd).closure[0]; }
            case 1u: { c = (*sd).closure[1]; }
            case 2u: { c = (*sd).closure[2]; }
            case 3u: { c = (*sd).closure[3]; }
            case 4u: { c = (*sd).closure[4]; }
            default: { c = (*sd).closure[5]; }
        }
        let b_weight = surface_shader_bssrdf_sample_weight_p(sd, pick_k);
        if (all(b_weight <= vec3<f32>(0.0))) { return false; }
        state.throughput *= b_weight;
        state.visibility &= ~PATH_RAY_VISIBILITY_CAMERA;
        state.rng_offset += PRNG_BOUNCE_NUM;

        var ok = false;
        if (c.kind == CLOSURE_BSSRDF_BURLEY) {
            ok = subsurface_disk_trace(sd, c, out_hit, out_exit_P, out_exit_D);
        } else {
            ok = subsurface_random_walk_trace(sd, c, out_hit, out_exit_P, out_exit_D);
        }
        if (!ok) { return false; }
        state.rng_offset += PRNG_BOUNCE_NUM;
        return true;
    }
}

@compute @workgroup_size(8, 8, 1)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
    let w = P.size.x;
    let h = P.size.y;
    if (gid.x >= w || gid.y >= h) { return; }
    let pix = gid.y * w + gid.x;
    state.render_pixel_index = pix;
    // 北冥：自适应采样（film.wgsl）：已收敛的像素不采；样本号取这个像素自己的样本数（Cycles 的 init_from_camera.h:83-89）
    @if(adaptive_sampling) if (!film_need_sample_pixel()) { return; }
    if (has(F_LISTS)) { lt_fb = LT_NONE; }
    @if(!adaptive_sampling) rng_start(gid.xy, P.size.z, P.integrator.seed, 0u);
    @if(adaptive_sampling) rng_start(gid.xy, film_adaptive_sample(), P.integrator.seed, 0u);
    state.bounce = 0u;
    state.rng_offset = PRNG_BOUNCE_NUM;
    state.min_ray_pdf = 3.4028235e38;
    state.continuation_probability = 1.0;
    state.visibility = PATH_RAY_VISIBILITY_CAMERA;
    state.mis_ray_object = OBJECT_NONE;
    @if(aux) state.first_hit_object = OBJECT_NONE;
    // 北冥：光路通道（film.wgsl）：还没散射
    @if(light_passes) film_lp.kind = LIGHT_PATH_CAMERA;
    // 这个样本的不透明度：背景对相机可见时恒为 1；不可见时相机射线什么都没打到记 0（见下面没打到的那一支）
    film_sample.alpha = 1.0;
    // 北冥：相机光线。这一段留在 main 里：试过抽成单独的函数，Metal 上相机三个轴都不贴坐标轴的场景末位会变（运算次序），
    // 所以没有单独的相机文件。
    // 相机的两个决定照 Cycles 编号（kernel/integrator/init_from_camera.h）：像素滤波取 PRNG_FILTER 的 2 维，镜头取
    // PRNG_LENS_TIME 的 3 维里的后两个（第一个是时刻，现在不用）；这两个编号不加弹射的偏移。Cycles 在样本号为 0 时把
    // 像素滤波固定在像素中心，这里不照搬：每个样本都抖动。
    let rand_filter = rng2(PRNG_FILTER);

    // (Every sample draws its own sub-pixel jitter.)
    var jx = rand_filter.x;
    var jy = rand_filter.y;
    // 北冥：像素滤波，照 Cycles 的 kernel/camera/camera.h:460-465：拿这两个随机数各查一次滤波表，得到像素内的偏移，样本的
    // 权重是 1。只在编译开关 pixel_filter 的变体里（这次渲染建了滤波表：P.filter_table.use_filter_table）；没有它时就是这两个
    // 随机数本身，与 Cycles 盒式宽 1 同分布（见 src/gpu.rs 的 KernelFilterTable）。
    @if(pixel_filter) {
        jx = filter_table_read(rand_filter.x, 0);
        jy = filter_table_read(rand_filter.y, 0);
    }
    let ndc = vec2<f32>((f32(gid.x) + jx) / f32(w) * 2.0 - 1.0, 1.0 - (f32(gid.y) + jy) / f32(h) * 2.0);
    let dc = P.cam_fwd.xyz + P.cam_right.xyz * (ndc.x * P.cam_pos.w * P.cam_fwd.w) + P.cam_up.xyz * (ndc.y * P.cam_pos.w);
    var d = normalize(dc);
    // 北冥：光线锥的张角取 Cycles 相机光线在这个方向上的紧凑微分（kernel/camera/camera.h 的 camera_sample_perspective：方向往
    // 右、往上各挪一个像素格，归一化之后与原方向的差，differential_make_compact 取两个长度的平均）。画面中心就是
    // 2·tan(fovY/2)/高，离开中心变小（约 cos θ 到 cos² θ 之间）；原来一律取中心的值，凹凸的偏移在画面边上大出约一成
    let px = 2.0 * P.cam_pos.w / lod_height();
    let cone_a = 0.5 * (length(normalize(dc + P.cam_right.xyz * px) - d) + length(normalize(dc + P.cam_up.xyz * px) - d));
    var o = P.cam_pos.xyz;
    // 北冥：薄透镜（景深），P.cam_right.w 是镜头半径（0 就是针孔，这一段不进）、P.cam_up.w 是对焦距离，怎么从 f 值与传感器
    // 尺寸换来见 src/lib.rs 的 prepare_with_seed。式子照 Cycles 的 camera_sample_perspective（kernel/camera/camera.h 第 75 到
    // 88 行）：对焦面垂直于视线，镜头上的点均匀取在圆盘上（圆形光圈），射线从那一点指向针孔射线与对焦面的交点。圆盘上的映射
    // 是上游的极坐标式，Cycles 用同心圆映射（kernel/sample/mapping.h 的 sample_uniform_disk）：分布相同，逐个样本的落点不同。
    if (P.cam_right.w > 0.0) {
        let focus = o + d * (P.cam_up.w / dot(d, P.cam_fwd.xyz));
        let rand_time_lens = rng3(PRNG_LENS_TIME);
        let r = sqrt(rand_time_lens.y) * P.cam_right.w;
        let phi = 2.0 * PI * rand_time_lens.z;
        o += P.cam_right.xyz * (r * cos(phi)) + P.cam_up.xyz * (r * sin(phi));
        d = normalize(focus - o);
    }

    var first_t = 0.0;
    state.throughput = vec3<f32>(1.0);
    var albedo = vec3<f32>(0.0);
    var normal = vec3<f32>(0.0);
    var e0 = vec3<f32>(0.0); // emission / sky seen directly (camera ray): the live denoiser leaves it unfiltered
    // Diffuse / specular split at the first hit: specular direct light, the specular share of the first BSDF sample
    // (everything gathered after it scales the same way), radiance before it.
    var spec0 = vec3<f32>(0.0);
    var k_spec = vec3<f32>(0.0);
    var rad0 = vec3<f32>(0.0);
    var split = false;
    state.mis_ray_pdf = 0.0;
    var mv = vec4<f32>(0.0);
    state.flag = PATH_RAY_MIS_SKIP;
    state.legacy.behind_glass = false;
    state.legacy.bent = false;
    state.legacy.straight = true;
    let clamp_v = P.misc.x;
    // 北冥：相机那一段算出的起点与方向在这里填进光线（相机的算式没有挪动，见上）。
    var ray = Ray();
    ray.P = o;
    ray.D = d;
    ray.tmax = INF;
    ray.self_object = OBJECT_NONE;
    ray.self_prim = OBJECT_NONE;
    ray.self_inst = NO_INST;
    ray.cone_w = 0.0;
    ray.cone_a = cone_a;

    state.legacy.mirror_path = false;
    state.legacy.bm_surf = false;
    @if(n2_vol_homo) if (has(F_VOL_HOMO)) {
        // 对齐 Cycles kernel/camera/camera.h:165-168：透视相机射线从近裁面出发，景深下沿实际 ray.D 推进到近裁面
        let cam_near = bitcast<f32>(P.n2.cam_near_bits);
        if (cam_near > 0.0) {
            let z_cos = dot(ray.D, P.cam_fwd.xyz);
            if (z_cos > 1e-6) {
                let near_t = cam_near / z_cos;
                ray.P += near_t * ray.D;
                ray.cone_w += near_t * ray.cone_a;
            }
        }
        state.volume_bounce = 0u;
        state.volume_bounds_bounce = 0u;
        state.volume_stack = volume_stack_init(ray.P);
    }
    @if(n2_subsurface) var sss_exit = false;
    @if(n2_subsurface) var sss_exit_hit = Hit(INF, 0xffffffffu, 0.0, 0.0, NO_INST);
    @if(n2_subsurface) var sss_exit_width = 0.0;
    @if(toon_closure) toon_gather = false;
    for (var depth = 0u; depth <= P.counts.z; depth++) {
        state.bounce = depth;
        var hit: Hit;
        @if(n2_subsurface) let sss_on_exit = sss_exit;
        @if(n2_subsurface) if (sss_on_exit) {
            sss_exit = false;
            hit = sss_exit_hit;
        }
        @if(!n2_subsurface) let skip_seg = false;
        @if(n2_subsurface) let skip_seg = sss_on_exit;
        if (!skip_seg) {
            // （跳过出发处自己的图元：Cycles 的 intersect_closest.h:382-385 把上一次命中记进 ray.self；trace 的签名不动，经 trace_self 传）
            trace_self = vec2<u32>(ray.self_prim, ray.self_inst);
            hit = trace(ray.P, ray.D, ray.tmax, TRACE_CLOSEST);
            trace_self = TRACE_SELF_NONE;
            // Ray tracing off: the camera ray above was the last one traced for this pixel.
            if (depth == 0u) { state.legacy.rays_off = LIVE && P.raster.w > 0.5; }
            if (has(F_FOG) && P.fog.x > 0.0) {
                // Height fog on every segment (attenuation + ambient inscattering); lit volumetric scattering on camera rays.
                let t0 = select(0.0, P.fog.w, depth == 0u);
                let t1 = select(hit.t, 2.0e4, hit.tri == 0xffffffffu);
                // Inside the volumetric range (camera rays) the medium is denser by the extinction scale (UE).
                var od = fog_depth(ray.P, ray.D, t0, t1);
                var tv = t1;
                var trv = 1.0;
                if (has(F_VOLUME) && depth == 0u && P.vol.x > 0.0) {
                    tv = select(t1, min(t1, P.vol2.w), P.vol2.w > 0.0);
                    let odv = fog_depth(ray.P, ray.D, t0, max(tv, t0));
                    od += odv * (P.vol.z - 1.0);
                    trv = exp(-odv * P.vol.z);
                }
                let tr = max(exp(-od), 1.0 - P.fog_color.w);
                // Interleaved over 8x4 tiles (one SIMD group each, so skipped tiles really idle), rotating per sample:
                // a quarter of the pixels at 4x weight; the low-frequency fog converges in the accumulation.
                @if(!adaptive_sampling) if (has(F_VOLUME) && depth == 0u && P.vol.x > 0.0 && (((gid.x >> 3u) + 2u * (gid.y >> 2u) + pcg(P.size.z)) & VOL_RATE_MASK) == 0u) {
                    // Firefly clamp: a fog point next to a bright sign is rare and huge; haze is a few nits.
                    var fs = f32(VOL_RATE_MASK + 1u) * fog_scatter(ray.P, ray.D, t0, max(tv, t0), trv, rng_legacy(D_FOG));
                    let fl = luminance(fs);
                    let fmax = 0.02 * clamp_v;
                    if (fl > fmax) { fs *= fmax / fl; }
                    @if(!sample_clamp) film_add_light(state.throughput * fs, depth, LIGHTGROUP_NONE);
                    @if(sample_clamp) film_add_light(film_clamp_contribution(state.throughput * fs, i32(depth)), depth, LIGHTGROUP_NONE);
                }
                // 北冥：自适应采样：轮转照这个像素自己的样本号（state.sample，见 main 开头），被扩张拉回来的像素与不开自适应、采同样多样本的
                // 那张逐位相同。这一段与上面那段只差这一处：条件翻译只能整条语句取舍，没开时内核逐字不变
                @if(adaptive_sampling) if (has(F_VOLUME) && depth == 0u && P.vol.x > 0.0 && (((gid.x >> 3u) + 2u * (gid.y >> 2u) + pcg(state.sample)) & VOL_RATE_MASK) == 0u) {
                    var fs = f32(VOL_RATE_MASK + 1u) * fog_scatter(ray.P, ray.D, t0, max(tv, t0), trv, rng_legacy(D_FOG));
                    let fl = luminance(fs);
                    let fmax = 0.02 * clamp_v;
                    if (fl > fmax) { fs *= fmax / fl; }
                    @if(!sample_clamp) film_add_light(state.throughput * fs, depth, LIGHTGROUP_NONE);
                    @if(sample_clamp) film_add_light(film_clamp_contribution(state.throughput * fs, i32(depth)), depth, LIGHTGROUP_NONE);
                }
                @if(!sample_clamp) film_add_light(state.throughput * (1.0 - tr) * P.fog_color.rgb, depth, LIGHTGROUP_NONE);
                @if(sample_clamp) film_add_light(film_clamp_contribution(state.throughput * (1.0 - tr) * P.fog_color.rgb, i32(depth) - 1), depth, LIGHTGROUP_NONE);
                state.throughput *= tr;
            }
            if (has(F_AERIAL) && hit.tri != 0xffffffffu) {
                let ta = aerial_tr(ray.P, ray.D, hit.t);
                let haze = state.throughput * (1.0 - ta) * aerial_light(ray.D);
                @if(!sample_clamp) film_add_light(haze, depth, LIGHTGROUP_NONE);
                @if(sample_clamp) film_add_light(film_clamp_contribution(haze, i32(depth) - 1), depth, LIGHTGROUP_NONE);
                // Live: the camera ray's haze is light the camera sees directly, not the surface's: it joins the emission
                // signal (left out of the diffuse one, which the denoiser divides by the albedo).
                if (depth == 0u) { e0 += haze; }
                state.throughput *= ta;
            }
            // Paths track every medium.
            if (!LIVE && has(F_MEDIA) && P.time.w > 0.5) {
                // Media on this segment: emission on the way; a real collision scatters the path there.
                let tk = media_track(ray.P, ray.D, select(hit.t, 1.0e30, hit.tri == 0xffffffffu), rng_legacy(D_MEDIA));
                @if(!sample_clamp) film_add_light(state.throughput * tk.emission, depth, LIGHTGROUP_NONE);
                @if(sample_clamp) film_add_light(film_clamp_contribution(state.throughput * tk.emission, i32(depth) - 1), depth, LIGHTGROUP_NONE);
                if (tk.t >= 0.0) {
                    // 散射数到了上限的路径照 Cycles 在介质里只衰减、不散射（shade_volume.h:1738-1742）：撞上就停，期望里乘的正是透过率
                    if ((state.flag & PATH_RAY_TERMINATE_AFTER_TRANSPARENT) != 0u) { break; }
                    @if(n2_closures) if ((state.flag & PATH_RAY_TERMINATE_ON_NEXT_SURFACE) != 0u) { break; }
                    let x = ray.P + ray.D * tk.t;
                    state.throughput *= tk.albedo;
                    if (depth == 0u) {
                        first_t = tk.t;
                        albedo = tk.albedo;
                        normal = -ray.D;
                    }
                    // 北冥：光路通道：第一次散射在介质里，之后的贡献不进任何一层
                    @if(light_passes) film_lp_scatter(LIGHT_PATH_VOLUME, vec3<f32>(0.0), vec3<f32>(0.0));
                    var c = state.throughput * phase_direct(x, ray.D, tk.g, rng_legacy(D_VOL_LIGHT));
                    if (depth > 0u && !state.legacy.straight) {
                        let lum = luminance(c);
                        if (lum > clamp_v) { c *= clamp_v / lum; }
                    }
                    @if(sample_clamp) c = film_clamp_contribution(c, i32(depth));
                    film_add_light(c, depth, LIGHTGROUP_NONE);
                    if (depth == P.counts.z) { break; }
                    let nd = sample_hg(ray.D, tk.g);
                    state.mis_ray_pdf = hg_phase(tk.g, dot(nd, ray.D));
                    state.min_ray_pdf = min(state.mis_ray_pdf, state.min_ray_pdf);
                    state.mis_ray_object = OBJECT_NONE;
                    state.mis_origin_P = x;
                    path_state_next(LABEL_VOLUME_SCATTER);
                    @if(n2_closures || n2_vol_homo) state.flag &= ~PATH_RAY_TRANSPARENT;
                    state.legacy.bm_surf = false;
                    state.flag &= ~PATH_RAY_MIS_SKIP;
                    state.legacy.behind_glass = false;
                    state.legacy.bent = false;
                    state.legacy.straight = false;
                    state.legacy.mirror_path = false;
                    ray.cone_w += ray.cone_a * tk.t;
                    ray.cone_a += 2.0;
                    state.continuation_probability = 1.0;
                    if (depth >= P.counts.w) {
                        state.continuation_probability = min(max(state.throughput.x, max(state.throughput.y, state.throughput.z)), 0.95);
                        if (state.continuation_probability <= 0.0 || path_rng_1D(PRNG_TERMINATE) > state.continuation_probability) { break; }
                        state.throughput /= state.continuation_probability;
                    }
                    ray.P = x;
                    ray.D = nd;
                    // （散射点不在面上，不跳过任何图元：Cycles 的介质散射点 sd->prim 是 PRIM_NONE，shade_volume.h:2628-2644）
                    ray.self_object = OBJECT_NONE;
                    ray.self_prim = OBJECT_NONE;
                    ray.self_inst = NO_INST;
                    continue;
                }
            }
            @if(n2_vol_homo) var vol_seg_sigma_t = vec3<f32>(0.0);
            @if(n2_vol_homo) if (has(F_VOL_HOMO)) {
                if (hit.tri == 0xffffffffu) {
                    state.volume_stack = vol_stack_clean_val(state.volume_stack);
                }
                vol_seg_sigma_t = volume_stack_eval_sigma_t(state.volume_stack);
            }
            // 北冥：相机射线直接看到的矩形纯光（bm_rect_camera，已夹取），同一份进颜色、灯组、光路通道与发光信号 e0。
            // 背景对相机不可见时一路都不进：输出通道契约 5.2 透明底「只算几何」，只打到灯的样本颜色与不透明度都是 0（交付的预乘
            // 图可以安全地转直通透明度）。这一处与 Cycles 不同（Cycles 记不透明度 0、颜色是灯面的辐亮度），见 ../STRUCTURES.md
            // 「与 Cycles、与上游不一样的地方」第 67 条。灯对相机射线照旧透明，灯后面的几何照常算；灯的照明、反射里看到的灯不受影响
            // 只在有这种灯的场景里（场景特性位 F_RECT_CAMERA）：别的场景编译期去掉，相机射线不逐盏读本地灯
            if (has(F_RECT_CAMERA) && !LIVE && depth == 0u && P.integrator.background_transparent == 0u) {
                @if(!n2_vol_homo) e0 += bm_rect_camera(ray.P, ray.D, select(hit.t, INF, hit.tri == 0xffffffffu));
                @if(n2_vol_homo) if (has(F_VOL_HOMO)) {
                    e0 += bm_rect_camera_vol(ray.P, ray.D, select(hit.t, INF, hit.tri == 0xffffffffu), vol_seg_sigma_t);
                } else {
                    e0 += bm_rect_camera(ray.P, ray.D, select(hit.t, INF, hit.tri == 0xffffffffu));
                }
            }
            if (!LIVE && state.legacy.bm_surf) {
                // （遮挡距离 hit.t 是从挪开的起点 ray.P 量的，灯距从着色点本身 mis_origin_P 量。光源采样一侧的阴影射线从挪开的
                // 起点打到灯上那一点为止；这里换成同一条判法：遮挡物离着色点本身的距离是 hit.t 加上两个起点之差在方向上的分量。
                // 直接拿 hit.t 比的话，灯紧贴背后的面时这一侧会把灯判成被挡住，两侧权重加不到 1。逐盏写进颜色与灯组，见 bm_rect_hits）
                @if(!n2_closures && !n2_vol_homo) bm_rect_hits(state.mis_origin_P, ray.D, select(hit.t + dot(ray.P - state.mis_origin_P, ray.D), INF, hit.tri == 0xffffffffu), state.mis_ray_pdf);
                @if(n2_closures && !n2_vol_homo) {
                    let d_orig = dot(ray.P - state.mis_origin_P, ray.D);
                    let t_min_r = select(0.0, max(d_orig, 0.0), (state.flag & PATH_RAY_TRANSPARENT) != 0u);
                    bm_rect_hits_range(state.mis_origin_P, ray.D, t_min_r, select(hit.t + d_orig, INF, hit.tri == 0xffffffffu), state.mis_ray_pdf);
                }
                @if(n2_vol_homo) {
                    let d_orig = dot(ray.P - state.mis_origin_P, ray.D);
                    let t_min_r = select(0.0, max(d_orig, 0.0), (state.flag & PATH_RAY_TRANSPARENT) != 0u);
                    bm_rect_hits_range_vol(state.mis_origin_P, ray.D, t_min_r, select(hit.t + d_orig, INF, hit.tri == 0xffffffffu), state.mis_ray_pdf, vol_seg_sigma_t, d_orig);
                }
            }
            @if(n2_vol_homo) if (has(F_VOL_HOMO)) {
                let vol_ev = volume_integrate_homogeneous(&ray, hit.t, hit.tri == 0xffffffffu, depth, &first_t, &albedo, &normal, &e0);
                // （卡通接间接光的射线在介质里散射了：散射之后找到的光都是间接的）
                @if(toon_closure) if (vol_ev == VOL_EVENT_SCATTERED) { toon_gather = false; }
                if (vol_ev == VOL_EVENT_SCATTERED) { continue; }
                if (vol_ev == VOL_EVENT_TERMINATED) { break; }
            }
        }
        if (hit.tri == 0xffffffffu) {
            @if(toon_closure) if (toon_gather) { break; }
            // 北冥：背景对相机不可见（P.integrator.background_transparent）时，相机射线什么都没打到的样本不透明度与颜色都记 0
            // （输出通道契约 5.2）：路上已经加进来的雾也不算（相机直视的矩形灯这时本来就没加进来，见上）
            if (depth == 0u && P.integrator.background_transparent != 0u) {
                @if(n2_vol_homo) if (has(F_VOL_HOMO)) {
                    // 对齐 Cycles kernel/integrator/shade_background.h:103-114：相机射线穿过均质体积边界后逃逸背景时，
                    // 保留沿途已累加的前景体积发光与散射贡献，不透明度按剩余透过率通道均值计算 alpha = 1 - avg(throughput)。
                    let tr_avg = (state.throughput.x + state.throughput.y + state.throughput.z) / 3.0;
                    film_sample.alpha = select(1.0 - tr_avg, 0.0, non_finite(state.throughput));
                    break;
                }
                @if(n2_closures) if (has(F_CLOSURE_GRAPH) && state.transparent_bounce > 0u) {
                    // 对齐 Cycles kernel/integrator/shade_background.h:103-114：相机射线穿透透明层逃逸背景时，
                    // 保留已累加的前景发光/散射贡献，按剩余透过率均值记单样本不透明度（读取时再整体夹取到 [0, 1] 保多闭包无偏）。
                    let tr_avg = (state.throughput.x + state.throughput.y + state.throughput.z) / 3.0;
                    film_sample.alpha = select(1.0 - tr_avg, 0.0, non_finite(state.throughput));
                    break;
                }
                film_sample.alpha = 0.0;
                film_sample.L = vec3<f32>(0.0);
                break;
            }
            let sky_pdf = select(0.0, state.mis_ray_pdf, depth > 0u && !state.legacy.bent);
            // 平行光的盘：逐盏写进颜色与灯组（sun_disks），不进 c
            if (sky_pdf > 0.0) { sun_disks(ray.D, sky_pdf); }
            var c = state.throughput * sky_mis(ray.D, sky_pdf);
            if (depth > 1u && !state.legacy.straight) {
                let lum = luminance(c);
                if (lum > clamp_v) { c *= clamp_v / lum; }
            }
            // （相机直接看到的背景与反弹后逃逸到背景的光都进世界的灯组：light.wgsl 的 world_lightgroup）
            @if(sample_clamp) c = film_clamp_contribution(c, i32(depth) - 1);
            if (depth == 0u) { e0 += c; }
            film_add_light(c, depth, world_lightgroup());
            @if(light_passes) film_lp_forward(c, true);
            break;
        }
        @if(n2_vol_homo) if (!skip_seg && has(F_VOL_HOMO)) {
            let vc = hit_vol_crossing(hit, ray.P, ray.D);
            if (hit_is_volume_only(vc)) {
                // 对齐 Cycles shade_surface.h:873：透明弹射触顶后碰到纯体积边界面即终止，不再进入新体积
                @if(n2_closures) if ((state.flag & PATH_RAY_TERMINATE_ON_NEXT_SURFACE) != 0u) { break; }
                if (depth == 0u) {
                    @if(aux) if (state.first_hit_object == OBJECT_NONE) {
                        state.first_hit_object = vc.object;
                    }
                }
                if (state.volume_bounds_bounce >= VOLUME_BOUNDS_MAX) { break; }
                state.volume_bounds_bounce += 1u;
                if (hit_has_solid_volume(vc)) {
                    state.volume_stack = vol_stack_enter_exit_val(state.volume_stack, vc.object, vc.volume_index, vc.backfacing);
                }
                state.flag |= PATH_RAY_TRANSPARENT;
                state.rng_offset += PRNG_BOUNCE_NUM;
                ray_advance_vol_bound(&ray, vc.P, vc.ng, vc.object, hit.tri, hit.inst, ray.cone_w + ray.cone_a * hit.t);
                depth -= 1u;
                continue;
            }
        }
        @if(!n2_subsurface) let width = ray.cone_w + ray.cone_a * hit.t;
        @if(n2_subsurface) let width = select(ray.cone_w + ray.cone_a * hit.t, sss_exit_width, sss_on_exit);
        // 北冥：材质求值分三步（shader.wgsl）：几何量、材质输入值、闭包。主循环碰材质只经 shader.wgsl 的这三步与
        // closure.wgsl 的 surface_shader_* 一组函数；读 legacy 的几处是登记过的例外（closure.wgsl「上游顶替」一节）。
        var sd = ShadingPoint();
        shader_setup_from_hit(&sd, ray.P, ray.D, hit);
        let inputs = shader_eval_inputs(&sd, ray.P, ray.D, hit, width);
        @if(!n2_subsurface && !n2_closures) shader_setup_closures(&sd, inputs);
        @if(!n2_subsurface && n2_closures) {
            if (has(F_CLOSURE_GRAPH) && ((inputs.flags & MATERIAL_FLAG_CLASS_MASK) >> MATERIAL_FLAG_CLASS_SHIFT) == MATERIAL_CLASS_CLOSURE_GRAPH) {
                shader_setup_closures_graph(&sd, hit, width, inputs.flags);
            } else {
                shader_setup_closures(&sd, inputs);
            }
        }
        @if(n2_subsurface) {
            if (sss_on_exit) {
                var exit_N = sd.N;
                if (!all(inputs.N == sd.N)) {
                    exit_N = maybe_ensure_valid_specular_reflection(sd.Ng, sd.wi, inputs.N);
                }
                sd.emission = vec3<f32>(0.0);
                sd.num_closure = 1u;
                var exit_bsdf = Closure();
                exit_bsdf.kind = CLOSURE_BSDF_DIFFUSE;
                exit_bsdf.weight = vec3<f32>(1.0);
                exit_bsdf.sample_weight = 1.0;
                exit_bsdf.N = exit_N;
                closure_store(&sd, 0u, exit_bsdf);
                sd.legacy.surface.n = exit_N;
            } else if (has(F_CLOSURE_GRAPH) && ((inputs.flags & MATERIAL_FLAG_CLASS_MASK) >> MATERIAL_FLAG_CLASS_SHIFT) == MATERIAL_CLASS_CLOSURE_GRAPH) {
                shader_setup_closures_graph(&sd, hit, width, inputs.flags);
            } else {
                shader_setup_closures(&sd, inputs);
            }
        }
        if (depth == 0u && !skip_seg) {
            @if(aux && !n2_vol_homo && !n2_closures) state.first_hit_object = sd.object;
            @if(aux && (n2_vol_homo || n2_closures)) if (state.first_hit_object == OBJECT_NONE) { state.first_hit_object = sd.object; }
            first_t = hit.t;
            if (has(F_LISTS)) { lt_list_start(sd.P + mv.xyz); }
            // （降噪用的反照率：只发光的面取归一化的发光色，别的照 Cycles 取漫反射类闭包的反照率之和（closure.wgsl 的
            // surface_shader_denoising_albedo）；法线照 Cycles 取各闭包法线按反照率的加权平均（surface_shader_denoising_normal）。）
            @if(!n2_closures) albedo = select(surface_shader_denoising_albedo(sd), sd.emission / max(max(sd.emission.r, max(sd.emission.g, sd.emission.b)), 1e-6), sd.num_closure == 0u);
            @if(!n2_closures) normal = surface_shader_denoising_normal(sd, inputs.N);
            @if(n2_closures) {
                if (has(F_CLOSURE_GRAPH)) {
                    if ((state.flag & PATH_RAY_TERMINATE_ON_NEXT_SURFACE) == 0u) {
                        let hit_albedo = select(surface_shader_denoising_albedo_p(&sd), sd.emission / max(max(sd.emission.r, max(sd.emission.g, sd.emission.b)), 1e-6), sd.num_closure == 0u && any(sd.emission > vec3<f32>(0.0)));
                        albedo += state.throughput * hit_albedo;
                        let hit_n = surface_shader_denoising_normal_p(&sd, inputs.N);
                        if (all(normal == vec3<f32>(0.0)) && any(hit_n != vec3<f32>(0.0))) { normal = hit_n; }
                    }
                } else {
                    albedo = select(surface_shader_denoising_albedo_p(&sd), sd.emission / max(max(sd.emission.r, max(sd.emission.g, sd.emission.b)), 1e-6), sd.num_closure == 0u);
                    normal = surface_shader_denoising_normal_p(&sd, inputs.N);
                }
            }
            // 北冥：光路通道的三类表面颜色（Cycles 的 surface_shader_diffuse、_glossy、_transmission 乘通量）
            @if(light_passes && !n2_closures) film_lp_colors(state.throughput * surface_shader_diffuse(sd), state.throughput * surface_shader_glossy(sd), state.throughput * surface_shader_transmission(sd));
            @if(light_passes && n2_closures) if (!has(F_CLOSURE_GRAPH) || (state.flag & PATH_RAY_TERMINATE_ON_NEXT_SURFACE) == 0u) { film_lp_colors(state.throughput * surface_shader_diffuse_p(&sd), state.throughput * surface_shader_glossy_p(&sd), state.throughput * surface_shader_transmission_p(&sd)); }
        }
        // 北冥：卡通的外观脸（shader.wgsl 的 toon_camera_face）。降噪特征与光路通道的三类表面颜色在上面已经照代理脸取了
        @if(toon_closure) let toon_face = toon_camera_face(&sd, inputs.flags, inputs.N);
        @if(toon_closure) if (toon_gather) { sd.emission = vec3<f32>(0.0); }
        // Emission (one-sided for rect light cards)
        @if(!n2_closures) let le = surface_shader_emission(sd);
        @if(n2_closures) let le = surface_shader_emission_p(&sd);
        if (any(le > vec3<f32>(0.0))) {
            var wgt = 1.0;
            // Behind glass an emitter counts in full: shadow rays toward emitters stop at glass (emitter_tr).
            if (depth > 0u && (state.flag & PATH_RAY_MIS_SKIP) == 0u && !state.legacy.behind_glass) {
                @if(!n2_closures && !n2_vol_homo) wgt = emit_mis(hit, ray.D, state.mis_ray_pdf);
                @if(n2_closures || n2_vol_homo) {
                    var h_mis = hit;
                    if ((state.flag & PATH_RAY_TRANSPARENT) != 0u) {
                        h_mis.t = hit.t + max(dot(ray.P - state.mis_origin_P, ray.D), 0.0);
                    }
                    wgt = emit_mis(h_mis, ray.D, state.mis_ray_pdf);
                }
            }
            var c = state.throughput * le * wgt;
            if (depth > 1u && !state.legacy.straight) {
                let lum = luminance(c);
                if (lum > clamp_v) { c *= clamp_v / lum; }
            }
            @if(sample_clamp) c = film_clamp_contribution(c, i32(depth) - 1);
            if (depth == 0u) { e0 += c; }
            film_add_light(c, depth, LIGHTGROUP_NONE);
            @if(light_passes) film_lp_forward(c, false);
        }
        // （没有闭包的面只发光、不散射：上游的发光卡片与独立自发光材质。）
        if (sd.num_closure == 0u) { break; }
        // 对齐 Cycles shade_surface.h:827：透明弹射触顶后仅保留上一句的自发光贡献，立即终止后续直接光与弹射
        @if(n2_closures) if ((state.flag & PATH_RAY_TERMINATE_ON_NEXT_SURFACE) != 0u) { break; }
        // 北冥：保存上一真实散射点的光树法线，透明续行前恢复（防 last_direct 或常规弹射里的 direct_light_p 覆写后失配 emit_mis）
        @if(n2_closures) let prev_mis_n = state.legacy.mis_n;
        // 某一类散射数到了上限（path_state_next）：照 Cycles 这个顶点闭包不参与（surface_shader.h:1262-1266 的 max_closures 取 0；
        // 这里闭包已经建了，不用）、不做直接光，只收上面已经加的、射线路上打到的灯，在所有编译开关的变体里都一样
        if ((state.flag & PATH_RAY_TERMINATE_AFTER_TRANSPARENT) != 0u) {
            @if(n2_closures) if (try_continue_transparent(&ray, &sd, width, prev_mis_n)) { depth -= 1u; continue; }
            break;
        }
        @if(!last_direct && !last_sun) if (depth == P.counts.z) {
            @if(n2_closures) if (try_continue_transparent(&ray, &sd, width, prev_mis_n)) { depth -= 1u; continue; }
            break;
        }
        @if(last_sun && !last_direct) if (depth == P.counts.z) {
            // gpu.rs `KernelSwitches::last_sun`: the last vertex's light from the directional lights alone.
            if (depth > 0u) {
                surface_shader_prepare_closures(&sd);
                @if(!n2_closures) var dz = state.throughput * sun_light(sd);
                @if(n2_closures) var dz = state.throughput * sun_light_p(&sd);
                let lum = luminance(dz);
                if (lum > clamp_v && !state.legacy.straight) { dz *= clamp_v / lum; }
                @if(sample_clamp) dz = film_clamp_contribution(dz, i32(depth));
                film_add_light(dz, depth, LIGHTGROUP_NONE);
                @if(light_passes) film_lp_shadow(dz, vec3<f32>(0.0), vec3<f32>(0.0));
            }
            @if(n2_closures) if (try_continue_transparent(&ray, &sd, width, prev_mis_n)) { depth -= 1u; continue; }
            break;
        }
        @if(last_direct) if (depth == P.counts.z) {
            // gpu.rs `KernelSwitches::last_direct`: the last vertex's direct light.
            if (depth > 0u) {
                surface_shader_prepare_closures(&sd);
                @if(!n2_closures) var dz = state.throughput * direct_light(sd);
                @if(n2_closures) var dz = state.throughput * direct_light_p(&sd);
                let lum = luminance(dz);
                if (lum > clamp_v && !state.legacy.straight) { dz *= clamp_v / lum; }
                @if(sample_clamp) dz = film_clamp_contribution(dz, i32(depth));
                film_add_light(dz, depth, LIGHTGROUP_NONE);
                @if(light_passes) film_lp_shadow(dz, vec3<f32>(0.0), vec3<f32>(0.0));
            }
            @if(n2_closures) if (try_continue_transparent(&ray, &sd, width, prev_mis_n)) { depth -= 1u; continue; }
            break;
        }
        surface_shader_prepare_closures(&sd);
        @if(!n2_closures) var dl = state.throughput * direct_light(sd);
        @if(n2_closures) var dl = state.throughput * direct_light_p(&sd);
        // 北冥：光路通道：夹取之前的值，按它求光泽的份额（夹取是整个值乘一个数，份额不变）
        @if(light_passes) let dl_raw = dl;
        if (depth > 0u && !state.legacy.straight) {
            let lum = luminance(dl);
            if (lum > clamp_v) { dl *= clamp_v / lum; }
        }
        @if(sample_clamp) dl = film_clamp_contribution(dl, i32(depth));
        film_add_light(dl, depth, LIGHTGROUP_NONE);
        // （direct_light 的返回值不分漫反射、光泽：光泽那一份另记在 film_lp.nee_glossy，其余算漫反射）
        @if(light_passes) {
            let gw = film_lp_share(state.throughput * film_lp.nee_glossy, dl_raw);
            film_lp_shadow(dl, vec3<f32>(1.0) - gw, gw);
        }
        // 北冥：选一个闭包，在它上面采样方向。三个随机数照 Cycles 编号（PRNG_SURFACE_BSDF）：前两个定方向，第三个选闭包
        // 并复用。上游顶替自己从上游的随机数里取（rng_legacy(D_BSDF)），不用这三个。
        let rand_bsdf = path_rng_3D(PRNG_SURFACE_BSDF);
        @if(!n2_closures) let pick = surface_shader_bsdf_bssrdf_pick(sd, rand_bsdf);
        @if(n2_closures) let pick = surface_shader_bsdf_bssrdf_pick_p(&sd, rand_bsdf);
        @if(n2_subsurface) if (has(F_SUBSURFACE) && closure_is_bssrdf_at_p(&sd, pick.closure)) {
            if (depth == 0u) {
                spec0 = state.throughput * state.legacy.dl_spec;
                k_spec = vec3<f32>(0.0);
                rad0 = film_sample.L;
                split = true;
            }
            var sss_exit_P = vec3<f32>(0.0);
            var sss_exit_D = vec3<f32>(0.0, 1.0, 0.0);
            if (!subsurface_trace_exit(&sd, pick.closure, &sss_exit_hit, &sss_exit_P, &sss_exit_D)) { break; }
            @if(n2_vol_homo) if (has(F_VOL_HOMO)) {
                state.volume_stack = volume_stack_update_for_subsurface(state.volume_stack, sd.P, sss_exit_P, sd.object);
            }
            sss_exit = true;
            sss_exit_width = width;
            if (!has(F_TEX) && !has(F_FUNC)) {
                // Cycles kernel/integrator/subsurface.h:90-91 resets dD on entry for every filter width.
                ray.cone_w = width;
                ray.cone_a = 0.0;
            }
            ray.P = sss_exit_P + sss_exit_D * sss_exit_hit.t;
            ray.D = -sss_exit_D;
            depth -= 1u;
            continue;
        }
        var bs: BsdfSample;
        var bs_avg_r2 = 0.0;
        if (!has(F_TEX) && !has(F_FUNC) && P.integrator.filter_glossy > 0.0) {
            @if(!n2_closures) { bs = surface_shader_bsdf_sample_closure_r2(sd, pick.closure, pick.rand, &bs_avg_r2); }
            @if(n2_closures) { bs = surface_shader_bsdf_sample_closure_p_r2(&sd, pick.closure, pick.rand, &bs_avg_r2); }
        } else {
            @if(!n2_closures) { bs = surface_shader_bsdf_sample_closure(sd, pick.closure, pick.rand); }
            @if(n2_closures) { bs = surface_shader_bsdf_sample_closure_p(&sd, pick.closure, pick.rand); }
        }
        // （卡通外观脸接间接光的那一个闭包照漫反射采样：高光份额是 0，相机命中处拆漫反射、高光两层时接到的光归漫反射）
        @if(toon_closure) if (toon_face) { state.legacy.split_frac = vec3<f32>(0.0); }
        let l = bs.wo;
        // （穿过光滑玻璃：上游顶替的奇异的透射一瓣。没有概率密度，不做多重重要性采样，后面的东西算全份。移植的闭包的奇异
        // 一瓣（粗糙度 0 的镜面反射或 Cycles 玻璃奇异透射）不算在这里：它照 Cycles 带着乘了 1e6 的概率密度走下面普通的一支，并置 PATH_RAY_MIS_SKIP。）
        @if(!n2_closures) let through = (bs.label & (LABEL_SINGULAR | LABEL_TRANSMIT)) == (LABEL_SINGULAR | LABEL_TRANSMIT);
        @if(n2_closures) let through = (sd.closure[0].kind == CLOSURE_LEGACY) && ((bs.label & (LABEL_SINGULAR | LABEL_TRANSMIT)) == (LABEL_SINGULAR | LABEL_TRANSMIT));
        // （采到的是光泽或奇异的一瓣，不是漫反射：上游的 state.legacy.sampled_spec || state.legacy.sampled_trans。）
        let glossy = (bs.label & (LABEL_GLOSSY | LABEL_SINGULAR)) != 0;
        let pdf = bs.pdf;
        let wgt = bs.weight;
        @if(n2_closures) if ((bs.label & LABEL_TRANSPARENT) != 0) {
            if (pdf <= 0.0 || all(wgt <= vec3<f32>(0.0))) { break; }
            state.throughput *= wgt;
            state.transparent_bounce += 1u;
            if (state.transparent_bounce >= P.integrator.transparent_max_bounce) {
                state.flag |= PATH_RAY_TERMINATE_ON_NEXT_SURFACE;
            }
            state.legacy.mis_n = prev_mis_n;
            state.flag |= PATH_RAY_TRANSPARENT;
            state.rng_offset += PRNG_BOUNCE_NUM;
            @if(n2_vol_homo) if (has(F_VOL_HOMO)) {
                state.volume_stack = volume_stack_update_on_surface(state.volume_stack, sd.object, sd.prim, sd.inst, sd.flag);
            }
            ray_advance_transparent(&ray, &sd, l, width);
            depth -= 1u;
            continue;
        }
        @if(!n2_subsurface) if (depth == 0u) {
            spec0 = state.throughput * state.legacy.dl_spec;
            k_spec = state.legacy.split_frac;
            rad0 = film_sample.L;
            split = true;
        }
        @if(n2_subsurface) if (depth == 0u && !sss_on_exit) {
            spec0 = state.throughput * state.legacy.dl_spec;
            k_spec = state.legacy.split_frac;
            rad0 = film_sample.L;
            split = true;
        }
        if ((!through && pdf <= 0.0) || all(wgt <= vec3<f32>(0.0))) { break; }
        // 北冥：光路通道：第一次散射在表面，份额照 Cycles 取这次采样的求值（漫反射、光泽各占和的多少）。
        // 不读 bs.eval，让 surface_shader_bsdf_sample_closure 在带与不带 light_passes 两种变体里保留完全相同的死代码消除与乘加融合，
        // 保证各家显卡上颜色层逐位相同；多闭包散射仅在 depth == 0u 独立复算份额：非奇异选中瓣经 lp_picked_closure_eval、
        // 奇异选中瓣经 lp_picked_singular_eval（均照采样路径以 is_eval = false 乘凹凸阴影项），其余闭包经
        // surface_shader_bsdf_eval_mis 合并，全零时回退采样标签。
        // 上游顶替的闭包没有分开的求值：透射的一瓣（标签带 LABEL_TRANSMIT）全算透射，别的照上游的高光份额 split_frac 分光泽，其余算漫反射
        @if(light_passes) if (depth == 0u) {
            if (sd.closure[0].kind != CLOSURE_LEGACY) {
                let d_fb = select(vec3<f32>(0.0), vec3<f32>(1.0), (bs.label & LABEL_DIFFUSE) != 0);
                let g_fb = select(vec3<f32>(0.0), vec3<f32>(1.0), (bs.label & (LABEL_DIFFUSE | LABEL_TRANSMIT)) == 0);
                if (sd.num_closure > 1u) {
                    var lp_c: Closure;
                    @if(!n2_closures) {
                        switch (pick.closure) {
                            case 0u: { lp_c = sd.closure[0]; }
                            case 1u: { lp_c = sd.closure[1]; }
                            case 2u: { lp_c = sd.closure[2]; }
                            default: { lp_c = sd.closure[3]; }
                        }
                    }
                    @if(n2_closures) {
                        switch (pick.closure) {
                            case 0u: { lp_c = sd.closure[0]; }
                            case 1u: { lp_c = sd.closure[1]; }
                            case 2u: { lp_c = sd.closure[2]; }
                            case 3u: { lp_c = sd.closure[3]; }
                            case 4u: { lp_c = sd.closure[4]; }
                            default: { lp_c = sd.closure[5]; }
                        }
                    }
                    var lp_e = BsdfEval();
                    var picked: vec3<f32>;
                    @if(!n2_closures) {
                        if ((bs.label & LABEL_SINGULAR) != 0) {
                            picked = lp_picked_singular_eval(lp_c, sd.N, sd.Ng, sd.wi, pick.rand);
                        } else {
                            picked = lp_picked_closure_eval(lp_c, sd.N, sd.wi, l, bs.label);
                        }
                        if (any(picked > vec3<f32>(0.0))) {
                            bsdf_eval_accum(&lp_e, lp_c.kind, picked);
                        }
                        _ = surface_shader_bsdf_eval_mis(sd, l, pick.closure, &lp_e, 0.0, 0.0);
                        if (all(lp_e.sum <= vec3<f32>(0.0))) {
                            film_lp_scatter(LIGHT_PATH_SURFACE, d_fb, g_fb);
                        } else {
                            let nz = lp_e.sum > vec3<f32>(0.0);
                            let safe_sum = select(vec3<f32>(1.0), lp_e.sum, nz);
                            film_lp_scatter(LIGHT_PATH_SURFACE, select(d_fb, lp_e.diffuse / safe_sum, nz), select(g_fb, lp_e.glossy / safe_sum, nz));
                        }
                    }
                    @if(n2_closures) {
                        if ((bs.label & (LABEL_SINGULAR | LABEL_TRANSPARENT)) != 0) {
                            picked = lp_picked_singular_eval(lp_c, sd.N, sd.Ng, sd.wi, pick.rand);
                        } else {
                            picked = lp_picked_closure_eval(lp_c, sd.N, sd.wi, l, bs.label);
                        }
                        if (any(picked > vec3<f32>(0.0))) {
                            bsdf_eval_accum_c(&lp_e, lp_c, l, picked);
                        }
                        _ = surface_shader_bsdf_eval_mis_p(&sd, l, pick.closure, &lp_e, 0.0, 0.0);
                        if (all(lp_e.sum <= vec3<f32>(0.0))) {
                            film_lp_scatter(LIGHT_PATH_SURFACE, d_fb, g_fb);
                        } else {
                            let nz = lp_e.sum > vec3<f32>(0.0);
                            let safe_sum = select(vec3<f32>(1.0), lp_e.sum, nz);
                            let dw_s = select(select(d_fb, lp_e.diffuse / safe_sum, nz), vec3<f32>(1.0), (lp_e.diffuse == lp_e.sum) & nz);
                            let gw_s = select(select(g_fb, lp_e.glossy / safe_sum, nz), vec3<f32>(1.0) - dw_s, (lp_e.diffuse + lp_e.glossy == lp_e.sum) & nz);
                            film_lp_scatter(LIGHT_PATH_SURFACE, dw_s, gw_s);
                        }
                    }
                } else {
                    film_lp_scatter(LIGHT_PATH_SURFACE, d_fb, g_fb);
                }
            } else if ((bs.label & LABEL_TRANSMIT) != 0) {
                film_lp_scatter(LIGHT_PATH_SURFACE, vec3<f32>(0.0), vec3<f32>(0.0));
            } else {
                film_lp_scatter(LIGHT_PATH_SURFACE, vec3<f32>(1.0) - state.legacy.split_frac, state.legacy.split_frac);
            }
        }
        state.throughput *= wgt;
        if (through && dot(l, sd.Ng) < 0.0) {
            state.legacy.behind_glass = true;
            state.legacy.bent = !state.legacy.bent;
        } else if (through) {
            // (A refracted direction the geometric normal keeps on this side: a specular vertex.)
            state.mis_ray_pdf = 0.0;
            state.flag |= PATH_RAY_MIS_SKIP;
            state.legacy.behind_glass = false;
            state.legacy.bent = false;
        } else {
            state.mis_ray_pdf = pdf;
            // （有概率密度的弹射才记最小值：穿过光滑玻璃的那一瓣没有密度，上面两支不记。）
            state.min_ray_pdf = min(pdf, state.min_ray_pdf);
            // （奇异的一瓣照 Cycles 的 path_state_next（integrator/path_state.h:217-223）置 PATH_RAY_MIS_SKIP：这个着色点上
            // 光源一侧对它求值为 0，下一次打到灯、天空、太阳盘、矩形纯光都取权重 1。别的弹射清掉它。）
            if ((bs.label & LABEL_SINGULAR) != 0) {
                state.flag |= PATH_RAY_MIS_SKIP;
            } else {
                state.flag &= ~PATH_RAY_MIS_SKIP;
            }
            state.legacy.behind_glass = false;
            state.legacy.bent = false;
        }
        state.legacy.straight = state.legacy.straight && through;
        state.mis_ray_object = sd.object;
        path_state_next(bs.label);
        @if(n2_closures || n2_vol_homo) state.flag &= ~PATH_RAY_TRANSPARENT;
        state.legacy.bm_surf = !through;
        // （这里是一次真的散射：之前在接间接光的，从这里起找到的光都是间接的；外观脸采出方向时开始接，材质采样的射线打到矩形纯光
        // 也不收，见 toon_gather）
        @if(toon_closure) toon_gather = toon_face;
        @if(toon_closure) if (toon_face) { state.legacy.bm_surf = false; }
        ray.cone_w = width;
        if (!has(F_TEX) && !has(F_FUNC) && sd.closure[0].kind != CLOSURE_LEGACY) {
            ray.cone_a = ray_bounce_widen_dD(ray.cone_a, bs_avg_r2, P.integrator.filter_glossy);
        } else {
            ray.cone_a += 2.0 * bs.sampled_roughness.x * bs.sampled_roughness.x;
        }
        state.legacy.mirror_path = (depth == 0u || state.legacy.mirror_path) && bs.sampled_roughness.x < MIRROR_ROUGHNESS && glossy;
        state.continuation_probability = 1.0;
        if (depth >= P.counts.w) {
            state.continuation_probability = min(max(state.throughput.x, max(state.throughput.y, state.throughput.z)), 0.95);
            if (state.continuation_probability <= 0.0 || path_rng_1D(PRNG_TERMINATE) > state.continuation_probability) { break; }
            state.throughput /= state.continuation_probability;
        }
        @if(n2_vol_homo) if (has(F_VOL_HOMO) && (bs.label & LABEL_TRANSMIT) != 0 && dot(l, sd.Ng) < 0.0) {
            state.volume_stack = volume_stack_update_on_surface(state.volume_stack, sd.object, sd.prim, sd.inst, sd.flag);
        }
        state.mis_origin_P = sd.P;
        ray.P = surface_ray_P(sd.P, sd.Ng, l, sd.prim, sd.inst);
        ray.D = l;
        let on_tri = !(has(F_PROC) && (sd.prim & PROC_BIT) != 0u);
        ray.self_object = select(OBJECT_NONE, sd.object, on_tri);
        ray.self_prim = select(OBJECT_NONE, sd.prim, on_tri);
        ray.self_inst = select(NO_INST, sd.inst, on_tri);
    }

    if (non_finite(vec3<f32>(first_t))) { first_t = 0.0; }
    // 北冥：样本结束，其余通道在 film.wgsl 的 film_write_sample 里写（颜色已经由各处的 film_add_light 加进 film_sample.L）
    film_sample.albedo = albedo;
    film_sample.normal = normal;
    film_sample.legacy.split = split;
    film_sample.legacy.e0 = e0;
    film_sample.legacy.spec0 = spec0;
    film_sample.legacy.rad0 = rad0;
    film_sample.legacy.k_spec = k_spec;
    film_write_sample(film_sample);
}
