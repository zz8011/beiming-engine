// 源自 ThreeRT（github.com/meshy-dev/ThreeRT）固定提交 c946cc96bdb08979224e851a7fc67a066b1b456b 的 renderer/shaders/pathtrace.wgsl（北冥按阶段分出的一段：灯光），MIT 许可，版权人 Meshy LLC（2026）。这个文件北冥有没有改过、改了什么，见 ../PROVENANCE.md，许可全文见 ../LICENSE-upstream.txt。
// Buckets of the emitter CDF's guide table (lib.rs EMITTER_GUIDE).
const EMITTER_GUIDE: u32 = 65536u;

fn emitter_guide(k: u32) -> u32 {
    return bitcast<u32>(emitter_at(P.counts.y + k / 4u)[k % 4u]);
}

// One emitter CDF entry: the first whose cumulative weight is not below u. The guide table bounds the binary search to
// u's bucket (u * EMITTER_GUIDE is exact for the 24-bit u), which holds the same entry a search over the whole CDF
// finds. Requires counts.y > 0.
fn emitter_pick_u(u: f32) -> vec4<f32> {
    let k = min(u32(u * f32(EMITTER_GUIDE)), EMITTER_GUIDE - 1u);
    var lo = emitter_guide(k);
    var hi = emitter_guide(k + 1u);
    while (lo < hi) {
        let mid = (lo + hi) / 2u;
        if (emitter_at(mid).y < u) { lo = mid + 1u; } else { hi = mid; }
    }
    return emitter_at(min(lo, P.counts.y - 1u));
}

// Light tree (ltree.rs): nodes after the CDF in `emitters`, one vec4 each: pack2x16float(centre x, y),
// pack2x16float(centre z, radius), power, child word (the left child, the right one follows it; or LT_LEAF |
// (count - 1) << 29 | its first entry). The tree's emitters come first in the CDF in leaf order, the moving ones after
// them (from entry P.ltree.y).
const LT_LEAF: u32 = 0x80000000u;
const LT_PATH_BITS: u32 = 26u;
// A_FAR_EMITTERS: tree nodes wholly farther than this (m) from the shading point are not proposed. A city's emitters
// are mostly that far from any one point: Tokyo's aerial view traces in 4.7 ms with the cut, 9.2 without.
const LT_FAR: f32 = 120.0;

fn lt_on() -> bool { return P.ltree.w > 0.5; }


// Importance of a tree node seen from x on a surface with normal n (n = 0: no hemisphere, a fog point): power x the
// best cosine any point of its sphere can have at x / max(distance², radius²).
fn lt_imp(nd: vec4<f32>, x: vec3<f32>, n: vec3<f32>) -> f32 {
    let cxy = unpack2x16float(bitcast<u32>(nd.x));
    let czr = unpack2x16float(bitcast<u32>(nd.y));
    let dv = vec3<f32>(cxy, czr.x) - x;
    let d2 = dot(dv, dv);
    let r2 = czr.y * czr.y;
    var cb = 1.0;
    if (d2 > r2 && dot(n, n) > 0.0) {
        let inv = inverseSqrt(d2);
        let cos_t = dot(n, dv) * inv;
        let sin_b = czr.y * inv;
        let cos_b = sqrt(max(1.0 - sin_b * sin_b, 0.0));
        if (cos_t < cos_b) {
            cb = max(cos_t * cos_b + sqrt(max(1.0 - cos_t * cos_t, 0.0)) * sin_b, 0.0);
        }
    }
    // A_FAR_EMITTERS: nodes wholly farther than LT_FAR from x are not proposed (their light comes by BSDF rays,
    // emit_mis weighs them 1): shadow rays across a city cost more than the light they find.
    if (approx(A_FAR_EMITTERS) && d2 > (LT_FAR + czr.y) * (LT_FAR + czr.y)) { return 0.0; }
    return nd.z * cb / max(d2, r2);
}

// A CDF entry by power within entries [lo, hi) (cumulative p0 .. p1): one guide-table lookup.
fn emitter_pick_range(lo: u32, hi: u32, r: f32) -> vec4<f32> {
    let p0 = select(0.0, emitter_at(max(lo, 1u) - 1u).y, lo > 0u);
    let p1 = emitter_at(hi - 1u).y;
    let u = min(p0 + r * (p1 - p0), p1);
    let k = min(u32(u * f32(EMITTER_GUIDE)), EMITTER_GUIDE - 1u);
    var l = emitter_guide(k);
    var h = emitter_guide(k + 1u);
    while (l < h) {
        let mid = (l + h) / 2u;
        if (emitter_at(mid).y < u) { l = mid + 1u; } else { h = mid; }
    }
    return emitter_at(clamp(l, lo, hi - 1u));
}

// An emitter entry for a point x (normal n), its selection probability `p` and its weight `w` (area x luminance x
// power, as the CDF weighs). With the tree: the moving emitters by power with probability P.ltree.z, else the tree
// descended by importance to a leaf, and one of its few entries by weight. Without it: the CDF entry (p = weight /
// total).
struct EPick { e: vec4<f32>, p: f32, w: f32 };

fn emitter_draw(x: vec3<f32>, n: vec3<f32>, rd: u32) -> EPick {
    let r3 = rng3(rd);
    if (!lt_on()) {
        let e = emitter_pick_u(r3.x);
        return EPick(e, e.z / P.misc.y, e.z);
    }
    if (r3.x < P.ltree.z) {
        let e = emitter_pick_range(bitcast<u32>(P.ltree.y), P.counts.y, r3.y);
        return EPick(e, e.z / P.misc.y, e.z);
    }
    var p = 1.0 - P.ltree.z;
    var u = r3.y;
    var w = bitcast<u32>(lt_node(0u).w);
    for (var k = 0u; k <= LT_PATH_BITS && (w & LT_LEAF) == 0u; k++) {
        let l = lt_node(w);
        let r = lt_node(w + 1u);
        let il = lt_imp(l, x, n);
        let ir = lt_imp(r, x, n);
        if (!(il + ir > 0.0)) { return EPick(vec4<f32>(0.0), 0.0, 0.0); }
        let pl = il / (il + ir);
        if (u < pl) { w = bitcast<u32>(l.w); p *= pl; u = u / pl; } else { w = bitcast<u32>(r.w); p *= 1.0 - pl; u = (u - pl) / (1.0 - pl); }
        u = clamp(u, 0.0, 0.99999994);
    }
    if ((w & LT_LEAF) == 0u) { return EPick(vec4<f32>(0.0), 0.0, 0.0); }
    let lo = w & 0x1fffffffu;
    let hi = lo + ((w >> 29u) & 3u) + 1u;
    var wsum = 0.0;
    for (var j = lo; j < hi; j++) { wsum += emitter_at(j).z; }
    var t = r3.z * wsum;
    var e = emitter_at(hi - 1u);
    for (var j = lo; j < hi; j++) {
        let c = emitter_at(j);
        if (t < c.z) { e = c; break; }
        t -= c.z;
    }
    return EPick(e, p * e.z / wsum, e.z);
}

// With the tree: the probability that emitter_draw(x, n) picks emitter `ei` (`em`; `a`: its attributes,
// `emitter_attrs`), the same choices down its path (its code; 0: picked by its share of power).
fn emitter_sel(ei: u32, em: EmitterTri, a: TriAttr, x: vec3<f32>, n: vec3<f32>) -> f32 {
    let code = em.code & ~EMITTER_MOVES;
    if (code == 0u) {
        if (P.misc.y <= 0.0) { return 0.0; }
        var area = 0.5 * length(cross(em.e1, em.e2));
        if (has(F_PEMIT) && a.x.z > 0.0) { area = a.x.z; }
        return luminance(material_at(bitcast<u32>(a.uv.w)).emissive.rgb) * obj_power(a) * area / P.misc.y;
    }
    let depth = (code >> LT_PATH_BITS) - 1u;
    var p = 1.0 - P.ltree.z;
    var w = bitcast<u32>(lt_node(0u).w);
    for (var k = 0u; k < depth; k++) {
        let l = lt_node(w);
        let r = lt_node(w + 1u);
        let il = lt_imp(l, x, n);
        let ir = lt_imp(r, x, n);
        if (!(il + ir > 0.0)) { return 0.0; }
        let right = (code >> k) & 1u;
        p *= select(il, ir, right == 1u) / (il + ir);
        w = bitcast<u32>(select(l.w, r.w, right == 1u));
    }
    let lo = w & 0x1fffffffu;
    let hi = lo + ((w >> 29u) & 3u) + 1u;
    var wsum = 0.0;
    var we = 0.0;
    for (var j = lo; j < hi; j++) {
        let c = emitter_at(j);
        wsum += c.z;
        if (bitcast<u32>(c.x) == ei) { we = c.z; }
    }
    return p * we / wsum;
}

// ------------------------------------------------------------------------------------------------
// Environment

fn env_uv(d: vec3<f32>) -> vec2<f32> {
    let u = atan2(d.x, -d.z) / (2.0 * PI) + 0.5;
    let v = acos(clamp(d.y, -1.0, 1.0)) / PI;
    return vec2<f32>(u, v);
}

fn env_radiance(d: vec3<f32>) -> vec3<f32> {
    if (P.env.x < 0.5) { return P.sky_color.rgb; }
    return textureSampleLevel(env_tex, samp, env_uv(d), 0.0).rgb;
}

fn env_pdf(d: vec3<f32>) -> f32 {
    if (P.env.x < 0.5) { return 1.0 / (4.0 * PI); }
    let w = u32(P.env.y); let h = u32(P.env.z);
    let uv = env_uv(d);
    let x = min(u32(uv.x * f32(w)), w - 1u);
    let y = min(u32(uv.y * f32(h)), h - 1u);
    // 北冥：前一格的下标先夹到不小于 0 再读。select 的两个参数都会求值：第 0 行、第 0 列时 y - 1u 绕成 0xffffffff，
    // 内核不带越界检查，那是一次读到缓冲外面的访问（读回来的数虽然不用）。原先只有 strict 的那一份夹，现在都夹
    let row_p = env_cdf_at(y) - select(0.0, env_cdf_at(max(y, 1u) - 1u), y > 0u);
    let base = h + y * w;
    let col_p = env_cdf_at(base + x) - select(0.0, env_cdf_at(base + max(x, 1u) - 1u), x > 0u);
    let sin_t = sin((f32(y) + 0.5) / f32(h) * PI);
    return row_p * col_p * f32(w) * f32(h) / (2.0 * PI * PI * max(sin_t, 1e-4));
}

fn lower_bound(start: u32, count: u32, x: f32) -> u32 {
    var lo = 0u;
    var hi = count;
    while (lo < hi) {
        let mid = (lo + hi) / 2u;
        if (env_cdf_at(start + mid) < x) { lo = mid + 1u; } else { hi = mid; }
    }
    return min(lo, count - 1u);
}

fn sample_env(rd: u32) -> vec3<f32> {
    let u4 = rng4(rd);
    if (P.env.x < 0.5) {
        let z = 1.0 - 2.0 * u4.x;
        let r = sqrt(max(0.0, 1.0 - z * z));
        let phi = 2.0 * PI * u4.y;
        return vec3<f32>(r * cos(phi), z, r * sin(phi));
    }
    let w = u32(P.env.y); let h = u32(P.env.z);
    let y = lower_bound(0u, h, u4.x);
    let x = lower_bound(h + y * w, w, u4.y);
    let u = (f32(x) + u4.z) / f32(w);
    let v = (f32(y) + u4.w) / f32(h);
    let theta = v * PI;
    let phi = (u - 0.5) * 2.0 * PI;
    return vec3<f32>(sin(theta) * sin(phi), cos(theta), -sin(theta) * cos(phi));
}

// What a BSDF-sampled ray (solid-angle pdf `pdf`; 0 = the camera ray, no MIS) that left the scene brings back: the
// environment and the directional lights' disks, MIS-weighted against their sampling in `direct_light`.
fn sky_mis(d: vec3<f32>, pdf: f32) -> vec3<f32> {
    // three.js scene.background: what camera rays (and paths bent straight through glass) see where nothing is.
    if (has(F_BACKGROUND) && pdf <= 0.0) { return P.background.rgb; }
    var wgt = 1.0;
    // （PATH_RAY_MIS_SKIP：上一次弹射是奇异的一瓣，照 Cycles 的 light_sample_mis_weight_forward_background（light/sample.h:582）取权重 1。）
    if (pdf > 0.0 && P.counts2.y != 0u && (state.flag & PATH_RAY_MIS_SKIP) == 0u) {
        wgt = power_heuristic(pdf, env_pdf(d));
    }
    var c = env_radiance(d) * wgt;
    if (has(F_AERIAL) && pdf <= 0.0) { c = aerial_light(d); }
    return c;
}

// 北冥：材质采样的射线（概率密度 pdf > 0，不是相机射线）逃逸时落进的平行光的盘：照 Cycles 的 integrate_sun_lights
// （kernel/integrator/shade_background.h:169-246）逐盏算，只认做多重重要性采样的灯（张角大于 0），求值照
// sun_light_eval_from_intersection（../../shaders/area_light.wgsl），权重照 light_sample_mis_weight_forward_distant
// （PATH_RAY_MIS_SKIP 时取 1），逐盏写进颜色与它的灯组（film_add_forward）。半角与概率密度由记录里的 one_minus_cosangle 现算
// （宿主 scene/light.cpp 存 sun.angle、sun.pdf，这里少存两格）。
fn sun_disks(d: vec3<f32>, pdf: f32) {
    let receiver = light_receiver_set(state.mis_ray_object);
    for (var i = 0u; i < P.counts2.x; i++) {
        let li = light_at(i);
        if ((li.cy.w & SHADER_USE_MIS) == 0u || !light_linked(li, receiver)) { continue; }
        let one_minus_cosangle = bitcast<f32>(li.cy.y);
        let angle = 2.0 * safe_asinf(sqrt(0.5 * one_minus_cosangle));
        let e = sun_light_eval_from_intersection(li.dir.xyz, angle, bitcast<f32>(li.cy.x), M_1_2PI_F / one_minus_cosangle, d);
        if (e.eval_fac == 0.0) { continue; }
        let c = li.color.rgb * e.eval_fac;
        if (all(c == vec3<f32>(0.0))) { continue; }
        film_add_forward(c * select(power_heuristic(pdf, e.pdf), 1.0, (state.flag & PATH_RAY_MIS_SKIP) != 0u), light_lightgroup(li));
    }
}

// What light sampling reads of an emitter's attributes (UVs, material, object, texel density), as shading has them
// at a hit of it: its triangle's, with its instance's object and texture LOD offset if it has one. (Not the normals
// and the tangent, which stay the mesh's: a light sample reads none, and placing them is work a sample.)
fn emitter_attrs(em: EmitterTri) -> TriAttr {
    var a = tri_attr(em.tri);
    if (has(F_INST) && em.inst != NO_INST) { a.x = inst_x(instance_at(em.inst).info, a.x); }
    return a;
}

// MIS weight of emission that a BSDF-sampled ray (pdf `pdf`) hit, against emitter sampling in `direct_light`.
// Without sampled emitters (only material functions emit, e.g. facade windows) the BSDF ray is the only estimator.
// It weighs by emitted power alone, as emitter sampling's MIS does with or without light LOD (sample_emitter_ris).
fn emit_mis(hit: Hit, d: vec3<f32>, pdf: f32) -> f32 {
    // Procedural surfaces are not light-sampled (no emitter entries): the BSDF ray is the only estimator.
    if (is_proc(hit) || P.counts.y == 0u) { return 1.0; }
    // The hit triangle's emitter: its attributes' x.w is the entry + 1 (0: it is not light-sampled), counted from its
    // instance's first entry (the record's n2.w) when an instance places it.
    var entry = bitcast<u32>(tri_attr(hit.tri).x.w);
    if (entry == 0u) { return 1.0; }
    if (has(F_INST) && hit.inst != NO_INST) { entry += bitcast<u32>(instance_at(hit.inst).n2.w); }
    let em = emitter_tri_at(entry - 1u);
    let ha = emitter_attrs(em);
    let cr = cross(em.e1, em.e2);
    let area = 0.5 * length(cr);
    let cos_l = abs(dot(normalize(cr), d));
    if (lt_on()) {
        // The light tree's pmf where the ray left (the vertex that sampled emitters), per area of the hit triangle.
        let sel = emitter_sel(entry - 1u, em, ha, state.mis_origin_P, state.legacy.mis_n);
        if (!(sel > 0.0)) { return 1.0; }
        return power_heuristic(pdf, sel / max(area, 1e-12) * hit.t * hit.t / max(cos_l, 1e-6));
    }
    if (P.misc.y <= 0.0 || emitter_culled(em)) { return 1.0; }
    let mat = material_at(bitcast<u32>(ha.uv.w));
    let pdf_a = luminance(mat.emissive.rgb) * obj_power(ha) / P.emit_power.x;
    let pdf_w = pdf_a * hit.t * hit.t / max(cos_l, 1e-6);
    if (!has(F_PEMIT) || ha.x.z == 0.0) { return power_heuristic(pdf, pdf_w); }
    // Particles (x.z > 0): a nominal area is what the CDF weighed them by, the point is uniform over the actual area.
    // (Those without one, x.z < 0, are not light-sampled: no entry.)
    return power_heuristic(pdf, pdf_w * ha.x.z / max(area, 1e-12));
}

