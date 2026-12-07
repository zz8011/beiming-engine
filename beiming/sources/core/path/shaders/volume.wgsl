// 源自 ThreeRT（github.com/meshy-dev/ThreeRT）固定提交 c946cc96bdb08979224e851a7fc67a066b1b456b 的 renderer/shaders/pathtrace.wgsl（北冥按阶段分出的一段：体积：大气透视、雾与介质），MIT 许可，版权人 Meshy LLC（2026）。这个文件北冥有没有改过、改了什么，见 ../PROVENANCE.md，许可全文见 ../LICENSE-upstream.txt。
// SPDX-FileCopyrightText: 2026 Meshy LLC
// SPDX-FileCopyrightText: 2011-2022 Blender Foundation
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
// SPDX-License-Identifier: MIT AND Apache-2.0
// 多方许可。上游与北冥新写部分为 MIT；照 Cycles（Blender v5.2.3，路径相对 intern/cycles/）移植的均质体积堆栈、
// 解析自发光、等角/距离多重重要性采样与相函数积分部分为 Apache-2.0（许可全文见仓库根的 LICENSES/Apache-2.0.txt）：
//   - kernel/integrator/volume_stack.h（volume_stack_enter_exit、volume_stack_clean）
//   - kernel/integrator/intersect_volume_stack.h（integrator_volume_stack_init、integrator_volume_stack_update_for_subsurface）
//   - kernel/integrator/shade_volume.h（volume_integrate_homogeneous、volume_direct_scatter_mis、integrate_volume_phase_scatter）
// ------------------------------------------------------------------------------------------------
// The sky's aerial perspective (F_AERIAL): the atmosphere between a viewer and a surface. Its extinction is the
// SkyAtmosphere's own (sky.rs Atmosphere::earth): Rayleigh 5.8 / 13.6 / 33.1 per 1000 km and Mie 4.0 x scale + 0.44 per
// 1000 km at sea level (y = 0), thinning with scale heights of 8 km and 1.2 km, times P.aerial.x. The light it
// scatters toward the viewer is taken as the sky's own radiance at the horizon in the ray's direction, (1 - T) of it:
// a horizontal ray through the same air ends on that horizon, so far land fades into the sky behind it.
fn aerial_od(y0: f32, dy: f32, t: f32, h: f32) -> f32 {
    // the integral of exp(-(y0 + dy s) / h) over s < t
    let a = exp(-max(y0, -500.0) / h);
    let k = dy / h;
    if (abs(k * t) < 1e-4) { return a * t; }
    return a * (1.0 - exp(clamp(-k * t, -80.0, 80.0))) / k;
}

fn aerial_tr(o: vec3<f32>, d: vec3<f32>, t: f32) -> vec3<f32> {
    let rayleigh = vec3<f32>(5.802e-6, 13.558e-6, 33.1e-6) * P.aerial.y;
    let mie = 3.996e-6 * P.aerial.z + 0.444e-6;
    return exp(-P.aerial.x * (rayleigh * aerial_od(o.y, d.y, t, 8000.0) + mie * aerial_od(o.y, d.y, t, 1200.0)));
}

// The sky a little above the horizon (2.3 degrees: clear of the baked sky's fade to its black lower half), or where
// the ray points if higher: the haze's light, and what camera rays see of the sky near the horizon with F_AERIAL, so
// that the hazed land meets the sky without the fade's dark seam.
fn aerial_light(d: vec3<f32>) -> vec3<f32> {
    return env_radiance(normalize(vec3<f32>(d.x, max(d.y, 0.04), d.z)));
}

// Exponential height fog: extinction density * exp(-falloff * (y - height)).

fn fog_base(o: vec3<f32>, d: vec3<f32>, t0: f32) -> f32 {
    return P.fog.x * exp(clamp(-P.fog.y * (o.y + d.y * t0 - P.fog.z), -80.0, 80.0));
}

// Optical depth along o + d t, t in [t0, t1].
fn fog_depth(o: vec3<f32>, d: vec3<f32>, t0: f32, t1: f32) -> f32 {
    let len = t1 - t0;
    if (len <= 0.0) { return 0.0; }
    let a = fog_base(o, d, t0);
    let k = P.fog.y * d.y;
    if (abs(k * len) < 1e-4) { return a * len; }
    return a * (1.0 - exp(clamp(-k * len, -80.0, 80.0))) / k;
}

// Single scattering along a camera ray segment: one distance sampled by optical depth, then lights (RIS), one
// emissive point and the directional lights, each with a shadow ray. `tr` = segment transmittance.
fn fog_scatter(o: vec3<f32>, d: vec3<f32>, t0: f32, t1: f32, tr: f32, rd: u32) -> vec3<f32> {
    let r2 = rng2(rd);
    let pe = 1.0 - tr;
    if (pe < 1e-4) { return vec3<f32>(0.0); }
    let tau = -log(max(1.0 - r2.x * pe, 1e-8));
    let a = fog_base(o, d, t0) * max(P.vol.z, 1e-3);
    let k = P.fog.y * d.y;
    var t = tau / max(a, 1e-12);
    if (abs(k) > 1e-6) { t = -log(max(1.0 - tau * k / a, 1e-8)) / k; }
    let x = o + d * (t0 + clamp(t, 0.0, t1 - t0));
    var ls = vec3<f32>(0.0);
    for (var i = 0u; i < P.counts2.x; i++) {
        let li = light_at(i);
        let l = -li.dir.xyz;
        if (all(li.color.rgb <= vec3<f32>(0.0))) { continue; } // black: no shadow ray (direct_light)
        let vis = light_vis(li.ext.w >= 0.5, x, l, INF, rng_sub(rd, 0x30u + i));
        if (any(vis > vec3<f32>(0.0))) { ls += li.color.rgb * hg_phase(P.vol.y, dot(l, d)) * li.x.x * tr3(vis); }
    }
    // One shadow ray: either the local lights (RIS) or one emissive point, chosen with equal odds when both exist.
    let has_l = P.counts.x > P.counts2.x;
    let has_e = P.counts.y > 0u;
    let both = has_l && has_e;
    let use_e = has_e && (!has_l || r2.y < 0.5);
    let wk = select(1.0, 2.0, both);
    if (use_e) {
        // Emitters picked by global power are mostly far away from a fog point: resample 4 candidates by their
        // unshadowed contribution here (RIS), one shadow ray for the winner.
        var wsum = 0.0;
        var pick: ES;
        var pick_t = 0.0;
        for (var c = 0u; c < 4u; c++) {
            state.mis_origin_P = x;
            state.legacy.mis_n = vec3<f32>(0.0);
            let es = sample_emitter(x, vec3<f32>(0.0), rng_sub(rd, 0x10u + c));
            if (es.pdf_w <= 0.0) { continue; }
            let t = luminance(es.le) * hg_phase(P.vol.y, dot(es.l, d));
            let w = t / es.pdf_w;
            if (w <= 0.0) { continue; }
            wsum += w;
            if (rng1(rng_sub(rd, 0x20u + c)) * wsum < w) {
                pick = es;
                pick_t = t;
            }
        }
        if (pick_t > 0.0) {
            let vis = any_tr(x, pick.l, pick.dist * 0.999, rng_sub(rd, 0x40u));
            if (vis > 0.0) { ls += wk * pick.le * hg_phase(P.vol.y, dot(pick.l, d)) * (wsum / (4.0 * pick_t)) * tr1(vis); }
        }
    } else if (has_l) {
        // 北冥：local_lights 改成收着色点；雾里的散射点没有表面，传一个全 0 的（`vol` 为真时不读它）
        var dummy_sd: ShadingPoint;
        @if(!n2_closures) ls += wk * local_lights(dummy_sd, x, x, true, d, rng_sub(rd, 0x50u));
        @if(n2_closures) ls += wk * local_lights_p(&dummy_sd, x, x, true, d, rng_sub(rd, 0x50u));
    }
    return P.vol.x * P.vol2.rgb * pe * ls;
}

