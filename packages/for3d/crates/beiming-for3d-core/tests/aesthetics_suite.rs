use beiming_for3d_core::boolean::{boolean_op, BoolOp};
use beiming_for3d_core::detail::{circle_sagitta, refine_sweep_path_for_tier, DetailTier};
use beiming_for3d_core::export::write_glb_bytes_with_crease;
use beiming_for3d_core::invariants::MeshInvariants;
use beiming_for3d_core::math::Vec3;
use beiming_for3d_core::mesh::{Material, PolyMesh, DEFAULT_SMOOTH_ANGLE_DEG, SEMANTIC_MATERIAL_SLOTS};
use beiming_for3d_core::ops::micro_bevel;
use beiming_for3d_core::primitives::{
    make_box, make_cone, make_cylinder, make_loft, make_revolve, make_sphere, make_sweep,
    make_torus,
};
use beiming_for3d_core::units::Unit;
use beiming_for3d_core::uv::{
    balance_texel_density, compute_mesh_uv_stats, unwrap_lscm, unwrap_triplanar_balanced,
};
use beiming_for3d_core::Scene;
use std::collections::BTreeSet;

fn parse_glb(bytes: &[u8]) -> (serde_json::Value, &[u8]) {
    assert!(bytes.len() >= 28, "GLB too short: {}", bytes.len());
    assert_eq!(&bytes[0..4], b"glTF");
    let json_len = u32::from_le_bytes([bytes[12], bytes[13], bytes[14], bytes[15]]) as usize;
    assert_eq!(&bytes[16..20], b"JSON");
    let json_end = 20 + json_len;
    let json: serde_json::Value =
        serde_json::from_slice(&bytes[20..json_end]).expect("valid GLB JSON chunk");
    let bin_len =
        u32::from_le_bytes([bytes[json_end], bytes[json_end + 1], bytes[json_end + 2], bytes[json_end + 3]])
            as usize;
    assert_eq!(&bytes[json_end + 4..json_end + 8], b"BIN\0");
    let bin_start = json_end + 8;
    (json, &bytes[bin_start..bin_start + bin_len])
}

fn read_vec3_accessor(json: &serde_json::Value, bin: &[u8], acc_idx: usize) -> Vec<[f32; 3]> {
    let acc = &json["accessors"][acc_idx];
    let bv = &json["bufferViews"][acc["bufferView"].as_u64().unwrap() as usize];
    let off = bv["byteOffset"].as_u64().unwrap_or(0) as usize
        + acc["byteOffset"].as_u64().unwrap_or(0) as usize;
    let count = acc["count"].as_u64().unwrap() as usize;
    let mut out = Vec::with_capacity(count);
    for i in 0..count {
        let base = off + i * 12;
        let x = f32::from_le_bytes([bin[base], bin[base + 1], bin[base + 2], bin[base + 3]]);
        let y = f32::from_le_bytes([bin[base + 4], bin[base + 5], bin[base + 6], bin[base + 7]]);
        let z = f32::from_le_bytes([bin[base + 8], bin[base + 9], bin[base + 10], bin[base + 11]]);
        out.push([x, y, z]);
    }
    out
}

fn read_vec2_accessor(json: &serde_json::Value, bin: &[u8], acc_idx: usize) -> Vec<[f32; 2]> {
    let acc = &json["accessors"][acc_idx];
    let bv = &json["bufferViews"][acc["bufferView"].as_u64().unwrap() as usize];
    let off = bv["byteOffset"].as_u64().unwrap_or(0) as usize
        + acc["byteOffset"].as_u64().unwrap_or(0) as usize;
    let count = acc["count"].as_u64().unwrap() as usize;
    let mut out = Vec::with_capacity(count);
    for i in 0..count {
        let base = off + i * 8;
        let u = f32::from_le_bytes([bin[base], bin[base + 1], bin[base + 2], bin[base + 3]]);
        let v = f32::from_le_bytes([bin[base + 4], bin[base + 5], bin[base + 6], bin[base + 7]]);
        out.push([u, v]);
    }
    out
}

