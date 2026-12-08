//! Faults of known size planted into a clip, to measure what `check` catches on real motion (NT10's recall): each
//! kind as an animation tool gets it wrong.
//! - buckle: a standing knee that gives and comes back over three frames, the body dipping with it so the foot stays
//!   planted (a solver's knee popping);
//! - skate: the whole body carried along while a foot stands (root motion that doesn't match the steps);
//! - jolt: one joint snapped round for one frame (a bad key);
//! - limit: a knee bent backwards for a few frames;
//! - finger: a finger's middle joint bent back or twisted for a stretch (a grip solved wrong);
//! - through: a grip held so the thumb passes through it.

use glam::{Quat, Vec3};
use beiming_raea_sys_body::limits::angles_of;
use beiming_raea_sys_body::rig::{FINGERS, Side, Skeleton, hand_rest};
use beiming_raea_sys_body::shape::{Solid, Thing};

use crate::{Clip, tip};

pub const KINDS: [&str; 6] = ["buckle", "skate", "jolt", "limit", "finger", "through"];

/// A small seeded generator (xorshift), so a run can be repeated.
pub struct Rng(pub u64);

impl Rng {
    pub fn next(&mut self) -> f32 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        (self.0 >> 40) as f32 / (1u64 << 24) as f32
    }
    pub fn range(&mut self, a: f32, b: f32) -> f32 {
        a + (b - a) * self.next()
    }
    pub fn pick(&mut self, n: usize) -> usize {
        ((self.next() * n as f32) as usize).min(n.saturating_sub(1))
    }
}

/// What was planted: its kind, the joint and frame it's on, and its size.
pub struct Planted {
    pub check: &'static str,
    pub joint: String,
    pub frame: usize,
    pub size: f32,
    pub says: String,
}

/// a turn of `deg` of flex as the limits read it: about the joint's flex axis, found by how a degree about each of
/// x, y and z reads (the axis isn't x on every rig: on a SOMA body a turn about x read a 27° bend as under 19°)
pub fn bend(skel: &Skeleton, i: usize, deg: f32) -> Quat {
    let read = |q: Quat| angles_of(skel, i, q).map_or(0.0, |a| a.flex);
    let axis = Vec3::new(read(Quat::from_rotation_x(1f32.to_radians())), read(Quat::from_rotation_y(1f32.to_radians())), read(Quat::from_rotation_z(1f32.to_radians())));
    Quat::from_axis_angle(axis.normalize_or(Vec3::X), deg.to_radians())
}

/// the frames a foot's ball is lowest and still: a stretch where it stands, (first, last), at least `len` frames
fn standing(c: &Clip, s: Side, len: usize) -> Option<(usize, usize)> {
    let ball = c.skel.joint(&format!("ball_{}", s.sx()))?;
    let w = c.world();
    let low = w.iter().map(|w| w.pos[ball].y).fold(f32::MAX, f32::min);
    let ok: Vec<bool> = (0..w.len())
        .map(|f| {
            let g = (f + 1).min(w.len() - 1);
            let d = w[g].pos[ball] - w[f].pos[ball];
            w[f].pos[ball].y < low + 0.02 && Vec3::new(d.x, 0.0, d.z).length() * c.fps < 0.3
        })
        .collect();
    let mut best: Option<(usize, usize)> = None;
    let mut start = None;
    for (f, &o) in ok.iter().chain([&false]).enumerate() {
        match (o, start) {
            (true, None) => start = Some(f),
            (false, Some(a)) => {
                if f - a >= len && best.is_none_or(|b| f - a > b.1 - b.0 + 1) {
                    best = Some((a, f - 1));
                }
                start = None;
            }
            _ => {}
        }
    }
    best
}

