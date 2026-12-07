// 源自 ThreeRT（github.com/meshy-dev/ThreeRT）固定提交 c946cc96bdb08979224e851a7fc67a066b1b456b 的 renderer/shaders/pathtrace.wgsl（北冥按阶段分出的一段：闭包），MIT 许可，版权人 Meshy LLC（2026）。这个文件北冥有没有改过、改了什么，见 ../PROVENANCE.md，许可全文见 ../LICENSE-upstream.txt。
// SPDX-FileCopyrightText: 2026 Meshy LLC
// SPDX-FileCopyrightText: 2011-2022 Blender Foundation
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
// SPDX-License-Identifier: MIT AND Apache-2.0
// 多方许可。上游的与北冥新写的部分是 MIT。照 Cycles（Blender v5.2.3，路径相对 intern/cycles/）取的部分是 Apache-2.0
// （许可全文见仓库根的 LICENSES/Apache-2.0.txt）：
//   采样标签 LABEL_TRANSMIT、LABEL_DIFFUSE 的名字与数值：kernel/types.h（ClosureLabel）
//   surface_shader_* 这一组函数的名字与分工：kernel/integrator/surface_shader.h
//   bsdf_eval、bsdf_sample 按闭包种类分发、两处入口与出口乘凹凸阴影项（bump_shadowing_term 的调用处）、bsdf_albedo 乘估出来的反照率：
//   kernel/closure/bsdf.h
//   多个闭包之间按 sample_weight 选一个、求值求和、概率密度按 sample_weight 加权（surface_shader_bsdf_bssrdf_pick、
//   _surface_shader_bsdf_eval_mis、surface_shader_bsdf_sample_closure）与滤光泽：kernel/integrator/surface_shader.h
//   求值的漫反射与光泽两份分开累加（bsdf_eval_init、bsdf_eval_accum）：kernel/film/light_passes.h
//   降噪反照率取哪些闭包：kernel/film/denoising_passes.h film_write_denoising_features_surface
//   闭包的分配与取样权重（closure_sample_weight）：kernel/closure/alloc.h
// ------------------------------------------------------------------------------------------------
// 北冥：积分器碰材质只经下面这一组函数（名字照 Cycles 的 integrator/surface_shader.h；着色点与闭包的结构、
// 材质求值的三步在 shader.wgsl）。它们是分发函数：按闭包种类取出字段，再调标量签名的闭包函数。
// 一个着色点至多三个移植的闭包（原理化 BSDF 的金属、电介质高光、漫反射，见 shader.wgsl 的 shader_setup_closures），
// 或者一个上游顶替的闭包；两种不混。移植的闭包函数在 ../../shaders/microfacet.wgsl。

// 求值的结果。Cycles 把漫反射与光泽分开累加；上游顶替不分，只填 sum（它的高光占比另走上游的私有量 state.legacy.split_frac）。
struct BsdfEval {
    diffuse: vec3<f32>,             // 漫反射闭包的部分（已含余弦）。光路通道读（分漫反射与光泽，film.wgsl）
    glossy: vec3<f32>,              // 光泽闭包的部分。光路通道读，另拿来算上游的高光份额
    sum: vec3<f32>,                 // 全部闭包之和（已含余弦）。已落地（直接光读它，采样读它算权重）
    pdf: f32,                       // 立体角概率密度：各闭包的密度按 sample_weight 加权平均。已落地（灯一侧的多重重要性采样读它）
};

// 采样的结果。积分器把路径的通量乘上 weight。奇异（delta）的一瓣只有 weight 有意义：label 带 LABEL_SINGULAR，
// pdf 为 0，不做多重重要性采样。
struct BsdfSample {
    wo: vec3<f32>,                  // 采样到的方向；全 0 表示没采到
    eval: BsdfEval,                 // 这个方向上的求值。上游顶替不填（它的求值直接算进了 weight）。已写未读
    pdf: f32,                       // 这个方向的概率密度；奇异的一瓣为 0
    label: i32,                     // 采样标签（LABEL_*，位照 Cycles）
    sampled_roughness: vec2<f32>,   // 采样到的那个闭包的粗糙度（两个方向）
    eta: f32,                       // 折射率比。移植的闭包只有反射，恒为 1。已写未读
    weight: vec3<f32>,              // 通量的权重：eval.sum / pdf（奇异的一瓣直接给出）
};

// 选闭包的结果：选中的下标，与第三维重新拉伸回 0 到 1 之后的随机数（留给选中的闭包复用）
struct BsdfPick { closure: u32, rand: vec3<f32> };

// 采样标签（LABEL_TRANSMIT、LABEL_TRANSPARENT 等）已在 ../../shaders/util.wgsl 定义，数值照 Cycles

// 闭包填好之后、算直接光与采样之前的事后处理。
// 上游顶替：上游的 Lobes（依赖视线的分层权重）在这里算，位置与上游原来一样（发光算完、确定要往下走之后）。
// 试过提前到填闭包那一步：苹果显卡上编译出来的运算次序会变，像素末位不同。所以只发光的面、到了弹射上限的面没有 Lobes。
// 移植的闭包的着色点上也照算：上游的灯光函数还读它的 two_sided 与上游的着色法线（见 closure.wgsl「上游顶替」一节）。
// 滤光泽照 Cycles 的 integrator/surface_shader.h surface_shader_prepare_closures 里 filter_glossy 那一段：按路径上最小的
// 采样概率密度把各个微表面闭包的 alpha 调大（closure/bsdf.h bsdf_blur → bsdf_microfacet_blur）。全局参数里存的就是
// 内核里的量 1 / blur_glossy（照 scene/integrator.cpp:269），0 表示关（与 Cycles 关着时存 FLT_MAX 不同：全局参数各处零初始化，
// 0 必须等于关）；关着时什么都不做。上游顶替的闭包不模糊。
// 「过滤闭包」（filter_closures）与 SD_BSDF_HAS_EVAL 标志这里没有，不移。
fn surface_shader_prepare_closures(sd: ptr<function, ShadingPoint>) {
    (*sd).legacy.lobes = lobes((*sd).legacy.surface, max(dot((*sd).legacy.surface.n, (*sd).wi), 1e-4));
    if (P.integrator.filter_glossy > 0.0) {
        let blur_roughness = filter_glossy_roughness(P.integrator.filter_glossy, state.min_ray_pdf);
        // （下标写成常数，理由同 shader.wgsl 的 closure_store）
        (*sd).closure[0] = bsdf_blur(&(*sd), 0u, blur_roughness);
        (*sd).closure[1] = bsdf_blur(&(*sd), 1u, blur_roughness);
        (*sd).closure[2] = bsdf_blur(&(*sd), 2u, blur_roughness);
        (*sd).closure[3] = bsdf_blur(&(*sd), 3u, blur_roughness);
        @if(n2_closures) {
            (*sd).closure[4] = bsdf_blur(&(*sd), 4u, blur_roughness);
            (*sd).closure[5] = bsdf_blur(&(*sd), 5u, blur_roughness);
        }
    }
}

// 第 k 个闭包模糊之后的样子：照 Cycles 的 closure/bsdf.h bsdf_blur，微表面闭包的 alpha 与模糊粗糙度取大，别的不动。
// k 不小于闭包个数时原样返回。取第 k 个用 switch 写成常数下标（理由见 surface_shader_bsdf_sample_closure）
fn bsdf_blur(sd: ptr<function, ShadingPoint>, k: u32, roughness: f32) -> Closure {
    var c: Closure;
    @if(!n2_closures) {
        switch (k) {
            case 0u: { c = (*sd).closure[0]; }
            case 1u: { c = (*sd).closure[1]; }
            case 2u: { c = (*sd).closure[2]; }
            default: { c = (*sd).closure[3]; }
        }
    }
    @if(n2_closures) {
        switch (k) {
            case 0u: { c = (*sd).closure[0]; }
            case 1u: { c = (*sd).closure[1]; }
            case 2u: { c = (*sd).closure[2]; }
            case 3u: { c = (*sd).closure[3]; }
            case 4u: { c = (*sd).closure[4]; }
            default: { c = (*sd).closure[5]; }
        }
    }
    @if(!n2_closures) let is_mf = c.kind == CLOSURE_BSDF_MICROFACET_GGX;
    @if(n2_closures) let is_mf = c.kind == CLOSURE_BSDF_MICROFACET_GGX
        || c.kind == CLOSURE_BSDF_MICROFACET_GGX_GLASS || c.kind == CLOSURE_BSDF_MICROFACET_GGX_REFRACTION || c.kind == CLOSURE_BSDF_THIN_GLASS_TRANSMISSION;
    if (k < (*sd).num_closure && is_mf) {
        let a = bsdf_microfacet_blur(c.alpha_x, c.alpha_y, roughness);
        c.alpha_x = a.x;
        c.alpha_y = a.y;
    }
    return c;
}

// 一个闭包的取样权重：照 Cycles 的 closure/alloc.h closure_sample_weight（不是体积着色器）。负的权重分量按 0 算，
// 取样权重是权重的平均；小于 CLOSURE_WEIGHT_CUTOFF（1e-5，kernel/svm/types.h）时为 0，Cycles 就不分配这个闭包
fn closure_sample_weight(weight: vec3<f32>) -> f32 {
    let sample_weight = abs(average(max(weight, vec3<f32>(0.0))));
    return select(0.0, sample_weight, sample_weight >= 1e-5);
}

// 一个闭包在方向 `wo` 上的求值（已含余弦，没乘闭包的 weight）与立体角概率密度；`wi` 是着色点指向来路的方向。
// 照 Cycles 的 closure/bsdf.h `bsdf_eval`：按种类取出闭包的字段，调移植的标量函数。上游顶替不走这里（它不是一个能
// 单独求值的闭包），没接的种类返回 0。
// 参数收一个闭包，不收整个着色点：试过收整个着色点（一千多字节，按值再往下传一层），苹果显卡上过程几何的阴影场景
// 会随机丢样本，每次跑丢的还不一样；换成只传闭包就好了。原因没有查实，推测与按值传大结构的层数有关。
struct ClosureEval { eval: vec3<f32>, pdf: f32 };

fn bsdf_eval(c: Closure, wi: vec3<f32>, wo: vec3<f32>) -> ClosureEval {
    var r = ClosureEval();
    @if(!n2_closures) {
        if (c.kind == CLOSURE_BSDF_MICROFACET_GGX) {
            var e: MicrofacetEval;
            if (has(F_ANISOTROPIC)) {
                if (c.fresnel_type == FRESNEL_GENERALIZED_SCHLICK) {
                    e = bsdf_microfacet_ggx_eval_generalized_schlick_aniso(c.N, c.T, wi, wo, c.alpha_x, c.alpha_y, c.ior, c.f0, c.f90_or_b, c.exponent, c.reflection_tint, c.transmission_tint, c.energy_scale);
                } else {
                    e = bsdf_microfacet_ggx_eval_aniso(c.N, c.T, wi, wo, c.alpha_x, c.alpha_y, c.f0, c.f90_or_b, c.energy_scale);
                }
            } else {
                if (c.fresnel_type == FRESNEL_GENERALIZED_SCHLICK) {
                    e = bsdf_microfacet_ggx_eval_generalized_schlick(c.N, wi, wo, c.alpha_x, c.ior, c.f0, c.f90_or_b, c.exponent, c.reflection_tint, c.transmission_tint, c.energy_scale);
                } else {
                    e = bsdf_microfacet_ggx_eval(c.N, wi, wo, c.alpha_x, c.f0, c.f90_or_b, c.energy_scale);
                }
            }
            r.eval = e.eval;
            r.pdf = e.pdf;
        } else if (c.kind == CLOSURE_BSDF_DIFFUSE) {
            let e = bsdf_diffuse_eval(c.N, wo);
            r.eval = e.eval;
            r.pdf = e.pdf;
        }
    }
    @if(n2_closures) {
        if (c.kind == CLOSURE_BSDF_MICROFACET_GGX) {
            var e: MicrofacetEval;
            if (c.fresnel_type == FRESNEL_NONE) {
                e = bsdf_microfacet_ggx_eval_constant(c.N, wi, wo, c.alpha_x, c.energy_scale);
            } else if (has(F_ANISOTROPIC)) {
                if (c.fresnel_type == FRESNEL_GENERALIZED_SCHLICK) {
                    e = bsdf_microfacet_ggx_eval_generalized_schlick_aniso(c.N, c.T, wi, wo, c.alpha_x, c.alpha_y, c.ior, c.f0, c.f90_or_b, c.exponent, c.reflection_tint, c.transmission_tint, c.energy_scale);
                } else {
                    e = bsdf_microfacet_ggx_eval_aniso(c.N, c.T, wi, wo, c.alpha_x, c.alpha_y, c.f0, c.f90_or_b, c.energy_scale);
                }
            } else {
                if (c.fresnel_type == FRESNEL_GENERALIZED_SCHLICK) {
                    e = bsdf_microfacet_ggx_eval_generalized_schlick(c.N, wi, wo, c.alpha_x, c.ior, c.f0, c.f90_or_b, c.exponent, c.reflection_tint, c.transmission_tint, c.energy_scale);
                } else {
                    e = bsdf_microfacet_ggx_eval(c.N, wi, wo, c.alpha_x, c.f0, c.f90_or_b, c.energy_scale);
                }
            }
            r.eval = e.eval;
            r.pdf = e.pdf;
        } else if (c.kind == CLOSURE_BSDF_DIFFUSE) {
            let e = bsdf_diffuse_eval(c.N, wo);
            r.eval = e.eval;
            r.pdf = e.pdf;
        } else if (c.kind == CLOSURE_BSDF_MICROFACET_GGX_GLASS) {
            let e = bsdf_microfacet_ggx_eval_glass(c.N, wi, wo, c.alpha_x, c.ior, c.f0, c.f90_or_b, c.exponent, c.reflection_tint, c.transmission_tint, c.energy_scale);
            r.eval = e.eval;
            r.pdf = e.pdf;
        } else if (c.kind == CLOSURE_BSDF_MICROFACET_GGX_REFRACTION) {
            let e = bsdf_microfacet_eval_ggx_refraction(c.N, wi, wo, c.alpha_x, c.ior);
            r.eval = e.eval;
            r.pdf = e.pdf;
        } else if (c.kind == CLOSURE_BSDF_THIN_GLASS_TRANSMISSION) {
            let e = bsdf_thin_glass_transmission_eval(c.N, wi, wo, c.alpha_x, c.energy_scale);
            r.eval = e.eval;
            r.pdf = e.pdf;
        }
        @if(n2_subsurface) if (c.kind == CLOSURE_BSDF_TRANSLUCENT) {
            let e = bsdf_translucent_eval(c.N, wo);
            r.eval = e.eval;
            r.pdf = e.pdf;
        }
    }
    return r;
}