// ------------------------------------------------------------------------------------------------
// Bounded participating media (F_MEDIA): `VolumeMesh` nodes, a box or sphere each, whose volume function gives
// extinction, albedo and emission at a point (docs/MATERIAL_FUNCTIONS.md, "Volume functions"). Paths sample them by
// delta tracking, shadow rays by ratio tracking (Novák et al. 2018); single and multiple scattering, emission.

struct VIn {
    p: vec3<f32>,      // world position, m
    lp: vec3<f32>,     // position in the volume's own space: the box [-0.5, 0.5]^3 / the sphere of radius 0.5
    time: f32,         // scene time, s
    custom: vec4<f32>, // the node's customData
    grid: vec2<u32>, // the node's density grid: its first layer in the atlas, its cells (10 bits an axis; 0: none)
};

struct VOut {
    extinction: f32,    // 1/m (clamped to the volume's majorant)
    albedo: vec3<f32>,  // scattering / extinction
    emission: vec3<f32>, // emitted radiance per metre (absorption x emitted radiance)
};

// The node's density grid at `lp` (the volume's own space, the box [-0.5, 0.5]^3): field A's four numbers, trilinear
// between cell centres, the border cells' beyond them; zeros for a node without a grid.
fn vgrid(i: VIn, lp: vec3<f32>) -> vec4<f32> {
    if (i.grid.y == 0u) { return vec4<f32>(0.0); }
    let n = vec3<f32>(vec3<u32>(i.grid.y & 1023u, (i.grid.y >> 10u) & 1023u, (i.grid.y >> 20u) & 1023u));
    let c = clamp((lp + 0.5) * n, vec3<f32>(0.5), n - 0.5) + vec3<f32>(0.0, 0.0, f32(i.grid.x));
    return textureSampleLevel(grid_tex, samp, c / vec3<f32>(textureDimensions(grid_tex)), 0.0);
}

// @volume-functions-begin
fn volume_function(f: u32, i: VIn, p: array<vec4<f32>, 8>) -> VOut { return VOut(0.0, vec3<f32>(1.0), vec3<f32>(0.0)); }
// @volume-functions-end

fn medium_local(m: Medium, x: vec3<f32>) -> vec3<f32> {
    return vec3<f32>(dot(m.w0.xyz, x) + m.w0.w, dot(m.w1.xyz, x) + m.w1.w, dot(m.w2.xyz, x) + m.w2.w);
}

// The ray's (o + d t) parameter interval inside medium m (x > y: it misses).
fn medium_span(m: Medium, o: vec3<f32>, d: vec3<f32>) -> vec2<f32> {
    let lo = medium_local(m, o);
    let ld = vec3<f32>(dot(m.w0.xyz, d), dot(m.w1.xyz, d), dot(m.w2.xyz, d));
    // (Its node hidden: scene.rs MEDIUM_HIDDEN. No ray crosses it.)
    if (m.a.y >= 2u) { return vec2<f32>(1.0, 0.0); }
    if (m.a.y == 1u) {
        let a = dot(ld, ld);
        let b = dot(lo, ld);
        let disc = b * b - a * (dot(lo, lo) - 0.25);
        if (disc < 0.0 || a <= 0.0) { return vec2<f32>(1.0, 0.0); }
        let r = sqrt(disc);
        return vec2<f32>((-b - r) / a, (-b + r) / a);
    }
    let inv = 1.0 / select(ld, vec3<f32>(1e-20), abs(ld) < vec3<f32>(1e-20));
    let ta = (vec3<f32>(-0.5) - lo) * inv;
    let tb = (vec3<f32>(0.5) - lo) * inv;
    let lo_t = min(ta, tb);
    let hi_t = max(ta, tb);
    return vec2<f32>(max(max(lo_t.x, lo_t.y), lo_t.z), min(min(hi_t.x, hi_t.y), hi_t.z));
}

fn medium_eval(k: u32, x: vec3<f32>) -> VOut {
    let m = medium_at(k);
    var i: VIn;
    i.p = x;
    i.lp = medium_local(m, x);
    i.time = P.time.x;
    i.custom = m.c;
    i.grid = vec2<u32>(bitcast<u32>(m.b.z), bitcast<u32>(m.b.w));
    var r = volume_function(m.a.x, i, m.p);
    r.extinction = clamp(r.extinction, 0.0, m.b.x);
    return r;
}

struct Track { t: f32, albedo: vec3<f32>, g: f32, emission: vec3<f32> };

// Delta tracking along o + d t, t < tmax: the first real collision (t < 0: none) with its albedo and HG anisotropy,
// and the emission met on the way (emission / majorant at every tentative collision). The ray is taken a stretch at
// a time, between the points where it enters or leaves a medium: in each the media it is in are one medium, their
// majorants and their coefficients summed (media may overlap). A collision is one of theirs, by extinction.
// (Until 2026-11-13 each medium was tracked whole, in the order the ray entered them: a collision in the first hid
// what a medium inside it emitted or scattered before that point: a fire inside smoke was drawn behind the smoke.)
fn media_track(o: vec3<f32>, d: vec3<f32>, tmax: f32, rd: u32) -> Track {
    var stp = 0u;
    var r = Track(-1.0, vec3<f32>(1.0), 0.0, vec3<f32>(0.0));
    let n = min(u32(P.time.w), 32u);
    var t = 0.0;
    for (var s = 0u; s <= 2u * n; s++) {
        var mask = 0u;
        var mj = 0.0;
        var end = tmax;
        for (var k = 0u; k < n; k++) {
            let sp = medium_span(medium_at(k), o, d);
            let a = max(sp.x, 0.0);
            let b = min(sp.y, tmax);
            if (a >= b) { continue; }
            if (a > t) {
                end = min(end, a);
            } else if (b > t) {
                mask |= 1u << k;
                mj += medium_at(k).b.x;
                end = min(end, b);
            }
        }
        if (mask != 0u && mj > 0.0) {
            loop {
                let r3 = rng_hash3(rng_sub(rd, stp));
                stp++;
                t -= log(1.0 - r3.x) / mj;
                if (t >= end) { break; }
                var st = 0.0;
                var em = vec3<f32>(0.0);
                for (var k = 0u; k < n; k++) {
                    if (((mask >> k) & 1u) == 0u) { continue; }
                    let v = medium_eval(k, o + d * t);
                    st += v.extinction;
                    em += v.emission;
                    // The medium a collision here is in: each by its extinction (the first without a draw).
                    if (v.extinction > 0.0 && (st <= v.extinction || rng_hash(rng_sub(rng_sub(rd, stp), k), 0u) * st < v.extinction)) {
                        r.albedo = v.albedo;
                        r.g = medium_at(k).b.y;
                    }
                }
                r.emission += em / mj;
                if (r3.z * mj < st) {
                    r.t = t;
                    return r;
                }
            }
        }
        if (end >= tmax) { break; }
        t = end;
    }
    r.albedo = vec3<f32>(1.0);
    r.g = 0.0;
    return r;
}