// Light LOD factor of an emitter (lib.rs emitter_lod): the emitter CDF's weights carry it, so every pdf of an
// emitter point does too. Moving ones have none (lib.rs EmitterTri::moves).
fn emitter_lod(em: EmitterTri) -> f32 {
    if (P.light_lod.w <= 0.0 || (em.code & EMITTER_MOVES) != 0u) { return 1.0; }
    let c = em.v0 + (em.e1 + em.e2) / 3.0;
    let k = P.light_lod.w / max(distance(c, P.light_lod.xyz), P.light_lod.w);
    return k * k;
}

// Live: emitters farther than P.emit_power.y from the light LOD's reference are never proposed (lib.rs emitter_lod),
// so BSDF rays that hit them keep their whole light (emit_mis), unless they lie in the view cone (P.lod_view) within
// P.emit_power.z: those light what the camera sees. The same centroid and test as lib.rs EmitterCull::culls.
fn emitter_culled(em: EmitterTri) -> bool {
    if (P.emit_power.y <= 0.0 || P.light_lod.w <= 0.0) { return false; }
    if ((em.code & EMITTER_MOVES) != 0u) { return false; }
    let c = em.v0 + (em.e1 + em.e2) / 3.0;
    let d = distance(c, P.light_lod.xyz);
    if (d <= P.emit_power.y) { return false; }
    return !(d <= P.emit_power.z && dot(c - P.light_lod.xyz, P.lod_view.xyz) >= P.lod_view.w * d);
}

// ------------------------------------------------------------------------------------------------
// Direct lighting (NEE)

// pdf：北冥的矩形纯光的立体角概率密度，给多重重要性采样用；别的灯是 0（不做）
struct LS { c: vec3<f32>, l: vec3<f32>, sl: vec3<f32>, dist: f32, pdf: f32 };

// 北冥：矩形纯光（不画卡片的那种）在离线路径里走照 Cycles 移植的球面矩形采样（../../shaders/area_light.wgsl），并和材质采样
// 做多重重要性采样：光源一侧见 direct_light（上游顶替的闭包是 local_lights），材质一侧见 bm_rect_hits（两边用同一对概率密度，权重和为 1）。
// 灯的参数换成 Cycles KernelLight 的写法：单位轴、全长、面积的倒数（大于 0 表示矩形）。
struct BmRect { u: vec3<f32>, len_u: f32, v: vec3<f32>, len_v: f32, invarea: f32 };

fn bm_rect(li: Light) -> BmRect {
    let hu = length(li.ext.xyz);
    let u = li.ext.xyz / hu;
    let len_u = 2.0 * hu;
    let len_v = 2.0 * li.dir.w;
    return BmRect(u, len_u, normalize(cross(li.dir.xyz, u)), len_v, 1.0 / (len_u * len_v));
}

// 灯的强度（Cycles 的 strength，还没乘 eval_fac）。ThreeRT 的 color 是辐亮度（nits）；Cycles 的
// eval_fac = 1 / (π·面积) 把强度当总辐射通量，所以强度取 color·π·面积，乘上 eval_fac 正好是 color。
// 上游的挡光板（贴着灯面 ±0.04 的 smoothstep）与衰减范围不乘：Cycles 的矩形灯不聚拢（spread 180°）时没有这两项。
fn bm_rect_le(li: Light, r: BmRect) -> vec3<f32> {
    return li.color.rgb * (PI / r.invarea);
}

// 从 x 采样矩形纯光：c = 辐亮度 × eval_fac / 立体角概率密度（接收端的 BSDF·cos 由调用方乘）
fn bm_rect_sample(li: Light, x: vec3<f32>, u: vec2<f32>) -> LS {
    let r = bm_rect(li);
    let ls = area_light_sample(u, x, li.pos.xyz, r.u, r.len_u, r.v, r.len_v, li.dir.xyz, r.invarea);
    if (!ls.ok || !(ls.pdf > 0.0)) { return LS(vec3<f32>(0.0), vec3<f32>(0.0, 1.0, 0.0), vec3<f32>(0.0, 1.0, 0.0), 0.0, 0.0); }
    return LS(bm_rect_le(li, r) * (ls.eval_fac / ls.pdf), ls.D, ls.D, ls.t, ls.pdf);
}

// 北冥：本地灯多于 RIS_EXACT 盏（F_MANY_LOCAL）时，光源一侧每个着色点只挑一盏本地灯（direct_light、均质体积的直接光）。灯的
// 功率不全相同时，宿主在本地灯记录的 x.w 里写按功率的累积分布（lib.rs `lamp_pick_cdf`：到这一盏为止的份额，最后一盏是 1），按它挑，
// 补偿乘挑中概率的倒数；这个概率同时乘进两侧多重重要性采样的权重：光源一侧的密度乘它，材质一侧的射线打中这盏灯时灯一侧的密度同样
// 乘它（Cycles 把选灯概率并进光源一侧的密度，light/sample.h 的 light_sample_mis_weight_nee 与 _forward_lamp），两侧权重之和仍是 1。
// 上游顶替的闭包光源一侧不挑灯（local_lights），它的权重同样乘这个概率，材质一侧就不用分辨上一个着色点走的哪一路。
// 功率全相同、盏数不多等情形（lib.rs `lamp_pick_cdf`）x.w 全是 0：均匀挑，两侧的密度都不乘，与按功率挑之前逐位相同。
fn lamp_pick_on() -> bool {
    return has(F_MANY_LOCAL) && light_at(P.counts.x - 1u).x.w > 0.0;
}

// 按功率挑时第 i 盏本地灯被挑中的概率：它与前一盏的累积分布之差（第一盏本地灯前面是 0；用分支不用 select，select 两边都求值，
// 没有平行光时第 0 盏会去读第 0xffffffff 盏）
fn lamp_pick_share(i: u32) -> f32 {
    let c = light_at(i).x.w;
    if (i == P.counts2.x) { return c; }
    return c - light_at(i - 1u).x.w;
}

// 按功率挑：累积分布第一个大于 r 的那一盏（r 在 [0, 1) 里，最后一盏是 1；份额是 0 的灯挑不到）
fn lamp_pick(r: f32) -> u32 {
    var lo = P.counts2.x;
    var hi = P.counts.x - 1u;
    while (lo < hi) {
        let mid = (lo + hi) / 2u;
        if (r < light_at(mid).x.w) { hi = mid; } else { lo = mid + 1u; }
    }
    return lo;
}

// 第 i 盏本地灯在多重重要性采样权重里乘的挑中概率：按功率挑时是它的份额，否则是 1。路径在这个顶点之后不再按材质采样
// （到了弹射上限：last_direct 的最后一个表面顶点、均质体积在上限那一次弹射）时，材质一侧没有射线来补，权重里不乘它，与均匀挑
// 的期望相同（照旧也只有光源一侧，乘了会让这一处的光多丢）
fn lamp_pick_mis(i: u32) -> f32 {
    if (lamp_pick_on() && state.bounce < P.counts.z) { return lamp_pick_share(i); }
    return 1.0;
}

// 表面顶点按材质采样的方向 d（立体角概率密度 pdf_b）在 t_hit 之前打到的矩形纯光：照 Cycles 的 integrate_light_forward
// （kernel/integrator/shade_light.h:19-76）逐盏算，只认做多重重要性采样的灯（light.h:260），权重照
// light_sample_mis_weight_forward_lamp（light/sample.h:522-560；选灯概率同光源一侧：按功率挑灯时灯一侧的密度乘挑中概率，见
// lamp_pick_on，否则按 1），逐盏写进颜色与灯组（film_add_forward）。
// o 是着色点本身，不是沿法线挪开之后的射线起点：光源采样一侧从着色点本身算，两侧要用同一个点。
// 灯不挡光，射线照常往前走；不投影的灯在光源一侧不查遮挡，这一侧也不查。
fn bm_rect_hits(o: vec3<f32>, d: vec3<f32>, t_hit: f32, pdf_b: f32) {
    let receiver = light_receiver_set(state.mis_ray_object);
    let pick_on = lamp_pick_on();
    for (var i = P.counts2.x; i < P.counts.x; i++) {
        let li = light_at(i);
        if (u32(li.pos.w) != 3u || all(li.color.rgb <= vec3<f32>(0.0)) || (li.cy.w & SHADER_USE_MIS) == 0u || !light_linked(li, receiver)) { continue; }
        let r = bm_rect(li);
        let h = area_light_intersect(o, d, 0.0, select(t_hit, INF, li.ext.w < 0.5), li.pos.xyz, r.u, r.len_u, r.v, r.len_v, li.dir.xyz, r.invarea);
        if (!h.hit) { continue; }
        var e = area_light_eval_from_intersection(o, d, h.t, li.pos.xyz, r.u, r.len_u, r.v, r.len_v, li.dir.xyz, r.invarea);
        if (!(e.pdf > 0.0)) { continue; }
        if (pick_on) { e.pdf *= lamp_pick_share(i); }
        // （PATH_RAY_MIS_SKIP 时照 Cycles 取权重 1）
        let w = select(power_heuristic(pdf_b, e.pdf), 1.0, (state.flag & PATH_RAY_MIS_SKIP) != 0u);
        film_add_forward(bm_rect_le(li, r) * e.eval_fac * w, light_lightgroup(li));
    }
}

// 北冥：N2a 透明穿透（光滑薄壁玻璃）后带下界 t_min 的矩形纯光前向命中，避免重复计入透明面之前已测过的灯
@if(n2_closures) fn bm_rect_hits_range(o: vec3<f32>, d: vec3<f32>, t_min: f32, t_hit: f32, pdf_b: f32) {
    let receiver = light_receiver_set(state.mis_ray_object);
    let pick_on = lamp_pick_on();
    for (var i = P.counts2.x; i < P.counts.x; i++) {
        let li = light_at(i);
        if (u32(li.pos.w) != 3u || all(li.color.rgb <= vec3<f32>(0.0)) || (li.cy.w & SHADER_USE_MIS) == 0u || !light_linked(li, receiver)) { continue; }
        let r = bm_rect(li);
        let h = area_light_intersect(o, d, t_min, select(t_hit, INF, li.ext.w < 0.5), li.pos.xyz, r.u, r.len_u, r.v, r.len_v, li.dir.xyz, r.invarea);
        if (!h.hit) { continue; }
        var e = area_light_eval_from_intersection(o, d, h.t, li.pos.xyz, r.u, r.len_u, r.v, r.len_v, li.dir.xyz, r.invarea);
        if (!(e.pdf > 0.0)) { continue; }
        if (pick_on) { e.pdf *= lamp_pick_share(i); }
        let mis_w = select(power_heuristic(pdf_b, e.pdf), 1.0, (state.flag & PATH_RAY_MIS_SKIP) != 0u);
        film_add_forward(bm_rect_le(li, r) * e.eval_fac * mis_w, light_lightgroup(li));
    }
}

// 北冥：均质体积段内带分段 RGB Beer-Lambert 衰减的矩形纯光前向命中（与体积直接光严格配对 MIS）
@if(n2_vol_homo) fn bm_rect_hits_range_vol(o: vec3<f32>, d: vec3<f32>, t_min: f32, t_hit: f32, pdf_b: f32, sigma_t: vec3<f32>, d_orig: f32) {
    let receiver = light_receiver_set(state.mis_ray_object);
    let pick_on = lamp_pick_on();
    for (var i = P.counts2.x; i < P.counts.x; i++) {
        let li = light_at(i);
        if (u32(li.pos.w) != 3u || all(li.color.rgb <= vec3<f32>(0.0)) || (li.cy.w & SHADER_USE_MIS) == 0u || !light_linked(li, receiver)) { continue; }
        let r = bm_rect(li);
        let h = area_light_intersect(o, d, t_min, select(t_hit, INF, li.ext.w < 0.5), li.pos.xyz, r.u, r.len_u, r.v, r.len_v, li.dir.xyz, r.invarea);
        if (!h.hit) { continue; }
        var e = area_light_eval_from_intersection(o, d, h.t, li.pos.xyz, r.u, r.len_u, r.v, r.len_v, li.dir.xyz, r.invarea);
        if (!(e.pdf > 0.0)) { continue; }
        if (pick_on) { e.pdf *= lamp_pick_share(i); }
        let vol_mis_w = select(power_heuristic(pdf_b, e.pdf), 1.0, (state.flag & PATH_RAY_MIS_SKIP) != 0u);
        let att = volume_color_transmittance(sigma_t, max(h.t - d_orig, 0.0));
        film_add_forward(bm_rect_le(li, r) * e.eval_fac * vol_mis_w * att, light_lightgroup(li));
    }
}

@if(n2_vol_homo) fn bm_rect_camera_vol(o: vec3<f32>, d: vec3<f32>, t_hit: f32, sigma_t: vec3<f32>) -> vec3<f32> {
    var sum = vec3<f32>(0.0);
    for (var i = P.counts2.x; i < P.counts.x; i++) {
        let li = light_at(i);
        if (u32(li.pos.w) != 3u || (li.cy.w & SHADER_EXCLUDE_CAMERA) != 0u || all(li.color.rgb <= vec3<f32>(0.0))) { continue; }
        let r = bm_rect(li);
        let h = area_light_intersect(o, d, 0.0, t_hit, li.pos.xyz, r.u, r.len_u, r.v, r.len_v, li.dir.xyz, r.invarea);
        if (!h.hit) { continue; }
        let e = area_light_eval_from_intersection(o, d, h.t, li.pos.xyz, r.u, r.len_u, r.v, r.len_v, li.dir.xyz, r.invarea);
        let att = volume_color_transmittance(sigma_t, h.t);
        sum += film_add_forward(bm_rect_le(li, r) * e.eval_fac * att, light_lightgroup(li));
    }
    return sum;
}

// 北冥：相机射线在 t_hit 之前直接看到的矩形纯光（场景包里 visibleToCamera 的矩形灯：灯记录不带 SHADER_EXCLUDE_CAMERA）。照 Cycles
// 的 lights_intersect（kernel/light/light.h：相机射线只看 SHADER_EXCLUDE_CAMERA，不查灯光链接与 SHADER_USE_MIS）与
// integrate_light_forward（kernel/integrator/shade_light.h：相机射线不做多重重要性采样，权重 1，写进颜色与灯所在物体的灯组），
// 亮度与材质采样打中它时同一个式子（bm_rect_hits）。灯挡不住别的东西，射线照常往前走。返回加进颜色的总和（已夹取）：
// 积分器把它记进相机直接看到的发光（--signals 的发光信号）。背景对相机不可见时积分器不调它（输出通道契约 5.2）。
fn bm_rect_camera(o: vec3<f32>, d: vec3<f32>, t_hit: f32) -> vec3<f32> {
    var sum = vec3<f32>(0.0);
    for (var i = P.counts2.x; i < P.counts.x; i++) {
        let li = light_at(i);
        if (u32(li.pos.w) != 3u || (li.cy.w & SHADER_EXCLUDE_CAMERA) != 0u || all(li.color.rgb <= vec3<f32>(0.0))) { continue; }
        let r = bm_rect(li);
        let h = area_light_intersect(o, d, 0.0, t_hit, li.pos.xyz, r.u, r.len_u, r.v, r.len_v, li.dir.xyz, r.invarea);
        if (!h.hit) { continue; }
        let e = area_light_eval_from_intersection(o, d, h.t, li.pos.xyz, r.u, r.len_u, r.v, r.len_v, li.dir.xyz, r.invarea);
        sum += film_add_forward(bm_rect_le(li, r) * e.eval_fac, light_lightgroup(li));
    }
    return sum;
}

// Point / spot light seen from x: punctual intensity x attenuation (unshadowed), direction to the light centre `l`,
// and a shadow ray toward a point sampled on the light's sphere (soft shadows).
fn local_light(li: Light, x: vec3<f32>, u: vec2<f32>) -> LS {
    if (!LIVE && u32(li.pos.w) == 3u) { return bm_rect_sample(li, x, u); }
    if (u32(li.pos.w) == 3u) {
        // Rect (UE RectLight): uniform point on the rectangle; luminance x area x cos_light / d^2 (Lambertian),
        // cut beyond the barn-door angle.
        let n = li.dir.xyz;
        let ux = li.ext.xyz;
        let uy = normalize(cross(n, ux)) * li.dir.w;
        let lp = li.pos.xyz + ux * (2.0 * u.x - 1.0) + uy * (2.0 * u.y - 1.0);
        let dl = lp - x;
        let d2 = max(dot(dl, dl), 1e-8);
        let dist = sqrt(d2);
        let l = dl / dist;
        let cos_l = dot(n, -l);
        var k = 0.0;
        if (cos_l > 0.0) {
            let area = 4.0 * length(ux) * li.dir.w;
            k = area * cos_l / d2 * smoothstep(li.x.z - 0.04, li.x.z + 0.04, cos_l);
            let range = li.color.w;
            if (range > 0.0) {
                let q = d2 / (range * range);
                let win = clamp(1.0 - q * q, 0.0, 1.0);
                k *= win * win;
            }
        }
        return LS(li.color.rgb * k, l, l, dist, 0.0);
    }
    var lp = li.pos.xyz;
    let radius = li.dir.w;
    if (radius > 0.0) {
        let z = 1.0 - 2.0 * u.x;
        let r = sqrt(max(0.0, 1.0 - z * z));
        let phi = 2.0 * PI * u.y;
        lp += radius * vec3<f32>(r * cos(phi), r * sin(phi), z);
    }
    let dl = li.pos.xyz - x;
    let d2 = max(dot(dl, dl), 1e-8);
    let l = dl * inverseSqrt(d2);
    var atten = 1.0 / d2;
    let range = li.color.w;
    if (range > 0.0) {
        let q = d2 / (range * range);
        let win = clamp(1.0 - q * q, 0.0, 1.0);
        atten *= win * win;
    }
    if (u32(li.pos.w) == 2u) {
        let m = clamp((dot(-l, li.dir.xyz) - li.ext.x) * li.ext.y, 0.0, 1.0);
        atten *= m * m;
    }
    let ls = lp - x;
    let dist = max(length(ls), 1e-6);
    return LS(li.color.rgb * atten, l, ls / dist, dist, 0.0);
}