// 一个闭包上采样方向：照 Cycles 的 closure/bsdf.h `bsdf_sample` 按种类分发。几何法线取着色点的（Cycles 只在曲线图元上改用
// 闭包的法线，这里没有曲线）。返回移植函数的 MicrofacetSample：label 为 LABEL_NONE、或 pdf 为 0 表示没采到
fn bsdf_sample(c: Closure, Ng: vec3<f32>, wi: vec3<f32>, rand: vec3<f32>) -> MicrofacetSample {
    if (c.kind == CLOSURE_BSDF_DIFFUSE) { return bsdf_diffuse_sample(c.N, Ng, rand.xy); }
    // 北冥：卡通外观脸接间接光的闭包照漫反射采样（求值在 bsdf_eval 里为 0：外观脸的直接光是分档给的，不再算一遍）
    @if(toon_closure) if (c.kind == CLOSURE_BSDF_TOON) { return bsdf_diffuse_sample(c.N, Ng, rand.xy); }
    @if(n2_closures) {
        if (c.kind == CLOSURE_BSDF_MICROFACET_GGX_GLASS) {
            return bsdf_microfacet_ggx_sample_glass(c.N, Ng, wi, c.alpha_x, c.ior, c.f0, c.f90_or_b, c.exponent, c.reflection_tint, c.transmission_tint, c.energy_scale, rand);
        }
        if (c.kind == CLOSURE_BSDF_MICROFACET_GGX_REFRACTION) {
            return bsdf_microfacet_sample_ggx_refraction(c.N, Ng, wi, c.alpha_x, c.ior, rand.xy);
        }
        if (c.kind == CLOSURE_BSDF_THIN_GLASS_TRANSMISSION) {
            return bsdf_thin_glass_transmission_sample(c.N, Ng, wi, c.alpha_x, c.energy_scale, rand.xy);
        }
        @if(n2_subsurface) if (c.kind == CLOSURE_BSDF_TRANSLUCENT) {
            return bsdf_translucent_sample(c.N, Ng, rand.xy);
        }
        if (c.kind == CLOSURE_BSDF_TRANSPARENT) {
            return MicrofacetSample(LABEL_TRANSMIT | LABEL_TRANSPARENT, vec3<f32>(1e6), -wi, 1e6);
        }
        if (c.kind == CLOSURE_BSDF_MICROFACET_GGX && c.fresnel_type == FRESNEL_NONE) {
            return bsdf_microfacet_ggx_sample_constant(c.N, Ng, wi, c.alpha_x, c.energy_scale, rand.xy);
        }
    }
    if (c.kind == CLOSURE_BSDF_MICROFACET_GGX && c.fresnel_type == FRESNEL_GENERALIZED_SCHLICK) {
        if (has(F_ANISOTROPIC)) {
            return bsdf_microfacet_ggx_sample_generalized_schlick_aniso(c.N, c.T, Ng, wi, c.alpha_x, c.alpha_y, c.ior, c.f0, c.f90_or_b, c.exponent, c.reflection_tint, c.transmission_tint, c.energy_scale, rand.xy);
        }
        return bsdf_microfacet_ggx_sample_generalized_schlick(c.N, Ng, wi, c.alpha_x, c.ior, c.f0, c.f90_or_b, c.exponent, c.reflection_tint, c.transmission_tint, c.energy_scale, rand.xy);
    }
    if (c.kind == CLOSURE_BSDF_MICROFACET_GGX) {
        if (has(F_ANISOTROPIC)) {
            return bsdf_microfacet_ggx_sample_aniso(c.N, c.T, Ng, wi, c.alpha_x, c.alpha_y, c.f0, c.f90_or_b, c.energy_scale, rand.xy);
        }
        return bsdf_microfacet_ggx_sample(c.N, Ng, wi, c.alpha_x, c.f0, c.f90_or_b, c.energy_scale, rand.xy);
    }
    return MicrofacetSample(LABEL_NONE, vec3<f32>(0.0), vec3<f32>(0.0), 0.0);
}

// 求值累加进漫反射或光泽那一份（film/light_passes.h bsdf_eval_accum），sum 照加。
// 保留旧签名供冻结检查兼容；按闭包与出射方向分账（玻璃反射进光泽、玻璃透射/折射/薄壁透射/透明不进漫反射与光泽）由 bsdf_eval_accum_c 完成。
fn bsdf_eval_accum(e: ptr<function, BsdfEval>, kind: u32, value: vec3<f32>) {
    if (kind == CLOSURE_BSDF_DIFFUSE) { (*e).diffuse += value; } else { (*e).glossy += value; }
    (*e).sum += value;
}

@if(n2_closures) fn bsdf_eval_accum_c(e: ptr<function, BsdfEval>, c: Closure, wo: vec3<f32>, value: vec3<f32>) {
    if (c.kind == CLOSURE_BSDF_DIFFUSE || c.kind == CLOSURE_BSDF_TRANSLUCENT) {
        (*e).diffuse += value;
    } else if (c.kind == CLOSURE_BSDF_MICROFACET_GGX) {
        (*e).glossy += value;
    } else if ((has(F_TRANSMISSION) || has(F_CLOSURE_GRAPH)) && c.kind == CLOSURE_BSDF_MICROFACET_GGX_GLASS) {
        if (dot(c.N, wo) > 0.0) { (*e).glossy += value; }
    }
    (*e).sum += value;
}

// 除第 `skip` 个之外的闭包在方向 wo 上的求值累加进 e，返回各闭包按 sample_weight 加权的平均概率密度：照 Cycles 的
// _surface_shader_bsdf_eval_mis（Veach 的单样本模型、平衡启发式）。sum_pdf、sum_sample_weight 是已经算进去的那部分
// （采样一侧把采到的那个闭包先放进去）；skip 取 MAX_CLOSURE 时不跳过。闭包种类里只有移植的三种会走到这里，都是 BSDF。
// 灯的着色标志（按灯排除漫反射、光泽、透射闭包）与光泽的平均粗糙度（射线锥）不移
// 循环按闭包的下标展开成常数：按变量下标读着色点的闭包数组，苹果显卡上整个着色点会被挪到内存里，有 24 盏灯的计时场景
// 稳态慢一倍上下（实测）。次序与 Cycles 的循环相同（第 0 个起）。
fn surface_shader_bsdf_eval_mis(sd: ShadingPoint, wo: vec3<f32>, skip: u32, e: ptr<function, BsdfEval>, sum_pdf_in: f32, sum_sample_weight_in: f32) -> f32 {
    var sum = vec2<f32>(sum_pdf_in, sum_sample_weight_in);
    @if(!n2_closures) {
        if (skip != 0u && 0u < sd.num_closure) { sum += bsdf_eval_mis_bump_one(sd.closure[0], sd.N, sd.wi, wo, e); }
        if (skip != 1u && 1u < sd.num_closure) { sum += bsdf_eval_mis_bump_one(sd.closure[1], sd.N, sd.wi, wo, e); }
        if (skip != 2u && 2u < sd.num_closure) { sum += bsdf_eval_mis_bump_one(sd.closure[2], sd.N, sd.wi, wo, e); }
        if (skip != 3u && 3u < sd.num_closure) { sum += bsdf_eval_mis_bump_one(sd.closure[3], sd.N, sd.wi, wo, e); }
    }
    @if(n2_closures) {
        if (skip != 0u && 0u < sd.num_closure) { sum += bsdf_eval_mis_bump_one_n2(sd.closure[0], sd.N, sd.Ng, sd.wi, wo, e); }
        if (skip != 1u && 1u < sd.num_closure) { sum += bsdf_eval_mis_bump_one_n2(sd.closure[1], sd.N, sd.Ng, sd.wi, wo, e); }
        if (skip != 2u && 2u < sd.num_closure) { sum += bsdf_eval_mis_bump_one_n2(sd.closure[2], sd.N, sd.Ng, sd.wi, wo, e); }
        if (skip != 3u && 3u < sd.num_closure) { sum += bsdf_eval_mis_bump_one_n2(sd.closure[3], sd.N, sd.Ng, sd.wi, wo, e); }
        if (skip != 4u && 4u < sd.num_closure) { sum += bsdf_eval_mis_bump_one_n2(sd.closure[4], sd.N, sd.Ng, sd.wi, wo, e); }
        if (skip != 5u && 5u < sd.num_closure) { sum += bsdf_eval_mis_bump_one_n2(sd.closure[5], sd.N, sd.Ng, sd.wi, wo, e); }
    }
    return select(0.0, sum.x / sum.y, sum.y > 0.0);
}

// _surface_shader_bsdf_eval_mis 循环里的一个闭包，不乘凹凸阴影项。1.2.1 起没有调用者（循环改调下面的
// bsdf_eval_mis_bump_one）；签名在冻结标记里，删它算改动，留着等核心帧源的负责人定
fn bsdf_eval_mis_one(c: Closure, wi: vec3<f32>, wo: vec3<f32>, e: ptr<function, BsdfEval>) -> vec2<f32> {
    let ce = bsdf_eval(c, wi, wo);
    var r = vec2<f32>(0.0, c.sample_weight);
    if (ce.pdf != 0.0) {
        bsdf_eval_accum(e, c.kind, ce.eval * c.weight);
        r.x = ce.pdf * c.sample_weight;
    }
    return r;
}

// _surface_shader_bsdf_eval_mis 循环里的一个闭包：求值累加进 e；返回 (pdf·sample_weight, sample_weight)，密度为 0 时前一项是 0。
// 照 Cycles 的 closure/bsdf.h bsdf_eval 的入口乘凹凸阴影项（bump_shadowing_term，is_eval 为真）：为 0 时求值与密度都是 0，
// 不调闭包；不为 0 时乘在求值上，次序照 Cycles（闭包的求值先乘它，再乘闭包的 weight）。`Ns` 是着色点的平滑法线 sd.N。
// 漫反射类（Cycles 的 CLOSURE_IS_BSDF_DIFFUSE）这里只有 CLOSURE_BSDF_DIFFUSE。阴影终止偏移（shift_cos_in）没有移
fn bsdf_eval_mis_bump_one(c: Closure, Ns: vec3<f32>, wi: vec3<f32>, wo: vec3<f32>, e: ptr<function, BsdfEval>) -> vec2<f32> {
    var r = vec2<f32>(0.0, c.sample_weight);
    let bump_shadowing = bump_shadowing_term(Ns, c.N, wo, true, c.kind == CLOSURE_BSDF_DIFFUSE);
    if (bump_shadowing == 0.0) { return r; }
    let ce = bsdf_eval(c, wi, wo);
    if (ce.pdf != 0.0) {
        @if(!n2_closures) bsdf_eval_accum(e, c.kind, ce.eval * bump_shadowing * c.weight);
        @if(n2_closures) bsdf_eval_accum_c(e, c, wo, ce.eval * bump_shadowing * c.weight);
        r.x = ce.pdf * c.sample_weight;
    }
    return r;
}

// 北冥：Cycles kernel/closure/bsdf.h:29-41 bsdf_get_specular_roughness_squared。
// 透明闭包为奇异（0），微表面为 alpha_x * alpha_y，漫反射/半透等其余 BSDF 为 1。
fn closure_specular_roughness_squared(c: Closure) -> f32 {
    @if(n2_closures) {
        if (c.kind == CLOSURE_BSDF_TRANSPARENT) { return 0.0; }
        if (c.kind == CLOSURE_BSDF_MICROFACET_GGX || c.kind == CLOSURE_BSDF_MICROFACET_GGX_GLASS
            || c.kind == CLOSURE_BSDF_MICROFACET_GGX_REFRACTION || c.kind == CLOSURE_BSDF_THIN_GLASS_TRANSMISSION) {
            return c.alpha_x * c.alpha_y;
        }
        return 1.0;
    }
    @if(!n2_closures) {
        if (c.kind == CLOSURE_BSDF_MICROFACET_GGX) { return c.alpha_x * c.alpha_y; }
        return 1.0;
    }
}

// 北冥：对齐 Cycles kernel/integrator/surface_shader.h:271-316 _surface_shader_bsdf_eval_mis，
// 在同一次多瓣 MIS 求值中累加 Σ(pdf·sample_weight·r²) 并返回加权平均粗糙度平方 sum_r2 / sum_pdf。
// 保留冻结签名 surface_shader_bsdf_eval_mis / surface_shader_bsdf_sample_closure 零改动。
@if(!n2_closures) fn bsdf_eval_mis_bump_one_r2(c: Closure, Ns: vec3<f32>, wi: vec3<f32>, wo: vec3<f32>, e: ptr<function, BsdfEval>) -> vec3<f32> {
    var r = vec3<f32>(0.0, c.sample_weight, 0.0);
    let bump_shadowing = bump_shadowing_term(Ns, c.N, wo, true, c.kind == CLOSURE_BSDF_DIFFUSE);
    if (bump_shadowing == 0.0) { return r; }
    let ce = bsdf_eval(c, wi, wo);
    if (ce.pdf != 0.0) {
        bsdf_eval_accum(e, c.kind, ce.eval * bump_shadowing * c.weight);
        let w = ce.pdf * c.sample_weight;
        r.x = w;
        r.z = w * closure_specular_roughness_squared(c);
    }
    return r;
}

@if(!n2_closures) fn surface_shader_bsdf_eval_mis_r2(sd: ShadingPoint, wo: vec3<f32>, skip: u32, e: ptr<function, BsdfEval>, sum_pdf_in: f32, sum_sample_weight_in: f32, sum_r2_in: f32, avg_r2_out: ptr<function, f32>) -> f32 {
    var sum = vec3<f32>(sum_pdf_in, sum_sample_weight_in, sum_r2_in);
    if (skip != 0u && 0u < sd.num_closure) { sum += bsdf_eval_mis_bump_one_r2(sd.closure[0], sd.N, sd.wi, wo, e); }
    if (skip != 1u && 1u < sd.num_closure) { sum += bsdf_eval_mis_bump_one_r2(sd.closure[1], sd.N, sd.wi, wo, e); }
    if (skip != 2u && 2u < sd.num_closure) { sum += bsdf_eval_mis_bump_one_r2(sd.closure[2], sd.N, sd.wi, wo, e); }
    if (skip != 3u && 3u < sd.num_closure) { sum += bsdf_eval_mis_bump_one_r2(sd.closure[3], sd.N, sd.wi, wo, e); }
    *avg_r2_out = select(0.0, sum.z / sum.x, sum.x > 0.0);
    return select(0.0, sum.x / sum.y, sum.y > 0.0);
}

