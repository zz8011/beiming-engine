//! The body's joints held to their range, jolts, and the legs while a foot stands: a knee that buckles and a foot that
//! skates. A foot stands on a frame its ball or its ankle is within REACH of the lowest that joint goes in the clip
//! (the ground, as the clip itself has it: no scene needed) and slower along the ground than STILL. The lines:
//! - limit: beiming_raea-sys-body's anatomical ranges, past by more than SLACK degrees; a roll about a joint's own bone that
//!   its child takes back (a solve rolling a shin and undoing it at the foot) is moved to the child first: it moves
//!   nothing in the world, so it's no limit (settled);
//! - jolt: a joint's turn changing by more than JOLT degrees a frame² (at 30 fps), and more than JOLT_OVER times its
//!   own usual change; the root's place by more than ROOT_JOLT metres a frame²;
//!
//! The lines sit just above what 107 ACCAD takes retargeted onto a beiming_raea body do (12,472 frames of walks, runs, turns,
//! crouches and lifts, 2026-11-27): a standing knee's sharpest give 9.4° there, a standing foot's drift 10.5 cm at
//! most (a 6 s crouch; 99% of stances under 6.7 cm), a joint's jolt 34°/frame² but for a retarget's forearm flip (63,
//! a fault), the root's 70 mm/frame².
//! - buckle: a standing knee that gives (folds, or snaps straight) by more than GIVE degrees and comes back within SNAP
//!   frames each side: a walk's knee folds and straightens over a stance and a squat folds slowly, neither in a snap;
//! - skate: a standing foot drifting SLIDE metres or more along the ground from where it stood down, or a foot
//!   gliding: its ball within HUG of the ground for GLIDE frames or more and carried SLIDE over them, however fast.

use glam::Vec3;
use beiming_raea_sys_body::arm::twist_about;
use beiming_raea_sys_body::limits::{angles_of, over, violations};
use beiming_raea_sys_body::rig::{Pose, Posed, Side, Skeleton};

use crate::{Fault, Hit};

const SLACK: f32 = 10.0;
const JOLT: f32 = 25.0;
const JOLT_OVER: f32 = 4.0;
const ROOT_JOLT: f32 = 0.08;
const REACH: f32 = 0.03;
const STILL: f32 = 0.6;
const STANCE: usize = 4;
const SNAP: usize = 2;
const GIVE: f32 = 12.0;
const SLIDE: f32 = 0.08;
const HUG: f32 = 0.015;
const GLIDE: usize = 6;

/// Frames at 30 fps per frame of the clip: speeds and changes are read as if at 30 fps.
fn per30(fps: f32) -> f32 {
    fps / 30.0
}

/// A roll this far about a joint's own bone is looked at for its child taking it back.
const ROLL: f32 = 15.0;

/// The pose with each roll its child takes back moved to the child. A turn about a joint's own bone moves no joint's
/// place (the child's head is on that bone), so the world pose is the same; the roll is moved only where the two
/// joints together are then less past their ranges, so a roll nothing takes back stays where it is.
pub(crate) fn settled(skel: &Skeleton, p: &Pose) -> Pose {
    let mut p = p.clone();
    for i in 0..skel.joints.len() {
        let j = &skel.joints[i];
        let Some(bone) = (j.tail - j.head).try_normalize() else { continue };
        // the child at its tail, with limits of its own (a roll moved to a joint with none would only be hidden there),
        // and every other child on the bone's own line (a shin's twist joints): a turn about the bone moves none of
        // them, where a hand's roll moved to one finger would move the rest
        let kids: Vec<usize> = (0..skel.joints.len()).filter(|&k| skel.joints[k].parent == Some(i)).collect();
        let Some(&c) = kids.iter().find(|&&k| skel.joints[k].head.distance(j.tail) < 1e-3) else { continue };
        let on_line = |k: usize| {
            let d = skel.joints[k].head - j.head;
            (d - bone * d.dot(bone)).length() < 1e-3
        };
        if angles_of(skel, c, p.turns[c]).is_none() || !kids.iter().all(|&k| k == c || on_line(k)) {
            continue;
        }
        let t = twist_about(p.turns[i], bone);
        if t.angle_between(glam::Quat::IDENTITY).to_degrees() < ROLL {
            continue;
        }
        let (qi, qc) = ((p.turns[i] * t.inverse()).normalize(), (t * p.turns[c]).normalize());
        if over(skel, i, qi) + over(skel, c, qc) + 1.0 < over(skel, i, p.turns[i]) + over(skel, c, p.turns[c]) {
            (p.turns[i], p.turns[c]) = (qi, qc);
        }
    }
    p
}