// Local lights (after the directional ones; unshadowed before shadowed, P.counts2.w = first shadowed). At camera-ray
// hits every unshadowed light is evaluated exactly, as UE's deferred lights are (no sampling noise), and the shadowed
// ones too when there are few (one shadow ray each). Otherwise: resampled importance sampling (Talbot 2005) of RIS_M
// uniform candidates by unshadowed contribution, then one shadow ray. `vol` = in-scattering in the fog (phase
// function) instead of the surface BSDF. Surface results add their specular part to `state.legacy.dl_spec`.
// Light tiles (live; what guides MegaLights' draws and RTXPT's): each camera pixel reports the local light its
// resampled shadow ray found (direct_out's w: `lt_fb`, a light-table index; LT_NONE: none), live.wgsl `light_tiles`
// makes each 8 x 8 tile's reports a list in `light_lists` (the lights found, each once: index, reports; ascending;
// the last vec4 their number), and the next frame's paths take resampling candidates
// from the list of the tile their camera hit was seen in then (`lt_list_start`: where the point was, through that
// frame's camera), spread over it without repeats (all of it when it is short). The candidates drawn uniformly, as
// before, then stand for the lights the list lacks (`lt_in_list`). A list is a guide: whatever it holds the estimate
// is the same sum, so one gone stale (the table reordered, a surface newly in view) costs noise, not light.
// Compiled in for scenes whose shadow-casting local lights are resampled (F_LISTS). (LT_TILE, LT_LIST, LT_NONE:
// records.wgsl.)
var<private> lt_list: u32;
var<private> lt_list_n: u32;
var<private> lt_fb: u32;

// The list of the tile that point `p` (the camera hit, where it was when the lists were built) was seen in then, and
// how many lights it holds: the nearest tile's when it was off screen, none when it was behind the camera.
fn lt_list_start(p: vec3<f32>) {
    lt_list_n = 0u;
    if (!LIVE || P.ltile.x == 0u) { return; }
    let d = p - P.lt_cam[0].xyz;
    let z = dot(d, P.lt_cam[1].xyz);
    if (z <= 1e-4) { return; }
    let ndc = vec2<f32>(dot(d, P.lt_cam[2].xyz) / (z * P.lt_cam[0].w * P.lt_cam[1].w), dot(d, P.lt_cam[3].xyz) / (z * P.lt_cam[0].w));
    let uv = clamp(vec2<f32>(ndc.x * 0.5 + 0.5, 0.5 - ndc.y * 0.5), vec2<f32>(0.0), vec2<f32>(1.0));
    let q = min(vec2<u32>(uv * vec2<f32>(P.ltile2.xy)), P.ltile2.xy - 1u);
    let c = q + vec2<u32>(P.ltile.z & 0xffffu, P.ltile.z >> 16u);
    lt_list = ((c.y / LT_TILE) * P.ltile.y + c.x / LT_TILE) * LT_LIST;
    if (lt_list + LT_LIST > lists_len()) { return; }
    lt_list_n = min(u32(list_load(lt_list + LT_LIST - 1u).x), LT_LIST - 1u);
}

// Whether the pixel's list holds light `i`.
fn lt_in_list(i: u32) -> bool {
    var lo = 0u;
    var hi = lt_list_n;
    for (var k = 0u; k < 7u; k++) {
        if (lo >= hi) { break; }
        let mid = (lo + hi) / 2u;
        let km = u32(list_load(lt_list + mid).x);
        if (km == i) { return true; }
        if (km < i) { lo = mid + 1u; } else { hi = mid; }
    }
    return false;
}

// A shadow ray's origin toward l at a surface: on the side l leaves it from (`o`: the near side's, as computed once).
// Only a surface that lets light through has a value for the far side, so only a kernel with glass has the code
// (in every kernel, at its five inlined sites, it cost Bistro's trace 4 %).
fn light_origin(sd: ShadingPoint, o: vec3<f32>, l: vec3<f32>) -> vec3<f32> {
    if (has(F_GLASS) && dot(l, sd.Ng) < 0.0) { return offset_origin(sd.P, -sd.Ng); }
    return o;
}

// 北冥：参数从 (Surface, Lobes, 视线) 换成着色点；材质求值经上游顶替专用的 surface_shader_bsdf_eval_legacy。
// （`vol` 为真时不读着色点：雾里的散射点传一个全 0 的。）矩形纯光的多重重要性采样权重里灯一侧的密度乘 lamp_pick_mis（按功率
// 挑灯的场景里是这盏灯的挑中概率），与材质一侧 bm_rect_hits 的口径相同（见 lamp_pick_on）。
fn local_lights(sd: ShadingPoint, o: vec3<f32>, x: vec3<f32>, vol: bool, d: vec3<f32>, rd: u32) -> vec3<f32> {
    let nd = P.counts2.x;
    let nl = P.counts.x - nd;
    if (nl == 0u) { return vec3<f32>(0.0); }
    var sum = vec3<f32>(0.0);
    var first = nd;
    var count = nl;
    if (!vol && (seen_directly() || nl <= RIS_EXACT)) {
        let ns = P.counts2.w;
        let n_sh = P.counts.x - ns;
        let end = select(ns, P.counts.x, n_sh <= RIS_EXACT || nl <= RIS_EXACT);
        // In groups of LIGHT_GROUP (spatially sorted; a sphere holding all their light per group: lib.rs
        // light_groups): a group x is outside of is skipped whole.
        var i = nd;
        loop {
            if (i >= end) { break; }
            let gs = light_group_at((i - nd) / LIGHT_GROUP);
            let gend = min(i + LIGHT_GROUP, end);
            if (distance(x, gs.xyz) > gs.w) {
                i = gend;
                continue;
            }
            for (; i < gend; i++) {
                let li = light_at(i);
                // Cheap rejects before sampling the light: black (off, or hidden), beyond its attenuation range (the
                // window is zero there), or entirely behind the surface.
                if (all(li.color.rgb <= vec3<f32>(0.0))) { continue; }
                let dc = li.pos.xyz - x;
                let reach = li.color.w + select(li.dir.w, length(li.ext.xyz) + li.dir.w, u32(li.pos.w) == 3u);
                if (li.color.w > 0.0 && dot(dc, dc) > reach * reach) { continue; }
                if (u32(li.pos.w) != 3u && dot(dc, sd.Ng) < -li.dir.w && !two_sided(sd.legacy.lobes)) { continue; } // eval_bsdf rejects it anyway
                let ls = local_light(li, x, rng2(rng_sub(rd, i)));
                if (all(ls.c <= vec3<f32>(0.0))) { continue; }
                let e = surface_shader_bsdf_eval_legacy(sd, ls.l, li.x.y);
                let f = e.eval;
                if (any(f > vec3<f32>(0.0))) {
                    @if(!n2_vol_homo) let vis = light_vis(li.ext.w >= 0.5, light_origin(sd, o, ls.l), ls.sl, ls.dist * 0.999, rng_sub(rd ^ 0x40000000u, i));
                    @if(n2_vol_homo) var vis = vec3<f32>(0.0);
                    @if(n2_vol_homo) if (has(F_VOL_HOMO)) {
                        trace_self = TRACE_SELF_NONE;
                        vis = shadow_tr_cycles_vol(light_origin(sd, o, ls.l), ls.sl, ls.dist * 0.999, li.ext.w >= 0.5, 0u, rng_sub(rd ^ 0x40000000u, i), state.volume_stack);
                    } else {
                        vis = light_vis(li.ext.w >= 0.5, light_origin(sd, o, ls.l), ls.sl, ls.dist * 0.999, rng_sub(rd ^ 0x40000000u, i));
                    }
                    if (any(vis > vec3<f32>(0.0))) {
                        var c = ls.c;
                        if (ls.pdf > 0.0) { c *= power_heuristic(ls.pdf * lamp_pick_mis(i), surface_shader_bsdf_eval(sd, ls.l, SHADER_USE_MIS).pdf); }
                        sum += c * f * tr3(vis);
                        state.legacy.dl_spec += c * f * tr3(vis) * e.spec_frac;
                    }
                }
            }
        }
        if (end == P.counts.x) { return sum; }
        first = ns;
        count = n_sh;
    }
    // Target: unshadowed intensity x cosine (cheap; the full BSDF / phase is applied to the chosen light only).
    let m_cand = select(3u, RIS_M, seen_directly());
    // With the pixel's list (light tiles), `nt` candidates more come from it, one in each `step` of its lights, and
    // the uniform ones keep the lights it lacks. A uniform candidate stands for count / m_cand lights (weight 1 here,
    // the factor applied at the end, as without a list), one of the list's for `step` (`listed`, relative to that).
    var nt = 0u;
    if (has(F_LISTS) && !vol && lt_list_n > 0u) { nt = min(select(P.ltile.w / 2u, P.ltile.w, seen_directly()), lt_list_n); }
    let step = f32(lt_list_n) / f32(max(nt, 1u));
    let listed = step * f32(m_cand) / f32(count);
    var at = 0.0;
    if (nt > 0u) { at = rng1(rng_sub(rd ^ 0x80000000u, 0x2000u)); }
    var wsum = 0.0;
    var pick = 0u;
    var pick_ph = 0.0;
    var pick_ls: LS;
    for (var k = 0u; k < m_cand + nt; k++) {
        var r4: vec4<f32>;
        var idx: u32;
        var stands = 1.0;
        if (k < m_cand) {
            r4 = rng4(rng_sub(rd ^ 0x80000000u, k));
            idx = first + min(u32(r4.x * f32(count)), count - 1u);
        } else {
            r4 = rng4(rng_sub(rd ^ 0x80000000u, 0x1000u + k));
            idx = u32(list_load(lt_list + min(u32((f32(k - m_cand) + at) * step), lt_list_n - 1u)).x);
            if (idx < first || idx >= first + count) { continue; }
            stands = listed;
        }
        let ls = local_light(light_at(idx), x, r4.yz);
        var ph = luminance(ls.c);
        if (vol) { ph *= light_at(idx).x.x; } else if (two_sided(sd.legacy.lobes)) { ph *= abs(dot(sd.legacy.surface.n, ls.l)); } else { ph *= max(dot(sd.legacy.surface.n, ls.l), 0.0) + 0.05 * max(dot(sd.Ng, ls.l), 0.0); }
        if (ph <= 0.0) { continue; }
        if (nt > 0u && k < m_cand && lt_in_list(idx)) { continue; }
        let w = ph * stands;
        wsum += w;
        if (r4.w * wsum < w) {
            pick = idx;
            pick_ph = ph;
            pick_ls = ls;
        }
    }
    if (pick_ph > 0.0) {
        var c: vec3<f32>;
        // 北冥：选中的那盏灯上这次求值的高光份额
        var frac = vec3<f32>(0.0);
        let lk = light_at(pick).x;
        if (vol) { c = pick_ls.c * hg_phase(P.vol.y, dot(pick_ls.l, d)) * lk.x; } else {
            let e = surface_shader_bsdf_eval_legacy(sd, pick_ls.l, lk.y);
            c = pick_ls.c * e.eval;
            frac = e.spec_frac;
        }
        if (any(c > vec3<f32>(0.0))) {
            @if(!n2_vol_homo) let vis = light_vis(light_at(pick).ext.w >= 0.5, light_origin(sd, o, pick_ls.l), pick_ls.sl, pick_ls.dist * 0.999, rng_sub(rd, 0xffffffffu));
            @if(n2_vol_homo) var vis = vec3<f32>(0.0);
            @if(n2_vol_homo) if (has(F_VOL_HOMO)) {
                trace_self = TRACE_SELF_NONE;
                vis = shadow_tr_cycles_vol(light_origin(sd, o, pick_ls.l), pick_ls.sl, pick_ls.dist * 0.999, light_at(pick).ext.w >= 0.5, 0u, rng_sub(rd, 0xffffffffu), state.volume_stack);
            } else {
                vis = light_vis(light_at(pick).ext.w >= 0.5, light_origin(sd, o, pick_ls.l), pick_ls.sl, pick_ls.dist * 0.999, rng_sub(rd, 0xffffffffu));
            }
            if (!vol && pick_ls.pdf > 0.0) { c *= power_heuristic(pick_ls.pdf * lamp_pick_mis(pick), surface_shader_bsdf_eval(sd, pick_ls.l, SHADER_USE_MIS).pdf); }
            if (any(vis > vec3<f32>(0.0))) {
                let r = c * tr3(vis) * (wsum * f32(count) / (f32(m_cand) * pick_ph));
                sum += r;
                if (!vol) { state.legacy.dl_spec += r * frac; }
                // The light tiles' report: the light the camera hit's ray found.
                if (has(F_LISTS) && !vol && state.bounce == 0u) { lt_fb = pick; }
            }
        }
    }
    return sum;
}

// An emitter sample: radiance, direction, distance, its source pdf (solid angle; MIS weights) and its contribution
// weight `w` (1 / pdf, or the RIS weight).
struct ES { le: vec3<f32>, l: vec3<f32>, dist: f32, pdf_w: f32, w: f32 };

// Emitted radiance of an emitter at (b1, b2) toward -l (emissive map, animation, material function, node power).
fn emitter_radiance(em: EmitterTri, b1: f32, b2: f32, l: vec3<f32>) -> vec3<f32> {
    let a = emitter_attrs(em);
    let m = material_at(bitcast<u32>(a.uv.w));
    // 5 cm footprint: a blurred texel is plenty for lighting and keeps NEE cheap.
    let pw = obj_power(a);
    var le = emission(m, mesh_uv(a, m, b1, b2), mesh_lod(a, m) + log2(0.05)) * pw;
    if (has(F_FUNC) && m.tex1.w > 0) {
        var mb = mat_base(m);
        mb.emissive *= pw;
        le = emissive_material_function(m.tex1.w - 1, mat_in_at(em.tri, b1, b2, -l, log2(0.05)), m, mb).emissive;
    }
    return le;
}

// Camera-ray hits: RIS over `m` candidates from the emitter CDF, resampled by emitted luminance x geometry term at x
// (with m > 1 the receiving side's cosine is the surface's BSDF x cosine toward the candidate, `eval_bsdf`: a glossy
// surface then picks the lights in its specular lobe, not only the bright and near ones. The string lights on the
// crowd's moving van roofs were sparse sparkles; live specular in motion 0.88 -> 0.91 of our offline render, layer B
// Bistro 3.47 -> 3.34. The target is free to choose: the estimate stays unbiased, tools/unbiased-check.ts within 0.1 %)
// (the CDF knows emitted power, and with light LOD the distance to the camera; without it, it mostly proposes signs
// far down the street). The target leaves the light LOD out, so the light LOD only changes which candidates are
// proposed. MIS against the BSDF rays weighs by power alone, the CDF's pdf without light LOD (emit_mis): the weights
// m_nee + m_bsdf still sum to one, so the combination stays unbiased, and which of the two carries which light is the
// same with or without light LOD. With light LOD every surface vertex samples this way (deeper ones with 2
// candidates): a single draw from the LOD'd CDF would make far emitters rare and heavy, which the radiance cache's
// clamps cut.
// 北冥：参数从 (Surface, Lobes, 视线) 换成着色点；材质求值经上游顶替专用的 surface_shader_bsdf_eval_legacy。
fn sample_emitter_ris(x: vec3<f32>, n: vec3<f32>, m: u32, sd: ShadingPoint, rd: u32) -> ES {
    var r = ES(vec3<f32>(0.0), vec3<f32>(0.0, 1.0, 0.0), 0.0, 0.0, 0.0);
    var wsum = 0.0;
    var pick_b = vec2<f32>(0.0);
    var pick_ph = 0.0;
    var pick_e = vec4<f32>(0.0);
    var pick_sel = 0.0;
    for (var k = 0u; k < m; k++) {
        let dk = rng_sub(rd, k);
        let pk = emitter_draw(x, n, dk);
        let e = pk.e;
        let bb = rng3(rng_sub(dk, 1u));
        var b1 = bb.x;
        var b2 = bb.y;
        if (pk.p <= 0.0) { continue; }
        if (b1 + b2 > 1.0) { b1 = 1.0 - b1; b2 = 1.0 - b2; }
        let em = emitter_tri_at(bitcast<u32>(e.x));
        let e1 = em.e1;
        let e2 = em.e2;
        let lp = em.v0 + e1 * b1 + e2 * b2;
        let ln = normalize(cross(e1, e2));
        let dl = lp - x;
        let d2 = max(dot(dl, dl), 1e-8);
        let l = dl * inverseSqrt(d2);
        var g = abs(dot(ln, l)) * select(max(dot(n, l), 0.0), 1.0, dot(n, n) == 0.0) / d2;
        if (m > 1u) { g = abs(dot(ln, l)) * luminance(surface_shader_bsdf_eval_legacy(sd, l, 1.0).eval) / d2; }
        // target (emitted luminance x G) over source pdf (luminance x light LOD / total, per area) = total x G / LOD;
        // with the tree the source pdf is its selection probability / area (weight / area = luminance x power)
        let lk = emitter_lod(em);
        var w = select(P.misc.y * g / lk, pk.w * g / pk.p, lt_on());
        // Particle emitters (e.w < 0): weighed by a nominal area -e.w, sampled over the actual one (0 when not shown).
        var ae = e.w;
        if (has(F_PEMIT) && e.w < 0.0) {
            ae = 0.5 * length(cross(e1, e2));
            if (ae <= 0.0) { continue; }
            w *= ae / -e.w;
        }
        if (w <= 0.0) { continue; }
        wsum += w;
        if (bb.z * wsum < w) {
            pick_b = vec2<f32>(b1, b2);
            pick_ph = pk.w / (abs(e.w) * lk) * g;
            pick_e = vec4<f32>(e.x, e.y, e.z / lk, ae);
            pick_sel = pk.p;
        }
    }
    if (pick_ph <= 0.0) { return r; }
    let em = emitter_tri_at(bitcast<u32>(pick_e.x));
    let e1 = em.e1;
    let e2 = em.e2;
    let lp = em.v0 + e1 * pick_b.x + e2 * pick_b.y;
    let ln = normalize(cross(e1, e2));
    let dl = lp - x;
    let d2 = dot(dl, dl);
    let dist = sqrt(d2);
    let l = dl / dist;
    var cos_l = dot(ln, -l);
    let m_card = material_at(bitcast<u32>(tri_attr(em.tri).uv.w)).tex1.z == MAT_EMITTER_CARD;
    if (!m_card) { cos_l = abs(cos_l); }
    if (cos_l <= 0.0) { return r; }
    r.le = shader_eval_emission(em, pick_b.x, pick_b.y, l);
    r.l = l;
    r.dist = dist;
    // MIS by the source pdf: power alone without the tree (emit_mis), the tree's pmf with it
    r.pdf_w = select(pick_e.z / P.emit_power.x / pick_e.w * d2 / cos_l, pick_sel / pick_e.w * d2 / cos_l, lt_on());
    r.w = (wsum / f32(m)) / pick_ph * cos_l / d2;
    return r;
}