@if(!n2_closures) fn surface_shader_bsdf_sample_closure_r2(sd: ShadingPoint, k: u32, rand: vec3<f32>, avg_r2_out: ptr<function, f32>) -> BsdfSample {
    *avg_r2_out = 0.0;
    var c: Closure;
    switch (k) {
        case 0u: { c = sd.closure[0]; }
        case 1u: { c = sd.closure[1]; }
        case 2u: { c = sd.closure[2]; }
        default: { c = sd.closure[3]; }
    }
    if (c.kind == CLOSURE_LEGACY) { return surface_shader_bsdf_sample_legacy(sd); }
    var bs = BsdfSample();
    var m = bsdf_sample(c, sd.Ng, sd.wi, rand);
    if (m.label != LABEL_NONE && (m.label & LABEL_TRANSMIT) == 0) {
        m.eval *= bump_shadowing_term(sd.N, c.N, m.wo, false, c.kind == CLOSURE_BSDF_DIFFUSE);
    }
    bs.wo = m.wo;
    bs.label = m.label;
    if (m.pdf != 0.0) {
        var e = BsdfEval();
        bsdf_eval_accum(&e, c.kind, m.eval * c.weight);
        var pdf = m.pdf;
        let r2 = closure_specular_roughness_squared(c);
        if (sd.num_closure > 1u) {
            let w0 = m.pdf * c.sample_weight;
            pdf = surface_shader_bsdf_eval_mis_r2(sd, m.wo, k, &e, w0, c.sample_weight, w0 * r2, avg_r2_out);
        } else {
            *avg_r2_out = r2;
        }
        e.pdf = pdf;
        bs.eval = e;
        bs.pdf = pdf;
        bs.weight = e.sum / pdf;
        bs.sampled_roughness = select(sqrt(vec2<f32>(c.alpha_x, c.alpha_y)), vec2<f32>(1.0), c.kind == CLOSURE_BSDF_DIFFUSE);
        bs.eta = 1.0;
    }
    state.legacy.split_frac = select(vec3<f32>(1.0), vec3<f32>(0.0), c.kind == CLOSURE_BSDF_DIFFUSE);
    return bs;
}

// 北冥：N2a/N2b 透射/玻璃/折射/薄壁/半透闭包求值与 MIS 入口按几何法线 Ng 严格核对反射（dot(Ng, wo) > 0）
// 与透射（dot(Ng, wo) < 0）侧，与采样端 bsdf_sample 判据保持一致，防止 N != Ng 时混入错侧直接光。
@if(n2_closures) fn closure_is_bssrdf(kind: u32) -> bool {
    return kind == CLOSURE_BSSRDF_BURLEY || kind == CLOSURE_BSSRDF_RANDOM_WALK || kind == CLOSURE_BSSRDF_RANDOM_WALK_SKIN;
}

@if(n2_closures) fn closure_is_diffuse_like(kind: u32) -> bool {
    return kind == CLOSURE_BSDF_DIFFUSE || kind == CLOSURE_BSDF_TRANSLUCENT;
}

@if(n2_closures) fn closure_is_diffuse_albedo_kind(kind: u32) -> bool {
    return kind == CLOSURE_BSDF_DIFFUSE || kind == CLOSURE_BSDF_TRANSLUCENT || closure_is_bssrdf(kind);
}

@if(n2_closures) fn closure_ng_side_ok(c: Closure, Ng: vec3<f32>, wo: vec3<f32>) -> bool {
    let cos_NgO = dot(Ng, wo);
    if (c.kind == CLOSURE_BSDF_MICROFACET_GGX_GLASS) {
        let cos_NO = dot(c.N, wo);
        return (cos_NO > 0.0 && cos_NgO > 0.0) || (cos_NO < 0.0 && cos_NgO < 0.0);
    }
    if (c.kind == CLOSURE_BSDF_MICROFACET_GGX_REFRACTION || c.kind == CLOSURE_BSDF_THIN_GLASS_TRANSMISSION || c.kind == CLOSURE_BSDF_TRANSLUCENT) {
        return cos_NgO < 0.0;
    }
    if (c.kind == CLOSURE_BSDF_MICROFACET_GGX && c.fresnel_type == FRESNEL_NONE) {
        return cos_NgO > 0.0;
    }
    return true;
}

@if(n2_closures) fn bsdf_eval_mis_bump_one_n2(c: Closure, Ns: vec3<f32>, Ng: vec3<f32>, wi: vec3<f32>, wo: vec3<f32>, e: ptr<function, BsdfEval>) -> vec2<f32> {
    var r = vec2<f32>(0.0, c.sample_weight);
    // Cycles _surface_shader_bsdf_eval_mis: BSSRDF 与透明闭包不做 BSDF 直接光求值，但计入 sum_sample_weight 保持多闭包 MIS 无偏
    if (closure_is_bssrdf(c.kind) || c.kind == CLOSURE_BSDF_TRANSPARENT) { return r; }
    if (!closure_ng_side_ok(c, Ng, wo)) { return r; }
    let bump_shadowing = bump_shadowing_term(Ns, c.N, wo, true, closure_is_diffuse_like(c.kind));
    if (bump_shadowing == 0.0) { return r; }
    let ce = bsdf_eval(c, wi, wo);
    if (ce.pdf != 0.0) {
        bsdf_eval_accum_c(e, c, wo, ce.eval * bump_shadowing * c.weight);
        r.x = ce.pdf * c.sample_weight;
    }
    return r;
}

// 对所有闭包求值求和，概率密度按 sample_weight 加权平均：照 Cycles 的 surface_shader_bsdf_eval（无路径引导）。
// `light_shader_flags`：灯的着色标志（light.wgsl 的 SHADER_USE_MIS 等，位照 Cycles）。照 Cycles（surface_shader.h:405-409），
// 不带 SHADER_USE_MIS 时概率密度置 0：这盏灯只由光源采样照到，材质采样打中它的概率是 0。按灯排除某类闭包（SHADER_EXCLUDE_*）不移。
// 要先调过 surface_shader_prepare_closures。调用者：light.wgsl 的直接光（逐盏的灯与环境；上游的
// 灯光函数取多重重要性采样的密度），surface_shader_bsdf_eval_legacy。
fn surface_shader_bsdf_eval(sd: ShadingPoint, wo: vec3<f32>, light_shader_flags: u32) -> BsdfEval {
    var r = BsdfEval();
    if (sd.num_closure == 0u) { return r; }
    if (sd.closure[0].kind == CLOSURE_LEGACY) {
        // 上游顶替：密度与求值直接转给上游的两个函数，次序照上游（先密度后求值）
        r.pdf = pdf_bsdf(sd.legacy.surface, sd.legacy.lobes, sd.wi, wo);
        r.sum = eval_bsdf(sd.legacy.surface, sd.legacy.lobes, sd.wi, wo);
    } else {
        r.pdf = surface_shader_bsdf_eval_mis(sd, wo, MAX_CLOSURE, &r, 0.0, 0.0);
    }
    if ((light_shader_flags & SHADER_USE_MIS) == 0u) { r.pdf = 0.0; }
    return r;
}

// 按 sample_weight 选一个闭包去采样：照 Cycles 的 surface_shader_bsdf_bssrdf_pick。`rand`：三个随机数，第三个用来选，
// 选完重新拉伸回 0 到 1，留给选中的闭包复用（保持分层）。只有一个闭包时选第 0 个，随机数原样返回。
fn surface_shader_bsdf_bssrdf_pick(sd: ShadingPoint, rand: vec3<f32>) -> BsdfPick {
    var r = BsdfPick();
    r.closure = 0u;
    r.rand = rand;
    if (sd.num_closure > 1u) {
        // （下标写成常数，理由同 surface_shader_bsdf_eval_mis；没建的闭包取样权重按 0 算，求和不变）
        @if(!n2_closures) {
            let sw = vec4<f32>(sd.closure[0].sample_weight, select(0.0, sd.closure[1].sample_weight, sd.num_closure > 1u),
                               select(0.0, sd.closure[2].sample_weight, sd.num_closure > 2u), select(0.0, sd.closure[3].sample_weight, sd.num_closure > 3u));
            let sum = ((sw.x + sw.y) + sw.z) + sw.w;
            let rr = rand.z * sum;
            var partial_sum = 0.0;
            for (var i = 0u; i < sd.num_closure; i++) {
                let next_sum = partial_sum + sw[i];
                if (rr < next_sum) {
                    r.closure = i;
                    r.rand.z = (rr - partial_sum) / sw[i];
                    break;
                }
                partial_sum = next_sum;
            }
        }
        @if(n2_closures) {
            let sw0 = sd.closure[0].sample_weight;
            let sw1 = select(0.0, sd.closure[1].sample_weight, sd.num_closure > 1u);
            let sw2 = select(0.0, sd.closure[2].sample_weight, sd.num_closure > 2u);
            let sw3 = select(0.0, sd.closure[3].sample_weight, sd.num_closure > 3u);
            let sw4 = select(0.0, sd.closure[4].sample_weight, sd.num_closure > 4u);
            let sw5 = select(0.0, sd.closure[5].sample_weight, sd.num_closure > 5u);
            let sum = (((sw0 + sw1) + sw2) + sw3) + (sw4 + sw5);
            let rr_n2 = rand.z * sum;
            let s0 = sw0;
            let s1 = s0 + sw1;
            let s2 = s1 + sw2;
            let s3 = s2 + sw3;
            let s4 = s3 + sw4;
            if (rr_n2 < s0) { r.closure = 0u; r.rand.z = rr_n2 / sw0; }
            else if (rr_n2 < s1) { r.closure = 1u; r.rand.z = (rr_n2 - s0) / sw1; }
            else if (rr_n2 < s2) { r.closure = 2u; r.rand.z = (rr_n2 - s1) / sw2; }
            else if (rr_n2 < s3) { r.closure = 3u; r.rand.z = (rr_n2 - s2) / sw3; }
            else if (rr_n2 < s4) { r.closure = 4u; r.rand.z = (rr_n2 - s3) / sw4; }
            else { r.closure = 5u; r.rand.z = (rr_n2 - s4) / max(sw5, 1e-30); }
        }
    }
    return r;
}

fn surface_shader_bsdf_sample_closure(sd: ShadingPoint, k: u32, rand: vec3<f32>) -> BsdfSample {
    var c: Closure;
    @if(!n2_closures) {
        switch (k) {
            case 0u: { c = sd.closure[0]; }
            case 1u: { c = sd.closure[1]; }
            case 2u: { c = sd.closure[2]; }
            default: { c = sd.closure[3]; }
        }
    }
    @if(n2_closures) {
        switch (k) {
            case 0u: { c = sd.closure[0]; }
            case 1u: { c = sd.closure[1]; }
            case 2u: { c = sd.closure[2]; }
            case 3u: { c = sd.closure[3]; }
            case 4u: { c = sd.closure[4]; }
            default: { c = sd.closure[5]; }
        }
    }
    if (c.kind == CLOSURE_LEGACY) { return surface_shader_bsdf_sample_legacy(sd); }
    var bs = BsdfSample();
    var m = bsdf_sample(c, sd.Ng, sd.wi, rand);
    // 照 Cycles 的 closure/bsdf.h bsdf_sample 的出口：采到了、又不是透射时，求值乘凹凸阴影项（is_eval 为假：判据只拦漫反射，
    // 柔化也只给漫反射）；概率密度不乘。阴影终止偏移（shift_cos_in）没有移
    if (m.label != LABEL_NONE && (m.label & LABEL_TRANSMIT) == 0) {
        m.eval *= bump_shadowing_term(sd.N, c.N, m.wo, false, c.kind == CLOSURE_BSDF_DIFFUSE);
    }
    bs.wo = m.wo;
    bs.label = m.label;
    if (m.pdf != 0.0) {
        var e = BsdfEval();
        @if(!n2_closures) bsdf_eval_accum(&e, c.kind, m.eval * c.weight);
        @if(n2_closures) bsdf_eval_accum_c(&e, c, m.wo, m.eval * c.weight);
        var pdf = m.pdf;
        if (sd.num_closure > 1u) {
            pdf = surface_shader_bsdf_eval_mis(sd, m.wo, k, &e, m.pdf * c.sample_weight, c.sample_weight);
        }
        e.pdf = pdf;
        bs.eval = e;
        bs.pdf = pdf;
        bs.weight = e.sum / pdf;
        // （这里的口径是粗糙度，即 alpha 的平方根：积分器拿它算光线锥与「镜面路径」。Cycles 的同名量是 alpha，漫反射是 1。）
        bs.sampled_roughness = select(sqrt(vec2<f32>(c.alpha_x, c.alpha_y)), vec2<f32>(1.0), c.kind == CLOSURE_BSDF_DIFFUSE);
        @if(!n2_closures) bs.eta = 1.0;
        @if(n2_closures) bs.eta = select(1.0, c.ior, (m.label & LABEL_TRANSMIT) != 0);
    }
    // （上游的私有量：这次采样里高光占的份额，积分器在相机命中处读它。）
    state.legacy.split_frac = select(vec3<f32>(1.0), vec3<f32>(0.0), c.kind == CLOSURE_BSDF_DIFFUSE);
    return bs;
}

// 这个点朝来路发出的光：照 Cycles 的 surface_shader_emission，发光量乘 emissive_simple_eval（两面都发光，只在视线恰好
// 贴着几何面时为 0）。上游的发光卡片例外，照旧是单面的：打在背面时不发光（它在场景里当矩形灯用）。
fn surface_shader_emission(sd: ShadingPoint) -> vec3<f32> {
    if (sd.legacy.surface.card && (sd.flag & SD_BACKFACING) != 0u) { return vec3<f32>(0.0); }
    return emissive_simple_eval(sd.Ng, sd.wi) * sd.emission;
}

