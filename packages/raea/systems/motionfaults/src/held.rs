//! Fingers, the thumb and the palm inside what the hand holds: each finger bone a capsule of a finger's thickness,
//! sampled along its length against the thing's signed distance (beiming_raea-sys-body's shape), on every frame it's held.
//! A finger resting on a grip is a little into it at most (skin gives); deeper is a thumb through a pistol's handle.

use glam::Vec3;
use beiming_raea_sys_body::rig::{FINGERS, Posed, Side, Skeleton, hand_rest};

use crate::{Held, Hit, tip};

/// A finger's half thickness, and the thumb's, metres.
const FINGER_R: f32 = 0.008;
const THUMB_R: f32 = 0.010;
/// The palm's: the thick of the hand over its middle.
const PALM_R: f32 = 0.012;
/// Skin pressed this far into a held thing is a grip; further is through it.
const GIVE: f32 = 0.004;
/// Points along each bone.
const ALONG: usize = 6;

pub(crate) fn through(skel: &Skeleton, world: &[Posed], held: &Held) -> Vec<Hit> {
    let mut hits = Vec::new();
    for (n, (w, thing)) in world.iter().zip(held).enumerate() {
        let Some(thing) = thing else { continue };
        for s in Side::BOTH {
            // the palm's middle, carried by the hand
            if let (Some(arm), Some(rest)) = (skel.arm(s), hand_rest(skel, s)) {
                let h = arm[2];
                let mid = w.pos[h] + w.rot[h] * rest.mid;
                let depth = PALM_R - thing.distance(mid);
                if depth > GIVE {
                    let name = skel.joints[h].name.clone();
                    hits.push(Hit { check: "through", joint: name.clone(), f: n, value: depth, unit: "m", what: format!("{name}'s palm is {:.1} mm inside what it holds, frame {n}", depth * 1000.0) });
                }
            }
            for f in FINGERS {
                let Some(js) = skel.finger(f, s) else { continue };
                let r = if f == "thumb" { THUMB_R } else { FINGER_R };
                for &i in &js {
                    let (a, b): (Vec3, Vec3) = (w.pos[i], tip(skel, w, i));
                    let depth = (0..=ALONG).map(|k| r - thing.distance(a.lerp(b, k as f32 / ALONG as f32))).fold(f32::MIN, f32::max);
                    if depth > GIVE {
                        let name = skel.joints[i].name.clone();
                        hits.push(Hit { check: "through", joint: name.clone(), f: n, value: depth, unit: "m", what: format!("{name} passes {:.1} mm into what the hand holds, frame {n}", depth * 1000.0) });
                    }
                }
            }
        }
    }
    hits
}