// One emissive triangle point by the emitter CDF (area x emissive-factor luminance); radiance includes the emissive
// map (coarse mip) and animation, so signs spill their own colours.
fn sample_emitter(x: vec3<f32>, n: vec3<f32>, rd: u32) -> ES {
    var r = ES(vec3<f32>(0.0), vec3<f32>(0.0, 1.0, 0.0), 0.0, 0.0, 0.0);
    let pk = emitter_draw(x, n, rd);
    let e = pk.e;
    if (pk.p <= 0.0) { return r; } // switched off (power 0)
    let em = emitter_tri_at(bitcast<u32>(e.x));
    let v0 = em.v0;
    let e1 = em.e1;
    let e2 = em.e2;
    let bb = rng2(rng_sub(rd, 1u));
    var b1 = bb.x;
    var b2 = bb.y;
    if (b1 + b2 > 1.0) { b1 = 1.0 - b1; b2 = 1.0 - b2; }
    let lp = v0 + e1 * b1 + e2 * b2;
    let cr = cross(e1, e2);
    let area = 0.5 * length(cr);
    let ln = cr / (2.0 * area);
    let dl = lp - x;
    let d2 = dot(dl, dl);
    let dist = sqrt(d2);
    let l = dl / dist;
    var cos_l = dot(ln, -l);
    if (material_at(bitcast<u32>(tri_attr(em.tri).uv.w)).tex1.z != MAT_EMITTER_CARD) { cos_l = abs(cos_l); }
    if (cos_l <= 0.0 || (has(F_PEMIT) && !(cos_l > 0.0))) { return r; } // also a particle not shown (no area: NaN)
    r.le = shader_eval_emission(em, b1, b2, l);
    r.l = l;
    r.dist = dist;
    r.pdf_w = pk.p / area * d2 / cos_l;
    r.w = 1.0 / r.pdf_w;
    return r;
}

fn hg_phase(g: f32, c: f32) -> f32 {
    let d = 1.0 + g * g - 2.0 * g * c;
    return (1.0 - g * g) / (4.0 * PI * d * sqrt(d));
}

// gpu.rs `KernelSwitches::last_sun`: the directional lights alone, as `direct_light` takes them (one shadow ray a
// light), for the path's last vertex.
// 北冥：参数从 (Surface, Lobes, 视线) 换成着色点；材质求值经上游顶替专用的 surface_shader_bsdf_eval_legacy。
@if(last_sun && !last_direct) fn sun_light(sd: ShadingPoint) -> vec3<f32> {
    var sum = vec3<f32>(0.0);
    let o = offset_origin(sd.P, sd.Ng);
    for (var i = 0u; i < P.counts2.x; i++) {
        let li = light_at(i);
        if (all(li.color.rgb <= vec3<f32>(0.0))) { continue; }
        let cos_max = li.dir.w;
        let to_light = -li.dir.xyz;
        let u = rng2(rng_sub(rng_legacy(D_SUN), i));
        let cos_t = 1.0 - u.x * (1.0 - cos_max);
        let sin_t = sqrt(max(0.0, 1.0 - cos_t * cos_t));
        let phi = 2.0 * PI * u.y;
        let l = basis(to_light) * vec3<f32>(sin_t * cos(phi), sin_t * sin(phi), cos_t);
        let f = surface_shader_bsdf_eval_legacy(sd, l, li.x.y).eval;
        if (any(f > vec3<f32>(0.0))) {
            @if(!n2_vol_homo) let vis = light_vis(li.ext.w >= 0.5, light_origin(sd, o, l), l, INF, rng_sub(rng_legacy(D_SUN_VIS), i));
            @if(n2_vol_homo) var vis = vec3<f32>(0.0);
            @if(n2_vol_homo) if (has(F_VOL_HOMO)) {
                trace_self = TRACE_SELF_NONE;
                vis = shadow_tr_cycles_vol(light_origin(sd, o, l), l, INF, li.ext.w >= 0.5, 0u, rng_sub(rng_legacy(D_SUN_VIS), i), state.volume_stack);
            } else {
                vis = light_vis(li.ext.w >= 0.5, light_origin(sd, o, l), l, INF, rng_sub(rng_legacy(D_SUN_VIS), i));
            }
            if (any(vis > vec3<f32>(0.0))) {
                let pdf_l = 1.0 / (2.0 * PI * (1.0 - cos_max));
                sum += li.color.rgb * f * power_heuristic(pdf_l, surface_shader_bsdf_eval(sd, l, SHADER_USE_MIS).pdf) * tr3(vis);
            }
        }
    }
    return sum;
}

// Whether the sky is light-sampled.
fn env_sampled() -> bool { return P.counts2.y != 0u && (P.env.x > 0.5 || luminance(P.sky_color.rgb) > 0.0); }

// The sky's light sample at a surface (`o`: its shadow rays' origin): one direction by the map, MIS against the BSDF.
// 北冥：参数从 (Surface, Lobes, 视线) 换成着色点；材质求值经上游顶替专用的 surface_shader_bsdf_eval_legacy。
// 移植的闭包：求值经 surface_shader_bsdf_eval（照 Cycles 不多查几何法线），权重照 Cycles 的 light_sample_mis_weight_nee
// （power_heuristic），阴影射线同 direct_light 里逐盏的灯（shadow_ray）。
fn env_light(sd: ShadingPoint, o: vec3<f32>) -> vec3<f32> {
    let l = sample_env(rng_legacy(D_ENV));
    if (sd.closure[0].kind != CLOSURE_LEGACY) {
        let e = surface_shader_bsdf_eval(sd, l, SHADER_USE_MIS);
        if (!any(e.sum > vec3<f32>(0.0))) { return vec3<f32>(0.0); }
        let pdf_e = env_pdf(l);
        if (!(pdf_e > 0.0)) { return vec3<f32>(0.0); }
        let tri = shadow_tri(sd.object, sd.prim, sd.inst, sd.u, sd.v);
        @if(!n2_vol_homo) let vis = shadow_ray_sky(tri, shadow_ray(tri, sd.P, sd.N, sd.Ng, l, sd.P, true), rng_legacy(D_ENV_VIS));
        @if(n2_vol_homo) var vis = vec3<f32>(0.0);
        @if(n2_vol_homo) if (has(F_VOL_HOMO)) {
            let sh_st = shadow_volume_stack_for_surface(sd.object, sd.prim, sd.inst, sd.flag, sd.Ng, l);
            vis = shadow_ray_sky_vol(tri, shadow_ray(tri, sd.P, sd.N, sd.Ng, l, sd.P, true), rng_legacy(D_ENV_VIS), sh_st);
        } else {
            vis = shadow_ray_sky(tri, shadow_ray(tri, sd.P, sd.N, sd.Ng, l, sd.P, true), rng_legacy(D_ENV_VIS));
        }
        if (!any(vis > vec3<f32>(0.0))) { return vec3<f32>(0.0); }
        state.legacy.split_frac = e.glossy / max(e.sum, vec3<f32>(1e-12));
        return env_radiance(l) * e.sum * power_heuristic(pdf_e, e.pdf) / pdf_e * tr3(vis);
    }
    let f = surface_shader_bsdf_eval_legacy(sd, l, 1.0).eval;
    if (any(f > vec3<f32>(0.0))) {
        let pdf_e = env_pdf(l);
        if (pdf_e > 0.0) {
            @if(!n2_vol_homo) let vis = sky_tr(light_origin(sd, o, l), l, rng_legacy(D_ENV_VIS));
            @if(n2_vol_homo) var vis = vec3<f32>(0.0);
            @if(n2_vol_homo) if (has(F_VOL_HOMO)) {
                trace_self = TRACE_SELF_NONE;
                vis = shadow_tr_cycles_vol(light_origin(sd, o, l), l, INF, true, 1u, rng_legacy(D_ENV_VIS), state.volume_stack);
            } else {
                vis = sky_tr(light_origin(sd, o, l), l, rng_legacy(D_ENV_VIS));
            }
            if (any(vis > vec3<f32>(0.0))) { return env_radiance(l) * f * power_heuristic(pdf_e, surface_shader_bsdf_eval(sd, l, SHADER_USE_MIS).pdf) / pdf_e * tr3(vis); }
        }
    }
    return vec3<f32>(0.0);
}

// 北冥：灯记录 cy.w（src/scene.rs GpuLight 的 cy）：SHADER_USE_MIS 那一位（位照 Cycles 的 kernel/types.h），低 16 位是灯组槽位
const SHADER_USE_MIS: u32 = 1u << 28u;
const SHADER_EXCLUDE_CAMERA: u32 = 1u << 24u;
const LIGHTGROUP_SLOT_MASK: u32 = 0xffffu;

// 灯光链接：照 Cycles 的 light_link_object_match（kernel/light/light.h:62-78），接收者的集合号那一位在灯的成员掩码（记录的 cy.z）里。
// 集合号是接收者物体的 ObjectExt.receiver_light_set（light_receiver_set）
fn light_linked(li: Light, receiver_set: u32) -> bool {
    return ((1u << receiver_set) & li.cy.z) != 0u;
}

// 物体的接收者集合号：光源一侧取着色点的物体（Cycles 的 light_link_receiver_nee），前向取 state.mis_ray_object
// （light_link_receiver_forward）。没有物体（OBJECT_NONE：介质散射处）记 0：Cycles 在那里不查链接，0 号集合也受所有没链接的灯照
fn light_receiver_set(object: u32) -> u32 {
    if (object == OBJECT_NONE) { return 0u; }
    return object_ext_at(object).receiver_light_set;
}

// 阴影射线的起点要的三角形。prim、inst：着色点的三角形与放置它的实例记录（跳过自己的图元、自交测试用）；tri 为假（过程几何）时
// 其余字段无意义。M0..M2：三角形缓冲里的原顶点（没经实例时就在世界空间，经实例时在模型空间：求交在哪个空间测，自交测试就在
// 哪个空间测）。避开明暗交界线的起点偏移（Cycles 的 shadow_ray_offset 读 sd 与物体、三角形的内核数据）另要：物体的
// shadow_terminator_geometry_offset（cutoff，0：不挪；场景包的物体是 0.1，别的入口是 0）、着色点的重心坐标、世界空间的三个顶点
// V0..V2 与顶点法线。经实例放置的三角形 V0..V2 只做线性部分：偏移只用到顶点之差（Cycles 在物体空间算抛物线、再把插值的法线变到
// 世界空间，物体不等比缩放时与这里差一点）。三维向量排在标量后面（进函数的结构里三维向量后面不要紧跟标量）
struct ShadowTri { cutoff: f32, u: f32, v: f32, prim: u32, inst: u32, tri: bool, M0: vec3<f32>, M1: vec3<f32>, M2: vec3<f32>, V0: vec3<f32>, V1: vec3<f32>, V2: vec3<f32>, N0: vec3<f32>, N1: vec3<f32>, N2: vec3<f32> };

// 着色点所在三角形的 ShadowTri（只收标量：不新加按值收着色点的函数层）。过程几何 tri 记假；偏移为 0 的物体 cutoff 记 0
fn shadow_tri(object: u32, prim: u32, inst: u32, u: f32, v: f32) -> ShadowTri {
    var t = ShadowTri();
    if (has(F_PROC) && (prim & PROC_BIT) != 0u) { return t; }
    t.tri = true;
    t.prim = prim;
    t.inst = inst;
    t.M0 = tri_verts[prim * 3u].xyz;
    t.M1 = tri_verts[prim * 3u + 1u].xyz;
    t.M2 = tri_verts[prim * 3u + 2u].xyz;
    t.cutoff = object_ext_at(object).shadow_terminator_geometry_offset;
    if (!(t.cutoff > 0.0)) { return t; }
    t.u = u;
    t.v = v;
    t.V0 = t.M0;
    t.V1 = t.M1;
    t.V2 = t.M2;
    var a = tri_attr(prim);
    if (has(F_INST) && inst != NO_INST) {
        let r = instance_at(inst);
        t.V0 = inst_vec(r, t.V0);
        t.V1 = inst_vec(r, t.V1);
        t.V2 = inst_vec(r, t.V2);
        a = inst_attr(r, a);
    }
    t.N0 = a.n0.xyz;
    t.N1 = a.n1.xyz;
    t.N2 = a.n2.xyz;
    return t;
}

// 一条阴影射线：起点、方向、最远距离，与要不要跳过自己的图元。照 Cycles 的 light_sample_to_surface_shadow_ray
// （kernel/light/sample.h:225-311）与 integrate_surface_direct_light 里接着的 integrate_surface_ray_offset（shade_surface.h:439-441）：
// 先照 shadow_ray_offset（../../shaders/area_light.wgsl，只对平滑着色的三角形：cutoff > 0）把着色点 P 往交界线外挪；方向与距离从
// 挪过的点到灯上那一点（平行光：方向就是 L，不设上限）；跳过自己时（skip_self：shadow_ray_offset 说要打中自己这个面时为假）再照
// integrate_surface_ray_offset 决定抬不抬（自交测中不抬，测不中抬 ray_offset 的 256 个末位），方向与距离不跟着改，求交时跳过
// 自己的图元（trace_self）。过程几何不是三角形：照旧沿几何法线挪开（offset_origin），不跳过自己（过程几何一个图元是一整个形体，
// 跳过它就没了自己投在自己身上的影子）
struct ShadowRay { tmax: f32, skip_self: bool, P: vec3<f32>, D: vec3<f32> };
fn shadow_ray(t: ShadowTri, P: vec3<f32>, N: vec3<f32>, Ng: vec3<f32>, L: vec3<f32>, light_P: vec3<f32>, distant: bool) -> ShadowRay {
    var r = ShadowRay();
    r.P = P;
    r.skip_self = true;
    if (t.cutoff > 0.0) {
        let off = shadow_ray_offset(P, N, Ng, L, true, t.cutoff, t.V0, t.V1, t.V2, t.N0, t.N1, t.N2, t.u, t.v);
        r.P = off.P;
        r.skip_self = off.skip_self;
    }
    if (!t.tri) { r.P = offset_origin(r.P, select(Ng, -Ng, (dot(L, Ng) < 0.0) != !r.skip_self)); }
    r.D = L;
    r.tmax = INF;
    if (!distant) {
        // util/math_float3.h:548-552: safe_normalize_len
        r.tmax = len_ccl(light_P - r.P);
        r.D = select(light_P - r.P, (light_P - r.P) / r.tmax, r.tmax != 0.0);
    }
    r.skip_self = r.skip_self && t.tri;
    if (r.skip_self) {
        var lp = r.P;
        var ld = r.D;
        if (has(F_INST) && t.inst != NO_INST) {
            let ir = instance_at(t.inst);
            lp = proc_point(ir, lp);
            ld = proc_dir(ir, ld);
        }
        r.P = integrate_surface_ray_offset(r.P, Ng, lp, ld, t.M0, t.M1, t.M2);
    }
    return r;
}