fn surface_shader_transparency(sd: ShadingPoint) -> vec3<f32> {
    @if(!n2_closures) { return vec3<f32>(0.0); }
    @if(n2_closures) {
        var tr = vec3<f32>(0.0);
        if (sd.num_closure > 0u && sd.closure[0].kind == CLOSURE_BSDF_TRANSPARENT) { tr += sd.closure[0].weight; }
        if (sd.num_closure > 1u && sd.closure[1].kind == CLOSURE_BSDF_TRANSPARENT) { tr += sd.closure[1].weight; }
        if (sd.num_closure > 2u && sd.closure[2].kind == CLOSURE_BSDF_TRANSPARENT) { tr += sd.closure[2].weight; }
        if (sd.num_closure > 3u && sd.closure[3].kind == CLOSURE_BSDF_TRANSPARENT) { tr += sd.closure[3].weight; }
        if (sd.num_closure > 4u && sd.closure[4].kind == CLOSURE_BSDF_TRANSPARENT) { tr += sd.closure[4].weight; }
        if (sd.num_closure > 5u && sd.closure[5].kind == CLOSURE_BSDF_TRANSPARENT) { tr += sd.closure[5].weight; }
        return tr;
    }
}

// 一个移植的闭包的反照率（分反射/透射两开关）：照 Cycles 的 closure/bsdf.h `bsdf_albedo`
@if(n2_closures) fn closure_albedo_rt(c: Closure, wi: vec3<f32>, eval_refl: bool, eval_trans: bool) -> vec3<f32> {
    var albedo = c.weight;
    if (c.kind == CLOSURE_BSDF_MICROFACET_GGX) {
        if (c.fresnel_type == FRESNEL_NONE) {
            return select(vec3<f32>(0.0), albedo, eval_refl);
        }
        if (has(F_ANISOTROPIC)) {
            if (c.fresnel_type == FRESNEL_GENERALIZED_SCHLICK) {
                albedo *= bsdf_microfacet_estimate_albedo_generalized_schlick_aniso(c.N, wi, c.alpha_x, c.alpha_y, c.ior, c.f0, c.f90_or_b, c.exponent, c.reflection_tint, c.transmission_tint, eval_refl, eval_trans);
            } else {
                albedo *= bsdf_microfacet_estimate_albedo_f82_tint_aniso(c.N, wi, c.alpha_x, c.alpha_y, c.f0, eval_refl);
            }
        } else {
            if (c.fresnel_type == FRESNEL_GENERALIZED_SCHLICK) {
                albedo *= bsdf_microfacet_estimate_albedo_generalized_schlick(c.N, wi, c.alpha_x, c.ior, c.f0, c.f90_or_b, c.exponent, c.reflection_tint, c.transmission_tint, eval_refl, eval_trans);
            } else {
                albedo *= bsdf_microfacet_estimate_albedo_f82_tint(c.N, wi, c.alpha_x, c.f0, eval_refl);
            }
        }
    } else if (c.kind == CLOSURE_BSDF_MICROFACET_GGX_GLASS) {
        albedo *= bsdf_microfacet_estimate_albedo_generalized_schlick(c.N, wi, c.alpha_x, c.ior, c.f0, c.f90_or_b, c.exponent, c.reflection_tint, c.transmission_tint, eval_refl, eval_trans);
    } else if (c.kind == CLOSURE_BSDF_MICROFACET_GGX_REFRACTION) {
        // 粗糙纯折射在宏观临界角外仍有倾斜微表面可透射；若按平滑宏观法线全反射归零会令光路通道除零丢光，
        // 故仅奇异镜面沿用平滑菲涅耳判全反射，粗糙折射保留基础颜色作通道归一化因子（前向与亚临界像素值同 Cycles）。
        if (roughness_is_almost_specular(c.alpha_x, c.alpha_y)) {
            albedo *= bsdf_microfacet_estimate_albedo_refraction(c.N, wi, c.ior, eval_trans);
        } else {
            return select(vec3<f32>(0.0), albedo, eval_trans);
        }
    } else if (c.kind == CLOSURE_BSDF_THIN_GLASS_TRANSMISSION) {
        return select(vec3<f32>(0.0), albedo, eval_trans);
    } else if (c.kind == CLOSURE_BSDF_TRANSPARENT) {
        return vec3<f32>(0.0);
    }
    return albedo;
}

// 一个移植的闭包的反照率：照 Cycles 的 closure/bsdf.h `bsdf_albedo`（反射与透射都算）
fn closure_albedo(c: Closure, wi: vec3<f32>) -> vec3<f32> {
    @if(n2_closures) { return closure_albedo_rt(c, wi, true, true); }
    @if(!n2_closures) {
        var albedo = c.weight;
        if (c.kind == CLOSURE_BSDF_MICROFACET_GGX) {
            if (has(F_ANISOTROPIC)) {
                if (c.fresnel_type == FRESNEL_GENERALIZED_SCHLICK) {
                    albedo *= bsdf_microfacet_estimate_albedo_generalized_schlick_aniso(c.N, wi, c.alpha_x, c.alpha_y, c.ior, c.f0, c.f90_or_b, c.exponent, c.reflection_tint, c.transmission_tint, true, true);
                } else {
                    albedo *= bsdf_microfacet_estimate_albedo_f82_tint_aniso(c.N, wi, c.alpha_x, c.alpha_y, c.f0, true);
                }
            } else {
                if (c.fresnel_type == FRESNEL_GENERALIZED_SCHLICK) {
                    albedo *= bsdf_microfacet_estimate_albedo_generalized_schlick(c.N, wi, c.alpha_x, c.ior, c.f0, c.f90_or_b, c.exponent, c.reflection_tint, c.transmission_tint, true, true);
                } else {
                    albedo *= bsdf_microfacet_estimate_albedo_f82_tint(c.N, wi, c.alpha_x, c.f0, true);
                }
            }
        }
        return albedo;
    }
}

// 第 `k` 个闭包的反照率（降噪特征与层间衰减用），口径照 Cycles（closure_albedo）。上游顶替返回上游的底色。
// 现在没有调用者。取第 k 个用 switch 写成常数下标（理由见 surface_shader_bsdf_sample_closure）
fn bsdf_albedo(sd: ShadingPoint, k: u32) -> vec3<f32> {
    var c: Closure;
    @if(!n2_closures) {
        switch (k) {
            case 0u: { c = sd.closure[0]; }
            case 1u: { c = sd.closure[1]; }
            case 2u: { c = sd.closure[2]; }
            default: { c = sd.closure[3]; }
        }
    }
    @if(n2_closures) {
        switch (k) {
            case 0u: { c = sd.closure[0]; }
            case 1u: { c = sd.closure[1]; }
            case 2u: { c = sd.closure[2]; }
            case 3u: { c = sd.closure[3]; }
            case 4u: { c = sd.closure[4]; }
            default: { c = sd.closure[5]; }
        }
    }
    if (c.kind == CLOSURE_LEGACY) { return sd.legacy.surface.base; }
    return closure_albedo(c, sd.wi);
}

fn surface_shader_denoising_albedo(sd: ShadingPoint) -> vec3<f32> {
    if (sd.closure[0].kind == CLOSURE_LEGACY) { return sd.legacy.surface.base; }
    var albedo = vec3<f32>(0.0);
    if (sd.closure[0].kind == CLOSURE_BSDF_DIFFUSE) { albedo += closure_albedo(sd.closure[0], sd.wi); }
    if (sd.num_closure > 1u && sd.closure[1].kind == CLOSURE_BSDF_DIFFUSE) { albedo += closure_albedo(sd.closure[1], sd.wi); }
    if (sd.num_closure > 2u && sd.closure[2].kind == CLOSURE_BSDF_DIFFUSE) { albedo += closure_albedo(sd.closure[2], sd.wi); }
    if (sd.num_closure > 3u && sd.closure[3].kind == CLOSURE_BSDF_DIFFUSE) { albedo += closure_albedo(sd.closure[3], sd.wi); }
    @if(n2_closures) {
        if (sd.num_closure > 4u && sd.closure[4].kind == CLOSURE_BSDF_DIFFUSE) { albedo += closure_albedo(sd.closure[4], sd.wi); }
        if (sd.num_closure > 5u && sd.closure[5].kind == CLOSURE_BSDF_DIFFUSE) { albedo += closure_albedo(sd.closure[5], sd.wi); }
    }
    return albedo;
}

fn surface_shader_denoising_normal(sd: ShadingPoint, n: vec3<f32>) -> vec3<f32> {
    if (sd.closure[0].kind == CLOSURE_LEGACY) { return n; }
    var acc = vec3<f32>(0.0);
    var sum = 0.0;
    if (sd.num_closure > 0u) { let w = average(closure_albedo(sd.closure[0], sd.wi)); acc += sd.closure[0].N * w; sum += w; }
    if (sd.num_closure > 1u) { let w = average(closure_albedo(sd.closure[1], sd.wi)); acc += sd.closure[1].N * w; sum += w; }
    if (sd.num_closure > 2u) { let w = average(closure_albedo(sd.closure[2], sd.wi)); acc += sd.closure[2].N * w; sum += w; }
    if (sd.num_closure > 3u) { let w = average(closure_albedo(sd.closure[3], sd.wi)); acc += sd.closure[3].N * w; sum += w; }
    @if(n2_closures) {
        if (sd.num_closure > 4u) { let w = average(closure_albedo(sd.closure[4], sd.wi)); acc += sd.closure[4].N * w; sum += w; }
        if (sd.num_closure > 5u) { let w = average(closure_albedo(sd.closure[5], sd.wi)); acc += sd.closure[5].N * w; sum += w; }
    }
    if (!(sum > 0.0)) { return vec3<f32>(0.0); }
    return acc / sum;
}

@if(light_passes) {
    fn surface_shader_diffuse(sd: ShadingPoint) -> vec3<f32> { return surface_shader_denoising_albedo(sd); }

    fn surface_shader_glossy(sd: ShadingPoint) -> vec3<f32> {
        if (sd.closure[0].kind == CLOSURE_LEGACY) { return vec3<f32>(1.0); }
        var albedo = vec3<f32>(0.0);
        @if(!n2_closures) {
            if (sd.num_closure > 0u && sd.closure[0].kind == CLOSURE_BSDF_MICROFACET_GGX) { albedo += closure_albedo(sd.closure[0], sd.wi); }
            if (sd.num_closure > 1u && sd.closure[1].kind == CLOSURE_BSDF_MICROFACET_GGX) { albedo += closure_albedo(sd.closure[1], sd.wi); }
            if (sd.num_closure > 2u && sd.closure[2].kind == CLOSURE_BSDF_MICROFACET_GGX) { albedo += closure_albedo(sd.closure[2], sd.wi); }
            if (sd.num_closure > 3u && sd.closure[3].kind == CLOSURE_BSDF_MICROFACET_GGX) { albedo += closure_albedo(sd.closure[3], sd.wi); }
        }
        @if(n2_closures) {
            if (sd.num_closure > 0u && (sd.closure[0].kind == CLOSURE_BSDF_MICROFACET_GGX || sd.closure[0].kind == CLOSURE_BSDF_MICROFACET_GGX_GLASS)) { albedo += closure_albedo_rt(sd.closure[0], sd.wi, true, false); }
            if (sd.num_closure > 1u && (sd.closure[1].kind == CLOSURE_BSDF_MICROFACET_GGX || sd.closure[1].kind == CLOSURE_BSDF_MICROFACET_GGX_GLASS)) { albedo += closure_albedo_rt(sd.closure[1], sd.wi, true, false); }
            if (sd.num_closure > 2u && (sd.closure[2].kind == CLOSURE_BSDF_MICROFACET_GGX || sd.closure[2].kind == CLOSURE_BSDF_MICROFACET_GGX_GLASS)) { albedo += closure_albedo_rt(sd.closure[2], sd.wi, true, false); }
            if (sd.num_closure > 3u && (sd.closure[3].kind == CLOSURE_BSDF_MICROFACET_GGX || sd.closure[3].kind == CLOSURE_BSDF_MICROFACET_GGX_GLASS)) { albedo += closure_albedo_rt(sd.closure[3], sd.wi, true, false); }
            if (sd.num_closure > 4u && (sd.closure[4].kind == CLOSURE_BSDF_MICROFACET_GGX || sd.closure[4].kind == CLOSURE_BSDF_MICROFACET_GGX_GLASS)) { albedo += closure_albedo_rt(sd.closure[4], sd.wi, true, false); }
            if (sd.num_closure > 5u && (sd.closure[5].kind == CLOSURE_BSDF_MICROFACET_GGX || sd.closure[5].kind == CLOSURE_BSDF_MICROFACET_GGX_GLASS)) { albedo += closure_albedo_rt(sd.closure[5], sd.wi, true, false); }
        }
        return albedo;
    }

    fn surface_shader_transmission(sd: ShadingPoint) -> vec3<f32> {
        if (sd.closure[0].kind == CLOSURE_LEGACY) { return vec3<f32>(1.0); }
        @if(!n2_closures) { return vec3<f32>(0.0); }
        @if(n2_closures) {
            var albedo = vec3<f32>(0.0);
            if (sd.num_closure > 0u && (sd.closure[0].kind == CLOSURE_BSDF_MICROFACET_GGX_GLASS || sd.closure[0].kind == CLOSURE_BSDF_MICROFACET_GGX_REFRACTION || sd.closure[0].kind == CLOSURE_BSDF_THIN_GLASS_TRANSMISSION)) { albedo += closure_albedo_rt(sd.closure[0], sd.wi, false, true); }
            if (sd.num_closure > 1u && (sd.closure[1].kind == CLOSURE_BSDF_MICROFACET_GGX_GLASS || sd.closure[1].kind == CLOSURE_BSDF_MICROFACET_GGX_REFRACTION || sd.closure[1].kind == CLOSURE_BSDF_THIN_GLASS_TRANSMISSION)) { albedo += closure_albedo_rt(sd.closure[1], sd.wi, false, true); }
            if (sd.num_closure > 2u && (sd.closure[2].kind == CLOSURE_BSDF_MICROFACET_GGX_GLASS || sd.closure[2].kind == CLOSURE_BSDF_MICROFACET_GGX_REFRACTION || sd.closure[2].kind == CLOSURE_BSDF_THIN_GLASS_TRANSMISSION)) { albedo += closure_albedo_rt(sd.closure[2], sd.wi, false, true); }
            if (sd.num_closure > 3u && (sd.closure[3].kind == CLOSURE_BSDF_MICROFACET_GGX_GLASS || sd.closure[3].kind == CLOSURE_BSDF_MICROFACET_GGX_REFRACTION || sd.closure[3].kind == CLOSURE_BSDF_THIN_GLASS_TRANSMISSION)) { albedo += closure_albedo_rt(sd.closure[3], sd.wi, false, true); }
            if (sd.num_closure > 4u && (sd.closure[4].kind == CLOSURE_BSDF_MICROFACET_GGX_GLASS || sd.closure[4].kind == CLOSURE_BSDF_MICROFACET_GGX_REFRACTION || sd.closure[4].kind == CLOSURE_BSDF_THIN_GLASS_TRANSMISSION)) { albedo += closure_albedo_rt(sd.closure[4], sd.wi, false, true); }
            if (sd.num_closure > 5u && (sd.closure[5].kind == CLOSURE_BSDF_MICROFACET_GGX_GLASS || sd.closure[5].kind == CLOSURE_BSDF_MICROFACET_GGX_REFRACTION || sd.closure[5].kind == CLOSURE_BSDF_THIN_GLASS_TRANSMISSION)) { albedo += closure_albedo_rt(sd.closure[5], sd.wi, false, true); }
            return albedo;
        }
    }
}

