// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
// SPDX-License-Identifier: MIT

//! 硬件光线查询过程几何（AABB）与三角形混合求交回归测试。
//! 1. 静态与代码生成检查：确认 `trace_hw.wgsl` 的 `trace_query` 不在候选循环内调用
//!    `rayQueryGetCommittedIntersection` 或 `rayQueryGenerateIntersection`，显式以
//!    `pprim != 0xffffffffu && (it.kind != RAY_QUERY_INTERSECTION_TRIANGLE || tmax < it.t)`
//!    择近（不依赖未命中时的 `it.t`），不含厂商分支，且开启 `F_PROC` 经 naga 生成的 SPIR-V
//!    零 `OpRayQueryGenerateIntersectionKHR` 指令、SPIR-V 与 MSL 双后端校验全通过。
//! 2. 真机硬件光追实测：在三角形与多块/多实例过程几何 AABB 混合 TLAS 上直接运行真实内核的
//!    `trace_opaque_from` 与 `trace_local`，覆盖远端已提交三角形 + 更近多砖块 AABB（双向遍历）、
//!    重叠 AABB 无三角形背景、更近三角形压过过程几何、`any` 阴影射线早停、`TRACE_QUERY_SKIP_SELF`
//!    跳过自身图元后命中过程几何、多过程实例 `pinst`/`pprim`/`pg.material` 一致性以及连续两遍确定性。

use beiming_core_path::gpu::{
    kernel_template, kernel_wgsl, tlas_rows, Gpu, GpuOptions, KernelSwitches, KernelVariant, Params, F_PROC,
};
use beiming_core_path::procasset::ProcBlob;
use beiming_core_path::scene::{proc_layout, ProcObject};
use glam::{Mat4, Vec3};
use std::sync::Arc;
use wgpu::util::DeviceExt;

const PROC_BIT: u32 = 0x8000_0000;
/// SPV_KHR_ray_query 规范指令 `OpRayQueryGenerateIntersectionKHR` 的操作码（`0x117b` = 4475）。
const OP_RAY_QUERY_GENERATE_INTERSECTION_KHR: u16 = 4475;

/// 遍历 SPIR-V 二进制指令流，检测是否包含指定操作码。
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

