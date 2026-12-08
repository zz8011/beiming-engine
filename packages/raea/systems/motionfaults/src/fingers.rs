//! Fingers held to their range, which beiming_raea-sys-body's limits table leaves out. Each finger joint's turn from rest is
//! read about three axes of its own bone at rest: its twist about the bone; its flex, about the axis that curls the
//! bone toward the palm (bone x palm: a flex past zero the other way is the finger bent back); and its side bend,
//! across that. The palm is beiming_raea-sys-body's hand_rest. Ranges in degrees, from hand anatomy (a knuckle bends back
//! about 30 and sideways about 30; the middle and end joints are hinges that hardly bend sideways or twist).

use glam::{Quat, Vec3};
use beiming_raea_sys_body::arm::twist_about;
use beiming_raea_sys_body::rig::{FINGERS, Pose, Side, Skeleton, hand_rest};

use crate::Hit;

/// flex, side and twist ranges of a finger's knuckle (01), middle (02) and end (03) joints
const RANGE: [([f32; 2], [f32; 2], [f32; 2]); 3] = [([-30.0, 100.0], [-30.0, 30.0], [-20.0, 20.0]), ([-10.0, 115.0], [-12.0, 12.0], [-15.0, 15.0]), ([-20.0, 95.0], [-12.0, 12.0], [-15.0, 15.0])];
/// the thumb turns round more than any finger: only its twist and how far it swings in all
const THUMB_TWIST: f32 = 35.0;
const THUMB_SWING: f32 = 110.0;
/// Past its range by more than this before it's said.
const SLACK: f32 = 8.0;

/// A turn read about a bone at rest: (flex about `curl`, side about the third axis, twist about `bone`), degrees.
fn read(q: Quat, bone: Vec3, curl: Vec3) -> (f32, f32, f32) {
    let twist = twist_about(q, bone);
    let swing = q * twist.inverse();
    let swing = if swing.w < 0.0 { -swing } else { swing }.to_scaled_axis();
    let t = 2.0 * Vec3::new(twist.x, twist.y, twist.z).dot(bone).atan2(twist.w);
    let side = bone.cross(curl);
    (swing.dot(curl).to_degrees(), swing.dot(side).to_degrees(), t.to_degrees())
}

fn over(v: f32, r: [f32; 2]) -> f32 {
    (r[0] - v).max(v - r[1]).max(0.0)
}

pub(crate) fn check(skel: &Skeleton, poses: &[Pose]) -> Vec<Hit> {
    let mut hits = Vec::new();
    for s in Side::BOTH {
        let Some(hand) = hand_rest(skel, s) else { continue };
        for f in FINGERS {
            let Some(js) = skel.finger(f, s) else { continue };
            for (k, &i) in js.iter().enumerate() {
                let j = &skel.joints[i];
                let bone = (j.tail - j.head).normalize_or_zero();
                let palm = (hand.palm - bone * hand.palm.dot(bone)).normalize_or_zero();
                if bone == Vec3::ZERO || palm == Vec3::ZERO {
                    continue;
                }
                // a turn about bone x palm by a positive angle carries the bone toward the palm: a curl
                let curl = bone.cross(palm).normalize();
                for (n, p) in poses.iter().enumerate() {
                    let (flex, side, twist) = read(p.turns[i], bone, curl);
                    let (by, what) = if f == "thumb" {
                        let swing = flex.hypot(side);
                        if twist.abs() - THUMB_TWIST > swing - THUMB_SWING { (twist.abs() - THUMB_TWIST, format!("twisted {twist:.0}° about its bone (it turns {THUMB_TWIST}° at most)")) } else { (swing - THUMB_SWING, format!("swung {swing:.0}° (it swings {THUMB_SWING}° at most)")) }
                    } else {
                        let (rf, rs, rt) = RANGE[k];
                        let cands = [
                            (over(flex, rf), if flex < rf[0] { format!("bent back {:.0}° (it bends back {:.0}° at most)", -flex, -rf[0]) } else { format!("folded {flex:.0}° (it folds {:.0}° at most)", rf[1]) }),
                            (over(side, rs), format!("bent {:.0}° sideways (it bends {:.0}° at most)", side.abs(), rs[1])),
                            (over(twist, rt), format!("twisted {:.0}° about its bone (it turns {:.0}° at most)", twist.abs(), rt[1])),
                        ];
                        cands.into_iter().max_by(|a, b| a.0.total_cmp(&b.0)).unwrap()
                    };
                    if by > SLACK {
                        hits.push(Hit { check: "finger", joint: j.name.clone(), f: n, value: by, unit: "degrees", what: format!("{} is {what}, frame {n}", j.name) });
                    }
                }
            }
        }
    }
    hits
}