fn read_indices_accessor(json: &serde_json::Value, bin: &[u8], acc_idx: usize) -> Vec<usize> {
    let acc = &json["accessors"][acc_idx];
    let bv = &json["bufferViews"][acc["bufferView"].as_u64().unwrap() as usize];
    let off = bv["byteOffset"].as_u64().unwrap_or(0) as usize
        + acc["byteOffset"].as_u64().unwrap_or(0) as usize;
    let count = acc["count"].as_u64().unwrap() as usize;
    let ctype = acc["componentType"].as_u64().unwrap();
    let mut out = Vec::with_capacity(count);
    for i in 0..count {
        if ctype == 5123 {
            let b = off + i * 2;
            out.push(u16::from_le_bytes([bin[b], bin[b + 1]]) as usize);
        } else {
            let b = off + i * 4;
            out.push(u32::from_le_bytes([bin[b], bin[b + 1], bin[b + 2], bin[b + 3]]) as usize);
        }
    }
    out
}

fn tri_count(m: &PolyMesh) -> usize {
    m.faces.iter().map(|f| f.verts.len().saturating_sub(2)).sum()
}

fn assert_watertight(label: &str, m: &PolyMesh) {
    let inv = MeshInvariants::compute(m);
    assert!(
        inv.watertight && inv.consistent_winding && inv.non_manifold_edges == 0 && inv.boundary_edges == 0 && inv.nan_verts == 0,
        "{label}: invalid manifold WT={} CW={} NM={} B={} NaN={}",
        inv.watertight,
        inv.consistent_winding,
        inv.non_manifold_edges,
        inv.boundary_edges,
        inv.nan_verts
    );
}