// Transmittance through the media along o + d t, t < tmax (ratio tracking; an unbiased estimate).
fn media_tr(o: vec3<f32>, d: vec3<f32>, tmax: f32, rd: u32) -> f32 {
    var tr = 1.0;
    let n = min(u32(P.time.w), 32u);
    for (var k = 0u; k < n; k++) {
        let sp = medium_span(medium_at(k), o, d);
        let b = min(sp.y, tmax);
        let mj = medium_at(k).b.x;
        if (max(sp.x, 0.0) >= b || mj <= 0.0) { continue; }
        var t = max(sp.x, 0.0);
        var step = 0u;
        loop {
            t -= log(1.0 - rng_hash(rng_sub(rd, (k << 24u) + step), 0u)) / mj;
            step++;
            if (t >= b) { break; }
            tr *= 1.0 - medium_eval(k, o + d * t).extinction / mj;
            if (tr < 1e-4) { return 0.0; }
        }
    }
    return tr;
}

// A direction scattered from `d` by the Henyey-Greenstein phase function (its pdf: hg_phase(g, dot(d, result))).
fn sample_hg(d: vec3<f32>, g: f32) -> vec3<f32> {
    let r = rng2(rng_legacy(D_PHASE));
    let u = r.x;
    var ct = 1.0 - 2.0 * u;
    if (abs(g) > 1e-3) {
        let q = (1.0 - g * g) / (1.0 - g + 2.0 * g * u);
        ct = (1.0 + g * g - q * q) / (2.0 * g);
    }
    let st = sqrt(max(0.0, 1.0 - ct * ct));
    let phi = 2.0 * PI * r.y;
    return basis(d) * vec3<f32>(st * cos(phi), st * sin(phi), ct);
}

// Direct light scattered at x along a path travelling in direction d (phase function HG g; shadow rays through the
// media), MIS against phase sampling where the light can also be hit: directional disks, emitters, the environment.
fn phase_direct(x: vec3<f32>, d: vec3<f32>, g: f32, rd: u32) -> vec3<f32> {
    var sum = vec3<f32>(0.0);
    for (var i = 0u; i < P.counts2.x; i++) {
        let li = light_at(i);
        let cos_max = li.dir.w;
        let u = rng2(rng_sub(rd, i));
        let cos_t = 1.0 - u.x * (1.0 - cos_max);
        let sin_t = sqrt(max(0.0, 1.0 - cos_t * cos_t));
        let phi = 2.0 * PI * u.y;
        let l = basis(-li.dir.xyz) * vec3<f32>(sin_t * cos(phi), sin_t * sin(phi), cos_t);
        if (all(li.color.rgb <= vec3<f32>(0.0))) { continue; } // black: no shadow ray (direct_light)
        let ph = hg_phase(g, dot(l, d));
        let vis = light_vis(li.ext.w >= 0.5, x, l, INF, rng_sub(rd, 0x100u + i));
        if (any(vis > vec3<f32>(0.0))) {
            sum += li.color.rgb * tr3(vis) * ph * power_heuristic(1.0 / (2.0 * PI * (1.0 - cos_max)), ph);
        }
    }
    let nd = P.counts2.x;
    let nl = P.counts.x - nd;
    if (nl > 0u) {
        var wsum = 0.0;
        var pick = 0u;
        var pick_w = 0.0;
        var pick_ls: LS;
        for (var k = 0u; k < 3u; k++) {
            let r4 = rng4(rng_sub(rd, 0x200u + k));
            let idx = nd + min(u32(r4.x * f32(nl)), nl - 1u);
            let ls = local_light(light_at(idx), x, r4.yz);
            let wk = luminance(ls.c) * hg_phase(g, dot(ls.l, d));
            if (wk <= 0.0) { continue; }
            wsum += wk;
            if (r4.w * wsum < wk) {
                pick = idx;
                pick_w = wk;
                pick_ls = ls;
            }
        }
        if (pick_w > 0.0) {
            let vis = light_vis(light_at(pick).ext.w >= 0.5, x, pick_ls.sl, pick_ls.dist * 0.999, rng_sub(rd, 0x300u));
            if (any(vis > vec3<f32>(0.0))) { sum += pick_ls.c * tr3(vis) * hg_phase(g, dot(pick_ls.l, d)) * (wsum * f32(nl) / (3.0 * pick_w)); }
        }
    }
    if (P.counts.y > 0u) {
        state.mis_origin_P = x;
        state.legacy.mis_n = vec3<f32>(0.0);
        let es = sample_emitter(x, vec3<f32>(0.0), rng_sub(rd, 0x400u));
        if (es.pdf_w > 0.0) {
            let vis = any_tr(x, es.l, es.dist * 0.999, rng_sub(rd, 0x401u));
            if (vis > 0.0) {
                let ph = hg_phase(g, dot(es.l, d));
                sum += es.le * ph * power_heuristic(es.pdf_w, ph) * es.w * tr1(vis);
            }
        }
    }
    if (P.counts2.y != 0u && (P.env.x > 0.5 || luminance(P.sky_color.rgb) > 0.0)) {
        let l = sample_env(rng_sub(rd, 0x500u));
        let pdf_e = env_pdf(l);
        if (pdf_e > 0.0) {
            let vis = sky_tr(x, l, rng_sub(rd, 0x501u));
            if (any(vis > vec3<f32>(0.0))) {
                let ph = hg_phase(g, dot(l, d));
                sum += env_radiance(l) * ph * power_heuristic(pdf_e, ph) / pdf_e * tr3(vis);
            }
        }
    }
    return sum;
}

