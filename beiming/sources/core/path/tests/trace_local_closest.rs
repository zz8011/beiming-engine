// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
// SPDX-License-Identifier: MIT

//! `trace_local_closest`（Random Walk SSS 单物体最近命中查询）三卡无厂商分支回归测试。
//! 1. 静态与代码生成检查：
//!    - 确认 `intersect.wgsl` / `trace_hw.wgsl` 无 GPU 厂商分支；
//!    - 确认全展开内核仅保留 1 处 `rayQueryInitialize`、`trace_local` 保持冻结、
//!      `trace_local_closest` 仅编入 `n2_closures` 变体且无任何步数上限截断；
//!    - 确认 `F_SUBSURFACE | F_PROC | F_INST` 经 naga 编译出有效 SPIR-V（零 `OpRayQueryGenerateIntersectionKHR`）与 MSL。
//! 2. 真机 SW（软件 BVH）与 HW（硬件光线查询）双路径 100% 精准一致实测：
//!    - 同物体多表面内部 + 70 层异物体遮挡面（远超 64 步，彻底证伪 64 步步进截断）；
//!    - 距离仅 `1e-4` m 的极薄壁对 + `trace_self` 跳过入口面 + 夹心异物体面（验证薄壁不漏不穿）；
//!    - 高曲率/掠射尖劈邻面（夹角 ~`2e-3` rad）+ `trace_self` 跳过当前面；
//!    - 开区间边界 `t == tmin` / `t == tmax` 必未命中、`tmin > 0` 跳过近表面；
//!    - `F_PROC` 过程几何与三角形混合局部求交（同物体过程近于三角、异物体过程忽略、同物体三角近于过程）；
//!    - `F_INST` 模型实例与负缩放镜像实例按实例 `object_of(inst_attr(...))` 过滤与 `trace_self` 跳过；
//!    - 连续两遍派发逐位确定性。

use beiming_core_path::bvh;
use beiming_core_path::gpu::{
    compact_attrs, kernel_template, kernel_wgsl, tlas_rows, Gpu, GpuOptions, KernelSwitches, KernelVariant, Params,
    F_INST, F_PROC, F_SUBSURFACE,
};
use beiming_core_path::procasset::ProcBlob;
use beiming_core_path::scene::{proc_layout, GpuTriAttr, GpuTriAttrCompact, Instance, ProcObject};
use glam::{Mat4, Vec3, Vec3A};
use std::sync::Arc;
use wgpu::util::DeviceExt;

const PROC_BIT: u32 = 0x8000_0000;
const INSTANCE_BIT: u32 = 0x80_0000;
const OP_RAY_QUERY_GENERATE_INTERSECTION_KHR: u16 = 4475;

fn spirv_has_op(words: &[u32], target_op: u16) -> bool {
    assert!(words.len() >= 5, "SPIR-V stream shorter than 5-word header");
    let mut idx = 5usize;
    while idx < words.len() {
        let word = words[idx];
        let wc = (word >> 16) as usize;
        let op = (word & 0xffff) as u16;
        assert!(wc > 0 && idx + wc <= words.len(), "malformed SPIR-V instruction at {idx}");
        if op == target_op {
            return true;
        }
        idx += wc;
    }
    false
}

fn extract_fn(wgsl: &str, name: &str) -> String {
    let start = wgsl.find(&format!("fn {name}(")).unwrap_or_else(|| panic!("missing fn {name}"));
    let body_start = wgsl[start..].find('{').unwrap() + start;
    let mut depth = 0usize;
    for (off, ch) in wgsl[body_start..].char_indices() {
        match ch {
            '{' => depth += 1,
            '}' => {
                depth -= 1;
                if depth == 0 {
                    return wgsl[start..=body_start + off].to_string();
                }
            }
            _ => {}
        }
    }
    panic!("unbalanced braces in fn {name}");
}

#[test]
fn trace_local_closest_static_and_codegen_checks() {
    for (name, src) in [
        ("trace_hw.wgsl", include_str!("../shaders/trace_hw.wgsl")),
        ("intersect.wgsl", include_str!("../shaders/intersect.wgsl")),
    ] {
        let low = src.to_ascii_lowercase();
        for vendor in ["apple", "nvidia", "amd", "vulkan", "metal", "radeon", "geforce"] {
            assert!(
                !low.contains(&format!("if ({vendor}")),
                "{name} must not branch by GPU vendor: {vendor}"
            );
        }
    }

    let tpl = kernel_template();
    // 非 N2 变体（F_SUBSURFACE=0）不得编入 trace_local_closest 或 TRACE_QUERY_LOCAL_CLOSEST
    for hwrt in [false, true] {
        let plain = kernel_wgsl(&tpl, &KernelVariant::new(hwrt, KernelSwitches::default(), 0));
        assert!(
            !plain.contains("fn trace_local_closest("),
            "non-N2 variant (hwrt={hwrt}) must not contain trace_local_closest"
        );
        assert!(
            !plain.contains("TRACE_QUERY_LOCAL_CLOSEST"),
            "non-N2 variant (hwrt={hwrt}) must not contain TRACE_QUERY_LOCAL_CLOSEST"
        );
    }

    // N2 变体：唯一 rayQueryInitialize、无步数截断、SPIR-V 零 OpRayQueryGenerateIntersectionKHR、MSL 有效
    let feat = F_SUBSURFACE | F_PROC | F_INST;
    for strict in [false, true] {
        let switches = KernelSwitches { strict, ..Default::default() };
        let wgsl = kernel_wgsl(&tpl, &KernelVariant::new(true, switches, feat));
        assert_eq!(
            wgsl.matches("rayQueryInitialize(").count(),
            1,
            "HWRT kernel(strict={strict}) must keep exactly one rayQueryInitialize call"
        );
        let tlc = extract_fn(&wgsl, "trace_local_closest");
        assert!(
            !tlc.contains("for (") && !tlc.contains("while (") && !tlc.contains("LOCAL_STEPS"),
            "HWRT trace_local_closest must use fast-path + candidate-loop fallback without step caps:\n{tlc}"
        );
        assert!(
            tlc.contains("TRACE_QUERY_LOCAL_CLOSEST"),
            "HWRT trace_local_closest must fall back to TRACE_QUERY_LOCAL_CLOSEST:\n{tlc}"
        );
        let tl = extract_fn(&wgsl, "trace_local");
        assert!(
            tl.contains("TRACE_QUERY_LOCAL") && !tl.contains("TRACE_QUERY_LOCAL_CLOSEST"),
            "trace_local must stay frozen on TRACE_QUERY_LOCAL:\n{tl}"
        );

        let module = naga::front::wgsl::parse_str(&wgsl).expect("wgsl parse");
        let info = naga::valid::Validator::new(
            naga::valid::ValidationFlags::all(),
            naga::valid::Capabilities::all(),
        )
        .validate(&module)
        .expect("naga validate");
        let constants = naga::back::PipelineConstants::from([("FEAT".to_string(), feat as f64)]);
        let (module, info) = naga::back::pipeline_constants::process_overrides(&module, &info, None, &constants)
            .expect("process_overrides(F_SUBSURFACE|F_PROC|F_INST)");

        let spv_opts = naga::back::spv::Options {
            lang_version: (1, 4),
            flags: naga::back::spv::WriterFlags::ADJUST_COORDINATE_SPACE,
            ..Default::default()
        };
        let spv_words = naga::back::spv::write_vec(&module, &info, &spv_opts, None)
            .expect("naga spv write_vec");
        assert!(
            !spirv_has_op(&spv_words, OP_RAY_QUERY_GENERATE_INTERSECTION_KHR),
            "SPIR-V for F_SUBSURFACE|F_PROC|F_INST must not emit OpRayQueryGenerateIntersectionKHR"
        );

        let msl_opts = naga::back::msl::Options {
            lang_version: (2, 4),
            ..Default::default()
        };
        let (msl_src, msl_info) = naga::back::msl::write_string(
            &module,
            &info,
            &msl_opts,
            &naga::back::msl::PipelineOptions::default(),
        )
        .expect("naga msl write_string");
        assert!(
            !msl_info.entry_point_names.is_empty()
                && msl_info.entry_point_names.iter().all(|ep| ep.is_ok()),
            "MSL codegen failed: {:?}",
            msl_info.entry_point_names
        );
        let entry_name = msl_info.entry_point_names[0].as_ref().unwrap();
        assert!(msl_src.contains(&format!("kernel void {entry_name}(")));
    }
}

