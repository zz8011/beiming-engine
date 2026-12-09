//! What a part touches at its top or sides (a wall it's mounted on, the carcass behind a door): rays out from its box's
//! faces against the parts near it.

use bevy::math::Vec3;
use beiming_raea_core_scene::{Part, ray_tri, wall};

use super::{CARCASS, MOUNT};

/// The closest other part within MOUNT of this one's top or sides: rays out from points on its box's faces, up and
/// along ±x and ±z, against the parts whose boxes come within reach.
pub(super) fn touching(parts: &[Part], i: usize) -> Option<(usize, u32, f32)> {
    let p = &parts[i];
    let reach = CARCASS.max(2.0 * MOUNT);
    let near: Vec<usize> = (0..parts.len())
        .filter(|&j| j != i && !(parts[j].lo.cmpgt(p.hi + Vec3::splat(reach)).any() || p.lo.cmpgt(parts[j].hi + Vec3::splat(reach)).any()))
        .collect();
    if near.is_empty() {
        return None;
    }
    // the points of the part nearest each face of its box, out along that face's normal
    let dirs = [Vec3::Y, Vec3::X, -Vec3::X, Vec3::Z, -Vec3::Z];
    let mut best: Option<(usize, u32, f32)> = None;
    for d in dirs {
        let extent = |q: Vec3| q.dot(d);
        let far = p.tris.iter().flatten().map(|q| extent(*q)).fold(f32::MIN, f32::max);
        let tol = 0.003f32.max(0.01 * (p.hi - p.lo).max_element());
        let mut pts: Vec<Vec3> = p.tris.iter().flatten().filter(|q| extent(**q) >= far - tol).copied().collect();
        pts.dedup_by(|a, b| (*a - *b).length() < 1e-5);
        let step = (pts.len() / 24).max(1);
        // the rays run along an axis: a triangle (or a part) whose box doesn't straddle the ray's line, or lies past
        // its reach, can't be met in reach, so it's passed over before the full test (the same answer; on room 106 the
        // full test of every triangle was nearly all of a lint's 30 s)
        let a = (0..3).find(|&k| d[k] != 0.0).unwrap();
        let (b, c) = ((a + 1) % 3, (a + 2) % 3);
        let span = |o: Vec3| if d[a] > 0.0 { (o[a] - 0.001, o[a] + reach + 0.001) } else { (o[a] - reach - 0.001, o[a] + 0.001) };
        let meets = |o: Vec3, lo: Vec3, hi: Vec3| {
            let (from, to) = span(o);
            lo[b] <= o[b] + 1e-5 && hi[b] >= o[b] - 1e-5 && lo[c] <= o[c] + 1e-5 && hi[c] >= o[c] - 1e-5 && lo[a] <= to && hi[a] >= from
        };
        let pts: Vec<Vec3> = pts.into_iter().step_by(step).collect();
        // and the triangles any of this side's rays could meet, found once: those whose box meets the box the rays
        // sweep (the points' own, out by the reach along the axis)
        let (mut lo, mut hi) = (Vec3::splat(f32::MAX), Vec3::splat(f32::MIN));
        for o in &pts {
            (lo, hi) = (lo.min(*o), hi.max(*o));
        }
        lo[a] -= reach + 0.001;
        hi[a] += reach + 0.001;
        let boxes = |l: Vec3, h: Vec3| (l - Vec3::splat(1e-5)).cmple(hi).all() && (lo - Vec3::splat(1e-5)).cmple(h).all();
        let cands: Vec<(usize, Vec<usize>)> = near
            .iter()
            .filter(|&&j| boxes(parts[j].lo, parts[j].hi))
            .map(|&j| (j, parts[j].tris.iter().enumerate().filter(|(_, t)| boxes(t[0].min(t[1]).min(t[2]), t[0].max(t[1]).max(t[2]))).map(|(k, _)| k).collect()))
            .collect();
        for &o in &pts {
            for (j, ks) in &cands {
                let j = *j;
                if !meets(o, parts[j].lo, parts[j].hi) {
                    continue;
                }
                for &k in ks {
                    let t = &parts[j].tris[k];
                    if !meets(o, t[0].min(t[1]).min(t[2]), t[0].max(t[1]).max(t[2])) {
                        continue;
                    }
                    // the ray starts a touch inside, so a face flush with it is found at ~0
                    if let Some(s) = ray_tri(o - d * 0.0005, d, *t) {
                        let gap = s - 0.0005;
                        // close, or a door a reveal in front of the carcass that covers it (not a shelf off its wall)
                        let ok = gap <= MOUNT || (gap <= CARCASS && !wall(&parts[j]) && covers(&parts[j], p, d));
                        if ok && best.is_none_or(|(_, _, g)| gap.abs() < g.abs()) {
                            best = Some((j, parts[j].node[k], gap));
                        }
                    }
                }
            }
        }
    }
    best
}

/// Whether `back`'s box covers `front`'s across the two axes square to `d` (within a centimetre): a carcass behind its
/// door, a ceiling over its lamp.
fn covers(back: &Part, front: &Part, d: Vec3) -> bool {
    (0..3).filter(|&k| d[k].abs() < 0.5).all(|k| back.lo[k] <= front.lo[k] + 0.01 && back.hi[k] >= front.hi[k] - 0.01)
}