// ------------------------------------------------------------------------------------------------
// 北冥：Cycles 均质体积（吸收、散射、原理化均质体积、体积堆栈、Beer-Lambert 阴影与等角/距离 MIS）。
// 仅在 n2_vol_homo（含 F_VOL_HOMO）变体编入，与上游 F_MEDIA 物理隔离，无均质体积场景着色器零改动。
@if(n2_vol_homo) {
    const VOL_EVENT_ATTENUATED: u32 = 0u;
    const VOL_EVENT_SCATTERED: u32 = 1u;
    const VOL_EVENT_TERMINATED: u32 = 2u;

    struct VolumeStackEntry {
        object: u32,
        volume: u32,
    };

    struct VolumeStack {
        entries: array<VolumeStackEntry, 8>,
    };

    struct VolObjSet {
        items: array<u32, 8>,
    };

    fn vol_stack_entry_none() -> VolumeStackEntry {
        var e = VolumeStackEntry();
        e.object = OBJECT_NONE;
        e.volume = VOLUME_NONE;
        return e;
    }

    fn vol_stack_empty() -> VolumeStack {
        let none = vol_stack_entry_none();
        var st = VolumeStack();
        st.entries[0] = none;
        st.entries[1] = none;
        st.entries[2] = none;
        st.entries[3] = none;
        st.entries[4] = none;
        st.entries[5] = none;
        st.entries[6] = none;
        st.entries[7] = none;
        return st;
    }

    // 全部体积堆栈下标访问严格走常量 switch，防止 Apple Metal 与 SPIR-V 后端退化为栈内存溢出
    fn vol_stack_get(st: VolumeStack, i: u32) -> VolumeStackEntry {
        switch (i) {
            case 0u: { return st.entries[0]; }
            case 1u: { return st.entries[1]; }
            case 2u: { return st.entries[2]; }
            case 3u: { return st.entries[3]; }
            case 4u: { return st.entries[4]; }
            case 5u: { return st.entries[5]; }
            case 6u: { return st.entries[6]; }
            default: { return st.entries[7]; }
        }
    }

    fn vol_stack_set(st_in: VolumeStack, i: u32, e: VolumeStackEntry) -> VolumeStack {
        var st = st_in;
        switch (i) {
            case 0u: { st.entries[0] = e; }
            case 1u: { st.entries[1] = e; }
            case 2u: { st.entries[2] = e; }
            case 3u: { st.entries[3] = e; }
            case 4u: { st.entries[4] = e; }
            case 5u: { st.entries[5] = e; }
            case 6u: { st.entries[6] = e; }
            default: { st.entries[7] = e; }
        }
        return st;
    }

    fn vol_obj_get(s: VolObjSet, i: u32) -> u32 {
        switch (i) {
            case 0u: { return s.items[0]; }
            case 1u: { return s.items[1]; }
            case 2u: { return s.items[2]; }
            case 3u: { return s.items[3]; }
            case 4u: { return s.items[4]; }
            case 5u: { return s.items[5]; }
            case 6u: { return s.items[6]; }
            default: { return s.items[7]; }
        }
    }

    fn vol_obj_set(s_in: VolObjSet, i: u32, v: u32) -> VolObjSet {
        var s = s_in;
        switch (i) {
            case 0u: { s.items[0] = v; }
            case 1u: { s.items[1] = v; }
            case 2u: { s.items[2] = v; }
            case 3u: { s.items[3] = v; }
            case 4u: { s.items[4] = v; }
            case 5u: { s.items[5] = v; }
            case 6u: { s.items[6] = v; }
            default: { s.items[7] = v; }
        }
        return s;
    }

    fn vol_stack_is_empty(st: VolumeStack) -> bool {
        return st.entries[0].volume == VOLUME_NONE;
    }

    fn vol_stack_bottom_object(st: VolumeStack) -> u32 {
        return st.entries[0].object;
    }

    // Cycles kernel/integrator/volume_stack.h:48-114: volume_stack_enter_exit
    fn vol_stack_enter_exit_val(st_in: VolumeStack, object: u32, volume: u32, backfacing: bool) -> VolumeStack {
        if (volume == VOLUME_NONE) { return st_in; }
        var st = st_in;
        let none = vol_stack_entry_none();
        if (backfacing) {
            for (var i = 0u; i < VOLUME_STACK_SIZE; i++) {
                let e = vol_stack_get(st, i);
                if (e.volume == VOLUME_NONE) { break; }
                if (e.object == object && e.volume == volume) {
                    for (var j = i; j < VOLUME_STACK_SIZE - 1u; j++) {
                        let nxt = vol_stack_get(st, j + 1u);
                        st = vol_stack_set(st, j, nxt);
                        if (nxt.volume == VOLUME_NONE) { break; }
                    }
                    st = vol_stack_set(st, VOLUME_STACK_SIZE - 1u, none);
                    return st;
                }
            }
            return st;
        }
        var end = 0u;
        for (var i = 0u; i < VOLUME_STACK_SIZE; i++) {
            let e = vol_stack_get(st, i);
            if (e.volume == VOLUME_NONE) {
                end = i;
                break;
            }
            if (e.object == object && e.volume == volume) {
                return st;
            }
            end = i + 1u;
        }
        if (end >= VOLUME_STACK_SIZE - 1u) { return st; }
        var ne = VolumeStackEntry();
        ne.object = object;
        ne.volume = volume;
        st = vol_stack_set(st, end, ne);
        st = vol_stack_set(st, end + 1u, none);
        return st;
    }

    // Cycles kernel/integrator/volume_stack.h:130-139: volume_stack_clean（射向无穷远时仅保留世界体积，防精度漂移残留物体体积）
    fn vol_stack_clean_val(st_in: VolumeStack) -> VolumeStack {
        var st = st_in;
        let none = vol_stack_entry_none();
        if (P.n2.world_volume != VOLUME_NONE) {
            var we = VolumeStackEntry();
            we.object = OBJECT_NONE;
            we.volume = P.n2.world_volume;
            st = vol_stack_set(st, 0u, we);
            st = vol_stack_set(st, 1u, none);
        } else {
            st = vol_stack_set(st, 0u, none);
        }
        return st;
    }

    // 命中点穿过体积边界的轻量化几何与材质信息（避免完整 ShadingPoint 构造）
    struct HitVolCrossing {
        object: u32,
        mat_flags: u32,
        volume_index: u32,
        backfacing: bool,
        on_tri: bool,
        P: vec3<f32>,
        ng: vec3<f32>,
    };

    fn hit_vol_crossing(h: Hit, o: vec3<f32>, d: vec3<f32>) -> HitVolCrossing {
        var vc = HitVolCrossing();
        var ng: vec3<f32>;
        var m: Material;
        if (is_proc(h)) {
            let r = instance_at(h.inst);
            let hd = r.info.x;
            let mi = pword(pword(hd + 7u) + min((h.tri >> 23u) & 0xffu, pword(hd + 3u) - 1u));
            m = material_at(mi);
            vc.object = r.info.y;
            vc.on_tri = false;
            vc.P = o + d * h.t;
            ng = proc_normal(h);
        } else {
            let ti = h.tri;
            let v0 = tri_verts[ti * 3u].xyz;
            var e1 = tri_verts[ti * 3u + 1u].xyz - v0;
            var e2 = tri_verts[ti * 3u + 2u].xyz - v0;
            var a = tri_attr(ti);
            var p = v0 + h.u * e1 + h.v * e2;
            if (has(F_INST) && h.inst != NO_INST) {
                let r = instance_at(h.inst);
                p = inst_vec(r, p) + vec3<f32>(r.m0.w, r.m1.w, r.m2.w);
                e1 = inst_vec(r, e1);
                e2 = inst_vec(r, e2);
                a = inst_attr(r, a);
            }
            let obj_id = object_of(a);
            vc.object = obj_id;
            vc.on_tri = true;
            vc.P = p;
            m = material_at(bitcast<u32>(a.uv.w));
            ng = normalize(cross(e1, e2));
            if (non_finite(ng) || dot(ng, ng) < 0.5) { ng = -d; }
            if (has(F_INST) && h.inst != NO_INST && (object_ext_at(obj_id).object_flag & SD_OBJECT_NEGATIVE_SCALE) != 0u) {
                ng = -ng;
            }
        }
        vc.backfacing = !(dot(ng, d) < 0.0);
        if (vc.backfacing) { ng = -ng; }
        vc.ng = ng;
        vc.mat_flags = m.flags;
        vc.volume_index = m.volume_index;
        return vc;
    }

    fn hit_is_volume_only(vc: HitVolCrossing) -> bool {
        return (vc.mat_flags & MATERIAL_FLAG_VOLUME_ONLY) != 0u;
    }

    // 薄壁面（MATERIAL_FLAG_THIN_WALLED）严禁入栈/出栈，防止开放片面泄漏体积
    fn hit_has_solid_volume(vc: HitVolCrossing) -> bool {
        return (vc.mat_flags & MATERIAL_FLAG_HAS_VOLUME) != 0u
            && (vc.mat_flags & MATERIAL_FLAG_THIN_WALLED) == 0u
            && vc.volume_index != VOLUME_NONE;
    }

    fn mat_for_surface_prim(prim: u32, inst: u32) -> Material {
        if (has(F_PROC) && (prim & PROC_BIT) != 0u) {
            let r = instance_at(inst);
            let hd = r.info.x;
            let mi = pword(pword(hd + 7u) + min((prim >> 23u) & 0xffu, pword(hd + 3u) - 1u));
            return material_at(mi);
        }
        var a = tri_attr(prim);
        if (has(F_INST) && inst != NO_INST) { a = inst_attr(instance_at(inst), a); }
        return material_at(bitcast<u32>(a.uv.w));
    }

    fn volume_stack_update_on_surface(st_in: VolumeStack, object: u32, prim: u32, inst: u32, sd_flag: u32) -> VolumeStack {
        if (P.n2.has_object_volumes == 0u) { return st_in; }
        let m = mat_for_surface_prim(prim, inst);
        if ((m.flags & MATERIAL_FLAG_HAS_VOLUME) == 0u || (m.flags & MATERIAL_FLAG_THIN_WALLED) != 0u || m.volume_index == VOLUME_NONE) {
            return st_in;
        }
        return vol_stack_enter_exit_val(st_in, object, m.volume_index, (sd_flag & SD_BACKFACING) != 0u);
    }

    // 背面透射阴影射线先按当前表面更新阴影体积堆栈（Cycles shade_surface.h:454-458）
    fn shadow_volume_stack_for_surface(object: u32, prim: u32, inst: u32, sd_flag: u32, sd_Ng: vec3<f32>, dir: vec3<f32>) -> VolumeStack {
        if (P.n2.has_object_volumes == 0u || !(dot(dir, sd_Ng) < 0.0)) {
            return state.volume_stack;
        }
        return volume_stack_update_on_surface(state.volume_stack, object, prim, inst, sd_flag);
    }

    // Cycles kernel/integrator/intersect_volume_stack.h:82-180: integrator_volume_stack_init
    fn volume_stack_init(ray_P: vec3<f32>) -> VolumeStack {
        var st = vol_stack_empty();
        var stack_index = 0u;
        if (P.n2.world_volume != VOLUME_NONE) {
            var we = VolumeStackEntry();
            we.object = OBJECT_NONE;
            we.volume = P.n2.world_volume;
            st = vol_stack_set(st, 0u, we);
            stack_index = 1u;
        }
        if (P.n2.has_object_volumes == 0u) {
            return st;
        }
        let probe_D = normalize(vec3<f32>(0.013, 0.9998, 0.015));
        var probe_o = ray_P;
        var enclosed = VolObjSet();
        var enclosed_n = 0u;
        trace_self = TRACE_SELF_NONE;
        for (var step = 0u; step < 32u; step++) {
            if (stack_index >= VOLUME_STACK_SIZE - 1u) { break; }
            let h = trace(probe_o, probe_D, INF, TRACE_CLOSEST);
            if (h.tri == 0xffffffffu) { break; }
            let vc = hit_vol_crossing(h, probe_o, probe_D);
            if (hit_has_solid_volume(vc)) {
                if (vc.backfacing) {
                    var need_add = true;
                    for (var i = 0u; i < enclosed_n; i++) {
                        if (vol_obj_get(enclosed, i) == vc.object) {
                            need_add = false;
                            break;
                        }
                    }
                    if (need_add) {
                        for (var i = 0u; i < stack_index; i++) {
                            if (vol_stack_get(st, i).object == vc.object) {
                                need_add = false;
                                break;
                            }
                        }
                    }
                    if (need_add && stack_index < VOLUME_STACK_SIZE - 1u) {
                        var ne = VolumeStackEntry();
                        ne.object = vc.object;
                        ne.volume = vc.volume_index;
                        st = vol_stack_set(st, stack_index, ne);
                        stack_index += 1u;
                        st = vol_stack_set(st, stack_index, vol_stack_entry_none());
                    }
                } else if (enclosed_n < VOLUME_STACK_SIZE) {
                    enclosed = vol_obj_set(enclosed, enclosed_n, vc.object);
                    enclosed_n += 1u;
                }
            }
            if (vc.on_tri) {
                trace_self = vec2<u32>(h.tri, h.inst);
                probe_o = ray_offset(vc.P, -vc.ng);
            } else {
                trace_self = TRACE_SELF_NONE;
                probe_o = vc.P + probe_D * 1e-4;
            }
        }
        trace_self = TRACE_SELF_NONE;
        return st;
    }

    // Cycles kernel/integrator/intersect_volume_stack.h:16-80: integrator_volume_stack_update_for_subsurface
    fn volume_stack_update_for_subsurface(st_in: VolumeStack, entry_P: vec3<f32>, exit_P: vec3<f32>, sss_object: u32) -> VolumeStack {
        if (P.n2.has_object_volumes == 0u) { return st_in; }
        let diff = exit_P - entry_P;
        let dist = len_ccl(diff);
        if (!(dist > 1e-7)) { return st_in; }
        let dir = diff / dist;
        var o = entry_P;
        var left = dist;
        var st = st_in;
        trace_self = TRACE_SELF_NONE;
        for (var step = 0u; step < 32u; step++) {
            if (!(left > 0.0)) { break; }
            let h = trace(o, dir, left, TRACE_CLOSEST);
            if (h.tri == 0xffffffffu) { break; }
            let vc = hit_vol_crossing(h, o, dir);
            if (vc.object != sss_object && hit_has_solid_volume(vc)) {
                st = vol_stack_enter_exit_val(st, vc.object, vc.volume_index, vc.backfacing);
            }
            if (vc.on_tri) {
                trace_self = vec2<u32>(h.tri, h.inst);
                let next_o = ray_offset(vc.P, -vc.ng);
                let step_t = max(dot(next_o - o, dir), 0.0);
                left -= step_t;
                o = next_o;
            } else {
                trace_self = TRACE_SELF_NONE;
                o = vc.P + dir * 1e-4;
                left -= h.t + 1e-4;
            }
        }
        trace_self = TRACE_SELF_NONE;
        return st;
    }

    struct VolumeCoeffs {
        sigma_t: vec3<f32>,
        sigma_s: vec3<f32>,
        emission: vec3<f32>,
    };

    fn volume_stack_eval_sigma_t(st: VolumeStack) -> vec3<f32> {
        var sigma_t = vec3<f32>(0.0);
        for (var i = 0u; i < VOLUME_STACK_SIZE; i++) {
            let e = vol_stack_get(st, i);
            if (e.volume == VOLUME_NONE) { break; }
            sigma_t += cycles_volume_at(e.volume).sigma_t_g.xyz;
        }
        return sigma_t;
    }

    fn volume_stack_eval_coeffs(st: VolumeStack) -> VolumeCoeffs {
        var c = VolumeCoeffs();
        c.sigma_t = vec3<f32>(0.0);
        c.sigma_s = vec3<f32>(0.0);
        c.emission = vec3<f32>(0.0);
        for (var i = 0u; i < VOLUME_STACK_SIZE; i++) {
            let e = vol_stack_get(st, i);
            if (e.volume == VOLUME_NONE) { break; }
            let v = cycles_volume_at(e.volume);
            c.sigma_t += v.sigma_t_g.xyz;
            c.sigma_s += v.sigma_s_f.xyz;
            c.emission += v.emission_p.xyz;
        }
        return c;
    }

    struct VolumePhaseEval {
        pdf: f32,
        eval_s: vec3<f32>,
    };

    fn volume_shader_phase_eval(st: VolumeStack, ray_D: vec3<f32>, wo: vec3<f32>) -> VolumePhaseEval {
        let cos_t = dot(ray_D, wo);
        var eval_s = vec3<f32>(0.0);
        var pdf_num = 0.0;
        var sw_sum = 0.0;
        for (var i = 0u; i < VOLUME_STACK_SIZE; i++) {
            let e = vol_stack_get(st, i);
            if (e.volume == VOLUME_NONE) { break; }
            let v = cycles_volume_at(e.volume);
            let ss = v.sigma_s_f.xyz;
            let sw = average(ss);
            if (sw > 0.0) {
                let hg = phase_henyey_greenstein(cos_t, v.sigma_t_g.w);
                eval_s += ss * hg;
                pdf_num += sw * hg;
                sw_sum += sw;
            }
        }
        var out = VolumePhaseEval();
        out.eval_s = eval_s;
        out.pdf = select(0.0, pdf_num / sw_sum, sw_sum > 0.0);
        return out;
    }

    struct VolumePhaseSample {
        pdf: f32,
        wo: vec3<f32>,
        eval_s: vec3<f32>,
    };

    fn volume_shader_phase_sample(st: VolumeStack, ray_D: vec3<f32>, rand2: vec2<f32>, rand_pick: f32) -> VolumePhaseSample {
        var out = VolumePhaseSample();
        var sw_sum = 0.0;
        for (var i = 0u; i < VOLUME_STACK_SIZE; i++) {
            let e = vol_stack_get(st, i);
            if (e.volume == VOLUME_NONE) { break; }
            sw_sum += average(cycles_volume_at(e.volume).sigma_s_f.xyz);
        }
        if (!(sw_sum > 0.0)) { return out; }
        let pick_t = rand_pick * sw_sum;
        var acc = 0.0;
        var g_pick = 0.0;
        for (var i = 0u; i < VOLUME_STACK_SIZE; i++) {
            let e = vol_stack_get(st, i);
            if (e.volume == VOLUME_NONE) { break; }
            let v = cycles_volume_at(e.volume);
            let sw = average(v.sigma_s_f.xyz);
            if (sw > 0.0) {
                acc += sw;
                g_pick = v.sigma_t_g.w;
                if (pick_t < acc) { break; }
            }
        }
        let ps = phase_henyey_greenstein_sample(ray_D, g_pick, rand2);
        let pe = volume_shader_phase_eval(st, ray_D, ps.wo);
        out.wo = ps.wo;
        out.eval_s = pe.eval_s;
        out.pdf = pe.pdf;
        return out;
    }

    // 体积直接光累加：保值舍入屏障确保开启/关闭 light_passes 时颜色通道 0-bit 逐位一致；
    // 首次散射在表面后的间接体积散射归入对应表面光路通道，首次散射在体积内则不混入表面通道。
    fn film_add_volume_direct(c: vec3<f32>, lightgroup: u32, scale: f32) {
        var dl = state.throughput * c;
        if (state.bounce > 0u && !state.legacy.straight) {
            let lum = luminance(dl);
            if (lum > P.misc.x) { dl *= P.misc.x / lum; }
        }
        @if(sample_clamp) dl = film_clamp_contribution(dl, i32(state.bounce));
        dl *= scale;
        let mask = select(0u, 1u, P.integrator.sobol_index_mask == 0u);
        dl = bitcast<vec3<f32>>(bitcast<vec3<u32>>(dl) ^ vec3<u32>(mask));
        film_add_light(dl, state.bounce, lightgroup);
        @if(light_passes) if (film_lp.kind == LIGHT_PATH_SURFACE) {
            film_lp_shadow(dl, vec3<f32>(0.0), vec3<f32>(0.0));
        }
    }

    // 均质体积段直接光：局部光源走 50/50 距离 + 等角幂启发式 MIS，远距太阳光/发光三角/环境光走距离采样
    fn volume_direct_light(ray_P: vec3<f32>, ray_D: vec3<f32>, seg_t: f32, coeff: VolumeCoeffs, albedo_seg: vec3<f32>) {
        if (!(seg_t > 0.0)) { return; }
        let rd = rng_legacy(D_VOL_LIGHT);
        let receiver = light_receiver_set(vol_stack_bottom_object(state.volume_stack));
        let nd = P.counts2.x;
        let nl = P.counts.x - nd;

        // 1. 平行光（远距光源：距离采样）
        for (var i = 0u; i < nd; i++) {
            let li = light_at(i);
            if (all(li.color.rgb <= vec3<f32>(0.0)) || !light_linked(li, receiver)) { continue; }
            let r4 = rng4(rng_sub(rd, 0x2000u + i));
            let ch = volume_sample_channel(albedo_seg, state.throughput, r4.z);
            let dt = sample_exponential_distribution(r4.w, volume_channel_get(coeff.sigma_t, ch.channel), 0.0, seg_t);
            let pdf_dist = dot(pdf_exponential_distribution(dt, coeff.sigma_t, 0.0, seg_t), ch.pdf);
            if (pdf_dist <= VOLUME_SAMPLE_PDF_CUTOFF) { continue; }
            let P_s = ray_P + ray_D * dt;
            let ls = sun_light_sample(li.dir.xyz, bitcast<f32>(li.cy.y), bitcast<f32>(li.cy.x), r4.xy);
            if (!(ls.pdf > 0.0)) { continue; }
            let pe = volume_shader_phase_eval(state.volume_stack, ray_D, ls.D);
            let phase_pdf_mis = select(0.0, pe.pdf, (li.cy.w & SHADER_USE_MIS) != 0u);
            let mis_l = power_heuristic(ls.pdf, phase_pdf_mis);
            let tr_seg = volume_color_transmittance(coeff.sigma_t, dt);
            let c = (tr_seg / pdf_dist) * pe.eval_s * (li.color.rgb * (ls.eval_fac / ls.pdf * mis_l));
            if (all(c <= vec3<f32>(0.0))) { continue; }
            let vis = shadow_tr_cycles_vol(P_s, ls.D, INF, li.ext.w >= 0.5, 0u, rng_sub(rd, 0x2100u + i), state.volume_stack);
            if (!any(vis > vec3<f32>(0.0))) { continue; }
            film_add_volume_direct(c * vis, light_lightgroup(li), 1.0);
        }

        // 2. 局部光源（点光/聚光/矩形面光：50/50 距离 + 等角幂启发式 MIS）
        if (nl > 0u) {
            // （多于 RIS_EXACT 盏时挑一盏：功率不全相同时按功率挑、补偿乘挑中概率的倒数，挑中概率乘进权重里光源一侧的密度，
            // 见 light.wgsl 的 lamp_pick_on；全相同时均匀挑、补偿乘盏数，密度不乘。两支各取各的随机数，理由同 direct_light）
            let pick_one = has(F_MANY_LOCAL) && nl > RIS_EXACT;
            let loop_n = select(nl, 1u, pick_one);
            var local_scale = select(1.0, f32(nl), pick_one);
            var pick_mis = 1.0;
            var picked_j = 0u;
            if (pick_one) {
                if (lamp_pick_on()) {
                    picked_j = lamp_pick(rng1(rng_sub(rd, 0x1001u))) - nd;
                    local_scale = 1.0 / lamp_pick_share(nd + picked_j);
                    pick_mis = lamp_pick_mis(nd + picked_j);
                } else {
                    picked_j = min(u32(rng1(rng_sub(rd, 0x1000u)) * f32(nl)), nl - 1u);
                }
            }
            for (var k = 0u; k < loop_n; k++) {
                let j = select(k, picked_j, pick_one);
                let li = light_at(nd + j);
                if (all(li.color.rgb <= vec3<f32>(0.0)) || !light_linked(li, receiver)) { continue; }
                let is_rect = u32(li.pos.w) == 3u;
                var t_lo = 0.0;
                var t_hi = seg_t;
                var light_ref_P = li.pos.xyz;
                if (is_rect) {
                    let seg = ray_plane_valid_segment(li.dir.xyz, ray_P - li.pos.xyz, ray_D, 0.0, seg_t);
                    if (seg.z < 0.5) { continue; }
                    t_lo = seg.x;
                    t_hi = seg.y;
                    let r_rect = bm_rect(li);
                    let u_ref = rng2(rng_sub(rd, 0x3100u + k));
                    light_ref_P = li.pos.xyz + r_rect.u * ((u_ref.x - 0.5) * r_rect.len_u) + r_rect.v * ((u_ref.y - 0.5) * r_rect.len_v);
                }
                let r4 = rng4(rng_sub(rd, 0x3000u + k));
                let ch = volume_sample_channel(albedo_seg, state.throughput, r4.z);
                let delta_eq = dot(light_ref_P - ray_P, ray_D);
                let D_eq = len_ccl(light_ref_P - ray_P - ray_D * delta_eq);
                let use_mis = D_eq > 1e-7;
                var dt = 0.0;
                var weight_t_no_s = vec3<f32>(0.0);
                if (!use_mis) {
                    dt = sample_exponential_distribution(r4.w, volume_channel_get(coeff.sigma_t, ch.channel), t_lo, t_hi);
                    let pdf_dist = dot(pdf_exponential_distribution(dt, coeff.sigma_t, t_lo, t_hi), ch.pdf);
                    if (pdf_dist <= VOLUME_SAMPLE_PDF_CUTOFF) { continue; }
                    weight_t_no_s = volume_color_transmittance(coeff.sigma_t, dt) / pdf_dist;
                } else if (r4.w < 0.5) {
                    let xi = r4.w * 2.0;
                    dt = sample_exponential_distribution(xi, volume_channel_get(coeff.sigma_t, ch.channel), t_lo, t_hi);
                    let pdf_dist = dot(pdf_exponential_distribution(dt, coeff.sigma_t, t_lo, t_hi), ch.pdf);
                    if (pdf_dist <= VOLUME_SAMPLE_PDF_CUTOFF) { continue; }
                    let pdf_equi = volume_equiangular_pdf(ray_P, ray_D, light_ref_P, t_lo, t_hi, dt);
                    weight_t_no_s = volume_color_transmittance(coeff.sigma_t, dt) * (2.0 * power_heuristic(pdf_dist, pdf_equi) / pdf_dist);
                } else {
                    let xi = (r4.w - 0.5) * 2.0;
                    let eq = volume_equiangular_sample(ray_P, ray_D, light_ref_P, t_lo, t_hi, xi);
                    dt = eq.x;
                    let pdf_equi = eq.y;
                    if (pdf_equi <= VOLUME_SAMPLE_PDF_CUTOFF) { continue; }
                    let pdf_dist = dot(pdf_exponential_distribution(dt, coeff.sigma_t, t_lo, t_hi), ch.pdf);
                    weight_t_no_s = volume_color_transmittance(coeff.sigma_t, dt) * (2.0 * power_heuristic(pdf_equi, pdf_dist) / pdf_equi);
                }
                let P_s = ray_P + ray_D * dt;
                var ls = LampSample();
                var le = li.color.rgb;
                if (is_rect) {
                    let r_rect = bm_rect(li);
                    let a = area_light_sample(r4.xy, P_s, li.pos.xyz, r_rect.u, r_rect.len_u, r_rect.v, r_rect.len_v, li.dir.xyz, r_rect.invarea);
                    if (!a.ok) { continue; }
                    ls.P = a.P;
                    ls.D = a.D;
                    ls.t = a.t;
                    ls.pdf = a.pdf;
                    ls.eval_fac = a.eval_fac;
                    le = bm_rect_le(li, r_rect);
                } else {
                    ls = point_light_sample(li.pos.xyz, li.dir.w, bitcast<f32>(li.cy.x), r4.xy, P_s);
                    le *= local_atten(li, P_s);
                }
                if (!(ls.pdf > 0.0)) { continue; }
                let pe = volume_shader_phase_eval(state.volume_stack, ray_D, ls.D);
                let phase_pdf_mis = select(0.0, pe.pdf, (li.cy.w & SHADER_USE_MIS) != 0u);
                let mis_l = power_heuristic(ls.pdf * pick_mis, phase_pdf_mis);
                let c = weight_t_no_s * pe.eval_s * (le * (ls.eval_fac / ls.pdf * mis_l));
                if (all(c <= vec3<f32>(0.0))) { continue; }
                let vis = shadow_tr_cycles_vol(P_s, ls.D, ls.t, li.ext.w >= 0.5, 0u, rng_sub(rd, 0x3200u + k), state.volume_stack);
                if (!any(vis > vec3<f32>(0.0))) { continue; }
                film_add_volume_direct(c * vis, light_lightgroup(li), local_scale);
            }
        }

        // 3. 发光三角形（距离采样）
        if (P.counts.y > 0u) {
            let r2 = rng2(rng_sub(rd, 0x4000u));
            let ch = volume_sample_channel(albedo_seg, state.throughput, r2.x);
            let dt = sample_exponential_distribution(r2.y, volume_channel_get(coeff.sigma_t, ch.channel), 0.0, seg_t);
            let pdf_dist = dot(pdf_exponential_distribution(dt, coeff.sigma_t, 0.0, seg_t), ch.pdf);
            if (pdf_dist > VOLUME_SAMPLE_PDF_CUTOFF) {
                let P_s = ray_P + ray_D * dt;
                let es = sample_emitter(P_s, vec3<f32>(0.0), rng_sub(rd, 0x4001u));
                if (es.pdf_w > 0.0) {
                    let pe = volume_shader_phase_eval(state.volume_stack, ray_D, es.l);
                    let mis_l = power_heuristic(es.pdf_w, pe.pdf);
                    let tr_seg = volume_color_transmittance(coeff.sigma_t, dt);
                    let c = (tr_seg / pdf_dist) * pe.eval_s * (es.le * mis_l * es.w);
                    if (any(c > vec3<f32>(0.0))) {
                        let vis = shadow_tr_cycles_vol(P_s, es.l, es.dist * 0.999, true, 2u, rng_sub(rd, 0x4002u), state.volume_stack);
                        if (any(vis > vec3<f32>(0.0))) {
                            film_add_volume_direct(c * vis, LIGHTGROUP_NONE, 1.0);
                        }
                    }
                }
            }
        }

        // 4. 环境光（远距光源：距离采样）
        if (env_sampled() && !state.legacy.lights_only) {
            let r2 = rng2(rng_sub(rd, 0x5000u));
            let ch = volume_sample_channel(albedo_seg, state.throughput, r2.x);
            let dt = sample_exponential_distribution(r2.y, volume_channel_get(coeff.sigma_t, ch.channel), 0.0, seg_t);
            let pdf_dist = dot(pdf_exponential_distribution(dt, coeff.sigma_t, 0.0, seg_t), ch.pdf);
            if (pdf_dist > VOLUME_SAMPLE_PDF_CUTOFF) {
                let P_s = ray_P + ray_D * dt;
                let l = sample_env(rng_sub(rd, 0x5001u));
                let pdf_e = env_pdf(l);
                if (pdf_e > 0.0) {
                    let pe = volume_shader_phase_eval(state.volume_stack, ray_D, l);
                    let mis_l = power_heuristic(pdf_e, pe.pdf);
                    let tr_seg = volume_color_transmittance(coeff.sigma_t, dt);
                    let c = (tr_seg / pdf_dist) * pe.eval_s * (env_radiance(l) * mis_l / pdf_e);
                    if (any(c > vec3<f32>(0.0))) {
                        let vis = shadow_tr_cycles_vol(P_s, l, INF, true, 1u, rng_sub(rd, 0x5002u), state.volume_stack);
                        if (any(vis > vec3<f32>(0.0))) {
                            film_add_volume_direct(c * vis, world_lightgroup(), 1.0);
                        }
                    }
                }
            }
        }
    }

    // Cycles kernel/integrator/shade_volume.h:1708-1817 + 2571-2822: 均质体积段解析积分、直接光与相函数多重散射
    fn volume_integrate_homogeneous(
        ray: ptr<function, Ray>,
        hit_t: f32,
        is_miss: bool,
        depth: u32,
        first_t: ptr<function, f32>,
        albedo: ptr<function, vec3<f32>>,
        normal: ptr<function, vec3<f32>>,
        e0: ptr<function, vec3<f32>>,
    ) -> u32 {
        if (vol_stack_is_empty(state.volume_stack)) { return VOL_EVENT_ATTENUATED; }
        let coeff = volume_stack_eval_coeffs(state.volume_stack);
        let seg_t = select(hit_t, INF, is_miss);

        // 1. 均质自发光解析积分（小 sigma_t * t 二阶泰勒展开）
        if (any(coeff.emission > vec3<f32>(0.0))) {
            let em_raw = volume_emission_integrate(coeff.emission, coeff.sigma_t, seg_t);
            let em_safe = select(em_raw, vec3<f32>(0.0), vec3<bool>(is_miss) & (coeff.sigma_t == vec3<f32>(0.0)));
            if (any(em_safe > vec3<f32>(0.0))) {
                let em_c = film_add_forward(em_safe, LIGHTGROUP_NONE);
                if (depth == 0u) { *e0 += em_c; }
            }
        }

        // 2. 全段透过率；已达上限或纯吸收介质仅衰减、不散射（对齐 Cycles shade_volume.h:1738）
        let tr = volume_color_transmittance(coeff.sigma_t, seg_t);
        let terminate = (state.flag & (PATH_RAY_TERMINATE_AFTER_TRANSPARENT | PATH_RAY_TERMINATE_ON_NEXT_SURFACE)) != 0u;
        if (terminate || all(coeff.sigma_s <= vec3<f32>(0.0))) {
            state.throughput *= tr;
            if (all(state.throughput <= vec3<f32>(0.0))) { return VOL_EVENT_TERMINATED; }
            return VOL_EVENT_ATTENUATED;
        }

        let albedo_ss = safe_divide_color(coeff.sigma_s, coeff.sigma_t);
        let albedo_seg = albedo_ss * (vec3<f32>(1.0) - tr);

        // 3. 直接光（独立于间接散射/透射抽样）
        volume_direct_light((*ray).P, (*ray).D, seg_t, coeff, albedo_seg);

        // 4. 间接散射 / 透射抽样
        let r_ch = path_rng_1D(PRNG_VOLUME_RESERVOIR);
        let r_sc = path_rng_1D(PRNG_VOLUME_SCATTER_DISTANCE);
        let ch = volume_sample_channel(albedo_seg + tr, state.throughput, r_ch);
        let scatter_prob = vec3<f32>(1.0) - tr;
        let scatter_p_c = volume_channel_get(scatter_prob, ch.channel);

        if (r_sc < scatter_p_c && scatter_p_c > 0.0) {
            let xi = r_sc / scatter_p_c;
            let sigma_c = volume_channel_get(coeff.sigma_t, ch.channel);
            let dt = sample_exponential_distribution(xi, sigma_c, 0.0, seg_t);
            let dist_pdf = pdf_exponential_distribution(dt, coeff.sigma_t, 0.0, seg_t);
            let ind_pdf = dot(dist_pdf * scatter_prob, ch.pdf);
            if (!(ind_pdf > VOLUME_SAMPLE_PDF_CUTOFF)) { return VOL_EVENT_TERMINATED; }
            let tr_dt = volume_color_transmittance(coeff.sigma_t, dt);
            if (depth == 0u) {
                *first_t = dt;
                *albedo = albedo_ss;
                *normal = -(*ray).D;
            }
            @if(light_passes) film_lp_scatter(LIGHT_PATH_VOLUME, vec3<f32>(0.0), vec3<f32>(0.0));
            if (depth == P.counts.z) { return VOL_EVENT_TERMINATED; }
            let r_ph = path_rng_3D(PRNG_VOLUME_PHASE);
            let ps = volume_shader_phase_sample(state.volume_stack, (*ray).D, r_ph.xy, r_ph.z);
            if (!(ps.pdf > 0.0) || all(ps.eval_s <= vec3<f32>(0.0))) { return VOL_EVENT_TERMINATED; }
            state.throughput *= (ps.eval_s * tr_dt) / (ind_pdf * ps.pdf);
            if (all(state.throughput <= vec3<f32>(0.0)) || non_finite(state.throughput)) { return VOL_EVENT_TERMINATED; }
            let x_s = (*ray).P + (*ray).D * dt;
            state.mis_ray_pdf = ps.pdf;
            state.min_ray_pdf = min(ps.pdf, state.min_ray_pdf);
            state.mis_ray_object = vol_stack_bottom_object(state.volume_stack);
            state.mis_origin_P = x_s;
            state.legacy.mis_n = vec3<f32>(0.0);
            path_state_next(LABEL_VOLUME_SCATTER);
            state.flag &= ~(PATH_RAY_TRANSPARENT | PATH_RAY_MIS_SKIP);
            state.legacy.bm_surf = true;
            state.legacy.behind_glass = false;
            state.legacy.bent = false;
            state.legacy.straight = false;
            state.legacy.mirror_path = false;
            (*ray).cone_w += (*ray).cone_a * dt;
            (*ray).cone_a += 2.0;
            state.continuation_probability = 1.0;
            if (depth >= P.counts.w) {
                state.continuation_probability = min(max(state.throughput.x, max(state.throughput.y, state.throughput.z)), 0.95);
                if (state.continuation_probability <= 0.0 || path_rng_1D(PRNG_TERMINATE) > state.continuation_probability) {
                    return VOL_EVENT_TERMINATED;
                }
                state.throughput /= state.continuation_probability;
            }
            (*ray).P = x_s;
            (*ray).D = ps.wo;
            (*ray).self_object = OBJECT_NONE;
            (*ray).self_prim = OBJECT_NONE;
            (*ray).self_inst = NO_INST;
            return VOL_EVENT_SCATTERED;
        }

        let ind_pdf = dot(vec3<f32>(1.0) - scatter_prob, ch.pdf);
        if (!(ind_pdf > 0.0)) { return VOL_EVENT_TERMINATED; }
        state.throughput *= tr / ind_pdf;
        if (all(state.throughput <= vec3<f32>(0.0)) || non_finite(state.throughput)) { return VOL_EVENT_TERMINATED; }
        return VOL_EVENT_ATTENUATED;
    }
}