/// 三角形属性按探针内核的存法上传（这里的特性位没有贴图、材质函数、不透明粒子：紧凑的存法，`compact_attrs`）
fn attr_bytes(attrs: &[GpuTriAttr]) -> Vec<u8> {
    assert!(compact_attrs(F_SUBSURFACE | F_PROC | F_INST));
    attrs.iter().flat_map(|a| bytemuck::bytes_of(&GpuTriAttrCompact::from(a)).to_vec()).collect()
}

fn tri_attr(object: u32) -> GpuTriAttr {
    GpuTriAttr {
        n0: [0.0, 0.0, 1.0, 0.0],
        n1: [0.0, 0.0, 1.0, 0.0],
        n2: [0.0, 0.0, 1.0, 0.0],
        uv: [0.0, 0.0, 0.0, f32::from_bits(0)],
        t: [1.0, 0.0, 0.0, 1.0],
        x: [0.0, f32::from_bits(object), 0.0, 0.0],
    }
}

fn plane_tri(cx: f32, cy: f32, z: f32, half: f32) -> [[f32; 3]; 3] {
    [
        [cx - half, cy - half, z],
        [cx + half, cy - half, z],
        [cx, cy + half * 1.5, z],
    ]
}

fn build_probe_wgsl(hwrt: bool, include_inst_cases: bool) -> String {
    let mut tpl = kernel_template();
    let g_begin = tpl.find("// @geometry-functions-begin").expect("geometry-functions-begin");
    let g_end = tpl.find("// @geometry-functions-end").expect("geometry-functions-end");
    let custom_gf = "\
fn geometry_function(f: u32, i: GIn) -> GOut {\n\
    let inv_d = 1.0 / select(i.d, vec3<f32>(1e-20), abs(i.d) < vec3<f32>(1e-20));\n\
    let t0 = (i.lo - i.o) * inv_d;\n\
    let t1 = (i.hi - i.o) * inv_d;\n\
    let tmin_v = min(t0, t1);\n\
    let tmax_v = max(t0, t1);\n\
    let tn = max(max(tmin_v.x, tmin_v.y), tmin_v.z);\n\
    let tf = min(min(tmax_v.x, tmax_v.y), tmax_v.z);\n\
    if (tn > tf) { return GOut(-1.0, vec3<f32>(0.0, 1.0, 0.0), 0u, vec2<f32>(0.0)); }\n\
    var t = tn;\n\
    if (!(t > i.tmin)) { t = tf; }\n\
    if (!(t > i.tmin && t < i.tmax)) { return GOut(-1.0, vec3<f32>(0.0, 1.0, 0.0), 0u, vec2<f32>(0.0)); }\n\
    return GOut(t, vec3<f32>(0.0, 0.0, 1.0), (f * 16u + i.prim + 1u) & 255u, vec2<f32>(f32(i.prim), f32(f)));\n\
}\n";
    tpl.replace_range(g_begin..g_end, custom_gf);

    let feat = F_SUBSURFACE | F_PROC | if include_inst_cases { F_INST } else { 0 };
    let base_wgsl = kernel_wgsl(
        &tpl,
        &KernelVariant { whole_tables: true, ..KernelVariant::new(hwrt, KernelSwitches::default(), feat) },
    );

    let inst_block = if include_inst_cases {
        "\
            // 11: 模型实例过滤：异物体实例 (obj=22, z=-2) 挡在目标物体实例 (obj=21, z=-4) 前方 -> 必中 obj=21 实例\n\
            trace_self = TRACE_SELF_NONE;\n\
            r.P = vec3<f32>(40.0, 0.0, 0.0); r.D = dz_neg; r.tmin = 0.0; r.tmax = 20.0;\n\
            write_hit(11u, trace_local_closest(r, 21u));\n\
            // 12: 模型实例 trace_self 跳过目标物体近实例 (obj=21, inst=0, z=-4) -> 必中远镜像实例 (obj=21, inst=2, z=-7)\n\
            let h11 = trace_local_closest(r, 21u);\n\
            trace_self = vec2<u32>(h11.tri, h11.inst);\n\
            r.P = vec3<f32>(40.0, 0.0, -4.0); r.D = dz_neg; r.tmin = 0.0; r.tmax = 20.0;\n\
            write_hit(12u, trace_local_closest(r, 21u));\n\
            trace_self = TRACE_SELF_NONE;\n"
    } else {
        ""
    };

    format!(
        "{base_wgsl}\n\
        fn write_hit(slot: u32, h: Hit) {{\n\
            let obj = select(0xffffffffu, hit_object(h), h.tri != 0xffffffffu);\n\
            film[slot] = vec4<f32>(bitcast<f32>(h.tri), h.t, bitcast<f32>(h.inst), bitcast<f32>(obj));\n\
        }}\n\
        @compute @workgroup_size(1) fn tlc_probe() {{\n\
            let dz_neg = vec3<f32>(0.0, 0.0, -1.0);\n\
            let dz_pos = vec3<f32>(0.0, 0.0, 1.0);\n\
            var r = Ray();\n\
            // 0: 70 层异物体遮挡面 (obj=2, z in [-0.5, -3.95]) + 同物体三层内壁 (obj=1, z=-5, -7, -9) -> 必中 z=-5 (t=5.0)\n\
            trace_self = TRACE_SELF_NONE;\n\
            r.P = vec3<f32>(0.0, 0.0, 0.0); r.D = dz_neg; r.tmin = 0.0; r.tmax = 20.0;\n\
            write_hit(0u, trace_local_closest(r, 1u));\n\
            // 1: 同物体内部反向 (+z) 从 z=-6 射向 z=-5（背后有 70 层 obj=2）-> 必中 z=-5 (t=1.0)\n\
            r.P = vec3<f32>(0.0, 0.0, -6.0); r.D = dz_pos; r.tmin = 0.0; r.tmax = 20.0;\n\
            write_hit(1u, trace_local_closest(r, 1u));\n\
            // 2: 从 obj=1 壁面 z=-5 设 trace_self 跳过入口三角，射向 -z -> 必中 z=-7 (t=2.0)\n\
            r.P = vec3<f32>(0.0, 0.0, 0.0); r.D = dz_neg; r.tmin = 0.0; r.tmax = 20.0;\n\
            let h_wall0 = trace_local_closest(r, 1u);\n\
            trace_self = vec2<u32>(h_wall0.tri, h_wall0.inst);\n\
            r.P = vec3<f32>(0.0, 0.0, -5.0); r.D = dz_neg; r.tmin = 0.0; r.tmax = 20.0;\n\
            write_hit(2u, trace_local_closest(r, 1u));\n\
            trace_self = TRACE_SELF_NONE;\n\
            // 3: 极薄壁对 (x=10): obj=3 入口 z=-1.0 + 夹心异物体 obj=4 z=-1.00005 + obj=3 出口 z=-1.0001 -> 设 trace_self 跳入口，必中出口 t=1e-4\n\
            r.P = vec3<f32>(10.0, 0.0, 0.0); r.D = dz_neg; r.tmin = 0.0; r.tmax = 5.0;\n\
            let h_thin0 = trace_local_closest(r, 3u);\n\
            trace_self = vec2<u32>(h_thin0.tri, h_thin0.inst);\n\
            r.P = vec3<f32>(10.0, 0.0, -1.0); r.D = dz_neg; r.tmin = 0.0; r.tmax = 5.0;\n\
            write_hit(3u, trace_local_closest(r, 3u));\n\
            trace_self = TRACE_SELF_NONE;\n\
            // 4: 高曲率尖劈 (x=20): obj=5 两条几乎相切邻面（底面 z=-2，斜壁 y=0.002*(z+2)）从底面出发跳自身沿 +y 射向斜壁 -> 必中斜壁 t=0.004\n\
            r.P = vec3<f32>(20.0, 0.0, -1.0); r.D = dz_neg; r.tmin = 0.0; r.tmax = 5.0;\n\
            let h_wedge0 = trace_local_closest(r, 5u);\n\
            trace_self = vec2<u32>(h_wedge0.tri, h_wedge0.inst);\n\
            r.P = vec3<f32>(20.0, 0.0, -2.0); r.D = vec3<f32>(0.0, 1.0, 0.0); r.tmin = 0.0; r.tmax = 5.0;\n\
            write_hit(4u, trace_local_closest(r, 5u));\n\
            trace_self = TRACE_SELF_NONE;\n\
            // 5: 开区间边界 t == tmin (5.0) 与 t == tmax (7.0) 均不得命中\n\
            r.P = vec3<f32>(0.0, 0.0, 0.0); r.D = dz_neg; r.tmin = 5.0; r.tmax = 7.0;\n\
            write_hit(5u, trace_local_closest(r, 1u));\n\
            // 6: tmin=5.5 跳过 obj=1 在 z=-5 的近壁，命中 z=-7 (t=7.0)\n\
            r.P = vec3<f32>(0.0, 0.0, 0.0); r.D = dz_neg; r.tmin = 5.5; r.tmax = 10.0;\n\
            write_hit(6u, trace_local_closest(r, 1u));\n\
            // 7: 异物体查询无命中 (obj=99)\n\
            r.P = vec3<f32>(0.0, 0.0, 0.0); r.D = dz_neg; r.tmin = 0.0; r.tmax = 20.0;\n\
            write_hit(7u, trace_local_closest(r, 99u));\n\
            // 8: 过程几何混合 (x=30): 异物体过程 obj=11 (t=1.5) + 异物体三角 obj=2 (t=2.0) + 同物体过程 obj=10 (t=3.0) + 同物体三角 obj=10 (t=6.0) -> 必中 obj=10 过程盒 t=3.0\n\
            r.P = vec3<f32>(30.0, 0.0, 0.0); r.D = dz_neg; r.tmin = 0.0; r.tmax = 20.0;\n\
            write_hit(8u, trace_local_closest(r, 10u));\n\
            // 9: 过程几何混合 (x=34): 同物体三角 obj=10 (t=2.0) 近于同物体过程 obj=10 (t=4.0) -> 必中 obj=10 三角 t=2.0\n\
            r.P = vec3<f32>(34.0, 0.0, 0.0); r.D = dz_neg; r.tmin = 0.0; r.tmax = 20.0;\n\
            write_hit(9u, trace_local_closest(r, 10u));\n\
            // 10: 过程几何查询异物体 obj=11 (x=30) -> 必中 obj=11 过程盒 t=1.5\n\
            r.P = vec3<f32>(30.0, 0.0, 0.0); r.D = dz_neg; r.tmin = 0.0; r.tmax = 20.0;\n\
            write_hit(10u, trace_local_closest(r, 11u));\n\
            {inst_block}\
        }}\n"
    )
}