// 北冥：Cycles 透明与光滑薄壁玻璃阴影透传（仅在 n2_closures 变体且 has_cycles_shadow() 时调用）。
// 实体玻璃返回 0（不透明阻挡）；透明闭包、闭包组合图精简阴影与光滑薄壁玻璃按 RGB 权重衰减后继续步进，受剩余透明弹射预算封顶。
// 调用前可已设 trace_self（跳过出发三角形）；返回前统一清回 TRACE_SELF_NONE。
@if(n2_closures) fn has_cycles_shadow() -> bool {
    return (P.n2.has_thin_shadow | P.n2.has_transparent_shadow) != 0u;
}

@if(n2_closures) fn tr3_cycles(v: vec3<f32>) -> vec3<f32> {
    if (has(F_TRANSMISSION) || has(F_SUBSURFACE) || has(F_VOL_HOMO) || has(F_CLOSURE_GRAPH)) { return v; }
    return tr3(v);
}

// mode: 0u = 解析灯（shadow_ray_vis，保留 ThreeRT 旧玻璃染色衰减与 castShadow=false 穿透）
//       1u = 天空光（shadow_ray_sky，额外保留 ThreeRT 旧玻璃奇数层阻挡）
//       2u = 发光三角形（对标 emitter_tr，ThreeRT 旧玻璃 / TRI_NO_SHADOW 不透明阻挡，仅 Cycles 透明与薄壁透传）
@if(n2_closures) fn shadow_tr_cycles(o_in: vec3<f32>, d: vec3<f32>, tmax_in: f32, shadows: bool, mode: u32, rd: u32) -> vec3<f32> {
    state.legacy.shadow_hole = false;
    if (!shadows) {
        trace_self = TRACE_SELF_NONE;
        return vec3<f32>(1.0);
    }
    let max_tr = select(0u, P.integrator.transparent_max_bounce - state.transparent_bounce, P.integrator.transparent_max_bounce > state.transparent_bounce);
    var att = vec3<f32>(1.0);
    var glass_odd = false;
    var glass_steps = 0u;
    var tr_steps = 0u;
    var t0 = 0.0;
    var o = o_in;
    var left = tmax_in;
    for (var step = 0u; step <= max_tr + 16u; step++) {
        if (left <= 0.0) {
            trace_self = TRACE_SELF_NONE;
            if (mode == 1u && glass_odd) { return vec3<f32>(0.0); }
            return att * media_shadow(o_in, d, tmax_in, rd);
        }
        let h = trace(o, d, left, TRACE_CLOSEST);
        if (h.tri == 0xffffffffu) {
            trace_self = TRACE_SELF_NONE;
            if (mode == 1u && glass_odd) { return vec3<f32>(0.0); }
            return att * media_shadow(o_in, d, tmax_in, rd);
        }
        let on_tri = !(has(F_PROC) && (h.tri & PROC_BIT) != 0u);
        let no_shadow_tri = on_tri && (((bitcast<u32>(tri_verts[h.tri * 3u].w) & TRI_NO_SHADOW) != 0u) || (has(F_INST) && h.inst != NO_INST && bitcast<u32>(instance_at(h.inst).n0.w) != 0u));
        if (no_shadow_tri) {
            if (mode == 2u) {
                trace_self = TRACE_SELF_NONE;
                return vec3<f32>(0.0);
            }
            t0 += h.t;
            if (!approx(A_GLASS_SHADOWS) && has(F_GLASS) && glass_steps < 8u) {
                let g = glass_hit(h, d, t0);
                if (g.share > 0.0) {
                    att *= g.share * g.tint;
                    glass_odd = !glass_odd;
                    glass_steps += 1u;
                    if (all(att <= vec3<f32>(0.0))) {
                        trace_self = TRACE_SELF_NONE;
                        return vec3<f32>(0.0);
                    }
                }
            }
            trace_self = vec2<u32>(h.tri, h.inst);
            o = o + d * h.t;
            if (left < INF) { left = max(left - h.t, 0.0); }
            continue;
        }
        if (!on_tri && mode != 2u && instance_at(h.inst).info.w == 0u) {
            t0 += h.t + 1e-4;
            trace_self = TRACE_SELF_NONE;
            o = o + d * (h.t + 1e-4);
            if (left < INF) { left = max(left - (h.t + 1e-4), 0.0); }
            continue;
        }
        var hit_ng = vec3<f32>(0.0);
        let tr = shader_eval_shadow_cycles(h, o, d, &hit_ng);
        if (!any(tr > vec3<f32>(0.0)) || tr_steps >= max_tr) {
            trace_self = TRACE_SELF_NONE;
            return vec3<f32>(0.0);
        }
        tr_steps += 1u;
        att *= tr;
        if (all(att <= vec3<f32>(0.0))) {
            trace_self = TRACE_SELF_NONE;
            return vec3<f32>(0.0);
        }
        let hit_p = o + d * h.t;
        if (on_tri) {
            trace_self = vec2<u32>(h.tri, h.inst);
            let next_o = ray_offset(hit_p, -hit_ng);
            let step_t = dot(next_o - o, d);
            t0 += max(step_t, 0.0);
            if (left < INF) { left = left - step_t; }
            o = next_o;
        } else {
            trace_self = TRACE_SELF_NONE;
            t0 += h.t + 1e-4;
            o = hit_p + d * 1e-4;
            if (left < INF) { left = left - (h.t + 1e-4); }
        }
    }
    trace_self = TRACE_SELF_NONE;
    return vec3<f32>(0.0);
}

// 阴影射线的可见性（light_vis），跳过自己的图元时把它记进 trace_self、测完清掉
fn shadow_ray_vis(t: ShadowTri, r: ShadowRay, shadows: bool, rd: u32) -> vec3<f32> {
    if (r.skip_self) { trace_self = vec2<u32>(t.prim, t.inst); }
    @if(n2_closures) if (has_cycles_shadow()) {
        return shadow_tr_cycles(r.P, r.D, r.tmax, shadows, 0u, rd);
    }
    let vis = light_vis(shadows, r.P, r.D, r.tmax, rd);
    trace_self = TRACE_SELF_NONE;
    return vis;
}

// 阴影射线朝环境的可见性（sky_tr），跳过自己的图元同上
fn shadow_ray_sky(t: ShadowTri, r: ShadowRay, rd: u32) -> vec3<f32> {
    if (r.skip_self) { trace_self = vec2<u32>(t.prim, t.inst); }
    @if(n2_closures) if (has_cycles_shadow()) {
        return shadow_tr_cycles(r.P, r.D, INF, true, 1u, rd);
    }
    let vis = sky_tr(r.P, r.D, rd);
    trace_self = TRACE_SELF_NONE;
    return vis;
}

// 北冥：均质体积分段 RGB Beer-Lambert 阴影透传（合并纯体积边界栈更新 + 透明/薄壁阴影透传 + 远距世界体积清理）。
// 仅在 n2_vol_homo 变体编入，非均质体积变体零改动。
@if(n2_vol_homo) {
    fn shadow_tr_cycles_vol(
        o_in: vec3<f32>,
        d: vec3<f32>,
        tmax_in: f32,
        shadows: bool,
        mode: u32,
        rd: u32,
        vol_stack_in: VolumeStack,
    ) -> vec3<f32> {
        state.legacy.shadow_hole = false;
        if (!shadows) {
            trace_self = TRACE_SELF_NONE;
            return vec3<f32>(1.0);
        }
        let max_tr = select(0u, P.integrator.transparent_max_bounce - state.transparent_bounce, P.integrator.transparent_max_bounce > state.transparent_bounce);
        var att = vec3<f32>(1.0);
        var glass_odd = false;
        var glass_steps = 0u;
        var tr_steps = 0u;
        var vol_steps = 0u;
        var t0 = 0.0;
        var o = o_in;
        var left = tmax_in;
        var st = vol_stack_in;
        let max_steps = max_tr + VOLUME_BOUNDS_MAX + 16u;
        for (var step = 0u; step <= max_steps; step++) {
            if (left <= 0.0) {
                trace_self = TRACE_SELF_NONE;
                if (mode == 1u && glass_odd) { return vec3<f32>(0.0); }
                return att * media_shadow(o_in, d, tmax_in, rd);
            }
            let h = trace(o, d, left, TRACE_CLOSEST);
            if (h.tri == 0xffffffffu) {
                if (left >= INF) {
                    st = vol_stack_clean_val(st);
                }
                if (!vol_stack_is_empty(st)) {
                    att *= volume_color_transmittance(volume_stack_eval_sigma_t(st), left);
                }
                trace_self = TRACE_SELF_NONE;
                if (mode == 1u && glass_odd) { return vec3<f32>(0.0); }
                if (all(att <= vec3<f32>(0.0))) { return vec3<f32>(0.0); }
                return att * media_shadow(o_in, d, tmax_in, rd);
            }
            if (!vol_stack_is_empty(st)) {
                att *= volume_color_transmittance(volume_stack_eval_sigma_t(st), h.t);
                if (reduce_max(att) < VOLUME_THROUGHPUT_EPSILON || all(att <= vec3<f32>(0.0))) {
                    trace_self = TRACE_SELF_NONE;
                    return vec3<f32>(0.0);
                }
            }
            let vc = hit_vol_crossing(h, o, d);
            if (hit_is_volume_only(vc)) {
                if (vol_steps >= VOLUME_BOUNDS_MAX) {
                    trace_self = TRACE_SELF_NONE;
                    return vec3<f32>(0.0);
                }
                vol_steps += 1u;
                if (hit_has_solid_volume(vc)) {
                    st = vol_stack_enter_exit_val(st, vc.object, vc.volume_index, vc.backfacing);
                }
                if (vc.on_tri) {
                    trace_self = vec2<u32>(h.tri, h.inst);
                    let next_o = ray_offset(vc.P, -vc.ng);
                    let step_t = max(dot(next_o - o, d), 0.0);
                    t0 += step_t;
                    if (left < INF) { left = max(left - step_t, 0.0); }
                    o = next_o;
                } else {
                    trace_self = TRACE_SELF_NONE;
                    t0 += h.t + 1e-4;
                    o = vc.P + d * 1e-4;
                    if (left < INF) { left = max(left - (h.t + 1e-4), 0.0); }
                }
                continue;
            }
            let no_shadow_tri = vc.on_tri && (((bitcast<u32>(tri_verts[h.tri * 3u].w) & TRI_NO_SHADOW) != 0u) || (has(F_INST) && h.inst != NO_INST && bitcast<u32>(instance_at(h.inst).n0.w) != 0u));
            if (no_shadow_tri) {
                if (mode == 2u) {
                    trace_self = TRACE_SELF_NONE;
                    return vec3<f32>(0.0);
                }
                t0 += h.t;
                if (!approx(A_GLASS_SHADOWS) && has(F_GLASS) && glass_steps < 8u) {
                    let g = glass_hit(h, d, t0);
                    if (g.share > 0.0) {
                        att *= g.share * g.tint;
                        glass_odd = !glass_odd;
                        glass_steps += 1u;
                        if (all(att <= vec3<f32>(0.0))) {
                            trace_self = TRACE_SELF_NONE;
                            return vec3<f32>(0.0);
                        }
                    }
                }
                if (hit_has_solid_volume(vc)) {
                    st = vol_stack_enter_exit_val(st, vc.object, vc.volume_index, vc.backfacing);
                }
                trace_self = vec2<u32>(h.tri, h.inst);
                o = o + d * h.t;
                if (left < INF) { left = max(left - h.t, 0.0); }
                continue;
            }
            if (!vc.on_tri && mode != 2u && instance_at(h.inst).info.w == 0u) {
                t0 += h.t + 1e-4;
                trace_self = TRACE_SELF_NONE;
                o = o + d * (h.t + 1e-4);
                if (left < INF) { left = max(left - (h.t + 1e-4), 0.0); }
                continue;
            }
            @if(n2_closures) if (has_cycles_shadow()) {
                var hit_ng = vec3<f32>(0.0);
                let tr = shader_eval_shadow_cycles(h, o, d, &hit_ng);
                if (any(tr > vec3<f32>(0.0)) && tr_steps < max_tr) {
                    tr_steps += 1u;
                    att *= tr;
                    if (all(att <= vec3<f32>(0.0))) {
                        trace_self = TRACE_SELF_NONE;
                        return vec3<f32>(0.0);
                    }
                    if (hit_has_solid_volume(vc)) {
                        st = vol_stack_enter_exit_val(st, vc.object, vc.volume_index, vc.backfacing);
                    }
                    let hit_p = o + d * h.t;
                    if (vc.on_tri) {
                        trace_self = vec2<u32>(h.tri, h.inst);
                        let next_o = ray_offset(hit_p, -hit_ng);
                        let step_t = dot(next_o - o, d);
                        t0 += max(step_t, 0.0);
                        if (left < INF) { left = left - step_t; }
                        o = next_o;
                    } else {
                        trace_self = TRACE_SELF_NONE;
                        t0 += h.t + 1e-4;
                        o = hit_p + d * 1e-4;
                        if (left < INF) { left = left - (h.t + 1e-4); }
                    }
                    continue;
                }
            }
            trace_self = TRACE_SELF_NONE;
            return vec3<f32>(0.0);
        }
        trace_self = TRACE_SELF_NONE;
        return vec3<f32>(0.0);
    }

    fn shadow_ray_vis_vol(t: ShadowTri, r: ShadowRay, shadows: bool, rd: u32, vol_st: VolumeStack) -> vec3<f32> {
        if (r.skip_self) { trace_self = vec2<u32>(t.prim, t.inst); }
        return shadow_tr_cycles_vol(r.P, r.D, r.tmax, shadows, 0u, rd, vol_st);
    }

    fn shadow_ray_sky_vol(t: ShadowTri, r: ShadowRay, rd: u32, vol_st: VolumeStack) -> vec3<f32> {
        if (r.skip_self) { trace_self = vec2<u32>(t.prim, t.inst); }
        return shadow_tr_cycles_vol(r.P, r.D, INF, true, 1u, rd, vol_st);
    }
}

// 这盏灯写进 film 的第几个灯组（LIGHTGROUP_NONE：不进灯组）
fn light_lightgroup(li: Light) -> u32 {
    let slot = li.cy.w & LIGHTGROUP_SLOT_MASK;
    return select(slot, LIGHTGROUP_NONE, slot == LIGHTGROUP_SLOT_MASK);
}

// 世界（环境、背景）写进 film 的第几个灯组（LIGHTGROUP_NONE：不进灯组）。照 Cycles：相机直接看到的背景与反弹后逃逸到
// 背景的光（kernel/film/light_passes.h 的 film_write_background 传 kernel_data.background.lightgroup，每一次弹射都一样，
// 值已乘多重重要性采样的权重）、表面与体积里对背景做的直接光采样（kernel/light/light.h 的 light_sample 取
// object_lightgroup(ls->object)，背景灯那个物体的灯组由 blender/light.cpp 设成世界的灯组；kernel/film/light_passes.h 的
// film_write_direct_light 把阴影射线带的贡献写进它）都进世界的灯组。P.n2.world_lightgroup 存槽位加 1，0 减 1 正是
// LIGHTGROUP_NONE
fn world_lightgroup() -> u32 { return P.n2.world_lightgroup - 1u; }

// 上游点光与聚光的两样附加项：衰减范围的窗与聚光锥（场景脚本的灯才有；场景包的点光 range 是 0、不是聚光，恒为 1）。
// Cycles 的点光没有这两项，聚光锥也不是这个式子
fn local_atten(li: Light, x: vec3<f32>) -> f32 {
    let dl = li.pos.xyz - x;
    let d2 = max(dot(dl, dl), 1e-8);
    var atten = 1.0;
    let range = li.color.w;
    if (range > 0.0) {
        let q = d2 / (range * range);
        let win = clamp(1.0 - q * q, 0.0, 1.0);
        atten *= win * win;
    }
    if (u32(li.pos.w) == 2u) {
        let m = clamp((dot(-dl * inverseSqrt(d2), li.dir.xyz) - li.ext.x) * li.ext.y, 0.0, 1.0);
        atten *= m * m;
    }
    return atten;
}

// 直接光里一盏灯的贡献（已乘 BSDF、MIS 权重与可见性，没乘通量）写进颜色与它的灯组：乘通量，照积分器直接光一处的规矩
// 夹取（上游的亮度夹取；编译开关 sample_clamp 的变体里再照 Cycles 的口径夹），再 film_add_light。照 Cycles 每盏灯单独夹
// （film/light_passes.h film_write_direct_light 按每条阴影射线夹），灯组与颜色加的是同一个值。返回 c 实际进颜色时乘的倍数
// （夹取都是整体乘一个数，再乘 scale）：--signals 的高光份额与光路通道照它算，与进颜色的是同一份
fn film_add_direct(c: vec3<f32>, lightgroup: u32, scale: f32) -> f32 {
    let raw = state.throughput * c;
    var dl = raw;
    if (state.bounce > 0u && !state.legacy.straight) {
        let lum = luminance(dl);
        if (lum > P.misc.x) { dl *= P.misc.x / lum; }
    }
    @if(sample_clamp) dl = film_clamp_contribution(dl, i32(state.bounce));
    // 北冥：抽样的补偿（scale：抽一盏本地灯时乘的盏数、light_pick 的份额）在夹取之后乘：夹的是这一盏灯自己的贡献，与逐盏算时
    // 同一个上限。先乘补偿再夹会把一盏只有上限一半的灯夹到上限、期望只剩上限的 1/盏数
    dl *= scale;
    film_add_light(dl, state.bounce, lightgroup);
    @if(light_passes) film_lp_shadow(dl, film_lp.lamp_diffuse_weight, film_lp.lamp_glossy_weight);
    let before = abs(raw.x) + abs(raw.y) + abs(raw.z);
    return select(0.0, (abs(dl.x) + abs(dl.y) + abs(dl.z)) / before, before > 0.0);
}