#[test]
fn test_curvature_adaptive_detail_tiers_monotonic_and_watertight() {
    let tiers = [DetailTier::Draft, DetailTier::Hero, DetailTier::Macro];
    let mut samples = 0usize;

    // 1. Cylinder / cone / sphere / torus / revolve / loft / sweep
    let r = 1.5;
    let cyl_segs: Vec<usize> = tiers.iter().map(|t| t.circle_segments(r, 3, 128)).collect();
    assert!(cyl_segs[0] < cyl_segs[1] && cyl_segs[1] < cyl_segs[2], "cyl segs={cyl_segs:?}");
    let errs: Vec<f64> = cyl_segs.iter().map(|&s| circle_sagitta(r, s)).collect();
    assert!(errs[0] > errs[1] && errs[1] > errs[2], "sagitta errors={errs:?}");
    for (ti, &s) in cyl_segs.iter().enumerate() {
        let c = make_cylinder(r, 3.0, s, 1);
        assert_watertight(&format!("cyl_{}", tiers[ti].as_str()), &c);
        let cone = make_cone(r, 0.5, 3.0, s, 1);
        assert_watertight(&format!("cone_{}", tiers[ti].as_str()), &cone);
        samples += 2;
    }

    // Radius adaptivity: larger radius gets strictly more segments at the same tier
    let small_segs = DetailTier::Hero.circle_segments(0.25, 3, 128);
    let large_segs = DetailTier::Hero.circle_segments(10.0, 3, 128);
    assert!(
        large_segs > small_segs,
        "expected larger radius ({large_segs}) > smaller radius ({small_segs})"
    );
    samples += 1;

    // Sphere
    let sph_tris: Vec<usize> = tiers
        .iter()
        .map(|t| {
            let (u, v) = t.sphere_segments(1.2);
            let m = make_sphere(1.2, u, v, 1);
            assert_watertight(&format!("sphere_{}", t.as_str()), &m);
            samples += 1;
            tri_count(&m)
        })
        .collect();
    assert!(sph_tris[0] < sph_tris[1] && sph_tris[1] < sph_tris[2], "sph tris={sph_tris:?}");

    // Torus
    let tor_tris: Vec<usize> = tiers
        .iter()
        .map(|t| {
            let (maj, min) = t.torus_segments(2.0, 0.5);
            let m = make_torus(2.0, 0.5, maj, min, 1);
            assert_watertight(&format!("torus_{}", t.as_str()), &m);
            samples += 1;
            tri_count(&m)
        })
        .collect();
    assert!(tor_tris[0] < tor_tris[1] && tor_tris[1] < tor_tris[2], "tor tris={tor_tris:?}");

    // Revolve
    let prof = vec![(0.0, 0.0), (1.0, 0.0), (1.2, 1.0), (0.6, 2.0), (0.0, 2.0)];
    let rev_tris: Vec<usize> = tiers
        .iter()
        .map(|t| {
            let s = t.revolve_segments(&prof);
            let m = make_revolve(&prof, s, 1).expect("revolve");
            assert_watertight(&format!("revolve_{}", t.as_str()), &m);
            samples += 1;
            tri_count(&m)
        })
        .collect();
    assert!(rev_tris[0] < rev_tris[1] && rev_tris[1] < rev_tris[2], "rev tris={rev_tris:?}");

    // Loft
    let sections = vec![
        (0.0, vec![(-1.0, -1.0), (1.0, -1.0), (1.0, 1.0), (-1.0, 1.0)]),
        (2.0, vec![(-0.6, -0.8), (0.6, -0.8), (0.8, 0.8), (-0.8, 0.8)]),
    ];
    let loft_tris: Vec<usize> = tiers
        .iter()
        .map(|t| {
            let s = t.loft_segments(&sections);
            let m = make_loft(&sections, s, 1).expect("loft");
            assert_watertight(&format!("loft_{}", t.as_str()), &m);
            samples += 1;
            tri_count(&m)
        })
        .collect();
    assert!(loft_tris[0] < loft_tris[1] && loft_tris[1] < loft_tris[2], "loft tris={loft_tris:?}");

    // Sweep along curved path
    let raw_path = vec![
        Vec3::new(0.0, 0.0, 0.0),
        Vec3::new(1.0, 0.3, 0.0),
        Vec3::new(2.0, 0.9, 0.0),
        Vec3::new(3.0, 1.2, 0.0),
    ];
    let sq = vec![(-0.1, -0.1), (0.1, -0.1), (0.1, 0.1), (-0.1, 0.1)];
    let sw_tris: Vec<usize> = tiers
        .iter()
        .map(|t| {
            let refined = refine_sweep_path_for_tier(&raw_path, *t);
            let m = make_sweep(&sq, &refined, false, 1).expect("sweep");
            assert_watertight(&format!("sweep_{}", t.as_str()), &m);
            samples += 1;
            tri_count(&m)
        })
        .collect();
    assert!(sw_tris[0] < sw_tris[1] && sw_tris[1] < sw_tris[2], "sweep tris={sw_tris:?}");

    // Fillet segments strictly monotonic
    assert!(
        DetailTier::Draft.fillet_segments() < DetailTier::Hero.fillet_segments()
            && DetailTier::Hero.fillet_segments() < DetailTier::Macro.fillet_segments()
    );
    samples += 1;

    assert!(samples >= 10);
    println!("detail_tiers_test PASS: N={samples} cyl={cyl_segs:?} sagitta={errs:?} sph={sph_tris:?} tor={tor_tris:?} loft={loft_tris:?} sweep={sw_tris:?}");
}