pub(crate) fn limits(skel: &Skeleton, poses: &[Pose]) -> Vec<Hit> {
    let mut hits = Vec::new();
    for (n, p) in poses.iter().enumerate() {
        let p = &settled(skel, p);
        for (i, by) in violations(skel, p, SLACK) {
            let name = skel.joints[i].name.clone();
            let a = angles_of(skel, i, p.turns[i]);
            let how = a.map(|a| format!(" (flex {:.0}°, side {:.0}°, twist {:.0}°)", a.flex, a.side, a.twist)).unwrap_or_default();
            hits.push(Hit { check: "limit", joint: name.clone(), f: n, value: by, unit: "degrees", what: format!("{name} is {by:.0}° past its range{how}, frame {n}") });
        }
    }
    hits
}

fn median(mut v: Vec<f32>) -> f32 {
    if v.is_empty() {
        return 0.0;
    }
    let mid = v.len() / 2;
    *v.select_nth_unstable_by(mid, f32::total_cmp).1
}

/// The least and the most of `v` (f32::MAX and f32::MIN when it's empty).
pub fn bounds(v: &[f32]) -> (f32, f32) {
    let (mut lo, mut hi) = (f32::MAX, f32::MIN);
    for &x in v {
        (lo, hi) = (lo.min(x), hi.max(x));
    }
    (lo, hi)
}

pub(crate) fn jolts(skel: &Skeleton, poses: &[Pose], fps: f32) -> Vec<Hit> {
    let k = per30(fps);
    let mut hits = Vec::new();
    let n = poses.len();
    for i in 0..skel.joints.len() {
        // each frame's turn as a step from the last (in the parent's frame), and how much that step changed
        // (the short way round: a turn and its negative are one turn)
        let step: Vec<Vec3> = (1..n)
            .map(|f| {
                let q = poses[f].turns[i] * poses[f - 1].turns[i].inverse();
                if q.w < 0.0 { -q } else { q }.to_scaled_axis()
            })
            .collect();
        let change: Vec<f32> = (1..step.len()).map(|f| (step[f] - step[f - 1]).length().to_degrees() * k * k).collect();
        let usual = median(change.clone());
        for (f, &c) in change.iter().enumerate() {
            if c > JOLT && c > JOLT_OVER * usual.max(0.5) {
                let name = skel.joints[i].name.clone();
                hits.push(Hit { check: "jolt", joint: name.clone(), f: f + 1, value: c, unit: "degrees/frame²", what: format!("{name} jolts {c:.1}°/frame² at frame {} (it usually changes {usual:.1})", f + 1) });
            }
        }
    }
    for f in 1..n - 1 {
        let a = (poses[f + 1].root - poses[f].root) - (poses[f].root - poses[f - 1].root);
        let c = a.length() * k * k;
        if c > ROOT_JOLT {
            hits.push(Hit { check: "jolt", joint: "root".into(), f, value: c, unit: "m/frame²", what: format!("the body's root jolts {:.0} mm/frame² at frame {f}", c * 1000.0) });
        }
    }
    hits
}

/// Each frame's standing joint of one foot (the ball before the ankle), or None: a joint stands while it's within
/// REACH of the lowest it goes in the clip and moving along the ground slower than STILL. And the stretches of
/// STANCE frames or more it stands, (first, last).
fn stances(skel: &Skeleton, world: &[Posed], s: Side, fps: f32) -> Option<(Vec<(usize, usize)>, Vec<Option<usize>>)> {
    let foot = skel.joint(&format!("foot_{}", s.sx()))?;
    let ball = skel.joint(&format!("ball_{}", s.sx()));
    let n = world.len();
    let low = |j: usize| world.iter().map(|w| w.pos[j].y).fold(f32::MAX, f32::min);
    let speed = |j: usize, f: usize| {
        let (a, b) = (f.saturating_sub(1), (f + 1).min(n - 1));
        let d = world[b].pos[j] - world[a].pos[j];
        Vec3::new(d.x, 0.0, d.z).length() * fps / (b - a).max(1) as f32
    };
    let stands = |j: usize, lo: f32, f: usize| world[f].pos[j].y < lo + REACH && speed(j, f) < STILL;
    let (fl, bl) = (low(foot), ball.map(low));
    let on: Vec<Option<usize>> = (0..n)
        .map(|f| match ball {
            Some(b) if stands(b, bl.unwrap(), f) => Some(b),
            _ if stands(foot, fl, f) => Some(foot),
            _ => None,
        })
        .collect();
    let mut runs = Vec::new();
    let mut start = None;
    for (f, o) in on.iter().chain([&None]).enumerate() {
        match (o, start) {
            (Some(_), None) => start = Some(f),
            (None, Some(a)) => {
                if f - a >= STANCE {
                    runs.push((a, f - 1));
                }
                start = None;
            }
            _ => {}
        }
    }
    Some((runs, on))
}

