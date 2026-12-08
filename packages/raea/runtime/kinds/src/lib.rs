//! A 3D scene's rows for the kinds placed as a whole: glTF models, panels, decals, plates, fog volumes, fires, Gaussian
//! splats, mesh sequences and fields of grass. beiming_raea-runtime-scene walks the scene into each kind's tracks and builds the
//! rest (meshes, lights, text, the camera); a part's placement and name columns are shared by both.

use std::collections::BTreeMap;

use beiming_raea_core_program::ir::{Program, V};
use beiming_raea_core_scene::*;
use beiming_raea_runtime_look::*;
use serde_json::{Map, Value};

/// One part's frames, by its key: the part as each frame has it, or none where it isn't there.
pub type Track = (String, Vec<Option<Item>>);

mod models;
pub use models::*;
/// Gaussian splats' rows (<Splat>).
pub mod splat;
/// Baked simulations' and glitches' rows (<MeshSequence>, <Goo>, glitch props).
pub mod meshseq;
/// Fields of grass' rows (<Grass>).
pub mod grass;

/// A part's SDK name as its row's `name` column: what a Bevy Entity field (a ChildOf's parent) names it by.
pub fn name_column(row: &mut BTreeMap<String, V>, props: &Map<String, Value>) {
    if let Some(Value::String(n)) = props.get("name") {
        row.insert("name".into(), V::S(n.clone()));
    }
}

/// World position, rotation (Bevy's quaternion, q_x q_y q_z q_w: no Euler round trip, docs/control.feature FC1d) and
/// scale of each frame; each frame's quaternion takes the sign nearer the frame before's, so keys turn the short way.
pub fn placement(p: &mut Program, row: &mut BTreeMap<String, V>, id: &str, its: &[Item]) {
    let mut prev = bevy::math::Quat::IDENTITY;
    let per: Vec<[f64; 10]> = its.iter().map(|it| {
        let (s, q, t) = it.world.to_scale_rotation_translation();
        // a zero scale has no rotation (it comes out NaN, keyed on every frame since NaN never equals itself): the one before
        let q = if q.is_finite() { q } else { prev };
        prev = if q.dot(prev) < 0.0 { -q } else { q };
        [t.x as f64, t.y as f64, t.z as f64, prev.x as f64, prev.y as f64, prev.z as f64, prev.w as f64, s.x as f64, s.y as f64, s.z as f64]
    }).collect();
    for (k, name) in ["x", "y", "z", "q_x", "q_y", "q_z", "q_w"].iter().enumerate() {
        exact(p, row, id, name, &per.iter().map(|t| t[k]).collect::<Vec<_>>());
    }
    let sc: Vec<[f64; 3]> = per.iter().map(|t| [t[7], t[8], t[9]]).collect();
    if sc.iter().any(|s| s.iter().any(|v| (v - 1.0).abs() > 1e-9)) {
        for (k, name) in ["scale_x", "scale_y", "scale_z"].iter().enumerate() {
            exact(p, row, id, name, &sc.iter().map(|s| s[k]).collect::<Vec<_>>());
        }
    }
}