/// 从展开后的 WGSL 源码中提取 `fn trace_query(...) { ... }` 完整函数体。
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
fn hwrt_proc_query_avoids_naga_spirv_ray_query_bugs() {
    let raw_trace_hw = include_str!("../shaders/trace_hw.wgsl");
    for vendor in ["apple", "nvidia", "amd", "vulkan", "metal", "radeon", "geforce"] {
        assert!(
            !raw_trace_hw.to_ascii_lowercase().contains(&format!("if ({vendor}")),
            "trace_hw.wgsl must not branch by GPU vendor: {vendor}"
        );
    }

    // 负对照：含 `rayQueryGenerateIntersection` 的迷你着色器必须产出 OpRayQueryGenerateIntersectionKHR (4475)，
    // 证明二进制扫描器会真实捕获目标指令而不漏检
    {
        let neg_wgsl = "\
enable wgpu_ray_query;
@group(0) @binding(0) var acc: acceleration_structure;
@group(0) @binding(1) var<storage, read_write> outp: array<u32>;
@compute @workgroup_size(1) fn main() {
    var rq: ray_query;
    rayQueryInitialize(&rq, acc, RayDesc(0u, 0xffu, 0.0, 10.0, vec3<f32>(0.0), vec3<f32>(0.0, 0.0, -1.0)));
    while (rayQueryProceed(&rq)) {
        rayQueryGenerateIntersection(&rq, 1.0);
    }
    let it = rayQueryGetCommittedIntersection(&rq);
    outp[0] = it.kind;
}
";
        let neg_mod = naga::front::wgsl::parse_str(neg_wgsl).expect("neg wgsl parse");
        let neg_info = naga::valid::Validator::new(
            naga::valid::ValidationFlags::all(),
            naga::valid::Capabilities::all(),
        )
        .validate(&neg_mod)
        .expect("neg naga validate");
        let spv_opts = naga::back::spv::Options {
            lang_version: (1, 4),
            flags: naga::back::spv::WriterFlags::ADJUST_COORDINATE_SPACE,
            ..Default::default()
        };
        let neg_spv = naga::back::spv::write_vec(&neg_mod, &neg_info, &spv_opts, None)
            .expect("neg naga spv write_vec");
        assert!(
            spirv_has_op(&neg_spv, OP_RAY_QUERY_GENERATE_INTERSECTION_KHR),
            "negative control shader must emit OpRayQueryGenerateIntersectionKHR (4475)"
        );
    }

    let tpl = kernel_template();
    for strict in [false, true] {
        let switches = KernelSwitches { strict, ..Default::default() };
        let wgsl = kernel_wgsl(&tpl, &KernelVariant::new(true, switches, 0));
        let tq = extract_fn(&wgsl, "trace_query");

        // 绝不调用 rayQueryGenerateIntersection（绕开 naga SPIR-V 对 AABB 候选误传 CANDIDATE 句柄的 UB）
        assert!(
            !tq.contains("rayQueryGenerateIntersection"),
            "trace_query(strict={strict}) must not call rayQueryGenerateIntersection"
        );

        // 循环体内部绝不调用 rayQueryGetCommittedIntersection（naga SPIR-V 在 FINISHED_TRAVERSAL 前恒返 NONE）
        let loop_pos = tq.find("while (rayQueryProceed(&rq))").expect("while (rayQueryProceed(&rq))");
        let loop_body_start = tq[loop_pos..].find('{').unwrap() + loop_pos;
        let mut depth = 0usize;
        let mut loop_end = None;
        for (off, ch) in tq[loop_body_start..].char_indices() {
            match ch {
                '{' => depth += 1,
                '}' => {
                    depth -= 1;
                    if depth == 0 {
                        loop_end = Some(loop_body_start + off);
                        break;
                    }
                }
                _ => {}
            }
        }
        let loop_end = loop_end.expect("balanced while loop");
        let loop_src = &tq[loop_pos..=loop_end];
        let after_loop = &tq[loop_end + 1..];

        assert!(
            !loop_src.contains("rayQueryGetCommittedIntersection"),
            "trace_query(strict={strict}) must not call rayQueryGetCommittedIntersection inside candidate loop"
        );
        assert!(
            after_loop.contains("rayQueryGetCommittedIntersection(&rq)"),
            "trace_query(strict={strict}) must read committed intersection after traversal completes"
        );
        // 保留既有 t0/tmax 下界守卫与非未命中判据（绝不裸比 tmax < it.t 依赖 NONE 时的 it.t）
        assert!(
            loop_src.contains("c.world_to_object * vec4<f32>(d, 0.0), t0, tmax);"),
            "trace_query(strict={strict}) must pass (t0, tmax) to proc_box"
        );
        assert!(
            after_loop.contains("it.kind != RAY_QUERY_INTERSECTION_TRIANGLE || tmax < it.t")
                || after_loop.contains("(it.kind != RAY_QUERY_INTERSECTION_TRIANGLE) || (tmax < it.t)"),
            "trace_query(strict={strict}) must guard tmax < it.t against non-triangle committed kind:\n{after_loop}"
        );

        // 开启 F_PROC 经 naga 生成 SPIR-V 与 MSL，校验双后端代码生成均通过且 SPIR-V 零 GenerateIntersection 指令
        let module = naga::front::wgsl::parse_str(&wgsl).expect("wgsl parse");
        let info = naga::valid::Validator::new(
            naga::valid::ValidationFlags::all(),
            naga::valid::Capabilities::all(),
        )
        .validate(&module)
        .expect("naga validate");
        let constants = naga::back::PipelineConstants::from([("FEAT".to_string(), F_PROC as f64)]);
        let (module, info) = naga::back::pipeline_constants::process_overrides(&module, &info, None, &constants)
            .expect("process_overrides(F_PROC)");

        let spv_opts = naga::back::spv::Options {
            lang_version: (1, 4),
            flags: naga::back::spv::WriterFlags::ADJUST_COORDINATE_SPACE,
            ..Default::default()
        };
        let spv_words = naga::back::spv::write_vec(&module, &info, &spv_opts, None)
            .expect("naga spv write_vec(F_PROC)");
        assert!(
            !spirv_has_op(&spv_words, OP_RAY_QUERY_GENERATE_INTERSECTION_KHR),
            "SPIR-V for F_PROC(strict={strict}) must not emit OpRayQueryGenerateIntersectionKHR (4475)"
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
        .expect("naga msl write_string(F_PROC)");
        assert!(
            !msl_info.entry_point_names.is_empty()
                && msl_info.entry_point_names.iter().all(|ep| ep.is_ok()),
            "MSL codegen for F_PROC(strict={strict}) had failed entry points: {:?}",
            msl_info.entry_point_names
        );
        let entry_name = msl_info.entry_point_names[0].as_ref().unwrap();
        assert!(
            msl_src.contains(&format!("kernel void {entry_name}(")),
            "MSL output missing generated compute entry `{entry_name}`"
        );
    }
}

/// 在硬件光追设备上直接运行 `trace_hw.wgsl`：混合三角形 + 多砖块/多实例过程几何 AABB 场景。
/// 没有显卡或适配器不支持硬件光追时跳过。
#[test]
fn hwrt_proc_multi_aabb_and_triangles_on_gpu() {
    let g = match Gpu::new_with(GpuOptions::default()) {
        Ok(g) => g,
        Err(e) => return eprintln!("skipped: {e}"),
    };
    if !g.hwrt {
        return eprintln!("skipped: adapter {} does not support hwrt", g.adapter_info.name);
    }
    let d = &g.device;

    // 三角形集合（TLAS 实例 0，custom_data = 0，对象 0）：
    //   Tri 0: z = -10.0，覆盖 x in [-4, 4], y in [-5, 8]（位于多块过程几何背后，复现地面先提交场景）
    //   Tri 1: z = -2.0，覆盖 (5, 0)（位于过程 Box 5 前方）
    //   Tri 2: z = -1.0，覆盖 (10, 0)（供 TRACE_QUERY_SKIP_SELF 跳过）
    //   Tri 3: z = -8.0，覆盖 (10, 0)（位于 Tri 2 与过程 Box 6 之后）
    //   Tri 4: z = -1.0，覆盖 (15, 0)（供 TRACE_QUERY_SKIP_SELF 跳过，背后无三角形）
    //   Tri 5: z = -3.0，覆盖 (21, 0)（与过程 Box 10 前表面严格同距 t = 3.0，检验同距择近边界）
    let tri_verts: [[f32; 3]; 18] = [
        [-4.0, -5.0, -10.0], [4.0, -5.0, -10.0], [0.0, 8.0, -10.0],
        [3.5, -2.0, -2.0], [6.5, -2.0, -2.0], [5.0, 3.0, -2.0],
        [8.5, -2.0, -1.0], [11.5, -2.0, -1.0], [10.0, 3.0, -1.0],
        [8.5, -2.0, -8.0], [11.5, -2.0, -8.0], [10.0, 3.0, -8.0],
        [13.5, -2.0, -1.0], [16.5, -2.0, -1.0], [15.0, 3.0, -1.0],
        [19.5, -2.0, -3.0], [22.5, -2.0, -3.0], [21.0, 3.0, -3.0],
    ];
    let vbuf = d.create_buffer_init(&wgpu::util::BufferInitDescriptor {
        label: Some("hwrt-proc-tris"),
        contents: bytemuck::cast_slice(&tri_verts),
        usage: wgpu::BufferUsages::BLAS_INPUT,
    });
    let tri_size = wgpu::BlasTriangleGeometrySizeDescriptor {
        vertex_format: wgpu::VertexFormat::Float32x3,
        vertex_count: tri_verts.len() as u32,
        index_format: None,
        index_count: None,
        flags: wgpu::AccelerationStructureGeometryFlags::OPAQUE,
    };
    let tri_blas = d.create_blas(
        &wgpu::CreateBlasDescriptor {
            label: Some("hwrt-proc-tri-blas"),
            flags: wgpu::AccelerationStructureFlags::PREFER_FAST_TRACE,
            update_mode: wgpu::AccelerationStructureUpdateMode::Build,
        },
        wgpu::BlasGeometrySizeDescriptors::Triangles { descriptors: vec![tri_size.clone()] },
    );

    // 过程几何 BLAS A（record = 0, func = 0, world = I）：11 个 AABB
    let boxes_a: Vec<f32> = vec![
        -1.0, -1.0, -8.5,  1.0,  1.0, -7.5, // Box 0: x=0,y=0, z in [-8.5, -7.5] (远)
        -1.0, -1.0, -4.5,  1.0,  1.0, -3.5, // Box 1: x=0,y=0, z in [-4.5, -3.5] (近)
        -1.0, -1.0, -6.5,  1.0,  1.0, -5.5, // Box 2: x=0,y=0, z in [-6.5, -5.5] (中)
        -6.0, -1.0, -7.0, -4.0,  1.0, -5.0, // Box 3: x=-5,y=0, 与 Box 4 重叠，无背景三角
        -6.0, -1.0, -6.0, -4.0,  1.0, -3.0, // Box 4: x=-5,y=0, 与 Box 3 重叠，更近
         4.0, -1.0, -5.0,  6.0,  1.0, -4.0, // Box 5: x=+5,y=0, 在 Tri 1 之后
         9.0, -1.0, -5.0, 11.0,  1.0, -4.0, // Box 6: x=+10,y=0, 在 Tri 2 与 Tri 3 之间
        14.0, -1.0, -5.0, 16.0,  1.0, -4.0, // Box 7: x=+15,y=0, 在 Tri 4 之后，无背景三角
        -1.0,  1.0, -6.0,  1.0,  3.0, -5.0, // Box 8: x=0,y=+2, 在 Proc B Box 0 之后
        -1.0, -3.0, -3.5,  1.0, -1.0, -2.5, // Box 9: x=0,y=-2, 在 Proc B Box 1 之前
        20.0, -1.0, -4.0, 22.0,  1.0, -2.5, // Box 10: x=+21,y=0, AABB 包围 t=3.0 供同距与近 1 ULP 边界测试
    ];
    // 过程几何 BLAS B（record = 1, func = 1, world = translate(0, 0, -0.5)）：2 个 AABB
    let boxes_b: Vec<f32> = vec![
        -1.0,  1.0, -3.0,  1.0,  3.0, -2.0, // Box 0: world z in [-3.5, -2.5] (x=0,y=+2，比 Proc A Box 8 近)
        -1.0, -3.0, -5.5,  1.0, -1.0, -4.5, // Box 1: world z in [-6.0, -5.0] (x=0,y=-2，比 Proc A Box 9 远)
    ];

    let blob_a = Arc::new(ProcBlob::new(boxes_a.clone(), vec![101]).unwrap());
    let blob_b = Arc::new(ProcBlob::new(boxes_b.clone(), vec![202]).unwrap());
    let world_a = Mat4::IDENTITY;
    let world_b = Mat4::from_translation(Vec3::new(0.0, 0.0, -0.5));
    let procs = vec![
        ProcObject {
            node: 1,
            name: "proc_a".into(),
            world: world_a,
            object: 1,
            func: 0,
            blob: blob_a.clone(),
            materials: vec![0; 12],
            cast_shadow: true,
            lo: Vec3::new(-6.0, -3.0, -8.5),
            hi: Vec3::new(22.0, 3.0, -2.5),
            sub: None,
            hidden: false,
        },
        ProcObject {
            node: 2,
            name: "proc_b".into(),
            world: world_b,
            object: 2,
            func: 1,
            blob: blob_b.clone(),
            materials: vec![0; 4],
            cast_shadow: true,
            lo: Vec3::new(-1.0, -3.0, -5.5),
            hi: Vec3::new(1.0, 3.0, -2.0),
            sub: None,
            hidden: false,
        },
    ];
    let layout = proc_layout(&procs, false);
    let mut proc_words = layout.head.clone();
    for (b, _) in &layout.blobs {
        proc_words.extend(b.boxes.iter().map(|v| v.to_bits()));
        proc_words.extend_from_slice(&b.data);
    }
    let records: Vec<_> = procs.iter().zip(&layout.headers).map(|(p, &h)| p.gpu(h)).collect();

    let aabb_buf_a = d.create_buffer_init(&wgpu::util::BufferInitDescriptor {
        label: Some("hwrt-proc-aabb-a"),
        contents: bytemuck::cast_slice(&boxes_a),
        usage: wgpu::BufferUsages::BLAS_INPUT,
    });
    let aabb_buf_b = d.create_buffer_init(&wgpu::util::BufferInitDescriptor {
        label: Some("hwrt-proc-aabb-b"),
        contents: bytemuck::cast_slice(&boxes_b),
        usage: wgpu::BufferUsages::BLAS_INPUT,
    });
    let aabb_size_a = wgpu::BlasAABBGeometrySizeDescriptor {
        primitive_count: (boxes_a.len() / 6) as u32,
        flags: wgpu::AccelerationStructureGeometryFlags::OPAQUE,
    };
    let aabb_size_b = wgpu::BlasAABBGeometrySizeDescriptor {
        primitive_count: (boxes_b.len() / 6) as u32,
        flags: wgpu::AccelerationStructureGeometryFlags::OPAQUE,
    };
    let proc_blas_a = d.create_blas(
        &wgpu::CreateBlasDescriptor {
            label: Some("hwrt-proc-blas-a"),
            flags: wgpu::AccelerationStructureFlags::PREFER_FAST_TRACE,
            update_mode: wgpu::AccelerationStructureUpdateMode::Build,
        },
        wgpu::BlasGeometrySizeDescriptors::AABBs { descriptors: vec![aabb_size_a.clone()] },
    );
    let proc_blas_b = d.create_blas(
        &wgpu::CreateBlasDescriptor {
            label: Some("hwrt-proc-blas-b"),
            flags: wgpu::AccelerationStructureFlags::PREFER_FAST_TRACE,
            update_mode: wgpu::AccelerationStructureUpdateMode::Build,
        },
        wgpu::BlasGeometrySizeDescriptors::AABBs { descriptors: vec![aabb_size_b.clone()] },
    );

    let mut tlas = d.create_tlas(&wgpu::CreateTlasDescriptor {
        label: Some("hwrt-proc-tlas"),
        max_instances: 3,
        flags: wgpu::AccelerationStructureFlags::PREFER_FAST_TRACE,
        update_mode: wgpu::AccelerationStructureUpdateMode::Build,
    });
    tlas[0] = Some(wgpu::TlasInstance::new(&tri_blas, tlas_rows(Mat4::IDENTITY), 0, 0x01, 0, wgpu::AccelerationStructureInstanceFlags::empty()));
    tlas[1] = Some(wgpu::TlasInstance::new(&proc_blas_a, tlas_rows(world_a), 0, 0x02, 0, wgpu::AccelerationStructureInstanceFlags::empty()));
    tlas[2] = Some(wgpu::TlasInstance::new(&proc_blas_b, tlas_rows(world_b), 1, 0x02, 0, wgpu::AccelerationStructureInstanceFlags::empty()));

    let tri_entry = wgpu::BlasBuildEntry {
        blas: &tri_blas,
        geometry: wgpu::BlasGeometries::TriangleGeometries(vec![wgpu::BlasTriangleGeometry {
            size: &tri_size,
            vertex_buffer: &vbuf,
            first_vertex: 0,
            vertex_stride: 12,
            index_buffer: None,
            first_index: None,
            transform_buffer: None,
            transform_buffer_offset: None,
        }]),
    };
    let proc_entry_a = wgpu::BlasBuildEntry {
        blas: &proc_blas_a,
        geometry: wgpu::BlasGeometries::AabbGeometries(vec![wgpu::BlasAabbGeometry {
            size: &aabb_size_a,
            stride: 24,
            aabb_buffer: &aabb_buf_a,
            primitive_offset: 0,
        }]),
    };
    let proc_entry_b = wgpu::BlasBuildEntry {
        blas: &proc_blas_b,
        geometry: wgpu::BlasGeometries::AabbGeometries(vec![wgpu::BlasAabbGeometry {
            size: &aabb_size_b,
            stride: 24,
            aabb_buffer: &aabb_buf_b,
            primitive_offset: 0,
        }]),
    };
    let mut enc = d.create_command_encoder(&Default::default());
    enc.build_acceleration_structures([&tri_entry, &proc_entry_a, &proc_entry_b], [&tlas]);
    g.queue.submit([enc.finish()]);
    d.poll(wgpu::PollType::wait_indefinitely()).unwrap();

    // 拼接确定性盒式求交 geometry_function，材质编号编码 (f, prim) 以便捕获任何 pg/pprim/pinst 错配
    let mut tpl = kernel_template();
    let g_begin = tpl.find("// @geometry-functions-begin").expect("geometry-functions-begin");
    let g_end = tpl.find("// @geometry-functions-end").expect("geometry-functions-end");
    let custom_gf = "\
var<private> probe_tie_t: f32 = 3.0;\n\
fn geometry_function(f: u32, i: GIn) -> GOut {\n\
    if (f == 0u && i.prim == 10u) {\n\
        let tt = probe_tie_t;\n\
        if (!(tt > i.tmin && tt < i.tmax)) { return GOut(-1.0, vec3<f32>(0.0, 1.0, 0.0), 0u, vec2<f32>(0.0)); }\n\
        return GOut(tt, vec3<f32>(0.0, 0.0, 1.0), (i.prim + 1u) & 255u, vec2<f32>(f32(i.prim), 0.0));\n\
    }\n\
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
    let mat = (f * 32u + i.prim + 1u) & 255u;\n\
    return GOut(t, vec3<f32>(0.0, 0.0, 1.0), mat, vec2<f32>(f32(i.prim), f32(f)));\n\
}\n";
    tpl.replace_range(g_begin..g_end, custom_gf);

    let base_wgsl = kernel_wgsl(
        &tpl,
        &KernelVariant { whole_tables: true, ..KernelVariant::new(true, KernelSwitches::default(), 0) },
    );
    let probe = format!(
        "{base_wgsl}\n\
        fn write_hit(slot: u32, h: Hit) {{\n\
            film[slot] = vec4<f32>(bitcast<f32>(h.tri), h.t, bitcast<f32>(h.inst), 0.0);\n\
        }}\n\
        @compute @workgroup_size(1) fn hwrt_proc_probe() {{\n\
            let dz_neg = vec3<f32>(0.0, 0.0, -1.0);\n\
            let dz_pos = vec3<f32>(0.0, 0.0, 1.0);\n\
            trace_self = TRACE_SELF_NONE;\n\
            // 0: 背后 Tri 0(t=10) + 多块有序/无序 AABB (t=7.5, 3.5, 5.5) -> 必中 Box 1 (t=3.5)\n\
            write_hit(0u, trace_opaque_from(vec3<f32>(0.0, 0.0, 0.0), dz_neg, 0.0, 20.0, 0xffu, false));\n\
            // 1: 同排反向射线自 z=-9.5 沿 +z (t=1.0, 3.0, 5.0) -> 必中 Box 0 (t=1.0)\n\
            write_hit(1u, trace_opaque_from(vec3<f32>(0.0, 0.0, -9.5), dz_pos, 0.0, 20.0, 0xffu, false));\n\
            // 2: t0=4.6 跳过 Box 1 (z in [-4.5, -3.5]) -> 必中 Box 2 (t=5.5)\n\
            write_hit(2u, trace_opaque_from(vec3<f32>(0.0, 0.0, 0.0), dz_neg, 4.6, 20.0, 0xffu, false));\n\
            // 3: 重叠 AABB (t=5.0, 3.0)，背后无三角形 (it.kind == NONE) -> 必中 Box 4 (t=3.0)\n\
            write_hit(3u, trace_opaque_from(vec3<f32>(-5.0, 0.0, 0.0), dz_neg, 0.0, 20.0, 0xffu, false));\n\
            // 4: 重叠 AABB 反向射线自 z=-9.0 沿 +z (Box 3 t=2.0, Box 4 t=3.0) -> 必中 Box 3 (t=2.0)\n\
            write_hit(4u, trace_opaque_from(vec3<f32>(-5.0, 0.0, -9.0), dz_pos, 0.0, 20.0, 0xffu, false));\n\
            // 5: 更近 Tri 1 (t=2.0) 压过远处过程 Box 5 (t=4.0) -> 必中 Tri 1\n\
            write_hit(5u, trace_opaque_from(vec3<f32>(5.0, 0.0, 0.0), dz_neg, 0.0, 20.0, 0xffu, false));\n\
            // 6: any=true 阴影射线打无三角形背景的过程 AABB -> 必命中过程几何 (Box 3 或 4)\n\
            write_hit(6u, trace_opaque_from(vec3<f32>(-5.0, 0.0, 0.0), dz_neg, 0.0, 20.0, 0xffu, true));\n\
            // 7: SKIP_SELF 跳过 Tri 2 (t=1.0)，穿透 Box 6 (t=4.0) 与背景 Tri 3 (t=8.0) -> 必中 Box 6\n\
            trace_self = vec2<u32>(2u, NO_INST);\n\
            write_hit(7u, trace_opaque_from(vec3<f32>(10.0, 0.0, 0.0), dz_neg, 0.0, 20.0, 0xffu, false));\n\
            // 8: SKIP_SELF + any=true 跳过 Tri 2 (t=1.0) -> 必中非自身遮挡（Box 6 或 Tri 3）\n\
            write_hit(8u, trace_opaque_from(vec3<f32>(10.0, 0.0, 0.0), dz_neg, 0.0, 20.0, 0xffu, true));\n\
            // 9: SKIP_SELF 跳过 Tri 4 (t=1.0)，无背景三角形 -> 必中 Box 7 (t=4.0)\n\
            trace_self = vec2<u32>(4u, NO_INST);\n\
            write_hit(9u, trace_opaque_from(vec3<f32>(15.0, 0.0, 0.0), dz_neg, 0.0, 20.0, 0xffu, false));\n\
            trace_self = TRACE_SELF_NONE;\n\
            // 10: 多过程实例 + 背景 Tri 0：Proc B Box 0 (inst=1, t=2.5) 近于 Proc A Box 8 (inst=0, t=5.0)\n\
            write_hit(10u, trace_opaque_from(vec3<f32>(0.0, 2.0, 0.0), dz_neg, 0.0, 20.0, 0xffu, false));\n\
            // 11: 多过程实例 + 背景 Tri 0：Proc A Box 9 (inst=0, t=2.5) 近于 Proc B Box 1 (inst=1, t=5.0)\n\
            write_hit(11u, trace_opaque_from(vec3<f32>(0.0, -2.0, 0.0), dz_neg, 0.0, 20.0, 0xffu, false));\n\
            // 12: 纯未命中 -> tri == 0xffffffffu\n\
            write_hit(12u, trace_opaque_from(vec3<f32>(30.0, 0.0, 0.0), dz_neg, 0.0, 20.0, 0xffu, false));\n\
            // 13: tmax=2.0 截断在全部 AABB 与 Tri 0 之前 -> tri == 0xffffffffu\n\
            write_hit(13u, trace_opaque_from(vec3<f32>(0.0, 0.0, 0.0), dz_neg, 0.0, 2.0, 0xffu, false));\n\
            // 14: TRACE_QUERY_LOCAL 沿 x=10 应忽略过程 Box 6、完整收齐 Tri 2 与 Tri 3\n\
            var lray = Ray();\n\
            lray.P = vec3<f32>(10.0, 0.0, 0.0); lray.D = dz_neg; lray.tmin = 0.0; lray.tmax = 20.0;\n\
            let loc = trace_local(lray, 0u, 1u, 4u);\n\
            var lmask = 0u;\n\
            for (var k = 0u; k < min(loc.num_hits, 4u); k++) {{ lmask |= 1u << loc.hits[k].tri; }}\n\
            film[14] = vec4<f32>(bitcast<f32>(loc.num_hits), bitcast<f32>(lmask), 0.0, 0.0);\n\
            // 15: 边界 t == t0（Box 1 前表面恰在 t=3.5 == t0，后表面 t=4.5 > tmax=4.0）-> 开区间必未命中\n\
            write_hit(15u, trace_opaque_from(vec3<f32>(0.0, 0.0, 0.0), dz_neg, 3.5, 4.0, 0xffu, false));\n\
            // 16: 边界 t == tmax（Box 1 前表面恰在 t=3.5 == tmax）-> 开区间必未命中\n\
            write_hit(16u, trace_opaque_from(vec3<f32>(0.0, 0.0, 0.0), dz_neg, 0.0, 3.5, 0xffu, false));\n\
            // 17 & 18: 先仅用掩码 0x01 读取当前硬件对 Tri 5 的精确交距，再分别以逐位相等与小 1 ULP 测同距择近边界\n\
            let h_tri5_only = trace_opaque_from(vec3<f32>(21.0, 0.0, 0.0), dz_neg, 0.0, 20.0, 0x01u, false);\n\
            probe_tie_t = h_tri5_only.t;\n\
            write_hit(17u, trace_opaque_from(vec3<f32>(21.0, 0.0, 0.0), dz_neg, 0.0, 20.0, 0xffu, false));\n\
            probe_tie_t = bitcast<f32>(bitcast<u32>(h_tri5_only.t) - 1u);\n\
            write_hit(18u, trace_opaque_from(vec3<f32>(21.0, 0.0, 0.0), dz_neg, 0.0, 20.0, 0xffu, false));\n\
        }}\n"
    );

    let scope = d.push_error_scope(wgpu::ErrorFilter::Validation);
    let module = d.create_shader_module(wgpu::ShaderModuleDescriptor {
        label: Some("hwrt-proc-probe"),
        source: wgpu::ShaderSource::Wgsl(probe.into()),
    });

    // 组装 Params、tables（objects 在前 12 个 vec4，instances 从 vec4 12 开始）与 words（proc_words 从 0 开始）
    let mut params = Params::default();
    params.table_first[1][2] = 0;  // objects
    params.table_first[1][3] = 12; // instances
    params.word_first[1] = 0;      // proc_data
    params.procs = [0, procs.len() as u32, 0, 0];

    let mut tables_bytes = vec![0u8; 12 * 16];
    tables_bytes.extend_from_slice(bytemuck::cast_slice(&records));

    let params_buf = d.create_buffer_init(&wgpu::util::BufferInitDescriptor {
        label: None,
        contents: bytemuck::bytes_of(&params),
        usage: wgpu::BufferUsages::UNIFORM,
    });
    let attrs_buf = d.create_buffer_init(&wgpu::util::BufferInitDescriptor {
        label: None,
        contents: &vec![0u8; 6 * 96],
        usage: wgpu::BufferUsages::STORAGE,
    });
    let tables_buf = d.create_buffer_init(&wgpu::util::BufferInitDescriptor {
        label: None,
        contents: &tables_bytes,
        usage: wgpu::BufferUsages::STORAGE,
    });
    let words_buf = d.create_buffer_init(&wgpu::util::BufferInitDescriptor {
        label: None,
        contents: bytemuck::cast_slice(&proc_words),
        usage: wgpu::BufferUsages::STORAGE,
    });
    let n_slots = 19usize;
    let out_bytes = (n_slots * 16) as u64;
    let film_buf = d.create_buffer(&wgpu::BufferDescriptor {
        label: None,
        size: out_bytes,
        usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_SRC,
        mapped_at_creation: false,
    });
    let read_buf = d.create_buffer(&wgpu::BufferDescriptor {
        label: None,
        size: out_bytes,
        usage: wgpu::BufferUsages::MAP_READ | wgpu::BufferUsages::COPY_DST,
        mapped_at_creation: false,
    });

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
    let pl = d.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
        label: None,
        bind_group_layouts: &[Some(&bgl)],
        immediate_size: 0,
    });
    let pipeline = d.create_compute_pipeline(&wgpu::ComputePipelineDescriptor {
        label: Some("hwrt-proc-pipe"),
        layout: Some(&pl),
        module: &module,
        entry_point: Some("hwrt_proc_probe"),
        compilation_options: wgpu::PipelineCompilationOptions {
            constants: &[("FEAT", F_PROC as f64)],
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

    let run_once = || -> Vec<u32> {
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

    let w1 = run_once();
    let w2 = run_once();
    if let Some(err) = pollster::block_on(scope.pop()) {
        panic!("validation error in hwrt proc probe: {err}");
    }
    assert_eq!(w1, w2, "consecutive HWRT procedural probe dispatches must be bit-identical");

    let slot = |i: usize| -> (u32, f32, u32) { (w1[i * 4], f32::from_bits(w1[i * 4 + 1]), w1[i * 4 + 2]) };
    let assert_proc = |idx: usize, label: &str, want_t: f32, want_prim: u32, want_inst: u32, want_func: u32| {
        let (tri, t, inst) = slot(idx);
        assert_ne!(tri, 0xffff_ffff, "{label}: expected proc hit, got miss (t={t})");
        assert_ne!(tri & PROC_BIT, 0, "{label}: expected proc hit, got triangle tri={tri} t={t}");
        let prim = tri & 0x7f_ffff;
        let mat = (tri >> 23) & 0xff;
        let want_mat = (want_func * 32 + want_prim + 1) & 0xff;
        assert!((t - want_t).abs() <= 1e-4, "{label}: t={t} != {want_t} (prim={prim}, mat={mat}, inst={inst})");
        assert_eq!(prim, want_prim, "{label}: prim={prim} != {want_prim} (t={t}, mat={mat}, inst={inst})");
        assert_eq!(mat, want_mat, "{label}: mat={mat} != {want_mat} (pg/pprim/pinst mismatch; prim={prim}, inst={inst})");
        assert_eq!(inst, want_inst, "{label}: inst={inst} != {want_inst} (prim={prim}, mat={mat})");
    };

    eprintln!(
        "hwrt_proc_probe [{} / {:?}] slot0={:?} slot1={:?} slot3={:?} slot5={:?} slot7={:?} slot10={:?} slot11={:?}",
        g.adapter_info.name, g.adapter_info.backend,
        slot(0), slot(1), slot(3), slot(5), slot(7), slot(10), slot(11)
    );

    assert_proc(0, "ray0 backing-tri + multi-AABB (-z)", 3.5, 1, 0, 0);
    assert_proc(1, "ray1 multi-AABB reverse (+z)", 1.0, 0, 0, 0);
    assert_proc(2, "ray2 t0=4.6 lower-bound skip Box 1", 5.5, 2, 0, 0);
    assert_proc(3, "ray3 overlapping AABB no-tri (-z)", 3.0, 4, 0, 0);
    assert_proc(4, "ray4 overlapping AABB no-tri (+z)", 2.0, 3, 0, 0);

    // 5: 更近 Tri 1 (t=2.0) 压过 Box 5 (t=4.0)
    let (tri5, t5, _) = slot(5);
    assert_eq!(tri5 & PROC_BIT, 0, "ray5 closer triangle must beat farther proc AABB, got tri={tri5:#x} t={t5}");
    assert_eq!(tri5, 1, "ray5 expected Tri 1, got {tri5}");
    assert!((t5 - 2.0).abs() <= 1e-4, "ray5 expected t=2.0, got {t5}");

    // 6: any=true 阴影射线打无三角形背景的过程 AABB，按实际命中的砖块精准校验对应距离
    let (tri6, t6, inst6) = slot(6);
    assert_ne!(tri6, 0xffff_ffff, "ray6 any=true shadow ray missed proc AABB");
    assert_ne!(tri6 & PROC_BIT, 0, "ray6 any=true expected proc hit, got tri={tri6:#x}");
    let prim6 = tri6 & 0x7f_ffff;
    let want_t6 = match prim6 {
        3 => 5.0_f32,
        4 => 3.0_f32,
        other => panic!("ray6 any=true unexpected prim={other} (t={t6})"),
    };
    assert_eq!((tri6 >> 23) & 0xff, prim6 + 1, "ray6 any=true mat/prim mismatch");
    assert_eq!(inst6, 0, "ray6 any=true unexpected inst={inst6}");
    assert!(
        (t6 - want_t6).abs() <= 1e-4,
        "ray6 any=true prim={prim6} expected t={want_t6}, got t={t6}"
    );

    // 7: SKIP_SELF 跳过 Tri 2 (t=1.0)，命中间的 Box 6 (t=4.0) 而非背景 Tri 3 (t=8.0)
    assert_proc(7, "ray7 SKIP_SELF Tri 2 -> proc Box 6 before Tri 3", 4.0, 6, 0, 0);

    // 8: SKIP_SELF + any=true 跳过 Tri 2 -> 必中 Box 6 或 Tri 3，绝不命中 Tri 2 也不漏判
    let (tri8, t8, _) = slot(8);
    assert_ne!(tri8, 0xffff_ffff, "ray8 SKIP_SELF+any missed blockers");
    assert_ne!(tri8, 2, "ray8 SKIP_SELF+any returned skipped self Tri 2");
    if tri8 & PROC_BIT != 0 {
        assert_eq!(tri8 & 0x7f_ffff, 6, "ray8 unexpected proc prim");
        assert!((t8 - 4.0).abs() <= 1e-4, "ray8 unexpected proc t={t8}");
    } else {
        assert_eq!(tri8, 3, "ray8 unexpected tri={tri8}");
        assert!((t8 - 8.0).abs() <= 1e-4, "ray8 unexpected tri t={t8}");
    }

    // 9: SKIP_SELF 跳过 Tri 4 (t=1.0)，无背景三角形 -> 必中 Box 7
    assert_proc(9, "ray9 SKIP_SELF Tri 4 -> proc Box 7 (no backing tri)", 4.0, 7, 0, 0);

    // 10 & 11: 多过程实例 + 背景三角形
    assert_proc(10, "ray10 multi-inst Proc B closer than Proc A", 2.5, 0, 1, 1);
    assert_proc(11, "ray11 multi-inst Proc A closer than Proc B", 2.5, 9, 0, 0);

    // 12 & 13: 未命中
    assert_eq!(slot(12).0, 0xffff_ffff, "ray12 empty ray must miss, got {:?}", slot(12));
    assert_eq!(slot(13).0, 0xffff_ffff, "ray13 tmax=2.0 ray must miss, got {:?}", slot(13));

    // 14: TRACE_QUERY_LOCAL 忽略过程几何，收齐 Tri 2 (bit 2) 与 Tri 3 (bit 3)
    let (loc_num, loc_mask) = (w1[14 * 4], w1[14 * 4 + 1]);
    assert_eq!(loc_num, 2, "ray14 trace_local expected 2 triangle hits (Tri 2 & Tri 3), got {loc_num}");
    assert_eq!(loc_mask, (1 << 2) | (1 << 3), "ray14 trace_local mask={loc_mask:#b}");

    // 15 & 16: 恰等于 t0 与恰等于 tmax 的开区间端点必未命中
    assert_eq!(slot(15).0, 0xffff_ffff, "ray15 t == t0 endpoint must miss, got {:?}", slot(15));
    assert_eq!(slot(16).0, 0xffff_ffff, "ray16 t == tmax endpoint must miss, got {:?}", slot(16));

    // 17: 与三角形逐位同距（tmax == it.t）时，严格 tmax < it.t 下由已提交 Tri 5 胜出
    let (tri17, t17, _) = slot(17);
    assert_eq!(tri17 & PROC_BIT, 0, "ray17 equal-t tie must select triangle Tri 5, got tri={tri17:#x} t={t17}");
    assert_eq!(tri17, 5, "ray17 expected Tri 5, got {tri17}");
    assert!((t17 - 3.0).abs() <= 1e-4, "ray17 expected t=3.0, got {t17}");

    // 18: 仅比三角形近 1 ULP（tmax < it.t）时，由过程 Box 10 胜出
    assert_proc(18, "ray18 1-ULP closer proc Box 10 beats Tri 5", t17, 10, 0, 0);
}