// 材质采样的射线在路上打到的一盏灯（已乘 MIS 权重，没乘通量）写进颜色与它的灯组：乘通量，照积分器路上找到的发光一处的规矩
// 夹取（弹射数用这一段射线的顶点号减 1，照 Cycles 的 film_write_surface_emission），再 film_add_light。返回加进颜色的那个值。
fn film_add_forward(c: vec3<f32>, lightgroup: u32) -> vec3<f32> {
    // （卡通外观脸接间接光的射线还没散射：路上直接看到的太阳盘、矩形纯光与介质的自发光都不收，见积分主循环的 toon_gather）
    @if(toon_closure) if (toon_gather) { return vec3<f32>(0.0); }
    var e = state.throughput * c;
    if (state.bounce > 1u && !state.legacy.straight) {
        let lum = luminance(e);
        if (lum > P.misc.x) { e *= P.misc.x / lum; }
    }
    @if(sample_clamp) e = film_clamp_contribution(e, i32(state.bounce) - 1);
    film_add_light(e, state.bounce, lightgroup);
    @if(light_passes) film_lp_forward(e, false);
    return e;
}

// 北冥：参数从 (Surface, Lobes, 视线) 换成着色点。
// 移植的闭包上，平行光与本地灯（本地灯不超过 RIS_EXACT 盏时）照 Cycles 的 integrate_surface_direct_light
// （kernel/integrator/shade_surface.h:319-487）逐盏算：每盏灯各采一次（选灯概率按 1，两侧密度都不乘它：期望与 Cycles 相同），
// 采样照 Cycles（../../shaders/area_light.wgsl 的 sun_light_sample、point_light_sample、area_light_sample），求值经
// surface_shader_bsdf_eval（不多查几何法线），权重 power_heuristic(光源一侧密度, 材质一侧密度)，不做 MIS 的灯材质一侧密度当 0；
// 每盏单独夹取、单独写进颜色与它的灯组（film_add_direct），不进返回值。上游顶替的闭包、本地灯多于 RIS_EXACT 盏、发光三角
// 照旧，材质求值经上游顶替专用的 surface_shader_bsdf_eval_legacy，加进返回值。
fn direct_light(sd: ShadingPoint) -> vec3<f32> {
    var sum = vec3<f32>(0.0);
    state.legacy.dl_spec = vec3<f32>(0.0);
    // 北冥：光路通道：逐盏的灯加进 dl_spec 的那些（返回值里不含它们），末尾减掉，剩下的就是返回值里光泽那一份
    @if(light_passes) var lamp_spec = vec3<f32>(0.0);
    let o = offset_origin(sd.P, sd.Ng);
    let ported = sd.closure[0].kind != CLOSURE_LEGACY;
    // Directional lights: uniformly sampled cone (soft shadows), MIS against BSDF sampling.
    for (var i = 0u; i < select(P.counts2.x, 0u, ported); i++) {
        let li = light_at(i);
        let cos_max = li.dir.w;
        let to_light = -li.dir.xyz;
        let u = rng2(rng_sub(rng_legacy(D_SUN), i));
        let cos_t = 1.0 - u.x * (1.0 - cos_max);
        let sin_t = sqrt(max(0.0, 1.0 - cos_t * cos_t));
        let phi = 2.0 * PI * u.y;
        let tb = basis(to_light);
        let l = tb * vec3<f32>(sin_t * cos(phi), sin_t * sin(phi), cos_t);
        // A light gone black (a moon that has set, the sun at night) costs neither its BSDF nor its shadow ray.
        if (all(li.color.rgb <= vec3<f32>(0.0))) { continue; }
        let e = surface_shader_bsdf_eval_legacy(sd, l, li.x.y);
        let f = e.eval;
        if (any(f > vec3<f32>(0.0))) {
            @if(!n2_vol_homo) let vis = light_vis(li.ext.w >= 0.5, light_origin(sd, o, l), l, INF, rng_sub(rng_legacy(D_SUN_VIS), i));
            @if(n2_vol_homo) var vis = vec3<f32>(0.0);
            @if(n2_vol_homo) if (has(F_VOL_HOMO)) {
                trace_self = TRACE_SELF_NONE;
                vis = shadow_tr_cycles_vol(light_origin(sd, o, l), l, INF, li.ext.w >= 0.5, 0u, rng_sub(rng_legacy(D_SUN_VIS), i), state.volume_stack);
            } else {
                vis = light_vis(li.ext.w >= 0.5, light_origin(sd, o, l), l, INF, rng_sub(rng_legacy(D_SUN_VIS), i));
            }
            if (any(vis > vec3<f32>(0.0))) {
                let pdf_l = 1.0 / (2.0 * PI * (1.0 - cos_max));
                let frac = e.spec_frac;
                let wgt = power_heuristic(pdf_l, surface_shader_bsdf_eval(sd, l, SHADER_USE_MIS).pdf);
                sum += li.color.rgb * f * wgt * tr3(vis);
                state.legacy.dl_spec += li.color.rgb * f * wgt * tr3(vis) * frac;
            }
        }
    }
    // gpu.rs `KernelSwitches::light_pick`: past the camera hit, the directional lights and one of the other kinds a
    // scene has (local lights, emitters, the sky), weighted by their number.
    @if(light_pick) let has_local = P.counts.x > P.counts2.x;
    @if(light_pick) let has_emit = P.counts.y > 0u;
    @if(light_pick) let has_env = P.counts2.y != 0u && (P.env.x > 0.5 || luminance(P.sky_color.rgb) > 0.0);
    @if(light_pick) var take_local = true;
    @if(light_pick) var take_emit = true;
    @if(light_pick) var take_env = true;
    @if(light_pick) var pick_w = 1.0;
    @if(light_pick) let kinds = u32(has_local) + u32(has_emit) + u32(has_env);
    @if(light_pick) if (state.bounce > 0u && kinds > 1u) {
        var k = min(u32(rng1(rng_legacy(D_PICK)) * f32(kinds)), kinds - 1u);
        take_local = has_local && k == 0u;
        if (has_local) { k -= 1u; }
        take_emit = has_emit && k == 0u;
        if (has_emit) { k -= 1u; }
        take_env = has_env && k == 0u;
        pick_w = f32(kinds);
    }
    @if(light_pick) let sum_sun = sum;
    @if(light_pick) let spec_sun = state.legacy.dl_spec;
    // 照 Cycles 逐盏的灯：先平行光（下标在 P.counts2.x 之前），本地灯不超过 RIS_EXACT 盏时接着逐盏算本地灯；本地灯更多时
    // 挑一盏、权重乘挑中概率的倒数，同样走下面逐盏的那一路（灯光链接、灯组、
    // 灯自己的 SHADER_USE_MIS 位都照逐盏的规矩）。原来这时退回上游的 local_lights，三样都丢了。
    // 灯的功率不全相同时按功率挑，挑中概率乘进多重重要性采样的权重（lamp_pick_on）；全相同时均匀挑、权重乘本地灯的盏数，两侧的
    // 密度都不乘。挑一盏是期望不变的估计，与 Cycles 的灯光树（kernel/light/tree.h）期望相同、噪声分布不同
    var want_local = true;
    @if(light_pick) { want_local = take_local; }
    let n_local = P.counts.x - P.counts2.x;
    var lamp_end = select(0u, P.counts2.x, ported);
    let lamp_local = ported && want_local && n_local <= RIS_EXACT;
    if (lamp_local) { lamp_end = P.counts.x; }
    var local_w = 1.0;
    @if(light_pick) { local_w = pick_w; }
    var lamp_count = lamp_end;
    var picked = 0u;
    var pick_p = 1.0;
    var pick_mis = 1.0;
    // （抽灯这一段只在本地灯多于 RIS_EXACT 盏的场景里（场景特性位 F_MANY_LOCAL）：别的场景编译期去掉）
    // （均匀挑那一支一字不改：同一个随机数、同一个下标算法、同一个式子。按功率挑另取一个随机数，两支不共用一个求出来的数，
    // 苹果显卡的着色器编译器才不会把均匀挑那一支的乘法换个结合次序，在少数样本上挑出另一盏）
    if (has(F_MANY_LOCAL) && ported && want_local && !lamp_local && n_local > 0u) {
        if (lamp_pick_on()) {
            picked = lamp_pick(rng1(rng_sub(rng_legacy(D_LOCAL), 0xfffffffdu)));
            pick_p = lamp_pick_share(picked);
            pick_mis = lamp_pick_mis(picked);
            local_w /= pick_p;
            lamp_count = lamp_end + 1u;
        } else {
            picked = P.counts2.x + min(u32(rng1(rng_sub(rng_legacy(D_LOCAL), 0xfffffffeu)) * f32(n_local)), n_local - 1u);
            lamp_count = lamp_end + 1u;
            local_w *= f32(n_local);
        }
    }
    let receiver = light_receiver_set(sd.object);
    let tri = shadow_tri(sd.object, sd.prim, sd.inst, sd.u, sd.v);
    for (var k = 0u; k < lamp_count; k++) {
        let i = select(k, picked, k == lamp_end);
        let li = light_at(i);
        // A light gone black (a moon that has set, the sun at night) costs neither its BSDF nor its shadow ray.
        if (all(li.color.rgb <= vec3<f32>(0.0)) || !light_linked(li, receiver)) { continue; }
        let sun = i < P.counts2.x;
        // （随机数的编号同上游：平行光取 D_SUN、D_SUN_VIS，本地灯取 D_LOCAL 与它的阴影射线那一路，各按灯的下标分开）
        let rd = select(rng_sub(rng_legacy(D_LOCAL), i), rng_sub(rng_legacy(D_SUN), i), sun);
        let rd_vis = select(rng_sub(rng_legacy(D_LOCAL) ^ 0x40000000u, i), rng_sub(rng_legacy(D_SUN_VIS), i), sun);
        let u = rng2(rd);
        var ls = LampSample();
        var le = li.color.rgb;
        if (sun) {
            ls = sun_light_sample(li.dir.xyz, bitcast<f32>(li.cy.y), bitcast<f32>(li.cy.x), u);
        } else if (u32(li.pos.w) == 3u) {
            let r = bm_rect(li);
            let a = area_light_sample(u, sd.P, li.pos.xyz, r.u, r.len_u, r.v, r.len_v, li.dir.xyz, r.invarea);
            if (!a.ok) { continue; }
            ls.P = a.P;
            ls.D = a.D;
            ls.t = a.t;
            ls.pdf = a.pdf;
            ls.eval_fac = a.eval_fac;
            le = bm_rect_le(li, r);
        } else {
            ls = point_light_sample(li.pos.xyz, li.dir.w, bitcast<f32>(li.cy.x), u, sd.P);
            le *= local_atten(li, sd.P);
        }
        // （Cycles 的 light_sample 在密度不大于 0 时不算这盏灯）
        if (!(ls.pdf > 0.0)) { continue; }
        let e = surface_shader_bsdf_eval(sd, ls.D, li.cy.w & SHADER_USE_MIS);
        // （挑出来的那一盏：权重里光源一侧的密度乘挑中概率；均匀挑时与到了弹射上限时 pick_mis 是 1，见 lamp_pick_mis）
        var c = e.sum * (le * (ls.eval_fac / ls.pdf * power_heuristic(select(ls.pdf, ls.pdf * pick_mis, k == lamp_end), e.pdf)));
        // 抽样的补偿在夹取之后乘（film_add_direct）；--signals 与光路通道记的份额照样带上它
        let scale = select(local_w, 1.0, sun);
        if (all(c == vec3<f32>(0.0))) { continue; }
        // 阴影射线：见 shadow_ray，到灯上那一点为止（平行光不设上限）
        @if(!n2_vol_homo) let vis = shadow_ray_vis(tri, shadow_ray(tri, sd.P, sd.N, sd.Ng, ls.D, ls.P, sun), li.ext.w >= 0.5, rd_vis);
        @if(n2_vol_homo) var vis = vec3<f32>(0.0);
        @if(n2_vol_homo) if (has(F_VOL_HOMO)) {
            let sh_st = shadow_volume_stack_for_surface(sd.object, sd.prim, sd.inst, sd.flag, sd.Ng, ls.D);
            vis = shadow_ray_vis_vol(tri, shadow_ray(tri, sd.P, sd.N, sd.Ng, ls.D, ls.P, sun), li.ext.w >= 0.5, rd_vis, sh_st);
        } else {
            vis = shadow_ray_vis(tri, shadow_ray(tri, sd.P, sd.N, sd.Ng, ls.D, ls.P, sun), li.ext.w >= 0.5, rd_vis);
        }
        if (!any(vis > vec3<f32>(0.0))) { continue; }
        c *= tr3(vis);
        // （上游 --signals 的高光份额，照 surface_shader_bsdf_eval_legacy 的写法。用进颜色的那一份算：c 乘 film_add_direct 交回的
        // 夹取与补偿的倍数。拿夹取之前的 c 算，被夹的样本高光份额会大过进颜色的直接光，把漫反射信号吃成 0）
        state.legacy.split_frac = e.glossy / max(e.sum, vec3<f32>(1e-12));
        @if(light_passes) {
            film_lp.lamp_diffuse_weight = film_lp_share(e.diffuse, e.sum);
            film_lp.lamp_glossy_weight = film_lp_share(e.glossy, e.sum);
        }
        let kept = film_add_direct(c, light_lightgroup(li), scale);
        state.legacy.dl_spec += c * kept * state.legacy.split_frac;
        @if(light_passes) { lamp_spec += c * kept * state.legacy.split_frac; }
    }
    // （上游顶替的闭包照旧走上游的本地灯）
    @if(!light_pick) if (!ported) { sum += local_lights(sd, o, sd.P, false, vec3<f32>(0.0), rng_legacy(D_LOCAL)); }
    @if(light_pick) if (take_local && !ported) { sum += local_lights(sd, o, sd.P, false, vec3<f32>(0.0), rng_legacy(D_LOCAL)); }
    // Emissive triangles (incl. rect lights)
    // (Rough glass takes emitters from both sides: as a point without a hemisphere does, the samples and `emit_mis`
    // alike. The tree's bound has no two-sided cosine; without one the estimate is the same, its noise a little more.)
    var ne = sd.legacy.surface.n;
    if (two_sided(sd.legacy.lobes)) { ne = vec3<f32>(0.0); }
    state.legacy.mis_n = ne;
    var emitters = P.counts.y;
    @if(light_pick) if (!take_emit) { emitters = 0u; }
    if (emitters > 0u) {
        var es: ES;
        // With the light tree its candidates are already near the point: P.ltree.y of them at camera hits, one elsewhere.
        // （从没挪动的着色点取：材质采样一侧 emit_mis 从 state.mis_origin_P 算选灯概率，两侧用同一个点）
        if (lt_on()) { es = sample_emitter_ris(sd.P, ne, select(1u, u32(P.ltree.w), state.bounce == 0u), sd, rng_legacy(D_EMIT)); } else if (seen_directly()) { es = sample_emitter_ris(sd.P, ne, select(EMIT_RIS_M / 2u, EMIT_RIS_M, state.bounce == 0u), sd, rng_legacy(D_EMIT)); } else if (P.light_lod.w > 0.0) { es = sample_emitter_ris(sd.P, ne, 2u, sd, rng_legacy(D_EMIT)); } else { es = sample_emitter(sd.P, ne, rng_legacy(D_EMIT)); }
        if (es.pdf_w > 0.0) {
            let e = surface_shader_bsdf_eval_legacy(sd, es.l, 1.0);
            let f = e.eval;
            if (any(f > vec3<f32>(0.0))) {
                @if(!n2_vol_homo) {
                    let vis = emitter_tr(light_origin(sd, o, es.l), es.l, es.dist * 0.999, rng_legacy(D_EMIT_VIS));
                    if (vis > 0.0) {
                        let frac = e.spec_frac;
                        let wgt = power_heuristic(es.pdf_w, surface_shader_bsdf_eval(sd, es.l, SHADER_USE_MIS).pdf) * tr1(vis);
                        sum += es.le * f * wgt * es.w;
                        state.legacy.dl_spec += es.le * f * wgt * es.w * frac;
                    }
                }
                @if(n2_vol_homo) {
                    var vis_rgb = vec3<f32>(0.0);
                    if (has(F_VOL_HOMO)) {
                        let sh_st = shadow_volume_stack_for_surface(sd.object, sd.prim, sd.inst, sd.flag, sd.Ng, es.l);
                        let sr_em = shadow_ray(tri, sd.P, sd.N, sd.Ng, es.l, sd.P + es.l * (es.dist * 0.999), false);
                        if (sr_em.skip_self) { trace_self = vec2<u32>(tri.prim, tri.inst); }
                        vis_rgb = shadow_tr_cycles_vol(sr_em.P, sr_em.D, sr_em.tmax, true, 2u, rng_legacy(D_EMIT_VIS), sh_st);
                    } else {
                        let vis = emitter_tr(light_origin(sd, o, es.l), es.l, es.dist * 0.999, rng_legacy(D_EMIT_VIS));
                        vis_rgb = vec3<f32>(tr1(vis));
                    }
                    if (any(vis_rgb > vec3<f32>(0.0))) {
                        let frac = e.spec_frac;
                        let wgt = power_heuristic(es.pdf_w, surface_shader_bsdf_eval(sd, es.l, SHADER_USE_MIS).pdf);
                        let contrib = es.le * f * wgt * es.w * vis_rgb;
                        sum += contrib;
                        state.legacy.dl_spec += contrib * frac;
                    }
                }
            }
        }
    }
    // Environment
    var env_on = env_sampled() && !state.legacy.lights_only;
    @if(light_pick) env_on = take_env && has_env && !state.legacy.lights_only;
    if (env_on) {
        // (`state.legacy.split_frac` is the sky sample's where its BSDF was not 0; where it was, e is 0.)
        let e = env_light(sd, o);
        if (ported && P.n2.world_lightgroup != 0u) {
            // 北冥：世界进了灯组：环境这一份照逐盏的灯单独进颜色与世界的灯组（同 direct_light_p 的 env_light_direct_p），
            // 不并进返回值。世界没进灯组时走下面原样的那一支，出图逐位不变
            if (any(e > vec3<f32>(0.0))) {
                @if(light_passes) {
                    let ee = surface_shader_bsdf_eval(sd, sample_env(rng_legacy(D_ENV)), SHADER_USE_MIS);
                    film_lp.lamp_diffuse_weight = film_lp_share(ee.diffuse, ee.sum);
                    film_lp.lamp_glossy_weight = film_lp_share(ee.glossy, ee.sum);
                }
                var env_scale = 1.0;
                @if(light_pick) { env_scale = pick_w; }
                let kept = film_add_direct(e, world_lightgroup(), env_scale);
                state.legacy.dl_spec += e * kept * state.legacy.split_frac;
                @if(light_passes) { lamp_spec += e * kept * state.legacy.split_frac; }
            }
        } else {
            sum += e;
            state.legacy.dl_spec += e * state.legacy.split_frac;
        }
    }
    @if(light_pick) if (pick_w > 1.0) {
        sum = sum_sun + (sum - sum_sun) * pick_w;
        state.legacy.dl_spec = spec_sun + (state.legacy.dl_spec - spec_sun) * pick_w;
    }
    // （light_pick 的 pick_w 只在第 0 次弹射之后不是 1，那时直接光不按这一次的份额分，用不到它）
    @if(light_passes) { film_lp.nee_glossy = state.legacy.dl_spec - lamp_spec; }
    return sum;
}

