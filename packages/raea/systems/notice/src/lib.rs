//! Whether a viewer would notice a 3D scene's fault (`beiming_raea scene faults`). The lint (beiming_raea-sys-contact) measures every
//! part against every other wherever they meet, so it finds what no camera sees as readily as what every frame shows:
//! on room 106 of the Halcyon (approved 11-27), 32 errors, most of them walls meeting the ceiling inside the slab.
//! A list that long gets skimmed, and the clip that shows gets missed with the rest.
//!
//! This judges each finding as a viewer of the shot would: every frame's camera asked where the fault would show
//! (sight.rs: in frame, facing it, not behind any part, against the scene's real triangles), how many pixels its gap,
//! depth or patch covers there, and what the parts are (features.rs). A small logistic model (model.rs) turns that into
//! the chance it's a fault. It starts from a written prior and learns from verdicts kept beside each project
//! (labels.rs): findings people mark real or fine, and findings that went away because someone fixed them.

use beiming_raea_core_scene::Item;
use serde_json::Value;

pub mod features;
pub mod labels;
pub mod model;
pub mod sight;

pub use features::{Fault, fault, features};
pub use model::{FAULT, Model};
pub use sight::{Cam, Scene, Seen, camera, seen};

/// A finding judged: the fault, what the cameras saw of it, its features and words, and its chance of being a fault.
#[derive(Clone, Debug)]
pub struct Judged {
    pub fault: Fault,
    pub seen: Seen,
    pub x: Vec<f32>,
    pub toks: Vec<String>,
    pub p: f32,
}

/// Each fault the lint found on `frames[0]` judged over every frame's camera, the likeliest first. `w`, `h`: the
/// picture's size in pixels.
pub fn judge(found: &[Value], frames: &[Vec<Item>], w: u32, h: u32, model: &Model) -> Vec<Judged> {
    let Some(first) = frames.first() else { return Vec::new() };
    let scene = Scene::of(first);
    let cams: Vec<Cam> = frames.iter().filter_map(|f| camera(f)).collect();
    judge_in(found, &scene, &cams, w, h, model)
}

/// judge, given the scene's triangles and the cameras.
pub fn judge_in(found: &[Value], scene: &Scene, cams: &[Cam], w: u32, h: u32, model: &Model) -> Vec<Judged> {
    let mut out: Vec<Judged> = found
        .iter()
        .filter_map(fault)
        .map(|f| {
            let s = seen(&f.spots, f.area, cams, scene, w as f32, h as f32);
            let (x, toks) = features(&f, &s);
            let p = model.score(&x, &toks);
            Judged { fault: f, seen: s, x, toks, p }
        })
        .collect();
    out.sort_by(|a, b| b.p.total_cmp(&a.p));
    out
}

#[cfg(test)]
mod tests;
