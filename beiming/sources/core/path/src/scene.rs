// 源自 ThreeRT（github.com/meshy-dev/ThreeRT）固定提交 c946cc96bdb08979224e851a7fc67a066b1b456b 的 renderer/src/scene.rs，MIT 许可，版权人 Meshy LLC（2026）。这个文件北冥有没有改过、改了什么，见 ../PROVENANCE.md，许可全文见 ../LICENSE-upstream.txt。
// SPDX-FileCopyrightText: 2026 Meshy LLC
// SPDX-FileCopyrightText: 2011-2022 Blender Foundation
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
// SPDX-License-Identifier: MIT AND Apache-2.0
// 多方许可。上游的与北冥新写的部分是 MIT。照 Cycles（Blender v5.2.3，路径相对 intern/cycles/）取的部分是 Apache-2.0
// （许可全文见仓库根的 LICENSES/Apache-2.0.txt）：
//   物体扩展表 GpuObjectExt 的字段名 receiver_light_set、lightgroup、shadow_terminator_shading_offset、shadow_terminator_geometry_offset，
//   物体标志的位（SD_OBJECT_*）：kernel/types.h（KernelObject、ShaderDataObjectFlag）
//! The engine's world (world.rs) + asset files -> flat GPU-ready scene (world-space triangles, materials, textures,
//! lights).

use crate::desc::{self, Light, Sky};
use crate::skin;
use crate::world::{self, Kind, World};
use anyhow::{anyhow, Context, Result};
use glam::{Mat3, Mat4, Vec2, Vec3, Vec3A};
use rayon::prelude::*;
use std::collections::HashMap;
use std::path::Path;
use std::sync::Arc;

pub const MAT_DOUBLE_SIDED: i32 = 1;
pub const MAT_EMITTER_CARD: i32 = 2;
/// three.js MeshBasicMaterial (`desc::Material::unlit`; the kernel's F_UNLIT).
pub const MAT_UNLIT: i32 = 4;
pub const TRI_NO_SHADOW: u32 = 1;
/// Alpha-tested triangle (cutout material): traversal runs an any-hit test.
pub const TRI_MASKED: u32 = 2;
/// Triangle of a posed model (animated character): kept in its own acceleration structures, re-skinned in place.
pub const TRI_DYNAMIC: u32 = 4;
/// vec4s per object in the objects table (pathtrace.wgsl `OBJECT_STRIDE`): (pivot, power), (bounds size, time of the
/// last power edit), per-instance data (`custom`); in a scene with instance colours (`Scene::tinted`, the kernel's
/// F_TINT) a 4th, (colour, -): an instanced object's instance colour (`InstanceTable`), white otherwise. Other scenes
/// keep the 3 and the kernel as they were.
pub fn object_stride(tinted: bool) -> usize {
    if tinted {
        4
    } else {
        3
    }
}

/// An object-table entry, its colour last (a table holds its first `object_stride` vec4s).
pub type ObjectRow = [[f32; 4]; 4];

/// An object-table entry: pivot (world position), power, world bounds size, per-instance data, colour (the time of the
/// last power edit starts long ago).
pub fn object_row(pivot: Vec3, power: f32, size: impl Into<Vec3>, custom: [f32; 4], color: [f32; 3]) -> ObjectRow {
    let size: Vec3 = size.into();
    [[pivot.x, pivot.y, pivot.z, power.max(0.0)], [size.x, size.y, size.z, -1.0e9], custom, [color[0], color[1], color[2], 0.0]]
}

/// A glTF mesh placed by several static instances (hardware RT): its triangles once, in model space, in the `pool_*`
/// arrays; one BLAS, one TLAS instance per placement.
#[derive(Clone, Copy, Debug)]
pub struct InstMesh {
    pub first: u32,
    pub count: u32,
    /// The first `opaque` pool triangles are opaque (BLAS geometry 0), the rest cutout (geometry 1, any-hit test).
    pub opaque: u32,
    /// Triangles each placement flattens instead (glass, material functions), in the build's rest arrays.
    pub rest_first: u32,
    pub rest_count: u32,
    /// Model-space bounds (object bounds of its instances, picking).
    pub lo: Vec3A,
    pub hi: Vec3A,
    /// Its triangles change (a shared pose, `PoseGroup`): its BLAS is rebuilt with them.
    pub deforms: bool,
    /// How many emitters an instance of it has in the light list: its triangles of an emitting material, numbered in
    /// their attributes as they lie in the triangles' table (x.w - 1; `number_emitters`). 0: it does not emit.
    pub emitters: u32,
}

/// Pool triangles of the deforming meshes, which the build puts first in the pool.
pub fn deforming_pool(meshes: &[InstMesh]) -> usize {
    meshes.iter().filter(|m| m.deforms).map(|m| m.count as usize).sum()
}

impl InstMesh {
    /// World bounds of a placement: the box of the transformed model-space box.
    pub fn placed_bounds(&self, m: Mat4) -> (Vec3A, Vec3A) {
        let (mut lo, mut hi) = (Vec3A::splat(f32::MAX), Vec3A::splat(f32::MIN));
        for c in 0..8 {
            let p = Vec3A::new(if c & 1 == 0 { self.lo.x } else { self.hi.x }, if c & 2 == 0 { self.lo.y } else { self.hi.y }, if c & 4 == 0 { self.lo.z } else { self.hi.z });
            let q = m.transform_point3a(p);
            lo = lo.min(q);
            hi = hi.max(q);
        }
        (lo, hi)
    }
}

/// One placement of an `InstMesh`.
#[derive(Clone, Debug)]
pub struct Instance {
    pub mesh: u32,
    pub world: Mat4,
    /// Object-table index (pivot, bounds, power).
    pub object: u32,
    pub cast_shadow: bool,
    /// The scene node's id (picking, selection outlines).
    pub name: String,
    /// An instanced object's instance (`Kind::Instanced`): its index there (picking reports it), and whether it is
    /// hidden (`instance_world`: TLAS mask 0, never flattened or picked).
    pub sub: Option<u32>,
    pub hidden: bool,
    /// Its first emitter in the light list, if its mesh has emitters (`InstMesh::emitters`): set where the list is
    /// made (lib.rs `prepare`, the live edits); the record carries it (n2.w), for the rays that hit an emitter of it.
    pub first_emitter: u32,
}

/// Kernel record of an instance (`instances` binding): world matrix rows, normal matrix rows (inverse transpose),
/// (first triangle in the GPU order, object index, texture-LOD offset bits, first cutout triangle - first), and the
/// world matrix rows of the previous frame (a movable instance's motion vectors; the same rows when it did not move).
#[repr(C)]
#[derive(Clone, Copy, Debug, Default, bytemuck::Pod, bytemuck::Zeroable)]
pub struct GpuInstance {
    pub m: [[f32; 4]; 3],
    pub n: [[f32; 4]; 3],
    pub info: [u32; 4],
    pub p: [[f32; 4]; 3],
}

impl Instance {
    /// Kernel record with its mesh's first triangle at `first` in the GPU order; `opaque` = where its cutout
    /// geometry starts. `n[0][3]` carries `!cast_shadow` (bits 0 = casts shadow, 1 = no shadow) so multi-step
    /// closest-hit shadow rays (`shadow_tr_cycles`) honor per-instance `cast_shadow = false` on HWRT.
    pub fn gpu(&self, first: u32, opaque: u32) -> GpuInstance {
        let w = self.world;
        let nm = glam::Mat3::from_mat4(w).inverse().transpose();
        let row = |r: usize| [w.x_axis[r], w.y_axis[r], w.z_axis[r], w.w_axis[r]];
        let nrow = |r: usize, w: f32| [nm.x_axis[r], nm.y_axis[r], nm.z_axis[r], w];
        GpuInstance { m: [row(0), row(1), row(2)], n: [nrow(0, f32::from_bits(u32::from(!self.cast_shadow))), nrow(1, 0.0), nrow(2, f32::from_bits(self.first_emitter))], info: [first, self.object, lod_offset(w).to_bits(), opaque], p: [row(0), row(1), row(2)] }
    }
    /// Model-space triangle `t` of its mesh in world space (the same transform the flattening path applies).
    pub fn tri(&self, t: &[Vec3A; 3]) -> [Vec3A; 3] {
        t.map(|v| self.world.transform_point3a(v))
    }
}

/// Procedural geometry placed in the scene (`Kind::Procedural`): an instance of its own AABB BLAS (hardware RT), its
/// kernel record after the model instances' in `instances` (`gpu`), its header and materials in the procedural region
/// (`ProcLayout`), its boxes and data in that region's blob of its geometry (shared by every object of the geometry).
#[derive(Clone, Debug)]
pub struct ProcObject {
    pub node: u32,
    pub name: String,
    pub world: Mat4,
    /// Object-table index (pivot, bounds, power, customData).
    pub object: u32,
    /// Index of its geometry function (`Scene::geometry_fns`).
    pub func: u32,
    /// Its geometry's boxes and data (inline or read from an asset file).
    pub blob: Arc<crate::procasset::ProcBlob>,
    /// GPU material indices, in the order the geometry function's `o.material` picks them.
    pub materials: Vec<u32>,
    pub cast_shadow: bool,
    /// Object-space bounds of its boxes.
    pub lo: Vec3,
    pub hi: Vec3,
    /// An instanced object's instance, as `Instance::sub` / `hidden` (a hidden one is a point: software traversal
    /// draws nothing either).
    pub sub: Option<u32>,
    pub hidden: bool,
}

/// Words of a procedural object's header (pathtrace.wgsl `proc_vec`, `proc_box`, `trace_procs`): box count, first box
/// word, first data word, material count, bounds min xyz (f32 bits), first material word, bounds max xyz, data length
/// (what the geometry function's `gdata` may read), first BVH node word and first leaf-order word (software traversal;
/// 0 otherwise), -, -.
pub const PROC_HEADER: usize = 16;

/// Procedural object `id` (a `Kind::Procedural`) as the build places it at world matrix `m` with object-table index
/// `object`, or None when its geometry has no boxes (nothing drawn). The build and the live view's in-place edits
/// (live/edits.rs `edit_geometry`) both make it here. Its geometry function's index is its place among the world's geometry
/// functions (the kernel's dispatch order).
pub fn proc_object(w: &World, id: u32, m: Mat4, object: u32, materials: &HashMap<u32, u32>, assets: &Path) -> Result<Option<ProcObject>> {
    let n = &w.objects[&id];
    let (geometry, mats) = match &n.kind {
        Kind::Procedural { geometry, materials } | Kind::Instanced { geometry, procedural: true, materials, .. } => (geometry, materials),
        _ => return Err(anyhow!("object {}: not procedural geometry", n.name)),
    };
    let g = w.proc_geometries.get(geometry).ok_or_else(|| anyhow!("object {}: unknown procedural geometry {geometry}", n.name))?;
    let blob = match &g.source {
        world::ProcSource::Inline(b) => b.clone(),
        world::ProcSource::Asset(uri) => crate::procasset::load(uri, assets).with_context(|| format!("object {}", n.name))?,
    };
    let func = w.geometry_fns.keys().position(|k| *k == g.function).ok_or_else(|| anyhow!("object {}: unknown geometry function {}", n.name, g.function))? as u32;
    if mats.is_empty() {
        return Err(anyhow!("object {}: a procedural mesh needs at least one material", n.name));
    }
    let materials = mats.iter().map(|k| materials.get(k).copied().ok_or_else(|| anyhow!("object {}: unknown material {k}", n.name))).collect::<Result<Vec<u32>>>()?;
    if blob.boxes.is_empty() {
        return Ok(None);
    }
    let (mut lo, mut hi) = (Vec3::splat(f32::MAX), Vec3::splat(f32::MIN));
    for b in blob.boxes.chunks(6) {
        lo = lo.min(Vec3::new(b[0], b[1], b[2]));
        hi = hi.max(Vec3::new(b[3], b[4], b[5]));
    }
    Ok(Some(ProcObject { node: id, name: n.name.clone(), world: m, object, func, blob, materials, cast_shadow: n.cast_shadow, lo, hi, sub: None, hidden: false }))
}

/// A triangle as the hardware traversal's acceleration structures take it: as it is, or, with a vertex that is not
/// finite, three vertices at the origin. DXR and Vulkan leave a non-finite vertex undefined behaviour (only NaN in x
/// is defined, as an inactive primitive), and a degenerate triangle is one they define as never hit; the triangle
/// keeps its index. 北冥：BLAS 直接从内核的三角形顶点建，lib.rs `prepare` 在硬件求交下拼装顶点时就换。 World positions are finite where they enter (world.rs: geometry checked, `world_matrix` and
/// `instance_world` place what is not at a point): this is for what overflows on the way (docs/RUNTIME.md "What the
/// kernel trusts"). Software traversal's tree leaves such a triangle out by itself (bvh.rs `build_tris`).
pub fn blas_tri(t: [[f32; 3]; 3]) -> [[f32; 3]; 3] {
    if t.iter().flatten().all(|v| v.is_finite()) {
        t
    } else {
        [[0.0; 3]; 3]
    }
}

/// Instance `i` of an instanced object at node matrix `m`: its world matrix and whether it is hidden: past the drawn
/// `count`, or a matrix that is not finite or not invertible (three.js code hides instances by scaling them to 0). A
/// hidden instance is placed at a point (scale 1e-6, at its translation when finite), so it costs the trace nothing,
/// keeps the TLAS free of non-finite numbers, and can come back in place.
pub fn instance_world(m: Mat4, t: &world::InstanceTable, i: usize) -> (Mat4, bool) {
    let w = m * t.matrix(i);
    let det = glam::Mat3::from_mat4(w).determinant();
    if i < t.count as usize && w.is_finite() && det.abs() > 1e-30 {
        return (w, false);
    }
    let at = if w.w_axis.is_finite() { w.w_axis.truncate() } else { m.w_axis.truncate() };
    (Mat4::from_scale_rotation_translation(Vec3::splat(1e-6), glam::Quat::IDENTITY, at), true)
}

impl ProcObject {
    /// Its object-table entry: pivot and power, world bounds size, per-instance data, colour (white).
    pub fn object_entry(&self, n: &world::Object) -> ObjectRow {
        self.entry(n.power, n.custom, [1.0; 3])
    }

    /// Its object-table entry with this power, per-instance data and colour.
    pub fn entry(&self, power: f32, custom: [f32; 4], color: [f32; 3]) -> ObjectRow {
        let (wlo, whi) = self.world_bounds();
        object_row(self.world.transform_point3(Vec3::ZERO), power, whi - wlo, custom, color)
    }

    /// Its header (`PROC_HEADER` words) and material indices, for a header at region word `header` (materials right
    /// after it) and its blob's boxes from region word `boxes` (data after them); `bvh`: the software traversal's node
    /// and leaf-order words (0 under hardware RT).
    pub fn header(&self, header: usize, boxes: usize, bvh: (usize, usize)) -> Vec<u32> {
        let b = |v: f32| v.to_bits();
        let (p, mats, data) = (self, header + PROC_HEADER, boxes + self.blob.boxes.len());
        let mut h = vec![(p.blob.boxes.len() / 6) as u32, boxes as u32, data as u32, p.materials.len() as u32, b(p.lo.x), b(p.lo.y), b(p.lo.z), mats as u32, b(p.hi.x), b(p.hi.y), b(p.hi.z), p.blob.data.len() as u32, bvh.0 as u32, bvh.1 as u32, 0, 0];
        h.extend_from_slice(&p.materials);
        h
    }

    /// Kernel record (pathtrace.wgsl `Instance`): world rows, normal rows (inverse transpose), (header word in the
    /// procedural region, object, geometry function, casts shadows), the previous frame's world rows (as m until it
    /// moves).
    pub fn gpu(&self, header: u32) -> GpuInstance {
        let w = self.world;
        let nm = glam::Mat3::from_mat4(w).inverse().transpose();
        let row = |r: usize| [w.x_axis[r], w.y_axis[r], w.z_axis[r], w.w_axis[r]];
        let nrow = |r: usize| [nm.x_axis[r], nm.y_axis[r], nm.z_axis[r], 0.0];
        GpuInstance { m: [row(0), row(1), row(2)], n: [nrow(0), nrow(1), nrow(2)], info: [header, self.object, self.func, self.cast_shadow as u32], p: [row(0), row(1), row(2)] }
    }

    /// World bounds: the box of the transformed object-space bounds.
    pub fn world_bounds(&self) -> (Vec3, Vec3) {
        let (mut lo, mut hi) = (Vec3::splat(f32::MAX), Vec3::splat(f32::MIN));
        for c in 0..8 {
            let p = Vec3::new(if c & 1 == 0 { self.lo.x } else { self.hi.x }, if c & 2 == 0 { self.lo.y } else { self.hi.y }, if c & 4 == 0 { self.lo.z } else { self.hi.z });
            let q = self.world.transform_point3(p);
            lo = lo.min(q);
            hi = hi.max(q);
        }
        (lo, hi)
    }
}

/// The kernel's procedural region (pathtrace.wgsl `pword`, `gdata`; after the environment CDF in its binding,
/// `Params::procs`): every object's header (`PROC_HEADER`) and materials (`head`), then one blob per distinct geometry
/// (its boxes as f32 bits, then its data), each geometry once however many objects use it. Words are counted from the
/// region's start. The blobs' layout depends only on the geometries' hashes in order (`key`), so a rebuild with the same
/// geometries copies them on the GPU from the last upload instead of sending them again (gpu.rs `ProcCache`).
pub struct ProcLayout {
    pub head: Vec<u32>,
    /// Each object's header word.
    pub headers: Vec<u32>,
    /// Distinct geometries in order and their first word counted from the blobs' start.
    pub blobs: Vec<(Arc<crate::procasset::ProcBlob>, usize)>,
    /// Each object's geometry: its index in `blobs` (one BLAS per geometry, hardware RT).
    pub blob_of: Vec<usize>,
    pub blob_words: usize,
    /// The blobs carry the software traversal's BVHs.
    pub sw: bool,
}

impl ProcLayout {
    pub fn key(&self) -> Vec<[u8; 32]> {
        self.blobs.iter().map(|(b, _)| b.hash).collect()
    }
}

/// `sw`: software traversal (each blob also carries its BVH, `ProcBlob::sw_bvh`).
pub fn proc_layout(procs: &[ProcObject], sw: bool) -> ProcLayout {
    let mut blobs: Vec<(Arc<crate::procasset::ProcBlob>, usize)> = vec![];
    let mut at: HashMap<[u8; 32], usize> = HashMap::new();
    let mut blob_words = 0;
    let mut blob_of = Vec::with_capacity(procs.len());
    for p in procs {
        let k = *at.entry(p.blob.hash).or_insert_with(|| {
            blobs.push((p.blob.clone(), blob_words));
            blob_words += p.blob.words(sw);
            blobs.len() - 1
        });
        blob_of.push(k);
    }
    let head_len: usize = procs.iter().map(|p| PROC_HEADER + p.materials.len()).sum();
    let mut head = Vec::with_capacity(head_len);
    let mut headers = Vec::with_capacity(procs.len());
    for (p, &k) in procs.iter().zip(&blob_of) {
        let h = head.len();
        headers.push(h as u32);
        let boxes = head_len + blobs[k].1;
        let data = boxes + p.blob.boxes.len();
        let bvh = if sw { (data + p.blob.data.len(), data + p.blob.data.len() + p.blob.sw_bvh().0.len()) } else { (0, 0) };
        head.extend(p.header(h, boxes, bvh));
    }
    ProcLayout { head, headers, blobs, blob_of, blob_words, sw }
}

/// Flags of an instance's pool triangle as a world-space triangle (software traversal): the placement's shadow flag and
/// the material's cutout (the build's flag pass ran before the instances were flattened).
pub fn instance_tri_flags(inst: &Instance, a: &GpuTriAttr, materials: &[GpuMaterial]) -> u32 {
    let shadow = if inst.cast_shadow { 0 } else { TRI_NO_SHADOW };
    let cutout = materials.get(a.uv[3].to_bits() as usize).is_some_and(|m| m.uv2[3] > 0.0);
    shadow | if cutout { TRI_MASKED } else { 0 }
}

/// Triangle ranges of node `id` in build order: one, or two for an instanced node flattened by software traversal (its
/// glass / function part from the build, its mesh appended by `prepare`).
pub fn node_ranges<'a>(tri_nodes: &'a [(String, u32, u32)], id: &'a str) -> impl Iterator<Item = std::ops::Range<usize>> + 'a {
    tri_nodes.iter().filter(move |(n, _, _)| n == id).map(|(_, a, b)| *a as usize..*b as usize)
}

/// Texture-LOD constant change of a transform: texel density per metre scales with 1 / linear size, approximated by
/// the cube root of the volume scale (exact for uniform scale).
pub fn lod_offset(w: Mat4) -> f32 {
    -glam::Mat3::from_mat4(w).determinant().abs().max(1e-30).log2() / 3.0
}