/// The knee's sharpest give over a stance: a fold that rises and falls back within SNAP frames (at 30 fps) each side,
/// or a snap straight that folds back as fast; its size (the smaller of the two sides) and frame.
fn sharpest(flex: &[f32], k: f32) -> (f32, usize) {
    let w = ((SNAP as f32) * k).round().max(1.0) as usize;
    let mut best = (0.0f32, 0);
    for t in w..flex.len().saturating_sub(w) {
        let (before, after) = (&flex[t - w..t], &flex[t + 1..=t + w]);
        let ((lo_b, hi_b), (lo_a, hi_a)) = (bounds(before), bounds(after));
        let fold = (flex[t] - lo_b).min(flex[t] - lo_a);
        let snap = (hi_b - flex[t]).min(hi_a - flex[t]);
        let g = fold.max(snap);
        if g > best.0 {
            best = (g, t);
        }
    }
    best
}

/// Buckles and skates, one fault per stance at most for each.
pub(crate) fn stance(skel: &Skeleton, poses: &[Pose], world: &[Posed], fps: f32) -> Vec<Fault> {
    let k = per30(fps);
    let mut out = Vec::new();
    for s in Side::BOTH {
        let (Some((runs, on)), Some(calf)) = (stances(skel, world, s, fps), skel.joint(&format!("calf_{}", s.sx()))) else { continue };
        let knee = skel.joints[calf].name.clone();
        for (a, b) in runs {
            let flex: Vec<f32> = (a..=b).map(|f| angles_of(skel, calf, poses[f].turns[calf]).map_or(0.0, |x| x.flex)).collect();
            let (give, at) = sharpest(&flex, k);
            if give > GIVE {
                out.push(Fault { check: "buckle", joint: knee.clone(), from: a, to: b, peak: a + at, value: give, unit: "degrees", says: format!("{knee} gives {give:.0}° and back within {SNAP} frames while its foot stands, frame {}", a + at) });
            }
            // the foot: how far a standing joint drifts along the ground from where it first stood this stance
            let mut anchor: [Option<(usize, Vec3)>; 2] = [None, None];
            let (mut drift, mut when) = (0.0f32, a);
            for f in a..=b {
                let Some(j) = on[f] else { continue };
                let p = world[f].pos[j];
                let slot = anchor.iter_mut().find(|x| x.is_none_or(|x| x.0 == j)).unwrap();
                let from = slot.get_or_insert((j, p)).1;
                let d = Vec3::new(p.x - from.x, 0.0, p.z - from.z).length();
                if d > drift {
                    (drift, when) = (d, f);
                }
            }
            if drift >= SLIDE {
                let foot = format!("foot_{}", s.sx());
                out.push(Fault { check: "skate", joint: foot.clone(), from: a, to: b, peak: when, value: drift, unit: "m", says: format!("{foot} slides {:.0} mm while it stands (frames {a}-{b}, furthest at {when})", drift * 1000.0) });
            }
        }
        // a foot gliding along the ground too fast to count as standing: its ball within HUG of the lowest it goes
        // for GLIDE frames (at 30 fps) or more, however fast, and carried SLIDE or more over them
        let Some(ball) = skel.joint(&format!("ball_{}", s.sx())) else { continue };
        let low = world.iter().map(|w| w.pos[ball].y).fold(f32::MAX, f32::min);
        let need = ((GLIDE as f32) * k).round() as usize;
        let mut start = None;
        for f in 0..=world.len() {
            let hugs = f < world.len() && world[f].pos[ball].y < low + HUG;
            match (hugs, start) {
                (true, None) => start = Some(f),
                (false, Some(a)) => {
                    start = None;
                    let b = f - 1;
                    let (p, q) = (world[a].pos[ball], world[b].pos[ball]);
                    let drift = Vec3::new(q.x - p.x, 0.0, q.z - p.z).length();
                    let foot = format!("foot_{}", s.sx());
                    if f - a >= need && drift >= SLIDE && !out.iter().any(|o: &Fault| o.check == "skate" && o.joint == foot && o.from <= b && a <= o.to) {
                        out.push(Fault { check: "skate", joint: foot.clone(), from: a, to: b, peak: b, value: drift, unit: "m", says: format!("{foot} glides {:.0} mm along the ground (frames {a}-{b})", drift * 1000.0) });
                    }
                }
                _ => {}
            }
        }
    }
    out
}
