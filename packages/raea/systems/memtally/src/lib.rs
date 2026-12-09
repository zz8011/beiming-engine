//! RM0 (docs/render-memory.feature): where a render's memory goes, by world and by copy. With BEIMING_RAEA_MEM_MARKS, every
//! mark (`mem_mark`) is followed, at each world's next update, by a `mem_assets` line per world: its main world's
//! meshes, images and storage buffers with the bytes they still hold on the CPU, and its render world's meshes and
//! images with the bytes they take on the GPU. A sequence opens more than one App (React's, the 3D's), so each line
//! names its App by the order it opened in.

use bevy::prelude::*;
use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};

/// Marks made so far: a world prints its tally when this has moved since it last did.
static MARKS: AtomicU64 = AtomicU64::new(0);
/// Apps tallied so far, to name each one.
static APPS: AtomicU32 = AtomicU32::new(0);

/// A mark was made (beiming_raea-render's `mem_mark`): each App tallied prints its assets at its next update.
pub fn marked() {
    MARKS.fetch_add(1, Ordering::Relaxed);
}

/// The App's tally systems (the caller adds them only with BEIMING_RAEA_MEM_MARKS): its main world's in Last, its render
/// world's after it renders.
pub fn install(app: &mut App) {
    let n = APPS.fetch_add(1, Ordering::Relaxed);
    app.add_systems(Last, main_tally(n));
    if let Some(sub) = app.get_sub_app_mut(bevy::render::RenderApp) {
        sub.add_systems(bevy::render::Render, render_tally(n).after(bevy::render::RenderSystems::Render));
    }
}

fn mb(b: u64) -> f64 {
    b as f64 / 1048576.0
}

/// A mesh's bytes still on the CPU: its attributes and indices (none once its data went to the GPU alone).
pub fn mesh_cpu_bytes(m: &Mesh) -> u64 {
    let attrs = m.try_attributes().map(|a| a.map(|(_, v)| v.get_bytes().len() as u64).sum()).unwrap_or(0);
    let idx = match m.try_indices_option() {
        Ok(Some(bevy::mesh::Indices::U16(v))) => v.len() as u64 * 2,
        Ok(Some(bevy::mesh::Indices::U32(v))) => v.len() as u64 * 4,
        _ => 0,
    };
    attrs + idx
}

fn main_tally(app: u32) -> impl FnMut(Res<Assets<Mesh>>, Res<Assets<Image>>, Option<Res<Assets<bevy::render::storage::ShaderBuffer>>>) {
    let mut seen = 0u64;
    move |meshes, images, buffers| {
        let now = MARKS.load(Ordering::Relaxed);
        if now == seen {
            return;
        }
        seen = now;
        let (mut mn, mut mk, mut mbytes) = (0u64, 0u64, 0u64);
        for (_, m) in meshes.iter() {
            let b = mesh_cpu_bytes(m);
            mn += 1;
            mk += (b > 0) as u64;
            mbytes += b;
        }
        let (mut inn, mut ik, mut ibytes) = (0u64, 0u64, 0u64);
        for (_, i) in images.iter() {
            let b = i.data.as_ref().map_or(0, |d| d.len() as u64);
            inn += 1;
            ik += (b > 0) as u64;
            ibytes += b;
        }
        let (mut bn, mut bbytes) = (0u64, 0u64);
        for (_, s) in buffers.iter().flat_map(|b| b.iter()) {
            bn += 1;
            if let bevy::render::storage::ShaderBufferData::Initialized { data, .. } = &s.data {
                bbytes += data.len() as u64;
            }
        }
        eprintln!(
            "mem_assets app {app} main: meshes {mn} ({mk} on the CPU) {:.1} MB, images {inn} ({ik} on the CPU) {:.1} MB, buffers {bn} {:.1} MB",
            mb(mbytes),
            mb(ibytes),
            mb(bbytes)
        );
    }
}

/// A texture's bytes on the GPU: every mip level of every layer, by its format's blocks.
pub fn texture_bytes(d: &bevy::render::render_resource::TextureDescriptor) -> u64 {
    let (bw, bh) = d.format.block_dimensions();
    let block = d.format.block_copy_size(None).unwrap_or(4) as u64;
    let layers = if d.dimension == bevy::render::render_resource::TextureDimension::D3 { 1 } else { d.size.depth_or_array_layers as u64 };
    let mut sum = 0u64;
    for l in 0..d.mip_level_count.max(1) {
        let w = (d.size.width >> l).max(1);
        let h = (d.size.height >> l).max(1);
        let z = if d.dimension == bevy::render::render_resource::TextureDimension::D3 { (d.size.depth_or_array_layers >> l).max(1) as u64 } else { 1 };
        sum += w.div_ceil(bw) as u64 * h.div_ceil(bh) as u64 * block * z;
    }
    sum * layers
}

fn render_tally(app: u32) -> impl FnMut(Res<bevy::render::render_asset::RenderAssets<bevy::render::mesh::RenderMesh>>, Res<bevy::render::render_asset::RenderAssets<bevy::render::texture::GpuImage>>) {
    let mut seen = 0u64;
    move |meshes, images| {
        let now = MARKS.load(Ordering::Relaxed);
        if now == seen {
            return;
        }
        seen = now;
        let (mut mn, mut mbytes) = (0u64, 0u64);
        for (_, m) in meshes.iter() {
            mn += 1;
            mbytes += m.vertex_count as u64 * m.layout.0.layout().array_stride;
            if let bevy::render::mesh::RenderMeshBufferInfo::Indexed { count, index_format } = m.buffer_info {
                mbytes += count as u64 * if index_format == bevy::render::render_resource::IndexFormat::Uint16 { 2 } else { 4 };
            }
        }
        let (mut inn, mut ibytes) = (0u64, 0u64);
        let mut each: Vec<(u64, String)> = Vec::new();
        for (_, i) in images.iter() {
            inn += 1;
            let d = &i.texture_descriptor;
            let b = texture_bytes(d);
            ibytes += b;
            each.push((b, format!("{}x{}x{} {:?} mips {}{}", d.size.width, d.size.height, d.size.depth_or_array_layers, d.format, d.mip_level_count, d.label.map(|l| format!(" ({l})")).unwrap_or_default())));
        }
        eprintln!("mem_assets app {app} render: meshes {mn} {:.1} MB, images {inn} {:.1} MB", mb(mbytes), mb(ibytes));
        // the biggest images, by what they are: which ones to make smaller next
        each.sort_by(|a, b| b.0.cmp(&a.0));
        let top: Vec<String> = each.iter().take(12).map(|(b, what)| format!("{:.1} MB {what}", mb(*b))).collect();
        if !top.is_empty() {
            eprintln!("mem_images app {app} render, biggest: {}", top.join("; "));
        }
    }
}