// 北冥：n2_closures 变体（MAX_CLOSURE = 6，ShadingPoint 约 1.1 KB）专用按指针入口，
// 防止 Apple Metal 按值传 >1 KB 结构体丢样本与 SPIR-V 局部内存溢出；非 N2 变体编译期完全剔除。
@if(n2_closures) {
    fn closure_is_transmission_kind(kind: u32) -> bool {
        return kind == CLOSURE_BSDF_MICROFACET_GGX_GLASS || kind == CLOSURE_BSDF_MICROFACET_GGX_REFRACTION || kind == CLOSURE_BSDF_THIN_GLASS_TRANSMISSION;
    }

    fn closure_has_backside_eval(kind: u32) -> bool {
        return closure_is_transmission_kind(kind) || kind == CLOSURE_BSDF_TRANSLUCENT;
    }

    fn surface_shader_has_transmission_p(sd: ptr<function, ShadingPoint>) -> bool {
        let nc = (*sd).num_closure;
        return (nc > 0u && closure_has_backside_eval((*sd).closure[0].kind))
            || (nc > 1u && closure_has_backside_eval((*sd).closure[1].kind))
            || (nc > 2u && closure_has_backside_eval((*sd).closure[2].kind))
            || (nc > 3u && closure_has_backside_eval((*sd).closure[3].kind))
            || (nc > 4u && closure_has_backside_eval((*sd).closure[4].kind))
            || (nc > 5u && closure_has_backside_eval((*sd).closure[5].kind));
    }

    fn closure_is_bssrdf_at_p(sd: ptr<function, ShadingPoint>, k: u32) -> bool {
        var kind = CLOSURE_NONE;
        switch (k) {
            case 0u: { kind = (*sd).closure[0].kind; }
            case 1u: { kind = (*sd).closure[1].kind; }
            case 2u: { kind = (*sd).closure[2].kind; }
            case 3u: { kind = (*sd).closure[3].kind; }
            case 4u: { kind = (*sd).closure[4].kind; }
            default: { kind = (*sd).closure[5].kind; }
        }
        return closure_is_bssrdf(kind);
    }

    // Cycles kernel/integrator/surface_shader.h:475-498: surface_shader_bssrdf_sample_weight
    fn surface_shader_bssrdf_sample_weight_p(sd: ptr<function, ShadingPoint>, k: u32) -> vec3<f32> {
        var c: Closure;
        switch (k) {
            case 0u: { c = (*sd).closure[0]; }
            case 1u: { c = (*sd).closure[1]; }
            case 2u: { c = (*sd).closure[2]; }
            case 3u: { c = (*sd).closure[3]; }
            case 4u: { c = (*sd).closure[4]; }
            default: { c = (*sd).closure[5]; }
        }
        var weight = c.weight;
        let nc = (*sd).num_closure;
        if (nc > 1u && c.sample_weight > 0.0) {
            let sw0 = (*sd).closure[0].sample_weight;
            let sw1 = select(0.0, (*sd).closure[1].sample_weight, nc > 1u);
            let sw2 = select(0.0, (*sd).closure[2].sample_weight, nc > 2u);
            let sw3 = select(0.0, (*sd).closure[3].sample_weight, nc > 3u);
            let sw4 = select(0.0, (*sd).closure[4].sample_weight, nc > 4u);
            let sw5 = select(0.0, (*sd).closure[5].sample_weight, nc > 5u);
            let sum = (((sw0 + sw1) + sw2) + sw3) + (sw4 + sw5);
            weight *= sum / c.sample_weight;
        }
        return weight;
    }

    fn surface_shader_bsdf_eval_mis_p(sd: ptr<function, ShadingPoint>, wo: vec3<f32>, skip: u32, e: ptr<function, BsdfEval>, sum_pdf_in: f32, sum_sample_weight_in: f32) -> f32 {
        let nc = (*sd).num_closure;
        let Ns = (*sd).N;
        let Ng = (*sd).Ng;
        let wi = (*sd).wi;
        var sum = vec2<f32>(sum_pdf_in, sum_sample_weight_in);
        if (skip != 0u && 0u < nc) { sum += bsdf_eval_mis_bump_one_n2((*sd).closure[0], Ns, Ng, wi, wo, e); }
        if (skip != 1u && 1u < nc) { sum += bsdf_eval_mis_bump_one_n2((*sd).closure[1], Ns, Ng, wi, wo, e); }
        if (skip != 2u && 2u < nc) { sum += bsdf_eval_mis_bump_one_n2((*sd).closure[2], Ns, Ng, wi, wo, e); }
        if (skip != 3u && 3u < nc) { sum += bsdf_eval_mis_bump_one_n2((*sd).closure[3], Ns, Ng, wi, wo, e); }
        if (skip != 4u && 4u < nc) { sum += bsdf_eval_mis_bump_one_n2((*sd).closure[4], Ns, Ng, wi, wo, e); }
        if (skip != 5u && 5u < nc) { sum += bsdf_eval_mis_bump_one_n2((*sd).closure[5], Ns, Ng, wi, wo, e); }
        return select(0.0, sum.x / sum.y, sum.y > 0.0);
    }

    fn surface_shader_bsdf_eval_p(sd: ptr<function, ShadingPoint>, wo: vec3<f32>, light_shader_flags: u32) -> BsdfEval {
        var r = BsdfEval();
        if ((*sd).num_closure == 0u) { return r; }
        if ((*sd).closure[0].kind == CLOSURE_LEGACY) {
            r.pdf = pdf_bsdf((*sd).legacy.surface, (*sd).legacy.lobes, (*sd).wi, wo);
            r.sum = eval_bsdf((*sd).legacy.surface, (*sd).legacy.lobes, (*sd).wi, wo);
        } else {
            r.pdf = surface_shader_bsdf_eval_mis_p(sd, wo, MAX_CLOSURE, &r, 0.0, 0.0);
        }
        if ((light_shader_flags & SHADER_USE_MIS) == 0u) { r.pdf = 0.0; }
        return r;
    }

    fn surface_shader_bsdf_bssrdf_pick_p(sd: ptr<function, ShadingPoint>, rand: vec3<f32>) -> BsdfPick {
        var r = BsdfPick();
        r.closure = 0u;
        r.rand = rand;
        let nc = (*sd).num_closure;
        if (nc > 1u) {
            let sw0 = (*sd).closure[0].sample_weight;
            let sw1 = select(0.0, (*sd).closure[1].sample_weight, nc > 1u);
            let sw2 = select(0.0, (*sd).closure[2].sample_weight, nc > 2u);
            let sw3 = select(0.0, (*sd).closure[3].sample_weight, nc > 3u);
            let sw4 = select(0.0, (*sd).closure[4].sample_weight, nc > 4u);
            let sw5 = select(0.0, (*sd).closure[5].sample_weight, nc > 5u);
            let sum = (((sw0 + sw1) + sw2) + sw3) + (sw4 + sw5);
            let rr_n2 = rand.z * sum;
            let s0 = sw0;
            let s1 = s0 + sw1;
            let s2 = s1 + sw2;
            let s3 = s2 + sw3;
            let s4 = s3 + sw4;
            if (rr_n2 < s0) { r.closure = 0u; r.rand.z = rr_n2 / sw0; }
            else if (rr_n2 < s1) { r.closure = 1u; r.rand.z = (rr_n2 - s0) / sw1; }
            else if (rr_n2 < s2) { r.closure = 2u; r.rand.z = (rr_n2 - s1) / sw2; }
            else if (rr_n2 < s3) { r.closure = 3u; r.rand.z = (rr_n2 - s2) / sw3; }
            else if (rr_n2 < s4) { r.closure = 4u; r.rand.z = (rr_n2 - s3) / sw4; }
            else { r.closure = 5u; r.rand.z = (rr_n2 - s4) / max(sw5, 1e-30); }
        }
        return r;
    }

    fn surface_shader_bsdf_sample_legacy_p(sd: ptr<function, ShadingPoint>) -> BsdfSample {
        var bs = BsdfSample();
        let s = (*sd).legacy.surface;
        let lb = (*sd).legacy.lobes;
        let l = sample_bsdf(s, lb, (*sd).wi);
        let through = has(F_GLASS) && state.legacy.sampled_trans && !lb.rough_t;
        bs.wo = l;
        var pdf = 0.0;
        var wgt = lb.tint / max(lb.p_trans, 1e-6);
        if (through) {
            state.legacy.split_frac = vec3<f32>(1.0);
            bs.label = LABEL_TRANSMIT | LABEL_SINGULAR;
        } else {
            pdf = pdf_bsdf(s, lb, (*sd).wi, l);
            wgt = eval_bsdf(s, lb, (*sd).wi, l) / max(pdf, 1e-20);
            if (state.legacy.sampled_trans) {
                bs.label = LABEL_TRANSMIT | LABEL_GLOSSY;
            } else if (state.legacy.sampled_spec) {
                bs.label = LABEL_REFLECT | LABEL_GLOSSY;
            } else {
                bs.label = LABEL_REFLECT | LABEL_DIFFUSE;
            }
        }
        bs.pdf = pdf;
        bs.weight = wgt;
        bs.sampled_roughness = vec2<f32>(s.roughness);
        bs.eta = 1.0;
        return bs;
    }

    fn surface_shader_bsdf_sample_closure_p(sd: ptr<function, ShadingPoint>, k: u32, rand: vec3<f32>) -> BsdfSample {
        var c: Closure;
        switch (k) {
            case 0u: { c = (*sd).closure[0]; }
            case 1u: { c = (*sd).closure[1]; }
            case 2u: { c = (*sd).closure[2]; }
            case 3u: { c = (*sd).closure[3]; }
            case 4u: { c = (*sd).closure[4]; }
            default: { c = (*sd).closure[5]; }
        }
        if (c.kind == CLOSURE_LEGACY) { return surface_shader_bsdf_sample_legacy_p(sd); }
        if (c.kind == CLOSURE_BSDF_TRANSPARENT) {
            var bs_tr = BsdfSample();
            let nc = (*sd).num_closure;
            let sw0 = select(0.0, (*sd).closure[0].sample_weight, nc > 0u);
            let sw1 = select(0.0, (*sd).closure[1].sample_weight, nc > 1u);
            let sw2 = select(0.0, (*sd).closure[2].sample_weight, nc > 2u);
            let sw3 = select(0.0, (*sd).closure[3].sample_weight, nc > 3u);
            let sw4 = select(0.0, (*sd).closure[4].sample_weight, nc > 4u);
            let sw5 = select(0.0, (*sd).closure[5].sample_weight, nc > 5u);
            let sum_sw = (((sw0 + sw1) + sw2) + sw3) + (sw4 + sw5);
            bs_tr.wo = -(*sd).wi;
            bs_tr.label = LABEL_TRANSMIT | LABEL_TRANSPARENT;
            bs_tr.pdf = select(0.0, c.sample_weight / sum_sw, sum_sw > 0.0);
            bs_tr.weight = closure_transparent_pick_weight(c.weight, c.sample_weight, sum_sw);
            bs_tr.sampled_roughness = vec2<f32>(0.0);
            bs_tr.eta = 1.0;
            state.legacy.split_frac = vec3<f32>(1.0);
            return bs_tr;
        }
        var bs = BsdfSample();
        var m = bsdf_sample(c, (*sd).Ng, (*sd).wi, rand);
        if (m.label != LABEL_NONE && (m.label & LABEL_TRANSMIT) == 0) {
            m.eval *= bump_shadowing_term((*sd).N, c.N, m.wo, false, closure_is_diffuse_like(c.kind));
        }
        bs.wo = m.wo;
        bs.label = m.label;
        if (m.pdf != 0.0) {
            var e = BsdfEval();
            bsdf_eval_accum_c(&e, c, m.wo, m.eval * c.weight);
            var pdf = m.pdf;
            if ((*sd).num_closure > 1u) {
                pdf = surface_shader_bsdf_eval_mis_p(sd, m.wo, k, &e, m.pdf * c.sample_weight, c.sample_weight);
            }
            e.pdf = pdf;
            bs.eval = e;
            bs.pdf = pdf;
            bs.weight = e.sum / pdf;
            bs.sampled_roughness = select(sqrt(vec2<f32>(c.alpha_x, c.alpha_y)), vec2<f32>(1.0), closure_is_diffuse_like(c.kind));
            bs.eta = select(1.0, c.ior, (m.label & LABEL_TRANSMIT) != 0);
        }
        state.legacy.split_frac = select(vec3<f32>(1.0), vec3<f32>(0.0), closure_is_diffuse_like(c.kind));
        return bs;
    }

    fn bsdf_eval_mis_bump_one_n2_r2(c: Closure, Ns: vec3<f32>, Ng: vec3<f32>, wi: vec3<f32>, wo: vec3<f32>, e: ptr<function, BsdfEval>) -> vec3<f32> {
        var r = vec3<f32>(0.0, c.sample_weight, 0.0);
        if (closure_is_bssrdf(c.kind) || c.kind == CLOSURE_BSDF_TRANSPARENT) { return r; }
        if (!closure_ng_side_ok(c, Ng, wo)) { return r; }
        let bump_shadowing = bump_shadowing_term(Ns, c.N, wo, true, closure_is_diffuse_like(c.kind));
        if (bump_shadowing == 0.0) { return r; }
        let ce = bsdf_eval(c, wi, wo);
        if (ce.pdf != 0.0) {
            bsdf_eval_accum_c(e, c, wo, ce.eval * bump_shadowing * c.weight);
            let w = ce.pdf * c.sample_weight;
            r.x = w;
            r.z = w * closure_specular_roughness_squared(c);
        }
        return r;
    }

    fn surface_shader_bsdf_eval_mis_p_r2(sd: ptr<function, ShadingPoint>, wo: vec3<f32>, skip: u32, e: ptr<function, BsdfEval>, sum_pdf_in: f32, sum_sample_weight_in: f32, sum_r2_in: f32, avg_r2_out: ptr<function, f32>) -> f32 {
        let nc = (*sd).num_closure;
        let Ns = (*sd).N;
        let Ng = (*sd).Ng;
        let wi = (*sd).wi;
        var sum = vec3<f32>(sum_pdf_in, sum_sample_weight_in, sum_r2_in);
        if (skip != 0u && 0u < nc) { sum += bsdf_eval_mis_bump_one_n2_r2((*sd).closure[0], Ns, Ng, wi, wo, e); }
        if (skip != 1u && 1u < nc) { sum += bsdf_eval_mis_bump_one_n2_r2((*sd).closure[1], Ns, Ng, wi, wo, e); }
        if (skip != 2u && 2u < nc) { sum += bsdf_eval_mis_bump_one_n2_r2((*sd).closure[2], Ns, Ng, wi, wo, e); }
        if (skip != 3u && 3u < nc) { sum += bsdf_eval_mis_bump_one_n2_r2((*sd).closure[3], Ns, Ng, wi, wo, e); }
        if (skip != 4u && 4u < nc) { sum += bsdf_eval_mis_bump_one_n2_r2((*sd).closure[4], Ns, Ng, wi, wo, e); }
        if (skip != 5u && 5u < nc) { sum += bsdf_eval_mis_bump_one_n2_r2((*sd).closure[5], Ns, Ng, wi, wo, e); }
        *avg_r2_out = select(0.0, sum.z / sum.x, sum.x > 0.0);
        return select(0.0, sum.x / sum.y, sum.y > 0.0);
    }

    fn surface_shader_bsdf_sample_closure_p_r2(sd: ptr<function, ShadingPoint>, k: u32, rand: vec3<f32>, avg_r2_out: ptr<function, f32>) -> BsdfSample {
        *avg_r2_out = 0.0;
        var c: Closure;
        switch (k) {
            case 0u: { c = (*sd).closure[0]; }
            case 1u: { c = (*sd).closure[1]; }
            case 2u: { c = (*sd).closure[2]; }
            case 3u: { c = (*sd).closure[3]; }
            case 4u: { c = (*sd).closure[4]; }
            default: { c = (*sd).closure[5]; }
        }
        if (c.kind == CLOSURE_LEGACY) { return surface_shader_bsdf_sample_legacy_p(sd); }
        if (c.kind == CLOSURE_BSDF_TRANSPARENT) {
            var bs_tr = BsdfSample();
            let nc = (*sd).num_closure;
            let sw0 = select(0.0, (*sd).closure[0].sample_weight, nc > 0u);
            let sw1 = select(0.0, (*sd).closure[1].sample_weight, nc > 1u);
            let sw2 = select(0.0, (*sd).closure[2].sample_weight, nc > 2u);
            let sw3 = select(0.0, (*sd).closure[3].sample_weight, nc > 3u);
            let sw4 = select(0.0, (*sd).closure[4].sample_weight, nc > 4u);
            let sw5 = select(0.0, (*sd).closure[5].sample_weight, nc > 5u);
            let sum_sw = (((sw0 + sw1) + sw2) + sw3) + (sw4 + sw5);
            bs_tr.wo = -(*sd).wi;
            bs_tr.label = LABEL_TRANSMIT | LABEL_TRANSPARENT;
            bs_tr.pdf = select(0.0, c.sample_weight / sum_sw, sum_sw > 0.0);
            bs_tr.weight = closure_transparent_pick_weight(c.weight, c.sample_weight, sum_sw);
            bs_tr.sampled_roughness = vec2<f32>(0.0);
            bs_tr.eta = 1.0;
            state.legacy.split_frac = vec3<f32>(1.0);
            return bs_tr;
        }
        var bs = BsdfSample();
        var m = bsdf_sample(c, (*sd).Ng, (*sd).wi, rand);
        if (m.label != LABEL_NONE && (m.label & LABEL_TRANSMIT) == 0) {
            m.eval *= bump_shadowing_term((*sd).N, c.N, m.wo, false, closure_is_diffuse_like(c.kind));
        }
        bs.wo = m.wo;
        bs.label = m.label;
        if (m.pdf != 0.0) {
            var e = BsdfEval();
            bsdf_eval_accum_c(&e, c, m.wo, m.eval * c.weight);
            var pdf = m.pdf;
            let r2 = closure_specular_roughness_squared(c);
            if ((*sd).num_closure > 1u) {
                let w0 = m.pdf * c.sample_weight;
                pdf = surface_shader_bsdf_eval_mis_p_r2(sd, m.wo, k, &e, w0, c.sample_weight, w0 * r2, avg_r2_out);
            } else {
                *avg_r2_out = r2;
            }
            e.pdf = pdf;
            bs.eval = e;
            bs.pdf = pdf;
            bs.weight = e.sum / pdf;
            bs.sampled_roughness = select(sqrt(vec2<f32>(c.alpha_x, c.alpha_y)), vec2<f32>(1.0), closure_is_diffuse_like(c.kind));
            bs.eta = select(1.0, c.ior, (m.label & LABEL_TRANSMIT) != 0);
        }
        state.legacy.split_frac = select(vec3<f32>(1.0), vec3<f32>(0.0), closure_is_diffuse_like(c.kind));
        return bs;
    }

    fn surface_shader_emission_p(sd: ptr<function, ShadingPoint>) -> vec3<f32> {
        if ((*sd).legacy.surface.card && ((*sd).flag & SD_BACKFACING) != 0u) { return vec3<f32>(0.0); }
        return emissive_simple_eval((*sd).Ng, (*sd).wi) * (*sd).emission;
    }

    fn surface_shader_transparency_p(sd: ptr<function, ShadingPoint>) -> vec3<f32> {
        let nc = (*sd).num_closure;
        var sum = vec3<f32>(0.0);
        if (nc > 0u && (*sd).closure[0].kind == CLOSURE_BSDF_TRANSPARENT) { sum += (*sd).closure[0].weight; }
        if (nc > 1u && (*sd).closure[1].kind == CLOSURE_BSDF_TRANSPARENT) { sum += (*sd).closure[1].weight; }
        if (nc > 2u && (*sd).closure[2].kind == CLOSURE_BSDF_TRANSPARENT) { sum += (*sd).closure[2].weight; }
        if (nc > 3u && (*sd).closure[3].kind == CLOSURE_BSDF_TRANSPARENT) { sum += (*sd).closure[3].weight; }
        if (nc > 4u && (*sd).closure[4].kind == CLOSURE_BSDF_TRANSPARENT) { sum += (*sd).closure[4].weight; }
        if (nc > 5u && (*sd).closure[5].kind == CLOSURE_BSDF_TRANSPARENT) { sum += (*sd).closure[5].weight; }
        return sum;
    }

    fn surface_shader_denoising_albedo_p(sd: ptr<function, ShadingPoint>) -> vec3<f32> {
        if ((*sd).closure[0].kind == CLOSURE_LEGACY) { return (*sd).legacy.surface.base; }
        let nc = (*sd).num_closure;
        let wi = (*sd).wi;
        var albedo = vec3<f32>(0.0);
        if (nc > 0u && closure_is_diffuse_albedo_kind((*sd).closure[0].kind)) { albedo += closure_albedo_rt((*sd).closure[0], wi, true, true); }
        if (nc > 1u && closure_is_diffuse_albedo_kind((*sd).closure[1].kind)) { albedo += closure_albedo_rt((*sd).closure[1], wi, true, true); }
        if (nc > 2u && closure_is_diffuse_albedo_kind((*sd).closure[2].kind)) { albedo += closure_albedo_rt((*sd).closure[2], wi, true, true); }
        if (nc > 3u && closure_is_diffuse_albedo_kind((*sd).closure[3].kind)) { albedo += closure_albedo_rt((*sd).closure[3], wi, true, true); }
        if (nc > 4u && closure_is_diffuse_albedo_kind((*sd).closure[4].kind)) { albedo += closure_albedo_rt((*sd).closure[4], wi, true, true); }
        if (nc > 5u && closure_is_diffuse_albedo_kind((*sd).closure[5].kind)) { albedo += closure_albedo_rt((*sd).closure[5], wi, true, true); }
        return albedo;
    }

    fn surface_shader_denoising_normal_p(sd: ptr<function, ShadingPoint>, n: vec3<f32>) -> vec3<f32> {
        if ((*sd).closure[0].kind == CLOSURE_LEGACY) { return n; }
        let nc = (*sd).num_closure;
        let wi = (*sd).wi;
        var acc = vec3<f32>(0.0);
        var sum = 0.0;
        if (nc > 0u) { let w = average(closure_albedo_rt((*sd).closure[0], wi, true, true)); acc += (*sd).closure[0].N * w; sum += w; }
        if (nc > 1u) { let w = average(closure_albedo_rt((*sd).closure[1], wi, true, true)); acc += (*sd).closure[1].N * w; sum += w; }
        if (nc > 2u) { let w = average(closure_albedo_rt((*sd).closure[2], wi, true, true)); acc += (*sd).closure[2].N * w; sum += w; }
        if (nc > 3u) { let w = average(closure_albedo_rt((*sd).closure[3], wi, true, true)); acc += (*sd).closure[3].N * w; sum += w; }
        if (nc > 4u) { let w = average(closure_albedo_rt((*sd).closure[4], wi, true, true)); acc += (*sd).closure[4].N * w; sum += w; }
        if (nc > 5u) { let w = average(closure_albedo_rt((*sd).closure[5], wi, true, true)); acc += (*sd).closure[5].N * w; sum += w; }
        if (!(sum > 0.0)) { return vec3<f32>(0.0); }
        return acc / sum;
    }

    fn surface_shader_bsdf_eval_legacy_p(sd: ptr<function, ShadingPoint>, wo: vec3<f32>, k: f32) -> BsdfEvalLegacy {
        var r = BsdfEvalLegacy();
        if ((*sd).closure[0].kind != CLOSURE_LEGACY) {
            if (dot((*sd).Ng, wo) > 0.0 || surface_shader_has_transmission_p(sd)) {
                let e = surface_shader_bsdf_eval_p(sd, wo, 0u);
                r.eval = e.sum;
                state.legacy.split_frac = e.glossy / max(e.sum, vec3<f32>(1e-12));
            }
            r.spec_frac = state.legacy.split_frac;
            return r;
        }
        r.eval = eval_bsdf_k((*sd).legacy.surface, (*sd).legacy.lobes, (*sd).wi, wo, k);
        r.spec_frac = state.legacy.split_frac;
        return r;
    }
}