#[test]
fn test_micro_bevel_real_chamfers_manifold_and_clamping() {
    let mut samples = 0usize;

    // 1. Raw box with material preset + explicit micro_bevel
    let mut b = make_box(2.0, 2.0, 2.0, 1);
    b.assign_material(Material::semantic_preset("anodized_metal").unwrap(), None);
    let raw_vol = b.signed_volume();
    let (bev, warn) = micro_bevel(&b, Some(0.04), 2).expect("micro_bevel box");
    assert!(warn.is_none(), "unexpected warning: {warn:?}");
    assert_watertight("micro_bevel_box", &bev);
    assert!(bev.faces.len() > b.faces.len(), "expected chamfer faces to be added");
    let bev_faces = bev.faces.iter().filter(|f| f.has_tag("bevel")).count();
    assert!(bev_faces >= 12, "expected >=12 bevel quads on box, got {bev_faces}");
    assert!(bev.signed_volume() < raw_vol, "chamfer must shave corners and slightly lower volume");
    // Preserve material slot on bevel faces
    assert!(
        bev.faces.iter().all(|f| f.mat_id == 0),
        "bevel faces must inherit material slot"
    );
    samples += 1;

    // 2. Auto radius micro_bevel on box
    let (auto_bev, _) = micro_bevel(&b, None, 3).expect("auto micro_bevel box");
    assert_watertight("micro_bevel_box_auto", &auto_bev);
    assert!(auto_bev.faces.len() > b.faces.len());
    samples += 1;

    // 3. Oversized radius is safely clamped with warning, preserving watertightness
    let (clamped_bev, clamp_warn) = micro_bevel(&b, Some(50.0), 4).expect("clamped micro_bevel");
    assert_watertight("micro_bevel_box_clamped", &clamped_bev);
    assert!(
        clamp_warn.as_deref().is_some_and(|w| w.contains("clamped")),
        "expected clamp warning, got {clamp_warn:?}"
    );
    samples += 1;

    // 4. Cylinder rims beveled cleanly
    let cyl = make_cylinder(1.0, 2.0, 32, 5);
    let (bev_cyl, _) = micro_bevel(&cyl, Some(0.03), 6).expect("micro_bevel cyl");
    assert_watertight("micro_bevel_cyl", &bev_cyl);
    assert!(bev_cyl.faces.len() > cyl.faces.len());
    samples += 1;

    // 5. Boolean assembly (plate with bore) stays watertight under auto micro_bevel
    let plate = make_box(4.0, 2.0, 0.5, 7);
    let bore = make_cylinder(0.4, 1.2, 24, 8);
    let asm = boolean_op(&plate, &bore, BoolOp::Difference, None, 9).expect("plate minus bore");
    let (bev_asm, _) = micro_bevel(&asm, Some(0.02), 10).expect("micro_bevel asm");
    assert_watertight("micro_bevel_assembly", &bev_asm);
    assert!(bev_asm.faces.len() > asm.faces.len());
    samples += 1;

    // 6. Smooth sphere (no sharp edges >= 35 deg) is a clean no-op
    let sph = make_sphere(1.0, 32, 16, 11);
    let (bev_sph, _) = micro_bevel(&sph, None, 12).expect("micro_bevel sphere");
    assert_eq!(bev_sph.faces.len(), sph.faces.len());
    samples += 1;

    // Zero degenerate faces on beveled box
    for (fi, _) in bev.faces.iter().enumerate() {
        assert!(bev.face_area(fi) > 1e-10, "degenerate bevel face {fi}");
    }

    assert!(samples >= 6);
    println!(
        "micro_bevel_test PASS: N={samples} box_faces={}->{} bev_quads={bev_faces} vol={raw_vol:.4}->{:.4}",
        b.faces.len(),
        bev.faces.len(),
        bev.signed_volume()
    );
}