/// Model-space shading attributes of a pool triangle placed by `w` (normals by the inverse transpose, tangent by the
/// matrix, texture-LOD constant by the scale), object `object`.
pub fn instance_attr(a: &GpuTriAttr, w: Mat4, object: u32) -> GpuTriAttr {
    let m3 = glam::Mat3::from_mat4(w);
    let nm = m3.inverse().transpose();
    let n = |v: [f32; 4]| {
        let r = (nm * Vec3::new(v[0], v[1], v[2])).normalize_or_zero();
        [r.x, r.y, r.z, v[3]]
    };
    let (t, sign) = crate::skin::world_tangent(w, a.t);
    GpuTriAttr { n0: n(a.n0), n1: n(a.n1), n2: n(a.n2), uv: a.uv, t: [t.x, t.y, t.z, sign], x: [a.x[0] + lod_offset(w), f32::from_bits(object), a.x[2], a.x[3]] }
}

/// 北冥：一个三角形的属性换成第 2、3 个角对调之后的样子（绕序翻过来时用）：两角的法线与贴图坐标对调，切线不变
/// （切线与副切线的符号由几何与贴图坐标定，与角的次序无关）。
pub fn swap_corners(a: GpuTriAttr) -> GpuTriAttr {
    let (uv1, uv2) = ([a.n2[3], a.uv[0]], [a.uv[1], a.uv[2]]);
    GpuTriAttr {
        n1: [a.n2[0], a.n2[1], a.n2[2], a.n1[3]],
        n2: [a.n1[0], a.n1[1], a.n1[2], uv2[0]],
        uv: [uv2[1], uv1[0], uv1[1], a.uv[3]],
        ..a
    }
}

#[repr(C)]
#[derive(Clone, Copy, Debug, bytemuck::Pod, bytemuck::Zeroable)]
pub struct GpuTriAttr {
    pub n0: [f32; 4], // normal0, w = uv0.x
    pub n1: [f32; 4], // normal1, w = uv0.y
    pub n2: [f32; 4], // normal2, w = uv1.x
    pub uv: [f32; 4], // uv1.y, uv2.x, uv2.y, material (bits)
    pub t: [f32; 4],  // tangent (dP/du), w = bitangent sign
    pub x: [f32; 4],  // texture LOD constant 0.5*log2(uv area / world area), object index (bits), a particle's area, its emitter entry + 1 (bits; 0: not light-sampled)
}

/// 北冥：三角形属性的紧凑存法（records.wgsl `TriAttrCompact`，gpu.rs `compact_attrs`）：三个角的法线，w 依次是材质号、物体号、
/// 发光表的号加 1（都是位），每个三角形 48 字节。没有贴图、材质函数、不透明粒子的内核只读 `GpuTriAttr` 里的这几样。
#[repr(C)]
#[derive(Clone, Copy, Debug, PartialEq, bytemuck::Pod, bytemuck::Zeroable)]
pub struct GpuTriAttrCompact {
    pub n0: [f32; 4],
    pub n1: [f32; 4],
    pub n2: [f32; 4],
}

impl From<&GpuTriAttr> for GpuTriAttrCompact {
    fn from(a: &GpuTriAttr) -> Self {
        GpuTriAttrCompact { n0: [a.n0[0], a.n0[1], a.n0[2], a.uv[3]], n1: [a.n1[0], a.n1[1], a.n1[2], a.x[1]], n2: [a.n2[0], a.n2[1], a.n2[2], a.x[3]] }
    }
}

/// 北冥：材质记录（pathtrace.wgsl `Material`）是进缓冲的格式，26 个 vec4，总长度冻结：前 18 个是上游的，后 8 个
/// 是照 Cycles 移植的闭包要的，以后只能往 `reserved` 里填。默认值是手写的（下面的 `Default`）：新字段的正确默认值
/// 不全是 0，所以每个构造处都要以 `..Default::default()` 收尾。
#[repr(C)]
#[derive(Clone, Copy, Debug, bytemuck::Pod, bytemuck::Zeroable)]
pub struct GpuMaterial {
    pub base_color: [f32; 4], // rgb, opacity
    pub emissive: [f32; 4],   // rgb nits
    pub params: [f32; 4],     // metallic, roughness, specular, normal scale
    pub tex0: [i32; 4],       // base, normal, roughness(G), metalness(B)
    pub tex1: [i32; 4],       // emissive, occlusion(R), flags, material function + 1 (0 = none)
    pub uv: [f32; 4],         // uv repeat xy, transmission texture (R) + 1 (0 = none; glTF), -
    pub uv2: [f32; 4],        // uv offset xy, -, alpha cutoff (0 = opaque)
    pub layer: [f32; 4],      // transmission (glass), index of refraction, clearcoat, clearcoat roughness
    pub mp: [[f32; 4]; 8],    // material function parameters
    pub mt: [i32; 8],         // material function texture slots (-1 none)
    /// 第 18 格。金属：F82 的边缘色；非金属：乘在 F0 上的颜色。默认白。
    pub specular_tint: [f32; 3],
    /// 高光等级，默认 0.5。（`params[2]` 是上游的高光强度，只给上游顶替读：两者只在折射率 1.5 时等价。）
    pub specular_ior_level: f32,
    /// 第 19 格。漫反射粗糙度，0 是朗伯。
    pub diffuse_roughness: f32,
    /// `MATERIAL_FLAG_*`。能量补偿那一位不在各构造处填：上传前由 `with_energy_compensation` 统一写。
    pub flags: u32,
    /// 这个材质的图案节点在节点表（`Scene::patterns`）里的起点与个数；没有图案节点的是 0、0。
    pub pattern_first: u32,
    pub pattern_count: u32,
    /// 第 20 格。各向异性（0 到 1，Cycles 原理化 BSDF 的 Anisotropic）与它的旋转（圈数，Anisotropic Rotation）；
    /// `cycles_transmission`：Cycles 原理化透射权重（与上游 ThreeRT `layer[0]` 物理隔离）；
    /// `volume_index`：物体体积表下标（`u32::MAX` 表示无体积，预留给 N2c）。
    pub anisotropic: f32,
    pub anisotropic_rotation: f32,
    pub cycles_transmission: f32,
    pub volume_index: u32,
    /// 第 21 格。次表面散射半径（已乘 scale，米，各通道 ≥ 0）与次表面权重（0 到 1）。
    pub subsurface_radius: [f32; 3],
    pub subsurface_weight: f32,
    /// 第 22 格。次表面折射率（默认 1.4）与次表面各向异性，zw 预留全 0。
    pub subsurface_ior: f32,
    pub subsurface_anisotropy: f32,
    pub reserved22: [f32; 2],
    /// 第 23 到 25 格，预留，全 0。
    pub reserved: [[f32; 4]; 3],
}

impl Default for GpuMaterial {
    /// 边缘色白、高光等级 0.5、无体积（`u32::MAX`），其余全 0（前 18 格与上游原来的全 0 默认值一样）。
    fn default() -> Self {
        GpuMaterial { specular_tint: [1.0; 3], specular_ior_level: 0.5, volume_index: u32::MAX, ..bytemuck::Zeroable::zeroed() }
    }
}

/// 北冥：物体扩展表的一项（pathtrace.wgsl `ObjectExt`）：每个物体两个 vec4，与物体表同下标。各家只填自己的格子。
/// 场景包读入器（pack.rs）填 `entity_id` 与 `object_flag` 的镜像位；别的入口与别的格子是全 0。内核里还没有人读这张表。
#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq, bytemuck::Pod, bytemuck::Zeroable)]
pub struct GpuObjectExt {
    /// 实体编号，存成浮点数值（小于 2^24），0：不属于任何实体。
    pub entity_id: f32,
    /// 物体标志，位照 Cycles 的 `SD_OBJECT_*`（第 3 位：镜像）。
    pub object_flag: u32,
    /// 灯光链接的接收者集合号。
    pub receiver_light_set: u32,
    /// 所属灯组。
    pub lightgroup: u32,
    pub shadow_terminator_shading_offset: f32,
    pub shadow_terminator_geometry_offset: f32,
    pub reserved0: f32,
    pub reserved1: f32,
}

/// 物体标志 `SD_OBJECT_NEGATIVE_SCALE`（pathtrace.wgsl 里同名同值）：物体是镜像的。
pub const SD_OBJECT_NEGATIVE_SCALE: u32 = 1 << 3;

/// 材质记录 `flags` 的位（pathtrace.wgsl 里同名，库测试逐个比数值）。
pub const MATERIAL_FLAG_MULTISCATTER: u32 = 1 << 0;
pub const MATERIAL_FLAG_NO_LEGACY_FUNCTION: u32 = 1 << 1;
/// 北冥：这个材质可能各向异性（参数 `anisotropic` 大于 0，或节点图接了 `anisotropic`）：节点图带切线。场景里有这样的材质时
/// 内核编进各向异性的闭包（`gpu::F_ANISOTROPIC`）；着色器不读这一位。
pub const MATERIAL_FLAG_ANISOTROPIC: u32 = 1 << 2;
/// 北冥：Cycles 原理化透射（读 `cycles_transmission` 与 `layer[1]`，与 ThreeRT `F_GLASS`/`layer[0]` 物理隔离）。
pub const MATERIAL_FLAG_CYCLES_TRANSMISSION: u32 = 1 << 3;
/// 北冥：OpenPBR 薄壁电介质（Thin Wall），对 Cycles 原理化透射、薄壁次表面及独立半透生效。
pub const MATERIAL_FLAG_THIN_WALLED: u32 = 1 << 4;
/// 北冥：Cycles 次表面散射（读 `subsurface_*`，开启 `gpu::F_SUBSURFACE`）。
pub const MATERIAL_FLAG_SUBSURFACE: u32 = 1 << 5;
/// 北冥：纯体积边界材质（无表面闭包，只作为均质体积边界入出堆栈，对应 Cycles `SD_HAS_ONLY_VOLUME`）。
pub const MATERIAL_FLAG_VOLUME_ONLY: u32 = 1 << 6;
/// 北冥：材质带有均质体积（`volume_index != VOLUME_NONE`，对应 Cycles `SD_HAS_VOLUME`）。
pub const MATERIAL_FLAG_HAS_VOLUME: u32 = 1 << 7;
pub const MATERIAL_FLAG_CLASS_SHIFT: u32 = 8;
pub const MATERIAL_FLAG_CLASS_MASK: u32 = 0xf << 8;
/// 北冥：次表面散射算法（第 12 到 13 位：0 = RANDOM_WALK, 1 = BURLEY, 2 = RANDOM_WALK_SKIN）。
pub const MATERIAL_FLAG_SSS_METHOD_SHIFT: u32 = 12;
pub const MATERIAL_FLAG_SSS_METHOD_MASK: u32 = 0x3 << 12;
/// 北冥：材质含透明闭包（独立透明或闭包组合图含透明/薄壁，供阴影射线快速判定）。
pub const MATERIAL_FLAG_HAS_TRANSPARENT: u32 = 1 << 14;
/// 北冥：材质含自发光（表面自发光参数/节点图、独立自发光或闭包组合图自发光，供宿主判定）。
pub const MATERIAL_FLAG_HAS_EMISSION: u32 = 1 << 15;
pub const MATERIAL_SSS_RANDOM_WALK: u32 = 0;
pub const MATERIAL_SSS_BURLEY: u32 = 1;
pub const MATERIAL_SSS_RANDOM_WALK_SKIN: u32 = 2;
pub const MATERIAL_CLASS_SURFACE: u32 = 0;
pub const MATERIAL_CLASS_EMISSION: u32 = 1;
pub const MATERIAL_CLASS_TRANSPARENT: u32 = 2;
pub const MATERIAL_CLASS_TOON: u32 = 3;
/// 北冥：独立 Glass BSDF（Cycles `ShaderNodeBsdfGlass`）。
pub const MATERIAL_CLASS_GLASS: u32 = 4;
/// 北冥：独立 Refraction BSDF（Cycles `ShaderNodeBsdfRefraction`）。
pub const MATERIAL_CLASS_REFRACTION: u32 = 5;
/// 北冥：独立 Subsurface Scattering（薄壁位关闭）或 Translucent BSDF（薄壁位开启）。
pub const MATERIAL_CLASS_SUBSURFACE: u32 = 6;
/// 北冥：纯体积材质大类（无表面闭包，只有 `volume_index` 指向 `Table::CyclesVolumes`）。
pub const MATERIAL_CLASS_VOLUME_ONLY: u32 = 7;
/// 北冥：多闭包组合节点图大类（`add_closure` / `mix_closure` 等任意闭包树）。
pub const MATERIAL_CLASS_CLOSURE_GRAPH: u32 = 8;
/// 北冥：无均质体积哨兵值（与 `pathtrace.wgsl` `VOLUME_NONE` 相同）。
pub const VOLUME_NONE: u32 = u32::MAX;

/// 北冥：均质体积表项（`heap::Table::CyclesVolumes`，3 × vec4 = 48 B，对齐 `pathtrace.wgsl` `CyclesVolume`）。
/// `sigma_t_g` = `(sigma_t.rgb, g)`；`sigma_s_f` = `(sigma_s.rgb, flags_bits)`；`emission_p` = `(emission.rgb, 0)`。
#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq, bytemuck::Pod, bytemuck::Zeroable)]
pub struct GpuCyclesVolume {
    pub sigma_t_g: [f32; 4],
    pub sigma_s_f: [f32; 4],
    pub emission_p: [f32; 4],
}

/// 北冥：卡通闭包的参数表项（`heap::Table::ToonMaterials`，按材质记录的下标排，不是卡通的材质那一项全 0），6 × vec4 = 96 B，
/// 对齐 `pathtrace.wgsl` 的 `ToonMaterial`。由场景包读入器写（`pack::toon_record`），含义见 STRUCTURES.md「材质记录」。
#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq, bytemuck::Pod, bytemuck::Zeroable)]
pub struct GpuToonMaterial {
    /// rgb 亮面色，a step1（亮面与一档暗面的分界）
    pub lit: [f32; 4],
    /// rgb 一档暗面色，a feather1（不小于 0.015）
    pub shade1: [f32; 4],
    /// rgb 二档暗面色，a step2（一档与二档暗面的分界）
    pub shade2: [f32; 4],
    /// rgb 边缘光色，a feather2（不小于 0.015）
    pub rim: [f32; 4],
    /// shadowDepth、castShade、rimAmt、rimPower
    pub shape: [f32; 4],
    /// rimInside、rimDirK、indirectGain 三个浮点数的位，主光在灯表里的下标（`TOON_NO_KEY`：场景里没有能当主光的灯）
    pub more: [u32; 4],
}

/// 北冥：卡通参数表里「没有主光」（与 `pathtrace.wgsl` 的 `TOON_NO_KEY` 相同）。
pub const TOON_NO_KEY: u32 = u32::MAX;

/// 上传用的材质表：每个材质的能量补偿位（`MATERIAL_FLAG_MULTISCATTER`）按全局开关写，别的原样。
/// 独立 `MATERIAL_CLASS_GLASS` 按自身 `distribution`（`multi_ggx` / `ggx`）决定开不开能量补偿，全局开时不强行覆写；
/// `MATERIAL_CLASS_REFRACTION` 在 Cycles 中恒不做多散射；全局关时一律清掉（供负对照关闭能量补偿）。
pub fn with_energy_compensation(materials: &[GpuMaterial], on: bool) -> Vec<GpuMaterial> {
    materials
        .iter()
        .map(|m| {
            let class = (m.flags & MATERIAL_FLAG_CLASS_MASK) >> MATERIAL_FLAG_CLASS_SHIFT;
            let flags = if !on {
                m.flags & !MATERIAL_FLAG_MULTISCATTER
            } else if class == MATERIAL_CLASS_GLASS {
                m.flags
            } else if class == MATERIAL_CLASS_REFRACTION {
                m.flags & !MATERIAL_FLAG_MULTISCATTER
            } else {
                m.flags | MATERIAL_FLAG_MULTISCATTER
            };
            GpuMaterial { flags, ..*m }
        })
        .collect()
}

#[repr(C)]
#[derive(Clone, Copy, Debug, Default, bytemuck::Pod, bytemuck::Zeroable)]
pub struct GpuLight {
    pub pos: [f32; 4],   // xyz (rect: centre), w = type (0 directional, 1 point, 2 spot, 3 rect)
    pub dir: [f32; 4],   // emission direction, w = cos(half angle) directional / radius point & spot / half height rect
    pub color: [f32; 4], // directional: lux rgb; point/spot: candela rgb; rect: luminance (nits) rgb; w = range
    pub ext: [f32; 4],   // spot: cos outer, 1/(cos inner - cos outer); rect: width axis x half width; w = cast shadow
    pub x: [f32; 4],     // volumetric scattering scale, specular scale, rect: cos(barn door angle), 北冥：本地灯按功率挑的累积分布（lib.rs `lamp_pick_cdf` 写）
    /// 北冥：照 Cycles 的 KernelLight 存的几样（light.wgsl 的直接光读）。整数格，内核按 vec4<u32> 读（浮点格里放小整数的位会被
    /// 驱动当非规格化数冲成 0）：
    /// x　eval_fac 的位：color 里还没并进去的那部分（平行光 1 / 张角的面积，其余灯 1：点光的 1 / 4π 与面光的 1 / (π·面积) 已经在
    ///    color 的口径里，面光的由内核现算）；
    /// y　平行光 one_minus_cosangle 的位（1 − cos 半角；照 Cycles 不存 cos：张角 0.526° 时 f32 的 cos 只剩约 0.5% 的有效位）；
    /// z　灯光链接的成员掩码：第 s 位是 1，接收者集合号为 s 的物体受这盏灯照（全 1：照所有物体；集合号只到 31）；
    /// w　灯组槽位（低 16 位，`LIGHTGROUP_SLOT_NONE`：不进任何灯组）、`SHADER_USE_MIS` 与 `SHADER_EXCLUDE_CAMERA`。
    pub cy: [u32; 4],
}

/// 灯记录 `cy.w` 里的位：这盏灯做多重重要性采样（材质采样打中它时按两侧密度加权，否则材质一侧的密度当 0），位照 Cycles 的
/// `SHADER_USE_MIS`（kernel/types.h）。
pub const SHADER_USE_MIS: u32 = 1 << 28;
/// 灯记录 `cy.w` 里的位：相机射线看不见这盏灯，位照 Cycles 的 `SHADER_EXCLUDE_CAMERA`（kernel/types.h）。默认带着；只有场景包里
/// `visibleToCamera` 的矩形灯不带（`pack::build` 清掉），内核在相机射线上看它（light.wgsl 的 `bm_rect_camera`）。
pub const SHADER_EXCLUDE_CAMERA: u32 = 1 << 24;
/// 灯记录 `cy.w` 的低 16 位是灯组槽位，全 1 表示不进任何灯组。
pub const LIGHTGROUP_SLOT_MASK: u32 = 0xffff;
pub const LIGHTGROUP_SLOT_NONE: u32 = LIGHTGROUP_SLOT_MASK;

impl GpuLight {
    /// `cy` 的默认值：eval_fac 1、不是平行光、照所有物体、不进灯组，做不做多重重要性采样照 `mis`。
    fn cy_default(mis: bool) -> [u32; 4] {
        [1f32.to_bits(), 0, u32::MAX, LIGHTGROUP_SLOT_NONE | SHADER_EXCLUDE_CAMERA | if mis { SHADER_USE_MIS } else { 0 }]
    }
}

pub struct Texture {
    pub width: u32,
    pub height: u32,
    pub rgba: std::sync::Arc<image::RgbaImage>,
    pub srgb: bool,
    /// Identity of the source (file version or glTF image): GPU texture pages are reused while the set is unchanged.
    pub key: String,
    /// Repeat (true) or clamp outside 0..1.
    pub wrap: bool,
}

pub struct CameraData {
    pub position: Vec3,
    pub forward: Vec3,
    pub up: Vec3,
    pub right: Vec3,
    pub tan_half_fov: f32,
    pub near: f32,
    pub exposure: desc::Exposure,
    pub dof: Option<desc::Dof>,
}

/// The environment beside its sky, as the world describes it: one derivation (`of`) for a build and for an edit, one
/// place that says what the kernel takes from it (`write`, `features`).
#[derive(Clone, Debug)]
pub struct EnvSettings {
    pub fog: Option<desc::Fog>,
    /// three.js `scene.background` (`desc::Environment::background`): the kernel's F_BACKGROUND, `Params::background`.
    pub background: Option<[f32; 3]>,
    /// The sky's aerial perspective (`aerial_params`): the kernel's F_AERIAL, `Params::aerial`.
    pub aerial: [f32; 4],
    /// Global wetness and rain intensity (0..1).
    pub wetness: f32,
    pub rain: f32,
    /// Cloud cover (0..1) of an atmosphere sky: the sky is baked with it (`bake_sky`).
    pub cloud_cover: f32,
}

