//! A standard material's maps whose picture changes frame by frame, swapped on one material (docs/render-memory.feature
//! RM6). beiming_raea-runtime-scene's parts.rs keys such a map's column (`normal_maps`, one picture a line, and `normal_map_k`,
//! keyed by step: beiming-raea-core-scene's SWAPPED_MAPS) where each picture once cut the part into a row of its own, every one
//! of them spawned with its own material and textures at load: halcyon's pool water (96 normal maps) held 96 meshes and
//! 186 textures, 1.7 GB on the GPU, in every shot of the reel, the pool in view or not. Now the part is one row and
//! one material, and the frame's picture is made when the frame shows it; the last one goes when nothing holds it.

use std::path::PathBuf;

use bevy::prelude::*;
use beiming_raea_core_program::eval::Tup;
use beiming_raea_core_program::ir::V;
use beiming_raea_sys_frame::FrameRows;

use crate::maps::{map_image, panel_picture, MapKind};

/// One map of a part whose picture is keyed: its column, how it's read, and the picture it shows now.
struct Slot {
    col: &'static str,
    kind: MapKind,
    sampling: Option<beiming_raea_sys_sampler::Sampling>,
    shown: String,
}

/// The part's swapped maps (spawned with the row when one of its maps is keyed) and where its pictures are found.
#[derive(Component)]
pub struct SwappedMaps {
    slots: Vec<Slot>,
    repeat: bool,
    dir: PathBuf,
}

/// The maps a mesh row swaps, by column, with how each is read (as maps::material makes them).
const COLS: [(&str, &str, MapKind); 5] = [("map", "map", MapKind::Colour), ("normal_map", "normalMap", MapKind::Data), ("mr_map", "metallicRoughnessMap", MapKind::Data), ("ao_map", "aoMap", MapKind::Data), ("emissive_map", "emissiveMap", MapKind::Colour)];

/// The row's swapped maps, if any of its maps is keyed (`{col}s`): put on the part's entity as it spawns.
pub fn of(t: &Tup, dir: &std::path::Path) -> Result<Option<SwappedMaps>, String> {
    let vals = &t.vals;
    let all = beiming_raea_sys_sampler::Sampling::col(vals, "sampler").map_err(|e| format!("mesh {}: {e}", t.id))?;
    let own: std::collections::BTreeMap<String, beiming_raea_sys_sampler::Sampling> = match vals.get("samplers") {
        Some(V::S(js)) => {
            let o: serde_json::Map<String, serde_json::Value> = serde_json::from_str(js).map_err(|e| format!("mesh {}: samplers: {e}", t.id))?;
            o.iter().filter_map(|(k, v)| beiming_raea_sys_sampler::Sampling::of(v).ok().map(|s| (k.clone(), s))).collect()
        }
        _ => Default::default(),
    };
    let slots: Vec<Slot> = COLS
        .iter()
        .filter(|(col, ..)| matches!(vals.get(&format!("{col}s")), Some(V::S(_))))
        .filter_map(|&(col, prop, kind)| match vals.get(col) {
            Some(V::S(s)) if !s.is_empty() && !s.starts_with("render:") => Some(Slot { col, kind, sampling: own.get(prop).or(all.as_ref()).cloned(), shown: s.clone() }),
            _ => None,
        })
        .collect();
    if slots.is_empty() {
        return Ok(None);
    }
    let g = |k: &str| match vals.get(k) { Some(V::N(n)) => *n as f32, _ => 1.0 };
    Ok(Some(SwappedMaps { slots, repeat: g("repeat_u") != 1.0 || g("repeat_v") != 1.0, dir: dir.to_path_buf() }))
}

/// The frame's picture on each swapped map: made when the frame names another than the one shown. A material shared
/// with other parts (one per value: share.rs) is made the part's own first, so the swap shows on this part alone.
pub fn sync_swapped_maps(
    frame: Res<FrameRows>,
    mut q: Query<(Entity, &mut SwappedMaps, &mut MeshMaterial3d<StandardMaterial>)>,
    mut mats: ResMut<Assets<StandardMaterial>>,
    mut images: ResMut<Assets<Image>>,
) {
    if q.is_empty() {
        return;
    }
    for (e, mut sw, mut mat) in &mut q {
        let Some(v) = frame.vals(e) else { continue };
        let mut changed: Vec<(usize, Handle<Image>)> = Vec::new();
        for (i, slot) in sw.slots.iter().enumerate() {
            let Some(src) = beiming_raea_sys_frame::keyed(|c| v.get(c).cloned(), slot.col) else { continue };
            if src == slot.shown || src.is_empty() || src.starts_with("render:") {
                continue;
            }
            let pic = panel_picture(&src, &[], &sw.dir);
            match pic {
                Ok(pic) => changed.push((i, images.add(map_image(pic, slot.kind, sw.repeat, slot.sampling.as_ref())))),
                Err(err) => warn!("a swapped map ({}): {src}: {err}", slot.col),
            }
        }
        if changed.is_empty() {
            continue;
        }
        let Some(cur) = mats.get(&mat.0).cloned() else { continue };
        let mut own = cur;
        for (i, h) in changed {
            let slot = &mut sw.slots[i];
            match slot.col {
                "map" => own.base_color_texture = Some(h),
                "normal_map" => own.normal_map_texture = Some(h),
                "mr_map" => own.metallic_roughness_texture = Some(h),
                "ao_map" => own.occlusion_texture = Some(h),
                _ => own.emissive_texture = Some(h),
            }
            slot.shown = beiming_raea_sys_frame::keyed(|c| v.get(c).cloned(), slot.col).unwrap_or_default();
        }
        // a material of its own with the frame's pictures: a shared one is left to the parts that share it, and the
        // part's last material and the pictures it showed go with their last holder
        mat.0 = mats.add(own);
    }
}