@if(n2_closures && light_passes) {
    fn surface_shader_diffuse_p(sd: ptr<function, ShadingPoint>) -> vec3<f32> { return surface_shader_denoising_albedo_p(sd); }

    fn surface_shader_glossy_p(sd: ptr<function, ShadingPoint>) -> vec3<f32> {
        if ((*sd).closure[0].kind == CLOSURE_LEGACY) { return vec3<f32>(1.0); }
        let nc = (*sd).num_closure;
        let wi = (*sd).wi;
        var albedo = vec3<f32>(0.0);
        if (nc > 0u && ((*sd).closure[0].kind == CLOSURE_BSDF_MICROFACET_GGX || (*sd).closure[0].kind == CLOSURE_BSDF_MICROFACET_GGX_GLASS)) { albedo += closure_albedo_rt((*sd).closure[0], wi, true, false); }
        if (nc > 1u && ((*sd).closure[1].kind == CLOSURE_BSDF_MICROFACET_GGX || (*sd).closure[1].kind == CLOSURE_BSDF_MICROFACET_GGX_GLASS)) { albedo += closure_albedo_rt((*sd).closure[1], wi, true, false); }
        if (nc > 2u && ((*sd).closure[2].kind == CLOSURE_BSDF_MICROFACET_GGX || (*sd).closure[2].kind == CLOSURE_BSDF_MICROFACET_GGX_GLASS)) { albedo += closure_albedo_rt((*sd).closure[2], wi, true, false); }
        if (nc > 3u && ((*sd).closure[3].kind == CLOSURE_BSDF_MICROFACET_GGX || (*sd).closure[3].kind == CLOSURE_BSDF_MICROFACET_GGX_GLASS)) { albedo += closure_albedo_rt((*sd).closure[3], wi, true, false); }
        if (nc > 4u && ((*sd).closure[4].kind == CLOSURE_BSDF_MICROFACET_GGX || (*sd).closure[4].kind == CLOSURE_BSDF_MICROFACET_GGX_GLASS)) { albedo += closure_albedo_rt((*sd).closure[4], wi, true, false); }
        if (nc > 5u && ((*sd).closure[5].kind == CLOSURE_BSDF_MICROFACET_GGX || (*sd).closure[5].kind == CLOSURE_BSDF_MICROFACET_GGX_GLASS)) { albedo += closure_albedo_rt((*sd).closure[5], wi, true, false); }
        return albedo;
    }

    fn surface_shader_transmission_p(sd: ptr<function, ShadingPoint>) -> vec3<f32> {
        if ((*sd).closure[0].kind == CLOSURE_LEGACY) { return vec3<f32>(1.0); }
        let nc = (*sd).num_closure;
        let wi = (*sd).wi;
        var albedo = vec3<f32>(0.0);
        if (nc > 0u && closure_is_transmission_kind((*sd).closure[0].kind)) { albedo += closure_albedo_rt((*sd).closure[0], wi, false, true); }
        if (nc > 1u && closure_is_transmission_kind((*sd).closure[1].kind)) { albedo += closure_albedo_rt((*sd).closure[1], wi, false, true); }
        if (nc > 2u && closure_is_transmission_kind((*sd).closure[2].kind)) { albedo += closure_albedo_rt((*sd).closure[2], wi, false, true); }
        if (nc > 3u && closure_is_transmission_kind((*sd).closure[3].kind)) { albedo += closure_albedo_rt((*sd).closure[3], wi, false, true); }
        if (nc > 4u && closure_is_transmission_kind((*sd).closure[4].kind)) { albedo += closure_albedo_rt((*sd).closure[4], wi, false, true); }
        if (nc > 5u && closure_is_transmission_kind((*sd).closure[5].kind)) { albedo += closure_albedo_rt((*sd).closure[5], wi, false, true); }
        return albedo;
    }
}