// 北冥：n2_closures 变体（MAX_CLOSURE = 6）专用按指针直接光入口，避免按值拷贝 ~1.1 KB ShadingPoint；
// 同时将移植闭包的环境光与发光三角直接光改走 film_add_direct（不改 film.wgsl 即解决透射直接光光路通道分账）。
@if(n2_closures) {
    fn legacy_light_vis(shadows: bool, o: vec3<f32>, d: vec3<f32>, tmax: f32, rd: u32) -> vec3<f32> {
        @if(n2_vol_homo) if (has(F_VOL_HOMO)) {
            trace_self = TRACE_SELF_NONE;
            return shadow_tr_cycles_vol(o, d, tmax, shadows, 0u, rd, state.volume_stack);
        }
        if (has_cycles_shadow()) {
            trace_self = TRACE_SELF_NONE;
            return shadow_tr_cycles(o, d, tmax, shadows, 0u, rd);
        }
        return light_vis(shadows, o, d, tmax, rd);
    }

    fn legacy_sky_tr(o: vec3<f32>, d: vec3<f32>, rd: u32) -> vec3<f32> {
        @if(n2_vol_homo) if (has(F_VOL_HOMO)) {
            trace_self = TRACE_SELF_NONE;
            return shadow_tr_cycles_vol(o, d, INF, true, 1u, rd, state.volume_stack);
        }
        if (has_cycles_shadow()) {
            trace_self = TRACE_SELF_NONE;
            return shadow_tr_cycles(o, d, INF, true, 1u, rd);
        }
        return sky_tr(o, d, rd);
    }

    fn legacy_emitter_tr(o: vec3<f32>, d: vec3<f32>, tmax: f32, rd: u32) -> vec3<f32> {
        @if(n2_vol_homo) if (has(F_VOL_HOMO)) {
            trace_self = TRACE_SELF_NONE;
            return shadow_tr_cycles_vol(o, d, tmax, true, 2u, rd, state.volume_stack);
        }
        if (has_cycles_shadow()) {
            trace_self = TRACE_SELF_NONE;
            return shadow_tr_cycles(o, d, tmax, true, 2u, rd);
        }
        return vec3<f32>(tr1(emitter_tr(o, d, tmax, rd)));
    }

    fn light_origin_p(sd: ptr<function, ShadingPoint>, o: vec3<f32>, l: vec3<f32>) -> vec3<f32> {
        if ((has(F_GLASS) || has(F_TRANSMISSION) || has(F_SUBSURFACE) || has(F_CLOSURE_GRAPH)) && dot(l, (*sd).Ng) < 0.0) { return offset_origin((*sd).P, -(*sd).Ng); }
        return o;
    }

    fn sample_emitter_ris_p(x: vec3<f32>, n: vec3<f32>, m: u32, sd: ptr<function, ShadingPoint>, rd: u32) -> ES {
        var r = ES(vec3<f32>(0.0), vec3<f32>(0.0, 1.0, 0.0), 0.0, 0.0, 0.0);
        var wsum = 0.0;
        var pick_b = vec2<f32>(0.0);
        var pick_ph = 0.0;
        var pick_e = vec4<f32>(0.0);
        var pick_sel = 0.0;
        for (var k = 0u; k < m; k++) {
            let dk = rng_sub(rd, k);
            let pk = emitter_draw(x, n, dk);
            let e = pk.e;
            let bb = rng3(rng_sub(dk, 1u));
            var b1 = bb.x;
            var b2 = bb.y;
            if (pk.p <= 0.0) { continue; }
            if (b1 + b2 > 1.0) { b1 = 1.0 - b1; b2 = 1.0 - b2; }
            let em = emitter_tri_at(bitcast<u32>(e.x));
            let e1 = em.e1;
            let e2 = em.e2;
            let lp = em.v0 + e1 * b1 + e2 * b2;
            let ln = normalize(cross(e1, e2));
            let dl = lp - x;
            let d2 = max(dot(dl, dl), 1e-8);
            let l = dl * inverseSqrt(d2);
            var g = abs(dot(ln, l)) * select(max(dot(n, l), 0.0), 1.0, dot(n, n) == 0.0) / d2;
            if (m > 1u) { g = abs(dot(ln, l)) * luminance(surface_shader_bsdf_eval_legacy_p(sd, l, 1.0).eval) / d2; }
            let lk = emitter_lod(em);
            var w = select(P.misc.y * g / lk, pk.w * g / pk.p, lt_on());
            var ae = e.w;
            if (has(F_PEMIT) && e.w < 0.0) {
                ae = 0.5 * length(cross(e1, e2));
                if (ae <= 0.0) { continue; }
                w *= ae / -e.w;
            }
            if (w <= 0.0) { continue; }
            wsum += w;
            if (bb.z * wsum < w) {
                pick_b = vec2<f32>(b1, b2);
                pick_ph = pk.w / (abs(e.w) * lk) * g;
                pick_e = vec4<f32>(e.x, e.y, e.z / lk, ae);
                pick_sel = pk.p;
            }
        }
        if (pick_ph <= 0.0) { return r; }
        let em = emitter_tri_at(bitcast<u32>(pick_e.x));
        let e1 = em.e1;
        let e2 = em.e2;
        let lp = em.v0 + e1 * pick_b.x + e2 * pick_b.y;
        let ln = normalize(cross(e1, e2));
        let dl = lp - x;
        let d2 = dot(dl, dl);
        let dist = sqrt(d2);
        let l = dl / dist;
        var cos_l = dot(ln, -l);
        let m_card = material_at(bitcast<u32>(tri_attr(em.tri).uv.w)).tex1.z == MAT_EMITTER_CARD;
        if (!m_card) { cos_l = abs(cos_l); }
        if (cos_l <= 0.0) { return r; }
        r.le = shader_eval_emission(em, pick_b.x, pick_b.y, l);
        r.l = l;
        r.dist = dist;
        r.pdf_w = select(pick_e.z / P.emit_power.x / pick_e.w * d2 / cos_l, pick_sel / pick_e.w * d2 / cos_l, lt_on());
        r.w = (wsum / f32(m)) / pick_ph * cos_l / d2;
        return r;
    }

    fn local_lights_p(sd: ptr<function, ShadingPoint>, o: vec3<f32>, x: vec3<f32>, vol: bool, d: vec3<f32>, rd: u32) -> vec3<f32> {
        let nd = P.counts2.x;
        let nl = P.counts.x - nd;
        if (nl == 0u) { return vec3<f32>(0.0); }
        var sum = vec3<f32>(0.0);
        var first = nd;
        var count = nl;
        if (!vol && (seen_directly() || nl <= RIS_EXACT)) {
            let ns = P.counts2.w;
            let n_sh = P.counts.x - ns;
            let end = select(ns, P.counts.x, n_sh <= RIS_EXACT || nl <= RIS_EXACT);
            var i = nd;
            loop {
                if (i >= end) { break; }
                let gs = light_group_at((i - nd) / LIGHT_GROUP);
                let gend = min(i + LIGHT_GROUP, end);
                if (distance(x, gs.xyz) > gs.w) {
                    i = gend;
                    continue;
                }
                for (; i < gend; i++) {
                    let li = light_at(i);
                    if (all(li.color.rgb <= vec3<f32>(0.0))) { continue; }
                    let dc = li.pos.xyz - x;
                    let reach = li.color.w + select(li.dir.w, length(li.ext.xyz) + li.dir.w, u32(li.pos.w) == 3u);
                    if (li.color.w > 0.0 && dot(dc, dc) > reach * reach) { continue; }
                    if (u32(li.pos.w) != 3u && dot(dc, (*sd).Ng) < -li.dir.w && !two_sided((*sd).legacy.lobes)) { continue; }
                    let ls = local_light(li, x, rng2(rng_sub(rd, i)));
                    if (all(ls.c <= vec3<f32>(0.0))) { continue; }
                    let e = surface_shader_bsdf_eval_legacy_p(sd, ls.l, li.x.y);
                    let f = e.eval;
                    if (any(f > vec3<f32>(0.0))) {
                        let vis = legacy_light_vis(li.ext.w >= 0.5, light_origin_p(sd, o, ls.l), ls.sl, ls.dist * 0.999, rng_sub(rd ^ 0x40000000u, i));
                        if (any(vis > vec3<f32>(0.0))) {
                            var c = ls.c;
                            if (ls.pdf > 0.0) { c *= power_heuristic(ls.pdf * lamp_pick_mis(i), surface_shader_bsdf_eval_p(sd, ls.l, SHADER_USE_MIS).pdf); }
                            let att = tr3_cycles(vis);
                            sum += c * f * att;
                            state.legacy.dl_spec += c * f * att * e.spec_frac;
                        }
                    }
                }
            }
            if (end == P.counts.x) { return sum; }
            first = ns;
            count = n_sh;
        }
        let m_cand = select(3u, RIS_M, seen_directly());
        var nt = 0u;
        if (has(F_LISTS) && !vol && lt_list_n > 0u) { nt = min(select(P.ltile.w / 2u, P.ltile.w, seen_directly()), lt_list_n); }
        let step = f32(lt_list_n) / f32(max(nt, 1u));
        let listed = step * f32(m_cand) / f32(count);
        var at = 0.0;
        if (nt > 0u) { at = rng1(rng_sub(rd ^ 0x80000000u, 0x2000u)); }
        var wsum = 0.0;
        var pick = 0u;
        var pick_ph = 0.0;
        var pick_ls: LS;
        for (var k = 0u; k < m_cand + nt; k++) {
            var r4: vec4<f32>;
            var idx: u32;
            var stands = 1.0;
            if (k < m_cand) {
                r4 = rng4(rng_sub(rd ^ 0x80000000u, k));
                idx = first + min(u32(r4.x * f32(count)), count - 1u);
            } else {
                r4 = rng4(rng_sub(rd ^ 0x80000000u, 0x1000u + k));
                idx = u32(list_load(lt_list + min(u32((f32(k - m_cand) + at) * step), lt_list_n - 1u)).x);
                if (idx < first || idx >= first + count) { continue; }
                stands = listed;
            }
            let ls = local_light(light_at(idx), x, r4.yz);
            var ph = luminance(ls.c);
            if (vol) { ph *= light_at(idx).x.x; } else if (two_sided((*sd).legacy.lobes)) { ph *= abs(dot((*sd).legacy.surface.n, ls.l)); } else { ph *= max(dot((*sd).legacy.surface.n, ls.l), 0.0) + 0.05 * max(dot((*sd).Ng, ls.l), 0.0); }
            if (ph <= 0.0) { continue; }
            if (nt > 0u && k < m_cand && lt_in_list(idx)) { continue; }
            let w = ph * stands;
            wsum += w;
            if (r4.w * wsum < w) {
                pick = idx;
                pick_ph = ph;
                pick_ls = ls;
            }
        }
        if (pick_ph > 0.0) {
            var c: vec3<f32>;
            var frac = vec3<f32>(0.0);
            let lk = light_at(pick).x;
            if (vol) { c = pick_ls.c * hg_phase(P.vol.y, dot(pick_ls.l, d)) * lk.x; } else {
                let e = surface_shader_bsdf_eval_legacy_p(sd, pick_ls.l, lk.y);
                c = pick_ls.c * e.eval;
                frac = e.spec_frac;
            }
            if (any(c > vec3<f32>(0.0))) {
                let vis = legacy_light_vis(light_at(pick).ext.w >= 0.5, light_origin_p(sd, o, pick_ls.l), pick_ls.sl, pick_ls.dist * 0.999, rng_sub(rd, 0xffffffffu));
                if (!vol && pick_ls.pdf > 0.0) { c *= power_heuristic(pick_ls.pdf * lamp_pick_mis(pick), surface_shader_bsdf_eval_p(sd, pick_ls.l, SHADER_USE_MIS).pdf); }
                if (any(vis > vec3<f32>(0.0))) {
                    let r = c * tr3_cycles(vis) * (wsum * f32(count) / (f32(m_cand) * pick_ph));
                    sum += r;
                    if (!vol) { state.legacy.dl_spec += r * frac; }
                    if (has(F_LISTS) && !vol && state.bounce == 0u) { lt_fb = pick; }
                }
            }
        }
        return sum;
    }

    fn env_light_legacy_p(sd: ptr<function, ShadingPoint>, o: vec3<f32>) -> vec3<f32> {
        let l = sample_env(rng_legacy(D_ENV));
        let f = surface_shader_bsdf_eval_legacy_p(sd, l, 1.0).eval;
        if (any(f > vec3<f32>(0.0))) {
            let pdf_e = env_pdf(l);
            if (pdf_e > 0.0) {
                let vis = legacy_sky_tr(light_origin_p(sd, o, l), l, rng_legacy(D_ENV_VIS));
                if (any(vis > vec3<f32>(0.0))) { return env_radiance(l) * f * power_heuristic(pdf_e, surface_shader_bsdf_eval_p(sd, l, SHADER_USE_MIS).pdf) / pdf_e * tr3_cycles(vis); }
            }
        }
        return vec3<f32>(0.0);
    }

    fn env_light_direct_p(sd: ptr<function, ShadingPoint>, tri: ShadowTri, scale: f32) -> vec3<f32> {
        let l = sample_env(rng_legacy(D_ENV));
        let e = surface_shader_bsdf_eval_p(sd, l, SHADER_USE_MIS);
        if (!any(e.sum > vec3<f32>(0.0))) { return vec3<f32>(0.0); }
        let pdf_e = env_pdf(l);
        if (!(pdf_e > 0.0)) { return vec3<f32>(0.0); }
        @if(!n2_vol_homo) let vis = shadow_ray_sky(tri, shadow_ray(tri, (*sd).P, (*sd).N, (*sd).Ng, l, (*sd).P, true), rng_legacy(D_ENV_VIS));
        @if(n2_vol_homo) var vis = vec3<f32>(0.0);
        @if(n2_vol_homo) if (has(F_VOL_HOMO)) {
            let sh_st = shadow_volume_stack_for_surface((*sd).object, (*sd).prim, (*sd).inst, (*sd).flag, (*sd).Ng, l);
            vis = shadow_ray_sky_vol(tri, shadow_ray(tri, (*sd).P, (*sd).N, (*sd).Ng, l, (*sd).P, true), rng_legacy(D_ENV_VIS), sh_st);
        } else {
            vis = shadow_ray_sky(tri, shadow_ray(tri, (*sd).P, (*sd).N, (*sd).Ng, l, (*sd).P, true), rng_legacy(D_ENV_VIS));
        }
        if (!any(vis > vec3<f32>(0.0))) { return vec3<f32>(0.0); }
        let c = env_radiance(l) * e.sum * power_heuristic(pdf_e, e.pdf) / pdf_e * tr3_cycles(vis);
        state.legacy.split_frac = e.glossy / max(e.sum, vec3<f32>(1e-12));
        @if(light_passes) {
            let nz = e.sum != vec3<f32>(0.0);
            let dw_e = select(film_lp_share(e.diffuse, e.sum), vec3<f32>(1.0), (e.diffuse == e.sum) & nz);
            film_lp.lamp_diffuse_weight = dw_e;
            film_lp.lamp_glossy_weight = select(film_lp_share(e.glossy, e.sum), vec3<f32>(1.0) - dw_e, (e.diffuse + e.glossy == e.sum) & nz);
        }
        let kept = film_add_direct(c, world_lightgroup(), scale);
        return c * kept * state.legacy.split_frac;
    }

    fn direct_light_p(sd: ptr<function, ShadingPoint>) -> vec3<f32> {
        var sum = vec3<f32>(0.0);
        state.legacy.dl_spec = vec3<f32>(0.0);
        @if(light_passes) var lamp_spec = vec3<f32>(0.0);
        let o = offset_origin((*sd).P, (*sd).Ng);
        let ported = (*sd).closure[0].kind != CLOSURE_LEGACY;
        for (var i = 0u; i < select(P.counts2.x, 0u, ported); i++) {
            let li = light_at(i);
            let cos_max = li.dir.w;
            let to_light = -li.dir.xyz;
            let u = rng2(rng_sub(rng_legacy(D_SUN), i));
            let cos_t = 1.0 - u.x * (1.0 - cos_max);
            let sin_t = sqrt(max(0.0, 1.0 - cos_t * cos_t));
            let phi = 2.0 * PI * u.y;
            let tb = basis(to_light);
            let l = tb * vec3<f32>(sin_t * cos(phi), sin_t * sin(phi), cos_t);
            if (all(li.color.rgb <= vec3<f32>(0.0))) { continue; }
            let e = surface_shader_bsdf_eval_legacy_p(sd, l, li.x.y);
            let f = e.eval;
            if (any(f > vec3<f32>(0.0))) {
                let vis = legacy_light_vis(li.ext.w >= 0.5, light_origin_p(sd, o, l), l, INF, rng_sub(rng_legacy(D_SUN_VIS), i));
                if (any(vis > vec3<f32>(0.0))) {
                    let pdf_l = 1.0 / (2.0 * PI * (1.0 - cos_max));
                    let frac = e.spec_frac;
                    let wgt = power_heuristic(pdf_l, surface_shader_bsdf_eval_p(sd, l, SHADER_USE_MIS).pdf);
                    let att = tr3_cycles(vis);
                    sum += li.color.rgb * f * wgt * att;
                    state.legacy.dl_spec += li.color.rgb * f * wgt * att * frac;
                }
            }
        }
        @if(light_pick) let has_local = P.counts.x > P.counts2.x;
        @if(light_pick) let has_emit = P.counts.y > 0u;
        @if(light_pick) let has_env = P.counts2.y != 0u && (P.env.x > 0.5 || luminance(P.sky_color.rgb) > 0.0);
        @if(light_pick) var take_local = true;
        @if(light_pick) var take_emit = true;
        @if(light_pick) var take_env = true;
        @if(light_pick) var pick_w = 1.0;
        @if(light_pick) let kinds = u32(has_local) + u32(has_emit) + u32(has_env);
        @if(light_pick) if (state.bounce > 0u && kinds > 1u) {
            var k = min(u32(rng1(rng_legacy(D_PICK)) * f32(kinds)), kinds - 1u);
            take_local = has_local && k == 0u;
            if (has_local) { k -= 1u; }
            take_emit = has_emit && k == 0u;
            if (has_emit) { k -= 1u; }
            take_env = has_env && k == 0u;
            pick_w = f32(kinds);
        }
        @if(light_pick) let sum_sun = sum;
        @if(light_pick) let spec_sun = state.legacy.dl_spec;
        var want_local = true;
        @if(light_pick) { want_local = take_local; }
        let n_local = P.counts.x - P.counts2.x;
        var lamp_end = select(0u, P.counts2.x, ported);
        let lamp_local = ported && want_local && n_local <= RIS_EXACT;
        if (lamp_local) { lamp_end = P.counts.x; }
        var pick_scale = 1.0;
        @if(light_pick) { pick_scale = pick_w; }
        var local_w = pick_scale;
        var lamp_count = lamp_end;
        var picked = 0u;
        var pick_p = 1.0;
        var pick_mis = 1.0;
        if (has(F_MANY_LOCAL) && ported && want_local && !lamp_local && n_local > 0u) {
            if (lamp_pick_on()) {
                picked = lamp_pick(rng1(rng_sub(rng_legacy(D_LOCAL), 0xfffffffdu)));
                pick_p = lamp_pick_share(picked);
                pick_mis = lamp_pick_mis(picked);
                local_w /= pick_p;
                lamp_count = lamp_end + 1u;
            } else {
                picked = P.counts2.x + min(u32(rng1(rng_sub(rng_legacy(D_LOCAL), 0xfffffffeu)) * f32(n_local)), n_local - 1u);
                lamp_count = lamp_end + 1u;
                local_w *= f32(n_local);
            }
        }
        let receiver = light_receiver_set((*sd).object);
        let tri = shadow_tri((*sd).object, (*sd).prim, (*sd).inst, (*sd).u, (*sd).v);
        for (var k = 0u; k < lamp_count; k++) {
            let i = select(k, picked, k == lamp_end);
            let li = light_at(i);
            if (all(li.color.rgb <= vec3<f32>(0.0)) || !light_linked(li, receiver)) { continue; }
            let sun = i < P.counts2.x;
            let rd = select(rng_sub(rng_legacy(D_LOCAL), i), rng_sub(rng_legacy(D_SUN), i), sun);
            let rd_vis = select(rng_sub(rng_legacy(D_LOCAL) ^ 0x40000000u, i), rng_sub(rng_legacy(D_SUN_VIS), i), sun);
            let u = rng2(rd);
            var ls = LampSample();
            var le = li.color.rgb;
            if (sun) {
                ls = sun_light_sample(li.dir.xyz, bitcast<f32>(li.cy.y), bitcast<f32>(li.cy.x), u);
            } else if (u32(li.pos.w) == 3u) {
                let r = bm_rect(li);
                let a = area_light_sample(u, (*sd).P, li.pos.xyz, r.u, r.len_u, r.v, r.len_v, li.dir.xyz, r.invarea);
                if (!a.ok) { continue; }
                ls.P = a.P;
                ls.D = a.D;
                ls.t = a.t;
                ls.pdf = a.pdf;
                ls.eval_fac = a.eval_fac;
                le = bm_rect_le(li, r);
            } else {
                ls = point_light_sample(li.pos.xyz, li.dir.w, bitcast<f32>(li.cy.x), u, (*sd).P);
                le *= local_atten(li, (*sd).P);
            }
            if (!(ls.pdf > 0.0)) { continue; }
            let e = surface_shader_bsdf_eval_p(sd, ls.D, li.cy.w & SHADER_USE_MIS);
            var c = e.sum * (le * (ls.eval_fac / ls.pdf * power_heuristic(select(ls.pdf, ls.pdf * pick_mis, k == lamp_end), e.pdf)));
            let scale = select(local_w, 1.0, sun);
            if (all(c == vec3<f32>(0.0))) { continue; }
            @if(!n2_vol_homo) let vis = shadow_ray_vis(tri, shadow_ray(tri, (*sd).P, (*sd).N, (*sd).Ng, ls.D, ls.P, sun), li.ext.w >= 0.5, rd_vis);
            @if(n2_vol_homo) var vis = vec3<f32>(0.0);
            @if(n2_vol_homo) if (has(F_VOL_HOMO)) {
                let sh_st = shadow_volume_stack_for_surface((*sd).object, (*sd).prim, (*sd).inst, (*sd).flag, (*sd).Ng, ls.D);
                vis = shadow_ray_vis_vol(tri, shadow_ray(tri, (*sd).P, (*sd).N, (*sd).Ng, ls.D, ls.P, sun), li.ext.w >= 0.5, rd_vis, sh_st);
            } else {
                vis = shadow_ray_vis(tri, shadow_ray(tri, (*sd).P, (*sd).N, (*sd).Ng, ls.D, ls.P, sun), li.ext.w >= 0.5, rd_vis);
            }
            if (!any(vis > vec3<f32>(0.0))) { continue; }
            c *= tr3_cycles(vis);
            state.legacy.split_frac = e.glossy / max(e.sum, vec3<f32>(1e-12));
            @if(light_passes) {
                let nz = e.sum != vec3<f32>(0.0);
                let dw_l = select(film_lp_share(e.diffuse, e.sum), vec3<f32>(1.0), (e.diffuse == e.sum) & nz);
                film_lp.lamp_diffuse_weight = dw_l;
                film_lp.lamp_glossy_weight = select(film_lp_share(e.glossy, e.sum), vec3<f32>(1.0) - dw_l, (e.diffuse + e.glossy == e.sum) & nz);
            }
            let kept = film_add_direct(c, light_lightgroup(li), scale);
            state.legacy.dl_spec += c * kept * state.legacy.split_frac;
            @if(light_passes) { lamp_spec += c * kept * state.legacy.split_frac; }
        }
        @if(!light_pick) if (!ported) { sum += local_lights_p(sd, o, (*sd).P, false, vec3<f32>(0.0), rng_legacy(D_LOCAL)); }
        @if(light_pick) if (take_local && !ported) { sum += local_lights_p(sd, o, (*sd).P, false, vec3<f32>(0.0), rng_legacy(D_LOCAL)); }
        var ne = (*sd).legacy.surface.n;
        if (two_sided((*sd).legacy.lobes) || (ported && surface_shader_has_transmission_p(sd))) { ne = vec3<f32>(0.0); }
        state.legacy.mis_n = ne;
        var emitters = P.counts.y;
        @if(light_pick) if (!take_emit) { emitters = 0u; }
        if (emitters > 0u) {
            var es: ES;
            if (lt_on()) { es = sample_emitter_ris_p((*sd).P, ne, select(1u, u32(P.ltree.w), state.bounce == 0u), sd, rng_legacy(D_EMIT)); } else if (seen_directly()) { es = sample_emitter_ris_p((*sd).P, ne, select(EMIT_RIS_M / 2u, EMIT_RIS_M, state.bounce == 0u), sd, rng_legacy(D_EMIT)); } else if (P.light_lod.w > 0.0) { es = sample_emitter_ris_p((*sd).P, ne, 2u, sd, rng_legacy(D_EMIT)); } else { es = sample_emitter((*sd).P, ne, rng_legacy(D_EMIT)); }
            if (es.pdf_w > 0.0) {
                if (ported) {
                    let e = surface_shader_bsdf_eval_p(sd, es.l, SHADER_USE_MIS);
                    if (any(e.sum > vec3<f32>(0.0))) {
                        var vis_rgb = vec3<f32>(0.0);
                        @if(n2_vol_homo) if (has(F_VOL_HOMO)) {
                            let sh_st = shadow_volume_stack_for_surface((*sd).object, (*sd).prim, (*sd).inst, (*sd).flag, (*sd).Ng, es.l);
                            let sr_em = shadow_ray(tri, (*sd).P, (*sd).N, (*sd).Ng, es.l, (*sd).P + es.l * (es.dist * 0.999), false);
                            if (sr_em.skip_self) { trace_self = vec2<u32>(tri.prim, tri.inst); }
                            vis_rgb = shadow_tr_cycles_vol(sr_em.P, sr_em.D, sr_em.tmax, true, 2u, rng_legacy(D_EMIT_VIS), sh_st);
                        } else if (has_cycles_shadow()) {
                            let sr_em = shadow_ray(tri, (*sd).P, (*sd).N, (*sd).Ng, es.l, (*sd).P + es.l * (es.dist * 0.999), false);
                            if (sr_em.skip_self) { trace_self = vec2<u32>(tri.prim, tri.inst); }
                            vis_rgb = shadow_tr_cycles(sr_em.P, sr_em.D, sr_em.tmax, true, 2u, rng_legacy(D_EMIT_VIS));
                        } else {
                            let vis = emitter_tr(light_origin_p(sd, o, es.l), es.l, es.dist * 0.999, rng_legacy(D_EMIT_VIS));
                            vis_rgb = vec3<f32>(tr1(vis));
                        }
                        @if(!n2_vol_homo) if (has_cycles_shadow()) {
                            let sr_em = shadow_ray(tri, (*sd).P, (*sd).N, (*sd).Ng, es.l, (*sd).P + es.l * (es.dist * 0.999), false);
                            if (sr_em.skip_self) { trace_self = vec2<u32>(tri.prim, tri.inst); }
                            vis_rgb = shadow_tr_cycles(sr_em.P, sr_em.D, sr_em.tmax, true, 2u, rng_legacy(D_EMIT_VIS));
                        } else {
                            let vis = emitter_tr(light_origin_p(sd, o, es.l), es.l, es.dist * 0.999, rng_legacy(D_EMIT_VIS));
                            vis_rgb = vec3<f32>(tr1(vis));
                        }
                        if (any(vis_rgb > vec3<f32>(0.0))) {
                            let c = es.le * e.sum * (power_heuristic(es.pdf_w, e.pdf) * es.w) * tr3_cycles(vis_rgb);
                            state.legacy.split_frac = e.glossy / max(e.sum, vec3<f32>(1e-12));
                            @if(light_passes) {
                                let nz = e.sum != vec3<f32>(0.0);
                                let dw_em = select(film_lp_share(e.diffuse, e.sum), vec3<f32>(1.0), (e.diffuse == e.sum) & nz);
                                film_lp.lamp_diffuse_weight = dw_em;
                                film_lp.lamp_glossy_weight = select(film_lp_share(e.glossy, e.sum), vec3<f32>(1.0) - dw_em, (e.diffuse + e.glossy == e.sum) & nz);
                            }
                            let kept = film_add_direct(c, LIGHTGROUP_NONE, pick_scale);
                            state.legacy.dl_spec += c * kept * state.legacy.split_frac;
                            @if(light_passes) { lamp_spec += c * kept * state.legacy.split_frac; }
                        }
                    }
                } else {
                    let e = surface_shader_bsdf_eval_legacy_p(sd, es.l, 1.0);
                    let f = e.eval;
                    if (any(f > vec3<f32>(0.0))) {
                        let vis = legacy_emitter_tr(light_origin_p(sd, o, es.l), es.l, es.dist * 0.999, rng_legacy(D_EMIT_VIS));
                        if (any(vis > vec3<f32>(0.0))) {
                            let frac = e.spec_frac;
                            let wgt = power_heuristic(es.pdf_w, surface_shader_bsdf_eval_p(sd, es.l, SHADER_USE_MIS).pdf) * es.w;
                            let contrib = es.le * f * wgt * tr3_cycles(vis);
                            sum += contrib;
                            state.legacy.dl_spec += contrib * frac;
                        }
                    }
                }
            }
        }
        var env_on = env_sampled() && !state.legacy.lights_only;
        @if(light_pick) env_on = take_env && has_env && !state.legacy.lights_only;
        if (env_on) {
            if (ported) {
                let env_spec = env_light_direct_p(sd, tri, pick_scale);
                state.legacy.dl_spec += env_spec;
                @if(light_passes) { lamp_spec += env_spec; }
            } else {
                let e = env_light_legacy_p(sd, o);
                sum += e;
                state.legacy.dl_spec += e * state.legacy.split_frac;
            }
        }
        @if(light_pick) if (pick_w > 1.0) {
            sum = sum_sun + (sum - sum_sun) * pick_w;
            state.legacy.dl_spec = spec_sun + (state.legacy.dl_spec - spec_sun) * pick_w;
        }
        @if(light_passes) { film_lp.nee_glossy = state.legacy.dl_spec - lamp_spec; }
        return sum;
    }
}

