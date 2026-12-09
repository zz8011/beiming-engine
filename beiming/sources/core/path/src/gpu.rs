// 源自 ThreeRT（github.com/meshy-dev/ThreeRT）固定提交 c946cc96bdb08979224e851a7fc67a066b1b456b 的 renderer/src/gpu.rs，MIT 许可，版权人 Meshy LLC（2026）。这个文件北冥有没有改过、改了什么，见 ../PROVENANCE.md，许可全文见 ../LICENSE-upstream.txt。
// SPDX-FileCopyrightText: 2026 Meshy LLC
// SPDX-FileCopyrightText: 2011-2022 Blender Foundation
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
// SPDX-License-Identifier: MIT AND Apache-2.0
// 多方许可。上游的与北冥新写的部分是 MIT。照 Cycles（Blender v5.2.3，路径相对 intern/cycles/）取的部分是 Apache-2.0
// （许可全文见仓库根的 LICENSES/Apache-2.0.txt）：
//   积分器参数块 KernelIntegrator 的字段名（pass_kind、background_transparent 是这里自己的）：kernel/data_template.h
//! Headless wgpu backend: uploads the flattened scene once, accumulates path-traced samples, reads back HDR.

use crate::heap::{Heap, Live, Section, Stream, Table};
use crate::scene::Scene;
use crate::GROUPS;
use anyhow::{anyhow, Result};
use std::time::Instant;
use wgpu::util::DeviceExt;

/// The uploaded texture pages of a texture set (texpack.rs).
struct Pages {
    /// `texpack::set_key` of the set.
    key: u64,
    view: wgpu::TextureView,
    info: std::sync::Arc<Vec<[f32; 4]>>,
}

pub struct Gpu {
    pub instance: wgpu::Instance,
    pub adapter: wgpu::Adapter,
    /// GPU timestamp queries are available (used for adaptive samples per frame in the viewer).
    pub timestamps: bool,
    pub device: wgpu::Device,
    pub queue: wgpu::Queue,
    pub adapter_info: wgpu::AdapterInfo,
    /// The kernel's bounded tables are uniform buffers (`GpuOptions::uniform_tables`; merged.rs `UNIFORM_TABLES`).
    pub uniform_tables: bool,
    /// The kernel reads its seven typed tables from the tables' buffer whole, not from views of their sections
    /// (`GpuOptions::table_views`; merged.rs `TABLE_VIEWS`).
    pub whole_tables: bool,
    /// The kernel's switches this device was opened with (`KernelSwitches`): they are in `source`.
    pub switches: KernelSwitches,
    /// Compiled pipelines kept between runs (`GpuOptions::pipeline_cache`), where the backend has such a cache.
    pipeline_cache: Option<crate::pipeline_cache::PipelineCache>,
    /// Kernel source (hardware or software traversal spliced in); scenes with material functions get their own module.
    source: String,
    /// The kernel as written: a scene without features that change the source or functions of its own.
    module: wgpu::ShaderModule,
    /// The merged binding layout (merged.rs): a browser's, where a stage has eight storage buffers. Natively with
    /// THREERT_MERGED=1 (software traversal, the device held to eight too).
    pub merged: bool,
    /// By (material-function code hash, the features that change the source: `KernelVariant::flags`, 北冥：要不要辅助层
    /// `KernelVariant::aux`).
    modules: std::sync::Mutex<std::collections::HashMap<(u64, u32, FilmSwitches), wgpu::ShaderModule>>,
    pipeline_layout: wgpu::PipelineLayout,
    /// Kernel variants by (feature mask, material-function code hash, 北冥：要不要辅助层, 入口): `FEAT` compiles out the
    /// features a scene does not use (they cost registers even when idle).
    pipelines: std::sync::Mutex<std::collections::HashMap<(u32, u64, FilmSwitches, &'static str), wgpu::ComputePipeline>>,
    layout: wgpu::BindGroupLayout,
    /// Group 1, the live viewport's: primary visibility (texture_2d<u32>), the radiance cache (`CacheBuffers`) and
    /// what the live passes read of a trace (`KernelBufs`). Offline renders bind `no_vis` (1x1 texture `no_vis_view`,
    /// one-entry cache).
    pub vis_layout: wgpu::BindGroupLayout,
    pub no_vis: wgpu::BindGroup,
    /// `no_vis`'s buffers (the merged layout: an offline kernel's source is written for their lengths).
    no_vis_bufs: KernelBufs,
    pub no_vis_view: wgpu::TextureView,
    /// Binding 19 of scenes without density grids (one cell).
    no_grid_view: wgpu::TextureView,
    /// Hardware ray queries (Metal / Vulkan RT). Software BVH traversal otherwise.
    pub hwrt: bool,
    /// Last uploaded texture pages, reused while the scene's texture set is unchanged (live edits re-upload often).
    pages: std::sync::Mutex<Option<Pages>>,
    /// The procedural blobs of the last upload (`upload_procs`).
    proc_cache: std::sync::Mutex<Option<ProcCache>>,
    /// The last upload's procedural BLASes by geometry hash (read-only once built; another upload may share them), with
    /// the bytes Metal allocated for each (0 where unknown).
    proc_blases: std::sync::Mutex<std::collections::HashMap<[u8; 32], (wgpu::Blas, u64)>>,
    /// 北冥：上传时另量一遍 TLAS 的秒数（`pack-info --upload` 开；平时关，不多建）
    pub time_tlas: bool,
    /// 北冥：上一次上传的三角形 BLAS，按「分组或网格 + 建法 + 各段的三角形数、是否不透明 + 顶点的字节」的 SHA-256 做键。下一次上传
    /// 遇到同一个键就直接用（建好的 BLAS 不再依赖顶点缓冲，只读），只建新的；每次上传之后只留这一次用到的
    tri_blases: std::sync::Mutex<std::collections::HashMap<[u8; 32], wgpu::Blas>>,
    /// 北冥：整帧读回缓冲，解除映射后留给下一帧，容量不够时再换。
    readback: std::sync::Mutex<Option<wgpu::Buffer>>,
    /// 北冥：测试用：静止的 BLAS 也不压缩（比对压缩前后画面的测试用）
    #[cfg(test)]
    pub(crate) keep_blases: bool,
}

/// Where the last upload's procedural blobs are on the GPU: a rebuild with the same geometries (`ProcLayout::key`)
/// copies them from there, GPU to GPU, instead of sending them again. Read-only: every upload owns its buffer (a scene
/// being replaced, or another room's on a render node, may still be reading the one it came from).
struct ProcCache {
    key: Vec<[u8; 32]>,
    buf: wgpu::Buffer,
    offset: u64,
    bytes: u64,
}

/// 北冥：积分器的参数（pathtrace.wgsl `KernelIntegrator`），字段名照 Cycles。只定义、内核还没读的字段是 0。
#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq, bytemuck::Pod, bytemuck::Zeroable)]
pub struct KernelIntegrator {
    pub max_bounce: u32,
    pub max_diffuse_bounce: u32,
    pub max_glossy_bounce: u32,
    pub max_transmission_bounce: u32,
    pub transparent_max_bounce: u32,
    pub transparent_min_bounce: u32,
    pub min_bounce: u32,
    /// 只有 `SAMPLING_PATTERN_BLUE_NOISE_PURE`。内核不读。
    pub sampling_pattern: u32,
    pub sample_clamp_direct: f32,
    pub sample_clamp_indirect: f32,
    pub filter_glossy: f32,
    pub light_inv_rr_threshold: f32,
    /// 用户种子过一次 `sample::hash_hp` 之后的值（`KernelIntegrator::new`）。内核的像素种子从这里来（sample.wgsl 的
    /// `rng_start`）。
    pub seed: u32,
    /// Sobol-Burley 图案下打乱后的索引取哪几位。蓝噪声图案不用掩码，取数不读它；film.wgsl、volume.wgsl 的保值舍入屏障拿它当
    /// 「不是 0 的运行期数」，为 0 时 `Gpu::render` 开渲前报错。
    pub sobol_index_mask: u32,
    /// 0 颜色样本，1 辅助样本。
    pub pass_kind: u32,
    pub background_transparent: u32,
}

/// `KernelIntegrator::pass_kind` 的两个值（pathtrace.wgsl 里同名）：颜色样本；辅助样本（`Gpu::render` 要辅助层时在第一个
/// 颜色样本之前调度一次）。
pub const PASS_KIND_COLOR: u32 = 0;
pub const PASS_KIND_AUX: u32 = 1;

/// `KernelIntegrator::sampling_pattern` 唯一的值：蓝噪声图案，数值照 Cycles 的 `SAMPLING_PATTERN_BLUE_NOISE_PURE`（kernel/types.h）。
pub const SAMPLING_PATTERN_BLUE_NOISE_PURE: u32 = 2;

/// 上游写死的 Sobol 索引掩码（Sobol-Burley 图案用；蓝噪声图案的取数不读）。经 `KernelIntegrator::new` 进全局参数。
pub const SOBOL_INDEX_MASK: u32 = 0xffff_0000;

impl KernelIntegrator {
    /// 一次渲染的积分器参数：`seed` 是用户给的种子（`rng_seed`），进缓冲的是它过一次哈希之后的值。
    pub fn new(seed: u32) -> KernelIntegrator {
        KernelIntegrator { seed: crate::sample::hash_hp(seed), sampling_pattern: SAMPLING_PATTERN_BLUE_NOISE_PURE, sobol_index_mask: SOBOL_INDEX_MASK, ..Default::default() }
    }
}

/// 北冥：输出缓冲的形状（pathtrace.wgsl `KernelFilm`）。
#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq, bytemuck::Pod, bytemuck::Zeroable)]
pub struct KernelFilm {
    /// 每个像素占几个 vec4。
    pub film_stride: u32,
    /// 第 0 个灯组在像素里的位置。
    pub film_lightgroup_first: u32,
    /// 这次渲染请求的灯组数。
    pub num_lightgroups: u32,
    /// 北冥：光路通道那一块在像素里的位置（`FILM_LP_*`，共 `FILM_LIGHT_PATHS` 格）；0：没请求光路通道。
    pub film_lightpath_first: u32,
}

/// 北冥：输出缓冲 film 固定部分各通道的位置（film.wgsl 里同名，库测试逐个比数值）：颜色与样本数、降噪用的反照率
/// 与法线、上游降噪用的两个方差量、上游 `--signals` 的两组、辅助样本的四格。
pub const FILM_COMBINED: u32 = 0;
pub const FILM_DENOISE_ALBEDO: u32 = 1;
pub const FILM_DENOISE_NORMAL: u32 = 2;
pub const FILM_LEGACY_VARIANCE: u32 = 3;
pub const FILM_LEGACY_EMIT: u32 = 4;
pub const FILM_LEGACY_SPEC: u32 = 5;
pub const FILM_AUX_DATA: u32 = 6;
pub const FILM_AUX_NORMAL: u32 = 7;
/// 辅助样本的命中点（世界坐标）与物体表下标加 1（没打到：0），宿主拿它求 motion（输出通道契约 5.6）。
pub const FILM_AUX_HIT: u32 = 8;
/// 北冥：辅助样本命中的三角形（内核的全局号）拆成低 16 位、高 16 位两个浮点数值（没打到：0），宿主拿它求变形网格的 motion。
pub const FILM_AUX_PRIM: u32 = 9;
/// 输出缓冲里每个像素固定部分的长度（vec4 个数）：灯组排在它后面。内核不写死这个数，从 `KernelFilm` 读。
pub const FILM_FIXED: u32 = 10;
/// 每个像素的步长向上取到这个数的倍数（4 个 vec4 是 64 字节）。量出来的：苹果显卡上步长 10、11 比步长 12、16 的
/// 稳态慢 5%（同样只写前四格），每个像素的记录对不齐 64 字节时写起来就慢。多出来的格子没人读写。
pub const FILM_STRIDE_ALIGN: u32 = 4;
/// 北冥：光路通道那一块（film.wgsl 里同名）：八个光路通道（输出通道契约 3.1 的次序）与三类表面颜色各一格，排在固定部分后面、
/// 灯组前面，只在请求了光路通道时有（`KernelFilm::with_light_paths`）。各格存累加和：读回时直接光、间接光除以同类表面颜色的累加和
/// （`light_path_divide`），自发光、背景除以样本数。
pub const FILM_LP_DIFFUSE_DIRECT: u32 = 0;
pub const FILM_LP_DIFFUSE_INDIRECT: u32 = 1;
pub const FILM_LP_GLOSSY_DIRECT: u32 = 2;
pub const FILM_LP_GLOSSY_INDIRECT: u32 = 3;
pub const FILM_LP_TRANSMISSION_DIRECT: u32 = 4;
pub const FILM_LP_TRANSMISSION_INDIRECT: u32 = 5;
pub const FILM_LP_EMISSION: u32 = 6;
pub const FILM_LP_ENVIRONMENT: u32 = 7;
pub const FILM_LP_DIFFUSE_COLOR: u32 = 8;
pub const FILM_LP_GLOSSY_COLOR: u32 = 9;
pub const FILM_LP_TRANSMISSION_COLOR: u32 = 10;
pub const FILM_LIGHT_PATHS: u32 = 11;
/// 北冥：八个光路通道的名字（输出通道契约 3.1 的次序，也是 `FILM_LP_*` 前八格的次序）。
pub const LIGHT_PATH_NAMES: [&str; 8] = ["diffuseDirect", "diffuseIndirect", "glossyDirect", "glossyIndirect", "transmissionDirect", "transmissionIndirect", "emission", "environment"];

/// 北冥：光路通道的读出照 Cycles（kernel/film/read.h 的 film_get_pass_pixel_light_path）：光的累加和除以表面颜色的累加和，样本数约掉；
/// 除法是 util/color.h 的 safe_divide_even_color：颜色是 0 的分量取 0，再按「尽量出灰」用别的分量补。
pub fn light_path_divide(a: [f32; 3], b: [f32; 3]) -> [f32; 3] {
    let d = |k: usize| if b[k] != 0.0 { a[k] / b[k] } else { 0.0 };
    let (mut x, mut y, mut z) = (d(0), d(1), d(2));
    if b[0] == 0.0 {
        if b[1] == 0.0 {
            x = z;
            y = z;
        } else if b[2] == 0.0 {
            x = y;
            z = y;
        } else {
            x = 0.5 * (y + z);
        }
    } else if b[1] == 0.0 {
        if b[2] == 0.0 {
            y = x;
            z = x;
        } else {
            y = 0.5 * (x + z);
        }
    } else if b[2] == 0.0 {
        z = 0.5 * (x + y);
    }
    [x, y, z]
}

/// 北冥：`wgpu::Limits` 的每一项，键是 wgpu 的字段名。这里没开 wgpu 的 serde，从 Debug 的文本 `Limits { 名: 数, … }` 里取：
/// 这一版的每一项都是整数（`limits_json_takes_every_limit` 守着）；哪天出了不是整数的项，原样记成字符串。
pub fn limits_json(l: &wgpu::Limits) -> serde_json::Map<String, serde_json::Value> {
    let s = format!("{l:?}");
    let body = s.find('{').zip(s.rfind('}')).map_or("", |(a, b)| &s[a + 1..b]);
    body.split(',')
        .filter_map(|kv| kv.split_once(':'))
        .map(|(k, v)| (k.trim().to_string(), v.trim().parse::<u64>().map_or_else(|_| v.trim().into(), Into::into)))
        .collect()
}

/// 北冥：一组特性的名字（wgpu 的常量名）。
pub fn features_json(f: wgpu::Features) -> Vec<&'static str> {
    f.iter_names().map(|(n, _)| n).collect()
}

/// 输出缓冲的字节数：每个像素 `film_stride` 个 vec4。`limit` 是显卡单个缓冲绑定的上限（也不许超过单个缓冲的上限）：
/// 超过就报错，并写明这个分辨率下这次最多能要几个灯组。形状对不上（不是 `KernelFilm::new` 填的）也报错。
pub fn film_bytes(w: u32, h: u32, film: &KernelFilm, limit: u64) -> Result<u64> {
    let lightpaths_misplaced = film.film_lightpath_first != 0 && (film.film_lightpath_first < FILM_FIXED || film.film_lightpath_first + FILM_LIGHT_PATHS > film.film_lightgroup_first);
    if film.film_lightgroup_first < FILM_FIXED || film.film_stride < film.film_lightgroup_first + film.num_lightgroups || lightpaths_misplaced {
        return Err(anyhow!("全局参数的 film 一块形状不对（{film:?}）：用 KernelFilm::new 填"));
    }
    if w == 0 || h == 0 {
        return Err(anyhow!("画面的宽和高都要大于 0（现在是 {w}×{h}）"));
    }
    // （连乘按饱和算：宽高是任意的 32 位数，乘出界时得 64 位的最大值，落进下面「超过上限」那一支）
    let per_vec4 = (w as u64 * h as u64).saturating_mul(16);
    let bytes = per_vec4.saturating_mul(film.film_stride as u64);
    if bytes > limit {
        // （步长是 FILM_STRIDE_ALIGN 的倍数：放得下的最大步长先向下取整，再减去固定部分。）
        let most = (limit / per_vec4.max(1) / FILM_STRIDE_ALIGN as u64 * FILM_STRIDE_ALIGN as u64).saturating_sub(film.film_lightgroup_first as u64);
        return Err(anyhow!(
            "输出缓冲要 {bytes} 字节（{w}×{h}，每个像素 {} 个 vec4），超过这块显卡单个缓冲绑定的上限 {limit} 字节：这个分辨率下这次最多能要 {most} 个灯组（请求了 {} 个），多出来的分几次渲",
            film.film_stride,
            film.num_lightgroups
        ));
    }
    Ok(bytes)
}

/// 北冥：上传之前查场景的一块缓冲放不放得下，`limit` 是设备单个存储缓冲绑定的上限。超了在这里报错：不查的话 wgpu 建缓冲时
/// 校验不过，默认的处理是 panic，常驻服务（`serve`）里连带把缓存的锁毒化，后面的请求全都失败。
pub fn storage_fits(what: &str, bytes: u64, limit: u64) -> Result<()> {
    if bytes > limit {
        return Err(anyhow!("场景的{what}要 {bytes} 字节，超过这块显卡单个缓冲绑定的上限 {limit} 字节：这个场景这块显卡装不下"));
    }
    Ok(())
}

/// 北冥：编译缓存（着色器模块、管线）最多留几条。常驻服务（`serve`）里每来一份没见过的材质函数代码或开关组合就多存
/// 一条，不封顶会一直涨。
const COMPILE_CACHE_MAX: usize = 64;

/// 北冥：编译结果的小缓存：先取，没有才构造；构造可能失败（编不出着色器模块、锁中毒）就原样把错误传出去，缓存里不留半成品，
/// 也不为一次没成功的构造清掉已有的条目。放满了才整体清空（取出去的句柄各自计数，正在用的不受影响，只是下次再编）。
fn cached_try<K: Eq + std::hash::Hash, V: Clone, E>(cache: &mut std::collections::HashMap<K, V>, key: K, make: impl FnOnce() -> Result<V, E>) -> Result<V, E> {
    if let Some(v) = cache.get(&key) {
        return Ok(v.clone());
    }
    let v = make()?;
    if cache.len() >= COMPILE_CACHE_MAX {
        cache.clear();
    }
    cache.insert(key, v.clone());
    Ok(v)
}

impl KernelFilm {
    /// 请求 `num_lightgroups` 个灯组的一次渲染的输出缓冲形状。
    pub fn new(num_lightgroups: u32) -> KernelFilm {
        KernelFilm { film_stride: (FILM_FIXED + num_lightgroups).next_multiple_of(FILM_STRIDE_ALIGN), film_lightgroup_first: FILM_FIXED, num_lightgroups, film_lightpath_first: 0 }
    }

    /// 北冥：同 `new`，另请求光路通道：那一块排在固定部分后面，灯组跟在它后面。
    pub fn with_light_paths(num_lightgroups: u32) -> KernelFilm {
        let first = FILM_FIXED + FILM_LIGHT_PATHS;
        KernelFilm { film_stride: (first + num_lightgroups).next_multiple_of(FILM_STRIDE_ALIGN), film_lightgroup_first: first, num_lightgroups, film_lightpath_first: FILM_FIXED }
    }
}

/// 北冥：像素滤波的重要性采样表（pathtrace.wgsl `KernelFilterTable`，全局参数末尾追加的一块）。表照 Cycles 的
/// scene/film.cpp 建（`pixel_filter::filter_table`），内核拿像素滤波的随机数查它（../../shaders/imaging.wgsl
/// `filter_table_read`）。`use_filter_table` 为 0 时不查表、像素内均匀抖动：这是盒式宽 1 与默认的样子（与 Cycles
/// 盒式宽 1 的表同分布：表在节点 j 上是 j/1022、最后一格是 0，最后一段把余下 1/1023 的随机数反着铺满 [0, 1]）。
#[repr(C)]
#[derive(Clone, Copy, Debug, PartialEq, bytemuck::Pod, bytemuck::Zeroable)]
pub struct KernelFilterTable {
    pub use_filter_table: u32,
    pub reserved0: u32,
    pub reserved1: u32,
    pub reserved2: u32,
    /// `FILTER_TABLE_SIZE` 个数，每个 vec4 装四个
    pub table: [[f32; 4]; crate::pixel_filter::FILTER_TABLE_SIZE / 4],
}

impl Default for KernelFilterTable {
    fn default() -> KernelFilterTable {
        bytemuck::Zeroable::zeroed()
    }
}

impl KernelFilterTable {
    /// 一次渲染的像素滤波：盒式宽 1 不查表（见上），其余照 Cycles 建表。`width` 是 Cycles 的滤波宽度（像素）
    pub fn new(kind: crate::pixel_filter::FilterType, width: f32) -> KernelFilterTable {
        if kind == crate::pixel_filter::FilterType::Box && width == 1.0 {
            return KernelFilterTable::default();
        }
        let t = crate::pixel_filter::filter_table(kind, width);
        KernelFilterTable { use_filter_table: 1, reserved0: 0, reserved1: 0, reserved2: 0, table: std::array::from_fn(|k| std::array::from_fn(|j| t[4 * k + j])) }
    }
}

/// 北冥：扩展参数块（pathtrace.wgsl `KernelN2Ext`，2 个 vec4 = 32B，后续按预留格启用不再改 `Params` 长度）。
#[repr(C)]
#[derive(Clone, Copy, Debug, PartialEq, bytemuck::Pod, bytemuck::Zeroable)]
pub struct KernelN2Ext {
    /// 场景里是否有可产生透明阴影衰减的光滑薄壁玻璃（非 0 时阴影射线走透明穿透，0 时实体玻璃走快路径阻挡）。
    pub has_thin_shadow: u32,
    /// 均质体积散射弹射上限。
    pub max_volume_bounce: u32,
    /// 世界体积槽位（`0xffffffff` 表示无）。
    pub world_volume: u32,
    /// 场景是否存在物体均质体积。
    pub has_object_volumes: u32,
    /// 场景是否存在透明闭包或含透明阴影的闭包组合图（非 0 时阴影射线走 Cycles 透明阴影穿透）。
    pub has_transparent_shadow: u32,
    /// 均质体积场景相机近裁面距离（`f32::to_bits`，与 Cycles `camera_sample_perspective` 近平面起点对齐；无均质体积时为 0）。
    pub cam_near_bits: u32,
    /// 北冥：关焦散（`CAUSTICS_OFF_REFLECTIVE`、`CAUSTICS_OFF_REFRACTIVE` 两位，0 两样都开，Cycles 的缺省）。render-pack 照请求或
    /// 场景包填；按它选编译开关 `caustics_reflective_off`、`caustics_refractive_off`（`FilmSwitches::of`），内核不读。
    pub caustics_off: u32,
    /// 北冥：世界（环境、背景）的灯组槽位加 1；0 是世界不进任何灯组。照场景包的 `world.group` 填（`Pack::world_lightgroup`）。
    pub world_lightgroup: u32,
}

/// 北冥：`KernelN2Ext::caustics_off` 的两位：关反射焦散（Cycles `caustics_reflective` 关）、关折射焦散（`caustics_refractive` 关）。
pub const CAUSTICS_OFF_REFLECTIVE: u32 = 1;
pub const CAUSTICS_OFF_REFRACTIVE: u32 = 2;

impl Default for KernelN2Ext {
    fn default() -> Self {
        Self { has_thin_shadow: 0, max_volume_bounce: 0, world_volume: u32::MAX, has_object_volumes: 0, has_transparent_shadow: 0, cam_near_bits: 0, caustics_off: 0, world_lightgroup: 0 }
    }
}

/// 北冥：自适应采样（pathtrace.wgsl `KernelAdaptive`，全局参数末尾追加的一块，1 个 vec4）。阈值与最少样本数照 Cycles 宿主一侧定
/// （`new`），检查点照 Cycles 排（`need_filter`）：`render_uploaded` 在检查点的样本之后依次调度判收敛与两趟扩张（film.wgsl 的
/// `adaptive_check`、`adaptive_filter_x`、`adaptive_filter_y`）。`film_adaptive_first` 是 0 时不开（`FilmSwitches::adaptive_sampling`），
/// 内核与加这一块之前逐字相同。
#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq, bytemuck::Pod, bytemuck::Zeroable)]
pub struct KernelAdaptive {
    /// 收敛的阈值，Cycles 内核的口径：界面上的噪声阈值乘 5。
    pub threshold: f32,
    /// 最少样本数。
    pub min_samples: u32,
    /// 自适应那两格在像素里的位置（film.wgsl 的 `FILM_ADAPTIVE_*`）；0：不开自适应采样。
    pub film_adaptive_first: u32,
    pub reserved: u32,
}

/// 北冥：Cycles 的 adaptive_step：每 16 个样本查一次（2 的幂，`need_filter` 按位与）。
pub const ADAPTIVE_STEP: u32 = 16;
/// 北冥：自适应那一块在每个像素里占几格（film.wgsl 的 `FILM_ADAPTIVE_AUX`、`FILM_ADAPTIVE_FILTER`）。
pub const FILM_ADAPTIVE: u32 = 2;

impl KernelAdaptive {
    /// 照 Cycles 的 `Integrator::get_adaptive_sampling`（scene/integrator.cpp:468-523；不分块、不放大降噪、不取样本子集）：`threshold` 是
    /// 界面上的噪声阈值（0：自动，取 max(0.001, 1 / 采样数)），`min_samples` 是界面上的最少样本数（0：自动，max(4, ⌈16 / 阈值^0.3⌉)），
    /// `spp` 是采样数。自适应那两格接在 `film` 的灯组后面，步长跟着放大（照旧取到 `FILM_STRIDE_ALIGN` 的倍数）。
    pub fn new(threshold: f32, min_samples: u32, spp: u32, film: &mut KernelFilm) -> KernelAdaptive {
        let threshold = if spp > 0 && threshold == 0.0 { (1.0 / spp as f32).max(0.001) } else { threshold };
        let min_samples = if threshold > 0.0 && min_samples == 0 { ((16.0 / threshold.powf(0.3)).ceil() as u32).max(4) } else { min_samples.max(4) };
        let first = film.film_lightgroup_first + film.num_lightgroups;
        film.film_stride = film.film_stride.max((first + FILM_ADAPTIVE).next_multiple_of(FILM_STRIDE_ALIGN));
        KernelAdaptive { threshold: threshold * 5.0, min_samples, film_adaptive_first: first, reserved: 0 }
    }

    /// Cycles 的 `AdaptiveSampling::need_filter`（integrator/adaptive_sampling.cpp:44-55）：样本号 `sample`（从 0 数）渲完之后要不要判收敛、
    /// 扩张。没开自适应采样时恒为假。
    pub fn need_filter(&self, sample: u32) -> bool {
        self.film_adaptive_first != 0 && sample > self.min_samples && (sample & (ADAPTIVE_STEP - 1)) == ADAPTIVE_STEP - 1
    }
}

#[repr(C)]
#[derive(Clone, Copy, bytemuck::Pod, bytemuck::Zeroable, Default)]
pub struct Params {
    pub cam_pos: [f32; 4],
    pub cam_fwd: [f32; 4],
    pub cam_right: [f32; 4],
    pub cam_up: [f32; 4],
    pub size: [u32; 4],
    pub counts: [u32; 4],
    pub env: [f32; 4],
    pub misc: [f32; 4],
    pub sky_color: [f32; 4],
    pub counts2: [u32; 4],   // directional lights (first in the light list), -, -, -
    pub time: [f32; 4],      // scene time (s), wetness, rain, -
    pub fog: [f32; 4],       // density at fog height (1/m), height falloff (1/m), fog height (m), start distance (m)
    pub fog_color: [f32; 4], // ambient inscattering radiance rgb, max opacity
    pub vol: [f32; 4],       // volumetric scattering albedo (0 = off), phase anisotropy, extinction scale in range, -
    pub vol2: [f32; 4],      // volumetric albedo tint rgb, range (m, 0 = unlimited)
    pub raster: [f32; 4],    // live primary visibility from the raster pass (1 = on), sub-pixel jitter x, y; ray tracing off (1)
    pub cache: [f32; 4],     // live radiance cache (1 = on), history cap in samples, history cap in frames, -
    pub motion: [f32; 4],    // live motion vectors: 1 = on, -, -, - (first dynamic triangle: group_first[1][0])
    /// First global triangle of each traversal group (`Prepared::groups`; group 4 = the first dynamic one). Hardware
    /// BLAS instances carry their group index, not this offset: instance custom data has only 24 bits (16.7 M).
    pub group_first: [[u32; 4]; 2],
    /// Light LOD (live; `emitter_lod`): reference position, d0 (0 = off).
    pub light_lod: [f32; 4],
    /// x: the emitter CDF's total without light LOD (camera-hit MIS weighs by power alone; = misc[1] when it is off);
    /// y: live emitter cull radius (lib.rs emitter_lod; 0 = off); z: the cull's reach inside the view cone (0 = none).
    pub emit_power: [f32; 4],
    /// Live emitter cull's view cone (lib.rs `EmitterCull`): the forward direction it was built for (xyz), the cosine
    /// of its half-angle (w).
    pub lod_view: [f32; 4],
    /// Light tree (`ltree`): -, its entry count (bits: the first moving emitter's entry), the probability of picking
    /// a moving emitter (their share of power), candidates at camera hits (0 = off).
    pub ltree: [f32; 4],
    /// Procedural geometry (F_PROC; scene::proc_data): -, object count, first record in `instances`, -.
    pub procs: [u32; 4],
    /// The sky's aerial perspective (F_AERIAL; `scene::aerial_params`): density multiple, Rayleigh scale, Mie scale, -.
    pub aerial: [f32; 4],
    /// three.js `scene.background` (F_BACKGROUND): its radiance, 1.
    pub background: [f32; 4],
    /// The live light tiles (pathtrace.wgsl "Light tiles"; live/frame.rs): 1 with the last frame's lists (0: none
    /// this frame), tiles a row, the grid's offset when they were built (x | y << 16), candidates a
    /// vertex the camera sees takes from its list beside the uniform ones (`live::LIST_CANDIDATES`; half past it).
    pub ltile: [u32; 4],
    /// The traced size the lists were built at, -, -.
    pub ltile2: [u32; 4],
    /// The camera the lists were built under (the last frame's): position (w = tan(fov / 2)), forward (w = aspect),
    /// right, up. A camera hit reads the list of the tile it was seen in then.
    pub lt_cam: [[f32; 4]; 4],
    /// Each table's first vec4 in the tables' heap (`heap::Table`'s order; `Uploaded::place`).
    pub table_first: [[u32; 4]; 3],
    /// Each stream's first word in the words' heap (`heap::Stream`'s order): the environment's CDF, the procedural
    /// data, the vertex colours, -.
    pub word_first: [u32; 4],
    /// The merged layout (`KernelBufs::place`): each of group 1's vec4 sections' first vec4 in the tail of its one
    /// buffer (the cache's values, the specular rays, the motion vectors, the direct light; the light lists), and
    /// the last four's lengths. As written: zeros (the kernel asks the buffers).
    pub live_first: [[u32; 4]; 2],
    pub live_len: [u32; 4],
    /// 北冥：末尾追加的四块（pathtrace.wgsl 同名）。已有的块长度冻结，要加东西就在末尾再追加自己的一整块。
    pub integrator: KernelIntegrator,
    pub film: KernelFilm,
    /// 北冥加的表的首地址（`heap::Table` 里排在上游 12 张之后的，`Uploaded::place`）：物体扩展表、图案节点表、
    /// 广义 Schlick 的两张能量表；后四格空闲。还没有的表是 0。
    pub table_first_ext: [[u32; 4]; 2],
    /// 北冥：像素滤波的表（`KernelFilterTable`），归成像一路。
    pub filter_table: KernelFilterTable,
    /// 北冥：N2 扩展块（`KernelN2Ext`），归 N2 节点图线（N2a 薄壁阴影 + N2c 体积预留）。
    pub n2: KernelN2Ext,
    /// 北冥：自适应采样（`KernelAdaptive`），归成像一路。着色器里这一格只在编译开关 `adaptive_sampling` 的变体里声明。
    pub adaptive: KernelAdaptive,
}

/// The acceleration structure's binding in the scene's group (trace_hw.wgsl `acc`): the last, after every buffer.
const ACC_BINDING: u32 = 19;

/// 北冥：三角形 BLAS 的顶点步长：BLAS 直接从内核的三角形顶点（`tri_verts`，每个顶点一行 vec4，第一行的 w 是三角形的标志位）建，
/// 驱动按 32 位浮点三分量只读每行前 12 字节，不另存一份顶点。
pub const BLAS_VERTEX_STRIDE: u64 = 16;

/// 北冥：新建的三角形 BLAS 分批建、批批压缩，一批不超过这么多个三角形（一个网格超过就单独一批，那一批按这个网格算）：没压缩的
/// 原件与建的临时缓冲只多出最大的那一批的量（668 万个三角形、181 个网格的场景，RTX 5090 上一批约 62 MB 原件加 14 MB 临时缓冲）。
pub const BLAS_BATCH_TRIS: u64 = 1 << 20;

/// What the kernel's bind group layouts follow: the device's traversal and binding layout, and whether group 1 has
/// the loop guard's count (`guard_room`).
#[derive(Clone, Copy, Debug)]
pub(crate) struct LayoutShape {
    pub hwrt: bool,
    pub merged: bool,
    pub uniform_tables: bool,
    /// No views of the tables' sections (`Gpu::whole_tables`).
    pub whole_tables: bool,
    pub guard: bool,
}

fn layout_entry(binding: u32, ty: wgpu::BindingType) -> wgpu::BindGroupLayoutEntry {
    wgpu::BindGroupLayoutEntry { binding, visibility: wgpu::ShaderStages::COMPUTE, ty, count: None }
}
fn storage_buffer(read_only: bool) -> wgpu::BindingType {
    wgpu::BindingType::Buffer { ty: wgpu::BufferBindingType::Storage { read_only }, has_dynamic_offset: false, min_binding_size: None }
}
const UNIFORM_BUFFER: wgpu::BindingType = wgpu::BindingType::Buffer { ty: wgpu::BufferBindingType::Uniform, has_dynamic_offset: false, min_binding_size: None };
fn float_texture(view_dimension: wgpu::TextureViewDimension) -> wgpu::BindingType {
    wgpu::BindingType::Texture { sample_type: wgpu::TextureSampleType::Float { filterable: true }, view_dimension, multisampled: false }
}
const ACCELERATION_STRUCTURE: wgpu::BindingType = wgpu::BindingType::AccelerationStructure { vertex_return: false };

/// The entries of the kernel's bind group layouts, the one place they are written: group 0 (the scene), group 1
/// (what the kernel writes). A test holds them to what every
/// variant of the kernel's source declares (`the_kernels_layouts_are_its_declarations`).
pub(crate) fn kernel_layout_entries(shape: LayoutShape) -> [Vec<wgpu::BindGroupLayoutEntry>; 2] {
    use crate::merged::{DEFERRED_BINDING, GUARD_BINDING, LISTS_BINDING, LIVE_BINDING, TABLE_VIEWS, UNIFORM_TABLES};
    let LayoutShape { hwrt, merged, uniform_tables, whole_tables, guard } = shape;
    let (read, write) = (storage_buffer(true), storage_buffer(false));
    // Group 0: the parameters; triangles and their attributes; the tables' heap, the words' heap; the dynamic
    // triangles' previous vertices; the texture pages and their sampler, the environment, the density grids' atlas
    // (a 1-cell texture in scenes without grids, whose kernel does not read it); the accumulation buffer.
    let mut scene = vec![
        layout_entry(0, UNIFORM_BUFFER),
        layout_entry(1, read),
        layout_entry(2, read),
        layout_entry(4, read),
        layout_entry(5, read),
        layout_entry(6, read),
        layout_entry(7, float_texture(wgpu::TextureViewDimension::D2Array)),
        layout_entry(8, wgpu::BindingType::Sampler(wgpu::SamplerBindingType::Filtering)),
        layout_entry(9, float_texture(wgpu::TextureViewDimension::D2)),
        layout_entry(10, float_texture(wgpu::TextureViewDimension::D3)),
        layout_entry(11, write),
    ];
    // Software traversal's trees.
    if !hwrt {
        scene.push(layout_entry(3, read));
    }
    // The tables the kernel reads at every hit or light, bound again as typed views of their sections (the merged
    // layout has no binding for them, nor has a device that reads them from the buffer whole), four of them uniform
    // copies where a driver needs it.
    if !merged && !whole_tables {
        let copied = |b: u32| uniform_tables && UNIFORM_TABLES.iter().any(|t| t.binding == b);
        scene.extend(TABLE_VIEWS.iter().map(|&(_, b)| layout_entry(b, if copied(b) { UNIFORM_BUFFER } else { read })));
    }
    if hwrt {
        scene.push(layout_entry(ACC_BINDING, ACCELERATION_STRUCTURE));
    }
    // Group 1: the raster pass's visibility; then, merged, the one buffer (`heap::Live`, the loop guard's count in
    // it); as written, the radiance cache's three, the light tiles' lists, the specular rays, the motion vectors, the
    // direct light, the pixels left for `finish`, and the loop guard's count where a kernel of this device may have
    // the guard (one without it does not name the binding).
    let mut live = vec![layout_entry(0, wgpu::BindingType::Texture { sample_type: wgpu::TextureSampleType::Uint, view_dimension: wgpu::TextureViewDimension::D2, multisampled: false })];
    if merged {
        live.push(layout_entry(LIVE_BINDING, write));
    } else {
        live.extend([1, 2, 3, 5, 6, 7].map(|b| layout_entry(b, write)));
        live.push(layout_entry(LISTS_BINDING, read));
        live.push(layout_entry(DEFERRED_BINDING, write));
        if guard {
            live.push(layout_entry(GUARD_BINDING, write));
        }
    }
    [scene, live]
}

/// A note for each uniform table that a scene has more entries of (`used`, merged.rs `UNIFORM_TABLES`' order) than
/// its array holds: the kernel reads the last entry for the rest.
pub(crate) fn uniform_overflow(used: [u64; 4]) -> Vec<String> {
    crate::merged::UNIFORM_TABLES
        .iter()
        .zip(used)
        .filter(|(t, used)| *used > t.len as u64)
        .map(|(t, used)| format!("uniform tables: the scene has {used} entries of `{}`, a uniform buffer holds {} (the rest read as the last one; THREERT_UNIFORM_TABLES=0 reads the tables' heap)", t.name, t.len))
        .collect()
}

/// The bytes of a table that its uniform copy takes: what both hold, in whole words (a copy's unit).
fn uniform_copy_bytes(table: u64, copy: u64) -> u64 {
    table.min(copy) & !3
}


/// What the scene bind group holds besides `Uploaded`'s buffers (`Gpu::rebind_scene` makes it again).
pub struct BindParts {
    pub nodes: wgpu::Buffer,
    pub tex_view: wgpu::TextureView,
    pub env_view: wgpu::TextureView,
    pub sampler: wgpu::Sampler,
    /// The density grids' atlas (binding 19), or the one-cell texture of a scene without grids.
    pub grid_view: wgpu::TextureView,
}

/// What the scene's bind group is made of (`Gpu::scene_bind_group`).
struct SceneBuffers<'a> {
    params: &'a wgpu::Buffer,
    verts: &'a wgpu::Buffer,
    attrs: &'a wgpu::Buffer,
    heap: &'a Heap<Table>,
    words: &'a Heap<Stream>,
    prev_verts: &'a wgpu::Buffer,
    film: &'a wgpu::Buffer,
    parts: &'a BindParts,
    accel: Option<&'a Accel>,
    uniform: Option<&'a [wgpu::Buffer; 4]>,
}

fn buffer_entry(binding: u32, b: &wgpu::Buffer) -> wgpu::BindGroupEntry<'_> {
    wgpu::BindGroupEntry { binding, resource: b.as_entire_binding() }
}

pub struct Uploaded {
    pub bg: wgpu::BindGroup,
    pub bg_parts: BindParts,
    /// The scene's tables (heap.rs): materials, lights, emitters, objects, instances, media and the rest, each a
    /// section that edits write in place (`Heap::write`) and grow (`Heap::grow`, then `Gpu::rebind_scene`).
    pub heap: Heap<Table>,
    /// The uniform tables (`Gpu::uniform_tables`): the uniform buffers the kernel reads four tables from (merged.rs
    /// `UNIFORM_TABLES`' order; `Gpu::sync_tables` copies their sections there each frame).
    pub uniform: Option<[wgpu::Buffer; 4]>,
    /// The trace's samples, a `Pixel` a pixel: the view's buffer (a live view's targets', an offline render's own:
    /// `film_buffer`). A handle of it here, for the scene's bind group, where the kernel's layout has it.
    pub film: wgpu::Buffer,
    pub params: wgpu::Buffer,
    /// Kernel specialisation for this scene (`Gpu::pipeline`).
    pub kernel: Kernel,
    /// Triangle vertices / shading attributes (posed models rewrite their ranges).
    pub verts: wgpu::Buffer,
    pub attrs: wgpu::Buffer,
    /// The dynamic triangles' (posed models, movable objects: the tail from `dynamic_first`) vertices of the previous
    /// frame, kernel layout: live motion vectors.
    pub prev_verts: wgpu::Buffer,
    pub dynamic_first: usize,
    pub accel: Option<Accel>,
    /// The density grids (the atlas the kernel reads), when the scene has any.
    pub grids: Option<GridsGpu>,
    /// Each medium's node (the media table's order).
    /// The scene has vertex colours (F_VCOLOR): three words per triangle in `words`.
    pub vcolors: bool,
    pub media_nodes: Vec<u32>,
    /// Per medium: its node is hidden (`set_medium_hidden`). The live view runs no media pass while all are.
    pub media_hidden: std::cell::RefCell<Vec<bool>>,
    /// The scene's 32-bit arrays (heap.rs `Stream`: the environment's CDF, the procedural region, the vertex colours),
    /// with the CDF's length and the region's words in use.
    pub words: Heap<Stream>,
    pub cdf_words: usize,
    pub region_words: usize,
    /// The environment map (`put_env` replaces it: a dynamic sky's sun moved, another sky).
    pub env_tex: wgpu::Texture,
    /// 北冥：运动模糊时这一份在处理器上的副本（`ShutterCopy`）：快门的下一步与它相同（只动了实例）就原位改
    /// （`Gpu::update_shutter_step`）。`upload` 不留它（不开快门的渲染不多占内存），开快门的调用方自己填；None 时各步都整份重传。
    pub shutter: Option<ShutterCopy>,
}

impl Uploaded {

    /// Where the kernel finds each table and stream (`Params::table_first`, `word_first`): written with the
    /// parameters, every time (a section that grew moves those after it).
    pub fn place(&self, p: &mut Params) {
        let first = self.heap.firsts();
        p.table_first = std::array::from_fn(|k| std::array::from_fn(|j| first.get(k * 4 + j).copied().unwrap_or(0)));
        p.table_first_ext = [[0; 4]; 2];
        for (k, &slot) in crate::heap::EXT_SLOTS.iter().enumerate() {
            p.table_first_ext[slot / 4][slot % 4] = first[12 + k];
        }
        let first = self.words.firsts();
        p.word_first = std::array::from_fn(|k| first.get(k).copied().unwrap_or(0));
    }
}

/// The density grids' texel: four half floats (filterable, and a storage texture's format in WebGPU's core).
pub const GRID_FORMAT: wgpu::TextureFormat = wgpu::TextureFormat::Rgba16Float;

fn grid_texture(d: &wgpu::Device, label: &str, dims: [u32; 3], written: bool) -> wgpu::Texture {
    d.create_texture(&wgpu::TextureDescriptor {
        label: Some(label),
        size: wgpu::Extent3d { width: dims[0], height: dims[1], depth_or_array_layers: dims[2] },
        mip_level_count: 1,
        sample_count: 1,
        dimension: wgpu::TextureDimension::D3,
        format: GRID_FORMAT,
        usage: wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST | wgpu::TextureUsages::COPY_SRC | if written { wgpu::TextureUsages::STORAGE_BINDING } else { wgpu::TextureUsages::empty() },
        view_formats: &[],
        texture_binding_view_dimension: None,
    })
}

/// Density grids (ROADMAP § 6 step 5b): field A of every grid in one 3D texture, stacked along z (the kernel's binding
/// 19, `vgrid`).
pub struct GridsGpu {
    atlas: wgpu::Texture,
}

/// A grid's data (four f32 a cell) as the atlas's half floats.
fn grid_halves(data: &[f32]) -> Vec<half::f16> {
    data.iter().map(|&v| half::f16::from_f32(v.clamp(-65504.0, 65504.0))).collect()
}

/// Hardware acceleration structures: one BLAS per non-empty traversal group, one TLAS over them (its instances keep
/// their BLASes).
pub struct Accel {
    pub tlas: wgpu::Tlas,
    /// The TLAS index of model instance 0 (the traversal groups' instances come first).
    pub inst_base: usize,
    /// The build's triangle BLAS bytes per triangle (the driver's sizes): edits' memory estimates (live/mod.rs `room_stats`).
    pub blas_per_tri: f64,
    /// The TLAS index of the first procedural object's instance (after the model instances; each has its own AABB
    /// BLAS, which its TLAS instance keeps).
    pub proc_base: usize,
}

/// 北冥：一个实例共用的网格的 BLAS 各段：（首个三角形在池里的下标，三角形数，是否不透明）：不透明的一段在前，镂空的在后，空的不要。
fn mesh_parts(m: &crate::scene::InstMesh) -> Vec<(u32, u32, bool)> {
    [(m.first, m.opaque, true), (m.first + m.opaque, m.count - m.opaque, false)].into_iter().filter(|p| p.1 > 0).collect()
}

/// 北冥：一段三角形（不带下标、顶点挨着排）的 BLAS 尺寸描述。
fn blas_size(vertex_count: u32, opaque: bool) -> wgpu::BlasTriangleGeometrySizeDescriptor {
    wgpu::BlasTriangleGeometrySizeDescriptor {
        vertex_format: wgpu::VertexFormat::Float32x3,
        vertex_count,
        index_format: None,
        index_count: None,
        flags: if opaque { wgpu::AccelerationStructureGeometryFlags::OPAQUE } else { wgpu::AccelerationStructureGeometryFlags::empty() },
    }
}

/// A TLAS instance transform: the world matrix's first three rows.
/// TLAS mask of an instance: 1 casts shadows, 2 does not, 0 a hidden instance of an instanced object (no ray sees it).
pub fn instance_mask(cast_shadow: bool, hidden: bool) -> u8 {
    if hidden {
        0
    } else if cast_shadow {
        1
    } else {
        2
    }
}

/// The kernel's files, one module in this order (pathtrace.wgsl's head says what each holds and names the `@if` flags).
/// What more than one shader reads or writes, declared once: a file of the kernel, of the particle passes and of
/// the live passes (live/targets.rs `live_source`).
const RECORDS: &str = include_str!("../shaders/records.wgsl");

/// (pathtrace.wgsl first: a module's imports and directives come before its declarations.)
/// 北冥：内核主体按阶段分成了几个文件（pathtrace.wgsl 的开头列着哪个阶段在哪个文件）。
const KERNEL_FILES: [&str; 17] = [
    include_str!("../shaders/pathtrace.wgsl"),
    RECORDS,
    include_str!("../shaders/sample.wgsl"),
    // 北冥：照 Cycles 移植的哈希函数（像素种子用）
    include_str!("../shaders/hash.wgsl"),
    include_str!("../shaders/intersect.wgsl"),
    include_str!("../shaders/trace_hw.wgsl"),
    include_str!("../shaders/shader.wgsl"),
    include_str!("../shaders/closure.wgsl"),
    include_str!("../shaders/light.wgsl"),
    include_str!("../shaders/volume.wgsl"),
    include_str!("../shaders/integrator.wgsl"),
    include_str!("../shaders/film.wgsl"),
    // 北冥：照 Cycles 移植的 GGX 金属闭包与矩形面光采样（原文件在 beiming/sources/core/shaders/，仓库里只此一份）
    include_str!("../../shaders/microfacet.wgsl"),
    include_str!("../../shaders/util.wgsl"),
    include_str!("../../shaders/area_light.wgsl"),
    include_str!("../../shaders/ggx_tables.wgsl"),
    // 北冥：照 Cycles 移植的像素滤波查表与贡献的夹取
    include_str!("../../shaders/imaging.wgsl"),
];

/// 北冥：照 Cycles 移植的次表面散射、半透漫射与均质体积核心数学，仅在 `n2_subsurface`（`F_SUBSURFACE`）或
/// `n2_vol_homo`（`F_VOL_HOMO`）变体拼入，避免非对应变体在 Metal/SPIR-V 编译期解析与优化无用函数。
const SSS: &str = include_str!("../../shaders/sss.wgsl");

/// 北冥：照 Cycles 移植的材质节点数学。不在 `KERNEL_FILES` 里：只拼进带节点图的内核（`Kernel::graph_functions`）。
const SVM: &str = include_str!("../../shaders/svm.wgsl");

/// 北冥：照 Cycles 移植的自适应采样的判据与扩张。不在 `KERNEL_FILES` 里：只拼进 `adaptive_sampling` 的变体，没开的内核逐字不变。
const ADAPTIVE: &str = include_str!("../../shaders/adaptive.wgsl");

/// 北冥：关焦散用的共享函数（带开关的薄玻璃菲涅耳）。不在 `KERNEL_FILES` 里：只拼进 `caustics_reflective_off`、
/// `caustics_refractive_off` 的变体，开着焦散的内核逐字不变。
const CAUSTICS: &str = include_str!("../../shaders/caustics.wgsl");

/// 把 `code` 换进 `src` 里一对 `// @<marker>-begin`、`// @<marker>-end` 标记之间（标记连同中间的原文一起换掉）；`code` 是空的就不动。
fn splice(src: &str, marker: &str, code: &str) -> Result<String> {
    if code.is_empty() {
        return Ok(src.to_string());
    }
    let (begin, end) = (format!("// @{marker}-begin"), format!("// @{marker}-end"));
    let (head, rest) = src.split_once(&begin).ok_or_else(|| anyhow!("内核模板里没有 `{begin}` 标记，材质函数无处可拼"))?;
    let (_, tail) = rest.split_once(&end).ok_or_else(|| anyhow!("内核模板里 `{begin}` 之后没有 `{end}` 标记，材质函数收不了尾"))?;
    Ok(format!("{head}{code}{tail}"))
}

/// 内核模板拼进一个场景自己的代码之后的源码：三种函数、材质值节点图与多闭包组合图/精简阴影图。
pub(crate) fn kernel_source(template: &str, k: &Kernel) -> Result<String> {
    let src = splice(&splice(&splice(template, "material-functions", &k.functions)?, "volume-functions", &k.volume_functions)?, "geometry-functions", &k.geometry_functions)?;
    let src = splice(&splice(&src, "node-graph-functions", &k.graph_functions)?, "node-graph-dispatch", &k.graph_dispatch)?;
    let src = splice(&src, "thin-shadow-graph-dispatch", &k.thin_shadow_graph_dispatch)?;
    let src = splice(&splice(&src, "closure-graph-functions", &k.closure_graph_functions)?, "closure-graph-dispatch", &k.closure_graph_dispatch)?;
    splice(&src, "shadow-graph-dispatch", &k.shadow_graph_dispatch)
}

/// The kernel's source: its files as one WESL module, every device's and scene's variant in it under `@if`.
pub fn kernel_template() -> String {
    KERNEL_FILES.join("\n")
}

/// 北冥：去掉着色器源码里的注释（`//` 到行尾，`/* */` 可以嵌套），换行留着。按源码文本查写法的几条测试与 `check_wgsl` 先过这一道：
/// 被注释掉的语句不算在，夹在名字与括号之间的注释也挡不住匹配。
#[cfg(any(test, not(target_arch = "wasm32")))]
pub(crate) fn without_comments(src: &str) -> String {
    let (mut out, mut depth, mut line) = (String::with_capacity(src.len()), 0usize, false);
    let mut it = src.chars().peekable();
    while let Some(c) = it.next() {
        let next = it.peek().copied();
        if line {
            line = c != '\n';
        } else if c == '/' && next == Some('*') {
            depth += 1;
            it.next();
            continue;
        } else if depth > 0 {
            if c == '*' && next == Some('/') {
                depth -= 1;
                it.next();
                continue;
            }
        } else if c == '/' && next == Some('/') {
            line = true;
            it.next();
            continue;
        }
        if c == '\n' || !(line || depth > 0) {
            out.push(c);
        }
    }
    out
}

/// What a kernel is compiled for (pathtrace.wgsl's head names the flags): the device's traversal, switches, binding
/// layout and loop guard, and the scene's features that change the kernel's declarations (`F_SOURCE`; the others
/// switch code under `override FEAT`).
#[derive(Clone, Copy, Debug, Default)]
pub struct KernelVariant {
    pub hwrt: bool,
    pub switches: KernelSwitches,
    /// The scene's features: `F_SOURCE`'s are flags.
    pub features: u32,
    /// The merged layout (merged.rs).
    pub merged: bool,
    /// Four tables in uniform buffers (merged.rs `UNIFORM_TABLES`; `GpuOptions::uniform_tables`). Never with `merged`.
    pub uniform_tables: bool,
    /// The seven typed tables read from the tables' buffer whole, as the merged layout reads them, with the layout as
    /// written otherwise (`GpuOptions::table_views`). Never with `uniform_tables`.
    pub whole_tables: bool,
    /// The loop guard's limit, in a kernel with the guard (`loop_guard_of`, `guard_loops`).
    pub guard: Option<u32>,
    /// 北冥：这次渲染要辅助层（编译开关 `aux`）：多一个入口 `AUX_ENTRY`（辅助样本），颜色样本数覆盖率。没有它时颜色内核里
    /// 没有这两样（每个颜色样本读辅助那一格、入口里按 `pass_kind` 分支，英伟达显卡上稳态慢 4% 到 5%）。
    pub aux: bool,
    /// 北冥：这次渲染查像素滤波表（编译开关 `pixel_filter`，`KernelFilterTable::use_filter_table`）。没有它时相机射线的像素内
    /// 偏移就是像素滤波的两个随机数本身（盒式宽 1），内核与没有这一项时逐字相同。
    pub pixel_filter: bool,
    /// 北冥：这次渲染照 Cycles 的口径夹取（编译开关 `sample_clamp`，`KernelIntegrator` 的两个夹取上限有一个不是 0）。没有它时
    /// 内核里没有 Cycles 的夹取，与没有这一项时逐字相同。
    pub sample_clamp: bool,
    /// 北冥：这次渲染请求了光路通道（编译开关 `light_passes`，`KernelFilm::film_lightpath_first` 不是 0）：与颜色、灯组、降噪特征
    /// 在同一趟里出图，每次贡献另按光路分进光路通道那一块，相机首次命中处写三类表面颜色。第一次散射份额不读 `bs.eval`（见
    /// `integrator.wgsl`），保留 `surface_shader_bsdf_sample_closure` 与关闭开关时完全一致的死代码消除与乘加融合，颜色逐位相同。
    /// 没有它时内核里没有光路通道的几样，与没有这一项时逐字相同。
    pub light_passes: bool,
    /// 北冥：三角形属性按完整的存法读，不看特性（`Kernel::compact_attrs`：场景有拼进内核的体积函数、几何函数时）。
    pub full_attrs: bool,
    /// 北冥：这次渲染开了自适应采样（编译开关 `adaptive_sampling`，`KernelAdaptive::film_adaptive_first` 不是 0）：拼进
    /// `../../shaders/adaptive.wgsl`，多三个入口 `ADAPTIVE_ENTRIES`，颜色样本先看收敛标记。没有它时内核与没有这一项时逐字相同。
    pub adaptive_sampling: bool,
    /// 北冥：这次渲染照 Cycles 关反射焦散、关折射焦散（编译开关 `caustics_reflective_off`、`caustics_refractive_off`，
    /// `KernelN2Ext::caustics_off` 的两位）：射线上一次散射是漫反射时，光泽反射一类、折射一类的闭包不建（shader.wgsl）。
    /// 两样都开着时内核与没有这两项时逐字相同。
    pub caustics_reflective_off: bool,
    pub caustics_refractive_off: bool,
}

/// 北冥：一次渲染按全局参数决定的七个编译开关（`KernelVariant` 的 `aux`、`pixel_filter`、`sample_clamp`、`light_passes`、
/// `adaptive_sampling`、`caustics_reflective_off`、`caustics_refractive_off`）。不是显卡的开关：管线与着色器按它分开缓存。请求了光路通道时在同一个管线里一趟同时写出颜色与光路通道（不再跑第二趟）。
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
pub struct FilmSwitches {
    pub aux: bool,
    pub pixel_filter: bool,
    pub sample_clamp: bool,
    pub light_passes: bool,
    pub adaptive_sampling: bool,
    pub caustics_reflective_off: bool,
    pub caustics_refractive_off: bool,
}

impl FilmSwitches {
    /// 这次渲染的参数要哪几个开关；`aux`：要不要辅助层
    pub fn of(p: &Params, aux: bool) -> FilmSwitches {
        FilmSwitches {
            aux,
            pixel_filter: p.filter_table.use_filter_table != 0,
            sample_clamp: p.integrator.sample_clamp_direct != 0.0 || p.integrator.sample_clamp_indirect != 0.0,
            light_passes: p.film.film_lightpath_first != 0,
            adaptive_sampling: p.adaptive.film_adaptive_first != 0,
            caustics_reflective_off: (p.n2.caustics_off & CAUSTICS_OFF_REFLECTIVE) != 0,
            caustics_refractive_off: (p.n2.caustics_off & CAUSTICS_OFF_REFRACTIVE) != 0,
        }
    }
}

/// 北冥：内核的两个入口：颜色样本（每个变体都有）；辅助样本（只在 `KernelVariant::aux` 的变体里）。
pub const COLOR_ENTRY: &str = "main";
pub const AUX_ENTRY: &str = "aux_sample";
/// 北冥：自适应采样的三个入口（只在 `KernelVariant::adaptive_sampling` 的变体里），检查点上依次调度：判收敛、横向扩张、纵向扩张。
pub const ADAPTIVE_ENTRIES: [&str; 3] = ["adaptive_check", "adaptive_filter_x", "adaptive_filter_y"];

impl KernelVariant {
    /// A device's traversal and switches, a scene's features; the layout as written, no guard.
    pub fn new(hwrt: bool, switches: KernelSwitches, features: u32) -> KernelVariant {
        KernelVariant { hwrt, switches, features, ..Default::default() }
    }

    /// The flags of the kernel's conditional translation (pathtrace.wgsl's head).
    pub fn flags(&self) -> [(&'static str, bool); 23] {
        let k = &self.switches;
        [
            ("hwrt", self.hwrt),
            ("strict", k.strict),
            ("cutout_lite", k.cutout_lite >= 1),
            ("cutout_lite2", k.cutout_lite >= 2),
            ("last_direct", k.last_direct),
            ("last_sun", k.last_sun),
            ("light_pick", k.light_pick),
            ("merged", self.merged),
            ("uniform_tables", self.uniform_tables),
            ("whole_tables", self.whole_tables),
            ("guard", self.guard.is_some()),
            ("aux", self.aux),
            ("pixel_filter", self.pixel_filter),
            ("sample_clamp", self.sample_clamp),
            ("light_passes", self.light_passes),
            ("n2_closures", (self.features & (F_TRANSMISSION | F_SUBSURFACE | F_CLOSURE_GRAPH)) != 0),
            ("n2_subsurface", (self.features & F_SUBSURFACE) != 0),
            ("n2_vol_homo", (self.features & F_VOL_HOMO) != 0),
            ("compact_attrs", compact_attrs(self.features) && !self.full_attrs),
            ("toon_closure", (self.features & F_TOON) != 0),
            ("adaptive_sampling", self.adaptive_sampling),
            ("caustics_reflective_off", self.caustics_reflective_off),
            ("caustics_refractive_off", self.caustics_refractive_off),
        ]
    }

    /// The numbers the variant is compiled for, WESL constants (`import constants::`): the uniform tables' lengths
    /// (`UT_<table>`), the loop guard's count's words and its limit.
    pub fn constants(&self) -> Vec<(String, u32)> {
        use crate::merged::{GUARD_WORDS, UNIFORM_TABLES};
        let mut out = vec![];
        if self.uniform_tables {
            out.extend(UNIFORM_TABLES.iter().map(|t| (format!("UT_{}", t.name.to_uppercase()), t.len)));
        }
        if self.merged || self.guard.is_some() {
            out.push(("GUARD_WORDS".into(), GUARD_WORDS));
        }
        if let Some(n) = self.guard {
            out.push(("LOOP_GUARD_LIMIT".into(), n));
        }
        out
    }
}

/// A kernel's WGSL: `src` (the template, the scene's functions spliced in) for a variant: WESL's conditional
/// translation for its flags, with its constants, then the loop guard if it has one (`guard_loops`).
pub fn kernel_wgsl(src: &str, v: &KernelVariant) -> String {
    try_kernel_wgsl(src, v).unwrap_or_else(|e| panic!("{e}"))
}

/// `kernel_wgsl`, saying what did not compile instead of panicking (a scene's own functions are a game's code).
pub fn try_kernel_wgsl(src: &str, v: &KernelVariant) -> Result<String, String> {
    assert!(!(v.merged && v.uniform_tables), "the uniform tables are never in the merged layout");
    assert!(!(v.whole_tables && v.uniform_tables), "the uniform tables are copies of views the kernel reading the tables whole does not have");
    let mut src = std::borrow::Cow::Borrowed(src);
    if (v.features & (F_SUBSURFACE | F_VOL_HOMO)) != 0 {
        src = format!("{src}\n{SSS}").into();
    }
    if v.adaptive_sampling {
        src = format!("{src}\n{ADAPTIVE}").into();
    }
    if v.caustics_reflective_off || v.caustics_refractive_off {
        src = format!("{src}\n{CAUSTICS}").into();
    }
    let mut out = try_wesl_wgsl(&src, &v.flags(), &v.constants())?;
    if v.guard.is_some() {
        guard_loops(&mut out);
    }
    Ok(out.to_string())
}

/// A scene's functions as packages built before the kernel was WESL (#70) carry them: the scene library's hash
/// (packages/scene/src/materials.ts `std_hash`, `std_hash3`) was `a * b ^ c * d`, which naga took and WESL, by the
/// specification's grammar (a bitwise operator's operands are unary), does not. Those packages keep the old library
/// in their bundles, so the two expressions are parenthesised here as the library now writes them, in the order naga
/// read them: the same hash, the same picture. Anything else is left as it is.
pub fn legacy_wgsl(code: String) -> String {
    const OLD: [(&str, &str); 2] = [
        (
            "std_pcg(bitcast<u32>(x) * 73856093u ^ bitcast<u32>(y) * 19349663u ^ bitcast<u32>(z) * 83492791u)",
            "std_pcg((bitcast<u32>(x) * 73856093u) ^ (bitcast<u32>(y) * 19349663u) ^ (bitcast<u32>(z) * 83492791u))",
        ),
        (
            "let v = bitcast<u32>(x) * 73856093u ^ bitcast<u32>(y) * 19349663u ^ bitcast<u32>(z) * 83492791u;",
            "let v = (bitcast<u32>(x) * 73856093u) ^ (bitcast<u32>(y) * 19349663u) ^ (bitcast<u32>(z) * 83492791u);",
        ),
    ];
    if !OLD.iter().any(|(old, _)| code.contains(old)) {
        return code;
    }
    OLD.iter().fold(code, |c, (old, new)| c.replace(old, new))
}

/// `src` through wesl-rs (WESL's reference compiler in Rust): conditional translation for `flags`, imports of the
/// `constants` package from `constants`. Every flag the source names must be given (one that is not is an error, not
/// off), and every constant it imports.
pub fn wesl_wgsl(src: &str, flags: &[(&str, bool)], constants: &[(String, u32)]) -> wesl::syntax::TranslationUnit {
    try_wesl_wgsl(src, flags, constants).unwrap_or_else(|e| panic!("{e}"))
}

/// `wesl_wgsl`, with what did not compile as an error.
pub fn try_wesl_wgsl(src: &str, flags: &[(&str, bool)], constants: &[(String, u32)]) -> Result<wesl::syntax::TranslationUnit, String> {
    use wesl::{syntax::ModulePath, CompileOptions, Feature, Features};
    let mut features = Features { default: Feature::Error, ..Default::default() };
    for &(name, on) in flags {
        features.set(name, on);
    }
    let constants = constants.iter().map(|(name, n)| format!("public const {name} = {n}u;\n")).collect();
    let resolver = KernelResolver { src, constants };
    let options = CompileOptions { imports: true, condcomp: true, strip: false, validate: false, sourcemap: false, mangler: wesl::ManglerKind::None, features, ..Default::default() };
    let path: ModulePath = "package::kernel".parse().expect("a module path");
    wesl::compile(&path, &options, &resolver).map(|r| r.syntax).map_err(|e| format!("the kernel's WESL: {e}"))
}

/// The modules a kernel's WESL sees: itself, and WESL's `constants` package (`wesl_wgsl`).
struct KernelResolver<'a> {
    src: &'a str,
    constants: String,
}

impl wesl::resolver::Resolver for KernelResolver<'_> {
    fn resolve_source<'a>(&'a self, path: &wesl::syntax::ModulePath) -> Result<std::borrow::Cow<'a, str>, wesl::error::ResolveError> {
        use wesl::syntax::PathOrigin;
        match &path.origin {
            PathOrigin::Package(p) if p == "constants" => Ok(std::borrow::Cow::Borrowed(&self.constants)),
            PathOrigin::Absolute if path.components == ["kernel"] => Ok(std::borrow::Cow::Borrowed(self.src)),
            _ => Err(wesl::error::ResolveError::ModuleNotFound(path.clone(), "the kernel imports nothing but `constants`".into())),
        }
    }
}

/// The loop guard (docs/RUNTIME.md "The engine in a browser"): every `loop`, `for` and `while` of a variant, the
/// scene's functions' too, begins with `if (loop_guard()) { break; }` (pathtrace.wgsl declares `loop_guard`, under
/// `@if(guard)`). A pass over the variant's syntax tree, as a compiler instruments code: the tree knows what a loop
/// and its body are, so nothing the text says (comments, strings, a loop without braces) can mislead it.
/// A `for` loop that ends by its own count: `for (var i = N; i < M; i++)` (or `<=`), N and M integer literals, whose
/// body does not assign `i`. The guard leaves it out, as Tint's PreventInfiniteLoops leaves loops it can prove finite.
fn counted(f: &wesl::syntax::ForStatement) -> bool {
    let (Some(init), Some(cond), Some(update)) = (&f.initializer, &f.condition, &f.update) else { return false };
    let lit = |t: &str| {
        let t = t.trim().trim_end_matches(['u', 'i']);
        !t.is_empty() && t.bytes().all(|c| c.is_ascii_digit())
    };
    let init = init.to_string();
    let Some((name, start)) = init.trim().trim_end_matches(';').strip_prefix("var ").and_then(|r| r.split_once('=')) else { return false };
    let name = name.split(':').next().unwrap_or("").trim();
    let cond = cond.to_string();
    let bound = cond.trim().trim_start_matches('(').trim_end_matches(')').strip_prefix(name).map(str::trim_start).and_then(|r| r.strip_prefix("<=").or_else(|| r.strip_prefix('<')));
    if name.is_empty() || !lit(start) || !bound.is_some_and(lit) || update.to_string().trim().trim_end_matches(';') != format!("{name}++") {
        return false;
    }
    // Not assigned in the body: `name` as an identifier followed by `=` (not `==`), `op=`, `++` or `--`.
    let b = f.body.to_string();
    let bytes = b.as_bytes();
    let ident = |c: u8| c.is_ascii_alphanumeric() || c == b'_';
    !b.match_indices(name).any(|(k, _)| {
        let before = k.checked_sub(1).map(|p| bytes[p]);
        let after = b[k + name.len()..].trim_start();
        before.is_none_or(|c| !ident(c) && c != b'.') && !after.starts_with(|c: char| c.is_ascii_alphanumeric() || c == '_')
            && (after.starts_with("++") || after.starts_with("--") || (after.starts_with('=') && !after.starts_with("==")) || ["+=", "-=", "*=", "/=", "%=", "&=", "|=", "^=", "<<=", ">>="].iter().any(|op| after.starts_with(op)))
    })
}

pub fn guard_loops(tu: &mut wesl::syntax::TranslationUnit) {
    use wesl::syntax::{CompoundStatement, GlobalDeclaration, Statement, StatementNode};
    fn body(b: &mut CompoundStatement, guard: &StatementNode) {
        for s in b.statements.iter_mut() {
            statement(s, guard);
        }
    }
    fn opened(b: &mut CompoundStatement, guard: &StatementNode) {
        body(b, guard);
        b.statements.insert(0, guard.clone());
    }
    fn statement(s: &mut StatementNode, guard: &StatementNode) {
        match s.node_mut() {
            Statement::Compound(c) => body(c, guard),
            Statement::If(i) => {
                body(&mut i.if_clause.body, guard);
                for e in i.else_if_clauses.iter_mut() {
                    body(&mut e.body, guard);
                }
                if let Some(e) = i.else_clause.as_mut() {
                    body(&mut e.body, guard);
                }
            }
            Statement::Switch(sw) => sw.clauses.iter_mut().for_each(|c| body(&mut c.body, guard)),
            Statement::Loop(l) => {
                opened(&mut l.body, guard);
                if let Some(c) = l.continuing.as_mut() {
                    body(&mut c.body, guard);
                }
            }
            Statement::For(f) if counted(f) => body(&mut f.body, guard),
            Statement::For(f) => opened(&mut f.body, guard),
            Statement::While(w) => opened(&mut w.body, guard),
            _ => {}
        }
    }
    let guard: Statement = "if (loop_guard()) { break; }".parse().expect("the guard's statement");
    let guard = StatementNode::from(guard);
    for d in tu.global_declarations.iter_mut() {
        if let GlobalDeclaration::Function(f) = d.node_mut() {
            body(&mut f.body, &guard);
        }
    }
}

/// The loop guard's limit for every kernel, if one is set (`guard_loops`: every loop of a kernel bounded, so a
/// dispatch ends whatever the data): THREERT_LOOP_GUARD=<iterations an invocation> natively, where a kernel is
/// otherwise as written; always in a browser, where a dispatch that does not end is the player's whole GPU.
pub fn loop_guard() -> Option<u32> {
    loop_guard_of(false)
}

/// The loop guard's limit for a kernel with units or without (`F_UNITS`). A kernel with units has the guard natively
/// too, at the browser's limit, unless THREERT_LOOP_GUARD=0: its second level is the traversal that has run least,
/// and what it walks is rewritten by edits while it runs. A kernel without units is as `loop_guard` says: natively,
/// with nothing set, the source as written.
pub fn loop_guard_of(units: bool) -> Option<u32> {
    let page = LOOP_GUARD.load(std::sync::atomic::Ordering::Relaxed);
    let var = std::env::var("THREERT_LOOP_GUARD").ok().and_then(|v| v.parse::<u32>().ok());
    guard_limit(page, var, units, cfg!(target_arch = "wasm32"))
}

/// `loop_guard_of`, of what was set: by a page (0: nothing), by the environment (Some(0): off), and where.
fn guard_limit(page: u32, var: Option<u32>, units: bool, browser: bool) -> Option<u32> {
    match (page, var) {
        (n, _) if n > 0 => Some(n),
        (_, Some(0)) => None,
        (_, Some(n)) => Some(n),
        (_, None) => (units || browser).then_some(1 << 16),
    }
}

/// The loop guard's limit as a page set it (0: not set), before the GPU is opened: a browser has no environment.
static LOOP_GUARD: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);

/// Sets the loop guard's limit (a page's first runs of a new kernel take a low one); 0 leaves it as it is. Before
/// `Gpu::new_async`: the limit is in the kernels' source.
pub fn set_loop_guard(limit: u32) {
    if limit > 0 {
        LOOP_GUARD.store(limit, std::sync::atomic::Ordering::Relaxed);
    }
}

/// Whether a device's layout as written has the guard's count (group 1, `merged::GUARD_BINDING`; `KernelBufs::guard`):
/// when a kernel of it may have the guard. Under software traversal that is unless THREERT_LOOP_GUARD=0, a scene's
/// first unit bringing the guard with it; under hardware traversal, when a limit is set.
fn guard_room(hwrt: bool) -> bool {
    loop_guard_of(!hwrt).is_some()
}

/// What a host decides about a device before it is opened (`Gpu::new_with`). `Gpu::new` takes it from the environment
/// (`from_env`), where every platform but Android gets `default()`: the device, its layout and its kernels as they
/// are without any of this. What a phone's GPU needed and why: docs/RUNTIME.md "Android (Adreno)".
#[derive(Clone, Debug, Default, PartialEq)]
pub struct GpuOptions {
    /// The kernel's bounded tables (texture pages, objects, instances, media) as uniform buffers instead of storage
    /// buffers (merged.rs `UNIFORM_TABLES`). None: where a driver needs it, which is Android. Never with the merged
    /// layout, whose tables are one buffer of its own.
    pub uniform_tables: Option<bool>,
    /// The seven tables the kernel reads at every hit or light (materials, lights, emitters, texture rects, objects,
    /// instances, media) as views of their sections, each a binding of its own (merged.rs `TABLE_VIEWS`), or read from
    /// the tables' buffer whole by the offsets in the parameters, as the merged layout reads them. None: views, but on
    /// Android: Adreno 740's driver read the views wrong (docs/RUNTIME.md "Android"). Without views there are no
    /// uniform tables either.
    pub table_views: Option<bool>,
    /// A directory to keep compiled pipelines in between runs (pipeline_cache.rs). None: nothing is kept.
    pub pipeline_cache: Option<std::path::PathBuf>,
    pub kernel: KernelSwitches,
}

impl GpuOptions {
    /// THREERT_UNIFORM_TABLES=1|0, THREERT_PIPELINE_CACHE=<directory>, and the
    /// kernel's switches (`KernelSwitches::from_env`).
    pub fn from_env() -> GpuOptions {
        Self::from_vars(&|name| std::env::var(name).ok(), cfg!(target_os = "android"))
    }

    /// `from_env`, of these variables on this platform.
    fn from_vars(var: &dyn Fn(&str) -> Option<String>, android: bool) -> GpuOptions {
        GpuOptions {
            uniform_tables: var("THREERT_UNIFORM_TABLES").map(|v| v == "1"),
            table_views: var("THREERT_TABLE_VIEWS").map(|v| v == "1"),
            pipeline_cache: var("THREERT_PIPELINE_CACHE").filter(|d| !d.is_empty()).map(std::path::PathBuf::from),
            kernel: KernelSwitches::from_vars(var, android),
        }
    }

    /// Whether the kernel reads its tables from views of their sections: as asked, else everywhere but Android; never
    /// in the merged layout.
    fn table_views_on(&self, merged: bool, android: bool) -> bool {
        !merged && self.table_views.unwrap_or(!android)
    }

    /// Whether the device has the uniform tables (copies of four of the views): as asked, else on Android; only with
    /// the views.
    fn uniform_tables_on(&self, merged: bool, android: bool) -> bool {
        self.table_views_on(merged, android) && self.uniform_tables.unwrap_or(android)
    }
}

/// The kernel's switches: changes to its source for a GPU that the source as written is wrong or too slow on. Each
/// is a flag of the kernel's conditional translation (`KernelVariant::flags`; pathtrace.wgsl, trace_hw.wgsl and
/// translucent.wgsl say where, under `@if`); with none set the kernel is as written, every platform's default but
/// Android's.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct KernelSwitches {
    /// THREERT_KERNEL_STRICT=1|0 (Android: 1). The kernel gives the driver nothing undefined to act on:
    ///  - a ray query whose ray is not finite (origin, direction) or whose length is negative or NaN is not made: the
    ///    ray misses. Such a description is undefined behaviour; on Adreno 740 the odd one faulted the GPU's MMU
    ///    thousands of times a second and doubled the trace. (naga's `ray_query_initialization_tracking` would do
    ///    it with bookkeeping around every ray-query call.)
    ///  - (`env_pdf` no longer forms the index before the first entry: `select` evaluates both sides, `y - 1` at
    ///    y = 0 is 0xffffffff, read and then not used. 北冥：这一条现在不分开关，两份都夹，见 light.wgsl 的 `env_pdf`。)
    pub strict: bool,
    /// THREERT_CUTOUT_LITE=0|1|2 (Android: 1). Hardware traversal: 1 = shadow rays and the other any-hit rays take
    /// alpha cutouts as opaque; 2 = camera rays also step through at most 4 cutouts (16 as written). Alpha-tested
    /// traversal is what costs most on Adreno 740 (a map with cutout foliage: the trace 235 ms, 41 ms without).
    pub cutout_lite: u32,
    /// THREERT_LAST_DIRECT=1|0 (Android: 1). The path's last vertex (past the camera hit, at the bounce limit) still
    /// takes its direct light. A device that affords one bounce and no radiance cache otherwise lights that bounce
    /// by sky and emitters alone: sunlit ground lit nothing, interiors were black.
    pub last_direct: bool,
    /// THREERT_LAST_DIRECT=sun (off everywhere unless set; the ThreeRT clients set it for a budget of one bounce on
    /// Linux). The path's last vertex takes the directional lights' direct light alone (one shadow ray a light): what
    /// one bounce indoors lacks most (sunlit floor lighting the ceiling: Daylight Home's ceiling was black on a Steam
    /// Deck), at a fraction of `last_direct`'s cost where a scene has many local lights (OpenStrikeRT's Foundry on the
    /// Deck: +1 ms a frame, `last_direct` +8). `last_direct` includes it.
    pub last_sun: bool,
    /// THREERT_LIGHT_PICK=1|0 (off everywhere unless set). Past the camera hit, `direct_light` takes the directional
    /// lights and one of the other kinds a scene has (local lights, emitters, the sky), weighted by their number,
    /// instead of all of them: two shadow rays a vertex instead of four. Unbiased; the indirect light is noisier.
    pub light_pick: bool,
}

impl KernelSwitches {
    pub fn from_env() -> KernelSwitches {
        Self::from_vars(&|name| std::env::var(name).ok(), cfg!(target_os = "android"))
    }

    fn from_vars(var: &dyn Fn(&str) -> Option<String>, android: bool) -> KernelSwitches {
        let num = |name: &str, default: u32| var(name).and_then(|v| v.parse::<u32>().ok()).unwrap_or(default);
        let on = android as u32;
        let sun = var("THREERT_LAST_DIRECT").is_some_and(|v| v.trim() == "sun");
        KernelSwitches { strict: num("THREERT_KERNEL_STRICT", on) != 0, cutout_lite: num("THREERT_CUTOUT_LITE", on), last_direct: !sun && num("THREERT_LAST_DIRECT", on) != 0, last_sun: sun, light_pick: num("THREERT_LIGHT_PICK", 0) != 0 }
    }
}

/// The kernel's runtime checks: none (all indices come from our own BVH / scene builder). THREERT_CHECKED turns naga's
/// on to diagnose a driver: 1 = every check, else a mask (2 bounds, 4 loop bounding, 8 ray-query initialization
/// tracking).
fn kernel_checks() -> wgpu::ShaderRuntimeChecks {
    let v: u32 = std::env::var("THREERT_CHECKED").ok().and_then(|v| v.parse().ok()).unwrap_or(0);
    if v == 1 {
        return wgpu::ShaderRuntimeChecks::checked();
    }
    let mut c = wgpu::ShaderRuntimeChecks::unchecked();
    c.bounds_checks = v & 2 != 0;
    c.force_loop_bounding = v & 4 != 0;
    c.ray_query_initialization_tracking = v & 8 != 0;
    c
}

pub fn tlas_rows(w: glam::Mat4) -> [f32; 12] {
    let row = |r: usize| [w.x_axis[r], w.y_axis[r], w.z_axis[r], w.w_axis[r]];
    let [r0, r1, r2] = [row(0), row(1), row(2)];
    [r0[0], r0[1], r0[2], r0[3], r1[0], r1[1], r1[2], r1[3], r2[0], r2[1], r2[2], r2[3]]
}

/// 北冥：运动模糊时已经传上显卡的那一份在处理器上的副本，`Gpu::update_shutter_step` 拿快门的下一步与它比。三大块（三角形
/// 顶点、属性、软件求交的树）原样留着逐字节比（比摘要快十几倍），别的只留摘要（`rest_key`）。开快门时处理器这边因此多留一份
/// 三角形与属性。
pub struct ShutterCopy {
    tri_verts: Vec<[f32; 4]>,
    attrs: Vec<crate::scene::GpuTriAttr>,
    nodes: Vec<crate::bvh::GpuNode>,
    rest: [u8; 32],
}

impl ShutterCopy {
    /// 从刚传上去的这一份场景里把三大块拿走（不复制），别的算摘要。
    pub fn take(scene: &mut Scene, prep: &mut crate::Prepared) -> ShutterCopy {
        let rest = rest_key(scene, prep);
        ShutterCopy { tri_verts: std::mem::take(&mut prep.tri_verts), attrs: std::mem::take(&mut scene.attrs), nodes: std::mem::take(&mut prep.nodes), rest }
    }

    /// 快门的下一步除了实例在哪、变形网格的三角形之外，和这一份是不是一样：变形网格那一段三角形（池的开头，
    /// `scene::deforming_pool`；没有变形网格时是空的）之外三大块逐字节相同、摘要相同时，返回那一段（内核的全局号），否则 None。
    fn differs_only_in(&self, scene: &Scene, prep: &crate::Prepared) -> Option<std::ops::Range<usize>> {
        use rayon::prelude::*;
        fn same(a: &[u8], b: &[u8]) -> bool {
            a.len() == b.len() && a.par_chunks(1 << 20).zip(b.par_chunks(1 << 20)).all(|(x, y)| x == y)
        }
        let first: usize = prep.groups.iter().sum();
        let r = first..first + crate::scene::deforming_pool(&scene.meshes);
        // 一个三角形占 `unit` 字节；两边一样长才切，切出来的两截各比
        let but = |a: &[u8], b: &[u8], unit: usize| a.len() == b.len() && r.end * unit <= a.len() && same(&a[..r.start * unit], &b[..r.start * unit]) && same(&a[r.end * unit..], &b[r.end * unit..]);
        (but(bytemuck::cast_slice(&self.tri_verts), bytemuck::cast_slice(&prep.tri_verts), 3 * std::mem::size_of::<[f32; 4]>())
            && but(bytemuck::cast_slice(&self.attrs), bytemuck::cast_slice(&scene.attrs), std::mem::size_of::<crate::scene::GpuTriAttr>())
            && same(bytemuck::cast_slice(&self.nodes), bytemuck::cast_slice(&prep.nodes))
            && self.rest == rest_key(scene, prep))
        .then_some(r)
    }
}

/// 北冥：`Gpu::upload` 传上显卡的东西里，除了三大块（`ShutterCopy` 原样留着）与 `update_shutter_step` 原位重写的三样（实例记录
/// `Table::Instances`、物体表 `Table::Objects`，中心与包围盒跟着实例走、TLAS 里各实例的变换与掩码）之外全部的摘要。大块按 1 MiB
/// 分段并行摘要。`upload` 多传了别的东西，这里要跟着加，不然那一样在快门里变了也会被当成没变。
fn rest_key(scene: &Scene, prep: &crate::Prepared) -> [u8; 32] {
    use rayon::prelude::*;
    use sha2::{Digest, Sha256};
    let mut h = Sha256::new();
    let mut put = |b: &[u8]| {
        let parts: Vec<u8> = b.par_chunks(1 << 20).flat_map_iter(|c| <[u8; 32]>::from(Sha256::digest(c))).collect();
        h.update((b.len() as u64).to_le_bytes());
        h.update(Sha256::digest(&parts));
    };
    let counts = |v: &[usize]| v.iter().flat_map(|n| (*n as u64).to_le_bytes()).collect::<Vec<u8>>();
    put(&counts(&prep.groups));
    put(bytemuck::cast_slice(&prep.emitters));
    put(bytemuck::cast_slice(&prep.gpu_emitter_tris));
    put(bytemuck::cast_slice(crate::ltree::nodes_of(prep.light_tree.as_ref())));
    put(bytemuck::cast_slice(&prep.env.texels));
    put(&counts(&[prep.env.width as usize, prep.env.height as usize]));
    put(bytemuck::cast_slice(&prep.env_cdf));
    put(bytemuck::cast_slice(&prep.energy));
    put(bytemuck::cast_slice(&scene.materials));
    put(&[u8::from(scene.preset.native.energy_compensation != 0.0)]);
    put(bytemuck::cast_slice(&scene.lights));
    put(bytemuck::cast_slice(&scene.media));
    put(bytemuck::cast_slice(&scene.object_ext));
    put(bytemuck::cast_slice(&scene.patterns));
    put(bytemuck::cast_slice(&scene.cycles_volumes));
    put(bytemuck::cast_slice(&scene.toon_materials));
    put(bytemuck::cast_slice(&scene.gpu_vcolors));
    put(&crate::texpack::set_key(&scene.textures).to_le_bytes());
    // 两张表与 TLAS 的长度，每个实例用哪个网格，网格在池里的位置（BLAS 照它们建）
    put(&counts(&[scene.objects.len(), scene.object_stride(), scene.gpu_instances.len(), scene.proc_records.len(), scene.procs.len()]));
    put(&counts(&scene.instances.iter().map(|i| i.mesh as usize).collect::<Vec<_>>()));
    put(&counts(&scene.meshes.iter().flat_map(|m| [m.first, m.count, m.opaque, u32::from(m.deforms)].map(|x| x as usize)).collect::<Vec<_>>()));
    if let Some(l) = &scene.proc_layout {
        put(bytemuck::cast_slice(&l.head));
        put(&counts(&l.blob_of));
        for (b, at) in &l.blobs {
            put(&b.hash);
            put(&counts(&[*at, usize::from(l.sw)]));
        }
    }
    for g in &scene.grids {
        put(&counts(&[g.id, g.dims[0], g.dims[1], g.dims[2], g.z0].map(|x| x as usize)));
        if let Some(d) = &g.data {
            put(bytemuck::cast_slice(d));
        }
    }
    h.finalize().into()
}

/// Entries of the live radiance cache (pathtrace.wgsl CACHE_SIZE).
pub const CACHE_SIZE: u64 = 1 << 18;
/// The kernel's `finish` pass (pathtrace.wgsl): a record's bytes (DEFERRED_VECS vec4s) after the 16 of their count,
/// and the invocations of a dispatch row (DEFERRED_ROW).
pub const DEFERRED_BYTES: u64 = 96;

/// A buffer, or a range of one: in the merged layout (merged.rs) several of the engine's buffers are ranges of the one
/// buffer a binding holds.
#[derive(Clone)]
pub struct Buf {
    pub buffer: wgpu::Buffer,
    pub offset: u64,
    pub size: u64,
}

impl Buf {
    pub fn whole(buffer: wgpu::Buffer) -> Buf {
        let size = buffer.size();
        Buf { buffer, offset: 0, size }
    }

    /// As a binding (a whole buffer: `as_entire_binding`).
    pub fn binding(&self) -> wgpu::BindingResource<'_> {
        if self.offset == 0 && self.size == self.buffer.size() {
            self.buffer.as_entire_binding()
        } else {
            wgpu::BindingResource::Buffer(wgpu::BufferBinding { buffer: &self.buffer, offset: self.offset, size: std::num::NonZeroU64::new(self.size) })
        }
    }

    pub fn clear(&self, e: &mut wgpu::CommandEncoder) {
        e.clear_buffer(&self.buffer, self.offset, Some(self.size));
    }
}

/// The radiance cache's storage (pathtrace.wgsl): voxel keys, this frame's training sums, resolved values.
#[derive(Clone)]
pub struct CacheBuffers {
    pub keys: Buf,
    pub acc: Buf,
    pub val: Buf,
}

impl CacheBuffers {
    pub fn new(d: &wgpu::Device, entries: u64) -> CacheBuffers {
        let b = |label, size| Buf::whole(d.create_buffer(&wgpu::BufferDescriptor { label: Some(label), size, usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_DST, mapped_at_creation: false }));
        CacheBuffers { keys: b("cache keys", entries * 4), acc: b("cache sums", entries * 32), val: b("cache values", entries * 32) }
    }

    /// Empties the cache (a different world).
    pub fn clear(&self, e: &mut wgpu::CommandEncoder) {
        for b in [&self.keys, &self.acc, &self.val] {
            b.clear(e);
        }
    }
}

/// The kernel's group-1 buffers: the radiance cache, what the live passes read of a trace (live/targets.rs
/// `Targets`: the specular-lobe rays, the motion vectors, the directional lights' direct light) and the light tiles'
/// lists. In the merged layout they are the sections of one buffer (`heap::Live`).
pub struct KernelBufs {
    pub cache: CacheBuffers,
    pub refl: Buf,
    pub motion: Buf,
    pub direct: Buf,
    pub lists: Buf,
    /// The pixels a sample's trace leaves for `finish` (their count, then `DEFERRED_BYTES` each): the layout as
    /// written only. Of one record until a live view makes it for its traced size (`deferred_buffer`).
    pub deferred: Option<Buf>,
    /// The loop guard's count (`guard_loops`: its first word, the invocations a loop of which was stopped): with
    /// the guard, and always in the merged layout.
    pub guard: Option<Buf>,
    /// The merged layout: the one buffer.
    pub merged: Option<Heap<Live>>,
}

impl KernelBufs {
    /// Each in a buffer of its own: the live passes' four of these bytes, made (and `deferred` of one record: its view
    /// makes it for what it traces), with this radiance cache and loop guard's count.
    fn separate(d: &wgpu::Device, cache: CacheBuffers, guard: Option<Buf>, refl: u64, motion: u64, direct: u64, lists: u64) -> KernelBufs {
        let sb = |label: &str, size: u64| Buf::whole(d.create_buffer(&wgpu::BufferDescriptor { label: Some(label), size, usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_SRC, mapped_at_creation: false }));
        KernelBufs { cache, refl: sb("refl", refl), motion: sb("motion", motion), direct: sb("direct", direct), lists: sb("light lists", lists), deferred: Some(deferred_buffer(d, 1)), guard, merged: None }
    }

    /// For a cache of `entries` and the live passes' four of these bytes.
    /// `guard`: the layout as written has the guard's count (`Gpu::guard_room`).
    pub fn new(d: &wgpu::Device, merged: bool, guard: bool, entries: u64, refl: u64, motion: u64, direct: u64, lists: u64) -> KernelBufs {
        if !merged {
            let guard = guard.then(|| Buf::whole(d.create_buffer(&wgpu::BufferDescriptor { label: Some("loop guard"), size: crate::merged::GUARD_WORDS as u64 * 4, usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_SRC, mapped_at_creation: false })));
            return KernelBufs::separate(d, CacheBuffers::new(d, entries), guard, refl, motion, direct, lists);
        }
        // (The cache's keys and sums are as long as the kernel's struct says, whatever `entries`: `live_sizes`. A
        // section's range is the bytes asked for: a pass that binds it sees an array of that length.)
        let bytes = live_sizes(entries, refl, motion, direct, lists);
        let heap = Heap::<Live>::new(d, &bytes);
        let b = |s: Live| Buf { buffer: heap.buffer.clone(), offset: heap.at(s), size: bytes[s.index()] };
        KernelBufs { cache: CacheBuffers { keys: b(Live::CacheKeys), acc: b(Live::CacheAcc), val: b(Live::CacheVal) }, refl: b(Live::Refl), motion: b(Live::Motion), direct: b(Live::Direct), lists: b(Live::Lists), deferred: None, guard: Some(b(Live::Guard)), merged: Some(heap) }
    }

    /// Where the kernel finds the vec4 sections in the merged layout (`Params::live_first`, `live_len`): written with
    /// the parameters of whatever is traced into these buffers.
    pub fn place(&self, p: &mut Params) {
        let Some(heap) = &self.merged else { return };
        let first = |s: Live| ((heap.at(s) - heap.at(Live::CacheVal)) / 16) as u32;
        p.live_first = [[first(Live::CacheVal), first(Live::Refl), first(Live::Motion), first(Live::Direct)], [first(Live::Lists), 0, 0, 0]];
        p.live_len = [&self.refl, &self.motion, &self.direct, &self.lists].map(|b| (b.size / 16) as u32);
    }
}

/// `finish`'s buffer for `records` pixels: their count (16 bytes, cleared before each sample), then the records.
pub fn deferred_buffer(d: &wgpu::Device, records: u64) -> Buf {
    Buf::whole(d.create_buffer(&wgpu::BufferDescriptor { label: Some("deferred"), size: 16 + records.max(1) * DEFERRED_BYTES, usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_DST, mapped_at_creation: false }))
}

/// The bytes of the merged layout's group-1 buffer's sections (`heap::Live`'s order) for a cache whose values are
/// `entries` long and the live passes' four of these bytes. The cache's keys and sums and the loop guard's count are
/// members of the kernel's struct, of the kernel's lengths (pathtrace.wgsl `MergedLive`).
pub(crate) fn live_sizes(entries: u64, refl: u64, motion: u64, direct: u64, lists: u64) -> [u64; 8] {
    [CACHE_SIZE * 4, CACHE_SIZE * 32, crate::merged::GUARD_WORDS as u64 * 4, entries * 32, refl, motion, direct, lists]
}

/// Group-1 bind group of the kernel: a primary-visibility texture, the radiance cache and the
/// reflection resolve's inputs (`KernelBufs`); in the merged layout, the texture and the one buffer.
/// `deferred`: with `finish`'s records (`vis_layout`; the translucency pass's `tl_vis_layout` is without).
pub fn vis_bind_group(d: &wgpu::Device, layout: &wgpu::BindGroupLayout, view: &wgpu::TextureView, b: &KernelBufs, deferred: bool) -> wgpu::BindGroup {
    fn e(binding: u32, b: &Buf) -> wgpu::BindGroupEntry<'_> {
        wgpu::BindGroupEntry { binding, resource: b.binding() }
    }
    let tex = wgpu::BindGroupEntry { binding: 0, resource: wgpu::BindingResource::TextureView(view) };
    match &b.merged {
        Some(heap) => d.create_bind_group(&wgpu::BindGroupDescriptor { label: Some("vis"), layout, entries: &[tex, wgpu::BindGroupEntry { binding: crate::merged::LIVE_BINDING, resource: heap.buffer.as_entire_binding() }] }),
        None => {
            let mut entries = vec![tex, e(1, &b.cache.keys), e(2, &b.cache.acc), e(3, &b.cache.val), e(crate::merged::LISTS_BINDING, &b.lists), e(5, &b.refl), e(6, &b.motion), e(7, &b.direct)];
            entries.extend(b.deferred.as_ref().filter(|_| deferred).map(|r| e(crate::merged::DEFERRED_BINDING, r)));
            entries.extend(b.guard.as_ref().map(|g| e(crate::merged::GUARD_BINDING, g)));
            d.create_bind_group(&wgpu::BindGroupDescriptor { label: Some("vis"), layout, entries: &entries })
        }
    }
}

/// Whether a material function's WGSL (`fn mf_<name>(...) -> MatOut { var o = base; ... return o; }`) can change its
/// result's `field`: it names `o.<field>`, or uses `o` otherwise than as `o.<another field>` (a whole assignment, a
/// pointer passed on) beyond its declaration and its return.
fn writes_field(code: &str, field: &str) -> bool {
    if code.contains(&format!("o.{field}")) {
        return true;
    }
    let body = code.replacen("var o = base;", "", 1).replace("return o;", "");
    let b = body.as_bytes();
    let ident = |c: u8| c.is_ascii_alphanumeric() || c == b'_';
    (0..b.len()).any(|k| b[k] == b'o' && (k == 0 || !ident(b[k - 1])) && b.get(k + 1).is_none_or(|&c| !ident(c) && c != b'.'))
}

/// What the path-tracing kernel is specialised on: the scene's feature mask and its material functions (WGSL).
#[derive(Clone, Default)]
pub struct Kernel {
    pub features: u32,
    pub functions: String,
    /// The scene's volume functions and their dispatch (pathtrace.wgsl `volume_function`), spliced like `functions`.
    pub volume_functions: String,
    /// The scene's geometry functions and their dispatch (pathtrace.wgsl `geometry_function`), spliced like `functions`.
    pub geometry_functions: String,
    /// 北冥：材质节点图的两段代码（nodegraph.rs `kernel_code`：函数，分发），拼进 shader.wgsl 的两对 `node-graph-` 标记之间；
    /// 函数前面带节点的数学（`SVM`）。场景里没有节点图时都是空的。
    pub graph_functions: String,
    pub graph_dispatch: String,
    /// 北冥：同一组节点图函数给薄壁玻璃阴影的分发（shader.wgsl `shader_eval_inputs_thin`），只含同时带薄壁与 Cycles 透射标志的材质的图。
    pub thin_shadow_graph_dispatch: String,
    /// 北冥：多闭包组合图与精简阴影求值函数体及分发代码，拼进 shader.wgsl 的 `closure-graph-` 与 `shadow-graph-` 标记之间。
    pub closure_graph_functions: String,
    pub closure_graph_dispatch: String,
    pub shadow_graph_dispatch: String,
    pub hash: u64,
}

impl Kernel {
    /// A pipeline's constant: `FEAT`.
    fn constants(&self) -> [(&'static str, f64); 1] {
        [("FEAT", self.features as f64)]
    }

    /// 北冥：这份场景的三角形属性用不用紧凑的存法：特性上可以（`compact_attrs`），而且没有拼进内核的体积函数、几何函数（游戏
    /// 自己写的 WGSL，可能直接读 `attrs`）。上传的格式与内核的编译开关（`KernelVariant::full_attrs`）都照这一个。
    pub fn compact_attrs(&self) -> bool {
        compact_attrs(self.features) && self.volume_functions.is_empty() && self.geometry_functions.is_empty()
    }

    pub fn new(scene: &Scene, groups: [usize; GROUPS]) -> Kernel {
        let mut functions = String::new();
        if !scene.shaders.is_empty() {
            let mut seen = std::collections::HashSet::new();
            for (_, _, helpers) in &scene.shaders {
                if !helpers.is_empty() && seen.insert(helpers.clone()) {
                    functions.push_str(helpers);
                    functions.push('\n');
                }
            }
            for (_, code, _) in &scene.shaders {
                functions.push_str(code);
                functions.push('\n');
            }
            functions.push_str("fn material_function(f: i32, i: MatIn, m: Material, base: MatOut) -> MatOut {\n    switch f {\n");
            for (k, (id, _, _)) in scene.shaders.iter().enumerate() {
                functions.push_str(&format!("        case {k} {{ return mf_{id}(i, m, base); }}\n"));
            }
            functions.push_str("        default { return base; }\n    }\n}\n");
            // The sites that read one field of the result (alpha tests: `opacity`; emitter sampling: `emissive`): only
            // the functions that can change it; for the others the result's field is `base`'s. Each site inlines its
            // dispatch, and a function's code costs the kernel there even where it never runs (wetLayer's puddles:
            // ~0.8 ms on Tokyo, dry).
            for (name, field) in [("alpha_material_function", "opacity"), ("emissive_material_function", "emissive")] {
                functions.push_str(&format!("fn {name}(f: i32, i: MatIn, m: Material, base: MatOut) -> MatOut {{\n    switch f {{\n"));
                for (k, (id, code, _)) in scene.shaders.iter().enumerate() {
                    if writes_field(code, field) {
                        functions.push_str(&format!("        case {k} {{ return mf_{id}(i, m, base); }}\n"));
                    }
                }
                functions.push_str("        default { return base; }\n    }\n}\n");
            }
        }
        let mut volume_functions = String::new();
        if !scene.volume_fns.is_empty() {
            let mut seen = std::collections::HashSet::new();
            for (_, _, helpers) in &scene.volume_fns {
                if !helpers.is_empty() && seen.insert(helpers.clone()) {
                    volume_functions.push_str(helpers);
                    volume_functions.push('\n');
                }
            }
            for (_, code, _) in &scene.volume_fns {
                volume_functions.push_str(code);
                volume_functions.push('\n');
            }
            volume_functions.push_str("fn volume_function(f: u32, i: VIn, p: array<vec4<f32>, 8>) -> VOut {\n    switch f {\n");
            for (k, (id, _, _)) in scene.volume_fns.iter().enumerate() {
                volume_functions.push_str(&format!("        case {k}u {{ return vf_{id}(i, p); }}\n"));
            }
            volume_functions.push_str("        default { return VOut(0.0, vec3<f32>(1.0), vec3<f32>(0.0)); }\n    }\n}\n");
        }
        let mut geometry_functions = String::new();
        if !scene.geometry_fns.is_empty() {
            let mut seen = std::collections::HashSet::new();
            for (_, _, helpers) in &scene.geometry_fns {
                if !helpers.is_empty() && seen.insert(helpers.clone()) {
                    geometry_functions.push_str(helpers);
                    geometry_functions.push('\n');
                }
            }
            for (_, code, _) in &scene.geometry_fns {
                geometry_functions.push_str(code);
                geometry_functions.push('\n');
            }
            geometry_functions.push_str("fn geometry_function(f: u32, i: GIn) -> GOut {\n    switch f {\n");
            for (k, (id, _, _)) in scene.geometry_fns.iter().enumerate() {
                geometry_functions.push_str(&format!("        case {k}u {{ return gf_{id}(i); }}\n"));
            }
            geometry_functions.push_str("        default { return GOut(-1.0, vec3<f32>(0.0, 1.0, 0.0), 0u, vec2<f32>(0.0)); }\n    }\n}\n");
        }
        // (Functions from a package built before the kernel was WESL, as WESL reads them: `legacy_wgsl`.)
        let (functions, volume_functions, geometry_functions) = (legacy_wgsl(functions), legacy_wgsl(volume_functions), legacy_wgsl(geometry_functions));
        use std::hash::{Hash, Hasher};
        let mut h = std::collections::hash_map::DefaultHasher::new();
        functions.hash(&mut h);
        volume_functions.hash(&mut h);
        geometry_functions.hash(&mut h);
        let (mut graph_functions, mut graph_dispatch, mut thin_shadow_graph_dispatch) = (String::new(), String::new(), String::new());
        let (mut closure_graph_functions, mut closure_graph_dispatch, mut shadow_graph_dispatch) = (String::new(), String::new(), String::new());
        let has_any_graph = !scene.graphs.is_empty() || !scene.closure_graphs.is_empty() || !scene.shadow_graphs.is_empty();
        if has_any_graph {
            let (functions, dispatch) = crate::nodegraph::kernel_code(&scene.graphs);
            graph_functions = if functions.is_empty() {
                format!("{SVM}\n{}", crate::nodegraph::kernel_helpers())
            } else {
                format!("{SVM}\n{functions}")
            };
            graph_dispatch = dispatch;
            let thin = crate::scene::MATERIAL_FLAG_CYCLES_TRANSMISSION | crate::scene::MATERIAL_FLAG_THIN_WALLED;
            thin_shadow_graph_dispatch = crate::nodegraph::graph_dispatch(&scene.graphs, |m| scene.materials.get(m as usize).is_some_and(|m| m.flags & thin == thin));
            graph_functions.hash(&mut h);
            graph_dispatch.hash(&mut h);
            thin_shadow_graph_dispatch.hash(&mut h);
        }
        if !scene.closure_graphs.is_empty() || !scene.shadow_graphs.is_empty() {
            let (cf, cd) = crate::nodegraph::closure_kernel_code(&scene.closure_graphs);
            let (sf, sd) = crate::nodegraph::shadow_kernel_code(&scene.shadow_graphs);
            let mut body = String::new();
            if !cf.is_empty() {
                body.push_str(&cf);
            }
            if !sf.is_empty() {
                if !body.is_empty() {
                    body.push('\n');
                }
                body.push_str(&sf);
            }
            let helpers = crate::nodegraph::closure_graph_helpers_for(&body);
            if !helpers.is_empty() {
                closure_graph_functions.push_str(&helpers);
                closure_graph_functions.push('\n');
            }
            closure_graph_functions.push_str(&body);
            closure_graph_dispatch = cd;
            shadow_graph_dispatch = sd;
            closure_graph_functions.hash(&mut h);
            closure_graph_dispatch.hash(&mut h);
            shadow_graph_dispatch.hash(&mut h);
        }
        Kernel {
            features: features(scene, groups),
            functions,
            volume_functions,
            geometry_functions,
            graph_functions,
            graph_dispatch,
            thin_shadow_graph_dispatch,
            closure_graph_functions,
            closure_graph_dispatch,
            shadow_graph_dispatch,
            hash: h.finish(),
        }
    }
}


// Kernel features (`override FEAT` in pathtrace.wgsl).
pub const F_MASKED: u32 = 1;
/// 北冥：Cycles 透射 / 玻璃 / 折射 / 薄壁。同时进 `F_SOURCE` 开启 WESL `n2_closures` 变体位（`MAX_CLOSURE = 6u`）。
/// 非此类场景不置此位，着色器源码与基线逐字一致。
pub const F_TRANSMISSION: u32 = 1 << 1;
/// 北冥：Cycles 次表面散射 / 半透漫射。与 `F_TRANSMISSION` 共同进 `F_SOURCE` 开启 WESL `n2_closures` 变体位。
pub const F_SUBSURFACE: u32 = 1 << 2;
/// 北冥：均质体积（世界体积与物体均质体积、体积堆栈、分段 Beer-Lambert 阴影、等角/距离 MIS）。
/// 与旧 `F_MEDIA` 物理隔离；进入 `F_SOURCE` 开启 WESL `n2_vol_homo` 变体位，非均质体积场景源码逐字不变。
pub const F_VOL_HOMO: u32 = 1 << 3;
/// 北冥：Cycles 独立自发光 / 透明 / 多闭包组合图。与 `F_TRANSMISSION`、`F_SUBSURFACE` 共同进 `F_SOURCE` 开启 WESL `n2_closures` 变体位。
pub const F_CLOSURE_GRAPH: u32 = 1 << 4;
/// 北冥：有卡通材质（材质记录的闭包大类是 `MATERIAL_CLASS_TOON`，场景包的 `closure: "toon"`）。进 `F_SOURCE` 开启 WESL
/// `toon_closure` 变体位：卡通的外观脸、参数表的读法、`CLOSURE_BSDF_TOON` 只编进这种场景的内核，别的场景源码逐字不变。
pub const F_TOON: u32 = 1 << 5;
pub const F_FOG: u32 = 64;
pub const F_VOLUME: u32 = 128;
pub const F_TEX: u32 = 256;
pub const F_FUNC: u32 = 512;
// (1024: the emitter-reservoir experiment, removed 2026-11-13.)
pub const F_GLASS: u32 = 2048;
pub const F_COAT: u32 = 4096;
/// A traversal group starts beyond 2^24 triangles: hardware instances carry their group index instead of their first
/// triangle (24-bit custom data), and hits look the offset up in `Params::group_first` (~0.2 ms on Kabukicho, so only
/// when needed).
pub const F_HUGE: u32 = 8192;
/// Instanced glTF meshes (scene::Instance): TLAS instances with custom data INSTANCE_BIT | record index, shaded from
/// model-space triangles through their `instances` record.
pub const F_INST: u32 = 16384;
/// Bounded participating media (`VolumeMesh`; pathtrace.wgsl `media_track`): compiled out where no scene has one.
pub const F_MEDIA: u32 = 32768;
/// Opaque particles: the kernel's emitter handling for them (nominal areas, emission not light-sampled), compiled out
/// elsewhere.
pub const F_PEMIT: u32 = 65536;
/// Homogeneous media (`VolumeMesh` `homogeneous`, water): the live kernel's analytic attenuation of paths and shadow
/// rays through them (pathtrace.wgsl `media_homogeneous`), compiled out elsewhere (it cost a scene with other media
/// 0.6 ms).
pub const F_HMEDIA: u32 = 131072;
/// Procedural geometry (`ProceduralMesh`; pathtrace.wgsl `proc_*`): AABB candidates in every ray query, its hits'
/// own surface path. Compiled out where no scene has any (`THREERT_FEATURES_ON` forces it in, to measure that cost).
pub const F_PROC: u32 = 262144;
/// Instance colours (`InstancedMesh.setColorAt`): object entries of 4 vec4s, the base colour times the 4th
/// (`scene::object_stride`).
pub const F_TINT: u32 = 524288;
/// three.js MeshBasicMaterial (`scene::MAT_UNLIT`): seen by camera rays, lit by nothing, lighting nothing.
pub const F_UNLIT: u32 = 1 << 20;
/// three.js `scene.background`: camera rays that miss see `Params::background`.
pub const F_BACKGROUND: u32 = 1 << 21;
/// three.js `vertexColors` (`scene::tri_colors`): a colour per triangle vertex multiplies the base colour.
pub const F_VCOLOR: u32 = 1 << 22;
/// Density grids (`scene::GridBuild`): the grid atlas (binding 19) and `vgrid` for volume functions. (Bit 24 is
/// F_AERIAL's.)
pub const F_GRID: u32 = 1 << 25;
/// More shadow-casting local lights than the kernel sums exactly at a camera hit (`RIS_EXACT`): they are resampled,
/// guided live by the light tiles (pathtrace.wgsl "Light tiles"; the live view's `light_tiles` pass runs for such a
/// scene).
pub const F_LISTS: u32 = 1 << 27;
/// 北冥：有材质的边缘色（`GpuMaterial::specular_tint`）不是白：材质求值从材质记录读它。别的场景里内核编译期取白，
/// F82 的 B 项跟着是编译期的 0（一律从记录读时，没有金属的场景稳态也慢 4%）。
pub const F_SPECULAR_TINT: u32 = 1 << 28;
/// 北冥：有材质带图案节点（`GpuMaterial::pattern_count` 不为 0）：材质求值走图案节点的解释器（shader.wgsl
/// `shader_eval_pattern`）。别的场景里那一段编译期去掉，内核与加这一位之前逐字相同。
pub const F_PATTERN: u32 = 1 << 29;
/// 北冥：有对相机可见的矩形纯光（灯记录 `cy.w` 不带 `scene::SHADER_EXCLUDE_CAMERA`，只有场景包里 `visibleToCamera` 的矩形灯）：
/// 相机射线逐盏看本地灯（light.wgsl `bm_rect_camera`）。别的场景里那一段编译期去掉：每个样本的相机射线逐盏读一遍本地灯，
/// 24 盏点光的计时场景稳态慢 24%（RTX 5090）。
pub const F_RECT_CAMERA: u32 = 1 << 30;
/// 北冥：本地灯（非平行光）多于 `RIS_EXACT` 盏：移植的闭包上每个着色点挑一盏本地灯走逐盏的那一路（light.wgsl `direct_light`）；灯的
/// 功率不全相同时按功率挑（灯表 `x[3]` 的累积分布，lib.rs `lamp_pick_cdf`），全相同（及那里列的两种场景）时均匀挑。
/// 别的场景里抽灯那一段编译期去掉（本地灯都逐盏算，用不到它）：编进去时 1 盏灯的计时场景稳态慢 0.7%（RTX 5090）。
pub const F_MANY_LOCAL: u32 = 1 << 26;
/// 北冥：有材质可能各向异性（`GpuMaterial::flags` 带 `scene::MATERIAL_FLAG_ANISOTROPIC`，场景包材质的 `anisotropic` 大于 0
/// 或节点图接了它）：材质求值读各向异性与切线，金属与电介质高光走各向异性的 GGX（shader.wgsl `shader_setup_closures`、
/// closure.wgsl）。别的场景里那几段编译期去掉，内核与加这一位之前逐字相同。
pub const F_ANISOTROPIC: u32 = 1 << 31;
/// Whether a scene with more such lights has the light tiles (`F_LISTS`): `THREERT_LIGHT_TILES=1|0`, else everywhere
/// but Android. On Adreno 740 they took OpenStrikeRT's Foundry from 31 to 48 ms a frame (249 x 140, one bounce):
/// there the lights are resampled as in a scene of fewer, unguided (docs/RUNTIME.md "Android").
pub fn light_tiles_on() -> bool {
    light_tiles_of(std::env::var("THREERT_LIGHT_TILES").ok().as_deref(), cfg!(target_os = "android"))
}

fn light_tiles_of(var: Option<&str>, android: bool) -> bool {
    var.map_or(!android, |v| v == "1")
}
/// Local lights the kernel sums exactly (pathtrace.wgsl `RIS_EXACT`; the test below holds the two together).
pub const RIS_EXACT: usize = 8;
/// The features that change the kernel's source (an `@if` flag) rather than switch code in it (`FEAT`). 北冥：贴图、材质函数、
/// 不透明粒子也在内（它们都没有的内核用紧凑的三角形属性，`compact_attrs`）。
pub const F_SOURCE: u32 = F_TRANSMISSION | F_SUBSURFACE | F_VOL_HOMO | F_CLOSURE_GRAPH | F_TOON | F_TEX | F_FUNC | F_PEMIT;

/// 北冥：内核读三角形属性里的贴图坐标、切线、贴图取级常数与粒子面积，只在贴图（`F_TEX`）、材质函数（`F_FUNC`）、不透明粒子
/// （`F_PEMIT`）之下。三样都没有的场景，三角形属性用紧凑的存法（`scene::GpuTriAttrCompact`，每个三角形 48 字节，原来 96 字节；
/// WESL 开关 `compact_attrs`，pathtrace.wgsl `tri_attr`）：内核读到的各格与完整存法逐位相同，画面不变。场景还有拼进内核的体积
/// 函数、几何函数时照完整的存法（`Kernel::compact_attrs`）。
pub fn compact_attrs(features: u32) -> bool {
    features & (F_TEX | F_FUNC | F_PEMIT) == 0
}
/// The sky's aerial perspective (SkyAtmosphere `aerialPerspective`; pathtrace.wgsl `aerial_tr`) on every path segment
/// that ends on a surface: compiled out where no scene has it. (Bit 23 is left to INSTANCE_BIT below.)
pub const F_AERIAL: u32 = 1 << 24;
/// Marks a model instance's custom data (bit 23); group instances then stay below it.
pub const INSTANCE_BIT: u32 = 1 << 23;

/// Whether some traversal group starts beyond what instance custom data holds (see F_HUGE): 24 bits, or 23 when
/// model instances take the top bit.
pub fn huge(groups: [usize; GROUPS], instanced: bool) -> bool {
    let limit = if instanced { 1 << 23 } else { 1 << 24 };
    let mut first = 0;
    groups.iter().any(|&count| {
        let past = count > 0 && first >= limit;
        first += count;
        past
    })
}

/// Features a scene needs; `THREERT_FEATURES` (bit mask) restricts them for profiling.
pub fn features(scene: &Scene, groups: [usize; GROUPS]) -> u32 {
    features_of(&scene.materials, scene.environment.features(), !scene.textures.is_empty(), !scene.shaders.is_empty(), groups, instance_features(scene))
}

impl Params {
    /// What the kernel takes from the render preset and the camera's exposure: the bounce limit, the depth Russian
    /// roulette starts at, the firefly clamp on indirect paths (relative to the exposure), energy compensation.
    /// 北冥：外加漫反射、光泽、透射各自的上限，原样写（与 `counts[2]` 同一种口径，见 `NativePreset::max_bounces`）。
    pub fn set_preset(&mut self, native: &crate::desc::NativePreset, exposure: &crate::desc::Exposure) {
        self.counts[2] = native.max_bounces;
        self.integrator.max_diffuse_bounce = native.max_diffuse_bounces;
        self.integrator.max_glossy_bounce = native.max_glossy_bounces;
        self.integrator.max_transmission_bounce = native.max_transmission_bounces;
        self.integrator.transparent_max_bounce = native.max_transparent_bounces;
        self.n2.max_volume_bounce = native.max_volume_bounces;
        self.counts[3] = native.russian_roulette_depth;
        self.misc[0] = native.firefly_clamp(exposure);
        self.misc[2] = native.energy_compensation;
    }
}

/// Kernel features of the environment, which edits change: fog (F_FOG, with lit scattering F_VOLUME), a background
/// (F_BACKGROUND), the sky's aerial perspective (F_AERIAL; `aerial`: `Params::aerial`).
pub fn environment_features(fog: Option<&crate::desc::Fog>, background: bool, aerial: [f32; 4]) -> u32 {
    let mut f = if background { F_BACKGROUND } else { 0 } | if aerial[0] > 0.0 { F_AERIAL } else { 0 };
    if let Some(fog) = fog.filter(|fog| fog.density > 0.0) {
        f |= F_FOG | if fog.volumetric.as_ref().is_some_and(|v| v.scattering > 0.0) { F_VOLUME } else { 0 };
    }
    f
}

/// Kernel features of the scene's structure, which parameter edits do not change: F_INST and F_MASKED for the
/// instanced meshes (cutout triangles among them), F_MEDIA for participating media (F_HMEDIA for homogeneous ones),
/// F_PEMIT for opaque particles, F_PROC for procedural geometry, F_TINT for instance colours,
/// 北冥：F_RECT_CAMERA for a rect light the camera sees (its record without `SHADER_EXCLUDE_CAMERA`), F_MANY_LOCAL for more
/// local lights than `RIS_EXACT`.
pub fn instance_features(scene: &Scene) -> u32 {
    // (F_GRID also for a volume function that calls `vgrid` on a node without a grid: it reads zeros.)
    let grid = !scene.grids.is_empty() || (!scene.media.is_empty() && scene.volume_fns.iter().any(|(_, code, helpers)| code.contains("vgrid(") || helpers.contains("vgrid(")));
    let media = if scene.media.is_empty() { 0 } else { F_MEDIA } | if scene.media.iter().any(|m| m.a[2] != 0) { F_HMEDIA } else { 0 } | if grid { F_GRID } else { 0 };
    let particles = if scene.procs.is_empty() { 0 } else { F_PROC } | if scene.tinted { F_TINT } else { 0 } | if scene.gpu_vcolors.is_empty() { 0 } else { F_VCOLOR } | if scene.lights.iter().any(|l| l.pos[3] == 3.0 && l.cy[3] & crate::scene::SHADER_EXCLUDE_CAMERA == 0) { F_RECT_CAMERA } else { 0 } | if scene.lights.iter().filter(|l| l.pos[3] != 0.0).count() > RIS_EXACT { F_MANY_LOCAL } else { 0 } | if light_tiles_on() && scene.lights.iter().filter(|l| l.pos[3] != 0.0 && l.ext[3] >= 0.5).count() > RIS_EXACT { F_LISTS } else { 0 };
    let vol_homo = if scene.world_volume != crate::scene::VOLUME_NONE || scene.has_object_volumes || !scene.cycles_volumes.is_empty() { F_VOL_HOMO } else { 0 };
    if scene.gpu_instances.is_empty() {
        return media | particles | vol_homo;
    }
    media | particles | vol_homo | F_INST | if scene.meshes.iter().any(|m| m.opaque < m.count) { F_MASKED } else { 0 }
}

/// `features` from the parts parameter edits change (the materials; `environment`: `environment_features`), and the
/// scene's structure (`instances`: `instance_features`).
pub fn features_of(ms: &[crate::scene::GpuMaterial], environment: u32, textures: bool, functions: bool, groups: [usize; GROUPS], instances: u32) -> u32 {
    // `instances` carries the structural features (instance_features): instancing is its F_INST bit.
    let instanced = instances & F_INST != 0;
    let mut f = instances | environment;
    if groups[1] + groups[3] + groups[5] + groups[7] > 0 {
        f |= F_MASKED;
    }
    if textures {
        f |= F_TEX;
    }
    if functions {
        f |= F_FUNC;
    }
    if ms.iter().any(|m| m.layer[0] > 0.0) {
        f |= F_GLASS;
    }
    if ms.iter().any(|m| m.layer[2] > 0.0) {
        f |= F_COAT;
    }
    if ms.iter().any(|m| m.tex1[2] == crate::scene::MAT_UNLIT) {
        f |= F_UNLIT;
    }
    if ms.iter().any(|m| m.specular_tint != [1.0; 3]) {
        f |= F_SPECULAR_TINT;
    }
    if ms.iter().any(|m| m.pattern_count > 0) {
        f |= F_PATTERN;
    }
    if ms.iter().any(|m| m.flags & crate::scene::MATERIAL_FLAG_ANISOTROPIC != 0) {
        f |= F_ANISOTROPIC;
    }
    if ms.iter().any(|m| (m.flags & crate::scene::MATERIAL_FLAG_CLASS_MASK) >> crate::scene::MATERIAL_FLAG_CLASS_SHIFT == crate::scene::MATERIAL_CLASS_TOON) {
        f |= F_TOON;
    }
    if ms.iter().any(|m| {
        let class = (m.flags & crate::scene::MATERIAL_FLAG_CLASS_MASK) >> crate::scene::MATERIAL_FLAG_CLASS_SHIFT;
        (m.flags & crate::scene::MATERIAL_FLAG_CYCLES_TRANSMISSION) != 0 || class == crate::scene::MATERIAL_CLASS_GLASS || class == crate::scene::MATERIAL_CLASS_REFRACTION
    }) {
        f |= F_TRANSMISSION;
    }
    if ms.iter().any(|m| {
        let class = (m.flags & crate::scene::MATERIAL_FLAG_CLASS_MASK) >> crate::scene::MATERIAL_FLAG_CLASS_SHIFT;
        (m.flags & crate::scene::MATERIAL_FLAG_SUBSURFACE) != 0 || class == crate::scene::MATERIAL_CLASS_SUBSURFACE
    }) {
        f |= F_SUBSURFACE;
    }
    if ms.iter().any(|m| {
        let class = (m.flags & crate::scene::MATERIAL_FLAG_CLASS_MASK) >> crate::scene::MATERIAL_FLAG_CLASS_SHIFT;
        (m.flags & (crate::scene::MATERIAL_FLAG_HAS_VOLUME | crate::scene::MATERIAL_FLAG_VOLUME_ONLY)) != 0
            || class == crate::scene::MATERIAL_CLASS_VOLUME_ONLY
            || m.volume_index != crate::scene::VOLUME_NONE
    }) {
        f |= F_VOL_HOMO;
    }
    if ms.iter().any(|m| {
        let class = (m.flags & crate::scene::MATERIAL_FLAG_CLASS_MASK) >> crate::scene::MATERIAL_FLAG_CLASS_SHIFT;
        (m.flags & crate::scene::MATERIAL_FLAG_HAS_TRANSPARENT) != 0
            || class == crate::scene::MATERIAL_CLASS_EMISSION
            || class == crate::scene::MATERIAL_CLASS_TRANSPARENT
            || class == crate::scene::MATERIAL_CLASS_CLOSURE_GRAPH
    }) {
        f |= F_CLOSURE_GRAPH;
    }
    if huge(groups, instanced) {
        f |= F_HUGE;
    }

    if let Some(mask) = std::env::var("THREERT_FEATURES").ok().and_then(|v| v.parse::<u32>().ok()) {
        f &= mask | F_HUGE | F_INST | F_PROC | F_TINT; // not optional: they say what the instances' custom data / the object table holds
    }
    // Features compiled in although the scene does not use them (the perf smoke's cost of a contract compiled in but off).
    if let Some(on) = std::env::var("THREERT_FEATURES_ON").ok().and_then(|v| v.parse::<u32>().ok()) {
        f |= on;
    }
    f
}

pub struct EnvMap {
    pub width: u32,
    pub height: u32,
    pub texels: Vec<[f32; 4]>,
}

/// 北冥：运动模糊的一步（`Gpu::render_shutter`）：快门窗口里一个时刻的场景、它的准备结果与全局参数（`Gpu::render` 的那一串
/// 实参），和在它上面渲几个颜色样本。
pub struct ShutterStep {
    pub scene: Scene,
    pub prep: crate::Prepared,
    pub params: Params,
    pub samples: u32,
}

pub struct Frame {
    pub width: u32,
    pub height: u32,
    pub color: Vec<[f32; 3]>,
    pub albedo: Vec<[f32; 3]>,
    pub normal: Vec<[f32; 3]>,
    /// With `Params::motion.y` (`render --signals`): what the camera saw directly, and the specular share at the camera
    /// hit (the diffuse signal: color less both). Zero otherwise.
    pub emission: Vec<[f32; 3]>,
    pub specular: Vec<[f32; 3]>,
    /// Variance of the per-pixel mean luminance.
    pub variance: Vec<f32>,
    /// 北冥：这次渲染请求的每个灯组一层（每个像素的均值），没请求就是空的。现在还没有贡献写进灯组：全 0。
    pub lightgroups: Vec<Vec<[f32; 3]>>,
    /// 北冥：每个像素的不透明度（各样本不透明度的均值，`FILM_DENOISE_ALBEDO` 的 w）。颜色已经预乘了它。
    pub alpha: Vec<f32>,
    /// 北冥：辅助层，`render` 的 `aux` 为真时才有。
    pub aux: Option<AuxLayers>,
    /// 北冥：光路通道，请求了才有（`KernelFilm::film_lightpath_first` 不是 0）。
    pub light_paths: Option<LightPathLayers>,
    pub samples: u32,
    /// 北冥：每个像素实际采了的样本数的均值（`FILM_COMBINED` 的 w）：开了自适应采样时比 `samples` 少。
    pub samples_mean: f64,
}

/// 北冥：光路通道读回的几层（输出通道契约 3.1、5.11），每个像素一个值。
pub struct LightPathLayers {
    /// 八个光路通道，次序照 `LIGHT_PATH_NAMES`：直接光、间接光是光的累加和除以同类表面颜色的累加和（`light_path_divide`），
    /// 自发光、背景是样本均值。
    pub layers: [Vec<[f32; 3]>; 8],
    /// 三类表面颜色（漫反射、光泽、透射）的样本均值。不是登记的通道：照 Cycles 合成颜色时用。
    pub colors: [Vec<[f32; 3]>; 3],
}

/// 北冥：辅助样本那一趟写下的几层（每个像素一个，不做平均），加上从颜色样本数出来的覆盖率。
pub struct AuxLayers {
    /// 平面深度（米）；什么都没打到：1e10。
    pub depth: Vec<f32>,
    /// 实体编号；没打到或不属于任何实体：0。
    pub id: Vec<u32>,
    /// 法线，相机空间（相机看 -Z、Y 向上），长度 1；什么都没打到：0。
    pub normal: Vec<[f32; 3]>,
    /// 首次命中的实体编号等于 `id` 的颜色样本数除以样本数。
    pub coverage: Vec<f32>,
    /// 辅助样本的命中点（世界坐标）与物体表下标加 1；没打到：全 0（`FILM_AUX_HIT` 的原值）。motion 由它在宿主一侧求。
    pub hit: Vec<[f32; 4]>,
    /// 北冥：辅助样本命中的三角形（内核的全局号，`FILM_AUX_PRIM` 两半合起来）；没打到：0。变形网格的 motion 用它。
    pub prim: Vec<u32>,
}

impl Gpu {
    /// The GPU, waited for (the native shell; a browser has `new_async`: nothing may block there).
    #[cfg(not(target_arch = "wasm32"))]
    pub fn new() -> Result<Gpu> {
        pollster::block_on(Self::new_async())
    }

    /// `new`, with a host's own options instead of the environment's.
    #[cfg(not(target_arch = "wasm32"))]
    pub fn new_with(options: GpuOptions) -> Result<Gpu> {
        pollster::block_on(Self::new_async_with(options))
    }

    /// The adapter and the device come from futures: a browser resolves them from its event loop.
    pub async fn new_async() -> Result<Gpu> {
        Self::new_async_with(GpuOptions::from_env()).await
    }

    /// `new_async`, with a host's own options instead of the environment's.
    pub async fn new_async_with(options: GpuOptions) -> Result<Gpu> {
        let backends = wgpu::Backends::from_env().unwrap_or(wgpu::Backends::PRIMARY);
        let mut desc = wgpu::InstanceDescriptor::new_without_display_handle();
        desc.backends = backends;
        let instance = wgpu::Instance::new(desc);
        let adapter = instance
            .request_adapter(&wgpu::RequestAdapterOptions { power_preference: wgpu::PowerPreference::HighPerformance, force_fallback_adapter: false, compatible_surface: None, ..Default::default() })
            .await
            .map_err(|e| anyhow!("no GPU adapter: {e}"))?;
        let adapter_info = adapter.get_info();
        let al = adapter.limits();
        // The defaults, lowered where the adapter cannot meet them (the iOS Simulator's GPU allows 15 inter-stage
        // variables, not 16); on desktop GPUs this changes nothing.
        let mut limits = wgpu::Limits::default().or_worse_values_from(&al);
        limits.max_storage_buffer_binding_size = al.max_storage_buffer_binding_size;
        limits.max_buffer_size = al.max_buffer_size;
        limits.max_texture_array_layers = al.max_texture_array_layers;
        limits.max_texture_dimension_2d = al.max_texture_dimension_2d;
        // The merged binding layout (merged.rs): a browser's, where a stage has eight storage buffers; natively with
        // THREERT_MERGED=1, on software traversal (what a browser has) and the device held to the same eight (a
        // layout with more does not validate).
        let merged = cfg!(target_arch = "wasm32") || std::env::var("THREERT_MERGED").is_ok_and(|v| v == "1");
        limits.max_storage_buffers_per_shader_stage = if merged { crate::merged::STORAGE_BUFFERS } else { al.max_storage_buffers_per_shader_stage.min(31) };
        // Storage + uniform buffers and acceleration structures together (the translucency pass binds 24 storage
        // buffers, 25 with the loop guard's, 2 uniform ones and 2 structures; Metal allows 29).
        limits.max_buffers_and_acceleration_structures_per_shader_stage = al.max_buffers_and_acceleration_structures_per_shader_stage.min(31);
        limits.max_acceleration_structures_per_shader_stage = al.max_acceleration_structures_per_shader_stage;
        limits.max_blas_geometry_count = al.max_blas_geometry_count;
        limits.max_blas_primitive_count = al.max_blas_primitive_count;
        limits.max_tlas_instance_count = al.max_tlas_instance_count;
        let hwrt = !merged && adapter.features().contains(wgpu::Features::EXPERIMENTAL_RAY_QUERY) && std::env::var("THREERT_HWRT").map(|v| v != "0").unwrap_or(true);
        let timestamps = adapter.features().contains(wgpu::Features::TIMESTAMP_QUERY);
        let mut features = if hwrt { wgpu::Features::EXPERIMENTAL_RAY_QUERY } else { wgpu::Features::empty() };
        if timestamps {
            features |= wgpu::Features::TIMESTAMP_QUERY;
        }
        // Compiled pipelines kept between runs, where a host gave a directory and the backend has a cache.
        let cache_feature = options.pipeline_cache.as_ref().and_then(|_| crate::pipeline_cache::PipelineCache::feature(&adapter, &adapter_info));
        features |= cache_feature.unwrap_or(wgpu::Features::empty());
        let (device, queue) = adapter.request_device(&wgpu::DeviceDescriptor {
            label: Some("threert"),
            required_features: features,
            required_limits: limits,
            // Ray queries are still flagged experimental in wgpu 31.
            experimental_features: if hwrt { unsafe { wgpu::ExperimentalFeatures::enabled() } } else { wgpu::ExperimentalFeatures::disabled() },
            ..Default::default()
        }).await?;
        let pipeline_cache = cache_feature.and_then(|_| crate::pipeline_cache::PipelineCache::open(&device, options.pipeline_cache.as_ref()?, &adapter_info));
        let uniform_tables = options.uniform_tables_on(merged, cfg!(target_os = "android"));
        let whole_tables = !merged && !options.table_views_on(merged, cfg!(target_os = "android"));
        let switches = options.kernel;
        let src = kernel_template();
        // Bounds checks are not needed: all indices come from our own BVH / scene builder.
        let module = unsafe {
            let wgsl = kernel_wgsl(&src, &KernelVariant { merged, uniform_tables, whole_tables, guard: loop_guard_of(false), ..KernelVariant::new(hwrt, switches, 0) });
            device.create_shader_module_trusted(wgpu::ShaderModuleDescriptor { label: Some("pathtrace"), source: wgpu::ShaderSource::Wgsl(wgsl.into()) }, kernel_checks())
        };
        let [entries, vis_entries] = kernel_layout_entries(LayoutShape { hwrt, merged, uniform_tables, whole_tables, guard: guard_room(hwrt) });
        let layout = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor { label: None, entries: &entries });
        let vis_layout = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor { label: Some("vis"), entries: &vis_entries });
        let one = device.create_texture(&wgpu::TextureDescriptor {
            label: Some("no vis"),
            size: wgpu::Extent3d { width: 1, height: 1, depth_or_array_layers: 1 },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: wgpu::TextureFormat::R32Uint,
            usage: wgpu::TextureUsages::TEXTURE_BINDING,
            view_formats: &[],
            texture_binding_view_dimension: None,
        });
        let no_vis_view = one.create_view(&Default::default());
        let no_grid_view = grid_texture(&device, "no grid", [1, 1, 1], false).create_view(&Default::default());
        let no_vis_bufs = KernelBufs::new(&device, merged, guard_room(hwrt), 1, 64, 64, 64, 64);
        let no_vis = vis_bind_group(&device, &vis_layout, &no_vis_view, &no_vis_bufs, true);
        let pl = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor { label: None, bind_group_layouts: &[Some(&layout), Some(&vis_layout)], immediate_size: 0 });
        Ok(Gpu { instance, adapter, timestamps, device, queue, adapter_info, uniform_tables, whole_tables, switches, pipeline_cache, source: src, module, merged, modules: Default::default(), pipeline_layout: pl, pipelines: Default::default(), layout, vis_layout, no_vis, no_vis_bufs, no_vis_view, no_grid_view, hwrt, pages: Default::default(), proc_cache: Default::default(), proc_blases: Default::default(), time_tlas: false, tri_blases: Default::default(), readback: Default::default(), #[cfg(test)] keep_blases: false })
    }

    /// 北冥：`core-render info --limits` 打的全文：适配器的信息、上限与特性，加上这台设备实际申请到的上限与特性
    /// （`new_async_with` 照适配器抬高的几项、只请求的三样特性，都在 `device*` 两项里看得到）。
    pub fn limits_report(&self) -> serde_json::Value {
        let i = &self.adapter_info;
        serde_json::json!({
            "format": "core-limits/0.1",
            "adapter": { "name": i.name, "vendor": i.vendor, "device": i.device, "deviceType": format!("{:?}", i.device_type), "driver": i.driver, "driverInfo": i.driver_info, "backend": format!("{:?}", i.backend), "subgroupMinSize": i.subgroup_min_size, "subgroupMaxSize": i.subgroup_max_size },
            "hwrt": self.hwrt,
            "merged": self.merged,
            "adapterLimits": limits_json(&self.adapter.limits()),
            "adapterFeatures": features_json(self.adapter.features()),
            "deviceLimits": limits_json(&self.device.limits()),
            "deviceFeatures": features_json(self.device.features()),
        })
    }

    /// Whether this device's kernel buffers have the loop guard's count (`guard_room`; always in the merged layout).
    pub fn guard_room(&self) -> bool {
        guard_room(self.hwrt)
    }

    /// The pipeline cache for the descriptor of a pipeline about to be made (None: nothing is kept between runs).
    pub fn cache(&self) -> Option<&wgpu::PipelineCache> {
        self.pipeline_cache.as_ref().map(|c| c.for_pipeline())
    }

    /// The pipelines made since the last call, to the cache's file (pipeline_cache.rs: nothing when none was made, or
    /// the cache already had them). The renderer calls it after it compiles a kernel variant, a scene's passes and
    /// the live passes; a host that makes pipelines of its own with `cache` calls it after them.
    pub fn save_pipeline_cache(&self) -> Result<()> {
        if let Some(c) = &self.pipeline_cache {
            c.save()?;
        }
        Ok(())
    }

    /// The path-tracing kernel specialised for a scene (feature mask + material functions), compiled on first use.
    pub fn pipeline(&self, k: &Kernel) -> Result<wgpu::ComputePipeline> {
        self.pipeline_of(k, FilmSwitches::default(), COLOR_ENTRY)
    }

    /// 北冥：`pipeline`，指定这次渲染的编译开关（`FilmSwitches`：辅助层、像素滤波表、Cycles 的夹取）与入口（`COLOR_ENTRY`、
    /// `AUX_ENTRY`）。
    pub fn pipeline_of(&self, k: &Kernel, film: FilmSwitches, entry: &'static str) -> Result<wgpu::ComputePipeline> {
        let mut cache = crate::lock::lock(&self.pipelines, "着色器管线缓存")?;
        cached_try(&mut cache, (k.features, k.hash, film, entry), || {
                let module = self.kernel_module(k, film)?;
                let constants = k.constants();
                let p = self.device.create_compute_pipeline(&wgpu::ComputePipelineDescriptor {
                    label: Some("pathtrace"),
                    layout: Some(&self.pipeline_layout),
                    module: &module,
                    entry_point: Some(entry),
                    compilation_options: wgpu::PipelineCompilationOptions { constants: &constants, ..Default::default() },
                    cache: self.cache(),
                });
                self.save_pipeline_cache()?;
                Ok(p)
        })
    }

    /// The variant: this device's traversal, switches, layout and loop guard, this scene's features (`kernel_module`).
    pub(crate) fn kernel_variant(&self, k: &Kernel, film: FilmSwitches) -> KernelVariant {
        KernelVariant { merged: self.merged, uniform_tables: self.uniform_tables, whole_tables: self.whole_tables, guard: loop_guard_of(false), aux: film.aux, pixel_filter: film.pixel_filter, sample_clamp: film.sample_clamp, light_passes: film.light_passes, full_attrs: !k.compact_attrs(), adaptive_sampling: film.adaptive_sampling, caustics_reflective_off: film.caustics_reflective_off, caustics_refractive_off: film.caustics_refractive_off, ..KernelVariant::new(self.hwrt, self.switches, k.features & F_SOURCE) }
    }

    /// The kernel module for a scene: the shared one, or with its material functions spliced in.
    fn kernel_module(&self, k: &Kernel, film: FilmSwitches) -> Result<wgpu::ShaderModule> {
        let patches = k.features & F_SOURCE;
        if film == FilmSwitches::default() && patches == 0 && k.functions.is_empty() && k.volume_functions.is_empty() && k.geometry_functions.is_empty() && k.graph_functions.is_empty() {
            return Ok(self.module.clone());
        }
        let mut mods = crate::lock::lock(&self.modules, "着色器模块缓存")?;
        cached_try(&mut mods, (k.hash, patches, film), || {
                let src = kernel_source(&self.source, k)?;
                // The variant: this device's traversal, switches, layout and loop guard, this scene's features.
                let v = self.kernel_variant(k, film);
                // A scene's functions that do not compile (a game's own WGSL) cost the game its functions, not the
                // app its renderer: the kernel is made without them, and the game's log says why. (A panic here took
                // the engine down, and ThreeRT for Android then took the device for one without a renderer.)
                let wgsl = try_kernel_wgsl(&src, &v).unwrap_or_else(|e| {
                    // 北冥：节点图编出来的代码编不过是编译器的错，不许丢掉节点图接着渲
                    assert!(k.graph_functions.is_empty(), "材质节点图编出的内核编不过：{e}");
                    let msg = format!("this scene's material, volume or geometry functions do not compile, so it is drawn without them: {e}");
                    #[cfg(all(not(target_arch = "wasm32"), feature = "script-runtime"))]
                    crate::script::engine_log("error", &msg);
                    #[cfg(not(all(not(target_arch = "wasm32"), feature = "script-runtime")))]
                    eprintln!("{msg}");
                    kernel_wgsl(&self.source, &v)
                });
                Ok(unsafe { self.device.create_shader_module_trusted(wgpu::ShaderModuleDescriptor { label: Some("pathtrace+functions"), source: wgpu::ShaderSource::Wgsl(wgsl.into()) }, kernel_checks()) })
        })
    }

    /// 北冥：测试用：内核模板换成 `src`，共用的模块照它重编（比对两种内核写法渲出来是否逐位相同的测试用）。
    #[cfg(test)]
    pub(crate) fn with_template(mut self, src: String) -> Gpu {
        let wgsl = kernel_wgsl(&src, &KernelVariant { merged: self.merged, uniform_tables: self.uniform_tables, whole_tables: self.whole_tables, guard: loop_guard_of(false), ..KernelVariant::new(self.hwrt, self.switches, 0) });
        self.module = unsafe { self.device.create_shader_module_trusted(wgpu::ShaderModuleDescriptor { label: Some("pathtrace"), source: wgpu::ShaderSource::Wgsl(wgsl.into()) }, kernel_checks()) };
        self.source = src;
        self
    }

    /// 北冥：只读校验内核与可选材质函数的 WESL 翻译及真实 GPU/Naga 着色器编译，
    /// 不污染常驻模块或管线缓存、不 panic、不毒化锁；成功返回校验耗时（毫秒）。
    #[cfg(not(target_arch = "wasm32"))]
    pub fn check_wgsl(&self, material_functions: Option<&str>, switches: KernelSwitches, hwrt: bool) -> Result<f64> {
        if hwrt && !self.hwrt {
            return Err(anyhow!("当前设备未开启硬件光追（hwrt），无法校验 hwrt=true 内核"));
        }
        let t0 = Instant::now();
        let functions = material_functions.map(str::trim).filter(|s| !s.is_empty());
        let src = match functions {
            None => self.source.clone(),
            Some(code) => {
                let stripped = without_comments(code);
                let mut block = String::from(code);
                block.push('\n');
                for (name, stub) in [
                    ("material_function", "fn material_function(f: i32, i: MatIn, m: Material, base: MatOut) -> MatOut { return base; }\n"),
                    ("alpha_material_function", "fn alpha_material_function(f: i32, i: MatIn, m: Material, base: MatOut) -> MatOut { return base; }\n"),
                    ("emissive_material_function", "fn emissive_material_function(f: i32, i: MatIn, m: Material, base: MatOut) -> MatOut { return base; }\n"),
                ] {
                    if !defines_wgsl_fn(&stripped, name) {
                        block.push_str(stub);
                    }
                }
                splice(&self.source, "material-functions", &block)?
            }
        };
        let v = KernelVariant {
            merged: self.merged,
            uniform_tables: self.uniform_tables,
            whole_tables: self.whole_tables,
            guard: loop_guard_of(false),
            // 北冥：带材质函数的场景（`F_FUNC`）三角形属性照完整的存法，校验也照它
            full_attrs: functions.is_some(),
            ..KernelVariant::new(hwrt, switches, 0)
        };
        let wgsl = try_kernel_wgsl(&src, &v).map_err(|e| anyhow!("{e}"))?;
        let internal = self.device.push_error_scope(wgpu::ErrorFilter::Internal);
        let validation = self.device.push_error_scope(wgpu::ErrorFilter::Validation);
        let _module = self.device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("check-wgsl"),
            source: wgpu::ShaderSource::Wgsl(wgsl.into()),
        });
        let val_err = pollster::block_on(validation.pop());
        let int_err = pollster::block_on(internal.pop());
        if let Some(err) = val_err.or(int_err) {
            return Err(anyhow!("WGSL 校验失败：{err}"));
        }
        Ok(t0.elapsed().as_secs_f64() * 1000.0)
    }

    /// A view's buffer of the trace's samples (`Uploaded::film`; film.wgsl `film`): `film.film_stride` vec4s a pixel
    /// (北冥：开渲前先按显卡的上限算大小，`film_bytes`), the largest buffer a view holds
    /// (`view_fits`).
    pub fn film_buffer(&self, w: u32, h: u32, film: &KernelFilm) -> Result<wgpu::Buffer> {
        let limits = self.device.limits();
        let size = film_bytes(w, h, film, (limits.max_storage_buffer_binding_size as u64).min(limits.max_buffer_size))?;
        Ok(self.device.create_buffer(&wgpu::BufferDescriptor { label: Some("film"), size, usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_SRC | wgpu::BufferUsages::COPY_DST, mapped_at_creation: false }))
    }

    /// Texture pages for the scene's texture set (see `texpack`), cached across uploads of the same set.
    fn texture_pages(&self, scene: &Scene, timings: &mut Vec<(String, f64)>) -> Result<(wgpu::TextureView, std::sync::Arc<Vec<[f32; 4]>>)> {
        let key = crate::texpack::set_key(&scene.textures);
        let mut cache = crate::lock::lock(&self.pages, "纹理页缓存")?;
        if let Some(p) = cache.as_ref() {
            if p.key == key {
                return Ok((p.view.clone(), p.info.clone()));
            }
        }
        let t = Instant::now();
        let d = &self.device;
        let packed = crate::texpack::pack(&scene.textures)?;
        let side = packed.side;
        let tex = d.create_texture(&wgpu::TextureDescriptor {
            label: Some("texture pages"),
            size: wgpu::Extent3d { width: side, height: side, depth_or_array_layers: packed.layers.len() as u32 },
            mip_level_count: crate::texpack::MIPS,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: wgpu::TextureFormat::Rgba8Unorm,
            usage: wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST,
            view_formats: &[],
            texture_binding_view_dimension: None,
        });
        for (z, chain) in packed.layers.iter().enumerate() {
            for (lvl, img) in chain.iter().enumerate() {
                self.queue.write_texture(
                    wgpu::TexelCopyTextureInfo { texture: &tex, mip_level: lvl as u32, origin: wgpu::Origin3d { x: 0, y: 0, z: z as u32 }, aspect: wgpu::TextureAspect::All },
                    img.as_raw(),
                    wgpu::TexelCopyBufferLayout { offset: 0, bytes_per_row: Some(img.width() * 4), rows_per_image: Some(img.height()) },
                    wgpu::Extent3d { width: img.width(), height: img.height(), depth_or_array_layers: 1 },
                );
            }
        }
        let view = tex.create_view(&wgpu::TextureViewDescriptor { dimension: Some(wgpu::TextureViewDimension::D2Array), ..Default::default() });
        let info = std::sync::Arc::new(packed.info);
        timings.push(("texture_pages_ms".into(), t.elapsed().as_secs_f64() * 1000.0));
        *cache = Some(Pages { key, view: view.clone(), info: info.clone() });
        Ok((view, info))
    }

    /// Uploads a prepared scene (geometry, materials, textures, environment, acceleration structures) and returns the
    /// bind group used by both the offline and the live kernels. `film` is the output buffer (`film_buffer`).
    #[allow(clippy::too_many_arguments)]
    pub fn upload(&self, scene: &Scene, film: &wgpu::Buffer, tri_verts: &[[f32; 4]], groups: [usize; GROUPS], nodes: &[u8], emitters: &[[f32; 4]], emitter_tris: &[crate::GpuEmitterTri], light_tree: &[[f32; 4]], env: &EnvMap, env_cdf: &[f32], energy: &[[f32; 4]], timings: &mut Vec<(String, f64)>) -> Result<Uploaded> {
        let d = &self.device;
        let t0 = Instant::now();
        // (The vertices too: the kernel's tree over no triangle is a leaf of triangle 0, which these zeros make a
        // triangle without area; bvh.rs `EMPTY`.)
        let buf = |label: &str, bytes: &[u8], usage: wgpu::BufferUsages| {
            let data: &[u8] = if bytes.is_empty() { &[0u8; 512] } else { bytes };
            d.create_buffer_init(&wgpu::util::BufferInitDescriptor { label: Some(label), contents: data, usage })
        };
        let records: Vec<crate::scene::GpuInstance> = scene.gpu_instances.iter().chain(&scene.proc_records).copied().collect();
        let kernel = Kernel::new(scene, groups);
        // 北冥：三角形属性的存法跟着内核走（`compact_attrs`）
        let compact = kernel.compact_attrs();
        let attr_bytes = (scene.attrs.len() * if compact { std::mem::size_of::<crate::scene::GpuTriAttrCompact>() } else { std::mem::size_of::<crate::scene::GpuTriAttr>() }) as u64;
        // 北冥：最大的三块在建之前先对设备的上限（`storage_fits`；过程几何那一块 `upload_words` 自己查）。离线渲染不在原地改几何，
        // 三角形、实例记录、物体表都不留编辑余量
        let limit = d.limits().max_storage_buffer_binding_size as u64;
        storage_fits("三角形顶点", std::mem::size_of_val(tri_verts) as u64, limit)?;
        storage_fits("三角形属性", attr_bytes, limit)?;
        storage_fits("加速结构节点", nodes.len() as u64, limit)?;
        let st = wgpu::BufferUsages::STORAGE;
        let edit = st | wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::COPY_SRC;
        // 北冥：硬件求交的 BLAS 直接从这块建（`BLAS_VERTEX_STRIDE`），不另存一份顶点；软件求交的设备没开光追特性，不能带这个用途
        let blas_input = if self.hwrt { wgpu::BufferUsages::BLAS_INPUT } else { wgpu::BufferUsages::empty() };
        let b_verts = buf("verts", bytemuck::cast_slice(tri_verts), edit | blas_input);
        let dynamic_first: usize = groups[..4].iter().sum();
        // The dynamic tail (groups 4..8; the instanced pool follows it, its deforming meshes first: theirs too).
        let dynamic_end: usize = groups.iter().sum::<usize>() + crate::scene::deforming_pool(&scene.meshes);
        let prev = &tri_verts[(dynamic_first * 3).min(tri_verts.len())..(dynamic_end * 3).min(tri_verts.len())];
        let b_prev = buf("prev verts", bytemuck::cast_slice(prev), edit);
        // The vertex colours' bytes on the GPU.
        timings.push(("vcolor_mb".into(), (scene.gpu_vcolors.len() * 4) as f64 / (1 << 20) as f64));
        // 北冥：紧凑的存法直接写进新缓冲的映射，不在处理器上另拷一份
        let b_attrs = if compact && !scene.attrs.is_empty() {
            let b = d.create_buffer(&wgpu::BufferDescriptor { label: Some("attrs"), size: attr_bytes, usage: edit, mapped_at_creation: true });
            {
                let mut m = b.slice(..).get_mapped_range_mut().expect("mapped at creation");
                let (records, _) = m.slice(..).into_chunks::<{ std::mem::size_of::<crate::scene::GpuTriAttrCompact>() }>();
                records.write_iter(scene.attrs.iter().map(|a| bytemuck::cast(crate::scene::GpuTriAttrCompact::from(a))));
            }
            b.unmap();
            b
        } else {
            buf("attrs", bytemuck::cast_slice(&scene.attrs), edit)
        };
        // 北冥：三角形两块缓冲实际分配的字节数（`pack-info --upload` 的显存账）
        timings.push(("verts_bytes".into(), b_verts.size() as f64));
        timings.push(("attrs_bytes".into(), b_attrs.size() as f64));
        let b_nodes = buf("nodes", nodes, st);
        // What the triangles hold on the GPU besides their BLASes: vertices (a, b, c), attributes, the software BVH's nodes
        // (ROADMAP § 6 step 2's table: a meshed representation against voxel data).
        timings.push(("tri_data_mb".into(), (std::mem::size_of_val(tri_verts) as u64 + attr_bytes + nodes.len() as u64) as f64 / (1 << 20) as f64));
        let (words, region_words) = self.upload_words(scene, env_cdf, timings)?;
        // Density grids: field A of each in the atlas (stacked along z), their data.
        let grids = (!scene.grids.is_empty()).then(|| {
            // 网格非空（外层 `then`），逐轴取最大值：空表时 fold 给 0，与 `max()` 的结果一致而不 panic。
            let dims = [scene.grids.iter().map(|g| g.dims[0]).fold(0, u32::max), scene.grids.iter().map(|g| g.dims[1]).fold(0, u32::max), scene.grids.iter().map(|g| g.dims[2]).sum()];
            let atlas = grid_texture(d, "grid atlas", dims, true);
            for g in &scene.grids {
                if let Some(data) = &g.data {
                    self.write_grid(&atlas, g.z0, g.dims, data);
                }
            }
            GridsGpu { atlas }
        });
        let grid_view = grids.as_ref().map_or_else(|| self.no_grid_view.clone(), |g| g.atlas.create_view(&Default::default()));
        let b_film = film.clone();
        let b_params = d.create_buffer(&wgpu::BufferDescriptor { label: Some("params"), size: std::mem::size_of::<Params>() as u64, usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST, mapped_at_creation: false });

        let (tex_view, tex_info) = self.texture_pages(scene, timings)?;
        // The scene's tables, the sections of one buffer (heap.rs), written as it is made (the procedural objects' records
        // follow the model instances').
        let none = [crate::scene::GpuInstance::default()];
        let spheres = crate::light_groups(&scene.lights);
        // 北冥：材质表在这里统一写能量补偿那一位（全局开关：预设的 energyCompensation，非 0 即开；`Params::set_preset`
        // 把同一个数写进 misc.z 给上游顶替读）。
        let materials = crate::scene::with_energy_compensation(&scene.materials, scene.preset.native.energy_compensation != 0.0);
        // 北冥：物体扩展表，每个物体一项：场景包读入器填了就用它的，否则全 0。
        let n_objects = scene.objects.len() / scene.object_stride();
        let object_ext = if scene.object_ext.len() == n_objects { scene.object_ext.clone() } else { vec![crate::scene::GpuObjectExt::default(); n_objects] };
        let parts: [(Table, &[u8]); Table::COUNT] = [
            (Table::LightTree, bytemuck::cast_slice(light_tree)),
            (Table::Materials, bytemuck::cast_slice(&materials)),
            (Table::Lights, bytemuck::cast_slice(&scene.lights)),
            (Table::LightGroups, bytemuck::cast_slice(&spheres)),
            (Table::Emitters, bytemuck::cast_slice(emitters)),
            (Table::TexInfo, bytemuck::cast_slice(&tex_info[..])),
            (Table::Objects, bytemuck::cast_slice(&scene.objects)),
            (Table::Instances, bytemuck::cast_slice(if records.is_empty() { &none[..] } else { &records[..] })),
            (Table::Media, bytemuck::cast_slice(&scene.media)),
            (Table::Energy, bytemuck::cast_slice(energy)),
            (Table::GlassEnergy, bytemuck::cast_slice(crate::glass_energy_lut())),
            (Table::EmitterTris, bytemuck::cast_slice(emitter_tris)),
            (Table::ObjectExt, bytemuck::cast_slice(&object_ext)),
            (Table::GgxGenSchlickIorS, bytemuck::cast_slice(&crate::ggx_gen_schlick_tables()[..crate::GGX_GEN_SCHLICK_LEN])),
            (Table::GgxGenSchlickS, bytemuck::cast_slice(&crate::ggx_gen_schlick_tables()[crate::GGX_GEN_SCHLICK_LEN..])),
            (Table::Patterns, bytemuck::cast_slice(&scene.patterns)),
            (Table::GgxGlassTables, bytemuck::cast_slice(crate::ggx_glass_tables())),
            (Table::CyclesVolumes, bytemuck::cast_slice(&scene.cycles_volumes)),
            (Table::ToonMaterials, bytemuck::cast_slice(&scene.toon_materials)),
        ];
        assert!(parts.iter().enumerate().all(|(k, p)| p.0.index() == k), "the tables in `Table`'s order");
        storage_fits("各张表", Heap::<Table>::size_for(&parts.map(|p| p.1.len() as u64)), limit)?;
        let heap = Heap::filled(d, &parts.map(|p| p.1.len() as u64), |put| parts.iter().for_each(|p| put(p.0, 0, p.1)));
        timings.push(("instances_bytes".into(), heap.cap(Table::Instances) as f64));

        let env_tex = self.env_texture(env);
        let env_view = env_tex.create_view(&Default::default());
        let sampler = d.create_sampler(&wgpu::SamplerDescriptor {
            address_mode_u: wgpu::AddressMode::Repeat,
            address_mode_v: wgpu::AddressMode::Repeat,
            mag_filter: wgpu::FilterMode::Linear,
            min_filter: wgpu::FilterMode::Linear,
            mipmap_filter: wgpu::MipmapFilterMode::Linear,
            ..Default::default()
        });
        // Hardware acceleration structures, one BLAS per traversal group (see `Prepared::groups`): shadow casters have
        // mask 1, the rest mask 2; alpha-cutout groups are non-opaque so the ray query reports candidates to test.
        let mut accel = None;
        if self.hwrt {
            let tb = Instant::now();
            let huge_scene = huge(groups, !scene.gpu_instances.is_empty());
            let mut first = 0usize;
            let groups: Vec<(usize, usize, u8, bool)> = groups
                .iter()
                .enumerate()
                .map(|(g, &count)| {
                    let r = (first, count, if g % 4 < 2 { 1u8 } else { 2u8 }, g % 2 == 0);
                    first += count;
                    r
                })
                .collect();
            let pool_first = first;
            let mut t = d.create_tlas(&wgpu::CreateTlasDescriptor { label: Some("tlas"), max_instances: (GROUPS + scene.instances.len() + scene.procs.len()) as u32, flags: wgpu::AccelerationStructureFlags::PREFER_FAST_TRACE, update_mode: wgpu::AccelerationStructureUpdateMode::Build });
            let sizes: Vec<wgpu::BlasTriangleGeometrySizeDescriptor> = groups
                .iter()
                .map(|&(_, count, _, opaque)| wgpu::BlasTriangleGeometrySizeDescriptor {
                    vertex_format: wgpu::VertexFormat::Float32x3,
                    vertex_count: (count * 3) as u32,
                    index_format: None,
                    index_count: None,
                    flags: if opaque { wgpu::AccelerationStructureGeometryFlags::OPAQUE } else { wgpu::AccelerationStructureGeometryFlags::empty() },
                })
                .collect();
            // Instanced meshes: one opaque model-space BLAS each, a TLAS instance per placement (custom data
            // INSTANCE_BIT | record; shadow casters mask 1).
            // Per mesh: (first triangle, count, opaque) geometries: the opaque part, then the cutout part (any-hit).
            let mesh_parts: Vec<Vec<(u32, u32, bool)>> = scene.meshes.iter().map(mesh_parts).collect();
            // 北冥：BLAS 跨帧复用。每个 BLAS 的键：分组号（网格记 GROUPS）、建法（快建还是快追）、各段的三角形数与是否不透明、
            // 各段顶点的字节。静止的件（场景包里每个网格都在模型空间，动的只是实例矩阵）下一帧键不变，直接用上一次建好的；
            // 动了的分组、换了姿态的网格键变了，照常新建
            let tk = Instant::now();
            let key_of = |tag: usize, fast_build: bool, ps: &[(u32, u32, bool)]| -> [u8; 32] {
                use sha2::{Digest, Sha256};
                let mut h = Sha256::new();
                h.update((tag as u32).to_le_bytes());
                h.update([fast_build as u8]);
                for &(first, count, opaque) in ps {
                    h.update(count.to_le_bytes());
                    h.update([opaque as u8]);
                    h.update(bytemuck::cast_slice(&tri_verts[first as usize..(first + count) as usize]));
                }
                h.finalize().into()
            };
            let group_keys: Vec<Option<[u8; 32]>> = {
                use rayon::prelude::*;
                groups.par_iter().enumerate().map(|(i, &(first, count, _, opaque))| (count > 0).then(|| key_of(i, i >= 4, &[((first * 3) as u32, (count * 3) as u32, opaque)]))).collect()
            };
            let mesh_keys: Vec<[u8; 32]> = {
                use rayon::prelude::*;
                mesh_parts.par_iter().zip(scene.meshes.par_iter()).map(|(ps, m)| key_of(GROUPS, m.deforms, &ps.iter().map(|&(first, count, opaque)| ((pool_first as u32 + first) * 3, count * 3, opaque)).collect::<Vec<_>>())).collect()
            };
            timings.push(("blas_key_ms".into(), tk.elapsed().as_secs_f64() * 1000.0));
            let mesh_sizes: Vec<Vec<wgpu::BlasTriangleGeometrySizeDescriptor>> = mesh_parts.iter().map(|parts| parts.iter().map(|&(_, count, opaque)| blas_size(count * 3, opaque)).collect()).collect();
            // Dynamic groups (4..8) are rebuilt whenever something in them moves: built fast rather than traced fast
            // (the C slice's ~100 k moving triangles: rebuild 4.14 -> 3.1 ms a frame, trace unchanged). Deforming meshes
            // (shared poses) are rebuilt every new pose: built fast too. 北冥：其余（静止的）建完就压缩（`ALLOW_COMPACTION`）
            #[cfg(not(test))]
            let compaction = wgpu::AccelerationStructureFlags::ALLOW_COMPACTION;
            #[cfg(test)]
            let compaction = if self.keep_blases { wgpu::AccelerationStructureFlags::empty() } else { wgpu::AccelerationStructureFlags::ALLOW_COMPACTION };
            let flags_of = |fast_build: bool| if fast_build { wgpu::AccelerationStructureFlags::PREFER_FAST_BUILD } else { wgpu::AccelerationStructureFlags::PREFER_FAST_TRACE | compaction };
            // 每个三角形 BLAS（非空的分组在前，网格在后）：（位置：分组号或 GROUPS + 网格号，键，建法，各段尺寸，各段首顶点，各段顶点数与是否不透明）
            let mut wanted = vec![];
            for (i, &(first, count, _, opaque)) in groups.iter().enumerate().filter(|g| g.1 .1 > 0) {
                wanted.push((i, group_keys[i].expect("a group with triangles has a key"), flags_of(i >= 4), vec![sizes[i].clone()], vec![(first * 3) as u32], vec![((first * 3) as u32, (count * 3) as u32, opaque)]));
            }
            for (j, ((m, key), ps)) in scene.meshes.iter().zip(&mesh_keys).zip(&mesh_parts).enumerate() {
                let parts: Vec<(u32, u32, bool)> = ps.iter().map(|&(first, count, opaque)| ((pool_first as u32 + first) * 3, count * 3, opaque)).collect();
                wanted.push((GROUPS + j, *key, flags_of(m.deforms), mesh_sizes[j].clone(), parts.iter().map(|p| p.0).collect(), parts));
            }
            // What the triangle BLASes hold (the driver's sizes before compaction; each instanced mesh once), and what each
            // takes to build. 北冥：显存账照这次建的写法问驱动（预建尺寸）
            let sizes_of = accel_bytes(d, &b_verts, BLAS_VERTEX_STRIDE, &wanted.iter().map(|w| (w.5.clone(), w.2)).collect::<Vec<_>>(), (GROUPS + scene.instances.len() + scene.procs.len()) as u32);
            let mut blas_per_tri = 0.0;
            if let Some((each, tlas)) = &sizes_of {
                let blas: u64 = each.iter().map(|e| e.0).sum();
                let tris: u64 = wanted.iter().flat_map(|w| &w.5).map(|p| p.1 as u64 / 3).sum();
                timings.push(("tri_blas_mb".into(), blas as f64 / (1 << 20) as f64));
                blas_per_tri = blas as f64 / tris.max(1) as f64;
                timings.push(("blas_bytes".into(), blas as f64));
                timings.push(("tlas_bytes".into(), *tlas as f64));
            }
            // 北冥：要新建的分批建（每批不超过 `BLAS_BATCH_TRIS` 个三角形，一个网格超过就单独一批），静止的建完就压缩：驱动给出
            // 压缩后的尺寸，再拷一份紧凑的、放掉原件（`compact_blas`）。压缩不成（这个后端不支持）的留着原件。一批的压缩拷贝做完
            // （原件这时才放得掉）再建下一批，没压缩的原件与建的临时缓冲只多出最大的那一批的量。键相同的只建一个。
            let mut cache = crate::lock::lock(&self.tri_blases, "三角形 BLAS 缓存")?;
            let mut kept: std::collections::HashMap<[u8; 32], wgpu::Blas> = Default::default();
            let mut slots: Vec<Option<wgpu::Blas>> = vec![None; GROUPS + scene.meshes.len()];
            // 要新建的：（`wanted` 里的下标，要它的各个位置）
            let mut jobs: Vec<(usize, Vec<usize>)> = vec![];
            let mut job_of: std::collections::HashMap<[u8; 32], usize> = Default::default();
            for (k, w) in wanted.iter().enumerate() {
                if let Some(b) = kept.get(&w.1).or_else(|| cache.get(&w.1)).cloned() {
                    kept.insert(w.1, b.clone());
                    slots[w.0] = Some(b);
                } else if let Some(&j) = job_of.get(&w.1) {
                    jobs[j].1.push(w.0);
                } else {
                    job_of.insert(w.1, jobs.len());
                    jobs.push((k, vec![w.0]));
                }
            }
            timings.push(("blas_built".into(), jobs.len() as f64));
            timings.push(("blas_reused".into(), (wanted.len() - jobs.len()) as f64));
            let tris_of = |k: usize| wanted[k].5.iter().map(|p| p.1 as u64 / 3).sum::<u64>();
            let (mut start, mut scratch_peak, mut compacted) = (0, 0u64, 0);
            while start < jobs.len() {
                let mut end = start + 1;
                let mut tris = tris_of(jobs[start].0);
                while end < jobs.len() && tris + tris_of(jobs[end].0) <= BLAS_BATCH_TRIS {
                    tris += tris_of(jobs[end].0);
                    end += 1;
                }
                let batch = &jobs[start..end];
                if let Some((each, _)) = &sizes_of {
                    scratch_peak = scratch_peak.max(batch.iter().map(|j| each[j.0].1).sum());
                }
                let made: Vec<wgpu::Blas> = batch
                    .iter()
                    .map(|j| d.create_blas(&wgpu::CreateBlasDescriptor { label: Some("blas"), flags: wanted[j.0].2, update_mode: wgpu::AccelerationStructureUpdateMode::Build }, wgpu::BlasGeometrySizeDescriptors::Triangles { descriptors: wanted[j.0].3.clone() }))
                    .collect();
                let entries: Vec<wgpu::BlasBuildEntry> = batch
                    .iter()
                    .zip(&made)
                    .map(|(j, blas)| wgpu::BlasBuildEntry {
                        blas,
                        geometry: wgpu::BlasGeometries::TriangleGeometries(
                            wanted[j.0]
                                .3
                                .iter()
                                .zip(&wanted[j.0].4)
                                .map(|(size, &first_vertex)| wgpu::BlasTriangleGeometry { size, vertex_buffer: &b_verts, first_vertex, vertex_stride: BLAS_VERTEX_STRIDE, index_buffer: None, first_index: None, transform_buffer: None, transform_buffer_offset: None })
                                .collect(),
                        ),
                    })
                    .collect();
                let mut enc = d.create_command_encoder(&Default::default());
                enc.build_acceleration_structures(entries.iter(), std::iter::empty::<&wgpu::Tlas>());
                self.queue.submit([enc.finish()]);
                drop(entries);
                for (j, blas) in batch.iter().zip(&made) {
                    if wanted[j.0].2.contains(wgpu::AccelerationStructureFlags::ALLOW_COMPACTION) {
                        blas.prepare_compaction_async(|_| {});
                    }
                }
                self.device.poll(wgpu::PollType::wait_indefinitely())?;
                let mut batch_compacted = 0;
                for (j, blas) in batch.iter().zip(made) {
                    let blas = if blas.ready_for_compaction() {
                        batch_compacted += 1;
                        self.queue.compact_blas(&blas)
                    } else {
                        blas
                    };
                    kept.insert(wanted[j.0].1, blas.clone());
                    for &slot in &j.1 {
                        slots[slot] = Some(blas.clone());
                    }
                }
                // 北冥：压缩拷贝只是排进了队列，执行完原件才放得掉：先做完再建下一批，不然两批的原件叠在一起；最后一批做完了
                // 才能建 TLAS（建 TLAS 要读各 BLAS 的包围盒）
                if batch_compacted > 0 {
                    self.queue.submit([]);
                    self.device.poll(wgpu::PollType::wait_indefinitely())?;
                }
                compacted += batch_compacted;
                start = end;
            }
            *cache = kept;
            drop(cache);
            timings.push(("blas_compacted".into(), compacted as f64));
            if sizes_of.is_some() {
                timings.push(("blas_scratch_bytes".into(), scratch_peak as f64));
            }
            let blas_at = |slot: usize| slots[slot].as_ref().expect("every triangle BLAS made or reused");
            let mut base = 0;
            for (i, &(first, count, mask, _)) in groups.iter().enumerate() {
                if count == 0 {
                    continue;
                }
                // Custom data = the first triangle, or past 2^24 (F_HUGE) the group: `Params::group_first` has its first.
                let custom = if huge_scene { i as u32 } else { first as u32 };
                t[base] = Some(wgpu::TlasInstance::new(blas_at(i), [1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0], custom, mask, 0, wgpu::AccelerationStructureInstanceFlags::empty()));
                base += 1;
            }
            for (k, inst) in scene.instances.iter().enumerate() {
                let w = inst.world;
                let row = |r: usize| [w.x_axis[r], w.y_axis[r], w.z_axis[r], w.w_axis[r]];
                let [r0, r1, r2] = [row(0), row(1), row(2)];
                let xf = [r0[0], r0[1], r0[2], r0[3], r1[0], r1[1], r1[2], r1[3], r2[0], r2[1], r2[2], r2[3]];
                t[base + k] = Some(wgpu::TlasInstance::new(blas_at(GROUPS + inst.mesh as usize), xf, INSTANCE_BIT | k as u32, instance_mask(inst.cast_shadow, inst.hidden), 0, wgpu::AccelerationStructureInstanceFlags::empty()));
            }
            // Procedural geometry: one AABB BLAS per distinct geometry (object space; kept across uploads by the
            // geometry's hash, so a rebuild builds only new ones), and per mesh a TLAS instance of it after the model
            // instances, whose custom data is the mesh's record; its hits are told apart by their kind.
            let proc_base = base + scene.instances.len();
            let mut built = crate::lock::lock(&self.proc_blases, "程序化几何 BLAS 缓存")?;
            let mut kept: std::collections::HashMap<[u8; 32], (wgpu::Blas, u64)> = Default::default();
            let mut proc_new: Vec<(usize, wgpu::Buffer, wgpu::BlasAABBGeometrySizeDescriptor)> = vec![];
            let geo_blas: Vec<wgpu::Blas> = scene.proc_layout.as_ref().map_or(vec![], |l| {
                l.blobs
                    .iter()
                    .enumerate()
                    .map(|(k, (b, _))| {
                        let (blas, bytes) = built.get(&b.hash).cloned().unwrap_or_else(|| {
                            let size = wgpu::BlasAABBGeometrySizeDescriptor { primitive_count: (b.boxes.len() / 6) as u32, flags: wgpu::AccelerationStructureGeometryFlags::OPAQUE };
                            let blas = d.create_blas(&wgpu::CreateBlasDescriptor { label: Some("proc"), flags: wgpu::AccelerationStructureFlags::PREFER_FAST_TRACE, update_mode: wgpu::AccelerationStructureUpdateMode::Build }, wgpu::BlasGeometrySizeDescriptors::AABBs { descriptors: vec![size.clone()] });
                            let boxes = d.create_buffer_init(&wgpu::util::BufferInitDescriptor { label: Some("proc boxes"), contents: bytemuck::cast_slice(&b.boxes), usage: wgpu::BufferUsages::BLAS_INPUT });
                            let bytes = self.aabb_blas_bytes(&boxes, size.primitive_count).unwrap_or(0);
                            proc_new.push((k, boxes, size));
                            (blas, bytes)
                        });
                        kept.insert(b.hash, (blas.clone(), bytes));
                        blas
                    })
                    .collect()
            });
            // What the procedural BLASes hold on the GPU (each distinct geometry once; ROADMAP § 6 step 2's table).
            timings.push(("proc_blas_mb".into(), kept.values().map(|(_, b)| *b).sum::<u64>() as f64 / (1 << 20) as f64));
            *built = kept;
            drop(built);
            for (j, p) in scene.procs.iter().enumerate() {
                let record = (scene.gpu_instances.len() + j) as u32;
                anyhow::ensure!(record < INSTANCE_BIT, "too many instances for 23-bit custom data");
                let k = scene.proc_layout.as_ref().map_or(j, |l| l.blob_of[j]);
                t[proc_base + j] = Some(wgpu::TlasInstance::new(&geo_blas[k], tlas_rows(p.world), record, instance_mask(p.cast_shadow, p.hidden), 0, wgpu::AccelerationStructureInstanceFlags::empty()));
            }
            let entries: Vec<wgpu::BlasBuildEntry> = proc_new
                .iter()
                .map(|(k, boxes, size)| wgpu::BlasBuildEntry {
                    blas: &geo_blas[*k],
                    geometry: wgpu::BlasGeometries::AabbGeometries(vec![wgpu::BlasAabbGeometry { size, stride: 24, aabb_buffer: boxes, primitive_offset: 0 }]),
                })
                .collect();
            let mut enc = d.create_command_encoder(&Default::default());
            enc.build_acceleration_structures(entries.iter(), [&t]);
            self.queue.submit([enc.finish()]);
            self.device.poll(wgpu::PollType::wait_indefinitely())?;
            drop(entries);
            // 北冥：分段计时要分开 TLAS 时（`time_tlas`），建完之后单独把 TLAS 再建一遍、量它；另一段取「从开始建到建完」减去这一遍
            // TLAS，里面有键、BLAS 描述、分批的提交、压缩与等待，不只是建 BLAS（一个也不建时也有十几毫秒），所以叫 accel_minus_tlas_ms
            if self.time_tlas {
                let all = tb.elapsed().as_secs_f64() * 1000.0;
                let ttlas = Instant::now();
                let mut enc = d.create_command_encoder(&Default::default());
                enc.build_acceleration_structures(std::iter::empty::<&wgpu::BlasBuildEntry>(), [&t]);
                self.queue.submit([enc.finish()]);
                self.device.poll(wgpu::PollType::wait_indefinitely())?;
                let tlas = ttlas.elapsed().as_secs_f64() * 1000.0;
                timings.push(("accel_minus_tlas_ms".into(), all - tlas));
                timings.push(("tlas_build_ms".into(), tlas));
            }
            accel = Some(Accel { tlas: t, inst_base: base, proc_base, blas_per_tri });
            timings.push(("accel_build_ms".into(), tb.elapsed().as_secs_f64() * 1000.0));
            // 北冥：显存账：加速结构实际分配的字节数（显存分配器有报告的后端才有：Vulkan；压缩后的 BLAS 名叫「blas (compacted)」）
            if let Some(r) = d.generate_allocator_report() {
                let named = |p: &dyn Fn(&str) -> bool| r.allocations.iter().filter(|a| p(&a.name)).map(|a| a.size).sum::<u64>() as f64;
                timings.push(("blas_alloc_bytes".into(), named(&|n| n == "blas" || n == "blas (compacted)")));
                timings.push(("tlas_alloc_bytes".into(), named(&|n| n == "tlas")));
            }
        }
        // The uniform tables: four tables' sections again in uniform buffers (merged.rs `UNIFORM_TABLES`).
        let uniform = self.uniform_tables.then(|| {
            // What the scene has of each, against what its array holds.
            let used = [tex_info.len() as u64, scene.objects.len() as u64, records.len() as u64, scene.media.len() as u64];
            for note in uniform_overflow(used) {
                eprintln!("threert: {note}");
            }
            self.uniform_copies(&heap)
        });
        let bg_parts = BindParts { nodes: b_nodes, tex_view, env_view, sampler, grid_view };
        let bg = self.scene_bind_group(&SceneBuffers { params: &b_params, verts: &b_verts, attrs: &b_attrs, heap: &heap, words: &words, prev_verts: &b_prev, film: &b_film, parts: &bg_parts, accel: accel.as_ref(), uniform: uniform.as_ref() });
        self.queue.submit([]);
        self.device.poll(wgpu::PollType::wait_indefinitely())?;
        timings.push(("upload_ms".into(), t0.elapsed().as_secs_f64() * 1000.0));
        Ok(Uploaded { bg, bg_parts, heap, uniform, film: b_film, params: b_params, kernel, verts: b_verts, attrs: b_attrs, prev_verts: b_prev, dynamic_first, accel, grids, vcolors: !scene.gpu_vcolors.is_empty(), media_nodes: scene.media_nodes.clone(), media_hidden: std::cell::RefCell::new(scene.media.iter().map(|m| m.a[1] == crate::scene::MEDIUM_HIDDEN).collect()), words, cdf_words: env_cdf.len(), region_words, env_tex, shutter: None })
    }

    /// Bytes Metal allocates for an AABB BLAS over `count` boxes in `boxes` (its own size query through wgpu-hal; None
    /// on other backends).
    fn aabb_blas_bytes(&self, boxes: &wgpu::Buffer, count: u32) -> Option<u64> {
        #[cfg(target_vendor = "apple")]
        {
            use wgpu::hal::{api::Metal, Device as _};
            let d = unsafe { self.device.as_hal::<Metal>() }?;
            let b = unsafe { boxes.as_hal::<Metal>() }?;
            let entries = wgpu::hal::AccelerationStructureEntries::AABBs(vec![wgpu::hal::AccelerationStructureAABBs { buffer: Some(&*b), offset: 0, count, stride: 24, flags: wgpu::hal::AccelerationStructureGeometryFlags::OPAQUE }]);
            let s = unsafe { d.get_acceleration_structure_build_sizes(&wgpu::hal::GetAccelerationStructureBuildSizesDescriptor { entries: &entries, flags: wgpu::hal::AccelerationStructureBuildFlags::PREFER_FAST_TRACE }) };
            return Some(s.acceleration_structure_size);
        }
        #[allow(unreachable_code)]
        {
            let _ = (boxes, count);
            None
        }
    }

    /// Bytes Metal allocates for a triangle BLAS over the (first vertex, vertex count, opaque) geometries of `verts`
    /// (non-indexed Float32x3, as every triangle BLAS here; None on other backends).
    /// 北冥：加速结构占的字节数，取驱动给的预建尺寸（`get_acceleration_structure_build_sizes`，只问尺寸、不建）：`blases` 每项是
    /// 一个 BLAS，列它各段（不透明、不带下标、32 位浮点三分量顶点）的三角形数；`instances` 是 TLAS 的实例数。返回
    /// (每个 BLAS 的字节数, TLAS 的字节数, 建这些要的最大临时缓冲)。苹果显卡（Metal）与 Vulkan 有，别的后端 None。
    /// 驱动的尺寸只看个数与标志，不看顶点，所以拿一块小缓冲顶着就行（Vulkan 根本不读它）。
    pub fn as_sizes(&self, blases: &[Vec<u32>], instances: u32) -> Option<(Vec<u64>, u64, u64)> {
        let dummy = self.device.create_buffer(&wgpu::BufferDescriptor { label: Some("as-size"), size: 256, usage: wgpu::BufferUsages::BLAS_INPUT | wgpu::BufferUsages::TLAS_INPUT, mapped_at_creation: false });
        #[cfg(target_vendor = "apple")]
        {
            return as_sizes_on::<wgpu::hal::api::Metal>(&self.device, &dummy, blases, instances);
        }
        #[cfg(all(not(target_vendor = "apple"), not(target_arch = "wasm32")))]
        {
            return as_sizes_on::<wgpu::hal::api::Vulkan>(&self.device, &dummy, blases, instances);
        }
        #[allow(unreachable_code)]
        {
            let _ = (dummy, blases, instances);
            None
        }
    }

    /// The scene's 32-bit arrays (heap.rs `Stream`): the environment's CDF, the procedural region (scene::ProcLayout:
    /// headers and materials, then the geometries' blobs) and the vertex colours. Written straight into the new buffer's
    /// mapping; the blobs are copied on the GPU from the last upload when its geometries are the same. Returns the heap
    /// and the region's words in use.
    fn upload_words(&self, scene: &Scene, env_cdf: &[f32], timings: &mut Vec<(String, f64)>) -> Result<(Heap<Stream>, usize)> {
        let t = Instant::now();
        let l = scene.proc_layout.as_ref();
        let (head, blob_words) = l.map_or((0, 0), |l| (l.head.len(), l.blob_words));
        let colors: &[u8] = bytemuck::cast_slice(&scene.gpu_vcolors);
        let sizes = [(env_cdf.len() * 4) as u64, ((head + blob_words) * 4) as u64, colors.len() as u64];
        let (used, limit) = (Heap::<Stream>::size_for(&sizes), self.device.limits().max_storage_buffer_binding_size as u64);
        if used > limit {
            return Err(anyhow!("procedural geometry: {} MB of data, more than this device binds in one buffer ({} MB)", used >> 20, limit >> 20));
        }
        let blob_at = (head * 4) as u64;
        let blob_bytes = (blob_words * 4) as u64;
        let key = l.map(|l| l.key());
        let mut cache = crate::lock::lock(&self.proc_cache, "程序化几何堆缓存")?;
        let reuse = cache.as_ref().filter(|c| blob_bytes > 0 && Some(&c.key) == key.as_ref() && c.bytes == blob_bytes);
        // Reused blobs: the small parts written through the queue, the blobs copied on the GPU (a mapped buffer of the
        // whole size would be zero-filled on the CPU first: 17 ms for 256 MB). New ones: written into the mapping.
        let heap = match (reuse, l) {
            (Some(c), Some(l)) => {
                let heap = Heap::new(&self.device, &sizes);
                heap.write(&self.queue, Stream::EnvCdf, 0, bytemuck::cast_slice(env_cdf));
                heap.write(&self.queue, Stream::Procs, 0, bytemuck::cast_slice(&l.head));
                heap.write(&self.queue, Stream::VertexColors, 0, colors);
                let mut e = self.device.create_command_encoder(&Default::default());
                e.copy_buffer_to_buffer(&c.buf, c.offset, &heap.buffer, heap.at(Stream::Procs) + blob_at, c.bytes);
                self.queue.submit([e.finish()]);
                heap
            }
            _ => Heap::filled(&self.device, &sizes, |put| {
                put(Stream::EnvCdf, 0, bytemuck::cast_slice(env_cdf));
                put(Stream::VertexColors, 0, colors);
                let Some(l) = l else { return };
                put(Stream::Procs, 0, bytemuck::cast_slice(&l.head));
                for (blob, off) in &l.blobs {
                    let mut at = blob_at + (off * 4) as u64;
                    let mut parts: Vec<&[u8]> = vec![bytemuck::cast_slice(&blob.boxes), bytemuck::cast_slice(&blob.data)];
                    if l.sw {
                        let (nodes, order) = blob.sw_bvh();
                        parts.extend([bytemuck::cast_slice::<_, u8>(nodes), bytemuck::cast_slice(order)]);
                    }
                    for part in parts {
                        put(Stream::Procs, at, part);
                        at += part.len() as u64;
                    }
                }
            }),
        };
        if let Some(key) = key {
            timings.push((if reuse.is_some() { "proc_copy_ms" } else { "proc_upload_ms" }.into(), t.elapsed().as_secs_f64() * 1000.0));
            // The procedural region's GPU bytes (headers, materials, blobs: boxes and data, once per distinct geometry).
            timings.push(("proc_data_mb".into(), ((head + blob_words) * 4) as f64 / (1 << 20) as f64));
            *cache = Some(ProcCache { key, buf: heap.buffer.clone(), offset: heap.at(Stream::Procs) + blob_at, bytes: blob_bytes });
        }
        Ok((heap, head + blob_words))
    }

    /// A grid's data (four f32 a cell) into the atlas, from layer `z0`.
    fn write_grid(&self, atlas: &wgpu::Texture, z0: u32, dims: [u32; 3], data: &[f32]) {
        let halves = grid_halves(data);
        self.queue.write_texture(
            wgpu::TexelCopyTextureInfo { texture: atlas, mip_level: 0, origin: wgpu::Origin3d { x: 0, y: 0, z: z0 }, aspect: wgpu::TextureAspect::All },
            bytemuck::cast_slice(&halves),
            wgpu::TexelCopyBufferLayout { offset: 0, bytes_per_row: Some(dims[0] * 8), rows_per_image: Some(dims[1]) },
            wgpu::Extent3d { width: dims[0], height: dims[1], depth_or_array_layers: dims[2] },
        );
    }

    /// An environment map's texture, with its texels.
    fn env_texture(&self, env: &EnvMap) -> wgpu::Texture {
        let t = self.device.create_texture(&wgpu::TextureDescriptor {
            label: Some("env"),
            size: wgpu::Extent3d { width: env.width, height: env.height, depth_or_array_layers: 1 },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: wgpu::TextureFormat::Rgba16Float,
            usage: wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST,
            view_formats: &[],
            texture_binding_view_dimension: None,
        });
        self.write_env_texels(&t, env);
        t
    }

    fn write_env_texels(&self, t: &wgpu::Texture, env: &EnvMap) {
        let half: Vec<u16> = env.texels.iter().flat_map(|t| t.iter().map(|v| half::f16::from_f32(v.min(65000.0)).to_bits())).collect();
        self.queue.write_texture(
            wgpu::TexelCopyTextureInfo { texture: t, mip_level: 0, origin: wgpu::Origin3d::ZERO, aspect: wgpu::TextureAspect::All },
            bytemuck::cast_slice(&half),
            wgpu::TexelCopyBufferLayout { offset: 0, bytes_per_row: Some(env.width * 8), rows_per_image: Some(env.height) },
            wgpu::Extent3d { width: env.width, height: env.height, depth_or_array_layers: 1 },
        );
    }

    /// The scene's bind group (group 0: pathtrace.wgsl's declarations, the layout `Gpu::new` makes).
    fn scene_bind_group(&self, b: &SceneBuffers) -> wgpu::BindGroup {
        let view = |binding: u32, v| wgpu::BindGroupEntry { binding, resource: wgpu::BindingResource::TextureView(v) };
        let p = b.parts;
        let mut entries = vec![
            buffer_entry(0, b.params),
            buffer_entry(1, b.verts),
            buffer_entry(2, b.attrs),
            buffer_entry(4, &b.heap.buffer),
            buffer_entry(5, &b.words.buffer),
            buffer_entry(6, b.prev_verts),
            view(7, &p.tex_view),
            wgpu::BindGroupEntry { binding: 8, resource: wgpu::BindingResource::Sampler(&p.sampler) },
            view(9, &p.env_view),
            view(10, &p.grid_view),
            buffer_entry(11, b.film),
        ];
        if !self.hwrt {
            entries.push(buffer_entry(3, &p.nodes));
        }
        if !self.merged && !self.whole_tables {
            for &(table, binding) in &crate::merged::TABLE_VIEWS {
                let copy = b.uniform.and_then(|u| u.iter().zip(&crate::merged::UNIFORM_TABLES).find(|(_, t)| t.binding == binding).map(|(c, _)| c));
                entries.push(match copy {
                    Some(c) => buffer_entry(binding, c),
                    None => wgpu::BindGroupEntry { binding, resource: b.heap.binding(table) },
                });
            }
        }
        if let Some(a) = b.accel {
            entries.push(wgpu::BindGroupEntry { binding: ACC_BINDING, resource: a.tlas.as_binding() });
        }
        self.device.create_bind_group(&wgpu::BindGroupDescriptor { label: None, layout: &self.layout, entries: &entries })
    }

    /// The loop guard's count as the GPU has it now (None: the kernels have no guard): the invocations it stopped since
    /// the buffers were made. Waits for the GPU.
    #[cfg(not(target_arch = "wasm32"))]
    pub fn guard_trips(&self, bufs: &KernelBufs) -> Result<Option<u32>> {
        let Some(g) = bufs.guard.as_ref().filter(|_| loop_guard_of(false).is_some()) else { return Ok(None) };
        let read = self.device.create_buffer(&wgpu::BufferDescriptor { label: Some("loop guard read"), size: 4, usage: wgpu::BufferUsages::MAP_READ | wgpu::BufferUsages::COPY_DST, mapped_at_creation: false });
        let mut e = self.device.create_command_encoder(&Default::default());
        e.copy_buffer_to_buffer(&g.buffer, g.offset, &read, 0, 4);
        self.queue.submit([e.finish()]);
        read.slice(..).map_async(wgpu::MapMode::Read, |_| {});
        self.device.poll(wgpu::PollType::wait_indefinitely())?;
        let n = u32::from_le_bytes(read.slice(..).get_mapped_range()?[..4].try_into().expect("four bytes"));
        Ok(Some(n))
    }

    /// The uniform tables' buffers (merged.rs `UNIFORM_TABLES`' order), filled from their sections as they are now.
    fn uniform_copies(&self, heap: &Heap<Table>) -> [wgpu::Buffer; 4] {
        let copies = crate::merged::UNIFORM_TABLES.each_ref().map(|t| {
            // (COPY_SRC: read back by the test that holds them to the tables, and by whoever diagnoses a driver.)
            self.device.create_buffer(&wgpu::BufferDescriptor { label: Some(t.name), size: t.stride * t.len as u64, usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::COPY_SRC, mapped_at_creation: false })
        });
        let mut e = self.device.create_command_encoder(&Default::default());
        Self::copy_uniform(&mut e, heap, &copies);
        self.queue.submit([e.finish()]);
        copies
    }

    fn copy_uniform(e: &mut wgpu::CommandEncoder, heap: &Heap<Table>, copies: &[wgpu::Buffer; 4]) {
        for (t, dst) in crate::merged::UNIFORM_TABLES.iter().zip(copies) {
            e.copy_buffer_to_buffer(&heap.buffer, heap.at(t.table), dst, 0, uniform_copy_bytes(heap.cap(t.table), dst.size()));
        }
    }

    /// The uniform tables: their sections as they are now, copied into the four uniform buffers. The renderer writes
    /// the tables' heap; the passes that read the scene read these copies, so they are made in their encoder, before
    /// them, each frame, after whatever writes a table on the GPU in that encoder (the particle passes write their
    /// objects' entries).
    pub fn sync_tables(&self, up: &Uploaded, e: &mut wgpu::CommandEncoder) {
        if let Some(u) = &up.uniform {
            Self::copy_uniform(e, &up.heap, u);
        }
    }

    /// 北冥：快门的下一步只动了实例与变形网格的三角形（与 `up` 留的副本 `ShutterCopy` 比，别的都相同）：在 `up` 上原位改，不整份
    /// 重传。重写实例记录与物体表两张表；变形网格那一段三角形的顶点与属性原样重写，它们的 BLAS 每一步新建（快建）、换进用它们的
    /// TLAS 实例；TLAS 换上这一刻各实例与程序几何的变换和掩码，与新的 BLAS 一起在显卡上建并等建完。别的三角形、属性、静止的 BLAS、
    /// 别的表与贴图都不碰。副本相同，两张表与 TLAS 的长度、池里各网格的位置就相同。`up` 没留副本、这一步动了这些之外的东西（静止的
    /// 三角形挪了、内核变体不同……）时不动 `up`，返回 false，调用方整份重传。
    #[cfg(not(target_arch = "wasm32"))]
    pub fn update_shutter_step(&self, up: &mut Uploaded, step: &ShutterStep) -> Result<bool> {
        let sc = &step.scene;
        let Some(copy) = up.shutter.as_ref() else { return Ok(false) };
        let kernel = Kernel::new(sc, step.prep.groups);
        if (kernel.features, kernel.hash) != (up.kernel.features, up.kernel.hash) {
            return Ok(false);
        }
        let Some(deformed) = copy.differs_only_in(sc, &step.prep) else { return Ok(false) };
        let records: Vec<crate::scene::GpuInstance> = sc.gpu_instances.iter().chain(&sc.proc_records).copied().collect();
        for (table, bytes) in [(Table::Instances, bytemuck::cast_slice::<_, u8>(&records)), (Table::Objects, bytemuck::cast_slice(&sc.objects))] {
            if !bytes.is_empty() {
                up.heap.write(&self.queue, table, 0, bytes);
            }
        }
        if !deformed.is_empty() {
            self.queue.write_buffer(&up.verts, (deformed.start * 3 * std::mem::size_of::<[f32; 4]>()) as u64, bytemuck::cast_slice(&step.prep.tri_verts[deformed.start * 3..deformed.end * 3]));
            let attrs = &sc.attrs[deformed.clone()];
            if up.kernel.compact_attrs() {
                let c: Vec<crate::scene::GpuTriAttrCompact> = attrs.iter().map(crate::scene::GpuTriAttrCompact::from).collect();
                self.queue.write_buffer(&up.attrs, (deformed.start * std::mem::size_of::<crate::scene::GpuTriAttrCompact>()) as u64, bytemuck::cast_slice(&c));
            } else {
                self.queue.write_buffer(&up.attrs, (deformed.start * std::mem::size_of::<crate::scene::GpuTriAttr>()) as u64, bytemuck::cast_slice(attrs));
            }
        }
        if let Some(a) = up.accel.as_mut() {
            // 变形网格的 BLAS：照 `upload` 的分段，从刚写进去的顶点新建（静止的那些在缓存里、TLAS 实例照旧指着）
            let pool_first: usize = step.prep.groups.iter().sum();
            let made: std::collections::HashMap<u32, (wgpu::Blas, Vec<wgpu::BlasTriangleGeometrySizeDescriptor>, Vec<u32>)> = sc
                .meshes
                .iter()
                .enumerate()
                .filter(|(_, m)| m.deforms)
                .map(|(j, m)| {
                    let parts = mesh_parts(m);
                    let sizes: Vec<_> = parts.iter().map(|&(_, count, opaque)| blas_size(count * 3, opaque)).collect();
                    let firsts = parts.iter().map(|&(first, _, _)| (pool_first as u32 + first) * 3).collect();
                    let desc = wgpu::CreateBlasDescriptor { label: Some("blas"), flags: wgpu::AccelerationStructureFlags::PREFER_FAST_BUILD, update_mode: wgpu::AccelerationStructureUpdateMode::Build };
                    (j as u32, (self.device.create_blas(&desc, wgpu::BlasGeometrySizeDescriptors::Triangles { descriptors: sizes.clone() }), sizes, firsts))
                })
                .collect();
            let (inst_base, proc_base) = (a.inst_base, a.proc_base);
            for (k, i) in sc.instances.iter().enumerate() {
                if let Some(Some(t)) = a.tlas.get_mut_single(inst_base + k) {
                    t.transform = tlas_rows(i.world);
                    t.mask = instance_mask(i.cast_shadow, i.hidden);
                    if let Some((blas, _, _)) = made.get(&i.mesh) {
                        t.set_blas(blas);
                    }
                }
            }
            for (j, p) in sc.procs.iter().enumerate() {
                if let Some(Some(t)) = a.tlas.get_mut_single(proc_base + j) {
                    t.transform = tlas_rows(p.world);
                    t.mask = instance_mask(p.cast_shadow, p.hidden);
                }
            }
            let entries: Vec<wgpu::BlasBuildEntry> = made
                .values()
                .map(|(blas, sizes, firsts)| wgpu::BlasBuildEntry {
                    blas,
                    geometry: wgpu::BlasGeometries::TriangleGeometries(sizes.iter().zip(firsts).map(|(size, &first_vertex)| wgpu::BlasTriangleGeometry { size, vertex_buffer: &up.verts, first_vertex, vertex_stride: BLAS_VERTEX_STRIDE, index_buffer: None, first_index: None, transform_buffer: None, transform_buffer_offset: None }).collect()),
                })
                .collect();
            let mut enc = self.device.create_command_encoder(&Default::default());
            enc.build_acceleration_structures(entries.iter(), [&a.tlas]);
            self.queue.submit([enc.finish()]);
        }
        self.device.poll(wgpu::PollType::wait_indefinitely())?;
        Ok(true)
    }

    #[cfg(not(target_arch = "wasm32"))]
    /// Render `spp` samples. `base` holds everything except the per-dispatch sample index.
    /// 北冥：`aux` 为真时用要辅助层的变体（`KernelVariant::aux`）：清零之后、第一个颜色样本之前先从入口 `AUX_ENTRY` 调度一次
    /// 辅助样本（`pass_kind` 为 `PASS_KIND_AUX`），颜色样本数覆盖率，读回时带上辅助层（`Frame::aux`）。辅助样本不取随机数、
    /// 不改颜色样本：要不要辅助层，颜色逐位相同。
    #[allow(clippy::too_many_arguments)]
    pub fn render(&self, scene: &Scene, tri_verts: &[[f32; 4]], groups: [usize; GROUPS], nodes: &[u8], emitters: &[[f32; 4]], emitter_tris: &[crate::GpuEmitterTri], light_tree: &[[f32; 4]], env: &EnvMap, env_cdf: &[f32], energy: &[[f32; 4]], base: Params, spp: u32, aux: bool, timings: &mut Vec<(String, f64)>) -> Result<Frame> {
        self.render_shutter(scene, tri_verts, groups, nodes, emitters, emitter_tris, light_tree, env, env_cdf, energy, base, spp, aux, timings, None)
    }

    #[cfg(not(target_arch = "wasm32"))]
    /// 北冥：`render`，可带运动模糊。`shutter` 是 None 时就是 `render`。给了的话，传进来的这份场景（第 F 帧起点那一刻）只用来
    /// 清零与出辅助样本（辅助层照时间键契约取 sub = 0、快门按 0），颜色样本一个也不在它上面渲；之后反复调 `shutter` 取下一步
    /// （`ShutterStep`：快门窗口里一个时刻的场景，和在它上面渲几个颜色样本），直到它返回 None。输出缓冲跨各步不清零、接着
    /// 累加，样本号跨各步连着编（`spp` 是各步样本数之和），所以各步的场景相同时与不带快门逐位相同。
    /// 这是把「每条相机射线各取一个时刻」（Cycles 的做法）换成「每一步整幅画面同一个时刻」：不用动内核的求交与两种加速结构，
    /// 步数等于样本数时每个样本一个时刻，期望相同。代价是每一步要重建并重传一次场景。
    #[allow(clippy::too_many_arguments)]
    pub fn render_shutter(&self, scene: &Scene, tri_verts: &[[f32; 4]], groups: [usize; GROUPS], nodes: &[u8], emitters: &[[f32; 4]], emitter_tris: &[crate::GpuEmitterTri], light_tree: &[[f32; 4]], env: &EnvMap, env_cdf: &[f32], energy: &[[f32; 4]], base: Params, spp: u32, aux: bool, timings: &mut Vec<(String, f64)>, shutter: Option<&mut dyn FnMut() -> Result<Option<ShutterStep>>>) -> Result<Frame> {
        let mut up = self.upload(scene, &self.film_buffer(scene.width, scene.height, &base.film)?, tri_verts, groups, nodes, emitters, emitter_tris, light_tree, env, env_cdf, energy, timings)?;
        self.render_uploaded(&mut up, scene.width, scene.height, base, spp, aux, timings, shutter)
    }

    #[cfg(not(target_arch = "wasm32"))]
    /// 北冥：`render_shutter` 在场景传上显卡（`upload`，输出缓冲 `film_buffer(w, h, &base.film)`）之后的那一段。离线出图的调用方
    /// 在两步之间放掉处理器这边的三角形副本（main.rs `finish`）。快门的各步先试着在 `up` 上原位改（`update_shutter_step`），
    /// 改不了的那一步整份重传；统计多两项：各步上传（含判断能不能原位改）的总毫秒数 `shutter_upload_ms`，原位改的步数 `shutter_in_place`。
    #[allow(clippy::too_many_arguments)]
    pub fn render_uploaded(&self, up: &mut Uploaded, w: u32, h: u32, base: Params, spp: u32, aux: bool, timings: &mut Vec<(String, f64)>, shutter: Option<&mut dyn FnMut() -> Result<Option<ShutterStep>>>) -> Result<Frame> {
        let d = &self.device;
        // 北冥：掩码为 0 时每个样本取的是同一个点，画面不收敛而不报错，且 sample_clamp 保值舍入屏障依赖其非零，
        // 所以开渲前及快门每一步上传前均拦住。
        let check_sobol_mask = |p: &Params, who: &str| -> Result<()> {
            if p.integrator.sobol_index_mask == 0 {
                return Err(anyhow!("{who}的 integrator.sobol_index_mask 是 0：每个样本会取同一个点。用 KernelIntegrator::new 填"));
            }
            Ok(())
        };
        check_sobol_mask(&base, "全局参数")?;
        // 北冥：蓝噪声图案的序列长（`size[3]`，sample.wgsl 的 rng_index_at）留 0 的填成这次渲染的采样数，快门每一步的参数同样填。
        // 一张图分几次调用渲、或要取采样数更多的那一张的前几个点时，调用方自己填总采样数。
        let sequence_length = |p: &mut Params| {
            if p.size[3] == 0 {
                p.size[3] = spp.max(1);
            }
        };
        let mut base = base;
        sequence_length(&mut base);
        const MAX_BATCH: u32 = 64;
        let fixed_batch = match std::env::var_os("BEIMING_CORE_BATCH") {
            None => None,
            Some(value) => match value.to_str().and_then(|s| s.parse::<u32>().ok()) {
                Some(n @ 1..=MAX_BATCH) => Some(n),
                _ => return Err(anyhow!("BEIMING_CORE_BATCH 要填 1 到 {MAX_BATCH} 的整数，收到 {value:?}")),
            },
        };
        // 北冥：颜色与光路通道（请求了光路通道时）合在同一个管线里一趟出图，见 `FilmSwitches`
        let film = FilmSwitches::of(&base, aux);
        let pipeline = self.pipeline_of(&up.kernel, film, COLOR_ENTRY)?;
        let aux_pipeline = if aux { Some(self.pipeline_of(&up.kernel, film, AUX_ENTRY)?) } else { None };
        // 北冥：自适应采样（`KernelAdaptive`）：检查点的样本之后依次调度判收敛与两趟扩张。快门的各步是不同时刻的场景，全部步渲完之前停采会
        // 截断拖尾，这一版不接
        let adaptive = if film.adaptive_sampling {
            Some([
                self.pipeline_of(&up.kernel, film, ADAPTIVE_ENTRIES[0])?,
                self.pipeline_of(&up.kernel, film, ADAPTIVE_ENTRIES[1])?,
                self.pipeline_of(&up.kernel, film, ADAPTIVE_ENTRIES[2])?,
            ])
        } else {
            None
        };
        if adaptive.is_some() {
            let (a, f) = (base.adaptive, base.film);
            if a.film_adaptive_first < f.film_lightgroup_first + f.num_lightgroups || a.film_adaptive_first + FILM_ADAPTIVE > f.film_stride {
                return Err(anyhow!("全局参数的 adaptive 一块的位置不对（{a:?}，{f:?}）：在定好 film 之后用 KernelAdaptive::new 填"));
            }
            if shutter.is_some() {
                return Err(anyhow!("自适应采样还不能与运动模糊（快门分几步）一起用"));
            }
        }
        let b_film = up.film.clone();
        let (b_params, bg) = (&up.params, &up.bg);
        // 北冥：这次的布局要的输出缓冲大小。缓冲是按别的形状建的（调用方换了 film、复用了上传的场景）时：小了新的步长会写出界，报错；
        // 大了只读回这次布局的那一段，多出来的不当成像素（`film_buffer` 建的缓冲恰好是这么大）
        let film_size = film_bytes(w, h, &base.film, u64::MAX)?;
        if film_size > b_film.size() {
            return Err(anyhow!("输出缓冲放不下这次的布局（{:?}，要 {film_size} 字节，缓冲 {} 字节）：按定好的 film 重建输出缓冲（Gpu::film_buffer）", base.film, b_film.size()));
        }
        let stopped_before = self.guard_trips(&self.no_vis_bufs)?;
        let t1 = Instant::now();
        let mut enc = d.create_command_encoder(&Default::default());
        enc.clear_buffer(&b_film, 0, None);
        self.sync_tables(up, &mut enc);
        self.queue.submit([enc.finish()]);
        let (mut submits, mut syncs) = (1u64, 0u64);
        let dispatch = |enc: &mut wgpu::CommandEncoder, pipeline: &wgpu::ComputePipeline, bg: &wgpu::BindGroup, timestamp_writes: Option<wgpu::ComputePassTimestampWrites<'_>>| {
            let mut pass = enc.begin_compute_pass(&wgpu::ComputePassDescriptor { label: None, timestamp_writes });
            pass.set_pipeline(pipeline);
            pass.set_bind_group(0, bg, &[]);
            pass.set_bind_group(1, &self.no_vis, &[]);
            pass.dispatch_workgroups(w.div_ceil(8), h.div_ceil(8), 1);
        };
        let mut p = base;
        up.place(&mut p);
        self.no_vis_bufs.place(&mut p);
        if let Some(aux_pipeline) = &aux_pipeline {
            let ta = Instant::now();
            p.integrator.pass_kind = PASS_KIND_AUX;
            self.queue.write_buffer(b_params, 0, bytemuck::bytes_of(&p));
            let mut enc = d.create_command_encoder(&Default::default());
            dispatch(&mut enc, aux_pipeline, bg, None);
            self.queue.submit([enc.finish()]);
            submits += 1;
            self.device.poll(wgpu::PollType::wait_indefinitely())?;
            syncs += 1;
            timings.push(("aux_ms".into(), ta.elapsed().as_secs_f64() * 1000.0));
        }
        p.integrator.pass_kind = PASS_KIND_COLOR;
        let capacity = fixed_batch.unwrap_or(MAX_BATCH).min(spp.max(1));
        let mut params = vec![p; capacity as usize];
        let param_size = std::mem::size_of::<Params>() as u64;
        let staging = d.create_buffer(&wgpu::BufferDescriptor {
            label: Some("sample params"), size: param_size * u64::from(capacity),
            usage: wgpu::BufferUsages::COPY_SRC | wgpu::BufferUsages::COPY_DST, mapped_at_creation: false,
        });
        // 北冥：设备支持 TIMESTAMP_QUERY 时为每批颜色 pass 按 2*count 槽一次性 resolve 硬件时间戳，零额外 submit/sync。
        let gpu_timer = d.features().contains(wgpu::Features::TIMESTAMP_QUERY).then(|| {
            let slots = capacity * 2;
            let bytes = u64::from(slots) * std::mem::size_of::<u64>() as u64;
            let query_set = d.create_query_set(&wgpu::QuerySetDescriptor {
                label: Some("trace timestamps"),
                ty: wgpu::QueryType::Timestamp,
                count: slots,
            });
            let resolve = d.create_buffer(&wgpu::BufferDescriptor {
                label: Some("trace timestamps resolve"),
                size: bytes,
                usage: wgpu::BufferUsages::QUERY_RESOLVE | wgpu::BufferUsages::COPY_SRC,
                mapped_at_creation: false,
            });
            let read = d.create_buffer(&wgpu::BufferDescriptor {
                label: Some("trace timestamps read"),
                size: bytes,
                usage: wgpu::BufferUsages::MAP_READ | wgpu::BufferUsages::COPY_DST,
                mapped_at_creation: false,
            });
            (query_set, resolve, read)
        });
        let mut gpu_trace_ticks: u128 = 0;
        let mut batch = fixed_batch.unwrap_or(4);
        // 北冥：一段颜色样本，样本号从 `start` 到 `end`，在 `up` 这份场景上、用全局参数 `p` 一趟渲出颜色与请求的分层
        let mut run = |up: &Uploaded, pipeline: &wgpu::ComputePipeline, p: Params, start: u32, end: u32, submits: &mut u64, syncs: &mut u64| -> Result<()> {
            let mut s = start;
            while s < end {
                let start = Instant::now();
                let count = batch.min(end - s);
                let samples = &mut params[..count as usize];
                for (k, sample) in samples.iter_mut().enumerate() {
                    *sample = p;
                    sample.size[2] = s + k as u32;
                }
                self.queue.write_buffer(&staging, 0, bytemuck::cast_slice(samples));
                let mut enc = d.create_command_encoder(&Default::default());
                for k in 0..count {
                    enc.copy_buffer_to_buffer(&staging, u64::from(k) * param_size, &up.params, 0, param_size);
                    let timestamp_writes = gpu_timer.as_ref().map(|(query_set, _, _)| wgpu::ComputePassTimestampWrites {
                        query_set,
                        beginning_of_pass_write_index: Some(k * 2),
                        end_of_pass_write_index: Some(k * 2 + 1),
                    });
                    dispatch(&mut enc, pipeline, &up.bg, timestamp_writes);
                    // 北冥：自适应采样的检查点（Cycles 在这个样本渲完、下一个样本之前判收敛并扩张）
                    if let Some(passes) = adaptive.as_ref().filter(|_| p.adaptive.need_filter(s + k)) {
                        for pass in passes {
                            dispatch(&mut enc, pass, &up.bg, None);
                        }
                    }
                }
                let ts_bytes = u64::from(count) * 2 * std::mem::size_of::<u64>() as u64;
                if let Some((query_set, resolve, read)) = &gpu_timer {
                    enc.resolve_query_set(query_set, 0..count * 2, resolve, 0);
                    enc.copy_buffer_to_buffer(resolve, 0, read, 0, ts_bytes);
                }
                self.queue.submit([enc.finish()]);
                *submits += 1;
                if let Some((_, _, read)) = &gpu_timer {
                    read.slice(..ts_bytes).map_async(wgpu::MapMode::Read, |_| {});
                }
                self.device.poll(wgpu::PollType::wait_indefinitely())?;
                *syncs += 1;
                if let Some((_, _, read)) = &gpu_timer {
                    let mapped = read.slice(..ts_bytes).get_mapped_range()?;
                    let stamps: &[u64] = bytemuck::cast_slice(&mapped);
                    for pair in stamps.chunks_exact(2) {
                        gpu_trace_ticks += u128::from(pair[1].saturating_sub(pair[0]));
                    }
                    drop(mapped);
                    read.unmap();
                }
                s += count;
                if fixed_batch.is_none() {
                    // 按刚完成的批次估算半秒能跑几个样本，避免长命令触发 Windows 驱动超时。
                    batch = ((f64::from(count) * 0.5 / start.elapsed().as_secs_f64()) as u32).clamp(1, MAX_BATCH);
                }
            }
            Ok(())
        };
        match shutter {
            None => {
                run(&*up, &pipeline, p, 0, spp, &mut submits, &mut syncs)?;
            }
            Some(next) => {
                let mut end = 0u32;
                // 整份重传过的那一份（原位改不了的那一步起，之后的步在它上面试着原位改）
                let mut fresh: Option<Uploaded> = None;
                let (mut upload_ms, mut in_place) = (0.0f64, 0u32);
                let keep = up.shutter.is_some();
                while let Some(mut step) = next()? {
                    check_sobol_mask(&step.params, "快门步全局参数")?;
                    let tu = Instant::now();
                    let target = match fresh.as_mut() {
                        Some(f) => f,
                        None => &mut *up,
                    };
                    if self.update_shutter_step(target, &step)? {
                        in_place += 1;
                    } else {
                        // 上一份整份重传的已经渲完：先放掉再传这一份，显卡上至多同时有最初那一份与这一份（和原来一样）
                        drop(fresh.take());
                        let mut f = self.upload(&step.scene, &b_film, &step.prep.tri_verts, step.prep.groups, bytemuck::cast_slice(&step.prep.nodes), &step.prep.emitters, &step.prep.gpu_emitter_tris, crate::ltree::nodes_of(step.prep.light_tree.as_ref()), &step.prep.env, &step.prep.env_cdf, &step.prep.energy, &mut vec![])?;
                        if keep {
                            // 下一步与这一份比；最初那一份的副本用不着了，放掉
                            f.shutter = Some(ShutterCopy::take(&mut step.scene, &mut step.prep));
                            up.shutter = None;
                        }
                        fresh = Some(f);
                    }
                    upload_ms += tu.elapsed().as_secs_f64() * 1000.0;
                    let moment: &Uploaded = fresh.as_ref().unwrap_or(&*up);
                    let mut enc = d.create_command_encoder(&Default::default());
                    self.sync_tables(&moment, &mut enc);
                    self.queue.submit([enc.finish()]);
                    submits += 1;
                    let mut p = step.params;
                    sequence_length(&mut p);
                    moment.place(&mut p);
                    self.no_vis_bufs.place(&mut p);
                    p.integrator.pass_kind = PASS_KIND_COLOR;
                    let start = end;
                    end = end.saturating_add(step.samples).min(spp);
                    run(moment, &self.pipeline_of(&moment.kernel, film, COLOR_ENTRY)?, p, start, end, &mut submits, &mut syncs)?;
                }
                timings.push(("shutter_upload_ms".into(), upload_ms));
                timings.push(("shutter_in_place".into(), f64::from(in_place)));
            }
        }
        timings.push(("trace_ms".into(), t1.elapsed().as_secs_f64() * 1000.0));
        if gpu_timer.is_some() {
            let period_ns = f64::from(self.queue.get_timestamp_period());
            if period_ns.is_finite() && period_ns > 0.0 {
                timings.push(("gpu_trace_ms".into(), (gpu_trace_ticks as f64) * period_ns / 1e6));
            }
        }
        // The loop guard, if the kernel has it: a render in which it stopped a loop has wrong pixels, and is an error.
        if let (Some(before), Some(now)) = (stopped_before, self.guard_trips(&self.no_vis_bufs)?) {
            if now != before {
                return Err(anyhow!("the loop guard stopped {} of the kernel's invocations at {} iterations (THREERT_LOOP_GUARD): a traversal that does not end on this scene's data, or a limit too low for it", now.wrapping_sub(before), loop_guard_of(false).unwrap_or(0)));
            }
        }
        let t2 = Instant::now();
        // 解除映射后才放回缓存，读回或调试文件写入失败时也不会留下仍在映射的缓冲。
        let mut cached = crate::lock::lock(&self.readback, "读回缓冲缓存")?;
        let readback = cached.take().filter(|b| b.size() >= film_size).unwrap_or_else(|| d.create_buffer(&wgpu::BufferDescriptor {
            label: Some("readback"), size: film_size,
            usage: wgpu::BufferUsages::MAP_READ | wgpu::BufferUsages::COPY_DST, mapped_at_creation: false,
        }));
        let mut enc = d.create_command_encoder(&Default::default());
        enc.copy_buffer_to_buffer(&b_film, 0, &readback, 0, film_size);
        self.queue.submit([enc.finish()]);
        submits += 1;
        let slice = readback.slice(..film_size);
        slice.map_async(wgpu::MapMode::Read, |_| {});
        self.device.poll(wgpu::PollType::wait_indefinitely())?;
        syncs += 1;
        let data = slice.get_mapped_range()?;
        // 北冥：调试开关。BEIMING_CORE_FILM_DUMP=<文件> 时把读回的输出缓冲原样写进这个文件（小端 f32，每个像素 film_stride 个
        // vec4），全局参数原样写进「文件.params」（开头四个 vec4 是相机的位置、前、右、上），给读回一致性的测试拿着色器写下的原值
        // 去对出层的通道文件
        if let Some(dump) = std::env::var_os("BEIMING_CORE_FILM_DUMP") {
            std::fs::write(&dump, &data[..])?;
            let mut params = dump.clone();
            params.push(".params");
            std::fs::write(params, bytemuck::bytes_of(&base))?;
        }
        // 北冥：每个像素 film_stride 个 vec4，各通道按 FILM_* 的位置取，灯组从 film_lightgroup_first 起。步长与起点
        // 是这次渲染写进全局参数的那两个数，不写死。
        let floats: &[f32] = bytemuck::cast_slice(&data);
        let n = (w * h) as usize;
        let (stride, groups) = (base.film.film_stride as usize * 4, base.film.num_lightgroups as usize);
        let mut frame = Frame { width: w, height: h, color: Vec::with_capacity(n), albedo: Vec::with_capacity(n), normal: Vec::with_capacity(n), emission: Vec::with_capacity(n), specular: Vec::with_capacity(n), variance: Vec::with_capacity(n), lightgroups: vec![Vec::with_capacity(n); groups], alpha: Vec::with_capacity(n), aux: None, light_paths: None, samples: spp, samples_mean: 0.0 };
        let mut samples_total = 0.0f64;
        let lp_first = base.film.film_lightpath_first;
        let mut light_paths = (lp_first != 0).then(|| LightPathLayers { layers: std::array::from_fn(|_| Vec::with_capacity(n)), colors: std::array::from_fn(|_| Vec::with_capacity(n)) });
        let mut layers = aux.then(|| AuxLayers { depth: Vec::with_capacity(n), id: Vec::with_capacity(n), normal: Vec::with_capacity(n), coverage: Vec::with_capacity(n), hit: Vec::with_capacity(n), prim: Vec::with_capacity(n) });
        for p in floats.chunks_exact(stride) {
            samples_total += f64::from(p[FILM_COMBINED as usize * 4 + 3]);
            let c = p[FILM_COMBINED as usize * 4 + 3].max(1.0);
            let at = |slot: u32, k: usize| Some(p[slot as usize * 4 + k]).filter(|v| v.is_finite()).unwrap_or(0.0);
            let rgb = |slot: u32| [at(slot, 0) / c, at(slot, 1) / c, at(slot, 2) / c];
            frame.color.push(rgb(FILM_COMBINED));
            frame.albedo.push(rgb(FILM_DENOISE_ALBEDO));
            frame.normal.push(rgb(FILM_DENOISE_NORMAL));
            frame.emission.push(rgb(FILM_LEGACY_EMIT));
            frame.specular.push(rgb(FILM_LEGACY_SPEC));
            let mean = at(FILM_LEGACY_VARIANCE, 0) / c;
            frame.variance.push(((at(FILM_LEGACY_VARIANCE, 1) / c - mean * mean).max(0.0)) / c);
            for (g, group) in frame.lightgroups.iter_mut().enumerate() {
                group.push(rgb(base.film.film_lightgroup_first + g as u32));
            }
            frame.alpha.push((at(FILM_DENOISE_ALBEDO, 3) / c).clamp(0.0, 1.0));
            if let Some(lp) = &mut light_paths {
                let sum = |slot: u32| [at(lp_first + slot, 0), at(lp_first + slot, 1), at(lp_first + slot, 2)];
                let colors = [FILM_LP_DIFFUSE_COLOR, FILM_LP_GLOSSY_COLOR, FILM_LP_TRANSMISSION_COLOR].map(sum);
                for (k, layer) in lp.layers.iter_mut().enumerate() {
                    let slot = k as u32;
                    layer.push(if slot < FILM_LP_EMISSION { light_path_divide(sum(slot), colors[k / 2]) } else { rgb(lp_first + slot) });
                }
                for (k, layer) in lp.colors.iter_mut().enumerate() {
                    layer.push(colors[k].map(|x| x / c));
                }
            }
            if let Some(l) = &mut layers {
                // （辅助三格是覆盖写的原值，不除以样本数；编号存的是浮点数值）
                l.depth.push(at(FILM_AUX_DATA, 0));
                l.id.push(at(FILM_AUX_DATA, 1) as u32);
                l.normal.push([at(FILM_AUX_NORMAL, 0), at(FILM_AUX_NORMAL, 1), at(FILM_AUX_NORMAL, 2)]);
                l.coverage.push(at(FILM_DENOISE_NORMAL, 3) / c);
                l.hit.push([at(FILM_AUX_HIT, 0), at(FILM_AUX_HIT, 1), at(FILM_AUX_HIT, 2), at(FILM_AUX_HIT, 3)]);
                l.prim.push(at(FILM_AUX_PRIM, 0) as u32 | (at(FILM_AUX_PRIM, 1) as u32) << 16);
            }
        }
        frame.aux = layers;
        frame.light_paths = light_paths;
        frame.samples_mean = samples_total / n.max(1) as f64;
        drop(data);
        readback.unmap();
        *cached = Some(readback);
        timings.push(("readback_ms".into(), t2.elapsed().as_secs_f64() * 1000.0));
        timings.push(("submits".into(), submits as f64));
        timings.push(("syncs".into(), syncs as f64));
        Ok(frame)
    }
}

/// 北冥：检查去注释后的 WGSL 源码里是否已声明同名函数 `fn <name>(`（用于 `check_wgsl` 决定是否补默认分发桩）。
#[cfg(not(target_arch = "wasm32"))]
fn defines_wgsl_fn(code: &str, name: &str) -> bool {
    let bytes = code.as_bytes();
    let ident = |b: u8| b.is_ascii_alphanumeric() || b == b'_';
    for (pos, _) in code.match_indices(name) {
        if bytes.get(pos + name.len()).is_some_and(|&b| ident(b)) {
            continue;
        }
        let mut i = pos;
        while i > 0 && bytes[i - 1].is_ascii_whitespace() {
            i -= 1;
        }
        if i >= 2 && &bytes[i - 2..i] == b"fn" && (i == 2 || !ident(bytes[i - 3])) {
            let mut j = pos + name.len();
            while j < bytes.len() && bytes[j].is_ascii_whitespace() {
                j += 1;
            }
            if bytes.get(j) == Some(&b'(') {
                return true;
            }
        }
    }
    false
}

/// 北冥：照一次上传建加速结构的写法问驱动它们占多少字节（预建尺寸，只问不建）：`blases` 每项是一个三角形 BLAS（各段
/// (首顶点, 顶点数, 不透明)，与建法），顶点在 `verts` 里、步长 `stride`；`instances` 是 TLAS 的实例上限。返回（每个 BLAS 的
/// （字节数，建它要的临时缓冲），TLAS 字节数）；一次提交里各 BLAS 的临时缓冲 wgpu 排成一块（字节数是它们的和）。
/// 苹果显卡（Metal）与 Vulkan 有，别的后端 None。
fn accel_bytes(device: &wgpu::Device, verts: &wgpu::Buffer, stride: u64, blases: &[(Vec<(u32, u32, bool)>, wgpu::AccelerationStructureFlags)], instances: u32) -> Option<(Vec<(u64, u64)>, u64)> {
    #[cfg(target_vendor = "apple")]
    {
        return accel_bytes_on::<wgpu::hal::api::Metal>(device, verts, stride, blases, instances);
    }
    #[cfg(all(not(target_vendor = "apple"), not(target_arch = "wasm32")))]
    {
        return accel_bytes_on::<wgpu::hal::api::Vulkan>(device, verts, stride, blases, instances);
    }
    #[allow(unreachable_code)]
    {
        let _ = (device, verts, stride, blases, instances);
        None
    }
}

#[cfg(not(target_arch = "wasm32"))]
fn accel_bytes_on<A: wgpu::hal::Api>(device: &wgpu::Device, verts: &wgpu::Buffer, stride: u64, blases: &[(Vec<(u32, u32, bool)>, wgpu::AccelerationStructureFlags)], instances: u32) -> Option<(Vec<(u64, u64)>, u64)> {
    use wgpu::hal::{self, Device as _};
    let d = unsafe { device.as_hal::<A>() }?;
    let b = unsafe { verts.as_hal::<A>() }?;
    let each = blases
        .iter()
        .map(|(parts, flags)| {
            let tris = parts.iter().map(|&(first_vertex, vertex_count, opaque)| hal::AccelerationStructureTriangles { vertex_buffer: Some(&*b), vertex_format: wgpu::VertexFormat::Float32x3, first_vertex, vertex_count, vertex_stride: stride, indices: None, transform: None, flags: if opaque { hal::AccelerationStructureGeometryFlags::OPAQUE } else { hal::AccelerationStructureGeometryFlags::empty() } }).collect();
            let s = unsafe { d.get_acceleration_structure_build_sizes(&hal::GetAccelerationStructureBuildSizesDescriptor { entries: &hal::AccelerationStructureEntries::Triangles(tris), flags: *flags }) };
            (s.acceleration_structure_size, s.build_scratch_size)
        })
        .collect();
    let t = unsafe { d.get_acceleration_structure_build_sizes(&hal::GetAccelerationStructureBuildSizesDescriptor { entries: &hal::AccelerationStructureEntries::Instances(hal::AccelerationStructureInstances { buffer: Some(&*b), offset: 0, count: instances }), flags: hal::AccelerationStructureBuildFlags::PREFER_FAST_TRACE }) };
    Some((each, t.acceleration_structure_size))
}

/// `Gpu::as_sizes` 在一种后端上：设备与缓冲不是这种后端的（`as_hal` 拿不到）时 None。
#[cfg(not(target_arch = "wasm32"))]
fn as_sizes_on<A: wgpu::hal::Api>(device: &wgpu::Device, buf: &wgpu::Buffer, blases: &[Vec<u32>], instances: u32) -> Option<(Vec<u64>, u64, u64)> {
    use wgpu::hal::{self, Device as _};
    let d = unsafe { device.as_hal::<A>() }?;
    let b = unsafe { buf.as_hal::<A>() }?;
    let size = |entries: &hal::AccelerationStructureEntries<A::Buffer>| unsafe { d.get_acceleration_structure_build_sizes(&hal::GetAccelerationStructureBuildSizesDescriptor { entries, flags: hal::AccelerationStructureBuildFlags::PREFER_FAST_TRACE }) };
    let mut scratch = 0;
    let mut blas = vec![];
    for parts in blases {
        let tris = parts.iter().map(|&n| hal::AccelerationStructureTriangles { vertex_buffer: Some(&*b), vertex_format: wgpu::VertexFormat::Float32x3, first_vertex: 0, vertex_count: n * 3, vertex_stride: BLAS_VERTEX_STRIDE, indices: None, transform: None, flags: hal::AccelerationStructureGeometryFlags::OPAQUE }).collect();
        let s = size(&hal::AccelerationStructureEntries::Triangles(tris));
        scratch = scratch.max(s.build_scratch_size);
        blas.push(s.acceleration_structure_size);
    }
    let t = size(&hal::AccelerationStructureEntries::Instances(hal::AccelerationStructureInstances { buffer: Some(&*b), offset: 0, count: instances }));
    Some((blas, t.acceleration_structure_size, scratch.max(t.build_scratch_size)))
}

#[cfg(test)]
mod tests {

    /// A package built before the kernel was WESL carries the scene library's old hash (`a * b ^ c * d`): as it is,
    /// WESL refuses it (Daylight Home on ThreeRT 0.4.2: the engine panicked); through `legacy_wgsl` it compiles.
    #[test]
    fn a_package_with_the_old_scene_library_still_compiles() {
        let old = "fn std_pcg(v: u32) -> u32 {\n    let s = v * 747796405u + 2891336453u;\n    let w = ((s >> ((s >> 28u) + 4u)) ^ s) * 277803737u;\n    return (w >> 22u) ^ w;\n}\nfn std_hashi(x: i32, y: i32, z: i32) -> f32 {\n    return f32(std_pcg(bitcast<u32>(x) * 73856093u ^ bitcast<u32>(y) * 19349663u ^ bitcast<u32>(z) * 83492791u) >> 8u) * (1.0 / 16777216.0);\n}\nfn std_hash3(x: f32, y: f32, z: f32) -> f32 {\n    let v = bitcast<u32>(x) * 73856093u ^ bitcast<u32>(y) * 19349663u ^ bitcast<u32>(z) * 83492791u;\n    return f32(std_pcg(v) >> 8u) * (1.0 / 16777216.0);\n}\n";
        let slot = "fn material_function(f: i32, i: MatIn, m: Material, base: MatOut) -> MatOut { return base; }\nfn alpha_material_function(f: i32, i: MatIn, m: Material, base: MatOut) -> MatOut { return base; }\nfn emissive_material_function(f: i32, i: MatIn, m: Material, base: MatOut) -> MatOut { return base; }\n";
        let template = kernel_template();
        let with = |functions: &str| {
            let (head, rest) = template.split_once("// @material-functions-begin").unwrap();
            let (_, tail) = rest.split_once("// @material-functions-end").unwrap();
            format!("{head}{functions}{slot}{tail}")
        };
        let v = KernelVariant::new(false, KernelSwitches::default(), 0);
        assert!(try_kernel_wgsl(&with(old), &v).is_err(), "WESL takes the old hash as written: the shim is no longer needed");
        let fixed = legacy_wgsl(old.to_string());
        assert!(!fixed.contains("73856093u ^ "), "{fixed}");
        let wgsl = try_kernel_wgsl(&with(&fixed), &v).expect("the old library, parenthesised, compiles");
        naga_valid(&wgsl);
        // What is not the old library is left alone.
        assert_eq!(legacy_wgsl("fn f() -> u32 { return 1u ^ 2u; }".into()), "fn f() -> u32 { return 1u ^ 2u; }");
    }
    #[test]
    fn material_functions_by_the_fields_they_write() {
        let f = |body: &str| format!("fn mf_x(i: MatIn, m: Material, base: MatOut) -> MatOut {{\n    var o = base;\n{body}\n    return o;\n}}\n");
        let wet = f("    o.base = base.base * 0.5;\n    o.roughness = 0.1;\n    o.normal = i.ng;");
        assert!(!writes_field(&wet, "emissive") && !writes_field(&wet, "opacity"));
        assert!(writes_field(&f("    o.emissive = vec3<f32>(1.0);"), "emissive"));
        assert!(writes_field(&f("    o.opacity *= 0.5;"), "opacity"));
        // A whole assignment or a pointer passed on may change any field.
        assert!(writes_field(&f("    o = base;"), "emissive"));
        assert!(writes_field(&f("    helper(&o);"), "opacity"));
        assert!(!writes_field(&f("    let no = 1.0;\n    o.base = vec3<f32>(no);"), "opacity"));
    }

    use super::*;

    /// 北冥：编译缓存封顶。常驻服务里每来一份没见过的材质函数代码或开关组合就多存一条，不封顶会一直涨：满了整个清掉，
    /// 条数不超过上限；已有的键照旧取缓存里那一条（不重做，满的时候也不清）。
    #[test]
    fn the_compile_caches_are_bounded() {
        let mut cache = std::collections::HashMap::new();
        let mut made = 0;
        for key in 0..COMPILE_CACHE_MAX as u32 * 3 + 5 {
            assert_eq!(cached_try(&mut cache, key, || -> Result<u32> { made += 1; Ok(key * 2) }).unwrap(), key * 2);
            assert!(cache.len() <= COMPILE_CACHE_MAX, "第 {key} 条之后有 {} 条", cache.len());
        }
        let mut cache: std::collections::HashMap<u32, u32> = (0..COMPILE_CACHE_MAX as u32).map(|k| (k, k)).collect();
        assert_eq!(cached_try(&mut cache, 3, || -> Result<u32> { unreachable!("已经在缓存里") }).unwrap(), 3);
        assert_eq!(cache.len(), COMPILE_CACHE_MAX);
        assert_eq!(made, COMPILE_CACHE_MAX * 3 + 5);
    }

    /// 北冥：上传前的大小预检：不超过上限放行（正好等于也放行），超过报错并写明是哪一块、要多少、上限多少。
    #[test]
    fn storage_fits_names_what_is_too_big() {
        let limit = 4294967292u64;
        storage_fits("三角形顶点", limit, limit).unwrap();
        let e = storage_fits("三角形顶点", limit + 4, limit).unwrap_err().to_string();
        assert!(e.contains("三角形顶点") && e.contains("4294967296") && e.contains("4294967292"), "{e}");
    }

    /// The kernel features are one bit each, no two the same (`override FEAT` gets them all, the source-patching ones
    /// too), and pathtrace.wgsl's constants for the ones it switches on are the same bits.
    #[test]
    fn feature_bits_are_distinct() {
        let all = [
            ("F_MASKED", F_MASKED), ("F_TRANSMISSION", F_TRANSMISSION), ("F_SUBSURFACE", F_SUBSURFACE), ("F_VOL_HOMO", F_VOL_HOMO), ("F_CLOSURE_GRAPH", F_CLOSURE_GRAPH), ("F_TOON", F_TOON), ("F_FOG", F_FOG), ("F_VOLUME", F_VOLUME), ("F_TEX", F_TEX), ("F_FUNC", F_FUNC),
            ("F_GLASS", F_GLASS), ("F_COAT", F_COAT), ("F_HUGE", F_HUGE), ("F_INST", F_INST), ("F_MEDIA", F_MEDIA), ("F_PEMIT", F_PEMIT),
            ("F_HMEDIA", F_HMEDIA), ("F_PROC", F_PROC), ("F_TINT", F_TINT), ("F_UNLIT", F_UNLIT), ("F_BACKGROUND", F_BACKGROUND),
            ("F_VCOLOR", F_VCOLOR), ("F_AERIAL", F_AERIAL), ("F_GRID", F_GRID), ("F_LISTS", F_LISTS),
            ("F_SPECULAR_TINT", F_SPECULAR_TINT), ("F_PATTERN", F_PATTERN), ("F_RECT_CAMERA", F_RECT_CAMERA), ("F_MANY_LOCAL", F_MANY_LOCAL),
            ("F_ANISOTROPIC", F_ANISOTROPIC),
        ];
        let mut seen = 0u32;
        for (name, bit) in all {
            assert!(bit.is_power_of_two() && seen & bit == 0, "{name} = {bit:#x} is not a bit of its own");
            seen |= bit;
        }
        let wgsl = include_str!("../shaders/pathtrace.wgsl");
        assert!(wgsl.contains(&format!("const RIS_EXACT: u32 = {RIS_EXACT}u;")), "RIS_EXACT: pathtrace.wgsl and gpu.rs differ");
        for line in wgsl.lines().filter(|l| l.starts_with("const F_")) {
            let name = &line[6..line.find(':').unwrap()];
            let value: u32 = line[line.find('=').unwrap() + 1..line.find("u;").unwrap()].trim().parse().unwrap();
            let rust = all.iter().find(|(n, _)| *n == name).unwrap_or_else(|| panic!("{name}: not in gpu.rs")).1;
            assert_eq!(value, rust, "{name}: pathtrace.wgsl and gpu.rs differ");
        }
    }

    /// 北冥：带材质节点图的内核（实际工程里最常见的一种图，加一张只有数学节点的），拼好之后过校验与两个后端的代码生成；
    /// 没有节点图时拼接什么也不改。
    #[test]
    fn a_kernel_with_node_graphs_is_valid() {
        use crate::nodegraph::{compile, kernel_code, Graph};
        let t = serde_json::json!({ "node": "edge", "output": "result" });
        let inked = serde_json::json!({
            "nodes": [
                { "id": "round", "type": "bevel", "samples": 4, "inputs": { "radius": 0.0035 } },
                { "id": "occ", "type": "ambient_occlusion", "samples": 8, "inside": false, "onlyLocal": true, "inputs": { "distance": 0.03 } },
                { "id": "edge", "type": "map_range", "dataType": "float", "interpolation": "smoothstep", "clamp": true,
                  "inputs": { "value": { "node": "occ", "output": "ao" }, "fromMin": 0.52, "fromMax": 0.9, "toMin": 0.0, "toMax": 1.0 } },
                { "id": "ink", "type": "mix", "blend": "mix", "clamp": true, "inputs": { "fac": t, "color1": [0.004, 0.004, 0.005], "color2": [0.7, 0.1, 0.1] } },
                { "id": "metal", "type": "map_range", "dataType": "float", "interpolation": "smootherstep", "clamp": false,
                  "inputs": { "value": { "node": "ink", "output": "color" }, "fromMin": 0.0, "fromMax": 1.0, "toMin": 0.0, "toMax": 1.0 } }
            ],
            "outputs": { "normal": { "node": "round", "output": "normal" }, "baseColor": { "node": "ink", "output": "color" }, "metallic": { "node": "metal", "output": "result" } }
        });
        let math = serde_json::json!({
            "nodes": [ { "id": "m", "type": "math", "operation": "power", "clamp": true, "inputs": { "a": 0.5, "b": 1.6, "c": 0.0 } } ],
            "outputs": { "roughness": { "node": "m", "output": "value" }, "baseColor": { "node": "m", "output": "value" } }
        });
        let body = |g: &serde_json::Value| compile(&Graph::parse(g, "g").unwrap(), "m", "g").unwrap();
        // 噪声当凹凸的高度（坐标、Mapping、噪声各三遍）；色带接向量数学的长度
        let ramp = serde_json::json!({
            "nodes": [
                { "id": "co", "type": "texture_coordinate", "inputs": {} },
                { "id": "len", "type": "vector_math", "operation": "length", "inputs": { "a": { "node": "co", "output": "object" }, "b": [0.0, 0.0, 0.0] } },
                { "id": "mul", "type": "vector_math", "operation": "multiply", "inputs": { "a": { "node": "co", "output": "object" }, "b": [2.0, 2.0, 2.0] } },
                { "id": "c", "type": "rgb_ramp", "interpolation": "linear", "colorMode": "rgb",
                  "elements": [{ "position": 0.0, "color": [0.0, 0.0, 0.0] }, { "position": 1.0, "color": [1.0, 1.0, 1.0] }], "inputs": { "fac": { "node": "len", "output": "value" } } }
            ],
            "outputs": { "baseColor": { "node": "c", "output": "color" }, "normal": { "node": "mul", "output": "vector" } }
        });
        let (functions, dispatch) = kernel_code(&[(0, body(&inked)), (3, body(&math)), (5, body(&crate::nodegraph::tests::grainy())), (6, body(&ramp)), (7, body(&crate::nodegraph::tests::layered())), (8, body(&crate::nodegraph::tests::anisotropic()))]);
        let mut k = Kernel { features: F_ANISOTROPIC, ..Default::default() };
        let template = kernel_template();
        assert_eq!(kernel_source(&template, &k).unwrap(), template);
        k.graph_functions = format!("{SVM}\n{functions}");
        k.graph_dispatch = dispatch;
        let src = kernel_source(&template, &k).unwrap();
        assert!(src.contains("fn node_graph_1(") && src.contains("case 3u: { return node_graph_1(sd, r.inputs, width); }"));
        for hwrt in [false, true] {
            for features in [0, F_SOURCE | F_INST] {
                codegen_valid(&kernel_wgsl(&src, &KernelVariant::new(hwrt, KernelSwitches::default(), features)));
            }
        }
    }

    /// 北冥：带闭包组合图（自发光 / 透明 / 闭包相加与混合 + 透明阴影图）的内核，拼好之后在有无光路通道与软硬光追下均过
    /// naga 校验以及 SPIR-V（Vulkan）与 MSL（Metal）双后端代码生成。
    #[test]
    fn a_kernel_with_closure_graphs_is_valid() {
        use crate::nodegraph::{closure_graph_helpers_for, closure_kernel_code, compile_closure_graph, compile_transparent_shadow_graph, shadow_kernel_code, Graph};
        let combo = serde_json::json!({
            "nodes": [
                { "id": "p", "type": "principled_bsdf", "distribution": "multi_ggx", "thinWall": false,
                  "inputs": { "baseColor": [0.7, 0.3, 0.2], "metallic": 0.2, "roughness": 0.4, "ior": 1.5,
                              "specularIorLevel": 0.5, "specularTint": [1.0, 1.0, 1.0], "anisotropic": 0.0,
                              "anisotropicRotation": 0.0, "transmissionWeight": 0.0,
                              "emissionColor": [0.0, 0.0, 0.0], "emissionStrength": 0.0 } },
                { "id": "e", "type": "emission", "inputs": { "color": [1.0, 0.6, 0.2], "strength": 3.0 } },
                { "id": "t", "type": "transparent_bsdf", "inputs": { "color": [0.8, 0.9, 1.0] } },
                { "id": "g", "type": "glass_bsdf", "distribution": "multi_ggx", "inputs": { "color": [0.9, 0.95, 1.0], "roughness": 0.15, "ior": 1.45 } },
                { "id": "add1", "type": "add_closure", "inputs": { "shader1": { "node": "p", "output": "bsdf" }, "shader2": { "node": "e", "output": "emission" } } },
                { "id": "mix1", "type": "mix_closure", "inputs": { "fac": 0.35, "shader1": { "node": "add1", "output": "shader" }, "shader2": { "node": "t", "output": "bsdf" } } },
                { "id": "mix2", "type": "mix_closure", "inputs": { "fac": 0.25, "shader1": { "node": "mix1", "output": "shader" }, "shader2": { "node": "g", "output": "bsdf" } } }
            ],
            "outputs": { "surface": { "node": "mix2", "output": "shader" } }
        });
        let trans_only = serde_json::json!({
            "nodes": [
                { "id": "co", "type": "texture_coordinate", "inputs": {} },
                { "id": "n", "type": "noise_texture", "noiseType": "fbm", "dimensions": "3d", "normalize": true,
                  "inputs": { "vector": { "node": "co", "output": "object" }, "scale": 4.0, "detail": 2.0, "roughness": 0.5, "lacunarity": 2.0, "distortion": 0.0 } },
                { "id": "m", "type": "mix", "blend": "mix", "clamp": true,
                  "inputs": { "fac": { "node": "n", "output": "fac" }, "color1": [0.2, 0.8, 0.4], "color2": [0.9, 0.3, 0.2] } }
            ],
            "outputs": { "color": { "node": "m", "output": "color" } }
        });
        let cg = compile_closure_graph(&Graph::parse(&combo, "g0").unwrap(), "m0", "g0").unwrap();
        let sg = compile_transparent_shadow_graph(&Graph::parse(&trans_only, "g1").unwrap(), "m1", "g1").unwrap();
        let (cfns, cdisp) = closure_kernel_code(&[(0, cg.closure_body)]);
        let (sfns, sdisp) = shadow_kernel_code(&[(0, cg.shadow_body.expect("shadow_body")), (1, sg)]);
        let helpers = closure_graph_helpers_for(&format!("{cfns}\n{sfns}"));
        let mut k = Kernel { features: F_CLOSURE_GRAPH | F_TRANSMISSION, ..Default::default() };
        k.graph_functions = format!("{SVM}\n{}", crate::nodegraph::kernel_helpers());
        k.closure_graph_functions = format!("{helpers}\n{cfns}\n{sfns}");
        k.closure_graph_dispatch = cdisp;
        k.shadow_graph_dispatch = sdisp;
        let src = kernel_source(&kernel_template(), &k).unwrap();
        assert!(src.contains("fn node_graph_closure_0(") && src.contains("fn node_graph_shadow_0(") && src.contains("fn node_graph_shadow_1("));
        for hwrt in [false, true] {
            for light_passes in [false, true] {
                let mut v = KernelVariant::new(hwrt, KernelSwitches::default(), F_CLOSURE_GRAPH | F_TRANSMISSION);
                v.light_passes = light_passes;
                codegen_valid(&kernel_wgsl(&src, &v));
            }
        }
        // 北冥：关焦散的两个开关在闭包组合图的玻璃、折射、原理化模板里也有；全部模板拼进去，单开、两个都开各编一遍
        let all = closure_graph_helpers_for("closure_append_glass( closure_append_refraction( closure_append_principled( closure_thin_principled_shadow(");
        assert_eq!(all.matches("caustics_diffuse_ray").count(), 9, "模板里关焦散的判断少了或多了");
        k.closure_graph_functions = format!("{all}\n{cfns}\n{sfns}");
        let src = kernel_source(&kernel_template(), &k).unwrap();
        for (refl, refr) in [(true, false), (false, true), (true, true)] {
            let v = KernelVariant { caustics_reflective_off: refl, caustics_refractive_off: refr, ..KernelVariant::new(false, KernelSwitches::default(), F_CLOSURE_GRAPH | F_TRANSMISSION) };
            codegen_valid(&kernel_wgsl(&src, &v));
        }
    }

    fn naga_valid(src: &str) {
        let m = naga::front::wgsl::parse_str(src).unwrap_or_else(|e| panic!("{}", e.emit_to_string(src)));
        naga::valid::Validator::new(naga::valid::ValidationFlags::all(), naga::valid::Capabilities::all()).validate(&m).unwrap_or_else(|e| panic!("{}", e.emit_to_string(src)));
    }

    /// 北冥：`src` 过 naga 的校验之后，再过 SPIR-V（Vulkan）与 MSL（Metal）两个后端的代码生成。
    /// 校验过了不等于生成得出来：把结构成员或数组元素的指针当函数实参（`f(&sd.N)`、`f(&sd.closure[1])`），校验放行，
    /// MSL 后端照常生成，SPIR-V 后端在生成时崩（进程退出，不是报错）。只在苹果显卡上跑是发现不了的，所以每台机器
    /// 两个后端都生成一遍。只生成、不交给驱动编译；绑定号用假的。
    pub(crate) fn codegen_valid(src: &str) {
        let m = naga::front::wgsl::parse_str(src).unwrap_or_else(|e| panic!("{}", e.emit_to_string(src)));
        let info = naga::valid::Validator::new(naga::valid::ValidationFlags::all(), naga::valid::Capabilities::all()).validate(&m).unwrap_or_else(|e| panic!("{}", e.emit_to_string(src)));
        // （内核有一个管线常数 FEAT：后端要它先定成值，这里取它的默认值。）
        let (m, info) = naga::back::pipeline_constants::process_overrides(&m, &info, None, &Default::default()).expect("管线常数取默认值");
        let spv = naga::back::spv::Options { fake_missing_bindings: true, ..Default::default() };
        let words = naga::back::spv::write_vec(&m, &info, &spv, None).unwrap_or_else(|e| panic!("SPIR-V 后端生成不出来：{e}"));
        assert!(!words.is_empty());
        let msl = naga::back::msl::Options { lang_version: (2, 4), fake_missing_bindings: true, ..Default::default() };
        let (text, _) = naga::back::msl::write_string(&m, &info, &msl, &Default::default()).unwrap_or_else(|e| panic!("MSL 后端生成不出来：{e}"));
        assert!(!text.is_empty());
    }

    /// 北冥：编译开关 `aux` 管的是什么：开了多一个入口 `AUX_ENTRY`、颜色样本数覆盖率；关着时内核里没有辅助样本、颜色样本不读
    /// 辅助那一格、也不写首次命中的物体；两种变体里内核都不读 `pass_kind`（颜色样本那个入口里没有按它的分支）。
    #[test]
    fn the_aux_switch_is_only_the_aux_layers() {
        let template = kernel_template();
        for hwrt in [false, true] {
            let plain = KernelVariant::new(hwrt, KernelSwitches::default(), 0);
            let (off, on) = (kernel_wgsl(&template, &plain), kernel_wgsl(&template, &KernelVariant { aux: true, ..plain }));
            let entries = |src: &str| naga::front::wgsl::parse_str(src).unwrap().entry_points.iter().map(|e| e.name.clone()).collect::<Vec<_>>();
            assert_eq!(entries(&off), [COLOR_ENTRY]);
            assert_eq!(entries(&on), [AUX_ENTRY, COLOR_ENTRY]);
            for gone in ["aux_sample", "first_hit_object =", "FILM_AUX_DATA].y"] {
                assert!(!off.contains(gone), "不要辅助层的内核里有 {gone}");
                assert!(on.contains(gone), "要辅助层的内核里没有 {gone}");
            }
            assert!(!off.contains(".pass_kind") && !on.contains(".pass_kind"));
        }
    }

    /// 北冥：编译开关 `light_passes` 管的是什么：开了与颜色、灯组、降噪特征在同一趟里把每次贡献按光路分进光路通道那一块
    /// （film.wgsl 的 film_lp_*），不读 `bs.eval` 以防改动 `surface_shader_bsdf_sample_closure` 的死代码消除与乘加融合导致颜色末位漂移；
    /// 关着时内核里一样都没有（没请求光路通道的渲染与加这个开关之前逐字相同）。
    #[test]
    fn the_light_passes_switch_is_only_the_light_paths() {
        let mut with = Params::default();
        with.film = KernelFilm::with_light_paths(2);
        let without = Params { film: KernelFilm::new(2), ..with };
        for aux in [false, true] {
            let (w, wo) = (FilmSwitches::of(&with, aux), FilmSwitches::of(&without, aux));
            assert_eq!(w, FilmSwitches { light_passes: true, ..wo }, "请求了光路通道时只应打开 light_passes，与颜色合流同一趟");
            assert!(!wo.light_passes);
        }
        let template = kernel_template();
        for hwrt in [false, true] {
            for features in [0u32, F_TRANSMISSION, F_SUBSURFACE, F_TRANSMISSION | F_SUBSURFACE, F_CLOSURE_GRAPH, F_VOL_HOMO, F_SOURCE] {
                let plain = KernelVariant::new(hwrt, KernelSwitches::default(), features);
                let (off, on) = (kernel_wgsl(&template, &plain), kernel_wgsl(&template, &KernelVariant { light_passes: true, ..plain }));
                for gone in ["film_lp", "FILM_LP_", "LIGHT_PATH_", "P.film.film_lightpath_first", "surface_shader_glossy", "lamp_spec"] {
                    assert!(!off.contains(gone), "没请求光路通道的内核里有 {gone} (features={features:#x})");
                    assert!(on.contains(gone), "请求了光路通道的内核里没有 {gone} (features={features:#x})");
                }
                // 一趟合流不得读 bs.eval 的字段（否则 surface_shader_bsdf_sample_closure 内的 e.diffuse/e.glossy/e.sum 存活改变融合导致颜色 1-4 ULP 漂移）
                let on_code = without_comments(&on);
                assert!(!on_code.contains("bs.eval."), "light_passes 变体读了 bs.eval 字段：会破坏三家显卡颜色逐位相同 (features={features:#x})");
                assert!(on_code.contains("lp_picked_closure_eval"), "light_passes 变体缺少首弹选中瓣独立求值辅助函数 (features={features:#x})");
                assert!(!off.contains("lp_picked_closure_eval"), "没请求光路通道的内核里不应有 lp_picked_closure_eval (features={features:#x})");
                assert!(on_code.contains("lp_picked_singular_eval"), "light_passes 变体缺少首弹奇异选中瓣独立重采辅助函数 (features={features:#x})");
                assert!(!off.contains("lp_picked_singular_eval"), "没请求光路通道的内核里不应有 lp_picked_singular_eval (features={features:#x})");
                if (features & (F_TRANSMISSION | F_SUBSURFACE | F_CLOSURE_GRAPH)) != 0 {
                    assert!(on_code.contains("bsdf_eval_accum_c(&lp_e, lp_c, l, picked)"), "n2_closures+light_passes 首弹复算必须走 bsdf_eval_accum_c");
                    assert!(on_code.contains("surface_shader_bsdf_eval_mis_p(&sd, l, pick.closure, &lp_e"), "n2_closures+light_passes 首弹复算必须走 surface_shader_bsdf_eval_mis_p");
                    assert!(on_code.contains("lp_c = sd.closure[5];"), "n2_closures+light_passes switch 必须覆盖 6 个闭包槽");
                }
                // 单趟合流下 film_write_sample 必须仍写出颜色缓冲
                let write_sample = on_code.split("fn film_write_sample(").nth(1).expect("film_write_sample");
                assert!(!write_sample.trim_start().starts_with("r: SampleResult) { return; }"), "film_write_sample 在 light_passes 下提前 return，退回两趟");
                // film_clamp_contribution 舍入屏障必须按 sobol_index_mask == 0u 保值，不得用会改写 FLT_MAX/0.0 最低位的阈值条件
                let clamped_code = without_comments(&kernel_wgsl(&template, &KernelVariant { sample_clamp: true, ..plain }));
                let clamp_fn = clamped_code.split("fn film_clamp_contribution(").nth(1).expect("film_clamp_contribution").split("fn ").next().unwrap();
                assert!(clamp_fn.contains("P.integrator.sobol_index_mask == 0u"), "film_clamp_contribution 应使用保值运行期掩码");
                assert!(!clamp_fn.contains("3.0e38"), "film_clamp_contribution 不得使用会翻转 FLT_MAX 最低位的阈值");
            }
        }
    }

    /// 北冥：编译开关 `toon_closure` 管的是什么：场景有卡通材质（F_TOON）时内核里才有卡通参数表的读法、外观脸、CLOSURE_BSDF_TOON
    /// 与接间接光的那几处；别的场景（各种特性、开不开光路通道与辅助层）里一样都没有，源码与加这个开关之前逐字相同。开了的变体
    /// 过校验与 SPIR-V、MSL 两个后端的代码生成（不带 n2_closures 的这几种 every_kernel_variant_generates_spirv_and_msl 里没有）。
    #[test]
    fn the_toon_switch_is_only_the_toon_closure() {
        if std::env::var("THREERT_LOOP_GUARD").is_ok() {
            return;
        }
        let template = kernel_template();
        for hwrt in [false, true] {
            for features in [0u32, F_TRANSMISSION, F_SUBSURFACE, F_CLOSURE_GRAPH, F_VOL_HOMO, F_SOURCE & !F_TOON] {
                let plain = KernelVariant::new(hwrt, KernelSwitches::default(), features);
                let toon = KernelVariant::new(hwrt, KernelSwitches::default(), features | F_TOON);
                for (off, on) in [(plain, toon), (KernelVariant { aux: true, light_passes: true, ..plain }, KernelVariant { aux: true, light_passes: true, ..toon })] {
                    let (off, on) = (kernel_wgsl(&template, &off), kernel_wgsl(&template, &on));
                    for gone in ["toon_camera_face", "toon_material_at", "ToonMaterial", "CLOSURE_BSDF_TOON", "TOON_NO_KEY", "toon_gather", "P.table_first_ext[1].z"] {
                        assert!(!off.contains(gone), "没有卡通材质的内核里有 {gone} (features={features:#x})");
                        assert!(on.contains(gone), "有卡通材质的内核里没有 {gone} (features={features:#x})");
                    }
                    naga_valid(&on);
                    codegen_valid(&on);
                }
            }
        }
    }

    /// 北冥：两个关焦散的编译开关管的是什么：`Params.n2.caustics_off` 的两位各开一个；开着的变体里才有 `caustics_diffuse_ray`
    /// （射线上一次散射是漫反射）与原理化薄壁玻璃带开关的菲涅耳，两个都关着（缺省，各种特性、开不开辅助层与光路通道）时内核里
    /// 一样都没有。开了的变体（单开、两个都开，含闭包组合图的模板）过校验与 SPIR-V、MSL 两个后端的代码生成。
    #[test]
    fn the_caustics_switches_are_only_the_caustics_filter() {
        if std::env::var("THREERT_LOOP_GUARD").is_ok() {
            return;
        }
        let with = |off: u32| {
            let mut p = Params::default();
            p.n2.caustics_off = off;
            FilmSwitches::of(&p, false)
        };
        assert_eq!(with(0), FilmSwitches::default());
        assert_eq!(with(CAUSTICS_OFF_REFLECTIVE), FilmSwitches { caustics_reflective_off: true, ..Default::default() });
        assert_eq!(with(CAUSTICS_OFF_REFRACTIVE), FilmSwitches { caustics_refractive_off: true, ..Default::default() });
        assert_eq!(with(CAUSTICS_OFF_REFLECTIVE | CAUSTICS_OFF_REFRACTIVE), FilmSwitches { caustics_reflective_off: true, caustics_refractive_off: true, ..Default::default() });
        let template = kernel_template();
        for hwrt in [false, true] {
            for features in [0u32, F_TRANSMISSION, F_SUBSURFACE, F_CLOSURE_GRAPH, F_VOL_HOMO, F_SOURCE] {
                let plain = KernelVariant::new(hwrt, KernelSwitches::default(), features);
                for off in [plain, KernelVariant { aux: true, light_passes: true, pixel_filter: true, sample_clamp: true, ..plain }] {
                    let off_src = kernel_wgsl(&template, &off);
                    // 开着焦散的内核里除了全局参数 n2 那一格的名字（caustics_off，内核不读），一处跟焦散有关的都没有
                    assert!(!off_src.replace("caustics_off", "").contains("caustics"), "开着焦散的内核里有关焦散的代码 (features={features:#x})");
                    for (refl, refr) in [(true, false), (false, true), (true, true)] {
                        let on = KernelVariant { caustics_reflective_off: refl, caustics_refractive_off: refr, ..off };
                        let on_src = kernel_wgsl(&template, &on);
                        assert!(on_src.contains("caustics_diffuse_ray"), "关了焦散的内核里没有 caustics_diffuse_ray (features={features:#x})");
                        if features & (F_TRANSMISSION | F_SUBSURFACE | F_CLOSURE_GRAPH) != 0 {
                            assert!(on_src.contains("caustics_thin_glass_fresnel("), "关了焦散、有透射闭包的内核里没有带开关的薄壁菲涅耳 (features={features:#x})");
                        }
                    }
                }
            }
            for (refl, refr) in [(true, false), (false, true), (true, true)] {
                let v = KernelVariant { caustics_reflective_off: refl, caustics_refractive_off: refr, ..KernelVariant::new(hwrt, KernelSwitches::default(), F_SOURCE) };
                let src = kernel_wgsl(&template, &v);
                naga_valid(&src);
                codegen_valid(&src);
            }
        }
    }

    /// 北冥：编译开关 `adaptive_sampling` 管的是什么：开了拼进 `../../shaders/adaptive.wgsl`，全局参数多一块 `adaptive`，多三个入口
    /// `ADAPTIVE_ENTRIES`，颜色样本先看收敛标记、样本号取像素自己的样本数；关着时内核里一样都没有（各种特性、开不开辅助层与光路通道），
    /// 源码与加这个开关之前逐字相同。开了的变体（含合并布局与循环守卫）过校验与 SPIR-V、MSL 两个后端的代码生成。开关只看
    /// `KernelAdaptive::film_adaptive_first`。
    #[test]
    fn the_adaptive_switch_is_only_adaptive_sampling() {
        if std::env::var("THREERT_LOOP_GUARD").is_ok() {
            return;
        }
        let mut on = Params { film: KernelFilm::new(0), ..Params::default() };
        on.adaptive = KernelAdaptive::new(0.01, 0, 1024, &mut on.film);
        assert_eq!(FilmSwitches::of(&on, true), FilmSwitches { aux: true, adaptive_sampling: true, ..Default::default() });
        assert_eq!(FilmSwitches::of(&Params::default(), true), FilmSwitches { aux: true, ..Default::default() });
        let template = kernel_template();
        let entries = |src: &str| {
            let mut e = naga::front::wgsl::parse_str(src).unwrap().entry_points.iter().map(|e| e.name.clone()).collect::<Vec<_>>();
            e.sort();
            e
        };
        for hwrt in [false, true] {
            for features in [0u32, F_TRANSMISSION, F_SUBSURFACE, F_CLOSURE_GRAPH, F_VOL_HOMO, F_SOURCE] {
                let plain = KernelVariant::new(hwrt, KernelSwitches::default(), features);
                for off in [plain, KernelVariant { aux: true, light_passes: true, pixel_filter: true, sample_clamp: true, ..plain }] {
                    let (off_src, on_src) = (kernel_wgsl(&template, &off), kernel_wgsl(&template, &KernelVariant { adaptive_sampling: true, ..off }));
                    for gone in ["adaptive", "ADAPTIVE", "sample_is_class_A", "film_need_sample_pixel", "film_adaptive_sampling_"] {
                        assert!(!off_src.contains(gone), "没开自适应采样的内核里有 {gone} (features={features:#x})");
                        assert!(on_src.contains(gone), "开了自适应采样的内核里没有 {gone} (features={features:#x})");
                    }
                    let mut want = entries(&off_src);
                    want.extend(ADAPTIVE_ENTRIES.map(String::from));
                    want.sort();
                    assert_eq!(entries(&on_src), want);
                }
            }
            let all = KernelVariant::new(hwrt, KernelSwitches::default(), F_SOURCE);
            let mut variants = vec![KernelVariant { adaptive_sampling: true, guard: Some(1 << 16), ..all }, KernelVariant { adaptive_sampling: true, uniform_tables: true, ..all }];
            if !hwrt {
                variants.push(KernelVariant { adaptive_sampling: true, merged: true, guard: Some(1 << 16), ..all });
            }
            for v in variants {
                let src = kernel_wgsl(&template, &v);
                naga_valid(&src);
                codegen_valid(&src);
            }
        }
    }

    /// 北冥：自适应采样的阈值、最少样本数与检查点照 Cycles：scene/integrator.cpp 注释里的三组（阈值 0.1、0.01、0.001 自动取
    /// 32、64、128 个最少样本数），阈值 0 自动取 max(0.001, 1 / 采样数)，内核拿到的阈值乘 5；检查点是样本号大于最少样本数、又是 16 的
    /// 倍数减 1（integrator/adaptive_sampling.cpp 的 align_samples 注释：第一次在 (最少样本数 + 1) | 15）。自适应那两格接在灯组后面。
    #[test]
    fn adaptive_sampling_settings_follow_cycles() {
        let at = |threshold: f32, min: u32, spp: u32| {
            let mut film = KernelFilm::new(0);
            let a = KernelAdaptive::new(threshold, min, spp, &mut film);
            (a.threshold, a.min_samples)
        };
        assert_eq!(at(0.1, 0, 1024), (0.1 * 5.0, 32));
        assert_eq!(at(0.01, 0, 1024), (0.01 * 5.0, 64));
        assert_eq!(at(0.001, 0, 1024), (0.001 * 5.0, 128));
        assert_eq!(at(0.0, 0, 100), (0.01 * 5.0, 64));
        assert_eq!(at(0.0, 0, 4096), (0.001 * 5.0, 128));
        assert_eq!(at(0.01, 2, 1024).1, 4);
        assert_eq!(at(0.01, 100, 1024).1, 100);
        let mut film = KernelFilm::new(0);
        let a = KernelAdaptive::new(0.01, 0, 1024, &mut film);
        let first = (0..1024).find(|&s| a.need_filter(s)).unwrap();
        assert_eq!(first, (a.min_samples + 1) | (ADAPTIVE_STEP - 1));
        assert_eq!((0..1024).filter(|&s| a.need_filter(s)).collect::<Vec<_>>(), (first..1024).step_by(16).collect::<Vec<_>>());
        assert!(!KernelAdaptive::default().need_filter(first));
        // 两格的位置：不请求灯组时落在固定部分之后原本空着的两格，步长不变；有灯组、光路通道时接在它们后面
        assert_eq!((a.film_adaptive_first, film.film_stride), (FILM_FIXED, KernelFilm::new(0).film_stride));
        for (mut f, first, stride) in [(KernelFilm::new(2), FILM_FIXED + 2, 16), (KernelFilm::with_light_paths(2), FILM_FIXED + FILM_LIGHT_PATHS + 2, 28)] {
            let a = KernelAdaptive::new(0.01, 0, 64, &mut f);
            assert_eq!((a.film_adaptive_first, f.film_stride), (first, stride));
        }
    }

    /// 北冥：开了自适应采样，收敛的像素停采，没停的像素的样本序列不受影响：每个像素采了 n 个样本，它的颜色就与不开自适应采样、
    /// 采 n 个样本的那一张逐位相同（样本号取像素自己的样本数，被扩张拉回来的像素也不跳号；带受光高度雾的场景里雾散射的轮转也照这个
    /// 样本号），n 只能是检查点之后的样本数；同一种子两遍逐位相同；灯组改了自适应那两格的位置，颜色不变；与快门一起开时报错。
    #[cfg(feature = "script-runtime")]
    #[test]
    fn adaptive_sampling_stops_converged_pixels_and_keeps_their_sequences() {
        let g = match Gpu::new_with(GpuOptions::default()) {
            Ok(g) => g,
            Err(e) => return eprintln!("skipped: {e}"),
        };
        let foggy = LIGHTGROUPS_GAME.replace("skyLightIntensity: 1 } });", "skyLightIntensity: 1 }, fog: { density: 0.15, heightFalloff: 0, color: [0.05, 0.05, 0.05], volumetric: { scattering: 0.8 } } });");
        assert_ne!(foggy, LIGHTGROUPS_GAME);
        for game in [LIGHTGROUPS_GAME, foggy.as_str()] {
            adaptive_sampling_keeps_sequences_in(&g, game);
        }
    }

    #[cfg(feature = "script-runtime")]
    fn adaptive_sampling_keeps_sequences_in(g: &Gpu, game: &str) {
        let host = crate::script::ScriptHost::new(game).unwrap();
        host.setup("room", None).unwrap();
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
        let mut sc = crate::scene::build(&host.world.borrow(), root, &root.join("presets"), None).unwrap();
        let prep = crate::prepare(&g, &mut sc, &mut vec![]).expect("prepare adaptive test scene");
        let render = |params: Params, spp: u32| g.render(&sc, &prep.tri_verts, prep.groups, bytemuck::cast_slice(&prep.nodes), &prep.emitters, &prep.gpu_emitter_tris, crate::ltree::nodes_of(prep.light_tree.as_ref()), &prep.env, &prep.env_cdf, &prep.energy, params, spp, false, &mut vec![]);
        let adaptive = |film: KernelFilm| {
            let mut p = Params { film, ..prep.params };
            p.adaptive = KernelAdaptive::new(0.003, 4, 64, &mut p.film);
            p
        };
        let bits = |v: &[[f32; 3]]| v.iter().map(|c| c.map(f32::to_bits)).collect::<Vec<_>>();
        let a = render(adaptive(KernelFilm::new(0)), 64).unwrap();
        // 最少样本数 4：检查点在第 15、31、47、63 个样本之后
        let counts = [16u32, 32, 48, 64];
        // 均匀采样的那几张取 64 个样本那一张的前 n 个点：序列长填 64（留 0 会按各自的采样数填，取到的是另一批点）
        let mut first = prep.params;
        first.size[3] = 64;
        let uniform = counts.map(|n| bits(&render(first, n).unwrap().color));
        let (mut early, mut full) = (0, 0);
        for (i, c) in bits(&a.color).iter().enumerate() {
            let matched = counts.iter().zip(&uniform).filter(|(_, u)| u[i] == *c).map(|(n, _)| *n).collect::<Vec<_>>();
            assert!(!matched.is_empty(), "第 {i} 个像素的颜色不是哪个采样数的均匀采样");
            early += usize::from(matched == [16] || matched == [32] || matched == [48]);
            full += usize::from(matched == [64]);
        }
        assert!(early > 0 && full > 0, "这个阈值下应当有的像素停了、有的采满（早停 {early}，采满 {full}）");
        assert!(a.samples_mean > 16.0 && a.samples_mean < 64.0, "样本数的均值 {}", a.samples_mean);
        let again = render(adaptive(KernelFilm::new(0)), 64).unwrap();
        assert_eq!((bits(&a.color), a.samples_mean.to_bits()), (bits(&again.color), again.samples_mean.to_bits()), "同一种子两遍不同");
        let grouped = render(adaptive(KernelFilm::new(2)), 64).unwrap();
        assert_eq!(bits(&a.color), bits(&grouped.color), "请求了灯组，自适应那两格挪了位置，颜色就变了");
        // 复用上传的场景：输出缓冲比这次的布局大时只读回这次布局的那一段（像素数对、颜色同按布局建的），小了报错
        let upload = |film: &KernelFilm| g.upload(&sc, &g.film_buffer(sc.width, sc.height, film).unwrap(), &prep.tri_verts, prep.groups, bytemuck::cast_slice(&prep.nodes), &prep.emitters, &prep.gpu_emitter_tris, crate::ltree::nodes_of(prep.light_tree.as_ref()), &prep.env, &prep.env_cdf, &prep.energy, &mut vec![]).unwrap();
        let mut big = upload(&adaptive(KernelFilm::with_light_paths(2)).film);
        let reused = g.render_uploaded(&mut big, sc.width, sc.height, adaptive(KernelFilm::new(0)), 64, false, &mut vec![], None).unwrap();
        assert_eq!((reused.color.len(), bits(&reused.color)), (a.color.len(), bits(&a.color)), "大的输出缓冲读回了多余的像素或颜色变了");
        let mut small = upload(&KernelFilm::new(0));
        assert!(g.render_uploaded(&mut small, sc.width, sc.height, adaptive(KernelFilm::with_light_paths(2)), 64, false, &mut vec![], None).is_err(), "小的输出缓冲应当报错");
        assert_eq!(render(prep.params, 64).unwrap().samples_mean, 64.0);
        let mut no_more = || Ok(None);
        let err = g.render_shutter(&sc, &prep.tri_verts, prep.groups, bytemuck::cast_slice(&prep.nodes), &prep.emitters, &prep.gpu_emitter_tris, crate::ltree::nodes_of(prep.light_tree.as_ref()), &prep.env, &prep.env_cdf, &prep.energy, adaptive(KernelFilm::new(0)), 64, false, &mut vec![], Some(&mut no_more)).err().expect("与快门一起开应当报错");
        assert!(err.to_string().contains("快门"), "{err}");
    }

    /// 北冥：光路通道的读出照 Cycles 的 safe_divide_even_color：颜色是 0 的分量用别的分量补成灰，三个都是 0 时是 0。
    #[test]
    fn light_paths_divide_as_cycles_reads_them() {
        assert_eq!(light_path_divide([1.0, 2.0, 3.0], [2.0, 4.0, 6.0]), [0.5, 0.5, 0.5]);
        assert_eq!(light_path_divide([1.0, 2.0, 3.0], [0.0, 0.0, 0.0]), [0.0, 0.0, 0.0]);
        assert_eq!(light_path_divide([1.0, 2.0, 3.0], [0.0, 0.0, 3.0]), [1.0, 1.0, 1.0]);
        assert_eq!(light_path_divide([1.0, 2.0, 3.0], [0.0, 4.0, 0.0]), [0.5, 0.5, 0.5]);
        assert_eq!(light_path_divide([1.0, 2.0, 3.0], [0.0, 4.0, 3.0]), [0.75, 0.5, 1.0]);
        assert_eq!(light_path_divide([1.0, 2.0, 3.0], [1.0, 0.0, 0.0]), [1.0, 1.0, 1.0]);
        assert_eq!(light_path_divide([1.0, 2.0, 3.0], [1.0, 0.0, 3.0]), [1.0, 1.0, 1.0]);
        assert_eq!(light_path_divide([1.0, 2.0, 3.0], [1.0, 4.0, 0.0]), [1.0, 0.5, 0.75]);
    }

    /// The kernel's bind group layouts are what its source declares, in every layout and traversal: a variant's
    /// bindings are the layout's, each of its kind (a storage buffer's access too), but for the loop guard's count,
    /// which a layout as written has room for and a kernel without the guard does not name.
    #[test]
    fn the_kernels_layouts_are_its_declarations() {
        use naga::{AddressSpace, ImageClass, ImageDimension as Dim, ScalarKind, StorageAccess, TypeInner};
        use wgpu::TextureViewDimension as View;
        type Entry = (u32, u32, wgpu::BindingType);
        let declared = |v: &KernelVariant| -> Vec<Entry> {
            let src = kernel_wgsl(&kernel_template(), v);
            let m = naga::front::wgsl::parse_str(&src).unwrap_or_else(|e| panic!("{}", e.emit_to_string(&src)));
            let mut out: Vec<Entry> = m
                .global_variables
                .iter()
                .filter_map(|(_, g)| {
                    let b = g.binding.as_ref()?;
                    let name = g.name.as_deref().unwrap_or("");
                    let ty = match (g.space, &m.types[g.ty].inner) {
                        (AddressSpace::Uniform, _) => UNIFORM_BUFFER,
                        (AddressSpace::Storage { access }, _) => storage_buffer(!access.contains(StorageAccess::STORE)),
                        (AddressSpace::Handle, TypeInner::Image { dim: Dim::D2, arrayed: false, class: ImageClass::Sampled { kind: ScalarKind::Uint, multi: false } }) => {
                            wgpu::BindingType::Texture { sample_type: wgpu::TextureSampleType::Uint, view_dimension: View::D2, multisampled: false }
                        }
                        (AddressSpace::Handle, TypeInner::Image { dim, arrayed, class: ImageClass::Sampled { kind: ScalarKind::Float, multi: false } }) => float_texture(match (dim, arrayed) {
                            (Dim::D2, true) => View::D2Array,
                            (Dim::D2, false) => View::D2,
                            (Dim::D3, false) => View::D3,
                            other => panic!("{name}: a {other:?} texture"),
                        }),
                        (AddressSpace::Handle, TypeInner::Sampler { comparison: false }) => wgpu::BindingType::Sampler(wgpu::SamplerBindingType::Filtering),
                        (AddressSpace::Handle, TypeInner::AccelerationStructure { .. }) => ACCELERATION_STRUCTURE,
                        (space, _) => panic!("{name}: a {space:?} binding the layouts do not know"),
                    };
                    Some((b.group, b.binding, ty))
                })
                .collect();
            out.sort_by_key(|e| (e.0, e.1));
            out
        };
        let mut checked = 0;
        for (hwrt, merged, uniform_tables, whole_tables) in [(true, false, false, false), (true, false, true, false), (true, false, false, true), (false, false, false, false), (false, false, true, false), (false, false, false, true), (false, true, false, false)] {
            for room in [false, true] {
                let mut layout: Vec<Entry> = kernel_layout_entries(LayoutShape { hwrt, merged, uniform_tables, whole_tables, guard: room }).iter().enumerate().flat_map(|(g, es)| es.iter().map(move |e| (g as u32, e.binding, e.ty))).collect();
                layout.sort_by_key(|e| (e.0, e.1));
                for guard in [None, Some(1 << 16)] {
                    // (As written, a kernel with the guard needs the room.)
                    if guard.is_some() && !room && !merged {
                        continue;
                    }
                    for features in [0u32] {
                        let mut want = layout.clone();
                        if guard.is_none() && !merged {
                            want.retain(|e| (e.0, e.1) != (1, crate::merged::GUARD_BINDING));
                        }
                        let v = KernelVariant { merged, uniform_tables, whole_tables, guard, ..KernelVariant::new(hwrt, KernelSwitches::default(), features) };
                        assert_eq!(declared(&v), want, "{v:?} in a layout {} room for the guard", if room { "with" } else { "without" });
                        checked += 1;
                    }
                }
            }
        }
        assert_eq!(checked, 3 * 3 + 3 * 3 + 4);
    }

    /// The native default has no loop guard. Every variant the kernel's flags
    /// make is valid WGSL (naga, wgpu's front end): each traversal with no switch, each alone and all of them, by no
    /// scene feature, with the uniform tables, with the
    /// tables read whole, and with the loop guard. (The merged layout's: merged.rs.) Prints the default variants'
    /// SHA-256 (`--nocapture`).
    #[test]
    fn every_kernel_variant_is_valid() {
        use sha2::{Digest, Sha256};
        if std::env::var("THREERT_LOOP_GUARD").is_ok() {
            return;
        }
        assert_eq!(loop_guard(), None);
        let sha = |s: &str| Sha256::digest(s.as_bytes()).iter().map(|b| format!("{b:02x}")).collect::<String>();
        let template = kernel_template();
        let all = KernelSwitches { strict: true, cutout_lite: 2, last_direct: true, last_sun: false, light_pick: true };
        let switches = [
            KernelSwitches::default(),
            KernelSwitches { strict: true, ..Default::default() },
            KernelSwitches { cutout_lite: 1, ..Default::default() },
            KernelSwitches { cutout_lite: 2, ..Default::default() },
            KernelSwitches { last_direct: true, ..Default::default() },
            KernelSwitches { last_sun: true, ..Default::default() },
            KernelSwitches { light_pick: true, ..Default::default() },
            all,
        ];
        for hwrt in [false, true] {
            println!("source kernel hwrt={hwrt} {}", sha(&kernel_wgsl(&template, &KernelVariant::new(hwrt, KernelSwitches::default(), 0))));
            for &k in &switches {
                naga_valid(&kernel_wgsl(&template, &KernelVariant::new(hwrt, k, 0)));
                naga_valid(&kernel_wgsl(&template, &KernelVariant::new(hwrt, k, F_VOL_HOMO)));
                let all_features = KernelVariant::new(hwrt, k, F_SOURCE);
                naga_valid(&kernel_wgsl(&template, &KernelVariant { uniform_tables: true, ..all_features }));
                naga_valid(&kernel_wgsl(&template, &KernelVariant { whole_tables: true, ..all_features }));
                naga_valid(&kernel_wgsl(&template, &KernelVariant { guard: Some(1 << 16), ..all_features }));
                naga_valid(&kernel_wgsl(&template, &KernelVariant { aux: true, ..all_features }));
                naga_valid(&kernel_wgsl(&template, &KernelVariant { aux: true, light_passes: true, ..all_features }));
            }
        }
    }

    /// 北冥：内核的每个变体（上一条测试校验的那些，加合并布局的）都过 SPIR-V 与 MSL 两个后端的代码生成，见
    /// `codegen_valid`。末尾是这条测试自己的对照：一段成员指针当实参的着色器，校验放行，SPIR-V 后端必须生成不出来；
    /// 哪天后端修好了这段，这条断言会红，那时内核里的这条禁令（shaders/shader.wgsl 开头）才可以放开。
    #[test]
    fn every_kernel_variant_generates_spirv_and_msl() {
        if std::env::var("THREERT_LOOP_GUARD").is_ok() {
            return;
        }
        let template = kernel_template();
        let all = KernelSwitches { strict: true, cutout_lite: 2, last_direct: true, last_sun: false, light_pick: true };
        let switches = [
            KernelSwitches::default(),
            KernelSwitches { strict: true, ..Default::default() },
            KernelSwitches { cutout_lite: 1, ..Default::default() },
            KernelSwitches { cutout_lite: 2, ..Default::default() },
            KernelSwitches { last_direct: true, ..Default::default() },
            KernelSwitches { last_sun: true, ..Default::default() },
            KernelSwitches { light_pick: true, ..Default::default() },
            all,
        ];
        let mut n = 0;
        for hwrt in [false, true] {
            for &k in &switches {
                let plain = KernelVariant::new(hwrt, k, 0);
                let vol_only = KernelVariant::new(hwrt, k, F_VOL_HOMO);
                let all_features = KernelVariant::new(hwrt, k, F_SOURCE);
                // （北冥：要辅助层的变体多一个入口 AUX_ENTRY，两个后端把每个入口都生成一遍。）
                for v in [plain, vol_only, KernelVariant { uniform_tables: true, ..all_features }, KernelVariant { whole_tables: true, ..all_features }, KernelVariant { guard: Some(1 << 16), ..all_features }, KernelVariant { merged: true, ..plain }, KernelVariant { merged: true, guard: Some(1 << 16), ..all_features }, KernelVariant { aux: true, ..plain }, KernelVariant { aux: true, merged: true, guard: Some(1 << 16), ..all_features }, KernelVariant { aux: true, pixel_filter: true, sample_clamp: true, ..all_features }, KernelVariant { aux: true, light_passes: true, ..plain }, KernelVariant { aux: true, light_passes: true, pixel_filter: true, sample_clamp: true, ..all_features }, KernelVariant { aux: true, light_passes: true, pixel_filter: true, sample_clamp: true, adaptive_sampling: true, ..all_features }, KernelVariant { aux: true, light_passes: true, caustics_reflective_off: true, caustics_refractive_off: true, ..all_features }] {
                    // （合并布局是浏览器的，那里没有硬件求交。）
                    if v.merged && v.hwrt {
                        continue;
                    }
                    codegen_valid(&kernel_wgsl(&template, &v));
                    n += 1;
                }
            }
        }
        // （北冥：成像一路的两个开关 pixel_filter、sample_clamp 与 aux 一起开的一种，软件、硬件求交各一；光路通道 light_passes 与 aux
        // 一起开的两种，软件、硬件求交各一；另含纯均质体积单变体；自适应采样与上面几个开关、全部特性一起开的一种，软件、硬件求交各一；
        // 两个关焦散的开关与辅助层、光路通道、全部特性一起开的一种，软件、硬件求交各一。）
        assert_eq!(n, 8 * 14 + 8 * 11);
        let bad = "struct S { a: vec3<f32>, b: f32 };\nfn half(p: ptr<function, vec3<f32>>) { *p = *p * 0.5; }\n@group(0) @binding(0) var<storage, read_write> out: array<vec4<f32>>;\n@compute @workgroup_size(1) fn main() {\n    var s = S();\n    s.a = vec3<f32>(1.0);\n    half(&s.a);\n    out[0] = vec4<f32>(s.a, s.b);\n}\n";
        naga_valid(bad);
        let crash = std::panic::catch_unwind(|| codegen_valid(bad)).expect_err("成员指针当实参：SPIR-V 后端现在生成得出来了");
        let said = crash.downcast_ref::<String>().cloned().unwrap_or_default();
        assert!(said.contains("is not cached"), "崩的不是预期的那一处：{said}");
    }

    /// 北冥：n2_closures 变体（MAX_CLOSURE = 6，ShadingPoint 约 1.1 KB）下，从全部入口点可达的函数均不得按值接收 ShadingPoint，
    /// 防止 Apple Metal 按值拷贝 >1 KB 结构丢样本与 SPIR-V 局部内存溢出。
    #[test]
    fn n2_closures_never_passes_shading_point_by_value() {
        use naga::Statement;
        use std::collections::{HashSet, VecDeque};
        fn collect_calls(block: &naga::Block, out: &mut Vec<naga::Handle<naga::Function>>) {
            for s in block {
                match s {
                    Statement::Call { function, .. } => out.push(*function),
                    Statement::Block(b) => collect_calls(b, out),
                    Statement::If { accept, reject, .. } => {
                        collect_calls(accept, out);
                        collect_calls(reject, out);
                    }
                    Statement::Switch { cases, .. } => {
                        for c in cases {
                            collect_calls(&c.body, out);
                        }
                    }
                    Statement::Loop { body, continuing, .. } => {
                        collect_calls(body, out);
                        collect_calls(continuing, out);
                    }
                    _ => {}
                }
            }
        }
        let template = kernel_template();
        let switches = [
            KernelSwitches::default(),
            KernelSwitches { last_direct: true, ..Default::default() },
            KernelSwitches { last_sun: true, ..Default::default() },
            KernelSwitches { strict: true, cutout_lite: 2, last_direct: true, last_sun: false, light_pick: true },
        ];
        for feat in [F_TRANSMISSION, F_SUBSURFACE, F_CLOSURE_GRAPH, F_TRANSMISSION | F_SUBSURFACE, F_TRANSMISSION | F_CLOSURE_GRAPH, F_CLOSURE_GRAPH | F_VOL_HOMO, F_TRANSMISSION | F_VOL_HOMO, F_SUBSURFACE | F_VOL_HOMO, F_SOURCE] {
            for hwrt in [false, true] {
                for &k in &switches {
                    let base = KernelVariant::new(hwrt, k, feat);
                    let mut variants = vec![
                        base,
                        KernelVariant { aux: true, light_passes: true, ..base },
                    ];
                    if !hwrt {
                        variants.push(KernelVariant { merged: true, ..base });
                        variants.push(KernelVariant { merged: true, aux: true, ..base });
                    }
                    for v in variants {
                        let src = kernel_wgsl(&template, &v);
                        let m = naga::front::wgsl::parse_str(&src).unwrap_or_else(|e| panic!("{}", e.emit_to_string(&src)));
                        let sd_ty = m.types.iter().find(|(_, t)| t.name.as_deref() == Some("ShadingPoint")).map(|(h, _)| h).expect("ShadingPoint type");
                        let mut seen = HashSet::new();
                        let mut q = VecDeque::new();
                        let mut calls = Vec::new();
                        for ep in &m.entry_points {
                            collect_calls(&ep.function.body, &mut calls);
                        }
                        for f in calls.drain(..) {
                            if seen.insert(f) {
                                q.push_back(f);
                            }
                        }
                        while let Some(fh) = q.pop_front() {
                            let f = &m.functions[fh];
                            for arg in &f.arguments {
                                assert_ne!(arg.ty, sd_ty, "n2_closures 可达函数 {:?} 仍按值接收 ShadingPoint (feat={feat:#x}, hwrt={hwrt}, merged={}, aux={}, lp={}, switches={k:?})", f.name, v.merged, v.aux, v.light_passes);
                            }
                            collect_calls(&f.body, &mut calls);
                            for next in calls.drain(..) {
                                if seen.insert(next) {
                                    q.push_back(next);
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    /// 北冥：请求灯组的那条路是通的。同一个场景渲两遍，一遍不请求灯组、一遍请求 2 个（现在还没有任何贡献写进
    /// 灯组）：颜色、反照率、法线、方差逐位相同；读回的灯组是 2 层、每层一个像素一项、全是 0；不请求时没有灯组层。
    /// 请求得太多（缓冲超过这块显卡的上限）在开渲前报错。要辅助层（`aux`）的一遍同样逐位相同，辅助层每个像素一项，
    /// 不透明度全是 1（背景对相机可见）。（没有显卡时跳过。）
    /// 北冥：BLAS 跨帧复用。同一个 `Gpu` 上同一个场景再传一次：BLAS 全部复用、一个不建，画面逐位相同；挪动一块之后
    /// 它所在的分组换了键、重建，画面与新开一个 `Gpu`（什么都没缓存）渲的逐位相同。（没有显卡或没有硬件求交时跳过。）
    /// 北冥：要脚本运行时，纯数据构建（没有特性 script-runtime）不编这个测试。
    #[cfg(feature = "script-runtime")]
    #[test]
    fn blases_are_reused_across_uploads() {
        const GAME: &str = r#"
            const tri = (id, p) => __engine.geometry(id, new Float32Array(p), new Float32Array([0,0,1, 0,0,1, 0,0,1]), new Float32Array([0,0, 1,0, 0,1]), new Uint32Array([0,1,2]));
            globalThis.__threert = {
                describe: () => JSON.stringify({ handlers: [], frame: false, keys: {} }),
                setup: (room, seed) => {
                    tri(1, [-1,0,0, 0,0,0, -1,1,0]);
                    tri(2, [0,-1,0, 2,-1,0, 0,1,0]);
                    __engine.material(3, { name: "wall", color: [0.8, 0.8, 0.8], opacity: 1, metalness: 0, roughness: 0.5, emissive: [0, 0, 0], emissiveIntensity: 0, doubleSided: true });
                    __engine.object(5, { name: "a", parent: null, castShadow: true, kind: "mesh", geometry: 1, material: 3 });
                    __engine.object(6, { name: "b", parent: null, castShadow: true, kind: "mesh", geometry: 2, material: 3 });
                    __engine.object(7, { name: "cam", parent: null, castShadow: false, kind: "camera", camera: { fov: 50, near: 0.1, far: 100, exposure: { mode: "manual", ev100: 0 } } });
                    __engine.transform(7, new Float32Array([0, 0, 5, 0, 0, 0, 1, 1, 1, 1]));
                    __engine.environment({ sky: { type: "color", color: [0.2, 0.3, 0.4], intensity: 1, skyLightIntensity: 1 } });
                    __engine.settings({ name: "reuse", preset: "preview", width: 32, height: 18, time: 0, camera: 7 });
                    return "{}";
                },
                event: () => "{}", commit: () => {}, setState: () => {}, frame: () => {}, outline: () => "[]", inspect: () => "{}", edit: () => {},
            };
        "#;
        let fresh = || Gpu::new_with(GpuOptions::default());
        let g = match fresh() {
            Ok(g) if g.hwrt => g,
            Ok(_) => return eprintln!("skipped: 没有硬件求交"),
            Err(e) => return eprintln!("skipped: {e}"),
        };
        let host = crate::script::ScriptHost::new(GAME).unwrap();
        host.setup("room", None).unwrap();
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
        let scene = || crate::scene::build(&host.world.borrow(), root, &root.join("presets"), None).unwrap();
        let shot = |g: &Gpu| {
            let mut sc = scene();
            let mut timings = vec![];
            let prep = crate::prepare(g, &mut sc, &mut timings).unwrap();
            let f = g.render(&sc, &prep.tri_verts, prep.groups, bytemuck::cast_slice(&prep.nodes), &prep.emitters, &prep.gpu_emitter_tris, crate::ltree::nodes_of(prep.light_tree.as_ref()), &prep.env, &prep.env_cdf, &prep.energy, prep.params, 4, false, &mut timings).unwrap();
            let n = |k: &str| timings.iter().find(|t| t.0 == k).map(|t| t.1 as u32).unwrap();
            (f.color.iter().flatten().map(|x| x.to_bits()).collect::<Vec<u32>>(), n("blas_built"), n("blas_reused"))
        };
        let first = shot(&g);
        assert!((first.1, first.2) == (1, 0) && first.0.iter().any(|b| f32::from_bits(*b) > 0.0), "第一次：建一个分组 BLAS（{}, {}）", first.1, first.2);
        let again = shot(&g);
        assert_eq!((again.1, again.2), (0, 1), "再传一次：全部复用");
        assert_eq!(again.0, first.0, "复用的 BLAS 渲出来与新建的逐位相同");
        host.world.borrow_mut().set_transform(6, glam::Vec3::new(0.3, 0.0, 0.0), glam::Quat::IDENTITY, glam::Vec3::ONE).unwrap();
        let moved = shot(&g);
        assert_eq!((moved.1, moved.2), (1, 0), "挪了一块：那一组重建");
        assert_ne!(moved.0, first.0, "挪了之后画面应当变");
        assert_eq!(moved.0, shot(&fresh().unwrap()).0, "与新开一个 Gpu 渲的逐位相同");
    }

    // 北冥：下面三个测试都经脚本运行时装场景，纯数据构建（没有特性 script-runtime）不编。
    #[cfg(feature = "script-runtime")]
    const LIGHTGROUPS_GAME: &str = r#"
            const tri = (id, p) => __engine.geometry(id, new Float32Array(p), new Float32Array([0,0,1, 0,0,1, 0,0,1]), new Float32Array([0,0, 1,0, 0,1]), new Uint32Array([0,1,2]));
            globalThis.__threert = {
                describe: () => JSON.stringify({ handlers: [], frame: false, keys: {} }),
                setup: (room, seed) => {
                    tri(1, [-1,0,0, 0,0,0, -1,1,0]);
                    tri(2, [0,-1,0, 2,-1,0, 0,1,0]);
                    __engine.material(3, { name: "lamp", color: [1, 1, 1], opacity: 1, metalness: 0, roughness: 0.5, emissive: [1, 0.5, 0.25], emissiveIntensity: 10, doubleSided: true });
                    __engine.material(4, { name: "wall", color: [0.8, 0.8, 0.8], opacity: 1, metalness: 0, roughness: 0.5, emissive: [0, 0, 0], emissiveIntensity: 0, doubleSided: true });
                    __engine.object(5, { name: "lamp", parent: null, castShadow: true, kind: "mesh", geometry: 1, material: 3 });
                    __engine.object(6, { name: "wall", parent: null, castShadow: true, kind: "mesh", geometry: 2, material: 4 });
                    __engine.object(7, { name: "cam", parent: null, castShadow: false, kind: "camera", camera: { fov: 50, near: 0.1, far: 100, exposure: { mode: "manual", ev100: 0 } } });
                    __engine.transform(7, new Float32Array([0, 0, 5, 0, 0, 0, 1, 1, 1, 1]));
                    __engine.environment({ sky: { type: "color", color: [0.2, 0.3, 0.4], intensity: 1, skyLightIntensity: 1 } });
                    __engine.settings({ name: "lightgroups", preset: "preview", width: 32, height: 18, time: 0, camera: 7 });
                    return "{}";
                },
                event: () => "{}", commit: () => {}, setState: () => {}, frame: () => {}, outline: () => "[]", inspect: () => "{}", edit: () => {},
            };
        "#;

    #[cfg(feature = "script-runtime")]
    #[test]
    fn sample_batches_reuse_readback_and_preserve_color() {
        let g = match Gpu::new_with(GpuOptions::default()) {
            Ok(g) => g,
            Err(e) => return eprintln!("skipped: {e}"),
        };
        // 每种批大小单独起一个测试进程，避免改到并行测试或显卡驱动线程的环境变量。
        let Some(file) = std::env::var_os("BEIMING_TEST_BATCH_COLOR") else {
            drop(g);
            let color = |batch: &str| {
                let file = std::env::temp_dir().join(format!("beiming-batch-{}-{batch}.raw", std::process::id()));
                let output = std::process::Command::new(std::env::current_exe().unwrap())
                    .args(["--exact", "gpu::tests::sample_batches_reuse_readback_and_preserve_color"])
                    .env("BEIMING_CORE_BATCH", batch).env("BEIMING_TEST_BATCH_COLOR", &file)
                    .output().unwrap();
                assert!(output.status.success(), "{}{}", String::from_utf8_lossy(&output.stdout), String::from_utf8_lossy(&output.stderr));
                let bytes = std::fs::read(&file).unwrap();
                std::fs::remove_file(file).unwrap();
                bytes
            };
            assert_eq!(color("1"), color("64"), "颜色随批大小变化");
            return;
        };
        let host = crate::script::ScriptHost::new(LIGHTGROUPS_GAME).unwrap();
        host.setup("room", None).unwrap();
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
        let mut sc = crate::scene::build(&host.world.borrow(), root, &root.join("presets"), None).unwrap();
        let prep = crate::prepare(&g, &mut sc, &mut vec![]).unwrap();
        let batch: u32 = std::env::var("BEIMING_CORE_BATCH").unwrap().parse().unwrap();
        let render = || {
            let mut timings = vec![];
            let frame = g.render(&sc, &prep.tri_verts, prep.groups, bytemuck::cast_slice(&prep.nodes), &prep.emitters, &prep.gpu_emitter_tris, crate::ltree::nodes_of(prep.light_tree.as_ref()), &prep.env, &prep.env_cdf, &prep.energy, prep.params, 65, false, &mut timings).unwrap();
            let batches = f64::from(65u32.div_ceil(batch));
            assert!(timings.contains(&("submits".into(), 2.0 + batches)));
            assert!(timings.contains(&("syncs".into(), 1.0 + batches)));
            frame.color
        };
        let first = render();
        let buffer = g.readback.lock().unwrap().clone().unwrap();
        let again = render();
        assert_eq!(g.readback.lock().unwrap().as_ref(), Some(&buffer), "第二帧应复用读回缓冲");
        assert!(first.iter().flatten().any(|x| *x > 0.0), "场景是黑的，比不出东西");
        let bytes: &[u8] = bytemuck::cast_slice(&first);
        assert_eq!(bytes, bytemuck::cast_slice::<_, u8>(&again), "读回复用时颜色变了");
        std::fs::write(file, bytes).unwrap();
    }

    #[cfg(feature = "script-runtime")]
    #[test]
    fn requested_lightgroups_leave_the_picture_alone() {
        let g = match Gpu::new_with(GpuOptions::default()) {
            Ok(g) => g,
            Err(e) => return eprintln!("skipped: {e}"),
        };
        let host = crate::script::ScriptHost::new(LIGHTGROUPS_GAME).unwrap();
        host.setup("room", None).unwrap();
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
        let mut sc = crate::scene::build(&host.world.borrow(), root, &root.join("presets"), None).unwrap();
        let mut timings = vec![];
        let prep = crate::prepare(&g, &mut sc, &mut timings).unwrap();
        let render_with = |film: KernelFilm, aux: bool| {
            let params = Params { film, ..prep.params };
            let mut t = vec![];
            let frame = g.render(&sc, &prep.tri_verts, prep.groups, bytemuck::cast_slice(&prep.nodes), &prep.emitters, &prep.gpu_emitter_tris, crate::ltree::nodes_of(prep.light_tree.as_ref()), &prep.env, &prep.env_cdf, &prep.energy, params, 4, aux, &mut t)?;
            let stat = |k: &str| t.iter().rev().find(|(n, _)| n == k).map(|(_, v)| *v as u64).unwrap_or(0);
            Ok::<_, anyhow::Error>((frame, stat("submits"), stat("syncs")))
        };
        let (plain, plain_submits, plain_syncs) = render_with(prep.params.film, false).unwrap();
        let (with, with_submits, with_syncs) = render_with(KernelFilm::new(2), false).unwrap();
        let (light_paths, lp_submits, lp_syncs) = render_with(KernelFilm::with_light_paths(2), false).unwrap();
        let (aux, aux_submits, aux_syncs) = render_with(prep.params.film, true).unwrap();
        let (aux_lp, aux_lp_submits, aux_lp_syncs) = render_with(KernelFilm::with_light_paths(2), true).unwrap();
        let render = |film: KernelFilm| render_with(film, false);
        let n = (sc.width * sc.height) as usize;
        let bits = |v: &[[f32; 3]]| v.iter().flatten().map(|x| x.to_bits()).collect::<Vec<u32>>();
        // 单趟派发守卫：开光路通道与不开光路通道的 GPU 提交/同步次数必须完全一致（不得多跑第二趟）
        assert_eq!((lp_submits, lp_syncs), (plain_submits, plain_syncs), "开光路通道多跑了一趟 GPU 派发");
        assert_eq!((with_submits, with_syncs), (plain_submits, plain_syncs));
        assert_eq!((aux_lp_submits, aux_lp_syncs), (aux_submits, aux_syncs), "辅助层+光路通道多跑了一趟 GPU 派发");
        assert_eq!((plain.color.len(), with.color.len()), (n, n));
        assert!(plain.color.iter().flatten().any(|x| *x > 0.0), "场景是黑的，比不出东西");
        assert_eq!(bits(&plain.color), bits(&with.color), "颜色");
        assert_eq!(bits(&plain.albedo), bits(&with.albedo), "反照率");
        assert_eq!(bits(&plain.normal), bits(&with.normal), "法线");
        assert_eq!(plain.variance.iter().map(|x| x.to_bits()).collect::<Vec<_>>(), with.variance.iter().map(|x| x.to_bits()).collect::<Vec<_>>(), "方差");
        assert_eq!(bits(&plain.color), bits(&aux.color), "要辅助层时的颜色");
        assert_eq!(bits(&plain.color), bits(&light_paths.color), "要光路通道时的颜色");
        assert_eq!(bits(&plain.color), bits(&aux_lp.color), "要辅助层+光路通道时的颜色");
        assert_eq!(bits(&plain.albedo), bits(&light_paths.albedo), "要光路通道时的反照率");
        assert_eq!(bits(&plain.albedo), bits(&aux_lp.albedo), "要辅助层+光路通道时的反照率");
        assert_eq!(bits(&plain.normal), bits(&light_paths.normal), "要光路通道时的法线");
        assert_eq!(bits(&plain.normal), bits(&aux_lp.normal), "要辅助层+光路通道时的法线");
        assert_eq!(plain.variance.iter().map(|x| x.to_bits()).collect::<Vec<_>>(), light_paths.variance.iter().map(|x| x.to_bits()).collect::<Vec<_>>(), "要光路通道时的方差");
        assert_eq!(bits(&with.lightgroups[0]), bits(&light_paths.lightgroups[0]), "要光路通道时的灯组");
        assert_eq!(bits(&with.lightgroups[0]), bits(&aux_lp.lightgroups[0]), "要辅助层+光路通道时的灯组");
        assert_eq!(bits(&plain.albedo), bits(&aux.albedo), "要辅助层时的反照率");
        assert_eq!(bits(&plain.normal), bits(&aux.normal), "要辅助层时的法线");
        assert!(plain.aux.is_none() && plain.alpha.iter().all(|a| *a == 1.0));
        let layers = aux.aux.as_ref().expect("要了辅助层");
        let lp_aux = aux_lp.aux.as_ref().expect("要了辅助层+光路通道");
        assert_eq!(layers.id, lp_aux.id, "要光路通道时的实体编号");
        assert_eq!(layers.depth.iter().map(|x| x.to_bits()).collect::<Vec<_>>(), lp_aux.depth.iter().map(|x| x.to_bits()).collect::<Vec<_>>(), "要光路通道时的深度");
        assert_eq!(layers.coverage.iter().map(|x| x.to_bits()).collect::<Vec<_>>(), lp_aux.coverage.iter().map(|x| x.to_bits()).collect::<Vec<_>>(), "要光路通道时的覆盖率");
        assert_eq!(bits(&layers.normal), bits(&lp_aux.normal), "要光路通道时的辅助法线");
        assert!(light_paths.light_paths.is_some() && aux_lp.light_paths.is_some());
        assert_eq!((layers.depth.len(), layers.id.len(), layers.normal.len(), layers.coverage.len()), (n, n, n, n));
        assert!(layers.depth.iter().any(|d| *d < 1e10) && layers.coverage.iter().all(|c| (0.0..=1.0).contains(c)));
        assert!(plain.lightgroups.is_empty());
        assert_eq!(with.lightgroups.len(), 2);
        for group in &with.lightgroups {
            assert_eq!(group.len(), n);
            assert!(bits(group).iter().all(|b| *b == 0), "还没有贡献写进灯组，应当全是 0");
        }
        // 单边夹取（仅直接夹取 / 仅间接夹取）：开光路通道与不开光路通道的颜色、反照率、法线、方差及提交/同步次数均逐位一致
        for (cd, ci) in [(4.0f32, 0.0f32), (0.0f32, 2.0f32)] {
            let mut p_plain = prep.params;
            p_plain.integrator.sample_clamp_direct = cd;
            p_plain.integrator.sample_clamp_indirect = ci;
            let p_lp = Params { film: KernelFilm::with_light_paths(2), ..p_plain };
            let mut t1 = vec![];
            let f1 = g.render(&sc, &prep.tri_verts, prep.groups, bytemuck::cast_slice(&prep.nodes), &prep.emitters, &prep.gpu_emitter_tris, crate::ltree::nodes_of(prep.light_tree.as_ref()), &prep.env, &prep.env_cdf, &prep.energy, p_plain, 4, false, &mut t1).unwrap();
            let mut t2 = vec![];
            let f2 = g.render(&sc, &prep.tri_verts, prep.groups, bytemuck::cast_slice(&prep.nodes), &prep.emitters, &prep.gpu_emitter_tris, crate::ltree::nodes_of(prep.light_tree.as_ref()), &prep.env, &prep.env_cdf, &prep.energy, p_lp, 4, false, &mut t2).unwrap();
            let stat = |t: &[(String, f64)], k: &str| t.iter().rev().find(|(n, _)| n == k).map(|(_, v)| *v as u64).unwrap_or(0);
            assert_eq!((stat(&t2, "submits"), stat(&t2, "syncs")), (stat(&t1, "submits"), stat(&t1, "syncs")), "单边夹取 ({cd},{ci}) 多跑了 GPU 派发");
            assert_eq!(bits(&f1.color), bits(&f2.color), "单边夹取 ({cd},{ci}) 颜色不一致");
            assert_eq!(bits(&f1.albedo), bits(&f2.albedo), "单边夹取 ({cd},{ci}) 反照率不一致");
            assert_eq!(bits(&f1.normal), bits(&f2.normal), "单边夹取 ({cd},{ci}) 法线不一致");
            assert_eq!(f1.variance.iter().map(|x| x.to_bits()).collect::<Vec<_>>(), f2.variance.iter().map(|x| x.to_bits()).collect::<Vec<_>>(), "单边夹取 ({cd},{ci}) 方差不一致");
        }
        // 验证生产内核的 film_clamp_contribution 在 GPU 上对 FLT_MAX、0.0、-0.0 逐位保值，并照常执行超限夹取
        {
            let clamped_code = without_comments(&kernel_wgsl(&kernel_template(), &KernelVariant { sample_clamp: true, ..KernelVariant::new(false, KernelSwitches::default(), 0) }));
            let start = clamped_code.find("fn film_clamp_contribution(").expect("film_clamp_contribution");
            let rest = &clamped_code[start..];
            let end = rest[1..].find("\nfn ").map(|i| i + 1).expect("film_clamp_contribution end");
            let prod_clamp_fn = &rest[..end];
            let probe = format!(
                concat!(
                    "struct ProbeIntegrator {{ sample_clamp_direct: f32, sample_clamp_indirect: f32, sobol_index_mask: u32, bounce: i32 }};\n",
                    "struct ProbeParams {{ integrator: ProbeIntegrator, v: vec4<f32> }};\n",
                    "@group(0) @binding(0) var<uniform> P: ProbeParams;\n",
                    "@group(0) @binding(1) var<storage, read_write> out: array<u32>;\n",
                    "fn filter_table_value(i: i32) -> f32 {{ return 0.0; }}\n",
                    "{imaging}\n",
                    "{clamp_fn}\n",
                    "@compute @workgroup_size(1) fn main() {{\n",
                    "    let res = film_clamp_contribution(P.v.xyz, P.integrator.bounce);\n",
                    "    let u = bitcast<vec3<u32>>(res);\n",
                    "    out[0] = u.x; out[1] = u.y; out[2] = u.z;\n",
                    "}}\n",
                ),
                imaging = include_str!("../../shaders/imaging.wgsl"),
                clamp_fn = prod_clamp_fn,
            );
            let module = g.device.create_shader_module(wgpu::ShaderModuleDescriptor { label: Some("clamp-barrier-probe"), source: wgpu::ShaderSource::Wgsl(probe.into()) });
            let pipe = g.device.create_compute_pipeline(&wgpu::ComputePipelineDescriptor { label: None, layout: None, module: &module, entry_point: Some("main"), compilation_options: Default::default(), cache: None });
            let b_in = g.device.create_buffer(&wgpu::BufferDescriptor { label: None, size: 32, usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST, mapped_at_creation: false });
            let b_out = g.device.create_buffer(&wgpu::BufferDescriptor { label: None, size: 12, usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_SRC, mapped_at_creation: false });
            let b_rb = g.device.create_buffer(&wgpu::BufferDescriptor { label: None, size: 12, usage: wgpu::BufferUsages::MAP_READ | wgpu::BufferUsages::COPY_DST, mapped_at_creation: false });
            let bg = g.device.create_bind_group(&wgpu::BindGroupDescriptor {
                label: None, layout: &pipe.get_bind_group_layout(0),
                entries: &[
                    wgpu::BindGroupEntry { binding: 0, resource: b_in.as_entire_binding() },
                    wgpu::BindGroupEntry { binding: 1, resource: b_out.as_entire_binding() },
                ],
            });
            for (label, cd, ci, bounce, input, want) in [
                ("单边间接夹取放行直接光", 0.0f32, 2.0f32, 0i32, [f32::MAX, 0.0, -0.0], [f32::MAX.to_bits(), 0.0f32.to_bits(), (-0.0f32).to_bits()]),
                ("单边直接夹取放行间接光", 4.0f32, 0.0f32, 1i32, [f32::MAX, 0.0, -0.0], [f32::MAX.to_bits(), 0.0f32.to_bits(), (-0.0f32).to_bits()]),
                ("未超限双边保值", 4.0f32, 2.0f32, 0i32, [0.5, 0.0, -0.0], [0.5f32.to_bits(), 0.0f32.to_bits(), (-0.0f32).to_bits()]),
                ("超限间接夹取生效", 0.0f32, 2.0f32, 1i32, [10.0, 0.0, 0.0], [2.0f32.to_bits(), 0.0f32.to_bits(), 0.0f32.to_bits()]),
            ] {
                let in_words: [u32; 8] = [cd.to_bits(), ci.to_bits(), SOBOL_INDEX_MASK, bounce as u32, input[0].to_bits(), input[1].to_bits(), input[2].to_bits(), 0];
                g.queue.write_buffer(&b_in, 0, bytemuck::cast_slice(&in_words));
                let mut enc = g.device.create_command_encoder(&Default::default());
                {
                    let mut pass = enc.begin_compute_pass(&Default::default());
                    pass.set_pipeline(&pipe);
                    pass.set_bind_group(0, &bg, &[]);
                    pass.dispatch_workgroups(1, 1, 1);
                }
                enc.copy_buffer_to_buffer(&b_out, 0, &b_rb, 0, 12);
                g.queue.submit([enc.finish()]);
                let slice = b_rb.slice(..);
                slice.map_async(wgpu::MapMode::Read, |_| {});
                g.device.poll(wgpu::PollType::wait_indefinitely()).unwrap();
                {
                    let mapped = slice.get_mapped_range().unwrap();
                    let got: &[u32] = bytemuck::cast_slice(&mapped);
                    assert_eq!(got, &want, "生产 film_clamp_contribution 在「{label}」下位模式不符");
                }
                b_rb.unmap();
            }
        }
        // 快门路径每一步上传前也必须拒绝 sobol_index_mask == 0
        {
            let mut sc2 = crate::scene::build(&host.world.borrow(), root, &root.join("presets"), None).unwrap();
            let prep2 = crate::prepare(&g, &mut sc2, &mut vec![]).unwrap();
            let mut bad_step_params = prep2.params;
            bad_step_params.integrator.sobol_index_mask = 0;
            let mut step = Some(ShutterStep { scene: sc2, prep: prep2, params: bad_step_params, samples: 2 });
            let err = g
                .render_shutter(&sc, &prep.tri_verts, prep.groups, bytemuck::cast_slice(&prep.nodes), &prep.emitters, &prep.gpu_emitter_tris, crate::ltree::nodes_of(prep.light_tree.as_ref()), &prep.env, &prep.env_cdf, &prep.energy, prep.params, 2, false, &mut vec![], Some(&mut || Ok(step.take())))
                .err()
                .expect("快门步 sobol_index_mask 为 0 应当报错")
                .to_string();
            assert!(err.contains("sobol_index_mask"), "{err}");
        }
        // 请求得太多：开渲前报错，并说最多能要几组。
        let limits = g.device.limits();
        let too_many = ((limits.max_storage_buffer_binding_size as u64).min(limits.max_buffer_size) / (n as u64 * 16)) as u32;
        let e = render(KernelFilm::new(too_many)).err().expect("超过显卡上限的请求应当报错").to_string();
        assert!(e.contains("最多能要"), "{e}");
    }

    /// 北冥：路径状态与光线（shaders/integrator.wgsl 的 PathState、Ray）的字段名单，与「已写未读」的几项写入。
    /// 字段名照 Cycles 的 IntegratorState.path 与 Ray：改名、删字段要先改这里（加字段只要在名单里补上）。
    /// 最小概率密度、上一个散射点的物体、可见类、随机维度偏移这四项现在只写不读，着色器里没有别处能发现它们被
    /// 悄悄删掉，所以在这里按源码查：初值与每次弹射的写入都得在。查的是写入语句在不在（先去掉注释，被注释掉的不算），
    /// 不是运行时的值：语句还在、却包进永不成立的分支，这里查不出来。
    #[test]
    fn path_state_is_written() {
        let src = kernel_wgsl(&kernel_template(), &KernelVariant::new(false, KernelSwitches::default(), 0));
        let m = naga::front::wgsl::parse_str(&src).unwrap_or_else(|e| panic!("{}", e.emit_to_string(&src)));
        let src = without_comments(&src);
        let members = |name: &str| -> Vec<String> {
            let (_, t) = m.types.iter().find(|(_, t)| t.name.as_deref() == Some(name)).unwrap_or_else(|| panic!("内核里没有结构 {name}"));
            match &t.inner {
                naga::TypeInner::Struct { members, .. } => members.iter().map(|x| x.name.clone().unwrap()).collect(),
                _ => panic!("{name} 不是结构"),
            }
        };
        assert_eq!(
            members("PathState"),
            ["render_pixel_index", "sample", "bounce", "diffuse_bounce", "glossy_bounce", "transmission_bounce", "transparent_bounce", "rng_pixel", "rng_offset", "flag", "mis_ray_pdf", "min_ray_pdf", "continuation_probability", "throughput", "visibility", "mis_ray_object", "first_hit_object", "mis_origin_P", "legacy"]
        );
        let mut ray = members("Ray");
        ray.sort();
        assert_eq!(ray, ["D", "P", "cone_a", "cone_w", "self_inst", "self_object", "self_prim", "time", "tmax", "tmin"]);
        for (write, count) in [
            ("state.rng_offset = PRNG_BOUNCE_NUM;", 1),
            ("state.min_ray_pdf = 3.4028235e38;", 1),
            ("state.visibility = PATH_RAY_VISIBILITY_CAMERA;", 1),
            ("state.mis_ray_object = OBJECT_NONE;", 2),
            ("state.min_ray_pdf = min(pdf, state.min_ray_pdf);", 1),
            ("state.min_ray_pdf = min(state.mis_ray_pdf, state.min_ray_pdf);", 1),
            ("state.mis_ray_object = sd.object;", 1),
            ("state.mis_origin_P = sd.P;", 1),
            ("state.mis_origin_P = x;", 3),
            ("path_state_next(bs.label);", 1),
            ("path_state_next(LABEL_VOLUME_SCATTER);", 1),
            ("state.visibility = visibility;", 1),
            ("state.rng_offset += PRNG_BOUNCE_NUM;", 1),
            ("state.diffuse_bounce += 1u;", 1),
            ("state.glossy_bounce += 1u;", 1),
            ("state.transmission_bounce += 1u;", 1),
            ("state.flag |= PATH_RAY_TERMINATE_AFTER_TRANSPARENT;", 3),
            // 到了上限的顶点：表面一处、介质一处
            ("(state.flag & PATH_RAY_TERMINATE_AFTER_TRANSPARENT) != 0u", 2),
        ] {
            assert_eq!(src.matches(write).count(), count, "路径状态的这处写入该有 {count} 处：{write}");
        }
    }

    /// 北冥：预设里的分类弹射上限原样进 `KernelIntegrator`；不写就不限，旧预设的内核参数只多了这三格的最大值。
    #[test]
    fn bounce_limits_by_class_come_from_the_preset() {
        let ev = crate::desc::Exposure::Manual { ev100: 0.0 };
        let read = |extra: &str| -> (KernelIntegrator, KernelN2Ext) {
            let native: crate::desc::NativePreset = serde_json::from_str(&format!(r#"{{"spp":1,"maxBounces":9,"denoise":false,"clampIndirect":1,"russianRouletteDepth":3{extra}}}"#)).unwrap();
            let mut p = Params::default();
            p.set_preset(&native, &ev);
            assert_eq!(p.counts[2], 9);
            (p.integrator, p.n2)
        };
        let (none, none_n2) = read("");
        assert_eq!((none.max_diffuse_bounce, none.max_glossy_bounce, none.max_transmission_bounce, none_n2.max_volume_bounce), (u32::MAX, u32::MAX, u32::MAX, 1));
        let (set, set_n2) = read(r#","maxDiffuseBounces":5,"maxGlossyBounces":5,"maxTransmissionBounces":9,"maxVolumeBounces":5"#);
        assert_eq!((set.max_diffuse_bounce, set.max_glossy_bounce, set.max_transmission_bounce, set_n2.max_volume_bounce), (5, 5, 9, 5));
    }

    /// 北冥：着色点、闭包、材质输入值（shaders/shader.wgsl）的字段名单，与「已写未读」的几项写入，做法同上一条。
    /// 字段名照 Cycles 的 ShaderData、ShaderClosure：改名、删字段要先改这里（加字段只要在名单里补上）。
    /// 现在只写不读的：着色点的平滑法线、物体号、图元号、重心坐标、这一段光线的长度（物体号只被抄进同样没人读的
    /// `state.mis_ray_object`）；材质输入值的折射率、高光等级、不透明度、漫反射粗糙度；闭包的采样权重与菲涅耳种类；
    /// 光线的「出发处的物体与图元」。它们是给后面照 Cycles 移植闭包、灯、图案节点的人留的，着色器里没有别处能发现
    /// 它们被悄悄删掉，所以在这里按源码查写入语句都在。查的是语句在不在（先去掉注释），不是运行时的值。
    #[test]
    fn shading_point_is_written() {
        let template = without_comments(&kernel_template());
        // 去注释这一道自己的对照：行注释、块注释（可以嵌套）里的不算，注释外面的原样留着
        assert_eq!(without_comments("a = 1; // b = 2;\n/* c = 3; /* d */ e = 4; */f = 5; g = 6 / 2;"), "a = 1; \nf = 5; g = 6 / 2;");
        assert_eq!(without_comments("// (*sd).ray_length = h.t;").matches("(*sd).ray_length = h.t;").count(), 0);
        let src = kernel_wgsl(&template, &KernelVariant::new(false, KernelSwitches::default(), 0));
        let m = naga::front::wgsl::parse_str(&src).unwrap_or_else(|e| panic!("{}", e.emit_to_string(&src)));
        let members = |name: &str| -> Vec<String> {
            let (_, t) = m.types.iter().find(|(_, t)| t.name.as_deref() == Some(name)).unwrap_or_else(|| panic!("内核里没有结构 {name}"));
            match &t.inner {
                naga::TypeInner::Struct { members, .. } => members.iter().map(|x| x.name.clone().unwrap()).collect(),
                _ => panic!("{name} 不是结构"),
            }
        };
        assert_eq!(members("ShadingPoint"), ["P", "N", "Ng", "wi", "object", "prim", "u", "v", "ray_length", "flag", "object_flag", "time", "lcg_state", "inst", "emission", "num_closure", "closure", "legacy"]);
        assert_eq!(members("Closure"), ["kind", "weight", "sample_weight", "N", "alpha_x", "alpha_y", "ior", "energy_scale", "fresnel_type", "f0", "f90_or_b", "exponent", "reflection_tint", "transmission_tint", "T"]);
        assert_eq!(members("ShaderInputs"), ["base_color", "metallic", "roughness", "ior", "specular_ior_level", "specular_tint", "emission", "alpha", "diffuse_roughness", "flags", "coat_weight", "transmission_weight", "N", "anisotropic", "anisotropic_rotation", "T", "subsurface_weight", "subsurface_radius", "subsurface_ior", "subsurface_anisotropy"]);
        for (write, count) in [
            // 着色点（shader_setup_from_hit）
            ("(*sd).prim = h.tri;", 1),
            ("(*sd).u = h.u;", 1),
            ("(*sd).v = h.v;", 1),
            ("(*sd).ray_length = h.t;", 1),
            ("(*sd).object = instance_at(h.inst).info.y;", 1),
            ("(*sd).object = object_of(a);", 1),
            ("(*sd).N = n;", 1),
            // 材质输入值（legacy_shader_inputs）
            ("inp.ior = max(m.layer.y, 1e-5);", 1),
            ("inp.specular_ior_level = max(m.specular_ior_level, 0.0);", 1),
            ("inp.alpha = clamp(m.base_color.a, 0.0, 1.0);", 1),
            ("inp.diffuse_roughness = clamp(m.diffuse_roughness, 0.0, 1.0);", 1),
            // 闭包（shader_setup_closures）
            ("c.sample_weight = 1.0;", 1),
            ("c.fresnel_type = FRESNEL_F82_TINT;", 1),
            // 光线（main）
            ("ray.self_object = OBJECT_NONE;", 2),
            ("ray.self_prim = OBJECT_NONE;", 2),
            ("ray.self_inst = NO_INST;", 2),
            ("ray.self_object = select(OBJECT_NONE, sd.object, on_tri);", 1),
            ("ray.self_prim = select(OBJECT_NONE, sd.prim, on_tri);", 1),
            ("ray.self_inst = select(NO_INST, sd.inst, on_tri);", 1),
            ("trace_self = vec2<u32>(ray.self_prim, ray.self_inst);", 1),
        ] {
            assert_eq!(template.matches(write).count(), count, "这处写入该有 {count} 处：{write}");
        }
    }

    /// A kernel with units has the loop guard natively with nothing set, at the browser's limit; THREERT_LOOP_GUARD=0
    /// takes it out, a limit set is the limit, a page's limit comes first. A kernel without units has it only where
    /// one is set, or in a browser.
    #[test]
    fn a_kernel_with_units_has_the_loop_guard() {
        assert_eq!(guard_limit(0, None, true, false), Some(65536));
        assert_eq!(guard_limit(0, None, false, false), None);
        assert_eq!(guard_limit(0, Some(0), true, false), None);
        assert_eq!(guard_limit(0, Some(0), true, true), None);
        assert_eq!(guard_limit(0, Some(16), true, false), Some(16));
        assert_eq!(guard_limit(0, Some(16), false, false), Some(16));
        assert_eq!(guard_limit(0, None, false, true), Some(65536));
        assert_eq!(guard_limit(8192, Some(0), false, false), Some(8192));
        if std::env::var("THREERT_LOOP_GUARD").is_ok() {
            return;
        }
        assert!(guard_room(false) && !guard_room(true));
    }

    /// With nothing set, every platform but Android opens the device as it was before the options existed: no
    /// uniform tables, no pipeline cache, the kernel's source the files (`every_kernel_variant_is_valid` prints the
    /// default variants' hashes). Android's defaults are the uniform tables and the switches its GPUs needed; the environment overrides
    /// either way, and the merged layout never has the uniform tables.
    #[test]
    fn the_options_default_to_the_device_as_written() {
        let vars = |set: &'static [(&'static str, &'static str)]| move |name: &str| set.iter().find(|(n, _)| *n == name).map(|(_, v)| v.to_string());
        let desktop = GpuOptions::from_vars(&vars(&[]), false);
        assert_eq!(desktop, GpuOptions::default());
        assert_eq!(desktop.kernel, KernelSwitches { strict: false, cutout_lite: 0, last_direct: false, last_sun: false, light_pick: false });
        assert!(!desktop.uniform_tables_on(false, false) && desktop.table_views_on(false, false));
        // （北冥：`compact_attrs` 跟着场景的特性走：没有贴图、材质函数、不透明粒子的场景开着）
        for hwrt in [false, true] {
            assert!(KernelVariant::new(hwrt, desktop.kernel, 0).flags().iter().all(|&(name, on)| on == ((name == "hwrt" && hwrt) || name == "compact_attrs")));
            assert!(KernelVariant::new(hwrt, desktop.kernel, F_TEX).flags().iter().all(|&(name, on)| on == (name == "hwrt" && hwrt)));
        }
        let android = GpuOptions::from_vars(&vars(&[]), true);
        assert_eq!(android.kernel, KernelSwitches { strict: true, cutout_lite: 1, last_direct: true, last_sun: false, light_pick: false });
        // `sun`: the directional lights alone at the last vertex, in place of all of them, on either platform.
        let sun = GpuOptions::from_vars(&vars(&[("THREERT_LAST_DIRECT", "sun")]), true);
        assert_eq!((sun.kernel.last_direct, sun.kernel.last_sun), (false, true));
        assert_eq!((android.uniform_tables, android.table_views, android.pipeline_cache.clone()), (None, None, None));
        // Android reads the tables whole (no views, so no uniform copies of four of them); with the views asked for,
        // the uniform copies as before.
        assert!(!android.table_views_on(false, true) && !android.uniform_tables_on(false, true) && !android.uniform_tables_on(true, true));
        let views = GpuOptions::from_vars(&vars(&[("THREERT_TABLE_VIEWS", "1")]), true);
        assert!(views.table_views_on(false, true) && views.uniform_tables_on(false, true) && !views.table_views_on(true, true));
        // Set: what is asked, on either platform.
        let off = GpuOptions::from_vars(&vars(&[("THREERT_UNIFORM_TABLES", "0"), ("THREERT_KERNEL_STRICT", "0"), ("THREERT_CUTOUT_LITE", "0"), ("THREERT_LAST_DIRECT", "0")]), true);
        assert_eq!((off.kernel, off.uniform_tables_on(false, true)), (KernelSwitches::default(), false));
        let on = GpuOptions::from_vars(&vars(&[("THREERT_UNIFORM_TABLES", "1"), ("THREERT_CUTOUT_LITE", "2"), ("THREERT_LIGHT_PICK", "1"), ("THREERT_PIPELINE_CACHE", "/data/cache/pipelines")]), false);
        assert!(on.uniform_tables_on(false, false) && !on.uniform_tables_on(true, false));
        // Elsewhere the views unless asked otherwise; without them no uniform tables, whatever is asked.
        assert!(on.table_views_on(false, false) && !on.table_views_on(true, false));
        let whole = GpuOptions::from_vars(&vars(&[("THREERT_TABLE_VIEWS", "0"), ("THREERT_UNIFORM_TABLES", "1")]), false);
        assert!(!whole.table_views_on(false, false) && !whole.uniform_tables_on(false, false));
        assert_eq!(on.kernel, KernelSwitches { strict: false, cutout_lite: 2, last_direct: false, last_sun: false, light_pick: true });
        assert_eq!(on.pipeline_cache.as_deref(), Some(std::path::Path::new("/data/cache/pipelines")));
        assert_eq!(GpuOptions::from_vars(&vars(&[("THREERT_PIPELINE_CACHE", "")]), true).pipeline_cache, None);
        // The light tiles: everywhere but Android unless asked.
        assert_eq!([light_tiles_of(None, false), light_tiles_of(None, true), light_tiles_of(Some("1"), true), light_tiles_of(Some("0"), false)], [true, false, true, false]);
        // (And the environment map's light sampling, which is the scene's preparation's: lib.rs `env_nee_on`.)
        assert_eq!([crate::env_nee_of(None, false), crate::env_nee_of(None, true), crate::env_nee_of(Some("1"), true), crate::env_nee_of(Some("0"), false)], [true, false, true, false]);
    }

    /// Each switch changes what it says, under both traversals (that every combination is valid WGSL:
    /// `every_kernel_variant_is_valid`). Strict guards every ray query the hardware kernel makes; software traversal
    /// has none (北冥：`env_pdf` 的下标不再归 strict 管); the cutout switches are hardware traversal's.
    #[test]
    fn the_kernel_switches_change_what_they_say() {
        let t = kernel_template();
        let v = |hwrt: bool, k: KernelSwitches| kernel_wgsl(&t, &KernelVariant::new(hwrt, k, 0));
        for hwrt in [false, true] {
            let plain = v(hwrt, KernelSwitches::default());
            let strict = v(hwrt, KernelSwitches { strict: true, ..Default::default() });
            let queries = strict.matches("rayQueryInitialize(").count();
            assert_eq!(queries, if hwrt { 1 } else { 0 });
            assert_eq!(strict.matches("ray_bad(o, d, tmax").count(), queries, "every ray query is guarded");
            assert_eq!(strict.matches("fn ray_bad(").count(), hwrt as usize);
            // （北冥：`env_pdf` 的下标两份都不往前越界读，见 `the_kernel_guards_what_no_valid_scene_reaches`。）
            assert!(!strict.contains("env_cdf_at(y - 1u)") && !strict.contains("env_cdf_at(base + x - 1u)"));
            let lit = v(hwrt, KernelSwitches { strict: true, cutout_lite: 2, last_direct: true, last_sun: false, light_pick: true });
            assert_eq!(lit.matches("film_add_light(dz, depth, LIGHTGROUP_NONE);").count(), 1);
            assert!(!lit.contains("fn sun_light("), "last_direct takes the directional lights already");
            let sun = v(hwrt, KernelSwitches { last_sun: true, ..Default::default() });
            assert_eq!((sun.matches("film_add_light(dz, depth, LIGHTGROUP_NONE);").count(), sun.matches("fn sun_light(").count(), sun.matches("state.throughput * sun_light(sd)").count()), (1, 1, 1));
            assert!(!plain.contains("fn sun_light(") && !plain.contains("sun_light(sd)"));
            assert_eq!(lit.matches("env_on = take_env && has_env && !state.legacy.lights_only;").count(), 1);
            assert_eq!(lit.contains("let steps = 4u;"), hwrt);
            assert_eq!(v(hwrt, KernelSwitches { cutout_lite: 2, ..Default::default() }) == plain, !hwrt);
        }
    }

    /// 北冥：内核对坏输入的几处守卫都在源码里，两种求交、默认开关（不带 strict、不做越界检查，桌面上跑的就是这一份）都查。
    /// 这些分支只在下标越界、除以零、区间反了、数不是有限的时候才走，合法场景的画面逐位不变（回归基线守着），渲图量不出
    /// 它们在不在，所以照源码原文查；每一条的错法写在那一处的注释里。
    #[test]
    fn the_kernel_guards_what_no_valid_scene_reaches() {
        let t = kernel_template();
        // 查表的下标两头都夹（非数值转成整数是多少各家显卡不一样，可以是负的）：五个查表函数加像素滤波表
        assert!(!t.contains("min(i32("), "查表的下标只夹了上头");
        assert_eq!(t.matches("= clamp(i32(").count(), 6);
        // 带材质节点图的内核（拼进节点的数学与每张图的函数）：同样的守卫一条不少；节点代码里浮点转整数的两处（色带的格、
        // 噪声的倍频数）同样两头夹，节点代码里没有别的按下标读的表
        use crate::nodegraph::{compile, kernel_code, Graph};
        let ramp = serde_json::json!({
            "nodes": [
                { "id": "co", "type": "texture_coordinate", "inputs": {} },
                { "id": "len", "type": "vector_math", "operation": "length", "inputs": { "a": { "node": "co", "output": "object" }, "b": [0.0, 0.0, 0.0] } },
                { "id": "c", "type": "rgb_ramp", "interpolation": "linear", "colorMode": "rgb",
                  "elements": [{ "position": 0.0, "color": [0.0, 0.0, 0.0] }, { "position": 1.0, "color": [1.0, 1.0, 1.0] }], "inputs": { "fac": { "node": "len", "output": "value" } } }
            ],
            "outputs": { "baseColor": { "node": "c", "output": "color" } }
        });
        let body = |g: &serde_json::Value| compile(&Graph::parse(g, "g").unwrap(), "m", "g").unwrap();
        let (functions, dispatch) = kernel_code(&[(0, body(&crate::nodegraph::tests::grainy())), (1, body(&ramp)), (2, body(&crate::nodegraph::tests::layered()))]);
        let k = Kernel { graph_functions: format!("{SVM}\n{functions}"), graph_dispatch: dispatch, ..Default::default() };
        let graphed = kernel_source(&t, &k).unwrap();
        assert!(!graphed.contains("min(i32("));
        assert_eq!(graphed.matches("= clamp(i32(").count(), 6 + 3);
        assert!(graphed.contains("let n = clamp(i32(min(max(detail, 0.0), f32(max_octaves))), 0, max_octaves);") && graphed.contains("let i = clamp(i32(f), 0, RAMP_TABLE_SIZE - 1);"));
        assert!(graphed.contains("let n = clamp(i32(ceil(detail)), 0, 15);"), "Voronoi 的倍频数同样两头夹");
        for (t, hwrt) in [(&t, false), (&t, true), (&graphed, false), (&graphed, true)] {
            let k = kernel_wgsl(t, &KernelVariant::new(hwrt, KernelSwitches::default(), 0));
            // 环境贴图的行、列累积表：第 0 行、第 0 列不往前读一格（无符号下标减 1 会绕成 0xffffffff）
            assert!(!k.contains("env_cdf_at(y - 1u)") && !k.contains("env_cdf_at(base + x - 1u)"));
            assert!(k.contains("env_cdf_at(max(y, 1u) - 1u)") && k.contains("env_cdf_at(base + max(x, 1u) - 1u)"));
            // 轮盘赌（表面、介质两处）：存活概率是 0 就结束这条路径，不拿通量除以它
            assert_eq!(k.matches("if (state.continuation_probability <= 0.0 || path_rng_1D(PRNG_TERMINATE) > state.continuation_probability) {").count(), 2);
            assert!(!k.contains("if (path_rng_1D(PRNG_TERMINATE) > state.continuation_probability) {"));
            // 退化三角形的几何法线（两条边叉乘是 0，归一化出非数值）：着色点、材质求值两处都退到朝向射线来的方向
            assert_eq!(k.matches("if (non_finite(ng) || dot(ng, ng) < 0.5) {").count(), 2);
            if !hwrt {
                continue;
            }
            // 硬件求交。镂空面片步进到射线终点之外：照没打到算，不把负的最大距离交给查询
            assert!(k.contains("if (t0 > tmax_in) {"));
            // 跳过自己的图元与局部多命中：统一通过 next_f32_pos 归一化 ±0/负数、夹到最小规格化正数（0x00800000 = 8388608u）
            // 到 +Inf（0x7f800000 = 2139095040u），查询入口无条件检查有效区间 t0 >= 0 && t0 <= tmax_in；
            // 仅在 ts == 0 且 o + d * lo == o（起点零移动）时走不透明快路径，其余一律退回原射线候选过滤/枚举查询
            assert!(!k.contains("bitcast<f32>(bitcast<u32>(ts) + 1u)") && !k.contains("bitcast<f32>(bitcast<u32>(h.t) + 1u)"));
            assert!(k.contains("let x = select(t, 0.0, t <= 0.0);"));
            assert!(k.contains("return bitcast<f32>(max(min(bitcast<u32>(x) + 1u, 2139095040u), 8388608u));"));
            assert!(k.contains("let lo = next_f32_pos(0.0);"));
            assert!(k.contains("if (!(t0 >= 0.0 && t0 <= tmax_in)) {"));
            assert!(k.contains("if (lo <= tmax_in && all(o + d * lo == o)) {"));
            assert!(k.contains("TRACE_QUERY_SKIP_SELF") && k.contains("TRACE_QUERY_LOCAL"));
            // 过程几何的候选按这次查询自己的起始距离 t0 收：起始距离之前的不生成命中，也不覆写已经记下的那一个
            assert!(k.contains("c.world_to_object * vec4<f32>(d, 0.0), t0, tmax);") && !k.contains("c.world_to_object * vec4<f32>(d, 0.0), 0.0, tmax);"));
        }
    }

    /// 北冥：预期失败，还没修。一次不是有限数的贡献应当在 `film_add_light` 的入口丢掉，颜色与灯组都不收：现在只有灯组不收，
    /// 颜色等样本结束时整个样本清零，这个样本先前已经进了灯组的贡献却留着，颜色与各灯组之和就对不上。在入口加一句
    /// `if (non_finite(L)) { return; }` 试过：语义对，但苹果显卡上编出来的浮点次序变了，回归基线里 6 个上游场景（cache/corner、
    /// cache/slit、material/glass-transmission-map、material/glass-transmission-map-off、volume/lamp-inside、voxel/fire-light）
    /// 两种求交的原始输出各有 1 到 488 个像素（每张 14400 个）差一个末位，相对差不超过 2.4e-7，有亮有暗。所以要和下一次重记
    /// 基线一起做，做了之后去掉 should_panic。
    #[test]
    #[should_panic(expected = "film_add_light 还没在入口丢掉非有限的贡献")]
    fn a_non_finite_contribution_is_dropped_before_the_colour() {
        let k = kernel_wgsl(&kernel_template(), &KernelVariant::new(false, KernelSwitches::default(), 0));
        assert!(k.contains("fn film_add_light(L: vec3<f32>, bounce: u32, lightgroup: u32) {\n    if (non_finite(L)) {\n        return;\n"), "film_add_light 还没在入口丢掉非有限的贡献");
    }

    /// The uniform tables' buffers: each array fits a uniform binding of 64 KiB, the media's holds every medium a
    /// scene may have, and the four are at their own bindings, before the acceleration structure's. A copy takes what
    /// the table's section and its uniform buffer both hold, in whole words; a scene with more entries than an array
    /// is said, by name.
    #[test]
    fn the_uniform_tables_fit_their_bindings() {
        use crate::merged::UNIFORM_TABLES;
        for t in &UNIFORM_TABLES {
            assert!(kernel_template().contains(&format!("@group(0) @binding({}) var<uniform> {}: array<", t.binding, t.name)), "{}", t.name);
            let bytes = t.stride * t.len as u64;
            assert!(bytes <= 65536 && bytes % 16 == 0 && t.binding < ACC_BINDING, "{}: {bytes} bytes", t.name);
        }
        assert_eq!(UNIFORM_TABLES.each_ref().map(|t| t.table), [Table::TexInfo, Table::Objects, Table::Instances, Table::Media]);
        assert_eq!(UNIFORM_TABLES[3].len as usize, crate::scene::MAX_MEDIA);
        assert_eq!(UNIFORM_TABLES[2].len as u64, 65536 / UNIFORM_TABLES[2].stride);
        assert_eq!([UNIFORM_TABLES[2].stride as usize, UNIFORM_TABLES[3].stride as usize], [std::mem::size_of::<crate::scene::GpuInstance>(), std::mem::size_of::<crate::scene::MediumGpu>()]);
        assert!(kernel_template().contains(&format!("@group(0) @binding({ACC_BINDING}) var acc: acceleration_structure;")));
        // A table shorter than its array, one with the edits' room past it, one whose size is not the array's multiple.
        assert_eq!([uniform_copy_bytes(512, 65536), uniform_copy_bytes(1 << 20, 65536), uniform_copy_bytes(65600, 65440), uniform_copy_bytes(0, 7168), uniform_copy_bytes(7, 64)], [512, 65536, 65440, 0, 4]);
        assert!(uniform_overflow([4096, 4096, 409, 32]).is_empty());
        let notes = uniform_overflow([4096, 4099, 1024, 32]);
        assert_eq!(notes.len(), 2);
        assert!(notes[0].contains("4099 entries of `objects`") && notes[0].contains("holds 4096") && notes[1].contains("1024 entries of `instances`"), "{notes:?}");
    }

    /// The order of a layout's entries and of a bind group's is not the device's to see: wgpu puts both in binding
    /// order before its backend gets them (wgpu-core 30: `bgl::EntryMap::from_entries` sorts a layout's, and
    /// `create_bind_group` its entries), and takes two layouts of the same entries as one. So the kernel's layout,
    /// whose acceleration structure (binding 13) is pushed last, needs no sorting here for a driver that minds the
    /// order. Held on this machine's GPU: a bind group made of one order runs with a pipeline laid out in another,
    /// without a validation error, and each binding reads its own buffer. (Skipped without a GPU.)
    #[test]
    fn wgpu_takes_bind_group_entries_in_any_order() {
        let g = match Gpu::new_with(GpuOptions::default()) {
            Ok(g) => g,
            Err(e) => return eprintln!("skipped: {e}"),
        };
        let d = &g.device;
        let entry = |binding: u32, ty: wgpu::BufferBindingType| wgpu::BindGroupLayoutEntry { binding, visibility: wgpu::ShaderStages::COMPUTE, ty: wgpu::BindingType::Buffer { ty, has_dynamic_offset: false, min_binding_size: None }, count: None };
        let (uni, read, write) = (entry(0, wgpu::BufferBindingType::Uniform), entry(5, wgpu::BufferBindingType::Storage { read_only: true }), entry(9, wgpu::BufferBindingType::Storage { read_only: false }));
        let scope = d.push_error_scope(wgpu::ErrorFilter::Validation);
        let ordered = d.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor { label: None, entries: &[uni, read, write] });
        let shuffled = d.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor { label: None, entries: &[write, uni, read] });
        let module = d.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: None,
            source: wgpu::ShaderSource::Wgsl("@group(0) @binding(0) var<uniform> a: vec4<u32>;\n@group(0) @binding(5) var<storage, read> b: array<u32>;\n@group(0) @binding(9) var<storage, read_write> c: array<u32>;\n@compute @workgroup_size(1) fn main() { c[0] = a.x; c[1] = b[0]; }\n".into()),
        });
        let layout = d.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor { label: None, bind_group_layouts: &[Some(&ordered)], immediate_size: 0 });
        let pipeline = d.create_compute_pipeline(&wgpu::ComputePipelineDescriptor { label: None, layout: Some(&layout), module: &module, entry_point: Some("main"), compilation_options: Default::default(), cache: None });
        let buf = |words: [u32; 4], usage| d.create_buffer_init(&wgpu::util::BufferInitDescriptor { label: None, contents: bytemuck::cast_slice(&words), usage });
        let (a, b, c) = (buf([11, 0, 0, 0], wgpu::BufferUsages::UNIFORM), buf([22, 0, 0, 0], wgpu::BufferUsages::STORAGE), buf([0; 4], wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_SRC));
        fn e(binding: u32, b: &wgpu::Buffer) -> wgpu::BindGroupEntry<'_> {
            wgpu::BindGroupEntry { binding, resource: b.as_entire_binding() }
        }
        let bg = d.create_bind_group(&wgpu::BindGroupDescriptor { label: None, layout: &shuffled, entries: &[e(9, &c), e(5, &b), e(0, &a)] });
        let out = d.create_buffer(&wgpu::BufferDescriptor { label: None, size: 16, usage: wgpu::BufferUsages::MAP_READ | wgpu::BufferUsages::COPY_DST, mapped_at_creation: false });
        let mut enc = d.create_command_encoder(&Default::default());
        {
            let mut pass = enc.begin_compute_pass(&Default::default());
            pass.set_pipeline(&pipeline);
            pass.set_bind_group(0, &bg, &[]);
            pass.dispatch_workgroups(1, 1, 1);
        }
        enc.copy_buffer_to_buffer(&c, 0, &out, 0, 16);
        g.queue.submit([enc.finish()]);
        assert!(pollster::block_on(scope.pop()).is_none(), "a layout's entries in another order are another layout to wgpu");
        out.slice(..).map_async(wgpu::MapMode::Read, |_| {});
        d.poll(wgpu::PollType::wait_indefinitely()).unwrap();
        let words: Vec<u32> = bytemuck::cast_slice(&out.slice(..).get_mapped_range().unwrap()).to_vec();
        assert_eq!(words[..2], [11, 22]);
    }

    /// A scene's features are `FEAT` bits, not source: the kernel's text is the same for each, and
    /// what they switch is fixed when a pipeline sets `FEAT` (naga's override processing; `OBJECT_STRIDE` from F_TINT).
    #[test]
    fn scene_features_are_feat_bits() {
        let t = kernel_template();
        let v = |f: u32| kernel_wgsl(&t, &KernelVariant::new(false, KernelSwitches::default(), f));
        let base = v(0);
        for f in [F_TINT, F_UNLIT, F_BACKGROUND, F_VCOLOR, F_GRID] {
            assert_eq!(v(f), base, "{f:#x}");
        }
        let m = naga::front::wgsl::parse_str(&base).unwrap();
        let info = naga::valid::Validator::new(naga::valid::ValidationFlags::all(), naga::valid::Capabilities::all()).validate(&m).unwrap();
        for (feat, stride) in [(0, 3.0), (F_TINT, 4.0)] {
            let c = naga::back::PipelineConstants::from([("FEAT".to_string(), feat as f64)]);
            let (m, _) = naga::back::pipeline_constants::process_overrides(&m, &info, None, &c).unwrap();
            let (_, k) = m.constants.iter().find(|(_, k)| k.name.as_deref() == Some("OBJECT_STRIDE")).expect("OBJECT_STRIDE");
            assert_eq!(m.global_expressions[k.init], naga::Expression::Literal(naga::Literal::U32(stride as u32)));
        }
    }

    /// Structural features other than F_INST (opaque particles, media) do not make a scene count as instanced: a group
    /// starting between 2^23 and 2^24 stays within the non-instanced custom-data limit (no F_HUGE).
    #[test]
    fn structural_features_are_not_instancing() {
        const M: usize = 1 << 23;
        let groups = [M + 5, 3, 0, 0, 0, 0, 0, 0];
        assert_eq!(features_of(&[], 0, false, false, groups, F_PEMIT) & F_HUGE, 0);
        assert_eq!(features_of(&[], 0, false, false, groups, F_MEDIA) & F_HUGE, 0);
        assert_ne!(features_of(&[], 0, false, false, groups, F_INST) & F_HUGE, 0);
    }

    #[test]
    fn huge_when_a_group_starts_past_24_bits() {
        const M: usize = 1 << 24;
        // One group of any size: its first triangle is 0.
        assert!(!huge([M * 3, 0, 0, 0, 0, 0, 0, 0], false));
        // The second group starts at 2^24 - 1: still fits.
        assert!(!huge([M - 1, 5, 0, 0, 0, 0, 0, 0], false));
        // ... at 2^24: does not.
        assert!(huge([M, 5, 0, 0, 0, 0, 0, 0], false));
        // Empty groups past 2^24 have no instance.
        assert!(!huge([M + 7, 0, 0, 0, 0, 0, 0, 0], false));
        // The 3 x 3 Kabukicho district (37.75 M triangles, opaque shadow casters first).
        assert!(huge([36_000_000, 900_000, 500_000, 352_799, 0, 0, 0, 0], false));
        // With model instances, group custom data must stay below the instance bit (2^23).
        assert!(!huge([M - 1, 5, 0, 0, 0, 0, 0, 0], false));
        assert!(huge([M / 2, 5, 0, 0, 0, 0, 0, 0], true));
        assert!(!huge([M / 2 - 1, 5, 0, 0, 0, 0, 0, 0], true));
    }

    /// 北冥：`info --limits` 的上限全文。Debug 文本里的每一项都取到、都是整数，键数等于逗号分开的项数；
    /// 有显卡时：设备的上限不比适配器的好，抬到适配器上限的那几项相等，请求的特性都在适配器的特性里。没有显卡就跳过后一半。
    #[test]
    fn limits_json_takes_every_limit() {
        let d = wgpu::Limits::default();
        let m = super::limits_json(&d);
        assert_eq!(m.len(), format!("{d:?}").matches(':').count());
        assert!(m.values().all(|v| v.is_u64()), "{m:?}");
        assert_eq!(m["max_texture_dimension_2d"], d.max_texture_dimension_2d as u64);
        assert_eq!(m["max_buffer_size"], d.max_buffer_size);
        let g = match super::Gpu::new_with(super::GpuOptions::default()) {
            Ok(g) => g,
            Err(e) => return eprintln!("skipped: {e}"),
        };
        let r = g.limits_report();
        let (al, dl) = (&r["adapterLimits"], &r["deviceLimits"]);
        assert_eq!(dl.as_object().unwrap().len(), m.len());
        assert!(g.device.limits().check_limits(&g.adapter.limits()));
        for k in ["max_storage_buffer_binding_size", "max_buffer_size", "max_texture_dimension_2d", "max_tlas_instance_count"] {
            assert_eq!(dl[k], al[k], "{k}");
        }
        let have: Vec<&str> = r["adapterFeatures"].as_array().unwrap().iter().map(|v| v.as_str().unwrap()).collect();
        assert!(r["deviceFeatures"].as_array().unwrap().iter().all(|f| have.contains(&f.as_str().unwrap())));
        assert_eq!(r["hwrt"], g.hwrt);
    }

    /// 北冥：直接在目标显卡上跑核心着色器里的无偏反三角与面光立体角函数（`util.wgsl` 的 `atan2_pos`、`safe_asinf`，
    /// `area_light.wgsl` 的 `rect_solid_angle_pdf_S`、`sun_light_eval_from_intersection`）：
    /// 1) `atan2_pos` 的坐标轴、零点、`tan(π/8)` 分段两侧、极端比例（如 `2^-4 / 2^126` 不溢出），以及 `[1e-4, 100]`
    ///    上的分段 ULP 误差、符号均值偏差与实测 GPU 耗时；
    /// 2) `rect_solid_angle_pdf_S` 在常规尺度、超大尺度 `2^44` 与极小尺度 `2^-44` 下的尺度不变性与防溢出；
    /// 3) 平行光盘半角还原 `2 * safe_asinf(sqrt(0.5 * one_minus_cosangle))` 与 `sun_light_eval_from_intersection` 盘内外边界。
    /// 没有显卡时跳过。
    #[test]
    fn integrator_math_boundaries_and_accuracy_on_gpu() {
        let g = match super::Gpu::new_with(super::GpuOptions::default()) {
            Ok(g) => g,
            Err(e) => return eprintln!("skipped: {e}"),
        };
        let d = &g.device;
        let info = g.adapter.get_info();
        let prelude = "fn lookup_table_fetch(i: i32) -> f32 { return 0.0; }\nfn table_ggx_gen_schlick_ior_s() -> i32 { return 0; }\nfn table_ggx_gen_schlick_s() -> i32 { return 0; }\nfn table_ggx_glass_E() -> i32 { return 0; }\nfn table_ggx_glass_Eavg() -> i32 { return 0; }\nfn table_ggx_glass_inv_E() -> i32 { return 0; }\nfn table_ggx_glass_inv_Eavg() -> i32 { return 0; }\n";
        let shared = format!(
            "{prelude}\n{}\n{}\n{}\n{}\n",
            include_str!("../../shaders/microfacet.wgsl"),
            include_str!("../../shaders/util.wgsl"),
            include_str!("../../shaders/area_light.wgsl"),
            include_str!("../../shaders/ggx_tables.wgsl"),
        );

        let run_compute = |entry_wgsl: &str, input: &[f32], out_len: usize| -> (Vec<f32>, f64) {
            let src = format!("{shared}\n{entry_wgsl}");
            let scope = d.push_error_scope(wgpu::ErrorFilter::Validation);
            let module = d.create_shader_module(wgpu::ShaderModuleDescriptor {
                label: Some("integrator-math-test"),
                source: wgpu::ShaderSource::Wgsl(src.into()),
            });
            let pipeline = d.create_compute_pipeline(&wgpu::ComputePipelineDescriptor {
                label: Some("integrator-math-pipe"),
                layout: None,
                module: &module,
                entry_point: Some("main"),
                compilation_options: Default::default(),
                cache: None,
            });
            let in_buf = d.create_buffer_init(&wgpu::util::BufferInitDescriptor {
                label: None,
                contents: bytemuck::cast_slice(input),
                usage: wgpu::BufferUsages::STORAGE,
            });
            let out_bytes = (out_len * 4) as u64;
            let out_buf = d.create_buffer(&wgpu::BufferDescriptor {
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
            let bg = d.create_bind_group(&wgpu::BindGroupDescriptor {
                label: None,
                layout: &pipeline.get_bind_group_layout(0),
                entries: &[
                    wgpu::BindGroupEntry { binding: 0, resource: in_buf.as_entire_binding() },
                    wgpu::BindGroupEntry { binding: 1, resource: out_buf.as_entire_binding() },
                ],
            });
            let groups = ((out_len as u32) + 63) / 64;
            let t0 = std::time::Instant::now();
            let mut enc = d.create_command_encoder(&Default::default());
            {
                let mut pass = enc.begin_compute_pass(&Default::default());
                pass.set_pipeline(&pipeline);
                pass.set_bind_group(0, &bg, &[]);
                pass.dispatch_workgroups(groups, 1, 1);
            }
            enc.copy_buffer_to_buffer(&out_buf, 0, &read_buf, 0, out_bytes);
            g.queue.submit([enc.finish()]);
            assert!(pollster::block_on(scope.pop()).is_none(), "validation error in integrator math compute test");
            read_buf.slice(..).map_async(wgpu::MapMode::Read, |_| {});
            d.poll(wgpu::PollType::wait_indefinitely()).unwrap();
            let elapsed_ms = t0.elapsed().as_secs_f64() * 1e3;
            let out: Vec<f32> = bytemuck::cast_slice(&read_buf.slice(..).get_mapped_range().unwrap()).to_vec();
            (out, elapsed_ms)
        };

        // 1) atan2_pos: axes, tan(pi/8) transition sides, extreme ratios, and [1e-4, 100] accuracy/bias/timing
        let mut atan_cases: Vec<(f32, f32, bool)> = vec![
            (0.0, 0.0, false),
            (0.0, 1.0, false),
            (-0.0, 1.0, false),
            (1.0, 0.0, false),
            (1.0, -0.0, false),
            (1.0, 1.0, false),
            (0.41421354, 1.0, true), // just below tan(pi/8), swap=false
            (0.41421356, 1.0, true), // at tan(pi/8), swap=false
            (0.41421360, 1.0, true), // just above tan(pi/8), swap=false
            (1.0, 0.41421354, true), // just below tan(pi/8), swap=true
            (1.0, 0.41421356, true), // at tan(pi/8), swap=true
            (1.0, 0.41421360, true), // just above tan(pi/8), swap=true
            (2.0_f32.powi(-4), 2.0_f32.powi(126), false),
            (2.0_f32.powi(126), 2.0_f32.powi(-4), false),
            (2.0_f32.powi(126), 2.0_f32.powi(126), false),
            (2.0_f32.powi(-120), 2.0_f32.powi(-120), false),
            (2.0_f32.powi(-4), 2.0_f32.powi(120), false), // normal extreme ratio 2^-124 (not subnormal: must not flush to 0)
        ];
        let n_fixed = atan_cases.len();
        let n_sweep = 65536usize;
        for i in 0..n_sweep {
            let frac = i as f64 / (n_sweep - 1) as f64;
            let r = 10.0_f64.powf(-4.0 + 6.0 * frac) as f32; // [1e-4, 100]
            atan_cases.push((r, 1.0, true));
        }
        let atan_in: Vec<f32> = atan_cases.iter().flat_map(|&(y, x, _)| [y, x]).collect();
        let (atan_out, atan_ms) = run_compute(
            "@group(0) @binding(0) var<storage, read> inp: array<f32>;\n\
             @group(0) @binding(1) var<storage, read_write> outp: array<f32>;\n\
             @compute @workgroup_size(64) fn main(@builtin(global_invocation_id) gid: vec3u) {\n\
               let i = gid.x;\n\
               if (i >= arrayLength(&outp)) { return; }\n\
               outp[i] = atan2_pos(inp[i * 2u], inp[i * 2u + 1u]);\n\
             }\n",
            &atan_in,
            atan_cases.len(),
        );
        let ulp_diff = |got: f32, want: f64| -> f64 {
            let w32 = want as f32;
            let step = (f32::from_bits(w32.to_bits() + 1) - w32) as f64;
            if step == 0.0 { 0.0 } else { (got as f64 - want) / step }
        };
        assert_eq!(atan_out[0], 0.0, "atan2_pos(0, 0)");
        assert_eq!(atan_out[1], 0.0, "atan2_pos(0, 1)");
        assert_eq!(atan_out[2], 0.0, "atan2_pos(-0, 1)");
        assert!((atan_out[3] - std::f32::consts::FRAC_PI_2).abs() <= 1e-7, "atan2_pos(1, 0)={}", atan_out[3]);
        assert!((atan_out[4] - std::f32::consts::FRAC_PI_2).abs() <= 1e-7, "atan2_pos(1, -0)={}", atan_out[4]);
        assert!((atan_out[5] - std::f32::consts::FRAC_PI_4).abs() <= 1e-7, "atan2_pos(1, 1)={}", atan_out[5]);
        // tan(pi/8) transition: monotonic & within 2 ULP on both swap=false and swap=true
        assert!(atan_out[6] <= atan_out[7] && atan_out[7] <= atan_out[8], "non-monotone around tan(pi/8) swap=false: {:?}", &atan_out[6..9]);
        assert!(atan_out[9] >= atan_out[10] && atan_out[10] >= atan_out[11], "non-monotone around tan(pi/8) swap=true: {:?}", &atan_out[9..12]);
        for i in 6..12 {
            let (y, x, _) = atan_cases[i];
            let err = ulp_diff(atan_out[i], (y as f64).atan2(x as f64)).abs();
            assert!(err <= 2.0, "tan(pi/8) case {i} ({y}, {x}): got={}, err={err:.3} ULP", atan_out[i]);
        }
        // Extreme ratios: finite, no overflow in unselected branch (plus normal extreme ratio 2^-124 verifying non-zero relative accuracy)
        assert!(atan_out[12].is_finite() && atan_out[12] >= 0.0 && atan_out[12] <= 2.0_f32.powi(-128), "extreme (2^-4, 2^126)={}", atan_out[12]);
        assert!(atan_out[13].is_finite() && (atan_out[13] - std::f32::consts::FRAC_PI_2).abs() <= 1e-6, "extreme (2^126, 2^-4)={}", atan_out[13]);
        assert!(atan_out[14].is_finite() && (atan_out[14] - std::f32::consts::FRAC_PI_4).abs() <= 1e-6, "extreme (2^126, 2^126)={}", atan_out[14]);
        assert!(atan_out[15].is_finite() && (atan_out[15] - std::f32::consts::FRAC_PI_4).abs() <= 1e-6, "extreme (2^-120, 2^-120)={}", atan_out[15]);
        let want16 = 2.0_f64.powi(-124);
        assert!(atan_out[16].is_finite() && ((atan_out[16] as f64) - want16).abs() / want16 <= 1e-5, "extreme normal (2^-4, 2^120)={}", atan_out[16]);
        // Accuracy sweep across [1e-4, 100]
        let bands = [(1e-4_f64, 1e-2_f64), (1e-2, 0.5), (0.5, 2.0), (2.0, 100.01)];
        let mut band_sum = [0.0_f64; 4];
        let mut band_cnt = [0usize; 4];
        let mut max_ulp = 0.0_f64;
        for i in n_fixed..atan_cases.len() {
            let (y, x, _) = atan_cases[i];
            let got = atan_out[i];
            assert!(got.is_finite(), "atan2_pos non-finite at ({y}, {x})");
            let u = ulp_diff(got, (y as f64).atan2(x as f64));
            if u.abs() > max_ulp { max_ulp = u.abs(); }
            for (b, &(lo, hi)) in bands.iter().enumerate() {
                if (y as f64) >= lo && (y as f64) < hi {
                    band_sum[b] += u;
                    band_cnt[b] += 1;
                }
            }
        }
        let band_means: Vec<f64> = (0..4).map(|b| band_sum[b] / band_cnt[b] as f64).collect();
        eprintln!(
            "integrator_math [{} / {:?}] atan2_pos({n_sweep} pts): max_ulp={max_ulp:.3}, band_mean_ulp={:?}, gpu_ms={atan_ms:.2}",
            info.name, info.backend, band_means.iter().map(|v| format!("{v:+.4}")).collect::<Vec<_>>()
        );
        assert!(max_ulp <= 2.5, "atan2_pos max_ulp={max_ulp:.3} > 2.5");
        for (b, &m) in band_means.iter().enumerate() {
            assert!(m.abs() <= 0.1, "atan2_pos band {b} mean ULP bias {m:+.4} exceeds 0.1");
        }

        // 2) rect_solid_angle_pdf_S: scale 1, extreme scale 2^44 (overflow guard), tiny scale 2^-44, plus negative controls
        let rect_case = |s: f32, scale: f32| -> [f32; 8] {
            [s, -0.5 * scale, 0.5 * scale, -0.5 * scale, 0.5 * scale, -1.0 * scale, 1.0 * scale, 1.0 * scale]
        };
        let exact_unit_vos = {
            // 1x1 square at z=-1: corners (+-0.5, +-0.5, -1), exact solid angle = 4 * asin(1/6) -> 4 * atan(0.25 / sqrt(1.5))
            4.0_f64 * (0.25_f64 / (1.5_f64).sqrt()).atan()
        };
        let rect_cases: Vec<[f32; 8]> = vec![
            rect_case(0.8, 1.0),                 // standard scale
            rect_case(0.8, 2.0_f32.powi(44)),    // large scale 2^44: previously overflowed n, m1, m2 to +Inf
            rect_case(0.8, 2.0_f32.powi(-44)),   // tiny scale 2^-44: previously underflowed to 0
            rect_case(1e-6, 1.0),                // below RECT_VOS_MIN_S -> returns S unchanged
            [0.8, -4.0, 4.0, -4.0, 4.0, -0.5, 8.0, 8.0], // obtuse corners (dot <= 0) -> returns S unchanged
        ];
        let rect_in: Vec<f32> = rect_cases.iter().flat_map(|c| *c).collect();
        let (rect_out, rect_ms) = run_compute(
            "@group(0) @binding(0) var<storage, read> inp: array<f32>;\n\
             @group(0) @binding(1) var<storage, read_write> outp: array<f32>;\n\
             @compute @workgroup_size(64) fn main(@builtin(global_invocation_id) gid: vec3u) {\n\
               let i = gid.x;\n\
               if (i >= arrayLength(&outp)) { return; }\n\
               let b = i * 8u;\n\
               outp[i] = rect_solid_angle_pdf_S(inp[b], inp[b+1u], inp[b+2u], inp[b+3u], inp[b+4u], inp[b+5u], inp[b+6u], inp[b+7u]);\n\
             }\n",
            &rect_in,
            rect_cases.len(),
        );
        eprintln!("integrator_math [{} / {:?}] rect_solid_angle_pdf_S: got={rect_out:?}, exact={exact_unit_vos:.8}, gpu_ms={rect_ms:.2}", info.name, info.backend);
        for (i, &v) in rect_out.iter().enumerate() {
            assert!(v.is_finite(), "rect_solid_angle_pdf_S[{i}] non-finite: {v}");
        }
        for i in 0..3 {
            let rel = ((rect_out[i] as f64) - exact_unit_vos).abs() / exact_unit_vos;
            assert!(rel <= 1e-5, "rect_solid_angle_pdf_S[{i}]={:.8} vs exact {exact_unit_vos:.8} (rel={rel:.2e})", rect_out[i]);
        }
        assert_eq!(rect_out[0].to_bits(), rect_out[1].to_bits(), "power-of-two scaling should preserve bits at 2^44");
        assert_eq!(rect_out[0].to_bits(), rect_out[2].to_bits(), "power-of-two scaling should preserve bits at 2^-44");
        assert_eq!(rect_out[3], 1e-6_f32, "small S fallback");
        assert_eq!(rect_out[4], 0.8_f32, "obtuse corner fallback");

        // 2b) Full area_light_rect_sample entry: standard & far-field planar fallback at scale 2^44, distance 512x width (previously t^3 & z0*len_u*len_v overflowed to +Inf -> NaN)
        let s44 = 2.0_f32.powi(44);
        let sample_cases: Vec<[f32; 8]> = vec![
            // [len_u, len_v, dist, rand_x, rand_y, sample_coord, 0, 0]
            [1.0, 1.0, 512.0, 0.25, 0.75, 0.0, 0.0, 0.0],          // far-field planar fallback scale 1
            [s44, s44, 512.0 * s44, 0.25, 0.75, 0.0, 0.0, 0.0],    // far-field planar fallback scale 2^44
            [s44, s44, 512.0 * s44, 0.25, 0.75, 1.0, 0.0, 0.0],    // far-field planar fallback scale 2^44 with sample_coord=true
            [1.0, 1.0, 1.0, 0.25, 0.75, 1.0, 0.0, 0.0],            // standard VOS solid angle scale 1
            [s44, s44, s44, 0.25, 0.75, 1.0, 0.0, 0.0],            // standard VOS solid angle scale 2^44
        ];
        let sample_in: Vec<f32> = sample_cases.iter().flat_map(|c| *c).collect();
        let (sample_out, sample_ms) = run_compute(
            "@group(0) @binding(0) var<storage, read> inp: array<f32>;\n\
             @group(0) @binding(1) var<storage, read_write> outp: array<f32>;\n\
             @compute @workgroup_size(64) fn main(@builtin(global_invocation_id) gid: vec3u) {\n\
               let i = gid.x;\n\
               if (i >= arrayLength(&outp) / 4u) { return; }\n\
               let b = i * 8u;\n\
               let lu = inp[b]; let lv = inp[b+1u]; let dist = inp[b+2u];\n\
               let r = area_light_rect_sample(vec3f(0.0), vec3f(0.0, 0.0, -dist), vec3f(1.0, 0.0, 0.0), lu, vec3f(0.0, 1.0, 0.0), lv, vec2f(inp[b+3u], inp[b+4u]), inp[b+5u] > 0.5);\n\
               outp[i * 4u] = r.pdf;\n\
               outp[i * 4u + 1u] = r.P.x;\n\
               outp[i * 4u + 2u] = r.P.y;\n\
               outp[i * 4u + 3u] = r.P.z;\n\
             }\n",
            &sample_in,
            sample_cases.len() * 4,
        );
        eprintln!("integrator_math [{} / {:?}] area_light_rect_sample far/2^44: pdfs={:?}, gpu_ms={sample_ms:.2}", info.name, info.backend, (0..5).map(|i| sample_out[i * 4]).collect::<Vec<_>>());
        for i in 0..5 {
            for k in 0..4 {
                assert!(sample_out[i * 4 + k].is_finite(), "area_light_rect_sample[{i}][{k}] non-finite: {}", sample_out[i * 4 + k]);
            }
        }
        assert!((sample_out[0] - 262144.0).abs() <= 1e-2, "far-field pdf scale 1: {}", sample_out[0]);
        assert_eq!(sample_out[0].to_bits(), sample_out[4].to_bits(), "far-field pdf scale 2^44 should match scale 1 bit-for-bit");
        assert_eq!(sample_out[0].to_bits(), sample_out[8].to_bits(), "far-field pdf scale 2^44 sample_coord=true should match bit-for-bit");
        assert!((sample_out[8 + 3] + 512.0 * s44).abs() <= 1e-6 * 512.0 * s44, "far-field sampled z out of plane: {}", sample_out[8 + 3]);
        assert_eq!(sample_out[12].to_bits(), sample_out[16].to_bits(), "VOS pdf scale 2^44 should match scale 1 bit-for-bit");

        // 3) Sun disk half-angle recovery (2 * safe_asinf(sqrt(0.5 * one_minus_cosangle))) & inside/exact/outside boundary
        let half_degs = [0.05_f64, 0.265, 2.5, 15.0];
        let mut sun_in: Vec<f32> = Vec::new();
        for &deg in &half_degs {
            let half = deg.to_radians();
            let omc = (2.0 * (0.5 * half).sin().powi(2)) as f32;
            let inside = half * (1.0 - 5e-4);
            let outside = half * (1.0 + 5e-4);
            // Pack (omc, inside_theta, exact_theta, outside_theta)
            sun_in.extend_from_slice(&[omc, inside as f32, half as f32, outside as f32]);
        }
        let (sun_out, sun_ms) = run_compute(
            "@group(0) @binding(0) var<storage, read> inp: array<f32>;\n\
             @group(0) @binding(1) var<storage, read_write> outp: array<f32>;\n\
             @compute @workgroup_size(64) fn main(@builtin(global_invocation_id) gid: vec3u) {\n\
               let i = gid.x;\n\
               if (i >= arrayLength(&outp) / 4u) { return; }\n\
               let b = i * 4u;\n\
               let omc = inp[b];\n\
               let angle = 2.0 * safe_asinf(sqrt(0.5 * omc));\n\
               let co = vec3f(0.0, 0.0, -1.0);\n\
               let ti = inp[b + 1u];\n\
               let te = inp[b + 2u];\n\
               let to = inp[b + 3u];\n\
               let pdf0 = M_1_2PI_F / omc;\n\
               let ei = sun_light_eval_from_intersection(co, angle, 1.0, pdf0, vec3f(sin(ti), 0.0, cos(ti)));\n\
               let ee = sun_light_eval_from_intersection(co, angle, 1.0, pdf0, vec3f(sin(te), 0.0, cos(te)));\n\
               let eo = sun_light_eval_from_intersection(co, angle, 1.0, pdf0, vec3f(sin(to), 0.0, cos(to)));\n\
               outp[b] = angle;\n\
               outp[b + 1u] = ei.eval_fac;\n\
               outp[b + 2u] = eo.eval_fac;\n\
               outp[b + 3u] = ee.eval_fac;\n\
             }\n",
            &sun_in,
            half_degs.len() * 4,
        );
        for (i, &deg) in half_degs.iter().enumerate() {
            let want = deg.to_radians();
            let got = sun_out[i * 4];
            let err_ulp = ulp_diff(got, want).abs();
            let ei = sun_out[i * 4 + 1];
            let eo = sun_out[i * 4 + 2];
            let ee = sun_out[i * 4 + 3];
            eprintln!("integrator_math [{} / {:?}] sun half={deg}deg: angle_ulp={err_ulp:.2}, inside={ei}, exact={ee}, outside={eo}, gpu_ms={sun_ms:.2}", info.name, info.backend);
            assert!(err_ulp <= 4.0, "sun half={deg}deg: angle={got} vs {want} ({err_ulp:.2} ULP)");
            assert_eq!(ei, 1.0, "sun half={deg}deg: ray inside disk missed");
            assert_eq!(eo, 0.0, "sun half={deg}deg: ray outside disk hit");
            assert!(ee == 0.0 || ee == 1.0, "sun half={deg}deg: exact boundary non-binary eval_fac={ee}");
        }
    }

    /// 北冥：直接在硬件光追设备上运行真实内核的 `next_f32_pos`、`trace_opaque_from`、`trace_local`：
    /// 1) 精确复现并验证大坐标 2 ULP（u = 2^-16）薄层反例：`o = (1024, -0.5, 0), d = (-1, 0, 0), tmax = 256`，
    ///    同物体两张不透明三角形分别落在 `t1 = 128 + 5u` 与 `t2 = 128 + 7u`：
    ///    - `trace_opaque_from(any=false/true, trace_self=0)` 跳过 0 号三角形后必须命中 1 号三角形（不跨过 2u 薄层）；
    ///    - `trace_local` 必须完整收齐两张三角形（`num_hits == 2`，含 0 号与 1 号）。
    /// 2) 边界查询：`next_f32_pos(-0.0 / -1.0 / +0.0 / FLT_MAX)`、`tmin = -0.0`、`tmin == tmax`、
    ///    自身命中贴近上界 `tmax`、反序区间 `tmin > tmax`、以及共面公共边同距去重。
    /// 没有显卡或设备不支持硬件光追时跳过。
    #[test]
    fn hwrt_exact_2u_and_boundary_queries_on_gpu() {
        let g = match super::Gpu::new_with(super::GpuOptions::default()) {
            Ok(g) => g,
            Err(e) => return eprintln!("skipped: {e}"),
        };
        if !g.hwrt {
            return eprintln!("skipped: adapter {} does not support hwrt", g.adapter_info.name);
        }
        let d = &g.device;
        let u = 2.0_f32.powi(-16);
        let x_hi = 896.0 - 4.0 * u;
        let x_lo = 896.0 - 8.0 * u;
        // Tri 0: at (-0.5, 0), x = 896 - 5u => t1 = 128 + 5u from o=(1024, -0.5, 0), d=(-1, 0, 0)
        // Tri 1: at (-0.5, 0), x = 896 - 7u => t2 = 128 + 7u from o=(1024, -0.5, 0), d=(-1, 0, 0)
        // Tri 2 & 3: coplanar shared edge along (x=896, y=0, z in [9, 11])
        let verts: [[f32; 3]; 12] = [
            [x_hi, -1.0, -2.0], [x_hi, -1.0, 2.0], [x_lo, 1.0, 0.0],
            [x_hi, -2.0, -2.0], [x_hi, -2.0, 2.0], [x_lo, 0.0, 0.0],
            [896.0, 0.0, 9.0], [896.0, 0.0, 11.0], [896.0, 1.0, 10.0],
            [896.0, 0.0, 9.0], [896.0, 0.0, 11.0], [896.0, -1.0, 10.0],
        ];
        let vbuf = d.create_buffer_init(&wgpu::util::BufferInitDescriptor {
            label: Some("hwrt-probe-verts"),
            contents: bytemuck::cast_slice(&verts),
            usage: wgpu::BufferUsages::BLAS_INPUT,
        });
        let size = wgpu::BlasTriangleGeometrySizeDescriptor {
            vertex_format: wgpu::VertexFormat::Float32x3,
            vertex_count: 12,
            index_format: None,
            index_count: None,
            flags: wgpu::AccelerationStructureGeometryFlags::OPAQUE,
        };
        let blas = d.create_blas(
            &wgpu::CreateBlasDescriptor {
                label: Some("hwrt-probe-blas"),
                flags: wgpu::AccelerationStructureFlags::PREFER_FAST_TRACE,
                update_mode: wgpu::AccelerationStructureUpdateMode::Build,
            },
            wgpu::BlasGeometrySizeDescriptors::Triangles { descriptors: vec![size.clone()] },
        );
        let mut tlas = d.create_tlas(&wgpu::CreateTlasDescriptor {
            label: Some("hwrt-probe-tlas"),
            max_instances: 1,
            flags: wgpu::AccelerationStructureFlags::PREFER_FAST_TRACE,
            update_mode: wgpu::AccelerationStructureUpdateMode::Build,
        });
        tlas[0] = Some(wgpu::TlasInstance::new(&blas, [1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0], 0, 0xff, 0, wgpu::AccelerationStructureInstanceFlags::empty()));
        let entry = wgpu::BlasBuildEntry {
            blas: &blas,
            geometry: wgpu::BlasGeometries::TriangleGeometries(vec![wgpu::BlasTriangleGeometry {
                size: &size,
                vertex_buffer: &vbuf,
                first_vertex: 0,
                vertex_stride: 12,
                index_buffer: None,
                first_index: None,
                transform_buffer: None,
                transform_buffer_offset: None,
            }]),
        };
        let mut enc = d.create_command_encoder(&Default::default());
        enc.build_acceleration_structures([&entry], [&tlas]);
        g.queue.submit([enc.finish()]);
        d.poll(wgpu::PollType::wait_indefinitely()).unwrap();

        let base_wgsl = kernel_wgsl(&kernel_template(), &KernelVariant { whole_tables: true, ..KernelVariant::new(true, KernelSwitches::default(), 0) });
        let probe = format!(
            "{base_wgsl}\n\
            @compute @workgroup_size(1) fn hwrt_boundary_probe() {{\n\
              let neg_zero = bitcast<f32>(0x80000000u);\n\
              let flt_max = bitcast<f32>(0x7f7fffffu);\n\
              film[0] = vec4<f32>(bitcast<f32>(bitcast<u32>(next_f32_pos(neg_zero))), bitcast<f32>(bitcast<u32>(next_f32_pos(-1.0))), bitcast<f32>(bitcast<u32>(next_f32_pos(0.0))), bitcast<f32>(bitcast<u32>(next_f32_pos(flt_max))));\n\
              let o = vec3<f32>(1024.0, -0.5, 0.0);\n\
              let dir = vec3<f32>(-1.0, 0.0, 0.0);\n\
              trace_self = vec2<u32>(0u, NO_INST);\n\
              let h_closest = trace_opaque_from(o, dir, neg_zero, 256.0, 0xffu, false);\n\
              let h_any = trace_opaque_from(o, dir, neg_zero, 256.0, 0xffu, true);\n\
              let h_eq = trace_opaque_from(o, dir, 128.0, 128.0, 0xffu, false);\n\
              let h_near_max = trace_opaque_from(o, dir, 0.0, 128.0 + 6.0 * {u}f, 0xffu, false);\n\
              let h_inv = trace_opaque_from(o, dir, 256.0, 128.0, 0xffu, false);\n\
              film[1] = vec4<f32>(bitcast<f32>(h_closest.tri), h_closest.t, bitcast<f32>(h_any.tri), h_any.t);\n\
              film[2] = vec4<f32>(bitcast<f32>(h_eq.tri), bitcast<f32>(h_near_max.tri), bitcast<f32>(h_inv.tri), 0.0);\n\
              trace_self = TRACE_SELF_NONE;\n\
              var ray = Ray();\n\
              ray.P = o; ray.D = dir; ray.tmin = neg_zero; ray.tmax = 256.0;\n\
              let loc = trace_local(ray, 0u, 1u, 4u);\n\
              var mask2u = 0u;\n\
              for (var k = 0u; k < min(loc.num_hits, 4u); k++) {{ mask2u |= 1u << loc.hits[k].tri; }}\n\
              var eray = Ray();\n\
              eray.P = vec3<f32>(1024.0, 0.0, 10.0); eray.D = dir; eray.tmin = 0.0; eray.tmax = 256.0;\n\
              let eloc = trace_local(eray, 0u, 1u, 4u);\n\
              var lray_eq = Ray();\n\
              lray_eq.P = o; lray_eq.D = dir; lray_eq.tmin = 128.0; lray_eq.tmax = 128.0;\n\
              let loc_eq = trace_local(lray_eq, 0u, 1u, 4u);\n\
              film[3] = vec4<f32>(bitcast<f32>(loc.num_hits), bitcast<f32>(mask2u), bitcast<f32>(eloc.num_hits), bitcast<f32>(loc_eq.num_hits));\n\
            }}\n"
        );
        let scope = d.push_error_scope(wgpu::ErrorFilter::Validation);
        let module = d.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("hwrt-boundary-probe"),
            source: wgpu::ShaderSource::Wgsl(probe.into()),
        });
        let params_buf = d.create_buffer_init(&wgpu::util::BufferInitDescriptor {
            label: None,
            contents: bytemuck::bytes_of(&Params::default()),
            usage: wgpu::BufferUsages::UNIFORM,
        });
        let attrs_buf = d.create_buffer_init(&wgpu::util::BufferInitDescriptor {
            label: None,
            contents: &vec![0u8; 4 * 96],
            usage: wgpu::BufferUsages::STORAGE,
        });
        let tables_buf = d.create_buffer_init(&wgpu::util::BufferInitDescriptor {
            label: None,
            contents: &[0u8; 16 * 64],
            usage: wgpu::BufferUsages::STORAGE,
        });
        let words_buf = d.create_buffer_init(&wgpu::util::BufferInitDescriptor {
            label: None,
            contents: &[0u8; 64],
            usage: wgpu::BufferUsages::STORAGE,
        });
        let film_buf = d.create_buffer(&wgpu::BufferDescriptor {
            label: None,
            size: 64,
            usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_SRC,
            mapped_at_creation: false,
        });
        let read_buf = d.create_buffer(&wgpu::BufferDescriptor {
            label: None,
            size: 64,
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
        let pl = d.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor { label: None, bind_group_layouts: &[Some(&bgl)], immediate_size: 0 });
        let pipeline = d.create_compute_pipeline(&wgpu::ComputePipelineDescriptor {
            label: Some("hwrt-boundary-pipe"),
            layout: Some(&pl),
            module: &module,
            entry_point: Some("hwrt_boundary_probe"),
            compilation_options: Default::default(),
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
        let mut enc = d.create_command_encoder(&Default::default());
        {
            let mut pass = enc.begin_compute_pass(&Default::default());
            pass.set_pipeline(&pipeline);
            pass.set_bind_group(0, &bg, &[]);
            pass.dispatch_workgroups(1, 1, 1);
        }
        enc.copy_buffer_to_buffer(&film_buf, 0, &read_buf, 0, 64);
        g.queue.submit([enc.finish()]);
        if let Some(err) = pollster::block_on(scope.pop()) {
            panic!("validation error in hwrt boundary probe: {err}");
        }
        read_buf.slice(..).map_async(wgpu::MapMode::Read, |_| {});
        d.poll(wgpu::PollType::wait_indefinitely()).unwrap();
        let w: Vec<u32> = bytemuck::cast_slice(&read_buf.slice(..).get_mapped_range().unwrap()).to_vec();
        let t_closest = f32::from_bits(w[5]);
        let t_any = f32::from_bits(w[7]);
        eprintln!(
            "hwrt_probe [{} / {:?}] next_f32_pos={:#x?}, skip_self_2u=(closest tri={} t={t_closest}, any tri={} t={t_any}), bounds=(eq={:#x}, near_max={:#x}, inv={:#x}), local_2u=(num={} mask={:#b}, shared_edge={}, eq={})",
            g.adapter_info.name, g.adapter_info.backend, &w[0..4], w[4], w[6], w[8], w[9], w[10], w[12], w[13], w[14], w[15]
        );
        // 1) next_f32_pos boundary bits
        assert_eq!(w[0], 0x0080_0000, "next_f32_pos(-0.0)");
        assert_eq!(w[1], 0x0080_0000, "next_f32_pos(-1.0)");
        assert_eq!(w[2], 0x0080_0000, "next_f32_pos(0.0)");
        assert_eq!(w[3], 0x7f80_0000, "next_f32_pos(FLT_MAX)");
        // 2) Exact 2u thin-layer skip-self (closest & any) MUST hit Tri 1, never skip it!
        assert_eq!(w[4], 1, "trace_opaque_from(closest) skipped 2u thin layer: tri={}", w[4]);
        assert!((t_closest - (128.0 + 7.0 * u)).abs() <= 2.0 * u, "unexpected closest t={t_closest}");
        assert_eq!(w[6], 1, "trace_opaque_from(any) skipped 2u thin layer: tri={}", w[6]);
        assert!((t_any - (128.0 + 7.0 * u)).abs() <= 2.0 * u, "unexpected any t={t_any}");
        // 3) Query interval boundaries
        assert_eq!(w[8], 0xffff_ffff, "tmin == tmax == 128 should miss triangles at 128+5u");
        assert_eq!(w[9], 0xffff_ffff, "own hit near tmax (128+6u) should return miss");
        assert_eq!(w[10], 0xffff_ffff, "inverted interval tmin > tmax should return miss");
        // 4) Exact 2u thin-layer trace_local MUST find BOTH Tri 0 and Tri 1!
        assert_eq!(w[12], 2, "trace_local missed 2u thin layer: num_hits={}", w[12]);
        assert_eq!(w[13], 0b11, "trace_local hit mask should be 0b11, got {:#b}", w[13]);
        // 5) Shared coplanar edge dedup & empty equal-endpoint interval
        assert!(w[14] <= 1, "trace_local duplicated same-t shared edge: num_hits={}", w[14]);
        assert_eq!(w[15], 0, "trace_local with tmin == tmax should return 0 hits");
    }

    /// 北冥：`check_wgsl` 对默认内核与合法材质函数返回 Ok、对非法 WGSL 语法或类型错误返回 Err，
    /// 且不 panic、不污染常驻缓存、不毒化锁，出错后可继续校验。
    #[test]
    fn check_wgsl_validates_valid_and_rejects_invalid_shaders() {
        let g = match Gpu::new_with(GpuOptions::default()) {
            Ok(g) => g,
            Err(e) => return eprintln!("skipped: {e}"),
        };
        let mods_before = g.modules.lock().unwrap().len();
        let pipes_before = g.pipelines.lock().unwrap().len();

        let default_ms = g.check_wgsl(None, g.switches, g.hwrt).expect("default kernel should validate");
        assert!(default_ms.is_finite() && default_ms >= 0.0, "default_ms={default_ms}");
        let sw_ms = g.check_wgsl(None, g.switches, false).expect("sw kernel should validate");
        assert!(sw_ms.is_finite() && sw_ms >= 0.0, "sw_ms={sw_ms}");

        let ok_fn = "fn mf_valid_test(i: MatIn, m: Material, base: MatOut) -> MatOut { var o = base; o.roughness = clamp(base.roughness * 0.5, 0.05, 1.0); return o; }";
        let fn_ms = g.check_wgsl(Some(ok_fn), g.switches, false).expect("valid material function should validate");
        assert!(fn_ms.is_finite() && fn_ms >= 0.0, "fn_ms={fn_ms}");

        let ok_dispatch = format!("{ok_fn}\nfn material_function(f: i32, i: MatIn, m: Material, base: MatOut) -> MatOut {{ if (f == 0) {{ return mf_valid_test(i, m, base); }} return base; }}");
        g.check_wgsl(Some(&ok_dispatch), g.switches, false).expect("valid material_function dispatch should validate");

        let syntax_err = g.check_wgsl(Some("fn mf_broken(i: MatIn -> {"), g.switches, false).expect_err("syntax error must fail");
        assert!(!syntax_err.to_string().is_empty());

        let type_err = g.check_wgsl(Some("fn mf_type_bad(i: MatIn, m: Material, base: MatOut) -> MatOut { var o = base; o.base = 123.0; return o; }"), g.switches, false).expect_err("type error must fail");
        assert!(type_err.to_string().contains("WGSL"), "unexpected type error: {type_err}");

        // 错误后设备仍健康可继续服务，且不污染常驻缓存
        g.check_wgsl(None, g.switches, g.hwrt).expect("device must stay healthy after invalid WGSL");
        assert_eq!(g.modules.lock().unwrap().len(), mods_before, "check_wgsl must not pollute modules cache");
        assert_eq!(g.pipelines.lock().unwrap().len(), pipes_before, "check_wgsl must not pollute pipelines cache");
        eprintln!("check_wgsl [{} / {:?}] default={default_ms:.2}ms sw={sw_ms:.2}ms custom={fn_ms:.2}ms", g.adapter_info.name, g.adapter_info.backend);
    }

    /// 北冥：支持 TIMESTAMP_QUERY 的真机 GPU 上，颜色追踪输出有限且 > 0 的硬件 `gpu_trace_ms`，同时保留 `trace_ms`。
    #[cfg(feature = "script-runtime")]
    #[test]
    fn gpu_trace_ms_reports_positive_hardware_timestamp_on_gpu() {
        let g = match Gpu::new_with(GpuOptions::default()) {
            Ok(g) => g,
            Err(e) => return eprintln!("skipped: {e}"),
        };
        if !g.device.features().contains(wgpu::Features::TIMESTAMP_QUERY) {
            return eprintln!("skipped: adapter {} does not support TIMESTAMP_QUERY", g.adapter_info.name);
        }
        let host = crate::script::ScriptHost::new(LIGHTGROUPS_GAME).unwrap();
        host.setup("room", None).unwrap();
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
        let mut sc = crate::scene::build(&host.world.borrow(), root, &root.join("presets"), None).unwrap();
        let prep = crate::prepare(&g, &mut sc, &mut vec![]).unwrap();
        let mut timings = vec![];
        // spp=8 跨两个默认批次（4+4），同时验证多批累计与读回缓冲复用
        let _frame = g.render(&sc, &prep.tri_verts, prep.groups, bytemuck::cast_slice(&prep.nodes), &prep.emitters, &prep.gpu_emitter_tris, crate::ltree::nodes_of(prep.light_tree.as_ref()), &prep.env, &prep.env_cdf, &prep.energy, prep.params, 8, false, &mut timings).unwrap();
        let trace_ms = timings.iter().find(|(k, _)| k == "trace_ms").map(|(_, v)| *v).expect("trace_ms missing");
        let gpu_trace_ms = timings.iter().find(|(k, _)| k == "gpu_trace_ms").map(|(_, v)| *v).expect("gpu_trace_ms missing");
        eprintln!("gpu_trace_ms [{} / {:?}] trace_ms={trace_ms:.3}ms gpu_trace_ms={gpu_trace_ms:.3}ms", g.adapter_info.name, g.adapter_info.backend);
        assert!(trace_ms.is_finite() && trace_ms > 0.0, "trace_ms={trace_ms}");
        assert!(gpu_trace_ms.is_finite() && gpu_trace_ms > 0.0, "gpu_trace_ms={gpu_trace_ms}");
    }
}