pub fn plant(c: &Clip, kind: &str, rng: &mut Rng) -> Option<(Clip, Planted)> {
    let skel = &c.skel;
    let mut poses = c.poses.clone();
    let mut held = None;
    let n = poses.len();
    let s = if rng.next() < 0.5 { Side::L } else { Side::R };
    let planted = match kind {
        "buckle" => {
            let (a, b) = standing(c, s, 9)?;
            let t = (a + b) / 2;
            let (thigh, calf, ball) = (skel.joint(&format!("thigh_{}", s.sx()))?, skel.joint(&format!("calf_{}", s.sx()))?, skel.joint(&format!("ball_{}", s.sx()))?);
            let deg = rng.range(15.0, 35.0);
            for (f, share) in [(t - 1, 0.5), (t, 1.0), (t + 1, 0.5)] {
                let before = skel.fk(&poses[f]).pos[ball];
                let p = &mut poses[f];
                p.turns[calf] = (bend(skel, calf, deg * share) * p.turns[calf]).normalize();
                p.turns[thigh] = (bend(skel, thigh, deg * share * 0.5) * p.turns[thigh]).normalize();
                let after = skel.fk(p).pos[ball];
                p.root += before - after;
            }
            Planted { check: "buckle", joint: skel.joints[calf].name.clone(), frame: t, size: deg, says: format!("{} gives {deg:.0}° at frame {t}", skel.joints[calf].name) }
        }
        "skate" => {
            let (a, b) = standing(c, s, 8)?;
            let total = rng.range(0.10, 0.30);
            let dir = Vec3::new(rng.range(-1.0, 1.0), 0.0, rng.range(-1.0, 1.0)).normalize_or(Vec3::X);
            for (f, p) in poses.iter_mut().enumerate() {
                let along = ((f as f32 - a as f32) / (b - a) as f32).clamp(0.0, 1.0);
                p.root += dir * total * along;
            }
            Planted { check: "skate", joint: format!("foot_{}", s.sx()), frame: (a + b) / 2, size: total, says: format!("foot_{} carried {:.0} mm over frames {a}-{b}", s.sx(), total * 1000.0) }
        }
        "jolt" => {
            let names = ["spine_02", "neck_01", "head", "upperarm_l", "lowerarm_r", "thigh_r", "hand_l"];
            let i = skel.joint(names[rng.pick(names.len())])?;
            let t = 2 + rng.pick(n - 4);
            let deg = rng.range(20.0, 45.0);
            let axis = Vec3::new(rng.range(-1.0, 1.0), rng.range(-1.0, 1.0), rng.range(-1.0, 1.0)).normalize_or(Vec3::Y);
            poses[t].turns[i] = (Quat::from_axis_angle(axis, deg.to_radians()) * poses[t].turns[i]).normalize();
            Planted { check: "jolt", joint: skel.joints[i].name.clone(), frame: t, size: deg, says: format!("{} snapped {deg:.0}° for frame {t}", skel.joints[i].name) }
        }
        "limit" => {
            let calf = skel.joint(&format!("calf_{}", s.sx()))?;
            let t = 2 + rng.pick(n - 8);
            let deg = rng.range(25.0, 55.0);
            for p in &mut poses[t..t + 5] {
                p.turns[calf] = bend(skel, calf, -deg);
            }
            // its size: how far past the knee's range that is (on a SOMA body the range ends near -17°, not -8°)
            let past = beiming_raea_sys_body::limits::violations(skel, &poses[t + 2], 0.0).iter().find(|v| v.0 == calf).map_or(0.0, |v| v.1);
            Planted { check: "limit", joint: skel.joints[calf].name.clone(), frame: t + 2, size: past, says: format!("{} bent {deg:.0}° backwards ({past:.0}° past its range) over frames {t}-{}", skel.joints[calf].name, t + 4) }
        }
        "finger" => {
            let rest = hand_rest(skel, s)?;
            let f = FINGERS[1 + rng.pick(4)];
            let i = skel.finger(f, s)?[1];
            let j = &skel.joints[i];
            let bone = (j.tail - j.head).normalize();
            let palm = (rest.palm - bone * rest.palm.dot(bone)).normalize();
            let twist = rng.next() < 0.5;
            let deg = rng.range(35.0, 70.0);
            let q = if twist { Quat::from_axis_angle(bone, deg.to_radians()) } else { Quat::from_axis_angle(bone.cross(palm).normalize(), -deg.to_radians()) };
            let t = rng.pick(n - 10);
            for p in &mut poses[t..t + 10] {
                p.turns[i] = (p.turns[i] * q).normalize();
            }
            Planted { check: "finger", joint: j.name.clone(), frame: t + 5, size: deg, says: format!("{} {} {deg:.0}° over frames {t}-{}", j.name, if twist { "twisted" } else { "bent back" }, t + 9) }
        }
        "through" => {
            let thumb = skel.finger("thumb", s)?[1];
            let into = rng.range(0.006, 0.02);
            let r = 0.015;
            let mut things = Vec::with_capacity(n);
            for p in &poses {
                let w = skel.fk(p);
                let (a, b) = (w.pos[thumb], tip(skel, &w, thumb));
                let mid = a.lerp(b, 0.5);
                // a grip beside the thumb, its axis across the thumb, its surface `into` past the thumb's skin
                let side = (b - a).cross(Vec3::Y).normalize_or(Vec3::X);
                let at = mid + side * (r + 0.010 - into);
                things.push(Some(Thing { solid: Solid::Cylinder { half: 0.06, r }, at, turn: Quat::from_rotation_arc(Vec3::Y, (b - a).normalize_or(Vec3::Y)) }));
            }
            held = Some(things);
            Planted { check: "through", joint: skel.joints[thumb].name.clone(), frame: n / 2, size: into, says: format!("{}: a grip {:.0} mm into it", skel.joints[thumb].name, into * 1000.0) }
        }
        _ => return None,
    };
    Some((Clip { skel: skel.clone(), fps: c.fps, poses, held: held.or_else(|| c.held.clone()) }, planted))
}