#[test]
fn test_crease_angle_35_splits_sharp_edges_and_smooths_curves() {
    assert!((DEFAULT_SMOOTH_ANGLE_DEG - 35.0).abs() < 1e-9);
    let mut samples = 0usize;

    // 1. Box at default crease_angle=35 deg -> crisp split normals (24 GLB verts, pure axis normals)
    let b = make_box(2.0, 2.0, 2.0, 1);
    let glb_35 = write_glb_bytes_with_crease(&b, true, Unit::Meter, Some(35.0)).expect("box glb 35");
    let (j35, bin35) = parse_glb(&glb_35);
    let prim35 = &j35["meshes"][0]["primitives"][0];
    let n35 = read_vec3_accessor(&j35, bin35, prim35["attributes"]["NORMAL"].as_u64().unwrap() as usize);
    assert_eq!(n35.len(), 24, "box at crease=35 deg must split into 24 corner-normal verts");
    for n in &n35 {
        let len = (n[0] * n[0] + n[1] * n[1] + n[2] * n[2]).sqrt();
        assert!((len - 1.0).abs() < 1e-5, "non-unit normal {n:?} len={len}");
        let max_c = n[0].abs().max(n[1].abs()).max(n[2].abs());
        assert!(max_c > 0.999, "box normal at crease=35 must stay axis-aligned, got {n:?}");
    }
    samples += 1;

    // 2. Box at crease_angle=120 deg -> smoothed corners (8 verts with diagonal normals)
    let glb_120 = write_glb_bytes_with_crease(&b, true, Unit::Meter, Some(120.0)).expect("box glb 120");
    let (j120, bin120) = parse_glb(&glb_120);
    let prim120 = &j120["meshes"][0]["primitives"][0];
    let n120 = read_vec3_accessor(&j120, bin120, prim120["attributes"]["NORMAL"].as_u64().unwrap() as usize);
    assert_eq!(n120.len(), 8, "box at crease=120 deg should share 8 smoothed corner verts");
    assert!(n120[0][0].abs() < 0.7 && n120[0][1].abs() < 0.7 && n120[0][2].abs() < 0.7);
    samples += 1;

    // 3. 32-seg cylinder at crease_angle=35 deg -> side normals smooth, cap/side rim split
    let cyl = make_cylinder(1.0, 2.0, 32, 2);
    let cyl_glb = write_glb_bytes_with_crease(&cyl, true, Unit::Meter, Some(35.0)).expect("cyl glb 35");
    let (jc, binc) = parse_glb(&cyl_glb);
    let primc = &jc["meshes"][0]["primitives"][0];
    let pc = read_vec3_accessor(&jc, binc, primc["attributes"]["POSITION"].as_u64().unwrap() as usize);
    let nc = read_vec3_accessor(&jc, binc, primc["attributes"]["NORMAL"].as_u64().unwrap() as usize);
    let mut cap_verts = 0usize;
    let mut side_verts = 0usize;
    for (p, n) in pc.iter().zip(nc.iter()) {
        let len = (n[0] * n[0] + n[1] * n[1] + n[2] * n[2]).sqrt();
        assert!((len - 1.0).abs() < 1e-5, "cyl non-unit normal {n:?}");
        if n[1].abs() > 0.999 {
            cap_verts += 1;
        } else {
            // Smooth radial side normal should align with horizontal position vector (in Y-up glTF)
            let r_len = (p[0] * p[0] + p[2] * p[2]).sqrt().max(1e-6);
            let radial_dot = (p[0] * n[0] + p[2] * n[2]) / r_len;
            assert!(
                radial_dot > 0.995,
                "expected smooth radial cylinder normal, got p={p:?} n={n:?} dot={radial_dot}"
            );
            side_verts += 1;
        }
    }
    assert_eq!(cap_verts, 64, "32-seg cylinder top+bottom caps must split (32*2=64 verts)");
    assert_eq!(side_verts, 64, "32-seg cylinder smooth side must share (32*2=64 verts)");
    samples += 1;

    assert!(samples >= 3);
    println!(
        "crease_angle_test PASS: N={samples} box35_verts={} box120_verts={} cyl_cap={cap_verts} cyl_side={side_verts}",
        n35.len(),
        n120.len()
    );
}