// ------------------------------------------------------------------------------------------------
// 北冥：上游顶替。下面两个函数把着色点转给上游原来的求值与采样（本文件后面的 eval_bsdf_k、pdf_bsdf、sample_bsdf）。
// 带清漆或透射的金属仍在上游顶替里，它的基础高光层走移植闭包的那条接线（Lobes.bm）原样留着；纯金属已经是独立的
// 微表面闭包，不进上游的这几个函数。
// 这一层的写法是试出来的：显卡的着色器编译器会按上下文合并或重排浮点运算，同样的式子换一种组织法（多包一层函数、
// 把两个量合在一个函数里算、按值返回大结构、把除法挪到调用方）就可能换一种运算次序，像素末位随之变化，两块显卡
// 各有各的敏感处。改这里之后要在两台机器上重跑回归基线核对。
//
// 读 legacy 的例外清单（新写的代码不许再加；哪次移植删掉了读者，就顺手从这里划掉）：
//   closure.wgsl     下面两个转接函数；surface_shader_prepare_closures（算上游的 Lobes）；surface_shader_bsdf_eval
//                    （上游顶替转给上游的 pdf_bsdf、eval_bsdf）；surface_shader_emission（发光卡片单面）；bsdf_albedo 与
//                    surface_shader_denoising_albedo（上游顶替取上游的底色）；
//   shader.wgsl      shader_eval_inputs（留下上游的 Surface）；shader_setup_closures（发光卡片没有闭包）。
//   light.wgsl       local_lights（两处问「是不是两面受光」two_sided，候选权重的余弦用上游的着色法线）；
//                    direct_light（发光体采样用上游的着色法线，并问 two_sided）。归做灯的人删。
// 另有直接读材质记录（Material）的已知例外，都是上游留下的。求交一侧：镂空测试 alpha_pass（shader.wgsl）、阴影穿玻璃
// glass_at（intersect.wgsl）、硬件求交的 cutout（trace_hw.wgsl）。灯光一侧读发光三角的材质：emitter_radiance、emitter_sel、
// emit_mis、sample_emitter、sample_emitter_ris（light.wgsl），归做灯的人。还有给材质函数备输入的 mat_in_at（shader.wgsl）。

// 上游的灯光函数专用的求值：方向 `wo` 上 BSDF 乘余弦的值，与这次求值里高光占的份额（逐通道）。
// `k`：上游每盏灯的高光倍率，只对上游顶替的闭包有效（移植的闭包不认它）。新写的代码不许调；灯移植完后删。
// 移植的闭包走 surface_shader_bsdf_eval（全部闭包求和，条文「三条线之间的分工」里点名的例外），在这里多查一次几何法线：
// 上游的灯光函数靠求值为 0 来丢掉几何面背后的灯（Cycles 的求值有意不查）。高光份额是光泽那一份占的比例。
// 不带概率密度：试过在这里一并算（上游的 pdf_bsdf），苹果显卡上有玻璃的场景像素末位会变。要密度的地方
// 经 surface_shader_bsdf_eval（上游顶替在那里直接调上游的 pdf_bsdf）。
struct BsdfEvalLegacy { eval: vec3<f32>, spec_frac: vec3<f32> };

fn surface_shader_bsdf_eval_legacy(sd: ShadingPoint, wo: vec3<f32>, k: f32) -> BsdfEvalLegacy {
    var r = BsdfEvalLegacy();
    if (sd.closure[0].kind != CLOSURE_LEGACY) {
        if (dot(sd.Ng, wo) > 0.0) {
            let e = surface_shader_bsdf_eval(sd, wo, 0u);
            r.eval = e.sum;
            state.legacy.split_frac = e.glossy / max(e.sum, vec3<f32>(1e-12));
        }
        r.spec_frac = state.legacy.split_frac;
        return r;
    }
    r.eval = eval_bsdf_k(sd.legacy.surface, sd.legacy.lobes, sd.wi, wo, k);
    // （上游把高光份额留在私有量 state.legacy.split_frac 里；值为 0 的方向上它不更新，照旧是上一次的。）
    r.spec_frac = state.legacy.split_frac;
    return r;
}

// 上游顶替专用的采样：方向由上游的 sample_bsdf 定（它自己取随机数，并记下采到的是哪一瓣）。
// 权重照上游原样的式子在这里算（求值除以密度，一步写完）。试过拆成「这里给求值与密度、积分器来除」：
// 英伟达显卡上软件求交的像素末位会变。
fn surface_shader_bsdf_sample_legacy(sd: ShadingPoint) -> BsdfSample {
    var bs = BsdfSample();
    let s = sd.legacy.surface;
    let lb = sd.legacy.lobes;
    let l = sample_bsdf(s, lb, sd.wi);
    // Through smooth glass: a delta lobe (weight tint / its sampling share, no MIS: what lies behind counts in full).
    // Rough glass's transmission has a density like any lobe. Either way the live viewport files the light with
    // the specular, like a reflection.
    let through = has(F_GLASS) && state.legacy.sampled_trans && !lb.rough_t;
    bs.wo = l;
    var pdf = 0.0;
    var wgt = lb.tint / max(lb.p_trans, 1e-6);
    if (through) {
        state.legacy.split_frac = vec3<f32>(1.0);
        bs.label = LABEL_TRANSMIT | LABEL_SINGULAR;
    } else {
        pdf = pdf_bsdf(s, lb, sd.wi, l);
        wgt = eval_bsdf(s, lb, sd.wi, l) / max(pdf, 1e-20);
        if (state.legacy.sampled_trans) {
            bs.label = LABEL_TRANSMIT | LABEL_GLOSSY;
        } else if (state.legacy.sampled_spec) {
            bs.label = LABEL_REFLECT | LABEL_GLOSSY;
        } else {
            bs.label = LABEL_REFLECT | LABEL_DIFFUSE;
        }
    }
    bs.pdf = pdf;
    bs.weight = wgt;
    bs.sampled_roughness = vec2<f32>(s.roughness);
    bs.eta = 1.0;
    return bs;
}

// ------------------------------------------------------------------------------------------------
// BSDF (UE DefaultLit)

fn energy_lookup(roughness: f32, nov: f32) -> vec2<f32> {
    let x = clamp(nov * 31.0, 0.0, 31.0);
    let y = clamp(roughness * 31.0, 0.0, 31.0);
    let x0 = u32(floor(x)); let y0 = u32(floor(y));
    let x1 = min(x0 + 1u, 31u); let y1 = min(y0 + 1u, 31u);
    let fx = x - f32(x0); let fy = y - f32(y0);
    let a = mix(lut(x0, y0), lut(x1, y0), fx);
    let b = mix(lut(x0, y1), lut(x1, y1), fx);
    return mix(a, b, fy);
}

fn lut(x: u32, y: u32) -> vec2<f32> {
    let i = y * 32u + x;
    let v = energy_at(i / 2u);
    return select(v.xy, v.zw, (i & 1u) == 1u);
}

// Base layer: diffuse + GGX specular (e_spec: the specular's directional albedo; kd: what it leaves the diffuse
// under it; p_spec: the specular share of the base's samples). Over it a clearcoat (GGX, F0 0.04; the base gets what
// the coat's directional albedo e_coat lets through). Glass: a share of the base is a dielectric interface (below,
// "The dielectric"), the rest keeps the diffuse and the specular. p_coat / p_trans: the coat's and the dielectric's
// shares of all samples.
struct Lobes {
    diffuse: vec3<f32>, f0: vec3<f32>, f90: vec3<f32>, w: vec3<f32>, e_spec: vec3<f32>, kd: vec3<f32>, a2: f32, p_spec: f32,
    coat: f32, coat_alpha: f32, e_coat: f32, p_coat: f32, tint: vec3<f32>, p_trans: f32,
    // The dielectric: its share of the base under the coat x its energy compensation (reflection's factor), `tint`
    // the same x the base colour (transmission's); n(far side) / n(view side); whether its transmission has a density;
    // its directional reflection albedo (before the coat).
    t: f32, eta: f32, rough_t: bool, e_glass: f32,
    // 北冥：基础高光层走 Cycles 移植的金属闭包（bm_eval）
    bm: bool,
};

// ------------------------------------------------------------------------------------------------
// The dielectric (glass): a rough interface between two indices of refraction, Walter et al. 2007 (GGX): light
// reflects off a microfacet or refracts through it by the Fresnel reflectance there, exact (total internal
// reflection is reflection, untinted). Both have a value and a density, so lights are sampled through frosted glass
// and weighed against the BSDF's rays. Below GLASS_DELTA its transmission is a delta lobe (a clear pane: what lies
// behind is seen straight, `through` in the path loop); its reflection keeps the microfacet lobe. Single scattering
// loses energy as the roughness grows (leaving glass at 0.6: a quarter); the whole is scaled by 1 / (R + T) from a
// table (Turquin 2019, as Cycles), P.misc.z of it.
// Not here: the radiance scaling by the indices' ratio squared (as Cycles and glTF's formula: it cancels over a
// closed solid, and a single-sheet pane, which refracts as a solid here, would be scaled once); thin walls;
// absorption by distance.
const GLASS_DELTA: f32 = 0.05; // roughness (RTXPT 0.04, Falcor 0.08)

// Unpolarised Fresnel reflectance: `c` the cosine on the incident side, `eta` = n(far) / n(incident); 1 at total
// internal reflection (Walter eq. 22).
fn fresnel_dielectric(c: f32, eta: f32) -> f32 {
    let g2 = eta * eta - 1.0 + c * c;
    if (g2 <= 0.0) { return 1.0; }
    let g = sqrt(g2);
    let a = (g - c) / (g + c);
    let b = (c * (g + c) - 1.0) / (c * (g - c) + 1.0);
    return 0.5 * a * a * (1.0 + b * b);
}

// Smith's Lambda (GGX) at |cosine| c: g1 = 1 / (1 + Lambda).
fn lambda_ggx(a2: f32, c: f32) -> f32 {
    let c2 = c * c;
    return 0.5 * (sqrt(1.0 + a2 * (1.0 - c2) / max(c2, 1e-8)) - 1.0);
}

// The glass energy table (lib.rs `glass_energy_lut`, `GLASS_E`): R + T of the interface at GLASS_E_MU nodes over
// sqrt(cos), GLASS_E_ROUGH over the roughness, GLASS_E_IOR over sqrt((ior - 1) / (ior + 1)) up to GLASS_E_ZMAX
// (ior 3); entering, then leaving.
const GLASS_E_MU: u32 = 16u;
const GLASS_E_ROUGH: u32 = 16u;
const GLASS_E_IOR: u32 = 8u;
const GLASS_E_ZMAX: f32 = 0.70710678;
// (A select chain: the vec4 indexed by a variable cost the glass scene's trace 1.5 %.)
fn glass_e_at(i: u32) -> f32 {
    let v = glass_energy_at(i / 4u);
    let k = i & 3u;
    return select(select(v.x, v.y, k == 1u), select(v.z, v.w, k == 3u), k >= 2u);
}
// One (roughness, ior, side) row of it at x, between the nodes.
fn glass_e_row(row: u32, x: f32) -> f32 {
    let x0 = u32(x);
    return mix(glass_e_at(row * GLASS_E_MU + x0), glass_e_at(row * GLASS_E_MU + min(x0 + 1u, GLASS_E_MU - 1u)), x - f32(x0));
}
fn glass_energy(nov: f32, roughness: f32, ior: f32, leaving: bool) -> f32 {
    let x = clamp(sqrt(nov), 0.0, 1.0) * f32(GLASS_E_MU - 1u);
    let y = clamp(roughness, 0.0, 1.0) * f32(GLASS_E_ROUGH - 1u);
    let z = clamp(sqrt(max(ior - 1.0, 0.0) / (ior + 1.0)) / GLASS_E_ZMAX, 0.0, 1.0) * f32(GLASS_E_IOR - 1u);
    let y0 = u32(y);
    let y1 = min(y0 + 1u, GLASS_E_ROUGH - 1u);
    let z0 = select(0u, GLASS_E_IOR, leaving) + u32(z);
    let z1 = select(0u, GLASS_E_IOR, leaving) + min(u32(z) + 1u, GLASS_E_IOR - 1u);
    let e0 = mix(glass_e_row(z0 * GLASS_E_ROUGH + y0, x), glass_e_row(z0 * GLASS_E_ROUGH + y1, x), y - f32(y0));
    let e1 = mix(glass_e_row(z1 * GLASS_E_ROUGH + y0, x), glass_e_row(z1 * GLASS_E_ROUGH + y1, x), y - f32(y0));
    return mix(e0, e1, z - floor(z));
}

// Whether lights on both sides of the surface reach it: rough glass.
fn two_sided(lb: Lobes) -> bool { return has(F_GLASS) && lb.rough_t; }

// The dielectric's transmission toward l (the far side; nov, nol: |cosines|) x |n.l|: Walter eq. 21 from the view
// side. `h` = the microfacet normal that refracts v to l, on the shading normal's side.
fn dielectric_t(s: Surface, lb: Lobes, v: vec3<f32>, l: vec3<f32>, nov: f32, nol: f32) -> vec3<f32> {
    if (!lb.rough_t) { return vec3<f32>(0.0); }
    var h = normalize(v + lb.eta * l);
    if (dot(h, s.n) < 0.0) { h = -h; }
    let voh = dot(v, h);
    let loh = dot(l, h);
    if (voh <= 0.0 || loh >= 0.0) { return vec3<f32>(0.0); }
    let den = voh + lb.eta * loh;
    let g2 = 1.0 / (1.0 + lambda_ggx(lb.a2, nov) + lambda_ggx(lb.a2, nol));
    return lb.tint * ((1.0 - fresnel_dielectric(voh, lb.eta)) * d_ggx(lb.a2, max(dot(s.n, h), 0.0)) * g2 * voh * lb.eta * lb.eta * -loh / (nov * max(den * den, 1e-12)));
}

