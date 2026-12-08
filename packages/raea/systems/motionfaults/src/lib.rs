//! A clip's faults that only show in motion, which no still shows and a vision model reading stills misses (Shane,
//! 2026-11-27: "its knees keep buckling when it walks", "a hand that grabbed a gun, its fingers are twisting up ...
//! the thumb is clipping through the handle"). Every frame of the clip is posed (beiming_raea-sys-body's forward kinematics)
//! and held to:
//! - limit: a joint past its anatomical range (beiming_raea-sys-body's limits: a knee bent backwards, an elbow past straight);
//! - finger: a finger joint twisted about its bone, bent sideways at a hinge, bent back past its range or folded past
//!   it (fingers.rs: the limits table has no fingers);
//! - buckle: a knee folding fast while its foot stands on the ground;
//! - skate: a foot that stands sliding along the ground;
//! - jolt: a joint's (or the root's) turn changing speed more in a frame than a body does;
//! - through: a finger, the thumb or the palm inside the thing the hand holds (held.rs).
//!
//! Each is said once per stretch of frames it lasts, with the frame it's worst on and by how much. What counts as too
//! much is set below from anatomy and measured gait, written down so a learned critic (NT11) can replace it.

use glam::Vec3;
use beiming_raea_sys_body::rig::{Posed, Skeleton};
use beiming_raea_sys_body::shape::Thing;
use serde_json::{Value, json};

mod clip;
/// The checks' version: a finding gone since a run of other checks went because the checks changed, not the motion,
/// so a fix is only read between runs of the same checks (bump it with any change to what a check finds).
pub const CHECKS: &str = "2026-11-27.3";

pub mod critic;
mod fingers;
pub mod grip;
mod held;
mod legs;
pub mod plant;
pub mod verdicts;

pub use clip::{Clip, clip_of};
pub use legs::bounds;

/// A fault over a stretch of frames.
#[derive(Clone, Debug)]
pub struct Fault {
    pub check: &'static str,
    /// the joint it's on (or "root")
    pub joint: String,
    pub from: usize,
    pub to: usize,
    /// the frame it's worst on, and how bad there
    pub peak: usize,
    pub value: f32,
    pub unit: &'static str,
    pub says: String,
}

impl Fault {
    pub fn to_json(&self) -> Value {
        json!({"check": self.check, "joint": self.joint, "frames": [self.from, self.to + 1], "peak": self.peak, "value": (self.value * 1e3).round() / 1e3, "unit": self.unit, "says": self.says})
    }
}

/// One frame's reading of one joint: over the line by `value` on frame `f`.
pub struct Hit {
    pub check: &'static str,
    pub joint: String,
    pub f: usize,
    pub value: f32,
    pub unit: &'static str,
    pub what: String,
}

/// Frames this far apart still make one stretch.
const GAP: usize = 2;

/// Hits joined into stretches: one per check and joint while the frames run on (GAP frames apart at most).
pub fn stretches(mut hits: Vec<Hit>) -> Vec<Fault> {
    hits.sort_by(|a, b| (a.check, &a.joint, a.f).cmp(&(b.check, &b.joint, b.f)));
    let mut out: Vec<Fault> = Vec::new();
    for h in hits {
        if let Some(l) = out.last_mut()
            && l.check == h.check
            && l.joint == h.joint
            && h.f <= l.to + GAP
        {
            l.to = h.f;
            if h.value > l.value {
                (l.peak, l.value, l.says) = (h.f, h.value, h.what);
            }
            continue;
        }
        out.push(Fault { check: h.check, joint: h.joint, from: h.f, to: h.f, peak: h.f, value: h.value, unit: h.unit, says: h.what });
    }
    out
}

/// A JSON file read, or none when it's missing or isn't JSON (a judge's weights, the verdicts so far).
pub(crate) fn read_json(path: &std::path::Path) -> Option<serde_json::Value> {
    let text = std::fs::read_to_string(path).ok()?;
    serde_json::from_str(&text).ok()
}

/// The faults of a clip, worst first within each check, the checks in the order a viewer notices them.
pub fn check(c: &Clip) -> Vec<Fault> {
    let world = c.world();
    let mut hits = Vec::new();
    hits.extend(legs::limits(&c.skel, &c.poses));
    hits.extend(fingers::check(&c.skel, &c.poses));
    hits.extend(legs::jolts(&c.skel, &c.poses, c.fps));
    let mut out = stretches(hits);
    out.extend(legs::stance(&c.skel, &c.poses, &world, c.fps));
    if let Some(things) = &c.held {
        out.extend(stretches(held::through(&c.skel, &world, things)));
    }
    let order = |k: &str| ["through", "buckle", "skate", "finger", "limit", "jolt"].iter().position(|x| *x == k).unwrap_or(9);
    out.sort_by(|a, b| order(a.check).cmp(&order(b.check)).then(b.value.total_cmp(&a.value)));
    out
}

/// Where a joint's bone ends on a posed frame: its child's place, else its tail carried by its turn.
pub fn tip(skel: &Skeleton, w: &Posed, i: usize) -> Vec3 {
    let j = &skel.joints[i];
    w.pos[i] + w.rot[i] * (j.tail - j.head)
}

/// The things held, one a frame (None on a frame the hand holds nothing).
pub type Held = Vec<Option<Thing>>;

#[cfg(test)]
mod tests;