#[test]
fn test_balanced_texel_density_uv_and_mixed_triplanar_glb() {
    let mut samples = 0usize;

    // 1. Deliberately unbalanced UVs on anisotropic box (20x scale mismatch across faces)
    let mut b = make_box(6.0, 2.0, 0.5, 1);
    for (fi, f) in b.faces.iter_mut().enumerate() {
        let scale = if fi == 0 { 1.0f32 } else { 0.05f32 };
        f.uvs = vec![[0.0, 0.0], [scale, 0.0], [scale, scale], [0.0, scale]];
    }
    let before = compute_mesh_uv_stats(&b);
    let after = balance_texel_density(&mut b, 0.01).expect("balance_texel_density");
    assert!(
        before.texel_density_ratio > 5.0,
        "baseline should be severely unbalanced: {}",
        before.texel_density_ratio
    );
    assert!(
        after.texel_density_ratio < 1.15 && after.texel_density_ratio < before.texel_density_ratio * 0.25,
        "expected balanced ratio << baseline: before={} after={}",
        before.texel_density_ratio,
        after.texel_density_ratio
    );
    assert!(after.texel_cv < 0.05, "expected low texel_cv, got {}", after.texel_cv);
    assert_eq!(after.inverted_tris, 0);
    samples += 1;

    // 2. Balanced triplanar projection on anisotropic slab
    let mut slab = make_box(10.0, 1.0, 0.2, 2);
    let tri_stats = unwrap_triplanar_balanced(&mut slab, 0.01).expect("triplanar balanced");
    assert!(tri_stats.texel_density_ratio < 1.05, "ratio={}", tri_stats.texel_density_ratio);
    assert!(tri_stats.texel_cv < 0.05, "cv={}", tri_stats.texel_cv);
    assert_eq!(tri_stats.inverted_tris, 0);
    samples += 1;

    // 3. Curved LSCM unwrap maintains zero inversions and balanced density
    let mut tor = make_torus(2.0, 0.5, 32, 16, 3);
    let tor_stats = unwrap_lscm(&mut tor, 45.0, 0.01).expect("lscm torus");
    assert_eq!(tor_stats.inverted_tris, 0);
    assert!(tor_stats.texel_cv < 0.45, "torus texel_cv={}", tor_stats.texel_cv);
    samples += 1;

    // 4. Mixed UV / non-UV faces on GLB export scale triplanar fallback to match existing UV density
    let mut mixed = make_box(4.0, 4.0, 4.0, 4);
    unwrap_lscm(&mut mixed, 45.0, 0.01).expect("lscm box");
    mixed.faces[0].uvs.clear(); // force triplanar fallback on face 0
    let glb = write_glb_bytes_with_crease(&mixed, true, Unit::Meter, Some(35.0)).expect("mixed glb");
    let (json, bin) = parse_glb(&glb);
    let prim = &json["meshes"][0]["primitives"][0];
    let pos = read_vec3_accessor(&json, bin, prim["attributes"]["POSITION"].as_u64().unwrap() as usize);
    let uvs = read_vec2_accessor(&json, bin, prim["attributes"]["TEXCOORD_0"].as_u64().unwrap() as usize);
    let idxs = read_indices_accessor(&json, bin, prim["indices"].as_u64().unwrap() as usize);
    let mut min_rho = f64::INFINITY;
    let mut max_rho = 0.0f64;
    for t in idxs.chunks_exact(3) {
        let p0 = Vec3::new(pos[t[0]][0] as f64, pos[t[0]][1] as f64, pos[t[0]][2] as f64);
        let p1 = Vec3::new(pos[t[1]][0] as f64, pos[t[1]][1] as f64, pos[t[1]][2] as f64);
        let p2 = Vec3::new(pos[t[2]][0] as f64, pos[t[2]][1] as f64, pos[t[2]][2] as f64);
        let a3 = 0.5 * (p1 - p0).cross(p2 - p0).len();
        let u0 = uvs[t[0]];
        let u1 = uvs[t[1]];
        let u2 = uvs[t[2]];
        let a2 = 0.5 * ((u1[0] - u0[0]) as f64 * (u2[1] - u0[1]) as f64 - (u2[0] - u0[0]) as f64 * (u1[1] - u0[1]) as f64).abs();
        if a3 > 1e-8 && a2 > 1e-10 {
            let rho = (a2 / a3).sqrt();
            min_rho = min_rho.min(rho);
            max_rho = max_rho.max(rho);
        }
    }
    let mixed_ratio = max_rho / min_rho.max(1e-12);
    assert!(mixed_ratio < 1.25, "mixed GLB fallback UV density mismatched: ratio={mixed_ratio}");
    samples += 1;

    assert!(samples >= 4);
    println!(
        "texel_density_test PASS: N={samples} before_ratio={:.2} after_ratio={:.3} after_cv={:.4} tri_ratio={:.3} tor_cv={:.4} mixed_glb_ratio={:.3}",
        before.texel_density_ratio,
        after.texel_density_ratio,
        after.texel_cv,
        tri_stats.texel_density_ratio,
        tor_stats.texel_cv,
        mixed_ratio
    );
}