impl EnvSettings {
    pub fn of(w: &World) -> EnvSettings {
        let e = &w.environment;
        EnvSettings { fog: e.fog.clone(), background: e.background, aerial: aerial_params(&e.sky), wetness: e.wetness.clamp(0.0, 1.0), rain: e.rain.clamp(0.0, 1.0), cloud_cover: e.cloud_cover.clamp(0.0, 1.0) }
    }

    /// The kernel's parameters for them.
    pub fn write(&self, p: &mut crate::gpu::Params) {
        p.time[1] = self.wetness;
        p.time[2] = self.rain;
        p.background = self.background.map_or([0.0; 4], |c| [c[0], c[1], c[2], 1.0]);
        p.aerial = self.aerial;
        [p.fog, p.fog_color, p.vol, p.vol2] = crate::fog_params(self.fog.as_ref());
    }

    /// The kernel features they ask for (`gpu::environment_features`).
    pub fn features(&self) -> u32 {
        crate::gpu::environment_features(self.fog.as_ref(), self.background.is_some(), self.aerial)
    }
}

pub enum SkyData {
    None,
    Color(Vec3),
    /// `dynamic`: baked at `sky::DYNAMIC_SKY` (the live view re-bakes it as the sun moves); `glow`: night-sky radiance.
    Atmosphere { sun_dir: Vec3, sun_lux: Vec3, rayleigh: f32, mie: f32, g: f32, ground: Vec3, dynamic: bool, glow: crate::sky::Glow },
    Gradient(crate::sky::Gradient),
}

pub struct Scene {
    pub name: String,
    /// The light tree keeps a slot for emitters added in place (`ltree::build_slotted`): set by the live view for a
    /// scene whose geometry it can edit; offline renders build without it.
    pub emitter_slot: bool,
    /// 北冥：发光面做不做直接光采样（Cycles 材质的 emission_sampling）。true：发光的三角形进灯的列表（上游的做法）；false：不进，
    /// 只在射线打中时计入（Cycles 的 NONE；灯的列表空着，材质采样打中发光面时权重取 1）。场景包那一路是 false（pack::build）。
    pub sample_emission: bool,
    /// Per object (with geometry): (pivot (world position), power), (world bounds size, time of the last power
    /// edit); indexed by GpuTriAttr.x[1].
    pub objects: Vec<[f32; 4]>,
    /// Material functions (id, WGSL code, helpers) in index order (GpuMaterial.tex1[3] - 1).
    pub shaders: Vec<(String, String, String)>,
    /// Scene clock for stills, s.
    pub time: f32,
    pub width: u32,
    pub height: u32,
    pub tris: Vec<[Vec3A; 3]>,
    pub tri_flags: Vec<u32>,
    /// Vertex colours (`tri_colors`) of the triangles in `tris` and `pool_tris` whose material has `vertexColors`, by
    /// index (shorter: white past the end); `prepare` lays them out as the GPU's triangles (F_VCOLOR).
    pub vcolors: Vec<[u32; 3]>,
    pub pool_vcolors: Vec<[u32; 3]>,
    /// The vertex colours as the GPU reads them (`prepare`): three words per triangle in GPU order, none in a scene
    /// without them (gpu.rs F_VCOLOR).
    pub gpu_vcolors: Vec<u32>,
    pub attrs: Vec<GpuTriAttr>,
    pub materials: Vec<GpuMaterial>,
    pub textures: Vec<Texture>,
    pub lights: Vec<GpuLight>,
    pub camera: CameraData,
    pub sky: SkyData,
    /// The environment beside its sky (`EnvSettings::of`).
    pub environment: EnvSettings,
    pub preset: desc::Preset,
    pub stats: HashMap<&'static str, f64>,
    /// Triangle ranges per object (name, first, end), in `tris` order: picking and selection outlines.
    pub tri_nodes: Vec<(String, u32, u32)>,
    /// Triangle ranges of flattened instances of instanced objects (first, end, instance index): picking.
    pub tri_instances: Vec<(u32, u32, u32)>,
    /// 北冥：物体扩展表（`GpuObjectExt`），与 `objects` 同下标。空的时候上传全 0；场景包读入器（pack.rs）填实体编号与镜像位。
    pub object_ext: Vec<GpuObjectExt>,
    /// 北冥：图案节点表（pathtrace.wgsl `pattern_node_at`），每个节点 `PATTERN_NODE_VEC4` 个 vec4，材质记录的
    /// `pattern_first`、`pattern_count` 指进来。只有场景包读入器（pack.rs `pattern_table`）填；别的入口是空的。
    pub patterns: Vec<[u32; 4]>,
    /// 北冥：材质的节点图（材质记录的下标，`nodegraph::compile` 出的函数体）。内核按它编出自己的一份（gpu.rs `Kernel::new`）；
    /// 空的时候内核与没有节点图这回事时逐字相同。只有场景包读入器（pack.rs `build`）填。
    pub graphs: Vec<(u32, String)>,
    /// 北冥：多闭包组合节点图（材质下标，闭包求值函数体），拼入 `shader.wgsl` 的 `closure-graph-` 标记。
    pub closure_graphs: Vec<(u32, String)>,
    /// 北冥：透明/闭包组合图的精简阴影求值函数（材质下标，零二次光线阴影函数体），拼入 `shader.wgsl` 的 `shadow-graph-dispatch` 标记。
    pub shadow_graphs: Vec<(u32, String)>,
    /// 北冥：用了物体坐标的节点图落在哪些带非单位变换的实例上（说明文字，写材质与实例）。物体坐标靠实例记录的逆变换，
    /// 软件求交把实例摊平成世界空间的三角形、没有实例记录，这时渲染前就报错（pack.rs `check_traversal`）。只有场景包读入器填。
    pub object_space: Vec<String>,
    /// Some object has instance colours (`InstanceTable::colors`): the kernel's F_TINT, 4 vec4s an object
    /// (`object_stride`).
    pub tinted: bool,
    /// Instanced static glTF meshes (model-space triangles, flags, attributes) and their placements. `prepare` appends
    /// the pool after the flattened triangles (hardware RT) or flattens the instances (software traversal). 北冥：拼完就放掉。
    pub pool_tris: Vec<[Vec3A; 3]>,
    pub pool_attrs: Vec<GpuTriAttr>,
    pub meshes: Vec<InstMesh>,
    pub instances: Vec<Instance>,
    /// Kernel records of `instances` (`prepare`, hardware RT).
    pub gpu_instances: Vec<GpuInstance>,
    /// Where engine handles landed in the GPU tables, for edits without a rebuild (`LiveCore::commit`).
    pub retained: Retained,
    /// Participating media (`VolumeMesh` nodes; pathtrace.wgsl `Medium`) and the volume functions they run.
    pub media: Vec<MediumGpu>,
    /// Each medium's node (live pose / customData edits).
    pub media_nodes: Vec<u32>,
    pub volume_fns: Vec<(String, String, String)>,
    /// The density grids the media read (`Kind::Volume::grid`; gpu.rs `GridsGpu`).
    pub grids: Vec<GridBuild>,
    /// Procedural geometry (`Kind::Procedural`) and the geometry functions it runs: (name, WGSL code, helpers).
    pub procs: Vec<ProcObject>,
    pub geometry_fns: Vec<(String, String, String)>,
    /// The kernel's procedural region and records (`prepare`: `proc_layout`, `ProcObject::gpu`); the region is a
    /// section of the words' heap (heap.rs `Stream::Procs`), the records follow the model instances' in `instances`.
    pub proc_layout: Option<ProcLayout>,
    pub proc_records: Vec<GpuInstance>,
    /// 北冥：均质体积表（`heap::Table::CyclesVolumes`）、世界体积下标（`VOLUME_NONE` 为无）及场景中是否存在物体体积。
    pub cycles_volumes: Vec<GpuCyclesVolume>,
    pub world_volume: u32,
    pub has_object_volumes: bool,
    /// 北冥：世界（环境、背景）的灯组槽位加 1（进 `KernelN2Ext::world_lightgroup`）；0 是世界不进任何灯组。
    pub world_lightgroup: u32,
    /// 北冥：卡通参数表（`heap::Table::ToonMaterials`），场景里有卡通材质时与 `materials` 一样长，否则是空的。
    pub toon_materials: Vec<GpuToonMaterial>,
}

impl Scene {
    /// vec4s an object in `objects` (`object_stride`).
    pub fn object_stride(&self) -> usize {
        object_stride(self.tinted)
    }
}

/// Engine handle -> GPU table index maps of a built scene. Parameter edits (power, light and material parameters,
/// environment) rewrite single table entries through them instead of rebuilding.
#[derive(Default, Clone)]
pub struct Retained {
    /// Material -> `materials` index.
    pub materials: HashMap<u32, u32>,
    /// (texture, sRGB requested) -> texture slot, as resolved at build.
    pub textures: HashMap<(u32, bool), i32>,
    /// Material function name -> index (GpuMaterial.tex1[3] - 1).
    pub shaders: HashMap<String, i32>,
    /// Object -> where what it draws landed (`Proxy`): meshes, models, rect-light cards, instanced objects.
    pub proxies: HashMap<u32, Proxy>,
    /// Object of each `lights` entry, same order (`prepare` sorts both).
    pub light_nodes: Vec<u32>,
    /// Atmosphere sun: its colour comes from the sky bake.
    pub sun: Option<u32>,
    /// Posed models sharing a pose (`PoseGroup`: its members' proxies name it, `MeshKind::Pose`).
    pub pose_groups: Vec<PoseGroup>,
    /// `own_blas` meshes: (geometry, GPU material) -> the shared mesh (objects with the same geometry and material
    /// share its BLAS). live/edits.rs `edit_geometry` keeps it.
    pub own_mesh: HashMap<(u32, u32), u32>,
    /// Static models' instanced meshes by (uri, nodes), those with nothing flattened per placement: a model added in
    /// place is another instance of one (live/edits.rs `edit_geometry`).
    pub model_mesh: HashMap<(String, Option<Vec<String>>), u32>,
}

/// Where what one object of the world draws landed in the GPU's tables: its entry in the objects table and how its
/// geometry is held. Edits in place go through it (live/edits.rs `LiveCore::commit`).
#[derive(Clone, Default)]
pub struct Proxy {
    /// Object-table index (pivot, bounds, power, customData). None: an instanced object (an entry a copy: from
    /// `InstancedPlace::object` for instances; a flattened one's are the build's alone).
    pub object: Option<u32>,
    /// A rect light's visible card: its material.
    pub card: Option<u32>,
    pub draw: Draw,
}

/// How a drawn object's geometry is held.
#[derive(Clone, Default)]
pub enum Draw {
    /// As the build placed it, with nothing kept to change it by: triangles flattened into the static groups, a
    /// static model's instance. An edit that would change it rebuilds.
    #[default]
    Fixed,
    /// World-space triangles in the dynamic groups, re-transformed (a movable object) or re-skinned (a posed model)
    /// on the CPU.
    Dynamic(DynamicModel),
    /// An instance of a model-space mesh (hardware RT, or software traversal's units).
    Instance(InstanceRef),
    /// Procedural geometry: its index in `procs` (its record less the first procedural record).
    Procedural(u32),
    /// A posed rigid model split by node: a new pose moves its nodes' instances.
    Rigid(RigidModel),
    /// An instanced object's copies (live/edits.rs `update_instanced`).
    Instanced(InstancedPlace),
}

/// One instance of a mesh: its index in `instances`, which is its record (the build's, or one of the edit room's).
#[derive(Clone, Copy, Debug)]
pub struct InstanceRef {
    pub instance: u32,
    pub mesh: MeshKind,
    /// A move is its transform's, not its triangles' (a mesh a body drives, a movable model the build placed).
    pub moves: bool,
}

/// What mesh an instance is of.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum MeshKind {
    /// A model's.
    Model,
    /// A shared pose's (`Retained::pose_groups`): the group's mesh is re-skinned, its members move as instances.
    Pose(u32),
    /// An `own_blas` mesh, shared by the objects of its geometry and material (`Retained::own_mesh`).
    Own,
}

impl MeshKind {
    /// An `own_blas` mesh: what a geometry edit makes and places again (a model's is the build's).
    pub fn own(self) -> bool {
        matches!(self, MeshKind::Own)
    }
}

impl Retained {
    /// The object's proxy, made if it has none yet (the build, an edit that places it).
    pub fn proxy(&mut self, id: u32) -> &mut Proxy {
        self.proxies.entry(id).or_default()
    }

    pub fn instanced(&self, id: u32) -> Option<&InstancedPlace> {
        match &self.proxies.get(&id)?.draw {
            Draw::Instanced(p) => Some(p),
            _ => None,
        }
    }

    /// Whether any object is an `own_blas` mesh's instance (what geometry edits place again).
    pub fn has_own_instances(&self) -> bool {
        self.proxies.values().any(|p| matches!(&p.draw, Draw::Instance(i) if i.mesh.own()))
    }

    /// The triangles re-transformed on the CPU: the dynamic objects' and the rigid models' flattened ones.
    pub fn dynamics_mut(&mut self) -> impl Iterator<Item = &mut DynamicModel> {
        self.proxies.values_mut().filter_map(|p| match &mut p.draw {
            Draw::Dynamic(d) => Some(d),
            Draw::Rigid(r) => Some(&mut r.rest),
            _ => None,
        })
    }
}

/// Where an instanced object's instances are: `capacity` of them from `first` in `instances` (instances of `mesh`) or
/// in `procs` (procedural copies: no mesh), with object-table entries from `object`, one each; the first `drawn`
/// were last written with their matrices (the rest are hidden, and an update leaves them be).
#[derive(Clone, Copy, Debug)]
pub struct InstancedPlace {
    pub first: u32,
    pub capacity: u32,
    pub object: u32,
    pub mesh: Option<u32>,
    pub drawn: u32,
}

/// A posed glTF model without skins whose clip moves some of its nodes (Zero Day's 551 moving objects): the nodes the
/// clip leaves alone are ordinary static triangles; each moving mesh node is an instance of its own mesh (its triangles
/// in the node's space, one BLAS built once), placed at object x node transform, so a new pose moves instances
/// only (a node's emitters are its instance's in the light list, filled again when it moves). Their glass / function
/// triangles are flattened (shadow rays, a function's inputs), and what `flatten_coincident` takes with them: `rest`,
/// re-transformed in place from `rest_local`.
#[derive(Clone, Default)]
pub struct RigidModel {
    /// (glTF node, instance index).
    pub instances: Vec<(usize, u32)>,
    pub rest: DynamicModel,
    /// Per `rest` triangle: its node and its node-space triangle (positions, normals, uvs, tangent).
    pub rest_local: Vec<(usize, [Vec3; 3], [Vec3; 3], [Vec2; 3], Option<(Vec3, f32)>)>,
}

/// Posed skinned models in the same pose (the same model, nodes, clip and time: a crowd whose game shares a few walk
/// phases). One model-space mesh holds the pose, skinned once per new pose and its BLAS rebuilt; each model is an
/// instance of it, moved by its transform (hardware RT). Only meshes without triangles flattened per placement.
#[derive(Clone, Debug)]
pub struct PoseGroup {
    pub mesh: u32,
    pub uri: String,
    pub nodes: Option<Vec<String>>,
    /// The pose the mesh holds.
    pub animation: desc::Animation,
    /// Per pool triangle of the mesh, in order: its index in the model's triangles and its material.
    pub order: Vec<(u32, u32)>,
    /// (object, instance) of each member.
    pub members: Vec<(u32, u32)>,
}

/// What groups posed models into a `PoseGroup`: model, nodes, clip, time (bits), loop.
type PoseKey = (String, Option<Vec<String>>, String, u32, bool);

/// pathtrace.wgsl `Medium`: world -> local affine rows (the unit box / sphere's space), (function, shape or
/// `MEDIUM_HIDDEN`, homogeneous, animated),
/// (majorant 1/m, HG anisotropy, -, -), the node's customData, 32 parameter floats.
#[repr(C)]
#[derive(Clone, Copy, Debug, bytemuck::Pod, bytemuck::Zeroable)]
pub struct MediumGpu {
    pub w: [[f32; 4]; 3],
    pub a: [u32; 4],
    pub b: [f32; 4],
    pub c: [f32; 4],
    pub p: [f32; 32],
}

/// A density grid as built: its cells, where it lies in the grid atlas (from layer `z0`: the grids are stacked along
/// z), its data (field A, four numbers a cell; None: zeros).
#[derive(Clone, Debug)]
pub struct GridBuild {
    pub id: u32,
    pub dims: [u32; 3],
    pub z0: u32,
    pub data: Option<std::sync::Arc<Vec<f32>>>,
}

/// The world -> local rows of a medium whose node has world matrix `m` (pathtrace.wgsl `Medium.w0..w2`).
pub fn medium_rows(m: glam::Mat4) -> [[f32; 4]; 3] {
    let inv = m.inverse();
    [inv.row(0).to_array(), inv.row(1).to_array(), inv.row(2).to_array()]
}

/// A dynamic object's triangles (posed model, or movable mesh / model / rect-light card): their range in build order,
/// and per triangle the material and flags.
#[derive(Clone, Default)]
pub struct DynamicModel {
    pub first: u32,
    pub mats: Vec<u32>,
    pub flags: Vec<u32>,
    pub object: u32,
    /// Index of each triangle in the GPU triangle order (`prepare`; empty without hardware RT).
    pub finals: Vec<u32>,
}

struct TexCache {
    textures: Vec<Texture>,
    by_key: HashMap<(String, bool), i32>,
}

impl TexCache {
    fn add(&mut self, key: (String, bool), wrap: bool, img: impl FnOnce() -> Result<std::sync::Arc<image::RgbaImage>>) -> Result<i32> {
        if let Some(i) = self.by_key.get(&key) {
            return Ok(*i);
        }
        let img = img()?;
        let id = self.textures.len() as i32;
        self.textures.push(Texture { width: img.width(), height: img.height(), rgba: img, srgb: key.1, key: format!("{}|{}|{}", key.0, key.1, wrap), wrap });
        self.by_key.insert(key, id);
        Ok(id)
    }
}

/// Identity of a file version: (path, length, mtime). Assets and textures rarely change, so they are parsed /
/// decoded once per process.
pub(crate) fn file_key(path: &Path) -> String {
    let (len, mtime) = crate::files::version(path);
    format!("{}|{len}|{mtime}", path.display())
}

/// Process-wide parse / decode caches (bounded: cleared when they grow past a working set).
fn cached_gltf(key: &str, load: impl FnOnce() -> Result<skin::Model>) -> Result<Arc<skin::Model>> {
    static CACHE: std::sync::Mutex<Option<HashMap<String, Arc<skin::Model>>>> = std::sync::Mutex::new(None);
    let key = key.to_string();
    if let Some(g) = crate::lock::lock(&CACHE, "glTF 解析缓存")?.as_ref().and_then(|c| c.get(&key)) {
        return Ok(g.clone());
    }
    let g = Arc::new(load()?);
    let mut c = crate::lock::lock(&CACHE, "glTF 解析缓存")?;
    let c = c.get_or_insert_with(HashMap::new);
    if c.len() > 2048 {
        c.clear();
    }
    c.insert(key, g.clone());
    Ok(g)
}

fn cached_image(key: &str, load: impl FnOnce() -> Result<image::RgbaImage>) -> Result<Arc<image::RgbaImage>> {
    static CACHE: std::sync::Mutex<Option<HashMap<String, Arc<image::RgbaImage>>>> = std::sync::Mutex::new(None);
    let key = key.to_string();
    if let Some(i) = crate::lock::lock(&CACHE, "贴图解码缓存")?.as_ref().and_then(|c| c.get(&key)) {
        return Ok(i.clone());
    }
    let img = Arc::new(load()?);
    let mut c = crate::lock::lock(&CACHE, "贴图解码缓存")?;
    let c = c.get_or_insert_with(HashMap::new);
    // Byte budget, not a count: a street scene references ~100 maps and structural edits rebuild the scene.
    let bytes: usize = c.values().map(|i| i.as_raw().len()).sum();
    if bytes + img.as_raw().len() > 1536 << 20 {
        c.clear();
    }
    c.insert(key, img.clone());
    Ok(img)
}

/// Cache identity of generated texture bytes: their content. An address is not an identity: once a scene is dropped
/// (a render node's next job, a rebuild), the next scene's bytes can land at the same address with the same length
/// (every 1 x 1 default texture is 4 bytes), and the cache then served the old image, e.g. a white puddle mask for a
/// black one (std/wet-ground-dry failed one full test run in five).
fn bytes_key(kind: &str, bytes: &[u8]) -> String {
    use std::hash::{Hash, Hasher};
    let mut h = std::collections::hash_map::DefaultHasher::new();
    bytes.hash(&mut h);
    format!("{kind}:{:016x}|{}", h.finish(), bytes.len())
}