// Density of l under the dielectric's sampling (`sample_bsdf`: a visible microfacet normal, the ray reflected or
// refracted by the Fresnel reflectance there; at the shading normal's for smooth glass), x its share of the samples.
fn pdf_dielectric(s: Surface, lb: Lobes, v: vec3<f32>, l: vec3<f32>) -> f32 {
    let nov = max(dot(s.n, v), 1e-4);
    if (dot(s.n, l) > 0.0) {
        let h = normalize(v + l);
        let voh = max(dot(v, h), 1e-6);
        let f = fresnel_dielectric(select(nov, voh, lb.rough_t), lb.eta);
        return lb.p_trans * f * g1(lb.a2, nov) * d_ggx(lb.a2, max(dot(s.n, h), 0.0)) / (4.0 * nov);
    }
    if (!lb.rough_t) { return 0.0; }
    var h = normalize(v + lb.eta * l);
    if (dot(h, s.n) < 0.0) { h = -h; }
    let voh = dot(v, h);
    let loh = dot(l, h);
    if (voh <= 0.0 || loh >= 0.0) { return 0.0; }
    let den = voh + lb.eta * loh;
    return lb.p_trans * (1.0 - fresnel_dielectric(voh, lb.eta)) * g1(lb.a2, nov) * voh * d_ggx(lb.a2, max(dot(s.n, h), 0.0)) * lb.eta * lb.eta * -loh / (nov * max(den * den, 1e-12));
}

fn lobes(s: Surface, nov: f32) -> Lobes {
    var l: Lobes;
    let t = s.transmission * (1.0 - s.metallic);
    l.diffuse = s.base * (1.0 - s.metallic) * (1.0 - t);
    var f0 = 0.08 * s.specular;
    if (t > 0.0) {
        // Glass: F0 from the index of refraction.
        let r = (s.ior - 1.0) / (s.ior + 1.0);
        f0 = r * r;
    }
    l.f0 = mix(vec3<f32>(f0), s.base, s.metallic);
    l.bm = !LIVE && s.metallic >= 1.0;
    l.f90 = vec3<f32>(clamp(50.0 * l.f0.g, 0.0, 1.0));
    let e = energy_lookup(s.roughness, nov);
    // misc.z = multiple-scattering compensation amount (1 = energy conserving, matches the white furnace).
    l.w = 1.0 + P.misc.z * l.f0 * ((1.0 - e.x) / e.x);
    l.e_spec = l.w * (e.x * l.f0 + e.y * (l.f90 - l.f0));
    l.kd = 1.0 - l.e_spec;
    if (has(F_GLASS) && t > 0.0) {
        // The share that is not the dielectric keeps this specular lobe (the diffuse, 1 - t of it already, under it).
        l.w *= 1.0 - t;
        l.e_spec *= 1.0 - t;
    }
    let r = s.roughness;
    l.a2 = r * r * r * r;
    let ws = dot(l.e_spec, vec3<f32>(0.3, 0.6, 0.1));
    let wd = dot(l.diffuse * l.kd, vec3<f32>(0.3, 0.6, 0.1));
    l.p_spec = clamp(ws / max(ws + wd, 1e-6), 0.05, 1.0);
    if (wd <= 0.0) { l.p_spec = 1.0; }
    l.coat_alpha = 1.0;
    if (has(F_COAT) && s.coat > 0.0) {
        let ec = energy_lookup(s.coat_rough, nov);
        l.coat = s.coat;
        l.e_coat = s.coat * (ec.x * 0.04 + ec.y * 0.96);
        l.coat_alpha = s.coat_rough * s.coat_rough;
    }
    let under = 1.0 - l.e_coat;
    var wt = 0.0;
    if (has(F_GLASS) && t > 0.0) {
        l.eta = select(1.0 / s.ior, s.ior, s.front);
        l.rough_t = s.roughness > GLASS_DELTA && abs(s.ior - 1.0) > 1e-3;
        var comp = 1.0;
        if (l.rough_t) { comp = mix(1.0, 1.0 / glass_energy(nov, s.roughness, s.ior, !s.front), P.misc.z); }
        l.t = t * under * comp;
        l.tint = s.base * l.t;
        l.e_glass = t * fresnel_dielectric(nov, l.eta);
        wt = under * (l.e_glass + (t - l.e_glass) * dot(s.base, vec3<f32>(0.3, 0.6, 0.1)));
    }
    let total = (ws + wd) * under + l.e_coat + wt;
    l.p_coat = l.e_coat / max(total, 1e-6);
    l.p_trans = wt / max(total, 1e-6);
    return l;
}

fn d_ggx(a2: f32, noh: f32) -> f32 {
    let d = (noh * a2 - noh) * noh + 1.0;
    return a2 / (PI * d * d);
}

fn vis_smith_joint_approx(a2: f32, nov: f32, nol: f32) -> f32 {
    let a = sqrt(a2);
    let v = nol * (nov * (1.0 - a) + a);
    let l = nov * (nol * (1.0 - a) + a);
    return 0.5 / max(v + l, 1e-7);
}

fn f_schlick(f0: vec3<f32>, f90: vec3<f32>, voh: f32) -> vec3<f32> {
    let fc = pow(1.0 - voh, 5.0);
    return f0 + (f90 - f0) * fc;
}

// 北冥：金属（metallic = 1，只在离线路径里）的基础高光层是照 Cycles 移植的 GGX 金属闭包（../../shaders/microfacet.wgsl）：
// F82-tint 菲涅耳，底色当 F0，边缘色取白（B = 0）；alpha 照 Cycles 取 roughness 的平方；能量补偿 preserve_energy 由
// energyCompensation（P.misc.z，非 0 即开）开关。ThreeRT 原来的近似可见项、f90 与它自己的能量表在这条路上不参与。
// 闭包的建立要入射方向，Lobes 里只有 nov，所以在求值、密度、采样处现算。
fn bm_closure(s: Surface, v: vec3<f32>) -> F82TintSetup {
    return bsdf_microfacet_setup_fresnel_f82_tint(s.n, v, roughness_to_alpha(s.roughness), s.base, vec3<f32>(1.0), P.misc.z != 0.0);
}

// 求值（已含 cos(n, l)，乘了能量补偿的 darkening）与立体角概率密度
fn bm_eval(s: Surface, v: vec3<f32>, l: vec3<f32>) -> MicrofacetEval {
    let c = bm_closure(s, v);
    var e = bsdf_microfacet_ggx_eval(s.n, v, l, roughness_to_alpha(s.roughness), s.base, c.b, c.energy_scale);
    e.eval *= c.weight;
    return e;
}

// BSDF * NoL with the specular lobe scaled (per-light specular scale)
fn eval_bsdf_k(s: Surface, lb: Lobes, v: vec3<f32>, l: vec3<f32>, k: f32) -> vec3<f32> {
    let nol = dot(s.n, l);
    let nov = max(dot(s.n, v), 1e-4);
    if (two_sided(lb) && nol < 0.0 && dot(s.ng, l) < 0.0) {
        state.legacy.split_frac = vec3<f32>(1.0);
        return dielectric_t(s, lb, v, l, nov, -nol);
    }
    if (nol <= 0.0 || dot(s.ng, l) <= 0.0) { return vec3<f32>(0.0); }
    let h = normalize(v + l);
    let noh = max(dot(s.n, h), 0.0);
    let voh = max(dot(v, h), 0.0);
    let dv = d_ggx(lb.a2, noh) * vis_smith_joint_approx(lb.a2, nov, nol);
    var spec = dv * f_schlick(lb.f0, lb.f90, voh) * lb.w * k;
    if (lb.bm) { spec = bm_eval(s, v, l).eval / nol * k; }
    // (The dielectric's reflection: lb.t holds the coat's share already, so it joins after the coat's layering.)
    var glass = 0.0;
    if (has(F_GLASS) && lb.t > 0.0) { glass = lb.t * fresnel_dielectric(voh, lb.eta) * dv * k; }
    var diff = lb.diffuse * (1.0 / PI) * lb.kd;
    if (has(F_COAT) && lb.coat > 0.0) {
        let ca2 = lb.coat_alpha * lb.coat_alpha;
        let coat = d_ggx(ca2, noh) * vis_smith_joint_approx(ca2, nov, nol) * f_schlick(vec3<f32>(0.04), vec3<f32>(1.0), voh).x * lb.coat * k;
        diff *= 1.0 - lb.e_coat;
        spec = spec * (1.0 - lb.e_coat) + vec3<f32>(coat);
    }
    spec += vec3<f32>(glass);
    state.legacy.split_frac = spec / max(diff + spec, vec3<f32>(1e-12));
    return (diff + spec) * nol;
}

// BSDF * NoL
fn eval_bsdf(s: Surface, lb: Lobes, v: vec3<f32>, l: vec3<f32>) -> vec3<f32> {
    return eval_bsdf_k(s, lb, v, l, 1.0);
}

fn g1(a2: f32, nov: f32) -> f32 {
    return 2.0 * nov / (nov + sqrt(a2 + (1.0 - a2) * nov * nov));
}

fn pdf_bsdf(s: Surface, lb: Lobes, v: vec3<f32>, l: vec3<f32>) -> f32 {
    let nol = dot(s.n, l);
    var pg = 0.0;
    if (has(F_GLASS) && lb.p_trans > 0.0) { pg = pdf_dielectric(s, lb, v, l); }
    if (nol <= 0.0) { return pg; }
    let nov = max(dot(s.n, v), 1e-4);
    let h = normalize(v + l);
    let noh = max(dot(s.n, h), 0.0);
    let voh = max(dot(v, h), 1e-6);
    let dv = g1(lb.a2, nov) * voh * d_ggx(lb.a2, noh) / nov;
    var ps = dv / (4.0 * voh);
    if (lb.bm) { ps = bm_eval(s, v, l).pdf; }
    let pd = nol / PI;
    var pc = 0.0;
    if (has(F_COAT) && lb.coat > 0.0) {
        let ca2 = lb.coat_alpha * lb.coat_alpha;
        pc = g1(ca2, nov) * d_ggx(ca2, noh) / (4.0 * nov);
    }
    // (Smooth glass's transmission is a delta lobe, without a density: its samples only lower the others' share.)
    return pg + lb.p_coat * pc + (1.0 - lb.p_coat - lb.p_trans) * (lb.p_spec * ps + (1.0 - lb.p_spec) * pd);
}

fn basis(n: vec3<f32>) -> mat3x3<f32> {
    let sgn = select(-1.0, 1.0, n.z >= 0.0);
    let a = -1.0 / (sgn + n.z);
    let b = n.x * n.y * a;
    let t = vec3<f32>(1.0 + sgn * n.x * n.x * a, sgn * b, -sgn * n.x);
    let bt = vec3<f32>(b, sgn + n.y * n.y * a, -n.y);
    return mat3x3<f32>(t, bt, n);
}

// Heitz 2018 VNDF sampling (isotropic), returns world-space half vector.
fn sample_vndf(v: vec3<f32>, tbn: mat3x3<f32>, alpha: f32, u1: f32, u2: f32) -> vec3<f32> {
    let vl = transpose(tbn) * v;
    let vh = normalize(vec3<f32>(alpha * vl.x, alpha * vl.y, vl.z));
    let lensq = vh.x * vh.x + vh.y * vh.y;
    let t1 = select(vec3<f32>(1.0, 0.0, 0.0), vec3<f32>(-vh.y, vh.x, 0.0) / sqrt(lensq), lensq > 0.0);
    let t2 = cross(vh, t1);
    let r = sqrt(u1);
    let phi = 2.0 * PI * u2;
    let p1 = r * cos(phi);
    var p2 = r * sin(phi);
    let s = 0.5 * (1.0 + vh.z);
    p2 = (1.0 - s) * sqrt(1.0 - p1 * p1) + s * p2;
    let nh = p1 * t1 + p2 * t2 + sqrt(max(0.0, 1.0 - p1 * p1 - p2 * p2)) * vh;
    let hl = normalize(vec3<f32>(alpha * nh.x, alpha * nh.y, max(0.0, nh.z)));
    return tbn * hl;
}

// A direction by the BSDF's lobes (`pdf_bsdf` its density; which lobe: state.legacy.sampled_spec, state.legacy.sampled_trans). The zero vector:
// no sample (every value and density of it is 0).
fn sample_bsdf(s: Surface, lb: Lobes, v: vec3<f32>) -> vec3<f32> {
    let tbn = basis(s.n);
    let r = rng4(rng_legacy(D_BSDF));
    state.legacy.sampled_trans = false;
    if (has(F_COAT) || has(F_GLASS)) {
        let u = r.x;
        if (u < lb.p_coat) {
            state.legacy.sampled_spec = true;
            return reflect(-v, sample_vndf(v, tbn, lb.coat_alpha, r.z, r.w));
        }
        if (u < lb.p_coat + lb.p_trans) {
            // The dielectric: a visible microfacet normal; reflected off it, or refracted through it (smooth glass:
            // through the shading normal), by the Fresnel reflectance there.
            let h = sample_vndf(v, tbn, s.roughness * s.roughness, r.z, r.w);
            var m = s.n;
            if (lb.rough_t) { m = h; }
            let t = refract(-v, m, 1.0 / lb.eta);
            state.legacy.sampled_spec = u - lb.p_coat < fresnel_dielectric(max(dot(v, m), 1e-4), lb.eta) * lb.p_trans || all(t == vec3<f32>(0.0));
            // A ray reflected under the surface, or refracted and still above it, is one the microfacets' masking
            // stops: no sample.
            if (state.legacy.sampled_spec) {
                let rl = reflect(-v, h);
                return select(rl, vec3<f32>(0.0), dot(rl, s.n) <= 0.0);
            }
            state.legacy.sampled_trans = true;
            return select(t, vec3<f32>(0.0), dot(t, s.n) >= 0.0);
        }
    }
    state.legacy.sampled_spec = r.y < lb.p_spec;
    if (state.legacy.sampled_spec && lb.bm) {
        let c = bm_closure(s, v);
        let m = bsdf_microfacet_ggx_sample(s.n, s.ng, v, roughness_to_alpha(s.roughness), s.base, c.b, c.energy_scale, r.zw);
        return select(vec3<f32>(0.0), m.wo, m.label != LABEL_NONE);
    }
    if (state.legacy.sampled_spec) {
        let h = sample_vndf(v, tbn, s.roughness * s.roughness, r.z, r.w);
        return reflect(-v, h);
    }
    let rr = sqrt(r.z);
    let phi = 2.0 * PI * r.w;
    return tbn * vec3<f32>(rr * cos(phi), rr * sin(phi), sqrt(max(0.0, 1.0 - rr * rr)));
}