#[test]
fn test_semantic_pbr_material_slots_in_glb() {
    let mut scene = Scene::new();
    for (i, slot) in SEMANTIC_MATERIAL_SLOTS.iter().enumerate() {
        let mut m = make_box(1.0, 1.0, 1.0, (i + 1) as u32);
        m.translate(Vec3::new(i as f64 * 2.0, 0.0, 0.0));
        let mat = Material::semantic_preset(slot).expect("semantic preset must exist");
        m.assign_material(mat, None);
        scene.set_part(*slot, m).expect("set_part");
    }
    let glb = scene.export_scene_glb_bytes(true).expect("scene glb");
    let (json, _bin) = parse_glb(&glb);
    assert_eq!(json["asset"]["version"].as_str(), Some("2.0"));

    let mats = json["materials"].as_array().expect("materials array");
    let nodes = json["nodes"].as_array().expect("nodes array");
    let mut found_mat_names = BTreeSet::new();
    let mut found_node_slots = BTreeSet::new();
    for m in mats {
        if let Some(name) = m["name"].as_str() {
            found_mat_names.insert(name.to_string());
            assert_eq!(
                m["extras"]["semantic_slot"].as_str(),
                Some(name),
                "material extras.semantic_slot mismatch for {name}"
            );
        }
    }
    for n in nodes {
        if let Some(arr) = n["extras"]["semantic_material_slots"].as_array() {
            for v in arr {
                if let Some(s) = v.as_str() {
                    found_node_slots.insert(s.to_string());
                }
            }
        }
    }
    for slot in SEMANTIC_MATERIAL_SLOTS {
        assert!(found_mat_names.contains(slot), "missing GLB material name '{slot}'");
        assert!(found_node_slots.contains(slot), "missing GLB node semantic slot '{slot}'");
    }

    // Verify physically grounded glTF PBR parameters on key presets
    let get_mat = |name: &str| {
        mats.iter()
            .find(|m| m["name"].as_str() == Some(name))
            .expect(name)
    };
    assert!(get_mat("anodized_metal")["pbrMetallicRoughness"]["metallicFactor"].as_f64().unwrap() >= 0.85);
    assert!(get_mat("brushed_steel")["pbrMetallicRoughness"]["metallicFactor"].as_f64().unwrap() >= 0.90);
    assert_eq!(get_mat("frosted_glass")["alphaMode"].as_str(), Some("BLEND"));
    assert!(get_mat("frosted_glass")["extensions"]["KHR_materials_transmission"]["transmissionFactor"].as_f64().unwrap() > 0.5);
    assert!(get_mat("matte_ceramic")["pbrMetallicRoughness"]["roughnessFactor"].as_f64().unwrap() >= 0.70);
    assert!(get_mat("emissive_accent")["emissiveFactor"].is_array());
    assert!(get_mat("emissive_accent")["extensions"]["KHR_materials_emissive_strength"]["emissiveStrength"].as_f64().unwrap() > 1.0);

    let exts: Vec<&str> = json["extensionsUsed"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|v| v.as_str())
        .collect();
    assert!(exts.contains(&"KHR_materials_transmission"));
    assert!(exts.contains(&"KHR_materials_emissive_strength"));

    println!(
        "semantic_material_slots_test PASS: N={} slots={:?}",
        SEMANTIC_MATERIAL_SLOTS.len(),
        found_mat_names
    );
}