/// Decoded texture image + its cache identity (files: path version; generated: the bytes' content).
fn texture_image(t: &world::Texture, assets: &Path) -> Result<(String, Arc<image::RgbaImage>)> {
    match &t.source {
        world::TextureSource::File(uri) => {
            let path = crate::files::asset_path(assets, uri);
            let key = file_key(&path);
            Ok((key.clone(), cached_image(&key, || crate::files::image(&path).with_context(|| format!("texture {uri}")))?))
        }
        world::TextureSource::Encoded(bytes) => {
            let key = bytes_key("encoded", bytes);
            Ok((key.clone(), cached_image(&key, || Ok(image::load_from_memory(bytes).context("generated texture")?.to_rgba8()))?))
        }
        world::TextureSource::Pixels { width, height, rgba } => {
            let key = bytes_key(&format!("pixels{width}x{height}"), rgba);
            Ok((key.clone(), cached_image(&key, || image::RgbaImage::from_raw(*width, *height, rgba.to_vec()).context("generated texture: size does not match the pixels"))?))
        }
        // A stream's identity is its name and size, whatever its pixels: the pages keep its place (texpack.rs
        // `stream_name`), and the app's pictures go straight into it (gpu.rs `write_stream`).
        world::TextureSource::Stream { name, width, height, rgba } => {
            let image = image::RgbaImage::from_raw(*width, *height, rgba.to_vec()).context("stream texture: size does not match the pixels")?;
            Ok((crate::texpack::stream_key(name, *width, *height), Arc::new(image)))
        }
    }
}

/// A model file (cached per file version).
pub fn model_gltf(uri: &str, assets: &Path) -> Result<Arc<skin::Model>> {
    let path = crate::files::asset_path(assets, uri);
    cached_gltf(&file_key(&path), || skin::Model::new(import_gltf(&path).with_context(|| format!("asset {uri}"))?))
}

/// `gltf::import` with the images decoded in parallel: the crate decodes them one after another (Bistro's 405 JPEG /
/// PNG textures took ~2.5 s of its first frame).
fn import_gltf(path: &Path) -> gltf::Result<skin::Gltf> {
    use rayon::prelude::*;
    let base = path.parent().unwrap_or_else(|| Path::new("./"));
    let gltf::Gltf { document, blob } = crate::files::gltf(path)?;
    let buffers = gltf::import_buffers(&document, Some(base), blob)?;
    let images = document.images().collect::<Vec<_>>().into_par_iter().map(|i| gltf::image::Data::from_source(i.source(), Some(base), &buffers)).collect::<gltf::Result<Vec<_>>>()?;
    Ok((document, buffers, images))
}

/// GPU material of a material descriptor. `tex(texture, sRGB requested)` resolves texture slots: decoding them at
/// build, looking up the slots recorded then for parameter edits.
pub fn build_material(id: u32, m: &desc::Material, textures: &HashMap<u32, world::Texture>, shaders: &HashMap<String, i32>, tex: &mut dyn FnMut(u32, bool) -> Result<i32>) -> Result<GpuMaterial> {
    let mut slot = |s: &Option<u32>, srgb: bool| -> Result<i32> {
        match s {
            Some(tid) => tex(*tid, srgb),
            None => Ok(-1),
        }
    };
    let first_tex = [m.map, m.normal_map, m.roughness_map, m.emissive_map].into_iter().flatten().find_map(|t| textures.get(&t));
    let repeat = first_tex.map(|t| t.repeat).unwrap_or([1.0, 1.0]);
    let offset = first_tex.map(|t| t.offset).unwrap_or([0.0, 0.0]);
    let mut gm = GpuMaterial {
        base_color: [m.color[0], m.color[1], m.color[2], m.opacity],
        emissive: [m.emissive[0] * m.emissive_intensity, m.emissive[1] * m.emissive_intensity, m.emissive[2] * m.emissive_intensity, 0.0],
        params: [m.metalness, m.roughness, 0.5 * m.specular_intensity.unwrap_or(1.0), m.normal_scale.map(|s| s[0]).unwrap_or(1.0)],
        tex0: [slot(&m.map, true)?, slot(&m.normal_map, false)?, slot(&m.roughness_map, false)?, slot(&m.metalness_map, false)?],
        tex1: [slot(&m.emissive_map, true)?, slot(&m.ao_map, false)?, if m.unlit { MAT_UNLIT } else if m.double_sided { MAT_DOUBLE_SIDED } else { 0 }, 0],
        uv: [repeat[0], repeat[1], slot(&m.transmission_map, false)? as f32 + 1.0, 0.0],
        uv2: [offset[0], offset[1], 0.0, m.alpha_test.unwrap_or(0.0)],
        layer: [m.transmission.unwrap_or(0.0).clamp(0.0, 1.0), m.ior.unwrap_or(1.5).max(1.0), m.clearcoat.unwrap_or(0.0).clamp(0.0, 1.0), m.clearcoat_roughness.unwrap_or(0.0).clamp(0.0, 1.0)],
        mp: [[0.0; 4]; 8],
        mt: [-1; 8],
        // 北冥：高光等级。three.js 的 specularIntensity 乘在 F0 上（默认 1），Blender 原理化 BSDF 的高光等级乘 2 之后乘在 F0 上
        // （默认 0.5，kernel/svm/closure.h），所以等级取它的一半；与上游的高光强度 params[2] 同值，两者的 F0 只在折射率 1.5 时相等。
        specular_ior_level: 0.5 * m.specular_intensity.unwrap_or(1.0),
        ..Default::default()
    };
    if let Some(sh) = &m.shader {
        apply_shader(&mut gm, sh, shaders, tex).with_context(|| format!("material {id}"))?;
    }
    Ok(gm)
}

/// A material function's binding on a GPU material: the function, its 32 parameters and its textures (`tex(texture,
/// sRGB requested)`).
pub fn apply_shader(gm: &mut GpuMaterial, sh: &desc::ShaderRef, shaders: &HashMap<String, i32>, tex: &mut dyn FnMut(u32, bool) -> Result<i32>) -> Result<()> {
    let f = *shaders.get(sh.id.as_str()).ok_or_else(|| anyhow!("unknown material function {}", sh.id))?;
    gm.tex1[3] = f + 1;
    for (k, v) in sh.params.iter().take(32).enumerate() {
        gm.mp[k / 4][k % 4] = *v;
    }
    for (k, t) in sh.textures.iter().take(8).enumerate() {
        if let Some(tid) = t {
            gm.mt[k] = tex(*tid, false)?;
        }
    }
    Ok(())
}

/// Analytic light of a light object with world matrix `m` (rect lights with a visible card are emitter geometry
/// instead, see `card_material`). Emission scales with the node's power.
/// `gpu_light` of a light that may be hidden (`shown`: `World::shown`): hidden, its entry stays where it is in the
/// table, black (the kernel skips black lights, and they are in no group's sphere: lib.rs `light_groups`).
pub fn gpu_light_shown(l: &Light, m: Mat4, power: f32, shown: bool) -> Option<GpuLight> {
    let mut gl = gpu_light(l, m, power)?;
    if !shown {
        gl.color = [0.0, 0.0, 0.0, gl.color[3]];
    }
    Some(gl)
}

/// 平行光记录的 `cy`：照 Cycles 的 scene/light.cpp `SunLight::copy_to_kernel`（:296-321，单精度照原式）。`angle` 是张角全角（弧度）：
/// 半角 > 0 时做多重重要性采样，eval_fac = 1 / (π·sin²(半角))（`SunLight::area`），否则 1。
/// 张角小于 `SUN_ANGLE_MIN` 的按 0（没有面积的平行光，不做多重重要性采样）：单精度下圆锥的概率密度约 1e20 时平衡启发式里的平方
/// 溢出成 +Inf 再算成 NaN，再小 eval_fac 溢出、one_minus_cosangle 下溢成 0。半角不超过 π/2（张角 π 经度与弧度换算可能多出 1 个末位）。
pub(crate) const SUN_ANGLE_MIN: f32 = 1e-6;
pub(crate) fn sun_cy(angle: f32) -> [u32; 4] {
    let half_angle = if angle < SUN_ANGLE_MIN { 0.0 } else { (angle / 2.0).min(std::f32::consts::FRAC_PI_2) };
    let one_minus_cosangle = 2.0 * (0.5 * half_angle).sin().powi(2);
    let eval_fac = if half_angle > 0.0 { 1.0 / (std::f32::consts::PI * half_angle.sin().powi(2)) } else { 1.0 };
    let mut cy = GpuLight::cy_default(half_angle > 0.0);
    cy[0] = eval_fac.to_bits();
    cy[1] = one_minus_cosangle.to_bits();
    cy
}

/// 点光与聚光记录的 `cy`：照 Cycles 的 scene/light.cpp `PointLight::copy_to_kernel`（:131-157）与 kernel/light/point.h。color 是辐射强度
/// I = 功率 / 4π；Cycles 的 eval_fac 是 1 / (π·球面积)，乘上强度 4π·I 再除以圆盘采样的密度（面积 π·r² 上均匀、换到立体角），
/// 半径 r > 0 时这里要存的是 1 / (π·r²)；半径 0 时球面积取 4，正好是 I 本身，存 1。不做多重重要性采样（Cycles 只在 r > 0 时做；
/// 内核里材质采样打不中点光，见 light.wgsl）。
fn point_cy(radius: f32) -> [u32; 4] {
    let mut cy = GpuLight::cy_default(false);
    if radius > 0.0 {
        cy[0] = (1.0 / (std::f32::consts::PI * radius * radius)).to_bits();
    }
    cy
}

pub fn gpu_light(l: &Light, m: Mat4, power: f32) -> Option<GpuLight> {
    let pos = m.transform_point3(Vec3::ZERO);
    let dir = m.transform_vector3(Vec3::NEG_Z).normalize();
    Some(match l {
        Light::Directional { color, intensity, angular_diameter, cast_shadow, volumetric_scattering, specular_scale } => {
            let half = (angular_diameter * 0.5).to_radians();
            let intensity = intensity * power;
            GpuLight {
                pos: [pos.x, pos.y, pos.z, 0.0],
                // The cone's cosine stays below 1 (the largest f32 under it): a sun under ~0.04 degrees across had
                // 1 - cos = 0 in f32, an infinite cone pdf and NaN light, so it lit nothing.
                dir: [dir.x, dir.y, dir.z, half.cos().min(1.0 - f32::EPSILON / 2.0)],
                color: [color[0] * intensity, color[1] * intensity, color[2] * intensity, 0.0],
                ext: [0.0, 0.0, 0.0, *cast_shadow as u32 as f32],
                x: [*volumetric_scattering, *specular_scale, 0.0, 0.0],
                cy: sun_cy(angular_diameter.to_radians()),
            }
        }
        Light::Point { color, intensity, radius, range, cast_shadow, volumetric_scattering, specular_scale } => {
            let intensity = intensity * power;
            GpuLight {
                pos: [pos.x, pos.y, pos.z, 1.0],
                dir: [dir.x, dir.y, dir.z, *radius],
                color: [color[0] * intensity, color[1] * intensity, color[2] * intensity, *range],
                ext: [0.0, 0.0, 0.0, *cast_shadow as u32 as f32],
                x: [*volumetric_scattering, *specular_scale, 0.0, 0.0],
                cy: point_cy(*radius),
            }
        }
        Light::Spot { color, intensity, radius, range, angle, penumbra, cast_shadow, volumetric_scattering, specular_scale } => {
            let intensity = intensity * power;
            // UE: inner = outer * (1 - penumbra); falloff = saturate((cos - cosOuter) / (cosInner - cosOuter))^2
            let cos_outer = angle.cos();
            let cos_inner = (angle * (1.0 - penumbra)).cos();
            GpuLight {
                pos: [pos.x, pos.y, pos.z, 2.0],
                dir: [dir.x, dir.y, dir.z, *radius],
                color: [color[0] * intensity, color[1] * intensity, color[2] * intensity, *range],
                ext: [cos_outer, 1.0 / (cos_inner - cos_outer).max(1e-4), 0.0, *cast_shadow as u32 as f32],
                x: [*volumetric_scattering, *specular_scale, 0.0, 0.0],
                cy: point_cy(*radius),
            }
        }
        Light::Rect { visible: true, .. } => return None,
        Light::Rect { color, intensity, width, height, range, barn_door_angle, cast_shadow, volumetric_scattering, specular_scale, visible: false } => {
            // Analytic one-sided Lambertian rectangle (UE RectLight): lighting only, not visible to camera rays.
            let ux = m.transform_vector3(Vec3::X).normalize() * (width * 0.5);
            let half_h = height * 0.5;
            let k = intensity * power;
            GpuLight {
                pos: [pos.x, pos.y, pos.z, 3.0],
                dir: [dir.x, dir.y, dir.z, half_h],
                color: [color[0] * k, color[1] * k, color[2] * k, *range],
                ext: [ux.x, ux.y, ux.z, *cast_shadow as u32 as f32],
                x: [*volumetric_scattering, *specular_scale, barn_door_angle.clamp(0.0, 90.0).to_radians().cos(), 0.0],
                cy: GpuLight::cy_default(true),
            }
        }
    })
}

/// Emitter-card material of a visible rect light (the node's power scales it through its object, like meshes).
pub fn card_material(color: [f32; 3], intensity: f32) -> GpuMaterial {
    GpuMaterial {
        base_color: [0.0, 0.0, 0.0, 1.0],
        emissive: [color[0] * intensity, color[1] * intensity, color[2] * intensity, 0.0],
        params: [0.0, 1.0, 0.0, 1.0],
        tex0: [-1; 4],
        tex1: [-1, -1, MAT_EMITTER_CARD, 0],
        uv: [1.0, 1.0, 0.0, 0.0],
        ..Default::default()
    }
}

/// Builds the GPU scene from the engine's world. Asset files (models, file textures) resolve against `assets`.
/// The most volumes a scene may show at once: the kernel loops over at most 32 media with a 32-bit mask
/// (pathtrace.wgsl `media_track`, `media_march`, `media_shadows`). A scene past it is refused, not drawn without some.
pub const MAX_MEDIA: usize = 32;
/// A medium's shape (`MediumGpu::a[1]`: 0 box, 1 sphere) while its node is hidden: none, no ray crosses it
/// (pathtrace.wgsl `medium_span`).
pub const MEDIUM_HIDDEN: u32 = 2;

/// The scene's sky as the renderer bakes it, and the atmosphere's sun (its light object: `Retained::sun`). `matrix`:
/// an object's world matrix (the build has its own, a product in another order than `World::world_matrix`'s: the
/// same to the bit only for an object without a parent).
pub fn sky_data(w: &World, assets: &Path, matrix: &dyn Fn(u32) -> Mat4) -> Result<(SkyData, Option<u32>)> {
    let mut sun_id = None;
    let sky = match &w.environment.sky {
        Sky::Atmosphere { sun, ground_albedo, rayleigh_scale, mie_scale, mie_anisotropy, dynamic, glow, horizon_glow, .. } => {
            let sun_light = sun.and_then(|s| w.objects.get(&s).map(|o| (s, o)));
            let (sun_dir, sun_lux) = match sun_light.map(|(s, o)| (matrix(s), &o.kind)) {
                Some((m, Kind::Light(Light::Directional { color, intensity, .. }))) => (-m.transform_vector3(Vec3::NEG_Z).normalize(), Vec3::from(*color) * *intensity),
                _ => (Vec3::Y, Vec3::ZERO),
            };
            sun_id = sun_light.map(|(s, _)| s);
            SkyData::Atmosphere {
                sun_dir,
                sun_lux,
                rayleigh: *rayleigh_scale,
                mie: *mie_scale,
                g: *mie_anisotropy,
                ground: Vec3::from(*ground_albedo),
                dynamic: *dynamic,
                glow: crate::sky::glow_of(glow, horizon_glow),
            }
        }
        Sky::Color { color, intensity, .. } if *intensity > 0.0 => SkyData::Color(Vec3::from(*color) * *intensity),
        Sky::Color { .. } => SkyData::None,
        Sky::Hdri { .. } => return Err(anyhow!("hdri environments are not supported by the native renderer yet")),
        Sky::Gradient { zenith, horizon, ground, intensity, horizon_exponent, glow, clouds, .. } => {
            let cloud_map = match clouds.as_ref().and_then(|c| c.map.map(|m| (c, m))) {
                Some((c, tid)) => {
                    let t = w.textures.get(&tid).ok_or_else(|| anyhow!("unknown texture {tid}"))?;
                    let (key, image) = texture_image(t, assets)?;
                    Some(crate::sky::CloudMap {
                        key,
                        image,
                        threshold: c.threshold.unwrap_or([0.35, 0.85]),
                        gain: c.gain.unwrap_or(1.8),
                        offset: Vec3::from(c.color) * *intensity,
                        projection: c.projection.unwrap_or(0.35),
                        bias: c.bias.unwrap_or(0.25),
                        fade: c.fade.unwrap_or(4.0),
                    })
                }
                None => None,
            };
            SkyData::Gradient(crate::sky::Gradient {
                zenith: Vec3::from(*zenith) * *intensity,
                horizon: Vec3::from(*horizon) * *intensity,
                ground: Vec3::from(*ground) * *intensity,
                horizon_exponent: *horizon_exponent,
                glow: glow.as_ref().map(|g| (Vec3::from(g.color) * g.intensity * *intensity, g.height.max(1e-3), g.width.map(|w| (w, g.power.unwrap_or(6.0))))),
                clouds: if cloud_map.is_some() { None } else { clouds.as_ref().map(|c| (c.coverage, Vec3::from(c.color) * *intensity, c.scale.max(0.05), c.seed)) },
                cloud_map,
            })
        }
    };
    Ok((sky, sun_id))
}

/// A world's render preset: the preset its settings name, the settings' overrides over it, then `overrides`.
pub fn preset_of(w: &World, presets_dir: &Path, overrides: Option<&serde_json::Value>) -> Result<desc::Preset> {
    let st = &w.settings;
    let mut preset_json: serde_json::Value = serde_json::from_slice(&crate::files::preset(presets_dir, &st.preset).with_context(|| format!("preset {}", st.preset))?)?;
    if let Some(o) = &st.overrides {
        desc::merge_json(&mut preset_json, o);
    }
    if let Some(o) = overrides {
        desc::merge_json(&mut preset_json, o);
    }
    Ok(serde_json::from_value(preset_json)?)
}