@if(n2_closures && last_sun && !last_direct) fn sun_light_p(sd: ptr<function, ShadingPoint>) -> vec3<f32> {
    var sum = vec3<f32>(0.0);
    let o = offset_origin((*sd).P, (*sd).Ng);
    for (var i = 0u; i < P.counts2.x; i++) {
        let li = light_at(i);
        if (all(li.color.rgb <= vec3<f32>(0.0))) { continue; }
        let cos_max = li.dir.w;
        let to_light = -li.dir.xyz;
        let u = rng2(rng_sub(rng_legacy(D_SUN), i));
        let cos_t = 1.0 - u.x * (1.0 - cos_max);
        let sin_t = sqrt(max(0.0, 1.0 - cos_t * cos_t));
        let phi = 2.0 * PI * u.y;
        let l = basis(to_light) * vec3<f32>(sin_t * cos(phi), sin_t * sin(phi), cos_t);
        let f = surface_shader_bsdf_eval_legacy_p(sd, l, li.x.y).eval;
        if (any(f > vec3<f32>(0.0))) {
            let vis = legacy_light_vis(li.ext.w >= 0.5, light_origin_p(sd, o, l), l, INF, rng_sub(rng_legacy(D_SUN_VIS), i));
            if (any(vis > vec3<f32>(0.0))) {
                let pdf_l = 1.0 / (2.0 * PI * (1.0 - cos_max));
                sum += li.color.rgb * f * power_heuristic(pdf_l, surface_shader_bsdf_eval_p(sd, l, SHADER_USE_MIS).pdf) * tr3_cycles(vis);
            }
        }
    }
    return sum;
}