#[test]
fn trace_local_closest_sw_and_hw_parity_on_gpu() {
    let g = match Gpu::new_with(GpuOptions::default()) {
        Ok(g) => g,
        Err(e) => return eprintln!("skipped: {e}"),
    };
    let d = &g.device;

    // 构造公共世界空间三角形（SW 与 HW 共用）
    let mut tris: Vec<[[f32; 3]; 3]> = Vec::new();
    let mut attrs: Vec<GpuTriAttr> = Vec::new();
    let mut push_tri = |verts: [[f32; 3]; 3], obj: u32| -> u32 {
        let idx = tris.len() as u32;
        tris.push(verts);
        attrs.push(tri_attr(obj));
        idx
    };

    // 70 层异物体遮挡面 (obj=2, x=0, z=-0.5 .. -3.95)
    for k in 0..70 {
        let z = -0.5 - (k as f32) * 0.05;
        push_tri(plane_tri(0.0, 0.0, z, 2.0), 2);
    }
    // 同物体 obj=1 的三层内壁 (z=-5, -7, -9)
    push_tri(plane_tri(0.0, 0.0, -5.0, 2.0), 1);
    push_tri(plane_tri(0.0, 0.0, -7.0, 2.0), 1);
    push_tri(plane_tri(0.0, 0.0, -9.0, 2.0), 1);

    // 极薄壁对 (x=10): obj=3 入口 z=-1.0 + 夹心异物体 obj=4 z=-1.00005 + obj=3 出口 z=-1.0001
    push_tri(plane_tri(10.0, 0.0, -1.0, 1.5), 3);
    push_tri(plane_tri(10.0, 0.0, -1.00005, 1.5), 4);
    push_tri(plane_tri(10.0, 0.0, -1.0001, 1.5), 3);

    // 高曲率/掠射尖劈 (x=20): obj=5 底面 z=-2.0（y in [-1, 1]）与斜壁（从 z=-4, y=0 掠升至 z=-2, y=0.004）
    push_tri(plane_tri(20.0, 0.0, -2.0, 1.5), 5);
    push_tri(
        [
            [18.5, 0.0, -4.0],
            [21.5, 0.0, -4.0],
            [20.0, 0.008, 0.0], // 在 z=-2 处线性插值 y = 0.004（与底面法线夹角约 2e-3 rad）
        ],
        5,
    );

    // 过程几何混合区三角形 (x=30 & x=34)
    push_tri(plane_tri(30.0, 0.0, -2.0, 1.2), 2);
    push_tri(plane_tri(30.0, 0.0, -6.0, 1.2), 10);
    push_tri(plane_tri(34.0, 0.0, -2.0, 1.2), 10);

    // 模型池三角形（仅 HW 实例案例用，放在 attrs 尾部；obj 填 0，由实例记录覆盖为 obj=21 / 22）
    let pool_first = tris.len() as u32;
    let pool_tri_verts: [[f32; 3]; 3] = [[-1.5, -1.5, 0.0], [1.5, -1.5, 0.0], [0.0, 2.0, 0.0]];

    // 过程几何：Proc 10 (obj=10, 2 boxes: x=30 z in [-4, -3], x=34 z in [-5, -4]) 与 Proc 11 (obj=11, x=30 z in [-2.5, -1.5])
    let boxes_10: Vec<f32> = vec![
        29.0, -1.0, -4.0, 31.0, 1.0, -3.0, // prim 0: t=3.0 @ x=30
        33.0, -1.0, -5.0, 35.0, 1.0, -4.0, // prim 1: t=4.0 @ x=34
    ];
    let boxes_11: Vec<f32> = vec![
        29.0, -1.0, -2.5, 31.0, 1.0, -1.5, // prim 0: t=1.5 @ x=30
    ];
    let blob_10 = Arc::new(ProcBlob::new(boxes_10.clone(), vec![10]).unwrap());
    let blob_11 = Arc::new(ProcBlob::new(boxes_11.clone(), vec![11]).unwrap());
    let procs = vec![
        ProcObject {
            node: 10,
            name: "proc_10".into(),
            world: Mat4::IDENTITY,
            object: 10,
            func: 0,
            blob: blob_10,
            materials: vec![0; 4],
            cast_shadow: true,
            lo: Vec3::new(29.0, -1.0, -5.0),
            hi: Vec3::new(35.0, 1.0, -3.0),
            sub: None,
            hidden: false,
        },
        ProcObject {
            node: 11,
            name: "proc_11".into(),
            world: Mat4::IDENTITY,
            object: 11,
            func: 1,
            blob: blob_11,
            materials: vec![0; 4],
            cast_shadow: true,
            lo: Vec3::new(29.0, -1.0, -2.5),
            hi: Vec3::new(31.0, 1.0, -1.5),
            sub: None,
            hidden: false,
        },
    ];

    // --------------------------- 1. SW 路径执行（软件 BVH + 过程几何 BVH） ---------------------------
    let sw_results = {
        let tri_v3a: Vec<[Vec3A; 3]> = tris
            .iter()
            .map(|t| t.map(|p| Vec3A::from_array(p)))
            .collect();
        let tree = bvh::build(&tri_v3a);
        let mut ordered_verts: Vec<[f32; 4]> = Vec::with_capacity(tris.len() * 3);
        let mut ordered_attrs: Vec<GpuTriAttr> = Vec::with_capacity(tris.len());
        for &oi in &tree.order {
            let t = tris[oi as usize];
            for p in t {
                ordered_verts.push([p[0], p[1], p[2], 0.0]);
            }
            ordered_attrs.push(attrs[oi as usize]);
        }

        let sw_layout = proc_layout(&procs, true);
        let mut proc_words = sw_layout.head.clone();
        for (b, _) in &sw_layout.blobs {
            proc_words.extend(b.boxes.iter().map(|v| v.to_bits()));
            proc_words.extend_from_slice(&b.data);
            let (bnodes, border) = b.sw_bvh();
            proc_words.extend_from_slice(bnodes);
            proc_words.extend_from_slice(border);
        }
        let proc_records: Vec<_> = procs.iter().zip(&sw_layout.headers).map(|(p, &h)| p.gpu(h)).collect();

        let mut params = Params::default();
        params.table_first[1][2] = 0;  // objects
        params.table_first[1][3] = 12; // instances
        params.word_first[1] = 0;      // proc_data
        params.procs = [0, procs.len() as u32, 0, 0];

        let mut tables_bytes = vec![0u8; 12 * 16];
        tables_bytes.extend_from_slice(bytemuck::cast_slice(&proc_records));

        let sw_wgsl = build_probe_wgsl(false, false);
        let scope = d.push_error_scope(wgpu::ErrorFilter::Validation);
        let module = d.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("tlc-sw-probe"),
            source: wgpu::ShaderSource::Wgsl(sw_wgsl.into()),
        });
        let params_buf = d.create_buffer_init(&wgpu::util::BufferInitDescriptor { label: None, contents: bytemuck::bytes_of(&params), usage: wgpu::BufferUsages::UNIFORM });
        let verts_buf = d.create_buffer_init(&wgpu::util::BufferInitDescriptor { label: None, contents: bytemuck::cast_slice(&ordered_verts), usage: wgpu::BufferUsages::STORAGE });
        let attrs_buf = d.create_buffer_init(&wgpu::util::BufferInitDescriptor { label: None, contents: &attr_bytes(&ordered_attrs), usage: wgpu::BufferUsages::STORAGE });
        let nodes_buf = d.create_buffer_init(&wgpu::util::BufferInitDescriptor { label: None, contents: bytemuck::cast_slice(&tree.nodes), usage: wgpu::BufferUsages::STORAGE });
        let tables_buf = d.create_buffer_init(&wgpu::util::BufferInitDescriptor { label: None, contents: &tables_bytes, usage: wgpu::BufferUsages::STORAGE });
        let words_buf = d.create_buffer_init(&wgpu::util::BufferInitDescriptor { label: None, contents: bytemuck::cast_slice(&proc_words), usage: wgpu::BufferUsages::STORAGE });

        let n_slots = 11usize;
        let out_bytes = (n_slots * 16) as u64;
        let film_buf = d.create_buffer(&wgpu::BufferDescriptor { label: None, size: out_bytes, usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_SRC, mapped_at_creation: false });
        let read_buf = d.create_buffer(&wgpu::BufferDescriptor { label: None, size: out_bytes, usage: wgpu::BufferUsages::MAP_READ | wgpu::BufferUsages::COPY_DST, mapped_at_creation: false });

        let bgl = d.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: None,
            entries: &[
                wgpu::BindGroupLayoutEntry { binding: 0, visibility: wgpu::ShaderStages::COMPUTE, ty: wgpu::BindingType::Buffer { ty: wgpu::BufferBindingType::Uniform, has_dynamic_offset: false, min_binding_size: None }, count: None },
                wgpu::BindGroupLayoutEntry { binding: 1, visibility: wgpu::ShaderStages::COMPUTE, ty: wgpu::BindingType::Buffer { ty: wgpu::BufferBindingType::Storage { read_only: true }, has_dynamic_offset: false, min_binding_size: None }, count: None },
                wgpu::BindGroupLayoutEntry { binding: 2, visibility: wgpu::ShaderStages::COMPUTE, ty: wgpu::BindingType::Buffer { ty: wgpu::BufferBindingType::Storage { read_only: true }, has_dynamic_offset: false, min_binding_size: None }, count: None },
                wgpu::BindGroupLayoutEntry { binding: 3, visibility: wgpu::ShaderStages::COMPUTE, ty: wgpu::BindingType::Buffer { ty: wgpu::BufferBindingType::Storage { read_only: true }, has_dynamic_offset: false, min_binding_size: None }, count: None },
                wgpu::BindGroupLayoutEntry { binding: 4, visibility: wgpu::ShaderStages::COMPUTE, ty: wgpu::BindingType::Buffer { ty: wgpu::BufferBindingType::Storage { read_only: true }, has_dynamic_offset: false, min_binding_size: None }, count: None },
                wgpu::BindGroupLayoutEntry { binding: 5, visibility: wgpu::ShaderStages::COMPUTE, ty: wgpu::BindingType::Buffer { ty: wgpu::BufferBindingType::Storage { read_only: true }, has_dynamic_offset: false, min_binding_size: None }, count: None },
                wgpu::BindGroupLayoutEntry { binding: 11, visibility: wgpu::ShaderStages::COMPUTE, ty: wgpu::BindingType::Buffer { ty: wgpu::BufferBindingType::Storage { read_only: false }, has_dynamic_offset: false, min_binding_size: None }, count: None },
            ],
        });
        let pl = d.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor { label: None, bind_group_layouts: &[Some(&bgl)], immediate_size: 0 });
        let pipeline = d.create_compute_pipeline(&wgpu::ComputePipelineDescriptor {
            label: Some("tlc-sw-pipe"),
            layout: Some(&pl),
            module: &module,
            entry_point: Some("tlc_probe"),
            compilation_options: wgpu::PipelineCompilationOptions {
                constants: &[("FEAT", (F_SUBSURFACE | F_PROC) as f64)],
                ..Default::default()
            },
            cache: None,
        });
        let bg = d.create_bind_group(&wgpu::BindGroupDescriptor {
            label: None,
            layout: &bgl,
            entries: &[
                wgpu::BindGroupEntry { binding: 0, resource: params_buf.as_entire_binding() },
                wgpu::BindGroupEntry { binding: 1, resource: verts_buf.as_entire_binding() },
                wgpu::BindGroupEntry { binding: 2, resource: attrs_buf.as_entire_binding() },
                wgpu::BindGroupEntry { binding: 3, resource: nodes_buf.as_entire_binding() },
                wgpu::BindGroupEntry { binding: 4, resource: tables_buf.as_entire_binding() },
                wgpu::BindGroupEntry { binding: 5, resource: words_buf.as_entire_binding() },
                wgpu::BindGroupEntry { binding: 11, resource: film_buf.as_entire_binding() },
            ],
        });

        let run = || -> Vec<u32> {
            let mut enc = d.create_command_encoder(&Default::default());
            {
                let mut pass = enc.begin_compute_pass(&Default::default());
                pass.set_pipeline(&pipeline);
                pass.set_bind_group(0, &bg, &[]);
                pass.dispatch_workgroups(1, 1, 1);
            }
            enc.copy_buffer_to_buffer(&film_buf, 0, &read_buf, 0, out_bytes);
            g.queue.submit([enc.finish()]);
            read_buf.slice(..).map_async(wgpu::MapMode::Read, |_| {});
            d.poll(wgpu::PollType::wait_indefinitely()).unwrap();
            let data = bytemuck::cast_slice(&read_buf.slice(..).get_mapped_range().unwrap()).to_vec();
            read_buf.unmap();
            data
        };
        let w1 = run();
        let w2 = run();
        if let Some(err) = pollster::block_on(scope.pop()) {
            panic!("validation error in SW trace_local_closest probe: {err}");
        }
        assert_eq!(w1, w2, "SW trace_local_closest must be bit-identical across runs");
        w1
    };

    let check_common = |tag: &str, words: &[u32]| {
        let slot = |i: usize| -> (u32, f32, u32, u32) {
            (words[i * 4], f32::from_bits(words[i * 4 + 1]), words[i * 4 + 2], words[i * 4 + 3])
        };
        // 0: 70 层异物体遮挡后仍命中 obj=1 在 t=5.0
        let (tri0, t0, _, obj0) = slot(0);
        assert_ne!(tri0, 0xffff_ffff, "{tag} slot0 missed");
        assert_eq!(tri0 & PROC_BIT, 0, "{tag} slot0 expected triangle");
        assert_eq!(obj0, 1, "{tag} slot0 expected obj=1, got {obj0}");
        assert!((t0 - 5.0).abs() <= 1e-4, "{tag} slot0 t={t0} != 5.0");

        // 1: 内部反向命中 obj=1 在 t=1.0
        let (tri1, t1, _, obj1) = slot(1);
        assert_ne!(tri1, 0xffff_ffff, "{tag} slot1 missed");
        assert_eq!(obj1, 1, "{tag} slot1 expected obj=1, got {obj1}");
        assert!((t1 - 1.0).abs() <= 1e-4, "{tag} slot1 t={t1} != 1.0");

        // 2: trace_self 跳过 z=-5 壁面 -> 命中 z=-7 (t=2.0)
        let (tri2, t2, _, obj2) = slot(2);
        assert_ne!(tri2, 0xffff_ffff, "{tag} slot2 missed");
        assert_ne!(tri2, tri0, "{tag} slot2 failed to skip trace_self tri");
        assert_eq!(obj2, 1, "{tag} slot2 expected obj=1");
        assert!((t2 - 2.0).abs() <= 1e-4, "{tag} slot2 t={t2} != 2.0");

        // 3: 极薄壁对 (1e-4 m) + 夹心异物体 -> 精准命中出口壁 t=1e-4
        let (tri3, t3, _, obj3) = slot(3);
        assert_ne!(tri3, 0xffff_ffff, "{tag} slot3 thin-wall missed");
        assert_eq!(obj3, 3, "{tag} slot3 expected obj=3, got {obj3}");
        assert!((t3 - 1e-4).abs() <= 2e-5, "{tag} slot3 thin-wall t={t3} != 1e-4");

        // 4: 高曲率尖劈邻面 -> 精准命中斜壁 t=0.004
        let (tri4, t4, _, obj4) = slot(4);
        assert_ne!(tri4, 0xffff_ffff, "{tag} slot4 high-curvature wedge missed");
        assert_eq!(obj4, 5, "{tag} slot4 expected obj=5, got {obj4}");
        assert!((t4 - 0.004).abs() <= 1e-4, "{tag} slot4 wedge t={t4} != 0.004");

        // 5: 开区间边界 t == tmin / t == tmax 必未命中
        assert_eq!(slot(5).0, 0xffff_ffff, "{tag} slot5 open-interval endpoints must miss, got {:?}", slot(5));

        // 6: tmin=5.5 跳过 z=-5 -> 命中 z=-7 (t=7.0)
        let (tri6, t6, _, obj6) = slot(6);
        assert_ne!(tri6, 0xffff_ffff, "{tag} slot6 missed");
        assert_eq!(obj6, 1, "{tag} slot6 expected obj=1");
        assert!((t6 - 7.0).abs() <= 1e-4, "{tag} slot6 t={t6} != 7.0");

        // 7: 无目标物体 -> 必未命中
        assert_eq!(slot(7).0, 0xffff_ffff, "{tag} slot7 empty obj=99 must miss");

        // 8: 过程几何混合：跳过 obj=11 过程(1.5)与 obj=2 三角(2.0)，命中 obj=10 过程盒(3.0)
        let (tri8, t8, _, obj8) = slot(8);
        assert_ne!(tri8, 0xffff_ffff, "{tag} slot8 missed");
        assert_ne!(tri8 & PROC_BIT, 0, "{tag} slot8 expected proc hit, got tri={tri8:#x}");
        assert_eq!(tri8 & 0x7f_ffff, 0, "{tag} slot8 expected prim=0");
        assert_eq!(obj8, 10, "{tag} slot8 expected obj=10");
        assert!((t8 - 3.0).abs() <= 1e-4, "{tag} slot8 t={t8} != 3.0");

        // 9: 过程几何混合：同物体三角(2.0)近于同物体过程盒(4.0) -> 命中三角
        let (tri9, t9, _, obj9) = slot(9);
        assert_ne!(tri9, 0xffff_ffff, "{tag} slot9 missed");
        assert_eq!(tri9 & PROC_BIT, 0, "{tag} slot9 expected triangle hit");
        assert_eq!(obj9, 10, "{tag} slot9 expected obj=10");
        assert!((t9 - 2.0).abs() <= 1e-4, "{tag} slot9 t={t9} != 2.0");

        // 10: 查异物体过程 obj=11 -> 命中过程盒(1.5)
        let (tri10, t10, _, obj10) = slot(10);
        assert_ne!(tri10, 0xffff_ffff, "{tag} slot10 missed");
        assert_ne!(tri10 & PROC_BIT, 0, "{tag} slot10 expected proc hit");
        assert_eq!(obj10, 11, "{tag} slot10 expected obj=11");
        assert!((t10 - 1.5).abs() <= 1e-4, "{tag} slot10 t={t10} != 1.5");
    };

    check_common("SW", &sw_results);

    // --------------------------- 2. HW 路径执行（真实硬件光线查询 + 实例） ---------------------------
    if !g.hwrt {
        eprintln!("tlc_probe [{} / {:?}] SW passed; HW skipped (no hwrt)", g.adapter_info.name, g.adapter_info.backend);
        return;
    }

    let flat_verts: Vec<[f32; 3]> = tris.iter().flat_map(|t| t.iter().copied()).collect();
    let vbuf_world = d.create_buffer_init(&wgpu::util::BufferInitDescriptor {
        label: Some("tlc-world-tris"),
        contents: bytemuck::cast_slice(&flat_verts),
        usage: wgpu::BufferUsages::BLAS_INPUT,
    });
    let world_size = wgpu::BlasTriangleGeometrySizeDescriptor {
        vertex_format: wgpu::VertexFormat::Float32x3,
        vertex_count: flat_verts.len() as u32,
        index_format: None,
        index_count: None,
        flags: wgpu::AccelerationStructureGeometryFlags::OPAQUE,
    };
    let world_blas = d.create_blas(
        &wgpu::CreateBlasDescriptor { label: Some("tlc-world-blas"), flags: wgpu::AccelerationStructureFlags::PREFER_FAST_TRACE, update_mode: wgpu::AccelerationStructureUpdateMode::Build },
        wgpu::BlasGeometrySizeDescriptors::Triangles { descriptors: vec![world_size.clone()] },
    );

    let vbuf_pool = d.create_buffer_init(&wgpu::util::BufferInitDescriptor {
        label: Some("tlc-pool-tris"),
        contents: bytemuck::cast_slice(&pool_tri_verts),
        usage: wgpu::BufferUsages::BLAS_INPUT,
    });
    let pool_size = wgpu::BlasTriangleGeometrySizeDescriptor {
        vertex_format: wgpu::VertexFormat::Float32x3,
        vertex_count: 3,
        index_format: None,
        index_count: None,
        flags: wgpu::AccelerationStructureGeometryFlags::OPAQUE,
    };
    let pool_blas = d.create_blas(
        &wgpu::CreateBlasDescriptor { label: Some("tlc-pool-blas"), flags: wgpu::AccelerationStructureFlags::PREFER_FAST_TRACE, update_mode: wgpu::AccelerationStructureUpdateMode::Build },
        wgpu::BlasGeometrySizeDescriptors::Triangles { descriptors: vec![pool_size.clone()] },
    );

    let aabb_buf_10 = d.create_buffer_init(&wgpu::util::BufferInitDescriptor { label: None, contents: bytemuck::cast_slice(&boxes_10), usage: wgpu::BufferUsages::BLAS_INPUT });
    let aabb_buf_11 = d.create_buffer_init(&wgpu::util::BufferInitDescriptor { label: None, contents: bytemuck::cast_slice(&boxes_11), usage: wgpu::BufferUsages::BLAS_INPUT });
    let aabb_size_10 = wgpu::BlasAABBGeometrySizeDescriptor { primitive_count: 2, flags: wgpu::AccelerationStructureGeometryFlags::OPAQUE };
    let aabb_size_11 = wgpu::BlasAABBGeometrySizeDescriptor { primitive_count: 1, flags: wgpu::AccelerationStructureGeometryFlags::OPAQUE };
    let proc_blas_10 = d.create_blas(
        &wgpu::CreateBlasDescriptor { label: None, flags: wgpu::AccelerationStructureFlags::PREFER_FAST_TRACE, update_mode: wgpu::AccelerationStructureUpdateMode::Build },
        wgpu::BlasGeometrySizeDescriptors::AABBs { descriptors: vec![aabb_size_10.clone()] },
    );
    let proc_blas_11 = d.create_blas(
        &wgpu::CreateBlasDescriptor { label: None, flags: wgpu::AccelerationStructureFlags::PREFER_FAST_TRACE, update_mode: wgpu::AccelerationStructureUpdateMode::Build },
        wgpu::BlasGeometrySizeDescriptors::AABBs { descriptors: vec![aabb_size_11.clone()] },
    );

    // 模型实例记录 0..3（紧随其后是过程几何实例记录 3..5）：
    //   inst 0: obj=21 @ (40, 0, -4)
    //   inst 1: obj=22 @ (40, 0, -2)（挡在前面）
    //   inst 2: obj=21 @ (40, 0, -7)（负 X 缩放镜像实例）
    let inst_worlds = [
        Mat4::from_translation(Vec3::new(40.0, 0.0, -4.0)),
        Mat4::from_translation(Vec3::new(40.0, 0.0, -2.0)),
        Mat4::from_translation(Vec3::new(40.0, 0.0, -7.0)) * Mat4::from_scale(Vec3::new(-1.0, 1.0, 1.0)),
    ];
    let model_insts = [
        Instance { mesh: 0, world: inst_worlds[0], object: 21, cast_shadow: true, name: "m0".into(), sub: None, hidden: false, first_emitter: 0 }.gpu(pool_first, 1),
        Instance { mesh: 0, world: inst_worlds[1], object: 22, cast_shadow: true, name: "m1".into(), sub: None, hidden: false, first_emitter: 0 }.gpu(pool_first, 1),
        Instance { mesh: 0, world: inst_worlds[2], object: 21, cast_shadow: true, name: "m2".into(), sub: None, hidden: false, first_emitter: 0 }.gpu(pool_first, 1),
    ];

    let hw_layout = proc_layout(&procs, false);
    let mut proc_words = hw_layout.head.clone();
    for (b, _) in &hw_layout.blobs {
        proc_words.extend(b.boxes.iter().map(|v| v.to_bits()));
        proc_words.extend_from_slice(&b.data);
    }
    let proc_records: Vec<_> = procs.iter().zip(&hw_layout.headers).map(|(p, &h)| p.gpu(h)).collect();
    let proc_first = model_insts.len() as u32;

    let mut tlas = d.create_tlas(&wgpu::CreateTlasDescriptor {
        label: Some("tlc-tlas"),
        max_instances: 6,
        flags: wgpu::AccelerationStructureFlags::PREFER_FAST_TRACE,
        update_mode: wgpu::AccelerationStructureUpdateMode::Build,
    });
    tlas[0] = Some(wgpu::TlasInstance::new(&world_blas, tlas_rows(Mat4::IDENTITY), 0, 0x01, 0, wgpu::AccelerationStructureInstanceFlags::empty()));
    tlas[1] = Some(wgpu::TlasInstance::new(&proc_blas_10, tlas_rows(Mat4::IDENTITY), proc_first, 0x02, 0, wgpu::AccelerationStructureInstanceFlags::empty()));
    tlas[2] = Some(wgpu::TlasInstance::new(&proc_blas_11, tlas_rows(Mat4::IDENTITY), proc_first + 1, 0x02, 0, wgpu::AccelerationStructureInstanceFlags::empty()));
    tlas[3] = Some(wgpu::TlasInstance::new(&pool_blas, tlas_rows(inst_worlds[0]), INSTANCE_BIT | 0, 0x01, 0, wgpu::AccelerationStructureInstanceFlags::empty()));
    tlas[4] = Some(wgpu::TlasInstance::new(&pool_blas, tlas_rows(inst_worlds[1]), INSTANCE_BIT | 1, 0x01, 0, wgpu::AccelerationStructureInstanceFlags::empty()));
    tlas[5] = Some(wgpu::TlasInstance::new(&pool_blas, tlas_rows(inst_worlds[2]), INSTANCE_BIT | 2, 0x01, 0, wgpu::AccelerationStructureInstanceFlags::empty()));

    let world_entry = wgpu::BlasBuildEntry {
        blas: &world_blas,
        geometry: wgpu::BlasGeometries::TriangleGeometries(vec![wgpu::BlasTriangleGeometry {
            size: &world_size, vertex_buffer: &vbuf_world, first_vertex: 0, vertex_stride: 12,
            index_buffer: None, first_index: None, transform_buffer: None, transform_buffer_offset: None,
        }]),
    };
    let pool_entry = wgpu::BlasBuildEntry {
        blas: &pool_blas,
        geometry: wgpu::BlasGeometries::TriangleGeometries(vec![wgpu::BlasTriangleGeometry {
            size: &pool_size, vertex_buffer: &vbuf_pool, first_vertex: 0, vertex_stride: 12,
            index_buffer: None, first_index: None, transform_buffer: None, transform_buffer_offset: None,
        }]),
    };
    let proc_entry_10 = wgpu::BlasBuildEntry {
        blas: &proc_blas_10,
        geometry: wgpu::BlasGeometries::AabbGeometries(vec![wgpu::BlasAabbGeometry { size: &aabb_size_10, stride: 24, aabb_buffer: &aabb_buf_10, primitive_offset: 0 }]),
    };
    let proc_entry_11 = wgpu::BlasBuildEntry {
        blas: &proc_blas_11,
        geometry: wgpu::BlasGeometries::AabbGeometries(vec![wgpu::BlasAabbGeometry { size: &aabb_size_11, stride: 24, aabb_buffer: &aabb_buf_11, primitive_offset: 0 }]),
    };
    let mut enc = d.create_command_encoder(&Default::default());
    enc.build_acceleration_structures([&world_entry, &pool_entry, &proc_entry_10, &proc_entry_11], [&tlas]);
    g.queue.submit([enc.finish()]);
    d.poll(wgpu::PollType::wait_indefinitely()).unwrap();

    let mut hw_attrs = attrs.clone();
    hw_attrs.push(tri_attr(0)); // pool_first

    let mut params = Params::default();
    params.table_first[1][2] = 0;  // objects
    params.table_first[1][3] = 12; // instances
    params.word_first[1] = 0;      // proc_data
    params.procs = [proc_first, procs.len() as u32, 0, 0];

    let mut tables_bytes = vec![0u8; 12 * 16];
    tables_bytes.extend_from_slice(bytemuck::cast_slice(&model_insts));
    tables_bytes.extend_from_slice(bytemuck::cast_slice(&proc_records));

    let hw_wgsl = build_probe_wgsl(true, true);
    let scope = d.push_error_scope(wgpu::ErrorFilter::Validation);
    let module = d.create_shader_module(wgpu::ShaderModuleDescriptor {
        label: Some("tlc-hw-probe"),
        source: wgpu::ShaderSource::Wgsl(hw_wgsl.into()),
    });
    let params_buf = d.create_buffer_init(&wgpu::util::BufferInitDescriptor { label: None, contents: bytemuck::bytes_of(&params), usage: wgpu::BufferUsages::UNIFORM });
    let attrs_buf = d.create_buffer_init(&wgpu::util::BufferInitDescriptor { label: None, contents: &attr_bytes(&hw_attrs), usage: wgpu::BufferUsages::STORAGE });
    let tables_buf = d.create_buffer_init(&wgpu::util::BufferInitDescriptor { label: None, contents: &tables_bytes, usage: wgpu::BufferUsages::STORAGE });
    let words_buf = d.create_buffer_init(&wgpu::util::BufferInitDescriptor { label: None, contents: bytemuck::cast_slice(&proc_words), usage: wgpu::BufferUsages::STORAGE });

    let n_slots = 13usize;
    let out_bytes = (n_slots * 16) as u64;
    let film_buf = d.create_buffer(&wgpu::BufferDescriptor { label: None, size: out_bytes, usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_SRC, mapped_at_creation: false });
    let read_buf = d.create_buffer(&wgpu::BufferDescriptor { label: None, size: out_bytes, usage: wgpu::BufferUsages::MAP_READ | wgpu::BufferUsages::COPY_DST, mapped_at_creation: false });

    let bgl = d.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
        label: None,
        entries: &[
            wgpu::BindGroupLayoutEntry { binding: 0, visibility: wgpu::ShaderStages::COMPUTE, ty: wgpu::BindingType::Buffer { ty: wgpu::BufferBindingType::Uniform, has_dynamic_offset: false, min_binding_size: None }, count: None },
            wgpu::BindGroupLayoutEntry { binding: 2, visibility: wgpu::ShaderStages::COMPUTE, ty: wgpu::BindingType::Buffer { ty: wgpu::BufferBindingType::Storage { read_only: true }, has_dynamic_offset: false, min_binding_size: None }, count: None },
            wgpu::BindGroupLayoutEntry { binding: 4, visibility: wgpu::ShaderStages::COMPUTE, ty: wgpu::BindingType::Buffer { ty: wgpu::BufferBindingType::Storage { read_only: true }, has_dynamic_offset: false, min_binding_size: None }, count: None },
            wgpu::BindGroupLayoutEntry { binding: 5, visibility: wgpu::ShaderStages::COMPUTE, ty: wgpu::BindingType::Buffer { ty: wgpu::BufferBindingType::Storage { read_only: true }, has_dynamic_offset: false, min_binding_size: None }, count: None },
            wgpu::BindGroupLayoutEntry { binding: 11, visibility: wgpu::ShaderStages::COMPUTE, ty: wgpu::BindingType::Buffer { ty: wgpu::BufferBindingType::Storage { read_only: false }, has_dynamic_offset: false, min_binding_size: None }, count: None },
            wgpu::BindGroupLayoutEntry { binding: 19, visibility: wgpu::ShaderStages::COMPUTE, ty: wgpu::BindingType::AccelerationStructure { vertex_return: false }, count: None },
        ],
    });
    let pl = d.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor { label: None, bind_group_layouts: &[Some(&bgl)], immediate_size: 0 });
    let pipeline = d.create_compute_pipeline(&wgpu::ComputePipelineDescriptor {
        label: Some("tlc-hw-pipe"),
        layout: Some(&pl),
        module: &module,
        entry_point: Some("tlc_probe"),
        compilation_options: wgpu::PipelineCompilationOptions {
            constants: &[("FEAT", (F_SUBSURFACE | F_PROC | F_INST) as f64)],
            ..Default::default()
        },
        cache: None,
    });
    let bg = d.create_bind_group(&wgpu::BindGroupDescriptor {
        label: None,
        layout: &bgl,
        entries: &[
            wgpu::BindGroupEntry { binding: 0, resource: params_buf.as_entire_binding() },
            wgpu::BindGroupEntry { binding: 2, resource: attrs_buf.as_entire_binding() },
            wgpu::BindGroupEntry { binding: 4, resource: tables_buf.as_entire_binding() },
            wgpu::BindGroupEntry { binding: 5, resource: words_buf.as_entire_binding() },
            wgpu::BindGroupEntry { binding: 11, resource: film_buf.as_entire_binding() },
            wgpu::BindGroupEntry { binding: 19, resource: tlas.as_binding() },
        ],
    });

    let run = || -> Vec<u32> {
        let mut enc = d.create_command_encoder(&Default::default());
        {
            let mut pass = enc.begin_compute_pass(&Default::default());
            pass.set_pipeline(&pipeline);
            pass.set_bind_group(0, &bg, &[]);
            pass.dispatch_workgroups(1, 1, 1);
        }
        enc.copy_buffer_to_buffer(&film_buf, 0, &read_buf, 0, out_bytes);
        g.queue.submit([enc.finish()]);
        read_buf.slice(..).map_async(wgpu::MapMode::Read, |_| {});
        d.poll(wgpu::PollType::wait_indefinitely()).unwrap();
        let data = bytemuck::cast_slice(&read_buf.slice(..).get_mapped_range().unwrap()).to_vec();
        read_buf.unmap();
        data
    };
    let hw1 = run();
    let hw2 = run();
    if let Some(err) = pollster::block_on(scope.pop()) {
        panic!("validation error in HW trace_local_closest probe: {err}");
    }
    assert_eq!(hw1, hw2, "HW trace_local_closest must be bit-identical across runs");

    check_common("HW", &hw1);

    // 逐槽核对 SW 与 HW 的命中结果（对象、是否命中、是否过程几何、距离）100% 精准一致
    for i in 0..11usize {
        let sw_tri = sw_results[i * 4];
        let sw_t = f32::from_bits(sw_results[i * 4 + 1]);
        let sw_obj = sw_results[i * 4 + 3];
        let hw_tri = hw1[i * 4];
        let hw_t = f32::from_bits(hw1[i * 4 + 1]);
        let hw_obj = hw1[i * 4 + 3];
        assert_eq!(sw_tri == 0xffff_ffff, hw_tri == 0xffff_ffff, "slot {i} SW/HW hit/miss mismatch");
        assert_eq!(sw_obj, hw_obj, "slot {i} SW/HW object mismatch: sw={sw_obj} hw={hw_obj}");
        if sw_tri != 0xffff_ffff {
            assert_eq!(sw_tri & PROC_BIT, hw_tri & PROC_BIT, "slot {i} SW/HW proc/tri kind mismatch");
            assert!((sw_t - hw_t).abs() <= 1e-5, "slot {i} SW/HW distance mismatch: sw={sw_t} hw={hw_t}");
        }
    }

    // 11 & 12: HW 模型实例与镜像实例过滤 + trace_self 跳过
    let slot_hw = |i: usize| -> (u32, f32, u32, u32) {
        (hw1[i * 4], f32::from_bits(hw1[i * 4 + 1]), hw1[i * 4 + 2], hw1[i * 4 + 3])
    };
    let (tri11, t11, inst11, obj11) = slot_hw(11);
    assert_eq!((tri11, inst11, obj11), (pool_first, 0, 21), "HW slot11 inst filter mismatch");
    assert!((t11 - 4.0).abs() <= 1e-4, "HW slot11 t={t11} != 4.0");
    let (tri12, t12, inst12, obj12) = slot_hw(12);
    assert_eq!((tri12, inst12, obj12), (pool_first, 2, 21), "HW slot12 mirrored inst after trace_self mismatch");
    assert!((t12 - 3.0).abs() <= 1e-4, "HW slot12 t={t12} != 3.0");

    eprintln!(
        "tlc_probe [{} / {:?}] SW & HW 100% parity PASS (70-layer, 1e-4m thin-wall, wedge, proc, inst)",
        g.adapter_info.name, g.adapter_info.backend
    );
}