pub fn build(w: &World, assets: &Path, presets_dir: &Path, overrides: Option<&serde_json::Value>) -> Result<Scene> {
    let t0 = std::time::Instant::now();
    let st = &w.settings;
    let preset = preset_of(w, presets_dir, overrides)?;
    let order = w.ordered();
    let mut worlds: HashMap<u32, Mat4> = HashMap::new();
    for id in &order {
        let o = &w.objects[id];
        let m = match o.parent.and_then(|p| worlds.get(&p)) {
            Some(pm) => *pm * o.local(),
            None => o.local(),
        };
        worlds.insert(*id, m);
    }

    let mut retained = Retained::default();
    let mut texcache = TexCache { textures: vec![], by_key: HashMap::new() };
    let mut materials: Vec<GpuMaterial> = vec![];
    let shaders: Vec<(String, String, String)> = w.shaders.iter().map(|(k, (c, h))| (k.clone(), c.clone(), h.clone())).collect();
    retained.shaders = shaders.iter().enumerate().map(|(i, (k, _, _))| (k.clone(), i as i32)).collect();
    let mut ids: Vec<&u32> = w.materials.keys().collect();
    ids.sort();
    // Decoding dominates the build (a 3 x 3 district: ~260 texture files and 53 models with ~220 embedded images, 2 s
    // one after another), so it runs up front in parallel: the texture files the materials use (a dry run of the
    // material loop lists them) and the model files of the objects shown. The loops below find them decoded.
    let mut used: Vec<u32> = vec![];
    for id in &ids {
        build_material(**id, &w.materials[*id], &w.textures, &retained.shaders, &mut |tid, _| {
            used.push(tid);
            Ok(0)
        })?;
    }
    used.sort_unstable();
    used.dedup();
    let models: Vec<&str> = {
        let mut m: Vec<&str> = order.iter().filter_map(|id| match &w.objects[id].kind {
            Kind::Model { uri, .. } if w.shown(*id) => Some(uri.as_str()),
            _ => None,
        }).collect();
        m.sort_unstable();
        m.dedup();
        m
    };
    let (decoded, model_images) = rayon::join(
        || used.par_iter().filter_map(|tid| w.textures.get(tid).map(|t| Ok((*tid, texture_image(t, assets)?)))).collect::<Result<HashMap<u32, (String, Arc<image::RgbaImage>)>>>(),
        || -> Result<HashMap<String, Arc<image::RgbaImage>>> {
            // The images the models' materials use, as RGBA too (gltf_material), keyed as gltf_material keys them.
            let glbs = models.par_iter().map(|uri| Ok((*uri, model_gltf(uri, assets)?))).collect::<Result<Vec<_>>>()?;
            let mut images: Vec<(String, &gltf::image::Data)> = vec![];
            for (uri, m) in &glbs {
                let (doc, _, data) = &m.gltf;
                let mut used: Vec<usize> = doc
                    .materials()
                    .flat_map(|gm| {
                        let pbr = gm.pbr_metallic_roughness();
                        [pbr.base_color_texture().map(|t| t.texture()), pbr.metallic_roughness_texture().map(|t| t.texture()), gm.normal_texture().map(|t| t.texture()), gm.emissive_texture().map(|t| t.texture()), gm.occlusion_texture().map(|t| t.texture())]
                    })
                    .flatten()
                    .map(|t| t.source().index())
                    .collect();
                used.sort_unstable();
                used.dedup();
                images.extend(used.into_iter().filter_map(|i| data.get(i).map(|d| (format!("{uri}#img{i}"), d))));
            }
            images.into_par_iter().map(|(k, d)| Ok((k, Arc::new(to_rgba(d)?)))).collect()
        },
    );
    let (decoded, model_images) = (decoded?, model_images?);
    for id in ids {
        let mut tex = |tid: u32, srgb_default: bool| -> Result<i32> {
            let t = w.textures.get(&tid).ok_or_else(|| anyhow!("unknown texture {tid}"))?;
            let srgb = t.srgb && srgb_default;
            let (key, img) = match decoded.get(&tid) {
                Some(d) => d.clone(),
                None => texture_image(t, assets)?,
            };
            let slot = texcache.add((key, srgb), t.wrap, || Ok(img))?;
            retained.textures.insert((tid, srgb_default), slot);
            Ok(slot)
        };
        let gm = build_material(*id, &w.materials[id], &w.textures, &retained.shaders, &mut tex)?;
        retained.materials.insert(*id, materials.len() as u32);
        materials.push(gm);
    }

    let mut tris: Vec<[Vec3A; 3]> = vec![];
    let mut tri_flags: Vec<u32> = vec![];
    let mut attrs: Vec<GpuTriAttr> = vec![];
    let mut lights: Vec<GpuLight> = vec![];
    let mut camera: Option<CameraData> = None;
    let mut asset_materials: HashMap<(String, usize), u32> = HashMap::new();
    let mut tri_nodes: Vec<(String, u32, u32)> = vec![];
    let volume_fns: Vec<(String, String, String)> = w.volume_fns.iter().map(|(k, (c, h))| (k.clone(), c.clone(), h.clone())).collect();
    let geometry_fns: Vec<(String, String, String)> = w.geometry_fns.iter().map(|(k, (c, h))| (k.clone(), c.clone(), h.clone())).collect();
    let mut procs: Vec<ProcObject> = vec![];
    let mut media: Vec<MediumGpu> = vec![];
    let mut media_nodes: Vec<u32> = vec![];
    // Volumes shown that the loop below has yet to place: hidden ones take what the kernel has left after them.
    let mut media_to_show = w.objects.iter().filter(|(id, o)| matches!(o.kind, Kind::Volume { .. }) && w.shown(**id)).count();
    let mut grids: Vec<GridBuild> = vec![];
    let mut objects: Vec<[f32; 4]> = vec![];
    // Static glTF models drawn more than once share their triangles (model space, one BLAS): opaque, shadow-casting
    // per node, non-emissive materials without functions, not mirrored. THREERT_INSTANCING=0 flattens everything.
    let instancing = std::env::var("THREERT_INSTANCING").map_or(true, |v| v != "0");
    let mut pool_tris: Vec<[Vec3A; 3]> = vec![];
    let (mut vcolors, mut pool_vcolors): (Vec<[u32; 3]>, Vec<[u32; 3]>) = (vec![], vec![]);
    // Whether a mesh's triangles carry its geometry's vertex colours: any of its materials asks for them.
    let colored = |g: &world::Geometry, mats: &mut dyn Iterator<Item = &u32>| !g.colors.is_empty() && mats.filter(|k| w.materials.get(k).is_some_and(|m| m.vertex_colors)).count() > 0;
    let mut pool_attrs: Vec<GpuTriAttr> = vec![];
    // Model-space triangles of instanced meshes that each placement flattens (glass, functions).
    let mut rest_tris: Vec<[Vec3A; 3]> = vec![];
    let mut rest_attrs: Vec<GpuTriAttr> = vec![];
    let mut meshes: Vec<InstMesh> = vec![];
    let mut instances: Vec<Instance> = vec![];
    let mut mesh_of: HashMap<(String, Option<Vec<String>>), Option<u32>> = HashMap::new();
    // Posed skinned models that share a pose with another share its mesh (`PoseGroup`). THREERT_POSE_SHARE=0 skins
    // each model alone (A/B).
    let mut pose_key_of: HashMap<u32, PoseKey> = HashMap::new();
    if instancing && std::env::var("THREERT_POSE_SHARE").map_or(true, |v| v != "0") {
        let mut count: HashMap<PoseKey, usize> = HashMap::new();
        for id in &order {
            let Kind::Model { uri, nodes, animation: Some(a), functions } = &w.objects[id].kind else { continue };
            if !w.shown(*id) || worlds[id].determinant() <= 0.0 {
                continue;
            }
            // (Rigid models whose nodes move are `RigidModel`s.)
            let glb = model_gltf(uri, assets)?;
            if !glb.animated() || (nodes.is_none() && glb.rigid()) {
                continue;
            }
            // (Copies with material functions share a pose only with the same functions: their own materials.)
            let file = if functions.is_empty() { uri.clone() } else { format!("{uri}\u{0}{functions:?}") };
            let key: PoseKey = (file, nodes.clone(), a.clip.clone(), a.time.to_bits(), a.r#loop);
            *count.entry(key.clone()).or_default() += 1;
            pose_key_of.insert(*id, key);
        }
        pose_key_of.retain(|_, k| count[k] >= 2);
    }
    let mut pose_group_of: HashMap<PoseKey, Option<u32>> = HashMap::new();
    // Instanced objects' shared meshes by (geometry, GPU material); their flattened instances' triangle ranges.
    let mut inst_mesh_of: HashMap<(u32, u32), u32> = HashMap::new();
    let mut tri_instances: Vec<(u32, u32, u32)> = vec![];
    // Instance colours anywhere: object entries of 4 vec4s, and the kernel's F_TINT.
    let tinted = w.instanced.iter().any(|(id, t)| t.colors.is_some() && w.shown(*id) && matches!(w.objects.get(id).map(|o| &o.kind), Some(Kind::Instanced { .. })));
    let stride = object_stride(tinted);
    for id in &order {
        let n = &w.objects[id];
        let m = worlds[id];
        let first = tris.len() as u32;
        let shown = w.shown(*id);
        let flags = if n.cast_shadow { 0 } else { TRI_NO_SHADOW };
        match &n.kind {
            Kind::Mesh { geometry, material, own_blas, materials: mesh_mats } if shown && instancing && mesh_mats.len() <= 1 && m.determinant() > 0.0 && (n.driven || (*own_blas && !w.movable(*id))) => {
                // Its own BLAS (scene code's `dynamicGeometry`, or a mesh a rigid body drives: its moves are the
                // instance's transform, `InstanceRef::moves`): placed like a model instance, its geometry's triangles
                // in model space in the pool, shared by the objects of the same geometry and material. Glass and
                // function materials are flattened (as a model's would be), so they are never instanced. A material
                // that only emits is: each instance has its emitters in the light list (`InstMesh::emitters`).
                let g = w.geometries.get(geometry).ok_or_else(|| anyhow!("object {}: unknown geometry {geometry}", n.name))?;
                let mat = *retained.materials.get(material).ok_or_else(|| anyhow!("object {}: unknown material {material}", n.name))?;
                let class = mesh_class(&materials[mat as usize]);
                let vc = colored(g, &mut std::iter::once(material));
                if class < 2 {
                    let mesh = match retained.own_mesh.get(&(*geometry, mat)) {
                        Some(&k) => Some(k),
                        None => {
                            let (t, a) = own_mesh_tris(g, mat);
                            (!t.is_empty()).then(|| {
                                let mut im = own_inst_mesh(&t, pool_tris.len() as u32, class);
                                if emits_only(&materials[mat as usize]) {
                                    im.emitters = t.len() as u32;
                                }
                                meshes.push(im);
                                put_colors(&mut pool_vcolors, pool_tris.len(), vc.then(|| tri_colors(g, false, None)));
                                pool_tris.extend(t);
                                pool_attrs.extend(a);
                                let k = meshes.len() as u32 - 1;
                                retained.own_mesh.insert((*geometry, mat), k);
                                k
                            })
                        }
                    };
                    if let Some(mesh) = mesh {
                        let (lo, hi) = meshes[mesh as usize].placed_bounds(m);
                        let pivot = m.transform_point3(Vec3::ZERO);
                        let size = hi - lo;
                        let oi = (objects.len() / stride) as u32;
                        objects.extend_from_slice(&object_row(pivot, n.power, size, n.custom, [1.0; 3])[..stride]);
                        *retained.proxy(*id) = Proxy { object: Some(oi), card: None, draw: Draw::Instance(InstanceRef { instance: instances.len() as u32, mesh: MeshKind::Own, moves: n.driven }) };
                        instances.push(Instance { mesh, world: m, object: oi, cast_shadow: n.cast_shadow, name: n.name.clone(), sub: None, hidden: false, first_emitter: 0 });
                    }
                    continue;
                }
                put_colors(&mut vcolors, tris.len(), vc.then(|| tri_colors(g, false, None)));
                // (A driven mesh that cannot be an instance (glass, a material function): dynamic triangles,
                // re-transformed in place as any movable mesh's.)
                append_arrays(g, m, mat, if n.driven { flags | TRI_DYNAMIC } else { flags }, None, &mut tris, &mut tri_flags, &mut attrs);
                if n.driven {
                    retained.proxy(*id).draw = Draw::Dynamic(DynamicModel { first, mats: attrs[first as usize..].iter().map(|a| a.uv[3].to_bits()).collect(), ..Default::default() });
                }
            }
            Kind::Instanced { geometry, procedural, materials: mats, capacity } if shown => {
                // Copies of one geometry: one shared mesh (one BLAS), an instance and an object entry per copy, the
                // copies' records and entries contiguous (live/edits.rs `update_instanced` rewrites them in place).
                // Glass, emissive and function materials and mirrored copies are flattened instead, each copy its
                // own triangles, as `own_blas` meshes are; changing their instances rebuilds. 北冥：建场景的人自己写镜像位时
                // （`World::mirror_flag_by_caller`，场景包读入器），镜像的副本也共用网格，内核按镜像位取反几何法线（STRUCTURES 第 56 条）
                let empty = world::InstanceTable::default();
                let t = w.instanced.get(id).unwrap_or(&empty);
                let placed: Vec<(Mat4, bool)> = (0..*capacity as usize).map(|i| instance_world(m, t, i)).collect();
                let entry = |i: usize, wm: Mat4, size: Vec3| object_row(wm.transform_point3(Vec3::ZERO), n.power, size, t.custom(i, n.custom), t.color(i));
                if *procedural {
                    let object = (objects.len() / stride) as u32;
                    if let Some(p) = proc_object(w, *id, m, object, &retained.materials, assets)? {
                        retained.proxy(*id).draw = Draw::Instanced(InstancedPlace { first: procs.len() as u32, capacity: *capacity, object, mesh: None, drawn: t.count });
                        for (i, &(wm, hidden)) in placed.iter().enumerate() {
                            let q = ProcObject { world: wm, object: object + i as u32, sub: Some(i as u32), hidden, ..p.clone() };
                            objects.extend_from_slice(&q.entry(n.power, t.custom(i, n.custom), t.color(i))[..stride]);
                            procs.push(q);
                        }
                    }
                    continue;
                }
                let g = w.geometries.get(geometry).ok_or_else(|| anyhow!("object {}: unknown geometry {geometry}", n.name))?;
                let material = mats.first().ok_or_else(|| anyhow!("object {}: an instanced mesh needs a material", n.name))?;
                let mat = *retained.materials.get(material).ok_or_else(|| anyhow!("object {}: unknown material {material}", n.name))?;
                let class = material_class_with(&materials[mat as usize], w.keep_emissive_instanced);
                let vc = colored(g, &mut std::iter::once(material));
                let mirrored = !w.mirror_flag_by_caller && placed.iter().any(|(wm, hidden)| !hidden && wm.determinant() < 0.0);
                if instancing && class < 2 && !mirrored {
                    let mesh = match inst_mesh_of.get(&(*geometry, mat)) {
                        Some(&k) => Some(k),
                        None => {
                            let (tr, a) = own_mesh_tris(g, mat);
                            (!tr.is_empty()).then(|| {
                                meshes.push(InstMesh { deforms: w.deforming_geometry.contains(geometry), ..own_inst_mesh(&tr, pool_tris.len() as u32, class) });
                                put_colors(&mut pool_vcolors, pool_tris.len(), vc.then(|| tri_colors(g, false, None)));
                                pool_tris.extend(tr);
                                pool_attrs.extend(a);
                                let k = meshes.len() as u32 - 1;
                                inst_mesh_of.insert((*geometry, mat), k);
                                k
                            })
                        }
                    };
                    if let Some(mesh) = mesh {
                        let object = (objects.len() / stride) as u32;
                        retained.proxy(*id).draw = Draw::Instanced(InstancedPlace { first: instances.len() as u32, capacity: *capacity, object, mesh: Some(mesh), drawn: t.count });
                        for (i, &(wm, hidden)) in placed.iter().enumerate() {
                            let (lo, hi) = meshes[mesh as usize].placed_bounds(wm);
                            objects.extend_from_slice(&entry(i, wm, Vec3::from(hi - lo))[..stride]);
                            instances.push(Instance { mesh, world: wm, object: object + i as u32, cast_shadow: n.cast_shadow, name: n.name.clone(), sub: Some(i as u32), hidden, first_emitter: 0 });
                        }
                    }
                    continue;
                }
                // Flattened: nothing kept to change it by (`Draw::Fixed`; an entry a copy, as the instances have).
                retained.proxy(*id);
                for (i, &(wm, hidden)) in placed.iter().enumerate() {
                    if hidden {
                        continue;
                    }
                    let start = tris.len();
                    put_colors(&mut vcolors, start, vc.then(|| tri_colors(g, wm.determinant() < 0.0, None)));
                    append_arrays(g, wm, mat, flags, None, &mut tris, &mut tri_flags, &mut attrs);
                    let (mut lo, mut hi) = (Vec3A::splat(f32::MAX), Vec3A::splat(f32::MIN));
                    for v in tris[start..].iter().flatten() {
                        lo = lo.min(*v);
                        hi = hi.max(*v);
                    }
                    let oi = (objects.len() / stride) as u32;
                    objects.extend_from_slice(&entry(i, wm, Vec3::from((hi - lo).max(Vec3A::ZERO)))[..stride]);
                    for a in &mut attrs[start..] {
                        a.x[1] = f32::from_bits(oi);
                    }
                    tri_nodes.push((n.name.clone(), start as u32, tris.len() as u32));
                    tri_instances.push((start as u32, tris.len() as u32, i as u32));
                }
            }
            Kind::Mesh { geometry, material, materials: mesh_mats, .. } if shown => {
                let g = w.geometries.get(geometry).ok_or_else(|| anyhow!("object {}: unknown geometry {geometry}", n.name))?;
                let mat = *retained.materials.get(material).ok_or_else(|| anyhow!("object {}: unknown material {material}", n.name))?;
                // Several materials: each geometry group's triangles with its own (three.js's material array).
                let gpu_mats = mesh_mats.iter().map(|k| retained.materials.get(k).copied().ok_or_else(|| anyhow!("object {}: unknown material {k}", n.name))).collect::<Result<Vec<u32>>>()?;
                let per_tri = group_materials(g, &gpu_mats);
                let movable = w.movable(*id);
                // Coloured where the triangle's own material asks (each group's; without groups, the mesh's).
                let wants = |k: &u32| w.materials.get(k).is_some_and(|m| m.vertex_colors);
                let vc_tri = group_materials(g, &mesh_mats.iter().map(|k| u32::from(wants(k))).collect::<Vec<_>>());
                let vc = !g.colors.is_empty() && match &vc_tri { Some(v) => v.iter().any(|f| *f == Some(1)), None => wants(material) };
                put_colors(&mut vcolors, tris.len(), vc.then(|| tri_colors(g, m.determinant() < 0.0, vc_tri.as_deref())));
                append_arrays(g, m, mat, if movable { flags | TRI_DYNAMIC } else { flags }, per_tri.as_deref(), &mut tris, &mut tri_flags, &mut attrs);
                if movable {
                    retained.proxy(*id).draw = Draw::Dynamic(DynamicModel { first, mats: attrs[first as usize..].iter().map(|a| a.uv[3].to_bits()).collect(), ..Default::default() });
                }
            }
            Kind::Model { uri, nodes, animation, functions } if shown => {
                let glb = model_gltf(uri, assets)?;
                let (doc, _, images) = &glb.gltf;
                // (A model with material functions has its own copies of the file's materials.)
                let key = if functions.is_empty() { uri.clone() } else { format!("{uri}\u{0}{functions:?}") };
                // (Its meshes too: placements share a mesh only with the same functions.)
                let mesh_key = (key.clone(), nodes.clone());
                // (material index, instancing class: 0 opaque, 1 cutout, 2 flattened per placement: glass (shadow rays
                // pass), emissive (emitter sampling), material function)
                // A material of the file: its index, its class in a mesh (`mesh_class`), whether it only emits.
                let mut resolve = |gm: Option<gltf::Material>| -> Result<(u32, u32, bool)> {
                    let idx = gm.as_ref().and_then(|g| g.index()).unwrap_or(usize::MAX);
                    let i = match asset_materials.get(&(key.clone(), idx)) {
                        Some(i) => *i,
                        None => {
                            let name = gm.as_ref().and_then(|g| g.name()).unwrap_or_default().to_string();
                            let mut gpu = gltf_material(gm, images, uri, &mut texcache, &model_images)?;
                            // The first function whose prefix the material's name starts with, on the glTF shading.
                            if let Some(f) = functions.iter().find(|f| name.starts_with(f.prefix.as_str())) {
                                let mut tex = |tid: u32, srgb_default: bool| -> Result<i32> {
                                    let t = w.textures.get(&tid).ok_or_else(|| anyhow!("unknown texture {tid}"))?;
                                    let (tkey, img) = match decoded.get(&tid) {
                                        Some(d) => d.clone(),
                                        None => texture_image(t, assets)?,
                                    };
                                    texcache.add((tkey, t.srgb && srgb_default), t.wrap, || Ok(img))
                                };
                                apply_shader(&mut gpu, &f.shader, &retained.shaders, &mut tex).with_context(|| format!("{uri}: material {name}"))?;
                            }
                            let i = materials.len() as u32;
                            materials.push(gpu);
                            asset_materials.insert((key.clone(), idx), i);
                            i
                        }
                    };
                    Ok((i, mesh_class(&materials[i as usize]), emits_only(&materials[i as usize])))
                };
                // A posed model's triangles are dynamic (re-skinned in place). A movable one is an instance whose
                // transform moves (hardware RT), unless it has triangles flattened per placement: then they are dynamic
                // too (re-transformed in place).
                let posed = animation.is_some() && glb.animated();
                let movable = w.movable(*id);
                let dynamic = posed || movable;
                let flags = if dynamic { flags | TRI_DYNAMIC } else { flags };
                // Posed rigid model: static nodes as triangles, moving nodes as instances (`RigidModel`); a movable one
                // too (each update re-places its instances from the object's transform).
                if instancing && posed && nodes.is_none() && glb.rigid() {
                    // `posed` 就是 `animation.is_some()`；取不到说明上面哪个条件变了，按错处理，不当它没动画。
                    let Some(a) = animation.as_ref() else {
                        return Err(anyhow!("object {}: a posed model without an animation clip", n.name));
                    };
                    let moving = glb.moving_nodes(&a.clip)?;
                    let globals = glb.node_globals(Some(a))?;
                    let static_tris = glb.node_triangles(m, Some(a), &|ni| !moving[ni], false, &|_| false)?;
                    let base_flags = if n.cast_shadow { 0 } else { TRI_NO_SHADOW };
                    for (_, t) in &static_tris {
                        let mat = resolve(t.material.and_then(|i| doc.materials().nth(i)))?.0;
                        push_tri(&mut tris, &mut tri_flags, &mut attrs, t.p, t.n, t.uv, t.tangent, mat, base_flags);
                    }
                    let mirrored = |ni: usize| (m * globals[ni]).determinant() < 0.0;
                    let local = glb.node_triangles(Mat4::IDENTITY, None, &|ni| moving[ni], true, &mirrored)?;
                    // Group by node (the order within a node is the file's).
                    let mut by_node: Vec<(usize, Vec<usize>)> = vec![];
                    for (k, (ni, _)) in local.iter().enumerate() {
                        match by_node.last_mut() {
                            Some((last, list)) if *last == *ni => list.push(k),
                            _ => by_node.push((*ni, vec![k])),
                        }
                    }
                    let oi = (objects.len() / stride) as u32;
                    let (mut olo, mut ohi) = (Vec3A::splat(f32::MAX), Vec3A::splat(f32::MIN));
                    for t in &tris[first as usize..] {
                        for v in t {
                            olo = olo.min(*v);
                            ohi = ohi.max(*v);
                        }
                    }
                    let mut rigid = RigidModel::default();
                    let rest_first = tris.len() as u32;
                    for (ni, list) in &by_node {
                        let w_n = m * globals[*ni];
                        let mut classed: [Vec<(usize, u32)>; 3] = Default::default();
                        let mut emitting: std::collections::HashSet<u32> = Default::default();
                        for &k in list {
                            let (mat, class, emits) = resolve(local[k].1.material.and_then(|i| doc.materials().nth(i)))?;
                            classed[class as usize].push((k, mat));
                            if emits {
                                emitting.insert(mat);
                            }
                        }
                        flatten_coincident(&mut classed, &emitting, &|k| local[k].1.p);
                        let emitters = pool_emitters(&classed, &emitting);
                        if classed[0].len() + classed[1].len() > 0 {
                            let first_pool = pool_tris.len() as u32;
                            let (mut lo, mut hi) = (Vec3A::splat(f32::MAX), Vec3A::splat(f32::MIN));
                            for list in &classed[..2] {
                                for &(k, mat) in list {
                                    let t = &local[k].1;
                                    for v in t.p {
                                        lo = lo.min(v.into());
                                        hi = hi.max(v.into());
                                    }
                                    pool_tris.push([t.p[0].into(), t.p[1].into(), t.p[2].into()]);
                                    pool_attrs.push(tri_attr(t.p, t.n, t.uv, t.tangent, mat));
                                }
                            }
                            for c in 0..8 {
                                let p = Vec3A::new(if c & 1 == 0 { lo.x } else { hi.x }, if c & 2 == 0 { lo.y } else { hi.y }, if c & 4 == 0 { lo.z } else { hi.z });
                                let q = w_n.transform_point3a(p);
                                olo = olo.min(q);
                                ohi = ohi.max(q);
                            }
                            let count = (classed[0].len() + classed[1].len()) as u32;
                            meshes.push(InstMesh { first: first_pool, count, opaque: classed[0].len() as u32, rest_first: 0, rest_count: 0, lo, hi, deforms: false, emitters });
                            rigid.instances.push((*ni, instances.len() as u32));
                            instances.push(Instance { mesh: meshes.len() as u32 - 1, world: w_n, object: oi, cast_shadow: n.cast_shadow, name: n.name.clone(), sub: None, hidden: false, first_emitter: 0 });
                        }
                        let nm = Mat3::from_mat4(w_n).inverse().transpose();
                        for &(k, mat) in &classed[2] {
                            let t = &local[k].1;
                            let p = t.p.map(|v| w_n.transform_point3(v));
                            let nn = t.n.map(|v| (nm * v).normalize_or_zero());
                            let tg = t.tangent.map(|(v, s)| crate::skin::world_tangent(w_n, [v.x, v.y, v.z, s]));
                            push_tri(&mut tris, &mut tri_flags, &mut attrs, p, nn, t.uv, tg, mat, base_flags | TRI_DYNAMIC);
                            rigid.rest.mats.push(mat);
                            rigid.rest_local.push((*ni, t.p, t.n, t.uv, t.tangent));
                        }
                    }
                    for t in &tris[rest_first as usize..] {
                        for v in t {
                            olo = olo.min(*v);
                            ohi = ohi.max(*v);
                        }
                    }
                    let pivot = m.transform_point3(Vec3::ZERO);
                    let size = ohi - olo;
                    objects.extend_from_slice(&object_row(pivot, n.power, size, n.custom, [1.0; 3])[..stride]);
                    for a in &mut attrs[first as usize..] {
                        a.x[1] = f32::from_bits(oi);
                    }
                    rigid.rest.first = rest_first;
                    rigid.rest.object = oi;
                    if tris.len() as u32 > first {
                        tri_nodes.push((n.name.clone(), first, tris.len() as u32));
                    }
                    if std::env::var("THREERT_INSTANCING").is_ok_and(|v| v == "log") {
                        eprintln!("rigid: {uri}: {} static triangles, {} moving nodes as instances, {} flattened moving triangles", static_tris.len(), rigid.instances.len(), rigid.rest.mats.len());
                    }
                    *retained.proxy(*id) = Proxy { object: Some(oi), card: None, draw: Draw::Rigid(rigid) };
                    continue;
                }
                // A model in a shared pose: an instance of the pose's mesh (`PoseGroup`), made by the group's first.
                if let Some(key) = pose_key_of.get(id) {
                    let group = match pose_group_of.get(key) {
                        Some(g) => *g,
                        None => {
                            let Some(a) = animation.as_ref() else {
                                return Err(anyhow!("object {}: a shared pose without an animation clip", n.name));
                            };
                            let local = glb.triangles(Mat4::IDENTITY, nodes.as_deref(), Some(a))?;
                            let mut classed: [Vec<(usize, u32)>; 3] = Default::default();
                            for (k, t) in local.iter().enumerate() {
                                // (A mesh that deforms does not keep its emitters: the light list does not follow a
                                // pose yet.)
                                let (mat, class, emits) = resolve(t.material.and_then(|i| doc.materials().nth(i)))?;
                                classed[if emits { 2 } else { class as usize }].push((k, mat));
                            }
                            // Triangles flattened per placement (glass, emissive, functions): each model skinned alone.
                            let g = (classed[2].is_empty() && !local.is_empty()).then(|| {
                                let first = pool_tris.len() as u32;
                                let (mut lo, mut hi) = (Vec3A::splat(f32::MAX), Vec3A::splat(f32::MIN));
                                let mut tri_order = Vec::with_capacity(local.len());
                                for list in &classed[..2] {
                                    for &(k, mat) in list {
                                        let t = &local[k];
                                        for v in t.p {
                                            lo = lo.min(v.into());
                                            hi = hi.max(v.into());
                                        }
                                        pool_tris.push([t.p[0].into(), t.p[1].into(), t.p[2].into()]);
                                        pool_attrs.push(tri_attr(t.p, t.n, t.uv, t.tangent, mat));
                                        tri_order.push((k as u32, mat));
                                    }
                                }
                                // Other poses reach further (a stride, a swing): object bounds a quarter wider each way.
                                let pad = (hi - lo) * 0.25;
                                meshes.push(InstMesh { first, count: tri_order.len() as u32, opaque: classed[0].len() as u32, rest_first: 0, rest_count: 0, lo: lo - pad, hi: hi + pad, deforms: true, emitters: 0 });
                                retained.pose_groups.push(PoseGroup { mesh: meshes.len() as u32 - 1, uri: uri.clone(), nodes: nodes.clone(), animation: a.clone(), order: tri_order, members: vec![] });
                                retained.pose_groups.len() as u32 - 1
                            });
                            pose_group_of.insert(key.clone(), g);
                            g
                        }
                    };
                    if let Some(g) = group {
                        let mesh = retained.pose_groups[g as usize].mesh;
                        let (lo, hi) = meshes[mesh as usize].placed_bounds(m);
                        let pivot = m.transform_point3(Vec3::ZERO);
                        let size = hi - lo;
                        let oi = (objects.len() / stride) as u32;
                        objects.extend_from_slice(&object_row(pivot, n.power, size, n.custom, [1.0; 3])[..stride]);
                        let i = instances.len() as u32;
                        instances.push(Instance { mesh, world: m, object: oi, cast_shadow: n.cast_shadow, name: n.name.clone(), sub: None, hidden: false, first_emitter: 0 });
                        *retained.proxy(*id) = Proxy { object: Some(oi), card: None, draw: Draw::Instance(InstanceRef { instance: i, mesh: MeshKind::Pose(g), moves: true }) };
                        retained.pose_groups[g as usize].members.push((*id, i));
                        continue;
                    }
                }
                if instancing && !posed && m.determinant() > 0.0 {
                    let key = mesh_key.clone();
                    let mesh = match mesh_of.get(&key) {
                        Some(k) => *k,
                        None => {
                            // Model-space triangles by class: opaque and cutout ones go to the pool (one BLAS, opaque
                            // geometry then cutout geometry), those that only emit among them (each instance has its
                            // emitters in the light list: `InstMesh::emitters`); glass and function triangles are
                            // flattened per placement (shadow-ray pass-through, a function's world-space inputs).
                            let local = glb.triangles(Mat4::IDENTITY, nodes.as_deref(), None)?;
                            let mut classed: [Vec<(usize, u32)>; 3] = Default::default();
                            let mut emitting: std::collections::HashSet<u32> = Default::default();
                            for (k, t) in local.iter().enumerate() {
                                let (mat, class, emits) = resolve(t.material.and_then(|i| doc.materials().nth(i)))?;
                                classed[class as usize].push((k, mat));
                                if emits {
                                    emitting.insert(mat);
                                }
                            }
                            flatten_coincident(&mut classed, &emitting, &|k| local[k].p);
                            let k = (classed[0].len() + classed[1].len() > 0).then(|| {
                                let (first, rest_first) = (pool_tris.len() as u32, rest_tris.len() as u32);
                                let (mut lo, mut hi) = (Vec3A::splat(f32::MAX), Vec3A::splat(f32::MIN));
                                for t in &local {
                                    for v in t.p {
                                        lo = lo.min(v.into());
                                        hi = hi.max(v.into());
                                    }
                                }
                                for (class, list) in classed.iter().enumerate() {
                                    let (pt, pa) = if class < 2 { (&mut pool_tris, &mut pool_attrs) } else { (&mut rest_tris, &mut rest_attrs) };
                                    for &(k, mat) in list {
                                        let t = &local[k];
                                        pt.push([t.p[0].into(), t.p[1].into(), t.p[2].into()]);
                                        pa.push(tri_attr(t.p, t.n, t.uv, t.tangent, mat));
                                    }
                                }
                                let count = (classed[0].len() + classed[1].len()) as u32;
                                let emitters = pool_emitters(&classed, &emitting);
                                meshes.push(InstMesh { first, count, opaque: classed[0].len() as u32, rest_first, rest_count: classed[2].len() as u32, lo, hi, deforms: false, emitters });
                                meshes.len() as u32 - 1
                            });
                            if std::env::var("THREERT_INSTANCING").is_ok_and(|v| v == "log") {
                                eprintln!("instancing: {uri} {nodes:?}: {} opaque, {} cutout instanced; {} flattened per placement", classed[0].len(), classed[1].len(), classed[2].len());
                            }
                            // (What an edit can place another instance of: a mesh whole in the pool. One with emitters is
                            // not: an edit does not make a model's instance its emitters yet.)
                            if let Some(k) = k.filter(|&k| meshes[k as usize].rest_count == 0 && meshes[k as usize].emitters == 0) {
                                retained.model_mesh.insert(key.clone(), k);
                            }
                            mesh_of.insert(key, k);
                            k
                        }
                    };
                    if let Some(mesh) = mesh.filter(|&k| !movable || meshes[k as usize].rest_count == 0) {
                        // Object entry from the placed mesh bounds (the box of the transformed model-space box).
                        let im = meshes[mesh as usize];
                        let (lo, hi) = im.placed_bounds(m);
                        let pivot = m.transform_point3(Vec3::ZERO);
                        let size = hi - lo;
                        let oi = (objects.len() / stride) as u32;
                        objects.extend_from_slice(&object_row(pivot, n.power, size, n.custom, [1.0; 3])[..stride]);
                        retained.proxy(*id).object = Some(oi);
                        let inst = Instance { mesh, world: m, object: oi, cast_shadow: n.cast_shadow, name: n.name.clone(), sub: None, hidden: false, first_emitter: 0 };
                        // Its glass / function triangles as ordinary world-space ones (same object).
                        for k in im.rest_first..im.rest_first + im.rest_count {
                            tris.push(inst.tri(&rest_tris[k as usize]));
                            tri_flags.push(flags);
                            attrs.push(instance_attr(&rest_attrs[k as usize], m, oi));
                        }
                        if tris.len() as u32 > first {
                            tri_nodes.push((n.name.clone(), first, tris.len() as u32));
                        }
                        // (A model that does not move keeps no instance of its own here: `Draw::Fixed`.)
                        if movable {
                            retained.proxy(*id).draw = Draw::Instance(InstanceRef { instance: instances.len() as u32, mesh: MeshKind::Model, moves: true });
                        }
                        instances.push(inst);
                        continue;
                    }
                }
                let mut mats = vec![];
                for t in glb.triangles(m, nodes.as_deref(), animation.as_ref())? {
                    let mat = resolve(t.material.and_then(|i| doc.materials().nth(i)))?.0;
                    push_tri(&mut tris, &mut tri_flags, &mut attrs, t.p, t.n, t.uv, t.tangent, mat, flags);
                    mats.push(mat);
                }
                if dynamic {
                    retained.proxy(*id).draw = Draw::Dynamic(DynamicModel { first, mats, ..Default::default() });
                }
            }
            Kind::Light(l) => match (l, gpu_light_shown(l, m, n.power, shown)) {
                (_, Some(gl)) => {
                    lights.push(gl);
                    retained.light_nodes.push(*id);
                }
                (Light::Rect { color, intensity, width, height, .. }, None) if shown => {
                    // Visible one-sided emissive quad (importance sampled as an emitter).
                    let mat = materials.len() as u32;
                    materials.push(card_material(*color, *intensity));
                    retained.proxy(*id).card = Some(mat);
                    let movable = w.movable(*id);
                    for (v, dir) in card_tris(m, *width, *height) {
                        push_tri(&mut tris, &mut tri_flags, &mut attrs, v, [dir; 3], [Vec2::ZERO; 3], None, mat, if movable { TRI_NO_SHADOW | TRI_DYNAMIC } else { TRI_NO_SHADOW });
                    }
                    if movable {
                        retained.proxy(*id).draw = Draw::Dynamic(DynamicModel { first, mats: vec![mat; 2], ..Default::default() });
                    }
                }
                _ => {}
            },
            // (Hidden by its own `visible`: built while the kernel has room after the volumes shown, with no shape,
            // so that showing it is in place: gpu.rs `set_medium_hidden`.)
            Kind::Volume { function, params, shape, majorant, g, homogeneous, animated, grid } if shown || (w.hidden_built(*id) && media.len() + media_to_show < MAX_MEDIA) => {
                if shown {
                    media_to_show -= 1;
                }
                let func = volume_fns.iter().position(|(k, _, _)| k == function).ok_or_else(|| anyhow!("object {}: unknown volume function {function}", n.name))? as u32;
                let mut p = [0.0f32; 32];
                for (k, v) in params.iter().take(32).enumerate() {
                    p[k] = *v;
                }
                // Its density grid: where it lies in the atlas and its cells, as bits in b.zw (pathtrace.wgsl `vgrid`).
                let mut at = [0.0f32; 2];
                if let Some(gid) = grid {
                    let dg = w.grids.get(gid).ok_or_else(|| anyhow!("object {}: unknown density grid {gid}", n.name))?;
                    if *shape != 0 {
                        return Err(anyhow!("object {}: a density grid needs a box volume", n.name));
                    }
                    let k = match grids.iter().position(|b| b.id == *gid) {
                        Some(k) => k,
                        None => {
                            // (A grid with a program: this build has no grid simulation pass; refused, not drawn as it was given.)
                            if let Some((name, _)) = &dg.program {
                                return Err(anyhow!("object {}: grid program {name} is not supported (the offline core has no grid simulation)", n.name));
                            }
                            let z0 = grids.iter().map(|b| b.dims[2]).sum::<u32>();
                            let cells = grids.iter().chain([&GridBuild { id: 0, dims: dg.dims, z0, data: None }]).map(|b| b.dims.iter().map(|&d| d as u64).product::<u64>()).sum::<u64>();
                            // (The atlas is as wide and high as the widest and highest grid: its texels count too.)
                            // 链尾带着这张网格自己的尺寸，非空：fold 取最大值与 `max()` 的结果一致而不 panic。
                            let atlas = grids.iter().map(|b| b.dims[0]).chain([dg.dims[0]]).fold(0, u32::max) as u64 * grids.iter().map(|b| b.dims[1]).chain([dg.dims[1]]).fold(0, u32::max) as u64 * (z0 + dg.dims[2]) as u64;
                            if cells > world::GRID_MAX_SCENE_CELLS || atlas > 2 * world::GRID_MAX_SCENE_CELLS || z0 + dg.dims[2] > world::GRID_MAX_LAYERS {
                                return Err(anyhow!("object {}: the scene's density grids exceed {} cells or {} layers along z together (or differ too much in width and height)", n.name, world::GRID_MAX_SCENE_CELLS, world::GRID_MAX_LAYERS));
                            }
                            grids.push(GridBuild { id: *gid, dims: dg.dims, z0, data: dg.data.clone() });
                            grids.len() - 1
                        }
                    };
                    let b = &grids[k];
                    at = [f32::from_bits(b.z0), f32::from_bits(b.dims[0] | b.dims[1] << 10 | b.dims[2] << 20)];
                }
                if media.len() >= MAX_MEDIA {
                    return Err(anyhow!("object {}: more than {MAX_MEDIA} volumes shown at once (the kernel takes {MAX_MEDIA}; the rest would not be drawn)", n.name));
                }
                media.push(MediumGpu { w: medium_rows(m), a: [func, if shown { *shape } else { MEDIUM_HIDDEN }, *homogeneous as u32, *animated as u32], b: [majorant.max(0.0), g.clamp(-0.99, 0.99), at[0], at[1]], c: n.custom, p });
                media_nodes.push(*id);
            }
            Kind::Procedural { .. } if shown => {
                if let Some(p) = proc_object(w, *id, m, (objects.len() / stride) as u32, &retained.materials, assets)? {
                    objects.extend_from_slice(&p.object_entry(n)[..stride]);
                    *retained.proxy(*id) = Proxy { object: Some(p.object), card: None, draw: Draw::Procedural(procs.len() as u32) };
                    procs.push(p);
                }
            }
            Kind::Camera(c) if st.camera == Some(*id) => camera = Some(camera_data(m, c)),
            _ => {}
        }
        if tris.len() as u32 > first && !matches!(n.kind, Kind::Instanced { .. }) {
            // Object pivot + world bounds (UE ObjectPositionWS / ObjectBounds) for material functions, and the object's
            // power (scales everything it emits).
            let (mut lo, mut hi) = (Vec3A::splat(f32::MAX), Vec3A::splat(f32::MIN));
            for t in &tris[first as usize..] {
                for v in t {
                    lo = lo.min(*v);
                    hi = hi.max(*v);
                }
            }
            let pivot = m.transform_point3(Vec3::ZERO);
            let size = hi - lo;
            let oi = (objects.len() / stride) as u32;
            objects.extend_from_slice(&object_row(pivot, n.power, size, n.custom, [1.0; 3])[..stride]);
            for a in &mut attrs[first as usize..] {
                a.x[1] = f32::from_bits(oi);
            }
            let proxy = retained.proxy(*id);
            proxy.object = Some(oi);
            if let Draw::Dynamic(d) = &mut proxy.draw {
                d.object = oi;
            }
            tri_nodes.push((n.name.clone(), first, tris.len() as u32));
        }
    }

    let (sky, sun) = sky_data(w, assets, &|id| worlds.get(&id).copied().unwrap_or(Mat4::IDENTITY))?;
    retained.sun = sun;

    let mut stats = HashMap::new();
    stats.insert("load_ms", t0.elapsed().as_secs_f64() * 1000.0);
    let instanced: u64 = instances.iter().map(|i| meshes[i.mesh as usize].count as u64).sum();
    stats.insert("triangles", (tris.len() as u64 + instanced) as f64);
    stats.insert("instances", instances.len() as f64);
    stats.insert("instanced_triangles", instanced as f64);
    // Deforming meshes (shared poses) first in the pool: the previous frame's vertices (`prev_verts`, motion vectors)
    // cover the dynamic tail and, right after it, them.
    if meshes.iter().any(|m| m.deforms) {
        let (mut pt, mut pa) = (Vec::with_capacity(pool_tris.len()), Vec::with_capacity(pool_attrs.len()));
        let mut pv = vec![];
        for deforms in [true, false] {
            for m in meshes.iter_mut().filter(|m| m.deforms == deforms) {
                let r = m.first as usize..(m.first + m.count) as usize;
                if !pool_vcolors.is_empty() {
                    put_colors(&mut pv, pt.len(), Some(r.clone().map(|k| pool_vcolors.get(k).copied().unwrap_or(WHITE)).collect()));
                }
                m.first = pt.len() as u32;
                pt.extend_from_slice(&pool_tris[r.clone()]);
                pa.extend_from_slice(&pool_attrs[r]);
            }
        }
        (pool_tris, pool_attrs) = (pt, pa);
        if !pool_vcolors.is_empty() {
            pool_vcolors = pv;
        }
    }
    stats.insert("unique_triangles", (tris.len() + pool_tris.len()) as f64);
    // Cutout materials: their triangles take the any-hit path in traversal. Glass casts no shadow of its own: what a
    // shadow ray keeps past it is the kernel's (`glass_tr`; in full with `A_GLASS_SHADOWS`).
    for (f, a) in tri_flags.iter_mut().zip(&attrs) {
        let m = &materials[a.uv[3].to_bits() as usize];
        if m.uv2[3] > 0.0 {
            *f |= TRI_MASKED;
        }
        if m.layer[0] > 0.0 {
            *f |= TRI_NO_SHADOW;
        }
    }
    for d in retained.dynamics_mut() {
        d.flags = tri_flags[d.first as usize..d.first as usize + d.mats.len()].to_vec();
    }
    Ok(Scene {
        name: st.name.clone(),
        emitter_slot: false,
        sample_emission: true,
        objects,
        shaders,
        time: st.time,
        width: st.width,
        height: st.height,
        tris,
        vcolors,
        pool_vcolors,
        gpu_vcolors: vec![],
        tri_flags,
        attrs,
        materials,
        textures: texcache.textures,
        lights,
        camera: camera.ok_or_else(|| anyhow!("no camera (settings.camera must name a camera object)"))?,
        sky,
        environment: EnvSettings::of(w),
        preset,
        stats,
        tri_nodes,
        tri_instances,
        object_ext: vec![],
        patterns: vec![],
        graphs: vec![],
        closure_graphs: vec![],
        shadow_graphs: vec![],
        object_space: vec![],
        tinted,
        retained,
        media,
        media_nodes,
        volume_fns,
        grids,
        procs,
        geometry_fns,
        proc_layout: None,
        proc_records: vec![],
        pool_tris,
        pool_attrs,
        meshes,
        instances,
        gpu_instances: vec![],
        cycles_volumes: vec![],
        world_volume: VOLUME_NONE,
        world_lightgroup: 0,
        has_object_volumes: false,
        toon_materials: vec![],
    })
}

/// Camera of a camera descriptor with world matrix `m`.
pub fn camera_data(m: Mat4, c: &desc::Camera) -> CameraData {

    let fwd = m.transform_vector3(Vec3::NEG_Z).normalize();
    let up = m.transform_vector3(Vec3::Y).normalize();
    let right = fwd.cross(up).normalize();
    CameraData {
        position: m.transform_point3(Vec3::ZERO),
        forward: fwd,
        up: right.cross(fwd),
        right,
        tan_half_fov: (c.fov.to_radians() * 0.5).tan(),
        near: if c.near.is_finite() && c.near > 0.0 { c.near } else { 0.0 },
        exposure: c.exposure.clone(),
        dof: c.dof.clone(),
    }
}

/// `Params::aerial` for a sky: [density multiple, Rayleigh scale, Mie scale, 0] for an atmosphere with aerial perspective,
/// zeros otherwise (no F_AERIAL).
pub fn aerial_params(sky: &Sky) -> [f32; 4] {
    match sky {
        Sky::Atmosphere { aerial, rayleigh_scale, mie_scale, .. } if *aerial > 0.0 => [*aerial, *rayleigh_scale, *mie_scale, 0.0],
        _ => [0.0; 4],
    }
}

/// `converted`: the model images already in RGBA, by texture key (scene::build converts them up front, in parallel).
fn gltf_material(gm: Option<gltf::Material>, images: &[gltf::image::Data], key: &str, tc: &mut TexCache, converted: &HashMap<String, Arc<image::RgbaImage>>) -> Result<GpuMaterial> {
    let Some(gm) = gm else {
        return Ok(GpuMaterial { base_color: [1.0, 1.0, 1.0, 1.0], params: [0.0, 1.0, 0.5, 1.0], tex0: [-1; 4], tex1: [-1, -1, 0, 0], uv: [1.0, 1.0, 0.0, 0.0], ..Default::default() });
    };
    let mut tex = |t: Option<gltf::texture::Texture>, srgb: bool| -> Result<i32> {
        let Some(t) = t else { return Ok(-1) };
        let src = t.source().index();
        let k = format!("{key}#img{src}");
        let pre = converted.get(&k).cloned();
        tc.add((k, srgb), true, || pre.map_or_else(|| Ok(Arc::new(to_rgba(&images[src])?)), Ok))
    };
    let pbr = gm.pbr_metallic_roughness();
    let mr = tex(pbr.metallic_roughness_texture().map(|t| t.texture()), false)?;
    let strength = gm.emissive_strength().unwrap_or(1.0);
    let e = gm.emissive_factor();
    let clearcoat = |k: &str| gm.extension_value("KHR_materials_clearcoat").and_then(|c| c[k].as_f64()).unwrap_or(0.0).clamp(0.0, 1.0) as f32;
    Ok(GpuMaterial {
        base_color: pbr.base_color_factor(),
        emissive: [e[0] * strength, e[1] * strength, e[2] * strength, 0.0],
        params: [pbr.metallic_factor(), pbr.roughness_factor(), 0.5, gm.normal_texture().map(|n| n.scale()).unwrap_or(1.0)],
        tex0: [tex(pbr.base_color_texture().map(|t| t.texture()), true)?, tex(gm.normal_texture().map(|t| t.texture()), false)?, mr, mr],
        tex1: [tex(gm.emissive_texture().map(|t| t.texture()), true)?, tex(gm.occlusion_texture().map(|t| t.texture()), false)?, if gm.double_sided() { MAT_DOUBLE_SIDED } else { 0 }, 0],
        uv: [1.0, 1.0, gm.transmission().and_then(|t| t.transmission_texture()).map_or(Ok(-1), |t| tex(Some(t.texture()), false))? as f32 + 1.0, 0.0],
        // glTF MASK (and BLEND, approximated) -> alpha cutout
        uv2: [0.0, 0.0, 0.0, match gm.alpha_mode() { gltf::material::AlphaMode::Opaque => 0.0, gltf::material::AlphaMode::Mask => gm.alpha_cutoff().unwrap_or(0.5), gltf::material::AlphaMode::Blend => 0.5 }],
        // KHR_materials_transmission / _ior / _clearcoat factors (the transmission texture in uv.z; the clearcoat
        // textures are not read yet).
        layer: [
            gm.transmission().map_or(0.0, |t| t.transmission_factor()).clamp(0.0, 1.0),
            gm.ior().unwrap_or(1.5).max(1.0),
            clearcoat("clearcoatFactor"),
            clearcoat("clearcoatRoughnessFactor"),
        ],
        ..Default::default()
    })
}

fn to_rgba(img: &gltf::image::Data) -> Result<image::RgbaImage> {
    use gltf::image::Format;
    let (w, h) = (img.width, img.height);
    let px = &img.pixels;
    let rgba: Vec<u8> = match img.format {
        Format::R8G8B8A8 => px.clone(),
        Format::R8G8B8 => px.chunks(3).flat_map(|c| [c[0], c[1], c[2], 255]).collect(),
        // Two channels decode from grey + alpha PNGs (glTF labels, cutouts).
        Format::R8G8 => px.chunks(2).flat_map(|c| [c[0], c[0], c[0], c[1]]).collect(),
        Format::R8 => px.iter().flat_map(|&c| [c, c, c, 255]).collect(),
        f => return Err(anyhow!("unsupported image format {f:?}")),
    };
    image::RgbaImage::from_raw(w, h, rgba).ok_or_else(|| anyhow!("bad image"))
}

/// Triangles of scene-code geometry (three.js conventions: UV v up, flipped to the renderer's v down) under `world`.
/// A visible rect light's one-sided emissive quad (two triangles, winding so the geometric normal faces the light's
/// direction), slightly in front of the light.
fn card_tris(m: Mat4, width: f32, height: f32) -> [([Vec3; 3], Vec3); 2] {
    let pos = m.transform_point3(Vec3::ZERO);
    let dir = m.transform_vector3(Vec3::NEG_Z).normalize();
    let ux = m.transform_vector3(Vec3::X).normalize() * (width * 0.5);
    let uy = m.transform_vector3(Vec3::Y).normalize() * (height * 0.5);
    let c = pos + dir * 0.001;
    let p = [c - ux - uy, c + ux - uy, c + ux + uy, c - ux + uy];
    [([p[0], p[2], p[1]], dir), ([p[0], p[3], p[2]], dir)]
}

/// A model's triangles by class (`classed`: opaque, cutout, flattened; each a triangle's index and material): those on
/// exactly the same vertices leave the mesh together, a pool triangle with a flattened one and one that emits (a
/// material of `emitting`) with a cutout over it (Zero Day: masked decals over emissive quads of the same shape). A
/// cutout hit that its alpha lets through steps the ray on past it (trace_hw.wgsl), and past what lies at the same t:
/// in one BLAS the emitter under the decal went with it (black through the decal). Flattened, the two are in BLASes
/// apart and the opaque one is met first, as the software BVH has it.
fn flatten_coincident(classed: &mut [Vec<(usize, u32)>; 3], emitting: &std::collections::HashSet<u32>, p: &dyn Fn(usize) -> [Vec3; 3]) {
    let key = |k: usize| {
        let mut v = p(k).map(|p| [p.x.to_bits(), p.y.to_bits(), p.z.to_bits()]);
        v.sort_unstable();
        v
    };
    let mut flat: std::collections::HashSet<[[u32; 3]; 3]> = classed[2].iter().map(|&(k, _)| key(k)).collect();
    let cutouts: std::collections::HashSet<[[u32; 3]; 3]> = classed[1].iter().map(|&(k, _)| key(k)).collect();
    flat.extend(classed[0].iter().filter(|(_, mat)| emitting.contains(mat)).map(|&(k, _)| key(k)).filter(|v| cutouts.contains(v)));
    for c in 0..2 {
        let (stay, go): (Vec<_>, Vec<_>) = classed[c].iter().partition(|&&(k, _)| !flat.contains(&key(k)));
        classed[c] = stay;
        classed[2].extend(go);
    }
}

/// The emitting triangles a mesh keeps (`InstMesh::emitters`): those of `classed` that stay in the pool.
fn pool_emitters(classed: &[Vec<(usize, u32)>; 3], emitting: &std::collections::HashSet<u32>) -> u32 {
    classed[..2].iter().flatten().filter(|(_, mat)| emitting.contains(mat)).count() as u32
}

/// Instancing class of a GPU material: 0 opaque, 1 cutout (any-hit), 2 flattened per placement (glass: shadow rays pass;
/// material functions; emissive, where the light list does not follow the mesh: one that deforms, an instanced
/// object's copies. Elsewhere `mesh_class`).
pub fn material_class(g: &GpuMaterial) -> u32 {
    material_class_with(g, false)
}

pub fn material_class_with(g: &GpuMaterial, keep_emissive_instanced: bool) -> u32 {
    let flat = g.layer[0] > 0.0 || g.tex1[3] != 0 || (!keep_emissive_instanced && g.emissive[..3].iter().any(|e| *e > 0.0));
    if flat {
        2
    } else if g.uv2[3] > 0.0 {
        1
    } else {
        0
    }
}

/// White, three times: a triangle without vertex colours.
pub const WHITE: [u32; 3] = [u32::MAX; 3];

/// The vertex colours of `g`'s triangles as `append_arrays` makes them (the same triangles, in the same order; with a
/// mirroring placement the same vertices swapped), each vertex as sRGB 8-bit RGBA (a palette's colours exactly).
/// `per_tri` (a mesh with several materials, as `group_materials` gives it): None skips a triangle (as `append_arrays`
/// does), Some(0) leaves it white (its material has no `vertexColors`, three.js's per-material flag), else coloured.
pub fn tri_colors(g: &world::Geometry, mirrored: bool, per_tri: Option<&[Option<u32>]>) -> Vec<[u32; 3]> {
    let enc = |c: f32| (crate::post::linear_to_srgb(c.clamp(0.0, 1.0)) * 255.0).round() as u32;
    let col = |i: u32| {
        let k = i as usize * 3;
        match g.colors.get(k..k + 3) {
            Some(c) => enc(c[0]) | enc(c[1]) << 8 | enc(c[2]) << 16 | 0xff << 24,
            None => u32::MAX,
        }
    };
    g.indices
        .chunks_exact(3)
        .enumerate()
        .filter_map(|(k, t)| match per_tri.map(|v| v.get(k).copied().flatten()) {
            Some(None) => None,
            Some(Some(0)) => Some(WHITE),
            _ => Some(if mirrored { [col(t[0]), col(t[2]), col(t[1])] } else { [col(t[0]), col(t[1]), col(t[2])] }),
        })
        .collect()
}

/// `c` (vertex colours of triangles from index `at` on) into `dst`, white before them where it had none.
pub fn put_colors(dst: &mut Vec<[u32; 3]>, at: usize, c: Option<Vec<[u32; 3]>>) {
    let Some(c) = c.filter(|c| !c.is_empty()) else { return };
    dst.resize(at, WHITE);
    dst.extend(c);
}

/// An `own_blas` mesh's triangles in model space and their attributes, as the pool holds them. The build and the live
/// view's in-place edits (live/edits.rs `edit_geometry`) both make them here, so either path gives the same data.
pub fn own_mesh_tris(g: &world::Geometry, mat: u32) -> (Vec<[Vec3A; 3]>, Vec<GpuTriAttr>) {
    let (mut tris, mut flags, mut attrs) = (vec![], vec![], vec![]);
    append_arrays(g, Mat4::IDENTITY, mat, 0, None, &mut tris, &mut flags, &mut attrs);
    (tris, attrs)
}

/// A material that only emits (no glass, no material function): an `own_blas` mesh of it is a mesh as any other, its
/// instances' emitters in the light list (`InstMesh::emitters`).
pub fn emits_only(g: &GpuMaterial) -> bool {
    g.layer[0] <= 0.0 && g.tex1[3] == 0 && g.emissive[..3].iter().any(|e| *e > 0.0)
}

/// `material_class` in a mesh whose instances have their emitters in the light list (an `own_blas` mesh, a model's
/// that does not deform): a material that only emits is opaque or cutout there, not flattened.
pub fn mesh_class(g: &GpuMaterial) -> u32 {
    if emits_only(g) { u32::from(g.uv2[3] > 0.0) } else { material_class(g) }
}

/// Numbers a mesh's triangles that emit (those of a material that only emits; their attributes' x.w = the number +
/// 1, the others' 0): an instance's emitter of a triangle is its first plus the number. Returns how many.
pub fn number_emitters(attrs: &mut [GpuTriAttr], materials: &[GpuMaterial]) -> u32 {
    let mut n = 0;
    for a in attrs.iter_mut() {
        let emits = materials.get(a.uv[3].to_bits() as usize).is_some_and(emits_only);
        n += u32::from(emits);
        a.x[3] = f32::from_bits(if emits { n } else { 0 });
    }
    n
}

/// The `InstMesh` of an `own_blas` mesh's triangles at pool index `first` (class: `material_class`, 0 or 1).
pub fn own_inst_mesh(tris: &[[Vec3A; 3]], first: u32, class: u32) -> InstMesh {
    let (mut lo, mut hi) = (Vec3A::splat(f32::MAX), Vec3A::splat(f32::MIN));
    for t in tris {
        for v in t {
            lo = lo.min(*v);
            hi = hi.max(*v);
        }
    }
    let count = tris.len() as u32;
    InstMesh { first, count, opaque: if class == 0 { count } else { 0 }, rest_first: 0, rest_count: 0, lo, hi, deforms: false, emitters: 0 }
}

/// The GPU material of each triangle of a mesh with several (`Kind::Mesh::materials`, here GPU indices) by its
/// geometry's groups; None for a triangle in no group (not drawn, as three.js). None for a mesh with one material.
fn group_materials(g: &world::Geometry, mats: &[u32]) -> Option<Vec<Option<u32>>> {
    if mats.len() <= 1 || g.groups.is_empty() {
        return None;
    }
    let mut out = vec![None; g.indices.len() / 3];
    for &[start, count, mi] in &g.groups {
        let m = mats[(mi as usize).min(mats.len() - 1)];
        for t in (start / 3) as usize..((start + count) / 3) as usize {
            if let Some(slot) = out.get_mut(t) {
                *slot = Some(m);
            }
        }
    }
    Some(out)
}

/// A geometry's triangles at `world`, with `mat`, or per triangle `per_tri`'s (`group_materials`: None not drawn).
#[allow(clippy::too_many_arguments)]
fn append_arrays(g: &world::Geometry, world: Mat4, mat: u32, flags: u32, per_tri: Option<&[Option<u32>]>, tris: &mut Vec<[Vec3A; 3]>, tri_flags: &mut Vec<u32>, attrs: &mut Vec<GpuTriAttr>) {
    let nm = glam::Mat3::from_mat4(world).inverse().transpose();
    let mirrored = world.determinant() < 0.0;
    let p = |i: usize| world.transform_point3(Vec3::new(g.positions[i * 3], g.positions[i * 3 + 1], g.positions[i * 3 + 2]));
    let n = |i: usize| (nm * Vec3::new(g.normals[i * 3], g.normals[i * 3 + 1], g.normals[i * 3 + 2])).normalize_or_zero();
    // 北冥：没有贴图坐标的几何（`uvs` 空）当 (0, 0) 读：与存一份全 0 的逐位相同
    let uv = |i: usize| if g.uvs.is_empty() { Vec2::new(0.0, 1.0) } else { Vec2::new(g.uvs[i * 2], 1.0 - g.uvs[i * 2 + 1]) };
    tris.reserve(g.indices.len() / 3);
    for (k, t) in g.indices.chunks_exact(3).enumerate() {
        let mat = match per_tri {
            Some(v) => match v.get(k).copied().flatten() {
                Some(m) => m,
                None => continue,
            },
            None => mat,
        };
        let (a, b, c) = if mirrored { (t[0], t[2], t[1]) } else { (t[0], t[1], t[2]) };
        let (a, b, c) = (a as usize, b as usize, c as usize);
        let pos = [p(a), p(b), p(c)];
        let gn = (pos[1] - pos[0]).cross(pos[2] - pos[0]).normalize_or_zero();
        let mut nrm = [n(a), n(b), n(c)];
        for v in &mut nrm {
            if *v == Vec3::ZERO {
                *v = gn;
            }
        }
        push_tri(tris, tri_flags, attrs, pos, nrm, [uv(a), uv(b), uv(c)], None, mat, flags);
    }
}

#[allow(clippy::too_many_arguments)]
fn push_tri(
    tris: &mut Vec<[Vec3A; 3]>,
    tri_flags: &mut Vec<u32>,
    attrs: &mut Vec<GpuTriAttr>,
    p: [Vec3; 3],
    n: [Vec3; 3],
    uv: [Vec2; 3],
    tangent: Option<(Vec3, f32)>,
    mat: u32,
    flags: u32,
) {
    tris.push([p[0].into(), p[1].into(), p[2].into()]);
    tri_flags.push(flags);
    attrs.push(tri_attr(p, n, uv, tangent, mat));
}

/// Shading attributes of a triangle (normals, UVs, tangent frame, texel density, material).
pub fn tri_attr(p: [Vec3; 3], n: [Vec3; 3], uv: [Vec2; 3], tangent: Option<(Vec3, f32)>, mat: u32) -> GpuTriAttr {
    // Per-triangle tangent frame from UVs (glTF convention: v grows downward in the image).
    let (t, sign) = tangent.unwrap_or_else(|| {
        let (e1, e2) = (p[1] - p[0], p[2] - p[0]);
        let (d1, d2) = (uv[1] - uv[0], uv[2] - uv[0]);
        let det = d1.x * d2.y - d2.x * d1.y;
        if det.abs() < 1e-12 {
            let any = if n[0].x.abs() < 0.9 { Vec3::X } else { Vec3::Y };
            return (n[0].cross(any).normalize(), 1.0);
        }
        let r = 1.0 / det;
        let t = ((e1 * d2.y - e2 * d1.y) * r).normalize_or_zero();
        let b = (e2 * d1.x - e1 * d2.x) * r;
        // glTF/MikkTSpace: bitangent = cross(N, T) * w, pointing toward decreasing v (image "up").
        let w = if n[0].cross(t).dot(b) < 0.0 { 1.0 } else { -1.0 };
        (t, w)
    });
    // Texel density for ray-cone mip selection: lod = log2(cone width) + 0.5*log2(uv area / world area) + log2(size).
    let world_area = 0.5 * (p[1] - p[0]).cross(p[2] - p[0]).length();
    let (d1, d2) = (uv[1] - uv[0], uv[2] - uv[0]);
    let uv_area = 0.5 * (d1.x * d2.y - d2.x * d1.y).abs();
    let lod_k = if world_area > 1e-12 && uv_area > 1e-14 { 0.5 * (uv_area / world_area).log2() } else { 0.0 };
    GpuTriAttr {
        n0: [n[0].x, n[0].y, n[0].z, uv[0].x],
        n1: [n[1].x, n[1].y, n[1].z, uv[0].y],
        n2: [n[2].x, n[2].y, n[2].z, uv[1].x],
        uv: [uv[1].y, uv[2].x, uv[2].y, f32::from_bits(mat)],
        t: [t.x, t.y, t.z, sign],
        x: [lod_k, 0.0, 0.0, 0.0],
    }
}

#[cfg(test)]
mod instance_tests {
    use super::*;

    /// The kernel's procedural data (pathtrace.wgsl `proc_box`, `surface_proc`, `trace_procs`): per object a header,
    /// then materials, boxes and data, the header pointing at each.
    /// Vertex colours per triangle as append_arrays makes the triangles: sRGB 8-bit (0.5 linear -> 188), a mirroring
    /// placement's swapped vertices, groups' skipped triangles skipped; white where the geometry has none.
    #[test]
    fn tri_colors_follow_the_triangles() {
        let g = world::Geometry { positions: vec![0.0; 12].into(), normals: vec![0.0; 12], uvs: vec![0.0; 8], indices: vec![0, 1, 2, 0, 2, 3].into(), groups: vec![], colors: vec![1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.5, 0.5, 0.5, 0.0, 0.0, 0.0] };
        let (r, gr, half, black) = (0xff0000ffu32, 0xff00ff00u32, 0xffbcbcbcu32, 0xff000000u32);
        assert_eq!(tri_colors(&g, false, None), vec![[r, gr, half], [r, half, black]]);
        assert_eq!(tri_colors(&g, true, None), vec![[r, half, gr], [r, black, half]]);
        assert_eq!(tri_colors(&g, false, Some(&[None, Some(1)])), vec![[r, half, black]]);
        assert_eq!(tri_colors(&g, false, Some(&[Some(0), Some(1)])), vec![WHITE, [r, half, black]], "a group whose material has no vertexColors");
        assert_eq!(tri_colors(&world::Geometry { colors: vec![], ..g }, false, None), vec![WHITE; 2]);
    }

    /// 北冥：软件求交把带镜像位的实例平铺时（lib.rs `flatten_instances`），模型空间的三角形经实例矩阵与 `swap_corners`
    /// 得到的，和建场景时直接按这个镜像矩阵平铺（`append_arrays` 换绕序）的一样：顶点、每角的法线与贴图坐标都对得上。
    #[test]
    fn swapped_corners_match_a_mirrored_flattening() {
        let g = world::Geometry {
            positions: vec![0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0, 0.0].into(),
            normals: vec![0.0, 0.0, 1.0, 0.6, 0.0, 0.8, 0.0, 0.6, 0.8],
            uvs: vec![0.1, 0.2, 0.3, 0.4, 0.5, 0.6],
            indices: vec![0, 1, 2].into(),
            groups: vec![],
            colors: vec![],
        };
        let wm = Mat4::from_scale(Vec3::new(-2.0, 1.0, 1.0)) * Mat4::from_translation(Vec3::Z);
        let (mut tris, mut flags, mut attrs) = (vec![], vec![], vec![]);
        append_arrays(&g, wm, 7, 0, None, &mut tris, &mut flags, &mut attrs);
        let (pool, pool_attrs) = own_mesh_tris(&g, 7);
        let inst = Instance { mesh: 0, world: wm, object: 0, cast_shadow: true, name: "x".into(), sub: None, hidden: false, first_emitter: 0 };
        let [a, b, c] = inst.tri(&pool[0]);
        assert_eq!([a, c, b], tris[0]);
        let got = swap_corners(instance_attr(&pool_attrs[0], wm, attrs[0].x[1].to_bits()));
        let near = |x: [f32; 4], y: [f32; 4]| x.iter().zip(&y).all(|(p, q)| (p - q).abs() < 1e-6);
        for (x, y) in [(got.n0, attrs[0].n0), (got.n1, attrs[0].n1), (got.n2, attrs[0].n2), (got.uv, attrs[0].uv)] {
            assert!(near(x, y), "{x:?} ≠ {y:?}");
        }
        assert_eq!(swap_corners(swap_corners(got)).uv, got.uv);
    }

    #[test]
    fn proc_data_layout() {
        let g = |boxes: Vec<f32>, data: Vec<u32>| Arc::new(crate::procasset::ProcBlob::new(boxes, data).unwrap());
        let p = |blob, materials: Vec<u32>| ProcObject { node: 0, name: "p".into(), world: Mat4::IDENTITY, object: 0, func: 0, blob, materials, cast_shadow: true, lo: Vec3::splat(-1.0), hi: Vec3::splat(2.0), sub: None, hidden: false };
        let ga = g(vec![-1.0, -1.0, -1.0, 0.0, 0.0, 0.0, 1.0, 1.0, 1.0, 2.0, 2.0, 2.0], vec![5, 6, 7]);
        let a = p(ga.clone(), vec![9, 4]);
        let b = p(g(vec![0.0, 0.0, 0.0, 1.0, 1.0, 1.0], vec![]), vec![1]);
        // A third object of a's geometry: its blob is a's (one copy).
        let c = p(ga, vec![2]);
        let l = proc_layout(&[a, b, c], false);
        assert_eq!(l.blobs.len(), 2, "one blob per distinct geometry");
        assert_eq!(l.blob_of, vec![0, 1, 0]);
        assert_eq!(l.blob_words, 12 + 3 + 6);
        // The region as the kernel sees it: head, then the blobs.
        let mut w = l.head.clone();
        for (blob, _) in &l.blobs {
            w.extend(blob.boxes.iter().map(|v| v.to_bits()));
            w.extend_from_slice(&blob.data);
        }
        let h = &l.headers;
        assert_eq!(h[..2], [0, (PROC_HEADER + 2) as u32]);
        assert_eq!((w[h[2] as usize + 1], w[h[2] as usize + 2]), (w[1], w[2]), "the third object points at the first's blob");
        let (boxes, data, mats) = (w[1] as usize, w[2] as usize, w[7] as usize);
        assert_eq!((w[0], w[3]), (2, 2), "box and material counts");
        assert_eq!(&w[mats..mats + 2], &[9, 4]);
        assert_eq!(f32::from_bits(w[boxes + 6]), 1.0, "second box min x");
        assert_eq!(&w[data..data + 3], &[5, 6, 7]);
        assert_eq!((f32::from_bits(w[4]), f32::from_bits(w[10])), (-1.0, 2.0), "bounds");
        let h1 = h[1] as usize;
        assert_eq!((w[h1], w[h1 + 3], w[w[h1 + 7] as usize]), (1, 1, 1));
        assert_eq!(w.len(), l.head.len() + l.blob_words);
        assert_eq!((w[11], w[h1 + 11]), (3, 0), "data lengths");
    }

    #[test]
    fn generated_textures_are_cached_by_content_not_address() {
        // One scene's 1 x 1 white texture is dropped; the next scene's black one of the same length may take its
        // address. It must decode as black.
        let tex = |v: u8| world::Texture { source: world::TextureSource::Pixels { width: 1, height: 1, rgba: Arc::new(vec![v, v, v, 255]) }, srgb: false, wrap: true, repeat: [1.0, 1.0], offset: [0.0, 0.0] };
        let assets = Path::new(".");
        let white = tex(255);
        let (kw, iw) = texture_image(&white, assets).unwrap();
        assert_eq!(iw.as_raw()[0], 255);
        drop(white);
        let black = tex(0);
        let (kb, ib) = texture_image(&black, assets).unwrap();
        assert_ne!(kw, kb);
        assert_eq!(ib.as_raw()[0], 0, "the black texture must not be served the white one's cached image");
        // Same content, same key (shared decode).
        assert_eq!(texture_image(&tex(0), assets).unwrap().0, kb);
    }

    /// An instance's placed triangle and attributes equal flattening the same triangle at the instance transform.
    #[test]
    fn instance_matches_flattening() {
        let p = [Vec3::new(0.0, 0.0, 0.0), Vec3::new(1.0, 0.0, 0.0), Vec3::new(0.0, 0.5, 0.2)];
        let n = [Vec3::new(0.0, -0.37, 0.93).normalize(); 3];
        let uv = [Vec2::new(0.0, 0.0), Vec2::new(1.0, 0.0), Vec2::new(0.0, 1.0)];
        let w = Mat4::from_scale_rotation_translation(Vec3::splat(2.0), glam::Quat::from_rotation_y(0.7) * glam::Quat::from_rotation_x(-0.3), Vec3::new(5.0, 1.0, -3.0));
        let local = tri_attr(p, n, uv, None, 7);
        let inst = Instance { mesh: 0, world: w, object: 3, cast_shadow: true, name: "x".into(), sub: None, hidden: false, first_emitter: 0 };
        let placed = inst.tri(&[p[0].into(), p[1].into(), p[2].into()]);
        let wp = p.map(|v| w.transform_point3(v));
        let flat = tri_attr(wp, n.map(|v| (glam::Mat3::from_mat4(w).inverse().transpose() * v).normalize()), uv, None, 7);
        let got = instance_attr(&local, w, 3);
        for k in 0..3 {
            assert!((Vec3::from(placed[k]) - wp[k]).length() < 1e-5);
        }
        for (a, b) in [(got.n0, flat.n0), (got.n1, flat.n1), (got.n2, flat.n2), (got.t, flat.t)] {
            assert!((Vec3::new(a[0], a[1], a[2]) - Vec3::new(b[0], b[1], b[2])).length() < 1e-5, "{a:?} vs {b:?}");
            assert_eq!(a[3], b[3]);
        }
        // Uniform scale 2: texel density per metre halves (LOD constant - 1), exactly as the world-space triangle.
        assert!((got.x[0] - flat.x[0]).abs() < 1e-5);
        assert!((lod_offset(w) + 1.0).abs() < 1e-5);
        assert_eq!(got.x[1].to_bits(), 3);
        assert_eq!(got.uv, flat.uv);
    }

    /// 北冥：放进世界空间之后，着色器算的副切线 cross(N, T)·w 要等于实例矩阵乘模型空间的副切线：不镜像的、镜像的（含带旋转与
    /// 平移的）都对。镜像时不翻符号，副切线反过来，法线贴图沿 V 的凹凸就反相
    #[test]
    fn mirrored_instance_keeps_bitangent_handedness() {
        let p = [Vec3::new(0.0, 0.0, 0.0), Vec3::new(1.0, 0.0, 0.0), Vec3::new(0.0, 1.0, 0.0)];
        let n = [Vec3::Z; 3];
        let uv = [Vec2::new(0.0, 0.0), Vec2::new(1.0, 0.0), Vec2::new(0.0, 1.0)];
        let local = tri_attr(p, n, uv, None, 0);
        let b_model = Vec3::Z.cross(Vec3::new(local.t[0], local.t[1], local.t[2])) * local.t[3];
        let q = glam::Quat::from_rotation_y(0.7) * glam::Quat::from_rotation_x(-0.3);
        for w in [Mat4::IDENTITY, Mat4::from_scale(Vec3::new(-1.0, 1.0, 1.0)), Mat4::from_scale_rotation_translation(Vec3::new(2.0, -2.0, 2.0), q, Vec3::new(5.0, 1.0, -3.0))] {
            let got = instance_attr(&local, w, 0);
            let b = Vec3::new(got.n0[0], got.n0[1], got.n0[2]).cross(Vec3::new(got.t[0], got.t[1], got.t[2])) * got.t[3];
            let want = w.transform_vector3(b_model).normalize();
            assert!((b.normalize() - want).length() < 1e-5, "{w:?}: {b:?} vs {want:?}");
        }
    }

    /// Software traversal flattens instances: a cutout material's triangles keep TRI_MASKED (any-hit alpha test),
    /// the placement's shadow flag applies to all.
    #[test]
    fn flattened_instance_keeps_cutout_flag() {
        let opaque = GpuMaterial::default();
        let mut cutout = GpuMaterial::default();
        cutout.uv2[3] = 0.5;
        let mats = [opaque, cutout];
        let p = [Vec3::ZERO, Vec3::X, Vec3::Y];
        let a = |m: u32| tri_attr(p, [Vec3::Z; 3], [Vec2::ZERO, Vec2::X, Vec2::Y], None, m);
        let inst = |shadow: bool| Instance { mesh: 0, world: Mat4::IDENTITY, object: 0, cast_shadow: shadow, name: "x".into(), sub: None, hidden: false, first_emitter: 0 };
        assert_eq!(instance_tri_flags(&inst(true), &a(0), &mats), 0);
        assert_eq!(instance_tri_flags(&inst(true), &a(1), &mats), TRI_MASKED);
        assert_eq!(instance_tri_flags(&inst(false), &a(1), &mats), TRI_MASKED | TRI_NO_SHADOW);
    }

    /// A node's triangles may come in two ranges (an instance's glass part flattened at build, its mesh appended by
    /// software traversal): selection outlines need both.
    /// An instanced object: one shared mesh, an instance and an object entry per copy (capacity, not count), hidden
    /// past the count and where a matrix scales to 0; mirrored copies flatten every drawn copy.
    #[test]
    fn instanced_objects_share_one_mesh() {
        let mut w = World::default();
        w.set_material(1, serde_json::from_value(serde_json::json!({ "name": "m", "color": [1, 1, 1], "opacity": 1, "metalness": 0, "roughness": 1, "emissive": [0, 0, 0], "emissiveIntensity": 0, "doubleSided": false })).unwrap());
        let g = world::Geometry { positions: vec![0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0, 0.0].into(), normals: vec![0.0, 0.0, 1.0].repeat(3), uvs: vec![0.0; 6], indices: vec![0, 1, 2].into(), groups: vec![], colors: vec![] };
        w.set_geometry(1, g).unwrap();
        w.set_object(2, "copies".into(), None, Kind::Instanced { geometry: 1, procedural: false, materials: vec![1], capacity: 4 }, true, false).unwrap();
        let cam = serde_json::from_value(serde_json::json!({ "fov": 50, "near": 0.1, "far": 100, "exposure": { "mode": "manual", "ev100": 0 } })).unwrap();
        w.set_object(9, "camera".into(), None, Kind::Camera(cam), true, false).unwrap();
        w.set_settings(world::Settings { camera: Some(9), ..Default::default() });
        let m = [Mat4::IDENTITY, Mat4::from_translation(Vec3::X), Mat4::from_scale(Vec3::ZERO), Mat4::from_translation(Vec3::Y)];
        w.set_instances(2, 3, Some(m.iter().flat_map(|m| m.to_cols_array()).collect()), Some(vec![0.5; 12]), None).unwrap();
        let sc = build(&w, Path::new("."), &crate::default_presets_dir(), None).unwrap();
        assert_eq!((sc.meshes.len(), sc.instances.len(), sc.tris.len(), sc.objects.len() / 4), (1, 4, 0, 4), "tinted: 4 vec4s an object");
        assert_eq!(sc.instances.iter().map(|i| (i.sub, i.hidden)).collect::<Vec<_>>(), vec![(Some(0), false), (Some(1), false), (Some(2), true), (Some(3), true)]);
        assert_eq!((sc.objects[4][0], sc.objects[4 + 3]), (1.0, [0.5, 0.5, 0.5, 0.0]));
        assert!(sc.tinted && sc.retained.instanced(2).unwrap().capacity == 4);
        let mut m = m.map(|m| m.to_cols_array()).concat();
        m[0] = -1.0;
        w.set_instances(2, 3, Some(m), None, None).unwrap();
        let sc = build(&w, Path::new("."), &crate::default_presets_dir(), None).unwrap();
        assert_eq!((sc.instances.len(), sc.tris.len(), sc.tri_instances.iter().map(|r| r.2).collect::<Vec<_>>()), (0, 2, vec![0, 1]), "mirrored: the drawn copies flattened");
        // 北冥：建场景的人自己写镜像位时（场景包读入器）镜像的副本共用网格
        w.mirror_flag_by_caller = true;
        let sc = build(&w, Path::new("."), &crate::default_presets_dir(), None).unwrap();
        assert_eq!((sc.meshes.len(), sc.instances.len(), sc.tris.len()), (1, 4, 0), "mirror flag by caller: one shared mesh");
        assert!(sc.instances[0].world.determinant() < 0.0);
    }

    /// A cutout on exactly an emitter's vertices leaves the mesh with it (`flatten_coincident`), in a model that stays
    /// and in a rigid model's moving node (tests/render/data/panel-decal.glb: panel.glb, a grey quad and an emitting
    /// one, with a masked quad on the emitting one's vertices): each mesh keeps the grey quad alone.
    #[test]
    fn a_cutout_on_an_emitter_is_flattened_with_it() {
        let mut w = World::default();
        let cam = serde_json::from_value(serde_json::json!({ "fov": 50, "near": 0.1, "far": 100, "exposure": { "mode": "manual", "ev100": 0 } })).unwrap();
        w.set_object(9, "camera".into(), None, Kind::Camera(cam), true, false).unwrap();
        w.set_settings(world::Settings { camera: Some(9), ..Default::default() });
        let model = |animation| Kind::Model { uri: "tests/render/data/panel-decal.glb".into(), nodes: None, animation, functions: vec![] };
        w.set_object(1, "still".into(), None, model(None), true, false).unwrap();
        w.set_object(2, "posed".into(), None, model(Some(desc::Animation { clip: "slide".into(), time: 0.25, r#loop: true })), true, false).unwrap();
        let sc = build(&w, Path::new("."), &crate::default_presets_dir(), None).unwrap();
        let mesh = |name: &str| {
            let m = &sc.meshes[sc.instances.iter().find(|i| i.name == name).unwrap().mesh as usize];
            (m.count, m.rest_count, m.emitters)
        };
        assert_eq!((mesh("still"), mesh("posed")), ((2, 4, 0), (2, 0, 0)), "(triangles in the mesh, flattened a placement, emitters in the mesh)");
        let count = |f: &dyn Fn(usize) -> bool| (0..sc.tris.len()).filter(|&k| f(k)).count();
        let emits = |k: usize| sc.materials[sc.attrs[k].uv[3].to_bits() as usize].emissive[..3].iter().any(|e| *e > 0.0);
        let flattened = (sc.tris.len(), count(&emits), count(&|k| sc.tri_flags[k] & TRI_MASKED != 0), count(&|k| sc.tri_flags[k] & TRI_DYNAMIC != 0));
        assert_eq!(flattened, (8, 4, 4, 4), "flattened: (triangles, emitting, cutout, the moving node's)");
        let Draw::Rigid(r) = &sc.retained.proxies[&2].draw else { panic!("the posed model is rigid") };
        assert_eq!((r.instances.len(), r.rest.mats.len()), (1, 4));
    }

    #[test]
    fn node_ranges_returns_every_range() {
        let nodes = vec![("lamp".to_string(), 10, 12), ("box".to_string(), 12, 20), ("lamp".to_string(), 40, 90)];
        assert_eq!(node_ranges(&nodes, "lamp").collect::<Vec<_>>(), vec![10..12, 40..90]);
        assert_eq!(node_ranges(&nodes, "box").collect::<Vec<_>>(), vec![12..20]);
        assert_eq!(node_ranges(&nodes, "none").count(), 0);
    }

    /// More volumes shown than the kernel takes (32): the scene is refused, not drawn without the last ones; hidden
    /// volumes do not count.
    #[test]
    fn a_scene_past_the_kernels_volumes_is_refused() {
        let build_with = |n: u32, hidden: u32| {
            let mut w = World::default();
            w.set_volume_fn("f", "o.extinction = 1.0;".into(), String::new());
            let cam = serde_json::from_value(serde_json::json!({ "fov": 50, "near": 0.1, "far": 100, "exposure": { "mode": "manual", "ev100": 0 } })).unwrap();
            w.set_object(1000, "camera".into(), None, world::Kind::Camera(cam), false, false).unwrap();
            w.set_settings(world::Settings { camera: Some(1000), ..Default::default() });
            for id in 1..=n + hidden {
                let kind = world::Kind::Volume { function: "f".into(), params: vec![], shape: 0, majorant: 1.0, g: 0.0, homogeneous: false, animated: false, grid: None };
                w.set_object(id, format!("v{id}"), None, kind, false, false).unwrap();
                if id > n {
                    w.set_visible(id, false).unwrap();
                }
            }
            build(&w, Path::new("."), &crate::default_presets_dir(), None)
        };
        assert_eq!(build_with(MAX_MEDIA as u32, 0).unwrap().media.len(), MAX_MEDIA);
        let e = build_with(MAX_MEDIA as u32 + 1, 0).err().expect("33 volumes refused");
        assert!(format!("{e:#}").contains("more than 32 volumes"), "{e:#}");
        assert_eq!(build_with(MAX_MEDIA as u32, 4).unwrap().media.len(), MAX_MEDIA, "hidden ones do not count");
        // Hidden by their own `visible`, they keep a place while there is room after those shown (shown in place).
        let b = build_with(MAX_MEDIA as u32 - 2, 4).unwrap();
        assert_eq!((b.media.len(), b.media.iter().filter(|m| m.a[1] == MEDIUM_HIDDEN).count()), (MAX_MEDIA, 2));
    }
}
